import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeGtmRouterDecision,
  computeOriginBucketAnalytics,
  computeTimeInMotionDays,
  mergeImmutableOriginBucket,
} from '../dist/gtm-router.js';

describe('Wave Q Middle-Out GTM Router, Immutable Origin Bucket & Return Stroke', () => {
  it('locks origin_bucket immutably on first capture and appends multi-touch history on subsequent captures', () => {
    const first = mergeImmutableOriginBucket({}, 'linkedin_post_engager', {
      eventType: 'liked_founder_post',
      signalScore: 52,
      nowIso: '2026-12-01T10:00:00.000Z',
    });
    assert.equal(first.origin_bucket, 'linkedin_post_engager');
    assert.equal(first.origin_locked, false);
    assert.equal(first.capture_event_count, 1);
    assert.equal(first.distinct_bucket_count, 1);

    const second = mergeImmutableOriginBucket(first.custom_fields, 'website_intent', {
      eventType: 'viewed_pricing',
      signalScore: 84,
      sourceUrl: 'https://www.archwayai.com/pricing',
      nowIso: '2026-12-05T15:30:00.000Z',
    });
    assert.equal(second.origin_bucket, 'linkedin_post_engager');
    assert.equal(second.origin_locked, true);
    assert.equal(second.origin_captured_at, '2026-12-01T10:00:00.000Z');
    assert.equal(second.capture_event_count, 2);
    assert.equal(second.distinct_bucket_count, 2);
    assert.equal(second.custom_fields.latest_capture_bucket, 'website_intent');
  });

  it('dynamically promotes a LOW/MID lead into HIGH when a cross-bucket high-intent signal arrives', () => {
    const initial = computeGtmRouterDecision({
      originBucket: 'linkedin_connection',
      latestBucket: 'linkedin_connection',
      email: 'alex@gmail.com',
      title: 'Product Specialist',
      distinctBucketCount: 1,
      captureEventCount: 1,
      previousMotionLane: null,
    });
    assert.equal(initial.motion_lane, 'LOW');
    assert.equal(initial.promoted, false);

    const promoted = computeGtmRouterDecision({
      originBucket: 'linkedin_connection',
      latestBucket: 'pricing_estimator',
      email: 'maya@northstar.io',
      title: 'VP of Revenue Operations',
      industry: 'B2B SaaS',
      companyName: 'Northstar Labs',
      firstName: 'Maya',
      estimatedBudgetCents: 6_000_000,
      distinctBucketCount: 2,
      captureEventCount: 2,
      previousMotionLane: initial.motion_lane,
      priorScore: initial.total_score,
    });
    assert.equal(promoted.motion_lane, 'HIGH');
    assert.equal(promoted.promoted, true);
    assert.ok(promoted.total_score >= 80);
    assert.match(promoted.slack_alert_text, /PROMOTED LOW to HIGH/);
    assert.match(promoted.slack_alert_text, /LinkedIn New Connection/);
  });

  it('computes origin-bucket ROI, time in motion, lane calibration alerts, and buyer-verbatim loss reasons', () => {
    assert.equal(computeTimeInMotionDays('2026-11-01T00:00:00.000Z', '2026-11-21T00:00:00.000Z'), 20);

    const report = computeOriginBucketAnalytics({
      people: [
        {
          id: 'p1',
          primary_email_norm: 'a@acme.io',
          first_name: 'Alice',
          last_name: 'Kim',
          company_id: 'c1',
          custom_fields: {
            origin_bucket: 'linkedin_post_engager',
            gtm_motion_lane: 'HIGH',
            gtm_promoted: true,
            first_seen_at: '2026-11-01T00:00:00.000Z',
          },
          created_at: '2026-11-01T00:00:00.000Z',
        },
        {
          id: 'p2',
          primary_email_norm: 'b@beta.io',
          first_name: 'Bob',
          last_name: 'Lee',
          company_id: 'c2',
          custom_fields: {
            origin_bucket: 'linkedin_post_engager',
            gtm_motion_lane: 'MID',
            first_seen_at: '2026-11-05T00:00:00.000Z',
          },
          created_at: '2026-11-05T00:00:00.000Z',
        },
        {
          id: 'p3',
          primary_email_norm: 'c@cold.io',
          first_name: 'Cara',
          last_name: 'Ng',
          company_id: 'c3',
          custom_fields: {
            origin_bucket: 'cold_outbound',
            gtm_motion_lane: 'HIGH',
            first_seen_at: '2026-10-01T00:00:00.000Z',
          },
          created_at: '2026-10-01T00:00:00.000Z',
        },
        {
          id: 'p4',
          primary_email_norm: 'd@cold.io',
          first_name: 'Dan',
          last_name: 'Wu',
          company_id: null,
          custom_fields: { origin_bucket: 'cold_outbound', gtm_motion_lane: 'LOW' },
          created_at: '2026-10-10T00:00:00.000Z',
        },
        {
          id: 'p5',
          primary_email_norm: 'e@web.io',
          first_name: 'Eva',
          last_name: 'Roy',
          company_id: null,
          custom_fields: { origin_bucket: 'website_form', gtm_motion_lane: 'LOW' },
          created_at: '2026-10-12T00:00:00.000Z',
        },
      ],
      companies: [
        { id: 'c1', name: 'Acme', domain_norm: 'acme.io', custom_fields: {}, created_at: '2026-11-01T00:00:00.000Z' },
        { id: 'c2', name: 'Beta', domain_norm: 'beta.io', custom_fields: {}, created_at: '2026-11-05T00:00:00.000Z' },
        { id: 'c3', name: 'ColdCo', domain_norm: 'cold.io', custom_fields: {}, created_at: '2026-10-01T00:00:00.000Z' },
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
          custom_fields: {
            origin_bucket: 'linkedin_post_engager',
            deal_outcome: 'won',
            time_in_motion_days: 18,
          },
          created_at: '2026-11-03T00:00:00.000Z',
          updated_at: '2026-11-21T00:00:00.000Z',
        },
        {
          id: 'd2',
          title: 'ColdCo Pilot',
          stage_slug: 'closed_lost',
          status: 'lost',
          amount_cents: 2_400_000,
          company_id: 'c3',
          primary_person_id: 'p3',
          custom_fields: {
            origin_bucket: 'cold_outbound',
            deal_outcome: 'lost',
            reason_for_loss: 'We already signed an 18-month HubSpot Enterprise renewal last month.',
            competitor: 'HubSpot',
            time_in_motion_days: 34,
            outcome_recorded_at: '2026-11-04T00:00:00.000Z',
          },
          created_at: '2026-10-02T00:00:00.000Z',
          updated_at: '2026-11-04T00:00:00.000Z',
        },
      ],
    });

    assert.equal(report.motion_lanes.total_routed, 5);
    assert.equal(report.motion_lanes.high_count, 2);
    assert.equal(report.motion_lanes.high_share_pct, 40);
    assert.equal(report.motion_lanes.promoted_count, 1);
    assert.equal(report.buckets[0].bucket, 'linkedin_post_engager');
    assert.equal(report.buckets[0].won_revenue_cents, 6_000_000);
    assert.equal(report.buckets[0].revenue_per_lead_cents, 3_000_000);
    assert.equal(report.buckets[0].avg_won_days_in_motion, 18);
    assert.ok(report.calibration_alerts.some((a) => a.code === 'HIGH_LANE_OVERLOADED'));
    assert.ok(report.calibration_alerts.some((a) => a.code === 'TOP_EFFICIENCY_BUCKET'));
    assert.equal(report.recent_loss_reasons.length, 1);
    assert.match(report.recent_loss_reasons[0].reason_for_loss, /18-month HubSpot Enterprise/);
    assert.equal(report.recent_loss_reasons[0].competitor, 'HubSpot');

    // Explicit return-stroke deal_outcome overrides prior deal.status so buyer loss reasons are never dropped
    const overrideReport = computeOriginBucketAnalytics({
      people: [],
      companies: [],
      deals: [
        {
          id: 'd-override',
          title: 'Re-opened & Lost',
          stage_slug: 'closed_won',
          status: 'won',
          amount_cents: 1_500_000,
          company_id: null,
          primary_person_id: null,
          custom_fields: {
            origin_bucket: 'linkedin_dm',
            deal_outcome: 'lost',
            reason_for_loss: 'Budget frozen after Q4 audit.',
            time_in_motion_days: 19,
          },
          created_at: '2026-11-01T00:00:00.000Z',
          updated_at: '2026-11-20T00:00:00.000Z',
        },
      ],
    });
    assert.equal(overrideReport.totals.total_lost_deals, 1);
    assert.equal(overrideReport.totals.total_won_deals, 0);
    assert.equal(overrideReport.recent_loss_reasons.length, 1);
    assert.equal(overrideReport.recent_loss_reasons[0].reason_for_loss, 'Budget frozen after Q4 audit.');
  });
});

