import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
const requiredVersions = {
  handlebars: '4.7.10',
  'proxy-addr': '2.0.8',
  'shell-quote': '1.11.0',
  'fast-uri': '3.1.8',
  undici: '6.28.1',
  axios: '1.20.0',
  nodemailer: '10.0.13',
  qs: '6.16.0',
};

const compareVersions = (left, right) => {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let index = 0; index < b.length; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return 0;
};

for (const [name, minimum] of Object.entries(requiredVersions)) {
  test(`CMS lockfile has no vulnerable ${name}`, () => {
    const entries = Object.entries(lock.packages).filter(([path]) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`));
    for (const [path, { version }] of entries) {
      assert.ok(version && compareVersions(version, minimum) >= 0,
        `CMS lockfile resolves vulnerable ${name}@${version} at ${path}; require >= ${minimum}`);
    }
  });
}
