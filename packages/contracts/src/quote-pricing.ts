import {
  convertMinorUnitsWithFxMicros,
  getCurrencyMinorUnitExponent,
  normalizeIsoCurrency,
} from './money.js';

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

// =========================================================================
// CENTRAL QUOTE LIFECYCLE STATE MACHINE
// =========================================================================

export type QuoteLifecycleStatus =
  | 'draft'
  | 'pending_approval'
  | 'sent'
  | 'accepted'
  | 'expired'
  | 'superseded'
  | 'declined';

export const TERMINAL_QUOTE_STATUSES: readonly QuoteLifecycleStatus[] = [
  'accepted',
  'expired',
  'superseded',
  'declined',
] as const;

export const DECLINABLE_QUOTE_STATUSES: readonly QuoteLifecycleStatus[] = [
  'draft',
  'pending_approval',
  'sent',
] as const;

export const QUOTE_LEGAL_TRANSITIONS: Readonly<
  Record<QuoteLifecycleStatus, readonly QuoteLifecycleStatus[]>
> = {
  draft: ['pending_approval', 'sent', 'expired', 'superseded', 'declined'],
  pending_approval: ['draft', 'sent', 'expired', 'superseded', 'declined'],
  sent: ['pending_approval', 'sent', 'accepted', 'expired', 'superseded', 'declined'],
  accepted: [],
  expired: [],
  superseded: [],
  declined: [],
};

export function isTerminalQuoteStatus(status: string): boolean {
  return (TERMINAL_QUOTE_STATUSES as readonly string[]).includes(status);
}

export function isDeclinableQuoteStatus(status: string): boolean {
  return (DECLINABLE_QUOTE_STATUSES as readonly string[]).includes(status);
}

export function canTransitionQuoteStatus(from: string, to: QuoteLifecycleStatus): boolean {
  const allowed = QUOTE_LEGAL_TRANSITIONS[from as QuoteLifecycleStatus];
  return Array.isArray(allowed) && allowed.includes(to);
}

export function validateQuoteStatusTransition(
  from: string,
  to: QuoteLifecycleStatus,
):
  | { ok: true }
  | {
      ok: false;
      code: 'QUOTE_ALREADY_TERMINAL' | 'QUOTE_INVALID_TRANSITION';
      message: string;
    } {
  if (isTerminalQuoteStatus(from)) {
    return {
      ok: false,
      code: 'QUOTE_ALREADY_TERMINAL',
      message: `Quote is already in terminal status '${from}' and cannot transition to '${to}'`,
    };
  }
  if (!canTransitionQuoteStatus(from, to)) {
    return {
      ok: false,
      code: 'QUOTE_INVALID_TRANSITION',
      message: `Illegal quote transition from '${from}' to '${to}'`,
    };
  }
  return { ok: true };
}

// =========================================================================
// AUTHORITATIVE SINGLE QUOTE-PRICING ENGINE
// =========================================================================

/**
 * Single rounding policy shared across CPQ preview, quote creation, deal sync,
 * buyer room, PDF, email, Slack approvals, and forecast:
 * 1. Convert unit price from source currency to target currency using exact BigInt
 *    FX micro-rate scaling with ISO-4217 minor-unit exponent adjustment and half-up rounding.
 * 2. Compute line_subtotal_cents = unit_price_cents * quantity (exact BigInt).
 * 3. Compute line_total_cents = round_half_up(line_subtotal_cents * (10000 - effective_discount_bps) / 10000).
 * 4. Compute line_discount_cents = line_subtotal_cents - line_total_cents.
 * 5. Sum line totals for quote totals so Qty * Unit Price * (1 - Discount) === Line Total everywhere.
 */
export const QUOTE_PRICING_ROUNDING_POLICY = 'half_up_converted_unit_v1' as const;

export type QuotePricingRoundingPolicy = typeof QUOTE_PRICING_ROUNDING_POLICY;

export type QuotePricingErrorCode =
  | 'INVALID_CURRENCY'
  | 'INVALID_QUANTITY'
  | 'INVALID_DISCOUNT'
  | 'INVALID_UNIT_PRICE'
  | 'MISSING_FX_RATE'
  | 'SKU_NOT_FOUND'
  | 'OUT_OF_RANGE';

export class QuotePricingError extends Error {
  readonly status: number;
  readonly code: QuotePricingErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: QuotePricingErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'QuotePricingError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface QuotePricingVolumeTier {
  min_qty: number;
  discount_bps: number;
}

export interface QuotePricingCatalogProduct {
  sku: string;
  name: string;
  billing_interval?: string;
  default_unit_price_cents: number;
  currency: string;
  volume_tiers_json?: readonly QuotePricingVolumeTier[];
}

