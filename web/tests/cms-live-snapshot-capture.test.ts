// Тесты по утверждённой спеке change `cms-live-snapshot-capture`
// (`openspec/changes/cms-live-snapshot-capture/specs/cms-content-source/spec.md`).
//
// КРАСНЫЕ ПО ЗАМЫСЛУ: живого захвата нет вовсе — `web/scripts/capture-content-snapshot.ts:40`,
// `copyPinned();` вызывается безусловно. Соответствия полей как данных нет, отметки
// происхождения нет.
//
// Три требования, восемь сценариев. Соответствие «сценарий → тест» — в отчёте сессии.

import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { contentFingerprint, type SnapshotContent } from '../scripts/lib/content-snapshot';
import { unknownRecordFields, FIELD_MAP } from '../scripts/lib/content-field-map';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseFragment } from 'parse5';
import sharp from 'sharp';
import { assertSitePhoneOutput, editorialPhone, organizationSlug } from './helpers/site-phone-output';
import { cleanBodyHtml } from '../src/lib/data';
import {
  SNAPSHOT_ORIGIN_FIELD,
  STUB_DEFAULT_PAGE_SIZE,
  type CmsSchema,
  type CmsStub,
  type FieldMapEntry,
  type RequiredFieldGroup,
  type StubCollection,
  closedPortUrl,
  contractModule,
  fieldMapModule,
  pinnedSnapshot,
  readSchema,
  runCapture,
  startCmsStub,
  WEB_ROOT,
} from './helpers/cms-live-snapshot-capture-contract';

// ─────────────────────────────────────────────────────── данные заглушки

const media = (n: number): Record<string, unknown> => ({
  id: n,
  documentId: `media-${n}`,
  name: `img-${n}.webp`,
  url: `/uploads/img-${n}.webp`,
  ext: '.webp',
  mime: 'image/webp',
  hash: `img_${n}`,
});
const seo = (name: string): Record<string, unknown> => ({
  id: 1,
  seo_title: `${name} — заголовок страницы`,
  seo_description: `${name} — описание страницы`,
  og_title: null,
  og_description: null,
  og_image: null,
  noindex: false,
});

/**
 * Ключ записи: `slug` и `legacy_id` НАМЕРЕННО совпадают. Спека не предписывает, по какому из
 * них соответствие свяжет записи, и тест не вправе это предписывать: при совпадении значений
 * связь разрешается при любом законном выборе, и проверка остаётся про потерю записей, а не
 * про вкус реализации.
 */
const key = (prefix: string, n: number): string => `${prefix}-${String(n).padStart(3, '0')}`;

const ref = (prefix: string, n: number, name: string): Record<string, unknown> => ({
  id: n,
  documentId: `${prefix}-doc-${n}`,
  name,
  slug: key(prefix, n),
  legacy_id: key(prefix, n),
});

const base = (prefix: string, n: number, name: string): Record<string, unknown> => ({
  id: n,
  documentId: `${prefix}-doc-${n}`,
  name,
  slug: key(prefix, n),
  legacy_id: key(prefix, n),
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-02-01T00:00:00.000Z',
  publishedAt: '2026-02-01T00:00:00.000Z',
});

/** Поле, которого у типа в схеме CMS нет, в ответе заглушки тоже не появляется. */
const without = (record: Record<string, unknown>, ...keys: string[]): Record<string, unknown> =>
  Object.fromEntries(Object.entries(record).filter(([k]) => !keys.includes(k)));

const defaultBookPage = {
  ...without(base('page', 3, 'Книги и учебные материалы'), 'name'),
  slug: 'knigi-i-uchebnye-materialy',
  legacy_id: 'knigi-i-uchebnye-materialy',
  title: 'Книги и учебные материалы',
  body: 'Издательский дом ИКПК выпускает книги и учебные материалы. Продавец книг — ИП Тучанфа В.А.',
  seo: seo('Книги и учебные материалы'),
  center_phone: null,
  manager_phone: null,
};

const ARTICLE_COUNT = 130;

function article(n: number, over: Record<string, unknown> = {}): Record<string, unknown> {
  const title = `Статья ${n}`;
  return {
    ...without(base('art', n, title), 'name'),
    title,
    body: `<p>Тело статьи ${n}</p>`,
    image: media(n),
    published_date: '2026-01-15T00:00:00.000Z',
    seo: seo(title),
    ...over,
  };
}

function dataset(over: Record<string, StubCollection> = {}): Record<string, StubCollection> {
  const institutes = Array.from({ length: 2 }, (_, i) =>
    ({ ...base('inst', i + 1, `Институт ${i + 1}`), shortName: `И${i + 1}`, description: '<p>Об институте</p>', image: media(i + 1), order: i, seo: seo(`Институт ${i + 1}`) }));
  const courseGroups = Array.from({ length: 3 }, (_, i) =>
    ({ ...base('cg', i + 1, `Программа ${i + 1}`), description: '<p>О программе</p>', image: media(i + 1), institute: ref('inst', 1, 'Институт 1'), order: i, seo: seo(`Программа ${i + 1}`) }));
  const teachers = Array.from({ length: 5 }, (_, i) =>
    ({ ...base('teach', i + 1, `Преподаватель ${i + 1}`), photo: media(i + 1), bio: '<p>Биография</p>', order: i, trait: i === 0 ? 'method-author' : 'teacher', institute: ref('inst', 1, 'Институт 1') }));
  const seminars = Array.from({ length: 4 }, (_, i) =>
    ({ ...base('sem', i + 1, `Семинар ${i + 1}`), description: '<p>О семинаре</p>', full_text: '<p>Подробно</p>', image: media(i + 1), price: 1000 + i, duration: '2 дня', seminar_status: 'planned', audience: null, content_format: 'legacy', content_section_anchors: null, documents_state: null, documents: [], training_registries: [], nmo: null, learning_mode: null, learning_plan: null, recommendations: null, course_group: ref('cg', 1, 'Программа 1'), order: i, teachers: [ref('teach', 1, 'Преподаватель 1')], seo: seo(`Семинар ${i + 1}`) }));
  const scheduleEntries = Array.from({ length: 3 }, (_, i) => ({
    ...without(base('ev', i + 1, `Событие ${i + 1}`), 'slug'),
    startTime: null, timeZone: 'Europe/Moscow', startTimeOffset: null,
    startAt: `2026-09-0${i + 1}T00:00:00.000Z`,
    endAt: `2026-09-0${i + 2}T00:00:00.000Z`,
    city: 'Санкт-Петербург',
    price: 5000,
    oldPrice: 6000,
    isFree: false,
    isOnline: false,
    entry_status: 'active',
    registrationFormLink: 'https://example.invalid/form',
    description: '<p>Описание события</p>',
    additionalText: '<p>Дополнение</p>',
    duration: '2 дня',
    image: media(i + 1),
    isEventCollection: false,
    seminar: ref('sem', 1, 'Семинар 1'),
    teachers: [ref('teach', 1, 'Преподаватель 1')],
  }));

  const pages: Record<string, unknown>[] = ['kontakty', 'page-002'].map((slug, i) => ({
    ...without(base('page', i + 1, slug), 'name'), slug, legacy_id: slug,
    title: `Страница ${i + 1}`, body: '<p>Тело страницы</p>', seo: seo(slug),
    center_phone: i === 0 ? '+78125550101' : null, manager_phone: i === 0 ? '+79815550202' : null,
  }));
  pages.push(defaultBookPage, {
    ...without(base('page', 4, 'Оплата'), 'name'), slug: 'oplata', legacy_id: 'oplata',
    title: 'Оплата', body: '<p>Оплата обучения</p>', seo: seo('Оплата'),
    center_phone: null, manager_phone: null,
    student_document_form_url: 'https://b24-cbqwqo.bitrix24site.ru/crm_form_test9/',
  });
  const collections: Record<string, StubCollection> = {
    institutes: { records: institutes },
    'course-groups': { records: courseGroups },
    seminars: { records: seminars },
    teachers: { records: teachers },
    articles: { records: Array.from({ length: ARTICLE_COUNT }, (_, i) => article(i + 1)) },
    'schedule-entries': { records: scheduleEntries },
    'news-items': { records: Array.from({ length: 2 }, (_, i) => ({ ...without(base('news', i + 1, `Новость ${i + 1}`), 'slug'), date: '2026-01-01T00:00:00.000Z', description: '<p>Новость</p>', image: media(i + 1), link: 'https://example.invalid', priority: i })) },
    promotions: { records: Array.from({ length: 2 }, (_, i) => ({ ...without(base('promo', i + 1, `Акция ${i + 1}`), 'slug'), date: '2026-01-01T00:00:00.000Z', description: '<p>Акция</p>', type: 'SHOP', image: media(i + 1), link: 'https://example.invalid', priority: i, active: true })) },
    pages: { records: pages },
    'video-playlists': { records: Array.from({ length: 2 }, (_, i) => ({ ...base('vp', i + 1, `Плейлист ${i + 1}`), videos: [{ url: 'https://example.invalid/v' }], seo: seo(`Плейлист ${i + 1}`) })) },
  };
  return { ...collections, ...over };
}

/**
 * Ожидаемая мощность по типам. Имена в снимке и в REST различаются (`course-groups` против
 * `course_groups`, `pages` против `static_pages`), поэтому тип узнаётся по образцу имени, а
 * не по точному совпадению: выбор имён в снимке — не предмет этой спеки.
 */
const EXPECTED_TYPES: { label: string; match: RegExp; count: number }[] = [
  { label: 'institutes', match: /institutes?/i, count: 2 },
  { label: 'course-groups', match: /course[-_ ]?groups?|programs?/i, count: 3 },
  { label: 'seminars', match: /seminars?/i, count: 4 },
  { label: 'teachers', match: /teachers?/i, count: 5 },
  { label: 'articles', match: /articles?/i, count: ARTICLE_COUNT },
  { label: 'schedule-entries', match: /schedule[-_ ]?entries|schedule/i, count: 3 },
  { label: 'news-items', match: /news([-_ ]?items)?/i, count: 2 },
  { label: 'promotions', match: /promotions?|promos?/i, count: 2 },
  { label: 'pages', match: /(static[-_ ]?)?pages?/i, count: 4 },
  { label: 'video-playlists', match: /video[-_ ]?playlists?/i, count: 2 },
];

// ─────────────────────────────────────────────────────── оснастка прогонов

let stubs: CmsStub[] = [];
const outDir = (): string => mkdtempSync(join(tmpdir(), 'lsc-snapshot-'));

async function stub(over: Record<string, StubCollection> = {}): Promise<CmsStub> {
  // Live capture now downloads every `/uploads/**` reference. Keep this broader
  // fixture independent from the media-delivery fixture while still supplying
  // bytes for all image records (articles use ids through ARTICLE_COUNT).
  const uploads = Object.fromEntries(
    Array.from({ length: ARTICLE_COUNT + 1 }, (_, i) => [
      `/uploads/img-${i + 1}.webp`,
      { bytes: Buffer.from(`live-capture-image-${i + 1}`) },
    ]),
  );
  const started = await startCmsStub(dataset(over), uploads);
  stubs.push(started);
  return started;
}

afterEach(async () => {
  await Promise.all(stubs.map((s) => s.close().catch(() => undefined)));
  stubs = [];
});

const readSnapshot = (dir: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(dir, 'snapshot.json'), 'utf-8')) as Record<string, unknown>;

const typesOf = (snap: Record<string, unknown>): Record<string, Record<string, unknown>[]> =>
  (snap.content as { types: Record<string, Record<string, unknown>[]> }).types;

// ═════════════════════════ Требование 1: чтение из живой системы управления ═════════════════

