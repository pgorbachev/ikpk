"""Contract tests for disposable paired 194; no real host or network calls."""
import hashlib
import json
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from scripts.rehearsal import staging193 as operator

SHA = 'a' * 40


class DisposableOperatorTests(unittest.TestCase):
    def run_operation(self, *, changed=False, pause=False, with_review=False):
        admitted = {'sourceSha': SHA, 'runId': 12, 'attempt': 1}
        calls = []
        review = json.dumps({'operationId': 'stand-op', 'sourceSha': SHA}).encode()
        with tempfile.TemporaryDirectory() as tmp:
            args = SimpleNamespace(profile='staging194', host=operator.TARGET_HOST,
                command='cms-update', operation_id='stand-op', source_sha=SHA,
                backup_dir=tmp, migration_review='review.json' if with_review else None,
                migration_review_sha256='b' * 64 if with_review else None,
                organization_seed_dir=tmp if with_review else None,
                organization_seed_sha256='c' * 64 if with_review else None,
                seminar_proof_artifact='proof.tar' if with_review else None,
                seminar_proof_sha256='d' * 64 if with_review else None)
            def ssh(arguments, input_bytes=None, **kwargs):
                calls.append((arguments, input_bytes))
                if arguments[0] == 'status':
                    return json.dumps({'operationId': 'stand-op', 'phase': 'idle'}).encode()
                if arguments[0] != 'cms-update':
                    self.fail('unexpected host operation: ' + arguments[0])
                if sum(call[0][0] == 'cms-update' for call in calls) == 1:
                    return json.dumps({'operationId': 'stand-op', 'sourceSha': SHA, 'backupPolicy': 'staging-local-v1',
                                       'phase': 'fenced', 'disposableContinuationRequired': True}).encode()
                return json.dumps({'phase': 'fenced', 'migrationPaused': True,
                    'pause': {'reason': 'review required'}} if pause else {'phase': 'cms-activated'}).encode()
            current = {**admitted, 'attempt': 2} if changed else dict(admitted)
            with patch.object(operator, 'validate_sha_and_ci', side_effect=[dict(admitted), current]) as ci, \
                 patch.object(operator, 'fetch_cms_candidate_artifact', return_value=b'candidate'), \
                 patch.object(operator, 'make_archive', return_value=(b'archive', 'e' * 64)), \
                 patch.object(operator, 'migration_review_payload', return_value=review if with_review else None), \
                 patch.object(operator, 'organization_seed_payload', return_value={'digest': 'c' * 64}), \
                 patch.object(operator, 'admit_seminar_proof', return_value=b'proof'), \
                 patch.object(operator, 'migration_pause_summary', return_value={'migrationPaused': True}), \
                 patch.object(operator, 'ssh_remote', side_effect=ssh), \
                 patch.object(operator, 'persist_offhost_backup', side_effect=AssertionError('unexpected backup')):
                if changed:
                    with self.assertRaises(operator.Refusal):
                        operator.invoke(args)
                else:
                    result = operator.invoke(args)
                    if pause:
                        self.assertTrue(result['migrationPaused'])
                self.assertEqual(ci.call_count, 2, 'pinned admission must be rechecked before continuation')
            self.assertEqual(calls[0], (['status', '--operation-id', 'stand-op'], None))
            updates = [call for call in calls if call[0][0] == 'cms-update']
            self.assertEqual(len(updates), 1 if changed else 2)
            self.assertEqual(len(calls), len(updates) + 1)
            for call, _ in updates:
                self.assertEqual(call[call.index('--operation-id') + 1], 'stand-op')
                self.assertNotIn('--offhost-sha256', call)
                self.assertEqual(call[call.index('--source-sha') + 1], SHA)
            if not changed and with_review:
                command, payload = updates[1]
                self.assertIsNotNone(payload)
                self.assertEqual(command[command.index('--migration-review-sha256') + 1],
                                 hashlib.sha256(payload).hexdigest())
                self.assertIn('organizationSeed', json.loads(payload))

    def test_old_helper_refuses_new_contract_before_operation_or_export(self):
        calls = []
        args = SimpleNamespace(profile='staging194', host=operator.TARGET_HOST,
            command='cms-update', operation_id='new-op', source_sha=SHA, backup_dir=None)
        def old_helper(arguments, **kwargs):
            calls.append(arguments)
            # Old argument parsers must reject an unrecognised mandatory contract
            # before the helper can prepare, fence, or export anything.
            if arguments[0] == 'cms-update' and any(
                    item.startswith('--') and item not in {
                        '--operation-id', '--source-sha', '--provenance-b64',
                        '--archive-sha256', '--expected-host-helper-identity'}
                    for item in arguments):
                raise operator.Refusal('old helper does not support requested contract')
            if arguments[0] == 'status':
                return b'{"operationId":"new-op","phase":"idle"}'
            self.fail('old helper would have started an operation or exported backup')
        with patch.object(operator, 'validate_sha_and_ci', return_value={'sourceSha': SHA, 'runId': 12, 'attempt': 1}), \
             patch.object(operator, 'fetch_cms_candidate_artifact', return_value=b'candidate'), \
             patch.object(operator, 'make_archive', return_value=(b'archive', 'e' * 64)), \
             patch.object(operator, 'ssh_remote', side_effect=old_helper):
            with self.assertRaises(operator.Refusal):
                operator.invoke(args)
        self.assertEqual(calls[0], ['status', '--operation-id', 'new-op'])
        self.assertFalse(any(call[0] == 'export-backup' for call in calls))

    def test_status_identity_mismatch_refuses_before_mutating_host(self):
        for status in ({'operationId': 'other-op', 'sourceSha': SHA, 'phase': 'fenced'},
                       {'operationId': 'new-op', 'sourceSha': 'f' * 40, 'phase': 'fenced'}):
            with self.subTest(status=status):
                args = SimpleNamespace(profile='staging194', host=operator.TARGET_HOST,
                    command='cms-update', operation_id='new-op', source_sha=SHA, backup_dir=None)
                def ssh(arguments, **kwargs):
                    if arguments[0] != 'status':
                        self.fail('unexpected mutating host command: ' + arguments[0])
                    return json.dumps(status).encode()
                with patch.object(operator, 'validate_sha_and_ci',
                                  return_value={'sourceSha': SHA, 'runId': 12, 'attempt': 1}), \
                     patch.object(operator, 'fetch_cms_candidate_artifact', return_value=b'candidate'), \
                     patch.object(operator, 'make_archive', return_value=(b'archive', 'e' * 64)), \
                     patch.object(operator, 'ssh_remote', side_effect=ssh) as remote:
                    with self.assertRaises(operator.Refusal):
                        operator.invoke(args)
                self.assertEqual(remote.call_count, 1)

    def test_contradictory_host_response_refuses_before_backup_or_continuation(self):
        cases = [
            ({'operationId': 'new-op', 'phase': 'idle'},
             {'operationId': 'new-op', 'sourceSha': SHA, 'phase': 'fenced',
              'offhostBackupRequired': True, 'backupSha256': 'b' * 64}),
            ({'operationId': 'new-op', 'sourceSha': SHA, 'phase': 'fenced'},
             {'operationId': 'new-op', 'sourceSha': SHA, 'backupPolicy': 'staging-local-v1',
              'phase': 'fenced', 'disposableContinuationRequired': True}),
        ]
        for status, response in cases:
            with self.subTest(status=status):
                args = SimpleNamespace(profile='staging194', host=operator.TARGET_HOST,
                    command='cms-update', operation_id='new-op', source_sha=SHA, backup_dir=None)
                calls = []
                def ssh(arguments, **kwargs):
                    calls.append(arguments)
                    if arguments[0] == 'status': return json.dumps(status).encode()
                    if arguments[0] == 'cms-update' and sum(c[0] == 'cms-update' for c in calls) == 1:
                        return json.dumps(response).encode()
                    self.fail('unexpected export or continuation after contradictory response')
                with patch.object(operator, 'validate_sha_and_ci',
                                  return_value={'sourceSha': SHA, 'runId': 12, 'attempt': 1}), \
                     patch.object(operator, 'fetch_cms_candidate_artifact', return_value=b'candidate'), \
                     patch.object(operator, 'make_archive', return_value=(b'archive', 'e' * 64)), \
                     patch.object(operator, 'backup_root', side_effect=AssertionError('backup root accessed')), \
                     patch.object(operator, 'ssh_remote', side_effect=ssh):
                    with self.assertRaises(operator.Refusal):
                        operator.invoke(args)
                self.assertEqual([cmd[0] for cmd in calls], ['status', 'cms-update'])

    def test_disposable_response_requires_matching_id_sha_and_policy(self):
        good = {'operationId': 'new-op', 'sourceSha': SHA, 'backupPolicy': 'staging-local-v1',
                'phase': 'fenced', 'disposableContinuationRequired': True}
        for field in ('operationId', 'sourceSha', 'backupPolicy'):
            for replacement in (None, 'wrong'):
                with self.subTest(field=field, replacement=replacement):
                    response = dict(good)
                    if replacement is None: del response[field]
                    else: response[field] = replacement
                    args = SimpleNamespace(profile='staging194', host=operator.TARGET_HOST,
                        command='cms-update', operation_id='new-op', source_sha=SHA, backup_dir=None)
                    calls = []
                    def ssh(arguments, **kwargs):
                        calls.append(arguments)
                        if arguments[0] == 'status':
                            return json.dumps({'operationId': 'new-op', 'phase': 'idle'}).encode()
                        if arguments[0] == 'cms-update' and len(calls) == 2:
                            return json.dumps(response).encode()
                        self.fail('unexpected continuation after malformed response')
                    with patch.object(operator, 'validate_sha_and_ci',
                                      return_value={'sourceSha': SHA, 'runId': 12, 'attempt': 1}), \
                         patch.object(operator, 'fetch_cms_candidate_artifact', return_value=b'candidate'), \
                         patch.object(operator, 'make_archive', return_value=(b'archive', 'e' * 64)), \
                         patch.object(operator, 'backup_root', side_effect=AssertionError('backup root accessed')), \
                         patch.object(operator, 'ssh_remote', side_effect=ssh):
                        with self.assertRaises(operator.Refusal): operator.invoke(args)
                    self.assertEqual([cmd[0] for cmd in calls], ['status', 'cms-update'])

    def test_continuation_rechecks_ci_without_export_or_fake_digest(self):
        self.run_operation()

    def test_changed_ci_refuses_before_continuation(self):
        self.run_operation(changed=True)

    def test_review_seed_and_pause_survive_disposable_continuation(self):
        self.run_operation(with_review=True, pause=True)


if __name__ == '__main__':
    unittest.main()
