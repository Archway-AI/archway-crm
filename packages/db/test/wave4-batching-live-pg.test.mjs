import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  CrmV24Repository,
  withOrgTx,
} from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

const ORG_A = 'org_wave4_batch_a';
const ORG_B = 'org_wave4_batch_b';

const actorFor = (orgId, actorId = 'rep_admin') => ({
  orgId,
  actorId,
  actorKind: 'person',
  sourceKind: 'api',
  role: 'admin',
});

/**
 * Wraps a real pg Pool to count every non-transaction-control SQL query issued via connect().
 */
function createQueryCountingPool(basePool) {
  const queries = [];
  const wrappedClients = new WeakSet();
  const proxy = new Proxy(basePool, {
    get(target, prop, receiver) {
      if (prop === 'connect') {
        return async (...args) => {
          const client = await target.connect(...args);
          if (!wrappedClients.has(client)) {
            wrappedClients.add(client);
            const origQuery = client.query.bind(client);
            client.query = (sql, ...rest) => {
              const text = typeof sql === 'string' ? sql : String(sql?.text ?? '');
              const trimmed = text.trim();
              if (
                !/^BEGIN\b/i.test(trimmed) &&
                !/^COMMIT\b/i.test(trimmed) &&
                !/^ROLLBACK\b/i.test(trimmed)
              ) {
                queries.push(trimmed);
              }
              return origQuery(sql, ...rest);
            };
          }
          return client;
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
  return {
    pool: proxy,
    reset() {
      queries.length = 0;
    },
    count() {
      return queries.length;
    },
    snapshot() {
      return [...queries];
    },
  };
}

function makeVec(seed, dim = 16) {
  const v = [];
  for (let i = 0; i < dim; i++) {
    v.push(Number((((seed + 1) * (i + 3)) % 17 / 17).toFixed(4)));
  }
  return v;
}

describe('Wave 4 O(1) DB batching & semantic equivalence (Live Postgres 18 + FORCE RLS)', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  const scratch = `crm_wave4_db_${process.pid}_${Date.now().toString(36)}`;
  const appPassword = 'crm_app_wave4_test_password_2026';
  let serverPool;
  let adminPool;
  let appPool;
  let counter;
  let repo;
  let v24;

  const ctxA = actorFor(ORG_A, 'admin_a');
  const ctxB = actorFor(ORG_B, 'admin_b');

  before(async () => {
    serverPool = createCrmPool(ADMIN_URL);
    await serverPool.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    adminPool = createCrmPool(url.toString());
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });

    url.username = scratch;
    url.password = appPassword;
    appPool = createCrmPool(url.toString());

    counter = createQueryCountingPool(appPool);
    repo = new CrmRepository(counter.pool);
    v24 = new CrmV24Repository(counter.pool);

    // Bootstrap standard objects + a single-unique custom object + a multi-unique custom object
    const pack = {
      schema: 'archway.crm.config.v1',
      schema_version: '1',
      pack_slug: 'wave4_pack',
      resources: {
        objects: [
          {
            slug: 'wave4_contract',
            singular_name: 'Wave4 Contract',
            plural_name: 'Wave4 Contracts',
            kind: 'custom',
            fields: [
              { slug: 'contract_code', label: 'Contract Code', field_type: 'text', is_required: false, is_unique: true, is_indexed: true, pii_class: 'none' },
              { slug: 'tier', label: 'Tier', field_type: 'text', is_required: false, is_unique: false, is_indexed: true, pii_class: 'none' },
            ],
            validation_rules: [],
          },
          {
            slug: 'wave4_multi_u2',
            singular_name: 'Multi U2',
            plural_name: 'Multi U2s',
            kind: 'custom',
            fields: [
              { slug: 'u1', label: 'U1', field_type: 'text', is_required: false, is_unique: true, is_indexed: false, pii_class: 'none' },
              { slug: 'u2', label: 'U2', field_type: 'text', is_required: false, is_unique: true, is_indexed: false, pii_class: 'none' },
            ],
            validation_rules: [],
          },
          {
            slug: 'wave4_multi_u6',
            singular_name: 'Multi U6',
            plural_name: 'Multi U6s',
            kind: 'custom',
            fields: [
              { slug: 'u1', label: 'U1', field_type: 'text', is_required: false, is_unique: true, is_indexed: false, pii_class: 'none' },
              { slug: 'u2', label: 'U2', field_type: 'text', is_required: false, is_unique: true, is_indexed: false, pii_class: 'none' },
              { slug: 'u3', label: 'U3', field_type: 'text', is_required: false, is_unique: true, is_indexed: false, pii_class: 'none' },
              { slug: 'u4', label: 'U4', field_type: 'text', is_required: false, is_unique: true, is_indexed: false, pii_class: 'none' },
              { slug: 'u5', label: 'U5', field_type: 'text', is_required: false, is_unique: true, is_indexed: false, pii_class: 'none' },
              { slug: 'u6', label: 'U6', field_type: 'text', is_required: false, is_unique: true, is_indexed: false, pii_class: 'none' },
            ],
            validation_rules: [],
          },
        ],
        relations: [],
        pipelines: [
          {
            slug: 'sales',
            name: 'Sales',
            is_default: true,
            stages: [
              { slug: 'qualification', name: 'Qualification', position: 0, probability_bps: 2000, stage_category: 'open', rotting_days: 7 },
              { slug: 'closed_won', name: 'Closed Won', position: 1, probability_bps: 10000, stage_category: 'won' },
            ],
          },
        ],
        views: [],
        lists: [],
        teams: [],
        mail_transports: [],
      },
    };
    await repo.applyConfigPack(ctxA, pack, { dryRun: false });
    await repo.applyConfigPack(ctxB, pack, { dryRun: false });
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  it('upsertSemanticEmbeddings scales in O(1) queries (2 vs 25), dedups last-write-wins, rejects non-finite floats, and respects FORCE RLS', async () => {
    const makeChunk = (i, overrides = {}) => ({
      source_kind: 'company',
      source_id: `emb_src_${i}`,
      object_slug: 'company',
      record_id: null,
      chunk_index: 0,
      content_sha256: `sha_${i}`,
      content_preview: `Preview text ${i}`,
      embedding_model: 'deterministic-hash-v2',
      embedding: makeVec(i, 16),
      metadata: { idx: i },
      ...overrides,
    });

    counter.reset();
    const smallRet = await v24.upsertSemanticEmbeddings(ctxA, [makeChunk(1), makeChunk(2)]);
    const smallQueries = counter.count();
    assert.equal(smallRet, 2);
    assert.equal(smallQueries, 1);

    counter.reset();
    const bigChunks = Array.from({ length: 25 }, (_, i) => makeChunk(100 + i));
    // Include an intra-batch duplicate that must resolve last-write-wins without PG 21000
    bigChunks.push(makeChunk(100, { content_preview: 'Updated preview 100', content_sha256: 'sha_100_v2', embedding: makeVec(999, 16) }));
    const bigRet = await v24.upsertSemanticEmbeddings(ctxA, bigChunks);
    const bigQueries = counter.count();
    assert.equal(bigRet, 26);
    assert.equal(bigQueries, smallQueries);

    // Verify stored vector & last-write-wins via cosine similarity search
    const hits = await v24.searchSemanticEmbeddings(ctxA, makeVec(999, 16), {
      sourceKinds: ['company'],
      limit: 5,
      minSimilarity: 0.99,
    });
    assert.ok(hits.some((h) => h.source_id === 'emb_src_100' && h.content_preview === 'Updated preview 100'));

    // FORCE RLS isolation: ORG_B sees zero ORG_A embeddings
    const hitsB = await v24.searchSemanticEmbeddings(ctxB, makeVec(999, 16), { limit: 10, minSimilarity: 0.01 });
    assert.equal(hitsB.length, 0);

    // Non-finite float rejected with 422 before hitting Postgres
    await assert.rejects(
      () => v24.upsertSemanticEmbeddings(ctxA, [makeChunk(500, { embedding: [0.1, Number.NaN, ...makeVec(1, 14)] })]),
      (err) => err?.code === 'INVALID_EMBEDDING_VECTOR' && err?.status === 422,
    );
    await assert.rejects(
      () => v24.upsertSemanticEmbeddings(ctxA, [makeChunk(501, { embedding: [Number.POSITIVE_INFINITY, ...makeVec(1, 15)] })]),
      (err) => err?.code === 'INVALID_EMBEDDING_VECTOR' && err?.status === 422,
    );

    // P1-CRM-01 regression: concurrent overlapping batches crossing the 500-row chunk boundary
    // T1: [B, A], T2: [499 unrelated keys, B, A] -> global UTF-8 byte sort prevents 40P01 deadlocks
    const embKeyA = 'emb_conc_0000_a';
    const embKeyB = 'emb_conc_zzzz_b';
    const unrelatedEmb = Array.from({ length: 499 }, (_, i) =>
      makeChunk(1000 + i, {
        source_kind: 'deal',
        source_id: `emb_conc_mid_${String(i).padStart(4, '0')}`,
        object_slug: 'deal',
      }),
    );
    // Pre-seed A and B so both concurrent txs take real UPDATE row locks on conflict
    await v24.upsertSemanticEmbeddings(ctxA, [
      makeChunk(1, { source_kind: 'deal', source_id: embKeyA, object_slug: 'deal' }),
      makeChunk(2, { source_kind: 'deal', source_id: embKeyB, object_slug: 'deal' }),
    ]);

    const t1Emb = [
      makeChunk(3, { source_kind: 'deal', source_id: embKeyB, object_slug: 'deal', content_preview: 't1_B' }),
      makeChunk(4, { source_kind: 'deal', source_id: embKeyA, object_slug: 'deal', content_preview: 't1_A' }),
    ];
    const t2Emb = [
      ...unrelatedEmb,
      makeChunk(5, { source_kind: 'deal', source_id: embKeyB, object_slug: 'deal', content_preview: 't2_B' }),
      makeChunk(6, { source_kind: 'deal', source_id: embKeyA, object_slug: 'deal', content_preview: 't2_A' }),
    ];
    const [concEmb1, concEmb2] = await Promise.all([
      v24.upsertSemanticEmbeddings(ctxA, t1Emb),
      v24.upsertSemanticEmbeddings(ctxA, t2Emb),
    ]);
    assert.equal(concEmb1, 2);
    assert.equal(concEmb2, 501);

    const embRowCount = await withOrgTx(appPool, ORG_A, async (client) => {
      const r = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM public.crm_semantic_embeddings WHERE source_kind = 'deal' AND source_id LIKE 'emb_conc_%'`,
      );
      return r.rows[0].cnt;
    });
    assert.equal(embRowCount, 501);
  });

  it('upsertRelationshipScores scales in O(1) queries (2 vs 25), dedups last-write-wins, and respects FORCE RLS', async () => {
    const makeScore = (id, score, overrides = {}) => ({
      object_slug: 'person',
      record_id: id,
      score,
      tier: score >= 80 ? 'very_strong' : score >= 60 ? 'strong' : 'warm',
      emails_sent: 3,
      emails_received: 2,
      meetings_count: 1,
      calls_count: 0,
      median_reply_hours: score % 2 === 0 ? 4.5 : null,
      last_interaction_at: score % 2 === 0 ? '2026-12-20T12:00:00.000Z' : null,
      strongest_actor_id: score % 2 === 0 ? 'rep_maya' : null,
      strongest_actor_score: score,
      team_connections: [{ actor_id: 'rep_maya', score, touches: 5, last_at: '2026-12-20T12:00:00.000Z' }],
      trend: 'rising',
      ...overrides,
    });

    const idsSmall = [randomUUID(), randomUUID()];
    counter.reset();
    const rSmall = await v24.upsertRelationshipScores(ctxA, [makeScore(idsSmall[0], 70), makeScore(idsSmall[1], 80)]);
    const qSmall = counter.count();
    assert.equal(rSmall, 2);
    assert.equal(qSmall, 1);

    const idsBig = Array.from({ length: 25 }, () => randomUUID());
    const bigInput = idsBig.map((id, idx) => makeScore(id, 40 + idx));
    // Intra-batch duplicates with mixed UUID case and PG braced UUID formatting -> zero SQLSTATE 21000, last-write-wins
    bigInput.push(makeScore(idsBig[0].toUpperCase(), 88, { tier: 'very_strong', trend: 'cooling' }));
    bigInput.push(makeScore(`{${idsBig[0].toUpperCase()}}`, 95, { tier: 'very_strong', trend: 'steady' }));

    counter.reset();
    const rBig = await v24.upsertRelationshipScores(ctxA, bigInput);
    const qBig = counter.count();
    assert.equal(rBig, 27);
    assert.equal(qBig, 1);
    assert.equal(qBig, qSmall);

    const listedA = await v24.listRelationshipScores(ctxA, { object_slug: 'person', record_ids: [idsBig[0]] });
    assert.equal(listedA.length, 1);
    assert.equal(listedA[0].score, 95);
    assert.equal(listedA[0].trend, 'steady');

    // Explicit lowercase + uppercase pair on a brand-new UUID in one batch (P1-2 regression)
    const caseUuid = randomUUID();
    counter.reset();
    const rCase = await v24.upsertRelationshipScores(ctxA, [
      makeScore(caseUuid.toLowerCase(), 30, { tier: 'weak', trend: 'cooling' }),
      makeScore(caseUuid.toUpperCase(), 91, { tier: 'very_strong', trend: 'rising' }),
    ]);
    assert.equal(rCase, 2);
    assert.equal(counter.count(), 1);
    const listedCase = await v24.listRelationshipScores(ctxA, { object_slug: 'person', record_ids: [caseUuid] });
    assert.equal(listedCase.length, 1);
    assert.equal(listedCase[0].score, 91);
    assert.equal(listedCase[0].trend, 'rising');

    // Pass 5C P1-2 regression: interleaved UUID aliases [canonical(10), {UPPER}(20), canonical(30)] -> score 30 wins!
    const interleaveUuid = randomUUID();
    const rInter = await v24.upsertRelationshipScores(ctxA, [
      makeScore(interleaveUuid, 10, { tier: 'weak', trend: 'cooling' }),
      makeScore(`{${interleaveUuid.toUpperCase()}}`, 20, { tier: 'weak', trend: 'steady' }),
      makeScore(interleaveUuid, 30, { tier: 'warm', trend: 'rising' }),
    ]);
    assert.equal(rInter, 3);
    const listedInter = await v24.listRelationshipScores(ctxA, { object_slug: 'person', record_ids: [interleaveUuid] });
    assert.equal(listedInter.length, 1);
    assert.equal(listedInter[0].score, 30);
    assert.equal(listedInter[0].trend, 'rising');

    // Pass 5C P1-2 regression across 500-row batch boundary: [canonical(10), 500 unrelated, {UPPER}(20), canonical(30)] -> score 30 wins!
    const crossBoundaryUuid = randomUUID();
    const crossUnrelated = Array.from({ length: 500 }, (_, i) => makeScore(randomUUID(), 40 + (i % 50)));
    const rCross = await v24.upsertRelationshipScores(ctxA, [
      makeScore(crossBoundaryUuid, 10, { tier: 'weak', trend: 'cooling' }),
      ...crossUnrelated,
      makeScore(`{${crossBoundaryUuid.toUpperCase()}}`, 20, { tier: 'weak', trend: 'steady' }),
      makeScore(crossBoundaryUuid, 30, { tier: 'warm', trend: 'rising' }),
    ]);
    assert.equal(rCross, 503);
    const listedCross = await v24.listRelationshipScores(ctxA, { object_slug: 'person', record_ids: [crossBoundaryUuid] });
    assert.equal(listedCross.length, 1);
    assert.equal(listedCross[0].score, 30);
    assert.equal(listedCross[0].trend, 'rising');

    // Pass 5C P1-CRM-01 regression: concurrent overlapping batches crossing the 500-row chunk boundary
    // T1: [B, A], T2: [499 unrelated UUIDs, B, A] -> global PG uuid sort prevents 40P01 deadlocks
    const scoreIdA = '00000000-0000-7000-8000-000000000001';
    const scoreIdB = 'ffffffff-ffff-7fff-8fff-ffffffffffff';
    const unrelatedScores = Array.from({ length: 499 }, (_, i) =>
      makeScore(`80000000-0000-7000-8000-${String(i + 1).padStart(12, '0')}`, 50 + (i % 40), { object_slug: 'company' }),
    );
    // Pre-seed A and B so both concurrent transactions acquire real UPDATE row locks
    await v24.upsertRelationshipScores(ctxA, [
      makeScore(scoreIdA, 15, { object_slug: 'company' }),
      makeScore(scoreIdB, 25, { object_slug: 'company' }),
    ]);

    const t1Scores = [
      makeScore(scoreIdB, 77, { object_slug: 'company' }),
      makeScore(scoreIdA, 66, { object_slug: 'company' }),
    ];
    const t2Scores = [
      ...unrelatedScores,
      makeScore(scoreIdB, 88, { object_slug: 'company' }),
      makeScore(scoreIdA, 99, { object_slug: 'company' }),
    ];
    const [concScore1, concScore2] = await Promise.all([
      v24.upsertRelationshipScores(ctxA, t1Scores),
      v24.upsertRelationshipScores(ctxA, t2Scores),
    ]);
    assert.equal(concScore1, 2);
    assert.equal(concScore2, 501);

    const companyScoreCount = await withOrgTx(appPool, ORG_A, async (client) => {
      const r = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM public.crm_relationship_scores WHERE object_slug = 'company'`,
      );
      return r.rows[0].cnt;
    });
    assert.equal(companyScoreCount, 501);

    const listedB = await v24.listRelationshipScores(ctxB, { object_slug: 'person', record_ids: [idsBig[0]] });
    assert.equal(listedB.length, 0);
  });

  it('syncCdpCohort scales in O(1) queries (2 vs 25), preserves owner_id & optional fields, dedups intra-batch, and returns exact counters', async () => {
    // Pre-seed an existing company & person owned by 'rep_original'
    const existingComp = await repo.createRecord(ctxA, 'company', {
      name: 'Original Acme Corp',
      domain_norm: 'origacme.example',
      owner_id: 'rep_original',
    });
    const existingPerson = await repo.createRecord(ctxA, 'person', {
      first_name: 'ExistingFirst',
      last_name: 'ExistingLast',
      title: 'VP Procurement',
      primary_email_norm: 'keepowner@origacme.example',
      company_id: existingComp.id,
      owner_id: 'rep_original',
    });

    // Small cohort (2 members)
    counter.reset();
    const smallRes = await repo.syncCdpCohort(ctxA, {
      cohort_slug: 'wave4_cohort_small',
      cohort_name: 'Wave 4 Small Cohort',
      members: [
        {
          action: 'upsert',
          email: 'keepowner@origacme.example',
          company_domain: 'origacme.example',
          consent_state: 'granted',
          traits: { tier: 'enterprise' },
        },
        {
          action: 'upsert',
          email: 'small2@smallco.example',
          first_name: 'Small',
          company_domain: 'smallco.example',
          company_name: 'SmallCo',
          consent_state: 'granted',
          traits: { tier: 'mid' },
        },
      ],
    });
    const qSmall = counter.count();
    assert.equal(qSmall, 7);
    assert.deepEqual(smallRes, {
      listSlug: 'wave4_cohort_small',
      upserted: 2,
      removed: 0,
      consentSuppressed: 0,
    });

    // Verify owner_id and existing optional fields were NOT overwritten!
    const compAfter = (await repo.getRecord(ctxA, 'company', String(existingComp.id))).record;
    assert.equal(compAfter.owner_id, 'rep_original');
    assert.equal(compAfter.name, 'Original Acme Corp');

    const personAfter = (await repo.getRecord(ctxA, 'person', String(existingPerson.id))).record;
    assert.equal(personAfter.owner_id, 'rep_original');
    assert.equal(personAfter.first_name, 'ExistingFirst');
    assert.equal(personAfter.last_name, 'ExistingLast');
    assert.equal(personAfter.title, 'VP Procurement');
    assert.equal(personAfter.consent_state, 'granted');

    // Big cohort (25 unique members + intra-batch duplicate email & duplicate domain)
    const bigMembers = [];
    for (let i = 0; i < 25; i++) {
      bigMembers.push({
        action: 'upsert',
        email: `member${i}@cohortco${i % 5}.example`,
        first_name: `First${i}`,
        company_domain: `cohortco${i % 5}.example`,
        company_name: `CohortCo ${i % 5}`,
        consent_state: 'granted',
        traits: { rank: i },
      });
    }
    // Duplicate email with updated title (must coalesce without PG 21000)
    bigMembers.push({
      action: 'upsert',
      email: 'MEMBER0@cohortco0.example',
      title: 'Chief Buyer',
      company_domain: 'https://www.COHORTCO0.example/',
      consent_state: 'granted',
      traits: { rank: 999 },
    });

    counter.reset();
    const bigRes = await repo.syncCdpCohort(ctxA, {
      cohort_slug: 'wave4_cohort_big',
      cohort_name: 'Wave 4 Big Cohort',
      members: bigMembers,
    });
    const qBig = counter.count();
    const bigQueriesSql = counter.snapshot();
    assert.deepEqual(bigRes, {
      listSlug: 'wave4_cohort_big',
      upserted: 26,
      removed: 0,
      consentSuppressed: 0,
    });
    assert.equal(qBig, 7);
    assert.equal(qBig, qSmall);
    assert.ok(bigQueriesSql.some((s) => s.includes('ORDER BY u.domain_norm COLLATE "C"')));
    assert.ok(bigQueriesSql.some((s) => s.includes('ORDER BY u.email COLLATE "C"')));

    // Now test exact counters on follow-up sync:
    // - member1: withdrawn (was in list -> deleted from list, consentSuppressed=1, removed=0)
    // - member2: action='remove' (was in list -> deleted from list, removed=1)
    // - never_in_list: action='remove' (not in list -> removed stays 1!)
    // - member3: upsert (upserted=1)
    counter.reset();
    const deltaRes = await repo.syncCdpCohort(ctxA, {
      cohort_slug: 'wave4_cohort_big',
      cohort_name: 'Wave 4 Big Cohort',
      members: [
        { action: 'upsert', email: 'member1@cohortco1.example', consent_state: 'withdrawn', traits: {} },
        { action: 'remove', email: 'member2@cohortco2.example', consent_state: 'granted', traits: {} },
        { action: 'remove', email: 'neverinlist@cohortco0.example', consent_state: 'granted', traits: {} },
        { action: 'upsert', email: 'member3@cohortco3.example', consent_state: 'granted', traits: { refreshed: true } },
      ],
    });
    assert.equal(counter.count(), 6);
    assert.deepEqual(deltaRes, {
      listSlug: 'wave4_cohort_big',
      upserted: 1,
      removed: 1,
      consentSuppressed: 1,
    });

    const listEntries = await repo.getListEntries(ctxA, 'wave4_cohort_big');
    assert.equal(listEntries.entries.length, 23);
    assert.equal(listEntries.entries.some((e) => e.primary_email_norm === 'member1@cohortco1.example'), false);
    assert.equal(listEntries.entries.some((e) => e.primary_email_norm === 'member2@cohortco2.example'), false);

    // Verify coalesced duplicate email got updated title ('Chief Buyer') and original first_name ('First0')
    const member0 = listEntries.entries.find((e) => e.primary_email_norm === 'member0@cohortco0.example');
    assert.equal(member0?.first_name, 'First0');
    assert.equal(member0?.title, 'Chief Buyer');

    // P1-1 regression: sequential membership transitions for duplicate normalized emails in a single batch
    // 1. Seed an existing member with added_by = 'rep_manual' in a fresh cohort list
    const manualPerson = await repo.createRecord(ctxA, 'person', {
      first_name: 'Manual',
      primary_email_norm: 'manual_member@transitions.example',
    });
    await withOrgTx(appPool, ORG_A, async (client) => {
      const l = await client.query(
        `INSERT INTO public.crm_lists (org_id, slug, name, target_object_slug)
         VALUES ($1, 'wave4_transitions', 'Wave 4 Transitions', 'person')
         RETURNING id`,
        [ORG_A],
      );
      await client.query(
        `INSERT INTO public.crm_list_entries (org_id, list_id, record_id, entry_values_json, added_by)
         VALUES ($1, $2, $3, '{}'::jsonb, 'rep_manual')`,
        [ORG_A, l.rows[0].id, manualPerson.id],
      );
    });

    const transRes = await repo.syncCdpCohort(ctxA, {
      cohort_slug: 'wave4_transitions',
      cohort_name: 'Wave 4 Transitions',
      members: [
        // Case A: initially absent member with [granted/upsert, granted/remove] -> upserted: 1, removed: 1, absent at end
        { action: 'upsert', email: 'bounce@transitions.example', consent_state: 'granted', traits: { step: 1 } },
        { action: 'remove', email: 'BOUNCE@transitions.example', consent_state: 'granted', traits: {} },
        // Case B: existing member (added_by='rep_manual') with [granted/remove, granted/upsert] -> removed: 1, upserted: 1, added_by='connections-cdp'
        { action: 'remove', email: 'manual_member@transitions.example', consent_state: 'granted', traits: {} },
        { action: 'upsert', email: 'MANUAL_MEMBER@transitions.example', consent_state: 'granted', traits: { step: 2 } },
        // Case C: repeated withdrawn entries for the same email -> consentSuppressed: 2
        { action: 'upsert', email: 'double_optout@transitions.example', consent_state: 'withdrawn', traits: {} },
        { action: 'upsert', email: 'DOUBLE_OPTOUT@transitions.example', consent_state: 'withdrawn', traits: {} },
      ],
    });
    assert.deepEqual(transRes, {
      listSlug: 'wave4_transitions',
      upserted: 2,
      removed: 2,
      consentSuppressed: 2,
    });

    const transEntries = await repo.getListEntries(ctxA, 'wave4_transitions');
    assert.equal(transEntries.entries.length, 1);
    assert.equal(transEntries.entries[0].primary_email_norm, 'manual_member@transitions.example');
    assert.equal(transEntries.entries[0].added_by, 'connections-cdp');
    assert.deepEqual(transEntries.entries[0].entry_values_json.traits, { step: 2 });

    // P1-3 regression: concurrent syncCdpCohort calls with opposite input orders complete cleanly without deadlock
    const forwardConcurrent = Array.from({ length: 12 }, (_, i) => ({
      action: 'upsert',
      email: `conc_${String(i).padStart(2, '0')}@conc${i % 4}.example`,
      company_domain: `conc${i % 4}.example`,
      company_name: `Conc Co ${i % 4}`,
      consent_state: 'granted',
      traits: { seq: i },
    }));
    const [concA, concB] = await Promise.all([
      repo.syncCdpCohort(ctxA, {
        cohort_slug: 'wave4_concurrent',
        cohort_name: 'Wave 4 Concurrent',
        members: forwardConcurrent,
      }),
      repo.syncCdpCohort(ctxA, {
        cohort_slug: 'wave4_concurrent',
        cohort_name: 'Wave 4 Concurrent',
        members: [...forwardConcurrent].reverse(),
      }),
    ]);
    assert.equal(concA.upserted, 12);
    assert.equal(concB.upserted, 12);

    // FORCE RLS isolation: ORG_B cannot see ORG_A's list
    await assert.rejects(
      () => repo.getListEntries(ctxB, 'wave4_cohort_big'),
      (err) => err?.code === 'LIST_NOT_FOUND' && err?.status === 404,
    );
  });

  it('syncCustomFieldIndexes batches unique field DELETE + INSERT in O(1) queries (2 vs 6 unique fields)', async () => {
    // Prime schema cache for both objects
    await repo.createRecord(ctxA, 'wave4_multi_u2', { display_name: 'Warm2', u1: 'w2_1', u2: 'w2_2' });
    await repo.createRecord(ctxA, 'wave4_multi_u6', {
      display_name: 'Warm6',
      u1: 'w6_1', u2: 'w6_2', u3: 'w6_3', u4: 'w6_4', u5: 'w6_5', u6: 'w6_6',
    });

    counter.reset();
    await repo.createRecord(ctxA, 'wave4_multi_u2', { display_name: 'Rec2', u1: 'a2_1', u2: 'a2_2' });
    const qU2 = counter.count();

    counter.reset();
    const rec6 = await repo.createRecord(ctxA, 'wave4_multi_u6', {
      display_name: 'Rec6',
      u1: 'a6_1', u2: 'a6_2', u3: 'a6_3', u4: 'a6_4', u5: 'a6_5', u6: 'a6_6',
    });
    const qU6 = counter.count();
    assert.equal(qU2, 4);
    assert.equal(qU6, 4);

    // Duplicate unique value must still throw PG 23505
    await assert.rejects(
      () => repo.createRecord(ctxA, 'wave4_multi_u6', { display_name: 'Dup6', u4: 'A6_4' }),
      (err) => err?.code === '23505',
    );

    // Clearing u4 on rec6 releases its unique lock so another record can claim it
    await repo.updateRecord(ctxA, 'wave4_multi_u6', String(rec6.id), { u4: null });
    const reclaimed = await repo.createRecord(ctxA, 'wave4_multi_u6', { display_name: 'Reclaim6', u4: 'a6_4' });
    assert.ok(reclaimed.id);
  });

  it('createQuote batches line items in O(1) queries (2 vs 25) and preserves exact order & totals', async () => {
    const deal = await repo.createRecord(ctxA, 'deal', {
      title: 'Wave 4 Quote Deal',
      pipeline_slug: 'sales',
      stage_slug: 'qualification',
      amount_cents: 1000,
    });

    const makeItems = (n) =>
      Array.from({ length: n }, (_, i) => ({
        name: `Line Item #${i + 1}`,
        sku: `SKU-${String(i + 1).padStart(3, '0')}`,
        quantity: i + 1,
        unit_price_cents: 1000 * (i + 1),
        discount_bps: (i % 3) * 500,
        billing_interval: i % 2 === 0 ? 'one_time' : 'monthly',
      }));

    counter.reset();
    const q2 = await repo.createQuote(ctxA, String(deal.id), {
      title: 'Quote 2 Items',
      currency: 'USD',
      line_items: makeItems(2),
      sync_to_deal: true,
    });
    const count2 = counter.count();

    counter.reset();
    const items25 = makeItems(25);
    const q25 = await repo.createQuote(ctxA, String(deal.id), {
      title: 'Quote 25 Items',
      currency: 'USD',
      line_items: items25,
      sync_to_deal: true,
    });
    const count25 = counter.count();

    assert.equal(count2, 6);
    assert.equal(count25, 6);
    assert.equal(q2.line_items.length, 2);
    assert.equal(q25.line_items.length, 25);
    assert.deepEqual(
      q25.line_items.map((li) => li.name),
      items25.map((li) => li.name),
    );
    assert.deepEqual(
      q25.line_items.map((li) => li.sku),
      items25.map((li) => li.sku),
    );
    const expectedTotal = items25.reduce(
      (sum, it) => sum + Math.round((it.quantity * it.unit_price_cents * (10000 - it.discount_bps)) / 10000),
      0,
    );
    assert.equal(Number(q25.quote.total_cents), expectedTotal);
  });

  it('batchUpsert dispatches single-unique custom objects to batchUpsertCustomTx in O(1) queries (2 vs 25) with ordered results', async () => {
    // Seed 1 existing record to test mixed create + update ordering
    const pre = await repo.createRecord(ctxA, 'wave4_contract', {
      display_name: 'Existing Contract',
      contract_code: 'W4-EXIST',
      tier: 'bronze',
    });

    counter.reset();
    const small = await repo.batchUpsert(ctxA, 'wave4_contract', 'contract_code', [
      { contract_code: 'W4-S1', display_name: 'S1', tier: 'gold' },
      { contract_code: 'W4-S2', display_name: 'S2', tier: 'silver' },
    ]);
    const qSmall = counter.count();
    assert.equal(small.coalescedInputCount, 0);
    assert.deepEqual(
      small.results.map((r) => ({ key: r.key, action: r.action })),
      [
        { key: 'w4-s1', action: 'created' },
        { key: 'w4-s2', action: 'created' },
      ],
    );

    const bigRecords = [
      { contract_code: 'W4-EXIST', display_name: 'Existing Updated', tier: 'platinum' },
      ...Array.from({ length: 24 }, (_, i) => ({
        contract_code: `W4-B${i}`,
        display_name: `Big ${i}`,
        tier: i % 2 === 0 ? 'gold' : 'silver',
      })),
      // Duplicate of W4-B0 -> coalesced
      { contract_code: 'w4-b0', tier: 'diamond' },
    ];

    counter.reset();
    const big = await repo.batchUpsert(ctxA, 'wave4_contract', 'contract_code', bigRecords);
    const qBig = counter.count();

    assert.equal(big.coalescedInputCount, 1);
    assert.equal(big.results.length, 25);
    assert.equal(big.results[0].key, 'w4-exist');
    assert.equal(big.results[0].action, 'updated');
    assert.equal(big.results[0].id, String(pre.id));
    for (let i = 0; i < 24; i++) {
      assert.equal(big.results[i + 1].key, `w4-b${i}`);
      assert.equal(big.results[i + 1].action, 'created');
    }
    // Pure-insert batch = 5 queries; mixed update+insert batch = 6 queries, both O(1) independent of N
    assert.equal(qSmall, 5);
    assert.equal(qBig, 6);

    // Verify coalesced value landed
    const b0 = (await repo.getRecord(ctxA, 'wave4_contract', big.results[1].id)).record;
    assert.equal(b0.values_json.tier, 'diamond');
  });

  it('getRecordsByIds fetches 2 vs 25 people in 1 read query, preserves order, skips archived & non-UUIDs, and respects FORCE RLS', async () => {
    const peopleA = [];
    for (let i = 0; i < 25; i++) {
      const p = await repo.createRecord(ctxA, 'person', {
        first_name: `BatchPerson${i}`,
        primary_email_norm: `bp${i}@getbyids.example`,
      });
      peopleA.push(p);
    }
    const archivedPerson = await repo.createRecord(ctxA, 'person', {
      first_name: 'ArchivedPerson',
      primary_email_norm: 'archived@getbyids.example',
    });
    await repo.archiveRecord(ctxA, 'person', String(archivedPerson.id));

    const personB = await repo.createRecord(ctxB, 'person', {
      first_name: 'OrgBPerson',
      primary_email_norm: 'orgb@getbyids.example',
    });

    const smallIds = [String(peopleA[1].id), String(peopleA[0].id)];
    counter.reset();
    const gotSmall = await repo.getRecordsByIds(ctxA, 'person', smallIds);
    const qSmall = counter.count();
    assert.equal(qSmall, 1);
    assert.deepEqual(gotSmall.map((r) => r.id), smallIds);

    const bigIds = [
      ...peopleA.slice().reverse().map((p) => String(p.id)),
      String(archivedPerson.id),
      String(personB.id),
      'not-a-valid-uuid',
    ];
    counter.reset();
    const gotBig = await repo.getRecordsByIds(ctxA, 'person', bigIds);
    const qBig = counter.count();
    assert.equal(qBig, 1);
    assert.equal(gotBig.length, 25);
    assert.deepEqual(
      gotBig.map((r) => r.id),
      peopleA.slice().reverse().map((p) => String(p.id)),
    );

    // P1-2 regression: UPPERCASE and mixed-case duplicate UUIDs resolve and deduplicate cleanly
    const upperIds = [
      String(peopleA[3].id).toUpperCase(),
      `  ${String(peopleA[1].id).toUpperCase()}  `,
      String(peopleA[3].id).toLowerCase(),
    ];
    counter.reset();
    const gotUpper = await repo.getRecordsByIds(ctxA, 'person', upperIds);
    assert.equal(counter.count(), 1);
    assert.deepEqual(
      gotUpper.map((r) => r.id),
      [String(peopleA[3].id), String(peopleA[1].id)],
    );

    // Empty or all-invalid IDs issue 0 DB queries
    counter.reset();
    assert.deepEqual(await repo.getRecordsByIds(ctxA, 'person', ['bad-id', '']), []);
    assert.equal(counter.count(), 0);
  });
});
