"""Local disposable capacity omits only the off-host backup filesystem."""
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from scripts.rehearsal import staging193 as operator

SHA = 'a' * 40


class DisposableSpaceTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name).resolve()
        self.temp = self.root / 'temp'; self.temp.mkdir()
        self.checkout = self.root / 'checkout'; self.checkout.mkdir()
        self.backup = self.root / 'backup'; self.backup.mkdir()
        self.checked = []
        real_stat = Path.stat
        devices = {self.temp: 100, self.checkout: 200, self.backup: 300}
        class DeviceStat:
            def __init__(self, value, device):
                self._value = value
                self.st_dev = device
            def __getattr__(self, name):
                return getattr(self._value, name)
        def stat(path, *args, **kwargs):
            value = real_stat(path, *args, **kwargs)
            return DeviceStat(value, devices[path]) if path in devices else value
        def disk(path):
            self.checked.append(Path(path))
            return SimpleNamespace(total=10 << 30, used=0, free=10 << 30)
        for item in (patch.object(operator, 'ROOT', self.checkout),
                     patch.object(operator.tempfile, 'gettempdir', return_value=str(self.temp)),
                     patch.object(operator, '_source_tree_bytes', return_value=600_000_000),
                     patch.object(operator.shutil, 'disk_usage', side_effect=disk),
                     patch.object(Path, 'stat', new=stat)):
            item.start(); self.addCleanup(item.stop)

    def space(self, profile, policy):
        return operator._check_local_space(SHA, profile, 'cms-update', str(self.backup),
                                           backup_policy=policy,
                                           backup_required_bytes=900_000_000)

    def test_disposable_skips_backup_filesystem_but_retains_local_checks(self):
        report = self.space('staging194', 'staging-local-v1')
        self.assertEqual(set(self.checked), {self.temp, self.checkout})
        self.assertEqual({row['label'] for row in report}, {'temporary data', 'source checkout'})
        self.assertEqual({row['estimatedBytes'] for row in report}, {600_000_000})
        self.assertTrue(all(row['requiredBytes'] > row['estimatedBytes'] for row in report))

    def test_local_temp_or_checkout_shortage_still_refuses(self):
        for full in (self.temp, self.checkout):
            with self.subTest(full=full), patch.object(operator.shutil, 'disk_usage',
                    side_effect=lambda path: SimpleNamespace(total=10 << 30, used=0,
                        free=1 if Path(path) == full else 10 << 30)):
                with self.assertRaisesRegex(operator.Refusal, 'insufficient free space'):
                    self.space('staging194', 'staging-local-v1')

    def test_legacy_and_production_still_estimate_offhost_bytes(self):
        for profile in ('staging194', 'production-paired', 'initial-prod'):
            with self.subTest(profile=profile):
                self.checked.clear()
                report = self.space(profile, None)
                self.assertEqual(set(self.checked), {self.temp, self.checkout, self.backup})
                backup = next(row for row in report if row['label'] == 'off-host backup')
                self.assertEqual(backup['estimatedBytes'], 900_000_000)

    def test_disposable_policy_rejected_outside_exact_paired_staging_profile(self):
        for profile in ('production-paired', 'initial-prod', 'production-static', 'staging194-dev', 'unknown'):
            with self.subTest(profile=profile):
                self.checked.clear()
                with self.assertRaises(operator.Refusal):
                    self.space(profile, 'staging-local-v1')
                self.assertNotIn(self.backup, self.checked)

    def test_disposable_policy_rejected_for_staging_static_only(self):
        with self.assertRaises(operator.Refusal):
            operator._check_local_space(SHA, 'staging194', 'static-main', str(self.backup),
                                        backup_policy='staging-local-v1')

    def test_omitted_policy_preserves_legacy_backup_estimate(self):
        report = operator._check_local_space(SHA, 'staging194', 'cms-update', str(self.backup),
                                              backup_required_bytes=900_000_000)
        self.assertIn(self.backup, self.checked)
        self.assertEqual(next(row for row in report if row['label'] == 'off-host backup')['estimatedBytes'],
                         900_000_000)

    def test_target_capacity_is_checked_independently(self):
        response = b'{"filesystems":[{"path":"/194","freeBytes":99,"requiredBytes":100}]}'
        with patch.object(operator, 'ssh_remote', return_value=response) as ssh:
            with self.assertRaisesRegex(operator.Refusal, 'insufficient free space on target'):
                operator._check_target_space('staging194', 'op', 'cms-update')
        ssh.assert_called_once()
        self.assertEqual(ssh.call_args.kwargs['profile'], 'staging194')


if __name__ == '__main__':
    unittest.main()
