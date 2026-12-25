import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeDealHealthScore } from '../src/lib/deal-health.ts';

describe('Wave K deal health and coaching brief', () => {
  it('scores healthy multi-threaded deals with active momentum as Healthy (>= 85)', () => {
    const res = computeDealHealthScore({
      title: 'Velocity Cloud Annual Rollout',
      stageSlug: 'proposal',
      status: 'open',
      amountCents: 6_500_000,
      closeDate: '2027-02-15',
      daysInStage: 4,
      rottingDays: 14,
      committeeCount: 3,
      recentActivityCount: 5,
      latestActivityAt: '2026-12-23T12:00:00Z',
      quotesCount: 1,
      intentMemoryCount: 2,
      nowIso: '2026-12-24T12:00:00Z',
    });
    assert.equal(res.band, 'healthy');
    assert.ok(res.score >= 85);
    assert.equal(res.dimensions.length, 4);
    assert.ok(res.dimensions.every((d) => d.status === 'good'));
    assert.ok(res.agentPrompt.includes('Velocity Cloud Annual Rollout'));
  });

  it('flags rotting single-threaded past-due deals as At Risk with concrete coaching cues', () => {
    const res = computeDealHealthScore({
      title: 'Stalled Agency Retainer',
      stageSlug: 'discovery',
      status: 'open',
      amountCents: 2_400_000,
      closeDate: '2026-11-01',
      daysInStage: 21,
      rottingDays: 10,
      isRotting: true,
      committeeCount: 1,
      recentActivityCount: 1,
      latestActivityAt: '2026-12-01T00:00:00Z',
      nowIso: '2026-12-24T12:00:00Z',
    });
    assert.equal(res.band, 'at_risk');
    assert.ok(res.score < 50);
    assert.ok(res.recommendations.some((r) => r.includes('Stalled')));
    assert.ok(res.recommendations.some((r) => r.includes('single-threaded')));
  });

  it('handles Closed Won and Closed Lost terminal states deterministically', () => {
    const won = computeDealHealthScore({ title: 'Won Deal', status: 'won', stageSlug: 'closed_won' });
    assert.equal(won.score, 100);
    assert.equal(won.band, 'healthy');

    const lost = computeDealHealthScore({ title: 'Lost Deal', status: 'lost', stageSlug: 'closed_lost' });
    assert.equal(lost.score, 10);
    assert.equal(lost.band, 'at_risk');
  });
});
