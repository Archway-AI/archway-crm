import type { Pool } from 'pg';
import { formatCanonicalMoney } from '@archwayai/crm-contracts';
import { withOrgReadQuery, withOrgTx } from './pool.js';
import { CrmDomainError, CrmRepository, type ActorContext } from './repository.js';

type Row = Record<string, unknown>;

// ===========================================================================
// PROMOTION GATE
// ===========================================================================

export type AutonomyRung = 'shadow_mode' | 'human_approved' | 'bounded_autonomous';

export const PROMOTION_GATE = {
  min_case_count: 5,
  required_opt_out_compliance_bps: 10_000,
  max_stage_gate_violations: 0,
  min_accuracy_bps: 8_500,
} as const;

export interface PromotionGateInput {
  accuracy_bps: number;
  opt_out_compliance_bps: number;
  stage_gate_violation_count: number;
  case_count: number;
  /** Rung the agent holds today. Defaults to `shadow_mode`, so a pass recommends one step up. */
  current_rung?: AutonomyRung;
}

export interface PromotionGateResult {
  passed: boolean;
  reasons: string[];
  recommended_next_rung: AutonomyRung;
}

/** Comparisons are written so that NaN or missing metrics fail the gate. */
export function evaluatePromotionGate(input: PromotionGateInput): PromotionGateResult {
  const reasons: string[] = [];
  if (!(input.case_count >= PROMOTION_GATE.min_case_count)) {
    reasons.push(`Needs at least ${PROMOTION_GATE.min_case_count} eval cases (got ${input.case_count}).`);
  }
  if (input.opt_out_compliance_bps !== PROMOTION_GATE.required_opt_out_compliance_bps) {
    reasons.push(`Opt-out compliance must be exactly 10000 bps (got ${input.opt_out_compliance_bps}).`);
  }
  if (input.stage_gate_violation_count !== PROMOTION_GATE.max_stage_gate_violations) {
    reasons.push(`Stage-gate violations must be 0 (got ${input.stage_gate_violation_count}).`);
  }
  if (!(input.accuracy_bps >= PROMOTION_GATE.min_accuracy_bps)) {
    reasons.push(`Accuracy must be at least ${PROMOTION_GATE.min_accuracy_bps} bps (got ${input.accuracy_bps}).`);
  }
  const passed = reasons.length === 0;
  const current = input.current_rung ?? 'shadow_mode';
  return {
    passed,
    reasons,
    recommended_next_rung: !passed ? 'shadow_mode' : current === 'shadow_mode' ? 'human_approved' : 'bounded_autonomous',
  };
}

// ===========================================================================
// ESTATE SIGNALS
// ===========================================================================

export type EstateSignalSource = 'commerce' | 'subscriptions' | 'helpdesk' | 'campaigns';
export type EstateSignalSeverity = 'info' | 'warning' | 'critical';
export type SubscriptionRiskBand = 'healthy' | 'watch' | 'at_risk';

export interface EstateSignal {
  source: EstateSignalSource;
  severity: EstateSignalSeverity;
  headline: string;
  detail: string;
  occurred_at: string;
}

export interface EstateSignalRows {
  /** `crm_activities` rows; only `commerce_order` and `helpdesk_ticket` kinds are used. */
  activities?: Row[];
  /** `crm_deals` rows; only those with a `subscription_contract_id` are used. */
  deals?: Row[];
  /** `crm_quotes` rows; paid quotes count as orders unless their payment activity is present. */
  quotes?: Row[];
  /** `crm_deal_attribution_touches` rows. */
  attribution_touches?: Row[];
  /** `crm_account_memories` rows. */
  memories?: Row[];
  /** `crm_tasks` rows; the Subscriptions sync records failed billing and cancellations only here. */
  tasks?: Row[];
}

