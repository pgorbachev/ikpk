import { occurrenceTimeErrors, occurrenceDay } from '../../../cms/src/seminar-management/occurrence-time.js';
import { resolveSeminar } from '../../src/lib/seminar-identity.ts';
import { contentFingerprint, type Snapshot, type HistoricalException } from './content-snapshot.ts';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { trustForHistoricalSnapshot } from './historical-exceptions.ts';

/** Группа обязательных полей: достаточно любого имени из группы (design.md, change
 *  `cms-live-snapshot-capture`). Перечислена явно, а не выведена из кода ниже: полнота
 *  соответствия полей меряется относительно ЭТОГО списка, а не относительно текста функции. */
export interface RequiredFieldGroup {
  type: string;
  anyOf: readonly string[];
}

export const REQUIRED_SNAPSHOT_FIELDS: readonly RequiredFieldGroup[] = [
  { type: 'articles', anyOf: ['slug'] },
  { type: 'articles', anyOf: ['title'] },
  { type: 'articles', anyOf: ['body', 'body_html'] },
  { type: 'articles', anyOf: ['page_title', 'seo_title'] },
  { type: 'articles', anyOf: ['page_description', 'seo_description'] },
] as const;

export interface ContractViolation {
  type: string;
  recordId: string;
  field?: string;
  rule: 'required-field-empty' | 'duplicate-identifier' | 'broken-relation' | 'slug-not-url-safe' | 'invalid-value' | 'historical-exception-invalid';
  relatedRecordIds?: string[];
  relatedRecords?: { recordId: string; documentId?: string; rowId?: number }[];
  occurrenceId?: number;
  documentId?: string;
  rowId?: number;
}

export function validOccurrenceId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export class SnapshotContractError extends Error {
  readonly violations: ContractViolation[];
  readonly totalAffected: number;

  constructor(message: string, violations: ContractViolation[] = [], totalAffected = violations.length) {
    super(message);
    this.violations = violations;
    this.totalAffected = totalAffected;
  }
}

const URL_SAFE_SLUG = /^[A-Za-z0-9._~-]+$/;

function recordId(record: Record<string, unknown>): string {
  if (typeof record.slug === 'string' && record.slug !== '') return record.slug;
  if (record.id !== undefined && record.id !== null && record.id !== '') return String(record.id);
  return '';
}

function scheduleRecordId(record: Record<string, unknown>): string {
  return validOccurrenceId(record.id) ? String(record.id) : recordId(record);
}

function isEmpty(value: unknown): boolean {
  return value == null || value === '';
}

function firstPresent(record: Record<string, unknown>, names: string[]): { field: string; value: unknown } {
  for (const field of names) {
    if (Object.prototype.hasOwnProperty.call(record, field)) return { field, value: record[field] };
  }
  return { field: names[0]!, value: undefined };
}

function requireGroup(
  type: string,
  record: Record<string, unknown>,
  names: string[],
  violations: ContractViolation[],
): void {
  const { field, value } = firstPresent(record, names);
  if (isEmpty(value)) {
    violations.push({ type, recordId: recordId(record), field, rule: 'required-field-empty',
      ...(typeof record.documentId === 'string' ? { documentId: record.documentId } : {}),
      ...(Number.isSafeInteger(record.id) && Number(record.id) > 0 ? { rowId: Number(record.id) } : {}) });
  }
}

function slugsOf(records: Record<string, unknown>[] | undefined): Set<string> {
  return new Set((records ?? []).map(recordId).filter(Boolean));
}

function checkDuplicates(
  type: string,
  records: Record<string, unknown>[],
  keyOf: (record: Record<string, unknown>) => string,
  violations: ContractViolation[],
  field?: string,
): void {
  const groups = new Map<string, Record<string, unknown>[]>();
  for (const record of records) {
    const key = keyOf(record);
    if (!key) continue;
    const group = groups.get(key) ?? [];
    group.push(record);
    groups.set(key, group);
  }
  for (const rows of groups.values()) {
    if (rows.length < 2) continue;
    const ids = rows.map(recordId);
    violations.push({
      type,
      recordId: ids[0]!,
      ...(field ? { field } : {}),
      rule: 'duplicate-identifier',
      relatedRecordIds: ids,
      relatedRecords: rows.map((row) => ({
        recordId: recordId(row),
        ...(typeof row.documentId === 'string' ? { documentId: row.documentId } : {}),
        ...(validOccurrenceId(row.id) ? { rowId: row.id } : {}),
      })),
    });
  }
}

