'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  ArrowRight,
  Calendar,
  ChevronDown,
  ChevronUp,
  Circle,
  CircleCheck,
  Mail,
  Radar,
  Send,
  X,
  Database,
} from 'lucide-react';
import { MailboxBackfillAndDiagnosticCard } from './MailboxBackfillAndDiagnosticCard';

interface ConnectedMailboxSummary {
  id: string;
  email_address: string;
  provider: string;
  status: string;
}

interface SyncReadinessPayload {
  score_pct: number;
  completed_count: number;
  total_count: number;
  next_action: string;
  checks: {
    mailbox_connected: boolean;
    calendar_connected: boolean;
    auto_enrich_enabled: boolean;
    slack_connected: boolean;
    web_capture_live: boolean;
  };
  counts: {
    mailboxes: number;
    calendars: number;
    active_forms_or_trackers: number;
  };
}

const DISMISS_KEY = 'archway_crm_sync_wizard_dismissed_v1';

export function FirstRunSyncCard() {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [visible, setVisible] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [readiness, setReadiness] = useState<SyncReadinessPayload | null>(null);
  const [connectedMailboxes, setConnectedMailboxes] = useState<ConnectedMailboxSummary[]>([]);
  const [enablingEnrich, setEnablingEnrich] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    try {
      if (window.localStorage.getItem(DISMISS_KEY) !== null) return;
    } catch {
      // Storage blocked; show cleanly
    }
    setVisible(true);
    let cancelled = false;
    fetch('/api/crm/workspace/sync-readiness')
      .then((r) => (r.ok ? r.json() : null))
      .then((json: { ok?: boolean; readiness?: SyncReadinessPayload } | null) => {
        if (cancelled) return;
        if (json?.ok && json.readiness) {
          setReadiness(json.readiness);
          if (json.readiness.checks.mailbox_connected) {
            void fetch('/api/crm/mailboxes')
              .then((mr) => (mr.ok ? mr.json() : null))
              .then((mJson: { ok?: boolean; mailboxes?: ConnectedMailboxSummary[] } | null) => {
                if (cancelled || !mJson?.ok || !Array.isArray(mJson.mailboxes)) return;
                setConnectedMailboxes(
                  mJson.mailboxes.filter((m) => m.status === 'active' && m.provider !== 'bcc'),
                );
              })
              .catch(() => {});
          }
        } else {
          setFailed(true);
        }
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  if (visible && failed) return <div role="alert" className="crm-panel-buttons">
    <span>Could not check connected tools.</span>
    <button type="button" className="crm-btn" onClick={() => {
      setFailed(false);
      setAttempt(value => value + 1);
    }}>Try again</button>
  </div>;
  if (!visible || !readiness) return null;
  if (readiness.completed_count >= readiness.total_count) return null;

  const dismiss = () => {
    setVisible(false);
    try {
      window.localStorage.setItem(DISMISS_KEY, '1');
    } catch {
      // Ignore blocked storage
    }
  };

  const handleEnableAutoEnrich = async () => {
    setEnablingEnrich(true);
    setNotice(null);
    try {
      const res = await fetch('/api/crm/enrichment/policy', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ auto_enrich_on_create: true }),
      });
      if (res.ok) {
        setReadiness((prev) =>
          prev
            ? {
                ...prev,
                completed_count: prev.checks.auto_enrich_enabled ? prev.completed_count : prev.completed_count + 1,
                score_pct: Math.round(
                  ((prev.checks.auto_enrich_enabled ? prev.completed_count : prev.completed_count + 1) / prev.total_count) * 100,
                ),
                checks: { ...prev.checks, auto_enrich_enabled: true },
              }
            : prev,
        );
        setNotice('Enabled automatic domain and company enrichment on new records.');
      } else {
        setNotice('Connect live CRM admin credentials to persist auto-enrichment policy.');
      }
    } catch {
      setNotice('Could not reach enrichment policy endpoint right now.');
    } finally {
      setEnablingEnrich(false);
    }
  };

  const items = [
    {
      id: 'mailbox',
      done: readiness.checks.mailbox_connected,
      icon: <Mail size={14} aria-hidden />,
      title: 'Connect Gmail, Microsoft 365, or IMAP',
      detail: readiness.checks.mailbox_connected
        ? `${readiness.counts.mailboxes} active mailbox${readiness.counts.mailboxes === 1 ? '' : 'es'} syncing`
        : 'Sync buyer threads & auto-create contacts',
      href: '/governance?section=connectors',
      cta: 'Connect',
    },
    {
      id: 'calendar',
      done: readiness.checks.calendar_connected,
      icon: <Calendar size={14} aria-hidden />,
      title: 'Connect Calendar & Free-Busy Booking',
      detail: readiness.checks.calendar_connected
        ? `${readiness.counts.calendars} calendar${readiness.counts.calendars === 1 ? '' : 's'} linked`
        : 'Enable instant meeting prep & /book links',
      href: '/catalog?tab=calendars',
      cta: 'Configure',
    },
    {
      id: 'enrich',
      done: readiness.checks.auto_enrich_enabled,
      icon: <Database size={14} aria-hidden />,
      title: 'Auto-Enrich New Domains & Leads',
      detail: readiness.checks.auto_enrich_enabled
        ? 'Active on every new company and web lead'
        : 'Populate industry, stack & company context automatically',
      href: '/catalog?tab=capture_rules',
      cta: 'Enable now',
      action: !readiness.checks.auto_enrich_enabled ? handleEnableAutoEnrich : undefined,
    },
    {
      id: 'slack',
      done: readiness.checks.slack_connected,
      icon: <Send size={14} aria-hidden />,
      title: 'Connect Slack Interactive Approvals',
      detail: readiness.checks.slack_connected
        ? 'Block Kit Speed-to-Lead & /today approvals live'
        : 'Approve Tier 1 outreach drafts straight from Slack',
      href: '/governance?section=connectors',
      cta: 'Setup Slack',
    },
    {
      id: 'web',
      done: readiness.checks.web_capture_live,
      icon: <Radar size={14} aria-hidden />,
      title: 'Install archway.js & Pricing Estimator',
      detail: readiness.checks.web_capture_live
        ? `${readiness.counts.active_forms_or_trackers} capture link${readiness.counts.active_forms_or_trackers === 1 ? '' : 's'} active`
        : 'Track Viewed vs. Skipped buyer pages & self-serve quotes',
      href: '/catalog?tab=forms',
      cta: 'Open Studio',
    },
  ];

  const nextItem = items.find((i) => !i.done) ?? items[0]!;

  return (
    <section className="crm-onboarding-strip" aria-label="Connect your tools">
      <div className="crm-onboarding-strip-row">
        <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
          <strong style={{ fontSize: '0.8125rem', fontWeight: 600 }}>Connect your tools</strong>
          <span className="crm-pill crm-num">
            {readiness.completed_count} of {readiness.total_count} ready ({readiness.score_pct}%)
          </span>
          {!expanded && (
            <Link
              href={nextItem.href}
              className="crm-muted"
              style={{ display: 'inline-flex', alignItems: 'center', gap: '0.3125rem', fontSize: '0.8125rem', textDecoration: 'none' }}
            >
              <span>Next: {nextItem.title}</span>
              <ArrowRight size={12} aria-hidden />
            </Link>
          )}
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.25rem' }}>
          <button
            type="button"
            className="crm-btn crm-btn-ghost crm-btn-sm"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            {expanded ? 'Hide setup' : 'Show connections'}
          </button>
          <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" aria-label="Dismiss sync setup" onClick={dismiss}>
            <X size={13} />
          </button>
        </div>
      </div>

      {notice && (
        <div
          className="crm-subtle-banner"
          role="status"
          style={{ backgroundColor: 'var(--ds-success-soft)', color: 'var(--ds-success)' }}
        >
          <span>{notice}</span>
        </div>
      )}

      {expanded && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 15rem), 1fr))',
            gap: '0.5rem',
          }}
        >
          {items.map((item) => (
            <div
              key={item.id}
              style={{
                padding: '0.625rem 0.75rem',
                borderRadius: '8px',
                border: '1px solid var(--ds-line)',
                backgroundColor: 'var(--ds-card)',
                display: 'flex',
                alignItems: 'flex-start',
                justifyContent: 'space-between',
                gap: '0.5rem',
                minWidth: 0,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0.5rem', minWidth: 0 }}>
                {item.done ? (
                  <CircleCheck size={15} style={{ color: 'var(--ds-success)', marginTop: '0.125rem', flexShrink: 0 }} aria-label="Done" />
                ) : (
                  <Circle size={15} style={{ color: 'var(--ds-muted)', marginTop: '0.125rem', flexShrink: 0 }} aria-label="Pending" />
                )}
                <div style={{ display: 'grid', gap: '0.125rem', minWidth: 0 }}>
                  <strong style={{ fontSize: '0.8125rem', display: 'inline-flex', alignItems: 'center', gap: '0.3125rem' }}>
                    {item.icon}
                    <span>{item.title}</span>
                  </strong>
                  <span className="crm-dim" style={{ fontSize: '0.75rem' }}>{item.detail}</span>
                </div>
              </div>
              {!item.done && (
                item.action ? (
                  <button
                    type="button"
                    className="crm-btn crm-btn-sm"
                    style={{ flexShrink: 0 }}
                    disabled={enablingEnrich}
                    onClick={() => void item.action!()}
                  >
                    {enablingEnrich ? 'Enabling...' : item.cta}
                  </button>
                ) : (
                  <Link href={item.href} className="crm-btn crm-btn-sm" style={{ flexShrink: 0 }}>
                    {item.cta}
                  </Link>
                )
              )}
            </div>
          ))}
        </div>
      )}

      {expanded && connectedMailboxes.length > 0 && (
        <div style={{ marginTop: '0.5rem' }}>
          <MailboxBackfillAndDiagnosticCard
            mailboxId={connectedMailboxes[0]!.id}
            emailAddress={connectedMailboxes[0]!.email_address}
            provider={connectedMailboxes[0]!.provider}
            compact
          />
        </div>
      )}
    </section>
  );
}
