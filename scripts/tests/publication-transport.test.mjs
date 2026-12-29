import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fork, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync, cpSync, renameSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createSshTransport } from '../publication-transport.mjs';
import { createTestAuthorizer } from './fixtures/transport-authorization.mjs';

const fixtureDir = fileURLToPath(new URL('./fixtures/', import.meta.url));
const newBody = 'VERIFIED-STATIC-PAYLOAD-0123456789-ABCDEFGHIJKLMNO';
const oldBody = 'previous verified release';
const options = { timeout: 15000 };

// Independent oracle for the public digest format agreed with the coordinator.
function digest(root) {
  const files = [];
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.push(relative(root, path));
    }
  }
  walk(root);
  const hash = createHash('sha256');
  for (const path of files.sort()) {
    const bytes = readFileSync(join(root, path));
    hash.update(`${Buffer.byteLength(path)}:`).update(path).update(`${bytes.length}:`).update(bytes);
  }
  return hash.digest('hex');
}

function completeJsonLines(contents) {
  const lines = contents.split('\n');
  lines.pop(); // A concurrent writer may not have completed its last record yet.
  return lines.filter(Boolean).map((line) => JSON.parse(line));
}

function managedSource(root, name, { pdf = true, offer = true, wrongPdfDigest = false, nonPdf = false,
  duplicateManifestKey = false, body = `${name} charter`, path = 'docs/charter.pdf',
  alias = '/media/charter-legacy.pdf', signedRoute = '/documents/signed-offer.pdf', offerUrl = signedRoute,
  offerBody = 'shared signed offer' } = {}) {
  const sourceDir = join(root, `managed-${name}`);
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(join(sourceDir, 'index.html'), `<a href="${signedRoute}">Offer</a>`);
  const pdfBytes = nonPdf ? Buffer.from(`${body} is not a PDF\n`) : Buffer.from(`%PDF-1.7\n${body}\n%%EOF\n`);
  const offerBytes = Buffer.from(`%PDF-1.7\n${offerBody}\n%%EOF\n`);
  if (pdf) {
    mkdirSync(dirname(join(sourceDir, path)), { recursive: true });
    writeFileSync(join(sourceDir, path), pdfBytes);
  }
  if (offer) {
    const offerPath = join(sourceDir, signedRoute);
    mkdirSync(dirname(offerPath), { recursive: true });
    writeFileSync(offerPath, offerBytes);
  }
  const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const active = [{ url: `/${path}`, sha256: wrongPdfDigest ? sha256(Buffer.from('different PDF bytes')) : sha256(pdfBytes), aliases: [alias] },
    { url: signedRoute, sha256: sha256(offerBytes), aliases: [] }];
  const manifest = {
    version: 1,
    active,
    offerUrl,
  };
  const serializedManifest = JSON.stringify(manifest);
  writeFileSync(join(sourceDir, '.ikpk-managed-pdfs.json'), duplicateManifestKey
    ? serializedManifest.replace('"version":1', '"version":1,"version":1') : serializedManifest);
  return sourceDir;
}

function managedOperation(f, sourceDir, releaseId, publicationId) {
  return { ...f.operation, releaseId, publicationId, snapshotId: `snapshot-${releaseId}`, treeDigest: digest(sourceDir) };
}

test('connection log reader ignores only an incomplete trailing record', () => {
  assert.deepEqual(completeJsonLines('{"pid":1}\n{"pid":'), [{ pid: 1 }]);
  assert.throws(() => completeJsonLines('{bad}\n'), SyntaxError);
});

function setup(t, fault = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'ikpk-transport-'));
  const root = join(temp, 'remote releases with spaces');
  const source = join(temp, 'source');
  const old = join(root, 'releases', 'old');
  mkdirSync(old, { recursive: true });
  mkdirSync(join(root, 'shared', 'site-refresh'), { recursive: true });
  mkdirSync(join(source, 'assets'), { recursive: true });
  writeFileSync(join(old, 'index.html'), oldBody);
  writeFileSync(join(root, '.publication.lock'), '');
  chmodSync(join(root, '.publication.lock'), 0o600);
  writeFileSync(join(source, 'index.html'), newBody);
  writeFileSync(join(source, 'assets', 'κείμενο with space.txt'), Buffer.from([0, 1, 128, 255, 10]));
  writeFileSync(join(source, 'release.json'), JSON.stringify({ commit: 'a'.repeat(40), snapshotId: 'snapshot-new' }));
  symlinkSync('releases/old', join(root, 'current'));
  const knownHostsFile = join(temp, 'known_hosts');
  writeFileSync(knownHostsFile, '# isolated fixture; never used by a real SSH process\n');
  const logPath = join(temp, 'ssh.jsonl');
  writeFileSync(logPath, '');
  const config = {
    host: 'transport.test.invalid', user: 'deploy', root, destinationId: 'stand', knownHostsFile,
    sshCommand: [process.execPath, join(fixtureDir, 'fake-ssh.mjs'), logPath, JSON.stringify(fault)],
  };
  const operation = {
    publicationId: 'operation-new', releaseId: 'new', destinationId: 'stand',
    commit: 'a'.repeat(40), snapshotId: 'snapshot-new', treeDigest: digest(source),
  };
  config.authorize = createTestAuthorizer(operation);
  const transport = createSshTransport(config);
  const pendingPath = join(root, '.publication-pending.json');
  const connections = () => completeJsonLines(readFileSync(logPath, 'utf8'));
  t.after(() => {
    for (const entry of connections().filter((entry) => entry.kind === 'connection')) {
      try { process.kill(entry.pid, 'SIGTERM'); } catch { /* The fake SSH already finished. */ }
    }
    rmSync(temp, { recursive: true, force: true });
  });
  return {
    root, source, old, config, operation, transport, pendingPath, connections,
    active: () => basename(realpathSync(join(root, 'current'))),
    stage: (session, overrides = {}) => session.stage({ releaseId: 'new', sourceDir: source, expectedDigest: operation.treeDigest, ...overrides }),
    activate: (session, recordIndex = async () => {}, overrides = {}) => session.activate({ releaseId: 'new', operation, recordIndex, ...overrides }),
  };
}

for (const [caseName, optionsForCandidate] of [
  ['wrong digest for active PDF bytes', { wrongPdfDigest: true }],
  ['missing active PDF bytes', { pdf: false }],
  ['digest-matched bytes without a PDF signature', { nonPdf: true }],
  ['duplicate JSON object keys', { duplicateManifestKey: true }],
  ['missing signed offer route', {}],
]) test(`managed PDF admission refuses a sealed candidate with ${caseName} before switching`, options, async (t) => {
  const f = setup(t);
  const sourceDir = managedSource(f.root, caseName.replaceAll(' ', '-'), caseName === 'missing signed offer route'
    ? { ...optionsForCandidate, offerUrl: '/uploads/unlisted-signed-offer.pdf' } : optionsForCandidate);
  const operation = managedOperation(f, sourceDir, 'candidate', `managed-${caseName.replaceAll(' ', '-')}`);
  let admissionError;
  await f.transport.withLock(async (session) => {
    await session.stage({ releaseId: operation.releaseId, sourceDir, expectedDigest: operation.treeDigest });
    try { await session.activate({ releaseId: operation.releaseId, operation, recordIndex: async () => {} }); }
    catch (error) { admissionError = error; }
  });
  assert.equal(f.active(), 'old', 'candidate refusal must leave the previous tree active');
  assert.match(admissionError?.message ?? '', /PDF|offer|manifest|document|digest|route|duplicate|JSON/i);
});

