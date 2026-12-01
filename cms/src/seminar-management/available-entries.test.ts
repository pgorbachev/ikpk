import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { registerUnlinkedEntryList } from './available-entries.ts';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

const SEMINAR = 'api::seminar.seminar';

function fixture({ teachers = [{ documentId: 'hidden-teacher', hidden_from_listings: true }], mainField = 'name' } = {}) {
  let lifecycle;
  const relations = {
    findAvailable: async (ctx) => {
      const event = { params: { where: ctx.request.query.filters ?? null } };
      lifecycle.beforeFindMany(event);
      return event.params.where;
    },
    findExisting: async (ctx) => {
      const hiddenDocumentId = teachers.find((teacher) => teacher.hidden_from_listings === true)?.documentId ?? 'hidden-teacher';
      ctx.body = { results: [
        { documentId: hiddenDocumentId, [mainField]: 'Скрытый преподаватель' },
        { documentId: 'visible-teacher', [mainField]: 'Видимый преподаватель' },
      ] };
    },
  };
  const strapi = {
    plugin: () => ({ controller: () => relations }),
    db: {
      lifecycles: { subscribe: (value) => { lifecycle = value; } },
      query: () => ({ findMany: async ({ where }) => teachers.filter((teacher) => {
        if (where.publishedAt?.$notNull) return Boolean(teacher.publishedAt);
        if (where.documentId?.$in) return where.documentId.$in.includes(teacher.documentId);
        return !teacher.publishedAt;
      }) }),
    },
    contentType: (uid) => ({ uid }),
  };
  strapi.plugin = () => ({
    controller: () => relations,
    service: () => ({ findConfiguration: async () => ({ metadatas: { teachers: { edit: { mainField } } } }) }),
  });
  registerUnlinkedEntryList(strapi as never);
  return relations;
}

test('teacher relation choices exclude hidden cards while existing hidden links remain marked and readable', async () => {
  const relations = fixture();
  const where = await relations.findAvailable({
    params: { model: SEMINAR, targetField: 'teachers' },
    request: { query: { filters: { trait: { $eq: 'teacher' } } } },
  });
  assert.deepEqual(where, { $and: [{ trait: { $eq: 'teacher' } }, { $or: [
    { hidden_from_listings: { $eq: false } },
    { hidden_from_listings: { $null: true } },
  ] }] });

  const existing = { params: { model: SEMINAR, targetField: 'teachers' }, body: undefined };
  await relations.findExisting(existing);
  assert.equal(existing.body.results[0].hidden_from_listings, true);
  assert.equal(existing.body.results[0].name, 'Скрытый преподаватель (скрыт из списков; ранее назначен)');
  assert.equal(existing.body.results[1].name, 'Видимый преподаватель');
});

test('legacy NULL remains available, but either hidden document version excludes its canonical teacher', async () => {
  const relations = fixture({ teachers: [
    { documentId: 'legacy-null', hidden_from_listings: null },
    { documentId: 'draft-hidden', hidden_from_listings: true },
    { documentId: 'published-hidden', hidden_from_listings: false, publishedAt: '2026-01-01' },
  ] });
  const where = await relations.findAvailable({
    params: { model: SEMINAR, targetField: 'teachers' },
    request: { query: { filters: {} } },
  });
  assert.deepEqual(where, { $and: [{}, { $or: [
    { hidden_from_listings: { $eq: false } },
    { hidden_from_listings: { $null: true } },
  ] }, { documentId: { $notIn: ['published-hidden'] } }] });
});

test('the visibility filter selects a legacy NULL row in SQLite', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE teachers (document_id TEXT, hidden_from_listings BOOLEAN)');
  const insert = db.prepare('INSERT INTO teachers VALUES (?, ?)');
  insert.run('legacy-null', null);
  insert.run('visible', 0);
  insert.run('hidden', 1);
  const rows = db.prepare('SELECT document_id FROM teachers WHERE hidden_from_listings = ? OR hidden_from_listings IS NULL ORDER BY document_id').all(0);
  assert.deepEqual(rows.map((row) => row.document_id), ['legacy-null', 'visible']);
  db.close();
});

test('existing hidden teacher uses the relation configured mainField and checks published state too', async () => {
  const relations = fixture({
    mainField: 'title',
    teachers: [{ documentId: 'published-hidden', hidden_from_listings: true, publishedAt: '2026-01-01' }],
  });
  const existing = { params: { model: SEMINAR, targetField: 'teachers' }, body: undefined };
  // The fake controller supplies the configured main-field value for the first row.
  await relations.findExisting(existing);
  assert.equal(existing.body.results[0].hidden_from_listings, true);
  assert.equal(existing.body.results[0].title, 'Скрытый преподаватель (скрыт из списков; ранее назначен)');
  assert.equal(existing.body.results[0].name, undefined);
});

test('unrelated relation selectors retain their original filtering', async () => {
  const relations = fixture();
  const where = await relations.findAvailable({
    params: { model: SEMINAR, targetField: 'course_group' },
    request: { query: { filters: { name: { $containsi: 'ИКПК' } } } },
  });
  assert.deepEqual(where, { name: { $containsi: 'ИКПК' } });
});
