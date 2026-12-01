import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { applyOrganizationContentSeedFromModule, applyOrganizationContentSeedToStrapi } from '../scripts/organization-content-seed-strapi.mjs';
import { validPrivacyText } from './fixtures/organization-privacy.mjs';
import { auditOrganizationSeedPostimage, auditOrganizationSeedSchema, schema as inspectSchema } from '../scripts/audit-data-migration.mjs';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const cmsRoot = path.join(import.meta.dirname, '..');
const PAGE_UID = 'api::page.page';
const DOCUMENT_UID = 'api::site-document.site-document';
const VERSION_UID = 'api::site-document-version.site-document-version';
const digest = (value) => createHash('sha256').update(value).digest('hex');

function syntheticSeed() {
  const signedSource = Buffer.from('%PDF-1.7\nSynthetic signed offer fixture');
  const unsignedSource = Buffer.from('%PDF-1.7\nSynthetic unsigned offer fixture');
  const previousPrivacy = Buffer.from('%PDF-1.7\nSynthetic prior privacy source');
  const documents = [
    ['signed-offer', 'Подписанная оферта для теста', 'payment_offer_signed', signedSource, 'signed-fixture.pdf', ['/archive/signed-fixture.pdf']],
    ['unsigned-offer', 'Оферта для теста', 'organization_offer_unsigned', unsignedSource, 'unsigned-fixture.pdf', []],
    ['previous-privacy', 'Старая политика для теста', 'general', previousPrivacy, 'privacy-fixture.pdf', []],
  ].map(([key, name, purpose, sourceBytes, originalName, aliases]) => {
    const bytes = sourceBytes;
    return {
      key, name, purpose,
      sourceSha256: digest(sourceBytes), bytes, sha256: digest(bytes), originalName, aliases,
    };
  });
  return {
    source: {
      signedSha256: digest(signedSource),
      unsignedSha256: digest(unsignedSource),
    },
    documents,
    organization: {
      title: 'Синтетические сведения',
      seo_title: 'Синтетический SEO заголовок',
      seo_description: 'Синтетическое описание',
      intro: '<p>Заголовок страницы из синтетического seed</p>',
      renderedHtml: '<main>Fixture only</main>',
      sections: [{
        anchor: '1',
        legacy_anchor: null,
        kind: 'basic',
        title: 'Синтетические основные сведения',
        body_html: '<p>Синтетический текст</p>',
        details: [
          { label: 'Первая строка', value: 'Сначала' },
          { label: 'Вторая строка', value: 'Затем' },
        ],
        programs: [
          { name: 'Первая программа', duration: '1 год', format: 'очная' },
          { name: 'Вторая программа', duration: '2 года', format: 'заочная' },
        ],
        documents: ['unsigned-offer', 'previous-privacy'],
      }],
    },
    privacy: {
      title: 'Синтетическая политика',
      seo_title: 'Политика: тест',
      seo_description: 'Тестовое описание политики',
      body_html: validPrivacyText,
      previousDocument: 'previous-privacy',
    },
  };
}

function writeSyntheticSeedModule(seed, filename) {
  const moduleSeed = {
    ...seed,
    documents: seed.documents.map(({ bytes, ...document }) => ({
      ...document,
      bytesBase64: Buffer.from(bytes).toString('base64'),
    })),
  };
  const source = `const seed = ${JSON.stringify(moduleSeed)};\n`
    + `seed.documents = seed.documents.map(({ bytesBase64, ...document }) => ({ ...document, bytes: Buffer.from(bytesBase64, 'base64') }));\n`
    + 'export default seed;\n';
  fs.writeFileSync(filename, source, { flag: 'wx', mode: 0o600 });
  return filename;
}

