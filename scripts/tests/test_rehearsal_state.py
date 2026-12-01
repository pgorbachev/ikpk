import multiprocessing
import sqlite3
import tempfile
import time
import unittest
from unittest.mock import patch
from pathlib import Path

from scripts.lib.rehearsal_state import RehearsalRefusal, RehearsalState, durable_json
from scripts.lib.housekeeping_journal import validate_journal_history


SOURCE_SHA = "a" * 40
OLD_PAIR = {"cmsSha": "old-cms", "staticSha": "old-static", "dbSha256": "0" * 64}
NEW_PAIR = {"cmsSha": SOURCE_SHA, "staticSha": SOURCE_SHA, "staticSha256": "1" * 64}


def hold_host_lock(root: str, ready) -> None:
    state = RehearsalState(Path(root))
    with state.lock():
        ready.set()
        time.sleep(0.3)


def confirm_fence_then_wait_for_forced_exit(root: str, ready) -> None:
    state = RehearsalState(Path(root))
    state.begin("process-loss-before-commit", SOURCE_SHA, OLD_PAIR)
    # This proves the durable state transition only. It does not control a CMS or
    # assert that an operating-system writer fence is live.
    state.confirm_fence("process-loss-before-commit", lambda: True)
    ready.set()
    time.sleep(30)


class RehearsalStateTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(prefix="ikpk-rehearsal-state-")
        self.root = Path(self.temp.name)
        self.state = RehearsalState(self.root)

    def tearDown(self) -> None:
        self.temp.cleanup()

    def test_new_operation_admission_refuses_marker_unfinished_or_reused_id(self):
        self.state.assert_new_operation_allowed("fresh", SOURCE_SHA)
        self.state.begin("active", SOURCE_SHA, OLD_PAIR)
        with self.assertRaisesRegex(RehearsalRefusal, "maintenance marker"):
            self.state.assert_new_operation_allowed("other", SOURCE_SHA)

        self.state.marker_path.unlink()
        with self.assertRaisesRegex(RehearsalRefusal, "unfinished operation"):
            self.state.assert_new_operation_allowed("other", SOURCE_SHA)

        self.state.journal_path.write_text("", encoding="utf-8")
        self.state.begin("used", SOURCE_SHA, OLD_PAIR)
        self.state.confirm_fence("used", lambda: True)
        self.state.mark_cms_activated("used")
        self.state.accept_new_pair("used", NEW_PAIR)
        self.state.commit("used")
        self.state.finalize("used", lambda: True)
        with self.assertRaisesRegex(RehearsalRefusal, "already exists"):
            self.state.assert_new_operation_allowed("used", SOURCE_SHA)

    def test_marker_replace_is_durable_and_leaves_no_partial_file(self):
        path = self.root / "marker.json"
        durable_json(path, {"phase": "old"})
        durable_json(path, {"phase": "new"})
        self.assertEqual(path.read_text().strip(), '{"phase":"new"}')
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual([p.name for p in self.root.iterdir()], ["marker.json"])

    def test_second_process_waits_for_real_flock(self):
        ready = multiprocessing.Event()
        child = multiprocessing.Process(target=hold_host_lock, args=(str(self.root), ready))
        child.start()
        try:
            self.assertTrue(ready.wait(2), "child failed to acquire flock")
            started = time.monotonic()
            self.state.begin("op-after-lock", SOURCE_SHA, OLD_PAIR)
            self.assertGreaterEqual(time.monotonic() - started, 0.20, "second operation bypassed OS lock")
            child.join(timeout=2)
            self.assertEqual(child.exitcode, 0)
        finally:
            if child.is_alive():
                child.terminate()
            child.join(timeout=2)

    def test_acquisition_failure_and_unfinished_marker_fail_closed(self):
        marker = self.state.begin("op-1", SOURCE_SHA, OLD_PAIR)
        self.assertEqual(marker["fence"], "acquiring")
        with self.assertRaisesRegex(RehearsalRefusal, "unfinished operation"):
            self.state.begin("op-2", SOURCE_SHA, OLD_PAIR)
        with self.assertRaisesRegex(RehearsalRefusal, "verified writer fence"):
            self.state.mark_cms_activated("op-1")
        with self.assertRaisesRegex(RehearsalRefusal, "not confirmed closed"):
            self.state.confirm_fence("op-1", lambda: False)
        self.state.confirm_fence("op-1", lambda: True)
        self.state.mark_cms_activated("op-1")
        self.assertEqual(self.state._read_marker()["fence"], "closed")

    def test_paired_managed_pdf_phases_remain_readable_for_incomplete_recovery(self):
        operation_id = "paired-pdf-recovery"
        self.state.begin(operation_id, SOURCE_SHA, OLD_PAIR)
        self.state.confirm_fence(operation_id, lambda: True)
        phases = [
            {"version": 1, "record": "organization-seed-admitted", "operationId": operation_id,
             "sourceSha": SOURCE_SHA, "seedSha256": "a" * 64},
            {"version": 1, "record": "paired-pdf-directory-protection", "operationKind": "paired",
             "operationId": operation_id, "sourceSha": SOURCE_SHA, "candidateDigest": "b" * 64,
             "directories": [{"device": 1, "inode": 2, "mode": 0o775},
                             {"device": 1, "inode": 3, "mode": 0o775}]},
            {"version": 1, "record": "paired-static-switch-intent", "operationKind": "paired",
             "operationId": operation_id, "sourceSha": SOURCE_SHA,
             "candidateStaticPath": "/var/www/ikpk/releases/candidate", "staticTreeSha256": "b" * 64,
             "retiredManagedPdfRoutes": ["/media/uploads/old.pdf"]},
            {"version": 1, "record": "paired-static-switched", "operationKind": "paired",
             "operationId": operation_id, "sourceSha": SOURCE_SHA,
             "candidateStaticPath": "/var/www/ikpk/releases/candidate", "staticTreeSha256": "b" * 64,
             "retiredManagedPdfRoutes": ["/media/uploads/old.pdf"]},
        ]
        for row in phases:
            self.state._append(row)

        rows = self.state.read_journal_for_cleanup()
        self.assertEqual([row["record"] for row in rows[-4:]], [row["record"] for row in phases])
        self.assertEqual(self.state.phase(operation_id)["phase"], "fenced")

    def test_paired_managed_pdf_known_record_requires_paired_operation_kind(self):
        self.state.begin("wrong-paired-kind", SOURCE_SHA, OLD_PAIR)
        self.state._append({"version": 1, "record": "paired-static-switch-intent",
                            "operationKind": "static-main", "operationId": "wrong-paired-kind",
                            "sourceSha": SOURCE_SHA, "candidateStaticPath": "/releases/candidate",
                            "staticTreeSha256": "b" * 64, "retiredManagedPdfRoutes": []})
        with self.assertRaisesRegex(RehearsalRefusal, "unknown phase"):
            self.state.read_journal_for_cleanup()

    def test_paired_managed_pdf_history_validates_admitted_seed_and_switch(self):
        new_pair = {"sourceSha": SOURCE_SHA, "cmsSha": SOURCE_SHA, "staticSha": SOURCE_SHA,
                    "cmsPayloadSha256": "b" * 64, "staticTreeSha256": "b" * 64,
                    "cmsDatabaseSha256": "d" * 64, "cmsMediaManifestSha256": "e" * 64,
                    "cmsCaptureBundleSha256": "f" * 64, "oldDatabaseSha256": "1" * 64,
                    "oldMediaManifestSha256": "2" * 64, "configSha256": "3" * 64,
                    "snapshotId": "snap:" + "4" * 64,
                    "cmsDatabaseProof": {"pid": 1, "device": 1, "inode": 1, "database": "/var/lib/cms.db"}}
        start = {"version": 1, "record": "start", "operationId": "paired-complete",
                 "sourceSha": SOURCE_SHA,
                 "oldPair": {"cmsPath": "/releases/old-cms", "staticPath": "/releases/old-static",
                             "staticTreeSha256": "5" * 64}}
        rows = [start,
                {"version": 1, "record": "organization-seed-admitted", "operationId": "paired-complete",
                 "sourceSha": SOURCE_SHA, "seedSha256": "a" * 64},
                {"version": 1, "record": "paired-pdf-directory-protection", "operationKind": "paired",
                 "operationId": "paired-complete", "candidateDigest": "b" * 64,
                 "directories": [{"device": 1, "inode": 2, "mode": 0o775},
                                 {"device": 1, "inode": 3, "mode": 0o775}]},
                {"version": 1, "record": "paired-static-switch-intent", "operationKind": "paired",
                 "operationId": "paired-complete", "sourceSha": SOURCE_SHA,
                 "candidateStaticPath": "/releases/candidate", "staticTreeSha256": "b" * 64,
                 "retiredManagedPdfRoutes": ["/media/uploads/old.pdf"]},
                {"version": 1, "record": "paired-static-switched", "operationKind": "paired",
                 "operationId": "paired-complete", "sourceSha": SOURCE_SHA,
                 "candidateStaticPath": "/releases/candidate", "staticTreeSha256": "b" * 64,
                 "retiredManagedPdfRoutes": ["/media/uploads/old.pdf"]},
                {"version": 1, "record": "new-bundle", "operationId": "paired-complete",
                 "sourceSha": SOURCE_SHA, "newPair": new_pair},
                {"version": 1, "record": "paired-static-switched", "operationKind": "paired",
                 "operationId": "paired-complete", "sourceSha": SOURCE_SHA,
                 "candidateStaticPath": "/releases/candidate", "staticTreeSha256": "b" * 64,
                 "retiredManagedPdfRoutes": ["/media/uploads/old.pdf"]},
                {"version": 1, "record": "committed", "operationId": "paired-complete",
                 "sourceSha": SOURCE_SHA}]

        self.assertEqual(validate_journal_history(rows), {"/releases/old-cms", "/releases/old-static"})
        bad_kind = [dict(row) for row in rows]
        bad_kind[2]["operationKind"] = "static-main"
        with self.assertRaisesRegex(ValueError, "paired operation kind"):
            validate_journal_history(bad_kind)
        no_bundle = rows[:5] + rows[6:]
        with self.assertRaisesRegex(ValueError, "invalid paired sequence"):
            validate_journal_history(no_bundle)
        mismatched_bundle = list(rows)
        mismatched_bundle[5] = {**rows[5], "newPair": {**new_pair, "staticTreeSha256": "f" * 64}}
        with self.assertRaisesRegex(ValueError, "switch|bundle"):
            validate_journal_history(mismatched_bundle)
        unobserved_switch = rows[:4] + [rows[5], rows[7]]
        with self.assertRaisesRegex(ValueError, "switch|bundle"):
            validate_journal_history(unobserved_switch)
        late_intent = [rows[0], rows[5], rows[3], rows[4], rows[7]]
        with self.assertRaisesRegex(ValueError, "invalid paired sequence"):
            validate_journal_history(late_intent)

    def test_paired_recovery_tail_after_switch_intent_and_switched_retry_is_valid(self):
        op = "paired-recovery-tail"
        rows = [
            {"version": 1, "record": "start", "operationId": op, "sourceSha": SOURCE_SHA,
             "oldPair": {"cmsPath": "/releases/old-cms", "staticPath": "/releases/old-static",
                         "staticTreeSha256": "5" * 64}},
            {"version": 1, "record": "paired-static-switch-intent", "operationKind": "paired",
             "operationId": op, "sourceSha": SOURCE_SHA,
             "candidateStaticPath": "/releases/candidate", "staticTreeSha256": "b" * 64,
             "retiredManagedPdfRoutes": ["/media/uploads/old.pdf"]},
            {"version": 1, "record": "paired-static-switched", "operationKind": "paired",
             "operationId": op, "sourceSha": SOURCE_SHA,
             "candidateStaticPath": "/releases/candidate", "staticTreeSha256": "b" * 64,
             "retiredManagedPdfRoutes": ["/media/uploads/old.pdf"]},
            {"version": 1, "record": "paired-static-switched", "operationKind": "paired",
             "operationId": op, "sourceSha": SOURCE_SHA,
             "candidateStaticPath": "/releases/candidate", "staticTreeSha256": "b" * 64,
             "retiredManagedPdfRoutes": ["/media/uploads/old.pdf"]},
            {"version": 1, "record": "historical-cohort-baseline", "operationId": op,
             "sourceSha": SOURCE_SHA, "previousManifest": None},
            {"version": 1, "record": "historical-cohort-restored", "operationId": op,
             "sourceSha": SOURCE_SHA, "manifest": None, "databaseSha256": "d" * 64,
             "database": {"device": 1, "inode": 2, "path": "/var/lib/cms.sqlite"}},
            {"version": 1, "record": "recovered", "operationId": op, "sourceSha": SOURCE_SHA},
        ]

        self.assertEqual(validate_journal_history(rows), {"/releases/old-cms", "/releases/old-static"})

    def test_unknown_journal_phase_stays_fail_closed(self):
        self.state.begin("unknown-phase", SOURCE_SHA, OLD_PAIR)
        self.state._append({"version": 1, "record": "future-unreviewed-phase", "operationId": "unknown-phase",
                            "sourceSha": SOURCE_SHA})
        with self.assertRaisesRegex(RehearsalRefusal, "unknown phase"):
            self.state.read_journal_for_cleanup()

    def test_start_journal_binds_ci_cms_artifact_identity(self):
        artifact = {"artifactId": 42, "runId": 7, "attempt": 2,
                    "archiveSha256": "b" * 64, "payloadSha256": "c" * 64}
        self.state.begin("paired-artifact", SOURCE_SHA, OLD_PAIR, cms_artifact=artifact)
        self.assertEqual(self.state._operation_rows("paired-artifact")[0]["cmsArtifact"], artifact)
        with self.assertRaisesRegex(RehearsalRefusal, "artifact identity differs"):
            self.state.begin("paired-artifact", SOURCE_SHA, OLD_PAIR,
                             cms_artifact={**artifact, "payloadSha256": "d" * 64})

    def test_start_journal_binds_exact_host_helper_run_attempt_and_both_digests(self):
        cms_artifact = {"artifactId": 42, "runId": 7, "attempt": 2,
                        "archiveSha256": "b" * 64, "payloadSha256": "c" * 64}
        helper = {"artifactId": 43, "runId": 7, "attempt": 2,
                  "archiveSha256": "d" * 64, "payloadSha256": "e" * 64}
        helper_identity = "f" * 64
        self.state.begin("paired-helper", SOURCE_SHA, OLD_PAIR, cms_artifact=cms_artifact,
                         host_helper_artifact=helper, host_helper_identity=helper_identity)
        start = self.state._operation_rows("paired-helper")[0]
        self.assertEqual(start["cmsArtifact"], cms_artifact)
        self.assertEqual(start["hostHelperArtifact"], helper)
        self.assertEqual(start["hostHelperRuntimeIdentity"], helper_identity)
        self.state.begin("paired-helper", SOURCE_SHA, OLD_PAIR, cms_artifact=cms_artifact,
                         host_helper_artifact=helper, host_helper_identity=helper_identity)
        with self.assertRaisesRegex(RehearsalRefusal, "host helper artifact identity differs"):
            self.state.begin("paired-helper", SOURCE_SHA, OLD_PAIR, cms_artifact=cms_artifact,
                             host_helper_artifact={**helper, "attempt": 1})
        with self.assertRaisesRegex(RehearsalRefusal, "host helper runtime identity differs"):
            self.state.begin("paired-helper", SOURCE_SHA, OLD_PAIR, cms_artifact=cms_artifact,
                             host_helper_artifact=helper, host_helper_identity="a" * 64)
        self.state.confirm_fence("paired-helper", lambda: True)
        self.state.recover("paired-helper", lambda: True, lambda: True)
        rows = self.state._operation_rows("paired-helper")
        self.assertEqual(rows[0]["hostHelperArtifact"], helper)
        self.assertEqual(rows[0]["hostHelperRuntimeIdentity"], helper_identity)
        self.assertEqual([row["record"] for row in rows], ["start", "recovered"])

    def test_interrupted_start_reconstructs_acquiring_marker_for_explicit_recovery(self):
        self.state._append({"version": 1, "record": "start", "operationId": "op-crash-start",
                            "sourceSha": SOURCE_SHA, "oldPair": OLD_PAIR})
        marker = self.state.begin("op-crash-start", SOURCE_SHA, OLD_PAIR)
        self.assertEqual(marker["fence"], "acquiring")
        with self.assertRaisesRegex(RehearsalRefusal, "another source SHA"):
            self.state.begin("op-crash-start", "b" * 40, OLD_PAIR)
        with self.assertRaisesRegex(RehearsalRefusal, "unfinished operation"):
            self.state.begin("op-new", SOURCE_SHA, OLD_PAIR)
        self.state.confirm_fence("op-crash-start", lambda: True)
        self.state.recover("op-crash-start", lambda: True, lambda: True)
        self.assertFalse(self.state.marker_path.exists())

    def test_confirmed_state_fence_survives_forced_process_loss_until_recovery(self):
        """The process-loss fixture covers RehearsalState, not the live CMS fence."""
        ready = multiprocessing.Event()
        child = multiprocessing.Process(target=confirm_fence_then_wait_for_forced_exit,
                                        args=(str(self.root), ready))
        child.start()
        try:
            self.assertTrue(ready.wait(5), "child did not durably confirm the state fence")
            self.assertTrue(child.is_alive(), "child exited before forced process loss")
            child.kill()
            child.join(timeout=5)
            self.assertFalse(child.is_alive(), "child survived forced process loss")
            self.assertNotEqual(child.exitcode, 0, "child must be terminated before operation commit")

            # A fresh object models a later host command after the owning process is gone.
            state = RehearsalState(self.root)
            marker = state._read_marker()
            self.assertEqual(marker["operationId"], "process-loss-before-commit")
            self.assertEqual(marker["fence"], "closed")
            rows = state._operation_rows("process-loss-before-commit")
            self.assertEqual([row["record"] for row in rows], ["start"])
            self.assertEqual(state.phase("process-loss-before-commit")["phase"], "fenced")

            with self.assertRaisesRegex(RehearsalRefusal, "maintenance marker"):
                state.assert_new_operation_allowed("new-before-recovery", SOURCE_SHA)
            with self.assertRaisesRegex(RehearsalRefusal, "unfinished operation owns"):
                state.begin("new-before-recovery", SOURCE_SHA, OLD_PAIR)
            # The host command commits only after CMS activation and accepted static
            # bundle evidence; those system checks are outside this state-store fixture.
            with self.assertRaisesRegex(RehearsalRefusal, "writers may reopen only after global commit"):
                state.finalize("process-loss-before-commit", lambda: True)

            recovery_checks = []
            state.recover("process-loss-before-commit",
                          lambda: recovery_checks.append("old-pair-verified") or True,
                          lambda: recovery_checks.append("old-writers-reopened") or True)
            self.assertEqual(recovery_checks, ["old-pair-verified", "old-writers-reopened"])
            self.assertFalse(state.marker_path.exists())
            self.assertEqual(state.phase("process-loss-before-commit")["phase"], "recovered")
            self.assertEqual([row["record"] for row in state._operation_rows("process-loss-before-commit")],
                             ["start", "recovered"])
            state.assert_new_operation_allowed("new-after-recovery", "b" * 40)
        finally:
            if child.is_alive():
                child.kill()
            child.join(timeout=5)

    def test_append_only_three_record_success_and_commit_restore_boundary(self):
        self.state.begin("op-1", SOURCE_SHA, OLD_PAIR)
        self.state.confirm_fence("op-1", lambda: True)
        self.state.mark_cms_activated("op-1")
        with self.assertRaisesRegex(RehearsalRefusal, "accepted CMS"):
            self.state.commit("op-1")
        self.state.accept_new_pair("op-1", NEW_PAIR)
        committed = self.state.commit("op-1")
        self.assertTrue(committed["committed"])
        rows = [__import__("json").loads(line) for line in self.state.journal_path.read_text().splitlines()]
        self.assertEqual([row["record"] for row in rows], ["start", "new-bundle", "committed"])
        self.assertEqual(rows[0]["oldPair"], OLD_PAIR)
        self.assertEqual(rows[1]["newPair"], NEW_PAIR)
        with self.assertRaisesRegex(RehearsalRefusal, "terminal journal record"):
            self.state.require_restore_allowed("op-1")
        with self.assertRaisesRegex(RehearsalRefusal, "reopen is not verified"):
            self.state.finalize("op-1", lambda: False)
        self.state.finalize("op-1", lambda: True)
        self.assertFalse(self.state.marker_path.exists())
        self.assertEqual(self.state.phase("op-1")["phase"], "committed")
        self.assertEqual(self.state.finalize("op-1", lambda: True)["phase"], "committed")

    def test_journal_commit_is_authoritative_if_marker_replace_crashes(self):
        self.state.begin("op-commit-window", SOURCE_SHA, OLD_PAIR)
        self.state.confirm_fence("op-commit-window", lambda: True)
        self.state.mark_cms_activated("op-commit-window")
        self.state.accept_new_pair("op-commit-window", NEW_PAIR)
        with patch("scripts.lib.rehearsal_state.durable_json", side_effect=OSError("simulated power loss")):
            with self.assertRaisesRegex(OSError, "simulated power loss"):
                self.state.commit("op-commit-window")
        marker = self.state._read_marker()
        self.assertFalse(marker["committed"], "fixture must represent the crash window")
        self.assertIn('"record":"committed"', self.state.journal_path.read_text())
        with self.assertRaisesRegex(RehearsalRefusal, "terminal journal record"):
            self.state.require_restore_allowed("op-commit-window")
        with self.assertRaisesRegex(RehearsalRefusal, "after global commit"):
            self.state.recover("op-commit-window", lambda: True, lambda: True)
        with self.assertRaisesRegex(RehearsalRefusal, "terminal operation"):
            self.state.commit("op-commit-window")
        self.assertTrue(self.state.marker_path.exists())
        self.state.finalize("op-commit-window", lambda: True)
        self.assertFalse(self.state.marker_path.exists())
        rows = [__import__("json").loads(line) for line in self.state.journal_path.read_text().splitlines()]
        self.assertEqual([row["record"] for row in rows].count("committed"), 1)

    def test_static_failure_stays_fenced_and_explicit_recovery_is_recorded(self):
        self.state.begin("op-1", SOURCE_SHA, OLD_PAIR)
        self.state.confirm_fence("op-1", lambda: True)
        self.state.mark_cms_activated("op-1")
        with self.assertRaisesRegex(RehearsalRefusal, "accepted CMS"):
            self.state.commit("op-1")
        self.assertEqual(self.state._read_marker()["fence"], "closed")
        self.state.recover("op-1", lambda: True, lambda: True)
        rows = [__import__("json").loads(line) for line in self.state.journal_path.read_text().splitlines()]
        self.assertEqual([row["record"] for row in rows], ["start", "recovered"])
        self.assertFalse(self.state.marker_path.exists())

    def test_recovery_terminal_is_durable_before_reopen_and_retry_never_restores_again(self):
        self.state.begin("op-recover-window", SOURCE_SHA, OLD_PAIR)
        self.state.confirm_fence("op-recover-window", lambda: True)
        with self.assertRaisesRegex(RehearsalRefusal, "reopen is not verified"):
            self.state.recover("op-recover-window", lambda: True, lambda: False)
        rows = [__import__("json").loads(line) for line in self.state.journal_path.read_text().splitlines()]
        self.assertEqual([row["record"] for row in rows], ["start", "recovered"])
        self.assertTrue(self.state.marker_path.exists())
        with self.assertRaisesRegex(RehearsalRefusal, "terminal journal record"):
            self.state.require_restore_allowed("op-recover-window")
        restore_attempts = []
        result = self.state.recover("op-recover-window", lambda: restore_attempts.append(True) or False, lambda: True)
        self.assertEqual(result["phase"], "recovered")
        self.assertEqual(restore_attempts, [], "terminal retry must not evaluate DB restore proof")
        self.assertFalse(self.state.marker_path.exists())
        rows = [__import__("json").loads(line) for line in self.state.journal_path.read_text().splitlines()]
        self.assertEqual([row["record"] for row in rows].count("recovered"), 1)

    def test_terminal_operation_cannot_commit_or_reopen_while_another_operation_owns_marker(self):
        self.state.begin("op-terminal-a", SOURCE_SHA, OLD_PAIR)
        self.state.confirm_fence("op-terminal-a", lambda: True)
        with self.assertRaisesRegex(RehearsalRefusal, "reopen is not verified"):
            self.state.recover("op-terminal-a", lambda: True, lambda: False)
        self.state.recover("op-terminal-a", lambda: False, lambda: True)
        self.state.begin("op-terminal-b", "b" * 40, OLD_PAIR)
        effects = []
        with self.assertRaisesRegex(RehearsalRefusal, "maintenance marker"):
            self.state.recover("op-terminal-a", lambda: True, lambda: effects.append("reopen") or True)
        self.assertEqual(effects, [])
        with self.assertRaises(RehearsalRefusal):
            self.state.commit("op-terminal-a")

    def test_short_journal_writes_are_completed_and_incomplete_tail_is_repaired(self):
        os_module = __import__("os")
        original_write = os_module.write

        def short_write(fd, payload):
            return original_write(fd, payload[:7])

        with patch("scripts.lib.rehearsal_state.os.write", side_effect=short_write):
            self.state._append({"version": 1, "record": "start", "operationId": "op-short",
                                "sourceSha": SOURCE_SHA, "oldPair": OLD_PAIR})
        self.assertEqual(self.state._operation_rows("op-short")[0]["record"], "start")
        with self.state.journal_path.open("ab") as journal:
            journal.write(b'{"version":1,"record":"recovered"')
            journal.flush()
        self.assertEqual(self.state._operation_rows("op-short")[0]["record"], "start")
        self.assertTrue(self.state.journal_path.read_bytes().endswith(b"\n"))
        self.assertEqual(len(self.state._journal()), 1)

    def test_same_operation_cannot_change_source_sha(self):
        self.state.begin("op-1", SOURCE_SHA, OLD_PAIR)
        with self.assertRaisesRegex(RehearsalRefusal, "another source SHA"):
            self.state.begin("op-1", "b" * 40, OLD_PAIR)

    def test_unfinished_static_main_journal_blocks_cms_and_new_static_operations_until_recovered(self):
        self.state._append({"version": 1, "record": "static-main-start", "operationKind": "static-main",
                            "operationId": "static-op", "sourceSha": SOURCE_SHA})
        with self.assertRaisesRegex(RehearsalRefusal, "unfinished operation"):
            self.state.assert_new_operation_allowed("cms-op", "b" * 40)
        with self.assertRaisesRegex(RehearsalRefusal, "unfinished operation"):
            self.state.begin("cms-op", "b" * 40, OLD_PAIR)
        self.assertFalse(self.state.marker_path.exists())
        self.state._append({"version": 1, "record": "static-main-recovered", "operationKind": "static-main",
                            "operationId": "static-op", "sourceSha": SOURCE_SHA})
        self.state.assert_new_operation_allowed("cms-op", "b" * 40)

    def test_committed_static_rollback_intent_blocks_new_operations_until_completed(self):
        self.state._append({"version": 1, "record": "static-main-start", "operationKind": "static-main",
                            "operationId": "static-op", "sourceSha": SOURCE_SHA})
        self.state._append({"version": 1, "record": "static-main-committed", "operationKind": "static-main",
                            "operationId": "static-op", "sourceSha": SOURCE_SHA})
        self.state.assert_new_operation_allowed("cms-op", "b" * 40)
        self.state._append({"version": 1, "record": "static-main-rollback-intent", "operationKind": "static-main",
                            "operationId": "static-op", "sourceSha": SOURCE_SHA})
        with self.assertRaisesRegex(RehearsalRefusal, "unfinished operation"):
            self.state.assert_new_operation_allowed("cms-op", "b" * 40)
        with self.assertRaisesRegex(RehearsalRefusal, "unfinished operation"):
            self.state.begin("cms-op", "b" * 40, OLD_PAIR)
        self.assertFalse(self.state.marker_path.exists())
        self.state._append({"version": 1, "record": "static-main-rollback-completed",
                            "operationKind": "static-main", "operationId": "static-op",
                            "sourceSha": SOURCE_SHA})
        self.state.assert_new_operation_allowed("cms-op", "b" * 40)

    def test_real_sqlite_wal_checkpoint_and_backup_preserve_data(self):
        source_path = self.root / "live.db"
        backup_path = self.root / "backup.db"
        live = sqlite3.connect(source_path)
        try:
            self.assertEqual(live.execute("PRAGMA journal_mode=WAL").fetchone()[0].lower(), "wal")
            live.execute("CREATE TABLE content (id INTEGER PRIMARY KEY, body TEXT NOT NULL)")
            live.execute("INSERT INTO content(body) VALUES ('accepted editor write')")
            live.commit()
            self.assertEqual(live.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0], 0)
            backup = sqlite3.connect(backup_path)
            try:
                live.backup(backup)
            finally:
                backup.close()
        finally:
            live.close()
        readonly = sqlite3.connect(backup_path)
        try:
            self.assertEqual(readonly.execute("PRAGMA integrity_check").fetchone()[0], "ok")
            self.assertEqual(readonly.execute("SELECT body FROM content").fetchone()[0], "accepted editor write")
        finally:
            readonly.close()
        self.assertGreater(backup_path.stat().st_size, 0)


if __name__ == "__main__":
    unittest.main()
