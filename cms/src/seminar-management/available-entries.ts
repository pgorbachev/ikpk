import { AsyncLocalStorage } from 'node:async_hooks';
import { SCHEDULE_ENTRY_UID, SEMINAR_UID } from './rules.js';

const unlinkedOnly = new AsyncLocalStorage();
const visibleTeachersOnly = new AsyncLocalStorage();

function restrictToUnlinked(event) {
  if (unlinkedOnly.getStore() !== true) return;
  const params = event.params ?? {};
  event.params = params;
  const clause = { seminar: { $null: true } };
  params.where = params.where ? { $and: [params.where, clause] } : clause;
}

function restrictToVisibleTeachers(event) {
  if (visibleTeachersOnly.getStore() !== true) return;
  const params = event.params ?? {};
  event.params = params;
  const clause = { hidden_from_listings: { $ne: true } };
  params.where = params.where ? { $and: [params.where, clause] } : clause;
}

/** Список выбора в карточке семинара показывает только проведения без семинара. */
export function registerUnlinkedEntryList(strapi) {
  const relations = strapi.plugin('content-manager').controller('relations');
  const original = relations.findAvailable.bind(relations);
  const originalExisting = relations.findExisting.bind(relations);
  relations.findAvailable = (ctx) => {
    const model = ctx.params?.model;
    const targetField = ctx.params?.targetField;
    if (model === SEMINAR_UID && targetField === 'schedule_entries') {
      return unlinkedOnly.run(true, () => original(ctx));
    }
    if ([SEMINAR_UID, SCHEDULE_ENTRY_UID].includes(model) && targetField === 'teachers') {
      return visibleTeachersOnly.run(true, () => original(ctx));
    }
    return original(ctx);
  };
  relations.findExisting = async (ctx) => {
    await originalExisting(ctx);
    const model = ctx.params?.model;
    const targetField = ctx.params?.targetField;
    if (![SEMINAR_UID, SCHEDULE_ENTRY_UID].includes(model) || targetField !== 'teachers') return;
    const rows = ctx.body?.results;
    if (!Array.isArray(rows) || rows.length === 0) return;
    const documentIds = [...new Set(rows.map((row) => row.documentId).filter(Boolean))];
    if (documentIds.length === 0) return;
    const teachers = await strapi.db.query('api::teacher.teacher').findMany({
      where: { documentId: { $in: documentIds }, publishedAt: { $null: true } },
      select: ['documentId', 'hidden_from_listings'],
    });
    const hiddenById = new Map(teachers.map((teacher) => [teacher.documentId, teacher.hidden_from_listings === true]));
    ctx.body.results = rows.map((row) => ({
      ...row,
      hidden_from_listings: hiddenById.get(row.documentId) ?? false,
    }));
  };

  strapi.db.lifecycles.subscribe({
    models: [SCHEDULE_ENTRY_UID],
    beforeFindMany: restrictToUnlinked,
    beforeCount: restrictToUnlinked,
  });

  strapi.db.lifecycles.subscribe({
    models: ['api::teacher.teacher'],
    beforeFindMany: restrictToVisibleTeachers,
    beforeCount: restrictToVisibleTeachers,
  });
}
