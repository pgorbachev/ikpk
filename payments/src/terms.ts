import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { openSync, closeSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export function hash(bytes: string | Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

export type Manifest = {
  mailEnabled: boolean;
  mailConsentText?: string;
  offerText: string;
  consentText: string;
  offerLabel: string;
  privacyLabel: string;
  offerUrl: string;
  privacyUrl: string;
  offerSha256: string;
  privacySha256: string;
};
export type Terms = { manifest: Manifest; revision: string; offer: Buffer; privacy: Buffer };

export function readTerms(directory: string): Terms {
  // Resolve a single release, even when the publication pointer changes.
  const root = realpathSync(directory);
  const read = (file: string, limit: number) => {
    const path = join(root, file);
    const stat = statSync(path);
    if (!stat.isFile() || !stat.size || stat.size > limit || realpathSync(path) !== path) throw Error('terms file');
    return readFileSync(path);
  };
  const raw = read('manifest.json', 65536);
  const m: Manifest = JSON.parse(raw.toString('utf8'));
  if (
    typeof m.mailEnabled !== 'boolean' ||
    ![m.offerText, m.consentText, m.offerLabel, m.privacyLabel, m.offerUrl, m.privacyUrl].every(
      (v) => typeof v === 'string' && v.trim(),
    ) ||
    !raw.equals(Buffer.from(JSON.stringify(m)))
  )
    throw Error('terms manifest');
  const offer = read('offer.pdf', 7500000);
  const privacy = read('privacy.txt', 7500000);
  if (
    offer.length + privacy.length > 7500000 ||
    !offer.subarray(0, 5).equals(Buffer.from('%PDF-')) ||
    hash(offer) !== m.offerSha256 ||
    hash(privacy) !== m.privacySha256
  )
    throw Error('terms mismatch');
  return { manifest: m, revision: hash(raw), offer, privacy };
}

// flock on the directory is shared by the CMS, SSH and paired publishers.
// The inherited descriptor stays open in Node until admission has finished.
export function lockTerms(env: NodeJS.ProcessEnv) {
  if (!env.PAYMENTS_WEB_ROOT || env.PAYMENTS_TERMS_DIR) return;
  const fd = openSync(
    join(env.PAYMENTS_WEB_ROOT, '.payment-terms'),
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const lock = spawnSync(
      'python3',
      ['-I', '-S', '-c', 'import fcntl; fcntl.flock(3,fcntl.LOCK_SH|fcntl.LOCK_NB)'],
      { timeout: 1500, stdio: ['ignore', 'ignore', 'ignore', fd] },
    );
    if (lock.status !== 0) throw Error('publication busy');
    return () => closeSync(fd);
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}

export function activeTerms(env: NodeJS.ProcessEnv, dataDir: string) {
  if (env.PAYMENTS_TERMS_DIR) return readTerms(env.PAYMENTS_TERMS_DIR);
  if (!env.PAYMENTS_WEB_ROOT) return readTerms(join(dataDir, 'terms'));
  const root = realpathSync(env.PAYMENTS_WEB_ROOT);
  const pointer = join(root, 'current');
  const release = realpathSync(pointer);
  if (dirname(release) !== join(root, 'releases')) throw Error('unexpected release');
  const folder = join(root, '.payment-terms', basename(release));
  if (realpathSync(folder) !== folder) throw Error('unexpected terms');
  const terms = readTerms(folder);
  const url = terms.manifest.offerUrl;
  if (!/^\/documents\/(?:site\/[a-f0-9]{64}|publichnaya-oferta-s-pechatyu)\.pdf$/.test(url))
    throw Error('unexpected offer path');
  const publicOffer = join(release, url);
  if (
    realpathSync(publicOffer) !== publicOffer ||
    statSync(publicOffer).size !== terms.offer.length ||
    !readFileSync(publicOffer).equals(terms.offer)
  )
    throw Error('offer differs');
  const page = readFileSync(join(release, 'oplata', 'index.html'), 'utf8');
  const privacy = readFileSync(join(release, 'politika-konfidencialnosti', 'index.html'));
  if (hash(hash(page) + hash(privacy)) !== readFileSync(join(folder, 'pages.sha256'), 'ascii'))
    throw Error('pages differ');
  const markers = page.match(/data-terms-revision="[^"]*"/g);
  if (
    markers?.length !== 1 ||
    markers[0] !== 'data-terms-revision="' + terms.revision + '"' ||
    realpathSync(pointer) !== release
  )
    throw Error('stale release');
  return terms;
}

// The static page pins the base manifest, including the optional second wording.
// Changing the mode selects a text, never a document or a client-supplied value.
export function mailEdition(base: Terms): Terms | undefined {
  const consentText = base.manifest.mailConsentText;
  if (base.manifest.mailEnabled || typeof consentText !== 'string' ||
      !consentText.trim() || consentText === base.manifest.consentText) return;
  const manifest = { ...base.manifest, mailEnabled: true, consentText };
  return { ...base, manifest, revision: hash(JSON.stringify(manifest)) };
}

export function evidence(m: Manifest) {
  return { confirmationId: 'IK-' + randomBytes(16).toString('hex'), ...evidenceRevisions(m) };
}

export function evidenceRevisions(m: Manifest) {
  return {
    offerRevision: hash(JSON.stringify([m.offerText, m.offerSha256])),
    consentRevision: hash(JSON.stringify([m.consentText, m.privacySha256])),
  };
}

export function moscowTime(createdAt: string) {
  return new Date(Date.parse(createdAt) + 10800000).toISOString().replace('Z', '+03:00');
}
