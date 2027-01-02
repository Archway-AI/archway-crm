import type { Pool } from 'pg';
import type { RelationshipTier } from '@archwayai/crm-contracts';
import {
  withOrgReadQuery,
  type ActorContext,
  type CrmV24Repository,
  type RelationshipScoreRow,
  type RelationshipScoreUpsertInput,
} from '@archwayai/crm-db';

export type InteractionDirection = 'inbound' | 'outbound' | 'meeting' | 'call' | 'other';
export type RelationshipTrend = 'rising' | 'steady' | 'cooling';

export interface InteractionSignal {
  actor_id: string | null;
  kind: string;
  direction: InteractionDirection;
  occurred_at: string;
  thread_id?: string | null;
}

export interface TeamConnection {
  actor_id: string;
  score: number;
  interactions: number;
  last_interaction_at: string | null;
}

export interface ComputedRelationshipScore {
  score: number;
  tier: RelationshipTier;
  emails_sent: number;
  emails_received: number;
  meetings_count: number;
  calls_count: number;
  touch_count: number;
  median_reply_hours: number | null;
  response_rate_bps: number | null;
  last_interaction_at: string | null;
  last_inbound_at: string | null;
  last_outbound_at: string | null;
  strongest_actor_id: string | null;
  strongest_actor_score: number;
  team_connections: TeamConnection[];
  trend: RelationshipTrend;
}

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const HALF_LIFE_DAYS = 30;
const DECAY_LAMBDA = Math.LN2 / HALF_LIFE_DAYS;
const SCORE_SCALE_K = 45;
const MAX_REPLY_WINDOW_HOURS = 720;
const MAX_TEAM_CONNECTIONS = 20;
const LOOKBACK_DAYS = 365;

const SIGNAL_WEIGHTS: Record<InteractionDirection, number> = {
  meeting: 20,
  call: 14,
  inbound: 12,
  outbound: 6,
  other: 3,
};

interface ParsedSignal {
  actorId: string | null;
  category: InteractionDirection;
  timestampMs: number;
  iso: string;
  threadId: string | null;
}

export function classifyRelationshipTier(score: number): RelationshipTier {
  if (!Number.isFinite(score)) return 'cold';
  if (score >= 80) return 'very_strong';
  if (score >= 60) return 'strong';
  if (score >= 35) return 'warm';
  if (score >= 15) return 'weak';
  return 'cold';
}

function normalizeCategory(signal: InteractionSignal): InteractionDirection {
  if (signal.direction === 'meeting' || signal.direction === 'call') return signal.direction;
  if (signal.direction === 'inbound' || signal.direction === 'outbound') return signal.direction;
  const kind = signal.kind.trim().toLowerCase();
  if (kind === 'meeting') return 'meeting';
  if (kind === 'call') return 'call';
  return 'other';
}

function parseSignals(interactions: InteractionSignal[]): ParsedSignal[] {
  const parsed: ParsedSignal[] = [];
  for (const item of interactions) {
    const ts = Date.parse(item.occurred_at);
    if (Number.isNaN(ts)) continue;
    const actor = typeof item.actor_id === 'string' ? item.actor_id.trim() : '';
    const thread = typeof item.thread_id === 'string' ? item.thread_id.trim() : '';
    parsed.push({
      actorId: actor || null,
      category: normalizeCategory(item),
      timestampMs: ts,
      iso: new Date(ts).toISOString(),
      threadId: thread || null,
    });
  }
  return parsed;
}

function scoreSignals(signals: ParsedSignal[], nowMs: number): number {
  if (signals.length === 0) return 0;

  let decayedInbound = 0;
  let decayedOutbound = 0;
  let decayedMeetings = 0;
  let decayedCalls = 0;
  let rawPoints = 0;

  for (const s of signals) {
    const ageDays = Math.max(0, (nowMs - s.timestampMs) / MS_PER_DAY);
    const decay = Math.exp(-DECAY_LAMBDA * ageDays);
    rawPoints += SIGNAL_WEIGHTS[s.category] * decay;

    if (s.category === 'inbound') decayedInbound += decay;
    else if (s.category === 'outbound') decayedOutbound += decay;
    else if (s.category === 'meeting') decayedMeetings += decay;
    else if (s.category === 'call') decayedCalls += decay;
  }

  const emailTwoWay = Math.min(decayedInbound, decayedOutbound);
  const liveTouch = decayedMeetings + decayedCalls;
  const mailTouch = decayedInbound + decayedOutbound;
  const multiModalTwoWay = liveTouch > 0 && mailTouch > 0 ? Math.min(liveTouch, mailTouch) * 0.5 : 0;
  const pairStrength = emailTwoWay + multiModalTwoWay;
  const bidirectionalBonus = pairStrength > 0 ? 18 * (1 - Math.exp(-1.5 * pairStrength)) : 0;

  const effectivePoints = rawPoints + bidirectionalBonus;
  const rawScore = 100 * (1 - Math.exp(-effectivePoints / SCORE_SCALE_K));
  return Math.max(0, Math.min(100, Math.round(rawScore)));
}

