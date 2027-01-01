import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  calculateQuotePricing,
  canTransitionQuoteStatus,
  isDeclinableQuoteStatus,
  isTerminalQuoteStatus,
  QUOTE_PRICING_ROUNDING_POLICY,
  validateQuoteStatusTransition,
} from '../dist/index.js';

describe('@archwayai/crm-contracts authoritative quote pricing & lifecycle', () => {
  it('reproduces Astra P0-4 ($9.99 * 1000 @ 0.925 USD->EUR) identically across catalog preview and persisted line calculation', () => {
    const products = new Map([
      [
        'SKU-SEAT',
        {
          sku: 'SKU-SEAT',
          name: 'Seat License',
          billing_interval: 'annual',
          default_unit_price_cents: 999,
          currency: 'USD',
          volume_tiers_json: [],
        },
      ],
    ]);
    const fx = new Map([['USD->EUR', 925_000]]);

    const preview = calculateQuotePricing({
      targetCurrency: 'EUR',
      items: [{ sku: 'SKU-SEAT', quantity: 1000 }],
      productsBySku: products,
      fxRatesMicros: fx,
      calculatedAt: '2027-01-01T00:00:00.000Z',
    });

    const persisted = calculateQuotePricing({
      targetCurrency: 'EUR',
      items: preview.line_items.map((li) => ({
        name: li.name,
        sku: li.sku,
        quantity: li.quantity,
        unit_price_cents: li.unit_price_cents,
        discount_bps: li.effective_discount_bps,
        billing_interval: li.billing_interval,
      })),
      calculatedAt: '2027-01-01T00:00:00.000Z',
    });

    assert.equal(preview.line_items[0].unit_price_cents, 924);
    assert.equal(preview.line_items[0].line_total_cents, 924_000);
    assert.equal(preview.total_cents, 924_000);
    assert.equal(persisted.total_cents, preview.total_cents);
    assert.equal(persisted.subtotal_cents, preview.subtotal_cents);
    assert.equal(persisted.line_items[0].line_total_cents, preview.line_items[0].line_total_cents);
    assert.equal(preview.metadata.rounding_policy, QUOTE_PRICING_ROUNDING_POLICY);
    assert.equal(preview.metadata.fx_rate, 0.925);
    assert.equal(preview.metadata.calculated_at, '2027-01-01T00:00:00.000Z');
  });

  it('preserves 0-decimal (JPY) and 3-decimal (KWD) minor-unit exponents with exact BigInt FX conversion', () => {
    const jpy = calculateQuotePricing({
      targetCurrency: 'JPY',
      items: [{ name: 'Japan Enterprise', quantity: 3, unit_price_cents: 12_000, discount_bps: 1000 }],
    });
    assert.equal(jpy.currency_exponent, 0);
    assert.equal(jpy.subtotal_cents, 36_000);
    assert.equal(jpy.discount_savings_cents, 3_600);
    assert.equal(jpy.total_cents, 32_400);

    const kwd = calculateQuotePricing({
      targetCurrency: 'KWD',
      items: [{ name: 'Kuwait Retainer', quantity: 2, unit_price_cents: 12_000_000, discount_bps: 0 }],
    });
    assert.equal(kwd.currency_exponent, 3);
    assert.equal(kwd.total_cents, 24_000_000);

    // Cross-exponent: $9.99 USD (999 cents) -> JPY @ 150.00 => 1499 JPY/unit * 10 = 14990 JPY
    const cross = calculateQuotePricing({
      targetCurrency: 'JPY',
      items: [{ name: 'Seat', quantity: 10, unit_price_cents: 999, source_currency: 'USD' }],
      fxRatesMicros: new Map([['USD->JPY', 150_000_000]]),
    });
    assert.equal(cross.line_items[0].unit_price_cents, 1499);
    assert.equal(cross.total_cents, 14_990);
    assert.equal(cross.metadata.fx_rate, 150);
  });

  it('enforces central quote lifecycle transitions and terminal-state immutability', () => {
    for (const terminal of ['accepted', 'expired', 'superseded', 'declined']) {
      assert.equal(isTerminalQuoteStatus(terminal), true);
      assert.equal(isDeclinableQuoteStatus(terminal), false);
      assert.equal(canTransitionQuoteStatus(terminal, 'superseded'), false);
      assert.equal(canTransitionQuoteStatus(terminal, 'declined'), false);
      const check = validateQuoteStatusTransition(terminal, 'superseded');
      assert.equal(check.ok, false);
      if (!check.ok) assert.equal(check.code, 'QUOTE_ALREADY_TERMINAL');
    }
    for (const open of ['draft', 'pending_approval', 'sent']) {
      assert.equal(isTerminalQuoteStatus(open), false);
      assert.equal(isDeclinableQuoteStatus(open), true);
      assert.equal(canTransitionQuoteStatus(open, 'superseded'), true);
      assert.equal(validateQuoteStatusTransition(open, 'superseded').ok, true);
    }
    assert.equal(canTransitionQuoteStatus('draft', 'accepted'), false);
    assert.equal(canTransitionQuoteStatus('sent', 'accepted'), true);
  });
});
