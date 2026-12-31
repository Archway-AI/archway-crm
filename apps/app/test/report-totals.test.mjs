import { test } from 'node:test';
import assert from 'node:assert/strict';
import { snapshotNotice, windowTotal } from '../src/lib/report-totals.ts';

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

test('snapshot confirmation uses the date and count from the save response', () => {
  for (const [capturedDeals, label] of [[0, '0 deals'], [1, '1 deal'], [8, '8 deals']]) {
    const message = snapshotNotice({ok: true, snapshotDate: '2026-12-02', capturedDeals});
    assert.equal(message, `Saved figures for 2026-12-02 (${label}).`);
  }
});

test('preview, incomplete responses and failed saves never claim success', () => {
  assert.equal(snapshotNotice({ok: true, previewMode: true}), 'Preview only. No figures were saved.');
  for (const input of [null, {ok: false}, {ok: true}, {ok: true, snapshotDate: '2026-12-02', capturedDeals: -1}]) {
    assert.match(snapshotNotice(input), /Could not confirm/);
  }
});

test('renewal windows only total complete rows with one known currency', async () => {
  const { renewalWindowAmount } = await import('../src/lib/report-totals.ts');
  const euro = { arr_cents: 10_000, currency: 'EUR' };
  const dollar = { ...euro, currency: 'USD' };
  assert.equal(renewalWindowAmount([euro, dollar], 2), 'Multiple currencies');
  assert.equal(renewalWindowAmount([euro, { ...euro, currency: null }], 2), '— · Currency unavailable');
  assert.equal(renewalWindowAmount([euro], 2), '— · First 1 loaded');
  assert.equal(renewalWindowAmount([euro, { ...euro, currency: ' eur ' }], 2), '€200');
  assert.equal(renewalWindowAmount([], 0), '0');
});
