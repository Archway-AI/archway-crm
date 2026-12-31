'use client';

import {Button, SidePanel, Tabs, TabsList, TabsTrigger} from '@archwayai/ui/ui';
import type {FrameNav} from '@archwayai/ui/frame';
import {mayLeaveDraft, useDraftNavigation, useDraftTabGuard} from '@/lib/draft-navigation';
import {useRouter} from 'next/navigation';
import type {ReactNode} from 'react';

const sections = [
  ['Records', [['pipelines','Stages'], ['studio','Fields and objects'], ['products','Products and prices'], ['forms','Forms']]],
  ['Work', [['capture_rules','Rules'], ['knowledge','Playbooks'], ['calendars','Calendar'], ['playbooks','Alerts']]],
  ['Control', [['rbac','Roles'], ['mailboxes','Mail and services'], ['runtime','Developers']]],
] as const;

export function settingsNav(tab: string): FrameNav {
  return {
    kind:'menu', back:{label:'CRM',href:'/today'},
    currentId:['price_books','fx_rates'].includes(tab) ? 'products' : tab,
    groups:sections.map(([label,items]) => ({label,items:items.map(([id,name]) => ({
      id, label:name, icon:({pipelines:'trend',studio:'grid',products:'box',forms:'page',capture_rules:'flow',knowledge:'book',calendars:'clock',playbooks:'warning',rbac:'people',mailboxes:'mail',runtime:'chain'} as const)[id], href:['mailboxes','runtime'].includes(id) ? '/governance?section='+id : '/catalog?tab='+id,
    }))})),
  };
}

export function SettingsTabs({title, value, items}: {title:string; value:string; items:string[][]}) {
  const router = useRouter();
  const leave = useDraftTabGuard();
  return <Tabs value={value} onValueChange={next => {
    if (next !== value && leave()) router.push('/catalog?tab='+next);
  }}>
    <TabsList variant="page" aria-label={title}>
      {items.map(([key,label]) => <TabsTrigger key={key} value={key}>{label}</TabsTrigger>)}
    </TabsList>
  </Tabs>;
}

export function SettingsPanel({inlineActions, stackActions, hideCancel, title, busy, submitDisabled, dirty, error, close, children, submit, action = 'Create'}:{
  inlineActions?:boolean; hideCancel?:boolean; stackActions?:boolean; title:string; busy:boolean; submitDisabled?:boolean; dirty:boolean; error:string|null; close:()=>void; children:ReactNode;
  submit:(event:React.FormEvent)=>void; action?:string;
}) {
  useDraftNavigation(dirty);
  const cancel = () => { if (!busy && mayLeaveDraft()) close(); };
  const actions = <div className="crm-panel-buttons" style={stackActions ? {display:"grid",width:"100%",gridTemplateColumns:"1fr"} : undefined}>
    <Button variant="ink" type="submit" form="settings-create" disabled={busy || submitDisabled}>{busy ? 'Saving…' : action}</Button>
    {!hideCancel && <Button type="button" variant="secondary" disabled={busy} onClick={cancel}>Cancel</Button>}
  </div>;
  return <SidePanel title={title} onClose={cancel} footer={inlineActions ? undefined : actions}>
    <form id="settings-create" className="crm-setting-stack" onSubmit={event => {
      event.preventDefault();
      if (!busy && !submitDisabled) submit(event);
    }}>
      {children}
      {error && <p role="alert">{error}</p>}
      {inlineActions && actions}
    </form>
  </SidePanel>;
}

export function SectionTabs({label, items, value, select, counts}:{
  counts?: readonly number[]; label:string; items:readonly string[]; value:string; select:(value:string)=>void;
}) {
  const leave = useDraftTabGuard();
  return <Tabs value={value} onValueChange={next=>{if(next!==value && leave()) select(next);}}>
    <TabsList variant="page" aria-label={label}>
      {items.map((item,index)=><TabsTrigger key={item} value={item}>
        {counts?.[index] == null ? item : <><span>{item}</span><small className="crm-dim" aria-hidden>{counts[index]}</small></>}
      </TabsTrigger>)}
    </TabsList>
  </Tabs>;
}

export function ListRefresh({disabled,refresh}:{disabled:boolean;refresh:()=>void}) {
  return <details className="crm-more"><summary>More</summary>
    <div className="crm-menu-popover"><button type="button" disabled={disabled} onClick={event=>{
      event.currentTarget.closest('details')?.removeAttribute('open');
      refresh();
    }}>Refresh</button></div>
  </details>;
}
