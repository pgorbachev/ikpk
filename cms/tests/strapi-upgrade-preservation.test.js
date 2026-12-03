import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { auditMigration } from '../scripts/audit-data-migration.mjs';

const require = createRequire(new URL('../package.json', import.meta.url));
const Database = require('better-sqlite3');
const dir = mkdtempSync(join(tmpdir(), 'ikpk-strapi-565-audit-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function fingerprint(path) {
  return sha(Buffer.from(JSON.stringify([{file:path.split('/').at(-1),sha256:sha(readFileSync(path))},
    {file:`${path.split('/').at(-1)}-wal`,absent:true}])));
}
// DDL and indexes are the public schema observed on the existing local 5.51.2
// database and after a 5.65.0 load. No content or account records are included.
const ddl = JSON.parse(readFileSync(new URL('./fixtures/strapi-5512-565-internal-schema.json', import.meta.url)));
const snapshots = JSON.parse(readFileSync(new URL('./fixtures/strapi-5512-565-internal-schema-snapshots.json', import.meta.url)));
const coreStore = JSON.parse(readFileSync(new URL('./fixtures/strapi-5512-565-internal-core-store.json', import.meta.url)));
const historicalMigrations = [
  '5.0.0-rename-identifiers-longer-than-max-length', '5.0.0-02-created-document-id',
  '5.0.0-03-created-locale', '5.0.0-04-created-published-at', '5.0.0-05-drop-slug-fields-index',
  '5.0.0-06-add-document-id-indexes', 'core::5.0.0-discard-drafts', 'admin::migrate-prefered-language-dk-to-da',
];
function fixture(path, upgraded = false) {
  const db = new Database(path);
  db.exec(`CREATE TABLE site_documents (id integer primary key, name text NOT NULL);
    INSERT INTO site_documents VALUES (1, 'Document');
    CREATE TABLE site_document_versions (id integer primary key, sha_256 text NOT NULL, storage_key text NOT NULL);
    INSERT INTO site_document_versions VALUES (1, 'synthetic-hash', 'synthetic.pdf');
    CREATE TABLE strapi_database_schema (id integer primary key, schema text not null, time integer not null, hash text not null);
    CREATE TABLE strapi_core_store_settings (id integer primary key, key varchar(255), value text, type varchar(255), environment varchar(255), tag varchar(255));
    CREATE TABLE admin_users (id integer primary key);
    CREATE TABLE admin_roles (id integer primary key, code text not null);
    INSERT INTO admin_roles VALUES (1, 'strapi-super-admin'), (2, 'strapi-editor');
    CREATE TABLE admin_permissions (id integer primary key, document_id text, action text not null, subject text, properties text, conditions text, action_parameters text, created_at integer, updated_at integer, published_at integer);
    CREATE TABLE admin_permissions_role_lnk (id integer primary key, permission_id integer not null, role_id integer not null, permission_ord integer);
    CREATE TABLE ikpk_migration_lineage (singleton, lineage_id, source_snapshot_sha256, source_schema_sha256, created_at);
    CREATE TABLE ikpk_migration_operations (operation_id, lineage_id, source_snapshot_sha256, source_schema_sha256, created_at);
    CREATE TABLE ikpk_data_migration_history (lineage_id, operation_id, step_id, payload_sha256, result_json, completed_at);`);
  const ids = ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)];
  db.prepare('INSERT INTO ikpk_migration_lineage VALUES (1, ?, ?, ?, 1)').run(...ids);
  db.prepare('INSERT INTO ikpk_migration_operations VALUES (?, ?, ?, ?, 1)').run('strapi-565', ...ids);
  for (const commands of Object.values(upgraded ? ddl.target : ddl.source)) for (const sql of commands) db.exec(sql);
  const core = db.prepare('INSERT INTO strapi_core_store_settings VALUES (?, ?, ?, ?, ?, ?)');
  const coreIds = {'strapi_content_types_schema':2,
    'plugin_content_manager_configuration_content_types::plugin::content-releases.release':7,
    'plugin_content_manager_configuration_content_types::plugin::content-releases.release-action':8,
    'plugin_content_manager_configuration_content_types::admin::audit-log':50,'core_persisted_tables':51};
  for (const [key, row] of Object.entries(upgraded ? coreStore.target : coreStore.source))
    core.run(coreIds[key], key, JSON.stringify(row.value), row.type, row.environment, row.tag);
  core.run(40,'plugin::custom-menu.layout',JSON.stringify({sections:['navigation','documents']}),'object',null,null);
  const snapshot = JSON.stringify(upgraded ? snapshots.target : snapshots.source);
  const sortedSnapshot = { ...JSON.parse(snapshot), tables: [...JSON.parse(snapshot).tables].sort((a,b) => a.name.localeCompare(b.name)) };
  db.prepare('INSERT INTO strapi_database_schema VALUES (?, ?, ?, ?)').run(upgraded ? 2 : 1, snapshot, upgraded ? 200 : 100, sha(Buffer.from(JSON.stringify(sortedSnapshot))));
  const migration = db.prepare('INSERT INTO strapi_migrations_internal VALUES (?, ?, ?)');
  historicalMigrations.forEach((name, index) => migration.run(index + 1, name, '2026-01-01'));
  if (upgraded) migration.run(9, 'upload::unsign-richtext-and-blocks-urls', 1767225601009);
  const permission = db.prepare('INSERT INTO admin_permissions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const link = db.prepare('INSERT INTO admin_permissions_role_lnk VALUES (?, ?, ?, ?)');
  const action = 'plugin::content-manager.explorer.read';
  const original = [
    ['plugin::content-releases.release', ['name','releasedAt','scheduledAt','timezone','status','actions']],
    ['plugin::content-releases.release-action', ['type','contentType','entryDocumentId','release','isEntryValid']],
  ];
  const upgradedFields = [
    ['name','releasedAt','scheduledAt','timezone','status','releaseCondition','totalPublishedEntries','totalUnpublishedEntries','totalSkippedEntries','failureReason','actions'],
    ['type','contentType','entryDocumentId','release','isEntryValid','outcome','reason'],
  ];
  original.forEach(([subject, fields], i) => {
    const id = (upgraded ? 11 : 1) + i, timestamp = upgraded ? 1767225601000 + i : 1700000000000 + i;
    permission.run(id, `synthetic-super-${id}`, action, subject, JSON.stringify({fields:upgraded ? upgradedFields[i] : fields}), '[]', '{}', timestamp, timestamp, timestamp);
    link.run(id,id,1,upgraded ? i + 2 : i);
  });
  permission.run(30,'synthetic-editor',action,'api::site-document.site-document',JSON.stringify({fields:['name','description']}),'[]','{}',1700000000000,1700000000000,1700000000000);
  link.run(30,30,2,0);
  if (upgraded) {
    permission.run(13,'synthetic-audit',action,'admin::audit-log',JSON.stringify({fields:['action','date','user','payload']}),'[]','{}',1767225601003,1767225601003,1767225601003);
    link.run(13,13,1,4);
    permission.run(14,'synthetic-debug','admin::debug-dump.read',null,'{}','[]','{}',1767225601004,1767225601004,1767225601004);
    link.run(14,14,1,5);
  }
  db.close();
}
function planAndReceipt(sourceDbPath, candidateDbPath, sourceVersion = '5.51.2', targetVersion = '5.65.0') {
  const manifestPath = join(dir, `${Math.random()}.json`);
  const transition = {sourceVersions:['5.51.2','5.65.0'],targetVersion};
  writeFileSync(manifestPath, JSON.stringify({version:1,steps:[],transition}));
  const plan = {manifestPath,planSha256:sha(readFileSync(manifestPath)),steps:[],transition};
  const receipt = {operationId:'strapi-565', sourceDbPath, candidateDbPath, planSha256:plan.planSha256, steps:[],
    source:{strapiVersion:sourceVersion,sourceFileFingerprint:fingerprint(sourceDbPath),snapshotSha256:'b'.repeat(64),schemaFingerprint:'c'.repeat(64)},
    lifecycle:[{event:'closed-load-started',at:'2026-01-01T00:00:00.000Z'},{event:'strapi-load-complete',at:'2026-01-02T00:00:00.000Z'}],
    candidatePostMigrationSha256:sha(readFileSync(candidateDbPath)),candidatePostMigrationFileFingerprint:fingerprint(candidateDbPath)};
  return {plan,receipt};
}
function check(source, candidate, versions) {
  return auditMigration({sourceDbPath:source,candidateDbPath:candidate,...planAndReceipt(source,candidate,...versions)});
}
function pair(name, upgraded = true) {
  const source = join(dir,`${name}-source.db`), candidate = join(dir,`${name}-candidate.db`);
  fixture(source); fixture(candidate, upgraded);
  return [source,candidate];
}

