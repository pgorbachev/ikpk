import type { ReactNode } from 'react';
import { Field } from '@strapi/design-system';
import { useField } from '@strapi/strapi/admin';
type Props = { name: string; required?: boolean; label?: string; hint?: string; labelAction?: ReactNode; disabled?: boolean };
export default function OccurrenceStartTime({ name, required, label, hint, labelAction, disabled }: Props) {
  const field = useField(name), online = useField('isOnline'), offset = useField('startTimeOffset');
  const change = (value: string | null) => { field.onChange(name, value); offset.onChange('startTimeOffset', null); };
  return <Field.Root id={name} name={name} error={field.error} hint={hint} required={required}>
    <Field.Label action={labelAction}>{label}{online.value === true ? ' (МСК)' : ' (местное время города)'}</Field.Label>
    <input id={name} name={name} aria-describedby={[hint && `${name}-hint`, field.error && `${name}-error`].filter(Boolean).join(' ') || undefined} type="time" step="60" disabled={disabled} value={field.value ?? ''}
      onChange={(event) => change(event.target.value || null)} />
    <button type="button" disabled={disabled || !field.value} onClick={() => change(null)}>Очистить время</button>
    <Field.Hint /><Field.Error />
  </Field.Root>;
}
