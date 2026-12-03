#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { basename, isAbsolute, join } from 'node:path';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { validateSchemaSnapshot } from './audit-schema-snapshot.mjs';
import { normalizeStrapi565CoreStore, isStrapi565AddedCoreStoreValue } from './audit-strapi-565-core-store.mjs';
import { organizationContentSeedFingerprint } from './organization-content-seed-writer.mjs';
import {
  OCCURRENCE_COLUMNS, OCCURRENCE_FIELDS, addOccurrenceFormFields, inspectOccurrenceSource, isOccurrenceTimeStep, matchesOccurrenceResult,
} from './audit-occurrence-start-time.mjs';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
function readOrganizationModelSchema(model) {
  const path = `src/api/${model}/content-types/${model}/schema.json`;
  const compiled = new URL(`../dist/${path}`, import.meta.url);
  const source = new URL(`../${path}`, import.meta.url);
  return JSON.parse(readFileSync(existsSync(compiled) ? compiled : source, 'utf8'));
}
// These additive framework changes are accepted only for the exact audited
// 5.51.2 -> 5.65.0 transition. User and editor data remain under normal audit.
const STRAPI_565_COLUMNS = {
  strapi_ai_metadata_jobs: { heartbeat_at_ms: ['bigint', 'bigInteger'] },
  strapi_history_versions: Object.fromEntries(['source', 'author_type', 'author_model', 'author_id'].map(name => [name, ['varchar(255)', 'string']])),
  strapi_release_actions: { outcome: ['varchar(255)', 'string'], reason: ['json', 'jsonb'] },
  strapi_releases: { release_condition: ['varchar(255)', 'string'], total_published_entries: ['INTEGER', 'integer'], total_unpublished_entries: ['INTEGER', 'integer'], total_skipped_entries: ['INTEGER', 'integer'], failure_reason: ['varchar(255)', 'string'] },
  strapi_webhooks: { content_type_events: ['json', 'jsonb'] },
};
const STRAPI_565_TABLE_DDL_HASHES = new Map([
  ['strapi_audit_logs', '66a046b1ce973cb454ff1a9dc08ae03f5eccf83d514ea61d5d2ec8f43522f5fa'], // gitleaks:allow - public schema checksum, not a credential
  ['strapi_audit_logs_user_lnk', '0005b751c3d68fbacc133ed6a7ca3c01e54c9898184684904d6561498552b812'], // gitleaks:allow - public schema checksum, not a credential
]);
const STRAPI_565_FIELDS = new Map([
  ['strapi-super-admin\0plugin::content-manager.explorer.read\0plugin::content-releases.release', ['releaseCondition', 'totalPublishedEntries', 'totalUnpublishedEntries', 'totalSkippedEntries', 'failureReason']],
  ['strapi-super-admin\0plugin::content-manager.explorer.read\0plugin::content-releases.release-action', ['outcome', 'reason']],
]);
const STRAPI_565_NEW_GRANTS = new Map([
  ['strapi-super-admin\0plugin::content-manager.explorer.read\0admin::audit-log', ['action', 'date', 'user', 'payload'].sort()],
  ['strapi-super-admin\0admin::debug-dump.read\0null', null],
]);
const HASH = /^[a-f0-9]{64}$/;
const RUNNER_TABLES = new Set(['ikpk_migration_lineage', 'ikpk_migration_operations', 'ikpk_data_migration_history']);
const OPTIONAL_INHERITED_DATA_STEPS = new Set(['organization-content-seed-v1', 'book-seller-normalize-v1']);
const PERMISSION_CHANGE_TABLES = new Set(['admin_permissions', 'admin_permissions_role_lnk']);
const PERMISSION_TIMESTAMP_COLUMNS = ['created_at', 'updated_at', 'published_at'];
const CORE_STORE_TABLE = 'strapi_core_store_settings';
const PAGE_CONFIG_KEY = 'plugin_content_manager_configuration_content_types::api::page.page';
const PHONE_LABELS = {
  center_phone: { label: 'Телефон центра', description: 'Телефоны для сайта задаются в этих двух полях. Текст Body на странице /kontakty не выводится.' },
  manager_phone: { label: 'Мобильный телефон менеджера' },
};
const STUDENT_FORM_FIELD = 'student_document_form_url';
const STUDENT_FORM_LABEL = 'Ссылка на форму заполнения документов';
const ORGANIZATION_SEED_PAGE_COLUMNS = [
  { name: 'organization_seed_sha_256', type: 'varchar(255)' },
  { name: 'privacy_seed_sha_256', type: 'varchar(255)' },
];
const HISTORICAL_ORGANIZATION_ANCHORS = [
  ...Array.from({ length: 17 }, (_, index) => `section-${index + 1}`),
  ...Array.from({ length: 17 }, (_, index) => String(index + 1)),
];
const ARTICLE_CONFIG_KEY = 'plugin_content_manager_configuration_content_types::api::article.article';
const SEO_COMPONENT_CONFIG_KEY = 'plugin_content_manager_configuration_components::shared.seo';
const COURSE_GROUP_CONFIG_KEY = 'plugin_content_manager_configuration_content_types::api::course-group.course-group';
const INSTITUTE_CONFIG_KEY = 'plugin_content_manager_configuration_content_types::api::institute.institute';
const TEACHER_CONFIG_KEY = 'plugin_content_manager_configuration_content_types::api::teacher.teacher';
const CORE_STORE_KEYS = new Set([
  PAGE_CONFIG_KEY,
  'plugin_content_manager_configuration_content_types::api::promotion.promotion',
  'plugin_content_manager_configuration_content_types::api::schedule-entry.schedule-entry',
  'plugin_content_manager_configuration_content_types::api::seminar.seminar',
  COURSE_GROUP_CONFIG_KEY,
  INSTITUTE_CONFIG_KEY,
  TEACHER_CONFIG_KEY,
  ARTICLE_CONFIG_KEY,
  SEO_COMPONENT_CONFIG_KEY,
  'plugin_content_manager_configuration_components::organization.detail',
  'plugin_content_manager_configuration_components::organization.program',
  'plugin_content_manager_configuration_components::organization.section',
  'plugin_content_manager_configuration_content_types::api::site-document.site-document',
  'plugin_content_manager_configuration_content_types::api::site-document-version.site-document-version',
  'plugin_upload_metrics',
  'strapi_content_types_schema',
]);
const SEMINAR_CONFIG_KEY = 'plugin_content_manager_configuration_content_types::api::seminar.seminar';
// Та же фраза, что `forms.ts` записывает в конфигурацию редактора при старте.
const SEMINAR_SEO_DESCRIPTION = 'Можно не заполнять: сайт сам соберёт заголовок и описание из названия семинара, программы и института.';
// Точный набор подписей и описаний из applyArticleFieldLabels в forms.ts.
const ARTICLE_FIELD_LABELS = [
  ['title', 'Заголовок', 'Заголовок статьи.'],
  ['slug', 'Адрес страницы', 'Формируется из заголовка при первом сохранении. После сохранения адрес не меняется.'],
  ['body', 'Текст статьи', 'Основной текст статьи на странице.'],
  ['image', 'Изображение', 'Показывается в шапке статьи и карточках каталога.'],
  ['published_date', 'Дата публикации', 'Выберите календарный день по Москве. Новая статья без даты получит день первой публикации; если очистить уже сохранённую дату, останется прежний день.'],
  ['legacy_id', 'Старый идентификатор', ''],
  ['seo', 'SEO', 'Можно не заполнять: сайт возьмёт заголовок из названия статьи, а описание — из её текста после очистки. Если SEO-описание не заполнено и после очистки текста не останется, обновление сайта не состоится; запись в CMS останется опубликованной.'],
  ['categories', 'Категории', ''],
];
const UPLOAD_METRICS_KEY = 'plugin_upload_metrics';
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const KNOWN_RENAMES = new Map([
  ['seminars', ['status', 'seminar_status']],
  ['schedule_entries', ['status', 'entry_status']],
]);
const CONTACT_PHONES = { center_phone: '+7 (812) 646-54-50', manager_phone: '+7 981 038-77-97' };
const STUDENT_DOCUMENT_FORM_URL = 'https://b24-cbqwqo.bitrix24site.ru/crm_form_k5ush/?telemetry_sign=v1%3A6%3Adirect_link.2b373ae14476af8c466795c40598e242f26f55b15de21454f4c9dcb4d5acb8c4';
const LEGACY_BOOK_SELLER_SHAS = new Set([
  '870bda38b4c160446d9b91a606e26b9ab28f0d63fa8b8a1b8edc137e10fd96e1',
  '645ec7800d64cd531f54c4a24945c6f1fbd31512052165b84f17bbf6427a7f21',
]);
const BOOK_PAGE = {
  slug: 'knigi-i-uchebnye-materialy',
  title: 'Книги и учебные материалы',
  body: 'Издательский дом ИКПК выпускает книги и учебные материалы. Продавец книг — ИП Тучанфа В.А.',
  seoTitle: 'Книги и учебные материалы — ИКПК',
  seoDescription: 'Книжные новинки издательского дома ИКПК, акции и ссылки на площадки продавца.',
  documentId: 'cd7f96fcf41b4721214e6c36',
  createdAt: 1795766400000,
  publishedAt: 1795766400001,
};
const BOOK_SEED_COLUMNS = {
  pages: ['id', 'document_id', 'title', 'slug', 'body', 'legacy_id', 'created_at', 'updated_at', 'published_at', 'created_by_id', 'updated_by_id', 'locale', 'center_phone', 'manager_phone', 'student_document_form_url'],
  components_shared_seos: ['id', 'seo_title', 'seo_description', 'noindex'],
  pages_cmps: ['id', 'entity_id', 'cmp_id', 'component_type', 'field', 'order'],
};
const BOOK_PAGE_SUCCESSOR_ADDITIONS = [
  { name: 'seller_name', type: 'varchar(255)' },
  { name: 'seller_inn', type: 'varchar(255)' },
  { name: 'seller_ogrnip', type: 'varchar(255)' },
  { name: 'show_privacy_previous_edition', type: 'boolean' },
  { name: 'organization_anchor_history', type: 'json' },
];
const BOOK_SEED_SEO_ADDITIONS = ['og_title', 'og_description'];
const CURRENT_CONTENT_ADDITIONS = {
  promotions: { name: 'type', type: 'varchar(255)' },
  schedule_entries: { name: 'is_event_collection', type: 'boolean' },
  course_groups: { name: 'editor_label', type: 'varchar(255)' },
  teachers: { name: 'hidden_from_listings', type: 'boolean' },
};
const PERMISSION_FIELD_ADDITIONS = new Map([
  ...['create', 'read', 'update'].map(action => [
    `strapi-super-admin\0plugin::content-manager.explorer.${action}\0api::page.page`, Object.keys(CONTACT_PHONES),
  ]),
  ['strapi-super-admin\0plugin::content-manager.explorer.create\0api::promotion.promotion', ['type']],
  ['strapi-super-admin\0plugin::content-manager.explorer.read\0api::promotion.promotion', ['type']],
  ['strapi-super-admin\0plugin::content-manager.explorer.update\0api::promotion.promotion', ['type']],
  ...['strapi-editor'].flatMap((role) => ['create', 'read', 'update'].map((action) => [
    `${role}\0plugin::content-manager.explorer.${action}\0api::schedule-entry.schedule-entry`, ['image'],
  ])),
  ...['content-admin', 'strapi-super-admin'].flatMap((role) => ['create', 'read', 'update'].map((action) => [
    `${role}\0plugin::content-manager.explorer.${action}\0api::schedule-entry.schedule-entry`, ['image', 'isEventCollection'],
  ])),
  ['strapi-editor\0plugin::content-manager.explorer.read\0api::course-group.course-group', ['editor_label', 'seo.og_title', 'seo.og_description']],
  ['strapi-editor\0plugin::content-manager.explorer.update\0api::course-group.course-group', ['seo.og_title', 'seo.og_description']],
  ...['api::article.article', 'api::seminar.seminar'].flatMap((subject) => ['create', 'read', 'update'].map((action) => [
    `strapi-editor\0plugin::content-manager.explorer.${action}\0${subject}`, ['seo.og_title', 'seo.og_description'],
  ])),
  ...['create', 'read', 'update'].map((action) => [
    `strapi-super-admin\0plugin::content-manager.explorer.${action}\0api::course-group.course-group`, ['editor_label', 'seo.og_title', 'seo.og_description'],
  ]),
  ...['api::article.article', 'api::institute.institute', 'api::seminar.seminar', 'api::video-playlist.video-playlist'].flatMap((subject) => ['create', 'read', 'update'].map((action) => [
    `strapi-super-admin\0plugin::content-manager.explorer.${action}\0${subject}`, ['seo.og_title', 'seo.og_description'],
  ])),
  ...['create', 'read', 'update'].map((action) => [
    `strapi-super-admin\0plugin::content-manager.explorer.${action}\0api::page.page`, [...Object.keys(CONTACT_PHONES), 'seo.og_title', 'seo.og_description'],
  ]),
]);
const STUDENT_FORM_PERMISSION_FIELD_ADDITIONS = new Map(
  ['create', 'read', 'update'].map((action) => [
    `strapi-super-admin\0plugin::content-manager.explorer.${action}\0api::page.page`, ['student_document_form_url'],
  ]),
);
// content-admin получает поле тем же id: bootstrap обновляет строку, а не создаёт её заново.
const IN_PLACE_PERMISSION_FIELD_ADDITIONS = new Map([
  ['content-admin\0plugin::content-manager.explorer.read\0api::course-group.course-group', ['editor_label']],
  ...['create', 'read', 'update'].map((action) => [
    `content-admin\0plugin::content-manager.explorer.${action}\0api::seminar.seminar`, ['seo.og_title', 'seo.og_description'],
  ]),
]);
const ORGANIZATION_TEACHER_FIELDS = ['hidden_from_listings'];
const ORGANIZATION_PAGE_PERMISSION_FIELDS = [
  'organization_seed_sha256', 'privacy_seed_sha256',
  'organization_sections.anchor', 'organization_sections.legacy_anchor', 'organization_sections.title',
  'organization_sections.visible', 'organization_sections.kind', 'organization_sections.body',
  'organization_sections.details.label', 'organization_sections.details.value', 'organization_sections.details.phone_source',
  'organization_sections.programs.name', 'organization_sections.programs.duration', 'organization_sections.programs.format',
  'organization_sections.documents', 'organization_anchor_history', 'privacy_previous_edition',
  'show_privacy_previous_edition', 'seller_name', 'seller_inn', 'seller_ogrnip',
];
const ORGANIZATION_DOCUMENT_GRANTS = new Map([
  ['strapi-super-admin\0plugin::content-manager.explorer.read\0api::site-document.site-document',
    ['name', 'purpose', 'description', 'migration_identity', 'versions', 'active_version']],
  ['strapi-super-admin\0plugin::content-manager.explorer.read\0api::site-document-version.site-document-version',
    ['document', 'version_number', 'sha256', 'storage_key', 'legacy_aliases', 'original_name', 'mime_type', 'file_size']],
]);
const ORGANIZATION_CORE_CONFIGS = new Map([
  ['plugin_content_manager_configuration_components::organization.detail', ['label', 'value', 'phone_source']],
  ['plugin_content_manager_configuration_components::organization.program', ['name', 'duration', 'format']],
  ['plugin_content_manager_configuration_components::organization.section', ['anchor', 'legacy_anchor', 'title', 'visible', 'kind', 'body', 'details', 'programs', 'documents']],
  ['plugin_content_manager_configuration_content_types::api::site-document.site-document', ['name', 'purpose', 'description', 'migration_identity', 'versions', 'active_version']],
  ['plugin_content_manager_configuration_content_types::api::site-document-version.site-document-version', ['document', 'version_number', 'sha256', 'storage_key', 'legacy_aliases', 'original_name', 'mime_type', 'file_size']],
]);
const ORGANIZATION_PAGE_EDITOR_FIELDS = [
  ['organization_seed_sha256', 'organization_seed_sha256', '', 6, true, true],
  ['privacy_seed_sha256', 'privacy_seed_sha256', '', 6, true, true],
  ['organization_sections', 'Разделы страницы', 'Добавляйте разделы и задавайте порядок. Черновик попадёт на сайт после публикации страницы и отдельного обновления сайта.', 12, false, false],
  ['organization_anchor_history', 'organization_anchor_history', '', 12, false, false],
  ['privacy_previous_edition', 'Предыдущая редакция политики', 'Выберите ранее опубликованный документ. Ссылка отображается только при включённом поле ниже.', 6, true, true],
  ['show_privacy_previous_edition', 'Показывать ссылку на прежнюю редакцию', 'Снимите отметку, чтобы убрать ссылку, не меняя основной текст политики.', 4, true, true],
  ['seller_name', 'Продавец: имя или наименование', 'Общие реквизиты продавца для страниц книг и сотрудничества.', 6, true, true],
  ['seller_inn', 'Продавец: ИНН', 'Укажите ИНН без лишнего текста.', 6, true, true],
  ['seller_ogrnip', 'Продавец: ОГРНИП', 'Укажите ОГРНИП без лишнего текста.', 6, true, true],
];
// Тот же набор, что PROGRAM_FIELDS и скрытые поля в forms.ts.
const PROGRAM_EDITOR_FIELDS = [
  ['name', 'Название', 6, true, ''],
  ['slug', 'Адрес', 6, false, 'Создаётся из названия. Уже заданный адрес сам не меняется.'],
  ['description', 'Описание', 12, true, ''],
  ['image', 'Изображение', 6, true, ''],
  ['institute', 'Институт', 6, true, ''],
  ['seminars', 'Семинары', 12, true, ''],
  ['seo', 'SEO', 12, true, ''],
  ['order', 'Порядок', 4, true, ''],
  ['is_article_category', 'Категория статей', 6, true, ''],
];
const PROGRAM_EDITOR_HIDDEN = new Set(['editor_label', 'legacy_id']);
const PROGRAM_HIDDEN_LABELS = { legacy_id: 'Старый идентификатор' };
const RUNNER_SCHEMAS = {
  ikpk_migration_lineage: ['singleton', 'lineage_id', 'source_snapshot_sha256', 'source_schema_sha256', 'created_at'],
  ikpk_migration_operations: ['operation_id', 'lineage_id', 'source_snapshot_sha256', 'source_schema_sha256', 'created_at'],
  ikpk_data_migration_history: ['lineage_id', 'operation_id', 'step_id', 'payload_sha256', 'result_json', 'completed_at'],
};
const ORGANIZATION_SEED_SCHEMA_PATH = 'database/migrations/target-schema/organization-content-seed.json';
const ORGANIZATION_SEED_TABLES = [
  'components_organization_detail_rows', 'components_organization_programs',
  'components_organization_sections', 'components_organization_sections_cmps',
  'components_organization_sections_documents_lnk', 'pages_privacy_previous_edition_lnk',
  'site_document_versions', 'site_document_versions_document_lnk', 'site_documents',
  'site_documents_active_version_lnk',
].sort();

