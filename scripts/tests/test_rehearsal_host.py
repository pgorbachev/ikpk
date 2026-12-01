import hashlib
import base64
import getpass
import importlib.util
import io
import json
import os
import re
import sqlite3
import subprocess
import shutil
import stat
import tarfile
import tempfile
import unittest
from argparse import Namespace
from contextlib import ExitStack, contextmanager, nullcontext
from pathlib import Path
from types import SimpleNamespace
from typing import Optional
from unittest.mock import patch

from scripts.lib import rehearsal_host
from scripts.lib.rehearsal_host import _copy_atomic, _switch_pointer
from scripts.lib.rehearsal_state import RehearsalState


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("staging193_operator", ROOT / "scripts/rehearsal/staging193.py")
operator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(operator)


def sha(payload: bytes) -> str:
    return hashlib.sha256(payload).hexdigest()


def space_preflight_response(arguments):
    if arguments[:1] == ["status"] and "--space-preflight" in arguments:
        return json.dumps({"filesystems": [{"path": "/var/lib/test", "freeBytes": 1 << 40,
                                             "estimatedBytes": 1, "reserveBytes": 0,
                                             "requiredBytes": 1}], "backupBytes": 0,
                            "backupReserveBytes": 0}).encode()
    return None


def backup_archive(operation_id="operator-test"):
    with tempfile.TemporaryDirectory(prefix="ikpk-offhost-source-") as temporary:
        root = Path(temporary)
        database = root / "database.sqlite"
        db = sqlite3.connect(database)
        db.execute("CREATE TABLE content (body TEXT NOT NULL)")
        db.execute("INSERT INTO content VALUES ('accepted editor write')")
        db.commit()
        db.close()
        database_bytes = database.read_bytes()
        image_bytes = b"image bytes"
        media = [{"url": "/uploads/photo.jpg", "file": "media/sha256:photo",
                  "sha256": sha(image_bytes), "size": len(image_bytes), "originalName": "photo.jpg",
                  "mode": 0o640, "uid": 987, "gid": 987}]
        media_bytes = json.dumps({"media": media}, sort_keys=True).encode() + b"\n"
        manifest = {"version": 1, "operationId": operation_id,
            "databaseSha256": sha(database_bytes), "mediaManifestSha256": sha(media_bytes),
            "media": media}
        members = [("database.sqlite", database_bytes), ("media-manifest.json", media_bytes),
                   ("manifest.json", b""), ("media/sha256:photo", image_bytes)]
        manifest_bytes = json.dumps(manifest, sort_keys=True).encode() + b"\n"
        members[2] = ("manifest.json", manifest_bytes)
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode="w") as output:
            for name, payload in members:
                info = tarfile.TarInfo(name)
                info.size = len(payload)
                info.mode = 0o600
                output.addfile(info, io.BytesIO(payload))
        return archive.getvalue()


