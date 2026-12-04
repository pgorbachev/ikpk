import { seedLegacyContentAdmin } from './legacy-content-admin.test.fixture.ts';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { after, before, test } from 'node:test';

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);
const cmsRoot = path.join(import.meta.dirname, '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ikpk-book-editor-strapi-'));
let app, base, editorJwt, multiRoleJwt, contentAdminJwt, superAdminJwt, outsideRoleJwt, pageDocumentId, otherDocumentId;

async function login(email, password) {
  const response = await fetch(`${base}/admin/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }),
  });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return JSON.parse(text).data.accessToken;
}
async function call(method, route, token, body, headers = {}) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, text };
}
async function callMultipart(route, token, fields) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  const response = await fetch(`${base}${route}`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null, text };
}

before(async () => {
  execFileSync(path.join(cmsRoot, 'node_modules/.bin/tsc'), ['--pretty', 'false', '--incremental', 'false'], { cwd: cmsRoot, stdio: 'inherit' });
  Object.assign(process.env, {
    NODE_ENV: 'development', HOST: '127.0.0.1', PORT: '0', STRAPI_TELEMETRY_DISABLED: 'true',
    APP_KEYS: 'book-editor-one,book-editor-two', ADMIN_JWT_SECRET: 'book-editor-admin-jwt',
    JWT_SECRET: 'book-editor-users-jwt', API_TOKEN_SALT: 'book-editor-api-token',
    TRANSFER_TOKEN_SALT: 'book-editor-transfer-token', ENCRYPTION_KEY: 'book-editor-encryption',
    DATABASE_CLIENT: 'sqlite', DATABASE_FILENAME: path.join(work, 'data.db'),
    IKPK_PRIVATE_DOCUMENTS_ROOT: path.resolve(path.join(work, 'private-documents')),
    CONTENT_ADMIN_EMAIL: 'retired-content-admin@example.invalid',
    CONTENT_ADMIN_PASSWORD: 'Legacy-role-test-password-2026',
  });
  fs.mkdirSync(process.env.IKPK_PRIVATE_DOCUMENTS_ROOT, { mode: 0o700 });
  process.env.IKPK_PRIVATE_DOCUMENTS_ROOT = fs.realpathSync(process.env.IKPK_PRIVATE_DOCUMENTS_ROOT);
  fs.chmodSync(process.env.IKPK_PRIVATE_DOCUMENTS_ROOT, 0o700);
  for (const key of ['CMS_TOKEN', 'IKPK_ENABLE_CAPTURE_TOKEN_BOOTSTRAP']) delete process.env[key];
  const { createStrapi } = require('@strapi/strapi');
  app = createStrapi({ appDir: cmsRoot, distDir: path.join(cmsRoot, 'dist') });
  app.dirs.static.public = path.join(work, 'public');
  fs.mkdirSync(path.join(work, 'public/uploads'), { recursive: true });
  await app.load();
  app.config.set('admin.autoOpen', false);
  await app.listen();
  base = `http://127.0.0.1:${app.server.httpServer.address().port}`;

  const pages = app.documents('api::page.page');
  const seed = {
    title: 'Книги и учебные материалы', slug: 'knigi-i-uchebnye-materialy', legacy_id: 'knigi-i-uchebnye-materialy',
    body: 'Исходный опубликованный текст', seo: { seo_title: 'Исходный SEO', seo_description: 'SEO описание' },
  };
  const created = await pages.create({ status: 'published', data: seed });
  pageDocumentId = created.documentId;
  const other = await pages.create({ status: 'published', data: {
    title: 'Другая страница', slug: 'unrelated-book-editor-test', legacy_id: 'unrelated-book-editor-test',
    body: 'Не менять', seo: { seo_title: 'Чужое SEO', seo_description: 'Чужое описание' },
  } });
  otherDocumentId = other.documentId;

  const editorRole = await app.service('admin::role').findOne({ code: 'strapi-editor' });
  assert.equal(await app.service('admin::role').findOne({ code: 'content-admin' }), null,
    'CMS startup must not recreate the retired content-admin role');
  assert.equal(await app.service('admin::user').findOneByEmail(process.env.CONTENT_ADMIN_EMAIL), null,
    'legacy credentials must not create an account');
  const adminRole = await seedLegacyContentAdmin(app);
  const superAdminRole = await app.service('admin::role').findOne({ code: 'strapi-super-admin' })
    ?? await app.service('admin::role').create({ name: 'Super admin test', code: 'strapi-super-admin' });
  const outsideRole = await app.service('admin::role').create({ name: 'Other content role', code: 'other-content-role' });
  const credentials = async (name, roles) => {
    const email = `${name}@example.invalid`, password = `Book-editor-test-${name}-password-2026`;
    await app.service('admin::user').create({ email, password, firstname: 'Book', lastname: name, isActive: true, roles: roles.map((role) => role.id) });
    return { email, password };
  };
  const editor = await credentials('editor', [editorRole]);
  const multi = await credentials('multi', [editorRole, adminRole]);
  const contentAdmin = await credentials('content-admin-only', [adminRole]);
  const superAdmin = await credentials('super-admin', [superAdminRole]);
  const outside = await credentials('outside', [outsideRole]);
  editorJwt = await login(editor.email, editor.password);
  multiRoleJwt = await login(multi.email, multi.password);
  contentAdminJwt = await login(contentAdmin.email, contentAdmin.password);
  superAdminJwt = await login(superAdmin.email, superAdmin.password);
  outsideRoleJwt = await login(outside.email, outside.password);
}, { timeout: 360_000 });

