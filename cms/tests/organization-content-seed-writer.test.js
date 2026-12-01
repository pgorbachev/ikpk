import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { applyOrganizationContentSeed } from '../scripts/organization-content-seed-writer.mjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');

function seed() {
  const signedBytes = Buffer.from('%PDF-signed seed');
  const unsignedBytes = Buffer.from('%PDF-unsigned seed');
  return {
    source: { signedSha256: digest(signedBytes), unsignedSha256: digest(unsignedBytes) },
    documents: [
      { key: 'offer-signed', name: 'Оферта с печатью', purpose: 'payment_offer_signed', sourceSha256: digest(signedBytes), bytes: signedBytes, sha256: digest(signedBytes), originalName: 'offer.pdf', aliases: ['/old/offer.pdf'] },
      { key: 'offer-unsigned', name: 'Оферта без печати', purpose: 'organization_offer_unsigned', sourceSha256: digest(unsignedBytes), bytes: unsignedBytes, sha256: digest(unsignedBytes), originalName: 'offer-unsigned.pdf', aliases: [] },
      { key: 'privacy-old', name: 'Предыдущая редакция политики', purpose: 'general', sourceSha256: digest('%PDF-privacy seed'), bytes: Buffer.from('%PDF-privacy seed'), sha256: digest('%PDF-privacy seed'), originalName: 'privacy-old.pdf', aliases: [] },
    ],
    organization: {
      title: 'Сведения', seo_title: 'SEO title', seo_description: 'SEO description',
      intro: 'Вводный текст', renderedHtml: '<main>accepted source</main>',
      sections: [{ anchor: 'section-1', legacy_anchor: '1', kind: 'basic', title: 'Основные сведения', body_html: '<p>Текст</p>', details: [{ label: 'Телефон', value: '+1', phone_source: 'center_and_manager' }], programs: [], documents: ['offer-unsigned'] }],
    },
    privacy: {
      title: 'Политика', seo_title: 'Политика SEO', seo_description: 'Описание',
      body_html: '<h2>Действующий текст</h2>', previousDocument: 'privacy-old',
    },
  };
}

function fakeRepository({ draftBody = '<p>CMS placeholder</p>' } = {}) {
  const pages = new Map([
    ['svedeniya-ob-obrazovatelnoy-organizatsii', {
      documentId: 'org-page', draft: { id: 1, body: draftBody, organization_sections: [], organization_seed_sha256: null },
      published: { id: 2, body: draftBody, organization_sections: [], organization_seed_sha256: null },
    }],
  ]);
  const documents = new Map();
  const versions = new Map();
  let nextId = 10;
  const calls = [];
  return {
    pages, documents, versions, calls,
    async transaction(operation) { return operation(); },
    async getPage(slug) { return pages.get(slug) ?? null; },
    async getDocument(seedIdentity) { return documents.get(seedIdentity) ?? null; },
    async getVersions(documentId) { return versions.get(documentId) ?? []; },
    async createDocument(data) {
      const row = { id: nextId++, ...data };
      documents.set(data.migration_identity, row);
      versions.set(row.id, []);
      calls.push(['createDocument', row]);
      return row;
    },
    async createVersion(documentId, data) {
      const row = { id: nextId++, documentId, ...data };
      versions.get(documentId).push(row);
      calls.push(['createVersion', row]);
      return row;
    },
    async setActiveVersion(documentId, versionId) {
      const row = [...documents.values()].find((item) => item.id === documentId);
      row.active_version = versionId;
      calls.push(['setActiveVersion', documentId, versionId]);
    },
    async savePageState(slug, state, data) {
      const page = pages.get(slug) ?? { documentId: `${slug}-page`, draft: null, published: null };
      const previous = page[state] ?? { id: nextId++ };
      page[state] = { ...previous, ...data };
      pages.set(slug, page);
      calls.push(['savePageState', slug, state, data]);
    },
  };
}

test('writes seeded organization and privacy pages, ordered document relations, and explicit active versions', async () => {
  const repository = fakeRepository();
  const result = await applyOrganizationContentSeed(seed(), {
    repository,
    privateFiles: { async store({ bytes, sha256 }) { return { storageKey: `private-${sha256.slice(0, 8)}`, sha256, fileSize: bytes.length }; } },
  });

  assert.equal(result.status, 'applied');
  assert.equal(repository.pages.get('svedeniya-ob-obrazovatelnoy-organizatsii').draft.body, 'Вводный текст');
  assert.equal(repository.pages.get('svedeniya-ob-obrazovatelnoy-organizatsii').published.body, 'Вводный текст');
  assert.equal(repository.pages.get('politika-konfidencialnosti').draft.show_privacy_previous_edition, true);
  assert.equal(repository.pages.get('politika-konfidencialnosti').published.body, '<h2>Действующий текст</h2>');
  assert.equal(repository.pages.get('politika-konfidencialnosti').published.privacy_previous_edition, repository.documents.get('organization-seed:privacy-old').id);
  const unsigned = repository.documents.get('organization-seed:offer-unsigned');
  assert.equal(unsigned.active_version, repository.versions.get(unsigned.id)[0].id);
  assert.deepEqual(repository.versions.get(repository.documents.get('organization-seed:offer-signed').id)[0].legacy_aliases, ['/old/offer.pdf']);
  assert.deepEqual(repository.pages.get('svedeniya-ob-obrazovatelnoy-organizatsii').published.organization_sections[0].documents, [unsigned.id]);
});

