// Сквозная проверка «редактор в админке → кнопка «Обновить сайт» → опубликованный сайт».
//
// Каждый участок цепочки покрыт своими тестами, но стык между ними — нет: тесты CMS кончаются
// на базе, тесты сайта начинаются со снимка, написанного руками. Приёмка 07.10.2026 нашла дефект
// ровно на стыке: преподаватель семинара сохранялся в CMS и не доходил до сайта.
//
// Поэтому здесь нет заглушек ни на одном шаге: настоящий Strapi, вход ролью content-admin,
// запросы той же админки, тот же обработчик кнопки и тот же worker, что на стенде (съём →
// производные медиа → `npm run build` → переключение релиза → сверка объявления релиза).
// Отличие от стенда одно: worker стартует без systemd-run — на машине разработчика его нет.
//
// Долгий (несколько минут: сборка Strapi и две сборки сайта), поэтому вне `npm test` и вне
// проверок PR. Запуск: `npm run test:e2e` из cms/ — нужны `npm ci` в cms/ и web/.
import { seedLegacyContentAdmin } from '../legacy-content-admin.test.fixture.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import {
  acquirePublicationLock,
  openPublicationLock,
  publicationLockPath,
} from '../../src/seminar-management/site-refresh-operation.js';

const loadCommonjs = createRequire(import.meta.url);
const cmsRoot = path.join(import.meta.dirname, '..', '..');
const repoRoot = path.join(cmsRoot, '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ikpk-e2e-seminar-'));
const workspace = path.join(work, 'workspace');
const webRoot = path.join(work, 'www');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// Дерево сборки — тот же состав, что кладёт на стенд `scripts/lib/site-build-archive.sh`, но из
// рабочего каталога, а не из HEAD: так негативная проверка видит незакоммиченную мутацию.
function prepareWorkspace() {
  const listed = execFileSync(
    'git',
    ['ls-files', '-co', '--exclude-standard', '-z', '--', 'web', 'cms/src',
      'fixtures/content-snapshot/collapsible_panels.json', 'fixtures/content-snapshot/url_map.csv'],
    { cwd: repoRoot, encoding: 'utf8' },
  );
  for (const file of listed.split('\0').filter(Boolean)) {
    const from = path.join(repoRoot, file);
    if (!fs.existsSync(from)) continue; // удалён в рабочем каталоге, но ещё в индексе
    fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true });
    fs.copyFileSync(from, path.join(workspace, file));
  }
  // Только читаются: копировать 170 МБ оригиналов и node_modules незачем.
  fs.symlinkSync(path.join(repoRoot, 'media-originals'), path.join(workspace, 'media-originals'));
  fs.symlinkSync(path.join(repoRoot, 'web', 'node_modules'), path.join(workspace, 'web', 'node_modules'));
}

