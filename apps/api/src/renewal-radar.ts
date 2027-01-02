import { formatCanonicalMoney } from '@archwayai/crm-contracts';
import type {
  CanonicalSaasCurrencyMetrics,
  CanonicalSaasMetricsResult,
  WholeOrgDealRenewalPipelineTotals,
} from '@archwayai/crm-db';

export interface RenewalRadarCompanyInput {
  id: string;
  name: string;
  currency?: string | null;
  domain_norm?: string | null;
  arr_cents: number;
  owner_id?: string | null;
  lifecycle_stage?: string | null;
  custom_fields?: Record<string, unknown> | null;
  updated_at?: string | null;
}

export interface RenewalRadarDealInput {
  id: string;
  title: string;
  currency?: string | null;
  stage_slug: string;
  status: 'open' | 'won' | 'lost';
  amount_cents: number;
  recurring_arr_cents?: number | null;
  recurring_cents?: number | null;
  one_time_cents?: number | null;
  line_item_count?: number | null;
  close_date?: string | null;
  won_at?: string | null;
  company_id?: string | null;
  primary_person_id?: string | null;
  owner_id?: string | null;
  subscription_contract_id?: string | null;
  custom_fields?: Record<string, unknown> | null;
  updated_at?: string | null;
}

export interface UpcomingRenewalItem {
  subscription_id?: string | null;
  plan_name?: string | null;
  company_id: string | null;
  company_name: string;
  deal_id: string | null;
  deal_title: string | null;
  primary_person_id: string | null;
  owner_id: string | null;
  arr_cents: number | null;
  currency: string | null;
  renewal_date: string;
  days_until_renewal: number;
  window: 'overdue' | '30d' | '60d' | '90d';
  risk_level: 'high' | 'medium' | 'low';
  risk_reasons: string[];
  has_open_renewal_deal: boolean;
}

export interface RenewalSourceStatus {
  source_incomplete: boolean;
  incomplete_reason?: string | null;
}

export type RenewalDataSource =
  | 'canonical_subscriptions'
  | 'hybrid_canonical_plus_legacy_deals'
  | 'legacy_deal_fallback';

export interface RenewalRadarSummary extends RenewalSourceStatus {
  data_source?: RenewalDataSource;
  generated_at: string;
  active_arr_cents: number | null;
  active_arr_currency: string | null;
  net_new_arr_cents?: number | null;
  one_time_won_cents: number | null;
  one_time_won_currency: string | null;
  unclassified_won_cents: number | null;
  unclassified_won_currency: string | null;
  implied_mrr_cents: number | null;
  implied_mrr_currency: string | null;
  expansion_pipeline_cents: number | null;
  expansion_pipeline_currency: string | null;
  renewal_pipeline_cents: number | null;
  renewal_pipeline_currency: string | null;
  at_risk_renewal_arr_cents: number | null;
  at_risk_renewal_arr_currency: string | null;
  net_dollar_retention_bps: number | null;
  grr_bps?: number | null;
  retention_unavailable_reason: string | null;
  customer_count: number;
  by_currency?: CanonicalSaasCurrencyMetrics[];
  counts: {
    open_renewals: number;
    open_expansions: number;
    overdue: number;
    next_30d: number;
    next_60d: number;
    next_90d: number;
    total_upcoming: number;
  };
  upcoming_renewals: UpcomingRenewalItem[];
}

const SAMPLE_LIMIT_WARNING = 'Renewal counts are partial because company or deal data exceeded the sample limit.';

export function renewalSourceStatus(radar?: RenewalRadarSummary | null): RenewalSourceStatus {
  if (!radar) return { source_incomplete: true, incomplete_reason: 'Renewal counts are unavailable.' };
  return {
    source_incomplete: radar.source_incomplete,
    incomplete_reason: radar.source_incomplete ? radar.incomplete_reason ?? SAMPLE_LIMIT_WARNING : null,
  };
}

const RENEWAL_HINT_RE = /\b(renew|renewal|retainer|annual|subscription|contract)\b/i;
const EXPLICIT_RENEWAL_RE = /\b(renew|renewal)\b/i;
const EXPANSION_HINT_RE = /\b(expand|expansion|upsell|upgrade|add-?on|seats|tier)\b/i;

type Amount =
  | { cents: number; currency: string | null }
  | { cents: null; currency: null; reason: 'Multiple currencies' | 'Currency unavailable' | 'Incomplete company or deal data' | 'Ambiguous renewal amount' };

const empty: Amount = { cents: 0, currency: null };

function amount(cents: number | null, currency?: string | null): Amount {
  if (cents === 0) return empty;
  const code = currency?.trim().toUpperCase();
  return cents !== null && code && /^[A-Z]{3}$/.test(code)
    ? { cents, currency: code }
    : { cents: null, currency: null, reason: 'Currency unavailable' };
}

