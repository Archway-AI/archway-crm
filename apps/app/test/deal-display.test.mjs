import assert from 'node:assert/strict';
import { it } from 'node:test';
import { percentFromBps, formatHumanLabel, pipelineSum, stageAge, targetShare } from '../src/lib/format.ts';
import { summariesByCurrency } from '../src/lib/directory-rollups.ts';

it('distinguishes reaching the limit from days beyond it and honors the server flag', () => {
  const age = (days_in_stage, is_rotting) => stageAge({days_in_stage, is_rotting}, 'Negotiation', 14);
  assert.equal(age(13), '13 days in Negotiation');
  assert.equal(age(14), '14 days in Negotiation, at the limit');
  assert.equal(age(15), '15 days in Negotiation, 1 day over the limit');
  assert.equal(age(19, true), '19 days in Negotiation, 5 days over the limit');
  assert.equal(age(19, false), '19 days in Negotiation');
});

it('only shows a full target when reached', () => {
  const share = commit_cents => targetShare({closed_won_cents:9000, commit_cents, quota_cents:10000});
  assert.equal(percentFromBps(9996), 99.9);
  assert.equal(share(996), '99.9%');
  assert.equal(share(1000), '100.0%');
  assert.equal(share(1600), '106.0%');
});

it('excludes and counts unknown amounts and currencies while retaining zero', () => {
  const rows = [{currency:'EUR', amount_cents:100}, {currency:null, amount_cents:200},
    {currency:'USD', amount_cents:300}, {currency:'', amount_cents:450},
    {currency:'EUR', amount_cents:null}, {currency:'GBP', amount_cents:0}];
  assert.equal(pipelineSum(rows, 'amount_cents'), '€1 · $3 · £0 · 3 excluded');
  assert.deepEqual(summariesByCurrency('deal', rows).map(row => row.totalAmountCents), [100,300,0]);
});

it('preserves address case and punctuation in labels', () => {
  const email = 'first.Last+tag_name@sub-domain.example';
  assert.equal(formatHumanLabel(email), email);
});

it('counts incomplete related deals once even when a weighted value exists', () => {
  const rows = [{amount_cents:null, weighted_cents:0, currency:'EUR'},
    {amount_cents:800, weighted_cents:400, currency:'EUR'}];
  assert.equal(pipelineSum(rows, 'weighted_cents'), '€4 · 1 excluded');
});

it('shows the actual stage limit on overdue pipeline cards without guessing missing limits', () => {
  const deal = {days_in_stage: 19, is_rotting: true};
  assert.equal(stageAge(deal, '', 14, 'limit'), '19 days, limit 14');
  assert.equal(stageAge(deal, '', null, 'limit'), '19 days, overdue');
  assert.equal(stageAge({days_in_stage: 4}, '', 14, 'limit'), '4 days');
});
