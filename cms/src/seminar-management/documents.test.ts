import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerSeminarDocuments } from './documents';
import { SCHEDULE_ENTRY_UID } from './rules.js';

type Context = {
  uid: string;
  action: string;
  params: {
    documentId?: string;
    status?: string;
    data?: Record<string, unknown>;
  };
};
type Middleware = (context: Context, next: () => Promise<unknown>) => Promise<unknown>;

const SEMINAR_UID = 'api::seminar.seminar';
const TEACHER_UID = 'api::teacher.teacher';
const documentId = 'seminar-draft';
const anchors = { intro: ['section-intro'], documents: ['section-documents'] };

function makeStrapi({ trustedImport = false, draft = {}, entries = [], publishedEntries = [], publishedSeminar = null, teacherRows = [], teacherDraft = null, publishedTeacher = null }: { trustedImport?: boolean; draft?: Record<string, unknown>; entries?: Record<string, unknown>[]; publishedEntries?: Record<string, unknown>[]; publishedSeminar?: Record<string, unknown> | null; teacherRows?: Record<string, unknown>[]; teacherDraft?: Record<string, unknown> | null; publishedTeacher?: Record<string, unknown> | null } = {}) {
  let middleware!: Middleware;
  const current = {
    id: 1,
    documentId,
    publishedAt: null,
    name: 'Семинар',
    slug: 'seminar',
    content_format: 'structured',
    content_section_anchors: anchors,
    full_text: null,
    duration: '24 часа',
    course_group: { documentId: 'program' },
    teachers: [],
    ...draft,
  };
  const strapi = {
    requestContext: {
      get: () => trustedImport
        ? { state: { auth: { strategy: { name: 'content-api-token' }, credentials: { type: 'full-access' } } } }
        : { state: { auth: { strategy: { name: 'admin' }, credentials: { type: 'full-access' } } } },
    },
    documents: {
      use: (value: Middleware) => { middleware = value; },
    },
    db: {
      transaction: async (callback: () => Promise<unknown>) => callback(),
      query(uid: string) {
        return {
          async findOne({ where }: { where: Record<string, unknown> }) {
            if (uid === SCHEDULE_ENTRY_UID && where.documentId) {
              if (where.publishedAt?.$notNull) return publishedEntries.find((entry) => entry.documentId === where.documentId) ?? null;
              return entries.find((entry) => entry.documentId === where.documentId) ?? null;
            }
            if (uid === SEMINAR_UID && where.documentId === documentId) {
              if (where.publishedAt?.$notNull) return publishedSeminar;
              return current;
            }
            if (uid === TEACHER_UID && where.documentId) {
              if (where.publishedAt?.$notNull) return publishedTeacher;
              return teacherDraft;
            }
            if (uid === SEMINAR_UID && where.slug) return null;
            if (uid === 'api::course-group.course-group' && where.documentId === 'program') {
              return { documentId: 'program', publishedAt: '2026-01-01', legacy_id: 'program', institute: { documentId: 'institute' } };
            }
            if (uid === 'api::institute.institute' && where.documentId === 'institute') {
              return { documentId: 'institute', publishedAt: '2026-01-01', legacy_id: 'institute' };
            }
            return null;
          },
          async findMany() {
            if (uid === TEACHER_UID) return teacherRows;
            return [];
          },
        };
      },
    },
    plugin: () => ({ service: () => ({ generateUIDField: async () => 'generated' }) }),
  };
  registerSeminarDocuments(strapi as never);
  return {
    current,
    run(context: Context, next: () => Promise<unknown> = async () => 'saved') {
      let nextCalled = false;
      return middleware(context, async () => { nextCalled = true; return next(); })
        .then((result) => ({ result, nextCalled }));
    },
  };
}

test('draft rich-text update accepts unchanged migration fields in a full-form payload', async () => {
  const { run } = makeStrapi();
  const context: Context = {
    uid: SEMINAR_UID,
    action: 'update',
    params: {
      documentId,
      status: 'draft',
      data: {
        description: '<p>Изменённый текст</p>',
        content_format: 'structured',
        // Same JSON object with a different property insertion order.
        content_section_anchors: { documents: ['section-documents'], intro: ['section-intro'] },
      },
    },
  };
  const result = await run(context);
  assert.equal(result.result, 'saved');
  assert.equal(result.nextCalled, true);
  assert.equal(context.params.data?.description, '<p>Изменённый текст</p>');
  assert.equal(Object.hasOwn(context.params.data ?? {}, 'content_format'), false);
  assert.equal(Object.hasOwn(context.params.data ?? {}, 'content_section_anchors'), false,
    'unchanged protected fields are not sent to persistence');
});

