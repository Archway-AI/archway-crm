import type { BillingFrequency, PricingEstimatorPackage, QuotePricingLineInput } from '@archwayai/crm-contracts';

import {
  AGENCY_RETAINER_PACKAGES,
  annualDiscount,
  calculateQuotePricing,
  QuotePricingError,
  SAAS_PRICING_PACKAGES,
} from '@archwayai/crm-contracts';
export { SAAS_PRICING_PACKAGES, AGENCY_RETAINER_PACKAGES };

export interface ComputedEstimatorLineItem {
  name: string;
  sku: string;
  quantity: number;
  unit_price_cents: number;
  discount_bps: number;
  billing_interval: BillingFrequency;
  billing_frequency: BillingFrequency;
  line_total_cents: number;
}

export interface ComputedEstimatorResult {
  currency: string;
  billing_cycle: 'monthly' | 'annual';
  annual_discount_pct: number;
  monthly_recurring_cents: number;
  annual_recurring_cents: number;
  annualized_recurring_cents: number;
  one_time_cents: number;
  one_time_total_cents: number;
  initial_due_cents: number;
  contract_term_months: number | null;
  total_contract_value_cents: number;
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
        default_qty: Math.max(0, Math.round(Number.isFinite(Number(r.default_qty ?? 1)) ? Number(r.default_qty ?? 1) : 1)),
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
  opts: { currency?: string } = {},
): ComputedEstimatorResult {
  const pkgMap = new Map(packages.map((p) => [p.id, p]));
  const safeDiscountPct = annualDiscount(annualDiscountPct);
  const discountBps = billingCycle === 'annual' ? safeDiscountPct * 100 : 0;
  const targetCurrency = opts.currency?.trim().toUpperCase() || 'USD';

  const draftItems: QuotePricingLineInput[] = [];

  for (const sel of selections) {
    const pkg = pkgMap.get(sel.package_id);
    if (!pkg) continue;
    const qty = Math.max(1, Math.min(pkg.max_qty, Math.round(sel.quantity)));
    const sku = pkg.id.toUpperCase().slice(0, 32);

    if (pkg.billing_interval === 'one_time') {
      draftItems.push({
        name: pkg.name,
        sku,
        quantity: qty,
        unit_price_cents: pkg.unit_price_cents,
        discount_bps: 0,
        billing_interval: 'one_time',
        billing_frequency: 'one_time',
      });
    } else if (pkg.billing_interval === 'annual') {
      if (billingCycle === 'monthly') {
        if (pkg.unit_price_cents % 12 !== 0) {
          throw new QuotePricingError(
            422,
            'INCOMPATIBLE_BILLING_CYCLE',
            `Package '${pkg.name}' is priced annually (${pkg.unit_price_cents} minor units/yr) and cannot be converted evenly to monthly billing. Select annual billing or configure a price divisible by 12.`,
            {
              package_id: pkg.id,
              package_billing_interval: 'annual',
              selected_billing_cycle: 'monthly',
              unit_price_cents: pkg.unit_price_cents,
            },
          );
        }
        const monthlyUnit = pkg.unit_price_cents / 12;
        draftItems.push({
          name: `${pkg.name} (Monthly)`,
          sku,
          quantity: qty,
          unit_price_cents: monthlyUnit,
          discount_bps: 0,
          billing_interval: 'monthly',
          billing_frequency: 'monthly',
        });
      } else {
        draftItems.push({
          name: pkg.name,
          sku,
          quantity: qty,
          unit_price_cents: pkg.unit_price_cents,
          discount_bps: 0,
          billing_interval: 'annual',
          billing_frequency: 'annual',
        });
      }
    } else if (billingCycle === 'annual') {
      const annualUnit = pkg.unit_price_cents * 12;
      draftItems.push({
        name: `${pkg.name} (Annual)`,
        sku,
        quantity: qty,
        unit_price_cents: annualUnit,
        discount_bps: discountBps,
        billing_interval: 'annual',
        billing_frequency: 'annual',
      });
    } else {
      draftItems.push({
        name: pkg.name,
        sku,
        quantity: qty,
        unit_price_cents: pkg.unit_price_cents,
        discount_bps: 0,
        billing_interval: 'monthly',
        billing_frequency: 'monthly',
      });
    }
  }

  const priced = calculateQuotePricing({
    targetCurrency,
    items: draftItems,
  });

  const lineItems: ComputedEstimatorLineItem[] = priced.line_items.map((li) => ({
    name: li.name,
    sku: li.sku,
    quantity: li.quantity,
    unit_price_cents: li.unit_price_cents,
    discount_bps: li.effective_discount_bps,
    billing_interval: li.billing_interval,
    billing_frequency: li.billing_frequency,
    line_total_cents: li.line_total_cents,
  }));

  const annualizedRecurringCents = priced.annual_recurring_cents + priced.monthly_recurring_cents * 12;

  return {
    currency: priced.currency,
    billing_cycle: billingCycle,
    annual_discount_pct: safeDiscountPct,
    monthly_recurring_cents: priced.monthly_recurring_cents,
    annual_recurring_cents: priced.annual_recurring_cents,
    annualized_recurring_cents: annualizedRecurringCents,
    one_time_cents: priced.one_time_total_cents,
    one_time_total_cents: priced.one_time_total_cents,
    initial_due_cents: priced.initial_due_cents,
    contract_term_months: priced.contract_term_months,
    total_contract_value_cents: priced.total_contract_value_cents,
    quote_total_cents: priced.total_cents,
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
