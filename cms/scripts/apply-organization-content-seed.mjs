#!/usr/bin/env node
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyOrganizationContentSeedFromModule } from './organization-content-seed-strapi.mjs';

function seedPath(argv) {
  if (argv.length !== 2 || argv[0] !== '--seed-module' || !argv[1].startsWith('/')) {
    throw new Error('usage: node cms/scripts/apply-organization-content-seed.mjs --seed-module /absolute/path/to/normalized-seed.mjs');
  }
  return argv[1];
}

async function main() {
  const modulePath = seedPath(process.argv.slice(2));
  const fullAccessToken = process.env.IKPK_ORGANIZATION_SEED_FULL_ACCESS_TOKEN;
  const privateDirectory = process.env.IKPK_PRIVATE_DOCUMENTS_ROOT;
  if (!fullAccessToken) throw new Error('IKPK_ORGANIZATION_SEED_FULL_ACCESS_TOKEN is required');
  if (!privateDirectory || !privateDirectory.startsWith('/')) throw new Error('IKPK_PRIVATE_DOCUMENTS_ROOT must be an explicit absolute path');
  if (process.env.NODE_ENV === 'production' || process.env.DATABASE_CLIENT !== 'sqlite'
      || !process.env.DATABASE_FILENAME?.startsWith('/')) {
    throw new Error('organization seed CLI requires a non-production local SQLite database with an explicit absolute filename');
  }

  const cmsRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const require = createRequire(import.meta.url);
  const { createStrapi } = require('@strapi/strapi');
  const previousDirectory = process.cwd();
  process.chdir(cmsRoot);
  let app;
  try {
    app = createStrapi({ appDir: cmsRoot, distDir: resolve(cmsRoot, 'dist') });
    await app.load();
    const result = await applyOrganizationContentSeedFromModule(modulePath, {
      strapi: app,
      fullAccessToken,
      privateDirectory,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    if (app) await app.destroy();
    process.chdir(previousDirectory);
  }
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
