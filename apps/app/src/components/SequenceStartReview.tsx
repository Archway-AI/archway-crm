'use client';

import { Button, Checkbox } from '@archwayai/ui/ui';
import Link from 'next/link';
import { useState } from 'react';

export function SequenceStartReview({ sender, recipient, sequence, busy, unconfirmed, onStart }: {
  sender?: string;
  recipient?: string;
  sequence?: { name: string; subjects: string[]; firstDelay: number | null };
  busy: boolean;
  unconfirmed: boolean;
  onStart: () => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  if (unconfirmed) {
    return (
      <div role="alert" style={{ gridColumn: '1 / -1', overflowWrap: 'anywhere' }}>
        Enrollment in {sequence?.name} was not confirmed. Automatic emails may already be scheduled.{' '}
        <Link href="/inbox?tab=sequences">Check Sequences</Link> before starting again.
      </div>
    );
  }
  if (!sender?.trim() || !recipient?.trim() || !sequence?.subjects.length || sequence.subjects.some(subject => !subject) || sequence.firstDelay == null) {
    return <p role="alert">Check the contact email, sender, timing and email subjects before starting this sequence.</p>;
  }
  const days = sequence.firstDelay;
  return (
    <div className="crm-setting-stack" style={{ gridColumn: '1 / -1', overflowWrap: 'anywhere' }}>
      <strong>{sequence.name} · {sequence.subjects.length} {sequence.subjects.length === 1 ? 'email' : 'emails'}</strong>
      <div>From {sender} to {recipient}</div>
      <ol>{sequence.subjects.map((subject, index) => (
        <li key={index}>Email {index + 1} · {subject}</li>
      ))}</ol>
      <p>{days === 0 ? 'The first email can go out immediately.' :
        'The first email is scheduled in ' + days + (days === 1 ? ' day.' : ' days.')}
        {' '}For approval before each email, enroll from Inbox instead.</p>
      <label className="crm-panel-buttons">
        <Checkbox checked={confirmed} disabled={busy} onCheckedChange={value => setConfirmed(value === true)} />
        I agree to send these emails automatically without individual approval.
      </label>
      <Button type="button" variant="ink" disabled={busy || !confirmed} onClick={() => {
        if (!confirmed || busy) return;
        setConfirmed(false);
        onStart();
      }}>{busy ? 'Enrolling...' : 'Start sequence'}</Button>
    </div>
  );
}
