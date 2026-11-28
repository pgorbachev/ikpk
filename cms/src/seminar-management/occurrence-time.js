/** Shared, browser-safe occurrence clock. Stored date anchors keep their public Moscow day. */
export const CITY_TIME_ZONES = {
  'Москва': 'Europe/Moscow', 'Санкт-Петербург': 'Europe/Moscow',
  'Казань': 'Europe/Moscow', 'Набережные Челны': 'Europe/Moscow',
  'Нижний Новгород': 'Europe/Moscow', 'Екатеринбург': 'Asia/Yekaterinburg',
  'Новосибирск': 'Asia/Novosibirsk',
};
export function onlineOccurrence(entry) {
  return entry.isOnline === true || entry.isOnline == null && cityName(entry.city ?? entry.cityName) === 'Онлайн';
}
function cityName(city) { return (typeof city === 'string' ? city : city?.name ?? '').trim(); }
export function occurrenceZone(entry) {
  if (onlineOccurrence(entry)) return 'Europe/Moscow';
  return entry.timeZone || CITY_TIME_ZONES[cityName(entry.city ?? entry.cityName)] || null;
}
export function validTimeZone(zone) {
  if (typeof zone !== 'string' || !(zone === 'UTC' || /^[A-Za-z_]+(?:\/[A-Za-z0-9_+.-]+)+$/.test(zone))) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: zone }).format(0); return true; } catch { return false; }
}
export function occurrenceDay(value) {
  if (!value) return '';
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const instant = new Date(value);
  if (!Number.isFinite(instant.getTime())) return '';
  return zonedParts(instant.getTime(), 'Europe/Moscow').day;
}
export function zonedParts(instant, zone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(instant);
  const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return { day: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, second: p.second };
}
/** Enumerate real instants, rejecting gaps and requiring an offset to disambiguate folds. */
export function localTimeCandidates(day, time, zone) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) || !validTimeZone(zone)) return [];
  const nominal = Date.parse(`${day}T${time}:00Z`);
  if (!Number.isFinite(nominal)) return [];
  const offsets = new Set();
  for (let hour = -36; hour <= 36; hour += 6) {
    const instant = nominal + hour * 3600000;
    const p = zonedParts(instant, zone);
    offsets.add(Date.parse(`${p.day}T${p.time}:${p.second}Z`) - instant);
  }
  return [...offsets].map((offset) => {
    const instant = nominal - offset;
    const p = zonedParts(instant, zone);
    return p.day === day && p.time === time ? { instant, offset: offset / 60000 } : null;
  }).filter(Boolean).sort((a, b) => a.instant - b.instant);
}
function selectedOffset(value) {
  const match = /^([+-])([01]\d|2[0-3]):([0-5]\d)$/.exec(value ?? '');
  return match ? (Number(match[2]) * 60 + Number(match[3])) * (match[1] === '+' ? 1 : -1) : null;
}
export function occurrenceBoundary(entry) {
  const zone = occurrenceZone(entry);
  const day = occurrenceDay(entry.startAt);
  const time = entry.startTime == null || entry.startTime === '' ? onlineOccurrence(entry) ? '19:00' : '10:00' : entry.startTime;
  const candidates = localTimeCandidates(day, time, zone);
  const offset = selectedOffset(entry.startTimeOffset);
  if (entry.startTimeOffset != null && entry.startTimeOffset !== '' && offset == null) return NaN;
  if (offset != null) return candidates.find((candidate) => candidate.offset === offset)?.instant ?? NaN;
  return candidates.length === 1 ? candidates[0].instant : NaN;
}
export function occurrenceTimeLabel(entry) {
  return typeof entry.startTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(entry.startTime)
    ? `Начало в ${entry.startTime}${onlineOccurrence(entry) ? ' МСК' : ''}` : '';
}
export function hasStartTimeNote(note) {
  return /(?:^|[^\p{L}\p{N}])начало\s+в\s+\d{1,2}[:-]\d{2}(?!\d)/iu.test(note ?? '');
}
export function occurrenceTimeErrors(entry) {
  const errors = [];
  if (entry.startTime != null && entry.startTime !== '' && !/^([01]\d|2[0-3]):[0-5]\d$/.test(entry.startTime)) errors.push('Укажите время начала в формате ЧЧ:ММ или очистите поле.');
  const zone = occurrenceZone(entry);
  const expectedZone = CITY_TIME_ZONES[cityName(entry.city ?? entry.cityName)];
  if (!onlineOccurrence(entry) && expectedZone && entry.timeZone && entry.timeZone !== expectedZone) errors.push('Часовой пояс не соответствует городу проведения.');
  if (!validTimeZone(zone)) errors.push('Укажите часовой пояс города проведения (IANA).');
  if (onlineOccurrence(entry) && entry.timeZone && entry.timeZone !== 'Europe/Moscow') errors.push('Онлайн-проведение использует московское время Europe/Moscow.');
  if (hasStartTimeNote(entry.additionalText)) errors.push('Время начала укажите в отдельном поле, а не в примечании.');
  if (occurrenceDay(entry.startAt) && validTimeZone(zone) && !Number.isFinite(occurrenceBoundary(entry))) errors.push('Время начала не существует в этой зоне или повторяется: исправьте время либо выберите смещение UTC.');
  return errors;
}
