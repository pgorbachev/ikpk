#!/usr/bin/env node
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import {
  chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, readdirSync, readlinkSync, readSync, renameSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { isOccurrenceTimeStep } from './audit-occurrence-start-time.mjs';
import { auditMigration } from './audit-data-migration.mjs';
import { captureSeminarStageSnapshot, snapshotFingerprint } from './seminar-migration-snapshot.mjs';
import { auditSeminarMigrationComposition } from './audit-seminar-migration-composition.mjs';
import { readOrganizationSeedManifest } from './organization-content-seed-manifest.mjs';
import { organizationContentSeedFingerprint } from './organization-content-seed-writer.mjs';
import {
  applyOrganizationContentSeedWithTemporaryToken, cleanupOrganizationSeedTemporaryToken,
  organizationSeedTemporaryTokenIdentity,
} from './organization-content-seed-strapi.mjs';

const MODULE_PATH = fileURLToPath(import.meta.url);
const CMS_ROOT = resolve(dirname(MODULE_PATH), '..');
const require = createRequire(join(CMS_ROOT, 'package.json'));
const LEDGER_TABLE = 'ikpk_data_migration_history';
const LEGACY_BOOK_SELLER_SHAS = new Set([
  '870bda38b4c160446d9b91a606e26b9ab28f0d63fa8b8a1b8edc137e10fd96e1',
  '645ec7800d64cd531f54c4a24945c6f1fbd31512052165b84f17bbf6427a7f21',
]);
const LINEAGE_TABLE = 'ikpk_migration_lineage';
const STEP_ID = /^[A-Za-z0-9][A-Za-z0-9._-]+$/;
const HASH = /^[a-f0-9]{64}$/;
const OCCURRENCE_V2_STEP = 'seminar-occurrence-model-v2';
const OCCURRENCE_V2_LINEAGE = 'fed2d793a84b7ffe9425a4ec51a598687a4fed8283b06762ef4537a44c5d6e1c';
const OCCURRENCE_V2_HISTORY = new Map([
  ['institute-method-author-classification-v1', '5a824938c8075287c33925f00b4c22f168459031ed6336a4c75812790bcc2059'],
  ['normalize-null-documents-state-v1', '4be74fe36c1117035344f35fb76d5426062e4a78ada0f3002740d70e214403d0'],
]);
const CLOSED_STRAPI_SECRET_KEYS = ['JWT_SECRET', 'APP_KEYS', 'ADMIN_JWT_SECRET', 'API_TOKEN_SALT', 'TRANSFER_TOKEN_SALT', 'ENCRYPTION_KEY'];
const CLOSED_STRAPI_RUNTIME_KEYS = [
  ...CLOSED_STRAPI_SECRET_KEYS,
  'HOST',
  'PORT',
  'STRAPI_TELEMETRY_DISABLED',
  'IKPK_MIGRATION_CLOSED_LOAD',
  'IKPK_ENABLE_CAPTURE_TOKEN_BOOTSTRAP',
  'CONTENT_ADMIN_EMAIL',
  'CONTENT_ADMIN_PASSWORD',
  'CMS_TOKEN',
];

function fail(message) { throw new Error(message); }
function hash(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function jsonHash(value) { return hash(Buffer.from(JSON.stringify(value))); }
function createClosedStrapiSecrets() {
  const secret = () => randomBytes(32).toString('base64');
  const secrets = {
    JWT_SECRET: secret(),
    APP_KEYS: `${secret()},${secret()}`,
    ADMIN_JWT_SECRET: secret(),
    API_TOKEN_SALT: secret(),
    TRANSFER_TOKEN_SALT: secret(),
    ENCRYPTION_KEY: secret(),
  };
  for (const key of CLOSED_STRAPI_SECRET_KEYS) {
    if (typeof secrets[key] !== 'string' || secrets[key].length < 32) fail(`could not generate an isolated closed-load value for ${key}`);
  }
  if (secrets.APP_KEYS.split(',').length < 2) fail('closed-load APP_KEYS must contain at least two generated keys');
  return secrets;
}
function isWithin(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}
function abs(value, label) {
  if (typeof value !== 'string' || !isAbsolute(value) || value !== value.trim()) fail(`${label} must be an absolute path without surrounding whitespace`);
  const normalized = resolve(value);
  return join(realpathSync(dirname(normalized)), basename(normalized));
}
function canonicalPath(path) {
  try { return realpathSync(path); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return resolve(realpathSync(dirname(path)), basename(path));
  }
}
function assertDistinctPaths(paths) {
  const seen = new Map();
  const inodes = new Map();
  for (const [label, path] of paths) {
    const canonical = canonicalPath(path);
    if (seen.has(canonical)) fail(`${label} aliases ${seen.get(canonical)}; source, candidate, receipt and target paths must be distinct`);
    seen.set(canonical, label);
    try {
      const info = lstatSync(path);
      const identity = `${info.dev}:${info.ino}`;
      if (inodes.has(identity)) fail(`${label} is a hard-link alias of ${inodes.get(identity)}; paths must be distinct files`);
      inodes.set(identity, label);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
function databasePathSet(label, path) {
  return [
    [label, path],
    [`${label} WAL`, `${path}-wal`],
    [`${label} shared-memory sidecar`, `${path}-shm`],
    [`${label} migration lock`, `${path}.migration-lock`],
  ];
}
function privateDirectory(path, label) {
  const requested = resolve(path);
  const requestedInfo = lstatSync(requested);
  if (!requestedInfo.isDirectory() || requestedInfo.isSymbolicLink()) fail(`${label} must not be a symlink`);
  const real = realpathSync(path);
  if (real !== requested) fail(`${label} path traverses a symlink`);
  const info = lstatSync(real);
  if (!info.isDirectory() || info.isSymbolicLink()) fail(`${label} must be a real directory`);
  if ((info.mode & 0o077) !== 0) fail(`${label} must have owner-only permissions (0700)`);
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) fail(`${label} is not owned by the current user`);
  return real;
}
function assertNewPath(path, label) {
  try { lstatSync(path); fail(`${label} already exists; files, symlinks, and hardlinks are never overwritten: ${path}`); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
function readJson(path, label) {
  let parsed;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { fail(`${label} cannot be read as JSON: ${error.message}`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail(`${label} must contain a JSON object`);
  return parsed;
}
function atomicJson(path, value) {
  const parent = dirname(path);
  const temp = join(parent, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, path);
  chmodSync(path, 0o600);
}

function acquireTargetLock(candidatePath) {
  const lockPath = `${candidatePath}.migration-lock`;
  const token = `${process.pid}:${randomUUID()}`;
  try {
    const fd = openSync(lockPath, 'wx', 0o600);
    writeFileSync(fd, `${token}\n`, 'utf8');
    closeSync(fd);
    return () => {
      try {
        if (readFileSync(lockPath, 'utf8') === `${token}\n`) unlinkSync(lockPath);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    };
  } catch (error) {
    if (error.code === 'EEXIST') {
      let content;
      let identity;
      try { content = readFileSync(lockPath, 'utf8'); identity = lstatSync(lockPath); }
      catch (readError) { if (readError.code === 'ENOENT') return acquireTargetLock(candidatePath); throw readError; }
      const pid = Number(content.split(':', 1)[0]);
      if (!Number.isInteger(pid) || pid < 1) fail(`target lock ${lockPath} has no verifiable owner; inspect it before removal`);
      let alive = true;
      try { process.kill(pid, 0); }
      catch (probeError) { if (probeError.code === 'ESRCH') alive = false; else if (probeError.code !== 'EPERM') throw probeError; }
      if (alive) fail(`another migration operation holds target lock ${lockPath} (pid ${pid})`);
      try {
        const current = lstatSync(lockPath);
        if (current.dev !== identity.dev || current.ino !== identity.ino || readFileSync(lockPath, 'utf8') !== content) {
          fail(`target lock ${lockPath} changed while stale-owner recovery was checked`);
        }
        unlinkSync(lockPath);
      } catch (removeError) { if (removeError.code !== 'ENOENT') throw removeError; }
      return acquireTargetLock(candidatePath);
    }
    throw error;
  }
}
function acquireTargetLocks(paths) {
  const releases = [];
  try {
    for (const path of [...new Set(paths)].sort()) releases.push(acquireTargetLock(path));
  } catch (error) {
    for (const release of releases.reverse()) release();
    throw error;
  }
  return () => { for (const release of releases.reverse()) release(); };
}

function databaseClass() { return require('better-sqlite3'); }
function openDatabase(path, { readonly = false } = {}) {
  const Database = databaseClass();
  return new Database(path, { readonly, fileMustExist: true, timeout: 5000 });
}
function sqliteSchemaFingerprint(db) {
  const schema = db.prepare(`
    SELECT type, name, tbl_name, sql
    FROM sqlite_master
    WHERE name NOT LIKE 'sqlite_%'
    ORDER BY type, name, tbl_name
  `).all();
  return hash(Buffer.from(JSON.stringify(schema)));
}
function sqliteSnapshot(db) {
  const version = db.prepare('SELECT sqlite_version() AS version').get().version;
  const userVersion = db.pragma('user_version', { simple: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(({ name }) => name);
  const columns = Object.fromEntries(tables.map((table) => [
    table,
    db.prepare(`PRAGMA table_info("${table.replaceAll('"', '""')}")`).all().map(({ name }) => name),
  ]));
  return { engine: 'sqlite', sqliteVersion: version, userVersion, tables, columns, schemaFingerprint: sqliteSchemaFingerprint(db) };
}
function logicalDatabaseFingerprint(path) {
  const db = openDatabase(path, { readonly: true });
  db.defaultSafeIntegers(true);
  const canonical = value => typeof value === 'bigint' ? { integer: value.toString() }
    : value instanceof Uint8Array ? { blob: Buffer.from(value).toString('base64') }
    : Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  try {
    const schema = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name,tbl_name").all();
    const tables = schema.filter(row => row.type === 'table').map(row => row.name);
    const rows = tables.map(table => [table, db.prepare(`SELECT * FROM "${table.replaceAll('"', '""')}"`).all().map(row => JSON.stringify(canonical(row))).sort()]);
    return jsonHash(canonical({ schema, rows, userVersion: db.pragma('user_version', { simple: true }) }));
  } finally { db.close(); }
}

function validateSourceSchema(snapshot, plan, db) {
  for (const step of plan.steps) {
    if (step.source?.schema?.engine !== snapshot.engine) fail(`unsupported source engine for ${step.id}: expected ${step.source?.schema?.engine}, found ${snapshot.engine}`);
    const nativeHistoryRecorded = step.kind === 'strapi-native'
      && step.id === '2026.09.21T00.00.00.rename-status-columns'
      && db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='strapi_migrations'").get()
      && db.prepare('SELECT 1 FROM strapi_migrations WHERE name = ? LIMIT 1').get(basename(step.path));
    if (nativeHistoryRecorded) {
      const targetSchemaRelativePath = 'database/migrations/target-schema/seminar.json';
      const schemaPath = join(plan.root, targetSchemaRelativePath);
      const schemaEntry = plan.manifest.integrity.files.find(({ path }) => path === targetSchemaRelativePath);
      if (!schemaEntry || !snapshot.tables.includes('seminars') || !snapshot.columns.seminars?.includes('id')
        || !snapshot.tables.includes('schedule_entries') || !snapshot.columns.schedule_entries?.includes('id')
        || !snapshot.columns.schedule_entries?.includes('entry_status')
        || snapshot.columns.seminars?.includes('status')) {
        fail(`recorded native migration has an unsupported source shape for ${step.id}`);
      }
      let targetSchema;
      try { targetSchema = readJson(schemaPath, 'compiled seminar schema'); }
      catch (error) { fail(`cannot verify retired seminar status in compiled target schema: ${error.message}`); }
      if (Object.hasOwn(targetSchema.attributes ?? {}, 'status') || Object.hasOwn(targetSchema.attributes ?? {}, 'seminar_status')) {
        fail(`recorded native migration requires seminar status to be retired in the compiled target schema for ${step.id}`);
      }
      continue;
    }
    for (const table of step.source.schema.requiredTables ?? []) {
      if (!snapshot.tables.includes(table)) fail(`source schema precondition failed for ${step.id}: table ${table} is missing`);
    }
    for (const [table, columns] of Object.entries(step.source.schema.requiredColumns ?? {})) {
      if (!snapshot.tables.includes(table)) fail(`source schema precondition failed for ${step.id}: table ${table} is missing`);
      for (const column of columns) {
        if (!snapshot.columns[table]?.includes(column)) fail(`source schema precondition failed for ${step.id}: column ${table}.${column} is missing`);
      }
    }
    for (const [table, alternatives] of Object.entries(step.source.schema.requiredAnyColumns ?? {})) {
      if (!snapshot.tables.includes(table)) fail(`source schema precondition failed for ${step.id}: table ${table} is missing`);
      for (const group of alternatives) {
        if (!Array.isArray(group) || group.length === 0 || !group.every((column) => typeof column === 'string')) fail(`invalid requiredAnyColumns group for ${step.id}.${table}`);
        if (!group.some((column) => snapshot.columns[table]?.includes(column))) {
          fail(`source schema precondition failed for ${step.id}: expected one of ${group.map((column) => `${table}.${column}`).join(', ')}`);
        }
      }
    }
  }
}
function sourceFileFingerprint(path) {
  const files = [path, `${path}-wal`];
  const digests = [];
  for (const file of files) {
    try {
      const info = lstatSync(file);
      if (!info.isFile() || info.isSymbolicLink()) fail(`SQLite source component is not a regular file: ${file}`);
      digests.push({ file: basename(file), sha256: hash(readFileSync(file)) });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (file === path) throw error;
      digests.push({ file: basename(file), absent: true });
    }
  }
  return jsonHash(digests);
}

export function hasExactReadOnlyMount(mountInfo, canonicalMountPath) {
  const decode = (value) => value.replace(/\\([0-7]{3})/g, (_match, octal) => String.fromCharCode(Number.parseInt(octal, 8)));
  const matches = [];
  for (const line of mountInfo.split('\n')) {
    const [mountFields] = line.split(' - ', 2);
    if (!mountFields) continue;
    const fields = mountFields.split(' ');
    if (fields.length < 6) continue;
    if (resolve(decode(fields[4])) === canonicalMountPath) matches.push(fields[5].split(',').includes('ro'));
  }
  return matches.length > 0 && matches[matches.length - 1] === true;
}

export function validateSealedInstallMetadata({ receipt, dependencyRoot, expectedStrapiVersion, packageLockSha256 }) {
  if (receipt?.schemaVersion !== 1 || receipt.installCommand !== 'npm ci --omit=dev --no-audit --no-fund' || receipt.exitCode !== 0) {
    fail('sealed dependency provenance must record the exact successful npm ci command');
  }
  if (receipt.dependencyRoot !== dependencyRoot) fail('sealed dependency provenance root differs from the canonical node_modules mount');
  if (receipt.packageLockSha256 !== packageLockSha256 || !HASH.test(receipt.packageLockSha256 ?? '')) fail('sealed dependency provenance package-lock SHA-256 mismatch');
  if (receipt.strapiVersion !== expectedStrapiVersion) fail('sealed dependency provenance Strapi version differs from the migration plan');
  if (receipt.nodeAbi !== process.versions.modules) fail('sealed dependency provenance Node ABI differs from the running Node ABI');
  if (typeof receipt.npmVersion !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(receipt.npmVersion)) fail('sealed dependency provenance has an invalid npm version');
  if (typeof receipt.completionObservedAt !== 'string' || !receipt.completionObservedAt.endsWith('Z') || !Number.isFinite(Date.parse(receipt.completionObservedAt)) || new Date(receipt.completionObservedAt).toISOString() !== receipt.completionObservedAt) {
    fail('sealed dependency provenance observation timestamp must be exact ISO UTC');
  }
}

export const ROOT_SEALED_DEPENDENCIES_VERSION = 3;
const ROOT_SEALED_DEPENDENCY_MARKER = '.ikpk-install-provenance-v3.json';

function rootRuntimeFileSha256(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const digest = createHash('sha256'), buffer = Buffer.alloc(1024 * 1024);
    for (let count; (count = readSync(fd, buffer, 0, buffer.length, null)) > 0;) digest.update(buffer.subarray(0, count));
    return digest.digest('hex');
  } finally { closeSync(fd); }
}

export function validateRootSealedInstallMetadata({ receipt, dependencyRoot, dependencyStat, expectedStrapiVersion, packageLockSha256, packageJsonSha256 }) {
  if (receipt?.schemaVersion !== 3 || receipt.installCommand !== 'npm ci --no-audit --no-fund' || receipt.exitCode !== 0) fail('root-sealed dependency proof does not record the successful full npm ci command');
  if (receipt.installerUser !== 'ikpk-deps' || receipt.installIsolation !== 'dedicated-uid-cgroup-drained-v1' ||
      !Number.isInteger(receipt.installerUid) || receipt.installerUid <= 0 || receipt.installerUid === process.getuid?.() ||
      !Number.isInteger(receipt.installerGid) || receipt.installerGid <= 0 ||
      typeof receipt.nodeBinary !== 'string' || receipt.nodeBinary !== realpathSync(process.execPath) ||
      !HASH.test(receipt.nodeBinarySha256 ?? '') || rootRuntimeFileSha256(receipt.nodeBinary) !== receipt.nodeBinarySha256 ||
      typeof receipt.npmCli !== 'string' || !isAbsolute(receipt.npmCli) || !HASH.test(receipt.npmCliSha256 ?? '')) fail('root-sealed dependency installer isolation or runtime proof differs');
  if (receipt.dependencyRoot !== dependencyRoot || receipt.generation !== dirname(dependencyRoot)) fail('root-sealed dependency generation differs from its proof');
  if (receipt.dependencyDevice !== dependencyStat.dev || receipt.dependencyInode !== dependencyStat.ino) fail('root-sealed dependency inode differs from its proof');
  if (!HASH.test(receipt.dependencyTreeSha256 ?? '') || receipt.packageLockSha256 !== packageLockSha256 || !HASH.test(receipt.packageLockSha256 ?? '')) fail('root-sealed dependency tree or lock digest differs');
  if (!HASH.test(receipt.packageJsonSha256 ?? '') || receipt.packageJsonSha256 !== packageJsonSha256) fail('root-sealed dependency package.json digest differs');
  if (receipt.nodeAbi !== process.versions.modules || receipt.nodeVersion !== process.version) fail('root-sealed dependency Node runtime differs');
  if (receipt.strapiVersion !== expectedStrapiVersion) fail('root-sealed dependency Strapi version differs');
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(receipt.npmVersion ?? '')) fail('root-sealed dependency npm version is malformed');
  if (typeof receipt.completionObservedAt !== 'string' || !receipt.completionObservedAt.endsWith('Z') || !Number.isFinite(Date.parse(receipt.completionObservedAt)) || new Date(receipt.completionObservedAt).toISOString() !== receipt.completionObservedAt) fail('root-sealed dependency completion timestamp is malformed');
}

export function readRootSealedDependencyProvenance({ dependencyRoot, expectedStrapiVersion, packageLockSha256, packageJsonSha256,
  trustedUid = 0, platform = process.platform, mountInfo } = {}) {
  const protectedPath = (path, directory) => {
    if (!isAbsolute(path) || realpathSync(path) !== path) fail('root-sealed dependency path is not canonical');
    const info = lstatSync(path);
    if ((directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) || info.uid !== trustedUid || (info.mode & 0o022)) fail('root-sealed dependency path owner or mode is unsafe');
    for (let parent = dirname(path);; parent = dirname(parent)) {
      const ancestor = lstatSync(parent);
      if (!ancestor.isDirectory() || ancestor.isSymbolicLink() || ![0, trustedUid].includes(ancestor.uid) || (ancestor.mode & 0o022)) fail('root-sealed dependency ancestor is writable or untrusted');
      if (dirname(parent) === parent) break;
    }
    return info;
  };
  const dependencyStat = protectedPath(dependencyRoot, true);
  const path = join(dirname(dependencyRoot), ROOT_SEALED_DEPENDENCY_MARKER);
  const info = protectedPath(path, false);
  if (info.size > 16384) fail('root-sealed dependency proof is too large');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  let bytes;
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) fail('root-sealed dependency proof changed while opening');
    bytes = readFileSync(fd);
  } finally { closeSync(fd); }
  const receipt = JSON.parse(bytes.toString('utf8'));
  validateRootSealedInstallMetadata({ receipt, dependencyRoot, dependencyStat, expectedStrapiVersion, packageLockSha256, packageJsonSha256 });
  if (platform !== 'linux' || !hasExactReadOnlyMount(mountInfo ?? readFileSync('/proc/self/mountinfo', 'utf8'), dependencyRoot)) fail('root-sealed dependency root is not an exact read-only Linux mountpoint');
  return { receipt, proofSha256: hash(bytes) };
}

function artifactFingerprint(root, expectedStrapiVersion) {
  const entries = [];
  function visit(directory, prefix = '', dependencyRoot = null) {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (!dependencyRoot && directory === root && relativePath === 'node_modules') continue;
      const fullPath = join(directory, entry.name);
      const info = lstatSync(fullPath);
      if (info.isSymbolicLink()) {
        const target = readlinkSync(fullPath);
        const resolved = realpathSync(fullPath);
        if (dependencyRoot) {
          if (!isWithin(dependencyRoot, resolved)) fail(`dependency symlink escapes immutable node_modules tree: ${relativePath}`);
          entries.push({ path: relativePath, type: 'dependency-symlink', target, resolved: relative(dependencyRoot, resolved) });
        } else if (!isWithin(root, resolved)) {
          const uploadsRoot = resolve(root, '../../shared/uploads');
          const allowed = relativePath === 'public/uploads' && isWithin(uploadsRoot, resolved);
          if (!allowed) fail(`artifact has an undeclared external symlink: ${relativePath}`);
          entries.push({ path: relativePath, type: 'symlink', target, resolved });
        } else {
          entries.push({ path: relativePath, type: 'symlink', target, resolved });
        }
      } else if (info.isDirectory()) visit(fullPath, relativePath, dependencyRoot);
      else if (info.isFile()) entries.push({ path: relativePath, type: 'file', sha256: hash(readFileSync(fullPath)) });
      else fail(`unsupported special file in CMS artifact: ${relativePath}`);
    }
  }
  const dependencyLink = join(root, 'node_modules');
  let externalDependencyRoot = null;
  let artifactIdentityKind = 'content-tree-sha256';
  if (existsSync(dependencyLink) || (() => { try { lstatSync(dependencyLink); return true; } catch { return false; } })()) {
    const dependencyInfo = lstatSync(dependencyLink);
    if (!dependencyInfo.isSymbolicLink()) fail('artifact node_modules must be an explicit symlink to the immutable dependency tree');
    const dependencyRoot = realpathSync(dependencyLink);
    externalDependencyRoot = dependencyRoot;
    const dependencyStat = lstatSync(dependencyRoot);
    if (basename(dependencyRoot) !== 'node_modules' || !dependencyStat.isDirectory() || (dependencyStat.mode & 0o022) !== 0) {
      fail('external node_modules root must be a canonical, owned, non-writable dependency directory');
    }
    const lock = readJson(join(root, 'package-lock.json'), 'artifact package-lock.json');
    if (lock.lockfileVersion < 2 || lock.packages?.['node_modules/@strapi/strapi']?.version !== expectedStrapiVersion) {
      fail(`artifact package-lock.json does not bind @strapi/strapi ${expectedStrapiVersion}`);
    }
    const installed = readJson(join(dependencyRoot, '@strapi/strapi/package.json'), 'installed Strapi package.json');
    if (installed.version !== expectedStrapiVersion) fail(`external node_modules has @strapi/strapi ${installed.version}, expected ${expectedStrapiVersion}`);
    const provenancePath = join(root, '.install-provenance.json');
    let provenanceInfo;
    try { provenanceInfo = lstatSync(provenancePath); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    let sharedProofInfo;
    try { sharedProofInfo = lstatSync(join(dirname(dependencyRoot), ROOT_SEALED_DEPENDENCY_MARKER)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (sharedProofInfo) {
      if (provenanceInfo) fail('artifact and generation have conflicting dependency proofs');
      const { receipt: proof, proofSha256 } = readRootSealedDependencyProvenance({ dependencyRoot,
        expectedStrapiVersion, packageLockSha256: hash(readFileSync(join(root, 'package-lock.json'))),
        packageJsonSha256: hash(readFileSync(join(root, 'package.json'))) });
      artifactIdentityKind = 'root-sealed-generation-v3';
      entries.push({ path: 'node_modules', type: artifactIdentityKind, target: readlinkSync(dependencyLink),
        resolved: dependencyRoot, proofSha256, dependencyTreeSha256: proof.dependencyTreeSha256 });
    } else {
      fail('v3 runner requires root-sealed dependency attestation; legacy fallback is forbidden');
    }
  }
  visit(root);
  return { sha256: jsonHash(entries), externalDependencyRoot, artifactIdentityKind };
}
function assertNoOpenHandles(paths) {
  const probes = [];
  if (process.platform === 'linux' || process.platform === 'darwin') {
    probes.push(['lsof', ['-t', '--']]);
    if (process.platform === 'linux') probes.push(['fuser', ['-f']]);
  }
  let available = false;
  for (const [command, args] of probes) {
    const version = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 3000 });
    if (version.error?.code === 'ENOENT') continue;
    available = true;
    for (const path of paths) {
      const result = spawnSync(command, [...args, path], { encoding: 'utf8', timeout: 5000 });
      if (result.error) fail(`cannot check whether SQLite file is open (${command}): ${result.error.message}`);
      const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
      if (result.status === 0 && output) fail(`SQLite file has an open process handle (${path}): ${output}`);
      if (![0, 1].includes(result.status)) fail(`cannot determine whether SQLite file is open (${command} exit ${result.status}): ${(result.stderr ?? '').trim()}`);
    }
    return;
  }
  if (!available) fail('writer quiescence cannot be verified: neither lsof nor fuser is available');
}

function resolvePlan(artifactDir, { fingerprint = true } = {}) {
  const root = realpathSync(artifactDir);
  const migrationsRoot = realpathSync(join(root, 'database', 'migrations'));
  const manifestPath = join(migrationsRoot, 'plan.json');
  const manifest = readJson(manifestPath, 'migration plan');
  if (manifest.version !== 1 || !Array.isArray(manifest.steps) || manifest.steps.length === 0) fail('migration plan must have version 1 and at least one ordered step');
  const ids = new Set();
  const paths = new Set();
  let seenAfterSync = false;
  const steps = manifest.steps.map((step) => {
    if (!step || !STEP_ID.test(step.id ?? '') || ids.has(step.id)) fail(`invalid or duplicate migration step ID: ${step?.id ?? '<missing>'}`);
    ids.add(step.id);
    if (!['before-sync', 'after-sync'].includes(step.phase)) fail(`unsupported migration phase for ${step.id}`);
    if (step.phase === 'after-sync') seenAfterSync = true;
    if (step.phase === 'before-sync' && seenAfterSync) fail(`before-sync step appears after an after-sync step: ${step.id}`);
    if (!['strapi-native', 'data'].includes(step.kind)) fail(`unsupported migration step kind for ${step.id}`);
    if (step.kind === 'strapi-native' && step.phase !== 'before-sync') fail(`native Strapi migration must be before-sync: ${step.id}`);
    if (step.kind === 'data' && step.phase !== 'after-sync') fail(`explicit data migration must be after-sync: ${step.id}`);
    if (step.kind === 'data' && !['site-phones', 'occurrence-start-time', 'student-document-form', 'book-seller', 'book-seller-normalize', 'classification', 'normalize-documents-state', 'content-admin-permissions', 'reviewed-schedule', 'reviewed-documents', 'reviewed-content', 'organization-content-seed'].includes(step.handler)) fail(`unsupported data migration handler for ${step.id}`);
    if (step.handler === 'organization-content-seed'
        && (step.id !== 'organization-content-seed-v1' || step.phase !== 'after-sync' || step.kind !== 'data'
          || step.path !== 'data-steps/organization-content-seed.json')) fail('unsupported organization content seed step identity');
    if (step.handler === 'book-seller-normalize'
        && (step.id !== 'book-seller-normalize-v1' || step.phase !== 'after-sync' || step.kind !== 'data'
          || step.path !== 'data-steps/book-seller-normalize.mjs'
          || step.sha256 !== '2afda93b12f84c4b946dbbf8849f40cfb925297a7b169901bf82d37795d9f3e8')) fail('unsupported normalized book seller step identity');
    if ((step.handler === 'occurrence-start-time' || step.id === 'occurrence-start-time-v1' || step.path === 'data-steps/occurrence-start-time.mjs')
        && !isOccurrenceTimeStep(step)) fail('unsupported occurrence time step identity');
    if (typeof step.path !== 'string' || !step.path || isAbsolute(step.path) || step.path.split(/[\\/]/).includes('..')) fail(`invalid migration payload path for ${step.id}`);
    if (!HASH.test(step.sha256 ?? '')) fail(`missing SHA-256 for migration payload ${step.id}`);
    if (paths.has(step.path)) fail(`duplicate migration payload path: ${step.path}`);
    paths.add(step.path);
    const file = resolve(migrationsRoot, step.path);
    if (!isWithin(migrationsRoot, file)) fail(`migration payload escapes artifact: ${step.path}`);
    const info = lstatSync(file);
    if (!info.isFile() || info.isSymbolicLink()) fail(`migration payload must be a regular file: ${step.path}`);
    const digest = hash(readFileSync(file));
    if (digest !== step.sha256) fail(`migration payload SHA-256 mismatch for ${step.path}: expected ${step.sha256}, found ${digest}`);
    if (!step.source || typeof step.source.strapiVersion !== 'string' || !step.source.schema || !step.preconditions || !step.postconditions || !step.readback) {
      fail(`incomplete provenance, preconditions, postconditions, or readback for ${step.id}`);
    }
    return { ...step, absolutePath: file };
  });
  const reviewedSchedule = steps.filter(step => step.handler === 'reviewed-schedule');
  const reviewedDocuments = steps.filter(step => step.handler === 'reviewed-documents');
  const occurrenceIds = new Set(reviewedSchedule.map(step => step.id));
  if ((reviewedSchedule.length > 1 && (reviewedSchedule.length !== 2 || !occurrenceIds.has('seminar-occurrence-model-v1') || !occurrenceIds.has(OCCURRENCE_V2_STEP))) ||
      reviewedDocuments.length > 1 || (reviewedDocuments.length && (!reviewedSchedule.length || steps.indexOf(reviewedSchedule[0]) >= steps.indexOf(reviewedDocuments[0])))) fail('reviewed schedule must use one known occurrence version and precede reviewed documents');
  const reviewedContent = steps.filter(step => step.handler === 'reviewed-content');
  if (reviewedContent.length > 1 || (reviewedContent.length && (!reviewedDocuments.length || steps.indexOf(reviewedDocuments[0]) >= steps.indexOf(reviewedContent[0])))) fail('reviewed documents must precede reviewed content, with at most one content step');
  const permissionSteps = steps.filter(step => step.handler === 'content-admin-permissions');
  if (permissionSteps.length > 1 || (permissionSteps.length && reviewedSchedule.length && steps.indexOf(permissionSteps[0]) >= steps.indexOf(reviewedSchedule[0]))) fail('content-admin permissions must precede reviewed schedule, with at most one step');
  const nativeFiles = new Set(steps.filter(({ kind }) => kind === 'strapi-native').map(({ path }) => path));
  for (const entry of (awaitlessReadDir(migrationsRoot))) {
    if (entry.isFile() && /\.(?:js|sql)$/.test(entry.name) && !nativeFiles.has(entry.name)) fail(`unplanned native migration payload: ${entry.name}`);
  }
  if (!manifest.integrity || !Array.isArray(manifest.integrity.files) || manifest.integrity.files.length === 0) fail('migration plan must hash the runner and packaged data helpers');
  const integrityPaths = new Set();
  for (const file of manifest.integrity.files) {
    if (typeof file.path !== 'string' || !file.path || isAbsolute(file.path) || file.path.split(/[\\/]/).includes('..') || !HASH.test(file.sha256 ?? '')) fail(`invalid integrity file entry: ${file.path ?? '<missing>'}`);
    if (integrityPaths.has(file.path)) fail(`duplicate integrity path: ${file.path}`);
    integrityPaths.add(file.path);
    const fullPath = resolve(root, file.path);
    if (!isWithin(root, fullPath)) fail(`integrity file escapes artifact root: ${file.path}`);
    const info = lstatSync(fullPath);
    if (!info.isFile() || info.isSymbolicLink()) fail(`integrity file must be a regular file: ${file.path}`);
    const digest = hash(readFileSync(fullPath));
    if (digest !== file.sha256) fail(`integrity file SHA-256 mismatch for ${file.path}: expected ${file.sha256}, found ${digest}`);
  }
  const strapiAudit = 'scripts/audit-strapi-565-core-store.mjs';
  if (existsSync(join(root, strapiAudit)) && !integrityPaths.has(strapiAudit)) {
    fail('packaged Strapi upgrade auditor lacks its required plan integrity entry');
  }
  const programSchema = 'src/api/course-group/content-types/course-group/schema.json';
  if (existsSync(join(root, programSchema)) && !integrityPaths.has(programSchema)) {
    fail('packaged course-group schema lacks its required plan integrity entry');
  }
  const strapiVersions = new Set(steps.map(({ source }) => source.strapiVersion));
  if (strapiVersions.size !== 1) fail('all migration steps must target one exact Strapi source version');
  const historicalVersion = [...strapiVersions][0];
  const transition = manifest.transition ?? { sourceVersions: [historicalVersion], targetVersion: historicalVersion };
  const exactVersion = value => typeof value === 'string' && /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(value);
  // Migration step provenance remains pinned to the original 5.51.2 schema.
  // Current source admission is a separate, exact release contract: 5.51.2
  // may only use the original 5.65.0 plan; 5.68.0 plans accept 5.65.0 or
  // 5.68.0. Requiring the complete source list prevents a changed plan from
  // authorizing the unsupported direct 5.51.2 -> 5.68.0 transition.
  const approvedSourcesByHistoricalVersion = {
    '5.51.2': {
      '5.51.2': ['5.51.2'],
      '5.65.0': ['5.51.2', '5.65.0'],
      '5.68.0': ['5.65.0', '5.68.0'],
    },
  };
  const approvedSources = approvedSourcesByHistoricalVersion[historicalVersion]?.[transition?.targetVersion];
  if (!transition || !Array.isArray(transition.sourceVersions) || transition.sourceVersions.length === 0 ||
      !transition.sourceVersions.every(exactVersion) || new Set(transition.sourceVersions).size !== transition.sourceVersions.length ||
      !exactVersion(transition.targetVersion) || !transition.sourceVersions.includes(transition.targetVersion) ||
      !approvedSources || JSON.stringify(transition.sourceVersions) !== JSON.stringify(approvedSources)) {
    fail('invalid Strapi version transition');
  }
  const artifact = fingerprint
    ? artifactFingerprint(root, transition.targetVersion)
    : { sha256: null, externalDependencyRoot: null, artifactIdentityKind: null };
  return { root, migrationsRoot, manifestPath, manifest, steps, transition, planSha256: hash(readFileSync(manifestPath)), artifactSha256: artifact.sha256, externalDependencyRoot: artifact.externalDependencyRoot, artifactIdentityKind: artifact.artifactIdentityKind };
}
function fingerprintPlanArtifact(plan) {
  const strapiVersion = plan.transition?.targetVersion;
  if (!strapiVersion) fail('migration plan has no Strapi version for artifact identity');
  const artifact = artifactFingerprint(plan.root, strapiVersion);
  return { ...plan, artifactSha256: artifact.sha256, externalDependencyRoot: artifact.externalDependencyRoot, artifactIdentityKind: artifact.artifactIdentityKind };
}
function awaitlessReadDir(path) {
  // Kept synchronous because this is a short, local artifact integrity check.
  return require('node:fs').readdirSync(path, { withFileTypes: true });
}

function readSourceStrapiVersion(sourceCmsRoot, plan, fixtureVersion) {
  if (fixtureVersion) return fixtureVersion;
  const root = realpathSync(abs(sourceCmsRoot, 'sourceCmsRoot'));
  const packageJson = readJson(join(root, 'package.json'), 'source CMS package.json');
  const version = packageJson.dependencies?.['@strapi/strapi'] ?? packageJson.devDependencies?.['@strapi/strapi'];
  if (typeof version !== 'string' || version.startsWith('^') || version.startsWith('~')) fail('source CMS package.json must pin an exact @strapi/strapi version');
  const expected = new Set(plan.transition.sourceVersions);
  if (!expected.has(version)) fail(`source Strapi version ${version} is not supported by this migration plan (${[...expected].join(', ')})`);
  return version;
}

function ensureLedger(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${LINEAGE_TABLE} (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      lineage_id TEXT NOT NULL UNIQUE,
      source_snapshot_sha256 TEXT NOT NULL,
      source_schema_sha256 TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ikpk_migration_operations (
      operation_id TEXT PRIMARY KEY,
      lineage_id TEXT NOT NULL,
      source_snapshot_sha256 TEXT NOT NULL,
      source_schema_sha256 TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (lineage_id) REFERENCES ${LINEAGE_TABLE}(lineage_id)
    );
    CREATE TABLE IF NOT EXISTS ${LEDGER_TABLE} (
      lineage_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      step_id TEXT NOT NULL,
      payload_sha256 TEXT NOT NULL,
      result_json TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      PRIMARY KEY (lineage_id, step_id)
    );
  `);
}
function getLineage(db) {
  return db.prepare(`SELECT * FROM ${LINEAGE_TABLE} WHERE singleton = 1`).get();
}
function verifyOccurrenceV2Source(db, inherited) {
  const hasTable = (name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if (!hasTable(LINEAGE_TABLE) || !hasTable(LEDGER_TABLE)) fail('occurrence v2 requires the exact admitted database lineage and migration history');
  const lineage = getLineage(db);
  if (!lineage || lineage.lineage_id !== OCCURRENCE_V2_LINEAGE) fail('occurrence v2 source lineage is not eligible');
  // This ledger intentionally has no FK to the lineage table. Inspect every row so
  // orphaned/foreign-lineage history cannot be hidden by filtering to the admitted ID.
  const fullHistory = db.prepare(`SELECT lineage_id,step_id,payload_sha256 FROM ${LEDGER_TABLE} ORDER BY lineage_id,step_id`).all();
  if (fullHistory.some((row) => row.lineage_id !== lineage.lineage_id)) fail('occurrence v2 source migration history contains a foreign lineage');
  const history = fullHistory;
  if (inherited && history.some((row) => row.step_id === OCCURRENCE_V2_STEP)) return;
  if (history.length !== OCCURRENCE_V2_HISTORY.size || history.some((row, index) => {
    const expected = [...OCCURRENCE_V2_HISTORY.entries()].sort(([a], [b]) => a.localeCompare(b))[index];
    return !expected || row.step_id !== expected[0] || row.payload_sha256 !== expected[1];
  })) fail('occurrence v2 source migration history is unknown, partial, changed, or already applied');
}
function initializeLineage(db, sourceSnapshotSha256, sourceSchemaSha256) {
  ensureLedger(db);
  const current = getLineage(db);
  if (current) return current.lineage_id;
  const lineageId = hash(Buffer.from(randomUUID()));
  db.prepare(`INSERT INTO ${LINEAGE_TABLE} (singleton,lineage_id,source_snapshot_sha256,source_schema_sha256,created_at) VALUES (1,?,?,?,?)`)
    .run(lineageId, sourceSnapshotSha256, sourceSchemaSha256, new Date().toISOString());
  return lineageId;
}
function bindOperationToSource(db, { operationId, lineageId, sourceSnapshotSha256, sourceSchemaSha256 }) {
  ensureLedger(db);
  const row = db.prepare('SELECT lineage_id,source_snapshot_sha256,source_schema_sha256 FROM ikpk_migration_operations WHERE operation_id=?').get(operationId);
  if (row) {
    if (row.lineage_id !== lineageId || row.source_snapshot_sha256 !== sourceSnapshotSha256 || row.source_schema_sha256 !== sourceSchemaSha256) {
      fail('operation ID is already bound to a different source snapshot or lineage');
    }
    return;
  }
  db.prepare('INSERT INTO ikpk_migration_operations (operation_id,lineage_id,source_snapshot_sha256,source_schema_sha256,created_at) VALUES (?,?,?,?,?)')
    .run(operationId, lineageId, sourceSnapshotSha256, sourceSchemaSha256, new Date().toISOString());
}
function verifiedLegacyBookSeller(db, row, lineageId, step, operationId) {
  if (step.id !== 'book-seller-page-v1' || step.phase !== 'after-sync' || step.kind !== 'data'
      || step.handler !== 'book-seller' || step.path !== 'data-steps/book-seller.mjs'
      || !LEGACY_BOOK_SELLER_SHAS.has(row.payload_sha256) || !row.operation_id || row.operation_id === operationId) return false;
  let result;
  try { result = JSON.parse(row.result_json); } catch { return false; }
  const validResult = JSON.stringify(result) === JSON.stringify({ createdPages: 0, createdSeoComponents: 0, createdPageLinks: 0 })
    || JSON.stringify(result) === JSON.stringify({ createdPages: 2, createdSeoComponents: 2, createdPageLinks: 2 });
  if (!validResult || typeof row.completed_at !== 'string' || !Number.isFinite(Date.parse(row.completed_at))) return false;
  const lineage = db.prepare(`SELECT lineage_id,source_snapshot_sha256,source_schema_sha256 FROM ${LINEAGE_TABLE} WHERE singleton=1`).get();
  const operation = db.prepare(`SELECT lineage_id,source_snapshot_sha256,source_schema_sha256 FROM ikpk_migration_operations WHERE operation_id=?`).get(row.operation_id);
  return Boolean(lineage && operation && lineage.lineage_id === lineageId && operation.lineage_id === lineageId
    && HASH.test(lineage.source_snapshot_sha256 ?? '') && HASH.test(lineage.source_schema_sha256 ?? '')
    && HASH.test(operation.source_snapshot_sha256 ?? '') && HASH.test(operation.source_schema_sha256 ?? ''));
}
export function completedStep(db, lineageId, step, operationId) {
  const row = db.prepare(`SELECT operation_id, payload_sha256, result_json, completed_at FROM ${LEDGER_TABLE} WHERE lineage_id = ? AND step_id = ?`).get(lineageId, step.id);
  if (!row) return null;
  if (row.payload_sha256 !== step.sha256 && !verifiedLegacyBookSeller(db, row, lineageId, step, operationId)) fail(`step ID ${step.id} is already recorded with a different SHA-256; refusing to reuse it`);
  return row;
}
function recordStep(db, { operationId, lineageId, step, result }) {
  const existing = completedStep(db, lineageId, step, operationId);
  if (existing) {
    if (existing.operation_id !== operationId) return existing;
    return existing;
  }
  db.prepare(`INSERT INTO ${LEDGER_TABLE} (lineage_id,operation_id,step_id,payload_sha256,result_json,completed_at) VALUES (?,?,?,?,?,?)`)
    .run(lineageId, operationId, step.id, step.sha256, JSON.stringify(result ?? {}), new Date().toISOString());
  return db.prepare(`SELECT operation_id,payload_sha256,result_json,completed_at FROM ${LEDGER_TABLE} WHERE lineage_id=? AND step_id=?`).get(lineageId, step.id);
}

let defaultLifecycleQueue = Promise.resolve();
export function productionLifecycle(artifactDir, closedLoadSecrets) {
  return {
    loadClosed({ candidateDbPath, onCheckpoint }) {
      const predecessor = defaultLifecycleQueue;
      let releaseLifecycle;
      const lifecycleHeld = new Promise((resolve) => { releaseLifecycle = resolve; });
      const task = predecessor.then(async () => {
        const previousCwd = process.cwd();
        const environmentKeys = ['DATABASE_FILENAME', 'DATABASE_CLIENT', 'DATABASE_URL', 'TZ', ...CLOSED_STRAPI_RUNTIME_KEYS];
        const previousEnvironment = Object.fromEntries(environmentKeys.map((key) => [key, process.env[key]]));
        let restored = false;
        const restoreContext = () => {
          if (restored) return;
          restored = true;
          try {
            for (const [key, value] of Object.entries(previousEnvironment)) {
              if (value === undefined) delete process.env[key];
              else process.env[key] = value;
            }
            process.chdir(previousCwd);
          } finally { releaseLifecycle(); }
        };
        let handedOff = false;
        process.chdir(artifactDir);
        process.env.DATABASE_FILENAME = candidateDbPath;
        process.env.DATABASE_CLIENT = 'sqlite';
        delete process.env.DATABASE_URL;
        process.env.TZ = 'UTC';
        for (const key of CLOSED_STRAPI_SECRET_KEYS) process.env[key] = closedLoadSecrets[key];
        process.env.HOST = '127.0.0.1';
        process.env.PORT = '0';
        process.env.STRAPI_TELEMETRY_DISABLED = 'true';
        process.env.IKPK_MIGRATION_CLOSED_LOAD = 'true';
        process.env.IKPK_ENABLE_CAPTURE_TOKEN_BOOTSTRAP = '0';
        delete process.env.CONTENT_ADMIN_EMAIL;
        delete process.env.CONTENT_ADMIN_PASSWORD;
        delete process.env.CMS_TOKEN;
        const artifactRequire = createRequire(join(artifactDir, 'package.json'));
        let instance;
        let destroyInstance;
        let lifecycleHandle;
        try {
          const { createStrapi } = artifactRequire('@strapi/strapi');
          instance = createStrapi({ appDir: artifactDir, distDir: join(artifactDir, 'dist') });
          const connection = instance.config?.get?.('database.connection');
          const actualClient = connection?.client;
          const actualFilename = connection?.connection?.filename;
          if (actualClient !== 'sqlite' || typeof actualFilename !== 'string' || resolve(actualFilename) !== candidateDbPath) {
            fail(`closed Strapi resolved an unsafe database target before load (client=${actualClient ?? '<unknown>'}, filename=${actualFilename ?? '<unknown>'})`);
          }
          await instance.load();
          destroyInstance = instance.destroy.bind(instance);
          lifecycleHandle = { strapi: instance, destroy: async (...args) => {
            try { return await destroyInstance(...args); }
            finally { restoreContext(); }
          } };
          await onCheckpoint?.('strapi-load-complete');
          handedOff = true;
          return lifecycleHandle;
        } catch (error) {
          try {
            if (lifecycleHandle) await lifecycleHandle.destroy();
            else if (destroyInstance) await destroyInstance();
            else await instance?.destroy();
          } catch { /* preserve original load error */ }
          throw error;
        } finally {
          if (!handedOff) restoreContext();
        }
      });
      defaultLifecycleQueue = task.then(() => lifecycleHeld, () => undefined);
      return task;
    },
    async runOrganizationSeed({ candidateDbPath, operationId, seed, privateDirectory, manifestSha256,
      seedSha256, onTokenIntent, onTokenCreated, recordCompletion, onCheckpoint }) {
      const instance = await this.loadClosed({ candidateDbPath, onCheckpoint });
      try {
        return await applyOrganizationContentSeedWithTemporaryToken(seed, {
          strapi: instance.strapi, operationId, privateDirectory,
          seedManifestSha256: manifestSha256, seedSha256, onTokenIntent, onTokenCreated,
          onApplied: recordCompletion,
        });
      } finally { await this.destroy(instance); }
    },
    async cleanupOrganizationSeedToken({ candidateDbPath, reservation, onCheckpoint }) {
      const instance = await this.loadClosed({ candidateDbPath, onCheckpoint });
      try { return await cleanupOrganizationSeedTemporaryToken(instance.strapi, reservation); }
      finally { await this.destroy(instance); }
    },
    destroy(instance) { return instance.destroy(); },
  };
}

function receiptFrom(path, operationId) {
  const receipt = readJson(path, 'operation receipt');
  if (receipt.operationId !== operationId) fail(`receipt belongs to a different operation (${receipt.operationId})`);
  return receipt;
}
function readCandidateState(candidateDbPath, receipt) {
  const db = openDatabase(candidateDbPath);
  try {
    const lineage = getLineage(db);
    if (!lineage) fail('candidate has no migration lineage record');
    const history = db.prepare(`SELECT operation_id,step_id,payload_sha256,result_json,completed_at FROM ${LEDGER_TABLE} WHERE lineage_id=? ORDER BY completed_at,step_id`).all(lineage.lineage_id);
    if (receipt) for (const row of history) {
      const step = receipt.steps.find(item => item.id === row.step_id);
      if (step && row.payload_sha256 !== step.sha256 && verifiedLegacyBookSeller(db, row, lineage.lineage_id, step, receipt.operationId)) row.legacyBookSellerVerified = true;
    }
    return { lineage, history, schema: sqliteSnapshot(db) };
  } finally { db.close(); }
}
function publicStatus(receipt, state) {
  const byId = new Map(state.history.map((row) => [row.step_id, row]));
  return {
    operationId: receipt.operationId,
    lineageId: state.lineage.lineage_id,
    phase: receipt.phase,
    planSha256: receipt.planSha256,
    source: receipt.source,
    steps: receipt.steps.map((step) => {
      const row = byId.get(step.id);
      return {
        id: step.id,
        phase: step.phase,
        status: row ? (row.payload_sha256 === step.sha256 || row.legacyBookSellerVerified ? 'completed' : 'hash-mismatch') : (step.kind === 'strapi-native' ? 'strapi-managed' : 'pending'),
        payloadSha256: row?.payload_sha256 ?? step.sha256,
        ...(row ? { result: JSON.parse(row.result_json), completedAt: row.completed_at } : {}),
      };
    }),
    ...(receipt.activation ? { activation: receipt.activation } : {}),
  };
}

function validateNativeHistory(db, plan) {
  const expected = plan.steps.filter(({ kind }) => kind === 'strapi-native').map(({ path }) => basename(path)).sort();
  if (expected.length === 0) return;
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='strapi_migrations'").get();
  if (!table) fail('Strapi migration history is missing after closed startup; candidate state is unknown, discard and reprepare');
  const columns = db.prepare('PRAGMA table_info(strapi_migrations)').all().map(({ name }) => name);
  if (!columns.includes('name')) fail('Strapi migration history has an unsupported schema; candidate state is unknown, discard and reprepare');
  const applied = db.prepare('SELECT name FROM strapi_migrations ORDER BY name').all().map(({ name }) => basename(name));
  for (const migration of expected) {
    if (!applied.includes(migration)) fail(`native migration history is incomplete for ${migration}; candidate may have crossed Strapi's commit/history gap, discard and reprepare from pristine source`);
  }
}

function verifyPlanAndReceipt(plan, receipt) {
  if (receipt.planSha256 !== plan.planSha256) fail('candidate receipt and migration plan differ; discard and reprepare');
  if (receipt.artifactSha256 && receipt.artifactSha256 !== plan.artifactSha256) fail('CMS artifact identity changed after preparation; discard and reprepare');
  if (receipt.artifactIdentityKind !== plan.artifactIdentityKind) fail('CMS artifact identity method changed after preparation; discard and reprepare');
  if ((receipt.externalDependencyRoot ?? null) !== (plan.externalDependencyRoot ?? null)) fail('external immutable dependency root changed after preparation; discard and reprepare');
  if (JSON.stringify(receipt.steps.map(({ id, sha256 }) => [id, sha256])) !== JSON.stringify(plan.steps.map(({ id, sha256 }) => [id, sha256]))) {
    fail('candidate receipt step identities differ from the packaged plan; discard and reprepare');
  }
}

function verifyStageSnapshot(receipt, stageId) {
  const saved = receipt.stageSnapshots?.[stageId], expectedPath = join(receipt.stageSnapshotDir, `${receipt.operationId}.${stageId}.db`);
  if (!saved || saved.path !== expectedPath) fail(`stage snapshot missing or misbound: ${stageId}`);
  const info = lstatSync(saved.path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || realpathSync(saved.path) !== saved.path || (info.mode & 0o777) !== 0o400 || (typeof process.getuid === 'function' && info.uid !== process.getuid()) || snapshotFingerprint(saved.path) !== saved.snapshotFingerprint) fail(`stage snapshot changed: ${stageId}`);
}
function verifyCompletedStageSnapshots(receipt, plan) {
  if (!receipt.stageSnapshotDir) return;
  privateDirectory(receipt.stageSnapshotDir, 'stage snapshot directory');
  const required = ['schema', ...plan.steps.filter(step => step.kind === 'data').map(step => step.id)];
  if (receipt.pendingSnapshotStep || JSON.stringify(Object.keys(receipt.stageSnapshots ?? {}).sort()) !== JSON.stringify([...required].sort())) fail('stage snapshot set is incomplete or pending');
  for (const stageId of required) verifyStageSnapshot(receipt, stageId);
  if (!receipt.inheritedCohort) for (const step of plan.steps.filter(step => ['reviewed-schedule', 'reviewed-documents', 'reviewed-content'].includes(step.handler))) verifyReviewedStepBinding(step, receipt.reviewedSteps?.[step.id]);
}
function readPrivateReview(pathValue, expectedFileSha256, label) {
  if (!HASH.test(expectedFileSha256 ?? '')) fail(`missing review file hash: ${label}`);
  const path = abs(pathValue, 'review file');
  if (path !== pathValue || privateDirectory(dirname(path), 'review file directory') !== dirname(path)) fail(`review file path is not canonical: ${label}`);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > 50_000_000 || (info.mode & 0o077) || (typeof process.getuid === 'function' && info.uid !== process.getuid())) fail(`review file must be private and unlinked: ${label}`);
    const bytes = readFileSync(fd);
    if (hash(bytes) !== expectedFileSha256) fail(`review file changed: ${label}`);
    try { return JSON.parse(bytes.toString('utf8')); } catch { fail(`review file is invalid JSON: ${label}`); }
  } finally { closeSync(fd); }
}
function verifyReviewedStepBinding(step, binding) {
  if (!binding || !HASH.test(binding.expectedPlanDigest ?? '')) fail(`missing reviewed binding for ${step.id}`);
  const reviewed = readPrivateReview(binding.reviewFilePath, binding.expectedReviewFileSha256, step.id);
  const actual = step.handler === 'reviewed-schedule' ? reviewed?.plan?.planDigest : reviewed?.digest;
  if (actual !== binding.expectedPlanDigest) fail(`review plan digest differs: ${step.id}`);
}
async function recordStepInKnex(trx, { operationId, lineageId, step, result }) {
  if (typeof trx !== 'function') fail('content-admin migration did not provide its database transaction');
  const existing = await trx(LEDGER_TABLE).where({ lineage_id: lineageId, step_id: step.id }).first();
  if (existing) {
    if (existing.payload_sha256 !== step.sha256) fail(`step ID ${step.id} has a different payload hash`);
    return existing;
  }
  const row = { lineage_id: lineageId, operation_id: operationId, step_id: step.id, payload_sha256: step.sha256, result_json: JSON.stringify(result ?? {}), completed_at: new Date().toISOString() };
  await trx(LEDGER_TABLE).insert(row);
  return row;
}

function organizationSeedTokenReservation(receipt, receiptPath, organizationSeed, operationId, tokenId) {
  const identity = organizationSeedTemporaryTokenIdentity({
    operationId, seedManifestSha256: organizationSeed.seedSha256,
    seedSha256: organizationContentSeedFingerprint(organizationSeed.seed),
  });
  const current = receipt.organizationSeed?.tokenReservation;
  if (current) {
    for (const [key, value] of Object.entries(identity)) {
      if (current[key] !== value) fail('temporary token reservation differs from the admitted organization seed');
    }
    if (current.version !== 1 || (current.tokenId !== null && current.tokenId !== undefined
        && (!Number.isInteger(current.tokenId) || current.tokenId < 1))) {
      fail('temporary token reservation is malformed');
    }
    if (tokenId !== undefined && current.tokenId != null && current.tokenId !== tokenId) {
      fail('temporary token ID differs from its durable operation reservation');
    }
    if (tokenId !== undefined && current.tokenId !== tokenId) {
      current.tokenId = tokenId;
      atomicJson(receiptPath, receipt);
    }
    return current;
  }
  if (tokenId !== undefined) fail('temporary token was created without its durable operation reservation');
  const reservation = { version: 1, ...identity, tokenId: null };
  receipt.organizationSeed.tokenReservation = reservation;
  atomicJson(receiptPath, receipt);
  return reservation;
}

function organizationSeedEffectsFromLedger(row, { operationId, step, organizationSeed, reservation }) {
  if (!row || row.operation_id !== operationId || row.payload_sha256 !== step.sha256) {
    fail('organization seed ledger row differs from the admitted operation and step');
  }
  let recorded;
  try { recorded = JSON.parse(row.result_json); }
  catch { fail('organization seed ledger result is not valid JSON'); }
  const seedSha256 = organizationContentSeedFingerprint(organizationSeed.seed);
  const expectedDocumentDigests = organizationSeed.seed.documents.map(({ key, sha256 }) => ({ key, sha256 }));
  const temporaryTokenId = recorded?.temporaryTokenId;
  if (!['applied', 'already-applied'].includes(recorded?.status)
      || recorded.operationId !== operationId
      || recorded.seedManifestSha256 !== organizationSeed.seedSha256
      || recorded.seedSha256 !== seedSha256
      || JSON.stringify(recorded.evidence) !== JSON.stringify(organizationSeed.evidence)
      || JSON.stringify(recorded.documents) !== JSON.stringify(organizationSeed.documentDigests)
      || recorded.documentCount !== expectedDocumentDigests.length
      || JSON.stringify(recorded.documentDigests) !== JSON.stringify(expectedDocumentDigests)
      || !Number.isInteger(recorded.initializedTeachers) || recorded.initializedTeachers < 0
      || !Number.isInteger(temporaryTokenId) || temporaryTokenId < 1
      || reservation?.version !== 1 || reservation.operationId !== operationId
      || reservation.manifestSha256 !== organizationSeed.seedSha256
      || reservation.seedSha256 !== seedSha256 || reservation.tokenId !== temporaryTokenId) {
    fail('organization seed ledger effects do not match the admitted manifest, fingerprint, token and operation');
  }
  return {
    status: recorded.status, seedSha256, documentCount: recorded.documentCount,
    documentDigests: expectedDocumentDigests, initializedTeachers: recorded.initializedTeachers,
    temporaryTokenId,
  };
}

async function cleanupOrganizationSeedToken(adapter, candidateDbPath, reservation, onCheckpoint) {
  if (!reservation) return;
  if (typeof adapter.cleanupOrganizationSeedToken !== 'function') {
    fail('resuming an organization seed requires the trusted closed Strapi token cleanup adapter');
  }
  await adapter.cleanupOrganizationSeedToken({ candidateDbPath, reservation, onCheckpoint });
}

// Only a root-sealed, operation-bound CI artifact may authorize this narrow
// schema normalization. Legacy and direct writable artifacts retain old rules.
function hasAdmittedProgramSchema(plan, receipt) {
  try {
    const root = realpathSync(plan.root);
    const generation = dirname(root);
    if (process.platform !== 'linux' || root !== plan.root || basename(root) !== 'cms-artifact'
        || basename(dirname(generation)) !== 'migration-code'
        || !hasExactReadOnlyMount(readFileSync('/proc/self/mountinfo', 'utf8'), root)) return false;
    const marker = join(generation, '.complete');
    for (const path of [root, generation, marker, plan.manifestPath]) {
      if (realpathSync(path) !== path) return false;
      const info = lstatSync(path);
      if (info.uid !== 0 || (info.mode & 0o022) || info.isSymbolicLink()
          || (!info.isFile() && !info.isDirectory()) || (info.isFile() && info.nlink !== 1)) return false;
    }
    for (let path = dirname(generation);; path = dirname(path)) {
      const info = lstatSync(path);
      if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== 0 || (info.mode & 0o022)) return false;
      if (dirname(path) === path) break;
    }
    const identity = readJson(marker, 'protected migration identity');
    if (identity.version !== 1 || identity.sourceSha !== receipt.sourceCommitSha
        || identity.operationId !== receipt.operationId || !HASH.test(identity.payloadSha256 ?? '')
        || basename(generation) !== `${identity.sourceSha}-${identity.operationId}-${identity.payloadSha256.slice(0, 16)}`) return false;
    return true;
  } catch { return false; }
}

function preservationAudit(receipt, plan) {
  receipt.candidatePostMigrationSha256 = hash(readFileSync(receipt.candidateDbPath));
  receipt.candidatePostMigrationFileFingerprint = sourceFileFingerprint(receipt.candidateDbPath);
  let organizationSeed = null, privateDocumentsDirectory = null;
  if (plan.steps.some(step => step.handler === 'organization-content-seed')) {
    const binding = receipt.organizationSeed?.binding;
    if (!binding || binding.operationId !== receipt.operationId) fail('organization seed preservation audit is missing its operation-bound input receipt');
    organizationSeed = readOrganizationSeedManifest({
      directory: abs(binding.directory, 'organization seed directory'),
      expectedSeedSha256: binding.seedSha256,
      operationId: receipt.operationId,
    });
    privateDocumentsDirectory = privateDirectory(abs(binding.privateDocumentsDirectory, 'private documents directory'), 'private documents directory');
  }
  const result = auditMigration({
    sourceDbPath: receipt.sourceDbPath,
    candidateDbPath: receipt.candidateDbPath,
    plan: { ...plan, manifestPath: plan.manifestPath },
    receipt,
    organizationSeed,
    privateDocumentsDirectory,
    allowPlanProgramSchema: hasAdmittedProgramSchema(plan, receipt),
  });
  receipt.preservation = {
    private: true,
    passed: result.passed,
    sourceSchemaFingerprint: result.source?.schemaFingerprint,
    candidateSchemaFingerprint: result.candidate?.schemaFingerprint,
    transformationCounts: result.transformations,
    differenceCount: result.differences?.length,
    auditedAt: new Date().toISOString(),
  };
  if (!result.passed) fail(`migration preservation audit did not pass (${result.differences.map(({ table, kind, changedFields }) => `${table}:${kind}${changedFields ? `(${changedFields.join(',')})` : ''}`).join(', ')}); candidate remains private and cannot be activated`);
  return result;
}

/** Prepare a private, consistent SQLite candidate and execute its versioned migration plan. */
const SEMINAR_HANDLERS = new Set(['content-admin-permissions', 'reviewed-schedule', 'reviewed-documents', 'reviewed-content']);
function seminarSteps(plan) { return plan.steps.filter(step => SEMINAR_HANDLERS.has(step.handler)); }
function sealedJson(pathValue, expected, label) {
  if (!HASH.test(expected ?? '')) fail(`${label} needs an independently admitted digest`);
  const path = abs(pathValue, label), info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || realpathSync(path) !== path) fail(`${label} path is unsafe`);
  const bytes = readFileSync(path);
  if (hash(bytes) !== expected) fail(`${label} differs from independent admission`);
  return JSON.parse(bytes.toString('utf8'));
}
function verifyInheritedSeminarCohort(admission, sourceDbPath, plan) {
  const manifest = sealedJson(admission.manifestPath, admission.expectedManifestSha256, 'inherited cohort manifest');
  const prior = sealedJson(admission.receiptPath, admission.expectedReceiptSha256, 'inherited cohort receipt');
  if (manifest.version !== 2 || manifest.receiptSha256 !== admission.expectedReceiptSha256
      || manifest.database?.path !== sourceDbPath || prior.phase !== 'prepared'
      || prior.operationId !== manifest.operationId || prior.sourceCommitSha !== manifest.sourceCommit
      || prior.artifactSha256 !== manifest.cmsArtifactSha256 || prior.planSha256 !== manifest.migrationPlanDigest
      || prior.registryBinding?.registrySha256 !== manifest.registrySha256
      || !HASH.test(prior.seminarLineageId ?? '')) fail('inherited cohort is not a sealed prior migration');
  const expectedSteps = seminarSteps(plan);
  if (expectedSteps.length !== 4 || new Set(expectedSteps.map(step => step.handler)).size !== 4) fail('inherited cohort requires the exact four seminar steps');
  for (const step of expectedSteps) {
    const old = prior.steps.find(item => item.id === step.id);
    if (!old || old.sha256 !== step.sha256 || old.handler !== step.handler) fail('inherited seminar step identity changed');
  }
  const source = readCandidateState(sourceDbPath), ids = new Set(expectedSteps.map(step => step.id));
  const inherited = source.history.filter(row => ids.has(row.step_id));
  if (source.lineage.lineage_id !== prior.seminarLineageId || JSON.stringify(source.lineage) !== JSON.stringify(prior.seminarLineage) || inherited.length !== 4
      || JSON.stringify(inherited) !== JSON.stringify(prior.seminarStepHistory)
      || inherited.some(row => row.payload_sha256 !== expectedSteps.find(step => step.id === row.step_id).sha256)) fail('inherited seminar ledger differs from the sealed cohort');
  const registryPath = abs(admission.registryPath, 'inherited registry');
  if (hash(readFileSync(registryPath)) !== manifest.registrySha256) fail('inherited registry differs from the sealed cohort');
  return { manifest, history: inherited, lineageId: source.lineage.lineage_id };
}

/** Keep exact historical v1 cohorts on their recorded implementation; use v2 only
 * for the one explicitly admitted source history or an already sealed v2 child. */
function selectOccurrenceStep(release, sourceDbPath, inheritedAdmission) {
  const candidates=release.steps.filter(step=>step.handler==='reviewed-schedule');
  if(candidates.length<=1)return release;
  if(candidates.length!==2)fail('release must contain the known v1 and v2 occurrence choices');
  let selected;
  if(inheritedAdmission!==undefined){
    const prior=sealedJson(inheritedAdmission.receiptPath,inheritedAdmission.expectedReceiptSha256,'inherited cohort receipt');
    const recorded=(prior.steps??[]).filter(step=>step.handler==='reviewed-schedule'&&['seminar-occurrence-model-v1',OCCURRENCE_V2_STEP].includes(step.id));
    if(recorded.length!==1)fail('inherited receipt must identify exactly one occurrence version');
    selected=candidates.find(step=>step.id===recorded[0].id&&step.sha256===recorded[0].sha256&&step.handler===recorded[0].handler);
    if(!selected)fail('inherited occurrence step is not an exact packaged version');
  }else{
    const source=openDatabase(sourceDbPath,{readonly:true});
    try{verifyOccurrenceV2Source(source,false);}finally{source.close();}
    selected=candidates.find(step=>step.id===OCCURRENCE_V2_STEP);
    if(!selected)fail('eligible source has no packaged v2 occurrence step');
  }
  return {...release,steps:release.steps.filter(step=>step.handler!=='reviewed-schedule'||step.id===selected.id)};
}

/** Select the exact already-admitted occurrence variant recorded in an immutable receipt. */
export function selectOccurrenceStepFromReceipt(release, receipt) {
  const candidates = release.steps.filter(step => step.handler === 'reviewed-schedule');
  if (candidates.length <= 1) return release;
  if (candidates.length !== 2) fail('release must contain the known v1 and v2 occurrence choices');
  const knownIds = new Set(['seminar-occurrence-model-v1', OCCURRENCE_V2_STEP]);
  const recorded = (receipt.steps ?? []).filter(step => step.handler === 'reviewed-schedule');
  if (recorded.length !== 1 || !knownIds.has(recorded[0]?.id)) {
    fail('prepared receipt must identify exactly one known occurrence version');
  }
  const selected = candidates.find(step => step.id === recorded[0].id
    && step.sha256 === recorded[0].sha256 && step.handler === recorded[0].handler);
  if (!selected) fail('prepared receipt occurrence step is not an exact packaged version');
  return { ...release, steps: release.steps.filter(step => step.handler !== 'reviewed-schedule' || step.id === selected.id) };
}

export function verifyRegistryBinding({ binding, receipt, candidateDbPath, contract }) {
  if (!binding || binding.version !== 1 || binding.operationId !== receipt.operationId
      || binding.sourceCommit !== receipt.sourceCommitSha || binding.migrationPlanDigest !== receipt.planSha256
      || binding.sourceDatabaseSha256 !== receipt.source.snapshotSha256 || binding.cmsArtifactSha256 !== receipt.artifactSha256
      || binding.proofArtifactSha256 !== contract.proofArtifact.sha256
      || !HASH.test(binding.candidateDatabaseSha256 ?? '') || !HASH.test(binding.registrySha256 ?? '')) fail('registry cohort identity differs from the reviewed migration');
  const registryPath = abs(binding.registryPath, 'registry file');
  assertDistinctPaths([...databasePathSet('source database', receipt.sourceDbPath), ...databasePathSet('candidate database', candidateDbPath), ['registry file', registryPath]]);
  const registryInfo = lstatSync(registryPath);
  if (!registryInfo.isFile() || registryInfo.isSymbolicLink() || registryInfo.nlink !== 1) fail('registry file must be a regular single-link file');
  const bytes = readFileSync(registryPath);
  if (hash(bytes) !== binding.registrySha256) fail('registry file differs from its independently reviewed SHA-256');
  let entries; try { entries = JSON.parse(bytes.toString('utf8')); } catch { fail('registry file is not JSON'); }
  if (!Array.isArray(entries)) fail('registry must be an array');
  const identities = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry.documentId !== 'string' || !entry.documentId
        || typeof entry.publishedAt !== 'string' || !entry.publishedAt || typeof entry.updatedAt !== 'string' || !entry.updatedAt
        || !['paid-zero-price', 'missing-duration'].includes(entry.condition) || !/^sha256:[a-f0-9]{64}$/.test(entry.recordFingerprint ?? '')) fail('invalid reviewed historical registry entry');
    const identity = JSON.stringify([entry.documentId, entry.condition]);
    if (identities.has(identity)) fail('duplicate reviewed historical registry entry');
    identities.add(identity);
  }
  if (existsSync(`${candidateDbPath}-wal`) && lstatSync(`${candidateDbPath}-wal`).size !== 0) fail('registry binding requires a checkpointed candidate without pending WAL');
  if (hash(readFileSync(candidateDbPath)) !== binding.candidateDatabaseSha256) fail('registry binding candidate database digest mismatch');
}

export async function prepareMigration({ sourceDbPath: rawSourceDbPath, candidateDbPath: rawCandidateDbPath, artifactDir: rawArtifactDir, receiptPath: rawReceiptPath, operationId, sourceCmsRoot, sourceStrapiVersion, sourceCommitSha, lifecycleAdapter, onCheckpoint, stageSnapshotDir: rawStageSnapshotDir, stopAfterStage, reviewedStep, compositionReview, registryReview, inheritedCohort, proofArtifactSha256, organizationSeedDirectory: rawOrganizationSeedDirectory, organizationSeedSha256: expectedOrganizationSeedSha256, privateDocumentsDirectory: rawPrivateDocumentsDirectory }) {
  const closedLoadSecrets = createClosedStrapiSecrets();
  const sourceDbPath = abs(rawSourceDbPath, 'sourceDbPath');
  const candidateDbPath = abs(rawCandidateDbPath, 'candidateDbPath');
  const artifactDir = abs(rawArtifactDir, 'artifactDir');
  const receiptPath = abs(rawReceiptPath, 'receiptPath');
  const stageSnapshotDir = rawStageSnapshotDir === undefined ? null : privateDirectory(abs(rawStageSnapshotDir, 'stageSnapshotDir'), 'stage snapshot directory');
  if (!STEP_ID.test(operationId ?? '')) fail('operationId must be a stable non-empty identifier');
  if (onCheckpoint !== undefined && typeof onCheckpoint !== 'function') fail('onCheckpoint must be a function when provided');
  const artifactReal = realpathSync(artifactDir);
  const candidateParent = privateDirectory(dirname(candidateDbPath), 'candidate parent directory');
  const receiptParent = privateDirectory(dirname(receiptPath), 'receipt parent directory');
  if (candidateParent !== dirname(candidateDbPath) || receiptParent !== dirname(receiptPath)) fail('candidate or receipt path traverses a symlinked parent');
  assertDistinctPaths([
    ...databasePathSet('source database', sourceDbPath),
    ...databasePathSet('candidate database', candidateDbPath),
    ['operation receipt', receiptPath],
  ]);
  if (isWithin(artifactReal, receiptPath) || isWithin(artifactReal, candidateDbPath)) fail('candidate database and operation receipt must be outside the CMS artifact/Git tree');
  if (stageSnapshotDir && (isWithin(artifactReal, stageSnapshotDir) || isWithin(stageSnapshotDir, sourceDbPath) || isWithin(stageSnapshotDir, candidateDbPath) || isWithin(stageSnapshotDir, receiptPath))) fail('stage snapshot directory must be private and separate from the artifact, source, candidate and receipt');
  if (candidateDbPath === sourceDbPath) fail('candidate database must not be the source database');
  let release = selectOccurrenceStep(resolvePlan(artifactReal, { fingerprint: false }), sourceDbPath, inheritedCohort);
  const organizationSeedInputsSupplied = rawOrganizationSeedDirectory !== undefined
    || expectedOrganizationSeedSha256 !== undefined;
  if (!organizationSeedInputsSupplied) {
    release = { ...release, steps: release.steps.filter(step => !['organization-content-seed', 'book-seller-normalize'].includes(step.handler)) };
  }
  const organizationSeedStep = release.steps.find(step => step.handler === 'organization-content-seed');
  let organizationSeed = null;
  let privateDocumentsDirectory = null;
  if (organizationSeedStep) {
    if (!rawOrganizationSeedDirectory || !rawPrivateDocumentsDirectory) fail('organization seed requires --organization-seed-dir and IKPK_PRIVATE_DOCUMENTS_ROOT');
    organizationSeed = readOrganizationSeedManifest({
      directory: abs(rawOrganizationSeedDirectory, 'organizationSeedDirectory'),
      expectedSeedSha256: expectedOrganizationSeedSha256,
      operationId,
    });
    privateDocumentsDirectory = privateDirectory(abs(rawPrivateDocumentsDirectory, 'privateDocumentsDirectory'), 'private documents directory');
    if (isWithin(artifactReal, organizationSeed.directory) || isWithin(organizationSeed.directory, artifactReal)
        || isWithin(privateDocumentsDirectory, organizationSeed.directory) || isWithin(organizationSeed.directory, privateDocumentsDirectory)
        || isWithin(artifactReal, privateDocumentsDirectory) || isWithin(privateDocumentsDirectory, artifactReal)) {
      fail('organization seed, private document vault and immutable CMS artifact must be separate trees');
    }
    assertDistinctPaths([
      ['organization seed JSON', organizationSeed.manifestPath],
      ...organizationSeed.documentDigests.map(item => [`organization seed PDF ${item.file}`, join(organizationSeed.directory, item.file)]),
      ...databasePathSet('source database', sourceDbPath),
      ...databasePathSet('candidate database', candidateDbPath),
      ['operation receipt', receiptPath],
    ]);
  } else if (rawOrganizationSeedDirectory !== undefined || expectedOrganizationSeedSha256 !== undefined) {
    fail('organization seed input was supplied to a release without the admitted organization seed step');
  }
  const reviewedHandlers = new Set(['reviewed-schedule', 'reviewed-documents', 'reviewed-content']);
  if (release.steps.some(step => reviewedHandlers.has(step.handler)) && !/^[a-f0-9]{40}$/.test(sourceCommitSha ?? '')) fail('reviewed seminar steps require a full source commit SHA from the trusted release admission');
  if (sourceCommitSha !== undefined && !/^[a-f0-9]{40}$/.test(sourceCommitSha)) fail('source commit SHA is invalid');
  if (release.steps.some(step => reviewedHandlers.has(step.handler) || step.handler === 'content-admin-permissions') && !stageSnapshotDir) fail('seminar migration steps require private stage snapshots');
  if (reviewedStep !== undefined) {
    if (!reviewedStep || !release.steps.some(step => step.id === reviewedStep.id && reviewedHandlers.has(step.handler)) || !HASH.test(reviewedStep.expectedReviewFileSha256 ?? '') || !HASH.test(reviewedStep.expectedPlanDigest ?? '')) fail('reviewedStep requires a known reviewed data step and independent SHA-256 digests');
    reviewedStep = { id: reviewedStep.id, reviewFilePath: abs(reviewedStep.reviewFilePath, 'review file'), expectedReviewFileSha256: reviewedStep.expectedReviewFileSha256, expectedPlanDigest: reviewedStep.expectedPlanDigest };
  }
  if (compositionReview !== undefined) {
    if (!compositionReview || !HASH.test(compositionReview.expectedFileSha256 ?? '') || !HASH.test(compositionReview.expectedContractDigest ?? '')) fail('composition review requires independent SHA-256 digests');
    compositionReview = { reviewFilePath: abs(compositionReview.reviewFilePath, 'composition review file'), expectedFileSha256: compositionReview.expectedFileSha256, expectedContractDigest: compositionReview.expectedContractDigest };
  }
  if (registryReview !== undefined) {
    if (!registryReview || !HASH.test(registryReview.expectedFileSha256 ?? '')) fail('registry review requires an independent SHA-256');
    registryReview = { reviewFilePath: abs(registryReview.reviewFilePath, 'registry review file'), expectedFileSha256: registryReview.expectedFileSha256 };
  }
  if (stageSnapshotDir && release.steps.some(x => x.kind === 'data' && x.id === 'schema')) fail('data step id conflicts with schema snapshot');
  if (stopAfterStage !== undefined && (!stageSnapshotDir || !['schema', ...release.steps.filter(x => x.kind === 'data').map(x => x.id)].includes(stopAfterStage))) fail('stopAfterStage requires snapshots and a known stage');
  const strapiVersion = sourceStrapiVersion ?? readSourceStrapiVersion(sourceCmsRoot, release);
  const releaseVersions = new Set(release.transition.sourceVersions);
  if (!releaseVersions.has(strapiVersion)) fail(`source Strapi version ${strapiVersion} is not supported by this migration plan`);
  // Check the source's cheap structural preconditions before hashing the full immutable
  // dependency tree, which can take a long time on the rehearsal host.
  const preflightSource = openDatabase(sourceDbPath, { readonly: true });
  try {
    preflightSource.pragma('query_only = ON');
    validateSourceSchema(sqliteSnapshot(preflightSource), release, preflightSource);
    if (release.steps.some((step) => step.id === OCCURRENCE_V2_STEP)) verifyOccurrenceV2Source(preflightSource, inheritedCohort !== undefined);
  } finally { preflightSource.close(); }
  const actualSourceVersion = readSourceStrapiVersion(sourceCmsRoot, release, sourceStrapiVersion);
  if (actualSourceVersion !== strapiVersion) fail(`source version evidence differs: ${actualSourceVersion} vs ${strapiVersion}`);
  let inherited = null;
  if (inheritedCohort !== undefined) {
    if (!HASH.test(proofArtifactSha256 ?? '')) fail('inherited cohort requires the independently admitted current proof digest');
    inherited = verifyInheritedSeminarCohort(inheritedCohort, sourceDbPath, release);
    if (reviewedStep || compositionReview || registryReview) fail('inherited cohort cannot introduce replacement migration reviews');
  }
  release = fingerprintPlanArtifact(release);
  if (!lifecycleAdapter && !release.externalDependencyRoot) fail('sealed node_modules dependency provenance is required for production migration');
  const unlock = acquireTargetLock(candidateDbPath);
  let preserveReceiptOnFailure = false;
  try {
    try {
      const candidateInfo = lstatSync(candidateDbPath);
      if (!candidateInfo.isFile() || candidateInfo.isSymbolicLink()) fail('existing candidate database must be a regular non-symlink file');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const candidateExists = (() => { try { lstatSync(candidateDbPath); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } })();
    let receipt;
    let sourceSnapshotSha256;
    let sourceSnapshot;
    let lineageId;
    if (candidateExists) {
      receipt = receiptFrom(receiptPath, operationId);
      if (JSON.stringify(receipt.inheritedCohort ?? null) !== JSON.stringify(inheritedCohort ?? null)) fail('inherited cohort differs from operation receipt');
      if ((receipt.sourceCommitSha ?? null) !== (sourceCommitSha ?? null)) fail('source commit SHA differs from the operation receipt');
      if ((receipt.stageSnapshotDir ?? null) !== stageSnapshotDir) fail('stage snapshot directory differs from the operation receipt');
      if (organizationSeed && JSON.stringify(receipt.organizationSeed?.binding ?? null) !== JSON.stringify({
        operationId, seedSha256: organizationSeed.seedSha256, evidence: organizationSeed.evidence,
        documents: organizationSeed.documentDigests, directory: organizationSeed.directory,
        privateDocumentsDirectory,
      })) fail('organization seed manifest differs from the original operation receipt');
      verifyPlanAndReceipt(release, receipt);
      if (resolve(receipt.candidateDbPath) !== candidateDbPath || resolve(receipt.sourceDbPath) !== sourceDbPath) fail('candidate or source path differs from the durable operation receipt');
      if (receipt.source.strapiVersion !== strapiVersion) fail('source Strapi version differs from the original operation receipt');
      assertNoOpenHandles([sourceDbPath, `${sourceDbPath}-wal`]);
      if (sourceFileFingerprint(sourceDbPath) !== receipt.source.sourceFileFingerprint) fail('original SQLite source changed after preparation; refusing to resume this candidate');
      const resumablePhases = new Set(['candidate-created', 'schema-ready', 'data-steps-in-progress', 'awaiting-composition-review', 'awaiting-registry-binding', 'prepared']);
      if (!resumablePhases.has(receipt.phase)) {
        preserveReceiptOnFailure = true;
        if (['activation-intent', 'activated', 'rolled-back'].includes(receipt.phase)) {
          fail(`candidate phase ${receipt.phase} is rollback-sensitive; prepare cannot resume after activation begins`);
        }
        fail(`candidate crossed an interrupted or incomplete operation (${receipt.phase}); its state is unknown, discard and reprepare from a pristine source`);
      }
      if (lstatSync(candidateDbPath).nlink !== 1) fail('existing candidate database has additional hard links; refusing ambiguous ownership');
      sourceSnapshotSha256 = receipt.source.snapshotSha256;
      sourceSnapshot = receipt.source;
      const state = readCandidateState(candidateDbPath);
      lineageId = state.lineage.lineage_id;
      const resumedDb = openDatabase(candidateDbPath);
      try { bindOperationToSource(resumedDb, { operationId, lineageId, sourceSnapshotSha256, sourceSchemaSha256: sourceSnapshot.schemaFingerprint }); }
      finally { resumedDb.close(); }
    } else {
      assertNewPath(candidateDbPath, 'candidate database');
      assertNewPath(receiptPath, 'operation receipt');
      assertNoOpenHandles([sourceDbPath, `${sourceDbPath}-wal`, `${sourceDbPath}-shm`]);
      const beforeSourceFiles = sourceFileFingerprint(sourceDbPath);
      const source = openDatabase(sourceDbPath, { readonly: true });
      try {
        source.pragma('query_only = ON');
        sourceSnapshot = sqliteSnapshot(source);
        validateSourceSchema(sourceSnapshot, release, source);
        const actualVersion = readSourceStrapiVersion(sourceCmsRoot, release, sourceStrapiVersion);
        if (actualVersion !== strapiVersion) fail(`source version evidence differs: ${actualVersion} vs ${strapiVersion}`);
        const stageDir = join(candidateParent, `.ikpk-migration-${operationId}-${randomUUID()}`);
        mkdirSync(stageDir, { mode: 0o700 });
        chmodSync(stageDir, 0o700);
        const staged = join(stageDir, 'candidate.db');
        let copied = false;
        let snapshotFailure;
        try {
          await source.backup(staged);
          const afterSourceFiles = sourceFileFingerprint(sourceDbPath);
          if (beforeSourceFiles !== afterSourceFiles) fail('SQLite source or WAL changed during snapshot; writer quiescence was not stable, discard candidate and retry after writes stop');
          const stagedDb = openDatabase(staged);
          try {
            sourceSnapshotSha256 = hash(readFileSync(staged));
            lineageId = initializeLineage(stagedDb, sourceSnapshotSha256, sourceSnapshot.schemaFingerprint);
            bindOperationToSource(stagedDb, { operationId, lineageId, sourceSnapshotSha256, sourceSchemaSha256: sourceSnapshot.schemaFingerprint });
          } finally { stagedDb.close(); }
          chmodSync(staged, 0o600);
          linkExclusive(staged, candidateDbPath);
          copied = true;
        } catch (error) {
          snapshotFailure = error;
        }
        try {
          require('node:fs').rmSync(stageDir, { recursive: true, force: true });
        } catch (cleanupFailure) {
          if (snapshotFailure) {
            throw new AggregateError([snapshotFailure, cleanupFailure], 'SQLite snapshot failed and its private staging directory could not be cleaned');
          }
          if (copied) {
            const cleanupReceipt = {
              schemaVersion: 1,
              operationId,
              phase: 'snapshot-cleanup-failed',
              createdAt: new Date().toISOString(),
              sourceDbPath,
              candidateDbPath,
              artifactDir: artifactReal,
              artifactSha256: release.artifactSha256,
              artifactIdentityKind: release.artifactIdentityKind,
              externalDependencyRoot: release.externalDependencyRoot,
              planSha256: release.planSha256,
              steps: release.steps.map(({ id, phase, kind, handler, path, sha256 }) => ({ id, phase, kind, handler, path, sha256 })),
              source: { strapiVersion, engine: sourceSnapshot.engine, sqliteVersion: sourceSnapshot.sqliteVersion, userVersion: sourceSnapshot.userVersion, schemaFingerprint: sourceSnapshot.schemaFingerprint, snapshotSha256: sourceSnapshotSha256, sourceFileFingerprint: beforeSourceFiles },
              errors: [{ phase: 'snapshot-cleanup', message: cleanupFailure.message }],
              recovery: 'private candidate exists but temporary staging cleanup failed; do not resume, discard this candidate and reprepare from a pristine source after resolving cleanup',
            };
            try { atomicJson(receiptPath, cleanupReceipt); }
            catch (receiptFailure) { throw new AggregateError([cleanupFailure, receiptFailure], 'SQLite staging cleanup failed and the failure receipt could not be recorded'); }
            fail('private SQLite staging cleanup failed; candidate is quarantined by its receipt and must be discarded before retry');
          }
          throw cleanupFailure;
        }
        if (snapshotFailure) throw snapshotFailure;
      } finally { source.close(); }
      const sourceAfterBackup = sourceFileFingerprint(sourceDbPath);
      if (sourceAfterBackup !== beforeSourceFiles) fail('SQLite source changed after snapshot publication; candidate is unsafe and must be discarded');
      receipt = {
        schemaVersion: 1,
        operationId,
        phase: 'candidate-created',
        createdAt: new Date().toISOString(),
        sourceDbPath,
        candidateDbPath,
        artifactDir: artifactReal,
        artifactSha256: release.artifactSha256,
        artifactIdentityKind: release.artifactIdentityKind,
        sourceCommitSha: sourceCommitSha ?? null,
        inheritedCohort: inheritedCohort ?? null,
        externalDependencyRoot: release.externalDependencyRoot,
        planSha256: release.planSha256,
        steps: release.steps.map(({ id, phase, kind, handler, path, sha256 }) => ({ id, phase, kind, handler, path, sha256 })),
        source: { strapiVersion, engine: sourceSnapshot.engine, sqliteVersion: sourceSnapshot.sqliteVersion, userVersion: sourceSnapshot.userVersion, schemaFingerprint: sourceSnapshot.schemaFingerprint, snapshotSha256: sourceSnapshotSha256, sourceFileFingerprint: beforeSourceFiles },
        lifecycle: [],
        ...(organizationSeed ? { organizationSeed: { binding: {
          operationId, seedSha256: organizationSeed.seedSha256, evidence: organizationSeed.evidence,
          documents: organizationSeed.documentDigests, directory: organizationSeed.directory,
          privateDocumentsDirectory,
        } } } : {}),
        stageSnapshotDir,
        stageSnapshots: {},
        pendingSnapshotStep: null,
        reviewedSteps: {},
        recovery: 'candidate may be resumed only when this receipt, source lineage, and Strapi native history all agree; otherwise discard and reprepare from a pristine source',
      };
      atomicJson(receiptPath, receipt);
    }

    const adapter = lifecycleAdapter ?? productionLifecycle(artifactReal, closedLoadSecrets);
    if (typeof adapter.loadClosed !== 'function' || typeof adapter.destroy !== 'function') fail('lifecycleAdapter must implement loadClosed and destroy');
    if (receipt.phase === 'strapi-load-in-progress') {
      const db = openDatabase(candidateDbPath);
      try { validateNativeHistory(db, release); } finally { db.close(); }
    }
    if (receipt.phase === 'candidate-created') {
      receipt.phase = 'strapi-load-in-progress';
      receipt.lifecycle.push({ event: 'closed-load-started', at: new Date().toISOString() });
      atomicJson(receiptPath, receipt);
      let instance;
      try {
        instance = await adapter.loadClosed({ candidateDbPath, onCheckpoint: async (name) => {
          receipt.lifecycle.push({ event: name, at: new Date().toISOString() });
          atomicJson(receiptPath, receipt);
        } });
      } finally {
        if (instance !== undefined) await adapter.destroy(instance);
      }
      const db = openDatabase(candidateDbPath);
      try { validateNativeHistory(db, release); } finally { db.close(); }
      receipt.phase = 'schema-ready';
      receipt.lifecycle.push({ event: 'closed-load-destroyed', at: new Date().toISOString() });
      atomicJson(receiptPath, receipt);
      await onCheckpoint?.('closed-load-destroyed');
    }

    const snapshotStage = async (stageId, { allowCapture }) => {
      if (!stageSnapshotDir) return;
      const expectedPath = join(stageSnapshotDir, `${operationId}.${stageId}.db`);
      const saved = receipt.stageSnapshots?.[stageId];
      if (saved) {
        verifyStageSnapshot(receipt, stageId);
        return;
      }
      if (!allowCapture) fail(`stage snapshot missing after later data steps: ${stageId}`);
      assertNoOpenHandles([candidateDbPath, `${candidateDbPath}-wal`, `${candidateDbPath}-shm`]);
      const captured = await captureSeminarStageSnapshot(candidateDbPath, expectedPath);
      receipt.stageSnapshots ??= {};
      receipt.stageSnapshots[stageId] = captured;
      atomicJson(receiptPath, receipt);
      await onCheckpoint?.('stage-snapshot-captured', { stageId, snapshot: captured });
    };
    await snapshotStage('schema', { allowCapture: receipt.phase === 'schema-ready' });
    if (stopAfterStage === 'schema') return { ...publicStatus(receipt, readCandidateState(candidateDbPath, receipt)), pausedAfterStage: 'schema' };

    const dataSteps = release.steps.filter(({ kind }) => kind === 'data');
    if (reviewedStep && !dataSteps.some(step => step.id === reviewedStep.id && reviewedHandlers.has(step.handler))) {
      fail(`review step was not found: ${reviewedStep.id}`);
    }
    let reviewedStepConsumed = false;
    for (const step of dataSteps) {
      const candidate = openDatabase(candidateDbPath);
      let existing;
      try {
        ensureLedger(candidate);
        existing = completedStep(candidate, lineageId, step, operationId);
      } finally { candidate.close(); }
      const stepCheckpoint = async (name) => {
        receipt.lifecycle.push({ event: name, stepId: step.id, at: new Date().toISOString() });
        atomicJson(receiptPath, receipt);
      };
      if (!inherited && existing && existing.operation_id !== operationId && SEMINAR_HANDLERS.has(step.handler)) fail('existing seminar steps require a sealed inherited cohort; refusing replay');
      if (inherited && SEMINAR_HANDLERS.has(step.handler) && (!existing || existing.payload_sha256 !== step.sha256)) fail('inherited seminar step is missing; refusing replay');
      let binding;
      if (reviewedHandlers.has(step.handler) && !inherited) {
        binding = receipt.reviewedSteps?.[step.id];
        if (reviewedStep?.id === step.id) {
          const supplied = { ...reviewedStep }; delete supplied.id;
          if (binding && JSON.stringify(binding) !== JSON.stringify(supplied)) fail(`review binding differs from the operation receipt: ${step.id}`);
          if (!binding) {
            assertDistinctPaths([...databasePathSet('source database', sourceDbPath), ...databasePathSet('candidate database', candidateDbPath), ['operation receipt', receiptPath], [`review file ${step.id}`, supplied.reviewFilePath]]);
            verifyReviewedStepBinding(step, supplied);
            receipt.reviewedSteps ??= {}; receipt.reviewedSteps[step.id] = supplied; binding = supplied; atomicJson(receiptPath, receipt);
          }
        }
        if (!binding) {
          if (reviewedStep && !reviewedStepConsumed) fail(`review is required for earlier step: ${step.id}`);
          return { ...publicStatus(receipt, readCandidateState(candidateDbPath, receipt)), waitingForReview: step.id };
        }
        assertDistinctPaths([...databasePathSet('source database', sourceDbPath), ...databasePathSet('candidate database', candidateDbPath), ['operation receipt', receiptPath], [`review file ${step.id}`, binding.reviewFilePath]]);
        verifyReviewedStepBinding(step, binding);
        if (reviewedStep?.id === step.id) reviewedStepConsumed = true;
      }
      if (stageSnapshotDir && !receipt.stageSnapshots?.[step.id]) {
        if (receipt.pendingSnapshotStep && receipt.pendingSnapshotStep !== step.id) fail(`stage snapshot is pending for another step: ${receipt.pendingSnapshotStep}`);
        if (existing?.operation_id === operationId && !receipt.pendingSnapshotStep) fail(`cannot reconstruct missing stage snapshot: ${step.id}`);
        receipt.pendingSnapshotStep = step.id;
        atomicJson(receiptPath, receipt);
      }
      if (existing) {
        if (step.handler === 'organization-content-seed') {
          if (!organizationSeed || existing.operation_id !== operationId) fail('organization seed ledger row is not bound to this admitted operation');
          const reservation = receipt.organizationSeed?.tokenReservation;
          const effects = organizationSeedEffectsFromLedger(existing, { operationId, step, organizationSeed, reservation });
          if (receipt.organizationSeed.effects) {
            if (JSON.stringify(receipt.organizationSeed.effects) !== JSON.stringify(effects)) {
              fail('organization seed receipt effects differ from the committed ledger result');
            }
          } else {
            await cleanupOrganizationSeedToken(adapter, candidateDbPath, reservation, stepCheckpoint);
            receipt.organizationSeed.effects = effects;
            atomicJson(receiptPath, receipt);
          }
        }
        await snapshotStage(step.id, { allowCapture: receipt.pendingSnapshotStep === step.id });
        if (receipt.pendingSnapshotStep === step.id) { receipt.pendingSnapshotStep = null; atomicJson(receiptPath, receipt); }
        if (stopAfterStage === step.id) return { ...publicStatus(receipt, readCandidateState(candidateDbPath, receipt)), pausedAfterStage: step.id };
        continue;
      }
      if (step.handler === 'content-admin-permissions') {
        receipt.phase = 'permission-load-in-progress';atomicJson(receiptPath, receipt);
        let instance;
        try {
          instance = await adapter.loadClosed({ candidateDbPath, onCheckpoint: async name => { receipt.lifecycle.push({ event: name, stepId: step.id, at: new Date().toISOString() }); atomicJson(receiptPath, receipt); } });
          const module = await import(pathToFileURL(step.absolutePath).href);
          if (typeof module.apply !== 'function' || !instance?.strapi) fail('content-admin step requires a closed Strapi instance and apply export');
          await module.apply(instance.strapi, { onApplied: (trx, result) => recordStepInKnex(trx, { operationId, lineageId, step, result }) });
        } finally { if (instance !== undefined) await adapter.destroy(instance); }
        receipt.phase = 'data-steps-in-progress';atomicJson(receiptPath, receipt);
      } else {
        const beforeAttempt = binding && step.handler !== 'organization-content-seed'
          ? logicalDatabaseFingerprint(candidateDbPath) : null;
        try {
          if (step.handler === 'organization-content-seed') {
            if (!organizationSeed || typeof adapter.runOrganizationSeed !== 'function') fail('organization seed requires its trusted closed Strapi lifecycle adapter');
            const seedSha256 = organizationContentSeedFingerprint(organizationSeed.seed);
            const priorReservation = receipt.organizationSeed?.tokenReservation;
            if (priorReservation) {
              organizationSeedTokenReservation(receipt, receiptPath, organizationSeed, operationId);
              await cleanupOrganizationSeedToken(adapter, candidateDbPath, priorReservation, stepCheckpoint);
              if (priorReservation.tokenId != null) {
                priorReservation.tokenId = null;
                atomicJson(receiptPath, receipt);
              }
            }
            let committed;
            await adapter.runOrganizationSeed({
              candidateDbPath, operationId, seed: organizationSeed.seed, privateDirectory: privateDocumentsDirectory,
              manifestSha256: organizationSeed.seedSha256, seedSha256,
              onTokenIntent: async (identity) => {
                const reservation = organizationSeedTokenReservation(receipt, receiptPath, organizationSeed, operationId);
                if (Object.entries(identity).some(([key, value]) => reservation[key] !== value)) {
                  fail('temporary token identity differs from the admitted organization seed');
                }
              },
              onTokenCreated: async (identity) => {
                const reservation = organizationSeedTokenReservation(receipt, receiptPath, organizationSeed, operationId, identity.tokenId);
                if (Object.entries(identity).some(([key, value]) => reservation[key] !== value)) {
                  fail('created temporary token differs from its durable operation reservation');
                }
              },
              onCheckpoint: stepCheckpoint,
              recordCompletion: async (trx, applied) => {
                const reservation = receipt.organizationSeed?.tokenReservation;
                const expectedDigests = organizationSeed.seed.documents.map(({ key, sha256 }) => ({ key, sha256 }));
                if (!['applied', 'already-applied'].includes(applied?.status)
                    || applied.seedSha256 !== seedSha256
                    || applied.temporaryTokenId !== reservation?.tokenId
                    || applied.documentCount !== expectedDigests.length
                    || JSON.stringify(applied.documentDigests) !== JSON.stringify(expectedDigests)) {
                  fail('organization seed completion differs from its admitted fingerprint, token and documents');
                }
                const nullTeacherRows = await trx('teachers').whereNull('hidden_from_listings').count({ count: '*' });
                const initializedTeachers = Number(nullTeacherRows[0]?.count ?? 0);
                await trx('teachers').whereNull('hidden_from_listings').update({ hidden_from_listings: false });
                committed = await recordStepInKnex(trx, { operationId, lineageId, step, result: {
                  ...applied, initializedTeachers, operationId,
                  seedManifestSha256: organizationSeed.seedSha256,
                  evidence: organizationSeed.evidence,
                  documents: organizationSeed.documentDigests,
                } });
              },
            });
            receipt.organizationSeed.effects = organizationSeedEffectsFromLedger(committed, {
              operationId, step, organizationSeed, reservation: receipt.organizationSeed.tokenReservation,
            });
            atomicJson(receiptPath, receipt);
          } else {
            const runDataStep = adapter.runDataStep ?? defaultRunDataStep;
            let admittedOrganizationSeed;
            if (step.handler === 'book-seller-normalize') {
              const seedBinding = receipt.organizationSeed?.binding;
              const effects = receipt.organizationSeed?.effects;
              if (!seedBinding || seedBinding.operationId !== operationId || !effects
                  || !['applied', 'already-applied'].includes(effects.status) || !HASH.test(effects.seedSha256 ?? '')) {
                fail('book seller normalization requires a completed organization seed for this operation');
              }
              admittedOrganizationSeed = { operationId, manifestSha256: seedBinding.seedSha256, seedSha256: effects.seedSha256 };
            }
            await runDataStep({
              step, candidateDbPath, operationId, reviewedStepBinding: binding,
              admittedOrganizationSeed,
              ...(admittedOrganizationSeed ? { sellerTuple: organizationSeed?.seed?.sellerTuple ?? null } : {}),
              onCheckpoint: stepCheckpoint,
              recordCompletion: (dbForTransaction, result) => recordStep(dbForTransaction, { operationId, lineageId, step, result }),
            });
          }
        } catch (error) {
          if (binding) {
            const afterAttempt = readCandidateState(candidateDbPath);
            if (!afterAttempt.history.some(row => row.step_id === step.id)
                && beforeAttempt !== null && logicalDatabaseFingerprint(candidateDbPath) === beforeAttempt) {
              delete receipt.reviewedSteps[step.id];
              atomicJson(receiptPath, receipt);
            }
          }
          throw error;
        }
      }
      await onCheckpoint?.('data-step-transaction-committed', { stepId: step.id });
      const after = openDatabase(candidateDbPath);
      try {
        const row = completedStep(after, lineageId, step, operationId);
        if (!row) fail(`data step ${step.id} returned without committing its durable ID and SHA record`);
      } finally { after.close(); }
      await snapshotStage(step.id, { allowCapture: receipt.pendingSnapshotStep === step.id });
      receipt.pendingSnapshotStep = null;
      receipt.lifecycle.push({ event: 'data-step-committed', stepId: step.id, at: new Date().toISOString() });
      receipt.phase = 'data-steps-in-progress';
      atomicJson(receiptPath, receipt);
      if (stopAfterStage === step.id) return { ...publicStatus(receipt, readCandidateState(candidateDbPath, receipt)), pausedAfterStage: step.id };
    }
    if (reviewedStep && !reviewedStepConsumed) fail(`review step was not found: ${reviewedStep.id}`);
    if (stageSnapshotDir && receipt.pendingSnapshotStep) fail(`stage snapshot remains pending: ${receipt.pendingSnapshotStep}`);
    verifyCompletedStageSnapshots(receipt, release);
    const finalState = readCandidateState(candidateDbPath, receipt);
    const status = publicStatus(receipt, finalState);
    if (status.steps.some((step) => step.phase === 'after-sync' && step.status !== 'completed')) fail('not all planned data steps are recorded complete');
    if (inherited) {
      const ids = new Set(seminarSteps(release).map(step => step.id));
      if (finalState.lineage.lineage_id !== inherited.lineageId
          || JSON.stringify(finalState.history.filter(row => ids.has(row.step_id))) !== JSON.stringify(inherited.history)) fail('inherited seminar ledger changed in the candidate');
      receipt.registryBinding = { version: 1, operationId, sourceCommit: sourceCommitSha,
        migrationPlanDigest: receipt.planSha256, sourceDatabaseSha256: receipt.source.snapshotSha256,
        cmsArtifactSha256: receipt.artifactSha256, proofArtifactSha256,
        candidateDatabaseSha256: hash(readFileSync(candidateDbPath)), registrySha256: inherited.manifest.registrySha256,
        registryPath: inheritedCohort.registryPath };
      verifyRegistryBinding({ binding: receipt.registryBinding, receipt, candidateDbPath, contract: { proofArtifact: { sha256: proofArtifactSha256 } } });
      receipt.compositionAudit = { passed: true, partial: false, mode: 'inherited-cohort', priorReceiptSha256: inheritedCohort.expectedReceiptSha256 };
    } else if (release.steps.some(step => reviewedHandlers.has(step.handler))) {
      const permission = release.steps.find(step => step.handler === 'content-admin-permissions'), schedule = release.steps.find(step => step.handler === 'reviewed-schedule'), documents = release.steps.find(step => step.handler === 'reviewed-documents'), content = release.steps.find(step => step.handler === 'reviewed-content');
      if (!permission || !schedule || !documents || !content) fail('composition requires content-admin, reviewed schedule, reviewed documents and reviewed content steps');
      const bound = receipt.compositionReview;
      if (bound && compositionReview && JSON.stringify(bound) !== JSON.stringify(compositionReview)) fail('composition review binding differs from the operation receipt');
      const approval = bound ?? compositionReview;
      if (!approval) { receipt.phase = 'awaiting-composition-review'; atomicJson(receiptPath, receipt); return { ...publicStatus(receipt, finalState), waitingForCompositionReview: true }; }
      assertDistinctPaths([...databasePathSet('source database', sourceDbPath), ...databasePathSet('candidate database', candidateDbPath), ['operation receipt', receiptPath], ['composition review file', approval.reviewFilePath]]);
      const contract = readPrivateReview(approval.reviewFilePath, approval.expectedFileSha256, 'composition');
      if (jsonHash(contract) !== approval.expectedContractDigest) fail('composition contract digest mismatch');
      const ids = { permissions: permission, schedule, documents, content };
      for (const [name, step] of Object.entries(ids)) if (contract.steps?.[name]?.id !== step.id || contract.steps[name].sha256 !== step.sha256) fail(`composition step identity mismatch: ${name}`);
      if (contract.ledger?.operationId !== operationId || contract.ledger?.lineageId !== finalState.lineage.lineage_id || contract.ledger?.sourceSnapshotSha256 !== receipt.source.snapshotSha256 || contract.ledger?.sourceSchemaSha256 !== receipt.source.schemaFingerprint) fail('composition source binding differs from operation receipt');
      if (contract.sourceCommitSha !== receipt.sourceCommitSha || contract.cmsArtifactSha256 !== receipt.artifactSha256) fail('composition source commit or CMS artifact differs from operation receipt');
      if (contract.schedule?.expectedPlanDigest !== receipt.reviewedSteps?.[schedule.id]?.expectedPlanDigest || contract.documents?.expectedPlanDigest !== receipt.reviewedSteps?.[documents.id]?.expectedPlanDigest || contract.content?.expectedPlanDigest !== receipt.reviewedSteps?.[content.id]?.expectedPlanDigest) fail('composition reviewed plan binding differs from receipt');
      if (snapshotFingerprint(candidateDbPath) !== receipt.stageSnapshots[content.id].candidateFingerprint) fail('candidate changed after final reviewed snapshot');
      const paths = { source: sourceDbPath, schema: receipt.stageSnapshots[permission.id].path, schedule: receipt.stageSnapshots[schedule.id].path, documents: receipt.stageSnapshots[documents.id].path, content: receipt.stageSnapshots[content.id].path };
      const result = auditSeminarMigrationComposition({ paths, contract, expectedContractDigest: approval.expectedContractDigest });
      if (!result.partial || result.passed !== false || result.blockedOn !== 'registry-cohort-binding') fail('unexpected composition audit result');
      receipt.compositionReview = approval;
      receipt.compositionAudit = { partial: true, passed: false, blockedOn: result.blockedOn, auditedAt: new Date().toISOString() };
      const registryApproval = registryReview ?? receipt.registryReview;
      if (!registryApproval) {
        receipt.phase = 'awaiting-registry-binding'; atomicJson(receiptPath, receipt);
        return { ...publicStatus(receipt, finalState), waitingForRegistryBinding: true };
      }
      if (receipt.registryReview && JSON.stringify(receipt.registryReview) !== JSON.stringify(registryApproval)) fail('registry review binding differs from the operation receipt');
      assertDistinctPaths([...databasePathSet('source database', sourceDbPath), ...databasePathSet('candidate database', candidateDbPath), ['operation receipt', receiptPath], ['registry review file', registryApproval.reviewFilePath]]);
      const binding = readPrivateReview(registryApproval.reviewFilePath, registryApproval.expectedFileSha256, 'registry');
      verifyRegistryBinding({ binding, receipt, candidateDbPath, contract });
      if (receipt.registryBinding && JSON.stringify(receipt.registryBinding) !== JSON.stringify(binding)) fail('registry cohort binding differs from the operation receipt');
      receipt.registryReview = registryApproval;
      receipt.registryBinding = binding;
      receipt.compositionAudit = { ...receipt.compositionAudit, partial: false, passed: true, blockedOn: null, registrySha256: binding.registrySha256 };
    }
    if (seminarSteps(release).length === 4) {
      const ids = new Set(seminarSteps(release).map(step => step.id));
      receipt.seminarLineageId = finalState.lineage.lineage_id;
      receipt.seminarLineage = finalState.lineage;
      receipt.seminarStepHistory = finalState.history.filter(row => ids.has(row.step_id));
    }
    receipt.phase = 'prepared';
    receipt.preparedAt = new Date().toISOString();
    let preservationResult;
    if (!inherited && receipt.compositionAudit?.passed === true) {
      const original = readCandidateState(sourceDbPath);
      for (const step of release.steps.filter(step => step.kind === 'data' && !SEMINAR_HANDLERS.has(step.handler))) {
        if (!original.history.some(row => row.step_id === step.id && row.payload_sha256 === step.sha256)) fail('legacy steps require a separate audited migration before seminar composition');
      }
      // The independently reviewed composition checks schema, all four data
      // stages and every inherited ledger row. The legacy end-to-end auditor
      // cannot model these newly reviewed transforms.
      receipt.candidatePostMigrationSha256 = hash(readFileSync(candidateDbPath));
      receipt.candidatePostMigrationFileFingerprint = sourceFileFingerprint(candidateDbPath);
      receipt.preservation = { private: true, passed: true, mode: 'reviewed-composition', auditedAt: new Date().toISOString() };
    } else preservationResult = preservationAudit(receipt, release);
    atomicJson(receiptPath, receipt);
    return { ...publicStatus(receipt, finalState),
      ...(preservationResult?.transformations?.programSchemaNormalized ? { programSchemaAuditBindings: preservationResult.bindings } : {}),
      ...(inherited ? { inheritedCohortResult: {
      binding: receipt.registryBinding, receiptSha256: hash(readFileSync(receiptPath)),
    } } : {}) };
  } catch (error) {
    try {
      const current = readJson(receiptPath, 'operation receipt');
      if (!preserveReceiptOnFailure && current.operationId === operationId) {
        if (error.code === 'IKPK_ORGANIZATION_SEED_TOKEN_CLEANUP_FAILED') {
          current.phase = 'organization-seed-cleanup-failed';
          current.recovery = 'candidate-only token cleanup could not be verified; do not resume or activate this candidate, discard it and prepare from a pristine source';
          preserveReceiptOnFailure = true;
        }
        current.lastError = { message: error.message, at: new Date().toISOString() };
        atomicJson(receiptPath, current);
      }
    } catch { /* do not mask the migration error */ }
    throw error;
  } finally { unlock(); }
}

function linkExclusive(source, destination) {
  require('node:fs').linkSync(source, destination);
}
function jsonSafeMigrationResult(value) {
  return JSON.parse(JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item));
}
async function defaultRunDataStep({ step, candidateDbPath, recordCompletion, reviewedStepBinding, admittedOrganizationSeed, sellerTuple }) {
  if (step.handler === 'organization-content-seed') fail('organization seed is data-only and must use the trusted closed Strapi lifecycle adapter');
  const helperPath = step.absolutePath ?? resolve(CMS_ROOT, 'database/migrations', step.path);
  const module = await import(pathToFileURL(helperPath).href);
  if (typeof module.apply !== 'function') fail(`data helper ${step.path} does not export apply(db,{onApplied})`);
  const db = openDatabase(candidateDbPath);
  try {
    module.apply(db, { ...reviewedStepBinding, ...(admittedOrganizationSeed ? { admittedOrganizationSeed, sellerTuple } : {}), onApplied: (sameDb, result) => recordCompletion(sameDb, jsonSafeMigrationResult(result)) });
  } finally { db.close(); }
}

/** Return the durable operation and DB-ledger state without changing either. */
export function getMigrationStatus({ candidateDbPath: rawCandidateDbPath, operationId, receiptPath: rawReceiptPath }) {
  const candidateDbPath = abs(rawCandidateDbPath, 'candidateDbPath');
  const receiptPath = abs(rawReceiptPath, 'receiptPath');
  const receipt = receiptFrom(receiptPath, operationId);
  if (resolve(receipt.candidateDbPath) !== candidateDbPath) fail('candidate path differs from the operation receipt');
  const state = readCandidateState(candidateDbPath, receipt);
  return publicStatus(receipt, state);
}

/** Reprove a prepared organization seed candidate without changing the receipt or database. */
export function verifyPreparedOrganizationSeed({ candidateDbPath: rawCandidateDbPath, artifactDir: rawArtifactDir, receiptPath: rawReceiptPath, operationId }) {
  const candidateDbPath = abs(rawCandidateDbPath, 'candidateDbPath');
  const artifactDir = abs(rawArtifactDir, 'artifactDir');
  const receiptPath = abs(rawReceiptPath, 'receiptPath');
  const receipt = receiptFrom(receiptPath, operationId);
  if (receipt.phase !== 'prepared') fail(`organization seed verification requires a prepared operation (phase ${receipt.phase})`);
  if (resolve(receipt.candidateDbPath) !== candidateDbPath) fail('candidate path differs from the operation receipt');
  if (!receipt.organizationSeed?.binding || receipt.organizationSeed.binding.operationId !== operationId) fail('operation has no matching organization seed binding');
  const info = lstatSync(candidateDbPath);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || realpathSync(candidateDbPath) !== candidateDbPath
      || existsSync(`${candidateDbPath}-wal`) || existsSync(`${candidateDbPath}-shm`)) {
    fail('candidate SQLite database must be a regular single-link closed file without WAL or SHM sidecars');
  }
  const plan = selectOccurrenceStepFromReceipt(resolvePlan(artifactDir), receipt);
  const release = receipt.organizationSeed.binding ? plan : { ...plan, steps: plan.steps.filter(step => step.handler !== 'organization-content-seed') };
  verifyPlanAndReceipt(release, receipt);
  const privateRoot = privateDirectory(abs(process.env.IKPK_PRIVATE_DOCUMENTS_ROOT, 'IKPK_PRIVATE_DOCUMENTS_ROOT'), 'private documents directory');
  if (privateRoot !== receipt.organizationSeed.binding.privateDocumentsDirectory) fail('private documents mount differs from the operation-bound directory');
  const audit = preservationAudit(receipt, release);
  if (existsSync(`${candidateDbPath}-wal`) || existsSync(`${candidateDbPath}-shm`)) fail('candidate SQLite database acquired WAL or SHM sidecars during read-only verification');
  const candidateDatabaseSha256 = hash(readFileSync(candidateDbPath));
  return {
    passed: true,
    operationId,
    seedSha256: receipt.organizationSeed.binding.seedSha256,
    candidateDatabaseSha256,
    audit: { sourceSchemaFingerprint: audit.source?.schemaFingerprint, candidateSchemaFingerprint: audit.candidate?.schemaFingerprint,
      transformationCounts: audit.transformations, differenceCount: audit.differences.length },
  };
}

