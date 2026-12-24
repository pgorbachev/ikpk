import assert from 'node:assert/strict';
import { test } from 'node:test';
import { moscowCalendarDate, moscowCalendarDateISO, todayInMoscow } from './article-publication';

test('Moscow calendar date round-trips across the 2010 DST transition', () => {
  const encoded = moscowCalendarDateISO('2010-03-28');
  assert.equal(moscowCalendarDate(encoded), '2010-03-28');
  assert.equal(new Intl.DateTimeFormat('en', {
    timeZone: 'Europe/Moscow', hour: '2-digit', hourCycle: 'h23',
  }).format(new Date(encoded)), '12');
});

test('Moscow calendar date remains distinct from Los Angeles across the full UTC day', () => {
  const laDate = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'America/Los_Angeles', dateStyle: 'short',
  });
  const differentHours = [];
  for (let hour = 0; hour < 24; hour += 1) {
    const instant = new Date(Date.UTC(2026, 10, 20, hour));
    const moscow = todayInMoscow(instant);
    const losAngeles = laDate.format(instant);
    if (moscow !== losAngeles) differentHours.push(hour);
    assert.equal(moscow, new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Europe/Moscow', dateStyle: 'short',
    }).format(instant), `hour ${hour} uses the Moscow civil day`);
  }
  assert.deepEqual(differentHours, [0, 1, 2, 3, 4, 5, 6, 7, 21, 22, 23]);
});
