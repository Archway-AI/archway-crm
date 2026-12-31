import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/app.js';
import { buildGtmCommandSweepSummary, summarizeCadenceRunHealth } from '../dist/cadence-rotation.js';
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

const usdCompanies = Array.from({ length: 200 }, (_, i) => ({
  id: 'customer-' + i, name: 'Customer ' + i, currency: 'USD', arr_cents: 10_000,
}));

test('a won EUR renewal outside the 200 USD companies prevents a false 100% retention rate', () => {
  const radar = computeRenewalRadar({
    nowIso, companies: usdCompanies, deals: [{ ...euro, status: 'won', company_id: 'customer-201' }],
  });
  assert.equal(radar.customer_count, 201);
  assert.equal(radar.active_arr_cents, null);
  assert.equal(radar.implied_mrr_cents, null);
  assert.equal(radar.expansion_pipeline_cents, null);
  assert.equal(radar.renewal_pipeline_cents, null);
  assert.equal(radar.at_risk_renewal_arr_cents, null);
  assert.equal(radar.net_dollar_retention_bps, null);
  assert.match(radar.retention_unavailable_reason, /incomplete/i);
  assert.equal(radar.source_incomplete, true);
  for (const key of Object.keys(radar).filter(key => key.endsWith('_currency'))) {
    assert.equal(radar[key], null, key);
  }
});

test('mixed-currency renewals select day 9 before day 75 in either order and keep ARR unavailable', () => {
  const company = { id: 'account', name: 'Account', arr_cents: 0 };
  const usd75 = { ...renewal, company_id: company.id, amount_cents: 5_000, close_date: '2027-02-14' };
  const eur9 = { ...euro, company_id: company.id, close_date: '2026-12-10' };
  for (const deals of [[usd75, eur9], [eur9, usd75]]) {
    const radar = computeRenewalRadar({ nowIso, companies: [company], deals });
    assert.equal(radar.counts.next_30d, 1);
    assert.equal(radar.counts.total_upcoming, 1);
    assert.equal(radar.upcoming_renewals[0].deal_id, eur9.id);
    assert.equal(radar.upcoming_renewals[0].days_until_renewal, 9);
    assert.equal(radar.upcoming_renewals[0].arr_cents, null);
    assert.equal(radar.upcoming_renewals[0].currency, null);
    assert.equal(radar.renewal_pipeline_cents, null);
    assert.equal(radar.at_risk_renewal_arr_cents, null);
    const draft = buildRenewalCheckinProposal(radar.upcoming_renewals[0]);
    assert.doesNotMatch(draft.headline, /[$€]|ARR/);
    assert.doesNotMatch(draft.rationale, /[$€]|ARR/);
  }
});

test('the earliest date in the renewal window wins, with ties broken by deal id', () => {
  const company = { id: 'account', name: 'Account', arr_cents: 0 };
  const first = { ...renewal, company_id: company.id, id: 'a' };
  const other = { ...first, id: 'b', amount_cents: 20_000 };
  const old = { ...first, id: 'c', close_date: '2025-01-01', amount_cents: 30_000 };
  const undated = { ...first, id: 'd', close_date: null, amount_cents: 40_000 };
  for (const deals of [[other, first, old, undated], [undated, old, first, other]]) {
    const radar = computeRenewalRadar({ nowIso, companies: [company], deals });
    assert.equal(radar.counts.total_upcoming, 1);
    assert.equal(radar.upcoming_renewals[0].deal_id, first.id);
    assert.equal(radar.upcoming_renewals[0].arr_cents, 10_000);
    assert.equal(radar.at_risk_renewal_arr_cents, 10_000);
  }
});