for (const rawRoute of [
  { alias: '/uploads/charter-legacy.pdf' },
  { signedRoute: '/uploads/signed-offer.pdf' },
]) test(`standalone transport refuses a raw PDF route without host routing: ${Object.values(rawRoute)[0]}`, options, async (t) => {
  const f = setup(t);
  const sourceDir = managedSource(f.root, 'raw-alias', rawRoute);
  const operation = managedOperation(f, sourceDir, 'raw-alias', 'managed-raw-alias');
  await f.transport.withLock(async (session) => {
    await session.stage({ releaseId: operation.releaseId, sourceDir, expectedDigest: operation.treeDigest });
    await assert.rejects(session.activate({ releaseId: operation.releaseId, operation, recordIndex: async () => {} }),
      /raw media aliases require the managed PDF host helper/);
  });
  assert.equal(f.active(), 'old');
});

test('confirmed rollback refuses a prior generation whose managed PDF routes were retired by replacement', options, async (t) => {
  const f = setup(t);
  const sourceA = managedSource(f.root, 'A', { path: 'docs/charter-a.pdf', alias: '/media/charter-a-legacy.pdf' });
  const sourceB = managedSource(f.root, 'B', { path: 'docs/charter-b.pdf', alias: '/media/charter-b-legacy.pdf' });
  const operationA = managedOperation(f, sourceA, 'release-a', 'managed-publication-a');
  const operationB = managedOperation(f, sourceB, 'release-b', 'managed-publication-b');
  let rollbackError;
  await f.transport.withLock(async (session) => {
    await session.stage({ releaseId: operationA.releaseId, sourceDir: sourceA, expectedDigest: operationA.treeDigest });
    await session.activate({ releaseId: operationA.releaseId, operation: operationA, recordIndex: async () => {} });
    await session.stage({ releaseId: operationB.releaseId, sourceDir: sourceB, expectedDigest: operationB.treeDigest });
    await session.activate({ releaseId: operationB.releaseId, operation: operationB, recordIndex: async () => {} });
    try {
      await session.rollback({ releaseId: operationA.releaseId, expectedDigest: operationA.treeDigest,
        operation: { ...operationA, publicationId: 'confirmed-rollback-a' }, recordIndex: async () => {} });
    } catch (error) { rollbackError = error; }
  });
  assert.equal(f.active(), operationB.releaseId, 'incompatible rollback must preserve the newer generation');
  assert.match(rollbackError?.message ?? '', /retired|incompatib|managed|document|route/i);
});

test('managed PDF admission refuses changing bytes under a retained URL', options, async (t) => {
  const f = setup(t);
  const sourceA = managedSource(f.root, 'retarget-a', { path: 'docs/charter-a.pdf' });
  const sourceB = managedSource(f.root, 'retarget-b', {
    path: 'docs/charter-b.pdf', offerBody: 'replacement signed offer bytes',
  });
  const operationA = managedOperation(f, sourceA, 'retarget-release-a', 'managed-retarget-a');
  const operationB = managedOperation(f, sourceB, 'retarget-release-b', 'managed-retarget-b');
  let admissionError;
  await f.transport.withLock(async (session) => {
    await session.stage({ releaseId: operationA.releaseId, sourceDir: sourceA, expectedDigest: operationA.treeDigest });
    await session.activate({ releaseId: operationA.releaseId, operation: operationA, recordIndex: async () => {} });
    await session.stage({ releaseId: operationB.releaseId, sourceDir: sourceB, expectedDigest: operationB.treeDigest });
    try { await session.activate({ releaseId: operationB.releaseId, operation: operationB, recordIndex: async () => {} }); }
    catch (error) { admissionError = error; }
  });
  assert.equal(f.active(), operationA.releaseId, 'retargeting a retained offer URL must leave A active');
  assert.match(admissionError?.message ?? '', /retarget|different bytes/i);
});

test('managed PDF admission refuses a managed current whose retirement history is missing', options, async (t) => {
  const f = setup(t);
  const sourceA = managedSource(f.root, 'missing-history-a', { path: 'docs/history-a.pdf' });
  const sourceB = managedSource(f.root, 'missing-history-b', { path: 'docs/history-b.pdf' });
  const operationA = managedOperation(f, sourceA, 'history-release-a', 'managed-history-a');
  const operationB = managedOperation(f, sourceB, 'history-release-b', 'managed-history-b');
  await f.transport.withLock(async (session) => {
    await session.stage({ releaseId: operationA.releaseId, sourceDir: sourceA, expectedDigest: operationA.treeDigest });
    await session.activate({ releaseId: operationA.releaseId, operation: operationA, recordIndex: async () => {} });
  });
  unlinkSync(join(f.root, '.managed-pdf-state.json'));
  let admissionError;
  await f.transport.withLock(async (session) => {
    await session.stage({ releaseId: operationB.releaseId, sourceDir: sourceB, expectedDigest: operationB.treeDigest });
    try { await session.activate({ releaseId: operationB.releaseId, operation: operationB, recordIndex: async () => {} }); }
    catch (error) { admissionError = error; }
  });
  assert.equal(f.active(), operationA.releaseId);
  assert.match(admissionError?.message ?? '', /history.*missing|state.*restore/i);
});

test('managed PDF admission accepts a direct absolute current target', options, async (t) => {
  const f = setup(t);
  unlinkSync(join(f.root, 'current'));
  symlinkSync(f.old, join(f.root, 'current'));
  const source = managedSource(f.root, 'absolute-current', { path: 'docs/absolute-current.pdf' });
  const operation = managedOperation(f, source, 'absolute-current-release', 'managed-absolute-current');
  await f.transport.withLock(async (session) => {
    await session.stage({ releaseId: operation.releaseId, sourceDir: source, expectedDigest: operation.treeDigest });
    await session.activate({ releaseId: operation.releaseId, operation, recordIndex: async () => {} });
  });
  assert.equal(f.active(), operation.releaseId);
});

