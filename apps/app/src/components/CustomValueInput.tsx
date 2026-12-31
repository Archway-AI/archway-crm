'use client';

import { useState } from 'react';
import { formatShortDate } from '@/lib/format';

export function CustomValueInput({ id, kind, value, onChange }: {
  id: string;
  kind: string;
  value: string;
  onChange: (next: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const date = kind === 'date';
  const money = kind === 'money';
  const formatted = !editing && value && (date || money);
  const display = formatted && date ? formatShortDate(value)
    : formatted && money && /^\d+(\.\d{1,2})?$/.test(value)
      ? Number(value).toLocaleString('en-US', {maximumFractionDigits: 2})
      : value;
  return <input id={id} className="crm-input crm-num" value={display}
    type={date && !formatted ? 'date' : 'text'} inputMode={money ? 'decimal' : undefined}
    onFocus={() => setEditing(true)} onBlur={() => setEditing(false)}
    onChange={event => onChange(event.target.value)} />;
}