function computeMedianReplyHours(signals: ParsedSignal[]): number | null {
  const emailSignals = signals
    .filter((s) => s.category === 'inbound' || s.category === 'outbound')
    .sort((a, b) => {
      if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs;
      if (a.category === b.category) return 0;
      return a.category === 'inbound' ? -1 : 1;
    });

  let pendingInboundMs: number | null = null;
  const replyHours: number[] = [];

  for (const s of emailSignals) {
    if (s.category === 'inbound') {
      if (pendingInboundMs === null) pendingInboundMs = s.timestampMs;
    } else if (pendingInboundMs !== null) {
      const deltaHours = (s.timestampMs - pendingInboundMs) / MS_PER_HOUR;
      if (deltaHours >= 0 && deltaHours <= MAX_REPLY_WINDOW_HOURS) {
        replyHours.push(deltaHours);
      }
      pendingInboundMs = null;
    }
  }

  if (replyHours.length === 0) return null;
  replyHours.sort((a, b) => a - b);
  const mid = Math.floor(replyHours.length / 2);
  const median =
    replyHours.length % 2 === 1
      ? replyHours[mid]!
      : (replyHours[mid - 1]! + replyHours[mid]!) / 2;
  return Math.round(median * 100) / 100;
}

/**
 * Computes paired outbound -> inbound email response ratio in basis points (0..10000).
 * Groups threaded messages by `threadId` (counting distinct outbound-initiated threads
 * that received a subsequent inbound reply within the response window) and pairs
 * unthreaded outbound messages chronologically with subsequent inbound replies.
 */
function computeResponseRateBps(signals: ParsedSignal[]): number | null {
  const emailSignals = signals.filter((s) => s.category === 'inbound' || s.category === 'outbound');
  if (emailSignals.length === 0) return null;

  const threaded = new Map<string, ParsedSignal[]>();
  const unthreaded: ParsedSignal[] = [];

  for (const s of emailSignals) {
    if (s.threadId) {
      const list = threaded.get(s.threadId);
      if (list) list.push(s);
      else threaded.set(s.threadId, [s]);
    } else {
      unthreaded.push(s);
    }
  }

  let outboundUnits = 0;
  let respondedUnits = 0;

  for (const threadSignals of threaded.values()) {
    let earliestOutboundMs = Infinity;
    for (const s of threadSignals) {
      if (s.category === 'outbound' && s.timestampMs < earliestOutboundMs) {
        earliestOutboundMs = s.timestampMs;
      }
    }
    if (!Number.isFinite(earliestOutboundMs)) continue;
    outboundUnits += 1;
    const hasReply = threadSignals.some(
      (s) =>
        s.category === 'inbound' &&
        s.timestampMs >= earliestOutboundMs &&
        (s.timestampMs - earliestOutboundMs) / MS_PER_HOUR <= MAX_REPLY_WINDOW_HOURS,
    );
    if (hasReply) respondedUnits += 1;
  }

  if (unthreaded.length > 0) {
    unthreaded.sort((a, b) => {
      if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs;
      if (a.category === b.category) return 0;
      return a.category === 'outbound' ? -1 : 1;
    });
    const openOutbounds: number[] = [];
    for (const s of unthreaded) {
      if (s.category === 'outbound') {
        outboundUnits += 1;
        openOutbounds.push(s.timestampMs);
      } else {
        while (openOutbounds.length > 0) {
          const outMs = openOutbounds.shift()!;
          const deltaHours = (s.timestampMs - outMs) / MS_PER_HOUR;
          if (deltaHours >= 0 && deltaHours <= MAX_REPLY_WINDOW_HOURS) {
            respondedUnits += 1;
            break;
          }
        }
      }
    }
  }

  if (outboundUnits === 0) return null;
  return Math.max(0, Math.min(10000, Math.round((respondedUnits / outboundUnits) * 10000)));
}

