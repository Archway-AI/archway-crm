'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { CircleCheck, Circle } from 'lucide-react';
import { Button, SidePanel } from '@archwayai/ui/ui';
import { FirstRunSyncCard } from './FirstRunSyncCard';

export const SETUP_DISMISSED_KEY = 'archway_crm_onboarding_dismissed_v1';
export const SETUP_MAILBOX_SKIPPED_KEY = 'archway_crm_onboarding_mailbox_skipped_v1';

export interface TodayOnboardingChecklistProps {
  organizationConnected: boolean;
  organizationName?: string;
  companyCount?: number;
  personCount?: number;
  mailboxCount: number;
  mailboxSkipped?: boolean;
  dealCount?: number;
  taskCount?: number;
  proposalCount?: number;
  agentReady: boolean;
  onDismiss: () => void;
}

export function TodayOnboardingChecklist({
  organizationConnected,
  organizationName,
  companyCount = 0,
  personCount = 0,
  mailboxCount,
  mailboxSkipped = false,
  dealCount = 0,
  taskCount = 0,
  proposalCount = 0,
  agentReady,
  onDismiss,
}: TodayOnboardingChecklistProps) {
  const [toolsOpen, setToolsOpen] = useState(false);
  const [stages, setStages] = useState('');
  const [localMailboxSkipped, setLocalMailboxSkipped] = useState(mailboxSkipped);

  useEffect(() => {
    setLocalMailboxSkipped(mailboxSkipped);
  }, [mailboxSkipped]);

  useEffect(() => {
    if (mailboxSkipped) return;
    try {
      if (typeof window !== 'undefined' && window.localStorage.getItem(SETUP_MAILBOX_SKIPPED_KEY) === '1') {
        setLocalMailboxSkipped(true);
      }
    } catch {
      // Ignore storage access restrictions in private browsing.
    }
  }, [mailboxSkipped]);

  useEffect(() => {
    const controller = new AbortController();
    type Pipeline = { is_default: boolean; stages: { name: string; stage_category: string }[] };
    fetch('/api/crm/pipelines', { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return;
        const data: { pipelines: Pipeline[] } = await response.json();
        const pipeline = data.pipelines.find((item) => item.is_default) ?? data.pipelines[0];
        if (!controller.signal.aborted && pipeline) {
          setStages(
            pipeline.stages
              .filter((stage) => stage.stage_category === 'open')
              .map((stage) => stage.name)
              .join(', '),
          );
        }
      })
      .catch(() => {
        /* The stage list remains accessible through Check stages. */
      });
    return () => controller.abort();
  }, []);

  const handleSkipMailbox = () => {
    setLocalMailboxSkipped(true);
    try {
      if (typeof window !== 'undefined') {
        window.localStorage.setItem(SETUP_MAILBOX_SKIPPED_KEY, '1');
      }
    } catch {
      // Skip still applies during this visit.
    }
  };

  const customerCount = Math.max(0, companyCount) + Math.max(0, personCount);
  const customerDone = customerCount > 0;
  const mailboxConnected = mailboxCount > 0;
  const mailboxDone = mailboxConnected || localMailboxSkipped;
  const pipelineActivityCount = Math.max(0, dealCount) + Math.max(0, taskCount);
  const pipelineDone = pipelineActivityCount > 0;
  const agentDone = Boolean(agentReady) || proposalCount > 0;

  const steps: Array<{
    key: string;
    label: string;
    title: string;
    detail: string;
    action: string;
    href: string;
    done: boolean;
    secondaryAction?: { label: string; href: string };
    allowMailboxSkip?: boolean;
  }> = [
    {
      key: 'organization',
      label: organizationConnected ? 'Organization connected' : 'Connect your organization',
      title: organizationConnected ? 'Your organization is connected' : 'Connect your organization',
      detail: organizationConnected
        ? organizationName
          ? `${organizationName}, from Archway Console`
          : 'Connected through Archway Console'
        : 'Manage your organization in CRM settings',
      action: organizationConnected ? 'Done' : 'Open settings',
      href: '/catalog',
      done: Boolean(organizationConnected),
    },
    {
      key: 'customers',
      label: customerDone ? 'Customers added' : 'Bring in your companies',
      title: customerDone ? 'Customers ready in your CRM' : 'Bring in your companies',
      detail: customerDone
        ? `${customerCount} customer ${customerCount === 1 ? 'record' : 'records'} persisted in your workspace`
        : 'Import companies from a CSV file or add your first customer',
      action: customerDone ? 'Done' : 'Import a file',
      href: '/directory/company?task=import',
      done: customerDone,
      secondaryAction: customerDone ? undefined : { label: 'Add companies', href: '/directory/company' },
    },
    {
      key: 'email',
      label: mailboxConnected ? 'Email connected' : localMailboxSkipped ? 'Email skipped' : 'Connect email',
      title: mailboxConnected
        ? 'Email mailbox connected'
        : localMailboxSkipped
          ? 'Email setup skipped for now'
          : 'Connect your email',
      detail: mailboxConnected
        ? `${mailboxCount} ${mailboxCount === 1 ? 'mailbox' : 'mailboxes'} syncing customer threads`
        : localMailboxSkipped
          ? 'Connect Gmail, Microsoft 365, or IMAP anytime in Governance'
          : 'Messages with your companies are then saved on their pages',
      action: mailboxConnected ? 'Done' : 'Connect email',
      href: '/governance?section=mailboxes',
      done: mailboxDone,
      allowMailboxSkip: !mailboxDone,
    },
    {
      key: 'pipeline',
      label: pipelineDone ? 'First deal or follow-up created' : 'Create your first deal or follow-up',
      title: pipelineDone ? 'Pipeline activity started' : 'Create your first deal or follow-up',
      detail: pipelineDone
        ? `${pipelineActivityCount} active pipeline ${pipelineActivityCount === 1 ? 'item' : 'items'} tracked${stages ? ` · ${stages}` : ''}`
        : stages
          ? `Add a deal or follow-up task · Stages: ${stages}`
          : 'Add your first deal or follow-up task and review pipeline stages',
      action: pipelineDone ? 'Done' : 'Open deals',
      href: '/pipeline',
      done: pipelineDone,
      secondaryAction: pipelineDone ? undefined : { label: 'Check stages', href: '/pipeline/stages' },
    },
    {
      key: 'agent',
      label: agentDone ? 'AI governance ready' : 'Review agent governance',
      title: agentDone ? 'AI agent governance is ready' : 'Review agent governance',
      detail: agentDone
        ? agentReady
          ? 'An agent has passed its evaluation gate'
          : `${proposalCount} governed agent ${proposalCount === 1 ? 'proposal' : 'proposals'} ready for review`
        : 'Pass an agent evaluation or review a governed draft in Governance',
      action: agentDone ? 'Done' : 'Open governance',
      href: '/governance?section=agents',
      done: agentDone,
    },
  ];

  const completed = steps.filter((step) => step.done).length;
  const percentComplete = Math.round((completed / steps.length) * 100);
  const allComplete = completed === steps.length;

  return (
    <div className="crm-section">
      <section className="crm-section" aria-label="Set up CRM">
        <div className="crm-section-head">
          <div className="crm-today-section-label">
            <h2>Set up CRM</h2>
            <span className="crm-muted">
              {completed} of {steps.length} done ({percentComplete}%)
            </span>
            <span className="crm-muted">
              {allComplete ? 'Setup complete' : 'Only verified steps count as done'}
            </span>
          </div>
          <Button variant="ghost" size="sm" aria-label="More setup tools" onClick={() => setToolsOpen(true)}>
            …
          </Button>
        </div>
        <ol className="crm-setup-steps">
          {steps.map((step) => (
            <li key={step.key}>
              <div className="crm-step-description">
                {step.done ? (
                  <CircleCheck size={20} fill="currentColor" stroke="var(--ds-card)" aria-label="Done" />
                ) : (
                  <Circle size={20} stroke="var(--ds-line)" aria-label="To do" />
                )}
                <div>
                  <strong>{step.title}</strong>
                  <div className="crm-muted">{step.detail}</div>
                </div>
              </div>
              <div className="crm-panel-buttons">
                {step.action === 'Done' ? (
                  <span className="crm-muted">Done</span>
                ) : (
                  <Link href={step.href} className="crm-btn crm-btn-sm">
                    {step.action}
                  </Link>
                )}
                {step.secondaryAction && (
                  <Link href={step.secondaryAction.href} className="crm-btn crm-btn-sm crm-btn-primary">
                    {step.secondaryAction.label}
                  </Link>
                )}
                {step.allowMailboxSkip && (
                  <Button variant="ghost" size="sm" onClick={handleSkipMailbox}>
                    Skip for now
                  </Button>
                )}
              </div>
            </li>
          ))}
          <li>
            <div className="crm-panel-buttons">
              <span className="crm-muted">Optional extras:</span>
              <Link href="/catalog?tab=rbac&view=Teams%20and%20areas" className="crm-btn crm-btn-sm">
                Invite teammates (optional)
              </Link>
              <Link href="/catalog?tab=forms" className="crm-btn crm-btn-sm">
                Open Forms
              </Link>
            </div>
            <Button variant="secondary" size="sm" onClick={onDismiss}>
              {allComplete ? 'Finish setup' : 'Dismiss setup'}
            </Button>
          </li>
        </ol>
      </section>
      <section className="crm-section" aria-label="After setup">
        <div className="crm-today-section-label">
          <h2>After that</h2>
          <span className="crm-muted">Today shows only what needs you</span>
        </div>
        <div className="crm-setup-next">
          <div className="crm-card">
            <strong>Needs your decision</strong>
            <span>Quotes that wait for your yes.</span>
          </div>
          <div className="crm-card">
            <strong>To do</strong>
            <span>Tasks, meetings and the next step for each deal.</span>
          </div>
        </div>
      </section>
      {toolsOpen && (
        <SidePanel title="More setup tools" onClose={() => setToolsOpen(false)}>
          <div className="grid gap-3">
            <strong>
              Setup steps · {completed} of {steps.length} done ({percentComplete}%)
            </strong>
            <ol className="crm-runs">
              {steps.map((step) => (
                <li key={step.key}>
                  {step.title} · {step.done ? 'Done' : 'Not confirmed'}
                </li>
              ))}
            </ol>
            <span>Next · {steps.find((step) => !step.done)?.title ?? 'Setup complete'}</span>
            <Link href="/directory/company?task=import" className="crm-btn crm-btn-sm">
              Import a file
            </Link>
            <Link href="/pipeline" className="crm-btn crm-btn-sm">
              Open deals
            </Link>
            <Link href="/governance" className="crm-btn crm-btn-sm">
              Open agents
            </Link>
            <Link href="/governance?section=agents&view=Agent%20tests" className="crm-btn crm-btn-sm">
              Open agent tests
            </Link>
            <Link href="/catalog?tab=rbac&view=Teams%20and%20areas" className="crm-btn crm-btn-sm">
              Invite teammates (optional)
            </Link>
            <span className="text-[13px] text-ds-muted">
              {agentReady ? 'An agent has passed its tests.' : 'Check whether an agent has passed its tests.'}
            </span>
            <FirstRunSyncCard />
          </div>
        </SidePanel>
      )}
    </div>
  );
}