describe('lead source amounts', () => {
  const win = { status: 'won', currency: 'usd', amount_cents: 200, custom_fields: {} };
  const rule = { object_access: { read: true }, row_scope: 'all', hidden_fields: [] };
  const report = (deals, access = rule) => computeOriginBucketAnalytics({ people: [], companies: [], deals }, access);
  const amounts = deals => report(deals).buckets[0].won_amounts_by_currency;

  it('groups stored wins, respects outcome overrides and keeps separate currencies', () => {
    const deals = [win, { ...win, currency: ' USD ' }, { ...win, currency: 'EUR', amount_cents: 120 },
      { ...win, amount_cents: 0, custom_fields: { deal_outcome: 'lost', reason_for_loss: 'Budget' } }];
    assert.deepEqual(amounts(deals), [{ currency: 'USD', amount_cents: 400 }, { currency: 'EUR', amount_cents: 120 }]);
    assert.equal(report(deals).recent_loss_reasons[0].stored_currency, null);
    assert.equal(report(deals).buckets[0].won_deals_count, 3);
    assert.deepEqual(amounts([{ ...win, status: 'open' }]), []);
  });

  it('withholds a source containing a blank saved as 0 USD, even alongside paid wins', () => {
    const blank = { ...win, amount_cents: 0, currency: 'USD' };
    const imported = { ...win, amount_cents: 120000, currency: 'USD' };
    assert.equal(amounts([blank]), null);
    assert.equal(amounts([imported, blank, win]), null);
    assert.deepEqual(amounts([imported]), [{ currency: 'USD', amount_cents: 120000 }]);
  });

  it('withholds incomplete sources even when other wins have valid prices', () => {
    for (const invalid of [
      { currency: null }, { currency: 'JPY' }, { currency: 'BHD' }, { currency: 'ZZZ' },
      { amount_cents: -1 }, { amount_cents: 0.12 }, { amount_cents: null },
      { amount_cents: '5' }, { amount_cents: Number.MAX_SAFE_INTEGER }, { amount_cents: 2 ** 53 },
    ]) {
      assert.equal(amounts([win, { ...win, ...invalid }, win]), null);
    }
  });

  it('only includes stored currency details with access to both deal fields and all rows', () => {
    const deals = [win, { ...win, status: 'lost', custom_fields: { reason_for_loss: 'Budget' } }];
    const source = { people: [], companies: [], deals };
    for (const access of [undefined, { ...rule, object_access: { read: false } }, { ...rule, row_scope: 'team' },
      { ...rule, hidden_fields: ['amount_cents'] }, { ...rule, hidden_fields: ['currency'] }]) {
      const result = computeOriginBucketAnalytics(source, access);
      assert.equal(result.buckets[0].won_amounts_by_currency, null);
      assert.equal(result.recent_loss_reasons[0].stored_currency, null);
    }
    assert.equal(report(deals).recent_loss_reasons[0].stored_currency, 'USD');
  });
});
