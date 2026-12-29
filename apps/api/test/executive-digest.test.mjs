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

test('a missing revival report is different from a measured zero in USD', () => {
  const base = { ...input, currency: null };
  const missing = buildExecutivePipelineDigest(base);
  assert.equal(missing.gtm_command_center.revivable_pipeline_currency, null);
  assert.equal(missing.gtm_command_center.revivable_pipeline_cents, null);
  assert.equal(missing.gtm_command_center.ready_revivals, null);
  assert.match(missing.markdown, /Closed-Lost Revival Radar:\*\* Unavailable/);
  assert.doesNotMatch(missing.slack_summary, /0 revivals ready/);

  const measured = buildExecutivePipelineDigest({
    ...base,
    revivalRadar: { currency: 'USD', total_revivable_pipeline_cents: 0, counts: { ready_now: 0 } },
  });
  assert.equal(measured.gtm_command_center.revivable_pipeline_currency, 'USD');
  assert.equal(measured.gtm_command_center.revivable_pipeline_cents, 0);
  assert.equal(measured.gtm_command_center.ready_revivals, 0);
  assert.match(measured.markdown, /0 ready now · \$0 total revivable pipeline/);
  assert.match(measured.slack_summary, /0 revivals ready/);
});
