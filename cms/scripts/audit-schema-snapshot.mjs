import { createHash } from 'node:crypto';

const ALLOWED = new Map([
  ['components_shared_seos.og_title', {
    table: 'components_shared_seos', name: 'og_title', sqlType: /^varchar\s*\(\s*255\s*\)$/i,
    expected: { name: 'og_title', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false },
  }],
  ['components_shared_seos.og_description', {
    table: 'components_shared_seos', name: 'og_description', sqlType: /^text$/i,
    expected: { name: 'og_description', type: 'text', args: ['longtext'], defaultTo: null, notNullable: false, unsigned: false },
  }],
  ...['center_phone', 'manager_phone'].map(name => [`pages.${name}`, {
    table: 'pages', name, sqlType: /^varchar\s*\(\s*255\s*\)$/i,
    expected: { name, type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false },
  }]),
  ['pages.student_document_form_url', {
    table: 'pages', name: 'student_document_form_url', sqlType: /^varchar\s*\(\s*255\s*\)$/i,
    expected: { name: 'student_document_form_url', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false },
  }],
  ...[
    ['organization_seed_sha_256', /^varchar\s*\(\s*255\s*\)$/i, 'string', []],
    ['privacy_seed_sha_256', /^varchar\s*\(\s*255\s*\)$/i, 'string', []],
    ['organization_anchor_history', /^json$/i, 'jsonb', []],
    ['show_privacy_previous_edition', /^boolean$/i, 'boolean', []],
    ['seller_name', /^varchar\s*\(\s*255\s*\)$/i, 'string', []],
    ['seller_inn', /^varchar\s*\(\s*255\s*\)$/i, 'string', []],
    ['seller_ogrnip', /^varchar\s*\(\s*255\s*\)$/i, 'string', []],
  ].map(([name, sqlType, type, args]) => [`pages.${name}`, {
    table: 'pages', name, sqlType,
    expected: { name, type, args, defaultTo: null, notNullable: false, unsigned: false },
  }]),
  ['promotions.type', {
    table: 'promotions', name: 'type', sqlType: /^varchar\s*\(\s*255\s*\)$/i,
    expected: { name: 'type', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false },
  }],
  ...['start_time', 'time_zone', 'start_time_offset'].map(name => [`schedule_entries.${name}`, {
    table: 'schedule_entries', name, sqlType: /^varchar\s*\(\s*255\s*\)$/i, occurrence: true,
    expected: { name, type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false },
  }]),
  ['schedule_entries.is_event_collection', {
    table: 'schedule_entries', name: 'is_event_collection', sqlType: /^boolean$/i,
    expected: { name: 'is_event_collection', type: 'boolean', args: [], defaultTo: null, notNullable: false, unsigned: false },
  }],
  ['course_groups.editor_label', {
    table: 'course_groups', name: 'editor_label', sqlType: /^varchar\s*\(\s*255\s*\)$/i,
    expected: { name: 'editor_label', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false },
  }],
  ['teachers.hidden_from_listings', {
    table: 'teachers', name: 'hidden_from_listings', sqlType: /^boolean$/i,
    expected: { name: 'hidden_from_listings', type: 'boolean', args: [], defaultTo: null, notNullable: false, unsigned: false },
  }],
]);

