import getpass
import hashlib
import os
import sqlite3
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts.lib import rehearsal_host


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
