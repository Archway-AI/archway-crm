import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  countMotionLaneBuckets,
  filterRecordsByMotionLane,
  isRecordPromoted,
  resolveRecordMotionLane,
  resolveRecordOriginBucket,
} from '../src/lib/directory-motion-lanes.ts';

describe('Wave R directory dynamic motion-lane views', () => {
  const sample = [
    {
      id: 'p1',
      first_name: 'Maya',
      relationship_score: 86,
      custom_fields: { gtm_motion_lane: 'HIGH', gtm_promoted: true, origin_bucket: 'linkedin_post_engager' },
    },
    {
      id: 'p2',
      first_name: 'Devon',
      relationship_score: 72,
      custom_fields: { gtm_tier: 'tier_2', origin_bucket: 'website_form' },
    },
    {
      id: 'p3',
      first_name: 'Elena',
      relationship_score: 42,
      custom_fields: {},
    },
    {
      id: 'c1',
      name: 'Enterprise Co',
      arr_cents: 120_000_000,
    },
  ];

  it('resolves explicit motion lanes, legacy tiers, and score/ARR fallbacks deterministically', () => {
    assert.equal(resolveRecordMotionLane(sample[0]), 'HIGH');
    assert.equal(resolveRecordMotionLane(sample[1]), 'MID');
    assert.equal(resolveRecordMotionLane(sample[2]), 'LOW');
    assert.equal(resolveRecordMotionLane(sample[3]), 'HIGH');
    assert.equal(isRecordPromoted(sample[0]), true);
    assert.equal(isRecordPromoted(sample[1]), false);
    assert.equal(resolveRecordOriginBucket(sample[0]), 'linkedin_post_engager');
  });

  it('counts and filters HIGH, MID, LOW, and PROMOTED views cleanly', () => {
    const counts = countMotionLaneBuckets(sample);
    assert.deepEqual(counts, { all: 4, HIGH: 2, MID: 1, LOW: 1, PROMOTED: 1 });
    assert.equal(filterRecordsByMotionLane(sample, 'HIGH').length, 2);
    assert.equal(filterRecordsByMotionLane(sample, 'MID').length, 1);
    assert.equal(filterRecordsByMotionLane(sample, 'LOW').length, 1);
    assert.equal(filterRecordsByMotionLane(sample, 'PROMOTED').length, 1);
    assert.equal(filterRecordsByMotionLane(sample, 'all').length, 4);
  });
});
