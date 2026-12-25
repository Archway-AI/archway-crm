import type { PricingEstimatorPackage } from '@archwayai/crm-contracts';

export const SAAS_PRICING_PACKAGES: readonly PricingEstimatorPackage[] = [
  {
    id: 'platform_core',
    name: 'Platform Workspace (Core)',
    description: 'Unlimited records, Postgres 18 FORCE RLS isolation, MCP server, and white-label portals.',
    unit_label: 'workspace',
    unit_price_cents: 99_000,
    billing_interval: 'monthly',
    min_qty: 1,
    max_qty: 10,
    default_qty: 1,
    included_by_default: true,
  },
  {
    id: 'revenue_seats',
    name: 'GTM & Revenue Seats',
    description: 'Full Pipeline, Ask & Act copilot, Deal Rooms, and sequence automation per team member.',
    unit_label: 'seat',
    unit_price_cents: 9_500,
    billing_interval: 'monthly',
    min_qty: 0,
    max_qty: 500,
    default_qty: 10,
    included_by_default: true,
  },
  {
    id: 'onboarding_migration',
    name: 'White-Glove Migration & Collison Setup',
    description: 'Live 1:1 data migration from HubSpot or Salesforce, Slack HITL setup, and custom playbooks.',
    unit_label: 'package',
    unit_price_cents: 350_000,
    billing_interval: 'one_time',
    min_qty: 0,
    max_qty: 1,
    default_qty: 1,
    included_by_default: false,
  },
];

export const AGENCY_RETAINER_PACKAGES: readonly PricingEstimatorPackage[] = [
  {
    id: 'growth_retainer',
    name: 'Monthly Growth & GTM Engineering Retainer',
    description: 'Dedicated GTM engineer, weekly funnel sprints, attribution reporting, and CRM workflows.',
    unit_label: 'month',
    unit_price_cents: 650_000,
    billing_interval: 'monthly',
    min_qty: 1,
    max_qty: 12,
    default_qty: 1,
    included_by_default: true,
  },
  {
    id: 'site_redesign',
    name: 'Conversion Website & Portal Launch',
    description: 'Custom high-speed marketing site wired directly to CRM lead forms, booking, and intent tracking.',
    unit_label: 'project',
    unit_price_cents: 1_200_000,
    billing_interval: 'one_time',
    min_qty: 0,
    max_qty: 5,
    default_qty: 1,
    included_by_default: false,
  },
  {
    id: 'abm_microsites',
    name: '1:1 ABM Microsite & Deal Room Pack',
    description: 'Five tailored prospect microsites with interactive pricing estimators and Mutual Action Plans.',
    unit_label: 'pack',
    unit_price_cents: 250_000,
    billing_interval: 'one_time',
    min_qty: 0,
    max_qty: 10,
    default_qty: 1,
    included_by_default: false,
  },
];

export interface ComputedEstimatorLineItem {
  name: string;
  sku: string;
  quantity: number;
  unit_price_cents: number;
  discount_bps: number;
  billing_interval: 'one_time' | 'monthly' | 'annual';
  line_total_cents: number;
}

export interface ComputedEstimatorResult {
  billing_cycle: 'monthly' | 'annual';
  annual_discount_pct: number;
  monthly_recurring_cents: number;
  annual_recurring_cents: number;
  one_time_cents: number;
  quote_total_cents: number;
  line_items: ComputedEstimatorLineItem[];
}

export function resolveEstimatorPackages(raw: unknown, preset?: string): PricingEstimatorPackage[] {
  if (Array.isArray(raw) && raw.length > 0) {
    const clean: PricingEstimatorPackage[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : '';
      const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim() : '';
      const price = Number(r.unit_price_cents);
      if (!id || !name || !Number.isFinite(price) || price < 0) continue;
      const interval =
        r.billing_interval === 'annual' || r.billing_interval === 'one_time' ? r.billing_interval : 'monthly';
      clean.push({
        id,
        name,
        description: typeof r.description === 'string' ? r.description.trim() : '',
        unit_label: typeof r.unit_label === 'string' && r.unit_label.trim() ? r.unit_label.trim() : 'unit',
        unit_price_cents: Math.round(price),
        billing_interval: interval,
        min_qty: Math.max(0, Math.round(Number(r.min_qty ?? 0) || 0)),
        max_qty: Math.max(1, Math.round(Number(r.max_qty ?? 100) || 100)),
        default_qty: Math.max(0, Math.round(Number(r.default_qty ?? 1) || 1)),
        included_by_default: Boolean(r.included_by_default),
      });
    }
    if (clean.length > 0) return clean;
  }
  return preset === 'agency_retainer' ? [...AGENCY_RETAINER_PACKAGES] : [...SAAS_PRICING_PACKAGES];
}