test('a direct new assignment of a published-only hidden teacher is rejected by the CMS middleware', async () => {
  const { run } = makeStrapi({
    draft: {
      teachers: [
        { documentId: 'visible-teacher', hidden_from_listings: false },
        { documentId: 'hidden-teacher', hidden_from_listings: true },
      ],
    },
    teacherRows: [{ documentId: 'hidden-teacher', hidden_from_listings: true, publishedAt: '2026-01-01' }],
  });

  await assert.rejects(() => run({
    uid: SCHEDULE_ENTRY_UID,
    action: 'create',
    params: {
      status: 'draft',
      data: {
        seminar: { documentId },
        teachers: [{ documentId: 'hidden-teacher' }],
      },
    },
  }), /скрыт|назнач|преподав/i);
});

test('automatic occurrence teacher selection cannot choose a hidden-only seminar teacher', async () => {
  const { run } = makeStrapi({
    draft: { teachers: [{ documentId: 'hidden-teacher', hidden_from_listings: true }] },
    teacherRows: [{ documentId: 'hidden-teacher', hidden_from_listings: true }],
  });
  const context: Context = {
    uid: SCHEDULE_ENTRY_UID,
    action: 'create',
    params: { status: 'draft', data: { seminar: { documentId } } },
  };
  await run(context);
  assert.equal(Object.hasOwn(context.params.data ?? {}, 'teachers'), false,
    'hidden-only roster must not be copied into an implicit teacher selection');
});

test('a pending unhide draft cannot be used for automatic teacher selection', async () => {
  const { run } = makeStrapi({
    draft: { teachers: [{ documentId: 'teacher-doc', hidden_from_listings: false }] },
    teacherRows: [
      { documentId: 'teacher-doc', hidden_from_listings: false },
      { documentId: 'teacher-doc', hidden_from_listings: true, publishedAt: '2026-01-01' },
    ],
  });
  const context: Context = {
    uid: SCHEDULE_ENTRY_UID,
    action: 'create',
    params: { status: 'draft', data: { seminar: { documentId } } },
  };
  await run(context);
  assert.equal(Object.hasOwn(context.params.data ?? {}, 'teachers'), false);
});

test('a legacy occurrence cannot acquire a hidden teacher through a draft edit', async () => {
  const { run } = makeStrapi({
    entries: [{ documentId: 'detached-draft', seminar: { documentId }, teachers: [] }],
    teacherRows: [{ documentId: 'hidden-teacher', hidden_from_listings: true }],
  });
  await assert.rejects(() => run({
    uid: SCHEDULE_ENTRY_UID,
    action: 'update',
    params: {
      documentId: 'detached-draft', status: 'draft',
      data: { teachers: [{ documentId: 'hidden-teacher' }] },
    },
  }), /Скрытого преподавателя нельзя назначить заново/);
});

test('inverse teacher.seminars cannot add a seminar to a hidden teacher, but removal and unrelated edits remain allowed', async () => {
  const options = {
    teacherDraft: { documentId: 'teacher-doc', hidden_from_listings: true, seminars: [{ documentId: 'seminar-old' }] },
    publishedTeacher: { documentId: 'teacher-doc', hidden_from_listings: true, seminars: [{ documentId: 'seminar-old' }] },
  };
  const blocked = makeStrapi(options);
  await assert.rejects(() => blocked.run({
    uid: TEACHER_UID,
    action: 'update',
    params: { documentId: 'teacher-doc', data: { seminars: { connect: [{ documentId: 'seminar-new' }] } } },
  }), /Скрытой карточке нельзя назначать новые семинары/);

  const unrelated = makeStrapi(options);
  const independent = await unrelated.run({
    uid: TEACHER_UID,
    action: 'update',
    params: { documentId: 'teacher-doc', data: { name: 'Новое имя' } },
  });
  assert.equal(independent.result, 'saved');

  const removal = makeStrapi(options);
  const result = await removal.run({
    uid: TEACHER_UID,
    action: 'update',
    params: { documentId: 'teacher-doc', data: { seminars: { disconnect: [{ documentId: 'seminar-old' }] } } },
  });
  assert.equal(result.result, 'saved');
});

test('cloning a seminar cannot create a new assignment of a hidden teacher', async () => {
  const { run } = makeStrapi({
    draft: { teachers: [{ documentId: 'hidden-teacher', hidden_from_listings: true }] },
    teacherRows: [{ documentId: 'hidden-teacher', hidden_from_listings: true }],
  });
  await assert.rejects(() => run({ uid: SEMINAR_UID, action: 'clone', params: { documentId } }), /Скрытого преподавателя нельзя назначить заново/);
});

