import { checkBookSellerDetails } from '../../../cms/src/lib/book-seller.ts';
import { siteContactPhones } from './site-contact-phones';
import { resolveSeminar } from './seminar-identity';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { localizeAssetUrls } from './media.js';
import { withPublicOfferDocument } from './public-offer.js';
import { byExplicitOrder } from '../../scripts/lib/content-order';
import { calendarDay, calendarDayDate } from './schedule-window';
export { stripLegacySeminarTail, relForExternalUrl, isSafeRichHtml, terminalSanitize, rewriteSafeRichHtml } from './html-cleaner.js';
export type { SafeRichHtml } from './html-cleaner.js';
import { cleanBodyHtml as cleanHtml, type SafeRichHtml } from './html-cleaner.js';

let _panels: Record<string, Record<string, string>> | null = null;

/**
 * Контент свёрнутых секций, восстановленный с живого сайта отдельным проходом
 * браузера (web/scripts/recover-collapsibles.mjs). Понадобился потому, что на
 * ikpk.su аккордеоны сделаны на Radix Collapsible: закрытая панель не
 * смонтирована в DOM, и обычный HTTP-скрейп забрал только заголовки — 401
 * секция на 96 страницах, включая учебные планы программ и всю «Оплату».
 */
function panelsFor(path?: string): Record<string, string> | undefined {
  if (!path) return undefined;
  if (!_panels) _panels = loadJson<Record<string, Record<string, string>>>('collapsible_panels.json');
  const key = path.replace(/\/+$/, '') || '/';
  return withPublicOfferDocument(key, _panels[key]);
}

/**
 * Чистит легаси-HTML для вывода. Второй аргумент — путь страницы (для
 * restored collapsible panels) либо стабильный source `{ type, id }`.
 */
export function cleanBodyHtml(
  html: string,
  pathOrSource?: string | { type: string; id: string; path?: string; includeLegacyPanels?: boolean },
  legacyCtaHref?: string,
): SafeRichHtml {
  const source = typeof pathOrSource === 'object' && pathOrSource
    ? pathOrSource
    : { type: 'page', id: pathOrSource ?? 'unknown', path: pathOrSource };
  const path = source.path ?? (typeof pathOrSource === 'string' ? pathOrSource : undefined);
  const includeLegacyPanels = typeof pathOrSource !== 'object' || pathOrSource === null || pathOrSource.includeLegacyPanels !== false;
  return cleanHtml(html, {
    panels: includeLegacyPanels ? panelsFor(path) : undefined,
    organizationPhones: path?.replace(/\/+$/, '') === '/svedeniya-ob-obrazovatelnoy-organizatsii'
      ? siteContactPhones(getPages()) : undefined,
    legacyCtaHref,
    sourceType: source.type,
    sourceId: source.id,
  });
}

const WEB_ROOT = process.cwd();
const REPO_ROOT = join(WEB_ROOT, '..');

type SnapshotFile = {
  pinned?: boolean;
  referenceDate: string;
  fingerprint?: string;
  snapshotId?: string;
  origin?: { url?: string };
  content: { types: Record<string, unknown>; site_documents?: unknown };
};

let _snapshot: SnapshotFile | null = null;
let _snapshotDir: string | null = null;

function snapshotDir(): string {
  if (_snapshotDir) return _snapshotDir;
  const fromEnv = process.env.CONTENT_SNAPSHOT_DIR;
  const candidates = [
    fromEnv,
    join(WEB_ROOT, '.snapshot'),
    join(REPO_ROOT, 'fixtures', 'content-snapshot'),
  ].filter((v): v is string => Boolean(v));
  for (const dir of candidates) {
    if (existsSync(join(dir, 'snapshot.json'))) {
      _snapshotDir = dir;
      return dir;
    }
  }
  throw new Error(
    'снимок контента не найден (CONTENT_SNAPSHOT_DIR / web/.snapshot / fixtures/content-snapshot)',
  );
}

function loadSnapshot(): SnapshotFile {
  if (_snapshot) return _snapshot;
  const raw = readFileSync(join(snapshotDir(), 'snapshot.json'), 'utf-8');
  const source = JSON.parse(raw) as SnapshotFile;
  _snapshot = JSON.parse(localizeAssetUrls(raw, source.origin?.url)) as SnapshotFile;
  return _snapshot;
}

/** Опорная дата снимка, которым идёт сборка. */
export function getSnapshotReferenceDate(): string {
  return loadSnapshot().referenceDate;
}

/** Clock for dated offers rendered into static HTML. Snapshot age must not keep old offers visible. */
export function getSeminarBuildNow(): Date {
  const override = process.env.SEMINAR_BUILD_NOW;
  if (!override) return new Date();
  const instant = new Date(override);
  if (Number.isNaN(instant.getTime())) throw new Error(`Invalid SEMINAR_BUILD_NOW: ${override}`);
  return instant;
}

