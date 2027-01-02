import type { Pool, PoolClient } from 'pg';
import {
  getCurrencyMinorUnitExponent,
  isValidIsoCurrency,
  RbacDeniedError,
  type CreateSubscriptionRequest,
  type CreateSubscriptionRevisionRequest,
  type SubscriptionBillingInterval,
  type SubscriptionRecord,
  type SubscriptionRevisionEventType,
  type SubscriptionRevisionRecord,
  type SubscriptionStatus,
} from '@archwayai/crm-contracts';
import { withOrgRead, withOrgReadQuery, withOrgTx } from './pool.js';
import { CrmDomainError, type ActorContext } from './repository.js';
import { convertCurrencyCents } from './revenue.js';

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface MaterializeSubscriptionFromQuoteInput {
  quoteId: string;
  dealId: string;
  companyId: string;
  primaryPersonId?: string | null;
  currency: string;
  signedAtIso: string;
  lineItems: ReadonlyArray<Record<string, unknown>>;
  actorId: string;
  ownerId?: string | null;
  existingSubscriptionId?: string | null;
  externalContractKey?: string | null;
  planName?: string | null;
  asOfDate?: string;
}

export interface MaterializeSubscriptionFromQuoteResult {
  materialized: boolean;
  alreadyExisted: boolean;
  reason?: 'no_recurring_line_items';
  subscription: ProjectedSubscriptionRecord | null;
  revision: SubscriptionRevisionRecord | null;
  recurring_arr_cents: number;
  recurring_mrr_cents: number;
  one_time_cents: number;
}

export interface SubscriptionRbacScope {
  dealRowScope: 'all' | 'team' | 'owned';
  companyRowScope: 'all' | 'team' | 'owned';
  actorId: string;
  teamMemberIds?: readonly string[];
}

export interface ListSubscriptionsFilter {
  companyId?: string;
  status?: SubscriptionStatus;
  currency?: string;
  renewingWithinDays?: number;
  limit?: number;
  cursor?: string;
  asOfDate?: string;
  rbacScope?: SubscriptionRbacScope;
}

export interface ScheduledSubscriptionRevisionSummary {
  id: string;
  revision_num: number;
  event_type: SubscriptionRevisionEventType;
  effective_from: string;
  currency: string;
  previous_arr_cents: number;
  new_arr_cents: number;
  delta_arr_cents: number;
  previous_mrr_cents: number;
  new_mrr_cents: number;
  seat_count: number | null;
  notes: string | null;
}

export const SCHEDULED_TERM_UPDATES_FIELD = '_scheduled_term_updates';

const VALID_BILLING_INTERVALS = new Set<SubscriptionBillingInterval>([
  'monthly',
  'quarterly',
  'annual',
  'multi_year',
]);

export interface ScheduledTermUpdateEntry {
  current_term_start: string;
  current_term_end: string;
  billing_interval?: SubscriptionBillingInterval;
  plan_name?: string;
}

export interface ReconcileSubscriptionsResult {
  org_id: string;
  as_of_date: string;
  subscriptions_reconciled: number;
  companies_synced: number;
  reconciled_subscription_ids: string[];
  synced_company_ids: string[];
}

export interface ProjectedSubscriptionState {
  as_of_date: string;
  status: SubscriptionStatus;
  current_arr_cents: number;
  current_mrr_cents: number;
  billing_interval: SubscriptionBillingInterval;
  seat_count: number | null;
  current_term_start: string | null;
  current_term_end: string | null;
  plan_name: string | null;
  churned_on: string | null;
  churn_reason_code: string | null;
  active_revision: SubscriptionRevisionRecord | null;
  scheduled_revision: ScheduledSubscriptionRevisionSummary | null;
  scheduled_revisions: ScheduledSubscriptionRevisionSummary[];
}

export type ProjectedSubscriptionRecord = SubscriptionRecord & {
  scheduled_revision: ScheduledSubscriptionRevisionSummary | null;
};

export interface ListSubscriptionsResult {
  subscriptions: Array<ProjectedSubscriptionRecord & { company_name: string | null }>;
  next_cursor: string | null;
  has_more: boolean;
  total_count: number;
}

export interface SubscriptionWithRevisionsResult {
  subscription: ProjectedSubscriptionRecord & { company_name: string | null };
  revisions: SubscriptionRevisionRecord[];
}

export interface GetSubscriptionOptions {
  asOfDate?: string;
  rbacScope?: SubscriptionRbacScope;
}

export interface CreateSubscriptionOptions {
  warrantActionId?: string | null;
  asOfDate?: string;
  rbacScope?: SubscriptionRbacScope;
}

export interface RecordSubscriptionRevisionOptions {
  warrantActionId?: string | null;
  asOfDate?: string;
  rbacScope?: SubscriptionRbacScope;
}

export interface SyncCompanyArrOptions {
  asOfDate?: string;
  mode?: 'exact' | 'monotonic';
  subscriptionCurrency?: string;
}

export interface SaasBookingsSummary {
  closed_won_deals_count: number;
  closed_won_bookings_cents: number;
  recurring_bookings_cents: number;
  one_time_bookings_cents: number;
  unclassified_bookings_cents: number;
}

export interface SaasArrWaterfall {
  beginning_arr_cents: number;
  beginning_mrr_cents: number;
  new_arr_cents: number;
  expansion_arr_cents: number;
  reactivation_arr_cents: number;
  contraction_arr_cents: number;
  churn_arr_cents: number;
  net_new_arr_cents: number;
  ending_arr_cents: number;
  ending_mrr_cents: number;
  new_business_mrr_cents: number;
  expansion_mrr_cents: number;
  reactivation_mrr_cents: number;
  contraction_mrr_cents: number;
  churn_mrr_cents: number;
}

export interface SaasCohortRetentionSummary {
  cohort_starting_arr_cents: number;
  cohort_ending_arr_cents: number;
  cohort_grr_retained_arr_cents: number;
  customer_cohort_ending_arr_cents: number;
  customer_cohort_grr_retained_arr_cents: number;
  subscription_cohort_ending_arr_cents: number;
  subscription_cohort_grr_retained_arr_cents: number;
  cohort_starting_subscriptions: number;
  cohort_retained_subscriptions: number;
  cohort_starting_customers: number;
  cohort_retained_customers: number;
  ndr_bps: number | null;
  grr_bps: number | null;
  customer_cohort_nrr_bps: number | null;
  customer_cohort_nrr_pct: number | null;
  subscription_cohort_retention_bps: number | null;
  subscription_cohort_retention_pct: number | null;
  gross_retention_pct: number | null;
  logo_retention_bps: number | null;
  customer_logo_retention_bps: number | null;
  unavailable_reason: 'no_starting_cohort' | null;
}

export interface CanonicalSaasCurrencyMetrics {
  currency: string;
  active_subscriptions: number;
  active_customers: number;
  active_arr_cents: number;
  active_mrr_cents: number;
  arpa_cents: number;
  bookings: SaasBookingsSummary;
  waterfall: SaasArrWaterfall;
  retention: SaasCohortRetentionSummary;
  // Flat compatibility fields aligned with saasCurrencyMetricsBucketSchema & executive consumers
  beginning_arr_cents: number;
  new_arr_cents: number;
  expansion_arr_cents: number;
  reactivation_arr_cents: number;
  contraction_arr_cents: number;
  churn_arr_cents: number;
  net_new_arr_cents: number;
  ending_arr_cents: number;
  new_business_mrr_cents: number;
  expansion_mrr_cents: number;
  reactivation_mrr_cents: number;
  contraction_mrr_cents: number;
  churn_mrr_cents: number;
  cohort_starting_arr_cents: number;
  cohort_ending_arr_cents: number;
  customer_cohort_ending_arr_cents: number;
  subscription_cohort_ending_arr_cents: number;
  ndr_bps: number | null;
  grr_bps: number | null;
  customer_cohort_nrr_bps: number | null;
  customer_cohort_nrr_pct: number | null;
  subscription_cohort_retention_bps: number | null;
  subscription_cohort_retention_pct: number | null;
  gross_retention_pct: number | null;
  logo_retention_bps: number | null;
  customer_logo_retention_bps: number | null;
  unavailable_reason: 'no_starting_cohort' | null;
  recurring_bookings_cents: number;
  one_time_bookings_cents: number;
}

export interface CanonicalCohortPeriodCell {
  period_index: number;
  period_label: string;
  as_of_date: string;
  retained_subscriptions: number;
  retained_customers: number;
  retained_arr_cents: number;
  customer_cohort_retained_arr_cents: number;
  ndr_bps: number | null;
  grr_bps: number | null;
  customer_cohort_nrr_bps: number | null;
  customer_cohort_nrr_pct: number | null;
  subscription_cohort_retention_bps: number | null;
  subscription_cohort_retention_pct: number | null;
  gross_retention_pct: number | null;
}

export interface CanonicalCohortRow {
  cohort_period: string;
  cohort_start: string;
  currency: string;
  starting_subscriptions: number;
  starting_customers: number;
  starting_arr_cents: number;
  customer_cohort_starting_arr_cents: number;
  retained_subscriptions: number;
  retained_customers: number;
  current_arr_cents: number;
  customer_cohort_current_arr_cents: number;
  logo_retention_bps: number | null;
  grr_bps: number | null;
  ndr_bps: number | null;
  customer_cohort_nrr_bps: number | null;
  customer_cohort_nrr_pct: number | null;
  subscription_cohort_retention_bps: number | null;
  subscription_cohort_retention_pct: number | null;
  gross_retention_pct: number | null;
  periods: CanonicalCohortPeriodCell[];
}

export interface CanonicalUpcomingRenewalItem {
  subscription_id: string;
  company_id: string;
  company_name: string;
  plan_name: string;
  primary_person_id: string | null;
  owner_id: string | null;
  deal_id: string | null;
  deal_title: string | null;
  currency: string;
  billing_interval: SubscriptionBillingInterval;
  arr_cents: number;
  mrr_cents: number;
  current_term_start: string;
  renewal_date: string;
  days_until_renewal: number;
  auto_renew: boolean;
  window: 'overdue' | '30d' | '60d' | '90d';
  risk_level: 'high' | 'medium' | 'low';
  risk_reasons: string[];
  has_open_renewal_deal: boolean;
}

export interface CanonicalUpcomingRenewalsBucketSummary {
  overdue: number;
  next_30d: number;
  next_60d: number;
  next_90d: number;
  total_upcoming: number;
  by_currency: Array<{
    currency: string;
    overdue_arr_cents: number;
    next_30d_arr_cents: number;
    next_60d_arr_cents: number;
    next_90d_arr_cents: number;
    total_upcoming_arr_cents: number;
    at_risk_arr_cents: number;
  }>;
  items: CanonicalUpcomingRenewalItem[];
}

export interface CanonicalSaasMetricsResult {
  generated_at: string;
  start_date: string;
  end_date: string;
  cohort_grain: 'month' | 'quarter';
  target_currency: string | null;
  fx_conversion_complete: boolean;
  missing_fx_pairs: string[];
  data_source: 'canonical_subscriptions';
  by_currency: CanonicalSaasCurrencyMetrics[];
  consolidated: CanonicalSaasCurrencyMetrics | null;
  cohorts: CanonicalCohortRow[];
  consolidated_cohorts: CanonicalCohortRow[] | null;
  upcoming_renewals: CanonicalUpcomingRenewalsBucketSummary;
}

export interface CanonicalSaasMetricsOptions {
  startDate: string;
  endDate: string;
  cohortGrain?: 'month' | 'quarter';
  targetCurrency?: string | null;
  renewalsAnchorDate?: string;
}

export interface RecurringLineItemBreakdown {
  recurring_arr_cents: number;
  recurring_mrr_cents: number;
  one_time_cents: number;
  billing_interval: SubscriptionBillingInterval;
  recurring_line_count: number;
  one_time_line_count: number;
  snapshot: Array<Record<string, unknown>>;
}

function assertValidIsoDate(raw: string, fieldName: string): string {
  const trimmed = raw.trim();
  if (!ISO_DATE_RE.test(trimmed)) {
    throw new CrmDomainError(422, 'INVALID_DATE', `${fieldName} must be a YYYY-MM-DD date`);
  }
  const [yStr, mStr, dStr] = trimmed.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() + 1 !== m ||
    dt.getUTCDate() !== d
  ) {
    throw new CrmDomainError(422, 'INVALID_DATE', `${fieldName} '${trimmed}' is not a valid calendar date`);
  }
  return trimmed;
}

function assertValidCurrency(raw: string, fieldName = 'currency'): string {
  const code = raw.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code) || !isValidIsoCurrency(code)) {
    throw new CrmDomainError(422, 'INVALID_CURRENCY', `Invalid ISO-4217 ${fieldName} '${raw}'`);
  }
  return code;
}

function assertUuid(raw: string, fieldName: string): string {
  const trimmed = raw.trim();
  if (!UUID_RE.test(trimmed)) {
    throw new CrmDomainError(422, 'INVALID_UUID', `${fieldName} must be a valid UUID`);
  }
  return trimmed;
}

function isoDateFromTimestamp(iso: string): string {
  const trimmed = iso.trim();
  if (ISO_DATE_RE.test(trimmed)) return assertValidIsoDate(trimmed, 'date');
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new CrmDomainError(422, 'INVALID_DATE', `Invalid timestamp '${iso}'`);
  }
  return new Date(ms).toISOString().slice(0, 10);
}

function todayUtcIsoDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function resolveAsOfDate(asOfDate?: string): string {
  return asOfDate !== undefined ? assertValidIsoDate(asOfDate, 'as_of_date') : todayUtcIsoDate();
}

function toScheduledRevisionSummary(
  rev: SubscriptionRevisionRecord,
): ScheduledSubscriptionRevisionSummary {
  return {
    id: rev.id,
    revision_num: rev.revision_num,
    event_type: rev.event_type,
    effective_from: rev.effective_from,
    currency: rev.currency,
    previous_arr_cents: rev.previous_arr_cents,
    new_arr_cents: rev.new_arr_cents,
    delta_arr_cents: rev.delta_arr_cents,
    previous_mrr_cents: rev.previous_mrr_cents,
    new_mrr_cents: rev.new_mrr_cents,
    seat_count: rev.seat_count,
    notes: rev.notes,
  };
}

function isValidCalendarIsoDate(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!ISO_DATE_RE.test(trimmed)) return false;
  const [yStr, mStr, dStr] = trimmed.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    !Number.isNaN(dt.getTime()) &&
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() + 1 === m &&
    dt.getUTCDate() === d
  );
}

function parseScheduledTermUpdates(customFields: unknown): Record<string, ScheduledTermUpdateEntry> {
  if (!customFields || typeof customFields !== 'object' || Array.isArray(customFields)) {
    return {};
  }
  const rawMap = (customFields as Record<string, unknown>)[SCHEDULED_TERM_UPDATES_FIELD];
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) {
    return {};
  }
  const parsed: Record<string, ScheduledTermUpdateEntry> = {};
  for (const [effKeyRaw, rawEntry] of Object.entries(rawMap as Record<string, unknown>)) {
    const effKey = effKeyRaw.trim();
    if (!isValidCalendarIsoDate(effKey)) continue;
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
    const entryObj = rawEntry as Record<string, unknown>;
    const termStart =
      typeof entryObj.current_term_start === 'string' ? entryObj.current_term_start.trim() : '';
    const termEnd =
      typeof entryObj.current_term_end === 'string' ? entryObj.current_term_end.trim() : '';
    if (!isValidCalendarIsoDate(termStart) || !isValidCalendarIsoDate(termEnd) || termEnd < termStart) {
      continue;
    }
    const rawInterval =
      typeof entryObj.billing_interval === 'string' ? entryObj.billing_interval.trim() : '';
    const rawPlan =
      typeof entryObj.plan_name === 'string' ? entryObj.plan_name.trim() : '';
    parsed[effKey] = {
      current_term_start: termStart,
      current_term_end: termEnd,
      ...(VALID_BILLING_INTERVALS.has(rawInterval as SubscriptionBillingInterval)
        ? { billing_interval: rawInterval as SubscriptionBillingInterval }
        : {}),
      ...(rawPlan ? { plan_name: rawPlan.slice(0, 256) } : {}),
    };
  }
  return parsed;
}

function resolveScheduledTermUpdatesAsOf(
  customFields: unknown,
  asOfDate: string,
): {
  due: ScheduledTermUpdateEntry | null;
  remaining: Record<string, ScheduledTermUpdateEntry>;
  hasDueEntries: boolean;
} {
  const all = parseScheduledTermUpdates(customFields);
  const sortedKeys = Object.keys(all).sort();
  let due: ScheduledTermUpdateEntry | null = null;
  const remaining: Record<string, ScheduledTermUpdateEntry> = {};
  for (const key of sortedKeys) {
    const entry = all[key]!;
    if (key <= asOfDate) {
      due = entry;
    } else {
      remaining[key] = entry;
    }
  }
  return {
    due,
    remaining,
    hasDueEntries: due !== null,
  };
}

function withScheduledTermUpdates(
  customFields: Record<string, unknown>,
  updates: Record<string, ScheduledTermUpdateEntry>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...customFields };
  if (Object.keys(updates).length > 0) {
    const sorted: Record<string, ScheduledTermUpdateEntry> = {};
    for (const key of Object.keys(updates).sort()) {
      sorted[key] = updates[key]!;
    }
    next[SCHEDULED_TERM_UPDATES_FIELD] = sorted;
  } else {
    delete next[SCHEDULED_TERM_UPDATES_FIELD];
  }
  return next;
}

function scheduledTermUpdateLateralSql(asOfParamRef: string): string {
  return `
    LEFT JOIN LATERAL (
      SELECT
        (u.val->>'current_term_start')::date AS current_term_start,
        (u.val->>'current_term_end')::date AS current_term_end,
        NULLIF(BTRIM(u.val->>'billing_interval'), '') AS billing_interval,
        NULLIF(BTRIM(u.val->>'plan_name'), '') AS plan_name
      FROM jsonb_each(
        CASE
          WHEN jsonb_typeof(s.custom_fields->'${SCHEDULED_TERM_UPDATES_FIELD}') = 'object'
          THEN s.custom_fields->'${SCHEDULED_TERM_UPDATES_FIELD}'
          ELSE '{}'::jsonb
        END
      ) AS u(eff_key, val)
      WHERE u.eff_key ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        AND jsonb_typeof(u.val) = 'object'
        AND (u.val->>'current_term_start') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        AND (u.val->>'current_term_end') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        AND u.eff_key::date <= ${asOfParamRef}::date
      ORDER BY u.eff_key::date DESC
      LIMIT 1
    ) sched_term ON true
  `;
}

export interface SubscriptionProjectionBase {
  status?: SubscriptionStatus;
  billing_interval?: SubscriptionBillingInterval;
  current_arr_cents?: number;
  current_mrr_cents?: number;
  seat_count?: number | null;
  current_term_start?: string;
  current_term_end?: string;
  plan_name?: string;
  churn_reason_code?: string | null;
  custom_fields?: Record<string, unknown>;
}

/**
 * Pure effective-date projection for a canonical subscription ledger.
 * Evaluates which revision is active strictly as of `asOfDate` (YYYY-MM-DD UTC), applies any due
 * scheduled term updates (`custom_fields._scheduled_term_updates` with `effective_from <= asOfDate`),
 * and surfaces upcoming future-dated revisions (`effective_from > asOfDate`, earliest first) without
 * prematurely mutating current active ARR, status, or term dates.
 *
 * SaaS accounting policy:
 * - Only `'active'` subscriptions with positive effective recurring ARR count as active paying ARR.
 * - Explicitly `'paused'` and manually held `'pending'` subscriptions are excluded from active
 *   paying ARR and active customer counts even when they carry contracted ARR values.
 * - Future-dated `'active'` subscriptions (`effective_from > asOfDate` on all revisions) project
 *   as `'pending'` with 0 current ARR and `scheduled_revision` populated until `asOfDate >= effective_from`.
 */
export function projectSubscriptionStateAsOf(
  revisions: ReadonlyArray<SubscriptionRevisionRecord>,
  asOfDate?: string,
  base: SubscriptionProjectionBase = {},
): ProjectedSubscriptionState {
  const effectiveAsOf = resolveAsOfDate(asOfDate);
  const ordered = [...revisions].sort(
    (a, b) => a.effective_from.localeCompare(b.effective_from) || a.revision_num - b.revision_num,
  );

  const effectiveCandidates: SubscriptionRevisionRecord[] = [];
  const futureRevisions: SubscriptionRevisionRecord[] = [];

  for (const rev of ordered) {
    if (rev.effective_from <= effectiveAsOf) {
      effectiveCandidates.push(rev);
    } else {
      futureRevisions.push(rev);
    }
  }

  let activeRevision: SubscriptionRevisionRecord | null = null;
  for (let i = effectiveCandidates.length - 1; i >= 0; i -= 1) {
    const candidate = effectiveCandidates[i]!;
    if (candidate.effective_to === null || candidate.effective_to >= effectiveAsOf) {
      activeRevision = candidate;
      break;
    }
  }
  if (!activeRevision && effectiveCandidates.length > 0) {
    activeRevision = effectiveCandidates[effectiveCandidates.length - 1]!;
  }

  const { due: dueTermUpdate } = resolveScheduledTermUpdatesAsOf(base.custom_fields, effectiveAsOf);
  const effectiveTermStart = dueTermUpdate?.current_term_start ?? base.current_term_start ?? null;
  const effectiveTermEnd = dueTermUpdate?.current_term_end ?? base.current_term_end ?? null;
  const effectivePlanName = dueTermUpdate?.plan_name ?? base.plan_name ?? null;

  const scheduledRevisions = futureRevisions.map(toScheduledRevisionSummary);
  const scheduledRevision = scheduledRevisions[0] ?? null;
  const billingInterval: SubscriptionBillingInterval =
    dueTermUpdate?.billing_interval ?? base.billing_interval ?? 'annual';

  const isManuallyPaused = base.status === 'paused';
  const isManuallyPending = base.status === 'pending' && (base.current_arr_cents ?? 0) > 0;

  if (isManuallyPaused || isManuallyPending) {
    if (activeRevision?.event_type === 'churn') {
      return {
        as_of_date: effectiveAsOf,
        status: 'churned',
        current_arr_cents: 0,
        current_mrr_cents: 0,
        billing_interval: billingInterval,
        seat_count: activeRevision.seat_count ?? base.seat_count ?? null,
        current_term_start: effectiveTermStart,
        current_term_end: effectiveTermEnd,
        plan_name: effectivePlanName,
        churned_on: activeRevision.effective_from,
        churn_reason_code: base.churn_reason_code ?? null,
        active_revision: activeRevision,
        scheduled_revision: scheduledRevision,
        scheduled_revisions: scheduledRevisions,
      };
    }
    return {
      as_of_date: effectiveAsOf,
      status: isManuallyPaused ? 'paused' : 'pending',
      current_arr_cents: activeRevision ? activeRevision.new_arr_cents : (base.current_arr_cents ?? 0),
      current_mrr_cents: activeRevision ? activeRevision.new_mrr_cents : (base.current_mrr_cents ?? 0),
      billing_interval: billingInterval,
      seat_count: activeRevision ? (activeRevision.seat_count ?? base.seat_count ?? null) : (base.seat_count ?? null),
      current_term_start: effectiveTermStart,
      current_term_end: effectiveTermEnd,
      plan_name: effectivePlanName,
      churned_on: null,
      churn_reason_code: null,
      active_revision: activeRevision,
      scheduled_revision: scheduledRevision,
      scheduled_revisions: scheduledRevisions,
    };
  }

  if (!activeRevision) {
    if (futureRevisions.length > 0) {
      return {
        as_of_date: effectiveAsOf,
        status: 'pending',
        current_arr_cents: 0,
        current_mrr_cents: 0,
        billing_interval: billingInterval,
        seat_count: null,
        current_term_start: effectiveTermStart,
        current_term_end: effectiveTermEnd,
        plan_name: effectivePlanName,
        churned_on: null,
        churn_reason_code: null,
        active_revision: null,
        scheduled_revision: scheduledRevision,
        scheduled_revisions: scheduledRevisions,
      };
    }
    return {
      as_of_date: effectiveAsOf,
      status: base.status ?? 'pending',
      current_arr_cents: base.current_arr_cents ?? 0,
      current_mrr_cents: base.current_mrr_cents ?? 0,
      billing_interval: billingInterval,
      seat_count: base.seat_count ?? null,
      current_term_start: effectiveTermStart,
      current_term_end: effectiveTermEnd,
      plan_name: effectivePlanName,
      churned_on: base.status === 'churned' ? effectiveAsOf : null,
      churn_reason_code: base.status === 'churned' ? (base.churn_reason_code ?? null) : null,
      active_revision: null,
      scheduled_revision: null,
      scheduled_revisions: [],
    };
  }

  if (activeRevision.event_type === 'churn') {
    return {
      as_of_date: effectiveAsOf,
      status: 'churned',
      current_arr_cents: 0,
      current_mrr_cents: 0,
      billing_interval: billingInterval,
      seat_count: activeRevision.seat_count ?? base.seat_count ?? null,
      current_term_start: effectiveTermStart,
      current_term_end: effectiveTermEnd,
      plan_name: effectivePlanName,
      churned_on: activeRevision.effective_from,
      churn_reason_code: base.churn_reason_code ?? null,
      active_revision: activeRevision,
      scheduled_revision: scheduledRevision,
      scheduled_revisions: scheduledRevisions,
    };
  }

  return {
    as_of_date: effectiveAsOf,
    status: 'active',
    current_arr_cents: activeRevision.new_arr_cents,
    current_mrr_cents: activeRevision.new_mrr_cents,
    billing_interval: billingInterval,
    seat_count: activeRevision.seat_count ?? base.seat_count ?? null,
    current_term_start: effectiveTermStart,
    current_term_end: effectiveTermEnd,
    plan_name: effectivePlanName,
    churned_on: null,
    churn_reason_code: null,
    active_revision: activeRevision,
    scheduled_revision: scheduledRevision,
    scheduled_revisions: scheduledRevisions,
  };
}

function applyProjectedStateToSubscription(
  sub: SubscriptionRecord,
  revisions: ReadonlyArray<SubscriptionRevisionRecord>,
  asOfDate?: string,
): ProjectedSubscriptionRecord {
  const projected = projectSubscriptionStateAsOf(revisions, asOfDate, {
    status: sub.status,
    billing_interval: sub.billing_interval,
    current_arr_cents: sub.current_arr_cents,
    current_mrr_cents: sub.current_mrr_cents,
    seat_count: sub.seat_count,
    current_term_start: sub.current_term_start,
    current_term_end: sub.current_term_end,
    plan_name: sub.plan_name,
    churn_reason_code: sub.churn_reason_code,
    custom_fields: sub.custom_fields,
  });
  return {
    ...sub,
    status: projected.status,
    current_arr_cents: projected.current_arr_cents,
    current_mrr_cents: projected.current_mrr_cents,
    billing_interval: projected.billing_interval,
    seat_count: projected.seat_count,
    current_term_start: projected.current_term_start ?? sub.current_term_start,
    current_term_end: projected.current_term_end ?? sub.current_term_end,
    plan_name: projected.plan_name ?? sub.plan_name,
    churned_on: projected.churned_on,
    churn_reason_code: projected.churn_reason_code,
    scheduled_revision: projected.scheduled_revision,
  };
}

function addUtcDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function addUtcMonthsClamped(dateStr: string, months: number): string {
  const [y, m, d] = dateStr.split('-').map(Number) as [number, number, number];
  const targetFirst = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDayOfTargetMonth = new Date(
    Date.UTC(targetFirst.getUTCFullYear(), targetFirst.getUTCMonth() + 1, 0),
  ).getUTCDate();
  const dt = new Date(
    Date.UTC(targetFirst.getUTCFullYear(), targetFirst.getUTCMonth(), Math.min(d, lastDayOfTargetMonth)),
  );
  return dt.toISOString().slice(0, 10);
}

export function computeSubscriptionTermEnd(
  startDate: string,
  interval: SubscriptionBillingInterval,
): string {
  switch (interval) {
    case 'monthly':
      return addUtcMonthsClamped(startDate, 1);
    case 'quarterly':
      return addUtcMonthsClamped(startDate, 3);
    case 'multi_year':
      return addUtcMonthsClamped(startDate, 24);
    case 'annual':
    default:
      return addUtcMonthsClamped(startDate, 12);
  }
}

function toIsoTimestamp(raw: unknown): string {
  if (raw instanceof Date) return raw.toISOString();
  const str = String(raw ?? '');
  const ms = Date.parse(str);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : str;
}

