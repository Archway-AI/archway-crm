/**
 * Multi-Inbox Sequence Rotation, Cadence Health & Morning GTM Command Sweep (Wave U).
 *
 * Pure zero-dependency TypeScript operating over existing FORCE RLS tables
 * (`crm_mailboxes`, `crm_cadence_runs`, `crm_people`, `crm_deals`, `crm_workspace_vfs`).
 */

import { formatCanonicalMoney } from '@archwayai/crm-contracts';
import type { GtmDreamingProposal, ThreadingGapsReport } from './gtm-dreaming.js';
import { renewalSourceStatus, type RenewalRadarSummary, type RenewalSourceStatus } from './renewal-radar.js';
import type { RevivalRadarSummary } from './revival-and-evidence.js';

export interface RotationMailboxInput {
  id: string;
  email_address: string;
  provider?: string;
  status?: string;
  daily_send_cap?: number;
  sent_today?: number;
}

export interface RotationPersonInput {
  id: string;
  primary_email_norm?: string | null;
  primary_email?: string | null;
  consent_state?: string | null;
  deal_id?: string | null;
  has_compliance_review_hold?: boolean;
  is_existing_customer?: boolean;
  has_open_critical_support?: boolean;
}

export interface RotationExistingRunInput {
  person_id: string;
  cadence_slug: string;
  status: string;
  legacy_alias_ambiguous?: boolean;
}

export interface MultiInboxAssignment {
  person_id: string;
  email: string;
  deal_id: string | null;
  mailbox_id: string;
  mailbox_email: string;
}

export interface MultiInboxSkippedItem {
  person_id: string;
  reason:
    | 'MISSING_EMAIL'
    | 'CONSENT_WITHDRAWN'
    | 'COMPLIANCE_REVIEW_HOLD'
    | 'ALREADY_ENROLLED'
    | 'CADENCE_LEGACY_ALIAS_AMBIGUOUS'
    | 'EXISTING_CUSTOMER_SUPPRESSED'
    | 'OPEN_CRITICAL_SUPPORT_ESCALATION'
    | 'OUTBOUND_INTERLOCK_ACTIVE'
    | 'MAILBOX_CAPACITY_EXHAUSTED';
}

export interface MultiInboxMailboxUsage {
  mailbox_id: string;
  email_address: string;
  provider: string;
  daily_send_cap: number;
  sent_today: number;
  assigned_now: number;
  remaining_after: number;
}

export interface MultiInboxRotationPlan {
  assignments: MultiInboxAssignment[];
  skipped: MultiInboxSkippedItem[];
  mailbox_summary: MultiInboxMailboxUsage[];
}

