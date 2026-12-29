import hashlib
import json
import stat
import tempfile
import unittest
from pathlib import Path
from scripts.lib import rehearsal_host as host


def digest(data):
    return hashlib.sha256(data).hexdigest()


class PaymentTermsReleaseTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.dist = self.root / 'web' / 'dist'
        self.bundle = self.dist.parent / '.payment-terms' / 'dist'
        self.private = self.root / '.payment-terms'
        self.private.mkdir(mode=0o750)
        self.releases = self.root / 'releases'
        self.releases.mkdir()
        (self.dist / 'oplata').mkdir(parents=True)
        self.bundle.mkdir(parents=True)
        pdf = b'%PDF-1.4\nrelease'
        policy = b'policy'
        data = json.dumps(dict(mailEnabled=False, offerText='accept', consentText='consent',
                               offerLabel='offer', privacyLabel='policy', privacyUrl='/politika-konfidencialnosti',
                               offerSha256=digest(pdf), privacySha256=digest(policy),
                               offerUrl='/documents/site/' + digest(pdf) + '.pdf'), separators=(',', ':')).encode()
        (self.bundle / 'manifest.json').write_bytes(data)
        (self.bundle / 'offer.pdf').write_bytes(pdf)
        (self.bundle / 'privacy.txt').write_bytes(policy)
        (self.dist / 'documents/site').mkdir(parents=True)
        (self.dist / 'documents/site' / (digest(pdf) + '.pdf')).write_bytes(pdf)
        (self.dist / 'oplata/index.html').write_text('<form data-terms-revision="' + digest(data) + '">')

        (self.dist / 'politika-konfidencialnosti').mkdir()
        privacy = b'<article>policy</article>'
        (self.dist / 'politika-konfidencialnosti/index.html').write_bytes(privacy)
        pages = digest((self.dist / 'oplata/index.html').read_bytes()) + digest(privacy)
        (self.bundle / 'pages.sha256').write_bytes(digest(pages.encode()).encode())

    def test_change_without_revision_update_blocks_publication_and_restore(self):
        for page in ['oplata/index.html', 'politika-konfidencialnosti/index.html']:
            path = self.dist / page
            original = path.read_bytes()
            path.write_bytes(original + b'changed')
            with self.assertRaises(host.HostFailure):
                self.publish()
            path.write_bytes(original)
        release = self.publish()
        for page in ['oplata/index.html', 'politika-konfidencialnosti/index.html']:
            path = release / page
            original = path.read_bytes()
            for data in [original + b'changed', b'']:
                path.write_bytes(data)
                with self.assertRaises(host.HostFailure):
                    host._retain_payment_terms(release, self.private / release.name, self.private, release.name)
            path.write_bytes(original)

    def publish(self):
        return host._store_static({'staticReleaseRoot': str(self.releases)}, 'a'*40, '42',
                                  self.dist, host._tree_sha256(self.dist))

    def test_release_keeps_matching_private_bundle(self):
        target = self.publish()
        for item in self.bundle.iterdir():
            saved = self.private / target.name / item.name
            self.assertTrue(saved.exists())
            self.assertEqual(saved.read_bytes(), item.read_bytes())
            self.assertEqual(stat.S_IMODE(saved.stat().st_mode), 0o640)
        self.assertFalse((target / 'manifest.json').exists())
        self.assertEqual(self.publish(), target)

    def test_corrupt_or_removed_document_is_not_activated(self):
        (self.bundle / 'privacy.txt').write_bytes(b'changed')
        with self.assertRaises(host.HostFailure):
            self.publish()
        self.assertFalse(list(self.releases.iterdir()))

    def test_live_form_cannot_drop_the_marker_and_bundle(self):
        (self.dist / 'oplata/index.html').write_text('<form data-payment-role="prod">')
        with self.assertRaises(host.HostFailure):
            host._retain_payment_terms(self.dist, self.private / 'old', self.private, 'old')

    def test_invalid_manifest_is_rejected_even_when_all_hashes_match(self):
        manifest = self.bundle / 'manifest.json'
        data = json.loads(manifest.read_bytes())
        policy = digest((self.dist / 'politika-konfidencialnosti/index.html').read_bytes())
        for raw in [json.dumps(data), json.dumps(dict(data, consentText=''), separators=(',', ':'))]:
            manifest.write_text(raw)
            page = self.dist / 'oplata/index.html'
            page.write_text('<form data-terms-revision="' + digest(raw.encode()) + '">')
            (self.bundle / 'pages.sha256').write_text(digest((digest(page.read_bytes()) + policy).encode()))
            with self.assertRaises(host.HostFailure):
                self.publish()

    def test_unrelated_revision_fails_closed(self):
        (self.dist / 'oplata/index.html').write_text('<form data-terms-revision="' + '1'*64 + '">')
        with self.assertRaises(host.HostFailure):
            self.publish()
