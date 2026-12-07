import { siteContactPhones } from '../src/lib/site-contact-phones.ts';
import { resolveSeminar } from '../src/lib/seminar-identity.ts';
import { articleSeoDescriptionFallback } from './lib/article-seo-fallback.ts';
import { assertStudentDocumentFormSnapshot } from './lib/student-document-form-snapshot.ts';
/**
 * Снятие снимка контента. Живой путь читает CMS по REST, когда `CMS_URL`/`STRAPI_URL` задан;
 * без адреса — закреплённая фикстура. Неудача живого захвата при заданном адресе — ОТКАЗ, а
 * не тихий переход на фикстуру (openspec/changes/cms-live-snapshot-capture).
 *
 * Имя скрипта входит в признак производителя снимка в проверках pipeline.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCaptureSnapshotContract, reportSnapshotContractError } from './lib/capture-snapshot-contract.ts';
import { validOccurrenceId } from './lib/content-contract.ts';
import {
  FIELD_MAP,
  SOURCE_TYPES,
  UNMAPPED_SCHEMA_FIELDS,
  UNMAPPED_SEO_FIELDS,
  checkFieldMapAgainstSchema,
  filledUnshownContentFields,
  hasValue,
  missingSourceFields,
  unknownRecordFields,
  type CmsSchema,
  type FieldMapEntry,
} from './lib/content-field-map.ts';
import { contentFingerprint, snapshotId, type DemoCaptureProof, type InitialProductionCaptureProof, type ProductionStaticCaptureProof, type Snapshot, type SnapshotContent } from './lib/content-snapshot.ts';
import { contentIdOf, readFromStore } from './lib/content-media-store.ts';
import { isPublishableMedia } from './lib/publishable-media.ts';
import { activeHistoricalExceptions, historicalExceptionsFromEnvironment, proposeHistoricalExceptions } from './lib/historical-exceptions.ts';

const webRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = join(webRoot, '..');
const outDir = process.env.CONTENT_SNAPSHOT_DIR || join(webRoot, '.snapshot');
const historyAuditOutput = process.env.CONTENT_HISTORY_AUDIT_OUTPUT;
if (historyAuditOutput) {
  if (process.argv[2] !== '--server-capture' || !isAbsolute(historyAuditOutput) ||
      resolve(dirname(historyAuditOutput)) !== resolve(outDir) || resolve(historyAuditOutput) === resolve(outDir, 'snapshot.json')) throw new Error('history audit requires a sealed server capture and a private output directory');
  const dir = lstatSync(outDir);
  if (!dir.isDirectory() || dir.isSymbolicLink() || (dir.mode & 0o077) !== 0 ||
      (typeof process.getuid === 'function' && dir.uid !== process.getuid())) throw new Error('history audit output directory must be private and owned by the operator');
  if (existsSync(join(outDir, 'snapshot.json'))) throw new Error('history audit must not overwrite an existing snapshot');
}

const cmsUrl = process.env.CMS_URL ?? process.env.STRAPI_URL ?? '';

interface SealedCaptureMedia {
  url: string;
  file: string;
  sha256: string;
  verifiedStoredSha256?: string;
}

interface Staging193Capture {
  directory: string;
  schemaRoot: string;
  profile: 'staging194' | 'initial-prod' | 'production-static';
  media: SealedCaptureMedia[];
  managedPdfs: { title: string; purpose: string; url: string; sha256: string; aliases?: string[]; bytes: Uint8Array }[];
  managedLegacyAliases: string[];
  managedSignedOfferAliases: string[];
  readback: { collections: Record<string, unknown[]>; schemaDigest: string };
  manifest: { capturedAt: string };
  proof: DemoCaptureProof | InitialProductionCaptureProof | ProductionStaticCaptureProof;
}

// An explicit sealed server input supersedes any earlier capture attempt. Invalidate the
// prior snapshot before bundle verification, which can fail before liveCapture starts.
if (process.argv[2] === '--server-capture') {
  rmSync(join(outDir, 'snapshot.json'), { force: true });
}

async function serverInput(): Promise<Staging193Capture | undefined> {
  const args = process.argv.slice(2);
  if (args.length === 0) return undefined;
  const profile = args.length === 2 ? 'staging194' : args[1] === '--profile' && ['initial-prod', 'production-static'].includes(args[2]) ? args[2] : '';
  const bundle = profile === 'staging194' ? args[1] : args[3];
  if (args[0] !== '--server-capture' || !profile || args.length !== (profile === 'staging194' ? 2 : 4) || cmsUrl) {
    throw new Error('server capture requires its fixed profile, sealed bundle, and no CMS_URL');
  }
  const verifier = await import('../../scripts/lib/staging193-capture-bundle.mjs');
  const schemaRoot = process.env.CONTENT_CAPTURE_SCHEMA_ROOT && profile === 'production-static'
    ? resolve(process.env.CONTENT_CAPTURE_SCHEMA_ROOT) : join(repoRoot, 'cms', 'src');
  if (!isAbsolute(schemaRoot) || !lstatSync(schemaRoot).isDirectory() || lstatSync(schemaRoot).isSymbolicLink()) {
    throw new Error('server capture schema root must be a real directory');
  }
  const capture = profile === 'staging194'
    ? verifier.verifyStaging193Bundle(bundle!, schemaRoot)
    : profile === 'initial-prod'
      ? verifier.verifyInitialProdBundle(bundle!, schemaRoot)
      : verifier.verifyProductionStaticBundle(bundle!, schemaRoot);
  return { ...capture, profile, schemaRoot } as unknown as Staging193Capture;
}

// Digest emitted by the sealed capture verifier for the pinned pre-OG CMS schema. This is the
// schema-root digest, not the git-export digest used by the paired release operator.
const LEGACY_OG_TEXT_SCHEMA_DIGEST = '22054a4401f784c3067735f1c4477ce23b579d07eeb4318317a8221984df2013';
const serverCapture = await serverInput();

/**
 * Предел ожидания ОДНОГО обращения к CMS.
 *
 * Было 15 секунд — «недоступная CMS обязана быть быстрым отказом, а не подвисанием». Замысел
 * верен, но число смешивало два разных состояния: «порт закрыт» и «жива, но медленная». Первое
 * отказывает мгновенно само (ECONNREFUSED), таймаут для этого не нужен вовсе; второе на нашей
 * машине в 15 секунд не укладывается.
 *
 * Измерено на стенде 23.09.2026 через туннель (948 МБ памяти, узкий канал), ответы прогретой
 * CMS: teachers 18,3 с, articles 16,2 с, pages 5,4 с, course-groups 4,5 с (холодным — 15,4 с),
 * остальные типы меньше пяти. То есть два типа из десяти не проходили порог ДАЖЕ прогретыми, и
 * съём срывался не по вине CMS, а по вине числа.
 *
 * Новое значение выбрано с запасом к худшему замеру, а не подогнано под него: машина медленнее
 * под нагрузкой, и повторять эту правку при каждом росте контента не хочется.
 */
