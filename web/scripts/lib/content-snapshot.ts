import { createHash } from 'node:crypto';

export interface SnapshotMedia {
  ref: string;
  contentId: string;
}

/**
 * Отметка происхождения снимка: живой захват или закреплённая фикстура (design.md, решение 3,
 * change `cms-live-snapshot-capture`). Отдельно от `provenance` ниже: то поле уже несёт числа
 * журнала происхождения и читается гейтом публикации (`publication-runner.ts`), и совмещение двух
 * смыслов в одном поле сломало бы его молча.
 */
export interface SnapshotOrigin {
  kind: 'live' | 'pinned' | 'server-db';
  sourceId?: 'demo193-cms' | 'initial-prod-server-db';
  /** Адрес системы управления — только для живого. */
  url?: string;
  /** Время снятия, ISO — только для живого. */
  capturedAt?: string;
}

export interface SnapshotContent {
  types: Record<string, Record<string, unknown>[]>;
  media: SnapshotMedia[];
  site_documents?: { title: string; purpose: string; url: string; sha256: string; aliases?: string[] }[];
  managed_legacy_pdf_aliases?: string[];
  managed_signed_offer_aliases?: string[];
  historicalExceptions?: HistoricalException[];
}

export interface HistoricalException {
  documentId: string;
  publishedAt: string;
  updatedAt: string;
  condition: 'paid-zero-price' | 'missing-duration';
  recordFingerprint: string;
}

export interface DemoCaptureProof {
  version: 1;
  method: 'quiesced-sqlite-backup';
  sourceId: 'demo193-cms';
  captureId: string;
  schemaDigest: string;
  databaseDigest: string;
  mediaManifestDigest: string;
  bundleDigest: string;
}

export interface InitialProductionCaptureProof {
  version: 1;
  method: 'quiesced-sqlite-backup';
  targetHost: '89.111.184.196';
  siteUrl: 'https://ikpk.su';
  sourceSha: string;
  runId: number;
  attempt: number;
  captureId: 'initial-prod-20261019-A-01';
  schemaDigest: string;
  databaseDigest: string;
  mediaManifestDigest: string;
  bundleDigest: string;
}

export interface ProductionStaticCaptureProof extends Omit<InitialProductionCaptureProof, 'captureId'> {
  captureId: string;
}

interface SnapshotFields {
  /** Contract used by this snapshot producer; absent means a frozen legacy snapshot. */
  contractVersion?: 1 | 2;
  content: SnapshotContent;
  referenceDate: string;
  pinned?: boolean;
  fingerprint?: string;
  snapshotId?: string;
  /** Upload references left out of the published media set. */
  skippedUploads?: string[];
}

export interface JournalSnapshot extends SnapshotFields {
  sourcePolicy?: never;
  sourceAge?: never;
  captureProof?: never;
  origin?: SnapshotOrigin;
  provenance?: {
    observedEntry: number;
    revision: number | null;
    highWaterMark: number;
  };
}

export interface DemoPublicationSnapshot extends SnapshotFields {
  sourcePolicy: 'demo-publication-only';
  sourceAge: 'untracked';
  captureProof: DemoCaptureProof;
  origin: SnapshotOrigin & { kind: 'server-db'; sourceId: 'demo193-cms'; capturedAt: string };
  provenance?: never;
}

export interface InitialProductionSnapshot extends SnapshotFields {
  sourcePolicy: 'initial-production';
  sourceAge: 'source-bound';
  captureProof: InitialProductionCaptureProof;
  origin: SnapshotOrigin & { kind: 'server-db'; sourceId: 'initial-prod-server-db'; capturedAt: string };
  provenance?: never;
}

export interface ProductionStaticSnapshot extends SnapshotFields {
  sourcePolicy: 'production-static';
  sourceAge: 'source-bound';
  captureProof: ProductionStaticCaptureProof;
  origin: SnapshotOrigin & { kind: 'server-db'; sourceId: 'initial-prod-server-db'; capturedAt: string };
  provenance?: never;
}

export type Snapshot = JournalSnapshot | DemoPublicationSnapshot | InitialProductionSnapshot | ProductionStaticSnapshot;

/** Часовой пояс опорной даты живого снимка — задан явно, не наследуется от машины. */
export const REFERENCE_TIMEZONE = 'Europe/Moscow';

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortValue(v)]),
    );
  }
  return value;
}

function canonicalContent(content: SnapshotContent): unknown {
  const typeNames = Object.keys(content.types).sort();
  const types = Object.fromEntries(
    typeNames.map((name) => {
      const records = [...content.types[name]].map((record) => sortValue(record));
      records.sort((a, b) => {
        const left = JSON.stringify(a);
        const right = JSON.stringify(b);
        return left < right ? -1 : left > right ? 1 : 0;
      });
      return [name, records];
    }),
  );
  const media = [...content.media]
    .map((item) => ({ contentId: item.contentId, ref: item.ref }))
    .sort((a, b) => {
      const byId = a.contentId < b.contentId ? -1 : a.contentId > b.contentId ? 1 : 0;
      if (byId !== 0) return byId;
      return a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0;
    });
  const siteDocuments = content.site_documents === undefined ? undefined : [...content.site_documents]
    .map(sortValue)
    .sort((a, b) => {
      const left = JSON.stringify(a);
      const right = JSON.stringify(b);
      return left < right ? -1 : left > right ? 1 : 0;
    });
  return { types, media, ...(siteDocuments === undefined ? {} : { site_documents: siteDocuments }),
    ...(content.managed_legacy_pdf_aliases === undefined ? {} : { managed_legacy_pdf_aliases: [...content.managed_legacy_pdf_aliases].sort() }),
    ...(content.managed_signed_offer_aliases === undefined ? {} : { managed_signed_offer_aliases: [...content.managed_signed_offer_aliases].sort() }),
    ...(content.historicalExceptions === undefined ? {} : {
    historicalExceptions: [...content.historicalExceptions].map(sortValue)
      .sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0),
  }) };
}

export function contentFingerprint(content: SnapshotContent): string {
  const digest = createHash('sha256').update(JSON.stringify(canonicalContent(content))).digest('hex');
  return `sha256:${digest}`;
}

export function snapshotId(input: { fingerprint: string; referenceDate: string; contractVersion?: 1 | 2 }): string {
  // Keep legacy IDs byte-for-byte stable. Contract v2 changes validation semantics,
  // so it must be part of the identity even when content and reference date match.
  const digest = createHash('sha256')
    .update(input.contractVersion === 2
      ? `${input.fingerprint}\n${input.referenceDate}\ncontractVersion=2`
      : `${input.fingerprint}\n${input.referenceDate}`)
    .digest('hex');
  return `snap:${digest}`;
}

export function referenceDateOf(snapshot: Snapshot, run: { calendarToday: string }): string {
  if (snapshot.pinned) return snapshot.referenceDate;
  return run.calendarToday;
}
