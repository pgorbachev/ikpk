import hashlib
import json
import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts.lib import rehearsal_host


class PairedManagedPdfPublicationTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(prefix="ikpk-paired-managed-pdf-")
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name).resolve()
        self.releases = self.root / "releases"
        self.releases.mkdir()
        self.old = self.releases / "old"
        self.old.mkdir()
        self.current = self.root / "current"
        self.current.symlink_to("releases/old")
        self.config = {
            "profile": "production-paired", "staticReleaseRoot": str(self.releases),
            "currentStatic": str(self.current), "siteBaseUrl": "https://ikpk.su",
        }

    def release(self, name, url, pdf):
        path = self.releases / name
        path.mkdir(exist_ok=True)
        relative = url.removeprefix("/")
        target = path / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(pdf)
        (path / "release.json").write_text(json.dumps({"commit": "a" * 40, "snapshotId": "snap:test"}))
        (path / ".ikpk-managed-pdfs.json").write_text(json.dumps({
            "version": 1, "offerUrl": url,
            "active": [{"url": url, "sha256": hashlib.sha256(pdf).hexdigest(), "aliases": []}],
        }))
        (path / "oplata").mkdir()
        (path / "oplata/index.html").write_text(
            f'<label for="payment-offer"><a href="{url}">Оферта</a></label>')
        return path

    def test_paired_candidate_is_protected_before_pdf_history_is_admitted(self):
        url = "/media/offer.pdf"
        old_pdf = b"%PDF-1.7\nold\n%%EOF"
        current = self.old / "media"
        current.mkdir()
        (current / "offer.pdf").write_bytes(old_pdf)
        (self.old / ".ikpk-managed-pdfs.json").write_text(json.dumps({
            "version": 1, "offerUrl": url,
            "active": [{"url": url, "sha256": hashlib.sha256(old_pdf).hexdigest(), "aliases": []}],
        }))
        next_release = self.release("candidate", url, b"%PDF-1.7\nnew\n%%EOF")
        digest = rehearsal_host._tree_sha256(next_release)

        with patch.object(rehearsal_host, "_assert_paired_managed_pdf_release_protected") as protect, \
             patch.object(rehearsal_host, "_paired_managed_pdf_admission") as admission:
            rehearsal_host._admit_paired_managed_pdf_candidate(self.config, next_release, digest)

        protect.assert_called_once_with(self.config, next_release, digest)
        admission.assert_called_once_with(self.config, next_release, reconcile=True)

    def test_staging_without_explicit_profile_records_managed_pdf_history(self):
        config = {**self.config, "siteBaseUrl": "https://194.226.99.10"}
        config.pop("profile")
        candidate = self.release("first", "/media/offer.pdf", b"%PDF-1.7\nfirst\n%%EOF")
        digest = rehearsal_host._tree_sha256(candidate)

        session, admission = rehearsal_host._admit_paired_managed_pdf_candidate(config, candidate, digest)
        self.assertTrue(admission and admission["managed"])
        self.current.unlink()
        self.current.symlink_to("releases/first")
        rehearsal_host._finish_paired_managed_pdf_commit(config, candidate, digest)
        rehearsal_host._reconcile_paired_managed_pdf_state(config)
        with tempfile.TemporaryDirectory() as backup:
            self.assertIsNotNone(rehearsal_host._capture_backup_managed_pdf_state(config, Path(backup)))
        self.assertEqual(session.managed_pdf_state_value()["committed"]["generation"], 1)

    def test_first_managed_switch_protects_legacy_directories_and_recovers_before_switch(self):
        pdf = b"%PDF-1.7\nfirst\n%%EOF"
        candidate = self.release("first", "/media/signed-offer.pdf", pdf)
        digest = rehearsal_host._tree_sha256(candidate)
        self.root.chmod(0o2775)
        self.releases.chmod(0o2775)
        rows = []

        class State:
            def _operation_rows(self, _operation):
                return rows

            def _append(self, record):
                self_modes = (stat.S_IMODE(self_root.stat().st_mode), stat.S_IMODE(releases.stat().st_mode))
                if not rows:
                    assert self_modes == (0o2775, 0o2775)
                rows.append(record)

        self_root, releases = self.root, self.releases
        state = State()
        rehearsal_host._prepare_paired_pdf_directories(self.config, state, "first", candidate, digest)
        self.assertEqual(self.current.resolve(), self.old)
        self.assertEqual([stat.S_IMODE(path.stat().st_mode) for path in (self.root, self.releases)],
                         [0o2755, 0o2755])
        rehearsal_host._admit_paired_managed_pdf_candidate(self.config, candidate, digest)
        rehearsal_host._prepare_paired_pdf_directories(self.config, state, "first", candidate, digest)
        self.assertEqual(len(rows), 1)
        rehearsal_host._restore_paired_pdf_directories(self.config, state, "first", self.old)
        self.assertEqual([stat.S_IMODE(path.stat().st_mode) for path in (self.root, self.releases)],
                         [0o2775, 0o2775])

    def test_static_publish_rejects_retargeted_candidate_before_switch(self):
        url = "/media/offer.pdf"
        old_pdf = b"%PDF-1.7\nold\n%%EOF"
        old = self.release("old", url, old_pdf)
        source_sha, operation_id = "a" * 40, "paired-pdf-reject"
        source = self.root / "source"
        capture = source / ".staging193-rehearsal" / operation_id / "capture"
        capture.mkdir(parents=True)
        (source / "web/.snapshot").mkdir(parents=True)
        (source / "web/.snapshot/snapshot.json").write_text('{"snapshotId":"snap:test"}')
        (source / ".ikpk-rehearsal-ci.json").write_text(json.dumps({
            "sourceSha": source_sha, "repository": "pgorbachev/ikpk"}))
        (capture / "manifest.json").write_text("{}")
        candidate = self.release(f"{source_sha}-{operation_id}", url,
                                 b"%PDF-1.7\nretargeted\n%%EOF")
        digest = rehearsal_host._tree_sha256(candidate)
        (candidate / "release.json").write_text(json.dumps({
            "commit": source_sha, "operationId": operation_id, "snapshotId": "snap:test",
            "staticTreeSha256": digest,
        }))
        session = rehearsal_host._static_main_managed_pdf_session(self.config)
        session.write_managed_pdf_state({"version": 1, "intent": None, "committed": {
            "generation": 1, "digest": rehearsal_host._PUBLICATION_REMOTE_MODULE.tree_digest(str(old)),
            "active": [{"url": url, "sha256": hashlib.sha256(old_pdf).hexdigest(), "aliases": []}],
            "retired": [],
        }})
        self.current.unlink()
        self.current.symlink_to("releases/old")

        class State:
            def phase(self, _op): return {"phase": "cms-activated", "sourceSha": source_sha}
            def _operation_rows(self, _op):
                return [{"record": "start", "oldPair": {"configSha256": "c" * 64}}]

        config = {**self.config, "cmsHealthUrl": "http://127.0.0.1/health",
                  "siteHealthUrl": "https://ikpk.su/", "cmsUnit": "cms.service", "cmsDatabase": str(self.root / "db")}
        with patch.object(rehearsal_host, "_candidate_root", return_value=source), \
             patch.object(rehearsal_host, "_config_sha256", return_value="c" * 64), \
             patch.object(rehearsal_host, "_verify_fence"), \
             patch.object(rehearsal_host, "_production_migration_static_proof", return_value=None), \
             patch.object(rehearsal_host, "_switch_static_pointer") as switch:
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "cannot be retargeted"):
                rehearsal_host._static_publish(config, State(), rehearsal_host.argparse.Namespace(
                    operation_id=operation_id, source_sha=source_sha, browser_digest=digest))

        self.assertEqual(self.current.resolve(), old.resolve())
        switch.assert_not_called()

    def test_static_publish_commits_managed_pdf_state_after_the_pointer_switch(self):
        old_url, new_url = "/media/old-offer.pdf", "/media/new-offer.pdf"
        old_pdf, new_pdf = b"%PDF-1.7\nold\n%%EOF", b"%PDF-1.7\nnew\n%%EOF"
        old = self.release("old", old_url, old_pdf)
        self.current.unlink()
        self.current.symlink_to("releases/old")
        source_sha, operation_id = "b" * 40, "paired-pdf-switch"
        source = self.root / "source"
        capture = source / ".staging193-rehearsal" / operation_id / "capture"
        capture.mkdir(parents=True)
        (capture / "manifest.json").write_text("{}")
        (capture / "media-manifest.json").write_text(json.dumps({
            "media": [{"url": "/uploads/image.jpg"}, {"url": old_url}],
        }))
        (source / "web/.snapshot").mkdir(parents=True)
        (source / "web/.snapshot/snapshot.json").write_text('{"snapshotId":"snap:test"}')
        (source / ".ikpk-rehearsal-ci.json").write_text(json.dumps({
            "sourceSha": source_sha, "repository": "pgorbachev/ikpk"}))
        candidate = self.release(f"{source_sha}-{operation_id}", new_url, new_pdf)
        digest = rehearsal_host._tree_sha256(candidate)
        (candidate / "release.json").write_text(json.dumps({
            "commit": source_sha, "operationId": operation_id, "snapshotId": "snap:test",
            "staticTreeSha256": digest,
        }))
        cms_release = self.root / "cms-release"
        cms_release.mkdir()
        current_cms = self.root / "current-cms"
        current_cms.symlink_to("cms-release")
        uploads = self.root / "uploads"
        uploads.mkdir()
        backup_dir = self.root / "backups" / operation_id
        backup_dir.mkdir(parents=True)
        (backup_dir / "manifest.json").write_text(json.dumps({
            "databaseSha256": "e" * 64, "mediaManifestSha256": "f" * 64,
        }))
        (capture / "manifest.json").write_text(json.dumps({
            "databaseSha256": "c" * 64, "mediaManifestSha256": "d" * 64,
        }))
        session = rehearsal_host._static_main_managed_pdf_session(self.config)
        session.write_managed_pdf_state({"version": 1, "intent": None, "committed": {
            "generation": 1, "digest": rehearsal_host._PUBLICATION_REMOTE_MODULE.tree_digest(str(old)),
            "active": [{"url": old_url, "sha256": hashlib.sha256(old_pdf).hexdigest(), "aliases": []}],
            "retired": [],
        }})
        start = {"record": "start", "oldPair": {"configSha256": "d" * 64}}

        class State:
            rows = [start]
            def phase(self, _op): return {"phase": "cms-activated", "sourceSha": source_sha}
            def _operation_rows(self, _op): return self.rows
            def _append(self, value): self.rows.append(value)
            def _read_marker(self): return {}
            def accept_new_pair(self, _op, _pair): self.rows.append({"record": "new-pair-accepted"})
            def commit(self, _op): self.rows.append({"record": "committed"})

        def switch(_config, pointer, target, _allowed_root):
            pointer.unlink()
            pointer.symlink_to(Path("releases") / target.name)

        def verify_pdf(_config, committed):
            self.assertEqual(self.current.resolve(), candidate.resolve())
            self.assertEqual(committed["active"][0]["url"], new_url)
            self.assertEqual(committed["retired"], [old_url])

        config = {**self.config, "currentCms": str(current_cms), "mediaRoots": [{"path": str(uploads), "prefix": "/uploads/"}],
                  "backupRoot": str(self.root / "backups"), "siteBaseUrl": "https://ikpk.su",
                  "cmsHealthUrl": "http://127.0.0.1/health",
                  "siteHealthUrl": "https://ikpk.su/", "siteProbeUrls": [],
                  "cmsUnit": "cms.service", "cmsDatabase": str(self.root / "db")}
        with patch.object(rehearsal_host, "_candidate_root", return_value=source), \
             patch.object(rehearsal_host, "_config_sha256", return_value="d" * 64), \
             patch.object(rehearsal_host, "_verify_fence"), \
             patch.object(rehearsal_host, "_production_migration_static_proof", return_value=None), \
             patch.object(rehearsal_host, "_switch_static_pointer", side_effect=switch), \
             patch.object(rehearsal_host, "_wait_health"), \
             patch.object(rehearsal_host, "_service_pid", return_value=10), \
             patch.object(rehearsal_host, "_database_process_proof", return_value={"pid": 10}), \
             patch.object(rehearsal_host, "_cms_payload_sha256", return_value="9" * 64), \
             patch.object(rehearsal_host, "_served_release_matches", return_value={"snapshotId": "snap:test"}), \
             patch.object(rehearsal_host, "_verify_managed_pdf_serving", side_effect=verify_pdf) as probe, \
             patch.object(rehearsal_host, "run", return_value=type("Result", (), {"stdout": "200", "returncode": 0})()) as run, \
             patch.object(rehearsal_host, "_reopen"):
            result = rehearsal_host._static_publish(config, State(), rehearsal_host.argparse.Namespace(
                operation_id=operation_id, source_sha=source_sha, browser_digest=digest))

        self.assertEqual(result["phase"], "committed")
        self.assertEqual(self.current.resolve(), candidate.resolve())
        probe.assert_called_once()
        raw_media_probes = [call.args[0][-1] for call in run.call_args_list if call.args[0][0] == "/usr/bin/curl"]
        self.assertIn("https://ikpk.su/uploads/image.jpg", raw_media_probes)
        self.assertNotIn("https://ikpk.su" + old_url, raw_media_probes)
        committed = session.managed_pdf_state_value()["committed"]
        self.assertEqual(committed["active"][0]["url"], new_url)
        self.assertEqual(committed["retired"], [old_url])

    def test_paired_admission_uses_staging194_disabled_offer_policy_but_production_remains_strict(self):
        candidate = self.release("disabled-offer", "/media/payment.pdf", b"%PDF-1.7\noffer\n%%EOF")
        (candidate / ".ikpk-managed-pdfs.json").write_text(json.dumps({
            "version": 1, "offerUrl": None,
            "active": [{"url": "/media/payment.pdf",
                        "sha256": hashlib.sha256(b"%PDF-1.7\noffer\n%%EOF").hexdigest(), "aliases": []}],
        }))
        (candidate / "oplata/index.html").write_text('<label for="payment-offer"></label>')
        canonical_staging = json.loads(Path("scripts/staging193-rehearsal.json").read_text())
        staging = {**canonical_staging, "staticReleaseRoot": str(self.releases),
                   "currentStatic": str(self.current)}
        _session, admitted = rehearsal_host._paired_managed_pdf_admission(staging, candidate)
        self.assertTrue(admitted["managed"])

        canonical_production = json.loads(Path("scripts/production-paired-rehearsal.json").read_text())
        production = {**canonical_production, "staticReleaseRoot": str(self.releases),
                      "currentStatic": str(self.current)}
        with self.assertRaisesRegex(rehearsal_host.HostFailure, "signed offer URL"):
            rehearsal_host._paired_managed_pdf_admission(production, candidate)

    def test_paired_cms_update_reconciles_managed_pdf_history_before_source_admission(self):
        sha = "a" * 40
        args = rehearsal_host.argparse.Namespace(operation_id="cms-pdf-reconcile", source_sha=sha,
                                                  provenance_b64="e30=")
        config = {"profile": "production-paired", "staticReleaseRoot": str(self.releases),
                  "currentStatic": str(self.current)}
        state = type("EmptyJournal", (), {"_operation_rows": lambda self, operation_id: []})()
        with patch.object(rehearsal_host, "_reconcile_paired_managed_pdf_state") as reconcile, \
             patch.object(rehearsal_host, "_validate_paired_ci_workflows", side_effect=RuntimeError("stop")), \
             patch.object(rehearsal_host, "_trusted_cms_artifact", return_value={}), \
             patch.object(rehearsal_host, "_has_main_release_admission", return_value=True):
            with self.assertRaisesRegex(RuntimeError, "stop"):
                rehearsal_host._cms_update(config, state, args)
        reconcile.assert_called_once_with(config)

    def test_compatible_same_pdf_and_unmanaged_pair_remain_eligible_for_recovery(self):
        url = "/media/offer.pdf"
        pdf = b"%PDF-1.7\noffer\n%%EOF"
        old = self.release("old", url, pdf)
        current = self.release("same", url, pdf)
        self.current.unlink()
        self.current.symlink_to("releases/same")
        session = rehearsal_host._static_main_managed_pdf_session(self.config)
        session.write_managed_pdf_state({"version": 1, "intent": None, "committed": {
            "generation": 2, "digest": rehearsal_host._PUBLICATION_REMOTE_MODULE.tree_digest(str(current)),
            "active": [{"url": url, "sha256": hashlib.sha256(pdf).hexdigest(), "aliases": []}],
            "retired": [],
        }})
        rehearsal_host._assert_paired_automatic_rollback_pdf_compatible(self.config, current, old)
        self.current.unlink()
        self.current.symlink_to("releases/old")
        rehearsal_host._finish_paired_managed_pdf_commit(self.config, old, rehearsal_host._tree_sha256(old))
        restored = session.managed_pdf_state_value()["committed"]
        self.assertEqual(restored["active"][0]["url"], url)
        self.assertEqual(restored["retired"], [])

        # A fresh journal and two unmanaged releases keep the legacy pair eligible.
        with tempfile.TemporaryDirectory(prefix="ikpk-paired-unmanaged-") as temporary:
            root = Path(temporary)
            releases = root / "releases"
            releases.mkdir()
            old_plain, current_plain = releases / "old", releases / "current"
            old_plain.mkdir(); current_plain.mkdir()
            (old_plain / "index.html").write_text("old")
            (current_plain / "index.html").write_text("current")
            pointer = root / "current"
            pointer.symlink_to("releases/current")
            config = {"profile": "production-paired", "staticReleaseRoot": str(releases),
                      "currentStatic": str(pointer), "siteBaseUrl": "https://ikpk.su"}
            rehearsal_host._assert_paired_automatic_rollback_pdf_compatible(config, current_plain, old_plain)

    def test_paired_recovery_refuses_retired_old_pdf_before_restore_mutations(self):
        old_url = "/media/old-offer.pdf"
        new_url = "/media/new-offer.pdf"
        old_pdf = b"%PDF-1.7\nold\n%%EOF"
        new_pdf = b"%PDF-1.7\nnew\n%%EOF"
        old = self.release("old", old_url, old_pdf)
        candidate = self.release("new", new_url, new_pdf)
        self.current.unlink()
        self.current.symlink_to("releases/new")
        session = rehearsal_host._static_main_managed_pdf_session(self.config)
        state_value = {"version": 1, "intent": None, "committed": {
            "generation": 2, "digest": rehearsal_host._PUBLICATION_REMOTE_MODULE.tree_digest(str(candidate)),
            "active": [{"url": new_url, "sha256": hashlib.sha256(new_pdf).hexdigest(), "aliases": []}],
            "retired": [old_url],
        }}
        session.write_managed_pdf_state(state_value)
        database = self.root / "database.sqlite"
        database.write_bytes(b"new database")
        cms = self.root / "cms"
        cms.mkdir()
        start = {"record": "start", "operationId": "paired-op", "sourceSha": "a" * 40,
                 "oldPair": {"cmsPath": str(cms), "staticPath": str(old),
                             "staticTreeSha256": rehearsal_host._tree_sha256(old),
                             "databasePath": str(database)}}

        class State:
            rows = [start]
            def phase(self, _op): return {"phase": "cms-activated", "sourceSha": "a" * 40}
            def _is_committed(self, _op): return False
            def _is_recovered(self, _op): return False
            def _operation_rows(self, _op): return self.rows

        with patch.object(rehearsal_host, "_copy_atomic") as copy_database, \
             patch.object(rehearsal_host, "_restore_media") as restore_media, \
             patch.object(rehearsal_host, "_switch_static_pointer") as switch_static:
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "retired managed PDF"):
                rehearsal_host._recover({**self.config, "cmsDatabase": str(database), "backupRoot": str(self.root / "backups")},
                                        State(), "paired-op")

        self.assertEqual(database.read_bytes(), b"new database")
        self.assertEqual(self.current.resolve(), candidate.resolve())
        copy_database.assert_not_called()
        restore_media.assert_not_called()
        switch_static.assert_not_called()

    def test_paired_recovery_finishes_switched_retiring_candidate_instead_of_restoring_old_pair(self):
        old_url, new_url = "/media/old-offer.pdf", "/media/new-offer.pdf"
        old_pdf, new_pdf = b"%PDF-1.7\nold\n%%EOF", b"%PDF-1.7\nnew\n%%EOF"
        old = self.release("old", old_url, old_pdf)
        candidate = self.release("a" * 40 + "-paired-op", new_url, new_pdf)
        self.current.unlink()
        self.current.symlink_to(f"releases/{candidate.name}")
        session = rehearsal_host._static_main_managed_pdf_session(self.config)
        session.write_managed_pdf_state({"version": 1, "intent": None, "committed": {
            "generation": 1, "digest": rehearsal_host._PUBLICATION_REMOTE_MODULE.tree_digest(str(old)),
            "active": [{"url": old_url, "sha256": hashlib.sha256(old_pdf).hexdigest(), "aliases": []}],
            "retired": [],
        }})
        database = self.root / "database.sqlite"
        database.write_bytes(b"new database")
        start = {"record": "start", "operationId": "paired-op", "sourceSha": "a" * 40,
                 "oldPair": {"cmsPath": str(self.root / "cms"), "staticPath": str(old),
                             "staticTreeSha256": rehearsal_host._tree_sha256(old),
                             "databasePath": str(database)}}
        intent = {"record": "paired-static-switch-intent", "operationId": "paired-op",
                  "sourceSha": "a" * 40, "candidateStaticPath": str(candidate),
                  "staticTreeSha256": rehearsal_host._tree_sha256(candidate)}

        class State:
            rows = [start, intent]
            def phase(self, _op): return {"phase": "cms-activated", "sourceSha": "a" * 40}
            def _is_committed(self, _op): return False
            def _is_recovered(self, _op): return False
            def _operation_rows(self, _op): return self.rows

        config = {**self.config, "cmsDatabase": str(database), "backupRoot": str(self.root / "backups")}
        expected = {"operation_id": "paired-op", "source_sha": "a" * 40,
                    "browser_digest": intent["staticTreeSha256"]}
        with patch.object(rehearsal_host, "_static_publish", return_value={
                "operationId": "paired-op", "phase": "committed"}) as finish, \
             patch.object(rehearsal_host, "_copy_atomic") as copy_database, \
             patch.object(rehearsal_host, "_restore_media") as restore_media, \
             patch.object(rehearsal_host, "_switch_static_pointer") as switch_static:
            result = rehearsal_host._recover(config, State(), "paired-op")

        self.assertEqual(result["phase"], "committed")
        finish.assert_called_once()
        args = finish.call_args.args[2]
        self.assertEqual(vars(args), expected)
        self.assertEqual(database.read_bytes(), b"new database")
        self.assertEqual(self.current.resolve(), candidate.resolve())
        copy_database.assert_not_called()
        restore_media.assert_not_called()
        switch_static.assert_not_called()


if __name__ == "__main__":
    unittest.main()