after(async () => {
  await app?.destroy();
  fs.rmSync(work, { recursive: true, force: true });
});

test('real Strapi narrow form publishes draft seller values and keeps unrelated draft changes', async () => {
  const read = await call('GET', '/admin/site-books', editorJwt);
  assert.equal(read.status, 200, read.text);
  assert.equal(read.body.draft, 'Исходный опубликованный текст');
  assert.equal(read.body.published, 'Исходный опубликованный текст');
  const noOpPublish = await call('POST', '/admin/site-books/publish', editorJwt,
    { body: read.body.published }, { 'if-match': `"${read.body.revision}"` });
  assert.equal(noOpPublish.status, 200, noOpPublish.text);
  const initialVersions = await app.db.query('api::page.page').findMany({
    where: { documentId: pageDocumentId }, select: ['id', 'publishedAt'],
  });
  const initialTimes = await app.db.connection('pages').select('id', 'updated_at').whereIn('id', initialVersions.map(({ id }) => id));
  assert.equal(initialTimes[0].updated_at, initialTimes[1].updated_at,
    'matching draft and published metadata should not manufacture a pending draft');

  const draft = await call('PUT', '/admin/site-books/draft', editorJwt, { body: 'Черновик ИП Первый & Партнёры <script>текст</script>' }, {
    'if-match': `"${noOpPublish.body.revision}"`,
  });
  assert.equal(draft.status, 200, draft.text);
  assert.equal(draft.body.published, 'Исходный опубликованный текст');
  assert.equal((await app.documents('api::page.page').findOne({ documentId: pageDocumentId, status: 'published' })).body, 'Исходный опубликованный текст');
  assert.equal((await app.documents('api::page.page').findOne({ documentId: pageDocumentId, status: 'draft' })).body, 'Черновик ИП Первый & Партнёры <script>текст</script>');

  const sellerDraft = await call('PUT', '/admin/site-books/draft', editorJwt, {
    body: draft.body.draft,
    seller_name: 'ИП Тестовый продавец',
    seller_inn: '123456789012',
    seller_ogrnip: '123456789012345',
  }, { 'if-match': `"${draft.body.revision}"` });
  assert.equal(sellerDraft.status, 200, sellerDraft.text);
  assert.deepEqual(sellerDraft.body.draftSeller, {
    name: 'ИП Тестовый продавец', inn: '123456789012', ogrnip: '123456789012345',
  });

  const invalidSeller = { seller_name: 'ИП Тестовый продавец', seller_inn: 'ИНН 123456789012', seller_ogrnip: '123456789012345' };
  const publishInvalidSeller = await call('POST', '/admin/site-books/publish', editorJwt, invalidSeller,
    { 'if-match': `"${sellerDraft.body.revision}"` });
  assert.equal(publishInvalidSeller.status, 400, publishInvalidSeller.text);
  assert.match(publishInvalidSeller.text, /ИНН/);
  await assert.rejects(() => app.documents('api::page.page').update({
    documentId: pageDocumentId, status: 'draft', data: invalidSeller,
  }), /ИНН/);

  const conflict = await call('POST', '/admin/site-books/publish', editorJwt, { body: 'Устаревшая запись' }, {
    'if-match': `"${read.body.revision}"`,
  });
  assert.equal(conflict.status, 409);
  await app.documents('api::page.page').update({ documentId: pageDocumentId, status: 'draft', data: {
    title: 'Редакторский заголовок черновика',
    seo: { seo_title: 'SEO черновика', seo_description: 'Описание черновика' },
  } });
  const beforePublish = await call('GET', '/admin/site-books', editorJwt);
  const publish = await call('POST', '/admin/site-books/publish', editorJwt, { body: sellerDraft.body.draft }, {
    'if-match': `"${beforePublish.body.revision}"`,
  });
  assert.equal(publish.status, 200, publish.text);
  for (const status of ['draft', 'published']) {
    const page = await app.documents('api::page.page').findOne({ documentId: pageDocumentId, status, populate: ['seo'] });
    assert.equal(page.body, sellerDraft.body.draft);
    assert.equal(page.seller_name, 'ИП Тестовый продавец');
    assert.equal(page.seller_inn, '123456789012');
    assert.equal(page.seller_ogrnip, '123456789012345');
    assert.equal(page.title, status === 'draft' ? 'Редакторский заголовок черновика' : 'Книги и учебные материалы');
    assert.equal(page.seo.seo_title, status === 'draft' ? 'SEO черновика' : 'Исходный SEO');
  }
  const updated = await app.db.query('api::page.page').findMany({ where: { documentId: pageDocumentId }, select: ['id', 'publishedAt'] });
  const raw = await app.db.connection('pages').select('id', 'updated_at').whereIn('id', updated.map(({ id }) => id));
  const draftTime = new Date(raw.find(({ id }) => !updated.find((row) => row.id === id).publishedAt)?.updated_at).getTime();
  const publishedTime = new Date(raw.find(({ id }) => updated.find((row) => row.id === id).publishedAt)?.updated_at).getTime();
  assert.ok(draftTime > publishedTime, 'unpublished title and SEO must keep the draft newer than publication');
  const rejected = await call('POST', '/admin/site-books/publish', editorJwt, { body: 'Подмена', slug: 'unrelated-book-editor-test' }, {
    'if-match': `"${publish.body.revision}"`,
  });
  assert.equal(rejected.status, 400);
  assert.equal((await app.documents('api::page.page').findOne({ documentId: otherDocumentId, status: 'published' })).body, 'Не менять');
});

