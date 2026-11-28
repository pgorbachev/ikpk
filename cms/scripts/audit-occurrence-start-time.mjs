import { createHash } from 'node:crypto';

export const OCCURRENCE_COLUMNS = ['start_time', 'time_zone', 'start_time_offset'];
export const OCCURRENCE_FIELDS = {
  startTime: { label: 'Время начала', description: 'Необязательно. Онлайн — по Москве, очное — по местному времени города. Пустое время на сайте не показывается.', customField: 'global::occurrence-start-time' },
  timeZone: { label: 'Часовой пояс проведения', description: 'Онлайн — Europe/Moscow. Для очного подтвердите часовой пояс города.', customField: 'global::occurrence-time-zone' },
  startTimeOffset: { label: 'Смещение UTC при повторении часа', description: 'Только при переводе часов: например +02:00. Обычно оставьте пустым.' },
};
export function isOccurrenceTimeStep(step) {
  return step.id === 'occurrence-start-time-v1' && step.kind === 'data' && step.phase === 'after-sync'
    && step.handler === 'occurrence-start-time' && step.path === 'data-steps/occurrence-start-time.mjs'
    && step.sha256 === 'a571c7707ffff56151f3b2b4a458827b7c5a35a98498b7276564fb182c43cbe8';
}

// Independently computed from the reviewed inventory, in physical id order.
// The second digest binds each individual id to both null values and its reviewed IANA zone.
const SOURCE_DIGEST = '1022b47cd0e22d5cbca7b4626f24decb3069e6fbd6d4bfd6b4c91bd20ccefe2c';
const RESULT_DIGEST = 'caadcd3e7169fe677ec0496c0b697198029878711231d89923acd33d76e3ae55';
function projectionDigest(db, columns) {
  const rows = db.prepare(`SELECT ${columns} FROM schedule_entries ORDER BY id`).raw().safeIntegers(false).all();
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}
export function inspectOccurrenceSource(db, recorded) {
  const columns = db.prepare('PRAGMA table_info(schedule_entries)').all().map(row => row.name);
  const existing = OCCURRENCE_COLUMNS.filter(name => columns.includes(name));
  if (existing.length !== 0 && existing.length !== 3) throw new Error('Incomplete occurrence time schema');
  if (recorded) {
    if (existing.length !== 3) throw new Error('Inherited occurrence time migration is missing columns');
    return { pending: false, addingColumns: false };
  }
  if (projectionDigest(db, 'id,document_id,legacy_id,name,start_at,end_at,city,is_online,entry_status,additional_text,published_at,updated_at') !== SOURCE_DIGEST) {
    throw new Error('Occurrence source differs from reviewed inventory');
  }
  if (existing.length && db.prepare('SELECT 1 FROM schedule_entries WHERE start_time IS NOT NULL OR time_zone IS NOT NULL OR start_time_offset IS NOT NULL').get()) {
    throw new Error('Occurrence source already contains editor-supplied time or zone');
  }
  return { pending: true, addingColumns: existing.length === 0 };
}
export function matchesOccurrenceResult(db) {
  return projectionDigest(db, 'id,start_time,time_zone,start_time_offset') === RESULT_DIGEST;
}
export function addOccurrenceFormFields(configuration) {
  const edit = configuration.layouts?.edit, metadata = configuration.metadatas;
  if (!Array.isArray(edit) || !metadata?.additionalText?.edit) return null;
  const index = edit.findIndex(row => row.length === 1 && row[0].name === 'startAt');
  if (index < 0 || Object.keys(OCCURRENCE_FIELDS).some(name => Object.hasOwn(metadata, name))) return null;
  edit.splice(index + 1, 0, ...Object.keys(OCCURRENCE_FIELDS).map(name => [{ name, size: 6 }]));
  for (const [name, { label, description }] of Object.entries(OCCURRENCE_FIELDS)) {
    metadata[name] = {
      edit: { label, description, visible: true, editable: true, placeholder: '' },
      list: { label, searchable: true, sortable: true },
    };
  }
  metadata.additionalText.edit.description = 'Текст на карточке расписания. Время начала укажите в отдельном поле, не в примечании.';
  return configuration;
}
