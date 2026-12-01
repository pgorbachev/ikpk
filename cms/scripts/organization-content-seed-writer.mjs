import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';

const ORGANIZATION_SLUG = 'svedeniya-ob-obrazovatelnoy-organizatsii';
const PRIVACY_SLUG = 'politika-konfidencialnosti';
const HASH = /^[a-f0-9]{64}$/;
const PURPOSES = new Set(['payment_offer_signed', 'organization_offer_unsigned', 'general']);
const MAX_PDF_BYTES = 10 * 1024 * 1024;

function fail(message) { throw new Error(`organization seed: ${message}`); }
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function same(left, right) { return isDeepStrictEqual(left, right); }
function snapshot(value) { return value == null ? value : structuredClone(value); }
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object' && !Buffer.isBuffer(value) && !(value instanceof Uint8Array)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  }
  return value;
}
export function organizationContentSeedFingerprint(seed) {
  const identity = {
    source: seed.source,
    documents: seed.documents.map(({ key, name, purpose, sourceSha256, sha256, originalName, aliases }) => ({ key, name, purpose, sourceSha256, sha256, originalName, aliases })),
    organization: seed.organization,
    privacy: seed.privacy,
    ...(seed.sellerTuple === undefined ? {} : { sellerTuple: seed.sellerTuple }),
  };
  return sha256(Buffer.from(JSON.stringify(stable(identity))));
}
function nonempty(value) { return typeof value === 'string' && value.trim().length > 0; }
function validate(seed, maxBytes) {
  if (!seed || typeof seed !== 'object' || Array.isArray(seed)) fail('input must be a normalized seed object');
  if (!seed.source || !HASH.test(seed.source.signedSha256 ?? '') || !HASH.test(seed.source.unsignedSha256 ?? '')
      || seed.source.signedSha256 === seed.source.unsignedSha256) fail('signed and unsigned source SHA-256 values must be valid and different');
  if (seed.sellerTuple !== undefined && seed.sellerTuple !== null) {
    const tuple = seed.sellerTuple;
    if (!tuple || typeof tuple !== 'object' || Array.isArray(tuple) || typeof tuple.seller_name !== 'string'
        || !tuple.seller_name.trim() || typeof tuple.seller_inn !== 'string' || !/^\d{10}(?:\d{2})?$/.test(tuple.seller_inn)
        || typeof tuple.seller_ogrnip !== 'string' || !/^\d{15}$/.test(tuple.seller_ogrnip)) fail('optional Books seller tuple is invalid');
    if (Object.keys(tuple).some(key => !['seller_name','seller_inn','seller_ogrnip'].includes(key))) fail('optional Books seller tuple has unsupported fields');
  }
  if (!Array.isArray(seed.documents) || !seed.documents.length) fail('documents must be a non-empty source-mapped list');
  const documents = new Map();
  const purposeHashes = new Map();
  const legacyUrls = new Set();
  for (const [index, document] of seed.documents.entries()) {
    if (!document || !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(document.key ?? '') || documents.has(document.key)) fail(`document ${index + 1} needs a unique explicit source key`);
    if (!nonempty(document.name) || document.name.length > 200 || !PURPOSES.has(document.purpose)) fail(`document ${document.key} needs an explicit name and supported purpose`);
    if (!HASH.test(document.sourceSha256 ?? '') || !HASH.test(document.sha256 ?? '')) fail(`document ${document.key} needs source and byte SHA-256 values`);
    if (!(document.bytes instanceof Uint8Array) || document.bytes.byteLength < 5 || document.bytes.byteLength > maxBytes) fail(`document ${document.key} must include verified PDF bytes within the upload limit`);
    if (!Buffer.from(document.bytes).subarray(0, 5).equals(Buffer.from('%PDF-'))) fail(`document ${document.key} bytes do not have a PDF signature`);
    if (sha256(document.bytes) !== document.sha256) fail(`document ${document.key} byte SHA-256 does not match the supplied digest`);
    if (!nonempty(document.originalName) || document.originalName.length > 255 || !document.originalName.toLowerCase().endsWith('.pdf')) fail(`document ${document.key} needs an explicit PDF original name`);
    const expectedSource = document.purpose === 'payment_offer_signed' ? seed.source.signedSha256
      : document.purpose === 'organization_offer_unsigned' ? seed.source.unsignedSha256 : document.sourceSha256;
    if (document.sourceSha256 !== expectedSource || document.sourceSha256 !== document.sha256) fail(`document ${document.key} SHA-256 does not match the reviewed source bytes`);
    if (document.purpose === 'payment_offer_signed' || document.purpose === 'organization_offer_unsigned') {
      if (purposeHashes.has(document.purpose)) fail(`document purpose ${document.purpose} must map to exactly one source file`);
      purposeHashes.set(document.purpose, document.sha256);
    }
    if (document.aliases !== undefined && !Array.isArray(document.aliases)) fail(`document ${document.key} alias list is invalid`);
    for (const alias of document.aliases ?? []) {
      if (typeof alias !== 'string' || alias !== alias.normalize('NFC') || legacyUrls.has(alias)
        || !/^\/(?:[\p{L}\p{N}._~-]+\/)*[\p{L}\p{N}._~-]+\.pdf$/iu.test(alias)
        || alias.split('/').some((part) => part === '.' || part === '..') || alias.startsWith('/documents/site/')) {
        fail(`document ${document.key} has an invalid or duplicate legacy PDF alias`);
      }
      legacyUrls.add(alias);
    }
    documents.set(document.key, document);
  }
  const signed = seed.documents.find((document) => document.purpose === 'payment_offer_signed');
  const unsigned = seed.documents.find((document) => document.purpose === 'organization_offer_unsigned');
  if (!signed || !unsigned || seed.documents.some((document) => document !== signed && document.sha256 === signed.sha256)) {
    fail('signed offer bytes must be different from every other document');
  }
  if (!seed.organization || !nonempty(seed.organization.title) || !nonempty(seed.organization.intro)
      || !nonempty(seed.organization.renderedHtml) || !Array.isArray(seed.organization.sections) || !seed.organization.sections.length) fail('organization page content is incomplete');
  const anchors = new Set();
  for (const [index, section] of seed.organization.sections.entries()) {
    if (!section || !nonempty(section.anchor) || anchors.has(section.anchor) || !nonempty(section.title)
        || !['basic', 'education', 'content', 'pedagogical_staff'].includes(section.kind)
        || !Array.isArray(section.documents) || !Array.isArray(section.details) || !Array.isArray(section.programs)) fail(`organization section ${index + 1} is malformed`);
    anchors.add(section.anchor);
    for (const key of section.documents) {
      if (!documents.has(key)) fail(`organization section ${section.anchor} references unknown source document ${key}`);
      if (documents.get(key).purpose === 'payment_offer_signed') fail('signed offer is restricted to the payment form');
    }
  }
  if (!seed.privacy || !nonempty(seed.privacy.title) || !nonempty(seed.privacy.body_html)
      || (seed.privacy.previousDocument != null && !documents.has(seed.privacy.previousDocument))) fail('privacy page content or previous document mapping is invalid');
  if (seed.privacy.previousDocument && documents.get(seed.privacy.previousDocument).purpose !== 'general') fail('previous privacy edition must be a general-purpose document');
  return documents;
}

