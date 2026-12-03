"""Exercise the host CMS entry point through real journal, fence state and backup."""
import base64
import getpass
import hashlib
import io
import json
import shutil
import sqlite3
import subprocess
import tempfile
import tarfile
import unittest
from argparse import Namespace
from contextlib import ExitStack, nullcontext
from pathlib import Path
from unittest.mock import patch

from scripts.lib import rehearsal_host as host
from scripts.lib import rehearsal_state as state_module
from scripts.lib.rehearsal_state import RehearsalRefusal, RehearsalState

SHA = 'a' * 40


class StopAtMigration(Exception):
    pass


class DisposableCmsUpdateTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        for name in ('state', 'releases', 'backups', 'uploads'):
            (self.root / name).mkdir()
        database = self.root / 'live.sqlite'
        with sqlite3.connect(database) as db:
            db.execute('CREATE TABLE content (body TEXT)')
            db.execute("INSERT INTO content VALUES ('before')")
        (self.root / 'uploads/photo.jpg').write_bytes(b'old media')
        self.state = RehearsalState(self.root / 'state')
        self.operation_id = 'disposable-update'
        self.archive = b'admitted source archive'
        self.source = self.root / 'releases' / (SHA + '-' + self.operation_id)
        self.old_pair = {'cmsPath': str(self.root / 'old-cms'), 'staticPath': str(self.root / 'old-site'),
                         'cmsSourceEnvironment': {}}
        self.provenance = {'sourceSha': SHA, 'runId': 7, 'attempt': 1}
        self.args = Namespace(operation_id=self.operation_id, source_sha=SHA,
            provenance_b64=base64.b64encode(json.dumps(self.provenance).encode()).decode(),
            archive_sha256=hashlib.sha256(self.archive).hexdigest(), offhost_sha256=None,
            staging_local_backup=True, staging_local_continue=False)
        self.config = {'profile': 'staging194', 'stateDir': str(self.root / 'state'),
            'releaseRoot': str(self.root / 'releases'),
            'backupRoot': str(self.root / 'backups'), 'cmsDatabase': str(database),
            'cmsUser': getpass.getuser(), 'writerUnits': ['cms.service'],
            'mediaRoots': [{'path': str(self.root / 'uploads'), 'prefix': '/uploads/'}]}
        self.marker_starts = []
        self.backup_calls = 0
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(patch.object(host.sys, 'stdin', type('Input', (), {'buffer': io.BytesIO(self.archive)})()))
        for name in ('_reconcile_paired_managed_pdf_state', '_validate_paired_ci_workflows',
                     '_prepare_cms_candidate', '_validate_prepared_cms_candidate',
                     '_pre_fence_staging194_process', '_assert_site_refresh_idle',
                     '_write_site_publication_marker', '_set_flag', '_write_gate',
                     '_verify_site_refresh_idle', '_stop_writers', '_verify_fence',
                     '_record_fenced_baseline', '_assert_no_database_handles', '_preflight_staging194_source'):
            self.stack.enter_context(patch.object(host, name))
        self.stack.enter_context(patch.object(host, '_trusted_cms_artifact', return_value={'id': 42}))
        self.stack.enter_context(patch.object(host, '_extract_source_archive', return_value=self.source))
        self.stack.enter_context(patch.object(host, '_old_pair', return_value=self.old_pair))
        self.stack.enter_context(patch.object(host, 'run', return_value=subprocess.CompletedProcess([], 3, '', '')))
        original_marker = state_module.durable_json
        def observe_marker(path, value):
            if path == self.state.marker_path and not path.exists():
                rows = self.state._operation_rows(self.operation_id)
                self.marker_starts.append(next(r for r in rows if r['record'] == 'start').copy())
            return original_marker(path, value)
        self.stack.enter_context(patch.object(state_module, 'durable_json', side_effect=observe_marker))
        original_backup = host._backup
        def backup(config, operation_id):
            self.backup_calls += 1
            self.assertEqual(self.state._read_marker()['fence'], 'closed')
            return original_backup(config, operation_id)
        self.stack.enter_context(patch.object(host, '_backup', side_effect=backup))

    def first(self):
        return host._cms_update(self.config, self.state, self.args)

    def test_canonical_profileless_staging_config_still_starts_disposable(self):
        canonical = json.loads((Path(__file__).resolve().parents[2] / 'scripts/staging193-rehearsal.json').read_text())
        self.assertNotIn('profile', canonical)
        self.config.pop('profile')
        result = self.first()
        self.assertEqual(self.marker_starts[0]['backupPolicy'], 'staging-local-v1')
        self.assertTrue(result['disposableContinuationRequired'])
        self.assertTrue(any(row['record'] == 'staging-local-backup-sealed'
                            for row in self.state._operation_rows(self.operation_id)))

    def test_start_policy_is_durable_before_the_marker(self):
        self.first()
        self.assertEqual(len(self.marker_starts), 1)
        self.assertEqual(self.marker_starts[0]['backupPolicy'], 'staging-local-v1')
        self.assertEqual(self.marker_starts[0]['operationId'], self.operation_id)

    def test_fenced_response_follows_real_backup_and_journal_seal_without_offhost_claim(self):
        response = self.first()
        self.assertEqual(response['phase'], 'fenced')
        self.assertTrue(response['disposableContinuationRequired'])
        self.assertNotIn('offhostBackupRequired', response)
        self.assertNotIn('offhostSha256', response)
        self.assertEqual(self.backup_calls, 1)
        backup = self.root / 'backups' / self.operation_id
        rows = self.state._operation_rows(self.operation_id)
        seal = [row for row in rows if row['record'] == 'staging-local-backup-sealed']
        self.assertEqual(len(seal), 1)
        self.assertEqual(seal[0]['operationId'], self.operation_id)
        self.assertEqual(seal[0]['sourceSha'], SHA)
        self.assertEqual(seal[0]['archiveSha256'], hashlib.sha256((backup / 'backup.tar').read_bytes()).hexdigest())
        self.assertEqual(seal[0]['manifestSha256'], hashlib.sha256((backup / 'manifest.json').read_bytes()).hexdigest())

    def test_dispatch_resumes_recorded_local_start_when_marker_is_missing(self):
        # Reconstruct the exact start/marker crash boundary: source is already
        # prepared, start is durable, but fencing and local backup have not run.
        self.first()
        rows = [json.loads(line) for line in self.state.journal_path.read_text().splitlines()]
        start = next(row for row in rows if row['record'] == 'start')
        start['backupPolicy'] = 'staging-local-v1'
        self.state.journal_path.write_text(json.dumps(start) + '\n')
        self.state.marker_path.unlink()
        shutil.rmtree(self.root / 'backups' / self.operation_id)
        self.args.profile = 'staging194'; self.args.action = 'cms-update'
        self.args.staging_local_continue = False
        with patch.object(host.os, 'geteuid', return_value=0), \
             patch.object(host, '_root_config', return_value=self.config), \
             patch.object(host, '_configure_profile_temp'), \
             patch.object(host, '_destination_publication_lock', return_value=nullcontext()), \
             patch.object(host, '_read_site_publication_marker', return_value=None), \
             patch.object(host, '_assert_site_publication_admission'), \
             patch.object(host, '_extract_source_archive', side_effect=AssertionError('re-extracted source')), \
             patch.object(host, '_prepare_cms_candidate', side_effect=AssertionError('re-prepared source')):
            result = host.dispatch(self.args)
        self.assertEqual(result['phase'], 'fenced')
        self.assertTrue(result['disposableContinuationRequired'])
        self.assertEqual(len([r for r in self.state._operation_rows(self.operation_id)
                              if r['record'] == 'start']), 1)
        self.assertEqual(self.state._read_marker()['operationId'], self.operation_id)
        self.assertTrue(any(r['record'] == 'staging-local-backup-sealed'
                            for r in self.state._operation_rows(self.operation_id)))
        self.assertEqual(self.backup_calls, 2)

    def prepare_proof_gap(self):
        # Begin from a real prepared fixture, then reconstruct the precise
        # crash before marker and proof admission, with real source-bound proof.
        self.first()
        rows = [json.loads(line) for line in self.state.journal_path.read_text().splitlines()]
        start = next(row for row in rows if row['record'] == 'start')
        start['backupPolicy'] = 'staging-local-v1'
        self.state.journal_path.write_text(json.dumps(start) + '\n')
        self.state.marker_path.unlink()
        shutil.rmtree(self.root / 'backups' / self.operation_id)
        files = {name: b'proof source' for name in host.SEMINAR_PROOF_REQUIRED}
        files['web/src/proof-page.astro'] = b'proof page'
        proof = io.BytesIO()
        with tarfile.open(fileobj=proof, mode='w') as archive:
            for name, payload in files.items():
                file = self.source / name; file.parent.mkdir(parents=True, exist_ok=True); file.write_bytes(payload)
                member = tarfile.TarInfo(name); member.mode = 0o644; member.size = len(payload)
                archive.addfile(member, io.BytesIO(payload))
        payload = proof.getvalue()
        (self.source / '.ikpk-seminar-proof.tar.gz').write_bytes(payload)
        evidence = {'sourceSha': SHA, 'payloadSha256': hashlib.sha256(payload).hexdigest()}
        provenance = {**self.provenance, 'seminarProofArtifact': evidence}
        self.args.provenance_b64 = base64.b64encode(json.dumps(provenance).encode()).decode()
        self.args.profile = 'staging194'; self.args.action = 'cms-update'
        self.args.staging_local_continue = False
        return evidence

    def dispatch_gap(self):
        with patch.object(host.os, 'geteuid', return_value=0), \
             patch.object(host, '_root_config', return_value=self.config), \
             patch.object(host, '_configure_profile_temp'), \
             patch.object(host, '_destination_publication_lock', return_value=nullcontext()), \
             patch.object(host, '_read_site_publication_marker', return_value=None), \
             patch.object(host, '_assert_site_publication_admission'), \
             patch.object(host, '_extract_source_archive', side_effect=AssertionError('re-extracted source')), \
             patch.object(host, '_prepare_cms_candidate', side_effect=AssertionError('re-prepared source')):
            return host.dispatch(self.args)

    def test_marker_gap_accepts_valid_source_bound_proof_once_via_dispatch(self):
        proof = self.prepare_proof_gap()
        result = self.dispatch_gap()
        self.assertEqual(result['phase'], 'fenced')
        self.assertTrue(result['disposableContinuationRequired'])
        records = [row for row in self.state._operation_rows(self.operation_id)
                   if row['record'] == 'seminar-proof-admitted']
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]['proof'], proof)
        self.assertEqual(records[0]['sourceSha'], SHA)
        self.dispatch_gap()
        self.assertEqual(sum(r['record'] == 'seminar-proof-admitted'
                             for r in self.state._operation_rows(self.operation_id)), 1)

    def test_marker_gap_refuses_changed_proof_bytes_before_fence(self):
        self.prepare_proof_gap()
        (self.source / '.ikpk-seminar-proof.tar.gz').write_bytes(b'different proof')
        with self.assertRaises((host.HostFailure, RehearsalRefusal)):
            self.dispatch_gap()
        self.assertFalse(self.state.marker_path.exists())
        self.assertFalse(any(r['record'] == 'seminar-proof-admitted'
                             for r in self.state._operation_rows(self.operation_id)))

    def install_gap_marker(self, *, fenced=False):
        self.state.marker_path.write_text(json.dumps({'version': 1, 'operationId': self.operation_id,
            'sourceSha': SHA, 'fence': 'closed' if fenced else 'acquiring',
            'newPairAccepted': False, 'committed': False}))

    def assert_proof_admitted_once(self, proof):
        result = self.dispatch_gap()
        self.assertEqual(result['phase'], 'fenced')
        self.assertTrue(result['disposableContinuationRequired'])
        admissions = [r for r in self.state._operation_rows(self.operation_id)
                      if r['record'] == 'seminar-proof-admitted']
        self.assertEqual(len(admissions), 1)
        self.assertEqual(admissions[0]['proof'], proof)

    def test_marker_before_proof_admission_accepts_valid_proof(self):
        proof = self.prepare_proof_gap()
        self.install_gap_marker()
        self.assert_proof_admitted_once(proof)

    def test_fenced_baseline_before_proof_admission_accepts_valid_proof(self):
        proof = self.prepare_proof_gap()
        self.install_gap_marker(fenced=True)
        self.state._append({'version': 1, 'record': 'fenced-baseline',
            'operationId': self.operation_id, 'sourceSha': SHA, 'oldPair': self.old_pair})
        self.assert_proof_admitted_once(proof)

    def test_migration_attempt_without_proof_admission_refuses_valid_proof(self):
        self.prepare_proof_gap()
        self.install_gap_marker(fenced=True)
        self.state._append({'version': 1, 'record': 'migration-attempt-started',
            'operationId': self.operation_id, 'sourceSha': SHA, 'attempt': 'd' * 32})
        with self.assertRaises((host.HostFailure, RehearsalRefusal)):
            self.dispatch_gap()
        self.assertFalse(any(r['record'] == 'seminar-proof-admitted'
                             for r in self.state._operation_rows(self.operation_id)))

    def test_previously_admitted_proof_cannot_be_replaced(self):
        proof = self.prepare_proof_gap()
        self.state._append({'version': 1, 'record': 'seminar-proof-admitted',
            'operationId': self.operation_id, 'sourceSha': SHA, 'proof': proof})
        provenance = {**self.provenance, 'seminarProofArtifact': {**proof, 'payloadSha256': 'e' * 64}}
        self.args.provenance_b64 = base64.b64encode(json.dumps(provenance).encode()).decode()
        with self.assertRaises((host.HostFailure, RehearsalRefusal)):
            self.dispatch_gap()
        self.assertEqual(sum(r['record'] == 'seminar-proof-admitted'
                             for r in self.state._operation_rows(self.operation_id)), 1)

    def test_continuation_rejects_missing_seal_before_migration_and_accepts_intact_seal(self):
        self.first()
        rows = [json.loads(line) for line in self.state.journal_path.read_text().splitlines()]
        seal = next(row for row in rows if row['record'] == 'staging-local-backup-sealed')
        without_seal = [row for row in rows if row is not seal]
        self.state.journal_path.write_text(''.join(json.dumps(row) + '\n' for row in without_seal))
        self.args.staging_local_continue = True
        with patch.object(host, '_install_migrated_database', side_effect=StopAtMigration) as migrate:
            with self.assertRaises((host.HostFailure, RehearsalRefusal)):
                host._cms_update(self.config, self.state, self.args)
            migrate.assert_not_called()
            self.state.journal_path.write_text(''.join(json.dumps(row) + '\n' for row in rows))
            with self.assertRaises(StopAtMigration):
                host._cms_update(self.config, self.state, self.args)
            migrate.assert_called_once()
        self.assertEqual(self.backup_calls, 1)


if __name__ == '__main__':
    unittest.main()
