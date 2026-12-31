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
  recurring_arr_cents?: number;
  close_date?: string | null;
  company_id?: string | null;
  primary_person_id?: string | null;
  owner_id?: string | null;
  subscription_contract_id?: string | null;
  custom_fields?: Record<string, unknown> | null;
  updated_at?: string | null;
}

export interface UpcomingRenewalItem {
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

export interface RenewalRadarSummary extends RenewalSourceStatus {
  generated_at: string;
  active_arr_cents: number | null;
  active_arr_currency: string | null;
  implied_mrr_cents: number | null;
  implied_mrr_currency: string | null;
  expansion_pipeline_cents: number | null;
  expansion_pipeline_currency: string | null;
  renewal_pipeline_cents: number | null;
  renewal_pipeline_currency: string | null;
  at_risk_renewal_arr_cents: number | null;
  at_risk_renewal_arr_currency: string | null;
  net_dollar_retention_bps: number | null;
  retention_unavailable_reason: string | null;
  customer_count: number;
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

function recurringAmount(deal: RenewalRadarDealInput): Amount {
  const cents = (deal.recurring_arr_cents ?? 0) > 0 ? Number(deal.recurring_arr_cents) : Number(deal.amount_cents ?? 0);
  return amount(cents, deal.currency);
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

  for (const d of input.deals) {
    const recurringValue = recurringAmount(d);
    const isRenewal =
      Boolean(d.subscription_contract_id) ||
      RENEWAL_HINT_RE.test(d.title) ||
      RENEWAL_HINT_RE.test(d.stage_slug);
    const isExpansion = EXPANSION_HINT_RE.test(d.title) || EXPANSION_HINT_RE.test(d.stage_slug);

    if (d.status === 'won') {
      if (isExpansion) expansionWon = combine(expansionWon, recurringValue);
      if (d.company_id) {
        customerCompanyIds.add(d.company_id);
        wonArrByCompany.set(d.company_id, combine(wonArrByCompany.get(d.company_id) ?? empty, recurringValue));
        const existing = latestWonDealByCompany.get(d.company_id);
        const date = d.close_date ?? d.updated_at ?? '';
        const previousDate = existing?.close_date ?? existing?.updated_at ?? '';
        if (!existing || date > previousDate || (date === previousDate && d.id < existing.id)) {
          latestWonDealByCompany.set(d.company_id, d);
        }
      } else {
        activeArr = combine(activeArr, recurringValue);
      }
    } else if (d.status === 'lost' && isRenewal) {
      churnLost = combine(churnLost, recurringValue);
    }
  }

  // Second pass for open deals now that customerCompanyIds is populated
  for (const d of input.deals) {
    if (d.status !== 'open') continue;
    const val = recurringAmount(d);
    const isRenewal =
      Boolean(d.subscription_contract_id) ||
      RENEWAL_HINT_RE.test(d.title) ||
      RENEWAL_HINT_RE.test(d.stage_slug);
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
    const isRenewal = Boolean(d.subscription_contract_id) || RENEWAL_HINT_RE.test(d.title) || RENEWAL_HINT_RE.test(d.stage_slug);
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
    generated_at: now.toISOString(),
    source_incomplete: incomplete,
    incomplete_reason: incompleteReason,
    active_arr_cents: activeArr.cents,
    active_arr_currency: activeArr.currency,
    implied_mrr_cents: activeArr.cents === null ? null : Math.round(activeArr.cents / 12),
    implied_mrr_currency: activeArr.currency,
    expansion_pipeline_cents: expansionPipeline.cents,
    expansion_pipeline_currency: expansionPipeline.currency,
    renewal_pipeline_cents: renewalPipeline.cents,
    renewal_pipeline_currency: renewalPipeline.currency,
    at_risk_renewal_arr_cents: atRisk.cents,
    at_risk_renewal_arr_currency: atRisk.currency,
    net_dollar_retention_bps: ndrBps,
    retention_unavailable_reason: reason,
    customer_count: customerCompanyIds.size,
    counts,
    upcoming_renewals: upcoming.slice(0, 20),
  };
}

export function buildRenewalCheckinProposal(item: UpcomingRenewalItem): {
  headline: string;
  rationale: string;
  draftSubject: string;
  draftReplyText: string;
} {
  const arrLabel = item.arr_cents !== null && item.currency
    ? new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: item.currency,
        maximumFractionDigits: 0,
      }).format(item.arr_cents / 100)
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
