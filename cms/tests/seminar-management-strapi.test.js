import { seedLegacyContentAdmin } from './legacy-content-admin.test.fixture.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
const loadCommonjs = createRequire(import.meta.url);
const cmsRoot = path.join(import.meta.dirname, '..');
const dbFile = path.join(os.tmpdir(), `ikpk-seminar-management-${process.pid}.db`);
const validCourseGroupPublicationFields = {
  description: 'Описание программы для теста',
  seo: {
    seo_title: 'Программа подготовки',
    seo_description: 'Описание образовательной программы для сайта',
  },
};
const validSeminarPublicationFields = {
  description: 'Описание семинара для теста',
  seo: {
    seo_title: 'Семинар подготовки',
    seo_description: 'Описание семинара для сайта',
  },
  documents_state: 'not-issued',
};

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

describe('семинары в собранном Strapi', { timeout: 360000 }, () => {
  /** @type {import('@strapi/strapi').Core.Strapi} */
  let app;
  let base;
  let token;
  let publishedInstitute;
  let publishedProgram;

  before(async () => {
    const [major] = process.versions.node.split('.').map(Number);
    assert.ok(
      major >= 20 && major <= 24,
      `сборка CMS проверяется на Node из engines (>=20 <=24), сейчас ${process.version}`,
    );

    // Refresh JSON schemas too; the incremental cache may otherwise leave a
    // stale schema in dist from another artifact/build test.
    execFileSync(path.join(cmsRoot, 'node_modules/.bin/tsc'), ['--pretty', 'false', '--incremental', 'false'], {
      cwd: cmsRoot,
      stdio: 'inherit',
    });
    const rulesPath = path.join(cmsRoot, 'dist/src/seminar-management/rules.js');
    assert.equal(fs.existsSync(rulesPath), true);
    const loaded = loadCommonjs(path.join(cmsRoot, 'dist/src/index.js'));
    assert.equal(typeof loaded.default.register, 'function');

    process.env.NODE_ENV = 'development';
    process.env.JWT_SECRET = 'review-only-users-permissions-jwt';
    process.env.HOST = '127.0.0.1';
    process.env.PORT = String(await freePort());
    process.env.APP_KEYS = 'review-test-one,review-test-two';
    process.env.ADMIN_JWT_SECRET = 'review-only-admin-jwt';
    process.env.API_TOKEN_SALT = 'review-only-api-token';
    process.env.TRANSFER_TOKEN_SALT = 'review-only-transfer-token';
    process.env.ENCRYPTION_KEY = 'review-only-encryption';
    process.env.DATABASE_CLIENT = 'sqlite';
    process.env.DATABASE_FILENAME = dbFile;
    process.env.STRAPI_TELEMETRY_DISABLED = 'true';
    delete process.env.IKPK_ENABLE_CAPTURE_TOKEN_BOOTSTRAP;
    delete process.env.CMS_TOKEN;
    delete process.env.CONTENT_ADMIN_EMAIL;
    delete process.env.CONTENT_ADMIN_PASSWORD;

    fs.mkdirSync(path.join(cmsRoot, 'public/uploads'), { recursive: true });
    const { createStrapi } = loadCommonjs('@strapi/strapi');
    app = createStrapi({ appDir: cmsRoot, distDir: path.join(cmsRoot, 'dist') });
    await app.load();
    await seedLegacyContentAdmin(app);
    assert.ok(!process.env.CMS_TOKEN, 'обычный запуск не должен выдавать токен съёма');
    assert.equal(Boolean(await app.service('admin::api-token').getByName('site-refresh-capture')), false,
      'обычный запуск не должен сохранять токен съёма');
    // В development Strapi сам открывает админку в браузере разработчика при каждом запуске.
    app.config.set('admin.autoOpen', false);
    await app.listen();
    base = `http://127.0.0.1:${process.env.PORT}`;

    const role = await app.service('admin::role').findOne({ code: 'content-admin' });
    assert.equal(role.code, 'content-admin');
    assert.notEqual(role.code, 'strapi-super-admin');
    const email = `probe-${Date.now()}@example.invalid`;
    const password = 'Review-only-test-password-274';
    await app.service('admin::user').create({
      email,
      firstname: 'Probe',
      lastname: 'Review',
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
    assert.equal(typeof token, 'string');

    publishedInstitute = await app.documents('api::institute.institute').create({
      status: 'published',
      data: {
        name: 'Институт для теста',
        slug: 'institut-dlya-testa',
        legacy_id: 'institut-dlya-testa',
        description: 'Описание института для теста',
        order: 1,
        seo: { seo_title: 'Институт для теста', seo_description: 'Описание для поиска' },
      },
    });
    publishedProgram = await app.documents('api::course-group.course-group').create({
      status: 'published',
      data: {
        name: 'Программа для теста',
        slug: 'programma-dlya-testa',
        legacy_id: 'programma-dlya-testa',
        ...validCourseGroupPublicationFields,
        institute: publishedInstitute.documentId,
      },
    });
  });

  after(async () => {
    if (app) await app.destroy();
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      fs.rmSync(dbFile + suffix, { force: true });
    }
  });

  test('форма создания семинара видит поля, а не только код роли', async () => {
    const contentTypes = app.plugin('content-manager').service('content-types');
    const configuration = await contentTypes.findConfiguration(app.contentType('api::seminar.seminar'));
    assert.match(configuration.metadatas.course_group.edit.description, /Для публикации выберите опубликованную программу/);
    const response = await fetch(`${base}/admin/users/me/permissions`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    const rows = body.data;
    const fieldsOf = (action, subject) => {
      const matches = rows.filter((row) => row.action === action && row.subject === subject);
      assert.equal(matches.length, 1, `${action} ${subject}`);
      return matches[0].properties?.fields ?? [];
    };
    const createFields = fieldsOf(
      'plugin::content-manager.explorer.create',
      'api::seminar.seminar',
    );
    for (const field of ['name', 'slug', 'description', 'course_group', 'teachers', 'seo.seo_title']) {
      assert.ok(createFields.includes(field), `create seminar missing ${field}`);
    }
    assert.deepEqual(
      fieldsOf('plugin::content-manager.explorer.read', 'api::seminar.seminar'),
      createFields,
    );
    assert.deepEqual(
      fieldsOf('plugin::content-manager.explorer.update', 'api::seminar.seminar'),
      createFields,
    );
    assert.equal(
      rows.some(
        (row) =>
          row.action === 'plugin::content-manager.explorer.publish' &&
          row.subject === 'api::seminar.seminar',
      ),
      true,
    );
    const entryFields = fieldsOf(
      'plugin::content-manager.explorer.create',
      'api::schedule-entry.schedule-entry',
    );
    for (const field of ['seminar', 'startAt', 'endAt', 'city']) {
      assert.ok(entryFields.includes(field), `create entry missing ${field}`);
    }
    assert.equal(
      rows.some(
        (row) =>
          row.action === 'plugin::content-manager.explorer.create' &&
          row.subject === 'api::course-group.course-group',
      ),
      false,
    );
    assert.ok(
      fieldsOf('plugin::content-manager.explorer.read', 'api::teacher.teacher').includes('name'),
    );
  });

  // Найдено при приёмке 07.10.2026: «мой семинар» не находил «Мой семинар Новый». Поиск админки
  // на SQLite — `поле LIKE ? ESCAPE '\\'`, а встроенный LIKE не различает регистр только у латиницы.
  test('поиск в админке не зависит от регистра кириллицы', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const cyrillic = await seminars.create({ data: { name: 'Мой семинар Поиска' } });
    const latin = await seminars.create({ data: { name: 'Latin Search Probe' } });
    const found = async (query) => {
      const response = await fetch(
        `${base}/content-manager/collection-types/api::seminar.seminar?_q=${encodeURIComponent(query)}&page=1&pageSize=100`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      return body.results.map((row) => row.documentId);
    };
    assert.ok((await found('мой семинар поиска')).includes(cyrillic.documentId), 'строчные');
    assert.ok((await found('МОЙ СЕМИНАР ПОИСКА')).includes(cyrillic.documentId), 'прописные');
    assert.ok((await found('latin search')).includes(latin.documentId), 'латиница');
    assert.equal((await found('latin search')).includes(cyrillic.documentId), false, 'LIKE совпал со всем подряд');
  });

  test('черновик без программы сохраняется, публикация сообщает о недостающей связи', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const draft = await seminars.create({ data: { name: 'Пока без программы' } });
    assert.equal(draft.publishedAt ?? null, null);

    await assert.rejects(
      () => seminars.publish({ documentId: draft.documentId }),
      /Выберите опубликованную программу перед публикацией семинара/,
    );
    await assert.rejects(
      () => seminars.create({ status: 'published', data: { name: 'Без программы сразу' } }),
      /Выберите опубликованную программу перед публикацией семинара/,
    );
    await assert.rejects(
      () => seminars.create({
        status: 'published',
        data: {
          name: 'Подмена пустой связью',
          course_group: { set: [], connect: [publishedProgram.documentId] },
        },
      }),
      /Выберите опубликованную программу перед публикацией семинара/,
    );
    const unpublished = await app.documents('api::course-group.course-group').create({
      data: { name: 'Неопубликованная программа', slug: 'neopublikovannaya-programma' },
    });
    await assert.rejects(
      () => seminars.create({
        status: 'published',
        data: {
          name: 'Противоречивые идентификаторы',
          course_group: { id: publishedProgram.id, documentId: unpublished.documentId },
        },
      }),
      /Выберите опубликованную программу перед публикацией семинара/,
    );
    const stillDraft = await seminars.findOne({ documentId: draft.documentId, status: 'published' });
    assert.equal(stillDraft, null);
  });

  test('полный payload публикации сохраняет неизменные поля формата, но блокирует их изменение', async () => {
    const superAdminRole = await app.service('admin::role').findOne({ code: 'strapi-super-admin' });
    const email = `format-fields-${process.pid}@example.invalid`;
    const password = 'Format-fields-test-password-2026';
    await app.service('admin::user').create({
      email,
      firstname: 'Format',
      lastname: 'Fields',
      password,
      isActive: true,
      preferedLanguage: 'ru',
      roles: [superAdminRole.id],
    });
    const login = await fetch(`${base}/admin/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const loginBody = await login.json();
    assert.equal(login.status, 200, JSON.stringify(loginBody));
    const superAdminToken = loginBody.data.accessToken;
    const request = async (method, url, data) => {
      const response = await fetch(`${base}${url}`, {
        method,
        headers: { authorization: `Bearer ${superAdminToken}`, 'content-type': 'application/json' },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
      const text = await response.text();
      return { response, body: text ? JSON.parse(text) : null };
    };
    const uid = 'api::seminar.seminar';
    const created = await request('POST', `/content-manager/collection-types/${uid}`, {
      name: 'Полный payload неизменного формата',
      description: 'Исходное описание',
      content_format: 'structured',
      content_section_anchors: null,
      course_group: { connect: [{ documentId: publishedProgram.documentId }] },
      documents_state: 'not-issued',
      duration: '24 часа',
    });
    assert.equal(created.response.status, 201, JSON.stringify(created.body));
    const documentId = created.body.data.documentId;
    const seminars = app.documents(uid);
    const draft = await seminars.findOne({ documentId, status: 'draft' });
    assert.equal(draft.content_format, 'structured', 'новый семинар получает структурированный формат');
    assert.equal(draft.content_section_anchors ?? null, null, 'у нового семинара anchors хранятся как null');

    // Content Manager's publish endpoint updates the draft from the form body, then publishes it.
    const publishPath = `/content-manager/collection-types/${uid}/${documentId}/actions/publish`;
    const published = await request('POST', publishPath, {
      name: draft.name,
      description: 'Новое описание из полного payload админки',
      content_format: 'structured',
      content_section_anchors: null,
      course_group: { connect: [{ documentId: publishedProgram.documentId }] },
      documents_state: 'not-issued',
      duration: '24 часа',
    });
    assert.equal(published.response.status, 200, JSON.stringify(published.body));
    assert.equal(published.body.data.description, 'Новое описание из полного payload админки');
    assert.equal(published.body.data.content_format, 'structured');
    assert.equal(published.body.data.content_section_anchors ?? null, null);

    for (const data of [
      { content_format: 'legacy' },
      { content_section_anchors: {} },
    ]) {
      const result = await request('PUT', `/content-manager/collection-types/${uid}/${documentId}`, data);
      assert.equal(result.response.status, 400, JSON.stringify(result.body));
      assert.match(JSON.stringify(result.body), /Формат содержимого меняется только при переносе данных/);
    }

    const finalDraft = await seminars.findOne({ documentId, status: 'draft' });
    assert.equal(finalDraft.content_format, 'structured', 'отклонённая смена формата не записалась');
    assert.equal(finalDraft.content_section_anchors ?? null, null, 'отклонённые anchors не записались');
    const finalPublished = await seminars.findOne({ documentId, status: 'published' });
    assert.ok(finalPublished?.publishedAt, 'опубликованный seminar должен сохраниться после отказа в изменении формата');
  });

  test('семинар публикуется только со связанной опубликованной программой сайта', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const programs = app.documents('api::course-group.course-group');
    const program = await programs.create({
      data: {
        name: 'Программа-черновик',
        slug: 'programma-chernovik',
        legacy_id: 'programma-chernovik',
        ...validCourseGroupPublicationFields,
        institute: publishedInstitute.documentId,
      },
    });
    const seminar = await seminars.create({
      data: {
        name: 'Ждёт программу',
        ...validSeminarPublicationFields,
        course_group: program.documentId,
      },
    });
    await assert.rejects(
      () => seminars.publish({ documentId: seminar.documentId }),
      /Выберите опубликованную программу перед публикацией семинара/,
    );
    await programs.publish({ documentId: program.documentId });
    const publishedProgramRecord = await programs.findOne({
      documentId: program.documentId,
      status: 'published',
    });
    assert.ok(publishedProgramRecord?.publishedAt, 'программа должна быть опубликована до семинара');
    await seminars.publish({ documentId: seminar.documentId });
    const published = await seminars.findOne({
      documentId: seminar.documentId,
      status: 'published',
      populate: ['course_group'],
    });
    assert.ok(published?.publishedAt, 'семинар должен быть опубликован');
    assert.equal(published.course_group.documentId, program.documentId);
    await seminars.update({
      documentId: seminar.documentId,
      status: 'published',
      data: { duration: '3 дня', course_group: { connect: [], disconnect: [] } },
    });
    await assert.rejects(
      () => seminars.update({
        documentId: seminar.documentId,
        status: 'published',
        data: { course_group: { set: [] } },
      }),
      /Выберите опубликованную программу перед публикацией семинара/,
    );

    const noSiteId = await programs.create({
      status: 'published',
      data: {
        name: 'Без идентификатора сайта',
        slug: 'bez-identifikatora-sayta',
        institute: publishedInstitute.documentId,
        ...validCourseGroupPublicationFields,
      },
    });
    await assert.rejects(
      () => seminars.create({
        status: 'published',
        data: {
          name: 'Не попадёт на сайт',
          ...validSeminarPublicationFields,
          course_group: noSiteId.documentId,
        },
      }),
      /нет идентификатора для сайта/,
    );

    await assert.rejects(
      () => programs.create({
        status: 'published',
        data: {
          name: 'Без института',
          slug: 'bez-instituta',
          legacy_id: 'bez-instituta',
          ...validCourseGroupPublicationFields,
        },
      }),
      /не заполнены обязательные поля: institute/,
    );
    const matchingIds = await seminars.create({
      status: 'published',
      data: {
        name: 'Совпадающие идентификаторы',
        ...validSeminarPublicationFields,
        course_group: { id: publishedProgram.id, documentId: publishedProgram.documentId },
      },
    });
    assert.ok(matchingIds.publishedAt);
  });

  test('время сохраняется отдельно, очищается и смена города требует подтверждения зоны', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const teacher = await app.documents('api::teacher.teacher').create({ status: 'published', data: {
      name: 'Часовой преподаватель', slug: 'clock-teacher', legacy_id: 'clock-teacher', trait: 'teacher',
    } });
    const seminar = await seminars.create({ data: { name: 'Часовой семинар', teachers: [teacher.documentId] } });
    const draft = await entries.create({ data: { seminar: seminar.documentId, startAt: '2026-12-01T00:00:00+03:00',
      endAt: '2026-12-01T17:45:00+03:00', city: 'Москва', isOnline: false, startTime: '00:00',
      timeZone: 'Europe/Moscow', registrationFormLink: 'https://example.org/register', teachers: [teacher.documentId] } });
    const originalDate = draft.startAt, originalEnd = draft.endAt;
    assert.equal(draft.startTime, '00:00');
    await entries.update({ documentId: draft.documentId, data: { startTime: null } });
    const reopened = await entries.findOne({ documentId: draft.documentId });
    assert.equal(reopened.startTime, null);
    assert.equal(reopened.startAt, originalDate);
    assert.equal(reopened.endAt, originalEnd);
    await entries.update({ documentId: draft.documentId, data: { city: 'Екатеринбург' } });
    const changed = await entries.findOne({ documentId: draft.documentId });
    assert.equal(changed.timeZone, null);
    await assert.rejects(() => entries.publish({ documentId: draft.documentId }), /Подтвердите часовой пояс/);
    await entries.update({ documentId: draft.documentId, data: { timeZone: 'Asia/Yekaterinburg', startTime: '19:00' } });
    await entries.publish({ documentId: draft.documentId });
    const published = await entries.findOne({ documentId: draft.documentId, status: 'published' });
    assert.equal(published.startTime, '19:00');
    assert.equal(published.timeZone, 'Asia/Yekaterinburg');
    assert.equal(published.startAt, originalDate);
    assert.equal(published.endAt, originalEnd);
    await entries.update({ documentId: draft.documentId, data: { isOnline: true } });
    const onlineDraft = await entries.findOne({ documentId: draft.documentId });
    assert.equal(onlineDraft.timeZone, null, 'switching format cannot silently confirm Moscow');
    assert.equal(onlineDraft.startTime, '19:00');
    await assert.rejects(() => entries.publish({ documentId: draft.documentId }), /Подтвердите часовой пояс/);
    await assert.rejects(() => entries.update({ documentId: draft.documentId, data: { timeZone: 'Europe/Moscow' } }), /Подтвердите время/);
    await entries.update({ documentId: draft.documentId, data: { timeZone: 'Europe/Moscow', startTime: '19:00' } });
    await entries.publish({ documentId: draft.documentId });
    const onlinePublished = await entries.findOne({ documentId: draft.documentId, status: 'published' });
    assert.equal(onlinePublished.timeZone, 'Europe/Moscow');
    assert.equal(onlinePublished.startTime, '19:00');

  });

  test('список выбора по HTTP не содержит чужое проведение', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const seminarA = await seminars.create({ data: { name: 'Семинар A' } });
    const seminarB = await seminars.create({ data: { name: 'Семинар B' } });
    const foreign = await entries.create({
      data: { seminar: seminarB.documentId, startAt: '2026-04-01T00:00:00.000Z', city: 'Казань' },
    });

    const response = await fetch(
      `${base}/content-manager/relations/api::seminar.seminar/schedule_entries?id=${seminarA.documentId}&page=1&pageSize=100`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    const ids = body.results.map((row) => row.documentId);
    assert.equal(ids.includes(foreign.documentId), false);
  });

  test('массив и числовой id не переносят чужое проведение', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const seminarA = await seminars.create({ data: { name: 'Источник' } });
    const seminarB = await seminars.create({ data: { name: 'Получатель' } });
    const entry = await entries.create({ data: { seminar: seminarA.documentId } });

    await assert.rejects(
      () => seminars.update({ documentId: seminarB.documentId, data: { schedule_entries: [entry.documentId] } }),
      /семинар/i,
    );
    await assert.rejects(
      () =>
        seminars.update({
          documentId: seminarB.documentId,
          data: { schedule_entries: { connect: [{ id: entry.id }] } },
        }),
      /семинар/i,
    );
    await assert.rejects(
      () =>
        seminars.update({
          documentId: seminarB.documentId,
          data: { schedule_entries: { connect: [String(entry.id)] } },
        }),
      /семинар/i,
    );
    const kept = await entries.findOne({ documentId: entry.documentId, populate: ['seminar'] });
    assert.equal(kept.seminar.documentId, seminarA.documentId);
  });

  test('публикация через create и клонирование не обходят правила', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const teacher = await app.documents('api::teacher.teacher').create({
      status: 'published', data: { name: 'Для публикации', slug: 'dlya-publikatsii', legacy_id: 'dlya-publikatsii', trait: 'teacher' },
    });
    const seminar = await seminars.create({ data: { name: 'Для клона', teachers: [teacher.documentId] } });
    const entry = await entries.create({ data: { seminar: seminar.documentId, city: 'Омск', timeZone: 'Asia/Omsk' } });

    await assert.rejects(
      () =>
        entries.create({
          status: 'published',
          data: { startAt: '2026-05-10T00:00:00.000Z', endAt: '2026-05-09T00:00:00.000Z' },
        }),
      /семинар/i,
    );
    const leaked = await app.db.query('api::schedule-entry.schedule-entry').findMany({
      where: { endAt: '2026-05-09T00:00:00.000Z', publishedAt: { $notNull: true } },
    });
    assert.equal(leaked.length, 0);

    const draft = await entries.create({ data: { seminar: seminar.documentId, startAt: '2026-06-01T00:00:00.000Z' } });
    assert.equal(draft.publishedAt ?? null, null);

    const cloned = await entries.clone({ documentId: entry.documentId, data: { name: 'Arbitrary forged name' } });
    assert.equal(cloned.entries[0].name, 'Для клона');

    const role = await app.service('admin::role').findOne({ code: 'content-admin' });
    const user = await app.db.query('admin::user').findOne({
      where: { preferedLanguage: 'ru' },
      populate: ['roles'],
    });
    const ability = await app.service('admin::permission').engine.generateUserAbility(user);
    const ctx = {
      state: { userAbility: ability, user },
      params: { model: 'api::schedule-entry.schedule-entry', sourceId: entry.documentId },
      request: { body: { name: 'Forged via content-admin clone' } },
      query: {},
      forbidden() {
        throw new Error('forbidden');
      },
      notFound() {
        throw new Error('notFound');
      },
    };
    await app.plugin('content-manager').controller('collection-types').clone(ctx);
    assert.notEqual(ctx.body.data.name, 'Forged via content-admin clone');
    assert.equal(ctx.body.data.name, 'Для клона');
    assert.equal(role.code, 'content-admin');

    const publishedSeminar = await seminars.create({
      status: 'published',
      data: { name: 'Опубликованный', ...validSeminarPublicationFields, course_group: publishedProgram.documentId, teachers: [teacher.documentId] },
    });
    const registrationData = {
      seminar: publishedSeminar.documentId, city: 'Москва', timeZone: 'Europe/Moscow', duration: '24 часа',
      startAt: '2026-07-01T00:00:00.000Z', endAt: '2026-07-02T00:00:00.000Z',
      price: 500, teachers: [teacher.documentId],
    };
    const withoutLink = await entries.create({ data: registrationData });
    await assert.rejects(() => entries.publish({ documentId: withoutLink.documentId }), /ссылку на регистрацию/i);
    await assert.rejects(() => entries.create({ status: 'published', data: registrationData }), /ссылку на регистрацию/i);
    await entries.update({ documentId: withoutLink.documentId, data: { registrationFormLink: 'https://example.org/register' } });
    await entries.publish({ documentId: withoutLink.documentId });
    await assert.rejects(() => entries.update({
      documentId: withoutLink.documentId, status: 'published', data: { registrationFormLink: ' ' },
    }), /ссылку на регистрацию/i);
    const published = await entries.create({
      status: 'published',
      data: {
        seminar: publishedSeminar.documentId,
        startAt: '2026-07-01T00:00:00.000Z',
        endAt: '2026-07-02T00:00:00.000Z',
        city: 'Москва', timeZone: 'Europe/Moscow',
        entry_status: 'active',
        duration: '24 часа', price: 500, teachers: [teacher.documentId], registrationFormLink: 'https://example.org/register',
      },
    });
    const beforeRemoval = await entries.findOne({
      documentId: published.documentId,
      status: 'published',
      populate: ['seminar'],
    });
    assert.equal(beforeRemoval.seminar.documentId, publishedSeminar.documentId);
    for (const seminarPayload of [
      { set: [] },
      [],
      { disconnect: [publishedSeminar.documentId], connect: [] },
    ]) {
      await assert.rejects(
        () =>
          entries.update({
            documentId: published.documentId,
            status: 'published',
            data: { seminar: seminarPayload },
          }),
        /семинар/i,
      );
    }
    const stillPublished = await entries.findOne({
      documentId: published.documentId,
      status: 'published',
      populate: ['seminar'],
    });
    assert.equal(stillPublished.seminar.documentId, publishedSeminar.documentId);
    assert.ok(stillPublished.publishedAt);

    const source = await seminars.create({
      status: 'published',
      data: { name: 'Семинар А', ...validSeminarPublicationFields, course_group: publishedProgram.documentId, teachers: [teacher.documentId] },
    });
    const target = await seminars.create({
      status: 'published',
      data: { name: 'Семинар Б', ...validSeminarPublicationFields, course_group: publishedProgram.documentId, teachers: [teacher.documentId] },
    });
    const reassignment = [
      ['numericString', () => String(target.id)],
      ['numericObject', () => ({ connect: [{ id: target.id }] })],
      ['numericArray', () => [target.id]],
      ['numericSet', () => ({ set: [{ id: target.id }] })],
      ['numericConnectString', () => ({ connect: [String(target.id)] })],
      ['numericPositional', () => ({ id: target.id })],
    ];
    for (const [, payload] of reassignment) {
      const row = await entries.create({
        status: 'published',
        data: {
          seminar: source.documentId,
          startAt: '2026-08-01T00:00:00.000Z',
          endAt: '2026-08-02T00:00:00.000Z',
          city: 'Москва', timeZone: 'Europe/Moscow',
          entry_status: 'active',
          duration: '24 часа', price: 500, teachers: [teacher.documentId], registrationFormLink: 'https://example.org/register',
        },
      });
      assert.equal(row.name, 'Семинар А');
      await assert.rejects(() => entries.update({
        documentId: row.documentId,
        status: 'published',
        data: { seminar: payload() },
      }), /семинар/i);
      const keptRow = await entries.findOne({
        documentId: row.documentId,
        status: 'published',
        populate: ['seminar'],
      });
      assert.equal(keptRow.seminar.documentId, source.documentId);
      assert.equal(keptRow.name, 'Семинар А');
    }
    const unnamed = await seminars.create({ data: { name: '' } });
    const stays = await entries.create({
      status: 'published',
      data: {
        seminar: source.documentId,
        startAt: '2026-08-03T00:00:00.000Z',
        endAt: '2026-08-04T00:00:00.000Z',
        city: 'Москва', timeZone: 'Europe/Moscow',
        entry_status: 'active',
        duration: '24 часа', price: 500, teachers: [teacher.documentId], registrationFormLink: 'https://example.org/register',
      },
    });
    await assert.rejects(
      () =>
        entries.update({
          documentId: stays.documentId,
          status: 'published',
          data: { seminar: String(unnamed.id) },
        }),
      /семинар/i,
    );
    const kept = await entries.findOne({
      documentId: stays.documentId,
      status: 'published',
      populate: ['seminar'],
    });
    assert.equal(kept.seminar.documentId, source.documentId);
    assert.equal(kept.name, 'Семинар А');

    const other = await seminars.create({ data: { name: 'Чужой' } });
    const foreign = await entries.create({ data: { seminar: other.documentId } });
    await assert.rejects(
      () =>
        seminars.clone({
          documentId: seminar.documentId,
          data: {
            name: 'Клон',
            slug: `klon-${Date.now()}`,
            schedule_entries: { connect: [foreign.documentId] },
          },
        }),
      /семинар/i,
    );
    const foreignAfter = await entries.findOne({ documentId: foreign.documentId, populate: ['seminar'] });
    assert.equal(foreignAfter.seminar.documentId, other.documentId);
  });

  test('пустая подпись прежней строки заполняется без смены имени', async () => {
    const created = await app.db.query('api::schedule-entry.schedule-entry').create({
      data: {
        documentId: `legacy-${Date.now()}`,
        name: 'Н-ПК-1',
        startAt: '2026-03-12T00:00:00.000Z',
        city: 'Москва', timeZone: 'Europe/Moscow',
        admin_label: null,
        publishedAt: null,
      },
    });
    const { backfillAdminLabels } = loadCommonjs(path.join(cmsRoot, 'dist/src/seminar-management/documents.js'));
    await backfillAdminLabels(app);
    const stored = await app.db.query('api::schedule-entry.schedule-entry').findOne({ where: { id: created.id } });
    assert.equal(stored.name, 'Н-ПК-1');
    assert.equal(stored.admin_label, '12 марта 2026 · Москва');
  });

  test('подпись проведения берёт день редактора и не сдвигает его в Москву', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const seminar = await seminars.create({ data: { name: `Зоны ${Date.now()}` } });
    const created = await entries.create({
      data: {
        seminar: seminar.documentId,
        startAt: '2026-11-01T23:30:00+02:00',
        endAt: '2026-11-02T01:00:00+02:00',
        city: 'Никосия',
        entry_status: 'active',
      },
    });
    assert.equal(created.admin_label, '1 ноября 2026 · Никосия');
    const kept = await entries.update({
      documentId: created.documentId,
      data: { city: 'Ларнака', startAt: '2026-11-01T21:30:00.000Z' },
    });
    assert.equal(kept.admin_label, '1 ноября 2026 · Ларнака');
    const midnight = await entries.create({
      data: {
        seminar: seminar.documentId,
        startAt: '2026-10-01T00:00:00+03:00',
        endAt: '2026-10-01T10:00:00+03:00',
        city: 'Москва', timeZone: 'Europe/Moscow',
        entry_status: 'active',
      },
    });
    assert.equal(midnight.admin_label, '1 октября 2026 · Москва');
  });

  test('съём читает тип, закрытый для публичной роли', async () => {
    process.env.IKPK_ENABLE_CAPTURE_TOKEN_BOOTSTRAP = '1';
    const { bootstrapCaptureTokenForRehearsal } = loadCommonjs(
      path.join(cmsRoot, 'dist/src/seminar-management/capture-token.js'),
    );
    await bootstrapCaptureTokenForRehearsal(app);
    delete process.env.IKPK_ENABLE_CAPTURE_TOKEN_BOOTSTRAP;

    const action = 'api::institute.institute.find';
    const permissions = app.db.query('plugin::users-permissions.permission');
    const rows = await permissions.findMany({ where: { action } });
    for (const row of rows) {
      await permissions.delete({ where: { id: row.id } });
    }
    const anon = await fetch(`${base}/api/institutes?status=published&pagination[pageSize]=1`);
    assert.equal(anon.status, 403);
    assert.equal(typeof process.env.CMS_TOKEN, 'string');
    assert.ok(process.env.CMS_TOKEN.length > 20);
    const authed = await fetch(`${base}/api/institutes?status=published&pagination[pageSize]=1`, {
      headers: { Authorization: `Bearer ${process.env.CMS_TOKEN}` },
    });
    assert.equal(authed.status, 200);
    const body = await authed.json();
    assert.ok(Array.isArray(body.data));
    const kept = createHash('sha256').update(process.env.CMS_TOKEN).digest('hex');
    process.env.IKPK_ENABLE_CAPTURE_TOKEN_BOOTSTRAP = '1';
    await bootstrapCaptureTokenForRehearsal(app);
    delete process.env.IKPK_ENABLE_CAPTURE_TOKEN_BOOTSTRAP;
    assert.equal(createHash('sha256').update(process.env.CMS_TOKEN).digest('hex'), kept);
  });

  test('bootstrap persists the exact editor_label overlay through Strapi updateConfiguration', async () => {
    const uid = 'api::course-group.course-group';
    const key = `plugin_content_manager_configuration_content_types::${uid}`;
    const contentType = app.contentType(uid);
    const service = app.plugin('content-manager').service('content-types');
    const source = await service.findConfiguration(contentType);
    assert.ok(source.metadatas.editor_label?.edit && source.metadatas.editor_label?.list,
      'the compiled Strapi schema should expose persisted edit and list metadata');

    source.metadatas.editor_label.customBootstrapProbe = 'preserve-metadata';
    source.metadatas.editor_label.edit.customBootstrapProbe = { preserve: true };
    source.metadatas.editor_label.list.customBootstrapProbe = ['preserve'];
    await service.updateConfiguration(contentType, source);
    const persistedSource = await service.findConfiguration(contentType);
    assert.equal(persistedSource.metadatas.editor_label.customBootstrapProbe, 'preserve-metadata');
    assert.deepEqual(persistedSource.metadatas.editor_label.edit.customBootstrapProbe, { preserve: true });
    assert.deepEqual(persistedSource.metadatas.editor_label.list.customBootstrapProbe, ['preserve']);

    const { applyEditorForms } = loadCommonjs(path.join(cmsRoot, 'dist/src/seminar-management/forms.js'));
    await applyEditorForms(app);
    const actual = await service.findConfiguration(contentType);
    const expected = structuredClone(persistedSource);
    expected.metadatas.editor_label.edit = {
      ...expected.metadatas.editor_label.edit,
      label: 'editor_label', visible: false, editable: false,
    };
    expected.metadatas.editor_label.list = {
      ...expected.metadatas.editor_label.list, label: 'editor_label',
    };
    assert.deepEqual(actual, expected,
      'the actual Strapi bootstrap must persist its full overlay and retain all other configuration');

    const rows = await app.db.connection('strapi_core_store_settings').select('value').where({ key });
    assert.equal(rows.length, 1, 'the result must be saved in the real core-store row');
    assert.deepEqual(JSON.parse(rows[0].value), actual);
  });
});
