import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Wave 15 Live Postgres 18 FORCE RLS Performance Pass (v2.3.1): InitPlan RLS, 15 New Indexes, Cache Write-Invalidation, GIN Hybrid Search, Custom UNNEST Bulk, Discovery ETag, and Governance Bootstrap', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let app;

  const ORG_A = 'org_wave15_alpha';
  const ORG_B = 'org_wave15_beta';
  const TOKEN = 'wave15_live_token';

  const authHeaders = (orgId = ORG_A, actorId = 'admin_a', role = 'admin') => ({
    authorization: `Bearer ${TOKEN}`,
    'x-archway-org-id': orgId,
    'x-archway-actor-id': actorId,
    'x-archway-role': role,
    'content-type': 'application/json',
  });

  before(async () => {
    adminPool = createCrmPool(ADMIN_URL);
    await applyCrmMigrations(adminPool, {
      appRole: 'crm_app',
      appPassword: 'crm_app_wave15_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave15_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'wave15_reply_signing_secret_32_bytes_ok',
      portalSigningSecret: 'wave15_portal_signing_secret_32_bytes_ok',
      webhookMasterSecret: 'wave15_webhook_master_secret_32_bytes_ok',
      vaultMasterKey: 'wave15_vault_master_key_32_bytes_ok_1234',
      portalsBaseUrl: 'https://portals.crm.archwayai.com',
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
    });
    app = created.app;

    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'),
    );
    for (const orgId of [ORG_A, ORG_B]) {
      const res = await app.fetch(
        new Request('http://local/v1/config', {
          method: 'PUT',
          headers: authHeaders(orgId),
          body: JSON.stringify({ pack, dryRun: false }),
        }),
      );
      assert.equal(res.status, 200);
    }
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it('proves tenant-table InitPlan FORCE RLS, 0018 indexes, immediate cache invalidation on writes, GIN hybrid search, custom UNNEST bulk ingest, discovery ETag/304, and governance bootstrap', async () => {
    // 1. Verify all tenant crm_* tables use InitPlan scalar-subquery FORCE RLS via public.archway_org_id() & 0018 indexes exist
    const rlsCheck = await adminPool.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE qual ~* '\\(\\s*select\\s+(?:public\\.)?archway_org_id\\(\\)') ::int AS initplan_policies
       FROM pg_policies
       WHERE schemaname = 'public' AND tablename LIKE 'crm_%' AND tablename <> 'crm_schema_migrations' AND policyname = 'tenant_isolation'`,
    );
    assert.equal(rlsCheck.rows[0].total, 102);
    assert.equal(rlsCheck.rows[0].initplan_policies, rlsCheck.rows[0].total);

    const idxCheck = await adminPool.query(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = 'public'
         AND indexname IN (
           'crm_tasks_org_status_prio_due_idx',
           'crm_deals_org_open_amount_idx',
           'crm_role_policies_actors_gin_idx',
           'crm_activities_org_kind_occurred_idx',
           'crm_deals_fts_idx',
           'crm_companies_fts_idx',
           'crm_people_fts_idx'
         )`,
    );
    assert.equal(idxCheck.rows.length, 7);

    // 2. Verify discovery ETag + Cache-Control + 304 Not Modified
    const oa1 = await app.fetch(new Request('http://local/v1/openapi.json'));
    assert.equal(oa1.status, 200);
    assert.match(oa1.headers.get('cache-control') ?? '', /public, max-age=300/);
    const etag = oa1.headers.get('etag');
    assert.ok(etag);
    const oaSpec = await oa1.json();
    assert.equal(oaSpec.info.version, '2.7.0');
    assert.ok(Object.keys(oaSpec.paths).length >= 130);
    assert.ok(oaSpec.paths['/v1/governance/bootstrap']);

    const oa304 = await app.fetch(new Request('http://local/v1/openapi.json', { headers: { 'if-none-match': etag } }));
    assert.equal(oa304.status, 304);

    const llms1 = await app.fetch(new Request('http://local/v1/llms-full.txt'));
    assert.equal(llms1.status, 200);
    assert.match(llms1.headers.get('cache-control') ?? '', /public, max-age=300/);
    const llmsEtag = llms1.headers.get('etag');
    assert.ok(llmsEtag);
    const llms304 = await app.fetch(new Request('http://local/v1/llms-full.txt', { headers: { 'if-none-match': llmsEtag } }));
    assert.equal(llms304.status, 304);

    // 3. Prove RBAC cache & agent auth cache invalidate IMMEDIATELY on write (zero stale authorization!)
    const deal = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/deal/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({
              title: 'Glacier Cold-Chain Expansion',
              pipeline_slug: 'wholesale',
              stage_slug: 'proposal',
              amount_cents: 8200000,
              currency: 'USD',
              owner_id: 'admin_a',
            }),
          }),
        )
      ).json()
    ).record;

    // Warm RBAC cache for rep_cached (no policy yet -> allowed)
    const beforePolicyRead = await app.fetch(
      new Request(`http://local/v1/objects/deal/records/${deal.id}`, {
        headers: authHeaders(ORG_A, 'rep_cached', 'rep'),
      }),
    );
    assert.equal(beforePolicyRead.status, 200);

    // Create restrictive role policy -> must invalidate cache IMMEDIATELY and deny on very next call
    const polCreate = await app.fetch(
      new Request('http://local/v1/rbac/policies', {
        method: 'POST',
        headers: authHeaders(ORG_A, 'admin_a', 'admin'),
        body: JSON.stringify({
          slug: 'restrict_deals_owned',
          name: 'Owned Deals Only',
          base_role: 'rep',
          assigned_actor_ids_json: ['rep_cached'],
          rules_json: {
            deal: {
              object_access: { read: true, create: true, update: true, delete: false },
              hidden_fields: [],
              readonly_fields: [],
              row_scope: 'owned',
            },
          },
        }),
      }),
    );
    assert.equal(polCreate.status, 201);

    const afterPolicyRead = await app.fetch(
      new Request(`http://local/v1/objects/deal/records/${deal.id}`, {
        headers: authHeaders(ORG_A, 'rep_cached', 'rep'),
      }),
    );
    assert.equal(afterPolicyRead.status, 403);

    // Agent token auth cache: mint -> authenticate (warms cache) -> kill -> MUST deny immediately with 403 AGENT_KILLED
    const mintRes = await (
      await app.fetch(
        new Request('http://local/v1/agents/principals', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ slug: 'wave15-bot', display_name: 'Wave 15 Bot', autonomy_rung: 'human_approved' }),
        }),
      )
    ).json();
    assert.ok(mintRes.api_key);

    const botRead1 = await app.fetch(
      new Request('http://local/v1/today', {
        headers: { authorization: `Bearer ${mintRes.api_key}` },
      }),
    );
    assert.equal(botRead1.status, 200);
    const botToday = await botRead1.json();
    assert.ok(botToday.onboardingCounts && typeof botToday.onboardingCounts.agentCount === 'number');
    assert.ok(botToday.onboardingCounts.agentCount >= 1);

    const killRes = await app.fetch(
      new Request('http://local/v1/agents/kill-switch', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ reason: 'Immediate cache invalidation test' }),
      }),
    );
    assert.equal(killRes.status, 200);

    const botReadAfterKill = await app.fetch(
      new Request('http://local/v1/today', {
        headers: { authorization: `Bearer ${mintRes.api_key}` },
      }),
    );
    assert.equal(botReadAfterKill.status, 403);
    assert.equal((await botReadAfterKill.json()).error.code, 'AGENT_KILLED');

    // 4. GIN-indexed Hybrid Search: lexical + concept expansion + cross-tenant isolation
    await app.fetch(
      new Request('http://local/v1/objects/deal/records', {
        method: 'POST',
        headers: authHeaders(ORG_B),
        body: JSON.stringify({
          title: 'Beta Secret Glacier Contract',
          pipeline_slug: 'wholesale',
          stage_slug: 'proposal',
          amount_cents: 9999000,
          currency: 'USD',
        }),
      }),
    );

    const searchLex = await (
      await app.fetch(
        new Request('http://local/v1/search/hybrid', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ query: 'Glacier expansion', limit: 10 }),
        }),
      )
    ).json();
    assert.ok(searchLex.hits.some((h) => h.record_id === deal.id));
    assert.equal(searchLex.hits.some((h) => String(h.title).includes('Beta Secret')), false);

    // Concept expansion ("logistics" expands to "cold"/"chain")
    const searchConcept = await (
      await app.fetch(
        new Request('http://local/v1/search/hybrid', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ query: 'logistics', limit: 10 }),
        }),
      )
    ).json();
    assert.ok(searchConcept.hits.some((h) => h.record_id === deal.id));

    // 5. Custom-object UNNEST Bulk Ingest fast path (create + deduplicated update in one job)
    const bulkRows = Array.from({ length: 40 }, (_, i) => ({
      contract_code: `CTR-W15-${String(i).padStart(3, '0')}`,
      display_name: `Wholesale Contract ${i}`,
      annual_contract_value: (i + 1) * 100000,
      net_terms_days: 30,
      tier: i % 2 === 0 ? 'enterprise' : 'growth',
    }));
    // Include an intra-batch duplicate key to prove deterministic coalescing
    bulkRows.push({
      contract_code: 'CTR-W15-000',
      display_name: 'Wholesale Contract 0 Updated',
      annual_contract_value: 999900,
      net_terms_days: 45,
      tier: 'strategic',
    });

    const bulk1 = await app.fetch(
      new Request('http://local/v1/bulk/jobs', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          kind: 'ingest',
          object_slug: 'wholesale_contract',
          unique_field: 'contract_code',
          rows: bulkRows,
        }),
      }),
    );
    assert.equal(bulk1.status, 201);
    const bulk1Json = await bulk1.json();
    assert.equal(bulk1Json.job.status, 'completed');
    assert.equal(bulk1Json.job.processed_rows, 41);
    assert.equal(bulk1Json.job.failed_rows, 0);

    // Re-ingest updates existing rows cleanly without duplicates
    const bulk2 = await app.fetch(
      new Request('http://local/v1/bulk/jobs', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          kind: 'ingest',
          object_slug: 'wholesale_contract',
          unique_field: 'contract_code',
          rows: [{ contract_code: 'CTR-W15-001', display_name: 'Updated Contract 1', annual_contract_value: 555000 }],
        }),
      }),
    );
    assert.equal(bulk2.status, 201);

    const queriedCustom = await (
      await app.fetch(
        new Request('http://local/v1/objects/wholesale_contract/query', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ limit: 100 }),
        }),
      )
    ).json();
    assert.equal(queriedCustom.rows.length, 40);
    const rec0 = queriedCustom.rows.find((r) => r.values_json?.contract_code === 'CTR-W15-000');
    assert.equal(rec0?.display_name, 'Wholesale Contract 0 Updated');
    const rec1 = queriedCustom.rows.find((r) => r.values_json?.contract_code === 'CTR-W15-001');
    assert.equal(rec1?.display_name, 'Updated Contract 1');

    // 6. Governance bootstrap endpoint returns all 7 sections in 1 call
    const bootRes = await app.fetch(
      new Request('http://local/v1/governance/bootstrap', { headers: authHeaders(ORG_A) }),
    );
    assert.equal(bootRes.status, 200);
    const boot = await bootRes.json();
    assert.equal(boot.ok, true);
    assert.ok(Array.isArray(boot.principals) && boot.principals.length >= 1);
    assert.ok(Array.isArray(boot.subscriptions));
    assert.ok(Array.isArray(boot.deliveries));
    assert.ok(Array.isArray(boot.runs));
    assert.ok(Array.isArray(boot.leases));
    assert.ok(Array.isArray(boot.agent_runs));
    assert.ok(boot.integrations?.oauth);
  });
});
