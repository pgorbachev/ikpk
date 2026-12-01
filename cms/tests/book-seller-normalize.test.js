import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const Database = createRequire(import.meta.url)('better-sqlite3');
const { deriveBookSellerNormalization } = await import('../scripts/audit-data-migration.mjs');