test('managed PDF intent keeps the raw current symlink identity as a compare-and-swap proof', options, async (t) => {
  const f = setup(t);
  unlinkSync(join(f.root, 'current'));
  symlinkSync(f.old, join(f.root, 'current'));
  const source = managedSource(f.root, 'absolute-current-cas', { path: 'docs/absolute-current-cas.pdf' });
  const operation = managedOperation(f, source, 'absolute-current-cas-release', 'managed-absolute-current-cas');
  let activationError;
  await f.transport.withLock(async (session) => {
    await session.stage({ releaseId: operation.releaseId, sourceDir: source, expectedDigest: operation.treeDigest });
    try {
      await session.activate({ releaseId: operation.releaseId, operation, recordIndex: async () => {},
        beforeActivate: async () => {
          unlinkSync(join(f.root, 'current'));
          symlinkSync('releases/old', join(f.root, 'current'));
        },
      });
    } catch (error) { activationError = error; }
  });
  assert.match(activationError?.message ?? '', /current.*changed|pointer.*proof/i);
  assert.equal(f.active(), 'old', 'changing link spelling invalidates the prepared inode proof');
  await assert.rejects(f.transport.recover({ recordIndex: async () => assert.fail('changed pointer cannot be indexed') }),
    /current|release|managed PDF/i);
  assert.equal(f.active(), 'old');
  assert.equal(existsSync(f.pendingPath), true, 'ambiguous pointer identity stays recoverable only after operator repair');
});

test('managed PDF recovery uses the durable intent when the generic phase record is absent', options, async (t) => {
  const f = setup(t);
  const source = managedSource(f.root, 'intent-only', { path: 'docs/intent-only.pdf' });
  const operation = managedOperation(f, source, 'intent-only-release', 'managed-intent-only');
  await assert.rejects(f.transport.withLock(async (session) => {
    await session.stage({ releaseId: operation.releaseId, sourceDir: source, expectedDigest: operation.treeDigest });
    await session.activate({ releaseId: operation.releaseId, operation, recordIndex: async () => {},
      beforeActivate: async () => {
        const state = JSON.parse(readFileSync(join(f.root, '.managed-pdf-state.json'), 'utf8'));
        assert.equal(state.intent.op.publicationId, operation.publicationId);
        unlinkSync(join(f.root, '.publication-preparation.json'));
        const pid = f.connections().filter((entry) => entry.kind === 'connection').at(-1).pid;
        process.kill(pid, 'SIGTERM');
        for (let attempt = 0; attempt < 1000; attempt++) {
          try { process.kill(pid, 0); }
          catch (error) { if (error.code === 'ESRCH') return; throw error; }
          await delay(5);
        }
        assert.fail('the injected SSH loss did not terminate its process');
      },
    });
  }), /SSH|session|stream|closed/i);
  assert.equal(f.active(), 'old');
  assert.equal(existsSync(join(f.root, '.publication-pending.json')), true);
  await f.transport.recover({ recordIndex: async () => assert.fail('uncommitted operation cannot be indexed') });
  assert.equal(f.active(), 'old');
  assert.equal(existsSync(join(f.root, '.publication-pending.json')), false);
  const state = JSON.parse(readFileSync(join(f.root, '.managed-pdf-state.json'), 'utf8'));
  assert.equal(state.intent, null);
});

test('interrupted managed cancellation completes without validating restored scratch bytes', options, async (t) => {
  const f = setup(t);
  const source = managedSource(f.root, 'cancel-retry', { path: 'docs/cancel-retry.pdf' });
  const operation = managedOperation(f, source, 'cancel-retry-release', 'managed-cancel-retry');
  await assert.rejects(f.transport.withLock(async (session) => {
    await session.stage({ releaseId: operation.releaseId, sourceDir: source, expectedDigest: operation.treeDigest });
    await session.activate({ releaseId: operation.releaseId, operation, recordIndex: async () => {},
      beforeActivate: async () => {
        const pid = f.connections().filter((entry) => entry.kind === 'connection').at(-1).pid;
        process.kill(pid, 'SIGTERM');
        for (let attempt = 0; attempt < 1000; attempt++) {
          try { process.kill(pid, 0); }
          catch (error) { if (error.code === 'ESRCH') return; throw error; }
          await delay(5);
        }
        assert.fail('the injected SSH loss did not terminate its process');
      },
    });
  }), /SSH|session|stream|closed/i);

  const statePath = join(f.root, '.managed-pdf-state.json');
  const intent = JSON.parse(readFileSync(statePath, 'utf8')).intent;
  const release = join(f.root, 'releases', operation.releaseId);
  const quarantine = join(f.root, intent.quarantine);
  mkdirSync(dirname(quarantine), { recursive: true, mode: 0o700 });
  renameSync(release, quarantine);
  renameSync(join(f.root, '.managed-pdf-sealed', `.pending-${operation.releaseId}`), release);
  rmSync(release, { recursive: true, force: true });
  renameSync(quarantine, release);
  writeFileSync(join(release, 'docs/cancel-retry.pdf'), Buffer.from('%PDF-1.7\nmutated restored scratch\n%%EOF\n'));

  await f.transport.recover({ recordIndex: async () => assert.fail('uncommitted operation cannot be indexed') });
  assert.equal(f.active(), 'old');
  assert.equal(existsSync(join(f.root, '.publication-pending.json')), false);
  assert.equal(JSON.parse(readFileSync(statePath, 'utf8')).intent, null);
});

test('managed PDF manifest retains an exact Cyrillic legacy alias', options, async (t) => {
  const f = setup(t);
  const alias = '/terms/Пользовательское_соглашение_и_политика_конфиденциальности.pdf';
  const source = managedSource(f.root, 'cyrillic-alias', { path: 'docs/current-policy.pdf', alias });
  const operation = managedOperation(f, source, 'cyrillic-alias-release', 'managed-cyrillic-alias');
  await f.transport.withLock(async (session) => {
    await session.stage({ releaseId: operation.releaseId, sourceDir: source, expectedDigest: operation.treeDigest });
    await session.activate({ releaseId: operation.releaseId, operation, recordIndex: async () => {} });
  });
  const manifest = JSON.parse(readFileSync(join(f.root, 'current', '.ikpk-managed-pdfs.json'), 'utf8'));
  assert.equal(manifest.active[0].aliases[0], alias);
});

test('managed PDF activation serves the accepted bytes after the staged candidate changes during final validation', options, async (t) => {
  const f = setup(t);
  const source = managedSource(f.root, 'accepted', { path: 'docs/charter-accepted.pdf' });
  const operation = managedOperation(f, source, 'accepted-release', 'accepted-publication');
  const acceptedBytes = readFileSync(join(source, 'docs/charter-accepted.pdf'));
  const candidatePdf = join(f.root, 'releases', operation.releaseId, 'docs/charter-accepted.pdf');

  await f.transport.withLock(async (session) => {
    await session.stage({ releaseId: operation.releaseId, sourceDir: source, expectedDigest: operation.treeDigest });
    await session.activate({ releaseId: operation.releaseId, operation, recordIndex: async () => {}, beforeActivate: async () => {
      assert.deepEqual(readFileSync(candidatePdf), acceptedBytes, 'admission has validated the staged candidate');
      writeFileSync(candidatePdf, Buffer.from('%PDF-1.7\nchanged after validation\n%%EOF\n'));
    } });
  });

  assert.equal(f.active(), operation.releaseId);
  assert.deepEqual(readFileSync(join(f.root, 'current', 'docs/charter-accepted.pdf')), acceptedBytes,
    'the activated public route must resolve to the immutable bytes that passed admission');
});