function verifySandbox(sandboxRoot, paths) {
  const root = privateDirectory(abs(sandboxRoot, 'sandboxRoot'), 'sandboxRoot');
  for (const [name, raw] of Object.entries(paths)) {
    const path = abs(raw, name);
    if (!isWithin(root, path)) fail(`${name} must stay inside sandboxRoot`);
    const parent = realpathSync(dirname(path));
    if (!isWithin(root, parent)) fail(`${name} parent directory escapes sandboxRoot through a symlink`);
  }
  if (!existsSync(join(root, '.ikpk-rehearsal-target'))) fail('sandboxRoot is not marked as an explicit rehearsal target');
  return root;
}
function readCohort(path, sandboxRoot) {
  const real = realpathSync(path);
  if (!isWithin(sandboxRoot, real)) fail('active pair target escapes sandboxRoot');
  const metadata = readJson(join(real, 'cohort.json'), 'cohort metadata');
  if (metadata.schemaVersion !== 1 || typeof metadata.planSha256 !== 'string' || !HASH.test(metadata.planSha256)) fail('active pair is not a verifiable migration cohort');
  const code = realpathSync(join(real, 'code'));
  const database = realpathSync(join(real, 'data.db'));
  if (!isWithin(sandboxRoot, code) || !isWithin(sandboxRoot, database)) fail('active pair code or database escapes sandboxRoot');
  if (resolve(metadata.codeRelease ?? '') !== code || resolve(metadata.databasePath ?? '') !== database) fail('cohort metadata does not identify its actual code and database targets');
  const codePlan = resolvePlan(code);
  if (codePlan.planSha256 !== metadata.planSha256) fail('cohort code plan does not match its recorded compatibility identity');
  if (metadata.artifactSha256 !== codePlan.artifactSha256) fail('cohort code artifact identity differs from its recorded identity');
  if (metadata.artifactIdentityKind !== codePlan.artifactIdentityKind) fail('cohort artifact identity method differs from its current code');
  if (metadata.databaseSha256 !== sourceFileFingerprint(database)) fail('cohort database bytes differ from its recorded identity');
  return { path: real, metadata, code, database };
}
function atomicSymlink(target, linkPath) {
  const temp = `${linkPath}.${process.pid}.${randomUUID()}.new`;
  symlinkSync(target, temp);
  try { renameSync(temp, linkPath); }
  catch (renameFailure) {
    try { unlinkSync(temp); }
    catch (cleanupFailure) {
      if (cleanupFailure.code !== 'ENOENT') {
        throw new AggregateError([renameFailure, cleanupFailure], 'atomic pair-link replacement failed and its temporary symlink could not be removed');
      }
    }
    throw renameFailure;
  }
}
function verifyCandidatePlan(receipt, codeRelease) {
  let release = selectOccurrenceStepFromReceipt(resolvePlan(codeRelease), receipt);
  if (!receipt.organizationSeed?.binding) {
    release = { ...release, steps: release.steps.filter(step => !['organization-content-seed', 'book-seller-normalize'].includes(step.handler)) };
  }
  verifyPlanAndReceipt(release, receipt);
  return release;
}

