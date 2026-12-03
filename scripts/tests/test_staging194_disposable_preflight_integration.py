"""Carry the journaled backup contract through read-only capacity preflight."""
import getpass
import json
import sqlite3
import tempfile
import unittest
from argparse import Namespace
from pathlib import Path
from unittest.mock import patch

from scripts.lib import rehearsal_host as host
from scripts.lib.rehearsal_state import RehearsalState
from scripts.rehearsal import staging193 as operator

SHA = 'a' * 40
POLICY = 'staging-local-v1'


class HostPreflightPolicyTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        for name in ('cms-releases', 'site-releases', 'state', 'backups', 'uploads'):
            (self.root / name).mkdir()
        cms = self.root / 'cms-releases/old'; cms.mkdir()
        site = self.root / 'site-releases/old'; site.mkdir()
        (cms / 'entry.js').write_text('cms')
        (site / 'index.html').write_text('site')
        (self.root / 'current-cms').symlink_to(cms)
        (self.root / 'current-site').symlink_to(site)
        with sqlite3.connect(self.root / 'db.sqlite') as db:
            db.execute('CREATE TABLE content (body TEXT)')
        (self.root / 'uploads/photo.jpg').write_bytes(b'media')
        self.config = {'profile': 'staging194', 'currentCms': str(self.root / 'current-cms'),
            'currentStatic': str(self.root / 'current-site'), 'releaseRoot': str(self.root / 'cms-releases'),
            'staticReleaseRoot': str(self.root / 'site-releases'), 'stateDir': str(self.root / 'state'),
            'backupRoot': str(self.root / 'backups'), 'cmsDatabase': str(self.root / 'db.sqlite'),
            'cmsUser': getpass.getuser(), 'mediaRoots': [{'path': str(self.root / 'uploads'), 'prefix': '/uploads/'}]}
        self.state = RehearsalState(self.root / 'state')

    def start(self, policy=None):
        self.state.begin('operation', SHA, {'cmsPath': '/old/cms'})
        if policy is not None:
            rows = [json.loads(line) for line in self.state.journal_path.read_text().splitlines()]
            rows[0]['backupPolicy'] = policy
            self.state.journal_path.write_text(''.join(json.dumps(row) + '\n' for row in rows))

    def preflight(self):
        with patch.object(host, '_staging194_current_cms_source_sha', return_value=None):
            return host._space_preflight(self.config, 'operation', 'cms-update')

    def test_new_operation_reports_local_policy_and_real_target_estimates(self):
        result = self.preflight()
        self.assertEqual(result['backupPolicy'], POLICY)
        self.assertTrue(result['filesystems'])
        self.assertTrue(all('requiredBytes' in item for item in result['filesystems']))
        self.assertFalse(self.state.journal_path.exists())

    def test_profileless_staging_preflight_reports_new_and_existing_disposable(self):
        self.config.pop('profile')
        self.assertEqual(self.preflight()['backupPolicy'], POLICY)
        self.start(POLICY)
        self.assertEqual(self.preflight()['backupPolicy'], POLICY)

    def test_existing_disposable_operation_reports_its_journaled_policy(self):
        self.start(POLICY)
        self.assertEqual(self.preflight()['backupPolicy'], POLICY)
        self.state.marker_path.unlink()
        self.assertEqual(self.preflight()['backupPolicy'], POLICY)

    def test_existing_legacy_operation_does_not_claim_disposable(self):
        self.start()
        self.assertNotEqual(self.preflight().get('backupPolicy'), POLICY)
        self.state.marker_path.unlink()
        self.assertNotEqual(self.preflight().get('backupPolicy'), POLICY)


class OperatorPreflightPolicyTests(unittest.TestCase):
    def args(self):
        return Namespace(profile='staging194', host=operator.TARGET_HOST, command='space-preflight',
                         preflight_for='cms-update', operation_id='operation', source_sha=SHA, backup_dir=None)

    def test_target_policy_is_transmitted_but_absent_old_helper_is_conservative(self):
        for policy in (POLICY, None):
            with self.subTest(policy=policy):
                target = {'filesystems': [{'path': '/194'}], 'backupBytes': 100, 'backupReserveBytes': 25}
                if policy is not None: target['backupPolicy'] = policy
                with patch.object(operator, '_check_target_space', return_value=target) as target_check, \
                     patch.object(operator, 'ssh_remote', return_value=json.dumps({
                         'operationId': 'operation', 'phase': 'fenced'}).encode()), \
                     patch.object(operator, '_check_local_space', return_value=[{'path': '/tmp'}]) as local_check:
                    result = operator.invoke(self.args())
                target_check.assert_called_once_with('staging194', 'operation', 'cms-update')
                self.assertEqual(local_check.call_args.kwargs.get('backup_policy'), policy)
                self.assertEqual(result['target'], target)

    def test_old_helper_idle_means_new_operation_and_skips_offhost_estimate(self):
        target = {'filesystems': [{'path': '/194'}], 'backupBytes': 100, 'backupReserveBytes': 25}
        with patch.object(operator, '_check_target_space', return_value=target), \
             patch.object(operator, 'ssh_remote', return_value=json.dumps({
                 'operationId': 'operation', 'phase': 'idle'}).encode()) as ssh, \
             patch.object(operator, '_check_local_space', return_value=[{'path': '/tmp'}]) as local:
            operator.invoke(self.args())
        self.assertEqual(local.call_args.kwargs.get('backup_policy'), POLICY)
        self.assertTrue(any(c.args[0][0] == 'status' for c in ssh.call_args_list))

    def test_old_helper_fenced_legacy_keeps_offhost_estimate(self):
        target = {'filesystems': [{'path': '/194'}], 'backupBytes': 100, 'backupReserveBytes': 25}
        with patch.object(operator, '_check_target_space', return_value=target), \
             patch.object(operator, 'ssh_remote', return_value=json.dumps({
                 'operationId': 'operation', 'phase': 'fenced'}).encode()) as ssh, \
             patch.object(operator, '_check_local_space', return_value=[{'path': '/tmp'}]) as local:
            operator.invoke(self.args())
        self.assertIsNone(local.call_args.kwargs.get('backup_policy'))
        self.assertTrue(any(c.args[0][0] == 'status' for c in ssh.call_args_list))

    def test_unknown_target_policy_cannot_bypass_backup_capacity(self):
        target = {'filesystems': [{'path': '/194'}], 'backupBytes': 100, 'backupPolicy': 'unknown-v2'}
        with patch.object(operator, '_check_target_space', return_value=target), \
             patch.object(operator, '_check_local_space') as local_check:
            with self.assertRaises(operator.Refusal):
                operator.invoke(self.args())
        local_check.assert_not_called()


if __name__ == '__main__':
    unittest.main()
