import type { Pool } from 'pg';
import type { RelationshipTier } from '@archwayai/crm-contracts';
import {
  withOrgReadQuery,
  type ActorContext,
  type CrmV24Repository,
  type RelationshipScoreRow,
} from '@archwayai/crm-db';

export type InteractionDirection = 'inbound' | 'outbound' | 'meeting' | 'call' | 'other';
export type RelationshipTrend = 'rising' | 'steady' | 'cooling';

export interface InteractionSignal {
  actor_id: string | null;
  kind: string;
  direction: InteractionDirection;
  occurred_at: string;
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
  median_reply_hours: number | null;
  last_interaction_at: string | null;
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
    parsed.push({
      actorId: actor || null,
      category: normalizeCategory(item),
      timestampMs: ts,
      iso: new Date(ts).toISOString(),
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

  const byActor = new Map<string, ParsedSignal[]>();

  for (const s of parsed) {
    if (s.category === 'outbound') emailsSent += 1;
    else if (s.category === 'inbound') emailsReceived += 1;
    else if (s.category === 'meeting') meetingsCount += 1;
    else if (s.category === 'call') callsCount += 1;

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
    median_reply_hours: computeMedianReplyHours(parsed),
    last_interaction_at: lastInteractionIso,
    strongest_actor_id: strongest?.actor_id ?? null,
    strongest_actor_score: strongest?.score ?? 0,
    team_connections: rankedConnections,
    trend: computeTrend(parsed, nowMs),
  };
}

interface OrgSnapshotPayload {
  companies: Array<{ id: string; owner_id: string | null }>;
  people: Array<{ id: string; company_id: string | null; owner_id: string | null }>;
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
  }>;
  bookings: Array<{
    person_id: string | null;
    company_id: string | null;
    host_owner_id: string | null;
    slot_start_at: string;
    status: string | null;
  }>;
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

export async function recomputeOrgRelationshipScores(
  pool: Pool,
  v24: CrmV24Repository,
  ctx: ActorContext,
  opts: { nowMs?: number; limit?: number } = {},
): Promise<{
  companies_scored: number;
  people_scored: number;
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
           'mailbox_owner_id', m.owner_id
         ))
         FROM (
           SELECT id, org_id, object_slug, record_id, kind, summary, actor_kind, actor_id, occurred_at
           FROM public.crm_activities
           WHERE org_id = $1
             AND object_slug IN ('person', 'company')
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

  const payload = snapshotRes.rows[0]?.payload ?? {
    companies: [],
    people: [],
    activities: [],
    bookings: [],
  };

  const personSignals = new Map<string, InteractionSignal[]>();
  const companySignals = new Map<string, InteractionSignal[]>();
  const personToCompany = new Map<string, string>();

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

  const bookingMeetingKeys = new Set<string>();
  for (const booking of payload.bookings ?? []) {
    if (booking.status === 'cancelled') continue;
    const ts = Date.parse(booking.slot_start_at);
    if (Number.isNaN(ts)) continue;
    const signal: InteractionSignal = {
      actor_id: booking.host_owner_id?.trim() || null,
      kind: 'meeting',
      direction: 'meeting',
      occurred_at: new Date(ts).toISOString(),
    };

    const pid = booking.person_id ? String(booking.person_id) : null;
    const cid = booking.company_id ? String(booking.company_id) : null;
    if (pid && personSignals.has(pid)) {
      personSignals.get(pid)!.push(signal);
      bookingMeetingKeys.add(`${pid}|${ts}`);
      if (cid && cid !== personToCompany.get(pid) && companySignals.has(cid)) {
        companySignals.get(cid)!.push(signal);
      }
    } else if (cid && companySignals.has(cid)) {
      companySignals.get(cid)!.push(signal);
    }
  }

  for (const act of payload.activities ?? []) {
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

    const signal: InteractionSignal = {
      actor_id: resolveActivityActor(act),
      kind: act.kind,
      direction: inferActivityDirection(act),
      occurred_at: new Date(ts).toISOString(),
    };

    if (act.object_slug === 'person' && personSignals.has(recId)) {
      personSignals.get(recId)!.push(signal);
    } else if (act.object_slug === 'company' && companySignals.has(recId)) {
      companySignals.get(recId)!.push(signal);
    }
  }

  for (const [personId, signals] of personSignals.entries()) {
    if (signals.length === 0) continue;
    const parentCompanyId = personToCompany.get(personId);
    if (parentCompanyId && companySignals.has(parentCompanyId)) {
      companySignals.get(parentCompanyId)!.push(...signals);
    }
  }

  const rowsToUpsert: Array<Omit<RelationshipScoreRow, 'id' | 'computed_at'>> = [];

  for (const [personId, signals] of personSignals.entries()) {
    const computed = computeRelationshipScore(signals, nowMs);
    rowsToUpsert.push({
      object_slug: 'person',
      record_id: personId,
      ...computed,
    });
  }

  for (const [companyId, signals] of companySignals.entries()) {
    const computed = computeRelationshipScore(signals, nowMs);
    rowsToUpsert.push({
      object_slug: 'company',
      record_id: companyId,
      ...computed,
    });
  }

  if (rowsToUpsert.length > 0) {
    await v24.upsertRelationshipScores(ctx, rowsToUpsert);
  }

  const topRelationships =
    rowsToUpsert.length > 0
      ? await v24.listRelationshipScores(ctx, { limit: Math.min(limit, 25) })
      : [];

  return {
    companies_scored: companySignals.size,
    people_scored: personSignals.size,
    top_relationships: topRelationships,
  };
}
