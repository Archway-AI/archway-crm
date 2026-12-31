'use client';

import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, SidePanel } from '@archwayai/ui/ui';
import { type ReactNode, useEffect, useRef, useState } from 'react';

type Question = { comparison?: ReactNode; message: string; action: string; destructive: boolean; panel: boolean };

export function ReviewLines({lines}: {lines:string[]}) {
  return <span style={{display:'grid',gap:'.625rem',overflowWrap:'anywhere'}}>
    {lines.filter(Boolean).map((line,i)=>{
      const split = line.indexOf(' · ');
      return split < 1 ? <span key={i}>{line}</span> :
        <span key={i} style={{display:'grid',gridTemplateColumns:'minmax(0, min(8rem, 42%)) minmax(0, 1fr)',gap:'1rem',paddingInline:'1rem',fontSize:13,lineHeight:'20px'}}>
          <span style={{color:'var(--ds-muted)'}}>{line.slice(0,split)}</span>
          <span style={{textAlign:'right',color:'var(--ds-foreground)'}}>{line.slice(split+3)}</span>
        </span>;
    })}
  </span>;
}

export function useConfirmationKey(open: boolean) {
  const [dialogKey, setDialogKey] = useState(0);
  useEffect(() => {
    if (!open) return;
    // The shared editor becomes a new modal on phones. Keep the pending
    // confirmation last in the modal stack when the viewport changes.
    const panels = new MutationObserver(records => {
      if (records.some(record => Array.from(record.addedNodes).some(node =>
        node instanceof Element && node.matches('.aui-side-panel[aria-modal="true"]')
      ))) setDialogKey(key => key + 1);
    });
    panels.observe(document.body, { childList: true });
    return () => panels.disconnect();
  }, [open]);

  return dialogKey;
}

export function useSettingsReview() {
  const [question, setQuestion] = useState<Question | null>(null);
  const pending = useRef<((approved: boolean) => void) | null>(null);

  useEffect(() => () => {
    pending.current?.(false);
    pending.current = null;
  }, []);

  const dialogKey = useConfirmationKey(Boolean(question && !question.panel));

  function review(action: string, destructive = false, panel = false) {
    return (message: string, comparison?: ReactNode) => new Promise<boolean>(resolve => {
      if (pending.current) return resolve(false);
      pending.current = resolve;
      setQuestion({ comparison, message, action, destructive, panel });
    });
  }

  function finish(approved: boolean) {
    pending.current?.(approved);
    pending.current = null;
    setQuestion(null);
  }

  const [title, ...details] = question?.message.split(/(?<=\?)\s+|\n/) ?? [];
  const dialog = question?.panel ? (
    <SidePanel title={title || question.action} onClose={() => finish(false)} footer={<div className="crm-panel-buttons">
      <Button variant="ink" onClick={() => finish(true)}>{question.action}</Button>
      <Button variant="secondary" onClick={() => finish(false)}>Close</Button>
    </div>}>
      <div className="crm-setting-stack">
        <ReviewLines lines={details}/>{question.comparison}
      </div>
    </SidePanel>
  ) : question && (
    <Dialog key={dialogKey} open onOpenChange={open => { if (!open) finish(false); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription style={{ whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>
            {details.some(Boolean) ? <ReviewLines lines={details}/> : 'Review this change before continuing.'}
          </DialogDescription>
        </DialogHeader>
        {question.comparison}
        <DialogFooter>
          <Button variant="secondary" onClick={() => finish(false)}>Cancel</Button>
          <Button variant={question.destructive ? 'danger' : 'ink'} onClick={() => finish(true)}>{question.action}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
  return { review, dialog };
}
