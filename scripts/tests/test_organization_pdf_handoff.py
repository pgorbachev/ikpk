import getpass
import hashlib
import json
import os
import tempfile
import unittest
from pathlib import Path

from scripts.lib import rehearsal_host


class OrganizationPdfHandoffTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name).resolve()
        self.release_root = self.root / 'releases'
        self.release_root.mkdir(mode=0o775)
        self.old = self.release_root / 'legacy-static'
        self.old.mkdir()
        (self.old / 'index.html').write_text('legacy site')
        self.current = self.root / 'current'
        self.current.symlink_to('releases/legacy-static')
        self.inbox = self.root / '.cms-publication-candidates'
        self.inbox.mkdir(mode=0o700)
        self.config = {'staticReleaseRoot': str(self.release_root), 'currentStatic': str(self.current),
                       'profile': 'production-static', 'cmsUser': getpass.getuser()}

    def candidate(self, suffix):
        operation = f'content-{suffix}'
        candidate = self.inbox / operation
        candidate.mkdir()
        pdf = f'%PDF-1.7\nSynthetic offer {suffix}\n%%EOF'.encode()
        route = f'/documents/site/{suffix:064x}.pdf'
        relative = route.removeprefix('/')
        (candidate / relative).parent.mkdir(parents=True)
        (candidate / relative).write_bytes(pdf)
        (candidate / 'oplata').mkdir()
        (candidate / 'oplata/index.html').write_text(
            f'<div id="payment-dialog-root"><label for="payment-offer"><a href="{route}">Оферта</a></label></div>'
        )
        (candidate / 'release.json').write_text(json.dumps({'commit': 'a' * 40, 'snapshotId': 'snap:' + 'b' * 64}))
        manifest = {'version': 1, 'offerUrl': route,
                    'active': [{'url': route, 'sha256': hashlib.sha256(pdf).hexdigest(), 'aliases': []}]}
        (candidate / '.ikpk-managed-pdfs.json').write_text(json.dumps(manifest))
        return candidate, relative, pdf

    def switch(self, source, expected):
        session = rehearsal_host._static_main_managed_pdf_session(self.config)
        digest = rehearsal_host._PUBLICATION_REMOTE_MODULE.tree_digest(str(source))
        result = rehearsal_host._activate_cms_pdf_release(self.config, {
            'releaseId': source.name, 'expectedCurrent': expected, 'treeDigest': digest,
        })
        return result, session

    def test_handoff_clones_an_admitted_tree_then_switches_to_the_protected_bytes(self):
        source, relative, pdf = self.candidate(101)
        result, session = self.switch(source, 'releases/legacy-static')
        self.assertEqual(result['releaseId'], source.name)
        self.assertEqual(self.current.resolve(), self.release_root / source.name)
        self.assertNotEqual((self.current / relative).stat().st_ino, (source / relative).stat().st_ino)
        (source / relative).write_bytes(b'%PDF-1.7\nContent outside the protected tree')
        self.assertEqual((self.current / relative).read_bytes(), pdf)
        self.assertEqual(session.managed_pdf_state_value()['committed']['active'][0]['url'], '/' + relative)
        self.assertEqual(os.stat(self.release_root).st_mode & 0o022, 0)
        self.assertFalse(Path(session.pending).exists())

    def test_stale_cms_request_keeps_the_current_tree(self):
        source, _, _ = self.candidate(102)
        with self.assertRaisesRegex(rehearsal_host.HostFailure, 'current.*changed'):
            self.switch(source, 'releases/stale')
        self.assertEqual(self.current.resolve(), self.old)
        self.assertFalse((self.release_root / source.name).exists())

    def test_restore_cannot_reopen_a_retired_url_through_the_privileged_handoff(self):
        first, retired, _ = self.candidate(103)
        self.switch(first, 'releases/legacy-static')
        second, active, expected = self.candidate(104)
        _, session = self.switch(second, f'releases/{first.name}')
        with self.assertRaisesRegex(rehearsal_host.HostFailure, 'retired'):
            rehearsal_host._activate_cms_pdf_release(self.config, {
                'restoreReleaseId': first.name, 'expectedCurrent': f'releases/{second.name}',
            })
        self.assertEqual((self.current / active).read_bytes(), expected)
        self.assertFalse((self.current / retired).exists())
        self.assertIn('/' + retired, session.managed_pdf_state_value()['committed']['retired'])


if __name__ == '__main__':
    unittest.main()
