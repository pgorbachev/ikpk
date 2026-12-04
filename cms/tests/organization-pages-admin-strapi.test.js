import { seedLegacyContentAdmin } from './legacy-content-admin.test.fixture.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { validPrivacyText } from './fixtures/organization-privacy.mjs';

const require = createRequire(import.meta.url);
const cmsRoot = path.join(import.meta.dirname, '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ikpk-org-pages-admin-'));
let app, base, tokens = {}, roles = {}, editorUserId, organizationDocumentId, privacyDocumentId;
let activeGeneralId, activeUnsignedId, signedOfferId, inactiveGeneralId, signedUrl, signedAlias;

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
  const parsed = (() => {
    try { return text ? JSON.parse(text) : null; } catch { return null; }
  })();
  return { status: response.status, body: parsed, text };
}

function withoutDocumentLabels(section) {
  const copy = { ...section };
  delete copy.documents;
  return copy;
}

before(async () => {
  execFileSync(path.join(cmsRoot, 'node_modules/.bin/tsc'), ['--pretty', 'false', '--incremental', 'false'], { cwd: cmsRoot, stdio: 'inherit' });
  Object.assign(process.env, {
    NODE_ENV: 'development', HOST: '127.0.0.1', PORT: '0', STRAPI_TELEMETRY_DISABLED: 'true',
    APP_KEYS: 'org-pages-one,org-pages-two', ADMIN_JWT_SECRET: 'org-pages-admin-jwt',
    JWT_SECRET: 'org-pages-users-jwt', API_TOKEN_SALT: 'org-pages-api-token',
    TRANSFER_TOKEN_SALT: 'org-pages-transfer-token', ENCRYPTION_KEY: 'org-pages-encryption',
    DATABASE_CLIENT: 'sqlite', DATABASE_FILENAME: path.join(work, 'data.db'),
  });
  for (const key of ['CMS_TOKEN', 'CONTENT_ADMIN_EMAIL', 'CONTENT_ADMIN_PASSWORD', 'IKPK_ENABLE_CAPTURE_TOKEN_BOOTSTRAP']) delete process.env[key];
  app = require('@strapi/strapi').createStrapi({ appDir: cmsRoot, distDir: path.join(cmsRoot, 'dist') });
  app.dirs.static.public = path.join(work, 'public');
  fs.mkdirSync(path.join(work, 'public/uploads'), { recursive: true });
  await app.load();
  await seedLegacyContentAdmin(app);
  app.config.set('admin.autoOpen', false);
  await app.listen();
  base = `http://127.0.0.1:${app.server.httpServer.address().port}`;

  const pages = app.documents('api::page.page');
  const organization = await pages.create({ status: 'published', data: {
    title: 'Сведения об организации', slug: 'svedeniya-ob-obrazovatelnoy-organizatsii',
    legacy_id: 'svedeniya-ob-obrazovatelnoy-organizatsii', body: 'Вводный текст',
    seo: { seo_title: 'Сведения SEO', seo_description: 'Описание сведений', og_title: 'Открытый заголовок', og_description: 'Открытое описание', noindex: true },
    organization_sections: [
      { anchor: 'about', title: 'Основные сведения', kind: 'basic', visible: true, body: '', details: [{ label: 'Адрес', value: 'Санкт-Петербург' }, { label: 'Форма', value: 'очно' }] },
      { anchor: 'education', title: 'Образование', kind: 'education', visible: true, body: '', programs: [{ name: 'Психология', duration: '1 год', format: 'Очно' }, { name: 'Психология', duration: '2 года', format: 'Заочно' }] },
    ],
  } });
  organizationDocumentId = organization.documentId;
  const privacy = await pages.create({ status: 'published', data: {
    title: 'Политика конфиденциальности', slug: 'politika-konfidencialnosti',
    legacy_id: 'politika-konfidencialnosti', body: validPrivacyText, show_privacy_previous_edition: false,
    seo: { seo_title: 'Политика SEO', seo_description: 'Описание политики' },
  } });
  privacyDocumentId = privacy.documentId;
  await pages.create({ status: 'published', data: {
    title: 'Чужая страница', slug: 'unrelated-org-pages-test', legacy_id: 'unrelated-org-pages-test',
    body: 'Не менять', seo: { seo_title: 'Чужой SEO', seo_description: 'Чужое описание' },
  } });

  const addDocument = async (name, purpose, active, { storageKey, aliases } = {}) => {
    const document = await app.db.query('api::site-document.site-document').create({ data: { name, purpose } });
    if (!active) return document.id;
    const version = await app.db.query('api::site-document-version.site-document-version').create({ data: {
      document: document.id, version_number: 1, sha256: String(document.id).padStart(64, '0'),
      storage_key: storageKey ?? `synthetic/${document.id}.pdf`, legacy_aliases: aliases,
      original_name: `${document.id}.pdf`, mime_type: 'application/pdf', file_size: 64,
    } });
    await app.db.query('api::site-document.site-document').update({ where: { id: document.id }, data: { active_version: version.id } });
    return document.id;
  };
  activeGeneralId = await addDocument('Действующая политика архив.pdf', 'general', true);
  activeUnsignedId = await addDocument('Оферта организации без печати.pdf', 'organization_offer_unsigned', true);
  const signedStorageKey = randomUUID();
  signedUrl = `/documents/site/${createHash('sha256').update(signedStorageKey).digest('hex')}.pdf`;
  signedAlias = '/old/signed-offer.pdf';
  signedOfferId = await addDocument('Оферта для оплаты с печатью.pdf', 'payment_offer_signed', true,
    { storageKey: signedStorageKey, aliases: [signedAlias] });
  inactiveGeneralId = await addDocument('Черновой архив.pdf', 'general', false);

  roles = {
    editor: await app.service('admin::role').findOne({ code: 'strapi-editor' }),
    contentAdmin: await app.service('admin::role').findOne({ code: 'content-admin' }),
    superAdmin: await app.service('admin::role').findOne({ code: 'strapi-super-admin' })
      ?? await app.service('admin::role').create({ name: 'Super admin test', code: 'strapi-super-admin' }),
    outside: await app.service('admin::role').create({ name: 'Other page role', code: 'other-org-pages-role' }),
  };
  assert.ok(roles.editor);
  assert.ok(roles.contentAdmin);
  assert.ok(roles.superAdmin);
  const email = 'editor@example.invalid', password = 'Org-pages-editor-password-2026';
  const editor = await app.service('admin::user').create({ email, password, firstname: 'Org', lastname: 'Editor', isActive: true, roles: [roles.editor.id] });
  editorUserId = editor.id;
  tokens.editor = await login(email, password);
}, { timeout: 360_000 });

