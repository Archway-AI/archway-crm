'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Mail,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
} from 'lucide-react';
import { Badge, Button, type BadgeTone } from '@archwayai/ui/ui';
import { formatCurrencyCents, formatHumanLabel, formatRelativeTime } from '@/lib/format';
import { stableInitialJsonKey } from '@/lib/hydration-key';

export interface DeliveryHealthSummaryData {
  awaiting_receipt_count: number;
  unknown_outcome_count: number;
  acknowledged_unadvanced_count?: number;
  pending_buyer_effects_count: number;
  dead_letter_buyer_effects_count: number;
  uncertain_quote_deliveries_count?: number;
  unhealthy_mailboxes_count: number;
  pending_approvals_count: number;
  consent_suppressed_people_count: number;
  consent_stopped_cadences_count: number;
  next_scheduled_cadence_at: string | null;
}

export interface UncertainQuoteDeliveryItem {
  quote_id: string;
  deal_id: string;
  deal_title: string | null;
  version_num: number;
  title: string;
  status: string;
  delivery_status: 'delivery_uncertain' | 'queued';
  recipient_email: string | null;
  total_cents: number;
  currency: string;
  provider: string | null;
  last_error: string | null;
  last_attempt_at: string | null;
  ledger_action_id: string | null;
  rest_idempotency_key: string | null;
  updated_at: string;
  recommended_action: string;
}

export interface CadenceDispatchItem {
  run_id: string;
  step_index: number;
  cadence_slug: string;
  run_status: string;
  current_step: number;
  person_id: string;
  person_name: string | null;
  person_email: string | null;
  mailbox_id: string;
  mailbox_email: string | null;
  transport: 'adapter' | 'sandbox' | 'shadow';
  status: 'awaiting_receipt' | 'unknown_outcome' | 'acknowledged_unadvanced';
  claimed_at: string;
  receipt_id?: string | null;
  acknowledged_at?: string | null;
  age_seconds: number;
  recommended_action: string;
}

export interface BuyerEffectItem {
  effect_key: string;
  kind: 'quote_accepted' | 'booking_created';
  status: 'pending' | 'retrying' | 'dead_letter';
  attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  delivery_uncertain?: boolean;
  delivery_uncertain_provider?: string | null;
  step_receipts_json: Record<string, unknown>;
  in_flight: boolean;
  created_at: string;
  updated_at: string;
  recommended_action: string;
}

export interface MailboxHealthRow {
  id: string;
  owner_id: string;
  email_address: string;
  provider: string;
  status: string;
  binding_status: string | null;
  connect_binding_ref: string | null;
  healthy: boolean;
  code: string;
  reason: string | null;
  next_action: string | null;
  cursor_summary: {
    sync_health: 'healthy' | 'degraded';
    last_synced_at: string | null;
    last_healthy_sync_at: string | null;
    pending_count: number;
    has_pending_pages: boolean;
    reconciliation_required: boolean;
    reconciliation_pages_processed?: number;
    gmail_reconcile_pending?: boolean;
    stale: boolean;
    last_sync_error: string | null;
    has_m365_continuation: boolean;
  };
  updated_at: string;
}

export interface PendingApprovalRow {
  action_id: string;
  action: string;
  tool_name: string;
  target: string;
  requested_by: string;
  summary: string | null;
  created_at: string;
  expires_at: string;
  review_url: string;
}

export interface UpcomingCadenceRow {
  id: string;
  cadence_slug: string;
  current_step: number;
  total_steps: number;
  next_run_at: string;
  person_id: string;
  person_email: string | null;
  mailbox_email: string | null;
}

export interface DeliveryHealthSnapshotData {
  ok?: boolean;
  generated_at: string;
  stale_claim_ms: number;
  summary: DeliveryHealthSummaryData;
  cadence_dispatches: CadenceDispatchItem[];
  buyer_effects: BuyerEffectItem[];
  uncertain_quote_deliveries?: UncertainQuoteDeliveryItem[];
  mailboxes: MailboxHealthRow[];
  pending_approvals: PendingApprovalRow[];
  upcoming_cadences: UpcomingCadenceRow[];
}

export interface DeliveryHealthMetric {
  id: string;
  label: string;
  value: string;
  detail?: string;
  tone: 'ok' | 'warn' | 'err' | 'neutral';
}

export function classifyDispatchBadge(status: CadenceDispatchItem['status']): {
  label: string;
  tone: BadgeTone;
} {
  if (status === 'unknown_outcome') {
    return { label: 'Outcome unknown', tone: 'err' };
  }
  if (status === 'acknowledged_unadvanced') {
    return { label: 'Acknowledged · step stuck', tone: 'warn' };
  }
  return { label: 'Awaiting receipt', tone: 'warn' };
}