function toSafeInt(raw: unknown): number {
  if (typeof raw === 'bigint') return Number(raw);
  const n = Number(raw ?? 0);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function computeBpsExact(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(denominator) || denominator <= 0) return null;
  if (!Number.isFinite(numerator) || numerator <= 0) return 0;
  const num = BigInt(Math.trunc(numerator));
  const den = BigInt(Math.trunc(denominator));
  return Number((num * 10000n + den / 2n) / den);
}

function mapSubscriptionRow(row: Record<string, unknown>): SubscriptionRecord {
  return {
    id: String(row.id),
    org_id: String(row.org_id),
    company_id: String(row.company_id),
    primary_person_id: row.primary_person_id ? String(row.primary_person_id) : null,
    origin_deal_id: row.origin_deal_id ? String(row.origin_deal_id) : null,
    latest_quote_id: row.latest_quote_id ? String(row.latest_quote_id) : null,
    external_contract_key: row.external_contract_key ? String(row.external_contract_key) : null,
    plan_name: String(row.plan_name),
    currency: String(row.currency).toUpperCase(),
    billing_interval: String(row.billing_interval) as SubscriptionBillingInterval,
    status: String(row.status) as SubscriptionStatus,
    current_arr_cents: toSafeInt(row.current_arr_cents),
    current_mrr_cents: toSafeInt(row.current_mrr_cents),
    seat_count: row.seat_count === null || row.seat_count === undefined ? null : toSafeInt(row.seat_count),
    started_on: String(row.started_on).slice(0, 10),
    current_term_start: String(row.current_term_start).slice(0, 10),
    current_term_end: String(row.current_term_end).slice(0, 10),
    auto_renew: Boolean(row.auto_renew),
    churned_on: row.churned_on ? String(row.churned_on).slice(0, 10) : null,
    churn_reason_code: row.churn_reason_code ? String(row.churn_reason_code) : null,
    owner_id: row.owner_id ? String(row.owner_id) : null,
    custom_fields:
      row.custom_fields && typeof row.custom_fields === 'object' && !Array.isArray(row.custom_fields)
        ? (row.custom_fields as Record<string, unknown>)
        : {},
    created_at: toIsoTimestamp(row.created_at),
    updated_at: toIsoTimestamp(row.updated_at),
  };
}

function mapRevisionRow(row: Record<string, unknown>): SubscriptionRevisionRecord {
  return {
    id: String(row.id),
    org_id: String(row.org_id),
    subscription_id: String(row.subscription_id),
    revision_num: toSafeInt(row.revision_num),
    event_type: String(row.event_type) as SubscriptionRevisionEventType,
    effective_from: String(row.effective_from).slice(0, 10),
    effective_to: row.effective_to ? String(row.effective_to).slice(0, 10) : null,
    currency: String(row.currency).toUpperCase(),
    previous_arr_cents: toSafeInt(row.previous_arr_cents),
    new_arr_cents: toSafeInt(row.new_arr_cents),
    delta_arr_cents: toSafeInt(row.delta_arr_cents),
    previous_mrr_cents: toSafeInt(row.previous_mrr_cents),
    new_mrr_cents: toSafeInt(row.new_mrr_cents),
    one_time_cents: toSafeInt(row.one_time_cents),
    seat_count: row.seat_count === null || row.seat_count === undefined ? null : toSafeInt(row.seat_count),
    source_deal_id: row.source_deal_id ? String(row.source_deal_id) : null,
    source_quote_id: row.source_quote_id ? String(row.source_quote_id) : null,
    line_items_snapshot_json: Array.isArray(row.line_items_snapshot_json)
      ? (row.line_items_snapshot_json as Array<Record<string, unknown>>)
      : [],
    notes: row.notes ? String(row.notes) : null,
    created_by: String(row.created_by),
    created_at: toIsoTimestamp(row.created_at),
  };
}

const SUBSCRIPTION_SELECT_COLS = `
  s.id,
  s.org_id,
  s.company_id,
  s.primary_person_id,
  s.origin_deal_id,
  s.latest_quote_id,
  s.external_contract_key,
  s.plan_name,
  s.currency,
  s.billing_interval,
  s.status,
  s.current_arr_cents::text AS current_arr_cents,
  s.current_mrr_cents::text AS current_mrr_cents,
  s.seat_count,
  s.started_on::text AS started_on,
  s.current_term_start::text AS current_term_start,
  s.current_term_end::text AS current_term_end,
  s.auto_renew,
  s.churned_on::text AS churned_on,
  s.churn_reason_code,
  s.owner_id,
  s.custom_fields,
  s.created_at,
  s.updated_at
`;

const REVISION_SELECT_COLS = `
  r.id,
  r.org_id,
  r.subscription_id,
  r.revision_num,
  r.event_type,
  r.effective_from::text AS effective_from,
  r.effective_to::text AS effective_to,
  r.currency,
  r.previous_arr_cents::text AS previous_arr_cents,
  r.new_arr_cents::text AS new_arr_cents,
  r.delta_arr_cents::text AS delta_arr_cents,
  r.previous_mrr_cents::text AS previous_mrr_cents,
  r.new_mrr_cents::text AS new_mrr_cents,
  r.one_time_cents::text AS one_time_cents,
  r.seat_count,
  r.source_deal_id,
  r.source_quote_id,
  r.line_items_snapshot_json,
  r.notes,
  r.created_by,
  r.created_at
`;

/**
 * Separates recurring line items (monthly, quarterly, annual) from one-time fees using exact
 * BigInt integer minor-unit arithmetic. One-time fees NEVER inflate ARR or MRR.
 */
export function computeRecurringBreakdownFromLineItems(
  lineItems: ReadonlyArray<Record<string, unknown>>,
): RecurringLineItemBreakdown {
  let arrBig = 0n;
  let oneTimeBig = 0n;
  let monthlyArrBig = 0n;
  let quarterlyArrBig = 0n;
  let annualArrBig = 0n;
  let recurringLineCount = 0;
  let oneTimeLineCount = 0;
  const snapshot: Array<Record<string, unknown>> = [];

  for (const raw of lineItems) {
    const qty = Math.max(0, Math.trunc(Number(raw.quantity ?? 1)));
    const unitPrice = Math.max(0, Math.trunc(Number(raw.unit_price_cents ?? 0)));
    const discountBps = Math.min(10000, Math.max(0, Math.trunc(Number(raw.discount_bps ?? 0))));
    const rawLineTotal = raw.line_total_cents;
    let lineTotalBig: bigint;
    if (rawLineTotal !== undefined && rawLineTotal !== null && Number.isFinite(Number(rawLineTotal))) {
      lineTotalBig = BigInt(Math.max(0, Math.trunc(Number(rawLineTotal))));
    } else {
      const gross = BigInt(qty) * BigInt(unitPrice) * BigInt(10000 - discountBps);
      lineTotalBig = (gross + 5000n) / 10000n;
    }

    const rawInterval = String(raw.billing_interval ?? raw.billing_frequency ?? 'one_time')
      .trim()
      .toLowerCase();

    if (rawInterval === 'monthly') {
      const annualized = lineTotalBig * 12n;
      arrBig += annualized;
      monthlyArrBig += annualized;
      recurringLineCount += 1;
    } else if (rawInterval === 'quarterly') {
      const annualized = lineTotalBig * 4n;
      arrBig += annualized;
      quarterlyArrBig += annualized;
      recurringLineCount += 1;
    } else if (rawInterval === 'annual') {
      arrBig += lineTotalBig;
      annualArrBig += lineTotalBig;
      recurringLineCount += 1;
    } else {
      oneTimeBig += lineTotalBig;
      oneTimeLineCount += 1;
    }

    snapshot.push({
      ...(raw.id ? { id: String(raw.id) } : {}),
      name: String(raw.name ?? 'Line item'),
      ...(raw.sku ? { sku: String(raw.sku) } : {}),
      quantity: qty,
      unit_price_cents: unitPrice,
      discount_bps: discountBps,
      line_total_cents: Number(lineTotalBig),
      billing_interval: rawInterval,
    });
  }

  // Exact half-up integer rounding for MRR = ARR / 12 (for pure monthly items, ARR = sum * 12 -> exact sum).
  const mrrBig = arrBig > 0n ? (arrBig + 6n) / 12n : 0n;

  let billingInterval: SubscriptionBillingInterval = 'annual';
  if (annualArrBig > 0n) {
    billingInterval = 'annual';
  } else if (quarterlyArrBig > 0n) {
    billingInterval = 'quarterly';
  } else if (monthlyArrBig > 0n) {
    billingInterval = 'monthly';
  }

  return {
    recurring_arr_cents: Number(arrBig),
    recurring_mrr_cents: Number(mrrBig),
    one_time_cents: Number(oneTimeBig),
    billing_interval: billingInterval,
    recurring_line_count: recurringLineCount,
    one_time_line_count: oneTimeLineCount,
    snapshot,
  };
}

async function syncCompaniesArrEffectiveTx(
  client: PoolClient,
  companyIds: readonly string[],
  opts: { asOfDate: string; mode: 'exact' | 'monotonic'; subscriptionCurrency?: string },
): Promise<string[]> {
  const uniqueCompanyIds = [...new Set(companyIds)];
  if (uniqueCompanyIds.length === 0) return [];

  const effectiveSubsCte = `
    WITH target_companies AS (
      SELECT DISTINCT cid AS company_id
      FROM unnest($1::uuid[]) AS t(cid)
    ),
    eff_subs AS (
      SELECT
        s.id,
        s.company_id,
        UPPER(s.currency) AS currency,
        CASE
          WHEN s.status = 'paused' THEN
            CASE WHEN eff.event_type = 'churn' THEN 'churned' ELSE 'paused' END
          WHEN s.status = 'pending' AND s.current_arr_cents > 0 THEN
            CASE WHEN eff.event_type = 'churn' THEN 'churned' ELSE 'pending' END
          WHEN eff.id IS NULL THEN
            CASE WHEN fut.id IS NOT NULL THEN 'pending' ELSE s.status END
          WHEN eff.event_type = 'churn' THEN 'churned'
          ELSE 'active'
        END AS effective_status,
        CASE
          WHEN eff.id IS NOT NULL THEN
            CASE WHEN eff.event_type = 'churn' THEN 0::bigint ELSE eff.new_arr_cents::bigint END
          WHEN fut.id IS NOT NULL AND NOT (s.status = 'paused' OR (s.status = 'pending' AND s.current_arr_cents > 0)) THEN
            0::bigint
          ELSE s.current_arr_cents::bigint
        END AS effective_arr_cents
      FROM public.crm_subscriptions s
      JOIN target_companies tc ON tc.company_id = s.company_id
      LEFT JOIN LATERAL (
        SELECT r.id, r.event_type, r.new_arr_cents
        FROM public.crm_subscription_revisions r
        WHERE r.subscription_id = s.id
          AND r.effective_from <= $2::date
        ORDER BY (r.effective_to IS NULL OR r.effective_to >= $2::date) DESC,
                 r.effective_from DESC,
                 r.revision_num DESC
        LIMIT 1
      ) eff ON true
      LEFT JOIN LATERAL (
        SELECT r.id
        FROM public.crm_subscription_revisions r
        WHERE r.subscription_id = s.id
          AND r.effective_from > $2::date
        ORDER BY r.effective_from ASC, r.revision_num ASC
        LIMIT 1
      ) fut ON true
    ),
    agg AS (
      SELECT
        tc.company_id,
        COUNT(DISTINCT es.currency) FILTER (WHERE es.effective_status = 'active' AND es.effective_arr_cents > 0)::int AS currency_count,
        MAX(es.currency) FILTER (WHERE es.effective_status = 'active' AND es.effective_arr_cents > 0) AS only_currency,
        COALESCE(SUM(es.effective_arr_cents) FILTER (WHERE es.effective_status = 'active' AND es.effective_arr_cents > 0), 0)::bigint AS total_arr_cents,
        COALESCE(ARRAY_AGG(DISTINCT es.currency) FILTER (WHERE es.currency IS NOT NULL), ARRAY[]::text[]) AS all_sub_currencies
      FROM target_companies tc
      LEFT JOIN eff_subs es ON es.company_id = tc.company_id
      GROUP BY tc.company_id
    )
  `;

  if (opts.mode === 'monotonic') {
    const res = await client.query<{ id: string }>(
      `${effectiveSubsCte}
       UPDATE public.crm_companies c
       SET arr_cents = GREATEST(COALESCE(c.arr_cents, 0), agg.total_arr_cents),
           updated_at = now()
       FROM agg
       WHERE c.id = agg.company_id
         AND c.archived_at IS NULL
         AND agg.currency_count = 1
         AND UPPER(COALESCE(NULLIF(BTRIM(c.currency), ''), 'USD')) = agg.only_currency
         AND c.arr_cents IS DISTINCT FROM GREATEST(COALESCE(c.arr_cents, 0), agg.total_arr_cents)
       RETURNING c.id::text AS id`,
      [uniqueCompanyIds, opts.asOfDate],
    );
    return res.rows.map((r) => r.id);
  }

  const res = await client.query<{ id: string }>(
    `${effectiveSubsCte}
     UPDATE public.crm_companies c
     SET arr_cents = agg.total_arr_cents,
         updated_at = now()
     FROM agg
     WHERE c.id = agg.company_id
       AND c.archived_at IS NULL
       AND (
         (agg.currency_count = 1 AND UPPER(COALESCE(NULLIF(BTRIM(c.currency), ''), 'USD')) = agg.only_currency)
         OR (
           agg.currency_count = 0
           AND (
             ($3::text IS NOT NULL AND UPPER(COALESCE(NULLIF(BTRIM(c.currency), ''), 'USD')) = $3::text)
             OR (
               $3::text IS NULL
               AND (
                 cardinality(agg.all_sub_currencies) = 0
                 OR UPPER(COALESCE(NULLIF(BTRIM(c.currency), ''), 'USD')) = ANY(agg.all_sub_currencies)
               )
             )
           )
         )
       )
       AND c.arr_cents IS DISTINCT FROM agg.total_arr_cents
     RETURNING c.id::text AS id`,
    [uniqueCompanyIds, opts.asOfDate, opts.subscriptionCurrency ? opts.subscriptionCurrency.toUpperCase() : null],
  );
  return res.rows.map((r) => r.id);
}

async function syncCompanyArrEffectiveTx(
  client: PoolClient,
  companyId: string,
  opts: { asOfDate: string; mode: 'exact' | 'monotonic'; subscriptionCurrency?: string },
): Promise<void> {
  await syncCompaniesArrEffectiveTx(client, [companyId], opts);
}

export interface SyncCompaniesArrFromSubscriptionsTxOptions {
  asOfDate?: string;
  includeArchived?: boolean;
  preserveManualWhenNoSubscriptions?: boolean;
  forceZeroCompanyIds?: readonly string[];
}

export interface SyncCompaniesArrFromSubscriptionsTxRow {
  company_id: string;
  currency: string;
  arr_cents: number;
  updated: boolean;
}

/**
 * Recomputes canonical effective-dated subscription-derived `crm_companies.arr_cents` for a set
 * of companies inside an existing transaction (zero DB loops). Handles exact single-currency sums
 * and deterministic FX conversion into each company's currency via `crm_fx_rates` when active
 * subscriptions span multiple currencies; fails closed (leaves `arr_cents` unchanged) if a
 * cross-currency FX pair is missing.
 */
export async function syncCompaniesArrFromSubscriptionsTx(
  client: PoolClient,
  companyIds: readonly string[],
  opts: SyncCompaniesArrFromSubscriptionsTxOptions = {},
): Promise<SyncCompaniesArrFromSubscriptionsTxRow[]> {
  const uniqueCompanyIds = [...new Set(companyIds.filter((id) => UUID_RE.test(id)))];
  if (uniqueCompanyIds.length === 0) return [];

  const effectiveAsOf = resolveAsOfDate(opts.asOfDate);
  const includeArchived = opts.includeArchived === true;
  const preserveManualWhenNoSubs = opts.preserveManualWhenNoSubscriptions === true;
  const forceZeroSet = new Set(opts.forceZeroCompanyIds ?? []);

  const compRes = await client.query<{
    id: string;
    currency: string;
    arr_cents: string | null;
    archived_at: Date | string | null;
  }>(
    `SELECT id::text AS id,
            UPPER(COALESCE(NULLIF(BTRIM(currency), ''), 'USD')) AS currency,
            arr_cents::text AS arr_cents,
            archived_at
     FROM public.crm_companies
     WHERE id = ANY($1::uuid[])`,
    [uniqueCompanyIds],
  );
  if (compRes.rows.length === 0) return [];

  const subsRes = await client.query<{
    company_id: string;
    currency: string;
    effective_status: string;
    effective_arr_cents: string;
  }>(
    `SELECT
       s.company_id::text AS company_id,
       UPPER(s.currency) AS currency,
       CASE
         WHEN s.status = 'paused' THEN
           CASE WHEN eff.event_type = 'churn' THEN 'churned' ELSE 'paused' END
         WHEN s.status = 'pending' AND s.current_arr_cents > 0 THEN
           CASE WHEN eff.event_type = 'churn' THEN 'churned' ELSE 'pending' END
         WHEN eff.id IS NULL THEN
           CASE WHEN fut.id IS NOT NULL THEN 'pending' ELSE s.status END
         WHEN eff.event_type = 'churn' THEN 'churned'
         ELSE 'active'
       END AS effective_status,
       CASE
         WHEN eff.id IS NOT NULL THEN
           CASE WHEN eff.event_type = 'churn' THEN 0::bigint ELSE eff.new_arr_cents::bigint END
         WHEN fut.id IS NOT NULL AND NOT (s.status = 'paused' OR (s.status = 'pending' AND s.current_arr_cents > 0)) THEN
           0::bigint
         ELSE s.current_arr_cents::bigint
       END::text AS effective_arr_cents
     FROM public.crm_subscriptions s
     LEFT JOIN LATERAL (
       SELECT r.id, r.event_type, r.new_arr_cents
       FROM public.crm_subscription_revisions r
       WHERE r.subscription_id = s.id
         AND r.effective_from <= $2::date
       ORDER BY (r.effective_to IS NULL OR r.effective_to >= $2::date) DESC,
                r.effective_from DESC,
                r.revision_num DESC
       LIMIT 1
     ) eff ON true
     LEFT JOIN LATERAL (
       SELECT r.id
       FROM public.crm_subscription_revisions r
       WHERE r.subscription_id = s.id
         AND r.effective_from > $2::date
       ORDER BY r.effective_from ASC, r.revision_num ASC
       LIMIT 1
     ) fut ON true
     WHERE s.company_id = ANY($1::uuid[])`,
    [uniqueCompanyIds, effectiveAsOf],
  );

  const subsByCompany = new Map<
    string,
    Array<{ currency: string; effective_status: string; effective_arr_cents: number }>
  >();
  for (const row of subsRes.rows) {
    const list = subsByCompany.get(row.company_id) ?? [];
    list.push({
      currency: row.currency.toUpperCase(),
      effective_status: row.effective_status,
      effective_arr_cents: toSafeInt(row.effective_arr_cents),
    });
    subsByCompany.set(row.company_id, list);
  }

  let needsFx = false;
  for (const comp of compRes.rows) {
    if (!includeArchived && comp.archived_at !== null) continue;
    const subs = subsByCompany.get(comp.id) ?? [];
    for (const s of subs) {
      if (s.effective_status === 'active' && s.effective_arr_cents > 0 && s.currency !== comp.currency) {
        needsFx = true;
        break;
      }
    }
    if (needsFx) break;
  }

  const fxMap = new Map<string, number>();
  if (needsFx) {
    const fxRes = await client.query<{
      from_currency: string;
      to_currency: string;
      rate_micros: string | number;
    }>(`SELECT from_currency, to_currency, rate_micros FROM public.crm_fx_rates`);
    for (const r of fxRes.rows) {
      fxMap.set(`${r.from_currency.toUpperCase()}->${r.to_currency.toUpperCase()}`, Number(r.rate_micros));
    }
  }

  const updateIds: string[] = [];
  const updateArrs: number[] = [];
  const results: SyncCompaniesArrFromSubscriptionsTxRow[] = [];

  for (const comp of compRes.rows) {
    const currentArr = comp.arr_cents === null ? null : toSafeInt(comp.arr_cents);
    if (!includeArchived && comp.archived_at !== null) {
      results.push({
        company_id: comp.id,
        currency: comp.currency,
        arr_cents: currentArr ?? 0,
        updated: false,
      });
      continue;
    }

    const allSubs = subsByCompany.get(comp.id) ?? [];
    const activeSubs = allSubs.filter((s) => s.effective_status === 'active' && s.effective_arr_cents > 0);

    let nextArr: number | null = null;
    if (allSubs.length === 0) {
      if (forceZeroSet.has(comp.id)) {
        nextArr = 0;
      } else if (!preserveManualWhenNoSubs) {
        nextArr = 0;
      }
    } else if (activeSubs.length === 0) {
      nextArr = 0;
    } else {
      const targetCcy = comp.currency;
      const allSameAsTarget = activeSubs.every((s) => s.currency === targetCcy);
      if (allSameAsTarget) {
        nextArr = activeSubs.reduce((sum, s) => sum + s.effective_arr_cents, 0);
      } else {
        const sourceCurrencies = activeSubs.map((s) => s.currency);
        const { spec, missingPairs } = buildFxSqlArrays(sourceCurrencies, targetCcy, fxMap);
        if (missingPairs.length === 0) {
          const ratioByCcy = new Map<string, { num: bigint; den: bigint }>();
          for (let i = 0; i < spec.currencies.length; i += 1) {
            ratioByCcy.set(spec.currencies[i]!, {
              num: BigInt(spec.multNums[i]!),
              den: BigInt(spec.multDens[i]!),
            });
          }
          let totalBig = 0n;
          for (const s of activeSubs) {
            const ratio = ratioByCcy.get(s.currency)!;
            totalBig += (BigInt(s.effective_arr_cents) * ratio.num + ratio.den / 2n) / ratio.den;
          }
          nextArr = Number(totalBig);
        }
      }
    }

    if (nextArr !== null && nextArr !== currentArr) {
      updateIds.push(comp.id);
      updateArrs.push(nextArr);
      results.push({
        company_id: comp.id,
        currency: comp.currency,
        arr_cents: nextArr,
        updated: true,
      });
    } else {
      results.push({
        company_id: comp.id,
        currency: comp.currency,
        arr_cents: nextArr ?? currentArr ?? 0,
        updated: false,
      });
    }
  }

  if (updateIds.length > 0) {
    await client.query(
      `UPDATE public.crm_companies c
       SET arr_cents = u.arr_cents,
           updated_at = now()
       FROM unnest($1::uuid[], $2::bigint[]) AS u(id, arr_cents)
       WHERE c.id = u.id
         AND c.arr_cents IS DISTINCT FROM u.arr_cents`,
      [updateIds, updateArrs],
    );
  }

  return results;
}

/**
 * Bulk-SQL, idempotent effective-date materialization sweep for an org under PostgreSQL 18 FORCE RLS.
 * Finds every subscription whose projected state as of `asOfDate` (including due revisions and due
 * `custom_fields._scheduled_term_updates` entries) differs from its materialized row, updates all
 * drifted subscription columns and prunes applied term updates in ONE bulk `unnest(...)` UPDATE,
 * and converges `crm_companies.arr_cents` for all affected companies in ONE bulk UPDATE (zero DB loops).
 */
export async function reconcileDueSubscriptionsAndCompanyArr(
  pool: Pool,
  orgId: string,
  asOfDate?: string,
): Promise<ReconcileSubscriptionsResult> {
  const effectiveAsOf = resolveAsOfDate(asOfDate);

  return withOrgTx(pool, orgId, async (client) => {
    const candidatesRes = await client.query<Record<string, unknown>>(
      `SELECT ${SUBSCRIPTION_SELECT_COLS}
       FROM public.crm_subscriptions s
       LEFT JOIN LATERAL (
         SELECT r.id, r.event_type, r.new_arr_cents, r.new_mrr_cents, r.seat_count, r.effective_from
         FROM public.crm_subscription_revisions r
         WHERE r.subscription_id = s.id
           AND r.effective_from <= $1::date
         ORDER BY (r.effective_to IS NULL OR r.effective_to >= $1::date) DESC,
                  r.effective_from DESC,
                  r.revision_num DESC
         LIMIT 1
       ) eff ON true
       LEFT JOIN LATERAL (
         SELECT r.id
         FROM public.crm_subscription_revisions r
         WHERE r.subscription_id = s.id
           AND r.effective_from > $1::date
         ORDER BY r.effective_from ASC, r.revision_num ASC
         LIMIT 1
       ) fut ON true
       ${scheduledTermUpdateLateralSql('$1')}
       WHERE (
         CASE
           WHEN s.status = 'paused' THEN
             CASE WHEN eff.event_type = 'churn' THEN 'churned' ELSE 'paused' END
           WHEN s.status = 'pending' AND s.current_arr_cents > 0 THEN
             CASE WHEN eff.event_type = 'churn' THEN 'churned' ELSE 'pending' END
           WHEN eff.id IS NULL THEN
             CASE WHEN fut.id IS NOT NULL THEN 'pending' ELSE s.status END
           WHEN eff.event_type = 'churn' THEN 'churned'
           ELSE 'active'
         END IS DISTINCT FROM s.status
         OR (
           CASE
             WHEN eff.id IS NOT NULL THEN
               CASE WHEN eff.event_type = 'churn' THEN 0::bigint ELSE eff.new_arr_cents::bigint END
             WHEN fut.id IS NOT NULL AND NOT (s.status = 'paused' OR (s.status = 'pending' AND s.current_arr_cents > 0)) THEN
               0::bigint
             ELSE s.current_arr_cents::bigint
           END
         ) IS DISTINCT FROM s.current_arr_cents
         OR (
           CASE
             WHEN eff.id IS NOT NULL THEN
               CASE WHEN eff.event_type = 'churn' THEN 0::bigint ELSE eff.new_mrr_cents::bigint END
             WHEN fut.id IS NOT NULL AND NOT (s.status = 'paused' OR (s.status = 'pending' AND s.current_arr_cents > 0)) THEN
               0::bigint
             ELSE s.current_mrr_cents::bigint
           END
         ) IS DISTINCT FROM s.current_mrr_cents
         OR (
           CASE
             WHEN eff.id IS NOT NULL THEN COALESCE(eff.seat_count, s.seat_count)
             WHEN fut.id IS NOT NULL AND NOT (s.status = 'paused' OR (s.status = 'pending' AND s.current_arr_cents > 0)) THEN
               NULL::int
             ELSE s.seat_count
           END
         ) IS DISTINCT FROM s.seat_count
         OR (
           CASE
             WHEN eff.id IS NOT NULL AND eff.event_type = 'churn' THEN eff.effective_from
             WHEN eff.id IS NULL AND fut.id IS NULL AND s.status = 'churned' THEN s.churned_on
             ELSE NULL::date
           END
         ) IS DISTINCT FROM s.churned_on
         OR sched_term.current_term_start IS NOT NULL
       )
       ORDER BY s.id ASC
       FOR UPDATE OF s SKIP LOCKED`,
      [effectiveAsOf],
    );

    if (candidatesRes.rows.length === 0) {
      return {
        org_id: orgId,
        as_of_date: effectiveAsOf,
        subscriptions_reconciled: 0,
        companies_synced: 0,
        reconciled_subscription_ids: [],
        synced_company_ids: [],
      };
    }

    const candidates = candidatesRes.rows.map(mapSubscriptionRow);
    const candidateIds = candidates.map((c) => c.id);

    const revsRes = await client.query<Record<string, unknown>>(
      `SELECT ${REVISION_SELECT_COLS}
       FROM public.crm_subscription_revisions r
       WHERE r.subscription_id = ANY($1::uuid[])
       ORDER BY r.subscription_id ASC, r.revision_num ASC`,
      [candidateIds],
    );
    const revsBySubId = new Map<string, SubscriptionRevisionRecord[]>();
    for (const row of revsRes.rows) {
      const rev = mapRevisionRow(row);
      const list = revsBySubId.get(rev.subscription_id) ?? [];
      list.push(rev);
      revsBySubId.set(rev.subscription_id, list);
    }

    const ids: string[] = [];
    const statuses: string[] = [];
    const arrs: number[] = [];
    const mrrs: number[] = [];
    const intervals: string[] = [];
    const seats: Array<number | null> = [];
    const termStarts: string[] = [];
    const termEnds: string[] = [];
    const planNames: string[] = [];
    const churnedOns: Array<string | null> = [];
    const churnReasons: Array<string | null> = [];
    const customFieldsJsons: string[] = [];
    const affectedCompanyIds: string[] = [];

    for (const sub of candidates) {
      const revs = revsBySubId.get(sub.id) ?? [];
      const projected = projectSubscriptionStateAsOf(revs, effectiveAsOf, {
        status: sub.status,
        billing_interval: sub.billing_interval,
        current_arr_cents: sub.current_arr_cents,
        current_mrr_cents: sub.current_mrr_cents,
        seat_count: sub.seat_count,
        current_term_start: sub.current_term_start,
        current_term_end: sub.current_term_end,
        plan_name: sub.plan_name,
        churn_reason_code: sub.churn_reason_code,
        custom_fields: sub.custom_fields,
      });
      const termSplit = resolveScheduledTermUpdatesAsOf(sub.custom_fields, effectiveAsOf);
      const nextCustomFields = termSplit.hasDueEntries
        ? withScheduledTermUpdates(sub.custom_fields, termSplit.remaining)
        : sub.custom_fields;
      const nextTermStart = projected.current_term_start ?? sub.current_term_start;
      const nextTermEnd = projected.current_term_end ?? sub.current_term_end;
      const nextPlanName = projected.plan_name ?? sub.plan_name;
      const hasScheduledChurn = projected.scheduled_revisions.some((r) => r.event_type === 'churn');
      const nextChurnReason =
        projected.status === 'churned'
          ? projected.churn_reason_code
          : hasScheduledChurn
            ? sub.churn_reason_code
            : null;

      const changed =
        projected.status !== sub.status ||
        projected.current_arr_cents !== sub.current_arr_cents ||
        projected.current_mrr_cents !== sub.current_mrr_cents ||
        projected.billing_interval !== sub.billing_interval ||
        projected.seat_count !== sub.seat_count ||
        nextTermStart !== sub.current_term_start ||
        nextTermEnd !== sub.current_term_end ||
        nextPlanName !== sub.plan_name ||
        projected.churned_on !== sub.churned_on ||
        nextChurnReason !== sub.churn_reason_code ||
        termSplit.hasDueEntries;

      if (!changed) continue;

      ids.push(sub.id);
      statuses.push(projected.status);
      arrs.push(projected.current_arr_cents);
      mrrs.push(projected.current_mrr_cents);
      intervals.push(projected.billing_interval);
      seats.push(projected.seat_count);
      termStarts.push(nextTermStart);
      termEnds.push(nextTermEnd);
      planNames.push(nextPlanName);
      churnedOns.push(projected.churned_on);
      churnReasons.push(nextChurnReason);
      customFieldsJsons.push(JSON.stringify(nextCustomFields));
      affectedCompanyIds.push(sub.company_id);
    }

    if (ids.length === 0) {
      return {
        org_id: orgId,
        as_of_date: effectiveAsOf,
        subscriptions_reconciled: 0,
        companies_synced: 0,
        reconciled_subscription_ids: [],
        synced_company_ids: [],
      };
    }

    await client.query(
      `UPDATE public.crm_subscriptions s
       SET status = u.status,
           current_arr_cents = u.current_arr_cents,
           current_mrr_cents = u.current_mrr_cents,
           billing_interval = u.billing_interval,
           seat_count = u.seat_count,
           current_term_start = u.current_term_start,
           current_term_end = u.current_term_end,
           plan_name = u.plan_name,
           churned_on = u.churned_on,
           churn_reason_code = u.churn_reason_code,
           custom_fields = u.custom_fields,
           updated_at = now()
       FROM unnest(
         $1::uuid[],
         $2::text[],
         $3::bigint[],
         $4::bigint[],
         $5::text[],
         $6::int[],
         $7::date[],
         $8::date[],
         $9::text[],
         $10::date[],
         $11::text[],
         $12::jsonb[]
       ) AS u(
         id,
         status,
         current_arr_cents,
         current_mrr_cents,
         billing_interval,
         seat_count,
         current_term_start,
         current_term_end,
         plan_name,
         churned_on,
         churn_reason_code,
         custom_fields
       )
       WHERE s.id = u.id`,
      [
        ids,
        statuses,
        arrs,
        mrrs,
        intervals,
        seats,
        termStarts,
        termEnds,
        planNames,
        churnedOns,
        churnReasons,
        customFieldsJsons,
      ],
    );

    const syncedCompanyIds = await syncCompaniesArrEffectiveTx(client, affectedCompanyIds, {
      asOfDate: effectiveAsOf,
      mode: 'exact',
    });

    return {
      org_id: orgId,
      as_of_date: effectiveAsOf,
      subscriptions_reconciled: ids.length,
      companies_synced: syncedCompanyIds.length,
      reconciled_subscription_ids: ids,
      synced_company_ids: syncedCompanyIds,
    };
  });
}