test('recovery after a committed managed PDF replacement keeps retired routes closed', options, async (t) => {
  const f = setup(t);
  const sourceA = managedSource(f.root, 'recovery-a', { path: 'docs/charter-a.pdf', alias: '/media/charter-a-legacy.pdf' });
  const sourceB = managedSource(f.root, 'recovery-b', { path: 'docs/charter-b.pdf', alias: '/media/charter-b-legacy.pdf' });
  const operationA = managedOperation(f, sourceA, 'release-a', 'managed-publication-a');
  const operationB = managedOperation(f, sourceB, 'release-b', 'managed-publication-b');

  await f.transport.withLock(async (session) => {
    await session.stage({ releaseId: operationA.releaseId, sourceDir: sourceA, expectedDigest: operationA.treeDigest });
    await session.activate({ releaseId: operationA.releaseId, operation: operationA, recordIndex: async () => {} });
    await session.stage({ releaseId: operationB.releaseId, sourceDir: sourceB, expectedDigest: operationB.treeDigest });
    await assert.rejects(session.activate({ releaseId: operationB.releaseId, operation: operationB,
      recordIndex: async () => { throw new Error('index unavailable after switch'); } }), /index unavailable/);
  });

  assert.equal(f.active(), operationB.releaseId, 'the current pointer proves B committed before the index failure');
  await f.transport.recover({ recordIndex: async () => {} });
  assert.equal(f.active(), operationB.releaseId, 'recovery completes the index without reverting current');
  const activeManifest = JSON.parse(readFileSync(join(f.root, 'current', '.ikpk-managed-pdfs.json'), 'utf8'));
  const activeRoutes = activeManifest.active.flatMap((item) => [item.url, ...item.aliases]);
  assert.equal(activeRoutes.includes('/docs/charter-a.pdf'), false, 'A public route is absent from the active manifest');
  assert.equal(activeRoutes.includes('/media/charter-a-legacy.pdf'), false, 'A legacy alias is absent from the active manifest');

  let rollbackError;
  await f.transport.withLock(async (session) => {
    try { await session.rollback({ releaseId: operationA.releaseId, expectedDigest: operationA.treeDigest,
      operation: { ...operationA, publicationId: 'post-recovery-rollback-a' }, recordIndex: async () => {} }); }
    catch (error) { rollbackError = error; }
  });
  assert.equal(f.active(), operationB.releaseId, 'recovery must preserve the retired route set');
  assert.match(rollbackError?.message ?? '', /retired|incompatib|managed|document|route/i);
});

test('managed PDF rollback permits B to C to B when the active document set is unchanged', options, async (t) => {
  const f = setup(t);
  const sourceB = managedSource(f.root, 'stable-b', { path: 'docs/charter-stable.pdf', body: 'stable charter' });
  const sourceC = join(f.root, 'managed-stable-c');
  cpSync(sourceB, sourceC, { recursive: true });
  writeFileSync(join(sourceC, 'index.html'), '<main>release C</main>');
  const operationB = managedOperation(f, sourceB, 'release-b', 'managed-publication-b');
  const operationC = managedOperation(f, sourceC, 'release-c', 'managed-publication-c');

  await f.transport.withLock(async (session) => {
    await session.stage({ releaseId: operationB.releaseId, sourceDir: sourceB, expectedDigest: operationB.treeDigest });
    await session.activate({ releaseId: operationB.releaseId, operation: operationB, recordIndex: async () => {} });
    await session.stage({ releaseId: operationC.releaseId, sourceDir: sourceC, expectedDigest: operationC.treeDigest });
    await session.activate({ releaseId: operationC.releaseId, operation: operationC, recordIndex: async () => {} });
    await session.rollback({ releaseId: operationB.releaseId, expectedDigest: operationB.treeDigest,
      operation: { ...operationB, publicationId: 'compatible-rollback-b' }, recordIndex: async () => {} });
  });

  assert.equal(f.active(), operationB.releaseId);
  assert.deepEqual(readFileSync(join(f.root, 'current', 'docs/charter-stable.pdf')),
    readFileSync(join(sourceB, 'docs/charter-stable.pdf')));
});

function seedPending(f, overrides = {}) {
  cpSync(f.source, join(f.root, 'releases', 'new'), { recursive: true });
  unlinkSync(join(f.root, 'current'));
  symlinkSync('releases/new', join(f.root, 'current'));
  const operation = { ...f.operation, ...overrides };
  writeFileSync(f.pendingPath, JSON.stringify(operation));
  return operation;
}

