import { AsyncLocalStorage } from 'node:async_hooks';
import { SCHEDULE_ENTRY_UID, SEMINAR_UID } from './rules.js';

const unlinkedOnly = new AsyncLocalStorage<boolean>();
const visibleTeachersOnly = new AsyncLocalStorage<{ excludedDocumentIds: string[] }>();
const skipVisibleTeacherFilter = new AsyncLocalStorage<boolean>();

function restrictToUnlinked(event) {
  if (unlinkedOnly.getStore() !== true) return;
  const params = event.params ?? {};
  event.params = params;
  const clause = { seminar: { $null: true } };
  params.where = params.where ? { $and: [params.where, clause] } : clause;
}

function restrictToVisibleTeachers(event) {
  const restriction = visibleTeachersOnly.getStore();
  if (!restriction || skipVisibleTeacherFilter.getStore() === true) return;
  const params = event.params ?? {};
  event.params = params;
  const clauses: Record<string, unknown>[] = [{ $or: [
    { hidden_from_listings: { $eq: false } },
    { hidden_from_listings: { $null: true } },
  ] }];
  if (restriction.excludedDocumentIds.length > 0) {
    clauses.push({ documentId: { $notIn: restriction.excludedDocumentIds } });
  }
  if (params.where) clauses.unshift(params.where);
  params.where = clauses.length === 1 ? clauses[0] : { $and: clauses };
}

/** Список выбора в карточке семинара показывает только проведения без семинара. */
export function registerUnlinkedEntryList(strapi) {
  const relations = strapi.plugin('content-manager').controller('relations');
  const original = relations.findAvailable.bind(relations);
  const originalExisting = relations.findExisting.bind(relations);
  relations.findAvailable = async (ctx) => {
    const model = ctx.params?.model;
    const targetField = ctx.params?.targetField;
    if (model === SEMINAR_UID && targetField === 'schedule_entries') {
      return unlinkedOnly.run(true, () => original(ctx));
    }
    if ([SEMINAR_UID, SCHEDULE_ENTRY_UID].includes(model) && targetField === 'teachers') {
      const publishedHidden = await skipVisibleTeacherFilter.run(true, () =>
        strapi.db.query('api::teacher.teacher').findMany({
          where: { hidden_from_listings: true, publishedAt: { $notNull: true } },
          select: ['documentId'],
        }));
      const excludedDocumentIds = [...new Set<string>(publishedHidden.map((teacher) => teacher.documentId).filter(Boolean))];
      return visibleTeachersOnly.run({ excludedDocumentIds }, () => original(ctx));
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
    const [configuration, drafts, published] = await Promise.all([
      strapi.plugin('content-manager').service('content-types').findConfiguration(strapi.contentType(model)),
      strapi.db.query('api::teacher.teacher').findMany({
        where: { documentId: { $in: documentIds }, publishedAt: { $null: true } },
        select: ['documentId', 'hidden_from_listings'],
      }),
      strapi.db.query('api::teacher.teacher').findMany({
        where: { documentId: { $in: documentIds }, publishedAt: { $notNull: true } },
        select: ['documentId', 'hidden_from_listings'],
      }),
    ]);
    const mainField = configuration.metadatas?.[targetField]?.edit?.mainField || 'name';
    const hiddenById = new Map();
    for (const teacher of [...drafts, ...published]) {
      if (teacher.hidden_from_listings === true) hiddenById.set(teacher.documentId, true);
      else if (!hiddenById.has(teacher.documentId)) hiddenById.set(teacher.documentId, false);
    }
    ctx.body.results = rows.map((row) => ({
      ...row,
      hidden_from_listings: hiddenById.get(row.documentId) ?? false,
      ...(hiddenById.get(row.documentId) === true && typeof row[mainField] === 'string'
        ? { [mainField]: `${row[mainField]} (скрыт из списков; ранее назначен)` }
        : {}),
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