for (const [scenario, selected, other, companyArr, expected] of [
  ['overdue', 5_000, { close_date: '2025-01-02', amount_cents: 100_000 }, 0, 5_000],
  ['undated', 10_000, { close_date: null, amount_cents: 40_000 }, 0, 10_000],
  ['same day', 10_000, { close_date: '2026-12-10', amount_cents: 20_000 }, 0, 10_000],
  ['later in the window', 5_000, { close_date: '2027-02-14', amount_cents: 20_000 }, 0, 5_000],
  ['recorded company ARR', 5_000, { close_date: null, amount_cents: 40_000 }, 15_000, 15_000],
]) {
  test(`renewal ARR and proposal use the selected deal or recorded company ARR in either order (${scenario})`, () => {
    const company = { id: 'account', name: 'Account', arr_cents: companyArr, currency: 'USD' };
    const a = { ...renewal, id: 'a', company_id: company.id, close_date: '2026-12-10', amount_cents: selected };
    const b = { ...a, id: 'b', ...other };
    for (const deals of [[a, b], [b, a]]) {
      const radar = computeRenewalRadar({ nowIso, companies: [company], deals });
      assert.equal(radar.counts.next_30d, 1);
      const [row] = radar.upcoming_renewals;
      assert.equal(row.deal_id, a.id);
      assert.equal(row.days_until_renewal, 9);
      assert.equal(row.arr_cents, expected);
      assert.equal(row.currency, 'USD');
      assert.equal(radar.at_risk_renewal_arr_cents, expected);
      assert.equal(radar.at_risk_renewal_arr_currency, 'USD');
      const draft = buildRenewalCheckinProposal(row);
      const label = `$${expected / 100} ARR`;
      assert.equal(draft.headline, `Renewal check-in: Account (${label}, renews in 9 days (2026-12-10))`);
      assert.ok(draft.rationale.includes(label));
      assert.doesNotMatch(draft.rationale, /\$(1,000|400|200) ARR/);
    }
  });
}

for (const field of ['renewal_date', 'contract_renewal_date', 'next_renewal_date']) {
  test(`${field} keeps the company in the forecast and proposal queue with undated deals`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(nowIso) });
    const company = { id: 'account', name: 'Account', arr_cents: 0, currency: 'USD', custom_fields: { [field]: '2026-12-10' } };
    const sole = { ...renewal, company_id: company.id, close_date: null, amount_cents: 5_000 };
    const other = { ...sole, id: 'second', amount_cents: 40_000 };
    for (const deals of [[sole], [sole, other], [other, sole]]) {
      const source = { companies: [company], deals };
      const renewals = computeRenewalRadar(source);
      const expected = deals.length === 1 ? 5_000 : null;
      assert.equal(renewals.counts.next_30d, 1);
      assert.equal(renewals.at_risk_renewal_arr_cents, expected);
      const [row] = renewals.upcoming_renewals;
      assert.equal(row.days_until_renewal, 9);
      assert.equal(row.arr_cents, expected);
      assert.equal(row.currency, expected ? 'USD' : null);
      if (expected) assert.equal(row.deal_id, sole.id);
      const digest = buildExecutivePipelineDigest({ quarter: '2026-Q4', renewals });
      const sweep = buildGtmCommandSweepSummary({
        dryRun: true, cadenceHealth: summarizeCadenceRunHealth([]), queuedRevivals: 0, queuedThreading: 0, renewals,
      });
      assert.equal(digest.kpis.upcoming_renewals_90d, 1);
      assert.equal(digest.kpis.at_risk_renewal_arr_cents, expected);
      assert.equal(sweep.counts.renewals_upcoming_90d, 1);
      assert.ok(sweep.top_actions.some(action => action.href === '/reports?tab=renewals'));

      const headlines = [];
      const query = async (sql, params) => {
        if (sql.includes('FROM public.crm_companies')) return { rows: [{ payload: source }] };
        if (sql.includes('INSERT INTO public.crm_agent_proposals')) {
          headlines.push(params[10]);
          return { rows: [{ id: 'draft' }] };
        }
        return { rows: [] };
      };
      const { app } = createCrmApp({
        repo: { pool: { connect: async () => ({ query, release() {} }) } },
        mail: new SandboxMailTransport(), auth: { standaloneToken: 'test' },
      });
      const response = await app.request('/v1/renewals/queue-proposals', {
        method: 'POST', headers: { authorization: 'Bearer test' },
      });
      assert.deepEqual(await response.json(), { ok: true, queued: 1, skipped: 0, eligible_count: 1 });
      assert.match(headlines[0], expected ? /\$50 ARR/ : /Account \(renews in 9 days/);
    }
  });
}