test('replay is a no-op and does not replace existing editor draft changes or duplicate versions and sections', async () => {
  const repository = fakeRepository();
  const options = { repository, privateFiles: { async store({ bytes, sha256 }) { return { storageKey: `private-${sha256.slice(0, 8)}`, sha256, fileSize: bytes.length }; } } };
  await applyOrganizationContentSeed(seed(), options);
  const org = repository.pages.get('svedeniya-ob-obrazovatelnoy-organizatsii');
  org.draft.body = '<p>Новая правка редактора</p>';
  const signed = repository.documents.get('organization-seed:offer-signed');
  const later = await repository.createVersion(signed.id, { version_number: 2, sha256: digest('%PDF-editor') });
  await repository.setActiveVersion(signed.id, later.id);
  const writes = repository.calls.length;

  const replay = await applyOrganizationContentSeed(seed(), options);

  assert.equal(replay.status, 'already-applied');
  assert.equal(org.draft.body, '<p>Новая правка редактора</p>');
  assert.equal(org.published.organization_sections.length, 1);
  assert.equal(repository.calls.length, writes);
  assert.equal(signed.active_version, later.id);
  assert.equal([...repository.versions.values()].flat().length, 4);
});

test('preserves independent draft title and metadata during the first migration', async () => {
  const repository = fakeRepository();
  const org = repository.pages.get('svedeniya-ob-obrazovatelnoy-organizatsii');
  org.draft.title = 'Новый заголовок черновика';
  org.draft.seo = { seo_title: 'Обновлённое SEO черновика' };
  const privateFiles = { async store({ bytes, sha256 }) { return { storageKey: `private-${sha256.slice(0, 8)}`, sha256, fileSize: bytes.length }; } };
  await applyOrganizationContentSeed(seed(), { repository, privateFiles });
  assert.equal(org.draft.title, 'Новый заголовок черновика');
  assert.equal(org.draft.seo.seo_title, 'Обновлённое SEO черновика');
  assert.equal(org.published.title, 'Сведения');
});

test('rejects a signed offer selected for the organization page before touching storage', async () => {
  const repository = fakeRepository();
  const input = seed();
  input.organization.sections[0].documents = ['offer-signed'];
  await assert.rejects(() => applyOrganizationContentSeed(input, {
    repository,
    privateFiles: { async store() { throw new Error('must not store'); } },
  }), /signed offer.*payment/i);
  assert.equal(repository.calls.length, 0);
});

test('keeps archive placement disabled when the input page has no previous PDF', async () => {
  const repository = fakeRepository();
  const input = seed();
  delete input.privacy.previousDocument;
  const privateFiles = { async store({ bytes, sha256 }) { return { storageKey: `private-${sha256.slice(0, 8)}`, sha256, fileSize: bytes.length }; } };
  await applyOrganizationContentSeed(input, { repository, privateFiles });
  assert.equal(repository.pages.get('politika-konfidencialnosti').published.show_privacy_previous_edition, false);
});

test('cleans an already stored private file whose metadata fails verification', async () => {
  const repository = fakeRepository();
  const removed = [];
  await assert.rejects(() => applyOrganizationContentSeed(seed(), {
    repository,
    privateFiles: {
      async store({ sha256 }) { return { storageKey: 'written-private-key', sha256, fileSize: 1 }; },
      async remove(_directory, key) { removed.push(key); },
    },
  }), /private store readback failed/);
  assert.deepEqual(removed, ['written-private-key']);
});

test('rejects source bytes with an unverified SHA before touching storage or CMS', async () => {
  const repository = fakeRepository();
  let stored = false;
  const input = seed();
  input.documents[0].sha256 = 'a'.repeat(64);

  await assert.rejects(() => applyOrganizationContentSeed(input, {
    repository,
    privateFiles: { async store() { stored = true; throw new Error('must not store'); } },
  }), /SHA-256/);
  assert.equal(stored, false);
  assert.equal(repository.calls.length, 0);
});

test('rejects identical signed and unsigned source bytes before writes', async () => {
  const repository = fakeRepository();
  const input = seed();
  input.documents[1].bytes = Buffer.from(input.documents[0].bytes);
  input.documents[1].sha256 = input.documents[0].sha256;
  input.documents[1].sourceSha256 = input.documents[0].sourceSha256;
  input.source.unsignedSha256 = input.source.signedSha256;
  await assert.rejects(() => applyOrganizationContentSeed(input, {
    repository,
    privateFiles: { async store() { throw new Error('must not store'); } },
  }), /signed and unsigned.*different/i);
  assert.equal(repository.calls.length, 0);
});

test('refuses unknown pre-existing page content before storing any PDF', async () => {
  const repository = fakeRepository();
  repository.pages.get('svedeniya-ob-obrazovatelnoy-organizatsii').published.organization_sections = [{ anchor: 'editor-section' }];
  let stored = false;

  await assert.rejects(() => applyOrganizationContentSeed(seed(), {
    repository,
    privateFiles: { async store() { stored = true; throw new Error('must not store'); } },
  }), /existing.*content|seed/i);
  assert.equal(stored, false);
  assert.equal(repository.calls.length, 0);
});

test('CMS schemas persist seed identities and private legacy aliases', () => {
  const schema = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
  const page = schema('../src/api/page/content-types/page/schema.json');
  const document = schema('../src/api/site-document/content-types/site-document/schema.json');
  const version = schema('../src/api/site-document-version/content-types/site-document-version/schema.json');
  assert.equal(page.attributes.organization_seed_sha256.private, true);
  assert.equal(page.attributes.privacy_seed_sha256.private, true);
  assert.equal(document.attributes.migration_identity.unique, true);
  assert.equal(document.attributes.migration_identity.private, true);
  assert.equal(version.attributes.legacy_aliases.type, 'json');
  assert.equal(version.attributes.legacy_aliases.private, true);
});
