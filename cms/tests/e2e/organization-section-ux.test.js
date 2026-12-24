import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { validPrivacyText } from '../fixtures/organization-privacy.mjs';

const cmsRoot = path.join(import.meta.dirname, '../..');
const require = createRequire(import.meta.url);
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ikpk-org-section-ux-')));
const organizationSlug = 'svedeniya-ob-obrazovatelnoy-organizatsii';
const organizationLabel = 'Сведения об образовательной организации';
let app, browser, base;
const loginStorage = new Map();
const email = 'org-section-super-admin@example.invalid';
const documentsEmail = 'site-documents-super-admin@example.invalid';
const editorEmail = 'site-documents-editor@example.invalid';
const outsiderEmail = 'site-documents-outsider@example.invalid';
const password = 'Organization-section-super-admin-password-2026';

before(async () => {
  if (!process.env.E2E_REUSE_ADMIN_BUILD) execFileSync(path.join(cmsRoot, 'node_modules/.bin/strapi'), ['build'], {
    cwd: cmsRoot, stdio: 'inherit', env: { ...process.env, NODE_ENV: 'production', STRAPI_TELEMETRY_DISABLED: 'true' },
  });
  Object.assign(process.env, {
    NODE_ENV: 'development', HOST: '127.0.0.1', PORT: '0', STRAPI_TELEMETRY_DISABLED: 'true',
    APP_KEYS: 'org-section-one,org-section-two', ADMIN_JWT_SECRET: 'org-section-admin',
    JWT_SECRET: 'org-section-jwt', API_TOKEN_SALT: 'org-section-api', TRANSFER_TOKEN_SALT: 'org-section-transfer',
    ENCRYPTION_KEY: 'org-section-encryption', DATABASE_CLIENT: 'sqlite', DATABASE_FILENAME: path.join(work, 'db.sqlite'),
    IKPK_PRIVATE_DOCUMENTS_ROOT: path.join(work, 'private-documents'),
  });
  for (const key of ['CONTENT_ADMIN_EMAIL', 'CONTENT_ADMIN_PASSWORD', 'CMS_TOKEN', 'IKPK_ENABLE_CAPTURE_TOKEN_BOOTSTRAP']) delete process.env[key];
  fs.mkdirSync(path.join(work, 'public/uploads'), { recursive: true });
  fs.mkdirSync(path.join(work, 'private-documents'), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.join(work, 'private-documents'), 0o700);
  app = require('@strapi/strapi').createStrapi({ appDir: cmsRoot, distDir: path.join(cmsRoot, 'dist') });
  app.dirs.static.public = path.join(work, 'public');
  await app.load();
  app.config.set('admin.autoOpen', false);
  await app.listen();
  base = `http://127.0.0.1:${app.server.httpServer.address().port}`;

  const role = await app.service('admin::role').findOne({ code: 'strapi-super-admin' });
  for (const accountEmail of [email, documentsEmail]) {
    await app.service('admin::user').create({ email: accountEmail, password, firstname: 'Org', lastname: 'Editor', isActive: true, preferedLanguage: 'ru', roles: [role.id] });
  }
  const editorRole = await app.service('admin::role').findOne({ code: 'strapi-editor' });
  const outsiderRole = await app.service('admin::role').create({ name: 'Outside documents', code: 'outside-documents' });
  for (const [accountEmail, assignedRole] of [[editorEmail, editorRole], [outsiderEmail, outsiderRole]]) {
    await app.service('admin::user').create({ email: accountEmail, password, firstname: 'Org', lastname: 'Role', isActive: true, preferedLanguage: 'ru', roles: [assignedRole.id] });
  }

  const pages = app.documents('api::page.page');
  await pages.create({ status: 'published', data: {
    title: 'Сведения об организации', slug: organizationSlug, legacy_id: organizationSlug,
    body: 'Вводный текст', seo: { seo_title: 'Сведения SEO', seo_description: 'Описание сведений' },
    organization_sections: [
      { anchor: 'about', title: 'Основные сведения', kind: 'basic', visible: true, body: '', details: [{ label: 'Адрес', value: 'Санкт-Петербург' }] },
      { anchor: 'education', title: 'Образование', kind: 'education', visible: true, body: '', programs: [
        { name: 'Психология', duration: '1 год', format: 'Очно' },
        { name: 'Психология', duration: '2 года', format: 'Заочно' },
      ] },
    ],
  } });
  await pages.create({ status: 'published', data: {
    title: 'Политика конфиденциальности', slug: 'politika-konfidencialnosti', legacy_id: 'politika-konfidencialnosti',
    body: validPrivacyText, seo: { seo_title: 'Политика SEO', seo_description: 'Описание политики' },
  } });

  const { chromium } = createRequire(path.join(cmsRoot, '../web/package.json'))('playwright');
  browser = await chromium.launch();
}, { timeout: 360_000 });