describe('снимок читается из живой системы управления, когда её адрес задан', () => {
  // Сценарий: адрес задан, система управления отвечает
  it('снимок собран из ответа системы управления, а не из фикстуры', async () => {
    const cms = await stub();
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, `захват не прошёл:\n${run.output}`).toBe(0);
    expect(existsSync(join(dir, 'snapshot.json')), 'снимок не записан').toBe(true);

    const snap = readSnapshot(dir);
    expect(snap.fingerprint, 'снимок совпал с фикстурой — значит взят из неё').not.toBe(
      pinnedSnapshot().fingerprint,
    );

    // Записи заглушки узнаваемы: их значения в фикстуре не встречаются.
    const flat = JSON.stringify(snap);
    expect(flat, 'в снимке нет записей заглушки').toContain('Статья 1');
    expect(flat, 'в снимке остались записи фикстуры').not.toContain(
      '90percent-narushenij-v-skeletno-myshechnoj-sisteme',
    );
  });

  it('вывод называет выполненный путь: живой захват, а не фикстура', async () => {
    const cms = await stub();
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.output, 'вывод не называет адрес, с которого снято').toContain(cms.url);
    // Отрицательная половина: живой прогон не вправе сообщать, что взял фикстуру. Образец узкий
    // — «использована фикстура», «→ фикстура», — чтобы не запрещать законное упоминание вроде
    // «фикстура не использовалась».
    expect(run.output.toLowerCase(), 'живой прогон сообщает, что взял фикстуру').not.toMatch(
      /использ\w*\s+(закреплённ\w+\s+)?фикстур|→\s*фикстур|из фикстуры/,
    );
  });

  it('вывод называет число записей по каждому типу', async () => {
    const cms = await stub();
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    for (const { label, match, count } of EXPECTED_TYPES) {
      const line = run.output
        .split('\n')
        .find((l) => match.test(l) && new RegExp(`\\b${count}\\b`).test(l));
      expect(line, `вывод не называет ${label} с числом записей ${count}`).toBeDefined();
    }
  });

  // Постраничный обход (tasks.md 3.1). Заглушка не отдаёт больше 100 записей за запрос, поэтому
  // «попросить всё одной страницей» невозможно: либо обход, либо потеря записей.
  it('постраничный обход не теряет записи за первой страницей', async () => {
    const cms = await stub();
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
    expect(run.status, run.output).toBe(0);

    const types = typesOf(readSnapshot(dir));
    const articles = Object.entries(types).find(([name]) => /articles?/i.test(name))?.[1] ?? [];
    expect(articles.length, `потеряны записи за первой страницей (умолчание ${STUB_DEFAULT_PAGE_SIZE})`).toBe(
      ARTICLE_COUNT,
    );

    const flat = JSON.stringify(articles);
    for (const n of [1, STUB_DEFAULT_PAGE_SIZE + 1, ARTICLE_COUNT]) {
      expect(flat, `нет статьи №${n}`).toContain(`Статья ${n}`);
    }

    const articleRequests = cms.requests.filter((r) => r.endpoint === 'articles');
    expect(articleRequests.length, 'обход шёл одним запросом — постраничности нет').toBeGreaterThan(1);
  });

  it('мощность каждого типа в снимке равна мощности в источнике', async () => {
    const cms = await stub();
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
    expect(run.status, run.output).toBe(0);

    const types = typesOf(readSnapshot(dir));
    for (const { label, match, count } of EXPECTED_TYPES) {
      const found = Object.entries(types).find(([name]) => match.test(name));
      expect(found, `в снимке нет типа ${label}`).toBeDefined();
      expect(found?.[1].length, `${label}: записей в снимке ${found?.[1].length}, в источнике ${count}`).toBe(count);
    }
  });

  it('сохраняет CMS trait человека в снимке', async () => {
    const cms = await stub();
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
    expect(run.status, run.output).toBe(0);

    const types = typesOf(readSnapshot(dir));
    const teachers = Object.entries(types).find(([name]) => /teachers?/i.test(name))?.[1] ?? [];
    expect(teachers[0]?.trait).toBe('method-author');
    expect(teachers[0]?.institute_legacy_id).toBe('inst-001');
    expect(teachers.slice(1).every((teacher) => teacher.trait === 'teacher')).toBe(true);
  });

  it('отказывает, если живая CMS не классифицировала персону', async () => {
    const records = dataset();
    records.teachers!.records[0] = { ...records.teachers!.records[0]!, trait: null };
    const cms = await stub(records);
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, `пустая классификация принята:
${run.output}`).not.toBe(0);
    expect(run.output, 'отказ не называет персону и причину').toMatch(/trait.*teach-001/);
    expect(existsSync(join(dir, 'snapshot.json')), 'неклассифицированный живой снимок записан').toBe(false);
  });

  it('сохраняет slug relation института без legacy_id и поддерживает lookup персоны', async () => {
    const records = dataset();
    const institute = records.institutes!.records[0]!;
    const relation = { ...institute, slug: 'new-inst', legacy_id: null };
    records.institutes!.records[0] = { ...institute, slug: 'new-inst', legacy_id: 'inst-old' };
    for (const group of records['course-groups']!.records) group.institute = relation;
    for (const person of records.teachers!.records) person.institute = relation;
    records.teachers!.records[0] = {
      ...records.teachers!.records[0]!,
      slug: 'cms-native-person',
    };
    const cms = await stub(records);
    const dir = outDir();
    const previousSnapshotDir = process.env.CONTENT_SNAPSHOT_DIR;

    try {
      const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
      expect(run.status, run.output).toBe(0);
      const snapshot = readSnapshot(dir);
      const teachers = Object.entries(typesOf(snapshot)).find(([name]) => /teachers?/i.test(name))?.[1] ?? [];
      expect(teachers[0]).toEqual(expect.objectContaining({
        slug: 'cms-native-person',
        institute_legacy_id: 'new-inst',
      }));
      const groups = typesOf(snapshot).course_groups ?? [];
      expect(groups[0]).toEqual(expect.objectContaining({ institute_legacy_id: 'new-inst' }));
      const schedule = typesOf(snapshot).schedule_entries ?? [];
      expect(schedule[0], 'live capture потерял институт у события расписания').toEqual(
        expect.objectContaining({
          program: expect.objectContaining({ slug: 'cg-001' }),
          institute: expect.objectContaining({ name: 'Институт 1' }),
        }),
      );

      process.env.CONTENT_SNAPSHOT_DIR = dir;
      vi.resetModules();
      const { getCourseGroups, getInstitute, getScheduleEntries, getTeacher, getTeachers } = await import('../src/lib/data.js');
      expect(getTeachers('new-inst').map((teacher) => teacher.slug),
        'list lookup по institute slug потерял CMS-native персону').toContain('cms-native-person');
      expect(getTeacher('cms-native-person')?.institute_legacy_id,
        'detail lookup потерял сохранённый relation slug').toBe('new-inst');
      expect(getCourseGroups('new-inst').map((group) => group.slug)).toContain('cg-001');
      expect(getInstitute('new-inst')?.name).toBe('Институт 1');
      expect(getScheduleEntries()[0]?.institute.name,
        'schedule consumer должен получить институт из slug relation').toBe('Институт 1');
    } finally {
      if (previousSnapshotDir === undefined) delete process.env.CONTENT_SNAPSHOT_DIR;
      else process.env.CONTENT_SNAPSHOT_DIR = previousSnapshotDir;
      vi.resetModules();
    }
  });

  // Сценарий: адрес задан, система управления недоступна
  it('недоступная система управления — отказ, фикстура не подставляется', async () => {
    const dir = outDir();
    const dead = await closedPortUrl();

    const run = await runCapture({ CMS_URL: dead, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, `захват завершился успехом при недоступной системе управления:\n${run.output}`).not.toBe(0);
    expect(existsSync(join(dir, 'snapshot.json')), 'файл снимка записан вопреки отказу').toBe(false);
    expect(readdirSync(dir), 'в каталог снимка что-то подставлено').toEqual([]);
    expect(run.output, 'причина отказа не названа').toContain(dead);
  });

  it('сбой одного запроса — тот же отказ, а не снимок без одного типа', async () => {
    const cms = await stub({ seminars: { records: [], status: 500 } });
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, `частичный ответ принят за успех:\n${run.output}`).not.toBe(0);
    expect(existsSync(join(dir, 'snapshot.json')), 'записан частичный снимок').toBe(false);
    expect(run.output, 'отказ не называет тип, на котором сорвалось').toMatch(/seminars/i);
  });

  // Ответ 200 с пустым `data` — НЕ то же самое, что 500: прежний отказ держался на `!res.ok`,
  // то есть пустой съём по коду 200 не проверял никто. Контракт тут не помощник: он перебирает
  // записи, а на нуле записей перебирать нечего, и он проходит по определению.
  it('200 с пустым data во всех типах — отказ, а не пустой снимок', async () => {
    const empty = Object.fromEntries(
      ['institutes', 'course-groups', 'seminars', 'teachers', 'articles', 'schedule-entries',
        'news-items', 'promotions', 'pages', 'video-playlists'].map((endpoint) => [endpoint, { records: [] }]),
    );
    const cms = await stub(empty);
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, `пустой съём принят за успех:\n${run.output}`).not.toBe(0);
    expect(existsSync(join(dir, 'snapshot.json')), 'записан пустой снимок').toBe(false);
    expect(run.output, 'отказ не называет источник').toContain(cms.url);
  });

  // Частичная пустота опаснее полной: полную видно сразу, а эта проходила с одним `console.warn`
  // и записывала снимок. Достаточно одного населённого типа из десяти, чтобы сайт собрался БЕЗ
  // статей. Каждый каркасный тип проверяется отдельно: правило «какой-нибудь из них» прошло бы
  // и при дыре ровно в одном, а именно так это и выглядит в природе.
  for (const [type, endpoint] of [
    ['articles', 'articles'],
    ['institutes', 'institutes'],
    ['seminars', 'seminars'],
    ['teachers', 'teachers'],
    ['course_groups', 'course-groups'],
  ] as const) {
    it(`пустой каркасный тип ${type} — отказ, а не предупреждение`, async () => {
      const cms = await stub({ [endpoint]: { records: [] } });
      const dir = outDir();

      const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

      expect(run.status, `пустой ${type} принят за успех:\n${run.output}`).not.toBe(0);
      expect(existsSync(join(dir, 'snapshot.json')), `записан снимок без ${type}`).toBe(false);
      // Проверяется ИМЕННО это правило, а не любой отказ. Без утверждения про сообщение три
      // из пяти сценариев проходили бы мимо него: пустые `institutes`, `seminars` и
      // `course_groups` рвут ещё и связи контракта, и отказ приходил бы оттуда. Измерено
      // мутацией: снятие каркасной проверки красило 3 теста из 6, а изъятие `institutes`
      // из состава каркаса — ни одного.
      expect(run.output, 'отказал не каркасный признак, а что-то другое').toMatch(/каркасные типы пусты/);
      expect(run.output, 'отказ не называет пустой тип').toMatch(new RegExp(type));
    });
  }

  // Обратная сторона того же правила, и она не формальность: каркас задан спекой, а не
  // «всё, что проверяет контракт». Расписание в межсезонье пусто законно, новости и акции
  // редактор вправе удалить до последней. Отказ на них останавливал бы выкладку без причины —
  // ровно та ошибка, которую эта проверка и стережёт.
  it('пустой НЕкаркасный тип — предупреждение, снимок пишется', async () => {
    const cms = await stub({
      'schedule-entries': { records: [] },
      promotions: { records: [] },
      'news-items': { records: [] },
    });
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, `съём отказал на законной пустоте:\n${run.output}`).toBe(0);
    expect(existsSync(join(dir, 'snapshot.json')), 'снимок не записан').toBe(true);
    expect(run.output, 'пустые типы не названы в предупреждении').toMatch(/schedule_entries/);
  });

  // Снимок не появляется на диске, пока не прошёл контракт (tasks.md 3.3). Контракт — тот же,
  // что у фикстуры (design.md, решение 2): второго, более слабого, у живого пути нет.
  it('снимок, не прошедший контракт, на диск не попадает', async () => {
    const broken = dataset().articles.records.map((r, i) => (i === 0 ? { ...r, title: '' } : r));
    const cms = await stub({ articles: { records: broken } });
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, `нарушение контракта не остановило захват:\n${run.output}`).not.toBe(0);
    expect(existsSync(join(dir, 'snapshot.json')), 'снимок с нарушением контракта записан').toBe(false);
    expect(run.output, 'нарушение не названо записью').toContain('art-001');
  });

  it('collects published page contract failures with other snapshot violations', async () => {
    const records = dataset();
    records.articles.records = records.articles.records.map((record, index) => index === 1
      ? { ...record, slug: 'art-001', title: '' } : record);
    records.pages.records = records.pages.records.map((record) => record.slug === 'oplata'
      ? { ...record, student_document_form_url: 'http://invalid.example/form' } : record);
    const cms = await stub(records);
    const dir = outDir();
    const diagnosticFile = join(dir, 'capture-diagnostic.json');

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir,
      IKPK_REFRESH_DIAGNOSTIC_FILE: diagnosticFile });

    expect(run.status, run.output).not.toBe(0);
    expect(existsSync(join(dir, 'snapshot.json'))).toBe(false);
    const diagnostic = JSON.parse(readFileSync(diagnosticFile, 'utf8')) as {
      entries: { type: string; recordId: string; documentId?: string; field?: string }[];
    };
    expect(diagnostic.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'articles', recordId: 'art-001', field: 'title' }),
      expect.objectContaining({ type: 'articles', documentId: 'art-doc-1', rule: 'duplicate-identifier', field: 'slug' }),
      expect.objectContaining({ type: 'articles', documentId: 'art-doc-2', rule: 'duplicate-identifier', field: 'slug' }),
      expect.objectContaining({ type: 'static_pages', recordId: 'oplata', field: 'student_document_form_url' }),
    ]));
    const titleIssue = diagnostic.entries.find((entry) => entry.field === 'title');
    expect(titleIssue?.documentId).toBe('art-doc-2');
  });

  it('still rejects absent published contact and payment pages', async () => {
    const records = dataset();
    records.pages.records = records.pages.records.filter((record) => !['kontakty', 'oplata'].includes(String(record.slug)));
    const cms = await stub(records);
    const dir = outDir();
    const diagnosticFile = join(dir, 'capture-diagnostic.json');

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir,
      IKPK_REFRESH_DIAGNOSTIC_FILE: diagnosticFile });

    expect(run.status, run.output).not.toBe(0);
    const diagnostic = JSON.parse(readFileSync(diagnosticFile, 'utf8')) as {
      entries: { type: string; recordId: string; field?: string }[];
    };
    expect(diagnostic.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'static_pages', recordId: 'kontakty', field: 'slug' }),
      expect.objectContaining({ type: 'static_pages', recordId: 'oplata', field: 'student_document_form_url' }),
    ]));
  });

  // Сценарий: адрес не задан
  it('без адреса берётся закреплённая фикстура и это названо в выводе', async () => {
    const dir = outDir();

    const run = await runCapture({ CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, run.output).toBe(0);
    expect(readSnapshot(dir).fingerprint, 'снимок не совпал с фикстурой').toBe(pinnedSnapshot().fingerprint);
    expect(run.output.toLowerCase(), 'вывод не называет взятый путь').toMatch(/фикстур|закреплённ/);
  });
});

