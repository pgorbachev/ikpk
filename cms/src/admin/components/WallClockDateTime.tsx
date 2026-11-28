import type { ReactNode } from 'react';
import { Field } from '@strapi/design-system';
import { useField } from '@strapi/strapi/admin';
import { occurrenceDay } from '../../seminar-management/occurrence-time.js';
type Props = { name: string; required?: boolean; label?: string; hint?: string; labelAction?: ReactNode; disabled?: boolean };
/** A date is a calendar day; retain the existing datetime API with a stable anchor. */
export default function WallClockDateTime({ name, required, label, hint, labelAction, disabled }: Props) {
  const field = useField(name);
  return <Field.Root name={name} error={field.error} hint={hint} required={required}>
    <Field.Label action={labelAction}>{label}</Field.Label>
    <input name={name} id={name} type="date" disabled={disabled} required={required}
      value={occurrenceDay(field.value)} max="2099-12-31"
      onChange={(event) => field.onChange(name, event.target.value ? `${event.target.value}T00:00:00+03:00` : null)} />
    <Field.Hint /><Field.Error />
  </Field.Root>;
}
