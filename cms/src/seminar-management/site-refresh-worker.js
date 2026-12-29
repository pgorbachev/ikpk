import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import {
  childEnvironment,
  handoffManagedRelease,
  historicalRegistryEnvironment,
  installedCommit,
  publicationLockPath,
  publishTree,
  redact,
  refreshCaptureSource,
  refreshStatePath,
  releaseIdentity,
  reuseDerivatives,
  runRefresh,
  readStateFile,
  siteBuildEnv,
  stagePaymentTerms,
  switchCurrent,
  withPublicationLock,
  verifyRelease,
  workspaceReady,
  writeJsonAtomic,
  writeRefreshJournal,
} from './site-refresh-operation.js';

function statePath() {
  return refreshStatePath(process.env);
}

function writeState(record) {
  const stored = { ...record, workerPid: process.pid };
  // Keep the detached worker identity in terminal records too: an operator may
  // observe the terminal write just before this process exits and releases its lock.
  writeJsonAtomic(statePath(), stored);
  writeRefreshJournal('site-refresh.worker-state', { phase: stored.phase, status: stored.status, pid: process.pid });
}

function writeCleanupState(releaseId, patch) {
  const current = readStateFile(statePath(), process.env.IKPK_WEB_ROOT);
  if (!current.readable || current.record?.status !== 'succeeded' || current.record.releaseId !== releaseId) {
    throw new Error('site refresh state changed before cleanup status update');
  }
  writeState({ ...current.record, ...patch });
}

function runStep(command, args, cwd, extraEnv, restrictedEnv = false) {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...(restrictedEnv ? childEnvironment(process.env, { includeCmsCredentials: false }) : process.env), ...extraEnv },
    encoding: 'utf8',
    timeout: 50 * 60 * 1000,
  });
  if (result.error || result.status !== 0) {
    return { ok: false, detail: redact(result.stderr || result.stdout || result.error?.message || 'сбой') };
  }
  return { ok: true, stdout: result.stdout };
}

// Run the ESM launcher in Node directly. The Strapi CommonJS build rewrites
// dynamic imports in this worker to require(), which cannot load the launcher.
const candidateDigestProgram = `
  import { readdirSync } from 'node:fs';
  import { join, relative } from 'node:path';
  import { pathToFileURL } from 'node:url';
  // Only this program consumes the arguments. The imported launcher also has a CLI.
  const [launcher, root] = process.argv.splice(1);
  const { digestTree } = await import(pathToFileURL(launcher).href);
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)));
  console.log(await digestTree(root, files));
`;

export function managedCandidateDigest(workspace, releaseDir, registrationDigest) {
  if (registrationDigest) return { ok: true, digest: registrationDigest };
  const launcher = join(workspace, 'scripts', 'publication-launcher.mjs');
  const result = runStep(process.execPath, ['--input-type=module', '-e', candidateDigestProgram, launcher, releaseDir],
    workspace, {}, true);
  if (!result.ok) return result;
  const digest = result.stdout.trim();
  return /^[a-f0-9]{64}$/.test(digest)
    ? { ok: true, digest }
    : { ok: false, detail: 'managed PDF candidate returned no tree digest' };
}

function runSnapshotStep(command, args, cwd, env, restricted) {
  let diagnosticDir;
  try { diagnosticDir = mkdtempSync(join(tmpdir(), 'ikpk-refresh-diagnostic-')); }
  catch { return runStep(command, args, cwd, { ...env, IKPK_REFRESH_DIAGNOSTIC_FILE: '' }, restricted); }

  const diagnosticFile = join(diagnosticDir, 'snapshot-diagnostics');
  try {
    const result = runStep(command, args, cwd, { ...env, IKPK_REFRESH_DIAGNOSTIC_FILE: diagnosticFile }, restricted);
    if (!result.ok) {
      try {
        const info = lstatSync(diagnosticFile);
        if (!info.isFile() || info.isSymbolicLink() || info.size > 16 * 1024) throw new Error('invalid diagnostic size');
        const value = JSON.parse(readFileSync(diagnosticFile, 'utf8'));
        if (value?.version === 1 && value.failureKind === 'cms-unavailable') result.failureKind = value.failureKind;
        else if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
          result.unlinkedOccurrenceId = String(value);
        }
        else if (value?.version === 1 && Number.isSafeInteger(value.total) && value.total > 0
            && Array.isArray(value.entries) && value.entries.length <= 20) result.diagnostics = value;
      } catch { /* Ordinary failures leave no structured diagnostic. */ }
      if (!result.diagnostics && /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|fetch failed|socket hang up|ECONNRESET/i.test(result.detail ?? '')) {
        result.failureKind = 'cms-unavailable';
      } else if (!result.diagnostics && !result.unlinkedOccurrenceId && !result.failureKind) result.failureKind = 'unknown';
    }
    return result;
  } finally {
    try { rmSync(diagnosticDir, { recursive: true, force: true }); }
    catch { /* The private file only contains the occurrence ID. */ }
  }
}