test('real Strapi enforces refresh capability boundaries by stored roles, including multiple roles', async () => {
  const status = await call('GET', '/admin/site-refresh', editorJwt);
  assert.equal(status.status, 200, status.text);
  assert.equal(status.body.canRestore, false);
  for (const action of [{ action: 'restore' }, { action: 'cancel-starting', token: 'a'.repeat(32), ownerPid: process.pid }]) {
    const denied = await call('POST', '/admin/site-refresh', editorJwt, action);
    assert.equal(denied.status, 403);
  }
  const multi = await call('GET', '/admin/site-refresh', multiRoleJwt);
  assert.equal(multi.status, 200, multi.text);
  assert.equal(multi.body.canRestore, true);
  const post = await call('POST', '/admin/site-refresh', editorJwt, { action: 'invalid' });
  assert.equal(post.status, 400);
  assert.equal(post.body.canRestore, false);
});

test('Pages-menu server capability permits the three editor roles and rejects an unrelated role', async () => {
  for (const token of [editorJwt, contentAdminJwt, superAdminJwt]) {
    const response = await call('GET', '/admin/site-books', token);
    assert.equal(response.status, 200, response.text);
  }
  const refused = await call('GET', '/admin/site-books', outsideRoleJwt);
  assert.equal(refused.status, 403);
});

