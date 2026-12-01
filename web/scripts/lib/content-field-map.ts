/**
 * Объявленное соответствие «поле снимка ← источник в системе управления» и проверки по нему
 * (design.md, решение 1, change `cms-live-snapshot-capture`).
 *
 * Имена в CMS и в снимке различаются (`body` против `body_html`, `seo.seo_title` внутри
 * компонента против `seo_title` на верхнем уровне), поэтому соответствие — ДАННЫЕ, а не
 * функции: забытое поле здесь видно как отсутствующая строка, а не как пропавший вызов.
 *
 * Источники объявлены путём к атрибуту в схеме CMS (`cms/src/api/**\/schema.json`,
 * компонент — `cms/src/components/**`). Нетривиальные преобразования (HTML → текст, медиа →
 * ссылка без хоста CMS, `legacy_id` → `legacy_url`) вынесены в `transform` — имя, которое
 * исполняет `capture-content-snapshot.ts`; само соответствие преобразование не исполняет.
 */

export interface FieldMapEntry {
  /** Тип снимка: `articles`, `seminars`, `course_groups`, … — имена те же, что у закреплённой
   *  фикстуры (`fixtures/content-snapshot/snapshot.json`), чтобы существующий контракт
   *  (`content-contract.ts`) и остальной пайплайн не заметили разницы между живым и
   *  закреплённым путём. */
  type: string;
  /** Поле записи снимка. */
  field: string;
  /** Путь к источнику в записи CMS: `body`, `seo.seo_title`, `image`. Без объявленного
   *  источника преобразования не бывает. */
  source: string;
  /** Имя преобразования, исполняемого захватом. Без него поле — прямой passthrough. */
  transform?: string;
  /** This source may be absent when the capture explicitly allows optional fields. */
  optional?: boolean;
  /** This source may be absent from an individual record even when modern capture requires optional schema fields. */
  optionalPerRecord?: boolean;
}

export interface SourceType {
  /** Имя типа в снимке. */
  type: string;
  /** Множественное имя в REST Strapi: адрес `/api/<endpoint>`. */
  endpoint: string;
  /** Путь к схеме контент-типа от корня репозитория. */
  schema: string;
}

export interface CmsSchema {
  attributes: Record<string, { type: string; component?: string }>;
}

export interface RequiredFieldGroup {
  type: string;
  anyOf: readonly string[];
}

/** Десять типов, которые снимает `scripts/import.ts` и живой захват. */
export const SOURCE_TYPES: readonly SourceType[] = [
  { type: 'institutes', endpoint: 'institutes', schema: 'cms/src/api/institute/content-types/institute/schema.json' },
  { type: 'course_groups', endpoint: 'course-groups', schema: 'cms/src/api/course-group/content-types/course-group/schema.json' },
  { type: 'seminars', endpoint: 'seminars', schema: 'cms/src/api/seminar/content-types/seminar/schema.json' },
  { type: 'teachers', endpoint: 'teachers', schema: 'cms/src/api/teacher/content-types/teacher/schema.json' },
  { type: 'articles', endpoint: 'articles', schema: 'cms/src/api/article/content-types/article/schema.json' },
  { type: 'schedule_entries', endpoint: 'schedule-entries', schema: 'cms/src/api/schedule-entry/content-types/schedule-entry/schema.json' },
  { type: 'news', endpoint: 'news-items', schema: 'cms/src/api/news-item/content-types/news-item/schema.json' },
  { type: 'promotions', endpoint: 'promotions', schema: 'cms/src/api/promotion/content-types/promotion/schema.json' },
  { type: 'static_pages', endpoint: 'pages', schema: 'cms/src/api/page/content-types/page/schema.json' },
  { type: 'video_playlists', endpoint: 'video-playlists', schema: 'cms/src/api/video-playlist/content-types/video-playlist/schema.json' },
] as const;