function sha(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function json(value) { return JSON.stringify(value); }
function canonical(value) {
  if (typeof value === 'bigint') return { integer: value.toString() };
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
}
function canonicalJson(value) { return json(canonical(value)); }
function canonicalBookSellerNormalizationResult(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || !Array.isArray(value.bookPages) || !Array.isArray(value.cooperationPages)) return json(value);
  const normalizeIds = (rows) => rows.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
    const id = row.id;
    const normalizedId = typeof id === 'number' && Number.isSafeInteger(id) && id >= 0 ? String(id) : id;
    return { ...row, id: normalizedId };
  });
  return json({ ...value, bookPages: normalizeIds(value.bookPages), cooperationPages: normalizeIds(value.cooperationPages) });
}
function tableNames(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all().map(({ name }) => name);
}
function exactColumnSet(actual, expected) {
  const actualSet = new Set(actual), expectedSet = new Set(expected);
  return actualSet.size === actual.length && expectedSet.size === expected.length
    && actualSet.size === expectedSet.size && expected.every((name) => actualSet.has(name));
}
function quote(identifier) { return `"${identifier.replaceAll('"', '""')}"`; }
function sourceFileFingerprint(path) {
  const parts = [path, `${path}-wal`].map((file) => {
    try { return { file: basename(file), sha256: sha(readFileSync(file)) }; }
    catch (error) { if (error.code === 'ENOENT' && file !== path) return { file: basename(file), absent: true }; throw error; }
  });
  return sha(Buffer.from(json(parts)));
}
function dbOpen(path) {
  const db = new Database(path, { readonly: true, fileMustExist: true, timeout: 5000 });
  db.defaultSafeIntegers(true);
  db.pragma('query_only = ON');
  return db;
}
function integrity(db) {
  const integrityCheck = db.pragma('integrity_check').map((row) => Object.values(row)[0]);
  const foreignKeyViolations = db.pragma('foreign_key_check');
  return { integrityCheck, foreignKeyViolations: foreignKeyViolations.length };
}
export function schema(db) {
  const tables = {};
  for (const table of tableNames(db)) {
    tables[table] = db.prepare(`PRAGMA table_info(${quote(table)})`).all()
      .map(({ name, type, notnull, dflt_value, pk }) => ({ name, type, notnull: Number(notnull), defaultValue: dflt_value, pk: Number(pk) }));
  }
  return tables;
}
function admittedOrganizationSeedSchema(plan) {
  const entries = plan.manifest.integrity.files.filter(file => file.path === ORGANIZATION_SEED_SCHEMA_PATH);
  if (entries.length !== 1 || !HASH.test(entries[0].sha256 ?? '')) throw new Error('organization seed schema successor lacks one integrity binding');
  const path = join(plan.root, ORGANIZATION_SEED_SCHEMA_PATH);
  const info = lstatSync(path), bytes = readFileSync(path);
  if (!info.isFile() || info.isSymbolicLink() || realpathSync(path) !== path || sha(bytes) !== entries[0].sha256) {
    throw new Error('organization seed schema successor differs from the hash-bound migration artifact');
  }
  let contract;
  try { contract = JSON.parse(bytes.toString('utf8')); }
  catch { throw new Error('organization seed schema successor is invalid JSON'); }
  if (contract.version !== 1 || contract.evidence?.sourceCommitSha !== 'b38ac36392b8b059ecbdcb3d6f134bd3a21aadec'
      || contract.evidence?.sourceDdlSha256 !== '5a71f7b75f57447d1fc698d41e678952712a4af8853ae706178b671a695bf003'
      || contract.evidence?.successorCommitSha !== 'c88ac9be67ccc9b9114f09b18924043e6d3b13e8'
      || contract.evidence?.successorDdlSha256 !== '9215cd53ed9d3db09740a138ca65db5a90ec70d6f28d7025cf50726ea8d9c4e2'
      || json(contract.addedTables) !== json(ORGANIZATION_SEED_TABLES)
      || json(Object.keys(contract.tables ?? {}).sort()) !== json(ORGANIZATION_SEED_TABLES)) {
    throw new Error('organization seed schema contract does not match the two reviewed Strapi DDL captures');
  }
  for (const table of ORGANIZATION_SEED_TABLES) {
    const expected = contract.tables[table];
    if (!Array.isArray(expected?.columns) || !Array.isArray(expected.foreignKeys)
        || !Array.isArray(expected.indexes) || !Array.isArray(expected.definitions)
        || expected.definitions.filter(item => item.type === 'table').length !== 1
        || expected.definitions.some(item => item.tbl_name !== table)) {
      throw new Error(`organization seed schema contract is incomplete for ${table}`);
    }
  }
  return contract;
}
function relationalSchema(db, table) {
  const foreignKeys = db.prepare(`PRAGMA foreign_key_list(${quote(table)})`).all().map((row) => ({
    table: row.table, from: row.from, to: row.to, onUpdate: row.on_update, onDelete: row.on_delete, match: row.match,
  })).sort((a, b) => json(a).localeCompare(json(b)));
  const indexes = db.prepare(`PRAGMA index_list(${quote(table)})`).all().map((row) => ({
    unique: Number(row.unique), origin: row.origin, partial: Number(row.partial),
    columns: db.prepare(`PRAGMA index_info(${quote(row.name)})`).all().map(({ name }) => name),
  })).sort((a, b) => json(a).localeCompare(json(b)));
  const definitions = db.prepare(`SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ? AND sql IS NOT NULL ORDER BY type, name`).all(table)
    .map(({ type, name, sql }) => ({ type, name, sql }));
  return { foreignKeys, indexes, definitions };
}
function normalizeRelationalSchema(value, table, transforms) {
  const rename = KNOWN_RENAMES.get(table);
  if (!rename || !transforms.nativeRenameTables.has(table)) return value;
  const renameColumn = (name) => name === rename[0] ? rename[1] : name;
  return {
    foreignKeys: value.foreignKeys.map((fk) => ({ ...fk, from: renameColumn(fk.from), to: renameColumn(fk.to) }))
      .sort((a, b) => json(a).localeCompare(json(b))),
    indexes: value.indexes.map((index) => ({ ...index, columns: index.columns.map(renameColumn) }))
      .sort((a, b) => json(a).localeCompare(json(b))),
    definitions: value.definitions.map((item) => ({ ...item,
      sql: item.sql.replace(new RegExp(`(["'\x60\\[]?)${rename[0]}(["'\x60\\]]?)`, 'g'), (_match, before, after) => `${before}${rename[1]}${after}`),
    })),
  };
}
export function auditOrganizationSeedSchema(sourceDb, candidateDb, candidateSchema, contract, differences) {
  if (!contract) return;
  const sourceTables = new Set(tableNames(sourceDb)), candidateTables = new Set(tableNames(candidateDb));
  for (const table of ORGANIZATION_SEED_TABLES) {
    if (sourceTables.has(table)) differences.push({ table, kind: 'organization-seed-table-preexists-in-source' });
    if (!candidateTables.has(table)) {
      differences.push({ table, kind: 'organization-seed-successor-table-missing' });
      continue;
    }
    const expected = contract.tables[table];
    if (json(candidateSchema[table]) !== json(expected.columns)) {
      differences.push({ table, kind: 'organization-seed-successor-columns-mismatch' });
    }
    const actual = relationalSchema(candidateDb, table);
    const accepted = { foreignKeys: expected.foreignKeys, indexes: expected.indexes,
      definitions: expected.definitions.map(({ type, name, sql }) => ({ type, name, sql })) };
    if (json(actual.foreignKeys) !== json(accepted.foreignKeys)) differences.push({ table, kind: 'organization-seed-successor-foreign-keys-mismatch' });
    if (json(actual.indexes) !== json(accepted.indexes)) differences.push({ table, kind: 'organization-seed-successor-indexes-mismatch' });
    if (json(actual.definitions) !== json(accepted.definitions)) differences.push({ table, kind: 'organization-seed-successor-definitions-mismatch' });
  }
}
function safeEqual(left, right) { return json(valueKey(left)) === json(valueKey(right)); }
export function deriveBookSellerNormalization(sourceDb, receipt, seedBinding, pendingCreate, sellerTuple = null) {
  const all = sourceDb.prepare("SELECT * FROM pages WHERE slug IN (?,?) OR legacy_id IN (?,?) ORDER BY id")
    .all(BOOK_PAGE.slug, 'sotrudnichestvo-s-nami', BOOK_PAGE.slug, 'sotrudnichestvo-s-nami');
  let books = all.filter(row => row.slug === BOOK_PAGE.slug || row.legacy_id === BOOK_PAGE.slug);
  const cooperation = all.filter(row => row.slug === 'sotrudnichestvo-s-nami' || row.legacy_id === 'sotrudnichestvo-s-nami');
  if (!books.length && pendingCreate) {
    const first = Number(sourceDb.prepare('SELECT COALESCE(MAX(id),0) AS id FROM pages').get().id) + 1;
    books = [0,1].map(offset => ({ id:first+offset, slug:BOOK_PAGE.slug, legacy_id:BOOK_PAGE.slug, body:BOOK_PAGE.body,
      published_at:offset ? BOOK_PAGE.publishedAt : null, seller_name:null, seller_inn:null, seller_ogrnip:null }));
  }
  const validPair = (rows, slug, optional=false) => (optional && rows.length===0) || (rows.length===2
    && rows.every(row=>row.slug===slug && row.legacy_id===slug)
    && rows.filter(row=>row.published_at===null).length===1 && rows.filter(row=>row.published_at!==null).length===1);
  if (!validPair(books,BOOK_PAGE.slug) || !validPair(cooperation,'sotrudnichestvo-s-nami',true)) throw new Error('book seller normalization has invalid source page pairs');
  if (sellerTuple !== null && (!sellerTuple || typeof sellerTuple.seller_name !== 'string' || !sellerTuple.seller_name.trim()
      || typeof sellerTuple.seller_inn !== 'string' || !/^\d{10}(?:\d{2})?$/.test(sellerTuple.seller_inn)
      || typeof sellerTuple.seller_ogrnip !== 'string' || !/^\d{15}$/.test(sellerTuple.seller_ogrnip))) throw new Error('sealed book seller tuple is invalid');
  if (sellerTuple) sellerTuple = { ...sellerTuple, seller_name: sellerTuple.seller_name.trim() };
  const markerFor = body => {
    const matches=[...String(body??'').matchAll(/Продавец книг\s*[—–-]\s*(ИП\s+[\p{L}][\p{L}-]*(?:\s*[\p{Lu}]\.){1,2})/gu)];
    if(matches.length!==1)return null; const m=matches[0], after=String(body).slice(m.index+m[0].length,m.index+m[0].length+1);
    return after && !/[\s.<]/u.test(after) ? null : {name:m[1],marker:m[0]};
  };
  const normalizeMarkerText = body => String(body??'').replace(/<br\s*\/?\s*>/gi,' ').replace(/<[^>]*>/g,' ')
    .replace(/&quot;/gi,'"').replace(/&#0*39;/gi,"'").replace(/&nbsp;/gi,' ').replace(/&amp;/gi,'&').replace(/\s+/g,' ').trim();
  const publishedSource = books.find(row=>row.published_at!==null);
  const publishedMarker = markerFor(publishedSource?.body);
  const publishedName = publishedSource?.seller_name?.trim() || publishedMarker?.name || null;
  if (/Продавец книг\s*[-–—]/iu.test(normalizeMarkerText(publishedSource?.body))
      && (!publishedMarker || publishedMarker.name !== publishedName)) {
    throw new Error('published Books seller is ambiguous or conflicts with its existing field');
  }
  const sourceHash=value=>sha(Buffer.from(String(value??''),'utf8'));
  const bookRows=books.map(row=>{
    const marker=markerFor(row.body), existing=row.seller_name?.trim()||'';
    const name=existing||marker?.name||null, matches=!marker||marker.name===name;
    const body=marker&&matches?String(row.body).replace(new RegExp(`[ \\t]*${marker.marker.replace(/[.*+?^${}()|[\\]\\]/g,'\\$&')}\\.?`,'u'),'').replace(/<p\b([^>]*)>\s*<\/p>/gi,''):String(row.body??'');
    let inn=row.seller_inn??null, ogrnip=row.seller_ogrnip??null;
    if(sellerTuple && matches && name===sellerTuple.seller_name && inn===null && ogrnip===null){inn=sellerTuple.seller_inn;ogrnip=sellerTuple.seller_ogrnip;}
    return {id:String(row.id),status:row.published_at===null?'draft':'published',beforeBodySha256:sourceHash(row.body),afterBodySha256:sourceHash(body),
      sellerNameBefore:row.seller_name??null,sellerNameAfter:name,sellerInnBeforeSha256:row.seller_inn==null?null:sourceHash(row.seller_inn),sellerInnAfterSha256:inn===null?null:sourceHash(inn),
      sellerOgrnipBeforeSha256:row.seller_ogrnip==null?null:sourceHash(row.seller_ogrnip),sellerOgrnipAfterSha256:ogrnip===null?null:sourceHash(ogrnip),
      changed:body!==String(row.body??'')||name!==(row.seller_name??null)||inn!==(row.seller_inn??null)||ogrnip!==(row.seller_ogrnip??null),body,sellerInn:inn,sellerOgrnip:ogrnip,markerMatches:matches};
  });
  if (sellerTuple && !bookRows.some(row => row.markerMatches && row.sellerNameAfter === sellerTuple.seller_name)) {
    throw new Error('sealed seller tuple name does not match any Books version');
  }
  const published=bookRows.find(row=>row.status==='published'), configured=Boolean(published?.sellerNameAfter&&published.markerMatches);
  const cooperationRows=cooperation.map(row=>{
    let body=String(row.body??''), removed=false;
    if(configured){let matches=0;const next=body.replace(/<div\b(?=[^>]*class=(['"])[^'"]*\bcooperation_literatureCompanyInfo__[A-Za-z0-9_-]+[^'"]*\1)[^>]*>([\s\S]*?)<\/div>/gi,(block,_q,inner)=>{
      const text=inner.replace(/<br\s*\/?\s*>/gi,' ').replace(/<[^>]*>/g,' ').replace(/&quot;/gi,'"').replace(/&#0*39;/gi,"'").replace(/&nbsp;/gi,' ').replace(/&amp;/gi,'&').replace(/\s+/g,' ').trim();
      const signature=text.match(/^ИП\s+[\p{L}-]+(?:\s*[\p{Lu}]\.){1,2}\s+(Официальный дистрибьютор издательского дома\s+["«]ИКПК["»])\s+ИНН\s+\d{10,12}\s*\|\s*ОГРНИП\s+\d{15}$/u);
      if(!signature)return block;matches++;return `<p>${signature[1]}</p>`;});
      if(matches===1){body=next;removed=true;}}
    return {id:String(row.id),status:row.published_at===null?'draft':'published',beforeBodySha256:sourceHash(row.body),afterBodySha256:sourceHash(body),legacyCompanyInfoRemoved:removed,body};
  });
  const internalFields = new Set(['body', 'sellerInn', 'sellerOgrnip', 'markerMatches']);
  const result = {
    organizationSeed: { operationId: receipt.operationId, manifestSha256: seedBinding.seedSha256, seedSha256: receipt.organizationSeed.effects.seedSha256 },
    bookPages: bookRows.map(row => Object.fromEntries(Object.entries(row).filter(([field]) => !internalFields.has(field)))),
    cooperationPages: cooperationRows.map(row => Object.fromEntries(Object.entries(row).filter(([field]) => field !== 'body'))),
  };
  return {result,books:bookRows,cooperation:cooperationRows};
}
export function auditOrganizationSeedPostimage(sourceDb, candidateDb, seedInput, binding, privateDocumentsDirectory, differences) {
  const seed = seedInput?.seed;
  const add = (table, kind) => differences.push({ table, kind });
  if (!seed || !binding || organizationContentSeedFingerprint(seed) !== binding.writerSeedSha256) {
    add('organization_seed', 'organization-seed-input-fingerprint-mismatch');
    return emptyOrganizationSeedPostimage();
  }
  const privateRoot = privateDocumentsDirectory;
  if (typeof privateRoot !== 'string' || !isAbsolute(privateRoot) || realpathSync(privateRoot) !== privateRoot
      || (lstatSync(privateRoot).mode & 0o077) !== 0) {
    add('site_document_versions', 'organization-seed-private-root-invalid');
    return emptyOrganizationSeedPostimage();
  }
  const documents = candidateDb.prepare('SELECT * FROM site_documents ORDER BY migration_identity').all();
  const expectedIdentities = seed.documents.map(document => [`organization-seed:${document.key}`, document]);
  if (documents.length !== expectedIdentities.length) add('site_documents', 'organization-seed-document-count-mismatch');
  const documentRows = new Map(documents.map(row => [row.migration_identity, row]));
  const documentIds = new Map();
  const versionRows = candidateDb.prepare(`SELECT v.*, l.site_document_id
    FROM site_document_versions v JOIN site_document_versions_document_lnk l ON l.site_document_version_id=v.id
    ORDER BY l.site_document_id, v.version_number, v.id`).all();
  const activeRows = candidateDb.prepare(`SELECT site_document_id,site_document_version_id
    FROM site_documents_active_version_lnk ORDER BY site_document_id`).all();
  const totalVersions = Number(candidateDb.prepare('SELECT COUNT(*) AS count FROM site_document_versions').get().count);
  const totalVersionLinks = Number(candidateDb.prepare('SELECT COUNT(*) AS count FROM site_document_versions_document_lnk').get().count);
  if (versionRows.length !== expectedIdentities.length || totalVersions !== expectedIdentities.length
      || totalVersionLinks !== expectedIdentities.length || activeRows.length !== expectedIdentities.length) {
    add('site_document_versions', 'organization-seed-version-count-mismatch');
  }
  for (const [identity, document] of expectedIdentities) {
    const row = documentRows.get(identity);
    if (!row || row.name !== document.name || row.purpose !== document.purpose || row.migration_identity !== identity) {
      add('site_documents', 'organization-seed-document-metadata-mismatch');
      continue;
    }
    documentIds.set(document.key, String(row.id));
    const versions = versionRows.filter(item => String(item.site_document_id) === String(row.id));
    if (versions.length !== 1) { add('site_document_versions', 'organization-seed-document-version-mismatch'); continue; }
    const version = versions[0];
    let aliases;
    try { aliases = JSON.parse(version.legacy_aliases ?? '[]'); } catch { aliases = null; }
    if (Number(version.version_number) !== 1 || version.sha_256 !== document.sha256
        || version.original_name !== document.originalName || version.mime_type !== 'application/pdf'
        || Number(version.file_size) !== document.bytes.byteLength
        || json(aliases) !== json(document.aliases ?? []) || typeof version.storage_key !== 'string'
        || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(version.storage_key)) {
      add('site_document_versions', 'organization-seed-version-metadata-mismatch');
      continue;
    }
    const active = activeRows.filter(item => String(item.site_document_id) === String(row.id));
    if (active.length !== 1 || String(active[0].site_document_version_id) !== String(version.id)) {
      add('site_documents_active_version_lnk', 'organization-seed-active-version-mismatch');
    }
    const file = join(privateRoot, version.storage_key);
    try {
      const info = lstatSync(file), bytes = readFileSync(file);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || realpathSync(file) !== file
          || (info.mode & 0o077) !== 0 || sha(bytes) !== document.sha256 || bytes.byteLength !== document.bytes.byteLength) {
        add('site_document_versions', 'organization-seed-private-file-mismatch');
      }
    } catch { add('site_document_versions', 'organization-seed-private-file-missing'); }
  }
  if (documents.some(row => !expectedIdentities.some(([identity]) => identity === row.migration_identity))) {
    add('site_documents', 'organization-seed-unexpected-document');
  }

  const postimage = emptyOrganizationSeedPostimage();
  const { pageIds, seoIds, sourcePageIds, sourceSeoIds, pageLinkIds, sourcePageLinkIds } = postimage;
  const expectedPages = [
    { slug: 'svedeniya-ob-obrazovatelnoy-organizatsii', marker: 'organization_seed_sha_256', title: seed.organization.title,
      body: seed.organization.intro, seo: seed.organization, sections: seed.organization.sections },
    { slug: 'politika-konfidencialnosti', marker: 'privacy_seed_sha_256', title: seed.privacy.title,
      body: seed.privacy.body_html, seo: seed.privacy, sections: [] },
  ];
  const seedMarker = organizationContentSeedFingerprint(seed);
  const sourcePages = tableNames(sourceDb).includes('pages') ? sourceDb.prepare('SELECT * FROM pages').all() : [];
  const candidatePages = candidateDb.prepare('SELECT * FROM pages').all();
  const sourceSeoLinks = pageId => {
    if (!tableNames(sourceDb).includes('pages_cmps') || !tableNames(sourceDb).includes('components_shared_seos')) return null;
    return sourceDb.prepare("SELECT id,cmp_id FROM pages_cmps WHERE entity_id=? AND component_type='shared.seo' AND field='seo'").all(pageId);
  };
  const sourceSeo = pageId => {
    const links = sourceSeoLinks(pageId);
    return links?.length === 1 ? sourceDb.prepare('SELECT * FROM components_shared_seos WHERE id=?').get(links[0].cmp_id) ?? null : null;
  };
  const expectedSeo = (page, state, oldPages) => {
    const seeded = { title: page.seo.seo_title ?? '', description: page.seo.seo_description ?? '', noindex: 0, ogTitle: null, ogDescription: null };
    if (state !== 'draft') return seeded;
    const priorDraft = oldPages.find(row => row.published_at === null);
    const priorPublished = oldPages.find(row => row.published_at !== null);
    if (!priorDraft) return seeded;
    const draftSeo = sourceSeo(priorDraft.id);
    const publishedSeo = priorPublished ? sourceSeo(priorPublished.id) : null;
    return draftSeo && !safeEqual(draftSeo, publishedSeo)
      ? { title: draftSeo.seo_title, description: draftSeo.seo_description,
        noindex: Number(draftSeo.noindex ?? 0), ogTitle: draftSeo.og_title ?? null, ogDescription: draftSeo.og_description ?? null }
      : seeded;
  };
  for (const page of expectedPages) {
    const actual = candidatePages.filter(row => row.slug === page.slug || row.legacy_id === page.slug);
    if (actual.length !== 2 || actual.filter(row => row.published_at === null).length !== 1
        || actual.filter(row => row.published_at !== null).length !== 1
        || !actual[0].document_id || actual.some(row => row.document_id !== actual[0].document_id || row.slug !== page.slug)) {
      add('pages', 'organization-seed-page-version-pair-mismatch');
      continue;
    }
    const prior = sourcePages.filter(row => row.slug === page.slug || row.legacy_id === page.slug);
    const priorDraft = prior.find(row => row.published_at === null), priorPublished = prior.find(row => row.published_at !== null);
    const validPriorPair = prior.length === 0 || (prior.length === 2
      && prior.every(row => row.slug === page.slug && row.document_id && row.document_id === prior[0].document_id)
      && prior.filter(row => row.published_at === null).length === 1
      && prior.filter(row => row.published_at !== null).length === 1);
    if (!validPriorPair) add('pages', 'organization-seed-source-page-version-pair-mismatch');
    for (const oldRow of validPriorPair ? prior : []) {
      sourcePageIds.add(String(oldRow.id));
      const links = sourceSeoLinks(oldRow.id) ?? [];
      if (links.length > 1) add('pages_cmps', 'organization-seed-source-seo-link-mismatch');
      for (const link of links) {
        sourcePageLinkIds.add(String(link.id));
        postimage.sourcePageLinkOwners.set(String(link.id), new Set([String(oldRow.id)]));
        const owners = sourceDb.prepare("SELECT entity_id FROM pages_cmps WHERE cmp_id=? AND component_type='shared.seo' AND field='seo' ORDER BY entity_id")
          .all(link.cmp_id).map(owner => String(owner.entity_id));
        postimage.sourceSeoOwners.set(String(link.cmp_id), new Set(owners));
        if (owners.length === 1 && owners[0] === String(oldRow.id)) sourceSeoIds.add(String(link.cmp_id));
      }
    }
    const priorHistorySource = page.slug === expectedPages[0].slug ? priorDraft ?? priorPublished : null;
    const priorHistory = parseJsonArray(priorHistorySource?.organization_anchor_history);
    const expectedAnchorHistory = page.slug === expectedPages[0].slug
      ? [...new Set([...HISTORICAL_ORGANIZATION_ANCHORS, ...priorHistory,
        ...seed.organization.sections.flatMap(section => [section.anchor, section.legacy_anchor].filter(Boolean))])]
      : null;
    for (const state of ['draft', 'published']) {
      const row = actual.find(item => (state === 'draft') === (item.published_at === null));
      if (!row) continue;
      pageIds.add(String(row.id));
      const expectedTitle = state === 'draft' && priorDraft && priorPublished && priorDraft.title !== priorPublished.title
        ? priorDraft.title : page.title;
      const expectedBody = state === 'draft' && priorDraft && priorPublished && priorDraft.body !== priorPublished.body
        ? priorDraft.body : page.body;
      if (row.title !== expectedTitle || row.body !== expectedBody || row[page.marker] !== seedMarker) {
        add('pages', 'organization-seed-page-content-or-marker-mismatch');
      }
      const oldRow = state === 'draft' ? priorDraft : priorPublished;
      if (oldRow) {
        const mutablePageFields = new Set(['id', 'title', 'body', 'updated_at', 'published_at', page.marker,
          ...(page.slug === expectedPages[0].slug ? ['organization_anchor_history'] : []),
          ...(page.slug === expectedPages[1].slug ? ['show_privacy_previous_edition'] : [])]);
        postimage.pageMutableFieldsById.set(String(row.id), mutablePageFields);
        for (const field of Object.keys(row)) {
          if (mutablePageFields.has(field)) continue;
          if (!safeEqual(row[field] ?? null, oldRow[field] ?? null)) add('pages', 'organization-seed-page-preserved-field-mismatch');
        }
        if (!isValidTimestamp(row.updated_at)
            || (isValidTimestamp(oldRow.updated_at) && Number(row.updated_at) < Number(oldRow.updated_at))) {
          add('pages', 'organization-seed-page-updated-timestamp-mismatch');
        }
        if (state === 'published' && (!isValidTimestamp(row.published_at)
            || (isValidTimestamp(oldRow.published_at) && Number(row.published_at) < Number(oldRow.published_at)))) {
          add('pages', 'organization-seed-page-published-timestamp-mismatch');
        }
      } else {
        const expectedNullFields = ['legacy_id', 'created_by_id', 'updated_by_id', 'locale', 'center_phone', 'manager_phone',
          'student_document_form_url', 'seller_name', 'seller_inn', 'seller_ogrnip',
          ...(page.slug === expectedPages[0].slug ? ['privacy_seed_sha_256'] : ['organization_seed_sha_256', 'organization_anchor_history'])];
        if (expectedNullFields.some(field => row[field] != null)) add('pages', 'organization-seed-page-created-field-mismatch');
        if (page.slug === expectedPages[0].slug && row.show_privacy_previous_edition != null
            && Number(row.show_privacy_previous_edition) !== 1) add('pages', 'organization-seed-page-created-field-mismatch');
        if (!isValidTimestamp(row.created_at) || !isValidTimestamp(row.updated_at)) add('pages', 'organization-seed-page-created-timestamp-mismatch');
      }
      if (page.slug === expectedPages[0].slug
          && json(parseJsonArray(row.organization_anchor_history)) !== json(expectedAnchorHistory)) {
        add('pages', 'organization-seed-anchor-history-mismatch');
      }
      if (page.slug === 'politika-konfidencialnosti'
          && Number(row.show_privacy_previous_edition ?? 0) !== Number(Boolean(seed.privacy.previousDocument))) {
        add('pages', 'organization-seed-privacy-previous-edition-flag-mismatch');
      }
      const seoLinks = candidateDb.prepare("SELECT cmp_id FROM pages_cmps WHERE entity_id=? AND component_type='shared.seo' AND field='seo'").all(row.id);
      if (seoLinks.length !== 1) { add('pages_cmps', 'organization-seed-seo-link-mismatch'); continue; }
      seoIds.add(String(seoLinks[0].cmp_id));
      const candidateOwners = candidateDb.prepare("SELECT entity_id FROM pages_cmps WHERE cmp_id=? AND component_type='shared.seo' AND field='seo' ORDER BY entity_id")
        .all(seoLinks[0].cmp_id).map(link => String(link.entity_id));
      postimage.candidateSeoOwners.set(String(seoLinks[0].cmp_id), new Set(candidateOwners));
      if (candidateOwners.length !== 1 || candidateOwners[0] !== String(row.id)) {
        add('pages_cmps', 'organization-seed-candidate-seo-ownership-mismatch');
      }
      const seo = candidateDb.prepare('SELECT * FROM components_shared_seos WHERE id=?').get(seoLinks[0].cmp_id);
      const sourceSeoRow = oldRow ? sourceSeo(oldRow.id) : null;
      const expected = expectedSeo(page, state, prior);
      if (!seo || seo.seo_title !== expected.title || seo.seo_description !== expected.description
          || Number(seo.noindex ?? 0) !== expected.noindex || (seo.og_title ?? null) !== expected.ogTitle
          || (seo.og_description ?? null) !== expected.ogDescription) {
        add('components_shared_seos', 'organization-seed-seo-content-mismatch');
      }
      const oldLinks = oldRow ? sourceSeoLinks(oldRow.id) ?? [] : [];
      if (sourceSeoRow && oldLinks.length === 1) {
        const sourceOwners = sourceDb.prepare("SELECT entity_id FROM pages_cmps WHERE cmp_id=? AND component_type='shared.seo' AND field='seo' ORDER BY entity_id")
          .all(oldLinks[0].cmp_id).map(link => String(link.entity_id));
        postimage.sourceSeoOwners.set(String(oldLinks[0].cmp_id), new Set(sourceOwners));
        if (sourceOwners.length === 1 && sourceOwners[0] === String(oldRow.id)
            && candidateOwners.length === 1 && candidateOwners[0] === String(row.id)
            && String(oldLinks[0].cmp_id) === String(seoLinks[0].cmp_id)) {
          postimage.existingSeoChangeIds.add(String(seoLinks[0].cmp_id));
        }
        const sourceLink = sourceDb.prepare("SELECT * FROM pages_cmps WHERE id=?").get(oldLinks[0].id);
        const candidateLink = candidateDb.prepare("SELECT * FROM pages_cmps WHERE entity_id=? AND component_type='shared.seo' AND field='seo'").get(row.id);
        if (sourceLink && candidateLink && String(sourceLink.id) === String(candidateLink.id)) {
          postimage.pageLinkChangeBindings.set(String(sourceLink.id), {
            sourcePageId: String(oldRow.id), candidatePageId: String(row.id),
            sourceCmpId: String(oldLinks[0].cmp_id), candidateCmpId: String(seoLinks[0].cmp_id),
          });
        }
      }
    }
  }

  const organizationPages = candidatePages.filter(row => row.slug === expectedPages[0].slug || row.legacy_id === expectedPages[0].slug);
  const sectionRows = candidateDb.prepare('SELECT * FROM components_organization_sections ORDER BY id').all();
  const detailRows = candidateDb.prepare('SELECT * FROM components_organization_detail_rows ORDER BY id').all();
  const programRows = candidateDb.prepare('SELECT * FROM components_organization_programs ORDER BY id').all();
  const sectionLinks = candidateDb.prepare("SELECT * FROM pages_cmps WHERE component_type='organization.section' AND field='organization_sections' ORDER BY entity_id, `order`, id").all();
  const nestedLinks = candidateDb.prepare('SELECT * FROM components_organization_sections_cmps ORDER BY entity_id, field, `order`, id').all();
  const sectionDocs = candidateDb.prepare('SELECT * FROM components_organization_sections_documents_lnk ORDER BY section_id, site_document_ord, id').all();
  const expectedSectionCount = seed.organization.sections.length * 2;
  if (organizationPages.length !== 2 || sectionLinks.length !== expectedSectionCount || sectionRows.length !== expectedSectionCount) {
    add('components_organization_sections', 'organization-seed-section-count-mismatch');
  }
  if (new Set(sectionLinks.map(link => String(link.cmp_id))).size !== expectedSectionCount
      || new Set(sectionRows.map(row => String(row.id))).size !== expectedSectionCount) {
    add('components_organization_sections', 'organization-seed-section-reuse-or-orphan-mismatch');
  }
  const expectedDetailCount = seed.organization.sections.reduce((sum, section) => sum + section.details.length, 0) * 2;
  const expectedProgramCount = seed.organization.sections.reduce((sum, section) => sum + section.programs.length, 0) * 2;
  if (detailRows.length !== expectedDetailCount || programRows.length !== expectedProgramCount
      || nestedLinks.length !== expectedDetailCount + expectedProgramCount) {
    add('components_organization_sections_cmps', 'organization-seed-nested-component-count-mismatch');
  }
  const detailLinkIds = nestedLinks.filter(link => link.component_type === 'organization.detail').map(link => String(link.cmp_id));
  const programLinkIds = nestedLinks.filter(link => link.component_type === 'organization.program').map(link => String(link.cmp_id));
  if (new Set(detailLinkIds).size !== expectedDetailCount || new Set(programLinkIds).size !== expectedProgramCount
      || new Set(detailRows.map(row => String(row.id))).size !== expectedDetailCount
      || new Set(programRows.map(row => String(row.id))).size !== expectedProgramCount) {
    add('components_organization_sections_cmps', 'organization-seed-nested-component-reuse-or-orphan-mismatch');
  }
  const expectedDocLinks = seed.organization.sections.reduce((sum, section) => sum + section.documents.length, 0) * 2;
  if (sectionDocs.length !== expectedDocLinks) add('components_organization_sections_documents_lnk', 'organization-seed-section-document-link-count-mismatch');
  for (const page of organizationPages) {
    const links = sectionLinks.filter(link => String(link.entity_id) === String(page.id));
    if (links.length !== seed.organization.sections.length) { add('pages_cmps', 'organization-seed-page-sections-mismatch'); continue; }
    for (const [index, section] of seed.organization.sections.entries()) {
      const componentId = String(links[index].cmp_id);
      if (Number(links[index].order) !== index + 1) add('pages_cmps', 'organization-seed-section-order-mismatch');
      const actual = sectionRows.find(row => String(row.id) === componentId);
      if (!actual || actual.anchor !== section.anchor || actual.legacy_anchor !== (section.legacy_anchor ?? null)
          || actual.title !== section.title || Number(actual.visible) !== 1 || actual.kind !== section.kind
          || actual.body !== (section.body_html ?? '')) add('components_organization_sections', 'organization-seed-section-content-mismatch');
      const nested = nestedLinks.filter(link => String(link.entity_id) === componentId);
      for (const [field, values, rows] of [['details', section.details, detailRows], ['programs', section.programs, programRows]]) {
        const found = nested.filter(link => link.field === field);
        if (found.length !== values.length) { add('components_organization_sections_cmps', 'organization-seed-nested-link-mismatch'); continue; }
        for (const [offset, value] of values.entries()) {
          const item = rows.find(row => String(row.id) === String(found[offset].cmp_id));
          const expectedType = field === 'details' ? 'organization.detail' : 'organization.program';
          if (found[offset].component_type !== expectedType || Number(found[offset].order) !== offset + 1) {
            add('components_organization_sections_cmps', 'organization-seed-nested-link-type-or-order-mismatch');
          }
          if (!item || (field === 'details'
            ? item.label !== value.label || item.value !== value.value || (item.phone_source ?? null) !== (value.phone_source ?? null)
            : item.name !== value.name || (item.duration ?? null) !== (value.duration ?? null) || (item.format ?? null) !== (value.format ?? null))) {
            add(field === 'details' ? 'components_organization_detail_rows' : 'components_organization_programs', 'organization-seed-nested-content-mismatch');
          }
        }
      }
      const expectedDocs = section.documents.map(key => documentIds.get(key));
      const actualDocs = sectionDocs.filter(link => String(link.section_id) === componentId).map(link => String(link.site_document_id));
      if (json(actualDocs) !== json(expectedDocs)) add('components_organization_sections_documents_lnk', 'organization-seed-section-document-identity-mismatch');
    }
  }
  const previous = seed.privacy.previousDocument ? documentIds.get(seed.privacy.previousDocument) : null;
  const privacyLinks = candidateDb.prepare('SELECT * FROM pages_privacy_previous_edition_lnk ORDER BY page_id').all();
  const expectedPrivacyLinks = previous ? 2 : 0;
  if (privacyLinks.length !== expectedPrivacyLinks) add('pages_privacy_previous_edition_lnk', 'organization-seed-privacy-document-link-count-mismatch');
  for (const page of candidatePages.filter(row => row.slug === expectedPages[1].slug || row.legacy_id === expectedPages[1].slug)) {
    const links = privacyLinks.filter(link => String(link.page_id) === String(page.id));
    if ((previous && (links.length !== 1 || String(links[0].site_document_id) !== previous)) || (!previous && links.length)) {
      add('pages_privacy_previous_edition_lnk', 'organization-seed-privacy-document-identity-mismatch');
    }
  }
  const unexpectedDocumentIds = [...documentIds.values()].filter(id => !expectedIdentities.some(([identity]) => documentRows.get(identity)?.id != null && String(documentRows.get(identity).id) === id));
  if (unexpectedDocumentIds.length) add('site_documents', 'organization-seed-document-map-mismatch');
  const pageLinkRows = pageIds.size ? candidateDb.prepare("SELECT id,entity_id,cmp_id,component_type,field,`order` FROM pages_cmps WHERE entity_id IN (" + [...pageIds].map(() => '?').join(',') + ") AND ((component_type='shared.seo' AND field='seo') OR (component_type='organization.section' AND field='organization_sections')) ORDER BY id").all(...[...pageIds].map(Number)) : [];
  for (const row of pageLinkRows) {
    pageLinkIds.add(String(row.id));
    postimage.candidatePageLinkOwners.set(String(row.id), new Set([String(row.entity_id)]));
  }
  return postimage;
}

function emptyOrganizationSeedPostimage() {
  return { pageIds: new Set(), seoIds: new Set(), sourcePageIds: new Set(), sourceSeoIds: new Set(), pageLinkIds: new Set(), sourcePageLinkIds: new Set(),
    pageMutableFieldsById: new Map(), sourceSeoOwners: new Map(), candidateSeoOwners: new Map(), existingSeoChangeIds: new Set(),
    sourcePageLinkOwners: new Map(), candidatePageLinkOwners: new Map(), pageLinkChangeBindings: new Map() };
}
function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed.filter(item => typeof item === 'string') : []; }
  catch { return []; }
}
function isValidTimestamp(value) {
  const number = typeof value === 'bigint' ? Number(value) : value;
  return Number.isSafeInteger(number) && number > 0;
}
function valueKey(value) {
  if (Buffer.isBuffer(value)) return { blobSha256: sha(value), bytes: value.length };
  if (typeof value === 'bigint') return { integer: value.toString() };
  if (Array.isArray(value)) return value.map(valueKey);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, valueKey(value[key])]));
  return value;
}
function objectDigest(row) {
  return sha(Buffer.from(json(Object.fromEntries(Object.keys(row).sort().map((key) => [key, valueKey(row[key])])))));
}
function primaryColumns(columns) { return columns.filter(({ pk }) => pk > 0).sort((a, b) => a.pk - b.pk).map(({ name }) => name); }
function collectRows(db, table, columns) {
  const names = columns.map(({ name }) => name);
  const rows = db.prepare(`SELECT ${names.map(quote).join(', ')} FROM ${quote(table)}`).all();
  return rows.map((raw) => {
    const values = names.map((name) => raw[name]);
    const keyed = Object.fromEntries(names.map((name, index) => [name, valueKey(values[index])]));
    return { keyed, values, digest: objectDigest(keyed) };
  });
}
function countByTable(db, tables) {
  return Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT COUNT(*) AS n FROM ${quote(table)}`).get().n.toString()]));
}
function difference(differences, table, kind, key, before, after) {
  differences.push({ table, kind, keySha256: sha(Buffer.from(json(key))), ...(before ? { sourceSha256: before.digest } : {}), ...(after ? { candidateSha256: after.digest } : {}) });
}
function compareRows(sourceDb, candidateDb, sourceTable, candidateTable, columns, differences) {
  const sourceRows = collectRows(sourceDb, sourceTable, columns);
  const candidateRows = collectRows(candidateDb, candidateTable, columns);
  const keys = primaryColumns(columns);
  if (keys.length) {
    const keyOf = (row) => json(keys.map((key) => row.keyed[key]));
    const before = new Map(sourceRows.map((row) => [keyOf(row), row]));
    const after = new Map(candidateRows.map((row) => [keyOf(row), row]));
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      const a = before.get(key); const b = after.get(key);
      if (!a) difference(differences, candidateTable, 'row-added', keys.map((name) => b.keyed[name]), null, b);
      else if (!b) difference(differences, candidateTable, 'row-removed', keys.map((name) => a.keyed[name]), a, null);
      else if (a.digest !== b.digest) difference(differences, candidateTable, 'row-content', keys.map((name) => a.keyed[name]), a, b);
    }
  } else {
    const before = new Map(); const after = new Map();
    for (const row of sourceRows) before.set(row.digest, (before.get(row.digest) ?? 0) + 1);
    for (const row of candidateRows) after.set(row.digest, (after.get(row.digest) ?? 0) + 1);
    for (const digest of new Set([...before.keys(), ...after.keys()])) {
      const delta = (after.get(digest) ?? 0) - (before.get(digest) ?? 0);
      for (let i = 0; i < Math.abs(delta); i += 1) {
        differences.push({ table: candidateTable, kind: delta > 0 ? 'row-added' : 'row-removed', keySha256: digest, rowSha256: digest });
      }
    }
  }
}
function expectedColumns(sourceColumns, table, knownTransforms) {
  const rename = KNOWN_RENAMES.get(table);
  const columns = sourceColumns.map((column) => {
    if (rename && knownTransforms.nativeRenameTables.has(table) && column.name === rename[0]) return { ...column, name: rename[1] };
    return column;
  });
  if (table === 'pages' && knownTransforms.studentDocumentForm && !columns.some(({ name }) => name === 'student_document_form_url')) {
    columns.push({ name: 'student_document_form_url', type: 'varchar(255)', notnull: 0, defaultValue: null, pk: 0 });
  }
  if (table === 'pages' && knownTransforms.organizationSeed) {
    for (const column of ORGANIZATION_SEED_PAGE_COLUMNS) {
      if (!columns.some(({ name }) => name === column.name)) columns.push({ ...column, notnull: 0, defaultValue: null, pk: 0 });
    }
  }
  return columns;
}
function normalizeAddedTableDefinition(definition, table, column) {
  if (definition.type !== 'table') return definition;
  const quoted = `(?:"${column.name}"|\`${column.name}\`|\\[${column.name}\\]|${column.name})`;
  const columnType = column.type.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const normalized = definition.sql.replace(new RegExp(`,\\s*${quoted}\\s+${columnType}(?:\\s+null)?(?=\\s*,|\\s*\\)$)`, 'i'), '');
  return { ...definition, sql: normalized };
}
function deriveKnownTransforms(sourceDb, plan, receipt, organizationSeedInput) {
  const transforms = { nativeRename: false, nativeRenameTables: new Set(), classification: null, documentsState: null, studentDocumentForm: null, organizationSeed: null, bookSellerNormalization: null, nativeSteps: [] };
  for (const step of plan.steps) {
    if (step.kind === 'strapi-native' && step.id === '2026.09.21T00.00.00.rename-status-columns'
      && step.path === '2026.09.21T00.00.00.rename-status-columns.js'
      && step.sha256 === '5f7ea6cb13aee8385d68901c42b73113cb3513bd45e802f79bc8def11c0ed215') {
      transforms.nativeRename = true;
      for (const [table, [from]] of KNOWN_RENAMES) {
        const columns = new Set(sourceDb.prepare(`PRAGMA table_info(${quote(table)})`).all().map(({ name }) => name));
        if (columns.has(from)) transforms.nativeRenameTables.add(table);
      }
      const alreadyApplied = tableNames(sourceDb).includes('strapi_migrations')
        && sourceDb.prepare('SELECT name FROM strapi_migrations').all().some(({ name }) => basename(name) === basename(step.path));
      if (!alreadyApplied) transforms.nativeSteps.push(basename(step.path));
    } else if (step.kind === 'data' && step.handler === 'classification'
      && step.id === 'institute-method-author-classification-v1'
      && step.path === 'data-steps/classification.mjs'
      && step.sha256 === '5a824938c8075287c33925f00b4c22f168459031ed6336a4c75812790bcc2059') {
      const { planClassification } = require('../scripts/institute-method-author-classification.mjs');
      const derived = planClassification(sourceDb);
      if (derived.logicalPeople !== 12 || derived.physicalRows < 12) throw new Error('classification plan did not identify the exact supported 12-person set');
      transforms.classification = derived;
    } else if (step.kind === 'data' && step.handler === 'normalize-documents-state'
      && step.id === 'normalize-null-documents-state-v1'
      && step.path === 'data-steps/normalize-documents-state.mjs'
      && step.sha256 === '4be74fe36c1117035344f35fb76d5426062e4a78ada0f3002740d70e214403d0') {
      const tables = new Set(tableNames(sourceDb));
      if (!tables.has('seminars') || !tables.has('seminars_cmps')) throw new Error('documents-state audit source schema is incomplete');
      const seminarColumns = sourceDb.prepare('PRAGMA table_info("seminars")').all().map(({ name }) => name);
      for (const column of ['id', 'document_id', 'published_at']) if (!seminarColumns.includes(column)) throw new Error(`documents-state audit source is missing seminars.${column}`);
      const stateExists = seminarColumns.includes('documents_state');
      const nullRows = sourceDb.prepare(`SELECT id AS rowId, document_id AS documentId, published_at AS publishedAt FROM seminars ${stateExists ? 'WHERE documents_state IS NULL' : ''} ORDER BY id`).all();
      const badIdentity = nullRows.some(({ documentId }) => typeof documentId !== 'string' || documentId.trim() === '');
      const ids = [...new Set(nullRows.map(({ documentId }) => documentId).filter((id) => typeof id === 'string' && id.trim() !== ''))];
      let contradictions = [];
      if (ids.length) {
        const placeholders = ids.map(() => '?').join(', ');
        contradictions = sourceDb.prepare(`SELECT DISTINCT s.id AS rowId FROM seminars s JOIN seminars_cmps c ON c.entity_id=s.id WHERE s.document_id IN (${placeholders}) AND c.field='documents'`).all(...ids);
      }
      const blocked = badIdentity || contradictions.length > 0;
      const candidateRows = blocked ? [] : nullRows.map(({ rowId, documentId, publishedAt }) => ({ rowId, documentId, published: publishedAt !== null }));
      const derived = { blocked, candidateRows, logicalDocuments: blocked ? 0 : ids.length };
      if (derived.blocked) throw new Error('documents-state normalization source has contradictory component or identity evidence');
      transforms.documentsState = derived;
    } else if (step.kind === 'data' && step.id === 'site-contact-phones-v1' && step.handler === 'site-phones'
      && step.path === 'data-steps/site-phones.mjs' && step.sha256 === '73f7dbe7c06c41ff8e8016ed0fb404d53371b81c4a55c9597b6cd239a9b1d6f5') {
      const rows = sourceDb.prepare('SELECT * FROM pages').all();
      const contacts = rows.filter(row => row.slug === 'kontakty' || row.legacy_id === 'kontakty');
      const ids = new Set(contacts.map(row => row.document_id));
      if (ids.size !== 1 || contacts.length !== 2 || contacts.filter(row => row.published_at !== null).length !== 1
        || rows.filter(row => ids.has(row.document_id)).some(row => !row.document_id || row.slug !== 'kontakty' || row.legacy_id !== 'kontakty')) {
        throw new Error('invalid source contacts identity for phone migration');
      }
      // An inherited, completed backfill must never repair or overwrite a later draft.
      const recorded = tableNames(sourceDb).includes('ikpk_data_migration_history') &&
        sourceDb.prepare('SELECT 1 FROM ikpk_data_migration_history WHERE step_id = ? AND payload_sha256 = ?').get(step.id, step.sha256);
      transforms.sitePhones = { pending: !recorded, updatedRows: contacts.filter(row => Object.keys(CONTACT_PHONES).some(key => row[key] == null)).length };
    } else if (step.kind === 'data' && step.id === 'student-document-form-v1' && step.handler === 'student-document-form'
      && step.path === 'data-steps/student-document-form.mjs'
      && step.sha256 === 'ca79bd56bd2e9b15a82d096f80bbb7d5842f148509be1f7828bea71119cd6182') {
      const rows = sourceDb.prepare('SELECT * FROM pages').all();
      const pages = rows.filter(row => row.slug === 'oplata' || row.legacy_id === 'oplata');
      const ids = new Set(pages.map(row => row.document_id));
      if (ids.size !== 1 || pages.length !== 2 || pages.filter(row => row.published_at !== null).length !== 1
          || rows.filter(row => ids.has(row.document_id)).some(row => !row.document_id || row.slug !== 'oplata' || row.legacy_id !== 'oplata')) {
        throw new Error('invalid source /oplata identity for student document form migration');
      }
      const recorded = tableNames(sourceDb).includes('ikpk_data_migration_history') &&
        sourceDb.prepare('SELECT 1 FROM ikpk_data_migration_history WHERE step_id = ? AND payload_sha256 = ?').get(step.id, step.sha256);
      transforms.studentDocumentForm = { pending: !recorded, updatedRows: pages.filter(row => row.student_document_form_url == null).length };
    } else if (isOccurrenceTimeStep(step)) {
      const recorded = tableNames(sourceDb).includes('ikpk_data_migration_history') &&
        sourceDb.prepare('SELECT 1 FROM ikpk_data_migration_history WHERE step_id=? AND payload_sha256=?').get(step.id, step.sha256);
      transforms.occurrence = inspectOccurrenceSource(sourceDb, recorded);
    } else if (step.kind === 'data' && step.id === 'organization-content-seed-v1'
      && step.handler === 'organization-content-seed' && step.path === 'data-steps/organization-content-seed.json') {
      const binding = receipt?.organizationSeed?.binding;
      if (!binding || binding.operationId !== receipt.operationId || !HASH.test(binding.seedSha256 ?? '')
          || !Array.isArray(binding.documents) || !binding.documents.length
          || binding.documents.some((item) => !item || item.file !== `pdfs/${item.sha256}.pdf` || !HASH.test(item.sha256 ?? ''))
          || !binding.evidence || Object.values(binding.evidence).some(value => !HASH.test(value ?? ''))) {
        throw new Error('organization seed audit receipt is missing exact operation, evidence, or document digest binding');
      }
      const admittedSeedSchema = admittedOrganizationSeedSchema(plan);
      const seedInput = organizationSeedInput;
      if (!seedInput || seedInput.operationId !== receipt.operationId || seedInput.seedSha256 !== binding.seedSha256
          || json(seedInput.evidence) !== json(binding.evidence) || json(seedInput.documentDigests) !== json(binding.documents)
          || organizationContentSeedFingerprint(seedInput.seed) !== receipt.organizationSeed?.effects?.seedSha256) {
        throw new Error('organization seed input differs from its manifest-bound parsed effects');
      }
      transforms.organizationSeed = { ...binding, writerSeedSha256: receipt.organizationSeed.effects.seedSha256,
        seed: seedInput.seed, schemaContract: admittedSeedSchema };
      const teacherColumns = new Set(sourceDb.prepare('PRAGMA table_info("teachers")').all().map(({ name }) => name));
      const teacherRows = Number(sourceDb.prepare('SELECT COUNT(*) AS count FROM teachers').get().count);
      const expectedInitializedTeachers = teacherColumns.has('hidden_from_listings')
        ? Number(sourceDb.prepare('SELECT COUNT(*) AS count FROM teachers WHERE hidden_from_listings IS NULL').get().count)
        : teacherRows;
      if (receipt.organizationSeed.effects.initializedTeachers !== expectedInitializedTeachers) {
        throw new Error('organization seed teacher visibility receipt differs from the source null-row count');
      }
      transforms.organizationSeed.initializedTeachers = expectedInitializedTeachers;
    } else if (step.kind === 'data' && step.id === 'book-seller-normalize-v1'
      && step.handler === 'book-seller-normalize' && step.path === 'data-steps/book-seller-normalize.mjs'
      && step.sha256 === '2afda93b12f84c4b946dbbf8849f40cfb925297a7b169901bf82d37795d9f3e8') {
      if (!transforms.organizationSeed) throw new Error('book seller normalization must follow the admitted organization seed step');
      const { result, books, cooperation } = deriveBookSellerNormalization(sourceDb, receipt,
        receipt.organizationSeed.binding, transforms.bookSeller?.pending ?? false, transforms.organizationSeed.seed.sellerTuple ?? null);
      transforms.bookSellerNormalization = { result, books, cooperation };
    } else if (step.kind === 'data' && step.id === 'book-seller-page-v1' && step.handler === 'book-seller'
      && step.path === 'data-steps/book-seller.mjs') {
      const names = new Set(tableNames(sourceDb));
      for (const table of ['pages', 'components_shared_seos', 'pages_cmps']) if (!names.has(table)) throw new Error(`missing Strapi table for book Page: ${table}`);
      const rows = sourceDb.prepare(`SELECT id, document_id, title, slug, body, legacy_id, published_at FROM pages
        WHERE slug=? OR legacy_id=? OR document_id IN (SELECT document_id FROM pages WHERE slug=? OR legacy_id=?) ORDER BY id`)
        .all(BOOK_PAGE.slug, BOOK_PAGE.slug, BOOK_PAGE.slug, BOOK_PAGE.slug);
      const rawHistory = names.has('ikpk_data_migration_history')
        ? sourceDb.prepare('SELECT lineage_id,operation_id,payload_sha256,result_json,completed_at FROM ikpk_data_migration_history WHERE step_id=?').get(step.id)
        : null;
      let recorded = false;
      if (rawHistory) {
        if (!names.has('ikpk_migration_lineage') || !names.has('ikpk_migration_operations')) {
          throw new Error('book Page history is missing its migration lineage binding');
        }
        const lineage = sourceDb.prepare('SELECT lineage_id,source_snapshot_sha256,source_schema_sha256 FROM ikpk_migration_lineage WHERE singleton=1').get();
        const operation = sourceDb.prepare('SELECT lineage_id,source_snapshot_sha256,source_schema_sha256 FROM ikpk_migration_operations WHERE operation_id=?').get(rawHistory.operation_id);
        let legacyResult;
        try { legacyResult = JSON.parse(rawHistory.result_json); } catch { legacyResult = null; }
        const legacyHashAccepted = step.id === 'book-seller-page-v1' && step.phase === 'after-sync' && step.kind === 'data'
          && step.handler === 'book-seller' && step.path === 'data-steps/book-seller.mjs'
          && LEGACY_BOOK_SELLER_SHAS.has(rawHistory.payload_sha256) && rawHistory.operation_id !== receipt?.operationId
          && (json(legacyResult) === json({ createdPages: 0, createdSeoComponents: 0, createdPageLinks: 0 })
            || json(legacyResult) === json({ createdPages: 2, createdSeoComponents: 2, createdPageLinks: 2 }))
          && Number.isFinite(Date.parse(rawHistory.completed_at ?? ''));
        recorded = Boolean(lineage && operation && rawHistory.lineage_id === lineage.lineage_id
          && (rawHistory.payload_sha256 === step.sha256 || legacyHashAccepted) && operation.lineage_id === lineage.lineage_id
          && HASH.test(lineage.lineage_id ?? '')
          && HASH.test(lineage.source_snapshot_sha256 ?? '') && HASH.test(lineage.source_schema_sha256 ?? '')
          && HASH.test(operation.source_snapshot_sha256 ?? '') && HASH.test(operation.source_schema_sha256 ?? ''));
        if (!recorded) throw new Error('book Page migration history is not bound to the verified source lineage');
      }
      if (recorded && rows.length === 0) throw new Error('book Page ledger exists but its published/draft rows are absent');
      if (rows.length) {
        const draft = rows.find(row => row.published_at === null), published = rows.find(row => row.published_at !== null);
        if (rows.length !== 2 || !draft || !published || !draft.document_id || draft.document_id !== published.document_id
          || rows.some(row => row.slug !== BOOK_PAGE.slug || row.legacy_id !== BOOK_PAGE.slug)
      || (!recorded && (rows.some(row => row.title !== BOOK_PAGE.title) || published.body !== BOOK_PAGE.body))) {
          throw new Error('existing book Page is ambiguous or does not match the current-site seed');
        }
        for (const row of rows) {
          const links = sourceDb.prepare(`SELECT c.seo_title,c.seo_description,c.noindex,p.component_type,p.field
            FROM pages_cmps p JOIN components_shared_seos c ON c.id=p.cmp_id
            WHERE p.entity_id=? AND p.component_type='shared.seo' AND p.field='seo'`).all(row.id);
          if (links.length !== 1 || (!recorded && (links[0].seo_title !== BOOK_PAGE.seoTitle || links[0].seo_description !== BOOK_PAGE.seoDescription || links[0].noindex !== 0))) {
            throw new Error('existing book Page SEO component or link does not match the confirmed seed');
          }
        }
      }
      transforms.bookSeller = { pending: !recorded && rows.length === 0 };
    } else if (receipt?.inheritedCohort && ['content-admin-permissions', 'reviewed-schedule', 'reviewed-documents', 'reviewed-content'].includes(step.handler)) {
      const row = sourceDb.prepare('SELECT operation_id,step_id,payload_sha256,result_json,completed_at FROM ikpk_data_migration_history WHERE lineage_id=? AND step_id=?').get(receipt.seminarLineageId, step.id);
      const sealed = receipt.seminarStepHistory?.find(item => item.step_id === step.id);
      if (!row || !sealed || row.operation_id === receipt.operationId || row.payload_sha256 !== step.sha256 || json(row) !== json(sealed)) throw new Error(`inherited seminar step differs from sealed source history: ${step.id}`);
      // No transform is allowed: generic table/row comparisons below still
      // require the entire user data and inherited ledger to be preserved.
    } else {
      throw new Error(`unsupported or changed migration step in audit plan: ${step.id}`);
    }
  }
  return transforms;
}
function expectedTableRows(sourceDb, sourceTable, columns, transforms, candidateColumns = columns) {
  const rows = collectRows(sourceDb, sourceTable, columns).map(({ keyed }) => ({ ...keyed }));
  if (sourceTable === 'pages' && transforms.bookSeller) {
    for (const addition of BOOK_PAGE_SUCCESSOR_ADDITIONS) {
      if (!columns.some(({ name }) => name === addition.name) && candidateColumns.some(({ name }) => name === addition.name)) {
        for (const row of rows) row[addition.name] = addition.rowValue ?? null;
      }
    }
  }
  if (sourceTable === 'components_shared_seos') {
    for (const name of BOOK_SEED_SEO_ADDITIONS) {
      if (!columns.some(({ name: existing }) => existing === name) && candidateColumns.some(({ name: candidate }) => candidate === name)) {
        for (const row of rows) row[name] = null;
      }
    }
  }
  if (sourceTable === 'pages' && transforms.sitePhones) {
    for (const row of rows) {
      for (const [key, seed] of Object.entries(CONTACT_PHONES)) {
        row[key] ??= row.slug === 'kontakty' && transforms.sitePhones.pending ? seed : null;
      }
    }
  }
  if (sourceTable === 'pages' && transforms.studentDocumentForm) {
    for (const row of rows) {
      row.student_document_form_url ??= row.slug === 'oplata' && transforms.studentDocumentForm.pending ? STUDENT_DOCUMENT_FORM_URL : null;
    }
  }
  if (sourceTable === 'pages' && transforms.organizationSeed) {
    for (const row of rows) {
      row.organization_seed_sha_256 ??= null;
      row.privacy_seed_sha_256 ??= null;
      if (row.slug === 'svedeniya-ob-obrazovatelnoy-organizatsii') row.organization_seed_sha_256 = transforms.organizationSeed.writerSeedSha256;
      if (row.slug === 'politika-konfidencialnosti') row.privacy_seed_sha_256 = transforms.organizationSeed.writerSeedSha256;
    }
  }
  if (sourceTable === 'teachers' && transforms.organizationSeed && candidateColumns.some(({ name }) => name === 'hidden_from_listings')) {
    for (const row of rows) {
      row.hidden_from_listings ??= null;
      if (row.hidden_from_listings === null) row.hidden_from_listings = { integer: '0' };
    }
  }
  if (transforms.bookSeller?.pending && ['pages', 'components_shared_seos', 'pages_cmps'].includes(sourceTable)) {
    const next = (table) => Number(sourceDb.prepare(`SELECT COALESCE(MAX(id),0) AS id FROM ${quote(table)}`).get().id) + 1;
    const int = (value) => ({ integer: String(value) });
    const row = (data, targetColumns = columns) => Object.fromEntries(targetColumns.map(({ name }) => [name, data[name] ?? null]));
    if (sourceTable === 'pages') {
      const id = next('pages');
      for (const [offset, published] of [[0, false], [1, true]]) rows.push(row({
        id: int(id + offset), document_id: BOOK_PAGE.documentId, title: BOOK_PAGE.title, slug: BOOK_PAGE.slug,
        body: BOOK_PAGE.body, legacy_id: BOOK_PAGE.slug, created_at: int(BOOK_PAGE.createdAt),
        updated_at: int(published ? BOOK_PAGE.publishedAt : BOOK_PAGE.createdAt),
        published_at: published ? int(BOOK_PAGE.publishedAt) : null,
      }, candidateColumns));
    } else if (sourceTable === 'components_shared_seos') {
      const id = next('components_shared_seos');
      for (const offset of [0, 1]) rows.push(row({ id: int(id + offset), seo_title: BOOK_PAGE.seoTitle,
        seo_description: BOOK_PAGE.seoDescription, noindex: int(0) }, candidateColumns));
    } else {
      const id = next('pages_cmps'), pageId = Number(sourceDb.prepare('SELECT COALESCE(MAX(id),0) AS id FROM pages').get().id) + 1;
      const seoId = Number(sourceDb.prepare('SELECT COALESCE(MAX(id),0) AS id FROM components_shared_seos').get().id) + 1;
      for (const offset of [0, 1]) rows.push(row({ id: int(id + offset), entity_id: int(pageId + offset),
        cmp_id: int(seoId + offset), component_type: 'shared.seo', field: 'seo' }));
    }
  }
  if (sourceTable === 'pages' && transforms.bookSellerNormalization) {
    const normalized = new Map([...transforms.bookSellerNormalization.books, ...transforms.bookSellerNormalization.cooperation]
      .map(row => [String(row.id), row]));
    for (const row of rows) {
      const update = normalized.get(String(row.id?.integer ?? row.id));
      if (!update) continue;
      row.body = update.body;
      if (transforms.bookSellerNormalization.books.some(item => String(item.id) === String(row.id?.integer ?? row.id))) {
        row.seller_name = update.sellerNameAfter;
        row.seller_inn = update.sellerInn;
        row.seller_ogrnip = update.sellerOgrnip;
      }
    }
  }
  if (sourceTable === 'teachers' && transforms.classification) {
    const ids = new Set(transforms.classification.changes.flatMap(({ rows: changed }) => changed.map(({ rowId }) => String(rowId))));
    for (const row of rows) if (ids.has(String(row.id?.integer ?? row.id))) row.trait = 'method-author';
  }
  if (sourceTable === 'seminars' && transforms.documentsState) {
    if (!columns.some(({ name }) => name === 'documents_state')) {
      for (const row of rows) row.documents_state = null;
    }
    const ids = new Set(transforms.documentsState.candidateRows.map(({ rowId }) => String(rowId)));
    for (const row of rows) if (ids.has(String(row.id?.integer ?? row.id))) row.documents_state = 'unconfirmed';
  }
  const rename = KNOWN_RENAMES.get(sourceTable);
  if (rename && transforms.nativeRenameTables.has(sourceTable)) {
    for (const row of rows) { row[rename[1]] = row[rename[0]]; delete row[rename[0]]; }
  }
  return rows;
}
function compareExpectedRows(sourceDb, candidateDb, table, sourceColumns, candidateColumns, transforms, differences) {
  const expected = expectedTableRows(sourceDb, table, sourceColumns, transforms, candidateColumns);
  const candidate = collectRows(candidateDb, table, candidateColumns);
  const keys = primaryColumns(sourceColumns).map((name) => {
    const rename = KNOWN_RENAMES.get(table);
    return rename && transforms.nativeRename && name === rename[0] ? rename[1] : name;
  });
  const digest = objectDigest;
  if (keys.length) {
    const mapByKey = (rows, pick) => new Map(rows.map((row) => {
      const value = pick(row);
      return [json(keys.map((key) => value[key])), { value, digest: digest(value) }];
    }));
    const before = mapByKey(expected, (row) => row); const after = mapByKey(candidate, (row) => row.keyed);
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      const a = before.get(key); const b = after.get(key);
      if (!a) {
        if (!organizationSeedRowChangeAllowed(table, JSON.parse(key), null, b.value, Object.keys(b.value), transforms.organizationSeed)) {
          difference(differences, table, 'row-added', JSON.parse(key), null, b);
        }
      } else if (!b) {
        if (!organizationSeedRowChangeAllowed(table, JSON.parse(key), a.value, null, Object.keys(a.value), transforms.organizationSeed)) {
          difference(differences, table, 'row-removed', JSON.parse(key), a, null);
        }
      }
      else if (a.digest !== b.digest) {
        const changedFields = Object.keys(a.value).filter((field) => json(a.value[field]) !== json(b.value[field]));
        if (organizationSeedRowChangeAllowed(table, JSON.parse(key), a.value, b.value, changedFields, transforms.organizationSeed)) continue;
        differences.push({ table, kind: 'row-content', keySha256: sha(Buffer.from(key)), changedFields, sourceSha256: a.digest, candidateSha256: b.digest });
      }
    }
  } else {
    const normalize = (rows) => { const map = new Map(); for (const row of rows) { const d = digest(row); map.set(d, (map.get(d) ?? 0) + 1); } return map; };
    const before = normalize(expected); const after = normalize(candidate.map(({ keyed }) => keyed));
    for (const d of new Set([...before.keys(), ...after.keys()])) {
      const delta = (after.get(d) ?? 0) - (before.get(d) ?? 0);
      for (let index = 0; index < Math.abs(delta); index += 1) differences.push({ table, kind: delta > 0 ? 'row-added' : 'row-removed', keySha256: d, rowSha256: d });
    }
  }
}
export function organizationSeedRowChangeAllowed(table, key, before, after, changedFields, transform) {
  const postimage = transform?.postimage;
  if (!postimage) return false;
  const rowId = value => String(value?.integer ?? value ?? '');
  const id = rowId(key?.[0]);
  if (table === 'pages') {
    if (!before && postimage.pageIds.has(id)) return true;
    if (!after && postimage.sourcePageIds.has(id)) return true;
    if (postimage.pageIds.has(id) && before && after) {
      const mutable = postimage.pageMutableFieldsById.get(id);
      return mutable instanceof Set && changedFields.every(field => mutable.has(field));
    }
  }
  if (table === 'components_shared_seos') {
    if (!before && postimage.seoIds.has(id)) return true;
    if (!after && postimage.sourceSeoIds.has(id)) return true;
    if (postimage.existingSeoChangeIds?.has(id)
        && postimage.sourceSeoOwners.get(id)?.size === 1 && postimage.candidateSeoOwners.get(id)?.size === 1) {
      return changedFields.every(field => ['seo_title', 'seo_description', 'noindex', 'og_title', 'og_description'].includes(field));
    }
  }
  if (table === 'pages_cmps') {
    if (!before && postimage.pageLinkIds.has(id)) {
      const owners = postimage.candidatePageLinkOwners.get(id);
      return owners?.size === 1 && [...owners].every(owner => postimage.pageIds.has(owner));
    }
    if (!after && postimage.sourcePageLinkIds.has(id)) {
      const owners = postimage.sourcePageLinkOwners.get(id);
      return owners?.size === 1 && [...owners].every(owner => postimage.sourcePageIds.has(owner));
    }
    const binding = postimage.pageLinkChangeBindings?.get(id);
    if (binding && before && after) {
      return rowId(before.entity_id) === binding.sourcePageId && rowId(after.entity_id) === binding.candidatePageId
        && rowId(before.cmp_id) === binding.sourceCmpId && rowId(after.cmp_id) === binding.candidateCmpId
        && before.component_type === 'shared.seo' && after.component_type === 'shared.seo'
        && before.field === 'seo' && after.field === 'seo'
        && changedFields.every(field => ['entity_id', 'cmp_id'].includes(field));
    }
  }
  return false;
}
function compareInheritedRows(table, sourceRows, candidateRows, keyOf, allowedNew, differences) {
  const candidateByKey = new Map(candidateRows.map((row) => [keyOf(row), row]));
  const sourceKeys = new Set();
  for (const row of sourceRows) {
    const key = keyOf(row); sourceKeys.add(key);
    const copied = candidateByKey.get(key);
    if (!copied || json(valueKey(row)) !== json(valueKey(copied))) {
      differences.push({ table, kind: 'inherited-history-changed', keySha256: sha(Buffer.from(key)) });
    }
  }
  for (const row of candidateRows) {
    const key = keyOf(row);
    if (!sourceKeys.has(key) && !allowedNew(row)) differences.push({ table, kind: 'unexpected-history-added', keySha256: sha(Buffer.from(key)) });
  }
}
function permissionGraph(db, differences, label) {
  const names = new Set(tableNames(db));
  const needed = ['admin_roles', 'admin_permissions', 'admin_permissions_role_lnk'];
  if (needed.some((table) => !names.has(table))) {
    if (needed.some((table) => names.has(table))) differences.push({ table: 'admin_permissions', kind: `${label}-permission-schema-incomplete` });
    return null;
  }
  const roles = new Map(db.prepare('SELECT id, code FROM admin_roles').all().map(({ id, code }) => [String(id), code]));
  const permissions = db.prepare('SELECT * FROM admin_permissions ORDER BY id').all();
  const links = db.prepare('SELECT * FROM admin_permissions_role_lnk ORDER BY permission_id, role_id').all();
  const linksByPermission = new Map();
  for (const link of links) {
    const permissionId = String(link.permission_id);
    const list = linksByPermission.get(permissionId) ?? [];
    list.push({
      id: String(link.id), roleId: String(link.role_id), permissionOrd: link.permission_ord,
      metadata: Object.fromEntries(Object.entries(link).filter(([key]) => !['id', 'permission_id', 'role_id', 'permission_ord'].includes(key))),
    });
    linksByPermission.set(permissionId, list);
  }
  const descriptors = new Map();
  const failGraph = (key, kind = 'permission-graph-mismatch') => differences.push({
    table: 'admin_permissions', kind, keySha256: sha(Buffer.from(key)),
  });
  for (const permission of permissions) {
    const permissionId = String(permission.id);
    const roleIds = linksByPermission.get(permissionId) ?? [];
    if (roleIds.length !== 1 || !roles.has(roleIds[0].roleId)) { failGraph(`dangling:${permissionId}`); continue; }
    let properties; let conditions;
    try { properties = permission.properties ? JSON.parse(permission.properties) : {}; conditions = permission.conditions ? JSON.parse(permission.conditions) : []; }
    catch { failGraph(`invalid-json:${permissionId}`); continue; }
    if (!properties || typeof properties !== 'object' || Array.isArray(properties) || !Array.isArray(conditions)) { failGraph(`invalid-shape:${permissionId}`); continue; }
    const fields = properties.fields;
    if (fields !== undefined && (!Array.isArray(fields) || fields.some((field) => typeof field !== 'string') || new Set(fields).size !== fields.length)) {
      failGraph(`invalid-fields:${permissionId}`); continue;
    }
    const role = roles.get(roleIds[0].roleId);
    const baseProperties = { ...properties }; delete baseProperties.fields;
    const permissionMetadata = Object.fromEntries(Object.entries(permission).filter(([column]) => !['id', 'document_id', ...PERMISSION_TIMESTAMP_COLUMNS, 'action', 'subject', 'properties', 'conditions'].includes(column)));
    const key = json([role, permission.action, permission.subject ?? null, conditions, baseProperties, valueKey(permissionMetadata), valueKey(roleIds[0].metadata)]);
    if (descriptors.has(key)) { failGraph(`duplicate:${key}`); continue; }
    descriptors.set(key, {
      role, action: permission.action, subject: permission.subject ?? null, conditions, properties: baseProperties,
      fields: fields ? [...fields].sort() : null, id: permissionId, documentId: permission.document_id,
      metadata: permissionMetadata, linkMetadata: roleIds[0].metadata,
      linkId: roleIds[0].id, permissionOrd: roleIds[0].permissionOrd,
      timestamps: Object.fromEntries(PERMISSION_TIMESTAMP_COLUMNS.filter((column) => Object.hasOwn(permission, column)).map((column) => [column, permission[column]])),
    });
  }
  for (const permissionId of linksByPermission.keys()) {
    if (!permissions.some(({ id }) => String(id) === permissionId)) failGraph(`orphan-link:${permissionId}`);
  }
  for (const permission of permissions) {
    if (!linksByPermission.has(String(permission.id))) failGraph(`unlinked:${permission.id}`);
  }
  return descriptors;
}
function permissionIdentity(permission) {
  return `${permission.role}\0${permission.action}\0${permission.subject}`;
}
function seoAdditionAllowed(row, field, sourceValues, seoTransition = true) {
  if (!field.startsWith('seo.og_')) return true;
  if (!seoTransition) return false;
  if (!row.fields?.includes('seo.seo_title') || !row.fields?.includes('seo.seo_description')) return false;
  if (row.role !== 'content-admin' || row.subject !== 'api::seminar.seminar') return true;
  const full = sourceValues.find((value) => value.role === 'strapi-super-admin'
    && value.action === 'plugin::content-manager.explorer.read' && value.subject === row.subject)?.fields;
  return Boolean(full?.filter((name) => !['content_format', 'content_section_anchors', 'legacy_id'].includes(name))
    .every((name) => row.fields.includes(name)));
}
function pendingFieldAdditions(additions, sourceValues, excluded = new Set(), seoTransition = true) {
  return [...additions].filter(([identity, fields]) => {
    if (excluded.has(identity)) return false;
    const [role, action, subject] = identity.split('\0');
    const row = sourceValues.find((value) => value.role === role && value.action === action && value.subject === subject);
    return Boolean(row?.fields && fields.some((field) => seoAdditionAllowed(row, field, sourceValues, seoTransition) && !row.fields.includes(field)));
  });
}
function samePermissionStorage(before, after) {
  return before.id === after.id && before.documentId === after.documentId && before.linkId === after.linkId
    && json(valueKey(before.permissionOrd)) === json(valueKey(after.permissionOrd));
}
function programEditorLabel(instituteName, programName) {
  const text = (value) => typeof value === 'string' ? value.trim() : '';
  const institute = text(instituteName);
  const program = text(programName);
  if (institute && program) return `${institute} — ${program}`;
  return program || institute;
}
function acceptProgramEditorLabels(candidateDb, differences) {
  const groups = candidateDb.prepare('SELECT id, name, editor_label FROM course_groups').all();
  const links = candidateDb.prepare('SELECT course_group_id, institute_id FROM course_groups_institute_lnk').all();
  const institutes = candidateDb.prepare('SELECT id, name FROM institutes').all();
  const nameById = new Map(institutes.map((row) => [String(row.id), row.name]));
  const linksByGroup = new Map();
  for (const link of links) {
    const key = String(link.course_group_id);
    const list = linksByGroup.get(key) ?? [];
    list.push(String(link.institute_id));
    linksByGroup.set(key, list);
  }
  let mismatched = 0;
  for (const group of groups) {
    const instituteIds = linksByGroup.get(String(group.id)) ?? [];
    const instituteName = instituteIds.length === 1 ? nameById.get(instituteIds[0]) : null;
    const expected = instituteIds.length === 1 ? programEditorLabel(instituteName, group.name) : null;
    if (instituteIds.length !== 1 || group.editor_label !== expected) mismatched += 1;
  }
  if (mismatched !== 0) differences.push({ table: 'course_groups', kind: 'added-column-value-mismatch', column: 'editor_label', nonNullCount: String(mismatched) });
}
function overlayProgramEditorConfiguration(configuration, addMissingLabel = true) {
  if (!configuration?.metadatas || typeof configuration.metadatas !== 'object' || Array.isArray(configuration.metadatas)
    || !configuration.layouts || typeof configuration.layouts !== 'object' || Array.isArray(configuration.layouts)
    || !configuration.settings || typeof configuration.settings !== 'object' || Array.isArray(configuration.settings)) return null;
  for (const metadata of Object.values(configuration.metadatas)) {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
    for (const name of ['edit', 'list']) {
      if (Object.hasOwn(metadata, name) && (!metadata[name] || typeof metadata[name] !== 'object' || Array.isArray(metadata[name]))) return null;
    }
  }
  const metadatas = { ...configuration.metadatas };
  if (!Object.hasOwn(metadatas, 'editor_label') && addMissingLabel) {
    metadatas.editor_label = {
      edit: { label: 'editor_label', description: '', placeholder: '', visible: true, editable: true },
      list: { label: 'editor_label', searchable: true, sortable: true },
    };
  }
  for (const [name, label, , editable, description] of PROGRAM_EDITOR_FIELDS) {
    const current = metadatas[name] ?? { edit: {}, list: {} };
    if (!current || typeof current !== 'object' || Array.isArray(current)) return null;
    metadatas[name] = {
      ...current,
      edit: { ...current.edit, label, description, visible: true, editable },
      list: { ...current.list, label },
    };
  }
  for (const name of PROGRAM_EDITOR_HIDDEN) {
    if (!metadatas[name]) continue;
    const found = PROGRAM_EDITOR_FIELDS.find((field) => field[0] === name);
    const label = PROGRAM_HIDDEN_LABELS[name] ?? (found ? found[1] : name);
    metadatas[name] = {
      ...metadatas[name],
      edit: { ...metadatas[name].edit, label, visible: false, editable: false },
      list: { ...metadatas[name].list, label },
    };
  }
  const visible = PROGRAM_EDITOR_FIELDS.filter((field) => !PROGRAM_EDITOR_HIDDEN.has(field[0]));
  return {
    ...configuration,
    settings: { ...configuration.settings, mainField: 'editor_label', defaultSortBy: 'name', defaultSortOrder: 'ASC' },
    metadatas,
    layouts: {
      ...configuration.layouts,
      list: ['editor_label', 'name'],
      edit: visible.map(([name, , size]) => [{ name, size }]),
    },
  };
}
// Reviewed postimage for the existing Editor role. Keep this independent of the
// runtime allowlist so unrelated changes cannot make themselves pass the audit.
const EDITOR_CARD_GRANTS = (() => {
  const institute = ['name', 'shortName', 'description', 'image', 'order', 'seo.seo_title', 'seo.seo_description'];
  const program = ['name', 'description', 'image', 'order', 'is_article_category', 'seo.seo_title', 'seo.seo_description'];
  const teacher = ['name', 'trait', 'order', 'photo', 'bio'];
  return new Map([
    ['api::course-group.course-group', [...program, 'slug', 'institute', 'editor_label'], program],
    ['api::teacher.teacher', [...teacher, 'slug', 'institute'], teacher],
    ['api::institute.institute', [...institute, 'slug'], institute],
  ].flatMap(([subject, read, update]) => [
    ['read', read.sort()], ['update', update.sort()], ['publish', null],
  ].map(([action, fields]) => [`strapi-editor\0plugin::content-manager.explorer.${action}\0${subject}`, fields])));
})();
function scopedEditorCardGrants(sourceValues, seoTransition) {
  const grants = new Map([...EDITOR_CARD_GRANTS].map(([identity, fields]) => [identity, fields === null ? null : [...fields]]));
  for (const identity of [
    'strapi-editor\0plugin::content-manager.explorer.read\0api::course-group.course-group',
    'strapi-editor\0plugin::content-manager.explorer.update\0api::course-group.course-group',
  ]) {
    const current = sourceValues.find((row) => readEditorCardGrant(row) === identity);
    const existingOg = current?.fields?.filter((field) => field === 'seo.og_title' || field === 'seo.og_description') ?? [];
    const additions = seoTransition ? ['seo.og_title', 'seo.og_description'] : existingOg;
    if (additions.length > 0) {
      grants.set(identity, [...grants.get(identity), ...additions].filter((field, index, all) => all.indexOf(field) === index).sort());
    }
  }
  return grants;
}

