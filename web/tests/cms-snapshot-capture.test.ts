import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertCaptureSnapshotContract, reportSnapshotContractError } from '../scripts/lib/capture-snapshot-contract.ts';
import { articleSeoDescriptionFallback } from '../scripts/lib/article-seo-fallback.ts';
import {
  MODULES,
  loadModule,
  type CaptureModule,
  type CaptureObservation,
  type ContractModule,
  type Snapshot,
  type TypeObservation,
} from './helpers/cms-content-publication-contract';

// Спека `cms-content-source`: требования «Снимок полон и снят на одном состоянии контента»,
// «Недоступный или неполный контент останавливает сборку», «Контракт данных проверяется до
// генерации страниц», «Снимок содержит только опубликованные записи».
//
// КРАСНЫЕ ПО ЗАМЫСЛУ: шага снятия снимка и проверки контракта ещё нет (tasks.md 3.4–3.8).

const captureModule = (): Promise<CaptureModule> => loadModule<CaptureModule>(MODULES.capture);
const contractModule = (): Promise<ContractModule> => loadModule<ContractModule>(MODULES.contract);

const demo193EmptySeoSnapshot = (): Snapshot => {
  const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '../../cms/src/lib/demo193-source-empty-fields.json'), 'utf8')) as {
    entries: { type: string; legacyId: string; slug: string }[];
  };
  return {
    referenceDate: '2026-10-15',
    content: {
      media: [],
      types: {
        articles: manifest.entries.filter((entry) => entry.type === 'article').map(({ legacyId, slug }) => ({
          id: legacyId,
          legacy_id: legacyId,
          slug,
          title: 'Title',
          body_html: '<p>Body</p>',
          page_title: null,
          page_description: null,
          image: '/media/article.jpg',
        })),
      },
    },
  };
};

const demo193NormalizedSeoSnapshot = (): Snapshot => {
  const snapshot = demo193EmptySeoSnapshot();
  for (const article of snapshot.content.types.articles ?? []) {
    delete article.page_title;
    delete article.page_description;
    article.seo_title = article.title;
    article.seo_description = 'Body';
  }
  return snapshot;
};