const CMS_REQUEST_TIMEOUT_MS = 120_000;

/**
 * Предел на ВЕСЬ съём — отдельно от предела на один запрос, и по другой причине.
 *
 * Предыдущий предел в 15 секунд служил сразу двум целям: ограничивал один запрос и заодно
 * держал общее время маленьким. Подняв его до 120 с, вторую цель пришлось назвать отдельно:
 * последний живой снимок тянул 132 медиафайла плюс постраничные выборки по десяти типам, и
 * при деградирующей CMS это сотни запросов по две минуты каждый.
 *
 * Чем это кончается без своего предела — известно точно. Пусковой скрипт даёт работнику час
 * (`scripts/publication-launcher.mjs`, `timeout: 3_600_000`), и убитый по этому сроку процесс
 * даёт `result.status === null`, то есть `refuse('publication-worker-failed')` — ТОТ ЖЕ код
 * отказа, что и упавший работник. Оператор не отличает «съём не уложился» от «работник
 * сломался», а это ровно запрещённое правилами «не смогла проверить», выданное за вердикт.
 *
 * Поэтому съём отказывается сам и по имени, не дожидаясь анонимного убийства по сроку.
 * Двадцать минут — с большим запасом к замеру (весь прогретый обход десяти типов занял 55 с)
 * и с запасом же внутри часа, который делится с остальными шагами публикации.
 */
/*
 * Переопределяется окружением ровно ради проверяемости: сценарий «срок вышел» иначе требовал
 * бы двадцатиминутного теста, то есть не проверялся бы никогда. Оператору этот ключ не нужен
 * и нигде не объявлен — значение по умолчанию и есть рабочее.
 */
const CAPTURE_TOTAL_BUDGET_MS = Number(process.env.CAPTURE_TOTAL_BUDGET_MS ?? 1_200_000);

const captureStartedAt = Date.now();

/** Отказ по общему сроку: по имени и с числами, а не молчаливым убийством процесса. */
function assertWithinBudget(what: string): void {
  const spent = Date.now() - captureStartedAt;
  if (spent <= CAPTURE_TOTAL_BUDGET_MS) return;
  throw new Error(
    `живой захват не уложился в общий срок: ${Math.round(spent / 1000)} с ` +
      `при пределе ${Math.round(CAPTURE_TOTAL_BUDGET_MS / 1000)} с (остановлено на ${what}). ` +
      `CMS отвечает, но слишком медленно — это отказ съёма, а не поломка работника публикации.`,
  );
}
const cmsToken = process.env.CMS_TOKEN ?? process.env.STRAPI_API_TOKEN ?? '';

function copyPinned(): void {
  const pinned = join(repoRoot, 'fixtures', 'content-snapshot');
  const source = join(pinned, 'snapshot.json');
  if (!existsSync(source)) {
    throw new Error(`нет закреплённого снимка ${pinned}`);
  }

  // Контракт проверяется ДО записи, а не после. Прежний порядок — скопировать, потом проверить —
  // оставлял на диске снимок, не прошедший проверку: следующая сборка молча брала именно его,
  // потому что `prepare-snapshot.ts` контракт не запускает вовсе.
  const snap = JSON.parse(readFileSync(source, 'utf-8')) as Snapshot;
  assertCaptureSnapshotContract(snap);
  snap.origin = { kind: 'pinned' };

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'snapshot.json'), JSON.stringify(snap, null, 2));
  const panels = join(pinned, 'collapsible_panels.json');
  if (existsSync(panels)) cpSync(panels, join(outDir, 'collapsible_panels.json'));
  const urlMap = join(pinned, 'url_map.csv');
  if (existsSync(urlMap)) cpSync(urlMap, join(outDir, 'url_map.csv'));
  console.log(`snapshot:capture → используется закреплённая фикстура в ${outDir}`);
}

// ───────────────────────────────────────────────────────────── живой путь

function resolveSource(record: Record<string, unknown>, path: string): unknown {
  let value: unknown = record;
  for (const segment of path.split('.')) {
    if (value === null || typeof value !== 'object') return undefined;
    value = (value as Record<string, unknown>)[segment];
  }
  return value;
}

function htmlToText(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Ссылка на медиа без хоста CMS: то, что отдал REST в `url` (обычно относительный путь). */
function normalizeCmsMediaUrl(value: string): string {
  if (value.startsWith('/')) return value.split(/[?#]/, 1)[0]!;
  try {
    const parsed = new URL(value);
    if (parsed.pathname.startsWith('/uploads/') && parsed.origin === new URL(cmsUrl).origin) {
      return parsed.pathname;
    }
  } catch {
    // Обычный контракт снимка сообщит о некорректном значении позже.
  }
  return value;
}

function mediaRef(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.url !== 'string' || v.url === '') return undefined;
  return { url: normalizeCmsMediaUrl(v.url), id: v.documentId ?? v.id };
}

/** Поля, которые сайт читает именно как строковый адрес, а не как MediaRef. */
function mediaUrl(value: unknown): unknown {
  if (value === null) return null;
  const ref = mediaRef(value) as { url?: string } | undefined;
  return ref?.url;
}

function refList(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const r = item as Record<string, unknown>;
    const documentId = typeof r.documentId === 'string' ? r.documentId.trim() : '';
    if (!documentId || typeof r.name !== 'string' || !r.name.trim()) {
      throw new Error('seminars.teachers: связь должна содержать documentId и имя преподавателя');
    }
    // `order` входит в форму связи, а не только в саму запись: главная страница выбирает
    // преподавателя семинара по нему, и без него выбор становится произвольным.
    const ref: Record<string, unknown> = {
      documentId,
      name: r.name,
    };
    if (typeof r.legacy_id === 'string' && r.legacy_id.trim()) ref.legacy_id = r.legacy_id;
    if (r.order !== undefined && r.order !== null) ref.order = r.order;
    return ref;
  });
}

/**
 * Массив URL медиа — форма, которую читает сайт (`inst.images?.[0]` в компонентах главной).
 * Сайт показывает одно медиа из `image` (см. `singleMedia`); в снимке рядом живут оба поля: `image` — объект с
 * идентификатором содержимого, `images` — список адресов. Совмещать их нельзя: их читают
 * разные места.
 */
function mediaUrlList(value: unknown): unknown {
  const ref = mediaRef(value) as { url?: string } | undefined;
  return ref?.url ? [ref.url] : undefined;
}

/**
 * Преподаватели проведения. Прежнее JSON-поле давало `{id, fullName}` — эту форму ищет страница
 * семинара; установленная CMS отдаёт связь с записью преподавателя, и она сводится к той же
 * форме. Связь без `legacy_id` или имени — отказ: страница построила бы ссылку в никуда.
 */
