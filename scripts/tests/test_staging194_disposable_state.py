"""Durable backup policy cannot change at the start/marker crash boundary."""
import base64
import json
import io
import tempfile
import unittest
from argparse import Namespace
from pathlib import Path
from unittest.mock import patch

from scripts.lib import rehearsal_host as host
from scripts.lib.rehearsal_state import RehearsalRefusal, RehearsalState

SHA = 'a' * 40
PAIR = {'cmsPath': '/old/cms', 'staticPath': '/old/static'}
POLICY = 'staging-local-v1'


class DurablePolicyStateTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.state = RehearsalState(Path(temp.name))

    def start_row(self):
        return next(row for row in self.state._operation_rows('op') if row['record'] == 'start')

    def write_start(self, policy):
        self.state.begin('op', SHA, PAIR)
        rows = [json.loads(line) for line in self.state.journal_path.read_text().splitlines()]
        if policy is not None:
            rows[0]['backupPolicy'] = policy
        self.state.journal_path.write_text(''.join(json.dumps(row) + '\n' for row in rows))

    def test_start_is_durable_before_marker_and_resume_keeps_exact_policy(self):
        with patch('scripts.lib.rehearsal_state.durable_json', side_effect=OSError('power lost before marker')):
            with self.assertRaisesRegex(OSError, 'power lost'):
                self.state.begin('op', SHA, PAIR, backup_policy=POLICY)
        self.assertFalse(self.state.marker_path.exists())
        self.assertEqual(self.start_row()['backupPolicy'], POLICY)
        marker = self.state.begin('op', SHA, PAIR, backup_policy=POLICY)
        self.assertEqual(marker['operationId'], 'op')
        self.assertEqual(self.start_row()['backupPolicy'], POLICY)
        self.assertEqual(sum(r['record'] == 'start' for r in self.state._operation_rows('op')), 1)

    def test_disposable_or_legacy_mode_cannot_change_across_crash_or_resume(self):
        self.write_start(POLICY)
        for marker_present in (True, False):
            with self.subTest(marker_present=marker_present):
                if not marker_present: self.state.marker_path.unlink()
                with self.assertRaises(RehearsalRefusal):
                    self.state.begin('op', SHA, PAIR, backup_policy=None)
                self.assertEqual(self.start_row()['backupPolicy'], POLICY)
        self.state.begin('op', SHA, PAIR, backup_policy=POLICY)

    def test_legacy_record_cannot_be_upgraded_to_disposable_on_resume(self):
        self.write_start(None)
        self.state.marker_path.unlink()
        with self.assertRaises(RehearsalRefusal):
            self.state.begin('op', SHA, PAIR, backup_policy=POLICY)
        self.assertNotIn('backupPolicy', self.start_row())
        self.assertFalse(self.state.marker_path.exists())
        self.state.begin('op', SHA, PAIR, backup_policy=None)

    def test_malformed_record_never_reconstructs_marker(self):
        self.write_start('unknown-v2')
        self.state.marker_path.unlink()
        for requested in (None, POLICY, 'unknown-v2'):
            with self.subTest(requested=requested):
                with self.assertRaises(RehearsalRefusal):
                    self.state.begin('op', SHA, PAIR, backup_policy=requested)
                self.assertFalse(self.state.marker_path.exists())


class ProductionPolicyAdmissionTests(unittest.TestCase):
    def test_production_and_initial_prod_refuse_staging_local_before_source_extraction(self):
        for profile in ('production-paired', 'initial-prod'):
            with self.subTest(profile=profile), tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp); state = RehearsalState(root)
                (root / 'releases').mkdir()
                op = host.INITIAL_PROD_OPERATION_ID if profile == 'initial-prod' else 'prod-op'
                provenance = {'ref': 'refs/heads/main', 'sourceSha': SHA, 'event': 'push',
                    'headBranch': 'main', 'repository': 'pgorbachev/ikpk', 'runId': 7, 'attempt': 1}
                args = Namespace(operation_id=op, source_sha=SHA,
                    provenance_b64=base64.b64encode(json.dumps(provenance).encode()).decode(),
                    archive_sha256='b' * 64, offhost_sha256=None,
                    staging_local_backup=True, staging_local_continue=False)
                config = {'profile': profile, 'releaseRoot': str(root / 'releases')}
                with patch.object(host.sys, 'stdin', type('Input', (), {'buffer': io.BytesIO(b'archive')})()), \
                     patch.object(host, '_reconcile_paired_managed_pdf_state'), \
                     patch.object(host, '_validate_paired_ci_workflows'), \
                     patch.object(host, '_has_main_release_admission', return_value=True), \
                     patch.object(host, '_trusted_cms_artifact', return_value={'id': 1}), \
                     patch.object(host, '_extract_source_archive', side_effect=AssertionError('source extraction started')) as extract:
                    with self.assertRaisesRegex(host.HostFailure, '(?i)(policy|staging|production|profile|contract)'):
                        host._cms_update(config, state, args)
                extract.assert_not_called()
                self.assertFalse(state.marker_path.exists())
                self.assertFalse(state.journal_path.exists())


if __name__ == '__main__':
    unittest.main()