function computeTrend(signals: ParsedSignal[], nowMs: number): RelationshipTrend {
  let recentWeight = 0;
  let priorWeight = 0;

  for (const s of signals) {
    const ageDays = (nowMs - s.timestampMs) / MS_PER_DAY;
    const weight = SIGNAL_WEIGHTS[s.category];
    if (ageDays <= 30) {
      recentWeight += weight;
    } else if (ageDays <= 60) {
      priorWeight += weight;
    }
  }

  if (recentWeight === 0 && priorWeight === 0) return 'steady';
  if (priorWeight === 0 && recentWeight > 0) return 'rising';
  if (recentWeight >= priorWeight * 1.25 && recentWeight - priorWeight >= 3) return 'rising';
  if (recentWeight <= priorWeight * 0.75 && priorWeight - recentWeight >= 3) return 'cooling';
  return 'steady';
}

export function computeRelationshipScore(
  interactions: InteractionSignal[],
  nowMs: number = Date.now(),
): ComputedRelationshipScore {
  const parsed = parseSignals(interactions);

  let emailsSent = 0;
  let emailsReceived = 0;
  let meetingsCount = 0;
  let callsCount = 0;
  let lastInteractionMs = -Infinity;
  let lastInteractionIso: string | null = null;
  let lastInboundMs = -Infinity;
  let lastInboundIso: string | null = null;
  let lastOutboundMs = -Infinity;
  let lastOutboundIso: string | null = null;

  const byActor = new Map<string, ParsedSignal[]>();

  for (const s of parsed) {
    if (s.category === 'outbound') {
      emailsSent += 1;
      if (s.timestampMs > lastOutboundMs) {
        lastOutboundMs = s.timestampMs;
        lastOutboundIso = s.iso;
      }
    } else if (s.category === 'inbound') {
      emailsReceived += 1;
      if (s.timestampMs > lastInboundMs) {
        lastInboundMs = s.timestampMs;
        lastInboundIso = s.iso;
      }
    } else if (s.category === 'meeting') {
      meetingsCount += 1;
    } else if (s.category === 'call') {
      callsCount += 1;
    }

    if (s.timestampMs > lastInteractionMs) {
      lastInteractionMs = s.timestampMs;
      lastInteractionIso = s.iso;
    }

    if (s.actorId) {
      const bucket = byActor.get(s.actorId);
      if (bucket) bucket.push(s);
      else byActor.set(s.actorId, [s]);
    }
  }

  const teamConnections: TeamConnection[] = [];
  for (const [actorId, actorSignals] of byActor.entries()) {
    let actorLastMs = -Infinity;
    let actorLastIso: string | null = null;
    for (const s of actorSignals) {
      if (s.timestampMs > actorLastMs) {
        actorLastMs = s.timestampMs;
        actorLastIso = s.iso;
      }
    }
    teamConnections.push({
      actor_id: actorId,
      score: scoreSignals(actorSignals, nowMs),
      interactions: actorSignals.length,
      last_interaction_at: actorLastIso,
    });
  }

  teamConnections.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.interactions !== a.interactions) return b.interactions - a.interactions;
    const aMs = a.last_interaction_at ? Date.parse(a.last_interaction_at) : -Infinity;
    const bMs = b.last_interaction_at ? Date.parse(b.last_interaction_at) : -Infinity;
    if (bMs !== aMs) return bMs - aMs;
    return a.actor_id.localeCompare(b.actor_id);
  });

  const rankedConnections = teamConnections.slice(0, MAX_TEAM_CONNECTIONS);
  const strongest = rankedConnections[0] ?? null;
  const score = scoreSignals(parsed, nowMs);

  return {
    score,
    tier: classifyRelationshipTier(score),
    emails_sent: emailsSent,
    emails_received: emailsReceived,
    meetings_count: meetingsCount,
    calls_count: callsCount,
    touch_count: parsed.length,
    median_reply_hours: computeMedianReplyHours(parsed),
    response_rate_bps: computeResponseRateBps(parsed),
    last_interaction_at: lastInteractionIso,
    last_inbound_at: lastInboundIso,
    last_outbound_at: lastOutboundIso,
    strongest_actor_id: strongest?.actor_id ?? null,
    strongest_actor_score: strongest?.score ?? 0,
    team_connections: rankedConnections,
    trend: computeTrend(parsed, nowMs),
  };
}

interface OrgSnapshotPayload {
  companies: Array<{ id: string; owner_id: string | null }>;
  people: Array<{ id: string; company_id: string | null; owner_id: string | null }>;
  deals?: Array<{
    id: string;
    company_id: string | null;
    primary_person_id: string | null;
    owner_id: string | null;
  }>;
  deal_links?: Array<{
    source_object_slug: string;
    source_record_id: string;
    target_object_slug: string;
    target_record_id: string;
  }>;
  activities: Array<{
    object_slug: string;
    record_id: string;
    kind: string;
    summary: string | null;
    actor_kind: string | null;
    actor_id: string | null;
    occurred_at: string;
    direction?: string | null;
    mailbox_owner_id?: string | null;
    provider_thread_id?: string | null;
  }>;
  bookings: Array<{
    person_id: string | null;
    company_id: string | null;
    host_owner_id: string | null;
    slot_start_at: string;
    status: string | null;
  }>;
}