export async function syncCompanyArrFromSubscriptions(
  pool: Pool,
  ctx: ActorContext,
  companyIdRaw: string,
  opts: SyncCompanyArrOptions = {},
): Promise<{ company_id: string; as_of_date: string; arr_cents: number }> {
  const companyId = assertUuid(companyIdRaw, 'company_id');
  const asOfDate = resolveAsOfDate(opts.asOfDate);
  const mode = opts.mode ?? 'exact';
  const subscriptionCurrency = opts.subscriptionCurrency
    ? assertValidCurrency(opts.subscriptionCurrency, 'subscriptionCurrency')
    : undefined;

  return withOrgTx(pool, ctx.orgId, async (client) => {
    await syncCompanyArrEffectiveTx(client, companyId, {
      asOfDate,
      mode,
      subscriptionCurrency,
    });
    const res = await client.query<{ arr_cents: string | null }>(
      `SELECT arr_cents::text AS arr_cents FROM public.crm_companies WHERE id = $1::uuid LIMIT 1`,
      [companyId],
    );
    if (!res.rows[0]) {
      throw new CrmDomainError(404, 'COMPANY_NOT_FOUND', `Company '${companyId}' not found`);
    }
    return {
      company_id: companyId,
      as_of_date: asOfDate,
      arr_cents: toSafeInt(res.rows[0].arr_cents),
    };
  });
}

/**
 * Atomically materializes or revises a canonical subscription from an accepted quote inside the
 * caller's transaction. Idempotent via `crm_sub_revisions_source_quote_uidx` (`source_quote_id`).
 * Pure one-time quotes (`recurring_arr_cents === 0`) create NO subscription row.
 */
export async function materializeSubscriptionFromQuoteTx(
  client: PoolClient,
  orgId: string,
  input: MaterializeSubscriptionFromQuoteInput,
): Promise<MaterializeSubscriptionFromQuoteResult> {
  const quoteId = assertUuid(input.quoteId, 'quoteId');
  const dealId = assertUuid(input.dealId, 'dealId');
  const companyId = assertUuid(input.companyId, 'companyId');
  const primaryPersonId = input.primaryPersonId ? assertUuid(input.primaryPersonId, 'primaryPersonId') : null;
  const currency = assertValidCurrency(input.currency, 'currency');
  const actorId = input.actorId.trim() || 'system';
  const signedDate = isoDateFromTimestamp(input.signedAtIso);
  const asOfDate = resolveAsOfDate(input.asOfDate);
  const breakdown = computeRecurringBreakdownFromLineItems(input.lineItems);

  // 1. Idempotency check on source_quote_id
  const existingRevRes = await client.query<Record<string, unknown>>(
    `SELECT ${REVISION_SELECT_COLS}
     FROM public.crm_subscription_revisions r
     WHERE r.org_id = $1
       AND r.source_quote_id = $2::uuid
     LIMIT 1`,
    [orgId, quoteId],
  );
  if (existingRevRes.rows[0]) {
    const rev = mapRevisionRow(existingRevRes.rows[0]);
    const subRes = await client.query<Record<string, unknown>>(
      `SELECT ${SUBSCRIPTION_SELECT_COLS}
       FROM public.crm_subscriptions s
       WHERE s.id = $1::uuid
       LIMIT 1`,
      [rev.subscription_id],
    );
    const allRevsRes = await client.query<Record<string, unknown>>(
      `SELECT ${REVISION_SELECT_COLS}
       FROM public.crm_subscription_revisions r
       WHERE r.subscription_id = $1::uuid
       ORDER BY r.revision_num ASC`,
      [rev.subscription_id],
    );
    const allRevs = allRevsRes.rows.map(mapRevisionRow);
    return {
      materialized: true,
      alreadyExisted: true,
      subscription: subRes.rows[0]
        ? applyProjectedStateToSubscription(mapSubscriptionRow(subRes.rows[0]), allRevs, asOfDate)
        : null,
      revision: rev,
      recurring_arr_cents: rev.new_arr_cents,
      recurring_mrr_cents: rev.new_mrr_cents,
      one_time_cents: rev.one_time_cents,
    };
  }

  // 2. Pure one-time quotes MUST NOT create a subscription row or inflate ARR
  if (breakdown.recurring_arr_cents <= 0) {
    return {
      materialized: false,
      alreadyExisted: false,
      reason: 'no_recurring_line_items',
      subscription: null,
      revision: null,
      recurring_arr_cents: 0,
      recurring_mrr_cents: 0,
      one_time_cents: breakdown.one_time_cents,
    };
  }

  // 3. Locate existing subscription under FOR UPDATE when targeting an existing contract
  const externalKey = input.externalContractKey?.trim() ? input.externalContractKey.trim() : null;
  const requestedSubId =
    input.existingSubscriptionId && UUID_RE.test(input.existingSubscriptionId.trim())
      ? input.existingSubscriptionId.trim()
      : null;

  let existingSubRow: Record<string, unknown> | null = null;
  if (requestedSubId) {
    const lockRes = await client.query<Record<string, unknown>>(
      `SELECT ${SUBSCRIPTION_SELECT_COLS}
       FROM public.crm_subscriptions s
       WHERE s.id = $1::uuid
       FOR UPDATE`,
      [requestedSubId],
    );
    const candidate = lockRes.rows[0] ?? null;
    if (candidate) {
      if (String(candidate.company_id) !== companyId) {
        throw new CrmDomainError(
          409,
          'SUBSCRIPTION_COMPANY_MISMATCH',
          `Subscription '${requestedSubId}' belongs to a different company`,
        );
      }
      if (String(candidate.currency).toUpperCase() !== currency) {
        throw new CrmDomainError(
          409,
          'SUBSCRIPTION_CURRENCY_MISMATCH',
          `Subscription '${requestedSubId}' uses ${String(candidate.currency)}, cannot apply ${currency} quote`,
        );
      }
      existingSubRow = candidate;
    }
  } else if (externalKey) {
    const lockRes = await client.query<Record<string, unknown>>(
      `SELECT ${SUBSCRIPTION_SELECT_COLS}
       FROM public.crm_subscriptions s
       WHERE s.org_id = $1
         AND s.external_contract_key = $2
       FOR UPDATE`,
      [orgId, externalKey],
    );
    const candidate = lockRes.rows[0] ?? null;
    if (candidate) {
      if (String(candidate.company_id) !== companyId) {
        throw new CrmDomainError(
          409,
          'SUBSCRIPTION_COMPANY_MISMATCH',
          `Contract key '${externalKey}' belongs to a different company`,
        );
      }
      if (String(candidate.currency).toUpperCase() !== currency) {
        throw new CrmDomainError(
          409,
          'SUBSCRIPTION_CURRENCY_MISMATCH',
          `Contract key '${externalKey}' uses ${String(candidate.currency)}, cannot apply ${currency} quote`,
        );
      }
      existingSubRow = candidate;
    }
  }

  const termEnd = computeSubscriptionTermEnd(signedDate, breakdown.billing_interval);
  const planName = (
    input.planName?.trim() ||
    String(breakdown.snapshot.find((li) => li.billing_interval !== 'one_time')?.name ?? 'Subscription Plan')
  ).slice(0, 256);

  if (!existingSubRow) {
    const isFutureStart = signedDate > asOfDate;
    const subInsert = await client.query<Record<string, unknown>>(
      `INSERT INTO public.crm_subscriptions (
         org_id,
         company_id,
         primary_person_id,
         origin_deal_id,
         latest_quote_id,
         external_contract_key,
         plan_name,
         currency,
         billing_interval,
         status,
         current_arr_cents,
         current_mrr_cents,
         started_on,
         current_term_start,
         current_term_end,
         auto_renew,
         owner_id
       )
       VALUES ($1, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7, $8, $9, $10, $11::bigint, $12::bigint, $13::date, $13::date, $14::date, true, $15)
       RETURNING ${SUBSCRIPTION_SELECT_COLS.replace(/\bs\./g, '')}`,
      [
        orgId,
        companyId,
        primaryPersonId,
        dealId,
        quoteId,
        externalKey,
        planName,
        currency,
        breakdown.billing_interval,
        isFutureStart ? 'pending' : 'active',
        isFutureStart ? 0 : breakdown.recurring_arr_cents,
        isFutureStart ? 0 : breakdown.recurring_mrr_cents,
        signedDate,
        termEnd,
        input.ownerId ?? null,
      ],
    );
    const rawSub = mapSubscriptionRow(subInsert.rows[0]!);

    const revInsert = await client.query<Record<string, unknown>>(
      `INSERT INTO public.crm_subscription_revisions (
         org_id,
         subscription_id,
         revision_num,
         event_type,
         effective_from,
         effective_to,
         currency,
         previous_arr_cents,
         new_arr_cents,
         previous_mrr_cents,
         new_mrr_cents,
         one_time_cents,
         source_deal_id,
         source_quote_id,
         line_items_snapshot_json,
         notes,
         created_by
       )
       VALUES ($1, $2::uuid, 1, 'new', $3::date, NULL, $4, 0, $5::bigint, 0, $6::bigint, $7::bigint, $8::uuid, $9::uuid, $10::jsonb, $11, $12)
       RETURNING ${REVISION_SELECT_COLS.replace(/\br\./g, '')}`,
      [
        orgId,
        rawSub.id,
        signedDate,
        currency,
        breakdown.recurring_arr_cents,
        breakdown.recurring_mrr_cents,
        breakdown.one_time_cents,
        dealId,
        quoteId,
        JSON.stringify(breakdown.snapshot),
        `Materialized automatically from accepted quote ${quoteId}`,
        actorId,
      ],
    );
    const rev = mapRevisionRow(revInsert.rows[0]!);

    await syncCompanyArrEffectiveTx(client, companyId, { asOfDate, mode: 'monotonic' });

    return {
      materialized: true,
      alreadyExisted: false,
      subscription: applyProjectedStateToSubscription(rawSub, [rev], asOfDate),
      revision: rev,
      recurring_arr_cents: breakdown.recurring_arr_cents,
      recurring_mrr_cents: breakdown.recurring_mrr_cents,
      one_time_cents: breakdown.one_time_cents,
    };
  }

  // Existing subscription found under FOR UPDATE: close prior revision & insert next revision cleanly
  const existingSub = mapSubscriptionRow(existingSubRow);
  const latestRevRes = await client.query<Record<string, unknown>>(
    `SELECT ${REVISION_SELECT_COLS}
     FROM public.crm_subscription_revisions r
     WHERE r.subscription_id = $1::uuid
     ORDER BY r.revision_num DESC
     LIMIT 1
     FOR UPDATE`,
    [existingSub.id],
  );
  const priorRev = latestRevRes.rows[0] ? mapRevisionRow(latestRevRes.rows[0]) : null;
  const previousArr = priorRev ? priorRev.new_arr_cents : existingSub.current_arr_cents;
  const previousMrr = priorRev ? priorRev.new_mrr_cents : existingSub.current_mrr_cents;
  const nextRevisionNum = priorRev ? priorRev.revision_num + 1 : 1;

  // Guard effective_from continuity against clock skew on quote write-through
  const effectiveFrom =
    priorRev && signedDate < priorRev.effective_from ? priorRev.effective_from : signedDate;

  const isChurnedAtPrior = priorRev
    ? priorRev.event_type === 'churn' || priorRev.new_arr_cents === 0
    : existingSub.status === 'churned' || previousArr === 0;
  let eventType: SubscriptionRevisionEventType;
  if (isChurnedAtPrior) {
    eventType = 'reactivation';
  } else if (breakdown.recurring_arr_cents > previousArr) {
    eventType = 'expansion';
  } else if (breakdown.recurring_arr_cents < previousArr) {
    eventType = 'contraction';
  } else {
    eventType = 'renewal';
  }

  if (priorRev) {
    const dayBefore = addUtcDays(effectiveFrom, -1);
    const closedEffectiveTo = dayBefore >= priorRev.effective_from ? dayBefore : priorRev.effective_from;
    await client.query(
      `UPDATE public.crm_subscription_revisions
       SET effective_to = $2::date
       WHERE id = $1::uuid`,
      [priorRev.id, closedEffectiveTo],
    );
  }

  const revInsert = await client.query<Record<string, unknown>>(
    `INSERT INTO public.crm_subscription_revisions (
       org_id,
       subscription_id,
       revision_num,
       event_type,
       effective_from,
       effective_to,
       currency,
       previous_arr_cents,
       new_arr_cents,
       previous_mrr_cents,
       new_mrr_cents,
       one_time_cents,
       source_deal_id,
       source_quote_id,
       line_items_snapshot_json,
       notes,
       created_by
     )
     VALUES ($1, $2::uuid, $3, $4, $5::date, NULL, $6, $7::bigint, $8::bigint, $9::bigint, $10::bigint, $11::bigint, $12::uuid, $13::uuid, $14::jsonb, $15, $16)
     RETURNING ${REVISION_SELECT_COLS.replace(/\br\./g, '')}`,
    [
      orgId,
      existingSub.id,
      nextRevisionNum,
      eventType,
      effectiveFrom,
      currency,
      previousArr,
      breakdown.recurring_arr_cents,
      previousMrr,
      breakdown.recurring_mrr_cents,
      breakdown.one_time_cents,
      dealId,
      quoteId,
      JSON.stringify(breakdown.snapshot),
      `Materialized ${eventType} revision from accepted quote ${quoteId}`,
      actorId,
    ],
  );
  const rev = mapRevisionRow(revInsert.rows[0]!);

  const allRevsRes = await client.query<Record<string, unknown>>(
    `SELECT ${REVISION_SELECT_COLS}
     FROM public.crm_subscription_revisions r
     WHERE r.subscription_id = $1::uuid
     ORDER BY r.revision_num ASC`,
    [existingSub.id],
  );
  const allRevs = allRevsRes.rows.map(mapRevisionRow);
  const isEffectiveNow = effectiveFrom <= asOfDate;
  const projected = projectSubscriptionStateAsOf(allRevs, asOfDate, {
    status: existingSub.status,
    billing_interval: isEffectiveNow ? breakdown.billing_interval : existingSub.billing_interval,
    current_arr_cents: existingSub.current_arr_cents,
    current_mrr_cents: existingSub.current_mrr_cents,
    seat_count: existingSub.seat_count,
    current_term_start: existingSub.current_term_start,
    current_term_end: existingSub.current_term_end,
    plan_name: existingSub.plan_name,
    churn_reason_code: existingSub.churn_reason_code,
    custom_fields: existingSub.custom_fields,
  });

  const asOfTermSplit = resolveScheduledTermUpdatesAsOf(existingSub.custom_fields, asOfDate);
  const nextScheduledMap: Record<string, ScheduledTermUpdateEntry> = { ...asOfTermSplit.remaining };
  if (!isEffectiveNow) {
    nextScheduledMap[effectiveFrom] = {
      current_term_start: effectiveFrom,
      current_term_end: computeSubscriptionTermEnd(effectiveFrom, breakdown.billing_interval),
      billing_interval: breakdown.billing_interval,
      plan_name: planName,
    };
  }
  const nextCustomFields = withScheduledTermUpdates(existingSub.custom_fields, nextScheduledMap);

  const subUpdate = await client.query<Record<string, unknown>>(
    `UPDATE public.crm_subscriptions
     SET status = $2,
         latest_quote_id = COALESCE($3::uuid, latest_quote_id),
         plan_name = $4,
         billing_interval = $5,
         current_arr_cents = $6::bigint,
         current_mrr_cents = $7::bigint,
         current_term_start = $8::date,
         current_term_end = $9::date,
         churned_on = $10::date,
         churn_reason_code = $11,
         custom_fields = $12::jsonb,
         updated_at = now()
     WHERE id = $1::uuid
     RETURNING ${SUBSCRIPTION_SELECT_COLS.replace(/\bs\./g, '')}`,
    [
      existingSub.id,
      projected.status,
      quoteId,
      isEffectiveNow ? planName : (projected.plan_name ?? existingSub.plan_name),
      projected.billing_interval,
      projected.current_arr_cents,
      projected.current_mrr_cents,
      isEffectiveNow ? effectiveFrom : (projected.current_term_start ?? existingSub.current_term_start),
      isEffectiveNow
        ? computeSubscriptionTermEnd(effectiveFrom, breakdown.billing_interval)
        : (projected.current_term_end ?? existingSub.current_term_end),
      projected.churned_on,
      projected.churn_reason_code,
      JSON.stringify(nextCustomFields),
    ],
  );
  const updatedSub = mapSubscriptionRow(subUpdate.rows[0]!);

  await syncCompanyArrEffectiveTx(client, companyId, {
    asOfDate,
    mode: 'exact',
    subscriptionCurrency: currency,
  });

  return {
    materialized: true,
    alreadyExisted: false,
    subscription: {
      ...updatedSub,
      scheduled_revision: projected.scheduled_revision,
    },
    revision: rev,
    recurring_arr_cents: breakdown.recurring_arr_cents,
    recurring_mrr_cents: breakdown.recurring_mrr_cents,
    one_time_cents: breakdown.one_time_cents,
  };
}

async function resolveAllowedTeamOwnersTx(
  client: PoolClient,
  actorId: string,
  teamMemberIds: readonly string[] = [],
): Promise<Set<string>> {
  const allowed = new Set<string>([actorId]);
  for (const id of teamMemberIds) {
    if (typeof id === 'string' && id.trim()) allowed.add(id.trim());
  }
  const peerRes = await client.query<{ user_id: string }>(
    `SELECT DISTINCT peer.user_id
     FROM public.crm_team_members me
     JOIN public.crm_team_members peer
       ON peer.org_id = me.org_id AND peer.team_id = me.team_id
     WHERE me.user_id = $1::text`,
    [actorId],
  );
  for (const row of peerRes.rows) {
    if (row.user_id) allowed.add(row.user_id);
  }
  return allowed;
}

function matchesOwnerScope(
  ownerId: string | null | undefined,
  rowScope: 'all' | 'team' | 'owned',
  actorId: string,
  allowedTeamOwners: ReadonlySet<string>,
): boolean {
  if (rowScope === 'all') return true;
  if (typeof ownerId !== 'string' || ownerId.trim() === '') return false;
  if (ownerId === actorId) return true;
  return rowScope === 'team' && allowedTeamOwners.has(ownerId);
}

async function resolveSubscriptionCreateTargetTx(
  client: PoolClient,
  companyId: string,
  originDealId: string | null,
  requestedOwnerId: string | null | undefined,
  fallbackActorId: string,
  rbacScope?: SubscriptionRbacScope,
): Promise<{ effectiveOwnerId: string }> {
  const compRes = await client.query<{ id: string; owner_id: string | null }>(
    `SELECT id, owner_id FROM public.crm_companies WHERE id = $1::uuid AND archived_at IS NULL LIMIT 1`,
    [companyId],
  );
  const compRow = compRes.rows[0];
  if (!compRow) {
    throw new CrmDomainError(404, 'COMPANY_NOT_FOUND', `Company '${companyId}' not found`);
  }

  if (!rbacScope) {
    return { effectiveOwnerId: requestedOwnerId?.trim() || fallbackActorId };
  }

  const needsTeam = rbacScope.dealRowScope === 'team' || rbacScope.companyRowScope === 'team';
  const allowedTeamOwners = needsTeam
    ? await resolveAllowedTeamOwnersTx(client, rbacScope.actorId, rbacScope.teamMemberIds)
    : new Set<string>([rbacScope.actorId]);

  if (!matchesOwnerScope(compRow.owner_id, rbacScope.companyRowScope, rbacScope.actorId, allowedTeamOwners)) {
    throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', `Role policy restricts access to company '${companyId}'`);
  }
  if (
    rbacScope.dealRowScope !== 'all' &&
    typeof compRow.owner_id === 'string' &&
    compRow.owner_id.trim() !== '' &&
    !matchesOwnerScope(compRow.owner_id, rbacScope.dealRowScope, rbacScope.actorId, allowedTeamOwners)
  ) {
    throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', `Role policy restricts creating subscriptions on company '${companyId}'`);
  }

  if (originDealId && rbacScope.dealRowScope !== 'all') {
    const dealRes = await client.query<{ owner_id: string | null }>(
      `SELECT owner_id FROM public.crm_deals WHERE id = $1::uuid AND archived_at IS NULL LIMIT 1`,
      [originDealId],
    );
    const dealRow = dealRes.rows[0];
    if (dealRow && !matchesOwnerScope(dealRow.owner_id, rbacScope.dealRowScope, rbacScope.actorId, allowedTeamOwners)) {
      throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', `Role policy restricts access to deal '${originDealId}'`);
    }
  }

  if (rbacScope.dealRowScope === 'owned') {
    return { effectiveOwnerId: rbacScope.actorId };
  }
  const trimmedOwner = requestedOwnerId?.trim() || rbacScope.actorId;
  if (
    rbacScope.dealRowScope === 'team' &&
    !matchesOwnerScope(trimmedOwner, 'team', rbacScope.actorId, allowedTeamOwners)
  ) {
    throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', 'Role policy restricts assigning subscription owner outside team scope');
  }
  return { effectiveOwnerId: trimmedOwner };
}

export async function assertSubscriptionCreateTargetAccessible(
  pool: Pool,
  ctx: ActorContext,
  companyIdRaw: string,
  originDealIdRaw: string | null | undefined,
  requestedOwnerId: string | null | undefined,
  rbacScope: SubscriptionRbacScope,
): Promise<{ effectiveOwnerId: string }> {
  const companyId = assertUuid(companyIdRaw, 'company_id');
  const originDealId = originDealIdRaw ? assertUuid(originDealIdRaw, 'origin_deal_id') : null;
  const fallbackActorId = ctx.actorId?.trim() || 'system';
  return withOrgRead(pool, ctx.orgId, (client) =>
    resolveSubscriptionCreateTargetTx(client, companyId, originDealId, requestedOwnerId, fallbackActorId, rbacScope),
  );
}

async function assertSubscriptionRowScopeTx(
  client: PoolClient,
  subscriptionId: string,
  subscriptionOwnerId: string | null,
  companyOwnerId: string | null,
  rbacScope?: SubscriptionRbacScope,
): Promise<void> {
  if (!rbacScope) return;
  if (rbacScope.dealRowScope === 'all' && rbacScope.companyRowScope === 'all') return;
  const needsTeam = rbacScope.dealRowScope === 'team' || rbacScope.companyRowScope === 'team';
  const allowedTeamOwners = needsTeam
    ? await resolveAllowedTeamOwnersTx(client, rbacScope.actorId, rbacScope.teamMemberIds)
    : new Set<string>([rbacScope.actorId]);

  if (
    !matchesOwnerScope(subscriptionOwnerId, rbacScope.dealRowScope, rbacScope.actorId, allowedTeamOwners) ||
    !matchesOwnerScope(companyOwnerId, rbacScope.companyRowScope, rbacScope.actorId, allowedTeamOwners)
  ) {
    throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', `Role policy restricts access to subscription '${subscriptionId}'`);
  }
}