function pageState(page, state) { return page?.[state] ?? null; }
function assertPageCanSeed(page, slug, marker, sectionField) {
  if (!page) return;
  for (const state of ['draft', 'published']) {
    const row = pageState(page, state);
    if (!row) continue;
    const current = row[marker];
    if (current && current !== page.expectedSeedSha256) fail(`${slug} ${state} already has a different migration identity`);
    if (!current && Array.isArray(row[sectionField]) && row[sectionField].length) fail(`${slug} ${state} has existing unmarked content; refusing to replace it`);
  }
}

function pageData(seed, plan, slug, state, documentIds) {
  if (slug === ORGANIZATION_SLUG) {
    const sections = seed.organization.sections.map((section) => ({
      anchor: section.anchor,
      legacy_anchor: section.legacy_anchor ?? null,
      kind: section.kind,
      title: section.title,
      visible: true,
      body: section.body_html ?? '',
      details: section.details.map((detail) => ({
        label: detail.label, value: detail.value,
        ...(detail.phone_source ? { phone_source: detail.phone_source } : {}),
      })),
      programs: section.programs.map((program) => ({ name: program.name, duration: program.duration, format: program.format })),
      documents: section.documents.map((key) => documentIds.get(key)),
    }));
    return {
      title: seed.organization.title,
      slug,
      body: seed.organization.intro,
      seo: { seo_title: seed.organization.seo_title ?? '', seo_description: seed.organization.seo_description ?? '' },
      organization_seed_sha256: plan,
      organization_sections: sections,
    };
  }
  const previous = seed.privacy.previousDocument ? documentIds.get(seed.privacy.previousDocument) : null;
  return {
    title: seed.privacy.title,
    slug,
    body: seed.privacy.body_html,
    seo: { seo_title: seed.privacy.seo_title ?? '', seo_description: seed.privacy.seo_description ?? '' },
    privacy_previous_edition: previous,
    show_privacy_previous_edition: previous != null,
    privacy_seed_sha256: plan,
  };
}