export const FIELD_MAP: readonly FieldMapEntry[] = [
  // institutes
  { type: 'institutes', field: 'legacy_id', source: 'legacy_id' },
  { type: 'institutes', field: 'legacy_url', source: 'legacy_id', transform: 'legacyUrlFromId' },
  { type: 'institutes', field: 'name', source: 'name' },
  { type: 'institutes', field: 'shortname', source: 'shortName' },
  { type: 'institutes', field: 'slug', source: 'slug' },
  { type: 'institutes', field: 'order', source: 'order' },
  { type: 'institutes', field: 'seo_title', source: 'seo.seo_title' },
  { type: 'institutes', field: 'seo_description', source: 'seo.seo_description' },
  { type: 'institutes', field: 'description_html', source: 'description' },
  { type: 'institutes', field: 'description_text', source: 'description', transform: 'htmlToText' },
  { type: 'institutes', field: 'image', source: 'image', transform: 'mediaRef' },
  { type: 'institutes', field: 'images', source: 'image', transform: 'mediaUrlList' },
  { type: 'institutes', field: 'order', source: 'order' },

  // course_groups
  { type: 'course_groups', field: 'legacy_id', source: 'legacy_id' },
  { type: 'course_groups', field: 'legacy_url', source: 'legacy_id', transform: 'legacyUrlFromId' },
  { type: 'course_groups', field: 'name', source: 'name' },
  { type: 'course_groups', field: 'slug', source: 'slug' },
  { type: 'course_groups', field: 'order', source: 'order' },
  { type: 'course_groups', field: 'images', source: 'image', transform: 'mediaUrlList' },
  { type: 'course_groups', field: 'institute_legacy_id', source: 'institute.slug' },
  { type: 'course_groups', field: 'seo_title', source: 'seo.seo_title' },
  { type: 'course_groups', field: 'seo_description', source: 'seo.seo_description' },
  { type: 'course_groups', field: 'og_title', source: 'seo.og_title', optional: true },
  { type: 'course_groups', field: 'og_description', source: 'seo.og_description', optional: true },
  { type: 'course_groups', field: 'og_image', source: 'seo.og_image', transform: 'mediaUrl' },
  { type: 'course_groups', field: 'og_image_alt', source: 'seo.og_image', transform: 'mediaAlternativeText', optional: true },
  { type: 'course_groups', field: 'description_html', source: 'description' },
  { type: 'course_groups', field: 'description_text', source: 'description', transform: 'htmlToText' },
  { type: 'course_groups', field: 'image', source: 'image', transform: 'mediaRef' },

  // seminars — без `seminar_status` и `price`: в установленной схеме CMS их нет.
  // Цена и длительность приходят из проведений, статус сайт не читает (`data.ts`, `Seminar`).
  // БЕЗ institute_legacy_id: у семинара в схеме нет отношения `institute`
  // (только `course_group`). Институт восстанавливается ниже по цепочке group→institute.
  { type: 'seminars', field: 'legacy_id', source: 'legacy_id' },
  { type: 'seminars', field: 'legacy_url', source: 'legacy_id', transform: 'legacyUrlFromId' },
  { type: 'seminars', field: 'name', source: 'name' },
  { type: 'seminars', field: 'duration', source: 'duration' },
  { type: 'seminars', field: 'audience', source: 'audience' },
  { type: 'seminars', field: 'content_format', source: 'content_format' },
  { type: 'seminars', field: 'content_section_anchors', source: 'content_section_anchors' },
  { type: 'seminars', field: 'documents_state', source: 'documents_state' },
  { type: 'seminars', field: 'documents', source: 'documents' },
  { type: 'seminars', field: 'training_registries', source: 'training_registries' },
  { type: 'seminars', field: 'nmo', source: 'nmo' },
  { type: 'seminars', field: 'slug', source: 'slug' },
  { type: 'seminars', field: 'order', source: 'order' },
  { type: 'seminars', field: 'images', source: 'image', transform: 'mediaUrlList' },
  { type: 'seminars', field: 'course_group_legacy_id', source: 'course_group.legacy_id' },
  { type: 'seminars', field: 'seo_title', source: 'seo.seo_title' },
  { type: 'seminars', field: 'seo_description', source: 'seo.seo_description' },
  { type: 'seminars', field: 'og_title', source: 'seo.og_title', optional: true },
  { type: 'seminars', field: 'og_description', source: 'seo.og_description', optional: true },
  { type: 'seminars', field: 'og_image', source: 'seo.og_image', transform: 'mediaUrl' },
  { type: 'seminars', field: 'og_image_alt', source: 'seo.og_image', transform: 'mediaAlternativeText', optional: true },
  { type: 'seminars', field: 'description_html', source: 'description' },
  { type: 'seminars', field: 'description_text', source: 'description', transform: 'htmlToText' },
  { type: 'seminars', field: 'full_text_html', source: 'full_text' },
  { type: 'seminars', field: 'learning_mode', source: 'learning_mode' },
  { type: 'seminars', field: 'learning_plan', source: 'learning_plan' },
  { type: 'seminars', field: 'recommendations', source: 'recommendations' },
  { type: 'seminars', field: 'image', source: 'image', transform: 'mediaRef' },
  { type: 'seminars', field: 'teachers', source: 'teachers', transform: 'refList' },

  // teachers: trait и институт снимаются из записи CMS. `institute_legacy_id` в snapshot
  // выводится из relation `institute`, а не из одноимённого legacy-поля персоны.
  { type: 'teachers', field: 'legacy_id', source: 'legacy_id' },
  { type: 'teachers', field: 'legacy_url', source: 'legacy_id', transform: 'legacyUrlFromId' },
  { type: 'teachers', field: 'name', source: 'name' },
  { type: 'teachers', field: 'slug', source: 'slug' },
  { type: 'teachers', field: 'trait', source: 'trait' },
  { type: 'teachers', field: 'institute_legacy_id', source: 'institute.slug' },
  { type: 'teachers', field: 'bio_html', source: 'bio' },
  { type: 'teachers', field: 'bio_text', source: 'bio', transform: 'htmlToText' },
  { type: 'teachers', field: 'photo', source: 'photo', transform: 'mediaUrl' },
  { type: 'teachers', field: 'order', source: 'order' },
  { type: 'teachers', field: 'hidden_from_listings', source: 'hidden_from_listings', optional: true, optionalPerRecord: true },

  // articles
  { type: 'articles', field: 'legacy_id', source: 'legacy_id' },
  { type: 'articles', field: 'legacy_url', source: 'legacy_id', transform: 'legacyUrlFromId' },
  { type: 'articles', field: 'title', source: 'title' },
  { type: 'articles', field: 'slug', source: 'slug' },
  { type: 'articles', field: 'body_html', source: 'body' },
  { type: 'articles', field: 'body_text', source: 'body', transform: 'htmlToText' },
  { type: 'articles', field: 'seo_title', source: 'seo.seo_title' },
  { type: 'articles', field: 'seo_description', source: 'seo.seo_description' },
  { type: 'articles', field: 'og_title', source: 'seo.og_title', optional: true },
  { type: 'articles', field: 'og_description', source: 'seo.og_description', optional: true },
  { type: 'articles', field: 'image', source: 'image', transform: 'mediaUrl' },
  { type: 'articles', field: 'og_image', source: 'seo.og_image', transform: 'mediaUrl' },
  { type: 'articles', field: 'og_image_alt', source: 'seo.og_image', transform: 'mediaAlternativeText', optional: true },
  { type: 'articles', field: 'published_at', source: 'published_date' },

  // schedule_entries — уже CMS-нативный тип, без legacy-иерархии: поля называются как в схеме.
  { type: 'schedule_entries', field: 'legacy_id', source: 'legacy_id' },
  { type: 'schedule_entries', field: 'name', source: 'name' },
  { type: 'schedule_entries', field: 'startAt', source: 'startAt' },
  { type: 'schedule_entries', field: 'startTime', source: 'startTime' },
  { type: 'schedule_entries', field: 'timeZone', source: 'timeZone' },
  { type: 'schedule_entries', field: 'startTimeOffset', source: 'startTimeOffset' },
  { type: 'schedule_entries', field: 'endAt', source: 'endAt' },
  { type: 'schedule_entries', field: 'city', source: 'city' },
  { type: 'schedule_entries', field: 'isOnline', source: 'isOnline' },
  { type: 'schedule_entries', field: 'price', source: 'price' },
  { type: 'schedule_entries', field: 'oldPrice', source: 'oldPrice' },
  { type: 'schedule_entries', field: 'isFree', source: 'isFree' },
  { type: 'schedule_entries', field: 'image', source: 'image', transform: 'mediaRef' },
  { type: 'schedule_entries', field: 'isEventCollection', source: 'isEventCollection' },
  { type: 'schedule_entries', field: 'status', source: 'entry_status' },
  { type: 'schedule_entries', field: 'registrationFormLink', source: 'registrationFormLink' },
  { type: 'schedule_entries', field: 'description', source: 'description' },
  { type: 'schedule_entries', field: 'additionalText', source: 'additionalText' },
  { type: 'schedule_entries', field: 'duration', source: 'duration' },
  { type: 'schedule_entries', field: 'seminar', source: 'seminar' },
  { type: 'schedule_entries', field: 'teachers', source: 'teachers', transform: 'entryTeachers' },

  // news
  { type: 'news', field: 'legacy_id', source: 'legacy_id' },
  { type: 'news', field: 'name', source: 'name' },
  { type: 'news', field: 'description', source: 'description' },
  { type: 'news', field: 'createdAt', source: 'date' },
  { type: 'news', field: 'image', source: 'image', transform: 'mediaRef' },
  { type: 'news', field: 'link', source: 'link' },
  { type: 'news', field: 'priority', source: 'priority' },

  // promotions
  { type: 'promotions', field: 'legacy_id', source: 'legacy_id' },
  { type: 'promotions', field: 'name', source: 'name' },
  { type: 'promotions', field: 'description', source: 'description' },
  { type: 'promotions', field: 'createdAt', source: 'date' },
  { type: 'promotions', field: 'type', source: 'type' },
  { type: 'promotions', field: 'image', source: 'image', transform: 'mediaRef' },
  { type: 'promotions', field: 'link', source: 'link' },
  { type: 'promotions', field: 'priority', source: 'priority' },
  { type: 'promotions', field: 'active', source: 'active' },

  // static_pages
  { type: 'static_pages', field: 'center_phone', source: 'center_phone' },
  { type: 'static_pages', field: 'manager_phone', source: 'manager_phone' },
  { type: 'static_pages', field: 'student_document_form_url', source: 'student_document_form_url', optional: true, optionalPerRecord: true },
  { type: 'static_pages', field: 'legacy_id', source: 'legacy_id' },
  { type: 'static_pages', field: 'legacy_url', source: 'legacy_id', transform: 'legacyUrlFromId' },
  { type: 'static_pages', field: 'title', source: 'title' },
  { type: 'static_pages', field: 'slug', source: 'slug' },
  { type: 'static_pages', field: 'body_html', source: 'body' },
  { type: 'static_pages', field: 'body_text', source: 'body', transform: 'htmlToText' },
  { type: 'static_pages', field: 'organization_sections', source: 'organization_sections', optional: true, optionalPerRecord: true },
  { type: 'static_pages', field: 'privacy_previous_edition', source: 'privacy_previous_edition', optional: true, optionalPerRecord: true },
  { type: 'static_pages', field: 'show_privacy_previous_edition', source: 'show_privacy_previous_edition', optional: true, optionalPerRecord: true },
  { type: 'static_pages', field: 'seller_name', source: 'seller_name', optional: true, optionalPerRecord: true },
  { type: 'static_pages', field: 'seller_inn', source: 'seller_inn', optional: true, optionalPerRecord: true },
  { type: 'static_pages', field: 'seller_ogrnip', source: 'seller_ogrnip', optional: true, optionalPerRecord: true },
  { type: 'static_pages', field: 'seo_title', source: 'seo.seo_title' },
  { type: 'static_pages', field: 'seo_description', source: 'seo.seo_description' },

  // video_playlists — CMS-поле называется `name`, снимок несёт его как `title`.
  { type: 'video_playlists', field: 'legacy_id', source: 'legacy_id' },
  { type: 'video_playlists', field: 'legacy_url', source: 'legacy_id', transform: 'legacyUrlFromId' },
  { type: 'video_playlists', field: 'title', source: 'name' },
  { type: 'video_playlists', field: 'slug', source: 'slug' },
  { type: 'video_playlists', field: 'videos', source: 'videos' },
  { type: 'video_playlists', field: 'seo_title', source: 'seo.seo_title' },
  { type: 'video_playlists', field: 'seo_description', source: 'seo.seo_description' },
] as const;

