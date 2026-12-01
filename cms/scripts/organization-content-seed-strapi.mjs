import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { applyOrganizationContentSeed } from './organization-content-seed-writer.mjs';

const PAGE_UID = 'api::page.page';
const DOCUMENT_UID = 'api::site-document.site-document';
const VERSION_UID = 'api::site-document-version.site-document-version';
const REQUIRED_SCOPES = [
  `${PAGE_UID}.create`, `${PAGE_UID}.update`, `${PAGE_UID}.publish`,
  `${DOCUMENT_UID}.create`, `${DOCUMENT_UID}.update`, `${VERSION_UID}.create`,
];

function fail(message) {
  throw new Error(`organization seed Strapi adapter: ${message}`);
}

function pagePopulate() {
  return {
    seo: true,
    organization_sections: { populate: ['details', 'programs', 'documents'] },
    privacy_previous_edition: true,
  };
}

async function pageVersions(strapi, slug, status) {
  const found = await strapi.documents(PAGE_UID).findMany({
    filters: { slug },
    status,
    populate: pagePopulate(),
  });
  if (found.length > 1) fail(`more than one ${status} page has slug ${slug}`);
  return found[0] ?? null;
}

function relationId(value) {
  if (value && typeof value === 'object') return value.id ?? null;
  return value ?? null;
}

/** Use Strapi document-service versions and the DB's transaction context. */
export function createOrganizationSeedRepository(strapi) {
  if (!strapi?.documents || !strapi?.db?.query || typeof strapi.db.transaction !== 'function') {
    fail('a loaded Strapi application is required');
  }

  return {
    async transaction(operation) {
      return strapi.db.transaction(({ trx }) => operation(trx));
    },
    async getPage(slug) {
      const [draft, published] = await Promise.all([
        pageVersions(strapi, slug, 'draft'),
        pageVersions(strapi, slug, 'published'),
      ]);
      if (draft && published && draft.documentId !== published.documentId) {
        fail(`draft and published ${slug} pages have different document identities`);
      }
      const documentId = draft?.documentId ?? published?.documentId ?? null;
      return documentId ? { documentId, draft, published } : null;
    },
    async getDocument(migrationIdentity) {
      const row = await strapi.db.query(DOCUMENT_UID).findOne({
        where: { migration_identity: migrationIdentity },
        populate: ['active_version'],
      });
      return row ? { ...row, active_version: relationId(row.active_version) } : null;
    },
    async getVersions(documentId) {
      return strapi.db.query(VERSION_UID).findMany({
        where: { document: { id: documentId } },
        orderBy: { version_number: 'asc' },
      });
    },
    async createDocument(data) {
      return strapi.db.query(DOCUMENT_UID).create({ data });
    },
    async createVersion(documentId, data) {
      return strapi.db.query(VERSION_UID).create({ data: { ...data, document: documentId } });
    },
    async setActiveVersion(documentId, versionId) {
      await strapi.db.query(DOCUMENT_UID).update({
        where: { id: documentId },
        data: { active_version: versionId },
      });
    },
    async savePageState(slug, state, data) {
      const pages = strapi.documents(PAGE_UID);
      const current = await pageVersions(strapi, slug, state);
      const other = current ? null : await pageVersions(strapi, slug, state === 'draft' ? 'published' : 'draft');
      const documentId = current?.documentId ?? other?.documentId;
      if (documentId) {
        return pages.update({ documentId, status: state, data });
      }
      return pages.create({ status: state, data });
    },
  };
}

function privateFileStore() {
  const cmsRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const require = createRequire(import.meta.url);
  let implementation;
  try {
    implementation = require(join(cmsRoot, 'dist/src/api/site-document/private-files.js'));
  } catch (error) {
    fail(`compiled CMS private-file store is unavailable; build the CMS first (${error.message})`);
  }
  if (typeof implementation.storePrivatePdf !== 'function' || typeof implementation.removePrivatePdf !== 'function') {
    fail('compiled private-file store does not expose the established storage API');
  }
  return {
    store: implementation.storePrivatePdf,
    remove: implementation.removePrivatePdf,
  };
}

/**
 * Authenticate an explicit content API access key through Strapi's registered
 * middleware, then run writes in the resulting request context. This lets the
 * existing organization-page lifecycle recognize a real full-access token.
 */