after(async () => {
  await browser?.close();
  await app?.destroy();
  fs.rmSync(work, { recursive: true, force: true });
});

async function login(accountEmail = email) {
  const page = await browser.newPage({ locale: 'ru-RU', colorScheme: 'dark', storageState: loginStorage.get(accountEmail) });
  page.setDefaultTimeout(10_000);
  if (!loginStorage.has(accountEmail)) {
    try {
      await page.goto(`${base}/admin/auth/login`);
      await page.locator('input[name="email"]').fill(accountEmail);
      await page.locator('input[name="password"]').fill(password);
      await page.getByRole('button', { name: /войти|login/i }).click();
      await page.waitForURL(/\/admin(?!\/auth)/);
      loginStorage.set(accountEmail, await page.context().storageState());
    } catch (error) {
      await page.close();
      throw error;
    }
  }
  return page;
}

async function openOrganization(page) {
  await page.goto(`${base}/admin/content-manager/collection-types/site-organization-pages`);
  await page.getByRole('heading', { name: 'Сведения и политика' }).waitFor();
  await choosePage(page, organizationSlug, organizationLabel);
  await page.getByText('Основные сведения', { exact: true }).first().waitFor();
}

async function choosePage(page, slug, label) {
  const selector = page.getByRole('combobox', { name: 'Страница' });
  if (await selector.evaluate((element) => element.tagName === 'SELECT')) {
    await selector.selectOption(slug);
    return;
  }
  await selector.click();
  await page.getByRole('option', { name: label, exact: true }).click();
}

async function inputByValue(page, value) {
  const inputs = page.locator('input');
  const index = await inputs.evaluateAll((nodes, expected) => nodes.findIndex((node) => node.value === expected), value);
  assert.notEqual(index, -1, `expected a text input with value ${value}`);
  return inputs.nth(index);
}

async function inputCountByValue(page, value) {
  return page.locator('input').evaluateAll((nodes, expected) => nodes.filter((node) => node.value === expected).length, value);
}

test('editor displays Russian collection navigation and institute fields', { timeout: 360_000 }, async () => {
  const page = await login();
  try {
    await page.goto(`${base}/admin/content-manager/collection-types/api::institute.institute`);
    await page.getByRole('heading', { name: 'Институты', exact: true }).waitFor();
    const skipOnboarding = page.getByRole('button', { name: 'Пропустить', exact: true });
    if (await skipOnboarding.isVisible().catch(() => false)) await skipOnboarding.click();
    const navigation = page.getByRole('navigation', { name: 'Контент' });
    for (const name of ['Все страницы', 'Другие страницы', 'Документы', 'Преподаватели', 'Институты', 'Новости', 'Акции', 'Видеоплейлисты', 'Пользователи сайта']) {
      await navigation.getByRole('link', { name, exact: true }).waitFor();
    }
    await navigation.getByRole('link', { name: 'Документы', exact: true }).click();
    await page.waitForURL(/\/admin\/content-manager\/collection-types\/site-documents$/);
    await page.getByRole('heading', { name: 'Документы организации', exact: true }).waitFor();
    await navigation.getByPlaceholder('Поиск', { exact: true }).waitFor();
    await page.goto(`${base}/admin/content-manager/collection-types/api::institute.institute/create`);
    for (const name of ['Название института', 'Краткое название института', 'Адрес института']) {
      await page.getByRole('textbox', { name, exact: true }).waitFor();
    }
    await page.getByText('Короткий адрес страницы после ikpk.su/. Меняйте его только если нужно изменить ссылку.', { exact: true }).waitFor();
    await page.getByText('Служебное поле для связи с записью старого сайта. Существующее значение лучше сохранить.', { exact: true }).waitFor();
  } finally { await page.close(); }
});

