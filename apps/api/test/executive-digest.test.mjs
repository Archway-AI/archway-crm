import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildExecutivePipelineDigest } from '../dist/executive-digest.js';

const input = {
  quarter: '2026-Q4',
  currency: 'USD',
  forecast: { totals: { pipeline_cents: 90_000, weighted_pipeline_cents: 60_000, closed_won_cents: 30_000 } },
};

test('mixed-currency revenue stays unavailable even when the quarterly forecast has amounts', () => {
  const digest = buildExecutivePipelineDigest({
    ...input,
    measures: { open_pipeline_cents: null, weighted_pipeline_cents: null, closed_won_revenue_cents: null },
  });
  assert.equal(digest.kpis.open_pipeline_cents, null);
  assert.equal(digest.kpis.weighted_pipeline_cents, null);
  assert.equal(digest.kpis.closed_won_cents, null);
  for (const text of [digest.headline, digest.slack_summary, digest.markdown]) {
    assert.match(text, /Unavailable Closed Won/);
    assert.match(text, /Unavailable Weighted Pipeline/);
  }
  assert.match(digest.markdown, /Unavailable open · Unavailable weighted/);
});

test('only omitted revenue measures use forecast amounts', () => {
  const digest = buildExecutivePipelineDigest({
    ...input,
    measures: { open_pipeline_cents: 0, weighted_pipeline_cents: null },
  });
  assert.equal(digest.kpis.open_pipeline_cents, 0);
  assert.equal(digest.kpis.weighted_pipeline_cents, null);
  assert.equal(digest.kpis.closed_won_cents, 30_000);
  const fallback = buildExecutivePipelineDigest(input);
  assert.equal(fallback.kpis.open_pipeline_cents, 90_000);
  assert.equal(fallback.kpis.weighted_pipeline_cents, 60_000);
});
