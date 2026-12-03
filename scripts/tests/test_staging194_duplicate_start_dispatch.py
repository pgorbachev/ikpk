"""Conflicting durable starts must fail closed at every public host entry point."""
import base64
import json
import tempfile
import unittest
from argparse import Namespace
from contextlib import nullcontext
from pathlib import Path
from unittest.mock import patch

from scripts.lib import rehearsal_host as host
from scripts.lib.rehearsal_state import RehearsalRefusal, RehearsalState

SHA = 'a' * 40


class DuplicateStartDispatchTests(unittest.TestCase):
    def test_conflicting_policies_refuse_status_update_and_recovery_with_or_without_marker(self):
        for action in ('status', 'cms-update', 'recover'):
            for marker_present in (True, False):
                for local_first in (True, False):
                    with self.subTest(action=action, marker_present=marker_present, local_first=local_first), \
                         tempfile.TemporaryDirectory() as temp:
                        root = Path(temp).resolve()
                        state = RehearsalState(root)
                        state.begin('op', SHA, {'cmsPath': '/old/cms', 'staticPath': '/old/static'})
                        original = json.loads(state.journal_path.read_text().splitlines()[0])
                        local = {**original, 'backupPolicy': 'staging-local-v1'}
                        legacy = dict(original)
                        rows = [local, legacy] if local_first else [legacy, local]
                        state.journal_path.write_text(''.join(json.dumps(row) + '\n' for row in rows))
                        if not marker_present: state.marker_path.unlink()
                        before = state.journal_path.read_bytes()
                        args = Namespace(profile='staging194', action=action, operation_id='op', source_sha=SHA,
                            provenance_b64=base64.b64encode(b'{}').decode(), archive_sha256='b' * 64,
                            staging_local_backup=True, staging_local_continue=False, offhost_sha256=None,
                            backup_sha256=None)
                        config = {'profile': 'staging194', 'stateDir': str(root),
                                  'maintenanceFlag': str(root / 'maintenance.flag')}
                        with patch.object(host.os, 'geteuid', return_value=0), \
                             patch.object(host, '_root_config', return_value=config), \
                             patch.object(host, '_configure_profile_temp'), \
                             patch.object(host, '_destination_publication_lock', return_value=nullcontext()), \
                             patch.object(host, '_read_site_publication_marker', return_value=None), \
                             patch.object(host, '_assert_site_refresh_idle'), \
                             patch.object(host, '_assert_site_publication_admission'), \
                             patch.object(host, '_cms_update', side_effect=AssertionError('update invoked')) as update, \
                             patch.object(host, '_recover', side_effect=AssertionError('recovery invoked')) as recover:
                            with self.assertRaises((host.HostFailure, RehearsalRefusal)):
                                host.dispatch(args)
                        update.assert_not_called(); recover.assert_not_called()
                        self.assertEqual(state.journal_path.read_bytes(), before)
                        self.assertEqual(state.marker_path.exists(), marker_present)


if __name__ == '__main__':
    unittest.main()
