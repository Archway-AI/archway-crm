import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeOriginBucketAnalytics } from '../dist/gtm-router.js';
import { computeClosedLostRevivalRadar } from '../dist/revival-and-evidence.js';
import {
  buildMultiThreadProposal,
  computeBuyingCommitteeThreadingGaps,
  synthesizeGtmDreamingProposal,
} from '../dist/gtm-dreaming.js';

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
});
