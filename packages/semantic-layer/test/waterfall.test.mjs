import assert from 'node:assert/strict';
import test from 'node:test';
import { computePipelineWaterfall } from '../dist/index.js';

test('computePipelineWaterfall reconciles beginning + new + expanded - contracted - won - lost === ending to exact integer cents', () => {
  const start = [
    { deal_id: 'd1', pipeline_slug: 'wholesale', stage_slug: 'proposal', status: 'open', amount_cents: 5_000_000, probability_bps: 6000 },
    { deal_id: 'd2', pipeline_slug: 'wholesale', stage_slug: 'negotiation', status: 'open', amount_cents: 8_000_000, probability_bps: 8000 },
    { deal_id: 'd3', pipeline_slug: 'wholesale', stage_slug: 'qualification', status: 'open', amount_cents: 3_000_000, probability_bps: 2000 },
    { deal_id: 'd4', pipeline_slug: 'wholesale', stage_slug: 'proposal', status: 'open', amount_cents: 4_000_000, probability_bps: 5000 },
  ];

  const end = [
    // d1 expanded by $10k and stays open
    { deal_id: 'd1', pipeline_slug: 'wholesale', stage_slug: 'negotiation', status: 'open', amount_cents: 6_000_000, probability_bps: 8500 },
    // d2 closed won with $5k upsell
    { deal_id: 'd2', pipeline_slug: 'wholesale', stage_slug: 'closed_won', status: 'won', amount_cents: 8_500_000, probability_bps: 10000 },
    // d3 closed lost
    { deal_id: 'd3', pipeline_slug: 'wholesale', stage_slug: 'closed_lost', status: 'lost', amount_cents: 3_000_000, probability_bps: 0 },
    // d4 contracted by $10k and stays open
    { deal_id: 'd4', pipeline_slug: 'wholesale', stage_slug: 'proposal', status: 'open', amount_cents: 3_000_000, probability_bps: 5000 },
    // d5 newly added open pipeline
    { deal_id: 'd5', pipeline_slug: 'wholesale', stage_slug: 'qualification', status: 'open', amount_cents: 4_500_000, probability_bps: 2000 },
  ];

  const w = computePipelineWaterfall('2026-12-01', '2026-12-22', start, end, 'wholesale');
  assert.equal(w.reconciled, true);
  assert.equal(w.beginningOpenCents, 20_000_000);
  assert.equal(w.newPipelineCents, 4_500_000);
  assert.equal(w.expandedCents, 1_500_000);
  assert.equal(w.contractedCents, 1_000_000);
  assert.equal(w.closedWonCents, 8_500_000);
  assert.equal(w.closedLostCents, 3_000_000);
  assert.equal(w.endingOpenCents, 13_500_000);
});

const deal = (id, amount, currency, status = 'open', pipeline = 'sales') => ({
  deal_id: id, pipeline_slug: pipeline, stage_slug: 'proposal', status, amount_cents: amount,
  currency, probability_bps: 5000,
});
const bridge = (start, end, pipeline) => computePipelineWaterfall('2026-12-01', '2026-12-02', start, end, pipeline);
function assertMixed(report) {
  assert.equal(report.reconciled, false);
  assert.equal(report.unavailableReason, 'mixed_currencies');
  for (const key of ['beginningOpenCents', 'newPipelineCents', 'expandedCents', 'contractedCents',
    'closedWonCents', 'closedLostCents', 'endingOpenCents']) assert.equal(report[key], null, key);
}

test('a mixed pipeline cannot reconcile raw amounts, even when both days have the same deals', () => {
  const rows = [deal('a', 10000, 'USD'), deal('b', 5000, 'GBP')];
  const report = bridge(rows, rows);
  assertMixed(report);
  assert.deepEqual(report.dealMovements, { added: 0, expanded: 0, contracted: 0, won: 0, lost: 0 });
});

test('a currency switch cannot establish expansion or contraction, including on the day of a win', () => {
  for (const status of ['open', 'won']) {
    const report = bridge([deal('a', 10000, 'USD')], [deal('a', 11000, 'GBP', status)]);
    assertMixed(report);
    assert.equal(report.dealMovements.expanded, null);
    assert.equal(report.dealMovements.contracted, null);
    assert.equal(report.dealMovements.won, status === 'won' ? 1 : 0);
  }
});

test('only amounts in the selected pipeline and reporting window affect currency comparability', () => {
  const gbp = deal('a', 501, 'GBP');
  const unrelated = [deal('b', 250, 'USD', 'won'), deal('c', 900, 'EUR', 'open', 'retail')];
  const report = bridge([gbp, ...unrelated], [{ ...gbp, amount_cents: 750 }, ...unrelated], 'sales');
  assert.equal(report.beginningOpenCents, 501);
  assert.equal(report.expandedCents, 249);
  assert.equal(report.endingOpenCents, 750);
  assert.equal(report.reconciled, true);
});

test('a zero-valued open deal still has a lifecycle and can close or expand', () => {
  const rows = ['a', 'b', 'c'].map(id => deal(id, 0, 'USD'));
  const report = bridge(rows, [deal('a', 10, 'USD'), deal('b', 0, 'USD', 'won'),
    deal('c', 0, 'USD', 'lost'), deal('d', 0, 'USD')]);
  assert.deepEqual(report.dealMovements, { added: 1, expanded: 1, contracted: 0, won: 1, lost: 1 });
  assert.equal(report.newPipelineCents, 0);
  assert.equal(report.expandedCents, 10);
  assert.equal(report.reconciled, true);
});