interface KeyedSignal {
  key: string;
  signal: InteractionSignal;
}

function inferActivityDirection(act: OrgSnapshotPayload['activities'][number]): InteractionDirection {
  const kind = act.kind.trim().toLowerCase();
  if (kind === 'meeting') return 'meeting';
  if (kind === 'call') return 'call';
  if (kind === 'email') {
    if (act.direction === 'inbound' || act.direction === 'outbound') return act.direction;
    if (act.actor_kind === 'buyer') return 'inbound';
    const summary = act.summary ?? '';
    if (/^\s*(?:email\s+from\b|inbound\b|reply\s+from\b|received\b)/i.test(summary)) {
      return 'inbound';
    }
    return 'outbound';
  }
  return 'other';
}

function resolveActivityActor(act: OrgSnapshotPayload['activities'][number]): string | null {
  if (act.mailbox_owner_id && act.mailbox_owner_id.trim()) {
    return act.mailbox_owner_id.trim();
  }
  if (act.actor_kind === 'buyer') return null;
  const actor = act.actor_id?.trim() ?? '';
  return actor || null;
}

function addUniqueSignals(target: Map<string, InteractionSignal>, items: readonly KeyedSignal[]): void {
  for (const item of items) {
    if (!target.has(item.key)) {
      target.set(item.key, item.signal);
    }
  }
}

