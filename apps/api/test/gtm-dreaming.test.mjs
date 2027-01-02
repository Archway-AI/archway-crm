import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeOriginBucketAnalytics } from '../dist/gtm-router.js';
import { computeClosedLostRevivalRadar } from '../dist/revival-and-evidence.js';
import {
  buildMultiThreadProposal,
  computeBuyingCommitteeThreadingGaps,
  synthesizeGtmDreamingProposal,
} from '../dist/gtm-dreaming.js';
import { buildExecutivePipelineDigest } from '../dist/executive-digest.js';

describe('Wave T GTM Knowledge Dreaming & Buying Committee Threading Gaps', () => {
  it('flags high-value single-threaded deals and missing late-stage executive buyers', () => {
    const report = computeBuyingCommitteeThreadingGaps(
      [
        {
          id: 'd1',
          title: 'Northstar Enterprise Rollout',
          stage_slug: 'negotiation',
          amount_cents: 8_500_000,
          close_date: '2027-01-30',
          company_id: 'c1',
          company_name: 'Northstar Roasters',
          owner_id: 'alice',
          primary_person_id: 'p1',
          linked_people: [{ person_id: 'p1', role: 'evaluator' }],
        },
        {
          id: 'd2',
          title: 'Healthy Multi-Threaded Deal',
          stage_slug: 'proposal',
          amount_cents: 5_000_000,
          close_date: '2027-02-15',
          company_id: 'c2',
          company_name: 'Pacific Craft',
          owner_id: 'alice',
          primary_person_id: 'p2',
          linked_people: [
            { person_id: 'p2', role: 'champion' },
            { person_id: 'p3', role: 'economic_buyer' },
          ],
        },
        {
          id: 'd3',
          title: 'Small Self-Serve Pilot',
          stage_slug: 'discovery',
          amount_cents: 600_000,
          close_date: '2027-01-20',
          company_id: 'c3',
          company_name: 'Tiny Co',
          owner_id: 'marcus',
          primary_person_id: 'p4',
          linked_people: [],
        },
      ],
      { minAmountCents: 2_500_000 },
    );

    assert.equal(report.open_deals_evaluated, 3);
    assert.equal(report.single_threaded_count, 1);
    assert.equal(report.missing_champion_count, 1);
    assert.equal(report.at_risk_pipeline_cents, 8_500_000);
    assert.equal(report.gaps.length, 1);
    assert.equal(report.gaps[0].severity, 'high');
    assert.ok(report.gaps[0].gap_codes.includes('SINGLE_THREADED'));
    assert.ok(report.gaps[0].gap_codes.includes('MISSING_CHAMPION'));
    assert.ok(report.gaps[0].gap_codes.includes('MISSING_ECONOMIC_BUYER'));

    const draft = buildMultiThreadProposal(report.gaps[0]);
    assert.match(draft.headline, /Northstar Roasters/);
    assert.match(draft.draftReplyText, /Buyer Room/);
  });

  it('synthesizes a diffable GTM Knowledge Dreaming proposal for knowledge/workspace/gtm-learnings.md', () => {
    const source = {
      people: [
        {
          id: 'p1',
          primary_email_norm: 'a@acme.io',
          first_name: 'Alice',
          last_name: 'Kim',
          company_id: 'c1',
          custom_fields: { origin_bucket: 'linkedin_post_engager', gtm_motion_lane: 'HIGH', gtm_promoted: true },
          created_at: '2026-11-01T00:00:00.000Z',
        },
      ],
      companies: [
        { id: 'c1', name: 'Acme', domain_norm: 'acme.io', custom_fields: {}, created_at: '2026-11-01T00:00:00.000Z' },
      ],
      deals: [
        {
          id: 'd1',
          title: 'Acme Annual',
          stage_slug: 'closed_won',
          status: 'won',
          amount_cents: 6_000_000,
          company_id: 'c1',
          primary_person_id: 'p1',
          custom_fields: { origin_bucket: 'linkedin_post_engager', deal_outcome: 'won', time_in_motion_days: 16 },
          created_at: '2026-11-02T00:00:00.000Z',
          updated_at: '2026-11-18T00:00:00.000Z',
        },
      ],
    };
    const ob = computeOriginBucketAnalytics(source);
    const rev = computeClosedLostRevivalRadar(source);
    const proposal = synthesizeGtmDreamingProposal({
      originBuckets: ob,
      revivalRadar: rev,
      existingMarkdown: '# Workspace GTM Learnings (Dreaming Loop)\n\nOld summary.',
    });

    assert.equal(proposal.target_path, 'knowledge/workspace/gtm-learnings.md');
    assert.equal(proposal.changed, true);
    assert.ok(proposal.lines_added > 5);
    assert.ok(proposal.lines_removed >= 1);
    assert.match(proposal.content_markdown, /LinkedIn Post Engager/);
    assert.match(proposal.diff_preview, /\+ /);
  });

  it('Wave 17B P0-5B: USD 30,000 + JPY 3,000,000 never sums to $60,000; preserves per-currency totals without FX and converts accurately with FX', () => {
    const mixedRows = [
      {
        id: 'd_usd',
        title: 'US Enterprise Deal',
        stage_slug: 'proposal',
        amount_cents: 3_000_000,
        currency: 'USD',
        close_date: '2027-02-01',
        company_id: 'c_us',
        company_name: 'US Corp',
        owner_id: 'alice',
        primary_person_id: 'p_us',
        linked_people: [],
      },
      {
        id: 'd_jpy',
        title: 'Tokyo Enterprise Deal',
        stage_slug: 'proposal',
        amount_cents: 3_000_000,
        currency: 'JPY',
        close_date: '2027-02-01',
        company_id: 'c_jp',
        company_name: 'Tokyo Corp',
        owner_id: 'alice',
        primary_person_id: 'p_jp',
        linked_people: [],
      },
    ];

    // Without FX rates: withhold consolidated total, keep exact per-currency totals
    const noFx = computeBuyingCommitteeThreadingGaps(mixedRows, { displayLimit: 1 });
    assert.equal(noFx.single_threaded_count, 2, 'Aggregates full population before displayLimit');
    assert.equal(noFx.gaps.length, 1);
    assert.equal(noFx.at_risk_pipeline_cents, null);
    assert.equal(noFx.currency, null);
    assert.deepEqual(noFx.totals_by_currency, { JPY: 3_000_000, USD: 3_000_000 });
    assert.deepEqual(noFx.missing_fx_pairs, ['JPY->USD']);

    const ob = computeOriginBucketAnalytics({ fx: [], people: [], companies: [], deals: [] });
    const dream = synthesizeGtmDreamingProposal({ originBuckets: ob, threadingGaps: noFx });
    const dreamText = `${dream.highlights.join('\n')}\n${dream.content_markdown}`;
    assert.doesNotMatch(dreamText, /\$60,000/);
    assert.match(dreamText, /\$30,000/);
    assert.match(dreamText, /¥3,000,000/);

    const digest = buildExecutivePipelineDigest({
      quarter: '2027-Q1',
      currency: 'USD',
      threadingGaps: noFx,
      dreamingProposal: dream,
    });
    assert.equal(digest.gtm_command_center.threading_at_risk_cents, null);
    assert.deepEqual(digest.gtm_command_center.threading_at_risk_by_currency, { JPY: 3_000_000, USD: 3_000_000 });
    assert.doesNotMatch(digest.markdown, /\$60,000/);
    assert.match(digest.markdown, /\$30,000 \+ ¥3,000,000/);

    // With USD -> JPY = 150 FX rate: JPY 3,000,000 = USD 20,000 -> total USD 50,000 (5,000,000 cents)
    const withFx = computeBuyingCommitteeThreadingGaps(mixedRows, {
      minAmountCents: 1_000_000,
      targetCurrency: 'USD',
      fxRates: [{ from_currency: 'USD', to_currency: 'JPY', rate_micros: 150_000_000 }],
    });
    assert.equal(withFx.currency, 'USD');
    assert.equal(withFx.at_risk_pipeline_cents, 5_000_000);
    assert.deepEqual(withFx.totals_by_currency, { JPY: 3_000_000, USD: 3_000_000 });
    assert.deepEqual(withFx.missing_fx_pairs, []);
  });
});