/**
 * Поля записей CMS, которые съём НАМЕРЕННО не переносит, — с причиной; покрывают и прежнюю схему
 * `cms/`, и установленную CMS (4016ea47). Поле ответа вне карты и вне этого списка — отказ съёма.
 */
const REVERSE = 'обратная сторона связи: прямая сторона уже в карте';
const NOT_YET = 'не используется сайтом в этом релизе';
const UNSHOWN = 'сайт ещё не показывает: заполненное поле останавливает съём';
const OLD_SCHEMA = 'только в прежней схеме; цена и длительность берутся из проведений, статус сайт не читает';
export const UNMAPPED_SCHEMA_FIELDS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  institutes: { course_groups: REVERSE },
  course_groups: {
    seminars: REVERSE,
    is_article_category: NOT_YET,
    editor_label: 'служебная подпись для редактора, на сайт не выводится',
  },
  seminars: {
    schedule_entries: REVERSE,
    seminar_status: OLD_SCHEMA,
    price: OLD_SCHEMA,
    documents_owner_verified: NOT_YET,
    documents_confirmation_author: NOT_YET,
    documents_confirmation_date: NOT_YET,
    documents_confirmation_source: NOT_YET,
  },
  teachers: { seminars: REVERSE },
  static_pages: {
    organization_anchor_history: 'private server-maintained anchor history; used only as an in-memory capture readiness witness',
    organization_seed_sha256: 'служебная контрольная сумма переноса страницы сведений',
    privacy_seed_sha256: 'служебная контрольная сумма переноса политики',
  },
  articles: { categories: NOT_YET },
  schedule_entries: { admin_label: 'служебная подпись для редактора, на сайт не выводится' },
  news: {},
  promotions: {},
};