export function planMultiInboxBatchEnrollment(input: {
  mailboxes: readonly RotationMailboxInput[];
  people: readonly RotationPersonInput[];
  existingRuns: readonly RotationExistingRunInput[];
  cadenceSlug: string;
  mailboxIds?: readonly string[] | null;
  maxBatchSize?: number;
  outboundInterlocked?: boolean;
}): MultiInboxRotationPlan {
  const maxBatch = Math.max(1, Math.min(100, input.maxBatchSize ?? 50));
  const allowedMailboxSet =
    input.mailboxIds && input.mailboxIds.length > 0 ? new Set(input.mailboxIds) : null;

  const openByPerson = new Map<string, 'ALREADY_ENROLLED' | 'CADENCE_LEGACY_ALIAS_AMBIGUOUS'>();
  for (const run of input.existingRuns) {
    if (run.cadence_slug !== input.cadenceSlug || (run.status !== 'active' && run.status !== 'paused')) continue;
    if (run.legacy_alias_ambiguous) openByPerson.set(run.person_id, 'CADENCE_LEGACY_ALIAS_AMBIGUOUS');
    else if (!openByPerson.has(run.person_id)) openByPerson.set(run.person_id, 'ALREADY_ENROLLED');
  }

  const pool = input.mailboxes
    .filter(
      (m) =>
        (m.status ?? 'active') === 'active' &&
        String(m.provider ?? 'gmail').toLowerCase() !== 'bcc' &&
        (!allowedMailboxSet || allowedMailboxSet.has(m.id)),
    )
    .map((m) => {
      const cap = Math.max(1, Number(m.daily_send_cap ?? 100) || 100);
      const sent = Math.max(0, Number(m.sent_today ?? 0) || 0);
      return {
        mailbox_id: m.id,
        email_address: m.email_address,
        provider: m.provider ?? 'gmail',
        daily_send_cap: cap,
        sent_today: sent,
        assigned_now: 0,
        remaining_after: Math.max(0, cap - sent),
      };
    })
    .sort((a, b) => b.remaining_after - a.remaining_after || a.email_address.localeCompare(b.email_address));

  const assignments: MultiInboxAssignment[] = [];
  const skipped: MultiInboxSkippedItem[] = [];
  const seenPeople = new Set<string>();
  let cursor = 0;

  for (const person of input.people.slice(0, maxBatch)) {
    if (!person.id || seenPeople.has(person.id)) continue;
    seenPeople.add(person.id);

    const email = (person.primary_email_norm ?? person.primary_email ?? '').trim().toLowerCase();
    if (input.outboundInterlocked) {
      skipped.push({ person_id: person.id, reason: 'OUTBOUND_INTERLOCK_ACTIVE' });
      continue;
    }
    if (!email || !email.includes('@')) {
      skipped.push({ person_id: person.id, reason: 'MISSING_EMAIL' });
      continue;
    }
    if (['withdrawn', 'revoked', 'unsubscribed', 'do_not_contact'].includes((person.consent_state ?? 'unknown').toLowerCase().trim().replace(/[\s-]+/g, '_'))) {
      skipped.push({ person_id: person.id, reason: 'CONSENT_WITHDRAWN' });
      continue;
    }
    if (person.has_compliance_review_hold) {
      skipped.push({ person_id: person.id, reason: 'COMPLIANCE_REVIEW_HOLD' });
      continue;
    }
    if (person.is_existing_customer) {
      skipped.push({ person_id: person.id, reason: 'EXISTING_CUSTOMER_SUPPRESSED' });
      continue;
    }
    if (person.has_open_critical_support) {
      skipped.push({ person_id: person.id, reason: 'OPEN_CRITICAL_SUPPORT_ESCALATION' });
      continue;
    }
    const duplicate = openByPerson.get(person.id);
    if (duplicate) {
      skipped.push({ person_id: person.id, reason: duplicate });
      continue;
    }

    let picked: MultiInboxMailboxUsage | null = null;
    for (let attempt = 0; attempt < pool.length; attempt += 1) {
      const idx = (cursor + attempt) % pool.length;
      const candidate = pool[idx]!;
      if (candidate.remaining_after > 0) {
        picked = candidate;
        cursor = (idx + 1) % pool.length;
        break;
      }
    }

    if (!picked) {
      skipped.push({ person_id: person.id, reason: 'MAILBOX_CAPACITY_EXHAUSTED' });
      continue;
    }

    picked.assigned_now += 1;
    picked.remaining_after -= 1;
    assignments.push({
      person_id: person.id,
      email,
      deal_id: person.deal_id ?? null,
      mailbox_id: picked.mailbox_id,
      mailbox_email: picked.email_address,
    });
  }

  return {
    assignments,
    skipped,
    mailbox_summary: pool,
  };
}

export interface CadenceHealthSummary {
  total: number;
  active: number;
  paused: number;
  stopped_reply: number;
  stopped_deal_closed: number;
  stopped_consent: number;
  completed: number;
  reply_pause_rate_pct: number | null;
}

export function summarizeCadenceRunHealth(runs: readonly Record<string, unknown>[]): CadenceHealthSummary {
  let active = 0;
  let paused = 0;
  let stoppedReply = 0;
  let stoppedDealClosed = 0;
  let stoppedConsent = 0;
  let completed = 0;

  for (const r of runs) {
    const st = String(r.status ?? '');
    if (st === 'active') active += 1;
    else if (st === 'paused') paused += 1;
    else if (st === 'stopped_reply') stoppedReply += 1;
    else if (st === 'stopped_deal_closed') stoppedDealClosed += 1;
    else if (st === 'stopped_consent') stoppedConsent += 1;
    else if (st === 'completed') completed += 1;
  }

  const total = runs.length;
  const replyPauseRatePct = total > 0 ? Math.round((stoppedReply / total) * 1000) / 10 : null;

  return {
    total,
    active,
    paused,
    stopped_reply: stoppedReply,
    stopped_deal_closed: stoppedDealClosed,
    stopped_consent: stoppedConsent,
    completed,
    reply_pause_rate_pct: replyPauseRatePct,
  };
}

export interface GtmCommandSweepSummary extends RenewalSourceStatus {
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
    renewals_incomplete: boolean;
    dreaming_has_drift: boolean;
    dreaming_lines_added: number;
  };
  cadence_health: CadenceHealthSummary;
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

