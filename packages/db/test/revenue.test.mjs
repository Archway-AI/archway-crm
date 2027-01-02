import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'node:crypto';
import {
  computeCpqQuotePricing,
  convertCurrencyCents,
  fiscalQuarterRange,
  forecastOutcome,
  verifySignedWebhookSignature,
} from '../dist/revenue.js';

test('convertCurrencyCents performs exact BigInt FX conversion with direct, inverse, and cross-exponent rates', () => {
  const fx = new Map([
    ['EUR->USD', 1_085_000],
    ['GBP->USD', 1_270_000],
    ['JPY->USD', 6_700],
    ['KWD->USD', 3_250_000],
    ['USD->KRW', 1_350_000_000],
  ]);

  assert.deepEqual(convertCurrencyCents(10_000, 'USD', 'USD', fx), {
    ok: true,
    convertedCents: 10_000,
  });
  assert.deepEqual(convertCurrencyCents(100_00, 'EUR', 'USD', fx), {
    ok: true,
    convertedCents: 108_50,
  });
  const inv = convertCurrencyCents(108_50, 'USD', 'EUR', fx);
  assert.deepEqual(inv, { ok: true, convertedCents: 100_00 });

  // JPY (0 dec) -> USD (2 dec): 10,000 JPY * 0.0067 = $67.00 = 6,700 cents (NEVER 67 cents!)
  assert.deepEqual(convertCurrencyCents(10_000, 'JPY', 'USD', fx), {
    ok: true,
    convertedCents: 6_700,
  });
  // USD (2 dec) -> JPY (0 dec) via inverse of JPY->USD (0.0067): $67.00 -> 10,000 JPY
  assert.deepEqual(convertCurrencyCents(6_700, 'USD', 'JPY', fx), {
    ok: true,
    convertedCents: 10_000,
  });
  // KWD (3 dec) -> USD (2 dec): 1.250 KWD (1,250 fils) * 3.25 = $4.0625 -> 406 cents
  assert.deepEqual(convertCurrencyCents(1_250, 'KWD', 'USD', fx), {
    ok: true,
    convertedCents: 406,
  });
  // KRW (0 dec) -> USD (2 dec) via inverse USD->KRW = 1350: 135,000 KRW -> $100.00 = 10,000 cents
  assert.deepEqual(convertCurrencyCents(135_000, 'KRW', 'USD', fx), {
    ok: true,
    convertedCents: 10_000,
  });

  const missing = convertCurrencyCents(50_00, 'CAD', 'USD', fx);
  assert.deepEqual(missing, { ok: false, missingPair: 'CAD->USD' });
});

test('forecastOutcome counts won revenue ONLY from status=won, never open deals with stale closed forecast_category', () => {
  assert.equal(forecastOutcome({ status: 'won', forecast_category: 'closed' }), 'won');
  assert.equal(forecastOutcome({ status: 'won', forecast_category: 'pipeline' }), 'won');
  assert.equal(forecastOutcome({ status: 'lost', forecast_category: 'closed' }), 'lost');
  assert.equal(forecastOutcome({ status: 'open', forecast_category: 'closed' }), 'open');
  assert.equal(forecastOutcome({ status: 'open', forecast_category: 'pipeline' }), 'open');
});

test('computeCpqQuotePricing combines price book overrides, volume tiers, extra discounts, and FX', () => {
  const products = new Map([
    [
      'SKU-PALLET',
      {
        id: 'p1',
        sku: 'SKU-PALLET',
        name: 'Single-Origin Pallet',
        description: null,
        billing_interval: 'one_time',
        default_unit_price_cents: 220_000,
        currency: 'USD',
        volume_tiers_json: [
          { min_qty: 10, discount_bps: 500 },
          { min_qty: 20, discount_bps: 1000 },
        ],
        commerce_variant_id: null,
        is_active: true,
      },
    ],
    [
      'SKU-COLD',
      {
        id: 'p2',
        sku: 'SKU-COLD',
        name: 'Cold Chain Freight',
        description: null,
        billing_interval: 'one_time',
        default_unit_price_cents: 500_000,
        currency: 'EUR',
        volume_tiers_json: [],
        commerce_variant_id: null,
        is_active: true,
      },
    ],
  ]);

  const priceBook = {
    id: 'pb1',
    slug: 'wholesale_tier_a',
    name: 'Wholesale Tier A',
    currency: 'USD',
    default_discount_bps: 200,
    entries_json: [{ sku: 'SKU-PALLET', unit_price_cents: 200_000, discount_bps: 0 }],
    is_default: true,
  };

  const fx = new Map([['EUR->USD', 1_100_000]]);
  const priced = computeCpqQuotePricing(
    [
      { sku: 'SKU-PALLET', quantity: 20, extra_discount_bps: 0 },
      { sku: 'SKU-COLD', quantity: 1, extra_discount_bps: 0 },
    ],
    products,
    priceBook,
    fx,
    'USD',
  );

  // SKU-PALLET: override $2,000 * 20 = $40,000, 10% volume tier => $36,000
  assert.equal(priced.line_items[0].line_subtotal_cents, 4_000_000);
  assert.equal(priced.line_items[0].volume_discount_bps, 1000);
  assert.equal(priced.line_items[0].line_total_cents, 3_600_000);

  // SKU-COLD: EUR 5,000 * 1.10 = $5,500, default book 2% discount => $5,390
  assert.equal(priced.line_items[1].unit_price_cents, 550_000);
  assert.equal(priced.line_items[1].line_total_cents, 539_000);

  assert.equal(priced.total_cents, 4_139_000);
  assert.equal(priced.discount_savings_cents, 411_000);
  assert.deepEqual(priced.missing_fx_pairs, []);

  assert.throws(
    () =>
      computeCpqQuotePricing(
        [{ sku: 'SKU-COLD', quantity: 1 }],
        products,
        null,
        new Map(),
        'USD',
      ),
    (err) => err?.code === 'MISSING_FX_RATE',
  );
});

test('fiscalQuarterRange computes exact quarter boundaries', () => {
  assert.deepEqual(fiscalQuarterRange('2026-Q1'), { start: '2026-01-01', end: '2026-03-31' });
  assert.deepEqual(fiscalQuarterRange('2026-Q4'), { start: '2026-10-01', end: '2026-12-31' });
  assert.throws(() => fiscalQuarterRange('2026-Q5'));
});

test('verifySignedWebhookSignature accepts valid HMAC-SHA256 and rejects tampered or expired payloads', () => {
  const secret = 'commerce_webhook_secret_32_bytes_ok';
  const raw = JSON.stringify({ org_id: 'org_a', amount_cents: 4800000 });
  const now = 1_766_500_000;
  const sig = createHmac('sha256', secret).update(`${now}.${raw}`).digest('hex');

  assert.equal(verifySignedWebhookSignature(raw, `t=${now},v1=${sig}`, secret, { nowSec: now + 10 }).ok, true);
  assert.equal(verifySignedWebhookSignature(raw + ' ', `t=${now},v1=${sig}`, secret, { nowSec: now + 10 }).ok, false);
  assert.equal(verifySignedWebhookSignature(raw, `t=${now - 600},v1=${sig}`, secret, { nowSec: now }).ok, false);
  assert.equal(verifySignedWebhookSignature(raw, undefined, secret, { nowSec: now }).ok, false);
});