after(async () => {
  await app?.destroy();
  fs.rmSync(work, { recursive: true, force: true });
});

test('real Strapi exposes only the two page records and keeps reads side-effect free', async () => {
  const before = await app.documents('api::page.page').findMany({ filters: { documentId: { $in: [organizationDocumentId, privacyDocumentId] } }, status: 'draft', populate: ['seo', 'organization_sections'] });
  const response = await call('GET', '/admin/organization-pages', tokens.editor);
  assert.equal(response.status, 200, response.text);
  assert.deepEqual(response.body.pages.map(({ slug }) => slug).sort(), [
    'politika-konfidencialnosti', 'svedeniya-ob-obrazovatelnoy-organizatsii',
  ]);
  assert.equal(JSON.stringify(response.body).includes('legacy_id'), false);
  assert.equal(JSON.stringify(response.body).includes('unrelated-org-pages-test'), false);
  assert.equal(JSON.stringify(response.body).includes('organization_anchor_history'), false);
  assert.equal(JSON.stringify(response.body).includes('storage_key'), false, 'private storage identifiers never enter the editor payload');
  assert.equal(response.body.pages.find(({ slug }) => slug === 'svedeniya-ob-obrazovatelnoy-organizatsii').sections.length, 2);
  assert.deepEqual(response.body.pages.find(({ slug }) => slug === 'svedeniya-ob-obrazovatelnoy-organizatsii').sections[1].programs.map(({ name }) => name), ['Психология', 'Психология']);
  assert.deepEqual(new Set(response.body.documents.map(({ name }) => name)), new Set(['Оферта организации без печати.pdf', 'Действующая политика архив.pdf']));
  const after = await app.documents('api::page.page').findMany({ filters: { documentId: { $in: [organizationDocumentId, privacyDocumentId] } }, status: 'draft', populate: ['seo', 'organization_sections'] });
  assert.deepEqual(after, before, 'opening the editor must not create or alter Page records');
});