/** Служебные поля ответа Strapi 5 и компонента: не атрибуты схемы. */
const SYSTEM_FIELDS = new Set(['id', 'documentId', 'createdAt', 'updatedAt', 'publishedAt', '__captureOrganizationSectionsInitialized']);
/** Подполя компонента `shared.seo`, которые сайт пока не читает. */
export const UNMAPPED_SEO_FIELDS: Readonly<Record<string, string>> = {
  og_image: NOT_YET,
  og_title: NOT_YET,
  og_description: NOT_YET,
  noindex: NOT_YET,
};

/**
 * Поля записи, о которых нет решения: ни в карте, ни в `UNMAPPED_SCHEMA_FIELDS`, ни служебные.
 * Проверяются и подполя `seo` — компонент тоже меняется вместе со схемой.
 */
export function unknownRecordFields(type: string, record: Record<string, unknown>): string[] {
  const mapped = FIELD_MAP.filter((e) => e.type === type).map((e) => e.source);
  const roots = new Set(mapped.map((source) => source.split('.')[0]!));
  const seoMapped = new Set(mapped.filter((s) => s.startsWith('seo.')).map((s) => s.slice(4)));
  const unknown: string[] = [];
  for (const [field, value] of Object.entries(record)) {
    if (SYSTEM_FIELDS.has(field)) continue;
    const decided = Object.hasOwn(UNMAPPED_SCHEMA_FIELDS, type) && Object.hasOwn(UNMAPPED_SCHEMA_FIELDS[type]!, field);
    if (!roots.has(field) && !decided) unknown.push(`${type}.${field}`);
    if (field === 'seo' && value && typeof value === 'object') {
      for (const sub of Object.keys(value)) {
        if (sub !== 'id' && !seoMapped.has(sub) && !Object.hasOwn(UNMAPPED_SEO_FIELDS, sub)) unknown.push(`${type}.seo.${sub}`);
      }
    }
  }
  return unknown;
}

