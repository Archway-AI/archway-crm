'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Bot, Check, Copy, Mail, RefreshCw, Upload, X } from 'lucide-react';

export const FIRST_RUN_ONBOARDING_DISMISSED_KEY = 'archway_crm_onboarding_dismissed_v1';
export const MCP_CONFIG_CLI_COMMAND = 'archway-crm mcp-config --client claude';

export interface FirstRunOnboardingBriefing {
  summary?: {
    openDealsCount?: number;
    rottingDealsCount?: number;
    openTasksCount?: number;
    pendingDecisionsCount?: number;
  } | null;
  pendingQuotes?: ReadonlyArray<unknown> | null;
  agentProposals?: ReadonlyArray<unknown> | null;
  rottingDeals?: ReadonlyArray<unknown> | null;
  openTasks?: ReadonlyArray<unknown> | null;
  recentActivities?: ReadonlyArray<unknown> | null;
  upcomingBookings?: ReadonlyArray<unknown> | null;
}

export function shouldShowFirstRunOnboarding(
  briefing: FirstRunOnboardingBriefing | null | undefined,
  dismissed: boolean,
): boolean {
  if (dismissed || !briefing) return false;
  const openDealsCount = briefing.summary?.openDealsCount ?? 0;
  const rottingDealsCount = briefing.summary?.rottingDealsCount ?? 0;
  const openTasksCount = briefing.summary?.openTasksCount ?? 0;
  const pendingDecisionsCount = briefing.summary?.pendingDecisionsCount ?? 0;
  const pendingQuotesCount = briefing.pendingQuotes?.length ?? 0;
  const agentProposalsCount = briefing.agentProposals?.length ?? 0;
  const rottingDealsLength = briefing.rottingDeals?.length ?? 0;
  const openTasksLength = briefing.openTasks?.length ?? 0;
  const recentActivitiesCount = briefing.recentActivities?.length ?? 0;
  const upcomingBookingsCount = briefing.upcomingBookings?.length ?? 0;

  return (
    openDealsCount === 0 &&
    rottingDealsCount === 0 &&
    openTasksCount === 0 &&
    pendingDecisionsCount === 0 &&
    pendingQuotesCount === 0 &&
    agentProposalsCount === 0 &&
    rottingDealsLength === 0 &&
    openTasksLength === 0 &&
    recentActivitiesCount === 0 &&
    upcomingBookingsCount === 0
  );
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand copy fallback.
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export interface FirstRunOnboardingChecklistProps {
  previewMode?: boolean;
  onDismiss?: () => void;
  onReloadSampleWorkspace?: () => void;
}

export function FirstRunOnboardingChecklist({
  previewMode = false,
  onDismiss,
  onReloadSampleWorkspace,
}: FirstRunOnboardingChecklistProps) {
  const [copied, setCopied] = useState(false);

  const handleDismiss = () => {
    try {
      window.localStorage.setItem(FIRST_RUN_ONBOARDING_DISMISSED_KEY, '1');
    } catch {
      // Dismissal still applies for the current session.
    }
    onDismiss?.();
  };

  const handleCopyCommand = async () => {
    const ok = await copyTextWithFallback(MCP_CONFIG_CLI_COMMAND);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleReloadSample = () => {
    if (onReloadSampleWorkspace) {
      onReloadSampleWorkspace();
      return;
    }
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  return (
    <section
      className="crm-card"
      aria-label="First-run setup checklist"
      style={{ gap: '0.875rem' }}
    >
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: '0.75rem',
        }}
      >
        <div style={{ display: 'grid', gap: '0.1875rem', minWidth: 0 }}>
          <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600 }}>
            Set up your workspace
          </h2>
          <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
            Complete three steps to import your pipeline, connect email, and wire your AI agent.
          </p>
        </div>
        <button
          type="button"
          className="crm-btn crm-btn-ghost crm-btn-sm"
          onClick={handleDismiss}
        >
          <X size={13} aria-hidden="true" />
          Dismiss checklist
        </button>
      </div>

      <ol
        style={{
          listStyle: 'none',
          margin: 0,
          padding: 0,
          display: 'grid',
          gap: '0.625rem',
        }}
      >
        <li
          style={{
            padding: '0.75rem 0.875rem',
            borderRadius: '8px',
            border: '1px solid var(--ds-line)',
            backgroundColor: 'var(--ds-subtle)',
            display: 'grid',
            gap: '0.5rem',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Upload size={15} aria-hidden="true" />
            <strong style={{ fontSize: '0.875rem' }}>1. Import or create your pipeline</strong>
          </div>
          <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
            Import companies, contacts, and deals using Migration Studio v2 for HubSpot, Salesforce,
            Attio, Folk, and Apollo CSVs with rollback, or add deals in Pipeline.
          </p>
          <div className="crm-panel-buttons">
            <Link href="/directory/company?task=import" className="crm-btn crm-btn-sm crm-btn-primary">
              Import CSVs
            </Link>
            <Link href="/pipeline" className="crm-btn crm-btn-sm">
              Open pipeline
            </Link>
            {previewMode && (
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                onClick={handleReloadSample}
              >
                <RefreshCw size={13} aria-hidden="true" />
                Reload sample workspace
              </button>
            )}
          </div>
        </li>

        <li
          style={{
            padding: '0.75rem 0.875rem',
            borderRadius: '8px',
            border: '1px solid var(--ds-line)',
            backgroundColor: 'var(--ds-subtle)',
            display: 'grid',
            gap: '0.5rem',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Mail size={15} aria-hidden="true" />
            <strong style={{ fontSize: '0.875rem' }}>
              2. Connect a mailbox and test reply routing
            </strong>
          </div>
          <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
            Connect Gmail, Microsoft 365, or IMAP/SMTP and run the one-click reply-routing
            self-test.
          </p>
          <div className="crm-panel-buttons">
            <Link href="/governance?section=mailboxes" className="crm-btn crm-btn-sm">
              Connect mailbox
            </Link>
          </div>
        </li>

        <li
          style={{
            padding: '0.75rem 0.875rem',
            borderRadius: '8px',
            border: '1px solid var(--ds-line)',
            backgroundColor: 'var(--ds-subtle)',
            display: 'grid',
            gap: '0.5rem',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <Bot size={15} aria-hidden="true" />
            <strong style={{ fontSize: '0.875rem' }}>3. Connect your AI agent over MCP</strong>
          </div>
          <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
            Mint a scoped agent key in Governance, then generate your local MCP client config.
          </p>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '0.5rem',
              padding: '0.4375rem 0.625rem',
              borderRadius: '6px',
              border: '1px solid var(--ds-line)',
              backgroundColor: 'var(--ds-card)',
            }}
          >
            <code
              style={{
                fontFamily: 'var(--font-geist-mono), ui-monospace, monospace',
                fontSize: '0.75rem',
                overflowWrap: 'anywhere',
              }}
            >
              {MCP_CONFIG_CLI_COMMAND}
            </code>
            <button
              type="button"
              className="crm-btn crm-btn-ghost crm-btn-sm"
              onClick={() => void handleCopyCommand()}
            >
              {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
              {copied ? 'Copied' : 'Copy command'}
            </button>
          </div>
          <div className="crm-panel-buttons">
            <Link href="/governance" className="crm-btn crm-btn-sm">
              Mint agent key
            </Link>
          </div>
        </li>
      </ol>
    </section>
  );
}