test('baseline synthetic source passes preservation without upgrade', () => {
  const [source,candidate] = pair('baseline', false);
  const report = check(source,candidate,['5.51.2','5.51.2']);
  assert.equal(report.passed,true,JSON.stringify(report.differences));
});

test('audits expected Strapi 5.51.2 to 5.65.0 framework changes while preserving document and PDF records', () => {
  const [source,candidate] = pair('approved');
  const report = check(source,candidate,['5.51.2','5.65.0']);
  assert.equal(report.passed,true,JSON.stringify(report.differences));
});

for (const [name, mutate] of [
  ['document loss', db => db.exec('DELETE FROM site_documents WHERE id=1')],
  ['PDF hash change', db => db.exec("UPDATE site_document_versions SET sha_256='altered' WHERE id=1")],
  ['editor permission expansion', db => db.exec(`UPDATE admin_permissions SET properties='{"fields":["name","description","private_secret"]}' WHERE id=30`)],
  ['editor permission removal', db => db.exec('DELETE FROM admin_permissions_role_lnk WHERE permission_id=30')],
  ['super-admin grant moved to editor', db => db.exec('UPDATE admin_permissions_role_lnk SET role_id=2 WHERE permission_id=13')],
  ['unrelated menu configuration change', db => db.prepare('UPDATE strapi_core_store_settings SET value=? WHERE key=?').run(JSON.stringify({sections:['private']}),'plugin::custom-menu.layout')],
  ['extra persisted table', db => db.prepare('UPDATE strapi_core_store_settings SET value=? WHERE key=?').run(JSON.stringify([{name:'strapi_audit_logs'},{name:'strapi_audit_logs_user_lnk'},{name:'unapproved'}]),'core_persisted_tables')],
  ['schema snapshot hash corruption', db => db.exec(`UPDATE strapi_database_schema SET hash='${'0'.repeat(64)}'`)],
  ['unapproved extra column', db => db.exec('ALTER TABLE strapi_webhooks ADD COLUMN private_extra text')],
  ['unknown internal migration', db => db.exec("INSERT INTO strapi_migrations_internal VALUES (10,'unapproved::migration','2026-01-02')")],
]) test(`Strapi 5.65 transition rejects ${name}`, () => {
  const [source,candidate] = pair(name.replaceAll(' ','-'));
  const db = new Database(candidate); mutate(db); db.close();
  const report = check(source,candidate,['5.51.2','5.65.0']);
  const expected = {
    'document loss': ['site_documents','row-removed'],
    'PDF hash change': ['site_document_versions','row-content'],
    'editor permission expansion': ['admin_permissions','logical-permission-fields-mismatch'],
    'editor permission removal': ['admin_permissions','logical-permission-removed'],
    'super-admin grant moved to editor': ['admin_permissions','logical-permission-added'],
    'unrelated menu configuration change': ['strapi_core_store_settings','core-store-unexpected-change'],
    'extra persisted table': ['strapi_core_store_settings','core-store-structure-mismatch'],
    'schema snapshot hash corruption': ['strapi_database_schema','schema-snapshot-mismatch'],
    'unapproved extra column': ['strapi_webhooks','column-set-mismatch'],
    'unknown internal migration': ['strapi_migrations_internal','strapi-upgrade-internal-history-mismatch'],
  }[name];
  assert.equal(report.passed,false,`${name}: ${JSON.stringify(report)}`);
  const key = name === 'extra persisted table' ? 'core_persisted_tables'
    : name === 'unrelated menu configuration change' ? 'plugin::custom-menu.layout' : null;
  assert.ok(report.differences.some(({table,kind,keySha256}) => table === expected[0] && kind === expected[1]
      && (!key || keySha256 === sha(Buffer.from(key)))),
    `${name} must be detected specifically: ${JSON.stringify(report.differences)}`);
});