export function buildGtmCommandSweepSummary(input: {
  dryRun: boolean;
  revivalRadar?: RevivalRadarSummary | null;
  threadingGaps?: ThreadingGapsReport | null;
  renewals?: RenewalRadarSummary | null;
  dreamingProposal?: GtmDreamingProposal | null;
  cadenceHealth: CadenceHealthSummary;
  queuedRevivals: number;
  queuedThreading: number;
  nowIso?: string;
}): GtmCommandSweepSummary {
  const generatedAt = input.nowIso ?? new Date().toISOString();
  const revivalsReady = input.revivalRadar?.counts.ready_now ?? 0;
  const revivalsTotal = input.revivalRadar?.total_revivable_deals ?? 0;
  const singleThreaded = input.threadingGaps?.single_threaded_count ?? 0;
  const threadingAtRisk = input.threadingGaps ? input.threadingGaps.at_risk_pipeline_cents : 0;
  const threadingAtRiskCurrency = input.threadingGaps?.currency ?? null;
  const threadingAtRiskByCurrency = input.threadingGaps?.totals_by_currency;
  const renewalStatus = renewalSourceStatus(input.renewals);
  const renewalsUpcoming = input.renewals?.counts.total_upcoming ?? 0;
  const dreamingHasDrift = Boolean(input.dreamingProposal?.changed);
  const dreamingLinesAdded = input.dreamingProposal?.lines_added ?? 0;

  const topActions: GtmCommandSweepSummary['top_actions'] = [];

  if (singleThreaded > 0) {
    const firstGap = input.threadingGaps?.gaps[0];
    topActions.push({
      code: 'MULTI_THREAD_DEALS',
      label: `Multi-thread ${singleThreaded} high-value ${singleThreaded === 1 ? 'deal' : 'deals'}`,
      detail: firstGap
        ? `${firstGap.company_name} (${formatCanonicalMoney(firstGap.amount_cents, firstGap.currency ?? 'USD', { symbol: false, includeCode: true, trimTrailingZeroDecimals: true })}) needs ${firstGap.missing_roles.join(' and ') || 'second stakeholder'}.`
        : 'Add Champion and Economic Buyer contacts to open deals above $25k.',
      href: '/reports',
    });
  }

  if (revivalsReady > 0) {
    const firstRev = input.revivalRadar?.items[0];
    topActions.push({
      code: 'REVIVE_CLOSED_LOST',
      label: `${revivalsReady} closed-lost ${revivalsReady === 1 ? 'account is' : 'accounts are'} ready to revive`,
      detail: firstRev
        ? `${firstRev.company_name} (${firstRev.timing_cue}).`
        : 'Review timed revival drafts on /today.',
      href: '/reports',
    });
  }

  if (dreamingHasDrift) {
    topActions.push({
      code: 'APPROVE_GTM_DREAMING',
      label: `Review +${dreamingLinesAdded} GTM Knowledge Dreaming lines`,
      detail: 'Approve synthesized origin-bucket efficiency and loss objection rules in Knowledge Studio.',
      href: '/catalog?tab=knowledge',
    });
  }

  if (input.cadenceHealth.stopped_reply > 0 || input.cadenceHealth.active > 0) {
    topActions.push({
      code: 'REVIEW_SEQUENCES',
      label: `${input.cadenceHealth.active} active ${input.cadenceHealth.active === 1 ? 'sequence' : 'sequences'} · ${input.cadenceHealth.stopped_reply} auto-paused on reply`,
      detail: 'Inspect multi-inbox cadence health and reply handoffs in Inbox Sequences.',
      href: '/inbox?tab=sequences',
    });
  }

  if (renewalStatus.source_incomplete || renewalsUpcoming > 0) {
    topActions.push({
      code: 'REVIEW_RENEWALS',
      label: renewalStatus.source_incomplete
        ? 'Check renewal data'
        : `Review ${renewalsUpcoming} upcoming ${renewalsUpcoming === 1 ? 'renewal' : 'renewals'}`,
      detail: renewalStatus.incomplete_reason ?? 'Review renewal dates and opportunities in the next 90 days.',
      href: '/reports?tab=renewals',
    });
  }

  if (topActions.length === 0) {
    topActions.push({
      code: 'ALL_CLEAR',
      label: 'GTM radar is clear',
      detail: 'Run a 15-second buyer journey test or capture new leads into the GTM router.',
      href: '/catalog?tab=forms',
    });
  }

  return {
    generated_at: generatedAt,
    ...renewalStatus,
    dry_run: input.dryRun,
    counts: {
      revivals_ready_now: revivalsReady,
      revivals_total: revivalsTotal,
      single_threaded_deals: singleThreaded,
      threading_at_risk_cents: threadingAtRisk,
      ...(threadingAtRiskCurrency !== undefined ? { threading_at_risk_currency: threadingAtRiskCurrency } : {}),
      ...(threadingAtRiskByCurrency ? { threading_at_risk_by_currency: threadingAtRiskByCurrency } : {}),
      renewals_upcoming_90d: renewalsUpcoming,
      renewals_incomplete: renewalStatus.source_incomplete,
      dreaming_has_drift: dreamingHasDrift,
      dreaming_lines_added: dreamingLinesAdded,
    },
    cadence_health: input.cadenceHealth,
    queued: {
      revival_drafts: input.queuedRevivals,
      threading_drafts: input.queuedThreading,
      total_queued: input.queuedRevivals + input.queuedThreading,
    },
    top_actions: topActions,
  };
}
