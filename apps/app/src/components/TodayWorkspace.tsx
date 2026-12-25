'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import {
  AutonomyLadderBadge,
  DecisionCard,
  DeclineReasonPicker,
  ExecutiveAwarenessList,
  ImpactPreview,
  type DeclineReasonCode,
  type ExecutiveAwarenessRow,
} from '@archwayai/ui/decision';
import { AlertTriangle, Calendar, Check, CheckCircle2, Circle, ExternalLink, ListOrdered, Plus, Radio, Send, Sparkles, X } from 'lucide-react';
import { CrmSelect, type CrmSelectOption } from '@/components/CrmSelect';
import {
  formatBookingSlot,
  formatCurrencyCents,
  formatHumanLabel,
  formatRelativeTime,
  formatShortDate,
} from '@/lib/format';
import { useCrmStream } from '@/lib/use-crm-stream';
import { AutoCaptureQueueCard } from './AutoCaptureQueueCard';
import { StaleDealRescueButton } from './DealDeskAutopilotControls';
import { MeetingPrepPanel } from './MeetingPrepPanel';
import { dispatchRevenueAgentAsk } from '@/lib/revenue-agent-events';
import { TodayOnboardingChecklist } from './TodayOnboardingChecklist';

interface TodayData {
  source: 'live' | 'preview';
  generatedAt: string;
  summary: {
    openDealsCount: number;
    openPipelineCents: number;
    weightedPipelineCents: number;
    rottingDealsCount: number;
    openTasksCount: number;
    pendingDecisionsCount: number;
    currency: string;
  };
  pendingQuotes: Array<Record<string, unknown>>;
  agentProposals?: Array<Record<string, unknown>>;
  rottingDeals: Array<Record<string, unknown>>;
  openTasks: Array<Record<string, unknown>>;
  recentActivities: Array<Record<string, unknown>>;
  upcomingBookings?: Array<Record<string, unknown>>;
  onboardingCounts?: {
    mailboxCount: number;
    agentCount: number;
    evalRunCount: number;
  };
  pendingCaptures?: Array<Record<string, unknown>>;
  pendingCaptureCount?: number;
  meetingPreps?: Array<Record<string, unknown>>;
}

interface GtmSweepView {
  generated_at: string;
  dry_run: boolean;
  counts: {
    revivals_ready_now: number;
    revivals_total: number;
    single_threaded_deals: number;
    threading_at_risk_cents: number;
    renewals_upcoming_90d: number;
    dreaming_has_drift: boolean;
    dreaming_lines_added: number;
  };
  cadence_health: {
    total: number;
    active: number;
    stopped_reply: number;
    reply_pause_rate_pct: number;
  };
  queued: {
    revival_drafts: number;
    threading_drafts: number;
    total_queued: number;
  };
  top_actions: Array<{
    code: string;
    label: string;
    detail: string;
    href: string;
  }>;
}

interface StatusBanner {
  tone: 'success' | 'warn';
  text: string;
  actionUrl?: string;
  actionLabel?: string;
}