export function getSnapshotIdentity(): { fingerprint?: string; snapshotId?: string; referenceDate: string } {
  const snap = loadSnapshot();
  return { fingerprint: snap.fingerprint, snapshotId: snap.snapshotId, referenceDate: snap.referenceDate };
}

const TYPE_BY_FILE: Record<string, string> = {
  'institutes.json': 'institutes',
  'course_groups.json': 'course_groups',
  'seminars.json': 'seminars',
  'teachers.json': 'teachers',
  'articles.json': 'articles',
  'schedule_entries.json': 'schedule_entries',
  'news.json': 'news',
  'promotions.json': 'promotions',
  'video_playlists.json': 'video_playlists',
  'static_pages.json': 'static_pages',
};

function loadJson<T>(filename: string): T {
  if (filename === 'collapsible_panels.json') {
    const panelsPath = join(snapshotDir(), 'collapsible_panels.json');
    const raw = readFileSync(panelsPath, 'utf-8');
    return JSON.parse(localizeAssetUrls(raw)) as T;
  }
  const type = TYPE_BY_FILE[filename];
  if (!type) throw new Error(`неизвестный файл снимка: ${filename}`);
  const records = loadSnapshot().content.types[type];
  if (records === undefined) throw new Error(`в снимке нет типа ${type}`);
  // Локализация уже применена ко всему снимку; повторно сериализуем только запись.
  return records as T;
}

// ---------- Types ----------

export interface Institute {
  legacy_id: string;
  legacy_url: string;
  name: string;
  slug: string;
  seo_title: string;
  seo_description: string;
  description_html: string;
  description_text: string;
  images: string[];
  order?: number;
}

export interface CourseGroup {
  legacy_id: string;
  legacy_url: string;
  name: string;
  slug: string;
  institute_legacy_id: string;
  seo_title: string;
  seo_description: string;
  og_title?: string | null;
  og_description?: string | null;
  og_image?: string | null;
  og_image_alt?: string | null;
  description_html: string;
  description_text: string;
  images: string[];
  /** Порядок с живого сайта (priority); отсутствует у записей, снятых с сайта. */
  order?: number;
}

export interface SeminarTeacherRef {
  documentId?: string;
  legacy_id?: number | string;
  name: string;
  order?: number;
}

export interface RegistryFact { name?: string | null; international?: boolean | null; subject?: 'training' | 'document' | null; url?: string | null; basis?: string | null }
export interface SeminarDocument {
  document: string;
  document_type_unspecified?: boolean | null;
  issuer?: string | null;
  issuer_unknown?: boolean | null;
  prior_education?: 'unspecified' | 'none' | 'medical' | 'physical-or-pedagogical' | 'other' | null;
  prior_education_note?: string | null;
  outcome?: 'completed' | 'assessment-failed' | 'assessment-not-completed' | 'partially-completed' | 'expelled' | null;
  completion_scope?: 'unspecified' | 'this-seminar' | 'full-cycle' | 'other-seminar' | 'course' | null;
  completion_required?: boolean | null;
  completion_cycle_name?: string | null;
  completion_after_seminar_number?: number | null;
  other_seminar_href?: string | null;
  other_seminar_label?: string | null;
  signed_by?: 'teacher' | 'unspecified' | null;
  qualification_topic?: string | null;
  basis?: string | null;
  hours_mode?: 'unspecified' | 'actual-completed' | null;
  hours_may_vary?: boolean | null;
  regulation_url?: string | null;
  regulation_issuer?: string | null;
  document_on_template?: boolean | null;
  includes_completed_level?: boolean | null;
  registry?: RegistryFact[] | null;
}