test('invalid organization image input is rejected before draft or revision changes', async () => {
  const read = await call('GET', '/admin/organization-pages', tokens.editor);
  const organization = read.body.pages.find(({ slug }) => slug === 'svedeniya-ob-obrazovatelnoy-organizatsii');
  const before = await app.documents('api::page.page').findOne({ documentId: organizationDocumentId, status: 'draft' });
  const refused = await call('PUT', '/admin/organization-pages/svedeniya-ob-obrazovatelnoy-organizatsii/draft', tokens.editor,
    { bodyText: '![Внешнее изображение](https://example.org/not-a-ministry-image.png)' }, { 'if-match': `"${organization.revision}"` });
  assert.equal(refused.status, 400, refused.text);
  assert.match(refused.text, /вводн|изображ/i);

  const signedImageLink = await call('PUT', '/admin/organization-pages/svedeniya-ob-obrazovatelnoy-organizatsii/draft', tokens.editor,
    { bodyText: `[![Оферта](/media/legacy/educationMinistryIcon.png)](https://ikpk.su/documents/publichnaya-oferta-s-pechatyu.pdf)` }, { 'if-match': `"${organization.revision}"` });
  assert.equal(signedImageLink.status, 400, signedImageLink.text);
  assert.match(signedImageLink.text, /оферт/i);
  const after = await app.documents('api::page.page').findOne({ documentId: organizationDocumentId, status: 'draft' });
  const afterRead = await call('GET', '/admin/organization-pages', tokens.editor);
  const organizationAfter = afterRead.body.pages.find(({ slug }) => slug === 'svedeniya-ob-obrazovatelnoy-organizatsii');
  assert.equal(after.body, before.body);
  assert.equal(organizationAfter.revision, organization.revision);

  const privacy = read.body.pages.find(({ slug }) => slug === 'politika-konfidencialnosti');
  const privacyBefore = await app.documents('api::page.page').findOne({ documentId: privacyDocumentId, status: 'draft' });
  const standardSave = await call('PUT', '/admin/organization-pages/politika-konfidencialnosti/draft', tokens.editor,
    { bodyText: privacy.bodyText }, { 'if-match': `"${privacy.revision}"` });
  assert.equal(standardSave.status, 200, standardSave.text);
  const privacyDraft = await app.documents('api::page.page').findOne({ documentId: privacyDocumentId, status: 'draft' });
  assert.equal(privacyDraft.body, privacyBefore.body);
});

