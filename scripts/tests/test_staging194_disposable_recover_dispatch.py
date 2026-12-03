"""Disposable recovery does not import an unrelated off-host backup."""
import hashlib
import json
import tempfile
import unittest
from argparse import Namespace
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import patch

from scripts.lib import rehearsal_host as host
from scripts.lib.rehearsal_state import RehearsalState
from scripts.rehearsal import staging193 as operator

SHA = 'a' * 40


class OperatorLocalRecoveryTests(unittest.TestCase):
    def test_existing_offhost_archive_is_not_imported_for_disposable_operation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); op = 'same-id'
            payload = b'validly named offhost archive from another context'
            (root / f'{op}.tar').write_bytes(payload)
            (root / f'{op}.json').write_text(json.dumps({'operationId': op,
                'sha256': hashlib.sha256(payload).hexdigest()}))
            args = Namespace(profile='staging194', host=operator.TARGET_HOST, command='recover',
                operation_id=op, backup_dir=str(root), rollback_committed=False, operator=None, reason=None)
            calls = []
            def ssh(arguments, input_bytes=None, **kwargs):
                calls.append((arguments, input_bytes))
                if arguments[0] == 'status':
                    return json.dumps({'operationId': op, 'sourceSha': SHA, 'phase': 'fenced',
                                       'backupPolicy': 'staging-local-v1'}).encode()
                return b'{"phase":"recovered"}'
            with patch.object(operator, 'ssh_remote', side_effect=ssh), \
                 patch.object(operator, 'backup_root', return_value=root):
                operator.invoke(args)
            self.assertEqual([cmd[0] for cmd, _ in calls], ['status', 'recover'])
            self.assertEqual(calls[-1][0], ['recover', '--operation-id', op])
            self.assertIsNone(calls[-1][1])
            self.assertEqual((root / f'{op}.tar').read_bytes(), payload)


    def test_disposable_recovery_never_opens_or_creates_offhost_backup_root(self):
        op = 'same-id'
        args = Namespace(profile='staging194', host=operator.TARGET_HOST, command='recover',
            operation_id=op, backup_dir='/inaccessible/missing/backups',
            rollback_committed=False, operator=None, reason=None)
        calls = []
        def ssh(arguments, input_bytes=None, **kwargs):
            calls.append((arguments, input_bytes))
            if arguments[0] == 'status':
                return json.dumps({'operationId': op, 'sourceSha': SHA, 'phase': 'fenced',
                                   'backupPolicy': 'staging-local-v1'}).encode()
            return b'{"phase":"recovered"}'
        with patch.object(operator, 'ssh_remote', side_effect=ssh), \
             patch.object(operator, 'backup_root', side_effect=AssertionError('offhost backup root accessed')) as backup_root:
            operator.invoke(args)
        backup_root.assert_not_called()
        self.assertEqual([cmd[0] for cmd, _ in calls], ['status', 'recover'])
        self.assertNotIn('--backup-sha256', calls[-1][0])
        self.assertIsNone(calls[-1][1])

    def test_marker_only_status_refusal_uses_bare_same_id_recover_without_backup_root(self):
        op = 'marker-only'
        args = Namespace(profile='staging194', host=operator.TARGET_HOST, command='recover',
            operation_id=op, backup_dir=None, rollback_committed=False, operator=None, reason=None)
        status_error = 'host operation failed (2): ikpk-rehearsal: site publication marker exists; operation status is unknown'
        calls = []
        def ssh(arguments, input_bytes=None, **kwargs):
            calls.append((arguments, input_bytes))
            if arguments[0] == 'status': raise operator.Refusal(status_error)
            if arguments == ['recover', '--operation-id', op]: return b'{"phase":"recovered"}'
            self.fail('unexpected host operation')
        with patch.object(operator, 'ssh_remote', side_effect=ssh), \
             patch.object(operator, 'backup_root', side_effect=AssertionError('offhost backup root accessed')) as root:
            operator.invoke(args)
        root.assert_not_called()
        self.assertEqual(calls, [(['status', '--operation-id', op], None), (['recover', '--operation-id', op], None)])

    def test_marker_only_wrong_owner_host_refusal_is_propagated(self):
        op = 'marker-only'
        args = Namespace(profile='staging194', host=operator.TARGET_HOST, command='recover',
            operation_id=op, backup_dir=None, rollback_committed=False, operator=None, reason=None)
        calls = []
        def ssh(arguments, **kwargs):
            calls.append(arguments)
            if arguments[0] == 'status':
                raise operator.Refusal('host operation failed (2): ikpk-rehearsal: site publication marker exists; operation status is unknown')
            raise operator.Refusal('host operation failed (2): site publication marker belongs to another operation')
        with patch.object(operator, 'ssh_remote', side_effect=ssh), \
             patch.object(operator, 'backup_root', side_effect=AssertionError('backup root accessed')):
            with self.assertRaisesRegex(operator.Refusal, 'another operation'):
                operator.invoke(args)
        self.assertEqual([cmd[0] for cmd in calls], ['status', 'recover'])

    def test_other_status_failure_is_not_bypassed(self):
        for message in ('network unavailable', 'site publication marker exists; operation status is unknown; ambiguous'):
            with self.subTest(message=message):
                args = Namespace(profile='staging194', host=operator.TARGET_HOST, command='recover',
                    operation_id='marker-only', backup_dir=None, rollback_committed=False, operator=None, reason=None)
                with patch.object(operator, 'ssh_remote', side_effect=operator.Refusal(message)) as remote, \
                     patch.object(operator, 'backup_root', side_effect=AssertionError('backup root accessed')):
                    with self.assertRaises(operator.Refusal): operator.invoke(args)
                self.assertEqual(remote.call_count, 1)
                self.assertEqual(remote.call_args.args[0], ['status', '--operation-id', 'marker-only'])

    def test_legacy_recovery_still_sends_verified_offhost_backup(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); op = 'same-id'; payload = b'legacy backup'
            digest = hashlib.sha256(payload).hexdigest()
            (root / f'{op}.tar').write_bytes(payload)
            (root / f'{op}.json').write_text(json.dumps({'operationId': op, 'sha256': digest}))
            args = Namespace(profile='staging194', host=operator.TARGET_HOST, command='recover',
                operation_id=op, backup_dir=str(root), rollback_committed=False, operator=None, reason=None)
            calls = []
            def ssh(arguments, input_bytes=None, **kwargs):
                calls.append((arguments, input_bytes))
                return (json.dumps({'operationId': op, 'sourceSha': SHA, 'phase': 'fenced'}).encode()
                        if arguments[0] == 'status' else b'{"phase":"recovered"}')
            with patch.object(operator, 'ssh_remote', side_effect=ssh), \
                 patch.object(operator, 'backup_root', return_value=root):
                operator.invoke(args)
            self.assertEqual(calls[0], (['status', '--operation-id', op], None))
            command, sent = calls[-1]
            self.assertEqual(command, ['recover', '--operation-id', op, '--backup-sha256', digest])
            self.assertEqual(sent, payload)


class HostLocalRecoveryDispatchTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.state = RehearsalState(self.root)
        self.state.begin('same-id', SHA, {'cmsPath': '/old/cms'})
        rows = [json.loads(line) for line in self.state.journal_path.read_text().splitlines()]
        rows[0]['backupPolicy'] = 'staging-local-v1'
        self.state.journal_path.write_text(''.join(json.dumps(row) + '\n' for row in rows))

    def test_host_refuses_backup_digest_before_reading_any_stdin(self):
        class NoRead:
            def read(self, *args):
                raise AssertionError('stdin read before rejecting disposable import')
        args = Namespace(profile='staging194', action='recover', operation_id='same-id',
                         backup_sha256='b' * 64)
        with patch.object(host.os, 'geteuid', return_value=0), \
             patch.object(host, '_root_config', return_value={'profile': 'staging194', 'stateDir': str(self.root)}), \
             patch.object(host, '_configure_profile_temp'), \
             patch.object(host, '_destination_publication_lock', return_value=nullcontext()), \
             patch.object(host, '_read_site_publication_marker', return_value=None), \
             patch.object(host, '_assert_site_refresh_idle'), \
             patch.object(host, '_assert_site_publication_admission'), \
             patch.object(host.sys, 'stdin', type('Input', (), {'buffer': NoRead()})()), \
             patch.object(host, '_import_offhost_backup') as import_backup, \
             patch.object(host, '_recover') as recover:
            with self.assertRaisesRegex(host.HostFailure, '(?i)(backup|import|disposable|policy)'):
                host.dispatch(args)
        import_backup.assert_not_called()
        recover.assert_not_called()
        self.assertTrue(self.state.marker_path.exists())
        self.assertEqual(len([r for r in self.state._operation_rows('same-id') if r['record'] == 'start']), 1)


if __name__ == '__main__':
    unittest.main()
