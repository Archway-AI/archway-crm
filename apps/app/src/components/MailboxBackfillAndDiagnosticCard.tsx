'use client';

import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Clock,
  Copy,
  History,
  Pause,
  Play,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { formatHumanLabel, formatRelativeTime } from '@/lib/format';

export const BACKFILL_WINDOW_OPTIONS = [
  { days: 30 as const, label: '30d' },
  { days: 90 as const, label: '90d' },
  { days: 180 as const, label: '180d' },
  { days: 365 as const, label: '1y' },
  { days: 730 as const, label: '2y' },
];

export type BackfillWindowDays = (typeof BACKFILL_WINDOW_OPTIONS)[number]['days'];

export interface MailboxBackfillJobView {
  id: string;
  mailbox_id: string;
  provider: string;
  status: 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled';
  window_days: number;
  max_messages: number;
  pages_processed: number;
  messages_scanned: number;
  messages_imported: number;
  messages_deduped: number;
  contacts_matched: number;
  retry_after_at: string | null;
  last_error: string | null;
  started_at: string | null;
  completed_at: string | null;
  updated_at: string;
}

export interface ReplyRoutingStatusView {
  mailbox_id: string;
  probe_id: string | null;
  status: string;
  mode: 'signed_reply_domain' | 'mailbox_sync_monitored';
  config_ok: boolean;
  signing_ok: boolean;
  outbound_ok: boolean;
  inbound_verified: boolean;
  shadow_mode?: boolean;
  reply_to_address?: string | null;
  target_address?: string | null;
  outbound_message_id?: string | null;
  sent_at?: string | null;
  verified_at?: string | null;
  round_trip_ms?: number | null;
  remediation_steps: string[];
}

export interface MailboxBackfillAndDiagnosticCardProps {
  mailboxId: string;
  emailAddress?: string;
  provider?: string;
  compact?: boolean;
  initialBackfill?: MailboxBackfillJobView | null;
  initialRoutingStatus?: ReplyRoutingStatusView | null;
  initialBackfillError?: string | null;
  initialRoutingError?: string | null;
  deferLoad?: boolean;
}

export interface InitialMailboxDiagnosticsLoadResult {
  backfill?: { ok: true; job: MailboxBackfillJobView | null } | { ok: false; error: string };
  routing?: { ok: true; status: ReplyRoutingStatusView } | { ok: false; error: string };
}

function formatCountdown(isoTarget: string | null, nowMs: number): string | null {
  if (!isoTarget) return null;
  const targetMs = Date.parse(isoTarget);
  if (!Number.isFinite(targetMs)) return null;
  const diffSec = Math.ceil((targetMs - nowMs) / 1000);
  if (diffSec <= 0) return null;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

function extractApiError(status: number, body: unknown, fallback: string): string {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const rec = body as { error?: { message?: string; code?: string }; message?: string };
    if (rec.error?.message) return `${rec.error.message} (HTTP ${status})`;
    if (rec.message) return `${rec.message} (HTTP ${status})`;
  }
  return `${fallback} (HTTP ${status})`;
}

export async function loadInitialMailboxDiagnostics(opts: {
  mailboxId: string;
  loadBackfill: boolean;
  loadRouting: boolean;
  fetchImpl?: typeof fetch;
}): Promise<InitialMailboxDiagnosticsLoadResult> {
  const fetcher = opts.fetchImpl ?? fetch;
  const [bfRes, rtRes] = await Promise.allSettled([
    opts.loadBackfill
      ? fetcher(`/api/crm/mailboxes/${encodeURIComponent(opts.mailboxId)}/backfill`, { cache: 'no-store' })
      : Promise.resolve(null),
    opts.loadRouting
      ? fetcher(`/api/crm/mailboxes/${encodeURIComponent(opts.mailboxId)}/reply-routing-status`, {
          cache: 'no-store',
        })
      : Promise.resolve(null),
  ]);

  const result: InitialMailboxDiagnosticsLoadResult = {};

  if (opts.loadBackfill) {
    if (bfRes.status === 'rejected') {
      result.backfill = {
        ok: false,
        error:
          bfRes.reason instanceof Error && bfRes.reason.message
            ? bfRes.reason.message
            : 'Network error loading backfill status',
      };
    } else if (bfRes.value) {
      const json = (await bfRes.value.json().catch(() => null)) as {
        ok?: boolean;
        job?: MailboxBackfillJobView | null;
      } | null;
      if (bfRes.value.ok && json?.ok === true) {
        result.backfill = { ok: true, job: json.job ?? null };
      } else {
        result.backfill = {
          ok: false,
          error: extractApiError(bfRes.value.status, json, 'Could not load backfill status'),
        };
      }
    }
  }

  if (opts.loadRouting) {
    if (rtRes.status === 'rejected') {
      result.routing = {
        ok: false,
        error:
          rtRes.reason instanceof Error && rtRes.reason.message
            ? rtRes.reason.message
            : 'Network error loading reply-routing status',
      };
    } else if (rtRes.value) {
      const json = (await rtRes.value.json().catch(() => null)) as
        | (ReplyRoutingStatusView & { ok?: boolean })
        | null;
      if (rtRes.value.ok && json?.ok === true) {
        result.routing = { ok: true, status: json };
      } else {
        result.routing = {
          ok: false,
          error: extractApiError(rtRes.value.status, json, 'Could not load reply-routing status'),
        };
      }
    }
  }

  return result;
}