function buildRowsFromSnapshot(
  payload: OrgSnapshotPayload,
  nowMs: number,
  filterTargets?: {
    personIds?: Set<string>;
    companyIds?: Set<string>;
    dealIds?: Set<string>;
  },
): {
  companiesScored: number;
  peopleScored: number;
  dealsScored: number;
  rows: RelationshipScoreUpsertInput[];
} {
  const personSignals = new Map<string, KeyedSignal[]>();
  const companySignals = new Map<string, KeyedSignal[]>();
  const dealDirectSignals = new Map<string, KeyedSignal[]>();
  const personToCompany = new Map<string, string>();
  const dealMeta = new Map<
    string,
    { companyId: string | null; primaryPersonId: string | null }
  >();

  for (const company of payload.companies ?? []) {
    companySignals.set(String(company.id), []);
  }
  for (const person of payload.people ?? []) {
    const pid = String(person.id);
    personSignals.set(pid, []);
    if (person.company_id) {
      personToCompany.set(pid, String(person.company_id));
    }
  }
  for (const deal of payload.deals ?? []) {
    const did = String(deal.id);
    dealDirectSignals.set(did, []);
    dealMeta.set(did, {
      companyId: deal.company_id ? String(deal.company_id) : null,
      primaryPersonId: deal.primary_person_id ? String(deal.primary_person_id) : null,
    });
  }

  const bookingMeetingKeys = new Set<string>();
  const bookings = payload.bookings ?? [];
  for (let i = 0; i < bookings.length; i += 1) {
    const booking = bookings[i]!;
    if (booking.status === 'cancelled') continue;
    const ts = Date.parse(booking.slot_start_at);
    if (Number.isNaN(ts)) continue;
    const keyed: KeyedSignal = {
      key: `bkg:${i}`,
      signal: {
        actor_id: booking.host_owner_id?.trim() || null,
        kind: 'meeting',
        direction: 'meeting',
        occurred_at: new Date(ts).toISOString(),
      },
    };

    const pid = booking.person_id ? String(booking.person_id) : null;
    const cid = booking.company_id ? String(booking.company_id) : null;
    if (pid && personSignals.has(pid)) {
      personSignals.get(pid)!.push(keyed);
      bookingMeetingKeys.add(`${pid}|${ts}`);
      if (cid && cid !== personToCompany.get(pid) && companySignals.has(cid)) {
        companySignals.get(cid)!.push(keyed);
      }
    } else if (cid && companySignals.has(cid)) {
      companySignals.get(cid)!.push(keyed);
    }
  }

  const activities = payload.activities ?? [];
  for (let i = 0; i < activities.length; i += 1) {
    const act = activities[i]!;
    const ts = Date.parse(act.occurred_at);
    if (Number.isNaN(ts)) continue;
    const recId = String(act.record_id);
    if (
      act.object_slug === 'person' &&
      act.kind === 'meeting' &&
      bookingMeetingKeys.has(`${recId}|${ts}`) &&
      /^Booked\s/i.test(act.summary ?? '')
    ) {
      continue;
    }

    const keyed: KeyedSignal = {
      key: `act:${i}`,
      signal: {
        actor_id: resolveActivityActor(act),
        kind: act.kind,
        direction: inferActivityDirection(act),
        occurred_at: new Date(ts).toISOString(),
        thread_id: act.provider_thread_id ?? null,
      },
    };

    if (act.object_slug === 'person' && personSignals.has(recId)) {
      personSignals.get(recId)!.push(keyed);
    } else if (act.object_slug === 'company' && companySignals.has(recId)) {
      companySignals.get(recId)!.push(keyed);
    } else if (act.object_slug === 'deal' && dealDirectSignals.has(recId)) {
      dealDirectSignals.get(recId)!.push(keyed);
    }
  }

  for (const [personId, signals] of personSignals.entries()) {
    if (signals.length === 0) continue;
    const parentCompanyId = personToCompany.get(personId);
    if (parentCompanyId && companySignals.has(parentCompanyId)) {
      companySignals.get(parentCompanyId)!.push(...signals);
    }
  }

  const dealCommitteePeople = new Map<string, Set<string>>();
  const dealLinkedCompanies = new Map<string, Set<string>>();
  for (const link of payload.deal_links ?? []) {
    let dealId: string | null = null;
    let otherSlug: string | null = null;
    let otherId: string | null = null;
    if (link.source_object_slug === 'deal') {
      dealId = String(link.source_record_id);
      otherSlug = link.target_object_slug;
      otherId = String(link.target_record_id);
    } else if (link.target_object_slug === 'deal') {
      dealId = String(link.target_record_id);
      otherSlug = link.source_object_slug;
      otherId = String(link.source_record_id);
    }
    if (!dealId || !otherId || !dealMeta.has(dealId)) continue;
    if (otherSlug === 'person') {
      let set = dealCommitteePeople.get(dealId);
      if (!set) {
        set = new Set();
        dealCommitteePeople.set(dealId, set);
      }
      set.add(otherId);
    } else if (otherSlug === 'company') {
      let set = dealLinkedCompanies.get(dealId);
      if (!set) {
        set = new Set();
        dealLinkedCompanies.set(dealId, set);
      }
      set.add(otherId);
    }
  }

  const rows: RelationshipScoreUpsertInput[] = [];
  let peopleScored = 0;
  let companiesScored = 0;
  let dealsScored = 0;

  for (const [personId, signals] of personSignals.entries()) {
    if (filterTargets?.personIds && !filterTargets.personIds.has(personId)) continue;
    const computed = computeRelationshipScore(
      signals.map((s) => s.signal),
      nowMs,
    );
    rows.push({
      object_slug: 'person',
      record_id: personId,
      ...computed,
    });
    peopleScored += 1;
  }

  for (const [companyId, signals] of companySignals.entries()) {
    if (filterTargets?.companyIds && !filterTargets.companyIds.has(companyId)) continue;
    const dedup = new Map<string, InteractionSignal>();
    addUniqueSignals(dedup, signals);
    const computed = computeRelationshipScore([...dedup.values()], nowMs);
    rows.push({
      object_slug: 'company',
      record_id: companyId,
      ...computed,
    });
    companiesScored += 1;
  }

  for (const [dealId, meta] of dealMeta.entries()) {
    if (filterTargets?.dealIds && !filterTargets.dealIds.has(dealId)) continue;
    const combined = new Map<string, InteractionSignal>();
    addUniqueSignals(combined, dealDirectSignals.get(dealId) ?? []);
    if (meta.primaryPersonId && personSignals.has(meta.primaryPersonId)) {
      addUniqueSignals(combined, personSignals.get(meta.primaryPersonId)!);
    }
    for (const memberId of dealCommitteePeople.get(dealId) ?? []) {
      if (personSignals.has(memberId)) {
        addUniqueSignals(combined, personSignals.get(memberId)!);
      }
    }
    if (meta.companyId && companySignals.has(meta.companyId)) {
      addUniqueSignals(combined, companySignals.get(meta.companyId)!);
    }
    for (const linkedCompanyId of dealLinkedCompanies.get(dealId) ?? []) {
      if (companySignals.has(linkedCompanyId)) {
        addUniqueSignals(combined, companySignals.get(linkedCompanyId)!);
      }
    }
    const computed = computeRelationshipScore([...combined.values()], nowMs);
    rows.push({
      object_slug: 'deal',
      record_id: dealId,
      ...computed,
    });
    dealsScored += 1;
  }

  return { companiesScored, peopleScored, dealsScored, rows };
}

