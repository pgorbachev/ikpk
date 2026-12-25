import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const cmsRoot = resolve(import.meta.dirname, '..');
const modulesRoot = resolve(cmsRoot, 'node_modules');
const contentManagerRoot = resolve(modulesRoot, '@strapi/content-manager');
const relationModalPath = resolve(contentManagerRoot,
  'dist/admin/pages/EditView/components/FormInputs/Relations/RelationModal.mjs');
const cmsRequire = createRequire(resolve(cmsRoot, 'package.json'));
const adminConfigPath = resolve(cmsRoot, 'src/admin/vite.config.example.ts');

function createUrlFunction(transformedCode, getRelationQueryString, window) {
  const declaration = transformedCode.match(/const generateCreateUrl =[\s\S]*?\n};/);
  assert.ok(declaration, 'transformed real RelationModal must expose generateCreateUrl');
  return new Function('getRelationQueryString', 'window', `${declaration[0]}; return generateCreateUrl;`)(
    getRelationQueryString,
    window
  );
}

test('real Strapi 5.68 RelationModal preserves plugin and locale query when adding fromSeminar', async () => {
  const contentManager = cmsRequire(resolve(contentManagerRoot, 'package.json'));
  assert.equal(contentManager.version, '5.68.0');
  assert.ok(existsSync(relationModalPath), `Missing installed RelationModal ${relationModalPath}`);
  const relationSource = readFileSync(relationModalPath, 'utf8');
  assert.match(relationSource, /const generateCreateUrl = \(currentDocumentMeta, plugins\)=>/);
  assert.match(relationSource, /getRelationQueryString\(currentDocumentMeta, plugins\)/);

  const { default: createAdminViteConfig } = await import(pathToFileURL(adminConfigPath).href);
  const config = createAdminViteConfig({ plugins: [] });
  const plugin = (config.plugins ?? []).flat(Infinity).find(candidate => candidate?.name === 'ikpk-occurrence-create-url');
  assert.ok(plugin, 'admin Vite config must install the occurrence RelationModal transform');
  const result = await plugin.transform(relationSource, relationModalPath);
  const transformed = typeof result === 'string' ? result : result?.code;
  assert.equal(typeof transformed, 'string', 'real RelationModal must be transformed');
  assert.match(transformed, /getRelationQueryString\(currentDocumentMeta, plugins\)/,
    'the upstream query builder must still receive the original metadata and plugins');

  const pluginQuery = '?plugins[i18n][locale]=ru&plugins[future][mode]=compact';
  const calls = [];
  let window = { location: { pathname: '/admin/content-manager/collection-types/api::seminar.seminar/sem123' } };
  const generateCreateUrl = createUrlFunction(transformed, (meta, plugins) => {
    calls.push([meta, plugins]);
    return pluginQuery;
  }, window);
  const meta = {
    collectionType: 'collection-types',
    model: 'api::schedule-entry.schedule-entry',
    params: { locale: 'ru' },
  };
  const plugins = { i18n: { locale: 'ru' }, future: { mode: 'compact' } };
  assert.equal(generateCreateUrl(meta, plugins),
    `/content-manager/collection-types/api::schedule-entry.schedule-entry/create${pluginQuery}&fromSeminar=sem123`);
  assert.deepEqual(calls, [[meta, plugins]]);

  const withoutQuery = createUrlFunction(transformed, () => '', window)(meta, plugins);
  assert.equal(withoutQuery,
    '/content-manager/collection-types/api::schedule-entry.schedule-entry/create?fromSeminar=sem123');

  window = { location: { pathname: '/admin/content-manager/collection-types/api::schedule-entry.schedule-entry/create' } };
  const standaloneUrl = createUrlFunction(transformed, () => pluginQuery, window)(meta, plugins);
  assert.equal(standaloneUrl,
    `/content-manager/collection-types/api::schedule-entry.schedule-entry/create${pluginQuery}`);
  assert.equal(standaloneUrl.includes('fromSeminar='), false);
});