export type HistoricalTrust = { trustedHistoricalExceptionsFingerprint?: string };
const PINNED_LEGACY_EXCEPTIONS = 'sha256:6458aebefba03170933cc90d3dc7736d9fd35a05d2ff034440aa4e6b10d60c62';
export function validateSnapshotContract(snapshot: Snapshot, trust: HistoricalTrust = {}): { ok: boolean; violations: ContractViolation[] } {
  const violations: ContractViolation[] = [];
  const types = snapshot.content.types;
  const articles = types.articles ?? [];
  const seminars = types.seminars ?? [];
  const programs = types.programs ?? types.course_groups ?? [];
  const institutes = types.institutes ?? [];
  const teachers = types.teachers ?? [];
  const schedule = types.schedule ?? types.schedule_entries ?? [];
  const timeCutoff = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  for (const event of schedule) {
    if (event.status !== 'active' || occurrenceDay(event.startAt) < timeCutoff) continue;
    if (occurrenceTimeErrors(event).length) {
      violations.push({ type: 'schedule', recordId: scheduleRecordId(event), field: 'startTime', rule: 'invalid-value' });
    }
  }

  if (Object.hasOwn(types, 'static_pages')) {
    const staticPages = types.static_pages ?? [];
    const paymentPages = staticPages.filter((page) => page.slug === 'oplata');
    const address = paymentPages[0]?.student_document_form_url;
    let valid = paymentPages.length === 0;
    if (paymentPages.length === 1 && typeof address === 'string' && address.trim() === address && address.length <= 2048) {
      try {
        const url = new URL(address);
        valid = url.protocol === 'https:' && url.hostname === 'b24-cbqwqo.bitrix24site.ru'
          && !url.username && !url.password && !url.port && !url.hash
          && /^\/crm_form_[a-z0-9]+\/$/.test(url.pathname);
      } catch { /* invalid URL fails closed below */ }
    }
    if (!valid) violations.push({ type: 'static_pages', recordId: 'oplata', field: 'student_document_form_url', rule: 'invalid-value',
      ...(typeof paymentPages[0]?.documentId === 'string' ? { documentId: paymentPages[0].documentId } : {}),
      ...(Number.isSafeInteger(paymentPages[0]?.id) && Number(paymentPages[0]?.id) > 0 ? { rowId: Number(paymentPages[0].id) } : {}) });
  }

  const rawRegistry = snapshot.content.historicalExceptions;
  const registry = Array.isArray(rawRegistry) ? rawRegistry : [];
  const contractVersion = snapshot.contractVersion;
  if (contractVersion !== undefined && contractVersion !== 1 && contractVersion !== 2) {
    violations.push({ type: 'snapshot', recordId: 'contractVersion', rule: 'invalid-value' });
  }
  const registryFingerprint = contentFingerprint({ types: { historicalExceptions: registry as unknown as Record<string, unknown>[] }, media: [] });
  const trusted = trust.trustedHistoricalExceptionsFingerprint === registryFingerprint ||
    (snapshot.pinned === true && registryFingerprint === PINNED_LEGACY_EXCEPTIONS);
  const used = new Set<number>();
  const legacyDurationTombstones = new Set<number>();
  if ((rawRegistry !== undefined && !Array.isArray(rawRegistry)) || (registry.length > 0 && !trusted)) {
    violations.push({ type: 'schedule', recordId: 'historicalExceptions', rule: 'historical-exception-invalid' });
  }
  if (trusted && contractVersion !== 2) {
    const counts = new Map<string, number>();
    registry.forEach((entry) => {
      if (entry?.condition === 'missing-duration' && typeof entry.documentId === 'string') {
        counts.set(entry.documentId, (counts.get(entry.documentId) ?? 0) + 1);
      }
    });
    registry.forEach((entry, index) => {
      if (entry?.condition !== 'missing-duration') return;
      const valid = typeof entry.documentId === 'string' && entry.documentId.length > 0 &&
        typeof entry.publishedAt === 'string' && entry.publishedAt.length > 0 &&
        typeof entry.updatedAt === 'string' && entry.updatedAt.length > 0 &&
        /^sha256:[a-f0-9]{64}$/.test(entry.recordFingerprint ?? '') &&
        counts.get(entry.documentId) === 1;
      if (valid) legacyDurationTombstones.add(index);
      else violations.push({ type: 'schedule', recordId: String(entry.documentId ?? 'historicalExceptions'), rule: 'historical-exception-invalid' });
    });
  }
  if (contractVersion === 2) {
    registry.forEach((entry) => {
      if (entry?.condition === 'missing-duration') {
        violations.push({ type: 'schedule', recordId: String(entry.documentId ?? 'historicalExceptions'), rule: 'historical-exception-invalid' });
      }
    });
  }
  function approved(event: Record<string, unknown>, condition: HistoricalException['condition']): boolean {
    if (!trusted || !Array.isArray(registry)) return false;
    const fingerprint = contentFingerprint({ types: { schedule_entries: [event] }, media: [] });
    const indices = registry.flatMap((entry, index) => entry && entry.documentId === event.documentId &&
      entry.publishedAt === event.publishedAt && entry.updatedAt === event.updatedAt &&
      entry.condition === condition && entry.recordFingerprint === fingerprint ? [index] : []);
    if (indices.length !== 1) return false;
    used.add(indices[0]!);
    return true;
  }

  for (const article of articles) {
    requireGroup('articles', article, ['slug'], violations);
    requireGroup('articles', article, ['title'], violations);
    requireGroup('articles', article, ['body', 'body_html'], violations);
    requireGroup('articles', article, ['page_title', 'seo_title'], violations);
    requireGroup('articles', article, ['page_description', 'seo_description'], violations);
    const slug = typeof article.slug === 'string' ? article.slug : '';
    if (slug && !URL_SAFE_SLUG.test(slug)) {
      violations.push({ type: 'articles', recordId: slug, rule: 'slug-not-url-safe' });
    }
  }
  checkDuplicates('articles', articles, (r) => String(r.slug ?? ''), violations, 'slug');

  const programSlugs = slugsOf(programs);
  const instituteSlugs = slugsOf(institutes);

  if (types.programs || types.course_groups) {
    // Сравнивать надо ОДНОРОДНОЕ с однородным. Семинар ссылается на программу двумя разными
    // способами, и они живут в разных пространствах имён: `program` — это слуг, а
    // `course_group_legacy_id` — идентификатор legacy-сайта, что видно прямо из имени поля.
    // Прежняя редакция брала любое из двух и искала в множестве СЛУГОВ, поэтому объявляла
    // сломанными все 126 связей при том, что по legacy_id целы все 126.
    const programLegacyIds = new Set(
      (programs ?? []).map((record) => String(record.legacy_id ?? '')).filter(Boolean),
    );
    for (const seminar of seminars) {
      const bySlug = seminar.program;
      const byLegacyId = seminar.course_group_legacy_id;
      const linked = !isEmpty(bySlug)
        ? programSlugs.has(String(bySlug))
        : !isEmpty(byLegacyId) && programLegacyIds.has(String(byLegacyId));
      if (!linked) {
        violations.push({ type: 'seminars', recordId: recordId(seminar), rule: 'broken-relation' });
      }
    }
  }

  if (types.institutes) {
    for (const program of programs) {
      const institute = program.institute ?? program.institute_legacy_id;
      if (isEmpty(institute) || !instituteSlugs.has(String(institute))) {
        violations.push({ type: 'programs', recordId: recordId(program), rule: 'broken-relation' });
      }
    }
    for (const teacher of teachers) {
      const institute = teacher.institute ?? teacher.institute_legacy_id;
      // Участие в институте — необязательная relation. Если она задана, snapshot обязан
      // ссылаться на существующий институт; отсутствие связи публикации не мешает.
      if (!isEmpty(institute) && !instituteSlugs.has(String(institute))) {
        violations.push({ type: 'teachers', recordId: recordId(teacher), rule: 'broken-relation' });
      }
    }
  }

  if (types.seminars && (types.schedule || types.schedule_entries)) {
    for (const event of schedule) {
      const relation = typeof event.seminar === 'string' ? { slug: event.seminar }
        : event.seminar && typeof event.seminar === 'object' ? event.seminar as Record<string, unknown> : {};
      const seminar = resolveSeminar(seminars, relation);
      if (!seminar || (relation.slug != null && seminar.slug !== relation.slug)) {
        violations.push({
          type: 'schedule',
          recordId: scheduleRecordId(event),
          rule: 'broken-relation',
          ...(validOccurrenceId(event.id) ? { occurrenceId: event.id } : {}),
        });
      }
      const price = Object.hasOwn(event, 'price') ? event.price : event.newPrice;
      const priceMissing = price == null || price === '';
      const numericPrice = Number(price);
      if ((!priceMissing && (!Number.isFinite(numericPrice) || numericPrice < 0)) ||
          (event.isFree === true && (priceMissing || numericPrice !== 0))) {
        violations.push({ type: 'schedule', recordId: scheduleRecordId(event), field: 'price', rule: 'invalid-value' });
      }
      if (event.isFree === false && price != null && price !== '' && Number(price) === 0 && !approved(event, 'paid-zero-price')) {
        violations.push({ type: 'schedule', recordId: scheduleRecordId(event), field: 'price', rule: 'invalid-value' });
      }
      const publishedSeminar = seminar?.publishedAt !== null ? seminar : undefined;
      const eventFingerprint = contentFingerprint({ types: { schedule_entries: [event] }, media: [] });
      const hasLegacyTombstone = registry.some((entry, index) => legacyDurationTombstones.has(index) &&
        entry.documentId === event.documentId && entry.publishedAt === event.publishedAt &&
        entry.updatedAt === event.updatedAt && entry.recordFingerprint === eventFingerprint);
      const nonempty = (value: unknown) => typeof value === 'string' ? value.trim().length > 0 : value != null;
      if (contractVersion !== 2 && !hasLegacyTombstone && !nonempty(event.duration) && !nonempty(publishedSeminar?.duration) && !approved(event, 'missing-duration')) {
        violations.push({ type: 'schedule', recordId: scheduleRecordId(event), field: 'duration', rule: 'required-field-empty' });
      }
    }
  }
  if (Array.isArray(registry)) for (const [index, entry] of registry.entries()) {
    if (!entry || (!used.has(index) && !legacyDurationTombstones.has(index))) violations.push({ type: 'schedule', recordId: String(entry?.documentId ?? 'historicalExceptions'), rule: 'historical-exception-invalid' });
  }

  checkDuplicates(
    'seminars',
    seminars,
    (r) => `${String(r.program ?? r.course_group_legacy_id ?? '')}::${String(r.slug ?? '')}`,
    violations,
    'slug',
  );
  // /seminary/[slug] is a flat route, so slugs must be globally unique.
  checkDuplicates('seminars', seminars, (row) => String(row.slug ?? ''), violations, 'slug');
  checkDuplicates('seminars', seminars, (row) => typeof row.documentId === 'string' ? row.documentId : '', violations, 'documentId');
  checkDuplicates('schedule', schedule, (row) => typeof row.documentId === 'string' ? row.documentId : '', violations, 'documentId');

  return { ok: violations.length === 0, violations };
}

