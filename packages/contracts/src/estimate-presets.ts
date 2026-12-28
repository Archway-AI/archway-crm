import type { PricingEstimatorPackage } from './index.js';

export function annualDiscount(value: unknown): number {
  const parsed = typeof value === 'number' || (typeof value === 'string' && value.trim()) ? Number(value) : NaN;
  return Number.isFinite(parsed) ? Math.max(0, Math.min(40, Math.round(parsed))) : 15;
}

export const SAAS_PRICING_PACKAGES: readonly PricingEstimatorPackage[] = [
  {
    id: 'platform_core',
    name: 'Team workspace',
    description: 'Unlimited records, separate workspaces and branded buyer pages.',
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
    name: 'Team seats',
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
    name: 'Setup and training',
    description: 'Live 1:1 data migration from HubSpot or Salesforce, Slack approval setup, and custom playbooks.',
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
    name: 'Monthly growth support',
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
    name: 'Website and buyer pages',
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
    name: 'Five custom buyer sites',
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
