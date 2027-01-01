import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatMoney } from '../src/lib/portal-client.ts';

test('P0-1: buyer portal formatMoney renders USD, JPY (0 dec), KWD (3 dec), EUR, and CHF canonically', () => {
  assert.equal(formatMoney(1_000_000, 'USD'), '$10,000.00');
  assert.equal(formatMoney(10_000, 'JPY'), '¥10,000');
  assert.equal(formatMoney(1_250, 'KWD'), 'KWD 1.250');
  assert.equal(formatMoney(120_050, 'EUR'), '€1,200.50');
  assert.equal(formatMoney(500_000, 'CHF'), 'CHF 5,000.00');
  assert.equal(formatMoney(Number.NaN, 'USD'), 'Amount unavailable');
});
