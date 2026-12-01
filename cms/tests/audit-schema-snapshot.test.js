import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { validateSchemaSnapshot } from '../scripts/audit-schema-snapshot.mjs';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
function table(name, columns, extra = {}) { return { name, columns, indexes: [], foreignKeys: [], ...extra }; }
function snapshot(tables, marker = 'kept') {
  const schema = { version: 1, marker, tables };
  const ordered = [...tables].sort((a, b) => a.name.localeCompare(b.name));
  return { id: 2, time: 100, schema: JSON.stringify({ ...schema, tables: ordered }), hash: sha256(JSON.stringify({ ...schema, tables: ordered })) };
}
const sourceTables = () => [
  table('promotions', [{ name: 'id', type: 'increments', unsigned: true }, { name: 'name', type: 'string', nullable: false }], { indexes: [{ name: 'promotions_name_idx', columns: ['name'] }] }),
  table('schedule_entries', [{ name: 'id', type: 'increments', unsigned: true }, { name: 'name', type: 'string' }], { foreignKeys: [{ name: 'schedule_fk', columns: ['id'], referencedTable: 'entries' }] }),
  table('pages', [{ name: 'id', type: 'increments', unsigned: true }, { name: 'slug', type: 'string' }]),
];
const actualColumns = {
  promotions: [
    { name: 'id', type: 'INTEGER', notnull: 0, defaultValue: null, pk: 1 },
    { name: 'name', type: 'varchar(255)', notnull: 1, defaultValue: null, pk: 0 },
    { name: 'type', type: 'varchar(255)', notnull: 0, defaultValue: null, pk: 0 },
  ],
  schedule_entries: [
    { name: 'id', type: 'INTEGER', notnull: 0, defaultValue: null, pk: 1 },
    { name: 'name', type: 'varchar(255)', notnull: 0, defaultValue: null, pk: 0 },
    { name: 'is_event_collection', type: 'boolean', notnull: 0, defaultValue: null, pk: 0 },
  ],
  pages: [
    { name: 'id', type: 'INTEGER', notnull: 0, defaultValue: null, pk: 1 },
    { name: 'slug', type: 'varchar(255)', notnull: 0, defaultValue: null, pk: 0 },
    { name: 'center_phone', type: 'varchar(255)', notnull: 0, defaultValue: null, pk: 0 },
    { name: 'manager_phone', type: 'varchar(255)', notnull: 0, defaultValue: null, pk: 0 },
    { name: 'student_document_form_url', type: 'varchar(255)', notnull: 0, defaultValue: null, pk: 0 },
  ],
};
function candidateTables() {
  return [
    table('promotions', [...sourceTables()[0].columns, { name: 'type', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false }], { indexes: [{ name: 'promotions_name_idx', columns: ['name'] }] }),
    table('schedule_entries', [...sourceTables()[1].columns, { name: 'is_event_collection', type: 'boolean', args: [], defaultTo: null, notNullable: false, unsigned: false }], { foreignKeys: [{ name: 'schedule_fk', columns: ['id'], referencedTable: 'entries' }] }),
    table('pages', [...sourceTables()[2].columns,
      { name: 'center_phone', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false },
      { name: 'manager_phone', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false },
      { name: 'student_document_form_url', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false }]),
  ];
}
const expectedColumns = {
  'pages.center_phone': { name: 'center_phone', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false },
  'pages.manager_phone': { name: 'manager_phone', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false },
  'promotions.type': { name: 'type', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false },
  'schedule_entries.is_event_collection': { name: 'is_event_collection', type: 'boolean', args: [], defaultTo: null, notNullable: false, unsigned: false },
  'pages.student_document_form_url': { name: 'student_document_form_url', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false },
};

test('accepts only the approved Strapi 5 additive columns and verifies stored hashes', () => {
  const sourceRows = [snapshot(sourceTables())];
  const candidateRows = [snapshot(candidateTables())];
  assert.deepEqual(validateSchemaSnapshot({ sourceRows, candidateRows, actualColumns, expectedColumns }), {
    valid: true,
    addedColumns: ['pages.center_phone', 'pages.manager_phone', 'pages.student_document_form_url', 'promotions.type', 'schedule_entries.is_event_collection'],
  });
});

