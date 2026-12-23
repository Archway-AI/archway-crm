import assert from 'node:assert/strict';
import test from 'node:test';
import { createHmac } from 'node:crypto';
import {
  computeCpqQuotePricing,
  convertCurrencyCents,
  fiscalQuarterRange,
  verifySignedWebhookSignature,
} from '../dist/revenue.js';

test('convertCurrencyCents performs exact BigInt FX conversion with direct and inverse rates', () => {
  const fx = new Map([
    ['EUR->USD', 1_085_000],
    ['GBP->USD', 1_270_000],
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

  const missing = convertCurrencyCents(50_00, 'JPY', 'USD', fx);
  assert.deepEqual(missing, { ok: false, missingPair: 'JPY->USD' });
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
