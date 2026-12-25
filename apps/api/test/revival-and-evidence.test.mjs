import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeOriginBucketAnalytics } from '../dist/gtm-router.js';
import {
  buildRevivalCheckinProposal,
  buildZeroPiiEvidenceDrop,
  computeClosedLostRevivalRadar,
  extractRevivalTimingCue,
} from '../dist/revival-and-evidence.js';

describe('Wave R Closed-Lost Revival Radar & Zero-PII Evidence Drop', () => {
  it('parses quarter, contract duration, and month cues into optimal revival dates', () => {
    const now = new Date('2026-12-25T12:00:00.000Z');
    const qCue = extractRevivalTimingCue(
      'Locked into HubSpot until Q3 2027 renewal.',
      '2026-12-20T00:00:00.000Z',
      now,
    );
    assert.equal(qCue.confidence, 'high');
    assert.equal(qCue.targetEventDateIso, '2027-07-01');
    assert.equal(qCue.revivalDateIso, '2027-05-17');

    const durCue = extractRevivalTimingCue(
      'Just signed an 18-month Salesforce Enterprise agreement last month.',
      '2026-10-01T00:00:00.000Z',
      now,
    );
    assert.equal(durCue.confidence, 'high');
    assert.equal(durCue.targetEventDateIso, '2028-04-01');
    assert.match(durCue.cue, /18 months/);

    const monthCue = extractRevivalTimingCue(
      'Budget frozen until March 2027 planning.',
      '2026-12-15T00:00:00.000Z',
      now,
    );
    assert.equal(monthCue.targetEventDateIso, '2027-03-01');
    assert.equal(monthCue.revivalDateIso, '2027-01-15');
  });

  it('computes Closed-Lost Revival Radar, skips companies with live open deals, and builds HITL drafts', () => {
    const radar = computeClosedLostRevivalRadar(
      {
        people: [
          {
            id: 'p1',
            primary_email_norm: 'maya@cascade.io',
            first_name: 'Maya',
            last_name: 'Patel',
            company_id: 'c1',
            custom_fields: { origin_bucket: 'linkedin_post_engager' },
            created_at: '2026-09-01T00:00:00.000Z',
          },
        ],
        companies: [
          { id: 'c1', name: 'Cascade Food Group', domain_norm: 'cascade.io', custom_fields: {}, created_at: '2026-09-01T00:00:00.000Z' },
          { id: 'c2', name: 'Active Reengaged Co', domain_norm: 'active.io', custom_fields: {}, created_at: '2026-09-01T00:00:00.000Z' },
        ],
        deals: [
          {
            id: 'd1',
            title: 'Cascade Annual',
            stage_slug: 'closed_lost',
            status: 'lost',
            amount_cents: 4_800_000,
            company_id: 'c1',
            primary_person_id: 'p1',
            custom_fields: {
              deal_outcome: 'lost',
              origin_bucket: 'linkedin_post_engager',
              reason_for_loss: 'Budget freeze until February 2027.',
              competitor: 'HubSpot',
              outcome_recorded_at: '2026-11-10T00:00:00.000Z',
            },
            created_at: '2026-10-01T00:00:00.000Z',
            updated_at: '2026-11-10T00:00:00.000Z',
          },
          {
            id: 'd2-lost',
            title: 'Active Co Old Lost',
            stage_slug: 'closed_lost',
            status: 'lost',
            amount_cents: 2_000_000,
            company_id: 'c2',
            primary_person_id: null,
            custom_fields: {
              deal_outcome: 'lost',
              reason_for_loss: 'Revisit in Q1 2027.',
              outcome_recorded_at: '2026-10-01T00:00:00.000Z',
            },
            created_at: '2026-09-10T00:00:00.000Z',
            updated_at: '2026-10-01T00:00:00.000Z',
          },
          {
            id: 'd2-open',
            title: 'Active Co New Deal',
            stage_slug: 'proposal',
            status: 'open',
            amount_cents: 3_000_000,
            company_id: 'c2',
            primary_person_id: null,
            custom_fields: {},
            created_at: '2026-12-20T00:00:00.000Z',
            updated_at: '2026-12-20T00:00:00.000Z',
          },
        ],
      },
      { nowIso: '2026-12-25T00:00:00.000Z' },
    );

    assert.equal(radar.total_revivable_deals, 1);
    assert.equal(radar.counts.ready_now, 1);
    assert.equal(radar.items[0].company_name, 'Cascade Food Group');
    assert.equal(radar.items[0].priority, 'high');

    const draft = buildRevivalCheckinProposal(radar.items[0]);
    assert.match(draft.headline, /Cascade Food Group/);
    assert.match(draft.draftReplyText, /HubSpot/);
  });

  it('generates a strictly zero-PII Evidence Drop Markdown & LinkedIn brief', () => {
    const source = {
      people: [
        {
          id: 'p1',
          primary_email_norm: 'secret.buyer@confidentialcorp.com',
          first_name: 'Secret',
          last_name: 'Buyer',
          company_id: 'c1',
          custom_fields: { origin_bucket: 'linkedin_post_engager', gtm_motion_lane: 'HIGH', gtm_promoted: true },
          created_at: '2026-11-01T00:00:00.000Z',
        },
        {
          id: 'p2',
          primary_email_norm: 'cold@othercorp.com',
          first_name: 'Cold',
          last_name: 'Lead',
          company_id: 'c2',
          custom_fields: { origin_bucket: 'cold_outbound', gtm_motion_lane: 'LOW' },
          created_at: '2026-11-02T00:00:00.000Z',
        },
      ],
      companies: [
        { id: 'c1', name: 'ConfidentialCorp Inc', domain_norm: 'confidentialcorp.com', custom_fields: {}, created_at: '2026-11-01T00:00:00.000Z' },
        { id: 'c2', name: 'OtherCorp LLC', domain_norm: 'othercorp.com', custom_fields: {}, created_at: '2026-11-02T00:00:00.000Z' },
      ],
      deals: [
        {
          id: 'd1',
          title: 'ConfidentialCorp Enterprise Deal',
          stage_slug: 'closed_won',
          status: 'won',
          amount_cents: 8_000_000,
          company_id: 'c1',
          primary_person_id: 'p1',
          custom_fields: { origin_bucket: 'linkedin_post_engager', deal_outcome: 'won', time_in_motion_days: 15 },
          created_at: '2026-11-02T00:00:00.000Z',
          updated_at: '2026-11-17T00:00:00.000Z',
        },
        {
          id: 'd2',
          title: 'OtherCorp Pilot',
          stage_slug: 'closed_lost',
          status: 'lost',
          amount_cents: 2_000_000,
          company_id: 'c2',
          primary_person_id: 'p2',
          custom_fields: {
            origin_bucket: 'cold_outbound',
            deal_outcome: 'lost',
            reason_for_loss: 'Signed an 18-month contract with HubSpot via secret.buyer@confidentialcorp.com.',
            competitor: 'HubSpot',
            time_in_motion_days: 35,
            outcome_recorded_at: '2026-12-07T00:00:00.000Z',
          },
          created_at: '2026-11-02T00:00:00.000Z',
          updated_at: '2026-12-07T00:00:00.000Z',
        },
      ],
    };

    const originBuckets = computeOriginBucketAnalytics(source);
    const revivalRadar = computeClosedLostRevivalRadar(source, { nowIso: '2026-12-25T00:00:00.000Z' });
    const drop = buildZeroPiiEvidenceDrop({
      quarter: '2026-Q4',
      originBuckets,
      revivalRadar,
      measures: { quote_acceptance_rate_bps: 7500 },
    });

    assert.equal(drop.zero_pii_verified, true);
    assert.equal(drop.stats.top_bucket_label, 'LinkedIn Post Engager');
    assert.equal(drop.loss_themes[0].theme, 'Incumbent Contract Lock-in');
    // Verify ZERO customer PII leaks anywhere in Markdown or LinkedIn post
    for (const output of [drop.markdown, drop.linkedin_post, drop.headline]) {
      assert.doesNotMatch(output, /ConfidentialCorp/i);
      assert.doesNotMatch(output, /OtherCorp/i);
      assert.doesNotMatch(output, /secret\.buyer@/i);
      assert.doesNotMatch(output, /cold@othercorp/i);
    }
  });
});