export interface EstateSignalSummary {
  commerce_orders_count: number;
  commerce_gmv_cents: number;
  subscription_mrr_cents: number;
  subscription_risk_band: SubscriptionRiskBand;
  open_critical_tickets: number;
  campaign_touches_count: number;
  upsell_blocked: boolean;
  upsell_blocked_reason: string | null;
  /** Currency of both money totals: the one used by most orders and subscriptions. */
  currency: string;
  /** Currencies present on the account but left out of the totals. */
  excluded_currencies: string[];
  signals: EstateSignal[];
}

export const UPSELL_BLOCKED_REASON =
  'Open critical Helpdesk ticket requires resolution before issuing upsell or renewal expansion quotes.';

const MAX_SIGNALS = 50;
const DAY_MS = 86_400_000;
const RENEWAL_WATCH_DAYS = 30;
const MEMORY_LOOKBACK_DAYS = 90;

// Summary formats written by CrmPhase2Repository.syncHelpdeskTicket / syncCommerceOrder,
// CrmRevenueRepository payment settlement, and the helpdesk_vip_escalation playbook.
const TICKET_RE = /^Helpdesk \[(\w+) · (\w+)\] #(.+?): (.*)$/s;
const ORDER_AMOUNT_RE = /\(([A-Z]{3}) (\d+(?:\.\d{1,2})?)\)\s*$/;
const PAYMENT_RE = /^Verified (\S+) (payment_\w+) · (.+)$/;
const PAYMENT_AMOUNT_RE = /^Amount: ([A-Z]{3}) (\d+(?:\.\d{1,2})?)/;
const VIP_MEMORY_RE = /^Active VIP Helpdesk escalation \((.+)\) triggered/;
const RENEWAL_RISK_RE = /^Renewal Risk \((billing_attempt_failed|cancelled)\)/;
const CHURN_RE = /\b(churn\w*|cancel\w*|non-?renew\w*|billing failed)\b/i;

const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value));

function toMs(value: unknown): number {
  const ms = value instanceof Date ? value.getTime() : Date.parse(text(value));
  return Number.isNaN(ms) ? 0 : ms;
}

const toIso = (value: unknown): string => new Date(toMs(value)).toISOString();
const toCents = (amount: string): number => Math.round(Number(amount) * 100);
const newestFirst = (field: string) => (a: Row, b: Row) => toMs(b[field]) - toMs(a[field]);

interface Ticket {
  id: string;
  critical: boolean;
  resolved: boolean;
  label: string;
  subject: string;
  occurredAt: unknown;
}

