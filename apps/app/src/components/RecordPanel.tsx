'use client';

import { useDirectoryAccess } from './TitleTools';

import { Button, SidePanel } from '@archwayai/ui/ui';
import { useDraftNavigation } from '@/lib/draft-navigation';
import { useId, useState, type FormEventHandler, type ReactNode } from 'react';

export function RecordPanel({ submitVariant = 'ink', inlineActions, title, subtitle, children, recordTypeTabs, submit, busy, onSubmit, onClose, blocked, changed, footerControl, footerChanged, cancelLabel, editing = false }: {
  inlineActions?: boolean;
  title: string;
  subtitle?: string;
  children: ReactNode;
  recordTypeTabs?: (confirmSwitch: () => boolean) => ReactNode;
  submit: string;
  submitVariant?: 'ink' | 'secondary';
  busy: boolean;
  editing?: boolean;
  changed?: boolean;
  footerControl?: ReactNode;
  footerChanged?: boolean;
  cancelLabel?: string;
  blocked?: boolean;
  onSubmit: FormEventHandler<HTMLFormElement>;
  onClose: () => void;
}) {
  const access = useDirectoryAccess();
  const formId = useId();
  const [touched, setDirty] = useState(false);
  const dirty = changed ?? (touched || !!footerChanged);
  const close = () => {
    if (!busy && (!dirty || window.confirm('Discard your unsaved changes?'))) onClose();
  };

  useDraftNavigation(dirty);

  const actions = (
      <div className="crm-panel-buttons" style={{width: '100%'}}>
        <Button type="submit" form={formId} variant={submitVariant} disabled={access.paused || busy || blocked}>{busy ? 'Saving…' : submit}</Button>
        {footerControl && <div>{footerControl}</div>}
        {cancelLabel!=="" && <Button type="button" variant={cancelLabel === 'Discard' ? 'ghost' : 'secondary'}
          style={cancelLabel === 'Discard' ? {marginInlineStart:'auto'} : undefined} disabled={busy} onClick={close}>{editing && dirty ? 'Discard' : cancelLabel ?? 'Cancel'}</Button>}
      </div>
  );
  return (
    <SidePanel title={title} subtitle={subtitle} onClose={close} footer={inlineActions ? undefined : actions}>
      {access.recovery}
      <form id={formId} className="crm-record-form" onSubmit={event => {
        if (access.canWrite()) onSubmit(event);
        else event.preventDefault();
      }} onChange={() => setDirty(true)}
        onClick={event => {
          const target = event.target as HTMLElement;
          if (target.closest('[role=option], [aria-pressed]')) setDirty(true);
        }}>
        {recordTypeTabs?.(() => !busy && (!dirty || window.confirm('Switch record type with unsaved changes?')))}
        {children}
        {inlineActions && actions}
      </form>
    </SidePanel>
  );
}
