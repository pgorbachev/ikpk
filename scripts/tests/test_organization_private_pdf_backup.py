import getpass
import hashlib
import io
import json
import os
import sqlite3
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts.lib import rehearsal_host
from scripts.rehearsal import staging193 as operator


class OrganizationPrivatePdfBackupTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        root = Path(scratch.name).resolve()
        self.vault = root / 'private-documents'
        self.vault.mkdir(mode=0o700)
        self.backups = root / 'backups'
        self.backups.mkdir(mode=0o700)
        self.database = root / 'data.db'
        self.current_key = 'ab71ddd2-2b9e-4e84-a44e-ba0f4e9629a7'
        self.prior_key = 'cbe5ac8e-b30a-40c1-bc8e-9f62a81b4e23'
        self.current_pdf = b'%PDF-1.7\nSynthetic current version\n%%EOF'
        self.prior_pdf = b'%PDF-1.7\nSynthetic historical version\n%%EOF'
        self.config = {'cmsDatabase': str(self.database), 'backupRoot': str(self.backups),
                       'mediaRoots': [], 'cmsUser': getpass.getuser()}
        with sqlite3.connect(self.database) as database:
            database.execute('CREATE TABLE site_document_versions (storage_key TEXT, sha_256 TEXT, file_size INTEGER)')
            for key, pdf in [(self.current_key, self.current_pdf), (self.prior_key, self.prior_pdf)]:
                path = self.vault / key
                path.write_bytes(pdf)
                path.chmod(0o600)
                database.execute('INSERT INTO site_document_versions VALUES (?, ?, ?)',
                                 (key, hashlib.sha256(pdf).hexdigest(), len(pdf)))

    def backup(self):
        with patch.object(rehearsal_host, '_assert_no_database_handles'):
            return rehearsal_host._backup(self.config, 'private-pdf-backup')

    def select_managed_release(self):
        web = self.backups.parent / 'site'
        release = web / 'releases' / 'managed'
        release.mkdir(parents=True)
        (web / 'current').symlink_to('releases/managed')
        url = '/documents/site/' + hashlib.sha256(self.current_key.encode()).hexdigest() + '.pdf'
        alias = '/uploads/current.pdf'
        for path in (url, alias):
            target = release / path.lstrip('/')
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(self.current_pdf)
        active = [{'url': url, 'sha256': hashlib.sha256(self.current_pdf).hexdigest(), 'aliases': [alias]}]
        (release / '.ikpk-managed-pdfs.json').write_text(json.dumps({'version': 1, 'active': active, 'offerUrl': url}))
        (release / 'oplata').mkdir()
        (release / 'oplata/index.html').write_text(
            f'<div id="payment-dialog-root"><label for="payment-offer"><a href="{url}">Offer</a></label></div>'
        )
        media = self.backups.parent / 'uploads'
        media.mkdir()
        (media / 'retired.pdf').write_bytes(self.prior_pdf)
        self.config.update(staticReleaseRoot=str(web / 'releases'), currentStatic=str(web / 'current'),
                           mediaRoots=[{'path': str(media), 'prefix': '/uploads/'}])
        session = rehearsal_host._static_main_managed_pdf_session(self.config)
        state = {'version': 1, 'intent': None, 'committed': {
            'generation': 2, 'digest': rehearsal_host._PUBLICATION_REMOTE_MODULE.tree_digest(str(release)),
            'active': active, 'retired': ['/uploads/retired.pdf'],
        }}
        session.write_managed_pdf_state(state)
        return session

    def test_backup_carries_retirement_state_and_import_preserves_newer_live_history(self):
        session = self.select_managed_release()
        state_file = Path(session.managed_pdf_state)
        archived_state = state_file.read_bytes()
        manifest = self.backup()
        self.assertEqual(manifest['managedPdfStateSha256'], hashlib.sha256(archived_state).hexdigest())
        backup = (self.backups / 'private-pdf-backup' / 'backup.tar').read_bytes()
        operator.verify_backup_tar(backup, hashlib.sha256(backup).hexdigest())
        with tarfile.open(fileobj=io.BytesIO(backup), mode='r:') as archive:
            self.assertEqual(archive.extractfile(state_file.name).read(), archived_state)
        newer = session.managed_pdf_state_value()
        newer['committed']['generation'] += 1
        newer['committed']['retired'].append('/uploads/newly-retired.pdf')
        session.write_managed_pdf_state(newer)
        recovered = rehearsal_host._import_offhost_backup(self.config, 'private-pdf-backup', backup,
                                                          hashlib.sha256(backup).hexdigest())
        self.assertEqual((recovered / state_file.name).read_bytes(), archived_state)
        self.assertEqual(session.managed_pdf_state_value(), newer)
        (recovered / state_file.name).write_bytes(b'changed')
        with self.assertRaisesRegex(rehearsal_host.HostFailure, 'managed PDF.*digest'):
            rehearsal_host._import_offhost_backup(self.config, 'private-pdf-backup', backup,
                                                  hashlib.sha256(backup).hexdigest())

    def test_backup_refuses_history_that_does_not_match_the_active_tree(self):
        session = self.select_managed_release()
        state = session.managed_pdf_state_value()
        state['committed']['digest'] = '0' * 64
        session.write_managed_pdf_state(state)
        with self.assertRaisesRegex(rehearsal_host.HostFailure, 'managed PDF.*active release'):
            self.backup()
        self.assertFalse((self.backups / 'private-pdf-backup').exists())

    def test_offhost_verifier_requires_the_manifest_bound_retirement_state_bytes(self):
        session = self.select_managed_release()
        self.backup()
        archive_path = self.backups / 'private-pdf-backup' / 'backup.tar'
        for replacement in (None, b'changed'):
            with self.subTest(replacement=replacement):
                altered = io.BytesIO()
                with tarfile.open(archive_path, 'r') as original, tarfile.open(fileobj=altered, mode='w') as archive:
                    for member in original.getmembers():
                        if member.name == Path(session.managed_pdf_state).name:
                            if replacement is not None:
                                member.size = len(replacement)
                                archive.addfile(member, io.BytesIO(replacement))
                        else:
                            archive.addfile(member, original.extractfile(member) if member.isfile() else None)
                payload = altered.getvalue()
                with self.assertRaisesRegex(operator.Refusal, 'managed PDF.*digest'):
                    operator.verify_backup_tar(payload, hashlib.sha256(payload).hexdigest())

    def test_backup_copies_all_recorded_versions_without_public_media_inventory(self):
        manifest = self.backup()
        archive = self.backups / 'private-pdf-backup' / 'backup.tar'
        self.assertEqual(manifest['media'], [])
        self.assertEqual({row['storageKey'] for row in manifest['privateDocuments']},
                         {self.current_key, self.prior_key})
        with tarfile.open(archive, 'r') as backup:
            self.assertEqual(backup.extractfile(f'private-pdfs/{self.current_key}').read(), self.current_pdf)
            self.assertEqual(backup.extractfile(f'private-pdfs/{self.prior_key}').read(), self.prior_pdf)

    def test_backup_refuses_a_mismatched_private_pdf_before_admitting_archive(self):
        (self.vault / self.prior_key).write_bytes(b'%PDF-1.7\nDifferent published bytes\n%%EOF')
        with self.assertRaisesRegex(rehearsal_host.HostFailure, 'private PDF.*(digest|size)'):
            self.backup()
        self.assertFalse((self.backups / 'private-pdf-backup').exists())

    def test_verified_restore_recovers_both_versions_with_private_permissions(self):
        manifest = self.backup()
        self.assertIn('privateDocuments', manifest)
        archive = (self.backups / 'private-pdf-backup' / 'backup.tar').read_bytes()
        recovered = rehearsal_host._import_offhost_backup(self.config, 'private-pdf-backup', archive,
                                                          hashlib.sha256(archive).hexdigest())
        for key in (self.current_key, self.prior_key):
            (self.vault / key).unlink()
        rehearsal_host._restore_private_documents(self.config, recovered, manifest)
        for key, pdf in [(self.current_key, self.current_pdf), (self.prior_key, self.prior_pdf)]:
            path = self.vault / key
            self.assertEqual(path.read_bytes(), pdf)
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)


if __name__ == '__main__':
    unittest.main()