function assertSnapshotContractCore(
  snapshot: Snapshot,
  allowDemoProof: boolean,
  trust?: HistoricalTrust,
  additionalViolations: ContractViolation[] = [],
): void {
  const demo = snapshot as Snapshot & {
    sourcePolicy?: unknown; sourceAge?: unknown; captureProof?: Record<string, unknown>;
  };
  if (allowDemoProof && (demo.sourcePolicy !== undefined || demo.sourceAge !== undefined || demo.captureProof !== undefined)) {
    const proof = demo.captureProof;
    const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
    if (demo.sourcePolicy !== 'demo-publication-only' || demo.sourceAge !== 'untracked'
        || snapshot.origin?.kind !== 'server-db' || snapshot.origin.sourceId !== 'demo193-cms'
        || !proof || proof.version !== 1 || proof.method !== 'quiesced-sqlite-backup'
        || proof.sourceId !== 'demo193-cms' || typeof proof.captureId !== 'string'
        || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(proof.captureId)
        || !digest(proof.schemaDigest) || !digest(proof.databaseDigest)
        || !digest(proof.mediaManifestDigest) || !digest(proof.bundleDigest)) {
      throw new Error('staging193 publication snapshot has incomplete or invalid sealed capture proof');
    }
  }
  const violations = [...validateSnapshotContract(snapshot, trust).violations, ...additionalViolations];
  if (violations.length === 0) return;
  // Отказ обязан называть ПРЕДМЕТ, а не только первую запись: сообщение вида
  // «85 broken-relation» не говорит ни какая связь сломана, ни сколько их — по нему
  // нельзя отличить один дефект данных от насыщенной проверки, которая красна на всём.
  const byRule = new Map<string, number>();
  for (const v of violations) {
    const key = `${v.type}.${v.field ?? '—'} ${v.rule}`;
    byRule.set(key, (byRule.get(key) ?? 0) + 1);
  }
  const summary = [...byRule.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([key, count]) => `${key} ×${count}`)
    .join('; ');
  const examples = violations.slice(0, 3).map((v) => v.recordId).join(', ');
  const records = new Map<string, Record<string, unknown>[]>();
  for (const [type, rows] of Object.entries(snapshot.content.types)) {
    if (Array.isArray(rows)) {
      records.set(type, rows as Record<string, unknown>[]);
      if (type === 'schedule_entries') records.set('schedule', rows as Record<string, unknown>[]);
      if (type === 'course_groups') records.set('programs', rows as Record<string, unknown>[]);
    }
  }
  const affected = new Set<string>();
  const byViolation = new Map<string, ContractViolation>();
  for (const violation of violations) {
    const related: { recordId: string; documentId?: string; rowId?: number }[] = violation.relatedRecords?.length ? violation.relatedRecords
      : (violation.relatedRecordIds?.length ? violation.relatedRecordIds : [violation.recordId]).map((recordId) => ({ recordId }));
    for (const item of related) {
      const id = item.recordId;
      const record = item.documentId ? undefined
        : (records.get(violation.type) ?? []).find((row) => violation.documentId
          ? row.documentId === violation.documentId
          : recordId(row) === id || String(row.id ?? '') === id);
      const documentId = item.documentId ?? (typeof record?.documentId === 'string' ? record.documentId : undefined);
      const rowId = item.rowId ?? violation.rowId ?? (validOccurrenceId(record?.id) ? record.id : undefined);
      const identity = `${violation.type}:${rowId ?? documentId ?? violation.occurrenceId ?? id}`;
      affected.add(identity);
      const detail = {
        ...violation,
        recordId: id,
        relatedRecordIds: undefined,
        relatedRecords: undefined,
        ...(documentId ? { documentId } : {}),
        ...(rowId ? { rowId } : {}),
      };
      const key = `${identity}:${violation.rule}:${violation.field ?? ''}`;
      const previous = byViolation.get(key);
      if (!previous || (!previous.documentId && documentId)) byViolation.set(key, detail);
    }
  }
  const detailed = [...byViolation.values()];
  throw new SnapshotContractError(
    `контракт снимка нарушен: ${violations.length} — ${summary}. Примеры: ${examples}`,
    detailed.slice(0, 50),
    affected.size,
  );
}

