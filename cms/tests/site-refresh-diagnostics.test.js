import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { publicView, runRefresh } from '../src/seminar-management/site-refresh-operation.js';
import { refreshStatusLines } from '../src/seminar-management/refresh-status-copy.ts';

test('editor view presents safe actionable records and fixed CMS card links', () => {
  const view = publicView({
    status: 'failed', phase: 'capture', message: 'Сборка не удалась.',
    detail: 'secret /private/path Bearer abc123',
    diagnostics: { version: 1, total: 6, truncated: false, entries: [
      { type: 'schedule', recordId: 'ev-72', documentId: 'doc-72', rule: 'broken-relation' },
      { type: 'schedule', recordId: 'ev-73', documentId: 'doc-73', rule: 'invalid-value', field: 'price' },
      { type: 'articles', recordId: 'same-slug', documentId: 'art-1', rule: 'duplicate-identifier', field: 'slug' },
      { type: 'schedule', recordId: 'ev-74', documentId: 'doc-74', rule: 'duplicate-identifier', field: 'documentId', rowId: 74 },
      { type: 'schedule', recordId: 'ev-75', documentId: 'doc-75', rule: 'required-field-empty', field: 'unknownField' },
      { type: 'programs', recordId: 'group-22', documentId: 'group-doc-22', rule: 'required-field-empty', field: 'name' },
    ] },
  });
  assert.equal(view.diagnostics.total, 6);
  assert.deepEqual(view.diagnostics.entries.map(({ label, reason }) => [label, reason]), [
    ['Проведение ev-72', 'Нет связи с опубликованным семинаром'],
    ['Проведение ev-73', 'Цена проведения указана неверно'],
    ['Статья same-slug', 'Адрес (slug) совпадает с другой записью'],
    ['Проведение ev-74', 'Идентификатор записи встречается более одного раза'],
    ['Проведение ev-75', 'Не заполнено обязательное поле'],
    ['Программа group-22', 'Не заполнено обязательное поле «название»'],
  ]);
  assert.equal(view.diagnostics.entries[0].href,
    '/content-manager/collection-types/api::schedule-entry.schedule-entry/doc-72');
  assert.match(view.diagnostics.entries[0].action, /опубликуйте его/);
  assert.match(view.diagnostics.entries[0].action, /снимите проведение с публикации/);
  assert.match(view.diagnostics.entries[0].action, /создайте новое проведение/);
  assert.match(view.diagnostics.entries[1].action, /цену/);
  assert.match(view.diagnostics.entries[3].action, /администратору/);
  assert.doesNotMatch(view.diagnostics.entries[3].action, /slug/);
  assert.match(view.diagnostics.entries[4].action, /администратору/);
  assert.doesNotMatch(view.diagnostics.entries[4].action, /указанное поле/);
  assert.equal(view.diagnostics.entries[5].href,
    '/content-manager/collection-types/api::course-group.course-group/group-doc-22');
  assert.match(view.diagnostics.entries[5].action, /название/);
  assert.match(view.diagnostics.entries[2].action, /Измените адрес \(slug\).*повторите обновление/);
  assert.equal(JSON.stringify(view).includes('secret'), false);
  assert.equal(JSON.stringify(view).includes('/private/path'), false);
  assert.equal(JSON.stringify(view).includes('abc123'), false);
});

test('prototype-like type, field, and rule keys do not select inherited lookup values', () => {
  const view = publicView({ status: 'failed', phase: 'capture', message: 'failed', diagnostics: {
    version: 1, total: 2, truncated: false, entries: [
      { type: 'toString', recordId: 'item-1', documentId: 'valid-doc-1', rule: 'required-field-empty', field: 'constructor' },
      { type: 'schedule', recordId: 'item-2', rule: 'toString' },
    ],
  } });
  assert.equal(view.diagnostics.entries.length, 1);
  assert.deepEqual(view.diagnostics.entries[0], {
    label: 'Запись item-1', reason: 'Не заполнено обязательное поле',
    action: 'Обратитесь к администратору сайта для проверки записи.', href: null,
  });
});