export function classifyBuyerEffectBadge(
  status: BuyerEffectItem['status'],
  deliveryUncertain = false,
): {
  label: string;
  tone: BadgeTone;
} {
  if (deliveryUncertain) return { label: 'Delivery uncertain', tone: 'err' };
  if (status === 'dead_letter') return { label: 'Dead letter', tone: 'err' };
  if (status === 'retrying') return { label: 'Retrying', tone: 'warn' };
  return { label: 'Pending', tone: 'warn' };
}

export function formatDispatchAge(ageSeconds: number): string {
  if (!Number.isFinite(ageSeconds) || ageSeconds < 0) return 'Just now';
  const secs = Math.floor(ageSeconds);
  if (secs < 60) return `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function formatDeliveryHealthSummary(
  snapshot: DeliveryHealthSnapshotData | null,
): {
  totalAttentionCount: number;
  hasIssues: boolean;
  label: string;
  pillClass: string;
  metrics: DeliveryHealthMetric[];
} {
  if (!snapshot) {
    return {
      totalAttentionCount: 0,
      hasIssues: false,
      label: 'Checking',
      pillClass: '',
      metrics: [],
    };
  }
  const s = snapshot.summary;
  const acknowledgedUnadvanced = s.acknowledged_unadvanced_count ?? 0;
  const uncertainQuotes = s.uncertain_quote_deliveries_count ?? 0;
  const unresolvedDispatches =
    s.awaiting_receipt_count + s.unknown_outcome_count + acknowledgedUnadvanced;
  const outboxIssues =
    s.pending_buyer_effects_count + s.dead_letter_buyer_effects_count + uncertainQuotes;
  const totalAttentionCount =
    unresolvedDispatches + outboxIssues + s.unhealthy_mailboxes_count + s.pending_approvals_count;
  const hasCritical =
    s.unknown_outcome_count > 0 || s.dead_letter_buyer_effects_count > 0 || uncertainQuotes > 0;
  const hasIssues = totalAttentionCount > 0;

  const nextOutreachValue = s.next_scheduled_cadence_at
    ? formatRelativeTime(s.next_scheduled_cadence_at)
    : 'None scheduled';

  const dispatchDetail =
    s.unknown_outcome_count > 0
      ? `${s.unknown_outcome_count} unknown outcome`
      : acknowledgedUnadvanced > 0
        ? `${acknowledgedUnadvanced} acknowledged unadvanced`
        : s.awaiting_receipt_count > 0
          ? `${s.awaiting_receipt_count} awaiting receipt`
          : undefined;

  return {
    totalAttentionCount,
    hasIssues,
    label: !hasIssues
      ? 'All clear'
      : `${totalAttentionCount} item${totalAttentionCount === 1 ? '' : 's'} need attention`,
    pillClass: !hasIssues ? 'crm-pill-ok' : hasCritical ? 'crm-pill-err' : 'crm-pill-warn',
    metrics: [
      {
        id: 'dispatches',
        label: 'Unresolved Dispatches',
        value: String(unresolvedDispatches),
        detail: dispatchDetail,
        tone: s.unknown_outcome_count > 0 ? 'err' : unresolvedDispatches > 0 ? 'warn' : 'ok',
      },
      {
        id: 'buyer_effects',
        label: 'Buyer Effects Outbox',
        value: String(outboxIssues),
        detail:
          uncertainQuotes > 0
            ? `${uncertainQuotes} uncertain quote send${uncertainQuotes === 1 ? '' : 's'}`
            : s.dead_letter_buyer_effects_count > 0
              ? `${s.dead_letter_buyer_effects_count} dead-letter`
              : s.pending_buyer_effects_count > 0
                ? `${s.pending_buyer_effects_count} pending/retrying`
                : undefined,
        tone:
          s.dead_letter_buyer_effects_count > 0 || uncertainQuotes > 0
            ? 'err'
            : outboxIssues > 0
              ? 'warn'
              : 'ok',
      },
      {
        id: 'mailboxes',
        label: 'Unhealthy Mailboxes',
        value: String(s.unhealthy_mailboxes_count),
        tone: s.unhealthy_mailboxes_count > 0 ? 'warn' : 'ok',
      },
      {
        id: 'approvals',
        label: 'Pending Approvals',
        value: String(s.pending_approvals_count),
        tone: s.pending_approvals_count > 0 ? 'warn' : 'ok',
      },
      {
        id: 'consent',
        label: 'Consent-Suppressed',
        value: String(s.consent_suppressed_people_count),
        detail:
          s.consent_stopped_cadences_count > 0
            ? `${s.consent_stopped_cadences_count} stopped sequences`
            : undefined,
        tone: 'neutral',
      },
      {
        id: 'next_outreach',
        label: 'Next Scheduled Outreach',
        value: nextOutreachValue,
        tone: 'neutral',
      },
    ],
  };
}

export function DeliveryHealthPanel({
  initialSnapshot,
  initialUnauthorized = false,
  deferLoad = false,
}: {
  initialSnapshot?: DeliveryHealthSnapshotData | null;
  initialUnauthorized?: boolean;
  deferLoad?: boolean;
} = {}) {
  const initialKey = initialSnapshot?.summary
    ? stableInitialJsonKey('ops/delivery-health', initialSnapshot)
    : null;
  const [snapshot, setSnapshot] = useState<DeliveryHealthSnapshotData | null>(() =>
    initialSnapshot?.summary ? initialSnapshot : null,
  );
  const [loading, setLoading] = useState(!initialSnapshot?.summary && !initialUnauthorized);
  const [failed, setFailed] = useState(false);
  const [unauthorized, setUnauthorized] = useState(Boolean(initialUnauthorized));
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [receiptInputs, setReceiptInputs] = useState<Record<string, string>>({});
  const [buyerReceiptInputs, setBuyerReceiptInputs] = useState<Record<string, string>>({});
  const [quoteReceiptInputs, setQuoteReceiptInputs] = useState<Record<string, string>>({});
  const [quoteReasonInputs, setQuoteReasonInputs] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const initialRef = useRef(initialSnapshot);
  initialRef.current = initialSnapshot;
  const appliedInitialKey = useRef<string | null>(initialKey);

  const load = useCallback(async () => {
    requestRef.current?.abort();
    const controller = new AbortController();
    requestRef.current = controller;
    setLoading(true);
    try {
      const res = await fetch('/api/crm/ops/delivery-health', { signal: controller.signal });
      if (res.status === 401 || res.status === 403) {
        if (controller.signal.aborted) return;
        setUnauthorized(true);
        setSnapshot(null);
        setFailed(false);
        return;
      }
      const json = (await res.json()) as DeliveryHealthSnapshotData & { ok?: boolean };
      if (!res.ok || !json.ok || !json.summary) throw new Error('Delivery health unavailable');
      if (controller.signal.aborted) return;
      setUnauthorized(false);
      setSnapshot(json);
      setFailed(false);
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialKey !== null) {
      if (appliedInitialKey.current !== initialKey && initialRef.current?.summary) {
        appliedInitialKey.current = initialKey;
        setSnapshot(initialRef.current);
        setUnauthorized(false);
        setFailed(false);
        setLoading(false);
      }
      return;
    }
    appliedInitialKey.current = null;
    if (deferLoad || initialUnauthorized) return;
    void load();
    return () => requestRef.current?.abort();
  }, [load, initialKey, deferLoad, initialUnauthorized]);

  const handleResolveDispatch = async (
    item: CadenceDispatchItem,
    action: 'confirm_sent' | 'release_for_retry' | 'advance_acknowledged',
  ) => {
    const key = `${item.run_id}:${item.step_index}`;
    setBusyKey(key);
    setFeedback(null);
    try {
      const receiptId = receiptInputs[key]?.trim();
      const res = await fetch(
        `/api/crm/ops/delivery-health/cadence-dispatches/${encodeURIComponent(item.run_id)}/${item.step_index}/resolve`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            action,
            ...(action === 'confirm_sent' && receiptId ? { receipt_id: receiptId } : {}),
          }),
        },
      );
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        receipt_id?: string;
        already_resolved?: boolean;
        error?: { message?: string };
      };
      if (!res.ok || !json.ok) {
        setFeedback({
          tone: 'err',
          text: json.error?.message ?? 'Could not resolve cadence dispatch claim.',
        });
        return;
      }
      setFeedback({
        tone: 'ok',
        text:
          action === 'advance_acknowledged'
            ? `Advanced sequence step without re-sending (${json.receipt_id ?? item.receipt_id ?? 'acknowledged'}).`
            : action === 'confirm_sent'
              ? `Confirmed sent (${json.receipt_id ?? 'recorded'}) and synced sequence step.`
              : 'Released unacknowledged claim and queued sequence step for retry.',
      });
      await load();
    } catch {
      setFeedback({
        tone: 'err',
        text: 'Could not reach CRM API to resolve cadence dispatch claim.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleRetryBuyerEffect = async (item: BuyerEffectItem) => {
    const key = `buyer:${item.effect_key}`;
    setBusyKey(key);
    setFeedback(null);
    try {
      const res = await fetch(
        `/api/crm/ops/delivery-health/buyer-outbox/${encodeURIComponent(item.effect_key)}/retry`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        },
      );
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        already_completed?: boolean;
        item?: { status?: string; last_error?: string | null };
        error?: { message?: string };
      };
      if (!res.ok || !json.ok) {
        setFeedback({
          tone: 'err',
          text: json.error?.message ?? 'Could not retry buyer effect outbox item.',
        });
        return;
      }
      const nextStatus = json.item?.status ?? 'retrying';
      setFeedback({
        tone: nextStatus === 'dead_letter' ? 'err' : 'ok',
        text: json.already_completed
          ? `${item.effect_key} was already completed.`
          : nextStatus === 'completed'
            ? `Retried ${item.effect_key} and delivered all pending buyer effects.`
            : `Requeued ${item.effect_key} (current status: ${formatHumanLabel(nextStatus)}).`,
      });
      await load();
    } catch {
      setFeedback({
        tone: 'err',
        text: 'Could not reach CRM API to retry buyer effect.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleConfirmBuyerEffectSent = async (item: BuyerEffectItem) => {
    const key = `buyer:${item.effect_key}`;
    setBusyKey(key);
    setFeedback(null);
    try {
      const providerMessageId = buyerReceiptInputs[item.effect_key]?.trim();
      const res = await fetch(
        `/api/crm/ops/delivery-health/buyer-outbox/${encodeURIComponent(item.effect_key)}/confirm-sent`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(providerMessageId ? { provider_message_id: providerMessageId } : {}),
        },
      );
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        already_completed?: boolean;
        item?: { status?: string; last_error?: string | null };
        error?: { message?: string };
      };
      if (!res.ok || !json.ok) {
        setFeedback({
          tone: 'err',
          text: json.error?.message ?? 'Could not confirm buyer email delivery.',
        });
        return;
      }
      const nextStatus = json.item?.status ?? 'completed';
      setFeedback({
        tone: nextStatus === 'dead_letter' ? 'err' : 'ok',
        text: json.already_completed
          ? `${item.effect_key} was already completed.`
          : nextStatus === 'completed'
            ? `Confirmed ${item.effect_key} sent without re-sending email and completed remaining steps.`
            : `Confirmed mail receipt for ${item.effect_key} (status: ${formatHumanLabel(nextStatus)}).`,
      });
      await load();
    } catch {
      setFeedback({
        tone: 'err',
        text: 'Could not reach CRM API to confirm buyer email delivery.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const handleReconcileQuoteDelivery = async (
    item: UncertainQuoteDeliveryItem,
    action: 'confirm-sent' | 'release-for-retry',
  ) => {
    const key = `quote:${item.quote_id}`;
    const reason =
      quoteReasonInputs[item.quote_id]?.trim() ||
      (action === 'confirm-sent'
        ? 'Verified delivery in mail provider logs'
        : 'Verified non-delivery in mail provider logs');
    setBusyKey(key);
    setFeedback(null);
    try {
      const providerMessageId = quoteReceiptInputs[item.quote_id]?.trim();
      const res = await fetch(
        `/api/crm/ops/delivery-health/quotes/${encodeURIComponent(item.quote_id)}/${action}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(
            action === 'confirm-sent'
              ? { reason, ...(providerMessageId ? { provider_message_id: providerMessageId } : {}) }
              : { reason },
          ),
        },
      );
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        already_resolved?: boolean;
        error?: { message?: string };
      };
      if (!res.ok || !json.ok) {
        setFeedback({
          tone: 'err',
          text: json.error?.message ?? 'Could not reconcile quote proposal delivery.',
        });
        return;
      }
      setFeedback({
        tone: 'ok',
        text:
          action === 'confirm-sent'
            ? `Confirmed Quote v${item.version_num} as sent without re-sending email.`
            : `Released Quote v${item.version_num} for explicit retry after verified non-delivery.`,
      });
      await load();
    } catch {
      setFeedback({
        tone: 'err',
        text: 'Could not reach CRM API to reconcile quote proposal delivery.',
      });
    } finally {
      setBusyKey(null);
    }
  };

  const summary = formatDeliveryHealthSummary(snapshot);
  const uncertainQuotes = snapshot?.uncertain_quote_deliveries ?? [];
  const unhealthyMailboxes = (snapshot?.mailboxes ?? []).filter((m) => !m.healthy);

  return (
    <section
      className="crm-card"
      style={{ display: 'grid', gap: '0.875rem', gridTemplateColumns: 'minmax(0, 1fr)' }}
      aria-label="Delivery and operations health"
      aria-busy={loading}
    >
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.5rem',
        }}
      >
        <div style={{ display: 'grid', gap: '0.125rem' }}>
          <h2
            style={{
              margin: 0,
              fontSize: '1rem',
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: '0.5rem',
            }}
          >
            <Activity size={16} aria-hidden="true" /> Delivery &amp; Operations Health
          </h2>
          <span className="crm-dim" style={{ fontSize: '0.8125rem' }}>
            Sequence dispatches, buyer confirmations, mailbox sync, approvals, and consent holds
          </span>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
          {snapshot && (
            <span className={`crm-pill ${summary.pillClass}`}>
              <span className="crm-pill-dot" aria-hidden="true" />
              {summary.label}
            </span>
          )}
          {!unauthorized && (
            <Button variant="secondary" disabled={loading || busyKey !== null} onClick={() => void load()}>
              <RefreshCw size={12} aria-hidden="true" /> {loading ? 'Checking…' : 'Refresh'}
            </Button>
          )}
        </div>
      </div>

      {unauthorized && (
        <div className="crm-approval-callout" role="status">
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', fontWeight: 600 }}>
            <ShieldAlert size={16} aria-hidden="true" />
            <span>Admin access required</span>
          </div>
          <p style={{ margin: 0, fontSize: '0.875rem' }}>
            Only a signed-in workspace administrator can inspect delivery health or run recovery actions.
          </p>
        </div>
      )}

      {failed && !unauthorized && (
        <div className="crm-subtle-banner crm-read-notice" role="alert">
          <AlertTriangle size={15} color="var(--ds-danger)" aria-hidden="true" />
          <span>Delivery health snapshot could not load right now.</span>
          <Button variant="secondary" disabled={loading} onClick={() => void load()}>
            Try again
          </Button>
        </div>
      )}

      {feedback && (
        <div
          className={feedback.tone === 'err' ? 'crm-gate-callout' : 'crm-subtle-banner'}
          role="status"
        >
          <span>{feedback.text}</span>
          <button
            type="button"
            className="crm-btn crm-btn-ghost crm-btn-sm"
            onClick={() => setFeedback(null)}
          >
            Dismiss
          </button>
        </div>
      )}

      {!snapshot && !failed && !unauthorized && (
        <p className="crm-muted" style={{ margin: 0 }}>
          <span role="status" aria-label="Loading delivery health">
            Checking delivery health…
          </span>
        </p>
      )}

      {snapshot && (
        <>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 9.5rem), 1fr))',
              gap: '0.75rem',
            }}
          >
            {summary.metrics.map((metric) => (
              <div
                key={metric.id}
                style={{
                  display: 'grid',
                  gap: '0.125rem',
                  minWidth: 0,
                  padding: '0.5rem 0.625rem',
                  borderRadius: '0.5rem',
                  border: '1px solid var(--ds-line)',
                }}
              >
                <span className="crm-kpi-label">{metric.label}</span>
                <span
                  className="crm-kpi-value"
                  style={{ fontSize: '1.0625rem', overflowWrap: 'anywhere' }}
                >
                  {metric.value}
                </span>
                {metric.detail && (
                  <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
                    {metric.detail}
                  </span>
                )}
              </div>
            ))}
          </div>

          {!summary.hasIssues ? (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '0.5rem',
                padding: '0.625rem 0.75rem',
                borderRadius: '0.5rem',
                border: '1px solid var(--ds-line)',
                fontSize: '0.875rem',
              }}
            >
              <CheckCircle2 size={16} color="var(--ds-ok, #16a34a)" aria-hidden="true" />
              <span>
                <strong>All clear.</strong> No uncertain sequence dispatches, dead-letter buyer
                confirmations, unhealthy mailboxes, or waiting approvals need action.
              </span>
            </div>
          ) : (
            <details open className="crm-worker-details" style={{ display: 'grid', gap: '0.75rem' }}>
              <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: '0.875rem' }}>
                Actionable items ({summary.totalAttentionCount})
              </summary>

              <div style={{ display: 'grid', gap: '1rem', paddingTop: '0.5rem' }}>
                {snapshot.cadence_dispatches.length > 0 && (
                  <div style={{ display: 'grid', gap: '0.5rem' }}>
                    <h3 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>
                      Uncertain / Awaiting Sequence Dispatches ({snapshot.cadence_dispatches.length})
                    </h3>
                    {snapshot.cadence_dispatches.map((item) => {
                      const badge = classifyDispatchBadge(item.status);
                      const rowKey = `${item.run_id}:${item.step_index}`;
                      const isBusy = busyKey === rowKey;
                      const acknowledgedUnadvanced = item.status === 'acknowledged_unadvanced';
                      const awaitingInFlight = item.status === 'awaiting_receipt';
                      const releaseCoolingDown = awaitingInFlight && item.age_seconds < 60;
                      return (
                        <div
                          key={rowKey}
                          style={{
                            display: 'grid',
                            gap: '0.5rem',
                            padding: '0.75rem',
                            borderRadius: '0.5rem',
                            border: '1px solid var(--ds-line)',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              flexWrap: 'wrap',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '0.5rem',
                            }}
                          >
                            <div>
                              <strong>
                                {item.person_name || item.person_email || item.person_id}
                              </strong>{' '}
                              <span className="crm-dim">
                                · {formatHumanLabel(item.cadence_slug)} · Step {item.step_index + 1} ·{' '}
                                {formatDispatchAge(item.age_seconds)}
                              </span>
                            </div>
                            <Badge tone={badge.tone}>{badge.label}</Badge>
                          </div>
                          <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                            {item.recommended_action}
                          </p>
                          {acknowledgedUnadvanced && item.receipt_id && (
                            <p className="crm-dim" style={{ margin: 0, fontSize: '0.75rem' }}>
                              Provider receipt: <span className="crm-mono">{item.receipt_id}</span>
                            </p>
                          )}
                          {awaitingInFlight && (
                            <p className="crm-dim" style={{ margin: 0, fontSize: '0.75rem' }}>
                              {releaseCoolingDown
                                ? 'Delivery was recently claimed and may still be in flight. Release & retry unlocks after 60s to prevent duplicate sends.'
                                : 'Still awaiting provider receipt. Verify your Sent folder before releasing for retry to avoid sending a duplicate.'}
                            </p>
                          )}
                          {acknowledgedUnadvanced ? (
                            <div
                              style={{
                                display: 'flex',
                                flexWrap: 'wrap',
                                alignItems: 'center',
                                gap: '0.5rem',
                              }}
                            >
                              <Button
                                variant="ink"
                                disabled={isBusy}
                                onClick={() => void handleResolveDispatch(item, 'advance_acknowledged')}
                              >
                                Advance step (no resend)
                              </Button>
                            </div>
                          ) : (
                            <div
                              style={{
                                display: 'flex',
                                flexWrap: 'wrap',
                                alignItems: 'center',
                                gap: '0.5rem',
                              }}
                            >
                              <input
                                type="text"
                                className="crm-input"
                                style={{ flex: '1 1 14rem', minWidth: '10rem' }}
                                aria-label={`Receipt ID for ${item.cadence_slug} step ${item.step_index + 1}`}
                                placeholder="Optional provider message ID or note"
                                value={receiptInputs[rowKey] ?? ''}
                                disabled={isBusy}
                                onChange={(e) =>
                                  setReceiptInputs((prev) => ({ ...prev, [rowKey]: e.target.value }))
                                }
                              />
                              <Button
                                variant="ink"
                                disabled={isBusy}
                                onClick={() => void handleResolveDispatch(item, 'confirm_sent')}
                              >
                                Confirm sent
                              </Button>
                              <Button
                                variant="secondary"
                                disabled={isBusy || releaseCoolingDown}
                                title={
                                  releaseCoolingDown
                                    ? 'Wait 60 seconds after claim before releasing for retry to avoid sending a duplicate'
                                    : awaitingInFlight
                                      ? 'Verify your Sent folder before releasing an awaiting dispatch for retry'
                                      : undefined
                                }
                                onClick={() => void handleResolveDispatch(item, 'release_for_retry')}
                              >
                                <RotateCcw size={13} aria-hidden="true" /> Release &amp; retry
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {snapshot.buyer_effects.length > 0 && (
                  <div style={{ display: 'grid', gap: '0.5rem' }}>
                    <h3 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>
                      Buyer Confirmation &amp; Calendar Outbox ({snapshot.buyer_effects.length})
                    </h3>
                    {snapshot.buyer_effects.map((item) => {
                      const isUncertain = Boolean(
                        item.delivery_uncertain || item.last_error?.startsWith('DELIVERY_UNCERTAIN:'),
                      );
                      const badge = classifyBuyerEffectBadge(item.status, isUncertain);
                      const isBusy = busyKey === `buyer:${item.effect_key}`;
                      return (
                        <div
                          key={item.effect_key}
                          style={{
                            display: 'grid',
                            gap: '0.375rem',
                            padding: '0.75rem',
                            borderRadius: '0.5rem',
                            border: '1px solid var(--ds-line)',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              flexWrap: 'wrap',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '0.5rem',
                            }}
                          >
                            <div>
                              <strong className="crm-mono" style={{ fontSize: '0.8125rem' }}>
                                {item.effect_key}
                              </strong>{' '}
                              <span className="crm-dim" style={{ fontSize: '0.8125rem' }}>
                                · {formatHumanLabel(item.kind)} · {item.attempts} attempt
                                {item.attempts === 1 ? '' : 's'}
                                {item.next_attempt_at
                                  ? ` · Next ${formatRelativeTime(item.next_attempt_at)}`
                                  : ''}
                              </span>
                            </div>
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
                              <Badge tone={badge.tone}>{badge.label}</Badge>
                              {!isUncertain && (
                                <Button
                                  variant="secondary"
                                  disabled={isBusy || item.in_flight}
                                  onClick={() => void handleRetryBuyerEffect(item)}
                                >
                                  <RotateCcw size={13} aria-hidden="true" />{' '}
                                  {item.in_flight ? 'In flight' : 'Retry now'}
                                </Button>
                              )}
                            </div>
                          </div>
                          {item.last_error && (
                            <p
                              className="crm-muted"
                              style={{ margin: 0, fontSize: '0.8125rem', overflowWrap: 'anywhere' }}
                            >
                              Last error: {item.last_error}
                            </p>
                          )}
                          <p className="crm-dim" style={{ margin: 0, fontSize: '0.75rem' }}>
                            {item.recommended_action}
                          </p>
                          {isUncertain && (
                            <div
                              style={{
                                display: 'flex',
                                flexWrap: 'wrap',
                                alignItems: 'center',
                                gap: '0.5rem',
                                marginTop: '0.25rem',
                              }}
                            >
                              <input
                                type="text"
                                className="crm-input"
                                style={{ flex: '1 1 14rem', minWidth: '10rem' }}
                                aria-label={`Provider message ID for ${item.effect_key}`}
                                placeholder="Optional SES / provider message ID"
                                value={buyerReceiptInputs[item.effect_key] ?? ''}
                                disabled={isBusy || item.in_flight}
                                onChange={(e) =>
                                  setBuyerReceiptInputs((prev) => ({
                                    ...prev,
                                    [item.effect_key]: e.target.value,
                                  }))
                                }
                              />
                              <Button
                                variant="ink"
                                disabled={isBusy || item.in_flight}
                                onClick={() => void handleConfirmBuyerEffectSent(item)}
                              >
                                Confirm sent
                              </Button>
                              <Button
                                variant="secondary"
                                disabled={isBusy || item.in_flight}
                                onClick={() => void handleRetryBuyerEffect(item)}
                              >
                                <RotateCcw size={13} aria-hidden="true" />{' '}
                                {item.in_flight ? 'In flight' : 'Retry now'}
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {uncertainQuotes.length > 0 && (
                  <div style={{ display: 'grid', gap: '0.5rem' }}>
                    <h3 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>
                      Uncertain Quote Proposal Deliveries ({uncertainQuotes.length})
                    </h3>
                    {uncertainQuotes.map((item) => {
                      const isBusy = busyKey === `quote:${item.quote_id}`;
                      return (
                        <div
                          key={item.quote_id}
                          style={{
                            display: 'grid',
                            gap: '0.375rem',
                            padding: '0.75rem',
                            borderRadius: '0.5rem',
                            border: '1px solid var(--ds-line)',
                          }}
                        >
                          <div
                            style={{
                              display: 'flex',
                              flexWrap: 'wrap',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: '0.5rem',
                            }}
                          >
                            <div>
                              <strong>
                                Quote v{item.version_num}: {item.title}
                              </strong>{' '}
                              <span className="crm-dim" style={{ fontSize: '0.8125rem' }}>
                                · {formatCurrencyCents(item.total_cents, item.currency, true)}
                                {item.recipient_email ? ` · ${item.recipient_email}` : ''}
                                {item.provider ? ` · ${item.provider}` : ''}
                              </span>
                            </div>
                            <Badge tone="err">
                              {item.delivery_status === 'delivery_uncertain'
                                ? 'Delivery uncertain'
                                : 'Queued (stale)'}
                            </Badge>
                          </div>
                          {item.last_error && (
                            <p
                              className="crm-muted"
                              style={{ margin: 0, fontSize: '0.8125rem', overflowWrap: 'anywhere' }}
                            >
                              Last error: {item.last_error}
                            </p>
                          )}
                          <p className="crm-dim" style={{ margin: 0, fontSize: '0.75rem' }}>
                            {item.recommended_action}
                          </p>
                          <div
                            style={{
                              display: 'flex',
                              flexWrap: 'wrap',
                              alignItems: 'center',
                              gap: '0.5rem',
                              marginTop: '0.25rem',
                            }}
                          >
                            <input
                              type="text"
                              className="crm-input"
                              style={{ flex: '1 1 12rem', minWidth: '9rem' }}
                              aria-label={`Provider message ID for quote ${item.quote_id}`}
                              placeholder="Optional SES / provider message ID"
                              value={quoteReceiptInputs[item.quote_id] ?? ''}
                              disabled={isBusy}
                              onChange={(e) =>
                                setQuoteReceiptInputs((prev) => ({
                                  ...prev,
                                  [item.quote_id]: e.target.value,
                                }))
                              }
                            />
                            <input
                              type="text"
                              className="crm-input"
                              style={{ flex: '1 1 14rem', minWidth: '10rem' }}
                              aria-label={`Reconciliation reason for quote ${item.quote_id}`}
                              placeholder="Audit reason (verified in provider logs)"
                              value={quoteReasonInputs[item.quote_id] ?? ''}
                              disabled={isBusy}
                              onChange={(e) =>
                                setQuoteReasonInputs((prev) => ({
                                  ...prev,
                                  [item.quote_id]: e.target.value,
                                }))
                              }
                            />
                            <Button
                              variant="ink"
                              disabled={isBusy}
                              onClick={() => void handleReconcileQuoteDelivery(item, 'confirm-sent')}
                            >
                              Confirm sent
                            </Button>
                            <Button
                              variant="secondary"
                              disabled={isBusy}
                              onClick={() => void handleReconcileQuoteDelivery(item, 'release-for-retry')}
                            >
                              <RotateCcw size={13} aria-hidden="true" /> Release for retry
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {unhealthyMailboxes.length > 0 && (
                  <div style={{ display: 'grid', gap: '0.5rem' }}>
                    <h3
                      style={{
                        margin: 0,
                        fontSize: '0.875rem',
                        fontWeight: 600,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.375rem',
                      }}
                    >
                      <Mail size={14} aria-hidden="true" /> Mailbox Sync Health (
                      {unhealthyMailboxes.length})
                    </h3>
                    {unhealthyMailboxes.map((mb) => (
                      <div
                        key={mb.id}
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '0.5rem',
                          padding: '0.75rem',
                          borderRadius: '0.5rem',
                          border: '1px solid var(--ds-line)',
                        }}
                      >
                        <div style={{ display: 'grid', gap: '0.2rem' }}>
                          <div>
                            <strong>{mb.email_address}</strong>{' '}
                            <span className="crm-dim" style={{ fontSize: '0.8125rem' }}>
                              · {formatHumanLabel(mb.provider)} · {formatHumanLabel(mb.code)}
                            </span>
                          </div>
                          {mb.reason && (
                            <span className="crm-muted" style={{ fontSize: '0.8125rem' }}>
                              {mb.reason}
                            </span>
                          )}
                          {mb.next_action && (
                            <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
                              {mb.next_action}
                            </span>
                          )}
                        </div>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
                          <Link className="crm-btn crm-btn-sm" href="/governance?section=mailboxes">
                            Reconnect mailbox
                          </Link>
                          <Link className="crm-btn crm-btn-sm" href="/inbox">
                            Open inbox
                          </Link>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {snapshot.pending_approvals.length > 0 && (
                  <div style={{ display: 'grid', gap: '0.5rem' }}>
                    <h3
                      style={{
                        margin: 0,
                        fontSize: '0.875rem',
                        fontWeight: 600,
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.375rem',
                      }}
                    >
                      <ShieldAlert size={14} aria-hidden="true" /> Waiting Approvals (
                      {snapshot.pending_approvals.length})
                    </h3>
                    {snapshot.pending_approvals.map((w) => (
                      <div
                        key={w.action_id}
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '0.5rem',
                          padding: '0.625rem 0.75rem',
                          borderRadius: '0.5rem',
                          border: '1px solid var(--ds-line)',
                        }}
                      >
                        <div style={{ display: 'grid', gap: '0.125rem' }}>
                          <strong>{w.summary || formatHumanLabel(w.tool_name)}</strong>
                          <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
                            {w.tool_name} · Requested by {w.requested_by} · Expires{' '}
                            {formatRelativeTime(w.expires_at)}
                          </span>
                        </div>
                        <Link className="crm-btn crm-btn-sm" href={w.review_url}>
                          Review approval
                        </Link>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </details>
          )}

          {(snapshot.mailboxes.length > 0 || snapshot.upcoming_cadences.length > 0) && (
            <details className="crm-worker-details">
              <summary style={{ cursor: 'pointer', fontSize: '0.8125rem' }}>
                Mailboxes ({snapshot.mailboxes.length}) &amp; upcoming scheduled outreach (
                {snapshot.upcoming_cadences.length})
              </summary>
              <div style={{ display: 'grid', gap: '0.75rem', paddingTop: '0.5rem' }}>
                {snapshot.mailboxes.length > 0 && (
                  <div style={{ display: 'grid', gap: '0.375rem' }}>
                    <strong style={{ fontSize: '0.8125rem' }}>Connected Mailboxes</strong>
                    {snapshot.mailboxes.map((mb) => (
                      <div
                        key={mb.id}
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '0.5rem',
                          fontSize: '0.8125rem',
                        }}
                      >
                        <span>
                          {mb.email_address} ({formatHumanLabel(mb.provider)})
                        </span>
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
                          <Badge tone={mb.healthy ? 'ok' : 'warn'}>
                            {mb.healthy ? 'Healthy' : formatHumanLabel(mb.code)}
                          </Badge>
                          <Link className="crm-link" href="/governance?section=mailboxes">
                            Mailboxes
                          </Link>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
                {snapshot.upcoming_cadences.length > 0 && (
                  <div style={{ display: 'grid', gap: '0.375rem' }}>
                    <strong
                      style={{
                        fontSize: '0.8125rem',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '0.375rem',
                      }}
                    >
                      <Clock size={13} aria-hidden="true" /> Upcoming Scheduled Outreach
                    </strong>
                    {snapshot.upcoming_cadences.slice(0, 6).map((run) => (
                      <div
                        key={run.id}
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '0.5rem',
                          fontSize: '0.8125rem',
                        }}
                      >
                        <span>
                          {run.person_email || run.person_id} · {formatHumanLabel(run.cadence_slug)}{' '}
                          (Step {run.current_step + 1}/{Math.max(run.total_steps, run.current_step + 1)})
                        </span>
                        <span className="crm-dim">{formatRelativeTime(run.next_run_at)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </details>
          )}
        </>
      )}
    </section>
  );
}
