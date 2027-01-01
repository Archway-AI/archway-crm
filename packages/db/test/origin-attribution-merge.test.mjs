import assert from 'node:assert/strict';
import { testExactOwnerAmounts, testOwnerReassignment } from './owner-reassignment.mjs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  preserveImmutableOriginInCustomFields,
} from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

const ev = (bucket, event, captured_at, signal_score = 40, source_url) => ({
  bucket,
  event,
  signal_score,
  captured_at,
  ...(source_url ? { source_url } : {}),
});

describe('preserveImmutableOriginInCustomFields monotonic attribution merge (P2-06)', () => {
  it('merges stale 1-event custom_fields without losing a concurrently committed 2nd capture event', () => {
    const e1 = ev('linkedin_dm', 'clipper_linkedin_person', '2026-12-01T10:00:00.000Z', 52);
    const e2 = ev('pricing_estimator', 'pricing_submitted', '2026-12-01T10:05:00.000Z', 88);
    const lockedCurrent = {
      origin_bucket: 'linkedin_dm',
      origin_captured_at: '2026-12-01T10:00:00.000Z',
      first_seen_at: '2026-12-01T10:00:00.000Z',
      last_seen_at: '2026-12-01T10:05:00.000Z',
      latest_capture_bucket: 'pricing_estimator',
      capture_event_count: 2,
      distinct_bucket_count: 2,
      capture_history: [e1, e2],
      tier: 'silver',
    };

    // Case A: stale editor omits capture_history entirely
    const omitted = preserveImmutableOriginInCustomFields(lockedCurrent, { tier: 'gold' });
    assert.equal(omitted.origin_bucket, 'linkedin_dm');
    assert.equal(omitted.origin_captured_at, '2026-12-01T10:00:00.000Z');
    assert.equal(omitted.tier, 'gold');
    assert.equal(omitted.capture_event_count, 2);
    assert.equal(omitted.distinct_bucket_count, 2);
    assert.equal(omitted.last_seen_at, '2026-12-01T10:05:00.000Z');
    assert.equal(omitted.latest_capture_bucket, 'pricing_estimator');
    assert.deepEqual(omitted.capture_history, [e1, e2]);

    // Case B: stale editor explicitly re-sends its stale 1-event snapshot
    const staleFull = preserveImmutableOriginInCustomFields(lockedCurrent, {
      origin_bucket: 'cold_outbound',
      origin_captured_at: '1999-01-01T00:00:00.000Z',
      last_seen_at: '2026-12-01T10:00:00.000Z',
      latest_capture_bucket: 'linkedin_dm',
      capture_event_count: 1,
      distinct_bucket_count: 1,
      capture_history: [e1],
      tier: 'platinum',
    });
    assert.equal(staleFull.origin_bucket, 'linkedin_dm');
    assert.equal(staleFull.origin_captured_at, '2026-12-01T10:00:00.000Z');
    assert.equal(staleFull.tier, 'platinum');
    assert.equal(staleFull.capture_event_count, 2);
    assert.equal(staleFull.distinct_bucket_count, 2);
    assert.equal(staleFull.last_seen_at, '2026-12-01T10:05:00.000Z');
    assert.equal(staleFull.latest_capture_bucket, 'pricing_estimator');
    assert.deepEqual(staleFull.capture_history, [e1, e2]);

    // Case C: stale 1-event writer appends a genuinely new 3rd event while event 2 already committed
    const e3 = ev('website_form', 'form_submitted', '2026-12-01T10:06:00.000Z', 75);
    const mergedThird = preserveImmutableOriginInCustomFields(lockedCurrent, {
      origin_bucket: 'linkedin_dm',
      origin_captured_at: '2026-12-01T10:00:00.000Z',
      last_seen_at: '2026-12-01T10:06:00.000Z',
      latest_capture_bucket: 'website_form',
      capture_event_count: 2,
      distinct_bucket_count: 2,
      capture_history: [e1, e3],
    });
    assert.equal(mergedThird.origin_bucket, 'linkedin_dm');
    assert.equal(mergedThird.capture_event_count, 3);
    assert.equal(mergedThird.distinct_bucket_count, 3);
    assert.equal(mergedThird.last_seen_at, '2026-12-01T10:06:00.000Z');
    assert.equal(mergedThird.latest_capture_bucket, 'website_form');
    assert.deepEqual(mergedThird.capture_history, [e1, e2, e3]);
  });

  it('handles same-millisecond tie-breakers and 12-entry rolling windows without regressing', () => {
    // Same-millisecond 2-event row vs stale 1-event writer
    const t = '2026-12-01T10:00:00.000Z';
    const e1 = ev('linkedin_dm', 'clipper', t, 45);
    const e2 = ev('pricing_estimator', 'pricing', t, 85);
    const sameMs = preserveImmutableOriginInCustomFields(
      {
        origin_bucket: 'linkedin_dm',
        origin_captured_at: t,
        last_seen_at: t,
        latest_capture_bucket: 'pricing_estimator',
        capture_event_count: 2,
        distinct_bucket_count: 2,
        capture_history: [e1, e2],
      },
      {
        origin_bucket: 'linkedin_dm',
        last_seen_at: t,
        latest_capture_bucket: 'linkedin_dm',
        capture_event_count: 1,
        distinct_bucket_count: 1,
        capture_history: [e1],
      },
    );
    assert.equal(sameMs.capture_event_count, 2);
    assert.equal(sameMs.latest_capture_bucket, 'pricing_estimator');
    assert.deepEqual(sameMs.capture_history, [e1, e2]);

    // 12-entry rolling window: stale evicted entry e0 must not re-enter or drop e12
    const entries = Array.from({ length: 14 }, (_, i) =>
      ev('website_intent', `ev_${i}`, new Date(Date.UTC(2026, 11, 1, 10, i, 0)).toISOString(), 30 + i),
    );
    const lockedWindow = {
      origin_bucket: 'linkedin_dm',
      origin_captured_at: entries[0].captured_at,
      last_seen_at: entries[12].captured_at,
      latest_capture_bucket: 'website_intent',
      capture_event_count: 13,
      distinct_bucket_count: 2,
      capture_history: entries.slice(1, 13),
    };

    const staleWindowWrite = preserveImmutableOriginInCustomFields(lockedWindow, {
      capture_event_count: 12,
      distinct_bucket_count: 2,
      capture_history: entries.slice(0, 12),
      last_seen_at: entries[11].captured_at,
    });
    assert.equal(staleWindowWrite.capture_event_count, 13);
    assert.deepEqual(staleWindowWrite.capture_history, entries.slice(1, 13));

    const nextWindowWrite = preserveImmutableOriginInCustomFields(lockedWindow, {
      capture_event_count: 14,
      distinct_bucket_count: 2,
      capture_history: entries.slice(2, 14),
      last_seen_at: entries[13].captured_at,
    });
    assert.equal(nextWindowWrite.capture_event_count, 14);
    assert.deepEqual(nextWindowWrite.capture_history, entries.slice(2, 14));
  });
});

