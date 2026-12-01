import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readOrganizationSeedManifest } from '../scripts/organization-content-seed-manifest.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ikpk-org-seed-manifest-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  chmodSync(root, 0o700);
  const pdf = Buffer.from('%PDF-1.7\nSynthetic fixture');
  mkdirSync(join(root, 'pdfs'), { mode: 0o700 });
  writeFileSync(join(root, 'pdfs', `${sha(pdf)}.pdf`), pdf, { mode: 0o600 });
  const data = {
    schemaVersion: 1,
    operationId: 'org-seed-fixture-1',
    evidence: { stageSnapshotSha256: 'a'.repeat(64), productionSnapshotSha256: 'b'.repeat(64) },
    source: { signedSha256: sha(pdf), unsignedSha256: 'c'.repeat(64) },
    documents: [{ key: 'signed', name: 'Signed offer', purpose: 'payment_offer_signed', sourceSha256: sha(pdf), sha256: sha(pdf), file: `pdfs/${sha(pdf)}.pdf`, originalName: 'offer.pdf', aliases: [] }],
    organization: { title: 'Organization', intro: '<p>Intro</p>', renderedHtml: '<main>HTML</main>', sections: [{ anchor: '1', kind: 'basic', title: 'Basic', details: [], programs: [], documents: [] }] },
    privacy: { title: 'Privacy', body_html: '<p>Privacy</p>' },
  };
  const bytes = Buffer.from(JSON.stringify(data));
  writeFileSync(join(root, 'seed.json'), bytes, { mode: 0o600 });
  return { root, bytes, data, pdf };
}

test('reads operation-bound JSON and exact PDF bytes from the fixed admitted layout', (t) => {
  const f = fixture(t);
  const result = readOrganizationSeedManifest({ directory: f.root, expectedSeedSha256: sha(f.bytes), operationId: 'org-seed-fixture-1' });
  assert.equal(result.operationId, 'org-seed-fixture-1', 'parsed manifest retains the operation ID that was validated against its bytes');
  assert.equal(result.seedSha256, sha(f.bytes));
  assert.equal(result.seed.documents[0].bytes.toString(), f.pdf.toString());
  assert.deepEqual(result.documentDigests, [{ file: `pdfs/${sha(f.pdf)}.pdf`, sha256: sha(f.pdf) }]);
});

test('rejects altered manifest bytes, wrong operation, and an unbound PDF file', (t) => {
  const f = fixture(t);
  assert.throws(() => readOrganizationSeedManifest({ directory: f.root, expectedSeedSha256: 'd'.repeat(64), operationId: 'org-seed-fixture-1' }), /independently admitted SHA-256/);
  assert.throws(() => readOrganizationSeedManifest({ directory: f.root, expectedSeedSha256: sha(f.bytes), operationId: 'other-operation' }), /operationId/);
  const bytes = Buffer.from('%PDF-1.7\nChanged');
  writeFileSync(join(f.root, 'pdfs', `${sha(f.pdf)}.pdf`), bytes, { mode: 0o600 });
  assert.throws(() => readOrganizationSeedManifest({ directory: f.root, expectedSeedSha256: sha(f.bytes), operationId: 'org-seed-fixture-1' }), /PDF SHA-256/);
});
