import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeDealMoney } from '../dist/deal-totals.js';

test('deal money preserves zero, rounds each row, and honors an explicit weight', () => {
  assert.deepEqual(summarizeDealMoney([]), { rawCents: 0, weightedCents: 0, currency: 'USD' });
  const half = { currency: 'GBP', amount_cents: 501, probability_bps: 5000 };
  assert.deepEqual(summarizeDealMoney([half, half, { ...half, weighted_cents: 0 }]), {
    rawCents: 1503, weightedCents: 502, currency: 'GBP',
  });
});

test('deal money cannot add another currency in either order', () => {
  const gbp = { currency: 'GBP', amount_cents: 20, weighted_cents: 10 };
  const usd = { currency: 'USD', amount_cents: 50, weighted_cents: 15 };
  for (const pair of [[usd, gbp], [gbp, usd]]) {
    assert.deepEqual(summarizeDealMoney(pair), { rawCents: null, weightedCents: null, currency: null });
  }
});