test('private site documents are role-gated, versioned, and absent from the public API', async () => {
  const anonymous = await fetch(`${base}/admin/site-documents`);
  assert.equal(anonymous.status, 401);
  const refused = await call('GET', '/admin/site-documents', outsideRoleJwt);
  assert.equal(refused.status, 403);
  const refusedWrite = await call('POST', '/admin/site-documents', outsideRoleJwt, {
    name: 'Must not be created', purpose: 'general',
  });
  assert.equal(refusedWrite.status, 403);

  for (const token of [editorJwt, contentAdminJwt, superAdminJwt]) {
    const listed = await call('GET', '/admin/site-documents', token);
    assert.equal(listed.status, 200, listed.text);
    assert.ok(Array.isArray(listed.body.documents), 'admin response uses the flat documents list');
  }

  const created = await call('POST', '/admin/site-documents', editorJwt, {
    name: 'Synthetic offer for route test', purpose: 'general', description: 'Local test fixture only',
  });
  assert.ok([200, 201].includes(created.status), created.text);
  assert.ok(['string', 'number'].includes(typeof created.body.document.id));
  assert.equal(created.body.document.activeVersion, null);
  const documentId = created.body.document.id;
  const pdf = new Blob([Buffer.from('%PDF-1.4\n% synthetic local fixture\n%%EOF\n')], { type: 'application/pdf' });
  const upload = (name) => callMultipart(`/admin/site-documents/${documentId}/versions`, editorJwt, {
    file: new File([pdf], name, { type: 'application/pdf' }),
  });

  const first = await upload('offer-v1.pdf');
  assert.ok([200, 201].includes(first.status), first.text);
  assert.ok(['string', 'number'].includes(typeof first.body.version.id));
  assert.doesNotMatch(JSON.stringify(first.body), /storage_key/);
  const publishFirst = await call('POST', `/admin/site-documents/${documentId}/versions/${first.body.version.id}/publish`, editorJwt, {});
  assert.equal(publishFirst.status, 200, publishFirst.text);
  assert.equal(publishFirst.body.document.activeVersion, first.body.version.id);

  const second = await upload('offer-v2.pdf');
  assert.ok([200, 201].includes(second.status), second.text);
  const pending = await call('GET', '/admin/site-documents', editorJwt);
  const listedDocument = pending.body.documents.find(({ id }) => id === documentId);
  assert.ok(listedDocument, 'created document remains in the admin list');
  assert.equal(listedDocument.activeVersion, first.body.version.id, 'upload leaves the current version active until explicit publication');
  assert.doesNotMatch(JSON.stringify(pending.body), /storage_key/);

  const publishSecond = await call('POST', `/admin/site-documents/${documentId}/versions/${second.body.version.id}/publish`, editorJwt, {});
  assert.equal(publishSecond.status, 200, publishSecond.text);
  assert.equal(publishSecond.body.document.activeVersion, second.body.version.id);
  const publicRoute = await fetch(`${base}/api/site-documents`);
  assert.equal(publicRoute.status, 404, 'private records have no generic public API route');

  const missingConfirmation = await call('POST', '/admin/site-documents', editorJwt, {
    name: 'Synthetic signed offer', purpose: 'payment_offer_signed',
  });
  assert.equal(missingConfirmation.status, 400);
  const signed = await call('POST', '/admin/site-documents', editorJwt, {
    name: 'Synthetic signed offer', purpose: 'payment_offer_signed', confirmPurpose: true,
  });
  assert.equal(signed.status, 201, signed.text);
  const duplicateSigned = await call('POST', '/admin/site-documents', editorJwt, {
    name: 'Another signed offer', purpose: 'payment_offer_signed', confirmPurpose: true,
  });
  assert.equal(duplicateSigned.status, 409, 'the payment offer must be replaced on its existing card');
  const signedPdf = new Blob(['%PDF-1.4\n% signed offer fixture\n%%EOF\n'], { type: 'application/pdf' });
  const signedUpload = await callMultipart(`/admin/site-documents/${signed.body.document.id}/versions`, editorJwt, {
    file: new File([signedPdf], 'signed.pdf', { type: 'application/pdf' }),
  });
  assert.equal(signedUpload.status, 201, signedUpload.text);
  const signedPublish = await call('POST', `/admin/site-documents/${signed.body.document.id}/versions/${signedUpload.body.version.id}/publish`, editorJwt, { confirmPurpose: true });
  assert.equal(signedPublish.status, 200, signedPublish.text);

  const unsigned = await call('POST', '/admin/site-documents', editorJwt, {
    name: 'Synthetic unsigned offer', purpose: 'organization_offer_unsigned', confirmPurpose: true,
  });
  assert.equal(unsigned.status, 201, unsigned.text);
  const unsignedUpload = await callMultipart(`/admin/site-documents/${unsigned.body.document.id}/versions`, editorJwt, {
    file: new File([signedPdf], 'unsigned.pdf', { type: 'application/pdf' }),
  });
  assert.equal(unsignedUpload.status, 201, unsignedUpload.text);
  const duplicateActive = await call('POST', `/admin/site-documents/${unsigned.body.document.id}/versions/${unsignedUpload.body.version.id}/publish`, editorJwt, { confirmPurpose: true });
  assert.equal(duplicateActive.status, 400, 'signed and unsigned active documents cannot reuse identical bytes');
  const ordinarySigned = await uploadFor(documentId, 'signed-as-general.pdf', signedPdf);
  assert.equal(ordinarySigned.status, 201, ordinarySigned.text);
  const ordinarySignedPublish = await call('POST', `/admin/site-documents/${documentId}/versions/${ordinarySigned.body.version.id}/publish`, editorJwt, {});
  assert.equal(ordinarySignedPublish.status, 400, 'signed PDF bytes cannot be released as a general document');
  const signedGeneral = await uploadFor(signed.body.document.id, 'general-as-signed.pdf');
  const signedGeneralPublish = await call('POST', `/admin/site-documents/${signed.body.document.id}/versions/${signedGeneral.body.version.id}/publish`, editorJwt, { confirmPurpose: true });
  assert.equal(signedGeneralPublish.status, 400, 'already public general PDF bytes cannot be activated as signed');


  const invalidMime = await callMultipart(`/admin/site-documents/${documentId}/versions`, editorJwt, {
    file: new File([pdf], 'not-really-a-pdf.pdf', { type: 'text/plain' }),
  });
  assert.equal(invalidMime.status, 400);
  const privateFilesBeforeFailure = fs.readdirSync(process.env.IKPK_PRIVATE_DOCUMENTS_ROOT).sort();
  await app.db.connection.raw("CREATE TRIGGER fail_private_document_insert BEFORE INSERT ON site_document_versions BEGIN SELECT RAISE(ABORT, 'synthetic local write failure'); END");
  try {
    const failedWrite = await callMultipart(`/admin/site-documents/${documentId}/versions`, editorJwt, {
      file: new File([pdf], 'must-be-cleaned-up.pdf', { type: 'application/pdf' }),
    });
    assert.equal(failedWrite.status, 500);
  } finally {
    await app.db.connection.raw('DROP TRIGGER fail_private_document_insert');
  }
  assert.deepEqual(fs.readdirSync(process.env.IKPK_PRIVATE_DOCUMENTS_ROOT).sort(), privateFilesBeforeFailure,
    'a failed metadata insert removes the durable PDF bytes');

  const concurrent = await call('POST', '/admin/site-documents', editorJwt, {
    name: 'Concurrent local upload fixture', purpose: 'general',
  });
  assert.equal(concurrent.status, 201, concurrent.text);
  const concurrentId = concurrent.body.document.id;
  const removeVersionReadDelay = delayFindMany('api::site-document-version.site-document-version',
    (params) => params?.where?.document?.id === concurrentId);
  let concurrentUploads;
  try {
    concurrentUploads = await Promise.all([uploadFor(concurrentId, 'parallel-a.pdf'), uploadFor(concurrentId, 'parallel-b.pdf')]);
  } finally { removeVersionReadDelay(); }
  assert.deepEqual(concurrentUploads.map(({ status }) => status), [201, 201]);
  const concurrentList = await call('GET', '/admin/site-documents', editorJwt);
  const concurrentRecord = concurrentList.body.documents.find(({ id }) => id === concurrentId);
  assert.deepEqual(concurrentRecord.versions.map(({ versionNumber }) => versionNumber), [1, 2],
    'simultaneous uploads reserve distinct consecutive version numbers');
  assert.equal(concurrentRecord.activeVersion, null, 'uploading versions does not change publication');
  const firstVersion = concurrentRecord.versions[0];
  const secondVersion = concurrentRecord.versions[1];
  assert.equal((await call('POST', `/admin/site-documents/${concurrentId}/versions/${firstVersion.id}/publish`, editorJwt, {})).status, 200);
  assert.equal((await call('POST', `/admin/site-documents/${concurrentId}/versions/${secondVersion.id}/publish`, editorJwt, {})).status, 200);
  const restoreOld = await call('POST', `/admin/site-documents/${concurrentId}/versions/${firstVersion.id}/publish`, editorJwt, {});
  assert.equal(restoreOld.status, 400, 'an inactive earlier version cannot be restored after a newer publication');
  const remainsLatest = await call('GET', '/admin/site-documents', editorJwt);
  assert.equal(remainsLatest.body.documents.find(({ id }) => id === concurrentId).activeVersion, secondVersion.id);

  const signedConcurrent = signed.body.document.id;
  const unsignedConcurrent = unsigned.body.document.id;
  const racePdf = new Blob(['%PDF-1.4\n% concurrent offer fixture\n%%EOF\n'], { type: 'application/pdf' });
  const signedRaceUpload = await uploadFor(signedConcurrent, 'same-bytes-signed.pdf', racePdf);
  const unsignedRaceUpload = await uploadFor(unsignedConcurrent, 'same-bytes-unsigned.pdf', racePdf);
  assert.equal(signedRaceUpload.status, 201, signedRaceUpload.text);
  assert.equal(unsignedRaceUpload.status, 201, unsignedRaceUpload.text);
  const removeCounterpartReadDelay = delayFindMany('api::site-document.site-document',
    (params) => ['payment_offer_signed', 'organization_offer_unsigned'].includes(params?.where?.purpose));
  let opposingPublishes;
  try {
    opposingPublishes = await Promise.all([
      call('POST', `/admin/site-documents/${signedConcurrent}/versions/${signedRaceUpload.body.version.id}/publish`, editorJwt, { confirmPurpose: true }),
      call('POST', `/admin/site-documents/${unsignedConcurrent}/versions/${unsignedRaceUpload.body.version.id}/publish`, editorJwt, { confirmPurpose: true }),
    ]);
  } finally { removeCounterpartReadDelay(); }
  assert.deepEqual(opposingPublishes.map(({ status }) => status).sort(), [200, 400],
    'opposing purposes cannot concurrently activate identical file bytes');

  const syntheticFailure = app.db.lifecycles.subscribe({
    models: ['api::site-document-version.site-document-version'],
    afterCreate() { throw new Error('synthetic afterCreate failure'); },
  });
  const beforeAfterCreateFailure = fs.readdirSync(process.env.IKPK_PRIVATE_DOCUMENTS_ROOT).sort();
  try {
    const failedAfterCreate = await uploadFor(concurrentId, 'after-create-failure.pdf');
    assert.equal(failedAfterCreate.status, 500);
  } finally { syntheticFailure(); }
  assert.deepEqual(fs.readdirSync(process.env.IKPK_PRIVATE_DOCUMENTS_ROOT).sort(), beforeAfterCreateFailure,
    'a transactional afterCreate failure rolls back metadata before removing uploaded bytes');
  const persistedAfterCreateFailure = await app.db.query('api::site-document-version.site-document-version').findMany({
    where: { document: { id: concurrentId } },
  });
  assert.equal(persistedAfterCreateFailure.length, concurrentRecord.versions.length,
    'the metadata row and relation roll back with the failing afterCreate hook');

  const emptyUpload = await callMultipart(`/admin/site-documents/${concurrentId}/versions`, editorJwt, {
    file: new File([], 'empty.pdf', { type: 'application/pdf' }),
  });
  assert.equal(emptyUpload.status, 400, 'empty PDFs are reported as user input errors');
  const fakePdf = await callMultipart(`/admin/site-documents/${concurrentId}/versions`, editorJwt, {
    file: new File([Buffer.from('not pdf')], 'fake.pdf', { type: 'application/pdf' }),
  });
  assert.equal(fakePdf.status, 400, 'PDF MIME and extension cannot make non-PDF bytes acceptable');

  async function uploadFor(id, name, bytes = pdf) {
    return callMultipart(`/admin/site-documents/${id}/versions`, editorJwt, {
      file: new File([bytes], name, { type: 'application/pdf' }),
    });
  }
  function delayFindMany(uid, predicate) {
    const originalQuery = app.db.query;
    app.db.query = function delayedQuery(targetUid, ...args) {
      const query = originalQuery.call(this, targetUid, ...args);
      if (targetUid === uid) {
        const findMany = query.findMany.bind(query);
        query.findMany = async (params) => {
          const result = await findMany(params);
          if (predicate(params)) await new Promise((resolve) => setTimeout(resolve, 80));
          return result;
        };
      }
      return query;
    };
    return () => { app.db.query = originalQuery; };
  }
});