function removeCaptureBundle(path) {
  try {
    const stat = lstatSync(path);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      chmodSync(path, 0o700);
      for (const name of readdirSync(path)) removeCaptureBundle(join(path, name));
    } else if (!stat.isSymbolicLink()) chmodSync(path, 0o600);
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
}

function removeBuiltOutput(workspace, name) {
  if (!['dist', 'dist-demo193', 'dist-snapshot'].includes(name)) throw new Error('unexpected build output path');
  const web = realpathSync(join(workspace, 'web'));
  const target = join(web, name);
  let info;
  try { info = lstatSync(target); } catch (error) { if (error?.code === 'ENOENT') return; throw error; }
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(target) !== target) {
    throw new Error('build output is not a direct real directory');
  }
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8').split('\n').filter(Boolean).map((line) => {
    const field = line.split(' ')[4];
    if (!field) throw new Error('mount table is malformed');
    return field.replace(/\\([0-7]{3})/g, (_match, value) => String.fromCharCode(parseInt(value, 8)));
  });
  if (mounts.some((mount) => mount === target || mount.startsWith(`${target}/`))) {
    throw new Error('build output contains a mount point');
  }
  rmSync(target, { recursive: true });
}

export async function executeRefresh({ registryReader = historicalRegistryEnvironment } = {}) {
  const workspace = process.env.IKPK_BUILD_WORKSPACE;
  const webRoot = process.env.IKPK_WEB_ROOT;
  if (!webRoot || !isAbsolute(webRoot)) throw new Error('site root is invalid');
  return withPublicationLock(publicationLockPath(process.env), async (lockFd) => {
    for (const name of ['.publication-pending.json', '.publication-preparation.json']) {
      try { lstatSync(join(webRoot, name)); throw new Error('host publication remains unresolved'); }
      catch (error) { if (error?.code !== 'ENOENT') throw error; }
    }
    const loaded = readStateFile(statePath(), webRoot);
    const owner = Number(process.env.IKPK_REFRESH_OWNER_PID);
    const token = process.env.IKPK_REFRESH_OPERATION_TOKEN;
    if (!loaded.readable || loaded.record?.status !== 'running' || loaded.record?.phase !== 'starting'
        || loaded.record?.pid !== owner || !/^[a-f0-9]{32}$/.test(token || '')
        || loaded.record?.refreshOperationToken !== token) {
      throw new Error('site refresh intent changed before the worker acquired the destination lock');
    }
    const intent = { ...loaded.record };
    delete intent.refreshOperationToken;
    writeState({ ...intent, pid: process.pid, workerPid: process.pid });
    const refreshMetadata = Number.isSafeInteger(intent.startedByAdminId) && intent.startedByAdminId > 0
      ? { startedByAdminId: intent.startedByAdminId } : {};
    return executeRefreshUnderLock(workspace, webRoot, registryReader, lockFd, refreshMetadata);
  }, { wait: true });
}

