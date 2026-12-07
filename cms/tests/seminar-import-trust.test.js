// Доверенный перенос со старого сайта (change seminar-management-ux, D5, задачи 1.6–1.8).
//
// Доверенным считается запрос Content API с токеном полного доступа — так ходит
// `scripts/import.ts`. Панель (JWT администратора), токен настраиваемого типа, запрос без токена
// и пользователь сайта доверенными не бывают. Проверки идут настоящими HTTP-запросами к
// поднятому Strapi: признак доверия определяется по учётным данным запроса, и вызов document
// service в обход HTTP его не показал бы.
//
// Повторный перенос (1.8) проверяется прогоном самого `scripts/import.ts` против этого же
// Strapi: файл собирается esbuild из node_modules CMS (своего tsx в CMS нет, а джоб `cms checks`
// ставит только cms/), каталог материала переноса подменяется через
// `migration/legacy-transfer-dir.json` рядом с собранным файлом — так же, как скрипт ищет его в
// репозитории. Производственный код не меняется.
import { seedLegacyContentAdmin } from './legacy-content-admin.test.fixture.ts';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';

const loadCommonjs = createRequire(import.meta.url);
const cmsRoot = path.join(import.meta.dirname, '..');
const repoRoot = path.join(cmsRoot, '..');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ikpk-import-trust-'));
const dbFile = path.join(work, 'data.db');
const SEMINAR = 'api::seminar.seminar';
const ENTRY = 'api::schedule-entry.schedule-entry';
const TEACHER = 'api::teacher.teacher';
const ARTICLE = 'api::article.article';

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

function bundleImporter(directory) {
  // import.ts ищет каталог материала по `<корень>/migration/legacy-transfer-dir.json`, где
  // корень — родитель каталога скрипта. Собранный файл кладётся в `<work>/scripts/`.
  fs.mkdirSync(path.join(directory, 'migration'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'migration', 'legacy-transfer-dir.json'), JSON.stringify({ relativeDir: 'transfer' }));
  const bundle = path.join(directory, 'scripts', 'import.mjs');
  execFileSync(path.join(cmsRoot, 'node_modules/.bin/esbuild'), [
    path.join(repoRoot, 'scripts', 'import.ts'),
    '--bundle', '--platform=node', '--format=esm', '--packages=external', `--outfile=${bundle}`,
  ]);
  // Внешние пакеты (form-data) — из node_modules CMS.
  fs.symlinkSync(path.join(cmsRoot, 'node_modules'), path.join(directory, 'node_modules'));
  return bundle;
}