test('dedicated editor writes only draft allowlisted fields, rejects stale revisions, and publishes explicitly', async () => {
  const read = await call('GET', '/admin/organization-pages', tokens.editor);
  assert.equal(read.status, 200, read.text);
  const organization = read.body.pages.find(({ slug }) => slug === 'svedeniya-ob-obrazovatelnoy-organizatsii');
  const sections = organization.sections.map(withoutDocumentLabels);
  const saved = await call('PUT', '/admin/organization-pages/svedeniya-ob-obrazovatelnoy-organizatsii/draft', tokens.editor, {
    title: 'Новые сведения', bodyText: 'Обновлённое введение',
    seo: { title: 'Новый SEO', description: 'Новое описание' },
    sections: [
      { ...sections[1], title: 'Образование и обучение', visible: false, documentIds: [activeUnsignedId, activeGeneralId] },
      sections[0],
      { anchor: 'new-section-1', legacyAnchor: '', title: 'Новый раздел', kind: 'content', visible: true, bodyText: 'Текст нового раздела', details: [], programs: [], documentIds: [] },
    ],
  }, { 'if-match': `"${organization.revision}"` });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.body.page.title, 'Новые сведения');
  assert.equal(saved.body.page.publishedTitle, 'Сведения об организации');

  const stale = await call('PUT', '/admin/organization-pages/svedeniya-ob-obrazovatelnoy-organizatsii/draft', tokens.editor, { title: 'Устаревшая правка' }, { 'if-match': `"${organization.revision}"` });
  assert.equal(stale.status, 409);

  const publishRead = await call('GET', '/admin/organization-pages', tokens.editor);
  const publishRevision = publishRead.body.pages.find(({ slug }) => slug === 'svedeniya-ob-obrazovatelnoy-organizatsii').revision;
  const published = await call('POST', '/admin/organization-pages/svedeniya-ob-obrazovatelnoy-organizatsii/publish', tokens.editor, {}, { 'if-match': `"${publishRevision}"` });
  assert.equal(published.status, 200, published.text);
  const publicPage = await app.documents('api::page.page').findOne({ documentId: organizationDocumentId, status: 'published', populate: { seo: true, organization_sections: { populate: ['documents'] } } });
  assert.equal(publicPage.title, 'Новые сведения');
  assert.equal(publicPage.legacy_id, 'svedeniya-ob-obrazovatelnoy-organizatsii');
  assert.equal(publicPage.center_phone, null);
  assert.equal(publicPage.seo.og_title, 'Открытый заголовок');
  assert.equal(publicPage.seo.og_description, 'Открытое описание');
  assert.equal(publicPage.seo.noindex, true);
  assert.equal(publicPage.organization_sections[0].title, 'Образование и обучение');
  assert.equal(publicPage.organization_sections[2].anchor, 'new-section-1');
  assert.deepEqual(publicPage.organization_sections[0].documents.map(({ id }) => id), [activeUnsignedId, activeGeneralId]);

  await app.documents('api::page.page').update({ documentId: organizationDocumentId, status: 'draft', data: { legacy_id: 'draft-only-legacy-id' } });
  const protectedRead = await call('GET', '/admin/organization-pages', tokens.editor);
  const protectedRevision = protectedRead.body.pages.find(({ slug }) => slug === 'svedeniya-ob-obrazovatelnoy-organizatsii').revision;
  const refusedPublish = await call('POST', '/admin/organization-pages/svedeniya-ob-obrazovatelnoy-organizatsii/publish', tokens.editor, {}, { 'if-match': `"${protectedRevision}"` });
  assert.equal(refusedPublish.status, 409, 'an unrelated protected draft change must not leak on publish');
  assert.equal((await app.documents('api::page.page').findOne({ documentId: organizationDocumentId, status: 'published' })).legacy_id, 'svedeniya-ob-obrazovatelnoy-organizatsii');
});

test('deleted generated section keys stay reserved in the editor response', async () => {
  const read = await call('GET', '/admin/organization-pages', tokens.editor);
  const page = read.body.pages.find(({ slug }) => slug === 'svedeniya-ob-obrazovatelnoy-organizatsii');
  const sections = page.sections.map(withoutDocumentLabels).filter(({ anchor }) => anchor !== 'new-section-1');
  const saved = await call('PUT', '/admin/organization-pages/svedeniya-ob-obrazovatelnoy-organizatsii/draft', tokens.editor,
    { sections }, { 'if-match': `"${page.revision}"` });
  assert.equal(saved.status, 200, saved.text);
  assert.ok(saved.body.page.reservedAnchors.includes('new-section-1'));
});

test('only the three approved stored roles can use the dedicated page endpoints', async () => {
  for (const role of [roles.editor, roles.contentAdmin, roles.superAdmin]) {
    await app.db.query('admin::user').update({ where: { id: editorUserId }, data: { roles: [role.id] } });
    assert.equal((await call('GET', '/admin/organization-pages', tokens.editor)).status, 200, role.code);
  }
  await app.db.query('admin::user').update({ where: { id: editorUserId }, data: { roles: [roles.outside.id] } });
  assert.equal((await call('GET', '/admin/organization-pages', tokens.editor)).status, 403);
  assert.ok((await call('PUT', '/admin/organization-pages/knigi-i-uchebnye-materialy/draft', tokens.editor, { title: 'Не та страница' })).status >= 400);
  assert.equal((await call('GET', '/admin/organization-pages', undefined)).status, 401);
  await app.db.query('admin::user').update({ where: { id: editorUserId }, data: { roles: [roles.editor.id] } });
});

