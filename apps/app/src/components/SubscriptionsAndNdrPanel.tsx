'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatCanonicalMoney,
  getCurrencyMinorUnitExponent,
  parseCanonicalMoney,
} from '@archwayai/crm-contracts';
import {
  Badge,
  Button,
  DataTable,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  MetricStrip,
} from '@archwayai/ui/ui';
import { CrmSelect, type CrmSelectOption } from './CrmSelect';
import { Notice } from './Notice';
import { formatHumanLabel, formatShortDate } from '@/lib/format';

export interface SaasCurrencyBucketView {
  currency: string;
  active_subscriptions: number;
  active_customers: number;
  active_arr_cents: number | null;
  active_mrr_cents: number | null;
  arpa_cents: number | null;
  beginning_arr_cents: number | null;
  new_arr_cents: number | null;
  expansion_arr_cents: number | null;
  reactivation_arr_cents: number | null;
  contraction_arr_cents: number | null;
  churn_arr_cents: number | null;
  net_new_arr_cents: number | null;
  ending_arr_cents: number | null;
  new_business_mrr_cents?: number | null;
  expansion_mrr_cents?: number | null;
  reactivation_mrr_cents?: number | null;
  contraction_mrr_cents?: number | null;
  churn_mrr_cents?: number | null;
  cohort_starting_arr_cents: number | null;
  cohort_ending_arr_cents: number | null;
  customer_cohort_ending_arr_cents?: number | null;
  subscription_cohort_ending_arr_cents?: number | null;
  ndr_bps: number | null;
  grr_bps: number | null;
  customer_cohort_nrr_bps?: number | null;
  customer_cohort_nrr_pct?: number | null;
  subscription_cohort_retention_bps?: number | null;
  subscription_cohort_retention_pct?: number | null;
  gross_retention_pct?: number | null;
  logo_retention_bps: number | null;
  customer_logo_retention_bps?: number | null;
  unavailable_reason: 'no_starting_cohort' | null;
  recurring_bookings_cents: number | null;
  one_time_bookings_cents: number | null;
  bookings?: {
    closed_won_deals_count: number;
    closed_won_bookings_cents: number | null;
    recurring_bookings_cents: number | null;
    one_time_bookings_cents: number | null;
    unclassified_bookings_cents: number | null;
  };
}

export interface SaasCohortPeriodCellView {
  period_index: number;
  period_label: string;
  as_of_date: string;
  retained_subscriptions: number;
  retained_customers: number;
  retained_arr_cents: number | null;
  customer_cohort_retained_arr_cents?: number | null;
  ndr_bps: number | null;
  grr_bps: number | null;
  customer_cohort_nrr_bps?: number | null;
  customer_cohort_nrr_pct?: number | null;
  subscription_cohort_retention_bps?: number | null;
  subscription_cohort_retention_pct?: number | null;
  gross_retention_pct?: number | null;
}

export interface SaasCohortRowView {
  cohort_period: string;
  cohort_start: string;
  currency: string;
  starting_subscriptions: number;
  starting_customers: number;
  starting_arr_cents: number | null;
  retained_subscriptions: number;
  retained_customers: number;
  current_arr_cents: number | null;
  customer_cohort_current_arr_cents?: number | null;
  logo_retention_bps: number | null;
  grr_bps: number | null;
  ndr_bps: number | null;
  customer_cohort_nrr_bps?: number | null;
  customer_cohort_nrr_pct?: number | null;
  subscription_cohort_retention_bps?: number | null;
  subscription_cohort_retention_pct?: number | null;
  gross_retention_pct?: number | null;
  periods: SaasCohortPeriodCellView[];
}

export interface CanonicalSaasMetricsView {
  generated_at: string;
  start_date: string;
  end_date: string;
  cohort_grain: 'month' | 'quarter';
  target_currency: string | null;
  fx_conversion_complete: boolean;
  missing_fx_pairs: string[];
  data_source: 'canonical_subscriptions';
  by_currency: SaasCurrencyBucketView[];
  consolidated: SaasCurrencyBucketView | null;
  cohorts: SaasCohortRowView[];
  consolidated_cohorts: SaasCohortRowView[] | null;
}

export interface ScheduledSubscriptionRevisionView {
  id: string;
  revision_num: number;
  event_type: 'new' | 'renewal' | 'expansion' | 'contraction' | 'churn' | 'reactivation';
  effective_from: string;
  currency: string;
  previous_arr_cents: number;
  new_arr_cents: number;
  delta_arr_cents: number;
  previous_mrr_cents?: number;
  new_mrr_cents?: number;
  seat_count?: number | null;
  notes?: string | null;
}

export interface SubscriptionRowView {
  id: string;
  company_id: string;
  company_name?: string | null;
  plan_name: string;
  currency: string;
  billing_interval: 'monthly' | 'quarterly' | 'annual' | 'multi_year';
  status: 'active' | 'paused' | 'churned' | 'pending';
  current_arr_cents: number;
  current_mrr_cents: number;
  seat_count: number | null;
  started_on: string;
  current_term_start: string;
  current_term_end: string;
  auto_renew: boolean;
  churned_on: string | null;
  churn_reason_code: string | null;
  scheduled_revision?: ScheduledSubscriptionRevisionView | null;
}

export interface SubscriptionRevisionRowView {
  id: string;
  revision_num: number;
  event_type: 'new' | 'renewal' | 'expansion' | 'contraction' | 'churn' | 'reactivation';
  effective_from: string;
  effective_to: string | null;
  currency: string;
  previous_arr_cents: number;
  new_arr_cents: number;
  delta_arr_cents: number;
  one_time_cents: number;
  notes: string | null;
  created_by: string;
  created_at: string;
}

export interface SubscriptionsAndNdrPanelProps {
  mode: 'org' | 'company';
  companyId?: string;
  companyName?: string;
  defaultCurrency?: string;
  startDate?: string;
  endDate?: string;
  initialMetrics?: CanonicalSaasMetricsView | null;
  initialSubscriptions?: SubscriptionRowView[] | null;
  initialNextCursor?: string | null;
  initialTotalCount?: number | null;
  initialError?: string | null;
}