/**
 * Источники карты, которых нет в записи ответа, — `поле снимка ← источник`. Отсутствие ключа — отказ,
 * кроме объявленных optional/optionalPerRecord источников. `null` и пустая коллекция — законные пустые
 * значения. Подполе проверяется, когда родитель — объект: компонент `seo` или связь (`course_group.legacy_id`).
 */
export function missingSourceFields(type: string, record: Record<string, unknown>, requireOptional = false): string[] {
  const missing = new Map<string, string>();
  for (const { field, source, optional, optionalPerRecord } of FIELD_MAP.filter((e) => e.type === type)) {
    const [root, sub] = source.split('.') as [string, string | undefined];
    const parent = record[root];
    const gone = !Object.hasOwn(record, root) ||
      (sub !== undefined && parent !== null && typeof parent === 'object' && !Array.isArray(parent) && !Object.hasOwn(parent, sub));
    if ((!optional || (requireOptional && !optionalPerRecord)) && gone && !missing.has(source)) {
      missing.set(source, `${type}.${field} ← ${source}`);
    }
  }
  return [...missing.values()];
}

/**
 * Есть ли в значении данные. Пустой rich-text (`<p></p>`, `&nbsp;`) и `false` — не данные: редактор,
 * очистивший поле, его не заполнял, а `false` — значение по умолчанию флага. Картинка, встраивание и
 * автоссылка без текста — данные: вырезаются только остальные теги.
 */