/** The ordinary reader deliberately rejects initial-production one-off proofs. */
export function assertSnapshotContract(snapshot: Snapshot, trust?: HistoricalTrust, additionalViolations: ContractViolation[] = []): void {
  assertSnapshotContractCore(snapshot, true, trust ?? trustForHistoricalSnapshot(snapshot.content), additionalViolations);
}

/** Capture/build-only validation for the single approved initial production operation. */
export function assertInitialProductionCaptureContract(snapshot: Snapshot, trust?: HistoricalTrust, additionalViolations: ContractViolation[] = []): void {
  const value = snapshot as Snapshot & {
    sourcePolicy?: unknown; sourceAge?: unknown; captureProof?: Record<string, unknown>;
  };
  const proof = value.captureProof;
  const digest = (input: unknown): input is string => typeof input === 'string' && /^[a-f0-9]{64}$/.test(input);
  if (value.sourcePolicy !== 'initial-production' || value.sourceAge !== 'source-bound'
      || snapshot.origin?.kind !== 'server-db' || snapshot.origin.sourceId !== 'initial-prod-server-db'
      || !proof || proof.version !== 1 || proof.method !== 'quiesced-sqlite-backup'
      || proof.targetHost !== '89.111.184.196' || proof.siteUrl !== 'https://ikpk.su'
      || proof.captureId !== 'initial-prod-20261019-A-01'
      || !/^[a-f0-9]{40}$/.test(String(proof.sourceSha))
      || !Number.isSafeInteger(proof.runId) || Number(proof.runId) <= 0
      || !Number.isSafeInteger(proof.attempt) || Number(proof.attempt) <= 0
      || !digest(proof.schemaDigest) || !digest(proof.databaseDigest)
      || !digest(proof.mediaManifestDigest) || !digest(proof.bundleDigest)) {
    throw new Error('initial production snapshot has incomplete or invalid source-bound server-DB proof');
  }
  assertSnapshotContractCore(snapshot, false, trust ?? trustForHistoricalSnapshot(snapshot.content), additionalViolations);
}