/** Atomically select a compatible code+database cohort under a marked sandbox root. */
export async function activateMigration({ candidateDbPath: rawCandidateDbPath, codeRelease: rawCodeRelease, activePairPath: rawActivePairPath, sandboxRoot: rawSandboxRoot, receiptPath: rawReceiptPath, operationId, lifecycleAdapter }) {
  const candidateDbPath = abs(rawCandidateDbPath, 'candidateDbPath');
  const codeRelease = realpathSync(abs(rawCodeRelease, 'codeRelease'));
  const activePairPath = abs(rawActivePairPath, 'activePairPath');
  const receiptPath = abs(rawReceiptPath, 'receiptPath');
  const sandboxRoot = verifySandbox(rawSandboxRoot, { candidateDbPath, codeRelease, activePairPath, receiptPath });
  assertDistinctPaths([...databasePathSet('candidate database', candidateDbPath), ['operation receipt', receiptPath], ['active pair pointer', activePairPath]]);
  const unlock = acquireTargetLocks([candidateDbPath, activePairPath]);
  try {
    const receipt = receiptFrom(receiptPath, operationId);
    if (receipt.phase !== 'prepared') fail(`operation is not ready for activation (phase ${receipt.phase})`);
    if (receipt.registryBinding) fail('registry cohort activation requires the root host capture gate');
    if (resolve(receipt.candidateDbPath) !== candidateDbPath) fail('candidate path differs from receipt');
    const release = verifyCandidatePlan(receipt, codeRelease);
    if (!lifecycleAdapter && !release.externalDependencyRoot) fail('sealed node_modules dependency provenance is required for production activation');
    if (seminarSteps(release).length) fail('seminar cohort activation requires the root host capture gate');
    verifyCompletedStageSnapshots(receipt, release);
    const status = getMigrationStatus({ candidateDbPath, operationId, receiptPath });
    if (status.steps.some((step) => step.phase === 'after-sync' && step.status !== 'completed')) fail('activation refused: data steps are incomplete');
    preservationAudit(receipt, release);
    assertNoOpenHandles([candidateDbPath, `${candidateDbPath}-wal`, `${candidateDbPath}-shm`]);
    const existingPath = (() => { try { return realpathSync(activePairPath); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } })();
    if (!existingPath) fail('activation requires an existing verified prior code+database cohort for safe rollback');
    const prior = readCohort(activePairPath, sandboxRoot);
    const adapter = lifecycleAdapter ?? productionLifecycle(codeRelease);
    let instance;
    try {
      receipt.phase = 'activation-load-in-progress';
      receipt.lifecycle.push({ event: 'activation-closed-load-started', at: new Date().toISOString() });
      atomicJson(receiptPath, receipt);
      instance = await adapter.loadClosed({ candidateDbPath, onCheckpoint: async (name) => {
        receipt.lifecycle.push({ event: name, at: new Date().toISOString() });
        atomicJson(receiptPath, receipt);
      } });
    } finally { if (instance !== undefined) await adapter.destroy(instance); }
    const afterClosedLoad = sourceFileFingerprint(candidateDbPath);
    preservationAudit(receipt, release);
    receipt.phase = 'prepared';
    const cohortRoot = join(sandboxRoot, 'cohorts');
    try { mkdirSync(cohortRoot, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    privateDirectory(cohortRoot, 'cohort directory');
    const operationCohort = join(cohortRoot, operationId);
    assertNewPath(operationCohort, 'operation cohort directory');
    mkdirSync(operationCohort, { mode: 0o700 });
    chmodSync(operationCohort, 0o700);
    symlinkSync(codeRelease, join(operationCohort, 'code'));
    symlinkSync(candidateDbPath, join(operationCohort, 'data.db'));
    receipt.activation = {
      activePairPath,
      cohortPath: operationCohort,
      codeRelease,
      databasePath: candidateDbPath,
      candidateDbPath,
      priorCohortPath: prior.path,
      priorCodeRelease: prior.code,
      priorDatabasePath: prior.database,
      priorPlanSha256: prior.metadata.planSha256,
      priorCohortMetadata: prior.metadata,
      planSha256: release.planSha256,
      lineageId: status.lineageId,
      candidatePostClosedLoadSha256: afterClosedLoad,
      activatedAt: new Date().toISOString(),
      editorWritesObserved: false,
      phase: 'pair-selected-editors-closed',
    };
    writeFileSync(join(operationCohort, 'cohort.json'), `${JSON.stringify({
      schemaVersion: 1, operationId, planSha256: release.planSha256, lineageId: status.lineageId,
      codeRelease, artifactSha256: release.artifactSha256, artifactIdentityKind: release.artifactIdentityKind, databasePath: candidateDbPath, databaseSha256: afterClosedLoad,
      previousCohortPath: prior.path, selectedAt: receipt.activation.activatedAt,
    }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    receipt.phase = 'activation-intent';
    receipt.activation.phase = 'activation-intent';
    atomicJson(receiptPath, receipt);
    atomicSymlink(operationCohort, activePairPath);
    receipt.phase = 'activated';
    receipt.activation.phase = 'pair-selected-editors-closed';
    atomicJson(receiptPath, receipt);
    return publicStatus(receipt, readCandidateState(candidateDbPath, receipt));
  } finally { unlock(); }
}

/** Restore the previously verified code+database cohort, while the new copy is untouched. */
export function rollbackMigration({ operationId, receiptPath: rawReceiptPath, activePairPath: rawActivePairPath, sandboxRoot: rawSandboxRoot }) {
  const receiptPath = abs(rawReceiptPath, 'receiptPath');
  const activePairPath = abs(rawActivePairPath, 'activePairPath');
  const receipt = receiptFrom(receiptPath, operationId);
  const unlock = acquireTargetLocks([receipt.candidateDbPath, activePairPath]);
  try {
  const currentReceipt = receiptFrom(receiptPath, operationId);
  if (currentReceipt.candidateDbPath !== receipt.candidateDbPath) fail('candidate path changed while waiting for the rollback lock');
  const sandboxRoot = verifySandbox(rawSandboxRoot, { activePairPath, candidateDbPath: receipt.candidateDbPath, receiptPath });
  assertDistinctPaths([...databasePathSet('candidate database', receipt.candidateDbPath), ['operation receipt', receiptPath], ['active pair pointer', activePairPath]]);
  if (!['activated', 'activation-intent'].includes(receipt.phase) || !receipt.activation) fail(`operation is not rollback-ready (phase ${receipt.phase})`);
  const activation = receipt.activation;
  const current = readCohort(activePairPath, sandboxRoot);
  const pairAlreadyPrior = current.path === resolve(activation.priorCohortPath);
  if (!pairAlreadyPrior && (current.metadata.operationId !== operationId || current.path !== resolve(activation.cohortPath))) fail('active pair is not this operation’s verified cohort; refusing to change it');
  assertNoOpenHandles([receipt.candidateDbPath, `${receipt.candidateDbPath}-wal`, `${receipt.candidateDbPath}-shm`]);
  const candidateHash = sourceFileFingerprint(receipt.candidateDbPath);
  if (candidateHash !== activation.candidatePostClosedLoadSha256) fail('candidate database changed after activation; old backup rollback would lose later writes and is refused');
  if (sourceFileFingerprint(receipt.sourceDbPath) !== receipt.source.sourceFileFingerprint) fail('original source database or WAL changed after preparation; prior pair cannot be proven lossless');
  const prior = readCohort(activation.priorCohortPath, sandboxRoot);
  if (prior.code !== activation.priorCodeRelease || prior.database !== activation.priorDatabasePath || prior.metadata.planSha256 !== activation.priorPlanSha256) {
    fail('prior code+database cohort metadata changed; refusing unverified rollback');
  }
  if (!pairAlreadyPrior) atomicSymlink(prior.path, activePairPath);
  receipt.phase = 'rolled-back';
  receipt.activation.phase = pairAlreadyPrior ? 'activation-intent-reconciled-before-switch' : 'rolled-back-before-reopen';
  receipt.rollback = { restoredCohortPath: prior.path, restoredCodeRelease: prior.code, restoredDatabasePath: prior.database, at: new Date().toISOString() };
  atomicJson(receiptPath, receipt);
  return receipt.rollback;
  } finally { unlock(); }
}

function parseArgs(argv) {
  if (argv.includes('--help') || argv.length === 0) return { command: 'help' };
  const [command, ...tokens] = argv;
  if (!['prepare', 'status', 'verify-organization-seed', 'activate', 'rollback'].includes(command)) fail(`unknown command: ${command}`);
  const options = {};
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token.startsWith('--')) fail(`unexpected argument: ${token}`);
    const key = token.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    if (options[key] !== undefined) fail(`duplicate option: ${token}`);
    options[key] = tokens[++i];
    if (options[key] === undefined || options[key].startsWith('--')) fail(`missing value for ${token}`);
  }
  return { command, options };
}
function usage(writeOutput) {
  writeOutput([
    'Usage:',
    '  node cms/scripts/run-data-migrations.mjs prepare --source-db PATH --source-cms-root PATH --candidate-db PATH --artifact-dir PATH --receipt PATH --operation-id ID [--organization-seed-dir DIR --organization-seed-sha256 SHA --stage-snapshot-dir PATH --stop-after-stage ID]',
    '    For a waiting reviewed step: --review-step ID --review-file PATH --review-file-sha256 SHA --review-plan-digest SHA',
    '    For the composed audit: --composition-review-file PATH --composition-file-sha256 SHA --composition-contract-digest SHA',
    '    Reviewed seminar steps also require --source-commit-sha SHA from trusted release admission.',
    '  node cms/scripts/run-data-migrations.mjs status --candidate-db PATH --receipt PATH --operation-id ID',
    '  node cms/scripts/run-data-migrations.mjs verify-organization-seed --candidate-db PATH --artifact-dir PATH --receipt PATH --operation-id ID',
    '  node cms/scripts/run-data-migrations.mjs activate --candidate-db PATH --code-release PATH --active-pair PATH --sandbox-root PATH --receipt PATH --operation-id ID',
    '  node cms/scripts/run-data-migrations.mjs rollback --active-pair PATH --sandbox-root PATH --receipt PATH --operation-id ID',
    '',
    'Activation and rollback operate only inside a private directory containing .ikpk-rehearsal-target. The runner never starts a listener.',
  ].join('\n'));
}
export async function main(argv = process.argv.slice(2), writeOutput = process.stdout.write.bind(process.stdout)) {
  const parsed = parseArgs(argv);
  if (parsed.command === 'help') return usage(writeOutput);
  const { command, options } = parsed;
  const common = { operationId: options.operationId, receiptPath: options.receipt };
  let result;
  if (command === 'prepare') result = await prepareMigration({
    ...common, sourceDbPath: options.sourceDb, sourceCmsRoot: options.sourceCmsRoot,
    candidateDbPath: options.candidateDb, artifactDir: options.artifactDir, stageSnapshotDir: options.stageSnapshotDir, stopAfterStage: options.stopAfterStage, sourceCommitSha: options.sourceCommitSha,
    organizationSeedDirectory: options.organizationSeedDir,
    organizationSeedSha256: options.organizationSeedSha256,
    privateDocumentsDirectory: process.env.IKPK_PRIVATE_DOCUMENTS_ROOT,
    reviewedStep: [options.reviewStep, options.reviewFile, options.reviewFileSha256, options.reviewPlanDigest].some(value => value !== undefined)
      ? { id: options.reviewStep, reviewFilePath: options.reviewFile, expectedReviewFileSha256: options.reviewFileSha256, expectedPlanDigest: options.reviewPlanDigest }
      : undefined,
    inheritedCohort: options.inheritedCohortB64 ? JSON.parse(Buffer.from(options.inheritedCohortB64, 'base64').toString('utf8')) : undefined,
    proofArtifactSha256: options.proofArtifactSha256,
    registryReview: [options.registryReviewFile, options.registryFileSha256].some(value => value !== undefined)
      ? { reviewFilePath: options.registryReviewFile, expectedFileSha256: options.registryFileSha256 } : undefined,
    compositionReview: [options.compositionReviewFile, options.compositionFileSha256, options.compositionContractDigest].some(value => value !== undefined)
      ? { reviewFilePath: options.compositionReviewFile, expectedFileSha256: options.compositionFileSha256, expectedContractDigest: options.compositionContractDigest }
      : undefined,
  });
  else if (command === 'status') result = getMigrationStatus({ ...common, candidateDbPath: options.candidateDb });
  else if (command === 'verify-organization-seed') result = verifyPreparedOrganizationSeed({
    ...common, candidateDbPath: options.candidateDb, artifactDir: options.artifactDir,
  });
  else if (command === 'activate') result = await activateMigration({
    ...common, candidateDbPath: options.candidateDb, codeRelease: options.codeRelease,
    activePairPath: options.activePair, sandboxRoot: options.sandboxRoot,
  });
  else result = rollbackMigration({ ...common, activePairPath: options.activePair, sandboxRoot: options.sandboxRoot });
  writeOutput(`${JSON.stringify(result, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === MODULE_PATH) {
  // Strapi and its dependencies write diagnostics to stdout during closed
  // load/destroy. Reserve the CLI's stdout for the single machine-readable
  // response, including any diagnostics emitted after the result is ready.
  const writeOutput = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr);
  main(undefined, writeOutput).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