export function hasValue(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === 'string') {
    return value.replace(/<(?!img|iframe|video|audio|embed|object|https?:)[^>]*>|&nbsp;|&#160;|&#xa0;/gi, '').trim() !== '';
  }
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/**
 * Заполненные поля содержимого, которые сайт ещё не показывает (причина `UNSHOWN`): правка редактора
 * молча не дошла бы до сайта. Служебные отметки (`documents_state`, `documents_confirmation_*`) — не
 * `UNSHOWN`: у двух семинаров отметка уже стоит.
 */
export function filledUnshownContentFields(type: string, record: Record<string, unknown>): string[] {
  const fields = UNMAPPED_SCHEMA_FIELDS[type] ?? {};
  const missing = Object.keys(fields).filter((f) => fields[f] === UNSHOWN && hasValue(record[f])).map((f) => `${type}.${f}`);
  if (type === 'seminars' && record.content_format !== 'structured') {
    for (const field of ['documents', 'training_registries', 'nmo']) {
      if (hasValue(record[field])) missing.push(`${type}.${field}`);
    }
  }
  return missing;
}

/**
 * Полнота относительно КОНТРАКТА снимка (`content-contract.ts`, `REQUIRED_SNAPSHOT_FIELDS`),
 * а не относительно фикстуры: фикстура сама может быть неполной (design.md, Risks).
 */
export function checkFieldMapCompleteness(input: {
  map: readonly FieldMapEntry[];
  required: readonly RequiredFieldGroup[];
}): { ok: boolean; missing: { type: string; field: string }[]; vacuous: boolean } {
  const { map, required } = input;
  const vacuous = map.length === 0 || required.length === 0;
  if (vacuous) return { ok: false, missing: [], vacuous: true };

  const missing: { type: string; field: string }[] = [];
  for (const group of required) {
    const covered = map.some((entry) => entry.type === group.type && group.anyOf.includes(entry.field));
    if (!covered) missing.push({ type: group.type, field: group.anyOf[0]! });
  }
  return { ok: missing.length === 0, missing, vacuous: false };
}

/** Атрибут компонента `shared.seo` и подобных — второй сегмент пути `seo.seo_title`. */
function componentAttributeMissing(
  attr: { type: string; component?: string } | undefined,
  subfield: string,
  components: Record<string, CmsSchema>,
): boolean {
  if (!attr || attr.type !== 'component' || !attr.component) return false;
  const componentSchema = components[attr.component];
  if (!componentSchema) return false;
  return componentSchema.attributes[subfield] === undefined;
}

/**
 * Сверка объявленного соответствия со схемой CMS: исчезнувший источник — отказ с названием
 * ОБОИХ имён; поле схемы, не названное ни в одном соответствии, — не отказ, но и не тишина.
 */
export function checkFieldMapAgainstSchema(input: {
  map: readonly FieldMapEntry[];
  schemas: Record<string, CmsSchema>;
  components: Record<string, CmsSchema>;
  allowOptionalMissing?: boolean;
}): {
  ok: boolean;
  missingSources: { type: string; field: string; source: string }[];
  unmapped: { type: string; field: string }[];
} {
  const { map, schemas, components, allowOptionalMissing = false } = input;
  const missingSources: { type: string; field: string; source: string }[] = [];
  const coveredRoots = new Map<string, Set<string>>();

  for (const entry of map) {
    const [root, subfield] = entry.source.split('.');
    const schema = schemas[entry.type];
    const attr = schema?.attributes[root!];
    const gone = attr === undefined || (subfield !== undefined && componentAttributeMissing(attr, subfield, components));
    if (gone) {
      if (entry.optional && allowOptionalMissing) continue;
      missingSources.push({ type: entry.type, field: entry.field, source: entry.source });
    } else {
      const set = coveredRoots.get(entry.type) ?? new Set<string>();
      set.add(root!);
      coveredRoots.set(entry.type, set);
    }
  }

  const unmapped: { type: string; field: string }[] = [];
  for (const [type, schema] of Object.entries(schemas)) {
    const covered = coveredRoots.get(type) ?? new Set<string>();
    for (const field of Object.keys(schema.attributes)) {
      if (!covered.has(field)) unmapped.push({ type, field });
    }
  }

  return { ok: missingSources.length === 0, missingSources, unmapped };
}
