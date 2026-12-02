import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const modules = resolve(root, 'node_modules');
const admin = resolve(modules, '@strapi/admin');
const manager = resolve(modules, '@strapi/content-manager');
const login = resolve(admin, 'dist/admin/admin/src/pages/Auth/components/Login.mjs');
const menu = resolve(manager, 'dist/admin/components/LeftMenu.mjs');
const load = (path) => import(pathToFileURL(path).href);
const codeOf = (result) => typeof result === 'string' ? result : result?.code;
const context = { error(message) { throw new Error(message); } };

function assertTargetVersion(packageRoot) {
  assert.equal(JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')).version, '5.65.0');
}

test('5.65 login transform preserves safe deep links and rejects dangerous destinations', async () => {
  assertTargetVersion(admin);
  const { createAdminLoginRedirectPlugin } = await load(resolve(root, 'src/admin/admin-login-redirect-plugin.ts'));
  const plugin = createAdminLoginRedirectPlugin();
  plugin.buildStart.call(context);
  const code = codeOf(await plugin.transform.call(context, readFileSync(login, 'utf8'), login));
  assert.ok(code, 'the real Login.mjs must be transformed');
  plugin.generateBundle.call(context);

  // Exercise the actual transformed success branch, retaining upstream query parsing.
  const handler = code.match(/const handleLogin = async \(body\)=>\{[\s\S]*?\n {4}\};/);
  assert.ok(handler, 'cannot locate the transformed upstream login handler');
  const { getRedirectTo } = await load(resolve(admin, 'dist/admin/admin/src/pages/Auth/utils.mjs'));
  const { safeAdminRedirect } = await load(resolve(root, 'src/admin/admin-redirect.ts'));
  const cases = [
    ['/content-manager/collection-types/api::article.article?page=2', '/content-manager/collection-types/api::article.article?page=2'],
    ['/content-manager/articles?search=a%26b', '/content-manager/articles?search=a%26b'],
    ['https://attacker.example/', '/'],
    ['//attacker.example/', '/'],
    ['/\\attacker.example/', '/'],
    ['/%252F%252Fattacker.example/', '/'],
    ['/content-manager/\nitem', '/'],
    ['/content-manager/%ZZ', '/'],
  ];
  for (const [candidate, expected] of cases) {
    const calls = [];
    const searchString = `?redirectTo=${encodeURIComponent(candidate)}`;
    const make = new Function('login', 'navigate', 'setApiError', 'searchString', 'getRedirectTo', 'safeAdminRedirect', 'window',
      `${handler[0]} return handleLogin;`);
    const handleLogin = make(async () => ({}), value => calls.push(value), () => {}, searchString,
      getRedirectTo, safeAdminRedirect, { location: { origin: 'https://admin.ikpk.su' } });
    await handleLogin({});
    assert.deepEqual(calls, [expected], candidate);
  }
});

test('5.65 login transform fails closed for changed source and missing consumer', async () => {
  assertTargetVersion(admin);
  const { createAdminLoginRedirectPlugin } = await load(resolve(root, 'src/admin/admin-login-redirect-plugin.ts'));
  const changed = createAdminLoginRedirectPlugin();
  changed.buildStart.call(context);
  assert.throws(() => changed.transform.call(context, `${readFileSync(login, 'utf8')}\n// changed`, login));
  const missing = createAdminLoginRedirectPlugin();
  missing.buildStart.call(context);
  assert.throws(() => missing.generateBundle.call(context));
});

test('5.65 real LeftMenu receives capability-gated Pages link and fails closed on drift', async () => {
  assertTargetVersion(manager);
  const { bookSellerMenuLinkPlugin } = await load(resolve(root, 'src/admin/book-seller-menu-plugin.ts'));
  const source = readFileSync(menu, 'utf8');
  const plugin = bookSellerMenuLinkPlugin();
  const code = codeOf(await plugin.transform.call(context, source, menu));
  assert.ok(code, 'the real LeftMenu.mjs must be transformed');
  plugin.generateBundle.call(context);
  assert.match(code, /\/admin\/site-documents/);
  assert.match(code, /\/admin\/site-books/);
  assert.match(code, /\/admin\/site-student-document-form/);
  assert.match(code, /\/content-manager\/collection-types\/site-pages/);
  assert.match(code, /canEditDocuments/);

  const drift = bookSellerMenuLinkPlugin();
  assert.throws(() => drift.transform.call(context, 'export const LeftMenu = null;', menu));
  assert.throws(() => bookSellerMenuLinkPlugin().generateBundle.call(context));
});