async function executeRefreshUnderLock(workspace, webRoot, registryReader, lockFd, refreshMetadata) {
  let result;
  let buildOutputName = null;
  let historicalRegistry;
  let registrationConfirmation;
  let managedCandidate;
  const web = join(workspace, 'web');
  const snapshotDir = join(web, '.snapshot');
  const readSnapshot = () => readFileSync(join(snapshotDir, 'snapshot.json'));
  const checkRegistration = (mode, releaseDir, snapshotSha, buildNow, treeDigest) =>
    runStep(process.execPath, [join(web, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
      'scripts/check-staging194-registration-links.ts', mode, releaseDir, snapshotDir, snapshotSha, buildNow,
      ...(treeDigest ? [treeDigest] : [])], web, {}, true);
  const historyRequired = process.env.IKPK_CAPTURE_PROFILE === 'staging194' || process.env.INITIAL_PROD_PROFILE === '1';
  result = await runRefresh({
      webRoot,
      pid: process.pid,
      now: () => new Date().toISOString(),
      write: (record) => writeState({ ...record, ...refreshMetadata, ...(record.status === 'succeeded'
        ? { cleanupPending: true, buildArtifactsCleanupPending: true } : {}) }),
      workspaceReady: () => workspaceReady(workspace),
      capture: () => {
        historicalRegistry = registryReader({ required: historyRequired, requireCohort: historyRequired });
        const historyEnv = { CONTENT_HISTORICAL_EXCEPTIONS_FILE: '', CONTENT_HISTORICAL_EXCEPTIONS_SHA256: '', ...historicalRegistry };
        mkdirSync(snapshotDir, { recursive: true });
        let source;
        try {
          source = refreshCaptureSource(process.env);
        } catch (error) {
          return { ok: false, detail: error.message };
        }
        if (source) {
          const operationId = `content-${Date.now()}-${process.pid}`;
          const captureRoot = source.captureRoot ?? mkdtempSync(join(tmpdir(), 'ikpk-refresh-capture-'));
          const bundle = join(captureRoot, operationId);
          const helper = join(workspace, 'cms', 'scripts', 'capture-staging194.py');
          const sealer = join(workspace, 'scripts', 'lib', 'seal-staging193-capture.mjs');
          const captureEnv = {
            IKPK_CAPTURE_PROFILE: source.profile,
            IKPK_VERIFY_URL: source.verifyUrl,
            IKPK_CAPTURE_DATABASE: source.database,
            IKPK_CAPTURE_MEDIA: source.media,
            IKPK_CAPTURE_ROOT: captureRoot,
            IKPK_MEDIA_CACHE: source.staticMedia,
          };
          const captureArgs = source.profile === 'staging194' ? [bundle] : ['--profile', source.profile, bundle];
          try {
            const captured = runStep('python3', [helper, operationId], workspace, captureEnv, true);
            if (!captured.ok) return captured;
            const sealed = runStep(process.execPath, [sealer, bundle, operationId, source.sourceSha,
              join(workspace, 'cms', 'src'), source.profile, ...source.ciArgs], workspace, {}, true);
            if (!sealed.ok) return sealed;
            return runSnapshotStep(
              process.execPath,
              [join(workspace, 'web', 'node_modules', 'tsx', 'dist', 'cli.mjs'),
                'scripts/capture-content-snapshot.ts', '--server-capture', ...captureArgs],
              join(workspace, 'web'),
              { CONTENT_SNAPSHOT_DIR: snapshotDir, CMS_URL: '', CMS_TOKEN: '', STRAPI_URL: '', STRAPI_API_TOKEN: '', ...historyEnv },
              true,
            );
          } finally {
            removeCaptureBundle(source.captureRoot ? bundle : captureRoot);
          }
        }
        return runSnapshotStep(
          process.execPath,
          [join(workspace, 'web', 'node_modules', 'tsx', 'dist', 'cli.mjs'), 'scripts/capture-content-snapshot.ts'],
          join(workspace, 'web'),
          {
            CONTENT_SNAPSHOT_DIR: snapshotDir,
            CMS_URL: process.env.CMS_URL || 'http://127.0.0.1:1337',
            CMS_TOKEN: process.env.CMS_TOKEN || '',
            ...historyEnv,
          },
        );
      },
      reuseDerivatives: () => reuseDerivatives(workspace, process.env.IKPK_MEDIA_CACHE),
      build: async () => {
        const staging194 = process.env.IKPK_CAPTURE_PROFILE === 'staging194';
        const production = process.env.INITIAL_PROD_PROFILE === '1';
        try {
          if (JSON.stringify(registryReader({ required: historyRequired, requireCohort: historyRequired })) !== JSON.stringify(historicalRegistry)) return { ok: false, detail: 'historical registry changed after capture' };
        } catch (error) { return { ok: false, detail: error.message }; }
        const historyEnv = { CONTENT_HISTORICAL_EXCEPTIONS_FILE: '', CONTENT_HISTORICAL_EXCEPTIONS_SHA256: '', ...historicalRegistry };
        const buildNow = staging194 ? new Date().toISOString() : undefined;
        let snapshotSha;
        if (staging194) {
          try {
            snapshotSha = createHash('sha256').update(readSnapshot()).digest('hex');
          } catch {
            return { ok: false, detail: 'staging194 registration snapshot is unreadable' };
          }
        }
        const buildEnv = siteBuildEnv(workspace, staging194, production, process.env, historyEnv);
        if (buildNow) buildEnv.SEMINAR_BUILD_NOW = buildNow;
        const built = runSnapshotStep('npm', ['run', ...(staging194
          ? ['build:demo193', '--', '--staging194-registration-links'] : ['build'])],
          web, buildEnv, staging194 || production);
        if (!built.ok) return built;
        try {
          if (JSON.stringify(registryReader({ required: historyRequired, requireCohort: historyRequired })) !== JSON.stringify(historicalRegistry)) return { ok: false, detail: 'historical registry changed during build' };
        } catch (error) { return { ok: false, detail: error.message }; }
        const commit = installedCommit(webRoot, process.env.IKPK_INSTALLED_COMMIT);
        let snapshotId;
        try {
          snapshotId = JSON.parse(readSnapshot()).snapshotId;
        } catch {
          snapshotId = null;
        }
        const identity = releaseIdentity({ commit, snapshotId });
        if (!identity) return { ok: false, detail: 'снимок без snapshotId или нет commit установленного кода' };
        const releaseId = `content-${Date.now()}`;
        const output = staging194 ? 'dist-demo193' : 'dist';
        buildOutputName = output;
        const dist = join(web, output);
        const managed = existsSync(join(dist, '.ikpk-managed-pdfs.json'));
        if (!managed && existsSync(join(webRoot, 'current', '.ikpk-managed-pdfs.json'))) {
          return { ok: false, detail: 'В кандидате отсутствуют опубликованные версии PDF.' };
        }
        const releaseDir = publishTree(dist, webRoot, releaseId, identity, managed);
        const role = buildEnv.PAYMENT_ROLE ?? process.env.PAYMENT_ROLE;
        const terms = role === 'prod' || role === 'stand'
          ? stagePaymentTerms(web, webRoot, releaseId, releaseDir, managed)
          : undefined;
        if (staging194) {
          const checked = checkRegistration('check', releaseDir, snapshotSha, buildNow);
          if (!checked.ok) return checked;
          const digest = checked.stdout?.trim() ?? '';
          if (!/^[a-f0-9]{64}$/.test(digest)) return { ok: false, detail: 'registration check returned no tree digest' };
          registrationConfirmation = { releaseDir, snapshotSha, buildNow, digest };
        }
        if (managed) {
          const hashed = managedCandidateDigest(workspace, releaseDir, registrationConfirmation?.digest);
          if (!hashed.ok) return hashed;
          managedCandidate = { releaseDir, terms, treeDigest: hashed.digest };
        }
        return { ok: true, releaseId, identity };
      },
      canVerify: () => Boolean(process.env.IKPK_VERIFY_URL),
      readCurrent: () => readlinkSync(join(webRoot, 'current')),
      validateCandidate: () => registrationConfirmation
        ? checkRegistration('confirm', registrationConfirmation.releaseDir, registrationConfirmation.snapshotSha,
          registrationConfirmation.buildNow, registrationConfirmation.digest)
        : { ok: true },
      switchRelease: (releaseId, expectedPrevious) => managedCandidate
        ? handoffManagedRelease(lockFd, { releaseId, expectedCurrent: expectedPrevious, treeDigest: managedCandidate.treeDigest })
        : switchCurrent(webRoot, releaseId, expectedPrevious),
      verify: (expected) =>
        verifyRelease({
          url: process.env.IKPK_VERIFY_URL,
          expected,
          host: process.env.IKPK_VERIFY_HOST,
          fetchImpl: globalThis.fetch,
        }),
  });
  if (result?.status === 'succeeded' && buildOutputName) {
    try {
      if (managedCandidate?.terms) rmSync(managedCandidate.terms, { recursive: true, force: true });
      if (managedCandidate) rmSync(managedCandidate.releaseDir, { recursive: true, force: true });
      removeBuiltOutput(workspace, buildOutputName);
      removeBuiltOutput(workspace, 'dist-snapshot');
      writeCleanupState(result.releaseId, { buildArtifactsCleanupPending: false });
    }
    catch { result = { ...result, buildArtifactsCleanupPending: true }; }
  }
  if (result?.status === 'succeeded') {
    let cleanupRequestPending = false;
    try {
      writeJsonAtomic(join(dirname(statePath()), 'cleanup.request'), {
        version: 1, releaseId: result.releaseId, requestedAt: new Date().toISOString(),
      });
    } catch {
      cleanupRequestPending = true;
    }
    result = { ...result, cleanupPending: result.cleanupPending !== false,
      cleanupRequestPending, buildArtifactsCleanupPending: result.buildArtifactsCleanupPending || false };
  }
  return result;
}
