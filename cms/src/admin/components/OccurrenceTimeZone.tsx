import { useEffect, useRef, type ReactNode } from 'react';
import { Field, TextInput } from '@strapi/design-system';
import { useField } from '@strapi/strapi/admin';
import { CITY_TIME_ZONES } from '../../seminar-management/occurrence-time.js';
type Props = { name: string; required?: boolean; label?: string; hint?: string; labelAction?: ReactNode; disabled?: boolean };
export default function OccurrenceTimeZone({ name, required, label, hint, labelAction, disabled }: Props) {
  const field = useField(name), online = useField('isOnline'), city = useField('city'), offset = useField('startTimeOffset');
  const key = `${online.value === true}:${city.value ?? ''}`;
  const previous = useRef(key);
  useEffect(() => {
    if (previous.current === key) return;
    previous.current = key;
    field.onChange(name, online.value === true ? 'Europe/Moscow' : null);
    offset.onChange('startTimeOffset', null);
  }, [key, online.value, field.onChange, offset.onChange, name]);
  const suggestion = CITY_TIME_ZONES[typeof city.value === 'string' ? city.value.trim() : ''];
  return <Field.Root name={name} error={field.error} hint={hint} required={required}>
    <Field.Label action={labelAction}>{label}</Field.Label>
    <TextInput name={name} disabled={disabled || online.value === true}
      value={online.value === true ? 'Europe/Moscow' : field.value ?? ''}
      onChange={(event) => field.onChange(name, event.target.value || null)} />
    {online.value !== true && suggestion && <button type="button" disabled={disabled} onClick={() => field.onChange(name, suggestion)}>Подтвердить {suggestion}</button>}
    <Field.Hint /><Field.Error />
  </Field.Root>;
}