function entryTeachers(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map((item) => {
    const t = item as Record<string, unknown> | null;
    const documentId = typeof t?.documentId === 'string' ? t.documentId.trim() : '';
    const name = typeof t?.name === 'string' ? t.name.trim() : '';
    const legacyId = t?.legacy_id;
    const hasLegacyId = (typeof legacyId === 'string' && legacyId.trim() !== '') ||
      (typeof legacyId === 'number' && Number.isFinite(legacyId));
    if (t && typeof t === 'object' && documentId && name) {
      return {
        id: hasLegacyId ? legacyId : documentId,
        documentId,
        fullName: name,
      };
    }
    throw new Error(
      `schedule_entries.teachers: у преподавателя в связи нет documentId или имени — заполнить их у ` +
        `преподавателя в CMS (${JSON.stringify(t)?.slice(0, 120)})`,
    );
  });
}

const MEDIA_TRANSFORMS = new Set(['mediaRef', 'mediaUrl', 'mediaUrlList', 'mediaAlternativeText']);

/**
 * Установленная CMS отдаёт медиа списком (`multiple: true`), прежняя схема — объектом. Сайт
 * показывает одно изображение: список из одного элемента разворачивается, из нескольких — отказ,
 * потому что молча выбрать одно значило бы потерять остальные. Любая другая форма — тоже отказ:
 * так 13.10.2026 пропали все фото, а съём остался зелёным.
 */
function singleMedia(value: unknown, where: string): unknown {
  if (Array.isArray(value) && value.length > 1) {
    throw new Error(`${where}: ${value.length} файла в поле, сайт показывает одно`);
  }
  const item = Array.isArray(value) ? (value[0] ?? null) : value;
  if (item === null || item === undefined) return item;
  const url = item && typeof item === 'object' ? (item as Record<string, unknown>).url : undefined;
  if (typeof url !== 'string' || url === '') {
    throw new Error(`${where}: неподдерживаемая форма медиа ${JSON.stringify(item)?.slice(0, 120)}`);
  }
  return item;
}

const TRANSFORMS: Record<string, (value: unknown) => unknown> = {
  htmlToText: (value) => (typeof value === 'string' ? htmlToText(value) : value),
  mediaRef,
  mediaUrl,
  mediaAlternativeText: (value) => value && typeof value === 'object'
    ? (value as Record<string, unknown>).alternativeText
    : undefined,
  mediaUrlList,
  refList,
  entryTeachers,
  // `legacy_url` в CMS нет: выводится из `legacy_id`, тем же способом, что и
  // `scripts/refresh-catalog.ts` (`legacy_url: `/${group}/${s.slug}``) — относительный путь,
  // без домена.
  legacyUrlFromId: (value) => (typeof value === 'string' && value !== '' ? `/${value}` : undefined),
};

/** Запись в сообщениях об отказе: по ней редактор находит, что исправить. */
function recordKey(record: Record<string, unknown>): string {
  return String(record.legacy_id || record.slug || record.documentId || record.id || '?');
}

function applyEntry(record: Record<string, unknown>, entry: FieldMapEntry, out: Record<string, unknown>): void {
  let value = resolveSource(record, entry.source);
  if (entry.transform) {
    const fn = TRANSFORMS[entry.transform];
    if (!fn) throw new Error(`неизвестное преобразование ${entry.transform} (${entry.type}.${entry.field})`);
    try {
      if (MEDIA_TRANSFORMS.has(entry.transform)) value = singleMedia(value, `${entry.type}.${entry.source}`);
      value = fn(value);
    } catch (err) {
      throw new Error(`${(err as Error).message} (запись ${recordKey(record)})`, { cause: err });
    }
  }
  if (value !== undefined) out[entry.field] = value;
}