const SUBSCRIPTION_STATUS_FILTER_OPTIONS: readonly CrmSelectOption[] = [
  { value: '', label: 'All statuses' },
  { value: 'active', label: 'Active' },
  { value: 'pending', label: 'Pending' },
  { value: 'paused', label: 'Paused' },
  { value: 'churned', label: 'Churned' },
];

export type SubscriptionStatusFilter = '' | 'active' | 'pending' | 'paused' | 'churned';

const REVISION_EVENT_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'expansion', label: 'Expansion' },
  { value: 'renewal', label: 'Renewal' },
  { value: 'contraction', label: 'Contraction' },
  { value: 'churn', label: 'Churn' },
  { value: 'reactivation', label: 'Reactivation' },
];

const BILLING_INTERVAL_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'annual', label: 'Annual' },
  { value: 'monthly', label: 'Monthly' },
  { value: 'quarterly', label: 'Quarterly' },
  { value: 'multi_year', label: 'Multi-year' },
];

const COHORT_GRAIN_OPTIONS: readonly CrmSelectOption[] = [
  { value: 'quarter', label: 'Quarterly cohorts' },
  { value: 'month', label: 'Monthly cohorts' },
];

export function formatSaasMoney(minorUnits: number | null | undefined, currency: string | null | undefined): string {
  if (minorUnits === null || minorUnits === undefined || !Number.isFinite(minorUnits)) return 'Unavailable';
  const code = (currency ?? '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) return 'Currency unavailable';
  return formatCanonicalMoney(minorUnits, code, { trimTrailingZeroDecimals: true });
}

export function formatSignedSaasMoney(minorUnits: number | null | undefined, currency: string | null | undefined): string {
  if (minorUnits === null || minorUnits === undefined || !Number.isFinite(minorUnits)) return 'Unavailable';
  const code = (currency ?? '').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) return 'Currency unavailable';
  if (minorUnits > 0) {
    return `+${formatCanonicalMoney(minorUnits, code, { trimTrailingZeroDecimals: true })}`;
  }
  return formatCanonicalMoney(minorUnits, code, { trimTrailingZeroDecimals: true });
}

export function formatRetentionBps(bps: number | null | undefined): string {
  if (bps === null || bps === undefined || !Number.isFinite(bps)) return 'Unavailable';
  return `${(bps / 100).toFixed(1)}%`;
}

export function formatRetentionPct(
  pct: number | null | undefined,
  fallbackBps?: number | null | undefined,
): string {
  if (typeof pct === 'number' && Number.isFinite(pct)) {
    return `${pct.toFixed(1)}%`;
  }
  return formatRetentionBps(fallbackBps);
}

function sumNullableCents(
  a: number | null | undefined,
  b: number | null | undefined,
): number | null {
  if (typeof a !== 'number' || !Number.isFinite(a) || typeof b !== 'number' || !Number.isFinite(b)) {
    return null;
  }
  return a + b;
}

function negateNullableCents(minorUnits: number | null | undefined): number | null {
  if (typeof minorUnits !== 'number' || !Number.isFinite(minorUnits)) return null;
  return -minorUnits;
}

function statusBadgeTone(status: SubscriptionRowView['status']): 'ok' | 'warn' | 'bad' | 'idle' {
  if (status === 'active') return 'ok';
  if (status === 'paused' || status === 'pending') return 'warn';
  if (status === 'churned') return 'bad';
  return 'idle';
}

function todayIsoUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function addUtcMonthsClampedIso(startIso: string, months: number): string {
  const [y, m, d] = startIso.split('-').map(Number) as [number, number, number];
  const targetFirst = new Date(Date.UTC(y, m - 1 + months, 1));
  const lastDay = new Date(
    Date.UTC(targetFirst.getUTCFullYear(), targetFirst.getUTCMonth() + 1, 0),
  ).getUTCDate();
  const dt = new Date(
    Date.UTC(targetFirst.getUTCFullYear(), targetFirst.getUTCMonth(), Math.min(d, lastDay)),
  );
  return dt.toISOString().slice(0, 10);
}

export function computeDefaultTermEndIso(
  startIso: string,
  interval: SubscriptionRowView['billing_interval'],
): string {
  switch (interval) {
    case 'monthly':
      return addUtcMonthsClampedIso(startIso, 1);
    case 'quarterly':
      return addUtcMonthsClampedIso(startIso, 3);
    case 'multi_year':
      return addUtcMonthsClampedIso(startIso, 24);
    case 'annual':
    default:
      return addUtcMonthsClampedIso(startIso, 12);
  }
}

export async function extractApiErrorMessage(res: Response, fallback: string): Promise<string> {
  const body = (await res.json().catch(() => null)) as
    | { error?: { message?: string } | string; message?: string }
    | null;
  if (
    body?.error &&
    typeof body.error === 'object' &&
    typeof body.error.message === 'string' &&
    body.error.message.trim()
  ) {
    return body.error.message.trim();
  }
  if (typeof body?.error === 'string' && body.error.trim()) {
    return body.error.trim();
  }
  if (typeof body?.message === 'string' && body.message.trim()) {
    return body.message.trim();
  }
  return `${fallback} (HTTP ${res.status})`;
}

export function formatScheduledRevisionNotice(
  scheduled: ScheduledSubscriptionRevisionView | null | undefined,
): string | null {
  if (!scheduled) return null;
  const dateLabel = scheduled.effective_from;
  if (scheduled.event_type === 'churn') {
    return `Scheduled churn on ${dateLabel}`;
  }
  if (scheduled.event_type === 'new') {
    return `Scheduled start on ${dateLabel} (${formatSaasMoney(scheduled.new_arr_cents, scheduled.currency)} ARR)`;
  }
  return `Scheduled ${scheduled.event_type} on ${dateLabel} (${formatSaasMoney(scheduled.new_arr_cents, scheduled.currency)} ARR)`;
}

