import { writeFileSync } from 'node:fs';
import {
  assertInitialProductionCaptureContract,
  assertProductionStaticCaptureContract,
  assertPrototypeDemo193SnapshotContract,
  assertSnapshotContract,
  SnapshotContractError,
  type ContractViolation,
} from './content-contract.ts';
import { articleSeoDescriptionFallback } from './article-seo-fallback.ts';
import type { Snapshot } from './content-snapshot.ts';

/** The demo exception is available only to an explicitly pinned prototype capture. */
export function assertCaptureSnapshotContract(
  snapshot: Snapshot,
  demo193SourceSqlSha256?: string,
  profile?: 'initial-prod' | 'production-static',
  additionalViolations: ContractViolation[] = [],
): void {
  if (profile === 'initial-prod') {
    assertInitialProductionCaptureContract(snapshot, undefined, additionalViolations);
    return;
  }
  if (profile === 'production-static') {
    assertProductionStaticCaptureContract(snapshot, undefined, additionalViolations);
    return;
  }
  if (demo193SourceSqlSha256 === undefined) {
    assertSnapshotContract(snapshot, undefined, additionalViolations);
    return;
  }
  assertPrototypeDemo193SnapshotContract(
    snapshot,
    demo193SourceSqlSha256,
    articleSeoDescriptionFallback,
    additionalViolations,
  );
}

// The worker supplies a private file for the diagnostic. CLI output stays independent.
export function reportSnapshotContractError(error: unknown): never {
  const path = process.env.IKPK_REFRESH_DIAGNOSTIC_FILE;
  if (path && error instanceof SnapshotContractError) {
    const allowed = new Set(['articles', 'seminars', 'schedule', 'programs', 'teachers', 'institutes', 'static_pages', 'snapshot']);
    const byKey = new Map<string, (typeof error.violations)[number]>();
    for (const violation of error.violations) {
      const key = `${violation.type}:${violation.rowId ?? (violation.type === 'schedule' ? violation.occurrenceId : undefined) ?? violation.documentId ?? violation.recordId}:${violation.rule}:${violation.field ?? ''}`;
      const previous = byKey.get(key);
      if (!previous || (!previous.documentId && violation.documentId)) byKey.set(key, violation);
    }
    const unique = [...byKey.values()];
    const entries = unique.slice(0, 20).map((v) => ({
      type: allowed.has(v.type) ? v.type : 'record',
      recordId: typeof v.recordId === 'string' && /^[A-Za-z0-9._~-]{1,80}$/.test(v.recordId) ? v.recordId : 'запись',
      ...(typeof v.documentId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(v.documentId) ? { documentId: v.documentId } : {}),
      ...(Number.isSafeInteger(v.rowId) && Number(v.rowId) > 0 ? { rowId: v.rowId } : {}),
      rule: v.rule,
      ...(typeof v.field === 'string' && /^[A-Za-z0-9_-]{1,48}$/.test(v.field) ? { field: v.field } : {}),
    }));
    const diagnostic = { version: 1, total: error.totalAffected, truncated: unique.length > entries.length || error.totalAffected > entries.length, entries };
    try { writeFileSync(path, JSON.stringify(diagnostic), { flag: 'wx', mode: 0o600 }); }
    catch { /* A missing diagnostic must not replace the original failure. */ }
  } else if (path) {
    const codes = new Set(['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET', 'EHOSTUNREACH', 'EAI_AGAIN']);
    let cause = error && typeof error === 'object' ? error as { code?: unknown; cause?: unknown } : undefined;
    let unavailable = false;
    for (let depth = 0; cause && depth < 4; depth++, cause = cause.cause && typeof cause.cause === 'object'
      ? cause.cause as { code?: unknown; cause?: unknown } : undefined) {
      if (typeof cause.code === 'string' && codes.has(cause.code)) { unavailable = true; break; }
    }
    if (unavailable) {
      try { writeFileSync(path, JSON.stringify({ version: 1, failureKind: 'cms-unavailable' }), { flag: 'wx', mode: 0o600 }); }
      catch { /* A missing diagnostic must not replace the original failure. */ }
    }
  }
  throw error;
}