test('the Editor opens documents from the sidebar and other managed pages remain accessible', { timeout: 360_000 }, async () => {
  const page = await login(editorEmail);
  try {
    await page.goto(`${base}/admin/content-manager/collection-types/site-pages`);
    await page.getByRole('button', { name: 'Сведения и политика', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Документы организации', exact: true }).count(), 0);
    const navigation = page.getByRole('navigation', { name: 'Контент' });
    await navigation.getByRole('link', { name: 'Документы', exact: true }).click();
    await page.getByRole('heading', { name: 'Документы организации', exact: true }).waitFor();
  } finally { await page.close(); }
});

test('overview adds a new section and edits one section at a time while keeping the page draft', { timeout: 360_000 }, async () => {
  const page = await login();
  try {
    await openOrganization(page);
    const editingHeading = page.getByRole('heading', { name: 'Редактирование страницы', exact: true });
    const savedStatus = page.getByRole('status').filter({ hasText: /^Нет несохранённых правок$/ });
    assert.deepEqual({
      'Редактирование страницы': await editingHeading.isVisible(),
      'Нет несохранённых правок': await savedStatus.isVisible(),
    }, { 'Редактирование страницы': true, 'Нет несохранённых правок': true });
    assert.equal(await page.getByRole('textbox', { name: 'Заголовок страницы', exact: true }).isVisible(), false);
    await page.getByText('Основные сведения', { exact: true }).first().waitFor();
    await page.getByText('Образование', { exact: true }).first().waitFor();

    await page.getByRole('button', { name: 'Добавить раздел', exact: true }).click();
    await page.getByRole('button', { name: 'К разделам', exact: true }).waitFor();
    const newTitle = await inputByValue(page, 'Новый раздел');
    await newTitle.waitFor();
    assert.equal(await newTitle.inputValue(), 'Новый раздел');
    assert.equal(await inputCountByValue(page, 'Новый раздел'), 1,
      'the new section editor contains only the section being edited');
    await newTitle.fill('Черновой новый раздел');
    assert.equal(await inputCountByValue(page, 'Черновой новый раздел'), 1,
      'the new section editor contains only the section being edited');
    await page.getByRole('button', { name: 'К разделам', exact: true }).click();
    await page.getByText('Черновой новый раздел', { exact: true }).first().waitFor();

    await page.getByRole('button', { name: 'Редактировать', exact: true }).nth(0).click();
    await page.getByRole('button', { name: 'К разделам', exact: true }).waitFor();
    const title = await inputByValue(page, 'Основные сведения');
    await title.waitFor();
    assert.equal(await title.inputValue(), 'Основные сведения');
    assert.equal(await inputCountByValue(page, 'Основные сведения'), 1,
      'editing a section must not render other sections in this form');
    assert.equal(await inputCountByValue(page, 'Образование'), 0,
      'editing one section must not render another section title field');
    await title.fill('Основные сведения — правка');
    await page.getByRole('button', { name: 'К разделам', exact: true }).click();
    await page.getByText('Основные сведения — правка', { exact: true }).first().waitFor();
    await page.getByText('Образование', { exact: true }).first().waitFor();

    await page.getByRole('button', { name: 'Редактировать', exact: true }).nth(1).click();
    await page.getByRole('button', { name: 'К разделам', exact: true }).waitFor();
    assert.equal(await (await inputByValue(page, 'Образование')).inputValue(), 'Образование');
    assert.equal(await inputCountByValue(page, 'Основные сведения — правка'), 0,
      'the second section editor must not include the first section title field');
    await page.getByRole('button', { name: 'К разделам', exact: true }).click();
    await page.getByText('Основные сведения — правка', { exact: true }).first().waitFor();
    await page.getByText('Черновой новый раздел', { exact: true }).first().waitFor();
  } finally { await page.close(); }
});

test('switching to policy confirms discarding edits, cancel keeps draft and publish is disabled', { timeout: 360_000 }, async () => {
  const page = await login();
  try {
    await openOrganization(page);
    await page.getByRole('button', { name: 'Редактировать', exact: true }).first().click({ timeout: 10_000 });
    const title = await inputByValue(page, 'Основные сведения');
    await title.waitFor();
    await title.fill('Несохранённое название');

    const publish = page.getByRole('button', { name: /опубликовать/i });
    assert.equal(await publish.isDisabled(), true, 'publishing must stay disabled while the draft is dirty');

    let confirmation = '';
    page.once('dialog', async (dialog) => {
      confirmation = dialog.message();
      await dialog.dismiss();
    });
    await choosePage(page, 'politika-konfidencialnosti', 'Политика конфиденциальности');
    assert.match(confirmation, /несохран|изменени|правк/i, 'switching pages asks before discarding unsaved edits');
    const selector = page.getByRole('combobox', { name: 'Страница' });
    const selected = await selector.evaluate((element) => element.tagName === 'SELECT' ? element.value : element.textContent);
    assert.ok([organizationSlug, organizationLabel].includes(selected?.trim()), 'cancel leaves the organization page selected');
    assert.equal(await title.inputValue(), 'Несохранённое название', 'cancel leaves the section edit intact');
  } finally { await page.close(); }
});

test('program fields open individually and a filtered PDF can be attached', { timeout: 360_000 }, async () => {
  const page = await login();
  try {
    await page.route('**/admin/organization-pages', async (route) => {
      const response = await route.fetch();
      const data = await response.json();
      data.documents = [
        { id: 11, name: 'Лицензия', purpose: 'general', activeVersionId: 21 },
        { id: 12, name: 'Лицензия', purpose: 'general', activeVersionId: 22 },
        { id: 13, name: 'Устав', purpose: 'general', activeVersionId: 23 },
      ];
      await route.fulfill({ response, json: data });
    });
    await openOrganization(page);
    await page.getByRole('button', { name: 'Редактировать', exact: true }).nth(1).click();
    const duration = page.getByRole('textbox', { name: 'Срок или объём обучения' });
    assert.equal(await duration.count(), 0);
    await page.getByRole('button', { name: /Редактировать программу: Психология.*2 года/ }).click();
    assert.equal(await duration.inputValue(), '2 года');
    await page.getByRole('button', { name: /Редактировать программу: Психология.*1 год/ }).click();
    assert.equal(await duration.count(), 1);
    assert.equal(await duration.inputValue(), '1 год');

    await page.getByRole('textbox', { name: 'Фильтр документов' }).fill('лицензия');
    const picker = page.getByRole('combobox', { name: 'Привязать PDF из документов' });
    await picker.click();
    assert.equal(await page.getByRole('option', { name: /Лицензия.*документ №/ }).count(), 2);
    assert.equal(await page.getByRole('option', { name: /Устав/ }).count(), 0);
    const selected = page.getByRole('option', { name: /Лицензия.*документ №12/ });
    await selected.click();
    await page.getByText('Лицензия · документ №12', { exact: true }).waitFor();
    await picker.click();
    assert.equal(await selected.count(), 0);
  } finally { await page.close(); }
});

test('reloading after a conflict prevents further edits until the draft arrives', { timeout: 360_000 }, async () => {
  const page = await login();
  let releaseReload = () => {};
  try {
    await openOrganization(page);
    await page.getByRole('button', { name: 'Настройки страницы', exact: true }).click();
    const title = await inputByValue(page, 'Сведения об организации');
    await title.fill('Несохранённые сведения');
    await page.route(`**/admin/organization-pages/${organizationSlug}/draft`, (route) => route.fulfill({
      status: 409,
      json: { error: { message: 'Страница уже изменилась. Загрузите актуальные значения.' } },
    }), { times: 1 });
    await page.getByRole('button', { name: /сохранить черновик/i }).click();
    const reload = page.getByRole('button', { name: 'Загрузить актуальные значения' });
    await reload.waitFor();
    const paused = new Promise((resolve) => { releaseReload = resolve; });
    await page.route('**/admin/organization-pages', async (route) => {
      await paused;
      await route.continue();
    }, { times: 1 });
    page.once('dialog', (dialog) => dialog.accept());
    const requested = page.waitForRequest((request) => request.url().endsWith('/admin/organization-pages'));
    await reload.click();
    await requested;
    assert.equal(await title.isDisabled(), true);
    assert.equal(await page.getByRole('combobox', { name: 'Страница' }).isDisabled(), true);
    assert.equal(await page.getByRole('button', { name: /сохранить черновик/i }).isDisabled(), true);
    releaseReload();
    const restoredTitle = page.locator('#page-title:enabled');
    await restoredTitle.waitFor();
    assert.equal(await restoredTitle.inputValue(), 'Сведения об организации');
  } finally {
    releaseReload();
    await page.close();
  }
});

test('saving and publishing still use the organization page draft endpoints', { timeout: 360_000 }, async () => {
  const page = await login();
  try {
    await openOrganization(page);
    await page.getByRole('button', { name: 'Настройки страницы', exact: true }).click();
    const title = await inputByValue(page, 'Сведения об организации');
    await title.fill('Сведения: проверка API');

    const saveRequest = page.waitForRequest((request) => request.url().endsWith(`/admin/organization-pages/${organizationSlug}/draft`) && request.method() === 'PUT');
    const saveResponse = page.waitForResponse((response) => response.url().endsWith(`/admin/organization-pages/${organizationSlug}/draft`) && response.request().method() === 'PUT');
    await page.getByRole('button', { name: /сохранить черновик/i }).click();
    const [request, response] = await Promise.all([saveRequest, saveResponse]);
    const savedBody = await response.json();
    assert.equal(response.status(), 200, JSON.stringify(savedBody));
    const payload = request.postDataJSON();
    assert.equal(payload.title, 'Сведения: проверка API');
    assert.ok(Array.isArray(payload.sections));
    assert.deepEqual(Object.keys(payload.sections[0]).sort(), ['anchor', 'bodyText', 'details', 'documentIds', 'id', 'kind', 'legacyAnchor', 'programs', 'title', 'visible'].sort());
    assert.match(request.headers()['if-match'] ?? '', /^".+"$/);
    const savedRevision = savedBody.page.revision;

    page.once('dialog', (dialog) => dialog.accept());
    const publishRequest = page.waitForRequest((candidate) => candidate.url().endsWith(`/admin/organization-pages/${organizationSlug}/publish`) && candidate.method() === 'POST');
    const publishResponse = page.waitForResponse((candidate) => candidate.url().endsWith(`/admin/organization-pages/${organizationSlug}/publish`) && candidate.request().method() === 'POST');
    await page.getByRole('button', { name: 'Опубликовать запись CMS', exact: true }).click();
    const [publishedRequest, publishedResponse] = await Promise.all([publishRequest, publishResponse]);
    const publishedBody = await publishedResponse.json();
    assert.equal(publishedResponse.status(), 200, JSON.stringify(publishedBody));
    assert.deepEqual(publishedRequest.postDataJSON(), {});
    assert.equal(publishedRequest.headers()['if-match'], `"${savedRevision}"`);
  } finally { await page.close(); }
});

test('document purpose uses Strapi selection only when needed and upload remains retryable', { timeout: 360_000 }, async () => {
  const page = await login(documentsEmail);
  try {
    let releaseInitialList;
    let markInitialRequest;
    let initialListReleased = false;
    const initialListGate = new Promise(resolve => { releaseInitialList = resolve; });
    const initialListRequestStarted = new Promise(resolve => { markInitialRequest = resolve; });
    await page.route('**/admin/site-documents', async route => {
      if (route.request().method() === 'GET' && !initialListReleased) {
        markInitialRequest();
        await initialListGate;
        return route.fulfill({ status: 503, contentType: 'application/json',
          body: JSON.stringify({ error: { message: 'Ошибка тестовой загрузки списка.' } }) });
      }
      return route.continue();
    });
    await page.goto(`${base}/admin/content-manager/collection-types/site-documents`);
    const heading = page.getByRole('heading', { name: 'Документы организации' });
    await heading.waitFor();
    await initialListRequestStarted;
    const nameField = page.getByRole('textbox', { name: 'Название документа', exact: true });
    const createButton = page.getByRole('button', { name: 'Создать карточку', exact: true });
    await page.getByText('Загружаем список документов…', { exact: true }).waitFor();
    assert.equal(await nameField.isDisabled(), true, 'document creation stays disabled while choices load');
    assert.equal(await createButton.isDisabled(), true);
    assert.equal(await page.getByRole('combobox', { name: 'Назначение', exact: true }).count(), 0);

    initialListReleased = true;
    releaseInitialList();
    await page.getByRole('alert').filter({ hasText: 'Ошибка тестовой загрузки списка.' }).waitFor();
    assert.equal(await nameField.isDisabled(), true, 'a failed initial list request still blocks creation');
    assert.equal(await createButton.isDisabled(), true);
    await page.getByRole('button', { name: 'Повторить загрузку списка', exact: true }).click();

    const purpose = page.getByRole('combobox', { name: 'Назначение', exact: true });
    await purpose.waitFor();
    assert.equal(await nameField.isDisabled(), false, 'controls enable after the first successful list response');
    assert.notEqual(await purpose.evaluate(element => element.tagName), 'SELECT',
      'multiple purpose choices use the Strapi design-system control');
    await purpose.click();
    await page.getByRole('option', { name: 'Подписанная оферта для оплаты', exact: true }).waitFor();
    await page.getByRole('option', { name: 'Неподписанная оферта организации', exact: true }).waitFor();
    await page.getByRole('option', { name: 'Подписанная оферта для оплаты', exact: true }).click();

    await app.db.query('api::site-document.site-document').create({ data: {
      name: 'Оферта, добавленная другим редактором', purpose: 'payment_offer_signed',
    } });
    const staleName = 'Черновик с устаревшим назначением';
    await nameField.fill(staleName);
    page.once('dialog', dialog => dialog.accept());
    await createButton.click();
    await page.getByText('Выбрано «Другой документ»', { exact: false }).waitFor();
    await page.getByText('Другой документ', { exact: true }).waitFor();
    assert.equal(await app.db.query('api::site-document.site-document').findOne({ where: { name: staleName } }), null,
      'a newly unavailable special purpose must not silently create a general document');

    await purpose.click();
    await page.getByRole('option', { name: 'Другой документ', exact: true }).click();

    const documentName = 'Тестовый документ';
    await nameField.fill(documentName);
    await page.getByRole('button', { name: 'Создать карточку' }).click();
    await page.getByRole('heading', { name: documentName, exact: true }).waitFor();

    const document = await app.db.query('api::site-document.site-document').findOne({ where: { name: documentName } });
    await app.db.query('api::site-document.site-document').create({ data: {
      name: 'Тестовая оферта организации', purpose: 'organization_offer_unsigned',
    } });
    const hiddenFileStem = 'd8f39bfc8a8b4ef8ad832d07102b3491';
    const versions = [];
    for (const versionNumber of [1, 2, 3]) {
      versions.push(await app.db.query('api::site-document-version.site-document-version').create({ data: {
        document: document.id,
        version_number: versionNumber,
        sha256: String(versionNumber).repeat(64),
        storage_key: `synthetic/${document.id}-${versionNumber}.pdf`,
        original_name: `${hiddenFileStem}-${versionNumber}.pdf`,
        mime_type: 'application/pdf',
        file_size: 524288 + versionNumber,
      } }));
    }
    await app.db.query('api::site-document.site-document').update({
      where: { id: document.id }, data: { active_version: versions[1].id },
    });
    await page.reload();
    await page.getByRole('heading', { name: documentName, exact: true }).waitFor();

    assert.equal(await page.getByRole('combobox', { name: 'Назначение', exact: true }).count(), 0,
      'the only remaining purpose is general and remains the default without a dropdown');
    assert.equal(await page.getByText('Назначение', { exact: true }).count(), 0);
    await page.getByText('Подписанная оферта для оплаты', { exact: true }).waitFor();
    await page.getByText('Неподписанная оферта организации', { exact: true }).waitFor();

    for (const [versionNumber, status] of [[1, 'Предыдущая версия'], [2, 'Опубликована'], [3, 'Ожидает публикации']]) {
      await page.getByText(new RegExp(`Версия ${versionNumber} · .* · ${status}`)).waitFor();
    }
    assert.equal(await page.getByText(new RegExp(hiddenFileStem)).count(), 0,
      'history must not expose opaque storage filenames');
    assert.equal(await page.getByText('Заменена', { exact: true }).count(), 0,
      'an older unpublished draft has no proven replacement history');

    const documentCard = page.getByRole('heading', { name: documentName, exact: true }).locator('xpath=../..');
    const chooseFile = documentCard.getByRole('button', { name: `Выбрать файл для ${documentName}`, exact: true });
    assert.equal(await documentCard.getByRole('button', { name: 'Загрузить PDF', exact: true }).count(), 0,
      'upload action appears only after choosing a file');
    assert.equal(await documentCard.getByLabel(`PDF для ${documentName}`).isVisible(), false,
      'the browser-native file control is hidden');

    const filePath = path.join(cmsRoot, 'tests/fixtures/blank.pdf');
    const selectSameFile = async () => {
      const chooser = page.waitForEvent('filechooser');
      await chooseFile.click();
      await (await chooser).setFiles(filePath);
      await documentCard.getByText('blank.pdf', { exact: true }).waitFor();
    };
    await selectSameFile();

    let uploadAttempts = 0;
    await page.route('**/admin/site-documents/*/versions', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      uploadAttempts += 1;
      if (uploadAttempts === 1) {
        return route.fulfill({ status: 500, contentType: 'application/json',
          body: JSON.stringify({ error: { message: 'Не удалось загрузить PDF.' } }) });
      }
      return route.continue();
    });

    const upload = documentCard.getByRole('button', { name: 'Загрузить PDF', exact: true });
    assert.equal(await upload.isEnabled(), true);
    await upload.click();
    await page.getByRole('alert').filter({ hasText: 'Не удалось загрузить PDF.' }).waitFor();
    await documentCard.getByText('blank.pdf', { exact: true }).waitFor();
    assert.equal(await upload.isEnabled(), true, 'the selected file remains ready for retry');

    await selectSameFile();
    const successfulUpload = page.waitForResponse(response => response.request().method() === 'POST'
      && response.url().includes(`/admin/site-documents/${document.id}/versions`));
    await upload.click();
    assert.equal((await successfulUpload).status(), 201);
    await documentCard.getByRole('button', { name: `Выбрать файл для ${documentName}`, exact: true }).waitFor();
    await documentCard.getByText(/Версия 4 · .* · Ожидает публикации/).waitFor();
    assert.equal(await documentCard.getByText('blank.pdf', { exact: true }).count(), 0,
      'the uploaded filename is not shown in history');
    assert.equal(await chooseFile.evaluate(element => document.activeElement === element), true,
      'successful upload returns keyboard focus to the file picker');
    assert.equal(await upload.isVisible(), false,
      'successful upload clears the selected file and action');
    assert.equal(uploadAttempts, 2, 'the same file can be selected again after the failed request');
  } finally { await page.close(); }
});

test('editor and super admin publish two PDF versions; an unrelated role is denied', { timeout: 360_000 }, async () => {
  for (const [accountEmail, name] of [[editorEmail, 'PDF редактора'], [documentsEmail, 'PDF администратора']]) {
    const page = await login(accountEmail);
    try {
      await page.goto(`${base}/admin/content-manager`);
      await page.getByRole('navigation', { name: 'Контент' })
        .getByRole('link', { name: 'Документы', exact: true }).click();
      await page.getByRole('heading', { name: 'Документы организации' }).waitFor();
      await page.locator('input[name="name"]').fill(name);
      await page.getByRole('button', { name: 'Создать карточку' }).click();
      const file = page.getByLabel(`PDF для ${name}`);
      const card = page.locator('div').filter({ has: page.getByRole('heading', { name, exact: true }) }).filter({ has: file }).last();
      for (const number of [1, 2]) {
        await file.setInputFiles({ name: `version-${number}.pdf`, mimeType: 'application/pdf', buffer: Buffer.from(`%PDF-1.4\n% version ${number}\n%%EOF\n`) });
        const uploaded = page.waitForResponse(response => /\/admin\/site-documents\/\d+\/versions$/.test(response.url()) && response.request().method() === 'POST');
        await card.getByRole('button', { name: 'Загрузить PDF' }).click();
        assert.ok((await uploaded).ok(), 'PDF upload must succeed');
        const version = card.getByText(`Версия ${number} ·`, { exact: false });
        await version.waitFor();
        const published = page.waitForResponse(response => /\/admin\/site-documents\/\d+\/versions\/\d+\/publish$/.test(response.url()) && response.request().method() === 'POST');
        await card.getByRole('button', { name: 'Опубликовать', exact: true }).click();
        assert.ok((await published).ok(), 'PDF publication must succeed');
        await card.getByText(new RegExp(`Версия ${number}.*Опубликована`)).waitFor();
      }
      assert.equal(await card.getByText(/Версия 1 ·/).count(), 1);
      assert.equal(await card.getByText(/Версия 2 ·/).count(), 1);
    } finally { await page.close(); }
  }
  const outsider = await login(outsiderEmail);
  try {
    const auth = await outsider.request.post(`${base}/admin/login`, { data: { email: outsiderEmail, password } });
    assert.equal(auth.status(), 200);
    const { data: { accessToken } } = await auth.json();
    const response = await outsider.request.get(`${base}/admin/site-documents`, { headers: { authorization: `Bearer ${accessToken}` } });
    assert.equal(response.status(), 403);
  } finally { await outsider.close(); }
});