const records = (n: number, prefix = 'r'): Record<string, unknown>[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${prefix}-${i + 1}` }));

const observationOf = (types: TypeObservation[], overrides: Partial<CaptureObservation> = {}): CaptureObservation => ({
  types,
  stateAtStart: 'state-1',
  stateAtEnd: 'state-1',
  reachable: true,
  ...overrides,
});

/** Полный корректный обход всех каркасных типов — опора для одиночных мутаций. */
const healthyTypes = (): TypeObservation[] => [
  { type: 'institutes', declaredCount: 2, records: records(2, 'inst'), pages: [1] },
  { type: 'programs', declaredCount: 3, records: records(3, 'prog'), pages: [1] },
  { type: 'seminars', declaredCount: 4, records: records(4, 'sem'), pages: [1, 2] },
  { type: 'articles', declaredCount: 68, records: records(68, 'art'), pages: [1, 2, 3] },
  { type: 'teachers', declaredCount: 5, records: records(5, 'teach'), pages: [1] },
  { type: 'news', declaredCount: 0, records: [], pages: [1] },
];

const kinds = (failures: { kind: string }[]): string[] => failures.map((f) => f.kind);

describe('снятие снимка: полнота и одно состояние', () => {
  it('исправный обход проходит — иначе одиночные мутации ниже ничего не доказывают', async () => {
    const mod = await captureModule();
    const result = mod.assessCapture(observationOf(healthyTypes()));
    expect(result.failures).toEqual([]);
    expect(result.ok).toBe(true);
  });

  // Сценарий: полученное число записей меньше объявленного
  it('усечённый успешный ответ — неуспех, а не «контента стало меньше»', async () => {
    const mod = await captureModule();
    const types = healthyTypes();
    types[3] = { type: 'articles', declaredCount: 68, records: records(20, 'art'), pages: [1] };

    const result = mod.assessCapture(observationOf(types));
    expect(result.ok).toBe(false);
    expect(kinds(result.failures)).toContain('truncated');
    expect(result.failures.some((f) => f.type === 'articles')).toBe(true);
  });

  // Сценарий: контент изменился во время обхода
  it('различие состояния на начало и конец обхода отбрасывает снимок', async () => {
    const mod = await captureModule();
    const result = mod.assessCapture(
      observationOf(healthyTypes(), { stateAtStart: 'state-1', stateAtEnd: 'state-2' }),
    );
    expect(result.ok).toBe(false);
    expect(kinds(result.failures)).toContain('changed-during-capture');
  });

  // Сценарий: страница постраничной выдачи пропущена
  it('пропуск страницы постраничной выдачи — неуспех', async () => {
    const mod = await captureModule();
    const types = healthyTypes();
    types[3] = { type: 'articles', declaredCount: 68, records: records(68, 'art'), pages: [1, 3] };
    expect(kinds(mod.assessCapture(observationOf(types)).failures)).toContain('pagination-gap');
  });

  it('повтор страницы постраничной выдачи — тоже неуспех', async () => {
    const mod = await captureModule();
    const types = healthyTypes();
    types[3] = { type: 'articles', declaredCount: 68, records: records(68, 'art'), pages: [1, 2, 2] };
    expect(kinds(mod.assessCapture(observationOf(types)).failures)).toContain('pagination-gap');
  });
});

describe('снятие снимка: недоступный и неполный контент', () => {
  // Сценарий: система управления недоступна
  it('недоступная система управления — неуспех', async () => {
    const mod = await captureModule();
    const result = mod.assessCapture(observationOf([], { reachable: false }));
    expect(result.ok).toBe(false);
    expect(kinds(result.failures)).toContain('unreachable');
  });

  // Сценарий: часть сущностей получена
  it('ошибка одного запроса при успехе остальных — неуспех, частичный снимок не собирается', async () => {
    const mod = await captureModule();
    const types = healthyTypes();
    types[2] = { type: 'seminars', declaredCount: 4, records: [], requestFailed: true };
    const result = mod.assessCapture(observationOf(types));
    expect(result.ok).toBe(false);
    expect(kinds(result.failures)).toContain('request-failed');
  });

  // Сценарий: пустой список каркасного типа
  it('пустой список семинаров — неуспех, а не сайт без каталога', async () => {
    const mod = await captureModule();
    const types = healthyTypes();
    types[2] = { type: 'seminars', declaredCount: 0, records: [], pages: [1] };
    const result = mod.assessCapture(observationOf(types));
    expect(result.ok).toBe(false);
    expect(kinds(result.failures)).toContain('below-minimum-cardinality');
  });

  it('минимальная мощность: каркасные типы больше нуля, законно пустые — ноль', async () => {
    const mod = await captureModule();
    for (const type of ['institutes', 'programs', 'seminars', 'articles', 'teachers']) {
      expect(mod.MINIMUM_CARDINALITY[type], `каркасный тип ${type}`).toBeGreaterThan(0);
    }
    for (const type of ['news', 'promos']) {
      expect(mod.MINIMUM_CARDINALITY[type], `законно пустой тип ${type}`).toBe(0);
    }
  });

  // Сценарий: последняя новость удалена
  it('объявленный ноль там, где ноль допустим, — законное состояние', async () => {
    const mod = await captureModule();
    const result = mod.assessCapture(observationOf(healthyTypes()));
    expect(result.ok).toBe(true);
  });

  // Сценарий: количество записей неизвестно
  it('неизвестное количество при пустом списке — неуспех: «ноль» и «не удалось узнать» различны', async () => {
    const mod = await captureModule();
    const types = healthyTypes();
    types[5] = { type: 'news', declaredCount: null, records: [], pages: [1] };
    const result = mod.assessCapture(observationOf(types));
    expect(result.ok).toBe(false);
    expect(kinds(result.failures)).toContain('unknown-count');
  });
});

describe('снимок содержит только опубликованные записи', () => {
  // Сценарии: черновик не попадает в снимок; снятая с публикации запись не попадает в снимок
  it('черновики и снятые с публикации записи в снимок не попадают', async () => {
    const mod = await captureModule();
    const source = [
      { id: 'a-1', publishedAt: '2026-01-01T00:00:00Z' },
      { id: 'a-2', publishedAt: null }, // черновик
      { id: 'a-3', publishedAt: '2026-01-01T00:00:00Z', unpublishedAt: '2026-02-01T00:00:00Z' },
    ];
    // Требование записано явно, а не оставлено на умолчание системы управления: шаг снятия
    // снимка обязан сам отбирать опубликованные.
    const selected = mod.selectPublished(source);

    expect(selected.map((r) => r.id)).toEqual(['a-1']);
  });
});

describe('контракт данных проверяется до генерации страниц', () => {
  const snapshotWith = (types: Record<string, Record<string, unknown>[]>): Snapshot => ({
    content: { types, media: [] },
    referenceDate: '2026-08-24',
  });

  const wholeArticle = (slug: string): Record<string, unknown> => ({
    slug,
    title: `Статья ${slug}`,
    body: '<p>тело</p>',
    page_title: 'Заголовок',
    page_description: 'Описание',
    image: `/media/${slug}.jpg`,
  });

  const wholeSnapshot = (): Snapshot =>
    snapshotWith({
      institutes: [{ slug: 'inst-1', title: 'Институт' }],
      programs: [{ slug: 'prog-1', title: 'Программа', institute: 'inst-1' }],
      seminars: [{ slug: 'sem-1', title: 'Семинар', program: 'prog-1' }],
      teachers: [{ slug: 'teach-1', name: 'Преподаватель', institute: 'inst-1' }],
      articles: [wholeArticle('alpha'), wholeArticle('beta')],
      schedule: [{ id: 'ev-1', seminar: 'sem-1', startAt: '2026-09-01', duration: '8 часов' }],
    });

  it('целый снимок нарушений не даёт — опора для одиночных мутаций', async () => {
    const mod = await contractModule();
    const result = mod.validateSnapshotContract(wholeSnapshot());
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
  });

  // Сценарий: запись без обязательного поля
  it('пустое описание страницы у статьи названо записью и полем', async () => {
    const mod = await contractModule();
    const snapshot = wholeSnapshot();
    (snapshot.content.types.articles[1] as Record<string, unknown>).page_description = '';

    const result = mod.validateSnapshotContract(snapshot);
    expect(result.ok).toBe(false);
    expect(result.violations).toContainEqual(
      expect.objectContaining({ type: 'articles', recordId: 'beta', field: 'page_description', rule: 'required-field-empty' }),
    );
  });

  // Сценарий: оборванная связь
  it('семинар без программы — неуспех с указанием записи', async () => {
    const mod = await contractModule();
    const snapshot = wholeSnapshot();
    delete (snapshot.content.types.seminars[0] as Record<string, unknown>).program;

    const result = mod.validateSnapshotContract(snapshot);
    expect(result.ok).toBe(false);
    expect(result.violations).toContainEqual(
      expect.objectContaining({ type: 'seminars', recordId: 'sem-1', rule: 'broken-relation' }),
    );
  });

  it('программа без института и преподаватель без института — тоже оборванные связи', async () => {
    const mod = await contractModule();
    const snapshot = wholeSnapshot();
    (snapshot.content.types.programs[0] as Record<string, unknown>).institute = 'inst-missing';
    (snapshot.content.types.teachers[0] as Record<string, unknown>).institute = 'inst-missing';

    const violations = mod.validateSnapshotContract(snapshot).violations;
    expect(violations.filter((v) => v.rule === 'broken-relation').map((v) => v.type).sort()).toEqual([
      'programs',
      'teachers',
    ]);
  });

  it('событие расписания без семинара — оборванная связь', async () => {
    const mod = await contractModule();
    const snapshot = wholeSnapshot();
    (snapshot.content.types.schedule[0] as Record<string, unknown>).seminar = 'sem-missing';
    expect(mod.validateSnapshotContract(snapshot).violations).toContainEqual(
      expect.objectContaining({ type: 'schedule', recordId: 'ev-1', rule: 'broken-relation' }),
    );
  });

  it('сопоставляет диагностику programs с documentId исходной course_groups записи', () => {
    const snapshot = snapshotWith({
      institutes: [{ slug: 'inst-1' }],
      course_groups: [{ id: 22, documentId: 'group-doc-22', slug: 'group-1', name: 'Group', institute: 'inst-missing' }],
    });
    const directory = mkdtempSync(join(tmpdir(), 'ikpk-refresh-diagnostic-test-'));
    const path = join(directory, 'diagnostic');
    vi.stubEnv('IKPK_REFRESH_DIAGNOSTIC_FILE', path);
    try {
      expect(() => {
        try { assertCaptureSnapshotContract(snapshot); } catch (error) { reportSnapshotContractError(error); }
      }).toThrow(/контракт снимка нарушен/);
      const diagnostic = JSON.parse(readFileSync(path, 'utf8'));
      expect(diagnostic).toMatchObject({ total: 1, entries: [
        expect.objectContaining({ type: 'programs', documentId: 'group-doc-22', rule: 'broken-relation' }),
      ] });
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('передаёт CMS номер проведения из нарушения контракта и сохраняет отказ', () => {
    const snapshot = wholeSnapshot();
    Object.assign(snapshot.content.types.schedule[0]!, { id: 72, slug: '73', seminar: 'sem-missing' });
    const directory = mkdtempSync(join(tmpdir(), 'ikpk-refresh-diagnostic-test-'));
    const path = join(directory, 'diagnostic');
    vi.stubEnv('IKPK_REFRESH_DIAGNOSTIC_FILE', path);
    try {
      expect(() => {
        try {
          assertCaptureSnapshotContract(snapshot);
        } catch (error) {
          reportSnapshotContractError(error);
        }
      }).toThrow(/контракт снимка нарушен/);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({
        version: 1, total: 1, truncated: false,
        entries: [expect.objectContaining({ type: 'schedule', recordId: '72', rule: 'broken-relation' })],
      });
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('передаёт ограниченную структурированную диагностику известных нарушений без содержимого записей', () => {
    const snapshot = wholeSnapshot();
    delete snapshot.content.types.schedule;
    snapshot.content.types.schedule_entries = [
      { id: 72, documentId: 'schedule-doc-72', slug: 'spring-72', seminar: 'sem-missing', price: -1 },
      { id: 73, documentId: 'schedule-doc-73', slug: 'spring-73', seminar: 'sem-missing', price: -2 },
    ];
    const directory = mkdtempSync(join(tmpdir(), 'ikpk-refresh-diagnostic-test-'));
    const path = join(directory, 'diagnostic');
    vi.stubEnv('IKPK_REFRESH_DIAGNOSTIC_FILE', path);
    try {
      expect(() => {
        try { assertCaptureSnapshotContract(snapshot); } catch (error) { reportSnapshotContractError(error); }
      }).toThrow(/контракт снимка нарушен/);
      const diagnostic = JSON.parse(readFileSync(path, 'utf8'));
      expect(diagnostic).toMatchObject({ version: 1, total: 2, truncated: false });
      expect(diagnostic.entries).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'schedule', recordId: '72', documentId: 'schedule-doc-72', rule: 'broken-relation' }),
        expect.objectContaining({ type: 'schedule', recordId: '72', documentId: 'schedule-doc-72', rule: 'invalid-value', field: 'price' }),
        expect.objectContaining({ type: 'schedule', recordId: '73', documentId: 'schedule-doc-73', rule: 'broken-relation' }),
      ]));
      expect(JSON.stringify(diagnostic)).not.toMatch(/sem-missing|price.*-1/);
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('показывает ограничение длинного списка, а CMS transport failure получает безопасный тип', () => {
    const snapshot = wholeSnapshot();
    snapshot.content.types.schedule = Array.from({ length: 24 }, (_, i) => ({
      id: 100 + i, documentId: `event-doc-${i}`, slug: `event-${i}`, seminar: 'sem-1', price: -1,
    }));
    const directory = mkdtempSync(join(tmpdir(), 'ikpk-refresh-diagnostic-test-'));
    const path = join(directory, 'diagnostic');
    vi.stubEnv('IKPK_REFRESH_DIAGNOSTIC_FILE', path);
    try {
      expect(() => {
        try { assertCaptureSnapshotContract(snapshot); } catch (error) { reportSnapshotContractError(error); }
      }).toThrow();
      const diagnostic = JSON.parse(readFileSync(path, 'utf8'));
      expect(diagnostic).toMatchObject({ total: 24, truncated: true });
      expect(diagnostic.entries).toHaveLength(20);
    } finally {
      const transportPath = join(directory, 'transport');
      vi.stubEnv('IKPK_REFRESH_DIAGNOSTIC_FILE', transportPath);
      const cause = Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
      try { reportSnapshotContractError(new Error('fetch failed', { cause })); } catch { /* expected */ }
      expect(JSON.parse(readFileSync(transportPath, 'utf8'))).toEqual({ version: 1, failureKind: 'cms-unavailable' });
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // Сценарий: повторяющийся идентификатор
  it('два семинара одной программы с одинаковым идентификатором — названы ОБЕ записи', async () => {
    const mod = await contractModule();
    const snapshot = wholeSnapshot();
    snapshot.content.types.seminars = [
      { slug: 'sem-1', documentId: 'seminar-1', title: 'Первый', program: 'prog-1' },
      { slug: 'sem-1', documentId: 'seminar-2', title: 'Второй', program: 'prog-1' },
    ];

    const result = mod.validateSnapshotContract(snapshot);
    expect(result.ok).toBe(false);
    const duplicate = result.violations.find((v) => v.rule === 'duplicate-identifier');
    expect(duplicate, 'нарушение duplicate-identifier не найдено').toBeDefined();
    expect(duplicate?.relatedRecordIds?.length, 'названы обе записи, а не одна').toBe(2);
    expect(duplicate?.relatedRecords?.map((row) => row.documentId)).toEqual(['seminar-1', 'seminar-2']);
  });

  it('считает физические строки с одним documentId и не теряет prevalidation записи за лимитом списка', () => {
    const snapshot = wholeSnapshot();
    delete snapshot.content.types.schedule;
    snapshot.content.types.schedule_entries = [
      { id: 501, documentId: 'same-occurrence-document', slug: 'occ-1', seminar: 'sem-1', price: 100, isFree: false, duration: '8 часов' },
      { id: 502, documentId: 'same-occurrence-document', slug: 'occ-2', seminar: 'sem-1', price: 100, isFree: false, duration: '8 часов' },
    ];
    const directory = mkdtempSync(join(tmpdir(), 'ikpk-refresh-diagnostic-test-'));
    const path = join(directory, 'diagnostic');
    vi.stubEnv('IKPK_REFRESH_DIAGNOSTIC_FILE', path);
    const extra = Array.from({ length: 60 }, (_, index) => ({
      type: 'schedule', recordId: String(1000 + index), rowId: 1000 + index,
      documentId: `orphan-${index}`, rule: 'broken-relation' as const,
    }));
    try {
      expect(() => {
        try { assertCaptureSnapshotContract(snapshot, undefined, undefined, extra); }
        catch (error) { reportSnapshotContractError(error); }
      }).toThrow(/контракт снимка нарушен/);
      const diagnostic = JSON.parse(readFileSync(path, 'utf8'));
      expect(diagnostic).toMatchObject({ version: 1, total: 62, truncated: true });
      const duplicateRows = diagnostic.entries.filter((entry: { documentId?: string }) => entry.documentId === 'same-occurrence-document');
      expect(duplicateRows.map((entry: { rowId: number }) => entry.rowId)).toEqual([501, 502]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

// ─── Спека `article-catalog`, требование «Целостность источника каталога» ────────────────
//
// Проверка выполняется на СНИМКЕ до генерации страниц и обязана быть выполнима без обращения
// к живой системе управления — иначе её результат перестаёт различать дефект кода и изменение
// контента.
describe('целостность источника каталога', () => {
  const catalogSnapshot = (articles: Record<string, unknown>[]): Snapshot => ({
    content: { types: { articles }, media: [] },
    referenceDate: '2026-08-24',
  });

  const catalogArticle = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    slug: 'kineziologiya',
    title: 'Кинезиология',
    body: '<p>тело</p>',
    page_title: 'Кинезиология — ИКПК',
    page_description: 'О кинезиологии',
    image: '/media/kin.jpg',
    ...over,
  });

  // Сценарий: обязательные поля заполнены
  it.each([
    ['slug'],
    ['title'],
    ['body'],
    ['page_title'],
    ['page_description'],
  ])('пустое поле %s статьи — нарушение контракта', async (field) => {
    const mod = await contractModule();
    const snapshot = catalogSnapshot([catalogArticle(), catalogArticle({ slug: 'vtoraya', [field]: '' })]);

    const violations = mod.validateSnapshotContract(snapshot).violations;
    expect(violations.some((v) => v.field === field && v.rule === 'required-field-empty'), field).toBe(true);
  });

  // Сценарий: идентификаторы уникальны и безопасны для адреса
  it('совпадающие slug статей — нарушение с указанием обеих записей', async () => {
    const mod = await contractModule();
    const snapshot = catalogSnapshot([catalogArticle(), catalogArticle()]);

    const duplicate = mod
      .validateSnapshotContract(snapshot)
      .violations.find((v) => v.rule === 'duplicate-identifier');
    expect(duplicate).toBeDefined();
    expect(duplicate?.relatedRecordIds?.length).toBe(2);
  });

  it.each([
    ['с пробелом', 'две статьи'],
    ['с кириллицей', 'кинезиология'],
    ['со слэшем', 'razdel/statya'],
    ['со знаком вопроса', 'statya?x=1'],
    ['с процентом', 'statya%20'],
  ])('slug %s изменится при кодировании адреса — нарушение', async (_label, slug) => {
    const mod = await contractModule();
    const violations = mod.validateSnapshotContract(catalogSnapshot([catalogArticle({ slug })])).violations;
    expect(violations.some((v) => v.rule === 'slug-not-url-safe'), slug).toBe(true);
  });

  it('обычный slug нарушением не считается — иначе проверка красит всё подряд', async () => {
    const mod = await contractModule();
    const result = mod.validateSnapshotContract(catalogSnapshot([catalogArticle({ slug: 'chto-takoe-kineziologiya' })]));
    expect(result.violations).toEqual([]);
  });

  it('строгий production-контракт остаётся красным, а demo193 helper принимает только точную legacy-когорту до или после fallback', async () => {
    const mod = await contractModule();
    const snapshot = demo193EmptySeoSnapshot();
    expect(mod.validateSnapshotContract(snapshot).violations).toHaveLength(132);
    expect(() => mod.assertSnapshotContract(snapshot)).toThrow(/page_title|page_description/);
    expect(() => mod.assertPrototypeDemo193SnapshotContract(
      snapshot,
      'b7b056d6a226b9caed224c737dad18dc366d47a0ec397e0ef0f1c66f61762be2',
    )).not.toThrow();
    const normalized = demo193NormalizedSeoSnapshot();
    expect(mod.validateSnapshotContract(normalized).violations).toEqual([]);
    expect(() => mod.assertPrototypeDemo193SnapshotContract(
      normalized,
      'b7b056d6a226b9caed224c737dad18dc366d47a0ec397e0ef0f1c66f61762be2',
    )).toThrow(/SEO description fallback mismatch/);
    expect(() => mod.assertPrototypeDemo193SnapshotContract(
      normalized,
      'b7b056d6a226b9caed224c737dad18dc366d47a0ec397e0ef0f1c66f61762be2',
      articleSeoDescriptionFallback,
    )).not.toThrow();
  });

  it('caller захвата остаётся строгим без явного SQL pin для prototype demo', () => {
    const snapshot = demo193EmptySeoSnapshot();
    expect(() => assertCaptureSnapshotContract(snapshot)).toThrow(/page_title|page_description/);
    expect(() => assertCaptureSnapshotContract(
      snapshot,
      'b7b056d6a226b9caed224c737dad18dc366d47a0ec397e0ef0f1c66f61762be2',
    )).not.toThrow();
    expect(() => assertCaptureSnapshotContract(snapshot, '0'.repeat(64))).toThrow(/SQL source pin/);
  });

  it('demo193 helper aligns missing SEO aliases with the strict validator field names', async () => {
    const mod = await contractModule();
    const snapshot = demo193EmptySeoSnapshot();
    for (const article of snapshot.content.types.articles ?? []) {
      delete article.page_title;
      delete article.page_description;
      delete article.seo_title;
      delete article.seo_description;
    }
    expect(mod.validateSnapshotContract(snapshot).violations).toHaveLength(132);
    expect(() => mod.assertPrototypeDemo193SnapshotContract(
      snapshot,
      'b7b056d6a226b9caed224c737dad18dc366d47a0ec397e0ef0f1c66f61762be2',
    )).not.toThrow();
  });

  it('demo193 exception rejects changed identities, newly empty required content, and wrong SQL pins', async () => {
    const mod = await contractModule();
    const sqlPin = 'b7b056d6a226b9caed224c737dad18dc366d47a0ec397e0ef0f1c66f61762be2';
    const wrongIdentity = demo193EmptySeoSnapshot();
    wrongIdentity.content.types.articles![0]!.legacy_id = 'other';
    expect(() => mod.assertPrototypeDemo193SnapshotContract(wrongIdentity, sqlPin)).toThrow(/unexpected|changed|identity missing/);

    const extraEmpty = demo193EmptySeoSnapshot();
    extraEmpty.content.types.articles![0]!.title = '';
    expect(() => mod.assertPrototypeDemo193SnapshotContract(extraEmpty, sqlPin)).toThrow(/unexpected/);
    expect(() => mod.assertPrototypeDemo193SnapshotContract(demo193EmptySeoSnapshot(), '0'.repeat(64))).toThrow(/SQL source pin/);
  });

  it('demo193 normalized fallback mode rejects modified cohort fallback values and new SEO holes', async () => {
    const mod = await contractModule();
    const sqlPin = 'b7b056d6a226b9caed224c737dad18dc366d47a0ec397e0ef0f1c66f61762be2';
    const mixedAliases = demo193NormalizedSeoSnapshot();
    mixedAliases.content.types.articles![0]!.page_title = null;
    expect(() => mod.assertPrototypeDemo193SnapshotContract(mixedAliases, sqlPin, articleSeoDescriptionFallback)).toThrow(/conflicting SEO aliases/);

    const changedTitle = demo193NormalizedSeoSnapshot();
    changedTitle.content.types.articles![0]!.seo_title = 'Not the title fallback';
    expect(() => mod.assertPrototypeDemo193SnapshotContract(changedTitle, sqlPin, articleSeoDescriptionFallback)).toThrow(/SEO title fallback mismatch/);

    const forgedDescription = demo193NormalizedSeoSnapshot();
    const forgedValue = 'Evil';
    expect(forgedValue).toHaveLength(String(forgedDescription.content.types.articles![0]!.seo_description).length);
    forgedDescription.content.types.articles![0]!.seo_description = forgedValue;
    expect(() => mod.assertPrototypeDemo193SnapshotContract(forgedDescription, sqlPin, articleSeoDescriptionFallback)).toThrow(/SEO description fallback mismatch/);

    const extraHole = demo193NormalizedSeoSnapshot();
    extraHole.content.types.articles!.push({
      legacy_id: 'outside-demo193-cohort',
      slug: 'outside-demo193-cohort',
      title: 'Outside cohort',
      body_html: '<p>Body</p>',
      page_title: null,
      page_description: null,
      image: '/media/outside.jpg',
    });
    expect(() => mod.assertPrototypeDemo193SnapshotContract(extraHole, sqlPin, articleSeoDescriptionFallback)).toThrow(/unexpected 2/);
  });

  // Сценарий: нарушение контракта останавливает сборку
  it('нарушение останавливает сборку и называет запись и условие', async () => {
    const mod = await contractModule();
    const snapshot = catalogSnapshot([catalogArticle({ slug: 'bez-opisaniya', page_description: '' })]);

    expect(() => mod.assertSnapshotContract(snapshot)).toThrow(/bez-opisaniya/);
    expect(() => mod.assertSnapshotContract(snapshot)).toThrow(/page_description/);
    // Целый снимок сборку не останавливает.
    expect(() => mod.assertSnapshotContract(catalogSnapshot([catalogArticle()]))).not.toThrow();
  });
});