test('page sections can use only active named PDFs and never the stamped payment offer', async () => {
  const read = await call('GET', '/admin/organization-pages', tokens.editor);
  const page = read.body.pages.find(({ slug }) => slug === 'svedeniya-ob-obrazovatelnoy-organizatsii');
  const sections = page.sections.map(withoutDocumentLabels);
  for (const id of [signedOfferId, inactiveGeneralId]) {
    const changed = sections.map((section, index) => index === 0 ? { ...section, documentIds: [id] } : section);
    const refused = await call('PUT', '/admin/organization-pages/svedeniya-ob-obrazovatelnoy-organizatsii/draft', tokens.editor,
      { sections: changed }, { 'if-match': `"${page.revision}"` });
    assert.equal(refused.status, 400);
  }
});

test('ordinary signed-offer URLs and the hidden privacy relation are rejected on every page write path', async () => {
  const read = await call('GET', '/admin/organization-pages', tokens.editor);
  const organization = read.body.pages.find(({ slug }) => slug === 'svedeniya-ob-obrazovatelnoy-organizatsii');
  const sections = organization.sections.map(withoutDocumentLabels);
  const linkedBody = sections.map((section, index) => index === 0
    ? { ...section, bodyText: `Ссылка на оферту [подписанная](${signedUrl})` }
    : section);
  const refused = await call('PUT', '/admin/organization-pages/svedeniya-ob-obrazovatelnoy-organizatsii/draft', tokens.editor,
    { sections: linkedBody }, { 'if-match': `"${organization.revision}"` });
  assert.equal(refused.status, 400, 'a normal Markdown link cannot expose the stamped offer');

  const aliasLinkedBody = sections.map((section, index) => index === 0
    ? { ...section, details: [{ label: 'Документ', valueText: `[Старая ссылка](https://www.ikpk.su${signedAlias})`, phoneSource: '' }] }
    : section);
  const refusedAlias = await call('PUT', '/admin/organization-pages/svedeniya-ob-obrazovatelnoy-organizatsii/draft', tokens.editor,
    { sections: aliasLinkedBody }, { 'if-match': `"${organization.revision}"` });
  assert.equal(refusedAlias.status, 400, 'legacy aliases of the stamped offer are also forbidden');

  await assert.rejects(() => app.documents('api::page.page').update({ documentId: organizationDocumentId, status: 'draft', data: {
    body: `<p><a href="${signedUrl}">Оферта с печатью</a></p>`,
  } }), /подписанн|оферт/i, 'native page editing must enforce the same link restriction');

  await assert.rejects(() => app.documents('api::page.page').update({ documentId: organizationDocumentId, status: 'draft', data: {
    body: `<p><a href=${signedUrl}>Оферта с печатью</a></p>`,
  } }), /подписанн|оферт/i, 'HTML with an unquoted canonical URL must obey the same restriction');

  const nativeDraft = await app.documents('api::page.page').findOne({
    documentId: organizationDocumentId, status: 'draft', populate: { organization_sections: { populate: ['documents'] } },
  });
  const firstSection = nativeDraft.organization_sections[0];
  const nativeSections = nativeDraft.organization_sections.map((section) => section.id === firstSection.id
    ? { id: section.id, title: section.title, anchor: section.anchor, kind: section.kind, visible: section.visible, documents: { connect: [signedOfferId] } }
    : { id: section.id, title: section.title, anchor: section.anchor, kind: section.kind, visible: section.visible });
  await assert.rejects(() => app.documents('api::page.page').update({
    documentId: organizationDocumentId, status: 'draft', data: { organization_sections: nativeSections },
  }), /оферт/i, 'native section relations cannot place the signed offer');
  nativeSections[0].documents.connect = [inactiveGeneralId];
  await assert.rejects(() => app.documents('api::page.page').update({
    documentId: organizationDocumentId, status: 'draft', data: { organization_sections: nativeSections },
  }), /действующ/i, 'native section relations require an active PDF');

  const privacy = read.body.pages.find(({ slug }) => slug === 'politika-konfidencialnosti');
  const hiddenSigned = await call('PUT', '/admin/organization-pages/politika-konfidencialnosti/draft', tokens.editor,
    { privacyPreviousEditionId: signedOfferId, showPrivacyPreviousEdition: false }, { 'if-match': `"${privacy.revision}"` });
  assert.equal(hiddenSigned.status, 400, 'hiding a relation does not make a signed document a valid privacy archive');
  const signedPrivacyText = await call('PUT', '/admin/organization-pages/politika-konfidencialnosti/draft', tokens.editor,
    { bodyText: `Ссылка на оферту [с печатью](${signedUrl})` }, { 'if-match': `"${privacy.revision}"` });
  assert.equal(signedPrivacyText.status, 400, 'the privacy text cannot include an ordinary link to the signed offer');

  await assert.rejects(() => app.documents('api::page.page').update({ documentId: privacyDocumentId, status: 'draft', data: {
    privacy_previous_edition: signedOfferId, show_privacy_previous_edition: false,
  } }), /подписанн|PDF предыдущей/i, 'native page editing must reject the signed relation even while hidden');
  const privacyDraft = await app.db.query('api::page.page').findOne({ where: { documentId: privacyDocumentId, publishedAt: { $null: true } } });
  await app.db.query('api::page.page').update({ where: { id: privacyDraft.id }, data: {
    privacy_previous_edition: signedOfferId, show_privacy_previous_edition: false,
  } });
  await assert.rejects(() => app.documents('api::page.page').publish({ documentId: privacyDocumentId }), /подписанн/i,
    'native publish rejects an already stored signed relation even when hidden');
  await app.db.query('api::page.page').update({ where: { id: privacyDraft.id }, data: {
    privacy_previous_edition: null, show_privacy_previous_edition: false,
  } });
});

