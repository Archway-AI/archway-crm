import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  createCrmPool,
  CrmRepository,
  CrmWave6Repository,
  withOrgRead,
  withOrgTx,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/app.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SQL_DIR = path.join(ROOT, 'sql');
const PACK = JSON.parse(readFileSync(path.join(ROOT, 'packs/b2b-core.crm.json'), 'utf8'));

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

function withDb(baseUrl, dbName, creds) {
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  if (creds) {
    u.username = creds.user;
    u.password = creds.password;
  }
  return u.toString();
}

function collectScanNodes(node, out = [], parentRel = null) {
  if (!node || typeof node !== 'object') return out;
  const nodeType = String(node['Node Type'] || '');
  const ownRel = node['Relation Name'] || node['Function Name'] || null;
  const rel = ownRel || (nodeType === 'Bitmap Index Scan' ? parentRel : null);
  if (/Scan$/i.test(nodeType)) {
    out.push({
      nodeType,
      relation: rel,
      indexName: node['Index Name'] || null,
    });
  }
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) collectScanNodes(child, out, ownRel || parentRel);
  }
  return out;
}

describe(
  'Wave 13A: GIN Hybrid Search (0041 SECURITY DEFINER) & RBAC Analytics Hardening (live PG 18.7)',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const tag = `${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
    const dbName = `crm_w13a_${tag}`;
    const appRole = `crm_app_w13a_${tag}`;
    const appPassword = `w13a_pw_${randomBytes(12).toString('hex')}`;
    const ORG_A = `org_w13a_a_${tag}`;
    const ORG_B = `org_w13a_b_${tag}`;

    let serverPool;
    let adminPool;
    let appPool;
    let app;
    let repo;
    let wave6;

    const authHeaders = (orgId = ORG_A, actorId = 'admin_1', role = 'admin', teamIds = []) => ({
      authorization: 'Bearer w13a_secret_token',
      'x-archway-org-id': orgId,
      'x-archway-actor-id': actorId,
      'x-archway-role': role,
      ...(teamIds.length > 0 ? { 'x-archway-team-ids': teamIds.join(',') } : {}),
      'content-type': 'application/json',
    });

    const apiJson = async (urlPath, opts = {}) => {
      const res = await app.fetch(
        new Request(`http://local${urlPath}`, {
          method: opts.method ?? 'GET',
          headers: opts.headers ?? authHeaders(),
          body: opts.body ? JSON.stringify(opts.body) : undefined,
        }),
      );
      const json = await res.json();
      return { status: res.status, json };
    };

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      serverPool = createCrmPool(ADMIN_URL, { max: 2, pipeline: false });
      serverPool.on('error', () => {});
      await serverPool.query(`CREATE DATABASE "${dbName}"`);

      adminPool = createCrmPool(withDb(ADMIN_URL, dbName), { max: 4, pipeline: false });
      adminPool.on('error', () => {});
      await applyCrmMigrations(adminPool, { appRole, appPassword });

      appPool = createCrmPool(withDb(ADMIN_URL, dbName, { user: appRole, password: appPassword }), {
        max: 8,
        pipeline: false,
      });
      appPool.on('error', () => {});
      await assertNonPrivilegedRuntimeRole(appPool);

      repo = new CrmRepository(appPool);
      wave6 = new CrmWave6Repository(appPool);
      for (const orgId of [ORG_A, ORG_B]) {
        await repo.applyConfigPack(
          { orgId, actorId: 'admin_1', actorKind: 'person', sourceKind: 'api', role: 'admin' },
          PACK,
          { dryRun: false },
        );
      }

      ({ app } = createCrmApp({
        repo,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@w13a.local',
        replyToDomain: 'inbound.w13a.local',
        replySigningSecret: 'w13a_reply_secret_32bytes_long_1',
        portalSigningSecret: 'w13a_portal_secret_32bytes_long_',
        auth: { standaloneToken: 'w13a_secret_token', defaultOrgId: ORG_A },
      }));
    });

    after(async () => {
      await appPool?.end().catch(() => {});
      await adminPool?.end().catch(() => {});
      await serverPool?.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {});
      await serverPool?.query(`DROP ROLE IF EXISTS "${appRole}"`).catch(() => {});
      await serverPool?.end().catch(() => {});
    });

    it('1. crm_hybrid_search_candidate_ids fails closed without app.org_id, isolates tenants, and prevents private-row LIMIT starvation', async () => {
      // Seed Org A and Org B records with identical rare token
      const compA = (
        await apiJson('/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A, 'rep_alice', 'rep'),
          body: { name: 'HeliosCryo OrgA Corp', domain_norm: 'helioscryo-a.example', owner_id: 'rep_alice' },
        })
      ).json.record;
      const compB = (
        await apiJson('/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_B, 'rep_bob', 'rep'),
          body: { name: 'HeliosCryo OrgB Secret', domain_norm: 'helioscryo-b.example', owner_id: 'rep_bob' },
        })
      ).json.record;

      // 1a. No app.org_id -> fail closed (0 rows)
      const noOrgRes = await appPool.query(
        `SELECT * FROM public.crm_hybrid_search_candidate_ids(
           ARRAY['company']::text[], 'HeliosCryo', 'helioscryo', true, 'admin_1', ARRAY[]::uuid[]
         )`,
      );
      assert.equal(noOrgRes.rows.length, 0, 'Must return 0 rows when app.org_id is unset');

      // 1b. Cross-tenant isolation: Org A never sees Org B's candidate ID
      const orgACands = await withOrgRead(appPool, ORG_A, async (client) => {
        const r = await client.query(
          `SELECT object_slug, record_id::text
           FROM public.crm_hybrid_search_candidate_ids(
             ARRAY['company']::text[], 'HeliosCryo', 'helioscryo', true, 'admin_1', ARRAY[]::uuid[]
           )`,
        );
        return r.rows;
      });
      assert.ok(orgACands.some((r) => r.record_id === compA.id));
      assert.equal(orgACands.some((r) => r.record_id === compB.id), false);

      // 1c. Anti-starvation + private visibility: 60 private activities owned by rep_other matching
      // 'AntiStarveToken' must NOT starve rep_alice's 2 visible activities under LIMIT 50.
      await withOrgTx(appPool, ORG_A, async (client) => {
        await client.query(
          `INSERT INTO public.crm_activities (org_id, object_slug, record_id, kind, summary, body_text, visibility_level, actor_kind, actor_id, occurred_at)
           SELECT $1, 'company', $2::uuid, 'note',
                  'AntiStarveToken private secret #' || g,
                  'Confidential rep_other notes #' || g,
                  'private', 'person', 'rep_other',
                  now() - (g || ' seconds')::interval
           FROM generate_series(1, 60) AS g`,
          [ORG_A, compA.id],
        );
      });

      const aliceAct1 = (
        await apiJson('/v1/activities', {
          method: 'POST',
          headers: authHeaders(ORG_A, 'rep_alice', 'rep'),
          body: {
            object_slug: 'company',
            record_id: compA.id,
            kind: 'note',
            summary: 'AntiStarveToken Alice private note',
            body_text: 'Visible only to Alice',
            visibility_level: 'private',
          },
        })
      ).json.activity;
      const aliceAct2 = (
        await apiJson('/v1/activities', {
          method: 'POST',
          headers: authHeaders(ORG_A, 'rep_other', 'rep'),
          body: {
            object_slug: 'company',
            record_id: compA.id,
            kind: 'note',
            summary: 'AntiStarveToken workspace shared note',
            body_text: 'Visible to everyone in Org A',
            visibility_level: 'workspace',
          },
        })
      ).json.activity;

      const aliceHits = await wave6.hybridSearch(
        { orgId: ORG_A, actorId: 'rep_alice', actorKind: 'person', sourceKind: 'api', role: 'rep', teamIds: [] },
        { query: 'AntiStarveToken', objectSlugs: ['activity'], limit: 20 },
      );
      const hitIds = aliceHits.hits.map((h) => h.record_id);
      assert.equal(hitIds.length, 2, `Expected exactly 2 visible hits for rep_alice, got ${hitIds.length}`);
      assert.ok(hitIds.includes(aliceAct1.id));
      assert.ok(hitIds.includes(aliceAct2.id));

      // 1d. Adversarial direct SQL calls against crm_hybrid_search_candidate_ids as crm_app never
      // crash with 22023 (invalid_parameter_value), 54001 (statement_too_complex), or 42601 (syntax_error).
      const hugeOrTsquery = `${'a | '.repeat(40_000)}b`;
      const deepDistinctOrTsquery = Array.from({ length: 5000 }, (_, i) => `tok${i}`).join(' | ');
      const hugeWordsQuery = 'HeliosCryo '.repeat(40_000);
      await withOrgRead(appPool, ORG_A, async (client) => {
        for (const [label, qText, expTsquery, expectMatch] of [
          ['invalid proximity 22023', 'HeliosCryo', 'foo <999999> bar', true],
          ['40k OR stack depth 54001', 'HeliosCryo', hugeOrTsquery, true],
          ['5k distinct OR AST depth', 'HeliosCryo', deepDistinctOrTsquery, true],
          ['syntax error 42601', 'HeliosCryo', '((( | &&&', true],
          ['40k-word p_query 54001', hugeWordsQuery, null, true],
        ]) {
          const r = await client.query(
            `SELECT object_slug, record_id::text
             FROM public.crm_hybrid_search_candidate_ids(
               ARRAY['company']::text[], $1::text, $2::text, true, 'admin_1', ARRAY[]::uuid[]
             )`,
            [qText, expTsquery],
          );
          if (expectMatch) {
            assert.ok(
              r.rows.some((row) => row.record_id === compA.id),
              `Expected fallback match for adversarial case '${label}', got ${JSON.stringify(r.rows)}`,
            );
          }
        }
      });
    });

    it('2. hybridSearch preserves FTS, trigram, concept expansion, company-name deal match, archived exclusion, and fast bounded zero-match fallback', async () => {
      const comp = (
        await apiJson('/v1/objects/company/records', {
          method: 'POST',
          body: { name: 'Boreal ColdChain Logistics', domain_norm: 'borealcold.example', industry: 'Cold Chain' },
        })
      ).json.record;
      const deal = (
        await apiJson('/v1/objects/deal/records', {
          method: 'POST',
          body: {
            title: 'Midwest Pallet Rollout',
            pipeline_slug: 'sales',
            stage_slug: 'proposal',
            company_id: comp.id,
            amount_cents: 4_500_000,
            currency: 'USD',
          },
        })
      ).json.record;
      const archivedDeal = (
        await apiJson('/v1/objects/deal/records', {
          method: 'POST',
          body: {
            title: 'Boreal Archived Ghost Deal',
            pipeline_slug: 'sales',
            stage_slug: 'qualification',
            company_id: comp.id,
            amount_cents: 1_000_000,
            currency: 'USD',
          },
        })
      ).json.record;
      const archivedDealQuote = (
        await apiJson(`/v1/deals/${archivedDeal.id}/quotes`, {
          method: 'POST',
          body: {
            title: 'PhantomArchivedDealQuoteToken Order Form',
            currency: 'USD',
            line_items: [{ name: 'Seats', quantity: 1, unit_price_cents: 1_000_000 }],
          },
        })
      ).json.quote;
      assert.ok(archivedDealQuote?.id, 'Expected quote created on deal before archiving');

      const archivedComp = (
        await apiJson('/v1/objects/company/records', {
          method: 'POST',
          body: { name: 'ArchivedParentCorpToken LLC', domain_norm: 'archived-parent.example' },
        })
      ).json.record;
      const dealUnderArchivedComp = (
        await apiJson('/v1/objects/deal/records', {
          method: 'POST',
          body: {
            title: 'Standalone Quiet Deal Title',
            pipeline_slug: 'sales',
            stage_slug: 'proposal',
            company_id: archivedComp.id,
            amount_cents: 2_000_000,
            currency: 'USD',
          },
        })
      ).json.record;

      await withOrgTx(appPool, ORG_A, async (client) => {
        await client.query(`UPDATE public.crm_deals SET archived_at = now() WHERE id = $1`, [archivedDeal.id]);
        await client.query(`UPDATE public.crm_companies SET archived_at = now() WHERE id = $1`, [archivedComp.id]);
      });

      // Company-name match surfaces linked deal via split UNION branch, excludes archived deal
      const byCompany = await wave6.hybridSearch(
        { orgId: ORG_A, actorId: 'admin_1', actorKind: 'person', sourceKind: 'api', role: 'admin' },
        { query: 'Boreal ColdChain', objectSlugs: ['deal'], limit: 10 },
      );
      assert.ok(byCompany.hits.some((h) => h.record_id === deal.id), 'Deal must match via linked company name');
      assert.equal(byCompany.hits.some((h) => h.record_id === archivedDeal.id), false, 'Archived deal must be excluded');

      // Archived deal's quote is excluded from quote search (definer + outer query), and archived
      // company's name does not match its deal via the company-match branch.
      const archivedQuoteRes = await wave6.hybridSearch(
        { orgId: ORG_A, actorId: 'admin_1', actorKind: 'person', sourceKind: 'api', role: 'admin' },
        { query: 'PhantomArchivedDealQuoteToken', objectSlugs: ['quote'], limit: 10 },
      );
      assert.equal(
        archivedQuoteRes.hits.some((h) => h.record_id === archivedDealQuote.id),
        false,
        'Quote attached to an archived deal must be excluded from hybrid search',
      );
      const archivedCompDealRes = await wave6.hybridSearch(
        { orgId: ORG_A, actorId: 'admin_1', actorKind: 'person', sourceKind: 'api', role: 'admin' },
        { query: 'ArchivedParentCorpToken', objectSlugs: ['deal'], limit: 10 },
      );
      assert.equal(
        archivedCompDealRes.hits.some((h) => h.record_id === dealUnderArchivedComp.id && h.fts_rank !== null),
        false,
        'Archived company must not match deal via company-match branch',
      );
      const archivedCompCands = await withOrgRead(appPool, ORG_A, async (client) => {
        const r = await client.query(
          `SELECT object_slug, record_id::text
           FROM public.crm_hybrid_search_candidate_ids(
             ARRAY['deal', 'quote']::text[], 'ArchivedParentCorpToken', 'archivedparentcorptoken | phantomarchiveddealquotetoken', true, 'admin_1', ARRAY[]::uuid[]
           )`,
        );
        return r.rows;
      });
      assert.equal(archivedCompCands.some((r) => r.record_id === dealUnderArchivedComp.id), false);
      assert.equal(archivedCompCands.some((r) => r.record_id === archivedDealQuote.id), false);

      // Concept expansion ("logistics" expands to "cold"/"chain"/"pallet")
      const byConcept = await wave6.hybridSearch(
        { orgId: ORG_A, actorId: 'admin_1', actorKind: 'person', sourceKind: 'api', role: 'admin' },
        { query: 'logistics', objectSlugs: ['deal'], limit: 10 },
      );
      assert.ok(byConcept.hits.some((h) => h.record_id === deal.id));

      // Zero-match nonsense query completes quickly via bounded fallback with zero lexical/trigram matches
      const tZero = performance.now();
      const zeroRes = await wave6.hybridSearch(
        { orgId: ORG_A, actorId: 'admin_1', actorKind: 'person', sourceKind: 'api', role: 'admin' },
        { query: 'zzzzqxvjklm98765', objectSlugs: ['deal', 'company', 'activity'], limit: 10 },
      );
      assert.ok(performance.now() - tZero < 250, 'Zero-match fallback must stay fast');
      for (const h of zeroRes.hits) {
        assert.equal(h.fts_rank, null, 'Nonsense query must have zero FTS matches');
        assert.ok(h.trigram_score < 0.14, 'Nonsense query must have zero trigram matches');
      }
    });

    it('3. EXPLAIN (ANALYZE, BUFFERS) proves GIN Bitmap Index Scans on 5,000 activities (1st custom & 10th generic call) with zero Seq Scan', async () => {
      const comp = (
        await apiJson('/v1/objects/company/records', {
          method: 'POST',
          body: { name: 'PlanCheck Co', domain_norm: 'plancheck.example' },
        })
      ).json.record;

      await withOrgTx(appPool, ORG_A, async (client) => {
        await client.query(
          `INSERT INTO public.crm_activities (org_id, object_slug, record_id, kind, summary, body_text, visibility_level, actor_kind, actor_id, occurred_at)
           SELECT $1, 'company', $2::uuid, 'note',
                  CASE WHEN g % 500 = 0 THEN 'ZephyrQuantum milestone #' || g ELSE 'Routine status check #' || g END,
                  CASE WHEN g % 500 = 0 THEN 'Detailed ZephyrQuantum rollout notes' ELSE NULL END,
                  'workspace', 'person', 'admin_1',
                  now() - (g || ' minutes')::interval
           FROM generate_series(1, 5000) AS g`,
          [ORG_A, comp.id],
        );
      });
      await adminPool.query('VACUUM ANALYZE public.crm_activities');

      // Exercise 10 consecutive calls inside one session so PG crosses the 5-call generic-plan threshold
      const sessionClient = await appPool.connect();
      try {
        await sessionClient.query('BEGIN');
        await sessionClient.query(`SELECT set_config('app.org_id', $1, true)`, [ORG_A]);
        let tenthMs = 0;
        for (let i = 1; i <= 10; i += 1) {
          const t0 = performance.now();
          const r = await sessionClient.query(
            `SELECT object_slug, record_id FROM public.crm_hybrid_search_candidate_ids(
               ARRAY['activity']::text[], 'ZephyrQuantum', 'zephyrquantum', true, 'admin_1', ARRAY[]::uuid[]
             )`,
          );
          const dt = performance.now() - t0;
          assert.equal(r.rows.length, 10, `Expected 10 matching ZephyrQuantum activities on call ${i}`);
          if (i === 10) tenthMs = dt;
        }
        assert.ok(tenthMs < 250, `Expected 10th generic-plan call < 250ms, got ${tenthMs.toFixed(2)}ms`);

        // Outer crm_app plan uses Function Scan + PK Index Scan, zero Seq Scan on crm_activities
        const outerExplain = await sessionClient.query(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
           WITH candidate_ids AS MATERIALIZED (
             SELECT ci.object_slug, ci.record_id
             FROM public.crm_hybrid_search_candidate_ids(
               ARRAY['activity']::text[], $1::text, $2::text, true, 'admin_1', ARRAY[]::uuid[]
             ) ci
           ),
           activity_rows AS (
             SELECT a.id FROM candidate_ids ci
             JOIN public.crm_activities a ON a.id = ci.record_id
             WHERE ci.object_slug = 'activity'
             LIMIT 50
           )
           SELECT * FROM activity_rows`,
          ['ZephyrQuantum', 'zephyrquantum'],
        );
        const outerScans = collectScanNodes(outerExplain.rows[0]['QUERY PLAN'][0].Plan);
        assert.ok(
          outerScans.some((s) => s.nodeType === 'Function Scan' && s.relation === 'crm_hybrid_search_candidate_ids'),
          `Expected Function Scan on crm_hybrid_search_candidate_ids, got ${JSON.stringify(outerScans)}`,
        );
        assert.equal(
          outerScans.some((s) => s.nodeType === 'Seq Scan' && s.relation === 'crm_activities'),
          false,
          `Unexpected Seq Scan on crm_activities: ${JSON.stringify(outerScans)}`,
        );

        // Bounded fallback query on crm_activities uses crm_activities_org_occurred_id_idx (no Seq Scan)
        const fallbackExplain = await sessionClient.query(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
           SELECT a.id FROM (
             SELECT a.* FROM public.crm_activities a
             ORDER BY a.occurred_at DESC, a.id DESC
             LIMIT 250
           ) a
           LIMIT 50`,
        );
        const fallbackScans = collectScanNodes(fallbackExplain.rows[0]['QUERY PLAN'][0].Plan);
        assert.ok(
          fallbackScans.some(
            (s) =>
              (s.nodeType === 'Index Scan' || s.nodeType === 'Index Only Scan') &&
              s.indexName === 'crm_activities_org_occurred_id_idx',
          ),
          `Expected Index (Only) Scan on crm_activities_org_occurred_id_idx for fallback, got ${JSON.stringify(fallbackScans)}`,
        );
        assert.equal(
          fallbackScans.some((s) => s.nodeType === 'Seq Scan' && s.relation === 'crm_activities'),
          false,
          `Fallback must not Seq Scan crm_activities: ${JSON.stringify(fallbackScans)}`,
        );
        await sessionClient.query('ROLLBACK');
      } finally {
        sessionClient.release();
      }

      // Inner definer-role plan proves GIN Bitmap Index Scans on BOTH crm_activities_fts_idx and crm_activities_summary_trgm_idx
      const innerExplain = await adminPool.query(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
         SELECT 'activity'::text, a.id
         FROM public.crm_activities a
         WHERE a.org_id = $1
           AND (
             pg_catalog.to_tsvector('english', COALESCE(a.summary, '') || ' ' || COALESCE(a.body_text, '')) @@ pg_catalog.to_tsquery('english', $2)
             OR $3::text OPERATOR(public.<%) a.summary
           )
         ORDER BY
           pg_catalog.ts_rank_cd(pg_catalog.to_tsvector('english', COALESCE(a.summary, '') || ' ' || COALESCE(a.body_text, '')), pg_catalog.websearch_to_tsquery('english', $3)) DESC,
           public.word_similarity($3, a.summary) DESC,
           a.occurred_at DESC
         LIMIT 50`,
        [ORG_A, 'zephyrquantum', 'ZephyrQuantum'],
      );
      const innerScans = collectScanNodes(innerExplain.rows[0]['QUERY PLAN'][0].Plan);
      assert.ok(
        innerScans.some((s) => s.nodeType === 'Bitmap Index Scan' && s.indexName === 'crm_activities_fts_idx'),
        `Expected Bitmap Index Scan on crm_activities_fts_idx, got ${JSON.stringify(innerScans)}`,
      );
      assert.ok(
        innerScans.some((s) => s.nodeType === 'Bitmap Index Scan' && s.indexName === 'crm_activities_summary_trgm_idx'),
        `Expected Bitmap Index Scan on crm_activities_summary_trgm_idx, got ${JSON.stringify(innerScans)}`,
      );
      assert.equal(
        innerScans.some((s) => s.nodeType === 'Seq Scan' && s.relation === 'crm_activities'),
        false,
        `Inner GIN query must not Seq Scan crm_activities: ${JSON.stringify(innerScans)}`,
      );
    });

    it('4. RBAC hardening: /v1/analytics/revenue, /v1/analytics/renewals, /v1/analytics/saas-metrics block deal.read=false even when row_scope=all, conceal hidden money, and /v1/today strips deal_owner_id', async () => {
      const comp = (
        await apiJson('/v1/objects/company/records', {
          method: 'POST',
          body: {
            name: 'RbacRenewal Corp',
            domain_norm: 'rbacrenewal.example',
            arr_cents: 12_000_000,
            currency: 'USD',
            lifecycle_stage: 'customer',
            owner_id: 'rep_owner_hidden',
            custom_fields: { renewal_date: new Date(Date.now() + 15 * 86_400_000).toISOString().slice(0, 10) },
          },
        })
      ).json.record;

      const myDeal = (
        await apiJson('/v1/objects/deal/records', {
          method: 'POST',
          body: {
            title: 'RbacRenewal Annual Renewal',
            pipeline_slug: 'sales',
            stage_slug: 'proposal',
            company_id: comp.id,
            amount_cents: 9_876_500,
            currency: 'USD',
            owner_id: 'rep_owner_hidden',
            close_date: new Date(Date.now() + 15 * 86_400_000).toISOString().slice(0, 10),
          },
        })
      ).json.record;

      const peerDeal = (
        await apiJson('/v1/objects/deal/records', {
          method: 'POST',
          body: {
            title: 'Peer Deal Hidden Owner',
            pipeline_slug: 'sales',
            stage_slug: 'proposal',
            company_id: comp.id,
            amount_cents: 5_432_100,
            currency: 'USD',
            owner_id: 'rep_peer_other',
          },
        })
      ).json.record;

      // Seed pending quotes on both deals so /v1/today pendingQuotes carries joined deal_owner_id
      const q1Res = await apiJson(`/v1/deals/${myDeal.id}/quotes`, {
        method: 'POST',
        body: {
          title: 'My Quote',
          currency: 'USD',
          line_items: [{ name: 'Seats', quantity: 1, unit_price_cents: 9_876_500 }],
        },
      });
      assert.equal(q1Res.status, 201, JSON.stringify(q1Res.json));
      const q2Res = await apiJson(`/v1/deals/${peerDeal.id}/quotes`, {
        method: 'POST',
        body: {
          title: 'Peer Quote',
          currency: 'USD',
          line_items: [{ name: 'Seats', quantity: 1, unit_price_cents: 5_432_100 }],
        },
      });
      assert.equal(q2Res.status, 201, JSON.stringify(q2Res.json));

      // Seed a real canonical active subscription ($120,000 ARR = 12_000_000 cents) so
      // /v1/analytics/saas-metrics, /v1/analytics/renewals, and /v1/reports/bootstrap emit
      // populated by_currency[0] buckets with both active_arr_cents and arpa_cents.
      const todayIso = new Date().toISOString().slice(0, 10);
      const nextYearIso = new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);
      const subRes = await apiJson('/v1/subscriptions', {
        method: 'POST',
        body: {
          company_id: comp.id,
          plan_name: 'Enterprise Annual Canonical',
          currency: 'USD',
          billing_interval: 'annual',
          status: 'active',
          current_arr_cents: 12_000_000,
          current_mrr_cents: 1_000_000,
          started_on: todayIso,
          current_term_start: todayIso,
          current_term_end: nextYearIso,
          auto_renew: true,
        },
      });
      assert.equal(subRes.status, 201, JSON.stringify(subRes.json));

      // Configure 4 distinct role policies
      const policies = [
        {
          slug: 'no_deal_read_all_scope',
          name: 'No Deal Read All Scope',
          assigned_actor_ids_json: ['rep_no_deal_read'],
          rules_json: {
            deal: { object_access: { read: false, create: false, update: false, delete: false }, row_scope: 'all' },
          },
        },
        {
          slug: 'hide_deal_amount',
          name: 'Hide Deal Amount',
          assigned_actor_ids_json: ['rep_hide_amount'],
          rules_json: {
            deal: { row_scope: 'all', hidden_fields: ['amount_cents'] },
          },
        },
        {
          slug: 'hide_company_arr',
          name: 'Hide Company ARR',
          assigned_actor_ids_json: ['rep_hide_arr'],
          rules_json: {
            company: { row_scope: 'all', hidden_fields: ['arr_cents'] },
            deal: { row_scope: 'all' },
          },
        },
        {
          slug: 'owned_hide_owner',
          name: 'Owned Hide Owner',
          assigned_actor_ids_json: ['rep_owner_hidden'],
          rules_json: {
            deal: { row_scope: 'owned', hidden_fields: ['owner_id'] },
          },
        },
      ];
      for (const p of policies) {
        const res = await apiJson('/v1/rbac/policies', { method: 'POST', body: p });
        assert.equal(res.status, 201, JSON.stringify(res.json));
      }

      // 4a. deal.object_access.read=false + row_scope='all' gets 403 RBAC_OBJECT_FORBIDDEN across all org-wide analytics
      for (const route of [
        '/v1/analytics/revenue',
        '/v1/analytics/renewals',
        '/v1/analytics/saas-metrics',
        '/v1/forecast',
        '/v1/analytics/attribution',
        '/v1/analytics/origin-buckets',
        '/v1/analytics/revival-radar',
        '/v1/analytics/threading-gaps',
        '/v1/analytics/web-funnel',
      ]) {
        const res = await apiJson(route, { headers: authHeaders(ORG_A, 'rep_no_deal_read', 'rep') });
        assert.equal(res.status, 403, `${route} expected 403, got ${res.status}: ${JSON.stringify(res.json)}`);
        assert.equal(res.json.error.code, 'RBAC_OBJECT_FORBIDDEN', route);
      }
      for (const postRoute of [
        '/v1/reports/executive-digest',
        '/v1/revivals/queue-proposals',
        '/v1/analytics/threading-gaps/queue-proposals',
        '/v1/gtm/dream',
        '/v1/gtm/command-sweep',
      ]) {
        const blocked = await apiJson(postRoute, {
          method: 'POST',
          headers: authHeaders(ORG_A, 'rep_no_deal_read', 'rep'),
          body: {},
        });
        assert.equal(blocked.status, 403, `${postRoute} expected 403, got ${blocked.status}: ${JSON.stringify(blocked.json)}`);
        assert.equal(blocked.json.error.code, 'RBAC_OBJECT_FORBIDDEN', postRoute);
      }

      // 4b. deal.hidden_fields=['amount_cents'] conceals deal pipeline/one-time cents on /v1/analytics/renewals
      const hideAmtRenewals = await apiJson('/v1/analytics/renewals', {
        headers: authHeaders(ORG_A, 'rep_hide_amount', 'rep'),
      });
      assert.equal(hideAmtRenewals.status, 200);
      assert.equal(hideAmtRenewals.json.renewals.renewal_pipeline_cents, null);
      assert.equal(hideAmtRenewals.json.renewals.expansion_pipeline_cents, null);
      assert.equal(hideAmtRenewals.json.renewals.one_time_won_cents, null);
      assert.ok(Array.isArray(hideAmtRenewals.json.redacted_fields));

      // 4c. company.hidden_fields=['arr_cents'] conceals ARR, MRR, and ARPA cents across
      // /v1/analytics/saas-metrics, /v1/analytics/renewals, and /v1/reports/bootstrap
      const hideArrSaas = await apiJson('/v1/analytics/saas-metrics', {
        headers: authHeaders(ORG_A, 'rep_hide_arr', 'rep'),
      });
      assert.equal(hideArrSaas.status, 200);
      assert.ok(Array.isArray(hideArrSaas.json.metrics.by_currency) && hideArrSaas.json.metrics.by_currency.length >= 1);
      assert.equal(hideArrSaas.json.metrics.by_currency[0].active_arr_cents, null);
      assert.equal(hideArrSaas.json.metrics.by_currency[0].arpa_cents, null);
      assert.ok(Array.isArray(hideArrSaas.json.redacted_fields));
      assert.ok(hideArrSaas.json.redacted_fields.includes('arpa_cents'));
      assert.ok(hideArrSaas.json.redacted_fields.includes('active_arr_cents'));
      assert.equal(JSON.stringify(hideArrSaas.json).includes('12000000'), false, 'saas-metrics leaked hidden ARR/ARPA');

      const hideArrRenewals = await apiJson('/v1/analytics/renewals', {
        headers: authHeaders(ORG_A, 'rep_hide_arr', 'rep'),
      });
      assert.equal(hideArrRenewals.status, 200);
      assert.equal(hideArrRenewals.json.renewals.active_arr_cents, null);
      assert.equal(hideArrRenewals.json.renewals.implied_mrr_cents, null);
      assert.equal(hideArrRenewals.json.renewals.at_risk_renewal_arr_cents, null);
      assert.ok(Array.isArray(hideArrRenewals.json.renewals.by_currency) && hideArrRenewals.json.renewals.by_currency.length >= 1);
      assert.equal(hideArrRenewals.json.renewals.by_currency[0].active_arr_cents, null);
      assert.equal(hideArrRenewals.json.renewals.by_currency[0].arpa_cents, null);
      for (const item of hideArrRenewals.json.renewals.upcoming_renewals) {
        assert.equal(item.arr_cents, null);
      }
      assert.equal(JSON.stringify(hideArrRenewals.json).includes('12000000'), false, 'renewals leaked hidden ARR/ARPA');

      const hideArrBootstrap = await apiJson('/v1/reports/bootstrap', {
        headers: authHeaders(ORG_A, 'rep_hide_arr', 'rep'),
      });
      assert.equal(hideArrBootstrap.status, 200);
      assert.ok(Array.isArray(hideArrBootstrap.json.renewals?.by_currency) && hideArrBootstrap.json.renewals.by_currency.length >= 1);
      assert.equal(hideArrBootstrap.json.renewals.by_currency[0].active_arr_cents, null);
      assert.equal(hideArrBootstrap.json.renewals.by_currency[0].arpa_cents, null);
      assert.equal(JSON.stringify(hideArrBootstrap.json).includes('12000000'), false, 'reports/bootstrap leaked hidden ARR/ARPA');

      // 4d. deal.row_scope='owned' + hidden_fields=['owner_id'] on /v1/today keeps own quote and strips deal_owner_id
      const todayRes = await apiJson('/v1/today', {
        headers: authHeaders(ORG_A, 'rep_owner_hidden', 'rep'),
      });
      assert.equal(todayRes.status, 200);
      assert.equal(todayRes.json.pendingQuotes.length, 1);
      assert.equal(todayRes.json.pendingQuotes[0].deal_id, myDeal.id);
      assert.equal('deal_owner_id' in todayRes.json.pendingQuotes[0], false);
      assert.equal(
        JSON.stringify(todayRes.json.pendingQuotes).includes('rep_owner_hidden'),
        false,
        'deal_owner_id must not leak in /v1/today pendingQuotes',
      );
    });

    it('5. incremental upgrade from populated 0001..0040 -> 0041 preserves data and grants EXECUTE to least-privilege role', async () => {
      const upgDb = `crm_w13a_upg_${tag}`;
      const upgRole = `crm_app_w13a_upg_${tag}`;
      const upgPw = `w13a_upg_pw_${randomBytes(12).toString('hex')}`;
      const upgOrg = `org_upg_${tag}`;
      const subsetDir = mkdtempSync(path.join(os.tmpdir(), 'archway-sql-0040-'));
      let upgAdmin;
      let upgApp;

      try {
        for (const f of readdirSync(SQL_DIR).filter((n) => /^\d{4}_.+\.sql$/.test(n)).sort()) {
          if (Number(f.slice(0, 4)) <= 40) copyFileSync(path.join(SQL_DIR, f), path.join(subsetDir, f));
        }

        await serverPool.query(`CREATE DATABASE "${upgDb}"`);
        upgAdmin = createCrmPool(withDb(ADMIN_URL, upgDb), { max: 4, pipeline: false });
        upgAdmin.on('error', () => {});

        // Apply 0001..0040 only
        await applyCrmMigrations(upgAdmin, { sqlDir: subsetDir, appRole: upgRole, appPassword: upgPw });
        const preCount = (await upgAdmin.query(`SELECT count(*)::int AS c FROM public.crm_schema_migrations`)).rows[0].c;
        assert.equal(preCount, 40);

        upgApp = createCrmPool(withDb(ADMIN_URL, upgDb, { user: upgRole, password: upgPw }), { max: 4, pipeline: false });
        upgApp.on('error', () => {});
        const preRepo = new CrmRepository(upgApp);
        await preRepo.applyConfigPack(
          { orgId: upgOrg, actorId: 'admin_1', actorKind: 'person', sourceKind: 'api', role: 'admin' },
          PACK,
          { dryRun: false },
        );
        const co = await preRepo.createRecord(
          { orgId: upgOrg, actorId: 'admin_1', actorKind: 'person', sourceKind: 'api', role: 'admin' },
          'company',
          { name: 'PreUpgrade Obsidian Cloud', domain_norm: 'obsidian-upg.example' },
        );
        const preWave6 = new CrmWave6Repository(upgApp);
        const preSearch = await preWave6.hybridSearch(
          { orgId: upgOrg, actorId: 'admin_1', actorKind: 'person', sourceKind: 'api', role: 'admin' },
          { query: 'Obsidian Cloud', objectSlugs: ['company'] },
        );
        assert.ok(preSearch.hits.some((h) => h.record_id === co.id));

        // Upgrade to 0001..0043 (without re-running setup-app-role by passing only sqlDir first to verify 0041's grant loop and 0042..0043 incremental migrations!)
        await applyCrmMigrations(upgAdmin);
        const postCount = (await upgAdmin.query(`SELECT count(*)::int AS c FROM public.crm_schema_migrations`)).rows[0].c;
        assert.equal(postCount, 43);

        // Verify least-privilege role immediately has EXECUTE and fresh repository uses 0041 helper cleanly
        const postWave6 = new CrmWave6Repository(upgApp);
        const postSearch = await postWave6.hybridSearch(
          { orgId: upgOrg, actorId: 'admin_1', actorKind: 'person', sourceKind: 'api', role: 'admin' },
          { query: 'Obsidian Cloud', objectSlugs: ['company'] },
        );
        assert.ok(postSearch.hits.some((h) => h.record_id === co.id));

        // Revoking EXECUTE on the definer helper must cause a fresh repository to fall back cleanly
        // to the indexed path via has_function_privilege instead of throwing 42501.
        await upgAdmin.query(
          `REVOKE EXECUTE ON FUNCTION public.crm_hybrid_search_candidate_ids(text[], text, text, boolean, text, uuid[]) FROM "${upgRole}"`,
        );
        const noExecWave6 = new CrmWave6Repository(upgApp);
        const noExecSearch = await noExecWave6.hybridSearch(
          { orgId: upgOrg, actorId: 'admin_1', actorKind: 'person', sourceKind: 'api', role: 'admin' },
          { query: 'Obsidian Cloud', objectSlugs: ['company'] },
        );
        assert.ok(noExecSearch.hits.some((h) => h.record_id === co.id));
      } finally {
        await upgApp?.end().catch(() => {});
        await upgAdmin?.end().catch(() => {});
        await serverPool.query(`DROP DATABASE IF EXISTS "${upgDb}" WITH (FORCE)`).catch(() => {});
        await serverPool.query(`DROP ROLE IF EXISTS "${upgRole}"`).catch(() => {});
        rmSync(subsetDir, { recursive: true, force: true });
      }
    });
  },
);