test('real Strapi protects organization section keys across reordering, renaming, removal and reuse', async () => {
  const pages = app.documents('api::page.page');
  const created = await pages.create({ status: 'draft', data: {
    title: 'Сведения об организации',
    slug: 'svedeniya-ob-obrazovatelnoy-organizatsii',
    legacy_id: 'svedeniya-ob-obrazovatelnoy-organizatsii',
    organization_sections: [
      { anchor: 'alpha-section', legacy_anchor: 'old-alpha', title: 'Первый раздел', kind: 'content', visible: true },
      { anchor: 'beta-section', legacy_anchor: 'old-beta', title: 'Второй раздел', kind: 'content', visible: true },
    ],
  } });
  const initial = await pages.findOne({ documentId: created.documentId, status: 'draft', populate: ['organization_sections'] });
  const reordered = [
    { ...initial.organization_sections[1], title: 'Переименованный второй раздел' },
    { ...initial.organization_sections[0], title: 'Переименованный первый раздел' },
  ];
  await pages.update({ documentId: created.documentId, status: 'draft', data: { organization_sections: reordered } });
  const afterRename = await pages.findOne({ documentId: created.documentId, status: 'draft', populate: ['organization_sections'] });
  assert.deepEqual(afterRename.organization_sections.map(({ anchor }) => anchor), ['beta-section', 'alpha-section']);
  assert.equal(afterRename.organization_sections[1].title, 'Переименованный первый раздел');
  await assert.rejects(() => pages.update({ documentId: created.documentId, status: 'draft', data: {
    organization_sections: [{ ...afterRename.organization_sections[1], anchor: 'renamed-key' }],
  } }), /Стабильный адрес существующего раздела/);

  await pages.update({ documentId: created.documentId, status: 'draft', data: {
    organization_sections: [afterRename.organization_sections[0]],
  } });
  await assert.rejects(() => pages.update({ documentId: created.documentId, status: 'draft', data: {
    organization_sections: [
      afterRename.organization_sections[0],
      { anchor: 'alpha-section', title: 'Повторный адрес', kind: 'content', visible: true },
    ],
  } }), /зарезервирован для исторической ссылки/);
});