describe('доверенный перенос в собранном Strapi', { timeout: 600000 }, () => {
  /** @type {import('@strapi/strapi').Core.Strapi} */
  let app;
  let base;
  let adminJwt;
  let editorJwt;
  let fullToken;
  let customToken;
  let readOnlyToken;
  let siteUserJwt;
  let seminar;
  let publishedProgram;
  let fixtureTeacher;

  const createPublishedSeminar = (data) => app.documents(SEMINAR).create({
    status: 'published',
    data: {
      description: 'Описание семинара для проверки переноса',
      seo: { seo_title: 'Семинар для проверки', seo_description: 'Описание для проверки' },
      documents_state: 'not-issued',
      duration: '16 часов',
      teachers: [fixtureTeacher.documentId],
      ...data,
      course_group: publishedProgram.documentId,
    },
  });

  // Заголовок авторизации по виду запрашивающего; null — без заголовка.
  const call = async (method, url, auth, body, headers = {}) => {
    const response = await fetch(`${base}${url}`, {
      method,
      headers: {
        ...(auth ? { authorization: `Bearer ${auth}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body && JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text && response.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : null, text };
  };
  const ok = (result, what) => {
    assert.ok(result.status >= 200 && result.status < 300, `${what}: ${result.status} ${result.text}`);
    return result.body;
  };
  const slugFromName = (name) =>
    app.plugin('content-manager').service('uid').generateUIDField({
      contentTypeUID: SEMINAR,
      field: 'slug',
      data: { name },
    });
  const draftOf = (uid, documentId) => app.documents(uid).findOne({ documentId, status: 'draft' });
  const allSlugs = async () =>
    (await app.db.query(SEMINAR).findMany({ select: ['id', 'slug'] }))
      .map((row) => `${row.id}:${row.slug}`)
      .sort();
  const grant = async (roleType, action) => {
    const role = await app.db.query('plugin::users-permissions.role').findOne({ where: { type: roleType } });
    assert.ok(role, `нет роли ${roleType}`);
    await app.db.query('plugin::users-permissions.permission').create({ data: { action, role: role.id } });
    return role;
  };

  before(async () => {
    const [major] = process.versions.node.split('.').map(Number);
    assert.ok(major >= 20 && major <= 24, `Node из engines (>=20 <=24), сейчас ${process.version}`);
    execFileSync(path.join(cmsRoot, 'node_modules/.bin/tsc'), ['--pretty', 'false'], {
      cwd: cmsRoot,
      stdio: 'inherit',
    });

    Object.assign(process.env, {
      NODE_ENV: 'development',
      JWT_SECRET: 'trust-only-users-permissions-jwt',
      HOST: '127.0.0.1',
      PORT: String(await freePort()),
      APP_KEYS: 'trust-test-one,trust-test-two',
      ADMIN_JWT_SECRET: 'trust-only-admin-jwt',
      API_TOKEN_SALT: 'trust-only-api-token',
      TRANSFER_TOKEN_SALT: 'trust-only-transfer-token',
      ENCRYPTION_KEY: 'trust-only-encryption',
      DATABASE_CLIENT: 'sqlite',
      DATABASE_FILENAME: dbFile,
      STRAPI_TELEMETRY_DISABLED: 'true',
    });
    delete process.env.CONTENT_ADMIN_EMAIL;
    delete process.env.CONTENT_ADMIN_PASSWORD;

    fs.mkdirSync(path.join(cmsRoot, 'public/uploads'), { recursive: true });
    const { createStrapi } = loadCommonjs('@strapi/strapi');
    app = createStrapi({ appDir: cmsRoot, distDir: path.join(cmsRoot, 'dist') });
    app.dirs.static.public = path.join(work, 'public');
    fs.mkdirSync(path.join(app.dirs.static.public, 'uploads'), { recursive: true });
    await app.load();
    await seedLegacyContentAdmin(app);
    // В development Strapi сам открывает админку в браузере разработчика при каждом запуске.
    app.config.set('admin.autoOpen', false);
    await app.listen();
    base = `http://127.0.0.1:${process.env.PORT}`;

    // Панель: администратор контента — именно та роль, которой доверия быть не должно.
    const role = await app.service('admin::role').findOne({ code: 'content-admin' });
    assert.equal(role.code, 'content-admin');
    const email = `trust-${Date.now()}@example.invalid`;
    const password = 'Trust-only-test-password-2026';
    await app.service('admin::user').create({
      email,
      firstname: 'Trust',
      lastname: 'Probe',
      password,
      isActive: true,
      preferedLanguage: 'ru',
      roles: [role.id],
    });
    adminJwt = ok(await call('POST', '/admin/login', null, { email, password }), 'вход в панель').data.accessToken;
    const editorRole = await app.service('admin::role').findOne({ code: 'strapi-editor' });
    const editorEmail = `editor-${Date.now()}@example.invalid`;
    await app.service('admin::user').create({ email: editorEmail, password, firstname: 'Editor', lastname: 'Probe', isActive: true, preferedLanguage: 'ru', roles: [editorRole.id] });
    editorJwt = ok(await call('POST', '/admin/login', null, { email: editorEmail, password }), 'вход редактора').data.accessToken;

    const tokens = app.service('admin::api-token');
    const full = await tokens.create({
      name: 'trust-full-access',
      description: 'перенос',
      type: 'full-access',
      kind: 'content-api',
      lifespan: null,
    });
    fullToken = full.accessKey;
    assert.equal(full.type, 'full-access');
    const custom = await tokens.create({
      name: 'trust-custom',
      description: 'настраиваемый',
      type: 'custom',
      kind: 'content-api',
      lifespan: null,
      permissions: [
        `${SEMINAR}.find`, `${SEMINAR}.create`, `${SEMINAR}.update`, `${ENTRY}.create`,
        `${TEACHER}.find`, `${TEACHER}.create`, `${TEACHER}.update`,
      ],
    });
    customToken = custom.accessKey;
    assert.equal(custom.type, 'custom');
    const readOnly = await tokens.create({
      name: 'trust-read-only',
      description: 'только чтение',
      type: 'read-only',
      kind: 'content-api',
      lifespan: null,
    });
    readOnlyToken = readOnly.accessKey;
    assert.equal(readOnly.type, 'read-only');

    // Запрос без токена и пользователь сайта получают право создания проведения, иначе их отказ
    // 403 был бы «не доверенным» по совпадению, а не по правилу имени. Чтение семинаров нужно,
    // чтобы Content API принял связь (без него — 400 «Invalid key seminar»).
    await grant('public', `${ENTRY}.create`);
    await grant('public', `${SEMINAR}.find`);
    const authenticated = await grant('authenticated', `${ENTRY}.create`);
    await grant('authenticated', `${SEMINAR}.find`);
    const siteUser = await app.plugin('users-permissions').service('user').add({
      username: `site-${Date.now()}`,
      email: `site-${Date.now()}@example.invalid`,
      password: 'Site-user-password-2026',
      provider: 'local',
      confirmed: true,
      blocked: false,
      role: authenticated.id,
    });
    siteUserJwt = app.plugin('users-permissions').service('jwt').issue({ id: siteUser.id });

    const institute = await app.documents('api::institute.institute').create({
      status: 'published',
      data: {
        name: 'Институт переноса',
        slug: 'institut-perenosa',
        legacy_id: 'trust-institute',
        description: 'Описание института для проверки переноса',
        order: 1,
        seo: { seo_title: 'Институт переноса', seo_description: 'Описание для поиска' },
      },
    });
    publishedProgram = await app.documents('api::course-group.course-group').create({
      status: 'published',
      data: {
        name: 'Программа переноса', slug: 'programma-perenosa', legacy_id: 'trust-program',
        description: 'Описание программы для проверки переноса',
        seo: { seo_title: 'Программа переноса', seo_description: 'Описание для поиска' },
        institute: institute.documentId,
      },
    });
    fixtureTeacher = await app.documents(TEACHER).create({
      status: 'published',
      data: { name: 'Преподаватель переноса', slug: 'trust-fixture-teacher', trait: 'teacher', legacy_id: '987654' },
    });
    seminar = await createPublishedSeminar({ name: 'НПК-1' });
  });

  after(async () => {
    if (app) await app.destroy();
    fs.rmSync(work, { recursive: true, force: true });
  });

  test('редактор публикует правки карточек, сохраняя URL, служебный SEO и право на снятие за администратором', async () => {
    const instituteUid = 'api::institute.institute';
    const programUid = 'api::course-group.course-group';
    const cover = await app.db.query('plugin::upload.file').create({
      data: { name: 'test-cover.png', hash: 'test-cover', ext: '.png', mime: 'image/png',
        size: 1, url: '/uploads/test-cover.png', provider: 'local' },
    });
    const seo = { seo_title: 'Тест прав редактора', seo_description: 'Прежнее описание', noindex: true, og_image: cover.id };
    const institute = await app.documents(instituteUid).create({
      status: 'published',
      data: { name: 'Институт доступа', slug: 'editor-card-institute', description: 'Описание', order: 99, seo },
    });
    const program = await app.documents(programUid).create({
      status: 'published',
      data: { name: 'Программа доступа', slug: 'editor-card-program', description: 'Описание', institute: institute.documentId, seo },
    });
    const teacher = await app.documents(TEACHER).create({
      status: 'published',
      data: { name: 'Преподаватель доступа', slug: 'editor-card-teacher', trait: 'teacher', institute: institute.documentId },
    });
    for (const [uid, card] of [[instituteUid, institute], [programUid, program], [TEACHER, teacher]]) {
      const collection = `/content-manager/collection-types/${uid}`;
      const entry = `${collection}/${card.documentId}`;
      const content = uid === TEACHER ? { bio: '<p>Биография редактора</p>' } : { seo: { seo_title: 'Новый заголовок' } };
      const update = await call('PUT', entry, editorJwt, { ...content, name: card.name + ' изменён', slug: 'different-url' });
      const failure = JSON.stringify(update.body);
      // Strapi can sanitize a forbidden field or reject a mixed payload.
      if (update.status === 400 || update.status === 403) {
        ok(await call('PUT', entry, editorJwt, { ...content, name: card.name + ' изменён' }), failure);
      } else {
        assert.equal(update.status, 200, failure);
      }
      const published = await app.documents(uid).findOne({ documentId: card.documentId, status: 'published' });
      assert.equal(published.name, card.name, 'сохранение не меняет опубликованную версию');
      ok(await call('POST', entry + '/actions/publish', editorJwt, {}), uid + ': публикация карточки');
      const next = await app.documents(uid).findOne({
        documentId: card.documentId,
        status: 'published',
        populate: uid === TEACHER ? ['institute'] : { seo: { populate: ['og_image'] }, ...(uid === programUid ? { institute: true } : {}) },
      });
      assert.equal(next.name, card.name + ' изменён');
      assert.equal(next.slug, card.slug);
      if (uid !== instituteUid) assert.equal(next.institute.documentId, institute.documentId);
      if (uid !== TEACHER) {
        assert.equal(next.seo.seo_title, 'Новый заголовок');
        assert.equal(next.seo.seo_description, seo.seo_description);
        assert.equal(next.seo.noindex, true);
        assert.equal(next.seo.og_image.id, cover.id);
      }
      assert.equal((await call('POST', entry + '/actions/unpublish', editorJwt, {})).status, 403);
      assert.equal((await call('DELETE', entry, editorJwt)).status, 403);
      assert.equal((await call('POST', collection, editorJwt, { name: 'Новая карточка' })).status, 403);
    }
    const entry = `/content-manager/collection-types/${instituteUid}/${institute.documentId}`;
    await app.documents(instituteUid).update({
      documentId: institute.documentId,
      data: { seo: { ...seo, noindex: false } },
    });
    for (const action of ['publish', 'discard']) {
      assert.equal((await call('POST', entry + '/actions/' + action, editorJwt, {})).status, 403);
    }
    const versions = await Promise.all(['draft', 'published'].map(status =>
      app.documents(instituteUid).findOne({ documentId: institute.documentId, status, populate: ['seo'] }),
    ));
    assert.deepEqual(versions.map(entry => entry.seo.noindex), [false, true]);
    await app.documents(instituteUid).discardDraft({ documentId: institute.documentId });
    await app.documents(instituteUid).update({ documentId: institute.documentId, data: { course_groups: { set: [] } } });
    assert.equal((await call('POST', entry + '/actions/publish', editorJwt, {})).status, 403);
    const linked = await app.documents(instituteUid).findOne({
      documentId: institute.documentId, status: 'published', populate: ['course_groups'],
    });
    assert.deepEqual(linked.course_groups.map(item => item.documentId), [program.documentId]);
  });


  // ── Публикация через Document Service и Content API ────────────────────────

  const validTeacher = (slug) => ({ name: `Преподаватель ${slug}`, slug, trait: 'teacher' });
  const publishedTeacher = (documentId) => app.documents(TEACHER).findOne({ documentId, status: 'published' });
  const publishedTeachersBySlug = (slug) => app.documents(TEACHER).findMany({ filters: { slug }, status: 'published' });
  const createPublishedArticle = async (slug) => {
    const form = new FormData();
    form.append('files', new Blob([fs.readFileSync(path.join(cmsRoot, 'favicon.png'))], { type: 'image/png' }), 'publication-test.png');
    const uploadResponse = await fetch(`${base}/api/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${fullToken}` },
      body: form,
    });
    const uploadText = await uploadResponse.text();
    assert.equal(uploadResponse.status, 201, `загрузка изображения статьи: ${uploadResponse.status} ${uploadText}`);
    const [image] = JSON.parse(uploadText);
    return app.documents(ARTICLE).create({
      status: 'published',
      data: {
        title: `Статья ${slug}`,
        slug,
        body: '<p>Текст статьи</p>',
        image: image.id,
        published_date: '2026-10-11T00:00:00.000Z',
        seo: { seo_title: `Статья ${slug}`, seo_description: 'Описание статьи' },
        categories: [publishedProgram.documentId],
      },
    });
  };

  test('native Page status follows scoped phone drafts, publication and separate SEO edits', async () => {
    const uid = 'api::page.page';
    const pages = app.documents(uid);
    const { documentId } = await pages.create({ status: 'published', data: {
      slug: 'kontakty', legacy_id: 'kontakty', title: 'Контакты', body: 'Адрес',
      center_phone: '+78126465450', manager_phone: '+79810387797',
      seo: { seo_title: 'Адрес', seo_description: 'Как найти' },
    } });
    const status = async () => {
      const draft = await pages.findOne({ documentId, status: 'draft' });
      const metadata = await app.plugin('content-manager').service('document-metadata').formatDocumentWithMetadata(uid, draft);
      return metadata.data.status;
    };
    const write = async (action, patch) => {
      const state = ok(await call('GET', '/admin/site-phones', adminJwt), 'read phones');
      const response = await fetch(base + '/admin/site-phones/' + action, {
        method: action === 'draft' ? 'PUT' : 'POST',
        headers: { Authorization: 'Bearer ' + adminJwt, 'Content-Type': 'application/json', 'If-Match': '"' + state.revision + '"' },
        body: JSON.stringify(patch),
      });
      assert.equal(response.status, 200, await response.text());
    };
    try {
      assert.equal(await status(), 'published');
      await write('draft', { manager_phone: '+79815550202' });
      assert.equal(await status(), 'modified');
      await write('publish', { center_phone: '+78125550101' });
      assert.equal(await status(), 'modified');
      assert.equal((await pages.findOne({ documentId, status: 'published' })).manager_phone, '+79810387797');
      await write('publish', { manager_phone: '+79815550202' });
      assert.equal(await status(), 'published');

      await pages.update({ documentId, data: { seo: { seo_title: 'Черновое SEO', seo_description: 'Как найти' } } });
      await write('publish', { center_phone: '+78125550102' });
      assert.equal(await status(), 'modified');
      assert.equal((await pages.findOne({ documentId, status: 'draft', populate: ['seo'] })).seo.seo_title, 'Черновое SEO');
      assert.equal((await pages.findOne({ documentId, status: 'published', populate: ['seo'] })).seo.seo_title, 'Адрес');
    } finally {
      await pages.delete({ documentId });
      await app.db.query('api::address-history.address-history').deleteMany({
        where: { owner_id: documentId, address: '/kontakty' },
      });
    }
  });

  test('Document Service отклоняет create published без признака персоны', async () => {
    await assert.rejects(
      () => app.documents(TEACHER).create({
        status: 'published',
        data: { name: 'Преподаватель без признака', slug: 'publication-no-trait-service-create' },
      }),
      /trait|признак персоны|обязательные поля/i,
    );
    assert.equal((await publishedTeachersBySlug('publication-no-trait-service-create')).length, 0);
  });

  test('Document Service отклоняет update published с удалением признака и сохраняет публикацию', async () => {
    const teacher = await app.documents(TEACHER).create({
      status: 'published',
      data: validTeacher('publication-no-trait-service-update'),
    });
    await assert.rejects(
      () => app.documents(TEACHER).update({
        documentId: teacher.documentId,
        status: 'published',
        data: { trait: null },
      }),
      /trait|признак персоны|обязательные поля/i,
    );
    assert.equal((await publishedTeacher(teacher.documentId)).trait, 'teacher');
  });

  test('scoped Content API POST published отклоняет персону без признака', async () => {
    const slug = 'publication-no-trait-rest-create';
    const result = await call('POST', '/api/teachers?status=published', customToken, {
      data: { name: 'Преподаватель без признака', slug },
    });
    assert.ok(result.status >= 400, `публикация должна быть отклонена: ${result.status} ${result.text}`);
    assert.equal((await publishedTeachersBySlug(slug)).length, 0);
  });

  test('scoped Content API PUT published отклоняет снятие признака и оставляет запись опубликованной', async () => {
    const teacher = await app.documents(TEACHER).create({
      status: 'published',
      data: validTeacher('publication-no-trait-rest-update'),
    });
    const result = await call('PUT', `/api/teachers/${teacher.documentId}?status=published`, customToken, {
      data: { trait: null },
    });
    assert.ok(result.status >= 400, `публикация должна быть отклонена: ${result.status} ${result.text}`);
    assert.equal((await publishedTeacher(teacher.documentId)).trait, 'teacher');
  });

  test('полный токен переноса не публикует семинар, если источник не передал состояние документов', async () => {
    const slug = 'publication-missing-documents-state';
    const result = await call('POST', '/api/seminars', fullToken, {
      data: {
        name: 'Семинар без состояния документов',
        slug,
        course_group: publishedProgram.documentId,
        description: 'Описание семинара',
        seo: { seo_title: 'Семинар без состояния документов', seo_description: 'Описание для поиска' },
      },
    });
    assert.ok(result.status >= 400, `публикация без состояния должна быть отклонена: ${result.status} ${result.text}`);
    assert.equal((await app.documents(SEMINAR).findMany({ filters: { slug }, status: 'published' })).length, 0);
  });

  test('валидная публикация персоны через scoped Content API разрешена', async () => {
    const slug = 'publication-valid-rest-create';
    const result = ok(await call('POST', '/api/teachers?status=published', customToken, {
      data: validTeacher(slug),
    }), 'публикация персоны');
    assert.equal((await publishedTeacher(result.data.documentId)).trait, 'teacher');
  });

  test('неполная персона остаётся черновиком при создании и обновлении', async () => {
    const teacher = await app.documents(TEACHER).create({
      data: { name: 'Черновик персоны', slug: 'publication-incomplete-draft' },
    });
    await app.documents(TEACHER).update({
      documentId: teacher.documentId,
      data: { name: 'Обновлённый черновик персоны' },
    });
    assert.equal((await app.documents(TEACHER).findOne({ documentId: teacher.documentId, status: 'draft' })).name,
      'Обновлённый черновик персоны');
    assert.equal(await publishedTeacher(teacher.documentId), null);
  });

  test('валидное создание семинара с опубликованной программой и частичное SEO-обновление разрешены', async () => {
    const seminarDoc = await createPublishedSeminar({ name: 'Семинар с частичным SEO', slug: 'publication-seo-merge' });
    const draft = await app.documents(SEMINAR).findOne({
      documentId: seminarDoc.documentId,
      status: 'draft',
      populate: { seo: true },
    });
    await app.documents(SEMINAR).update({
      documentId: seminarDoc.documentId,
      status: 'published',
      data: { seo: { id: draft.seo.id, seo_title: 'Новое название для SEO' } },
    });
    const published = await app.documents(SEMINAR).findOne({
      documentId: seminarDoc.documentId,
      status: 'published',
      populate: { seo: true, course_group: true },
    });
    assert.equal(published.seo.seo_title, 'Новое название для SEO');
    assert.equal(published.seo.seo_description, 'Описание для проверки');
    assert.equal(published.course_group.documentId, publishedProgram.documentId);
  });

  test('замена SEO-компонента без описания публикует семинар', async () => {
    const seminarDoc = await createPublishedSeminar({ name: 'Семинар для замены SEO', slug: 'publication-seo-replace' });
    await app.documents(SEMINAR).update({
      documentId: seminarDoc.documentId,
      status: 'published',
      data: { seo: { seo_title: 'Новый заголовок без описания' } },
    });
    let published = await app.documents(SEMINAR).findOne({
      documentId: seminarDoc.documentId,
      status: 'published',
      populate: { seo: true },
    });
    assert.equal(published.seo.seo_title, 'Новый заголовок без описания');
    assert.ok(!published.seo.seo_description);

    await app.documents(SEMINAR).update({
      documentId: seminarDoc.documentId,
      status: 'published',
      data: { seo: { seo_title: 'Полная замена SEO', seo_description: 'Новое описание SEO' } },
    });
    published = await app.documents(SEMINAR).findOne({
      documentId: seminarDoc.documentId,
      status: 'published',
      populate: { seo: true },
    });
    assert.equal(published.seo.seo_title, 'Полная замена SEO');
    assert.equal(published.seo.seo_description, 'Новое описание SEO');
  });

  test('published update не позволяет отключить обязательную программу семинара', async () => {
    const seminarDoc = await createPublishedSeminar({ name: 'Семинар без программы', slug: 'publication-relation-remove' });
    await assert.rejects(
      () => app.documents(SEMINAR).update({
        documentId: seminarDoc.documentId,
        status: 'published',
        data: { course_group: { disconnect: [publishedProgram.documentId] } },
      }),
      /course_group|обязательные поля|опубликованную программу/i,
    );
    const published = await app.documents(SEMINAR).findOne({
      documentId: seminarDoc.documentId,
      status: 'published',
      populate: { course_group: true },
    });
    assert.equal(published.course_group.documentId, publishedProgram.documentId);
  });

  test('published article update разрешает disconnect категории по числовому id', async () => {
    const article = await createPublishedArticle('publication-category-numeric-disconnect');
    const draft = await app.documents(ARTICLE).findOne({
      documentId: article.documentId,
      status: 'draft',
      populate: { categories: true },
    });
    const categoryId = draft.categories[0].id;
    await app.documents(ARTICLE).update({
      documentId: article.documentId,
      status: 'published',
      data: { categories: { disconnect: [{ id: categoryId }] } },
    });
    const seoTitle = 'Методы исследования мочи: публикация ИКПК';
    await app.documents(ARTICLE).update({
      documentId: article.documentId,
      data: { seo: { seo_title: seoTitle } },
    });
    await app.documents(ARTICLE).publish({ documentId: article.documentId });
    const published = await app.documents(ARTICLE).findOne({
      documentId: article.documentId,
      status: 'published',
      populate: { categories: true, seo: true },
    });
    assert.deepEqual(published.categories, []);
    assert.equal(published.seo.seo_title, seoTitle);
  });

  // ── Имя проведения ─────────────────────────────────────────────────────────

  const entryBody = (name) => ({
    data: {
      name,
      seminar: seminar.documentId,
      startAt: '2026-11-10T07:00:00.000Z',
      endAt: '2026-11-11T15:00:00.000Z',
      city: 'Москва',
    },
  });

  test('перенос по токену полного доступа сохраняет исходное имя проведения', async () => {
      const created = ok(await call('POST', '/api/schedule-entries?status=draft', fullToken, entryBody('Н-ПК-1')), 'создание');
    const stored = await draftOf(ENTRY, created.data.documentId);
    // В теле нет поля trustedImport: доверие определяется токеном, а не телом.
    assert.equal(stored.name, 'Н-ПК-1');
  });

  test('панель с trustedImport: true в теле исходное имя не сохраняет', async () => {
    const created = ok(
      await call('POST', `/content-manager/collection-types/${ENTRY}`, adminJwt, {
        ...entryBody('Н-ПК-1').data,
        name: 'Н-ПК-1 из панели',
        trustedImport: true,
      }),
      'создание из панели',
    );
    const stored = await draftOf(ENTRY, created.data.documentId);
    assert.equal(stored.name, 'НПК-1');
  });

  for (const [who, auth] of [
    ['токен настраиваемого типа', () => customToken],
    ['запрос Content API без токена', () => null],
    ['пользователь сайта', () => siteUserJwt],
  ]) {
    test(`${who} не доверенный: имя проведения задано по правилам редактора`, async () => {
      const created = ok(
        await call('POST', '/api/schedule-entries?status=draft', auth(), entryBody(`Н-ПК-1 ${who}`)),
        `создание: ${who}`,
      );
      const stored = await draftOf(ENTRY, created.data.documentId);
      assert.equal(stored.name, 'НПК-1');
    });
  }

  test('токен только для чтения не может создать проведение: отказ 403 по правам', async () => {
    const result = await call('POST', '/api/schedule-entries?status=draft', readOnlyToken, entryBody('Н-ПК-1 read-only'));
    assert.equal(result.status, 403, `создание read-only токеном: ожидался отказ по правам 403: ${result.status} ${result.text}`);
  });

  test('токен только для чтения не может обновить семинар: отказ 403 по правам', async () => {
    const result = await call('PUT', `/api/seminars/${seminar.documentId}`, readOnlyToken, {
      data: { name: 'Подмена read-only' },
    });
    assert.equal(result.status, 403, `обновление read-only токеном: ожидался отказ по правам 403: ${result.status} ${result.text}`);
    assert.notEqual((await draftOf(SEMINAR, seminar.documentId)).name, 'Подмена read-only');
  });

  // ── Адрес семинара ─────────────────────────────────────────────────────────

  test('перенос сохраняет адрес прежнего сайта', async () => {
    const name = 'Авторский семинар-практикум «Осознание и управление своей жизнью»';
    const slug = 'osoznanie-i-upravlenie-svoej-zhiznyu';
    assert.notEqual(await slugFromName(name), slug, 'пример не различает адрес и название');
    const created = ok(await call('POST', '/api/seminars?status=draft', fullToken, {
      data: { name, slug, course_group: publishedProgram.documentId },
    }), 'создание');
    assert.equal((await draftOf(SEMINAR, created.data.documentId)).slug, slug);
  });

  test('перенос без адреса: slug создан из названия', async () => {
    const name = 'Перенос без адреса';
    const expected = await slugFromName(name);
    const created = ok(await call('POST', '/api/seminars?status=draft', fullToken, {
      data: { name, slug: '', course_group: publishedProgram.documentId },
    }), 'создание');
    assert.equal((await draftOf(SEMINAR, created.data.documentId)).slug, expected);
  });

  test('перенос без названия: slug пуст, переданный не сохранён', async () => {
    const created = ok(
      await call('POST', '/api/seminars?status=draft', fullToken, { data: { slug: 'bez-nazvaniya-perenos' } }),
      'создание черновика',
    );
    const stored = await draftOf(SEMINAR, created.data.documentId);
    assert.equal(stored.slug ?? '', '');
  });

  test('занятый адрес из переноса — отказ с адресом, ни один slug не изменился', async () => {
    const draftTaken = await app.documents(SEMINAR).create({ data: { name: 'Занятый черновиком' } });
    const publishedTaken = await createPublishedSeminar({ name: 'Занятый опубликованным' });
    for (const taken of [draftTaken.slug, publishedTaken.slug]) {
      assert.ok(taken);
      const name = `Другой семинар на ${taken}`;
      const before = await allSlugs();
      const result = await call('POST', '/api/seminars', fullToken, {
        data: { name, slug: taken, course_group: publishedProgram.documentId },
      });
      assert.ok(result.status >= 400 && result.status < 500, `занятый ${taken} принят: ${result.status} ${result.text}`);
      assert.ok(result.body?.error?.message?.includes(taken), `в ошибке не назван адрес ${taken}: ${result.text}`);
      assert.deepEqual(await allSlugs(), before);
    }
  });

  for (const bad of ['Osoznanie-Zhizn', 'bad slug', 'bad--slug', '-bad-slug', 'bad-slug-']) {
    test(`негодный адрес из переноса «${bad}» — отказ с адресом`, async () => {
      const before = await allSlugs();
      const result = await call('POST', '/api/seminars', fullToken, {
        data: { name: `Негодный адрес ${bad}`, slug: bad, course_group: publishedProgram.documentId },
      });
      assert.ok(result.status >= 400 && result.status < 500, `негодный «${bad}» принят: ${result.status} ${result.text}`);
      assert.ok(result.body?.error?.message?.includes(bad), `в ошибке не назван адрес «${bad}»: ${result.text}`);
      assert.deepEqual(await allSlugs(), before);
    });
  }

  test('повторный перенос не меняет адрес', async () => {
    const existing = await createPublishedSeminar({ name: 'Повторный перенос адреса', legacy_id: 'trust-repeat-slug' });
    ok(
      await call('PUT', `/api/seminars/${existing.documentId}`, fullToken, {
        data: { name: 'Повторный перенос адреса', slug: 'drugoj-adres-perenosa' },
      }),
      'обновление',
    );
    assert.equal((await draftOf(SEMINAR, existing.documentId)).slug, existing.slug);
  });

  test('редактор не задаёт адрес', async () => {
    const name = 'Семинар из панели с адресом';
    const expected = await slugFromName(name);
    const created = ok(
      await call('POST', `/content-manager/collection-types/${SEMINAR}`, adminJwt, {
        name,
        slug: 'proizvolnyj-adres-paneli',
      }),
      'создание из панели',
    );
    assert.equal((await draftOf(SEMINAR, created.data.documentId)).slug, expected);
  });

  test('редактор не меняет адрес', async () => {
    const existing = await app.documents(SEMINAR).create({ data: { name: 'Правка адреса в панели' } });
    ok(
      await call('PUT', `/content-manager/collection-types/${SEMINAR}/${existing.documentId}`, adminJwt, {
        name: 'Правка адреса в панели',
        slug: 'drugoj-adres-paneli',
      }),
      'правка из панели',
    );
    assert.equal((await draftOf(SEMINAR, existing.documentId)).slug, existing.slug);
  });

  test('токен с настраиваемыми правами не задаёт адрес', async () => {
    const name = 'Семинар настраиваемого токена';
    const expected = await slugFromName(name);
    const created = ok(
      await call('POST', '/api/seminars?status=draft', customToken, {
        data: { name, slug: 'adres-nastraivaemogo-tokena' },
      }),
      'создание',
    );
    assert.equal((await draftOf(SEMINAR, created.data.documentId)).slug, expected);
  });

  // ── Повторный перенос scripts/import.ts ───────────────────────────────────

  const ids = {
    neverPublished: 'trust-reimport-never-published',
    unpublished: 'trust-reimport-unpublished',
    unpublishedEntry: 'trust-reimport-entry-unpublished',
    entryOfUnpublished: 'trust-reimport-entry-of-unpublished',
    published: 'trust-reimport-published',
    publishedEntry: 'trust-reimport-entry-published',
    cityChangeEntry: 'trust-reimport-entry-city-change',
    createdSeminar: 'trust-reimport-created-seminar',
    entryOfCreatedSeminar: 'trust-reimport-entry-of-created-seminar',
  };
  let importRun;
  let fixtures;

  async function prepareReimport() {
    const seminars = app.documents(SEMINAR);
    const entries = app.documents(ENTRY);
    const dates = { timeZone: 'Europe/Moscow', startTime: null, startAt: '2026-12-01T07:00:00.000Z', endAt: '2026-12-02T15:00:00.000Z', registrationFormLink: 'https://example.org/register' };

    // Семинар без опубликованной версии: ни разу не опубликованный и снятый с публикации.
    await seminars.create({
      data: { name: 'Ни разу не опубликован', legacy_id: ids.neverPublished, description: 'прежнее' },
    });
    const unpublished = await createPublishedSeminar({
      name: 'Снят с публикации', legacy_id: ids.unpublished, description: 'прежнее',
    });
    await seminars.unpublish({ documentId: unpublished.documentId });

    // Снятое с публикации проведение опубликованного семинара.
    const host = await createPublishedSeminar({ name: 'Семинар снятого проведения' });
    const unpublishedEntry = await entries.create({
      status: 'published',
      data: { seminar: host.documentId, city: 'Прежний город', entry_status: 'active', legacy_id: ids.unpublishedEntry, ...dates },
    });
    await entries.unpublish({ documentId: unpublishedEntry.documentId });

    // Опубликованное проведение семинара, который редактор снял с публикации.
    const hidden = await createPublishedSeminar({ name: 'Снятый семинар проведения' });
    const entryOfUnpublished = await entries.create({
      status: 'published',
      data: { seminar: hidden.documentId, city: 'Прежний город', entry_status: 'active', legacy_id: ids.entryOfUnpublished, ...dates },
    });
    // Seed a legacy state that the new Document Service guard can no longer create:
    // an already-published occurrence linked to a draft-only seminar. Preserve the same
    // logical seminar relation while removing its published physical version.
    const hiddenDraft = await seminars.findOne({ documentId: hidden.documentId, status: 'draft' });
    const hiddenPublished = await seminars.findOne({ documentId: hidden.documentId, status: 'published' });
    const occurrencePublished = await app.db.query(ENTRY).findOne({
      where: { documentId: entryOfUnpublished.documentId, publishedAt: { $notNull: true } },
    });
    await app.db.query(ENTRY).update({ where: { id: occurrencePublished.id }, data: { seminar: hiddenDraft.id } });
    await app.db.query(SEMINAR).delete({ where: { id: hiddenPublished.id } });

    // Семинар, остающийся опубликованным (основное правило 1.8, не исключение).
    const published = await createPublishedSeminar({
      name: 'Остаётся опубликованным', legacy_id: ids.published, description: 'прежнее',
    });
    // Опубликованное проведение опубликованного семинара.
    const publishedEntry = await entries.create({
      status: 'published',
      data: { seminar: published.documentId, city: 'Прежний город', entry_status: 'active', legacy_id: ids.publishedEntry, ...dates },
    });

    const cityChangeEntry = await entries.create({
      status: 'published',
      data: { seminar: published.documentId, city: 'Прежний город', entry_status: 'active', legacy_id: ids.cityChangeEntry, ...dates },
    });

    // Существующее проведение нельзя переназначить на семинар, создаваемый переносом.
    const placeholderHost = await createPublishedSeminar({ name: 'Заглушка до переноса' });
    const entryOfCreatedSeminar = await entries.create({
      status: 'published',
      data: { seminar: placeholderHost.documentId, city: 'Прежний город', entry_status: 'active', legacy_id: ids.entryOfCreatedSeminar, ...dates },
    });

    fixtures = { host, hidden, entryOfUnpublished, published, publishedEntry, cityChangeEntry, entryOfCreatedSeminar, placeholderHost };

    const createdSeminarSlug = 'sozdan-v-etom-zapuske-perenosa';

    // Материал переноса: только эти записи; прочие типы пусты.
    const transfer = path.join(work, 'transfer');
    fs.mkdirSync(transfer, { recursive: true });
    for (const file of [
      'institutes.json', 'articles.json', 'video_playlists.json',
      'static_pages.json', 'news.json', 'promotions.json', 'course_groups.json',
    ]) {
      fs.writeFileSync(path.join(transfer, file), '[]');
    }
    fs.writeFileSync(path.join(transfer, 'teachers.json'), JSON.stringify([{ legacy_id: '987654', name: 'Преподаватель переноса', slug: 'trust-fixture-teacher', trait: 'teacher' }]));
    fs.writeFileSync(
      path.join(transfer, 'seminars.json'),
      JSON.stringify([
        { legacy_id: ids.neverPublished, name: 'Ни разу не опубликован', slug: 'ni-razu-ne-opublikovan', description_html: 'из повторного переноса', seo_title: 'Ни разу не опубликован', seo_description: 'Описание переноса', documents_state: 'not-issued' },
        { legacy_id: ids.unpublished, name: 'Снят с публикации', slug: unpublished.slug, description_html: 'из повторного переноса', seo_title: 'Снят с публикации', seo_description: 'Описание переноса', documents_state: 'not-issued' },
        { legacy_id: ids.published, name: 'Остаётся опубликованным', slug: published.slug, description_html: 'из повторного переноса', seo_title: 'Остаётся опубликованным', seo_description: 'Описание переноса', documents_state: 'not-issued' },
        { legacy_id: ids.createdSeminar, name: 'Создан в этом прогоне переноса', slug: createdSeminarSlug, description_html: 'из повторного переноса', seo_title: 'Создан в этом прогоне переноса', seo_description: 'Описание переноса', documents_state: 'not-issued' },
      ].map((row) => ({ ...row, course_group_legacy_id: 'trust-program', teachers: [{ legacy_id: '987654' }] }))),
    );
    // Семинаров проведений нет в seminars.json: связь ищется запросом по slug (поиск с черновиками).
    fs.writeFileSync(
      path.join(transfer, 'schedule_entries.json'),
      JSON.stringify([
        { id: ids.unpublishedEntry, name: host.name, city: { name: 'Новый город' }, seminar: { slug: host.slug }, ...dates },
        { id: ids.entryOfUnpublished, name: hidden.name, city: { name: 'Новый город' }, seminar: { slug: hidden.slug }, ...dates },
        // Legacy reimport cannot reconfirm a changed city zone; update other content here.
        { id: ids.publishedEntry, name: published.name, city: { name: 'Прежний город' }, description: 'из повторного переноса', seminar: { slug: published.slug }, ...dates },
        { id: ids.cityChangeEntry, name: published.name, city: { name: 'Новый город' }, seminar: { slug: published.slug }, ...dates },
        { id: ids.entryOfCreatedSeminar, name: 'Проведение созданного семинара', city: { name: 'Новый город' }, seminar: { slug: createdSeminarSlug }, ...dates },
      ].map((row) => ({ ...row, duration: '16 часов', teachers: [{ id: 987654 }] }))),
    );

    const bundle = bundleImporter(work);

    // Асинхронно: синхронный запуск остановил бы цикл событий, на котором отвечает этот же Strapi.
    try {
      await promisify(execFile)(process.execPath, [bundle, '--skip-media'], {
        env: { ...process.env, STRAPI_URL: base, STRAPI_API_TOKEN: fullToken },
        maxBuffer: 16 * 1024 * 1024,
      });
      assert.fail('перенос должен сообщить об ошибке смены семинара');
    } catch (error) {
      assert.equal(error.code, 1, `неожиданный сбой запуска импорта: ${error}`);
      return error.stdout + error.stderr;
    }
  }
  const reimport = () => (importRun ??= prepareReimport());
  const versions = async (uid, legacyId) => ({
    drafts: await app.documents(uid).findMany({ filters: { legacy_id: legacyId }, status: 'draft' }),
    published: await app.documents(uid).findMany({ filters: { legacy_id: legacyId }, status: 'published' }),
  });

  for (const [label, key] of [
    ['ни разу не опубликованного', 'neverPublished'],
    ['снятого с публикации', 'unpublished'],
  ]) {
    test(`повторный перенос ${label} семинара обновляет черновик и не публикует`, async () => {
      const output = await reimport();
      assert.equal(output.includes(`❌ seminars [${ids[key]}]`), false, `ошибка переноса:\n${output}`);
      const { drafts, published } = await versions(SEMINAR, ids[key]);
      assert.equal(drafts.length, 1, 'семинар с этим legacy_id не один');
      assert.equal(drafts[0].description, 'из повторного переноса');
      assert.equal(published.length, 0, 'перенос опубликовал семинар');
    });
  }

  test('повторный перенос снятого с публикации проведения', async () => {
    const output = await reimport();
    assert.equal(output.includes(`❌ schedule-entries [${ids.unpublishedEntry}]`), false, `ошибка переноса:\n${output}`);
    const { drafts, published } = await versions(ENTRY, ids.unpublishedEntry);
    assert.equal(drafts.length, 1, 'проведение с этим legacy_id не одно');
    assert.equal(drafts[0].city, 'Новый город');
    assert.equal(published.length, 0, 'перенос опубликовал проведение');
  });

  test('повторный перенос опубликованной записи (семинар) обновляет опубликованную версию', async () => {
    const output = await reimport();
    assert.equal(output.includes(`❌ seminars [${ids.published}]`), false, `ошибка переноса:\n${output}`);
    const { drafts, published } = await versions(SEMINAR, ids.published);
    assert.equal(published.length, 1, `опубликованная версия пропала:\n${output}`);
    assert.equal(published[0].description, 'из повторного переноса');
    assert.equal(drafts.length, 1);
  });

  test('повторный перенос опубликованного проведения опубликованного семинара обновляет опубликованную версию', async () => {
    const output = await reimport();
    assert.equal(output.includes(`❌ schedule-entries [${ids.publishedEntry}]`), false, `ошибка переноса:\n${output}`);
    const { published } = await versions(ENTRY, ids.publishedEntry);
    assert.equal(published.length, 1, `опубликованная версия пропала:\n${output}`);
    assert.equal(published[0].city, 'Прежний город');
    assert.equal(published[0].description, 'из повторного переноса');
    assert.equal(published[0].timeZone, 'Europe/Moscow');
  });

  test('повторный перенос не публикует смену города без подтверждения зоны', async () => {
    const output = await reimport();
    const failure = output.split('\n').find((line) => line.includes(`❌ schedule-entries [${ids.cityChangeEntry}]`));
    assert.ok(failure, `ожидался отказ смены города:\n${output}`);
    assert.match(failure, /Подтвердите часовой пояс города/);
    const { published } = await versions(ENTRY, ids.cityChangeEntry);
    assert.equal(published.length, 1, 'прежняя опубликованная версия сохраняется');
    assert.equal(published[0].documentId, fixtures.cityChangeEntry.documentId);
    assert.equal(published[0].city, 'Прежний город');
    assert.equal(published[0].timeZone, 'Europe/Moscow');
  });

  test('перенос не переназначает сохранённое проведение на созданный семинар', async () => {
    const output = await reimport();
    assert.ok(output.includes(`❌ schedule-entries [${ids.entryOfCreatedSeminar}]`), `ожидался отказ переназначения:\n${output}`);
    assert.ok(output.includes('Нельзя изменить семинар сохранённого проведения'));
    const entry = await app.documents(ENTRY).findOne({
      documentId: fixtures.entryOfCreatedSeminar.documentId, status: 'published', populate: ['seminar'],
    });
    assert.equal(entry.city, 'Прежний город');
    assert.equal(entry.seminar?.documentId, fixtures.placeholderHost.documentId);
  });

  test('опубликованное проведение неопубликованного семинара: опубликованная версия нетронута', async () => {
    const output = await reimport();
    const { drafts, published } = await versions(ENTRY, ids.entryOfUnpublished);
    assert.equal(published.length, 1, `опубликованная версия пропала:\n${output}`);
    assert.equal(published[0].city, 'Прежний город');
    assert.equal(published[0].documentId, fixtures.entryOfUnpublished.documentId);
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].city, 'Новый город');
  });

  test('поиск семинара для связи проведения учитывает черновики (задача 1.8)', async () => {
    const output = await reimport();
    const id = ids.entryOfUnpublished;
    assert.equal(output.includes(`[${id}] seminar →`), false, `семинар проведения ${id} не найден:\n${output}`);
    const draft = await app.documents(ENTRY).findOne({
      documentId: fixtures.entryOfUnpublished.documentId,
      status: 'draft',
      populate: ['seminar'],
    });
    assert.equal(draft.seminar?.documentId, fixtures.hidden.documentId);
  });
  describe('site phones in the real CMS', () => {
    const uid = 'api::page.page';
    const initial = { center_phone: '+78126465450', manager_phone: '+79810387797' };
    const edited = { center_phone: '+78125550101', manager_phone: '+79815550202' };
    const content = { title: 'Контакты под новым заголовком', body: '<p>Публичный адрес</p>', seo: { seo_title: 'Адрес', seo_description: 'Публичное описание' } };
    const numbers = (value) => Object.fromEntries(Object.keys(initial).map((field) => [field, String(value[field]).replace(/[ ()-]/g, '')]));
    const getVersion = (documentId, status) => app.documents(uid).findOne({ documentId, status, populate: ['seo'] });

    test('initial import supplies both defaults and reimport preserves editorial numbers', async () => {
      const directory = fs.mkdtempSync(path.join(work, 'phones-import-'));
      const transfer = path.join(directory, 'transfer');
      fs.mkdirSync(transfer);
      for (const type of ['institutes', 'teachers', 'articles', 'video_playlists', 'news', 'promotions', 'course_groups', 'seminars', 'schedule_entries']) {
        fs.writeFileSync(path.join(transfer, type + '.json'), '[]');
      }
      fs.writeFileSync(path.join(transfer, 'static_pages.json'), JSON.stringify([{
        title: content.title, body_html: content.body, slug: 'kontakty', legacy_id: 'kontakty', ...content.seo,
      }]));
      const bundle = bundleImporter(directory);
      const run = () => promisify(execFile)(process.execPath, [bundle, '--skip-media'], {
        env: { ...process.env, STRAPI_URL: base, STRAPI_API_TOKEN: fullToken },
      });
      const pages = app.documents(uid);
      await run();
      const published = await pages.findFirst({ status: 'published', filters: { slug: 'kontakty' } });
      assert.ok(published, 'first import must publish contacts');
      assert.deepEqual(numbers(published), initial);
      await pages.update({ documentId: published.documentId, status: 'published', data: edited });
      await run();
      assert.deepEqual(numbers(await getVersion(published.documentId, 'published')), edited);
    });

    test('ordinary draft fields survive narrow phone save and publication by strapi-editor', async () => {
      const pages = app.documents(uid);
      const stored = await pages.findFirst({ status: 'published', filters: { slug: 'kontakty' } });
      const data = { ...content, slug: 'kontakty', legacy_id: 'kontakty', ...initial };
      const { documentId } = stored
        ? await pages.update({ documentId: stored.documentId, status: 'published', data })
        : await pages.create({ status: 'published', data });
      try {
        await pages.update({ documentId, data: { body: '<p>Чужой черновик</p>', seo: { seo_title: 'Черновик', seo_description: 'Черновое описание' } } });
        const state = async () => {
          const result = await call('GET', '/admin/site-phones', editorJwt);
          assert.equal(result.status, 200);
          assert.ok(result.body?.revision, 'contacts endpoint must return its data and revision as JSON');
          return result.body;
        };
        const write = (action, revision, patch, token = editorJwt) => call(action === 'draft' ? 'PUT' : 'POST', '/admin/site-phones/' + action, token, patch, { 'if-match': '"' + revision + '"' });
        const first = await state();
        assert.deepEqual(numbers(first.published), initial);
        const excluded = await app.service('admin::role').create({ code: 'phone-observer', name: 'Observer' });
        const email = 'phone-observer@example.invalid';
        const password = 'Observer-only-password-2026';
        await app.service('admin::user').create({ email, password, firstname: 'Test', lastname: 'Observer', isActive: true, roles: [excluded.id] });
        const outsider = ok(await call('POST', '/admin/login', null, { email, password }), 'observer login').data.accessToken;
        assert.equal((await call('GET', '/admin/site-phones', outsider)).status, 403);
        for (const op of ['draft', 'publish']) {
          assert.equal((await write(op, first.revision, edited, outsider)).status, 403);
          for (const extra of [{ body: 'чужое' }, { documentId: 'another-page' }]) {
            assert.equal((await write(op, first.revision, { ...edited, ...extra })).status, 400);
          }
        }
        const permissions = ok(await call('GET', '/admin/users/me/permissions', editorJwt), 'role permissions').data;
        assert.deepEqual(permissions.filter((row) => row.subject === uid && row.action.startsWith('plugin::content-manager.explorer.')), []);
        ok(await write('draft', first.revision, { center_phone: edited.center_phone }), 'save center');
        assert.deepEqual(numbers(await getVersion(documentId, 'draft')), { ...initial, center_phone: edited.center_phone });
        assert.deepEqual(numbers(await getVersion(documentId, 'published')), initial);
        ok(await write('draft', (await state()).revision, { manager_phone: edited.manager_phone }), 'stage independent mobile draft');
        const draft = await state();
        ok(await write('publish', draft.revision, { center_phone: edited.center_phone }), 'publish center');
        assert.deepEqual(numbers(await getVersion(documentId, 'published')), { ...initial, center_phone: edited.center_phone });
        assert.deepEqual(numbers(await getVersion(documentId, 'draft')), edited);
        assert.equal((await write('publish', first.revision, { center_phone: initial.center_phone })).status, 409);
        const current = await state();
        ok(await write('publish', current.revision, { manager_phone: edited.manager_phone }), 'publish mobile');
        const invalid = await write('publish', (await state()).revision, { center_phone: '8 (812) 555-01-01' });
        assert.equal(invalid.status, 400);
        assert.match(invalid.text, /центр|center_phone/i);
        for (const status of ['draft', 'published']) {
          const version = await getVersion(documentId, status);
          assert.deepEqual(numbers(version), edited);
          assert.equal(version.body, status === 'draft' ? '<p>Чужой черновик</p>' : content.body);
          assert.equal(version.seo.seo_title, status === 'draft' ? 'Черновик' : content.seo.seo_title);
          assert.equal(version.seo.seo_description, status === 'draft' ? 'Черновое описание' : content.seo.seo_description);
        }
        await pages.update({ documentId, data: { manager_phone: null } });
        await assert.rejects(pages.publish({ documentId }), /менеджер|manager_phone/i);
        assert.deepEqual(numbers(await getVersion(documentId, 'published')), edited);
      } finally { await pages.delete({ documentId }); }
    });

    test('another Page cannot receive phone fields on create or partial update', async () => {
      const pages = app.documents(uid);
      const data = { ...content, slug: 'ordinary-page', legacy_id: 'ordinary-page' };
      await assert.rejects(pages.create({ data: { ...data, center_phone: edited.center_phone } }));
      const { documentId } = await pages.create({ status: 'published', data });
      await assert.rejects(pages.update({ documentId, data: { manager_phone: edited.manager_phone } }));
      assert.equal((await getVersion(documentId, 'published')).manager_phone ?? null, null);
    });
  });
});