test('publishing a draft cannot introduce hidden teachers through an existing relation delta', async () => {
  const hidden = { documentId: 'hidden-teacher', hidden_from_listings: true };
  const entry = {
    id: 2,
    documentId: 'entry-doc',
    seminar: { documentId },
    teachers: [hidden],
    isFree: false,
  };
  const published = { ...entry, id: 3, teachers: [] };
  const { run } = makeStrapi({
    entries: [entry],
    publishedEntries: [published],
    publishedSeminar: { documentId, publishedAt: '2026-01-01', teachers: [] },
    teacherRows: [hidden],
  });
  await assert.rejects(() => run({
    uid: SCHEDULE_ENTRY_UID,
    action: 'update',
    params: { documentId: 'entry-doc', status: 'published', data: { additionalText: 'Изменение поля' } },
  }), /Скрытого преподавателя нельзя назначить заново/);
});

test('untrusted updates cannot change either migration-controlled field', async () => {
  for (const data of [
    { content_format: 'legacy' },
    { content_section_anchors: { intro: ['changed'] } },
  ]) {
    const { run } = makeStrapi();
    await assert.rejects(
      () => run({ uid: SEMINAR_UID, action: 'update', params: { documentId, data } }),
      /Формат содержимого меняется только при переносе данных/,
    );
  }
});

test('null and an empty JSON object are different anchor values', async () => {
  const { run } = makeStrapi({ draft: { content_section_anchors: null } });
  await assert.rejects(
    () => run({ uid: SEMINAR_UID, action: 'update', params: { documentId, data: { content_section_anchors: {} } } }),
    /Формат содержимого меняется только при переносе данных/,
  );
});

test('trusted full-access import may change both migration-controlled fields', async () => {
  const { run } = makeStrapi({ trustedImport: true });
  const result = await run({
    uid: SEMINAR_UID,
    action: 'update',
    params: { documentId, data: { content_format: 'legacy', content_section_anchors: null } },
  });
  assert.equal(result.result, 'saved');
  assert.equal(result.nextCalled, true);
});

test('draft update with unchanged full-form fields passes before the separate publish action', async () => {
  const { run } = makeStrapi();
  const result = await run({
    uid: SEMINAR_UID,
    action: 'update',
    params: {
      documentId,
      status: 'draft',
      data: { name: 'Семинар', content_format: 'structured', content_section_anchors: anchors },
    },
  });
  assert.equal(result.result, 'saved');
  assert.equal(result.nextCalled, true);
});

test('accepts the Content Manager document id duplicated in the relation id field', async () => {
  const entryDocumentId = 'r3utbq0559i6j35l4dzen0pn';
  const entry = {
    id: 427,
    documentId: entryDocumentId,
    seminar: { documentId },
    name: 'Семинар',
    admin_label: '18 марта 2030 · Москва',
  };
  const { run } = makeStrapi({ entries: [entry] });
  const data = {
    schedule_entries: {
      connect: [{ id: entryDocumentId, documentId: entryDocumentId, locale: null }],
      disconnect: [],
    },
  };
  await run({
    uid: SEMINAR_UID,
    action: 'update',
    params: { documentId, data },
  });
  assert.deepEqual(data.schedule_entries, {
    connect: [{ documentId: entryDocumentId, locale: null }],
    disconnect: [],
  });
});

test('preserves numeric-string IDs, relation operators, and locale', async () => {
  const entryDocumentId = 'entry-document';
  const { run } = makeStrapi({ entries: [{
    id: 427,
    documentId: entryDocumentId,
    seminar: { documentId },
    name: 'Семинар',
    admin_label: '18 марта 2030 · Москва',
  }] });
  const data = {
    schedule_entries: {
      set: [{ id: '427', documentId: entryDocumentId, locale: 'ru-RU' }],
    },
  };
  await run({ uid: SEMINAR_UID, action: 'update', params: { documentId, data } });
  assert.deepEqual(data.schedule_entries, {
    set: [{ id: '427', documentId: entryDocumentId, locale: 'ru-RU' }],
  });
});

test('does not treat a conflicting non-numeric relation id as a document id', async () => {
  const { run } = makeStrapi();
  await assert.rejects(() => run({
    uid: SEMINAR_UID,
    action: 'update',
    params: {
      documentId,
      data: {
        schedule_entries: {
          connect: [{ id: 'different-document', documentId: 'entry-document', locale: null }],
          disconnect: [],
        },
      },
    },
  }), /Некорректный числовой идентификатор связи/);
});

test('keeps actual numeric relation ids unchanged and rejects invalid numeric ids', async () => {
  const { run } = makeStrapi();
  const data = {
    schedule_entries: {
      connect: [{ id: 427, documentId: 'entry-document', locale: null }],
      disconnect: [],
    },
  };
  await assert.rejects(() => run({
    uid: SEMINAR_UID,
    action: 'update',
    params: { documentId, data },
  }), /Нельзя изменить семинар сохранённого проведения/);
  assert.equal(data.schedule_entries.connect[0].id, 427);

  await assert.rejects(() => run({
    uid: SEMINAR_UID,
    action: 'update',
    params: { documentId, data: { schedule_entries: { connect: [{ id: 0, documentId: 'entry-document' }] } } },
  }), /Некорректный числовой идентификатор связи/);
});