describe('CrmRepository.updateRecord concurrent edits on live Postgres 18', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const scratch = `crm_p206_${process.pid}_${Date.now()}`;
  const appPassword = 'crm_p206_test_password_2026';
  const ORG = 'org_p206_monotonic';
  const actor = { orgId: ORG, actorId: 'operator_1', actorKind: 'person', sourceKind: 'ui', role: 'admin', teamIds: [] };
  let serverPool;
  let adminPool;
  let appPool;
  let repo;

  before(async () => {
    if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
    serverPool = createCrmPool(ADMIN_URL);
    await serverPool.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    adminPool = createCrmPool(url.toString());
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    url.username = scratch;
    url.password = appPassword;
    appPool = createCrmPool(url.toString());
    repo = new CrmRepository(appPool);
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  testOwnerReassignment(() => repo, actor);
  testExactOwnerAmounts(() => repo, actor);

  it('never lets a stale preloadedExisting updateRecord overwrite a concurrently committed 2-event history on person, company, or deal', async () => {
    const e1 = ev('linkedin_dm', 'clipper_linkedin_person', '2026-12-01T10:00:00.000Z', 52);
    const e2 = ev('pricing_estimator', 'pricing_submitted', '2026-12-01T10:05:00.000Z', 88);
    const oneEventCf = {
      origin_bucket: 'linkedin_dm',
      origin_captured_at: '2026-12-01T10:00:00.000Z',
      first_seen_at: '2026-12-01T10:00:00.000Z',
      last_seen_at: '2026-12-01T10:00:00.000Z',
      latest_capture_bucket: 'linkedin_dm',
      capture_event_count: 1,
      distinct_bucket_count: 1,
      capture_history: [e1],
    };
    const twoEventCf = {
      ...oneEventCf,
      last_seen_at: '2026-12-01T10:05:00.000Z',
      latest_capture_bucket: 'pricing_estimator',
      capture_event_count: 2,
      distinct_bucket_count: 2,
      capture_history: [e1, e2],
    };

    // Prime schema metadata cache so canFastUpdate would previously have fired with preloadedExisting.
    const company = await repo.createRecord(actor, 'company', {
      name: 'Northstar Co',
      domain_norm: 'northstar.example',
      custom_fields: oneEventCf,
    });
    const person = await repo.createRecord(actor, 'person', {
      first_name: 'Maya',
      last_name: 'Patel',
      primary_email_norm: 'maya@northstar.example',
      company_id: company.id,
      custom_fields: oneEventCf,
    });
    const deal = await repo.createRecord(actor, 'deal', {
      title: 'Northstar Annual',
      pipeline_slug: 'sales',
      stage_slug: 'qualification',
      amount_cents: 5_000_000,
      company_id: company.id,
      primary_person_id: person.id,
      custom_fields: oneEventCf,
    });

    for (const [slug, staleRecord] of [
      ['company', company],
      ['person', person],
      ['deal', deal],
    ]) {
      // Simulate a concurrent GTM capture committing event 2 after staleRecord was preloaded.
      await repo.updateRecordWithLock(actor, slug, String(staleRecord.id), () => ({
        custom_fields: twoEventCf,
      }));

      // 1. Stale caller passes preloadedExisting (1-event) and omits capture_history in custom_fields.
      const afterOmitted = await repo.updateRecord(
        actor,
        slug,
        String(staleRecord.id),
        { custom_fields: { tier: 'gold' } },
        { preloadedExisting: staleRecord },
      );
      assert.equal(afterOmitted.custom_fields.origin_bucket, 'linkedin_dm', `${slug} omitted`);
      assert.equal(afterOmitted.custom_fields.origin_captured_at, '2026-12-01T10:00:00.000Z', `${slug} omitted`);
      assert.equal(afterOmitted.custom_fields.tier, 'gold', `${slug} omitted`);
      assert.equal(afterOmitted.custom_fields.capture_event_count, 2, `${slug} omitted`);
      assert.equal(afterOmitted.custom_fields.distinct_bucket_count, 2, `${slug} omitted`);
      assert.equal(afterOmitted.custom_fields.latest_capture_bucket, 'pricing_estimator', `${slug} omitted`);
      assert.deepEqual(afterOmitted.custom_fields.capture_history, [e1, e2], `${slug} omitted`);

      // 2. Stale caller passes preloadedExisting (1-event) AND explicitly re-sends stale 1-event history.
      const afterStaleFull = await repo.updateRecord(
        actor,
        slug,
        String(staleRecord.id),
        {
          custom_fields: {
            ...oneEventCf,
            origin_bucket: 'cold_outbound',
            origin_captured_at: '1999-01-01T00:00:00.000Z',
            tier: 'enterprise',
          },
        },
        { preloadedExisting: staleRecord },
      );
      assert.equal(afterStaleFull.custom_fields.origin_bucket, 'linkedin_dm', `${slug} staleFull`);
      assert.equal(afterStaleFull.custom_fields.origin_captured_at, '2026-12-01T10:00:00.000Z', `${slug} staleFull`);
      assert.equal(afterStaleFull.custom_fields.tier, 'enterprise', `${slug} staleFull`);
      assert.equal(afterStaleFull.custom_fields.capture_event_count, 2, `${slug} staleFull`);
      assert.equal(afterStaleFull.custom_fields.distinct_bucket_count, 2, `${slug} staleFull`);
      assert.equal(afterStaleFull.custom_fields.latest_capture_bucket, 'pricing_estimator', `${slug} staleFull`);
      assert.deepEqual(afterStaleFull.custom_fields.capture_history, [e1, e2], `${slug} staleFull`);

      // 3. Partial custom_fields PATCH merges into existing custom_fields without clobbering untouched siblings,
      // deletes keys only when explicitly null, and still protects immutable attribution keys against null clearing.
      const afterPartial = await repo.updateRecord(actor, slug, String(staleRecord.id), {
        custom_fields: { region: 'EMEA' },
      });
      assert.equal(afterPartial.custom_fields.tier, 'enterprise', `${slug} sibling preserved`);
      assert.equal(afterPartial.custom_fields.region, 'EMEA', `${slug} new key added`);
      assert.equal(afterPartial.custom_fields.origin_bucket, 'linkedin_dm', `${slug} origin preserved`);

      const afterNullClear = await repo.updateRecord(actor, slug, String(staleRecord.id), {
        custom_fields: { tier: null, origin_bucket: null, capture_history: null },
      });
      assert.equal('tier' in afterNullClear.custom_fields, false, `${slug} null deletes non-attribution key`);
      assert.equal(afterNullClear.custom_fields.region, 'EMEA', `${slug} sibling still preserved`);
      assert.equal(afterNullClear.custom_fields.origin_bucket, 'linkedin_dm', `${slug} origin stays immutable`);
      assert.deepEqual(afterNullClear.custom_fields.capture_history, [e1, e2], `${slug} history stays immutable`);
    }
  });
});
