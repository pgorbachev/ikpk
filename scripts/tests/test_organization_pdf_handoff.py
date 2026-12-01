import array
import getpass
import hashlib
import json
import os
import socket
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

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

    def test_bad_preflight_digest_keeps_legacy_serving_permissions(self):
        source, _, _ = self.candidate(109)
        self.root.chmod(0o2775)
        self.release_root.chmod(0o2775)
        with self.assertRaisesRegex(rehearsal_host.HostFailure, 'sealed release digest mismatch'):
            rehearsal_host._activate_cms_pdf_release(self.config, {
                'releaseId': source.name, 'expectedCurrent': 'releases/legacy-static', 'treeDigest': '9' * 64,
            })
        self.assertEqual(self.current.resolve(), self.old)
        self.assertEqual(os.stat(self.root).st_mode & 0o7777, 0o2775)
        self.assertEqual(os.stat(self.release_root).st_mode & 0o7777, 0o2775)

    def test_protected_preflight_requires_the_dialog_link_before_switching(self):
        source, _, _ = self.candidate(110)
        (source / 'oplata/index.html').unlink()
        with self.assertRaisesRegex(rehearsal_host.HostFailure, 'payment dialog'):
            self.switch(source, 'releases/legacy-static')
        self.assertEqual(self.current.resolve(), self.old)

    def test_recovery_cancels_an_intent_interrupted_before_preparation_write(self):
        source, _, _ = self.candidate(111)
        session = rehearsal_host._static_main_managed_pdf_session(self.config)
        publisher = rehearsal_host._PUBLICATION_REMOTE_MODULE
        write_json = publisher.write_json
        child = os.fork()
        if child == 0:
            try:
                def interrupted(file, value):
                    if file == session.preparation:
                        os._exit(41)
                    write_json(file, value)
                publisher.write_json = interrupted
                self.switch(source, 'releases/legacy-static')
            finally:
                os._exit(1)
        self.assertEqual(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]), 41)
        self.assertEqual(self.current.resolve(), self.old)
        self.assertTrue(Path(session.pending).exists())
        self.assertFalse(Path(session.preparation).exists())
        self.assertEqual(rehearsal_host._activate_cms_pdf_release(self.config, {'recoverPending': True}),
                         {'status': 'cancelled', 'releaseId': source.name})
        self.assertFalse(Path(session.pending).exists())
        self.assertEqual(self.current.resolve(), self.old)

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

    def test_failed_http_after_switch_is_recovered_without_reopening_a_retired_url(self):
        first, retired, _ = self.candidate(105)
        self.switch(first, 'releases/legacy-static')
        second, active, expected = self.candidate(106)
        self.config['siteBaseUrl'] = 'https://example.invalid'
        with patch.object(rehearsal_host, '_verify_managed_pdf_serving', side_effect=rehearsal_host.HostFailure('probe failed')):
            with self.assertRaisesRegex(rehearsal_host.HostFailure, 'probe failed'):
                self.switch(second, f'releases/{first.name}')
        self.assertEqual(self.current.resolve(), self.release_root / second.name)
        self.assertFalse((self.current / retired).exists())
        with patch.object(rehearsal_host, '_verify_managed_pdf_serving') as probe:
            self.assertEqual(rehearsal_host._activate_cms_pdf_release(self.config, {'recoverPending': True}),
                             {'status': 'completed', 'releaseId': second.name})
            probe.assert_called_once()
        self.assertEqual((self.current / active).read_bytes(), expected)
        self.assertFalse((self.current / retired).exists())

    def test_socket_transfers_the_same_lock_file_and_bounded_json(self):
        lock = self.root / '.publication.lock'
        lock.touch(mode=0o600)
        original_fd = os.open(lock, os.O_RDWR)
        try:
            client, server = socket.socketpair()
            with client, server:
                client.sendmsg([b'{"recoverPending":true}'],
                               [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [original_fd]))])
                client.shutdown(socket.SHUT_WR)
                request, received = rehearsal_host._read_cms_handoff(server)
                try:
                    self.assertEqual(request, {'recoverPending': True})
                    self.assertEqual(os.fstat(received).st_ino, os.fstat(original_fd).st_ino)
                finally:
                    os.close(received)
        finally:
            os.close(original_fd)

    def test_protected_cms_handoff_accepts_the_exact_staging_disabled_payment_profile(self):
        candidate, _, _ = self.candidate(118)
        self.root.chmod(0o2775)
        self.release_root.chmod(0o2775)
        config = {**self.config, 'profile': 'staging194',
                  'siteBaseUrl': 'https://194.226.99.10', 'staticMainReleasePolicy': 'ci-only-approved'}
        manifest_path = candidate / '.ikpk-managed-pdfs.json'
        manifest = json.loads(manifest_path.read_bytes())
        manifest['offerUrl'] = None
        manifest_path.write_text(json.dumps(manifest))
        (candidate / 'oplata/index.html').write_text('<p>Payment disabled on staging</p>')
        rehearsal_host._static_main_managed_pdf_session(config)
        digest = rehearsal_host._PUBLICATION_REMOTE_MODULE.tree_digest(str(candidate))
        with patch.object(rehearsal_host, '_verify_managed_pdf_serving'):
            result = rehearsal_host._activate_cms_pdf_release(config, {
                'releaseId': candidate.name, 'expectedCurrent': 'releases/legacy-static', 'treeDigest': digest,
            })
        self.assertEqual(result['releaseId'], candidate.name)
        self.assertEqual((self.root / '.managed-pdf-sealed').stat().st_mode & 0o7777, 0o700)
        self.assertEqual((self.root / '.managed-pdf-quarantine').stat().st_mode & 0o7777, 0o700)

    def test_forward_verification_binds_live_pointer_protected_tree_and_pdfs(self):
        candidate, file, _ = self.candidate(119)
        selected, session = self.switch(candidate, 'releases/legacy-static')
        request = {'verifyActiveReleaseId': candidate.name, 'expectedCurrent': 'releases/' + candidate.name}
        config = {**self.config, 'siteBaseUrl': 'https://ikpk.su', 'siteReleaseUrl': 'https://ikpk.su/release.json'}
        with (patch.object(rehearsal_host, '_verify_managed_pdf_serving') as verify,
              patch.object(rehearsal_host, '_read_served_release', return_value=selected)):
            self.assertEqual(rehearsal_host._activate_cms_pdf_release(config, request), selected)
            verify.assert_called_once_with(config, session.managed_pdf_state_value()['committed'])
        with self.assertRaisesRegex(rehearsal_host.HostFailure, 'current release'):
            rehearsal_host._activate_cms_pdf_release(config, {**request, 'expectedCurrent': 'releases/elsewhere'})
        (self.current / file).write_bytes(b'%PDF-1.7 modified')
        with self.assertRaisesRegex(rehearsal_host.HostFailure, 'protected|digest'):
            rehearsal_host._activate_cms_pdf_release(config, request)

    def test_forward_verification_refuses_stale_public_release_even_when_pdf_checks_pass(self):
        candidate, _, _ = self.candidate(120)
        selected, session = self.switch(candidate, 'releases/legacy-static')
        request = {'verifyActiveReleaseId': candidate.name, 'expectedCurrent': 'releases/' + candidate.name}
        config = {**self.config, 'siteBaseUrl': 'https://ikpk.su', 'siteReleaseUrl': 'https://ikpk.su/release.json'}
        stale = json.dumps({**selected, 'snapshotId': 'snap:' + 'c' * 64})
        with (patch.object(rehearsal_host, '_verify_managed_pdf_serving'),
              patch.object(rehearsal_host, 'run', return_value=SimpleNamespace(stdout=stale))):
            with self.assertRaisesRegex(rehearsal_host.HostFailure, 'served /release.json'):
                rehearsal_host._activate_cms_pdf_release(config, request)
        self.assertEqual(self.current.resolve(), self.release_root / candidate.name)
        self.assertIsNone(session.managed_pdf_state_value()['intent'])

    def test_raw_pdf_routes_wait_for_old_nginx_workers_to_exit(self):
        marker = self.root / 'host-publication.json'
        locations = marker.with_name('managed-pdf-locations.conf')
        locations.write_text('# previous configuration')
        config = {**self.config, 'sitePublicationMarker': str(marker), 'nginxBinary': 'nginx',
                  'nginxService': 'nginx.service', 'currentStatic': '/var/www/ikpk/current',
                  'mediaRoots': [{'path': '/opt/ikpk-cms/shared/uploads', 'prefix': '/uploads/'}]}
        manifest = {'active': [{'url': '/documents/site/version.pdf', 'aliases': ['/uploads/legacy.pdf']}],
                    'retired': []}
        calls = []
        info = locations.lstat()
        root_stat = SimpleNamespace(st_mode=0o100644, st_uid=0, st_nlink=info.st_nlink)
        def run(*args, **kwargs):
            calls.append(args[0][-2:])
            return SimpleNamespace(stdout=f'# configuration file {locations}:', stderr='')
        with (patch.object(Path, 'lstat', return_value=root_stat),
              patch.object(rehearsal_host, 'run', side_effect=run),
              patch.object(rehearsal_host, '_nginx_worker_pids', side_effect=lambda _: calls.append('old workers') or {101}),
              patch.object(rehearsal_host, '_wait_nginx_workers_exit', side_effect=lambda pids, **kw: calls.append(pids))):
            rehearsal_host._prepare_managed_upload_locations(config, manifest)
        self.assertEqual(calls, ['old workers', ['nginx', '-T'], ['nginx', '-t'], ['reload', 'nginx.service'], {101}])

    def test_rejects_adopting_an_untracked_raw_media_route_after_first_managed_release(self):
        active, _, _ = self.candidate(132)
        self.switch(active, 'releases/legacy-static')
        candidate, _, pdf = self.candidate(133)
        raw = '/uploads/newly-managed.pdf'
        file = candidate / raw.removeprefix('/')
        file.parent.mkdir()
        file.write_bytes(pdf)
        path = candidate / '.ikpk-managed-pdfs.json'
        manifest = json.loads(path.read_bytes())
        manifest['active'][0]['aliases'].append(raw)
        path.write_text(json.dumps(manifest))
        with self.assertRaisesRegex(rehearsal_host.HostFailure, 'new raw PDF routes'):
            self.switch(candidate, 'releases/' + active.name)
        self.assertEqual(self.current.resolve(), self.release_root / active.name)

    def test_only_known_raw_upload_pdf_urls_use_the_active_static_pointer(self):
        committed = {
            'active': [{'url': '/documents/site/version.pdf', 'aliases': ['/uploads/legacy.pdf', '/media/uploads/legacy.pdf']}],
            'retired': ['/uploads/removed.pdf', '/media/uploads/removed.pdf', '/documents/site/removed.pdf'],
        }
        config = {'currentStatic': '/var/www/ikpk/current',
                  'mediaRoots': [{'path': '/opt/ikpk-cms/shared/uploads', 'prefix': '/uploads/'}]}
        snippet = rehearsal_host._managed_upload_locations(config, committed).decode()
        self.assertIn('location = "/uploads/legacy.pdf" {', snippet)
        self.assertIn('location = "/uploads/removed.pdf" {', snippet)
        self.assertEqual(snippet.count('if (!-f /var/www/ikpk/current/.ikpk-managed-pdfs.json)'), 2)
        self.assertEqual(snippet.count('set $ikpk_managed_pdf_base /opt/ikpk-cms/shared/uploads;'), 2)
        self.assertEqual(snippet.count('set $ikpk_managed_pdf_base /var/www/ikpk/current/uploads;'), 2)
        self.assertIn('alias "$ikpk_managed_pdf_base/removed.pdf";', snippet)
        self.assertNotIn('location = "/media/', snippet)
        self.assertNotIn('location ^~ /uploads/', snippet)


if __name__ == '__main__':
    unittest.main()