test('the same framework changes are rejected without the approved exact source and target versions', () => {
  const [source,candidate] = pair('wrong-transition');
  for (const versions of [['5.51.2','5.51.2'],['5.65.0','5.65.0'],['5.60.0','5.65.0']]) {
    const report = check(source,candidate,versions);
    assert.equal(report.passed,false,`unapproved ${versions}`);
  }
});

test('approved 5.51.2 to 5.65 transition refuses a stale source schema snapshot', () => {
  const [source,candidate] = pair('stale-snapshot');
  const old = new Database(source, {readonly:true});
  const row = old.prepare('SELECT id,schema,time,hash FROM strapi_database_schema').get(); old.close();
  const db = new Database(candidate);
  db.prepare('UPDATE strapi_database_schema SET id=?,schema=?,time=?,hash=?').run(row.id,row.schema,row.time,row.hash);
  db.close();
  const report = check(source,candidate,['5.51.2','5.65.0']);
  assert.equal(report.passed,false);
  assert.ok(report.differences.some(({table,kind}) => table === 'strapi_database_schema' && kind === 'strapi-upgrade-schema-snapshot-missing'),
    JSON.stringify(report.differences));
});

for (const key of [
  'strapi_content_types_schema',
  'plugin_content_manager_configuration_content_types::plugin::content-releases.release',
  'plugin_content_manager_configuration_content_types::plugin::content-releases.release-action',
]) test(`approved Strapi transition refuses stale core store ${key}`, () => {
  const [source,candidate] = pair(`stale-core-${sha(key).slice(0,8)}`);
  const old = new Database(source, {readonly:true});
  const value = old.prepare('SELECT value FROM strapi_core_store_settings WHERE key=?').get(key).value; old.close();
  const db = new Database(candidate);
  db.prepare('UPDATE strapi_core_store_settings SET value=? WHERE key=?').run(value,key); db.close();
  const report = check(source,candidate,['5.51.2','5.65.0']);
  assert.equal(report.passed,false);
  assert.ok(report.differences.some(({table,kind,keySha256}) => table === 'strapi_core_store_settings'
    && kind === 'strapi-upgrade-core-store-unchanged' && keySha256 === sha(key)), JSON.stringify(report.differences));
});