export interface Seminar {
  documentId?: string;
  legacy_id: string;
  legacy_url: string;
  name: string;
  slug: string;
  course_group_legacy_id: string;
  seo_title: string;
  seo_description: string;
  og_title?: string | null;
  og_description?: string | null;
  og_image?: string | null;
  og_image_alt?: string | null;
  description_html: string;
  description_text: string;
  full_text_html?: string | null;
  duration?: string | null;
  audience?: string | null;
  content_format?: 'legacy' | 'structured' | null;
  content_section_anchors?: Record<string, string | string[]> | null;
  documents_state?: 'issued' | 'not-issued' | 'unconfirmed' | null;
  documents?: SeminarDocument[] | null;
  training_registries?: RegistryFact[] | null;
  nmo?: { status?: 'unspecified' | 'possible' | 'awarded' | null; audience?: string | null; awarded_for?: string | null; completion_required?: boolean | null; purpose?: string | null; url?: string | null } | null;
  learning_mode?: string | null;
  learning_plan?: string | null;
  recommendations?: string | null;
  images: string[];
  /** Преподаватели семинара из каталога (не «любой с фото у института»). */
  teachers?: SeminarTeacherRef[];
  // Поля `status` здесь нет намеренно, хотя в данных оно есть. Это СНИМОК на
  // момент импорта: `refresh-catalog.ts` считает его от календаря того дня, и со
  // временем «planned» превращается в ложное «Набор открыт» у семинара, чьи
  // даты прошли. Страница обязана считать актуальность от даты сборки — так уже
  // делают расписание и страница семинара, отбирая записи расписания с будущей
  // датой. Отсутствие поля в типе делает возврат дефекта ошибкой typecheck, а не
  // тихой регрессией: ранее компонент `SeminarCard.astro` выводил по нему
  // «Набор открыт», причём отрендерен он не был ни на одной странице — ревью
  // правило подписи в мёртвом коде.
  hours?: number | string | null;
  certificate_type?: string | null;
  /** Порядок с живого сайта (priority); отсутствует у записей, снятых с сайта. */
  order?: number;
}

export interface Teacher {
  documentId?: string;
  legacy_id?: string | number;
  legacy_url?: string;
  name: string;
  slug: string;
  trait?: PersonTrait;
  /** Снимок получает это значение из CMS relation `institute`, а не из поля персоны. */
  institute_legacy_id?: string;
  bio_html: string;
  bio_text: string;
  photo: string;
  hidden_from_listings?: boolean;
  /** Порядок с живого сайта (priority); отсутствует у записей, снятых с сайта. */
  order?: number;
}

export type PersonTrait = 'teacher' | 'method-author';

export function personRoleLabels(trait?: PersonTrait): { title: string; breadcrumb: string; about: string } {
  if (trait === 'method-author') {
    return { title: 'автор методики', breadcrumb: 'Авторы методик', about: 'Об авторе методики' };
  }
  return { title: 'преподаватель', breadcrumb: 'Преподаватели', about: 'О преподавателе' };
}

export function institutePeopleSectionLabel(instituteSlug: string): string {
  return instituteSlug === 'institut-apledzhera' || instituteSlug === 'institut-barralya'
    ? 'Авторы методик'
    : 'Преподаватели';
}

export function groupTeachersByTrait(teachers: readonly Teacher[]): Record<PersonTrait, Teacher[]> {
  return {
    teacher: teachers.filter((teacher) => teacher.trait === 'teacher'),
    'method-author': teachers.filter((teacher) => teacher.trait === 'method-author'),
  };
}

export function pedagogicalStaff(teachers: readonly Teacher[]): Teacher[] {
  return teachers.filter((teacher) => teacher.trait === 'teacher' && teacher.hidden_from_listings !== true);
}

export interface Article {
  legacy_id: string;
  legacy_url: string;
  title: string;
  slug: string;
  seo_title: string;
  seo_description: string;
  body_html: string;
  body_text: string;
  published_at: string | null;
  image: string | null;
  og_image?: string | null;
  og_title?: string | null;
  og_description?: string | null;
  og_image_alt?: string | null;
}

export interface ScheduleEntry {
  startTime?: string | null;
  timeZone?: string | null;
  startTimeOffset?: string | null;
  isOnline?: boolean;
  id: number;
  status: string;
  name: string;
  seminar: { id: number; documentId?: string; name: string; slug: string };
  institute: { id: number; name: string; shortname: string };
  startAt: string;
  endAt: string;
  teachers: { id: number | string; documentId?: string; fullName: string }[];
  image: { url: string; id: string } | null;
  isFree: boolean;
  isEventCollection: boolean;
  description: string | null;
  oldPrice: number;
  newPrice: number;
  city: { id: number; name: string };
  program: { id: number; slug: string; name: string };
  additionalText: string;
  duration: string | null;
  registrationFormLink: string;
}

export interface NewsItem {
  id: number;
  priority: number;
  name: string;
  image: { url: string; id: string };
  description: string;
  createdAt: string;
  link: string;
}

export interface Promotion {
  id: number;
  name: string;
  priority: number;
  image: { url: string; id: string };
  description: string;
  link: string;
  createdAt: string;
  type: string;
}

export interface VideoPlaylist {
  legacy_id: string;
  legacy_url: string;
  title: string;
  slug: string;
  seo_title: string;
  seo_description: string | null;
  description_html: string;
  description_text: string;
  images: string[];
}

