import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { inspectOccurrenceSource, isOccurrenceTimeStep, matchesOccurrenceResult } from '../scripts/audit-occurrence-start-time.mjs';

const Database = createRequire(import.meta.url)('better-sqlite3');
const plan = JSON.parse(readFileSync(new URL('../database/migrations/plan.json', import.meta.url)));
const sourceColumns = 'id,document_id,legacy_id,name,start_at,end_at,city,is_online,entry_status,additional_text,published_at,updated_at';
const base = [1, 'doc', '123', 'Семинар', 1790000000000, 1790086400000, 'Санкт-Петербург ', 0, 'active', 'Начало в 19:00', null, 1790000001234];
const versions = [base, [...base.slice(0, 10), 1790000002222, base.at(-1)]];
versions[1][0] = 309;
const digest = rows => createHash('sha256').update(JSON.stringify(rows)).digest('hex');
const read = db => db.prepare('SELECT ' + sourceColumns + ' FROM schedule_entries ORDER BY id').raw().all();
function setup(rows) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE schedule_entries (id INTEGER PRIMARY KEY,document_id TEXT,legacy_id TEXT,name TEXT,start_at datetime,end_at datetime,city TEXT,is_online boolean,entry_status TEXT,additional_text TEXT,published_at datetime,updated_at datetime,start_time varchar(255),time_zone varchar(255),start_time_offset varchar(255))');
  const insert = db.prepare('INSERT INTO schedule_entries (' + sourceColumns + ') VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  for (const row of rows) insert.run(...row);
  return db;
}
async function payload() {
  const step = plan.steps.find(({ id }) => id === 'occurrence-start-time-v1');
  assert.ok(step, 'release plan must include the reviewed occurrence-time backfill');
  assert.ok(isOccurrenceTimeStep(step));
  for (const key of ['id', 'phase', 'kind', 'handler', 'path', 'sha256']) {
    assert.equal(isOccurrenceTimeStep({ ...step, [key]: 'other' }), false);
  }
  const url = new URL('../database/migrations/' + step.path, import.meta.url);
  assert.equal(createHash('sha256').update(readFileSync(url)).digest('hex'), step.sha256);
  return import(url);
}

test('release backfill refuses any source outside the pinned production inventory', async () => {
  const { apply } = await payload(), db = setup(versions);
  try {
    assert.throws(() => apply(db), /inventory/i);
    assert.throws(() => inspectOccurrenceSource(db, false), /inventory/i);
    assert.equal(matchesOccurrenceResult(db), false);
    assert.deepEqual(read(db), versions);
  } finally { db.close(); }
});

test('atomic backfill preserves both originals, integer dates, city spelling and notes', async () => {
  const { applyReviewedInventory } = await payload(), db = setup(versions);
  try {
    const reviewed = digest(versions);
    assert.throws(() => applyReviewedInventory(db, reviewed, () => { throw new Error('ledger failed'); }), /ledger failed/);
    assert.equal(db.prepare('SELECT count(*) FROM schedule_entries WHERE time_zone IS NOT NULL').pluck().get(), 0);
    assert.deepEqual(applyReviewedInventory(db, reviewed), { updatedRows: 2 });
    assert.deepEqual(read(db), versions);
    assert.deepEqual(db.prepare('SELECT start_time,time_zone,start_time_offset FROM schedule_entries ORDER BY id').raw().all(),
      [[null,'Europe/Moscow',null], [null,'Europe/Moscow',null]]);
    // A direct replay without the durable receipt cannot replace a confirmed hour.
    db.exec("UPDATE schedule_entries SET start_time='00:00' WHERE id=309");
    assert.throws(() => applyReviewedInventory(db, reviewed), /already|editor|non-null/i);
    assert.equal(db.prepare('SELECT start_time FROM schedule_entries WHERE id=309').pluck().get(), '00:00');
  } finally { db.close(); }
});

test('edits since inventory and changes to the set of physical versions roll back', async () => {
  const { applyReviewedInventory } = await payload();
  for (const edit of ["UPDATE schedule_entries SET updated_at=updated_at+1 WHERE id=1",
    "UPDATE schedule_entries SET additional_text='Решение редактора' WHERE id=309",
    'DELETE FROM schedule_entries WHERE id=1']) {
    const db = setup(versions);
    try {
      db.exec(edit);
      const before = read(db);
      assert.throws(() => applyReviewedInventory(db, digest(versions)), /inventory/i);
      assert.deepEqual(read(db), before);
      assert.equal(db.prepare('SELECT count(*) FROM schedule_entries WHERE time_zone IS NOT NULL').pluck().get(), 0);
    } finally { db.close(); }
  }
});

test('verified private inventory migrates all production versions and preserves the complete source projection',
  { skip: !process.env.IKPK_OCCURRENCE_INVENTORY }, async () => {
    const { apply } = await payload();
    const bytes = readFileSync(process.env.IKPK_OCCURRENCE_INVENTORY);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), 'cdb50a47a9873d215e8fa8d83fb7ab489eaa7b542b15eb132a8c49e68c2b864e');
    const rows = JSON.parse(bytes).rows.map(row => sourceColumns.split(',').map(name => row[name]));
    const db = setup(rows);
    try {
      assert.deepEqual(inspectOccurrenceSource(db, false), { pending: true, addingColumns: false });
      assert.deepEqual(apply(db), { updatedRows: 192 });
      assert.equal(matchesOccurrenceResult(db), true);
      assert.deepEqual(read(db), rows);
      assert.deepEqual(db.prepare('SELECT time_zone,COUNT(*) FROM schedule_entries GROUP BY time_zone ORDER BY time_zone').raw().all(),
        [['Asia/Novosibirsk', 2], ['Asia/Yekaterinburg', 6], ['Europe/Moscow', 184]]);
      for (const mutation of ["time_zone='UTC'", "start_time='00:00'", "start_time_offset='+03:00'"]) {
        db.exec('SAVEPOINT edited_draft');
        db.exec('UPDATE schedule_entries SET ' + mutation + ' WHERE id=1');
        assert.equal(matchesOccurrenceResult(db), false);
        db.exec('ROLLBACK TO edited_draft; RELEASE edited_draft');
      }
      // An inherited receipt preserves later editor decisions without reapplying the snapshot.
      db.exec("UPDATE schedule_entries SET start_time='00:00', updated_at=updated_at+1 WHERE id=1");
      assert.deepEqual(inspectOccurrenceSource(db, true), { pending: false, addingColumns: false });
    } finally { db.close(); }
  });
