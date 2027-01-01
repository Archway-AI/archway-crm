import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import {
  calculateQuotePricing,
  convertMinorUnitsWithFxMicros,
  formatCanonicalMoney,
  QuotePricingError,
  type QuotePricingMetadata,
} from '@archwayai/crm-contracts';
import { deriveCanonicalForecastCategory } from './deal-stage.js';
import { withOrgReadQuery, withOrgTx } from './pool.js';
import { CrmDomainError, type ActorContext } from './repository.js';

export function verifySignedWebhookSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
  opts: { maxAgeSec?: number; nowSec?: number } = {},
): { ok: true; timestampSec: number } | { ok: false; reason: string } {
  if (!secret || secret.length < 16) {
    return { ok: false, reason: 'Webhook secret is not configured' };
  }
  if (!signatureHeader) {
    return { ok: false, reason: 'Missing x-archway-signature header' };
  }
  const parts = new Map<string, string>();
  for (const segment of signatureHeader.split(',')) {
    const eq = segment.indexOf('=');
    if (eq > 0) {
      parts.set(segment.slice(0, eq).trim(), segment.slice(eq + 1).trim());
    }
  }
  const tRaw = parts.get('t');
  const v1 = parts.get('v1');
  if (!tRaw || !v1 || !/^\d+$/.test(tRaw) || !/^[0-9a-f]{64}$/i.test(v1)) {
    return { ok: false, reason: 'Malformed x-archway-signature header' };
  }
  const ts = Number(tRaw);
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const maxAgeSec = opts.maxAgeSec ?? 300;
  if (Math.abs(nowSec - ts) > maxAgeSec) {
    return { ok: false, reason: 'Webhook signature timestamp outside replay window' };
  }
  const expected = createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(v1.toLowerCase(), 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'Invalid webhook HMAC signature' };
  }
  return { ok: true, timestampSec: ts };
}

function toUtcDateOnly(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 10) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const direct = Date.parse(trimmed);
  if (Number.isFinite(direct)) {
    return new Date(direct).toISOString().slice(0, 10);
  }
  const pgIso = trimmed.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
  const parsedPg = Date.parse(pgIso);
  if (Number.isFinite(parsedPg)) {
    return new Date(parsedPg).toISOString().slice(0, 10);
  }
  return trimmed.slice(0, 10);
}

export interface VolumeTier {
  min_qty: number;
  discount_bps: number;
}

export interface PriceBookEntry {
  sku: string;
  unit_price_cents: number;
  discount_bps?: number;
}

export interface ProductRecord {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  billing_interval: 'one_time' | 'monthly' | 'annual';
  default_unit_price_cents: number;
  currency: string;
  volume_tiers_json: VolumeTier[];
  commerce_variant_id: string | null;
  is_active: boolean;
}

export interface PriceBookRecord {
  id: string;
  slug: string;
  name: string;
  currency: string;
  default_discount_bps: number;
  entries_json: PriceBookEntry[];
  is_default: boolean;
}

export interface PricedQuoteLine {
  sku: string;
  name: string;
  quantity: number;
  source_currency: string;
  target_currency: string;
  source_unit_price_cents: number;
  unit_price_cents: number;
  volume_discount_bps: number;
  book_discount_bps: number;
  extra_discount_bps: number;
  effective_discount_bps: number;
  line_subtotal_cents: number;
  line_discount_cents: number;
  line_total_cents: number;
  billing_interval: string;
}

export function currentFiscalQuarter(now = new Date()): string {
  const year = now.getUTCFullYear();
  const q = Math.floor(now.getUTCMonth() / 3) + 1;
  return `${year}-Q${q}`;
}

export function fiscalQuarterRange(quarter: string): { start: string; end: string } {
  const m = /^(\d{4})-Q([1-4])$/.exec(quarter);
  if (!m) {
    throw new CrmDomainError(422, 'INVALID_QUARTER', `Invalid fiscal quarter '${quarter}' (expected YYYY-Q1..Q4)`);
  }
  const year = Number(m[1]);
  const q = Number(m[2]);
  const startMonth = (q - 1) * 3;
  const startDate = new Date(Date.UTC(year, startMonth, 1));
  const endDate = new Date(Date.UTC(year, startMonth + 3, 0));
  return {
    start: startDate.toISOString().slice(0, 10),
    end: endDate.toISOString().slice(0, 10),
  };
}

/** A pipeline transition owns the outcome. Feedback fields and stale forecast_category must never book revenue. */
export function forecastOutcome(deal: { status: string; forecast_category?: string | null }): 'won' | 'lost' | 'open' {
  if (deal.status === 'lost') return 'lost';
  return deal.status === 'won' ? 'won' : 'open';
}

export type CurrencyConversionResult =
  | { ok: true; convertedCents: number }
  | { ok: false; missingPair: string };

export function convertCurrencyCents(
  amountCents: number,
  fromCurrency: string,
  toCurrency: string,
  fxRatesMicros: Map<string, number>,
): CurrencyConversionResult {
  const from = fromCurrency.toUpperCase();
  const to = toCurrency.toUpperCase();
  if (from === to || amountCents === 0) {
    return { ok: true, convertedCents: Math.trunc(amountCents) };
  }
  const direct = fxRatesMicros.get(`${from}->${to}`);
  if (direct && direct > 0) {
    return {
      ok: true,
      convertedCents: convertMinorUnitsWithFxMicros(amountCents, from, to, direct),
    };
  }
  const inverse = fxRatesMicros.get(`${to}->${from}`);
  if (inverse && inverse > 0) {
    return {
      ok: true,
      convertedCents: convertMinorUnitsWithFxMicros(amountCents, from, to, inverse, { inverse: true }),
    };
  }
  return { ok: false, missingPair: `${from}->${to}` };
}

export function computeCpqQuotePricing(
  items: Array<{ sku: string; quantity: number; extra_discount_bps?: number }>,
  productsBySku: Map<string, ProductRecord>,
  priceBook: PriceBookRecord | null,
  fxRatesMicros: Map<string, number>,
  targetCurrency: string,
): {
  currency: string;
  currency_exponent: 0 | 2 | 3;
  price_book_slug: string | null;
  line_items: PricedQuoteLine[];
  subtotal_cents: number;
  discount_savings_cents: number;
  total_cents: number;
  missing_fx_pairs: string[];
  metadata: QuotePricingMetadata;
} {
  try {
    return calculateQuotePricing({
      targetCurrency,
      items,
      productsBySku,
      priceBook,
      fxRatesMicros,
    });
  } catch (err) {
    if (err instanceof QuotePricingError) {
      throw new CrmDomainError(err.status, err.code, err.message, err.details);
    }
    throw err;
  }
}

export interface PipelineCurrencyAggregate {
  currency: string;
  deal_count: number;
  total_cents: number;
  weighted_cents: number | null;
  max_deal_cents: number | null;
  max_deal_id: string | null;
  max_deal_title: string | null;
  max_deal_stage_slug: string | null;
  max_deal_company_name: string | null;
  hidden_amount_count?: number;
}

export interface PipelineStageCurrencyAggregate {
  pipeline_slug: string;
  stage_slug: string;
  stage_name: string | null;
  currency: string;
  deal_count: number;
  total_cents: number;
  weighted_cents: number | null;
  hidden_amount_count?: number;
}

export interface PipelineTopDealSummary {
  id: string;
  title: string;
  company_id: string | null;
  company_name: string | null;
  pipeline_slug: string;
  stage_slug: string;
  stage_name: string | null;
  status: string;
  amount_cents: number | null;
  currency: string;
  probability_bps: number | null;
  close_date: string | null;
  owner_id: string | null;
  days_in_stage: number;
}

export interface PipelineSummaryCompleteness {
  authoritative: boolean;
  truncated: boolean;
  total_records: number;
  sampled_records: number;
  reason?: string | null;
}

export interface AuthoritativePipelineSummary {
  totalMatchingDeals: number;
  openDealCount: number;
  wonDealCount: number;
  lostDealCount: number;
  byCurrency: PipelineCurrencyAggregate[];
  byStageByCurrency: PipelineStageCurrencyAggregate[];
  topDeals: PipelineTopDealSummary[];
  completeness: PipelineSummaryCompleteness;
  filters: {
    row_scope: 'all' | 'team' | 'owned';
    pipeline_slug: string | null;
    status: 'open' | 'won' | 'lost' | 'all';
  };
  amount_hidden?: boolean;
  weighted_hidden?: boolean;
}