test('clean import creates the seed through Strapi and a replay preserves editor draft and publication', async () => {
  await app.documents('api::page.page').delete({ documentId: pageDocumentId });
  await app.db.query('api::address-history.address-history').deleteMany({ where: { address: '/knigi-i-uchebnye-materialy' } });
  const token = await app.service('admin::api-token').create({
    name: 'book-import-test', description: 'test import', type: 'full-access', kind: 'content-api', lifespan: null,
  });
  const transfer = path.join(work, 'transfer');
  const bundleDir = path.join(work, 'scripts');
  fs.mkdirSync(transfer, { recursive: true });
  fs.mkdirSync(bundleDir, { recursive: true });
  fs.mkdirSync(path.join(work, 'migration'), { recursive: true });
  fs.writeFileSync(path.join(work, 'migration/legacy-transfer-dir.json'), JSON.stringify({ relativeDir: 'transfer' }));
  for (const name of ['articles', 'course_groups', 'institutes', 'news', 'promotions', 'schedule_entries', 'seminars', 'static_pages', 'teachers', 'video_playlists']) {
    fs.writeFileSync(path.join(transfer, `${name}.json`), '[]\n');
  }
  const importer = path.join(bundleDir, 'import.mjs');
  execFileSync(path.join(cmsRoot, 'node_modules/.bin/esbuild'), [
    path.join(cmsRoot, '..', 'scripts/import.ts'), '--bundle', '--platform=node', '--format=esm', '--packages=external', `--outfile=${importer}`,
  ], { cwd: cmsRoot, stdio: 'inherit' });
  fs.symlinkSync(path.join(cmsRoot, 'node_modules'), path.join(work, 'node_modules'));
  const runImport = async () => {
    try {
      await execFileAsync(process.execPath, [importer, '--skip-media'], {
        cwd: work, timeout: 90_000, env: { ...process.env, STRAPI_URL: base, STRAPI_API_TOKEN: token.accessKey },
      });
    } catch (error) {
      throw new Error(`clean importer failed: ${error.stderr || error.message}`, { cause: error });
    }
  };
  await runImport();
  const pages = app.documents('api::page.page');
  const seeded = await app.db.query('api::page.page').findMany({ where: { slug: 'knigi-i-uchebnye-materialy' }, select: ['id', 'documentId', 'publishedAt', 'body'] });
  assert.equal(seeded.length, 2);
  const published = await pages.findOne({ documentId: seeded[0].documentId, status: 'published', populate: ['seo'] });
  const draft = await pages.findOne({ documentId: seeded[0].documentId, status: 'draft', populate: ['seo'] });
  assert.ok(published, `clean import must create published version: ${JSON.stringify(seeded)}`);
  assert.equal(published.body, 'Издательский дом ИКПК выпускает книги и учебные материалы. Продавец книг — ИП Тучанфа В.А.');
  assert.equal(draft.body, published.body);
  pageDocumentId = seeded[0].documentId;

  const view = await call('GET', '/admin/site-books', editorJwt);
  const draftEdit = await call('PUT', '/admin/site-books/draft', editorJwt, { body: 'Редакторский черновик' }, { 'if-match': `"${view.body.revision}"` });
  assert.equal(draftEdit.status, 200, draftEdit.text);
  await runImport();
  assert.equal((await pages.findOne({ documentId: pageDocumentId, status: 'published' })).body, published.body);
  assert.equal((await pages.findOne({ documentId: pageDocumentId, status: 'draft' })).body, 'Редакторский черновик');
});