test('payment form validation names the page field and gives a form-specific action', () => {
  const view = publicView({ status: 'failed', phase: 'capture', message: 'failed', diagnostics: {
    version: 1, total: 1, truncated: false, entries: [
      { type: 'static_pages', recordId: 'oplata', documentId: 'payment-page', rule: 'invalid-value', field: 'student_document_form_url' },
    ],
  } });
  assert.equal(view.diagnostics.entries[0].reason, 'Недопустимое значение поля «ссылка на форму документов»');
  assert.equal(view.diagnostics.entries[0].action, 'Укажите действительную ссылку на форму документов и повторите обновление.');
  assert.equal(view.diagnostics.entries[0].href,
    '/content-manager/collection-types/api::page.page/payment-page');
});

test('diagnostic card links use the router so the CMS admin basename is retained', async () => {
  const source = readFileSync(new URL('../src/admin/pages/SiteRefresh.tsx', import.meta.url), 'utf8');
  assert.match(source, /import\s+\{[^}]*\bLink\b[^}]*\}\s+from\s+'react-router-dom'/);
  assert.match(source, /<Link\s+to=\{entry\.href\}>/);
  assert.doesNotMatch(source, /<a\s+href=\{entry\.href\}>/);
  const [{ createElement }, { MemoryRouter, Link }, { renderToStaticMarkup }] = await Promise.all([
    import('react'), import('react-router-dom'), import('react-dom/server'),
  ]);
  const markup = renderToStaticMarkup(createElement(MemoryRouter, { basename: '/admin', initialEntries: ['/admin/'] },
    createElement(Link, { to: '/content-manager/collection-types/api::schedule-entry.schedule-entry/occ-1' }, 'Проведение 1')));
  assert.match(markup, /href="\/admin\/content-manager\/collection-types\/api::schedule-entry\.schedule-entry\/occ-1"/);
});

test('diagnostic list is bounded and reports omitted records', () => {
  const view = publicView({ status: 'failed', phase: 'capture', message: 'failed', diagnostics: {
    version: 1, total: 24, truncated: true,
    entries: Array.from({ length: 20 }, (_, i) => ({ type: 'schedule', recordId: `event-${i}`, rule: 'broken-relation' })),
  } });
  assert.equal(view.diagnostics.entries.length, 20);
  assert.equal(view.diagnostics.total, 24);
  assert.equal(view.diagnostics.truncated, true);
});

test('known and unknown capture failures have safe editor guidance; legacy state remains readable', () => {
  const unavailable = publicView({ status: 'failed', phase: 'capture', failureKind: 'cms-unavailable',
    detail: 'ECONNREFUSED http://private Bearer abc' });
  assert.match(unavailable.detail, /CMS на этапе съёма опубликованных записей/);
  assert.equal(JSON.stringify(unavailable).includes('private'), false);
  const unknown = publicView({ status: 'failed', phase: 'capture', detail: '/var/private stack trace' });
  assert.match(unknown.detail, /администратору/);
  assert.equal(JSON.stringify(unknown).includes('/var/private'), false);
  const legacy = publicView({ status: 'failed', phase: 'capture', unlinkedOccurrenceId: '445', detail: 'old-format' });
  assert.match(legacy.detail, /проведения №445/);
  assert.equal(legacy.diagnostics, null);
  assert.match(refreshStatusLines({ ...legacy, finishedAt: '2026-12-07T10:00:00Z' }).attempt ?? '', /проведения №445/);
});

test('refresh operation preserves bounded structured diagnostics through terminal state', async () => {
  const writes = [];
  const diagnostics = { version: 1, total: 1, truncated: false, entries: [
    { type: 'schedule', recordId: '445', documentId: 'occ-445', rule: 'broken-relation' },
  ] };
  const result = await runRefresh({
    now: () => '2026-12-07T10:00:00.000Z', workspaceReady: () => true, pid: 71,
    write: (record) => writes.push(record), capture: async () => ({ ok: false, detail: 'private stack', diagnostics }),
  });
  assert.equal(result.diagnostics, diagnostics);
  assert.equal(writes.at(-1).diagnostics, diagnostics);
  assert.equal(publicView(result).diagnostics.entries[0].label, 'Проведение 445');
});
