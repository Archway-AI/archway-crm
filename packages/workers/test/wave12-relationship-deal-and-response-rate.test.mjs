import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeRelationshipScore,
  recomputeOrgRelationshipScores,
} from '../dist/relationship-intelligence.js';

const NOW = Date.parse('2027-01-02T12:00:00.000Z');
const hoursAgo = (h) => new Date(NOW - h * 3_600_000).toISOString();

describe('Wave 12B relationship intelligence metrics & deal-level rollup', () => {
  it('computes touch_count, last_inbound_at, last_outbound_at, and paired outbound->inbound response_rate_bps', () => {
    const out = computeRelationshipScore(
      [
        // Thread 1: outbound followed by inbound reply -> responded
        { actor_id: 'rep-alice', kind: 'email', direction: 'outbound', occurred_at: hoursAgo(48), thread_id: 'th_1' },
        { actor_id: 'rep-alice', kind: 'email', direction: 'inbound', occurred_at: hoursAgo(44), thread_id: 'th_1' },
        // Thread 2: outbound with no reply -> unresponded
        { actor_id: 'rep-alice', kind: 'email', direction: 'outbound', occurred_at: hoursAgo(24), thread_id: 'th_2' },
        // Thread 3: outbound followed by inbound reply -> responded
        { actor_id: 'rep-bob', kind: 'email', direction: 'outbound', occurred_at: hoursAgo(12), thread_id: 'th_3' },
        { actor_id: 'rep-bob', kind: 'email', direction: 'inbound', occurred_at: hoursAgo(10), thread_id: 'th_3' },
        // Plus a meeting and a call
        { actor_id: 'rep-alice', kind: 'meeting', direction: 'meeting', occurred_at: hoursAgo(6) },
        { actor_id: 'rep-bob', kind: 'call', direction: 'call', occurred_at: hoursAgo(3) },
      ],
      NOW,
    );

    assert.equal(out.touch_count, 7);
    assert.equal(out.emails_sent, 3);
    assert.equal(out.emails_received, 2);
    assert.equal(out.meetings_count, 1);
    assert.equal(out.calls_count, 1);
    assert.equal(out.last_outbound_at, hoursAgo(12));
    assert.equal(out.last_inbound_at, hoursAgo(10));
    assert.equal(out.last_interaction_at, hoursAgo(3));
    assert.equal(out.response_rate_bps, 6667, '2 of 3 outbound threads responded -> 6667 bps');

    // No outbound emails -> response_rate_bps is null
    const inboundOnly = computeRelationshipScore(
      [{ actor_id: 'rep-alice', kind: 'email', direction: 'inbound', occurred_at: hoursAgo(2), thread_id: 'th_in' }],
      NOW,
    );
    assert.equal(inboundOnly.touch_count, 1);
    assert.equal(inboundOnly.last_inbound_at, hoursAgo(2));
    assert.equal(inboundOnly.last_outbound_at, null);
    assert.equal(inboundOnly.response_rate_bps, null);
  });

  it('recomputeOrgRelationshipScores scores deals across direct activities, primary contact, buying committee, and company without double-counting', async () => {
    const companyId = '11111111-1111-4111-8111-111111111111';
    const primaryId = '22222222-2222-4222-8222-222222222221';
    const committeeId = '22222222-2222-4222-8222-222222222222';
    const dealId = '33333333-3333-4333-8333-333333333333';

    const client = {
      query: async (sql) => {
        if (sql.includes('crm_deals')) {
          return {
            rows: [
              {
                payload: {
                  companies: [{ id: companyId, owner_id: 'rep-alice' }],
                  people: [
                    { id: primaryId, company_id: companyId, owner_id: 'rep-alice' },
                    { id: committeeId, company_id: null, owner_id: 'rep-bob' },
                  ],
                  deals: [
                    { id: dealId, company_id: companyId, primary_person_id: primaryId, owner_id: 'rep-alice' },
                  ],
                  deal_links: [
                    {
                      source_object_slug: 'deal',
                      source_record_id: dealId,
                      target_object_slug: 'person',
                      target_record_id: committeeId,
                    },
                  ],
                  activities: [
                    // Primary contact (also belongs to companyId — must NOT be counted twice on deal!)
                    {
                      object_slug: 'person',
                      record_id: primaryId,
                      kind: 'email',
                      summary: 'Email to primary',
                      actor_kind: 'sync',
                      actor_id: 'alice@acme.io',
                      occurred_at: hoursAgo(30),
                      direction: 'outbound',
                      mailbox_owner_id: 'rep-alice',
                      provider_thread_id: 't_primary',
                    },
                    {
                      object_slug: 'person',
                      record_id: primaryId,
                      kind: 'email',
                      summary: 'Email from primary',
                      actor_kind: 'sync',
                      actor_id: 'alice@acme.io',
                      occurred_at: hoursAgo(28),
                      direction: 'inbound',
                      mailbox_owner_id: 'rep-alice',
                      provider_thread_id: 't_primary',
                    },
                    // Buying committee member (not linked to companyId)
                    {
                      object_slug: 'person',
                      record_id: committeeId,
                      kind: 'call',
                      summary: 'Security review call',
                      actor_kind: 'person',
                      actor_id: 'rep-bob',
                      occurred_at: hoursAgo(12),
                    },
                    // Direct deal activity
                    {
                      object_slug: 'deal',
                      record_id: dealId,
                      kind: 'meeting',
                      summary: 'Executive pricing alignment',
                      actor_kind: 'person',
                      actor_id: 'rep-alice',
                      occurred_at: hoursAgo(4),
                    },
                  ],
                  bookings: [],
                },
              },
            ],
          };
        }
        return { rows: [] };
      },
      release() {},
    };

    const upserted = [];
    const v24Mock = {
      upsertRelationshipScores: async (_ctx, rows) => {
        upserted.push(...rows);
        return rows.length;
      },
      listRelationshipScores: async () =>
        upserted.map((r, i) => ({ id: `rel_${i}`, ...r, computed_at: new Date(NOW).toISOString() })),
    };

    const res = await recomputeOrgRelationshipScores(
      { connect: async () => client },
      v24Mock,
      { orgId: 'org_w12b', actorId: 'system', actorKind: 'flow', sourceKind: 'flow', role: 'admin' },
      { nowMs: NOW },
    );

    assert.equal(res.companies_scored, 1);
    assert.equal(res.people_scored, 2);
    assert.equal(res.deals_scored, 1);

    const dealRow = upserted.find((r) => r.object_slug === 'deal' && r.record_id === dealId);
    assert.ok(dealRow);
    assert.equal(dealRow.touch_count, 4, '2 primary emails (deduped against company) + 1 committee call + 1 direct deal meeting');
    assert.equal(dealRow.emails_sent, 1);
    assert.equal(dealRow.emails_received, 1);
    assert.equal(dealRow.calls_count, 1);
    assert.equal(dealRow.meetings_count, 1);
    assert.equal(dealRow.response_rate_bps, 10000);
    assert.equal(dealRow.last_inbound_at, hoursAgo(28));
    assert.equal(dealRow.last_outbound_at, hoursAgo(30));
    assert.equal(dealRow.last_interaction_at, hoursAgo(4));
  });
});
