'use client';

import { SlackConnectorPanel } from './SlackConnectorPanel';
import { Initials } from './Initials';
import { Notice } from './Notice';

import { EmailRetry } from './EmailRetry';

import { PageActions } from '@archwayai/ui/frame';
import { Notices } from './TitleTools';
import { RecordPanel } from './RecordPanel';
import { deliveryError, unconfirmedEmail } from '@/lib/delivery';
import { canEnrollProposal, proposalApprovalBody, proposalRecipient } from '@/lib/proposal-recipient';
import { Button, Card, CardHeader, CardTitle, Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle, Popover, PopoverContent, PopoverTrigger, SidePanel } from '@archwayai/ui/ui';

import { savedTask } from '@/lib/save-reply';
import { consoleSignInPrompt } from '@/lib/sign-in';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import {
  DECLINE_REASON_OPTIONS,
  type DeclineReasonCode,
} from '@archwayai/ui/decision';
import { AlertTriangle, Ellipsis, Circle, ExternalLink, Radio, Play } from 'lucide-react';
import { CrmSelect, type CrmSelectOption } from '@/components/CrmSelect';
import {
  formatBookingSlot,
  percentFromBps, formatCurrencyCents,
  stageAge, formatHumanLabel,
  formatRelativeTime,
  formatShortDate,
  formatWorkDate,
  recordOwnerLabel,
} from '@/lib/format';
import { useCrmStream } from '@/lib/use-crm-stream';
import { AutoCaptureQueueCard } from './AutoCaptureQueueCard';
import { StaleDealRescueButton } from './DealDeskAutopilotControls';
import { bookingRecord, MeetingPrepPanel } from './MeetingPrepPanel';
import { dispatchRevenueAgentAsk } from '@/lib/revenue-agent-events';
import { SETUP_DISMISSED_KEY, TodayOnboardingChecklist } from './TodayOnboardingChecklist';
import {
  FirstRunOnboardingChecklist,
  shouldShowFirstRunOnboarding,
} from './FirstRunOnboardingChecklist';

interface TodayData {
  source: 'live' | 'preview';
  generatedAt: string;
  summary: {
    openDealsCount: number;
    openPipelineCents: number | null;
    weightedPipelineCents: number | null;
    rottingDealsCount: number;
    openTasksCount: number;
    pendingDecisionsCount: number;
    currency: string | null;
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
    companyCount?: number;
    personCount?: number;
    dealCount?: number;
    taskCount?: number;
    proposalCount?: number;
  };
  pendingCaptures?: Array<Record<string, unknown>>;
  pendingCaptureCount?: number;
  meetingPreps?: Array<Record<string, unknown>>;
}

