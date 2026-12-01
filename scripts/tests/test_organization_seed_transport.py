import base64
import hashlib
import io
import json
import os
import tarfile
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path
from types import SimpleNamespace

from scripts.lib import rehearsal_host
from scripts.rehearsal import staging193


class OrganizationSeedTransportTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name).resolve()
        self.source = self.root / 'seed-input'
        self.source.mkdir(mode=0o700)
        (self.source / 'pdfs').mkdir(mode=0o700)
        self.database_root = self.root / 'data'
        self.database_root.mkdir()
        self.user = SimpleNamespace(pw_uid=os.geteuid(), pw_gid=os.getegid())
        self.pdf = b'%PDF-1.7\nSynthetic reviewed source\n%%EOF'
        self.digest = hashlib.sha256(self.pdf).hexdigest()
        self.pdf_path = f'pdfs/{self.digest}.pdf'
        (self.source / self.pdf_path).write_bytes(self.pdf)
        manifest = json.dumps({'schemaVersion': 1, 'operationId': 'organization-stage-test',
                               'documents': [{'file': self.pdf_path, 'sha256': self.digest}]}).encode()
        (self.source / 'seed.json').write_bytes(manifest)
        self.manifest_digest = hashlib.sha256(manifest).hexdigest()

    def test_operator_and_host_transfer_exact_data_without_executing_a_seed_module(self):
        binding = staging193.organization_seed_payload(self.source, self.manifest_digest,
                                                        'organization-stage-test')
        self.assertNotIn(str(self.source), json.dumps(binding))
        sealed = rehearsal_host._store_organization_seed(self.database_root, self.user, binding,
                                                         'organization-stage-test')
        self.assertEqual((sealed / self.pdf_path).read_bytes(), self.pdf)
        self.assertEqual(hashlib.sha256((sealed / 'seed.json').read_bytes()).hexdigest(), self.manifest_digest)
        self.assertEqual(os.stat(sealed).st_mode & 0o777, 0o700)
        self.assertEqual(rehearsal_host._store_organization_seed(self.database_root, self.user, binding,
                                                                'organization-stage-test'), sealed)

    def test_candidate_audit_is_readonly_and_must_bind_the_seed_hash_and_database_bytes(self):
        candidate = self.database_root / "candidate.db"
        candidate.write_bytes(b"synthetic candidate fixture")
        receipt = self.database_root / "receipt.json"
        vault = self.database_root / "private-documents"
        vault.mkdir()
        artifact = self.root / "artifact"
        dependencies = self.root / "dependencies"
        operation = "organization-stage-test"
        config = {"nodeBinary": "/usr/bin/node"}
        digest = hashlib.sha256(candidate.read_bytes()).hexdigest()
        response = {"passed": True, "operationId": operation, "seedSha256": self.manifest_digest,
                    "candidateDatabaseSha256": digest}
        with patch.object(rehearsal_host, "_run_as_cms", return_value=json.dumps(response)) as run:
            rehearsal_host._verify_prepared_organization_seed(
                config, artifact, dependencies, candidate, receipt, operation, self.source, self.manifest_digest, vault)
        argv = run.call_args.args[2]
        self.assertIn("verify-organization-seed", argv)
        self.assertEqual(run.call_args.kwargs["read_only_path"],
                         [artifact, dependencies, self.source, vault, candidate, receipt])
        self.assertEqual(run.call_args.kwargs["environment"], {"IKPK_PRIVATE_DOCUMENTS_ROOT": str(vault)})
        response["candidateDatabaseSha256"] = "0" * 64
        with patch.object(rehearsal_host, "_run_as_cms", return_value=json.dumps(response)):
            with self.assertRaisesRegex(rehearsal_host.HostFailure, "audit differs"):
                rehearsal_host._verify_prepared_organization_seed(
                    config, artifact, dependencies, candidate, receipt, operation, self.source, self.manifest_digest, vault)

    def test_rejects_hash_valid_archive_with_unreviewed_members(self):
        payload = io.BytesIO()
        with tarfile.open(fileobj=payload, mode='w:gz') as archive:
            item = tarfile.TarInfo('seed.mjs')
            item.size = len(self.pdf)
            archive.addfile(item, io.BytesIO(self.pdf))
        raw = payload.getvalue()
        binding = {'archiveBase64': base64.b64encode(raw).decode(),
                   'archiveSha256': hashlib.sha256(raw).hexdigest(), 'seedSha256': self.manifest_digest}
        with self.assertRaisesRegex(rehearsal_host.HostFailure, 'organization seed archive.*member'):
            rehearsal_host._store_organization_seed(self.database_root, self.user, binding,
                                                     'organization-stage-test')
        self.assertFalse((self.database_root / 'organization-seed').exists())


if __name__ == '__main__':
    unittest.main()