function client(t, config) {
  const child = fork(join(fixtureDir, 'transport-lock-client.mjs'), [JSON.stringify(config)], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const messages = [];
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('message', (message) => messages.push(message));
  t.after(() => {
    // The worker may disconnect after its released message but before cleanup.
    // Supplying a callback handles that asynchronous closed-channel/EPIPE result.
    if (child.connected) child.send({ release: true }, () => {});
    child.kill();
  });
  return {
    child, messages,
    async until(state) {
      for (let i = 0; i < 1000; i++) {
        const error = messages.find((message) => message.state === 'error');
        assert.equal(error, undefined, error?.message);
        if (messages.some((message) => message.state === state)) return;
        assert.equal(child.exitCode, null, `worker exited before ${state}: ${stderr}`);
        await delay(5);
      }
      assert.fail(`worker did not reach ${state}: ${stderr}`);
    },
  };
}

test('stage transfers exact bytes to a separate release without changing current', options, async (t) => {
  const f = setup(t);
  const siteLock = join(f.root, 'shared', 'site-refresh', 'state.json.lock');
  await f.transport.withLock(async (session) => {
    await f.stage(session);
    assert.equal(hostLockState(f.root), 'held', 'the shared destination flock must cover remote publication');
    assert.equal(existsSync(siteLock), false, 'publication must not create a second state lock');
    assert.equal(f.active(), 'old');
    assert.ok(existsSync(join(f.root, 'releases', 'new')), 'stage must create the uploaded release');
    assert.equal(digest(join(f.root, 'releases', 'new')), f.operation.treeDigest);
    assert.ok(f.connections().length > 0, 'the transfer must use the SSH boundary');
  });
  assert.equal(hostLockState(f.root), 'available', 'successful close releases the shared destination flock');
  assert.equal(existsSync(siteLock), false);
});

test('a wrong declared digest refuses the release before activation', options, async (t) => {
  const f = setup(t);
  await assert.rejects(f.transport.withLock((session) => f.stage(session, { expectedDigest: '0'.repeat(64) })), /digest|checksum|mismatch/i);
  assert.equal(f.active(), 'old');
});

test('publication fails closed when the CMS site-refresh state directory is missing', options, async (t) => {
  const f = setup(t);
  rmSync(join(f.root, 'shared', 'site-refresh'), { recursive: true, force: true });
  await assert.rejects(f.transport.withLock((session) => f.stage(session)), /CMS site-refresh state directory is unavailable/i);
  assert.equal(f.active(), 'old');
  assert.equal(existsSync(join(f.root, 'releases', 'new')), false);
});

test('publication fails closed when the shared destination lock inode is inaccessible', options, async (t) => {
  if (process.getuid?.() === 0) t.skip('permission fixture requires an unprivileged publisher');
  const f = setup(t);
  const sharedLock = join(f.root, '.publication.lock');
  writeFileSync(sharedLock, '');
  chmodSync(sharedLock, 0o400);
  await assert.rejects(f.transport.withLock((session) => f.stage(session)), /publication lock|filesystem|protocol/i);
  assert.equal(f.active(), 'old');
  assert.equal(existsSync(join(f.root, 'releases', 'new')), false);
});

test('publication requires the pre-existing CMS-owned lock inode and never creates it', options, async (t) => {
  const f = setup(t);
  const lock = join(f.root, '.publication.lock');
  unlinkSync(lock);
  await assert.rejects(f.transport.withLock((session) => f.stage(session)), /publication lock is missing|filesystem|protocol/i);
  assert.equal(existsSync(lock), false);
  assert.equal(f.active(), 'old');
});

test('publication rejects a lock with insecure permissions before taking its flock', options, async (t) => {
  const f = setup(t);
  chmodSync(join(f.root, '.publication.lock'), 0o640);
  await assert.rejects(f.transport.withLock((session) => f.stage(session)), /publication lock|filesystem|protocol/i);
  assert.equal(f.active(), 'old');
  assert.equal(existsSync(join(f.root, 'releases', 'new')), false);
});

test('publication rejects a multiply linked lock inode', options, async (t) => {
  const f = setup(t);
  linkSync(join(f.root, '.publication.lock'), join(f.root, '.publication.lock-alias'));
  await assert.rejects(f.transport.withLock((session) => f.stage(session)), /publication lock|filesystem|protocol/i);
  assert.equal(f.active(), 'old');
  assert.equal(existsSync(join(f.root, 'releases', 'new')), false);
});

test('publication rejects a lock path that is a symbolic link', options, async (t) => {
  const f = setup(t);
  const lock = join(f.root, '.publication.lock');
  const target = join(f.root, '.publication.lock-target');
  unlinkSync(lock);
  writeFileSync(target, '');
  chmodSync(target, 0o600);
  symlinkSync(target, lock);
  await assert.rejects(f.transport.withLock((session) => f.stage(session)), /publication lock|filesystem|protocol/i);
  assert.equal(f.active(), 'old');
  assert.equal(existsSync(join(f.root, 'releases', 'new')), false);
});

test('corruption on the upload channel is detected by the remote digest', options, async (t) => {
  const f = setup(t, { tamper: { from: newBody, to: newBody.replace('VERIFIED', 'CORRUPTD') } });
  await assert.rejects(f.transport.withLock((session) => f.stage(session)), /digest|checksum|mismatch/i);
  assert.ok(f.connections().some((entry) => entry.kind === 'corrupted-upload'), 'fault must actually alter uploaded bytes');
  assert.equal(f.active(), 'old');
  assert.equal(existsSync(f.pendingPath), false);
});

test('symbolic links cannot escape the checked upload tree', options, async (t) => {
  const f = setup(t);
  symlinkSync(join(f.old, 'index.html'), join(f.source, 'borrowed.html'));
  await assert.rejects(f.transport.withLock((session) => f.stage(session)), /symlink|symbolic/i);
  assert.equal(f.active(), 'old');
});

test('an empty upload cannot satisfy a digest comparison vacuously', options, async (t) => {
  const f = setup(t);
  rmSync(f.source, { recursive: true });
  mkdirSync(f.source);
  await assert.rejects(f.transport.withLock((session) => f.stage(session, { expectedDigest: digest(f.source) })), /empty/i);
  assert.equal(f.active(), 'old');
});

test('release IDs cannot overwrite a retained release', options, async (t) => {
  const f = setup(t);
  await assert.rejects(f.transport.withLock((session) => f.stage(session, { releaseId: 'old' })), /exist|collision|retained/i);
  assert.equal(readFileSync(join(f.old, 'index.html'), 'utf8'), oldBody);
});

test('a retained release refusal survives a broken large upload pipe', options, async (t) => {
  const f = setup(t);
  // Exceed the pipe capacity so Python can refuse the header while the first
  // payload write is still pending. Exercise the real remote implementation.
  writeFileSync(join(f.source, '00-large.bin'), Buffer.alloc(16 * 1024 * 1024, 42));
  f.operation.treeDigest = digest(f.source);
  await assert.rejects(f.transport.withLock((session) => f.stage(session, { releaseId: 'old' })), /exist|collision|retained/i);
  assert.equal(readFileSync(join(f.old, 'index.html'), 'utf8'), oldBody);
  assert.equal(f.active(), 'old');
  assert.equal(existsSync(f.pendingPath), false);
});

for (const reply of ['silent', 'unexpected-success']) {
  test(`a broken upload with ${reply} remains a bounded failure without stderr leakage`, options, async (t) => {
    const f = setup(t);
    const executable = join(f.root, '..', 'closed-upload.mjs');
    writeFileSync(executable, `
      import { closeSync } from 'node:fs';
      closeSync(0);
      process.stdout.write(JSON.stringify({ ok: true, value: { locked: true } }) + '\\n');
      process.stderr.write('PRIVATE-SSH-DIAGNOSTIC');
      ${reply === 'unexpected-success' ? "process.stdout.write(JSON.stringify({ ok: true }) + '\\n');" : ''}
      setInterval(() => {}, 1000);
    `);
    const transport = createSshTransport({ ...f.config, sshCommand: [process.execPath, executable] });
    const started = Date.now();
    await assert.rejects(transport.withLock((session) => f.stage(session)), (error) => {
      assert.equal(error.message, 'SSH upload stream failed');
      return true;
    });
    assert.ok(Date.now() - started < 5000, 'a silent peer must not prevent bounded teardown');
    assert.equal(f.active(), 'old');
  });
}

test('release IDs cannot traverse outside the releases directory', options, async (t) => {
  const f = setup(t);
  await assert.rejects(f.transport.withLock((session) => f.stage(session, { releaseId: '../../escaped' })), /release|path|invalid/i);
  assert.equal(f.active(), 'old');
});

test('activation atomically points current at the staged tree and retains the old tree', options, async (t) => {
  const f = setup(t);
  const recorded = [];
  await f.transport.withLock(async (session) => {
    await f.stage(session);
    await f.activate(session, async (operation) => { recorded.push(operation); });
  });
  assert.equal(f.active(), 'new');
  assert.equal(readFileSync(join(f.root, 'current', 'index.html'), 'utf8'), newBody);
  assert.equal(readFileSync(join(f.old, 'index.html'), 'utf8'), oldBody);
  assert.deepEqual(recorded, [f.operation]);
  assert.equal(existsSync(f.pendingPath), false);
});

test('concurrent readers never see a missing current or partial document during activation', options, async (t) => {
  const f = setup(t);
  const observations = [];
  const timer = setInterval(() => {
    try { observations.push(readFileSync(join(f.root, 'current', 'index.html'), 'utf8')); }
    catch (error) { observations.push(error.code); }
  }, 1);
  try {
    await delay(10);
    await f.transport.withLock(async (session) => { await f.stage(session); await f.activate(session); });
    await delay(10);
  } finally { clearInterval(timer); }
  assert.ok(observations.includes(oldBody), 'reader must observe the old release');
  assert.ok(observations.includes(newBody), 'reader must observe the new release');
  assert.ok(observations.every((value) => value === oldBody || value === newBody), JSON.stringify(observations));
});

test('pending is persisted before current changes and remains visible to the index writer', options, async (t) => {
  const f = setup(t);
  const events = [];
  await f.transport.withLock(async (session) => {
    await f.stage(session);
    await f.activate(session, async (operation) => {
      events.push('index');
      assert.deepEqual(JSON.parse(readFileSync(f.pendingPath, 'utf8')), operation);
      assert.equal(f.active(), 'new');
    }, {
      beforeActivate: async () => {
        events.push('before-activation');
        assert.deepEqual(JSON.parse(readFileSync(f.pendingPath, 'utf8')), f.operation);
        assert.equal(f.active(), 'old');
      },
    });
  });
  assert.deepEqual(events, ['before-activation', 'index']);
});

test('an index write failure rejects activation while leaving active release and pending identifiable', options, async (t) => {
  const f = setup(t);
  await assert.rejects(f.transport.withLock(async (session) => {
    await f.stage(session);
    await f.activate(session, async () => { throw new Error('index unavailable'); });
  }), /index unavailable/);
  assert.equal(f.active(), 'new');
  assert.deepEqual(JSON.parse(readFileSync(f.pendingPath, 'utf8')), f.operation);
});

for (const action of ['stage', 'activate', 'rollback']) {
  test(`an unfinished operation blocks ${action} without changing current`, options, async (t) => {
    const f = setup(t);
    seedPending(f);
    await assert.rejects(f.transport.withLock(async (session) => {
      if (action === 'stage') return f.stage(session, { releaseId: 'next' });
      if (action === 'activate') return f.activate(session);
      return session.rollback({ releaseId: 'old', expectedDigest: digest(f.old), operation: { ...f.operation, releaseId: 'old' }, recordIndex: async () => {} });
    }), /pending|unfinished|unresolved/i);
    assert.equal(f.active(), 'new');
    assert.deepEqual(JSON.parse(readFileSync(f.pendingPath, 'utf8')), f.operation);
  });
}

test('recovery records the same operation once, clears pending and is idempotent', options, async (t) => {
  const f = setup(t);
  seedPending(f);
  const recorded = [];
  const recordIndex = async (operation) => { recorded.push(operation); };
  assert.deepEqual(await f.transport.recover({ recordIndex }), { recovered: true, operation: f.operation });
  assert.deepEqual(await f.transport.recover({ recordIndex }), { recovered: false });
  assert.deepEqual(recorded, [f.operation]);
  assert.equal(existsSync(f.pendingPath), false);
  assert.equal(f.active(), 'new');
});

test('failed recovery keeps pending and can be retried with the identical publication ID', options, async (t) => {
  const f = setup(t);
  seedPending(f);
  await assert.rejects(f.transport.recover({ recordIndex: async () => { throw new Error('index still unavailable'); } }), /index still unavailable/);
  assert.deepEqual(JSON.parse(readFileSync(f.pendingPath, 'utf8')), f.operation);
  let recorded;
  await f.transport.recover({ recordIndex: async (operation) => { recorded = operation; } });
  assert.deepEqual(recorded, f.operation);
});

test('recovery refuses when actual current is not the pending release', options, async (t) => {
  const f = setup(t);
  seedPending(f);
  unlinkSync(join(f.root, 'current'));
  symlinkSync('releases/old', join(f.root, 'current'));
  let writes = 0;
  await assert.rejects(f.transport.recover({ recordIndex: async () => { writes++; } }), /current|release|mismatch/i);
  assert.equal(writes, 0);
  assert.equal(f.active(), 'old');
  assert.equal(existsSync(f.pendingPath), true);
});

test('recovery refuses a changed active tree before writing the index', options, async (t) => {
  const f = setup(t);
  seedPending(f);
  writeFileSync(join(f.root, 'current', 'index.html'), 'tampered after switch');
  let writes = 0;
  await assert.rejects(f.transport.recover({ recordIndex: async () => { writes++; } }), /digest|checksum|mismatch/i);
  assert.equal(writes, 0);
  assert.equal(existsSync(f.pendingPath), true);
});

test('activation refuses an operation bound to another destination', options, async (t) => {
  const f = setup(t);
  await assert.rejects(f.transport.withLock(async (session) => {
    await f.stage(session);
    await f.activate(session, async () => {}, { operation: { ...f.operation, destinationId: 'production' } });
  }), /destination|назначен/i);
  assert.equal(f.active(), 'old');
});

// Probe the documented host-lock path independently of the transport protocol.
// Nonblocking acquisition gives a deterministic witness after the owner entered.
function hostLockState(root) {
  const program = `import fcntl,sys
with open(sys.argv[1], 'a+') as lock:
    try:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        print('available')
    except BlockingIOError:
        print('held')
`;
  const result = spawnSync('/usr/bin/python3', ['-c', program, join(root, '.publication.lock')], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('two separate operator processes cannot hold the host publication lock together', options, async (t) => {
  const f = setup(t);
  const first = client(t, f.config);
  await first.until('entered');
  assert.equal(hostLockState(f.root), 'held', 'callback must hold the actual host OS lock');
  const second = client(t, f.config);
  await second.until('requesting');
  for (let i = 0; i < 1000; i++) {
    if (f.connections().filter((entry) => entry.kind === 'connection').length >= 2 || second.messages.some((message) => message.state === 'entered')) break;
    await delay(5);
  }
  assert.equal(second.messages.some((message) => message.state === 'entered'), false, 'second operator entered while first still holds the host lock');
  assert.ok(f.connections().filter((entry) => entry.kind === 'connection').length >= 2, 'both operators must actually connect');
  first.child.send({ release: true });
  await first.until('released');
  await second.until('entered');
  assert.equal(hostLockState(f.root), 'held', 'the next owner must hold the same OS lock');
  second.child.send({ release: true });
  await second.until('released');
  assert.equal(hostLockState(f.root), 'available', 'positive control: released host lock can be acquired');
});

test('a throwing lock owner releases the host lock for a different process', options, async (t) => {
  const f = setup(t);
  await assert.rejects(f.transport.withLock(async () => { throw new Error('operator aborted'); }), /operator aborted/);
  const next = client(t, f.config);
  await next.until('entered');
  assert.ok(f.connections().filter((entry) => entry.kind === 'connection').length >= 2);
  next.child.send({ release: true });
  await next.until('released');
});

test('retained rollback switches checked bytes without executing scripts in the old release', options, async (t) => {
  const f = setup(t);
  const marker = join(f.root, 'executed-release-code');
  writeFileSync(join(f.old, 'deploy.sh'), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  writeFileSync(join(f.old, 'package.json'), JSON.stringify({ scripts: { build: `touch '${marker}'`, deploy: `touch '${marker}'` } }));
  cpSync(f.source, join(f.root, 'releases', 'new'), { recursive: true });
  unlinkSync(join(f.root, 'current'));
  symlinkSync('releases/new', join(f.root, 'current'));
  const operation = { ...f.operation, publicationId: 'rollback-1', releaseId: 'old', treeDigest: digest(f.old) };
  const recorded = [];
  await f.transport.withLock((session) => session.rollback({ releaseId: 'old', expectedDigest: operation.treeDigest, operation, recordIndex: async (op) => { recorded.push(op); } }));
  assert.equal(f.active(), 'old');
  assert.deepEqual(recorded, [operation]);
  assert.equal(existsSync(marker), false);
});

test('rollback refuses retained bytes whose digest differs from their verification record', options, async (t) => {
  const f = setup(t);
  const expectedDigest = digest(f.old);
  writeFileSync(join(f.old, 'index.html'), 'modified retained release');
  await assert.rejects(f.transport.withLock((session) => session.rollback({ releaseId: 'old', expectedDigest, operation: { ...f.operation, releaseId: 'old', treeDigest: expectedDigest }, recordIndex: async () => {} })), /digest|checksum|mismatch/i);
});

test('rollback refuses a release outside the retained history', options, async (t) => {
  const f = setup(t);
  await assert.rejects(f.transport.withLock((session) => session.rollback({ releaseId: 'pruned', expectedDigest: 'f'.repeat(64), operation: { ...f.operation, releaseId: 'pruned' }, recordIndex: async () => {} })), /missing|absent|exist|retained|release/i);
  assert.equal(f.active(), 'old');
});

test('recovery cannot commit a pending operation belonging to another destination', options, async (t) => {
  const f = setup(t);
  seedPending(f, { destinationId: 'production' });
  let writes = 0;
  await assert.rejects(f.transport.recover({ recordIndex: async () => { writes++; } }), /destination|назначен/i);
  assert.equal(writes, 0);
  assert.equal(existsSync(f.pendingPath), true);
});

test('beforeActivate observes prepared pending and the previous current immediately before the switch', options, async (t) => {
  const f = setup(t);
  let calls = 0;
  await f.transport.withLock(async (session) => {
    await f.stage(session);
    await f.activate(session, async () => {}, {
      beforeActivate: async () => {
        calls++;
        assert.equal(f.active(), 'old');
        assert.deepEqual(JSON.parse(readFileSync(f.pendingPath, 'utf8')), f.operation);
        assert.equal(digest(join(f.root, 'releases', 'new')), f.operation.treeDigest);
      },
    });
  });
  assert.equal(calls, 1, 'final CMS/main check must actually execute');
  assert.equal(f.active(), 'new');
});

test('a refusing beforeActivate leaves current unchanged and removes its uncommitted pending marker', options, async (t) => {
  const f = setup(t);
  let calls = 0;
  await assert.rejects(f.transport.withLock(async (session) => {
    await f.stage(session);
    await f.activate(session, async () => { assert.fail('index cannot be written before activation'); }, {
      beforeActivate: async () => {
        calls++;
        assert.equal(f.active(), 'old');
        assert.equal(existsSync(f.pendingPath), true);
        throw new Error('CMS journal advanced before activation');
      },
    });
  }), /CMS journal advanced/);
  assert.equal(calls, 1);
  assert.equal(f.active(), 'old');
  assert.equal(existsSync(f.pendingPath), false);
});

test('a wrong activation digest refuses before invoking beforeActivate', options, async (t) => {
  const f = setup(t);
  let calls = 0;
  await assert.rejects(f.transport.withLock(async (session) => {
    await f.stage(session);
    await f.activate(session, async () => {}, {
      operation: { ...f.operation, treeDigest: '0'.repeat(64) },
      beforeActivate: async () => { calls++; },
    });
  }), /digest|checksum|mismatch/i);
  assert.equal(calls, 0);
  assert.equal(f.active(), 'old');
});

test('REVIEW: recovery cancels a durably prepared operation after SSH loss before switching current', options, async (t) => {
  const f = setup(t);
  let prepared = false;
  let writes = 0;
  await assert.rejects(f.transport.withLock(async (session) => {
    await f.stage(session);
    await f.activate(session, async () => { writes++; }, {
      beforeActivate: async () => {
        assert.equal(f.active(), 'old');
        assert.equal(existsSync(f.pendingPath), true);
        prepared = true;
        // Kill the SSH process after prepare's durable reply, before activate is sent.
        const pid = f.connections().filter((entry) => entry.kind === 'connection').at(-1).pid;
        process.kill(pid, 'SIGTERM');
        for (let attempt = 0; attempt < 1000; attempt++) {
          try { process.kill(pid, 0); }
          catch (error) { if (error.code === 'ESRCH') return; throw error; }
          await delay(5);
        }
        assert.fail('the injected SSH loss did not terminate its process');
      },
    });
  }), /SSH|session|stream|closed/i);
  assert.equal(prepared, true, 'the crash must occur after durable preparation');
  assert.equal(f.active(), 'old');
  assert.equal(existsSync(f.pendingPath), true);
  assert.equal(writes, 0);

  await f.transport.recover({ recordIndex: async () => { writes++; } });
  assert.equal(f.active(), 'old', 'recovery must not switch an uncommitted publication');
  assert.equal(writes, 0, 'an unactivated pair must not enter publication history');
  assert.equal(existsSync(f.pendingPath), false, 'recoverable preparation must not block future publications');
  await f.transport.withLock((session) => f.stage(session, { releaseId: 'after-recovery' }));
});

test('REVIEW: prepared crash recovery refuses when current changed to another retained release', options, async (t) => {
  const f = setup(t);
  let prepared = false;
  let writes = 0;
  await assert.rejects(f.transport.withLock(async (session) => {
    await f.stage(session);
    await f.activate(session, async () => { writes++; }, {
      beforeActivate: async () => {
        assert.equal(f.active(), 'old');
        assert.equal(existsSync(f.pendingPath), true);
        prepared = true;
        const pid = f.connections().filter((entry) => entry.kind === 'connection').at(-1).pid;
        process.kill(pid, 'SIGTERM');
        for (let attempt = 0; attempt < 1000; attempt++) {
          try { process.kill(pid, 0); }
          catch (error) { if (error.code === 'ESRCH') return; throw error; }
          await delay(5);
        }
        assert.fail('the injected SSH loss did not terminate its process');
      },
    });
  }), /SSH|session|stream|closed/i);
  assert.equal(prepared, true, 'the crash must occur after durable preparation');
  assert.equal(f.active(), 'old');
  const pendingBefore = readFileSync(f.pendingPath, 'utf8');
  cpSync(f.old, join(f.root, 'releases', 'third'), { recursive: true });
  unlinkSync(join(f.root, 'current'));
  symlinkSync('releases/third', join(f.root, 'current'));
  assert.equal(f.active(), 'third', 'the mutation must actually change current');

  await assert.rejects(f.transport.recover({ recordIndex: async () => { writes++; } }), /current|release|mismatch|changed/i);
  assert.equal(f.active(), 'third', 'refused recovery must not switch current');
  assert.equal(writes, 0, 'refused recovery must not write publication history');
  assert.equal(readFileSync(f.pendingPath, 'utf8'), pendingBefore, 'refused recovery must retain the exact pending operation');
  await assert.rejects(f.transport.withLock((session) => f.stage(session, { releaseId: 'after-refusal' })), /pending|unfinished|unresolved/i);
  assert.equal(f.active(), 'third');
});

function paymentSource(f) {
  const bundle = join(dirname(f.source), '.payment-terms', basename(f.source));
  const remote = join(f.root, '.payment-terms');
  mkdirSync(bundle, { recursive: true });
  mkdirSync(remote, { mode: 0o750 });
  const sha = (data) => createHash('sha256').update(data).digest('hex');
  const offer = '%PDF-1.7\nprinted offer\n%%EOF';
  const privacy = 'private consent policy text';
  const offerUrl = '/documents/site/' + sha(offer) + '.pdf';
  const manifest = JSON.stringify({
    mailEnabled: false, offerText: 'Принимаю', consentText: 'Согласен', offerLabel: 'Оферта',
    privacyLabel: 'Политика', privacyUrl: '/politika-konfidencialnosti',
    offerSha256: sha(offer), privacySha256: sha(privacy), offerUrl });
  mkdirSync(dirname(join(f.source, offerUrl)), { recursive: true });
  writeFileSync(join(f.source, offerUrl), offer);
  mkdirSync(join(f.source, 'oplata'));
  writeFileSync(join(f.source, 'oplata/index.html'), '<form data-terms-revision="' + sha(manifest) + '">');
  writeFileSync(join(bundle, 'manifest.json'), manifest);
  writeFileSync(join(bundle, 'offer.pdf'), offer);
  writeFileSync(join(bundle, 'privacy.txt'), privacy);
  mkdirSync(join(f.source, 'politika-konfidencialnosti'));
  const policyPage = '<article>' + privacy + '</article>';
  writeFileSync(join(f.source, 'politika-konfidencialnosti/index.html'), policyPage);
  writeFileSync(join(bundle, 'pages.sha256'), sha(sha(readFileSync(join(f.source, 'oplata/index.html'))) + sha(policyPage)));
  f.operation.treeDigest = digest(f.source);
  return { bundle, remote: join(remote, 'new'), offerUrl, offerSha256: sha(offer) };
}

test('terms: publication sends a separate private bundle bound to the form', options, async (t) => {
  const f = setup(t);
  const { bundle, remote } = paymentSource(f);
  await f.transport.withLock(async session => {
    await f.stage(session);
    await f.activate(session);
  });
  assert.equal(f.active(), 'new');
  assert.equal(digest(join(f.root, 'releases', 'new')), f.operation.treeDigest);
  assert.equal(digest(remote), digest(bundle));
  assert.equal(lstatSync(remote).mode & 0o777, 0o750);
  for (const name of readdirSync(bundle)) assert.equal(lstatSync(join(remote, name)).mode & 0o777, 0o640);
});

test('terms: invalid policy is rejected before activation', options, async (t) => {
  const f = setup(t);
  const { bundle } = paymentSource(f);
  writeFileSync(join(bundle, 'privacy.txt'), 'wrong');
  await assert.rejects(f.transport.withLock(session => f.stage(session)), /payment terms/);
  assert.equal(f.active(), 'old');
});

test('terms: substitution after preparation cannot switch the pointer', options, async (t) => {
  const f = setup(t);
  const { remote } = paymentSource(f);
  await f.transport.withLock(async session => {
    await f.stage(session);
    await assert.rejects(f.activate(session, async () => {}, {
      beforeActivate: () => writeFileSync(join(remote, 'offer.pdf'), 'wrong'),
    }), /payment terms/);
  });
  assert.equal(f.active(), 'old');
});

test('terms: rollback verifies the retained private revision', options, async (t) => {
  const f = setup(t);
  const { remote } = paymentSource(f);
  await f.transport.withLock(async session => {
    await f.stage(session);
    writeFileSync(join(remote, 'manifest.json'), '{}');
    await assert.rejects(session.rollback({ releaseId: 'new', operation: f.operation,
      expectedDigest: f.operation.treeDigest, recordIndex: async () => {} }), /payment terms/);
  });
  assert.equal(f.active(), 'old');
});

test('terms: managed offer and matching private copy survive sealing', options, async (t) => {
  const f = setup(t);
  const { offerUrl, offerSha256, remote } = paymentSource(f);
  writeFileSync(join(f.source, '.ikpk-managed-pdfs.json'), JSON.stringify({
    version: 1, active: [{ url: offerUrl, sha256: offerSha256, aliases: [] }], offerUrl,
  }));
  f.operation.treeDigest = digest(f.source);
  await f.transport.withLock(async (session) => {
    await f.stage(session);
    await f.activate(session);
  });
  assert.equal(f.active(), 'new');
  assert.deepEqual(readFileSync(join(remote, 'offer.pdf')), readFileSync(join(f.root, 'current', offerUrl)));
});

test('terms: a symlink cannot supply private data to the publisher', options, async (t) => {
  const f = setup(t);
  const { bundle } = paymentSource(f);
  const file = join(bundle, 'privacy.txt');
  renameSync(file, file + '.original');
  symlinkSync(file + '.original', file);
  await assert.rejects(f.transport.withLock((session) => f.stage(session)), /payment terms/);
  assert.equal(f.active(), 'old');
});

for (const page of ['oplata/index.html', 'politika-konfidencialnosti/index.html']) {
  test('terms: changed HTML cannot be activated with an unchanged revision in ' + page, options, async (t) => {
    const f = setup(t);
    paymentSource(f);
    await f.transport.withLock(async (session) => {
      await f.stage(session);
      await assert.rejects(f.activate(session, async () => {}, {
        beforeActivate: () => writeFileSync(join(f.root, 'releases/new', page), 'tampered', { flag: 'a' }),
      }), /payment terms/);
    });
    assert.equal(f.active(), 'old');
  });
}