function mapRecord(type: string, record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  // Системные поля Strapi — не часть схемы (`attributes` их не перечисляет), поэтому вне
  // объявленного соответствия: передаются как есть, когда присутствуют.
  for (const sys of ['id', 'documentId', 'createdAt', 'updatedAt', 'publishedAt'] as const) {
    if (record[sys] !== undefined) out[sys] = record[sys];
  }
  for (const entry of FIELD_MAP) {
    if (entry.type === type) applyEntry(record, entry, out);
  }
  if (type === 'static_pages' && record.slug === 'svedeniya-ob-obrazovatelnoy-organizatsii' &&
      Array.isArray(out.organization_sections) && out.organization_sections.length === 0 &&
      record.__captureOrganizationSectionsInitialized !== true) {
    // REST hides the private history field, so an empty collection there is ambiguous. Preserve
    // the legacy body until a non-private readiness signal exists; sealed SQLite carries a
    // private, in-memory-only witness from the backend history.
    delete out.organization_sections;
  }
  if (type === 'static_pages' && Array.isArray(out.organization_sections)) {
    out.organization_sections = out.organization_sections.map((section, index) => {
      if (!section || typeof section !== 'object' || Array.isArray(section)) {
        throw new Error(`organization_sections[${index}] must be an object (${recordKey(record)})`);
      }
      const source = section as Record<string, unknown>;
      if (serverCapture && !Array.isArray(source.documents)) {
        throw new Error(`organization_sections[${index}].documents is missing from the sealed capture`);
      }
      if (source.documents !== undefined && !Array.isArray(source.documents)) {
        throw new Error(`organization_sections[${index}].documents must be a list (${recordKey(record)})`);
      }
      if (!serverCapture && hasValue(source.documents)) {
        throw new Error(`Page ${String(record.slug)} has managed documents without verified sealed PDF bytes`);
      }
      for (const field of ['details', 'programs'] as const) {
        if (!Object.hasOwn(source, field)) {
          throw new Error(`organization_sections[${index}].${field} is missing; deep populate is required, refusing an incomplete snapshot`);
        }
        if (source[field] !== null && !Array.isArray(source[field])) {
          throw new Error(`organization_sections[${index}].${field} must be an explicit array or null`);
        }
      }
      const details = Array.isArray(source.details) ? source.details.map((detail, rowIndex) => {
        if (!detail || typeof detail !== 'object' || Array.isArray(detail)) throw new Error(`organization detail must be an object (${recordKey(record)})`);
        const row = detail as Record<string, unknown>;
        if (typeof row.label !== 'string' || typeof row.value !== 'string' ||
            (row.phone_source != null && !['center', 'center_and_manager'].includes(String(row.phone_source)))) {
          throw new Error(`organization detail ${rowIndex} has an invalid shape (${recordKey(record)})`);
        }
        return { label: row.label, value: row.value, phone_source: row.phone_source ?? null };
      }) : [];
      const programs = Array.isArray(source.programs) ? source.programs.map((program, rowIndex) => {
        if (!program || typeof program !== 'object' || Array.isArray(program)) throw new Error(`organization program must be an object (${recordKey(record)})`);
        const row = program as Record<string, unknown>;
        if (typeof row.name !== 'string' ||
            (row.duration != null && typeof row.duration !== 'string') ||
            (row.format != null && typeof row.format !== 'string')) {
          throw new Error(`organization program ${rowIndex} has an invalid shape (${recordKey(record)})`);
        }
        return { name: row.name, duration: row.duration ?? null, format: row.format ?? null };
      }) : [];
      const documents = Array.isArray(source.documents) ? source.documents.map((document, documentIndex) => {
        if (!document || typeof document !== 'object' || Array.isArray(document)) {
          throw new Error(`organization document ${documentIndex} has an invalid shape (${recordKey(record)})`);
        }
        const item = document as Record<string, unknown>;
        if (typeof item.title !== 'string' || !item.title.trim() || typeof item.url !== 'string' ||
            !/^\/documents\/site\/[a-f0-9]{64}\.pdf$/.test(item.url)) {
          throw new Error(`organization document ${documentIndex} is missing a verified public PDF URL (${recordKey(record)})`);
        }
        return { title: item.title.trim(), url: item.url };
      }) : [];
      return {
        anchor: source.anchor,
        legacy_anchor: source.legacy_anchor ?? null,
        title: source.title,
        visible: source.visible,
        kind: source.kind,
        body_html: source.body ?? null,
        details,
        programs,
        documents,
      };
    });
  }
  if (type === 'static_pages' && hasValue(record.privacy_previous_edition)) {
    const document = record.privacy_previous_edition as Record<string, unknown>;
    if (!serverCapture || !document || typeof document !== 'object' || typeof document.title !== 'string' ||
        !document.title.trim() || typeof document.url !== 'string' || !/^\/documents\/site\/[a-f0-9]{64}\.pdf$/.test(document.url)) {
      throw new Error(`Page ${String(record.slug)} has a previous privacy PDF without verified sealed bytes`);
    }
  }
  // This dedicated Page stores plain text in `body`. Preserve angle brackets and
  // ampersands verbatim for Astro's escaped text interpolation.
  if (type === 'static_pages' && record.slug === 'knigi-i-uchebnye-materialy') {
    if (typeof record.body !== 'string') throw new Error(`Page ${record.slug}: body must be plain text`);
    out.body_text = record.body;
  }
  if (type === 'static_pages' && record.slug !== 'kontakty') {
    if ([out.center_phone, out.manager_phone].some((value) => value != null && value !== '')) {
      throw new Error(`Поля телефонов заполнены вне Page /kontakty: ${recordKey(record)}`);
    }
    delete out.center_phone;
    delete out.manager_phone;
  }
  if (type === 'articles') {
    normalizeArticleSeo(record, out);
  }
  if (['articles', 'course_groups', 'seminars'].includes(type)) {
    for (const field of ['og_title', 'og_description', 'og_image', 'og_image_alt']) {
      const value = out[field];
      if (value === null || value === undefined) {
        delete out[field];
      } else if (typeof value !== 'string') {
        throw new Error(`${type}.${field}: ожидается строка или null (${recordKey(record)})`);
      } else if (value.trim() === '') {
        delete out[field];
      } else if (field !== 'og_image') {
        out[field] = value.trim();
      }
    }
  }
  return out;
}

function normalizeArticleSeo(source: Record<string, unknown>, article: Record<string, unknown>): void {
  const usable = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
  if (!usable(article.seo_title)) {
    const title = article.title;
    if (usable(title)) article.seo_title = title;
  }
  if (!usable(article.seo_description)) {
    const body = typeof source.body === 'string' ? source.body : '';
    const excerpt = articleSeoDescriptionFallback(body, String(article.slug ?? recordKey(source)));
    if (excerpt) article.seo_description = excerpt;
    else {
      throw new Error(
        `Article ${String(article.slug ?? recordKey(source))}: SEO description fallback недоступен — ` +
        'после существующего sanitizer в теле нет текста; снимок не записан',
      );
    }
  }
}

interface StrapiPage {
  data: Record<string, unknown>[];
  meta: { pagination: { page: number; pageCount: number } };
}

