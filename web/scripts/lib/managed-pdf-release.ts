import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { parse, type DefaultTreeAdapterMap } from 'parse5';
import { PUBLIC_OFFER_STAMPED_HREF } from '../../src/lib/public-offer.ts';

const STAMPED_PURPOSE = 'payment_offer_signed';
const MANAGED_PATH = /^\/documents\/site\/[a-f0-9]{64}\.pdf$/u;
const DIGEST = /^[a-f0-9]{64}$/u;

type Entry = { url: string; sha256: string; aliases: string[]; purpose: string };

function legacyPath(value: unknown): string {
  if (typeof value !== 'string' || value !== value.normalize('NFC') ||
      !/^\/(?:[\p{L}\p{N}._~-]+\/)*[\p{L}\p{N}._~-]+\.pdf$/iu.test(value) ||
      value.split('/').some((part) => part === '.' || part === '..') || value.startsWith('/documents/site/')) {
    throw new Error('Invalid managed legacy PDF alias');
  }
  return value;
}

function aliasesOf(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('Invalid managed legacy PDF aliases');
  return value.map(legacyPath);
}

function documentEntries(value: unknown): Entry[] {
  if (!Array.isArray(value) || !value.length) throw new Error('Managed PDF collection is empty or invalid');
  const routes = new Set<string>();
  return value.map(({ url, sha256, aliases, purpose }) => {
    if (typeof url !== 'string' || !MANAGED_PATH.test(url) ||
        typeof sha256 !== 'string' || !DIGEST.test(sha256) ||
        !['payment_offer_signed', 'organization_offer_unsigned', 'general'].includes(purpose)) {
      throw new Error('Invalid managed PDF publication record');
    }
    const aliasPaths = aliasesOf(aliases);
    for (const route of [url, ...aliasPaths]) {
      if (routes.has(route)) throw new Error(`Duplicate managed PDF publication route ${route}`);
      routes.add(route);
    }
    return { url, sha256, aliases: aliasPaths, purpose };
  });
}

function* htmlFiles(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* htmlFiles(path);
    else if (entry.isFile() && entry.name.endsWith('.html')) yield path;
  }
}

function assertPaymentPlacement(dist: string, siteUrl: URL, stamped: Entry, signedAliases: string[], paymentEnabled: boolean) {
  const paths = new Set([stamped.url, PUBLIC_OFFER_STAMPED_HREF, ...stamped.aliases, ...signedAliases]);
  const hosts = new Set([siteUrl.hostname, 'ikpk.su', 'www.ikpk.su']);
  let requiredLinks = 0;
  for (const file of htmlFiles(dist)) {
    const paymentPage = file === join(dist, 'oplata', 'index.html');
    const pageUrl = new URL(relative(dist, file), siteUrl);
    type Node = DefaultTreeAdapterMap['node'];
    function visit(node: Node, withinDialog = false, withinConsent = false) {
      if ('attrs' in node) {
        const attribute = (name: string) => node.attrs.find((item) => item.name === name)?.value;
        withinDialog ||= attribute('id') === 'payment-dialog-root';
        withinConsent ||= withinDialog && node.tagName === 'label' && attribute('for') === 'payment-offer';
        const href = attribute('href');
        if (href && node.tagName === 'a') {
          let path: string | undefined;
          try {
            const target = new URL(href, pageUrl);
            if (hosts.has(target.hostname)) path = decodeURIComponent(target.pathname);
          } catch { /* Invalid links are handled by the site link checks. */ }
          if (path && paths.has(path)) {
            if (!paymentEnabled || !paymentPage || !withinConsent || path !== stamped.url) {
              throw new Error(`Link to the signed offer outside the payment dialog consent in ${relative(dist, file)}: ${href}`);
            }
            requiredLinks++;
          }
        }
      }
      if ('childNodes' in node) for (const child of node.childNodes) visit(child, withinDialog, withinConsent);
    }
    visit(parse(readFileSync(file, 'utf8')));
  }
  if (paymentEnabled && requiredLinks !== 1) throw new Error('Missing or duplicate signed offer link in the payment dialog consent');
}

function checkedPdf(directory: string, entry: Entry): Buffer {
  const file = join(directory, basename(entry.url));
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > 10 * 1024 * 1024) throw new Error(`Invalid managed PDF file: ${entry.url}`);
  const bytes = readFileSync(file);
  if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-')) ||
      createHash('sha256').update(bytes).digest('hex') !== entry.sha256) {
    throw new Error(`Managed PDF signature or digest mismatch: ${entry.url}`);
  }
  return bytes;
}

export function publishManagedPdfRelease({ snapshotPath, dist, paymentEnabled, siteUrl }: {
  snapshotPath: string; dist: string; paymentEnabled: boolean; siteUrl: URL;
}): boolean {
  const { content } = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
    content?: { site_documents?: unknown; managed_legacy_pdf_aliases?: unknown; managed_signed_offer_aliases?: unknown };
  };
  const input = join(dirname(snapshotPath), 'managed-pdfs');
  if (content?.site_documents === undefined) {
    if (existsSync(input)) throw new Error('Managed PDF bytes are present without a managed document collection');
    return false;
  }
  const entries = documentEntries(content.site_documents);
  const stampedEntries = entries.filter(({ purpose }) => purpose === STAMPED_PURPOSE);
  if (stampedEntries.length !== 1) throw new Error('Exactly one published signed offer is required');
  const stamped = stampedEntries[0];
  if (entries.some((entry) => entry !== stamped && entry.sha256 === stamped.sha256)) {
    throw new Error('A document outside payment contains the same bytes as the signed offer');
  }
  if (!lstatSync(input).isDirectory()) throw new Error('Managed PDF snapshot directory is invalid');
  const signedAliases = aliasesOf(content.managed_signed_offer_aliases);
  const rawSignedAlias = [...stamped.aliases, ...signedAliases].find((path) => path.startsWith('/uploads/'));
  if (!paymentEnabled && rawSignedAlias) {
    throw new Error(`The payment-disabled profile cannot publish a signed offer raw upload alias: ${rawSignedAlias}`);
  }
  assertPaymentPlacement(dist, siteUrl, stamped, signedAliases, paymentEnabled);

  const stale = new Set([PUBLIC_OFFER_STAMPED_HREF, ...aliasesOf(content.managed_legacy_pdf_aliases)]);
  for (const entry of entries) for (const alias of entry.aliases) stale.add(alias);
  for (const route of stale) rmSync(join(dist, route), { force: true });

  const active = [];
  for (const entry of entries) {
    const bytes = checkedPdf(input, entry);
    if (!paymentEnabled && entry === stamped) continue;
    const { url, sha256, aliases } = entry;
    for (const route of [url, ...aliases]) {
      const path = join(dist, route);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes, { flag: 'wx' });
    }
    active.push({ url, sha256, aliases });
  }
  writeFileSync(join(dist, '.ikpk-managed-pdfs.json'), JSON.stringify({
    version: 1, active, offerUrl: paymentEnabled ? stamped.url : null,
  }), { flag: 'wx' });
  return true;
}