export interface StaticPage {
  center_phone?: string | null;
  manager_phone?: string | null;
  student_document_form_url?: string | null;
  legacy_id: string;
  legacy_url: string;
  title: string;
  slug: string;
  seo_title: string;
  seo_description: string;
  body_html: string;
  body_text: string;
  organization_sections?: OrganizationSection[];
  seller_name?: string | null;
  seller_inn?: string | null;
  seller_ogrnip?: string | null;
  show_privacy_previous_edition?: boolean;
  privacy_previous_edition?: { title?: string; url?: string } | null;
}

export interface OrganizationSection {
  anchor: string;
  legacy_anchor?: string | null;
  title: string;
  visible: boolean;
  kind: 'basic' | 'education' | 'pedagogical_staff' | 'content' | string;
  details?: { label: string; value: string; phone_source?: 'center' | 'center_and_manager' | null }[];
  programs?: { name: string; duration?: string; format?: string }[];
  body_html?: string;
  documents?: { title: string; url: string }[];
}

export interface SiteDocument {
  id?: string;
  title: string;
  purpose: string;
  url: string;
}

// ---------- Data accessors ----------

let _institutes: Institute[] | null = null;
export function getInstitutes(): Institute[] {
  if (!_institutes) _institutes = loadJson<Institute[]>('institutes.json');
  return byExplicitOrder(_institutes, (item) => item.slug);
}

export function getInstitute(slug: string): Institute | undefined {
  return getInstitutes().find((i) => i.slug === slug);
}

let _courseGroups: CourseGroup[] | null = null;
export function getCourseGroups(instituteSlug?: string): CourseGroup[] {
  if (!_courseGroups) _courseGroups = loadJson<CourseGroup[]>('course_groups.json');
  if (instituteSlug) {
    return byExplicitOrder(
      _courseGroups.filter((cg) => cg.institute_legacy_id === instituteSlug),
      (item) => item.slug,
    );
  }
  return byExplicitOrder(_courseGroups, (item) => item.slug);
}

export function getCourseGroup(slug: string): CourseGroup | undefined {
  return getCourseGroups().find((cg) => cg.slug === slug);
}

let _seminars: Seminar[] | null = null;
export function getSeminars(courseGroupLegacyId?: string): Seminar[] {
  if (!_seminars) _seminars = loadJson<Seminar[]>('seminars.json');
  if (courseGroupLegacyId) {
    return byExplicitOrder(
      _seminars.filter((s) => s.course_group_legacy_id === courseGroupLegacyId),
      (item) => item.slug,
    );
  }
  return byExplicitOrder(_seminars, (item) => item.slug);
}

export function getSeminar(slug: string): Seminar | undefined {
  return getSeminars().find((s) => s.slug === slug);
}

let _teachers: Teacher[] | null = null;
export function getTeachers(instituteSlug?: string): Teacher[] {
  if (!_teachers) _teachers = loadJson<Teacher[]>('teachers.json');
  if (instituteSlug) {
    return byExplicitOrder(
      _teachers.filter((t) => t.institute_legacy_id === instituteSlug),
      (item) => item.slug,
    );
  }
  return byExplicitOrder(_teachers, (item) => item.slug);
}

export function getTeacher(slug: string): Teacher | undefined {
  return getTeachers().find((t) => t.slug === slug);
}

export { teacherPageHref } from './teacher-page-href.ts';

/** Resolve a teacher ref without guessing from a potentially shared display name. */
export function resolveTeacherReference(
  reference: { documentId?: string; id?: number | string; legacy_id?: number | string },
  teachers: Teacher[],
): Teacher | undefined {
  if (reference.documentId !== undefined) {
    if (typeof reference.documentId !== 'string') return undefined;
    const documentId = reference.documentId.trim();
    if (!documentId) return undefined;
    const matches = teachers.filter((teacher) => teacher.documentId === documentId);
    return matches.length === 1 ? matches[0] : undefined;
  }

  const legacyId = reference.legacy_id ?? reference.id;
  if (legacyId === undefined || legacyId === null || String(legacyId).trim() === '') return undefined;
  const matches = teachers.filter((teacher) => teacher.legacy_id !== undefined && String(teacher.legacy_id) === String(legacyId));
  return matches.length === 1 ? matches[0] : undefined;
}

let _articles: Article[] | null = null;
export function getArticles(): Article[] {
  if (!_articles) _articles = loadJson<Article[]>('articles.json');
  return _articles;
}

export function getArticle(slug: string): Article | undefined {
  return getArticles().find((a) => a.slug === slug);
}

let originalRegistrationLinks: Map<number, string | null> | undefined;