export async function recomputeOrgRelationshipScores(
  pool: Pool,
  v24: CrmV24Repository,
  ctx: ActorContext,
  opts: { nowMs?: number; limit?: number } = {},
): Promise<{
  companies_scored: number;
  people_scored: number;
  deals_scored: number;
  top_relationships: RelationshipScoreRow[];
}> {
  const nowMs = opts.nowMs ?? Date.now();
  const limit = Math.max(1, Math.min(opts.limit ?? 500, 2000));
  const activityLimit = Math.min(limit * 20, 10_000);
  const sinceIso = new Date(nowMs - LOOKBACK_DAYS * MS_PER_DAY).toISOString();

  const snapshotRes = await withOrgReadQuery<{ payload: OrgSnapshotPayload }>(
    pool,
    ctx.orgId,
    `SELECT jsonb_build_object(
       'companies', COALESCE((
         SELECT jsonb_agg(jsonb_build_object('id', c.id, 'owner_id', c.owner_id))
         FROM (
           SELECT id, owner_id
           FROM public.crm_companies
           WHERE org_id = $1 AND archived_at IS NULL
           ORDER BY updated_at DESC
           LIMIT $2
         ) c
       ), '[]'::jsonb),
       'people', COALESCE((
         SELECT jsonb_agg(jsonb_build_object('id', p.id, 'company_id', p.company_id, 'owner_id', p.owner_id))
         FROM (
           SELECT id, company_id, owner_id
           FROM public.crm_people
           WHERE org_id = $1 AND archived_at IS NULL
           ORDER BY updated_at DESC
           LIMIT $2
         ) p
       ), '[]'::jsonb),
       'deals', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'id', d.id,
           'company_id', d.company_id,
           'primary_person_id', d.primary_person_id,
           'owner_id', d.owner_id
         ))
         FROM (
           SELECT id, company_id, primary_person_id, owner_id
           FROM public.crm_deals
           WHERE org_id = $1 AND archived_at IS NULL
           ORDER BY updated_at DESC
           LIMIT $2
         ) d
       ), '[]'::jsonb),
       'deal_links', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'source_object_slug', l.source_object_slug,
           'source_record_id', l.source_record_id,
           'target_object_slug', l.target_object_slug,
           'target_record_id', l.target_record_id
         ))
         FROM (
           SELECT source_object_slug, source_record_id, target_object_slug, target_record_id
           FROM public.crm_record_links
           WHERE org_id = $1
             AND (
               (source_object_slug = 'deal' AND target_object_slug IN ('person', 'company'))
               OR (target_object_slug = 'deal' AND source_object_slug IN ('person', 'company'))
             )
           LIMIT $4
         ) l
       ), '[]'::jsonb),
       'activities', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'object_slug', a.object_slug,
           'record_id', a.record_id,
           'kind', a.kind,
           'summary', a.summary,
           'actor_kind', a.actor_kind,
           'actor_id', a.actor_id,
           'occurred_at', a.occurred_at,
           'direction', e.direction,
           'mailbox_owner_id', m.owner_id,
           'provider_thread_id', e.provider_thread_id
         ))
         FROM (
           SELECT id, org_id, object_slug, record_id, kind, summary, actor_kind, actor_id, occurred_at
           FROM public.crm_activities
           WHERE org_id = $1
             AND object_slug IN ('person', 'company', 'deal')
             AND COALESCE(visibility_level, 'workspace') <> 'private'
             AND occurred_at >= $3::timestamptz
           ORDER BY occurred_at DESC
           LIMIT $4
         ) a
         LEFT JOIN public.crm_mailbox_sync_events e ON e.org_id = a.org_id AND e.activity_id = a.id
         LEFT JOIN public.crm_mailboxes m ON m.org_id = e.org_id AND m.id = e.mailbox_id
       ), '[]'::jsonb),
       'bookings', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'person_id', b.person_id,
           'company_id', b.company_id,
           'host_owner_id', b.host_owner_id,
           'slot_start_at', b.slot_start_at,
           'status', b.status
         ))
         FROM (
           SELECT person_id, company_id, host_owner_id, slot_start_at, status
           FROM public.crm_bookings
           WHERE org_id = $1
             AND status <> 'cancelled'
             AND slot_start_at >= $3::timestamptz
           ORDER BY slot_start_at DESC
           LIMIT $4
         ) b
       ), '[]'::jsonb)
     ) AS payload`,
    [ctx.orgId, limit, sinceIso, activityLimit],
  );

  const payload: OrgSnapshotPayload = snapshotRes.rows[0]?.payload ?? {
    companies: [],
    people: [],
    deals: [],
    deal_links: [],
    activities: [],
    bookings: [],
  };

  const { companiesScored, peopleScored, dealsScored, rows } = buildRowsFromSnapshot(payload, nowMs);

  if (rows.length > 0) {
    await v24.upsertRelationshipScores(ctx, rows);
  }

  const topRelationships =
    rows.length > 0
      ? await v24.listRelationshipScores(ctx, { limit: Math.min(limit, 25) })
      : [];

  return {
    companies_scored: companiesScored,
    people_scored: peopleScored,
    deals_scored: dealsScored,
    top_relationships: topRelationships,
  };
}