test('rejects a change to an existing column, index, or foreign key', () => {
  for (const mutate of [
    (tables) => { tables[0].columns[1].nullable = true; },
    (tables) => { tables[0].indexes[0].columns = ['id']; },
    (tables) => { tables[1].foreignKeys[0].referencedTable = 'other'; },
  ]) {
    const changed = candidateTables();
    mutate(changed);
    assert.throws(() => validateSchemaSnapshot({ sourceRows: [snapshot(sourceTables())], candidateRows: [snapshot(changed)], actualColumns, expectedColumns }), /schema|column|index|foreign/i);
  }
});

test('accepts editor_label when the earlier additive columns are already in the source', () => {
  const previous = sourceTables();
  previous[0].columns.push({ name: 'type', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false });
  previous[1].columns.push({ name: 'is_event_collection', type: 'boolean', args: [], defaultTo: null, notNullable: false, unsigned: false });
  previous[2].columns.push(...Object.values(expectedColumns).filter(column => column.name.startsWith('center_phone')
    || column.name.startsWith('manager_phone') || column.name === 'student_document_form_url'));
  previous.push(table('course_groups', [{ name: 'id', type: 'increments', unsigned: true }, { name: 'name', type: 'string' }]));
  const next = structuredClone(previous);
  next.find(({ name }) => name === 'course_groups').columns.push({ name: 'editor_label', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false });
  const physical = structuredClone(actualColumns);
  physical.course_groups = [
    { name: 'id', type: 'INTEGER', notnull: 0, defaultValue: null, pk: 1 },
    { name: 'name', type: 'varchar(255)', notnull: 0, defaultValue: null, pk: 0 },
    { name: 'editor_label', type: 'varchar(255)', notnull: 0, defaultValue: null, pk: 0 },
  ];
  const columns = {
    ...expectedColumns,
    'course_groups.editor_label': { name: 'editor_label', type: 'string', args: [], defaultTo: null, notNullable: false, unsigned: false },
  };
  assert.deepEqual(validateSchemaSnapshot({ sourceRows: [snapshot(previous)], candidateRows: [snapshot(next)], actualColumns: physical, expectedColumns: columns }), {
    valid: true,
    addedColumns: ['course_groups.editor_label'],
  });
});

test('rejects unexpected additions, incorrect physical metadata, and invalid stored hashes', () => {
  const unexpected = candidateTables();
  unexpected[0].columns.push({ name: 'extra', type: 'string' });
  assert.throws(() => validateSchemaSnapshot({ sourceRows: [snapshot(sourceTables())], candidateRows: [snapshot(unexpected)], actualColumns, expectedColumns }), /addition|column|schema/i);

  const wrongPhysical = structuredClone(actualColumns);
  wrongPhysical.promotions.find(({ name }) => name === 'type').notnull = 1;
  assert.throws(() => validateSchemaSnapshot({ sourceRows: [snapshot(sourceTables())], candidateRows: [snapshot(candidateTables())], actualColumns: wrongPhysical, expectedColumns }), /physical|PRAGMA|column/i);

  const invalidHash = { ...snapshot(candidateTables()), hash: '0'.repeat(64) };
  assert.throws(() => validateSchemaSnapshot({ sourceRows: [snapshot(sourceTables())], candidateRows: [invalidHash], actualColumns, expectedColumns }), /hash/i);
});

test('accepts only the exactly named seed successor tables while preserving the existing snapshot', () => {
  const addedNames = ['site_document_versions', 'site_documents'];
  const source = sourceTables();
  const candidate = candidateTables();
  candidate.push(table('site_documents', [{ name: 'id', type: 'increments', unsigned: true }]));
  candidate.push(table('site_document_versions', [{ name: 'id', type: 'increments', unsigned: true }]));
  assert.deepEqual(validateSchemaSnapshot({
    sourceRows: [snapshot(source)], candidateRows: [snapshot(candidate)], actualColumns, expectedColumns,
    allowedAddedTables: addedNames,
  }), {
    valid: true,
    addedColumns: ['pages.center_phone', 'pages.manager_phone', 'pages.student_document_form_url', 'promotions.type', 'schedule_entries.is_event_collection'],
    addedTables: addedNames,
  });

  const unexpected = structuredClone(candidate);
  unexpected.push(table('unreviewed_table', [{ name: 'id', type: 'increments', unsigned: true }]));
  assert.throws(() => validateSchemaSnapshot({
    sourceRows: [snapshot(source)], candidateRows: [snapshot(unexpected)], actualColumns, expectedColumns,
    allowedAddedTables: addedNames,
  }), /table set|added table/i);
});