export function getSnapshotRegistrationLinks(): ReadonlyMap<number, string | null> {
  if (!originalRegistrationLinks) {
    const raw = readFileSync(join(snapshotDir(), 'snapshot.json'), 'utf8');
    const { content } = JSON.parse(raw) as SnapshotFile;
    const entries = content.types.schedule_entries as Array<{ id: number; registrationFormLink: string | null }>;
    originalRegistrationLinks = new Map(entries.map(({ id, registrationFormLink }) => [id, registrationFormLink]));
  }
  return originalRegistrationLinks;
}

let _schedule: ScheduleEntry[] | null = null;
export function getScheduleEntries(): ScheduleEntry[] {
  if (!_schedule) _schedule = loadJson<ScheduleEntry[]>('schedule_entries.json').map(normalizeScheduleEntry).map(withSeminarDefaults).map(withSeminarTeachers);
  return _schedule;
}

let _news: NewsItem[] | null = null;
export function getNews(): NewsItem[] {
  if (!_news) _news = loadJson<NewsItem[]>('news.json');
  return _news.sort((a, b) => a.priority - b.priority);
}

let _promotions: Promotion[] | null = null;
export function getPromotions(): Promotion[] {
  if (!_promotions) _promotions = loadJson<Promotion[]>('promotions.json');
  return _promotions.sort((a, b) => a.priority - b.priority);
}

let _videos: VideoPlaylist[] | null = null;
export function getVideoPlaylists(): VideoPlaylist[] {
  if (!_videos) _videos = loadJson<VideoPlaylist[]>('video_playlists.json');
  return _videos;
}

export function getVideoPlaylist(slug: string): VideoPlaylist | undefined {
  return getVideoPlaylists().find((v) => v.slug === slug);
}

let _pages: StaticPage[] | null = null;
export function getPages(): StaticPage[] {
  if (!_pages) _pages = loadJson<StaticPage[]>('static_pages.json');
  return _pages;
}

export function getPage(slug: string): StaticPage | undefined {
  return getPages().find((p) => p.slug === slug);
}

export function getVisibleTeachers(instituteSlug?: string): Teacher[] {
  return getTeachers(instituteSlug).filter((teacher) => teacher.hidden_from_listings !== true);
}

export function getSiteDocuments(): SiteDocument[] | undefined {
  return validateSiteDocumentCollection(loadSnapshot().content.site_documents);
}

export function validateSiteDocumentCollection(documents: unknown): SiteDocument[] | undefined {
  if (documents === undefined) return undefined;
  if (!Array.isArray(documents)) throw new Error('В снимке content.site_documents должен быть списком документов.');
  return documents.map((document, index) => {
    if (!document || typeof document !== 'object') throw new Error(`content.site_documents[${index}] имеет неверный формат.`);
    const item = document as Partial<SiteDocument>;
    if (typeof item.title !== 'string' || !item.title.trim() || typeof item.purpose !== 'string' || !item.purpose.trim()) {
      throw new Error(`content.site_documents[${index}] должен содержать название и назначение.`);
    }
    if (item.id !== undefined && (typeof item.id !== 'string' || !item.id.trim())) {
      throw new Error(`content.site_documents[${index}] содержит неверный id.`);
    }
    const url = managedPdfHref(item.url, `content.site_documents[${index}]`);
    return { ...item, title: item.title, purpose: item.purpose, url } as SiteDocument;
  });
}

export function getSiteDocumentHref(purpose: string): string | undefined {
  return selectSiteDocumentHref(getSiteDocuments(), purpose);
}

export function selectSiteDocumentHref(documents: readonly SiteDocument[] | undefined, purpose: string): string | undefined {
  if (!documents) return undefined;
  const matches = documents.filter((document) => document.purpose === purpose);
  if (matches.length > 1) throw new Error(`В снимке несколько документов назначения ${purpose}.`);
  return matches[0]?.url;
}

const SELLER_FIELDS = ['seller_name', 'seller_inn', 'seller_ogrnip'] as const;

export interface SellerDetails {
  seller_name: string;
  seller_inn: string;
  seller_ogrnip: string;
}

export function getSellerDetails(): SellerDetails | undefined {
  return getSellerDetailsFromPages(getPages());
}

export function getSellerDetailsFromPages(pages: readonly Partial<StaticPage>[]): SellerDetails | undefined {
  const books = pages.filter((page) => page.slug === 'knigi-i-uchebnye-materialy' || page.legacy_id === 'knigi-i-uchebnye-materialy');
  if (books.length > 1) throw new Error('Реквизиты продавца неоднозначны в снимке страниц.');
  return validateSellerRecords(books);
}

