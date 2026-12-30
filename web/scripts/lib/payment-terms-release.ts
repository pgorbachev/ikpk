import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { parse, type DefaultTreeAdapterMap } from 'parse5';
import { getPaymentTerms } from '../../src/lib/payment-terms.ts';
import { PUBLIC_OFFER_STAMPED_HREF } from '../../src/lib/public-offer.ts';

type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const attr = (node: Element, key: string) => node.attrs.find(a => a.name === key)?.value;
const words = (value: string) => value.replace(/\s+/gu, ' ').trim();

function single(root: Node, match: (node: Element) => boolean, description: string) {
  const found: Element[] = [];
  function visit(node: Node) {
    if ('tagName' in node && match(node)) found.push(node);
    if ('childNodes' in node) node.childNodes.forEach(visit);
  }
  visit(root);
  if (found.length !== 1) throw new Error(`Expected exactly one ${description} in payment publication`);
  return found[0];
}

// Include headings, lists and link destinations, never navigation or previous-edition PDFs.
function visible(node: Node, policy: boolean): string {
  if ('value' in node) return node.value.replace(/\s+/gu, ' ');
  if (!('tagName' in node) || ['script', 'style', 'template'].includes(node.tagName) ||
      attr(node, 'hidden') !== undefined || attr(node, 'aria-hidden') === 'true') return '';
  const tag = node.tagName;
  if (tag === 'br') return '\n';
  const text = node.childNodes.map(child => visible(child, policy)).join('');
  if (!policy) return text;
  if (tag === 'a' && attr(node, 'href')) return text + ' (' + attr(node, 'href') + ')';
  if (tag === 'li') {
    const parent = node.parentNode;
    const ordered = parent && 'tagName' in parent && parent.tagName === 'ol';
    const index = ordered && parent.childNodes.filter(n => 'tagName' in n && n.tagName === 'li').indexOf(node) + 1;
    return '\n' + (index ? index + '. ' : '- ') + text.trim() + '\n';
  }
  if (tag === 'td' || tag === 'th') return text + ' ';
  if (/^(?:h[1-6]|p|div|ul|ol|tr|blockquote|section|article)$/.test(tag)) return '\n' + text + '\n';
  return text;
}

function privacyText(html: string) {
  const article = single(parse(html), n => n.tagName === 'article' && attr(n, 'class')?.split(/\s+/).includes('legal') === true, 'legal article');
  const current = article.childNodes.filter(n => 'tagName' in n && n.tagName !== 'h1');
  for (const n of current) {
    if ('tagName' in n && n.tagName === 'p' && attr(n, 'class') === 'legal-meta') {
      // Preserve the effective date in the legacy edition but omit links to retired documents.
      n.childNodes = n.childNodes.filter(child => !('tagName' in child && child.tagName === 'a'));
    }
  }
  const lines = (n: Node) => visible(n, true).split('\n').map(words).filter(Boolean);
  if (!current.some(n => 'tagName' in n && attr(n, 'class') !== 'legal-meta' && lines(n).length)) {
    throw new Error('Empty payment privacy policy');
  }
  return lines(article).join('\n') + '\n';
}

function checkedFile(path: string) {
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1) throw new Error('Unsafe payment input');
  return readFileSync(path);
}

function canonical(path: string): string {
  return existsSync(path) ? realpathSync(path) : join(canonical(dirname(path)), basename(path));
}

function privateTarget(webRoot: string, dist: string) {
  const target = resolve(process.env.PAYMENTS_TERMS_DIR || join(webRoot, '.payment-terms', basename(dist)));
  if (!process.env.PAYMENTS_TERMS_DIR && existsSync(dirname(target)) && !lstatSync(dirname(target)).isDirectory()) {
    throw new Error('Invalid private payment output directory');
  }
  // Reserve every build profile even before its public directory exists.
  const profiles = ['demo', 'stand', 'demo193'];
  const outputs = profiles.map(profile => join(webRoot, `dist-${profile}`));
  const destination = canonical(target);
  for (const root of [dist, join(webRoot, 'public'), join(webRoot, 'dist'), ...outputs]) {
    const rel = relative(canonical(root), destination);
    if (rel !== '..' && !rel.startsWith('..' + sep)) throw new Error('Payment terms must stay outside public output');
  }
  return target;
}

// The destination belongs to the build, never to the live payment service.
// A deployment promotes a verified pair of static + private directories together.
export function publishPaymentTerms(webRoot: string, dist: string) {
  const target = privateTarget(webRoot, dist);
  const marker = join(dist, '.ikpk-managed-pdfs.json');
  const signedUrl = existsSync(marker) ? JSON.parse(checkedFile(marker).toString()).offerUrl : PUBLIC_OFFER_STAMPED_HREF;
  if (signedUrl !== PUBLIC_OFFER_STAMPED_HREF && !/^\/documents\/site\/[a-f0-9]{64}\.pdf$/.test(signedUrl)) {
    throw new Error('Missing published payment offer');
  }
  const { termsRevision, ...terms } = getPaymentTerms(signedUrl);
  const path = join(dist, 'oplata', 'index.html');
  const html = checkedFile(path).toString();
  const dialog = single(parse(html), n => attr(n, 'id') === 'payment-dialog-root', 'payment dialog');
  const placeholder = `data-terms-revision="${termsRevision}"`;
  if (html.split(placeholder).length !== 2) throw new Error('Missing or duplicate payment terms revision');
  single(dialog, n => attr(n, 'data-terms-revision') === termsRevision, 'payment terms marker');
  for (const [id, text, label, url] of [
    ['payment-offer', terms.offerText, terms.offerLabel, terms.offerUrl],
    ['payment-consent', terms.consentText, terms.privacyLabel, terms.privacyUrl],
  ]) {
    const field = single(dialog, n => n.tagName === 'label' && attr(n, 'for') === id, id);
    const link = single(field, n => n.tagName === 'a', 'document link');
    if (attr(link, 'href') !== url || words(visible(link, false)) !== label ||
        words(visible(field, false)) !== text + ' ' + label) throw new Error(`Payment text or link mismatch: ${id}`);
  }
  const offer = checkedFile(join(dist, signedUrl));
  if (offer.subarray(0, 5).toString() !== '%PDF-') throw new Error('Invalid signed offer');
  const policyPage = checkedFile(join(dist, terms.privacyUrl, 'index.html'));
  const privacy = privacyText(policyPage.toString());
  // Reserve space for the MIME envelope, confirmation and Base64 wrapping.
  if (offer.length + Buffer.byteLength(privacy) > 7_500_000) throw new Error('Payment attachments too large');
  const manifest = JSON.stringify({ ...terms, offerSha256: digest(offer), privacySha256: digest(privacy) });
  const revision = digest(manifest);
  const paymentPage = html.replace(placeholder, `data-terms-revision="${revision}"`);
  const pages = digest(digest(paymentPage) + digest(policyPage));
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(dirname(target), '.payment-terms-'));
  try {
    for (const [file, bytes] of [['manifest.json', manifest], ['offer.pdf', offer], ['privacy.txt', privacy], ['pages.sha256', pages]] as const) {
      writeFileSync(join(stage, file), bytes, { mode: 0o600, flag: 'wx' });
    }
    if (!process.env.PAYMENTS_TERMS_DIR && existsSync(target)) {
      if (!lstatSync(target).isDirectory()) throw new Error('Invalid private payment output directory');
      rmSync(target, { recursive: true });
    }
    renameSync(stage, target);
    writeFileSync(path, paymentPage);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