// Only a version-bound caller may populate expectedColumns for these 5.65 fields.
for (const [table, columns] of Object.entries({
  strapi_ai_metadata_jobs: { heartbeat_at_ms: ['bigInteger', /^bigint$/i] },
  strapi_history_versions: Object.fromEntries(['source', 'author_type', 'author_model', 'author_id'].map(name => [name, ['string', /^varchar\s*\(\s*255\s*\)$/i]])),
  strapi_release_actions: { outcome: ['string', /^varchar\s*\(\s*255\s*\)$/i], reason: ['jsonb', /^json$/i] },
  strapi_releases: { release_condition: ['string', /^varchar\s*\(\s*255\s*\)$/i], total_published_entries: ['integer', /^integer$/i], total_unpublished_entries: ['integer', /^integer$/i], total_skipped_entries: ['integer', /^integer$/i], failure_reason: ['string', /^varchar\s*\(\s*255\s*\)$/i] },
  strapi_webhooks: { content_type_events: ['jsonb', /^json$/i] },
})) for (const [name, [type, sqlType]] of Object.entries(columns)) ALLOWED.set(`${table}.${name}`, {
  table, name, sqlType, expected: { name, type, args: [], defaultTo: null, notNullable: false, unsigned: false },
});
const STRAPI_565_TABLE_SNAPSHOT_HASHES = new Map([
  ['strapi_audit_logs', 'b366a41daa79299713313460c0a996eae18b15dd766e1926c64a845b93557941'], // gitleaks:allow - public schema checksum, not a credential
  ['strapi_audit_logs_user_lnk', 'ff7252a9f6f23f72f23d35caa4fc822aa20e01e8135786d2f0b21f939a6e4c1b'], // gitleaks:allow - public schema checksum, not a credential
]);

const json = (value) => JSON.stringify(value);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
const fail = (message) => { throw new Error(`schema snapshot ${message}`); };

function parseRow(row, label) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) fail(`${label} row is invalid`);
  if (typeof row.schema !== 'string') fail(`${label} schema is not serialized JSON`);
  let schema;
  try { schema = JSON.parse(row.schema); } catch { fail(`${label} schema JSON is invalid`); }
  if (!schema || typeof schema !== 'object' || Array.isArray(schema) || !Array.isArray(schema.tables)) {
    fail(`${label} schema does not contain a tables array`);
  }
  if (typeof row.hash !== 'string' || !/^[a-f0-9]{64}$/.test(row.hash)) fail(`${label} stored hash is invalid`);
  const sortedSchema = { ...schema, tables: [...schema.tables].sort((a, b) => String(a?.name).localeCompare(String(b?.name))) };
  const computed = sha256(json(sortedSchema));
  if (computed !== row.hash) fail(`${label} stored hash does not match its schema JSON`);
  return { row, schema, sortedSchema };
}

function columnEntries(table) {
  if (Array.isArray(table.columns)) return table.columns.map((column) => [column?.name, column]);
  if (table.columns && typeof table.columns === 'object') return Object.entries(table.columns);
  fail(`table ${String(table.name)} has no columns collection`);
}

function tablesByName(schema, label) {
  const map = new Map();
  for (const table of schema.tables) {
    if (!table || typeof table.name !== 'string' || map.has(table.name)) fail(`${label} table names are invalid or duplicated`);
    map.set(table.name, table);
  }
  return map;
}

function columnsByName(table, label) {
  const map = new Map();
  for (const [key, column] of columnEntries(table)) {
    const name = column?.name ?? key;
    if (typeof name !== 'string' || map.has(name)) fail(`${label} column names are invalid or duplicated`);
    map.set(name, column);
  }
  return map;
}

function withoutAllowedColumns(schema) {
  const copy = structuredClone(schema);
  for (const table of copy.tables) {
    if (Array.isArray(table.columns)) {
      table.columns = table.columns.filter((column) => !ALLOWED.has(`${table.name}.${column?.name}`));
    } else if (table.columns && typeof table.columns === 'object') {
      for (const columnName of Object.keys(table.columns)) {
        if (ALLOWED.has(`${table.name}.${columnName}`)) delete table.columns[columnName];
      }
    }
  }
  return { ...copy, tables: [...copy.tables].sort((a, b) => String(a?.name).localeCompare(String(b?.name))) };
}

function validateDefinition(key, definition, physicalColumns, expectedColumns) {
  const meta = ALLOWED.get(key);
  if (!meta || !expectedColumns || !Object.hasOwn(expectedColumns, key)) fail(`target expected column definition is missing for ${key}`);
  if (json(expectedColumns[key]) !== json(meta.expected) || json(definition) !== json(meta.expected)) {
    fail(`addition ${key} does not match the approved compiled target definition`);
  }

  const physical = physicalColumns?.[meta.table];
  if (!Array.isArray(physical)) fail(`physical PRAGMA metadata is missing for ${meta.table}`);
  const column = physical.find((item) => item?.name === meta.name);
  if (!column) fail(`physical PRAGMA metadata is missing ${key}`);
  if (!meta.sqlType.test(String(column.type ?? '').trim())) fail(`physical PRAGMA type does not match ${key}`);
  if (Number(column.notnull) !== 0 || Number(column.pk) !== 0 || column.defaultValue !== null) {
    fail(`physical PRAGMA null/default/key metadata does not match ${key}`);
  }
}