export async function assertSubscriptionAccessible(
  pool: Pool,
  ctx: ActorContext,
  subscriptionIdRaw: string,
  rbacScope: SubscriptionRbacScope,
): Promise<void> {
  const subscriptionId = assertUuid(subscriptionIdRaw, 'subscription_id');
  await withOrgRead(pool, ctx.orgId, async (client) => {
    const res = await client.query<{ owner_id: string | null; company_owner_id: string | null }>(
      `SELECT s.owner_id, c.owner_id AS company_owner_id
       FROM public.crm_subscriptions s
       LEFT JOIN public.crm_companies c ON c.id = s.company_id AND c.archived_at IS NULL
       WHERE s.id = $1::uuid
       LIMIT 1`,
      [subscriptionId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new CrmDomainError(404, 'SUBSCRIPTION_NOT_FOUND', `Subscription '${subscriptionId}' not found`);
    }
    await assertSubscriptionRowScopeTx(client, subscriptionId, row.owner_id, row.company_owner_id, rbacScope);
  });
}

export async function createSubscription(
  pool: Pool,
  ctx: ActorContext,
  input: CreateSubscriptionRequest,
  opts: CreateSubscriptionOptions = {},
): Promise<{ subscription: ProjectedSubscriptionRecord; revision: SubscriptionRevisionRecord; alreadyExisted: boolean }> {
  const companyId = assertUuid(input.company_id, 'company_id');
  const originDealId = input.origin_deal_id ? assertUuid(input.origin_deal_id, 'origin_deal_id') : null;
  const currency = assertValidCurrency(input.currency, 'currency');
  const startedOn = assertValidIsoDate(input.started_on, 'started_on');
  const termStart = assertValidIsoDate(input.current_term_start, 'current_term_start');
  const termEnd = assertValidIsoDate(input.current_term_end, 'current_term_end');
  const asOfDate = resolveAsOfDate(opts.asOfDate);
  if (termEnd < termStart) {
    throw new CrmDomainError(422, 'INVALID_TERM_DATES', 'current_term_end must be on or after current_term_start');
  }
  const requestedStatus = input.status ?? 'active';
  const churnedOn = input.churned_on ? assertValidIsoDate(input.churned_on, 'churned_on') : null;
  if (requestedStatus === 'churned' && (input.current_arr_cents !== 0 || input.current_mrr_cents !== 0)) {
    throw new CrmDomainError(
      422,
      'INVALID_SUBSCRIPTION_STATE',
      'Churned subscriptions must have current_arr_cents = 0 and current_mrr_cents = 0',
    );
  }
  const isFutureScheduledActive = requestedStatus === 'active' && startedOn > asOfDate;
  const storedStatus: SubscriptionStatus = isFutureScheduledActive ? 'pending' : requestedStatus;
  const storedArrCents = isFutureScheduledActive ? 0 : input.current_arr_cents;
  const storedMrrCents = isFutureScheduledActive ? 0 : input.current_mrr_cents;
  const actorId = ctx.actorId?.trim() || 'system';
  const externalKey = input.external_contract_key?.trim() ? input.external_contract_key.trim() : null;
  const warrantActionId = opts.warrantActionId?.trim() || null;

  return withOrgTx(pool, ctx.orgId, async (client) => {
    const { effectiveOwnerId } = await resolveSubscriptionCreateTargetTx(
      client,
      companyId,
      originDealId,
      input.owner_id,
      actorId,
      opts.rbacScope,
    );

    if (warrantActionId) {
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [
        `${ctx.orgId}:sub_create:${warrantActionId}`,
      ]);
      const priorWarrantRes = await client.query<{ subscription_id: string | null; revision_id: string | null }>(
        `SELECT record_id::text AS subscription_id, field_changes_json->>'revision_id' AS revision_id
         FROM public.crm_audit_events
         WHERE object_slug = 'subscription'
           AND action = 'subscription.created'
           AND field_changes_json->>'warrant_action_id' = $1::text
         ORDER BY occurred_at DESC
         LIMIT 1`,
        [warrantActionId],
      );
      const priorSubId = priorWarrantRes.rows[0]?.subscription_id;
      if (priorSubId && UUID_RE.test(priorSubId)) {
        const existingSubRes = await client.query<Record<string, unknown>>(
          `SELECT ${SUBSCRIPTION_SELECT_COLS}
           FROM public.crm_subscriptions s
           WHERE s.id = $1::uuid
           LIMIT 1`,
          [priorSubId],
        );
        const priorRevId = priorWarrantRes.rows[0]?.revision_id;
        const existingRevRes =
          priorRevId && UUID_RE.test(priorRevId)
            ? await client.query<Record<string, unknown>>(
                `SELECT ${REVISION_SELECT_COLS}
                 FROM public.crm_subscription_revisions r
                 WHERE r.id = $1::uuid
                 LIMIT 1`,
                [priorRevId],
              )
            : await client.query<Record<string, unknown>>(
                `SELECT ${REVISION_SELECT_COLS}
                 FROM public.crm_subscription_revisions r
                 WHERE r.subscription_id = $1::uuid
                 ORDER BY r.revision_num ASC
                 LIMIT 1`,
                [priorSubId],
              );
        if (existingSubRes.rows[0] && existingRevRes.rows[0]) {
          const allRevsRes = await client.query<Record<string, unknown>>(
            `SELECT ${REVISION_SELECT_COLS}
             FROM public.crm_subscription_revisions r
             WHERE r.subscription_id = $1::uuid
             ORDER BY r.revision_num ASC`,
            [priorSubId],
          );
          const allRevs = allRevsRes.rows.map(mapRevisionRow);
          return {
            subscription: applyProjectedStateToSubscription(
              mapSubscriptionRow(existingSubRes.rows[0]),
              allRevs,
              asOfDate,
            ),
            revision: mapRevisionRow(existingRevRes.rows[0]),
            alreadyExisted: true,
          };
        }
      }
    }

    let subRow: Record<string, unknown>;
    try {
      const subRes = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_subscriptions (
           org_id,
           company_id,
           primary_person_id,
           origin_deal_id,
           latest_quote_id,
           external_contract_key,
           plan_name,
           currency,
           billing_interval,
           status,
           current_arr_cents,
           current_mrr_cents,
           seat_count,
           started_on,
           current_term_start,
           current_term_end,
           auto_renew,
           churned_on,
           churn_reason_code,
           owner_id,
           custom_fields
         )
         VALUES (
           $1, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7, $8, $9, $10,
           $11::bigint, $12::bigint, $13, $14::date, $15::date, $16::date,
           $17, $18::date, $19, $20, $21::jsonb
         )
         RETURNING ${SUBSCRIPTION_SELECT_COLS.replace(/\bs\./g, '')}`,
        [
          ctx.orgId,
          companyId,
          input.primary_person_id ?? null,
          originDealId,
          input.latest_quote_id ?? null,
          externalKey,
          input.plan_name.trim(),
          currency,
          input.billing_interval,
          storedStatus,
          storedArrCents,
          storedMrrCents,
          input.seat_count ?? null,
          startedOn,
          termStart,
          termEnd,
          input.auto_renew ?? true,
          churnedOn,
          input.churn_reason_code ?? null,
          effectiveOwnerId,
          JSON.stringify(input.custom_fields ?? {}),
        ],
      );
      subRow = subRes.rows[0]!;
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        throw new CrmDomainError(
          409,
          'DUPLICATE_SUBSCRIPTION',
          `Subscription with external_contract_key '${externalKey ?? ''}' already exists`,
        );
      }
      throw err;
    }

    const rawSubscription = mapSubscriptionRow(subRow);
    const revRes = await client.query<Record<string, unknown>>(
      `INSERT INTO public.crm_subscription_revisions (
         org_id,
         subscription_id,
         revision_num,
         event_type,
         effective_from,
         effective_to,
         currency,
         previous_arr_cents,
         new_arr_cents,
         previous_mrr_cents,
         new_mrr_cents,
         one_time_cents,
         seat_count,
         source_deal_id,
         source_quote_id,
         line_items_snapshot_json,
         notes,
         created_by
       )
       VALUES ($1, $2::uuid, 1, 'new', $3::date, NULL, $4, 0, $5::bigint, 0, $6::bigint, 0, $7, $8::uuid, $9::uuid, $10::jsonb, $11, $12)
       RETURNING ${REVISION_SELECT_COLS.replace(/\br\./g, '')}`,
      [
        ctx.orgId,
        rawSubscription.id,
        startedOn,
        currency,
        input.current_arr_cents,
        input.current_mrr_cents,
        input.seat_count ?? null,
        rawSubscription.origin_deal_id,
        rawSubscription.latest_quote_id,
        JSON.stringify(input.line_items_snapshot ?? []),
        input.notes ?? null,
        actorId,
      ],
    );
    const revision = mapRevisionRow(revRes.rows[0]!);
    const subscription = applyProjectedStateToSubscription(rawSubscription, [revision], asOfDate);

    await syncCompanyArrEffectiveTx(client, companyId, { asOfDate, mode: 'monotonic' });

    await client.query(
      `INSERT INTO public.crm_audit_events
         (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
       VALUES ($1, 'subscription', $2::uuid, 'subscription.created', $3, $4, $5, $6::jsonb)`,
      [
        ctx.orgId,
        subscription.id,
        ctx.sourceKind ?? 'api',
        ctx.actorKind ?? 'person',
        actorId,
        JSON.stringify({
          revision_id: revision.id,
          company_id: companyId,
          plan_name: subscription.plan_name,
          currency,
          current_arr_cents: subscription.current_arr_cents,
          started_on: startedOn,
          ...(warrantActionId ? { warrant_action_id: warrantActionId } : {}),
        }),
      ],
    );

    return { subscription, revision, alreadyExisted: false };
  });
}

export async function recordSubscriptionRevision(
  pool: Pool,
  ctx: ActorContext,
  subscriptionIdRaw: string,
  input: CreateSubscriptionRevisionRequest,
  opts: RecordSubscriptionRevisionOptions = {},
): Promise<{ subscription: ProjectedSubscriptionRecord; revision: SubscriptionRevisionRecord; alreadyExisted: boolean }> {
  const subscriptionId = assertUuid(subscriptionIdRaw, 'subscription_id');
  const currency = assertValidCurrency(input.currency, 'currency');
  const effectiveFrom = assertValidIsoDate(input.effective_from, 'effective_from');
  const asOfDate = resolveAsOfDate(opts.asOfDate);
  if (input.effective_to !== undefined && input.effective_to !== null) {
    throw new CrmDomainError(
      422,
      'VALIDATION_ERROR',
      'effective_to is system-managed and closed automatically by subsequent revisions; record a churn revision to terminate a subscription',
    );
  }
  const newTermStart = input.new_term_start ? assertValidIsoDate(input.new_term_start, 'new_term_start') : null;
  const newTermEnd = input.new_term_end ? assertValidIsoDate(input.new_term_end, 'new_term_end') : null;
  if (newTermStart && newTermEnd && newTermEnd < newTermStart) {
    throw new CrmDomainError(422, 'INVALID_TERM_DATES', 'new_term_end must be on or after new_term_start');
  }
  if (input.event_type === 'churn' && (input.new_arr_cents !== 0 || input.new_mrr_cents !== 0)) {
    throw new CrmDomainError(
      422,
      'INVALID_CHURN_REVISION',
      'churn revision must set new_arr_cents and new_mrr_cents to 0',
    );
  }
  if (input.event_type === 'new') {
    throw new CrmDomainError(
      422,
      'INVALID_EVENT_TYPE',
      "Cannot append event_type 'new' to an existing subscription; use expansion, contraction, renewal, churn, or reactivation",
    );
  }

  const actorId = ctx.actorId?.trim() || 'system';

  return withOrgTx(pool, ctx.orgId, async (client) => {
    // Lock parent subscription row FIRST to serialize concurrent revisions
    const subRes = await client.query<Record<string, unknown>>(
      `SELECT ${SUBSCRIPTION_SELECT_COLS}
       FROM public.crm_subscriptions s
       WHERE s.id = $1::uuid
       FOR UPDATE`,
      [subscriptionId],
    );
    const subRow = subRes.rows[0];
    if (!subRow) {
      throw new CrmDomainError(404, 'SUBSCRIPTION_NOT_FOUND', `Subscription '${subscriptionId}' not found`);
    }
    const existingSub = mapSubscriptionRow(subRow);

    if (opts.rbacScope && (opts.rbacScope.dealRowScope !== 'all' || opts.rbacScope.companyRowScope !== 'all')) {
      const compRes = await client.query<{ owner_id: string | null }>(
        `SELECT owner_id FROM public.crm_companies WHERE id = $1::uuid AND archived_at IS NULL LIMIT 1`,
        [existingSub.company_id],
      );
      await assertSubscriptionRowScopeTx(
        client,
        subscriptionId,
        existingSub.owner_id,
        compRes.rows[0]?.owner_id ?? null,
        opts.rbacScope,
      );
    }

    if (existingSub.currency !== currency) {
      throw new CrmDomainError(
        422,
        'CURRENCY_MISMATCH',
        `Revision currency '${currency}' does not match subscription currency '${existingSub.currency}'`,
      );
    }

    // Idempotent replay keyed by verified Action Ledger warrant.actionId
    if (opts.warrantActionId && opts.warrantActionId.trim()) {
      const priorWarrantRes = await client.query<{ revision_id: string | null }>(
        `SELECT field_changes_json->>'revision_id' AS revision_id
         FROM public.crm_audit_events
         WHERE object_slug = 'subscription'
           AND record_id = $1::uuid
           AND action = 'subscription.revision_recorded'
           AND field_changes_json->>'warrant_action_id' = $2::text
         ORDER BY occurred_at DESC
         LIMIT 1`,
        [subscriptionId, opts.warrantActionId.trim()],
      );
      const priorRevId = priorWarrantRes.rows[0]?.revision_id;
      if (priorRevId && UUID_RE.test(priorRevId)) {
        const existingWarrantRevRes = await client.query<Record<string, unknown>>(
          `SELECT ${REVISION_SELECT_COLS}
           FROM public.crm_subscription_revisions r
           WHERE r.id = $1::uuid
           LIMIT 1`,
          [priorRevId],
        );
        if (existingWarrantRevRes.rows[0]) {
          const allRevsRes = await client.query<Record<string, unknown>>(
            `SELECT ${REVISION_SELECT_COLS}
             FROM public.crm_subscription_revisions r
             WHERE r.subscription_id = $1::uuid
             ORDER BY r.revision_num ASC`,
            [subscriptionId],
          );
          return {
            subscription: applyProjectedStateToSubscription(
              existingSub,
              allRevsRes.rows.map(mapRevisionRow),
              asOfDate,
            ),
            revision: mapRevisionRow(existingWarrantRevRes.rows[0]),
            alreadyExisted: true,
          };
        }
      }
    }

    // Idempotent return if source_quote_id was already recorded on this subscription
    if (input.source_quote_id) {
      const dupQuoteRes = await client.query<Record<string, unknown>>(
        `SELECT ${REVISION_SELECT_COLS}
         FROM public.crm_subscription_revisions r
         WHERE r.org_id = $1 AND r.source_quote_id = $2::uuid
         LIMIT 1`,
        [ctx.orgId, input.source_quote_id],
      );
      if (dupQuoteRes.rows[0]) {
        const dupRev = mapRevisionRow(dupQuoteRes.rows[0]);
        if (dupRev.subscription_id !== subscriptionId) {
          throw new CrmDomainError(
            409,
            'SOURCE_QUOTE_ALREADY_MATERIALIZED',
            `source_quote_id '${input.source_quote_id}' is already linked to another subscription`,
          );
        }
        const allRevsRes = await client.query<Record<string, unknown>>(
          `SELECT ${REVISION_SELECT_COLS}
           FROM public.crm_subscription_revisions r
           WHERE r.subscription_id = $1::uuid
           ORDER BY r.revision_num ASC`,
          [subscriptionId],
        );
        return {
          subscription: applyProjectedStateToSubscription(
            existingSub,
            allRevsRes.rows.map(mapRevisionRow),
            asOfDate,
          ),
          revision: dupRev,
          alreadyExisted: true,
        };
      }
    }

    const latestRevRes = await client.query<Record<string, unknown>>(
      `SELECT ${REVISION_SELECT_COLS}
       FROM public.crm_subscription_revisions r
       WHERE r.subscription_id = $1::uuid
       ORDER BY r.revision_num DESC
       LIMIT 1
       FOR UPDATE`,
      [subscriptionId],
    );
    const priorRev = latestRevRes.rows[0] ? mapRevisionRow(latestRevRes.rows[0]) : null;
    if (priorRev && effectiveFrom < priorRev.effective_from) {
      throw new CrmDomainError(
        422,
        'EFFECTIVE_DATE_OVERLAP',
        `effective_from '${effectiveFrom}' cannot precede latest revision effective_from '${priorRev.effective_from}'`,
      );
    }

    const previousArr = priorRev ? priorRev.new_arr_cents : existingSub.current_arr_cents;
    const previousMrr = priorRev ? priorRev.new_mrr_cents : existingSub.current_mrr_cents;
    const isChurnedAtPrior = priorRev
      ? priorRev.event_type === 'churn' || priorRev.new_arr_cents === 0
      : existingSub.status === 'churned' || previousArr === 0;

    // Validate domain event-type semantics along the ledger timeline so waterfall identity is guaranteed
    if (input.event_type === 'expansion') {
      if (isChurnedAtPrior) {
        throw new CrmDomainError(
          422,
          'INVALID_REVISION_TRANSITION',
          "Cannot record 'expansion' on a churned subscription; use 'reactivation'",
        );
      }
      if (input.new_arr_cents <= previousArr) {
        throw new CrmDomainError(
          422,
          'INVALID_EXPANSION_AMOUNT',
          `expansion new_arr_cents (${input.new_arr_cents}) must exceed previous_arr_cents (${previousArr})`,
        );
      }
    } else if (input.event_type === 'contraction') {
      if (isChurnedAtPrior) {
        throw new CrmDomainError(
          422,
          'INVALID_REVISION_TRANSITION',
          "Cannot record 'contraction' on a churned subscription",
        );
      }
      if (input.new_arr_cents <= 0 || input.new_arr_cents >= previousArr) {
        throw new CrmDomainError(
          422,
          'INVALID_CONTRACTION_AMOUNT',
          `contraction new_arr_cents (${input.new_arr_cents}) must be > 0 and < previous_arr_cents (${previousArr}); use 'churn' for 0`,
        );
      }
    } else if (input.event_type === 'churn') {
      if (isChurnedAtPrior) {
        throw new CrmDomainError(409, 'SUBSCRIPTION_ALREADY_CHURNED', 'Subscription is already churned');
      }
    } else if (input.event_type === 'reactivation') {
      if (!isChurnedAtPrior) {
        throw new CrmDomainError(
          422,
          'INVALID_REVISION_TRANSITION',
          "Cannot record 'reactivation' on an active subscription; use 'expansion' or 'renewal'",
        );
      }
      if (input.new_arr_cents <= 0) {
        throw new CrmDomainError(
          422,
          'INVALID_REACTIVATION_AMOUNT',
          'reactivation must set new_arr_cents > 0',
        );
      }
    } else if (input.event_type === 'renewal') {
      if (isChurnedAtPrior) {
        throw new CrmDomainError(
          422,
          'INVALID_REVISION_TRANSITION',
          "Cannot record 'renewal' on a churned subscription; use 'reactivation'",
        );
      }
      if (input.new_arr_cents <= 0) {
        throw new CrmDomainError(
          422,
          'INVALID_RENEWAL_AMOUNT',
          "renewal must set new_arr_cents > 0; use 'churn' for 0",
        );
      }
    }

    // Close prior revision cleanly: effective_to = max(prior.effective_from, effectiveFrom - 1 day)
    if (priorRev) {
      const dayBefore = addUtcDays(effectiveFrom, -1);
      const closedEffectiveTo = dayBefore >= priorRev.effective_from ? dayBefore : priorRev.effective_from;
      await client.query(
        `UPDATE public.crm_subscription_revisions
         SET effective_to = $2::date
         WHERE id = $1::uuid`,
        [priorRev.id, closedEffectiveTo],
      );
    }

    const nextRevisionNum = priorRev ? priorRev.revision_num + 1 : 1;
    const revRes = await client.query<Record<string, unknown>>(
      `INSERT INTO public.crm_subscription_revisions (
         org_id,
         subscription_id,
         revision_num,
         event_type,
         effective_from,
         effective_to,
         currency,
         previous_arr_cents,
         new_arr_cents,
         previous_mrr_cents,
         new_mrr_cents,
         one_time_cents,
         seat_count,
         source_deal_id,
         source_quote_id,
         line_items_snapshot_json,
         notes,
         created_by
       )
       VALUES (
         $1, $2::uuid, $3, $4, $5::date, NULL, $6,
         $7::bigint, $8::bigint, $9::bigint, $10::bigint, $11::bigint,
         $12, $13::uuid, $14::uuid, $15::jsonb, $16, $17
       )
       RETURNING ${REVISION_SELECT_COLS.replace(/\br\./g, '')}`,
      [
        ctx.orgId,
        subscriptionId,
        nextRevisionNum,
        input.event_type,
        effectiveFrom,
        currency,
        previousArr,
        input.new_arr_cents,
        previousMrr,
        input.new_mrr_cents,
        input.one_time_cents ?? 0,
        input.seat_count !== undefined ? input.seat_count : existingSub.seat_count,
        input.source_deal_id ?? null,
        input.source_quote_id ?? null,
        JSON.stringify(input.line_items_snapshot ?? []),
        input.notes ?? null,
        actorId,
      ],
    );
    const revision = mapRevisionRow(revRes.rows[0]!);

    const allRevsRes = await client.query<Record<string, unknown>>(
      `SELECT ${REVISION_SELECT_COLS}
       FROM public.crm_subscription_revisions r
       WHERE r.subscription_id = $1::uuid
       ORDER BY r.revision_num ASC`,
      [subscriptionId],
    );
    const allRevs = allRevsRes.rows.map(mapRevisionRow);
    const isEffectiveNow = effectiveFrom <= asOfDate;
    const projected = projectSubscriptionStateAsOf(allRevs, asOfDate, {
      status: existingSub.status,
      billing_interval: existingSub.billing_interval,
      current_arr_cents: existingSub.current_arr_cents,
      current_mrr_cents: existingSub.current_mrr_cents,
      seat_count: existingSub.seat_count,
      current_term_start: existingSub.current_term_start,
      current_term_end: existingSub.current_term_end,
      plan_name: existingSub.plan_name,
      churn_reason_code:
        input.event_type === 'churn'
          ? (input.churn_reason_code ?? existingSub.churn_reason_code)
          : isEffectiveNow
            ? null
            : existingSub.churn_reason_code,
      custom_fields: existingSub.custom_fields,
    });

    const asOfTermSplit = resolveScheduledTermUpdatesAsOf(existingSub.custom_fields, asOfDate);
    const priorScheduledAtEff = resolveScheduledTermUpdatesAsOf(existingSub.custom_fields, effectiveFrom).due;
    const baseTermStartForEff = priorScheduledAtEff?.current_term_start ?? existingSub.current_term_start;
    const baseTermEndForEff = priorScheduledAtEff?.current_term_end ?? existingSub.current_term_end;
    const baseIntervalForEff = priorScheduledAtEff?.billing_interval ?? existingSub.billing_interval;
    const nextScheduledMap: Record<string, ScheduledTermUpdateEntry> = { ...asOfTermSplit.remaining };

    let nextTermStart: string;
    let nextTermEnd: string;
    if (isEffectiveNow) {
      const asOfBaseStart = projected.current_term_start ?? existingSub.current_term_start;
      const asOfBaseEnd = projected.current_term_end ?? existingSub.current_term_end;
      nextTermStart =
        newTermStart ??
        (input.event_type === 'renewal' || input.event_type === 'reactivation'
          ? effectiveFrom
          : asOfBaseStart);
      nextTermEnd =
        newTermEnd ??
        (input.event_type === 'renewal' || input.event_type === 'reactivation'
          ? computeSubscriptionTermEnd(nextTermStart, projected.billing_interval)
          : asOfBaseEnd >= nextTermStart
            ? asOfBaseEnd
            : computeSubscriptionTermEnd(nextTermStart, projected.billing_interval));
      if (nextTermEnd < nextTermStart) {
        throw new CrmDomainError(422, 'INVALID_TERM_DATES', 'new_term_end must be on or after new_term_start');
      }
    } else {
      nextTermStart = projected.current_term_start ?? existingSub.current_term_start;
      nextTermEnd = projected.current_term_end ?? existingSub.current_term_end;
      if (
        newTermStart !== null ||
        newTermEnd !== null ||
        input.event_type === 'renewal' ||
        input.event_type === 'reactivation'
      ) {
        const scheduledTermStart =
          newTermStart ??
          (input.event_type === 'renewal' || input.event_type === 'reactivation'
            ? effectiveFrom
            : baseTermStartForEff);
        const scheduledTermEnd =
          newTermEnd ??
          (input.event_type === 'renewal' || input.event_type === 'reactivation'
            ? computeSubscriptionTermEnd(scheduledTermStart, baseIntervalForEff)
            : baseTermEndForEff >= scheduledTermStart
              ? baseTermEndForEff
              : computeSubscriptionTermEnd(scheduledTermStart, baseIntervalForEff));
        if (scheduledTermEnd < scheduledTermStart) {
          throw new CrmDomainError(422, 'INVALID_TERM_DATES', 'new_term_end must be on or after new_term_start');
        }
        nextScheduledMap[effectiveFrom] = {
          current_term_start: scheduledTermStart,
          current_term_end: scheduledTermEnd,
        };
      }
    }

    const nextCustomFields = withScheduledTermUpdates(existingSub.custom_fields, nextScheduledMap);
    const hasScheduledChurn = projected.scheduled_revisions.some((r) => r.event_type === 'churn');
    const storedChurnReason =
      input.event_type === 'churn' && input.churn_reason_code !== undefined
        ? input.churn_reason_code
        : projected.status === 'churned'
          ? projected.churn_reason_code
          : hasScheduledChurn
            ? existingSub.churn_reason_code
            : null;

    const updatedSubRes = await client.query<Record<string, unknown>>(
      `UPDATE public.crm_subscriptions
       SET status = $2,
           current_arr_cents = $3::bigint,
           current_mrr_cents = $4::bigint,
           seat_count = $5,
           latest_quote_id = COALESCE($6::uuid, latest_quote_id),
           current_term_start = $7::date,
           current_term_end = $8::date,
           churned_on = $9::date,
           churn_reason_code = $10,
           custom_fields = $11::jsonb,
           billing_interval = $12,
           plan_name = $13,
           updated_at = now()
       WHERE id = $1::uuid
       RETURNING ${SUBSCRIPTION_SELECT_COLS.replace(/\bs\./g, '')}`,
      [
        subscriptionId,
        projected.status,
        projected.current_arr_cents,
        projected.current_mrr_cents,
        projected.seat_count,
        input.source_quote_id ?? null,
        nextTermStart,
        nextTermEnd,
        projected.churned_on,
        storedChurnReason,
        JSON.stringify(nextCustomFields),
        projected.billing_interval,
        projected.plan_name ?? existingSub.plan_name,
      ],
    );
    const updatedSub = mapSubscriptionRow(updatedSubRes.rows[0]!);
    const subscription: ProjectedSubscriptionRecord = {
      ...updatedSub,
      status: projected.status,
      current_arr_cents: projected.current_arr_cents,
      current_mrr_cents: projected.current_mrr_cents,
      billing_interval: projected.billing_interval,
      seat_count: projected.seat_count,
      current_term_start: nextTermStart,
      current_term_end: nextTermEnd,
      plan_name: projected.plan_name ?? updatedSub.plan_name,
      churned_on: projected.churned_on,
      churn_reason_code: projected.churn_reason_code,
      scheduled_revision: projected.scheduled_revision,
    };

    await syncCompanyArrEffectiveTx(client, existingSub.company_id, {
      asOfDate,
      mode: 'exact',
      subscriptionCurrency: existingSub.currency,
    });

    await client.query(
      `INSERT INTO public.crm_audit_events
         (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
       VALUES ($1, 'subscription', $2::uuid, 'subscription.revision_recorded', $3, $4, $5, $6::jsonb)`,
      [
        ctx.orgId,
        subscriptionId,
        ctx.sourceKind ?? 'api',
        ctx.actorKind ?? 'person',
        actorId,
        JSON.stringify({
          revision_id: revision.id,
          revision_num: revision.revision_num,
          event_type: revision.event_type,
          effective_from: revision.effective_from,
          scheduled_future: !isEffectiveNow,
          previous_arr_cents: revision.previous_arr_cents,
          new_arr_cents: revision.new_arr_cents,
          delta_arr_cents: revision.delta_arr_cents,
          currency,
          ...(opts.warrantActionId ? { warrant_action_id: opts.warrantActionId } : {}),
        }),
      ],
    );

    return { subscription, revision, alreadyExisted: false };
  });
}

export const addSubscriptionRevision = recordSubscriptionRevision;

export async function listSubscriptions(
  pool: Pool,
  ctx: ActorContext,
  filter: ListSubscriptionsFilter = {},
): Promise<ListSubscriptionsResult> {
  const companyId = filter.companyId ? assertUuid(filter.companyId, 'company_id') : null;
  const status = filter.status ?? null;
  const currency = filter.currency ? assertValidCurrency(filter.currency, 'currency') : null;
  const renewingWithinDays =
    filter.renewingWithinDays !== undefined && Number.isInteger(filter.renewingWithinDays)
      ? Math.max(0, Math.min(3650, filter.renewingWithinDays))
      : null;
  const limit = Math.max(1, Math.min(200, Math.trunc(filter.limit ?? 50)));
  const asOfDate = resolveAsOfDate(filter.asOfDate);
  const dealRowScope = filter.rbacScope?.dealRowScope ?? 'all';
  const companyRowScope = filter.rbacScope?.companyRowScope ?? 'all';
  const scopeActorId = filter.rbacScope?.actorId ?? ctx.actorId;
  const scopeTeamIds = Array.from(
    new Set([scopeActorId, ...(filter.rbacScope?.teamMemberIds ?? ctx.teamIds ?? [])].filter(Boolean)),
  );

  let cursorTermEnd: string | null = null;
  let cursorId: string | null = null;
  if (filter.cursor && filter.cursor.trim()) {
    const [dPart, idPart] = filter.cursor.trim().split('|');
    if (dPart && idPart && ISO_DATE_RE.test(dPart) && UUID_RE.test(idPart)) {
      cursorTermEnd = dPart;
      cursorId = idPart;
    } else {
      throw new CrmDomainError(422, 'INVALID_CURSOR', 'Malformed pagination cursor');
    }
  }

  return withOrgRead(pool, ctx.orgId, async (client) => {
    const scopeWhere = `
      AND (
        $5::text = 'all'
        OR ($5::text = 'owned' AND s.owner_id IS NOT NULL AND s.owner_id = $7::text)
        OR (
          $5::text = 'team'
          AND s.owner_id IS NOT NULL
          AND (
            s.owner_id = $7::text
            OR s.owner_id = ANY($8::text[])
            OR s.owner_id IN (
              SELECT peer.user_id
              FROM public.crm_team_members me
              JOIN public.crm_team_members peer ON peer.org_id = me.org_id AND peer.team_id = me.team_id
              WHERE me.user_id = $7::text
            )
          )
        )
      )
      AND (
        $6::text = 'all'
        OR ($6::text = 'owned' AND c.owner_id IS NOT NULL AND c.owner_id = $7::text)
        OR (
          $6::text = 'team'
          AND c.owner_id IS NOT NULL
          AND (
            c.owner_id = $7::text
            OR c.owner_id = ANY($8::text[])
            OR c.owner_id IN (
              SELECT peer.user_id
              FROM public.crm_team_members me
              JOIN public.crm_team_members peer ON peer.org_id = me.org_id AND peer.team_id = me.team_id
              WHERE me.user_id = $7::text
            )
          )
        )
      )
    `;

    const projectedCte = `
      WITH projected AS (
        SELECT
          ${SUBSCRIPTION_SELECT_COLS},
          c.name AS company_name,
          COALESCE(sched_term.current_term_end, s.current_term_end) AS effective_term_end,
          CASE
            WHEN s.status = 'paused' THEN
              CASE WHEN eff.event_type = 'churn' THEN 'churned' ELSE 'paused' END
            WHEN s.status = 'pending' AND s.current_arr_cents > 0 THEN
              CASE WHEN eff.event_type = 'churn' THEN 'churned' ELSE 'pending' END
            WHEN eff.id IS NULL THEN
              CASE WHEN fut.id IS NOT NULL THEN 'pending' ELSE s.status END
            WHEN eff.event_type = 'churn' THEN 'churned'
            ELSE 'active'
          END AS effective_status
        FROM public.crm_subscriptions s
        LEFT JOIN public.crm_companies c ON c.id = s.company_id AND c.archived_at IS NULL
        LEFT JOIN LATERAL (
          SELECT r.id, r.event_type
          FROM public.crm_subscription_revisions r
          WHERE r.subscription_id = s.id
            AND r.effective_from <= $9::date
          ORDER BY (r.effective_to IS NULL OR r.effective_to >= $9::date) DESC,
                   r.effective_from DESC,
                   r.revision_num DESC
          LIMIT 1
        ) eff ON true
        LEFT JOIN LATERAL (
          SELECT r.id
          FROM public.crm_subscription_revisions r
          WHERE r.subscription_id = s.id
            AND r.effective_from > $9::date
          ORDER BY r.effective_from ASC, r.revision_num ASC
          LIMIT 1
        ) fut ON true
        ${scheduledTermUpdateLateralSql('$9')}
        WHERE ($1::uuid IS NULL OR s.company_id = $1::uuid)
          AND ($3::text IS NULL OR UPPER(s.currency) = $3::text)
          ${scopeWhere}
      )
    `;

    const countRes = await client.query<{ cnt: string }>(
      `${projectedCte}
       SELECT COUNT(*)::text AS cnt
       FROM projected p
       WHERE ($2::text IS NULL OR p.effective_status = $2::text)
         AND ($4::int IS NULL OR (p.effective_status = 'active' AND p.effective_term_end <= ($9::date + ($4::int * INTERVAL '1 day'))::date))`,
      [companyId, status, currency, renewingWithinDays, dealRowScope, companyRowScope, scopeActorId, scopeTeamIds, asOfDate],
    );
    const totalCount = Number(countRes.rows[0]?.cnt ?? 0);

    const rowsRes = await client.query<Record<string, unknown>>(
      `${projectedCte}
       SELECT p.*
       FROM projected p
       WHERE ($2::text IS NULL OR p.effective_status = $2::text)
         AND ($4::int IS NULL OR (p.effective_status = 'active' AND p.effective_term_end <= ($9::date + ($4::int * INTERVAL '1 day'))::date))
         AND (
           $10::date IS NULL
           OR (p.effective_term_end, p.id) > ($10::date, $11::uuid)
         )
       ORDER BY p.effective_term_end ASC, p.id ASC
       LIMIT $12`,
      [
        companyId,
        status,
        currency,
        renewingWithinDays,
        dealRowScope,
        companyRowScope,
        scopeActorId,
        scopeTeamIds,
        asOfDate,
        cursorTermEnd,
        cursorId,
        limit + 1,
      ],
    );

    const hasMore = rowsRes.rows.length > limit;
    const rawPageRows = rowsRes.rows.slice(0, limit);
    const pageIds = rawPageRows.map((row) => String(row.id));

    const revisionsBySubId = new Map<string, SubscriptionRevisionRecord[]>();
    if (pageIds.length > 0) {
      const revsRes = await client.query<Record<string, unknown>>(
        `SELECT ${REVISION_SELECT_COLS}
         FROM public.crm_subscription_revisions r
         WHERE r.subscription_id = ANY($1::uuid[])
         ORDER BY r.subscription_id ASC, r.revision_num ASC`,
        [pageIds],
      );
      for (const revRow of revsRes.rows) {
        const rev = mapRevisionRow(revRow);
        const list = revisionsBySubId.get(rev.subscription_id) ?? [];
        list.push(rev);
        revisionsBySubId.set(rev.subscription_id, list);
      }
    }

    const page = rawPageRows.map((row) => {
      const sub = mapSubscriptionRow(row);
      const projected = applyProjectedStateToSubscription(
        sub,
        revisionsBySubId.get(sub.id) ?? [],
        asOfDate,
      );
      return {
        ...projected,
        company_name: row.company_name ? String(row.company_name) : null,
      };
    });
    const last = page[page.length - 1];
    const nextCursor = hasMore && last ? `${last.current_term_end}|${last.id}` : null;

    return {
      subscriptions: page,
      next_cursor: nextCursor,
      has_more: hasMore,
      total_count: totalCount,
    };
  });
}

export async function getSubscriptionWithRevisions(
  pool: Pool,
  ctx: ActorContext,
  subscriptionIdRaw: string,
  opts: GetSubscriptionOptions = {},
): Promise<SubscriptionWithRevisionsResult> {
  const subscriptionId = assertUuid(subscriptionIdRaw, 'subscription_id');
  const asOfDate = resolveAsOfDate(opts.asOfDate);
  return withOrgRead(pool, ctx.orgId, async (client) => {
    const subRes = await client.query<Record<string, unknown>>(
      `SELECT
         ${SUBSCRIPTION_SELECT_COLS},
         c.name AS company_name,
         c.owner_id AS company_owner_id
       FROM public.crm_subscriptions s
       LEFT JOIN public.crm_companies c ON c.id = s.company_id AND c.archived_at IS NULL
       WHERE s.id = $1::uuid
       LIMIT 1`,
      [subscriptionId],
    );
    const subRow = subRes.rows[0];
    if (!subRow) {
      throw new CrmDomainError(404, 'SUBSCRIPTION_NOT_FOUND', `Subscription '${subscriptionId}' not found`);
    }
    await assertSubscriptionRowScopeTx(
      client,
      subscriptionId,
      subRow.owner_id ? String(subRow.owner_id) : null,
      subRow.company_owner_id ? String(subRow.company_owner_id) : null,
      opts.rbacScope,
    );
    const revRes = await client.query<Record<string, unknown>>(
      `SELECT ${REVISION_SELECT_COLS}
       FROM public.crm_subscription_revisions r
       WHERE r.subscription_id = $1::uuid
       ORDER BY r.revision_num ASC`,
      [subscriptionId],
    );
    const revisions = revRes.rows.map(mapRevisionRow);
    const projectedSub = applyProjectedStateToSubscription(
      mapSubscriptionRow(subRow),
      revisions,
      asOfDate,
    );
    return {
      subscription: {
        ...projectedSub,
        company_name: subRow.company_name ? String(subRow.company_name) : null,
      },
      revisions,
    };
  });
}

export const getSubscription = getSubscriptionWithRevisions;

export async function hasCanonicalSubscriptions(pool: Pool, ctx: ActorContext): Promise<boolean> {
  const res = await withOrgReadQuery<{ has_any: boolean }>(
    pool,
    ctx.orgId,
    `SELECT EXISTS (SELECT 1 FROM public.crm_subscriptions LIMIT 1) AS has_any`,
  );
  return Boolean(res.rows[0]?.has_any);
}

interface RawCurrencyMetricsRow {
  currency: string;
  beginning_arr_cents: string;
  beginning_mrr_cents: string;
  starting_subscriptions: number;
  starting_customers: number;
  new_arr_cents: string;
  expansion_arr_cents: string;
  reactivation_arr_cents: string;
  contraction_arr_cents: string;
  churn_arr_cents: string;
  new_business_mrr_cents: string;
  expansion_mrr_cents: string;
  reactivation_mrr_cents: string;
  contraction_mrr_cents: string;
  churn_mrr_cents: string;
  ending_arr_cents: string;
  ending_mrr_cents: string;
  active_subscriptions: number;
  active_customers: number;
  cohort_starting_arr_cents: string;
  subscription_cohort_ending_arr_cents: string;
  subscription_cohort_grr_retained_arr_cents: string;
  customer_cohort_ending_arr_cents: string;
  customer_cohort_grr_retained_arr_cents: string;
  cohort_starting_subscriptions: number;
  cohort_retained_subscriptions: number;
  cohort_starting_customers: number;
  cohort_retained_customers: number;
  closed_won_deals_count: number;
  closed_won_bookings_cents: string;
  recurring_bookings_cents: string;
  one_time_bookings_cents: string;
  unclassified_bookings_cents: string;
}

function bpsToPct(bps: number | null): number | null {
  return bps === null ? null : Math.round(bps) / 100;
}

function buildCurrencyMetricsFromRow(row: RawCurrencyMetricsRow): CanonicalSaasCurrencyMetrics {
  const beginningArr = toSafeInt(row.beginning_arr_cents);
  const beginningMrr = toSafeInt(row.beginning_mrr_cents);
  const newArr = toSafeInt(row.new_arr_cents);
  const expansionArr = toSafeInt(row.expansion_arr_cents);
  const reactivationArr = toSafeInt(row.reactivation_arr_cents);
  const contractionArr = toSafeInt(row.contraction_arr_cents);
  const churnArr = toSafeInt(row.churn_arr_cents);
  const newBusinessMrr = toSafeInt(row.new_business_mrr_cents);
  const expansionMrr = toSafeInt(row.expansion_mrr_cents);
  const reactivationMrr = toSafeInt(row.reactivation_mrr_cents);
  const contractionMrr = toSafeInt(row.contraction_mrr_cents);
  const churnMrr = toSafeInt(row.churn_mrr_cents);
  const netNewArr = newArr + expansionArr + reactivationArr - contractionArr - churnArr;
  const endingArr = toSafeInt(row.ending_arr_cents);
  const endingMrr = toSafeInt(row.ending_mrr_cents);
  const activeSubscriptions = toSafeInt(row.active_subscriptions);
  const activeCustomers = toSafeInt(row.active_customers);
  const arpaCents = activeCustomers > 0 ? Math.round(endingArr / activeCustomers) : 0;

  const cohortStartingArr = toSafeInt(row.cohort_starting_arr_cents);
  const subCohortEndingArr = toSafeInt(row.subscription_cohort_ending_arr_cents);
  const subCohortGrrRetainedArr = toSafeInt(row.subscription_cohort_grr_retained_arr_cents);
  const customerCohortEndingArr = toSafeInt(row.customer_cohort_ending_arr_cents);
  const customerCohortGrrRetainedArr = toSafeInt(row.customer_cohort_grr_retained_arr_cents);
  const cohortStartingSubs = toSafeInt(row.cohort_starting_subscriptions);
  const cohortRetainedSubs = toSafeInt(row.cohort_retained_subscriptions);
  const cohortStartingCustomers = toSafeInt(row.cohort_starting_customers);
  const cohortRetainedCustomers = toSafeInt(row.cohort_retained_customers);

  const hasStartingCohort = cohortStartingArr > 0;
  const customerCohortNrrBps = hasStartingCohort
    ? computeBpsExact(customerCohortEndingArr, cohortStartingArr)
    : null;
  const customerCohortGrrBps = hasStartingCohort
    ? computeBpsExact(customerCohortGrrRetainedArr, cohortStartingArr)
    : null;
  const subCohortRetentionBps = hasStartingCohort
    ? computeBpsExact(subCohortEndingArr, cohortStartingArr)
    : null;
  const customerCohortNrrPct = bpsToPct(customerCohortNrrBps);
  const subCohortRetentionPct = bpsToPct(subCohortRetentionBps);
  const grossRetentionPct = bpsToPct(customerCohortGrrBps);
  const logoRetentionBps =
    hasStartingCohort && cohortStartingSubs > 0 ? computeBpsExact(cohortRetainedSubs, cohortStartingSubs) : null;
  const customerLogoRetentionBps =
    hasStartingCohort && cohortStartingCustomers > 0
      ? computeBpsExact(cohortRetainedCustomers, cohortStartingCustomers)
      : null;
  const unavailableReason: 'no_starting_cohort' | null = hasStartingCohort ? null : 'no_starting_cohort';

  const recurringBookings = toSafeInt(row.recurring_bookings_cents);
  const oneTimeBookings = toSafeInt(row.one_time_bookings_cents);
  const unclassifiedBookings = toSafeInt(row.unclassified_bookings_cents);
  const closedWonBookings = toSafeInt(row.closed_won_bookings_cents);
  const closedWonDealsCount = toSafeInt(row.closed_won_deals_count);

  const bookings: SaasBookingsSummary = {
    closed_won_deals_count: closedWonDealsCount,
    closed_won_bookings_cents: closedWonBookings,
    recurring_bookings_cents: recurringBookings,
    one_time_bookings_cents: oneTimeBookings,
    unclassified_bookings_cents: unclassifiedBookings,
  };

  const waterfall: SaasArrWaterfall = {
    beginning_arr_cents: beginningArr,
    beginning_mrr_cents: beginningMrr,
    new_arr_cents: newArr,
    expansion_arr_cents: expansionArr,
    reactivation_arr_cents: reactivationArr,
    contraction_arr_cents: contractionArr,
    churn_arr_cents: churnArr,
    net_new_arr_cents: netNewArr,
    ending_arr_cents: endingArr,
    ending_mrr_cents: endingMrr,
    new_business_mrr_cents: newBusinessMrr,
    expansion_mrr_cents: expansionMrr,
    reactivation_mrr_cents: reactivationMrr,
    contraction_mrr_cents: contractionMrr,
    churn_mrr_cents: churnMrr,
  };

  const retention: SaasCohortRetentionSummary = {
    cohort_starting_arr_cents: cohortStartingArr,
    cohort_ending_arr_cents: customerCohortEndingArr,
    cohort_grr_retained_arr_cents: customerCohortGrrRetainedArr,
    customer_cohort_ending_arr_cents: customerCohortEndingArr,
    customer_cohort_grr_retained_arr_cents: customerCohortGrrRetainedArr,
    subscription_cohort_ending_arr_cents: subCohortEndingArr,
    subscription_cohort_grr_retained_arr_cents: subCohortGrrRetainedArr,
    cohort_starting_subscriptions: cohortStartingSubs,
    cohort_retained_subscriptions: cohortRetainedSubs,
    cohort_starting_customers: cohortStartingCustomers,
    cohort_retained_customers: cohortRetainedCustomers,
    ndr_bps: customerCohortNrrBps,
    grr_bps: customerCohortGrrBps,
    customer_cohort_nrr_bps: customerCohortNrrBps,
    customer_cohort_nrr_pct: customerCohortNrrPct,
    subscription_cohort_retention_bps: subCohortRetentionBps,
    subscription_cohort_retention_pct: subCohortRetentionPct,
    gross_retention_pct: grossRetentionPct,
    logo_retention_bps: logoRetentionBps,
    customer_logo_retention_bps: customerLogoRetentionBps,
    unavailable_reason: unavailableReason,
  };

  return {
    currency: row.currency.toUpperCase(),
    active_subscriptions: activeSubscriptions,
    active_customers: activeCustomers,
    active_arr_cents: endingArr,
    active_mrr_cents: endingMrr,
    arpa_cents: arpaCents,
    bookings,
    waterfall,
    retention,
    beginning_arr_cents: beginningArr,
    new_arr_cents: newArr,
    expansion_arr_cents: expansionArr,
    reactivation_arr_cents: reactivationArr,
    contraction_arr_cents: contractionArr,
    churn_arr_cents: churnArr,
    net_new_arr_cents: netNewArr,
    ending_arr_cents: endingArr,
    new_business_mrr_cents: newBusinessMrr,
    expansion_mrr_cents: expansionMrr,
    reactivation_mrr_cents: reactivationMrr,
    contraction_mrr_cents: contractionMrr,
    churn_mrr_cents: churnMrr,
    cohort_starting_arr_cents: cohortStartingArr,
    cohort_ending_arr_cents: customerCohortEndingArr,
    customer_cohort_ending_arr_cents: customerCohortEndingArr,
    subscription_cohort_ending_arr_cents: subCohortEndingArr,
    ndr_bps: customerCohortNrrBps,
    grr_bps: customerCohortGrrBps,
    customer_cohort_nrr_bps: customerCohortNrrBps,
    customer_cohort_nrr_pct: customerCohortNrrPct,
    subscription_cohort_retention_bps: subCohortRetentionBps,
    subscription_cohort_retention_pct: subCohortRetentionPct,
    gross_retention_pct: grossRetentionPct,
    logo_retention_bps: logoRetentionBps,
    customer_logo_retention_bps: customerLogoRetentionBps,
    unavailable_reason: unavailableReason,
    recurring_bookings_cents: recurringBookings,
    one_time_bookings_cents: oneTimeBookings,
  };
}

interface RawCohortCellRow {
  currency: string;
  cohort_period: string;
  cohort_start: string;
  starting_subscriptions: number;
  starting_customers: number;
  starting_arr_cents: string;
  customer_cohort_starting_arr_cents: string;
  current_retained_subscriptions: number;
  current_retained_customers: number;
  current_arr_cents: string;
  current_grr_retained_arr_cents: string;
  current_customer_cohort_arr_cents: string;
  current_customer_cohort_grr_arr_cents: string;
  period_idx: number;
  period_label: string;
  as_of_date: string;
  retained_subscriptions: number;
  retained_customers: number;
  retained_arr_cents: string;
  grr_retained_arr_cents: string;
  customer_cohort_retained_arr_cents: string;
  customer_cohort_grr_retained_arr_cents: string;
}

function assembleCohortRows(rows: ReadonlyArray<RawCohortCellRow>): CanonicalCohortRow[] {
  const byKey = new Map<string, CanonicalCohortRow>();
  for (const r of rows) {
    const currency = r.currency.toUpperCase();
    const key = `${currency}\u0000${r.cohort_start}`;
    const startingArr = toSafeInt(r.starting_arr_cents);
    const customerCohortStartingArr = toSafeInt(r.customer_cohort_starting_arr_cents);
    const startingSubs = toSafeInt(r.starting_subscriptions);
    const startingCustomers = toSafeInt(r.starting_customers);
    const currentRetainedSubs = toSafeInt(r.current_retained_subscriptions);
    const currentRetainedCustomers = toSafeInt(r.current_retained_customers);
    const currentSubArr = toSafeInt(r.current_arr_cents);
    const currentCustomerArr = toSafeInt(r.current_customer_cohort_arr_cents);
    const currentCustomerGrrArr = toSafeInt(r.current_customer_cohort_grr_arr_cents);
    const retainedSubs = toSafeInt(r.retained_subscriptions);
    const retainedCustomers = toSafeInt(r.retained_customers);
    const retainedSubArr = toSafeInt(r.retained_arr_cents);
    const retainedCustomerArr = toSafeInt(r.customer_cohort_retained_arr_cents);
    const customerGrrRetainedArr = toSafeInt(r.customer_cohort_grr_retained_arr_cents);

    const cellCustomerNrrBps = computeBpsExact(retainedCustomerArr, customerCohortStartingArr);
    const cellCustomerGrrBps = computeBpsExact(customerGrrRetainedArr, customerCohortStartingArr);
    const cellSubRetentionBps = computeBpsExact(retainedSubArr, startingArr);

    let cohort = byKey.get(key);
    if (!cohort) {
      const rowCustomerNrrBps = computeBpsExact(currentCustomerArr, customerCohortStartingArr);
      const rowCustomerGrrBps = computeBpsExact(currentCustomerGrrArr, customerCohortStartingArr);
      const rowSubRetentionBps = computeBpsExact(currentSubArr, startingArr);
      cohort = {
        cohort_period: r.cohort_period,
        cohort_start: r.cohort_start.slice(0, 10),
        currency,
        starting_subscriptions: startingSubs,
        starting_customers: startingCustomers,
        starting_arr_cents: startingArr,
        customer_cohort_starting_arr_cents: customerCohortStartingArr,
        retained_subscriptions: currentRetainedSubs,
        retained_customers: currentRetainedCustomers,
        current_arr_cents: currentCustomerArr,
        customer_cohort_current_arr_cents: currentCustomerArr,
        logo_retention_bps: startingSubs > 0 ? computeBpsExact(currentRetainedSubs, startingSubs) : null,
        grr_bps: rowCustomerGrrBps,
        ndr_bps: rowCustomerNrrBps,
        customer_cohort_nrr_bps: rowCustomerNrrBps,
        customer_cohort_nrr_pct: bpsToPct(rowCustomerNrrBps),
        subscription_cohort_retention_bps: rowSubRetentionBps,
        subscription_cohort_retention_pct: bpsToPct(rowSubRetentionBps),
        gross_retention_pct: bpsToPct(rowCustomerGrrBps),
        periods: [],
      };
      byKey.set(key, cohort);
    }

    cohort.periods.push({
      period_index: toSafeInt(r.period_idx),
      period_label: r.period_label,
      as_of_date: r.as_of_date.slice(0, 10),
      retained_subscriptions: retainedSubs,
      retained_customers: retainedCustomers,
      retained_arr_cents: retainedSubArr,
      customer_cohort_retained_arr_cents: retainedCustomerArr,
      ndr_bps: cellCustomerNrrBps,
      grr_bps: cellCustomerGrrBps,
      customer_cohort_nrr_bps: cellCustomerNrrBps,
      customer_cohort_nrr_pct: bpsToPct(cellCustomerNrrBps),
      subscription_cohort_retention_bps: cellSubRetentionBps,
      subscription_cohort_retention_pct: bpsToPct(cellSubRetentionBps),
      gross_retention_pct: bpsToPct(cellCustomerGrrBps),
    });
  }
  return [...byKey.values()];
}

interface FxConversionSpec {
  currencies: string[];
  /** For each currency, exact multiplier numerator (rate_micros or 1_000_000) & denominator + exponent diff */
  multNums: string[];
  multDens: string[];
}

function buildFxSqlArrays(
  sourceCurrencies: ReadonlyArray<string>,
  targetCurrency: string,
  fxMap: Map<string, number>,
): { spec: FxConversionSpec; missingPairs: string[] } {
  const target = targetCurrency.toUpperCase();
  const targetExp = getCurrencyMinorUnitExponent(target);
  const missingPairs = new Set<string>();
  const currencies: string[] = [];
  const multNums: string[] = [];
  const multDens: string[] = [];

  for (const rawCcy of new Set(sourceCurrencies.map((c) => c.toUpperCase()))) {
    const fromExp = getCurrencyMinorUnitExponent(rawCcy);
    const expDiff = targetExp - fromExp;
    if (rawCcy === target) {
      currencies.push(rawCcy);
      multNums.push('1');
      multDens.push('1');
      continue;
    }
    const direct = fxMap.get(`${rawCcy}->${target}`);
    const inverse = fxMap.get(`${target}->${rawCcy}`);
    let num: bigint;
    let den: bigint;
    if (direct && direct > 0) {
      num = BigInt(Math.trunc(direct));
      den = 1_000_000n;
    } else if (inverse && inverse > 0) {
      num = 1_000_000n;
      den = BigInt(Math.trunc(inverse));
    } else {
      missingPairs.add(`${rawCcy}->${target}`);
      continue;
    }
    if (expDiff > 0) {
      num *= 10n ** BigInt(expDiff);
    } else if (expDiff < 0) {
      den *= 10n ** BigInt(-expDiff);
    }
    currencies.push(rawCcy);
    multNums.push(num.toString());
    multDens.push(den.toString());
  }

  return {
    spec: { currencies, multNums, multDens },
    missingPairs: [...missingPairs].sort(),
  };
}

/**
 * Zero-heuristic, whole-org SQL SaaS metrics engine under PostgreSQL 18 FORCE RLS.
 * Queries ALL rows in `crm_subscriptions`, `crm_subscription_revisions`, and `crm_deals`
 * with zero sample cap, strict per-currency isolation, exact waterfall accounting identity,
 * exact cohort NDR/GRR, cohort retention matrix, and fail-closed FX consolidation.
 */
export async function getCanonicalSaasMetrics(
  pool: Pool,
  ctx: ActorContext,
  opts: CanonicalSaasMetricsOptions,
): Promise<CanonicalSaasMetricsResult> {
  const startDate = assertValidIsoDate(opts.startDate, 'start_date');
  const endDate = assertValidIsoDate(opts.endDate, 'end_date');
  if (endDate < startDate) {
    throw new CrmDomainError(422, 'INVALID_DATE_RANGE', 'end_date must be on or after start_date');
  }
  const cohortGrain: 'month' | 'quarter' = opts.cohortGrain === 'month' ? 'month' : 'quarter';
  const targetCurrency = opts.targetCurrency ? assertValidCurrency(opts.targetCurrency, 'currency') : null;
  const renewalsAnchorDate = opts.renewalsAnchorDate
    ? assertValidIsoDate(opts.renewalsAnchorDate, 'renewalsAnchorDate')
    : endDate;

  return withOrgRead(pool, ctx.orgId, async (client) => {
    // 1. Per-currency bookings, point-in-time ARR/MRR, waterfall, and exact cohort NDR/GRR (whole-org SQL)
    // Explicitly excludes paused and manually held pending subscriptions from active paying ARR & customers.
    const perCurrencyRes = await client.query<RawCurrencyMetricsRow>(
      `WITH eligible_subs AS (
         SELECT s.*
         FROM public.crm_subscriptions s
         WHERE s.status <> 'paused'
           AND NOT (s.status = 'pending' AND s.current_arr_cents > 0)
       ),
       start_snap AS (
         SELECT DISTINCT ON (r.subscription_id)
           r.subscription_id,
           s.company_id,
           UPPER(s.currency) AS currency,
           CASE WHEN r.event_type = 'churn' THEN 0::bigint ELSE r.new_arr_cents::bigint END AS arr_cents,
           CASE WHEN r.event_type = 'churn' THEN 0::bigint ELSE r.new_mrr_cents::bigint END AS mrr_cents
         FROM public.crm_subscription_revisions r
         JOIN eligible_subs s ON s.id = r.subscription_id
         WHERE r.effective_from <= $1::date
         ORDER BY r.subscription_id, r.effective_from DESC, r.revision_num DESC
       ),
       end_snap AS (
         SELECT DISTINCT ON (r.subscription_id)
           r.subscription_id,
           s.company_id,
           UPPER(s.currency) AS currency,
           CASE WHEN r.event_type = 'churn' THEN 0::bigint ELSE r.new_arr_cents::bigint END AS arr_cents,
           CASE WHEN r.event_type = 'churn' THEN 0::bigint ELSE r.new_mrr_cents::bigint END AS mrr_cents
         FROM public.crm_subscription_revisions r
         JOIN eligible_subs s ON s.id = r.subscription_id
         WHERE r.effective_from <= $2::date
         ORDER BY r.subscription_id, r.effective_from DESC, r.revision_num DESC
       ),
       period_revs AS (
         SELECT
           r.subscription_id,
           UPPER(r.currency) AS currency,
           r.event_type,
           r.delta_arr_cents::bigint AS delta_arr_cents,
           (r.new_mrr_cents::bigint - r.previous_mrr_cents::bigint)::bigint AS delta_mrr_cents
         FROM public.crm_subscription_revisions r
         JOIN eligible_subs s ON s.id = r.subscription_id
         WHERE r.effective_from > $1::date
           AND r.effective_from <= $2::date
       ),
       waterfall_by_ccy AS (
         SELECT
           currency,
           COALESCE(SUM(CASE WHEN event_type = 'new' THEN delta_arr_cents ELSE 0 END), 0)::bigint AS new_arr_cents,
           COALESCE(SUM(CASE
             WHEN event_type = 'expansion' THEN delta_arr_cents
             WHEN event_type = 'renewal' AND delta_arr_cents > 0 THEN delta_arr_cents
             ELSE 0
           END), 0)::bigint AS expansion_arr_cents,
           COALESCE(SUM(CASE WHEN event_type = 'reactivation' THEN delta_arr_cents ELSE 0 END), 0)::bigint AS reactivation_arr_cents,
           COALESCE(SUM(CASE
             WHEN event_type = 'contraction' THEN -delta_arr_cents
             WHEN event_type = 'renewal' AND delta_arr_cents < 0 THEN -delta_arr_cents
             ELSE 0
           END), 0)::bigint AS contraction_arr_cents,
           COALESCE(SUM(CASE WHEN event_type = 'churn' THEN -delta_arr_cents ELSE 0 END), 0)::bigint AS churn_arr_cents,
           COALESCE(SUM(CASE WHEN event_type = 'new' THEN delta_mrr_cents ELSE 0 END), 0)::bigint AS new_business_mrr_cents,
           COALESCE(SUM(CASE
             WHEN event_type = 'expansion' THEN delta_mrr_cents
             WHEN event_type = 'renewal' AND delta_mrr_cents > 0 THEN delta_mrr_cents
             ELSE 0
           END), 0)::bigint AS expansion_mrr_cents,
           COALESCE(SUM(CASE WHEN event_type = 'reactivation' THEN delta_mrr_cents ELSE 0 END), 0)::bigint AS reactivation_mrr_cents,
           COALESCE(SUM(CASE
             WHEN event_type = 'contraction' THEN -delta_mrr_cents
             WHEN event_type = 'renewal' AND delta_mrr_cents < 0 THEN -delta_mrr_cents
             ELSE 0
           END), 0)::bigint AS contraction_mrr_cents,
           COALESCE(SUM(CASE WHEN event_type = 'churn' THEN -delta_mrr_cents ELSE 0 END), 0)::bigint AS churn_mrr_cents
         FROM period_revs
         GROUP BY currency
       ),
       start_by_ccy AS (
         SELECT
           currency,
           COALESCE(SUM(arr_cents), 0)::bigint AS beginning_arr_cents,
           COALESCE(SUM(mrr_cents), 0)::bigint AS beginning_mrr_cents,
           COUNT(*) FILTER (WHERE arr_cents > 0)::int AS starting_subscriptions,
           COUNT(DISTINCT company_id) FILTER (WHERE arr_cents > 0)::int AS starting_customers
         FROM start_snap
         GROUP BY currency
       ),
       end_by_ccy AS (
         SELECT
           currency,
           COALESCE(SUM(arr_cents), 0)::bigint AS ending_arr_cents,
           COALESCE(SUM(mrr_cents), 0)::bigint AS ending_mrr_cents,
           COUNT(*) FILTER (WHERE arr_cents > 0)::int AS active_subscriptions,
           COUNT(DISTINCT company_id) FILTER (WHERE arr_cents > 0)::int AS active_customers
         FROM end_snap
         GROUP BY currency
       ),
       sub_cohort_by_ccy AS (
         SELECT
           st.currency,
           COALESCE(SUM(st.arr_cents), 0)::bigint AS cohort_starting_arr_cents,
           COALESCE(SUM(COALESCE(en.arr_cents, 0)), 0)::bigint AS subscription_cohort_ending_arr_cents,
           COALESCE(SUM(LEAST(COALESCE(en.arr_cents, 0), st.arr_cents)), 0)::bigint AS subscription_cohort_grr_retained_arr_cents,
           COUNT(*)::int AS cohort_starting_subscriptions,
           COUNT(*) FILTER (WHERE COALESCE(en.arr_cents, 0) > 0)::int AS cohort_retained_subscriptions
         FROM start_snap st
         LEFT JOIN end_snap en ON en.subscription_id = st.subscription_id
         WHERE st.arr_cents > 0
         GROUP BY st.currency
       ),
       start_customers_by_ccy AS (
         SELECT
           currency,
           company_id,
           COALESCE(SUM(arr_cents), 0)::bigint AS start_arr_cents
         FROM start_snap
         GROUP BY currency, company_id
         HAVING COALESCE(SUM(arr_cents), 0) > 0
       ),
       end_customers_by_ccy AS (
         SELECT
           currency,
           company_id,
           COALESCE(SUM(arr_cents), 0)::bigint AS end_arr_cents
         FROM end_snap
         GROUP BY currency, company_id
       ),
       customer_cohort_by_ccy AS (
         SELECT
           sc.currency,
           COALESCE(SUM(COALESCE(ec.end_arr_cents, 0)), 0)::bigint AS customer_cohort_ending_arr_cents,
           COALESCE(SUM(LEAST(COALESCE(ec.end_arr_cents, 0), sc.start_arr_cents)), 0)::bigint AS customer_cohort_grr_retained_arr_cents,
           COUNT(*)::int AS cohort_starting_customers,
           COUNT(*) FILTER (WHERE COALESCE(ec.end_arr_cents, 0) > 0)::int AS cohort_retained_customers
         FROM start_customers_by_ccy sc
         LEFT JOIN end_customers_by_ccy ec
           ON ec.currency = sc.currency
          AND ec.company_id = sc.company_id
         GROUP BY sc.currency
       ),
       deal_line_agg AS (
         SELECT
           deal_id,
           COUNT(*)::int AS line_item_count,
           COALESCE(SUM(
             ROUND(
               quantity * unit_price_cents * ((10000 - discount_bps) / 10000.0) *
               CASE billing_interval WHEN 'monthly' THEN 12 WHEN 'annual' THEN 1 ELSE 0 END
             )
           ), 0)::bigint AS recurring_arr_cents,
           COALESCE(SUM(
             ROUND(
               quantity * unit_price_cents * ((10000 - discount_bps) / 10000.0) *
               CASE billing_interval WHEN 'one_time' THEN 1 ELSE 0 END
             )
           ), 0)::bigint AS one_time_cents
         FROM public.crm_deal_line_items
         GROUP BY deal_id
       ),
       deal_rev_agg AS (
         SELECT
           source_deal_id AS deal_id,
           COALESCE(SUM(GREATEST(0, delta_arr_cents)), 0)::bigint AS rev_recurring_arr_cents,
           COALESCE(SUM(one_time_cents), 0)::bigint AS rev_one_time_cents
         FROM public.crm_subscription_revisions
         WHERE source_deal_id IS NOT NULL
         GROUP BY source_deal_id
       ),
       bookings_by_ccy AS (
         SELECT
           UPPER(COALESCE(NULLIF(BTRIM(d.currency), ''), 'USD')) AS currency,
           COUNT(*)::int AS closed_won_deals_count,
           COALESCE(SUM(d.amount_cents), 0)::bigint AS closed_won_bookings_cents,
           COALESCE(SUM(
             CASE
               WHEN li.deal_id IS NOT NULL THEN li.recurring_arr_cents
               WHEN rv.deal_id IS NOT NULL THEN rv.rev_recurring_arr_cents
               WHEN LOWER(COALESCE(d.custom_fields->>'billing_interval', '')) = 'monthly' THEN d.amount_cents * 12
               WHEN LOWER(COALESCE(d.custom_fields->>'billing_interval', '')) = 'annual' THEN d.amount_cents
               ELSE 0
             END
           ), 0)::bigint AS recurring_bookings_cents,
           COALESCE(SUM(
             CASE
               WHEN li.deal_id IS NOT NULL THEN li.one_time_cents
               WHEN rv.deal_id IS NOT NULL THEN rv.rev_one_time_cents
               WHEN LOWER(COALESCE(d.custom_fields->>'billing_interval', '')) = 'one_time' THEN d.amount_cents
               ELSE 0
             END
           ), 0)::bigint AS one_time_bookings_cents,
           COALESCE(SUM(
             CASE
               WHEN li.deal_id IS NULL
                 AND rv.deal_id IS NULL
                 AND LOWER(COALESCE(d.custom_fields->>'billing_interval', '')) NOT IN ('one_time', 'monthly', 'annual')
               THEN d.amount_cents
               ELSE 0
             END
           ), 0)::bigint AS unclassified_bookings_cents
         FROM public.crm_deals d
         LEFT JOIN deal_line_agg li ON li.deal_id = d.id
         LEFT JOIN deal_rev_agg rv ON rv.deal_id = d.id
         WHERE d.archived_at IS NULL
           AND d.status = 'won'
           AND COALESCE((d.won_at AT TIME ZONE 'UTC')::date, d.close_date) BETWEEN $1::date AND $2::date
         GROUP BY 1
       ),
       all_ccys AS (
         SELECT currency FROM start_by_ccy
         UNION
         SELECT currency FROM end_by_ccy
         UNION
         SELECT currency FROM waterfall_by_ccy
         UNION
         SELECT currency FROM bookings_by_ccy
         UNION
         SELECT UPPER(currency) AS currency FROM eligible_subs WHERE status = 'active'
       )
       SELECT
         c.currency,
         COALESCE(sb.beginning_arr_cents, 0)::text AS beginning_arr_cents,
         COALESCE(sb.beginning_mrr_cents, 0)::text AS beginning_mrr_cents,
         COALESCE(sb.starting_subscriptions, 0) AS starting_subscriptions,
         COALESCE(sb.starting_customers, 0) AS starting_customers,
         COALESCE(wf.new_arr_cents, 0)::text AS new_arr_cents,
         COALESCE(wf.expansion_arr_cents, 0)::text AS expansion_arr_cents,
         COALESCE(wf.reactivation_arr_cents, 0)::text AS reactivation_arr_cents,
         COALESCE(wf.contraction_arr_cents, 0)::text AS contraction_arr_cents,
         COALESCE(wf.churn_arr_cents, 0)::text AS churn_arr_cents,
         COALESCE(wf.new_business_mrr_cents, 0)::text AS new_business_mrr_cents,
         COALESCE(wf.expansion_mrr_cents, 0)::text AS expansion_mrr_cents,
         COALESCE(wf.reactivation_mrr_cents, 0)::text AS reactivation_mrr_cents,
         COALESCE(wf.contraction_mrr_cents, 0)::text AS contraction_mrr_cents,
         COALESCE(wf.churn_mrr_cents, 0)::text AS churn_mrr_cents,
         COALESCE(eb.ending_arr_cents, 0)::text AS ending_arr_cents,
         COALESCE(eb.ending_mrr_cents, 0)::text AS ending_mrr_cents,
         COALESCE(eb.active_subscriptions, 0) AS active_subscriptions,
         COALESCE(eb.active_customers, 0) AS active_customers,
         COALESCE(cn.cohort_starting_arr_cents, 0)::text AS cohort_starting_arr_cents,
         COALESCE(cn.subscription_cohort_ending_arr_cents, 0)::text AS subscription_cohort_ending_arr_cents,
         COALESCE(cn.subscription_cohort_grr_retained_arr_cents, 0)::text AS subscription_cohort_grr_retained_arr_cents,
         COALESCE(ccn.customer_cohort_ending_arr_cents, 0)::text AS customer_cohort_ending_arr_cents,
         COALESCE(ccn.customer_cohort_grr_retained_arr_cents, 0)::text AS customer_cohort_grr_retained_arr_cents,
         COALESCE(cn.cohort_starting_subscriptions, 0) AS cohort_starting_subscriptions,
         COALESCE(cn.cohort_retained_subscriptions, 0) AS cohort_retained_subscriptions,
         COALESCE(ccn.cohort_starting_customers, 0) AS cohort_starting_customers,
         COALESCE(ccn.cohort_retained_customers, 0) AS cohort_retained_customers,
         COALESCE(bk.closed_won_deals_count, 0) AS closed_won_deals_count,
         COALESCE(bk.closed_won_bookings_cents, 0)::text AS closed_won_bookings_cents,
         COALESCE(bk.recurring_bookings_cents, 0)::text AS recurring_bookings_cents,
         COALESCE(bk.one_time_bookings_cents, 0)::text AS one_time_bookings_cents,
         COALESCE(bk.unclassified_bookings_cents, 0)::text AS unclassified_bookings_cents
       FROM all_ccys c
       LEFT JOIN start_by_ccy sb ON sb.currency = c.currency
       LEFT JOIN end_by_ccy eb ON eb.currency = c.currency
       LEFT JOIN waterfall_by_ccy wf ON wf.currency = c.currency
       LEFT JOIN sub_cohort_by_ccy cn ON cn.currency = c.currency
       LEFT JOIN customer_cohort_by_ccy ccn ON ccn.currency = c.currency
       LEFT JOIN bookings_by_ccy bk ON bk.currency = c.currency
       ORDER BY COALESCE(eb.ending_arr_cents, 0) DESC, c.currency ASC`,
      [startDate, endDate],
    );

    const byCurrency = perCurrencyRes.rows.map(buildCurrencyMetricsFromRow);

    // 2. Cohort Retention Matrix (per-currency, grouped by started_on month or quarter, periods 0..N)
    const cohortRes = await client.query<RawCohortCellRow>(
      `WITH base_subs AS (
         SELECT
           s.id AS subscription_id,
           s.company_id,
           UPPER(s.currency) AS currency,
           date_trunc($2::text, s.started_on)::date AS cohort_start,
           COALESCE(r1.new_arr_cents, s.current_arr_cents)::bigint AS initial_arr_cents
         FROM public.crm_subscriptions s
         LEFT JOIN public.crm_subscription_revisions r1
           ON r1.subscription_id = s.id AND r1.revision_num = 1
         WHERE s.started_on <= $1::date
           AND s.status <> 'paused'
           AND NOT (s.status = 'pending' AND s.current_arr_cents > 0)
       ),
       customer_first_cohort AS (
         SELECT
           currency,
           company_id,
           MIN(cohort_start) AS first_cohort_start
         FROM base_subs
         WHERE initial_arr_cents > 0
         GROUP BY currency, company_id
       ),
       cohort_customers AS (
         SELECT
           bs.currency,
           bs.cohort_start,
           bs.company_id,
           COALESCE(SUM(bs.initial_arr_cents), 0)::bigint AS start_arr_cents
         FROM base_subs bs
         JOIN customer_first_cohort cfc
           ON cfc.currency = bs.currency
          AND cfc.company_id = bs.company_id
          AND cfc.first_cohort_start = bs.cohort_start
         GROUP BY bs.currency, bs.cohort_start, bs.company_id
       ),
       cohort_customer_totals AS (
         SELECT
           currency,
           cohort_start,
           COUNT(*)::int AS starting_customers,
           COALESCE(SUM(start_arr_cents), 0)::bigint AS customer_cohort_starting_arr_cents
         FROM cohort_customers
         GROUP BY currency, cohort_start
       ),
       cohorts AS (
         SELECT
           bs.currency,
           bs.cohort_start,
           CASE
             WHEN $2 = 'quarter' THEN
               EXTRACT(YEAR FROM bs.cohort_start)::int::text || '-Q' || EXTRACT(QUARTER FROM bs.cohort_start)::int::text
             ELSE
               to_char(bs.cohort_start, 'YYYY-MM')
           END AS cohort_period,
           COUNT(*)::int AS starting_subscriptions,
           COALESCE(cct.starting_customers, 0)::int AS starting_customers,
           COALESCE(SUM(bs.initial_arr_cents), 0)::bigint AS starting_arr_cents,
           COALESCE(cct.customer_cohort_starting_arr_cents, 0)::bigint AS customer_cohort_starting_arr_cents,
           LEAST(
             24,
             CASE
               WHEN $2 = 'quarter' THEN
                 ((EXTRACT(YEAR FROM date_trunc('quarter', $1::date))::int - EXTRACT(YEAR FROM bs.cohort_start)::int) * 4)
                 + (EXTRACT(QUARTER FROM date_trunc('quarter', $1::date))::int - EXTRACT(QUARTER FROM bs.cohort_start)::int)
               ELSE
                 ((EXTRACT(YEAR FROM date_trunc('month', $1::date))::int - EXTRACT(YEAR FROM bs.cohort_start)::int) * 12)
                 + (EXTRACT(MONTH FROM date_trunc('month', $1::date))::int - EXTRACT(MONTH FROM bs.cohort_start)::int)
             END
           )::int AS max_period_idx
         FROM base_subs bs
         LEFT JOIN cohort_customer_totals cct
           ON cct.currency = bs.currency
          AND cct.cohort_start = bs.cohort_start
         GROUP BY bs.currency, bs.cohort_start, cct.starting_customers, cct.customer_cohort_starting_arr_cents
       ),
       cohort_summary AS (
         SELECT
           bs.currency,
           bs.cohort_start,
           COUNT(*) FILTER (WHERE COALESCE(end_snap.arr_cents, 0) > 0)::int AS current_retained_subscriptions,
           COALESCE(SUM(COALESCE(end_snap.arr_cents, 0)), 0)::bigint AS current_arr_cents,
           COALESCE(SUM(LEAST(COALESCE(end_snap.arr_cents, 0), bs.initial_arr_cents)), 0)::bigint AS current_grr_retained_arr_cents
         FROM base_subs bs
         LEFT JOIN LATERAL (
           SELECT CASE WHEN r.event_type = 'churn' THEN 0::bigint ELSE r.new_arr_cents::bigint END AS arr_cents
           FROM public.crm_subscription_revisions r
           WHERE r.subscription_id = bs.subscription_id
             AND r.effective_from <= $1::date
           ORDER BY r.effective_from DESC, r.revision_num DESC
           LIMIT 1
         ) end_snap ON true
         GROUP BY bs.currency, bs.cohort_start
       ),
       cohort_customer_summary AS (
         SELECT
           cc.currency,
           cc.cohort_start,
           COUNT(*) FILTER (WHERE COALESCE(cur.arr_cents, 0) > 0)::int AS current_retained_customers,
           COALESCE(SUM(COALESCE(cur.arr_cents, 0)), 0)::bigint AS current_customer_cohort_arr_cents,
           COALESCE(SUM(LEAST(COALESCE(cur.arr_cents, 0), cc.start_arr_cents)), 0)::bigint AS current_customer_cohort_grr_arr_cents
         FROM cohort_customers cc
         LEFT JOIN LATERAL (
           SELECT COALESCE(SUM(
             CASE WHEN latest.event_type = 'churn' THEN 0::bigint ELSE COALESCE(latest.new_arr_cents, 0)::bigint END
           ), 0)::bigint AS arr_cents
           FROM public.crm_subscriptions s2
           LEFT JOIN LATERAL (
             SELECT r2.event_type, r2.new_arr_cents
             FROM public.crm_subscription_revisions r2
             WHERE r2.subscription_id = s2.id
               AND r2.effective_from <= $1::date
             ORDER BY r2.effective_from DESC, r2.revision_num DESC
             LIMIT 1
           ) latest ON true
           WHERE s2.company_id = cc.company_id
             AND UPPER(s2.currency) = cc.currency
             AND s2.status <> 'paused'
             AND NOT (s2.status = 'pending' AND s2.current_arr_cents > 0)
         ) cur ON true
         GROUP BY cc.currency, cc.cohort_start
       ),
       cohort_periods AS (
         SELECT
           c.currency,
           c.cohort_start,
           c.cohort_period,
           c.starting_subscriptions,
           c.starting_customers,
           c.starting_arr_cents,
           c.customer_cohort_starting_arr_cents,
           gs.period_idx,
           LEAST(
             $1::date,
             CASE
               WHEN $2 = 'quarter' THEN (c.cohort_start + ((gs.period_idx + 1) * INTERVAL '3 months') - INTERVAL '1 day')::date
               ELSE (c.cohort_start + ((gs.period_idx + 1) * INTERVAL '1 month') - INTERVAL '1 day')::date
             END
           ) AS as_of_date,
           CASE
             WHEN $2 = 'quarter' THEN
               EXTRACT(YEAR FROM (c.cohort_start + (gs.period_idx * INTERVAL '3 months')))::int::text
               || '-Q' ||
               EXTRACT(QUARTER FROM (c.cohort_start + (gs.period_idx * INTERVAL '3 months')))::int::text
             ELSE
               to_char(c.cohort_start + (gs.period_idx * INTERVAL '1 month'), 'YYYY-MM')
           END AS period_label
         FROM cohorts c
         CROSS JOIN LATERAL generate_series(0, GREATEST(0, c.max_period_idx)) AS gs(period_idx)
       )
       SELECT
         cp.currency,
         cp.cohort_period,
         cp.cohort_start::text AS cohort_start,
         cp.starting_subscriptions,
         cp.starting_customers,
         cp.starting_arr_cents::text AS starting_arr_cents,
         cp.customer_cohort_starting_arr_cents::text AS customer_cohort_starting_arr_cents,
         COALESCE(cs.current_retained_subscriptions, 0)::int AS current_retained_subscriptions,
         COALESCE(ccs.current_retained_customers, 0)::int AS current_retained_customers,
         COALESCE(cs.current_arr_cents, 0)::text AS current_arr_cents,
         COALESCE(cs.current_grr_retained_arr_cents, 0)::text AS current_grr_retained_arr_cents,
         COALESCE(ccs.current_customer_cohort_arr_cents, 0)::text AS current_customer_cohort_arr_cents,
         COALESCE(ccs.current_customer_cohort_grr_arr_cents, 0)::text AS current_customer_cohort_grr_arr_cents,
         cp.period_idx,
         cp.period_label,
         cp.as_of_date::text AS as_of_date,
         COALESCE(agg.retained_subscriptions, 0)::int AS retained_subscriptions,
         COALESCE(cagg.retained_customers, 0)::int AS retained_customers,
         COALESCE(agg.retained_arr_cents, 0)::text AS retained_arr_cents,
         COALESCE(agg.grr_retained_arr_cents, 0)::text AS grr_retained_arr_cents,
         COALESCE(cagg.customer_cohort_retained_arr_cents, 0)::text AS customer_cohort_retained_arr_cents,
         COALESCE(cagg.customer_cohort_grr_retained_arr_cents, 0)::text AS customer_cohort_grr_retained_arr_cents
       FROM cohort_periods cp
       JOIN cohort_summary cs
         ON cs.currency = cp.currency
        AND cs.cohort_start = cp.cohort_start
       LEFT JOIN cohort_customer_summary ccs
         ON ccs.currency = cp.currency
        AND ccs.cohort_start = cp.cohort_start
       LEFT JOIN LATERAL (
         SELECT
           COUNT(*) FILTER (WHERE COALESCE(snap.arr_cents, 0) > 0)::int AS retained_subscriptions,
           COALESCE(SUM(COALESCE(snap.arr_cents, 0)), 0)::bigint AS retained_arr_cents,
           COALESCE(SUM(LEAST(COALESCE(snap.arr_cents, 0), bs.initial_arr_cents)), 0)::bigint AS grr_retained_arr_cents
         FROM base_subs bs
         LEFT JOIN LATERAL (
           SELECT CASE WHEN r.event_type = 'churn' THEN 0::bigint ELSE r.new_arr_cents::bigint END AS arr_cents
           FROM public.crm_subscription_revisions r
           WHERE r.subscription_id = bs.subscription_id
             AND r.effective_from <= cp.as_of_date
           ORDER BY r.effective_from DESC, r.revision_num DESC
           LIMIT 1
         ) snap ON true
         WHERE bs.currency = cp.currency
           AND bs.cohort_start = cp.cohort_start
       ) agg ON true
       LEFT JOIN LATERAL (
         SELECT
           COUNT(*) FILTER (WHERE COALESCE(csnap.arr_cents, 0) > 0)::int AS retained_customers,
           COALESCE(SUM(COALESCE(csnap.arr_cents, 0)), 0)::bigint AS customer_cohort_retained_arr_cents,
           COALESCE(SUM(LEAST(COALESCE(csnap.arr_cents, 0), cc.start_arr_cents)), 0)::bigint AS customer_cohort_grr_retained_arr_cents
         FROM cohort_customers cc
         LEFT JOIN LATERAL (
           SELECT COALESCE(SUM(
             CASE WHEN latest.event_type = 'churn' THEN 0::bigint ELSE COALESCE(latest.new_arr_cents, 0)::bigint END
           ), 0)::bigint AS arr_cents
           FROM public.crm_subscriptions s2
           LEFT JOIN LATERAL (
             SELECT r2.event_type, r2.new_arr_cents
             FROM public.crm_subscription_revisions r2
             WHERE r2.subscription_id = s2.id
               AND r2.effective_from <= cp.as_of_date
             ORDER BY r2.effective_from DESC, r2.revision_num DESC
             LIMIT 1
           ) latest ON true
           WHERE s2.company_id = cc.company_id
             AND UPPER(s2.currency) = cc.currency
             AND s2.status <> 'paused'
             AND NOT (s2.status = 'pending' AND s2.current_arr_cents > 0)
         ) csnap ON true
         WHERE cc.currency = cp.currency
           AND cc.cohort_start = cp.cohort_start
       ) cagg ON true
       ORDER BY cp.currency ASC, cp.cohort_start ASC, cp.period_idx ASC`,
      [endDate, cohortGrain],
    );
    const cohorts = assembleCohortRows(cohortRes.rows);

    // 3. Canonical Upcoming Renewals (all effectively active paying subscriptions as of renewalsAnchorDate renewing within 90 days or overdue)
    const renewalsRes = await client.query<{
      subscription_id: string;
      company_id: string;
      company_name: string;
      plan_name: string;
      primary_person_id: string | null;
      owner_id: string | null;
      origin_deal_id: string | null;
      currency: string;
      billing_interval: SubscriptionBillingInterval;
      arr_cents: string;
      mrr_cents: string;
      current_term_start: string;
      renewal_date: string;
      auto_renew: boolean;
      days_until_renewal: number;
      scheduled_churn_on: string | null;
      open_renewal_deal_id: string | null;
      open_renewal_deal_title: string | null;
      open_renewal_stage_slug: string | null;
      company_updated_at: Date | string | null;
    }>(
      `SELECT
         s.id AS subscription_id,
         s.company_id,
         COALESCE(c.name, COALESCE(sched_term.plan_name, s.plan_name)) AS company_name,
         COALESCE(sched_term.plan_name, s.plan_name) AS plan_name,
         s.primary_person_id,
         COALESCE(s.owner_id, c.owner_id) AS owner_id,
         s.origin_deal_id,
         UPPER(s.currency) AS currency,
         COALESCE(sched_term.billing_interval, s.billing_interval) AS billing_interval,
         COALESCE(eff.new_arr_cents, s.current_arr_cents)::text AS arr_cents,
         COALESCE(eff.new_mrr_cents, s.current_mrr_cents)::text AS mrr_cents,
         COALESCE(sched_term.current_term_start, s.current_term_start)::text AS current_term_start,
         COALESCE(sched_term.current_term_end, s.current_term_end)::text AS renewal_date,
         s.auto_renew,
         (COALESCE(sched_term.current_term_end, s.current_term_end) - $1::date)::int AS days_until_renewal,
         fut_churn.effective_from::text AS scheduled_churn_on,
         open_ren.deal_id AS open_renewal_deal_id,
         open_ren.deal_title AS open_renewal_deal_title,
         open_ren.stage_slug AS open_renewal_stage_slug,
         c.updated_at AS company_updated_at
       FROM public.crm_subscriptions s
       LEFT JOIN public.crm_companies c ON c.id = s.company_id AND c.archived_at IS NULL
       LEFT JOIN LATERAL (
         SELECT r.id, r.event_type, r.new_arr_cents, r.new_mrr_cents
         FROM public.crm_subscription_revisions r
         WHERE r.subscription_id = s.id
           AND r.effective_from <= $1::date
         ORDER BY (r.effective_to IS NULL OR r.effective_to >= $1::date) DESC,
                  r.effective_from DESC,
                  r.revision_num DESC
         LIMIT 1
       ) eff ON true
       LEFT JOIN LATERAL (
         SELECT r.effective_from
         FROM public.crm_subscription_revisions r
         WHERE r.subscription_id = s.id
           AND r.effective_from > $1::date
           AND r.event_type = 'churn'
         ORDER BY r.effective_from ASC, r.revision_num ASC
         LIMIT 1
       ) fut_churn ON true
       ${scheduledTermUpdateLateralSql('$1')}
       LEFT JOIN LATERAL (
         SELECT d.id AS deal_id, d.title AS deal_title, d.stage_slug
         FROM public.crm_deals d
         WHERE d.archived_at IS NULL
           AND d.status = 'open'
           AND d.company_id = s.company_id
           AND (
             (s.external_contract_key IS NOT NULL AND d.subscription_contract_id = s.external_contract_key)
             OR d.title ~* '\\m(renew|renewal|retainer|annual|subscription|contract)\\M'
             OR d.stage_slug ~* '\\m(renew|renewal)\\M'
           )
         ORDER BY d.close_date ASC NULLS LAST, d.id ASC
         LIMIT 1
       ) open_ren ON true
       WHERE s.status <> 'paused'
         AND NOT (s.status = 'pending' AND s.current_arr_cents > 0)
         AND eff.id IS NOT NULL
         AND eff.event_type <> 'churn'
         AND eff.new_arr_cents > 0
         AND COALESCE(sched_term.current_term_end, s.current_term_end) <= ($1::date + INTERVAL '90 days')::date
       ORDER BY COALESCE(sched_term.current_term_end, s.current_term_end) ASC, UPPER(s.currency) ASC, eff.new_arr_cents DESC, s.id ASC`,
      [renewalsAnchorDate],
    );

    const anchorMs = Date.parse(`${renewalsAnchorDate}T00:00:00Z`);
    const renewalItems: CanonicalUpcomingRenewalItem[] = renewalsRes.rows.map((r) => {
      const daysUntil = toSafeInt(r.days_until_renewal);
      const window: CanonicalUpcomingRenewalItem['window'] =
        daysUntil < 0 ? 'overdue' : daysUntil <= 30 ? '30d' : daysUntil <= 60 ? '60d' : '90d';
      const hasOpenDeal = Boolean(r.open_renewal_deal_id);
      const riskReasons: string[] = [];
      if (r.scheduled_churn_on) riskReasons.push(`Scheduled churn on ${r.scheduled_churn_on.slice(0, 10)}`);
      if (daysUntil < 0) riskReasons.push(`Renewal date passed ${Math.abs(daysUntil)}d ago`);
      if (!r.auto_renew) riskReasons.push('Auto-renew disabled');
      if (!hasOpenDeal && daysUntil <= 45) riskReasons.push('No open renewal opportunity');
      if (r.company_updated_at) {
        const updMs = Date.parse(toIsoTimestamp(r.company_updated_at));
        if (Number.isFinite(updMs)) {
          const staleDays = Math.round((anchorMs - updMs) / 86_400_000);
          if (staleDays >= 30) riskReasons.push(`No account updates in ${staleDays}d`);
        }
      }
      if (riskReasons.length === 0) {
        riskReasons.push(
          hasOpenDeal
            ? `Active renewal deal in ${r.open_renewal_stage_slug ?? 'pipeline'}`
            : 'Upcoming 90-day renewal window',
        );
      }
      const riskLevel: CanonicalUpcomingRenewalItem['risk_level'] =
        Boolean(r.scheduled_churn_on) ||
        daysUntil < 0 ||
        (!hasOpenDeal && daysUntil <= 30) ||
        (!r.auto_renew && daysUntil <= 30)
          ? 'high'
          : !hasOpenDeal || !r.auto_renew || daysUntil <= 45
            ? 'medium'
            : 'low';

      return {
        subscription_id: r.subscription_id,
        company_id: r.company_id,
        company_name: r.company_name,
        plan_name: r.plan_name,
        primary_person_id: r.primary_person_id,
        owner_id: r.owner_id,
        deal_id: r.open_renewal_deal_id ?? r.origin_deal_id,
        deal_title: r.open_renewal_deal_title ?? r.plan_name,
        currency: r.currency.toUpperCase(),
        billing_interval: r.billing_interval,
        arr_cents: toSafeInt(r.arr_cents),
        mrr_cents: toSafeInt(r.mrr_cents),
        current_term_start: r.current_term_start.slice(0, 10),
        renewal_date: r.renewal_date.slice(0, 10),
        days_until_renewal: daysUntil,
        auto_renew: Boolean(r.auto_renew),
        window,
        risk_level: riskLevel,
        risk_reasons: riskReasons,
        has_open_renewal_deal: hasOpenDeal,
      };
    });

    const renewalByCcyMap = new Map<
      string,
      {
        currency: string;
        overdue_arr_cents: number;
        next_30d_arr_cents: number;
        next_60d_arr_cents: number;
        next_90d_arr_cents: number;
        total_upcoming_arr_cents: number;
        at_risk_arr_cents: number;
      }
    >();
    let overdueCount = 0;
    let next30dCount = 0;
    let next60dCount = 0;
    let next90dCount = 0;

    for (const item of renewalItems) {
      let bucket = renewalByCcyMap.get(item.currency);
      if (!bucket) {
        bucket = {
          currency: item.currency,
          overdue_arr_cents: 0,
          next_30d_arr_cents: 0,
          next_60d_arr_cents: 0,
          next_90d_arr_cents: 0,
          total_upcoming_arr_cents: 0,
          at_risk_arr_cents: 0,
        };
        renewalByCcyMap.set(item.currency, bucket);
      }
      if (item.window === 'overdue') {
        overdueCount += 1;
        bucket.overdue_arr_cents += item.arr_cents;
      } else if (item.window === '30d') {
        next30dCount += 1;
        bucket.next_30d_arr_cents += item.arr_cents;
      } else if (item.window === '60d') {
        next60dCount += 1;
        bucket.next_60d_arr_cents += item.arr_cents;
      } else {
        next90dCount += 1;
        bucket.next_90d_arr_cents += item.arr_cents;
      }
      bucket.total_upcoming_arr_cents += item.arr_cents;
      if (item.risk_level === 'high' || item.risk_level === 'medium') {
        bucket.at_risk_arr_cents += item.arr_cents;
      }
    }

    const upcomingRenewals: CanonicalUpcomingRenewalsBucketSummary = {
      overdue: overdueCount,
      next_30d: next30dCount,
      next_60d: next60dCount,
      next_90d: next90dCount,
      total_upcoming: renewalItems.length,
      by_currency: [...renewalByCcyMap.values()].sort(
        (a, b) => b.total_upcoming_arr_cents - a.total_upcoming_arr_cents || a.currency.localeCompare(b.currency),
      ),
      items: renewalItems,
    };

    // 4. Optional explicit FX consolidation into targetCurrency (fail-closed on missing_fx_pairs!)
    let consolidated: CanonicalSaasCurrencyMetrics | null = null;
    let consolidatedCohorts: CanonicalCohortRow[] | null = null;
    let missingFxPairs: string[] = [];
    let fxConversionComplete = true;

    if (targetCurrency) {
      const fxRes = await client.query<{
        from_currency: string;
        to_currency: string;
        rate_micros: string | number;
      }>(`SELECT from_currency, to_currency, rate_micros FROM public.crm_fx_rates`);
      const fxMap = new Map<string, number>();
      for (const r of fxRes.rows) {
        fxMap.set(`${r.from_currency.toUpperCase()}->${r.to_currency.toUpperCase()}`, Number(r.rate_micros));
      }

      const sourceCurrencies = [
        ...byCurrency.map((b) => b.currency),
        ...cohorts.map((c) => c.currency),
        ...renewalItems.map((i) => i.currency),
      ];
      const { spec, missingPairs } = buildFxSqlArrays(sourceCurrencies, targetCurrency, fxMap);
      missingFxPairs = missingPairs;

      if (missingFxPairs.length > 0) {
        fxConversionComplete = false;
        consolidated = null;
        consolidatedCohorts = null;
      } else if (byCurrency.length === 0) {
        consolidated = buildCurrencyMetricsFromRow({
          currency: targetCurrency,
          beginning_arr_cents: '0',
          beginning_mrr_cents: '0',
          starting_subscriptions: 0,
          starting_customers: 0,
          new_arr_cents: '0',
          expansion_arr_cents: '0',
          reactivation_arr_cents: '0',
          contraction_arr_cents: '0',
          churn_arr_cents: '0',
          new_business_mrr_cents: '0',
          expansion_mrr_cents: '0',
          reactivation_mrr_cents: '0',
          contraction_mrr_cents: '0',
          churn_mrr_cents: '0',
          ending_arr_cents: '0',
          ending_mrr_cents: '0',
          active_subscriptions: 0,
          active_customers: 0,
          cohort_starting_arr_cents: '0',
          subscription_cohort_ending_arr_cents: '0',
          subscription_cohort_grr_retained_arr_cents: '0',
          customer_cohort_ending_arr_cents: '0',
          customer_cohort_grr_retained_arr_cents: '0',
          cohort_starting_subscriptions: 0,
          cohort_retained_subscriptions: 0,
          cohort_starting_customers: 0,
          cohort_retained_customers: 0,
          closed_won_deals_count: 0,
          closed_won_bookings_cents: '0',
          recurring_bookings_cents: '0',
          one_time_bookings_cents: '0',
          unclassified_bookings_cents: '0',
        });
        consolidatedCohorts = [];
      } else {
        // Compute exact FX-consolidated waterfall in SQL so per-revision converted deltas telescope
        // identically: conv(new) - conv(prev) sums to conv(ending) - conv(beginning) with 0 drift!
        const consRes = await client.query<RawCurrencyMetricsRow>(
          `WITH fx_tbl AS (
             SELECT u.ccy, u.num::numeric AS mult_num, u.den::numeric AS mult_den
             FROM unnest($3::text[], $4::text[], $5::text[]) AS u(ccy, num, den)
           ),
           eligible_subs AS (
             SELECT s.*
             FROM public.crm_subscriptions s
             WHERE s.status <> 'paused'
               AND NOT (s.status = 'pending' AND s.current_arr_cents > 0)
           ),
           start_snap AS (
             SELECT DISTINCT ON (r.subscription_id)
               r.subscription_id,
               s.company_id,
               CASE WHEN r.event_type = 'churn' THEN 0::bigint ELSE ROUND((r.new_arr_cents::numeric * fx.mult_num) / fx.mult_den)::bigint END AS arr_cents,
               CASE WHEN r.event_type = 'churn' THEN 0::bigint ELSE ROUND((r.new_mrr_cents::numeric * fx.mult_num) / fx.mult_den)::bigint END AS mrr_cents
             FROM public.crm_subscription_revisions r
             JOIN eligible_subs s ON s.id = r.subscription_id
             JOIN fx_tbl fx ON fx.ccy = UPPER(s.currency)
             WHERE r.effective_from <= $1::date
             ORDER BY r.subscription_id, r.effective_from DESC, r.revision_num DESC
           ),
           end_snap AS (
             SELECT DISTINCT ON (r.subscription_id)
               r.subscription_id,
               s.company_id,
               CASE WHEN r.event_type = 'churn' THEN 0::bigint ELSE ROUND((r.new_arr_cents::numeric * fx.mult_num) / fx.mult_den)::bigint END AS arr_cents,
               CASE WHEN r.event_type = 'churn' THEN 0::bigint ELSE ROUND((r.new_mrr_cents::numeric * fx.mult_num) / fx.mult_den)::bigint END AS mrr_cents
             FROM public.crm_subscription_revisions r
             JOIN eligible_subs s ON s.id = r.subscription_id
             JOIN fx_tbl fx ON fx.ccy = UPPER(s.currency)
             WHERE r.effective_from <= $2::date
             ORDER BY r.subscription_id, r.effective_from DESC, r.revision_num DESC
           ),
           period_revs AS (
             SELECT
               r.event_type,
               (
                 ROUND((r.new_arr_cents::numeric * fx.mult_num) / fx.mult_den)::bigint
                 - ROUND((r.previous_arr_cents::numeric * fx.mult_num) / fx.mult_den)::bigint
               )::bigint AS delta_arr_cents,
               (
                 ROUND((r.new_mrr_cents::numeric * fx.mult_num) / fx.mult_den)::bigint
                 - ROUND((r.previous_mrr_cents::numeric * fx.mult_num) / fx.mult_den)::bigint
               )::bigint AS delta_mrr_cents
             FROM public.crm_subscription_revisions r
             JOIN eligible_subs s ON s.id = r.subscription_id
             JOIN fx_tbl fx ON fx.ccy = UPPER(r.currency)
             WHERE r.effective_from > $1::date
               AND r.effective_from <= $2::date
           ),
           wf AS (
             SELECT
               COALESCE(SUM(CASE WHEN event_type = 'new' THEN delta_arr_cents ELSE 0 END), 0)::bigint AS new_arr_cents,
               COALESCE(SUM(CASE
                 WHEN event_type = 'expansion' THEN delta_arr_cents
                 WHEN event_type = 'renewal' AND delta_arr_cents > 0 THEN delta_arr_cents
                 ELSE 0
               END), 0)::bigint AS expansion_arr_cents,
               COALESCE(SUM(CASE WHEN event_type = 'reactivation' THEN delta_arr_cents ELSE 0 END), 0)::bigint AS reactivation_arr_cents,
               COALESCE(SUM(CASE
                 WHEN event_type = 'contraction' THEN -delta_arr_cents
                 WHEN event_type = 'renewal' AND delta_arr_cents < 0 THEN -delta_arr_cents
                 ELSE 0
               END), 0)::bigint AS contraction_arr_cents,
               COALESCE(SUM(CASE WHEN event_type = 'churn' THEN -delta_arr_cents ELSE 0 END), 0)::bigint AS churn_arr_cents,
               COALESCE(SUM(CASE WHEN event_type = 'new' THEN delta_mrr_cents ELSE 0 END), 0)::bigint AS new_business_mrr_cents,
               COALESCE(SUM(CASE
                 WHEN event_type = 'expansion' THEN delta_mrr_cents
                 WHEN event_type = 'renewal' AND delta_mrr_cents > 0 THEN delta_mrr_cents
                 ELSE 0
               END), 0)::bigint AS expansion_mrr_cents,
               COALESCE(SUM(CASE WHEN event_type = 'reactivation' THEN delta_mrr_cents ELSE 0 END), 0)::bigint AS reactivation_mrr_cents,
               COALESCE(SUM(CASE
                 WHEN event_type = 'contraction' THEN -delta_mrr_cents
                 WHEN event_type = 'renewal' AND delta_mrr_cents < 0 THEN -delta_mrr_cents
                 ELSE 0
               END), 0)::bigint AS contraction_mrr_cents,
               COALESCE(SUM(CASE WHEN event_type = 'churn' THEN -delta_mrr_cents ELSE 0 END), 0)::bigint AS churn_mrr_cents
             FROM period_revs
           ),
           sb AS (
             SELECT
               COALESCE(SUM(arr_cents), 0)::bigint AS beginning_arr_cents,
               COALESCE(SUM(mrr_cents), 0)::bigint AS beginning_mrr_cents,
               COUNT(*) FILTER (WHERE arr_cents > 0)::int AS starting_subscriptions,
               COUNT(DISTINCT company_id) FILTER (WHERE arr_cents > 0)::int AS starting_customers
             FROM start_snap
           ),
           eb AS (
             SELECT
               COALESCE(SUM(arr_cents), 0)::bigint AS ending_arr_cents,
               COALESCE(SUM(mrr_cents), 0)::bigint AS ending_mrr_cents,
               COUNT(*) FILTER (WHERE arr_cents > 0)::int AS active_subscriptions,
               COUNT(DISTINCT company_id) FILTER (WHERE arr_cents > 0)::int AS active_customers
             FROM end_snap
           ),
           cn AS (
             SELECT
               COALESCE(SUM(st.arr_cents), 0)::bigint AS cohort_starting_arr_cents,
               COALESCE(SUM(COALESCE(en.arr_cents, 0)), 0)::bigint AS subscription_cohort_ending_arr_cents,
               COALESCE(SUM(LEAST(COALESCE(en.arr_cents, 0), st.arr_cents)), 0)::bigint AS subscription_cohort_grr_retained_arr_cents,
               COUNT(*)::int AS cohort_starting_subscriptions,
               COUNT(*) FILTER (WHERE COALESCE(en.arr_cents, 0) > 0)::int AS cohort_retained_subscriptions
             FROM start_snap st
             LEFT JOIN end_snap en ON en.subscription_id = st.subscription_id
             WHERE st.arr_cents > 0
           ),
           start_customers AS (
             SELECT
               company_id,
               COALESCE(SUM(arr_cents), 0)::bigint AS start_arr_cents
             FROM start_snap
             GROUP BY company_id
             HAVING COALESCE(SUM(arr_cents), 0) > 0
           ),
           end_customers AS (
             SELECT
               company_id,
               COALESCE(SUM(arr_cents), 0)::bigint AS end_arr_cents
             FROM end_snap
             GROUP BY company_id
           ),
           ccn AS (
             SELECT
               COALESCE(SUM(COALESCE(ec.end_arr_cents, 0)), 0)::bigint AS customer_cohort_ending_arr_cents,
               COALESCE(SUM(LEAST(COALESCE(ec.end_arr_cents, 0), sc.start_arr_cents)), 0)::bigint AS customer_cohort_grr_retained_arr_cents,
               COUNT(*)::int AS cohort_starting_customers,
               COUNT(*) FILTER (WHERE COALESCE(ec.end_arr_cents, 0) > 0)::int AS cohort_retained_customers
             FROM start_customers sc
             LEFT JOIN end_customers ec ON ec.company_id = sc.company_id
           )
           SELECT
             $6::text AS currency,
             sb.beginning_arr_cents::text AS beginning_arr_cents,
             sb.beginning_mrr_cents::text AS beginning_mrr_cents,
             sb.starting_subscriptions,
             sb.starting_customers,
             wf.new_arr_cents::text AS new_arr_cents,
             wf.expansion_arr_cents::text AS expansion_arr_cents,
             wf.reactivation_arr_cents::text AS reactivation_arr_cents,
             wf.contraction_arr_cents::text AS contraction_arr_cents,
             wf.churn_arr_cents::text AS churn_arr_cents,
             wf.new_business_mrr_cents::text AS new_business_mrr_cents,
             wf.expansion_mrr_cents::text AS expansion_mrr_cents,
             wf.reactivation_mrr_cents::text AS reactivation_mrr_cents,
             wf.contraction_mrr_cents::text AS contraction_mrr_cents,
             wf.churn_mrr_cents::text AS churn_mrr_cents,
             eb.ending_arr_cents::text AS ending_arr_cents,
             eb.ending_mrr_cents::text AS ending_mrr_cents,
             eb.active_subscriptions,
             eb.active_customers,
             cn.cohort_starting_arr_cents::text AS cohort_starting_arr_cents,
             cn.subscription_cohort_ending_arr_cents::text AS subscription_cohort_ending_arr_cents,
             cn.subscription_cohort_grr_retained_arr_cents::text AS subscription_cohort_grr_retained_arr_cents,
             ccn.customer_cohort_ending_arr_cents::text AS customer_cohort_ending_arr_cents,
             ccn.customer_cohort_grr_retained_arr_cents::text AS customer_cohort_grr_retained_arr_cents,
             cn.cohort_starting_subscriptions,
             cn.cohort_retained_subscriptions,
             ccn.cohort_starting_customers,
             ccn.cohort_retained_customers,
             0 AS closed_won_deals_count,
             '0' AS closed_won_bookings_cents,
             '0' AS recurring_bookings_cents,
             '0' AS one_time_bookings_cents,
             '0' AS unclassified_bookings_cents
           FROM sb, eb, wf, cn, ccn`,
          [startDate, endDate, spec.currencies, spec.multNums, spec.multDens, targetCurrency],
        );

        const baseConsRow = consRes.rows[0]!;
        let closedWonDealsCount = 0;
        let closedWonBookings = 0;
        let recurringBookings = 0;
        let oneTimeBookings = 0;
        let unclassifiedBookings = 0;

        for (const bucket of byCurrency) {
          closedWonDealsCount += bucket.bookings.closed_won_deals_count;
          const convTotal = convertCurrencyCents(bucket.bookings.closed_won_bookings_cents, bucket.currency, targetCurrency, fxMap);
          const convRec = convertCurrencyCents(bucket.bookings.recurring_bookings_cents, bucket.currency, targetCurrency, fxMap);
          const convOne = convertCurrencyCents(bucket.bookings.one_time_bookings_cents, bucket.currency, targetCurrency, fxMap);
          const convUnc = convertCurrencyCents(bucket.bookings.unclassified_bookings_cents, bucket.currency, targetCurrency, fxMap);
          if (convTotal.ok) closedWonBookings += convTotal.convertedCents;
          if (convRec.ok) recurringBookings += convRec.convertedCents;
          if (convOne.ok) oneTimeBookings += convOne.convertedCents;
          if (convUnc.ok) unclassifiedBookings += convUnc.convertedCents;
        }

        consolidated = buildCurrencyMetricsFromRow({
          ...baseConsRow,
          closed_won_deals_count: closedWonDealsCount,
          closed_won_bookings_cents: String(closedWonBookings),
          recurring_bookings_cents: String(recurringBookings),
          one_time_bookings_cents: String(oneTimeBookings),
          unclassified_bookings_cents: String(unclassifiedBookings),
        });

        // Consolidate cohort retention matrix across currencies in targetCurrency
        const consCohortRes = await client.query<RawCohortCellRow>(
          `WITH fx_tbl AS (
             SELECT u.ccy, u.num::numeric AS mult_num, u.den::numeric AS mult_den
             FROM unnest($3::text[], $4::text[], $5::text[]) AS u(ccy, num, den)
           ),
           base_subs AS (
             SELECT
               s.id AS subscription_id,
               s.company_id,
               date_trunc($2::text, s.started_on)::date AS cohort_start,
               ROUND((COALESCE(r1.new_arr_cents, s.current_arr_cents)::numeric * fx.mult_num) / fx.mult_den)::bigint AS initial_arr_cents,
               fx.mult_num,
               fx.mult_den
             FROM public.crm_subscriptions s
             JOIN fx_tbl fx ON fx.ccy = UPPER(s.currency)
             LEFT JOIN public.crm_subscription_revisions r1
               ON r1.subscription_id = s.id AND r1.revision_num = 1
             WHERE s.started_on <= $1::date
               AND s.status <> 'paused'
               AND NOT (s.status = 'pending' AND s.current_arr_cents > 0)
           ),
           customer_first_cohort AS (
             SELECT
               company_id,
               MIN(cohort_start) AS first_cohort_start
             FROM base_subs
             WHERE initial_arr_cents > 0
             GROUP BY company_id
           ),
           cohort_customers AS (
             SELECT
               bs.cohort_start,
               bs.company_id,
               COALESCE(SUM(bs.initial_arr_cents), 0)::bigint AS start_arr_cents
             FROM base_subs bs
             JOIN customer_first_cohort cfc
               ON cfc.company_id = bs.company_id
              AND cfc.first_cohort_start = bs.cohort_start
             GROUP BY bs.cohort_start, bs.company_id
           ),
           cohort_customer_totals AS (
             SELECT
               cohort_start,
               COUNT(*)::int AS starting_customers,
               COALESCE(SUM(start_arr_cents), 0)::bigint AS customer_cohort_starting_arr_cents
             FROM cohort_customers
             GROUP BY cohort_start
           ),
           cohorts AS (
             SELECT
               bs.cohort_start,
               CASE
                 WHEN $2 = 'quarter' THEN
                   EXTRACT(YEAR FROM bs.cohort_start)::int::text || '-Q' || EXTRACT(QUARTER FROM bs.cohort_start)::int::text
                 ELSE
                   to_char(bs.cohort_start, 'YYYY-MM')
               END AS cohort_period,
               COUNT(*)::int AS starting_subscriptions,
               COALESCE(cct.starting_customers, 0)::int AS starting_customers,
               COALESCE(SUM(bs.initial_arr_cents), 0)::bigint AS starting_arr_cents,
               COALESCE(cct.customer_cohort_starting_arr_cents, 0)::bigint AS customer_cohort_starting_arr_cents,
               LEAST(
                 24,
                 CASE
                   WHEN $2 = 'quarter' THEN
                     ((EXTRACT(YEAR FROM date_trunc('quarter', $1::date))::int - EXTRACT(YEAR FROM bs.cohort_start)::int) * 4)
                     + (EXTRACT(QUARTER FROM date_trunc('quarter', $1::date))::int - EXTRACT(QUARTER FROM bs.cohort_start)::int)
                   ELSE
                     ((EXTRACT(YEAR FROM date_trunc('month', $1::date))::int - EXTRACT(YEAR FROM bs.cohort_start)::int) * 12)
                     + (EXTRACT(MONTH FROM date_trunc('month', $1::date))::int - EXTRACT(MONTH FROM bs.cohort_start)::int)
                 END
               )::int AS max_period_idx
             FROM base_subs bs
             LEFT JOIN cohort_customer_totals cct
               ON cct.cohort_start = bs.cohort_start
             GROUP BY bs.cohort_start, cct.starting_customers, cct.customer_cohort_starting_arr_cents
           ),
           cohort_summary AS (
             SELECT
               bs.cohort_start,
               COUNT(*) FILTER (WHERE COALESCE(end_snap.arr_cents, 0) > 0)::int AS current_retained_subscriptions,
               COALESCE(SUM(COALESCE(end_snap.arr_cents, 0)), 0)::bigint AS current_arr_cents,
               COALESCE(SUM(LEAST(COALESCE(end_snap.arr_cents, 0), bs.initial_arr_cents)), 0)::bigint AS current_grr_retained_arr_cents
             FROM base_subs bs
             LEFT JOIN LATERAL (
               SELECT CASE WHEN r.event_type = 'churn' THEN 0::bigint ELSE ROUND((r.new_arr_cents::numeric * bs.mult_num) / bs.mult_den)::bigint END AS arr_cents
               FROM public.crm_subscription_revisions r
               WHERE r.subscription_id = bs.subscription_id
                 AND r.effective_from <= $1::date
               ORDER BY r.effective_from DESC, r.revision_num DESC
               LIMIT 1
             ) end_snap ON true
             GROUP BY bs.cohort_start
           ),
           cohort_customer_summary AS (
             SELECT
               cc.cohort_start,
               COUNT(*) FILTER (WHERE COALESCE(cur.arr_cents, 0) > 0)::int AS current_retained_customers,
               COALESCE(SUM(COALESCE(cur.arr_cents, 0)), 0)::bigint AS current_customer_cohort_arr_cents,
               COALESCE(SUM(LEAST(COALESCE(cur.arr_cents, 0), cc.start_arr_cents)), 0)::bigint AS current_customer_cohort_grr_arr_cents
             FROM cohort_customers cc
             LEFT JOIN LATERAL (
               SELECT COALESCE(SUM(
                 CASE WHEN latest.event_type = 'churn' THEN 0::bigint ELSE COALESCE(ROUND((latest.new_arr_cents::numeric * fx2.mult_num) / fx2.mult_den)::bigint, 0) END
               ), 0)::bigint AS arr_cents
               FROM public.crm_subscriptions s2
               JOIN fx_tbl fx2 ON fx2.ccy = UPPER(s2.currency)
               LEFT JOIN LATERAL (
                 SELECT r2.event_type, r2.new_arr_cents
                 FROM public.crm_subscription_revisions r2
                 WHERE r2.subscription_id = s2.id
                   AND r2.effective_from <= $1::date
                 ORDER BY r2.effective_from DESC, r2.revision_num DESC
                 LIMIT 1
               ) latest ON true
               WHERE s2.company_id = cc.company_id
                 AND s2.status <> 'paused'
                 AND NOT (s2.status = 'pending' AND s2.current_arr_cents > 0)
             ) cur ON true
             GROUP BY cc.cohort_start
           ),
           cohort_periods AS (
             SELECT
               c.cohort_start,
               c.cohort_period,
               c.starting_subscriptions,
               c.starting_customers,
               c.starting_arr_cents,
               c.customer_cohort_starting_arr_cents,
               gs.period_idx,
               LEAST(
                 $1::date,
                 CASE
                   WHEN $2 = 'quarter' THEN (c.cohort_start + ((gs.period_idx + 1) * INTERVAL '3 months') - INTERVAL '1 day')::date
                   ELSE (c.cohort_start + ((gs.period_idx + 1) * INTERVAL '1 month') - INTERVAL '1 day')::date
                 END
               ) AS as_of_date,
               CASE
                 WHEN $2 = 'quarter' THEN
                   EXTRACT(YEAR FROM (c.cohort_start + (gs.period_idx * INTERVAL '3 months')))::int::text
                   || '-Q' ||
                   EXTRACT(QUARTER FROM (c.cohort_start + (gs.period_idx * INTERVAL '3 months')))::int::text
                 ELSE
                   to_char(c.cohort_start + (gs.period_idx * INTERVAL '1 month'), 'YYYY-MM')
               END AS period_label
             FROM cohorts c
             CROSS JOIN LATERAL generate_series(0, GREATEST(0, c.max_period_idx)) AS gs(period_idx)
           )
           SELECT
             $6::text AS currency,
             cp.cohort_period,
             cp.cohort_start::text AS cohort_start,
             cp.starting_subscriptions,
             cp.starting_customers,
             cp.starting_arr_cents::text AS starting_arr_cents,
             cp.customer_cohort_starting_arr_cents::text AS customer_cohort_starting_arr_cents,
             COALESCE(cs.current_retained_subscriptions, 0)::int AS current_retained_subscriptions,
             COALESCE(ccs.current_retained_customers, 0)::int AS current_retained_customers,
             COALESCE(cs.current_arr_cents, 0)::text AS current_arr_cents,
             COALESCE(cs.current_grr_retained_arr_cents, 0)::text AS current_grr_retained_arr_cents,
             COALESCE(ccs.current_customer_cohort_arr_cents, 0)::text AS current_customer_cohort_arr_cents,
             COALESCE(ccs.current_customer_cohort_grr_arr_cents, 0)::text AS current_customer_cohort_grr_arr_cents,
             cp.period_idx,
             cp.period_label,
             cp.as_of_date::text AS as_of_date,
             COALESCE(agg.retained_subscriptions, 0)::int AS retained_subscriptions,
             COALESCE(cagg.retained_customers, 0)::int AS retained_customers,
             COALESCE(agg.retained_arr_cents, 0)::text AS retained_arr_cents,
             COALESCE(agg.grr_retained_arr_cents, 0)::text AS grr_retained_arr_cents,
             COALESCE(cagg.customer_cohort_retained_arr_cents, 0)::text AS customer_cohort_retained_arr_cents,
             COALESCE(cagg.customer_cohort_grr_retained_arr_cents, 0)::text AS customer_cohort_grr_retained_arr_cents
           FROM cohort_periods cp
           JOIN cohort_summary cs ON cs.cohort_start = cp.cohort_start
           LEFT JOIN cohort_customer_summary ccs ON ccs.cohort_start = cp.cohort_start
           LEFT JOIN LATERAL (
             SELECT
               COUNT(*) FILTER (WHERE COALESCE(snap.arr_cents, 0) > 0)::int AS retained_subscriptions,
               COALESCE(SUM(COALESCE(snap.arr_cents, 0)), 0)::bigint AS retained_arr_cents,
               COALESCE(SUM(LEAST(COALESCE(snap.arr_cents, 0), bs.initial_arr_cents)), 0)::bigint AS grr_retained_arr_cents
             FROM base_subs bs
             LEFT JOIN LATERAL (
               SELECT CASE WHEN r.event_type = 'churn' THEN 0::bigint ELSE ROUND((r.new_arr_cents::numeric * bs.mult_num) / bs.mult_den)::bigint END AS arr_cents
               FROM public.crm_subscription_revisions r
               WHERE r.subscription_id = bs.subscription_id
                 AND r.effective_from <= cp.as_of_date
               ORDER BY r.effective_from DESC, r.revision_num DESC
               LIMIT 1
             ) snap ON true
             WHERE bs.cohort_start = cp.cohort_start
           ) agg ON true
           LEFT JOIN LATERAL (
             SELECT
               COUNT(*) FILTER (WHERE COALESCE(csnap.arr_cents, 0) > 0)::int AS retained_customers,
               COALESCE(SUM(COALESCE(csnap.arr_cents, 0)), 0)::bigint AS customer_cohort_retained_arr_cents,
               COALESCE(SUM(LEAST(COALESCE(csnap.arr_cents, 0), cc.start_arr_cents)), 0)::bigint AS customer_cohort_grr_retained_arr_cents
             FROM cohort_customers cc
             LEFT JOIN LATERAL (
               SELECT COALESCE(SUM(
                 CASE WHEN latest.event_type = 'churn' THEN 0::bigint ELSE COALESCE(ROUND((latest.new_arr_cents::numeric * fx2.mult_num) / fx2.mult_den)::bigint, 0) END
               ), 0)::bigint AS arr_cents
               FROM public.crm_subscriptions s2
               JOIN fx_tbl fx2 ON fx2.ccy = UPPER(s2.currency)
               LEFT JOIN LATERAL (
                 SELECT r2.event_type, r2.new_arr_cents
                 FROM public.crm_subscription_revisions r2
                 WHERE r2.subscription_id = s2.id
                   AND r2.effective_from <= cp.as_of_date
                 ORDER BY r2.effective_from DESC, r2.revision_num DESC
                 LIMIT 1
               ) latest ON true
               WHERE s2.company_id = cc.company_id
                 AND s2.status <> 'paused'
                 AND NOT (s2.status = 'pending' AND s2.current_arr_cents > 0)
             ) csnap ON true
             WHERE cc.cohort_start = cp.cohort_start
           ) cagg ON true
           ORDER BY cp.cohort_start ASC, cp.period_idx ASC`,
          [endDate, cohortGrain, spec.currencies, spec.multNums, spec.multDens, targetCurrency],
        );
        consolidatedCohorts = assembleCohortRows(consCohortRes.rows);
      }
    }

    return {
      generated_at: new Date().toISOString(),
      start_date: startDate,
      end_date: endDate,
      cohort_grain: cohortGrain,
      target_currency: targetCurrency,
      fx_conversion_complete: fxConversionComplete,
      missing_fx_pairs: missingFxPairs,
      data_source: 'canonical_subscriptions',
      by_currency: byCurrency,
      consolidated,
      cohorts,
      consolidated_cohorts: consolidatedCohorts,
      upcoming_renewals: upcomingRenewals,
    };
  });
}

export interface WholeOrgDealRenewalPipelineTotals {
  one_time_won_cents: number | null;
  one_time_won_currency: string | null;
  unclassified_won_cents: number | null;
  unclassified_won_currency: string | null;
  open_renewals: number;
  renewal_pipeline_cents: number | null;
  renewal_pipeline_currency: string | null;
  open_expansions: number;
  expansion_pipeline_cents: number | null;
  expansion_pipeline_currency: string | null;
}

/**
 * Whole-org SQL summary (zero sample cap) of non-recurring won revenue and open renewal/expansion
 * deal pipeline so canonical `/v1/analytics/renewals` reports complete deal-side metrics alongside
 * canonical subscriptions without falling back to the 200/300 row sample limit.
 */
export async function getWholeOrgDealRenewalPipelineTotals(
  pool: Pool,
  ctx: ActorContext,
): Promise<WholeOrgDealRenewalPipelineTotals> {
  const res = await withOrgReadQuery<{
    one_time_won_cents: string | null;
    one_time_won_currency: string | null;
    unclassified_won_cents: string | null;
    unclassified_won_currency: string | null;
    open_renewals: number;
    renewal_pipeline_cents: string | null;
    renewal_pipeline_currency: string | null;
    open_expansions: number;
    expansion_pipeline_cents: string | null;
    expansion_pipeline_currency: string | null;
  }>(
    pool,
    ctx.orgId,
    `WITH sub_companies AS (
       SELECT DISTINCT company_id FROM public.crm_subscriptions
     ),
     deal_lines AS (
       SELECT
         deal_id,
         COUNT(*)::int AS line_count,
         COALESCE(SUM(
           ROUND(
             quantity * unit_price_cents * ((10000 - discount_bps) / 10000.0) *
             CASE billing_interval WHEN 'one_time' THEN 1 ELSE 0 END
           )
         ), 0)::bigint AS one_time_cents,
         COALESCE(SUM(
           ROUND(
             quantity * unit_price_cents * ((10000 - discount_bps) / 10000.0) *
             CASE billing_interval WHEN 'monthly' THEN 12 WHEN 'annual' THEN 1 ELSE 0 END
           )
         ), 0)::bigint AS recurring_arr_cents
       FROM public.crm_deal_line_items
       GROUP BY deal_id
     ),
     classified AS (
       SELECT
         d.id,
         d.status,
         UPPER(COALESCE(NULLIF(BTRIM(d.currency), ''), 'USD')) AS currency,
         d.amount_cents::bigint AS amount_cents,
         CASE
           WHEN dl.deal_id IS NOT NULL THEN dl.one_time_cents
           WHEN LOWER(COALESCE(d.custom_fields->>'billing_interval', '')) = 'one_time' THEN d.amount_cents::bigint
           ELSE 0::bigint
         END AS one_time_cents,
         CASE
           WHEN dl.deal_id IS NULL
             AND LOWER(COALESCE(d.custom_fields->>'billing_interval', '')) NOT IN ('one_time', 'monthly', 'annual')
             AND d.subscription_contract_id IS NULL
             AND d.title !~* '\\m(renew|renewal|retainer|annual|subscription|contract|expand|expansion|upsell|upgrade|add-?on|seats|tier)\\M'
             AND d.stage_slug !~* '\\m(renew|renewal|expand|expansion|upsell|upgrade)\\M'
           THEN d.amount_cents::bigint
           ELSE 0::bigint
         END AS unclassified_cents,
         CASE
           WHEN dl.deal_id IS NOT NULL THEN dl.recurring_arr_cents
           ELSE d.amount_cents::bigint
         END AS open_recurring_cents,
         (
           d.subscription_contract_id IS NOT NULL
           OR d.title ~* '\\m(renew|renewal|retainer|annual|subscription|contract)\\M'
           OR d.stage_slug ~* '\\m(renew|renewal)\\M'
         ) AS is_renewal,
         (
           d.title ~* '\\m(expand|expansion|upsell|upgrade|add-?on|seats|tier)\\M'
           OR d.stage_slug ~* '\\m(expand|expansion|upsell|upgrade)\\M'
           OR sc.company_id IS NOT NULL
         ) AS is_expansion_candidate
       FROM public.crm_deals d
       LEFT JOIN deal_lines dl ON dl.deal_id = d.id
       LEFT JOIN sub_companies sc ON sc.company_id = d.company_id
       WHERE d.archived_at IS NULL
     )
     SELECT
       CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'won' AND one_time_cents > 0) <= 1
         THEN COALESCE(SUM(one_time_cents) FILTER (WHERE status = 'won'), 0)::text
       END AS one_time_won_cents,
       CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'won' AND one_time_cents > 0) = 1
         THEN MAX(currency) FILTER (WHERE status = 'won' AND one_time_cents > 0)
       END AS one_time_won_currency,
       CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'won' AND unclassified_cents > 0) <= 1
         THEN COALESCE(SUM(unclassified_cents) FILTER (WHERE status = 'won'), 0)::text
       END AS unclassified_won_cents,
       CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'won' AND unclassified_cents > 0) = 1
         THEN MAX(currency) FILTER (WHERE status = 'won' AND unclassified_cents > 0)
       END AS unclassified_won_currency,
       COUNT(*) FILTER (WHERE status = 'open' AND is_renewal)::int AS open_renewals,
       CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'open' AND is_renewal AND open_recurring_cents > 0) <= 1
         THEN COALESCE(SUM(open_recurring_cents) FILTER (WHERE status = 'open' AND is_renewal), 0)::text
       END AS renewal_pipeline_cents,
       CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'open' AND is_renewal AND open_recurring_cents > 0) = 1
         THEN MAX(currency) FILTER (WHERE status = 'open' AND is_renewal AND open_recurring_cents > 0)
       END AS renewal_pipeline_currency,
       COUNT(*) FILTER (WHERE status = 'open' AND NOT is_renewal AND is_expansion_candidate)::int AS open_expansions,
       CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'open' AND NOT is_renewal AND is_expansion_candidate AND open_recurring_cents > 0) <= 1
         THEN COALESCE(SUM(open_recurring_cents) FILTER (WHERE status = 'open' AND NOT is_renewal AND is_expansion_candidate), 0)::text
       END AS expansion_pipeline_cents,
       CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'open' AND NOT is_renewal AND is_expansion_candidate AND open_recurring_cents > 0) = 1
         THEN MAX(currency) FILTER (WHERE status = 'open' AND NOT is_renewal AND is_expansion_candidate AND open_recurring_cents > 0)
       END AS expansion_pipeline_currency
     FROM classified`,
  );
  const row = res.rows[0];
  if (!row) {
    return {
      one_time_won_cents: 0,
      one_time_won_currency: null,
      unclassified_won_cents: 0,
      unclassified_won_currency: null,
      open_renewals: 0,
      renewal_pipeline_cents: 0,
      renewal_pipeline_currency: null,
      open_expansions: 0,
      expansion_pipeline_cents: 0,
      expansion_pipeline_currency: null,
    };
  }
  return {
    one_time_won_cents: row.one_time_won_cents === null ? null : toSafeInt(row.one_time_won_cents),
    one_time_won_currency: row.one_time_won_currency ?? null,
    unclassified_won_cents: row.unclassified_won_cents === null ? null : toSafeInt(row.unclassified_won_cents),
    unclassified_won_currency: row.unclassified_won_currency ?? null,
    open_renewals: toSafeInt(row.open_renewals),
    renewal_pipeline_cents: row.renewal_pipeline_cents === null ? null : toSafeInt(row.renewal_pipeline_cents),
    renewal_pipeline_currency: row.renewal_pipeline_currency ?? null,
    open_expansions: toSafeInt(row.open_expansions),
    expansion_pipeline_cents: row.expansion_pipeline_cents === null ? null : toSafeInt(row.expansion_pipeline_cents),
    expansion_pipeline_currency: row.expansion_pipeline_currency ?? null,
  };
}

export interface UncoveredLegacyRenewalCompany {
  id: string;
  name: string;
  domain_norm: string | null;
  currency: string | null;
  arr_cents: number;
  owner_id: string | null;
  lifecycle_stage: string;
  custom_fields: Record<string, unknown>;
  updated_at: string;
}

export interface UncoveredLegacyRenewalDeal {
  id: string;
  title: string;
  stage_slug: string;
  status: 'open' | 'won' | 'lost';
  currency: string | null;
  amount_cents: number;
  recurring_arr_cents: number | null;
  one_time_cents: number | null;
  line_item_count: number;
  close_date: string | null;
  won_at: string | null;
  company_id: string | null;
  primary_person_id: string | null;
  owner_id: string | null;
  subscription_contract_id: string | null;
  custom_fields: Record<string, unknown>;
  updated_at: string;
}

export interface UncoveredLegacyRenewalData {
  source_incomplete: boolean;
  canonical_active_company_ids: string[];
  companies: UncoveredLegacyRenewalCompany[];
  deals: UncoveredLegacyRenewalDeal[];
}

/**
 * Loads ONLY legacy recurring won deals and legacy ARR companies NOT yet materialized into
 * `crm_subscriptions` / `crm_subscription_revisions`, enabling lossless hybrid renewal radar
 * composition during org upgrade without double-counting canonical subscriptions.
 */
export async function getUncoveredLegacyRenewalData(
  pool: Pool,
  ctx: ActorContext,
): Promise<UncoveredLegacyRenewalData> {
  const rowLimit = 5000;
  const res = await withOrgReadQuery<{
    payload: {
      canonical_active_company_ids: string[];
      source_incomplete: boolean;
      companies: UncoveredLegacyRenewalCompany[];
      deals: UncoveredLegacyRenewalDeal[];
    };
  }>(
    pool,
    ctx.orgId,
    `WITH canonical_companies AS (
       SELECT DISTINCT company_id FROM public.crm_subscriptions
     ),
     canonical_active_companies AS (
       SELECT DISTINCT s.company_id
       FROM public.crm_subscriptions s
       LEFT JOIN LATERAL (
         SELECT r.id, r.event_type, r.new_arr_cents
         FROM public.crm_subscription_revisions r
         WHERE r.subscription_id = s.id
           AND r.effective_from <= CURRENT_DATE
         ORDER BY r.effective_from DESC, r.revision_num DESC
         LIMIT 1
       ) eff ON true
       WHERE s.status <> 'paused'
         AND NOT (s.status = 'pending' AND s.current_arr_cents > 0)
         AND eff.id IS NOT NULL
         AND eff.event_type <> 'churn'
         AND eff.new_arr_cents > 0
     ),
     covered_deal_ids AS (
       SELECT origin_deal_id AS id FROM public.crm_subscriptions WHERE origin_deal_id IS NOT NULL
       UNION
       SELECT source_deal_id AS id FROM public.crm_subscription_revisions WHERE source_deal_id IS NOT NULL
     ),
     covered_and_superseded_deals AS (
       SELECT id FROM covered_deal_ids
       UNION
       SELECT NULLIF(BTRIM(COALESCE(
         d.custom_fields->>'renewal_of_deal_id',
         d.custom_fields->>'supersedes_deal_id',
         d.custom_fields->>'previous_deal_id'
       )), '')::uuid AS id
       FROM public.crm_deals d
       JOIN covered_deal_ids cd ON cd.id = d.id
       WHERE COALESCE(
         d.custom_fields->>'renewal_of_deal_id',
         d.custom_fields->>'supersedes_deal_id',
         d.custom_fields->>'previous_deal_id'
       ) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     ),
     covered_contracts AS (
       SELECT DISTINCT company_id, external_contract_key
       FROM public.crm_subscriptions
       WHERE external_contract_key IS NOT NULL
     ),
     deal_lines AS (
       SELECT
         deal_id,
         COUNT(*)::integer AS line_item_count,
         COALESCE(SUM(
           ROUND(
             quantity * unit_price_cents * ((10000 - discount_bps) / 10000.0) *
             CASE billing_interval WHEN 'monthly' THEN 12 WHEN 'annual' THEN 1 ELSE 0 END
           )
         ), 0)::bigint AS recurring_arr_cents,
         COALESCE(SUM(
           ROUND(
             quantity * unit_price_cents * ((10000 - discount_bps) / 10000.0) *
             CASE billing_interval WHEN 'one_time' THEN 1 ELSE 0 END
           )
         ), 0)::bigint AS one_time_cents
       FROM public.crm_deal_line_items
       GROUP BY deal_id
     ),
     uncovered_won_deals_raw AS (
       SELECT
         d.id,
         d.title,
         d.stage_slug,
         d.status,
         d.currency,
         COALESCE(d.amount_cents, 0)::bigint AS amount_cents,
         CASE WHEN dl.deal_id IS NOT NULL THEN COALESCE(dl.recurring_arr_cents, 0)::bigint ELSE NULL END AS recurring_arr_cents,
         CASE WHEN dl.deal_id IS NOT NULL THEN COALESCE(dl.one_time_cents, 0)::bigint ELSE NULL END AS one_time_cents,
         COALESCE(dl.line_item_count, 0) AS line_item_count,
         d.close_date,
         CASE WHEN d.won_at IS NOT NULL THEN to_char(d.won_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') ELSE NULL END AS won_at,
         d.company_id,
         d.primary_person_id,
         d.owner_id,
         d.subscription_contract_id,
         COALESCE(d.custom_fields, '{}'::jsonb) AS custom_fields,
         d.updated_at
       FROM public.crm_deals d
       LEFT JOIN deal_lines dl ON dl.deal_id = d.id
       WHERE d.archived_at IS NULL
         AND d.status = 'won'
         AND NOT EXISTS (SELECT 1 FROM covered_and_superseded_deals csd WHERE csd.id = d.id)
         AND NOT EXISTS (
           SELECT 1
           FROM covered_contracts cc
           WHERE cc.company_id = d.company_id
             AND d.subscription_contract_id IS NOT NULL
             AND cc.external_contract_key = d.subscription_contract_id
         )
         AND (
           (dl.deal_id IS NOT NULL AND dl.recurring_arr_cents > 0)
           OR (
             dl.deal_id IS NULL
             AND LOWER(COALESCE(d.custom_fields->>'billing_interval', '')) IN ('monthly', 'annual')
           )
           OR (
             dl.deal_id IS NULL
             AND NULLIF(BTRIM(COALESCE(d.custom_fields->>'billing_interval', '')), '') IS NULL
             AND (
               d.subscription_contract_id IS NOT NULL
               OR NULLIF(BTRIM(COALESCE(
                 d.custom_fields->>'subscription_key',
                 d.custom_fields->>'subscription_id',
                 d.custom_fields->>'contract_key',
                 d.custom_fields->>'contract_id',
                 d.custom_fields->>'renewal_of_deal_id',
                 d.custom_fields->>'supersedes_deal_id',
                 d.custom_fields->>'previous_deal_id'
               )), '') IS NOT NULL
               OR d.title ~* '\\m(renew|renewal|retainer|annual|subscription|contract|expand|expansion|upsell|upgrade|add-?on|seats|tier)\\M'
               OR d.stage_slug ~* '\\m(renew|renewal|expand|expansion|upsell|upgrade)\\M'
             )
           )
         )
       ORDER BY d.updated_at DESC, d.id
       LIMIT $2
     ),
     uncovered_won_deals AS (
       SELECT * FROM uncovered_won_deals_raw LIMIT $1
     ),
     uncovered_open_renewals_raw AS (
       SELECT
         d.id,
         d.title,
         d.stage_slug,
         d.status,
         d.currency,
         COALESCE(d.amount_cents, 0)::bigint AS amount_cents,
         CASE WHEN dl.deal_id IS NOT NULL THEN COALESCE(dl.recurring_arr_cents, 0)::bigint ELSE NULL END AS recurring_arr_cents,
         CASE WHEN dl.deal_id IS NOT NULL THEN COALESCE(dl.one_time_cents, 0)::bigint ELSE NULL END AS one_time_cents,
         COALESCE(dl.line_item_count, 0) AS line_item_count,
         d.close_date,
         NULL::text AS won_at,
         d.company_id,
         d.primary_person_id,
         d.owner_id,
         d.subscription_contract_id,
         COALESCE(d.custom_fields, '{}'::jsonb) AS custom_fields,
         d.updated_at
       FROM public.crm_deals d
       LEFT JOIN deal_lines dl ON dl.deal_id = d.id
       WHERE d.archived_at IS NULL
         AND d.status = 'open'
         AND NOT EXISTS (SELECT 1 FROM covered_and_superseded_deals csd WHERE csd.id = d.id)
         AND (
           d.company_id IS NULL
           OR NOT EXISTS (SELECT 1 FROM canonical_companies cc WHERE cc.company_id = d.company_id)
         )
         AND (
           d.subscription_contract_id IS NOT NULL
           OR d.title ~* '\\m(renew|renewal|retainer|annual|subscription|contract)\\M'
           OR d.stage_slug ~* '\\m(renew|renewal)\\M'
         )
       ORDER BY d.close_date ASC NULLS LAST, d.id
       LIMIT $2
     ),
     uncovered_open_renewals AS (
       SELECT * FROM uncovered_open_renewals_raw LIMIT $1
     ),
     uncovered_companies_raw AS (
       SELECT
         c.id,
         c.name,
         c.domain_norm,
         c.currency,
         CASE
           WHEN EXISTS (SELECT 1 FROM canonical_companies cc WHERE cc.company_id = c.id) THEN 0::bigint
           ELSE COALESCE(c.arr_cents, 0)::bigint
         END AS arr_cents,
         c.owner_id,
         c.lifecycle_stage,
         COALESCE(c.custom_fields, '{}'::jsonb) AS custom_fields,
         c.updated_at
       FROM public.crm_companies c
       WHERE c.archived_at IS NULL
         AND (
           (COALESCE(c.arr_cents, 0) > 0 AND NOT EXISTS (SELECT 1 FROM canonical_companies cc WHERE cc.company_id = c.id))
           OR EXISTS (SELECT 1 FROM uncovered_won_deals uwd WHERE uwd.company_id = c.id)
           OR EXISTS (SELECT 1 FROM uncovered_open_renewals uor WHERE uor.company_id = c.id)
         )
       ORDER BY COALESCE(c.arr_cents, 0) DESC, c.updated_at DESC, c.id
       LIMIT $2
     ),
     uncovered_companies AS (
       SELECT * FROM uncovered_companies_raw LIMIT $1
     ),
     combined_deals AS (
       SELECT * FROM uncovered_won_deals
       UNION ALL
       SELECT * FROM uncovered_open_renewals
     )
     SELECT jsonb_build_object(
       'canonical_active_company_ids', COALESCE((SELECT jsonb_agg(company_id) FROM canonical_active_companies), '[]'::jsonb),
       'source_incomplete', (
         (SELECT COUNT(*) FROM uncovered_won_deals_raw) > $1
         OR (SELECT COUNT(*) FROM uncovered_companies_raw) > $1
         OR (SELECT COUNT(*) FROM uncovered_open_renewals_raw) > $1
       ),
       'companies', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'id', uc.id,
           'name', uc.name,
           'domain_norm', uc.domain_norm,
           'currency', uc.currency,
           'arr_cents', uc.arr_cents,
           'owner_id', uc.owner_id,
           'lifecycle_stage', uc.lifecycle_stage,
           'custom_fields', uc.custom_fields,
           'updated_at', uc.updated_at
         ))
         FROM uncovered_companies uc
       ), '[]'::jsonb),
       'deals', COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
           'id', cd.id,
           'title', cd.title,
           'stage_slug', cd.stage_slug,
           'status', cd.status,
           'currency', cd.currency,
           'amount_cents', cd.amount_cents,
           'recurring_arr_cents', cd.recurring_arr_cents,
           'one_time_cents', cd.one_time_cents,
           'line_item_count', cd.line_item_count,
           'close_date', cd.close_date,
           'won_at', cd.won_at,
           'company_id', cd.company_id,
           'primary_person_id', cd.primary_person_id,
           'owner_id', cd.owner_id,
           'subscription_contract_id', cd.subscription_contract_id,
           'custom_fields', cd.custom_fields,
           'updated_at', cd.updated_at
         ))
         FROM combined_deals cd
       ), '[]'::jsonb)
     ) AS payload`,
    [rowLimit, rowLimit + 1],
  );

  const payload = res.rows[0]?.payload ?? {
    canonical_active_company_ids: [],
    source_incomplete: false,
    companies: [],
    deals: [],
  };
  return {
    source_incomplete: Boolean(payload.source_incomplete),
    canonical_active_company_ids: payload.canonical_active_company_ids ?? [],
    companies: payload.companies ?? [],
    deals: payload.deals ?? [],
  };
}

export class CrmSubscriptionsRepository {
  constructor(private readonly pool: Pool) {}

  createSubscription(ctx: ActorContext, input: CreateSubscriptionRequest, opts?: CreateSubscriptionOptions) {
    return createSubscription(this.pool, ctx, input, opts);
  }

  recordSubscriptionRevision(
    ctx: ActorContext,
    subscriptionId: string,
    input: CreateSubscriptionRevisionRequest,
    opts?: RecordSubscriptionRevisionOptions,
  ) {
    return recordSubscriptionRevision(this.pool, ctx, subscriptionId, input, opts);
  }

  listSubscriptions(ctx: ActorContext, filter?: ListSubscriptionsFilter) {
    return listSubscriptions(this.pool, ctx, filter);
  }

  getSubscriptionWithRevisions(ctx: ActorContext, subscriptionId: string, opts?: GetSubscriptionOptions) {
    return getSubscriptionWithRevisions(this.pool, ctx, subscriptionId, opts);
  }

  syncCompanyArrFromSubscriptions(ctx: ActorContext, companyId: string, opts?: SyncCompanyArrOptions) {
    return syncCompanyArrFromSubscriptions(this.pool, ctx, companyId, opts);
  }

  reconcileDueSubscriptionsAndCompanyArr(orgId: string, asOfDate?: string) {
    return reconcileDueSubscriptionsAndCompanyArr(this.pool, orgId, asOfDate);
  }

  getCanonicalSaasMetrics(ctx: ActorContext, opts: CanonicalSaasMetricsOptions) {
    return getCanonicalSaasMetrics(this.pool, ctx, opts);
  }

  hasCanonicalSubscriptions(ctx: ActorContext) {
    return hasCanonicalSubscriptions(this.pool, ctx);
  }

  getWholeOrgDealRenewalPipelineTotals(ctx: ActorContext) {
    return getWholeOrgDealRenewalPipelineTotals(this.pool, ctx);
  }

  getUncoveredLegacyRenewalData(ctx: ActorContext) {
    return getUncoveredLegacyRenewalData(this.pool, ctx);
  }
}