async function withVerifiedFullAccessContext(strapi, accessKey, operation) {
  if (typeof accessKey !== 'string' || !accessKey.trim()) fail('an explicit full-access content API key is required');
  const auth = strapi.get('auth');
  const context = {
    state: {
      route: { info: { type: 'content-api' }, config: { auth: {} } },
    },
    request: { header: { authorization: `Bearer ${accessKey}` } },
    unauthorized(reason) {
      throw reason instanceof Error ? reason : new Error('content API authentication failed');
    },
  };
  await auth.authenticate(context, async () => undefined);
  const verified = context.state.auth;
  if (!context.state.isAuthenticated || verified?.strategy?.name !== 'content-api-token'
      || verified.credentials?.kind !== 'content-api' || verified.credentials?.type !== 'full-access') {
    fail('the supplied key did not authenticate as a full-access content API token');
  }
  await auth.verify(verified, { scope: REQUIRED_SCOPES });
  return strapi.requestContext.run(context, operation);
}

/** Apply one explicit normalized seed with the repository's private PDF vault. */
export async function applyOrganizationContentSeedToStrapi(seed, {
  strapi,
  fullAccessToken,
  privateDirectory,
  privateFiles,
  maxBytes,
  onApplied,
} = {}) {
  if (!strapi) fail('a loaded Strapi application is required');
  if (typeof privateDirectory !== 'string' || !privateDirectory) fail('an explicit private PDF directory is required');
  const repository = createOrganizationSeedRepository(strapi);
  const files = privateFiles ?? privateFileStore(strapi);
  return withVerifiedFullAccessContext(strapi, fullAccessToken, () => applyOrganizationContentSeed(seed, {
    repository,
    privateFiles: files,
    privateDirectory,
    ...(typeof onApplied === 'function' ? { onApplied } : {}),
    ...(maxBytes === undefined ? {} : { maxBytes }),
  }));
}

/** Use and remove a full-access key that exists only in the fenced candidate database. */
export async function applyOrganizationContentSeedWithTemporaryToken(seed, {
  strapi, privateDirectory, privateFiles, maxBytes, operationId, onApplied,
} = {}) {
  if (!strapi || typeof operationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]+$/.test(operationId)) {
    fail('a loaded candidate and stable operationId are required');
  }
  const tokens = strapi.service('admin::api-token');
  const token = await tokens.create({
    name: `ikpk-org-seed-${operationId}`,
    description: 'Short-lived key for one fenced organization seed migration',
    type: 'full-access',
    kind: 'content-api',
    lifespan: null,
  });
  if (!Number.isInteger(token?.id)) {
    fail('candidate Strapi did not create an identifiable temporary full-access token');
  }
  if (typeof token.accessKey !== 'string' || !token.accessKey) {
    await strapi.db.query('admin::api-token').delete({ where: { id: token.id } });
    fail('candidate Strapi did not return the temporary full-access key');
  }
  let result, applyError;
  try {
    result = await applyOrganizationContentSeedToStrapi(seed, {
      strapi, fullAccessToken: token.accessKey, privateDirectory, privateFiles, maxBytes, onApplied,
    });
  } catch (error) {
    applyError = error;
  }
  try { await strapi.db.query('admin::api-token').delete({ where: { id: token.id } }); }
  catch (cleanupError) {
    const failure = new AggregateError(applyError ? [applyError, cleanupError] : [cleanupError],
      'organization seed candidate token cleanup failed');
    failure.code = 'IKPK_ORGANIZATION_SEED_TOKEN_CLEANUP_FAILED';
    throw failure;
  }
  if (applyError) throw applyError;
  return result;
}

/** Resolve the requested module, then apply only its explicit default seed. */
export async function loadOrganizationSeedModule(seedModulePath) {
  if (typeof seedModulePath !== 'string' || !seedModulePath.startsWith('/')) {
    fail('seed module must be supplied as an absolute path');
  }
  const imported = await import(pathToFileURL(seedModulePath));
  const seed = imported.default ?? imported.seed;
  if (!seed || typeof seed !== 'object') fail('seed module must export one normalized seed object');
  return seed;
}

export async function applyOrganizationContentSeedFromModule(seedModulePath, options = {}) {
  return applyOrganizationContentSeedToStrapi(await loadOrganizationSeedModule(seedModulePath), options);
}