for (const missing of [
  ['strapi_audit_logs'], ['strapi_audit_logs_user_lnk'], ['strapi_audit_logs','strapi_audit_logs_user_lnk'],
]) test(`approved Strapi transition refuses missing physical tables ${missing.join(', ')}`, () => {
  const [source,candidate] = pair(`missing-${sha(missing.join(',')).slice(0,8)}`);
  const db = new Database(candidate); for (const table of missing) db.exec(`DROP TABLE ${table}`); db.close();
  const report = check(source,candidate,['5.51.2','5.65.0']);
  assert.equal(report.passed,false);
  for (const table of missing) assert.ok(report.differences.some(item => item.table === table
    && item.kind === 'strapi-upgrade-table-missing'), JSON.stringify(report.differences));
});

test('following 5.65.0 delivery accepts unchanged schema, core store and permission graph', () => {
  const source = join(dir,'following-source.db'), candidate = join(dir,'following-candidate.db');
  fixture(source,true); fixture(candidate,true);
  const report = check(source,candidate,['5.65.0','5.65.0']);
  assert.equal(report.passed,true,JSON.stringify(report.differences));
});

test('following 5.65.0 delivery rejects editor permission removal', () => {
  const source = join(dir,'following-bad-source.db'), candidate = join(dir,'following-bad-candidate.db');
  fixture(source,true); fixture(candidate,true);
  const db = new Database(candidate); db.exec('DELETE FROM admin_permissions_role_lnk WHERE permission_id=30'); db.close();
  const report = check(source,candidate,['5.65.0','5.65.0']);
  assert.equal(report.passed,false);
  assert.ok(report.differences.some(({table,kind}) => table === 'admin_permissions' && kind === 'logical-permission-removed'),
    JSON.stringify(report.differences));
});

