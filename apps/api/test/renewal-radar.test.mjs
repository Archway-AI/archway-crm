import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildExecutivePipelineDigest } from '../dist/executive-digest.js';
import { buildRenewalCheckinProposal, computeRenewalRadar } from '../dist/renewal-radar.js';

const nowIso = '2026-12-01T00:00:00Z';
const renewal = {
  id: 'first', title: 'Annual renewal', stage_slug: 'proposal', status: 'open',
  close_date: '2026-12-15', amount_cents: 10_000, currency: 'USD',
};
const euro = { ...renewal, id: 'second', currency: 'EUR' };
const expansion = { ...renewal, id: 'third', title: 'Seat expansion' };

test('USD 100 and EUR 100 stay separate in renewal totals, drafts and the digest', () => {
  const radar = computeRenewalRadar({ nowIso, companies: [], deals: [renewal, euro, expansion] });
  assert.equal(radar.renewal_pipeline_cents, null);
  assert.equal(radar.renewal_pipeline_currency, null);
  assert.equal(radar.at_risk_renewal_arr_cents, null);
  assert.equal(radar.at_risk_renewal_arr_currency, null);
  assert.equal(radar.expansion_pipeline_cents, 10_000);
  assert.equal(radar.expansion_pipeline_currency, 'USD');
  assert.equal(radar.counts.next_30d, 2);
  assert.equal(radar.counts.open_renewals, 2);
  const item = radar.upcoming_renewals.find(row => row.deal_id === euro.id);
  assert.equal(item.currency, 'EUR');
  const draft = buildRenewalCheckinProposal(item);
  assert.match(draft.headline, /€100 ARR/);
  assert.match(draft.rationale, /€100 ARR/);
  const digest = buildExecutivePipelineDigest({ quarter: '2026-Q4', currency: 'USD', renewals: radar });
  assert.equal(digest.kpis.at_risk_renewal_arr_cents, null);
  assert.match(digest.markdown, /2 upcoming renewals \(Unavailable at risk\)/);
});

test('only amounts contributing to each measure affect its currency', () => {
  const radar = computeRenewalRadar({
    nowIso, companies: [{ id: 'active', name: 'Active', arr_cents: 12_000, currency: 'GBP' }],
    deals: [euro, { ...renewal, close_date: '2027-01-31' }, expansion, { ...expansion, id: 'fourth', currency: 'CAD' }],
  });
  assert.equal(radar.expansion_pipeline_cents, null);
  assert.equal(radar.expansion_pipeline_currency, null);
  assert.equal(radar.counts.open_expansions, 2);
  assert.equal(radar.renewal_pipeline_cents, null);
  assert.equal(radar.at_risk_renewal_arr_cents, 10_000);
  assert.equal(radar.at_risk_renewal_arr_currency, 'EUR');
  assert.equal(radar.active_arr_cents, 12_000);
  assert.equal(radar.active_arr_currency, 'GBP');
  assert.equal(radar.implied_mrr_cents, 1_000);
  assert.equal(radar.implied_mrr_currency, 'GBP');
  assert.equal(radar.net_dollar_retention_bps, 10_000);
  const digest = buildExecutivePipelineDigest({ quarter: '2026-Q4', currency: 'USD', renewals: radar });
  assert.match(digest.markdown, /£120 ARR \(£10\/mo MRR\)/);
  assert.match(digest.markdown, /€100 at risk/);
  assert.equal(digest.kpis.at_risk_renewal_arr_currency, 'EUR');
});

test('company renewals label ARR with its source currency and never compare incompatible balances', () => {
  const company = { id: 'account', name: 'Account', currency: 'GBP', arr_cents: 9_000 };
  const deal = { ...euro, company_id: company.id, recurring_arr_cents: 13_000 };
  const radar = computeRenewalRadar({ nowIso, companies: [company], deals: [deal] });
  assert.equal(radar.renewal_pipeline_currency, 'EUR');
  assert.equal(radar.renewal_pipeline_cents, 13_000);
  assert.equal(radar.upcoming_renewals[0].currency, 'GBP');
  assert.equal(radar.upcoming_renewals[0].arr_cents, 9_000);
  const fallback = computeRenewalRadar({ nowIso, companies: [{ ...company, arr_cents: 0 }], deals: [deal] });
  assert.equal(fallback.upcoming_renewals[0].currency, 'EUR');
  assert.equal(fallback.upcoming_renewals[0].arr_cents, 13_000);
  const mixed = computeRenewalRadar({ nowIso, companies: [company], deals: [deal, { ...deal, id: 'won', status: 'won' }] });
  assert.equal(mixed.active_arr_cents, null);
  assert.equal(mixed.implied_mrr_cents, null);
  assert.equal(mixed.net_dollar_retention_bps, null);
  assert.equal(mixed.counts.total_upcoming, 1);
  assert.equal(mixed.upcoming_renewals[0].arr_cents, null);
  assert.equal(mixed.at_risk_renewal_arr_cents, null);
});

test('missing currency keeps the renewal and produces a neutral proposal', () => {
  const radar = computeRenewalRadar({ nowIso, companies: [], deals: [{ ...renewal, currency: null }] });
  assert.equal(radar.counts.total_upcoming, 1);
  assert.equal(radar.renewal_pipeline_cents, null);
  assert.equal(radar.at_risk_renewal_arr_cents, null);
  const draft = buildRenewalCheckinProposal(radar.upcoming_renewals[0]);
  assert.doesNotMatch(draft.headline, /\$|ARR|100/);
  assert.match(draft.headline, /renews in 14 days/);
  assert.doesNotMatch(draft.rationale, /\$|ARR|100/);
});

test('same-currency renewals retain known amounts and stable currency codes', () => {
  const radar = computeRenewalRadar({ nowIso, companies: [], deals: [euro, { ...renewal, currency: ' eur ' }] });
  assert.equal(radar.renewal_pipeline_cents, 20_000);
  assert.equal(radar.renewal_pipeline_currency, 'EUR');
  assert.equal(radar.at_risk_renewal_arr_cents, 20_000);
  assert.equal(radar.at_risk_renewal_arr_currency, 'EUR');
  assert.equal(radar.expansion_pipeline_cents, 0);
});