const originalEnv = new Map();
const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ikpk-org-seed-strapi-${process.pid}-`)));
const databaseFile = path.join(tempRoot, 'fixture.db');
const privateDirectory = path.join(tempRoot, 'private-pdfs');
fs.mkdirSync(privateDirectory, { mode: 0o700 });

for (const [key, value] of Object.entries({
  NODE_ENV: 'development',
  JWT_SECRET: 'organization-seed-fixture-users-jwt',
  HOST: '127.0.0.1',
  PORT: '18376',
  APP_KEYS: 'organization-seed-test-one,organization-seed-test-two',
  ADMIN_JWT_SECRET: 'organization-seed-fixture-admin-jwt',
  API_TOKEN_SALT: 'organization-seed-fixture-token-salt',
  TRANSFER_TOKEN_SALT: 'organization-seed-fixture-transfer-salt',
  ENCRYPTION_KEY: 'organization-seed-fixture-encryption-key',
  DATABASE_CLIENT: 'sqlite',
  DATABASE_FILENAME: databaseFile,
  STRAPI_TELEMETRY_DISABLED: 'true',
})) {
  originalEnv.set(key, process.env[key]);
  process.env[key] = value;
}

let app;
let fullAccessToken;

test('real Strapi SQLite capture preserves both page versions, order, trust, replay, and transaction rollback', { timeout: 360000 }, async (t) => {
  t.after(async () => {
    if (app) await app.destroy();
    for (const [key, value] of originalEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  assert.ok(Number(process.versions.node.split('.')[0]) >= 20 && Number(process.versions.node.split('.')[0]) <= 24,
    `Strapi fixture requires supported Node runtime, got ${process.version}`);
  execFileSync(path.join(cmsRoot, 'node_modules/.bin/tsc'), ['--pretty', 'false', '--incremental', 'false'], {
    cwd: cmsRoot,
    stdio: 'inherit',
  });
  fs.mkdirSync(path.join(cmsRoot, 'dist/src/lib'), { recursive: true });
  fs.copyFileSync(path.join(cmsRoot, 'src/lib/demo193-source-empty-fields.json'),
    path.join(cmsRoot, 'dist/src/lib/demo193-source-empty-fields.json'));
  fs.mkdirSync(path.join(cmsRoot, 'public/uploads'), { recursive: true });
  const { createStrapi } = require('@strapi/strapi');
  app = createStrapi({ appDir: cmsRoot, distDir: path.join(cmsRoot, 'dist') });
  await app.load();
  app.config.set('admin.autoOpen', false);

  const token = await app.service('admin::api-token').create({
    name: 'organization-seed-fixture',
    description: 'Synthetic local fixture only',
    type: 'full-access',
    kind: 'content-api',
    lifespan: null,
  });
  fullAccessToken = token.accessKey;
  assert.equal(token.type, 'full-access');

  const seed = syntheticSeed();
  const seedModulePath = writeSyntheticSeedModule(seed, path.join(tempRoot, 'synthetic-seed.mjs'));
  await assert.rejects(() => applyOrganizationContentSeedToStrapi(seed, {
    strapi: app,
    fullAccessToken: 'not-a-real-content-api-token',
    privateDirectory,
  }));
  assert.equal((await app.db.query(DOCUMENT_UID).findMany({})).length, 0,
    'caller-provided seed data cannot substitute for a verified full-access identity');

  await app.db.connection.raw(`
    CREATE TRIGGER fail_org_seed_fixture_version
    BEFORE INSERT ON site_document_versions
    BEGIN SELECT RAISE(ABORT, 'synthetic organization seed write failure'); END
  `);
  await assert.rejects(() => applyOrganizationContentSeedToStrapi(seed, {
    strapi: app,
    fullAccessToken,
    privateDirectory,
  }), /synthetic organization seed write failure/);
  assert.equal(await app.db.query(DOCUMENT_UID).count({}), 0, 'document metadata rolls back with the transaction');
  assert.equal((await app.documents(PAGE_UID).findMany({ filters: { slug: { $in: [
    'svedeniya-ob-obrazovatelnoy-organizatsii', 'politika-konfidencialnosti',
  ] } } })).length, 0, 'page drafts and publications are not left behind');
  assert.deepEqual(fs.readdirSync(privateDirectory), [], 'private PDFs are removed after the database rollback');
  await app.db.connection.raw('DROP TRIGGER fail_org_seed_fixture_version');

  const applied = await applyOrganizationContentSeedFromModule(seedModulePath, {
    strapi: app,
    fullAccessToken,
    privateDirectory,
  });
  assert.equal(applied.status, 'applied');
  const [organizationDraft, organizationPublished] = await Promise.all(['draft', 'published'].map((status) =>
    app.documents(PAGE_UID).findFirst({
      filters: { slug: 'svedeniya-ob-obrazovatelnoy-organizatsii' },
      status,
      populate: { seo: true, organization_sections: { populate: ['details', 'programs', 'documents'] } },
    })));
  const [privacyDraft, privacyPublished] = await Promise.all(['draft', 'published'].map((status) =>
    app.documents(PAGE_UID).findFirst({
      filters: { slug: 'politika-konfidencialnosti' },
      status,
      populate: { seo: true, privacy_previous_edition: true },
    })));

  assert.ok(organizationDraft?.documentId);
  assert.equal(organizationDraft.documentId, organizationPublished.documentId);
  assert.equal(privacyDraft.documentId, privacyPublished.documentId);
  assert.equal(organizationDraft.organization_seed_sha256, applied.seedSha256);
  assert.equal(organizationPublished.organization_seed_sha256, applied.seedSha256);
  assert.deepEqual(organizationPublished.organization_sections.map(({ anchor }) => anchor), ['1'],
    'trusted full-access seed may preserve a reserved historical anchor on first page creation');
  const section = organizationPublished.organization_sections[0];
  assert.deepEqual(section.details.map(({ label }) => label), ['Первая строка', 'Вторая строка']);
  assert.deepEqual(section.programs.map(({ name }) => name), ['Первая программа', 'Вторая программа']);
  assert.deepEqual(section.documents.map(({ name }) => name), ['Оферта для теста', 'Старая политика для теста']);
  assert.equal(privacyDraft.privacy_seed_sha256, applied.seedSha256);
  assert.equal(privacyPublished.privacy_seed_sha256, applied.seedSha256);
  assert.equal(privacyPublished.privacy_previous_edition.name, 'Старая политика для теста');

  const documents = await app.db.query(DOCUMENT_UID).findMany({
    populate: ['versions', 'active_version'],
    orderBy: { id: 'asc' },
  });
  assert.equal(documents.length, 3);
  assert.ok(documents.every(({ versions, active_version }) => versions.length === 1 && active_version?.id));
  assert.equal(fs.readdirSync(privateDirectory).length, 3);
  for (const version of await app.db.query(VERSION_UID).findMany({ orderBy: { version_number: 'asc' } })) {
    assert.equal(version.version_number, 1);
    assert.equal(version.mime_type, 'application/pdf');
    assert.equal(fs.readFileSync(path.join(privateDirectory, version.storage_key)).subarray(0, 5).toString(), '%PDF-');
  }

  const sourceDb = new Database(':memory:');
  const candidateDb = new Database(databaseFile, { readonly: true, fileMustExist: true });
  try {
    const schemaContract = JSON.parse(fs.readFileSync(path.join(cmsRoot, 'database/migrations/target-schema/organization-content-seed.json'), 'utf8'));
    const differences = [];
    auditOrganizationSeedSchema(sourceDb, candidateDb, inspectSchema(candidateDb), schemaContract, differences);
    auditOrganizationSeedPostimage(sourceDb, candidateDb, { seed }, { writerSeedSha256: applied.seedSha256 }, privateDirectory, differences);
    assert.deepEqual(differences, [], 'SQLite schema and persisted seed rows match the operation-bound allowlist');
  } finally {
    candidateDb.close();
    sourceDb.close();
  }

  const ownershipSourcePath = path.join(tempRoot, 'seo-ownership-source.db');
  const ownershipCandidatePath = path.join(tempRoot, 'seo-ownership-candidate.db');
  const ownershipSnapshot = new Database(databaseFile);
  await ownershipSnapshot.backup(ownershipSourcePath);
  ownershipSnapshot.close();
  const ownershipSourceWrite = new Database(ownershipSourcePath);
  const unrelatedPage = ownershipSourceWrite.prepare(`INSERT INTO pages
    (document_id,title,slug,body,created_at,updated_at,published_at) VALUES (?,?,?,?,?,?,?)`)
    .run('unrelated-seo-owner', 'Unrelated page', 'unrelated-seo-owner', '<p>Fixture</p>', Date.now(), Date.now(), Date.now()).lastInsertRowid;
  const unrelatedSeo = ownershipSourceWrite.prepare(`INSERT INTO components_shared_seos
    (seo_title,seo_description,noindex,og_title,og_description) VALUES (?,?,0,NULL,NULL)`)
    .run('Unrelated SEO', 'Unrelated description').lastInsertRowid;
  ownershipSourceWrite.prepare(`INSERT INTO pages_cmps (entity_id,cmp_id,component_type,field,"order")
    VALUES (?,?,'shared.seo','seo',1)`).run(unrelatedPage, unrelatedSeo);
  ownershipSourceWrite.close();
  fs.copyFileSync(ownershipSourcePath, ownershipCandidatePath);
  const ownershipCandidateWrite = new Database(ownershipCandidatePath);
  ownershipCandidateWrite.prepare("UPDATE pages_cmps SET cmp_id=? WHERE entity_id=? AND component_type='shared.seo' AND field='seo'")
    .run(unrelatedSeo, organizationPublished.id);
  ownershipCandidateWrite.prepare('UPDATE components_shared_seos SET seo_title=?,seo_description=? WHERE id=?')
    .run(seed.organization.seo_title, seed.organization.seo_description, unrelatedSeo);
  ownershipCandidateWrite.prepare('UPDATE pages SET organization_seed_sha_256=? WHERE id=?')
    .run(applied.seedSha256, privacyDraft.id);
  ownershipCandidateWrite.close();
  const ownershipSource = new Database(ownershipSourcePath, { readonly: true, fileMustExist: true });
  const ownershipCandidate = new Database(ownershipCandidatePath, { readonly: true, fileMustExist: true });
  const emptySource = new Database(':memory:');
  try {
    const differences = [];
    auditOrganizationSeedPostimage(ownershipSource, ownershipCandidate, { seed },
      { writerSeedSha256: applied.seedSha256 }, privateDirectory, differences);
    assert.ok(differences.some(({ kind }) => kind === 'organization-seed-candidate-seo-ownership-mismatch'),
      'rejects reusing and rewriting another page’s SEO component');
    const newPageDifferences = [];
    auditOrganizationSeedPostimage(emptySource, ownershipCandidate, { seed },
      { writerSeedSha256: applied.seedSha256 }, privateDirectory, newPageDifferences);
    assert.ok(newPageDifferences.some(({ kind }) => kind === 'organization-seed-page-created-field-mismatch'),
      'rejects an organization seed marker on a newly created privacy page');
  } finally {
    emptySource.close();
    ownershipCandidate.close();
    ownershipSource.close();
  }

  // A draft whose SEO differs only in Open Graph/visibility metadata is an
  // independently edited draft. The audit must match the writer's decision
  // and preserve that draft's complete SEO payload.
  const draftParitySourcePath = path.join(tempRoot, 'draft-parity-source.db');
  const draftParityCandidatePath = path.join(tempRoot, 'draft-parity-candidate.db');
  const paritySourceWrite = new Database(databaseFile);
  await paritySourceWrite.backup(draftParitySourcePath);
  paritySourceWrite.close();
  const paritySourceSetup = new Database(draftParitySourcePath);
  const pageSeoId = (pageId) => paritySourceSetup.prepare(
    "SELECT cmp_id FROM pages_cmps WHERE entity_id=? AND component_type='shared.seo' AND field='seo'",
  ).get(pageId).cmp_id;
  const draftSeoId = pageSeoId(organizationDraft.id);
  const publishedSeoId = pageSeoId(organizationPublished.id);
  paritySourceSetup.prepare('UPDATE components_shared_seos SET seo_title=?,seo_description=?,noindex=0,og_title=NULL,og_description=NULL WHERE id=?')
    .run(null, 'Previous SEO description', publishedSeoId);
  paritySourceSetup.prepare('UPDATE components_shared_seos SET seo_title=?,seo_description=?,noindex=1,og_title=?,og_description=NULL WHERE id=?')
    .run(null, 'Previous SEO description', 'Draft Open Graph', draftSeoId);
  paritySourceSetup.close();
  fs.copyFileSync(draftParitySourcePath, draftParityCandidatePath);
  const parityCandidateWrite = new Database(draftParityCandidatePath);
  parityCandidateWrite.prepare('UPDATE components_shared_seos SET seo_title=?,seo_description=?,noindex=0,og_title=NULL,og_description=NULL WHERE id=?')
    .run(seed.organization.seo_title, seed.organization.seo_description, publishedSeoId);
  parityCandidateWrite.close();
  const parityCandidate = new Database(draftParityCandidatePath, { readonly: true, fileMustExist: true });
  const paritySource = new Database(draftParitySourcePath, { readonly: true, fileMustExist: true });
  try {
    const differences = [];
    auditOrganizationSeedPostimage(paritySource, parityCandidate, { seed },
      { writerSeedSha256: applied.seedSha256 }, privateDirectory, differences);
    assert.deepEqual(differences, [], 'draft SEO metadata and its own SEO text remain consistent with the writer');
  } finally {
    parityCandidate.close();
    paritySource.close();
  }

  const firstDocument = documents[0];
  await app.db.connection.raw('UPDATE site_documents SET purpose = ? WHERE id = ?', ['unexpected-fixture-purpose', firstDocument.id]);
  const tamperedDb = new Database(databaseFile, { readonly: true, fileMustExist: true });
  const tamperSourceDb = new Database(':memory:');
  try {
    const differences = [];
    auditOrganizationSeedPostimage(tamperSourceDb, tamperedDb, { seed }, { writerSeedSha256: applied.seedSha256 }, privateDirectory, differences);
    assert.ok(differences.some(({ kind }) => kind === 'organization-seed-document-metadata-mismatch'), 'rejects a synthetic postimage mutation');
  } finally { tamperedDb.close(); tamperSourceDb.close(); }
  await app.db.connection.raw('UPDATE site_documents SET purpose = ? WHERE id = ?', [firstDocument.purpose, firstDocument.id]);

  const draftEdit = '<p>Редакторский черновик после capture</p>';
  await app.documents(PAGE_UID).update({
    documentId: organizationDraft.documentId,
    data: { body: draftEdit },
  });
  const replay = await applyOrganizationContentSeedFromModule(seedModulePath, {
    strapi: app,
    fullAccessToken,
    privateDirectory,
  });
  assert.equal(replay.status, 'already-applied');
  assert.equal((await app.documents(PAGE_UID).findOne({ documentId: organizationDraft.documentId, status: 'draft' })).body, draftEdit);
  assert.equal((await app.documents(PAGE_UID).findOne({ documentId: organizationDraft.documentId, status: 'published' })).body,
    seed.organization.intro);
  assert.equal((await app.db.query(VERSION_UID).findMany({})).length, 3, 'replay does not duplicate physical versions');

});