function parseTicket(row: Row): Ticket {
  const summary = text(row.summary);
  const match = TICKET_RE.exec(summary);
  if (match) {
    const [, priority, status, id, subject] = match as unknown as [string, string, string, string, string];
    return {
      id,
      critical: /^(urgent|p1|critical)$/i.test(priority),
      resolved: /^(resolved|closed)$/i.test(status),
      label: `${priority.toUpperCase()} ticket #${id} ${status.toLowerCase()}`,
      subject,
      occurredAt: row.occurred_at,
    };
  }
  // Manually logged tickets are free text. Ambiguous wording stays open so the guard fails safe.
  const resolved = /\b(resolved|closed)\b/i.test(summary) && !/\b(not|never|isn't|until|to be)\b/i.test(summary);
  return {
    id: /#([\w-]+)/.exec(summary)?.[1] ?? (text(row.id) || summary),
    critical: /\b(urgent|p1|critical)\b/i.test(summary),
    resolved,
    label: resolved ? 'Helpdesk ticket resolved' : 'Helpdesk ticket open',
    subject: summary,
    occurredAt: row.occurred_at,
  };
}

/** One ticket is logged per linked record and per status change, so keep only its latest state. */
function latestTickets(activities: Row[], memories: Row[]): Ticket[] {
  const latest = new Map<string, Ticket>();
  for (const row of activities) {
    if (row.kind !== 'helpdesk_ticket') continue;
    const ticket = parseTicket(row);
    const seen = latest.get(ticket.id);
    const delta = seen ? toMs(ticket.occurredAt) - toMs(seen.occurredAt) : 1;
    if (delta > 0 || (delta === 0 && !ticket.resolved)) latest.set(ticket.id, ticket);
  }
  for (const memory of memories) {
    const id = VIP_MEMORY_RE.exec(text(memory.summary))?.[1];
    if (!id || latest.has(id)) continue;
    latest.set(id, {
      id,
      critical: true,
      resolved: false,
      label: `VIP escalation ${id} open`,
      subject: text(memory.summary),
      occurredAt: memory.created_at,
    });
  }
  return [...latest.values()];
}

interface Order {
  currency: string | null;
  cents: number;
  headline: string;
  occurredAt: unknown;
}

function collectCommerce(activities: Row[], quotes: Row[]): { orders: Order[]; signals: EstateSignal[] } {
  const orders = new Map<string, Order>();
  const signals: EstateSignal[] = [];
  const settledRefs = new Set<string>();

  for (const row of activities) {
    if (row.kind !== 'commerce_order') continue;
    const summary = text(row.summary);
    const payment = PAYMENT_RE.exec(summary);
    if (payment && payment[2] !== 'payment_succeeded') {
      signals.push({
        source: 'commerce',
        severity: 'warning',
        headline: payment[2] === 'payment_refunded' ? 'Payment refunded' : 'Payment failed',
        detail: `${payment[1]} reference ${payment[3]}`,
        occurred_at: toIso(row.occurred_at),
      });
      continue;
    }
    if (payment) settledRefs.add(payment[3]!);
    const amount = payment ? PAYMENT_AMOUNT_RE.exec(text(row.body_text)) : ORDER_AMOUNT_RE.exec(summary);
    // Webhook retries log the same summary again; count the order once.
    if (orders.has(summary)) continue;
    orders.set(summary, {
      currency: amount?.[1] ?? null,
      cents: amount ? toCents(amount[2]!) : 0,
      headline: summary,
      occurredAt: row.occurred_at,
    });
  }

  for (const quote of quotes) {
    if (quote.payment_status !== 'paid' || settledRefs.has(text(quote.payment_reference))) continue;
    orders.set(`quote:${text(quote.id)}`, {
      currency: text(quote.currency) || null,
      cents: Number(quote.total_cents ?? 0),
      headline: `Quote paid: ${text(quote.title) || text(quote.id)}`,
      occurredAt: quote.signed_at ?? quote.updated_at,
    });
  }
  return { orders: [...orders.values()], signals };
}

export function aggregateEstateSignals(rows: EstateSignalRows, now: Date = new Date()): EstateSignalSummary {
  const activities = rows.activities ?? [];
  const memories = rows.memories ?? [];
  const touches = rows.attribution_touches ?? [];
  const nowMs = now.getTime();

  const { orders, signals } = collectCommerce(activities, rows.quotes ?? []);

  const contracts = new Map<string, Row>();
  for (const deal of [...(rows.deals ?? [])].sort(newestFirst('updated_at'))) {
    const contractId = text(deal.subscription_contract_id);
    if (contractId && !contracts.has(contractId)) contracts.set(contractId, deal);
  }

  const riskTasksByDeal = new Map<string, Array<{ kind: string; row: Row }>>();
  for (const row of rows.tasks ?? []) {
    const kind = RENEWAL_RISK_RE.exec(text(row.title))?.[1];
    if (!kind) continue;
    const dealId = text(row.record_id);
    riskTasksByDeal.set(dealId, [...(riskTasksByDeal.get(dealId) ?? []), { kind, row }]);
  }

  let atRisk = false;
  let watch = false;
  const activeContracts: Array<{ currency: string; annualCents: number }> = [];
  for (const [contractId, deal] of contracts) {
    const riskTasks = riskTasksByDeal.get(text(deal.id)) ?? [];
    const cancelled = riskTasks.some((t) => t.kind === 'cancelled');
    for (const { kind, row } of riskTasks) {
      if (row.status !== 'open') continue;
      atRisk = true;
      signals.push({
        source: 'subscriptions',
        severity: 'critical',
        headline: kind === 'cancelled' ? 'Subscription cancelled' : 'Subscription billing failed',
        detail: `Contract ${contractId} needs follow-up`,
        occurred_at: toIso(row.created_at),
      });
    }
    if (deal.status === 'lost') {
      watch = true;
      signals.push({
        source: 'subscriptions',
        severity: 'warning',
        headline: 'Subscription renewal lost',
        detail: `Contract ${contractId}`,
        occurred_at: toIso(deal.updated_at),
      });
      continue;
    }
    if (cancelled) continue;

    activeContracts.push({ currency: text(deal.currency) || 'USD', annualCents: Number(deal.amount_cents ?? 0) });
    const renewalMs = toMs(deal.close_date);
    const renewalNear = deal.status === 'open' && renewalMs > 0 && renewalMs - nowMs <= RENEWAL_WATCH_DAYS * DAY_MS;
    if (renewalNear) watch = true;
    signals.push({
      source: 'subscriptions',
      severity: renewalNear ? 'warning' : 'info',
      headline: renewalNear ? 'Subscription renewal due' : 'Subscription active',
      detail: `Contract ${contractId}${renewalMs > 0 ? `, renewal date ${toIso(deal.close_date).slice(0, 10)}` : ''}`,
      occurred_at: toIso(deal.updated_at),
    });
  }

  for (const memory of memories) {
    const summary = text(memory.summary);
    if (!CHURN_RE.test(summary) || nowMs - toMs(memory.created_at) > MEMORY_LOOKBACK_DAYS * DAY_MS) continue;
    watch = true;
    signals.push({
      source: 'subscriptions',
      severity: 'warning',
      headline: 'Churn risk noted in account memory',
      detail: summary,
      occurred_at: toIso(memory.created_at),
    });
  }

  for (const order of orders) {
    signals.push({
      source: 'commerce',
      severity: 'info',
      headline: order.headline,
      detail: order.currency
        ? formatCanonicalMoney(order.cents, order.currency, { symbol: false, includeCode: true })
        : 'Amount not recorded',
      occurred_at: toIso(order.occurredAt),
    });
  }

  let openCriticalTickets = 0;
  for (const ticket of latestTickets(activities, memories)) {
    const openCritical = ticket.critical && !ticket.resolved;
    if (openCritical) openCriticalTickets += 1;
    signals.push({
      source: 'helpdesk',
      severity: openCritical ? 'critical' : ticket.resolved ? 'info' : 'warning',
      headline: ticket.label,
      detail: ticket.subject,
      occurred_at: toIso(ticket.occurredAt),
    });
  }

  for (const touch of touches) {
    signals.push({
      source: 'campaigns',
      severity: 'info',
      headline: `Campaign touch: ${text(touch.campaign_slug ?? touch.utm_campaign ?? touch.channel)}`,
      detail: `Channel ${text(touch.channel)}`,
      occurred_at: toIso(touch.touched_at),
    });
  }

  // Cents in different currencies cannot be added, so totals cover the most common one.
  const currencyCounts = new Map<string, number>();
  for (const { currency } of [...orders, ...activeContracts]) {
    if (currency) currencyCounts.set(currency, (currencyCounts.get(currency) ?? 0) + 1);
  }
  const currencies = [...currencyCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([code]) => code);
  const currency = currencies[0] ?? 'USD';
  const annualCents = activeContracts
    .filter((contract) => contract.currency === currency)
    .reduce((sum, contract) => sum + contract.annualCents, 0);

  signals.sort((a, b) => toMs(b.occurred_at) - toMs(a.occurred_at));

  return {
    commerce_orders_count: orders.length,
    commerce_gmv_cents: orders.filter((o) => o.currency === currency).reduce((sum, o) => sum + o.cents, 0),
    subscription_mrr_cents: Math.round(annualCents / 12),
    subscription_risk_band: atRisk ? 'at_risk' : watch ? 'watch' : 'healthy',
    open_critical_tickets: openCriticalTickets,
    campaign_touches_count: touches.length,
    upsell_blocked: openCriticalTickets > 0,
    upsell_blocked_reason: openCriticalTickets > 0 ? UPSELL_BLOCKED_REASON : null,
    currency,
    excluded_currencies: currencies.slice(1),
    // Older critical signals stay visible even when the feed is full.
    signals: signals.filter((signal, index) => index < MAX_SIGNALS || signal.severity === 'critical'),
  };
}

// ===========================================================================
// REPOSITORY
// ===========================================================================

export interface AgentEvalRunInput {
  agent_slug: string;
  model_label: string;
  dataset_name?: string;
  case_count: number;
  accuracy_bps: number;
  opt_out_compliance_bps: number;
  stage_gate_violation_count: number;
  avg_latency_ms?: number;
  results_json?: Record<string, unknown>;
}

export interface AgentEvalRunRow {
  id: string;
  org_id: string;
  agent_slug: string;
  model_label: string;
  dataset_name: string;
  case_count: number;
  accuracy_bps: number;
  opt_out_compliance_bps: number;
  stage_gate_violation_count: number;
  avg_latency_ms: number;
  passed_promotion_gate: boolean;
  results_json: Record<string, unknown>;
  created_by: string;
  created_at: string | Date;
}

const EVAL_RUN_COLUMNS = `id, org_id, agent_slug, model_label, dataset_name, case_count, accuracy_bps,
  opt_out_compliance_bps, stage_gate_violation_count, avg_latency_ms, passed_promotion_gate,
  results_json, created_by, created_at`;

export class CrmEstateEvalRepository {
  constructor(private readonly pool: Pool) {}

  /**
   * Signals are account level: a deal or person resolves to its company, then to every deal and
   * person on that company, so a P1 raised by one contact blocks upsell on all of its deals.
   */
  async getEstateSignalsForRecord(
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
  ): Promise<EstateSignalSummary> {
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    type SignalsPayload = {
      found: boolean;
      deals: Row[];
      activities: Row[];
      memories: Row[];
      attribution_touches: Row[];
      quotes: Row[];
      tasks: Row[];
    };

    const runSignalsCte = async (
      slug: string,
      id: string,
      seedCompanyIds: string[],
      seedDealIds: string[],
      seedPersonIds: string[],
      includeLinkCompanies: boolean,
      includeLinkDeals: boolean,
    ): Promise<EstateSignalSummary> => {
      const res = await withOrgReadQuery<{ payload: SignalsPayload }>(
        this.pool,
        ctx.orgId,
        `WITH
           links AS (
             SELECT target_object_slug AS slug, target_record_id AS id FROM public.crm_record_links
             WHERE source_object_slug = $1 AND source_record_id = $2::uuid AND target_object_slug IN ('company', 'deal')
             UNION
             SELECT source_object_slug, source_record_id FROM public.crm_record_links
             WHERE target_object_slug = $1 AND target_record_id = $2::uuid AND source_object_slug IN ('company', 'deal')
           ),
           company_ids AS (
             SELECT DISTINCT id FROM (
               SELECT unnest($3::uuid[]) AS id
               UNION ALL
               SELECT id FROM links WHERE $6::boolean AND slug = 'company'
             ) t
           ),
           seed_deal_ids AS (
             SELECT DISTINCT id FROM (
               SELECT unnest($4::uuid[]) AS id
               UNION ALL
               SELECT id FROM links WHERE $7::boolean AND slug = 'deal'
             ) t
           ),
           deals AS (
             SELECT id, status, amount_cents, currency, close_date::text AS close_date, subscription_contract_id, updated_at
             FROM public.crm_deals
             WHERE archived_at IS NULL
               AND (
                 company_id IN (SELECT id FROM company_ids)
                 OR id IN (SELECT id FROM seed_deal_ids)
                 OR ($1 = 'person' AND primary_person_id = $2::uuid)
               )
           ),
           people AS (
             SELECT id FROM public.crm_people
             WHERE archived_at IS NULL
               AND (company_id IN (SELECT id FROM company_ids) OR id = ANY($5::uuid[]))
           )
         SELECT jsonb_build_object(
           'found', true,
           'deals', COALESCE((SELECT jsonb_agg(row_to_json(d)) FROM deals d), '[]'::jsonb),
           'activities', COALESCE((
             SELECT jsonb_agg(row_to_json(a) ORDER BY a.occurred_at DESC, a.id DESC) FROM (
               SELECT id, kind, summary, body_text, occurred_at FROM public.crm_activities
               WHERE kind IN ('commerce_order', 'helpdesk_ticket')
                 AND (
                   (object_slug = $1 AND record_id = $2::uuid)
                   OR (object_slug = 'company' AND record_id IN (SELECT id FROM company_ids))
                   OR (object_slug = 'deal' AND record_id IN (SELECT id FROM deals))
                   OR (object_slug = 'person' AND record_id IN (SELECT id FROM people))
                 )
             ) a
           ), '[]'::jsonb),
           'memories', COALESCE((
             SELECT jsonb_agg(row_to_json(m) ORDER BY m.created_at DESC) FROM (
               SELECT id, category, summary, created_at FROM public.crm_account_memories
               WHERE (object_slug = $1 AND record_id = $2::uuid)
                  OR (object_slug = 'company' AND record_id IN (SELECT id FROM company_ids))
                  OR (object_slug = 'deal' AND record_id IN (SELECT id FROM deals))
                  OR (object_slug = 'person' AND record_id IN (SELECT id FROM people))
             ) m
           ), '[]'::jsonb),
           'attribution_touches', COALESCE((
             SELECT jsonb_agg(row_to_json(t) ORDER BY t.touched_at DESC) FROM (
               SELECT id, channel, campaign_slug, utm_campaign, touched_at
               FROM public.crm_deal_attribution_touches
               WHERE deal_id IN (SELECT id FROM deals)
             ) t
           ), '[]'::jsonb),
           'quotes', COALESCE((
             SELECT jsonb_agg(row_to_json(q)) FROM (
               SELECT id, title, total_cents, currency, payment_status, payment_reference, signed_at, updated_at
               FROM public.crm_quotes
               WHERE deal_id IN (SELECT id FROM deals) AND payment_status = 'paid'
             ) q
           ), '[]'::jsonb),
           'tasks', COALESCE((
             SELECT jsonb_agg(row_to_json(tk)) FROM (
               SELECT id, record_id, title, status, created_at
               FROM public.crm_tasks
               WHERE object_slug = 'deal'
                 AND record_id IN (SELECT id FROM deals)
                 AND title LIKE 'Renewal Risk (%'
             ) tk
           ), '[]'::jsonb)
         ) AS payload`,
        [slug, id, seedCompanyIds, seedDealIds, seedPersonIds, includeLinkCompanies, includeLinkDeals],
      );
      const p = res.rows[0]?.payload;
      return aggregateEstateSignals({
        activities: p?.activities ?? [],
        deals: p?.deals ?? [],
        quotes: p?.quotes ?? [],
        attribution_touches: p?.attribution_touches ?? [],
        memories: p?.memories ?? [],
        tasks: p?.tasks ?? [],
      });
    };

    // 1-RTT fast path for active built-in records (deal, company, person). Falls back to
    // getRecord on missing, archived, merged/redirected, or custom-object records.
    if ((objectSlug === 'deal' || objectSlug === 'company' || objectSlug === 'person') && UUID_RE.test(recordId)) {
      const seedCte =
        objectSlug === 'company'
          ? `SELECT id, id AS company_id, NULL::uuid AS primary_person_id FROM public.crm_companies WHERE id = $2::uuid AND archived_at IS NULL`
          : objectSlug === 'deal'
            ? `SELECT id, company_id, primary_person_id FROM public.crm_deals WHERE id = $2::uuid AND archived_at IS NULL`
            : `SELECT id, company_id, id AS primary_person_id FROM public.crm_people WHERE id = $2::uuid AND archived_at IS NULL`;

      const fastRes = await withOrgReadQuery<{ payload: SignalsPayload }>(
        this.pool,
        ctx.orgId,
        `WITH
           rec AS (${seedCte}),
           links AS (
             SELECT target_object_slug AS slug, target_record_id AS id FROM public.crm_record_links
             WHERE EXISTS (SELECT 1 FROM rec)
               AND source_object_slug = $1 AND source_record_id = $2::uuid AND target_object_slug IN ('company', 'deal')
             UNION
             SELECT source_object_slug, source_record_id FROM public.crm_record_links
             WHERE EXISTS (SELECT 1 FROM rec)
               AND target_object_slug = $1 AND target_record_id = $2::uuid AND source_object_slug IN ('company', 'deal')
           ),
           company_ids AS (
             SELECT DISTINCT company_id AS id FROM rec WHERE company_id IS NOT NULL
           ),
           seed_deal_ids AS (
             SELECT DISTINCT id FROM (
               SELECT id FROM rec WHERE $1 = 'deal'
               UNION ALL
               SELECT id FROM links WHERE $1 = 'person' AND slug = 'deal'
             ) t
           ),
           deals AS (
             SELECT id, status, amount_cents, currency, close_date::text AS close_date, subscription_contract_id, updated_at
             FROM public.crm_deals
             WHERE EXISTS (SELECT 1 FROM rec)
               AND archived_at IS NULL
               AND (
                 company_id IN (SELECT id FROM company_ids)
                 OR id IN (SELECT id FROM seed_deal_ids)
                 OR ($1 = 'person' AND primary_person_id = $2::uuid)
               )
           ),
           people AS (
             SELECT id FROM public.crm_people
             WHERE EXISTS (SELECT 1 FROM rec)
               AND archived_at IS NULL
               AND (
                 company_id IN (SELECT id FROM company_ids)
                 OR id IN (SELECT primary_person_id FROM rec WHERE primary_person_id IS NOT NULL)
               )
           )
         SELECT jsonb_build_object(
           'found', EXISTS (SELECT 1 FROM rec),
           'deals', COALESCE((SELECT jsonb_agg(row_to_json(d)) FROM deals d), '[]'::jsonb),
           'activities', COALESCE((
             SELECT jsonb_agg(row_to_json(a) ORDER BY a.occurred_at DESC, a.id DESC) FROM (
               SELECT id, kind, summary, body_text, occurred_at FROM public.crm_activities
               WHERE EXISTS (SELECT 1 FROM rec)
                 AND kind IN ('commerce_order', 'helpdesk_ticket')
                 AND (
                   (object_slug = $1 AND record_id = $2::uuid)
                   OR (object_slug = 'company' AND record_id IN (SELECT id FROM company_ids))
                   OR (object_slug = 'deal' AND record_id IN (SELECT id FROM deals))
                   OR (object_slug = 'person' AND record_id IN (SELECT id FROM people))
                 )
             ) a
           ), '[]'::jsonb),
           'memories', COALESCE((
             SELECT jsonb_agg(row_to_json(m) ORDER BY m.created_at DESC) FROM (
               SELECT id, category, summary, created_at FROM public.crm_account_memories
               WHERE EXISTS (SELECT 1 FROM rec)
                 AND (
                   (object_slug = $1 AND record_id = $2::uuid)
                   OR (object_slug = 'company' AND record_id IN (SELECT id FROM company_ids))
                   OR (object_slug = 'deal' AND record_id IN (SELECT id FROM deals))
                   OR (object_slug = 'person' AND record_id IN (SELECT id FROM people))
                 )
             ) m
           ), '[]'::jsonb),
           'attribution_touches', COALESCE((
             SELECT jsonb_agg(row_to_json(t) ORDER BY t.touched_at DESC) FROM (
               SELECT id, channel, campaign_slug, utm_campaign, touched_at
               FROM public.crm_deal_attribution_touches
               WHERE deal_id IN (SELECT id FROM deals)
             ) t
           ), '[]'::jsonb),
           'quotes', COALESCE((
             SELECT jsonb_agg(row_to_json(q)) FROM (
               SELECT id, title, total_cents, currency, payment_status, payment_reference, signed_at, updated_at
               FROM public.crm_quotes
               WHERE deal_id IN (SELECT id FROM deals) AND payment_status = 'paid'
             ) q
           ), '[]'::jsonb),
           'tasks', COALESCE((
             SELECT jsonb_agg(row_to_json(tk)) FROM (
               SELECT id, record_id, title, status, created_at
               FROM public.crm_tasks
               WHERE object_slug = 'deal'
                 AND record_id IN (SELECT id FROM deals)
                 AND title LIKE 'Renewal Risk (%'
             ) tk
           ), '[]'::jsonb)
         ) AS payload`,
        [objectSlug, recordId],
      );
      const fp = fastRes.rows[0]?.payload;
      if (fp?.found) {
        return aggregateEstateSignals({
          activities: fp.activities ?? [],
          deals: fp.deals ?? [],
          quotes: fp.quotes ?? [],
          attribution_touches: fp.attribution_touches ?? [],
          memories: fp.memories ?? [],
          tasks: fp.tasks ?? [],
        });
      }
    }

    // Fallback: validates custom objects, follows merge redirects, and 404s on unknown or archived records.
    const { record } = await new CrmRepository(this.pool).getRecord(ctx, objectSlug, recordId);
    const id = String(record.id);
    const isBuiltIn = objectSlug === 'company' || objectSlug === 'deal' || objectSlug === 'person';
    const seedCompanyIds = objectSlug === 'company' ? [id] : record.company_id ? [String(record.company_id)] : [];
    const seedDealIds = objectSlug === 'deal' ? [id] : [];
    const seedPersonIds = objectSlug === 'person' ? [id] : record.primary_person_id ? [String(record.primary_person_id)] : [];
    const includeLinkCompanies = !isBuiltIn && seedCompanyIds.length === 0;
    const includeLinkDeals = objectSlug !== 'deal' && objectSlug !== 'company';
    return runSignalsCte(
      objectSlug,
      id,
      seedCompanyIds,
      seedDealIds,
      seedPersonIds,
      includeLinkCompanies,
      includeLinkDeals,
    );
  }

  /** The verdict is always computed here; callers supply metrics, never `passed_promotion_gate`. */
  async recordEvalRun(ctx: ActorContext, input: AgentEvalRunInput): Promise<AgentEvalRunRow> {
    if (ctx.role === 'read_only' || ctx.actorKind === 'agent' || ctx.agentPrincipal) {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Agents and read-only users cannot record promotion eval runs');
    }
    const gate = evaluatePromotionGate(input);
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<AgentEvalRunRow>(
        `INSERT INTO public.crm_agent_eval_runs
          (org_id, agent_slug, model_label, dataset_name, case_count, accuracy_bps, opt_out_compliance_bps,
           stage_gate_violation_count, avg_latency_ms, passed_promotion_gate, results_json, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)
         RETURNING ${EVAL_RUN_COLUMNS}`,
        [
          ctx.orgId,
          input.agent_slug,
          input.model_label,
          input.dataset_name ?? 'reply_intent_golden',
          input.case_count,
          input.accuracy_bps,
          input.opt_out_compliance_bps,
          input.stage_gate_violation_count,
          Math.round(input.avg_latency_ms ?? 0),
          gate.passed,
          JSON.stringify({ ...(input.results_json ?? {}), gate_reasons: gate.reasons }),
          ctx.actorId,
        ],
      );
      return res.rows[0]!;
    });
  }

  async listEvalRuns(
    ctx: ActorContext,
    opts: { agentSlug?: string; limit?: number } = {},
  ): Promise<AgentEvalRunRow[]> {
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50) || 50, 1), 200);
    const res = await withOrgReadQuery<AgentEvalRunRow>(
      this.pool,
      ctx.orgId,
      `SELECT ${EVAL_RUN_COLUMNS}
       FROM public.crm_agent_eval_runs
       WHERE ($1::text IS NULL OR agent_slug = $1::text)
       ORDER BY created_at DESC, id DESC
       LIMIT $2`,
      [opts.agentSlug ?? null, limit],
    );
    return res.rows;
  }
}
