/**
 * Archway Semantic Layer v3 Extension Group: `crm_revenue`
 * Follows Archway Estate Semantic Layer conventions (`basis: 'business'`, explicit `additiveOver`,
 * merchant/org daily grain, and cross-group relationships into `commerce_core` & `commerce_subscriptions`).
 */

export interface SemanticMeasureSpec {
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly type: 'currency_cents' | 'count' | 'ratio_bps';
  readonly format: { readonly style: 'currency' | 'integer' | 'percent' };
  readonly aggregation: 'sum' | 'latest' | 'ratio';
  readonly rollupStrategy: 'sum' | 'latest' | 'recompute';
  readonly additivity: 'additive' | 'semi-additive' | 'non-additive';
  readonly basis: 'business';
  readonly additiveOver: readonly ('date' | 'pipeline')[];
  readonly sourcePlatforms: readonly string[];
  readonly tags: readonly string[];
  readonly formula: string;
  readonly invertDelta?: boolean;
  readonly relationships: readonly {
    readonly targetGroup: string;
    readonly targetMeasure: string;
    readonly relation: 'drives' | 'decomposes';
  }[];
}

export interface SemanticGroupSpec {
  readonly schema: 'archway.semantic-layer.group.v3';
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly grain: { readonly temporal: 'daily'; readonly entity: 'merchant' };
  readonly tenantKey: 'org_id';
  readonly holdsPlatformClaims: false;
  readonly measures: Record<string, SemanticMeasureSpec>;
}

// A subtotal loses the original currencies. For wider groups, apply the same
// expressions to unarchived deals so a null subtotal cannot disappear in SUM.
const openPipeline = `CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'open') <= 1
    THEN SUM(amount_cents) FILTER (WHERE status = 'open')
  END`;
const weightedPipeline = `CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'open') <= 1
    THEN SUM(ROUND((amount_cents * probability_bps) / 10000.0)) FILTER (WHERE status = 'open')
  END`;
const closedWonRevenue = `CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'won') <= 1
    THEN SUM(amount_cents) FILTER (WHERE status = 'won')
  END`;