/** Capture/build-only validation for reusable static-only production publishes. */
export function assertProductionStaticCaptureContract(snapshot: Snapshot, trust?: HistoricalTrust, additionalViolations: ContractViolation[] = []): void {
  const value = snapshot as Snapshot & {
    sourcePolicy?: unknown; sourceAge?: unknown; captureProof?: Record<string, unknown>;
  };
  const proof = value.captureProof;
  const digest = (input: unknown): input is string => typeof input === 'string' && /^[a-f0-9]{64}$/.test(input);
  if (value.sourcePolicy !== 'production-static' || value.sourceAge !== 'source-bound'
      || snapshot.origin?.kind !== 'server-db' || snapshot.origin.sourceId !== 'initial-prod-server-db'
      || !proof || proof.version !== 1 || proof.method !== 'quiesced-sqlite-backup'
      || proof.targetHost !== '89.111.184.196' || proof.siteUrl !== 'https://ikpk.su'
      || typeof proof.captureId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(proof.captureId)
      || !/^[a-f0-9]{40}$/.test(String(proof.sourceSha))
      || !Number.isSafeInteger(proof.runId) || Number(proof.runId) <= 0
      || !Number.isSafeInteger(proof.attempt) || Number(proof.attempt) <= 0
      || !digest(proof.schemaDigest) || !digest(proof.databaseDigest)
      || !digest(proof.mediaManifestDigest) || !digest(proof.bundleDigest)) {
    throw new Error('production-static snapshot has incomplete or invalid source-bound server-DB proof');
  }
  assertSnapshotContractCore(snapshot, false, trust ?? trustForHistoricalSnapshot(snapshot.content), additionalViolations);
}