for (const key of [
  'strapi_content_types_schema',
  'plugin_content_manager_configuration_content_types::plugin::content-releases.release',
  'plugin_content_manager_configuration_content_types::plugin::content-releases.release-action',
]) test(`approved Strapi transition refuses semantically stale reformatted core store ${key}`, () => {
  const [source,candidate] = pair(`reformatted-core-${sha(key).slice(0,8)}`);
  const old = new Database(source, {readonly:true});
  const value = old.prepare('SELECT value FROM strapi_core_store_settings WHERE key=?').get(key).value; old.close();
  const reformatted = JSON.stringify(JSON.parse(value),null,2);
  assert.notEqual(reformatted,value);
  const db = new Database(candidate);
  db.prepare('UPDATE strapi_core_store_settings SET value=? WHERE key=?').run(reformatted,key); db.close();
  const report = check(source,candidate,['5.51.2','5.65.0']);
  assert.equal(report.passed,false);
  assert.ok(report.differences.some(({table,kind,keySha256}) => table === 'strapi_core_store_settings'
    && kind === 'strapi-upgrade-core-store-invalid' && keySha256 === sha(key)), JSON.stringify(report.differences));
});

test('debug-dump super-admin grant rejects a string null in place of SQL NULL subject', () => {
  const [source,candidate] = pair('debug-string-null');
  const db = new Database(candidate); db.exec("UPDATE admin_permissions SET subject='null' WHERE id=14"); db.close();
  const report = check(source,candidate,['5.51.2','5.65.0']);
  assert.equal(report.passed,false);
  const malformedKey = JSON.stringify(['strapi-super-admin','admin::debug-dump.read','null',[],{}, {action_parameters:'{}'}, {}]);
  assert.ok(report.differences.some(({table,kind,keySha256}) => table === 'admin_permissions'
    && kind === 'logical-permission-added' && keySha256 === sha(malformedKey)), JSON.stringify(report.differences));
});

for (const [id, accepted] of [[21,true],[22,false]]) test(`upgrade binds the new internal migration ID ${id} to the source AUTOINCREMENT sequence`, () => {
  const [source,candidate] = pair(`internal-sequence-${id}`);
  const old = new Database(source);
  old.prepare("UPDATE sqlite_sequence SET seq=20 WHERE name='strapi_migrations_internal'").run(); old.close();
  const next = new Database(candidate);
  next.prepare("UPDATE strapi_migrations_internal SET id=? WHERE name='upload::unsign-richtext-and-blocks-urls'").run(id);
  next.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='strapi_migrations_internal'").run(id); next.close();
  const report = check(source,candidate,['5.51.2','5.65.0']);
  assert.equal(report.passed,accepted,JSON.stringify(report.differences));
  if (!accepted) assert.ok(report.differences.some(({table,kind}) => table === 'strapi_migrations_internal'
    && kind === 'strapi-upgrade-internal-history-mismatch'), JSON.stringify(report.differences));
});
