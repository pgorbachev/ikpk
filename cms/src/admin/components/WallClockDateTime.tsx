import type { ReactNode } from 'react';
import { DateTimePicker, Field } from '@strapi/design-system';
import { useField } from '@strapi/strapi/admin';
import { toWallClockISO } from '../../seminar-management/wall-clock.js';
import { occurrenceDay } from '../../seminar-management/occurrence-time.js';
type Props = { name: string; required?: boolean; label?: string; hint?: string; labelAction?: ReactNode; disabled?: boolean };
/** A date is a calendar day; retain the existing datetime API with a stable anchor. */
export default function WallClockDateTime({ name, required, label, hint, labelAction, disabled }: Props) {
  const field = useField(name);
  if (name === 'endAt') {
    const parsed = field.value ? new Date(field.value) : undefined;
    return <Field.Root id={name} name={name} error={field.error} hint={hint} required={required}>
      <Field.Label action={labelAction}>{label}</Field.Label>
      <DateTimePicker disabled={disabled} clearLabel="Очистить"
        value={parsed && Number.isFinite(parsed.getTime()) ? parsed : undefined}
        maxDate={new Date(2099, 11, 31)}
        onChange={(date) => field.onChange(name, date ? toWallClockISO(date) : null)}
        onClear={() => field.onChange(name, null)} />
      <Field.Hint /><Field.Error />
    </Field.Root>;
  }

  return <Field.Root id={name} name={name} error={field.error} hint={hint} required={required}>
    <Field.Label action={labelAction}>{label}</Field.Label>
    <input name={name} id={name} aria-describedby={[hint && `${name}-hint`, field.error && `${name}-error`].filter(Boolean).join(' ') || undefined} type="date" disabled={disabled} required={required}
      value={occurrenceDay(field.value)} max="2099-12-31"
      onChange={(event) => field.onChange(name, event.target.value ? `${event.target.value}T00:00:00+03:00` : null)} />
    <Field.Hint /><Field.Error />
  </Field.Root>;
}