export interface QuotePricingPriceBookEntry {
  sku: string;
  unit_price_cents: number;
  discount_bps?: number;
}

export interface QuotePricingPriceBook {
  slug: string;
  currency: string;
  default_discount_bps?: number;
  entries_json?: readonly QuotePricingPriceBookEntry[];
}

export interface QuotePricingLineInput {
  sku?: string | null;
  name?: string;
  quantity: number;
  unit_price_cents?: number;
  source_currency?: string;
  discount_bps?: number;
  extra_discount_bps?: number;
  billing_interval?: string;
  commerce_variant_id?: string | null;
  selling_plan_id?: string | null;
}

export interface QuotePricingFxRateUsed {
  rate_micros: number;
  direction: 'direct' | 'inverse';
}

export interface PricedQuoteLineItem {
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
  commerce_variant_id?: string | null;
  selling_plan_id?: string | null;
}

export interface QuotePricingMetadata {
  rounding_policy: QuotePricingRoundingPolicy;
  target_currency: string;
  currency_exponent: 0 | 2 | 3;
  price_book_slug: string | null;
  fx_rates_used: Record<string, QuotePricingFxRateUsed>;
  fx_rate: number | null;
  calculated_at: string;
  subtotal_cents: number;
  discount_savings_cents: number;
  total_cents: number;
}

export interface QuotePricingResult {
  currency: string;
  currency_exponent: 0 | 2 | 3;
  price_book_slug: string | null;
  line_items: PricedQuoteLineItem[];
  subtotal_cents: number;
  discount_savings_cents: number;
  total_cents: number;
  missing_fx_pairs: string[];
  metadata: QuotePricingMetadata;
}

export interface CalculateQuotePricingInput {
  targetCurrency: string;
  items: readonly QuotePricingLineInput[];
  productsBySku?: ReadonlyMap<string, QuotePricingCatalogProduct>;
  priceBook?: QuotePricingPriceBook | null;
  fxRatesMicros?: ReadonlyMap<string, number>;
  calculatedAt?: string;
}

function assertSafeBigInt(val: bigint, label: string): number {
  if (val < 0n || val > MAX_SAFE_BIGINT) {
    throw new QuotePricingError(422, 'OUT_OF_RANGE', `${label} exceeds safe integer minor-unit bounds`);
  }
  return Number(val);
}

function resolveFxConversion(
  amountMinor: number,
  fromCurrency: string,
  toCurrency: string,
  fxRatesMicros: ReadonlyMap<string, number> | undefined,
): { convertedMinor: number; pairKey?: string; fxUsed?: QuotePricingFxRateUsed } {
  const from = fromCurrency.trim().toUpperCase();
  const to = toCurrency.trim().toUpperCase();
  if (from === to) {
    return { convertedMinor: Math.trunc(amountMinor) };
  }
  const direct = fxRatesMicros?.get(`${from}->${to}`);
  if (direct !== undefined && Number.isFinite(direct) && direct > 0) {
    const rateMicros = Math.trunc(direct);
    return {
      convertedMinor: convertMinorUnitsWithFxMicros(amountMinor, from, to, rateMicros),
      pairKey: `${from}->${to}`,
      fxUsed: { rate_micros: rateMicros, direction: 'direct' },
    };
  }
  const inverse = fxRatesMicros?.get(`${to}->${from}`);
  if (inverse !== undefined && Number.isFinite(inverse) && inverse > 0) {
    const rateMicros = Math.trunc(inverse);
    return {
      convertedMinor: convertMinorUnitsWithFxMicros(amountMinor, from, to, rateMicros, { inverse: true }),
      pairKey: `${from}->${to}`,
      fxUsed: { rate_micros: rateMicros, direction: 'inverse' },
    };
  }
  throw new QuotePricingError(
    422,
    'MISSING_FX_RATE',
    `No FX rate configured for '${from}->${to}'. Upsert rate via PUT /v1/fx-rates first.`,
    { missing_pair: `${from}->${to}` },
  );
}

/**
 * Authoritative quote pricing engine used by CPQ preview (`previewQuotePricing`),
 * quote persistence (`createQuote`), and client/server reconciliation.
 */
