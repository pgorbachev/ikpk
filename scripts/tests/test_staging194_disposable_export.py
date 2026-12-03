"""Disposable operations cannot export a host capture as off-host backup."""
import json
import tempfile
import unittest
from argparse import Namespace
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import patch

from scripts.lib import rehearsal_host as host
from scripts.lib.rehearsal_state import RehearsalState

SHA = 'a' * 40


class BackupExportBoundaryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.state = RehearsalState(self.root)
        self.state.begin('op', SHA, {'cmsPath': '/old/cms'})

    def set_local_policy(self):
        rows = [json.loads(line) for line in self.state.journal_path.read_text().splitlines()]
        rows[0]['backupPolicy'] = 'staging-local-v1'
        self.state.journal_path.write_text(''.join(json.dumps(row) + '\n' for row in rows))

    def invoke(self, action, profile='staging194'):
        args = Namespace(profile=profile, action=action, operation_id='op', source_sha=SHA)
        config = {'profile': profile, 'stateDir': str(self.root), 'backupRoot': str(self.root)}
        with patch.object(host.os, 'geteuid', return_value=0), \
             patch.object(host, '_root_config', return_value=config), \
             patch.object(host, '_configure_profile_temp'), \
             patch.object(host, '_destination_publication_lock', return_value=nullcontext()), \
             patch.object(host, '_read_site_publication_marker', return_value=None), \
             patch.object(host, '_backup_manifest', return_value={'archiveSha256': 'b' * 64}) as manifest, \
             patch.object(host, '_export_static', return_value=b'static browser candidate') as static:
            if action == 'export-backup' and profile == 'staging194' and self.local:
                with self.assertRaisesRegex(host.HostFailure, '(?i)(backup|export|policy|disposable)'):
                    host.dispatch(args)
                manifest.assert_not_called()
                return None
            result = host.dispatch(args)
            if action == 'export-static': static.assert_called_once()
            return result

    def test_local_backup_export_is_refused_before_archive_access(self):
        self.local = True
        self.set_local_policy()
        self.invoke('export-backup')

    def test_local_static_candidate_export_is_unchanged(self):
        self.local = True
        self.set_local_policy()
        self.assertEqual(self.invoke('export-static')['_bytes'], b'static browser candidate')

    def test_legacy_and_production_backup_export_remain_available(self):
        self.local = False
        for profile in ('staging194', 'production-paired'):
            with self.subTest(profile=profile):
                result = self.invoke('export-backup', profile)
                self.assertEqual(result['sha256'], 'b' * 64)
                self.assertEqual(result['_stream'], str(self.root / 'op/backup.tar'))


if __name__ == '__main__':
    unittest.main()