// OpenSpec article-seo-publication-fallbacks: exercise the real CMS-to-site capture entry point.
describe('Article SEO fallbacks through live snapshot capture', () => {
  it('preserves inline text adjacency and punctuation in the generated description', async () => {
    const records = dataset().articles.records.map((record, index) => index === 0
      ? { ...record, body: '<p>психо<strong>логия</strong>, мир<br>и речь</p>', seo: null }
      : record);
    const cms = await stub({ articles: { records } });
    const dir = outDir();
    try {
      const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
      expect(run.status, `capture failed:\n${run.output}`).toBe(0);
      const captured = typesOf(readSnapshot(dir)).articles!;
      expect(captured[0]!.seo_description).toBe('психология, мир и речь');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('normalizes each field independently and derives a 200-character visible-text excerpt', async () => {
    const longVisible = 'Видимый &amp; текст для SEO. '.repeat(12);
    const sourceBody = `<script>script-marker()</script><style>style-marker{color:red}</style><p hidden>Скрытое &amp; видимое</p><p aria-hidden="true">ARIA текст виден</p><p>${longVisible}</p>`;
    const records = dataset().articles.records.map((record, index) => {
      if (index === 5) return { ...record, body: `<p>${'a'.repeat(199)}😀z</p>`, seo: null };
      if (index === 0) return { ...record, body: sourceBody, seo: null };
      if (index === 1) return { ...record, body: '<p>Только описание</p>', seo: { og_image: null, og_title: null, og_description: null, seo_title: 'Авторский заголовок', seo_description: '' } };
      if (index === 2) return { ...record, body: '<p>Только заголовок</p>', seo: { og_image: null, og_title: null, og_description: null, seo_title: '   ', seo_description: 'Авторское описание' } };
      if (index === 3) return { ...record, body: '<p>Пробелы</p>', seo: { og_image: null, og_title: null, og_description: null, seo_title: '  ', seo_description: '\t ' } };
      if (index === 4) return { ...record, seo: { og_image: null, og_title: null, og_description: null, seo_title: 'Сохранённый заголовок', seo_description: 'Д'.repeat(250) } };
      return record;
    });
    const cms = await stub({ articles: { records } });
    const dir = outDir();
    try {
      const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
      expect(run.status, `capture failed:\n${run.output}`).toBe(0);
      const captured = typesOf(readSnapshot(dir)).articles!;
      const renderedTree = cleanBodyHtml(sourceBody, { type: 'article', id: 'art-001' }).html;
      interface ParsedNode { nodeName: string; value?: string; childNodes?: ParsedNode[] }
      const renderedText = (function text(node: ParsedNode): string {
        return (node.nodeName === '#text' ? node.value ?? '' : '') + (node.childNodes ?? []).map(text).join(' ');
      })(parseFragment(renderedTree) as unknown as ParsedNode).replace(/\s+/g, ' ').trim();
      expect(captured[0]).toMatchObject({ title: 'Статья 1', seo_title: 'Статья 1', seo_description: expect.any(String) });
      expect(String(captured[0]!.seo_description)).toHaveLength(200);
      expect(captured[0]!.seo_description).toBe(Array.from(renderedText).slice(0, 200).join(''));
      expect(String(captured[0]!.seo_description)).not.toContain('script-marker');
      expect(String(captured[0]!.seo_description)).not.toContain('style-marker');
      expect(String(captured[0]!.seo_description)).toContain('Скрытое & видимое');
      expect(String(captured[0]!.seo_description)).toContain('&');
      expect(Array.from(String(captured[5]!.seo_description))).toHaveLength(200);
      expect(captured[5]!.seo_description).toBe(`${'a'.repeat(199)}😀`);
      expect(captured[1]).toMatchObject({ seo_title: 'Авторский заголовок', seo_description: 'Только описание' });
      expect(captured[2]).toMatchObject({ seo_title: 'Статья 3', seo_description: 'Авторское описание' });
      expect(captured[3]).toMatchObject({ seo_title: 'Статья 4', seo_description: 'Пробелы' });
      expect(captured[4]!.seo_title).toBe('Сохранённый заголовок');
      expect(captured[4]!.seo_description).toBe('Д'.repeat(250));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes the actual capture-normalized SEO description through Article metadata and JSON-LD', async () => {
    const body = '<p>Нормализованное описание из снимка.</p>';
    const records = dataset().articles.records.map((record, index) => index === 0
      ? { ...record, body, seo: null }
      : record);
    const cms = await stub({ articles: { records } });
    const dir = outDir();
    const dist = join(dir, 'dist');
    try {
      const capture = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
      expect(capture.status, `capture failed:\n${capture.output}`).toBe(0);
      const data = JSON.parse(readFileSync(join(dir, 'snapshot.json'), 'utf8')) as {
        content: { types: { articles: Record<string, unknown>[] } };
      };
      const capturedArticle = data.content.types.articles[0]!;
      const normalizedDescription = capturedArticle.seo_description;
      expect(normalizedDescription).toBe('Нормализованное описание из снимка.');
      capturedArticle.body_text = 'Отличающийся текст тела из снимка.';
      writeFileSync(join(dir, 'snapshot.json'), JSON.stringify(data));

      execFileSync(join(WEB_ROOT, 'node_modules', '.bin', 'astro'), ['build', '--outDir', dist], {
        cwd: WEB_ROOT,
        env: { ...process.env, CONTENT_SNAPSHOT_DIR: dir },
        timeout: 120_000,
        stdio: 'pipe',
      });
      const html = readFileSync(join(dist, 'statyi', String(capturedArticle.slug), 'index.html'), 'utf8');
      expect(html).toContain(`<title>${capturedArticle.title}</title>`);
      expect(html).toContain(`name="description" content="${normalizedDescription}"`);
      expect(html).toContain(`property="og:description" content="${normalizedDescription}"`);
      const jsonLd = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)?.[1];
      expect(jsonLd ? JSON.parse(jsonLd).description : undefined).toBe(normalizedDescription);
      expect(html).not.toContain('Отличающийся текст тела из снимка.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it('refuses a snapshot when sanitization leaves no body text and no explicit SEO description', async () => {
    const records = dataset().articles.records.map((record, index) => index === 0
      ? { ...record, body: '<script>discard()</script><style>.discard{display:none}</style>', seo: { og_image: null, og_title: null, og_description: null, seo_title: 'Explicit title', seo_description: '' } }
      : record);
    const cms = await stub({ articles: { records } });
    const dir = outDir();
    try {
      const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
      expect(run.status, `empty sanitized body must fail capture:\n${run.output}`).not.toBe(0);
      expect(run.output).toContain('art-001');
      expect(run.output.toLowerCase()).toMatch(/description|описан/);
      expect(run.output.toLowerCase()).toMatch(/fallback|резерв/);
      expect(existsSync(join(dir, 'snapshot.json'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ═══════════════════ Требование 2: соответствие полей объявлено данными ═════════════════════

describe('соответствие полей объявлено данными, а не совпадением имён', () => {
  const schemasOf = async (): Promise<{ schemas: Record<string, CmsSchema>; components: Record<string, CmsSchema> }> => {
    const mod = await fieldMapModule();
    const schemas = Object.fromEntries(mod.SOURCE_TYPES.map((s) => [s.type, readSchema(s.schema)]));
    return { schemas, components: { 'shared.seo': readSchema('cms/src/components/shared/seo.json') } };
  };

  // Сценарий: соответствие покрывает обязательные поля снимка
  it('у каждого обязательного по контракту поля назван источник', async () => {
    const map = await fieldMapModule();
    const contract = await contractModule();

    const result = map.checkFieldMapCompleteness({
      map: map.FIELD_MAP,
      required: contract.REQUIRED_SNAPSHOT_FIELDS,
    });

    expect(result.missing, 'обязательные поля без источника').toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('соответствие, не покрывшее ни одного поля, — непройденная проверка, а не успех', async () => {
    const map = await fieldMapModule();
    const contract = await contractModule();

    const empty = map.checkFieldMapCompleteness({ map: [], required: contract.REQUIRED_SNAPSHOT_FIELDS });
    expect(empty.vacuous, 'пустое соответствие не признано вакуумным').toBe(true);
    expect(empty.ok, 'пустое соответствие прошло проверку').toBe(false);

    // И обратная сторона: пустой список обязательных полей — тоже нечего проверять.
    const nothingRequired = map.checkFieldMapCompleteness({ map: map.FIELD_MAP, required: [] });
    expect(nothingRequired.vacuous, 'пустой список обязательных полей признан проверкой').toBe(true);
    expect(nothingRequired.ok).toBe(false);
  });

  // Список обязательных полей не должен разойтись с самим контрактом: иначе полнота меряется
  // относительно списка, который реализация пишет сама (AGENTS.md, «гейты, которые ничего не
  // измеряют»). Сверка — мутацией настоящих записей фикстуры.
  it('список обязательных полей совпадает с тем, что проверяет контракт', async () => {
    const contract = await contractModule();
    const groups = contract.REQUIRED_SNAPSHOT_FIELDS;
    expect(
      Array.isArray(groups),
      'контракт снимка не экспортирует перечислимый список обязательных полей (REQUIRED_SNAPSHOT_FIELDS) — полноту соответствия мерить не по чему',
    ).toBe(true);
    expect(groups.length, 'список обязательных полей пуст — проверять нечего').toBeGreaterThan(0);

    const pinned = pinnedSnapshot();
    const types = (pinned.content as { types: Record<string, Record<string, unknown>[]> }).types;

    for (const group of groups as RequiredFieldGroup[]) {
      const records = types[group.type];
      expect(records?.length, `в фикстуре нет записей типа ${group.type}`).toBeGreaterThan(0);

      const mutated = JSON.parse(JSON.stringify(pinned)) as typeof pinned;
      const target = (mutated.content as { types: Record<string, Record<string, unknown>[]> }).types[group.type][0]!;
      for (const name of group.anyOf) target[name] = '';

      const violations = contract.validateSnapshotContract(mutated as never).violations;
      expect(
        violations.some((v) => v.type === group.type && v.rule === 'required-field-empty'),
        `${group.type}.${group.anyOf.join('|')} объявлено обязательным, но контракт его не проверяет`,
      ).toBe(true);
    }
  });

  // Сценарий: источник исчез из схемы
  it('исчезнувший источник — отказ с названием поля снимка и ожидавшегося источника', async () => {
    const map = await fieldMapModule();
    const { schemas, components } = await schemasOf();

    expect(map.checkFieldMapAgainstSchema({ map: map.FIELD_MAP, schemas, components }).ok, 'опора не зелёная: сверка со схемами не проходит и на неизменённых схемах').toBe(true);

    // Мутация: убираем из схемы атрибут, объявленный источником верхнего уровня.
    const victim = (map.FIELD_MAP as FieldMapEntry[]).find((entry) => {
      const root = entry.source.split('.')[0]!;
      return schemas[entry.type] !== undefined && schemas[entry.type]!.attributes[root] !== undefined;
    });
    expect(victim, 'ни одно соответствие не указывает на атрибут схемы — сверять нечего').toBeDefined();

    const damaged = JSON.parse(JSON.stringify(schemas)) as Record<string, CmsSchema>;
    delete damaged[victim!.type]!.attributes[victim!.source.split('.')[0]!];

    const result = map.checkFieldMapAgainstSchema({ map: map.FIELD_MAP, schemas: damaged, components });
    expect(result.ok, 'исчезнувший источник принят молча').toBe(false);
    expect(result.missingSources).toContainEqual(
      expect.objectContaining({ type: victim!.type, field: victim!.field, source: victim!.source }),
    );
  });

  it('живой захват при исчезнувшем источнике отказывает, а не отдаёт пустое поле', async () => {
    // Источник объявлен, а запись его не несёт: в ответе системы управления поля `title` нет.
    const withoutSource = dataset().articles.records.map((r) => {
      const copy = { ...r };
      delete copy.title;
      return copy;
    });
    const cms = await stub({ articles: { records: withoutSource } });
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, `пропавший источник дал успешный захват:\n${run.output}`).not.toBe(0);
    expect(existsSync(join(dir, 'snapshot.json')), 'записан снимок с пустым полем').toBe(false);
    expect(run.output, 'отказ не называет исчезнувший источник').toMatch(/title/);
  });

  // Сверка карты со схемой в checkout; поле ответа без решения проверяется ниже, в описании форм установленной CMS
  it('незаявленное поле схемы названо в выводе и успеха не отменяет', async () => {
    const map = await fieldMapModule();
    const { schemas, components } = await schemasOf();

    const result = map.checkFieldMapAgainstSchema({ map: map.FIELD_MAP, schemas, components });

    expect(result.ok, 'незаявленное поле превращено в отказ').toBe(true);
    expect(
      result.unmapped.length,
      'ни одного незаявленного поля: проверка вакуумна — либо соответствие покрывает все атрибуты схем, и тогда это надо утверждать явно',
    ).toBeGreaterThan(0);
  });

  it('живой захват называет незаявленные поля схемы в выводе', async () => {
    const map = await fieldMapModule();
    const { schemas, components } = await schemasOf();
    const unmapped = map.checkFieldMapAgainstSchema({ map: map.FIELD_MAP, schemas, components }).unmapped;
    expect(unmapped.length, 'называть нечего — проверка вакуумна').toBeGreaterThan(0);

    const cms = await stub();
    const dir = outDir();
    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    for (const field of unmapped) {
      expect(run.output, `вывод не называет незаявленное поле ${field.type}.${field.field}`).toContain(field.field);
    }
    expect(run.status, 'незаявленное поле остановило захват').toBe(0);
  });
});

// ═══════════════════════ Требование 3: снимок несёт происхождение ═══════════════════════════

describe('снимок несёт происхождение', () => {
  // Сценарий: живой снимок помечен живым
  it('живой снимок несёт отметку живого происхождения, адрес и время', async () => {
    const cms = await stub();
    const dir = outDir();
    const before = Date.now();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
    expect(run.status, run.output).toBe(0);
    const after = Date.now();

    const origin = readSnapshot(dir)[SNAPSHOT_ORIGIN_FIELD] as { kind?: string; url?: string; capturedAt?: string } | undefined;
    expect(origin, `в снимке нет отметки происхождения (${SNAPSHOT_ORIGIN_FIELD})`).toBeDefined();
    expect(origin?.kind).toBe('live');
    expect(origin?.url, 'отметка не несёт адрес').toBe(cms.url);

    const capturedAt = Date.parse(String(origin?.capturedAt));
    expect(Number.isNaN(capturedAt), `время снятия не разбирается: ${origin?.capturedAt}`).toBe(false);
    // Секунда допуска на округление до целых секунд в ISO-строке.
    expect(capturedAt).toBeGreaterThanOrEqual(before - 1000);
    expect(capturedAt).toBeLessThanOrEqual(after + 1000);
  });

  // Сценарий: фикстура помечена закреплённой
  it('снимок из фикстуры несёт отметку закреплённого происхождения', async () => {
    const dir = outDir();

    const run = await runCapture({ CONTENT_SNAPSHOT_DIR: dir });
    expect(run.status, run.output).toBe(0);

    const origin = readSnapshot(dir)[SNAPSHOT_ORIGIN_FIELD] as { kind?: string; url?: string } | undefined;
    expect(origin, `в снимке нет отметки происхождения (${SNAPSHOT_ORIGIN_FIELD})`).toBeDefined();
    expect(origin?.kind).toBe('pinned');
    expect(origin?.url, 'у закреплённого снимка нет адреса, с которого он снят').toBeUndefined();
  });

  // Происхождение отличается от отпечатка (design.md, решение 3) — и от ЧИСЕЛ журнала, которые
  // уже лежат в поле `provenance` и читаются гейтом публикации
  // (`web/scripts/publication-cli.ts:107`, `observedEntry: snap.provenance?.observedEntry`).
  it('отметка происхождения не занимает поле чисел журнала', async () => {
    const cms = await stub();
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
    expect(run.status, run.output).toBe(0);

    const snap = readSnapshot(dir);
    expect(SNAPSHOT_ORIGIN_FIELD, 'происхождение положено в поле чисел журнала').not.toBe('provenance');
    const numbers = snap.provenance as Record<string, unknown> | undefined;
    if (numbers !== undefined) {
      expect(typeof numbers.observedEntry, 'гейт публикации читает отсюда число').toBe('number');
      expect(typeof numbers.highWaterMark).toBe('number');
    }
  });

  it('отпечаток и идентификатор снимка остаются на месте', async () => {
    const cms = await stub();
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
    expect(run.status, run.output).toBe(0);

    const snap = readSnapshot(dir);
    expect(String(snap.fingerprint), 'нет отпечатка содержимого').toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(String(snap.snapshotId), 'нет идентификатора снимка').toMatch(/^snap:[0-9a-f]{64}$/);
    expect(snap.pinned, 'живой снимок помечен закреплённым').not.toBe(true);
  });
});

// ═══════════════════ DEMO193 projection into the existing renderers ═══════════════════════

describe('синтетическая CMS проекция сохраняет принятые публичные поля', () => {
  it('сохраняет media и teacher relation fields при полном feature-контракте CMS', async () => {
    const cms = await stub();
    const dir = outDir();

    try {
      const capture = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
      expect(capture.status, `legacy capture failed:\n${capture.output}`).toBe(0);

      const types = typesOf(readSnapshot(dir));
      expect(types.news?.[0]?.createdAt).toBe('2026-01-01T00:00:00.000Z');
      expect(types.promotions?.[0]?.createdAt).toBe('2026-01-01T00:00:00.000Z');
      expect(types.institutes?.[0]?.images).toEqual(['/uploads/img-1.webp']);
      expect(types.schedule_entries?.[0]?.teachers).toEqual([
        { id: 'teach-001', documentId: 'teach-doc-1', fullName: 'Преподаватель 1' },
      ]);
      expect(types.seminars?.[0]).toHaveProperty('learning_mode', null);
      expect(types.seminars?.[0]).toHaveProperty('learning_plan', null);
      expect(types.seminars?.[0]).toHaveProperty('recommendations', null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it('проводит семинар, расписание, новости и акции через фактический захват снимка', async () => {
    const source = dataset();
    const seminar = source.seminars.records[0]!;
    seminar.description = '<p>DEMO193_SUMMARY_SENTINEL</p>';
    seminar.full_text = '<h2>Целевая аудитория</h2><p>DEMO193_AUDIENCE_SENTINEL</p><p>DEMO193_DETAIL_SENTINEL</p>';
    seminar.learning_mode = '<p>DEMO193_MODE_SENTINEL</p>';
    seminar.learning_plan = '<p>DEMO193_PLAN_SENTINEL</p>';
    seminar.recommendations = '<p>DEMO193_RECOMMENDATIONS_SENTINEL</p>';

    const event = source['schedule-entries'].records[0]!;
    event.startAt = '2099-01-01T00:00:00.000Z';
    event.endAt = '2099-01-02T00:00:00.000Z';
    event.entry_status = 'active';
    event.image = media(1);
    event.isEventCollection = true;

    const news = source['news-items'].records[0]!;
    news.date = '2031-03-04T00:00:00.000Z';
    const promotion = source.promotions.records[0]!;
    promotion.date = '2032-05-06T00:00:00.000Z';
    promotion.type = 'SHOP';

    const uploads = Object.fromEntries(
      Array.from({ length: ARTICLE_COUNT }, (_, index) => [
        `/uploads/img-${index + 1}.webp`,
        { bytes: Buffer.from(`live-capture-image-${index + 1}`) },
      ]),
    );
    const cms = await startCmsStub(source, uploads);
    stubs.push(cms);
    const dir = outDir();
    const issues: string[] = [];

    try {
      const schema = readSchema('cms/src/api/schedule-entry/content-types/schedule-entry/schema.json');
      const scheduleAttrs = schema.attributes as Record<string, Record<string, unknown>>;
      const scheduleImage = scheduleAttrs.image;
      if (scheduleImage?.type !== 'media' || scheduleImage.multiple !== false || JSON.stringify(scheduleImage.allowedTypes) !== '["images"]') {
        issues.push('CMS schedule-entry schema must support one image with allowedTypes=[images]');
      }
      const collectionFlag = scheduleAttrs.isEventCollection;
      if (collectionFlag?.type !== 'boolean' || collectionFlag.default !== false) {
        issues.push('CMS schedule-entry schema must declare isEventCollection as boolean default false');
      }

      const promotionSchema = readSchema('cms/src/api/promotion/content-types/promotion/schema.json');
      const promotionAttrs = promotionSchema.attributes as Record<string, Record<string, unknown>>;
      const promotionType = promotionAttrs.type;
      if (promotionType?.type !== 'enumeration' || !['SHOP', 'INSTITUTE'].every((value) =>
        Array.isArray(promotionType.enum) && promotionType.enum.includes(value))) {
        issues.push('CMS promotion schema must preserve the SHOP and INSTITUTE values used by the public badge');
      }

      const map = await fieldMapModule();
      const hasMapping = (type: string, field: string, sourcePath: string, transform?: string): boolean =>
        map.FIELD_MAP.some((entry) => entry.type === type && entry.field === field && entry.source === sourcePath && entry.transform === transform);
      for (const [type, field, sourcePath, transform] of [
        ['seminars', 'learning_mode', 'learning_mode', undefined],
        ['seminars', 'learning_plan', 'learning_plan', undefined],
        ['seminars', 'recommendations', 'recommendations', undefined],
        ['schedule_entries', 'image', 'image', 'mediaRef'],
        ['schedule_entries', 'isEventCollection', 'isEventCollection', undefined],
        ['news', 'createdAt', 'date', undefined],
        ['promotions', 'createdAt', 'date', undefined],
        ['promotions', 'type', 'type', undefined],
      ] as const) {
        if (!hasMapping(type, field, sourcePath, transform)) issues.push(`missing CMS projection ${type}.${field} <- ${sourcePath}`);
      }

      const capture = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
      if (capture.status !== 0) throw new Error(`synthetic live capture failed:\n${capture.output}`);

      const types = typesOf(readSnapshot(dir));
      const capturedSeminar = types.seminars?.find((record) => record.slug === 'sem-001');
      const capturedEvent = types.schedule_entries?.find((record) => record.name === 'Событие 1');
      const capturedNews = types.news?.[0];
      const capturedPromotion = types.promotions?.[0];
      for (const [field, value] of [
        ['full_text_html', 'DEMO193_AUDIENCE_SENTINEL'],
        ['learning_mode', 'DEMO193_MODE_SENTINEL'],
        ['learning_plan', 'DEMO193_PLAN_SENTINEL'],
        ['recommendations', 'DEMO193_RECOMMENDATIONS_SENTINEL'],
      ] as const) {
        if (!String(capturedSeminar?.[field] ?? '').includes(value)) issues.push(`captured seminar is missing ${field}=${value}`);
      }
      const eventImage = capturedEvent?.image as { url?: string; id?: string } | undefined;
      if (eventImage?.url !== '/uploads/img-1.webp' || eventImage.id !== 'media-1') {
        issues.push(`captured schedule image must be normalized with its id; got ${JSON.stringify(eventImage)}`);
      }
      if (capturedEvent?.isEventCollection !== true) issues.push('captured schedule entry lost isEventCollection=true');
      if (capturedNews?.createdAt !== '2031-03-04T00:00:00.000Z') issues.push('news date was not projected to createdAt');
      if (capturedPromotion?.createdAt !== '2032-05-06T00:00:00.000Z') issues.push('promotion date was not projected to createdAt');
      if (capturedPromotion?.type !== 'SHOP') issues.push('promotion type SHOP was not projected for the existing badge');

      expect(issues, 'CMS public fields must survive schema and the actual capture pipeline').toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

// ═════════════════════════ Общий срок съёма, отдельно от срока одного запроса ════════════

describe('съём отказывается сам, когда общий срок вышел', () => {
  // Предмет отдельный от предела на ОДИН запрос. Подняв тот предел до 120 с (медленная
  // машина стенда: teachers 18,3 с, articles 16,2 с даже прогретыми), мы сделали достижимым
  // состояние, в котором съём идёт часами: живой снимок тянет 132 медиафайла плюс
  // постраничные выборки по десяти типам. Пусковой скрипт убил бы такой прогон по своему
  // часовому сроку (`scripts/publication-launcher.mjs`, `timeout: 3_600_000`), а убитый по
  // сроку процесс даёт `refuse('publication-worker-failed')` — ТОТ ЖЕ код отказа, что у
  // упавшего работника. Оператор не отличил бы «съём не уложился» от «работник сломался»,
  // то есть «не смогла проверить» выдавалось бы за вердикт.
  it('отказ называет предмет и числа, а не молчит до убийства по чужому сроку', async () => {
    const cms = await stub();
    const dir = outDir();

    const run = await runCapture({
      CMS_URL: cms.url,
      CONTENT_SNAPSHOT_DIR: dir,
      CAPTURE_TOTAL_BUDGET_MS: '0',
    });

    expect(run.status, `съём прошёл, хотя срок был исчерпан:\n${run.output}`).not.toBe(0);
    expect(run.output, 'отказ не назвал предмета').toMatch(/живой захват не уложился в общий срок/);
    // Числа в отказе — не украшение: без них оператор не отличит «срок мал» от «CMS стоит».
    expect(run.output, 'в отказе нет предела').toMatch(/при пределе \d+ с/);
    expect(existsSync(join(dir, 'snapshot.json')), 'снимок записан при отказе').toBe(false);
  });

  // Контроль: без него первый сценарий доказывал бы лишь то, что заглушка не отвечает.
  it('та же заглушка при обычном сроке проходит — значит отказ даёт срок, а не оснастка', async () => {
    const cms = await stub();
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, `съём не прошёл на исправной заглушке:\n${run.output}`).toBe(0);
    expect(existsSync(join(dir, 'snapshot.json')), 'снимок не записан').toBe(true);
  });
});

// ═════════════════════════ Формы установленной CMS: медиа-списки и связь преподавателей ═══════

describe('съём понимает формы данных установленной CMS', () => {
  // Установленная CMS (4016ea47) отдаёт `photo`/`image` списком (`multiple: true`), а
  // преподавателей проведения — связью с записью преподавателя. Съём 13.10.2026 по прежним
  // формам дал 0 фото из 32 и преподавателей проведений, которых страница не находит.
  const d = dataset();
  const listed = (name: string, field: string): StubCollection => ({
    records: d[name]!.records.map((r) => ({ ...r, [field]: [r[field]] })),
  });
  const relationEntries: StubCollection = {
    records: d['schedule-entries']!.records.map((r, i) => ({
      ...r,
      teachers:
        i === 0
          ? [{ ...ref('teach', 2, 'Преподаватель 2'), id: 902, bio: '<p>Биография</p>' }]
          : r.teachers,
    })),
  };

  it('фото, изображения институтов и программ из списка из одного элемента сохраняются', async () => {
    const cms = await stub({
      teachers: listed('teachers', 'photo'),
      institutes: listed('institutes', 'image'),
      'course-groups': listed('course-groups', 'image'),
    });
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, run.output).toBe(0);
    const types = typesOf(readSnapshot(dir));
    expect(types.teachers!.map((t) => t.photo)).toEqual(
      Array.from({ length: 5 }, (_, i) => `/uploads/img-${i + 1}.webp`),
    );
    expect(types.institutes!.map((t) => t.images)).toEqual([['/uploads/img-1.webp'], ['/uploads/img-2.webp']]);
    expect(types.institutes![0]!.image).toEqual({ url: '/uploads/img-1.webp', id: 'media-1' });
    expect(types.course_groups!.map((t) => t.images)).toEqual(
      Array.from({ length: 3 }, (_, i) => [`/uploads/img-${i + 1}.webp`]),
    );
  });

  it('медиа-список из нескольких элементов — отказ с названием поля, а не молчаливый выбор', async () => {
    const two = d.teachers!.records.map((r, i) => ({ ...r, photo: i === 2 ? [media(1), media(2)] : r.photo }));
    const cms = await stub({ teachers: { records: two } });
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, `съём прошёл при двух фото у одной записи:\n${run.output}`).not.toBe(0);
    // Отказ называет и поле, и запись: по нему редактор находит, что исправить.
    expect(run.output).toMatch(/teachers\.photo.*teach-003/);
    expect(existsSync(join(dir, 'snapshot.json'))).toBe(false);
  });

  it('преподаватель проведения из связи приходит в форме, которую ищет страница', async () => {
    const cms = await stub({ 'schedule-entries': relationEntries });
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, run.output).toBe(0);
    const entries = typesOf(readSnapshot(dir)).schedule_entries!;
    expect(entries[0]!.teachers).toEqual([
      { id: 'teach-002', documentId: 'teach-doc-2', fullName: 'Преподаватель 2' },
    ]);
    expect(entries[1]!.teachers).toEqual([
      { id: 'teach-001', documentId: 'teach-doc-1', fullName: 'Преподаватель 1' },
    ]);
    expect(typesOf(readSnapshot(dir)).teachers![0]!.legacy_url).toBe('/teach-001');
  });

  it('CMS native teacher resolves by documentId in schedule and seminar fallback, including same-name teachers', async () => {
    const nativeTeachers = d.teachers!.records.slice(0, 2).map((teacher, index) => ({
      ...teacher,
      name: 'Одинаковое имя',
      legacy_id: null,
      slug: `same-name-${index + 1}`,
    }));
    const schedule = d['schedule-entries']!.records.slice(0, 2).map((entry, index) => ({
      ...entry,
      teachers: [{ ...nativeTeachers[index] }],
    }));
    const seminars = d.seminars!.records.slice(0, 2).map((seminar, index) => ({
      ...seminar,
      teachers: [nativeTeachers[index]],
    }));
    const cms = await stub({
      teachers: { records: nativeTeachers },
      'schedule-entries': { records: schedule },
      seminars: { records: seminars },
    });
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, run.output).toBe(0);
    const types = typesOf(readSnapshot(dir));
    expect(types.schedule_entries!.map((entry) => entry.teachers)).toEqual([
      [{ id: 'teach-doc-1', documentId: 'teach-doc-1', fullName: 'Одинаковое имя' }],
      [{ id: 'teach-doc-2', documentId: 'teach-doc-2', fullName: 'Одинаковое имя' }],
    ]);
    expect(types.seminars!.map((seminar) => seminar.teachers)).toEqual([
      [{ documentId: 'teach-doc-1', name: 'Одинаковое имя', order: 0 }],
      [{ documentId: 'teach-doc-2', name: 'Одинаковое имя', order: 1 }],
    ]);
    expect(types.teachers!.map((teacher) => teacher.legacy_id)).toEqual([null, null]);
    expect(types.teachers!.map((teacher) => teacher.documentId)).toEqual(['teach-doc-1', 'teach-doc-2']);
    const secondDir = outDir();
    const secondRun = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: secondDir });
    expect(secondRun.status, secondRun.output).toBe(0);
    expect(typesOf(readSnapshot(secondDir)).schedule_entries!.map((entry) => entry.teachers))
      .toEqual(types.schedule_entries!.map((entry) => entry.teachers));
    expect(typesOf(readSnapshot(secondDir)).seminars!.map((seminar) => seminar.teachers))
      .toEqual(types.seminars!.map((seminar) => seminar.teachers));
  });

  it('live teacher relations require documentId and name even when legacy_id exists', async () => {
    for (const [label, teacher] of [
      ['legacy teacher without documentId', { ...ref('teach', 1, 'Legacy'), documentId: undefined }],
      ['new teacher without documentId', { ...ref('teach', 1, 'New'), legacy_id: null, documentId: undefined }],
      ['new teacher with empty documentId', { ...ref('teach', 1, 'New'), legacy_id: null, documentId: ' ' }],
      ['teacher without name', { ...ref('teach', 1, 'Legacy'), name: null }],
      ['new teacher without name', { ...ref('teach', 1, 'New'), legacy_id: null, name: null }],
    ] as const) {
      const cms = await stub({
        'schedule-entries': {
          records: d['schedule-entries']!.records.map((entry) => ({ ...entry, teachers: [teacher] })),
        },
      });
      const dir = outDir();

      const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

      expect(run.status, `${label}: ${run.output}`).not.toBe(0);
      expect(run.output).toMatch(/schedule_entries\.teachers/);
      expect(existsSync(join(dir, 'snapshot.json'))).toBe(false);
      await cms.close();
    }
  });

  it('live teacher references reject an unknown documentId despite matching legacy_id or name', async () => {
    const broken = {
      ...ref('teach', 1, 'Преподаватель 1'),
      documentId: 'unknown-document',
    };
    const cms = await stub({
      'schedule-entries': {
        records: d['schedule-entries']!.records.map((entry) => ({ ...entry, teachers: [broken] })),
      },
    });
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, run.output).not.toBe(0);
    expect(run.output).toMatch(/documentId.*unknown-document/);
    expect(existsSync(join(dir, 'snapshot.json'))).toBe(false);
    await cms.close();
  });

  it('поле записи без решения о нём — отказ с названием поля, снимок не пишется', async () => {
    const cms = await stub({ teachers: { records: d.teachers!.records.map((r) => ({ ...r, mystery: 'x' })) } });
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, `съём прошёл с неизвестным полем:\n${run.output}`).not.toBe(0);
    expect(run.output).toMatch(/teachers\.mystery/);
    expect(run.output, 'отказ не говорит, куда добавить решение').toMatch(/FIELD_MAP.*UNMAPPED_SCHEMA_FIELDS/);
    expect(existsSync(join(dir, 'snapshot.json'))).toBe(false);
  });

  it('медиа неподдерживаемой формы — отказ, а не пропавшее фото', async () => {
    const cms = await stub({ teachers: { records: d.teachers!.records.map((r) => ({ ...r, photo: 17 })) } });
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, `съём прошёл с фото-числом:\n${run.output}`).not.toBe(0);
    expect(run.output).toMatch(/teachers\.photo/);
  });

  it('преподаватель проведения без legacy_id — отказ, а не ссылка в никуда', async () => {
    const broken: StubCollection = {
      records: d['schedule-entries']!.records.map((r) => ({ ...r, teachers: [{ id: 5, documentId: 'x', name: 'Без идентификатора' }] })),
    };
    const cms = await stub({ 'schedule-entries': broken });
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, `съём прошёл с неполной связью:\n${run.output}`).not.toBe(0);
    expect(run.output).toMatch(/schedule_entries\.teachers.*запись ev-001/);
  });

  it('изображение семинара из списка из одного элемента сохраняется', async () => {
    const cms = await stub({ seminars: listed('seminars', 'image') });
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, run.output).toBe(0);
    expect(typesOf(readSnapshot(dir)).seminars!.map((s) => s.images)).toEqual(
      Array.from({ length: 4 }, (_, i) => [`/uploads/img-${i + 1}.webp`]),
    );
  });


  it('медиа с пустым адресом — отказ, а не пропавшее изображение', async () => {
    const cms = await stub({ teachers: { records: d.teachers!.records.map((r) => ({ ...r, photo: { ...media(1), url: '' } })) } });

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: outDir() });

    expect(run.status, run.output).not.toBe(0);
    expect(run.output).toMatch(/teachers\.photo/);
  });

  it('ключ-источник отсутствует в ответе — отказ с названием поля и записи', async () => {
    const cms = await stub({ teachers: { records: d.teachers!.records.map((r) => without(r, 'bio')) } });
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, `съём прошёл без ключа bio:\n${run.output}`).not.toBe(0);
    expect(run.output).toMatch(/teachers\.bio_html ← bio.*teach-001/);
    expect(existsSync(join(dir, 'snapshot.json'))).toBe(false);
  });

  it('null и пустая коллекция в ключе-источнике — не отказ', async () => {
    const cms = await stub({
      teachers: { records: d.teachers!.records.map((r) => ({ ...r, photo: null })) },
      seminars: { records: d.seminars!.records.map((r) => ({ ...r, image: [], teachers: [] })) },
    });

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: outDir() });

    expect(run.status, run.output).toBe(0);
  });

  it('сохраняет заполненные «Рекомендации» семинара как feature-поле', async () => {
    const cms = await stub({ seminars: { records: d.seminars!.records.map((r, i) => ({ ...r, recommendations: i === 1 ? '<p>Совет</p>' : null })) } });
    const dir = outDir();

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, run.output).toBe(0);
    expect(typesOf(readSnapshot(dir)).seminars?.find((record) => record.slug === 'sem-002')?.recommendations).toBe('<p>Совет</p>');
  });

  it('состояние документов переносится в снимок', async () => {
    const cms = await stub({ seminars: { records: d.seminars!.records.map((r, i) => ({ ...r, documents_state: i < 2 ? 'unconfirmed' : null })) } });
    const dir = outDir();
    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

    expect(run.status, run.output).toBe(0);
    expect(typesOf(readSnapshot(dir)).seminars?.filter((record) => record.documents_state === 'unconfirmed')).toHaveLength(2);
  });

  it('структурированные документы и вложенные реестры проходят из CMS в снимок', async () => {
    const cms = await stub({ seminars: { records: d.seminars!.records.map((r, i) => i === 0 ? {
      ...r, content_format: 'structured', full_text: null, documents_state: 'issued',
      documents: [{ document: 'Удостоверение', issuer_unknown: true, prior_education: 'medical', registry: [{ name: 'ФИС ФРДО', subject: 'document', url: 'https://example.org/#registry' }] }],
      training_registries: [{ name: 'IAHE', subject: 'training', url: 'https://example.org/#training' }],
      nmo: { status: 'possible', url: 'https://example.org/#nmo' },
    } : r) } });
    const dir = outDir();
    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
    expect(run.status, run.output).toBe(0);
    const seminar = typesOf(readSnapshot(dir)).seminars?.find((record) => record.slug === 'sem-001');
    expect(seminar?.documents).toEqual([{ document: 'Удостоверение', issuer_unknown: true, prior_education: 'medical', registry: [{ name: 'ФИС ФРДО', subject: 'document', url: 'https://example.org/#registry' }] }]);
    expect(seminar?.training_registries).toEqual([{ name: 'IAHE', subject: 'training', url: 'https://example.org/#training' }]);
    expect(seminar?.nmo).toEqual({ status: 'possible', url: 'https://example.org/#nmo' });
  });

  it('снимает отдельную обложку статьи и сохраняет файл обложки в снимке', async () => {
    const records = d.articles!.records.map((record, index) => ({
      ...record,
      image: index === ARTICLE_COUNT - 1 ? null : record.image,
      seo: { ...(record.seo as object), og_image: index === 0 ? media(ARTICLE_COUNT + 1) : null },
    }));
    const cms = await stub({ articles: { records } });
    const dir = outDir();
    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
    expect(run.status, run.output).toBe(0);
    const snapshot = readSnapshot(dir);
    expect(typesOf(snapshot).articles?.[0]?.og_image).toBe(`/uploads/img-${ARTICLE_COUNT + 1}.webp`);
    expect(typesOf(snapshot).articles?.[1]).not.toHaveProperty('og_image');
    expect((snapshot.content as SnapshotContent).media).toContainEqual(expect.objectContaining({
      ref: `/media/uploads/img-${ARTICLE_COUNT + 1}.webp`,
    }));
  });

  it('заполненный seo.noindex назван в выводе', async () => {
    const cms = await stub({ articles: { records: d.articles!.records.map((r, i) => ({ ...r, seo: { ...(r.seo as object), noindex: i < 3 } })) } });

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: outDir() });

    expect(run.status, run.output).toBe(0);
    expect(run.output).toMatch(/articles\.seo\.noindex — с данными в 3 /);
  });

  it('несколько классов отказа — одним сообщением', async () => {
    const cms = await stub({
      teachers: { records: d.teachers!.records.map((r) => ({ ...r, mystery: 'x' })) },
      seminars: { records: d.seminars!.records.map((r) => ({ ...r })) },
    });

    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: outDir() });

    expect(run.status).not.toBe(0);
    expect(run.output).toMatch(/поля CMS без решения: teachers\.mystery/s);
  });
});

// seminar-content-and-occurrence-model: exercise the CLI, not its private mapRecord.
describe('historical exceptions survive actual live snapshot capture', () => {
  it('pinned capture carries the explicit historical registry in its identified artifact', async () => {
    const dir = outDir();
    const run = await runCapture({ CONTENT_SNAPSHOT_DIR: dir });
    expect(run.status, run.output).toBe(0);
    const captured = readSnapshot(dir) as { content: SnapshotContent; fingerprint: string };
    expect(captured.content.historicalExceptions?.length ?? 0).toBeGreaterThan(0);
    expect(captured.fingerprint).toBe(contentFingerprint(captured.content));
    const zero = captured.content.types.schedule_entries.find((record) => record.isFree === false && record.newPrice === 0);
    expect(zero).toBeDefined();
    const withoutRegistry = structuredClone(captured.content);
    delete withoutRegistry.historicalExceptions;
    expect(captured.fingerprint).not.toBe(contentFingerprint(withoutRegistry));
  });

  it('keeps logical document identity alongside publication and update timestamps', async () => {
    const cms = await stub();
    const dir = outDir();
    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
    expect(run.status, run.output).toBe(0);
    const captured = typesOf(readSnapshot(dir)).schedule_entries![0]!;
    expect(captured.documentId).toBe('ev-doc-1');
    expect(captured.publishedAt).toBe('2026-02-01T00:00:00.000Z');
    expect(captured.updatedAt).toBe('2026-02-01T00:00:00.000Z');
  });

  it.each([null, ''])('live capture emits snapshot v2 and preserves duration %j without an exception', async (duration) => {
    const source = dataset();
    source['schedule-entries']!.records[0]!.duration = duration;
    source.seminars!.records[0]!.duration = null;
    const cms = await stub(source);
    const dir = outDir();
    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
    expect(run.status, run.output).toBe(0);
    const captured = readSnapshot(dir) as { content: SnapshotContent; contractVersion?: number };
    expect(captured.contractVersion).toBe(2);
    expect(captured.content.types.schedule_entries[0].duration).toBe(duration);
    expect(captured.content.types.seminars[0].duration).toBeNull();
    expect(captured.content.historicalExceptions ?? []).toEqual([]);
  });

  it('new paid zero stops capture and does not leave an accepted artifact', async () => {
    const source = dataset();
    source['schedule-entries']!.records[0]!.price = 0;
    const cms = await stub(source);
    const dir = outDir();
    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
    expect(run.status, run.output).not.toBe(0);
    expect(run.output).toMatch(/price/);
    expect(run.output).toMatch(/ev-doc-1|ev-001|\b1\b/);
    expect(existsSync(join(dir, 'snapshot.json'))).toBe(false);
  });

  it('reviewed registry file plus separate byte pin enters the identified live artifact', async () => {
    const source = dataset();
    const cms = await stub(source);
    const dir = outDir();
    const first = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
    expect(first.status, first.output).toBe(0);
    const projected = typesOf(readSnapshot(dir)).schedule_entries![0]!;
    // Independent expected projection: identity must not disappear in mapRecord.
    projected.documentId = 'ev-doc-1';
    projected.price = 0;
    const registry = [{
      documentId: 'ev-doc-1', publishedAt: projected.publishedAt, updatedAt: projected.updatedAt,
      condition: 'paid-zero-price',
      recordFingerprint: contentFingerprint({ types: { schedule_entries: [projected] }, media: [] }),
    }];
    const path = join(dir, 'reviewed-exceptions.json');
    const bytes = JSON.stringify(registry);
    writeFileSync(path, bytes);
    source['schedule-entries']!.records[0]!.price = 0;
    const run = await runCapture({
      CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir,
      CONTENT_HISTORICAL_EXCEPTIONS_FILE: path,
      CONTENT_HISTORICAL_EXCEPTIONS_SHA256: createHash('sha256').update(bytes).digest('hex'),
    });
    expect(run.status, run.output).toBe(0);
    const captured = readSnapshot(dir) as { content: SnapshotContent; fingerprint: string };
    expect(captured.content.historicalExceptions).toEqual(registry);
    expect(captured.content.types.schedule_entries[0].isFree).toBe(false);
    expect(captured.content.types.schedule_entries[0].price).toBe(0);
    expect(captured.fingerprint).toBe(contentFingerprint(captured.content));
    const withoutRegistry = structuredClone(captured.content);
    delete withoutRegistry.historicalExceptions;
    expect(captured.fingerprint).not.toBe(contentFingerprint(withoutRegistry));
  });

  it('registry file with a mismatched external pin is rejected before writing a snapshot', async () => {
    const cms = await stub();
    const dir = outDir();
    const path = join(dir, 'untrusted-exceptions.json');
    writeFileSync(path, '[]');
    const run = await runCapture({
      CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir,
      CONTENT_HISTORICAL_EXCEPTIONS_FILE: path,
      CONTENT_HISTORICAL_EXCEPTIONS_SHA256: '0'.repeat(64),
    });
    expect(run.status, run.output).not.toBe(0);
    expect(existsSync(join(dir, 'snapshot.json'))).toBe(false);
  });
});

describe('семинар проведения: идентичность снимков', () => {
  it('живой захват сохраняет documentId и определяет программу и институт связанного семинара', async () => {
    const d = dataset();
    const seminars = d.seminars!.records.map((r, i) => i === 1 ? { ...r, course_group: ref('cg', 2, 'Программа 2') } : r);
    const groups = d['course-groups']!.records.map((r, i) => i === 1 ? { ...r, institute: ref('inst', 2, 'Институт 2') } : r);
    const events = d['schedule-entries']!.records.map((r) => ({ ...r, seminar: ref('sem', 2, 'Семинар 2') }));
    const cms = await stub({ seminars: { records: seminars }, 'course-groups': { records: groups }, 'schedule-entries': { records: events } });
    const dir = outDir();
    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
    expect(run.status, run.output).toBe(0);
    const entry = typesOf(readSnapshot(dir)).schedule_entries![0]!;
    expect(entry.seminar).toMatchObject({ documentId: 'sem-doc-2', slug: 'sem-002' });
    expect(entry.program).toMatchObject({ slug: 'cg-002' });
    expect(entry.institute).toMatchObject({ name: 'Институт 2' });
  });

  it('живой захват отклоняет неизвестный documentId, даже если slug совпадает', async () => {
    const d = dataset();
    const events = d['schedule-entries']!.records.map((r) => ({ ...r, seminar: { ...ref('sem', 1, 'Семинар 1'), documentId: 'unknown' } }));
    const cms = await stub({ 'schedule-entries': { records: events } });
    const dir = outDir();
    const diagnosticFile = join(dir, 'capture-diagnostic.json');
    const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir,
      IKPK_REFRESH_DIAGNOSTIC_FILE: diagnosticFile });
    expect(run.status).not.toBe(0);
    expect(existsSync(join(dir, 'snapshot.json'))).toBe(false);
    const diagnostic = JSON.parse(readFileSync(diagnosticFile, 'utf8')) as {
      entries: { type: string; recordId: string; documentId?: string; rule: string }[];
    };
    expect(diagnostic.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'schedule', recordId: '1', documentId: 'ev-doc-1', rule: 'broken-relation' }),
    ]));
  });

  it('контракт старого снимка допускает только однозначную связь по slug и защищает плоский маршрут', async () => {
    const contract = await contractModule();
    const snapshot = structuredClone(pinnedSnapshot());
    const types = (snapshot.content as { types: Record<string, Record<string, unknown>[]> }).types;
    const event = types.schedule_entries![0]!;
    const relation = event.seminar as { slug: string };
    expect(contract.validateSnapshotContract(snapshot as never).violations.filter((v) => v.type === 'schedule' && v.recordId === String(event.legacy_id ?? event.slug ?? event.documentId ?? event.id) && v.rule === 'broken-relation')).toHaveLength(0);
    const original = types.seminars!.find((row) => row.slug === relation.slug)!;
    types.seminars!.push({ ...original, legacy_id: 'duplicate-seminar', course_group_legacy_id: 'other-program' });
    const violations = contract.validateSnapshotContract(snapshot as never).violations;
    expect(violations.some((v) => v.type === 'schedule' && v.rule === 'broken-relation')).toBe(true);
    expect(violations.some((v) => v.type === 'seminars' && v.rule === 'duplicate-identifier')).toBe(true);
  });
});