export const CRM_REVENUE_GROUP: SemanticGroupSpec = {
  schema: 'archway.semantic-layer.group.v3',
  name: 'crm_revenue',
  displayName: 'B2B CRM Pipeline & Revenue',
  description:
    'First-party B2B CRM pipeline, probability-weighted forecast, win rate, quote acceptance, and booking velocity metrics backed by Postgres 18 and DuckDB.',
  grain: { temporal: 'daily', entity: 'merchant' },
  tenantKey: 'org_id',
  holdsPlatformClaims: false,
  measures: {
    open_pipeline_cents: {
      name: 'open_pipeline_cents',
      displayName: 'Open Pipeline',
      description: 'Point-in-time total open deal value in cents, unavailable across currencies',
      type: 'currency_cents',
      format: { style: 'currency' },
      aggregation: 'latest',
      rollupStrategy: 'recompute',
      additivity: 'non-additive',
      basis: 'business',
      additiveOver: [],
      sourcePlatforms: ['archway_crm'],
      tags: ['revenue', 'acquisition'],
      formula: openPipeline,
      relationships: [
        { targetGroup: 'commerce_core', targetMeasure: 'net_sales', relation: 'drives' },
      ],
    },
    weighted_pipeline_cents: {
      name: 'weighted_pipeline_cents',
      displayName: 'Weighted Forecast',
      description: 'Stage-probability weighted open pipeline in cents, unavailable across currencies',
      type: 'currency_cents',
      format: { style: 'currency' },
      aggregation: 'latest',
      rollupStrategy: 'recompute',
      additivity: 'non-additive',
      basis: 'business',
      additiveOver: [],
      sourcePlatforms: ['archway_crm'],
      tags: ['revenue', 'efficiency'],
      formula: weightedPipeline,
      relationships: [],
    },
    closed_won_revenue_cents: {
      name: 'closed_won_revenue_cents',
      displayName: 'Closed-Won B2B Revenue',
      description: 'Sum of closed-won CRM deal values in cents, unavailable across currencies',
      type: 'currency_cents',
      format: { style: 'currency' },
      aggregation: 'sum',
      rollupStrategy: 'recompute',
      additivity: 'non-additive',
      basis: 'business',
      additiveOver: [],
      sourcePlatforms: ['archway_crm'],
      tags: ['revenue', 'acquisition', 'retention'],
      formula: closedWonRevenue,
      relationships: [
        { targetGroup: 'commerce_core', targetMeasure: 'net_sales', relation: 'drives' },
        { targetGroup: 'commerce_subscriptions', targetMeasure: 'subscription_revenue', relation: 'drives' },
      ],
    },
    deals_created: {
      name: 'deals_created',
      displayName: 'Deals Created',
      description: 'New B2B opportunities created in period',
      type: 'count',
      format: { style: 'integer' },
      aggregation: 'sum',
      rollupStrategy: 'sum',
      additivity: 'additive',
      basis: 'business',
      additiveOver: ['date', 'pipeline'],
      sourcePlatforms: ['archway_crm'],
      tags: ['acquisition'],
      formula: 'SUM(deals_created)',
      relationships: [],
    },
    deals_won: {
      name: 'deals_won',
      displayName: 'Deals Won',
      description: 'B2B opportunities closed won in period',
      type: 'count',
      format: { style: 'integer' },
      aggregation: 'sum',
      rollupStrategy: 'sum',
      additivity: 'additive',
      basis: 'business',
      additiveOver: ['date', 'pipeline'],
      sourcePlatforms: ['archway_crm'],
      tags: ['revenue', 'acquisition'],
      formula: 'SUM(deals_won)',
      relationships: [],
    },
    deals_lost: {
      name: 'deals_lost',
      displayName: 'Deals Lost',
      description: 'B2B opportunities closed lost in period',
      type: 'count',
      format: { style: 'integer' },
      aggregation: 'sum',
      rollupStrategy: 'sum',
      additivity: 'additive',
      basis: 'business',
      additiveOver: ['date', 'pipeline'],
      sourcePlatforms: ['archway_crm'],
      tags: ['signal'],
      formula: 'SUM(deals_lost)',
      invertDelta: true,
      relationships: [],
    },
    win_rate_bps: {
      name: 'win_rate_bps',
      displayName: 'Win Rate',
      description: 'Closed-won deals divided by total closed deals in basis points (0-10000)',
      type: 'ratio_bps',
      format: { style: 'percent' },
      aggregation: 'ratio',
      rollupStrategy: 'recompute',
      additivity: 'non-additive',
      basis: 'business',
      additiveOver: [],
      sourcePlatforms: ['archway_crm'],
      tags: ['efficiency', 'revenue'],
      formula: 'ROUND((SUM(deals_won) * 10000.0) / NULLIF(SUM(deals_won) + SUM(deals_lost), 0))',
      relationships: [],
    },
    quotes_issued: {
      name: 'quotes_issued',
      displayName: 'Quotes Issued',
      description: 'Governed versioned quotes issued to B2B buyers',
      type: 'count',
      format: { style: 'integer' },
      aggregation: 'sum',
      rollupStrategy: 'sum',
      additivity: 'additive',
      basis: 'business',
      additiveOver: ['date'],
      sourcePlatforms: ['archway_crm'],
      tags: ['revenue'],
      formula: 'SUM(quotes_issued)',
      relationships: [],
    },
    quote_acceptance_rate_bps: {
      name: 'quote_acceptance_rate_bps',
      displayName: 'Quote Acceptance Rate',
      description: 'Accepted quotes divided by issued quotes in basis points (0-10000)',
      type: 'ratio_bps',
      format: { style: 'percent' },
      aggregation: 'ratio',
      rollupStrategy: 'recompute',
      additivity: 'non-additive',
      basis: 'business',
      additiveOver: [],
      sourcePlatforms: ['archway_crm'],
      tags: ['efficiency', 'revenue'],
      formula: 'ROUND((SUM(quotes_accepted) * 10000.0) / NULLIF(SUM(quotes_issued), 0))',
      relationships: [],
    },
    bookings_confirmed: {
      name: 'bookings_confirmed',
      displayName: 'Discovery Calls Booked',
      description: 'Confirmed B2B discovery meetings booked via public scheduler links',
      type: 'count',
      format: { style: 'integer' },
      aggregation: 'sum',
      rollupStrategy: 'sum',
      additivity: 'additive',
      basis: 'business',
      additiveOver: ['date'],
      sourcePlatforms: ['archway_crm'],
      tags: ['acquisition'],
      formula: 'SUM(bookings_confirmed)',
      relationships: [],
    },
  },
} as const;

/**
 * DuckDB / Postgres 18 compatible analytical rollup SQL matching `crm_revenue` measure definitions.
 */
export const CRM_DUCKDB_REVENUE_SQL = `
SELECT
  org_id,
  pipeline_slug,
  date_trunc('day', created_at)::date AS metric_date,
  ${openPipeline} AS open_pipeline_cents,
  ${weightedPipeline} AS weighted_pipeline_cents,
  ${closedWonRevenue} AS closed_won_revenue_cents,
  COUNT(*) AS deals_created,
  COUNT(*) FILTER (WHERE status = 'won') AS deals_won,
  COUNT(*) FILTER (WHERE status = 'lost') AS deals_lost
FROM crm_deals
WHERE archived_at IS NULL
GROUP BY 1, 2, 3
`.trim();

export * from './waterfall.js';
