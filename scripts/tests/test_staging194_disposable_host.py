"""Exercise durable disposable recovery with real local SQLite, media and PDFs."""
import getpass
import hashlib
import json
import shutil
import sqlite3
import tarfile
import subprocess
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from scripts.lib import rehearsal_host as host
from scripts.lib.rehearsal_state import RehearsalRefusal, RehearsalState

SHA = 'a' * 40


class RecoveryPolicyTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        state_dir = root / 'state'; state_dir.mkdir()
        backup_root = root / 'backups'; backup_root.mkdir()
        releases = root / 'cms-releases'; old_cms = releases / 'old'; old_cms.mkdir(parents=True)
        candidate_cms = releases / 'candidate'; candidate_cms.mkdir()
        static = root / 'static-releases'; old_static = static / 'old'; old_static.mkdir(parents=True)
        candidate_static = static / 'candidate'; candidate_static.mkdir()
        (old_static / 'index.html').write_text('old')
        (candidate_static / 'index.html').write_text('candidate')
        current_cms = root / 'current-cms'; current_cms.symlink_to(candidate_cms)
        current_static = root / 'current-static'; current_static.symlink_to(candidate_static)
        uploads = root / 'uploads'; uploads.mkdir()
        (uploads / 'photo.jpg').write_bytes(b'old media')
        vault = root / 'private-documents'; vault.mkdir(mode=0o700)
        key = str(uuid4()); pdf = b'%PDF-1.7\nold private pdf\n%%EOF'
        (vault / key).write_bytes(pdf); (vault / key).chmod(0o600)
        database = root / 'live.sqlite'
        with sqlite3.connect(database) as db:
            db.execute('CREATE TABLE site_document_versions (storage_key TEXT, sha_256 TEXT, file_size INTEGER)')
            db.execute('INSERT INTO site_document_versions VALUES (?, ?, ?)', (key, hashlib.sha256(pdf).hexdigest(), len(pdf)))
            db.execute('CREATE TABLE content (body TEXT)')
            db.execute("INSERT INTO content VALUES ('old')")
        self.config = {'profile': 'staging194', 'stateDir': str(state_dir), 'backupRoot': str(backup_root),
            'cmsDatabase': str(database), 'cmsUnit': 'cms.service', 'writerUnits': ['cms.service'],
            'cmsHealthUrl': 'http://localhost/cms', 'siteHealthUrl': 'http://localhost/site',
            'currentCms': str(current_cms), 'releaseRoot': str(releases), 'currentStatic': str(current_static),
            'staticReleaseRoot': str(static), 'cmsUser': getpass.getuser(),
            'mediaRoots': [{'path': str(uploads), 'prefix': '/uploads/'}]}
        self.state = RehearsalState(state_dir)
        self.op = 'local-recovery'; self.root = root; self.key = key
        self.old_pair = {'cmsPath': str(old_cms), 'staticPath': str(old_static),
                         'staticTreeSha256': host._tree_sha256(old_static)}
        self.state.begin(self.op, SHA, self.old_pair)
        self.state.confirm_fence(self.op, lambda: True)
        with patch.object(host, '_assert_no_database_handles'):
            self.manifest = host._backup(self.config, self.op)
        self.backup = backup_root / self.op
        self.archive = (self.backup / 'backup.tar').read_bytes()
        with sqlite3.connect(database) as db:
            db.execute("UPDATE content SET body='candidate'")
        (uploads / 'photo.jpg').write_bytes(b'candidate media')
        self.live_before = database.read_bytes()

    def set_policy(self, policy, *, present=True):
        rows = [json.loads(line) for line in self.state.journal_path.read_text().splitlines()]
        if present:
            next(row for row in rows if row['record'] == 'start')['backupPolicy'] = policy
        if policy == 'staging-local-v1' and not any(r['record'] == 'staging-local-backup-sealed' for r in rows):
            rows.append({'version': 1, 'record': 'staging-local-backup-sealed',
                'operationId': self.op, 'sourceSha': SHA,
                'archiveSha256': hashlib.sha256((self.backup / 'backup.tar').read_bytes()).hexdigest(),
                'manifestSha256': hashlib.sha256((self.backup / 'manifest.json').read_bytes()).hexdigest()})
        self.state.journal_path.write_text(''.join(json.dumps(row) + '\n' for row in rows))

    def recover(self, *, gap=False):
        if gap:
            self.state.marker_path.unlink()
        def acquire(config, state, op, sha, **kwargs):
            start = next(row for row in state._operation_rows(op) if row['record'] == 'start')
            state.begin(op, sha, self.old_pair, backup_policy=start.get('backupPolicy'))
            state.confirm_fence(op, lambda: True)
        active = {'started': False}
        def run(argv, **kwargs):
            if argv[1] == 'start': active['started'] = True
            return subprocess.CompletedProcess(argv, 0 if argv[1] != 'is-active' or active['started'] else 3, '', '')
        with ExitStack() as stack:
            stack.enter_context(patch.object(host, '_start_acquisition', side_effect=acquire))
            for name in ('_write_gate', '_verify_fence', '_stop_writers', '_set_flag',
                         '_assert_no_database_handles', '_wait_health', '_finish_paired_managed_pdf_commit',
                         '_restore_paired_pdf_directories'):
                stack.enter_context(patch.object(host, name))
            stack.enter_context(patch.object(host, '_service_pid', return_value=123))
            stack.enter_context(patch.object(host, '_database_process_proof', return_value={}))
            stack.enter_context(patch.object(host, 'run', side_effect=run))
            return host._recover(self.config, self.state, self.op)

    def test_marker_gap_preserves_disposable_start_and_recovers_only_same_id(self):
        self.set_policy('staging-local-v1')
        result = self.recover(gap=True)
        self.assertEqual(result['phase'], 'recovered')
        start = next(row for row in self.state._operation_rows(self.op) if row['record'] == 'start')
        self.assertEqual(start['backupPolicy'], 'staging-local-v1')
        self.assertEqual(len([r for r in self.state._operation_rows(self.op) if r['record'] == 'start']), 1)
        self.assertNotIn('offhost', json.dumps(result).lower())
        with sqlite3.connect(self.config['cmsDatabase']) as db:
            self.assertEqual(db.execute('SELECT body FROM content').fetchone()[0], 'old')

    def test_profileless_staging_recovery_uses_journaled_local_seal(self):
        self.config.pop('profile')
        self.set_policy('staging-local-v1')
        result = self.recover()
        self.assertEqual(result['phase'], 'recovered')
        self.assertNotIn('offhost', json.dumps(result).lower())
        with sqlite3.connect(self.config['cmsDatabase']) as db:
            self.assertEqual(db.execute('SELECT body FROM content').fetchone()[0], 'old')

    def test_corrupted_extracted_parts_refuse_before_any_restore_or_reopen(self):
        # Whole TAR remains intact. Every file actually used for recovery must be
        # verified before overwriting live DB, media, PDF vault or release pointers.
        for part in ('database', 'media', 'pdf'):
            with self.subTest(part=part):
                self.set_policy('staging-local-v1')
                target = {'database': self.backup / 'database.sqlite',
                          'media': self.backup / self.manifest['media'][0]['file'],
                          'pdf': self.backup / 'private-pdfs' / self.key}[part]
                original = target.read_bytes(); target.write_bytes(b'corrupted')
                try:
                    with self.assertRaisesRegex(host.HostFailure, '(?i)(digest|integrity|sqlite|media|pdf|database)'):
                        self.recover()
                    self.assertEqual((self.backup / 'backup.tar').read_bytes(), self.archive)
                    self.assertEqual(Path(self.config['cmsDatabase']).read_bytes(), self.live_before)
                    self.assertEqual((self.root / 'uploads/photo.jpg').read_bytes(), b'candidate media')
                    self.assertEqual(Path(self.config['currentCms']).resolve().name, 'candidate')
                    self.assertEqual(Path(self.config['currentStatic']).resolve().name, 'candidate')
                    self.assertFalse(any(r['record'] == 'recovered' for r in self.state._operation_rows(self.op)))
                finally:
                    target.write_bytes(original)
                    if part == 'pdf': target.chmod(0o600)

    def test_seal_missing_or_changed_refuses_local_restore(self):
        for variant in ('missing', 'archive-digest', 'manifest-digest', 'operation', 'source'):
            with self.subTest(variant=variant):
                self.set_policy('staging-local-v1')
                rows = [json.loads(line) for line in self.state.journal_path.read_text().splitlines()]
                seal = next(row for row in rows if row['record'] == 'staging-local-backup-sealed')
                if variant == 'missing': rows.remove(seal)
                if variant == 'archive-digest': seal['archiveSha256'] = 'b' * 64
                if variant == 'manifest-digest': seal['manifestSha256'] = 'c' * 64
                if variant == 'operation': seal['operationId'] = 'different-op'
                if variant == 'source': seal['sourceSha'] = 'd' * 40
                self.state.journal_path.write_text(''.join(json.dumps(row) + '\n' for row in rows))
                try:
                    with self.assertRaisesRegex((host.HostFailure, RehearsalRefusal), '(?i)(seal|journal|digest|identity|backup policy)'):
                        self.recover()
                    self.assertEqual(Path(self.config['cmsDatabase']).read_bytes(), self.live_before)
                    self.assertEqual((self.root / 'uploads/photo.jpg').read_bytes(), b'candidate media')
                    self.assertEqual(Path(self.config['currentCms']).resolve().name, 'candidate')
                    self.assertEqual(Path(self.config['currentStatic']).resolve().name, 'candidate')
                    self.assertTrue(self.state.marker_path.exists())
                finally:
                    # Reset only the fixture's test seal; no real journal is touched.
                    rows = [r for r in rows if r.get('record') != 'staging-local-backup-sealed']
                    self.state.journal_path.write_text(''.join(json.dumps(row) + '\n' for row in rows))

    def test_matching_substituted_archive_and_manifest_still_fail_journal_seal(self):
        self.set_policy('staging-local-v1')
        archive = self.backup / 'backup.tar'
        manifest_path = self.backup / 'manifest.json'
        # Additional zero padding is valid TAR content but changes its exact bytes.
        archive.write_bytes(self.archive + bytes(512))
        with tarfile.open(archive, 'r:') as tar:
            self.assertIsNotNone(tar.getmember('database.sqlite'))
        manifest = json.loads(manifest_path.read_text())
        manifest['archiveSha256'] = hashlib.sha256(archive.read_bytes()).hexdigest()
        manifest_path.write_text(json.dumps(manifest, sort_keys=True) + '\n')
        self.assertEqual(hashlib.sha256(archive.read_bytes()).hexdigest(), manifest['archiveSha256'])
        with self.assertRaisesRegex((host.HostFailure, RehearsalRefusal), '(?i)(seal|journal|digest|identity)'):
            self.recover()
        self.assertEqual(Path(self.config['cmsDatabase']).read_bytes(), self.live_before)
        self.assertEqual((self.root / 'uploads/photo.jpg').read_bytes(), b'candidate media')
        self.assertEqual(Path(self.config['currentCms']).resolve().name, 'candidate')
        self.assertEqual(Path(self.config['currentStatic']).resolve().name, 'candidate')
        self.assertTrue(self.state.marker_path.exists())

    def test_missing_manifest_after_seal_never_reopens_even_if_old_pair_is_live(self):
        self.set_policy('staging-local-v1')
        self.state._append({'version': 1, 'record': 'migration-attempt-started',
            'operationId': self.op, 'sourceSha': SHA, 'attempt': 'd' * 32})
        # Represent an interrupted migration that left (or selected) the old pair:
        # an intact-looking live DB cannot replace missing sealed backup evidence.
        database = Path(self.config['cmsDatabase'])
        shutil.copyfile(self.backup / 'database.sqlite', database)
        (self.root / 'uploads/photo.jpg').write_bytes(b'old media')
        for name, old in (('currentCms', self.old_pair['cmsPath']),
                          ('currentStatic', self.old_pair['staticPath'])):
            link = Path(self.config[name]); link.unlink(); link.symlink_to(old)
        before = database.read_bytes()
        (self.backup / 'manifest.json').unlink()
        with self.assertRaises((host.HostFailure, RehearsalRefusal)):
            self.recover()
        self.assertEqual(database.read_bytes(), before)
        self.assertEqual((self.root / 'uploads/photo.jpg').read_bytes(), b'old media')
        self.assertEqual(Path(self.config['currentCms']).resolve(), Path(self.old_pair['cmsPath']))
        self.assertEqual(Path(self.config['currentStatic']).resolve(), Path(self.old_pair['staticPath']))
        self.assertTrue(self.state.marker_path.exists())
        self.assertFalse(any(row.get('record') == 'recovered' for row in self.state._operation_rows(self.op)))

    def test_legacy_marker_gap_still_requires_actual_offhost_copy(self):
        self.set_policy(None, present=False)
        self.assertFalse(any(row['record'] == 'staging-local-backup-sealed'
                             for row in self.state._operation_rows(self.op)))
        with self.assertRaisesRegex(host.HostFailure, 'off-host'):
            self.recover(gap=True)
        self.assertEqual(Path(self.config['cmsDatabase']).read_bytes(), self.live_before)

    def test_unknown_policy_cannot_fall_back_to_legacy_or_local(self):
        for policy in ('unknown-v2', '', 42, False, None):
            with self.subTest(policy=policy):
                self.set_policy(policy)
                with self.assertRaisesRegex((host.HostFailure, RehearsalRefusal), '(?i)(policy|contract|mode)'):
                    self.recover()
                self.assertEqual(Path(self.config['cmsDatabase']).read_bytes(), self.live_before)

    def test_production_cannot_use_staging_local_policy(self):
        self.set_policy('staging-local-v1')
        self.config['profile'] = 'production-paired'
        with self.assertRaisesRegex(host.HostFailure, '(policy|contract|mode|production)'):
            self.recover()
        self.assertEqual(Path(self.config['cmsDatabase']).read_bytes(), self.live_before)


if __name__ == '__main__':
    unittest.main()
