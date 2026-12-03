"""An unfinished legacy operation keeps its old-helper protocol and identity."""
import json
import base64
import tempfile
import unittest
from argparse import Namespace
from pathlib import Path
from unittest.mock import patch

from scripts.rehearsal import staging193 as operator

SHA = 'a' * 40


class LegacyResumeTests(unittest.TestCase):
    def test_existing_legacy_operation_uses_old_helper_without_new_flags(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); op = 'legacy-op'; backup = b'legacy captured backup'
            args = Namespace(profile='staging194', host=operator.TARGET_HOST, command='cms-update',
                install_host_helper=True, operation_id=op, source_sha=SHA, backup_dir=str(root))
            calls = []
            def ssh(arguments, input_bytes=None, **kwargs):
                calls.append((arguments, input_bytes))
                if arguments[0] == 'status':
                    return json.dumps({'operationId': op, 'sourceSha': SHA, 'phase': 'fenced'}).encode()
                if arguments[0] == 'export-backup': return backup
                if arguments[0] == 'cms-update':
                    if '--expected-host-helper-identity' in arguments:
                        raise operator.Refusal('host operation failed (2): error: unrecognized arguments: --expected-host-helper-identity ' + 'd' * 64)
                    self.assertNotIn('--staging-local-backup', arguments)
                    self.assertNotIn('--staging-local-continue', arguments)
                    provenance = json.loads(base64.b64decode(arguments[arguments.index('--provenance-b64') + 1]))
                    self.assertNotIn('hostHelperArtifact', provenance)
                    self.assertNotIn('hostHelperRuntimeIdentity', provenance)
                    if '--offhost-sha256' in arguments:
                        return b'{"phase":"cms-activated"}'
                    return json.dumps({'phase': 'fenced', 'offhostBackupRequired': True,
                                       'backupSha256': 'b' * 64}).encode()
                self.fail(f'unexpected host operation: {arguments}')
            def helper(provenance, _sha):
                provenance['hostHelperArtifact'] = {'runId': 7, 'attempt': 1, 'payloadSha256': 'c' * 64}
                return b'new helper'
            def persist(directory, operation_id, source_sha, data, digest):
                path = Path(directory) / (operation_id + '.tar'); path.write_bytes(data); return path
            admitted = {'sourceSha': SHA, 'runId': 7, 'attempt': 1}
            with patch.object(operator, '_check_target_space', return_value={'backupBytes': 1}), \
                 patch.object(operator, '_check_local_space', return_value=[]), \
                 patch.object(operator, 'validate_sha_and_ci', side_effect=lambda *_: dict(admitted)), \
                 patch.object(operator, 'fetch_cms_candidate_artifact', return_value=b'cms'), \
                 patch.object(operator, 'fetch_host_helper_artifact', side_effect=helper), \
                 patch.object(operator, '_host_helper_runtime_identity', return_value='d' * 64), \
                 patch.object(operator, 'install_staging194_host_helper') as install, \
                 patch.object(operator, 'make_archive', return_value=(b'archive', 'e' * 64)), \
                 patch.object(operator, 'backup_root', return_value=root), \
                 patch.object(operator, 'persist_offhost_backup', side_effect=persist), \
                 patch.object(operator, 'ssh_remote', side_effect=ssh):
                operator.invoke(args)
            install.assert_not_called()
            self.assertEqual(calls[0], (['status', '--operation-id', op], None))
            commands = [args for args, _ in calls if args[0] == 'cms-update']
            self.assertEqual(len(commands), 3)  # rejected new option, then two legacy commands
            self.assertIn('--expected-host-helper-identity', commands[0])
            self.assertTrue(all(c[c.index('--operation-id') + 1] == op for c in commands))
            self.assertTrue(all(c[c.index('--source-sha') + 1] == SHA for c in commands))
            self.assertEqual(sum(cmd[0] == 'export-backup' for cmd, _ in calls), 1)


    def test_existing_bound_helper_without_status_identity_is_verified_and_reused(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); op = 'bound-legacy'; backup = b'legacy captured backup'
            args = Namespace(profile='staging194', host=operator.TARGET_HOST, command='cms-update',
                install_host_helper=True, operation_id=op, source_sha=SHA, backup_dir=str(root))
            calls = []
            artifact = {'runId': 7, 'attempt': 1, 'payloadSha256': 'c' * 64}
            def ssh(arguments, input_bytes=None, **kwargs):
                calls.append((arguments, input_bytes))
                if arguments[0] == 'status':
                    return json.dumps({'operationId': op, 'sourceSha': SHA, 'phase': 'fenced'}).encode()
                if arguments[0] == 'export-backup': return backup
                if arguments[0] == 'cms-update':
                    if '--expected-host-helper-identity' not in arguments:
                        raise operator.Refusal('host operation failed (2): ikpk-rehearsal: operation journal host helper identity differs from trusted provenance')
                    self.assertEqual(arguments[arguments.index('--expected-host-helper-identity') + 1], 'd' * 64)
                    provenance = json.loads(base64.b64decode(arguments[arguments.index('--provenance-b64') + 1]))
                    self.assertEqual(provenance['hostHelperArtifact'], artifact)
                    self.assertEqual(provenance['hostHelperRuntimeIdentity'], 'd' * 64)
                    self.assertNotIn('--staging-local-backup', arguments)
                    if '--offhost-sha256' in arguments: return b'{"phase":"cms-activated"}'
                    return json.dumps({'phase': 'fenced', 'offhostBackupRequired': True,
                                       'backupSha256': 'b' * 64}).encode()
                self.fail(f'unexpected host operation: {arguments}')
            def helper(provenance, _sha):
                provenance['hostHelperArtifact'] = dict(artifact)
                return b'bound helper'
            def persist(directory, operation_id, source_sha, data, digest):
                path = Path(directory) / (operation_id + '.tar'); path.write_bytes(data); return path
            admitted = {'sourceSha': SHA, 'runId': 7, 'attempt': 1}
            with patch.object(operator, '_check_target_space', return_value={'backupBytes': 1}), \
                 patch.object(operator, '_check_local_space', return_value=[]), \
                 patch.object(operator, 'validate_sha_and_ci', side_effect=lambda *_: dict(admitted)), \
                 patch.object(operator, 'fetch_cms_candidate_artifact', return_value=b'cms'), \
                 patch.object(operator, 'fetch_host_helper_artifact', side_effect=helper) as fetch, \
                 patch.object(operator, '_host_helper_runtime_identity', return_value='d' * 64), \
                 patch.object(operator, 'install_staging194_host_helper') as install, \
                 patch.object(operator, 'make_archive', return_value=(b'archive', 'e' * 64)), \
                 patch.object(operator, 'backup_root', return_value=root), \
                 patch.object(operator, 'persist_offhost_backup', side_effect=persist), \
                 patch.object(operator, 'ssh_remote', side_effect=ssh):
                operator.invoke(args)
            install.assert_not_called()
            fetch.assert_called_once()
            self.assertEqual(sum(cmd[0] == 'cms-update' for cmd, _ in calls), 2)
            self.assertEqual(sum(cmd[0] == 'export-backup' for cmd, _ in calls), 1)

    def test_legacy_without_install_helper_preserves_original_host_refusal(self):
        args = Namespace(profile='staging194', host=operator.TARGET_HOST, command='cms-update',
            operation_id='legacy-op', source_sha=SHA, backup_dir=None, install_host_helper=False)
        calls = []
        def ssh(arguments, **kwargs):
            calls.append(arguments)
            if arguments[0] == 'status':
                return json.dumps({'operationId': 'legacy-op', 'sourceSha': SHA, 'phase': 'fenced'}).encode()
            raise operator.Refusal('host operation failed (2): original journal refusal')
        with patch.object(operator, 'validate_sha_and_ci',
                          side_effect=lambda *_: {'sourceSha': SHA, 'runId': 7, 'attempt': 1}), \
             patch.object(operator, 'fetch_cms_candidate_artifact', return_value=b'cms'), \
             patch.object(operator, 'make_archive', return_value=(b'archive', 'e' * 64)), \
             patch.object(operator, 'ssh_remote', side_effect=ssh):
            with self.assertRaisesRegex(operator.Refusal, 'original journal refusal'):
                operator.invoke(args)
        self.assertEqual([cmd[0] for cmd in calls], ['status', 'cms-update'])

    def test_legacy_helper_non_parser_refusal_does_not_trigger_fallback(self):
        args = Namespace(profile='staging194', host=operator.TARGET_HOST, command='cms-update',
            install_host_helper=True, operation_id='bound-op', source_sha=SHA, backup_dir=None)
        calls = []
        def ssh(arguments, **kwargs):
            calls.append(arguments)
            if arguments[0] == 'status':
                return json.dumps({'operationId': 'bound-op', 'sourceSha': SHA, 'phase': 'fenced'}).encode()
            raise operator.Refusal('host operation failed (2): journal identity mismatch')
        def helper(provenance, _sha):
            provenance['hostHelperArtifact'] = {'runId': 7, 'attempt': 1, 'payloadSha256': 'c' * 64}
            return b'helper'
        with patch.object(operator, '_check_target_space', return_value={'backupBytes': 1}), \
             patch.object(operator, '_check_local_space', return_value=[]), \
             patch.object(operator, 'validate_sha_and_ci', return_value={'sourceSha': SHA, 'runId': 7, 'attempt': 1}), \
             patch.object(operator, 'fetch_cms_candidate_artifact', return_value=b'cms'), \
             patch.object(operator, 'fetch_host_helper_artifact', side_effect=helper), \
             patch.object(operator, '_host_helper_runtime_identity', return_value='d' * 64), \
             patch.object(operator, 'install_staging194_host_helper') as install, \
             patch.object(operator, 'make_archive', return_value=(b'archive', 'e' * 64)), \
             patch.object(operator, 'ssh_remote', side_effect=ssh):
            with self.assertRaisesRegex(operator.Refusal, 'journal identity mismatch'):
                operator.invoke(args)
        install.assert_not_called()
        updates = [cmd for cmd in calls if cmd[0] == 'cms-update']
        self.assertEqual(len(updates), 1)
        self.assertIn('--expected-host-helper-identity', updates[0])


if __name__ == '__main__':
    unittest.main()
