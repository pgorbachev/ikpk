import assert from 'node:assert/strict';
import test from 'node:test';
import { registerUnlinkedEntryList } from './available-entries.ts';

const SEMINAR = 'api::seminar.seminar';

function fixture() {
  let lifecycle;
  const relations = {
    findAvailable: async (ctx) => {
      const event = { params: { where: ctx.request.query.filters ?? null } };
      lifecycle.beforeFindMany(event);
      return event.params.where;
    },
    findExisting: async (ctx) => {
      ctx.body = { results: [{ documentId: 'hidden-teacher', name: 'Скрытый преподаватель' }] };
    },
  };
  const strapi = {
    plugin: () => ({ controller: () => relations }),
    db: {
      lifecycles: { subscribe: (value) => { lifecycle = value; } },
      query: () => ({ findMany: async () => [{ documentId: 'hidden-teacher', hidden_from_listings: true }] }),
    },
  };
  registerUnlinkedEntryList(strapi as never);
  return relations;
}

test('teacher relation choices exclude hidden cards while existing hidden links remain marked and readable', async () => {
  const relations = fixture();
  const where = await relations.findAvailable({
    params: { model: SEMINAR, targetField: 'teachers' },
    request: { query: { filters: { trait: { $eq: 'teacher' } } } },
  });
  assert.deepEqual(where, { $and: [{ trait: { $eq: 'teacher' } }, { hidden_from_listings: { $ne: true } }] });

  const existing = { params: { model: SEMINAR, targetField: 'teachers' }, body: undefined };
  await relations.findExisting(existing);
  assert.equal(existing.body.results[0].hidden_from_listings, true);
});

test('unrelated relation selectors retain their original filtering', async () => {
  const relations = fixture();
  const where = await relations.findAvailable({
    params: { model: SEMINAR, targetField: 'course_group' },
    request: { query: { filters: { name: { $containsi: 'ИКПК' } } } },
  });
  assert.deepEqual(where, { name: { $containsi: 'ИКПК' } });
});
