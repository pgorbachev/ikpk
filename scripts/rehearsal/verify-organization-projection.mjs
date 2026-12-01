// Reconstruct the public result from the independently projected pre-migration backup
// and the operator's reviewed manifest. Only DB-generated physical identities and PDF
// URLs are read from the sealed candidate; the caller checks each URL's actual bytes.
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

const [identityModule, sellerModule] = process.argv.slice(2);
const { contentFingerprint, snapshotId } = await import(pathToFileURL(identityModule));
const { legacyBookSeller, stripBookSellerMarker, recognizedCooperationCompanyInfo, normalizeText } = await import(pathToFileURL(sellerModule));
const { original, target, seed, capture, captureSha256, pageIdentities, media, skippedUploads } = JSON.parse(readFileSync(0, 'utf8'));
const org = 'svedeniya-ob-obrazovatelnoy-organizatsii';
const privacy = 'politika-konfidencialnosti';
const books = 'knigi-i-uchebnye-materialy';
const cooperation = 'sotrudnichestvo-s-nami';

function requireMatch(condition, message) {
  if (!condition) throw new Error(message);
}
function text(html) {
  return html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}
function publicLink(item) { return { title: item.title, url: item.url }; }
const expected = structuredClone(original);
requireMatch(original.contractVersion === 2 && original.sourcePolicy === 'production-static', 'unexpected historical source');
const docs = new Map();
const oldDocs = expected.content.site_documents ?? [];
const published = target.content.site_documents;
requireMatch(Array.isArray(published) && published.length === oldDocs.length + seed.documents.length,
  'unexpected managed document inventory');
const urls = new Set(oldDocs.map(item => item.url));
const approved = seed.documents.map((doc, index) => {
  const url = published[index + oldDocs.length].url;
  requireMatch(/^\/documents\/site\/[a-f0-9]{64}\.pdf$/.test(url) && !urls.has(url) && !docs.has(doc.key),
    'invalid or duplicate managed document identity');
  urls.add(url);
  const item = { title: doc.name.trim(), purpose: doc.purpose, sha256: doc.sha256, url };
  if (doc.aliases?.length) item.aliases = doc.aliases;
  docs.set(doc.key, item);
  return item;
});
expected.content.site_documents = [...oldDocs, ...approved];
for (const [field, entries] of [
  ['managed_legacy_pdf_aliases', approved],
  ['managed_signed_offer_aliases', approved.filter(doc => doc.purpose === 'payment_offer_signed')],
]) {
  const aliases = [...(expected.content[field] ?? []), ...entries.flatMap(doc => doc.aliases ?? [])];
  if (aliases.length) expected.content[field] = aliases.sort();
}
const types = expected.content.types;
for (const teacher of types.teachers) {
  teacher.hidden_from_listings ??= false;
}
const oldPages = types.static_pages;
function defaults(page) {
  for (const [key, value] of Object.entries({ organization_sections: [], privacy_previous_edition: null,
    show_privacy_previous_edition: null, seller_name: null, seller_inn: null, seller_ogrnip: null })) {
    if (!Object.hasOwn(page, key)) page[key] = value;
  }
}
oldPages.forEach(defaults);
const bookPage = oldPages.find(page => page.slug === books);
requireMatch(bookPage && oldPages.filter(page => page.slug === books).length === 1, 'source Books page missing or ambiguous');
const marker = legacyBookSeller(bookPage.body_html);
const sellerName = bookPage.seller_name?.trim() || marker?.name || null;
const markerMatches = !marker || marker.name === sellerName;
requireMatch(!/Продавец книг\s*[-–—]/iu.test(normalizeText(bookPage.body_html)) || (marker && markerMatches),
  'ambiguous published Books seller');
if (marker && markerMatches) bookPage.body_html = stripBookSellerMarker(bookPage.body_html, sellerName);
bookPage.body_text = bookPage.body_html;
bookPage.seller_name = sellerName;
const tuple = seed.sellerTuple;
if (tuple && markerMatches && sellerName === tuple.seller_name.trim() && bookPage.seller_inn === null && bookPage.seller_ogrnip === null) {
  bookPage.seller_inn = tuple.seller_inn;
  bookPage.seller_ogrnip = tuple.seller_ogrnip;
}
for (const page of oldPages.filter(page => page.slug === cooperation)) {
  if (sellerName && markerMatches) {
    page.body_html = recognizedCooperationCompanyInfo(page.body_html).body;
    page.body_text = text(page.body_html);
  }
}
for (const [slug, data, body] of [[org, seed.organization, seed.organization.intro], [privacy, seed.privacy, seed.privacy.body_html]]) {
  const source = oldPages.filter(page => page.slug === slug);
  const candidates = pageIdentities.filter(page => page.slug === slug);
  requireMatch(source.length <= 1 && candidates.length === 1, 'ambiguous seeded page');
  const actual = candidates[0];
  const page = source[0] ?? { slug, legacy_id: null, student_document_form_url: null };
  if (!source.length) { defaults(page); oldPages.push(page); }
  requireMatch(Number.isSafeInteger(actual.id) && actual.id > 0 && typeof actual.documentId === 'string' && actual.documentId.length > 0
    && (!page.documentId || page.documentId === actual.documentId), 'seed changes public page document identity');
  page.id = actual.id;
  page.documentId = actual.documentId;
  for (const field of ['createdAt', 'updatedAt', 'publishedAt']) {
    requireMatch(actual[field] != null, 'missing audited seed timestamp');
    page[field] = new Date(actual[field]).toISOString();
  }
  Object.assign(page, { title: data.title, body_html: body, body_text: text(body),
    seo_title: data.seo_title ?? '', seo_description: data.seo_description ?? '' });
  if (slug === org) {
    page.organization_sections = data.sections.map(section => ({
      anchor: section.anchor, legacy_anchor: section.legacy_anchor ?? null, title: section.title, kind: section.kind,
      visible: true, body_html: section.body_html ?? '',
      details: section.details.map(row => ({ label: row.label, value: row.value, phone_source: row.phone_source ?? null })),
      programs: section.programs.map(row => ({ name: row.name, duration: row.duration ?? null, format: row.format ?? null })),
      documents: section.documents.map(key => publicLink(docs.get(key))),
    }));
  } else {
    page.privacy_previous_edition = data.previousDocument ? publicLink(docs.get(data.previousDocument)) : null;
    page.show_privacy_previous_edition = Boolean(data.previousDocument);
  }
}
oldPages.sort((a, b) => a.id - b.id);
for (const field of ['id', 'documentId']) requireMatch(new Set(oldPages.map(page => page[field])).size === oldPages.length,
  'seed collides with existing public page identity');
expected.content.media = media;
if (skippedUploads.length) expected.skippedUploads = skippedUploads;
else delete expected.skippedUploads;
expected.origin.capturedAt = capture.capturedAt;
expected.referenceDate = new Date(capture.capturedAt).toISOString().slice(0, 10);
expected.captureProof = { ...original.captureProof, bundleDigest: captureSha256, schemaDigest: capture.schemaDigest,
  databaseDigest: capture.databaseSha256, mediaManifestDigest: capture.mediaManifestSha256 };
expected.fingerprint = contentFingerprint(expected.content);
expected.snapshotId = snapshotId(expected);
requireMatch(isDeepStrictEqual(expected, target), 'candidate differs from the reviewed organization projection');
