'use client';

import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@archwayai/ui/ui';
import { useRef, useState } from 'react';
import { unconfirmedEmail } from '@/lib/delivery';

export function EmailRetry({ recipient, subject, historyHref, review = false, busy, onConfirm }: {
  recipient: string;
  subject?: string;
  historyHref?: string;
  review?: boolean;
  busy: boolean;
  onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <div className="crm-email-retry">
    {!review && <p role="alert">{unconfirmedEmail}</p>}
    <div className="crm-panel-buttons">
      {historyHref && <a className={review ? "crm-btn crm-btn-primary" : undefined} href={historyHref} target="_blank" rel="noopener noreferrer">{review ? 'Check History' : 'Check history'}</a>}
      {review && <Button variant="secondary" disabled>Send</Button>}
      <Button type="button" variant="secondary" ref={trigger} disabled={busy || !recipient.trim()} onClick={event => {
        const form = event.currentTarget.form;
        if (!form || form.reportValidity()) setOpen(true);
      }}>Send again</Button>
    </div>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent onCloseAutoFocus={event => {if (trigger.current) {event.preventDefault(); trigger.current.focus();}}}>
        <DialogTitle>Send the email again?</DialogTitle>
        <DialogDescription>The first email may already have reached {recipient.trim()}. Check History before you send a second copy.</DialogDescription>
        <dl className="crm-plain-facts">
          <dt>To</dt><dd>{recipient.trim()}</dd>
          {subject && <><dt>Subject</dt><dd>{subject}</dd></>}
        </dl>
        <DialogFooter>
          <Button type="button" variant="secondary" onClick={() => setOpen(false)}>Cancel</Button>
          <Button type="button" variant="ink" disabled={busy} onClick={() => {setOpen(false); onConfirm();}}>Send again</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </div>;
}
