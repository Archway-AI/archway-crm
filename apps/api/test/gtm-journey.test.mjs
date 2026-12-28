import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildAccountGtmJourney } from '../dist/gtm-journey.js';

describe('Wave S Living Account GTM Journey & Signal Brief', () => {
  it('merges immutable origin_bucket, capture_history, Viewed/Skipped/Stuck web signals, and return stroke', () => {
    const journey = buildAccountGtmJourney({
      objectSlug: 'deal',
      record: {
        id: '01944444-3000-7000-8000-000000000099',
        title: 'Northstar Rollout',
        created_at: '2026-11-04T09:00:00.000Z',
        updated_at: '2026-12-20T10:00:00.000Z',
        custom_fields: {
          origin_bucket: 'linkedin_post_engager',
          origin_captured_at: '2026-11-01T10:00:00.000Z',
          gtm_motion_lane: 'HIGH',
          gtm_previous_motion_lane: 'LOW',
          gtm_promoted: true,
          gtm_score: 88,
          heard_about_us: 'YouTube + Claude search',
          deal_outcome: 'lost',
          reason_for_loss: 'Budget freeze until Q3 2027.',
          competitor: 'HubSpot',
          time_in_motion_days: 46,
          capture_history: [
            {
              bucket: 'linkedin_post_engager',
              event: 'commented_on_post',
              signal_score: 44,
              captured_at: '2026-11-01T10:00:00.000Z',
            },
            {
              bucket: 'pricing_estimator',
              event: 'completed_pricing_calculator',
              signal_score: 88,
              captured_at: '2026-11-03T14:20:00.000Z',
              source_url: 'https://www.archwayai.com/pricing',
            },
          ],
        },
      },
      memories: [
        {
          id: 'm1',
          created_at: '2026-11-02T16:00:00.000Z',
          details: {
            source: 'web_tracker',
            score: 82,
            paths: ['/pricing', '/docs'],
            skipped_paths: ['/security', '/case-studies', '/pricing'],
            stuck_signal: 'Repeated 3x views on /pricing without completing step',
          },
        },
      ],
    });

    assert.equal(journey.origin_bucket, 'linkedin_post_engager');
    assert.equal(journey.origin_label, 'LinkedIn Post Engager');
    assert.equal(journey.motion_lane, 'HIGH');
    assert.equal(journey.previous_motion_lane, 'LOW');
    assert.equal(journey.promoted, true);
    assert.equal(journey.gtm_score, 88);
    assert.equal(journey.heard_about_us, 'YouTube + Claude search');
    assert.deepEqual(journey.viewed_paths, ['/pricing', '/docs']);
    // Viewed paths are excluded from skipped_paths
    assert.deepEqual(journey.skipped_paths, ['/security', '/case-studies']);
    assert.match(journey.stuck_signal ?? '', /Repeated 3x views/);
    assert.equal(journey.touches.length, 3);
    assert.equal(journey.touches[0].bucket, 'linkedin_post_engager');
    assert.equal(journey.touches[1].bucket, 'website_intent');
    assert.equal(journey.touches[2].bucket, 'pricing_estimator');
    assert.equal(journey.return_stroke?.deal_outcome, 'lost');
    assert.equal(journey.return_stroke?.competitor, 'HubSpot');
    assert.equal(journey.return_stroke?.time_in_motion_days, 46);
  });

  it('keeps an undated primary contact origin separate from dated company attribution', () => {
    const journey = buildAccountGtmJourney({
      objectSlug: 'deal',
      record: { id: 'deal', created_at: '2026-04-03T00:00:00Z' },
      relatedPerson: { custom_fields: { origin_bucket: 'website_form' } },
      relatedCompany: { custom_fields: { origin_bucket: 'referral', origin_captured_at: '2026-01-01T00:00:00Z' } },
    });
    assert.equal(journey.origin_bucket, 'website_form');
    assert.equal(journey.origin_captured_at, null);
    assert.equal(journey.first_seen_at, null);
  });

  it('falls back to record creation for first seen when no origin or observation exists', () => {
    const created = '2026-04-03T00:00:00Z';
    const journey = buildAccountGtmJourney({ objectSlug: 'deal', record: { id: 'deal', created_at: created } });
    assert.equal(journey.origin_bucket, null);
    assert.equal(journey.origin_captured_at, null);
    assert.equal(journey.first_seen_at, created);
  });
});
