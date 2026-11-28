import assert from 'node:assert/strict';
import test from 'node:test';
import { EDITOR_PERMISSIONS } from './editor-role.ts';
import { entryPublicationErrors } from '../seminar-management/rules.js';

const record = { seminarId: 'seminar-1', seminarName: 'Семинар', isFree: false, price: 1000, registrationFormLink: '/registration', startAt: '2026-11-01', endAt: '2026-11-01',
  city: 'Екатеринбург', status: 'active', isOnline: false, startTime: null,
  timeZone: 'Asia/Yekaterinburg', additionalText: 'Возьмите тетрадь' };

test('editor can create, reopen, change and clear separate clock and zone', () => {
  for (const name of ['create', 'read', 'update']) {
    const permission = EDITOR_PERMISSIONS.find((p) => p.subject === 'api::schedule-entry.schedule-entry'
      && p.action === `plugin::content-manager.explorer.${name}`);
    for (const field of ['startAt', 'startTime', 'timeZone']) {
      assert.ok(permission?.properties?.fields.includes(field), `${name} lacks ${field}`);
    }
  }
});
for (const startTime of [null, '00:00', '23:59']) {
  test(`single day can publish with ${JSON.stringify(startTime)} without changing its date`, () => {
    const input = { ...record, startTime };
    const before = JSON.stringify(input);
    assert.deepEqual(entryPublicationErrors(input), []);
    assert.equal(JSON.stringify(input), before);
  });
}
for (const patch of [{ startTime: '24:00' }, { timeZone: null, city: 'Неизвестный город' }, { timeZone: 'Mars/Olympus' }, { timeZone: 'Europe/Berlin' },
  { additionalText: 'Начало в 9:30. Возьмите тетрадь' }, { additionalText: 'НАЧАЛО в 19-00' }]) {
  test(`publication refuses ${JSON.stringify(patch)} and retains draft content`, () => {
    const input = { ...record, ...patch };
    const before = JSON.stringify(input);
    const errors = entryPublicationErrors(input);
    assert.ok(errors.length > 0, 'publication must reject invalid clock, zone or old time note');
    assert.equal(JSON.stringify(input), before);
  });
}