export function computeEstimatorTotals(
  packages: readonly PricingEstimatorPackage[],
  selections: ReadonlyArray<{ package_id: string; quantity: number }>,
  billingCycle: 'monthly' | 'annual',
  annualDiscountPct = 15,
): ComputedEstimatorResult {
  const pkgMap = new Map(packages.map((p) => [p.id, p]));
  const safeDiscountPct = Math.max(0, Math.min(40, Math.round(annualDiscountPct)));
  const discountBps = billingCycle === 'annual' ? safeDiscountPct * 100 : 0;

  let monthlyRecurringCents = 0;
  let annualRecurringCents = 0;
  let oneTimeCents = 0;
  const lineItems: ComputedEstimatorLineItem[] = [];

  for (const sel of selections) {
    const pkg = pkgMap.get(sel.package_id);
    if (!pkg) continue;
    const qty = Math.max(1, Math.min(pkg.max_qty, Math.round(sel.quantity)));

    if (pkg.billing_interval === 'one_time') {
      const total = qty * pkg.unit_price_cents;
      oneTimeCents += total;
      lineItems.push({
        name: pkg.name,
        sku: pkg.id.toUpperCase().slice(0, 32),
        quantity: qty,
        unit_price_cents: pkg.unit_price_cents,
        discount_bps: 0,
        billing_interval: 'one_time',
        line_total_cents: total,
      });
    } else if (pkg.billing_interval === 'annual') {
      const total = qty * pkg.unit_price_cents;
      annualRecurringCents += total;
      monthlyRecurringCents += Math.round(total / 12);
      lineItems.push({
        name: pkg.name,
        sku: pkg.id.toUpperCase().slice(0, 32),
        quantity: qty,
        unit_price_cents: pkg.unit_price_cents,
        discount_bps: 0,
        billing_interval: 'annual',
        line_total_cents: total,
      });
    } else if (billingCycle === 'annual') {
      const annualUnit = pkg.unit_price_cents * 12;
      const discountedTotal = Math.round(qty * annualUnit * ((10000 - discountBps) / 10000));
      annualRecurringCents += discountedTotal;
      monthlyRecurringCents += Math.round(discountedTotal / 12);
      lineItems.push({
        name: `${pkg.name} (Annual)`,
        sku: pkg.id.toUpperCase().slice(0, 32),
        quantity: qty,
        unit_price_cents: annualUnit,
        discount_bps: discountBps,
        billing_interval: 'annual',
        line_total_cents: discountedTotal,
      });
    } else {
      const monthlyTotal = qty * pkg.unit_price_cents;
      monthlyRecurringCents += monthlyTotal;
      annualRecurringCents += monthlyTotal * 12;
      lineItems.push({
        name: pkg.name,
        sku: pkg.id.toUpperCase().slice(0, 32),
        quantity: qty,
        unit_price_cents: pkg.unit_price_cents,
        discount_bps: 0,
        billing_interval: 'monthly',
        line_total_cents: monthlyTotal,
      });
    }
  }

  const quoteTotalCents =
    billingCycle === 'annual' ? annualRecurringCents + oneTimeCents : monthlyRecurringCents + oneTimeCents;

  return {
    billing_cycle: billingCycle,
    annual_discount_pct: safeDiscountPct,
    monthly_recurring_cents: monthlyRecurringCents,
    annual_recurring_cents: annualRecurringCents,
    one_time_cents: oneTimeCents,
    quote_total_cents: quoteTotalCents,
    line_items: lineItems,
  };
}

export interface ViewedSkippedCallPrepContext {
  viewedPaths: string[];
  skippedPaths: string[];
  stuckSignal: string | null;
  selfReportedSource: string | null;
  gtmTier: string | null;
  latestScore: number | null;
}

/**
 * Extracts Alex Lindahl Viewed vs. Skipped vs. Stuck website behavior and Dark Social self-reported source
 * from account memories so Meeting Prep briefs automatically surface buyer blind spots before every call.
 */
export function extractViewedSkippedCallPrepContext(
  memories: ReadonlyArray<Record<string, unknown>>,
): ViewedSkippedCallPrepContext | null {
  const viewed = new Set<string>();
  const skipped = new Set<string>();
  let stuckSignal: string | null = null;
  let selfReportedSource: string | null = null;
  let gtmTier: string | null = null;
  let latestScore: number | null = null;

  for (const m of memories) {
    const details = (m.details_json ?? m.details ?? {}) as Record<string, unknown>;
    if (!details || typeof details !== 'object') continue;
    if (Array.isArray(details.paths)) {
      for (const p of details.paths) {
        if (typeof p === 'string' && p.trim()) viewed.add(p.trim());
      }
    }
    if (Array.isArray(details.skipped_paths)) {
      for (const p of details.skipped_paths) {
        if (typeof p === 'string' && p.trim()) skipped.add(p.trim());
      }
    }
    if (!stuckSignal && typeof details.stuck_signal === 'string' && details.stuck_signal.trim()) {
      stuckSignal = details.stuck_signal.trim();
    }
    if (!selfReportedSource) {
      const bucket = typeof details.self_reported_bucket === 'string' ? details.self_reported_bucket.trim() : '';
      const raw = typeof details.self_reported_source === 'string' ? details.self_reported_source.trim() : '';
      if (bucket && raw) selfReportedSource = `${bucket} ("${raw.slice(0, 60)}")`;
      else if (bucket || raw) selfReportedSource = bucket || raw;
    }
    if (!gtmTier && typeof details.gtm_tier === 'string' && details.gtm_tier.trim()) {
      gtmTier = details.gtm_tier.trim();
    }
    if (latestScore === null && typeof details.score === 'number') {
      latestScore = details.score;
    }
  }

  for (const v of viewed) {
    skipped.delete(v);
  }

  if (viewed.size === 0 && skipped.size === 0 && !stuckSignal && !selfReportedSource) {
    return null;
  }

  return {
    viewedPaths: Array.from(viewed).slice(0, 6),
    skippedPaths: Array.from(skipped).slice(0, 5),
    stuckSignal,
    selfReportedSource,
    gtmTier,
    latestScore,
  };
}