export function mergeSubscriptionPages(
  existing: ReadonlyArray<SubscriptionRowView>,
  incoming: ReadonlyArray<SubscriptionRowView>,
): SubscriptionRowView[] {
  const seen = new Set(existing.map((row) => row.id));
  const merged = [...existing];
  for (const row of incoming) {
    if (!seen.has(row.id)) {
      seen.add(row.id);
      merged.push(row);
    }
  }
  return merged;
}

export interface SubscriptionsPageResult {
  subscriptions: SubscriptionRowView[];
  nextCursor: string | null;
  hasMore: boolean;
  totalCount: number | null;
  error: string | null;
}

export async function fetchSubscriptionsPage(
  opts: {
    companyId?: string;
    status?: SubscriptionStatusFilter;
    cursor?: string | null;
    limit?: number;
  } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<SubscriptionsPageResult> {
  const params = new URLSearchParams();
  params.set('limit', String(opts.limit ?? 50));
  if (opts.companyId) params.set('company_id', opts.companyId);
  if (opts.status) params.set('status', opts.status);
  if (opts.cursor) params.set('cursor', opts.cursor);

  const res = await fetchImpl(`/api/crm/subscriptions?${params.toString()}`, { cache: 'no-store' });
  if (!res.ok) {
    return {
      subscriptions: [],
      nextCursor: null,
      hasMore: false,
      totalCount: null,
      error: await extractApiErrorMessage(res, 'Could not load subscriptions'),
    };
  }
  const body = (await res.json()) as {
    subscriptions?: SubscriptionRowView[];
    next_cursor?: string | null;
    has_more?: boolean;
    total_count?: number;
  };
  const subscriptions = Array.isArray(body.subscriptions) ? body.subscriptions : [];
  const nextCursor = typeof body.next_cursor === 'string' && body.next_cursor.trim() ? body.next_cursor : null;
  const hasMore = typeof body.has_more === 'boolean' ? body.has_more : Boolean(nextCursor);
  const totalCount =
    typeof body.total_count === 'number' && Number.isFinite(body.total_count) ? body.total_count : null;
  return {
    subscriptions,
    nextCursor,
    hasMore,
    totalCount,
    error: null,
  };
}

export async function fetchSubscriptionsPanelData(
  opts: {
    mode: 'org' | 'company';
    companyId?: string;
    cohortGrain: 'quarter' | 'month';
    startDate?: string;
    endDate?: string;
    targetCurrency?: string;
    status?: SubscriptionStatusFilter;
    limit?: number;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<{
  metrics?: CanonicalSaasMetricsView;
  subscriptions?: SubscriptionRowView[];
  nextCursor: string | null;
  hasMore: boolean;
  totalCount: number | null;
  error: string | null;
}> {
  if (opts.mode === 'org') {
    const params = new URLSearchParams();
    params.set('cohort_grain', opts.cohortGrain);
    if (opts.startDate) params.set('start_date', opts.startDate);
    if (opts.endDate) params.set('end_date', opts.endDate);
    if (opts.targetCurrency) params.set('currency', opts.targetCurrency);

    const [metricsRes, subsPage] = await Promise.all([
      fetchImpl(`/api/crm/analytics/saas-metrics?${params.toString()}`, { cache: 'no-store' }),
      fetchSubscriptionsPage({ status: opts.status, limit: opts.limit ?? 50 }, fetchImpl),
    ]);

    const errors: string[] = [];
    let metrics: CanonicalSaasMetricsView | undefined;

    if (metricsRes.ok) {
      const mj = (await metricsRes.json()) as { metrics?: CanonicalSaasMetricsView };
      if (mj.metrics) metrics = mj.metrics;
    } else {
      errors.push(await extractApiErrorMessage(metricsRes, 'Could not load canonical SaaS metrics'));
    }

    if (subsPage.error) {
      errors.push(subsPage.error);
    }

    return {
      metrics,
      subscriptions: subsPage.error ? undefined : subsPage.subscriptions,
      nextCursor: subsPage.nextCursor,
      hasMore: subsPage.hasMore,
      totalCount: subsPage.totalCount,
      error: errors.length > 0 ? errors.join(' · ') : null,
    };
  }

  if (opts.companyId) {
    const subsPage = await fetchSubscriptionsPage(
      { companyId: opts.companyId, status: opts.status, limit: opts.limit ?? 50 },
      fetchImpl,
    );
    return {
      subscriptions: subsPage.error ? undefined : subsPage.subscriptions,
      nextCursor: subsPage.nextCursor,
      hasMore: subsPage.hasMore,
      totalCount: subsPage.totalCount,
      error: subsPage.error,
    };
  }

  return { nextCursor: null, hasMore: false, totalCount: null, error: null };
}

export interface SubscriptionLoadGuardState {
  initialHydrated: boolean;
}

export interface SubscriptionLoadGuardOptions {
  mode: 'org' | 'company';
  initialError?: string | null;
  initialMetrics?: CanonicalSaasMetricsView | null;
  initialSubscriptions?: SubscriptionRowView[] | null;
  statusFilter: SubscriptionStatusFilter;
  cohortGrain: 'quarter' | 'month';
  targetCurrency: string;
}

/**
 * Pure one-shot SSR hydration guard for `SubscriptionsAndNdrPanel`.
 * Only the very first mount skips `loadData()` when initial props already match
 * the initial filter state. Every subsequent filter/grain/currency change—including
 * resetting `paused` back to `""` ("All statuses") or toggling grain/currency back
 * to initial props—always re-fetches cleanly.
 */
export function shouldSkipInitialSubscriptionLoad(
  state: SubscriptionLoadGuardState,
  opts: SubscriptionLoadGuardOptions,
): { skip: boolean; nextInitialHydrated: boolean } {
  if (!state.initialHydrated) {
    return { skip: false, nextInitialHydrated: false };
  }
  if (opts.initialError) {
    return { skip: true, nextInitialHydrated: false };
  }
  const matchesInitialOrg =
    opts.mode === 'org' &&
    Boolean(opts.initialMetrics || opts.initialSubscriptions) &&
    opts.statusFilter === '' &&
    opts.cohortGrain === (opts.initialMetrics?.cohort_grain ?? 'quarter') &&
    opts.targetCurrency === (opts.initialMetrics?.target_currency ?? '');
  const matchesInitialCompany =
    opts.mode === 'company' &&
    Boolean(opts.initialSubscriptions) &&
    opts.statusFilter === '';
  return {
    skip: matchesInitialOrg || matchesInitialCompany,
    nextInitialHydrated: false,
  };
}

export function SubscriptionsAndNdrPanel({
  mode,
  companyId,
  companyName,
  defaultCurrency = 'USD',
  startDate,
  endDate,
  initialMetrics = null,
  initialSubscriptions = null,
  initialNextCursor = null,
  initialTotalCount = null,
  initialError = null,
}: SubscriptionsAndNdrPanelProps) {
  const [cohortGrain, setCohortGrain] = useState<'quarter' | 'month'>(initialMetrics?.cohort_grain ?? 'quarter');
  const [targetCurrency, setTargetCurrency] = useState<string>(initialMetrics?.target_currency ?? '');
  const [statusFilter, setStatusFilter] = useState<SubscriptionStatusFilter>('');
  const [metrics, setMetrics] = useState<CanonicalSaasMetricsView | null>(initialMetrics);
  const [subscriptions, setSubscriptions] = useState<SubscriptionRowView[]>(initialSubscriptions ?? []);
  const [nextCursor, setNextCursor] = useState<string | null>(initialNextCursor);
  const [totalCount, setTotalCount] = useState<number | null>(
    initialTotalCount ?? (initialSubscriptions ? initialSubscriptions.length : null),
  );
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(initialError);

  // Company 360 revision drawer / dialog state
  const [expandedSubId, setExpandedSubId] = useState<string | null>(null);
  const [revisionsBySubId, setRevisionsBySubId] = useState<Record<string, SubscriptionRevisionRowView[]>>({});
  const [revisionTarget, setRevisionTarget] = useState<SubscriptionRowView | null>(null);
  const [revEventType, setRevEventType] = useState<'expansion' | 'renewal' | 'contraction' | 'churn' | 'reactivation'>('expansion');
  const [revEffectiveFrom, setRevEffectiveFrom] = useState<string>(() => todayIsoUtc());
  const [revArrMajor, setRevArrMajor] = useState<string>('');
  const [revNotes, setRevNotes] = useState<string>('');
  const [revChurnReason, setRevChurnReason] = useState<string>('');
  const [submittingRev, setSubmittingRev] = useState(false);
  const [revNotice, setRevNotice] = useState<string | null>(null);

  // New subscription dialog state on Company 360
  const [createOpen, setCreateOpen] = useState(false);
  const [newPlanName, setNewPlanName] = useState('Annual Platform Plan');
  const [newCurrency, setNewCurrency] = useState((defaultCurrency || 'USD').toUpperCase());
  const [newInterval, setNewInterval] = useState<'annual' | 'monthly' | 'quarterly' | 'multi_year'>('annual');
  const [newArrMajor, setNewArrMajor] = useState('');
  const [newStartedOn, setNewStartedOn] = useState(() => todayIsoUtc());
  const [creatingSub, setCreatingSub] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await fetchSubscriptionsPanelData({
        mode,
        companyId,
        cohortGrain,
        startDate,
        endDate,
        targetCurrency,
        status: statusFilter,
      });
      if (result.metrics !== undefined) setMetrics(result.metrics);
      if (result.subscriptions !== undefined) {
        setSubscriptions(result.subscriptions);
        setNextCursor(result.nextCursor);
        setTotalCount(result.totalCount ?? result.subscriptions.length);
      }
      if (result.error) setError(result.error);
    } catch {
      setError('Could not load canonical subscription metrics.');
    } finally {
      setLoading(false);
    }
  }, [mode, companyId, cohortGrain, startDate, endDate, targetCurrency, statusFilter]);

  const handleLoadMore = useCallback(async () => {
    if (!nextCursor || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await fetchSubscriptionsPage({
        companyId: mode === 'company' ? companyId : undefined,
        status: statusFilter,
        cursor: nextCursor,
        limit: 50,
      });
      if (page.error) {
        setError(page.error);
        return;
      }
      setSubscriptions((prev) => mergeSubscriptionPages(prev, page.subscriptions));
      setNextCursor(page.nextCursor);
      if (page.totalCount !== null) setTotalCount(page.totalCount);
    } catch {
      setError('Could not load more subscriptions.');
    } finally {
      setLoadingMore(false);
    }
  }, [companyId, loadingMore, mode, nextCursor, statusFilter]);

  const initialHydratedRef = useRef(
    Boolean(initialError || initialSubscriptions || initialMetrics),
  );

  useEffect(() => {
    const decision = shouldSkipInitialSubscriptionLoad(
      { initialHydrated: initialHydratedRef.current },
      {
        mode,
        initialError,
        initialMetrics,
        initialSubscriptions,
        statusFilter,
        cohortGrain,
        targetCurrency,
      },
    );
    initialHydratedRef.current = decision.nextInitialHydrated;
    if (decision.skip) return;
    void loadData();
  }, [mode, initialMetrics, initialSubscriptions, initialError, cohortGrain, targetCurrency, statusFilter, loadData]);

  const loadRevisions = useCallback(async (subscriptionId: string) => {
    if (expandedSubId === subscriptionId) {
      setExpandedSubId(null);
      return;
    }
    setExpandedSubId(subscriptionId);
    try {
      const res = await fetch(`/api/crm/subscriptions/${encodeURIComponent(subscriptionId)}`, { cache: 'no-store' });
      if (!res.ok) {
        setError(await extractApiErrorMessage(res, 'Could not load subscription revision ledger'));
        return;
      }
      const json = (await res.json()) as { revisions?: SubscriptionRevisionRowView[] };
      if (Array.isArray(json.revisions)) {
        setRevisionsBySubId((prev) => ({ ...prev, [subscriptionId]: json.revisions! }));
      }
    } catch {
      setError('Could not load subscription revision ledger.');
    }
  }, [expandedSubId]);

  const openRevisionDialog = (sub: SubscriptionRowView) => {
    setRevisionTarget(sub);
    setRevNotice(null);
    const defaultEvent: typeof revEventType = sub.status === 'churned' ? 'reactivation' : 'expansion';
    setRevEventType(defaultEvent);
    setRevEffectiveFrom(todayIsoUtc());
    const exp = getCurrencyMinorUnitExponent(sub.currency);
    const major = exp === 0 ? String(sub.current_arr_cents) : (sub.current_arr_cents / 10 ** exp).toFixed(exp);
    setRevArrMajor(sub.status === 'churned' ? '' : major);
    setRevNotes('');
    setRevChurnReason('');
  };

  const handleSubmitRevision = async () => {
    if (!revisionTarget) return;
    setRevNotice(null);
    let newArrCents = 0;
    if (revEventType !== 'churn') {
      const parsed = parseCanonicalMoney({
        rawAmount: revArrMajor,
        rawCurrency: revisionTarget.currency,
      });
      if (!parsed.ok || parsed.minorUnits === undefined || parsed.minorUnits <= 0) {
        setRevNotice(parsed.error ?? `Enter a valid ${revisionTarget.currency} annual amount.`);
        return;
      }
      newArrCents = parsed.minorUnits;
    }
    const newMrrCents = Math.round(newArrCents / 12);

    setSubmittingRev(true);
    try {
      const res = await fetch(
        `/api/crm/subscriptions/${encodeURIComponent(revisionTarget.id)}/revisions`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            event_type: revEventType,
            effective_from: revEffectiveFrom,
            currency: revisionTarget.currency,
            new_arr_cents: newArrCents,
            new_mrr_cents: newMrrCents,
            notes: revNotes.trim() || null,
            ...(revEventType === 'churn' && revChurnReason.trim() ? { churn_reason_code: revChurnReason.trim() } : {}),
          }),
        },
      );
      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: { message?: string };
      };
      if (!res.ok || !json.ok) {
        setRevNotice(json.error?.message ?? 'Could not record subscription revision.');
        return;
      }
      setRevisionTarget(null);
      await loadData();
      if (expandedSubId === revisionTarget.id) {
        const detail = await fetch(`/api/crm/subscriptions/${encodeURIComponent(revisionTarget.id)}`, {
          cache: 'no-store',
        });
        if (detail.ok) {
          const dj = (await detail.json()) as { revisions?: SubscriptionRevisionRowView[] };
          if (Array.isArray(dj.revisions)) {
            setRevisionsBySubId((prev) => ({ ...prev, [revisionTarget.id]: dj.revisions! }));
          }
        }
      }
    } finally {
      setSubmittingRev(false);
    }
  };

  const handleCreateSubscription = async () => {
    if (!companyId) return;
    setRevNotice(null);
    const currencyCode = newCurrency.trim().toUpperCase();
    const parsed = parseCanonicalMoney({
      rawAmount: newArrMajor,
      rawCurrency: currencyCode,
    });
    if (!parsed.ok || parsed.minorUnits === undefined || parsed.minorUnits < 0) {
      setRevNotice(parsed.error ?? `Enter a valid ${currencyCode} ARR amount.`);
      return;
    }
    const arrCents = parsed.minorUnits;
    const mrrCents = Math.round(arrCents / 12);
    setCreatingSub(true);
    try {
      const res = await fetch('/api/crm/subscriptions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          company_id: companyId,
          plan_name: newPlanName.trim() || 'Subscription Plan',
          currency: currencyCode,
          billing_interval: newInterval,
          status: 'active',
          current_arr_cents: arrCents,
          current_mrr_cents: mrrCents,
          started_on: newStartedOn,
          current_term_start: newStartedOn,
          current_term_end: computeDefaultTermEndIso(newStartedOn, newInterval),
          auto_renew: true,
        }),
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: { message?: string } };
      if (!res.ok || !json.ok) {
        setRevNotice(json.error?.message ?? 'Could not create subscription.');
        return;
      }
      setCreateOpen(false);
      setNewArrMajor('');
      await loadData();
    } finally {
      setCreatingSub(false);
    }
  };

  const currencyOptions = useMemo<CrmSelectOption[]>(() => {
    const codes = new Set<string>(['USD', 'EUR', 'GBP', 'JPY']);
    for (const b of metrics?.by_currency ?? []) codes.add(b.currency);
    return [
      { value: '', label: 'Native currencies (separated)' },
      ...[...codes].sort().map((c) => ({ value: c, label: `Consolidate to ${c}` })),
    ];
  }, [metrics]);

  const displayedBuckets = useMemo<SaasCurrencyBucketView[]>(() => {
    if (!metrics) return [];
    if (metrics.target_currency && metrics.consolidated) {
      return [metrics.consolidated];
    }
    return metrics.by_currency;
  }, [metrics]);

  const displayedCohorts = useMemo<SaasCohortRowView[]>(() => {
    if (!metrics) return [];
    if (metrics.target_currency && metrics.consolidated_cohorts) {
      return metrics.consolidated_cohorts;
    }
    return metrics.cohorts;
  }, [metrics]);

  const maxPeriodCount = useMemo(
    () => displayedCohorts.reduce((max, c) => Math.max(max, c.periods.length), 0),
    [displayedCohorts],
  );

  return (
    <div className="crm-runs" style={{ gap: '1rem' }} data-testid="subscriptions-ndr-panel">
      {error && <Notice error title={error} />}

      {mode === 'org' && (
        <section className="crm-runs" style={{ gap: '0.875rem' }}>
          <div className="crm-section-head">
            <div>
              <strong>Canonical SaaS ARR, Waterfall &amp; Cohort NDR</strong>
              {metrics && (
                <p className="crm-help">
                  Whole-org effective-dated ledger · {formatShortDate(metrics.start_date)} to {formatShortDate(metrics.end_date)}
                </p>
              )}
            </div>
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
              <CrmSelect
                ariaLabel="Cohort grain"
                value={cohortGrain}
                options={COHORT_GRAIN_OPTIONS}
                onChange={(v) => setCohortGrain(v === 'month' ? 'month' : 'quarter')}
              />
              <CrmSelect
                ariaLabel="Reporting currency"
                value={targetCurrency}
                options={currencyOptions}
                onChange={setTargetCurrency}
              />
            </div>
          </div>

          {metrics && metrics.target_currency && !metrics.fx_conversion_complete && metrics.missing_fx_pairs.length > 0 && (
            <Notice
              error
              title={`Missing FX rates for ${metrics.target_currency} consolidation: ${metrics.missing_fx_pairs.join(', ')}. Showing native per-currency metrics below.`}
            />
          )}

          {displayedBuckets.length === 0 && !loading && !error && (
            <p className="crm-help" role="status">
              No canonical subscriptions recorded yet. Accept a recurring quote or create a subscription on a company record to populate exact ARR waterfall and cohort NDR.
            </p>
          )}

          {displayedBuckets.map((bucket) => (
            <div key={bucket.currency} className="crm-card" style={{ display: 'grid', gap: '0.875rem', padding: '1rem' }}>
              <div className="crm-section-head">
                <strong>
                  {bucket.currency} {metrics?.target_currency && metrics.consolidated ? '(Consolidated)' : '(Native)'}
                </strong>
                <span className="crm-help">
                  {bucket.active_subscriptions} active {bucket.active_subscriptions === 1 ? 'subscription' : 'subscriptions'} · {bucket.active_customers} {bucket.active_customers === 1 ? 'customer' : 'customers'}
                </span>
              </div>

              <MetricStrip
                label={`${bucket.currency} SaaS KPIs`}
                items={[
                  {
                    label: 'Active ARR',
                    value: formatSaasMoney(bucket.active_arr_cents, bucket.currency),
                    caption: `ARPA ${formatSaasMoney(bucket.arpa_cents, bucket.currency)}`,
                  },
                  {
                    label: 'Active MRR',
                    value: formatSaasMoney(bucket.active_mrr_cents, bucket.currency),
                  },
                  {
                    label: 'Net New ARR',
                    value: formatSignedSaasMoney(bucket.net_new_arr_cents, bucket.currency),
                    caption: `From ${formatSaasMoney(bucket.beginning_arr_cents, bucket.currency)}`,
                  },
                  {
                    label: 'Customer Cohort NRR',
                    value: formatRetentionPct(
                      bucket.customer_cohort_nrr_pct,
                      bucket.customer_cohort_nrr_bps ?? bucket.ndr_bps,
                    ),
                    caption:
                      bucket.unavailable_reason === 'no_starting_cohort'
                        ? 'No starting cohort'
                        : `All active subs of starting customers: ${formatSaasMoney(bucket.cohort_starting_arr_cents, bucket.currency)} -> ${formatSaasMoney(bucket.customer_cohort_ending_arr_cents ?? bucket.cohort_ending_arr_cents, bucket.currency)}`,
                  },
                  {
                    label: 'Subscription Retention',
                    value: formatRetentionPct(
                      bucket.subscription_cohort_retention_pct,
                      bucket.subscription_cohort_retention_bps ?? bucket.ndr_bps,
                    ),
                    caption:
                      bucket.unavailable_reason === 'no_starting_cohort'
                        ? 'No starting cohort'
                        : `Starting subscription IDs only: ${formatSaasMoney(bucket.cohort_starting_arr_cents, bucket.currency)} -> ${formatSaasMoney(bucket.subscription_cohort_ending_arr_cents ?? bucket.cohort_ending_arr_cents, bucket.currency)}`,
                  },
                  {
                    label: 'Gross Retention (GRR)',
                    value: formatRetentionPct(bucket.gross_retention_pct, bucket.grr_bps),
                    caption:
                      bucket.unavailable_reason === 'no_starting_cohort'
                        ? 'No starting cohort'
                        : 'Capped at customer starting ARR',
                  },
                  {
                    label: 'Closed-Won Bookings',
                    value: formatSaasMoney(
                      sumNullableCents(bucket.recurring_bookings_cents, bucket.one_time_bookings_cents),
                      bucket.currency,
                    ),
                    caption: `Recurring ${formatSaasMoney(bucket.recurring_bookings_cents, bucket.currency)} · One-time ${formatSaasMoney(bucket.one_time_bookings_cents, bucket.currency)}`,
                  },
                ]}
              />

              <div className="crm-framed">
                <table className="crm-table" aria-label={`${bucket.currency} ARR movement waterfall`}>
                  <thead>
                    <tr>
                      <th>Beginning ARR</th>
                      <th>+ New</th>
                      <th>+ Expansion</th>
                      <th>+ Reactivation</th>
                      <th>- Contraction</th>
                      <th>- Churn</th>
                      <th>= Ending ARR</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr>
                      <td>{formatSaasMoney(bucket.beginning_arr_cents, bucket.currency)}</td>
                      <td>{formatSignedSaasMoney(bucket.new_arr_cents, bucket.currency)}</td>
                      <td>{formatSignedSaasMoney(bucket.expansion_arr_cents, bucket.currency)}</td>
                      <td>{formatSignedSaasMoney(bucket.reactivation_arr_cents, bucket.currency)}</td>
                      <td>{formatSaasMoney(negateNullableCents(bucket.contraction_arr_cents), bucket.currency)}</td>
                      <td>{formatSaasMoney(negateNullableCents(bucket.churn_arr_cents), bucket.currency)}</td>
                      <td>
                        <strong>{formatSaasMoney(bucket.ending_arr_cents, bucket.currency)}</strong>
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          ))}

          {displayedCohorts.length > 0 && (
            <div className="crm-framed">
              <table className="crm-table" aria-label="Cohort retention matrix">
                <thead>
                  <tr>
                    <th>Cohort</th>
                    <th>Currency</th>
                    <th>Start Subs</th>
                    <th>Starting ARR</th>
                    {Array.from({ length: Math.min(maxPeriodCount, 8) }, (_, idx) => (
                      <th key={idx}>{cohortGrain === 'quarter' ? `Q+${idx}` : `M+${idx}`}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {displayedCohorts.map((row) => (
                    <tr key={`${row.currency}:${row.cohort_period}`}>
                      <td><strong>{row.cohort_period}</strong></td>
                      <td>{row.currency}</td>
                      <td>{row.starting_subscriptions}</td>
                      <td>{formatSaasMoney(row.starting_arr_cents, row.currency)}</td>
                      {Array.from({ length: Math.min(maxPeriodCount, 8) }, (_, idx) => {
                        const cell = row.periods[idx];
                        if (!cell) return <td key={idx}>—</td>;
                        return (
                          <td key={idx}>
                            <div>
                              {formatRetentionPct(
                                cell.customer_cohort_nrr_pct,
                                cell.customer_cohort_nrr_bps ?? cell.ndr_bps,
                              )}
                            </div>
                            <span className="crm-help block">
                              Cust NRR · Sub{' '}
                              {formatRetentionPct(
                                cell.subscription_cohort_retention_pct,
                                cell.subscription_cohort_retention_bps ?? cell.ndr_bps,
                              )}
                            </span>
                            <span className="crm-help">
                              {formatSaasMoney(
                                cell.customer_cohort_retained_arr_cents ?? cell.retained_arr_cents,
                                row.currency,
                              )}
                            </span>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      <section className="crm-runs" style={{ gap: '0.75rem' }}>
        <div className="crm-section-head">
          <div>
            <strong>
              {mode === 'company' ? `Subscriptions${companyName ? ` · ${companyName}` : ''}` : 'Canonical Subscriptions'}
            </strong>
            {totalCount !== null && totalCount > 0 && (
              <p className="crm-help" data-testid="subscriptions-count-summary">
                Showing {subscriptions.length} of {totalCount} {totalCount === 1 ? 'subscription' : 'subscriptions'}
              </p>
            )}
          </div>
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
            <CrmSelect
              ariaLabel="Filter subscriptions by status"
              value={statusFilter}
              options={SUBSCRIPTION_STATUS_FILTER_OPTIONS}
              onChange={(v) => setStatusFilter((v as SubscriptionStatusFilter) || '')}
            />
            {mode === 'company' && companyId && (
              <Button size="sm" variant="secondary" onClick={() => { setRevNotice(null); setCreateOpen(true); }}>
                New subscription
              </Button>
            )}
          </div>
        </div>

        <DataTable
          label="Canonical subscriptions"
          compactColumns={['plan', 'status', 'term_end', 'arr']}
          rows={subscriptions}
          rowId={(s) => s.id}
          message={mode === 'company' ? 'No canonical subscriptions recorded for this company yet.' : 'No canonical subscriptions yet.'}
          columns={[
            ...(mode === 'org'
              ? [{
                  id: 'company',
                  label: 'Company',
                  cell: (s: SubscriptionRowView) => s.company_name ?? s.company_id.slice(0, 8),
                }]
              : []),
            {
              id: 'plan',
              label: 'Plan',
              phone: 'primary',
              cell: (s: SubscriptionRowView) => {
                const scheduledNotice = formatScheduledRevisionNotice(s.scheduled_revision);
                return (
                  <>
                    <strong>{s.plan_name}</strong>
                    <span className="crm-help block">
                      {formatHumanLabel(s.billing_interval)} · Started {formatShortDate(s.started_on)}
                    </span>
                    {scheduledNotice && (
                      <span className="crm-help block" data-testid="scheduled-revision-notice">
                        {scheduledNotice}
                      </span>
                    )}
                  </>
                );
              },
            },
            {
              id: 'status',
              label: 'Status',
              phone: 'state',
              cell: (s: SubscriptionRowView) => (
                <div style={{ display: 'flex', gap: '0.25rem', flexWrap: 'wrap', alignItems: 'center' }}>
                  <Badge tone={statusBadgeTone(s.status)}>{formatHumanLabel(s.status)}</Badge>
                  {s.scheduled_revision && (
                    <Badge tone={s.scheduled_revision.event_type === 'churn' ? 'warn' : 'idle'}>
                      Scheduled {s.scheduled_revision.event_type}
                    </Badge>
                  )}
                </div>
              ),
            },
            {
              id: 'term_end',
              label: 'Term ends',
              phone: 'secondary',
              cell: (s: SubscriptionRowView) => formatShortDate(s.current_term_end),
            },
            {
              id: 'arr',
              label: 'ARR',
              phone: 'value',
              align: 'right',
              cell: (s: SubscriptionRowView) => (
                <>
                  <div>{formatSaasMoney(s.current_arr_cents, s.currency)}</div>
                  <span className="crm-help">{formatSaasMoney(s.current_mrr_cents, s.currency)}/mo</span>
                </>
              ),
            },
          ]}
          rowActions={(sub) => (
            <div style={{ display: 'flex', gap: '0.375rem' }}>
              <Button size="sm" variant="secondary" onClick={() => void loadRevisions(sub.id)}>
                {expandedSubId === sub.id ? 'Hide ledger' : 'Ledger'}
              </Button>
              {mode === 'company' && (
                <Button size="sm" variant="secondary" onClick={() => openRevisionDialog(sub)}>
                  Record Expansion / Renewal / Contraction / Churn
                </Button>
              )}
            </div>
          )}
        />

        {nextCursor && (
          <div style={{ display: 'flex', justifyContent: 'center', paddingTop: '0.25rem' }}>
            <Button
              size="sm"
              variant="secondary"
              disabled={loadingMore}
              onClick={() => void handleLoadMore()}
              data-testid="load-more-subscriptions"
            >
              {loadingMore
                ? 'Loading more subscriptions…'
                : totalCount !== null && totalCount > subscriptions.length
                  ? `Load more subscriptions (${totalCount - subscriptions.length} remaining)`
                  : 'Load more subscriptions'}
            </Button>
          </div>
        )}

        {expandedSubId && revisionsBySubId[expandedSubId] && (
          <div className="crm-framed">
            <table className="crm-table" aria-label="Subscription revision ledger">
              <thead>
                <tr>
                  <th>Rev</th>
                  <th>Event</th>
                  <th>Effective</th>
                  <th>Previous ARR</th>
                  <th>New ARR</th>
                  <th>Delta</th>
                  <th>One-Time</th>
                </tr>
              </thead>
              <tbody>
                {revisionsBySubId[expandedSubId]!.map((rev) => {
                  const isFuture = rev.effective_from > todayIsoUtc();
                  return (
                    <tr key={rev.id}>
                      <td>#{rev.revision_num}</td>
                      <td>
                        {formatHumanLabel(rev.event_type)}
                        {isFuture && (
                          <>
                            {' '}
                            <Badge tone="warn">Scheduled</Badge>
                          </>
                        )}
                      </td>
                      <td>
                        {formatShortDate(rev.effective_from)}
                        {rev.effective_to ? ` -> ${formatShortDate(rev.effective_to)}` : ' -> Open'}
                      </td>
                      <td>{formatSaasMoney(rev.previous_arr_cents, rev.currency)}</td>
                      <td>{formatSaasMoney(rev.new_arr_cents, rev.currency)}</td>
                      <td>{formatSignedSaasMoney(rev.delta_arr_cents, rev.currency)}</td>
                      <td>{formatSaasMoney(rev.one_time_cents, rev.currency)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {revisionTarget && (
        <Dialog open onOpenChange={(open) => { if (!open && !submittingRev) setRevisionTarget(null); }}>
          <DialogContent>
            <DialogTitle>Record Expansion / Renewal / Contraction / Churn</DialogTitle>
            <DialogDescription>
              Append an effective-dated revision to {revisionTarget.plan_name} ({revisionTarget.currency}). Current ARR: {formatSaasMoney(revisionTarget.current_arr_cents, revisionTarget.currency)}.
            </DialogDescription>
            <div className="crm-record-form">
              {revNotice && <Notice error title={revNotice} />}
              <label className="crm-form-field">
                <span className="crm-form-label">Event type</span>
                <CrmSelect
                  ariaLabel="Revision event type"
                  value={revEventType}
                  options={REVISION_EVENT_OPTIONS}
                  onChange={(v) => setRevEventType(v as typeof revEventType)}
                />
              </label>
              <label className="crm-form-field">
                <span className="crm-form-label">Effective date</span>
                <input
                  type="date"
                  className="crm-input"
                  value={revEffectiveFrom}
                  onChange={(e) => setRevEffectiveFrom(e.target.value)}
                />
              </label>
              {revEventType !== 'churn' && (
                <label className="crm-form-field">
                  <span className="crm-form-label">New ARR ({revisionTarget.currency})</span>
                  <input
                    type="text"
                    className="crm-input"
                    value={revArrMajor}
                    onChange={(e) => setRevArrMajor(e.target.value)}
                    placeholder={getCurrencyMinorUnitExponent(revisionTarget.currency) === 0 ? '25000' : '12000.00'}
                  />
                </label>
              )}
              {revEventType === 'churn' && (
                <label className="crm-form-field">
                  <span className="crm-form-label">Churn reason code (optional)</span>
                  <input
                    type="text"
                    className="crm-input"
                    value={revChurnReason}
                    onChange={(e) => setRevChurnReason(e.target.value)}
                    placeholder="budget_cut"
                  />
                </label>
              )}
              <label className="crm-form-field">
                <span className="crm-form-label">Notes (optional)</span>
                <input
                  type="text"
                  className="crm-input"
                  value={revNotes}
                  onChange={(e) => setRevNotes(e.target.value)}
                  placeholder="Added 15 enterprise seats"
                />
              </label>
            </div>
            <DialogFooter>
              <Button variant="secondary" disabled={submittingRev} onClick={() => setRevisionTarget(null)}>
                Cancel
              </Button>
              <Button variant="ink" disabled={submittingRev} onClick={() => void handleSubmitRevision()}>
                {submittingRev ? 'Saving…' : 'Record revision'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}

      {createOpen && companyId && (
        <Dialog open onOpenChange={(open) => { if (!open && !creatingSub) setCreateOpen(false); }}>
          <DialogContent>
            <DialogTitle>New canonical subscription</DialogTitle>
            <DialogDescription>
              Create an effective-dated subscription contract for {companyName ?? 'this company'}.
            </DialogDescription>
            <div className="crm-record-form">
              {revNotice && <Notice error title={revNotice} />}
              <label className="crm-form-field">
                <span className="crm-form-label">Plan name</span>
                <input
                  type="text"
                  className="crm-input"
                  value={newPlanName}
                  onChange={(e) => setNewPlanName(e.target.value)}
                />
              </label>
              <label className="crm-form-field">
                <span className="crm-form-label">Currency (ISO-4217)</span>
                <input
                  type="text"
                  className="crm-input"
                  value={newCurrency}
                  onChange={(e) => setNewCurrency(e.target.value.toUpperCase())}
                  maxLength={3}
                />
              </label>
              <label className="crm-form-field">
                <span className="crm-form-label">Billing interval</span>
                <CrmSelect
                  ariaLabel="Billing interval"
                  value={newInterval}
                  options={BILLING_INTERVAL_OPTIONS}
                  onChange={(v) => setNewInterval(v as typeof newInterval)}
                />
              </label>
              <label className="crm-form-field">
                <span className="crm-form-label">Annual ARR ({newCurrency || 'USD'})</span>
                <input
                  type="text"
                  className="crm-input"
                  value={newArrMajor}
                  onChange={(e) => setNewArrMajor(e.target.value)}
                  placeholder="24000"
                />
              </label>
              <label className="crm-form-field">
                <span className="crm-form-label">Started on</span>
                <input
                  type="date"
                  className="crm-input"
                  value={newStartedOn}
                  onChange={(e) => setNewStartedOn(e.target.value)}
                />
              </label>
            </div>
            <DialogFooter>
              <Button variant="secondary" disabled={creatingSub} onClick={() => setCreateOpen(false)}>
                Cancel
              </Button>
              <Button variant="ink" disabled={creatingSub} onClick={() => void handleCreateSubscription()}>
                {creatingSub ? 'Creating…' : 'Create subscription'}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
