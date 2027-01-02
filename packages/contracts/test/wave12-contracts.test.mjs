import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  commitMigrationV2JobRequestSchema,
  createMailboxReplyProbeRequestSchema,
  createMigrationV2JobRequestSchema,
  createSubscriptionRequestSchema,
  createSubscriptionRevisionRequestSchema,
  listAttributesSchemaSchema,
  patchListEntryValuesRequestSchema,
  planMigrationV2JobRequestSchema,
  recordMergeSnapshotSchema,
  relationshipScoreRecordSchema,
  rollbackMigrationV2JobRequestSchema,
  saasMetricsQuerySchema,
  saasMetricsResponseSchema,
  stageMigrationV2ChunkRequestSchema,
  startMailboxBackfillRequestSchema,
  undoRecordMergeRequestSchema,
  updateListSchemaRequestSchema,
  updateMailboxBackfillRequestSchema,
} from '../dist/index.js';

const VALID_SHA = 'a'.repeat(64);
const UUID_A = '01950000-0000-7000-8000-000000000001';
const UUID_B = '01950000-0000-7000-8000-000000000002';

describe('Wave 12 Zod contracts', () => {
  it('validates Migration v2 job, chunk, plan, commit, and rollback requests', () => {
    const createJob = createMigrationV2JobRequestSchema.parse({
      source: 'hubspot',
      options: { default_pipeline_slug: 'sales', number_format: 'eu', dedupe_strategy: 'update' },
    });
    assert.equal(createJob.source, 'hubspot');
    assert.equal(createJob.options?.number_format, 'eu');

    const chunk = stageMigrationV2ChunkRequestSchema.parse({
      entity_type: 'activity',
      chunk_index: 0,
      file_sha256: VALID_SHA,
      row_start: 0,
      row_count: 250,
      payload_csv: 'external_id,summary\na1,Intro call\n',
    });
    assert.equal(chunk.entity_type, 'activity');

    assert.throws(() =>
      stageMigrationV2ChunkRequestSchema.parse({
        entity_type: 'company',
        chunk_index: 0,
        file_sha256: 'not-a-sha',
        row_start: 0,
        row_count: 1,
        payload_csv: 'name\nAcme\n',
      }),
    );

    const plan = planMigrationV2JobRequestSchema.parse({
      confirm_ambiguous_matches: true,
      stage_map: { 'Appointment Scheduled': 'qualification' },
    });
    assert.equal(plan.confirm_ambiguous_matches, true);

    const commit = commitMigrationV2JobRequestSchema.parse({
      chunk_limit: 25,
      expected_plan_sha256: VALID_SHA,
    });
    assert.equal(commit.chunk_limit, 25);

    const rollback = rollbackMigrationV2JobRequestSchema.parse({ dry_run: true });
    assert.equal(rollback.force_skip_modified, false);
    assert.equal(rollback.dry_run, true);
  });

  it('validates mailbox backfill jobs, reply probes, and deal relationship scores', () => {
    const start = startMailboxBackfillRequestSchema.parse({});
    assert.equal(start.window_days, 90);
    assert.equal(start.max_messages, 5000);

    assert.throws(() => startMailboxBackfillRequestSchema.parse({ window_days: 0 }));
    assert.throws(() => startMailboxBackfillRequestSchema.parse({ max_messages: 200000 }));

    assert.equal(updateMailboxBackfillRequestSchema.parse({ action: 'pause' }).action, 'pause');

    const probe = createMailboxReplyProbeRequestSchema.parse({ target_address: 'probe@example.com' });
    assert.equal(probe.ttl_minutes, 60);

    const score = relationshipScoreRecordSchema.parse({
      id: UUID_A,
      org_id: 'org_wave12',
      object_slug: 'deal',
      record_id: UUID_B,
      score: 84,
      tier: 'strong',
      emails_sent: 10,
      emails_received: 7,
      meetings_count: 3,
      calls_count: 2,
      touch_count: 22,
      median_reply_hours: 4.5,
      response_rate_bps: 7000,
      last_interaction_at: '2026-12-01T12:00:00.000Z',
      last_inbound_at: '2026-12-01T12:00:00.000Z',
      last_outbound_at: '2026-12-01T10:00:00.000Z',
      strongest_actor_id: 'user_founder',
      strongest_actor_score: 84,
      trend: 'rising',
      computed_at: '2026-12-01T12:05:00.000Z',
      updated_at: '2026-12-01T12:05:00.000Z',
    });
    assert.equal(score.object_slug, 'deal');
    assert.equal(score.response_rate_bps, 7000);
  });

  it('enforces list attribute schema invariants and reversible merge snapshots', () => {
    const schema = listAttributesSchemaSchema.parse([
      { slug: 'tier', label: 'Tier', type: 'select', required: true, options: ['A', 'B'] },
      { slug: 'arr_target', label: 'ARR Target', type: 'money', currency: 'EUR' },
    ]);
    assert.equal(schema.length, 2);

    // Select without options must fail
    assert.throws(() =>
      listAttributesSchemaSchema.parse([{ slug: 'tier', label: 'Tier', type: 'select' }]),
    );

    // Duplicate attribute slugs must fail
    assert.throws(() =>
      listAttributesSchemaSchema.parse([
        { slug: 'tier', label: 'Tier 1', type: 'text' },
        { slug: 'tier', label: 'Tier 2', type: 'number' },
      ]),
    );

    const updateList = updateListSchemaRequestSchema.parse({
      description: 'Enterprise target accounts',
      attributes_schema: schema,
    });
    assert.equal(updateList.attributes_schema.length, 2);

    const patchEntry = patchListEntryValuesRequestSchema.parse({
      entry_values: { tier: 'A' },
    });
    assert.equal(patchEntry.mode, 'merge');

    const snapshot = recordMergeSnapshotSchema.parse({
      id: UUID_A,
      org_id: 'org_wave12',
      object_slug: 'company',
      winner_id: UUID_A,
      loser_id: UUID_B,
      status: 'applied',
      reason: 'Duplicate domain',
      winner_before_json: { name: 'Acme Corp' },
      loser_before_json: { name: 'Acme Inc' },
      winner_updated_at_after: '2026-12-01T12:00:00.000Z',
      applied_fields_json: ['industry'],
      repointed_json: { deals: [UUID_B] },
      merged_by: 'user_founder',
      merged_at: '2026-12-01T12:00:00.000Z',
      undone_by: null,
      undone_at: null,
    });
    assert.equal(snapshot.status, 'applied');

    const undo = undoRecordMergeRequestSchema.parse({ reason: 'Wrong account merged' });
    assert.equal(undo.force_overwrite_modified, false);
  });

  it('enforces subscription term dates, churn zeroing, ISO-4217 currency, and SaaS cohort shapes', () => {
    const sub = createSubscriptionRequestSchema.parse({
      company_id: UUID_A,
      plan_name: 'Enterprise Annual',
      currency: 'JPY',
      billing_interval: 'annual',
      status: 'active',
      current_arr_cents: 1_200_000,
      current_mrr_cents: 100_000,
      seat_count: 25,
      started_on: '2026-01-01',
      current_term_start: '2026-01-01',
      current_term_end: '2026-12-31',
    });
    assert.equal(sub.currency, 'JPY');
    assert.equal(sub.auto_renew, true);

    // Term end before term start rejected
    assert.throws(() =>
      createSubscriptionRequestSchema.parse({
        company_id: UUID_A,
        plan_name: 'Bad Dates',
        currency: 'USD',
        billing_interval: 'annual',
        current_arr_cents: 120_000,
        current_mrr_cents: 10_000,
        started_on: '2026-01-01',
        current_term_start: '2026-06-01',
        current_term_end: '2026-05-01',
      }),
    );

    // Invalid ISO currency rejected
    assert.throws(() =>
      createSubscriptionRequestSchema.parse({
        company_id: UUID_A,
        plan_name: 'Fake Coin',
        currency: 'ZZZ',
        billing_interval: 'monthly',
        current_arr_cents: 120_000,
        current_mrr_cents: 10_000,
        started_on: '2026-01-01',
        current_term_start: '2026-01-01',
        current_term_end: '2026-02-01',
      }),
    );

    // Churn revision with non-zero ARR rejected
    assert.throws(() =>
      createSubscriptionRevisionRequestSchema.parse({
        event_type: 'churn',
        effective_from: '2026-06-01',
        currency: 'USD',
        new_arr_cents: 50_000,
        new_mrr_cents: 0,
      }),
    );

    const rev = createSubscriptionRevisionRequestSchema.parse({
      event_type: 'expansion',
      effective_from: '2026-04-01',
      effective_to: '2026-12-31',
      currency: 'USD',
      new_arr_cents: 240_000,
      new_mrr_cents: 20_000,
      one_time_cents: 15_000,
      seat_count: 40,
    });
    assert.equal(rev.event_type, 'expansion');

    const query = saasMetricsQuerySchema.parse({
      period_start: '2026-01-01',
      period_end: '2026-12-31',
      cohort_granularity: 'quarter',
    });
    assert.equal(query.cohort_granularity, 'quarter');

    assert.throws(() =>
      saasMetricsQuerySchema.parse({
        period_start: '2026-12-31',
        period_end: '2026-01-01',
      }),
    );

    const metrics = saasMetricsResponseSchema.parse({
      as_of_date: '2026-12-31',
      period_start: '2026-01-01',
      period_end: '2026-12-31',
      by_currency: [
        {
          currency: 'USD',
          active_subscriptions: 12,
          total_arr_cents: 2_400_000,
          total_mrr_cents: 200_000,
          new_arr_cents: 1_200_000,
          expansion_arr_cents: 400_000,
          contraction_arr_cents: 100_000,
          churned_arr_cents: 100_000,
          reactivation_arr_cents: 0,
          net_new_arr_cents: 1_400_000,
          grr_bps: 8000,
          nrr_bps: 12000,
          logo_retention_bps: 9000,
          arpa_cents: 200_000,
        },
      ],
      cohorts: [
        {
          cohort_period: '2026-Q1',
          currency: 'USD',
          starting_customers: 10,
          starting_arr_cents: 1_000_000,
          retained_customers: 9,
          current_arr_cents: 1_200_000,
          logo_retention_bps: 9000,
          grr_bps: 8000,
          nrr_bps: 12000,
        },
      ],
    });
    assert.equal(metrics.by_currency[0]?.nrr_bps, 12000);
  });
});