interface GtmSweepView {
  source_incomplete?: boolean;
  incomplete_reason?: string | null;
  generated_at: string;
  dry_run: boolean;
  counts: {
    revivals_ready_now: number;
    revivals_total: number;
    single_threaded_deals: number;
    threading_at_risk_cents: number | null;
    threading_at_risk_currency?: string | null;
    threading_at_risk_by_currency?: Record<string, number>;
    renewals_upcoming_90d: number;
    renewals_incomplete?: boolean;
    dreaming_has_drift: boolean;
    dreaming_lines_added: number;
  };
  cadence_health: {
    total: number;
    active: number;
    stopped_reply: number;
    reply_pause_rate_pct: number | null;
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

export function TodayWorkspace({
  initialData,
  organizationName,
  organizationConnected = false,
  initialShowSetup = false,
}: {
  initialData: TodayData;
  organizationName?: string;
  organizationConnected?: boolean;
  initialShowSetup?: boolean;
}) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const reviewQuoteId = searchParams?.get('reviewQuote');
  const [quotes, setQuotes] = useState(initialData.pendingQuotes);
  const [proposals, setProposals] = useState(initialData.agentProposals ?? []);
  const [rottingDeals, setRottingDeals] = useState(initialData.rottingDeals);
  const [tasks, setTasks] = useState(initialData.openTasks);
  const [owner, setOwner] = useState('');
  const [decliningId, setDecliningId] = useState<string | null>(null);
  const [declineCode, setDeclineCode] = useState<DeclineReasonCode | undefined>();
  const [notes, setNotes] = useState<Record<string,string>>({});
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [busyQuoteId, setBusyQuoteId] = useState<string | null>(null);
  const [busyProposalId, setBusyProposalId] = useState<string | null>(null);
  const [enrollingProposalId, setEnrollingProposalId] = useState<string | null>(null);
  const [slackReview, setSlackReview] = useState<string | null>(null);
  const [sendingSlackProposalId, setSendingSlackProposalId] = useState<string | null>(null);
  const [sequenceCatalog, setSequenceCatalog] = useState<Array<{ id: string; slug: string; name: string; template_revision: string }> | null>(null);
  const [mailboxCatalog, setMailboxCatalog] = useState<Array<{ id: string; email_address: string }> | null>(null);
  const [loadingEnrollMeta, setLoadingEnrollMeta] = useState(false);
  const [selectedSeqSlug, setSelectedSeqSlug] = useState('');
  const [selectedMailboxId, setSelectedMailboxId] = useState('');
  const [submittingEnroll, setSubmittingEnroll] = useState(false);
  const [taskOpen, setTaskOpen] = useState(false);
  const [savingTask, setSavingTask] = useState(false);
  const [edits, setEdits] = useState<Record<string,{subject:string;body:string}>>({});
  const [uncertain, setUncertain] = useState<Set<string>>(new Set());
  const [review, setReview] = useState<{ itemId?: string } | null>(
    () => reviewQuoteId ? { itemId: reviewQuoteId } : null,
  );
  const [eventTask, setEventTask] = useState<Record<string,unknown> | null>(null);
  const [showSchedule, setShowSchedule] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const reviewAll = useRef<HTMLButtonElement>(null);
  const declineTrigger = useRef<HTMLButtonElement | null>(null);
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
        setErrorBanner(json?.error?.message ?? 'Could not review today’s pipeline.');
        return;
      }
      setSweepResult(json.sweep);
      if (json.sweep.queued.total_queued > 0) {
        setStatusBanner({
          tone: 'success',
          text: `Added ${json.sweep.queued.total_queued} draft${json.sweep.queued.total_queued === 1 ? '' : 's'} for your review.`,
        });
        router.refresh();
      }
    } catch {
      setErrorBanner('Could not reach CRM. Try running the review again.');
    } finally {
      setRunningSweep(false);
    }
  };
  const [onboardingCounts, setOnboardingCounts] = useState<{
    mailboxCount: number;
    agentCount: number;
    evalRunCount: number;
    companyCount?: number;
    personCount?: number;
    dealCount?: number;
    taskCount?: number;
    proposalCount?: number;
  } | null>(initialData.onboardingCounts ?? null);
  const [setupRequested, setSetupRequested] = useState(initialShowSetup);
  const [setupDismissed, setSetupDismissed] = useState<boolean | null>(null);
  const [briefing, setBriefing] = useState<{ kind: 'booking'; booking: Record<string, unknown> } | { kind: 'archive' } | null>(null);
  useEffect(() => {
    try { setSetupDismissed(localStorage.getItem(SETUP_DISMISSED_KEY) !== null); }
    catch { setSetupDismissed(false); }
  }, []);
  const dismissSetup = () => {
    setSetupRequested(false);
    setSetupDismissed(true);
    try { localStorage.setItem(SETUP_DISMISSED_KEY, '1'); }
    catch { /* The dismissal still applies during this visit. */ }
  };
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const initial = initialData.onboardingCounts;
    if (
      initial &&
      typeof initial.companyCount === 'number' &&
      typeof initial.personCount === 'number'
    ) {
      setOnboardingCounts(initial);
      return;
    }
    let cancelled = false;
    const safeFetchJson = (url: string, init?: RequestInit) =>
      fetch(url, init)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
    const queryOne = (slug: 'company' | 'person' | 'deal') =>
      safeFetchJson(`/api/crm/objects/${slug}/query`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ filter: null, limit: 1 }),
      });
    Promise.all([
      initial ? Promise.resolve(null) : safeFetchJson('/api/crm/mailboxes'),
      initial ? Promise.resolve(null) : safeFetchJson('/api/crm/agents/principals'),
      initial ? Promise.resolve(null) : safeFetchJson('/api/crm/agents/eval/runs'),
      queryOne('company'),
      queryOne('person'),
      typeof initial?.dealCount === 'number' ? Promise.resolve(null) : queryOne('deal'),
    ]).then(([mb, ag, ev, co, pe, dl]) => {
      if (cancelled) return;
      const mailboxes = mb?.ok && Array.isArray(mb.mailboxes) ? mb.mailboxes : [];
      const principals = ag?.ok && Array.isArray(ag.principals) ? ag.principals : [];
      const runs = ev?.ok && Array.isArray(ev.runs) ? ev.runs : [];
      const passingEvals = runs.filter((r: Record<string, unknown>) => Boolean(r.passed_promotion_gate)).length;
      const companies = co?.ok && Array.isArray(co.rows) ? co.rows.length : 0;
      const people = pe?.ok && Array.isArray(pe.rows) ? pe.rows.length : 0;
      const deals = dl?.ok && Array.isArray(dl.rows) ? dl.rows.length : 0;
      setOnboardingCounts({
        mailboxCount: initial ? initial.mailboxCount : mailboxes.length,
        agentCount: initial ? initial.agentCount : principals.length,
        evalRunCount: initial ? initial.evalRunCount : passingEvals,
        companyCount: typeof initial?.companyCount === 'number' ? initial.companyCount : companies,
        personCount: typeof initial?.personCount === 'number' ? initial.personCount : people,
        dealCount: typeof initial?.dealCount === 'number' ? initial.dealCount : deals,
        taskCount: initial?.taskCount,
        proposalCount: initial?.proposalCount,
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

  const stream = useCrmStream({
    enabled: initialData.source === 'live',
    onEvent: () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(() => router.refresh(), 300);
    },
  });

  const { summary } = initialData;
  const bookings = initialData.upcomingBookings ?? [];

  function deliveryFailed(id: string, status = 0, message?: string) {
    const error = deliveryError(status, message);
    if (error === unconfirmedEmail) setUncertain(previous => new Set(previous).add(id));
    else setErrorBanner(error);
  }

  const approveQuote = async (quote: Record<string, unknown>) => {
    const qid = String(quote.id);
    if (busyQuoteId) return;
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
        delivery_status?: string;
        simulated?: boolean;
        provider?: string;
        ledgerReceiptId?: string;
        actionId?: string;
        approvalUrl?: string;
        error?: { message?: string };
      };

      if (!res.ok || !json.ok) {
        deliveryFailed(qid, res.status, json.error?.message);
        return;
      }

      const outcome = classifyQuoteDecisionResponse(json, initialData.source === 'preview');
      if (outcome.kind !== 'uncertain') {
        setUncertain(previous => {
          const next = new Set(previous);
          next.delete(qid);
          return next;
        });
      }
      if (outcome.kind === 'pending_approval') {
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
          text: `Quote ${String(quote.version_num)} needs approval in Action Ledger.`,
          actionUrl: json.approvalUrl,
          actionLabel: 'Approve in Action Ledger',
        });
        return;
      }

      if (outcome.kind === 'simulated') {
        setQuotes((prev) =>
          initialData.source === 'preview'
            ? prev.filter((q) => String(q.id) !== qid)
            : prev.map((q) =>
                String(q.id) === qid
                  ? { ...q, status: json.status ?? q.status, delivery_status: 'simulated' }
                  : q,
              ),
        );
        setStatusBanner({
          tone: 'success',
          text: outcome.bannerText,
        });
        return;
      }

      if (outcome.kind !== 'sent') {
        deliveryFailed(qid);
        return;
      }
      setQuotes((prev) => prev.filter((q) => String(q.id) !== qid));
      setStatusBanner({
        tone: 'success',
        text: outcome.bannerText,
      });
    } catch {
      deliveryFailed(qid);
    } finally {
      setBusyQuoteId(null);
    }
  };

  const submitDecline = async (quote: Record<string, unknown>) => {
    const qid = String(quote.id);
    if (busyQuoteId) return;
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
          note: notes[qid] || undefined,
        }),
      });
      const json = (await res.json()) as { ok?: boolean; status?: string; error?: { message?: string } };
      if (!res.ok || !json.ok) {
        setErrorBanner(json.error?.message ?? `Could not decline quote (${res.status})`);
        return;
      }
      if (json.status !== 'superseded') {
        setErrorBanner('The decision was not confirmed. Refresh to see the latest status.');
        return;
      }
      setQuotes((prev) => prev.filter((q) => String(q.id) !== qid));
      setDecliningId(null);
      setDeclineCode(undefined);
      setNotes(prev => ({...prev, [qid]:''}));
      setStatusBanner({
        tone: 'success',
        text: 'Quote declined. No email sent.',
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
      const json = (await res.json().catch(() => null)) as { ok?: boolean; delivery?: {status?: string}; error?: { message?: string } } | null;
      if (!res.ok || !json?.ok) {
        setErrorBanner(
          json?.error?.message ??
            'Configure a Slack webhook or bot under Catalog & Settings -> Governance / Integrations to dispatch interactive approval cards.',
        );
        return;
      }
      if (json.delivery?.status === 'simulated') {
        setStatusBanner({tone: 'warn', text: 'Test complete. No message sent.'});
      } else if (json.delivery?.status === 'sent') {
        setStatusBanner({tone: 'success', text: 'Approval card sent.'});
      } else {
        setErrorBanner('Delivery was not confirmed. Check the integration before retrying.');
      }
    } catch {
      setErrorBanner('Could not reach Slack notification endpoint.');
    } finally {
      setSendingSlackProposalId(null);
    }
  };

  const eligibleForSequence = (proposal: Record<string, unknown>) =>
    canEnrollProposal(proposal, uncertain.has(String(proposal.id)));

  const openEnrollPanel = async (pid: string) => {
    if (enrollingProposalId === pid) {
      setEnrollingProposalId(null);
      return;
    }
    const current = proposals.find(proposal => String(proposal.id) === pid);
    if (!current || !eligibleForSequence(current) || busyProposalId || submittingEnroll) return;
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
            .map((t) => ({
              id: String(t.id), slug: String(t.slug), name: String(t.name ?? t.slug),
              template_revision: String(t.template_revision),
            }))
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
    if (submittingEnroll || busyProposalId || enrollingProposalId !== String(proposal.id) ||
        !proposals.includes(proposal) || !eligibleForSequence(proposal)) return;
    const personId = proposal.person_id ? String(proposal.person_id) : '';
    const sequence = sequenceCatalog?.find(s => s.slug === selectedSeqSlug);
    if (!personId || !sequence || !selectedMailboxId) {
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
          sequence_slug: sequence.slug,
          template_id: sequence.id,
          template_revision: sequence.template_revision,
          mailbox_id: selectedMailboxId,
          person_id: personId,
          ...(proposal.deal_id ? { deal_id: String(proposal.deal_id) } : {}),
        }),
      });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; run?: {id?: string}; error?: { message?: string } } | null;
      if (!res.ok || !json?.ok || !json.run?.id) {
        if (res.status === 409) {
          setSequenceCatalog(null);
          setEnrollingProposalId(null);
          setSelectedSeqSlug('');
        }
        setErrorBanner(json?.error?.message ?? `Could not enroll contact in sequence (${res.status}).`);
        return;
      }
      setEnrollingProposalId(null);
      setStatusBanner({
        tone: 'success',
        text: `Enrolled ${String(proposal.person_name || proposal.person_email || 'buyer')} into "${sequence.name}". Auto-pauses on reply or booked meeting.`,
      });
    } catch {
      setErrorBanner('Could not reach Archway CRM API. Sequence enrollment did not complete.');
    } finally {
      setSubmittingEnroll(false);
    }
  };

  const approveProposal = async (proposal: Record<string, unknown>) => {
    const pid = String(proposal.id);
    if (busyProposalId) return;
    const approval = proposalRecipient(proposal);
    const request = proposalApprovalBody(approval, edits[pid]);
    if (!request) {
      setErrorBanner(approval.kind === 'blocked' ? approval.message : 'Review the recipient, subject and email before sending.');
      return;
    }
    const failed = (status = 0, message?: string) => {
      if (approval.kind === 'reply') deliveryFailed(pid, status, message);
      else setErrorBanner(message || 'The decision was not confirmed. Refresh to see the latest status.');
    };
    setBusyProposalId(pid);
    setStatusBanner(null);
    setErrorBanner(null);
    try {
      const res = await fetch(`/api/crm/agent-proposals/${encodeURIComponent(pid)}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
      });
      const json = (await res.json()) as {
        ok?: boolean;
        status?: string;
        provider?: string | null;
        simulated?: boolean;
        delivery_status?: string | null;
        ledgerReceiptId?: string | null;
        actionId?: string;
        approvalUrl?: string;
        error?: { message?: string };
      };
      if (!res.ok || !json.ok) {
        failed(res.status, json.error?.message);
        return;
      }
      const reviewed = approval.kind === 'review' && json.status === 'approved';
      if (json.status === 'pending_approval' || json.status === 'executed' || reviewed) {
        setUncertain(previous => {
          const next = new Set(previous);
          next.delete(pid);
          return next;
        });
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
          text: `Action Ledger approval required for this ${approval.kind === 'reply' ? 'reply' : 'action'} (${json.actionId ?? 'pending'}).`,
          actionUrl: json.approvalUrl,
          actionLabel: 'Approve in Action Ledger',
        });
        return;
      }
      if (json.status !== 'executed' && !reviewed) {
        failed();
        return;
      }
      setProposals((prev) => prev.filter((p) => String(p.id) !== pid));
      const isSimulatedReply =
        json.simulated === true ||
        json.delivery_status === 'simulated' ||
        isSimulatedDeliveryProvider(json.provider);
      setStatusBanner({
        tone: isSimulatedReply ? 'warn' : 'success',
        text: reviewed
          ? 'Draft reviewed. No email sent.'
          : approvalResult(initialData.source === 'preview' || isSimulatedReply, json.provider),
      });
    } catch {
      failed();
    } finally {
      setBusyProposalId(null);
    }
  };

  const declineProposal = async (proposal: Record<string, unknown>) => {
    const pid = String(proposal.id);
    if (busyProposalId) return;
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
          note: notes[pid] || undefined,
        }),
      });
      const json = (await res.json()) as { ok?: boolean; status?: string; error?: { message?: string } };
      if (!res.ok || !json.ok) {
        setErrorBanner(json.error?.message ?? `Could not decline proposal (${res.status})`);
        return;
      }
      if (json.status !== 'declined') {
        setErrorBanner('The decision was not confirmed. Refresh to see the latest status.');
        return;
      }
      setProposals((prev) => prev.filter((p) => String(p.id) !== pid));
      setDecliningId(null);
      setDeclineCode(undefined);
      setNotes(prev => ({...prev, [pid]:''}));
      setStatusBanner({ tone: 'success', text: 'Proposal declined.' });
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
    const task = await savedTask(res);
    if (!task) return setErrorBanner('Could not save this task. Check your access and try again.');
    setTasks(prev => [task, ...prev]);
    setRottingDeals((prev) => prev.filter((d) => String(d.id) !== dealId));
    setStatusBanner({ tone: 'success', text: `Follow-up task added for ${String(deal.title)}.` });
  };

  const toggleTaskDone = async (taskId: string) => {
    const response = await fetch(`/api/crm/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'completed' }),
    }).catch(() => null);
    const updated = await savedTask(response, taskId);
    if (updated?.status !== 'completed') return setErrorBanner('Task completion was not confirmed.');
    setTasks((prev) => prev.filter((t) => String(t.id) !== taskId));
  };

  const handleAddTask = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newTaskTitle.trim();
    if (!title || savingTask) return;
    setSavingTask(true);
    setErrorBanner(null);
    const res = await fetch('/api/crm/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title, priority: 'normal' }),
    }).catch(() => null);
    const task = await savedTask(res);
    setSavingTask(false);
    if (!task) return setErrorBanner('Could not save this task. Check your access and try again.');
    setTaskOpen(false);
    setNewTaskTitle(current => current.trim() === title ? '' : current);
    setTasks(prev => [task, ...prev]);
  };

  const sample = initialData.source === 'preview';
  const ownerNames = new Map<string, string>();
  for (const [id, name] of [
    ...tasks.map(task => [task.assignee_id, task.assignee_name]),
    ...rottingDeals.map(deal => [deal.owner_id, deal.owner_name]),
    ...quotes.map(quote => [quote.deal_owner_id, quote.deal_owner_name]),
    ...bookings.map(booking => [booking.host_owner_id, booking.host_owner_name]),
  ]) {
    if (typeof id !== 'string' || !id) continue;
    const label = recordOwnerLabel(id, name);
    if (label !== 'Assigned owner' && label !== 'Unassigned') ownerNames.set(id, label);
  }
  const ownerOptions = [...ownerNames]
    .map(([value, label]) => ({value, label})).sort((a,b) => a.label.localeCompare(b.label));
  const authPrompt = searchParams?.get('auth')
    ? consoleSignInPrompt('/today', searchParams.toString())
    : null;
  const visibleTasks = tasks.filter(task => !owner || task.assignee_id === owner);
  const visibleDeals = rottingDeals.filter(deal => !owner || deal.owner_id === owner);
  const visibleQuotes = quotes.filter(quote => !owner || quote.deal_owner_id === owner);
  const visibleProposals = proposals.filter(proposal => !owner || proposal.owner_id === owner);
  const count = visibleQuotes.length + visibleProposals.length;
  const contacts = owner ? [] : initialData.pendingCaptures ?? [];
  const replyCount = visibleProposals.filter(item=>item.kind !== 'opt_out_compliance' && item.draft_reply_text).length;
  const reviewCount = count + contacts.length;
  const breakdown = [[visibleQuotes.length,'quote'],[replyCount,'reply draft'],[visibleProposals.length-replyCount,'proposal'],[contacts.length,'new contact']] as const;
  const firstDecisionId = review?.itemId ?? String((visibleQuotes[0] ?? visibleProposals[0])?.id ?? '');
  const columns = (owner: string, time: string) => <div className="crm-work-row crm-work-head">
    <span>What</span><span>Company</span><span>{owner}</span><span>{time}</span>
  </div>;

  function decisionActions(item: Record<string, unknown>, quote: boolean, recipient: string, label: string, href: string, approval?: { blocked: boolean; subject: string }) {
    const id = String(item.id);
    const busy = !!(quote ? busyQuoteId : busyProposalId);
    const kind = quote ? 'quote' : 'proposal';
    const approve = () => quote ? approveQuote(item) : approveProposal(item);
    const invalid = approval?.blocked;
    const compact = !quote && !review?.itemId && !!recipient && !!item.draft_reply_text && item.kind !== 'opt_out_compliance' && !uncertain.has(id);
    if (!quote && uncertain.has(id)) return <EmailRetry review recipient={recipient} historyHref={href}
      subject={approval?.subject}
      busy={busy || !!invalid} onConfirm={approve} />;
    return <>
      <div className="crm-panel-buttons">
        <Button className={quote ? "crm-approve-quote" : undefined} variant={!sample && (id === firstDecisionId || review?.itemId === id) ? 'ink' : 'secondary'} disabled={busy || uncertain.has(id) || !!invalid} onClick={()=>compact ? setReview({itemId:id}) : approve()}>
          {busy ? 'Working…' : sample ? 'Test approval' : compact ? 'Review' : label}
        </Button>
        {compact && <Button variant="secondary" disabled={busy} onClick={()=>setReview({itemId:id})}>Edit</Button>}
        <Button variant={compact ? "ghost" : "secondary"} disabled={busy} aria-label={`Decline ${kind}`} onClick={event => {
          declineTrigger.current = event.currentTarget;
          setErrorBanner(null);
          setDeclineCode(undefined);
          setDecliningId(id);
        }}>{compact ? 'Discard' : 'Decline'}</Button>
        {quote && <Link href={href} className="crm-review-quote-link">Open quote</Link>}
        {typeof item.approval_url === 'string' && item.approval_url &&
          <a href={item.approval_url} target="_blank" rel="noreferrer">Open Action Ledger approval <ExternalLink size={12}/></a>}
      </div>
      {uncertain.has(id) && <EmailRetry recipient={recipient} historyHref={quote ? undefined : href} subject={typeof item.draft_reply_subject === 'string' ? item.draft_reply_subject : undefined} busy={busy} onConfirm={approve} />}
      <Dialog open={decliningId === id} onOpenChange={open => {if (!open && !busy) setDecliningId(null);}}>
        <DialogContent onCloseAutoFocus={event => {
          const trigger = declineTrigger.current;
          if (trigger?.isConnected) { event.preventDefault(); trigger.focus(); }
        }}>
          <DialogTitle>{quote ? `Decline quote ${String(item.version_num)}?` : 'Decline proposal?'}</DialogTitle>
          <DialogDescription>
            {quote ? `${String(item.company_name ?? item.deal_title ?? item.title)} · ${item.total_cents == null || !item.currency ? 'Amount unavailable' : formatCurrencyCents(Number(item.total_cents), String(item.currency))}. Declining retires this version. ` : `${String(item.headline)}. `}
            {recipient ? `${recipient} will not receive an email.` : 'No email will be sent.'}
          </DialogDescription>
          <div className="crm-form-field">
            <span className="crm-form-label">Reason</span>
            <CrmSelect ariaLabel="Reason for declining" value={declineCode ?? 'wrong_judgment'} disabled={busy}
              options={DECLINE_REASON_OPTIONS.map(option => ({value:option.code,label:option.label}))}
              onChange={value => setDeclineCode(value as DeclineReasonCode)} />
            {DECLINE_REASON_OPTIONS.find(option => option.code === declineCode)?.learningHint}
          </div>
          <label className="crm-form-field">
            <span className="crm-form-label">Decision note</span>
            <textarea className="crm-textarea" placeholder="Optional" value={notes[id] ?? ''} disabled={busy}
              onChange={event => {const note = event.target.value; setNotes(prev => ({...prev, [id]:note}));}} />
          </label>
          {errorBanner && <p role="alert">{errorBanner}</p>}
          <DialogFooter>
            <Button variant="secondary" disabled={busy} onClick={() => setDecliningId(null)}>Cancel</Button>
            <Button variant="danger" disabled={busy} onClick={() => quote ? submitDecline(item) : declineProposal(item)}>
              {busy ? 'Saving…' : 'Confirm decline'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>;
  }

  const quoteAmount = (q: Record<string, unknown>) => q.total_cents == null || !q.currency
    ? 'Amount unavailable' : formatCurrencyCents(Number(q.total_cents), String(q.currency));
  const quoteDecisions = visibleQuotes.map(q => {
      const id = String(q.id);
      const recipient = String(q.recipient_email ?? '');
      const amount = quoteAmount(q);
      const history = `/records/deal/${encodeURIComponent(String(q.deal_id))}?tab=quotes&quote=${encodeURIComponent(id)}`;
      return <article className="crm-work-item" key={id}>
        {review ? <div className="crm-work-detail">
          <span className="crm-muted">Quote, {String(q.company_name ?? q.deal_title ?? q.title)}</span>
          <strong>Quote {String(q.version_num)}, {amount}</strong>
          {typeof q.discount_bps === 'number' && q.discount_bps > 0 && <span>{q.discount_bps / 100}% below list price</span>}
          <span className="crm-muted">{q.recipient_name ? String(q.recipient_name)+' · ' : ''}{recipient || 'Recipient missing'}</span>
        </div> : <div className="crm-work-row">
          <div>
            <span>Quote {String(q.version_num)}, {amount}</span>
            <div className="crm-muted crm-quote-context">
              {typeof q.discount_bps === 'number' && q.discount_bps > 0 && `${q.discount_bps / 100}% below list price. `}
              {uncertain.has(id) ? 'Delivery unconfirmed. ' : ''}
              {!recipient ? 'Recipient missing' : sample ? `Sample for ${recipient}. No email will be sent.` : `Approving emails ${recipient}.`}
            </div>
          </div>
          <span><Initials name={String(q.company_name ?? '')}/>{String(q.company_name ?? q.deal_title ?? '—')}</span>
          <span>{q.deal_owner_id || q.deal_owner_name ? <WorkOwner id={q.deal_owner_id} name={q.deal_owner_name}/> : '—'}</span>
          <span>{q.created_at ? formatRelativeTime(String(q.created_at)) : '—'}</span>
          {!review && <Button variant="secondary" onClick={() => setReview({ itemId: id })}>Review quote</Button>}
        </div>}
        {review && <div className="crm-work-detail">

          {typeof q.expires_at === 'string' && <span>Expires {formatShortDate(q.expires_at)}</span>}
          <span className="crm-muted">{sample ? 'Sample data. No email will be sent.' : recipient
            ? `Approving emails quote ${String(q.version_num)} to ${String(q.recipient_name || recipient)}.`
            : 'A recipient is required to send this quote.'}
            {q.status === 'pending_approval' && !sample && ' Waiting for approval. CRM verifies Action Ledger approval before sending by transactional email.'}</span>
          <label className="crm-form-field">Decision note
            <input className="crm-input" placeholder="Optional, recorded on decline" value={notes[id] ?? ''}
              disabled={!!busyQuoteId} onChange={event => {
                const note = event.target.value;
                setNotes(prev => ({...prev, [id]:note}));
              }} />
          </label>
          {decisionActions(q, true, recipient, 'Approve and send to ' + (q.recipient_name || recipient || 'recipient missing'), history)}
        </div>}
      </article>;
    });
  let proposalFooter: React.ReactNode = null;
  const proposalDecisions = visibleProposals.map(prop => {
      const pid = String(prop.id);
      const intentLabel = formatHumanLabel(String(prop.intent ?? 'reply'));
      const confidencePct = prop.confidence_bps == null ? null : percentFromBps(Number(prop.confidence_bps));
      const isHighRisk = String(prop.risk ?? '') === 'high';
      const draftText = prop.draft_reply_text ? String(prop.draft_reply_text) : '';
      const detailsHref = prop.deal_id
        ? `/records/deal/${String(prop.deal_id)}`
        : `/records/${String(prop.object_slug ?? 'person')}/${String(prop.record_id)}`;

      const approval = proposalRecipient(prop);
      const sends = approval.kind === 'reply';
      const recipient = sends ? approval.recipient : '';
      const name = sends ? approval.name : '';
      const subject = edits[pid]?.subject ?? (sends ? approval.subject : '');
      const body = edits[pid]?.body ?? (sends ? approval.body : draftText);
      const retry = sends && uncertain.has(pid);
      const approvalBlocked = proposalApprovalBody(approval, edits[pid]) === null;
      const historyHref = prop.person_id ? '/records/person/'+encodeURIComponent(String(prop.person_id)) : detailsHref;
      if (slackReview === pid && review?.itemId === pid) return <SlackConnectorPanel key={pid} deferLoad={false} proposal={{
            title: [prop.company_name, prop.headline ?? 'Proposal approval required'].filter(Boolean).join(' · '),
            recipient: sends ? recipient : 'No email will be sent',
            sending: sendingSlackProposalId !== null,
            close: () => setSlackReview(null),
            submit: async () => { await sendProposalToSlack(prop); setSlackReview(null); },
          }}/>;
      const actions = decisionActions(prop, false, recipient, sends ? 'Approve and send to ' + name : 'Approve proposal', historyHref, { blocked: approvalBlocked, subject });
      if (review?.itemId === pid) proposalFooter = actions;
      if (review && !review.itemId && sends && !retry) return <article className="crm-work-item crm-work-detail" key={pid}>
        <span className="crm-muted">Reply draft, {String(prop.company_name || 'Not known')}</span>
        <strong>To {name}: {subject}</strong>
        {name !== recipient && <span className="crm-muted">{recipient}</span>}
        <p className="crm-muted">“{body.length > 85 ? body.slice(0,85)+'…' : body}”</p>
        {isHighRisk && <span>Approval required</span>}
        {sample && <span>Sample data. No email will be sent.</span>}
        {actions}
      </article>;
      return <article className="crm-work-item" key={pid}>
        {!review ? <div className="crm-work-row">
          <div>
            <span>{String(prop.headline)}</span><div className="crm-muted">{approval.kind === 'blocked' ? approval.message : recipient}</div>
            {uncertain.has(pid) && <div className="crm-muted">Delivery unconfirmed</div>}
          </div><span><Initials name={String(prop.company_name ?? "")}/>{String(prop.company_name ?? '—')}</span>
          <span className="crm-work-assistant"><span className="crm-assistant-mark" aria-hidden>A</span> Assistant</span><span>{formatWorkDate(prop.due_at)}</span>
          <Button variant="secondary" size="sm" className="crm-review-proposal" onClick={() => setReview({ itemId: pid })}>Review proposal</Button>
        </div> : <div className={review.itemId ? "crm-work-detail crm-review-detail" : "crm-work-detail"}>
          <div><strong>{sends ? 'Reply to ' + name : String(prop.headline)}</strong>
            {recipient && <p className="crm-muted">{recipient}</p>}</div>
          {approval.kind === 'blocked' && <p role="alert">{approval.message}</p>}
          {retry && <>
            <Notice error title="Delivery is unconfirmed." />
            <p className="crm-muted">Check History before sending again. A second email could reach {name}.</p>
            <label className="crm-form-field">Subject<input className="crm-input" value={subject} disabled={!!busyProposalId} required maxLength={300}
              onChange={event=>setEdits({...edits,[pid]:{subject:event.target.value,body}})} /></label>
          </>}
          {(!sends || confidencePct !== null || isHighRisk) && <span>{intentLabel}{confidencePct !== null && ` · ${confidencePct}% confidence`}{isHighRisk && ' · Approval required'}</span>}
          {Boolean(prop.rationale) && <span>{String(prop.rationale)}</span>}
          {!retry && <dl className="crm-plain-facts">
            <dt>Record</dt><dd><Link href={detailsHref}>{String(prop.company_name ?? prop.headline)}</Link></dd>
            {sends && <><dt>Subject</dt><dd>{subject}</dd></>}
            <dt>State</dt><dd>{prop.status === 'pending' ? <span className="crm-quote-context crm-help">Waiting for approval</span> : formatHumanLabel(String(prop.status ?? 'Not known'))}</dd>
          </dl>}
          {sends ? <label className="crm-form-field">Email
            <textarea aria-label="Email" className="crm-textarea" rows={6} required maxLength={16000} disabled={!!busyProposalId} value={body}
              onChange={event=>setEdits({...edits,[pid]:{subject,body:event.target.value}})} />
          </label> : draftText && <div className="crm-bulk-draft">{draftText}</div>}
          {sends && approvalBlocked && <p role="alert">Review the recipient, subject and email before sending.</p>}
          {!retry && <>
          {approval.kind !== 'blocked' && <span className="crm-muted">{sample ? 'Sample data. No email will be sent.' : sends ? 'Approving sends this reply to '+name+'.' : 'Approval records this decision. Check the record separately for changes. No email will be sent.'}</span>}
          <label className="crm-form-field">Decision note
            <input className="crm-input" placeholder="Optional, recorded on decline" value={notes[pid] ?? ''}
              disabled={!!busyProposalId} onChange={event => {
                const note = event.target.value;
                setNotes(prev => ({...prev, [pid]:note}));
              }} />
          </label>
          {review.itemId && <Link href={detailsHref} className="crm-btn">Open record</Link>}
          </>}
          {!review.itemId && actions}

                    {enrollingProposalId === pid && eligibleForSequence(prop) && (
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
                            <Link href="/inbox?tab=sequences" className="crm-btn crm-btn-sm">
                              Open Sequences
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
                              disabled={submittingEnroll || !!busyProposalId || !eligibleForSequence(prop)}
                              onClick={() => void submitProposalSequenceEnroll(prop)}
                            >
                              {submittingEnroll ? 'Enrolling...' : 'Start Sequence'}
                            </button>
                          </div>
                        )}
                      </div>
                    )}

        </div>}
      </article>;
    });
  const decisions = [...quoteDecisions, ...proposalDecisions];
  const selected = decisions.findIndex(decision => decision.key === review?.itemId);

  const visibleBookings = bookings.filter(booking => !owner || booking.host_owner_id === owner);
  const closeReview = () => {
    setSlackReview(null);
    setReview(null);
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) reviewAll.current?.focus();
    });
  };
  const taskCount = visibleTasks.length + visibleDeals.length + visibleBookings.length;
  const drafts = visibleProposals.filter(prop => prop.kind !== 'opt_out_compliance' && prop.draft_reply_text);
  const sequences = drafts.filter(eligibleForSequence);
  const automations = (initialData.recentActivities ?? []).filter(activity => activity.actor_kind === 'flow' &&
    (!owner || activity.owner_id === owner) && activity.record_id && activity.object_slug);
  const hasSchedule = visibleBookings.length > 0 || automations.length > 0;
  const showFirstRunChecklist =
    !review &&
    !setupRequested &&
    shouldShowFirstRunOnboarding(
      {
        summary,
        pendingQuotes: quotes,
        agentProposals: proposals,
        rottingDeals,
        openTasks: tasks,
        recentActivities: initialData.recentActivities,
        upcomingBookings: bookings,
      },
      setupDismissed !== false,
    );
  const showSetup = !review && setupRequested;

  return (
    <div className="crm-page" data-reviewing={!!review}>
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

      <PageActions titleBadge={!showSetup && ownerOptions.length > 0 && <CrmSelect className={review ? "crm-review-owner" : "crm-today-owner"} ariaLabel="Owner" prefix="Owner" size="sm" value={owner}
        options={[{value:'', label:'Everyone'}, ...ownerOptions]} onChange={setOwner}/>}>
        <Notices/>
        {!showSetup && <Button variant="ghost" ref={reviewAll} aria-label="More Today actions" onClick={() => setToolsOpen(true)}><Ellipsis size={16}/></Button>}
        {!showSetup && <Button variant="secondary" className="crm-new-task" onClick={() => setTaskOpen(true)}>New task</Button>}
      </PageActions>
      {authPrompt?.message && <div className="crm-subtle-banner crm-sample-note" role="alert">
        <AlertTriangle size={16} aria-hidden="true"/>
        <span><strong>Sign-in did not finish.</strong> {authPrompt.message}</span>
        <a className="crm-btn crm-btn-sm" href={authPrompt.href}>Sign in again</a>
        <Link className="crm-btn crm-btn-ghost crm-btn-sm" href="/today" replace>Dismiss</Link>
      </div>}
      {searchParams?.get('missing') === 'record' && <div className="crm-subtle-banner crm-sample-note" role="alert">
        <AlertTriangle size={16} aria-hidden="true"/>
        <span><strong>That item is no longer available.</strong> The link may refer to an item that was moved or removed.</span>
        <Link className="crm-btn crm-btn-sm" href="/today" replace>Back to Today</Link>
      </div>}
      <div id="crm-today-notice-failure" />
      {sample && <div className="crm-subtle-banner crm-sample-note">
        <AlertTriangle size={16} aria-hidden="true"/>
        <span><strong>Sample data.</strong> Try a review or task here. Customers will not receive messages.</span>
        {!showSetup && <Button variant="secondary" size="sm" onClick={() => {setToolsOpen(false); setSetupRequested(true);}}>View setup</Button>}
      </div>}
      {initialData.source === 'live' && !stream.connected && (
        <Notice error title="Updates are paused." action={<Button variant="secondary" size="sm" onClick={() => router.refresh()}>Refresh</Button>}>
          The page may be out of date. Refresh to check for new work.
        </Notice>
      )}
      {showSetup ? (
        <TodayOnboardingChecklist
          organizationName={organizationName}
          organizationConnected={organizationConnected}
          companyCount={onboardingCounts?.companyCount ?? 0}
          personCount={onboardingCounts?.personCount ?? 0}
          mailboxCount={onboardingCounts?.mailboxCount ?? 0}
          dealCount={Math.max(onboardingCounts?.dealCount ?? 0, summary.openDealsCount ?? 0)}
          taskCount={Math.max(onboardingCounts?.taskCount ?? 0, summary.openTasksCount ?? 0, tasks.length)}
          proposalCount={Math.max(onboardingCounts?.proposalCount ?? 0, proposals.length)}
          agentReady={Boolean(onboardingCounts?.agentCount && onboardingCounts?.evalRunCount)}
          onDismiss={dismissSetup}
        />
      ) : <>
      {showFirstRunChecklist && (
        <FirstRunOnboardingChecklist
          previewMode={sample}
          onDismiss={dismissSetup}
          onReloadSampleWorkspace={sample ? () => router.refresh() : undefined}
        />
      )}
      {taskOpen && <RecordPanel title="New task" submit="Add task" busy={savingTask}
        onClose={() => {setTaskOpen(false); setNewTaskTitle('');}} onSubmit={handleAddTask}>
        <label className="crm-form-field"><span className="crm-form-label">Task</span><input id="new-task" className="crm-input" required disabled={savingTask}
          value={newTaskTitle} onChange={e => setNewTaskTitle(e.target.value)}/></label>
        {errorBanner && <p role="alert">{errorBanner}</p>}
      </RecordPanel>}
        <section className="crm-section" aria-label="Needs your decision">
          {review ? <div className="crm-subtle-banner crm-sample-note">
            <AlertTriangle size={16} aria-hidden="true" />
            <span><strong>{reviewCount} {reviewCount === 1 ? 'thing waits' : 'things wait'} for your review.</strong>{' '}
              {breakdown.filter(([n])=>n).map(([n,label])=>n+' '+label+(n===1?'':'s')).join(', ')}</span>
            <Button variant="secondary" size="sm" onClick={() => setReview({})}>Review</Button>
          </div> : <div className="crm-section-head">
            <div className="crm-today-section-label">
              <h2>Needs your decision</h2>
              <span className="crm-muted">{count}</span>
              {count > 0 && <span className="crm-dim">Someone is waiting for your answer</span>}
            </div>

          </div>}
          {slackReview && review?.itemId === slackReview && selected >= 0 ? decisions[selected] : review ? <SidePanel title="For review" onClose={closeReview}
            footer={proposalFooter ?? <Button variant="secondary" size="sm" onClick={closeReview}>Close</Button>}>
            {errorBanner && <p role="alert">{errorBanner}</p>}
            {statusBanner && <p role="status">{statusBanner.text}</p>}
            {review.itemId && selected < 0 ? <p role="status">This decision is no longer waiting for review.</p>
              : review.itemId ? decisions[selected] : reviewCount ? <div className="crm-today-decisions">{decisions}
                {contacts.length > 0 && <AutoCaptureQueueCard compact reviewCards initialSuggestions={contacts} onAccepted={()=>router.refresh()} />}
              </div> : 'All decisions reviewed.'}
          </SidePanel> : count ? <div className="crm-work-table">{columns('From', 'Waiting')}{decisions}</div> : 'No decisions waiting.'}
        </section>
        <section className="crm-section" aria-label="To do">
          <div className="crm-section-head">
            <div className="crm-today-section-label"><h2>To do</h2><span className="crm-muted">{taskCount}</span>
              {taskCount > 0 && <span className="crm-dim">Due now, or a deal past its limit</span>}
            </div>
          </div>
          {taskCount ? <div className="crm-work-table crm-today-tasks">
            {columns('Owner', 'Due')}
            {visibleDeals.map(deal => <div key={String(deal.id)} className="crm-work-row">
              <div className="crm-today-task">
                <div className="crm-task-name">
                <Link className="crm-name-line" title={String(deal.title)} href={'/records/deal/' + String(deal.id)}>{String(deal.title)}</Link>
                <span className="crm-muted">{deal.amount_cents == null ? 'No amount' : formatCurrencyCents(Number(deal.amount_cents), String(deal.currency ?? ''))}</span>
                {' · '}<span className="crm-muted">{stageAge(deal, String(deal.stage_name ?? formatHumanLabel(String(deal.stage_slug))), deal.rotting_days)}</span></div>
              </div>
              <span><Initials name={String(deal.company_name ?? "")}/>{String(deal.company_name ?? '—')}</span>
              <span><WorkOwner id={deal.owner_id} name={deal.owner_name}/></span>
              <span>{formatWorkDate(deal.close_date)}</span>
              <div className="crm-panel-buttons"><Link className="crm-btn" href={'/records/deal/' + String(deal.id)}>Open deal</Link>
              <Popover>
                <PopoverTrigger asChild><Button variant="ghost" size="sm" aria-label={`Follow up on ${deal.title}`}>…</Button></PopoverTrigger>
                <PopoverContent align="end" className="crm-view-options crm-deal-menu">
                  <Link href={'/records/deal/' + String(deal.id)}>Open {String(deal.company_name ?? deal.title)}</Link>
                  <Button variant="secondary" size="sm" onClick={() => scheduleRottingFollowUp(deal)}>Add task due in 24 hours</Button>
                  <StaleDealRescueButton dealId={String(deal.id)} dealTitle={String(deal.title)} label="Draft a follow-up for review"/>
                </PopoverContent>
              </Popover>
              </div>
            </div>)}
            {visibleTasks.map(t => <div key={String(t.id)} className="crm-work-row">
              <div className="crm-today-task">
                <Button type="button" variant="ghost" size="sm"
                  aria-label={`Complete task ${String(t.title)}`} onClick={() => toggleTaskDone(String(t.id))}>
                  <Circle size={18} aria-hidden />
                </Button>
                <div className="crm-task-name" title={String(t.title)}>{t.object_slug && t.record_id ?
                  <Link className="crm-name-line" href={`/records/${String(t.object_slug)}/${String(t.record_id)}`}>{String(t.title)}</Link>
                  : <span className="crm-name-line">{String(t.title)}</span>}
                  {t.priority && t.priority !== 'normal' ? <span className="crm-muted">{formatHumanLabel(String(t.priority))}</span> : null}
                </div>
              </div>
              <span><Initials name={String(t.company_name ?? "")}/>{String(t.company_name ?? '—')}</span>
              <span><WorkOwner id={t.assignee_id} name={t.assignee_name}/></span>
              <span style={typeof t.due_at === 'string' && Date.parse(t.due_at) < Date.now() ? {color:'var(--ds-danger)', fontWeight:review ? 400 : 500} : undefined}>{formatWorkDate(t.due_at)}</span>
              {Boolean(t.object_slug && t.record_id) && <Link className="crm-btn" href={`/records/${String(t.object_slug)}/${String(t.record_id)}`}>
                Open {formatHumanLabel(String(t.object_slug)).toLowerCase()}
              </Link>}
            </div>)}
            {visibleBookings.map(booking => {
              const slot = formatBookingSlot(typeof booking.slot_start_at === 'string' ? booking.slot_start_at : null);
              return <div key={String(booking.id)} className="crm-work-row">
                <div className="crm-today-task"><Circle size={18} aria-hidden/><div className="crm-task-name"><div>Meet {String(booking.guest_name ?? booking.guest_email_norm ?? 'Guest')}</div>
                  {Boolean(booking.notes) && <div className="crm-muted">{String(booking.notes)}</div>}
                </div></div>
                <span><Initials name={String(booking.company_name ?? "")}/>{String(booking.company_name ?? '—')}</span>
                <span><WorkOwner id={booking.host_owner_id} name={booking.host_owner_name}/></span>
                <span>{slot.day ? `${slot.day}, ${slot.time} UTC` : '—'}</span>
                <Button variant="secondary" onClick={() => setBriefing({kind:'booking', booking})}>Open meeting</Button>
              </div>;
            })}
          </div> : 'All tasks completed.'}
        </section>
        <section className="crm-section">
          <div className="crm-today-section-label"><h2>Suggestions</h2>
            <span className="crm-muted">{initialData.pendingCaptureCount ?? "—"}</span><span className="crm-muted">Nothing is waiting on these</span>
          </div>
          <AutoCaptureQueueCard
            compact={true}
            onAccepted={() => router.refresh()}
            initialSuggestions={initialData.pendingCaptures}
            initialPendingCount={initialData.pendingCaptureCount}
          />
          {(drafts.length > 0 || (hasSchedule && showSchedule)) && <div className="crm-work-table crm-next" role="region" aria-label="Next">
            <div className="crm-work-row crm-work-head"><span>Next</span><span>Company</span><span>When</span></div>
            {visibleBookings.map(booking => {
              const slot = formatBookingSlot(typeof booking.slot_start_at === 'string' ? booking.slot_start_at : null);
              return <div className="crm-work-row" key={'brief-'+booking.id}>
              <div>Upcoming booking<div className="crm-muted">{String(booking.notes || booking.guest_name || 'Not known')}</div></div>
              <span><Initials name={String(booking.company_name ?? "")}/>{String(booking.company_name ?? '—')}</span>
              <span>{slot.day ? `${slot.day}, ${slot.time} UTC` : '—'}</span>
              <Button variant="secondary" onClick={()=>setBriefing({kind:'booking',booking})}>Brief</Button>
              </div>;
            })}
            {sequences.map(prop => <div key={'sequence-' + prop.id} className="crm-work-row">
              <div>Suggested sequence<div className="crm-muted">{String(prop.person_name || prop.person_email || prop.headline)}</div>
                <div className="crm-muted">Length and stop conditions depend on the sequence you choose.</div></div>
              <span><Initials name={String(prop.company_name ?? "")}/>{String(prop.company_name ?? '—')}</span>
              <span>{formatWorkDate(prop.due_at)}</span>
              <Button variant="secondary" size="sm" onClick={() => {
                const id = String(prop.id);
                setReview({itemId:id});
                if (enrollingProposalId !== id) void openEnrollPanel(id);
              }}>Choose sender</Button>
            </div>)}
            {drafts.map(prop => <div key={'draft-' + prop.id} className="crm-work-row">
              <div>Draft for review<div className="crm-muted">{String(prop.headline)}</div>
                {uncertain.has(String(prop.id)) && <span>Delivery unconfirmed</span>}</div>
              <span><Initials name={String(prop.company_name ?? "")}/>{String(prop.company_name ?? '—')}</span>
              <span>{formatWorkDate(prop.due_at)}</span>
              <Button variant="secondary" size="sm" onClick={() => setReview({itemId:String(prop.id)})}>Review</Button>
            </div>)}
            {automations.map(event=>{
              const task = visibleTasks.find(item=>item.id === (event.task_id ?? (event.object_slug === 'task' ? event.record_id : null)));
              return <div className="crm-work-row" key={'event-'+event.id}>
              <div>Automation<div className="crm-muted">{String(event.summary || 'Not known')}</div></div>
              <span><Initials name={String(event.company_name ?? "")}/>{String(event.company_name ?? '—')}</span><span>{formatWorkDate(event.occurred_at)}</span>
              {task ? <Button variant="secondary" onClick={()=>setEventTask(task)}>Open task</Button> :
                event.object_slug !== 'task' && <Link className="crm-btn" href={'/records/'+encodeURIComponent(String(event.object_slug))+'/'+encodeURIComponent(String(event.record_id))}>
                Open {formatHumanLabel(String(event.object_slug)).toLowerCase()}
              </Link>}
            </div>})}

            <div className="crm-next-links">
              <button type="button" onClick={() => setToolsOpen(true)}>Daily pipeline review</button> · <Link href="/reports">Reports</Link>, <Link href="/catalog?tab=knowledge">Knowledge</Link> and <Link href="/inbox?tab=sequences">Sequences</Link>
            </div>
          </div>}
          {eventTask && <SidePanel title="Task" onClose={()=>setEventTask(null)}>
            <strong>{String(eventTask.title)}</strong>
            <dl className="crm-plain-facts">
              <dt>Assigned to</dt><dd><WorkOwner id={eventTask.assignee_id} name={eventTask.assignee_name}/></dd>
              <dt>Due</dt><dd>{formatWorkDate(eventTask.due_at)}</dd>
            </dl>
            {Boolean(eventTask.record_id && eventTask.object_slug) &&
              <Link className="crm-btn" href={'/records/'+encodeURIComponent(String(eventTask.object_slug))+'/'+encodeURIComponent(String(eventTask.record_id))}>Open record</Link>}
          </SidePanel>}
          {toolsOpen && <SidePanel title="Today actions" onClose={() => setToolsOpen(false)}>
            {!!count && <Button variant="ink" onClick={() => { setToolsOpen(false); setReview({}); }}>Review all</Button>}
            <div className="crm-panel-buttons">
              <Button variant="secondary" size="sm" onClick={() => {setToolsOpen(false); setSetupRequested(true);}}>View setup</Button>
              <Button variant="secondary" size="sm" onClick={() => {setToolsOpen(false); setBriefing({kind:'archive'});}}>Meeting briefs</Button>
            </div>
            <div className="crm-panel-buttons">
              <Button variant="secondary" size="sm" onClick={() => {setToolsOpen(false); dispatchRevenueAgentAsk({question:'What should I focus on today?', routeContext:'/today'});}}>Ask Assistant</Button>
              <Link className="crm-btn crm-btn-sm" href="/pipeline">Open pipeline</Link>
            </div>
            {visibleQuotes.map(quote => <Card key={String(quote.id)}>
              <CardHeader><CardTitle>{String(quote.company_name || quote.deal_title || 'Company not known')}</CardTitle></CardHeader>
              <div className="crm-work-detail">
                <span>Quote {String(quote.version_num ?? '—')} · {quoteAmount(quote)}</span>
                <span>{String(quote.recipient_email || 'Recipient missing')}</span>
                {uncertain.has(String(quote.id)) && <span>Delivery unconfirmed</span>}
                <Button variant="secondary" onClick={() => {
                  setToolsOpen(false);
                  setReview({itemId: String(quote.id)});
                }}>Review quote</Button>
              </div>
            </Card>)}
            {visibleProposals.map(prop => {
              const approval = proposalRecipient(prop);
              return <Card key={String(prop.id)}>
                <CardHeader>
                  <CardTitle>{String(prop.headline ?? 'Proposal approval required')}</CardTitle>
                  <p className="crm-muted">{String(prop.company_name || 'Company not known')}</p>
                  <p className="crm-muted">Contact · {String(prop.person_email || prop.person_name || 'Not known')}</p>
                  {approval.kind === 'reply' && <p className="crm-muted">Reply to · {approval.recipient}</p>}
                  {approval.kind === 'blocked' && <p className="crm-muted">{approval.message}</p>}
                </CardHeader>
                <div className="crm-panel-buttons justify-center px-4 py-3">
                  <Button variant="secondary" disabled={sendingSlackProposalId === prop.id} onClick={()=>{setToolsOpen(false);setReview({itemId:String(prop.id)});setSlackReview(String(prop.id));}}>Send to Slack</Button>
                  {eligibleForSequence(prop) && <Button variant="secondary" disabled={!!busyProposalId || submittingEnroll} onClick={()=>{
                    setToolsOpen(false);setReview({itemId:String(prop.id)});void openEnrollPanel(String(prop.id));
                  }}>Enroll in sequence</Button>}
                </div>
              </Card>;
            })}
            {hasSchedule && !drafts.length && <Button variant="secondary" onClick={() => {
              setToolsOpen(false);
              setShowSchedule(!showSchedule);
              if (!showSchedule) requestAnimationFrame(() => document.querySelector('.crm-next')?.scrollIntoView({block:'nearest'}));
            }}>{showSchedule ? 'Hide' : 'Show'} bookings and automations</Button>}
      <section className="crm-card" aria-label="Daily pipeline review" style={{ gap: '0.625rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <div style={{ display: 'grid', gap: '0.125rem', minWidth: 0, flex: '1 1 18rem' }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
              <Play size={14} style={{ color: 'var(--ds-brand)' }} />
              <strong style={{ fontSize: '0.875rem' }}>Daily pipeline review</strong>
              <span className="crm-pill crm-pill-agent">You approve drafts</span>
            </div>
            <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
              Find deals to revisit, missing contacts, outdated notes and outreach that needs attention.
            </span>
          </div>
          <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              disabled={runningSweep}
              onClick={() => void handleRunCommandSweep()}
            >
              <Play size={12} /> {runningSweep ? 'Reviewing…' : 'Run review'}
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
                <span className="crm-dim" style={{ fontSize: '0.75rem' }}>Ready to revisit</span>
                <strong className="crm-num" style={{ fontSize: '1rem', color: sweepResult.counts.revivals_ready_now > 0 ? 'var(--ds-brand)' : undefined }}>
                  {sweepResult.counts.revivals_ready_now}
                </strong>
              </div>
              <div style={{ padding: '0.5625rem 0.6875rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.125rem' }}>
                <span className="crm-dim" style={{ fontSize: '0.75rem' }}>One contact</span>
                <strong className="crm-num" style={{ fontSize: '1rem', color: sweepResult.counts.single_threaded_deals > 0 ? 'var(--ds-warning)' : 'var(--ds-success)' }}>
                  {sweepResult.counts.single_threaded_deals}
                </strong>
              </div>
              <div style={{ padding: '0.5625rem 0.6875rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.125rem' }}>
                <span className="crm-dim" style={{ fontSize: '0.75rem' }}>Notes to update</span>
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
          </SidePanel>}
        </section>
        {briefing && <SidePanel title={briefing.kind === 'booking' ? 'Meeting briefing' : 'Meeting briefs'} onClose={() => setBriefing(null)}>
          {briefing.kind === 'booking' && (() => {
            const record = bookingRecord(briefing.booking);
            return record ? <Link className="crm-btn crm-btn-sm" href={`/records/${record.object_slug}/${encodeURIComponent(record.record_id)}`}>Open record</Link> : null;
          })()}
          <MeetingPrepPanel bookings={briefing.kind === 'booking' ? [briefing.booking] : bookings}
            bookingId={briefing.kind === 'booking' ? String(briefing.booking.id) : undefined}
            initialPreps={initialData.meetingPreps}/>
        </SidePanel>}
      </>}


    </div>
  );
}

export function isSimulatedDeliveryProvider(provider?: string | null): boolean {
  return provider === 'sandbox' || provider === 'shadow_sink' || provider === 'shadow';
}

export function classifyQuoteDecisionResponse(
  json: {
    status?: string;
    delivery_status?: string;
    simulated?: boolean;
    provider?: string | null;
  },
  isPreview = false,
):
  | { kind: 'pending_approval' }
  | { kind: 'simulated'; bannerText: string }
  | { kind: 'sent'; bannerText: string }
  | { kind: 'uncertain' } {
  const simulated =
    json.simulated === true ||
    json.delivery_status === 'simulated' ||
    isSimulatedDeliveryProvider(json.provider);
  if (simulated) {
    return {
      kind: 'simulated',
      bannerText: isPreview
        ? 'Sample quote reviewed. No email sent.'
        : json.provider === 'shadow_sink' || json.provider === 'shadow'
          ? 'Quote delivery simulated via shadow sink. No external email sent.'
          : 'Sample quote reviewed. No email sent.',
    };
  }
  if (json.status === 'pending_approval') {
    return { kind: 'pending_approval' };
  }
  if (json.status === 'sent') {
    return {
      kind: 'sent',
      bannerText: isPreview ? 'Sample quote reviewed. No email sent.' : 'Quote sent.',
    };
  }
  return { kind: 'uncertain' };
}

export function approvalResult(sample: boolean, provider?: string | null) {
  if (sample || isSimulatedDeliveryProvider(provider)) return 'Sample proposal reviewed. No email sent.';
  return provider ? 'Approval recorded. Check History for delivery details.' :
    'Approval recorded. Check the record to see whether the change was applied.';
}

function WorkOwner({id, name}: {id: unknown; name: unknown}) {
  const label = recordOwnerLabel(id, name);
  return <><Initials name={label}/>{label}</>;
}
