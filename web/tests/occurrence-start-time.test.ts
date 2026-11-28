import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { startBoundary, isBeforeStart } from '../src/lib/schedule-window';
import { monthKeys } from '../src/lib/schedule-months';
import { FIELD_MAP } from '../scripts/lib/content-field-map';
import { validateSnapshotContract, assertSnapshotContract } from '../scripts/lib/content-contract';
import type { Snapshot } from '../scripts/lib/content-snapshot';

// Approved change occurrence-start-time, 86188b06abe44595fa2c82664f8e5c312c26ff6d.
// Proposed transport: nullable HH:mm startTime and IANA timeZone; startAt remains the date.
const base = { id: 71001, status: 'active', startAt: '2026-11-01', endAt: '2026-11-01',
  startTime: null as string | null, timeZone: 'Asia/Yekaterinburg', isOnline: false,
  city: { name: 'Екатеринбург' }, additionalText: '', seminar: { slug: 'contract-seminar' }, duration: '8', price: 1000 };
const online = { ...base, isOnline: true, city: { name: 'Онлайн' }, timeZone: 'Europe/Moscow' };
function snapshot(entry: Record<string, unknown>): Snapshot {
  return { contractVersion: 2, referenceDate: '2026-11-02', content: { media: [], types: {
    seminars: [{ slug: 'contract-seminar' }], schedule_entries: [entry],
  } } };
}

describe('structured occurrence boundaries', () => {
  it.each([
    ['offline explicit', { ...base, startTime: '19:00' }, '2026-11-01T14:00:00Z'],
    ['online explicit', { ...online, startTime: '19:00' }, '2026-11-01T16:00:00Z'],
    ['offline absent', base, '2026-11-01T05:00:00Z'],
    ['online absent', online, '2026-11-01T16:00:00Z'],
    ['explicit midnight', { ...base, startTime: '00:00' }, '2026-10-31T19:00:00Z'],
    ['city seasonal summer offset', { ...base, startAt: '2026-07-01', timeZone: 'Europe/Berlin', startTime: '09:30' }, '2026-07-01T07:30:00Z'],
    ['city seasonal winter offset', { ...base, startAt: '2026-12-01', timeZone: 'Europe/Berlin', startTime: '09:30' }, '2026-12-01T08:30:00Z'],
    ['structured source wins over obsolete note', { ...online, startTime: '19:00', additionalText: 'Начало в 18:00' }, '2026-11-01T16:00:00Z'],
  ])('%s: equality expires, one millisecond before remains', (_name, entry, expected) => {
    const instant = Date.parse(expected);
    expect(startBoundary(entry)).toBe(instant);
    expect(isBeforeStart(entry, instant - 1)).toBe(true);
    expect(isBeforeStart(entry, instant)).toBe(false);
  });
  it('a local first day belongs to November even when its instant is in October UTC and Moscow', () => {
    const entry = { ...base, timeZone: 'Pacific/Kiritimati', startTime: '00:30' };
    expect(startBoundary(entry)).toBe(Date.parse('2026-10-31T10:30:00Z'));
    expect(monthKeys(entry, '2026-10-31')).toEqual(['2026-11']);
  });
});

describe('CMS and capture contract', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-02T12:00:00Z')); });
  afterEach(() => { vi.useRealTimers(); });
  it.each(['startTime', 'timeZone'])('CMS has separate optional %s field', (field) => {
    const schema = JSON.parse(readFileSync(new URL('../../cms/src/api/schedule-entry/content-types/schedule-entry/schema.json', import.meta.url), 'utf8'));
    expect(schema.attributes.startAt).toBeDefined();
    expect(schema.attributes[field], `${field} cannot be encoded in startAt`).toBeDefined();
    expect(schema.attributes[field].required).not.toBe(true);
    expect(schema.attributes[field].default ?? null).toBeNull();
  });
  it.each(['startTime', 'timeZone'])('capture preserves %s as a data field', (field) => {
    expect(FIELD_MAP.filter((f) => f.type === 'schedule_entries' && f.source === field)).toEqual([
      expect.objectContaining({ field, source: field }),
    ]);
  });
  it.each([null, '00:00', '23:59'])('valid optional clock %s survives contract validation', (startTime) => {
    expect(validateSnapshotContract(snapshot({ ...base, startTime }))).toEqual({ ok: true, violations: [] });
  });
  it.each([
    ['invalid clock', { startTime: '24:00' }], ['minute precision', { startTime: '09:30:20' }],
    ['unknown offline zone', { timeZone: null, city: { name: 'Неизвестный город' } }], ['invalid IANA zone', { timeZone: 'Mars/Olympus' }],
    ['known city zone mismatch', { timeZone: 'Europe/Berlin' }],
    ['note conflicts with structured value', { startTime: '19:00', additionalText: '<p>Начало в 18:00. Возьмите тетрадь</p>' }],
    ['legacy note without structured field', { startTime: undefined, additionalText: 'НАЧАЛО  в  9-30' }],
    ['yesterday in UTC with unresolved local zone', { startAt: '2026-11-01', timeZone: null, city: { name: 'Неизвестный город' } }],
    ['two days ago still candidate', { startAt: '2026-10-31', timeZone: null, city: { name: 'Неизвестный город' } }],
    ['nonexistent local start', { startAt: '2026-03-29', timeZone: 'Europe/Berlin', city: { name: 'Берлин' }, startTime: '02:30' }],
    ['ambiguous local start without selected occurrence', { startAt: '2026-10-25', timeZone: 'Europe/Berlin', city: { name: 'Берлин' }, startTime: '02:30' }],
  ])('rejects %s and identifies the record', (_name, patch) => {
    // DST cases must still be in the public-candidate window at validation time.
    const input = snapshot({ ...base, ...patch });
    if ('startAt' in patch && patch.startAt?.startsWith('2026-03')) input.referenceDate = '2026-03-28';
    if ('startAt' in patch && patch.startAt === '2026-10-25') input.referenceDate = '2026-10-24';
    vi.setSystemTime(new Date(`${input.referenceDate}T12:00:00Z`));
    const result = validateSnapshotContract(input);
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual(expect.arrayContaining([expect.objectContaining({ recordId: '71001' })]));
    expect(() => assertSnapshotContract(input)).toThrow(/71001/);
  });
  it('cancelled unused record needs no zone', () => {
    expect(validateSnapshotContract(snapshot({ ...base, status: 'cancelled', timeZone: null })).ok).toBe(true);
  });
  it('legacy snapshot timestamp hours are not confirmed clocks', () => {
    const input = snapshot({ ...online, startAt: '2026-11-01T02:00:00Z', startTime: undefined });
    delete input.contractVersion;
    expect(validateSnapshotContract(input).ok).toBe(true);
    expect(startBoundary(input.content.types.schedule_entries[0])).toBe(Date.parse('2026-11-01T16:00:00Z'));
  });
});
