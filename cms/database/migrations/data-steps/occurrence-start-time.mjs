import { createHash } from 'node:crypto';

// Ordered projection of the read-only production inventory taken on 2026-11-28.
// Raw private JSON SHA-256: cdb50a47a9873d215e8fa8d83fb7ab489eaa7b542b15eb132a8c49e68c2b864e.
const PRODUCTION_ROWS_SHA256 = '1022b47cd0e22d5cbca7b4626f24decb3069e6fbd6d4bfd6b4c91bd20ccefe2c';
const ZONES = new Map([
  ['Москва', 'Europe/Moscow'], ['Санкт-Петербург', 'Europe/Moscow'], ['Казань', 'Europe/Moscow'],
  ['Набережные Челны', 'Europe/Moscow'], ['Нижний Новгород', 'Europe/Moscow'],
  ['Екатеринбург', 'Asia/Yekaterinburg'], ['Новосибирск', 'Asia/Novosibirsk'],
]);

export function applyReviewedInventory(db, reviewedRowsSha256, onApplied) {
  return db.transaction(() => {
    const rows = db.prepare(`SELECT id, document_id, legacy_id, name, start_at, end_at, city, is_online,
      entry_status, additional_text, published_at, updated_at FROM schedule_entries ORDER BY id`).all();
    const hash = createHash('sha256').update(JSON.stringify(rows.map(Object.values))).digest('hex');
    if (hash !== reviewedRowsSha256) throw new Error('Occurrence inventory changed since review');
    const update = db.prepare(`UPDATE schedule_entries SET time_zone=? WHERE id=?
      AND start_time IS NULL AND time_zone IS NULL AND start_time_offset IS NULL`);
    for (const row of rows) {
      const zone = row.is_online === 1 ? 'Europe/Moscow' : ZONES.get(row.city?.trim());
      if (!zone) throw new Error('Unreviewed occurrence city');
      if (update.run(zone, row.id).changes !== 1) throw new Error('Occurrence already has editor-supplied time or zone');
    }
    const result = { updatedRows: rows.length };
    onApplied?.(db, result);
    return result;
  }).immediate();
}

export function apply(db, { onApplied } = {}) {
  return applyReviewedInventory(db, PRODUCTION_ROWS_SHA256, onApplied);
}
