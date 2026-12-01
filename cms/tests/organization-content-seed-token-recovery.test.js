import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyOrganizationContentSeedWithTemporaryToken,
  cleanupOrganizationSeedTemporaryToken,
  organizationSeedTemporaryTokenIdentity,
} from '../scripts/organization-content-seed-strapi.mjs';

const binding = {
  operationId: 'org-seed-token-test',
  seedManifestSha256: 'a'.repeat(64),
  seedSha256: 'b'.repeat(64),
};

function admittedToken(identity, id) {
  return { id, name: identity.tokenName, description: identity.tokenDescription,
    type: 'full-access', kind: 'content-api', lifespan: null };
}

test('a same-name candidate token collision is preserved and blocks token creation', async () => {
  const identity = organizationSeedTemporaryTokenIdentity(binding);
  const collision = { id: 8, name: identity.tokenName, description: 'unrelated preexisting token', type: 'full-access' };
  const deleted = [];
  let created = false, reserved = false;
  const strapi = {
    db: { query() { return {
      async findMany() { return [collision]; },
      async delete({ where }) { deleted.push(where.id); },
    }; } },
    service() { created = true; return { async create() { throw new Error('must not create'); } }; },
  };
  await assert.rejects(() => applyOrganizationContentSeedWithTemporaryToken({}, {
    ...binding, strapi, privateDirectory: '/unused', onTokenIntent: () => { reserved = true; },
  }), /already exists/);
  assert.equal(created, false);
  assert.equal(reserved, false);
  assert.deepEqual(deleted, []);
});

test('cleanup deletes only the exact reserved token and preserves a name collision', async () => {
  const identity = organizationSeedTemporaryTokenIdentity(binding);
  const owned = admittedToken(identity, 11);
  const collision = { id: 12, name: identity.tokenName, description: 'different token', type: 'full-access' };
  const rows = [owned, collision];
  const deleted = [];
  const strapi = { db: { query() { return {
    async findMany({ where }) { return rows.filter((row) => Object.entries(where).every(([key, value]) => row[key] === value)); },
    async delete({ where }) { deleted.push(where.id); },
  }; } } };
  await cleanupOrganizationSeedTemporaryToken(strapi, { version: 1, ...identity, tokenId: owned.id });
  assert.deepEqual(deleted, [11]);
  assert.equal(rows.includes(collision), true);
});

test('cleanup refuses ambiguous uncommitted name matches without deleting either token', async () => {
  const identity = organizationSeedTemporaryTokenIdentity(binding);
  const rows = [admittedToken(identity, 11), admittedToken(identity, 12)];
  let deletes = 0;
  const strapi = { db: { query() { return {
    async findMany() { return rows; },
    async delete() { deletes += 1; },
  }; } } };
  await assert.rejects(() => cleanupOrganizationSeedTemporaryToken(strapi,
    { version: 1, ...identity, tokenId: null }), /multiple candidate tokens/);
  assert.equal(deletes, 0);
});
