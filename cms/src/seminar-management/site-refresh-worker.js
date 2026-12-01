import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  childEnvironment,
  handoffManagedRelease,
  historicalRegistryEnvironment,
  installedCommit,
  publicationLockPath,
  publishTree,
  redact,
  refreshStatePath,
  releaseIdentity,
  reuseDerivatives,
  runRefresh,
  readStateFile,
  siteBuildEnv,
  switchCurrent,
  withPublicationLock,
  verifyRelease,
  workspaceReady,
  writeJsonAtomic,
} from './site-refresh-operation.js';

function statePath() {
  return refreshStatePath(process.env);
}

function writeState(record) {
  // Keep the detached worker identity in terminal records too: an operator may
  // observe the terminal write just before this process exits and releases its lock.
  writeJsonAtomic(statePath(), { ...record, workerPid: process.pid });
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

function runSnapshotStep(command, args, cwd, env, restricted) {
  let diagnosticDir;
  try { diagnosticDir = mkdtempSync(join(tmpdir(), 'ikpk-refresh-diagnostic-')); }
  catch { return runStep(command, args, cwd, { ...env, IKPK_REFRESH_DIAGNOSTIC_FILE: '' }, restricted); }

  const diagnosticFile = join(diagnosticDir, 'unlinked-occurrence');
  try {
    const result = runStep(command, args, cwd, { ...env, IKPK_REFRESH_DIAGNOSTIC_FILE: diagnosticFile }, restricted);
    if (!result.ok) {
      try {
        const id = readFileSync(diagnosticFile, 'utf8');
        if (/^[1-9][0-9]{0,15}$/.test(id) && Number.isSafeInteger(Number(id))) result.unlinkedOccurrenceId = id;
      } catch { /* Ordinary failures leave no structured diagnostic. */ }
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
    return executeRefreshUnderLock(workspace, webRoot, registryReader, lockFd);
  }, { wait: true });
}

async function executeRefreshUnderLock(workspace, webRoot, registryReader, lockFd) {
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
      write: (record) => writeState(record.status === 'succeeded'
        ? { ...record, cleanupPending: true, buildArtifactsCleanupPending: true } : record),
      workspaceReady: () => workspaceReady(workspace),
      capture: () => {
        historicalRegistry = registryReader({ required: historyRequired, requireCohort: historyRequired });
        const historyEnv = { CONTENT_HISTORICAL_EXCEPTIONS_FILE: '', CONTENT_HISTORICAL_EXCEPTIONS_SHA256: '', ...historicalRegistry };
        mkdirSync(snapshotDir, { recursive: true });
        if (process.env.IKPK_CAPTURE_PROFILE === 'staging194') {
          if (process.env.IKPK_VERIFY_URL !== 'https://194.226.99.10/release.json'
              || !process.env.IKPK_CAPTURE_DATABASE || !process.env.IKPK_CAPTURE_MEDIA
              || process.env.IKPK_MEDIA_CACHE !== '/var/www/ikpk/current/media'
              || !process.env.IKPK_CAPTURE_ROOT || !/^[0-9a-f]{40}$/.test(process.env.IKPK_INSTALLED_COMMIT || '')) {
            return { ok: false, detail: 'staging194 server capture is not safely configured' };
          }
          const operationId = `content-${Date.now()}-${process.pid}`;
          const bundle = join(process.env.IKPK_CAPTURE_ROOT, operationId);
          const helper = join(process.env.IKPK_BUILD_WORKSPACE, 'cms', 'scripts', 'capture-staging194.py');
          const sealer = join(process.env.IKPK_BUILD_WORKSPACE, 'scripts', 'lib', 'seal-staging193-capture.mjs');
          const captureEnv = {
            IKPK_CAPTURE_PROFILE: 'staging194',
            IKPK_VERIFY_URL: 'https://194.226.99.10/release.json',
            IKPK_CAPTURE_DATABASE: process.env.IKPK_CAPTURE_DATABASE,
            IKPK_CAPTURE_MEDIA: process.env.IKPK_CAPTURE_MEDIA,
            IKPK_CAPTURE_ROOT: process.env.IKPK_CAPTURE_ROOT,
            IKPK_MEDIA_CACHE: process.env.IKPK_MEDIA_CACHE,
          };
          let result;
          try {
            result = runStep('python3', [helper, operationId], workspace, captureEnv, true);
            if (!result.ok) return result;
            result = runStep(process.execPath, [sealer, bundle, operationId, process.env.IKPK_INSTALLED_COMMIT,
              join(workspace, 'cms', 'src'), 'staging194'], workspace, {}, true);
            if (!result.ok) return result;
            return runSnapshotStep(
              process.execPath,
              [join(workspace, 'web', 'node_modules', 'tsx', 'dist', 'cli.mjs'),
                'scripts/capture-content-snapshot.ts', '--server-capture', bundle],
              join(workspace, 'web'),
              { CONTENT_SNAPSHOT_DIR: snapshotDir, CMS_URL: '', CMS_TOKEN: '', STRAPI_URL: '', STRAPI_API_TOKEN: '', ...historyEnv },
              true,
            );
          } finally {
            removeCaptureBundle(bundle);
          }
        }
        if (process.env.IKPK_CAPTURE_PROFILE) return { ok: false, detail: 'unsupported server capture profile' };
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
        if (staging194) {
          const checked = checkRegistration('check', releaseDir, snapshotSha, buildNow);
          if (!checked.ok) return checked;
          const digest = checked.stdout?.trim() ?? '';
          if (!/^[a-f0-9]{64}$/.test(digest)) return { ok: false, detail: 'registration check returned no tree digest' };
          registrationConfirmation = { releaseDir, snapshotSha, buildNow, digest };
        }
        if (managed) {
          const { digestTree } = await import(pathToFileURL(join(workspace, 'scripts', 'publication-launcher.mjs')).href);
          const paths = readdirSync(releaseDir, { recursive: true, withFileTypes: true });
          const names = paths.filter((entry) => !entry.isDirectory())
            .map((entry) => relative(releaseDir, join(entry.parentPath, entry.name)));
          managedCandidate = { releaseDir, treeDigest: registrationConfirmation?.digest ?? await digestTree(releaseDir, names) };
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
