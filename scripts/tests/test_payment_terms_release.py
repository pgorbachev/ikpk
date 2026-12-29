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
        data = json.dumps(dict(offerSha256=digest(pdf), privacySha256=digest(policy),
                               offerUrl='/documents/site/' + digest(pdf) + '.pdf')).encode()
        (self.bundle / 'manifest.json').write_bytes(data)
        (self.bundle / 'offer.pdf').write_bytes(pdf)
        (self.bundle / 'privacy.txt').write_bytes(policy)
        (self.dist / 'documents/site').mkdir(parents=True)
        (self.dist / 'documents/site' / (digest(pdf) + '.pdf')).write_bytes(pdf)
        (self.dist / 'oplata/index.html').write_text('<form data-terms-revision="' + digest(data) + '">')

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

    def test_unrelated_revision_fails_closed(self):
        (self.dist / 'oplata/index.html').write_text('<form data-terms-revision="' + '1'*64 + '">')
        with self.assertRaises(host.HostFailure):
            self.publish()