class RehearsalHostFilesystemTests(unittest.TestCase):
    def test_cleanup_dispatch_loads_real_staging_config_without_visible_shared_temp(self):
        template = json.loads((ROOT / "scripts/staging193-rehearsal.json").read_text(encoding="utf-8"))
        original_validator = rehearsal_host._validate_staging194_temporary_root

        def private_tmp_validator(config, *, check_filesystem=True):
            if check_filesystem:
                raise rehearsal_host.HostFailure("staging temp is not visible in this service")
            return original_validator(config, check_filesystem=False)

        with tempfile.TemporaryDirectory(prefix="ikpk-cleanup-private-tmp-dispatch-") as temporary:
            root = Path(temporary)
            template["stateDir"] = str(root / "state")
            Path(template["stateDir"]).mkdir()
            config_path = root / "rehearsal.json"
            config_path.write_text(json.dumps(template), encoding="utf-8")
            original_lstat = Path.lstat

            def root_owned_config_lstat(path):
                if Path(path) == config_path:
                    return SimpleNamespace(st_mode=stat.S_IFREG | 0o600, st_uid=0, st_nlink=1)
                return original_lstat(path)

            common_patches = (
                patch.object(rehearsal_host, "CONFIG_PATH", config_path),
                patch.object(rehearsal_host.os, "geteuid", return_value=0),
                patch.object(rehearsal_host, "_validate_staging194_temporary_root",
                             side_effect=private_tmp_validator),
                patch.object(Path, "lstat", autospec=True, side_effect=root_owned_config_lstat),
            )
            with common_patches[0], common_patches[1], common_patches[2], common_patches[3], \
                    patch.object(rehearsal_host, "_destination_publication_lock", return_value=nullcontext()), \
                    patch.object(rehearsal_host, "_read_site_publication_marker", return_value=None), \
                    patch.object(rehearsal_host, "_assert_site_refresh_idle"), \
                    patch.object(rehearsal_host, "_assert_site_publication_admission"), \
                    patch.object(rehearsal_host, "_consume_site_cleanup_request"), \
                    patch.object(rehearsal_host, "_cleanup_site_releases",
                                 return_value={"removedReleases": [], "retainedLegacy": []}), \
                    patch.object(rehearsal_host, "_cleanup_cms_releases", return_value=[]):
                result = rehearsal_host.dispatch(Namespace(profile="staging194", action="cleanup-site"))

            self.assertEqual(result, {"status": "succeeded", "removedReleases": [], "retainedLegacy": [],
                                      "removedCmsReleases": []})

            with common_patches[0], common_patches[1], common_patches[2], common_patches[3], \
                    patch.object(rehearsal_host, "_configure_profile_temp"):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "not visible"):
                    rehearsal_host.dispatch(Namespace(profile="staging194", action="status",
                                                       operation_id="ordinary-command"))

            template["temporaryRoot"] = "/var/tmp/not-the-fixed-staging-root"
            config_path.write_text(json.dumps(template), encoding="utf-8")
            with common_patches[0], common_patches[1], common_patches[2], common_patches[3], \
                    patch.object(rehearsal_host, "_destination_publication_lock", return_value=nullcontext()):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "fixed host path"):
                    rehearsal_host.dispatch(Namespace(profile="staging194", action="cleanup-site"))

    def test_staging194_status_reports_idle_only_for_a_clean_fresh_operation(self):
        def status_for(root: Path, operation_id: str, marker=None):
            state_dir = root / "state"
            state_dir.mkdir(exist_ok=True)
            config = {"profile": "staging194", "stateDir": str(state_dir),
                      "maintenanceFlag": str(root / "maintenance.flag")}
            args = Namespace(profile="staging194", action="status", operation_id=operation_id)
            with patch.object(rehearsal_host.os, "geteuid", return_value=0), \
                    patch.object(rehearsal_host, "_root_config", return_value=config), \
                    patch.object(rehearsal_host, "_configure_profile_temp"), \
                    patch.object(rehearsal_host, "_destination_publication_lock", return_value=nullcontext()), \
                    patch.object(rehearsal_host, "_read_site_publication_marker", return_value=marker):
                return rehearsal_host.dispatch(args)

        with tempfile.TemporaryDirectory(prefix="ikpk-status-fresh-") as temporary:
            root = Path(temporary)
            result = status_for(root, "fresh-deploy")
            self.assertEqual(result, {"operationId": "fresh-deploy", "phase": "idle"})
            state = RehearsalState(root / "state")
            self.assertFalse(state.marker_path.exists())
            self.assertFalse(state.journal_path.exists())

        for operation_id, row_operation_id, site_marker, maintenance_flag in (
            ("same-op", "same-op", None, False),
            ("new-op", "unfinished-other", None, False),
            ("fresh-with-site-marker", None,
             {"version": 1, "operationId": "other-site-operation", "phase": "active"}, False),
            ("fresh-with-maintenance-flag", None, None, True),
        ):
            with self.subTest(operation=operation_id), tempfile.TemporaryDirectory(
                    prefix="ikpk-status-not-fresh-") as temporary:
                root = Path(temporary)
                state_dir = root / "state"
                state_dir.mkdir()
                if maintenance_flag:
                    (root / "maintenance.flag").write_text("fenced\n", encoding="utf-8")
                if row_operation_id:
                    state = RehearsalState(state_dir)
                    state.begin(row_operation_id, "a" * 40, {"cmsPath": "/releases/old"})
                    state.marker_path.unlink()
                if site_marker:
                    with self.assertRaisesRegex(rehearsal_host.HostFailure,
                                                "site publication marker exists"):
                        status_for(root, operation_id, site_marker)
                else:
                    with self.assertRaises(rehearsal_host.RehearsalRefusal):
                        status_for(root, operation_id, site_marker)

    def test_staging194_cleanup_dispatch_does_not_require_private_tmp_source(self):
        config = {"profile": "staging194", "temporaryRoot": "/var/tmp/ikpk-staging194",
                  "stateDir": "/var/lib/ikpk-rehearsal/staging194",
                  "siteRefreshState": "/var/lib/ikpk-cms-prototype193/staging/site-refresh194/state/state.json",
                  "publicationLock": "/var/www/ikpk/.publication.lock",
                  "sitePublicationMarker": str(rehearsal_host.SITE_PUBLICATION_MARKER_DIR /
                                                rehearsal_host.SITE_PUBLICATION_MARKER)}
        state = SimpleNamespace(lock=lambda: nullcontext(), read_journal_for_cleanup=lambda: [])
        state_class = rehearsal_host.RehearsalState

        class StateFactory:
            _unfinished_operation_ids = staticmethod(state_class._unfinished_operation_ids)

            def __new__(cls, *_args, **_kwargs):
                return state

        args = Namespace(profile="staging194", action="cleanup-site")
        with patch.object(rehearsal_host.os, "geteuid", return_value=0), \
                patch.object(rehearsal_host, "_root_config", return_value=config), \
                patch.object(rehearsal_host, "_select_cleanup_profile",
                             return_value=(config, "staging194", None)), \
                patch.object(rehearsal_host, "_configure_profile_temp",
                             side_effect=AssertionError("cleanup must not require host /var/tmp")) as configure_temp, \
                patch.object(rehearsal_host, "_destination_publication_lock", return_value=nullcontext()), \
                patch.object(rehearsal_host, "RehearsalState", StateFactory), \
                patch.object(rehearsal_host, "_read_site_publication_marker", return_value=None), \
                patch.object(rehearsal_host, "_assert_site_refresh_idle"), \
                patch.object(rehearsal_host, "_assert_site_publication_admission"), \
                patch.object(rehearsal_host, "_consume_site_cleanup_request") as consume, \
                patch.object(rehearsal_host, "_cleanup_site_releases",
                             return_value={"removedReleases": [], "retainedLegacy": []}) as cleanup, \
                patch.object(rehearsal_host, "_cleanup_cms_releases", return_value=[]):
            result = rehearsal_host.dispatch(args)

        self.assertEqual(result, {"status": "succeeded", "removedReleases": [], "retainedLegacy": [],
                                  "removedCmsReleases": []})
        configure_temp.assert_not_called()
        consume.assert_called_once_with(config)
        cleanup.assert_called_once_with(config, state, None)

    def test_cleanup_selects_journal_for_marker_profile_in_both_production_directions(self):
        profiles = {
            "production-static": {"sitePublicationMarker": str(rehearsal_host.SITE_PUBLICATION_MARKER_DIR /
                                                                  rehearsal_host.SITE_PUBLICATION_MARKER),
                                  "staticReleaseRoot": "/var/www/ikpk/releases",
                                  "currentStatic": "/var/www/ikpk/current", "stateDir": "/state/static"},
            "production-paired": {"sitePublicationMarker": str(rehearsal_host.SITE_PUBLICATION_MARKER_DIR /
                                                                  rehearsal_host.SITE_PUBLICATION_MARKER),
                                  "staticReleaseRoot": "/var/www/ikpk/releases",
                                  "currentStatic": "/var/www/ikpk/current", "stateDir": "/state/paired"},
        }
        pairs = (("production-static", "production-paired"),
                 ("production-paired", "production-static"))
        for requested_profile, marker_profile in pairs:
            with self.subTest(requested=requested_profile, marker=marker_profile):
                selected = profiles[marker_profile]
                with patch.object(rehearsal_host, "_read_site_publication_marker",
                                  return_value={"profile": marker_profile, "operationId": "op-test",
                                                "phase": "cleanup-pending"}), \
                        patch.object(rehearsal_host, "_root_config", return_value=selected) as root_config:
                    config, profile, marker = rehearsal_host._select_cleanup_profile(
                        profiles[requested_profile], requested_profile)
                self.assertIs(config, selected)
                self.assertEqual(profile, marker_profile)
                self.assertEqual(marker["profile"], marker_profile)
                self.assertEqual(root_config.call_args.args[0],
                                 rehearsal_host._config_path_for_profile(marker_profile))
                self.assertEqual(root_config.call_args.kwargs["expected_profile"], marker_profile)

    def test_cleanup_rejects_unknown_marker_profile_without_loading_arbitrary_config(self):
        config = {"sitePublicationMarker": "/fixed/marker", "staticReleaseRoot": "/fixed/releases",
                  "currentStatic": "/fixed/current"}
        with patch.object(rehearsal_host, "_read_site_publication_marker",
                          return_value={"profile": "../../attacker", "operationId": "op-test",
                                        "phase": "cleanup-pending"}), \
                patch.object(rehearsal_host, "_root_config") as root_config:
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "unsupported cleanup profile"):
                rehearsal_host._select_cleanup_profile(config, "production-static")
        root_config.assert_not_called()

    def test_cleanup_refuses_marker_replacement_during_lock_acquisition(self):
        config = {"profile": "production-static", "stateDir": "/state/static",
                  "sitePublicationMarker": str(rehearsal_host.SITE_PUBLICATION_MARKER_DIR /
                                                rehearsal_host.SITE_PUBLICATION_MARKER),
                  "siteRefreshState": "/state/cms-refresh.json",
                  "staticReleaseRoot": "/var/www/ikpk/releases",
                  "currentStatic": "/var/www/ikpk/current"}
        before = {"version": 1, "profile": "production-static", "operationId": "op-first",
                  "phase": "cleanup-pending"}
        after = {"version": 1, "profile": "production-paired", "operationId": "op-second",
                 "phase": "cleanup-pending"}
        state = SimpleNamespace(lock=lambda: nullcontext(), read_journal_for_cleanup=lambda: [])
        state_class = rehearsal_host.RehearsalState
        class StateFactory:
            _unfinished_operation_ids = staticmethod(state_class._unfinished_operation_ids)
            def __new__(cls, *_args, **_kwargs):
                return state
        with patch.object(rehearsal_host.os, "geteuid", return_value=0), \
                patch.object(rehearsal_host, "_root_config", return_value=config), \
                patch.object(rehearsal_host, "_read_site_publication_marker",
                             side_effect=[before, before, after]), \
                patch.object(rehearsal_host, "_destination_publication_lock", return_value=nullcontext()), \
                patch.object(rehearsal_host, "RehearsalState", StateFactory), \
                patch.object(rehearsal_host, "_consume_site_cleanup_request") as consume, \
                patch.object(rehearsal_host, "_cleanup_site_releases") as cleanup:
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "marker changed while housekeeping"):
                rehearsal_host.dispatch(Namespace(profile="production-static", action="cleanup-site"))
        consume.assert_not_called()
        cleanup.assert_not_called()

    def test_cleanup_busy_preserves_request_then_dispatch_retries_after_lock_release(self):
        import fcntl
        with tempfile.TemporaryDirectory(prefix="ikpk-cleanup-busy-dispatch-") as temporary:
            root = Path(temporary)
            state_dir = root / "state"
            state_dir.mkdir()
            lock_path = root / "publication.lock"
            lock_path.touch(mode=0o600)
            lock_path.chmod(0o600)
            request = root / "cleanup.request"
            request_bytes = b'{"version":1,"releaseId":"stale-release"}'
            request.write_bytes(request_bytes)
            config = {"profile": "production-static", "stateDir": str(state_dir),
                      "publicationLock": str(lock_path), "cmsUser": "test-owner",
                      "siteRefreshState": str(root / "site-refresh.json"),
                      "sitePublicationMarker": str(rehearsal_host.SITE_PUBLICATION_MARKER_DIR /
                                                    rehearsal_host.SITE_PUBLICATION_MARKER)}
            args = Namespace(profile="production-static", action="cleanup-site")
            owner = type("Account", (), {"pw_uid": os.getuid()})()
            descriptor = os.open(lock_path, os.O_RDWR)
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            consume = rehearsal_host._consume_site_cleanup_request
            try:
                with patch.object(rehearsal_host.os, "geteuid", return_value=0), \
                     patch.object(rehearsal_host, "_root_config", return_value=config), \
                     patch.object(rehearsal_host, "_select_cleanup_profile",
                                  return_value=(config, "production-static", None)), \
                     patch.object(rehearsal_host, "_configure_profile_temp"), \
                     patch.object(rehearsal_host, "PRODUCTION_PUBLICATION_LOCK", lock_path), \
                     patch.object(rehearsal_host.pwd, "getpwnam", return_value=owner), \
                     patch.object(rehearsal_host, "_read_site_publication_marker", return_value=None), \
                     patch.object(rehearsal_host, "_assert_site_publication_admission"), \
                     patch.object(rehearsal_host, "_assert_site_refresh_idle"), \
                     patch.object(rehearsal_host, "_consume_site_cleanup_request", wraps=consume) as consume_mock, \
                     patch.object(rehearsal_host, "_cleanup_site_releases",
                                  return_value={"removed": []}) as cleanup_mock, \
                     patch.object(rehearsal_host, "_cleanup_cms_releases", return_value=[]):
                    with self.assertRaisesRegex(rehearsal_host.HostFailure, "another publisher"):
                        rehearsal_host.dispatch(args)
                    self.assertEqual(request.read_bytes(), request_bytes)
                    consume_mock.assert_not_called()
                    cleanup_mock.assert_not_called()

                    fcntl.flock(descriptor, fcntl.LOCK_UN)
                    result = rehearsal_host.dispatch(args)
                    self.assertEqual(result, {"status": "succeeded", "removed": [], "removedCmsReleases": []})
                    self.assertFalse(request.exists())
                    consume_mock.assert_called_once()
                    cleanup_mock.assert_called_once()
            finally:
                fcntl.flock(descriptor, fcntl.LOCK_UN)
                os.close(descriptor)

    def test_cleanup_does_not_auto_remove_a_dead_root_reservation(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-dead-housekeeping-lock-") as temporary:
            root = Path(temporary)
            state_path = root / "site-refresh.json"
            state_path.write_text(json.dumps({"status": "succeeded", "phase": "done",
                                              "switched": True, "releaseId": "content-current",
                                              "cleanupPending": True}), encoding="utf-8")
            lock = Path(str(state_path) + ".lock")
            stale_token = f"99999999\n{'a' * 32}\n"
            lock.write_text(stale_token, encoding="ascii")
            config = {"profile": "staging194", "siteRefreshState": str(state_path)}
            with patch.object(rehearsal_host, "_site_refresh_worker_pids", return_value=set()), \
                    patch.object(rehearsal_host.os, "kill", side_effect=ProcessLookupError), \
                    patch.object(rehearsal_host.time, "sleep"):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "site-refresh lock is stale"):
                    rehearsal_host._verify_site_refresh_idle(config)
            self.assertEqual(lock.read_text(encoding="ascii"), stale_token)

    def test_recovery_closes_gate_and_drains_refresh_that_started_after_preflight(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-refresh-raced-preflight-") as temporary:
            state_path = Path(temporary) / "state.json"
            state_path.write_text(json.dumps({"status": "running", "pid": 4321}), encoding="utf-8")
            class State:
                rows = [{"record": "start", "oldPair": {"cmsPath": "/old", "staticPath": "/old"}}]
                def begin(self, *_): pass
                def _operation_rows(self, _): return self.rows
                def confirm_fence(self, *_): pass
                def phase(self, _): return {"phase": "fenced"}
            drained = []
            def verify_idle(config, *, recovery=False):
                self.assertTrue(recovery)
                expected = "running" if not drained else "succeeded"
                self.assertEqual(json.loads(state_path.read_text())["status"], expected)
                drained.append(True)
                if not drained[1:]:
                    state_path.write_text(json.dumps({"status": "succeeded"}), encoding="utf-8")
            config = {"profile": "production-paired", "siteRefreshState": str(state_path), "writerUnits": []}
            with patch.object(rehearsal_host, "_assert_site_refresh_idle") as preflight, \
                 patch.object(rehearsal_host, "_verify_site_refresh_idle", side_effect=verify_idle), \
                 patch.object(rehearsal_host, "_set_flag"), patch.object(rehearsal_host, "_write_gate"), \
                 patch.object(rehearsal_host, "_verify_fence"), patch.object(rehearsal_host, "_stop_writers"), \
                 patch.object(rehearsal_host, "_record_fenced_baseline"), \
                 patch.object(rehearsal_host, "_write_site_publication_marker"):
                result = rehearsal_host._start_acquisition(config, State(), "retry-op", "a" * 40,
                                                           recovery=True)
            preflight.assert_not_called()
            self.assertEqual(drained, [True, True])
            self.assertEqual(result["phase"], "fenced")

    def test_recover_drains_known_interrupted_refresh_through_real_idle_verification(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory(prefix="ikpk-interrupted-recovery-") as temporary:
            root = Path(temporary)
            database = root / "database.sqlite"
            connection = sqlite3.connect(database)
            connection.execute("CREATE TABLE content (body TEXT NOT NULL)")
            connection.execute("INSERT INTO content VALUES ('old live data')")
            connection.commit(); connection.close()
            cms, static = root / "cms", root / "static"
            cms.mkdir(); static.mkdir(); (static / "index.html").write_text("old", encoding="utf-8")
            uploads = root / "uploads"; uploads.mkdir()
            current_cms, current_static = root / "current-cms", root / "current-static"
            current_cms.symlink_to(cms); current_static.symlink_to(static)
            refresh_state = root / "site-refresh.json"
            dead_pid = 2_000_000_000
            refresh_state.write_text(json.dumps({
                "status": "interrupted", "phase": "capture", "pid": dead_pid,
            }), encoding="utf-8")
            old_pair = {
                "cmsPath": str(cms.resolve()), "staticPath": str(static.resolve()),
                "databasePath": str(database.resolve()), "staticTreeSha256": rehearsal_host._tree_sha256(static),
                "cmsPayloadSha256": rehearsal_host._cms_payload_sha256(cms, uploads),
                "mediaStateSha256": rehearsal_host._media_state_sha256(rehearsal_host._media_inventory({
                    "mediaRoots": [{"prefix": "/uploads/", "path": str(uploads)}]})),
                "cmsSourceEnvironment": {key: None for key in rehearsal_host.PAIRED_CMS_ENV_KEYS},
            }
            class State:
                rows = [{"record": "start", "operationId": "recover-interrupted", "sourceSha": "a" * 40,
                         "oldPair": old_pair}]
                def _operation_rows(self, _): return self.rows
                def _is_committed(self, _): return False
                def _is_recovered(self, _): return False
                def begin(self, *_): pass
                def confirm_fence(self, *_): pass
                def phase(self, _): return {"phase": "fenced"}
                def require_restore_allowed(self, *_): pass
                def _append(self, row): self.rows.append(row)
                def recover(self, _, verify_restored, verify_reopened):
                    if not verify_restored() or not verify_reopened():
                        raise AssertionError("recovery verification failed")
            config = {
                "profile": "production-paired", "siteRefreshState": str(refresh_state),
                "sitePublicationMarker": "/var/lib/ikpk-rehearsal/site-publication/host-publication.json",
                "cmsDatabase": str(database), "currentCms": str(current_cms),
                "currentStatic": str(current_static), "releaseRoot": str(root),
                "staticReleaseRoot": str(root), "backupRoot": str(root / "backups"),
                "mediaRoots": [{"prefix": "/uploads/", "path": str(uploads)}],
                "writerUnits": [], "cmsUnit": "ikpk-cms.service",
                "cmsHealthUrl": "http://127.0.0.1:1337/_health", "siteHealthUrl": "https://ikpk.su/",
            }
            def fake_kill(pid, signal):
                if pid == dead_pid and signal == 0:
                    raise ProcessLookupError
                raise AssertionError(f"unexpected process probe {pid}")
            with patch.object(rehearsal_host.os, "kill", side_effect=fake_kill), \
                 patch.object(rehearsal_host, "_site_refresh_worker_pids", return_value=set()), \
                 patch.object(rehearsal_host, "_set_flag"), patch.object(rehearsal_host, "_write_gate"), \
                 patch.object(rehearsal_host, "_verify_fence"), patch.object(rehearsal_host, "_stop_writers"), \
                 patch.object(rehearsal_host, "_record_fenced_baseline"), \
                 patch.object(rehearsal_host, "_write_site_publication_marker"), \
                 patch.object(rehearsal_host, "_assert_no_database_handles"), \
                 patch.object(rehearsal_host, "_write_paired_cms_source_env"), \
                 patch.object(rehearsal_host, "_wait_health"), \
                 patch.object(rehearsal_host, "_service_pid", return_value=123), \
                 patch.object(rehearsal_host, "_database_process_proof"), \
                 patch.object(rehearsal_host, "run", return_value=SimpleNamespace(returncode=0, stdout="")):
                result = rehearsal_host._recover(config, State(), "recover-interrupted")
            self.assertEqual(result["phase"], "recovered")

    def test_recovery_idle_verification_rejects_interrupted_worker_with_unknown_pid(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-interrupted-unknown-") as temporary:
            path = Path(temporary) / "state.json"
            path.write_text(json.dumps({"status": "interrupted", "phase": "capture", "pid": "unknown"}),
                            encoding="utf-8")
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "invalid worker PID"):
                rehearsal_host._verify_site_refresh_idle(
                    {"profile": "production-paired", "siteRefreshState": str(path)}, recovery=True)

    def test_production_lock_reuses_existing_publisher_inode_without_chmod(self):
        if os.geteuid() == 0:
            self.skipTest("requires an unprivileged publisher-owned lock fixture")
        with tempfile.TemporaryDirectory(prefix="ikpk-existing-publisher-lock-") as temporary:
            lock = Path(temporary) / ".publication.lock"; lock.write_bytes(b""); lock.chmod(0o600)
            before = lock.stat()
            config = {"profile": "production-paired", "publicationLock": str(lock), "cmsUser": "ikpk-cms"}
            with patch.object(rehearsal_host, "PRODUCTION_PUBLICATION_LOCK", lock):
                with patch.object(rehearsal_host.pwd, "getpwnam", return_value=type("Account", (), {"pw_uid": os.getuid(), "pw_gid": os.getgid()})()):
                    with rehearsal_host._destination_publication_lock(config):
                        during = lock.stat()
                        self.assertEqual((during.st_dev, during.st_ino, stat.S_IMODE(during.st_mode), during.st_uid),
                                         (before.st_dev, before.st_ino, stat.S_IMODE(before.st_mode), before.st_uid))
            after = lock.stat()
            self.assertEqual((after.st_dev, after.st_ino, stat.S_IMODE(after.st_mode), after.st_uid),
                             (before.st_dev, before.st_ino, stat.S_IMODE(before.st_mode), before.st_uid))

    def test_production_lock_fails_closed_when_shared_inode_is_missing(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-missing-publisher-lock-") as temporary:
            lock = Path(temporary) / ".publication.lock"
            config = {"profile": "production-paired", "publicationLock": str(lock), "cmsUser": "ikpk-cms"}
            with patch.object(rehearsal_host, "PRODUCTION_PUBLICATION_LOCK", lock):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "shared publication lock is missing"):
                    with rehearsal_host._destination_publication_lock(config):
                        self.fail("missing shared publisher lock must refuse")
            self.assertFalse(lock.exists())

    def test_production_lock_fails_closed_for_existing_unwritable_lock(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-unwritable-publisher-lock-") as temporary:
            lock = Path(temporary) / ".publication.lock"; lock.write_bytes(b""); lock.chmod(0o400)
            config = {"profile": "production-paired", "publicationLock": str(lock), "cmsUser": "ikpk-cms"}
            with patch.object(rehearsal_host, "PRODUCTION_PUBLICATION_LOCK", lock):
                with patch.object(rehearsal_host.pwd, "getpwnam", return_value=type("Account", (), {"pw_uid": os.getuid(), "pw_gid": os.getgid()})()):
                    with self.assertRaisesRegex(rehearsal_host.HostFailure, "0600 regular file"):
                        with rehearsal_host._destination_publication_lock(config):
                            self.fail("unwritable existing lock must refuse")

    def test_production_lock_fails_closed_when_existing_lock_is_busy(self):
        if os.geteuid() == 0:
            self.skipTest("requires an unprivileged publisher-owned lock fixture")
        with tempfile.TemporaryDirectory(prefix="ikpk-busy-publisher-lock-") as temporary:
            lock = Path(temporary) / ".publication.lock"; lock.write_bytes(b""); lock.chmod(0o600)
            config = {"profile": "production-paired", "publicationLock": str(lock), "cmsUser": "ikpk-cms"}
            publisher_fd = os.open(lock, os.O_RDWR)
            try:
                import fcntl
                fcntl.flock(publisher_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                with patch.object(rehearsal_host, "PRODUCTION_PUBLICATION_LOCK", lock), \
                     patch.object(rehearsal_host.pwd, "getpwnam", return_value=type("Account", (), {"pw_uid": os.getuid(), "pw_gid": os.getgid()})()):
                    with self.assertRaisesRegex(rehearsal_host.HostFailure, "another publisher"):
                        with rehearsal_host._destination_publication_lock(config):
                            self.fail("busy publisher lock must refuse")
            finally:
                os.close(publisher_fd)

    def test_production_static_uses_shared_publication_lock(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-no-paired-lock-") as temporary:
            lock = Path(temporary) / ".publication.lock"
            lock.write_bytes(b""); lock.chmod(0o600)
            config = {"profile": "production-static", "publicationLock": str(lock), "cmsUser": "ikpk-cms"}
            with patch.object(rehearsal_host, "PRODUCTION_PUBLICATION_LOCK", lock):
                with patch.object(rehearsal_host.pwd, "getpwnam", return_value=type("Account", (), {"pw_uid": os.getuid(), "pw_gid": os.getgid()})()):
                    with rehearsal_host._destination_publication_lock(config):
                        self.assertTrue(lock.exists())

    def test_staging194_uses_same_fixed_publication_lock_and_fails_closed_if_missing(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-staging-shared-lock-") as temporary:
            lock = Path(temporary) / ".publication.lock"
            config = {"profile": "staging194", "publicationLock": str(lock), "cmsUser": "ikpk-cms"}
            with patch.object(rehearsal_host, "PRODUCTION_PUBLICATION_LOCK", lock), \
                 patch.object(rehearsal_host.pwd, "getpwnam", return_value=type("Account", (), {"pw_uid": os.getuid(), "pw_gid": os.getgid()})()):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "shared publication lock is missing"):
                    with rehearsal_host._destination_publication_lock(config):
                        self.fail("staging cleanup must refuse without the transport inode")
                lock.write_bytes(b"")
                lock.chmod(0o600)
                with rehearsal_host._destination_publication_lock(config):
                    self.assertTrue(lock.exists())

    def test_production_pre_activation_failure_reopens_without_rewriting_verified_old_database(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-paired-no-mutation-recover-") as temporary:
            root = Path(temporary); cms = root / "cms"; static = root / "static"
            cms.mkdir(); static.mkdir(); (static / "index.html").write_text("old", encoding="utf-8")
            current_cms, current_static = root / "current-cms", root / "current-static"
            current_cms.symlink_to(cms); current_static.symlink_to(static)
            database = root / "data.sqlite"
            db = sqlite3.connect(database); db.execute("PRAGMA journal_mode=WAL")
            db.execute("PRAGMA wal_autocheckpoint=0"); db.execute("CREATE TABLE content (body TEXT)")
            db.execute("INSERT INTO content VALUES ('unchanged')"); db.commit()
            pre_checkpoint_sha = sha(database.read_bytes())
            db.execute("PRAGMA wal_checkpoint(TRUNCATE)"); post_checkpoint_sha = sha(database.read_bytes())
            db.close()
            self.assertNotEqual(pre_checkpoint_sha, post_checkpoint_sha)
            op, source = "pre-activation", "a" * 40
            uploads = root / "uploads"; uploads.mkdir()
            pair = {"cmsPath": str(cms.resolve()), "staticPath": str(static.resolve()),
                    "databaseSha256": pre_checkpoint_sha,
                    "staticTreeSha256": rehearsal_host._tree_sha256(static), "cmsPayloadSha256": "payload",
                    "mediaStateSha256": rehearsal_host._media_state_sha256([]),
                    "cmsSourceEnvironment": {key: None for key in rehearsal_host.PAIRED_CMS_ENV_KEYS}}
            backup = root / "backup" / op; backup.mkdir(parents=True)
            backup_database = backup / "database.sqlite"
            source = sqlite3.connect(database); target = sqlite3.connect(backup_database)
            source.backup(target); target.close(); source.close()
            manifest = {"databaseSha256": sha(backup_database.read_bytes()),
                        "postCheckpointLiveSha256": post_checkpoint_sha}
            (backup / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")

            class State:
                rows = [{"record": "start", "operationId": op, "sourceSha": source, "oldPair": pair},
                        {"record": "fenced-baseline", "operationId": op, "oldPair": pair}]
                def _is_committed(self, _): return False
                def _is_recovered(self, _): return False
                def _operation_rows(self, _): return self.rows
                def phase(self, _): return {"phase": "fenced"}
                def confirm_fence(self, *_): pass
                def require_restore_allowed(self, *_): pass
                def recover(self, _, verify_old, reopen):
                    if not verify_old() or not reopen(): raise AssertionError("safe reopen failed")

            config = {"profile": "production-paired", "cmsDatabase": str(database),
                      "backupRoot": str(root / "backup"), "currentCms": str(current_cms),
                      "currentStatic": str(current_static), "cmsUnit": "cms.service", "writerUnits": [],
                      "cmsHealthUrl": "http://cms/health", "siteHealthUrl": "https://ikpk.su/",
                      "cmsSourceEnvironment": {}, "mediaRoots": [{"prefix": "/uploads/", "path": str(uploads)}]}
            self.assertEqual(sha(database.read_bytes()), manifest["postCheckpointLiveSha256"])
            self.assertEqual(sha(backup_database.read_bytes()), manifest["databaseSha256"])
            self.assertEqual(str(current_cms.resolve()), pair["cmsPath"])
            self.assertEqual(str(current_static.resolve()), pair["staticPath"])
            check = sqlite3.connect(str(backup_database))
            self.assertEqual(check.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            check.close()
            complete = lambda *args, **_kwargs: subprocess.CompletedProcess(args, 0, "", "")
            with patch.object(rehearsal_host, "_start_acquisition"), patch.object(rehearsal_host, "_write_gate"), \
                 patch.object(rehearsal_host, "_verify_fence"), patch.object(rehearsal_host, "_stop_writers"), \
                 patch.object(rehearsal_host, "_assert_no_database_handles"), \
                 patch.object(rehearsal_host, "_set_flag"), patch.object(rehearsal_host, "_write_paired_cms_source_env"), \
                 patch.object(rehearsal_host, "_wait_health"), patch.object(rehearsal_host, "_service_pid", return_value=1), \
                 patch.object(rehearsal_host, "_database_process_proof", return_value={}), \
                 patch.object(rehearsal_host, "_cms_payload_sha256", return_value="payload"), \
                 patch.object(rehearsal_host, "_copy_atomic") as copy_db, patch.object(rehearsal_host, "_restore_media") as restore_media, \
                 patch.object(rehearsal_host, "run", side_effect=complete):
                result = rehearsal_host._recover(config, State(), op)
            self.assertEqual(result["dataRestored"], False)
            self.assertEqual(sha(database.read_bytes()), post_checkpoint_sha)
            copy_db.assert_not_called(); restore_media.assert_not_called()

    def test_staged_restore_after_partial_media_never_uses_no_mutation_reopen(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-partial-media-restore-") as temporary:
            root = Path(temporary); op = "partial-media"
            archive_bytes = backup_archive(op)
            server_backup = root / "backups" / op; offhost = server_backup / "offhost-backup"
            offhost.mkdir(parents=True); (offhost / "backup.tar").write_bytes(archive_bytes)
            with tarfile.open(fileobj=io.BytesIO(archive_bytes), mode="r:") as archive:
                archive.extractall(offhost)
            offhost_manifest = json.loads((offhost / "manifest.json").read_text())
            (server_backup / "manifest.json").write_text(json.dumps({**offhost_manifest,
                "archiveSha256": sha(archive_bytes)}), encoding="utf-8")
            database = root / "live.sqlite"; shutil.copy2(offhost / "database.sqlite", database)
            uploads = root / "uploads"; uploads.mkdir(); (uploads / "photo.jpg").write_bytes(b"partially restored")
            cms = root / "cms"; cms.mkdir(); static = root / "static"; static.mkdir()
            (static / "index.html").write_text("old", encoding="utf-8")
            current_cms, current_static = root / "current-cms", root / "current-static"
            current_cms.symlink_to(cms); current_static.symlink_to(static)
            old_pair = {"cmsPath": str(cms.resolve()), "staticPath": str(static.resolve()),
                        "staticTreeSha256": rehearsal_host._tree_sha256(static), "cmsPayloadSha256": "payload",
                        "cmsSourceEnvironment": {key: None for key in rehearsal_host.PAIRED_CMS_ENV_KEYS}}
            class State:
                rows = [{"record": "start", "operationId": op, "sourceSha": "a" * 40, "oldPair": old_pair}]
                def _is_committed(self, _): return False
                def _is_recovered(self, _): return False
                def _operation_rows(self, _): return self.rows
                def confirm_fence(self, *_): pass
                def require_restore_allowed(self, *_): pass
                def _append(self, row): self.rows.append(row)
            config = {"profile": "production-paired", "cmsDatabase": str(database), "backupRoot": str(root / "backups"),
                      "currentCms": str(current_cms), "currentStatic": str(current_static),
                      "cmsUser": getpass.getuser(),
                      "releaseRoot": str(root), "staticReleaseRoot": str(root),
                      "mediaRoots": [{"prefix": "/uploads/", "path": str(uploads)}]}
            with patch.object(rehearsal_host, "_start_acquisition"), patch.object(rehearsal_host, "_write_gate"), \
                 patch.object(rehearsal_host, "_verify_fence"), patch.object(rehearsal_host, "_stop_writers"), \
                 patch.object(rehearsal_host, "_assert_no_database_handles"), \
                 patch.object(rehearsal_host, "_cms_payload_sha256", return_value="payload"), \
                 patch.object(rehearsal_host, "_set_flag"), patch.object(rehearsal_host.os, "chown"), \
                 patch.object(rehearsal_host, "_copy_atomic", wraps=rehearsal_host._copy_atomic) as copy_db:
                result = rehearsal_host._recover(config, State(), op, stage_only=True,
                                                 expected_fingerprint="sha256:" + "c" * 64)
            self.assertEqual(result["phase"], "restore-staged")
            self.assertEqual((uploads / "photo.jpg").read_bytes(), b"image bytes")
            copy_db.assert_called_once()

    def test_production_restore_finalize_requires_matching_staged_database_and_retries_from_operation_journal(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-paired-restore-finalize-") as temporary:
            root = Path(temporary)
            old_cms, old_static = root / "cms-release", root / "static-release"
            old_cms.mkdir(); old_static.mkdir()
            (old_static / "index.html").write_text("old site", encoding="utf-8")
            uploads = root / "uploads"; uploads.mkdir()
            current_cms, current_static = root / "current-cms", root / "current-static"
            current_cms.symlink_to(old_cms); current_static.symlink_to(old_static)
            database = root / "data.sqlite"; database.write_bytes(b"restored database")
            op, source_sha, fingerprint = "restore-op", "a" * 40, "sha256:" + "b" * 64
            payload_sha = rehearsal_host._cms_payload_sha256(old_cms, uploads)
            media_state_sha = rehearsal_host._media_state_sha256([])
            media_manifest_sha = "c" * 64

            class State:
                rows = [
                    {"record": "start", "operationId": op, "sourceSha": source_sha,
                     "oldPair": {"cmsPath": str(old_cms.resolve()), "staticPath": str(old_static.resolve()),
                                 "staticTreeSha256": rehearsal_host._tree_sha256(old_static),
                                 "cmsPayloadSha256": payload_sha,
                                 "mediaStateSha256": media_state_sha,
                                 "cmsSourceEnvironment": {key: None for key in rehearsal_host.PAIRED_CMS_ENV_KEYS}}},
                    {"record": "restore-prepared", "operationId": op, "databaseSha256": sha(database.read_bytes()),
                     "staticTreeSha256": rehearsal_host._tree_sha256(old_static), "fingerprint": fingerprint,
                     "mediaManifestSha256": media_manifest_sha, "mediaStateSha256": media_state_sha},
                ]
                recovered = False
                def _is_committed(self, _op): return False
                def _is_recovered(self, _op): return self.recovered
                def _operation_rows(self, _op): return self.rows
                def _append(self, row): self.rows.append(row)
                def recover(self, _op, verify_restored, verify_reopened):
                    if not verify_restored() or not verify_reopened(): raise AssertionError("recovery verification failed")
                    self.recovered = True

            state = State()
            config = {"profile": "production-paired", "cmsDatabase": str(database), "cmsUnit": "cms.service",
                      "writerUnits": [], "cmsHealthUrl": "http://cms/health", "siteHealthUrl": "https://ikpk.su/",
                      "currentCms": str(current_cms), "currentStatic": str(current_static), "releaseRoot": str(root),
                      "backupRoot": str(root / "backups"),
                      "staticReleaseRoot": str(root), "mediaRoots": [{"prefix": "/uploads/", "path": str(uploads)}]}
            complete = lambda *args, **_kwargs: subprocess.CompletedProcess(args, 0, "", "")
            with patch.object(rehearsal_host, "_backup_manifest", return_value={
                     "mediaManifestSha256": media_manifest_sha, "media": []}), \
                 patch.object(rehearsal_host, "_write_paired_cms_source_env"), \
                 patch.object(rehearsal_host, "_service_pid", return_value=123), \
                 patch.object(rehearsal_host, "_database_process_proof", return_value={}), \
                 patch.object(rehearsal_host, "_wait_health"), patch.object(rehearsal_host, "_set_flag"), \
                 patch.object(rehearsal_host, "_write_gate"), patch.object(rehearsal_host, "run", side_effect=complete):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "identity|changed"):
                    rehearsal_host._recover(config, state, op,
                        finalize_restore_fingerprint="sha256:" + "c" * 64)
                (uploads / "unexpected.jpg").write_bytes(b"changed media")
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "media bytes or permissions"):
                    rehearsal_host._recover(config, state, op,
                        finalize_restore_fingerprint=fingerprint)
                (uploads / "unexpected.jpg").unlink()
                result = rehearsal_host._recover(config, state, op,
                    finalize_restore_fingerprint=fingerprint)
                self.assertEqual(result["phase"], "recovered")
                repeated = rehearsal_host._recover(config, state, op,
                    finalize_restore_fingerprint=fingerprint)
                self.assertEqual(repeated["phase"], "recovered")
                self.assertFalse(any(row.get("record") == "restore-provenance-recorded" for row in state.rows))

    def test_production_restore_stage_retry_leaves_cms_closed(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-paired-restore-stage-retry-") as temporary:
            root = Path(temporary); cms = root / "cms"; static = root / "static"
            cms.mkdir(); static.mkdir(); database = root / "data.sqlite"; database.write_bytes(b"restored")
            op = "restore-stage-retry"
            class State:
                rows = [{"record": "start", "operationId": op, "sourceSha": "a" * 40,
                         "oldPair": {"cmsPath": str(cms), "staticPath": str(static),
                                     "staticTreeSha256": rehearsal_host._tree_sha256(static)}},
                        {"record": "restore-prepared", "operationId": op, "databaseSha256": sha(database.read_bytes()),
                         "fingerprint": "b" * 64}]
                def _is_committed(self, _op): return False
                def _is_recovered(self, _op): return False
                def _operation_rows(self, _op): return self.rows
            config = {"profile": "production-paired", "cmsDatabase": str(database)}
            result = rehearsal_host._recover(config, State(), op, stage_only=True, expected_fingerprint="b" * 64)
            self.assertEqual(result["phase"], "restore-staged")

    def test_production_paired_static_retry_builds_prod_dist_with_operation_bound_capture(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-paired-static-retry-") as temporary:
            root = Path(temporary)
            source_sha, operation_id = "a" * 40, "prod-retry-01"
            source = root / "releases" / f"{source_sha}-{operation_id}"
            capture = source / ".staging193-rehearsal" / operation_id / "capture"
            capture.mkdir(parents=True)
            (source / "web").mkdir()
            config = {"profile": "production-paired", "releaseRoot": str(root / "releases"),
                      "staticReleaseRoot": str(root / "static"), "currentStatic": str(root / "current"),
                      "cmsHealthUrl": "http://127.0.0.1/health", "siteHealthUrl": "https://ikpk.su/",
                      "stateDir": str(root / "state")}
            class State:
                def phase(self, _operation_id):
                    return {"phase": "new-pair-accepted", "sourceSha": source_sha}
                def _operation_rows(self, _operation_id):
                    return []
            args = Namespace(operation_id=operation_id, source_sha=source_sha, browser_digest=None)
            built = source / "web" / "dist"
            stored_release = root / "static" / "candidate"
            stored_release.mkdir(parents=True)
            (stored_release / "release.json").write_text(json.dumps({"snapshotId": "snap:test"}),
                                                          encoding="utf-8")
            with patch.object(rehearsal_host, "_candidate_root", return_value=source), \
                 patch.object(rehearsal_host, "_verify_fence"), \
                 patch.object(rehearsal_host, "_build_static", return_value=(built, "b" * 64)) as build, \
                 patch.object(rehearsal_host, "_store_static", return_value=stored_release):
                result = rehearsal_host._static_publish(config, State(), args)
            self.assertEqual(result["phase"], "browser-check-required")
            self.assertEqual(build.call_args.args, (config, source, capture))
            self.assertEqual(build.call_args.kwargs["operation_id"], operation_id)

    def test_staging194_paired_build_requests_occurrence_registration_links(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-paired-registration-") as temporary:
            root = Path(temporary)
            source_sha, operation_id = "a" * 40, "staging-registration"
            capture = root / ".staging193-rehearsal" / operation_id / "capture"
            capture.mkdir(parents=True)
            config = {"profile": "staging194", "siteBaseUrl": "https://194.226.99.10",
                      "staticReleaseRoot": str(root / "static")}
            state = SimpleNamespace(phase=lambda _op: {"phase": "cms-activated", "sourceSha": source_sha})

            def stop_at_build(_config, _cwd, argv, **kwargs):
                if argv[:2] != ["/usr/bin/npm", "run"]:
                    snapshot = root / "web/.snapshot/snapshot.json"
                    snapshot.parent.mkdir(parents=True, exist_ok=True)
                    snapshot.write_text('{"snapshotId":"snap:test"}', encoding="utf-8")
                    return ""
                self.assertEqual(argv, ["/usr/bin/npm", "run", "build:demo193", "--",
                                        "--staging194-registration-links"])
                environment = kwargs["environment"]
                self.assertEqual(environment["DEMO_FORMS"], "stub")
                self.assertEqual(environment["PAYMENT_ROLE"], "ci")
                self.assertEqual(environment["CHAT_LOADER_SRC"], "none")
                raise RuntimeError("paired staging build observed")

            with patch.object(rehearsal_host, "_candidate_root", return_value=root), \
                 patch.object(rehearsal_host, "_verify_fence"), \
                 patch.object(rehearsal_host, "_validate_prepared_web_dependencies"), \
                 patch.object(rehearsal_host, "_run_as_cms", side_effect=stop_at_build):
                with self.assertRaisesRegex(RuntimeError, "paired staging build observed"):
                    rehearsal_host._static_publish(config, state, Namespace(
                        operation_id=operation_id, source_sha=source_sha, browser_digest=None))

    def test_browser_retry_reuses_retained_static_candidate_and_sealed_capture(self):
        for host_profile, capture_profile in (("production-paired", "production-static"),
                                              ("staging194", None)):
            with self.subTest(host_profile=host_profile, capture_profile=capture_profile), tempfile.TemporaryDirectory(
                    prefix="ikpk-browser-retry-") as temporary:
                root = Path(temporary)
                source_sha, operation_id = "a" * 40, "browser-retry"
                source = root / "releases" / f"{source_sha}-{operation_id}"
                snapshot = source / "web/.snapshot/snapshot.json"
                snapshot.parent.mkdir(parents=True)
                snapshot.write_text(json.dumps({"snapshotId": "snap:retry", "captureProof": {
                    "captureId": operation_id}}), encoding="utf-8")
                capture = source / ".staging193-rehearsal" / operation_id / "capture"
                capture.mkdir(parents=True)
                capture_manifest = {"operationId": operation_id, "sourceSha": source_sha}
                if capture_profile is not None:
                    capture_manifest["profile"] = capture_profile
                (capture / "manifest.json").write_text(json.dumps(capture_manifest), encoding="utf-8")
                static_root = root / "static"
                release = static_root / f"{source_sha}-{operation_id}"
                release.mkdir(parents=True)
                (release / "index.html").write_text("candidate", encoding="utf-8")
                digest = rehearsal_host._tree_sha256(release)
                (release / "release.json").write_text(json.dumps({"commit": source_sha,
                    "operationId": operation_id, "snapshotId": "snap:retry", "staticTreeSha256": digest}),
                    encoding="utf-8")
                config = {"profile": host_profile, "releaseRoot": str(root / "releases"),
                          "staticReleaseRoot": str(static_root)}

                class State:
                    def phase(self, _operation_id):
                        return {"phase": "cms-activated", "sourceSha": source_sha}

                with patch.object(rehearsal_host, "_candidate_root", return_value=source), \
                     patch.object(rehearsal_host, "_verify_fence"), \
                     patch.object(rehearsal_host, "_build_static") as build:
                    with self.assertRaisesRegex(rehearsal_host.HostFailure, "browser acceptance digest"):
                        rehearsal_host._static_publish(config, State(), Namespace(
                            operation_id=operation_id, source_sha=source_sha, browser_digest="0" * 64))
                    retry = rehearsal_host._static_publish(config, State(), Namespace(
                        operation_id=operation_id, source_sha=source_sha, browser_digest=None))
                self.assertEqual(retry["phase"], "browser-check-required")
                self.assertEqual(retry["staticTreeSha256"], digest)
                self.assertEqual(retry["snapshotId"], "snap:retry")
                build.assert_not_called()
                if host_profile == "staging194":
                    (capture / "manifest.json").write_text(json.dumps({"operationId": operation_id,
                        "sourceSha": source_sha, "profile": "production-static"}), encoding="utf-8")
                    with patch.object(rehearsal_host, "_verify_fence"):
                        with self.assertRaisesRegex(rehearsal_host.HostFailure,
                                "retained static candidate differs from its sealed operation capture"):
                            rehearsal_host._static_publish(config, State(), Namespace(
                                operation_id=operation_id, source_sha=source_sha, browser_digest=None))
                    build.assert_not_called()

    def test_initial_prod_config_template_binds_real_profile_and_all_writer_routes(self):
        config = json.loads((ROOT / "scripts/initial-prod-rehearsal.json").read_text(encoding="utf-8"))
        rehearsal_host._validate_target_binding(config)
        self.assertEqual(config["profile"], "initial-prod")
        self.assertEqual(config["initialOperationId"], rehearsal_host.INITIAL_PROD_OPERATION_ID)
        self.assertEqual(config["paymentEndpointProd"], rehearsal_host.INITIAL_PROD_PAYMENT_ENDPOINT)
        self.assertEqual(config["writerUnits"], ["ikpk-cms.service"])
        self.assertEqual(len(config["writerProbeUrls"]), len(config["writerPrefixes"]))
        self.assertEqual(config["targetHost"], rehearsal_host.INITIAL_PROD_HOST)
        self.assertEqual(config["allowedSourceRef"], "refs/heads/main")

    def test_production_static_config_isolated_and_bound_to_current_production_data(self):
        config = json.loads((ROOT / "scripts/production-static-rehearsal.json").read_text(encoding="utf-8"))
        rehearsal_host._validate_target_binding(config)
        self.assertEqual(config["profile"], "production-static")
        self.assertNotEqual(config["stateDir"], "/var/lib/ikpk-rehearsal/initial-prod")
        self.assertNotEqual(config["stateDir"], "/var/lib/ikpk-rehearsal/staging194")
        self.assertEqual(config["cmsDatabase"], "/var/lib/ikpk-cms/trial/data/data.db")
        self.assertEqual(config["currentStatic"], "/var/www/ikpk/current")
        self.assertEqual(config["staticReleaseRoot"], "/var/www/ikpk/releases")
        for changed in ({**config, "targetHost": "194.226.99.10"},
                        {**config, "currentStatic": "/opt/ikpk-cms/current"},
                        {**config, "cmsDatabase": "/tmp/unrelated.db"},
                        {**config, "mediaRoots": []}):
            with self.subTest(changed=changed), self.assertRaises(rehearsal_host.HostFailure):
                rehearsal_host._validate_target_binding(changed)

    def test_initial_prod_ci_admission_uses_exact_canonical_main_push_run(self):
        sha = "a" * 40
        run_row = {"databaseId": 123, "headSha": sha, "event": "push", "status": "completed",
                   "conclusion": "success", "attempt": 2, "workflowName": "Tests",
                   "headBranch": "main", "createdAt": "2026-10-19T09:00:00Z"}
        jobs = {"jobs": [{"name": name, "status": "completed", "conclusion": "success"}
                         for name in operator.REQUIRED_TEST_JOBS]}
        outputs = iter(("", "pgorbachev/ikpk", sha, json.dumps([run_row]), json.dumps(jobs)))
        commands = []
        def fake_capture(argv):
            commands.append(argv)
            return next(outputs)
        with patch.object(operator, "capture", side_effect=fake_capture):
            provenance = operator.validate_sha_and_ci(sha, "initial-prod")
        self.assertEqual((provenance["ref"], provenance["headBranch"], provenance["runId"], provenance["attempt"]),
                         ("refs/heads/main", "main", 123, 2))
        self.assertIn(f"repos/{operator.CANONICAL_REPOSITORY}/git/ref/heads/main", " ".join(commands[2]))

    def test_initial_prod_binding_is_fixed_to_main_target_and_operation(self):
        data = {"profile": "initial-prod", "allowedSourceRef": "refs/heads/main",
                "targetHost": "89.111.184.196", "initialOperationId": "initial-prod-20261019-A-01",
                "siteRefreshState": "/var/www/ikpk/shared/site-refresh/state.json",
                "publicationLock": str(rehearsal_host.PRODUCTION_PUBLICATION_LOCK),
                "sitePublicationMarker": "/var/lib/ikpk-rehearsal/site-publication/host-publication.json",
                "cmsHealthUrl": "http://127.0.0.1:1337/_health",
                "siteHealthUrl": "https://ikpk.su/", "siteBaseUrl": "https://ikpk.su",
                "siteReleaseUrl": "https://ikpk.su/release.json",
                "preserveProbeUrl": "https://ikpk.su/", "paymentStatusProbeUrl": "https://ikpk.su/api/payments/rehearsal/status",
                "siteProbeUrls": ["https://ikpk.su/"], "writerProbeUrls": ["https://ikpk.su/api"]}
        rehearsal_host._validate_target_binding(data)
        for changed in ({**data, "targetHost": "194.226.99.10"},
                        {**data, "allowedSourceRef": "refs/heads/dev"},
                        {**data, "initialOperationId": "another-operation"},
                        {**data, "siteProbeUrls": ["https://194.226.99.10/"]}):
            with self.subTest(changed=changed), self.assertRaises(rehearsal_host.HostFailure):
                rehearsal_host._validate_target_binding(changed)

    def test_initial_prod_recovery_refuses_before_opening_state(self):
        args = Namespace(profile="initial-prod", action="recover",
                          operation_id="initial-prod-20261019-A-01", backup_sha256=None)
        config = {"profile": "initial-prod", "stateDir": "/var/lib/ikpk/initial-prod"}
        with patch.object(rehearsal_host.os, "geteuid", return_value=0), \
             patch.object(rehearsal_host, "_root_config", return_value=config) as load_config, \
             patch.object(rehearsal_host, "RehearsalState") as state:
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "recovery is disabled"):
                rehearsal_host.dispatch(args)
        load_config.assert_called_once_with(rehearsal_host.INITIAL_PROD_CONFIG_PATH, expected_profile="initial-prod")
        state.assert_not_called()

    def test_initial_prod_operator_refuses_recovery_before_any_ssh(self):
        args = Namespace(profile="initial-prod", host=None, command="recover",
                         operation_id="initial-prod-20261019-A-01", backup_dir=None)
        with patch.object(operator, "ssh_remote", side_effect=AssertionError("must not connect")):
            with self.assertRaisesRegex(operator.Refusal, "no DB restore command"):
                operator.invoke(args)

    def test_inactive_initial_prod_old_pair_records_no_fake_process_proof(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-inactive-prod-baseline-") as temporary:
            root = Path(temporary)
            database = root / "data.db"
            database.write_bytes(b"existing production database")
            environment_file = root / "trial.env"
            environment_file.write_text("# no database overrides\n", encoding="utf-8")
            cms, static, uploads = root / "cms", root / "static", root / "uploads"
            for directory in (cms, static, uploads):
                directory.mkdir()
            config = {"profile": "initial-prod", "currentCms": str(root / "current-cms"),
                      "currentStatic": str(root / "current-static"), "cmsDatabase": str(database),
                      "mediaRoots": [{"prefix": "/uploads/", "path": str(uploads)}],
                      "cmsUnit": "ikpk-cms.service"}
            def command(argv, **kwargs):
                prop = argv[2]
                if "ActiveState" in prop:
                    value = "inactive\n"
                elif "MainPID" in prop:
                    value = "0\n"
                elif "EnvironmentFiles" in prop:
                    value = f"{environment_file} (ignore_errors=no)\n"
                else:
                    value = f"DATABASE_CLIENT=sqlite DATABASE_FILENAME={database} HOME=/var/lib/ikpk-cms/trial/data\n"
                return subprocess.CompletedProcess(argv, 0, stdout=value, stderr="")
            with patch.object(rehearsal_host, "_current_target", side_effect=[cms, static]), \
                 patch.object(rehearsal_host, "_cms_payload_sha256", return_value="a" * 64), \
                 patch.object(rehearsal_host, "_tree_sha256", return_value="b" * 64), \
                 patch.object(rehearsal_host, "_config_sha256", return_value="c" * 64), \
                 patch.object(rehearsal_host, "INITIAL_PROD_CMS_ENV_FILE", environment_file), \
                 patch.object(rehearsal_host, "run", side_effect=command), \
                 patch.object(rehearsal_host, "_database_process_proof", side_effect=AssertionError("fake proof")):
                result = rehearsal_host._old_pair(config)
            self.assertEqual(result["cmsDatabaseProof"], {
                "kind": "inactive-configured-db", "activeState": "inactive", "mainPid": 0,
                "database": str(database.resolve()), "configSha256": "c" * 64,
                "environmentFile": str(environment_file), "databaseClient": "sqlite"})

            def extra_environment_command(argv, **kwargs):
                result = command(argv, **kwargs)
                if "EnvironmentFiles" in argv[2]:
                    return subprocess.CompletedProcess(argv, 0,
                        stdout=f"{environment_file} (ignore_errors=no) /etc/ikpk-cms/extra.env (ignore_errors=no)\n",
                        stderr="")
                return result

            with patch.object(rehearsal_host, "_current_target", side_effect=[cms, static]), \
                 patch.object(rehearsal_host, "_cms_payload_sha256", return_value="a" * 64), \
                 patch.object(rehearsal_host, "_tree_sha256", return_value="b" * 64), \
                 patch.object(rehearsal_host, "_config_sha256", return_value="c" * 64), \
                 patch.object(rehearsal_host, "INITIAL_PROD_CMS_ENV_FILE", environment_file), \
                 patch.object(rehearsal_host, "run", side_effect=extra_environment_command):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "unreviewed CMS environment-file set"):
                    rehearsal_host._old_pair(config)

    def test_staging_old_pair_still_requires_a_live_database_process_proof(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-active-staging-baseline-") as temporary:
            root = Path(temporary)
            database = root / "data.db"
            database.write_bytes(b"staging database")
            config = {"profile": "staging194", "cmsUnit": "ikpk-cms.service",
                      "currentCms": str(root / "current-cms"), "currentStatic": str(root / "current-static"),
                      "cmsDatabase": str(database),
                      "mediaRoots": [{"prefix": "/uploads/", "path": str(root)}]}
            with patch.object(rehearsal_host, "_current_target", side_effect=[root, root]), \
                 patch.object(rehearsal_host, "_cms_payload_sha256", return_value="a" * 64), \
                 patch.object(rehearsal_host, "_tree_sha256", return_value="b" * 64), \
                 patch.object(rehearsal_host, "_config_sha256", return_value="c" * 64), \
                 patch.object(rehearsal_host, "_service_pid", side_effect=rehearsal_host.HostFailure("CMS service has no live MainPID")):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "live MainPID"):
                    rehearsal_host._old_pair(config)

    def test_host_binding_rejects_wrong_host_and_cross_host_probe_urls(self):
        data = {"allowedSourceRef": "refs/heads/main", "targetHost": "194.226.99.10",
                "siteRefreshState": "/var/lib/ikpk-cms-prototype193/staging/site-refresh194/state/state.json",
                "publicationLock": str(rehearsal_host.PRODUCTION_PUBLICATION_LOCK),
                "cmsEnvironmentFile": "/etc/ikpk-cms/site-build-current194.env",
                "sitePublicationMarker": "/var/lib/ikpk-rehearsal/site-publication/host-publication.json",
                "cmsHealthUrl": "http://127.0.0.1:1338/_health",
                "siteHealthUrl": "https://194.226.99.10/", "siteBaseUrl": "https://194.226.99.10",
                "siteReleaseUrl": "https://194.226.99.10/release.json",
                "preserveProbeUrl": "https://194.226.99.10/",
                "paymentStatusProbeUrl": "https://194.226.99.10/api/payments/rehearsal/status",
                "siteProbeUrls": ["https://194.226.99.10/"],
                "writerProbeUrls": ["https://194.226.99.10/api"]}
        rehearsal_host._validate_target_binding(data)
        for changed in (
            {**data, "targetHost": "193.124.115.99"},
            {**data, "cmsHealthUrl": "https://ikpk.su/_health"},
            {**data, "siteProbeUrls": ["https://193.124.115.99/"]},
            {**data, "writerProbeUrls": ["https://193.124.115.99/api"]},
        ):
            with self.subTest(changed=changed):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "staging194"):
                    rehearsal_host._validate_target_binding(changed)

    def _activate_for_media_probe_test(self, media_inventory, cms_health_url="http://127.0.0.1:1338/_health",
                                       profile="staging194-dev"):
        with tempfile.TemporaryDirectory(prefix="ikpk-cms-media-probe-") as temporary:
            root = Path(temporary)
            live_database = root / "live.sqlite"
            live_database.write_bytes(b"old database")
            capture = root / "capture"
            capture.mkdir()
            (capture / "media-manifest.json").write_text(
                json.dumps({"media": media_inventory}), encoding="utf-8")
            config = {"profile": profile, "cmsDatabase": str(live_database), "currentCms": str(root / "current"),
                      "releaseRoot": str(root / "releases"), "cmsUnit": "ikpk-cms-prototype193.service",
                      "cmsHealthUrl": cms_health_url}
            commands = []

            def run_command(argv, **kwargs):
                commands.append(argv)
                return subprocess.CompletedProcess(argv, 0, stdout="", stderr="")

            with patch.object(rehearsal_host, "_assert_no_database_handles"), \
                 patch.object(rehearsal_host, "_copy_atomic"), \
                 patch.object(rehearsal_host, "_switch_pointer"), \
                 patch.object(rehearsal_host, "_wait_health"), \
                 patch.object(rehearsal_host, "_service_pid", return_value=123), \
                 patch.object(rehearsal_host, "_database_process_proof", return_value={}), \
                 patch.object(rehearsal_host, "run", side_effect=run_command):
                rehearsal_host._activate_cms(config, root / "new-release", root / "candidate.db", capture)
            return [argv for argv in commands if argv[0] == "/usr/bin/curl"]

    def test_cms_activation_probes_upload_when_sorted_manifest_starts_with_legacy_media(self):
        legacy = {"url": "/media/_w/1200/uploads/0acd713c-1477-4c6c-93ad-1596d2a17304.webp",
                  "originalName": "_w/1200/uploads/0acd713c-1477-4c6c-93ad-1596d2a17304.webp"}
        upload = {"url": "/uploads/1_1727008400454_5a30189ad6.webp",
                  "originalName": "1_1727008400454_5a30189ad6.webp"}

        probes = self._activate_for_media_probe_test([legacy, upload])

        self.assertEqual(len(probes), 1)
        self.assertEqual(probes[0][-1], "http://127.0.0.1:1338/uploads/1_1727008400454_5a30189ad6.webp")

    def test_initial_prod_cms_activation_probes_upload_on_configured_1337_port(self):
        upload = {"url": "/uploads/prod-image.webp", "originalName": "prod-image.webp"}
        probes = self._activate_for_media_probe_test([upload], "http://127.0.0.1:1337/_health",
                                                     profile="initial-prod")
        self.assertEqual(probes[0][-1], "http://127.0.0.1:1337/uploads/prod-image.webp")

    def test_cms_activation_fails_clearly_when_capture_has_no_upload_entry(self):
        legacy = {"url": "/media/_w/1200/uploads/legacy.webp",
                  "originalName": "_w/1200/uploads/legacy.webp"}

        with self.assertRaisesRegex(rehearsal_host.HostFailure, "no /uploads/ entry"):
            self._activate_for_media_probe_test([legacy])

    def test_unprivileged_build_has_a_systemd_runtime_deadline_before_client_timeout(self):
        completed = subprocess.CompletedProcess([], 0, stdout="finished", stderr="")
        with patch.object(rehearsal_host.pwd, "getpwnam", return_value=type("User", (), {"pw_name": "ikpk-cms"})()), \
             patch.object(rehearsal_host, "run", return_value=completed) as run_command:
            result = rehearsal_host._run_as_cms({"cmsUser": "ikpk-cms"}, Path("/tmp/cms"),
                                                 ["/usr/bin/npm", "ci"], timeout=90)
        command = run_command.call_args.args[0]
        self.assertIn("--property=RuntimeMaxSec=60s", command)
        self.assertIn("--property=TimeoutStopSec=15s", command)
        self.assertEqual(run_command.call_args.kwargs["timeout"], 90)
        self.assertEqual(result, "finished")

    def test_staging194_unprivileged_commands_receive_configured_disk_tmpdir(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-staging194-temp-") as temporary:
            temp_root = Path(temporary) / "host-tmp"
            temp_root.mkdir(mode=0o1770)
            completed = subprocess.CompletedProcess([], 0, stdout="finished", stderr="")
            user = type("User", (), {"pw_name": "ikpk-cms"})()
            with patch.object(rehearsal_host.pwd, "getpwnam", return_value=user), \
                 patch.object(rehearsal_host, "_validate_staging194_temporary_root", return_value=temp_root), \
                 patch.object(rehearsal_host, "run", return_value=completed) as run_command:
                rehearsal_host._run_as_cms(
                    {"cmsUser": "ikpk-cms", "temporaryRoot": str(temp_root)},
                    Path("/tmp/cms"), ["/usr/bin/npm", "ci"])
            command = run_command.call_args.args[0]
            self.assertIn(["--setenv", f"TMPDIR={temp_root}"],
                          [command[index:index + 2] for index in range(len(command) - 1)])

    def test_staging194_dispatch_uses_the_same_tempdir_as_space_preflight(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-staging194-dispatch-temp-") as temporary:
            temp_root = Path(temporary) / "host-tmp"
            temp_root.mkdir()
            config = {"cmsUser": "ikpk-cms", "temporaryRoot": str(temp_root)}
            args = Namespace(profile="staging194", action="status", operation_id="temp-preflight",
                             space_preflight=True, space_preflight_for="static-main")

            def preflight(*_args):
                self.assertEqual(tempfile.gettempdir(), str(temp_root))
                return {"filesystems": []}

            with patch.object(tempfile, "tempdir", None), \
                 patch.object(rehearsal_host.os, "geteuid", return_value=0), \
                 patch.object(rehearsal_host, "_root_config", return_value=config), \
                 patch.object(rehearsal_host, "_validate_staging194_temporary_root", return_value=temp_root), \
                 patch.object(rehearsal_host, "_space_preflight", side_effect=preflight):
                rehearsal_host.dispatch(args)

    def test_production_cleanup_profile_does_not_select_staging_tempdir(self):
        with patch.object(tempfile, "tempdir", None), \
             patch.object(rehearsal_host, "_validate_staging194_temporary_root",
                          side_effect=AssertionError("production cleanup must not select staging temp")):
            rehearsal_host._configure_profile_temp({"profile": "production-static"})
            self.assertIsNone(tempfile.tempdir)

    def test_cms_artifact_build_can_mount_only_its_validated_dependency_tree_read_only(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-readonly-cms-deps-") as temporary:
            dependencies = Path(temporary) / "deps/node_modules"
            dependencies.mkdir(parents=True)
            completed = subprocess.CompletedProcess([], 0, stdout="finished", stderr="")
            user = type("User", (), {"pw_name": "ikpk-cms"})()
            with patch.object(rehearsal_host.pwd, "getpwnam", return_value=user), \
                 patch.object(rehearsal_host, "run", return_value=completed) as run_command:
                rehearsal_host._run_as_cms({"cmsUser": "ikpk-cms"}, Path("/tmp/cms"),
                    ["/usr/bin/bash", "build-cms-artifact.sh"], read_only_path=dependencies.resolve())

            command = run_command.call_args.args[0]
            self.assertIn(f"--property=ReadOnlyPaths={dependencies.resolve()}", command)
            self.assertEqual(command[-2:], ["/usr/bin/bash", "build-cms-artifact.sh"])

    def test_prepared_candidate_refuses_reused_generation_with_strapi_version_mismatch(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-cms-strapi-mismatch-") as temporary:
            root = Path(temporary)
            source_sha, operation_id = "a" * 40, "strapi-op"
            source = root / f"{source_sha}-{operation_id}"
            cms = source / "cms"
            cms.mkdir(parents=True)
            (source / ".ikpk-rehearsal-ci.json").write_text(json.dumps(
                {"sourceSha": source_sha, "ref": "refs/heads/dev"}))
            (cms / "package.json").write_text(json.dumps({"dependencies": {"@strapi/strapi": "5.51.1"}}))
            lock = {"packages": {"node_modules/@strapi/strapi": {"version": "5.51.2"}}}
            lock_bytes = json.dumps(lock, sort_keys=True).encode()
            (cms / "package-lock.json").write_bytes(lock_bytes)
            dependencies = root / "deps/node_modules"
            (dependencies / "@strapi/strapi").mkdir(parents=True)
            (dependencies / "@strapi/strapi/package.json").write_text(json.dumps({"version": "5.51.2"}))
            (cms / "node_modules").symlink_to(dependencies, target_is_directory=True)
            artifact = rehearsal_host._cms_artifact_path(source, operation_id)
            (artifact / "dist/config").mkdir(parents=True)
            (artifact / "database").mkdir()
            (artifact / "scripts").mkdir()
            (artifact / "package.json").write_text(json.dumps({"dependencies": {"@strapi/strapi": "5.51.1"}}))
            (artifact / "package-lock.json").write_bytes(lock_bytes)
            for name in ("tsconfig.json", "dist/config/database.js", "database/.migrations-expected",
                         "scripts/run-data-migrations.mjs"):
                (artifact / name).write_text("test")
            (artifact / "node_modules").symlink_to(dependencies, target_is_directory=True)
            web_dependencies = source / "web/node_modules"
            for package in ("astro", "tsx"):
                (web_dependencies / package).mkdir(parents=True)
                (web_dependencies / package / "package.json").write_text("{}")
            (web_dependencies / ".bin").mkdir()
            for package in ("astro", "tsx"):
                (web_dependencies / package / "bin.js").write_text("")
                (web_dependencies / ".bin" / package).symlink_to(f"../{package}/bin.js")
            expected = {"version": 1, "lockSha256": sha(lock_bytes), "profile": "full-build",
                        "nodeVersion": "v24.1.0", "nodeAbi": "137", "platform": "linux",
                        "architecture": "x64"}
            config = {"profile": "staging194-dev", "allowedSourceRef": "refs/heads/dev",
                      "cmsUser": getpass.getuser()}
            with patch.object(rehearsal_host, "_cms_build_generation", return_value=(root / "unused", expected)), \
                 patch.object(rehearsal_host, "_validate_cms_build_generation", return_value=dependencies.resolve()):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "identities do not match"):
                    rehearsal_host._validate_prepared_cms_candidate(
                        config, source, operation_id, {"sourceSha": source_sha, "ref": "refs/heads/dev"})

    def test_prefence_candidate_installs_full_cms_deps_then_builds_artifact_with_bounded_heap(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-cms-artifact-heap-") as temporary:
            source = Path(temporary) / "candidate"
            (source / "cms").mkdir(parents=True)
            (source / "web").mkdir()
            dependencies = Path(temporary) / "shared-deps/node_modules"
            dependencies.mkdir(parents=True)
            user = type("User", (), {"pw_name": "ikpk-cms", "pw_uid": 0, "pw_gid": 0})()
            calls = []

            def run_as_cms(_config, cwd, argv, **kwargs):
                calls.append((cwd, argv, kwargs))
                if "build-cms-artifact.sh" in " ".join(argv):
                    artifact = Path(argv[-1])
                    artifact.mkdir(parents=True)
                return ""

            with patch.object(rehearsal_host, "_prepare_cms_build_dependencies", return_value=dependencies), \
                 patch.object(rehearsal_host, "_validate_prepared_cms_candidate",
                              return_value=(source, source / ".staging193-rehearsal/op/migration/cms-artifact", dependencies)), \
                 patch.object(rehearsal_host.pwd, "getpwnam", return_value=user), \
                 patch.object(rehearsal_host.os, "chown"), patch.object(rehearsal_host.os, "chmod"), \
                 patch.object(rehearsal_host, "_run_as_cms", side_effect=run_as_cms):
                rehearsal_host._prepare_cms_candidate(
                    {"cmsUser": "ikpk-cms", "profile": "initial-prod"}, source, "op", {"sourceSha": "a" * 40})

            self.assertEqual(len(calls), 2)
            self.assertEqual(calls[0][1], ["/usr/bin/npm", "ci", "--no-audit", "--no-fund"])
            self.assertEqual(calls[0][0], source / "web")
            self.assertEqual(calls[1][1][:2], ["/usr/bin/bash", str(source / "scripts/build-cms-artifact.sh")])
            self.assertEqual(calls[1][2]["timeout"], 3600)
            self.assertEqual(calls[1][2]["environment"], {"NODE_OPTIONS": "--max-old-space-size=1536"})
            self.assertEqual(calls[1][2]["read_only_path"], dependencies)

    def test_ci_candidate_checks_native_modules_before_web_install_and_reuses_canonical_link(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-ci-cms-native-preflight-") as temporary:
            root = Path(temporary)
            source = root / ("a" * 40 + "-op")
            cms = source / "cms"
            cms.mkdir(parents=True)
            (source / "web").mkdir()
            lock = b'{"lockfileVersion":3}'
            (cms / "package-lock.json").write_bytes(lock)
            artifact = root / "artifact"
            artifact.mkdir()
            (artifact / "package-lock.json").write_bytes(lock)
            dependencies = root / "deps/node_modules"
            dependencies.mkdir(parents=True)
            dependencies = dependencies.resolve()
            (artifact / "node_modules").symlink_to(dependencies, target_is_directory=True)
            user = type("User", (), {"pw_name": "ikpk-cms", "pw_uid": 0, "pw_gid": 0})()
            calls = []
            events = []

            def run_as_cms(_config, cwd, argv, **kwargs):
                calls.append((cwd, argv, kwargs))
                events.append(("run", cwd))
                return ""

            with patch.object(rehearsal_host, "_trusted_cms_artifact", return_value={}), \
                 patch.object(rehearsal_host, "_extract_ci_cms_artifact", return_value=artifact), \
                 patch.object(rehearsal_host, "_admitted_cms_install_inputs", return_value={}), \
                 patch.object(rehearsal_host, "_prepare_cms_build_dependencies", return_value=dependencies), \
                 patch.object(rehearsal_host, "_validate_prepared_cms_candidate",
                              return_value=(source, artifact, dependencies)), \
                 patch.object(rehearsal_host.pwd, "getpwnam", return_value=user), \
                 patch.object(rehearsal_host.os, "chown", side_effect=lambda *args: events.append(("chown", args[0]))), \
                 patch.object(rehearsal_host.os, "chmod", side_effect=lambda *args: events.append(("chmod", args[0]))), \
                 patch.object(rehearsal_host, "_run_as_cms", side_effect=run_as_cms):
                rehearsal_host._prepare_cms_candidate(
                    {"cmsUser": "ikpk-cms"}, source, "op", {})

            self.assertEqual(len(calls), 2)
            self.assertEqual(calls[0][0], artifact)
            self.assertEqual(calls[0][1][:2], ["/usr/bin/node", "-e"])
            self.assertIn("new Database(':memory:')", calls[0][1][2])
            self.assertIn("require('sharp')", calls[0][1][2])
            native_probe = events.index(("run", artifact))
            self.assertTrue(any(event[0] == "chown" for event in events[:native_probe]))
            self.assertTrue(any(event[0] == "chmod" for event in events[:native_probe]))
            self.assertEqual(calls[1][0], source / "web")
            self.assertEqual(calls[1][1], ["/usr/bin/npm", "ci", "--no-audit", "--no-fund"])

    def test_ci_candidate_native_module_failure_refuses_before_web_install(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-ci-cms-native-failure-") as temporary:
            root = Path(temporary)
            source = root / ("b" * 40 + "-op")
            cms = source / "cms"
            cms.mkdir(parents=True)
            (source / "web").mkdir()
            lock = b'{"lockfileVersion":3}'
            (cms / "package-lock.json").write_bytes(lock)
            artifact = root / "artifact"
            artifact.mkdir()
            (artifact / "package-lock.json").write_bytes(lock)
            dependencies = root / "deps/node_modules"
            dependencies.mkdir(parents=True)
            dependencies = dependencies.resolve()
            calls = []
            user = type("User", (), {"pw_name": "ikpk-cms", "pw_uid": 0, "pw_gid": 0})()

            def run_as_cms(_config, cwd, argv, **kwargs):
                calls.append((cwd, argv))
                raise rehearsal_host.HostFailure("node exited 1: native load failed")

            with patch.object(rehearsal_host, "_trusted_cms_artifact", return_value={}), \
                 patch.object(rehearsal_host, "_extract_ci_cms_artifact", return_value=artifact), \
                 patch.object(rehearsal_host, "_admitted_cms_install_inputs", return_value={}), \
                 patch.object(rehearsal_host, "_prepare_cms_build_dependencies", return_value=dependencies), \
                 patch.object(rehearsal_host, "_validate_prepared_cms_candidate") as validate, \
                 patch.object(rehearsal_host.pwd, "getpwnam", return_value=user), \
                 patch.object(rehearsal_host.os, "chown"), patch.object(rehearsal_host.os, "chmod"), \
                 patch.object(rehearsal_host, "_run_as_cms", side_effect=run_as_cms):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "native load failed"):
                    rehearsal_host._prepare_cms_candidate(
                        {"cmsUser": "ikpk-cms", "profile": "production-paired"}, source, "op", {})

            self.assertEqual(len(calls), 1)
            self.assertEqual(calls[0][0], artifact)
            validate.assert_not_called()

    def test_ci_cms_artifact_revalidation_rejects_changed_extracted_bytes(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-ci-cms-exact-payload-") as temporary:
            root = Path(temporary)
            source = (root / ("a" * 40 + "-cms-op")).resolve()
            source.mkdir()
            members = {
                "package.json": b'{"name":"cms"}',
                "package-lock.json": b'{"lockfileVersion":3}',
                "tsconfig.json": b'{}',
                "dist/config/database.js": b"database config",
                "database/.migrations-expected": b"v1",
                "scripts/run-data-migrations.mjs": b"migration runner",
            }
            payload_buffer = io.BytesIO()
            with tarfile.open(fileobj=payload_buffer, mode="w:gz") as archive:
                for name, data in members.items():
                    info = tarfile.TarInfo(name)
                    info.size = len(data)
                    archive.addfile(info, io.BytesIO(data))
                directory = tarfile.TarInfo(".strapi")
                directory.type = tarfile.DIRTYPE
                directory.mode = 0o755
                archive.addfile(directory)
            payload = payload_buffer.getvalue()
            (source / ".ikpk-cms-artifact.tar.gz").write_bytes(payload)
            evidence = {"artifactId": 99, "runId": 7, "attempt": 1,
                        "archiveSha256": "c" * 64, "payloadSha256": sha(payload)}
            artifact = rehearsal_host._extract_ci_cms_artifact(
                {"cmsUser": getpass.getuser()}, source, "cms-op", evidence)
            rehearsal_host._verify_cms_artifact_bytes(source, artifact, evidence)
            (artifact / "dist/config/database.js").write_bytes(b"changed after fence")
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "CI CMS artifact bytes differ"):
                rehearsal_host._verify_cms_artifact_bytes(source, artifact, evidence)

    def test_ci_artifact_verifier_allows_only_owned_root_strapi_updater_after_migration(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-ci-updater-artifact-") as temporary:
            root = Path(temporary)
            source = (root / ("c" * 40 + "-updater-op")).resolve()
            source.mkdir()
            members = {
                "package.json": b'{"name":"cms"}',
                "package-lock.json": b'{"lockfileVersion":3}',
                "tsconfig.json": b'{}',
                "dist/config/database.js": b"database config",
                "database/.migrations-expected": b"v1",
                "scripts/run-data-migrations.mjs": b"migration runner",
            }
            payload_buffer = io.BytesIO()
            with tarfile.open(fileobj=payload_buffer, mode="w:gz") as archive:
                for name, data in members.items():
                    info = tarfile.TarInfo(name); info.size = len(data)
                    archive.addfile(info, io.BytesIO(data))
                directory = tarfile.TarInfo(".strapi")
                directory.type = tarfile.DIRTYPE
                directory.mode = 0o755
                archive.addfile(directory)
            payload = payload_buffer.getvalue()
            (source / ".ikpk-cms-artifact.tar.gz").write_bytes(payload)
            evidence = {"artifactId": 101, "runId": 17, "attempt": 1,
                        "archiveSha256": "f" * 64, "payloadSha256": sha(payload)}
            artifact = rehearsal_host._extract_ci_cms_artifact(
                {"cmsUser": getpass.getuser()}, source, "updater-op", evidence)
            rehearsal_host._verify_cms_artifact_bytes(source, artifact, evidence)
            updater = artifact / ".strapi-updater.json"
            updater.write_text('{"ignoredVersion":"test"}', encoding="utf-8")
            updater.chmod(0o600)
            cms_uid = os.getuid()

            with self.assertRaisesRegex(rehearsal_host.HostFailure, "files outside its admitted payload"):
                rehearsal_host._verify_cms_artifact_bytes(source, artifact, evidence)
            rehearsal_host._verify_cms_artifact_bytes(source, artifact, evidence,
                allow_runtime_updater=True, cms_uid=cms_uid)

            updater.unlink()
            nested = artifact / "dist/.strapi-updater.json"
            nested.write_text("{}", encoding="utf-8")
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "files outside its admitted payload"):
                rehearsal_host._verify_cms_artifact_bytes(source, artifact, evidence,
                    allow_runtime_updater=True, cms_uid=cms_uid)
            nested.unlink()

            updater.symlink_to(artifact / "package.json")
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "runtime Strapi updater"):
                rehearsal_host._verify_cms_artifact_bytes(source, artifact, evidence,
                    allow_runtime_updater=True, cms_uid=cms_uid)
            updater.unlink()

            os.link(artifact / "package.json", updater)
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "unsafe file|runtime Strapi updater"):
                rehearsal_host._verify_cms_artifact_bytes(source, artifact, evidence,
                    allow_runtime_updater=True, cms_uid=cms_uid)
            updater.unlink()

            updater.write_text("{}", encoding="utf-8")
            updater.chmod(0o600)
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "runtime Strapi updater"):
                rehearsal_host._verify_cms_artifact_bytes(source, artifact, evidence,
                    allow_runtime_updater=True, cms_uid=cms_uid + 1)
            updater.chmod(0o644)
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "runtime Strapi updater"):
                rehearsal_host._verify_cms_artifact_bytes(source, artifact, evidence,
                    allow_runtime_updater=True, cms_uid=cms_uid)
            updater.chmod(0o600)
            (artifact / "dist/config/database.js").write_bytes(b"changed admitted bytes")
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "CI CMS artifact bytes differ"):
                rehearsal_host._verify_cms_artifact_bytes(source, artifact, evidence,
                    allow_runtime_updater=True, cms_uid=cms_uid)

    def test_ci_cms_artifact_rejects_dependency_and_upload_payload_paths(self):
        for name in ("node_modules/strapi.js", "public/uploads/live.jpg"):
            payload_buffer = io.BytesIO()
            with tarfile.open(fileobj=payload_buffer, mode="w:gz") as archive:
                info = tarfile.TarInfo(name)
                info.size = 1
                archive.addfile(info, io.BytesIO(b"x"))
            with self.subTest(name=name), self.assertRaisesRegex(
                    rehearsal_host.HostFailure, "unsafe or forbidden path"):
                rehearsal_host._cms_tar_members(payload_buffer.getvalue())

    def test_missing_ci_cms_artifact_refuses_before_fence_without_host_build(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-cms-artifact-heap-") as temporary:
            root = Path(temporary)
            source_sha, operation_id = "a" * 40, "missing-cms-artifact"
            releases = root / "releases"
            source = releases / f"{source_sha}-{operation_id}"
            (source / "cms").mkdir(parents=True)
            (source / "web").mkdir()
            dependencies = root / "shared-deps/node_modules"
            dependencies.mkdir(parents=True)
            user = type("User", (), {"pw_name": "ikpk-cms", "pw_uid": 0, "pw_gid": 0})()
            state_dir = root / "state"
            state_dir.mkdir()
            (root / "backups").mkdir()
            state = RehearsalState(state_dir)
            archive = b"source archive without the CI CMS tar"
            provenance = {"sourceSha": source_sha, "ref": "refs/heads/main", "workflow": "Tests",
                          "workflowName": "Tests", "headBranch": "main", "event": "push", "runId": 7,
                          "attempt": 1, "repository": "pgorbachev/ikpk",
                          "runUrl": "https://github.com/pgorbachev/ikpk/actions/runs/7",
                          "status": "completed", "conclusion": "success",
                          "requiredJobs": sorted(rehearsal_host.STATIC_MAIN_REQUIRED_JOBS),
                          "additionalWorkflows": [{"workflow": workflow, "headSha": source_sha,
                              "event": "push", "headBranch": "main", "status": "completed",
                              "conclusion": "success", "runId": 10 + index, "attempt": 1,
                              "runUrl": f"https://github.com/pgorbachev/ikpk/actions/runs/{10 + index}",
                              "requiredJobs": ["required job"]}
                              for index, workflow in enumerate(rehearsal_host.STATIC_MAIN_ADDITIONAL_WORKFLOWS)],
                          "cmsArtifact": {"artifactId": 99, "runId": 7, "attempt": 1,
                                          "archiveSha256": "c" * 64, "payloadSha256": "d" * 64},
                          "release": {"tag": "v2026.11.5", "publishedAt": "2026-11-05T10:00:00Z"},
                          "releasePreflight": {"status": "passed", "commit": source_sha}}
            config = {"profile": "staging194", "releaseRoot": str(releases),
                      "allowedSourceRef": "refs/heads/main", "cmsUser": "ikpk-cms",
                      "backupRoot": str(root / "backups")}
            args = Namespace(operation_id=operation_id, source_sha=source_sha,
                             provenance_b64=base64.b64encode(json.dumps(provenance).encode()).decode(),
                             archive_sha256=sha(archive), offhost_sha256=None)
            commands = []

            def run_as_cms(_config, cwd, argv, **kwargs):
                commands.append((cwd, argv, kwargs))
                if "build-cms-artifact.sh" in " ".join(argv):
                    artifact = Path(argv[-1])
                    artifact.mkdir(parents=True)
                return ""

            host_stdin = type("HostStdin", (), {"buffer": io.BytesIO(archive)})()
            with patch.object(rehearsal_host.sys, "stdin", host_stdin), \
                 patch.object(rehearsal_host, "_extract_source_archive", return_value=source), \
                 patch.object(rehearsal_host, "_prepare_cms_build_dependencies", return_value=dependencies), \
                 patch.object(rehearsal_host.pwd, "getpwnam", return_value=user), \
                 patch.object(rehearsal_host.os, "chown"), patch.object(rehearsal_host.os, "chmod"), \
                 patch.object(rehearsal_host, "_run_as_cms", side_effect=run_as_cms), \
                 patch.object(rehearsal_host, "_start_acquisition") as start, \
                 patch.object(rehearsal_host, "_backup") as backup:
                with self.assertRaises(rehearsal_host.HostFailure) as refused:
                    rehearsal_host._cms_update(config, state, args)

            self.assertFalse(any("build-cms-artifact.sh" in " ".join(argv)
                                 for _cwd, argv, _kwargs in commands),
                             "the destination must refuse a source archive missing its CI CMS tar, not build it")
            self.assertRegex(str(refused.exception), r"CI CMS artifact.*missing")
            start.assert_not_called()
            backup.assert_not_called()

    def test_staging194_candidate_preparation_failure_leaves_journal_marker_and_live_pair_unchanged(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-staging194-prefence-failure-") as temporary:
            root = Path(temporary)
            releases = root / "releases"
            releases.mkdir()
            state_dir = root / "state"
            state_dir.mkdir()
            backup_root = root / "backups"
            backup_root.mkdir()
            state = RehearsalState(state_dir)

            old_cms = root / "cms" / "old"
            old_static = root / "static" / "old"
            old_cms.mkdir(parents=True)
            old_static.mkdir(parents=True)
            (old_cms / "payload.json").write_text('{"cms":"old"}\n', encoding="utf-8")
            (old_static / "index.html").write_text("old static release\n", encoding="utf-8")
            current_cms = root / "current-cms"
            current_static = root / "current-static"
            current_cms.symlink_to(old_cms)
            current_static.symlink_to(old_static)

            database = root / "data.sqlite"
            connection = sqlite3.connect(database)
            connection.execute("CREATE TABLE content (body TEXT NOT NULL)")
            connection.execute("INSERT INTO content VALUES ('old live data')")
            connection.commit()
            connection.close()
            media = root / "uploads"
            media.mkdir()
            (media / "current.jpg").write_bytes(b"old live media")

            source_sha = "a" * 40
            operation_id = "prefence-candidate-failure"
            provenance = {"sourceSha": source_sha, "ref": "refs/heads/main", "workflow": "Tests",
                          "workflowName": "Tests", "headBranch": "main", "event": "push", "runId": 17,
                          "attempt": 1, "repository": "pgorbachev/ikpk",
                          "runUrl": "https://github.com/pgorbachev/ikpk/actions/runs/17",
                          "cmsArtifact": {"artifactId": 27, "runId": 17, "attempt": 1,
                                          "archiveSha256": "b" * 64, "payloadSha256": "c" * 64}}
            archive = b"local admitted source fixture"
            candidate = releases / f"{source_sha}-{operation_id}"
            config = {"profile": "staging194", "releaseRoot": str(releases),
                      "allowedSourceRef": "refs/heads/main", "cmsUser": getpass.getuser(),
                      "backupRoot": str(backup_root), "currentCms": str(current_cms),
                      "currentStatic": str(current_static), "cmsDatabase": str(database),
                      "mediaRoots": [{"prefix": "/uploads/", "path": str(media)}], "writerUnits": []}
            args = Namespace(operation_id=operation_id, source_sha=source_sha,
                             provenance_b64=base64.b64encode(json.dumps(provenance).encode()).decode(),
                             archive_sha256=sha(archive), offhost_sha256=None)

            def live_fingerprint():
                return {"currentCms": os.readlink(current_cms),
                        "currentStatic": os.readlink(current_static),
                        "cmsTree": rehearsal_host._tree_sha256(old_cms),
                        "staticTree": rehearsal_host._tree_sha256(old_static),
                        "database": sha(database.read_bytes()),
                        "mediaTree": rehearsal_host._tree_sha256(media)}

            before = live_fingerprint()
            prepare_started = []

            def fail_during_candidate_prep(_config, source_root, operation, _provenance):
                prepare_started.append((source_root, operation))
                partial = source_root / ".staging193-rehearsal" / operation / "migration" / "candidate.partial"
                partial.parent.mkdir(parents=True)
                partial.write_bytes(b"isolated incomplete candidate")
                raise rehearsal_host.HostFailure("controlled candidate preparation failure")

            host_stdin = type("HostStdin", (), {"buffer": io.BytesIO(archive)})()
            with patch.object(rehearsal_host.sys, "stdin", host_stdin), \
                 patch.object(rehearsal_host, "_validate_paired_ci_workflows"), \
                 patch.object(rehearsal_host, "_trusted_cms_artifact", return_value=provenance["cmsArtifact"]), \
                 patch.object(rehearsal_host, "_extract_source_archive", return_value=candidate), \
                 patch.object(rehearsal_host, "_prepare_cms_candidate",
                              side_effect=fail_during_candidate_prep) as prepare, \
                 patch.object(rehearsal_host, "_pre_fence_staging194_process",
                              side_effect=AssertionError("pre-fence process check must follow successful preparation")) as process_check, \
                 patch.object(rehearsal_host, "_start_acquisition") as start, \
                 patch.object(rehearsal_host, "_backup") as backup, \
                 patch.object(rehearsal_host, "_verify_fence") as verify_fence, \
                 patch.object(rehearsal_host, "_set_flag") as set_flag, \
                 patch.object(rehearsal_host, "_write_gate") as write_gate, \
                 patch.object(rehearsal_host, "_stop_writers") as stop_writers, \
                 patch.object(rehearsal_host, "_activate_cms") as activate, \
                 patch.object(rehearsal_host, "_switch_pointer") as switch, \
                 patch.object(rehearsal_host, "run",
                              side_effect=AssertionError("preparation failure must not run host/network commands")):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "controlled candidate preparation failure"):
                    rehearsal_host._cms_update(config, state, args)

            self.assertEqual(len(prepare_started), 1)
            self.assertEqual(prepare_started[0], (candidate, operation_id))
            self.assertTrue((candidate / ".staging193-rehearsal" / operation_id / "migration" /
                             "candidate.partial").is_file())
            self.assertFalse(state.journal_path.exists())
            self.assertFalse(state.marker_path.exists())
            self.assertEqual(live_fingerprint(), before)
            prepare.assert_called_once()
            for effect in (process_check, start, backup, verify_fence, set_flag, write_gate,
                           stop_writers, activate, switch):
                effect.assert_not_called()

    def test_complete_cms_build_dependency_generation_is_reused_without_mutation(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-cms-build-deps-") as temporary:
            root = Path(temporary)
            source_cms = root / "source/cms"
            source_cms.mkdir(parents=True)
            lock = {"packages": {"node_modules/@strapi/strapi": {"version": "5.20.0"}}}
            lock_bytes = json.dumps(lock, sort_keys=True).encode()
            (source_cms / "package-lock.json").write_bytes(lock_bytes)
            (source_cms / "package.json").write_text(json.dumps({"dependencies": {"@strapi/strapi": "5.20.0"}}))
            release_root = root / "artifact/releases"
            release_root.mkdir(parents=True)
            config = {"releaseRoot": str(release_root), "cmsUser": getpass.getuser()}
            lock_hash = hashlib.sha256(lock_bytes).hexdigest()
            runtime = {"abi": "137", "platform": "linux", "arch": "x64"}
            key = f"{lock_hash}-full-build-node24.1.0-linux-x64-abi137"
            generation = root / "artifact/deps" / key
            dependencies = generation / "node_modules"
            strapi = dependencies / "@strapi/strapi"
            strapi.mkdir(parents=True)
            (generation / "package-lock.json").write_bytes(lock_bytes)
            (strapi / "package.json").write_text(json.dumps({"version": "5.20.0"}))
            expected = {"version": 1, "lockSha256": lock_hash, "profile": "full-build",
                        "nodeVersion": "v24.1.0", "nodeAbi": "137", "platform": "linux",
                        "architecture": "x64"}
            (generation / ".complete").write_text(json.dumps(expected))
            result = lambda stdout: subprocess.CompletedProcess([], 0, stdout=stdout, stderr="")
            current_user = rehearsal_host.pwd.getpwnam(getpass.getuser())
            before = {path.relative_to(generation).as_posix(): path.read_bytes()
                      for path in generation.rglob("*") if path.is_file()}
            with patch.object(rehearsal_host, "run", side_effect=[result("v24.1.0\n"),
                         result(json.dumps(runtime)), result("v24.1.0\n"), result(json.dumps(runtime))]), \
                 patch.object(rehearsal_host.pwd, "getpwnam", return_value=current_user), \
                 patch.object(rehearsal_host, "_run_as_cms", side_effect=AssertionError("ready deps must not reinstall")):
                reused = rehearsal_host._prepare_cms_build_dependencies(config, root / "source")

            self.assertEqual(reused, dependencies.resolve())
            self.assertEqual(key.split("-full-build-", 1)[0], lock_hash)
            after = {path.relative_to(generation).as_posix(): path.read_bytes()
                     for path in generation.rglob("*") if path.is_file()}
            self.assertEqual(after, before)

    def test_packaged_cms_uploads_reuse_the_external_original_name_tree(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-cms-media-link-") as temporary:
            root = Path(temporary)
            artifact = root / "cms-artifact"
            uploads = artifact / "public/uploads"
            uploads.mkdir(parents=True)
            (uploads / ".gitkeep").write_text("", encoding="utf-8")
            external = root / "staging-uploads"
            external.mkdir(mode=0o700)
            (external / "photo original.jpg").write_bytes(b"editor media")
            config = {"cmsUser": getpass.getuser(),
                      "mediaRoots": [{"prefix": "/uploads/", "path": str(external)}]}
            resolved = rehearsal_host._configure_candidate_uploads(config, artifact)
            self.assertEqual(resolved, external.resolve())
            self.assertTrue(uploads.is_symlink())
            self.assertEqual(uploads.resolve(), external.resolve())
            self.assertEqual((uploads / "photo original.jpg").read_bytes(), b"editor media")
            self.assertEqual(len(rehearsal_host._cms_payload_sha256(artifact, external)), 64)

    def test_ci_cms_migration_runner_can_access_empty_uploads_before_shared_media_link(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-cms-migration-empty-uploads-") as temporary:
            root = Path(temporary)
            source = root / "source"
            artifact = source / "migration/cms-artifact"
            (artifact / "public").mkdir(parents=True)
            (artifact / "scripts").mkdir()
            (artifact / "scripts/run-data-migrations.mjs").write_text("runner", encoding="utf-8")
            dependencies = root / "deps/node_modules"
            dependencies.mkdir(parents=True)
            external_uploads = root / "shared/uploads"
            external_uploads.mkdir(parents=True)
            (external_uploads / "existing-media.jpg").write_bytes(b"preserved")
            live_database = root / "live.sqlite"
            sqlite3.connect(live_database).close()
            user = rehearsal_host.pwd.getpwnam(getpass.getuser())
            config = {"cmsDatabase": str(live_database), "cmsUser": getpass.getuser(),
                      "mediaRoots": [{"prefix": "/uploads/", "path": str(external_uploads)}]}
            observed = []
            create_timeouts = []
            artifact_digest = rehearsal_host._cms_payload_sha256(artifact, external_uploads)

            def run_as_cms(_config, cwd, argv, **kwargs):
                uploads = Path(cwd) / "public/uploads"
                if argv[0] == "/usr/bin/python3":
                    self.assertEqual(argv[1], "-c")
                    self.assertEqual(argv[3], str(uploads))
                    create_timeouts.append(kwargs["timeout"])
                    uploads.mkdir(mode=0o755)
                    return ""
                accessible = (uploads.is_dir() and not uploads.is_symlink()
                              and os.access(uploads, os.R_OK | os.W_OK | os.X_OK))
                observed.append((argv[2], accessible, list(uploads.iterdir()) if uploads.is_dir() else None))
                self.assertTrue(accessible, "CMS migration runner must access its empty local uploads directory")
                self.assertEqual(list(uploads.iterdir()), [], "migration must not see or copy real media")
                self.assertEqual(uploads.stat().st_uid, user.pw_uid)
                self.assertEqual(stat.S_IMODE(uploads.stat().st_mode), 0o755)
                if argv[2] == "prepare":
                    self.assertEqual(rehearsal_host._cms_payload_sha256(artifact, external_uploads), artifact_digest,
                                     "the staging directory must not alter verified CMS artifact payload bytes")
                    candidate = Path(argv[argv.index("--candidate-db") + 1])
                    sqlite3.connect(candidate).close()
                    updater_fd = os.open(artifact / ".strapi-updater.json",
                        os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                    os.close(updater_fd)
                    return ""
                self.assertTrue((artifact / ".strapi-updater.json").is_file(),
                                "runner status follows Strapi's prepare-time updater file")
                return json.dumps({"phase": "prepared", "passed": True})

            with patch.object(rehearsal_host, "_validate_prepared_cms_candidate",
                              return_value=(source, artifact, dependencies)), \
                 patch.object(rehearsal_host, "_protected_cms_migration_artifact", return_value=artifact), \
                 patch.object(rehearsal_host.pwd, "getpwnam", return_value=user), \
                 patch.object(rehearsal_host, "_run_as_cms", side_effect=run_as_cms), \
                 patch.object(rehearsal_host.os, "chown", side_effect=AssertionError("do not chown by path")), \
                 patch.object(rehearsal_host.os, "chmod", side_effect=AssertionError("do not chmod by path")), \
                 patch.object(rehearsal_host, "_assert_no_database_handles"):
                _candidate, _artifact, digest = rehearsal_host._install_migrated_database(
                    config, source, "uploads-op", root / "old-cms")

            self.assertEqual([call[0] for call in observed], ["prepare", "status"])
            self.assertEqual(create_timeouts, [60])
            self.assertTrue((artifact / "public/uploads").is_symlink())
            self.assertEqual((external_uploads / "existing-media.jpg").read_bytes(), b"preserved")
            self.assertEqual(len(digest), 64)

    def test_candidate_upload_directory_preserves_existing_gitkeep_placeholder(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-cms-uploads-placeholder-") as temporary:
            root = Path(temporary)
            artifact = root / "artifact"
            uploads = artifact / "public/uploads"
            uploads.mkdir(parents=True)
            placeholder = uploads / ".gitkeep"
            placeholder.write_bytes(b"")
            config = {"cmsUser": getpass.getuser()}
            with patch.object(rehearsal_host, "_run_as_cms",
                              side_effect=AssertionError("existing accepted placeholder needs no mutation")):
                self.assertEqual(rehearsal_host._ensure_empty_candidate_upload_directory(config, artifact), uploads)
            self.assertEqual(placeholder.read_bytes(), b"")

    def test_existing_migration_candidate_refuses_before_upload_directory_mutation(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-cms-uploads-retry-guard-") as temporary:
            root = Path(temporary)
            source = root / "source"
            artifact = source / "migration/cms-artifact"
            (artifact / "public").mkdir(parents=True)
            (artifact / "scripts").mkdir()
            dependencies = root / "deps/node_modules"
            dependencies.mkdir(parents=True)
            live_database = root / "live.sqlite"
            sqlite3.connect(live_database).close()
            candidate = artifact.parent / "candidate.db"
            candidate.write_bytes(b"existing partial candidate")
            config = {"cmsDatabase": str(live_database), "cmsUser": getpass.getuser(),
                      "mediaRoots": [{"prefix": "/uploads/", "path": str(root)}]}
            with patch.object(rehearsal_host, "_validate_prepared_cms_candidate",
                              return_value=(source, artifact, dependencies)), \
                 patch.object(rehearsal_host, "_protected_cms_migration_artifact", return_value=artifact), \
                 patch.object(rehearsal_host, "_run_as_cms",
                              side_effect=AssertionError("retry guard must run before CMS commands")):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "candidate already exists"):
                    rehearsal_host._install_migrated_database(config, source, "retry-op", root / "old-cms")
            self.assertFalse((artifact / "public/uploads").exists())
            self.assertEqual(candidate.read_bytes(), b"existing partial candidate")

    def test_cms_payload_accepts_operation_source_dependencies_and_internal_bin_links(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-cms-node-modules-") as temporary:
            root = Path(temporary) / "source/op/.staging193-rehearsal/op/migration"
            artifact = root / "cms-artifact"
            artifact.mkdir(parents=True)
            dependencies = root.parent.parent.parent.parent / "cms/node_modules"
            (dependencies / "@strapi/strapi/bin").mkdir(parents=True)
            (dependencies / "@strapi/strapi/bin/strapi.js").write_text("runtime", encoding="utf-8")
            (dependencies / ".bin").mkdir()
            (dependencies / ".bin/strapi").symlink_to("../@strapi/strapi/bin/strapi.js")
            (artifact / "node_modules").symlink_to(dependencies, target_is_directory=True)
            (artifact / "package-lock.json").write_text("{}", encoding="utf-8")
            (artifact / "public").mkdir()
            uploads = Path(temporary) / "uploads"
            uploads.mkdir()
            (artifact / "public/uploads").symlink_to(uploads, target_is_directory=True)
            self.assertEqual(len(rehearsal_host._cms_payload_sha256(artifact, uploads, dependencies)), 64)
            wrong_dependencies = root.parent.parent.parent.parent / "other/cms/node_modules"
            wrong_dependencies.mkdir(parents=True)
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "not a private installed dependency tree"):
                rehearsal_host._cms_payload_sha256(artifact, uploads, wrong_dependencies)

            legacy = Path(temporary) / "legacy-release"
            (legacy / "node_modules/.bin").mkdir(parents=True)
            outside = Path(temporary) / "outside"
            outside.write_text("not a dependency", encoding="utf-8")
            (legacy / "node_modules/.bin/escape").symlink_to(outside)
            (legacy / "public").mkdir()
            (legacy / "public/uploads").symlink_to(uploads, target_is_directory=True)
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "escapes node_modules"):
                rehearsal_host._cms_payload_sha256(legacy, uploads)

    def test_backup_and_release_tree_use_real_lstat_results(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-backup-lstat-") as temporary:
            root = Path(temporary)
            database = root / "live.sqlite"
            db = sqlite3.connect(database)
            db.execute("CREATE TABLE content (body TEXT NOT NULL)")
            db.execute("INSERT INTO content VALUES ('preserved')")
            db.commit()
            db.close()
            uploads = root / "uploads"
            uploads.mkdir()
            shared_photo = b"same photo bytes in separate namespaces"
            (uploads / "photo.jpg").write_bytes(shared_photo)
            static_media = root / "old-static/media"
            static_media.mkdir(parents=True)
            (static_media / "legacy.jpg").write_bytes(shared_photo)
            (root / "backups").mkdir()
            config = {"cmsDatabase": str(database), "backupRoot": str(root / "backups"), "cmsUser": getpass.getuser(),
                      "mediaRoots": [{"path": str(uploads), "prefix": "/uploads/"},
                                     {"path": str(static_media), "prefix": "/media/"}]}
            # /proc handle inspection is Linux-specific; exercise the real SQLite backup,
            # media walk, lstat checks, tar creation and digest verification on this host.
            with patch.object(rehearsal_host, "_assert_no_database_handles"):
                manifest = rehearsal_host._backup(config, "lstat-op")
            backup_dir = root / "backups/lstat-op"
            archive_bytes = (backup_dir / "backup.tar").read_bytes()
            self.assertEqual(sha(archive_bytes), manifest["archiveSha256"])
            self.assertEqual({row["url"].split("/", 2)[1] for row in manifest["media"]}, {"uploads", "media"})
            self.assertEqual({row["url"] for row in manifest["media"]},
                             {"/uploads/photo.jpg", "/media/legacy.jpg"})
            self.assertEqual({row["file"] for row in manifest["media"]},
                             {f"media/sha256:{sha(shared_photo)}"})
            offhost = root / "offhost"
            offhost.mkdir()
            operator.persist_offhost_backup(offhost, "lstat-op", "a" * 40, archive_bytes,
                                            manifest["archiveSha256"])
            db = sqlite3.connect(f"file:{backup_dir / 'database.sqlite'}?mode=ro", uri=True)
            try:
                self.assertEqual(db.execute("SELECT body FROM content").fetchone()[0], "preserved")
            finally:
                db.close()
            release = root / "release"
            (release / "nested").mkdir(parents=True)
            (release / "index.html").write_text("served", encoding="utf-8")
            (release / "nested/asset").write_bytes(b"asset")
            self.assertEqual(len(rehearsal_host._tree_sha256(release)), 64)

    def test_source_archive_extraction_is_bound_to_operation_and_provenance(self):
        sha_value = "a" * 40
        provenance = {"sourceSha": sha_value, "ref": "refs/heads/dev", "workflow": "Tests",
                      "workflowName": "Tests", "headBranch": "dev", "event": "push", "runId": 7,
                      "attempt": 1, "repository": "pgorbachev/ikpk", "runUrl": "https://github.com/pgorbachev/ikpk/actions/runs/7"}
        payload_buffer = io.BytesIO()
        with tarfile.open(fileobj=payload_buffer, mode="w:") as archive:
            for name, payload in (("candidate.txt", b"candidate"), ("cms/index.js", b"source CMS"),
                                  (".ikpk-rehearsal-ci.json", json.dumps(provenance).encode())):
                info = tarfile.TarInfo(name)
                info.size = len(payload)
                archive.addfile(info, io.BytesIO(payload))
        payload = payload_buffer.getvalue()
        digest = sha(payload)
        with tempfile.TemporaryDirectory(prefix="ikpk-source-admission-") as temporary:
            root = Path(temporary)
            releases = root / "releases"
            releases.mkdir()
            config = {"profile": "staging194-dev", "releaseRoot": str(releases), "allowedSourceRef": "refs/heads/dev",
                      "cmsUser": getpass.getuser(), "backupRoot": str(root / "backups")}
            candidate = releases / f"{sha_value}-source-op"
            self.assertEqual(rehearsal_host._extract_source_archive(config, sha_value, "source-op", payload,
                digest, provenance), candidate.resolve())
            self.assertEqual((candidate / "candidate.txt").read_bytes(), b"candidate")
            self.assertEqual(json.loads((candidate / ".ikpk-rehearsal-ci.json").read_text()), provenance)
            self.assertEqual(rehearsal_host._extract_source_archive(config, sha_value, "source-op", payload,
                digest, provenance), candidate.resolve())
            old_cms = (candidate / "cms/index.js").read_bytes()
            second = rehearsal_host._extract_source_archive(config, sha_value, "source-op-2", payload,
                digest, provenance)
            (second / "cms/index.js").write_bytes(b"second operation build output")
            self.assertEqual((candidate / "cms/index.js").read_bytes(), old_cms)
            self.assertNotEqual(second, candidate)

    def test_new_cms_command_prepares_before_journal_fence_and_backup(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-cms-prefence-order-") as temporary:
            root = Path(temporary)
            releases = root / "releases"
            releases.mkdir()
            (root / "state").mkdir()
            state = RehearsalState(root / "state")
            archive = b"admitted source"
            sha_value = "a" * 40
            provenance = {"sourceSha": sha_value, "ref": "refs/heads/dev", "workflow": "Tests",
                          "workflowName": "Tests", "headBranch": "dev", "event": "push", "runId": 7,
                          "attempt": 1, "repository": "pgorbachev/ikpk", "runUrl": "https://github.com/pgorbachev/ikpk/actions/runs/7"}
            config = {"profile": "staging194-dev", "releaseRoot": str(releases), "allowedSourceRef": "refs/heads/dev",
                      "cmsUser": getpass.getuser(), "backupRoot": str(root / "backups")}
            args = Namespace(operation_id="prefence-op", source_sha=sha_value,
                             provenance_b64=base64.b64encode(json.dumps(provenance).encode()).decode(),
                             archive_sha256=sha(archive), offhost_sha256=None)
            events = []
            source_root = releases / f"{sha_value}-{args.operation_id}"
            (root / "backups").mkdir()

            def prepare(_config, candidate, operation_id, _provenance):
                events.append("prepare")
                self.assertEqual(operation_id, args.operation_id)
                self.assertFalse(state.journal_path.exists())
                self.assertFalse(state.marker_path.exists())
                return candidate / ".staging193-rehearsal" / operation_id / "migration/cms-artifact"

            def start(_config, operation_state, operation_id, source_sha):
                events.append("start")
                operation_state.begin(operation_id, source_sha, {"cmsPath": "/old/cms"})
                operation_state.confirm_fence(operation_id, lambda: True)
                return operation_state.phase(operation_id)

            def backup(_config, operation_id):
                events.append("backup")
                directory = Path(config["backupRoot"]) / operation_id
                directory.mkdir()
                (directory / "manifest.json").write_text(json.dumps({"archiveSha256": "b" * 64}), encoding="utf-8")
                return {"archiveSha256": "b" * 64}

            host_stdin = type("HostStdin", (), {"buffer": io.BytesIO(archive)})()
            with patch.object(rehearsal_host.sys, "stdin", host_stdin), \
                 patch.object(rehearsal_host, "_extract_source_archive",
                              side_effect=lambda *_args: events.append("extract") or source_root), \
                 patch.object(rehearsal_host, "_prepare_cms_candidate", side_effect=prepare), \
                 patch.object(rehearsal_host, "_start_acquisition", side_effect=start), \
                 patch.object(rehearsal_host, "_verify_fence", side_effect=lambda *_args: events.append("verify")), \
                 patch.object(rehearsal_host, "_backup", side_effect=backup):
                result = rehearsal_host._cms_update(config, state, args)

            self.assertEqual(events, ["extract", "prepare", "start", "verify", "backup"])
            self.assertTrue(result["offhostBackupRequired"])
            self.assertEqual(result["backupSha256"], "b" * 64)

    def test_offhost_followup_reuses_prepared_candidate_without_npm_or_build(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-cms-prefence-followup-") as temporary:
            root = Path(temporary)
            state_root = root / "state"
            state_root.mkdir()
            state = RehearsalState(state_root)
            operation_id, sha_value = "prepared-op", "a" * 40
            state.begin(operation_id, sha_value, {"cmsPath": "/old/cms"})
            state.confirm_fence(operation_id, lambda: True)
            backup_root = root / "backups"
            manifest_dir = backup_root / operation_id
            manifest_dir.mkdir(parents=True)
            (manifest_dir / "manifest.json").write_text(json.dumps({"archiveSha256": "b" * 64}), encoding="utf-8")
            provenance = {"sourceSha": sha_value, "ref": "refs/heads/dev", "workflow": "Tests",
                          "workflowName": "Tests", "headBranch": "dev", "event": "push", "runId": 7,
                          "attempt": 1, "repository": "pgorbachev/ikpk", "runUrl": "https://github.com/pgorbachev/ikpk/actions/runs/7"}
            config = {"profile": "staging194-dev", "releaseRoot": str(root / "releases"), "backupRoot": str(backup_root),
                      "cmsDatabase": str(root / "live.db"), "cmsUnit": "ikpk-cms-prototype193.service",
                      "cmsHealthUrl": "http://127.0.0.1:1338/_health"}
            source_root = root / "candidate"
            args = Namespace(operation_id=operation_id, source_sha=sha_value,
                             provenance_b64=base64.b64encode(json.dumps(provenance).encode()).decode(),
                             archive_sha256=None, offhost_sha256="b" * 64)
            events = []
            host_stdin = type("HostStdin", (), {"buffer": type("NoRead", (), {
                "read": lambda *_args: self.fail("off-host follow-up must not read a new archive")})()})()
            with patch.object(rehearsal_host.sys, "stdin", host_stdin), \
                 patch.object(rehearsal_host, "_candidate_root", return_value=source_root), \
                 patch.object(rehearsal_host, "_validate_prepared_cms_candidate",
                              side_effect=lambda *_args: events.append("validate-prepared") or (source_root, source_root / "artifact", source_root / "deps/node_modules")), \
                 patch.object(rehearsal_host, "_prepare_cms_candidate",
                              side_effect=AssertionError("follow-up must not rebuild or install")), \
                 patch.object(rehearsal_host, "_start_acquisition", return_value=state.phase(operation_id)), \
                 patch.object(rehearsal_host, "_run_as_cms", side_effect=AssertionError("follow-up must not run npm")), \
                 patch.object(rehearsal_host, "_verify_fence"), \
                 patch.object(rehearsal_host, "_backup_manifest", return_value={"archiveSha256": "b" * 64}), \
                 patch.object(rehearsal_host, "_install_migrated_database",
                              return_value=(root / "candidate.db", root / "artifact", "c" * 64)), \
                 patch.object(rehearsal_host, "_create_capture_bundle", return_value=root / "capture"), \
                 patch.object(rehearsal_host, "_activate_cms", return_value={"db": "accepted"}), \
                 patch.object(rehearsal_host, "_wait_health"):
                result = rehearsal_host._cms_update(config, state, args)

            self.assertEqual(events, ["validate-prepared"])
            self.assertEqual(result["phase"], "cms-activated")

    def test_cms_activated_resume_verifies_only_journaled_runtime_updater(self):
        source_sha, operation_id = "a" * 40, "activated-updater-resume"
        artifact = {"artifactId": 9, "runId": 7, "attempt": 1,
                    "archiveSha256": "b" * 64, "payloadSha256": "c" * 64}
        provenance = {"sourceSha": source_sha, "ref": "refs/heads/main", "runId": 7,
                      "attempt": 1, "cmsArtifact": artifact}

        class State:
            def phase(self, _operation_id):
                return {"phase": "cms-activated", "sourceSha": source_sha}
            def _operation_rows(self, _operation_id):
                return [{"record": "start", "sourceSha": source_sha, "cmsArtifact": artifact}]

        root = Path("/tmp/unused-updater-resume")
        config = {"profile": "staging194", "allowedSourceRef": "refs/heads/main",
                  "cmsUnit": "ikpk-cms-prototype193.service", "cmsDatabase": str(root / "live.sqlite"),
                  "cmsHealthUrl": "http://127.0.0.1:1338/_health", "backupRoot": str(root / "backups")}
        args = Namespace(operation_id=operation_id, source_sha=source_sha,
                         provenance_b64=base64.b64encode(json.dumps(provenance).encode()).decode(),
                         offhost_sha256=None)
        with patch.object(rehearsal_host, "_validate_paired_ci_workflows"), \
             patch.object(rehearsal_host, "_trusted_cms_artifact", return_value=artifact), \
             patch.object(rehearsal_host, "_candidate_root", return_value=root / "candidate"), \
             patch.object(rehearsal_host, "_validate_prepared_cms_candidate",
                          return_value=(root / "candidate", root / "artifact", root / "deps")) as validate, \
             patch.object(rehearsal_host, "_backup_manifest", return_value={"archiveSha256": "d" * 64}), \
             patch.object(rehearsal_host, "_verify_fence"), \
             patch.object(rehearsal_host, "_wait_health"), \
             patch.object(rehearsal_host, "_service_pid", return_value=123), \
             patch.object(rehearsal_host, "_database_process_proof", return_value={"kind": "live"}):
            result = rehearsal_host._cms_update(config, State(), args)
        self.assertTrue(result["offhostBackupRequired"])
        self.assertIs(validate.call_args.kwargs["allow_runtime_updater"], True)

    def test_successful_migration_is_the_only_nonjournaled_verifier_allow_point(self):
        source_sha, operation_id = "a" * 40, "post-migration-updater"
        evidence = {"artifactId": 11, "runId": 8, "attempt": 1,
                    "archiveSha256": "b" * 64, "payloadSha256": "c" * 64}
        provenance = {"sourceSha": source_sha, "ref": "refs/heads/main", "runId": 8,
                      "attempt": 1, "cmsArtifact": evidence}
        temporary = tempfile.TemporaryDirectory(prefix="ikpk-post-migration-updater-")
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        old_pair = {"cmsPath": "/opt/old-cms", "cmsSourceEnvironment": {
            "IKPK_BUILD_WORKSPACE": "/opt/old-release", "IKPK_INSTALLED_COMMIT": "d" * 40}}

        class State:
            def phase(self, _operation_id):
                return {"phase": "fenced", "sourceSha": source_sha}
            def _operation_rows(self, _operation_id):
                return [{"record": "start", "sourceSha": source_sha,
                         "oldPair": old_pair, "cmsArtifact": evidence}]
            def mark_cms_activated(self, _operation_id):
                self.activated = True

        config = {"profile": "staging194", "allowedSourceRef": "refs/heads/main",
                  "cmsUnit": "ikpk-cms-prototype193.service", "cmsDatabase": str(root / "live.sqlite"),
                  "cmsHealthUrl": "http://127.0.0.1:1338/_health", "backupRoot": str(root / "backups")}
        backup_root = Path(config["backupRoot"]) / operation_id
        backup_root.mkdir(parents=True)
        (backup_root / "manifest.json").write_text("{}", encoding="utf-8")
        args = Namespace(operation_id=operation_id, source_sha=source_sha,
                         provenance_b64=base64.b64encode(json.dumps(provenance).encode()).decode(),
                         archive_sha256=None, offhost_sha256="d" * 64)
        validate_results = []
        with patch.object(rehearsal_host, "_validate_paired_ci_workflows"), \
             patch.object(rehearsal_host, "_trusted_cms_artifact", return_value=evidence), \
             patch.object(rehearsal_host, "_candidate_root", return_value=root / "candidate"), \
             patch.object(rehearsal_host, "_validate_prepared_cms_candidate",
                          side_effect=lambda *a, **kw: validate_results.append(kw.get("allow_runtime_updater", False))
                          or (root / "candidate", root / "artifact", root / "deps")), \
             patch.object(rehearsal_host, "_start_acquisition", return_value={"phase": "fenced"}), \
             patch.object(rehearsal_host, "_backup_manifest", return_value={"archiveSha256": "d" * 64}), \
             patch.object(rehearsal_host, "_preflight_staging194_source"), \
             patch.object(rehearsal_host, "_install_migrated_database",
                          return_value=(root / "candidate.db", root / "artifact", "e" * 64)), \
             patch.object(rehearsal_host, "_create_capture_bundle", return_value=root / "capture"), \
             patch.object(rehearsal_host, "_activate_cms", return_value={"kind": "live"}) as activate, \
             patch.object(rehearsal_host, "_wait_health"), \
             patch.object(rehearsal_host, "_verify_fence"):
            result = rehearsal_host._cms_update(config, State(), args)

        self.assertEqual(result["phase"], "cms-activated")
        self.assertEqual(validate_results, [False, False, False, True])
        self.assertEqual(activate.call_args.kwargs["cms_artifact"], evidence)

    def test_profileless_staging_cms_update_resumes_after_offhost_confirmation(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-profileless-two-call-cms-update-") as temporary:
            root = Path(temporary)
            state_root = root / "state"
            state_root.mkdir()
            state = RehearsalState(state_root)
            for directory in (root / "releases", root / "static", root / "uploads"):
                directory.mkdir(parents=True)
            live_db = root / "live.sqlite"
            live_db.write_bytes(b"live db")
            env_file = root / "site-build-current194.env"
            old_workspace = "/opt/ikpk-cms-prototype193/releases/" + "a" * 40 + "-previous-op"
            old_sha = "a" * 40
            env_file.write_text(f"IKPK_BUILD_WORKSPACE={old_workspace}\nIKPK_INSTALLED_COMMIT={old_sha}\n")
            env_file.chmod(0o600)
            config = {"cmsUnit": "ikpk-cms-prototype193.service", "cmsEnvironmentFile": str(env_file),
                      "currentCms": str(root / "current-cms"), "currentStatic": str(root / "current-static"),
                      "cmsDatabase": str(live_db), "mediaRoots": [{"prefix": "/uploads/", "path": str(root / "uploads")}],
                      "releaseRoot": str(root / "releases"), "backupRoot": str(root / "backups"),
                      "allowedSourceRef": "refs/heads/main", "writerUnits": [], "writerPrefixes": [],
                      "preservePrefixes": [], "cmsHealthUrl": "http://127.0.0.1:1338/_health"}
            operation_id, source_sha = "profileless-two-call", "b" * 40
            source_root = root / "releases" / f"{source_sha}-{operation_id}"
            archive = b"admitted-source-archive"
            artifact = {"artifactId": 17, "payloadSha256": "c" * 64}
            provenance = {"sourceSha": source_sha, "ref": "refs/heads/main"}
            base_args = {"operation_id": operation_id, "source_sha": source_sha,
                         "provenance_b64": base64.b64encode(json.dumps(provenance).encode()).decode(),
                         "archive_sha256": hashlib.sha256(archive).hexdigest()}
            host_stdin = type("HostStdin", (), {"buffer": io.BytesIO(archive)})()
            backup_bytes = b"captured off-host backup"
            backup_digest = hashlib.sha256(backup_bytes).hexdigest()

            def make_backup(_config, op):
                directory = Path(config["backupRoot"]) / op
                directory.mkdir(parents=True, exist_ok=True)
                (directory / "backup.tar").write_bytes(backup_bytes)
                (directory / "manifest.json").write_text(json.dumps({"operationId": op,
                    "archiveSha256": backup_digest}))
                return {"archiveSha256": backup_digest}

            real_lstat = Path.lstat
            def root_owned_environment(path, *args, **kwargs):
                info = real_lstat(path, *args, **kwargs)
                if path == env_file:
                    fields = list(info); fields[4] = 0
                    return os.stat_result(fields)
                return info

            def stop_at_migration(*_args, **_kwargs):
                raise rehearsal_host.HostFailure("test reached confirmed CMS migration")

            patches = (
                patch.object(rehearsal_host.sys, "stdin", host_stdin),
                patch.object(Path, "lstat", root_owned_environment),
                patch.object(rehearsal_host, "_current_target", side_effect=[root / "releases/old-cms", root / "static/old-site"]),
                patch.object(rehearsal_host, "_cms_payload_sha256", return_value="1" * 64),
                patch.object(rehearsal_host, "_tree_sha256", return_value="2" * 64),
                patch.object(rehearsal_host, "_config_sha256", return_value="3" * 64),
                patch.object(rehearsal_host, "_service_pid", return_value=321),
                patch.object(rehearsal_host, "_database_process_proof", return_value={"kind": "live"}),
                patch.object(rehearsal_host, "_validate_paired_ci_workflows"),
                patch.object(rehearsal_host, "_trusted_cms_artifact", return_value=artifact),
                patch.object(rehearsal_host, "_extract_source_archive", return_value=source_root),
                patch.object(rehearsal_host, "_prepare_cms_candidate"),
                patch.object(rehearsal_host, "_validate_prepared_cms_candidate", return_value=(source_root, source_root / "cms-artifact", root / "deps")),
                patch.object(rehearsal_host, "_pre_fence_staging194_process"),
                patch.object(rehearsal_host, "_assert_site_refresh_idle"),
                patch.object(rehearsal_host, "_write_site_publication_marker"),
                patch.object(rehearsal_host, "_set_flag"), patch.object(rehearsal_host, "_write_gate"),
                patch.object(rehearsal_host, "_verify_site_refresh_idle"),
                patch.object(rehearsal_host, "_stop_writers"), patch.object(rehearsal_host, "_verify_fence"),
                patch.object(rehearsal_host, "_backup", side_effect=make_backup),
                patch.object(rehearsal_host, "_preflight_staging194_source"),
                patch.object(rehearsal_host, "_install_migrated_database", side_effect=stop_at_migration),
            )
            with ExitStack() as stack:
                for patcher in patches:
                    stack.enter_context(patcher)
                first = rehearsal_host._cms_update(config, state,
                    Namespace(**base_args, offhost_sha256=None))
                self.assertTrue(first["offhostBackupRequired"])
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "test reached confirmed CMS migration"):
                    rehearsal_host._cms_update(config, state,
                        Namespace(**base_args, offhost_sha256=backup_digest))
                start = next(row for row in state._operation_rows(operation_id) if row.get("record") == "start")
                self.assertEqual(start["oldPair"]["cmsSourceEnvironment"], {
                    "IKPK_BUILD_WORKSPACE": old_workspace, "IKPK_INSTALLED_COMMIT": old_sha})

    def test_static_build_uses_capture_snapshot_for_prepare_and_build(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-capture-env-") as temporary:
            source = Path(temporary) / "candidate"
            web = source / "web"
            snapshot_dir = web / ".snapshot"
            snapshot_dir.mkdir(parents=True)
            (snapshot_dir / "snapshot.json").write_text('{"snapshotId":"snap:editor-data"}', encoding="utf-8")
            (source / ".ikpk-rehearsal-ci.json").write_text(json.dumps({"sourceSha": "a" * 40}), encoding="utf-8")
            retained = Path(temporary) / "releases"
            old_public = retained / "old" / "public"
            (old_public / "_astro").mkdir(parents=True)
            (old_public / "_astro/legacy.0123456789.css").write_text("previous hash asset", encoding="utf-8")
            calls = []

            def run_build(_config, cwd, argv, **kwargs):
                calls.append((argv, kwargs.get("environment")))
                if argv[:3] == ["/usr/bin/npm", "run", "build:demo193"]:
                    dist = web / "dist-demo193"
                    dist.mkdir()
                    (dist / "index.html").write_text("candidate", encoding="utf-8")
                return ""

            with patch.object(rehearsal_host, "_validate_prepared_web_dependencies"), \
                 patch.object(rehearsal_host, "_run_as_cms", side_effect=run_build):
                dist, _ = rehearsal_host._build_static({"staticReleaseRoot": str(retained),
                                                        "siteBaseUrl": "https://194.226.99.10"}, source,
                                                       Path(temporary) / "capture")
            self.assertFalse(any(argv[:2] == ["/usr/bin/npm", "ci"] for argv, _ in calls),
                             "static build must reuse web dependencies prepared before the fence")
            expected = {"CONTENT_SNAPSHOT_DIR": str(snapshot_dir), "DEMO_PROFILE": "demo193",
                        "DEPLOY_MODE": "stand", "PAYMENT_ROLE": "ci", "DEMO_FORMS": "stub",
                        "CHAT_LOADER_SRC": "none", "CHAT_OFFLINE_MESSAGE": "absent",
                        "DEMO_SITE_URL": "https://194.226.99.10"}
            snapshot_call = next(item for item in calls if "capture-content-snapshot.ts" in " ".join(item[0]))
            build_call = next(item for item in calls if item[0][:3] == ["/usr/bin/npm", "run", "build:demo193"])
            self.assertEqual(snapshot_call[1], expected)
            self.assertEqual(build_call[1], {**expected, "MAINTENANCE_BANNER": "off"})
            release = json.loads((dist / "release.json").read_text(encoding="utf-8"))
            self.assertEqual(release["commit"], "a" * 40)
            self.assertEqual(stat.S_IMODE((dist / "release.json").stat().st_mode), 0o644,
                             "release metadata must be readable by the static web server")
            self.assertFalse((dist / "_astro/legacy.0123456789.css").exists(),
                             "a static build must not inherit hashed assets from earlier releases")

    def test_static_build_passes_maintenance_banner_config_to_build_environment(self):
        for profile in ("staging194", "initial-prod", "production-static"):
            for configured, expected in ((None, "off"), ("off", "off"), ("on", "on")):
                with self.subTest(profile=profile, maintenance_banner=configured):
                    config = {"profile": profile, "siteBaseUrl": "https://194.226.99.10"}
                    if configured is not None:
                        config["maintenanceBanner"] = configured
                    # Stop at the child build command: no static output or host mutation is needed.
                    with patch.object(rehearsal_host, "_validate_prepared_web_dependencies"), \
                         patch.object(rehearsal_host, "_run_as_cms", side_effect=RuntimeError("build observed")) as run:
                        with self.assertRaisesRegex(RuntimeError, "build observed"):
                            rehearsal_host._build_static(config, Path("/unused/candidate"),
                                                         Path("/unused/capture"), reuse_snapshot=True)
                    run.assert_called_once()
                    self.assertEqual(run.call_args.kwargs["environment"].get("MAINTENANCE_BANNER"), expected)

    def test_static_build_rejects_invalid_maintenance_config_before_child_commands(self):
        for value in ("sometimes", "ON", "", True, 1, None):
            with self.subTest(maintenance_banner=value):
                with patch.object(rehearsal_host, "_validate_prepared_web_dependencies"), \
                     patch.object(rehearsal_host, "_run_as_cms") as run:
                    with self.assertRaisesRegex(rehearsal_host.HostFailure, "maintenanceBanner"):
                        rehearsal_host._build_static({"maintenanceBanner": value, "siteBaseUrl": "https://194.226.99.10"},
                                                     Path("/unused"), Path("/unused"))
                run.assert_not_called()

    def test_static_build_can_include_the_owner_approved_staging194_chat_loader(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-chat-env-") as temporary:
            root = Path(temporary)
            source = root / "candidate"
            web = source / "web"
            snapshot_dir = web / ".snapshot"
            snapshot_dir.mkdir(parents=True)
            (snapshot_dir / "snapshot.json").write_text('{"snapshotId":"snap:editor-data"}', encoding="utf-8")
            (source / ".ikpk-rehearsal-ci.json").write_text(json.dumps({"sourceSha": "a" * 40}), encoding="utf-8")
            releases = root / "releases"
            releases.mkdir()
            calls = []

            def run_build(_config, cwd, argv, **kwargs):
                calls.append((argv, kwargs.get("environment")))
                if argv[:3] == ["/usr/bin/npm", "run", "build:demo193"]:
                    dist = cwd / "dist-demo193"
                    dist.mkdir()
                    (dist / "index.html").write_text("candidate", encoding="utf-8")
                return ""

            with patch.object(rehearsal_host, "_validate_prepared_web_dependencies"), \
                 patch.object(rehearsal_host, "_run_as_cms", side_effect=run_build):
                rehearsal_host._build_static({"staticReleaseRoot": str(releases),
                                              "siteBaseUrl": "https://194.226.99.10"}, source,
                    root / "capture", chat_loader_src=rehearsal_host.STAGING194_CHAT_LOADER_SRC)

            build_environments = [environment for argv, environment in calls
                                  if argv[0] == "/usr/bin/npm"]
            self.assertEqual(len(build_environments), 1)
            self.assertEqual(build_environments[0]["CHAT_LOADER_SRC"],
                             "https://cdn-ru.bitrix24.ru/b35315886/crm/site_button/loader_2_siutnh.js")
            self.assertEqual(build_environments[0]["CHAT_LOADER_PROFILE"], "staging194-static-main")
            self.assertEqual(build_environments[0]["DEMO_FORMS"], "stub")
            self.assertEqual(build_environments[0]["PAYMENT_ROLE"], "ci")

    def test_static_build_refuses_unapproved_chat_loader_or_non_staging_profile(self):
        for config, loader in (
            ({}, "https://attacker.example/loader.js"),
            ({"profile": "initial-prod"}, rehearsal_host.STAGING194_CHAT_LOADER_SRC),
        ):
            with self.subTest(config=config, loader=loader):
                with self.assertRaisesRegex(rehearsal_host.HostFailure,
                                            "only staging194 static-main may use the owner-approved chat loader"):
                    rehearsal_host._build_static(config, Path("/unused"), Path("/unused"), chat_loader_src=loader)

    def test_initial_prod_static_build_preserves_chat_loader_for_capture_and_build(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-initial-prod-chat-env-") as temporary:
            root = Path(temporary)
            source = root / "candidate"
            web = source / "web"
            snapshot_dir = web / ".snapshot"
            snapshot_dir.mkdir(parents=True)
            source_sha, run_id, attempt = "a" * 40, 12345, 2
            snapshot = {
                "snapshotId": "snap:initial-prod-env",
                "sourcePolicy": "initial-production",
                "sourceAge": "source-bound",
                "origin": {"sourceId": "initial-prod-server-db"},
                "captureProof": {"captureId": rehearsal_host.INITIAL_PROD_OPERATION_ID,
                                 "sourceSha": source_sha, "runId": run_id, "attempt": attempt,
                                 "targetHost": rehearsal_host.INITIAL_PROD_HOST, "siteUrl": "https://ikpk.su"},
            }
            (snapshot_dir / "snapshot.json").write_text(json.dumps(snapshot), encoding="utf-8")
            (source / ".ikpk-rehearsal-ci.json").write_text(
                json.dumps({"sourceSha": source_sha, "runId": run_id, "attempt": attempt}), encoding="utf-8")
            releases = root / "releases"
            releases.mkdir()
            calls = []

            def run_build(_config, cwd, argv, **kwargs):
                calls.append((argv, kwargs.get("environment")))
                if argv[:3] == ["/usr/bin/npm", "run", "build"]:
                    (cwd / "dist").mkdir()
                    (cwd / "dist/index.html").write_text("candidate", encoding="utf-8")
                return ""

            with patch.object(rehearsal_host, "_validate_prepared_web_dependencies"), \
                 patch.object(rehearsal_host, "_run_as_cms", side_effect=run_build):
                rehearsal_host._build_static({"profile": "initial-prod", "staticReleaseRoot": str(releases)},
                                             source, root / rehearsal_host.INITIAL_PROD_OPERATION_ID / "capture")

            self.assertEqual(len(calls), 2)
            self.assertTrue(all(environment["CHAT_LOADER_SRC"] == rehearsal_host.INITIAL_PROD_CHAT_LOADER_SRC
                                for _, environment in calls))
            self.assertTrue(all("CHAT_OFFLINE_MESSAGE" not in environment for _, environment in calls))

    def test_exported_candidate_contains_exact_retained_static_bytes(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-export-") as temporary:
            root = Path(temporary)
            release_root = root / "releases"
            release = release_root / f"{'a' * 40}-export-op"
            release.mkdir(parents=True)
            (release / "index.html").write_text("candidate", encoding="utf-8")
            (release / "release.json").write_text(json.dumps({"commit": "a" * 40}), encoding="utf-8")
            candidate = root / "sources" / f"{'a' * 40}-export-op"
            snapshot = candidate / "web/.snapshot/snapshot.json"
            capture = candidate / ".staging193-rehearsal/export-op/capture/manifest.json"
            snapshot.parent.mkdir(parents=True)
            capture.parent.mkdir(parents=True)
            snapshot.write_text('{"snapshotId":"snap:captured"}', encoding="utf-8")
            capture.write_text('{"operationId":"export-op"}', encoding="utf-8")

            class State:
                @staticmethod
                def phase(_operation_id):
                    return {"phase": "cms-activated", "sourceSha": "a" * 40}

            payload = rehearsal_host._export_static({"staticReleaseRoot": str(release_root),
                                                       "releaseRoot": str(root / "sources")}, State(),
                                                       "export-op", "a" * 40)
            with tarfile.open(fileobj=io.BytesIO(payload), mode="r:") as archive:
                self.assertEqual(archive.extractfile("static/index.html").read(), b"candidate")
                self.assertEqual(json.loads(archive.extractfile("static/release.json").read()), {"commit": "a" * 40})
                self.assertEqual(json.loads(archive.extractfile("snapshot/snapshot.json").read()), {"snapshotId": "snap:captured"})
                self.assertEqual(json.loads(archive.extractfile("snapshot/capture-manifest.json").read()), {"operationId": "export-op"})

    def test_capture_builder_invokes_existing_sealer_path(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-capture-entrypoint-") as temporary:
            root = Path(temporary)
            source = root / "candidate"
            (source / "scripts/lib").mkdir(parents=True)
            (source / "web").mkdir()
            (source / "cms/src").mkdir(parents=True)
            sealer = source / "scripts/lib/seal-staging193-capture.mjs"
            sealer.write_bytes((ROOT / "scripts/lib/seal-staging193-capture.mjs").read_bytes())
            database = root / "candidate.sqlite"
            db = sqlite3.connect(database)
            db.execute("CREATE TABLE empty (value TEXT)")
            db.commit()
            db.close()
            uploads = root / "uploads"
            uploads.mkdir()
            static_media = root / "static-media"
            static_media.mkdir()
            (uploads / "photo.jpg").write_bytes(b"upload bytes")
            (static_media / "legacy.jpg").write_bytes(b"static media bytes")
            capture_root = source / ".staging193-rehearsal" / "capture-op"
            config = {"cmsUser": getpass.getuser(), "cmsDatabase": str(database), "mediaRoots": [
                {"path": str(uploads), "prefix": "/uploads/"},
                {"path": str(static_media), "prefix": "/media/"},
            ]}
            captured = {}

            def run_sealer(_config, cwd, argv, **_kwargs):
                captured["cwd"] = cwd
                captured["argv"] = argv
                self.assertTrue(Path(argv[1]).is_file())
                return ""

            with patch.object(rehearsal_host, "_run_as_cms", side_effect=run_sealer):
                result = rehearsal_host._create_capture_bundle(config, "capture-op", "a" * 40, source, database)
            self.assertEqual(result, capture_root / "capture")
            self.assertEqual(Path(captured["argv"][1]), sealer)
            self.assertEqual(Path(captured["argv"][1]).name, "seal-staging193-capture.mjs")
            media_rows = json.loads((result / "media-manifest.json").read_text(encoding="utf-8"))["media"]
            self.assertEqual({row["url"].split("/", 2)[1] for row in media_rows}, {"uploads", "media"})

    def test_recovery_restores_old_pair_when_unactivated_candidate_artifact_and_database_are_corrupt(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-rehearsal-static-media-recovery-") as temporary:
            root = Path(temporary)
            state_root = root / "state"
            state_root.mkdir()
            state = rehearsal_host.RehearsalState(state_root)
            operation_id = "static-media-recovery"
            source_sha = "a" * 40
            backup_root = root / "backups"
            backup_root.mkdir()
            cms_releases = root / "cms-releases"
            old_cms = cms_releases / "old"
            candidate_cms = cms_releases / "candidate"
            old_cms.mkdir(parents=True)
            candidate_cms.mkdir()
            current_cms = root / "current-cms"
            current_cms.symlink_to(candidate_cms)
            static_releases = root / "static-releases"
            old_static = static_releases / "old"
            candidate_static = static_releases / "candidate"
            (old_static / "media").mkdir(parents=True)
            (candidate_static / "media").mkdir(parents=True)
            (old_static / "media/legacy.jpg").write_bytes(b"old static media")
            (candidate_static / "media/legacy.jpg").write_bytes(b"candidate static media")
            current_static = root / "current-static"
            current_static.symlink_to(old_static)
            uploads = root / "uploads"
            uploads.mkdir()
            (uploads / "editor.jpg").write_bytes(b"old upload")
            live_database = root / "live.sqlite"

            def write_db(path: Path, value: str) -> None:
                existed = path.exists()
                db = sqlite3.connect(path)
                if existed:
                    db.execute("UPDATE content SET body=?", (value,))
                else:
                    db.execute("CREATE TABLE content (body TEXT NOT NULL)")
                    db.execute("INSERT INTO content VALUES (?)", (value,))
                db.commit()
                db.close()

            write_db(live_database, "old database")
            config = {"stateDir": str(state_root), "backupRoot": str(backup_root),
                      "siteRefreshState": str(root / "refresh" / "state.json"),
                      "sitePublicationMarker": "/var/lib/ikpk-rehearsal/site-publication/host-publication.json",
                      "cmsDatabase": str(live_database), "cmsUnit": "ikpk-cms-test.service",
                      "writerUnits": ["ikpk-cms-test.service"], "cmsHealthUrl": "http://127.0.0.1/health",
                      "siteHealthUrl": "https://127.0.0.1/", "currentCms": str(current_cms),
                      "releaseRoot": str(cms_releases), "currentStatic": str(current_static),
                      "cmsUser": getpass.getuser(),
                      "staticReleaseRoot": str(static_releases),
                      "mediaRoots": [{"path": str(uploads), "prefix": "/uploads/"},
                                     {"path": str(current_static / "media"), "prefix": "/media/"}]}
            old_pair = {"cmsPath": str(old_cms.resolve()), "staticPath": str(old_static.resolve()),
                        "staticTreeSha256": rehearsal_host._tree_sha256(old_static)}
            state.begin(operation_id, source_sha, old_pair)
            candidate_source = rehearsal_host._candidate_root(config, source_sha, operation_id)
            candidate_artifact = rehearsal_host._cms_artifact_path(candidate_source, operation_id)
            candidate_artifact.mkdir(parents=True)
            (candidate_artifact / "payload-corrupted-after-admission").write_bytes(b"corrupt candidate artifact")
            (candidate_artifact.parent / "candidate.db").write_bytes(b"corrupt candidate database")
            with patch.object(rehearsal_host, "_assert_no_database_handles"):
                manifest = rehearsal_host._backup(config, operation_id)
            backup_dir = backup_root / operation_id
            offhost = backup_dir / "offhost-backup"
            shutil.copytree(backup_dir, offhost, ignore=shutil.ignore_patterns("offhost-backup"))
            (uploads / "editor.jpg").write_bytes(b"candidate upload")
            write_db(live_database, "candidate database")
            current_static.unlink()
            current_static.symlink_to(candidate_static)
            candidate_media_before = (candidate_static / "media/legacy.jpg").read_bytes()
            active = {"started": False}

            def systemctl(argv, **_kwargs):
                if len(argv) > 1 and argv[1] == "start":
                    active["started"] = True
                if len(argv) > 1 and argv[1] == "is-active":
                    return subprocess.CompletedProcess(argv, 0 if active["started"] else 3, "", "")
                return subprocess.CompletedProcess(argv, 0, "", "")

            with patch.object(rehearsal_host, "_set_flag"), \
                 patch.object(rehearsal_host, "_write_gate"), \
                 patch.object(rehearsal_host, "_write_site_publication_marker"), \
                 patch.object(rehearsal_host, "_verify_fence"), \
                 patch.object(rehearsal_host, "_stop_writers"), \
                 patch.object(rehearsal_host, "_assert_no_database_handles"), \
                 patch.object(rehearsal_host, "_wait_health"), \
                 patch.object(rehearsal_host, "_service_pid", return_value=123), \
                 patch.object(rehearsal_host, "_database_process_proof", return_value={}), \
                 patch.object(rehearsal_host, "run", side_effect=systemctl):
                result = rehearsal_host._recover(config, state, operation_id)

            self.assertEqual(result["phase"], "recovered")
            self.assertEqual(current_static.resolve(), old_static.resolve())
            self.assertEqual(current_cms.resolve(), old_cms.resolve())
            self.assertEqual((candidate_static / "media/legacy.jpg").read_bytes(), candidate_media_before)
            self.assertEqual((old_static / "media/legacy.jpg").read_bytes(), b"old static media")
            self.assertEqual((uploads / "editor.jpg").read_bytes(), b"old upload")
            db = sqlite3.connect(f"file:{live_database}?mode=ro", uri=True)
            try:
                self.assertEqual(db.execute("SELECT body FROM content").fetchone()[0], "old database")
            finally:
                db.close()
            self.assertEqual({row["url"].split("/", 2)[1] for row in manifest["media"]}, {"uploads", "media"})

    def test_bad_static_media_backup_entry_is_rejected_before_upload_restore(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-rehearsal-bad-static-media-") as temporary:
            root = Path(temporary)
            uploads = root / "uploads"
            uploads.mkdir()
            (uploads / "keep.jpg").write_bytes(b"current uploads")
            backup = root / "backup"
            backup.mkdir()
            (backup / "media/sha256:bad").parent.mkdir(parents=True)
            (backup / "media/sha256:bad").write_bytes(b"bad digest")
            config = {"mediaRoots": [{"path": str(uploads), "prefix": "/uploads/"},
                                     {"path": str(root / "unavailable-current-media"), "prefix": "/media/"}]}
            valid_bytes = b"legacy media captured in backup"
            valid_file = backup / "media/sha256:valid"
            valid_file.write_bytes(valid_bytes)
            valid_entry = {"url": "/media/legacy.jpg", "originalName": "legacy.jpg",
                           "file": "media/sha256:valid", "sha256": sha(valid_bytes),
                           "mode": 0o640, "uid": 987, "gid": 987}
            # A recovery with a missing current media tree still succeeds: /media is
            # restored by selecting the old static release, never by writing this path.
            rehearsal_host._restore_media(config, backup, {"media": [valid_entry]})
            self.assertFalse((root / "unavailable-current-media").exists())
            self.assertFalse(list(uploads.iterdir()))

            invalid_cases = [
                ("digest", {**valid_entry, "file": "media/sha256:bad", "sha256": "0" * 64},
                 "media bytes failed digest"),
                ("url-mismatch", {**valid_entry, "originalName": "different.jpg"},
                 "does not match configured URL roots"),
                ("unsafe-path", {**valid_entry, "url": "/media/../escape.jpg",
                                  "originalName": "../escape.jpg"}, "media path is unsafe"),
            ]
            for label, entry, message in invalid_cases:
                with self.subTest(case=label):
                    (uploads / "keep.jpg").write_bytes(b"current uploads")
                    with self.assertRaisesRegex(rehearsal_host.HostFailure, message):
                        rehearsal_host._restore_media(config, backup, {"media": [entry]})
                    self.assertEqual((uploads / "keep.jpg").read_bytes(), b"current uploads")

    def test_imported_offhost_backup_is_bound_to_server_archive_digest(self):
        operation_id = "operator-test"
        archive_bytes = backup_archive(operation_id)
        digest = sha(archive_bytes)
        with tempfile.TemporaryDirectory(prefix="ikpk-offhost-import-") as temporary:
            root = Path(temporary)
            server_backup = root / operation_id
            server_backup.mkdir()
            (server_backup / "manifest.json").write_text(json.dumps({
                "operationId": operation_id, "archiveSha256": digest,
            }))
            (server_backup / "backup.tar").write_bytes(b"corrupt server-side copy")
            config = {"backupRoot": str(root)}
            offhost = rehearsal_host._import_offhost_backup(config, operation_id, archive_bytes, digest)
            manifest = rehearsal_host._backup_manifest({"backupRoot": str(root)}, operation_id, offhost)
            self.assertEqual(manifest["archiveSha256"], digest)
            self.assertEqual(manifest["operationId"], operation_id)
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "exact server-captured backup"):
                rehearsal_host._import_offhost_backup(config, operation_id, archive_bytes, "0" * 64)

    def test_nginx_validation_failure_restores_both_previous_gate_files(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-nginx-gate-") as temporary:
            root = Path(temporary)
            map_file = root / "writer-map.conf"
            server_file = root / "writer-server.conf"
            map_file.write_text("previous map\n")
            server_file.write_text("previous server gate\n")
            active = f"{map_file}\n{server_file}\nikpk_rehearsal_write_block"
            calls = [
                __import__("subprocess").CompletedProcess(["nginx", "-T"], 0, active, ""),
                rehearsal_host.HostFailure("simulated nginx -t rejection"),
                __import__("subprocess").CompletedProcess(["nginx", "-t"], 1, "", "old config checked"),
            ]
            config = {"writerPrefixes": ["/admin"], "preservePrefixes": ["/api/payments/status"],
                      "nginxMapFile": str(map_file), "nginxServerGateFile": str(server_file),
                      "nginxBinary": "nginx", "nginxService": "nginx.service"}
            with patch.object(rehearsal_host, "run", side_effect=calls):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "simulated nginx -t rejection"):
                    rehearsal_host._write_gate(config, True)
            self.assertEqual(map_file.read_text(), "previous map\n")
            self.assertEqual(server_file.read_text(), "previous server gate\n")

    def test_writer_gate_matches_normalized_uri_and_keeps_path_boundaries(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-nginx-gate-normalized-") as temporary:
            root = Path(temporary)
            map_file = root / "writer-map.conf"
            server_file = root / "writer-server.conf"
            active = f"{map_file}\n{server_file}\nikpk_rehearsal_write_block"
            config = {"writerPrefixes": ["/admin"], "preservePrefixes": ["/api/payments/"],
                      "nginxMapFile": str(map_file), "nginxServerGateFile": str(server_file),
                      "nginxBinary": "nginx", "nginxService": "nginx.service"}
            with patch.object(rehearsal_host, "run", side_effect=[
                    subprocess.CompletedProcess(["nginx", "-T"], 0, active, ""),
                    subprocess.CompletedProcess(["nginx", "-t"], 0, "", ""),
                    subprocess.CompletedProcess(["systemctl", "reload"], 0, "", "")]):
                rehearsal_host._write_gate(config, True)

            generated = map_file.read_text()
            self.assertIn('map "$request_method:$uri" $ikpk_rehearsal_write_block {', generated)
            self.assertIn(r"~*^(POST|PUT|PATCH|DELETE):/admin(?:/|$) 1;", generated)
            self.assertIn(r"~*^(POST|PUT|PATCH|DELETE):/api/payments(?:/|$) 0;", generated)
            writer_pattern = re.compile(r"^(POST|PUT|PATCH|DELETE):/admin(?:/|$)", re.IGNORECASE)
            # Nginx's $uri is normalized and excludes query arguments: an encoded /admin
            # path maps to POST:/admin, while query strings cannot change the path decision.
            self.assertRegex("POST:/admin", writer_pattern)
            self.assertRegex("POST:/admin/anything", writer_pattern)
            self.assertNotRegex("POST:/administrator", writer_pattern)

    def test_production_writer_gate_drains_pre_reload_workers_before_returning(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-nginx-drain-") as temporary:
            root = Path(temporary)
            map_file, server_file = root / "map.conf", root / "server.conf"
            active = f"{map_file}\n{server_file}\nikpk_rehearsal_write_block"
            config = {"profile": "production-paired", "writerPrefixes": ["/admin"],
                      "preservePrefixes": ["/uploads/"], "nginxMapFile": str(map_file),
                      "nginxServerGateFile": str(server_file), "nginxBinary": "nginx",
                      "nginxService": "nginx.service"}
            with patch.object(rehearsal_host, "_nginx_worker_pids", return_value={100, 101}) as snapshot, \
                 patch.object(rehearsal_host, "_wait_nginx_workers_exit") as drained, \
                 patch.object(rehearsal_host, "run", side_effect=[
                     subprocess.CompletedProcess(["nginx", "-T"], 0, "", ""),
                     subprocess.CompletedProcess(["nginx", "-T"], 0, active, ""),
                     subprocess.CompletedProcess(["nginx", "-t"], 0, "", ""),
                     subprocess.CompletedProcess(["systemctl", "reload"], 0, "", "")]):
                rehearsal_host._write_gate(config, True)
            snapshot.assert_called_once_with(config)
            drained.assert_called_once_with({100, 101})

    def test_writer_fence_keeps_disabled_payment_status_route_at_404(self):
        commands = []
        def probe(argv, **_kwargs):
            commands.append(argv)
            if argv[-1] == "https://194.226.99.10/api/payments/rehearsal/status":
                return subprocess.CompletedProcess(argv, 0, "\n404", "")
            if argv[-1] == "https://194.226.99.10/":
                return subprocess.CompletedProcess(argv, 0, "200", "")
            return subprocess.CompletedProcess(argv, 0, "503", "")
        config = {"writerProbeUrls": ["https://194.226.99.10/api"],
                  "preserveProbeUrl": "https://194.226.99.10/",
                  "paymentStatusProbeUrl": "https://194.226.99.10/api/payments/rehearsal/status"}
        with patch.object(rehearsal_host, "run", side_effect=probe):
            rehearsal_host._verify_fence(config)
        self.assertTrue(any("--request" in argv for argv in commands))
        self.assertIn(config["paymentStatusProbeUrl"], [argv[-1] for argv in commands])

    def test_production_paired_fence_requires_invalid_request_id_rejection_without_payment_payload(self):
        commands = []
        def probe(argv, **_kwargs):
            commands.append(argv)
            if argv[-1] == "https://ikpk.su/api/payments/rehearsal/status":
                return subprocess.CompletedProcess(
                    argv, 0,
                    '{"status":"rejected","errors":[{"field":"requestId","message":"must be UUID v4"}]}\n400',
                    "")
            if argv[-1] == "https://ikpk.su/":
                return subprocess.CompletedProcess(argv, 0, "200", "")
            return subprocess.CompletedProcess(argv, 0, "503", "")
        config = {"profile": "production-paired", "writerProbeUrls": ["https://ikpk.su/api"],
                  "preserveProbeUrl": "https://ikpk.su/",
                  "paymentStatusProbeUrl": "https://ikpk.su/api/payments/rehearsal/status"}
        with patch.object(rehearsal_host, "run", side_effect=probe):
            rehearsal_host._verify_fence(config)
        payment_probe = next(argv for argv in commands if argv[-1] == config["paymentStatusProbeUrl"])
        self.assertNotIn("--request", payment_probe)
        self.assertNotIn("--data", payment_probe)
        self.assertNotIn("--data-raw", payment_probe)

    def test_production_paired_fence_rejects_unexpected_payment_status_contract(self):
        def probe(argv, **_kwargs):
            if argv[-1] == "https://ikpk.su/api/payments/rehearsal/status":
                return subprocess.CompletedProcess(argv, 0, '{"status":"not_found"}\n404', "")
            if argv[-1] == "https://ikpk.su/":
                return subprocess.CompletedProcess(argv, 0, "200", "")
            return subprocess.CompletedProcess(argv, 0, "503", "")
        config = {"profile": "production-paired", "writerProbeUrls": ["https://ikpk.su/api"],
                  "preserveProbeUrl": "https://ikpk.su/",
                  "paymentStatusProbeUrl": "https://ikpk.su/api/payments/rehearsal/status"}
        with patch.object(rehearsal_host, "run", side_effect=probe):
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "invalid probe requestId"):
                rehearsal_host._verify_fence(config)

    def test_database_replacement_removes_stale_wal_and_shm_and_keeps_mode(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-db-replace-") as temporary:
            root = Path(temporary)
            source = root / "candidate.db"
            destination = root / "live.db"
            for path, value in ((source, "candidate"), (destination, "old")):
                db = sqlite3.connect(path)
                db.execute("CREATE TABLE state(value TEXT)")
                db.execute("INSERT INTO state VALUES (?)", (value,))
                db.commit()
                db.close()
            destination.chmod(0o640)
            Path(str(destination) + "-wal").write_bytes(b"stale WAL")
            Path(str(destination) + "-shm").write_bytes(b"stale SHM")
            _copy_atomic(source, destination)
            self.assertEqual(destination.stat().st_mode & 0o777, 0o640)
            self.assertFalse(Path(str(destination) + "-wal").exists())
            self.assertFalse(Path(str(destination) + "-shm").exists())
            db = sqlite3.connect(f"file:{destination}?mode=ro", uri=True)
            try:
                self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")
                self.assertEqual(db.execute("SELECT value FROM state").fetchone()[0], "candidate")
            finally:
                db.close()

    def test_release_pointer_switch_is_atomic_and_stays_inside_retained_root(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-pointer-") as temporary:
            root = Path(temporary)
            releases = root / "releases"
            releases.mkdir()
            old = releases / "old"
            new = releases / "new"
            old.mkdir()
            new.mkdir()
            pointer = root / "current"
            pointer.symlink_to(old)
            _switch_pointer(pointer, new, releases)
            self.assertEqual(pointer.resolve(), new.resolve())
            outside = root / "outside"
            outside.mkdir()
            with self.assertRaisesRegex(Exception, "escapes configured root"):
                _switch_pointer(pointer, outside, releases)
            self.assertEqual(pointer.resolve(), new.resolve())

    def test_static_pointer_is_owned_by_cms_before_atomic_switch_and_old_pointer_survives_failure(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-pointer-owner-") as temporary:
            root = Path(temporary)
            releases = root / "releases"
            releases.mkdir()
            old, new = releases / "old", releases / "new"
            old.mkdir()
            new.mkdir()
            root.chmod(0o3775)
            pointer = root / "current"
            pointer.symlink_to(old)
            uid, gid = os.getuid(), os.getgid()

            _switch_pointer(pointer, new, releases, owner=(uid, gid))
            self.assertEqual(pointer.resolve(), new.resolve())
            self.assertEqual((pointer.lstat().st_uid, pointer.lstat().st_gid), (uid, gid))

            with patch.object(rehearsal_host.os, "chown", side_effect=PermissionError("chown denied")):
                with self.assertRaisesRegex(PermissionError, "chown denied"):
                    _switch_pointer(pointer, old, releases, owner=(uid + 1, gid + 1))
            self.assertEqual(pointer.resolve(), new.resolve())
            self.assertEqual(list(root.glob(".ikpk-pointer-stage-*")), [])

    def test_static_pointer_eexist_does_not_delete_competing_staging_link_or_change_current(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-pointer-eexist-") as temporary:
            root = Path(temporary)
            releases = root / "releases"
            releases.mkdir()
            old, new, outside = releases / "old", releases / "new", root / "outside"
            old.mkdir(); new.mkdir(); outside.mkdir()
            pointer = root / "current"
            pointer.symlink_to(old)
            original_symlink_to = Path.symlink_to

            def collide(path, target, **kwargs):
                if path.parent.name.startswith(".ikpk-pointer-stage-"):
                    original_symlink_to(path, outside, **kwargs)
                    raise FileExistsError("simulated competing entry")
                return original_symlink_to(path, target, **kwargs)

            with patch.object(Path, "symlink_to", autospec=True, side_effect=collide):
                with self.assertRaisesRegex(FileExistsError, "competing entry"):
                    _switch_pointer(pointer, new, releases, owner=(os.getuid(), os.getgid()))
            self.assertEqual(pointer.resolve(), old.resolve())
            stage = next(root.glob(".ikpk-pointer-stage-*"))
            competing = next(stage.iterdir())
            self.assertEqual(competing.resolve(), outside.resolve())
            competing.unlink()
            stage.rmdir()

    def test_static_pointer_rejects_staging_link_substitution_without_clobbering_current(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-pointer-substitution-") as temporary:
            root = Path(temporary)
            releases = root / "releases"
            releases.mkdir()
            old, new, outside = releases / "old", releases / "new", root / "outside"
            old.mkdir(); new.mkdir(); outside.mkdir()
            pointer = root / "current"
            pointer.symlink_to(old)
            displaced_links = []
            def substitute(path, uid, gid, *, follow_symlinks=True):
                displaced = path.with_name(path.name + "-displaced")
                path.rename(displaced)
                displaced_links.append(displaced)
                path.symlink_to(outside, target_is_directory=True)
                return None

            with patch.object(rehearsal_host.os, "chown", side_effect=substitute):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "changed before activation"):
                    _switch_pointer(pointer, new, releases, owner=(os.getuid(), os.getgid()))
            self.assertEqual(pointer.resolve(), old.resolve())
            stage = next(root.glob(".ikpk-pointer-stage-*"))
            substituted = next(path for path in stage.iterdir() if path not in displaced_links)
            self.assertEqual(substituted.resolve(), outside.resolve())
            self.assertEqual(os.readlink(substituted), str(outside))
            substituted.unlink()
            for displaced in displaced_links:
                displaced.unlink()
            stage.rmdir()

    def test_static_pointer_switch_ignores_crash_left_private_link(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-pointer-crash-left-") as temporary:
            root = Path(temporary)
            releases = root / "releases"
            releases.mkdir()
            old, new = releases / "old", releases / "new"
            old.mkdir(); new.mkdir()
            pointer = root / "current"
            pointer.symlink_to(old)
            stage = root / ".ikpk-pointer-stage-interrupted"
            stage.mkdir(mode=0o700)
            (stage / "interrupted-operation").symlink_to(old)

            _switch_pointer(pointer, new, releases, owner=(os.getuid(), os.getgid()))

            self.assertEqual(pointer.resolve(), new.resolve())
            self.assertEqual((stage / "interrupted-operation").resolve(), old.resolve())

    def test_offhost_backup_verifies_actual_database_and_media_member_digests(self):
        archive = backup_archive()
        operator.verify_backup_tar(archive, sha(archive))
        with tempfile.TemporaryDirectory(prefix="ikpk-offhost-copy-") as temporary:
            target = operator.persist_offhost_backup(Path(temporary), "operator-test", "a" * 40,
                                                       archive, sha(archive))
            self.assertEqual(target.read_bytes(), archive)
        with self.assertRaisesRegex(operator.Refusal, "digest"):
            operator.verify_backup_tar(archive + b"tampered", sha(archive))

    def test_production_restore_schema_is_read_from_exact_journaled_source_commit(self):
        source_sha = "2fee597b5335f6c61fd61a622fa2a5f3f475a605"
        with tempfile.TemporaryDirectory(prefix="ikpk-old-cms-schema-") as temporary:
            schema = Path(temporary) / "schema"
            digest = operator.production_paired_schema_from_commit(source_sha, schema)
            self.assertRegex(digest, r"^[a-f0-9]{64}$")
            self.assertEqual(len(list(schema.rglob("*.json"))), len(operator.CMS_CAPTURE_SCHEMA_PATHS))

    def test_production_backup_sidecar_binds_old_schema_digest_to_backup_and_admission(self):
        source_sha = "2fee597b5335f6c61fd61a622fa2a5f3f475a605"
        archive = backup_archive()
        with tempfile.TemporaryDirectory(prefix="ikpk-paired-backup-sidecar-") as temporary:
            fingerprint = "sha256:" + "b" * 64
            with patch.object(operator, "production_paired_backup_fingerprint", return_value=fingerprint):
                backup = operator.persist_offhost_backup(Path(temporary), "paired-op", "a" * 40, archive,
                    sha(archive), {"runId": 7, "attempt": 2},
                    f"/opt/ikpk-cms/releases/{source_sha}-paired-op/.staging193-rehearsal/op/migration/cms-artifact",
                    old_projector_sha="9fad640520a90518a89d2751701acd2faa10ab21")
            metadata = json.loads(backup.with_suffix(".json").read_text(encoding="utf-8"))
            self.assertEqual(metadata["oldCmsSourceSha"], source_sha)
            self.assertEqual(metadata["oldProjectorSourceSha"], "9fad640520a90518a89d2751701acd2faa10ab21")
            self.assertRegex(metadata["oldCmsSchemaSha256"], r"^[a-f0-9]{64}$")
            self.assertEqual(metadata["sha256"], sha(archive))
            self.assertEqual(metadata["runId"], 7)
            self.assertEqual(metadata["attempt"], 2)
            self.assertEqual(metadata["snapshotFingerprint"], fingerprint)
            self.assertNotIn("provenanceLineage", metadata)

    def test_completed_production_backup_preserves_original_projector_and_admission_on_resume(self):
        cms_sha = "a" * 40
        original_projector = "b" * 40
        old_static_projector = "c" * 40
        archive = backup_archive("resume-op")
        archive_sha = sha(archive)
        existing = {"operationId": "resume-op", "sourceSha": original_projector, "sha256": archive_sha,
                    "runId": 7, "attempt": 2, "oldCmsSourceSha": cms_sha, "oldCmsSchemaSha256": "d" * 64,
                    "snapshotFingerprint": "sha256:" + "e" * 64}
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            path = directory / "resume-op.tar"
            path.write_bytes(archive)
            metadata = path.with_suffix(".json")
            metadata.write_text(json.dumps(existing, indent=2), encoding="utf-8")
            metadata_bytes = metadata.read_bytes()
            with patch.object(operator, "production_paired_schema_source", return_value=(cms_sha, "d" * 64)), \
                 patch.object(operator, "production_paired_backup_fingerprint") as projector:
                self.assertEqual(operator.persist_offhost_backup(
                    directory, "resume-op", original_projector, archive, archive_sha, {"runId": 7, "attempt": 2},
                    "/old", old_projector_sha=old_static_projector), path)
                with self.assertRaisesRegex(operator.Refusal, "different or incomplete recovery evidence"):
                    operator.persist_offhost_backup(
                        directory, "resume-op", original_projector, archive, archive_sha,
                        {"runId": 7, "attempt": 3}, "/old", old_projector_sha=old_static_projector)
                projector.assert_not_called()
            self.assertEqual(metadata.read_bytes(), metadata_bytes)

    def test_production_backup_is_durable_before_content_projection_can_fail(self):
        source_sha = "2fee597b5335f6c61fd61a622fa2a5f3f475a605"
        archive = backup_archive()
        with tempfile.TemporaryDirectory(prefix="ikpk-paired-durable-before-projection-") as temporary:
            with patch.object(operator, "production_paired_backup_fingerprint",
                              side_effect=operator.Refusal("tsx failed after backup")):
                with self.assertRaisesRegex(operator.Refusal, "tsx failed"):
                    operator.persist_offhost_backup(Path(temporary), "durable-op", "a" * 40, archive,
                        sha(archive), {"runId": 7, "attempt": 2},
                        f"/opt/ikpk-cms/releases/{source_sha}-old/cms-artifact",
                        old_projector_sha=source_sha)
            backup = Path(temporary) / "durable-op.tar"
            metadata = json.loads(backup.with_suffix(".json").read_text(encoding="utf-8"))
            self.assertEqual(backup.read_bytes(), archive)
            self.assertEqual(metadata, {"operationId": "durable-op", "sourceSha": "a" * 40,
                                        "sha256": sha(archive)})

    def test_production_paired_direct_cms_update_checks_old_schema_before_source_admission(self):
        source_sha = "c" * 40
        status = json.dumps({"phase": "idle", "oldPair": {"cmsPath":
            f"/opt/ikpk-cms/releases/{source_sha}-old-release/cms-artifact",
            "staticPath": f"/var/www/ikpk/releases/{source_sha}-old-release", "staticProjector": {"sourceSha": source_sha, "snapshotId": "snap:" + "c" * 64, "releaseMetadataSha256": "e" * 64},
            "historicalRegistryManifest": None}}).encode()
        args = Namespace(profile="production-paired", command="cms-update", host=None,
                         operation_id="shallow-preflight")
        def ssh(arguments, **_kwargs):
            preflight = space_preflight_response(arguments)
            return preflight if preflight is not None else status

        with patch.object(operator, "_source_tree_bytes", return_value=10), \
             patch.object(operator, "ssh_remote", side_effect=ssh) as remote, \
             patch.object(operator, "capture", side_effect=operator.Refusal("exact old CMS commit missing")):
            with self.assertRaisesRegex(operator.Refusal, "exact old CMS commit missing"):
                operator.invoke(args)
        self.assertEqual(remote.call_count, 1)
        self.assertEqual(remote.call_args_list[0].args[0][0], "status")
        self.assertNotIn("--space-preflight", remote.call_args_list[0].args[0])

    def test_production_recover_reopens_unchanged_pair_before_reading_partial_local_backup(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-no-mutation-cli-recovery-") as temporary:
            backup_dir = Path(temporary) / "production-paired"; backup_dir.mkdir()
            (backup_dir / "partial.tar").write_bytes(b"incomplete")
            calls = []
            def ssh(arguments, **_kwargs):
                calls.append(arguments)
                if arguments[0] == "status":
                    return json.dumps({"phase": "fenced"}).encode()
                if arguments[0] == "recover":
                    return json.dumps({"phase": "recovered", "dataRestored": False}).encode()
                raise AssertionError(arguments)
            args = Namespace(profile="production-paired", command="recover", operation_id="partial-recovery",
                             host=None, backup_dir=temporary, rollback_committed=False, operator=None, reason=None)
            with patch.object(operator, "ssh_remote", side_effect=ssh):
                operator.invoke(args)
            self.assertEqual([call[0] for call in calls], ["status", "recover"])

    def test_production_ordinary_recover_never_bypasses_imported_or_prepared_restore_provenance(self):
        for stage in ("after-import", "after-restore-prepared"):
            with self.subTest(stage=stage), tempfile.TemporaryDirectory(prefix="ikpk-prepared-recovery-") as temporary:
                root = Path(temporary); op = "restore-resume"
                rows = [{"record": "start", "operationId": op, "sourceSha": "a" * 40,
                         "oldPair": {"cmsPath": "/old/cms", "staticPath": "/old/site"}}]
                if stage == "after-restore-prepared":
                    rows.append({"record": "restore-prepared", "operationId": op,
                                 "databaseSha256": "b" * 64, "fingerprint": "sha256:" + "c" * 64})
                class State:
                    def _is_committed(self, _): return False
                    def _is_recovered(self, _): return False
                    def _operation_rows(self, _): return rows
                if stage == "after-import":
                    (root / op / "offhost-backup").mkdir(parents=True)
                database = root / "live.sqlite"; database.write_bytes(b"untouched")
                config = {"profile": "production-paired", "backupRoot": str(root), "cmsDatabase": str(database)}
                with patch.object(rehearsal_host, "_start_acquisition") as start:
                    with self.assertRaisesRegex(rehearsal_host.HostFailure, "resume staged restore"):
                        rehearsal_host._recover(config, State(), op)
                start.assert_not_called()

    def test_production_stage_restore_accepts_host_proven_no_mutation_recovery(self):
        # The host may safely reopen without staging a restore when the pre-activation
        # pair still matches its checkpoint-bound evidence; do not demand a false CAS event.
        with tempfile.TemporaryDirectory(prefix="ikpk-no-mutation-stage-recovery-") as temporary:
            payload = backup_archive("op"); digest = sha(payload); source = "a" * 40
            target = Path(temporary) / "op.tar"; target.write_bytes(payload)
            target.with_suffix(".json").write_text(json.dumps({"operationId": "op", "sourceSha": source,
                "sha256": digest, "runId": 1, "attempt": 1, "oldCmsSourceSha": source,
                "oldCmsSchemaSha256": "b" * 64}), encoding="utf-8")
            calls = []
            def ssh(arguments, **_kwargs):
                calls.append(arguments)
                if arguments[0] == "status":
                    return json.dumps({"phase": "fenced", "oldPair": {"cmsPath":
                        f"/opt/ikpk-cms/releases/{source}-old/cms-artifact"}}).encode()
                if arguments[0] == "recover":
                    return json.dumps({"phase": "recovered", "dataRestored": False}).encode()
                raise AssertionError(arguments)
            args = Namespace(profile="production-paired", command="recover", operation_id="op",
                             host=None, backup_dir=temporary, rollback_committed=False, operator=None, reason=None)
            with patch.object(operator, "production_paired_backup_fingerprint", return_value="sha256:" + "c" * 64), \
                 patch.object(operator, "ssh_remote", side_effect=ssh):
                operator.invoke(args)
            self.assertEqual([call[0] for call in calls], ["status", "recover"])

    def test_production_pair_uses_its_verified_backup_without_reading_the_shared_stand_ledger(self):
        old_source = "2fee597b5335f6c61fd61a622fa2a5f3f475a605"
        source_sha = "c" * 40
        archive = backup_archive()
        fingerprint = "sha256:" + "d" * 64
        status = json.dumps({"phase": "idle", "oldPair": {"cmsPath":
            f"/opt/ikpk-cms/releases/{old_source}-old-release/cms-artifact",
            "staticPath": f"/var/www/ikpk/releases/{old_source}-old-release", "staticProjector": {"sourceSha": old_source, "snapshotId": "snap:" + "c" * 64, "releaseMetadataSha256": "e" * 64},
            "historicalRegistryManifest": None}}).encode()
        calls = []
        def ssh(arguments, **_kwargs):
            calls.append(arguments)
            preflight = space_preflight_response(arguments)
            if preflight is not None: return preflight
            if arguments[0] == "status": return status
            if arguments[0] == "export-backup": return archive
            if arguments[0] == "cms-update" and "--offhost-sha256" in arguments:
                return json.dumps({"phase": "cms-activated"}).encode()
            if arguments[0] == "cms-update":
                return json.dumps({"phase": "fenced", "offhostBackupRequired": True,
                                   "backupSha256": sha(archive)}).encode()
            raise AssertionError(arguments)
        with tempfile.TemporaryDirectory(prefix="ikpk-production-op-lineage-") as temporary:
            backup_dir = Path(temporary); backup_dir.mkdir(exist_ok=True)
            tsx = backup_dir / "web/node_modules/.bin/tsx"
            tsx.parent.mkdir(parents=True); tsx.touch()
            args = Namespace(profile="production-paired", command="cms-update", host=None,
                             operation_id="production-op", source_sha=source_sha, backup_dir=temporary)
            with patch.object(operator, "_source_tree_bytes", return_value=10), \
                 patch.object(operator, "ssh_remote", side_effect=ssh), \
                 patch.object(operator, "ROOT", backup_dir), \
                 patch.object(operator, "validate_production_paired_admission", return_value={"runId": 7, "attempt": 2}), \
                 patch.object(operator, "fetch_cms_candidate_artifact", return_value=b"cms tar payload"), \
                 patch.object(operator, "make_archive", return_value=(b"source archive", "e" * 64)), \
                 patch.object(operator, "production_paired_schema_source", return_value=(old_source, "f" * 64)), \
                 patch.object(operator, "production_paired_backup_fingerprint", return_value=fingerprint), \
                 patch.object(operator, "production_projector_contract", return_value="a" * 64), \
                 patch.object(operator, "_prepare_historical_projector"), \
                 patch.object(operator, "capture", side_effect=AssertionError("must not read shared stand ledger")) as capture:
                operator.invoke(args)
            self.assertFalse(capture.called)
            metadata = json.loads((backup_dir / "production-op.json").read_text(encoding="utf-8"))
            self.assertEqual(metadata["snapshotFingerprint"], fingerprint)
            self.assertNotIn("provenanceLineage", metadata)
            operation_calls = [call for call in calls if "--space-preflight" not in call]
            self.assertEqual([call[0] for call in operation_calls],
                             ["status", "cms-update", "export-backup", "status", "cms-update"])

    def test_production_static_acceptance_refuses_snapshot_different_from_operation_backup(self):
        source_sha = "c" * 40
        fingerprint = "sha256:" + "d" * 64
        calls = []
        def ssh(arguments, **_kwargs):
            calls.append(arguments)
            if arguments[0] == "status": return json.dumps({"sourceSha": source_sha, "phase": "cms-activated"}).encode()
            if arguments[0] == "static-publish": return json.dumps({"phase": "browser-check-required",
                "staticTreeSha256": "a" * 64}).encode()
            if arguments[0] == "export-static":
                candidate = io.BytesIO()
                with tarfile.open(fileobj=candidate, mode="w:"):
                    pass
                return candidate.getvalue()
            raise AssertionError(arguments)
        with tempfile.TemporaryDirectory(prefix="ikpk-production-stale-snapshot-") as temporary:
            backup_dir = Path(temporary); backup_dir.mkdir(exist_ok=True)
            (backup_dir / "production-op.json").write_text(json.dumps({
                "operationId": "production-op", "sourceSha": source_sha, "runId": 7, "attempt": 2,
                "oldCmsSourceSha": source_sha, "snapshotFingerprint": fingerprint}), encoding="utf-8")
            args = Namespace(profile="production-paired", command="static-publish", host=None,
                             operation_id="production-op", source_sha=source_sha, backup_dir=temporary)
            with patch.object(operator, "ssh_remote", side_effect=ssh), \
                 patch.object(operator, "validate_production_paired_admission", return_value={"runId": 7, "attempt": 2}), \
                 patch.object(operator, "browser_check", return_value="sha256:" + "e" * 64), \
                 patch.object(operator, "production_projector_contract", return_value="f" * 64):
                with self.assertRaisesRegex(operator.Refusal, "differs from the fingerprint captured in the verified backup"):
                    operator.invoke(args)
            self.assertEqual([call[0] for call in calls], ["status", "static-publish", "export-static"])

    def test_production_recovery_refuses_backup_snapshot_fingerprint_mismatch_before_host_restore(self):
        source = "2fee597b5335f6c61fd61a622fa2a5f3f475a605"
        payload = backup_archive("production-op")
        digest = sha(payload)
        with tempfile.TemporaryDirectory(prefix="ikpk-production-recovery-snapshot-") as temporary:
            backup_dir = Path(temporary)
            target = backup_dir / "production-op.tar"; target.write_bytes(payload)
            target.with_suffix(".json").write_text(json.dumps({"operationId": "production-op",
                "sourceSha": "a" * 40, "sha256": digest, "runId": 1, "attempt": 1,
                "oldCmsSourceSha": source, "oldCmsSchemaSha256": "b" * 64,
                "snapshotFingerprint": "sha256:" + "c" * 64}), encoding="utf-8")
            calls = []
            def ssh(arguments, **_kwargs):
                calls.append(arguments)
                if arguments[0] == "status": return json.dumps({"phase": "cms-activated", "oldPair": {
                    "cmsPath": f"/opt/ikpk-cms/releases/{source}-old/cms-artifact"}}).encode()
                raise AssertionError(arguments)
            args = Namespace(profile="production-paired", command="recover", operation_id="production-op",
                             host=None, backup_dir=temporary, rollback_committed=False, operator=None, reason=None)
            with patch.object(operator, "production_paired_backup_fingerprint", return_value="sha256:" + "d" * 64), \
                 patch.object(operator, "ssh_remote", side_effect=ssh):
                with self.assertRaisesRegex(operator.Refusal, "snapshot fingerprint differs"):
                    operator.invoke(args)
            self.assertEqual([call[0] for call in calls], ["status", "status"])


class StaticMainAdmissionTests(unittest.TestCase):
    def test_destination_lock_reuses_the_launcher_descriptor_without_releasing_it(self):
        import fcntl
        with tempfile.TemporaryDirectory(prefix="ikpk-prelocked-publication-") as temporary:
            lock_path = Path(temporary) / "publication.lock"
            lock_path.touch(mode=0o600)
            os.chmod(lock_path, 0o600)
            descriptor = os.open(lock_path, os.O_RDWR)
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            owner = SimpleNamespace(pw_uid=os.getuid())
            config = {"publicationLock": lock_path, "cmsUser": "test-owner"}
            with patch.object(rehearsal_host, "PRODUCTION_PUBLICATION_LOCK", lock_path), \
                 patch.object(rehearsal_host.pwd, "getpwnam", return_value=owner):
                with rehearsal_host._destination_publication_lock(config, prelocked_fd=descriptor):
                    self.assertTrue(os.fstat(descriptor))
                replacement_descriptor = os.open(lock_path, os.O_RDWR)
                try:
                    with self.assertRaises(BlockingIOError):
                        fcntl.flock(replacement_descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                finally:
                    os.close(replacement_descriptor)
            os.close(descriptor)

    def test_paired_helper_identity_is_checked_under_destination_lock_before_journal_or_mutation(self):
        import fcntl
        with tempfile.TemporaryDirectory(prefix="ikpk-helper-identity-lock-") as temporary:
            state_dir = Path(temporary) / "state"
            state_dir.mkdir()
            lock_path = Path(temporary) / "publication.lock"
            lock_path.touch(mode=0o600)
            os.chmod(lock_path, 0o600)
            descriptor = os.open(lock_path, os.O_RDWR)
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            config = {"stateDir": str(state_dir), "profile": "staging194",
                      "publicationLock": lock_path, "cmsUser": "test-owner"}

            def runtime_identity():
                replacement_fd = os.open(lock_path, os.O_RDWR)
                try:
                    with self.assertRaises(BlockingIOError):
                        fcntl.flock(replacement_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                finally:
                    os.close(replacement_fd)
                return "0" * 64

            provenance = {"runId": 1, "attempt": 1, "hostHelperArtifact": {
                "artifactId": 2, "runId": 1, "attempt": 1,
                "archiveSha256": "b" * 64, "payloadSha256": "c" * 64},
                "hostHelperRuntimeIdentity": "a" * 64}
            args = Namespace(profile="staging194", action="cms-update", operation_id="helper-op",
                source_sha="a" * 40,
                provenance_b64=base64.b64encode(json.dumps(provenance).encode()).decode(),
                expected_host_helper_identity="a" * 64,
                _publication_lock_fd=descriptor)
            with patch.object(rehearsal_host.os, "geteuid", return_value=0), \
                 patch.object(rehearsal_host, "_root_config", return_value=config), \
                 patch.object(rehearsal_host, "_configure_profile_temp"), \
                 patch.object(rehearsal_host, "PRODUCTION_PUBLICATION_LOCK", lock_path), \
                 patch.object(rehearsal_host.pwd, "getpwnam", return_value=SimpleNamespace(pw_uid=os.getuid())), \
                 patch.object(rehearsal_host, "_host_helper_runtime_identity", side_effect=runtime_identity), \
                 patch.object(RehearsalState, "read_journal_for_cleanup") as read_journal:
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "identity changed"):
                    rehearsal_host.dispatch(args)
            read_journal.assert_not_called()
            os.close(descriptor)

    def test_old_launcher_without_preimport_lock_fd_refuses_identity_before_config_or_journal(self):
        identity = "a" * 64
        provenance = {"runId": 1, "attempt": 1, "hostHelperArtifact": {
            "artifactId": 2, "runId": 1, "attempt": 1,
            "archiveSha256": "b" * 64, "payloadSha256": "c" * 64},
            "hostHelperRuntimeIdentity": identity}
        encoded = base64.b64encode(json.dumps(provenance).encode()).decode()
        base_args = ["--profile", "staging194", "cms-update", "--operation-id", "old-launcher",
                     "--source-sha", "a" * 40, "--provenance-b64", encoded]
        with patch.object(rehearsal_host.os, "geteuid", return_value=0), \
             patch.object(rehearsal_host, "_root_config") as root_config:
            for option in ("--expected-host-helper-identity=" + identity,
                           "--expected-host-helper-ident=" + identity):
                with self.subTest(option=option):
                    self.assertEqual(rehearsal_host.main([*base_args, option]), 2)
            root_config.assert_not_called()

    def test_capture_projection_digest_binds_field_map_and_snapshot_transformer(self):
        import os
        with tempfile.TemporaryDirectory(prefix="ikpk-capture-projection-") as temporary:
            root = Path(temporary)
            old, new = root / "old", root / "new"
            for source in (old, new):
                (source / "web/scripts/lib").mkdir(parents=True)
                (source / "web/scripts/lib/content-field-map.ts").write_text("export const fields = {};", encoding="utf-8")
                (source / "web/scripts/capture-content-snapshot.ts").write_text("export const transform = 1;", encoding="utf-8")
            original = rehearsal_host._static_main_capture_projection_sha256(old, os.getuid(), os.getgid())
            self.assertEqual(original,
                rehearsal_host._static_main_capture_projection_sha256(new, os.getuid(), os.getgid()))
            (new / "web/scripts/capture-content-snapshot.ts").write_text("export const transform = 2;", encoding="utf-8")
            self.assertNotEqual(original,
                rehearsal_host._static_main_capture_projection_sha256(new, os.getuid(), os.getgid()))

    def test_reuse_refuses_capture_operation_with_later_rollback_state(self):
        for later_record in ("static-main-rollback-intent", "static-main-rollback-completed",
                             "static-main-rolled-back"):
            with self.subTest(later_record=later_record), tempfile.TemporaryDirectory(
                    prefix="ikpk-reuse-terminal-state-") as temporary:
                state = RehearsalState(Path(temporary))
                state._append({"version": 1, "record": "static-main-start", "operationKind": "static-main",
                    "operationId": "capture-op", "sourceSha": "a" * 40, "cmsFingerprint": {"cms": "same"}})
                state._append({"version": 1, "record": "static-main-prepared", "operationKind": "static-main",
                    "operationId": "capture-op", "sourceSha": "a" * 40, "cmsFingerprint": {"cms": "same"}})
                state._append({"version": 1, "record": "static-main-committed", "operationKind": "static-main",
                    "operationId": "capture-op", "sourceSha": "a" * 40})
                state._append({"version": 1, "record": later_record, "operationKind": "static-main",
                    "operationId": "capture-op", "sourceSha": "a" * 40})
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "prepared terminal staging194"):
                    rehearsal_host._verify_reusable_static_capture({}, state, "capture-op", Path("/unused"),
                        {"cms": "same"}, [])

    def _committed_static_main_fixture(self, root: Path, current_name="candidate", *,
                                       old_pdf_url: Optional[str] = None,
                                       candidate_pdf_url: Optional[str] = None,
                                       old_html: Optional[str] = None):
        root = root.resolve()
        releases = root / "releases"
        releases.mkdir()
        old = releases / "old"
        candidate = releases / f"{'a' * 40}-main-op"
        foreign = releases / "foreign"
        for directory, body in ((old, old_html or "old"), (candidate, "candidate"), (foreign, "foreign")):
            directory.mkdir()
            (directory / "index.html").write_text(body, encoding="utf-8")
        for directory, route in ((old, old_pdf_url), (candidate, candidate_pdf_url)):
            if route is None:
                continue
            pdf_bytes = b"%PDF-1.7\ncompatible offer\n%%EOF\n"
            pdf_path = directory / route.lstrip("/")
            pdf_path.parent.mkdir(parents=True, exist_ok=True)
            pdf_path.write_bytes(pdf_bytes)
            (directory / ".ikpk-managed-pdfs.json").write_text(json.dumps({
                "version": 1,
                "active": [{"url": route, "sha256": hashlib.sha256(pdf_bytes).hexdigest(), "aliases": []}],
                "offerUrl": route,
            }), encoding="utf-8")
        pointer = root / "current"
        pointer.symlink_to({"candidate": candidate, "foreign": foreign, "old": old}[current_name])
        cms_release = root / "cms-release"
        cms_release.mkdir()
        (cms_release / "payload.json").write_text("cms unchanged", encoding="utf-8")
        current_cms = root / "current-cms"
        current_cms.symlink_to(cms_release)
        state_dir = root / "state"
        state_dir.mkdir()
        state = RehearsalState(state_dir)
        old_digest = rehearsal_host._tree_sha256(old)
        candidate_digest = rehearsal_host._tree_sha256(candidate)
        (candidate / "release.json").write_text(json.dumps({"commit": "a" * 40,
            "operationId": "main-op", "snapshotId": "snap:main",
            "staticTreeSha256": candidate_digest}), encoding="utf-8")
        candidate_manifest_path = candidate / ".ikpk-managed-pdfs.json"
        if candidate_manifest_path.is_file():
            candidate_manifest = json.loads(candidate_manifest_path.read_text(encoding="utf-8"))
            old_manifest = json.loads((old / ".ikpk-managed-pdfs.json").read_text(encoding="utf-8"))
            candidate_routes = {route for item in candidate_manifest["active"]
                                for route in [item["url"], *item["aliases"]]}
            old_routes = {route for item in old_manifest["active"]
                          for route in [item["url"], *item["aliases"]]}
            pdf_session = rehearsal_host._static_main_managed_pdf_session({
                "profile": "staging194", "staticReleaseRoot": str(releases)})
            pdf_session.write_managed_pdf_state({"version": 1, "committed": {
                "generation": 1, "digest": rehearsal_host._PUBLICATION_REMOTE_MODULE.tree_digest(str(candidate)),
                "active": candidate_manifest["active"], "retired": sorted(old_routes - candidate_routes)},
                "intent": None})
        state._append({"version": 1, "record": "static-main-start", "operationKind": "static-main",
            "operationId": "main-op", "sourceSha": "a" * 40, "oldStaticPath": str(old),
            "oldStaticTreeSha256": old_digest, "provenance": {}})
        state._append({"version": 1, "record": "static-main-prepared", "operationKind": "static-main",
            "operationId": "main-op", "sourceSha": "a" * 40, "staticTreeSha256": candidate_digest,
            "snapshotId": "snap:main"})
        state._append({"version": 1, "record": "static-main-switch-intent", "operationKind": "static-main",
            "operationId": "main-op", "sourceSha": "a" * 40, "oldStaticPath": str(old),
            "candidateStaticPath": str(candidate), "staticTreeSha256": candidate_digest})
        state._append({"version": 1, "record": "static-main-switched", "operationKind": "static-main",
            "operationId": "main-op", "sourceSha": "a" * 40, "staticTreeSha256": candidate_digest})
        state._append({"version": 1, "record": "static-main-committed", "operationKind": "static-main",
            "operationId": "main-op", "sourceSha": "a" * 40, "staticTreeSha256": candidate_digest,
            "snapshotId": "snap:main"})
        return {"profile": "staging194", "currentStatic": str(pointer), "staticReleaseRoot": str(releases),
                "cmsUser": getpass.getuser(),
                "currentCms": str(current_cms)}, state, pointer, old, candidate, foreign

    def test_static_main_expired_rollback_requires_exact_current_and_durable_audit(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-expired-rollback-") as temporary:
            config, state, pointer, old, candidate, _foreign = self._committed_static_main_fixture(Path(temporary))
            old_digest = rehearsal_host._tree_sha256(old)
            shutil.rmtree(old)
            # The installed staging194 config omits this field; _root_config supplies its default.
            config.pop("profile")
            result = rehearsal_host._static_main_recover(
                config, state, "main-op", accept_expired_rollback=True,
                operator_name="release-operator", reason="Test stand rollback tree was lost")
            self.assertEqual(result["phase"], "rollback-target-expired")
            self.assertEqual(pointer.resolve(strict=True), candidate.resolve(strict=True))
            audit = next(row for row in state._operation_rows("main-op")
                         if row.get("record") == "static-main-rollback-expired")
            self.assertEqual(audit["oldStaticPath"], str(old))
            self.assertEqual(audit["oldStaticTreeSha256"], old_digest)
            self.assertEqual(audit["candidateStaticPath"], str(candidate))
            self.assertEqual(audit["candidateStaticTreeSha256"], rehearsal_host._tree_sha256(candidate))
            self.assertEqual(audit["operator"], "release-operator")
            self.assertEqual(audit["reason"], "Test stand rollback tree was lost")
            self.assertIsNone(rehearsal_host._current_rollback_target(
                Path(config["staticReleaseRoot"]), candidate,
                state.read_journal_for_cleanup(validate_history=True), None))
            rows = state.read_journal_for_cleanup(validate_history=True)
            self.assertEqual([row["record"] for row in rows if row.get("operationId") == "main-op"][-1],
                             "static-main-rollback-expired")
            old.mkdir()
            (old / "index.html").write_text("old", encoding="utf-8")
            count_before = len(state._operation_rows("main-op"))
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "forbidden after.*accepted as expired"):
                rehearsal_host._static_main_recover(config, state, "main-op", rollback_committed=True,
                    operator_name="release-operator", reason="Attempt to revive rollback")
            self.assertEqual(len(state._operation_rows("main-op")), count_before)
            self.assertEqual(pointer.resolve(strict=True), candidate.resolve(strict=True))

    def test_static_main_expired_rollback_refuses_present_target_or_changed_current(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-expired-present-") as temporary:
            config, state, pointer, old, _candidate, _foreign = self._committed_static_main_fixture(Path(temporary))
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "still exists"):
                rehearsal_host._static_main_recover(
                    config, state, "main-op", accept_expired_rollback=True,
                    operator_name="release-operator", reason="Test stand reset")
            self.assertFalse(any(row.get("record") == "static-main-rollback-expired"
                                 for row in state._operation_rows("main-op")))
            self.assertEqual(pointer.resolve(strict=True), old.parent / ("a" * 40 + "-main-op"))

        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-expired-foreign-") as temporary:
            config, state, pointer, old, _candidate, foreign = self._committed_static_main_fixture(
                Path(temporary), current_name="foreign")
            shutil.rmtree(old)
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "no longer points to this candidate"):
                rehearsal_host._static_main_recover(
                    config, state, "main-op", accept_expired_rollback=True,
                    operator_name="release-operator", reason="Test stand reset")
            self.assertFalse(any(row.get("record") == "static-main-rollback-expired"
                                 for row in state._operation_rows("main-op")))
            self.assertEqual(pointer.resolve(strict=True), foreign.resolve(strict=True))

    def test_static_main_expired_rollback_cleanup_retry_preserves_marker_until_success(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-expired-retry-") as temporary:
            root = Path(temporary)
            config, state, pointer, old, candidate, _foreign = self._committed_static_main_fixture(root)
            shutil.rmtree(old)
            marker = {"version": 1, "operationId": "main-op", "profile": "staging194",
                      "phase": "cleanup-pending"}
            config.update({"profile": "staging194", "stateDir": str(root / "state"),
                           "sitePublicationMarker": "/unused-marker", "siteRefreshState": str(root / "refresh.json")})
            cleanup_results = iter(({"cleanupPending": True, "cleanupError": "synthetic interruption"},
                                    {"removedReleases": [], "retainedLegacy": []}))

            def cleanup(*_args):
                return next(cleanup_results)

            def invoke():
                args = Namespace(profile="staging194", action="static-main-recover", operation_id="main-op",
                    source_sha=None, accept_expired_rollback=True, rollback_committed=False,
                    operator="release-operator", reason="Test stand reset", space_preflight=False)
                return rehearsal_host.dispatch(args)

            with patch.object(rehearsal_host, "_root_config", return_value=config), \
                 patch.object(rehearsal_host.os, "geteuid", return_value=0), \
                 patch.object(rehearsal_host, "_configure_profile_temp"), \
                 patch.object(rehearsal_host, "_destination_publication_lock", return_value=nullcontext()), \
                 patch.object(rehearsal_host, "_assert_site_refresh_idle"), \
                 patch.object(rehearsal_host, "_read_site_publication_marker", side_effect=lambda _config: marker.copy() or None), \
                 patch.object(rehearsal_host, "_write_site_publication_marker"), \
                 patch.object(rehearsal_host, "_clear_site_publication_marker", side_effect=lambda *_args: marker.clear()), \
                 patch.object(rehearsal_host, "_cleanup_after_commit", side_effect=cleanup):
                first = invoke()
                self.assertTrue(first["cleanupPending"])
                self.assertEqual(marker["phase"], "cleanup-pending")
                self.assertEqual(pointer.resolve(strict=True), candidate.resolve(strict=True))
                second = invoke()
                self.assertEqual(second["phase"], "rollback-target-expired")
                self.assertEqual(marker, {})
                self.assertEqual(pointer.resolve(strict=True), candidate.resolve(strict=True))
                third = invoke()
                self.assertTrue(third["idempotent"])
                self.assertEqual(third["phase"], "rollback-target-expired")
                self.assertEqual(sum(row.get("record") == "static-main-rollback-expired"
                                     for row in state._operation_rows("main-op")), 1)

    # Guard R1 (committed retry, red now): a repeated static-main request for a committed operation reports
    # the committed result without reading its source tree. The retry reaches _static_main_prepare because the
    # client omits --browser-digest and the journal already has rows for the operation (dispatch returns there
    # before reading stdin). Mutation: in _static_main_prepare drop the committed short-circuit.
    def test_static_main_committed_retry_reports_committed_after_source_removed(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-committed-retry-") as temporary:
            config, state, _pointer, _old, candidate, _foreign = self._committed_static_main_fixture(Path(temporary))
            committed_digest = rehearsal_host._tree_sha256(candidate)
            # The fixture names the served tree like a source tree; make it the source root and remove it.
            config = {**config, "releaseRoot": str(candidate.parent)}
            shutil.rmtree(candidate)
            with patch.object(rehearsal_host, "_validate_static_main_admission"):
                result = rehearsal_host._static_main_prepare(config, state, "main-op", "a" * 40, {})
            self.assertEqual(result["phase"], "committed")
            self.assertEqual(result["operationId"], "main-op")
            self.assertEqual(result["sourceSha"], "a" * 40)
            self.assertEqual(result["staticTreeSha256"], committed_digest)
            # Once rollback has started the operation is no longer reported as committed.
            state._append({"version": 1, "record": "static-main-rollback-intent", "operationKind": "static-main",
                           "operationId": "main-op", "sourceSha": "a" * 40})
            with patch.object(rehearsal_host, "_validate_static_main_admission"):
                try:
                    later = rehearsal_host._static_main_prepare(config, state, "main-op", "a" * 40, {})
                except rehearsal_host.HostFailure:
                    later = {}
            self.assertNotEqual(later.get("phase"), "committed")

    def test_static_main_fails_closed_until_release_policy_is_explicit(self):
        with self.assertRaisesRegex(rehearsal_host.HostFailure, "ci-only-approved"):
            rehearsal_host._static_main_release_policy({"profile": "staging194"})
        with self.assertRaisesRegex(rehearsal_host.HostFailure, "ci-only-approved"):
            rehearsal_host._static_main_release_policy({"profile": "staging194",
                                                         "staticMainReleasePolicy": "published-release-required"})

    def test_static_main_admission_requires_exact_main_tests_push(self):
        config = {"profile": "staging194", "staticMainReleasePolicy": "ci-only-approved"}
        provenance = {"repository": "pgorbachev/ikpk", "ref": "refs/heads/main",
                      "sourceSha": "a" * 40, "workflow": "Tests", "workflowName": "Tests",
                      "event": "push", "headBranch": "main", "runId": 39670066783,
                      "attempt": 2, "status": "completed", "conclusion": "success",
                      "requiredJobs": sorted(rehearsal_host.STATIC_MAIN_REQUIRED_JOBS),
                      "runUrl": "https://github.com/pgorbachev/ikpk/actions/runs/39670066783",
                      "additionalWorkflows": [{"workflow": workflow, "headSha": "a" * 40,
                          "event": "push", "headBranch": "main", "runId": index + 100,
                          "attempt": 1, "status": "completed", "conclusion": "success",
                          "requiredJobs": ["required job"],
                          "runUrl": f"https://github.com/pgorbachev/ikpk/actions/runs/{index + 100}"}
                          for index, workflow in enumerate(rehearsal_host.STATIC_MAIN_ADDITIONAL_WORKFLOWS)]}
        rehearsal_host._validate_static_main_admission(config, "a" * 40, provenance)
        for changed in ({**provenance, "ref": "refs/heads/dev", "headBranch": "dev"},
                        {**provenance, "sourceSha": "b" * 40},
                        {**provenance, "event": "pull_request"},
                        {**provenance, "attempt": 0}):
            with self.subTest(changed=changed), self.assertRaises(rehearsal_host.HostFailure):
                rehearsal_host._validate_static_main_admission(config, "a" * 40, changed)

    def test_static_main_host_cli_accepts_explicit_reuse_capture_operation_id(self):
        with patch.object(rehearsal_host, "dispatch") as dispatch:
            dispatch.return_value = {"phase": "browser-check-required"}
            result = rehearsal_host.main(["static-main", "--operation-id", "new-build",
                "--source-sha", "a" * 40, "--provenance-b64", "e30=",
                "--reuse-capture-operation-id", "sealed-capture"])
        self.assertEqual(result, 0)
        self.assertEqual(dispatch.call_args.args[0].reuse_capture_operation_id, "sealed-capture")

    def test_static_main_expected_installed_cms_sha_is_checked_under_locks_before_start(self):
        from contextlib import contextmanager

        expected_cms_sha, installed_cms_sha, source_sha = "b" * 40, "c" * 40, "a" * 40
        provenance = {"sourceSha": source_sha, "ref": "refs/heads/main"}
        archive = b"candidate source archive"

        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-cms-binding-") as temporary:
            root = Path(temporary)
            state_dir = root / "state"
            state_dir.mkdir()
            config = {"profile": "staging194", "stateDir": str(state_dir), "cmsUser": "cms",
                "publicationLock": str(rehearsal_host.PRODUCTION_PUBLICATION_LOCK),
                "sitePublicationMarker": str(rehearsal_host.SITE_PUBLICATION_MARKER_DIR /
                    rehearsal_host.SITE_PUBLICATION_MARKER),
                "siteRefreshState": str(root / "refresh-state.json")}
            args = Namespace(profile="staging194", action="static-main", operation_id="cms-binding",
                source_sha=source_sha, provenance_b64=base64.b64encode(json.dumps(provenance).encode()).decode(),
                archive_sha256=hashlib.sha256(archive).hexdigest(), browser_digest=None,
                reuse_capture_operation_id=None, expected_installed_cms_sha=expected_cms_sha)

            for installed, should_refuse in ((installed_cms_sha, True), (expected_cms_sha, False)):
                with self.subTest(installed=installed), tempfile.TemporaryDirectory(
                        prefix="ikpk-static-main-cms-binding-case-") as case_dir:
                    case_root = Path(case_dir)
                    case_state = case_root / "state"
                    case_state.mkdir()
                    case_config = {**config, "stateDir": str(case_state)}
                    lock_state = {"held": False}

                    @contextmanager
                    def destination_lock(*_args, **_kwargs):
                        lock_state["held"] = True
                        try:
                            yield
                        finally:
                            lock_state["held"] = False

                    def installed_sha_under_lock(_config, _state):
                        self.assertTrue(lock_state["held"], "CMS binding must be inspected under destination lock")
                        return installed

                    source_root = case_root / "source"
                    with patch.object(rehearsal_host.os, "geteuid", return_value=0), \
                         patch.object(rehearsal_host, "_root_config", return_value=case_config), \
                         patch.object(rehearsal_host, "_configure_profile_temp"), \
                         patch.object(rehearsal_host, "_destination_publication_lock", side_effect=destination_lock), \
                         patch.object(rehearsal_host, "_assert_site_refresh_idle"), \
                         patch.object(rehearsal_host, "_assert_site_publication_admission"), \
                         patch.object(rehearsal_host, "_read_site_publication_marker", return_value=None), \
                         patch.object(rehearsal_host, "_write_site_publication_marker") as write_marker, \
                         patch.object(rehearsal_host, "_staging194_current_cms_source_sha",
                                      side_effect=installed_sha_under_lock) as inspect_cms, \
                         patch.object(rehearsal_host, "_validate_static_main_admission"), \
                         patch.object(rehearsal_host, "_extract_source_archive", return_value=source_root), \
                         patch.object(rehearsal_host, "_static_main_prepare",
                                      return_value={"phase": "browser-check-required"}) as prepare, \
                         patch.object(rehearsal_host.sys, "stdin", io.TextIOWrapper(io.BytesIO(archive))):
                        if should_refuse:
                            with self.assertRaisesRegex(rehearsal_host.HostFailure, "CMS|installed|revision"):
                                rehearsal_host.dispatch(args)
                        else:
                            result = rehearsal_host.dispatch(args)
                            self.assertEqual(result["phase"], "browser-check-required")

                    inspect_cms.assert_called_once()
                    self.assertFalse(lock_state["held"])
                    if should_refuse:
                        write_marker.assert_not_called()
                        prepare.assert_not_called()
                        state = RehearsalState(case_state)
                        self.assertEqual(state.read_journal_for_cleanup(), [])
                        self.assertFalse(state.marker_path.exists())
                    else:
                        write_marker.assert_called_once()
                        prepare.assert_called_once()

    def test_static_main_missing_reuse_operation_refuses_without_fresh_capture(self):
        import types
        import io
        import sys
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-missing-reuse-") as temporary:
            root = Path(temporary)
            release_root = root / "releases"
            static_root = root / "static"
            state_dir = root / "state"
            release_root.mkdir()
            static_root.mkdir()
            state_dir.mkdir()
            old = static_root / "old"
            old.mkdir()
            (old / "index.html").write_text("old", encoding="utf-8")
            pointer = root / "current"
            pointer.symlink_to(old)
            source_sha, operation_id = "a" * 40, "new-build"
            provenance = {"sourceSha": source_sha, "ref": "refs/heads/main"}
            source_root = release_root / f"{source_sha}-{operation_id}"
            source_root.mkdir()
            (source_root / ".ikpk-rehearsal-ci.json").write_text(json.dumps(provenance), encoding="utf-8")
            config = {"profile": "staging194", "staticMainReleasePolicy": "ci-only-approved",
                "releaseRoot": str(release_root), "staticReleaseRoot": str(static_root),
                "siteRefreshState": str(root / "refresh" / "state.json"),
                "publicationLock": str(root / ".publication.lock"),
                "sitePublicationMarker": "/var/lib/ikpk-rehearsal/site-publication/host-publication.json",
                "currentStatic": str(pointer), "stateDir": str(state_dir), "cmsUser": "cms",
                "currentCms": str(root / "current-cms"), "cmsDatabase": str(root / "live.sqlite"),
                "mediaRoots": [{"prefix": "/uploads/", "path": str(root / "uploads")}],
                "siteBaseUrl": "https://194.226.99.10"}
            Path(config["publicationLock"]).write_bytes(b"")
            Path(config["publicationLock"]).chmod(0o600)
            archive = b"candidate source archive"
            args = type("Args", (), {"profile": "staging194", "action": "static-main",
                "operation_id": operation_id, "source_sha": source_sha,
                "provenance_b64": __import__("base64").b64encode(json.dumps(provenance).encode()).decode(),
                "archive_sha256": hashlib.sha256(archive).hexdigest(), "browser_digest": None,
                "reuse_capture_operation_id": "missing-capture"})()
            captured = root / "new-capture"
            def make_capture(_config, capture_operation_id, capture_source_sha, _candidate, _database, **_kwargs):
                captured.mkdir()
                (captured / "manifest.json").write_text(json.dumps({
                    "operationId": capture_operation_id, "sourceSha": capture_source_sha}), encoding="utf-8")
                return captured
            built = root / "built"
            built.mkdir()
            def store_static(_config, source_sha, build_operation_id, _built, digest):
                release = static_root / f"{source_sha}-{build_operation_id}"
                release.mkdir()
                (release / "release.json").write_text(json.dumps({"commit": source_sha,
                    "operationId": build_operation_id, "snapshotId": "snap:fresh-capture"}), encoding="utf-8")
                return release
            def make_database_snapshot(_config, operation_root):
                snapshot = operation_root / "new.sqlite"
                snapshot.write_bytes(b"fresh database image")
                return snapshot
            with patch.object(rehearsal_host.os, "geteuid", return_value=0), \
                 patch.object(rehearsal_host, "_root_config", return_value=config), \
                 patch.multiple(rehearsal_host,
                    _destination_publication_lock=lambda *args, **kwargs: nullcontext(),
                    _assert_site_refresh_idle=lambda *args, **kwargs: None,
                 ), \
                 patch.object(rehearsal_host, "_read_site_publication_marker", return_value=None), \
                 patch.object(rehearsal_host, "_write_site_publication_marker"), \
                 patch.object(rehearsal_host, "_validate_static_main_admission"), \
                 patch.object(rehearsal_host, "_extract_source_archive", return_value=source_root), \
                 patch.object(rehearsal_host, "_static_main_cms_fingerprint", return_value={"cms": "same"}), \
                 patch.object(rehearsal_host, "_static_main_protected_paths", return_value=[old]), \
                 patch.object(rehearsal_host.pwd, "getpwnam", return_value=types.SimpleNamespace(
                     pw_uid=__import__("os").getuid(), pw_gid=__import__("os").getgid())), \
                 patch.object(rehearsal_host, "_readonly_database_snapshot", side_effect=make_database_snapshot) as snapshot, \
                 patch.object(rehearsal_host, "_create_capture_bundle", side_effect=make_capture) as create_capture, \
                 patch.object(rehearsal_host, "_prepare_static_web_dependencies"), \
                 patch.object(rehearsal_host, "_build_static", return_value=(built, "b" * 64)), \
                 patch.object(rehearsal_host, "_store_static", side_effect=store_static), \
                 patch.object(rehearsal_host.sys, "stdin", io.TextIOWrapper(io.BytesIO(archive))):
                failure = None
                result = None
                try:
                    result = rehearsal_host.dispatch(args)
                except rehearsal_host.HostFailure as error:
                    failure = str(error)
            self.assertIsNotNone(failure,
                f"missing selected capture silently fell back to fresh work: result={result}, "
                f"sqlite_snapshot_calls={snapshot.call_count}, capture_calls={create_capture.call_count}")
            self.assertRegex(failure, "capture|reuse|operation")
            snapshot.assert_not_called()
            create_capture.assert_not_called()

    def test_static_main_reuses_prior_day_snapshot_without_creating_capture_and_protects_inputs(self):
        import os
        import types
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-reuse-positive-") as temporary:
            root = Path(temporary)
            release_root, static_root, state_dir = root / "releases", root / "static", root / "state"
            release_root.mkdir(); static_root.mkdir(); state_dir.mkdir()
            old_static = static_root / "old"
            old_static.mkdir()
            (old_static / "index.html").write_text("old", encoding="utf-8")
            pointer = root / "current-static"
            pointer.symlink_to(old_static)
            source_sha, new_op, old_sha, capture_op = "a" * 40, "new-main-op", "b" * 40, "old-capture-op"
            source_root = release_root / f"{source_sha}-{new_op}"
            source_root.mkdir()
            (source_root / "web").mkdir()
            provenance = {"sourceSha": source_sha, "ref": "refs/heads/main"}
            (source_root / ".ikpk-rehearsal-ci.json").write_text(json.dumps(provenance), encoding="utf-8")
            old_source = release_root / f"{old_sha}-{capture_op}"
            old_source.mkdir()
            old_capture = old_source / ".staging193-rehearsal" / capture_op / "capture"
            old_capture.mkdir(parents=True)
            (old_capture / "manifest.json").write_text("sealed capture manifest", encoding="utf-8")
            old_snapshot = old_source / "web/.snapshot"
            (old_snapshot / "media").mkdir(parents=True)
            snapshot_bytes = json.dumps({"snapshotId": "snap:previous-day", "referenceDate": "2026-10-23"}).encode()
            (old_snapshot / "snapshot.json").write_bytes(snapshot_bytes)
            (old_snapshot / "media/sha256-media").write_bytes(b"original media bytes")
            snapshot_id = "snap:previous-day"
            bundle_digest = "c" * 64
            reference = {"operationId": capture_op, "sourceSha": old_sha, "bundleDigest": bundle_digest}
            reusable = {"capture": old_capture, "sourceRoot": old_source, "snapshotRoot": old_snapshot,
                "snapshotId": snapshot_id, "referenceDate": "2026-10-23", "reusedCapture": reference,
                "mappingDigest": "d" * 64,
                "snapshotInputsSha256": rehearsal_host._static_main_snapshot_inputs_sha256(old_snapshot)}
            config = {"profile": "staging194", "staticMainReleasePolicy": "ci-only-approved",
                "releaseRoot": str(release_root), "staticReleaseRoot": str(static_root),
                "currentStatic": str(pointer), "stateDir": str(state_dir), "cmsUser": "cms",
                "cmsDatabase": str(root / "live.sqlite"),
                "mediaRoots": [{"prefix": "/uploads/", "path": str(root / "uploads")}]}
            Path(config["cmsDatabase"]).write_bytes(b"live database")
            Path(config["mediaRoots"][0]["path"]).mkdir()
            built = root / "built"
            built.mkdir()
            release = static_root / f"{source_sha}-{new_op}"

            def store_static(_config, commit, operation, _built, digest):
                release.mkdir()
                (release / "release.json").write_text(json.dumps({"commit": commit, "operationId": operation,
                    "snapshotId": snapshot_id, "staticTreeSha256": digest, "reusedCapture": reference}),
                    encoding="utf-8")
                return release

            state = RehearsalState(state_dir)
            verifier_output = json.dumps({"snapshotId": snapshot_id, "referenceDate": "2026-10-23",
                "bundleDigest": bundle_digest})
            with patch.object(rehearsal_host, "_validate_static_main_admission"), \
                 patch.object(rehearsal_host, "_static_main_cms_fingerprint", return_value={"cms": "same"}), \
                 patch.object(rehearsal_host, "_static_main_protected_paths", return_value=[]), \
                 patch.object(rehearsal_host, "_verify_reusable_static_capture", return_value=reusable), \
                 patch.object(rehearsal_host.pwd, "getpwnam", return_value=types.SimpleNamespace(
                     pw_uid=os.getuid(), pw_gid=os.getgid())), \
                 patch.object(rehearsal_host, "_readonly_database_snapshot") as sqlite_snapshot, \
                 patch.object(rehearsal_host, "_create_capture_bundle") as create_capture, \
                 patch.object(rehearsal_host, "_prepare_static_web_dependencies") as prepare_web, \
                 patch.object(rehearsal_host, "_run_as_cms", return_value=verifier_output) as run_as_cms, \
                 patch.object(rehearsal_host, "_build_static", return_value=(built, "e" * 64)) as build_static, \
                 patch.object(rehearsal_host, "_store_static", side_effect=store_static):
                result = rehearsal_host._static_main_prepare(config, state, new_op, source_sha, provenance,
                    reuse_capture_operation_id=capture_op)

            self.assertEqual(result["snapshotId"], snapshot_id)
            self.assertEqual(result["phase"], "browser-check-required")
            self.assertEqual((source_root / "web/.snapshot/snapshot.json").read_bytes(), snapshot_bytes)
            self.assertEqual((old_snapshot / "snapshot.json").read_bytes(), snapshot_bytes)
            sqlite_snapshot.assert_not_called()
            create_capture.assert_not_called()
            self.assertTrue(build_static.call_args.kwargs["reuse_snapshot"])
            self.assertEqual(build_static.call_args.kwargs["operation_id"], new_op)
            self.assertEqual(build_static.call_args.kwargs["reused_capture"], reference)
            prepared = rehearsal_host._static_main_prepared(rehearsal_host._static_main_rows(state, new_op))
            self.assertEqual(prepared["reusedCapture"], reference)
            self.assertEqual(prepared["referenceDate"], "2026-10-23")
            protected = {path.resolve() for path in prepare_web.call_args.args[2]}
            materialized = source_root / "web/.snapshot"
            self.assertIn(old_capture.resolve(), protected)
            self.assertIn(old_snapshot.resolve(), protected)
            self.assertIn((materialized / "snapshot.json").resolve(), protected)
            self.assertIn((materialized / "media").resolve(), protected)
            self.assertNotIn(materialized.resolve(), protected)
            self.assertEqual(run_as_cms.call_args.kwargs["read_only_path"], build_static.call_args.kwargs["read_only_paths"])

    def test_static_main_preparation_is_static_only_and_does_not_move_current(self):
        import types
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-prepare-") as temporary:
            root = Path(temporary)
            release_root = root / "releases"
            static_root = root / "static"
            release_root.mkdir()
            static_root.mkdir()
            old = static_root / "old"
            old.mkdir()
            (old / "index.html").write_text("old", encoding="utf-8")
            pointer = root / "current"
            pointer.symlink_to(old)
            candidate = release_root / f"{'a' * 40}-main-op"
            candidate.mkdir()
            provenance = {"repository": "pgorbachev/ikpk", "ref": "refs/heads/main",
                "sourceSha": "a" * 40, "workflow": "Tests", "workflowName": "Tests",
                "event": "push", "headBranch": "main", "runId": 39670066783, "attempt": 2,
                "status": "completed", "conclusion": "success",
                "requiredJobs": sorted(rehearsal_host.STATIC_MAIN_REQUIRED_JOBS),
                "runUrl": "https://github.com/pgorbachev/ikpk/actions/runs/39670066783",
                "additionalWorkflows": [{"workflow": workflow, "headSha": "a" * 40,
                    "event": "push", "headBranch": "main", "runId": index + 100,
                    "attempt": 1, "status": "completed", "conclusion": "success",
                    "requiredJobs": ["required job"],
                    "runUrl": f"https://github.com/pgorbachev/ikpk/actions/runs/{index + 100}"}
                    for index, workflow in enumerate(rehearsal_host.STATIC_MAIN_ADDITIONAL_WORKFLOWS)]}
            (candidate / ".ikpk-rehearsal-ci.json").write_text(json.dumps(provenance), encoding="utf-8")
            state_dir = root / "state"
            state_dir.mkdir()
            live_db = root / "live.sqlite"
            live_db.write_bytes(b"live")
            media_root = root / "uploads"
            media_root.mkdir()
            config = {"profile": "staging194", "staticMainReleasePolicy": "ci-only-approved",
                "releaseRoot": str(release_root), "staticReleaseRoot": str(static_root),
                "currentStatic": str(pointer), "stateDir": str(state_dir), "cmsUser": "cms",
                "cmsDatabase": str(live_db), "mediaRoots": [{"prefix": "/uploads/", "path": str(media_root)}]}
            capture = candidate / ".staging193-rehearsal/main-op/capture"
            def make_snapshot(_config, operation_root):
                snapshot = operation_root / "db.sqlite"
                snapshot.write_bytes(b"snapshot")
                return snapshot
            def make_capture(_config, operation_id, source_sha, source_root, _database, **_kwargs):
                capture.mkdir(parents=True)
                (capture / "manifest.json").write_text(json.dumps({"sourceSha": source_sha,
                    "operationId": operation_id}), encoding="utf-8")
                return capture
            built = root / "built"
            built.mkdir()
            release = static_root / f"{'a' * 40}-main-op"
            release.mkdir()
            (release / "index.html").write_text("new", encoding="utf-8")
            (release / "release.json").write_text(json.dumps({"commit": "a" * 40,
                "operationId": "main-op", "snapshotId": "snap:test"}), encoding="utf-8")
            state = RehearsalState(state_dir)
            with patch.object(rehearsal_host, "_static_main_cms_fingerprint", return_value={"cms": "same"}), \
                 patch.object(rehearsal_host, "_static_main_protected_paths", return_value=[root]) as protected_paths, \
                 patch.object(rehearsal_host.pwd, "getpwnam", return_value=types.SimpleNamespace(
                     pw_uid=__import__("os").getuid(), pw_gid=__import__("os").getgid())), \
                 patch.object(rehearsal_host, "_readonly_database_snapshot", side_effect=make_snapshot), \
                 patch.object(rehearsal_host, "_create_capture_bundle", side_effect=make_capture) as create_capture, \
                 patch.object(rehearsal_host, "_prepare_static_web_dependencies") as prepare_web, \
                 patch.object(rehearsal_host, "_build_static", return_value=(built, "b" * 64)) as build_static, \
                 patch.object(rehearsal_host, "_store_static", return_value=release), \
                 patch.object(rehearsal_host, "_switch_pointer") as switch, \
                 patch.object(rehearsal_host, "_stop_writers") as stop_writers, \
                 patch.object(rehearsal_host, "_activate_cms") as activate:
                result = rehearsal_host._static_main_prepare(config, state, "main-op", "a" * 40, provenance)
            self.assertEqual(result["phase"], "browser-check-required")
            self.assertEqual(pointer.resolve(strict=True), old.resolve(strict=True))
            with self.assertRaisesRegex(Exception, "unfinished operation"):
                state.assert_new_operation_allowed("other-op", "b" * 40)
            self.assertFalse(state.marker_path.exists())
            state._append({"version": 1, "record": "static-main-recovered", "operationKind": "static-main",
                           "operationId": "main-op", "sourceSha": "a" * 40})
            state.assert_new_operation_allowed("other-op", "b" * 40)
            switch.assert_not_called()
            stop_writers.assert_not_called()
            activate.assert_not_called()
            create_capture.assert_called_once()
            self.assertEqual(create_capture.call_args.kwargs["read_only_paths"], [root])
            prepare_web.assert_called_once_with(config, candidate.resolve(), [root])
            build_static.assert_called_once_with(
                config, candidate.resolve(), capture, read_only_paths=[root],
                chat_loader_src="https://cdn-ru.bitrix24.ru/b35315886/crm/site_button/loader_2_siutnh.js",
                operation_id="main-op", reused_capture=None, reuse_snapshot=False)

    def test_static_main_cms_fingerprint_does_not_follow_current_static_media_symlink(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-fingerprint-") as temporary:
            root = Path(temporary)
            cms = root / "cms"
            cms.mkdir()
            (cms / "entry.js").write_text("unchanged")
            current_cms = root / "current-cms"
            current_cms.symlink_to(cms)
            static = root / "static"
            old, new = static / "old", static / "new"
            for release, content in ((old, "old media"), (new, "new media")):
                (release / "media").mkdir(parents=True)
                (release / "media/asset.bin").write_text(content)
            current_static = root / "current-static"
            current_static.symlink_to(old)
            uploads = root / "uploads"
            uploads.mkdir()
            (uploads / "asset.bin").write_text("CMS upload")
            database = root / "cms.sqlite"
            database.write_bytes(b"database")
            config = {"currentCms": str(current_cms), "currentStatic": str(current_static),
                "cmsDatabase": str(database), "cmsUnit": "cms.service",
                "mediaRoots": [{"prefix": "/uploads/", "path": str(uploads)},
                               {"prefix": "/media/", "path": str(current_static / "media")}]
            }
            completed = subprocess.CompletedProcess(["systemctl"], 0, "Environment=stable\n", "")
            with patch.object(rehearsal_host, "_service_pid", return_value=123), \
                 patch.object(rehearsal_host, "_database_process_proof", return_value={"pid": 123}), \
                 patch.object(rehearsal_host, "_cms_payload_sha256", return_value="payload"), \
                 patch.object(rehearsal_host, "run", return_value=completed):
                before = rehearsal_host._static_main_cms_fingerprint(config)
                rehearsal_host._switch_pointer(current_static, new, static)
                after = rehearsal_host._static_main_cms_fingerprint(config)
            self.assertEqual(before, after)

    def test_static_main_protected_paths_cover_live_cms_inputs(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-readonly-") as temporary:
            root = Path(temporary)
            cms, data, uploads = root / "cms", root / "data", root / "uploads"
            cms.mkdir(); data.mkdir(); uploads.mkdir()
            (data / "cms.sqlite").write_bytes(b"db")
            env_file = root / "cms.env"
            unit_file = root / "cms.service"
            dropin = root / "cms.conf"
            for path in (env_file, unit_file, dropin):
                path.write_text("protected")
            current_cms = root / "current-cms"
            current_cms.symlink_to(cms)
            config = {"currentCms": str(current_cms), "cmsDatabase": str(data / "cms.sqlite"),
                      "mediaRoots": [{"prefix": "/uploads/", "path": str(uploads)}], "cmsUnit": "cms.service"}
            output = (f"EnvironmentFiles=-{env_file} (ignore_errors=no)\n"
                      f"FragmentPath={unit_file}\nDropInPaths={dropin}\n")
            with patch.object(rehearsal_host, "run", return_value=subprocess.CompletedProcess(
                    ["systemctl"], 0, output, "")):
                protected = set(rehearsal_host._static_main_protected_paths(config))
            self.assertTrue({path.resolve() for path in (cms, data, uploads, env_file, unit_file, dropin)}
                            .issubset(protected))

    def test_static_main_rollback_refuses_to_clobber_a_newer_static_pointer(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-cas-") as temporary:
            root = Path(temporary)
            releases = root / "releases"
            releases.mkdir()
            old, candidate, newer = (releases / name for name in ("old", "candidate", "newer"))
            for directory in (old, candidate, newer):
                directory.mkdir()
                (directory / "index.html").write_text(directory.name, encoding="utf-8")
            pointer = root / "current"
            pointer.symlink_to(newer)
            start = {"operationId": "main-op", "sourceSha": "a" * 40,
                     "oldStaticPath": str(old), "oldStaticTreeSha256": rehearsal_host._tree_sha256(old)}
            state_dir = root / "state"
            state_dir.mkdir()
            state = RehearsalState(state_dir)
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "no longer points to this candidate"):
                rehearsal_host._static_main_rollback(
                    {"currentStatic": str(pointer), "staticReleaseRoot": str(releases)}, state, start, candidate)
            self.assertEqual(pointer.resolve(strict=True), newer.resolve(strict=True))

    def test_static_main_explicit_committed_rollback_records_operator_and_reason_and_is_idempotent(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-committed-rollback-") as temporary:
            config, state, pointer, old, _candidate, _foreign = self._committed_static_main_fixture(Path(temporary))
            current_cms = Path(config["currentCms"])
            cms_target = current_cms.resolve(strict=True)
            cms_digest = rehearsal_host._tree_sha256(cms_target)
            result = rehearsal_host._static_main_recover(
                config, state, "main-op", rollback_committed=True,
                operator_name="release-operator", reason="Post-activation route smoke failed")
            self.assertEqual(result["phase"], "rolled-back")
            self.assertEqual(pointer.resolve(strict=True), old.resolve(strict=True))
            self.assertEqual(current_cms.resolve(strict=True), cms_target)
            self.assertEqual(rehearsal_host._tree_sha256(cms_target), cms_digest)
            records = state._operation_rows("main-op")
            intent = next(row for row in records if row.get("record") == "static-main-rollback-intent")
            completed = next(row for row in records if row.get("record") == "static-main-rollback-completed")
            self.assertEqual(intent["operator"], "release-operator")
            self.assertEqual(intent["reason"], "Post-activation route smoke failed")
            self.assertEqual(completed["candidateStaticTreeSha256"], completed["committedStaticTreeSha256"])
            count = len(records)
            repeated = rehearsal_host._static_main_recover(
                config, state, "main-op", rollback_committed=True,
                operator_name="release-operator", reason="Post-activation route smoke failed")
            self.assertEqual(repeated["phase"], "rolled-back")
            self.assertEqual(len(state._operation_rows("main-op")), count)
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "already completed with different"):
                rehearsal_host._static_main_recover(
                    config, state, "main-op", rollback_committed=True,
                    operator_name="release-operator", reason="Different rollback reason")

    def test_static_main_commit_retry_is_refused_after_committed_rollback(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-commit-after-rollback-") as temporary:
            config, state, pointer, old, candidate, _foreign = self._committed_static_main_fixture(Path(temporary))
            rehearsal_host._static_main_recover(
                config, state, "main-op", rollback_committed=True,
                operator_name="release-operator", reason="Post-activation route smoke failed")
            digest = rehearsal_host._tree_sha256(candidate)
            with patch.object(rehearsal_host, "_validate_static_main_admission"):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "cannot be committed after rollback"):
                    rehearsal_host._static_main_commit(config, state, "main-op", "a" * 40, {}, digest)
            self.assertEqual(pointer.resolve(strict=True), old.resolve(strict=True))

    def test_static_main_committed_rollback_refuses_foreign_pointer_and_changed_old_tree(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-rollback-foreign-") as temporary:
            config, state, pointer, _old, _candidate, foreign = self._committed_static_main_fixture(
                Path(temporary), current_name="foreign")
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "no longer points to this candidate"):
                rehearsal_host._static_main_recover(
                    config, state, "main-op", rollback_committed=True,
                    operator_name="release-operator", reason="Post-activation route smoke failed")
            self.assertEqual(pointer.resolve(strict=True), foreign.resolve(strict=True))
            self.assertFalse(any(row.get("record") == "static-main-rollback-intent"
                                 for row in state._operation_rows("main-op")))

        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-rollback-old-tree-") as temporary:
            config, state, pointer, old, _candidate, _foreign = self._committed_static_main_fixture(Path(temporary))
            (old / "index.html").write_text("changed old tree", encoding="utf-8")
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "exact old static tree"):
                rehearsal_host._static_main_recover(
                    config, state, "main-op", rollback_committed=True,
                    operator_name="release-operator", reason="Post-activation route smoke failed")
            self.assertNotEqual(pointer.resolve(strict=True), old.resolve(strict=True))
            self.assertFalse(any(row.get("record") == "static-main-rollback-intent"
                                 for row in state._operation_rows("main-op")))

    def test_static_main_committed_rollback_finishes_journal_after_switch_crash(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-rollback-crash-") as temporary:
            config, state, pointer, old, _candidate, _foreign = self._committed_static_main_fixture(Path(temporary))

            def switch_then_crash(config, _state, start, _candidate, **_kwargs):
                rehearsal_host._switch_pointer(Path(config["currentStatic"]), old,
                                               Path(config["staticReleaseRoot"]))
                raise rehearsal_host.HostFailure("simulated crash after pointer switch")

            with patch.object(rehearsal_host, "_static_main_rollback", side_effect=switch_then_crash):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "simulated crash"):
                    rehearsal_host._static_main_recover(
                        config, state, "main-op", rollback_committed=True,
                        operator_name="release-operator", reason="Post-activation route smoke failed")
            self.assertEqual(pointer.resolve(strict=True), old.resolve(strict=True))
            self.assertFalse(any(row.get("record") == "static-main-rollback-completed"
                                 for row in state._operation_rows("main-op")))
            result = rehearsal_host._static_main_recover(
                config, state, "main-op", rollback_committed=True,
                operator_name="release-operator", reason="Post-activation route smoke failed")
            self.assertEqual(result["phase"], "rolled-back")
            self.assertTrue(any(row.get("record") == "static-main-rollback-completed"
                                for row in state._operation_rows("main-op")))

    def test_static_main_crash_recovery_restores_old_tree_only_after_durable_switch_intent(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-recover-") as temporary:
            root = Path(temporary)
            releases = root / "releases"
            releases.mkdir()
            old, candidate = releases / "old", releases / f"{'a' * 40}-main-op"
            old.mkdir()
            candidate.mkdir()
            (old / "index.html").write_text("old")
            (candidate / "index.html").write_text("candidate")
            pointer = root / "current"
            pointer.symlink_to(candidate)
            state_dir = root / "state"
            state_dir.mkdir()
            state = RehearsalState(state_dir)
            old_sha = rehearsal_host._tree_sha256(old)
            digest = rehearsal_host._tree_sha256(candidate)
            state._append({"version": 1, "record": "static-main-start", "operationKind": "static-main",
                "operationId": "main-op", "sourceSha": "a" * 40, "oldStaticPath": str(old),
                "oldStaticTreeSha256": old_sha})
            state._append({"version": 1, "record": "static-main-switch-intent", "operationKind": "static-main",
                "operationId": "main-op", "sourceSha": "a" * 40, "oldStaticPath": str(old),
                "candidateStaticPath": str(candidate), "staticTreeSha256": digest})
            result = rehearsal_host._static_main_recover(
                {"cmsUser": getpass.getuser(), "currentStatic": str(pointer),
                 "staticReleaseRoot": str(releases)}, state, "main-op")
            self.assertEqual(result["phase"], "recovered")
            self.assertEqual(pointer.resolve(strict=True), old.resolve(strict=True))
            self.assertTrue(any(row.get("record") == "static-main-recovered"
                                for row in state._operation_rows("main-op")))


    def test_readonly_sqlite_snapshot_includes_wal_without_changing_live_bytes(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-sqlite-") as temporary:
            root = Path(temporary)
            database = root / "live.sqlite"
            connection = sqlite3.connect(database)
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute("CREATE TABLE content (body TEXT NOT NULL)")
            connection.execute("INSERT INTO content VALUES ('current CMS content')")
            connection.commit()
            wal = Path(str(database) + "-wal")
            before = (database.read_bytes(), wal.read_bytes() if wal.exists() else None)
            operation = root / "operation"
            operation.mkdir()
            snapshot = rehearsal_host._readonly_database_snapshot(
                {"cmsDatabase": str(database)}, operation)
            check = sqlite3.connect(f"file:{snapshot}?mode=ro", uri=True)
            try:
                self.assertEqual(check.execute("SELECT body FROM content").fetchone()[0],
                                 "current CMS content")
            finally:
                check.close()
            after = (database.read_bytes(), wal.read_bytes() if wal.exists() else None)
            self.assertEqual(after, before)
            connection.close()

    def test_static_main_probe_failure_restores_exact_old_static_tree(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-rollback-") as temporary:
            root = Path(temporary)
            releases = root / "releases"
            releases.mkdir()
            old, candidate = releases / "old", releases / f"{'a' * 40}-main-op"
            old.mkdir()
            candidate.mkdir()
            (old / "index.html").write_text("old bytes", encoding="utf-8")
            (candidate / "index.html").write_text("candidate bytes", encoding="utf-8")
            digest = rehearsal_host._tree_sha256(candidate)
            (candidate / "release.json").write_text(json.dumps({"commit": "a" * 40,
                "operationId": "main-op", "snapshotId": "snap:test"}), encoding="utf-8")
            pointer = root / "current"
            pointer.symlink_to(old)
            state_dir = root / "state"
            state_dir.mkdir()
            state = RehearsalState(state_dir)
            config = {"profile": "staging194", "staticMainReleasePolicy": "ci-only-approved",
                "staticReleaseRoot": str(releases), "currentStatic": str(pointer),
                "cmsUser": getpass.getuser(),
                "siteHealthUrl": "https://194.226.99.10/", "siteProbeUrls": []}
            provenance = {"repository": "pgorbachev/ikpk", "ref": "refs/heads/main",
                "sourceSha": "a" * 40, "workflow": "Tests", "workflowName": "Tests",
                "event": "push", "headBranch": "main", "runId": 39670066783, "attempt": 2,
                "status": "completed", "conclusion": "success",
                "requiredJobs": sorted(rehearsal_host.STATIC_MAIN_REQUIRED_JOBS),
                "runUrl": "https://github.com/pgorbachev/ikpk/actions/runs/39670066783",
                "additionalWorkflows": [{"workflow": workflow, "headSha": "a" * 40,
                    "event": "push", "headBranch": "main", "runId": index + 100,
                    "attempt": 1, "status": "completed", "conclusion": "success",
                    "requiredJobs": ["required job"],
                    "runUrl": f"https://github.com/pgorbachev/ikpk/actions/runs/{index + 100}"}
                    for index, workflow in enumerate(rehearsal_host.STATIC_MAIN_ADDITIONAL_WORKFLOWS)]}
            start = {"version": 1, "record": "static-main-start", "operationKind": "static-main",
                "operationId": "main-op", "sourceSha": "a" * 40, "provenance": provenance,
                "oldStaticPath": str(old.resolve()), "oldStaticTreeSha256": rehearsal_host._tree_sha256(old),
                "cmsFingerprint": {"cms": "same"}, "configSha256": rehearsal_host._config_sha256(config)}
            prepared = {"version": 1, "record": "static-main-prepared", "operationKind": "static-main",
                "operationId": "main-op", "sourceSha": "a" * 40, "staticTreeSha256": digest,
                "snapshotId": "snap:test"}
            state._append(start)
            state._append(prepared)
            with patch.object(rehearsal_host, "_static_main_cms_fingerprint", return_value={"cms": "same"}), \
                 patch.object(rehearsal_host, "_wait_health"), \
                 patch.object(rehearsal_host, "_served_release_matches",
                               side_effect=rehearsal_host.HostFailure("served release probe failed")), \
                 patch.object(rehearsal_host, "_activate_cms") as activate, \
                 patch.object(rehearsal_host, "_stop_writers") as stop_writers:
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "old static tree was restored"):
                    rehearsal_host._static_main_commit(config, state, "main-op", "a" * 40,
                                                       provenance, digest)
            self.assertEqual(pointer.resolve(strict=True), old.resolve(strict=True))
            activate.assert_not_called()
            stop_writers.assert_not_called()
            self.assertTrue(any(row.get("record") == "static-main-rolled-back"
                                for row in state._operation_rows("main-op")))

    def test_static_main_commit_treats_retired_pdfs_as_absent_and_probes_other_media(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-media-commit-") as temporary:
            root = Path(temporary)
            source_sha = "a" * 40
            releases = root / "releases"
            releases.mkdir()
            candidate = releases / f"{source_sha}-main-op"
            (candidate / "_astro").mkdir(parents=True)
            (candidate / "index.html").write_text("candidate", encoding="utf-8")
            (candidate / "_astro/app.abcdef123456.js").write_text("asset", encoding="utf-8")
            old = releases / "old"
            old.mkdir()
            (old / "index.html").write_text("old", encoding="utf-8")

            retired_url = "/media/offer-2024.pdf"
            retired_alias = "/uploads/offer-2024.pdf"
            active_url = "/media/offer-2026.pdf"
            old_pdf = b"%PDF-1.7\nold signed offer\n%%EOF\n"
            new_pdf = b"%PDF-1.7\ncurrent signed offer\n%%EOF\n"
            for directory, route, payload, aliases in (
                (old, retired_url, old_pdf, [retired_alias]),
                (candidate, active_url, new_pdf, []),
            ):
                pdf_path = directory / route.lstrip("/")
                pdf_path.parent.mkdir(parents=True, exist_ok=True)
                pdf_path.write_bytes(payload)
                manifest = {"version": 1, "active": [{"url": route,
                    "sha256": hashlib.sha256(payload).hexdigest(), "aliases": aliases}], "offerUrl": route}
                (directory / ".ikpk-managed-pdfs.json").write_text(json.dumps(manifest), encoding="utf-8")
            old_manifest = json.loads((old / ".ikpk-managed-pdfs.json").read_text(encoding="utf-8"))
            self.assertEqual(old_manifest["active"][0]["url"], retired_url)
            self.assertEqual(old_manifest["active"][0]["aliases"], [retired_alias])

            pointer = root / "current"
            pointer.symlink_to(old)
            candidate_digest = rehearsal_host._tree_sha256(candidate)

            capture = root / "source" / f"{source_sha}-main-op/.staging193-rehearsal/main-op/capture"
            capture.mkdir(parents=True)
            media_url = "/uploads/проба media.jpg"
            ordinary_legacy_url = "/uploads/legacy-policy-scan.jpg"
            unknown_media_url = "/media/not-in-managed-inventory.jpg"
            (capture / "media-manifest.json").write_text(
                json.dumps({"media": [{"url": url} for url in
                    (retired_url, retired_alias, media_url, ordinary_legacy_url, unknown_media_url)]}), encoding="utf-8")

            state_dir = root / "state"
            state_dir.mkdir()
            state = RehearsalState(state_dir)
            pdf_session = rehearsal_host._static_main_managed_pdf_session({
                "profile": "staging194", "staticReleaseRoot": str(releases)})
            pdf_session.write_managed_pdf_state({"version": 1, "committed": {
                "generation": 1, "digest": rehearsal_host._PUBLICATION_REMOTE_MODULE.tree_digest(str(old)),
                "active": old_manifest["active"], "retired": []}, "intent": None})
            provenance = {"repository": "pgorbachev/ikpk", "ref": "refs/heads/main",
                "sourceSha": source_sha, "workflow": "Tests", "workflowName": "Tests",
                "event": "push", "headBranch": "main", "runId": 39670066783, "attempt": 2,
                "status": "completed", "conclusion": "success",
                "requiredJobs": sorted(rehearsal_host.STATIC_MAIN_REQUIRED_JOBS),
                "runUrl": "https://github.com/pgorbachev/ikpk/actions/runs/39670066783",
                "additionalWorkflows": [{"workflow": workflow, "headSha": source_sha,
                    "event": "push", "headBranch": "main", "runId": index + 100,
                    "attempt": 1, "status": "completed", "conclusion": "success",
                    "requiredJobs": ["required job"],
                    "runUrl": f"https://github.com/pgorbachev/ikpk/actions/runs/{index + 100}"}
                    for index, workflow in enumerate(rehearsal_host.STATIC_MAIN_ADDITIONAL_WORKFLOWS)]}
            config = {"profile": "staging194", "staticMainReleasePolicy": "ci-only-approved",
                      "staticReleaseRoot": str(releases), "currentStatic": str(pointer),
                      "cmsUser": getpass.getuser(),
                      "releaseRoot": str(root / "source"), "siteHealthUrl": "https://site.test/health",
                      "siteBaseUrl": "https://site.test", "siteReleaseUrl": "https://site.test/release.json",
                      "siteProbeUrls": ["https://site.test/"]}
            fingerprint = {"cms": "unchanged"}
            state._append({"version": 1, "record": "static-main-start", "operationKind": "static-main",
                           "operationId": "main-op", "sourceSha": source_sha, "provenance": provenance,
                           "oldStaticPath": str(old.resolve()),
                           "oldStaticTreeSha256": rehearsal_host._tree_sha256(old),
                           "configSha256": rehearsal_host._config_sha256(config),
                           "cmsFingerprint": fingerprint})
            state._append({"version": 1, "record": "static-main-prepared", "operationKind": "static-main",
                           "operationId": "main-op", "sourceSha": source_sha,
                           "staticTreeSha256": candidate_digest, "snapshotId": "snap:main"})
            curl_commands = []
            retired_urls = {"https://site.test" + retired_url, "https://site.test" + retired_alias}

            def curl(argv, **_kwargs):
                curl_commands.append(argv)
                if argv[-1] == config["siteReleaseUrl"]:
                    release = {"commit": source_sha, "operationId": "main-op",
                               "staticTreeSha256": candidate_digest, "snapshotId": "snap:main"}
                    return subprocess.CompletedProcess(argv, 0, json.dumps(release), "")
                if argv[-1] in retired_urls:
                    return subprocess.CompletedProcess(argv, 0, "404", "")
                if "--write-out" in argv:
                    return subprocess.CompletedProcess(argv, 0, "200", "")
                return subprocess.CompletedProcess(argv, 0, "", "")

            with patch.object(rehearsal_host, "_static_main_cms_fingerprint", return_value=fingerprint), \
                 patch.object(rehearsal_host, "run", side_effect=curl):
                result = rehearsal_host._static_main_commit(
                    config, state, "main-op", source_sha, provenance, candidate_digest)

            self.assertEqual(result["phase"], "committed")
            self.assertEqual(pointer.resolve(strict=True), candidate.resolve(strict=True))
            self.assertTrue(any(row.get("record") == "static-main-committed"
                                for row in state._operation_rows("main-op")))
            encoded_media_url = "https://site.test/uploads/%D0%BF%D1%80%D0%BE%D0%B1%D0%B0%20media.jpg"
            requested = [argv[-1] for argv in curl_commands]
            self.assertIn(encoded_media_url, requested)
            self.assertIn("https://site.test" + ordinary_legacy_url, requested)
            self.assertIn("https://site.test" + unknown_media_url, requested)
            self.assertIn("https://site.test" + retired_url, requested)
            self.assertIn("https://site.test" + retired_alias, requested)
            records = [row["record"] for row in state._operation_rows("main-op")]
            self.assertNotIn("static-main-rollback-intent", records)

    def test_static_main_explicit_rollback_refuses_replaced_managed_pdf(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-pdf-rollback-incompatible-") as temporary:
            retired_url = "/media/offer-2024.pdf"
            active_url = "/media/offer-2026.pdf"
            config, state, pointer, old, candidate, _foreign = self._committed_static_main_fixture(
                Path(temporary), old_pdf_url=retired_url, candidate_pdf_url=active_url,
                old_html=f'<a href="{retired_url}">Старая оферта</a>')
            managed_state = Path(config["staticReleaseRoot"]).parent / ".managed-pdf-state.json"
            managed_state_before = managed_state.read_bytes()
            with self.assertRaisesRegex(rehearsal_host.HostFailure, retired_url):
                rehearsal_host._static_main_recover(config, state, "main-op", rollback_committed=True,
                    operator_name="release-operator", reason="Retained tree links to retired offer")
            self.assertEqual(managed_state.read_bytes(), managed_state_before)
            self.assertEqual(pointer.resolve(strict=True), candidate.resolve(strict=True))
            self.assertFalse(any(row.get("record") == "static-main-rollback-intent"
                                 for row in state._operation_rows("main-op")))
            self.assertTrue(old.is_dir())

    def test_static_main_automatic_rollback_refuses_to_restore_retired_managed_pdf(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-pdf-auto-rollback-") as temporary:
            retired_url = "/media/offer-2024.pdf"
            active_url = "/media/offer-2026.pdf"
            config, state, pointer, old, candidate, _foreign = self._committed_static_main_fixture(
                Path(temporary), old_pdf_url=retired_url, candidate_pdf_url=active_url,
                old_html=f'<a href="{retired_url}">Старая оферта</a>')
            start = rehearsal_host._static_main_start(state._operation_rows("main-op"))
            with self.assertRaisesRegex(rehearsal_host.HostFailure, retired_url):
                rehearsal_host._static_main_rollback(config, state, start, candidate, automatic=True)
            self.assertEqual(pointer.resolve(strict=True), candidate.resolve(strict=True))
            self.assertTrue(old.is_dir())

    def test_static_main_recovery_preserves_activated_release_when_retirement_makes_old_incompatible(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-pdf-recovery-") as temporary:
            retired_url = "/media/offer-2024.pdf"
            active_url = "/media/offer-2026.pdf"
            config, committed_state, pointer, old, candidate, _foreign = self._committed_static_main_fixture(
                Path(temporary), old_pdf_url=retired_url, candidate_pdf_url=active_url,
                old_html=f'<a href="{retired_url}">Старая оферта</a>')
            config.update({"siteHealthUrl": "https://site.test/health", "siteReleaseUrl": "https://site.test/release.json"})
            recovery_dir = Path(temporary) / "interrupted-state"
            recovery_dir.mkdir()
            state = RehearsalState(recovery_dir)
            rows = committed_state._operation_rows("main-op")
            for record in ("static-main-start", "static-main-prepared", "static-main-switch-intent",
                           "static-main-switched"):
                state._append(next(row for row in rows if row.get("record") == record))
            with patch.object(rehearsal_host, "_wait_health", side_effect=rehearsal_host.HostFailure("site unhealthy")), \
                 patch.object(rehearsal_host, "_served_release_matches"):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "site unhealthy"):
                    rehearsal_host._static_main_recover(config, state, "main-op")
            self.assertEqual(pointer.resolve(strict=True), candidate.resolve(strict=True))
            self.assertTrue(old.is_dir())
            self.assertFalse(any(row.get("record") == "static-main-recovered"
                                 for row in state._operation_rows("main-op")))

    def test_static_main_recovery_keeps_incompatible_candidate_only_after_healthy_proof(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-pdf-healthy-recovery-") as temporary:
            root = Path(temporary)
            config, committed_state, pointer, old, candidate, _foreign = self._committed_static_main_fixture(
                root, old_pdf_url="/media/offer-old.pdf", candidate_pdf_url="/media/offer-new.pdf",
                old_html='<a href="/media/offer-old.pdf">offer</a>')
            config.update({"siteHealthUrl": "https://site.test/health", "siteReleaseUrl": "https://site.test/release.json"})
            (root / "recovery-state").mkdir()
            state = RehearsalState(root / "recovery-state")
            for row in committed_state._operation_rows("main-op"):
                if row.get("record") == "static-main-committed":
                    continue
                if row.get("record") == "static-main-start":
                    row["oldStaticTreeSha256"] = rehearsal_host._tree_sha256(old)
                state._append(row)
            with patch.object(rehearsal_host, "_wait_health", side_effect=rehearsal_host.HostFailure("unhealthy")), \
                 patch.object(rehearsal_host, "_served_release_matches"):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "unhealthy"):
                    rehearsal_host._static_main_recover(config, state, "main-op")
            self.assertEqual(pointer.resolve(strict=True), candidate.resolve(strict=True))
            self.assertFalse(any(row.get("record") == "static-main-recovered"
                                 for row in state._operation_rows("main-op")))

            with patch.object(rehearsal_host, "_wait_health"), \
                 patch.object(rehearsal_host, "_served_release_matches", return_value={"commit": "a" * 40}):
                result = rehearsal_host._static_main_recover(config, state, "main-op")
            self.assertEqual(result["phase"], "recovered")
            self.assertEqual(pointer.resolve(strict=True), candidate.resolve(strict=True))
            self.assertTrue(any(row.get("record") == "static-main-recovered"
                                for row in state._operation_rows("main-op")))

    def test_static_main_recovery_rebinds_pdf_state_after_rollback_switch_crash(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-pdf-rebind-recovery-") as temporary:
            root = Path(temporary)
            route = "/media/offer.pdf"
            config, committed_state, pointer, old, candidate, _foreign = self._committed_static_main_fixture(
                root, old_pdf_url=route, candidate_pdf_url=route)
            (root / "recovery-state").mkdir()
            state = RehearsalState(root / "recovery-state")
            for row in committed_state._operation_rows("main-op"):
                if row.get("record") == "static-main-committed":
                    continue
                if row.get("record") == "static-main-start":
                    row["oldStaticTreeSha256"] = rehearsal_host._tree_sha256(old)
                state._append(row)
            finish = rehearsal_host._finish_static_main_managed_pdf_commit
            calls = 0

            def finish_candidate_then_crash(cfg, target, digest):
                nonlocal calls
                calls += 1
                if calls == 1:
                    return finish(cfg, target, digest)
                if calls == 2:
                    raise rehearsal_host.HostFailure("crash before managed PDF rebinding")
                return finish(cfg, target, digest)

            with patch.object(rehearsal_host, "_finish_static_main_managed_pdf_commit",
                              side_effect=finish_candidate_then_crash):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "crash before"):
                    rehearsal_host._static_main_recover(config, state, "main-op")
            self.assertEqual(pointer.resolve(strict=True), old.resolve(strict=True))
            with patch.object(rehearsal_host, "_finish_static_main_managed_pdf_commit", wraps=finish) as rebind:
                result = rehearsal_host._static_main_recover(config, state, "main-op")
            self.assertEqual(result["phase"], "recovered")
            self.assertTrue(any(call.args[1] == old for call in rebind.call_args_list),
                            "terminal recovery must attest and bind the actual restored release")

    def test_static_main_recovery_refuses_mutated_active_tree_before_pdf_binding(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-mutated-active-") as temporary:
            root = Path(temporary)
            config, committed_state, pointer, _old, candidate, _foreign = self._committed_static_main_fixture(root)
            (root / "recovery-state").mkdir()
            state = RehearsalState(root / "recovery-state")
            for row in committed_state._operation_rows("main-op"):
                if row.get("record") == "static-main-committed":
                    continue
                state._append(row)
            (candidate / "index.html").write_text("mutated", encoding="utf-8")
            with patch.object(rehearsal_host, "_finish_static_main_managed_pdf_commit") as finish:
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "exact switch-intent tree"):
                    rehearsal_host._static_main_recover(config, state, "main-op")
            finish.assert_not_called()
            self.assertEqual(pointer.resolve(strict=True), candidate.resolve(strict=True))

    def test_static_main_recovery_does_not_restore_unmanifested_old_release_after_managed_activation(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-pdf-unmanifested-old-") as temporary:
            root = Path(temporary)
            releases = root / "releases"
            releases.mkdir()
            old = releases / "old"
            candidate = releases / ("a" * 40 + "-main-op")
            old.mkdir()
            candidate.mkdir()
            (old / "index.html").write_text("legacy", encoding="utf-8")
            (candidate / "index.html").write_text("managed", encoding="utf-8")
            route = "/media/offer.pdf"
            pdf_bytes = b"%PDF-1.7\\nmanaged offer\\n%%EOF\\n"
            pdf_path = candidate / route.lstrip("/")
            pdf_path.parent.mkdir()
            pdf_path.write_bytes(pdf_bytes)
            (candidate / ".ikpk-managed-pdfs.json").write_text(json.dumps({
                "version": 1,
                "active": [{"url": route, "sha256": hashlib.sha256(pdf_bytes).hexdigest(), "aliases": []}],
                "offerUrl": route,
            }), encoding="utf-8")
            pointer = root / "current"
            pointer.symlink_to(candidate)
            state_dir = root / "state"
            state_dir.mkdir()
            state = RehearsalState(state_dir)
            config = {"profile": "staging194", "staticReleaseRoot": str(releases),
                      "currentStatic": str(pointer), "siteHealthUrl": "https://site.test/health",
                      "siteReleaseUrl": "https://site.test/release.json", "cmsUser": getpass.getuser()}
            session = rehearsal_host._static_main_managed_pdf_session(config)
            session.write_managed_pdf_state({"version": 1, "committed": {
                "generation": 0, "digest": None, "active": [], "retired": []}, "intent": None})
            old_digest = rehearsal_host._tree_sha256(old)
            candidate_digest = rehearsal_host._tree_sha256(candidate)
            state._append({"version": 1, "record": "static-main-start", "operationKind": "static-main",
                "operationId": "main-op", "sourceSha": "a" * 40, "oldStaticPath": str(old),
                "oldStaticTreeSha256": old_digest})
            state._append({"version": 1, "record": "static-main-prepared", "operationKind": "static-main",
                "operationId": "main-op", "sourceSha": "a" * 40, "staticTreeSha256": candidate_digest})
            state._append({"version": 1, "record": "static-main-switch-intent", "operationKind": "static-main",
                "operationId": "main-op", "sourceSha": "a" * 40, "oldStaticPath": str(old),
                "candidateStaticPath": str(candidate), "staticTreeSha256": candidate_digest})
            with patch.object(rehearsal_host, "_wait_health"), \
                 patch.object(rehearsal_host, "_served_release_matches", return_value={"commit": "a" * 40}):
                result = rehearsal_host._static_main_recover(config, state, "main-op")
            self.assertEqual(result["phase"], "recovered")
            self.assertEqual(pointer.resolve(strict=True), candidate.resolve(strict=True))
            self.assertTrue(any(row.get("record") == "static-main-recovered"
                                for row in state._operation_rows("main-op")))

    def test_retained_host_release_identity_allows_only_full_sha_prefixed_long_ids(self):
        remote_spec = importlib.util.spec_from_file_location(
            "publication_remote_identity_test", ROOT / "scripts/lib/publication-remote.py")
        module = importlib.util.module_from_spec(remote_spec)
        remote_spec.loader.exec_module(module)
        long_operation_id = "a" * 128
        release_id = "b" * 40 + "-" + long_operation_id
        self.assertEqual(module.valid_id(release_id), release_id)
        for invalid in ("a" * 129, "b" * 40 + "-" + "a" * 129,
                        "b" * 40 + "-../escape", "b" * 40 + "-" + "a" * 127 + "/x"):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(
                    module.Refusal, "release ID"):
                module.valid_id(invalid)

    def test_null_signed_offer_manifest_requires_staging194_receiver_authority(self):
        remote_spec = importlib.util.spec_from_file_location(
            "publication_remote_null_offer_test", ROOT / "scripts/lib/publication-remote.py")
        module = importlib.util.module_from_spec(remote_spec)
        remote_spec.loader.exec_module(module)
        with tempfile.TemporaryDirectory(prefix="ikpk-managed-pdf-null-offer-") as temporary:
            release = Path(temporary)
            route = "/media/unsigned.pdf"
            payload = b"%PDF-1.7\\nunsigned\\n%%EOF\\n"
            (release / "media").mkdir()
            (release / route.lstrip("/")).write_bytes(payload)
            (release / ".ikpk-managed-pdfs.json").write_text(json.dumps({
                "version": 1,
                "active": [{"url": route, "sha256": hashlib.sha256(payload).hexdigest(), "aliases": []}],
                "offerUrl": None,
            }), encoding="utf-8")
            with self.assertRaisesRegex(module.Refusal, "signed offer URL"):
                module.managed_pdf_manifest(str(release))
            manifest = module.managed_pdf_manifest(str(release), allow_payment_disabled_offer=True)
            self.assertIsNone(manifest["offerUrl"])

        with tempfile.TemporaryDirectory(prefix="ikpk-managed-pdf-receiver-") as temporary:
            root = Path(temporary)
            releases = root / "releases"
            releases.mkdir()
            config = {"profile": "staging194", "staticReleaseRoot": str(releases),
                      "siteBaseUrl": "https://194.226.99.10", "staticMainReleasePolicy": "ci-only-approved"}
            self.assertTrue(rehearsal_host._static_main_managed_pdf_session(config).allow_payment_disabled_offer)
            config["siteBaseUrl"] = "https://ikpk.su"
            self.assertFalse(rehearsal_host._static_main_managed_pdf_session(config).allow_payment_disabled_offer)

    def test_static_main_explicit_rollback_allows_same_active_managed_pdf(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-pdf-rollback-compatible-") as temporary:
            active_url = "/media/offer-2026.pdf"
            config, state, pointer, old, _candidate, _foreign = self._committed_static_main_fixture(
                Path(temporary), old_pdf_url=active_url, candidate_pdf_url=active_url,
                old_html=f'<a href="{active_url}">Действующая оферта</a>')
            result = rehearsal_host._static_main_recover(config, state, "main-op", rollback_committed=True,
                operator_name="release-operator", reason="Retained tree uses the active offer")
            self.assertEqual(result["phase"], "rolled-back")
            self.assertEqual(pointer.resolve(strict=True), old.resolve(strict=True))
            self.assertTrue(any(row.get("record") == "static-main-rollback-completed"
                                for row in state._operation_rows("main-op")))

    def test_generic_recovery_refuses_static_main_operation_kind(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-static-main-kind-") as temporary:
            state_dir = Path(temporary)
            state = RehearsalState(state_dir)
            state._append({"version": 1, "record": "static-main-start",
                           "operationKind": "static-main", "operationId": "main-op",
                           "sourceSha": "a" * 40})
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "cannot enter CMS/database recovery"):
                rehearsal_host._recover({}, state, "main-op")


class ProductionPairedManualPreflightTests(unittest.TestCase):
    def test_production_paired_template_is_separate_and_bound_to_production_media(self):
        template = json.loads((ROOT / "scripts/production-paired-rehearsal.json").read_text(encoding="utf-8"))
        rehearsal_host._validate_target_binding(template)
        self.assertEqual(template["targetHost"], rehearsal_host.INITIAL_PROD_HOST)
        self.assertEqual(template["backupRoot"], "/var/lib/ikpk-rehearsal/production-paired/backups")
        self.assertEqual(template["cmsDatabase"], "/var/lib/ikpk-cms/trial/data/data.db")
        self.assertNotIn("siteOperationMarker", template)
        self.assertEqual(template["siteRefreshState"], "/var/www/ikpk/shared/site-refresh/state.json")

    def test_staging194_state_path_matches_the_actual_cms_state_file(self):
        template = json.loads((ROOT / "scripts/staging193-rehearsal.json").read_text(encoding="utf-8"))
        rehearsal_host._validate_target_binding(template)
        self.assertEqual(template["siteRefreshState"],
                         "/var/lib/ikpk-cms-prototype193/staging/site-refresh194/state/state.json")

    def test_source_environment_update_preserves_all_other_cms_settings(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-paired-env-") as temporary:
            env_file = Path(temporary) / "trial.env"
            original = "CONTENT_ADMIN_PASSWORD=keep-me\nCHAT_LOADER_SRC=keep-chat\nIKPK_BUILD_WORKSPACE=/old\n"
            env_file.write_text(original, encoding="utf-8")
            config = {"cmsEnvironmentFile": str(env_file)}
            real_lstat = Path.lstat
            def root_owned(path, *args, **kwargs):
                info = real_lstat(path, *args, **kwargs)
                if path == env_file:
                    fields = list(info); fields[4] = 0
                    return os.stat_result(fields)
                return info
            with patch.object(Path, "lstat", root_owned):
                previous = rehearsal_host._paired_cms_source_env(config)
            self.assertEqual(previous, {key: ("/old" if key == "IKPK_BUILD_WORKSPACE" else
                                              "keep-chat" if key == "CHAT_LOADER_SRC" else None)
                                        for key in rehearsal_host.PAIRED_CMS_ENV_KEYS})

            rehearsal_host._write_paired_cms_source_env(config, {
                **{key: None for key in rehearsal_host.PAIRED_CMS_ENV_KEYS},
                "IKPK_BUILD_WORKSPACE": "/candidate", "IKPK_INSTALLED_COMMIT": "a" * 40,
                "INITIAL_PROD_PROFILE": "1", "DEPLOY_MODE": "prod", "PAYMENT_ROLE": "prod",
                "PAYMENT_ENDPOINT_PROD": rehearsal_host.INITIAL_PROD_PAYMENT_ENDPOINT,
                "CHAT_LOADER_SRC": rehearsal_host.INITIAL_PROD_CHAT_LOADER_SRC})
            updated = env_file.read_text(encoding="utf-8")
            self.assertIn("CONTENT_ADMIN_PASSWORD=keep-me\n", updated)
            self.assertIn(f"CHAT_LOADER_SRC={rehearsal_host.INITIAL_PROD_CHAT_LOADER_SRC}\n", updated)
            self.assertIn("IKPK_BUILD_WORKSPACE=/candidate\n", updated)
            self.assertIn(f"IKPK_INSTALLED_COMMIT={'a' * 40}\n", updated)
            self.assertIn("INITIAL_PROD_PROFILE=1\n", updated)
            self.assertIn("PAYMENT_ROLE=prod\n", updated)

            rehearsal_host._write_paired_cms_source_env(config, previous)
            restored = env_file.read_text(encoding="utf-8")
            self.assertIn("CONTENT_ADMIN_PASSWORD=keep-me\n", restored)
            self.assertIn("CHAT_LOADER_SRC=keep-chat\n", restored)
            self.assertIn("IKPK_BUILD_WORKSPACE=/old\n", restored)
            self.assertNotIn("IKPK_INSTALLED_COMMIT=", restored)

    def test_versioned_cms_workspace_uses_allowed_root_and_environment_rolls_back(self):
        import os
        import types
        with tempfile.TemporaryDirectory(prefix="ikpk-paired-workspace-") as temporary:
            root = Path(temporary).resolve()
            source = root / "candidate"
            (source / "cms").mkdir(parents=True)
            (source / "web").mkdir()
            (source / ".staging193-rehearsal").mkdir()
            (source / "cms/package.json").write_text("{}")
            (source / "web/package.json").write_text("{}")
            cms_deps = root / "cms-deps"
            web_deps = source / "web/node_modules"
            (cms_deps / "@strapi").mkdir(parents=True)
            (web_deps / "astro").mkdir(parents=True)
            (web_deps / "tsx").mkdir()
            (cms_deps / "@strapi/package.json").write_text("{}")
            (web_deps / "astro/package.json").write_text("{}")
            (web_deps / "tsx/package.json").write_text("{}")
            (source / "cms/node_modules").symlink_to(cms_deps, target_is_directory=True)
            config = {"profile": "production-paired", "cmsUser": "cms",
                      "siteBuildWorkspaceRoot": str(root / "workspace"),
                      "cmsEnvironmentFile": str(root / "cms.env"),
                      "paymentEndpointProd": rehearsal_host.INITIAL_PROD_PAYMENT_ENDPOINT,
                      "chatLoaderSrc": rehearsal_host.INITIAL_PROD_CHAT_LOADER_SRC}
            with patch.object(rehearsal_host.pwd, "getpwnam", return_value=types.SimpleNamespace(
                    pw_uid=os.getuid(), pw_gid=os.getgid())):
                with patch.object(rehearsal_host, "PRODUCTION_PAIRED_WORKSPACE_ROOT", root / "workspace"):
                    workspace = rehearsal_host._prepare_paired_site_workspace(config, source, "a" * 40, "op-1")
            self.assertEqual(workspace, root / "workspace" / ("a" * 40 + "-op-1"))
            workspace_root_info = (root / "workspace").stat()
            self.assertEqual(workspace_root_info.st_uid, os.getuid())
            self.assertEqual(workspace_root_info.st_gid, os.getgid())
            self.assertEqual(stat.S_IMODE(workspace_root_info.st_mode), 0o750)
            self.assertTrue((workspace / "web/node_modules").is_symlink())
            self.assertTrue((workspace / "cms/node_modules").is_symlink())
            self.assertFalse((workspace / ".staging193-rehearsal").exists())
            self.assertFalse((workspace / "web/node_modules/astro").is_symlink())

            env_file = root / "cms.env"
            env_file.write_text("IKPK_BUILD_WORKSPACE=/old\nPAYMENT_ROLE=ci\nDEMO_FORMS=stub\nCHAT_LOADER_SRC=none\n", encoding="utf-8")
            env_config = {"cmsEnvironmentFile": str(env_file)}
            real_lstat = Path.lstat
            def root_owned(path, *args, **kwargs):
                info = real_lstat(path, *args, **kwargs)
                if path == env_file:
                    fields = list(info); fields[4] = 0
                    return os.stat_result(fields)
                return info
            with patch.object(Path, "lstat", root_owned):
                previous = rehearsal_host._paired_cms_source_env(env_config)
            rehearsal_host._write_paired_cms_source_env(env_config, {
                **{key: None for key in rehearsal_host.PAIRED_CMS_ENV_KEYS},
                "IKPK_BUILD_WORKSPACE": str(workspace), "IKPK_INSTALLED_COMMIT": "a" * 40,
                "INITIAL_PROD_PROFILE": "1", "DEPLOY_MODE": "prod", "PAYMENT_ROLE": "prod",
                "PAYMENT_ENDPOINT_PROD": rehearsal_host.INITIAL_PROD_PAYMENT_ENDPOINT,
                "CHAT_LOADER_SRC": rehearsal_host.INITIAL_PROD_CHAT_LOADER_SRC})
            self.assertIn(f"IKPK_BUILD_WORKSPACE={workspace}\n", env_file.read_text(encoding="utf-8"))
            self.assertIn("PAYMENT_ROLE=prod\n", env_file.read_text(encoding="utf-8"))
            self.assertNotIn("DEMO_FORMS=stub", env_file.read_text(encoding="utf-8"))
            rehearsal_host._write_paired_cms_source_env(env_config, previous)
            self.assertEqual(set(env_file.read_text(encoding="utf-8").splitlines()), {
                "IKPK_BUILD_WORKSPACE=/old", "PAYMENT_ROLE=ci", "DEMO_FORMS=stub", "CHAT_LOADER_SRC=none"})

    def test_site_refresh_preflight_rejects_active_or_unknown_worker(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-paired-drain-") as temporary:
            state = Path(temporary) / "state.json"
            config = {"profile": "production-paired", "siteRefreshState": str(state),
                      "staticReleaseRoot": str(Path(temporary) / "releases")}
            state.write_text(json.dumps({"status": "running", "pid": "unknown"}), encoding="utf-8")
            with patch.object(rehearsal_host.time, "sleep"):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "no trustworthy PID"):
                    rehearsal_host._verify_site_refresh_idle(config)
            state.write_text(json.dumps({"status": "interrupted", "pid": 99999999}), encoding="utf-8")
            with patch.object(rehearsal_host.time, "sleep"):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "unknown state"):
                    rehearsal_host._verify_site_refresh_idle(config)

    def test_read_only_refresh_preflight_refuses_active_or_interrupted_state(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-paired-preflight-") as temporary:
            state = Path(temporary) / "state.json"
            config = {"profile": "production-paired", "siteRefreshState": str(state),
                      "staticReleaseRoot": str(Path(temporary) / "releases")}
            for status in ("running", "interrupted", "unknown"):
                state.write_text(json.dumps({"status": status}), encoding="utf-8")
                with self.subTest(status=status), self.assertRaises(rehearsal_host.HostFailure):
                    rehearsal_host._assert_site_refresh_idle(config)
            self.assertTrue(state.exists())
            state.write_text(json.dumps({"status": "succeeded", "phase": "done"}), encoding="utf-8")
            with patch.object(rehearsal_host, "_site_refresh_worker_pids", return_value=set()):
                rehearsal_host._assert_site_refresh_idle(config)
            with patch.object(rehearsal_host, "_site_refresh_worker_pids", return_value={4242}):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "legacy terminal site-refresh worker"):
                    rehearsal_host._assert_site_refresh_idle(config)

    def test_legacy_terminal_refresh_drain_waits_for_matching_detached_worker_exit(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-legacy-refresh-worker-") as temporary:
            root = Path(temporary); state = root / "state.json"
            state.write_text(json.dumps({"status": "succeeded", "phase": "done"}), encoding="utf-8")
            config = {"profile": "production-paired", "siteRefreshState": str(state)}
            observed = [{123}, set()]
            with patch.object(rehearsal_host, "_site_refresh_worker_pids", side_effect=observed), \
                 patch.object(rehearsal_host.time, "sleep") as sleep:
                rehearsal_host._verify_site_refresh_idle(config)
            sleep.assert_called_once_with(1)

    def test_post_gate_drain_waits_for_terminal_state_lock_removal(self):
        import os
        with tempfile.TemporaryDirectory(prefix="ikpk-paired-drain-lock-") as temporary:
            state = Path(temporary) / "state.json"
            lock = Path(str(state) + ".lock")
            state.write_text(json.dumps({"status": "running", "pid": os.getpid()}), encoding="utf-8")
            lock.write_text(f"{os.getpid()}\n", encoding="ascii")

            def complete_request(_seconds):
                state.write_text(json.dumps({"status": "succeeded", "pid": os.getpid()}), encoding="utf-8")
                lock.unlink()

            with patch.object(rehearsal_host.time, "sleep", side_effect=complete_request):
                rehearsal_host._verify_site_refresh_idle({"profile": "production-paired",
                                                          "siteRefreshState": str(state)})

    def test_post_gate_drain_waits_for_terminal_worker_process_exit_after_lock_removal(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-paired-worker-exit-") as temporary:
            state = Path(temporary) / "state.json"
            state.write_text(json.dumps({"status": "succeeded", "phase": "done", "workerPid": 321}),
                             encoding="utf-8")
            with patch.object(rehearsal_host.os, "kill",
                              side_effect=[None, ProcessLookupError]), \
                 patch.object(rehearsal_host.time, "sleep"):
                rehearsal_host._verify_site_refresh_idle({"profile": "production-paired",
                                                          "siteRefreshState": str(state)})

    def test_terminal_restore_state_does_not_treat_live_cms_pid_as_worker(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-paired-drain-") as temporary:
            state = Path(temporary) / "state.json"
            state.write_text(json.dumps({"status": "succeeded", "pid": __import__("os").getpid()}), encoding="utf-8")
            with patch.object(rehearsal_host.time, "sleep"):
                rehearsal_host._verify_site_refresh_idle({"profile": "production-paired",
                                                          "siteRefreshState": str(state)})

    def test_fenced_baseline_records_pointer_after_refresh_drain(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-paired-baseline-") as temporary:
            root = Path(temporary)
            cms = root / "cms-release"
            static_old = root / "static-old"
            static_new = root / "static-new"
            uploads = root / "uploads"
            cms.mkdir(); static_old.mkdir(); static_new.mkdir(); uploads.mkdir()
            (cms / "payload.txt").write_text("cms", encoding="utf-8")
            (static_old / "index.html").write_text("old", encoding="utf-8")
            (static_new / "index.html").write_text("refresh completed", encoding="utf-8")
            (uploads / "image.jpg").write_bytes(b"image")
            database = root / "data.db"
            database.write_bytes(b"quiesced database")
            current_cms = root / "current-cms"
            current_static = root / "current-static"
            current_cms.symlink_to(cms)
            current_static.symlink_to(static_new)
            (cms / "public").mkdir()
            (cms / "public/uploads").symlink_to(uploads)
            state_root = root / "journal"
            state_root.mkdir()
            state = RehearsalState(state_root)
            # State requires an existing root; this operation start models the
            # pre-gate snapshot taken before an already-running Refresh finishes.
            observed = {"cmsPath": str(cms.resolve()), "staticPath": str(static_old), "databasePath": str(database),
                       "cmsDatabaseProof": {"status": "captured-before-stop"}, "configSha256": "c" * 64,
                       "cmsPayloadSha256": "d" * 64, "databaseSha256": "e" * 64,
                       "staticTreeSha256": "f" * 64}
            state.begin("paired-baseline-test", "a" * 40, observed)
            config = {"profile": "production-paired", "backupRoot": str(root / "backups"),
                      "cmsDatabase": str(database), "currentCms": str(current_cms),
                      "currentStatic": str(current_static),
                      "mediaRoots": [{"path": str(uploads), "prefix": "/uploads/"}]}
            rehearsal_host._record_fenced_baseline(config, state, "paired-baseline-test", "a" * 40, observed)
            baseline = rehearsal_host._effective_old_pair(state, "paired-baseline-test")
            self.assertEqual(baseline["staticPath"], str(static_new.resolve()))
            self.assertEqual(baseline["staticTreeSha256"], rehearsal_host._tree_sha256(static_new))


class Staging194PairedSourceEnvironmentTests(unittest.TestCase):
    def test_legacy_config_fingerprint_is_unchanged_by_fixed_environment_default(self):
        old_config = {"profile": "staging194", "stateDir": "/state"}
        configured = {**old_config, "cmsEnvironmentFile": "/etc/ikpk-cms/site-build-current194.env"}
        self.assertEqual(rehearsal_host._config_sha256(old_config),
                         rehearsal_host._config_sha256(configured))

    def test_legacy_fenced_resume_refuses_activation_before_environment_write(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-staging194-legacy-resume-") as temporary:
            root = Path(temporary)
            state_root = root / "state"
            state_root.mkdir()
            operation_id, source_sha = "legacy-resume", "a" * 40
            state = RehearsalState(state_root)
            artifact = {"artifactId": 9, "payloadSha256": "b" * 64}
            state.begin(operation_id, source_sha, {"cmsPath": "/old/cms"}, cms_artifact=artifact)
            state.confirm_fence(operation_id, lambda: True)
            backup_root = root / "backups"
            manifest_dir = backup_root / operation_id
            manifest_dir.mkdir(parents=True)
            (manifest_dir / "manifest.json").write_text(json.dumps({"archiveSha256": "c" * 64}), encoding="utf-8")
            source_root = root / "releases" / f"{source_sha}-{operation_id}"
            config = {"profile": "staging194", "releaseRoot": str(source_root.parent),
                      "backupRoot": str(backup_root), "cmsEnvironmentFile": str(root / "missing.env"),
                      "cmsUnit": "ikpk-cms-prototype193.service"}
            provenance = {"sourceSha": source_sha, "ref": "refs/heads/dev", "workflow": "Tests",
                          "workflowName": "Tests", "headBranch": "dev", "event": "push", "runId": 7,
                          "attempt": 1, "repository": "pgorbachev/ikpk", "runUrl": "https://github.com/pgorbachev/ikpk/actions/runs/7"}
            args = Namespace(operation_id=operation_id, source_sha=source_sha,
                             provenance_b64=base64.b64encode(json.dumps(provenance).encode()).decode(),
                             archive_sha256=None, offhost_sha256="c" * 64)
            host_stdin = type("HostStdin", (), {"buffer": type("NoRead", (), {
                "read": lambda *_args: self.fail("legacy continuation must not read an archive")})()})()
            with patch.object(rehearsal_host.sys, "stdin", host_stdin), \
                 patch.object(rehearsal_host, "_validate_staging194_temporary_root"), \
                 patch.object(rehearsal_host, "_validate_paired_ci_workflows"), \
                 patch.object(rehearsal_host, "_trusted_cms_artifact", return_value=artifact), \
                 patch.object(rehearsal_host, "_candidate_root", return_value=source_root), \
                 patch.object(rehearsal_host, "_validate_prepared_cms_candidate",
                              return_value=(source_root, source_root / "artifact", source_root / "deps")), \
                 patch.object(rehearsal_host, "_start_acquisition",
                              side_effect=AssertionError("legacy continuation must refuse before acquisition")), \
                 patch.object(rehearsal_host, "_backup_manifest",
                              side_effect=AssertionError("legacy continuation must refuse before backup")), \
                 patch.object(rehearsal_host, "_backup",
                              side_effect=AssertionError("legacy continuation must refuse before backup")), \
                 patch.object(rehearsal_host, "_preflight_staging194_source",
                              side_effect=AssertionError("legacy journal must refuse before new env preflight")), \
                 patch.object(rehearsal_host, "_install_migrated_database",
                              side_effect=AssertionError("legacy journal must not activate")), \
                 patch.object(rehearsal_host, "_write_staging194_cms_source_env",
                              side_effect=AssertionError("legacy journal must not write an unjournaled env")):
                with self.assertRaisesRegex(rehearsal_host.HostFailure, "legacy staging194 operation"):
                    rehearsal_host._cms_update(config, state, args)

    def test_old_staging_config_gets_fixed_environment_path_without_disk_migration(self):
        template = json.loads((ROOT / "scripts/staging193-rehearsal.json").read_text(encoding="utf-8"))
        template.pop("cmsEnvironmentFile")
        with tempfile.TemporaryDirectory(prefix="ikpk-staging194-old-config-") as temporary:
            config_path = Path(temporary) / "rehearsal.json"
            config_path.write_text(json.dumps(template), encoding="utf-8")
            real_lstat = Path.lstat

            def root_owned_config(path, *args, **kwargs):
                info = real_lstat(path, *args, **kwargs)
                if path == config_path:
                    fields = list(info); fields[4] = 0
                    return os.stat_result(fields)
                return info

            with patch.object(Path, "lstat", root_owned_config), \
                 patch.object(rehearsal_host, "_validate_staging194_temporary_root"):
                loaded = rehearsal_host._root_config(config_path)

            self.assertEqual(loaded["cmsEnvironmentFile"], "/etc/ikpk-cms/site-build-current194.env")
            self.assertNotIn("cmsEnvironmentFile", json.loads(config_path.read_text(encoding="utf-8")))

    def test_staging194_profile_binds_the_existing_source_environment_file(self):
        template = json.loads((ROOT / "scripts/staging193-rehearsal.json").read_text(encoding="utf-8"))

        self.assertEqual(template.get("cmsEnvironmentFile"),
                         "/etc/ikpk-cms/site-build-current194.env")

    def test_effective_environment_file_must_be_last_and_process_must_use_source_values(self):
        config = {"cmsEnvironmentFile": "/etc/ikpk-cms/site-build-current194.env",
                  "cmsUnit": "ikpk-cms-prototype193.service"}
        good = ("/etc/ikpk-cms/one.env (ignore_errors=no) "
                "/etc/ikpk-cms/two.env (ignore_errors=no) "
                "/etc/ikpk-cms/site-build-current194.env (ignore_errors=no)")
        with patch.object(rehearsal_host, "run", return_value=subprocess.CompletedProcess([], 0, good, "")):
            rehearsal_host._assert_staging194_source_env_effective(config)
        wrong = good.replace("site-build-current194.env (ignore_errors=no)", "other.env (ignore_errors=no)")
        with patch.object(rehearsal_host, "run", return_value=subprocess.CompletedProcess([], 0, wrong, "")):
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "last of the three"):
                rehearsal_host._assert_staging194_source_env_effective(config)

        expected = {"IKPK_BUILD_WORKSPACE": "/opt/releases/" + "a" * 40 + "-op",
                    "IKPK_INSTALLED_COMMIT": "a" * 40}
        with patch.object(rehearsal_host, "_service_pid", return_value=987), \
             patch.object(Path, "read_bytes", return_value=(
                 f"IKPK_BUILD_WORKSPACE={expected['IKPK_BUILD_WORKSPACE']}\0"
                 f"IKPK_INSTALLED_COMMIT={expected['IKPK_INSTALLED_COMMIT']}\0").encode()):
            rehearsal_host._assert_staging194_process_source_env(config, expected)

    def test_workspace_preflight_does_not_require_mainpid_after_cms_stop(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-staging194-stopped-preflight-") as temporary:
            root = Path(temporary)
            sha, operation_id = "a" * 40, "stopped-op"
            workspace = root / "releases" / f"{sha}-{operation_id}"
            for relative in ("cms/package.json", "web/package.json"):
                path = workspace / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("{}", encoding="utf-8")
            env_file = root / "site-build-current194.env"
            env_file.write_text("IKPK_BUILD_WORKSPACE=/old/workspace\nIKPK_INSTALLED_COMMIT=" + "b" * 40 + "\n",
                                encoding="utf-8")
            env_file.chmod(0o600)
            config = {"releaseRoot": str(workspace.parent), "cmsEnvironmentFile": str(env_file),
                      "cmsUnit": "ikpk-cms-prototype193.service"}
            effective = ("/etc/first.env (ignore_errors=no) /etc/second.env (ignore_errors=no) "
                         f"{env_file} (ignore_errors=no)")
            def run_command(argv, **_kwargs):
                return subprocess.CompletedProcess(argv, 0, effective, "")
            real_lstat = Path.lstat
            def root_owned_environment(path, *args, **kwargs):
                info = real_lstat(path, *args, **kwargs)
                if path == env_file:
                    fields = list(info); fields[4] = 0
                    return os.stat_result(fields)
                return info
            with patch.object(rehearsal_host, "run", side_effect=run_command), \
                 patch.object(Path, "lstat", root_owned_environment), \
                 patch.object(rehearsal_host, "_assert_staging194_workspace_ready"), \
                 patch.object(rehearsal_host, "_service_pid", side_effect=AssertionError("CMS is stopped")):
                rehearsal_host._preflight_staging194_source(config, workspace, sha, operation_id)

    def test_pre_fence_process_check_requires_running_cms(self):
        config = {"cmsEnvironmentFile": "/etc/ikpk-cms/site-build-current194.env",
                  "cmsUnit": "ikpk-cms-prototype193.service"}
        with patch.object(rehearsal_host, "_assert_staging194_source_env_effective"), \
             patch.object(rehearsal_host, "_staging194_cms_source_env", return_value={
                 "IKPK_BUILD_WORKSPACE": "/opt/releases/old", "IKPK_INSTALLED_COMMIT": "a" * 40}), \
             patch.object(rehearsal_host, "_assert_staging194_process_source_env",
                          side_effect=rehearsal_host.HostFailure("CMS has no MainPID")):
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "no MainPID"):
                rehearsal_host._pre_fence_staging194_process(config)

    def test_old_pair_journals_the_two_installed_source_environment_values(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-staging194-source-env-baseline-") as temporary:
            root = Path(temporary)
            cms, static, uploads = root / "cms", root / "static", root / "uploads"
            cms.mkdir(); static.mkdir(); uploads.mkdir()
            database = root / "data.sqlite"
            database.write_bytes(b"live database")
            env_file = root / "site-build-current194.env"
            old_workspace = "/opt/ikpk-cms-prototype193/releases/" + "a" * 40 + "-old-op"
            old_sha = "a" * 40
            env_file.write_text(f"IKPK_BUILD_WORKSPACE={old_workspace}\nIKPK_INSTALLED_COMMIT={old_sha}\n",
                                encoding="utf-8")
            env_file.chmod(0o600)
            config = {"profile": "staging194", "cmsUnit": "ikpk-cms-prototype193.service",
                      "cmsEnvironmentFile": str(env_file), "currentCms": str(root / "current-cms"),
                      "currentStatic": str(root / "current-static"), "cmsDatabase": str(database),
                      "mediaRoots": [{"prefix": "/uploads/", "path": str(uploads)}]}
            real_lstat = Path.lstat

            def root_owned_environment(path, *args, **kwargs):
                info = real_lstat(path, *args, **kwargs)
                if path == env_file:
                    fields = list(info); fields[4] = 0
                    return os.stat_result(fields)
                return info

            with patch.object(Path, "lstat", root_owned_environment), \
                 patch.object(rehearsal_host, "_current_target", side_effect=[cms, static]), \
                 patch.object(rehearsal_host, "_cms_payload_sha256", return_value="b" * 64), \
                 patch.object(rehearsal_host, "_tree_sha256", return_value="c" * 64), \
                 patch.object(rehearsal_host, "_config_sha256", return_value="d" * 64), \
                 patch.object(rehearsal_host, "_service_pid", return_value=123), \
                 patch.object(rehearsal_host, "_database_process_proof", return_value={"kind": "live"}):
                old_pair = rehearsal_host._old_pair(config)

            self.assertIn("cmsSourceEnvironment", old_pair)
            self.assertEqual({key: old_pair["cmsSourceEnvironment"][key] for key in
                              ("IKPK_BUILD_WORKSPACE", "IKPK_INSTALLED_COMMIT")},
                             {"IKPK_BUILD_WORKSPACE": old_workspace, "IKPK_INSTALLED_COMMIT": old_sha})

    def test_profileless_legacy_staging_config_snapshots_environment_and_resumes(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-staging194-legacy-profileless-") as temporary:
            root = Path(temporary)
            cms, static, uploads = root / "cms", root / "static", root / "uploads"
            cms.mkdir(); static.mkdir(); uploads.mkdir()
            database = root / "data.sqlite"
            database.write_bytes(b"live database")
            env_file = root / "site-build-current194.env"
            old_workspace = "/opt/ikpk-cms-prototype193/releases/" + "a" * 40 + "-old-op"
            old_sha = "a" * 40
            env_file.write_text(f"IKPK_BUILD_WORKSPACE={old_workspace}\nIKPK_INSTALLED_COMMIT={old_sha}\n",
                                encoding="utf-8")
            env_file.chmod(0o600)
            config = {"cmsUnit": "ikpk-cms-prototype193.service",
                      "cmsEnvironmentFile": str(env_file), "currentCms": str(root / "current-cms"),
                      "currentStatic": str(root / "current-static"), "cmsDatabase": str(database),
                      "mediaRoots": [{"prefix": "/uploads/", "path": str(uploads)}]}
            real_lstat = Path.lstat

            def root_owned_environment(path, *args, **kwargs):
                info = real_lstat(path, *args, **kwargs)
                if path == env_file:
                    fields = list(info); fields[4] = 0
                    return os.stat_result(fields)
                return info

            with tempfile.TemporaryDirectory(prefix="ikpk-staging194-profileless-state-") as state_dir:
                state = RehearsalState(Path(state_dir))
                operation_id, source_sha = "legacy-profileless", "b" * 40
                with patch.object(Path, "lstat", root_owned_environment), \
                     patch.object(rehearsal_host, "_current_target", side_effect=[cms, static]), \
                     patch.object(rehearsal_host, "_cms_payload_sha256", return_value="b" * 64), \
                     patch.object(rehearsal_host, "_tree_sha256", return_value="c" * 64), \
                     patch.object(rehearsal_host, "_config_sha256", return_value="d" * 64), \
                     patch.object(rehearsal_host, "_service_pid", return_value=123), \
                     patch.object(rehearsal_host, "_database_process_proof", return_value={"kind": "live"}):
                    old_pair = rehearsal_host._old_pair(config)
                    state.begin(operation_id, source_sha, old_pair)

                start = next(row for row in state._operation_rows(operation_id) if row.get("record") == "start")
                self.assertEqual(start["oldPair"]["cmsSourceEnvironment"], {
                    "IKPK_BUILD_WORKSPACE": old_workspace, "IKPK_INSTALLED_COMMIT": old_sha})
                self.assertEqual(rehearsal_host._effective_old_pair(state, operation_id), old_pair)

    def test_cms_activation_updates_source_environment_to_this_versioned_staging_release(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-staging194-source-env-activate-") as temporary:
            root = Path(temporary)
            source_sha, operation_id = "b" * 40, "staging-env-activate"
            source_root = root / "releases" / f"{source_sha}-{operation_id}"
            (source_root / "cms").mkdir(parents=True)
            (source_root / "web").mkdir()
            (source_root / "cms/package.json").write_text("{}", encoding="utf-8")
            (source_root / "web/package.json").write_text("{}", encoding="utf-8")
            (source_root / ".ikpk-rehearsal-ci.json").write_text("{}", encoding="utf-8")
            for relative in ("web/node_modules/astro/package.json", "web/node_modules/tsx/package.json",
                             "cms/scripts/capture-staging194.py", "scripts/lib/seal-staging193-capture.mjs",
                             "scripts/lib/staging193-capture-bundle.mjs", "scripts/lib/server-capture-sqlite.mjs"):
                path = source_root / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("ready", encoding="utf-8")
            env_file = root / "site-build-current194.env"
            env_file.write_text("IKPK_BUILD_WORKSPACE=/old/workspace\nIKPK_INSTALLED_COMMIT=" + "a" * 40 + "\n",
                                encoding="utf-8")
            env_file.chmod(0o600)
            live_database = root / "live.sqlite"
            live_database.write_bytes(b"old database")
            capture = root / "capture"
            capture.mkdir()
            (capture / "media-manifest.json").write_text(json.dumps({"media": [
                {"url": "/uploads/photo.jpg", "originalName": "photo.jpg"}]}), encoding="utf-8")
            artifact = {"artifactId": 7, "payloadSha256": "e" * 64}
            config = {"cmsEnvironmentFile": str(env_file), "cmsUser": getpass.getuser(),
                      "cmsDatabase": str(live_database), "currentCms": str(root / "current-cms"),
                      "releaseRoot": str(root / "releases"), "cmsUnit": "ikpk-cms-prototype193.service",
                      "cmsHealthUrl": "http://127.0.0.1:1338/_health"}
            effective_files = ("/etc/ikpk-cms/first.env (ignore_errors=no) "
                               "/etc/ikpk-cms/second.env (ignore_errors=no) "
                               f"{env_file} (ignore_errors=no)")
            def complete(*args, **_kwargs):
                stdout = effective_files if (args[0][0] == "/usr/bin/systemctl"
                    and any("EnvironmentFiles" in arg for arg in args[0])) else ""
                return subprocess.CompletedProcess(args[0], 0, stdout, "")

            readiness_calls = []
            process_env_checks = []
            real_lstat = Path.lstat
            def root_owned_environment(path, *args, **kwargs):
                info = real_lstat(path, *args, **kwargs)
                if path == env_file:
                    fields = list(info); fields[4] = 0
                    return os.stat_result(fields)
                return info
            with patch.object(rehearsal_host, "_trusted_cms_artifact", return_value=artifact), \
                 patch.object(Path, "lstat", root_owned_environment), \
                 patch.object(rehearsal_host.os, "fchown"), \
                 patch.object(rehearsal_host, "_verify_cms_artifact_bytes") as verify_artifact, \
                 patch.object(rehearsal_host, "_run_as_cms", side_effect=lambda *args, **kwargs: readiness_calls.append(args)), \
                 patch.object(rehearsal_host, "_assert_staging194_process_source_env",
                              side_effect=lambda *args: process_env_checks.append(args)), \
                 patch.object(rehearsal_host, "_assert_no_database_handles"), \
                 patch.object(rehearsal_host, "_copy_atomic"), \
                 patch.object(rehearsal_host, "_switch_pointer"), \
                 patch.object(rehearsal_host, "_wait_health"), \
                 patch.object(rehearsal_host, "_service_pid", return_value=123), \
                 patch.object(rehearsal_host, "_database_process_proof", return_value={}), \
                 patch.object(rehearsal_host, "run", side_effect=complete):
                rehearsal_host._activate_cms(config, root / "new-cms-release", root / "candidate.db", capture,
                    source_root=source_root, source_sha=source_sha, cms_artifact=artifact)

            self.assertEqual(env_file.read_text(encoding="utf-8"),
                f"IKPK_BUILD_WORKSPACE={source_root}\nIKPK_INSTALLED_COMMIT={source_sha}\n")
            self.assertEqual(len(readiness_calls), 1)
            self.assertEqual(process_env_checks[-1][1], {
                "IKPK_BUILD_WORKSPACE": str(source_root), "IKPK_INSTALLED_COMMIT": source_sha})
            self.assertIs(verify_artifact.call_args.kwargs["allow_runtime_updater"], True)
            self.assertEqual(verify_artifact.call_args.kwargs["cms_uid"], os.getuid())

    def test_recovery_restores_source_environment_before_reopening_old_cms(self):
        with tempfile.TemporaryDirectory(prefix="ikpk-staging194-source-env-recover-") as temporary:
            root = Path(temporary)
            old_cms, old_static = root / "old-cms", root / "old-static"
            old_cms.mkdir(); old_static.mkdir()
            (old_static / "index.html").write_text("old release", encoding="utf-8")
            current_cms, current_static = root / "current-cms", root / "current-static"
            current_cms.symlink_to(old_cms); current_static.symlink_to(old_static)
            database = root / "data.sqlite"
            database.write_bytes(b"restored database")
            env_file = root / "site-build-current194.env"
            prior_workspace = "/opt/ikpk-cms-prototype193/releases/" + "a" * 40 + "-old-op"
            prior_sha = "a" * 40
            env_file.write_text("IKPK_BUILD_WORKSPACE=/opt/ikpk-cms-prototype193/releases/" + "b" * 40 +
                                "-new-op\nIKPK_INSTALLED_COMMIT=" + "b" * 40 + "\n", encoding="utf-8")
            env_file.chmod(0o600)
            prior_environment = {key: None for key in rehearsal_host.PAIRED_CMS_ENV_KEYS}
            prior_environment.update({"IKPK_BUILD_WORKSPACE": prior_workspace,
                                      "IKPK_INSTALLED_COMMIT": prior_sha})
            operation_id = "staging-env-recovery"

            class State:
                rows = [{"record": "start", "operationId": operation_id, "sourceSha": "b" * 40,
                         "oldPair": {"cmsPath": str(old_cms.resolve()),
                                     "staticPath": str(old_static.resolve()),
                                     "staticTreeSha256": rehearsal_host._tree_sha256(old_static),
                                     "cmsSourceEnvironment": prior_environment}},
                        {"record": "recovered", "operationId": operation_id}]
                def _operation_rows(self, _): return self.rows
                def _is_committed(self, _): return False
                def _is_recovered(self, _): return True
                def recover(self, _operation_id, _verify_restored, verify_reopened):
                    if not verify_reopened():
                        raise AssertionError("recovery did not reopen the old CMS")

            config = {"cmsEnvironmentFile": str(env_file),
                      "cmsDatabase": str(database), "currentCms": str(current_cms),
                      "currentStatic": str(current_static), "cmsUnit": "ikpk-cms-prototype193.service",
                      "writerUnits": [], "cmsHealthUrl": "http://127.0.0.1:1338/_health",
                      "siteHealthUrl": "https://194.226.99.10/"}
            source_env_at_start = []
            effective_env_checks = []

            def run_command(argv, **_kwargs):
                if argv[:3] == ["/usr/bin/systemctl", "show", "--property=EnvironmentFiles"]:
                    effective_env_checks.append(argv)
                    return subprocess.CompletedProcess(argv, 0,
                        "/etc/ikpk-cms/first.env (ignore_errors=no) /etc/ikpk-cms/second.env (ignore_errors=no) "
                        f"{env_file} (ignore_errors=no)", "")
                if argv == ["/usr/bin/systemctl", "start", config["cmsUnit"]]:
                    source_env_at_start.append(env_file.read_text(encoding="utf-8") if env_file.exists() else None)
                return subprocess.CompletedProcess(argv, 0, "", "")

            real_lstat = Path.lstat
            def root_owned_environment(path, *args, **kwargs):
                info = real_lstat(path, *args, **kwargs)
                if path == env_file:
                    fields = list(info); fields[4] = 0
                    return os.stat_result(fields)
                return info

            with patch.object(rehearsal_host, "_set_flag"), \
                 patch.object(rehearsal_host, "_write_gate"), \
                 patch.object(Path, "lstat", root_owned_environment), \
                 patch.object(rehearsal_host.os, "fchown"), \
                 patch.object(rehearsal_host, "_assert_staging194_workspace_ready"), \
                 patch.object(rehearsal_host, "_assert_staging194_process_source_env") as process_env_check, \
                 patch.object(rehearsal_host, "_wait_health"), \
                 patch.object(rehearsal_host, "_service_pid", return_value=123), \
                 patch.object(rehearsal_host, "_database_process_proof", return_value={}), \
                 patch.object(rehearsal_host, "run", side_effect=run_command):
                result = rehearsal_host._recover(config, State(), operation_id)

            expected = f"IKPK_BUILD_WORKSPACE={prior_workspace}\nIKPK_INSTALLED_COMMIT={prior_sha}\n"
            self.assertEqual(result["phase"], "recovered")
            self.assertEqual(source_env_at_start, [expected])
            self.assertEqual(env_file.read_text(encoding="utf-8"), expected)
            self.assertEqual(process_env_check.call_args.args[1], {
                "IKPK_BUILD_WORKSPACE": prior_workspace, "IKPK_INSTALLED_COMMIT": prior_sha})

            # Legacy journal entries predate CMS source environment snapshots;
            # they must recover even if the newer source env is unavailable.
            State.rows[0]["oldPair"].pop("cmsSourceEnvironment")
            source_env_at_start.clear()
            effective_env_checks.clear()
            env_file.unlink()
            with patch.object(rehearsal_host, "_set_flag"), \
                 patch.object(rehearsal_host, "_write_gate"), \
                 patch.object(rehearsal_host, "_staging194_cms_source_env",
                              side_effect=AssertionError("legacy recovery must not require source env")), \
                 patch.object(rehearsal_host, "_assert_staging194_workspace_ready",
                              side_effect=AssertionError("legacy recovery must not require source workspace")), \
                 patch.object(rehearsal_host, "_assert_staging194_process_source_env",
                              side_effect=AssertionError("legacy recovery must not require source process env")), \
                 patch.object(rehearsal_host, "_wait_health"), \
                 patch.object(rehearsal_host, "_service_pid", return_value=123), \
                 patch.object(rehearsal_host, "_database_process_proof", return_value={}), \
                 patch.object(rehearsal_host, "run", side_effect=run_command):
                legacy_result = rehearsal_host._recover(config, State(), operation_id)
            self.assertEqual(legacy_result["phase"], "recovered")
            self.assertEqual(source_env_at_start, [None])
            self.assertEqual(effective_env_checks, [])


if __name__ == "__main__":
    unittest.main()