const EDITOR_CARD_PREIMAGE = new Map([
  ['strapi-editor\0plugin::content-manager.explorer.read\0api::course-group.course-group', ['editor_label', 'is_article_category', 'name', 'slug']],
  ['strapi-editor\0plugin::content-manager.explorer.update\0api::course-group.course-group', ['is_article_category']],
  ['strapi-editor\0plugin::content-manager.explorer.read\0api::teacher.teacher', ['name', 'slug']],
]);

function readEditorCardGrant(permission) {
  const identity = permissionIdentity(permission);
  const { action_parameters: actionParameters, ...metadata } = permission.metadata;
  const standardMetadata = Object.entries(metadata).every(([key, value]) =>
    ['created_by_id', 'updated_by_id', 'locale'].includes(key) && value === null,
  );
  if (!EDITOR_CARD_GRANTS.has(identity) || permission.conditions.length !== 0
    || json(permission.properties) !== '{}' || actionParameters !== '{}' || !standardMetadata
    || json(permission.linkMetadata) !== '{}') return null;
  return identity;
}

export function readOrganizationDocumentGrant(permission) {
  const identity = permissionIdentity(permission);
  const fields = ORGANIZATION_DOCUMENT_GRANTS.get(identity);
  if (!fields || permission.conditions.length !== 0 || json(permission.properties) !== '{}'
    || permission.metadata.action_parameters !== '{}'
    || Object.entries(permission.metadata).some(([key, value]) => key !== 'action_parameters'
      && (!['created_by_id', 'updated_by_id', 'locale'].includes(key) || value !== null))
    || json(permission.linkMetadata) !== '{}') return null;
  return json(permission.fields) === json([...fields].sort()) ? identity : null;
}