/**
 * Apply normalized, already reviewed organization content through the supplied
 * CMS repository and private file store. The repository owns Strapi persistence
 * details; this function validates provenance, preflights every target, and
 * coordinates a single transactional write.
 */
export async function applyOrganizationContentSeed(seed, { repository, privateFiles, privateDirectory, maxBytes = MAX_PDF_BYTES, onApplied } = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 5 || maxBytes > MAX_PDF_BYTES) fail('private PDF limit is invalid');
  const documents = validate(seed, maxBytes);
  if (!repository || typeof repository.transaction !== 'function' || typeof repository.getPage !== 'function'
      || typeof repository.getDocument !== 'function' || typeof repository.getVersions !== 'function'
      || typeof repository.createDocument !== 'function' || typeof repository.createVersion !== 'function'
      || typeof repository.setActiveVersion !== 'function' || typeof repository.savePageState !== 'function') fail('CMS repository adapter is incomplete');
  if (!privateFiles || typeof privateFiles.store !== 'function') fail('private PDF store adapter is required');
  const seedSha256 = organizationContentSeedFingerprint(seed);
  const [organizationPageRead, privacyPageRead] = await Promise.all([
    repository.getPage(ORGANIZATION_SLUG), repository.getPage(PRIVACY_SLUG),
  ]);
  const organizationPage = snapshot(organizationPageRead);
  const privacyPage = snapshot(privacyPageRead);
  const complete = [organizationPage, privacyPage].every((page, index) => {
    const marker = index === 0 ? 'organization_seed_sha256' : 'privacy_seed_sha256';
    return page && ['draft', 'published'].every((state) => page[state]?.[marker] === seedSha256);
  });
  if (complete) {
    const result = { status: 'already-applied', seedSha256, documentCount: documents.size,
      documentDigests: [...documents.values()].map(({ key, sha256 }) => ({ key, sha256 })) };
    if (onApplied) await repository.transaction(transaction => onApplied(transaction, result));
    return result;
  }
  const existingDocuments = new Map();
  for (const document of documents.values()) {
    const identity = `organization-seed:${document.key}`;
    const existing = snapshot(await repository.getDocument(identity));
    if (existing && (existing.name !== document.name || existing.purpose !== document.purpose)) fail(`document ${document.key} migration identity belongs to different metadata`);
    const existingVersions = existing ? snapshot(await repository.getVersions(existing.id)) : [];
    const matching = existingVersions.filter((version) => version.sha256 === document.sha256);
    if (matching.length > 1) fail(`document ${document.key} already has duplicate matching versions`);
    if (matching[0] && (matching[0].original_name !== document.originalName
        || Number(matching[0].file_size) !== document.bytes.byteLength
        || matching[0].mime_type !== 'application/pdf' || !nonempty(matching[0].storage_key))) {
      fail(`document ${document.key} has a matching digest with inconsistent private-file metadata`);
    }
    existingDocuments.set(document.key, { identity, row: existing, versions: existingVersions, matching: matching[0] ?? null });
  }
  const expectedPage = { expectedSeedSha256: seedSha256 };
  assertPageCanSeed({ ...organizationPage, ...expectedPage }, ORGANIZATION_SLUG, 'organization_seed_sha256', 'organization_sections');
  assertPageCanSeed({ ...privacyPage, ...expectedPage }, PRIVACY_SLUG, 'privacy_seed_sha256', 'privacy_sections');
  for (const page of [organizationPage, privacyPage]) {
    if (!page) continue;
    for (const state of ['draft', 'published']) {
      const row = pageState(page, state);
      if (!row) continue;
      const marker = page === organizationPage ? row.organization_seed_sha256 : row.privacy_seed_sha256;
      if (marker && marker !== seedSha256) fail(`${page === organizationPage ? ORGANIZATION_SLUG : PRIVACY_SLUG} ${state} already has a different migration identity`);
      if (page === privacyPage && !marker && (row.privacy_previous_edition || nonempty(row.body))) {
        fail(`privacy ${state} already has unmarked content`);
      }
    }
  }
  const createdFiles = [];
  try {
    return await repository.transaction(async (transaction) => {
      const currentOrganizationPage = snapshot(await repository.getPage(ORGANIZATION_SLUG));
      const currentPrivacyPage = snapshot(await repository.getPage(PRIVACY_SLUG));
      if (!same(currentOrganizationPage, organizationPage) || !same(currentPrivacyPage, privacyPage)) fail('page state changed after seed preflight');
      for (const [key, document] of documents) {
        const found = existingDocuments.get(key);
        const current = snapshot(await repository.getDocument(found.identity));
        const currentVersions = current ? snapshot(await repository.getVersions(current.id)) : [];
        if (!same(current, found.row) || !same(currentVersions, found.versions)) fail(`document ${document.key} changed after seed preflight`);
      }
      const documentIds = new Map();
      for (const [key, document] of documents) {
        const found = existingDocuments.get(key);
        let row = found.row;
        if (!row) row = await repository.createDocument({
          name: document.name, purpose: document.purpose, migration_identity: found.identity,
        });
        documentIds.set(key, row.id);
        if (row.active_version != null) continue;
        let version = found.matching;
        if (!version) {
          const stored = await privateFiles.store({
            directory: privateDirectory,
            source: Readable.from([Buffer.from(document.bytes)]),
            bytes: Buffer.from(document.bytes),
            sha256: document.sha256,
            originalName: document.originalName,
            maxBytes,
          });
          if (nonempty(stored?.storageKey)) createdFiles.push(stored.storageKey);
          if (!stored || stored.sha256 !== document.sha256 || !nonempty(stored.storageKey) || stored.fileSize !== document.bytes.byteLength) fail(`private store readback failed for ${key}`);
          const existingMax = Math.max(0, ...found.versions.map((item) => Number(item.version_number) || 0));
          version = await repository.createVersion(row.id, {
            version_number: existingMax + 1,
            sha256: document.sha256,
            storage_key: stored.storageKey,
            original_name: document.originalName,
            mime_type: 'application/pdf',
            file_size: document.bytes.byteLength,
            ...(found.versions.length === 0 ? { legacy_aliases: document.aliases ?? [] } : {}),
          });
        }
        await repository.setActiveVersion(row.id, version.id);
      }

      for (const [slug, page, marker] of [
        [ORGANIZATION_SLUG, organizationPage, 'organization_seed_sha256'],
        [PRIVACY_SLUG, privacyPage, 'privacy_seed_sha256'],
      ]) {
        for (const state of ['draft', 'published']) {
          const current = pageState(page, state);
          if (current?.[marker] === seedSha256) continue;
          const data = pageData(seed, seedSha256, slug, state, documentIds);
          if (current && state === 'draft') {
            // An unchanged copy of the old published placeholder gets the migrated
            // value. Independently edited fields keep the draft's value.
            for (const field of ['title', 'body', 'seo']) {
              if (Object.hasOwn(current, field) && !same(current[field], page.published?.[field])) {
                data[field] = current[field];
              }
            }
          }
          await repository.savePageState(slug, state, data);
        }
      }
      const result = { status: 'applied', seedSha256, documentCount: documents.size,
        documentDigests: [...documents.values()].map(({ key, sha256 }) => ({ key, sha256 })) };
      await onApplied?.(transaction, result);
      return result;
    });
  } catch (error) {
    if (typeof privateFiles.remove === 'function') {
      await Promise.allSettled(createdFiles.map((key) => privateFiles.remove(privateDirectory, key)));
    }
    throw error;
  }
}
