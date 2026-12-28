'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { CircleCheck, Circle } from 'lucide-react';
import { Button, SidePanel } from '@archwayai/ui/ui';
import { FirstRunSyncCard } from './FirstRunSyncCard';

export const SETUP_DISMISSED_KEY = 'archway_crm_onboarding_dismissed_v1';

export function TodayOnboardingChecklist({
  organizationConnected,
  organizationName,
  mailboxCount,
  agentReady,
  onDismiss,
}: {
  organizationConnected: boolean;
  organizationName?: string;
  mailboxCount: number;
  agentReady: boolean;
  onDismiss: () => void;
}) {
  const [toolsOpen, setToolsOpen] = useState(false);
  const [stages, setStages] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    type Pipeline = {is_default:boolean; stages:{name:string; stage_category:string}[]};
    fetch('/api/crm/pipelines', {signal:controller.signal})
      .then(async response => {
        if (!response.ok) return;
        const data: {pipelines: Pipeline[]} = await response.json();
        const pipeline = data.pipelines.find(item => item.is_default) ?? data.pipelines[0];
        if (!controller.signal.aborted && pipeline) {
          setStages(pipeline.stages.filter(stage => stage.stage_category === 'open').map(stage => stage.name).join(', '));
        }
      }).catch(() => { /* The stage list remains accessible through Check stages. */ });
    return () => controller.abort();
  }, []);
  const steps = [
    { label: organizationConnected ? 'Organization connected' : 'Connect your organization', title: organizationConnected ? 'Your organization is connected' : 'Connect your organization', detail: organizationConnected ? (organizationName ? organizationName + ', from Archway Console' : 'Connected through Archway Console') : 'Manage your organization in CRM settings',
      action: organizationConnected ? 'Done' : 'Open settings', href: '/catalog', done: organizationConnected },
    { label: 'Bring in your companies', title: 'Bring in your companies', detail: 'Add companies from a CSV file', action: 'Import a file',
      href: '/directory/company?task=import' },
    { label: 'Connect email', title: 'Connect your email', detail: 'Messages with your companies are then saved on their pages', action: 'Connect email',
      href: '/governance?section=mailboxes', done: mailboxCount > 0 },
    { label: 'Check stages', title: 'Check your stages', detail: stages || 'Check how deals move through your pipeline', action: 'Check stages', href: '/pipeline/stages' },
    { label: 'Invite people', title: 'Invite your team', detail: 'Each person can see only their own deals, or everyone’s, depending on access', action: 'Invite people',
      href: '/catalog?tab=rbac&view=Teams%20and%20areas' },
  ];
  const completed = steps.filter(step => step.done).length;

  return (
    <div className="crm-section">
      <section className="crm-section" aria-label="Set up CRM">
        <div className="crm-section-head">
          <div className="crm-today-section-label">
            <h2>Set up CRM</h2>
            <span className="crm-muted">{completed} of {steps.length} done</span><span className="crm-muted">Only verified steps count as done</span>
          </div>
          <Button variant="ghost" size="sm" aria-label="More setup tools" onClick={() => setToolsOpen(true)}>…</Button>
        </div>
        <ol className="crm-setup-steps">
          {steps.map(step => <li key={step.title}>
            <div className="crm-step-description">
              {step.done ? <CircleCheck size={20} fill="currentColor" stroke="var(--ds-card)" aria-label="Done"/> : <Circle size={20} stroke="var(--ds-line)" aria-label="To do"/>}
              <div><strong>{step.title}</strong><div className="crm-muted">{step.detail}</div></div>
            </div>
            <div className="crm-panel-buttons">{step.action === 'Done' ? <span className="crm-muted">Done</span> :
              <Link href={step.href} className="crm-btn crm-btn-sm">{step.action}</Link>}
              {step.action === 'Import a file' && <Link href="/directory/company" className="crm-btn crm-btn-sm crm-btn-primary">Add companies</Link>}
            </div>
          </li>)}
          <li>
            <div className="crm-panel-buttons">
              <span className="crm-muted">Website form setup is next.</span>
              <Link href="/catalog?tab=forms" className="crm-btn crm-btn-sm">Open Forms</Link>
            </div>
            <Button variant="secondary" size="sm" onClick={onDismiss}>Dismiss setup</Button>
          </li>
        </ol>
      </section>
      <section className="crm-section" aria-label="After setup">
        <div className="crm-today-section-label"><h2>After that</h2><span className="crm-muted">Today shows only what needs you</span></div>
        <div className="crm-setup-next">
          <div className="crm-card"><strong>Needs your decision</strong><span>Quotes that wait for your yes.</span></div>
          <div className="crm-card"><strong>To do</strong><span>Tasks, meetings and the next step for each deal.</span></div>
        </div>
      </section>
      {toolsOpen && <SidePanel title="More setup tools" onClose={() => setToolsOpen(false)}>
        <div className="grid gap-3">
          <strong>Setup steps · {completed} of {steps.length} done</strong>
          <ol className="crm-runs">
            {steps.map(step => <li key={step.href}>{step.title} · {step.done ? 'Done' : 'Not confirmed'}</li>)}
          </ol>
          <span>Next · {steps.find(step => !step.done)?.title ?? 'Review setup'}</span>
          <Link href="/directory/company?task=import" className="crm-btn crm-btn-sm">Import a file</Link>
          <Link href="/pipeline" className="crm-btn crm-btn-sm">Open deals</Link>
          <Link href="/governance" className="crm-btn crm-btn-sm">Open agents</Link>
          <Link href="/governance?section=agents&view=Agent%20tests" className="crm-btn crm-btn-sm">Open agent tests</Link>
          <span className="text-[13px] text-ds-muted">{agentReady ? 'An agent has passed its tests.' : 'Check whether an agent has passed its tests.'}</span>
          <FirstRunSyncCard/>
        </div>
      </SidePanel>}
    </div>
  );
}