function comparePermissionGraphs(sourceDb, candidateDb, receipt, differences, { seoOrderFallback = false, seoTransition = false, studentFormColumnAdded = false, occurrenceTransition = false, organizationSeedTransition = false, strapiUpgrade565 = false } = {}) {
  const source = permissionGraph(sourceDb, differences, 'source');
  const candidate = permissionGraph(candidateDb, differences, 'candidate');
  if (!source || !candidate) {
    if (strapiUpgrade565) differences.push({ table: 'admin_permissions', kind: 'strapi-upgrade-permissions-missing' });
    return;
  }
  const allowedRecreatedFields = new Map(PERMISSION_FIELD_ADDITIONS);
  const allowedInPlaceFields = new Map(IN_PLACE_PERMISSION_FIELD_ADDITIONS);
  if (strapiUpgrade565) for (const [identity, fields] of STRAPI_565_FIELDS) allowedRecreatedFields.set(identity, fields);
  if (studentFormColumnAdded) for (const [identity, fields] of STUDENT_FORM_PERMISSION_FIELD_ADDITIONS) {
    allowedRecreatedFields.set(identity, [...new Set([...(allowedRecreatedFields.get(identity) ?? []), ...fields])]);
  }
  if (occurrenceTransition) for (const role of ['strapi-editor', 'strapi-super-admin']) {
    for (const action of ['create', 'read', 'update']) {
      const identity = [role, `plugin::content-manager.explorer.${action}`, 'api::schedule-entry.schedule-entry'].join('\0');
      allowedRecreatedFields.set(identity, [...(allowedRecreatedFields.get(identity) ?? []), ...Object.keys(OCCURRENCE_FIELDS)]);
    }
  }
  if (organizationSeedTransition) {
    for (const role of ['content-admin', 'strapi-editor', 'strapi-super-admin']) {
      const actions = role === 'content-admin' ? ['read'] : role === 'strapi-editor' ? ['read', 'update'] : ['create', 'read', 'update'];
      for (const action of actions) {
        const identity = `${role}\0plugin::content-manager.explorer.${action}\0api::teacher.teacher`;
        const fields = [...new Set([...(PERMISSION_FIELD_ADDITIONS.get(identity) ?? []), ...ORGANIZATION_TEACHER_FIELDS])];
        (role === 'content-admin' ? allowedInPlaceFields : allowedRecreatedFields).set(identity, fields);
      }
    }
    for (const action of ['create', 'read', 'update']) {
      const identity = `strapi-super-admin\0plugin::content-manager.explorer.${action}\0api::page.page`;
      allowedRecreatedFields.set(identity, [...new Set([...(allowedRecreatedFields.get(identity) ?? []), ...ORGANIZATION_PAGE_PERMISSION_FIELDS])]);
    }
  }
  const editorCardGrants = scopedEditorCardGrants([...source.values()], seoTransition);
  if (organizationSeedTransition) for (const [identity, fields] of editorCardGrants) {
    if (identity === 'strapi-editor\0plugin::content-manager.explorer.read\0api::teacher.teacher') {
      editorCardGrants.set(identity, [...new Set([...fields, ...ORGANIZATION_TEACHER_FIELDS])].sort());
    }
  }
  const sourceValues = [...source.values()];
  const priorCardGrants = new Map(sourceValues.flatMap((permission) => {
    const identity = readEditorCardGrant(permission);
    return identity ? [[identity, permission.fields]] : [];
  }));
  const evolution = [...EDITOR_CARD_PREIMAGE].every(([identity, fields]) =>
    json(priorCardGrants.get(identity)) === json(fields) ||
    json(priorCardGrants.get(identity)) === json(editorCardGrants.get(identity)),
  );
  const newCardGrants = new Map(evolution
    ? [...editorCardGrants].filter(([identity]) => !priorCardGrants.has(identity))
    : []);
  const newOrganizationGrants = new Map(organizationSeedTransition ? [...ORGANIZATION_DOCUMENT_GRANTS] : []);
  const newFrameworkGrants = new Map(strapiUpgrade565 ? [...STRAPI_565_NEW_GRANTS] : []);
  if (strapiUpgrade565) for (const [identity, additions] of STRAPI_565_FIELDS) {
    const permission = [...source.values()].find(item => permissionIdentity(item) === identity);
    if (!permission || !Array.isArray(permission.fields)
        || additions.some(field => permission.fields.includes(field)))
      differences.push({ table: 'admin_permissions', kind: 'strapi-upgrade-source-grant-missing' });
  }
  const replacedCardIds = new Set();
  if (candidate.size !== source.size + newCardGrants.size + newOrganizationGrants.size + newFrameworkGrants.size) {
    differences.push({ table: 'admin_permissions', kind: 'logical-permission-count-mismatch' });
  }
  const recreated = [];
  const inPlace = [];
  const sourcePermissionIds = new Set([...source.values()].map(({ id }) => id));
  const sourceDocumentIds = new Set([...source.values()].map(({ documentId }) => documentId).filter((id) => id !== null && id !== undefined));
  const sourcePermissionLinkIds = new Set([...source.values()].map(({ linkId }) => linkId));
  for (const [key, before] of source) {
    const after = candidate.get(key);
    if (!after) { differences.push({ table: 'admin_permissions', kind: 'logical-permission-removed', keySha256: sha(Buffer.from(key)) }); continue; }
    const identity = permissionIdentity(before);
    const recreatedAllowed = allowedRecreatedFields.get(identity) ?? [];
    const inPlaceAllowed = allowedInPlaceFields.get(identity) ?? [];
    const allowed = [...recreatedAllowed, ...inPlaceAllowed].filter((field) => seoAdditionAllowed(before, field, sourceValues, seoTransition));
    const cardGrant = evolution && readEditorCardGrant(before);
    const expectedFields = cardGrant ? editorCardGrants.get(cardGrant)
      : before.fields === null ? null : [...new Set([...before.fields, ...allowed])].sort();
    if (json(expectedFields) !== json(after.fields)) differences.push({ table: 'admin_permissions', kind: 'logical-permission-fields-mismatch', keySha256: sha(Buffer.from(key)) });
    const fieldsChange = json(expectedFields) !== json(before.fields);
    if (fieldsChange && inPlaceAllowed.length > 0 && recreatedAllowed.length === 0) {
      inPlace.push({ before, after });
      if (!samePermissionStorage(before, after)) differences.push({ table: 'admin_permissions', kind: 'in-place-permission-identity-changed', keySha256: sha(Buffer.from(key)) });
    } else if (fieldsChange) {
      if (cardGrant) replacedCardIds.add(before.id);
      recreated.push({
        role: before.role, id: after.id, documentId: after.documentId, ordinal: after.permissionOrd,
        linkId: after.linkId, sourceId: before.id, sourceDocumentId: before.documentId,
        timestamps: after.timestamps,
      });
    } else if (!samePermissionStorage(before, after) || json(valueKey(before.timestamps)) !== json(valueKey(after.timestamps))) {
      differences.push({ table: 'admin_permissions', kind: 'unchanged-permission-storage-identity-changed', keySha256: sha(Buffer.from(key)) });
    }
  }
  let addedCards = 0;
  for (const [key, permission] of candidate) if (!source.has(key)) {
    const identity = readEditorCardGrant(permission);
    const organizationIdentity = readOrganizationDocumentGrant(permission);
    const frameworkIdentity = permissionIdentity(permission);
    if (newFrameworkGrants.has(frameworkIdentity)
        && (permission.action !== 'admin::debug-dump.read' || permission.subject === null)
        && json(permission.fields) === json(newFrameworkGrants.get(frameworkIdentity))
        && json(permission.properties) === '{}' && json(permission.conditions) === '[]'
        && permission.metadata.action_parameters === '{}'
        && Object.entries(permission.metadata).every(([key, value]) => key === 'action_parameters'
          || (['created_by_id', 'updated_by_id', 'locale'].includes(key) && value === null))
        && json(permission.linkMetadata) === '{}') {
      newFrameworkGrants.delete(frameworkIdentity);
      addedCards += 1;
      recreated.push({ role: permission.role, id: permission.id, documentId: permission.documentId,
        ordinal: permission.permissionOrd, linkId: permission.linkId, timestamps: permission.timestamps });
      continue;
    }
    if (organizationIdentity && newOrganizationGrants.has(organizationIdentity)) {
      newOrganizationGrants.delete(organizationIdentity);
      addedCards += 1;
      recreated.push({ role: permission.role, id: permission.id, documentId: permission.documentId,
        ordinal: permission.permissionOrd, linkId: permission.linkId, timestamps: permission.timestamps });
      continue;
    }
    if (!newCardGrants.has(identity) || json(permission.fields) !== json(newCardGrants.get(identity))) {
      differences.push({ table: 'admin_permissions', kind: 'logical-permission-added', keySha256: sha(Buffer.from(key)) });
      continue;
    }
    newCardGrants.delete(identity);
    addedCards += 1;
    recreated.push({
      role: permission.role, id: permission.id, documentId: permission.documentId,
      ordinal: permission.permissionOrd, linkId: permission.linkId, timestamps: permission.timestamps,
    });
  }
  const cardIdentities = evolution ? new Set([...source.values()].flatMap((permission) => {
    const identity = readEditorCardGrant(permission);
    return identity ? [identity] : [];
  })) : new Set();
  if (newCardGrants.size || newOrganizationGrants.size || newFrameworkGrants.size || recreated.length !== pendingFieldAdditions(allowedRecreatedFields, sourceValues, cardIdentities, seoTransition).length + replacedCardIds.size + addedCards
    || inPlace.length !== pendingFieldAdditions(allowedInPlaceFields, sourceValues, new Set(), seoTransition).length) {
    differences.push({ table: 'admin_permissions', kind: 'recreated-permission-count-mismatch' });
  }
  const candidateDocumentIds = [...candidate.values()].map(({ documentId }) => documentId).filter((id) => id !== null && id !== undefined);
  if (new Set(candidateDocumentIds).size !== candidateDocumentIds.length) differences.push({ table: 'admin_permissions', kind: 'duplicate-permission-document-id' });
  const window = lifecycleWindow(receipt);
  for (const permission of recreated) {
    if (permission.id === permission.sourceId || permission.documentId === permission.sourceDocumentId
      || sourcePermissionIds.has(permission.id) || sourcePermissionLinkIds.has(permission.linkId)
      || sourceDocumentIds.has(permission.documentId)
      || typeof permission.documentId !== 'string' || !/^[A-Za-z0-9_-]{1,255}$/.test(permission.documentId)) {
      differences.push({ table: 'admin_permissions', kind: 'invalid-recreated-permission-identity' });
    }
    const value = typeof permission.ordinal === 'bigint' ? Number(permission.ordinal) : permission.ordinal;
    if (!Number.isSafeInteger(value) || value < 0) differences.push({ table: 'admin_permissions_role_lnk', kind: 'invalid-recreated-permission-order' });
    if (PERMISSION_TIMESTAMP_COLUMNS.some((column) => !Object.hasOwn(permission.timestamps, column))) {
      differences.push({ table: 'admin_permissions', kind: 'missing-recreated-permission-timestamps' });
      continue;
    }
    for (const column of PERMISSION_TIMESTAMP_COLUMNS) {
      if (!Object.hasOwn(permission.timestamps, column)) continue;
      const after = permission.timestamps[column];
      if (after === null || after === undefined) { differences.push({ table: 'admin_permissions', kind: 'invalid-recreated-permission-timestamp' }); continue; }
      const millis = typeof after === 'bigint' ? Number(after) : after;
      if (!Number.isSafeInteger(millis) || millis < 0 || !window || millis < window.start || millis > window.end) {
        differences.push({ table: 'admin_permissions', kind: 'invalid-recreated-permission-timestamp' });
      }
    }
    const created = permission.timestamps.created_at;
    const updated = permission.timestamps.updated_at;
    const published = permission.timestamps.published_at;
    const asMillis = (value) => typeof value === 'bigint' ? Number(value) : value;
    if (created === null || updated === null || published === null || asMillis(created) !== asMillis(updated) || asMillis(created) > asMillis(published)) {
      differences.push({ table: 'admin_permissions', kind: 'invalid-recreated-permission-timestamp-order' });
    }
  }
  for (const role of new Set(recreated.map(({ role }) => role))) {
    const unchangedOrdinals = new Set(sourceValues
      .filter((row) => row.role === role && !recreated.some((item) => item.sourceId === row.id))
      .map(({ permissionOrd }) => typeof permissionOrd === 'bigint' ? Number(permissionOrd) : permissionOrd));
    const roleRows = recreated.filter((row) => row.role === role).sort((a, b) => String(a.id).localeCompare(String(b.id), undefined, { numeric: true }));
    const candidateOrdinals = roleRows.map(({ ordinal }) => typeof ordinal === 'bigint' ? Number(ordinal) : ordinal);
    const contiguous = candidateOrdinals.every((value, index) => Number.isSafeInteger(value)
      && (index === 0 || value === candidateOrdinals[index - 1] + 1));
    const overlaps = candidateOrdinals.some((value) => unchangedOrdinals.has(value));
    if (seoOrderFallback) {
      const start = Math.max(-1, ...[...unchangedOrdinals].filter(Number.isSafeInteger)) + 1;
      if (!contiguous || overlaps || candidateOrdinals[0] !== start) differences.push({ table: 'admin_permissions_role_lnk', kind: 'recreated-permission-order-not-contiguous' });
    } else {
      const sourceOrdinals = sourceValues.filter((row) => row.role === role && !replacedCardIds.has(row.id)).map(({ permissionOrd }) => permissionOrd)
        .map((value) => typeof value === 'bigint' ? Number(value) : value).filter(Number.isSafeInteger);
      const start = Math.max(-1, ...sourceOrdinals) + 1;
      if (candidateOrdinals.some((value, index) => value !== start + index)) differences.push({ table: 'admin_permissions_role_lnk', kind: 'recreated-permission-order-not-appended' });
    }
  }
  const asMillis = (value) => typeof value === 'bigint' ? Number(value) : value;
  for (const { before, after } of inPlace) {
    if (json(valueKey(before.timestamps.created_at)) !== json(valueKey(after.timestamps.created_at))) {
      differences.push({ table: 'admin_permissions', kind: 'invalid-in-place-permission-timestamp' });
    }
    for (const column of ['updated_at', 'published_at']) {
      if (json(valueKey(before.timestamps[column])) === json(valueKey(after.timestamps[column]))) continue;
      const millis = asMillis(after.timestamps[column]);
      if (!Number.isSafeInteger(millis) || !window || millis < window.start || millis > window.end || millis < asMillis(after.timestamps.created_at)) {
        differences.push({ table: 'admin_permissions', kind: 'invalid-in-place-permission-timestamp' });
      }
    }
  }
  return { recreatedCount: recreated.length };
}