export function calculateQuotePricing(input: CalculateQuotePricingInput): QuotePricingResult {
  const targetCurrencyCheck = normalizeIsoCurrency(input.targetCurrency);
  if (!targetCurrencyCheck.ok || !targetCurrencyCheck.currency) {
    throw new QuotePricingError(
      422,
      'INVALID_CURRENCY',
      targetCurrencyCheck.ok ? 'Target currency is required' : targetCurrencyCheck.message,
      { currency: input.targetCurrency },
    );
  }
  const targetCurrency = targetCurrencyCheck.currency;
  const currencyExponent = getCurrencyMinorUnitExponent(targetCurrency);
  const priceBook = input.priceBook ?? null;
  const bookEntries = new Map<string, QuotePricingPriceBookEntry>();
  if (priceBook?.entries_json) {
    for (const entry of priceBook.entries_json) {
      bookEntries.set(entry.sku, entry);
    }
  }

  const fxRatesUsed: Record<string, QuotePricingFxRateUsed> = {};
  const lineItems: PricedQuoteLineItem[] = [];
  let subtotalBig = 0n;
  let totalBig = 0n;

  for (const req of input.items) {
    const skuLabel = (req.sku ?? req.name ?? 'line_item').trim() || 'line_item';
    if (!Number.isSafeInteger(req.quantity) || req.quantity < 1) {
      throw new QuotePricingError(
        422,
        'INVALID_QUANTITY',
        `Quantity for '${skuLabel}' must be a positive integer`,
      );
    }

    const useCatalog = req.unit_price_cents === undefined;
    let resolvedSku = (req.sku ?? '').trim();
    let resolvedName = (req.name ?? '').trim();
    let sourceCurrency = targetCurrency;
    let sourceUnitPriceMinor: number;
    let volumeDiscountBps = 0;
    let bookDiscountBps = 0;
    let extraDiscountBps = 0;
    let effectiveDiscountBps = 0;
    let billingInterval = req.billing_interval ?? 'one_time';

    if (useCatalog) {
      if (!resolvedSku) {
        throw new QuotePricingError(
          422,
          'INVALID_UNIT_PRICE',
          `Line item '${skuLabel}' must provide either a catalog sku or unit_price_cents`,
        );
      }
      const product = input.productsBySku?.get(resolvedSku);
      if (!product) {
        throw new QuotePricingError(
          404,
          'SKU_NOT_FOUND',
          `Product SKU '${resolvedSku}' not found in catalog`,
          { sku: resolvedSku },
        );
      }
      const extraRaw = req.extra_discount_bps ?? req.discount_bps ?? 0;
      if (!Number.isSafeInteger(extraRaw) || extraRaw < 0 || extraRaw > 10000) {
        throw new QuotePricingError(
          422,
          'INVALID_DISCOUNT',
          `Extra discount for SKU '${resolvedSku}' must be 0..10000 bps`,
        );
      }
      extraDiscountBps = extraRaw;
      resolvedName = resolvedName || product.name;
      billingInterval = req.billing_interval ?? product.billing_interval ?? 'one_time';

      const bookEntry = bookEntries.get(resolvedSku);
      const rawSourceCurrency = bookEntry && priceBook ? priceBook.currency : product.currency;
      const srcCheck = normalizeIsoCurrency(rawSourceCurrency);
      if (!srcCheck.ok || !srcCheck.currency) {
        throw new QuotePricingError(
          422,
          'INVALID_CURRENCY',
          srcCheck.ok ? `Missing currency for SKU '${resolvedSku}'` : srcCheck.message,
        );
      }
      sourceCurrency = srcCheck.currency;
      sourceUnitPriceMinor = bookEntry
        ? Number(bookEntry.unit_price_cents)
        : Number(product.default_unit_price_cents);
      if (!Number.isSafeInteger(sourceUnitPriceMinor) || sourceUnitPriceMinor < 0) {
        throw new QuotePricingError(
          422,
          'INVALID_UNIT_PRICE',
          `Unit price for SKU '${resolvedSku}' must be a non-negative integer`,
        );
      }

      const tiers = Array.isArray(product.volume_tiers_json) ? product.volume_tiers_json : [];
      for (const tier of tiers) {
        if (req.quantity >= Number(tier.min_qty) && Number(tier.discount_bps) > volumeDiscountBps) {
          volumeDiscountBps = Math.min(10000, Math.max(0, Math.trunc(Number(tier.discount_bps))));
        }
      }

      bookDiscountBps =
        bookEntry?.discount_bps !== undefined
          ? Math.min(10000, Math.max(0, Math.trunc(Number(bookEntry.discount_bps))))
          : Math.min(10000, Math.max(0, Math.trunc(Number(priceBook?.default_discount_bps ?? 0))));
      effectiveDiscountBps = Math.min(10000, Math.max(0, bookDiscountBps + volumeDiscountBps + extraDiscountBps));
    } else {
      sourceUnitPriceMinor = Number(req.unit_price_cents);
      if (!Number.isSafeInteger(sourceUnitPriceMinor) || sourceUnitPriceMinor < 0) {
        throw new QuotePricingError(
          422,
          'INVALID_UNIT_PRICE',
          `Unit price for '${skuLabel}' must be a non-negative safe integer`,
        );
      }
      if (req.source_currency) {
        const srcCheck = normalizeIsoCurrency(req.source_currency);
        if (!srcCheck.ok || !srcCheck.currency) {
          throw new QuotePricingError(
            422,
            'INVALID_CURRENCY',
            srcCheck.ok ? 'Invalid source currency' : srcCheck.message,
          );
        }
        sourceCurrency = srcCheck.currency;
      }
      const discRaw = req.discount_bps ?? req.extra_discount_bps ?? 0;
      if (!Number.isSafeInteger(discRaw) || discRaw < 0 || discRaw > 10000) {
        throw new QuotePricingError(
          422,
          'INVALID_DISCOUNT',
          `Discount for '${skuLabel}' must be 0..10000 bps`,
        );
      }
      extraDiscountBps = discRaw;
      effectiveDiscountBps = discRaw;
      resolvedName = resolvedName || resolvedSku || 'Line Item';
    }

    const fxOut = resolveFxConversion(
      sourceUnitPriceMinor,
      sourceCurrency,
      targetCurrency,
      input.fxRatesMicros,
    );
    if (fxOut.pairKey && fxOut.fxUsed) {
      fxRatesUsed[fxOut.pairKey] = fxOut.fxUsed;
    }

    const unitTarget = fxOut.convertedMinor;
    const lineSubBig = BigInt(unitTarget) * BigInt(req.quantity);
    const lineTotBig = (lineSubBig * BigInt(10000 - effectiveDiscountBps) + 5000n) / 10000n;
    const lineDiscBig = lineSubBig - lineTotBig;

    const lineSub = assertSafeBigInt(lineSubBig, `line_subtotal_cents for '${skuLabel}'`);
    const lineTot = assertSafeBigInt(lineTotBig, `line_total_cents for '${skuLabel}'`);
    const lineDisc = assertSafeBigInt(lineDiscBig, `line_discount_cents for '${skuLabel}'`);

    subtotalBig += lineSubBig;
    totalBig += lineTotBig;

    lineItems.push({
      sku: resolvedSku,
      name: resolvedName,
      quantity: req.quantity,
      source_currency: sourceCurrency,
      target_currency: targetCurrency,
      source_unit_price_cents: sourceUnitPriceMinor,
      unit_price_cents: unitTarget,
      volume_discount_bps: volumeDiscountBps,
      book_discount_bps: bookDiscountBps,
      extra_discount_bps: extraDiscountBps,
      effective_discount_bps: effectiveDiscountBps,
      line_subtotal_cents: lineSub,
      line_discount_cents: lineDisc,
      line_total_cents: lineTot,
      billing_interval: billingInterval,
      ...(req.commerce_variant_id !== undefined ? { commerce_variant_id: req.commerce_variant_id } : {}),
      ...(req.selling_plan_id !== undefined ? { selling_plan_id: req.selling_plan_id } : {}),
    });
  }

  const subtotalCents = assertSafeBigInt(subtotalBig, 'quote subtotal_cents');
  const totalCents = assertSafeBigInt(totalBig, 'quote total_cents');
  const discountSavingsCents = Math.max(0, subtotalCents - totalCents);

  const fxEntries = Object.values(fxRatesUsed);
  const singleFxRate =
    fxEntries.length === 1
      ? fxEntries[0]!.direction === 'direct'
        ? fxEntries[0]!.rate_micros / 1_000_000
        : Number((1_000_000 / fxEntries[0]!.rate_micros).toFixed(6))
      : null;

  const calculatedAt = input.calculatedAt ?? new Date().toISOString();
  const metadata: QuotePricingMetadata = {
    rounding_policy: QUOTE_PRICING_ROUNDING_POLICY,
    target_currency: targetCurrency,
    currency_exponent: currencyExponent,
    price_book_slug: priceBook?.slug ?? null,
    fx_rates_used: fxRatesUsed,
    fx_rate: singleFxRate,
    calculated_at: calculatedAt,
    subtotal_cents: subtotalCents,
    discount_savings_cents: discountSavingsCents,
    total_cents: totalCents,
  };

  return {
    currency: targetCurrency,
    currency_exponent: currencyExponent,
    price_book_slug: priceBook?.slug ?? null,
    line_items: lineItems,
    subtotal_cents: subtotalCents,
    discount_savings_cents: discountSavingsCents,
    total_cents: totalCents,
    missing_fx_pairs: [],
    metadata,
  };
}