function combine(a: Amount, b: Amount, operation: 'add' | 'subtract' | 'max' = 'add'): Amount {
  if (a.cents === null) return a;
  if (b.cents === null) return b;
  if (a.currency && b.currency && a.currency !== b.currency) {
    return { cents: null, currency: null, reason: 'Multiple currencies' };
  }
  const cents = operation === 'max' ? Math.max(a.cents, b.cents)
    : operation === 'subtract' ? a.cents - b.cents : a.cents + b.cents;
  return { cents, currency: a.currency ?? b.currency };
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function explicitSubscriptionKey(deal: RenewalRadarDealInput): string | null {
  const cf = deal.custom_fields ?? {};
  return (
    nonEmptyString(deal.subscription_contract_id) ??
    nonEmptyString(cf.subscription_key) ??
    nonEmptyString(cf.subscription_id) ??
    nonEmptyString(cf.contract_key) ??
    nonEmptyString(cf.contract_id)
  );
}

function renewalOfDealId(deal: RenewalRadarDealInput): string | null {
  const cf = deal.custom_fields ?? {};
  return (
    nonEmptyString(cf.renewal_of_deal_id) ??
    nonEmptyString(cf.supersedes_deal_id) ??
    nonEmptyString(cf.previous_deal_id)
  );
}

function effectiveTermDate(deal: RenewalRadarDealInput): string {
  const cf = deal.custom_fields ?? {};
  const candidates = [
    cf.term_start_date,
    cf.effective_date,
    deal.won_at,
    deal.close_date,
    deal.updated_at,
  ];
  for (const raw of candidates) {
    const parsed = parseIsoDateOnly(raw);
    if (parsed) return formatDateOnly(parsed);
  }
  return '';
}

function isRenewalDeal(deal: RenewalRadarDealInput): boolean {
  return (
    Boolean(explicitSubscriptionKey(deal)) ||
    Boolean(renewalOfDealId(deal)) ||
    RENEWAL_HINT_RE.test(deal.title) ||
    RENEWAL_HINT_RE.test(deal.stage_slug)
  );
}

function isExplicitRenewalTerm(deal: RenewalRadarDealInput): boolean {
  return (
    Boolean(renewalOfDealId(deal)) ||
    EXPLICIT_RENEWAL_RE.test(deal.title) ||
    EXPLICIT_RENEWAL_RE.test(deal.stage_slug)
  );
}

interface DealRevenueClassification {
  recurring: Amount;
  oneTime: Amount;
  unclassified: Amount;
  explicitlyNonRecurring: boolean;
}

function classifyDealRevenue(deal: RenewalRadarDealInput): DealRevenueClassification {
  const cf = deal.custom_fields ?? {};
  const totalCents = Number(deal.amount_cents ?? 0);
  const explicitRecurring =
    finiteNumber(deal.recurring_arr_cents) ??
    finiteNumber(deal.recurring_cents) ??
    finiteNumber(cf.recurring_arr_cents) ??
    finiteNumber(cf.recurring_cents);
  const explicitOneTime = finiteNumber(deal.one_time_cents) ?? finiteNumber(cf.one_time_cents);
  const billingInterval = nonEmptyString(cf.billing_interval)?.toLowerCase() ?? null;

  // 1. Explicit recurring amount (including explicit 0 from one-time line items!) never falls back to deal.amount_cents.
  if (explicitRecurring !== null) {
    const recurringVal = amount(explicitRecurring, deal.currency);
    const oneTimeCents =
      explicitOneTime !== null ? explicitOneTime : explicitRecurring === 0 ? totalCents : 0;
    return {
      recurring: recurringVal,
      oneTime: amount(oneTimeCents, deal.currency),
      unclassified: empty,
      explicitlyNonRecurring: explicitRecurring === 0,
    };
  }

  // 2. Explicit one-time billing interval or all-one-time breakdown.
  if (
    billingInterval === 'one_time' ||
    (explicitOneTime !== null && explicitOneTime > 0 && explicitOneTime >= totalCents)
  ) {
    return {
      recurring: empty,
      oneTime: amount(explicitOneTime ?? totalCents, deal.currency),
      unclassified: empty,
      explicitlyNonRecurring: true,
    };
  }

  // 3. Explicit recurring billing interval on custom_fields without line items.
  if (billingInterval === 'monthly' || billingInterval === 'annual') {
    const annualized = billingInterval === 'monthly' ? totalCents * 12 : totalCents;
    return {
      recurring: amount(annualized, deal.currency),
      oneTime: amount(explicitOneTime ?? 0, deal.currency),
      unclassified: empty,
      explicitlyNonRecurring: false,
    };
  }

  // 4. Legacy won deal explicitly reported with zero line items / null recurring metadata.
  const hasExplicitNoLineItems =
    deal.line_item_count === 0 || deal.recurring_arr_cents === null || deal.recurring_cents === null;
  if (hasExplicitNoLineItems && deal.status === 'won') {
    const isExpansion = EXPANSION_HINT_RE.test(deal.title) || EXPANSION_HINT_RE.test(deal.stage_slug);
    if (isRenewalDeal(deal) || isExpansion) {
      return {
        recurring: amount(totalCents, deal.currency),
        oneTime: empty,
        unclassified: empty,
        explicitlyNonRecurring: false,
      };
    }
    return {
      recurring: empty,
      oneTime: empty,
      unclassified: amount(totalCents, deal.currency),
      explicitlyNonRecurring: true,
    };
  }

  // 5. Fallback for open/lost deals or legacy fixtures without line-item metadata.
  return {
    recurring: amount(totalCents, deal.currency),
    oneTime: amount(explicitOneTime ?? 0, deal.currency),
    unclassified: empty,
    explicitlyNonRecurring: false,
  };
}

function recurringAmount(deal: RenewalRadarDealInput): Amount {
  return classifyDealRevenue(deal).recurring;
}

function parseIsoDateOnly(raw: unknown): Date | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const iso = /^\d{4}-\d{2}-\d{2}/.test(trimmed) ? trimmed.slice(0, 10) : trimmed;
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00Z` : iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

function addOneYear(d: Date): Date {
  const next = new Date(d.getTime());
  next.setUTCFullYear(next.getUTCFullYear() + 1);
  return next;
}

function daysBetweenUtc(from: Date, to: Date): number {
  const msPerDay = 86_400_000;
  return Math.round((to.getTime() - from.getTime()) / msPerDay);
}

function formatDateOnly(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function computeRenewalRadar(input: {
  companies: readonly RenewalRadarCompanyInput[];
  deals: readonly RenewalRadarDealInput[];
  source_incomplete?: boolean;
  nowIso?: string;
}): RenewalRadarSummary {
  const now = input.nowIso ? new Date(input.nowIso) : new Date();
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

  const companyById = new Map<string, RenewalRadarCompanyInput>();
  for (const c of input.companies) {
    companyById.set(c.id, c);
  }

  // Group deals by company so we never double-count ARR and can detect active renewal / expansion motions
  const wonArrByCompany = new Map<string, Amount>();
  const latestWonDealByCompany = new Map<string, RenewalRadarDealInput>();
  const openRenewalDealByCompany = new Map<string, { deal: RenewalRadarDealInput; dueDay: number; pipeline: Amount; multiple: boolean }>();
  const customerCompanyIds = new Set<string>();

  const incompleteReason = input.source_incomplete
    ? SAMPLE_LIMIT_WARNING
    : input.deals.some(d => d.company_id && !companyById.has(d.company_id))
      ? 'Renewal counts are partial because some linked companies are missing.'
      : null;
  const incomplete = incompleteReason !== null;
  const initialTotal: Amount = incomplete
    ? { cents: null, currency: null, reason: 'Incomplete company or deal data' }
    : empty;
  let activeArr: Amount = initialTotal;
  let oneTimeWon: Amount = initialTotal;
  let unclassifiedWon: Amount = initialTotal;
  let expansionPipeline: Amount = initialTotal;
  let renewalPipeline: Amount = initialTotal;
  let openRenewals = 0;
  let openExpansions = 0;
  let expansionWon: Amount = initialTotal;
  let churnLost: Amount = initialTotal;

  for (const c of input.companies) {
    if ((c.arr_cents ?? 0) > 0 || c.lifecycle_stage === 'customer') {
      customerCompanyIds.add(c.id);
    }
  }

  // Deduplicate consecutive renewal terms per subscription so renewing an annual contract
  // replaces the prior term's active ARR instead of double-counting historical wins.
  const wonDeals = input.deals.filter((d) => d.status === 'won');
  const supersededWonDealIds = new Set<string>();
  for (const d of wonDeals) {
    const prevId = renewalOfDealId(d);
    if (prevId) supersededWonDealIds.add(prevId);
  }

  // Identify companies whose non-expansion recurring won deals represent consecutive terms of a primary subscription.
  const companyUnkeyedRecurring = new Map<string, RenewalRadarDealInput[]>();
  for (const d of wonDeals) {
    if (supersededWonDealIds.has(d.id)) continue;
    const rev = classifyDealRevenue(d);
    if (rev.recurring.cents === 0) continue;
    const isExpansion = EXPANSION_HINT_RE.test(d.title) || EXPANSION_HINT_RE.test(d.stage_slug);
    if (!d.company_id || explicitSubscriptionKey(d) || isExpansion) continue;
    const list = companyUnkeyedRecurring.get(d.company_id) ?? [];
    list.push(d);
    companyUnkeyedRecurring.set(d.company_id, list);
  }

  const companiesWithSequentialBaseSub = new Set<string>();
  for (const [companyId, list] of companyUnkeyedRecurring) {
    if (list.length < 2) continue;
    if (list.some((d) => isExplicitRenewalTerm(d))) {
      companiesWithSequentialBaseSub.add(companyId);
      continue;
    }
    const dated = list
      .map((d) => parseIsoDateOnly(effectiveTermDate(d)))
      .filter((dt): dt is Date => dt !== null)
      .sort((a, b) => a.getTime() - b.getTime());
    if (dated.length >= 2 && daysBetweenUtc(dated[0]!, dated[dated.length - 1]!) >= 180) {
      companiesWithSequentialBaseSub.add(companyId);
    }
  }

  const activeWonTermByGroup = new Map<
    string,
    { deal: RenewalRadarDealInput; recurringValue: Amount; termDate: string; isExpansion: boolean }
  >();

  for (const d of input.deals) {
    const rev = classifyDealRevenue(d);
    const recurringValue = rev.recurring;
    const isRenewal = isRenewalDeal(d);
    const isExpansion = EXPANSION_HINT_RE.test(d.title) || EXPANSION_HINT_RE.test(d.stage_slug);

    if (d.status === 'won') {
      oneTimeWon = combine(oneTimeWon, rev.oneTime);
      unclassifiedWon = combine(unclassifiedWon, rev.unclassified);

      if (d.company_id) {
        customerCompanyIds.add(d.company_id);
        if (recurringValue.cents === null || recurringValue.cents > 0) {
          const existingLatest = latestWonDealByCompany.get(d.company_id);
          const date = effectiveTermDate(d);
          const previousDate = existingLatest ? effectiveTermDate(existingLatest) : '';
          if (!existingLatest || date > previousDate || (date === previousDate && d.id < existingLatest.id)) {
            latestWonDealByCompany.set(d.company_id, d);
          }
        }
      }

      if (supersededWonDealIds.has(d.id)) continue;
      if (recurringValue.cents === 0) continue;

      const subKey = explicitSubscriptionKey(d);
      const groupKey = subKey
        ? d.company_id
          ? `company:${d.company_id}:sub:${subKey}`
          : `sub:${subKey}`
        : isExpansion
          ? `expansion:${d.id}`
          : d.company_id && companiesWithSequentialBaseSub.has(d.company_id)
            ? `company:${d.company_id}:primary`
            : `deal:${d.id}`;

      const termDate = effectiveTermDate(d);
      const existing = activeWonTermByGroup.get(groupKey);
      if (
        !existing ||
        termDate > existing.termDate ||
        (termDate === existing.termDate && d.id > existing.deal.id)
      ) {
        activeWonTermByGroup.set(groupKey, {
          deal: d,
          recurringValue,
          termDate,
          isExpansion,
        });
      }
    } else if (d.status === 'lost' && isRenewal) {
      churnLost = combine(churnLost, recurringValue);
    }
  }

  for (const active of activeWonTermByGroup.values()) {
    if (active.isExpansion) {
      expansionWon = combine(expansionWon, active.recurringValue);
    }
    if (active.deal.company_id) {
      wonArrByCompany.set(
        active.deal.company_id,
        combine(wonArrByCompany.get(active.deal.company_id) ?? empty, active.recurringValue),
      );
    } else {
      activeArr = combine(activeArr, active.recurringValue);
    }
  }

  // Second pass for open deals now that customerCompanyIds is populated
  for (const d of input.deals) {
    if (d.status !== 'open') continue;
    const val = recurringAmount(d);
    const isRenewal = isRenewalDeal(d);
    const isExpansion = EXPANSION_HINT_RE.test(d.title) || EXPANSION_HINT_RE.test(d.stage_slug);

    if (isRenewal) {
      openRenewals += 1;
      renewalPipeline = combine(renewalPipeline, val);
      if (d.company_id) {
        const existing = openRenewalDealByCompany.get(d.company_id);
        const pipeline = combine(existing?.pipeline ?? empty, val);
        const date = parseIsoDateOnly(d.close_date);
        const days = date ? daysBetweenUtc(todayUtc, date) : Infinity;
        const dueDay = Math.abs(days) <= 90 ? days : Infinity;
        const selected = !existing || dueDay < existing.dueDay || (dueDay === existing.dueDay && d.id < existing.deal.id)
          ? { deal: d, dueDay } : existing;
        openRenewalDealByCompany.set(d.company_id, { ...selected, pipeline, multiple: Boolean(existing) });
      }
    } else if (isExpansion || (d.company_id && customerCompanyIds.has(d.company_id))) {
      openExpansions += 1;
      expansionPipeline = combine(expansionPipeline, val);
    }
  }

  const upcoming: UpcomingRenewalItem[] = [];
  const seenKeys = new Set<string>();

  for (const c of input.companies) {
    const companyArr = combine(amount(Number(c.arr_cents ?? 0), c.currency), wonArrByCompany.get(c.id) ?? empty, 'max');
    activeArr = combine(activeArr, companyArr);

    const open = openRenewalDealByCompany.get(c.id);
    const openRenewal = open?.deal;
    const latestWon = latestWonDealByCompany.get(c.id) ?? null;
    const cf = c.custom_fields ?? {};

    const companyDate = parseIsoDateOnly(cf.renewal_date ?? cf.contract_renewal_date ?? cf.next_renewal_date);
    let renewalDate = companyDate ?? parseIsoDateOnly(openRenewal?.close_date);

    if (!renewalDate && latestWon) {
      const wonDate = parseIsoDateOnly(latestWon.close_date) ?? parseIsoDateOnly(latestWon.updated_at);
      if (wonDate) {
        renewalDate = addOneYear(wonDate);
      }
    }

    if (!renewalDate) continue;
    const daysUntil = daysBetweenUtc(todayUtc, renewalDate);
    if (daysUntil > 90 || daysUntil < -90) continue;

    let arrValue = companyArr;
    if (companyArr.cents === 0) {
      if (!companyDate && (!open || !Number.isFinite(open.dueDay) || open.pipeline.cents === 0)) continue;
      if (!open || (open.multiple && !Number.isFinite(open.dueDay))) {
        arrValue = { cents: null, currency: null, reason: 'Ambiguous renewal amount' };
      } else {
        arrValue = open.pipeline.cents === null ? open.pipeline : recurringAmount(open.deal);
      }
    }

    const window: UpcomingRenewalItem['window'] =
      daysUntil < 0 ? 'overdue' : daysUntil <= 30 ? '30d' : daysUntil <= 60 ? '60d' : '90d';

    const riskReasons: string[] = [];
    if (daysUntil < 0) riskReasons.push(`Renewal date passed ${Math.abs(daysUntil)}d ago`);
    if (!openRenewal && daysUntil <= 45) riskReasons.push('No open renewal opportunity');
    const updatedAt = parseIsoDateOnly(c.updated_at);
    if (updatedAt && daysBetweenUtc(updatedAt, todayUtc) >= 30) {
      riskReasons.push(`No account updates in ${daysBetweenUtc(updatedAt, todayUtc)}d`);
    }
    if (riskReasons.length === 0) {
      riskReasons.push(openRenewal ? `Active renewal deal in ${openRenewal.stage_slug}` : 'Upcoming 90-day renewal window');
    }

    const riskLevel: UpcomingRenewalItem['risk_level'] =
      daysUntil < 0 || (!openRenewal && daysUntil <= 30)
        ? 'high'
        : !openRenewal || daysUntil <= 45
          ? 'medium'
          : 'low';

    seenKeys.add(`company:${c.id}`);
    upcoming.push({
      company_id: c.id,
      company_name: c.name,
      deal_id: openRenewal?.id ?? latestWon?.id ?? null,
      deal_title: openRenewal?.title ?? latestWon?.title ?? null,
      primary_person_id: openRenewal?.primary_person_id ?? latestWon?.primary_person_id ?? null,
      owner_id: openRenewal?.owner_id ?? c.owner_id ?? latestWon?.owner_id ?? null,
      arr_cents: arrValue.cents,
      currency: arrValue.currency,
      renewal_date: formatDateOnly(renewalDate),
      days_until_renewal: daysUntil,
      window,
      risk_level: riskLevel,
      risk_reasons: riskReasons,
      has_open_renewal_deal: Boolean(openRenewal),
    });
  }

  // Include standalone open renewal deals not linked to a company row already captured
  for (const d of input.deals) {
    if (d.status !== 'open') continue;
    const isRenewal = isRenewalDeal(d);
    if (!isRenewal) continue;
    if (d.company_id && seenKeys.has(`company:${d.company_id}`)) continue;
    const closeDate = parseIsoDateOnly(d.close_date);
    if (!closeDate) continue;
    const daysUntil = daysBetweenUtc(todayUtc, closeDate);
    if (daysUntil > 90 || daysUntil < -90) continue;
    const arrValue = recurringAmount(d);
    if (arrValue.cents === 0) continue;
    const comp = d.company_id ? companyById.get(d.company_id) : null;
    const window: UpcomingRenewalItem['window'] =
      daysUntil < 0 ? 'overdue' : daysUntil <= 30 ? '30d' : daysUntil <= 60 ? '60d' : '90d';
    upcoming.push({
      company_id: d.company_id ?? null,
      company_name: comp?.name ?? d.title,
      deal_id: d.id,
      deal_title: d.title,
      primary_person_id: d.primary_person_id ?? null,
      owner_id: d.owner_id ?? comp?.owner_id ?? null,
      arr_cents: arrValue.cents,
      currency: arrValue.currency,
      renewal_date: formatDateOnly(closeDate),
      days_until_renewal: daysUntil,
      window,
      risk_level: daysUntil < 0 ? 'high' : daysUntil <= 30 ? 'medium' : 'low',
      risk_reasons: [daysUntil < 0 ? `Renewal deal overdue by ${Math.abs(daysUntil)}d` : `Open renewal in ${d.stage_slug}`],
      has_open_renewal_deal: true,
    });
  }

  upcoming.sort((a, b) => a.days_until_renewal - b.days_until_renewal ||
    (a.currency ?? '').localeCompare(b.currency ?? '') || (b.arr_cents ?? 0) - (a.arr_cents ?? 0) ||
    (a.deal_id ?? a.company_id ?? '').localeCompare(b.deal_id ?? b.company_id ?? ''));

  const counts = {
    open_renewals: openRenewals,
    open_expansions: openExpansions,
    overdue: upcoming.filter((u) => u.window === 'overdue').length,
    next_30d: upcoming.filter((u) => u.window === '30d').length,
    next_60d: upcoming.filter((u) => u.window === '60d').length,
    next_90d: upcoming.filter((u) => u.window === '90d').length,
    total_upcoming: upcoming.length,
  };

  const atRisk = upcoming
    .filter((u) => u.risk_level === 'high' || u.risk_level === 'medium')
    .reduce<Amount>((sum, u) => combine(sum, amount(u.arr_cents, u.currency)), initialTotal);

  // Active ARR already includes won expansions and excludes lost renewals.
  const ndrBase = combine(combine(activeArr, expansionWon, 'subtract'), churnLost);
  const reason = ndrBase.cents === null ? ndrBase.reason : ndrBase.cents <= 0 ? 'No starting amount' : null;
  const ndrBps = activeArr.cents !== null && ndrBase.cents !== null && ndrBase.cents > 0
    ? Math.round(activeArr.cents / ndrBase.cents * 10000) : null;

  return {
    data_source: 'legacy_deal_fallback',
    generated_at: now.toISOString(),
    source_incomplete: incomplete,
    incomplete_reason: incompleteReason,
    active_arr_cents: activeArr.cents,
    active_arr_currency: activeArr.currency,
    net_new_arr_cents: null,
    one_time_won_cents: oneTimeWon.cents,
    one_time_won_currency: oneTimeWon.currency,
    unclassified_won_cents: unclassifiedWon.cents,
    unclassified_won_currency: unclassifiedWon.currency,
    implied_mrr_cents: activeArr.cents === null ? null : Math.round(activeArr.cents / 12),
    implied_mrr_currency: activeArr.currency,
    expansion_pipeline_cents: expansionPipeline.cents,
    expansion_pipeline_currency: expansionPipeline.currency,
    renewal_pipeline_cents: renewalPipeline.cents,
    renewal_pipeline_currency: renewalPipeline.currency,
    at_risk_renewal_arr_cents: atRisk.cents,
    at_risk_renewal_arr_currency: atRisk.currency,
    net_dollar_retention_bps: ndrBps,
    grr_bps: null,
    retention_unavailable_reason: reason,
    customer_count: customerCompanyIds.size,
    counts,
    upcoming_renewals: upcoming.slice(0, 20),
  };
}

export interface UncoveredLegacyRenewalInput {
  companies: readonly RenewalRadarCompanyInput[];
  deals: readonly RenewalRadarDealInput[];
  canonical_active_company_ids?: readonly string[];
  source_incomplete?: boolean;
  nowIso?: string;
}

/**
 * Projects whole-org canonical subscription metrics and deal-side non-recurring/pipeline totals
 * into the `RenewalRadarSummary` contract with `data_source: 'canonical_subscriptions'`, or
 * `'hybrid_canonical_plus_legacy_deals'` when uncovered legacy recurring won deals / companies
 * also contribute during org upgrade. Never double-counts covered deals or sums different
 * ISO-4217 currencies into scalar totals.
 */
export function buildCanonicalRenewalRadarSummary(
  metrics: CanonicalSaasMetricsResult,
  dealTotals: WholeOrgDealRenewalPipelineTotals,
  uncoveredLegacy?: UncoveredLegacyRenewalInput | null,
): RenewalRadarSummary {
  const arrBuckets = metrics.by_currency.filter(
    (b) =>
      b.active_subscriptions > 0 ||
      b.beginning_arr_cents > 0 ||
      b.ending_arr_cents > 0 ||
      b.new_arr_cents > 0 ||
      b.churn_arr_cents > 0,
  );
  const chosenBucket =
    metrics.consolidated ?? (arrBuckets.length === 1 ? arrBuckets[0]! : null);
  const isMultiCurrency = !chosenBucket && arrBuckets.length > 1;

  let activeArrAmount: Amount = chosenBucket
    ? amount(chosenBucket.active_arr_cents, chosenBucket.currency)
    : isMultiCurrency
      ? { cents: null, currency: null, reason: 'Multiple currencies' }
      : empty;
  let impliedMrrAmount: Amount = chosenBucket
    ? amount(chosenBucket.active_mrr_cents, chosenBucket.currency)
    : isMultiCurrency
      ? { cents: null, currency: null, reason: 'Multiple currencies' }
      : empty;
  const netNewArrCents = chosenBucket ? chosenBucket.net_new_arr_cents : isMultiCurrency ? null : 0;
  const ndrBps = chosenBucket ? chosenBucket.ndr_bps : null;
  const grrBps = chosenBucket ? chosenBucket.grr_bps : null;
  const retentionReason = isMultiCurrency
    ? 'Multiple currencies'
    : chosenBucket
      ? chosenBucket.unavailable_reason
      : 'no_starting_cohort';
  let customerCount = chosenBucket
    ? chosenBucket.active_customers
    : arrBuckets.reduce((sum, b) => sum + b.active_customers, 0);

  const renewalBuckets = metrics.upcoming_renewals.by_currency;
  let atRiskAmount: Amount =
    renewalBuckets.length === 0
      ? empty
      : renewalBuckets.length === 1
        ? amount(renewalBuckets[0]!.at_risk_arr_cents, renewalBuckets[0]!.currency)
        : { cents: null, currency: null, reason: 'Multiple currencies' };

  let upcomingItems: UpcomingRenewalItem[] = metrics.upcoming_renewals.items.slice(0, 50).map((item) => ({
    subscription_id: item.subscription_id,
    plan_name: item.plan_name,
    company_id: item.company_id,
    company_name: item.company_name,
    deal_id: item.deal_id,
    deal_title: item.deal_title,
    primary_person_id: item.primary_person_id,
    owner_id: item.owner_id,
    arr_cents: item.arr_cents,
    currency: item.currency,
    renewal_date: item.renewal_date,
    days_until_renewal: item.days_until_renewal,
    window: item.window,
    risk_level: item.risk_level,
    risk_reasons: item.risk_reasons,
    has_open_renewal_deal: item.has_open_renewal_deal,
  }));

  let dataSource: RenewalDataSource = 'canonical_subscriptions';
  let sourceIncomplete = false;
  let incompleteReason: string | null = null;
  let overdueCount = metrics.upcoming_renewals.overdue;
  let next30dCount = metrics.upcoming_renewals.next_30d;
  let next60dCount = metrics.upcoming_renewals.next_60d;
  let next90dCount = metrics.upcoming_renewals.next_90d;
  let totalUpcomingCount = metrics.upcoming_renewals.total_upcoming;

  if (
    uncoveredLegacy &&
    (uncoveredLegacy.companies.length > 0 ||
      uncoveredLegacy.deals.length > 0 ||
      uncoveredLegacy.source_incomplete)
  ) {
    const legacyRadar = computeRenewalRadar({
      companies: uncoveredLegacy.companies,
      deals: uncoveredLegacy.deals,
      source_incomplete: uncoveredLegacy.source_incomplete,
      nowIso: uncoveredLegacy.nowIso ?? metrics.generated_at,
    });
    const legacyContributes =
      legacyRadar.active_arr_cents === null ||
      legacyRadar.active_arr_cents > 0 ||
      legacyRadar.upcoming_renewals.length > 0 ||
      legacyRadar.source_incomplete;

    if (legacyContributes) {
      dataSource = 'hybrid_canonical_plus_legacy_deals';
      sourceIncomplete = legacyRadar.source_incomplete;
      incompleteReason = legacyRadar.incomplete_reason ?? null;

      const legacyArrAmount: Amount =
        legacyRadar.active_arr_cents === null
          ? { cents: null, currency: null, reason: legacyRadar.source_incomplete ? 'Incomplete company or deal data' : 'Multiple currencies' }
          : amount(legacyRadar.active_arr_cents, legacyRadar.active_arr_currency);
      const legacyMrrAmount: Amount =
        legacyRadar.implied_mrr_cents === null
          ? { cents: null, currency: null, reason: legacyRadar.source_incomplete ? 'Incomplete company or deal data' : 'Multiple currencies' }
          : amount(legacyRadar.implied_mrr_cents, legacyRadar.implied_mrr_currency);
      const legacyAtRiskAmount: Amount =
        legacyRadar.at_risk_renewal_arr_cents === null
          ? { cents: null, currency: null, reason: legacyRadar.source_incomplete ? 'Incomplete company or deal data' : 'Multiple currencies' }
          : amount(legacyRadar.at_risk_renewal_arr_cents, legacyRadar.at_risk_renewal_arr_currency);

      activeArrAmount = combine(activeArrAmount, legacyArrAmount);
      impliedMrrAmount = combine(impliedMrrAmount, legacyMrrAmount);
      atRiskAmount = combine(atRiskAmount, legacyAtRiskAmount);

      const canonicalActiveCompanies = new Set(uncoveredLegacy.canonical_active_company_ids ?? []);
      const legacyOnlyCompanyIds = new Set<string>();
      for (const c of uncoveredLegacy.companies) {
        if (!canonicalActiveCompanies.has(c.id)) {
          legacyOnlyCompanyIds.add(c.id);
        }
      }
      for (const d of uncoveredLegacy.deals) {
        if (d.status === 'won' && d.company_id && !canonicalActiveCompanies.has(d.company_id)) {
          legacyOnlyCompanyIds.add(d.company_id);
        }
      }
      customerCount =
        canonicalActiveCompanies.size > 0
          ? canonicalActiveCompanies.size + legacyOnlyCompanyIds.size
          : customerCount + legacyOnlyCompanyIds.size;

      if (legacyRadar.upcoming_renewals.length > 0) {
        const seenUpcoming = new Set<string>();
        for (const item of upcomingItems) {
          if (item.company_id) seenUpcoming.add(`company:${item.company_id}`);
          if (item.deal_id) seenUpcoming.add(`deal:${item.deal_id}`);
        }
        const mergedUpcoming = [...upcomingItems];
        for (const leg of legacyRadar.upcoming_renewals) {
          if (leg.deal_id && seenUpcoming.has(`deal:${leg.deal_id}`)) continue;
          if (!leg.deal_id && leg.company_id && seenUpcoming.has(`company:${leg.company_id}`)) continue;
          mergedUpcoming.push(leg);
        }
        mergedUpcoming.sort(
          (a, b) =>
            a.days_until_renewal - b.days_until_renewal ||
            (a.currency ?? '').localeCompare(b.currency ?? '') ||
            (b.arr_cents ?? 0) - (a.arr_cents ?? 0) ||
            (a.deal_id ?? a.company_id ?? '').localeCompare(b.deal_id ?? b.company_id ?? ''),
        );
        overdueCount = mergedUpcoming.filter((u) => u.window === 'overdue').length;
        next30dCount = mergedUpcoming.filter((u) => u.window === '30d').length;
        next60dCount = mergedUpcoming.filter((u) => u.window === '60d').length;
        next90dCount = mergedUpcoming.filter((u) => u.window === '90d').length;
        totalUpcomingCount = mergedUpcoming.length;
        upcomingItems = mergedUpcoming.slice(0, 50);
      }
    }
  }

  return {
    data_source: dataSource,
    generated_at: metrics.generated_at,
    source_incomplete: sourceIncomplete,
    incomplete_reason: incompleteReason,
    active_arr_cents: activeArrAmount.cents,
    active_arr_currency: activeArrAmount.currency,
    net_new_arr_cents: netNewArrCents,
    one_time_won_cents: dealTotals.one_time_won_cents,
    one_time_won_currency: dealTotals.one_time_won_currency,
    unclassified_won_cents: dealTotals.unclassified_won_cents,
    unclassified_won_currency: dealTotals.unclassified_won_currency,
    implied_mrr_cents: impliedMrrAmount.cents,
    implied_mrr_currency: impliedMrrAmount.currency,
    expansion_pipeline_cents: dealTotals.expansion_pipeline_cents,
    expansion_pipeline_currency: dealTotals.expansion_pipeline_currency,
    renewal_pipeline_cents: dealTotals.renewal_pipeline_cents,
    renewal_pipeline_currency: dealTotals.renewal_pipeline_currency,
    at_risk_renewal_arr_cents: atRiskAmount.cents,
    at_risk_renewal_arr_currency: atRiskAmount.currency,
    net_dollar_retention_bps: ndrBps,
    grr_bps: grrBps,
    retention_unavailable_reason: retentionReason,
    customer_count: customerCount,
    by_currency: metrics.by_currency,
    counts: {
      open_renewals: dealTotals.open_renewals,
      open_expansions: dealTotals.open_expansions,
      overdue: overdueCount,
      next_30d: next30dCount,
      next_60d: next60dCount,
      next_90d: next90dCount,
      total_upcoming: totalUpcomingCount,
    },
    upcoming_renewals: upcomingItems,
  };
}

export function buildRenewalCheckinProposal(item: UpcomingRenewalItem): {
  headline: string;
  rationale: string;
  draftSubject: string;
  draftReplyText: string;
} {
  const arrLabel = item.arr_cents !== null && item.currency
    ? formatCanonicalMoney(item.arr_cents, item.currency, { trimTrailingZeroDecimals: true })
    : null;
  const timing =
    item.days_until_renewal < 0
      ? `${Math.abs(item.days_until_renewal)} days past renewal (${item.renewal_date})`
      : `renews in ${item.days_until_renewal} days (${item.renewal_date})`;

  const headline = `Renewal check-in: ${item.company_name} (${arrLabel ? `${arrLabel} ARR, ` : ''}${timing})`;
  const rationale = `${item.company_name} ${arrLabel ? `has ${arrLabel} ARR and ` : ''}${timing}. ${item.risk_reasons.join(' · ')}. Human approval required before sending renewal outreach.`;
  const draftSubject = `Checking in ahead of ${item.company_name} renewal (${item.renewal_date})`;
  const draftReplyText = `Hi team at ${item.company_name},\n\nWanted to check in ahead of our upcoming renewal date (${item.renewal_date}) to review outcomes from the past term and see if your team needs any scope adjustments or additional seats for the next cycle.\n\nWould a quick 20-minute QBR this week or next work to align on priorities?\n\nBest,\n${item.owner_id ?? 'Your Account Team'}`;

  return {
    headline,
    rationale,
    draftSubject,
    draftReplyText,
  };
}