function lifecycleWindow(receipt) {
  const started = receipt.lifecycle?.find(({ event }) => event === 'closed-load-started')?.at;
  const completed = [...(receipt.lifecycle ?? [])].reverse().find(({ event }) => event === 'strapi-load-complete')?.at;
  const start = typeof started === 'string' ? Date.parse(started) : NaN;
  const end = typeof completed === 'string' ? Date.parse(completed) : NaN;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start <= end ? { start, end } : null;
}
function closedLoadWindows(receipt) {
  const starts = new Set(['closed-load-started', 'activation-closed-load-started']);
  const windows = [];
  let pending = null;
  let valid = true;
  for (const event of receipt.lifecycle ?? []) {
    if (starts.has(event?.event)) {
      if (pending !== null) valid = false;
      const start = typeof event.at === 'string' ? Date.parse(event.at) : NaN;
      pending = Number.isSafeInteger(start) ? start : NaN;
    } else if (event?.event === 'strapi-load-complete') {
      const end = typeof event.at === 'string' ? Date.parse(event.at) : NaN;
      if (pending === null || !Number.isSafeInteger(pending) || !Number.isSafeInteger(end) || end < pending) valid = false;
      else windows.push({ start: pending, end });
      pending = null;
    }
  }
  if (pending !== null) valid = false;
  return { valid, windows };
}
function weeklyCron(value) {
  const date = new Date(value);
  return `${date.getUTCSeconds()} ${date.getUTCMinutes()} ${date.getUTCHours()} * * ${date.getUTCDay()}`;
}
function scheduleMatchesWindow(schedule, window) {
  if (!/^\d{1,2} \d{1,2} \d{1,2} \* \* \d$/.test(schedule)) return false;
  const [seconds, minutes, hours, , , day] = schedule.split(' ').map(Number);
  if (seconds > 59 || minutes > 59 || hours > 23 || day > 6) return false;
  const first = Math.floor((window.start + 15_000) / 1000) * 1000;
  const last = Math.floor((window.end + 15_000) / 1000) * 1000;
  for (let time = first; time <= last; time += 1000) {
    if (weeklyCron(time) === schedule) return true;
  }
  return false;
}
function allowedUploadMetricsScheduleRefresh(sourceValue, candidateValue, receipt) {
  let source; let candidate;
  try { source = JSON.parse(sourceValue); candidate = JSON.parse(candidateValue); } catch { return false; }
  const keys = ['lastWeeklyUpdate', 'weeklySchedule'];
  if (!source || typeof source !== 'object' || Array.isArray(source)
    || !candidate || typeof candidate !== 'object' || Array.isArray(candidate)
    || JSON.stringify(Object.keys(source).sort()) !== JSON.stringify(keys)
    || JSON.stringify(Object.keys(candidate).sort()) !== JSON.stringify(keys)
    || JSON.stringify(source) !== sourceValue || JSON.stringify(candidate) !== candidateValue
    || !Number.isSafeInteger(source.lastWeeklyUpdate) || source.lastWeeklyUpdate < 0
    || candidate.lastWeeklyUpdate !== source.lastWeeklyUpdate
    || typeof source.weeklySchedule !== 'string' || typeof candidate.weeklySchedule !== 'string'
    || source.weeklySchedule === candidate.weeklySchedule) return false;
  const lifecycle = closedLoadWindows(receipt);
  if (!lifecycle.valid) return false;
  const lastWeeklyUpdateExpiry = source.lastWeeklyUpdate + WEEK_MS;
  return Number.isSafeInteger(lastWeeklyUpdateExpiry)
    && lifecycle.windows.some((window) => lastWeeklyUpdateExpiry < window.start
      && scheduleMatchesWindow(candidate.weeklySchedule, window));
}
function expectedCoreStoreValue(key, sourceValue, programSchema, occurrenceTransition = false, organizationSeedTransition = false) {
  let expected;
  try { expected = JSON.parse(sourceValue); } catch { return null; }
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) return null;
  if (key === PAGE_CONFIG_KEY && organizationSeedTransition) {
    if (!expected.metadatas || typeof expected.metadatas !== 'object' || Array.isArray(expected.metadatas)
      || !Array.isArray(expected.layouts?.edit)) return null;
    for (const [name, label, description, , searchable, sortable] of ORGANIZATION_PAGE_EDITOR_FIELDS) {
      if (Object.hasOwn(expected.metadatas, name)) return null;
      expected.metadatas[name] = {
        edit: { description, placeholder: '', visible: true, editable: true, label,
          ...(name === 'privacy_previous_edition' ? { mainField: 'name' } : {}) },
        list: { label, searchable, sortable },
      };
    }
    const additionRows = [
      [{ name: 'privacy_seed_sha256', size: 6 }],
      [{ name: 'organization_sections', size: 12 }],
      [{ name: 'organization_anchor_history', size: 12 }],
      [{ name: 'privacy_previous_edition', size: 6 }, { name: 'show_privacy_previous_edition', size: 4 }],
      [{ name: 'seller_name', size: 6 }, { name: 'seller_inn', size: 6 }],
      [{ name: 'seller_ogrnip', size: 6 }],
    ];
    const last = expected.layouts.edit.at(-1);
    const used = Array.isArray(last) ? last.reduce((sum, cell) => sum + (Number.isFinite(cell?.size) ? cell.size : 0), 0) : 12;
    if (!Array.isArray(last) || used + 6 > 12) return null;
    last.push({ name: 'organization_seed_sha256', size: 6 });
    expected.layouts.edit.push(...additionRows);
    return expected;
  }
  if (key === TEACHER_CONFIG_KEY && organizationSeedTransition) {
    if (!expected.metadatas || typeof expected.metadatas !== 'object' || Array.isArray(expected.metadatas)
      || !expected.layouts || !Array.isArray(expected.layouts.edit)) return null;
    let approvedMetadata;
    try { approvedMetadata = readOrganizationModelSchema('teacher').config.metadatas; }
    catch { return null; }
    if (!approvedMetadata || Object.keys(approvedMetadata).length !== 8) return null;
    for (const [name, descriptor] of Object.entries(approvedMetadata)) {
      if (!descriptor?.edit || typeof descriptor.edit !== 'object') return null;
      const current = expected.metadatas[name] ?? {
        edit: { description: '', placeholder: '', visible: true, editable: true, label: name },
        list: { label: name, searchable: true, sortable: true },
      };
      expected.metadatas[name] = {
        ...current,
        edit: { ...current.edit, ...descriptor.edit },
        list: { ...current.list, label: descriptor.edit.label ?? name },
      };
    }
    expected.layouts.edit.push([{ name: 'hidden_from_listings', size: 4 }]);
    return expected;
  }
  if (key === PAGE_CONFIG_KEY) {
    if (!expected.metadatas || !Array.isArray(expected.layouts?.edit)) return null;
    if (Object.hasOwn(expected.metadatas, STUDENT_FORM_FIELD)) return null;
    const existingPhoneMetadata = Object.keys(PHONE_LABELS).filter(name => Object.hasOwn(expected.metadatas, name));
    if (existingPhoneMetadata.length === 1) return null;
    if (existingPhoneMetadata.length === 0) {
      for (const [name, labels] of Object.entries(PHONE_LABELS)) {
        expected.metadatas[name] = {
          edit: { description: '', placeholder: '', visible: true, editable: true, ...labels },
          list: { label: name, searchable: true, sortable: true },
        };
      }
      expected.layouts.edit.push(Object.keys(PHONE_LABELS).map(name => ({ name, size: 6 })));
    }
    expected.metadatas[STUDENT_FORM_FIELD] = {
      edit: { description: '', placeholder: '', visible: true, editable: true, label: STUDENT_FORM_LABEL },
      list: { label: STUDENT_FORM_FIELD, searchable: true, sortable: true },
    };
    const last = expected.layouts.edit.at(-1);
    const used = Array.isArray(last) ? last.reduce((sum, cell) => sum + (Number.isFinite(cell?.size) ? cell.size : 0), 0) : 12;
    if (Array.isArray(last) && used + 6 <= 12) last.push({ name: STUDENT_FORM_FIELD, size: 6 });
    else expected.layouts.edit.push([{ name: STUDENT_FORM_FIELD, size: 6 }]);
    return expected;
  }
  if (key === ARTICLE_CONFIG_KEY) {
    if (!expected.metadatas || typeof expected.metadatas !== 'object' || Array.isArray(expected.metadatas)) return null;
    const metadatas = { ...expected.metadatas };
    for (const [name, label, description] of ARTICLE_FIELD_LABELS) {
      const existing = metadatas[name] ?? { edit: {}, list: {} };
      if (!existing || typeof existing !== 'object' || Array.isArray(existing)) return null;
      if ((existing.edit != null && (typeof existing.edit !== 'object' || Array.isArray(existing.edit)))
        || (existing.list != null && (typeof existing.list !== 'object' || Array.isArray(existing.list)))) return null;
      metadatas[name] = {
        ...existing,
        edit: { ...existing.edit, label, ...(description ? { description } : {}) },
        list: { ...existing.list, label },
      };
    }
    if (metadatas.slug?.edit && typeof metadatas.slug.edit === 'object') {
      metadatas.slug = {
        ...metadatas.slug,
        edit: { ...metadatas.slug.edit, editable: false },
      };
    }
    return { ...expected, metadatas };
  }
  if (key === SEO_COMPONENT_CONFIG_KEY) {
    if (!Array.isArray(expected.layouts?.edit) || !expected.metadatas || typeof expected.metadatas !== 'object'
      || Array.isArray(expected.metadatas) || Object.hasOwn(expected.metadatas, 'og_title')
      || Object.hasOwn(expected.metadatas, 'og_description')) return null;
    const metadatas = { ...expected.metadatas };
    const additions = [
      ['og_title', 6, true, true],
      ['og_description', 6, true, true],
    ];
    for (const [name, size, searchable, sortable] of additions) {
      const last = expected.layouts.edit.at(-1);
      if (!Array.isArray(last)) return null;
      const used = last.reduce((sum, field) => sum + (Number(field?.size) || 0), 0);
      if (used + size <= 12) last.push({ name, size });
      else expected.layouts.edit.push([{ name, size }]);
      metadatas[name] = {
        edit: { label: name, description: '', placeholder: '', visible: true, editable: true },
        list: { label: name, searchable, sortable },
      };
    }
    expected.metadatas = metadatas;
    return expected;
  }
  if (key === 'plugin_content_manager_configuration_content_types::api::promotion.promotion') {
    if (!Array.isArray(expected.layouts?.edit) || !expected.metadatas || typeof expected.metadatas !== 'object'
      || Object.hasOwn(expected.metadatas, 'type')) return null;
    expected.layouts.edit = [...expected.layouts.edit, [{ name: 'type', size: 6 }]];
    expected.metadatas.type = {
      edit: { label: 'type', description: '', placeholder: '', visible: true, editable: true },
      list: { label: 'type', searchable: true, sortable: true },
    };
    return expected;
  }
  if (key === 'plugin_content_manager_configuration_content_types::api::schedule-entry.schedule-entry') {
    if (!Array.isArray(expected.layouts?.edit) || !expected.metadatas || typeof expected.metadatas !== 'object') return null;
    if (occurrenceTransition) return addOccurrenceFormFields(expected);
    const hasImage = Object.hasOwn(expected.metadatas, 'image');
    const hasEventCollection = Object.hasOwn(expected.metadatas, 'isEventCollection');
    if (hasImage !== hasEventCollection) return null;
    if (!hasImage) {
      const cityIndex = expected.layouts.edit.findIndex((row) => row?.[0]?.name === 'city');
      if (cityIndex < 0) return null;
      expected.layouts.edit = [...expected.layouts.edit.slice(0, cityIndex), [{ name: 'image', size: 6 }], ...expected.layouts.edit.slice(cityIndex)];
      expected.metadatas.image = {
        edit: { label: 'Изображение', description: '', placeholder: '', visible: true, editable: true },
        list: { label: 'Изображение', searchable: false, sortable: false },
      };
      expected.metadatas.isEventCollection = {
        edit: { label: 'Исходный флаг коллекции', description: '', placeholder: '', visible: false, editable: false },
        list: { label: 'Исходный флаг коллекции', searchable: true, sortable: true },
      };
    }

    const seminarIndex = expected.layouts.edit.findIndex((row) => row?.length === 1 && row[0]?.name === 'seminar');
    const teacherIndexes = expected.layouts.edit.flatMap((row, index) => row?.some((cell) => cell?.name === 'teachers') ? [index] : []);
    const teacherMetadata = expected.metadatas.teachers;
    if (seminarIndex < 0 || teacherIndexes.length > 1 || !teacherMetadata?.edit || !teacherMetadata?.list) return null;
    if (teacherIndexes.length === 0) expected.layouts.edit.splice(seminarIndex + 1, 0, [{ name: 'teachers', size: 6 }]);
    else if (teacherIndexes[0] !== seminarIndex + 1
      || JSON.stringify(expected.layouts.edit[teacherIndexes[0]]) !== JSON.stringify([{ name: 'teachers', size: 6 }])) return null;
    expected.metadatas.teachers = {
      ...teacherMetadata,
      edit: {
        ...teacherMetadata.edit,
        label: 'Преподаватели проведения',
        description: 'Выбор применяется только к этому проведению.',
        visible: true,
        editable: true,
      },
      list: { ...teacherMetadata.list, label: 'Преподаватели проведения' },
    };
    return expected;
  }
  if (key === SEMINAR_CONFIG_KEY) {
    const seo = expected.metadatas?.seo;
    if (!seo || typeof seo !== 'object' || !seo.edit || typeof seo.edit !== 'object'
      || !seo.list || typeof seo.list !== 'object') return null;
    const description = seo.edit.description;
    if (description != null && description !== '' && description !== SEMINAR_SEO_DESCRIPTION) return null;
    expected.metadatas = {
      ...expected.metadatas,
      seo: {
        ...seo,
        edit: {
          ...seo.edit,
          label: 'SEO',
          description: SEMINAR_SEO_DESCRIPTION,
          visible: true,
          editable: true,
        },
        list: { ...seo.list, label: 'SEO' },
      },
    };
    const courseGroup = expected.metadatas?.course_group;
    if (courseGroup?.edit && typeof courseGroup.edit === 'object') {
      expected.metadatas.course_group = {
        ...courseGroup,
        edit: { ...courseGroup.edit, mainField: 'editor_label' },
      };
    }
    return expected;
  }
  if (key === COURSE_GROUP_CONFIG_KEY) return overlayProgramEditorConfiguration(expected);
  if (key === INSTITUTE_CONFIG_KEY) {
    const groups = expected.metadatas?.course_groups;
    if (!groups?.edit || typeof groups.edit !== 'object' || !groups.list || typeof groups.list !== 'object') return null;
    if (groups.edit.label === 'Программы' && groups.edit.mainField === 'editor_label' && groups.list.label === 'Программы') return null;
    expected.metadatas = {
      ...expected.metadatas,
      course_groups: {
        ...groups,
        edit: { ...groups.edit, label: 'Программы', mainField: 'editor_label' },
        list: { ...groups.list, label: 'Программы' },
      },
    };
    return expected;
  }
  if (key === 'strapi_content_types_schema') {
    const definitions = [
      ['api::promotion.promotion', 'type', { type: 'enumeration', enum: ['SHOP', 'INSTITUTE'] }],
      ['api::schedule-entry.schedule-entry', 'image', { type: 'media', multiple: false, allowedTypes: ['images'] }],
      ['api::schedule-entry.schedule-entry', 'isEventCollection', { type: 'boolean', default: false }],
    ];
    if (occurrenceTransition) for (const [name, { customField }] of Object.entries(OCCURRENCE_FIELDS)) {
      definitions.push(['api::schedule-entry.schedule-entry', name, { type: 'string', required: false, ...(customField && { customField }) }]);
    }
    for (const [uid, field, definition] of definitions) {
      const contentType = expected[uid];
      if (!contentType) continue;
      if (!contentType.attributes || !contentType.__schema__?.attributes) return null;
      const inAttributes = Object.hasOwn(contentType.attributes, field);
      const inSchema = Object.hasOwn(contentType.__schema__.attributes, field);
      if (inAttributes !== inSchema) return null;
      if (inAttributes) continue;
      contentType.attributes[field] = structuredClone(definition);
      contentType.__schema__.attributes[field] = structuredClone(definition);
    }
    const page = expected['api::page.page'];
    if (page) {
      if (!page.attributes || !page.__schema__?.attributes) return null;
      const exists = Object.hasOwn(page.attributes, STUDENT_FORM_FIELD);
      if (exists !== Object.hasOwn(page.__schema__.attributes, STUDENT_FORM_FIELD)) return null;
      if (!exists) {
        const attribute = { type: 'string', conditions: { visible: { '==': [{ var: 'slug' }, 'oplata'] } } };
        page.attributes[STUDENT_FORM_FIELD] = structuredClone(attribute);
        page.__schema__.attributes[STUDENT_FORM_FIELD] = structuredClone(attribute);
        page.config ??= { metadatas: {} };
        if (!page.config.metadatas || Object.hasOwn(page.config.metadatas, STUDENT_FORM_FIELD)) return null;
        page.config.metadatas[STUDENT_FORM_FIELD] = { edit: { label: STUDENT_FORM_LABEL } };
      }
    }
    if (page && !Object.hasOwn(page.attributes ?? {}, 'center_phone')) {
      if (!page.attributes || !page.__schema__?.attributes
        || (page.config && (!page.config.metadatas || Object.keys(page.config.metadatas).some(name => name !== STUDENT_FORM_FIELD)))) return null;
      for (const name of Object.keys(PHONE_LABELS)) {
        if (Object.hasOwn(page.attributes, name) || Object.hasOwn(page.__schema__.attributes, name)) return null;
        const attribute = { type: 'string', conditions: { visible: { '==': [{ var: 'slug' }, 'kontakty'] } } };
        page.attributes[name] = attribute;
        page.__schema__.attributes[name] = attribute;
      }
      page.config ??= { metadatas: {} };
      page.config.metadatas = { ...page.config.metadatas, ...Object.fromEntries(Object.entries(PHONE_LABELS)
        .map(([name, edit]) => [name, { edit }])) };
    }
    const courseGroup = expected['api::course-group.course-group'];
    if (courseGroup) {
      if (!courseGroup.attributes || !courseGroup.__schema__?.attributes || !courseGroup.info || !courseGroup.__schema__?.info) return null;
      const inAttributes = Object.hasOwn(courseGroup.attributes, 'editor_label');
      const inSchema = Object.hasOwn(courseGroup.__schema__.attributes, 'editor_label');
      if (inAttributes !== inSchema) return null;
      const before = courseGroup.attributes.slug?.required;
      const mirror = courseGroup.__schema__.attributes.slug?.required;
      if (typeof before !== 'boolean' || before !== mirror) return null;
      if (before === true && programSchema?.attributes?.slug?.required === false) {
        courseGroup.attributes.slug.required = false;
        courseGroup.__schema__.attributes.slug.required = false;
      }
      if (!inAttributes) {
        for (const info of [courseGroup.info, courseGroup.__schema__.info]) {
          if (info.displayName !== 'Course Group' || info.description !== 'Group of courses/seminars within an institute') return null;
          info.displayName = 'Программа';
          info.description = 'Программа одного института';
        }
        courseGroup.attributes.editor_label = { type: 'string' };
        courseGroup.__schema__.attributes.editor_label = { type: 'string' };
      }
    }
    return expected;
  }
  return null;
}
export function validOrganizationCoreConfiguration(key, rawValue) {
  const fields = ORGANIZATION_CORE_CONFIGS.get(key);
  if (!fields) return false;
  let value;
  try { value = JSON.parse(rawValue); } catch { return false; }
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || value.uid !== key.slice(key.indexOf('::') + 2)
    || !value.layouts || !Array.isArray(value.layouts.edit)
    || !value.metadatas || typeof value.metadatas !== 'object' || Array.isArray(value.metadatas)
    || !value.settings || typeof value.settings !== 'object' || Array.isArray(value.settings)) return false;
  const layoutFields = value.layouts.edit.flatMap((row) => Array.isArray(row)
    ? row.map((field) => field?.name).filter((name) => typeof name === 'string') : []);
  if (json([...layoutFields].sort()) !== json([...fields].sort()) || new Set(layoutFields).size !== fields.length) return false;
  const systemFields = ['id', 'documentId', 'createdAt', 'createdBy', 'updatedAt', 'updatedBy'];
  if (!Array.isArray(value.layouts.list)
    || value.layouts.list.some((item) => {
      const name = typeof item === 'string' ? item : item?.name;
      return typeof name !== 'string' || (!fields.includes(name) && !systemFields.includes(name));
    })) return false;
  for (const setting of ['mainField', 'defaultSortBy']) {
    if (Object.hasOwn(value.settings, setting)
      && (typeof value.settings[setting] !== 'string' || !fields.includes(value.settings[setting]))) return false;
  }
  const metadataFields = Object.keys(value.metadatas);
  if (metadataFields.some((name) => !fields.includes(name) && !systemFields.includes(name))
    || fields.some((name) => !Object.hasOwn(value.metadatas, name))) return false;
  return fields.every((name) => {
    const metadata = value.metadatas[name];
    return metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      && metadata.edit && typeof metadata.edit === 'object' && !Array.isArray(metadata.edit)
      && metadata.list && typeof metadata.list === 'object' && !Array.isArray(metadata.list);
  });
}
function organizationContentTypesSchemaMatches(sourceValue, candidateValue, programSchema, occurrenceTransition) {
  let source; let candidate; let expected;
  try {
    source = JSON.parse(sourceValue); candidate = JSON.parse(candidateValue);
    expected = expectedCoreStoreValue('strapi_content_types_schema', sourceValue, programSchema, occurrenceTransition);
  } catch { return false; }
  if (!source || !candidate || !expected) return false;
  const models = ['page', 'teacher', 'site-document', 'site-document-version'];
  const localByUid = new Map();
  try { for (const model of models) localByUid.set(`api::${model}.${model}`, readOrganizationModelSchema(model)); }
  catch { return false; }
  const systemNames = ['createdAt', 'updatedAt', 'publishedAt', 'createdBy', 'updatedBy', 'locale', 'localizations'];
  const systemAttributes = Object.fromEntries(systemNames.map((name) => [name, source['api::page.page']?.attributes?.[name]]));
  if (Object.values(systemAttributes).some((value) => !value)) return false;
  for (const uid of ['api::page.page', 'api::teacher.teacher']) {
    const local = localByUid.get(uid); const before = expected[uid];
    if (!local || !before?.attributes || !before.__schema__?.attributes) return false;
    const additions = uid === 'api::page.page'
      ? ['organization_seed_sha256', 'privacy_seed_sha256', 'organization_sections', 'organization_anchor_history',
        'privacy_previous_edition', 'show_privacy_previous_edition', 'seller_name', 'seller_inn', 'seller_ogrnip']
      : ['hidden_from_listings'];
    for (const name of additions) {
      const definition = local.attributes[name];
      if (!definition) return false;
      for (const target of [before.attributes, before.__schema__.attributes]) {
        if (Object.hasOwn(target, name)) return false;
        target[name] = structuredClone(definition);
      }
    }
    if (local.config?.metadatas) {
      before.config ??= {};
      before.config.metadatas ??= {};
      for (const [name, metadata] of Object.entries(local.config.metadatas)) before.config.metadatas[name] = structuredClone(metadata);
    }
  }
  for (const uid of ['api::site-document.site-document', 'api::site-document-version.site-document-version']) {
    const local = localByUid.get(uid); const actual = candidate[uid];
    if (!local || !actual) return false;
    const generatedAttributes = {
      ...local.attributes,
      ...systemAttributes,
      localizations: {
        ...systemAttributes.localizations,
        target: uid,
        joinColumn: { ...systemAttributes.localizations.joinColumn, referencedTable: local.collectionName },
      },
    };
    const globalId = local.info.singularName.split('-').map((part) => part[0].toUpperCase() + part.slice(1)).join('');
    const topKeys = ['actions', 'apiName', 'attributes', 'collectionName', 'globalId', 'info', 'kind', 'lifecycles', 'modelName', 'modelType', 'options', 'pluginOptions', 'uid', '__schema__'].sort();
    if (canonicalJson(actual.attributes) !== canonicalJson(generatedAttributes)
      || canonicalJson(actual.__schema__) !== canonicalJson({ ...local, attributes: local.attributes })
      || actual.kind !== local.kind || actual.collectionName !== local.collectionName
      || canonicalJson(actual.info) !== canonicalJson(local.info) || canonicalJson(actual.options) !== canonicalJson(local.options)
      || canonicalJson(actual.pluginOptions) !== canonicalJson(local.pluginOptions)
      || actual.apiName !== local.info.singularName || actual.uid !== uid || actual.modelType !== 'contentType'
      || actual.modelName !== local.info.singularName || actual.globalId !== globalId
      || canonicalJson(Object.keys(actual).sort()) !== canonicalJson(topKeys)
      || Object.keys(actual.actions ?? {}).length !== 0 || Object.keys(actual.lifecycles ?? {}).length !== 0) return false;
    expected[uid] = actual;
  }
  return canonicalJson(expected) === canonicalJson(candidate);
}
function compareCoreStore(sourceDb, candidateDb, differences, receipt, programSchema, { seoTransition = false, occurrenceTransition = false, organizationSeedTransition = false, strapiUpgrade565 = false } = {}) {
  let programSchemaNormalized = false;
  const sourceHasTable = tableNames(sourceDb).includes(CORE_STORE_TABLE);
  const candidateHasTable = tableNames(candidateDb).includes(CORE_STORE_TABLE);
  if (sourceHasTable !== candidateHasTable) {
    differences.push({ table: CORE_STORE_TABLE, kind: 'core-store-table-presence-mismatch' });
    return;
  }
  if (!sourceHasTable) {
    if (strapiUpgrade565) differences.push({ table: CORE_STORE_TABLE, kind: 'strapi-upgrade-core-store-missing' });
    return false;
  }
  const rows = (db) => db.prepare(`SELECT * FROM ${quote(CORE_STORE_TABLE)} ORDER BY key`).all();
  const sourceRows = rows(sourceDb); const candidateRows = rows(candidateDb);
  const toMap = (items, side) => {
    const map = new Map();
    for (const row of items) {
      const identity = json([row.key, row.environment, row.tag]);
      if (typeof row.key !== 'string' || map.has(identity)) {
        differences.push({ table: CORE_STORE_TABLE, kind: `${side}-duplicate-or-invalid-key` });
        continue;
      }
      map.set(identity, row);
    }
    return map;
  };
  const before = toMap(sourceRows, 'source'); const after = toMap(candidateRows, 'candidate');
  const organizationAdditions = new Set(organizationSeedTransition ? [...ORGANIZATION_CORE_CONFIGS.keys()].map((key) => json([key, null, null])) : []);
  const frameworkAdditions = new Set(strapiUpgrade565 ? [
    'core_persisted_tables', 'plugin_content_manager_configuration_content_types::admin::audit-log',
  ].map(key => json([key, null, null])) : []);
  if (strapiUpgrade565) for (const key of ['strapi_content_types_schema',
    'plugin_content_manager_configuration_content_types::plugin::content-releases.release',
    'plugin_content_manager_configuration_content_types::plugin::content-releases.release-action']) {
    const identity = json([key, null, null]);
    if (!before.has(identity) || !after.has(identity))
      differences.push({ table: CORE_STORE_TABLE, kind: 'strapi-upgrade-core-store-missing', keySha256: sha(Buffer.from(key)) });
  }
  const missingOrExtra = [...before.keys()].some((key) => !after.has(key))
    || [...after.keys()].some((key) => !before.has(key) && !organizationAdditions.has(key) && !frameworkAdditions.has(key));
  if (missingOrExtra || after.size !== before.size + organizationAdditions.size + frameworkAdditions.size) {
    differences.push({ table: CORE_STORE_TABLE, kind: 'core-store-key-set-mismatch' });
  }
  const oldIds = new Set(sourceRows.map(row => String(row.id)));
  for (const identity of frameworkAdditions) {
    const row = after.get(identity);
    if (!row || row.type !== 'object' || row.environment !== null || row.tag !== null
        || typeof row.id !== 'bigint' || row.id <= 0n || oldIds.has(String(row.id))
        || sourceRows.some(old => typeof old.id !== 'bigint' || row.id <= old.id)
        || !isStrapi565AddedCoreStoreValue(row.key, row.value))
      differences.push({ table: CORE_STORE_TABLE, kind: 'core-store-structure-mismatch', keySha256: sha(Buffer.from(row?.key ?? 'strapi-config')) });
  }
  for (const identity of organizationAdditions) {
    const row = after.get(identity);
    if (!row || !validOrganizationCoreConfiguration(row.key, row.value)) {
      differences.push({ table: CORE_STORE_TABLE, kind: 'core-store-structure-mismatch', keySha256: sha(Buffer.from(row?.key ?? 'organization-config')) });
    }
  }
  for (const [identity, sourceRow] of before) {
    const key = sourceRow.key;
    const candidateRow = after.get(identity);
    if (!candidateRow) continue;
    const sourceMetadata = { ...sourceRow }; const candidateMetadata = { ...candidateRow };
    delete sourceMetadata.value; delete candidateMetadata.value;
    if (canonicalJson(sourceMetadata) !== canonicalJson(candidateMetadata)) {
      differences.push({ table: CORE_STORE_TABLE, kind: 'core-store-row-metadata-changed', keySha256: sha(Buffer.from(key)) });
    }
    const occurrenceKey = occurrenceTransition && ['strapi_content_types_schema', 'plugin_content_manager_configuration_content_types::api::schedule-entry.schedule-entry'].includes(key);
    const frameworkKey = strapiUpgrade565 && ['strapi_content_types_schema',
      'plugin_content_manager_configuration_content_types::plugin::content-releases.release',
      'plugin_content_manager_configuration_content_types::plugin::content-releases.release-action'].includes(key);
    if (sourceRow.value === candidateRow.value && frameworkKey) {
      differences.push({ table: CORE_STORE_TABLE, kind: 'strapi-upgrade-core-store-unchanged', keySha256: sha(Buffer.from(key)) });
      continue;
    }
    if (sourceRow.value === candidateRow.value && !occurrenceKey) {
      if (key === SEO_COMPONENT_CONFIG_KEY && seoTransition) {
        const expected = expectedCoreStoreValue(key, sourceRow.value, programSchema, occurrenceTransition, organizationSeedTransition);
        let current;
        try { current = JSON.parse(candidateRow.value); } catch { current = null; }
        if (!expected || !current || canonicalJson(expected) !== canonicalJson(current)) {
          differences.push({ table: CORE_STORE_TABLE, kind: 'core-store-structure-mismatch', keySha256: sha(Buffer.from(key)) });
        }
      }
      continue;
    }
    const normalized565 = strapiUpgrade565 ? normalizeStrapi565CoreStore(key, sourceRow.value, candidateRow.value) : null;
    if (frameworkKey && !normalized565) {
      differences.push({ table: CORE_STORE_TABLE, kind: 'strapi-upgrade-core-store-invalid', keySha256: sha(Buffer.from(key)) });
      continue;
    }
    if (strapiUpgrade565 && key.startsWith('plugin_content_manager_configuration_content_types::plugin::content-releases.')) {
      let beforeValue, normalizedValue;
      try { beforeValue = JSON.parse(sourceRow.value); normalizedValue = JSON.parse(normalized565); } catch { /* fail closed */ }
      if (!normalized565 || canonicalJson(beforeValue) !== canonicalJson(normalizedValue))
        differences.push({ table: CORE_STORE_TABLE, kind: 'core-store-structure-mismatch', keySha256: sha(Buffer.from(key)) });
      continue;
    }
    if (key === SEO_COMPONENT_CONFIG_KEY && !seoTransition) {
      differences.push({ table: CORE_STORE_TABLE, kind: 'core-store-structure-mismatch', keySha256: sha(Buffer.from(key)) });
      continue;
    }
    if (!CORE_STORE_KEYS.has(key)) {
      differences.push({ table: CORE_STORE_TABLE, kind: 'core-store-unexpected-change', keySha256: sha(Buffer.from(key)) });
      continue;
    }
    if (key === UPLOAD_METRICS_KEY) {
      if (!allowedUploadMetricsScheduleRefresh(sourceRow.value, candidateRow.value, receipt)) {
        differences.push({ table: CORE_STORE_TABLE, kind: 'core-store-structure-mismatch', keySha256: sha(Buffer.from(key)) });
      }
      continue;
    }
    if (key === 'strapi_content_types_schema' && organizationSeedTransition) {
      if (!organizationContentTypesSchemaMatches(sourceRow.value, normalized565 ?? candidateRow.value, programSchema, occurrenceTransition)) {
        differences.push({ table: CORE_STORE_TABLE, kind: 'core-store-structure-mismatch', keySha256: sha(Buffer.from(key)) });
      }
      continue;
    }
    const expected = expectedCoreStoreValue(key, sourceRow.value, programSchema, occurrenceTransition, organizationSeedTransition);
    let candidateValue;
    try { candidateValue = JSON.parse(normalized565 ?? candidateRow.value); } catch { candidateValue = null; }
    let matches = Boolean(expected && candidateValue && canonicalJson(expected) === canonicalJson(candidateValue));
    if (!matches && key === COURSE_GROUP_CONFIG_KEY && candidateValue) {
      let original;
      try { original = JSON.parse(sourceRow.value); } catch { original = null; }
      if (original?.metadatas && !Object.hasOwn(original.metadatas, 'editor_label')) {
        const withoutAddition = overlayProgramEditorConfiguration(original, false);
        matches = Boolean(withoutAddition && canonicalJson(withoutAddition) === canonicalJson(candidateValue));
      }
    }
    if (!matches) {
      differences.push({ table: CORE_STORE_TABLE, kind: 'core-store-structure-mismatch', keySha256: sha(Buffer.from(key)) });
    } else if (key === 'strapi_content_types_schema' && programSchema?.attributes?.slug?.required === false) {
      const beforeSchema = JSON.parse(sourceRow.value)['api::course-group.course-group'];
      const afterSchema = candidateValue['api::course-group.course-group'];
      programSchemaNormalized = beforeSchema?.attributes?.slug?.required === true
        && beforeSchema?.__schema__?.attributes?.slug?.required === true
        && afterSchema?.attributes?.slug?.required === false
        && afterSchema?.__schema__?.attributes?.slug?.required === false;
    }
  }
  return programSchemaNormalized;
}
function validateSchemaHistory(sourceDb, candidateDb, candidateSchema, differences, occurrenceTransition, transforms) {
  if (!tableNames(sourceDb).includes('strapi_database_schema') || !tableNames(candidateDb).includes('strapi_database_schema')) return false;
  const readRows = (db) => db.prepare('SELECT * FROM strapi_database_schema ORDER BY id').all();
  const sourceRows = readRows(sourceDb); const candidateRows = readRows(candidateDb);
  if (json(sourceRows.map(valueKey)) === json(candidateRows.map(valueKey))) return false;
  try {
    for (const [side, rows] of [['source', sourceRows], ['candidate', candidateRows]]) {
      if (rows.length !== 1 || json(Object.keys(rows[0]).sort()) !== json(['hash', 'id', 'schema', 'time'])) {
        throw new Error(`${side} row must contain exactly id, schema, time, and hash`);
      }
      for (const field of ['id', 'time']) {
        const value = rows[0][field];
        if (!((typeof value === 'bigint' && value >= 0n) || (Number.isSafeInteger(value) && value >= 0))) throw new Error(`${side} ${field} is not a safe SQLite integer`);
      }
    }
    const actualColumns = Object.fromEntries(Object.entries(candidateSchema).map(([table, columns]) => [table, columns]));
    const expectedColumns = {
      ...(occurrenceTransition && Object.fromEntries(OCCURRENCE_COLUMNS.map(name => [`schedule_entries.${name}`,
        { name, type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false }]))),
      'promotions.type': { name: 'type', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false },
      'schedule_entries.is_event_collection': { name: 'is_event_collection', type: 'boolean', args: [], defaultTo: null, notNullable: false, unsigned: false },
      ...Object.fromEntries(Object.keys(CONTACT_PHONES).map(name => [`pages.${name}`,
        { name, type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false }])),
      'pages.student_document_form_url': { name: 'student_document_form_url', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false },
      'course_groups.editor_label': { name: 'editor_label', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false },
      'components_shared_seos.og_title': { name: 'og_title', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false },
      'components_shared_seos.og_description': { name: 'og_description', type: 'text', args: ['longtext'], defaultTo: null, notNullable: false, unsigned: false },
    };
    if (transforms.strapiUpgrade565) for (const [table, columns] of Object.entries(STRAPI_565_COLUMNS))
      for (const [name, [, type]] of Object.entries(columns)) expectedColumns[`${table}.${name}`] =
        { name, type, args: [], defaultTo: null, notNullable: false, unsigned: false };
    if (transforms.organizationSeed) {
      expectedColumns['teachers.hidden_from_listings'] = { name: 'hidden_from_listings', type: 'boolean', args: [], defaultTo: null, notNullable: false, unsigned: false };
      for (const column of ORGANIZATION_SEED_PAGE_COLUMNS) expectedColumns[`pages.${column.name}`] = {
        name: column.name, type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false,
      };
    }
    if (transforms.bookSeller) {
      for (const column of BOOK_PAGE_SUCCESSOR_ADDITIONS) expectedColumns[`pages.${column.name}`] = {
        name: column.name,
        type: column.type === 'varchar(255)' ? 'string' : column.name === 'organization_anchor_history' ? 'jsonb' : column.type,
        args: [], defaultTo: null, notNullable: false, unsigned: false,
      };
    }
    validateSchemaSnapshot({
      sourceRows, candidateRows, actualColumns,
      expectedColumns,
      allowedAddedTables: [...(transforms.organizationSeed?.schemaContract.addedTables ?? []),
        ...(transforms.strapiUpgrade565 ? [...STRAPI_565_TABLE_DDL_HASHES.keys()] : [])],
    });
    return true;
  } catch {
    differences.push({ table: 'strapi_database_schema', kind: 'schema-snapshot-mismatch' });
    return false;
  }
}
function allowRunnerRows(sourceDb, candidateDb, plan, receipt, transforms, differences) {
  const candidateTables = new Set(tableNames(candidateDb));
  let missingRunnerTable = false;
  for (const [table, expected] of Object.entries(RUNNER_SCHEMAS)) {
    if (!candidateTables.has(table)) { differences.push({ table, kind: 'required-runner-table-missing' }); missingRunnerTable = true; continue; }
    const columns = candidateDb.prepare(`PRAGMA table_info(${quote(table)})`).all().map(({ name }) => name);
    if (json(columns) !== json(expected)) differences.push({ table, kind: 'unexpected-runner-schema', schemaSha256: sha(Buffer.from(json(columns))) });
  }
  if (missingRunnerTable) return { lineageCount: 0, operationCount: 0, ledgerCount: 0 };
  const lineage = candidateDb.prepare('SELECT * FROM ikpk_migration_lineage ORDER BY singleton').all();
  const operations = candidateDb.prepare('SELECT * FROM ikpk_migration_operations ORDER BY operation_id').all();
  const ledger = candidateDb.prepare('SELECT * FROM ikpk_data_migration_history ORDER BY step_id').all();
  const sourceHas = (table) => tableNames(sourceDb).includes(table);
  const sourceLineage = sourceHas('ikpk_migration_lineage') ? sourceDb.prepare('SELECT * FROM ikpk_migration_lineage ORDER BY singleton').all() : [];
  const sourceOperations = sourceHas('ikpk_migration_operations') ? sourceDb.prepare('SELECT * FROM ikpk_migration_operations ORDER BY operation_id').all() : [];
  const sourceLedger = sourceHas('ikpk_data_migration_history') ? sourceDb.prepare('SELECT * FROM ikpk_data_migration_history ORDER BY step_id').all() : [];
  const currentOperation = operations.find((row) => row.operation_id === receipt.operationId);
  compareInheritedRows('ikpk_migration_lineage', sourceLineage, lineage, (row) => String(row.singleton),
    (row) => sourceLineage.length === 0 && Number(row.singleton) === 1 && row.lineage_id === currentOperation?.lineage_id
      && HASH.test(row.lineage_id ?? '') && HASH.test(row.source_snapshot_sha256 ?? '') && HASH.test(row.source_schema_sha256 ?? ''), differences);
  compareInheritedRows('ikpk_migration_operations', sourceOperations, operations, (row) => row.operation_id,
    (row) => row.operation_id === receipt.operationId
      && row.lineage_id === lineage[0]?.lineage_id
      && row.source_snapshot_sha256 === receipt.source.snapshotSha256
      && row.source_schema_sha256 === receipt.source.schemaFingerprint, differences);
  const expectedStepIds = new Set(plan.steps.filter(({ kind }) => kind === 'data').map(({ id }) => id));
  compareInheritedRows('ikpk_data_migration_history', sourceLedger, ledger, (row) => `${row.lineage_id}\0${row.step_id}`,
    (row) => expectedStepIds.has(row.step_id) && row.operation_id === receipt.operationId
      && plan.steps.some(({ id, sha256, kind }) => kind === 'data' && id === row.step_id && sha256 === row.payload_sha256), differences);
  if (lineage.length !== 1 || Number(lineage[0]?.singleton) !== 1 || !HASH.test(lineage[0]?.lineage_id ?? '')
    || !HASH.test(lineage[0]?.source_snapshot_sha256 ?? '')
    || !HASH.test(lineage[0]?.source_schema_sha256 ?? '')) differences.push({ table: 'ikpk_migration_lineage', kind: 'lineage-binding-mismatch' });
  if (!operations.some((row) => row.operation_id === receipt.operationId
    && row.lineage_id === lineage[0]?.lineage_id
    && row.source_snapshot_sha256 === receipt.source.snapshotSha256
    && row.source_schema_sha256 === receipt.source.schemaFingerprint)) differences.push({ table: 'ikpk_migration_operations', kind: 'operation-binding-mismatch' });
  const expectedDataSteps = plan.steps.filter(({ kind }) => kind === 'data');
  const inheritedOptionalSteps = sourceLedger.filter((row) => OPTIONAL_INHERITED_DATA_STEPS.has(row.step_id)
    && !expectedStepIds.has(row.step_id));
  if (ledger.length !== expectedDataSteps.length + inheritedOptionalSteps.length) {
    differences.push({ table: 'ikpk_data_migration_history', kind: 'ledger-step-set-mismatch' });
  }
  for (const step of expectedDataSteps) {
    const row = ledger.find(({ step_id }) => step_id === step.id);
    const legacyBookSeller = step.id === 'book-seller-page-v1' && step.phase === 'after-sync' && step.kind === 'data'
      && step.handler === 'book-seller' && step.path === 'data-steps/book-seller.mjs'
      && row?.step_id === 'book-seller-page-v1' && LEGACY_BOOK_SELLER_SHAS.has(row.payload_sha256)
      && row.operation_id !== receipt.operationId && sourceLedger.some(old => old.step_id === row.step_id && json(valueKey(old)) === json(valueKey(row)));
    if (!row || (row.payload_sha256 !== step.sha256 && !legacyBookSeller) || !operations.some(({ operation_id }) => operation_id === row.operation_id)) {
      differences.push({ table: 'ikpk_data_migration_history', kind: 'ledger-step-mismatch', stepId: step.id });
      continue;
    }
    let result;
    try { result = JSON.parse(row.result_json); } catch { result = null; }
    const expectedResult = step.handler === 'site-phones' ? { updatedRows: transforms.sitePhones.updatedRows }
      : step.handler === 'student-document-form' ? { updatedRows: transforms.studentDocumentForm.updatedRows }
      : step.handler === 'occurrence-start-time' ? { updatedRows: 192 }
      : step.handler === 'book-seller' ? { createdPages: transforms.bookSeller.pending ? 2 : 0,
        createdSeoComponents: transforms.bookSeller.pending ? 2 : 0, createdPageLinks: transforms.bookSeller.pending ? 2 : 0 }
      : step.handler === 'book-seller-normalize' && transforms.bookSellerNormalization ? transforms.bookSellerNormalization.result
      : step.handler === 'classification' && transforms.classification
      ? { updatedRows: transforms.classification.changes.reduce((sum, person) => sum + person.rows.length, 0), noops: transforms.classification.noops.length }
      : step.handler === 'normalize-documents-state' && transforms.documentsState
        ? { updatedRows: transforms.documentsState.candidateRows.length, logicalDocuments: transforms.documentsState.logicalDocuments }
        : step.handler === 'organization-content-seed' && transforms.organizationSeed && receipt.organizationSeed?.effects
          ? { ...receipt.organizationSeed.effects, operationId: receipt.operationId,
            seedManifestSha256: transforms.organizationSeed.seedSha256,
            evidence: transforms.organizationSeed.evidence, documents: transforms.organizationSeed.documents }
        : null;
    const encodeResult = step.handler === 'organization-content-seed' ? canonicalJson
      : step.handler === 'book-seller-normalize' ? canonicalBookSellerNormalizationResult : json;
    const matchesExpectedResult = encodeResult(result) === encodeResult(expectedResult);
    const validHistoricalResult = step.handler === 'occurrence-start-time' ? matchesExpectedResult
      : step.handler === 'site-phones' || step.handler === 'student-document-form' ? Number.isInteger(result?.updatedRows) && result.updatedRows >= 0 && result.updatedRows <= 2
      : step.handler === 'classification'
      ? Number.isSafeInteger(result?.updatedRows) && result.updatedRows >= 0 && Number.isSafeInteger(result?.noops) && result.noops >= 0
        && result.updatedRows + result.noops <= 24
      : step.handler === 'normalize-documents-state'
        ? Number.isSafeInteger(result?.updatedRows) && result.updatedRows >= 0 && Number.isSafeInteger(result?.logicalDocuments) && result.logicalDocuments >= 0
        : step.handler === 'organization-content-seed' || step.handler === 'book-seller-normalize'
          ? matchesExpectedResult
      : step.handler === 'book-seller'
          ? Number(result?.createdPages) === 0 && Number(result?.createdSeoComponents) === 0 && Number(result?.createdPageLinks) === 0
            || Number(result?.createdPages) === 2 && Number(result?.createdSeoComponents) === 2 && Number(result?.createdPageLinks) === 2
          : false;
    const inheritedSeminar = receipt.inheritedCohort && ['content-admin-permissions', 'reviewed-schedule', 'reviewed-documents', 'reviewed-content'].includes(step.handler)
      && row.operation_id !== receipt.operationId && sourceLedger.some(old => json(valueKey(old)) === json(valueKey(row)));
    if (!inheritedSeminar && (!expectedResult || (row.operation_id === receipt.operationId ? !matchesExpectedResult : !validHistoricalResult))) {
      differences.push({ table: 'ikpk_data_migration_history', kind: 'ledger-result-mismatch', stepId: step.id });
    }
  }
  const sourceTables = new Set(tableNames(sourceDb));
  const candidateNames = tableNames(candidateDb);
  for (const table of candidateNames) {
    if (RUNNER_TABLES.has(table) || sourceTables.has(table)) continue;
    if (table === 'strapi_migrations') continue;
    if (transforms.organizationSeed?.schemaContract.addedTables.includes(table)) continue;
    if (transforms.strapiUpgrade565 && STRAPI_565_TABLE_DDL_HASHES.has(table)) continue;
    differences.push({ table, kind: 'unknown-table-added' });
  }
  for (const table of sourceTables) {
    if (RUNNER_TABLES.has(table) && !candidateTables.has(table)) differences.push({ table, kind: 'unknown-table-removed' });
  }
  return { lineageCount: lineage.length, operationCount: operations.length, ledgerCount: ledger.length };
}
function compareNativeHistory(sourceDb, candidateDb, nativeSteps, differences) {
  if (!tableNames(candidateDb).includes('strapi_migrations')) {
    if (nativeSteps.length) differences.push({ table: 'strapi_migrations', kind: 'native-history-missing' });
    return;
  }
  const nativeColumns = (db) => db.prepare('PRAGMA table_info("strapi_migrations")').all()
    .map(({ name, type, notnull, dflt_value, pk }) => ({ name, type, notnull: Number(notnull), defaultValue: dflt_value, pk: Number(pk) }));
  const expectedColumns = [
    { name: 'id', type: 'INTEGER', notnull: 1, defaultValue: null, pk: 1 },
    { name: 'name', type: 'varchar(255)', notnull: 0, defaultValue: null, pk: 0 },
    { name: 'time', type: 'datetime', notnull: 0, defaultValue: null, pk: 0 },
  ];
  const sourceHasHistory = tableNames(sourceDb).includes('strapi_migrations');
  if (json(nativeColumns(candidateDb)) !== json(expectedColumns)
    || (sourceHasHistory && json(nativeColumns(sourceDb)) !== json(expectedColumns))) {
    differences.push({ table: 'strapi_migrations', kind: 'unsupported-native-history-schema', schemaSha256: sha(Buffer.from(json(nativeColumns(candidateDb)))) }); return;
  }
  const sourceRows = sourceHasHistory ? sourceDb.prepare('SELECT id, name, time FROM strapi_migrations ORDER BY id').all() : [];
  const candidateRows = candidateDb.prepare('SELECT id, name, time FROM strapi_migrations ORDER BY id').all();
  const sourceIds = new Set(sourceRows.map(({ id }) => String(id)));
  const additions = candidateRows.filter(({ id }) => !sourceIds.has(String(id)));
  if (json(additions.map(({ name }) => name).sort()) !== json([...nativeSteps].sort())) {
    differences.push({ table: 'strapi_migrations', kind: 'native-history-addition-mismatch', addedCount: additions.length });
  }
  const candidateById = new Map(candidateRows.map((row) => [String(row.id), row]));
  for (const row of sourceRows) if (json(valueKey(row)) !== json(valueKey(candidateById.get(String(row.id))))) {
    differences.push({ table: 'strapi_migrations', kind: 'existing-history-changed', keySha256: sha(Buffer.from(String(row.id))) });
  }
}