/**
 * Verifies that Strapi's current snapshot differs from its source only by the
 * approved additive fields, with valid Strapi storage hashes and matching
 * SQLite PRAGMA facts. It is deliberately synchronous and has no DB access.
 */
export function validateSchemaSnapshot({ sourceRows, candidateRows, actualColumns, expectedColumns, allowedAddedTables = [] }) {
  if (!Array.isArray(sourceRows) || sourceRows.length !== 1 || !Array.isArray(candidateRows) || candidateRows.length !== 1) {
    fail('must contain exactly one source row and one candidate row');
  }
  const source = parseRow(sourceRows[0], 'source');
  const candidate = parseRow(candidateRows[0], 'candidate');
  const sourceTables = tablesByName(source.schema, 'source');
  const candidateTables = tablesByName(candidate.schema, 'candidate');
  if (!Array.isArray(allowedAddedTables) || allowedAddedTables.some((name) => typeof name !== 'string')
      || new Set(allowedAddedTables).size !== allowedAddedTables.length) fail('added table allowlist is invalid');
  const addedTables = [...candidateTables.keys()].filter((name) => !sourceTables.has(name)).sort();
  const expectedAddedTables = [...allowedAddedTables].sort();
  if (json(addedTables) !== json(expectedAddedTables)
      || [...sourceTables.keys()].some((name) => !candidateTables.has(name))) {
    fail('table set changed');
  }

  for (const name of expectedAddedTables) {
    if (STRAPI_565_TABLE_SNAPSHOT_HASHES.has(name)
        && sha256(json(candidateTables.get(name))) !== STRAPI_565_TABLE_SNAPSHOT_HASHES.get(name)) {
      fail(`added table ${name} snapshot differs from the approved version`);
    }
  }
  const additions = [];
  for (const [tableName, candidateTable] of candidateTables) {
    const sourceTable = sourceTables.get(tableName);
    if (!sourceTable) continue;
    const before = columnsByName(sourceTable, `source ${tableName}`);
    const after = columnsByName(candidateTable, `candidate ${tableName}`);
    for (const [name, definition] of before) {
      if (!after.has(name)) fail(`existing column ${tableName}.${name} was removed`);
      if (json(definition) !== json(after.get(name))) fail(`existing column ${tableName}.${name} changed`);
    }
    for (const [name, definition] of after) {
      if (before.has(name)) continue;
      const key = `${tableName}.${name}`;
      if (!ALLOWED.has(key)) fail(`unexpected column addition ${key}`);
      validateDefinition(key, definition, actualColumns, expectedColumns);
      additions.push(key);
    }
  }
  const pending = [];
  for (const [key, meta] of ALLOWED) {
    const table = sourceTables.get(meta.table);
    if (!table || !Object.hasOwn(expectedColumns ?? {}, key)) continue;
    if (!columnsByName(table, `source ${meta.table}`).has(meta.name)) pending.push(key);
  }
  if (json(additions.sort()) !== json(pending.sort())) fail('does not contain exactly the approved column additions missing from the source');
  const withoutAddedTables = (schema) => ({
    ...schema,
    tables: schema.tables.filter((table) => !expectedAddedTables.includes(table.name)),
  });
  if (json(withoutAllowedColumns(withoutAddedTables(candidate.schema)))
      !== json(withoutAllowedColumns(withoutAddedTables(source.schema)))) {
    fail('non-column schema metadata changed, including indexes or foreign keys');
  }

  return { valid: true, addedColumns: additions, ...(addedTables.length ? { addedTables } : {}) };
}