// Раздача опубликованного релиза — вместо nginx стенда. Формат адресов Astro: `trailingSlash: 'never'`.
function serveCurrent(port) {
  const server = http.createServer((req, res) => {
    const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const root = path.join(webRoot, 'current');
    for (const candidate of [urlPath, `${urlPath}.html`, path.join(urlPath, 'index.html')]) {
      const file = path.join(root, candidate);
      if (file.startsWith(root + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        // Без типа Chromium не исполняет модульные скрипты Astro — страница была бы не та, что на стенде.
        res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' });
        res.end(fs.readFileSync(file));
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.png': 'image/png', '.webp': 'image/webp', '.avif': 'image/avif', '.woff2': 'font/woff2', '.wasm': 'application/wasm',
};

// Только содержимое <main>: название и описание есть ещё в <title> и JSON-LD, и проверка по всей
// странице прошла бы, даже если тело их больше не показывает.
const visible = (html) => {
  const main = html.match(/<main[\s>][\s\S]*<\/main>/);
  assert.ok(main, 'на странице нет <main>');
  return main[0].replace(/<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|\s+/g, ' ');
};

describe('семинар из админки доходит до опубликованного сайта', { timeout: 40 * 60_000, concurrency: false }, () => {
  /** @type {import('@strapi/strapi').Core.Strapi} */
  let app;
  let base;
  let site;
  let siteServer;
  let token;
  let articleDocumentId;
  let previousReleaseId;
  const dbFile = path.join(work, 'data.db');

  const admin = async (method, url, body) => {
    const response = await fetch(`${base}${url}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body instanceof FormData ? {} : { 'content-type': 'application/json' }),
      },
      body: body instanceof FormData ? body : body && JSON.stringify(body),
    });
    const text = await response.text();
    assert.ok(response.ok, `${method} ${url}: ${response.status} ${text}`);
    return JSON.parse(text);
  };
  // Загрузка картинки тем же запросом, что делает медиатека админки.
  const uploadImage = async (name, background) => {
    const sharp = createRequire(path.join(repoRoot, 'web', 'package.json'))('sharp');
    const bytes = await sharp({ create: { width: 1200, height: 800, channels: 3, background } }).jpeg().toBuffer();
    const form = new FormData();
    form.append('files', new Blob([bytes], { type: 'image/jpeg' }), name);
    const [uploaded] = await admin('POST', '/upload', form);
    return uploaded;
  };
  const page = async (url) => {
    const response = await fetch(`${site}${url}`, { redirect: 'manual' });
    assert.equal(response.status, 200, `опубликованный сайт: ${url}`);
    return response.text();
  };
  const waitForPublicationLockRelease = async () => {
    const lockPath = publicationLockPath(process.env);
    const deadline = Date.now() + 60_000;
    for (;;) {
      const lockFd = openPublicationLock(lockPath);
      let available;
      try {
        available = acquirePublicationLock(lockFd, { path: lockPath });
      } finally {
        fs.closeSync(lockFd);
      }
      if (available) return;
      if (Date.now() >= deadline) throw new Error('test publication lock remained busy after refresh success');
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  };
  // Кнопка «Обновить сайт»: тот же адрес админки и тот же опрос состояния, что у страницы кнопки.
  const refreshSite = async () => {
    const started = await admin('POST', '/admin/site-refresh', {});
    assert.equal(started.status, 'running', JSON.stringify(started));
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const state = await admin('GET', '/admin/site-refresh');
      if (state.status === 'running') continue;
      assert.equal(state.status, 'succeeded', JSON.stringify(state));
      assert.ok(typeof state.releaseId === 'string' && state.releaseId.length > 0, JSON.stringify(state));
      assert.notEqual(state.releaseId, previousReleaseId, 'обновление не создало новый release');
      previousReleaseId = state.releaseId;
      await waitForPublicationLockRelease();
      return state;
    }
  };
  const institute = { name: 'Институт Сквозной Проверки', slug: 'institut-skvoznoj-proverki' };
  const group = { name: 'Курсы сквозной проверки', slug: 'kursy-skvoznoj-proverki' };
  const teacherName = 'Проверкина Анна Петровна';
  const seminar = {
    name: 'Семинар сквозной проверки',
    slug: 'seminar-skvoznoj-proverki',
    description: '<p>Описание, набранное редактором в админке.</p>',
  };
  const seminarPath = `/${institute.slug}/${group.slug}/${seminar.slug}`;
  const uiSeminar = { name: 'Семинар из браузера' };
  // Своя группа: обложка группы — первая картинка её семинаров, и чужой семинар её бы занял.
  const uiGroup = { name: 'Курсы из браузера', slug: 'kursy-iz-brauzera' };
  let seminarDocumentId;
  let articleImageId;
  const editor = { email: `e2e-${Date.now()}@example.invalid`, password: 'E2e-only-test-password-2026' };
  let uploadedName;

  before(async () => {
    // `strapi build` = компиляция сервера и сборка админки: браузерный сценарий не должен
    // кликать по устаревшему интерфейсу. Штатный runner собирает артефакт один раз заранее.
    if (!process.env.E2E_REUSE_ADMIN_BUILD) {
      execFileSync(path.join(cmsRoot, 'node_modules/.bin/strapi'), ['build'], {
        cwd: cmsRoot,
        stdio: 'inherit',
        env: { ...process.env, NODE_ENV: 'production', STRAPI_TELEMETRY_DISABLED: 'true' },
      });
    }
    prepareWorkspace();
    // Refresh replaces the site's existing current pointer, as on the real host.
    fs.mkdirSync(path.join(webRoot, 'releases', 'e2e-previous'), { recursive: true });
    fs.symlinkSync('releases/e2e-previous', path.join(webRoot, 'current'));
    const sitePort = await freePort();
    site = `http://127.0.0.1:${sitePort}`;
    siteServer = await serveCurrent(sitePort);

    Object.assign(process.env, {
      NODE_ENV: 'development',
      JWT_SECRET: 'e2e-only-users-permissions-jwt',
      HOST: '127.0.0.1',
      PORT: String(await freePort()),
      APP_KEYS: 'e2e-one,e2e-two',
      ADMIN_JWT_SECRET: 'e2e-only-admin-jwt',
      API_TOKEN_SALT: 'e2e-only-api-token',
      IKPK_ENABLE_CAPTURE_TOKEN_BOOTSTRAP: '1',
      TRANSFER_TOKEN_SALT: 'e2e-only-transfer-token',
      ENCRYPTION_KEY: 'e2e-only-encryption',
      DATABASE_CLIENT: 'sqlite',
      DATABASE_FILENAME: dbFile,
      STRAPI_TELEMETRY_DISABLED: 'true',
      // Окружение кнопки — те же ключи, что объявляет bootstrap-vps.sh для стенда.
      IKPK_BUILD_WORKSPACE: workspace,
      IKPK_WEB_ROOT: webRoot,
      IKPK_REFRESH_STATE: path.join(webRoot, 'shared', 'site-refresh', 'state.json'),
      IKPK_VERIFY_URL: `${site}/release.json`,
      IKPK_INSTALLED_COMMIT: 'e2e0000000000000000000000000000000000000',
      // This disposable capture has no sealed site_documents record for a signed offer.
      PAYMENT_ROLE: 'ci',
      DEMO_FORMS: 'stub',
      CHAT_LOADER_SRC: 'none',
    });
    // Готовые производные медиа берутся из локальной сборки, если она есть: без них первый
    // прогон пересчитывает все оригиналы. На результат не влияет — сборка досчитает недостающее.
    const derivatives = path.join(repoRoot, 'web', 'public', 'media');
    if (fs.existsSync(derivatives)) process.env.IKPK_MEDIA_CACHE = derivatives;
    // XDG_RUNTIME_DIR и DBUS_SESSION_BUS_ADDRESS переводят кнопку на systemd-run с пределом памяти
    // (launchPlan), а он есть на раннере GitHub. Здесь — всегда простой запуск, как задумано.
    for (const key of ['CONTENT_ADMIN_EMAIL', 'CONTENT_ADMIN_PASSWORD', 'CMS_TOKEN', 'CMS_URL',
      'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']) {
      delete process.env[key];
    }
    process.env.CMS_URL = `http://127.0.0.1:${process.env.PORT}`;

    // Каталог состояния кнопки создаёт bootstrap-vps.sh, а не CMS.
    fs.mkdirSync(path.dirname(process.env.IKPK_REFRESH_STATE), { recursive: true });
    // Как и на хосте, worker обязан открыть существующий безопасный shared lock.
    fs.writeFileSync(path.join(webRoot, '.publication.lock'), '', { mode: 0o600 });
    fs.mkdirSync(path.join(cmsRoot, 'public/uploads'), { recursive: true });
    const { createStrapi } = loadCommonjs('@strapi/strapi');
    app = createStrapi({ appDir: cmsRoot, distDir: path.join(cmsRoot, 'dist') });
    await app.load();
    await seedLegacyContentAdmin(app);
    // В development Strapi сам открывает админку в браузере разработчика при каждом запуске.
    app.config.set('admin.autoOpen', false);
    await app.listen();
    base = process.env.CMS_URL;
    assert.ok(process.env.CMS_TOKEN, 'bootstrap CMS не выдал токен съёма');

    const role = await app.service('admin::role').findOne({ code: 'content-admin' });
    const { email, password } = editor;
    await app.service('admin::user').create({
      email,
      firstname: 'E2E',
      lastname: 'Editor',
      password,
      isActive: true,
      preferedLanguage: 'ru',
      roles: [role.id],
    });
    const login = await fetch(`${base}/admin/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const loginBody = await login.json();
    assert.equal(login.status, 200, JSON.stringify(loginBody));
    token = loginBody.data.accessToken;

    // Capture validates the published /oplata record on every refresh. Keep this disposable CMS
    // database on the same valid payment-form contract as the normal document-service fixture.
    await app.documents('api::page.page').create({ status: 'published', data: {
      title: 'Оплата',
      slug: 'oplata',
      legacy_id: 'oplata',
      body: 'Опубликованный текст оплаты.',
      student_document_form_url: 'https://b24-cbqwqo.bitrix24site.ru/crm_form_k5ush/',
      seo: { seo_title: 'Оплата', seo_description: 'Описание страницы оплаты.' },
    } });
    await app.documents('api::page.page').create({ status: 'published', data: {
      title: 'Книги и учебные материалы',
      slug: 'knigi-i-uchebnye-materialy',
      legacy_id: 'knigi-i-uchebnye-materialy',
      body: 'Книги и учебные материалы тестовой публикации.',
      seller_name: 'Тестовый продавец',
      seller_inn: '770000000001',
      seller_ogrnip: '320770000000001',
      seo: {
        seo_title: 'Книги и учебные материалы',
        seo_description: 'Описание тестовой страницы книг.',
      },
    } });

    // Каркас, который на проде уже есть и который content-admin создавать не может: институт,
    // группа курсов, преподаватель. Статья — потому что съём отказывает на пустых каркасных типах.
    const publish = (uid, data) => app.documents(uid).create({ status: 'published', data });
    await publish('api::page.page', {
      slug: 'kontakty', legacy_id: 'kontakty', title: 'Контакты сайта', body: '<p>Контакты</p>',
      center_phone: '+78125550101', manager_phone: '+79815550202',
      seo: { seo_title: 'Контакты сайта', seo_description: 'Контакты для сквозной проверки.' },
    });
    const inst = await publish('api::institute.institute', {
      ...institute, legacy_id: institute.slug, description: 'Описание института для проверки.', order: 1,
      seo: { seo_title: institute.name, seo_description: 'Институт сквозной проверки.' },
    });
    const program = await publish('api::course-group.course-group', {
      ...group,
      legacy_id: `${institute.slug}/${group.slug}`,
      description: 'Описание программы для проверки.',
      seo: { seo_title: group.name, seo_description: 'Программа сквозной проверки.' },
      is_article_category: true,
      institute: inst.documentId,
    });
    await publish('api::course-group.course-group', {
      ...uiGroup,
      legacy_id: `${institute.slug}/${uiGroup.slug}`,
      description: 'Описание программы для браузерной проверки.',
      seo: { seo_title: uiGroup.name, seo_description: 'Программа браузерной проверки.' },
      institute: inst.documentId,
    });
    await publish('api::teacher.teacher', {
      name: teacherName,
      slug: 'proverkina-anna-petrovna',
      legacy_id: 'e2e-teacher',
      trait: 'teacher',
      institute: inst.documentId,
    });
    articleImageId = (await uploadImage('e2e-article.jpg', '#7a8f3c')).id;
    const article = await publish('api::article.article', {
      title: 'Статья сквозной проверки',
      slug: 'statya-skvoznoj-proverki',
      body: '<p>Текст.</p>',
      image: articleImageId,
      published_date: '2026-01-01T00:00:00.000Z',
      categories: [program.documentId],
      seo: { seo_title: 'Статья сквозной проверки', seo_description: 'Описание статьи сквозной проверки.' },
    });
    articleDocumentId = article.documentId;
  });

  after(async () => {
    if (app) await app.destroy();
    if (siteServer) siteServer.close();
    if (!process.env.E2E_KEEP) fs.rmSync(work, { recursive: true, force: true });
    else console.log(`E2E_KEEP: рабочий каталог оставлен в ${work}`);
  });

  test('редактор создаёт семинар и проведение — после кнопки они на сайте', async () => {
    const uploaded = await uploadImage('e2e-seminar-cover.jpg', '#2a6f97');
    uploadedName = path.parse(uploaded.url).name;

    const groups = await admin('GET', `/content-manager/collection-types/api::course-group.course-group?_q=${encodeURIComponent(group.name)}`);
    const teachers = await admin('GET', `/content-manager/collection-types/api::teacher.teacher?_q=${encodeURIComponent('проверкина')}`);
    assert.equal(teachers.results.length, 1, 'поиск админки не нашёл преподавателя');

    const created = await admin('POST', '/content-manager/collection-types/api::seminar.seminar', {
      ...seminar,
      seo: { seo_title: seminar.name, seo_description: 'Описание семинара для поиска.' },
      documents_state: 'not-issued',
      price: 45_000,
      duration: '3 дня',
      image: uploaded.id,
      course_group: { connect: [{ documentId: groups.results[0].documentId }] },
      teachers: { connect: [{ documentId: teachers.results[0].documentId }] },
    });
    seminarDocumentId = created.data.documentId;
    await admin('POST', `/content-manager/collection-types/api::seminar.seminar/${seminarDocumentId}/actions/publish`, {});

    const day = 24 * 60 * 60 * 1000;
    const start = new Date(Math.ceil((Date.now() + 30 * day) / day) * day + 6 * 60 * 60 * 1000);
    const entry = await admin('POST', '/content-manager/collection-types/api::schedule-entry.schedule-entry', {
      startAt: start.toISOString(),
      endAt: new Date(start.getTime() + 2 * day).toISOString(),
      city: 'Самара',
      timeZone: 'Europe/Samara',
      price: 41_500,
      oldPrice: 48_000,
      isFree: false,
      registrationFormLink: 'https://example.invalid/zapis',
      description: '<p>Подробности проведения.</p>',
      additionalText: '<p>Взять удобную одежду.</p>',
      duration: '3 дня',
      seminar: { connect: [{ documentId: seminarDocumentId }] },
    });
    await admin('POST', `/content-manager/collection-types/api::schedule-entry.schedule-entry/${entry.data.documentId}/actions/publish`, {});

    await refreshSite();

    const seminarPage = visible(await page(seminarPath));
    assert.ok(seminarPage.includes(seminar.name), 'нет названия семинара');
    assert.ok(seminarPage.includes('Описание, набранное редактором в админке.'), 'нет описания семинара');
    assert.ok(seminarPage.includes('Самара'), 'нет города проведения');
    assert.match(seminarPage, /41 500 ₽/, 'нет цены проведения');
    // Преподаватель указан только у семинара: поле преподавателей проведения в админке скрыто.
    assert.ok(seminarPage.includes(teacherName), 'преподаватель семинара не дошёл до страницы');
    assert.ok(!seminarPage.includes('уточняется'), 'на странице «Преподаватель уточняется»');

    const schedule = visible(await page('/raspisanie-i-tseny'));
    assert.ok(schedule.includes(seminar.name), 'семинара нет в расписании');
    assert.ok(schedule.includes(teacherName), 'преподавателя нет в расписании');

    // Картинка семинара на сайте видна только карточкой группы курсов, у которой нет своей.
    const institutePage = await page(`/${institute.slug}`);
    const cover = institutePage.match(new RegExp(`["'(](/media/uploads/${uploadedName}[^"') ,]*)`));
    assert.ok(cover, 'картинка семинара не стала обложкой карточки группы');
    await page(cover[1]);
  });

  test('partial nested Article SEO update preserves the other persisted component field', async () => {
    const uid = 'api::article.article';
    const before = await app.documents(uid).findOne({
      documentId: articleDocumentId,
      status: 'published',
      populate: { seo: true },
    });
    assert.equal(before.seo?.seo_title, 'Статья сквозной проверки');
    assert.equal(before.seo?.seo_description, 'Описание статьи сквозной проверки.');

    await app.documents(uid).update({
      documentId: articleDocumentId,
      data: { seo: { seo_title: 'Обновлённый SEO заголовок статьи' } },
    });

    const draft = await app.documents(uid).findOne({
      documentId: articleDocumentId,
      status: 'draft',
      populate: { seo: true },
    });
    assert.equal(draft.seo?.seo_title, 'Обновлённый SEO заголовок статьи');
    assert.equal(draft.seo?.seo_description, 'Описание статьи сквозной проверки.',
      'Strapi component merge must retain the omitted SEO description');

    await app.documents(uid).publish({ documentId: articleDocumentId });
    const published = await app.documents(uid).findOne({
      documentId: articleDocumentId,
      status: 'published',
      populate: { seo: true },
    });
    assert.equal(published.seo?.seo_title, draft.seo?.seo_title);
    assert.equal(published.seo?.seo_description, draft.seo?.seo_description);
  });

  test('правка семинара после публикации и кнопки видна на сайте', async () => {
    assert.ok(seminarDocumentId, 'первый сценарий не создал семинар');
    const renamed = 'Семинар сквозной проверки, исправленный';
    await admin('PUT', `/content-manager/collection-types/api::seminar.seminar/${seminarDocumentId}`, {
      name: renamed,
      description: '<p>Исправленное описание.</p>',
    });
    await admin('POST', `/content-manager/collection-types/api::seminar.seminar/${seminarDocumentId}/actions/publish`, {});

    await refreshSite();

    const seminarPage = visible(await page(seminarPath));
    assert.ok(seminarPage.includes(renamed), 'новое название не дошло');
    assert.ok(seminarPage.includes('Исправленное описание.'), 'новое описание не дошло');
    assert.ok(!seminarPage.includes('Описание, набранное редактором в админке.'), 'старое описание осталось');
  });

  // Change seminar-management-ux, D5: перенос со старого сайта — запрос Content API с токеном
  // полного доступа, как его делает scripts/import.ts, — сохраняет адрес прежнего сайта.
  test('семинар из переноса открывается по адресу прежнего сайта', async () => {
    const { accessKey } = await app.service('admin::api-token').create({
      name: 'e2e-transfer-full-access',
      description: 'перенос',
      type: 'full-access',
      kind: 'content-api',
      lifespan: null,
    });
    const legacySlug = 'osoznanie-i-upravlenie-svoej-zhiznyu';
    const groupRow = await app.documents('api::course-group.course-group').findFirst({ filters: { slug: group.slug } });
    const response = await fetch(`${base}/api/seminars`, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        data: {
          name: 'Авторский семинар-практикум «Осознание и управление своей жизнью»',
          slug: legacySlug,
          legacy_id: 'e2e-transfer-legacy-slug',
          description: '<p>Описание с прежнего сайта.</p>',
          seo: { seo_title: 'Семинар с прежнего сайта', seo_description: 'Описание перенесённого семинара.' },
          documents_state: 'not-issued',
          course_group: groupRow.documentId,
        },
      }),
    });
    assert.ok(response.ok, `перенос: ${response.status} ${await response.text()}`);

    await refreshSite();

    // Последний сегмент пути страницы семинара — адрес прежнего сайта, а не созданный из названия.
    await page(`/${institute.slug}/${group.slug}/${legacySlug}`);
  });

  // То же самое — руками в браузере: формы админки, выбор картинки из медиатеки флажком,
  // кнопка «Обновить сайт» на её странице, и результат глазами посетителя.
  test('в браузере: редактор заполняет формы, жмёт кнопку, посетитель видит семинар', async () => {
    const { chromium } = createRequire(path.join(repoRoot, 'web', 'package.json'))('playwright');
    const browser = await chromium.launch();
    const context = await browser.newContext({ locale: 'ru-RU', viewport: { width: 1440, height: 1000 } });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
    const pageUi = await context.newPage();
    const shot = async (name) => {
      fs.writeFileSync(path.join(work, `${name}.aria.txt`), await pageUi.locator('body').ariaSnapshot());
      await pageUi.screenshot({ path: path.join(work, `${name}.png`), fullPage: true });
    };
    const uiCoverStem = path.parse((await uploadImage('e2e-ui-cover.jpg', '#b5523b')).url).name;
    const day = 24 * 60 * 60 * 1000;
    const uiStart = new Date(Date.now() + 40 * day);
    try {
      await pageUi.goto(`${base}/admin/auth/login`);
      await pageUi.locator('input[name="email"]').fill(editor.email);
      await pageUi.locator('input[name="password"]').fill(editor.password);
      await pageUi.locator('button[type="submit"]').click();
      await pageUi.waitForURL(/\/admin(?!\/auth)/);
      await pageUi.goto(`${base}/admin/content-manager/collection-types/api::seminar.seminar/create`);
      await pageUi.locator('input[name="name"]').waitFor();
      // Метка «Опубликован» есть и у выбранных связей, поэтому ждём ответ самой публикации.
      const publishForm = async () => {
        const published = pageUi.waitForResponse(
          (response) => response.url().includes('/actions/publish') && response.request().method() === 'POST',
        );
        await pageUi.getByRole('button', { name: 'Опубликовать' }).click();
        assert.ok((await published).ok(), 'публикация из формы не прошла');
      };
      const pick = async (label, query, option) => {
        await pageUi.getByRole('combobox', { name: label }).click();
        await pageUi.keyboard.type(query);
        await pageUi.getByRole('option', { name: option }).click();
      };
      await pageUi.getByRole('textbox', { name: 'Название' }).fill(uiSeminar.name);
      await pick('Программа', 'браузера', uiGroup.name);
      await pick('Преподаватели', 'Проверкина', teacherName);
      await pageUi.getByRole('combobox', { name: 'Выдаваемые документы' }).click();
      await pageUi.getByRole('option', { name: 'not-issued', exact: true }).click();
      const seoField = pageUi.getByText('Поисковая оптимизация', { exact: true })
        .locator('xpath=ancestor::*[.//button[contains(normalize-space(.), "Ещё нет записей")]][1]');
      await seoField.getByRole('button', { name: 'Ещё нет записей. Нажмите кнопку ниже, чтобы добавить.', exact: true }).click();
      await pageUi.getByRole('menuitem', { name: 'Empty entry Start with blank fields', exact: true }).click();
      await pageUi.locator('input[name="seo.seo_title"]').fill(uiSeminar.name);
      await pageUi.locator('textarea[name="seo.seo_description"]').fill('Описание семинара для поиска.');
      await pageUi.getByRole('region', { name: 'Изображение' })
        .getByRole('button', { name: /Нажмите, чтобы добавить ресурс/ }).click();
      await pageUi.getByRole('dialog').waitFor();
      // Клик по карточке открывает её редактирование, выбор — только флажок в углу.
      // Именно на этом месте застряла приёмка 07.10.
      const dialog = pageUi.getByRole('dialog', { name: 'Добавить ресурсы' });
      await dialog.getByRole('checkbox', { name: 'e2e-ui-cover.jpg' }).check();
      await dialog.getByRole('button', { name: 'Готово' }).click();
      await dialog.waitFor({ state: 'detached' });
      // Набор кириллицы автоматом CodeMirror 5 не видит: keyboard.type шлёт её как insertText
      // (сохранялась одна точка), fill по contenteditable не доходит до состояния формы. Вставка
      // из буфера — обычное действие редактора, и её редактор обрабатывает как ввод.
      await pageUi.evaluate((text) => navigator.clipboard.writeText(text), 'Описание из браузера.');
      await pageUi.locator('.CodeMirror').first().click();
      await pageUi.keyboard.press('ControlOrMeta+V');
      await shot('ui-03-filled');
      await pageUi.getByRole('button', { name: 'Сохранить' }).click();
      await publishForm();
      await pageUi.goto(`${base}/admin/content-manager/collection-types/api::schedule-entry.schedule-entry/create`);
      await pageUi.getByRole('textbox', { name: 'Город' }).or(pageUi.locator('input[name="city"]')).first().waitFor();
      await pick('Семинар', 'браузера', new RegExp(uiSeminar.name));
      const ruDate = (date) => date.toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' });
      const isoDate = (date) => date.toLocaleDateString('sv-SE', { timeZone: 'Europe/Moscow' });
      const setEnd = async (date, time) => {
        const group = pageUi.getByRole('group', { name: 'Окончание' });
        const dateBox = group.getByRole('combobox', { name: 'Choose date' });
        await dateBox.fill(ruDate(date));
        await dateBox.press('Tab');
        await group.getByRole('combobox', { name: 'Choose time' }).click();
        await pageUi.getByRole('option', { name: time, exact: true }).click();
      };
      await pageUi.getByRole('textbox', { name: 'Город', exact: true }).fill('Казань');
      await pageUi.getByRole('textbox', { name: 'Начало', exact: true }).fill(isoDate(uiStart));
      await pageUi.getByRole('textbox', { name: 'Начало', exact: true }).press('Tab');
      await pageUi.getByRole('textbox', { name: 'Время начала (местное время города)', exact: true }).fill('10:00');
      await setEnd(new Date(uiStart.getTime() + day), '18:00');
      await pageUi.getByRole('textbox', { name: 'Часовой пояс проведения' }).fill('Europe/Moscow');
      await pageUi.getByRole('button', { name: 'Подтвердить 10:00 в Europe/Moscow', exact: true }).click();
      await pageUi.getByRole('spinbutton', { name: 'Цена', exact: true }).fill('36600');
      await pageUi.getByRole('textbox', { name: 'Ссылка на регистрацию на семинар' })
        .fill('https://example.invalid/zapis');
      await pageUi.getByRole('textbox', { name: 'Продолжительность', exact: true }).fill('1 день');
      await pageUi.getByRole('button', { name: 'Сохранить' }).click();
      await publishForm();
      const [publishedOccurrence] = await app.documents('api::schedule-entry.schedule-entry').findMany({
        filters: { city: 'Казань' },
        status: 'published',
      });
      assert.equal(publishedOccurrence?.price, 36_600);
      assert.equal(publishedOccurrence?.registrationFormLink, 'https://example.invalid/zapis');
      assert.equal(publishedOccurrence?.duration, '1 день');
      assert.equal(publishedOccurrence?.timeZone, 'Europe/Moscow');

      // Кнопка «Обновить сайт» — на её собственной странице админки.
      await pageUi.getByRole('link', { name: 'Обновить сайт' }).click();
      // На странице может висеть итог прошлого нажатия, поэтому ждём сначала «идёт» (кнопка
      // заблокирована), и только потом — её разблокировки.
      const refreshButton = pageUi.getByRole('button', { name: 'Обновить сайт' });
      const refreshStarted = pageUi.waitForResponse(
        (response) => response.url().includes('/admin/site-refresh') && response.request().method() === 'POST',
      );
      await refreshButton.click();
      assert.ok((await refreshStarted).ok(), 'запрос обновления сайта не прошёл');
      await pageUi.locator('button:disabled', { hasText: 'Обновить сайт' }).waitFor();
      await pageUi.locator('button:enabled', { hasText: 'Обновить сайт' }).waitFor({ timeout: 15 * 60_000 });
      await shot('ui-07-refreshed');
      assert.ok(await pageUi.getByText('Сайт обновлён.', { exact: false }).isVisible(), 'кнопка не обновила сайт');

      // Посетитель: опубликованный сайт в том же браузере, видимость — а не только наличие в HTML.
      const [created] = await app.documents('api::seminar.seminar').findMany({
        filters: { name: uiSeminar.name },
        status: 'published',
      });
      const visitor = await context.newPage();
      const open = async (url) => {
        const response = await visitor.goto(`${site}${url}`);
        assert.equal(response.status(), 200, `опубликованный сайт: ${url}`);
      };
      await open(`/${institute.slug}/${uiGroup.slug}/${created.slug}`);
      for (const text of [uiSeminar.name, 'Описание из браузера.', teacherName, 'Казань']) {
        await visitor.getByText(text, { exact: false }).first().waitFor({ state: 'visible', timeout: 5000 })
          .catch(() => assert.fail(`на странице семинара не видно «${text}»`));
      }
      assert.match((await visitor.locator('main').innerText()).replace(/\s+/g, ' '), /36 600 ₽/, 'не видно цены');
      await visitor.screenshot({ path: path.join(work, 'site-seminar.png'), fullPage: true });

      await open(`/${institute.slug}`);
      const cover = visitor.locator(`img[src*="${uiCoverStem}"], img[srcset*="${uiCoverStem}"]`).first();
      await cover.scrollIntoViewIfNeeded().catch(() => assert.fail('картинки семинара нет на странице института'));
      assert.ok(await cover.isVisible(), 'картинка семинара не видна');
      assert.ok(
        // loading="lazy": ждём декодирования, а не читаем complete сразу после прокрутки.
        await cover.evaluate((img) => img.decode().then(() => img.naturalWidth > 0, () => false)),
        'картинка семинара не загрузилась',
      );
      await visitor.screenshot({ path: path.join(work, 'site-institute.png'), fullPage: true });
    } catch (error) {
      await shot('ui-failure').catch(() => {});
      throw error;
    } finally {
      await browser.close();
    }
  });

});
