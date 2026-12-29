import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stagePaymentTerms, switchCurrent } from '../src/seminar-management/site-refresh-operation.js';

function setup(t, managed) {
  const root = mkdtempSync(join(tmpdir(), 'ikpk-private-publication-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const web = join(root, 'web');
  const source = join(web, '.payment-terms', 'dist');
  const site = join(root, 'site');
  const parent = join(site, managed ? '.cms-publication-candidates' : '.payment-terms');
  const release = join(site, managed ? '.cms-publication-candidates' : 'releases', 'content-123');
  const target = join(parent, managed ? 'content-123.terms' : 'content-123');
  mkdirSync(parent, { recursive: true });
  chmodSync(parent, managed ? 0o700 : 0o2750);
  for (const dir of [source, join(release, 'oplata'), join(release, 'documents/site')]) mkdirSync(dir, { recursive: true });
  const sha = data => createHash('sha256').update(data).digest('hex');
  const offer = '%PDF-sample';
  const policy = 'Политика';
  const offerUrl = '/documents/site/' + sha(offer) + '.pdf';
  const manifest = JSON.stringify({ offerUrl, offerSha256: sha(offer), privacySha256: sha(policy) });
  writeFileSync(join(release, offerUrl), offer);
  writeFileSync(join(release, 'oplata/index.html'), `<form data-payment-role="prod" data-terms-revision="${sha(manifest)}"></form>`);
  writeFileSync(join(source, 'manifest.json'), manifest);
  writeFileSync(join(source, 'offer.pdf'), offer);
  writeFileSync(join(source, 'privacy.txt'), policy);
  return { site, source, target, parent, release, manifest, offerUrl,
    publish: () => stagePaymentTerms(web, site, 'content-123', release, managed) };
}

for (const managed of [true, false]) {
  test(`private payment publication (managed=${managed}) stays outside the web tree and cannot replace a release`, t => {
    const { publish, target, release, parent, manifest } = setup(t, managed);
    assert.equal(publish(), target);
    assert.equal(lstatSync(target).mode & 0o777, managed ? 0o700 : 0o750);
    const files = readdirSync(target);
    assert.deepEqual(files.sort(), ['manifest.json', 'offer.pdf', 'privacy.txt']);
    for (const name of files) {
      const file = lstatSync(join(target, name));
      assert.equal(file.mode & 0o777, managed ? 0o600 : 0o640);
      assert.equal(file.gid, lstatSync(parent).gid);
      assert.equal(existsSync(join(release, name)), false);
    }
    assert.throws(publish, { code: 'EEXIST' });
    assert.equal(readFileSync(join(target, 'manifest.json'), 'utf8'), manifest);
  });

  test(`private payment publication (managed=${managed}) fails before handoff on invalid access or changed bytes`, t => {
    const { source, parent, publish, target, release, offerUrl } = setup(t, managed);
    chmodSync(parent, 0o755);
    assert.throws(publish, /directory is not provisioned/);
    chmodSync(parent, managed ? 0o700 : 0o2750);
    for (const file of [join(release, offerUrl), join(release, 'oplata/index.html'), join(source, 'privacy.txt'), join(source, 'offer.pdf')]) {
      const original = readFileSync(file);
      writeFileSync(file, 'changed');
      assert.throws(publish, /do not match/);
      writeFileSync(file, original);
    }
    rmSync(join(source, 'offer.pdf'));
    symlinkSync(join(release, offerUrl), join(source, 'offer.pdf'));
    assert.throws(publish, /unsafe payment terms file/);
    assert.equal(existsSync(target), false);
  });
}

test('unmanaged restore refuses missing or mismatched private terms before switching', t => {
  const { site, target, publish } = setup(t, false);
  mkdirSync(join(site, 'releases/active'));
  symlinkSync('releases/active', join(site, 'current'));
  const activate = () => switchCurrent(site, 'content-123', 'releases/active');
  assert.throws(activate, { code: 'ENOENT' });
  publish();
  const offer = readFileSync(join(target, 'offer.pdf'));
  writeFileSync(join(target, 'offer.pdf'), 'mismatch');
  assert.throws(activate, /do not match/);
  assert.equal(readlinkSync(join(site, 'current')), 'releases/active');
  writeFileSync(join(target, 'offer.pdf'), offer);
  activate();
  assert.equal(readlinkSync(join(site, 'current')), 'releases/content-123');
});