export function MailboxBackfillAndDiagnosticCard({
  mailboxId,
  emailAddress,
  provider,
  compact = false,
  initialBackfill,
  initialRoutingStatus,
  initialBackfillError = null,
  initialRoutingError = null,
  deferLoad = false,
}: MailboxBackfillAndDiagnosticCardProps) {
  const [windowDays, setWindowDays] = useState<BackfillWindowDays>(90);
  const [job, setJob] = useState<MailboxBackfillJobView | null>(initialBackfill ?? null);
  const [routing, setRouting] = useState<ReplyRoutingStatusView | null>(initialRoutingStatus ?? null);
  const [backfillBusy, setBackfillBusy] = useState(false);
  const [routingBusy, setRoutingBusy] = useState(false);
  const [backfillError, setBackfillError] = useState<string | null>(initialBackfillError);
  const [routingError, setRoutingError] = useState<string | null>(initialRoutingError);
  const [copiedRemediation, setCopiedRemediation] = useState(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (deferLoad) return;
    if (initialBackfill !== undefined && initialRoutingStatus !== undefined) return;
    let cancelled = false;

    const loadInitial = async () => {
      const loaded = await loadInitialMailboxDiagnostics({
        mailboxId,
        loadBackfill: initialBackfill === undefined,
        loadRouting: initialRoutingStatus === undefined,
      });
      if (cancelled) return;

      if (loaded.backfill) {
        if (loaded.backfill.ok) {
          setJob(loaded.backfill.job);
          setBackfillError(null);
        } else {
          setBackfillError(loaded.backfill.error);
        }
      }

      if (loaded.routing) {
        if (loaded.routing.ok) {
          setRouting(loaded.routing.status);
          setRoutingError(null);
        } else {
          setRoutingError(loaded.routing.error);
        }
      }
    };

    void loadInitial();
    return () => {
      cancelled = true;
    };
  }, [mailboxId, deferLoad, initialBackfill, initialRoutingStatus]);

  const activeRateLimit = Boolean(job?.retry_after_at && formatCountdown(job.retry_after_at, nowMs));
  useEffect(() => {
    if (!job?.retry_after_at) return;
    const targetMs = Date.parse(job.retry_after_at);
    if (!Number.isFinite(targetMs) || targetMs <= Date.now()) return;
    const timer = window.setInterval(() => {
      const nextNow = Date.now();
      setNowMs(nextNow);
      if (nextNow >= targetMs) {
        window.clearInterval(timer);
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [job?.retry_after_at]);

  const startBackfill = async () => {
    setBackfillBusy(true);
    setBackfillError(null);
    try {
      const res = await fetch(`/api/crm/mailboxes/${encodeURIComponent(mailboxId)}/backfill`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ window_days: windowDays }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        job?: MailboxBackfillJobView;
      } | null;
      if (!res.ok || !json?.ok || !json.job) {
        setBackfillError(extractApiError(res.status, json, 'Failed to start historical backfill'));
        return;
      }
      setJob(json.job);
    } catch (err) {
      setBackfillError(err instanceof Error ? err.message : 'Network error starting historical backfill');
    } finally {
      setBackfillBusy(false);
    }
  };

  const controlBackfill = async (action: 'pause' | 'resume' | 'cancel') => {
    if (!job) return;
    setBackfillBusy(true);
    setBackfillError(null);
    try {
      const res = await fetch(
        `/api/crm/mailboxes/${encodeURIComponent(mailboxId)}/backfill/${encodeURIComponent(job.id)}/${action}`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
      );
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        job?: MailboxBackfillJobView;
      } | null;
      if (!res.ok || !json?.ok || !json.job) {
        setBackfillError(extractApiError(res.status, json, `Failed to ${action} historical backfill`));
        return;
      }
      setJob(json.job);
    } catch (err) {
      setBackfillError(err instanceof Error ? err.message : `Network error attempting to ${action} backfill`);
    } finally {
      setBackfillBusy(false);
    }
  };

  const refreshBackfill = async () => {
    setBackfillBusy(true);
    setBackfillError(null);
    try {
      const res = await fetch(`/api/crm/mailboxes/${encodeURIComponent(mailboxId)}/backfill`, {
        cache: 'no-store',
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        job?: MailboxBackfillJobView | null;
      } | null;
      if (!res.ok || !json?.ok) {
        setBackfillError(extractApiError(res.status, json, 'Failed to refresh backfill status'));
        return;
      }
      setJob(json.job ?? null);
    } catch (err) {
      setBackfillError(err instanceof Error ? err.message : 'Network error refreshing backfill status');
    } finally {
      setBackfillBusy(false);
    }
  };

  const runReplyRoutingProbe = async () => {
    setRoutingBusy(true);
    setRoutingError(null);
    try {
      const res = await fetch(
        `/api/crm/mailboxes/${encodeURIComponent(mailboxId)}/verify-reply-routing`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        },
      );
      const json = (await res.json().catch(() => null)) as (ReplyRoutingStatusView & { ok?: boolean }) | null;
      if (!res.ok || !json?.ok) {
        setRoutingError(extractApiError(res.status, json, 'Reply-routing self-test failed'));
        return;
      }
      setRouting(json);
    } catch (err) {
      setRoutingError(err instanceof Error ? err.message : 'Network error running reply-routing self-test');
    } finally {
      setRoutingBusy(false);
    }
  };

  const copyRemediationSteps = async () => {
    if (!routing?.remediation_steps?.length) return;
    const text = routing.remediation_steps.join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setCopiedRemediation(true);
      window.setTimeout(() => setCopiedRemediation(false), 1800);
    } catch {
      setRoutingError('Clipboard unavailable; select and copy the remediation steps manually.');
    }
  };

  const isJobActive = job && (job.status === 'queued' || job.status === 'running' || job.status === 'paused');
  const progressPct = job
    ? job.status === 'completed'
      ? 100
      : Math.min(100, Math.round((job.messages_scanned / Math.max(1, job.max_messages)) * 100))
    : 0;
  const countdownText = formatCountdown(job?.retry_after_at ?? null, nowMs);

  const uninitializedRoutingLabel = routingError ? 'Status unavailable' : 'Not tested yet';
  const checklist = [
    {
      id: 'credentials',
      label: 'Credentials',
      ok: routing?.config_ok === true,
      detail: routing
        ? routing.config_ok
          ? 'Active mailbox credentials ready'
          : 'Reconnect mailbox credentials'
        : uninitializedRoutingLabel,
    },
    {
      id: 'outbound',
      label: 'Outbound Send',
      ok: routing?.outbound_ok === true,
      detail: routing
        ? routing.outbound_ok
          ? routing.shadow_mode
            ? 'Accepted by shadow sink'
            : 'Probe email accepted by provider'
          : 'Outbound probe not yet confirmed'
        : uninitializedRoutingLabel,
    },
    {
      id: 'mode',
      label: 'Reply-To / Monitor Mode',
      ok: routing ? (routing.mode === 'signed_reply_domain' ? routing.signing_ok : routing.config_ok) : false,
      detail: routing
        ? routing.mode === 'signed_reply_domain'
          ? routing.signing_ok
            ? 'Signed Reply-To domain verified'
            : 'Signed Reply-To configuration error'
          : 'Mailbox sync monitored (no custom Reply-To domain)'
        : uninitializedRoutingLabel,
    },
    {
      id: 'inbound',
      label: 'Inbound Match',
      ok: routing?.inbound_verified === true,
      detail: routing?.inbound_verified
        ? `Verified round-trip${routing.round_trip_ms != null ? ` (${routing.round_trip_ms}ms)` : ''}${routing.verified_at ? ` · ${formatRelativeTime(routing.verified_at)}` : ''}`
        : routing?.status === 'sent_awaiting_reply'
          ? 'Awaiting inbound probe delivery'
          : routingError
            ? 'Status unavailable'
            : 'Not verified yet',
    },
  ];

  return (
    <section
      className="crm-card"
      aria-label={`Historical backfill and reply routing for ${emailAddress ?? mailboxId}`}
      style={{
        display: 'grid',
        gap: compact ? '0.625rem' : '0.875rem',
        padding: compact ? '0.75rem' : '1rem',
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', minWidth: 0 }}>
          <History size={15} aria-hidden />
          <strong style={{ fontSize: '0.875rem' }}>
            Historical backfill &amp; reply-routing check
          </strong>
          {emailAddress && <span className="crm-dim" style={{ fontSize: '0.8125rem' }}>· {emailAddress}</span>}
          {provider && <span className="crm-pill">{formatHumanLabel(provider)}</span>}
        </div>
        <button
          type="button"
          className="crm-btn crm-btn-ghost crm-btn-sm"
          disabled={backfillBusy}
          onClick={() => void refreshBackfill()}
        >
          <RefreshCw size={12} aria-hidden /> Refresh
        </button>
      </div>

      {/* Historical Backfill Controls */}
      <div style={{ display: 'grid', gap: '0.5rem', paddingTop: '0.25rem', borderTop: '1px solid var(--ds-line)' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <span style={{ fontSize: '0.8125rem', fontWeight: 500 }}>Historical backfill window</span>
          <div role="group" aria-label="Historical backfill window" style={{ display: 'inline-flex', gap: '0.25rem', flexWrap: 'wrap' }}>
            {BACKFILL_WINDOW_OPTIONS.map((opt) => (
              <button
                key={opt.days}
                type="button"
                className={windowDays === opt.days ? 'crm-btn crm-btn-sm' : 'crm-btn crm-btn-ghost crm-btn-sm'}
                aria-pressed={windowDays === opt.days}
                disabled={backfillBusy || Boolean(isJobActive)}
                onClick={() => setWindowDays(opt.days)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
          {!isJobActive && (
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              disabled={backfillBusy}
              onClick={() => void startBackfill()}
            >
              <Play size={12} aria-hidden /> {backfillBusy ? 'Starting…' : `Start ${windowDays}d backfill`}
            </button>
          )}
          {job && (job.status === 'queued' || job.status === 'running') && (
            <button
              type="button"
              className="crm-btn crm-btn-ghost crm-btn-sm"
              disabled={backfillBusy}
              onClick={() => void controlBackfill('pause')}
            >
              <Pause size={12} aria-hidden /> Pause
            </button>
          )}
          {job && job.status === 'paused' && (
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              disabled={backfillBusy}
              onClick={() => void controlBackfill('resume')}
            >
              <Play size={12} aria-hidden /> Resume
            </button>
          )}
          {isJobActive && (
            <button
              type="button"
              className="crm-btn crm-btn-ghost crm-btn-sm"
              disabled={backfillBusy}
              onClick={() => void controlBackfill('cancel')}
            >
              <XCircle size={12} aria-hidden /> Cancel
            </button>
          )}
          {job && (
            <span className="crm-pill crm-num">
              {formatHumanLabel(job.status)} · {job.window_days}d
            </span>
          )}
        </div>

        {backfillError && (
          <p role="alert" style={{ margin: 0, fontSize: '0.8125rem', color: 'var(--ds-danger, #b91c1c)' }}>
            {backfillError}
          </p>
        )}

        {activeRateLimit && countdownText && (
          <div
            role="status"
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '0.375rem',
              padding: '0.4rem 0.6rem',
              borderRadius: '6px',
              backgroundColor: 'var(--ds-warning-soft, rgba(217, 119, 6, 0.12))',
              color: 'var(--ds-warning, #b45309)',
              fontSize: '0.75rem',
            }}
          >
            <Clock size={13} aria-hidden />
            <span>
              Provider rate limit active — automatic resume in <strong>{countdownText}</strong> (live sync remains healthy).
            </span>
          </div>
        )}

        {job && (
          <div style={{ display: 'grid', gap: '0.375rem' }}>
            <div
              role="progressbar"
              aria-label="Historical backfill progress"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progressPct}
              style={{
                height: '6px',
                borderRadius: '999px',
                backgroundColor: 'var(--ds-line)',
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  width: `${progressPct}%`,
                  height: '100%',
                  backgroundColor: job.status === 'failed' ? 'var(--ds-danger, #b91c1c)' : 'var(--ds-accent, #2563eb)',
                  transition: 'width 180ms ease',
                }}
              />
            </div>
            <div className="crm-dim crm-num" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.625rem', fontSize: '0.75rem' }}>
              <span>{job.pages_processed} pages</span>
              <span>{job.messages_scanned} scanned</span>
              <span>{job.messages_imported} imported</span>
              <span>{job.messages_deduped} deduped</span>
              <span>{job.contacts_matched} contacts matched</span>
            </div>
            {job.last_error && !activeRateLimit && (
              <p className="crm-dim" style={{ margin: 0, fontSize: '0.75rem' }}>
                Last note: {job.last_error}
              </p>
            )}
          </div>
        )}
      </div>

      {/* 1-Click Reply Routing Self-Test */}
      <div style={{ display: 'grid', gap: '0.5rem', paddingTop: '0.5rem', borderTop: '1px solid var(--ds-line)' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
            <ShieldCheck size={14} aria-hidden />
            <span style={{ fontSize: '0.8125rem', fontWeight: 500 }}>Reply routing self-test</span>
            {routing && <span className="crm-pill">{formatHumanLabel(routing.status)}</span>}
          </div>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            disabled={routingBusy}
            onClick={() => void runReplyRoutingProbe()}
          >
            {routingBusy ? 'Testing…' : 'Test Reply Routing'}
          </button>
        </div>

        {routingError && (
          <p role="alert" style={{ margin: 0, fontSize: '0.8125rem', color: 'var(--ds-danger, #b91c1c)' }}>
            {routingError}
          </p>
        )}

        <ol
          aria-label="Reply routing checklist"
          style={{
            margin: 0,
            padding: 0,
            listStyle: 'none',
            display: 'grid',
            gridTemplateColumns: compact ? '1fr' : 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))',
            gap: '0.375rem',
          }}
        >
          {checklist.map((step, idx) => (
            <li
              key={step.id}
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: '0.375rem',
                padding: '0.4rem 0.5rem',
                borderRadius: '6px',
                border: '1px solid var(--ds-line)',
                fontSize: '0.75rem',
              }}
            >
              {step.ok ? (
                <CheckCircle2 size={14} style={{ color: 'var(--ds-success, #15803d)', flexShrink: 0, marginTop: '0.0625rem' }} aria-label="Passed" />
              ) : (
                <Clock size={14} style={{ color: 'var(--ds-muted)', flexShrink: 0, marginTop: '0.0625rem' }} aria-label="Pending" />
              )}
              <div style={{ display: 'grid', gap: '0.125rem', minWidth: 0 }}>
                <strong>
                  {idx + 1}. {step.label}
                </strong>
                <span className="crm-dim">{step.detail}</span>
              </div>
            </li>
          ))}
        </ol>

        {routing && !routing.inbound_verified && routing.remediation_steps.length > 0 && (
          <div
            style={{
              display: 'grid',
              gap: '0.375rem',
              padding: '0.5rem 0.625rem',
              borderRadius: '6px',
              backgroundColor: 'var(--ds-surface-subtle, rgba(0, 0, 0, 0.03))',
              border: '1px solid var(--ds-line)',
              fontSize: '0.75rem',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
              <strong>DNS / MX &amp; routing remediation steps</strong>
              <button
                type="button"
                className="crm-btn crm-btn-ghost crm-btn-sm"
                onClick={() => void copyRemediationSteps()}
              >
                <Copy size={12} aria-hidden /> {copiedRemediation ? 'Copied' : 'Copy steps'}
              </button>
            </div>
            <ul style={{ margin: 0, paddingLeft: '1rem', display: 'grid', gap: '0.2rem' }}>
              {routing.remediation_steps.map((step, i) => (
                <li key={i} className="crm-dim">
                  {step}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </section>
  );
}