export async function recomputeRelationshipScoresForRecords(
  pool: Pool,
  v24: CrmV24Repository,
  ctx: ActorContext,
  targets: {
    personIds?: readonly string[];
    companyIds?: readonly string[];
    dealIds?: readonly string[];
  },
  opts: { nowMs?: number } = {},
): Promise<{
  companies_scored: number;
  people_scored: number;
  deals_scored: number;
  upserted: number;
}> {
  const seedPersonIds = [...new Set((targets.personIds ?? []).filter(Boolean))];
  const seedCompanyIds = [...new Set((targets.companyIds ?? []).filter(Boolean))];
  const seedDealIds = [...new Set((targets.dealIds ?? []).filter(Boolean))];

  if (seedPersonIds.length === 0 && seedCompanyIds.length === 0 && seedDealIds.length === 0) {
    return { companies_scored: 0, people_scored: 0, deals_scored: 0, upserted: 0 };
  }

  const nowMs = opts.nowMs ?? Date.now();
  const sinceIso = new Date(nowMs - LOOKBACK_DAYS * MS_PER_DAY).toISOString();

  // Single 1-RTT SQL query expanding touched people -> parent companies -> linked deals ->
  // full deal buying committees and loading all activities/bookings needed for exact scoring.
  const snapshotRes = await withOrgReadQuery<{
    payload: OrgSnapshotPayload & {
      target_person_ids: string[];
      target_company_ids: string[];
      target_deal_ids: string[];
    };
  }>(
    pool,
    ctx.orgId,
    `WITH seed_people AS (
       SELECT id, company_id
       FROM public.crm_people
       WHERE org_id = $1 AND archived_at IS NULL AND id = ANY($2::uuid[])
     ),
     affected_companies AS (
       SELECT id FROM public.crm_companies
       WHERE org_id = $1 AND archived_at IS NULL AND (
         id = ANY($3::uuid[])
         OR id IN (SELECT company_id FROM seed_people WHERE company_id IS NOT NULL)
       )
     ),
     affected_deals AS (
       SELECT DISTINCT d.id, d.company_id, d.primary_person_id, d.owner_id
       FROM public.crm_deals d
       WHERE d.org_id = $1 AND d.archived_at IS NULL AND (
         d.id = ANY($4::uuid[])
         OR d.primary_person_id IN (SELECT id FROM seed_people)
         OR d.company_id IN (SELECT id FROM affected_companies)
         OR EXISTS (
           SELECT 1 FROM public.crm_record_links l
           WHERE l.org_id = $1
             AND (
               (l.source_object_slug = 'deal' AND l.source_record_id = d.id AND (
                 (l.target_object_slug = 'person' AND l.target_record_id IN (SELECT id FROM seed_people))
                 OR (l.target_object_slug = 'company' AND l.target_record_id IN (SELECT id FROM affected_companies))
               ))
               OR (l.target_object_slug = 'deal' AND l.target_record_id = d.id AND (
                 (l.source_object_slug = 'person' AND l.source_record_id IN (SELECT id FROM seed_people))
                 OR (l.source_object_slug = 'company' AND l.source_record_id IN (SELECT id FROM affected_companies))
               ))
             )
         )
       )
     ),
     deal_links AS (
       SELECT source_object_slug, source_record_id, target_object_slug, target_record_id
       FROM public.crm_record_links
       WHERE org_id = $1
         AND (
           (source_object_slug = 'deal' AND source_record_id IN (SELECT id FROM affected_deals) AND target_object_slug IN ('person', 'company'))
           OR (target_object_slug = 'deal' AND target_record_id IN (SELECT id FROM affected_deals) AND source_object_slug IN ('person', 'company'))
         )
     ),
     all_companies AS (
       SELECT DISTINCT c.id, c.owner_id
       FROM public.crm_companies c
       WHERE c.org_id = $1 AND c.archived_at IS NULL AND (
         c.id IN (SELECT id FROM affected_companies)
         OR c.id IN (SELECT company_id FROM affected_deals WHERE company_id IS NOT NULL)
         OR c.id IN (SELECT target_record_id FROM deal_links WHERE target_object_slug = 'company')
         OR c.id IN (SELECT source_record_id FROM deal_links WHERE source_object_slug = 'company')
       )
     ),
     all_people AS (
       SELECT DISTINCT p.id, p.company_id, p.owner_id
       FROM public.crm_people p
       WHERE p.org_id = $1 AND p.archived_at IS NULL AND (
         p.id IN (SELECT id FROM seed_people)
         OR p.company_id IN (SELECT id FROM all_companies)
         OR p.id IN (SELECT primary_person_id FROM affected_deals WHERE primary_person_id IS NOT NULL)
         OR p.id IN (SELECT target_record_id FROM deal_links WHERE target_object_slug = 'person')
         OR p.id IN (SELECT source_record_id FROM deal_links WHERE source_object_slug = 'person')
       )
     )
     SELECT jsonb_build_object(
       'target_person_ids', COALESCE((SELECT jsonb_agg(id) FROM seed_people), '[]'::jsonb),
       'target_company_ids', COALESCE((SELECT jsonb_agg(id) FROM affected_companies), '[]'::jsonb),
       'target_deal_ids', COALESCE((SELECT jsonb_agg(id) FROM affected_deals), '[]'::jsonb),
       'companies', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', id, 'owner_id', owner_id)) FROM all_companies), '[]'::jsonb),
       'people', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', id, 'company_id', company_id, 'owner_id', owner_id)) FROM all_people), '[]'::jsonb),
       'deals', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', id, 'company_id', company_id, 'primary_person_id', primary_person_id, 'owner_id', owner_id)) FROM affected_deals), '[]'::jsonb),
       'deal_links', COALESCE((SELECT jsonb_agg(jsonb_build_object(
         'source_object_slug', source_object_slug,
         'source_record_id', source_record_id,
         'target_object_slug', target_object_slug,
         'target_record_id', target_record_id
       )) FROM deal_links), '[]'::jsonb),
       'activities', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'object_slug', a.object_slug,
           'record_id', a.record_id,
           'kind', a.kind,
           'summary', a.summary,
           'actor_kind', a.actor_kind,
           'actor_id', a.actor_id,
           'occurred_at', a.occurred_at,
           'direction', e.direction,
           'mailbox_owner_id', m.owner_id,
           'provider_thread_id', e.provider_thread_id
         ))
         FROM public.crm_activities a
         LEFT JOIN public.crm_mailbox_sync_events e ON e.org_id = a.org_id AND e.activity_id = a.id
         LEFT JOIN public.crm_mailboxes m ON m.org_id = e.org_id AND m.id = e.mailbox_id
         WHERE a.org_id = $1
           AND COALESCE(a.visibility_level, 'workspace') <> 'private'
           AND a.occurred_at >= $5::timestamptz
           AND (
             (a.object_slug = 'person' AND a.record_id IN (SELECT id FROM all_people))
             OR (a.object_slug = 'company' AND a.record_id IN (SELECT id FROM all_companies))
             OR (a.object_slug = 'deal' AND a.record_id IN (SELECT id FROM affected_deals))
           )
       ), '[]'::jsonb),
       'bookings', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'person_id', b.person_id,
           'company_id', b.company_id,
           'host_owner_id', b.host_owner_id,
           'slot_start_at', b.slot_start_at,
           'status', b.status
         ))
         FROM public.crm_bookings b
         WHERE b.org_id = $1
           AND b.status <> 'cancelled'
           AND b.slot_start_at >= $5::timestamptz
           AND (
             b.person_id IN (SELECT id FROM all_people)
             OR b.company_id IN (SELECT id FROM all_companies)
           )
       ), '[]'::jsonb)
     ) AS payload`,
    [ctx.orgId, seedPersonIds, seedCompanyIds, seedDealIds, sinceIso],
  );

  const payload = snapshotRes.rows[0]?.payload;
  if (!payload) {
    return { companies_scored: 0, people_scored: 0, deals_scored: 0, upserted: 0 };
  }

  const targetPersonIds = new Set((payload.target_person_ids ?? []).map(String));
  const targetCompanyIds = new Set((payload.target_company_ids ?? []).map(String));
  const targetDealIds = new Set((payload.target_deal_ids ?? []).map(String));

  const { companiesScored, peopleScored, dealsScored, rows } = buildRowsFromSnapshot(
    payload,
    nowMs,
    {
      personIds: targetPersonIds,
      companyIds: targetCompanyIds,
      dealIds: targetDealIds,
    },
  );

  const upserted = rows.length > 0 ? await v24.upsertRelationshipScores(ctx, rows) : 0;

  return {
    companies_scored: companiesScored,
    people_scored: peopleScored,
    deals_scored: dealsScored,
    upserted,
  };
}
