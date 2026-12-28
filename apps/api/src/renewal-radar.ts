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
  arr_cents: number;
  renewal_date: string;
  days_until_renewal: number;
  window: 'overdue' | '30d' | '60d' | '90d';
  risk_level: 'high' | 'medium' | 'low';
  risk_reasons: string[];
  has_open_renewal_deal: boolean;
}

export interface RenewalRadarSummary {
  generated_at: string;
  active_arr_cents: number;
  implied_mrr_cents: number;
  expansion_pipeline_cents: number;
  renewal_pipeline_cents: number;
  at_risk_renewal_arr_cents: number;
  net_dollar_retention_bps: number | null;
  retention_unavailable_reason: string | null;
  customer_count: number;
  counts: {
    overdue: number;
    next_30d: number;
    next_60d: number;
    next_90d: number;
    total_upcoming: number;
  };
  upcoming_renewals: UpcomingRenewalItem[];
}

const RENEWAL_HINT_RE = /\b(renew|renewal|retainer|annual|subscription|contract)\b/i;
const EXPANSION_HINT_RE = /\b(expand|expansion|upsell|upgrade|add-?on|seats|tier)\b/i;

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
  nowIso?: string;
}): RenewalRadarSummary {
  const now = input.nowIso ? new Date(input.nowIso) : new Date();
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

  const companyById = new Map<string, RenewalRadarCompanyInput>();
  for (const c of input.companies) {
    companyById.set(c.id, c);
  }

  // Group deals by company so we never double-count ARR and can detect active renewal / expansion motions
  const wonArrByCompany = new Map<string, number>();
  const latestWonDealByCompany = new Map<string, RenewalRadarDealInput>();
  const openRenewalDealByCompany = new Map<string, RenewalRadarDealInput>();
  const customerCompanyIds = new Set<string>();

  let standaloneWonArrCents = 0;
  let expansionPipelineCents = 0;
  let renewalPipelineCents = 0;
  const currencies = new Set<string>();
  let expansionWonCents = 0;
  let churnLostCents = 0;

  for (const c of input.companies) {
    if (c.arr_cents > 0) currencies.add(c.currency?.trim().toUpperCase() ?? '');
    if ((c.arr_cents ?? 0) > 0 || c.lifecycle_stage === 'customer') {
      customerCompanyIds.add(c.id);
    }
  }

  for (const d of input.deals) {
    const recurringValue = (d.recurring_arr_cents ?? 0) > 0 ? Number(d.recurring_arr_cents) : Number(d.amount_cents ?? 0);
    const isRenewal =
      Boolean(d.subscription_contract_id) ||
      RENEWAL_HINT_RE.test(d.title) ||
      RENEWAL_HINT_RE.test(d.stage_slug);
    const isExpansion = EXPANSION_HINT_RE.test(d.title) || EXPANSION_HINT_RE.test(d.stage_slug);

    if (recurringValue > 0 && (d.status === 'won' || (d.status === 'lost' && isRenewal))) {
      currencies.add(d.currency?.trim().toUpperCase() ?? '');
    }
    if (d.status === 'won') {
      if (isExpansion) expansionWonCents += recurringValue;
      if (d.company_id) {
        customerCompanyIds.add(d.company_id);
        wonArrByCompany.set(d.company_id, (wonArrByCompany.get(d.company_id) ?? 0) + recurringValue);
        const existing = latestWonDealByCompany.get(d.company_id);
        if (!existing || String(d.close_date ?? d.updated_at ?? '') > String(existing.close_date ?? existing.updated_at ?? '')) {
          latestWonDealByCompany.set(d.company_id, d);
        }
      } else {
        standaloneWonArrCents += recurringValue;
      }
    } else if (d.status === 'lost' && isRenewal) {
      churnLostCents += recurringValue;
    }
  }

  // Second pass for open deals now that customerCompanyIds is populated
  for (const d of input.deals) {
    if (d.status !== 'open') continue;
    const val = (d.recurring_arr_cents ?? 0) > 0 ? Number(d.recurring_arr_cents) : Number(d.amount_cents ?? 0);
    const isRenewal =
      Boolean(d.subscription_contract_id) ||
      RENEWAL_HINT_RE.test(d.title) ||
      RENEWAL_HINT_RE.test(d.stage_slug);
    const isExpansion = EXPANSION_HINT_RE.test(d.title) || EXPANSION_HINT_RE.test(d.stage_slug);

    if (isRenewal) {
      renewalPipelineCents += val;
      if (d.company_id) {
        const existing = openRenewalDealByCompany.get(d.company_id);
        if (!existing || val > existing.amount_cents) {
          openRenewalDealByCompany.set(d.company_id, d);
        }
      }
    } else if (isExpansion || (d.company_id && customerCompanyIds.has(d.company_id))) {
      expansionPipelineCents += val;
    }
  }

  let activeArrCents = standaloneWonArrCents;
  const upcoming: UpcomingRenewalItem[] = [];
  const seenKeys = new Set<string>();

  for (const c of input.companies) {
    const companyArr = Math.max(Number(c.arr_cents ?? 0), wonArrByCompany.get(c.id) ?? 0);
    if (companyArr > 0) {
      activeArrCents += companyArr;
    }

    const openRenewal = openRenewalDealByCompany.get(c.id) ?? null;
    const latestWon = latestWonDealByCompany.get(c.id) ?? null;
    const cf = c.custom_fields ?? {};

    let renewalDate: Date | null =
      parseIsoDateOnly(cf.renewal_date ?? cf.contract_renewal_date ?? cf.next_renewal_date) ??
      (openRenewal ? parseIsoDateOnly(openRenewal.close_date) : null);

    if (!renewalDate && latestWon) {
      const wonDate = parseIsoDateOnly(latestWon.close_date) ?? parseIsoDateOnly(latestWon.updated_at);
      if (wonDate) {
        renewalDate = addOneYear(wonDate);
      }
    }

    if (!renewalDate) continue;
    const daysUntil = daysBetweenUtc(todayUtc, renewalDate);
    if (daysUntil > 90 || daysUntil < -90) continue;

    const arrValue = companyArr > 0 ? companyArr : openRenewal ? Number(openRenewal.amount_cents ?? 0) : 0;
    if (arrValue <= 0) continue;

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
      arr_cents: arrValue,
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
    const arrValue = (d.recurring_arr_cents ?? 0) > 0 ? Number(d.recurring_arr_cents) : Number(d.amount_cents ?? 0);
    if (arrValue <= 0) continue;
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
      arr_cents: arrValue,
      renewal_date: formatDateOnly(closeDate),
      days_until_renewal: daysUntil,
      window,
      risk_level: daysUntil < 0 ? 'high' : daysUntil <= 30 ? 'medium' : 'low',
      risk_reasons: [daysUntil < 0 ? `Renewal deal overdue by ${Math.abs(daysUntil)}d` : `Open renewal in ${d.stage_slug}`],
      has_open_renewal_deal: true,
    });
  }

  upcoming.sort((a, b) => a.days_until_renewal - b.days_until_renewal || b.arr_cents - a.arr_cents);

  const counts = {
    overdue: upcoming.filter((u) => u.window === 'overdue').length,
    next_30d: upcoming.filter((u) => u.window === '30d').length,
    next_60d: upcoming.filter((u) => u.window === '60d').length,
    next_90d: upcoming.filter((u) => u.window === '90d').length,
    total_upcoming: upcoming.length,
  };

  const atRiskRenewalArrCents = upcoming
    .filter((u) => u.risk_level === 'high' || u.risk_level === 'medium')
    .reduce((sum, u) => sum + u.arr_cents, 0);

  // Active ARR already includes won expansions and excludes lost renewals.
  const ndrBase = activeArrCents - expansionWonCents + churnLostCents;
  const reason = ndrBase <= 0 ? 'No starting amount'
    : currencies.has('') ? 'Currency unavailable'
    : currencies.size > 1 ? 'Multiple currencies' : null;
  const ndrBps = reason ? null : Math.round(activeArrCents / ndrBase * 10000);

  return {
    generated_at: now.toISOString(),
    active_arr_cents: activeArrCents,
    implied_mrr_cents: Math.round(activeArrCents / 12),
    expansion_pipeline_cents: expansionPipelineCents,
    renewal_pipeline_cents: renewalPipelineCents,
    at_risk_renewal_arr_cents: atRiskRenewalArrCents,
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
  const arrLabel = new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 0,
  }).format(item.arr_cents / 100);
  const timing =
    item.days_until_renewal < 0
      ? `${Math.abs(item.days_until_renewal)} days past renewal (${item.renewal_date})`
      : `renews in ${item.days_until_renewal} days (${item.renewal_date})`;

  const headline = `Renewal check-in: ${item.company_name} (${arrLabel} ARR, ${timing})`;
  const rationale = `${item.company_name} has ${arrLabel} ARR and ${timing}. ${item.risk_reasons.join(' · ')}. Human approval required before sending renewal outreach.`;
  const draftSubject = `Checking in ahead of ${item.company_name} renewal (${item.renewal_date})`;
  const draftReplyText = `Hi team at ${item.company_name},\n\nWanted to check in ahead of our upcoming renewal date (${item.renewal_date}) to review outcomes from the past term and see if your team needs any scope adjustments or additional seats for the next cycle.\n\nWould a quick 20-minute QBR this week or next work to align on priorities?\n\nBest,\n${item.owner_id ?? 'Your Account Team'}`;

  return {
    headline,
    rationale,
    draftSubject,
    draftReplyText,
  };
}