export function TodayWorkspace({ initialData }: { initialData: TodayData }) {
  const router = useRouter();
  const [quotes, setQuotes] = useState(initialData.pendingQuotes);
  const [proposals, setProposals] = useState(initialData.agentProposals ?? []);
  const [rottingDeals, setRottingDeals] = useState(initialData.rottingDeals);
  const [tasks, setTasks] = useState(initialData.openTasks);
  const [decliningId, setDecliningId] = useState<string | null>(null);
  const [declineCode, setDeclineCode] = useState<DeclineReasonCode | undefined>();
  const [declineNote, setDeclineNote] = useState('');
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [busyQuoteId, setBusyQuoteId] = useState<string | null>(null);
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);
  const [enrollingProposalId, setEnrollingProposalId] = useState<string | null>(null);
  const [sendingSlackProposalId, setSendingSlackProposalId] = useState<string | null>(null);
  const [sequenceCatalog, setSequenceCatalog] = useState<Array<{ slug: string; name: string }> | null>(null);
  const [mailboxCatalog, setMailboxCatalog] = useState<Array<{ id: string; email_address: string }> | null>(null);
  const [loadingEnrollMeta, setLoadingEnrollMeta] = useState(false);
  const [selectedSeqSlug, setSelectedSeqSlug] = useState('');
  const [selectedMailboxId, setSelectedMailboxId] = useState('');
  const [submittingEnroll, setSubmittingEnroll] = useState(false);
  const [reviewDrawerOpen, setReviewDrawerOpen] = useState(false);
  const [statusBanner, setStatusBanner] = useState<StatusBanner | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [runningSweep, setRunningSweep] = useState(false);
  const [sweepResult, setSweepResult] = useState<GtmSweepView | null>(null);

  const handleRunCommandSweep = async () => {
    setRunningSweep(true);
    setErrorBanner(null);
    try {
      const res = await fetch('/api/crm/gtm/command-sweep', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dry_run: false, max_per_category: 3 }),
      });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; sweep?: GtmSweepView; error?: { message?: string } } | null;
      if (!res.ok || !json?.ok || !json.sweep) {
        setErrorBanner(json?.error?.message ?? 'Could not run Morning GTM Command Sweep.');
        return;
      }
      setSweepResult(json.sweep);
      if (json.sweep.queued.total_queued > 0) {
        setStatusBanner({
          tone: 'success',
          text: `Morning GTM Sweep queued ${json.sweep.queued.total_queued} human-approval draft${json.sweep.queued.total_queued === 1 ? '' : 's'} onto /today.`,
        });
        router.refresh();
      }
    } catch {
      setErrorBanner('Network error running Morning GTM Command Sweep.');
    } finally {
      setRunningSweep(false);
    }
  };
  const [onboardingCounts, setOnboardingCounts] = useState<{
    mailboxCount: number;
    agentCount: number;
    evalRunCount: number;
  } | null>(initialData.onboardingCounts ?? null);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (initialData.onboardingCounts) {
      setOnboardingCounts(initialData.onboardingCounts);
      return;
    }
    let cancelled = false;
    Promise.all([
      fetch('/api/crm/mailboxes').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch('/api/crm/agents/principals').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      fetch('/api/crm/agents/eval/runs').then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]).then(([mb, ag, ev]) => {
      if (cancelled) return;
      const mailboxes = Array.isArray(mb?.mailboxes) ? mb.mailboxes : [];
      const principals = Array.isArray(ag?.principals) ? ag.principals : [];
      const runs = Array.isArray(ev?.runs) ? ev.runs : [];
      const passingEvals = runs.filter((r: Record<string, unknown>) => Boolean(r.passed_promotion_gate)).length;
      setOnboardingCounts({
        mailboxCount: mailboxes.length,
        agentCount: principals.length,
        evalRunCount: passingEvals,
      });
    });
    return () => {
      cancelled = true;
    };
  }, [initialData.onboardingCounts]);

  useEffect(() => {
    setQuotes(initialData.pendingQuotes);
    setProposals(initialData.agentProposals ?? []);
    setRottingDeals(initialData.rottingDeals);
    setTasks(initialData.openTasks);
  }, [
    initialData.generatedAt,
    initialData.pendingQuotes,
    initialData.agentProposals,
    initialData.rottingDeals,
    initialData.openTasks,
  ]);

  useEffect(() => {
    return () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!reviewDrawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setReviewDrawerOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [reviewDrawerOpen]);

  const stream = useCrmStream({
    enabled: initialData.source === 'live',
    onEvent: () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(() => router.refresh(), 300);
    },
  });

  const { summary } = initialData;
  const bookings = initialData.upcomingBookings ?? [];

  const approveQuote = async (quote: Record<string, unknown>) => {
    const qid = String(quote.id);
    if (busyQuoteId === qid) return;
    setBusyQuoteId(qid);
    setStatusBanner(null);
    setErrorBanner(null);
    try {
      const res = await fetch(`/api/crm/quotes/${encodeURIComponent(qid)}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision: 'approve',
          recipient_email: quote.recipient_email ? String(quote.recipient_email) : undefined,
        }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        status?: string;
        provider?: string;
        ledgerReceiptId?: string;
        actionId?: string;
        approvalUrl?: string;
        error?: { message?: string };
      };

      if (!res.ok || !json.ok) {
        setErrorBanner(json.error?.message ?? `Quote approval failed (${res.status})`);
        return;
      }

      if (json.status === 'pending_approval') {
        setQuotes((prev) =>
          prev.map((q) =>
            String(q.id) === qid
              ? {
                  ...q,
                  status: 'pending_approval',
                  ledger_action_id: json.actionId ?? q.ledger_action_id,
                  approval_url: json.approvalUrl,
                }
              : q,
          ),
        );
        setStatusBanner({
          tone: 'warn',
          text: `Action Ledger approval required for Quote v${String(quote.version_num)} (${json.actionId ?? 'pending'}).`,
          actionUrl: json.approvalUrl,
          actionLabel: 'Approve in Action Ledger',
        });
        return;
      }

      setQuotes((prev) => prev.filter((q) => String(q.id) !== qid));
      setStatusBanner({
        tone: 'success',
        text: `Quote v${String(quote.version_num)} sent via ${json.provider ?? 'Transactional email'}${json.ledgerReceiptId ? ` · Receipt ${json.ledgerReceiptId}` : ''}.`,
      });
    } catch {
      setErrorBanner('Could not reach Archway CRM API. Approval was not recorded.');
    } finally {
      setBusyQuoteId(null);
    }
  };

  const submitDecline = async (quote: Record<string, unknown>) => {
    const qid = String(quote.id);
    if (busyQuoteId === qid) return;
    setBusyQuoteId(qid);
    setStatusBanner(null);
    setErrorBanner(null);
    try {
      const res = await fetch(`/api/crm/quotes/${encodeURIComponent(qid)}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision: 'decline',
          reason_code: declineCode ?? 'wrong_judgment',
          note: declineNote || undefined,
        }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: { message?: string } };
      if (!res.ok || !json.ok) {
        setErrorBanner(json.error?.message ?? `Could not decline quote (${res.status})`);
        return;
      }
      setQuotes((prev) => prev.filter((q) => String(q.id) !== qid));
      setDecliningId(null);
      setDeclineCode(undefined);
      setDeclineNote('');
      setStatusBanner({
        tone: 'success',
        text: `Declined Quote v${String(quote.version_num)} and marked superseded with audit trail.`,
      });
    } catch {
      setErrorBanner('Could not reach Archway CRM API. Feedback was not saved.');
    } finally {
      setBusyQuoteId(null);
    }
  };

  const sendProposalToSlack = async (prop: Record<string, unknown>) => {
    const pid = String(prop.id);
    setSendingSlackProposalId(pid);
    setStatusBanner(null);
    setErrorBanner(null);
    try {
      const res = await fetch('/api/crm/integrations/slack/notify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          event_kind: 'approval_card',
          proposal_id: pid,
          headline: String(prop.headline ?? 'Proposal approval required'),
          body_markdown: String(prop.rationale ?? prop.draft_reply_text ?? ''),
          related_object_slug: prop.deal_id ? 'deal' : prop.object_slug ? String(prop.object_slug) : undefined,
          related_record_id: prop.deal_id ? String(prop.deal_id) : prop.record_id ? String(prop.record_id) : undefined,
          dedupe_key: `today_card:${pid}`,
        }),
      });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: { message?: string } } | null;
      if (!res.ok || !json?.ok) {
        setErrorBanner(
          json?.error?.message ??
            'Configure a Slack webhook or bot under Catalog & Settings -> Governance / Integrations to dispatch interactive approval cards.',
        );
        return;
      }
      setStatusBanner({
        tone: 'success',
        text: 'Dispatched interactive Slack Approval Card with Approve and Dismiss buttons.',
      });
    } catch {
      setErrorBanner('Could not reach Slack notification endpoint.');
    } finally {
      setSendingSlackProposalId(null);
    }
  };

  const openEnrollPanel = async (pid: string) => {
    if (enrollingProposalId === pid) {
      setEnrollingProposalId(null);
      return;
    }
    setEnrollingProposalId(pid);
    setErrorBanner(null);
    if (sequenceCatalog && mailboxCatalog) return;
    setLoadingEnrollMeta(true);
    try {
      const [tplRes, mbRes] = await Promise.all([
        fetch('/api/crm/sequence-templates').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/mailboxes').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);
      const tpls = Array.isArray(tplRes?.templates)
        ? (tplRes.templates as Array<Record<string, unknown>>)
            .filter((t) => String(t.status ?? 'active') === 'active')
            .map((t) => ({ slug: String(t.slug), name: String(t.name ?? t.slug) }))
        : [];
      const mbs = Array.isArray(mbRes?.mailboxes)
        ? (mbRes.mailboxes as Array<Record<string, unknown>>).map((m) => ({
            id: String(m.id),
            email_address: String(m.email_address ?? m.id),
          }))
        : [];
      setSequenceCatalog(tpls);
      setMailboxCatalog(mbs);
      if (tpls[0] && !selectedSeqSlug) setSelectedSeqSlug(tpls[0].slug);
      if (mbs[0] && !selectedMailboxId) setSelectedMailboxId(mbs[0].id);
    } finally {
      setLoadingEnrollMeta(false);
    }
  };

  const submitProposalSequenceEnroll = async (proposal: Record<string, unknown>) => {
    const personId = proposal.person_id ? String(proposal.person_id) : '';
    if (!personId || !selectedSeqSlug || !selectedMailboxId) {
      setErrorBanner('Choose both a sequence template and a connected mailbox to enroll.');
      return;
    }
    setSubmittingEnroll(true);
    setStatusBanner(null);
    setErrorBanner(null);
    try {
      const res = await fetch('/api/crm/cadences/enroll', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sequence_slug: selectedSeqSlug,
          mailbox_id: selectedMailboxId,
          person_id: personId,
          ...(proposal.deal_id ? { deal_id: String(proposal.deal_id) } : {}),
        }),
      });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; error?: { message?: string } } | null;
      if (!res.ok || !json?.ok) {
        setErrorBanner(json?.error?.message ?? `Could not enroll contact in sequence (${res.status}).`);
        return;
      }
      const seqLabel = sequenceCatalog?.find((s) => s.slug === selectedSeqSlug)?.name ?? selectedSeqSlug;
      setEnrollingProposalId(null);
      setStatusBanner({
        tone: 'success',
        text: `Enrolled ${String(proposal.person_name || proposal.person_email || 'buyer')} into "${seqLabel}". Auto-pauses on reply or booked meeting.`,
      });
    } catch {
      setErrorBanner('Could not reach Archway CRM API. Sequence enrollment did not complete.');
    } finally {
      setSubmittingEnroll(false);
    }
  };

  const approveProposal = async (proposal: Record<string, unknown>) => {
    const pid = String(proposal.id);
    if (busyProposalId === pid) return;
    setBusyProposalId(pid);
    setStatusBanner(null);
    setErrorBanner(null);
    try {
      const res = await fetch(`/api/crm/agent-proposals/${encodeURIComponent(pid)}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approve' }),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        status?: string;
        provider?: string | null;
        ledgerReceiptId?: string | null;
        actionId?: string;
        approvalUrl?: string;
        error?: { message?: string };
      };
      if (!res.ok || !json.ok) {
        setErrorBanner(json.error?.message ?? `Proposal execution failed (${res.status})`);
        return;
      }
      if (json.status === 'pending_approval') {
        setProposals((prev) =>
          prev.map((p) =>
            String(p.id) === pid
              ? { ...p, ledger_action_id: json.actionId, approval_url: json.approvalUrl }
              : p,
          ),
        );
        setStatusBanner({
          tone: 'warn',
          text: `Action Ledger approval required for Reply Agent proposal (${json.actionId ?? 'pending'}).`,
          actionUrl: json.approvalUrl,
          actionLabel: 'Approve in Action Ledger',
        });
        return;
      }
      setProposals((prev) => prev.filter((p) => String(p.id) !== pid));
      setStatusBanner({
        tone: 'success',
        text: json.provider
          ? `Reply Agent response sent via ${json.provider}${json.ledgerReceiptId ? ` · Receipt ${json.ledgerReceiptId}` : ''}.`
          : `Reply Agent proposal executed and logged on timeline.`,
      });
    } catch {
      setErrorBanner('Could not reach Archway CRM API. Proposal was not executed.');
    } finally {
      setBusyProposalId(null);
    }
  };

  const declineProposal = async (proposal: Record<string, unknown>) => {
    const pid = String(proposal.id);
    if (busyProposalId === pid) return;
    setBusyProposalId(pid);
    setStatusBanner(null);
    setErrorBanner(null);
    try {
      const res = await fetch(`/api/crm/agent-proposals/${encodeURIComponent(pid)}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision: 'decline',
          reason_code: declineCode ?? 'wrong_judgment',
          note: declineNote || undefined,
        }),
      });
      const json = (await res.json()) as { ok?: boolean; error?: { message?: string } };
      if (!res.ok || !json.ok) {
        setErrorBanner(json.error?.message ?? `Could not decline proposal (${res.status})`);
        return;
      }
      setProposals((prev) => prev.filter((p) => String(p.id) !== pid));
      setDecliningId(null);
      setDeclineCode(undefined);
      setDeclineNote('');
      setStatusBanner({ tone: 'success', text: 'Recorded decline feedback for Reply Agent proposal.' });
    } catch {
      setErrorBanner('Could not reach Archway CRM API. Feedback was not saved.');
    } finally {
      setBusyProposalId(null);
    }
  };

  const scheduleRottingFollowUp = async (deal: Record<string, unknown>) => {
    const dealId = String(deal.id);
    const stageName = String(deal.stage_name ?? formatHumanLabel(String(deal.stage_slug ?? '')));
    const title = `Unblock ${String(deal.title)} (${String(deal.days_in_stage)}d in ${stageName})`;
    setErrorBanner(null);
    const res = await fetch('/api/crm/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        object_slug: 'deal',
        record_id: dealId,
        title,
        priority: 'high',
        due_at: new Date(Date.now() + 24 * 3_600_000).toISOString(),
      }),
    }).catch(() => null);
    const json = res && res.ok ? ((await res.json()) as { task?: Record<string, unknown> }) : null;
    setTasks((prev) => [
      json?.task ?? {
        id: `local-${Date.now()}`,
        object_slug: 'deal',
        record_id: dealId,
        title,
        priority: 'high',
        status: 'open',
        due_at: new Date(Date.now() + 24 * 3_600_000).toISOString(),
      },
      ...prev,
    ]);
    setRottingDeals((prev) => prev.filter((d) => String(d.id) !== dealId));
    setStatusBanner({ tone: 'success', text: `Follow-up task added for ${String(deal.title)}.` });
  };

  const toggleTaskDone = async (taskId: string) => {
    await fetch(`/api/crm/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'completed' }),
    }).catch(() => {});
    setTasks((prev) => prev.filter((t) => String(t.id) !== taskId));
  };

  const handleAddTask = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newTaskTitle.trim();
    if (!title) return;
    setNewTaskTitle('');
    const res = await fetch('/api/crm/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title, priority: 'normal' }),
    }).catch(() => null);
    const json = res && res.ok ? ((await res.json()) as { task?: Record<string, unknown> }) : null;
    setTasks((prev) => [
      json?.task ?? { id: `local-${Date.now()}`, title, priority: 'normal', status: 'open' },
      ...prev,
    ]);
  };

  const awarenessRows: ExecutiveAwarenessRow[] = initialData.recentActivities.slice(0, 8).map((a) => ({
    id: String(a.id),
    timeLabel: formatRelativeTime(String(a.occurred_at)),
    actorLabel: `${formatHumanLabel(String(a.actor_kind ?? 'system'))} · ${String(a.actor_id)}`,
    summary: String(a.summary),
    inspectHref: `/records/${String(a.object_slug)}/${String(a.record_id)}`,
  }));

  const pendingCaptureCount = initialData.pendingCaptureCount ?? 0;
  const totalReview = quotes.length + proposals.length + pendingCaptureCount;
  const actionableReviewCount = quotes.length + proposals.length;
  const pendingDecisionsTotal = quotes.length + proposals.length + rottingDeals.length;
  const pendingDecisionParts = [
    quotes.length > 0 ? `${quotes.length} ${quotes.length === 1 ? 'quote' : 'quotes'}` : null,
    proposals.length > 0 ? `${proposals.length} ${proposals.length === 1 ? 'agent reply' : 'agent replies'}` : null,
    rottingDeals.length > 0
      ? `${rottingDeals.length} ${rottingDeals.length === 1 ? 'overdue deal' : 'overdue deals'}`
      : null,
  ].filter(Boolean);
  const pendingDecisionSummary =
    pendingDecisionParts.length === 0 ? 'Inbox clear' : pendingDecisionParts.join(' · ');

  return (
    <div className="crm-page">
      {onboardingCounts && (
        <TodayOnboardingChecklist
          mailboxCount={onboardingCounts.mailboxCount}
          recordCount={summary.openDealsCount}
          agentCount={onboardingCounts.agentCount}
          evalRunCount={onboardingCounts.evalRunCount}
        />
      )}
      {initialData.source === 'preview' && (
        <div className="crm-subtle-banner">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
            <span className="crm-live-dot crm-live-dot-warn" aria-hidden="true" />
            <span>Sample workspace active. Connect your CRM backend to load live records.</span>
          </span>
          <AutonomyLadderBadge rung="human_approved" acceptanceRatePct={96} />
        </div>
      )}

      {errorBanner && (
        <div className="crm-gate-callout" role="alert">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.75rem' }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', fontWeight: 600, color: 'var(--ds-danger)' }}>
              <AlertTriangle size={15} />
              {errorBanner}
            </span>
            <button type="button" className="crm-btn crm-btn-sm" onClick={() => setErrorBanner(null)}>
              Dismiss
            </button>
          </div>
        </div>
      )}

      {statusBanner && (
        <div
          className="crm-subtle-banner"
          style={
            statusBanner.tone === 'warn'
              ? {
                  borderColor: 'color-mix(in srgb, var(--ds-warning) 28%, transparent)',
                  backgroundColor: 'var(--ds-warning-soft)',
                  color: 'var(--ds-warning)',
                }
              : {
                  borderColor: 'color-mix(in srgb, var(--ds-success) 28%, transparent)',
                  backgroundColor: 'var(--ds-success-soft)',
                  color: 'var(--ds-success)',
                }
          }
        >
          <span>{statusBanner.text}</span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
            {statusBanner.actionUrl && (
              <a
                href={statusBanner.actionUrl}
                target="_blank"
                rel="noreferrer"
                className="crm-btn crm-btn-sm"
              >
                {statusBanner.actionLabel ?? 'Open Action Ledger'}
                <ExternalLink size={12} />
              </a>
            )}
            <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={() => setStatusBanner(null)}>
              Dismiss
            </button>
          </div>
        </div>
      )}

      {stream.lastToast && (
        <div className="crm-redirect-banner" role="status">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
            <Radio size={14} style={{ color: 'var(--ds-info)' }} />
            <span>{stream.lastToast}</span>
          </span>
          <button type="button" className="crm-btn crm-btn-ghost crm-btn-sm" onClick={stream.clearToast}>
            Dismiss
          </button>
        </div>
      )}

      {/* Wave U: Morning GTM Command Sweep Strip */}
      <section className="crm-card" aria-label="Morning GTM Command" style={{ gap: '0.625rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <div style={{ display: 'grid', gap: '0.125rem', minWidth: 0, flex: '1 1 18rem' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
              <Sparkles size={14} style={{ color: 'var(--ds-brand)' }} />
              <strong style={{ fontSize: '0.875rem' }}>Morning GTM Command</strong>
              <span className="crm-pill crm-pill-agent">Human-Approved</span>
            </div>
            <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
              Sweeps Revival Radar, Buying Committee Threading Gaps, Knowledge Dreaming drift, and Multi-Inbox Sequences in one pass.
            </span>
          </div>
          <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
            <button
              type="button"
              className="crm-btn crm-btn-primary crm-btn-sm"
              disabled={runningSweep}
              onClick={() => void handleRunCommandSweep()}
            >
              <Sparkles size={12} /> {runningSweep ? 'Sweeping GTM Stack...' : 'Run Morning GTM Sweep'}
            </button>
            <Link href="/reports" className="crm-btn crm-btn-sm">Reports</Link>
            <Link href="/catalog?tab=knowledge" className="crm-btn crm-btn-sm">Knowledge</Link>
            <Link href="/inbox?tab=sequences" className="crm-btn crm-btn-sm">Sequences</Link>
          </div>
        </div>

        {sweepResult && (
          <div style={{ display: 'grid', gap: '0.5rem' }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 9rem), 1fr))', gap: '0.5rem' }}>
              <div style={{ padding: '0.5625rem 0.6875rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.125rem' }}>
                <span className="crm-dim" style={{ fontSize: '0.75rem' }}>Revivals Ready</span>
                <strong className="crm-num" style={{ fontSize: '1rem', color: sweepResult.counts.revivals_ready_now > 0 ? 'var(--ds-brand)' : undefined }}>
                  {sweepResult.counts.revivals_ready_now}
                </strong>
              </div>
              <div style={{ padding: '0.5625rem 0.6875rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.125rem' }}>
                <span className="crm-dim" style={{ fontSize: '0.75rem' }}>Single-Threaded</span>
                <strong className="crm-num" style={{ fontSize: '1rem', color: sweepResult.counts.single_threaded_deals > 0 ? 'var(--ds-warning)' : 'var(--ds-success)' }}>
                  {sweepResult.counts.single_threaded_deals}
                </strong>
              </div>
              <div style={{ padding: '0.5625rem 0.6875rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.125rem' }}>
                <span className="crm-dim" style={{ fontSize: '0.75rem' }}>Knowledge Drift</span>
                <strong className="crm-num" style={{ fontSize: '1rem' }}>
                  {sweepResult.counts.dreaming_has_drift ? `+${sweepResult.counts.dreaming_lines_added} lines` : 'Synced'}
                </strong>
              </div>
              <div style={{ padding: '0.5625rem 0.6875rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.125rem' }}>
                <span className="crm-dim" style={{ fontSize: '0.75rem' }}>Sequences</span>
                <strong className="crm-num" style={{ fontSize: '1rem' }}>
                  {sweepResult.cadence_health.active} active · {sweepResult.cadence_health.stopped_reply} replied
                </strong>
              </div>
            </div>

            {sweepResult.top_actions.length > 0 && (
              <div style={{ display: 'grid', gap: '0.3125rem' }}>
                {sweepResult.top_actions.map((act) => (
                  <Link
                    key={act.code}
                    href={act.href}
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '0.375rem',
                      padding: '0.5rem 0.6875rem',
                      borderRadius: '8px',
                      border: '1px solid var(--ds-line)',
                      backgroundColor: 'var(--ds-card)',
                      textDecoration: 'none',
                      color: 'inherit',
                      fontSize: '0.8125rem',
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <strong>{act.label}</strong>{' '}
                      <span className="crm-muted">{act.detail}</span>
                    </div>
                    <span className="crm-pill">Open</span>
                  </Link>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {totalReview > 0 && (
        <div className="crm-subtle-banner" role="region" aria-label="For review">
          <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
            <span className="crm-pastel-tag" data-tone="amber">
              For review
            </span>
            <strong style={{ color: 'var(--ds-foreground)', fontWeight: 600 }}>
              {totalReview} {totalReview === 1 ? 'item' : 'items'} waiting for review
            </strong>
            <span className="crm-dim">
              {[
                quotes.length > 0 ? `${quotes.length} ${quotes.length === 1 ? 'quote' : 'quotes'}` : null,
                proposals.length > 0 ? `${proposals.length} ${proposals.length === 1 ? 'reply draft' : 'reply drafts'}` : null,
                pendingCaptureCount > 0 ? `${pendingCaptureCount} ${pendingCaptureCount === 1 ? 'auto-capture' : 'auto-captures'}` : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </div>
          <button
            type="button"
            className="crm-btn crm-btn-primary crm-btn-sm"
            onClick={() => setReviewDrawerOpen(true)}
          >
            Review all in split pane
          </button>
        </div>
      )}

      {/* Calm integer-cents summary strip */}
      <section className="crm-kpi-strip-compact" aria-label="Pipeline summary">
        <div className="crm-kpi-card">
          <span className="crm-kpi-label">Open pipeline</span>
          <span className="crm-kpi-value">
            {formatCurrencyCents(summary.openPipelineCents, summary.currency)}
          </span>
          <span className="crm-kpi-sub">
            {summary.openDealsCount} active B2B {summary.openDealsCount === 1 ? 'deal' : 'deals'}
          </span>
        </div>
        <div className="crm-kpi-card">
          <span className="crm-kpi-label">Weighted forecast</span>
          <span className="crm-kpi-value">
            {formatCurrencyCents(summary.weightedPipelineCents, summary.currency)}
          </span>
          <span className="crm-kpi-sub">Probability-weighted</span>
        </div>
        <div className="crm-kpi-card">
          <span className="crm-kpi-label">Rotting deals</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
            <span
              className="crm-kpi-value"
              style={{ color: rottingDeals.length > 0 ? 'var(--ds-danger)' : 'var(--ds-foreground)' }}
            >
              {rottingDeals.length}
            </span>
            {rottingDeals.length > 0 && (
              <span className="crm-pill crm-pill-danger">Needs follow-up</span>
            )}
          </div>
          <span className="crm-kpi-sub">
            {rottingDeals.length > 0 ? 'Exceeds configured stage SLA' : 'All deals inside SLA'}
          </span>
        </div>
        <div className="crm-kpi-card">
          <span className="crm-kpi-label">Pending decisions</span>
          <span className="crm-kpi-value">{pendingDecisionsTotal}</span>
          <span className="crm-kpi-sub">{pendingDecisionSummary}</span>
        </div>
      </section>

      <div className="crm-today-grid">
        {/* Left: Needs Your Decision (Action Ledger Decision Cards) + Rotting Watch Strip */}
        <section className="crm-section" aria-label="Needs your decision">
          <div className="crm-section-head">
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
              <h2>Needs your decision</h2>
              {initialData.source === 'live' && (
                <span className="crm-pill" title="Org-scoped Server-Sent Events live stream">
                  <span
                    className={`crm-live-dot ${stream.connected ? '' : 'crm-live-dot-warn'}`}
                    aria-hidden="true"
                  />
                  {stream.connected ? 'Live' : 'Connecting'}
                </span>
              )}
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                onClick={() =>
                  dispatchRevenueAgentAsk({
                    question: 'What should I focus on today?',
                    routeContext: '/today',
                  })
                }
              >
                <Sparkles size={13} /> Ask Agent
              </button>
              <Link href="/pipeline" className="crm-btn crm-btn-sm">
                Open Pipeline →
              </Link>
            </div>
          </div>

          {quotes.length === 0 && proposals.length === 0 && rottingDeals.length === 0 ? (
            <div className="crm-empty-card">
              <div className="crm-empty-icon crm-empty-icon-ok" aria-hidden="true">
                <Check size={20} />
              </div>
              <h3 style={{ margin: 0, fontSize: '1.0625rem', fontWeight: 600 }}>All caught up</h3>
              <p className="crm-muted" style={{ margin: 0, maxWidth: '25rem' }}>
                No quotes or stage-gate approvals are waiting, and every open wholesale deal is inside its stage SLA.
              </p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', marginTop: '0.375rem' }}>
                <Link href="/pipeline" className="crm-btn crm-btn-primary">
                  Review Pipeline
                </Link>
                <Link href="/directory/deal" className="crm-btn">
                  Open Directory
                </Link>
              </div>
            </div>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '1rem', minWidth: 0 }}>
              {quotes.map((q) => {
                const qid = String(q.id);
                const amount = formatCurrencyCents(Number(q.total_cents ?? 0), String(q.currency ?? 'USD'));
                const isPendingLedger = String(q.status ?? '') === 'pending_approval';
                const approvalUrl = typeof q.approval_url === 'string' ? q.approval_url : undefined;
                return (
                  <div key={qid} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.625rem', minWidth: 0 }}>
                    <DecisionCard
                      eyebrow={`Quote v${String(q.version_num)} · ${String(q.company_name ?? 'B2B Account')}`}
                      urgencyLabel={isPendingLedger ? 'Pending approval' : 'Action Ledger gate'}
                      highRisk
                      headline={`Issue ${amount} quote to ${String(q.recipient_email ?? 'buyer')}`}
                      artifact={
                        <ImpactPreview
                          scopeLabel={String(q.deal_title ?? q.title)}
                          metrics={[
                            { label: 'Quote total', value: amount, tone: 'positive' },
                            { label: 'Version', value: `v${String(q.version_num)}`, tone: 'neutral' },
                            { label: 'Deal stage', value: formatHumanLabel(String(q.stage_slug ?? 'proposal')), tone: 'neutral' },
                            { label: 'Delivery', value: 'Transactional email', tone: 'neutral' },
                          ]}
                          notice={
                            isPendingLedger
                              ? `Awaiting Action Ledger approval (${String(q.ledger_action_id ?? 'approval pending')}).`
                              : 'Cold outbound is blocked on transactional email. Requires approval before sending.'
                          }
                        />
                      }
                      trustLine="Proposes to Action Ledger, sends via transactional email, and records an immutable receipt."
                      primaryLabel={
                        busyQuoteId === qid
                          ? 'Submitting...'
                          : isPendingLedger
                            ? 'Re-check & send'
                            : 'Approve & send via Ledger'
                      }
                      onPrimary={() => approveQuote(q)}
                      declineLabel="Request changes"
                      onDecline={() => setDecliningId(decliningId === qid ? null : qid)}
                      detailsHref={`/records/deal/${String(q.deal_id)}`}
                    />
                    {approvalUrl && (
                      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        <a
                          href={approvalUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="crm-btn crm-btn-sm"
                        >
                          Open Action Ledger approval ({String(q.ledger_action_id ?? 'pending')})
                          <ExternalLink size={12} />
                        </a>
                      </div>
                    )}
                    {decliningId === qid && (
                      <DeclineReasonPicker
                        selected={declineCode}
                        onSelect={setDeclineCode}
                        noteValue={declineNote}
                        onNoteChange={setDeclineNote}
                        onSubmit={() => submitDecline(q)}
                        onCancel={() => setDecliningId(null)}
                      />
                    )}
                  </div>
                );
              })}

              {proposals.map((prop) => {
                const pid = String(prop.id);
                const intentLabel = formatHumanLabel(String(prop.intent ?? 'reply'));
                const confidencePct = Math.round(Number(prop.confidence_bps ?? 8500) / 100);
                const isHighRisk = String(prop.risk ?? '') === 'high';
                const draftText = prop.draft_reply_text ? String(prop.draft_reply_text) : '';
                const propPayload = (prop.payload_json as Record<string, unknown> | undefined) ?? {};
                const aiModelTag =
                  typeof propPayload.ai_model === 'string' && propPayload.ai_model !== 'rule-engine-v1'
                    ? ` · ${propPayload.ai_model}`
                    : '';
                const approvalUrl = typeof prop.approval_url === 'string' ? prop.approval_url : undefined;
                const detailsHref = prop.deal_id
                  ? `/records/deal/${String(prop.deal_id)}`
                  : `/records/${String(prop.object_slug ?? 'person')}/${String(prop.record_id)}`;
                return (
                  <div key={pid} style={{ display: 'grid', gap: '0.625rem' }}>
                    <DecisionCard
                      eyebrow={`Reply Agent · ${intentLabel} (${confidencePct}% conf.${aiModelTag})`}
                      urgencyLabel={isHighRisk ? 'Action Ledger gate' : 'Draft response'}
                      highRisk={isHighRisk}
                      headline={String(prop.headline)}
                      artifact={
                        <ImpactPreview
                          scopeLabel={String(prop.deal_title ?? prop.company_name ?? prop.person_email ?? 'Deal room')}
                          metrics={[
                            { label: 'Buyer intent', value: intentLabel, tone: 'positive' },
                            { label: 'Confidence', value: `${confidencePct}%`, tone: 'neutral' },
                            { label: 'Risk tier', value: formatHumanLabel(String(prop.risk ?? 'standard')), tone: isHighRisk ? 'warning' : 'neutral' },
                            { label: 'Contact', value: String(prop.person_name || prop.person_email || 'Buyer'), tone: 'neutral' },
                          ]}
                          notice={
                            draftText
                              ? `Draft reply: "${draftText.slice(0, 180)}${draftText.length > 180 ? '…' : ''}"`
                              : String(prop.rationale ?? '')
                          }
                        />
                      }
                      trustLine={String(prop.rationale ?? 'Classified inbound reply with audited timeline logging.')}
                      primaryLabel={
                        busyProposalId === pid
                          ? 'Executing...'
                          : draftText
                            ? 'Approve & send reply'
                            : 'Approve proposal'
                      }
                      onPrimary={() => approveProposal(prop)}
                      declineLabel="Dismiss"
                      onDecline={() => setDecliningId(decliningId === pid ? null : pid)}
                      detailsHref={detailsHref}
                    />
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', gap: '0.5rem' }}>
                      <button
                        type="button"
                        className="crm-btn crm-btn-sm"
                        disabled={sendingSlackProposalId === pid}
                        onClick={() => void sendProposalToSlack(prop)}
                      >
                        <Send size={12} /> {sendingSlackProposalId === pid ? 'Sending...' : 'Send to Slack'}
                      </button>
                      {Boolean(prop.person_id) && (
                        <button
                          type="button"
                          className="crm-btn crm-btn-sm"
                          onClick={() => void openEnrollPanel(pid)}
                        >
                          <ListOrdered size={12} /> {enrollingProposalId === pid ? 'Close Sequence' : 'Enroll in Sequence'}
                        </button>
                      )}
                      {approvalUrl && (
                        <a href={approvalUrl} target="_blank" rel="noreferrer" className="crm-btn crm-btn-sm">
                          Open Action Ledger approval
                          <ExternalLink size={12} />
                        </a>
                      )}
                    </div>
                    {enrollingProposalId === pid && (
                      <div
                        style={{
                          padding: '0.75rem',
                          borderRadius: '10px',
                          border: '1px solid var(--ds-line)',
                          backgroundColor: 'var(--ds-subtle)',
                          display: 'grid',
                          gridTemplateColumns: 'minmax(0, 1fr)',
                          gap: '0.625rem',
                        }}
                      >
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.375rem' }}>
                          <strong style={{ fontSize: '0.8125rem' }}>
                            Enroll {String(prop.person_name || prop.person_email || 'contact')} in outbound sequence
                          </strong>
                          <span className="crm-pill crm-pill-ok">Auto-pauses on reply or booked call</span>
                        </div>
                        {loadingEnrollMeta ? (
                          <span className="crm-dim" style={{ fontSize: '0.8125rem' }}>Loading sequences and mailboxes...</span>
                        ) : !sequenceCatalog || sequenceCatalog.length === 0 || !mailboxCatalog || mailboxCatalog.length === 0 ? (
                          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', fontSize: '0.8125rem' }}>
                            <span className="crm-muted">
                              {!mailboxCatalog || mailboxCatalog.length === 0
                                ? 'Connect a rep mailbox first to send sequence steps.'
                                : 'Create a vertical sequence template first (SaaS Demo Follow-Up or Agency Audit).'}
                            </span>
                            <Link href="/catalog?tab=playbooks" className="crm-btn crm-btn-sm">
                              Open Sequences &amp; Playbooks
                            </Link>
                          </div>
                        ) : (
                          <div
                            style={{
                              display: 'grid',
                              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11.5rem), 1fr))',
                              gap: '0.5rem',
                              alignItems: 'end',
                            }}
                          >
                            <div style={{ display: 'grid', gap: '0.25rem', minWidth: 0 }}>
                              <span className="crm-form-label">Sequence template</span>
                              <CrmSelect
                                ariaLabel="Sequence template to enroll"
                                size="sm"
                                value={selectedSeqSlug}
                                options={sequenceCatalog.map((s): CrmSelectOption => ({ value: s.slug, label: s.name }))}
                                onChange={setSelectedSeqSlug}
                              />
                            </div>
                            <div style={{ display: 'grid', gap: '0.25rem', minWidth: 0 }}>
                              <span className="crm-form-label">Sender mailbox</span>
                              <CrmSelect
                                ariaLabel="Sender mailbox"
                                size="sm"
                                value={selectedMailboxId}
                                options={mailboxCatalog.map((m): CrmSelectOption => ({ value: m.id, label: m.email_address }))}
                                onChange={setSelectedMailboxId}
                              />
                            </div>
                            <button
                              type="button"
                              className="crm-btn crm-btn-primary crm-btn-sm"
                              disabled={submittingEnroll}
                              onClick={() => void submitProposalSequenceEnroll(prop)}
                            >
                              {submittingEnroll ? 'Enrolling...' : 'Start Sequence'}
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                    {decliningId === pid && (
                      <DeclineReasonPicker
                        selected={declineCode}
                        onSelect={setDeclineCode}
                        noteValue={declineNote}
                        onNoteChange={setDeclineNote}
                        onSubmit={() => declineProposal(prop)}
                        onCancel={() => setDecliningId(null)}
                      />
                    )}
                  </div>
                );
              })}

              {rottingDeals.length > 0 && (
                <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '0.5rem', minWidth: 0, marginTop: quotes.length > 0 ? '0.25rem' : 0 }}>
                  <div className="crm-section-head">
                    <h3 style={{ margin: 0, fontSize: '0.875rem', fontWeight: 600 }}>Rotting deals watch</h3>
                    <span className="crm-dim">Past configured stage SLA</span>
                  </div>
                  {rottingDeals.map((deal) => {
                    const amount = formatCurrencyCents(Number(deal.amount_cents ?? 0), String(deal.currency ?? 'USD'));
                    const stageLabel = String(deal.stage_name ?? formatHumanLabel(String(deal.stage_slug ?? '')));
                    return (
                      <div key={String(deal.id)} className="crm-rotting-row">
                        <div style={{ display: 'grid', gap: '0.25rem', flex: '1 1 12rem', minWidth: 0 }}>
                          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                            <Link
                              href={`/records/deal/${String(deal.id)}`}
                              style={{ fontWeight: 600, fontSize: '0.875rem', textDecoration: 'none' }}
                            >
                              {String(deal.title)}
                            </Link>
                            <span className="crm-pill crm-pill-danger crm-mono">
                              {String(deal.days_in_stage)}d / {String(deal.rotting_days)}d SLA
                            </span>
                          </div>
                          <div className="crm-muted" style={{ fontSize: '0.75rem' }}>
                            {String(deal.company_name ?? 'Account')} · {stageLabel} ·{' '}
                            <span className="crm-num" style={{ fontWeight: 600, color: 'var(--ds-foreground)' }}>
                              {amount}
                            </span>{' '}
                            · Close {formatShortDate(deal.close_date ? String(deal.close_date) : null)}
                          </div>
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', minWidth: 0, maxWidth: '100%' }}>
                          <StaleDealRescueButton
                            dealId={String(deal.id)}
                            dealTitle={String(deal.title)}
                            compact
                          />
                          <button
                            type="button"
                            className="crm-btn crm-btn-sm"
                            onClick={() => scheduleRottingFollowUp(deal)}
                          >
                            Add 24h follow-up
                          </button>
                          <Link
                            href={`/records/deal/${String(deal.id)}`}
                            className="crm-muted"
                            style={{ fontSize: '0.75rem', fontWeight: 500, textDecoration: 'none' }}
                          >
                            Open →
                          </Link>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </section>

        {/* Right: Auto-Capture Queue + Open Tasks + Upcoming Bookings + Executive Awareness Log */}
        <div style={{ display: 'grid', gap: '1.25rem' }}>
          <AutoCaptureQueueCard
            compact={true}
            onAccepted={() => router.refresh()}
            initialSuggestions={initialData.pendingCaptures}
            initialPendingCount={initialData.pendingCaptureCount}
          />
          <section className="crm-section" aria-label="Open tasks">
            <div className="crm-card">
              <div className="crm-section-head">
                <h2 style={{ fontSize: '0.875rem' }}>Open tasks</h2>
                <span className="crm-pill crm-mono">{tasks.length}</span>
              </div>

              <form onSubmit={handleAddTask} style={{ display: 'flex', gap: '0.5rem', minWidth: 0 }}>
                <input
                  className="crm-input"
                  style={{ flex: 1, minWidth: 0 }}
                  placeholder="Add a quick follow-up task..."
                  value={newTaskTitle}
                  onChange={(e) => setNewTaskTitle(e.target.value)}
                />
                <button type="submit" className="crm-btn" style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>
                  <Plus size={14} /> Add
                </button>
              </form>

              {tasks.length === 0 ? (
                <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                  All tasks completed.
                </p>
              ) : (
                <div style={{ display: 'grid', gap: '0.5rem' }}>
                  {tasks.map((t) => {
                    const priority = String(t.priority ?? 'normal');
                    return (
                      <div
                        key={String(t.id)}
                        style={{
                          display: 'flex',
                          alignItems: 'flex-start',
                          gap: '0.625rem',
                          paddingTop: '0.5rem',
                          borderTop: '1px solid var(--ds-line)',
                        }}
                      >
                        <button
                          type="button"
                          className="crm-btn crm-btn-ghost"
                          style={{ padding: '0.125rem', minHeight: 'auto' }}
                          aria-label={`Complete task ${String(t.title)}`}
                          onClick={() => toggleTaskDone(String(t.id))}
                        >
                          {t.status === 'completed' ? <CheckCircle2 size={16} /> : <Circle size={16} />}
                        </button>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: '0.8125rem', fontWeight: 500 }}>{String(t.title)}</div>
                          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', marginTop: '0.25rem', fontSize: '0.75rem' }}>
                            <span
                              className={`crm-pill ${
                                priority === 'urgent'
                                  ? 'crm-pill-danger'
                                  : priority === 'high'
                                    ? 'crm-pill-warn'
                                    : ''
                              }`}
                            >
                              {formatHumanLabel(priority)}
                            </span>
                            {Boolean(t.due_at) && (
                              <span className="crm-dim crm-mono">Due {formatShortDate(String(t.due_at))}</span>
                            )}
                            {Boolean(t.object_slug && t.record_id) && (
                              <Link
                                href={`/records/${String(t.object_slug)}/${String(t.record_id)}`}
                                style={{ color: 'var(--ds-foreground)', fontWeight: 500, textDecoration: 'none' }}
                              >
                                Open record →
                              </Link>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>

          {bookings.length > 0 && (
            <section className="crm-section" aria-label="Upcoming bookings">
              <div className="crm-card">
                <div className="crm-section-head">
                  <h2 style={{ fontSize: '0.875rem', display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                    <Calendar size={14} style={{ color: 'var(--ds-muted)' }} />
                    Upcoming bookings
                  </h2>
                  <span className="crm-dim">Confirmed</span>
                </div>
                <div style={{ display: 'grid', gap: '0.5rem' }}>
                  {bookings.slice(0, 4).map((b) => {
                    const slot = formatBookingSlot(b.slot_start_at ? String(b.slot_start_at) : null);
                    const href = b.deal_id
                      ? `/records/deal/${String(b.deal_id)}`
                      : b.person_id
                        ? `/records/person/${String(b.person_id)}`
                        : null;
                    return (
                      <div
                        key={String(b.id)}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '0.75rem',
                          paddingTop: '0.5rem',
                          borderTop: '1px solid var(--ds-line)',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '0.625rem', minWidth: 0 }}>
                          <div style={{ width: '3.25rem', flexShrink: 0, display: 'grid' }}>
                            <span className="crm-mono" style={{ fontSize: '0.75rem', fontWeight: 600 }}>
                              {slot.time}
                            </span>
                            <span className="crm-dim" style={{ fontSize: '0.6875rem' }}>
                              {slot.day}
                            </span>
                          </div>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                              {String(b.guest_name ?? b.guest_email_norm ?? 'Guest')}
                              {b.company_name ? ` · ${String(b.company_name)}` : ''}
                            </div>
                            {Boolean(b.notes) && (
                              <div className="crm-muted" style={{ fontSize: '0.75rem' }}>
                                {String(b.notes)}
                              </div>
                            )}
                          </div>
                        </div>
                        {href && (
                          <Link
                            href={href}
                            style={{ fontSize: '0.75rem', fontWeight: 500, color: 'var(--ds-info)', textDecoration: 'none', flexShrink: 0 }}
                          >
                            Brief →
                          </Link>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </section>
          )}

          <MeetingPrepPanel bookings={bookings} compact={true} initialPreps={initialData.meetingPreps} />

          <section className="crm-section" aria-label="Agent and Flow awareness">
            {awarenessRows.length > 0 ? (
              <ExecutiveAwarenessList title="Agent & Flow awareness" rows={awarenessRows} />
            ) : (
              <div className="crm-card">
                <div className="crm-kpi-label">Agent &amp; Flow awareness</div>
                <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                  No recent agent or automation activity yet. Governed Flow runs and CRM actions appear here automatically.
                </p>
              </div>
            )}
          </section>
        </div>
      </div>

      {reviewDrawerOpen && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 70,
            backgroundColor: 'var(--crm-scrim)',
            display: 'flex',
            justifyContent: 'flex-end',
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setReviewDrawerOpen(false);
          }}
        >
          <aside
            role="dialog"
            aria-modal="true"
            aria-label="For review split pane"
            style={{
              width: 'min(34rem, 94vw)',
              height: '100%',
              backgroundColor: 'var(--ds-card)',
              borderLeft: '1px solid var(--crm-line-control)',
              boxShadow: 'var(--ds-shadow-float)',
              display: 'flex',
              flexDirection: 'column',
              minWidth: 0,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '0.75rem',
                padding: '1rem 1.25rem',
                borderBottom: '1px solid var(--ds-line)',
              }}
            >
              <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', minWidth: 0 }}>
                <h2 style={{ margin: 0, fontSize: '1rem', fontWeight: 600 }}>For review</h2>
                <span className="crm-pastel-tag crm-mono" data-tone={totalReview > 0 ? 'amber' : 'emerald'}>
                  {totalReview} waiting
                </span>
              </div>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
                <span className="crm-kbd">Esc</span>
                <button
                  type="button"
                  className="crm-btn crm-btn-ghost crm-btn-sm"
                  style={{ padding: '0.25rem' }}
                  aria-label="Close review drawer"
                  onClick={() => setReviewDrawerOpen(false)}
                >
                  <X size={15} />
                </button>
              </div>
            </div>

            <div
              style={{
                flex: 1,
                overflowY: 'auto',
                padding: '1rem 1.25rem',
                display: 'grid',
                alignContent: 'start',
                gap: '0.875rem',
              }}
            >
              {errorBanner && (
                <div className="crm-gate-callout" role="alert">
                  <span>{errorBanner}</span>
                </div>
              )}
              {statusBanner && (
                <div
                  className="crm-subtle-banner"
                  style={
                    statusBanner.tone === 'warn'
                      ? {
                          borderColor: 'color-mix(in srgb, var(--ds-warning) 28%, transparent)',
                          backgroundColor: 'var(--ds-warning-soft)',
                          color: 'var(--ds-warning)',
                        }
                      : {
                          borderColor: 'color-mix(in srgb, var(--ds-success) 28%, transparent)',
                          backgroundColor: 'var(--ds-success-soft)',
                          color: 'var(--ds-success)',
                        }
                  }
                >
                  <span>{statusBanner.text}</span>
                </div>
              )}

              {quotes.length === 0 && proposals.length === 0 ? (
                <div className="crm-empty-card" style={{ padding: '1.5rem 1.25rem' }}>
                  <div className="crm-empty-icon crm-empty-icon-ok" aria-hidden="true">
                    <Check size={18} />
                  </div>
                  <h3 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600 }}>All approvals cleared</h3>
                  <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                    {pendingCaptureCount > 0
                      ? `All quotes and reply drafts are decided. ${pendingCaptureCount} auto-capture ${pendingCaptureCount === 1 ? 'suggestion remains' : 'suggestions remain'} in the queue on Today.`
                      : 'Every pending quote approval and Reply Agent draft has been reviewed.'}
                  </p>
                </div>
              ) : (
                <>
                  {quotes.map((q) => {
                    const qid = String(q.id);
                    const amount = formatCurrencyCents(Number(q.total_cents ?? 0), String(q.currency ?? 'USD'));
                    const isPendingLedger = String(q.status ?? '') === 'pending_approval';
                    const isBusy = busyQuoteId === qid;
                    return (
                      <article key={qid} className="crm-batch-card" aria-label={`Quote v${String(q.version_num)}`}>
                        <div style={{ padding: '0.75rem 0.875rem', display: 'grid', gap: '0.375rem' }}>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', flexWrap: 'wrap' }}>
                              <span className="crm-pastel-tag" data-tone="amber">
                                Quote v{String(q.version_num)}
                              </span>
                              <span className="crm-dim">
                                {isPendingLedger ? 'Action Ledger pending' : 'Approval gate'}
                              </span>
                            </div>
                            <strong className="crm-num" style={{ fontSize: '0.9375rem' }}>
                              {amount}
                            </strong>
                          </div>
                          <div style={{ fontWeight: 600, fontSize: '0.875rem' }}>
                            {String(q.deal_title ?? q.title ?? 'Wholesale quote')}
                          </div>
                          <div className="crm-muted" style={{ fontSize: '0.75rem' }}>
                            Recipient: <strong style={{ color: 'var(--ds-foreground)' }}>{String(q.recipient_email ?? 'buyer')}</strong>
                            {q.company_name ? ` · ${String(q.company_name)}` : ''} · Stage {formatHumanLabel(String(q.stage_slug ?? 'proposal'))}
                          </div>
                          <div
                            style={{
                              marginTop: '0.25rem',
                              padding: '0.5rem 0.625rem',
                              borderRadius: 'var(--ds-radius-sm)',
                              backgroundColor: 'var(--ds-subtle)',
                              fontSize: '0.75rem',
                              color: 'var(--ds-muted)',
                            }}
                          >
                            {isPendingLedger
                              ? `Awaiting Action Ledger approval (${String(q.ledger_action_id ?? 'approval pending')}). Approving re-checks warrant and dispatches via transactional email.`
                              : 'Proposes to Action Ledger, sends via transactional email, and writes an immutable receipt.'}
                          </div>
                          {typeof q.approval_url === 'string' && q.approval_url && (
                            <div>
                              <a
                                href={q.approval_url}
                                target="_blank"
                                rel="noreferrer"
                                className="crm-btn crm-btn-sm"
                              >
                                Approve in Action Ledger <ExternalLink size={12} />
                              </a>
                            </div>
                          )}
                        </div>
                        <div className="crm-batch-footer">
                          <Link
                            href={`/records/deal/${String(q.deal_id)}`}
                            className="crm-muted"
                            style={{ fontSize: '0.75rem', textDecoration: 'none', fontWeight: 500 }}
                            onClick={() => setReviewDrawerOpen(false)}
                          >
                            Open Deal →
                          </Link>
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                            <button
                              type="button"
                              className="crm-btn crm-btn-ghost crm-btn-sm"
                              disabled={isBusy}
                              onClick={() => void submitDecline(q)}
                            >
                              Dismiss
                            </button>
                            <button
                              type="button"
                              className="crm-btn crm-btn-primary crm-btn-sm"
                              disabled={isBusy}
                              onClick={() => void approveQuote(q)}
                            >
                              {isBusy ? 'Working...' : 'Approve'}
                            </button>
                          </div>
                        </div>
                      </article>
                    );
                  })}

                  {proposals.map((prop) => {
                    const pid = String(prop.id);
                    const intentLabel = formatHumanLabel(String(prop.intent ?? 'reply'));
                    const confidencePct = Math.round(Number(prop.confidence_bps ?? 8500) / 100);
                    const isHighRisk = String(prop.risk ?? '') === 'high';
                    const draftText = prop.draft_reply_text ? String(prop.draft_reply_text) : '';
                    const isBusy = busyProposalId === pid;
                    const detailsHref = prop.deal_id
                      ? `/records/deal/${String(prop.deal_id)}`
                      : `/records/${String(prop.object_slug ?? 'person')}/${String(prop.record_id)}`;
                    return (
                      <article key={pid} className="crm-batch-card" aria-label={String(prop.headline ?? 'Reply Agent draft')}>
                        <div style={{ padding: '0.75rem 0.875rem', display: 'grid', gap: '0.375rem' }}>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', flexWrap: 'wrap' }}>
                              <span className="crm-pastel-tag" data-tone="blue">
                                Reply Agent · {intentLabel}
                              </span>
                              <span className="crm-dim crm-mono">{confidencePct}%</span>
                            </div>
                            {isHighRisk && (
                              <span className="crm-pastel-tag" data-tone="amber">
                                High risk
                              </span>
                            )}
                          </div>
                          <div style={{ fontWeight: 600, fontSize: '0.875rem' }}>
                            {String(prop.headline ?? 'Proposed reply')}
                          </div>
                          <div className="crm-muted" style={{ fontSize: '0.75rem' }}>
                            Recipient:{' '}
                            <strong style={{ color: 'var(--ds-foreground)' }}>
                              {String(prop.person_name || prop.person_email || 'Buyer')}
                            </strong>
                            {prop.deal_title || prop.company_name
                              ? ` · ${String(prop.deal_title ?? prop.company_name)}`
                              : ''}
                          </div>
                          {Boolean(prop.rationale) && (
                            <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem' }}>
                              {String(prop.rationale)}
                            </p>
                          )}
                          {draftText && (
                            <div
                              style={{
                                marginTop: '0.25rem',
                                padding: '0.5rem 0.625rem',
                                border: '1px solid var(--ds-line)',
                                borderRadius: 'var(--ds-radius-sm)',
                                backgroundColor: 'var(--ds-subtle)',
                                fontSize: '0.75rem',
                                whiteSpace: 'pre-wrap',
                                lineHeight: 1.5,
                              }}
                            >
                              {draftText}
                            </div>
                          )}
                          {typeof prop.approval_url === 'string' && prop.approval_url && (
                            <div>
                              <a
                                href={prop.approval_url}
                                target="_blank"
                                rel="noreferrer"
                                className="crm-btn crm-btn-sm"
                              >
                                Approve in Action Ledger <ExternalLink size={12} />
                              </a>
                            </div>
                          )}
                        </div>
                        <div className="crm-batch-footer">
                          <Link
                            href={detailsHref}
                            className="crm-muted"
                            style={{ fontSize: '0.75rem', textDecoration: 'none', fontWeight: 500 }}
                            onClick={() => setReviewDrawerOpen(false)}
                          >
                            Inspect record →
                          </Link>
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                            <button
                              type="button"
                              className="crm-btn crm-btn-ghost crm-btn-sm"
                              disabled={isBusy}
                              onClick={() => void declineProposal(prop)}
                            >
                              Dismiss
                            </button>
                            <button
                              type="button"
                              className="crm-btn crm-btn-primary crm-btn-sm"
                              disabled={isBusy}
                              onClick={() => void approveProposal(prop)}
                            >
                              {isBusy ? 'Working...' : 'Approve'}
                            </button>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </>
              )}

              {pendingCaptureCount > 0 && (
                <div className="crm-batch-card" aria-label="Pending auto-captures">
                  <div style={{ padding: '0.75rem 0.875rem', display: 'grid', gap: '0.25rem' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
                      <span className="crm-pastel-tag" data-tone="purple">
                        Auto-Capture Queue
                      </span>
                      <span className="crm-dim crm-mono">{pendingCaptureCount} pending</span>
                    </div>
                    <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem' }}>
                      New contacts and companies extracted from email &amp; calendar are ready to accept in the Auto-Capture card on Today.
                    </p>
                  </div>
                  {(initialData.pendingCaptures ?? []).slice(0, 3).map((cap) => (
                    <div key={String(cap.id)} className="crm-batch-row">
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 500, fontSize: '0.8125rem' }}>
                          {String(cap.full_name ?? cap.email_norm ?? 'Captured contact')}
                        </div>
                        <div className="crm-dim" style={{ fontSize: '0.75rem' }}>
                          {[cap.job_title, cap.company_name].filter(Boolean).map(String).join(' · ')}
                        </div>
                      </div>
                      <span className="crm-pill crm-mono">
                        {Math.round(Number(cap.confidence ?? 0.9) * 100)}%
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="crm-batch-footer" style={{ padding: '0.75rem 1.25rem' }}>
              <span className="crm-muted" style={{ fontSize: '0.8125rem' }}>
                {actionableReviewCount} {actionableReviewCount === 1 ? 'decision' : 'decisions'} remaining
                {pendingCaptureCount > 0 ? ` · ${pendingCaptureCount} auto-captures` : ''}
              </span>
              <button
                type="button"
                className="crm-btn crm-btn-primary crm-btn-sm"
                onClick={() => setReviewDrawerOpen(false)}
              >
                Done
              </button>
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}