describe('site phones through live capture and offline Astro build', () => {
  it('each independent edit changes the fingerprint and reaches its own HTML sections', async () => {
    const records = dataset().pages.records;
    const contact = records[0]!;
    const organization = records[1]!;
    Object.assign(organization, { slug: organizationSlug, legacy_id: organizationSlug, center_phone: '', manager_phone: null });
    const sections = ['Основные сведения', 'Структура и органы управления'];
    const sourcePanels = JSON.parse(readFileSync(join(WEB_ROOT, '../fixtures/content-snapshot/collapsible_panels.json'), 'utf8'))['/' + organizationSlug];
    const makeBody = (embedded: boolean) => sections.map((title) =>
      '<div data-state="closed"><button class="collapsible_trigger"><h2 data-collapsible-title="true">' +
      title + '</h2></button>' + (embedded ? '<div class="collapsible_content">' + sourcePanels[title] + '</div>' : '') + '</div>'
    ).join('') + '<p>' + editorialPhone + '</p>';

    const states = [
      { center: '+78125550101', manager: '+79815550202', centerText: '+7 (812) 555-01-01', managerText: '+7 981 555-02-02' },
      { center: '+78125550303', manager: '+79815550202', centerText: '+7 (812) 555-03-03', managerText: '+7 981 555-02-02' },
      { center: '+78125550303', manager: '+79815550404', centerText: '+7 (812) 555-03-03', managerText: '+7 981 555-04-04' },
    ];
    const fingerprints = [];
    for (const [index, state] of [...states, states[2]!].entries()) {
      Object.assign(contact, { center_phone: state.center, manager_phone: state.manager });
      organization.body = makeBody(index === 3);
      const cms = await stub({ pages: { records } });
      const dir = outDir();
      try {
        const result = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
        expect(result.status, result.output).toBe(0);
        const snapshot = readSnapshot(dir);
        if (index < states.length) fingerprints.push(snapshot.fingerprint);
        expect(typesOf(snapshot).static_pages!.find((page) => page.slug === 'kontakty'))
          .toMatchObject({ center_phone: state.center, manager_phone: state.manager });
        if (index === 1) continue;

        await cms.close();
        const dist = join(dir, 'dist');
        const build = () => execFileSync(join(WEB_ROOT, 'node_modules/.bin/astro'), ['build', '--outDir', dist], {
          cwd: WEB_ROOT, env: { ...process.env, CONTENT_SNAPSHOT_DIR: dir, CMS_URL: cms.url }, timeout: 120_000, stdio: 'pipe',
        });
        build();
        assertSitePhoneOutput(dist, [state.center, state.centerText], [state.manager, state.managerText]);
        if (index === 2) {
          // A second build from the same captured artifact works after the CMS stops.
          build();
          assertSitePhoneOutput(dist, [state.center, state.centerText], [state.manager, state.managerText]);
        }
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
    expect(new Set(fingerprints).size).toBe(states.length);
  }, 420_000);

  it.each(['missing', 'duplicate', 'invalid'])('refuses %s published contacts before writing a snapshot', async (failure) => {
    const records = dataset().pages.records;
    if (failure === 'missing') records.shift();
    if (failure === 'duplicate') records.push({ ...records[0], id: 8, documentId: 'another-contact' });
    if (failure === 'invalid') records[0]!.manager_phone = '8 (981) 555-02-02';
    const cms = await stub({ pages: { records } });
    const dir = outDir();
    try {
      const result = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
      expect(result.status, result.output).not.toBe(0);
      expect(result.output).toMatch(failure === 'invalid' ? /manager_phone|менеджер/i : /kontakty|контакт/i);
      expect(existsSync(join(dir, 'snapshot.json'))).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('редактируемое содержимое организации в живом снимке', () => {
  it('публикует разделы организации, видимость преподавателя, реквизиты продавца и текст политики', async () => {
    const source = dataset();
    const pages = source.pages!.records;
    const organization = pages.find((page) => page.slug === 'page-002')!;
    Object.assign(organization, {
      slug: organizationSlug,
      legacy_id: organizationSlug,
      title: 'Сведения об организации',
      body: '<p>Вступительный текст страницы сведений.</p>',
      organization_sections: [
        {
          anchor: 'about',
          legacy_anchor: 'section-1',
          title: 'Основные сведения',
          visible: true,
          kind: 'basic',
          body: '<p>Текст раздела сведений.</p>',
          details: [{ label: 'Лицензия', value: 'ЛИ-123', phone_source: null }],
          programs: [],
        },
        {
          anchor: 'education',
          legacy_anchor: 'section-4',
          title: 'Образование',
          visible: true,
          kind: 'education',
          body: '<p>Текст раздела образования.</p>',
          details: [],
          programs: [{ name: 'Психология', duration: '3 года', format: 'Заочная' }],
        },
      ],
    });

    const books = pages.find((page) => page.slug === 'knigi-i-uchebnye-materialy')!;
    Object.assign(books, {
      seller_name: 'ИП Редакционный',
      seller_inn: '781234567890',
      seller_ogrnip: '321780000000001',
    });

    pages.push({
      ...without(base('page', 5, 'Политика конфиденциальности'), 'name'),
      slug: 'politika-konfidencialnosti',
      legacy_id: 'politika-konfidencialnosti',
      title: 'Политика конфиденциальности',
      body: '<h2>Редакция политики</h2><p>Обновлённый текст и ссылки.</p>',
      seo: seo('Политика конфиденциальности'),
      center_phone: null,
      manager_phone: null,
      show_privacy_previous_edition: false,
    });

    const teachers = source.teachers!.records;
    Object.assign(teachers[0]!, { hidden_from_listings: true });

    const cms = await stub({ pages: { records: pages }, teachers: { records: teachers } });
    const dir = outDir();
    try {
      const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });

      expect(run.status, `опубликованный снимок не собран:\n${run.output}`).toBe(0);
      const pageQuery = new URLSearchParams(cms.requests.find((request) => request.endpoint === 'pages')!.query.slice(1));
      expect(pageQuery.get('populate[organization_sections][populate][details]')).toBe('true');
      expect(pageQuery.get('populate[organization_sections][populate][programs]')).toBe('true');

      const types = typesOf(readSnapshot(dir));
      const capturedPages = types.static_pages!;
      const capturedOrganization = capturedPages.find((page) => page.slug === organizationSlug)!;
      const sections = capturedOrganization.organization_sections as Record<string, unknown>[];
      expect(sections.map(({ anchor, legacy_anchor }) => [anchor, legacy_anchor])).toEqual([
        ['about', 'section-1'],
        ['education', 'section-4'],
      ]);
      expect(sections[0]).toMatchObject({
        title: 'Основные сведения',
        kind: 'basic',
        visible: true,
        body_html: '<p>Текст раздела сведений.</p>',
        details: [{ label: 'Лицензия', value: 'ЛИ-123', phone_source: null }],
      });
      expect(sections[1]).toMatchObject({
        title: 'Образование',
        kind: 'education',
        programs: [{ name: 'Психология', duration: '3 года', format: 'Заочная' }],
      });

      expect(capturedPages.find((page) => page.slug === 'knigi-i-uchebnye-materialy')).toMatchObject({
        body_html: defaultBookPage.body,
        seller_name: 'ИП Редакционный',
        seller_inn: '781234567890',
        seller_ogrnip: '321780000000001',
      });
      expect(capturedPages.find((page) => page.slug === 'politika-konfidencialnosti')).toMatchObject({
        body_html: '<h2>Редакция политики</h2><p>Обновлённый текст и ссылки.</p>',
        show_privacy_previous_edition: false,
      });
      expect(types.teachers!.find((teacher) => teacher.legacy_id === 'teach-001'))
        .toMatchObject({ hidden_from_listings: true });

      const previousSnapshotDir = process.env.CONTENT_SNAPSHOT_DIR;
      try {
        process.env.CONTENT_SNAPSHOT_DIR = dir;
        vi.resetModules();
        const { getOrganizationSections } = await import('../src/lib/data');
        expect(getOrganizationSections()?.[0]?.details?.[0]?.phone_source).toBeNull();

        const snapshotPath = join(dir, 'snapshot.json');
        const captured = JSON.parse(readFileSync(snapshotPath, 'utf8'));
        const capturedOrganization = captured.content.types.static_pages.find((page: { slug: string }) => page.slug === organizationSlug);
        capturedOrganization.organization_sections[0].details[0].phone_source = 'fax';
        writeFileSync(snapshotPath, JSON.stringify(captured));
        vi.resetModules();
        const invalidValueData = await import('../src/lib/data');
        expect(() => invalidValueData.getOrganizationSections()).toThrow(/неизвестный phone_source/);

        capturedOrganization.organization_sections[0].kind = 'education';
        capturedOrganization.organization_sections[0].details[0].phone_source = 'center';
        writeFileSync(snapshotPath, JSON.stringify(captured));
        vi.resetModules();
        const invalidScopeData = await import('../src/lib/data');
        expect(() => invalidScopeData.getOrganizationSections()).toThrow(/неизвестный phone_source/);
      } finally {
        if (previousSnapshotDir === undefined) delete process.env.CONTENT_SNAPSHOT_DIR;
        else process.env.CONTENT_SNAPSHOT_DIR = previousSnapshotDir;
        vi.resetModules();
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('refuses a configured section when deep nested detail fields were not returned', async () => {
    const source = dataset();
    const organization = source.pages!.records.find((page) => page.slug === 'page-002')!;
    Object.assign(organization, {
      slug: organizationSlug,
      legacy_id: organizationSlug,
      title: 'Сведения об организации',
      body: '<p>Вступительный текст страницы сведений.</p>',
      organization_sections: [{
        anchor: 'about',
        legacy_anchor: 'section-1',
        title: 'Основные сведения',
        visible: true,
        kind: 'basic',
        body: '<p>Текст раздела сведений.</p>',
        programs: [],
      }],
    });

    const cms = await stub({ pages: { records: source.pages!.records } });
    const dir = outDir();
    try {
      const run = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
      expect(run.status, run.output).toBe(1);
      expect(run.output).toMatch(/organization_sections\[0\]\.details is missing/);
      expect(existsSync(join(dir, 'snapshot.json'))).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('published Open Graph metadata through capture and build', () => {
  it('renders unique OG properties on article, program and seminar URLs', async () => {
    const source = dataset();
    const customImage = { ...media(ARTICLE_COUNT + 1), width: 1440, height: 1080, alternativeText: 'Описание обложки из медиатеки' };
    const collections = ['articles', 'course-groups', 'seminars'] as const;
    for (const collection of collections) {
      source[collection]!.records = source[collection]!.records.map((record, index) => ({
        ...record,
        seo: {
          ...(record.seo as object),
          og_title: index === 0 ? 'Заголовок карточки' : '  ',
          og_description: index === 0 ? '  ' : 'Описание карточки',
          og_image: index === 0 ? customImage : null,
        },
      }));
    }
    const uploads = Object.fromEntries(Array.from({ length: ARTICLE_COUNT + 1 }, (_, i) => [
      `/uploads/img-${i + 1}.webp`,
      { bytes: readFileSync(join(WEB_ROOT, 'public/books/ozon.webp')) },
    ]));
    const cms = await startCmsStub(source, uploads);
    stubs.push(cms);
    const dir = outDir();
    const dist = join(dir, 'dist');
    try {
      const capture = await runCapture({ CMS_URL: cms.url, CONTENT_SNAPSHOT_DIR: dir });
      expect(capture.status, `capture failed:\n${capture.output}`).toBe(0);
      for (const endpoint of ['articles', 'course-groups', 'seminars']) {
        const requests = cms.requests.filter((request) => request.endpoint === endpoint);
        expect(requests.length, `${endpoint}: REST boundary was not queried`).toBeGreaterThan(0);
        for (const request of requests) {
          const params = new URLSearchParams(request.query);
          expect(params.get('status'), `${endpoint}: published filter`).toBe('published');
          expect(params.get('populate[seo][populate][og_image]'), `${endpoint}: SEO OG image populate`).toBe('true');
        }
      }
      const isolatedWeb = join(dir, 'build-repo', 'web');
      const excluded = new Set(['node_modules', '.astro', '.snapshot', 'dist', 'dist-snapshot', 'public/media']);
      cpSync(WEB_ROOT, isolatedWeb, {
        recursive: true,
        filter: (path) => !excluded.has(path.slice(WEB_ROOT.length + 1)),
      });
      symlinkSync(join(WEB_ROOT, 'node_modules'), join(isolatedWeb, 'node_modules'), 'dir');
      symlinkSync(join(WEB_ROOT, '..', 'media-originals'), join(dir, 'build-repo', 'media-originals'), 'dir');
      symlinkSync(join(WEB_ROOT, '..', 'fixtures'), join(dir, 'build-repo', 'fixtures'), 'dir');
      symlinkSync(join(WEB_ROOT, '..', 'cms'), join(dir, 'build-repo', 'cms'), 'dir');
      execFileSync('npm', ['run', 'prebuild'], {
        cwd: isolatedWeb,
        env: { ...process.env, CONTENT_SNAPSHOT_DIR: dir },
        timeout: 180_000,
        stdio: 'pipe',
      });
      execFileSync(join(isolatedWeb, 'node_modules', '.bin', 'astro'), ['build', '--outDir', dist], {
        cwd: isolatedWeb,
        env: { ...process.env, CONTENT_SNAPSHOT_DIR: dir },
        timeout: 120_000,
        stdio: 'pipe',
      });
      const publishedImage = join(dist, 'media', 'uploads', `img-${ARTICLE_COUNT + 1}.webp`);
      expect(existsSync(publishedImage), 'individual OG image is absent from the published site').toBe(true);
      const dimensions = await sharp(publishedImage).metadata();
      const manifest = JSON.parse(readFileSync(join(isolatedWeb, 'src/lib/media-manifest.json'), 'utf8'));
      expect(manifest[`/media/uploads/img-${ARTICLE_COUNT + 1}.webp`]).toMatchObject({
        width: dimensions.width, height: dimensions.height,
      });
      expect(dimensions.width).toBeGreaterThan(0);
      expect(dimensions.height).toBeGreaterThan(0);
      const paths = [
        ['statyi/art-001', 'article', true], ['statyi/art-002', 'article', false],
        ['programmy/cg-001', 'website', true], ['programmy/cg-002', 'website', false],
        ['inst-001/cg-001', 'website', true], ['inst-001/cg-002', 'website', false],
        ['seminary/sem-001', 'website', true], ['seminary/sem-002', 'website', false],
        ['inst-001/cg-001/sem-001', 'website', true], ['inst-001/cg-001/sem-002', 'website', false],
      ] as const;
      for (const [path, type, custom] of paths) {
        const html = readFileSync(join(dist, path, 'index.html'), 'utf8');
        const tags = Array.from(html.matchAll(/<meta\s+[^>]*property="(og:[^"]+)"[^>]*>/g));
        const properties = ['title', 'description', 'image', 'url', 'type', 'site_name', 'locale', 'image:width', 'image:height', 'image:alt'];
        const value = (property: string) => {
          const matches = tags.filter((tag) => tag[1] === `og:${property}`);
          expect(matches, `${path} og:${property}`).toHaveLength(1);
          return matches[0]![0].match(/content="([^"]*)"/)?.[1];
        };
        for (const property of properties) value(property);
        const canonical = html.match(/<link\s+rel="canonical"\s+href="([^"]+)"/)?.[1];
        expect(value('url'), path).toBe(canonical);
        expect(value('type'), path).toBe(type);
        expect(value('site_name'), path).toBe('ИКПК');
        expect(value('locale'), path).toBe('ru_RU');
        const title = html.match(/<title>([^<]*)<\/title>/)?.[1];
        const description = html.match(/<meta\s+name="description"\s+content="([^"]*)"/)?.[1];
        expect(value('title'), path).toBe(custom ? 'Заголовок карточки' : title);
        expect(value('description'), path).toBe(custom ? description : 'Описание карточки');
        if (custom) {
          const imageUrl = new URL(value('image')!);
          expect(imageUrl.protocol, path).toBe('https:');
          expect(imageUrl.pathname, path).toBe(`/media/uploads/img-${ARTICLE_COUNT + 1}.webp`);
          expect(value('image:width'), path).toBe(String(dimensions.width));
          expect(value('image:height'), path).toBe(String(dimensions.height));
          expect(value('image:alt'), path).toBe('Описание обложки из медиатеки');
        } else {
          expect(value('image'), path).toMatch(/^https:\/\/[^/]+\/og-image\.png$/);
          expect(value('image:width'), path).toBe('1200');
          expect(value('image:height'), path).toBe('630');
          expect(value('image:alt'), path).toBe('Логотип и название Института клинической прикладной кинезиологии');
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 360_000);
});


it('classifies published OG text fields for each supported CMS type', () => {
  for (const type of ['articles', 'course_groups', 'seminars']) {
    const seo = { og_title: 'Заголовок карточки', og_description: 'Описание карточки' };
    expect(unknownRecordFields(type, { seo }), type).toEqual([]);
    for (const field of ['og_title', 'og_description']) {
      expect(FIELD_MAP.some((entry) => entry.type === type && entry.source === `seo.${field}`), `${type}.${field}`).toBe(true);
    }
  }
});