test('unchanged legacy markup survives a full editor save that reorders and hides another section', async () => {
  const legacyMarkup = [
    '<h3>Управление</h3><ul><li>Первый порядок</li><li>Второй порядок</li></ul>',
    '<h3>Документы</h3><ul><li>Лицензия</li><li>Устав</li></ul>',
    '<h3>Контроль</h3><ul><li>Самообследование</li><li>Предписания</li></ul>',
    '<h3>Образование</h3><ul><li>Программа А</li><li>Программа Б</li></ul>',
  ].join('');
  const legacyValue = '<p>Адрес учреждения<br>Вторая строка</p><p><strong>Телефон:</strong> +7 812 000-00-00</p>';
  const secondLegacyValue = '<ul><li>Устав</li><li>Лицензия</li></ul>';
  const current = await app.documents('api::page.page').findOne({ documentId: organizationDocumentId, status: 'draft', populate: { organization_sections: { populate: ['details', 'programs'] } } });
  const previous = new Map(current.organization_sections.map((section) => [section.anchor, section]));
  const about = previous.get('about');
  const education = previous.get('education');
  assert.ok(about.details[1]?.id, 'fixture starts with a second existing detail row');
  await app.documents('api::page.page').update({ documentId: organizationDocumentId, status: 'draft', data: {
    body: '<p>Введение<br>с сохранённым переносом</p>',
    organization_sections: [
      { id: about.id, anchor: 'about', title: 'Основные сведения', kind: 'basic', visible: true, body: legacyMarkup, details: [
        { id: about.details[0].id, label: 'Адрес', value: legacyValue },
        { id: about.details[1]?.id, label: 'Документы', value: secondLegacyValue },
      ] },
      { id: education.id, anchor: 'education', title: 'Образование', kind: 'education', visible: true, body: '', programs: education.programs.map((program) => ({ id: program.id, name: program.name, duration: program.duration, format: program.format })) },
    ],
  } });
  const read = await call('GET', '/admin/organization-pages', tokens.editor);
  const organization = read.body.pages.find(({ slug }) => slug === 'svedeniya-ob-obrazovatelnoy-organizatsii');
  const sections = organization.sections.map(withoutDocumentLabels);
  const aboutSection = sections.find(({ anchor }) => anchor === 'about');
  const saved = await call('PUT', '/admin/organization-pages/svedeniya-ob-obrazovatelnoy-organizatsii/draft', tokens.editor,
    { bodyText: organization.bodyText, sections: [{ ...aboutSection, visible: false, details: [...aboutSection.details].reverse() }, ...sections.filter(({ anchor }) => anchor !== 'about')] }, { 'if-match': `"${organization.revision}"` });
  assert.equal(saved.status, 200, saved.text);
  const draft = await app.documents('api::page.page').findOne({ documentId: organizationDocumentId, status: 'draft', populate: { organization_sections: { populate: ['details', 'programs'] } } });
  assert.equal(draft.body, '<p>Введение<br>с сохранённым переносом</p>');
  assert.equal(draft.organization_sections.find(({ anchor }) => anchor === 'about').body, legacyMarkup);
  const details = draft.organization_sections.find(({ anchor }) => anchor === 'about').details;
  assert.equal(details.find(({ label }) => label === 'Адрес').value, legacyValue);
  assert.equal(details.find(({ label }) => label === 'Документы').value, secondLegacyValue);
});

