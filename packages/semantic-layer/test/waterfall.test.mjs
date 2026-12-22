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
