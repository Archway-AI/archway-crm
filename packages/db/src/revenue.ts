import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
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
  unit_price_cents: number;
  volume_discount_bps: number;
  effective_discount_bps: number;
  line_subtotal_cents: number;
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

/** A pipeline transition owns the outcome. Feedback fields must never book revenue. */
export function forecastOutcome(deal: { status: string; forecast_category?: string | null }): 'won' | 'lost' | 'open' {
  if (deal.status === 'lost') return 'lost';
  return deal.status === 'won' || deal.forecast_category === 'closed' ? 'won' : 'open';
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
    const sign = amountCents < 0 ? -1n : 1n;
    const abs = BigInt(Math.abs(Math.trunc(amountCents)));
    const converted = (abs * BigInt(direct) + 500_000n) / 1_000_000n;
    return { ok: true, convertedCents: Number(sign * converted) };
  }
  const inverse = fxRatesMicros.get(`${to}->${from}`);
  if (inverse && inverse > 0) {
    const sign = amountCents < 0 ? -1n : 1n;
    const abs = BigInt(Math.abs(Math.trunc(amountCents)));
    const invBig = BigInt(inverse);
    const converted = (abs * 1_000_000n + invBig / 2n) / invBig;
    return { ok: true, convertedCents: Number(sign * converted) };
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
  price_book_slug: string | null;
  line_items: PricedQuoteLine[];
  subtotal_cents: number;
  discount_savings_cents: number;
  total_cents: number;
  missing_fx_pairs: string[];
} {
  const bookEntries = new Map<string, PriceBookEntry>();
  if (priceBook) {
    for (const entry of priceBook.entries_json ?? []) {
      bookEntries.set(entry.sku, entry);
    }
  }

  const lineItems: PricedQuoteLine[] = [];
  let subtotalCents = 0;
  let totalCents = 0;

  for (const req of items) {
    if (!Number.isSafeInteger(req.quantity) || req.quantity < 1) {
      throw new CrmDomainError(422, 'INVALID_QUANTITY', `Quantity for SKU '${req.sku}' must be a positive integer`);
    }
    const extraRaw = req.extra_discount_bps ?? 0;
    if (!Number.isSafeInteger(extraRaw) || extraRaw < 0 || extraRaw > 10000) {
      throw new CrmDomainError(422, 'INVALID_DISCOUNT', `Extra discount for SKU '${req.sku}' must be 0..10000 bps`);
    }
    const product = productsBySku.get(req.sku);
    if (!product) {
      throw new CrmDomainError(404, 'SKU_NOT_FOUND', `Product SKU '${req.sku}' not found in catalog`);
    }
    const bookEntry = bookEntries.get(req.sku);
    const sourceCurrency = bookEntry && priceBook ? priceBook.currency : product.currency;
    const baseUnitPrice = bookEntry ? Number(bookEntry.unit_price_cents) : Number(product.default_unit_price_cents);

    const tiers = Array.isArray(product.volume_tiers_json) ? product.volume_tiers_json : [];
    let volumeDiscountBps = 0;
    for (const tier of tiers) {
      if (req.quantity >= Number(tier.min_qty) && Number(tier.discount_bps) > volumeDiscountBps) {
        volumeDiscountBps = Number(tier.discount_bps);
      }
    }

    const bookDiscountBps = bookEntry?.discount_bps !== undefined
      ? Number(bookEntry.discount_bps)
      : Number(priceBook?.default_discount_bps ?? 0);
    const effectiveDiscountBps = Math.min(10000, Math.max(0, bookDiscountBps + volumeDiscountBps + extraRaw));

    const sourceLineSub = Number(BigInt(baseUnitPrice) * BigInt(req.quantity));
    const sourceLineTot = Number(
      (BigInt(baseUnitPrice) * BigInt(req.quantity) * BigInt(10000 - effectiveDiscountBps) + 5000n) / 10000n,
    );
    const unitFx = convertCurrencyCents(baseUnitPrice, sourceCurrency, targetCurrency, fxRatesMicros);
    const subFx = convertCurrencyCents(sourceLineSub, sourceCurrency, targetCurrency, fxRatesMicros);
    const totFx = convertCurrencyCents(sourceLineTot, sourceCurrency, targetCurrency, fxRatesMicros);
    if (!unitFx.ok || !subFx.ok || !totFx.ok) {
      const missingPair = !subFx.ok
        ? subFx.missingPair
        : !unitFx.ok
          ? unitFx.missingPair
          : !totFx.ok
            ? totFx.missingPair
            : `${sourceCurrency}->${targetCurrency}`;
      throw new CrmDomainError(
        422,
        'MISSING_FX_RATE',
        `No FX rate configured for '${missingPair}'. Upsert rate via PUT /v1/fx-rates first.`,
      );
    }

    const unitTarget = unitFx.convertedCents;
    const lineSub = subFx.convertedCents;
    const lineTot = totFx.convertedCents;

    subtotalCents += lineSub;
    totalCents += lineTot;

    lineItems.push({
      sku: product.sku,
      name: product.name,
      quantity: req.quantity,
      source_currency: sourceCurrency,
      target_currency: targetCurrency,
      unit_price_cents: unitTarget,
      volume_discount_bps: volumeDiscountBps,
      effective_discount_bps: effectiveDiscountBps,
      line_subtotal_cents: lineSub,
      line_total_cents: lineTot,
      billing_interval: product.billing_interval,
    });
  }

  return {
    currency: targetCurrency,
    price_book_slug: priceBook?.slug ?? null,
    line_items: lineItems,
    subtotal_cents: subtotalCents,
    discount_savings_cents: Math.max(0, subtotalCents - totalCents),
    total_cents: totalCents,
    missing_fx_pairs: [],
  };
}

export class CrmRevenueRepository {
  constructor(private readonly pool: Pool) {}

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
             'currency', currency, 'close_date', close_date::text, 'updated_at', updated_at::text
           ))
           FROM public.crm_deals
           WHERE archived_at IS NULL
             AND ($2::text IS NULL OR pipeline_slug = $2)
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
      [quarter, pipelineSlug],
    );
    const snap = snapRes.rows[0]!.payload;
    const fxMap = new Map<string, number>();
    for (const r of snap.fx ?? []) {
      fxMap.set(`${r.from_currency.toUpperCase()}->${r.to_currency.toUpperCase()}`, Number(r.rate_micros));
    }
    const deals = snap.deals ?? [];
    const quotas = snap.quotas ?? [];

    const missingFxPairs = new Set<string>();
    const totals = {
      closed_won_cents: 0,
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
      const effDate = deal.close_date ?? (deal.status === 'won' ? deal.updated_at.slice(0, 10) : null);
      const inQuarter = effDate ? effDate >= range.start && effDate <= range.end : isCurrentQuarter;
      if (!inQuarter) continue;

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
        const cat =
          deal.forecast_category === 'omitted' ||
          deal.forecast_category === 'commit' ||
          deal.forecast_category === 'best_case'
            ? deal.forecast_category
            : probBps >= 7500
              ? 'commit'
              : probBps >= 5000
                ? 'best_case'
                : 'pipeline';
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
          `Payer email (buyer-supplied): ${input.payer_email} · Amount: ${quote.currency} ${(Number(quote.total_cents) / 100).toFixed(2)}`,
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
          `Amount: ${input.currency.toUpperCase()} ${(input.amount_cents / 100).toFixed(2)}${input.receipt_url ? ` · Receipt: ${input.receipt_url}` : ''}`,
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