async function fetchAllPages(endpoint: string): Promise<Record<string, unknown>[]> {
  if (serverCapture) {
    const collections = serverCapture.readback.collections as Record<string, Record<string, unknown>[]>;
    const records = collections[endpoint];
    if (!Array.isArray(records)) throw new Error(`server SQLite capture omitted ${endpoint}`);
    return records;
  }
  const records: Record<string, unknown>[] = [];
  let page = 1;
  for (;;) {
    assertWithinBudget(`${endpoint}, страница ${page}`);
    const populate = endpoint === 'seminars'
      ? 'populate[seo][populate][og_image]=true&populate[image]=true&populate[course_group]=true&populate[teachers]=true&populate[documents][populate][registry]=true&populate[training_registries]=true&populate[nmo]=true'
      : endpoint === 'pages'
        ? 'populate[seo][populate][og_image]=true&populate[organization_sections][populate][details]=true&populate[organization_sections][populate][programs]=true&populate[organization_sections][populate][documents]=true&populate[privacy_previous_edition]=true'
      : endpoint === 'course-groups'
        ? 'populate[seo][populate][og_image]=true&populate[image]=true&populate[institute]=true'
      : endpoint === 'articles'
        ? 'populate[seo][populate][og_image]=true&populate[image]=true&populate[categories]=true'
        : 'populate=*';
    const url = `${cmsUrl}/api/${endpoint}?status=published&pagination[page]=${page}&pagination[pageSize]=100&${populate}`;
    const res = await fetch(url, {
      headers: cmsToken ? { Authorization: `Bearer ${cmsToken}` } : {},
      // Недоступная CMS (закрытый порт, зависший сокет) обязана быть быстрым отказом, а не
      // подвисанием: спека требует ОТКАЗА при недоступности, а не таймаута процесса. Закрытый
      // порт отказывает сразу и без таймаута; предел нужен только против зависшего сокета.
      signal: AbortSignal.timeout(CMS_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`${endpoint}: HTTP ${res.status}`);
    }
    const body = (await res.json()) as StrapiPage;
    records.push(...body.data);
    if (page >= body.meta.pagination.pageCount) break;
    page += 1;
  }
  return records;
}

/** Finds actual root upload URLs in mapped records, including rich HTML fields. */
function uploadRefsIn(value: unknown, includeStatic = false): string[] {
  const found = new Set<string>();
  // A quoted value is the boundary for both relative and absolute URLs. Including `=` here
  // would also match the query value in `https://third.example/?next=/uploads/x` and make an
  // unrelated external URL look like a CMS asset.
  const pattern = /(?:^|["'])((?:https?:\/\/[^/"'\s]+)?\/(?:uploads|media)\/[A-Za-z0-9._~!$&()*+,;=@%/-]+)/g;

  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      pattern.lastIndex = 0;
      for (const match of node.matchAll(pattern)) {
        const candidate = match[1]!;
        const normalized = normalizeCmsMediaUrl(candidate);
        if (normalized.startsWith('/uploads/') || (includeStatic && normalized.startsWith('/media/'))) found.add(normalized);
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node !== null && typeof node === 'object') {
      for (const item of Object.values(node as Record<string, unknown>)) walk(item);
    }
  };

  walk(value);
  return [...found];
}

async function captureMedia(types: Record<string, Record<string, unknown>[]>): Promise<{
  media: SnapshotContent['media'];
  skippedUploads: string[];
}> {
  const refs = uploadRefsIn(types, Boolean(serverCapture));
  const storeDir = join(outDir, 'media');
  const media: SnapshotContent['media'] = [];
  const skippedUploads: string[] = [];
  const captureMedia = serverCapture?.media ?? [];
  const mediaByUrl = new Map(captureMedia.map((item) => [item.url, item]));

  for (const sourceRef of refs) {
    if (!isPublishableMedia(sourceRef)) {
      skippedUploads.push(sourceRef);
      console.warn(`пропущен файл загрузки: ${sourceRef}`);
      continue;
    }
    assertWithinBudget(`медиа ${sourceRef}`);
    let bytes: Uint8Array;
    if (serverCapture) {
      const saved = mediaByUrl.get(sourceRef);
      const digest = saved?.sha256 ?? saved?.verifiedStoredSha256;
      if (!saved || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new Error(`sealed capture has no verified media row for ${sourceRef}`);
      const path = join(serverCapture.directory, saved.file);
      bytes = new Uint8Array(readFileSync(path));
      if (createHash('sha256').update(bytes).digest('hex') !== digest) {
        throw new Error(`sealed media bytes do not match the capture witness for ${sourceRef}`);
      }
    } else {
      const url = new URL(sourceRef, cmsUrl).toString();
      let response: Response;
      try {
        response = await fetch(url, { signal: AbortSignal.timeout(CMS_REQUEST_TIMEOUT_MS) });
      } catch (err) {
        throw new Error(`медиа ${sourceRef}: не удалось скачать (${(err as Error).message})`, { cause: err });
      }
      if (!response.ok) {
        throw new Error(`медиа ${sourceRef}: HTTP ${response.status}`);
      }
      bytes = new Uint8Array(await response.arrayBuffer());
    }
    if (bytes.length === 0) {
      throw new Error(`медиа ${sourceRef}: CMS вернула пустой файл`);
    }
    const contentId = contentIdOf(bytes);
    mkdirSync(storeDir, { recursive: true });
    const stored = join(storeDir, contentId);
    // Имя файла И ЕСТЬ хеш его содержимого, поэтому расхождение лечится записью, а не отказом:
    // байты у нас на руках и они заведомо верные. Прежняя ветвь отказывала — и прерывание
    // посреди записи заклинивало хранилище навсегда: обрезанный файл под именем-хешем давал
    // `content-id-mismatch`, никто его не перезаписывал, и каждый следующий съём падал, пока
    // человек не сотрёт руками файл, названный sha256.
    //
    // Запись через временное имя с переименованием: обрыв не оставляет усечённого файла под
    // финальным именем. Тот же приём, что в `make-derivatives.ts` (`writeAtomic`).
    const intact = existsSync(stored) && readFromStore({ storeDir, contentId }).ok;
    if (!intact) {
      const tmp = `${stored}.tmp`;
      writeFileSync(tmp, bytes);
      renameSync(tmp, stored);
    }

    // The snapshot keeps the source records in CMS form. The separate media index is already
    // in the static-site address space, so build steps can use it without another rewrite.
    const ref = serverCapture && sourceRef.startsWith('/media/') ? sourceRef : `/media${sourceRef}`;
    if (!media.some((item) => item.ref === ref)) media.push({ ref, contentId });
  }
  skippedUploads.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { media, skippedUploads };
}

async function liveCapture(): Promise<void> {
  // Прежний снимок убирается ДО первого запроса, а не переписывается в конце. Каталог съёма
  // переиспользуют, и при отказе на середине — скажем, на 60-м файле из 131 — старый
  // `snapshot.json` оставался лежать рядом с наполовину заполненным хранилищем. Отказ съёма
  // при этом честно возвращал ненулевой код, а следующая сборка молча брала прежний снимок:
  // «недокачанный файл — отказ, а не тихий пропуск» было верно про код возврата и неверно про
  // последствие.
  rmSync(join(outDir, 'snapshot.json'), { force: true });

  const rawByType: Record<string, Record<string, unknown>[]> = {};
  for (const st of SOURCE_TYPES) {
    try {
      rawByType[st.type] = await fetchAllPages(st.endpoint);
    } catch (err) {
      // Отказ вместо подмены фикстурой: неудача одного типа — неудача всего захвата, а не
      // снимок без одного типа.
      throw new Error(
        `живой захват сорвался на ${st.endpoint} (${cmsUrl}): ${(err as Error).message}`,
        { cause: err },
      );
    }
  }
  // Первая сверка — против схем в checkout: исчезнувший из схемы источник — отказ. Схема в
  // checkout может отставать от установленной CMS, поэтому ниже та же карта сверяется ещё и с
  // ответом CMS по каждой записи.
  const schemas: Record<string, CmsSchema> = {};
  const schemaRoot = serverCapture?.schemaRoot ?? join(repoRoot, 'cms', 'src');
  for (const st of SOURCE_TYPES) {
    schemas[st.type] = JSON.parse(readFileSync(join(schemaRoot, st.schema.replace(/^cms\/src\//, '')), 'utf-8')) as CmsSchema;
  }
  const components: Record<string, CmsSchema> = {};
  const componentsDir = join(schemaRoot, 'components');
  if (existsSync(componentsDir)) {
    for (const group of readdirSync(componentsDir)) {
      const groupDir = join(componentsDir, group);
      if (!statSync(groupDir).isDirectory()) continue;
      for (const file of readdirSync(groupDir)) {
        if (!file.endsWith('.json')) continue;
        const name = `${group}.${file.replace(/\.json$/, '')}`;
        components[name] = JSON.parse(readFileSync(join(groupDir, file), 'utf-8')) as CmsSchema;
      }
    }
  }

  const seoAttributes = components['shared.seo']?.attributes ?? {};
  const legacyOgTextSchema = serverCapture?.profile === 'production-static'
    && serverCapture.proof.schemaDigest === LEGACY_OG_TEXT_SCHEMA_DIGEST
    && !Object.hasOwn(seoAttributes, 'og_title')
    && !Object.hasOwn(seoAttributes, 'og_description');
  const mapCheck = checkFieldMapAgainstSchema({
    map: FIELD_MAP, schemas, components, allowOptionalMissing: legacyOgTextSchema,
  });
  if (!mapCheck.ok) {
    const first = mapCheck.missingSources[0]!;
    throw new Error(
      `источник исчез из схемы: поле снимка ${first.type}.${first.field} ждёт ${first.source}`,
    );
  }

  // Ответ CMS сверяется с картой по каждой записи: схема в checkout может расходиться с
  // установленной CMS, и расходятся именно они. Три отказа — поле без решения, исчезнувший
  // ключ-источник (null и [] — не отказ) и заполненное поле содержимого, которое сайт не показывает.
  const unknown = new Set<string>();
  const missing: string[] = [];
  const unshown: string[] = [];
  const filledUnmapped = new Map<string, number>();
  for (const st of SOURCE_TYPES) {
    for (const record of rawByType[st.type]!) {
      if (st.type === 'static_pages' && record.slug === 'svedeniya-ob-obrazovatelnoy-organizatsii' &&
          !serverCapture &&
          Array.isArray(record.organization_sections) && record.organization_sections.some((section) =>
            section && typeof section === 'object' && hasValue((section as Record<string, unknown>).documents))) {
        throw new Error('organization page has managed documents without verified sealed PDF bytes');
      }
      for (const name of unknownRecordFields(st.type, record)) unknown.add(name);
      for (const name of missingSourceFields(st.type, record, !legacyOgTextSchema)) missing.push(`${name} (запись ${recordKey(record)})`);
      for (const name of filledUnshownContentFields(st.type, record)) unshown.push(`${name} (запись ${recordKey(record)})`);
      const seo = (record.seo ?? {}) as Record<string, unknown>;
      const filled = [
        ...Object.keys(UNMAPPED_SCHEMA_FIELDS[st.type] ?? {}).filter((f) => hasValue(record[f])).map((f) => `${st.type}.${f}`),
        ...Object.keys(UNMAPPED_SEO_FIELDS).filter((f) =>
          hasValue(seo[f]) && !FIELD_MAP.some((entry) => entry.type === st.type && entry.source === `seo.${f}`),
        ).map((f) => `${st.type}.seo.${f}`),
      ];
      for (const name of filled) filledUnmapped.set(name, (filledUnmapped.get(name) ?? 0) + 1);
    }
  }
  // Все три класса — одним отказом: оператор исправляет их за один прогон, а не по очереди.
  const first = (list: string[]): string => `${list.slice(0, 10).join(', ')}${list.length > 10 ? ` … всего ${list.length}` : ''}`;
  const refusals = [
    unknown.size > 0 &&
      `поля CMS без решения: ${first([...unknown].sort())} — добавить в FIELD_MAP или в ` +
        'UNMAPPED_SCHEMA_FIELDS (web/scripts/lib/content-field-map.ts)',
    missing.length > 0 &&
      `источник исчез из ответа CMS: ${first(missing)} — поле удалено или переименовано в CMS; ` +
        'обновить FIELD_MAP',
    unshown.length > 0 &&
      `заполнены поля, которые сайт ещё не показывает: ${first(unshown)} — правка не дойдёт до сайта; ` +
        'нужен вывод на сайте или очистка поля в CMS',
  ].filter(Boolean);
  if (refusals.length > 0) throw new Error(`${refusals.join('; ')}; снимок не записан`);

  const types: Record<string, Record<string, unknown>[]> = {};
  for (const st of SOURCE_TYPES) {
    types[st.type] = rawByType[st.type]!.map((record) => mapRecord(st.type, record));
  }

  const teacherDocumentIdCounts = new Map<string, number>();
  for (const teacher of types.teachers ?? []) {
    const documentId = typeof teacher.documentId === 'string' ? teacher.documentId.trim() : '';
    if (documentId) teacherDocumentIdCounts.set(documentId, (teacherDocumentIdCounts.get(documentId) ?? 0) + 1);
  }
  for (const [type, records] of [
    ['schedule_entries', types.schedule_entries ?? []],
    ['seminars', types.seminars ?? []],
  ] as const) {
    if ((types.teachers ?? []).length === 0) break; // The existing skeleton gate gives the more useful empty-type diagnostic.
    for (const record of records) {
      const refs = record.teachers;
      if (!Array.isArray(refs)) continue;
      for (const ref of refs) {
        const documentId = ref && typeof ref === 'object' && typeof ref.documentId === 'string'
          ? ref.documentId.trim()
          : '';
        if (!documentId || teacherDocumentIdCounts.get(documentId) !== 1) {
          throw new Error(
            `живой захват: ${type}.teachers содержит неразрешённый documentId ${documentId || '(пусто)'} ` +
              `(запись ${recordKey(record)})`,
          );
        }
      }
    }
  }

  const unclassifiedPeople = (types.teachers ?? [])
    .filter((person) => person.trait !== 'teacher' && person.trait !== 'method-author')
    .map((person) => String(person.legacy_id ?? '(без legacy_id)'));
  if (unclassifiedPeople.length > 0) {
    throw new Error(
      `живой захват: trait не задан у персон (${unclassifiedPeople.join(', ')}) — снимок не записан`,
    );
  }

  // Связи расписания достраиваются ПОСЛЕ отображения всех типов: они требуют перекрёстного
  // поиска, которого построчное отображение не умеет по построению.
  //
  // Два разных пробела, и оба ломали сборку:
  //  * `seminar` протаскивался из CMS сырым — со всем HTML описания, тогда как снимок ждёт
  //    `{id, name, slug}`. Снимок раздувался, а форма не совпадала;
  //  * `institute` у записи расписания в CMS ОТСУТСТВУЕТ как поле. Сайт его читает
  //    (`raspisanie-i-tseny.astro:67`, `entry.institute.name`), поэтому его надо выводить по
  //    цепочке семинар → программа → институт, а не объявлять отсутствующим.
  const captureViolations: import('./lib/content-contract.ts').ContractViolation[] = [];
  {
    const groupByLegacyId = new Map(
      (types.course_groups ?? []).map((r) => [String(r.legacy_id ?? ''), r] as const),
    );
    const instituteBySlug = new Map(
      (types.institutes ?? []).map((r) => [String(r.slug ?? ''), r] as const),
    );

    for (const entry of (types.seminars?.length ? types.schedule_entries ?? [] : [])) {
      const rawSeminar = entry.seminar as Record<string, unknown> | undefined;
      if (!rawSeminar) {
        captureViolations.push({ type: 'schedule', recordId: String(entry.id ?? entry.slug ?? 'запись'),
          rule: 'broken-relation', ...(validOccurrenceId(entry.id) ? { occurrenceId: entry.id } : {}),
          ...(validOccurrenceId(entry.id) ? { rowId: entry.id } : {}),
          ...(typeof entry.documentId === 'string' ? { documentId: entry.documentId } : {}) });
        continue;
      }
      const slug = String(rawSeminar.slug ?? '');
      if (typeof rawSeminar.documentId !== 'string' || !rawSeminar.documentId.trim()) {
        captureViolations.push({ type: 'schedule', recordId: String(entry.id ?? entry.slug ?? 'запись'),
          rule: 'broken-relation', ...(validOccurrenceId(entry.id) ? { occurrenceId: entry.id } : {}),
          ...(validOccurrenceId(entry.id) ? { rowId: entry.id } : {}),
          ...(typeof entry.documentId === 'string' ? { documentId: entry.documentId } : {}) });
        continue;
      }
      const seminar = resolveSeminar(types.seminars ?? [], rawSeminar);
      if (!seminar || seminar.slug !== slug) {
        captureViolations.push({ type: 'schedule', recordId: String(entry.id ?? entry.slug ?? 'запись'),
          rule: 'broken-relation', ...(validOccurrenceId(entry.id) ? { occurrenceId: entry.id } : {}),
          ...(validOccurrenceId(entry.id) ? { rowId: entry.id } : {}),
          ...(typeof entry.documentId === 'string' ? { documentId: entry.documentId } : {}) });
        continue;
      }
      entry.seminar = { id: rawSeminar.id, documentId: rawSeminar.documentId, name: rawSeminar.name, slug };
      const group = seminar ? groupByLegacyId.get(String(seminar.course_group_legacy_id ?? '')) : undefined;
      const institute = group ? instituteBySlug.get(String(group.institute_legacy_id ?? '')) : undefined;
      // An empty institute collection is rejected by the existing required-type
      // check below. Keep that more useful diagnostic for skeletal captures;
      // when institutes are present, however, an unresolved relation is a
      // broken join and must not silently produce a partial schedule entry.
      if (group && instituteBySlug.size > 0 && !institute) {
        throw new Error(
          `живой захват: проведение ${String(entry.legacy_id ?? entry.id ?? '(без id)')} ` +
            `не разрешает институт по slug ${String(group.institute_legacy_id ?? '(пусто)')}`,
        );
      }
      if (group) {
        // `program` сайт читает наравне с `institute`
        // (`raspisanie-i-tseny.astro`, `entry.program.name`), и в CMS его тоже нет полем.
        entry.program = { id: group.id, slug: group.slug, name: group.name };
      }
      if (institute) {
        entry.institute = {
          id: institute.id,
          name: institute.name,
          shortname: institute.shortname ?? institute.name,
        };
      }
    }
  }

  const { media, skippedUploads } = await captureMedia(types);
  const history = historicalExceptionsFromEnvironment();
  const content: SnapshotContent = { types, media };
  if (serverCapture?.managedPdfs.length) {
    content.site_documents = serverCapture.managedPdfs.map(({ title, purpose, url, sha256, aliases }) => ({
      title, purpose, url, sha256, ...(aliases?.length ? { aliases } : {}),
    }));
    if (serverCapture.managedLegacyAliases.length) content.managed_legacy_pdf_aliases = serverCapture.managedLegacyAliases;
    if (serverCapture.managedSignedOfferAliases.length) content.managed_signed_offer_aliases = serverCapture.managedSignedOfferAliases;
  }
  if (historyAuditOutput) {
    if (!serverCapture) throw new Error('history audit needs a verified server capture');
    const proposed = proposeHistoricalExceptions(content);
    const report = { version: 1, databaseDigest: serverCapture.proof.databaseDigest, schemaDigest: serverCapture.readback.schemaDigest, candidates: proposed };
    writeFileSync(historyAuditOutput, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    console.log(`history audit: ${proposed.length} candidates; no snapshot was published`);
    return;
  }
  const activeHistory = activeHistoricalExceptions(content, history.entries);
  if (activeHistory.length) content.historicalExceptions = activeHistory;
  const fingerprint = contentFingerprint(content);
  // A paired capture may be sealed before UTC midnight and projected afterwards.
  const referenceInstant = serverCapture?.profile === 'production-static'
    ? new Date(serverCapture.manifest.capturedAt) : new Date();
  const referenceDate = referenceInstant.toISOString().slice(0, 10);
  const snapshotBase = {
    contractVersion: 2 as const,
    content,
    referenceDate,
    fingerprint,
    snapshotId: snapshotId({ fingerprint, referenceDate, contractVersion: 2 }),
  };
  const snap: Snapshot = serverCapture?.profile === 'initial-prod'
    ? { ...snapshotBase, origin: { kind: 'server-db', sourceId: 'initial-prod-server-db', capturedAt: serverCapture.manifest.capturedAt },
        sourcePolicy: 'initial-production', sourceAge: 'source-bound', captureProof: serverCapture.proof as InitialProductionCaptureProof }
      : serverCapture?.profile === 'production-static'
        ? { ...snapshotBase, origin: { kind: 'server-db', sourceId: 'initial-prod-server-db', capturedAt: serverCapture.manifest.capturedAt },
            sourcePolicy: 'production-static', sourceAge: 'source-bound', captureProof: serverCapture.proof as ProductionStaticCaptureProof }
      : serverCapture
      ? { ...snapshotBase, origin: { kind: 'server-db', sourceId: 'demo193-cms', capturedAt: serverCapture.manifest.capturedAt },
          sourcePolicy: 'demo-publication-only', sourceAge: 'untracked', captureProof: serverCapture.proof as DemoCaptureProof }
    : { ...snapshotBase, origin: { kind: 'live', url: cmsUrl, capturedAt: new Date().toISOString() } };
  if (skippedUploads.length > 0) snap.skippedUploads = skippedUploads;

  // ПУСТОЙ съём — это «не смог измерить», а не «нарушений нет». Контракт на пустоте проходит
  // по определению: он перебирает записи, а перебирать нечего. Замерено 06.09.2026 — снятие
  // пришлось на перезапуск CMS после смены артефакта, снимок вышел с нулём записей, контракт
  // его пропустил, и сайт собрался бы БЕЗ содержимого.
  //
  // Порога «хоть один тип населён» мало: одного населённого `institutes` хватало, чтобы пустые
  // статьи и семинары прошли предупреждением. Предмет отказа — КАРКАС САЙТА, и состав его
  // задан принятой спекой (`openspec/specs/cms-content-source/spec.md`, требование
  // «Недоступный или неполный контент останавливает сборку»): институты, программы, семинары,
  // статьи, преподаватели — «пустота там означает сбой получения, а не решение редактора».
  //
  // Выводить состав из списков контракта нельзя, хотя соблазн есть: те списки написаны под
  // другое правило (обязательные поля и связи), и расходятся с каркасом в обе стороны — в них
  // нет `institutes` и есть `schedule_entries`. Пустое расписание в межсезонье законно, и
  // отказ на нём останавливал бы выкладку без причины.
  const SKELETON_TYPES = ['institutes', 'course_groups', 'seminars', 'articles', 'teachers'];

  const emptyTypes = Object.entries(types)
    .filter(([, rows]) => rows.length === 0)
    .map(([name]) => name);
  const emptySkeleton = emptyTypes.filter((name) => SKELETON_TYPES.includes(name));
  if (emptySkeleton.length > 0) {
    throw new Error(
      `живой съём с ${cmsUrl}: каркасные типы пусты (${emptySkeleton.join(', ')}) — ` +
        'контракт на нуле записей проходит по определению, поэтому это отказ, а не ' +
        'предупреждение; снимок не записан',
    );
  }
  const contactPages = types.static_pages.filter((page) => page.slug === 'kontakty' || page.legacy_id === 'kontakty');
  if (contactPages.length !== 1 || contactPages[0]?.slug !== 'kontakty' || contactPages[0]?.legacy_id !== 'kontakty') {
    captureViolations.push({ type: 'static_pages', recordId: 'kontakty', field: 'slug', rule: 'invalid-value' });
  } else {
    for (const field of ['center_phone', 'manager_phone'] as const) {
      const value = contactPages[0][field];
      const digits = typeof value === 'string' ? value.replace(/[ ()-]/g, '') : '';
      if (!/^\+7[0-9]{10}$/.test(digits)) {
        captureViolations.push({ type: 'static_pages', recordId: 'kontakty', field, rule: 'invalid-value',
          ...(typeof contactPages[0].documentId === 'string' ? { documentId: contactPages[0].documentId } : {}),
          ...(Number.isSafeInteger(contactPages[0].id) && Number(contactPages[0].id) > 0 ? { rowId: Number(contactPages[0].id) } : {}) });
      }
    }
  }
  try { assertStudentDocumentFormSnapshot(types.static_pages); }
  catch {
    const paymentPage = types.static_pages.find((page) => page.slug === 'oplata');
    captureViolations.push({ type: 'static_pages', recordId: 'oplata', field: 'student_document_form_url', rule: 'invalid-value',
      ...(typeof paymentPage?.documentId === 'string' ? { documentId: paymentPage.documentId } : {}),
      ...(Number.isSafeInteger(paymentPage?.id) && Number(paymentPage?.id) > 0 ? { rowId: Number(paymentPage?.id) } : {}) });
  }

  if (emptyTypes.length > 0) {
    console.warn(`snapshot:capture: пустые типы (${emptyTypes.length}): ${emptyTypes.join(', ')}`);
  }

  // Тот же контракт, что и у фикстуры (design.md, решение 2): второго, более слабого контракта
  // для живого пути нет. Снимок не должен появиться на диске, пока не прошёл эту проверку.
  const captureProfile = serverCapture?.profile === 'initial-prod' || serverCapture?.profile === 'production-static'
    ? serverCapture.profile : undefined;
  assertCaptureSnapshotContract(snap, undefined, captureProfile, captureViolations);
  siteContactPhones(types.static_pages);
  assertStudentDocumentFormSnapshot(types.static_pages);

  mkdirSync(outDir, { recursive: true });
  const managedDir = join(outDir, 'managed-pdfs');
  if (existsSync(managedDir)) {
    const stat = lstatSync(managedDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('managed PDF output path is not a real directory');
    rmSync(managedDir, { recursive: true, force: true });
  }
  if (serverCapture?.managedPdfs.length) {
    mkdirSync(managedDir, { mode: 0o700 });
    for (const pdf of serverCapture.managedPdfs) {
      const match = /^\/documents\/site\/([a-f0-9]{64})\.pdf$/.exec(pdf.url);
      if (!match || createHash('sha256').update(pdf.bytes).digest('hex') !== pdf.sha256 ||
          !Buffer.from(pdf.bytes).subarray(0, 5).equals(Buffer.from('%PDF-'))) {
        throw new Error(`managed PDF export failed source verification: ${pdf.title}`);
      }
      writeFileSync(join(managedDir, `${match[1]}.pdf`), pdf.bytes, { flag: 'wx', mode: 0o600 });
    }
  }

  writeFileSync(join(outDir, 'snapshot.json'), JSON.stringify(snap, null, 2));

  // Задача 3.5: `url_map.csv` и `collapsible_panels.json` — артефакты легаси-скрейпа (карта
  // редиректов старых адресов и восстановленные раскрывающиеся панели), у CMS источника для них
  // нет. Решение: живой путь ПЕРЕНОСИТ их из закреплённой фикстуры.
  //
  // Первая редакция их сознательно не писала — и это ломало сборку: `data.ts` читает
  // `collapsible_panels.json` безусловно, поэтому сайт из живого снимка не собирался вовсе
  // (`ENOENT` на рендере `/oplata`). «Нет источника» не означает «можно не отдавать»: пока файл
  // остаётся частью артефакта снимка, живой путь обязан его дать.
  const pinnedDir = join(repoRoot, 'fixtures', 'content-snapshot');
  for (const name of ['collapsible_panels.json', 'url_map.csv']) {
    const from = join(pinnedDir, name);
    if (!existsSync(from)) {
      throw new Error(
        `snapshot:capture: нет ${from}. Живой снимок без этого файла не собирается: страница оплаты читает панели безусловно.`,
      );
    }
    cpSync(from, join(outDir, name));
  }

  console.log(`snapshot:capture → живой снимок с ${cmsUrl} в ${outDir}`);
  for (const st of SOURCE_TYPES) {
    console.log(`  ${st.type}: ${types[st.type]!.length} записей`);
  }
  // Непереносимые поля называются вместе с причиной и числом записей, где у них есть данные:
  // решение не переносить видно в каждом съёме, а не только в коде.
  for (const [type, fields] of Object.entries(UNMAPPED_SCHEMA_FIELDS)) {
    for (const [field, reason] of Object.entries(fields)) {
      console.log(`  поле схемы вне соответствия: ${type}.${field} — с данными в ${filledUnmapped.get(`${type}.${field}`) ?? 0} записях (${reason})`);
    }
  }
  for (const [name, count] of [...filledUnmapped].filter(([n]) => n.includes('.seo.'))) {
    console.log(`  поле схемы вне соответствия: ${name} — с данными в ${count} записях (${UNMAPPED_SEO_FIELDS[name.split('.')[2]!]})`);
  }
}

if (cmsUrl || serverCapture) {
  await liveCapture().catch(reportSnapshotContractError);
} else {
  copyPinned();
}