test('privacy draft stays separate and publish requires the chat, recipient, and analytics facts', async () => {
  const read = await call('GET', '/admin/organization-pages', tokens.editor);
  const page = read.body.pages.find(({ slug }) => slug === 'politika-konfidencialnosti');
  const misleadingText = [
    '# Политика обработки персональных данных',
    '1.1.4. Данные в чате. Чат на платформе «Битрикс24» загружается при открытии страницы.',
    '1.2. Ссылки на сторонние сайты.',
    '1.4. Пример идентификатора 57020224 относится к обращению, не к виджету отзывов. Собственный счётчик сайта — 39506315.',
    ...Array.from({ length: 100 }, () => 'Правовые условия обработки персональных данных и порядок обращения пользователя к администрации сайта.'),
  ].join('\n');
  const misleadingSave = await call('PUT', '/admin/organization-pages/politika-konfidencialnosti/draft', tokens.editor,
    { title: page.title, bodyText: misleadingText, seo: page.seo, privacyPreviousEditionId: null, showPrivacyPreviousEdition: false }, { 'if-match': `"${page.revision}"` });
  assert.equal(misleadingSave.status, 200, misleadingSave.text);
  const misleadingPublish = await call('POST', '/admin/organization-pages/politika-konfidencialnosti/publish', tokens.editor, {}, { 'if-match': `"${misleadingSave.body.page.revision}"` });
  assert.equal(misleadingPublish.status, 400, 'a bare numeric mention cannot satisfy the foreign widget analytics disclosure');
  await assert.rejects(() => app.documents('api::page.page').publish({ documentId: privacyDocumentId }),
    /подробности|чат|политик|счётчик/i, 'native publishing must also enforce the public privacy disclosures');


  const afterMisleading = await call('GET', '/admin/organization-pages', tokens.editor);
  const currentPage = afterMisleading.body.pages.find(({ slug }) => slug === 'politika-konfidencialnosti');

  const bodyText = validPrivacyText;
  const saved = await call('PUT', '/admin/organization-pages/politika-konfidencialnosti/draft', tokens.editor,
    { title: currentPage.title, bodyText, seo: currentPage.seo, privacyPreviousEditionId: null, showPrivacyPreviousEdition: false }, { 'if-match': `"${currentPage.revision}"` });
  assert.equal(saved.status, 200, saved.text);
  assert.equal(saved.body.page.publishedBodyText, page.publishedBodyText);
  const published = await call('POST', '/admin/organization-pages/politika-konfidencialnosti/publish', tokens.editor, {}, { 'if-match': `"${saved.body.page.revision}"` });
  assert.equal(published.status, 200, published.text);
  const publicPage = await app.documents('api::page.page').findOne({ documentId: privacyDocumentId, status: 'published' });
  assert.equal(publicPage.show_privacy_previous_edition, false);
  assert.match(publicPage.body, /57020224/);
  assert.match(publicPage.body, /39506315/);
});
