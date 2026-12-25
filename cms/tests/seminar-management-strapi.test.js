import { seedLegacyContentAdmin } from './legacy-content-admin.test.fixture.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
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
    const seminar = await seminars.create({ status: 'published', data: {
      name: 'Часовой семинар', slug: 'chasovoy-seminar-integrity', ...validSeminarPublicationFields,
      course_group: publishedProgram.documentId, teachers: [teacher.documentId],
    } });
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

  test('обратное изменение связей сообщает конкретные проведения и считает документы один раз', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const teacher = await app.documents('api::teacher.teacher').create({
      status: 'published',
      data: { name: 'Преподаватель обратных блокеров', slug: 'teacher-reverse-guard-labels', legacy_id: 'teacher-reverse-guard-labels', trait: 'teacher' },
    });
    const seminar = await seminars.create({
      status: 'published',
      data: { name: 'Семинар с обратными блокерами', slug: 'seminar-reverse-guard-labels',
        ...validSeminarPublicationFields, course_group: publishedProgram.documentId, teachers: [teacher.documentId] },
    });
    const publishedEntry = await entries.create({
      status: 'published',
      data: { seminar: seminar.documentId, startAt: '2026-07-20T00:00:00.000Z', endAt: '2026-07-20T17:00:00.000Z',
        city: 'Москва', timeZone: 'Europe/Moscow', isFree: true, price: 0, entry_status: 'active',
        registrationFormLink: 'https://example.org/register', teachers: [teacher.documentId] },
    });
    const draftEntry = await entries.create({
      data: { seminar: seminar.documentId, startAt: '2026-07-21T00:00:00.000Z', endAt: '2026-07-21T17:00:00.000Z',
        city: 'Казань' },
    });
    const expectRefusal = (error, expectedCount, records) => {
      assert.match(error.message, /Нельзя .*изменить список|Нельзя отсоединить/i);
      assert.match(error.message, new RegExp(`затронутых документов ${expectedCount}`));
      for (const record of records) {
        assert.ok(error.message.includes(record.admin_label), `refusal identifies ${record.admin_label}`);
        assert.ok(error.message.includes(record.documentId), `refusal includes stable ID ${record.documentId}`);
      }
      assert.match(error.message, /откройте|удалите|проведени/i);
    };
    const captureRefusal = async (operation) => {
      let refusal;
      await assert.rejects(operation, (error) => { refusal = error; return true; });
      return refusal;
    };

    const disconnectError = await captureRefusal(() => seminars.update({
      documentId: seminar.documentId,
      data: { schedule_entries: { disconnect: [draftEntry.documentId] } },
    }));
    expectRefusal(disconnectError, 1, [draftEntry]);

    const setError = await captureRefusal(() => seminars.update({
      documentId: seminar.documentId,
      data: { schedule_entries: { set: [] } },
    }));
    expectRefusal(setError, 2, [publishedEntry, draftEntry]);
    assert.match(setError.message, /есть опубликованная версия/);
    assert.match(setError.message, /черновик/);
    const savedPublished = await entries.findOne({ documentId: publishedEntry.documentId, status: 'published', populate: ['seminar'] });
    const savedDraft = await entries.findOne({ documentId: draftEntry.documentId, status: 'draft', populate: ['seminar'] });
    assert.equal(savedPublished.seminar?.documentId, seminar.documentId);
    assert.equal(savedDraft.seminar?.documentId, seminar.documentId);
  });

  test('черновое редактирование обратной связи не переносит опубликованное проведение на черновик семинара', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const teacher = await app.documents('api::teacher.teacher').create({
      status: 'published',
      data: { name: 'Преподаватель обратной связи', slug: 'teacher-inverse-version-guard', legacy_id: 'teacher-inverse-version-guard', trait: 'teacher' },
    });
    const seminar = await seminars.create({
      status: 'published',
      data: { name: 'Семинар обратной связи', slug: 'seminar-inverse-version-guard',
        ...validSeminarPublicationFields, course_group: publishedProgram.documentId, teachers: [teacher.documentId] },
    });
    const occurrence = await entries.create({
      status: 'published',
      data: { seminar: seminar.documentId, startAt: '2026-07-10T00:00:00.000Z',
        endAt: '2026-07-10T17:00:00.000Z', city: 'Москва', timeZone: 'Europe/Moscow',
        isFree: true, price: 0, entry_status: 'active', registrationFormLink: 'https://example.org/register',
        teachers: [teacher.documentId] },
    });
    const seminarVersions = await app.db.query('api::seminar.seminar').findMany({
      where: { documentId: seminar.documentId },
    });
    const publishedSeminar = seminarVersions.find((row) => row.publishedAt != null);
    const occurrenceVersions = await app.db.query('api::schedule-entry.schedule-entry').findMany({
      where: { documentId: occurrence.documentId },
    });
    const publishedOccurrence = occurrenceVersions.find((row) => row.publishedAt != null);
    const draftOccurrence = occurrenceVersions.find((row) => row.publishedAt == null);

    await assert.rejects(
      () => seminars.update({ documentId: seminar.documentId, data: { schedule_entries: { set: [{ id: publishedOccurrence.id }] } } }),
      /ID опубликованной версии/i,
    );

    const [savedDraft, savedPublished] = await Promise.all([
      app.db.query('api::schedule-entry.schedule-entry').findOne({ where: { id: draftOccurrence.id }, populate: ['seminar'] }),
      app.db.query('api::schedule-entry.schedule-entry').findOne({ where: { id: publishedOccurrence.id }, populate: ['seminar'] }),
    ]);
    assert.equal(savedDraft.seminar?.documentId, seminar.documentId);
    const draftSeminar = seminarVersions.find((row) => row.publishedAt == null);
    assert.equal(savedDraft.seminar?.id, draftSeminar.id, 'draft occurrence must remain linked to draft seminar row');
    assert.equal(savedPublished.seminar?.id, publishedSeminar.id, 'published occurrence must remain linked to published seminar row');
  });

  test('discardDraft сохраняет draft occurrence связь с новым draft seminar и unpublish route', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const seminar = await seminars.create({
      status: 'published',
      data: { name: 'Семинар discardDraft', slug: 'seminar-discard-draft-link',
        ...validSeminarPublicationFields, course_group: publishedProgram.documentId },
    });
    const occurrence = await entries.create({ data: { seminar: seminar.documentId, city: 'Москва' } });
    await seminars.discardDraft({ documentId: seminar.documentId });
    const refreshedSeminar = await seminars.findOne({ documentId: seminar.documentId, status: 'draft' });
    const refreshedOccurrence = await app.db.query('api::schedule-entry.schedule-entry').findOne({
      where: { id: occurrence.id }, populate: ['seminar'],
    });
    assert.equal(refreshedOccurrence.seminar?.documentId, seminar.documentId);
    assert.equal(refreshedOccurrence.seminar?.id, refreshedSeminar.id, 'draft occurrence must target the replacement draft row');

    const routeSeminar = await seminars.create({
      status: 'published',
      data: { name: 'Семинар unpublish discardDraft', slug: 'seminar-unpublish-discard-draft-link',
        ...validSeminarPublicationFields, course_group: publishedProgram.documentId },
    });
    const routeOccurrence = await entries.create({ data: { seminar: routeSeminar.documentId, city: 'Казань' } });
    const superAdminRole = await app.service('admin::role').findOne({ code: 'strapi-super-admin' });
    const email = `seminar-discard-draft-${process.pid}@example.invalid`;
    const password = 'Seminar-discard-draft-test-2026';
    await app.service('admin::user').create({
      email, firstname: 'Discard', lastname: 'Draft', password, isActive: true,
      preferedLanguage: 'ru', roles: [superAdminRole.id],
    });
    const login = await fetch(`${base}/admin/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const loginBody = await login.json();
    assert.equal(login.status, 200, JSON.stringify(loginBody));
    const response = await fetch(`${base}/content-manager/collection-types/api::seminar.seminar/${routeSeminar.documentId}/actions/unpublish`, {
      method: 'POST',
      headers: { authorization: `Bearer ${loginBody.data.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ discardDraft: true }),
    });
    const responseText = await response.text();
    assert.equal(response.status, 200, responseText);
    const routeSeminarAfter = await seminars.findOne({ documentId: routeSeminar.documentId, status: 'draft' });
    const routeOccurrenceAfter = await app.db.query('api::schedule-entry.schedule-entry').findOne({
      where: { id: routeOccurrence.id }, populate: ['seminar'],
    });
    assert.equal(routeOccurrenceAfter.seminar?.documentId, routeSeminar.documentId);
    assert.equal(routeOccurrenceAfter.seminar?.id, routeSeminarAfter.id);
    assert.equal(await seminars.findOne({ documentId: routeSeminar.documentId, status: 'published' }), null);
  });

  test('numeric draft seminar id publishes occurrence against published seminar row', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const teacher = await app.documents('api::teacher.teacher').create({
      status: 'published',
      data: { name: 'Преподаватель прямой связи', slug: 'teacher-forward-version-guard', legacy_id: 'teacher-forward-version-guard', trait: 'teacher' },
    });
    const seminar = await seminars.create({
      status: 'published',
      data: { name: 'Семинар прямой связи', slug: 'seminar-forward-version-guard',
        ...validSeminarPublicationFields, course_group: publishedProgram.documentId, teachers: [teacher.documentId] },
    });
    const draftSeminar = await seminars.findOne({ documentId: seminar.documentId, status: 'draft' });
    const publishedSeminar = await seminars.findOne({ documentId: seminar.documentId, status: 'published' });
    const dates = { startAt: '2026-07-11T00:00:00.000Z', endAt: '2026-07-11T17:00:00.000Z',
      city: 'Москва', timeZone: 'Europe/Moscow', isFree: true, price: 0, entry_status: 'active',
      registrationFormLink: 'https://example.org/register', teachers: [teacher.documentId] };
    const created = await entries.create({ status: 'published', data: { seminar: { id: draftSeminar.id }, ...dates } });
    const createdPublished = await app.db.query('api::schedule-entry.schedule-entry').findOne({
      where: { documentId: created.documentId, publishedAt: { $notNull: true } }, populate: ['seminar'],
    });
    assert.equal(createdPublished.seminar?.id, publishedSeminar.id);

    const updated = await entries.create({ data: { seminar: seminar.documentId, ...dates, startAt: '2026-07-12T00:00:00.000Z', endAt: '2026-07-12T17:00:00.000Z' } });
    await entries.update({ documentId: updated.documentId, status: 'published', data: { seminar: { id: draftSeminar.id } } });
    const updatedPublished = await app.db.query('api::schedule-entry.schedule-entry').findOne({
      where: { documentId: updated.documentId, publishedAt: { $notNull: true } }, populate: ['seminar'],
    });
    assert.equal(updatedPublished.seminar?.id, publishedSeminar.id);
  });

  test('связанные проведения блокируют удаление и снятие семинара с публикации', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const teacher = await app.documents('api::teacher.teacher').create({
      status: 'published',
      data: { name: 'Преподаватель для проверки связей', slug: 'teacher-link-integrity', legacy_id: 'teacher-link-integrity', trait: 'teacher' },
    });
    const seminar = await seminars.create({
      status: 'published',
      data: {
        name: 'Семинар с проведением для удаления',
        slug: 'seminar-s-provedeniem-dlya-udaleniya',
        ...validSeminarPublicationFields,
        course_group: publishedProgram.documentId,
        teachers: [teacher.documentId],
      },
    });
    const entry = await entries.create({
      status: 'published',
      data: {
        seminar: seminar.documentId,
        startAt: '2026-07-01T00:00:00.000Z',
        endAt: '2026-07-01T17:00:00.000Z',
        city: 'Москва',
        timeZone: 'Europe/Moscow',
        isFree: true,
        price: 0,
        entry_status: 'active',
        registrationFormLink: 'https://example.org/register',
        teachers: [teacher.documentId],
      },
    });

    await assert.rejects(
      () => seminars.delete({ documentId: seminar.documentId }),
      (error) => /связанных проведений 1/i.test(error.message) && error.message.includes(entry.admin_label),
    );
    await assert.rejects(
      () => seminars.unpublish({ documentId: seminar.documentId }),
      (error) => /сначала снимите связанные проведения с публикации/i.test(error.message) && error.message.includes(entry.admin_label),
    );
    await assert.rejects(
      () => seminars.update({ documentId: seminar.documentId, data: { schedule_entries: { set: [] } } }),
      (error) => /затронутых документов 1/i.test(error.message) &&
        error.message.includes(entry.admin_label) && error.message.includes(entry.documentId),
    );

    assert.ok(await seminars.findOne({ documentId: seminar.documentId, status: 'published' }));
    assert.ok(await entries.findOne({ documentId: entry.documentId }));
  });

  test('публикация проведения требует опубликованный семинар, но повторная публикация семинара совместима', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const teacher = await app.documents('api::teacher.teacher').create({
      status: 'published',
      data: { name: 'Преподаватель чернового семинара', slug: 'teacher-draft-seminar', legacy_id: 'teacher-draft-seminar', trait: 'teacher' },
    });
    const seminar = await seminars.create({
      data: { name: 'Черновой семинар для публикации', ...validSeminarPublicationFields,
        course_group: publishedProgram.documentId, teachers: [teacher.documentId] },
    });
    const occurrence = await entries.create({
      data: { seminar: seminar.documentId, startAt: '2026-08-01T00:00:00.000Z',
        endAt: '2026-08-01T17:00:00.000Z', city: 'Москва', timeZone: 'Europe/Moscow',
        isFree: true, price: 0, entry_status: 'active', registrationFormLink: 'https://example.org/register',
        teachers: [teacher.documentId] },
    });

    await assert.rejects(() => entries.publish({ documentId: occurrence.documentId }), /сначала опубликуйте связанный семинар/i);
    await assert.rejects(() => entries.create({
      status: 'published',
      data: { seminar: seminar.documentId, startAt: '2026-08-02T00:00:00.000Z',
        endAt: '2026-08-02T17:00:00.000Z', city: 'Москва', timeZone: 'Europe/Moscow',
        isFree: true, price: 0, entry_status: 'active', registrationFormLink: 'https://example.org/register',
        teachers: [teacher.documentId] },
    }), /сначала опубликуйте связанный семинар/i);
    assert.equal(await entries.findOne({ documentId: occurrence.documentId, status: 'published' }), null);
    await seminars.publish({ documentId: seminar.documentId });
    await seminars.publish({ documentId: seminar.documentId });
    await entries.publish({ documentId: occurrence.documentId });
    assert.ok(await entries.findOne({ documentId: occurrence.documentId, status: 'published' }));
  });

  test('повторная публикация семинара сохраняет черновое проведение с raw-связью на старую published-строку', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const seminar = await seminars.create({
      status: 'published',
      data: { name: 'Повторная публикация с черновым проведением', slug: 'seminar-repeat-publish-raw-occurrence',
        ...validSeminarPublicationFields, course_group: publishedProgram.documentId },
    });
    const oldPublishedSeminar = await seminars.findOne({ documentId: seminar.documentId, status: 'published' });
    const draftSeminar = await seminars.findOne({ documentId: seminar.documentId, status: 'draft' });
    const occurrence = await entries.create({
      data: { seminar: seminar.documentId, city: 'Самара' },
    });
    await app.db.query('api::schedule-entry.schedule-entry').update({
      where: { id: occurrence.id }, data: { seminar: oldPublishedSeminar.id },
    });
    const before = await app.db.query('api::schedule-entry.schedule-entry').findOne({
      where: { id: occurrence.id }, populate: ['seminar'],
    });
    assert.equal(before.seminar.id, oldPublishedSeminar.id);

    await seminars.publish({ documentId: seminar.documentId });
    const afterExplicitPublish = await app.db.query('api::schedule-entry.schedule-entry').findOne({
      where: { id: occurrence.id }, populate: ['seminar'],
    });
    assert.equal(afterExplicitPublish.seminar?.documentId, seminar.documentId);
    assert.equal(afterExplicitPublish.seminar?.id, draftSeminar.id, 'explicit publish keeps the draft occurrence on the draft seminar row');

    await seminars.update({ documentId: seminar.documentId, status: 'published', data: { duration: 'Повторная публикация' } });
    const afterInlinePublish = await app.db.query('api::schedule-entry.schedule-entry').findOne({
      where: { id: occurrence.id }, populate: ['seminar'],
    });
    assert.equal(afterInlinePublish.seminar?.documentId, seminar.documentId);
    assert.equal(afterInlinePublish.seminar?.id, draftSeminar.id, 'inline repeat publish keeps the draft occurrence on the draft seminar row');
  });

  test('publish rejects a published-only legacy seminar without deleting its published row', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const seminar = await seminars.create({
      status: 'published',
      data: { name: 'Опубликованный семинар без черновика', slug: 'seminar-published-only-legacy',
        ...validSeminarPublicationFields, course_group: publishedProgram.documentId },
    });
    const before = await app.db.query('api::seminar.seminar').findOne({
      where: { documentId: seminar.documentId, publishedAt: { $notNull: true } },
    });
    const draft = await app.db.query('api::seminar.seminar').findOne({
      where: { documentId: seminar.documentId, publishedAt: { $null: true } },
    });
    await app.db.query('api::seminar.seminar').delete({ where: { id: draft.id } });

    await assert.rejects(() => seminars.publish({ documentId: seminar.documentId }), /без черновой версии/i);
    await assert.rejects(
      () => seminars.update({ documentId: seminar.documentId, status: 'published', data: { duration: 'Повтор без черновика' } }),
      /без черновой версии/i,
    );
    const after = await app.db.query('api::seminar.seminar').findOne({ where: { id: before.id } });
    assert.ok(after, 'refused repeat publish must preserve existing published seminar row');
  });

  test('inline draft update восстанавливает связь published-only legacy occurrence', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const teacher = await app.documents('api::teacher.teacher').create({
      status: 'published',
      data: { name: 'Преподаватель legacy проведения', slug: 'teacher-legacy-occurrence-update', legacy_id: 'teacher-legacy-occurrence-update', trait: 'teacher' },
    });
    const seminar = await seminars.create({
      status: 'published',
      data: { name: 'Семинар legacy проведения', slug: 'seminar-legacy-occurrence-update',
        ...validSeminarPublicationFields, course_group: publishedProgram.documentId, teachers: [teacher.documentId] },
    });
    const occurrence = await entries.create({
      status: 'published',
      data: { seminar: seminar.documentId, startAt: '2026-07-14T00:00:00.000Z', endAt: '2026-07-14T17:00:00.000Z',
        city: 'Москва', timeZone: 'Europe/Moscow', isFree: true, price: 0, entry_status: 'active',
        registrationFormLink: 'https://example.org/register', teachers: [teacher.documentId] },
    });
    const draft = await app.db.query('api::schedule-entry.schedule-entry').findOne({
      where: { documentId: occurrence.documentId, publishedAt: { $null: true } },
    });
    await app.db.query('api::schedule-entry.schedule-entry').delete({ where: { id: draft.id } });

    await entries.update({ documentId: occurrence.documentId, status: 'draft', data: { city: 'Казань' } });
    const restoredDraft = await app.db.query('api::schedule-entry.schedule-entry').findOne({
      where: { documentId: occurrence.documentId, publishedAt: { $null: true } }, populate: ['seminar'],
    });
    assert.equal(restoredDraft.seminar?.documentId, seminar.documentId);

    const noOpOccurrence = await entries.create({
      status: 'published',
      data: { seminar: seminar.documentId, startAt: '2026-07-15T00:00:00.000Z', endAt: '2026-07-15T17:00:00.000Z',
        city: 'Москва', timeZone: 'Europe/Moscow', isFree: true, price: 0, entry_status: 'active',
        registrationFormLink: 'https://example.org/register', teachers: [teacher.documentId] },
    });
    const noOpDraft = await app.db.query('api::schedule-entry.schedule-entry').findOne({
      where: { documentId: noOpOccurrence.documentId, publishedAt: { $null: true } },
    });
    await app.db.query('api::schedule-entry.schedule-entry').delete({ where: { id: noOpDraft.id } });
    await entries.update({
      documentId: noOpOccurrence.documentId,
      status: 'draft',
      data: { city: 'Казань', seminar: { connect: [], disconnect: [] } },
    });
    const restoredNoOpDraft = await app.db.query('api::schedule-entry.schedule-entry').findOne({
      where: { documentId: noOpOccurrence.documentId, publishedAt: { $null: true } }, populate: ['seminar'],
    });
    assert.equal(restoredNoOpDraft.seminar?.documentId, seminar.documentId);
  });

  test('publish rejects a published-only occurrence without deleting its published row', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const teacher = await app.documents('api::teacher.teacher').create({
      status: 'published',
      data: { name: 'Преподаватель без черновика', slug: 'teacher-no-entry-draft', legacy_id: 'teacher-no-entry-draft', trait: 'teacher' },
    });
    const seminar = await seminars.create({
      status: 'published',
      data: { name: 'Семинар для публикации без черновика', slug: 'seminar-no-entry-draft',
        ...validSeminarPublicationFields, course_group: publishedProgram.documentId, teachers: [teacher.documentId] },
    });
    const occurrence = await entries.create({
      status: 'published',
      data: { seminar: seminar.documentId, startAt: '2026-07-13T00:00:00.000Z', endAt: '2026-07-13T17:00:00.000Z',
        city: 'Москва', timeZone: 'Europe/Moscow', isFree: true, price: 0, entry_status: 'active',
        registrationFormLink: 'https://example.org/register', teachers: [teacher.documentId] },
    });
    const before = await app.db.query('api::schedule-entry.schedule-entry').findOne({
      where: { documentId: occurrence.documentId, publishedAt: { $notNull: true } },
    });
    const draft = await app.db.query('api::schedule-entry.schedule-entry').findOne({
      where: { documentId: occurrence.documentId, publishedAt: { $null: true } },
    });
    await app.db.query('api::schedule-entry.schedule-entry').delete({ where: { id: draft.id } });

    await assert.rejects(() => entries.publish({ documentId: occurrence.documentId }), /без черновой версии/i);
    const after = await app.db.query('api::schedule-entry.schedule-entry').findOne({
      where: { id: before.id },
    });
    assert.ok(after, 'refused publish must preserve existing published occurrence row');
  });

  test('unpublish rejects published-only legacy seminar and occurrence rows without deleting them', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const teacher = await app.documents('api::teacher.teacher').create({
      status: 'published',
      data: { name: 'Преподаватель legacy unpublish', slug: 'teacher-legacy-unpublish-only', legacy_id: 'teacher-legacy-unpublish-only', trait: 'teacher' },
    });
    const seminar = await seminars.create({
      status: 'published',
      data: { name: 'Семинар без черновика для unpublish', slug: 'seminar-unpublish-published-only',
        ...validSeminarPublicationFields, course_group: publishedProgram.documentId, teachers: [teacher.documentId] },
    });
    const seminarDraft = await app.db.query('api::seminar.seminar').findOne({
      where: { documentId: seminar.documentId, publishedAt: { $null: true } },
    });
    const publishedSeminarRow = await app.db.query('api::seminar.seminar').findOne({
      where: { documentId: seminar.documentId, publishedAt: { $notNull: true } },
    });
    await app.db.query('api::seminar.seminar').delete({ where: { id: seminarDraft.id } });

    await assert.rejects(
      () => seminars.unpublish({ documentId: seminar.documentId }),
      (error) => /черновик/i.test(error.message) && /Сбросить черновик/i.test(error.message),
    );
    assert.ok(await app.db.query('api::seminar.seminar').findOne({ where: { id: publishedSeminarRow.id } }));

    await seminars.discardDraft({ documentId: seminar.documentId });
    await seminars.unpublish({ documentId: seminar.documentId });
    assert.equal(await seminars.findOne({ documentId: seminar.documentId, status: 'published' }), null,
      'ordinary unpublish remains available after an editable draft exists');

    const orphanSeminar = await seminars.create({
      status: 'published',
      data: { name: 'Семинар для orphan unpublish', slug: 'seminar-for-orphan-unpublish',
        ...validSeminarPublicationFields, course_group: publishedProgram.documentId, teachers: [teacher.documentId] },
    });
    const orphan = await entries.create({
      status: 'published',
      data: { seminar: orphanSeminar.documentId, startAt: '2026-07-22T00:00:00.000Z', endAt: '2026-07-22T17:00:00.000Z',
        city: 'Москва', timeZone: 'Europe/Moscow', isFree: true, price: 0, entry_status: 'active',
        registrationFormLink: 'https://example.org/register', teachers: [teacher.documentId] },
    });
    const publishedOccurrenceRow = await app.db.query('api::schedule-entry.schedule-entry').findOne({
      where: { documentId: orphan.documentId, publishedAt: { $notNull: true } },
    });
    const occurrenceDraft = await app.db.query('api::schedule-entry.schedule-entry').findOne({
      where: { documentId: orphan.documentId, publishedAt: { $null: true } },
    });
    await app.db.query('api::schedule-entry.schedule-entry').update({ where: { id: publishedOccurrenceRow.id }, data: { seminar: null } });
    await app.db.query('api::schedule-entry.schedule-entry').delete({ where: { id: occurrenceDraft.id } });

    await assert.rejects(
      () => entries.unpublish({ documentId: orphan.documentId }),
      (error) => /черновик/i.test(error.message) && /Сбросить черновик/i.test(error.message),
    );
    const stillPublished = await app.db.query('api::schedule-entry.schedule-entry').findOne({ where: { id: publishedOccurrenceRow.id } });
    assert.ok(stillPublished, 'refused orphan unpublish preserves its only published row');
    await entries.discardDraft({ documentId: orphan.documentId });
    await entries.unpublish({ documentId: orphan.documentId });
    assert.equal(await entries.findOne({ documentId: orphan.documentId, status: 'published' }), null,
      'orphan can be safely unpublished once an editable draft copy exists');
    const editableOrphan = await entries.findOne({ documentId: orphan.documentId, status: 'draft' });
    assert.ok(editableOrphan, 'the draft copy remains available for repair after unpublishing');
  });

  test('сохранение существующего проведения не пропускает потерянную связь с семинаром', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const seminar = await seminars.create({ data: { name: 'Семинар для проверки потери связи' } });
    const occurrence = await entries.create({ data: { seminar: seminar.documentId, city: 'Москва' } });
    await app.db.query('api::schedule-entry.schedule-entry').update({
      where: { id: occurrence.id },
      data: { seminar: null },
    });

    await assert.rejects(
      () => entries.update({ documentId: occurrence.documentId, data: { city: 'Казань' } }),
      /(семинар.*не найден|существующий семинар)/i,
    );
    assert.equal((await entries.findOne({ documentId: occurrence.documentId })).city, 'Москва');
  });

  test('снятие семинара при конкурирующей публикации проведения не создаёт опубликованную связь без семинара', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const teacher = await app.documents('api::teacher.teacher').create({
      status: 'published',
      data: { name: 'Преподаватель гонки', slug: 'teacher-race-seminar', legacy_id: 'teacher-race-seminar', trait: 'teacher' },
    });
    const seminar = await seminars.create({
      status: 'published',
      data: { name: 'Семинар для гонки', slug: 'seminar-race-integrity', ...validSeminarPublicationFields,
        course_group: publishedProgram.documentId, teachers: [teacher.documentId] },
    });
    const occurrence = await entries.create({
      data: { seminar: seminar.documentId, startAt: '2026-09-01T00:00:00.000Z',
        endAt: '2026-09-01T17:00:00.000Z', city: 'Москва', timeZone: 'Europe/Moscow',
        isFree: true, price: 0, entry_status: 'active', registrationFormLink: 'https://example.org/register',
        teachers: [teacher.documentId] },
    });

    const race = await Promise.allSettled([
      entries.publish({ documentId: occurrence.documentId }),
      seminars.unpublish({ documentId: seminar.documentId }),
    ]);
    const failures = race.filter((result) => result.status === 'rejected');
    assert.ok(failures.length > 0, 'одна из взаимоисключающих операций должна отклониться');
    assert.ok(failures.every((result) => /сначала|нельзя|повторите/i.test(result.reason?.message ?? '')),
      JSON.stringify(failures.map((result) => result.reason?.message)));

    const [publishedSeminar, publishedOccurrence] = await Promise.all([
      seminars.findOne({ documentId: seminar.documentId, status: 'published' }),
      entries.findOne({ documentId: occurrence.documentId, status: 'published' }),
    ]);
    assert.ok(!publishedOccurrence || publishedSeminar, 'конкурирующие действия оставили опубликованное проведение без семинара');
  });

  test('черновое проведение сохраняет связь после снятия семинара, а bulk routes откатывают пачку при блокере', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const safe = await seminars.create({
      status: 'published',
      data: { name: 'Семинар для штатного снятия', slug: 'seminar-safe-unpublish-integrity',
        ...validSeminarPublicationFields, course_group: publishedProgram.documentId },
    });
    const draftEntry = await entries.create({
      data: { seminar: safe.documentId, startAt: '2026-10-01T00:00:00.000Z', city: 'Казань' },
    });
    await seminars.unpublish({ documentId: safe.documentId });
    assert.ok(await seminars.findOne({ documentId: safe.documentId }));
    assert.equal((await entries.findOne({ documentId: draftEntry.documentId, populate: ['seminar'] })).seminar.documentId,
      safe.documentId, 'черновик сохранил логическую связь с семинаром');

    const blocked = await seminars.create({
      status: 'published',
      data: { name: 'Семинар для bulk блокера', slug: 'seminar-bulk-blocker-integrity',
        ...validSeminarPublicationFields, course_group: publishedProgram.documentId },
    });
    await entries.create({ data: { seminar: blocked.documentId, startAt: '2026-10-02T00:00:00.000Z', city: 'Омск' } });
    const superAdminRole = await app.service('admin::role').findOne({ code: 'strapi-super-admin' });
    const email = `seminar-integrity-bulk-${process.pid}@example.invalid`;
    const password = randomBytes(32).toString('base64url');
    await app.service('admin::user').create({
      email, firstname: 'Bulk', lastname: 'Integrity', password, isActive: true,
      preferedLanguage: 'ru', roles: [superAdminRole.id],
    });
    const login = await fetch(`${base}/admin/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const loginBody = await login.json();
    assert.equal(login.status, 200, JSON.stringify(loginBody));
    const superAdminToken = loginBody.data.accessToken;
    const bulkAction = async (action, documentIds) => {
      const response = await fetch(`${base}/content-manager/collection-types/api::seminar.seminar/actions/${action}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${superAdminToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ documentIds }),
      });
      const text = await response.text();
      const body = text ? JSON.parse(text) : null;
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.match(JSON.stringify(body), /связанных проведений 1/i);
      assert.match(JSON.stringify(body), /Нельзя (?:удалить семинар|снять семинар с публикации) «[^»]+» \(ID [^)]+\)/);
      return body;
    };
    await bulkAction('bulkDelete', [safe.documentId, blocked.documentId]);
    assert.ok(await seminars.findOne({ documentId: safe.documentId }), 'предшествующее удаление пачки откатилось');
    assert.ok(await seminars.findOne({ documentId: blocked.documentId }), 'заблокированный семинар сохранился');

    const teacher = await app.documents('api::teacher.teacher').create({
      status: 'published',
      data: { name: 'Преподаватель bulk снятия', slug: 'teacher-bulk-unpublish-integrity', legacy_id: 'teacher-bulk-unpublish-integrity', trait: 'teacher' },
    });
    const safePublished = await seminars.create({
      status: 'published',
      data: { name: 'Семинар для bulk снятия', slug: 'seminar-safe-bulk-unpublish-integrity',
        ...validSeminarPublicationFields, course_group: publishedProgram.documentId },
    });
    const blockedPublished = await seminars.create({
      status: 'published',
      data: { name: 'Семинар с проведением для bulk снятия', slug: 'seminar-blocked-bulk-unpublish-integrity',
        ...validSeminarPublicationFields, course_group: publishedProgram.documentId, teachers: [teacher.documentId] },
    });
    const publishedOccurrence = await entries.create({
      status: 'published',
      data: { seminar: blockedPublished.documentId, startAt: '2026-10-03T00:00:00.000Z',
        endAt: '2026-10-03T17:00:00.000Z', city: 'Москва', timeZone: 'Europe/Moscow',
        isFree: true, price: 0, entry_status: 'active', registrationFormLink: 'https://example.org/register',
        teachers: [teacher.documentId] },
    });
    await bulkAction('bulkUnpublish', [safePublished.documentId, blockedPublished.documentId]);
    assert.ok(await seminars.findOne({ documentId: safePublished.documentId, status: 'published' }), 'bulk rollback сохранил безопасный семинар');
    assert.ok(await seminars.findOne({ documentId: blockedPublished.documentId, status: 'published' }), 'bulk rollback сохранил блокированный семинар');
    assert.ok(await entries.findOne({ documentId: publishedOccurrence.documentId, status: 'published' }), 'bulk rollback сохранил проведение');
  });

  test('черновое проведение, связанное с физической опубликованной версией, сохраняет документ при снятии семинара', async () => {
    const seminars = app.documents('api::seminar.seminar');
    const entries = app.documents('api::schedule-entry.schedule-entry');
    const seminar = await seminars.create({
      status: 'published',
      data: { name: 'Физическая версия семинара', slug: 'physical-seminar-version-integrity',
        ...validSeminarPublicationFields, course_group: publishedProgram.documentId },
    });
    const publishedVersion = await seminars.findOne({ documentId: seminar.documentId, status: 'published' });
    const entry = await entries.create({
      data: { seminar: seminar.documentId, startAt: '2026-11-01T00:00:00.000Z', city: 'Самара' },
    });
    await app.db.query('api::schedule-entry.schedule-entry').update({
      where: { id: entry.id }, data: { seminar: publishedVersion.id },
    });
    const before = await app.db.query('api::schedule-entry.schedule-entry').findOne({
      where: { id: entry.id }, populate: ['seminar'],
    });
    assert.equal(before.seminar.id, publishedVersion.id, 'числовой id сохраняет ссылку на конкретную опубликованную строку');

    await seminars.unpublish({ documentId: seminar.documentId });

    const after = await app.db.query('api::schedule-entry.schedule-entry').findOne({
      where: { id: entry.id }, populate: ['seminar'],
    });
    assert.equal(after.seminar?.documentId, seminar.documentId, 'логическая связь пережила удаление опубликованной строки');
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
