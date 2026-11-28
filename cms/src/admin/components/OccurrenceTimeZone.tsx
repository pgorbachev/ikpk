import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Field, TextInput } from '@strapi/design-system';
import { useField } from '@strapi/strapi/admin';
import { CITY_TIME_ZONES } from '../../seminar-management/occurrence-time.js';
type Props = { name: string; required?: boolean; label?: string; hint?: string; labelAction?: ReactNode; disabled?: boolean };
export default function OccurrenceTimeZone({ name, required, label, hint, labelAction, disabled }: Props) {
  const field = useField(name), online = useField('isOnline'), city = useField('city'), offset = useField('startTimeOffset'), clock = useField('startTime');
  const suggestion = online.value === true ? 'Europe/Moscow' : CITY_TIME_ZONES[typeof city.value === 'string' ? city.value.trim() : ''];
  const [pendingZone, setPendingZone] = useState<string>(field.value ?? suggestion ?? '');
  const key = `${online.value === true}:${city.value ?? ''}`;
  const previous = useRef(key);
  useEffect(() => {
    if (previous.current === key) return;
    previous.current = key;
    field.onChange(name, null);
    offset.onChange('startTimeOffset', null);
    setPendingZone(suggestion ?? '');
  }, [key, suggestion, field.onChange, offset.onChange, name]);
  const confirm = () => {
    field.onChange(name, pendingZone || null);
    // Re-submit the displayed clock alongside the explicitly confirmed zone.
    clock.onChange('startTime', clock.value || null);
  };
  const confirmedClock = clock.value ? `${clock.value}${online.value === true ? ' МСК' : ` в ${pendingZone}`}` : `часовой пояс ${pendingZone}`;
  return <Field.Root id={name} name={name} error={field.error} hint={hint} required={required}>
    <Field.Label action={labelAction}>{label}</Field.Label>
    <TextInput name={name} disabled={disabled || online.value === true}
      value={pendingZone}
      onChange={(event) => { setPendingZone(event.target.value); field.onChange(name, null); offset.onChange('startTimeOffset', null); }} />
    {pendingZone && <button type="button" disabled={disabled} onClick={confirm}>Подтвердить {confirmedClock}</button>}
    <Field.Hint /><Field.Error />
  </Field.Root>;
}