export function validateSellerRecords(records: readonly Partial<StaticPage>[]): SellerDetails | undefined {
  const managedRecords = records.filter((page) => SELLER_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(page, field)));
  if (managedRecords.length === 0) return undefined;
  const details = managedRecords.map((page) => {
    const error = checkBookSellerDetails(page.seller_name, page.seller_inn, page.seller_ogrnip);
    if (error) throw new Error(error);
    return { seller_name: page.seller_name!.trim(), seller_inn: page.seller_inn?.trim() ?? '',
      seller_ogrnip: page.seller_ogrnip?.trim() ?? '' };
  });
  if (details.some((item) => item.seller_name !== details[0].seller_name || item.seller_inn !== details[0].seller_inn || item.seller_ogrnip !== details[0].seller_ogrnip)) {
    throw new Error('Реквизиты продавца на страницах книг и сотрудничества различаются.');
  }
  return details[0];
}

export function hasManagedContentPayload(): boolean {
  const pages = getPages();
  const own = (value: object, key: string) => Object.prototype.hasOwnProperty.call(value, key);
  return own(loadSnapshot().content, 'site_documents') || pages.some((page) => (
    page.slug === 'politika-konfidencialnosti' ||
    (page.slug === 'svedeniya-ob-obrazovatelnoy-organizatsii' && own(page, 'organization_sections')) ||
    SELLER_FIELDS.some((field) => own(page, field))
  ));
}

export function getOrganizationSections(): OrganizationSection[] | undefined {
  const page = getPage('svedeniya-ob-obrazovatelnoy-organizatsii');
  if (!page || !Object.prototype.hasOwnProperty.call(page, 'organization_sections')) return undefined;
  if (!Array.isArray(page.organization_sections)) throw new Error('organization_sections должен быть списком разделов.');
  return page.organization_sections.map((section, index) => {
    if (!section || typeof section !== 'object' || typeof section.anchor !== 'string' || !section.anchor.trim() ||
        typeof section.title !== 'string' || !section.title.trim() || typeof section.visible !== 'boolean' ||
        typeof section.kind !== 'string' || !section.kind.trim()) {
      throw new Error(`organization_sections[${index}] имеет неверный формат.`);
    }
    for (const detail of section.details ?? []) {
      if (detail.phone_source != null &&
          (section.kind !== 'basic' || !['center', 'center_and_manager'].includes(detail.phone_source))) {
        throw new Error(`organization_sections[${index}].details имеет неизвестный phone_source.`);
      }
    }
    return section;
  });
}

