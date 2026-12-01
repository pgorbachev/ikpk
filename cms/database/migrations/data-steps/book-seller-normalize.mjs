import { createHash } from 'node:crypto';

const BOOKS = 'knigi-i-uchebnye-materialy';
const COOPERATION = 'sotrudnichestvo-s-nami';

function sha256(value) {
  return createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

function normalizeText(value) {
  return value
    .replace(/<br\s*\/?\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function legacyBookSeller(body) {
  const matches = [...String(body ?? '').matchAll(/Продавец книг\s*[—–-]\s*(ИП\s+[\p{L}][\p{L}-]*(?:\s*[\p{Lu}]\.){1,2})/gu)];
  if (matches.length !== 1) return undefined;
  const match = matches[0];
  const after = String(body).slice(match.index + match[0].length, match.index + match[0].length + 1);
  if (after && !/[\s.<]/u.test(after)) return undefined;
  return { name: match[1], marker: match[0] };
}

function stripBookSellerMarker(body, name) {
  const source = String(body ?? '');
  const legacy = legacyBookSeller(source);
  if (!legacy || legacy.name !== name) return source;
  const escaped = legacy.marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return source
    .replace(new RegExp(`[ \\t]*${escaped}\\.?`, 'u'), '')
    .replace(/<p\b([^>]*)>\s*<\/p>/gi, '');
}

function recognizedCooperationCompanyInfo(body) {
  let matches = 0;
  const cleaned = String(body ?? '').replace(
    /<div\b(?=[^>]*class=(['"])[^'"]*\bcooperation_literatureCompanyInfo__[A-Za-z0-9_-]+[^'"]*\1)[^>]*>([\s\S]*?)<\/div>/gi,
    (block, _quote, inner) => {
      const text = normalizeText(inner);
      const match = text.match(/^ИП\s+[\p{L}-]+(?:\s*[\p{Lu}]\.){1,2}\s+(Официальный дистрибьютор издательского дома\s+["«]ИКПК["»])\s+ИНН\s+\d{10,12}\s*\|\s*ОГРНИП\s+\d{15}$/u);
      if (!match) return block;
      matches += 1;
      return `<p>${match[1]}</p>`;
    },
  );
  return matches === 1 ? { body: cleaned, removed: true } : { body: String(body ?? ''), removed: false };
}

function pagePair(db, slug, label, { optional = false } = {}) {
  const rows = db.prepare(`SELECT id, document_id, slug, legacy_id, body, seller_name, seller_inn, seller_ogrnip, published_at
    FROM pages WHERE slug = ? OR legacy_id = ? ORDER BY id`).all(slug, slug);
  if (optional && rows.length === 0) return [];
  if (rows.length !== 2 || !rows[0].document_id || rows.some((row) => row.document_id !== rows[0].document_id)
      || rows.some((row) => row.slug !== slug || row.legacy_id !== slug)
      || rows.filter((row) => row.published_at !== null).length !== 1
      || rows.filter((row) => row.published_at === null).length !== 1) {
    throw new Error(`Cannot normalize book seller: ${label} requires one published Page and its matching draft`);
  }
  return rows;
}

function tupleForBooks(sellerTuple) {
  if (sellerTuple == null) return null;
  const { seller_name: name, seller_inn: inn, seller_ogrnip: ogrnip } = sellerTuple;
  if (typeof name !== 'string' || !name.trim() || typeof inn !== 'string' || !/^\d{10}(?:\d{2})?$/.test(inn)
      || typeof ogrnip !== 'string' || !/^\d{15}$/.test(ogrnip)) {
    throw new Error('Cannot normalize book seller: sealed seller tuple is malformed');
  }
  return { seller_name: name.trim(), seller_inn: inn, seller_ogrnip: ogrnip };
}

function admittedSeedBinding(binding) {
  if (!binding || typeof binding.operationId !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(binding.operationId)
      || !/^[a-f0-9]{64}$/.test(binding.manifestSha256 ?? '')
      || !/^[a-f0-9]{64}$/.test(binding.seedSha256 ?? '')) {
    throw new Error('Cannot normalize book seller: an admitted organization seed binding is required');
  }
  return {
    operationId: binding.operationId,
    manifestSha256: binding.manifestSha256,
    seedSha256: binding.seedSha256,
  };
}

export function apply(db, { admittedOrganizationSeed, sellerTuple = null, onApplied } = {}) {
  const seedBinding = admittedSeedBinding(admittedOrganizationSeed);
  const tuple = tupleForBooks(sellerTuple);
  return db.transaction(() => {
    const books = pagePair(db, BOOKS, 'Books');
    const cooperation = pagePair(db, COOPERATION, 'Cooperation', { optional: true });
    const publishedBooks = books.find((row) => row.published_at !== null);
    const bookState = new Map(books.map((row) => {
      const existingName = row.seller_name?.trim() || '';
      const marker = legacyBookSeller(row.body);
      const name = existingName || marker?.name || null;
      return [row.id, { marker, name, markerMatches: !marker || marker.name === name }];
    }));
    const publishedState = bookState.get(publishedBooks.id);
    if (/Продавец книг\s*[-–—]/iu.test(normalizeText(publishedBooks.body))
        && (!publishedState.marker || !publishedState.markerMatches)) {
      throw new Error('Cannot normalize book seller: published Books seller is ambiguous or conflicts with its existing field');
    }
    const expectedTupleNameFound = !tuple || books.some((row) => {
      const state = bookState.get(row.id);
      return state.markerMatches && state.name === tuple.seller_name;
    });
    if (!expectedTupleNameFound) throw new Error('Cannot normalize book seller: sealed seller name does not match any Books version');

    const update = db.prepare(`UPDATE pages SET body = ?, seller_name = ?, seller_inn = ?, seller_ogrnip = ? WHERE id = ?`);
    const bookResults = books.map((row) => {
      const state = bookState.get(row.id);
      const { name, marker } = state;
      const matchingMarkerName = marker && state.markerMatches ? name : null;
      const body = matchingMarkerName ? stripBookSellerMarker(row.body, matchingMarkerName) : String(row.body ?? '');
      let inn = row.seller_inn ?? null;
      let ogrnip = row.seller_ogrnip ?? null;
      if (tuple && state.markerMatches && name === tuple.seller_name && inn == null && ogrnip == null) {
        inn = tuple.seller_inn;
        ogrnip = tuple.seller_ogrnip;
      }
      const changed = body !== String(row.body ?? '') || name !== (row.seller_name ?? null)
        || inn !== (row.seller_inn ?? null) || ogrnip !== (row.seller_ogrnip ?? null);
      if (changed) update.run(body, name, inn, ogrnip, row.id);
      return {
        id: row.id,
        status: row.published_at === null ? 'draft' : 'published',
        beforeBodySha256: sha256(row.body),
        afterBodySha256: sha256(body),
        sellerNameBefore: row.seller_name ?? null,
        sellerNameAfter: name,
        sellerInnBeforeSha256: row.seller_inn == null ? null : sha256(row.seller_inn),
        sellerInnAfterSha256: inn == null ? null : sha256(inn),
        sellerOgrnipBeforeSha256: row.seller_ogrnip == null ? null : sha256(row.seller_ogrnip),
        sellerOgrnipAfterSha256: ogrnip == null ? null : sha256(ogrnip),
        changed,
      };
    });

    const sharedSellerConfigured = Boolean(publishedState.name && publishedState.markerMatches);
    const cooperationResults = cooperation.map((row) => {
      const result = sharedSellerConfigured
        ? recognizedCooperationCompanyInfo(row.body)
        : { body: String(row.body ?? ''), removed: false };
      if (result.body !== String(row.body ?? '')) {
        update.run(result.body, row.seller_name ?? null, row.seller_inn ?? null, row.seller_ogrnip ?? null, row.id);
      }
      return {
        id: row.id,
        status: row.published_at === null ? 'draft' : 'published',
        beforeBodySha256: sha256(row.body),
        afterBodySha256: sha256(result.body),
        legacyCompanyInfoRemoved: result.removed,
      };
    });

    const output = { organizationSeed: seedBinding, bookPages: bookResults, cooperationPages: cooperationResults };
    onApplied?.(db, output);
    return output;
  }).immediate();
}

export { legacyBookSeller, normalizeText, recognizedCooperationCompanyInfo, stripBookSellerMarker };
