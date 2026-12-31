import { test } from 'node:test';
import assert from 'node:assert/strict';
import { windowTotal } from '../src/lib/report-totals.ts';

test('window totals need a complete set of known values', () => {
  assert.equal(windowTotal([100, 200], 2), 300);
  assert.equal(windowTotal([0], 1), 0);
  assert.equal(windowTotal([], 0), 0);
  assert.equal(windowTotal([100], 2), null);
  assert.equal(windowTotal([100, null], 2), null);
  assert.equal(windowTotal([NaN], 1), null);
});

test('totals distinguish mixed currencies, missing amounts and truncated results', async () => {
  const { windowAmount, mixedCurrencies } = await import('../src/lib/report-totals.ts');
  assert.equal(mixedCurrencies([{currency:'usd'}, {currency:' USD '}]), false);
  assert.equal(mixedCurrencies([{currency:'USD'}, {currency:'GBP'}]), true);
  assert.equal(windowAmount([], 0, true), '0');
  assert.equal(windowAmount([1200, 3400], 2, true), 'Multiple currencies');
  assert.equal(windowAmount([0], 1, false), '0');
  assert.equal(windowAmount(Array(20).fill(100), 21, false), '— · First 20 loaded');
  assert.match(windowAmount([100, 100], 1, false), /—.*incomplete/i);
  assert.match(windowAmount([null], 1, false), /—.*amount/i);
  assert.match(windowAmount([], NaN, false), /—.*count/i);
});

test('source wins are divided per currency without rounding or adding currencies first', async () => {
  const { sourceAmounts, sourceAmount } = await import('../src/lib/report-totals.ts');
  const usd = { currency: 'USD', amount_cents: 205 };
  const eur = { currency: 'EUR', amount_cents: 100 };
  const row = { won_deals_count: 2, won_amounts_by_currency: [usd, eur] };
  assert.deepEqual(sourceAmounts(row), ['USD 2.05', 'EUR 1.00']);
  assert.deepEqual(sourceAmounts(row, 2), ['USD 1.03', 'EUR 0.50']);
  assert.deepEqual(sourceAmounts(row, 0), ['—']);
  assert.deepEqual(sourceAmounts({ won_deals_count: 0 }), ['0']);
  assert.equal(sourceAmount(Number.MAX_SAFE_INTEGER, 'USD'), 'USD 90,071,992,547,409.91');
  for (const parts of [undefined, null, [], [usd, usd], [usd, null], [{ ...usd, currency: 'ZZZ' }], [{ ...usd, amount_cents: 0 }], [{ ...usd, amount_cents: -1 }]]) {
    assert.deepEqual(sourceAmounts({ ...row, won_amounts_by_currency: parts }), ['—']);
  }
});