function hasUnsafePdfPathCharacters(path: string): boolean {
  return /[\\?#]/.test(path) || [...path].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}

const CANONICAL_MANAGED_PDF_PATH = /^\/documents\/site\/[a-f0-9]{64}\.pdf$/u;

export function managedPdfHref(value: unknown, context: string): string {
  if (typeof value !== 'string' || value !== value.trim() || !value.startsWith('/') || value.startsWith('//') ||
      hasUnsafePdfPathCharacters(value) || /%(?:2f|5c|00|0[0-9a-f]|1[0-9a-f]|7f)/i.test(value) ||
      value.split('/').some((part) => part === '.' || part === '..')) {
    throw new Error(`${context}: нужен безопасный origin-relative адрес PDF.`);
  }
  let url: URL;
  let decodedPath: string;
  try {
    url = new URL(value, 'https://ikpk.su');
    decodedPath = decodeURIComponent(value);
  } catch {
    throw new Error(`${context}: некорректный адрес PDF.`);
  }
  if (url.origin !== 'https://ikpk.su' || url.username || url.password || url.search || url.hash ||
      hasUnsafePdfPathCharacters(decodedPath) ||
      decodedPath.split('/').some((part) => part === '.' || part === '..') || !decodedPath.toLowerCase().endsWith('.pdf')) {
    throw new Error(`${context}: адрес PDF должен быть каноническим локальным путём к PDF.`);
  }
  return value;
}

export function managedPdfPath(value: string): string {
  return new URL(value, 'https://ikpk.su').pathname;
}

export function managedPdfDownloadFilename(href: string, title: unknown): string | undefined {
  if (!CANONICAL_MANAGED_PDF_PATH.test(href)) return undefined;
  const rawTitle = typeof title === 'string' ? title.normalize('NFC') : '';
  const cleaned = rawTitle
    .replace(/[^\p{L}\p{N}\p{M} ._()\-]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/^\.+|\.+$/gu, '')
    .replace(/(?:\.pdf)+$/iu, '')
    .replace(/[. ]+$/gu, '');
  const codepoints = Array.from(cleaned).slice(0, 160);
  while (codepoints.length && Buffer.byteLength(`${codepoints.join('')}.pdf`, 'utf8') > 180) codepoints.pop();
  const stem = codepoints.join('').replace(/[. ]+$/gu, '') || 'Документ';
  return `${stem}.pdf`;
}

// Helper: find institute slug for a course group
export function getInstituteForCourseGroup(cgLegacyId: string): string {
  const parts = cgLegacyId.split('/');
  return parts[0];
}

// Helper: find course group legacy ID for a seminar
export function getCourseGroupForSeminar(seminar: Seminar): CourseGroup | undefined {
  return getCourseGroups().find(
    (cg) => cg.legacy_id === seminar.course_group_legacy_id
  );
}

// Helper: format price
export function formatPrice(price: number): string {
  // Бесплатность задаётся isFree у проведения, а не нулём в поле цены.
  if (!Number.isFinite(price) || price <= 0) return 'Цена уточняется';
  return new Intl.NumberFormat('ru-RU').format(price) + ' ₽';
}

// Helper: format date
export function formatDate(dateStr: string): string {
  const d = new Date(dateStr);
  return d.toLocaleDateString('ru-RU', {
    // Даты в CMS — московская полночь; без пояса день зависит от машины сборки.
    timeZone: 'Europe/Moscow',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

// Helper: strip h1 tags from body_html to avoid duplicate h1 with page template
export function stripH1(html: string): string {
  return html.replace(/<h1[^>]*>[\s\S]*?<\/h1>/gi, '');
}
export function stripHtml(html: string | null | undefined): string {
  return (html ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

// Helper: excerpt
/**
 * Лид карточки статьи: текст без служебной шапки «Заголовок ДД мес., ГГГГ | Автор».
 *
 * Шапка приехала из скрейпа: она есть у всех 68 статей и повторяет то, что карточка уже
 * показывает заголовком, а заодно выносит на экран дату выкладки — ровно то, что просили
 * убрать (D22).
 *
 * **Снимается только ШАПКА ЦЕЛИКОМ, распознанная по всем трём частям сразу** — заголовок,
 * затем дата, затем разделитель `|`. Две первые редакции срезали части по отдельности и
 * портили обычный текст:
 *
 *  - «12 декабря 2007 г. в Бирюзовом зале прошла встреча» теряло дату, потому что дата
 *    снималась независимо от заголовка;
 *  - у статьи с заголовком «Психология» текст «Психология помогает понять причины
 *    поведения.» терял подлежащее, потому что заголовок снимался независимо от даты.
 *
 * Обе формы — законный текст статьи, а не шапка. Если распознать шапку целиком не удалось,
 * текст возвращается как есть: лишний повтор заголовка в лиде дешевле молча испорченной
 * фразы.
 */
const LEAD_MONTH = '(?:янв|фев|мар|апр|ма[йя]|июн|июл|авг|сен|окт|ноя|дек)[а-я]*\\.?';
const LEAD_HEADER_TAIL = new RegExp(`^\\s*\\d{1,2}\\s*${LEAD_MONTH},?\\s*\\d{4}\\s*(?:г\\.)?\\s*\\|\\s*`, 'i');

export function articleLead(title: string, text: string): string {
  const normalized = stripHtml(text).replace(/\s+/g, ' ').trim();
  const head = (title ?? '').replace(/\s+/g, ' ').trim();
  if (!head || !normalized.toLowerCase().startsWith(head.toLowerCase())) return normalized;
  const rest = normalized.slice(head.length);
  const header = rest.match(LEAD_HEADER_TAIL);
  // Заголовок совпал, а даты с разделителем за ним нет — значит это начало предложения,
  // а не шапка: режущая правка здесь и съедала подлежащее.
  if (!header) return normalized;
  return rest.slice(header[0].length).trim();
}

export function excerpt(text: string | null | undefined, maxLen = 200): string {
  const clean = stripHtml(text);
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen).replace(/\s+\S*$/, '') + '…';
}

function finiteNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Number.NaN;
}

function normalizeCity(city: unknown): ScheduleEntry['city'] {
  if (typeof city === 'string') return { id: 0, name: city };
  const rec = city as { id?: unknown; name?: unknown } | null | undefined;
  if (rec && typeof rec.name === 'string') {
    return { id: typeof rec.id === 'number' ? rec.id : 0, name: rec.name };
  }
  return { id: 0, name: '' };
}

/**
 * CMS пишет `city` строкой и `price`, закреплённая фикстура — `{ name }` и `newPrice`.
 * Сайт читает вторую форму; без сведения живой снимок даёт «Уточняется» и «не число ₽».
 */
export function normalizeScheduleEntry(raw: ScheduleEntry | Record<string, unknown>): ScheduleEntry {
  const record = raw as Record<string, unknown>;
  return {
    ...(raw as ScheduleEntry),
    city: record.isOnline === true ? { id: 0, name: 'Онлайн' } : normalizeCity(record.city),
    newPrice: finiteNumber(record.newPrice ?? record.price),
  };
}

export type DurationDisplayMode = 'short' | 'seminar-event' | 'schedule-row';

export function formatDurationDisplay(
  value: string | number | null | undefined,
  options: { mode?: DurationDisplayMode; startAt?: string; endAt?: string } = {},
): string {
  const { mode = 'short', startAt, endAt } = options;
  const duration = String(value ?? '').trim();
  const startDay = startAt ? calendarDay(startAt) : '';
  const endDay = endAt ? calendarDay(endAt) : '';
  const hasDates = Boolean(startDay && endDay);
  const formatDate = (dateValue: string) => calendarDayDate(dateValue).toLocaleDateString('ru-RU', {
    timeZone: 'UTC', day: '2-digit', month: '2-digit', year: 'numeric',
  });
  const dateRange = hasDates
    ? startDay === endDay ? formatDate(startAt!) : `${formatDate(startAt!)} - ${formatDate(endAt!)}`
    : '';
  if (!duration) {
    const fallback = 'Продолжительность не задана';
    return mode === 'schedule-row' && dateRange ? `${dateRange} - ${fallback}` : fallback;
  }
  const hoursMatch = duration.match(/^(\d+)(?:\s+час(?:а|ов)?)?$/u);

  if (!hoursMatch) {
    if (mode === 'schedule-row' && dateRange) return `${dateRange} - ${duration}`;
    return duration;
  }

  const hours = Number(hoursMatch[1]);
  const pluralize = (number: number, one: string, few: string, many: string): string => {
    const mod10 = number % 10;
    const mod100 = number % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
    return many;
  };
  const hoursLabel = `${hours} ${pluralize(hours, 'час', 'часа', 'часов')}`;

  if (mode === 'short') return /^\d+$/.test(duration) ? `${duration} ч` : duration;
  if (!hasDates) return hoursLabel;

  const start = calendarDayDate(startAt!);
  const end = calendarDayDate(endAt!);
  const daySpan = Math.round((end.getTime() - start.getTime()) / 86400000) + 1;
  if (mode === 'seminar-event') {
    return daySpan > 1 ? `${daySpan} ${pluralize(daySpan, 'день', 'дня', 'дней')} (${hoursLabel})` : hoursLabel;
  }

  const pricedDaySpan = Math.max(1, daySpan);
  const dayLabel = `${pricedDaySpan} ${pluralize(pricedDaySpan, 'день', 'дня', 'дней')}`;
  const pricedHoursLabel = hours > 0 ? hoursLabel : '-';
  if (startDay === endDay) return `${dateRange} - ${dayLabel} (${pricedHoursLabel})`;
  return `${dateRange} - ${dayLabel} (${pricedHoursLabel})`;
}

export function shortDuration(value: string | null | undefined): string {
  return formatDurationDisplay(value);
}

function withSeminarDefaults(entry: ScheduleEntry): ScheduleEntry {
  if (typeof entry.duration === 'string' && entry.duration.trim()) return entry;
  const seminar = resolveSeminar(getSeminars(), entry.seminar ?? {});
  return seminar?.duration ? { ...entry, duration: seminar.duration } : entry;
}

// Пустая связь проведения сохраняет прежнюю подстановку преподавателей семинара.
function withSeminarTeachers(entry: ScheduleEntry): ScheduleEntry {
  if (entry.teachers?.length || !entry.seminar) return entry;
  const seminar = resolveSeminar(getSeminars(), entry.seminar);
  if (!seminar?.teachers?.length) return entry;
  return {
    ...entry,
    teachers: seminar.teachers.map((teacher) => ({
      id: teacher.legacy_id ?? teacher.documentId ?? '',
      ...(teacher.documentId ? { documentId: teacher.documentId } : {}),
      fullName: teacher.name,
    })),
  };
}

export function getSeminarPagePaths() {
  const institutes = getInstitutes();
  const courseGroups = getCourseGroups();
  return getSeminars().flatMap((seminar) => {
    const courseGroup = courseGroups.find((group) => group.legacy_id === seminar.course_group_legacy_id);
    const institute = courseGroup && institutes.find((item) => item.slug === courseGroup.institute_legacy_id);
    return courseGroup && institute ? [{ seminar, courseGroup, institute }] : [];
  });
}

export function scheduleBelongsToSeminar(entry: ScheduleEntry, seminar: Seminar): boolean {
  const resolved = resolveSeminar(getSeminars(), entry.seminar ?? {});
  if (!resolved) return false;
  if (resolved.documentId || seminar.documentId) return !!resolved.documentId && resolved.documentId === seminar.documentId;
  return resolved.slug === seminar.slug && resolved.legacy_id === seminar.legacy_id &&
    resolved.course_group_legacy_id === seminar.course_group_legacy_id;
}