/**
 * Prototype-only validation for the exact article SEO source holes approved for demo193.
 * Accepts both the historical unnormalized snapshot (the exact allowlisted holes remain
 * visible) and the current capture output (those holes are filled by the normalizer).
 * The ordinary snapshot/publication contract remains strict; callers must provide the
 * source SQL digest, while this helper pins both that digest and the allowlist bytes.
 */
export function assertPrototypeDemo193SnapshotContract(
  snapshot: Snapshot,
  sourceSqlSha256: string,
  descriptionFallback?: (body: string, id: string) => string,
  additionalViolations: ContractViolation[] = [],
): void {
  const expectedSqlSha256 = 'b7b056d6a226b9caed224c737dad18dc366d47a0ec397e0ef0f1c66f61762be2';
  const expectedAllowlistSha256 = 'b6a46a6138157cb77be55ecfbe8b05e962e827be6fc807fc8a34ded92e3916f5';
  if (sourceSqlSha256 !== expectedSqlSha256) throw new Error('demo193 SQL source pin mismatch');

  const allowlistPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../../cms/src/lib/demo193-source-empty-fields.json');
  const allowlistBytes = readFileSync(allowlistPath);
  if (createHash('sha256').update(allowlistBytes).digest('hex') !== expectedAllowlistSha256) {
    throw new Error('demo193 source-empty-fields allowlist pin mismatch');
  }
  const allowlist = JSON.parse(allowlistBytes.toString('utf8')) as {
    sourceSqlSha256?: unknown;
    entries?: { type?: unknown; legacyId?: unknown; slug?: unknown; fields?: unknown }[];
  };
  if (allowlist.sourceSqlSha256 !== expectedSqlSha256 || !Array.isArray(allowlist.entries)) {
    throw new Error('demo193 source-empty-fields SQL pin mismatch');
  }

  const articleEntries = allowlist.entries.filter((entry) => entry.type === 'article');
  if (articleEntries.length !== 66) throw new Error('demo193 article SEO allowlist count mismatch');
  const aliases: Record<string, string> = {
    seo_title: 'page_title',
    seo_description: 'page_description',
  };
  const expected = new Set<string>();
  const expectedEmpty = new Set<string>();
  const outputFields: Record<string, [string, string]> = {
    seo_title: ['page_title', 'seo_title'],
    seo_description: ['page_description', 'seo_description'],
  };
  for (const entry of articleEntries) {
    if (typeof entry.legacyId !== 'string' || typeof entry.slug !== 'string' || !Array.isArray(entry.fields)) {
      throw new Error('demo193 article SEO allowlist entry is malformed');
    }
    if (entry.fields.length !== 2 || !entry.fields.includes('seo_title') || !entry.fields.includes('seo_description')) {
      throw new Error(`demo193 article SEO allowlist fields mismatch for ${entry.slug}`);
    }
    for (const sourceField of entry.fields) {
      const field = aliases[sourceField];
      if (!field) throw new Error(`demo193 article SEO allowlist has unsupported field for ${entry.slug}`);
      const record = (snapshot.content.types.articles ?? []).find(
        (article) => article.legacy_id === entry.legacyId && article.slug === entry.slug,
      );
      if (!record) throw new Error(`demo193 approved Article identity missing for ${entry.slug}`);
      const [legacyOutputField, normalizedOutputField] = outputFields[sourceField]!;
      const hasLegacyField = Object.prototype.hasOwnProperty.call(record, legacyOutputField);
      const hasNormalizedField = Object.prototype.hasOwnProperty.call(record, normalizedOutputField);
      if (hasLegacyField && hasNormalizedField && record[legacyOutputField] !== record[normalizedOutputField]) {
        throw new Error(`demo193 conflicting SEO aliases for ${entry.slug}.${sourceField}`);
      }
      // Match validateSnapshotContract.firstPresent exactly: it prefers the legacy alias and
      // reports that field when neither alias is present.
      const outputField = hasLegacyField || !hasNormalizedField ? legacyOutputField : normalizedOutputField;
      const value = record[outputField];
      const key = `articles|${entry.slug}|${outputField}|required-field-empty`;
      expected.add(key);
      if (isEmpty(value)) {
        expectedEmpty.add(key);
        continue;
      }
      if (sourceField === 'seo_title' && value !== record.title) {
        throw new Error(`demo193 SEO title fallback mismatch for ${entry.slug}`);
      }
      if (sourceField === 'seo_description' &&
          (typeof value !== 'string' || !value.trim() ||
           !descriptionFallback ||
           value !== descriptionFallback(String(record.body_html ?? record.body ?? ''), entry.slug))) {
        throw new Error(`demo193 SEO description fallback mismatch for ${entry.slug}`);
      }
    }
  }
  if (expected.size !== 132) throw new Error('demo193 article SEO allowlist tuple count mismatch');

  const violations = [...validateSnapshotContract(snapshot).violations, ...additionalViolations];
  const observedAllowed = new Set<string>();
  const unexpected = violations.filter((violation) => {
    const key = `${violation.type}|${violation.recordId}|${violation.field ?? ''}|${violation.rule}`;
    if (expectedEmpty.has(key) && !observedAllowed.has(key)) {
      observedAllowed.add(key);
      return false;
    }
    return true;
  });
  if (unexpected.length > 0 || observedAllowed.size !== expectedEmpty.size) {
    const missing = [...expectedEmpty].filter((key) => !observedAllowed.has(key));
    const message = `demo193 snapshot contract mismatch: unexpected ${unexpected.length}, approved holes ${observedAllowed.size}/${expectedEmpty.size} (cohort ${expected.size})` +
      (missing.length ? `; missing approved holes: ${missing.slice(0, 3).join(', ')}` : '');
    if (additionalViolations.length) {
      const affected = new Set<string>();
      for (const violation of unexpected) {
        const related = violation.relatedRecords?.length ? violation.relatedRecords : [violation];
        for (const record of related) {
          affected.add(`${violation.type}:${record.rowId ?? record.documentId ?? violation.rowId ?? violation.documentId ?? violation.occurrenceId ?? record.recordId}`);
        }
      }
      throw new SnapshotContractError(message, unexpected.slice(0, 50), affected.size);
    }
    throw new Error(message);
  }
}
