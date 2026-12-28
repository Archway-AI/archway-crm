'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { PageActions } from '@archwayai/ui/frame';
import { Ellipsis } from 'lucide-react';
import { Popover, PopoverContent, PopoverTrigger, Button } from '@archwayai/ui/ui';
import { NewRecord, useDirectoryAccess } from './TitleTools';

export function DirectoryTask({ title, objectSlug, onClose, busy, actions, menu, children }: {
  title: string;
  objectSlug?: string;
  onClose: () => void;
  busy: boolean;
  actions?: ReactNode;
  menu?: ReactNode;
  children: ReactNode;
}) {
  const access = useDirectoryAccess();
  const parent = objectSlug === 'company' ? 'Companies' : objectSlug === 'person' ? 'People' : objectSlug === 'deal' ? 'Deals' : 'Records';
  const page = useRef<HTMLElement>(null);
  useEffect(() => { page.current?.focus(); }, []);
  return (
    <section ref={page} aria-label={title} tabIndex={-1} className="crm-runs"
      onKeyDown={event => {
        if (event.key === 'Escape' && !event.defaultPrevented && !busy) onClose();
      }}>
      <PageActions title={title} back={busy ? null : {label:parent, href:'/directory/' + encodeURIComponent(objectSlug ?? 'company')}}>
        {actions}
        <Popover>
          <PopoverTrigger asChild><Button variant="ghost" aria-label="More" disabled={busy}><Ellipsis size={16}/></Button></PopoverTrigger>
          <PopoverContent align="end">{!access.paused && <NewRecord/>}{menu}</PopoverContent>
        </Popover>
      </PageActions>
      {access.recovery}
      {children}
    </section>
  );
}
