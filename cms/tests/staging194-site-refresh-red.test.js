import { test } from 'node:test';
import ts from 'typescript';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnvironment, refreshReady, siteBuildEnv } from '../src/seminar-management/site-refresh-operation.js';
import { resolveDemo193Environment, STAGING194_STATIC_MAIN_CHAT_LOADER_SRC } from '../../web/scripts/demo193-profile.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const helper = join(here, '../scripts/capture-staging194.py');
const worker = new URL('../src/seminar-management/site-refresh-worker.js', import.meta.url).href;
const put = (path, data, mode = 0o644) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, data, { mode }); };

function compiledWorker(root) {
  const configPath = join(here, '../tsconfig.json');
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  assert.equal(config.error, undefined);
  const { options } = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, dirname(configPath));
  const output = join(root, 'compiled');
  put(join(output, 'package.json'), '{"type":"commonjs"}');
  for (const name of ['site-refresh-worker.js', 'site-refresh-operation.js']) {
    const source = readFileSync(join(here, '../src/seminar-management', name), 'utf8');
    const transpiled = ts.transpileModule(source, { compilerOptions: options, fileName: name });
    put(join(output, name), transpiled.outputText);
  }
  return join(output, 'site-refresh-worker.js');
}

test('compiled CMS digests a managed PDF candidate and reuses the 194 checker digest', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ikpk-compiled-managed-digest-'));
  try {
    const entry = compiledWorker(root);
    const candidate = join(root, 'candidate');
    put(join(candidate, 'index.html'), 'test');
    put(join(candidate, 'documents/site/version.pdf'), '%PDF-1.7');
    const { managedCandidateDigest } = await import(entry);
    const verifiedDigest = 'c'.repeat(64);
    assert.deepEqual(managedCandidateDigest(join(root, 'unused'), candidate, verifiedDigest), { ok: true, digest: verifiedDigest });
    const repo = join(here, '../..');
    const { digestTree } = await import('../../scripts/publication-launcher.mjs');
    const expected = await digestTree(candidate, ['index.html', 'documents/site/version.pdf']);
    assert.deepEqual(managedCandidateDigest(repo, candidate), { ok: true, digest: expected });
    assert.equal(managedCandidateDigest(join(root, 'missing'), candidate).ok, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Контракт кнопки: публикуется актуальный снимок, а не только открытая запись.
// Проверяется настоящий адаптер на отдельной SQLite и двух наборах медиа.
test('194 снимок содержит новые опубликованные данные и оба источника медиа без изменения базы', () => {
  const root = mkdtempSync(join(tmpdir(), 'ikpk194-capture-red-'));
  try {
    const db = join(root, 'cms.sqlite'); const uploads = join(root, 'uploads'); const media = join(root, 'media'); const out = join(root, 'captures');
    mkdirSync(uploads); mkdirSync(media);
    put(join(uploads, 'u.png'), 'uploaded'); put(join(media, 'm.png'), 'site-media');
    const setup = spawnSync('python3', ['-c', 'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute("PRAGMA journal_mode=WAL"); c.execute("CREATE TABLE content(body TEXT)"); c.execute("INSERT INTO content VALUES (?)",("18-21 февраля, 36 часов",)); c.commit(); c.close()', db], { encoding: 'utf8' });
    assert.equal(setup.status, 0, setup.stderr);
    const env = { ...process.env, IKPK_CAPTURE_PROFILE: 'staging194', IKPK_VERIFY_URL: 'https://194.226.99.10/release.json', IKPK_CAPTURE_DATABASE: db, IKPK_CAPTURE_MEDIA: uploads, IKPK_CAPTURE_ROOT: out, IKPK_MEDIA_CACHE: media };
    const capture = spawnSync('python3', [helper, 'editor-test'], { cwd: root, env, encoding: 'utf8' });
    assert.equal(capture.status, 0, capture.stderr);
    const bundle = join(out, 'editor-test');
    const check = spawnSync('python3', ['-c', 'import sqlite3,sys; c=sqlite3.connect("file:"+sys.argv[1]+"?mode=ro",uri=True); print(c.execute("SELECT body FROM content").fetchone()[0]); print(c.execute("PRAGMA integrity_check").fetchone()[0])', join(bundle, 'database.sqlite')], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr); assert.equal(check.stdout.trim(), '18-21 февраля, 36 часов\nok');
    const source = spawnSync('python3', ['-c', 'import sqlite3,sys; c=sqlite3.connect("file:"+sys.argv[1]+"?mode=ro",uri=True); print(c.execute("SELECT body FROM content").fetchone()[0]); print(c.execute("PRAGMA journal_mode").fetchone()[0])', db], { encoding: 'utf8' });
    assert.equal(source.status, 0, source.stderr); assert.equal(source.stdout.trim(), '18-21 февраля, 36 часов\nwal');
    const rows = JSON.parse(readFileSync(join(bundle, 'media-manifest.json'), 'utf8')).media;
    assert.deepEqual(rows.map(r => r.url).sort(), ['/media/m.png', '/uploads/u.png']);
    assert.equal(readFileSync(join(bundle, 'media/uploads/u.png'), 'utf8'), 'uploaded');
    assert.equal(readFileSync(join(bundle, 'media/static-media/m.png'), 'utf8'), 'site-media');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('194 захватывает байты действующей версии PDF из общего снимка SQLite без байтов черновика', () => {
  const root = mkdtempSync(join(tmpdir(), 'ikpk194-managed-pdf-capture-'));
  try {
    const database = join(root, 'cms.sqlite'); const uploads = join(root, 'uploads'); const media = join(root, 'media');
    const out = join(root, 'captures'); const vault = join(root, 'private-documents');
    mkdirSync(uploads); mkdirSync(media); mkdirSync(vault, { mode: 0o700 });
    const keys = ['0a089e37-2b9e-4e84-a44e-ba0f4e9629a7', '9db8ecae-b30a-40c1-bc8e-9f62a81b4e23'];
    const pdf = keys.map((_, index) => `%PDF-1.7\nSynthetic version ${index + 1}\n%%EOF`);
    keys.forEach((key, index) => put(join(vault, key), pdf[index], 0o600));
    const rows = keys.map((key, index) => [index + 1, key, createHash('sha256').update(pdf[index]).digest('hex'), Buffer.byteLength(pdf[index])]);
    const setup = spawnSync('python3', ['-c', `import json,sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute('CREATE TABLE site_document_versions (id INTEGER, storage_key TEXT, sha_256 TEXT, file_size INTEGER)')
    db.executemany('INSERT INTO site_document_versions VALUES (?, ?, ?, ?)', json.loads(sys.argv[2]))
    db.execute('CREATE TABLE site_documents_active_version_lnk (site_document_id INTEGER, site_document_version_id INTEGER)')
    db.execute('INSERT INTO site_documents_active_version_lnk VALUES (1, 1)')
`, database, JSON.stringify(rows)], { encoding: 'utf8' });
    assert.equal(setup.status, 0, setup.stderr);
    const env = { ...process.env, IKPK_CAPTURE_PROFILE: 'staging194', IKPK_VERIFY_URL: 'https://194.226.99.10/release.json', IKPK_CAPTURE_DATABASE: database, IKPK_CAPTURE_MEDIA: uploads, IKPK_CAPTURE_ROOT: out, IKPK_MEDIA_CACHE: media };
    const capture = spawnSync('python3', [helper, 'managed-pdf-test'], { cwd: root, env, encoding: 'utf8' });
    assert.equal(capture.status, 0, capture.stderr);
    const copied = join(out, 'managed-pdf-test', 'private-pdfs');
    assert.deepEqual(readdirSync(copied), [keys[0]]);
    assert.equal(readFileSync(join(copied, keys[0]), 'utf8'), pdf[0]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('194 не запускает обновление без компонента снимка, даже когда зависимости установлены', () => {
  const root = mkdtempSync(join(tmpdir(), 'ikpk194-ready-red-'));
  try {
    put(join(root, 'web/node_modules/astro/package.json'), '{}'); put(join(root, 'web/node_modules/tsx/package.json'), '{}');
    const db = join(root, 'cms.sqlite'); const uploads = join(root, 'uploads'); const out = join(root, 'captures');
    put(db, 'fixture'); mkdirSync(uploads); mkdirSync(out);
    const env = { IKPK_BUILD_WORKSPACE: root, IKPK_CAPTURE_PROFILE: 'staging194', IKPK_VERIFY_URL: 'https://194.226.99.10/release.json', IKPK_CAPTURE_DATABASE: db, IKPK_CAPTURE_MEDIA: uploads, IKPK_CAPTURE_ROOT: out, IKPK_MEDIA_CACHE: '/var/www/ikpk/current/media', IKPK_INSTALLED_COMMIT: 'a'.repeat(40) };
    const required = [
      'cms/scripts/capture-staging194.py',
      'scripts/lib/seal-staging193-capture.mjs',
      'scripts/lib/staging193-capture-bundle.mjs',
      'scripts/lib/server-capture-sqlite.mjs',
      'scripts/lib/private_document_files.py',
    ];
    for (const file of required) put(join(root, file), '# fixture');
    assert.equal(refreshReady(env), true, 'полный тестовый комплект должен пройти проверку');
    const acceptedMissing = [];
    for (const file of required) {
      unlinkSync(join(root, file));
      if (refreshReady(env)) acceptedMissing.push(file);
      put(join(root, file), '# fixture');
    }
    assert.deepEqual(acceptedMissing, [], 'отсутствие любого компонента снимка должно быть обнаружено до запуска сборки');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('дочерний процесс получает профиль и источник 194 без пароля администратора', () => {
  const env = childEnvironment({ IKPK_CAPTURE_PROFILE: 'staging194', IKPK_CAPTURE_DATABASE: '/test/data.sqlite', IKPK_CAPTURE_MEDIA: '/test/uploads', IKPK_CAPTURE_ROOT: '/test/captures', CONTENT_ADMIN_PASSWORD: 'private' });
  assert.equal(env.IKPK_CAPTURE_PROFILE, 'staging194'); assert.equal(env.IKPK_CAPTURE_DATABASE, '/test/data.sqlite');
  assert.equal(env.IKPK_CAPTURE_MEDIA, '/test/uploads'); assert.equal(env.IKPK_CAPTURE_ROOT, '/test/captures');
  assert.equal(env.CONTENT_ADMIN_PASSWORD, undefined);
});

function checkStagingRefresh({ managed }) {
  const root = mkdtempSync(join(tmpdir(), 'ikpk194-worker-red-'));
  try {
    const ws = join(root, 'workspace'); const web = join(ws, 'web'); const site = join(root, 'site'); const captures = join(root, 'captures');
    const state = join(root, 'state.json'); const old = join(site, 'releases/previous'); const bin = join(root, 'bin');
    const operationToken = 'a'.repeat(32);
    const workerEntry = managed ? compiledWorker(root) : worker;
    if (managed) {
      put(join(old, '.ikpk-managed-pdfs.json'), '{"documents":[]}');
      mkdirSync(join(site, '.cms-publication-candidates'));
    }
    put(join(old, 'release.json'), JSON.stringify({ commit: 'a'.repeat(40), snapshotId: 'snap:old' }));
    put(join(site, '.publication.lock'), '', 0o600); chmodSync(join(site, '.publication.lock'), 0o600);
    spawnSync('ln', ['-s', 'releases/previous', join(site, 'current')]);
    put(state, JSON.stringify({ status: 'running', phase: 'starting', pid: process.pid,
      refreshOperationToken: operationToken, startedAt: new Date().toISOString(), switched: false }));
    put(join(web, 'node_modules/astro/package.json'), '{}'); put(join(web, 'node_modules/tsx/package.json'), '{}');
    // Контролируемая граница процесса: имитируется свежий снимок с новой записью.
    put(join(ws, 'cms/scripts/capture-staging194.py'), 'import os,sys,pathlib\np=pathlib.Path(os.environ["IKPK_CAPTURE_ROOT"])/sys.argv[1]\np.mkdir(parents=True)\n(p/"database.sqlite").write_text("updated-published")\n');
    put(join(ws, 'scripts/lib/seal-staging193-capture.mjs'), 'import fs from "node:fs"; const p=process.argv[2]; if(fs.readFileSync(p+"/database.sqlite","utf8")!=="updated-published")process.exit(2); fs.writeFileSync(p+"/sealed","yes");');
    put(join(web, 'node_modules/tsx/dist/cli.mjs'), 'import fs from "node:fs"; const a=process.argv.slice(2); const i=a.indexOf("--server-capture"); if(a[0]==="scripts/check-staging194-registration-links.ts") { if(!["check","confirm"].includes(a[1])) process.exit(46); if(a[1]==="confirm" && fs.existsSync(a[2]+"/.ikpk-managed-pdfs.json")) { console.error("CONTROLLED_CONFIRM_STOP"); process.exit(72); } console.log("c".repeat(64)); process.exit(0); } if(i<0||fs.readFileSync(a[i+1]+"/sealed","utf8")!=="yes" || process.env.CONTENT_HISTORICAL_EXCEPTIONS_SHA256!=="'+ 'b'.repeat(64) +'") { console.error("sealed fresh capture and trusted registry required"); process.exit(41); } fs.mkdirSync(process.env.CONTENT_SNAPSHOT_DIR,{recursive:true}); fs.writeFileSync(process.env.CONTENT_SNAPSHOT_DIR+"/snapshot.json", JSON.stringify({snapshotId:"snap:new"}));');
    put(join(bin, 'npm'), `#!/bin/sh\n[ "$1 $2" = "run build:demo193" ] || { echo "wrong build profile" >&2; exit 42; }\n[ "$3 $4" = "-- --staging194-registration-links" ] || exit 46\n[ "$CHAT_LOADER_SRC" = "none" ] || { echo "chat was not declared absent" >&2; exit 43; }\n[ "$CONTENT_HISTORICAL_EXCEPTIONS_SHA256" = "${'b'.repeat(64)}" ] || exit 45\n[ -z "\${CHAT_LOADER_PROFILE+x}" ] || { echo "unexpected chat profile" >&2; exit 44; }\nmkdir -p dist-demo193\nprintf 'new published content' > dist-demo193/index.html\n${managed ? `printf '{"documents":[]}' > dist-demo193/.ikpk-managed-pdfs.json\n` : ''}`, 0o755);
    const runner = `import {readFileSync} from 'node:fs'; import {join} from 'node:path'; globalThis.fetch=async()=>({status:200,json:async()=>JSON.parse(readFileSync(join(process.env.IKPK_WEB_ROOT,'current','release.json'),'utf8'))}); const {executeRefresh}=await import(${JSON.stringify(workerEntry)}); const r=await executeRefresh({registryReader:()=>({CONTENT_HISTORICAL_EXCEPTIONS_FILE:'/fixed/root-owned/registry.json',CONTENT_HISTORICAL_EXCEPTIONS_SHA256:'${'b'.repeat(64)}'})}); console.log(JSON.stringify(r));`;
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, IKPK_BUILD_WORKSPACE: ws, IKPK_WEB_ROOT: site, IKPK_REFRESH_STATE: state, IKPK_CAPTURE_PROFILE: 'staging194', IKPK_VERIFY_URL: 'https://194.226.99.10/release.json', IKPK_CAPTURE_DATABASE: join(root,'source.sqlite'), IKPK_CAPTURE_MEDIA: join(root,'uploads'), IKPK_CAPTURE_ROOT: captures, IKPK_MEDIA_CACHE: '/var/www/ikpk/current/media', IKPK_INSTALLED_COMMIT: 'a'.repeat(40) };
    delete env.CHAT_LOADER_SRC; delete env.CHAT_LOADER_PROFILE;
    env.IKPK_REFRESH_OWNER_PID = String(process.pid); env.IKPK_REFRESH_OPERATION_TOKEN = operationToken;
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', runner], { env, encoding: 'utf8', timeout: 30000 });
    assert.equal(run.status, 0, run.stderr); const result = JSON.parse(run.stdout.trim());
    if (managed) {
      assert.equal(result.status, 'failed');
      assert.match(result.detail, /CONTROLLED_CONFIRM_STOP/);
      assert.equal(readlinkSync(join(site, 'current')), 'releases/previous');
      return;
    }
    assert.equal(result.status, 'succeeded', JSON.stringify(result));
    assert.equal(JSON.parse(readFileSync(join(site,'current/release.json'),'utf8')).snapshotId, 'snap:new');
    assert.equal(readFileSync(join(site,'current/index.html'),'utf8'), 'new published content');
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('операция 194 строит demo из нового серверного снимка без чата', () => {
  checkStagingRefresh({ managed: false });
});

test('CommonJS worker 194 принимает managed PDF с регистрационным digest и безопасно доходит до confirm', () => {
  checkStagingRefresh({ managed: true });
});

test('профиль публикации из CMS на 194 явно отключает чат и изолирует формы и оплату', () => {
  const previousSrc = process.env.CHAT_LOADER_SRC;
  const previousProfile = process.env.CHAT_LOADER_PROFILE;
  try {
    delete process.env.CHAT_LOADER_SRC;
    delete process.env.CHAT_LOADER_PROFILE;
    // Именно окружение дочернего процесса кнопки, без ручной настройки виджета на хосте.
    const input = { ...childEnvironment(process.env), ...siteBuildEnv('/fixture/workspace', true) };
    const actual = resolveDemo193Environment(input);
    assert.equal(input.CHAT_LOADER_SRC, 'none');
    assert.equal(input.CHAT_LOADER_PROFILE, undefined);
    assert.equal(actual.CHAT_LOADER_PROFILE, undefined);
    assert.equal(actual.CHAT_LOADER_SRC, 'none');
    assert.equal(actual.DEMO_FORMS, 'stub');
    assert.equal(actual.PAYMENT_ROLE, 'ci');
    assert.equal(actual.DEPLOY_MODE, 'stand');
    assert.equal(actual.DEMO_SITE_URL, 'https://194.226.99.10');
  } finally {
    if (previousSrc === undefined) delete process.env.CHAT_LOADER_SRC; else process.env.CHAT_LOADER_SRC = previousSrc;
    if (previousProfile === undefined) delete process.env.CHAT_LOADER_PROFILE; else process.env.CHAT_LOADER_PROFILE = previousProfile;
  }
});

test('production CMS refresh передаёт доверенный реестр в capture и build', () => {
  const root = mkdtempSync(join(tmpdir(), 'ikpk-prod-history-'));
  try {
    const ws=join(root,'workspace'), web=join(ws,'web'), site=join(root,'site'), bin=join(root,'bin'), state=join(root,'state.json');
    const token='a'.repeat(32), digest='b'.repeat(64);
    put(join(site,'releases/previous/release.json'),JSON.stringify({commit:'a'.repeat(40),snapshotId:'snap:old'}));
    put(join(site,'.publication.lock'),'',0o600); chmodSync(join(site,'.publication.lock'),0o600);
    spawnSync('ln',['-s','releases/previous',join(site,'current')]);
    put(state,JSON.stringify({status:'running',phase:'starting',pid:process.pid,refreshOperationToken:token,startedAt:new Date().toISOString(),switched:false}));
    put(join(web,'node_modules/astro/package.json'),'{}'); put(join(web,'node_modules/tsx/package.json'),'{}');
    put(join(web,'node_modules/tsx/dist/cli.mjs'),`import fs from 'node:fs'; if(process.env.CONTENT_HISTORICAL_EXCEPTIONS_SHA256!=='${digest}')process.exit(41); fs.mkdirSync(process.env.CONTENT_SNAPSHOT_DIR,{recursive:true}); fs.writeFileSync(process.env.CONTENT_SNAPSHOT_DIR+'/snapshot.json',JSON.stringify({snapshotId:'snap:new'}));`);
    const sha = value => createHash('sha256').update(value).digest('hex');
    const offer = '%PDF-sample', policy = 'Политика';
    const manifest = JSON.stringify({
      mailEnabled: false, offerText: 'Принимаю', consentText: 'Согласен', offerLabel: 'Оферта',
      privacyLabel: 'Политика', privacyUrl: '/politika-konfidencialnosti',
      offerSha256: sha(offer), privacySha256: sha(policy), offerUrl: '/documents/publichnaya-oferta-s-pechatyu.pdf' });
    mkdirSync(join(site, '.payment-terms'));
    chmodSync(join(site, '.payment-terms'), 0o2750);
    put(join(web, 'dist/oplata/index.html'), `<form data-terms-revision="${sha(manifest)}"></form>`);
    put(join(web, 'dist/documents/publichnaya-oferta-s-pechatyu.pdf'), offer);
    put(join(web, '.payment-terms/dist/manifest.json'), manifest, 0o600);
    put(join(web, '.payment-terms/dist/offer.pdf'), offer, 0o600);
    put(join(web, '.payment-terms/dist/privacy.txt'), policy, 0o600);
    const policyPage = '<article>' + policy + '</article>';
    put(join(web, 'dist/politika-konfidencialnosti/index.html'), policyPage);
    const pages = sha(sha(readFileSync(join(web, 'dist/oplata/index.html'))) + sha(policyPage));
    put(join(web, '.payment-terms/dist/pages.sha256'), pages, 0o600);
    put(join(bin,'npm'),`#!/bin/sh\n[ "$1 $2" = "run build" ] || exit 42\n[ "$CONTENT_HISTORICAL_EXCEPTIONS_SHA256" = "${digest}" ] || exit 43\nmkdir -p dist\nprintf ok > dist/index.html\n`,0o755);
    const runner=`import {readFileSync} from 'node:fs'; import {join} from 'node:path'; globalThis.fetch=async()=>({status:200,json:async()=>JSON.parse(readFileSync(join(process.env.IKPK_WEB_ROOT,'current','release.json'),'utf8'))}); const {executeRefresh}=await import(${JSON.stringify(worker)}); const r=await executeRefresh({registryReader:()=>({CONTENT_HISTORICAL_EXCEPTIONS_FILE:'/fixed/registry.json',CONTENT_HISTORICAL_EXCEPTIONS_SHA256:'${digest}'})}); console.log(JSON.stringify(r));`;
    const env={...process.env,PATH:`${bin}:${process.env.PATH}`,IKPK_BUILD_WORKSPACE:ws,IKPK_WEB_ROOT:site,IKPK_REFRESH_STATE:state,IKPK_VERIFY_URL:'https://ikpk.su/release.json',IKPK_INSTALLED_COMMIT:'a'.repeat(40),IKPK_REFRESH_OWNER_PID:String(process.pid),IKPK_REFRESH_OPERATION_TOKEN:token,INITIAL_PROD_PROFILE:'1',DEPLOY_MODE:'prod',PAYMENT_ROLE:'prod',PAYMENT_ENDPOINT_PROD:'https://ikpk.su/api',CHAT_LOADER_SRC:'https://example.test/loader.js'};
    delete env.IKPK_CAPTURE_PROFILE;
    const run=spawnSync(process.execPath,['--input-type=module','-e',runner],{env,encoding:'utf8',timeout:30000});
    assert.equal(run.status,0,run.stderr); const result=JSON.parse(run.stdout.trim());
    assert.equal(result.status,'succeeded',JSON.stringify(result));
    assert.equal(JSON.parse(readFileSync(join(site,'current/release.json'),'utf8')).snapshotId,'snap:new');
    const closed = join(site, '.payment-terms', result.releaseId);
    assert.deepEqual(readdirSync(closed).sort(), ['manifest.json', 'offer.pdf', 'pages.sha256', 'privacy.txt']);
    assert.equal(readFileSync(join(closed,'manifest.json'),'utf8'),manifest);
    assert.equal(readFileSync(join(closed,'offer.pdf'),'utf8'),offer);
    assert.equal(readFileSync(join(closed,'privacy.txt'),'utf8'),policy);
    assert.equal(readdirSync(join(site,'current')).includes('.payment-terms'), false);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('production CMS uses sealed SQLite for the managed release and refuses mismatched CI provenance', async () => {
  const { refreshCaptureSource } = await import('../src/seminar-management/site-refresh-operation.js');
  const root = mkdtempSync(join(tmpdir(), 'ikpk-prod-managed-capture-'));
  try {
    const sourceSha = 'a'.repeat(40);
    const workspace = join(root, 'workspace');
    const site = join(root, 'site');
    const provenance = join(workspace, '.ikpk-rehearsal-ci.json');
    const env = {
      IKPK_BUILD_WORKSPACE: workspace,
      IKPK_WEB_ROOT: site,
      IKPK_INSTALLED_COMMIT: sourceSha,
      IKPK_VERIFY_URL: 'https://ikpk.su/release.json',
      IKPK_MEDIA_CACHE: '/var/www/ikpk/current/media',
      INITIAL_PROD_PROFILE: '1',
    };
    assert.equal(refreshCaptureSource(env), null, 'legacy production uses its existing capture');
    put(join(site, 'current/.ikpk-managed-pdfs.json'), '{}');
    assert.throws(() => refreshCaptureSource(env), /CI provenance/);
    const ci = {
      sourceSha, repository: 'pgorbachev/ikpk', workflow: 'Tests', ref: 'refs/heads/main',
      event: 'push', runId: 111, attempt: 2,
    };
    put(provenance, JSON.stringify({ ...ci, sourceSha: 'b'.repeat(40) }));
    assert.throws(() => refreshCaptureSource(env), /CI provenance/);
    put(provenance, JSON.stringify(ci));
    const selected = refreshCaptureSource(env);
    assert.deepEqual(selected, {
      profile: 'production-static', sourceSha,
      verifyUrl: 'https://ikpk.su/release.json',
      database: '/var/lib/ikpk-cms/trial/data/data.db',
      media: '/opt/ikpk-cms/shared/uploads',
      staticMedia: '/var/www/ikpk/current/media',
      ciArgs: ['111', '2'],
    });
    assert.throws(() => refreshCaptureSource({ ...env, IKPK_VERIFY_URL: 'https://194.226.99.10/release.json' }), /safely configured/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('отдельный static-main профиль сохраняет утверждённый Bitrix и не допускает неверный адрес', () => {
  const source = { CHAT_LOADER_SRC: STAGING194_STATIC_MAIN_CHAT_LOADER_SRC };
  const staticMain = resolveDemo193Environment({ ...source, CHAT_LOADER_PROFILE: 'staging194-static-main' });
  assert.equal(staticMain.CHAT_LOADER_SRC, STAGING194_STATIC_MAIN_CHAT_LOADER_SRC);
  assert.equal(staticMain.CHAT_LOADER_PROFILE, 'staging194-static-main');
  assert.equal(resolveDemo193Environment(source).CHAT_LOADER_SRC, 'none');
  assert.throws(() => resolveDemo193Environment({ ...source, CHAT_LOADER_PROFILE: 'wrong' }), /CHAT_LOADER_PROFILE/);
  assert.throws(() => resolveDemo193Environment({ CHAT_LOADER_PROFILE: 'staging194-static-main', CHAT_LOADER_SRC: 'https://example.invalid/other.js' }), /owner-approved chat loader/);
});

test('обычный контур не получает дополнительные переменные профиля 194', () => {
  const source = {
    PATH: '/usr/bin', DEMO_PROFILE: 'demo193', DEMO_SITE_URL: 'https://194.226.99.10',
    DEPLOY_MODE: 'stand', CHAT_OFFLINE_MESSAGE: 'absent',
    DEMO_FORMS: 'stub', CHAT_LOADER_SRC: 'https://example.test/existing-loader.js',
  };
  const env = childEnvironment(source);
  for (const key of ['DEMO_PROFILE', 'DEMO_SITE_URL', 'DEPLOY_MODE', 'CHAT_OFFLINE_MESSAGE']) {
    assert.equal(env[key], undefined, `${key} не должен менять сборку другого контура`);
  }
  // Существующие разрешённые переменные продолжают передаваться.
  assert.equal(env.DEMO_FORMS, 'stub');
  assert.equal(env.CHAT_LOADER_SRC, source.CHAT_LOADER_SRC);
});
