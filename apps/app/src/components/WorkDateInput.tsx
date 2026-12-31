'use client';

import { useState, type ComponentProps } from 'react';

export function WorkDateInput({value, ...props}: ComponentProps<'input'> & {value:string}) {
  const [editing, setEditing] = useState(false);
  const date = new Date(value);
  const display = Number.isFinite(date.getTime())
    ? date.toLocaleDateString('en-GB', {day:'numeric', month:'short', year:'numeric', timeZone:'UTC'})
    : value;
  return <input {...props} type={editing ? 'date' : 'text'} value={editing ? value : display}
    onFocus={() => setEditing(true)} onBlur={() => setEditing(false)}/>;
}