test('a zero-value selected renewal does not fall through to a larger standalone deal', () => {
  const company = { id: 'account', name: 'Account', arr_cents: 0 };
  const first = { ...renewal, company_id: company.id, amount_cents: 0, close_date: '2026-12-10' };
  const later = { ...renewal, company_id: company.id, id: 'later' };
  for (const deals of [[first, later], [later, first]]) {
    const radar = computeRenewalRadar({ nowIso, companies: [company], deals });
    assert.equal(radar.counts.total_upcoming, 1);
    const [row] = radar.upcoming_renewals;
    assert.equal(row.deal_id, first.id);
    assert.equal(row.arr_cents, 0);
    assert.equal(row.currency, null);
    assert.equal(radar.at_risk_renewal_arr_cents, 0);
    assert.doesNotMatch(buildRenewalCheckinProposal(row).headline, /ARR/);
  }
  const empty = computeRenewalRadar({ nowIso, companies: [company], deals: [first] });
  assert.equal(empty.counts.total_upcoming, 0);
});

test('the digest and sweep distinguish a truncated sample from a complete renewal count', () => {
  const unrelated = Array.from({ length: 300 }, (_, i) => ({ ...renewal, id: String(i), title: 'New sale' }));
  const allDeals = [...unrelated, renewal];
  for (const [deals, partial, expected] of [
    [allDeals.slice(0, 300), true, 0],
    [allDeals.slice(1), true, 1],
    [allDeals, false, 1],
  ]) {
    const renewals = computeRenewalRadar({ nowIso, companies: [], deals, source_incomplete: partial });
    const digest = buildExecutivePipelineDigest({ quarter: '2026-Q4', renewals });
    const sweep = buildGtmCommandSweepSummary({
      dryRun: true, cadenceHealth: summarizeCadenceRunHealth([]), queuedRevivals: 0, queuedThreading: 0, renewals,
    });
    assert.equal(digest.kpis.upcoming_renewals_90d, expected);
    assert.equal(sweep.counts.renewals_upcoming_90d, expected);
    assert.equal(digest.source_incomplete, partial);
    assert.equal(sweep.source_incomplete, partial);
    assert.equal(digest.kpis.renewals_incomplete, partial);
    assert.equal(sweep.counts.renewals_incomplete, partial);
    const action = sweep.top_actions.find(action => action.href === '/reports?tab=renewals');
    assert.ok(action);
    const sweepText = action.label + ' ' + action.detail;
    assert.ok(!sweep.top_actions.some(action => action.code === 'ALL_CLEAR'));
    if (partial) {
      if (expected > 0) assert.match(digest.recommended_actions.join(' '), /1 upcoming 90-day renewal in the partial sample/);
      for (const text of [digest.incomplete_reason, sweep.incomplete_reason, digest.markdown, digest.slack_summary, sweepText]) {
        assert.match(text, /renewal counts are partial.*sample limit/i);
        assert.doesNotMatch(text, /0 upcoming renewals|radar is clear/i);
      }
    } else {
      assert.match(sweepText, /1 upcoming renewal/);
      assert.equal(digest.incomplete_reason, null);
      assert.equal(sweep.incomplete_reason, null);
      assert.match(digest.markdown, /1 upcoming renewal/);
      assert.doesNotMatch(digest.markdown + digest.slack_summary + sweepText, /partial|sample limit/i);
    }
  }
});

test('the original source_incomplete flag warns even without a reason from the source', () => {
  const renewals = { counts: { total_upcoming: 0 }, source_incomplete: true };
  const digest = buildExecutivePipelineDigest({ quarter: '2026-Q4', renewals });
  assert.match(digest.markdown, /renewal counts are partial/i);
  assert.doesNotMatch(digest.markdown, /0 upcoming renewals/);
});

test('a missing renewal source cannot produce an all-clear or a measured zero in the digest', () => {
  const digest = buildExecutivePipelineDigest({ quarter: '2026-Q4', renewals: null });
  const sweep = buildGtmCommandSweepSummary({
    dryRun: true, cadenceHealth: summarizeCadenceRunHealth([]), queuedRevivals: 0, queuedThreading: 0, renewals: null,
  });
  assert.match(digest.markdown, /Renewal counts are unavailable/);
  assert.doesNotMatch(digest.markdown, /0 upcoming renewals/);
  assert.ok(sweep.top_actions.some(action => /Renewal counts are unavailable/.test(action.detail)));
  assert.ok(!sweep.top_actions.some(action => action.code === 'ALL_CLEAR'));
});