/**
 * Compare a pristine source with its fully prepared candidate. The returned report
 * is private operator evidence: it contains only hashes, counts, and table names.
 */
export function auditMigration({ sourceDbPath, candidateDbPath, plan, receipt, organizationSeed, privateDocumentsDirectory, allowPlanProgramSchema = false }) {
  if (!plan || !Array.isArray(plan.steps) || !HASH.test(plan.planSha256 ?? '')) throw new Error('audit requires a resolved migration plan with planSha256 and steps');
  if (typeof plan.manifestPath !== 'string' || sha(readFileSync(plan.manifestPath)) !== plan.planSha256) throw new Error('migration plan bytes do not match the resolved plan hash');
  const manifest = JSON.parse(readFileSync(plan.manifestPath, 'utf8'));
  let programSchema;
  const schemaRelative = 'src/api/course-group/content-types/course-group/schema.json';
  const entries = manifest.integrity?.files?.filter((entry) => entry.path === schemaRelative) ?? [];
  if (allowPlanProgramSchema && plan.root && entries.length === 1 && HASH.test(entries[0].sha256 ?? '')) {
    const schemaPath = join(plan.root, schemaRelative);
    try {
      const info = lstatSync(schemaPath);
      const bytes = readFileSync(schemaPath);
      if (info.isFile() && !info.isSymbolicLink() && realpathSync(schemaPath) === join(realpathSync(plan.root), schemaRelative)
          && sha(bytes) === entries[0].sha256) programSchema = JSON.parse(bytes);
    } catch { /* An unverified schema cannot authorize the exception. */ }
  }
  const identity = ({ id, phase, kind, handler, path, sha256 }) => [id, phase, kind, handler ?? null, path, sha256];
  const optionalSeed = (manifest.steps ?? []).find(step => step.id === 'organization-content-seed-v1'
    && step.kind === 'data' && step.handler === 'organization-content-seed'
    && step.path === 'data-steps/organization-content-seed.json');
  const manifestSteps = !receipt.organizationSeed?.binding && optionalSeed
    ? manifest.steps.filter(step => !['organization-content-seed', 'book-seller-normalize'].includes(step.handler)) : manifest.steps;
  const exactSteps=json(plan.steps.map(identity))===json(manifestSteps?.map(identity));
  const manifestVersions=(manifest.steps??[]).filter(step=>step.handler==='reviewed-schedule');
  const resolvedVersions=plan.steps.filter(step=>step.handler==='reviewed-schedule');
  const occurrencePair=manifestVersions.length===2 &&
    new Set(manifestVersions.map(step=>step.id)).size===2 &&
    manifestVersions.some(step=>step.id==='seminar-occurrence-model-v1') &&
    manifestVersions.some(step=>step.id==='seminar-occurrence-model-v2');
  const selectedOccurrence=resolvedVersions.length===1 && manifestVersions.some(step=>json(identity(step))===json(identity(resolvedVersions[0])));
  const sameOtherSteps=json(plan.steps.filter(step=>step.handler!=='reviewed-schedule').map(identity))===
    json(manifestSteps?.filter(step=>step.handler!=='reviewed-schedule').map(identity));
  if (!exactSteps && !(occurrencePair && selectedOccurrence && sameOtherSteps)) throw new Error('resolved plan steps differ from the hash-bound manifest');
  if (json(receipt?.steps?.map(identity)) !== json(plan.steps.map(identity))) throw new Error('receipt steps differ from the hash-bound plan');
  if (!receipt || receipt.sourceDbPath !== sourceDbPath || receipt.candidateDbPath !== candidateDbPath) throw new Error('audit paths do not match the durable operation receipt');
  if (receipt.planSha256 !== plan.planSha256) throw new Error('audit plan hash does not match the durable operation receipt');
  if (!HASH.test(receipt.source?.sourceFileFingerprint ?? '') || !HASH.test(receipt.candidatePostMigrationFileFingerprint ?? '')) throw new Error('audit receipt is missing source or candidate file fingerprint');
  const sourceFingerprint = sourceFileFingerprint(sourceDbPath);
  const candidateFingerprint = sourceFileFingerprint(candidateDbPath);
  const sourceSha256 = sha(readFileSync(sourceDbPath));
  const candidateSha256 = sha(readFileSync(candidateDbPath));
  if (sourceFingerprint !== receipt.source.sourceFileFingerprint) throw new Error('source SQLite files differ from the receipt binding');
  if (candidateFingerprint !== receipt.candidatePostMigrationFileFingerprint) throw new Error('candidate SQLite files differ from the receipt binding');
  if (receipt.candidatePostMigrationSha256 !== candidateSha256) throw new Error('candidate main-file hash differs from the receipt binding');

  const source = dbOpen(sourceDbPath); const candidate = dbOpen(candidateDbPath);
  try {
    const sourceSchema = schema(source); const candidateSchema = schema(candidate);
    const transforms = deriveKnownTransforms(source, plan, receipt, organizationSeed);
    transforms.strapiUpgrade565 = receipt.source?.strapiVersion === '5.51.2'
      && manifest.transition?.targetVersion === '5.65.0'
      && json(manifest.transition?.sourceVersions) === json(['5.51.2', '5.65.0'])
      && json(plan.transition) === json(manifest.transition);
    const differences = [];
    const occurrenceTransition = Boolean(transforms.occurrence?.addingColumns);
    const acceptedSchemaSnapshot = validateSchemaHistory(source, candidate, candidateSchema, differences, occurrenceTransition, transforms);
    if (transforms.organizationSeed) auditOrganizationSeedSchema(source, candidate, candidateSchema,
      transforms.organizationSeed.schemaContract, differences);
    if (occurrenceTransition && sourceSchema.strapi_database_schema && !acceptedSchemaSnapshot) {
      differences.push({ table: 'strapi_database_schema', kind: 'occurrence-schema-snapshot-missing' });
    }
    if (transforms.strapiUpgrade565 && !acceptedSchemaSnapshot) {
      differences.push({ table: 'strapi_database_schema', kind: 'strapi-upgrade-schema-snapshot-missing' });
    }
    const hasOgColumns = schema => BOOK_SEED_SEO_ADDITIONS.every(name => {
      const column = schema.components_shared_seos?.find(item => item.name === name);
      return column?.notnull === 0 && column.defaultValue === null && column.pk === 0
        && column.type === (name === 'og_title' ? 'varchar(255)' : 'TEXT');
    });
    const physicalOgAdditions = hasOgColumns(candidateSchema);
    const acceptedOgColumns = physicalOgAdditions
      && (hasOgColumns(sourceSchema) || acceptedSchemaSnapshot || !tableNames(source).includes('strapi_database_schema'));
    const sourceMissingOgColumns = ['og_title', 'og_description'].every((name) =>
      !sourceSchema.components_shared_seos?.some((column) => column.name === name));
    const seoOrderFallback = acceptedSchemaSnapshot && sourceMissingOgColumns && physicalOgAdditions;
    const seoTransition = seoOrderFallback;
    if (transforms.bookSeller) {
      for (const [table, originalExpected] of Object.entries(BOOK_SEED_COLUMNS)) {
        const expected = table === 'components_shared_seos' && acceptedOgColumns
          ? [...originalExpected, ...BOOK_SEED_SEO_ADDITIONS.filter((name) => candidateSchema[table]?.some((column) => column.name === name))]
          : originalExpected;
        const columns = candidate.prepare(`PRAGMA table_xinfo(${quote(table)})`).all();
        const actual = columns.map(({ name }) => name);
        const supportedSchemas = [expected];
        if (table === 'pages') {
          const successor = [...expected, ...BOOK_PAGE_SUCCESSOR_ADDITIONS.map(({ name }) => name)];
          supportedSchemas.push(successor);
          const organizationSuccessor = [...successor, ...ORGANIZATION_SEED_PAGE_COLUMNS.map(({ name }) => name)];
          const sourcePageColumns = source.prepare(`PRAGMA table_xinfo(${quote(table)})`).all();
          const sourceHasExactOrganizationSuccessor = exactColumnSet(sourcePageColumns.map(({ name }) => name), organizationSuccessor)
            && sourcePageColumns.every(({ hidden }) => Number(hidden) === 0);
          if (transforms.organizationSeed || sourceHasExactOrganizationSuccessor) {
            supportedSchemas.push(organizationSuccessor);
          }
        }
        if (!supportedSchemas.some((schemaColumns) => exactColumnSet(actual, schemaColumns))
            || columns.some(({ hidden }) => Number(hidden) !== 0)) {
          differences.push({ table, kind: 'book-page-schema-mismatch', schemaSha256: sha(Buffer.from(json(actual))) });
        }
      }
    }
    const sourceIntegrity = integrity(source); const candidateIntegrity = integrity(candidate);
    if (sourceIntegrity.integrityCheck.length !== 1 || sourceIntegrity.integrityCheck[0] !== 'ok' || sourceIntegrity.foreignKeyViolations) differences.push({ table: '*', kind: 'source-integrity-failed' });
    if (candidateIntegrity.integrityCheck.length !== 1 || candidateIntegrity.integrityCheck[0] !== 'ok' || candidateIntegrity.foreignKeyViolations) differences.push({ table: '*', kind: 'candidate-integrity-failed' });
    if (transforms.organizationSeed) {
      transforms.organizationSeed.postimage = auditOrganizationSeedPostimage(source, candidate, organizationSeed,
        transforms.organizationSeed, privateDocumentsDirectory, differences);
    }
    if (transforms.strapiUpgrade565) {
      for (const table of STRAPI_565_TABLE_DDL_HASHES.keys()) {
        if (sourceSchema[table] || !candidateSchema[table])
          differences.push({ table, kind: 'strapi-upgrade-table-missing' });
      }
      for (const table of [...Object.keys(STRAPI_565_COLUMNS), 'strapi_migrations_internal']) {
        if (!sourceSchema[table] || !candidateSchema[table])
          differences.push({ table, kind: 'strapi-upgrade-source-table-missing' });
      }
    }
    const tableSet = new Set([...Object.keys(sourceSchema), ...Object.keys(candidateSchema)]);
    for (const table of tableSet) {
      if (RUNNER_TABLES.has(table) || table === 'strapi_migrations') continue;
      const before = sourceSchema[table]; const after = candidateSchema[table];
      if (!before || !after) {
        if (!before && after && transforms.strapiUpgrade565 && STRAPI_565_TABLE_DDL_HASHES.has(table)) {
          const rel = relationalSchema(candidate, table);
          if (sha(Buffer.from(json(rel.definitions))) !== STRAPI_565_TABLE_DDL_HASHES.get(table)
              || candidate.prepare(`SELECT COUNT(*) AS n FROM ${quote(table)}`).get().n !== 0n) {
            differences.push({ table, kind: 'strapi-upgrade-table-mismatch' });
          }
          continue;
        }
        if (!before && after && transforms.organizationSeed?.schemaContract.addedTables.includes(table)) continue;
        differences.push({ table, kind: before ? 'table-removed' : 'table-added' }); continue;
      }
      const expected = expectedColumns(before, table, transforms);
      if (transforms.strapiUpgrade565) for (const name of Object.keys(STRAPI_565_COLUMNS[table] ?? {})) {
        if (before.some(column => column.name === name))
          differences.push({ table, kind: 'strapi-upgrade-preexisting-column', column: name });
      }
      const frameworkAdditions = transforms.strapiUpgrade565
        ? Object.entries(STRAPI_565_COLUMNS[table] ?? {}).filter(([name]) => !before.some(column => column.name === name))
          .map(([name, [type]]) => ({ name, type, notnull: 0, defaultValue: null, pk: 0 })) : [];
      expected.push(...frameworkAdditions);
      const phoneAdditions = table === 'pages' && transforms.sitePhones
        ? Object.keys(CONTACT_PHONES).filter(name => !before.some(column => column.name === name))
          .map(name => ({ name, type: 'varchar(255)' })) : [];
      for (const column of phoneAdditions) expected.push({ ...column, notnull: 0, defaultValue: null, pk: 0 });
      const formAddition = table === 'pages' && transforms.studentDocumentForm
        && !before.some(({ name }) => name === STUDENT_FORM_FIELD)
        ? { name: STUDENT_FORM_FIELD, type: 'varchar(255)' } : null;
      const organizationSeedAdditions = table === 'pages' && transforms.organizationSeed
        ? ORGANIZATION_SEED_PAGE_COLUMNS.filter(({ name }) => !before.some((column) => column.name === name)
          && after.some((column) => column.name === name)) : [];
      expected.push(...organizationSeedAdditions.filter(({ name }) => !expected.some(column => column.name === name))
        .map(column => ({ ...column, notnull: 0, defaultValue: null, pk: 0 })));
      const bookPageAdditions = table === 'pages' && transforms.bookSeller
        ? BOOK_PAGE_SUCCESSOR_ADDITIONS.filter(({ name }) => !before.some((column) => column.name === name)
          && after.some((column) => column.name === name)) : [];
      expected.push(...bookPageAdditions.map((column) => ({ ...column, notnull: 0, defaultValue: column.defaultValue ?? null, pk: 0 })));
      const occurrenceColumns = table === 'schedule_entries' && transforms.occurrence?.addingColumns
        ? OCCURRENCE_COLUMNS.map(name => ({ name, type: 'varchar(255)' })) : [];
      expected.push(...occurrenceColumns.map(column => ({ ...column, notnull: 0, defaultValue: null, pk: 0 })));
      const addition = CURRENT_CONTENT_ADDITIONS[table];
      const sourceHasAddition = addition && before.some(({ name }) => name === addition.name);
      const candidateHasAddition = addition && after.some(({ name }) => name === addition.name);
      const acceptedAddition = Boolean(addition && !sourceHasAddition && candidateHasAddition);
      const acceptedOgAddition = table === 'components_shared_seos' && acceptedOgColumns
        ? BOOK_SEED_SEO_ADDITIONS.filter((name) => !before.some((column) => column.name === name)
          && after.some((column) => column.name === name)).map((name) => ({ name, type: name === 'og_title' ? 'varchar(255)' : 'TEXT' }))
        : [];
      expected.push(...acceptedOgAddition.map((column) => ({ ...column, notnull: 0, defaultValue: null, pk: 0 })));
      if (acceptedAddition) expected.push({ name: addition.name, type: addition.type, notnull: 0, defaultValue: null, pk: 0 });
      const hasDocumentsState = table === 'seminars' && transforms.documentsState && !expected.some(({ name }) => name === 'documents_state');
      if (hasDocumentsState) expected.push({ name: 'documents_state', type: 'TEXT', notnull: 0, defaultValue: null, pk: 0 });
      const expectedNames = expected.map(({ name }) => name).sort(); const actualNames = after.map(({ name }) => name).sort();
      if (json(expectedNames) !== json(actualNames)) {
        differences.push({ table, kind: 'column-set-mismatch', sourceColumns: expectedNames, candidateColumns: actualNames });
        continue;
      }
      for (const column of expected) {
        const found = after.find(({ name }) => name === column.name);
        if (!found || found.type !== column.type || found.pk !== column.pk || found.notnull !== column.notnull || found.defaultValue !== column.defaultValue) {
          differences.push({ table, kind: 'column-definition-mismatch', column: column.name });
        }
      }
      const beforeRelations = normalizeRelationalSchema(relationalSchema(source, table), table, transforms);
      let afterRelations = relationalSchema(candidate, table);
      for (const column of [...phoneAdditions, ...occurrenceColumns, ...frameworkAdditions]) {
        afterRelations.definitions = afterRelations.definitions.map(item => normalizeAddedTableDefinition(item, table, column));
      }
      for (const column of organizationSeedAdditions) afterRelations.definitions = afterRelations.definitions
        .map(item => normalizeAddedTableDefinition(item, table, column));
      if (formAddition) afterRelations.definitions = afterRelations.definitions
        .map(item => normalizeAddedTableDefinition(item, table, formAddition));
      for (const column of bookPageAdditions) afterRelations.definitions = afterRelations.definitions
        .map((item) => normalizeAddedTableDefinition(item, table, column));
      if (acceptedAddition) afterRelations = {
        ...afterRelations,
        definitions: afterRelations.definitions.map((item) => normalizeAddedTableDefinition(item, table, addition)),
      };
      for (const column of acceptedOgAddition) {
        afterRelations = { ...afterRelations,
          definitions: afterRelations.definitions.map((item) => normalizeAddedTableDefinition(item, table, column)) };
      }
      if (json(beforeRelations) !== json(afterRelations)) differences.push({ table, kind: 'relation-schema-mismatch', sourceSha256: sha(Buffer.from(json(beforeRelations))), candidateSha256: sha(Buffer.from(json(afterRelations))) });
      for (const column of frameworkAdditions) {
        if (candidate.prepare(`SELECT COUNT(*) AS n FROM ${quote(table)} WHERE ${quote(column.name)} IS NOT NULL`).get().n !== 0n)
          differences.push({ table, kind: 'strapi-upgrade-column-not-null', column: column.name });
      }
      if (acceptedAddition && table === 'course_groups') acceptProgramEditorLabels(candidate, differences);
      else if (acceptedAddition && table === 'teachers' && transforms.organizationSeed) {
        // The narrow seed transaction initializes only NULL visibility values; row comparison above verifies every field.
      }
      else if (acceptedAddition) {
        const nonNull = candidate.prepare(`SELECT COUNT(*) AS count FROM ${quote(table)} WHERE ${quote(addition.name)} IS NOT NULL`).get().count;
        if (nonNull !== 0n) differences.push({ table, kind: 'added-column-value-mismatch', column: addition.name, nonNullCount: nonNull.toString() });
      }
      if (table === 'seminars' && hasDocumentsState) {
        // This single native schema-sync addition is accepted only as the known nullable text field.
        const state = after.find(({ name }) => name === 'documents_state');
        if (state?.type.toUpperCase() !== 'TEXT' || state.notnull !== 0 || state.pk !== 0) differences.push({ table, kind: 'documents-state-column-mismatch' });
      }
    }
    for (const table of Object.keys(sourceSchema)) {
      if (RUNNER_TABLES.has(table) || table === 'strapi_migrations' || table === CORE_STORE_TABLE
        || (table === 'strapi_database_schema' && acceptedSchemaSnapshot) || !candidateSchema[table]) continue;
      if (PERMISSION_CHANGE_TABLES.has(table)) continue;
      if (table === 'strapi_migrations_internal' && transforms.strapiUpgrade565) {
        const beforeRows = source.prepare(`SELECT * FROM ${quote(table)} ORDER BY id`).all();
        const afterRows = candidate.prepare(`SELECT * FROM ${quote(table)} ORDER BY id`).all();
        const name = 'upload::unsign-richtext-and-blocks-urls';
        const additions = afterRows.filter(row => !beforeRows.some(old => old.id === row.id));
        const window = lifecycleWindow(receipt);
        const lastId = beforeRows.reduce((max, row) => row.id > max ? row.id : max, 0n);
        const sequenceExists = source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'").get();
        const sequence = sequenceExists ? source.prepare("SELECT seq FROM sqlite_sequence WHERE name='strapi_migrations_internal'").get()?.seq : 0n;
        const lastSequence = typeof sequence === 'bigint' && sequence > lastId ? sequence : lastId;
        const addedTime = typeof additions[0]?.time === 'bigint' ? Number(additions[0].time) : additions[0]?.time;
        if (additions.length !== 1 || additions[0].name !== name || beforeRows.some(row => row.name === name)
            || additions[0].id !== lastSequence + 1n || !Number.isSafeInteger(addedTime) || !window
            || addedTime < window.start || addedTime > window.end
            || json(beforeRows.map(valueKey)) !== json(afterRows.filter(row => row.name !== name).map(valueKey)))
          differences.push({ table, kind: 'strapi-upgrade-internal-history-mismatch' });
        continue;
      }
      const before = sourceSchema[table]; const after = candidateSchema[table];
      const expectedNames = new Set(expectedColumns(before, table, transforms).map(({ name }) => name));
      const rename = KNOWN_RENAMES.get(table);
      const changed = (table === 'pages' && (transforms.sitePhones || transforms.studentDocumentForm || transforms.bookSeller || transforms.bookSellerNormalization))
        || (table === 'pages' && transforms.organizationSeed)
        || (table === 'teachers' && transforms.organizationSeed)
        || (transforms.organizationSeed && ['components_shared_seos', 'pages_cmps'].includes(table))
        || (transforms.bookSeller && ['components_shared_seos', 'pages_cmps'].includes(table))
        || (transforms.classification && table === 'teachers')
        || (transforms.documentsState && table === 'seminars')
        || (transforms.nativeRenameTables.has(table) && rename);
      if (changed) compareExpectedRows(source, candidate, table, before, after, transforms, differences);
      else {
        const occurrenceResult = table === 'schedule_entries' && transforms.occurrence?.pending;
        const common = before.filter(({ name }) => expectedNames.has(name) && !(occurrenceResult && OCCURRENCE_COLUMNS.includes(name)));
        if (occurrenceResult && (!OCCURRENCE_COLUMNS.every(name => after.some(column => column.name === name))
          || !matchesOccurrenceResult(candidate))) differences.push({ table, kind: 'occurrence-time-postimage-mismatch' });
        compareRows(source, candidate, table, table, common, differences);
      }
    }
    const runnerCounts = allowRunnerRows(source, candidate, plan, receipt, transforms, differences);
    compareNativeHistory(source, candidate, transforms.nativeSteps, differences);
    const sourcePageColumns = new Set(source.prepare('PRAGMA table_info("pages")').all().map(({ name }) => name));
    const candidatePageColumns = new Set(candidate.prepare('PRAGMA table_info("pages")').all().map(({ name }) => name));
    const studentFormColumnAdded = Boolean(transforms.studentDocumentForm)
      && !sourcePageColumns.has('student_document_form_url')
      && candidatePageColumns.has('student_document_form_url');
    const permissionAudit = comparePermissionGraphs(source, candidate, receipt, differences, {
      seoOrderFallback, seoTransition, studentFormColumnAdded, occurrenceTransition,
      organizationSeedTransition: Boolean(transforms.organizationSeed), strapiUpgrade565: transforms.strapiUpgrade565,
    });
    const programSchemaNormalized = compareCoreStore(source, candidate, differences, receipt, programSchema, {
      seoTransition: seoOrderFallback, occurrenceTransition, organizationSeedTransition: Boolean(transforms.organizationSeed),
      strapiUpgrade565: transforms.strapiUpgrade565,
    });
    const sourceCounts = countByTable(source, Object.keys(sourceSchema));
    const candidateCounts = countByTable(candidate, Object.keys(candidateSchema));
    const report = {
      private: true,
      passed: differences.length === 0,
      bindings: {
        sourceDbPath, candidateDbPath, operationId: receipt.operationId,
        sourceFileFingerprint: sourceFingerprint, sourceSha256,
        candidateFileFingerprint: candidateFingerprint, candidateSha256,
        planSha256: plan.planSha256,
      },
      source: { schemaFingerprint: sha(Buffer.from(json(sourceSchema))), tableCount: Object.keys(sourceSchema).length, rowCounts: sourceCounts, integrity: sourceIntegrity },
      candidate: { schemaFingerprint: sha(Buffer.from(json(candidateSchema))), tableCount: Object.keys(candidateSchema).length, rowCounts: candidateCounts, integrity: candidateIntegrity },
      transformations: {
        nativeStatusRename: transforms.nativeRename,
        nativeHistoryRows: transforms.nativeSteps.length,
        classifiedPeople: transforms.classification?.logicalPeople ?? 0,
        classifiedPhysicalRows: transforms.classification?.physicalRows ?? 0,
        documentsStateRows: transforms.documentsState?.candidateRows.length ?? 0,
        permissionRowsRecreated: permissionAudit?.recreatedCount ?? 0,
        runnerTables: runnerCounts,
        programSchemaNormalized,
      },
      differences,
    };
    if (sourceFileFingerprint(sourceDbPath) !== sourceFingerprint || sourceFileFingerprint(candidateDbPath) !== candidateFingerprint) {
      throw new Error('source or candidate SQLite files changed while preservation audit was running');
    }
    return report;
  } finally { source.close(); candidate.close(); }
}