export interface AuthoritativePipelineSummaryOptions {
  rowScope?: 'all' | 'team' | 'owned';
  actorId?: string;
  teamIds?: readonly string[];
  pipelineSlug?: string | null;
  status?: 'open' | 'won' | 'lost' | 'all';
  sampledRecords?: number;
  hideAmounts?: boolean;
  hideWeighted?: boolean;
}

function normalizePipelineCurrency(raw: unknown): string {
  if (typeof raw !== 'string') return 'USD';
  const cleaned = raw.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(cleaned) ? cleaned : 'USD';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function visibilityScopeParams(
  ctx: ActorContext,
  opts: { actorId?: string; teamIds?: readonly string[] } = {},
): { isAdmin: boolean; actorId: string; uuidTeamIds: string[] } {
  const isAdmin = ctx.role === 'admin';
  const actorId = opts.actorId ?? ctx.actorId ?? '';
  const uuidTeamIds = (opts.teamIds ?? ctx.teamIds ?? []).filter((id) => UUID_RE.test(id));
  return { isAdmin, actorId, uuidTeamIds };
}

function toFiniteNumberOrNull(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

export function computePipelineSummaryFromDeals(
  deals: ReadonlyArray<Record<string, unknown>>,
  opts: {
    rowScope?: 'all' | 'team' | 'owned';
    pipelineSlug?: string | null;
    status?: 'open' | 'won' | 'lost' | 'all';
    nextCursor?: unknown;
    truncated?: boolean;
    sampledRecords?: number;
    hideAmounts?: boolean;
    hideWeighted?: boolean;
  } = {},
): AuthoritativePipelineSummary {
  const rowScope = opts.rowScope ?? 'all';
  const pipelineSlug = opts.pipelineSlug?.trim() || null;
  const statusFilter = opts.status ?? 'open';
  const hideAmounts = Boolean(opts.hideAmounts);
  const hideWeighted = Boolean(opts.hideWeighted || hideAmounts);
  const hasNextCursor =
    opts.nextCursor !== undefined &&
    opts.nextCursor !== null &&
    (typeof opts.nextCursor !== 'string' || opts.nextCursor.trim() !== '');
  const truncated = Boolean(opts.truncated || hasNextCursor);

  let openDealCount = 0;
  let wonDealCount = 0;
  let lostDealCount = 0;

  const scoped = deals.filter((d) => {
    if (d.archived_at) return false;
    if (pipelineSlug && String(d.pipeline_slug ?? 'sales') !== pipelineSlug) return false;
    const st = String(d.status ?? 'open') || 'open';
    if (st === 'won') wonDealCount += 1;
    else if (st === 'lost') lostDealCount += 1;
    else openDealCount += 1;
    return true;
  });

  const filtered = scoped.filter((d) => {
    const st = String(d.status ?? 'open') || 'open';
    return statusFilter === 'all' || st === statusFilter;
  });

  const currencyMap = new Map<string, PipelineCurrencyAggregate>();
  const stageCurrencyMap = new Map<string, PipelineStageCurrencyAggregate>();
  let anyAmountHidden = hideAmounts;
  let anyWeightedHidden = hideWeighted;

  for (const d of filtered) {
    const currency = normalizePipelineCurrency(d.currency);
    const pSlug = String(d.pipeline_slug ?? 'sales') || 'sales';
    const stageSlug = String(d.stage_slug ?? 'unspecified') || 'unspecified';
    const stageName = typeof d.stage_name === 'string' && d.stage_name.trim() ? d.stage_name.trim() : null;
    const rawAmount = hideAmounts ? null : toFiniteNumberOrNull(d.amount_cents);
    const rawProb = hideWeighted ? null : toFiniteNumberOrNull(d.probability_bps);
    if (rawAmount === null) anyAmountHidden = true;
    if (rawAmount === null || rawProb === null) anyWeightedHidden = true;
    const weighted =
      rawAmount !== null && !hideWeighted ? Math.round((rawAmount * (rawProb ?? 0)) / 10000) : null;

    let curAgg = currencyMap.get(currency);
    if (!curAgg) {
      curAgg = {
        currency,
        deal_count: 0,
        total_cents: 0,
        weighted_cents: hideWeighted ? null : 0,
        max_deal_cents: null,
        max_deal_id: null,
        max_deal_title: null,
        max_deal_stage_slug: null,
        max_deal_company_name: null,
        hidden_amount_count: 0,
      };
      currencyMap.set(currency, curAgg);
    }
    curAgg.deal_count += 1;
    if (rawAmount === null) {
      curAgg.hidden_amount_count = (curAgg.hidden_amount_count ?? 0) + 1;
    } else {
      curAgg.total_cents += rawAmount;
      if (weighted !== null && curAgg.weighted_cents !== null) {
        curAgg.weighted_cents += weighted;
      }
      const dealId = typeof d.id === 'string' ? d.id : '';
      if (
        curAgg.max_deal_cents === null ||
        rawAmount > curAgg.max_deal_cents ||
        (rawAmount === curAgg.max_deal_cents && dealId && (!curAgg.max_deal_id || dealId < curAgg.max_deal_id))
      ) {
        curAgg.max_deal_cents = rawAmount;
        curAgg.max_deal_id = dealId || null;
        curAgg.max_deal_title = typeof d.title === 'string' && d.title.trim() ? d.title.trim() : null;
        curAgg.max_deal_stage_slug = stageSlug;
        curAgg.max_deal_company_name =
          typeof d.company_name === 'string' && d.company_name.trim() ? d.company_name.trim() : null;
      }
    }

    const stageKey = `${pSlug}\u0000${stageSlug}\u0000${currency}`;
    let stAgg = stageCurrencyMap.get(stageKey);
    if (!stAgg) {
      stAgg = {
        pipeline_slug: pSlug,
        stage_slug: stageSlug,
        stage_name: stageName,
        currency,
        deal_count: 0,
        total_cents: 0,
        weighted_cents: hideWeighted ? null : 0,
        hidden_amount_count: 0,
      };
      stageCurrencyMap.set(stageKey, stAgg);
    } else if (!stAgg.stage_name && stageName) {
      stAgg.stage_name = stageName;
    }
    stAgg.deal_count += 1;
    if (rawAmount === null) {
      stAgg.hidden_amount_count = (stAgg.hidden_amount_count ?? 0) + 1;
    } else {
      stAgg.total_cents += rawAmount;
      if (weighted !== null && stAgg.weighted_cents !== null) {
        stAgg.weighted_cents += weighted;
      }
    }
  }

  const byCurrency = [...currencyMap.values()].sort(
    (a, b) => b.total_cents - a.total_cents || a.currency.localeCompare(b.currency),
  );
  const byStageByCurrency = [...stageCurrencyMap.values()].sort(
    (a, b) => a.stage_slug.localeCompare(b.stage_slug) || a.currency.localeCompare(b.currency),
  );

  const topDeals: PipelineTopDealSummary[] = [...filtered]
    .sort((a, b) => {
      const av = hideAmounts ? -1 : (toFiniteNumberOrNull(a.amount_cents) ?? -1);
      const bv = hideAmounts ? -1 : (toFiniteNumberOrNull(b.amount_cents) ?? -1);
      return bv - av || String(a.id ?? '').localeCompare(String(b.id ?? ''));
    })
    .slice(0, 10)
    .map((d) => ({
      id: String(d.id ?? ''),
      title: typeof d.title === 'string' && d.title.trim() ? d.title.trim() : 'Untitled deal',
      company_id: typeof d.company_id === 'string' ? d.company_id : null,
      company_name: typeof d.company_name === 'string' && d.company_name.trim() ? d.company_name.trim() : null,
      pipeline_slug: String(d.pipeline_slug ?? 'sales') || 'sales',
      stage_slug: String(d.stage_slug ?? 'unspecified') || 'unspecified',
      stage_name: typeof d.stage_name === 'string' && d.stage_name.trim() ? d.stage_name.trim() : null,
      status: String(d.status ?? 'open') || 'open',
      amount_cents: hideAmounts ? null : toFiniteNumberOrNull(d.amount_cents),
      currency: normalizePipelineCurrency(d.currency),
      probability_bps: hideWeighted ? null : toFiniteNumberOrNull(d.probability_bps),
      close_date: typeof d.close_date === 'string' && d.close_date.trim() ? d.close_date.trim().slice(0, 10) : null,
      owner_id: typeof d.owner_id === 'string' && d.owner_id.trim() ? d.owner_id.trim() : null,
      days_in_stage: Math.max(0, Math.floor(toFiniteNumberOrNull(d.days_in_stage) ?? 0)),
    }))
    .filter((d) => Boolean(d.id));

  return {
    totalMatchingDeals: filtered.length,
    openDealCount,
    wonDealCount,
    lostDealCount,
    byCurrency,
    byStageByCurrency,
    topDeals,
    completeness: {
      authoritative: !truncated,
      truncated,
      total_records: filtered.length,
      sampled_records: opts.sampledRecords ?? filtered.length,
      reason: truncated
        ? 'Pipeline totals are incomplete because deal retrieval was truncated to the first page without an authoritative database aggregate.'
        : null,
    },
    filters: {
      row_scope: rowScope,
      pipeline_slug: pipelineSlug,
      status: statusFilter,
    },
    ...(anyAmountHidden ? { amount_hidden: true } : {}),
    ...(anyWeightedHidden && !anyAmountHidden ? { weighted_hidden: true } : {}),
  };
}

export class CrmRevenueRepository {
  constructor(private readonly pool: Pool) {}

  async getAuthoritativePipelineSummary(
    ctx: ActorContext,
    opts: AuthoritativePipelineSummaryOptions = {},
  ): Promise<AuthoritativePipelineSummary | null> {
    const rowScope = opts.rowScope ?? 'all';
    const { isAdmin, actorId, uuidTeamIds } = visibilityScopeParams(ctx, {
      actorId: opts.actorId,
      teamIds: opts.teamIds,
    });
    const allowedOwners =
      rowScope === 'team'
        ? Array.from(new Set([actorId, ...(opts.teamIds ?? ctx.teamIds ?? [])].filter(Boolean)))
        : rowScope === 'owned'
          ? [actorId].filter(Boolean)
          : [];
    const pipelineSlug = opts.pipelineSlug?.trim() || null;
    const statusFilter = opts.status ?? 'open';
    const hideAmounts = Boolean(opts.hideAmounts);
    const hideWeighted = Boolean(opts.hideWeighted || hideAmounts);

    const res = await withOrgReadQuery<{
      payload?: {
        total_matching_deals: string | number;
        open_deal_count: string | number;
        won_deal_count: string | number;
        lost_deal_count: string | number;
        by_currency: Array<{
          currency: string;
          deal_count: string | number;
          total_cents: string | number;
          weighted_cents: string | number;
          max_deal_cents: string | number | null;
          max_deal_id: string | null;
          max_deal_title: string | null;
          max_deal_stage_slug: string | null;
          max_deal_company_name: string | null;
        }>;
        by_stage_by_currency: Array<{
          pipeline_slug: string;
          stage_slug: string;
          stage_name: string | null;
          currency: string;
          deal_count: string | number;
          total_cents: string | number;
          weighted_cents: string | number;
        }>;
        top_deals: Array<{
          id: string;
          title: string;
          company_id: string | null;
          company_name: string | null;
          pipeline_slug: string;
          stage_slug: string;
          stage_name: string | null;
          status: string;
          amount_cents: string | number;
          currency: string;
          probability_bps: string | number;
          close_date: string | null;
          owner_id: string | null;
          days_in_stage: string | number;
        }>;
      };
    }>(
      this.pool,
      ctx.orgId,
      `WITH scoped AS (
         SELECT
           d.id,
           d.title,
           d.pipeline_slug,
           d.stage_slug,
           d.status,
           COALESCE(d.amount_cents, 0)::bigint AS amount_cents,
           UPPER(COALESCE(NULLIF(BTRIM(d.currency), ''), 'USD')) AS currency,
           COALESCE(d.probability_bps, 0)::integer AS probability_bps,
           d.close_date::text AS close_date,
           d.owner_id,
           d.company_id,
           c.name AS company_name,
           st.name AS stage_name,
           GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - COALESCE(d.stage_entered_at, d.created_at, now()))) / 86400.0))::integer AS days_in_stage,
           ROUND((COALESCE(d.amount_cents, 0)::numeric * COALESCE(d.probability_bps, 0)::numeric) / 10000.0)::bigint AS weighted_cents
         FROM public.crm_deals d
         LEFT JOIN public.crm_companies c ON c.id = d.company_id AND c.archived_at IS NULL
         LEFT JOIN public.crm_pipelines p ON p.slug = d.pipeline_slug AND p.archived_at IS NULL
         LEFT JOIN public.crm_pipeline_stages st ON st.pipeline_id = p.id AND st.slug = d.stage_slug
         WHERE d.archived_at IS NULL
           AND ($4::text IS NULL OR d.pipeline_slug = $4)
           AND (
             $6::boolean
             OR d.visibility_scope = 'org'
             OR ($2::text <> '' AND d.owner_id = $2::text)
             OR (d.visibility_scope = 'team' AND cardinality($7::uuid[]) > 0 AND d.team_id = ANY($7::uuid[]))
           )
           AND (
             $1 = 'all'
             OR (
               d.owner_id IS NOT NULL
               AND d.owner_id <> ''
               AND (
                 ($1 = 'owned' AND d.owner_id = $2)
                 OR ($1 = 'team' AND (d.owner_id = $2 OR d.owner_id = ANY($3::text[])))
               )
             )
           )
       ),
       filtered AS (
         SELECT * FROM scoped
         WHERE ($5 = 'all' OR status = $5)
       ),
       ranked_by_currency AS (
         SELECT
           currency,
           id,
           title,
           stage_slug,
           company_name,
           amount_cents,
           ROW_NUMBER() OVER (PARTITION BY currency ORDER BY amount_cents DESC NULLS LAST, id ASC) AS rn
         FROM filtered
       ),
       by_currency AS (
         SELECT
           f.currency,
           COUNT(*)::bigint AS deal_count,
           COALESCE(SUM(f.amount_cents), 0)::bigint AS total_cents,
           COALESCE(SUM(f.weighted_cents), 0)::bigint AS weighted_cents,
           MAX(f.amount_cents)::bigint AS max_deal_cents,
           top.id::text AS max_deal_id,
           top.title AS max_deal_title,
           top.stage_slug AS max_deal_stage_slug,
           top.company_name AS max_deal_company_name
         FROM filtered f
         LEFT JOIN ranked_by_currency top ON top.currency = f.currency AND top.rn = 1
         GROUP BY f.currency, top.id, top.title, top.stage_slug, top.company_name
       ),
       by_stage_currency AS (
         SELECT
           pipeline_slug,
           stage_slug,
           MAX(stage_name) AS stage_name,
           currency,
           COUNT(*)::bigint AS deal_count,
           COALESCE(SUM(amount_cents), 0)::bigint AS total_cents,
           COALESCE(SUM(weighted_cents), 0)::bigint AS weighted_cents
         FROM filtered
         GROUP BY pipeline_slug, stage_slug, currency
       ),
       top_deals AS (
         SELECT *
         FROM filtered
         ORDER BY amount_cents DESC NULLS LAST, id ASC
         LIMIT 10
       )
       SELECT jsonb_build_object(
         'total_matching_deals', (SELECT COUNT(*)::bigint FROM filtered),
         'open_deal_count', (SELECT COUNT(*)::bigint FROM scoped WHERE status = 'open'),
         'won_deal_count', (SELECT COUNT(*)::bigint FROM scoped WHERE status = 'won'),
         'lost_deal_count', (SELECT COUNT(*)::bigint FROM scoped WHERE status = 'lost'),
         'by_currency', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'currency', currency,
             'deal_count', deal_count,
             'total_cents', total_cents,
             'weighted_cents', weighted_cents,
             'max_deal_cents', max_deal_cents,
             'max_deal_id', max_deal_id,
             'max_deal_title', max_deal_title,
             'max_deal_stage_slug', max_deal_stage_slug,
             'max_deal_company_name', max_deal_company_name
           ) ORDER BY total_cents DESC, currency ASC)
           FROM by_currency
         ), '[]'::jsonb),
         'by_stage_by_currency', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'pipeline_slug', pipeline_slug,
             'stage_slug', stage_slug,
             'stage_name', stage_name,
             'currency', currency,
             'deal_count', deal_count,
             'total_cents', total_cents,
             'weighted_cents', weighted_cents
           ) ORDER BY stage_slug ASC, currency ASC)
           FROM by_stage_currency
         ), '[]'::jsonb),
         'top_deals', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'id', id,
             'title', title,
             'company_id', company_id,
             'company_name', company_name,
             'pipeline_slug', pipeline_slug,
             'stage_slug', stage_slug,
             'stage_name', stage_name,
             'status', status,
             'amount_cents', amount_cents,
             'currency', currency,
             'probability_bps', probability_bps,
             'close_date', close_date,
             'owner_id', owner_id,
             'days_in_stage', days_in_stage
           ) ORDER BY amount_cents DESC NULLS LAST, id ASC)
           FROM top_deals
         ), '[]'::jsonb)
       ) AS payload`,
      [rowScope, actorId, allowedOwners, pipelineSlug, statusFilter, isAdmin, uuidTeamIds],
    );

    const payload = res.rows[0]?.payload;
    if (!payload) return null;

    const totalMatchingDeals = Number(payload.total_matching_deals ?? 0);
    const byCurrency: PipelineCurrencyAggregate[] = (payload.by_currency ?? []).map((row) => {
      const count = Number(row.deal_count ?? 0);
      return {
        currency: normalizePipelineCurrency(row.currency),
        deal_count: count,
        total_cents: hideAmounts ? 0 : Number(row.total_cents ?? 0),
        weighted_cents: hideWeighted ? null : Number(row.weighted_cents ?? 0),
        max_deal_cents: hideAmounts || row.max_deal_cents === null ? null : Number(row.max_deal_cents),
        max_deal_id: row.max_deal_id ?? null,
        max_deal_title: row.max_deal_title ?? null,
        max_deal_stage_slug: row.max_deal_stage_slug ?? null,
        max_deal_company_name: row.max_deal_company_name ?? null,
        ...(hideAmounts ? { hidden_amount_count: count } : {}),
      };
    });

    const byStageByCurrency: PipelineStageCurrencyAggregate[] = (payload.by_stage_by_currency ?? []).map((row) => {
      const count = Number(row.deal_count ?? 0);
      return {
        pipeline_slug: String(row.pipeline_slug ?? 'sales'),
        stage_slug: String(row.stage_slug ?? 'unspecified'),
        stage_name: row.stage_name ?? null,
        currency: normalizePipelineCurrency(row.currency),
        deal_count: count,
        total_cents: hideAmounts ? 0 : Number(row.total_cents ?? 0),
        weighted_cents: hideWeighted ? null : Number(row.weighted_cents ?? 0),
        ...(hideAmounts ? { hidden_amount_count: count } : {}),
      };
    });

    const topDeals: PipelineTopDealSummary[] = (payload.top_deals ?? []).map((d) => ({
      id: String(d.id),
      title: String(d.title ?? 'Untitled deal'),
      company_id: d.company_id ?? null,
      company_name: d.company_name ?? null,
      pipeline_slug: String(d.pipeline_slug ?? 'sales'),
      stage_slug: String(d.stage_slug ?? 'unspecified'),
      stage_name: d.stage_name ?? null,
      status: String(d.status ?? 'open'),
      amount_cents: hideAmounts ? null : Number(d.amount_cents ?? 0),
      currency: normalizePipelineCurrency(d.currency),
      probability_bps: hideWeighted ? null : Number(d.probability_bps ?? 0),
      close_date: d.close_date ?? null,
      owner_id: d.owner_id ?? null,
      days_in_stage: Number(d.days_in_stage ?? 0),
    }));

    return {
      totalMatchingDeals,
      openDealCount: Number(payload.open_deal_count ?? 0),
      wonDealCount: Number(payload.won_deal_count ?? 0),
      lostDealCount: Number(payload.lost_deal_count ?? 0),
      byCurrency,
      byStageByCurrency,
      topDeals,
      completeness: {
        authoritative: true,
        truncated: false,
        total_records: totalMatchingDeals,
        sampled_records: opts.sampledRecords ?? Math.min(totalMatchingDeals, 40),
        reason: null,
      },
      filters: {
        row_scope: rowScope,
        pipeline_slug: pipelineSlug,
        status: statusFilter,
      },
      ...(hideAmounts ? { amount_hidden: true } : {}),
      ...(hideWeighted && !hideAmounts ? { weighted_hidden: true } : {}),
    };
  }

  private async loadFxMap(orgId: string): Promise<Map<string, number>> {
    const res = await withOrgReadQuery<{ from_currency: string; to_currency: string; rate_micros: string | number }>(
      this.pool,
      orgId,
      `SELECT from_currency, to_currency, rate_micros FROM public.crm_fx_rates`,
    );
    const map = new Map<string, number>();
    for (const r of res.rows) {
      map.set(`${r.from_currency.toUpperCase()}->${r.to_currency.toUpperCase()}`, Number(r.rate_micros));
    }
    return map;
  }

  async upsertRepQuota(
    ctx: ActorContext,
    input: {
      fiscal_quarter: string;
      owner_id: string;
      team_id?: string;
      quota_cents: number;
      currency?: string;
      manager_commit_override_cents?: number | null;
      override_note?: string;
    },
  ): Promise<Record<string, unknown>> {
    fiscalQuarterRange(input.fiscal_quarter);
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(
        `INSERT INTO public.crm_rep_quotas
          (org_id, fiscal_quarter, owner_id, team_id, quota_cents, currency,
           manager_commit_override_cents, override_note, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (org_id, fiscal_quarter, owner_id)
         DO UPDATE SET
           team_id = COALESCE(EXCLUDED.team_id, public.crm_rep_quotas.team_id),
           quota_cents = EXCLUDED.quota_cents,
           currency = EXCLUDED.currency,
           manager_commit_override_cents = EXCLUDED.manager_commit_override_cents,
           override_note = EXCLUDED.override_note,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
         RETURNING *`,
        [
          ctx.orgId,
          input.fiscal_quarter,
          input.owner_id,
          input.team_id ?? null,
          input.quota_cents,
          (input.currency ?? 'USD').toUpperCase(),
          input.manager_commit_override_cents ?? null,
          input.override_note ?? null,
          ctx.actorId,
        ],
      );
      const row = res.rows[0]!;
      await client.query(
        `INSERT INTO public.crm_audit_events
          (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
         VALUES ($1, 'rep_quota', $2, 'upsert', $3, $4, $5, $6::jsonb)`,
        [ctx.orgId, String(row.id), ctx.sourceKind, ctx.actorKind, ctx.actorId, JSON.stringify(input)],
      );
      return {
        ...row,
        quota_cents: Number(row.quota_cents),
        manager_commit_override_cents:
          row.manager_commit_override_cents !== null ? Number(row.manager_commit_override_cents) : null,
      };
    });
  }

  async getQuarterlyForecast(
    ctx: ActorContext,
    opts: { quarter?: string; currency?: string; pipelineSlug?: string } = {},
  ): Promise<Record<string, unknown>> {
    const quarter = opts.quarter ?? currentFiscalQuarter();
    const baseCurrency = (opts.currency ?? 'USD').toUpperCase();
    const pipelineSlug = opts.pipelineSlug?.trim() || null;
    const range = fiscalQuarterRange(quarter);
    const isCurrentQuarter = quarter === currentFiscalQuarter();
    const { isAdmin, actorId, uuidTeamIds } = visibilityScopeParams(ctx);

    const snapRes = await withOrgReadQuery<{
      payload: {
        fx: Array<{ from_currency: string; to_currency: string; rate_micros: string | number }>;
        deals: Array<{
          id: string;
          title: string;
          owner_id: string | null;
          status: string;
          stage_slug: string;
          forecast_category: string;
          amount_cents: string | number;
          probability_bps: string | number;
          currency: string;
          close_date: string | null;
          won_at: string | null;
          updated_at: string;
        }>;
        quotas: Array<{
          id: string;
          owner_id: string;
          quota_cents: string | number;
          currency: string;
          manager_commit_override_cents: string | number | null;
          override_note: string | null;
        }>;
      };
    }>(
      this.pool,
      ctx.orgId,
      `SELECT jsonb_build_object(
         'fx', COALESCE((SELECT jsonb_agg(jsonb_build_object('from_currency', from_currency, 'to_currency', to_currency, 'rate_micros', rate_micros)) FROM public.crm_fx_rates), '[]'::jsonb),
         'deals', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'id', id, 'title', title, 'owner_id', owner_id, 'status', status, 'stage_slug', stage_slug,
             'forecast_category', forecast_category, 'amount_cents', amount_cents, 'probability_bps', probability_bps,
             'currency', currency,
             'close_date', close_date::text,
             'won_at', CASE WHEN won_at IS NOT NULL THEN to_char(won_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') ELSE NULL END,
             'updated_at', updated_at::text
           ))
           FROM public.crm_deals
           WHERE archived_at IS NULL
             AND ($2::text IS NULL OR pipeline_slug = $2)
             AND (
               $3::boolean
               OR visibility_scope = 'org'
               OR ($4::text <> '' AND owner_id = $4::text)
               OR (visibility_scope = 'team' AND cardinality($5::uuid[]) > 0 AND team_id = ANY($5::uuid[]))
             )
         ), '[]'::jsonb),
         'quotas', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'id', id, 'owner_id', owner_id, 'quota_cents', quota_cents, 'currency', currency,
             'manager_commit_override_cents', manager_commit_override_cents, 'override_note', override_note
           ))
           FROM public.crm_rep_quotas
           WHERE fiscal_quarter = $1
         ), '[]'::jsonb)
       ) AS payload`,
      [quarter, pipelineSlug, isAdmin, actorId, uuidTeamIds],
    );
    const snap = snapRes.rows[0]!.payload;
    const fxMap = new Map<string, number>();
    for (const r of snap.fx ?? []) {
      fxMap.set(`${r.from_currency.toUpperCase()}->${r.to_currency.toUpperCase()}`, Number(r.rate_micros));
    }
    const deals = snap.deals ?? [];
    const quotas = snap.quotas ?? [];

    const missingFxPairs = new Set<string>();
    const closedWonByCurrency = new Map<string, { currency: string; total_cents: number; deal_count: number }>();
    const totals = {
      closed_won_cents: 0,
      unattributed_won_cents: 0,
      commit_cents: 0,
      best_case_cents: 0,
      pipeline_cents: 0,
      weighted_pipeline_cents: 0,
      omitted_cents: 0,
      quota_cents: 0,
      manager_commit_cents: 0,
    };

    type RepAgg = {
      owner_id: string;
      quota_cents: number;
      closed_won_cents: number;
      commit_cents: number;
      best_case_cents: number;
      pipeline_cents: number;
      weighted_pipeline_cents: number;
      manager_commit_override_cents: number | null;
      override_note: string | null;
      deal_count: number;
    };

    const reps = new Map<string, RepAgg>();
    const ensureRep = (ownerId: string): RepAgg => {
      let r = reps.get(ownerId);
      if (!r) {
        r = {
          owner_id: ownerId,
          quota_cents: 0,
          closed_won_cents: 0,
          commit_cents: 0,
          best_case_cents: 0,
          pipeline_cents: 0,
          weighted_pipeline_cents: 0,
          manager_commit_override_cents: null,
          override_note: null,
          deal_count: 0,
        };
        reps.set(ownerId, r);
      }
      return r;
    };

    for (const q of quotas) {
      const rep = ensureRep(q.owner_id);
      const qFx = convertCurrencyCents(Number(q.quota_cents), q.currency, baseCurrency, fxMap);
      if (!qFx.ok) {
        missingFxPairs.add(qFx.missingPair);
      } else {
        rep.quota_cents = qFx.convertedCents;
      }
      if (q.manager_commit_override_cents !== null) {
        const ovFx = convertCurrencyCents(Number(q.manager_commit_override_cents), q.currency, baseCurrency, fxMap);
        if (!ovFx.ok) {
          missingFxPairs.add(ovFx.missingPair);
        } else {
          rep.manager_commit_override_cents = ovFx.convertedCents;
        }
      }
      rep.override_note = q.override_note;
    }

    for (const deal of deals) {
      const outcome = forecastOutcome(deal);
      if (outcome === 'lost') continue;

      if (outcome === 'won') {
        const wonDate = toUtcDateOnly(deal.won_at) ?? toUtcDateOnly(deal.close_date);
        if (!wonDate) {
          const fxUnattr = convertCurrencyCents(
            Number(deal.amount_cents ?? 0),
            deal.currency ?? 'USD',
            baseCurrency,
            fxMap,
          );
          if (!fxUnattr.ok) {
            missingFxPairs.add(fxUnattr.missingPair);
          } else {
            totals.unattributed_won_cents += fxUnattr.convertedCents;
          }
          continue;
        }
        if (wonDate < range.start || wonDate > range.end) continue;
        const wonCur = normalizePipelineCurrency(deal.currency);
        const existingCur = closedWonByCurrency.get(wonCur) ?? { currency: wonCur, total_cents: 0, deal_count: 0 };
        existingCur.total_cents += Number(deal.amount_cents ?? 0);
        existingCur.deal_count += 1;
        closedWonByCurrency.set(wonCur, existingCur);
      } else {
        const effDate =
          typeof deal.close_date === 'string' && deal.close_date.trim().length >= 10
            ? deal.close_date.trim().slice(0, 10)
            : null;
        const inQuarter = effDate ? effDate >= range.start && effDate <= range.end : isCurrentQuarter;
        if (!inQuarter) continue;
      }

      const fx = convertCurrencyCents(Number(deal.amount_cents ?? 0), deal.currency ?? 'USD', baseCurrency, fxMap);
      if (!fx.ok) {
        missingFxPairs.add(fx.missingPair);
        continue;
      }
      const amt = fx.convertedCents;
      const probBps = Number(deal.probability_bps ?? 0);
      const weighted = Math.round((amt * probBps) / 10000);
      const rep = ensureRep(deal.owner_id ?? 'unassigned');
      rep.deal_count += 1;

      if (outcome === 'won') {
        totals.closed_won_cents += amt;
        rep.closed_won_cents += amt;
      } else {
        const cat = deriveCanonicalForecastCategory('open', probBps, deal.forecast_category);
        if (cat === 'omitted') {
          totals.omitted_cents += amt;
        } else if (cat === 'commit') {
          totals.commit_cents += amt;
          rep.commit_cents += amt;
          totals.weighted_pipeline_cents += weighted;
          rep.weighted_pipeline_cents += weighted;
        } else if (cat === 'best_case') {
          totals.best_case_cents += amt;
          rep.best_case_cents += amt;
          totals.weighted_pipeline_cents += weighted;
          rep.weighted_pipeline_cents += weighted;
        } else {
          totals.pipeline_cents += amt;
          rep.pipeline_cents += amt;
          totals.weighted_pipeline_cents += weighted;
          rep.weighted_pipeline_cents += weighted;
        }
      }
    }

    const repList = Array.from(reps.values())
      .map((r) => {
        const effectiveCommit = r.manager_commit_override_cents ?? r.closed_won_cents + r.commit_cents;
        totals.quota_cents += r.quota_cents;
        totals.manager_commit_cents += effectiveCommit;
        const attainmentBps = r.quota_cents > 0 ? Math.round((r.closed_won_cents * 10000) / r.quota_cents) : null;
        const commitAttainmentBps = r.quota_cents > 0 ? Math.round((effectiveCommit * 10000) / r.quota_cents) : null;
        return {
          ...r,
          effective_commit_cents: effectiveCommit,
          attainment_bps: attainmentBps,
          commit_attainment_bps: commitAttainmentBps,
        };
      })
      .sort((a, b) => b.effective_commit_cents - a.effective_commit_cents);

    return {
      fiscal_quarter: quarter,
      ...(pipelineSlug ? { pipeline_slug: pipelineSlug } : {}),
      date_range: range,
      currency: baseCurrency,
      totals: {
        ...totals,
        attainment_bps: totals.quota_cents > 0 ? Math.round((totals.closed_won_cents * 10000) / totals.quota_cents) : null,
        commit_attainment_bps:
          totals.quota_cents > 0 ? Math.round((totals.manager_commit_cents * 10000) / totals.quota_cents) : null,
      },
      reps: repList,
      closed_won_by_currency: Array.from(closedWonByCurrency.values()).sort((a, b) =>
        a.currency.localeCompare(b.currency),
      ),
      unattributedWonCents: totals.unattributed_won_cents,
      missing_fx_pairs: Array.from(missingFxPairs),
    };
  }

  async recordAttributionTouch(
    ctx: ActorContext,
    input: {
      deal_id: string;
      person_id?: string;
      channel: string;
      campaign_slug?: string;
      utm_source?: string;
      utm_medium?: string;
      utm_campaign?: string;
      weight_bps?: number;
      touched_at?: string;
    },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(
        `INSERT INTO public.crm_deal_attribution_touches
          (org_id, deal_id, person_id, channel, campaign_slug, utm_source, utm_medium, utm_campaign, weight_bps, touched_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10::timestamptz, now()))
         RETURNING *`,
        [
          ctx.orgId,
          input.deal_id,
          input.person_id ?? null,
          input.channel,
          input.campaign_slug ?? null,
          input.utm_source ?? null,
          input.utm_medium ?? null,
          input.utm_campaign ?? null,
          input.weight_bps ?? 10000,
          input.touched_at ?? null,
        ],
      );
      return res.rows[0]!;
    });
  }

  async getMultiTouchAttribution(
    ctx: ActorContext,
    opts: { currency?: string } = {},
  ): Promise<Record<string, unknown>> {
    const baseCurrency = (opts.currency ?? 'USD').toUpperCase();
    const attrRes = await withOrgReadQuery<{
      payload: {
        fx: Array<{ from_currency: string; to_currency: string; rate_micros: string | number }>;
        rows: Array<{
          deal_id: string;
          status: string;
          amount_cents: string | number;
          currency: string;
          channel: string;
          campaign_slug: string | null;
          weight_bps: number;
        }>;
      };
    }>(
      this.pool,
      ctx.orgId,
      `SELECT jsonb_build_object(
         'fx', COALESCE((SELECT jsonb_agg(jsonb_build_object('from_currency', from_currency, 'to_currency', to_currency, 'rate_micros', rate_micros)) FROM public.crm_fx_rates), '[]'::jsonb),
         'rows', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'deal_id', t.deal_id, 'status', d.status, 'amount_cents', d.amount_cents,
             'currency', d.currency, 'channel', t.channel, 'campaign_slug', t.campaign_slug,
             'weight_bps', t.weight_bps
           ))
           FROM public.crm_deal_attribution_touches t
           JOIN public.crm_deals d ON d.id = t.deal_id AND d.archived_at IS NULL
         ), '[]'::jsonb)
       ) AS payload`,
    );
    const attrPayload = attrRes.rows[0]!.payload;
    const fxMap = new Map<string, number>();
    for (const r of attrPayload.fx ?? []) {
      fxMap.set(`${r.from_currency.toUpperCase()}->${r.to_currency.toUpperCase()}`, Number(r.rate_micros));
    }
    const rows = attrPayload.rows ?? [];

    const byDeal = new Map<string, typeof rows>();
    for (const r of rows) {
      const list = byDeal.get(r.deal_id) ?? [];
      list.push(r);
      byDeal.set(r.deal_id, list);
    }

    type Bucket = {
      key: string;
      channel: string;
      campaign_slug: string | null;
      touch_count: number;
      deal_ids: Set<string>;
      closed_won_credit_cents: number;
      open_pipeline_credit_cents: number;
    };
    const channelMap = new Map<string, Bucket>();
    const campaignMap = new Map<string, Bucket>();

    for (const [, touches] of byDeal) {
      const first = touches[0]!;
      const weights = touches.map((t) => Math.max(1, Number(t.weight_bps ?? 10000)));
      const totalWeight = BigInt(weights.reduce((s, w) => s + w, 0));
      const fx = convertCurrencyCents(Number(first.amount_cents ?? 0), first.currency ?? 'USD', baseCurrency, fxMap);
      if (!fx.ok) continue;
      const amtBig = BigInt(fx.convertedCents);

      const parts = weights.map((w, idx) => {
        const num = amtBig * BigInt(w);
        return { idx, floor: Number(num / totalWeight), rem: num % totalWeight };
      });
      let leftover = fx.convertedCents - parts.reduce((s, p) => s + p.floor, 0);
      const byRem = [...parts].sort((a, b) => (b.rem > a.rem ? 1 : b.rem < a.rem ? -1 : a.idx - b.idx));
      for (let i = 0; i < leftover && i < byRem.length; i += 1) {
        byRem[i]!.floor += 1;
      }

      for (let idx = 0; idx < touches.length; idx += 1) {
        const t = touches[idx]!;
        const share = parts[idx]!.floor;

        const addTo = (map: Map<string, Bucket>, key: string, campaignSlug: string | null) => {
          let b = map.get(key);
          if (!b) {
            b = {
              key,
              channel: t.channel,
              campaign_slug: campaignSlug,
              touch_count: 0,
              deal_ids: new Set(),
              closed_won_credit_cents: 0,
              open_pipeline_credit_cents: 0,
            };
            map.set(key, b);
          }
          b.touch_count += 1;
          b.deal_ids.add(t.deal_id);
          if (first.status === 'won') b.closed_won_credit_cents += share;
          else if (first.status === 'open') b.open_pipeline_credit_cents += share;
        };

        addTo(channelMap, t.channel, null);
        if (t.campaign_slug) {
          addTo(campaignMap, `${t.channel}:${t.campaign_slug}`, t.campaign_slug);
        }
      }
    }

    const toArray = (map: Map<string, Bucket>) =>
      Array.from(map.values())
        .map((b) => ({
          channel: b.channel,
          campaign_slug: b.campaign_slug,
          touch_count: b.touch_count,
          deal_count: b.deal_ids.size,
          closed_won_credit_cents: b.closed_won_credit_cents,
          open_pipeline_credit_cents: b.open_pipeline_credit_cents,
        }))
        .sort((a, b) => b.closed_won_credit_cents + b.open_pipeline_credit_cents - (a.closed_won_credit_cents + a.open_pipeline_credit_cents));

    return {
      currency: baseCurrency,
      by_channel: toArray(channelMap),
      by_campaign: toArray(campaignMap),
    };
  }

  async createProduct(
    ctx: ActorContext,
    input: {
      sku: string;
      name: string;
      description?: string;
      billing_interval?: 'one_time' | 'monthly' | 'annual';
      default_unit_price_cents: number;
      currency?: string;
      volume_tiers?: VolumeTier[];
      commerce_variant_id?: string;
    },
  ): Promise<ProductRecord> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(
        `INSERT INTO public.crm_products
          (org_id, sku, name, description, billing_interval, default_unit_price_cents,
           currency, volume_tiers_json, commerce_variant_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
         ON CONFLICT (org_id, sku)
         DO UPDATE SET
           name = EXCLUDED.name,
           description = EXCLUDED.description,
           billing_interval = EXCLUDED.billing_interval,
           default_unit_price_cents = EXCLUDED.default_unit_price_cents,
           currency = EXCLUDED.currency,
           volume_tiers_json = EXCLUDED.volume_tiers_json,
           commerce_variant_id = EXCLUDED.commerce_variant_id,
           updated_at = now()
         RETURNING *`,
        [
          ctx.orgId,
          input.sku,
          input.name,
          input.description ?? null,
          input.billing_interval ?? 'one_time',
          input.default_unit_price_cents,
          (input.currency ?? 'USD').toUpperCase(),
          JSON.stringify(input.volume_tiers ?? []),
          input.commerce_variant_id ?? null,
        ],
      );
      const r = res.rows[0]!;
      return {
        ...r,
        default_unit_price_cents: Number(r.default_unit_price_cents),
      } as ProductRecord;
    });
  }

  async listProducts(ctx: ActorContext): Promise<ProductRecord[]> {
    const res = await withOrgReadQuery(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_products WHERE is_active = true ORDER BY sku ASC`,
    );
    return res.rows.map((r) => ({
      ...r,
      default_unit_price_cents: Number(r.default_unit_price_cents),
    })) as ProductRecord[];
  }

  async createPriceBook(
    ctx: ActorContext,
    input: {
      slug: string;
      name: string;
      currency?: string;
      default_discount_bps?: number;
      entries?: PriceBookEntry[];
      is_default?: boolean;
    },
  ): Promise<PriceBookRecord> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      if (input.is_default) {
        await client.query(`UPDATE public.crm_price_books SET is_default = false WHERE is_default = true`);
      }
      const res = await client.query(
        `INSERT INTO public.crm_price_books
          (org_id, slug, name, currency, default_discount_bps, entries_json, is_default)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
         ON CONFLICT (org_id, slug) DO NOTHING
         RETURNING *`,
        [
          ctx.orgId,
          input.slug,
          input.name,
          (input.currency ?? 'USD').toUpperCase(),
          input.default_discount_bps ?? 0,
          JSON.stringify(input.entries ?? []),
          Boolean(input.is_default),
        ],
      );
      const r = res.rows[0];
      if (!r) {
        throw new CrmDomainError(409, 'PRICE_BOOK_EXISTS', 'This short name is already in use. Choose a different one.');
      }
      return {
        ...r,
        default_discount_bps: Number(r.default_discount_bps),
      } as PriceBookRecord;
    });
  }

  async listPriceBooks(ctx: ActorContext): Promise<PriceBookRecord[]> {
    const res = await withOrgReadQuery(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_price_books ORDER BY is_default DESC, name ASC`,
    );
    return res.rows.map((r) => ({
      ...r,
      default_discount_bps: Number(r.default_discount_bps),
    })) as PriceBookRecord[];
  }

  async upsertFxRate(
    ctx: ActorContext,
    input: { from_currency: string; to_currency: string; rate_micros: number; as_of_date?: string },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(
        `INSERT INTO public.crm_fx_rates (org_id, from_currency, to_currency, rate_micros, as_of_date)
         VALUES ($1, $2, $3, $4, COALESCE($5::date, CURRENT_DATE))
         ON CONFLICT (org_id, from_currency, to_currency)
         DO UPDATE SET
           rate_micros = EXCLUDED.rate_micros,
           as_of_date = EXCLUDED.as_of_date,
           updated_at = now()
         RETURNING *`,
        [
          ctx.orgId,
          input.from_currency.toUpperCase(),
          input.to_currency.toUpperCase(),
          input.rate_micros,
          input.as_of_date ?? null,
        ],
      );
      return { ...res.rows[0]!, rate_micros: Number(res.rows[0]!.rate_micros) };
    });
  }

  async listFxRates(ctx: ActorContext): Promise<Array<Record<string, unknown>>> {
    const res = await withOrgReadQuery(
      this.pool,
      ctx.orgId,
      `SELECT id, from_currency, to_currency, rate_micros, as_of_date::text, updated_at
       FROM public.crm_fx_rates
       ORDER BY from_currency ASC, to_currency ASC`,
    );
    return res.rows.map((r) => ({ ...r, rate_micros: Number(r.rate_micros) }));
  }

  /**
   * 1-RTT single-connection bootstrap for `/v1/catalog/bootstrap` returning products,
   * price books, FX rates, and active calendars in one JSONB query.
   */
  async getCatalogBootstrap(ctx: ActorContext): Promise<{
    products: ProductRecord[];
    price_books: PriceBookRecord[];
    fx_rates: Array<Record<string, unknown>>;
    calendars: Array<Record<string, unknown>>;
  }> {
    const res = await withOrgReadQuery<{
      payload: {
        products: Array<Record<string, unknown>>;
        price_books: Array<Record<string, unknown>>;
        fx_rates: Array<Record<string, unknown>>;
        calendars: Array<Record<string, unknown>>;
      };
    }>(
      this.pool,
      ctx.orgId,
      `SELECT jsonb_build_object(
         'products', COALESCE((
           SELECT jsonb_agg(row_to_json(p) ORDER BY p.sku ASC)
           FROM (SELECT * FROM public.crm_products WHERE is_active = true ORDER BY sku ASC) p
         ), '[]'::jsonb),
         'price_books', COALESCE((
           SELECT jsonb_agg(row_to_json(pb) ORDER BY pb.is_default DESC, pb.name ASC)
           FROM (SELECT * FROM public.crm_price_books ORDER BY is_default DESC, name ASC) pb
         ), '[]'::jsonb),
         'fx_rates', COALESCE((
           SELECT jsonb_agg(row_to_json(fx) ORDER BY fx.from_currency ASC, fx.to_currency ASC)
           FROM (
             SELECT id, from_currency, to_currency, rate_micros, as_of_date::text AS as_of_date, updated_at
             FROM public.crm_fx_rates
             ORDER BY from_currency ASC, to_currency ASC
           ) fx
         ), '[]'::jsonb),
         'calendars', COALESCE((
           SELECT jsonb_agg(row_to_json(cal) ORDER BY cal.updated_at DESC)
           FROM (SELECT * FROM public.crm_calendar_connections ORDER BY updated_at DESC) cal
         ), '[]'::jsonb)
       ) AS payload`,
    );
    const p = res.rows[0]?.payload;
    return {
      products: (p?.products ?? []).map((r) => ({
        ...r,
        default_unit_price_cents: Number(r.default_unit_price_cents),
      })) as ProductRecord[],
      price_books: (p?.price_books ?? []).map((r) => ({
        ...r,
        default_discount_bps: Number(r.default_discount_bps),
      })) as PriceBookRecord[],
      fx_rates: (p?.fx_rates ?? []).map((r) => ({ ...r, rate_micros: Number(r.rate_micros) })),
      calendars: p?.calendars ?? [],
    };
  }

  async previewQuotePricing(
    ctx: ActorContext,
    input: {
      price_book_slug?: string;
      target_currency?: string;
      items: Array<{ sku: string; quantity: number; extra_discount_bps?: number }>;
    },
  ): Promise<ReturnType<typeof computeCpqQuotePricing>> {
    const [products, priceBooks, fxMap] = await Promise.all([
      this.listProducts(ctx),
      this.listPriceBooks(ctx),
      this.loadFxMap(ctx.orgId),
    ]);
    const productsBySku = new Map(products.map((p) => [p.sku, p]));
    let selectedBook: PriceBookRecord | null = null;
    if (input.price_book_slug) {
      selectedBook = priceBooks.find((pb) => pb.slug === input.price_book_slug) ?? null;
      if (!selectedBook) {
        throw new CrmDomainError(404, 'PRICE_BOOK_NOT_FOUND', `Price book '${input.price_book_slug}' not found`);
      }
    } else {
      selectedBook = priceBooks.find((pb) => pb.is_default) ?? null;
    }
    const targetCurrency = (input.target_currency ?? selectedBook?.currency ?? 'USD').toUpperCase();
    return computeCpqQuotePricing(input.items, productsBySku, selectedBook, fxMap, targetCurrency);
  }

  async recordPublicQuoteCheckout(
    orgId: string,
    tokenSha256: string,
    input: { payer_email: string; payment_method: 'ach' | 'card' | 'wire_po' | 'commerce_checkout'; po_number?: string },
  ): Promise<
    | {
        quote: Record<string, unknown>;
        dealId: string;
        paymentReference: string;
        paymentStatus: 'pending';
        alreadyProcessed: false;
      }
    | {
        quote: Record<string, unknown>;
        dealId: string;
        paymentReference: string;
        paymentStatus: string;
        alreadyProcessed: true;
      }
  > {
    return withOrgTx(this.pool, orgId, async (client) => {
      const tokRes = await client.query<{ id: string; target_record_id: string | null }>(
        `SELECT id, target_record_id
         FROM public.crm_portal_tokens
         WHERE token_sha256 = $1
           AND kind = 'quote_room'
           AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > now())`,
        [tokenSha256],
      );
      if (tokRes.rowCount === 0 || !tokRes.rows[0]!.target_record_id) {
        throw new CrmDomainError(401, 'INVALID_PORTAL_TOKEN', 'Quote portal link is expired or invalid');
      }
      const portalId = tokRes.rows[0]!.id;
      const quoteId = tokRes.rows[0]!.target_record_id;
      const qRes = await client.query<{
        id: string;
        deal_id: string;
        title: string;
        status: string;
        total_cents: string | number;
        currency: string;
        payment_status: string;
        payment_reference: string | null;
      }>(
        `SELECT id, deal_id, title, status, total_cents, currency, payment_status, payment_reference
         FROM public.crm_quotes
         WHERE id = $1
         FOR UPDATE`,
        [quoteId],
      );
      if (qRes.rowCount === 0) {
        throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', 'Quote not found');
      }
      const quote = qRes.rows[0]!;
      if (quote.status !== 'accepted') {
        throw new CrmDomainError(409, 'QUOTE_NOT_ACCEPTED', 'Quote must be accepted and e-signed before payment checkout');
      }
      if (quote.payment_status !== 'unpaid') {
        return {
          quote: { ...quote, total_cents: Number(quote.total_cents) },
          dealId: quote.deal_id,
          paymentReference: quote.payment_reference ?? 'existing_settlement',
          paymentStatus: quote.payment_status,
          alreadyProcessed: true,
        };
      }
      const paymentStatus = 'pending';
      const paymentReference = input.po_number
        ? `PO:${input.po_number}`
        : `intent_${input.payment_method}_${randomBytes(6).toString('hex')}`;
      const checkoutUrl = `https://commerce.archwayai.com/checkout/intent/${encodeURIComponent(paymentReference)}`;
      const portalActorId = `portal_quote_room:${portalId.slice(0, 8)}`;

      const upd = await client.query(
        `UPDATE public.crm_quotes
         SET payment_status = $2,
             payment_reference = $3,
             payment_checkout_url = $4,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [quoteId, paymentStatus, paymentReference, checkoutUrl],
      );

      await client.query(
        `INSERT INTO public.crm_activities
          (org_id, object_slug, record_id, kind, summary, body_text, actor_kind, actor_id, visibility_level)
         VALUES ($1, 'deal', $2, 'note', $3, $4, 'flow', $5, 'workspace')`,
        [
          orgId,
          quote.deal_id,
          `Quote settlement initiated (${input.payment_method}, pending verification) · ${paymentReference}`,
          `Payer email (buyer-supplied): ${input.payer_email} · Amount: ${formatCanonicalMoney(Number(quote.total_cents), quote.currency, { symbol: false, includeCode: true })}`,
          portalActorId,
        ],
      );

      await client.query(
        `INSERT INTO public.crm_audit_events
          (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
         VALUES ($1, 'quote', $2, 'payment_checkout_initiated', 'ui', 'flow', $3, $4::jsonb)`,
        [
          orgId,
          quoteId,
          portalActorId,
          JSON.stringify({
            payment_status: paymentStatus,
            payment_method: input.payment_method,
            payment_reference: paymentReference,
            payer_email: input.payer_email,
            total_cents: Number(quote.total_cents),
          }),
        ],
      );

      return {
        quote: { ...upd.rows[0]!, total_cents: Number(upd.rows[0]!.total_cents) },
        dealId: quote.deal_id,
        paymentReference,
        paymentStatus,
        alreadyProcessed: false,
      };
    });
  }

  /**
   * Verified server-side Commerce / Stripe / ACH payment settlement webhook handler.
   * Transitions an accepted quote strictly under FOR UPDATE + FORCE RLS and verifies
   * exact integer-cents amount & currency parity before marking `payment_status = 'paid'`.
   */
  async confirmQuotePaymentSettlement(
    orgId: string,
    input: {
      quote_id: string;
      event_type: 'payment_succeeded' | 'payment_failed' | 'payment_refunded';
      provider: 'archway_commerce' | 'stripe' | 'ach_bank' | 'wire_ap';
      payment_reference: string;
      amount_cents: number;
      currency: string;
      receipt_url?: string;
    },
  ): Promise<{
    quote: Record<string, unknown>;
    dealId: string;
    paymentStatus: string;
    paymentReference: string;
    alreadySettled: boolean;
  }> {
    return withOrgTx(this.pool, orgId, async (client) => {
      const qRes = await client.query<{
        id: string;
        deal_id: string;
        title: string;
        status: string;
        total_cents: string | number;
        currency: string;
        payment_status: string;
        payment_reference: string | null;
        payment_checkout_url: string | null;
      }>(
        `SELECT id, deal_id, title, status, total_cents, currency, payment_status,
                payment_reference, payment_checkout_url
         FROM public.crm_quotes
         WHERE id = $1
         FOR UPDATE`,
        [input.quote_id],
      );
      if (qRes.rowCount === 0) {
        throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', `Quote '${input.quote_id}' not found`);
      }
      const quote = qRes.rows[0]!;
      if (quote.status !== 'accepted') {
        throw new CrmDomainError(409, 'QUOTE_NOT_ACCEPTED', 'Cannot settle payment on a quote that has not been accepted');
      }

      if (input.event_type === 'payment_succeeded') {
        if (quote.payment_status === 'paid') {
          return {
            quote: { ...quote, total_cents: Number(quote.total_cents) },
            dealId: quote.deal_id,
            paymentStatus: 'paid',
            paymentReference: quote.payment_reference ?? input.payment_reference,
            alreadySettled: true,
          };
        }
        const expectedCents = Number(quote.total_cents);
        if (input.amount_cents !== expectedCents || input.currency.toUpperCase() !== quote.currency.toUpperCase()) {
          throw new CrmDomainError(
            422,
            'PAYMENT_AMOUNT_MISMATCH',
            `Settled amount ${input.currency} ${input.amount_cents} does not match quote commitment ${quote.currency} ${expectedCents}`,
          );
        }
      }

      const nextStatus = input.event_type === 'payment_succeeded' ? 'paid' : 'unpaid';
      const actorId = `payment_webhook:${input.provider}`;

      const upd = await client.query(
        `UPDATE public.crm_quotes
         SET payment_status = $2,
             payment_reference = $3,
             payment_checkout_url = COALESCE($4, payment_checkout_url),
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [quote.id, nextStatus, input.payment_reference, input.receipt_url ?? null],
      );

      await client.query(
        `INSERT INTO public.crm_activities
          (org_id, object_slug, record_id, kind, summary, body_text, actor_kind, actor_id, visibility_level)
         VALUES ($1, 'deal', $2, 'commerce_order', $3, $4, 'sync', $5, 'workspace')`,
        [
          orgId,
          quote.deal_id,
          `Verified ${input.provider} ${input.event_type} · ${input.payment_reference}`,
          `Amount: ${formatCanonicalMoney(input.amount_cents, input.currency.toUpperCase(), { symbol: false, includeCode: true })}${input.receipt_url ? ` · Receipt: ${input.receipt_url}` : ''}`,
          actorId,
        ],
      );

      await client.query(
        `INSERT INTO public.crm_audit_events
          (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
         VALUES ($1, 'quote', $2, 'payment_settled', 'sync', 'sync', $3, $4::jsonb)`,
        [
          orgId,
          quote.id,
          actorId,
          JSON.stringify({
            event_type: input.event_type,
            provider: input.provider,
            payment_status: { before: quote.payment_status, after: nextStatus },
            payment_reference: input.payment_reference,
            amount_cents: input.amount_cents,
            currency: input.currency.toUpperCase(),
          }),
        ],
      );

      return {
        quote: { ...upd.rows[0]!, total_cents: Number(upd.rows[0]!.total_cents) },
        dealId: quote.deal_id,
        paymentStatus: nextStatus,
        paymentReference: input.payment_reference,
        alreadySettled: false,
      };
    });
  }
}
