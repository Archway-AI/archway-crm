import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  createCrmPool,
  CrmRepository,
  withOrgRead,
  withOrgTx,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SQL_DIR = path.resolve(__dirname, '../../../sql');

function makeDbUrl(baseUrl, dbName, creds) {
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  if (creds) {
    u.username = creds.user;
    u.password = creds.password;
  }
  return u.toString();
}

describe(
  'Wave 14A Migration v2 Trust, Safe Rollback, Dedupe Enforcement, Row Accounting & Chunk Integrity (live PG 18.7)',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const suffix = randomBytes(5).toString('hex');
    const dbName = `crm_w14a_${suffix}`;
    const appRole = `crm_app_w14a_${suffix}`;
    const appPassword = `w14a_pw_${randomBytes(16).toString('hex')}`;
    const ORG_ID = `org_w14a_${suffix}`;
    const HUMAN_TOKEN = 'wave14a_human_operator_token_32_bytes_ok';

    let serverPool;
    let appPool;
    let app;

    const adminHeaders = {
      authorization: `Bearer ${HUMAN_TOKEN}`,
      'x-archway-org-id': ORG_ID,
      'x-archway-actor-id': 'founder_operator',
      'x-archway-role': 'admin',
      'content-type': 'application/json',
    };

    const repHeaders = {
      authorization: `Bearer ${HUMAN_TOKEN}`,
      'x-archway-org-id': ORG_ID,
      'x-archway-actor-id': 'sales_rep_1',
      'x-archway-role': 'rep',
      'content-type': 'application/json',
    };

    const readOnlyHeaders = {
      authorization: `Bearer ${HUMAN_TOKEN}`,
      'x-archway-org-id': ORG_ID,
      'x-archway-actor-id': 'auditor_ro',
      'x-archway-role': 'read_only',
      'content-type': 'application/json',
    };

    const apiJson = async (reqPath, opts = {}) => {
      const res = await app.request(reqPath, opts);
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = { raw: text };
      }
      return { status: res.status, headers: res.headers, json, text };
    };

    const stageChunk = async (jobId, entityType, chunkIndex, csv, extra = {}) => {
      const rowCount = Math.max(0, csv.trim().split('\n').length - 1);
      return apiJson(`/v1/migrations/jobs/${jobId}/chunks`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          entity_type: entityType,
          chunk_index: chunkIndex,
          file_sha256: sha256Hex(csv),
          row_start: extra.row_start ?? 0,
          row_count: extra.row_count ?? rowCount,
          ...(extra.total_chunks !== undefined ? { total_chunks: extra.total_chunks } : {}),
          ...(extra.expected_rows !== undefined ? { expected_rows: extra.expected_rows } : {}),
          payload_csv: csv,
        }),
      });
    };

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      process.env.CRM_LIVE_DOMAIN_ENRICH = '0';
      process.env.CRM_AUTO_ENRICH = '0';

      serverPool = createCrmPool(ADMIN_URL, { max: 2, pipeline: false });
      serverPool.on('error', () => {});
      await serverPool.query(`CREATE DATABASE ${dbName}`);

      const adminPool = createCrmPool(makeDbUrl(ADMIN_URL, dbName), { max: 4, pipeline: false });
      adminPool.on('error', () => {});
      try {
        await applyCrmMigrations(adminPool, { appRole, appPassword });
      } finally {
        await adminPool.end();
      }

      appPool = createCrmPool(makeDbUrl(ADMIN_URL, dbName, { user: appRole, password: appPassword }), {
        max: 6,
        pipeline: false,
      });
      appPool.on('error', () => {});
      await assertNonPrivilegedRuntimeRole(appPool);

      const repo = new CrmRepository(appPool);
      const created = createCrmApp({
        repo,
        mail: new SandboxMailTransport(),
        mailFrom: 'migrations@archwayai.com',
        replyToDomain: 'inbound.crm.archwayai.com',
        replySigningSecret: 'wave14a_reply_signing_secret_32_bytes_ok',
        portalSigningSecret: 'wave14a_portal_signing_secret_32_bytes_ok',
        webhookMasterSecret: 'wave14a_webhook_master_secret_32_bytes_ok',
        vaultMasterKey: 'wave14a_vault_master_key_32_bytes_ok_1234',
        auth: {
          standaloneToken: HUMAN_TOKEN,
          defaultOrgId: ORG_ID,
        },
      });
      app = created.app;

      const pipRes = await apiJson('/v1/pipelines', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          slug: 'sales',
          name: 'B2B Sales',
          is_default: true,
          currency: 'USD',
          stages: [
            { slug: 'qualification', name: 'Qualification', position: 0, probability_bps: 2000, stage_category: 'open' },
            { slug: 'proposal', name: 'Proposal', position: 1, probability_bps: 5000, stage_category: 'open' },
            { slug: 'negotiation', name: 'Negotiation', position: 2, probability_bps: 7500, stage_category: 'open' },
            { slug: 'closed_won', name: 'Closed Won', position: 3, probability_bps: 10000, stage_category: 'won' },
            { slug: 'closed_lost', name: 'Closed Lost', position: 4, probability_bps: 0, stage_category: 'lost' },
          ],
        }),
      });
      assert.equal(pipRes.status, 201, JSON.stringify(pipRes.json));
    });

    after(async () => {
      await appPool?.end().catch(() => {});
      await serverPool?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
      await serverPool?.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
      await serverPool?.end().catch(() => {});
    });

    it('P0-01: blocks rollback on post-migration draft quote (sync_to_deal=false), preserves dependent work + parent on skip_modified=true (partially_rolled_back), restores stage_entered_at, and preserves suppressions', async () => {
      // Pre-seed a company + deal with a known historical stage_entered_at
      const preCoRes = await apiJson('/v1/objects/company/records', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ name: 'Pre-Stage Co', domain_norm: 'pre-stage.example' }),
      });
      assert.equal(preCoRes.status, 201);
      const preCoId = preCoRes.json.record.id;

      const preDealRes = await apiJson('/v1/objects/deal/records', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          title: 'Pre-Stage Historical Deal',
          company_id: preCoId,
          pipeline_slug: 'sales',
          stage_slug: 'qualification',
          amount_cents: 500_000,
          currency: 'USD',
        }),
      });
      assert.equal(preDealRes.status, 201);
      const preDealId = preDealRes.json.record.id;

      const originalStageEnteredIso = '2025-11-01T12:34:56.000Z';
      await withOrgTx(appPool, ORG_ID, async (client) => {
        await client.query(
          `UPDATE public.crm_deals
           SET stage_entered_at = $2::timestamptz,
               custom_fields = jsonb_set(COALESCE(custom_fields, '{}'::jsonb), '{external_refs}', '{"hubspot_id":"hs_pre_deal"}'::jsonb)
           WHERE id = $1::uuid`,
          [preDealId, originalStageEnteredIso],
        );
      });

      // Run Migration v2 job creating 2 companies, 1 opted-out person, 2 new deals + updating preDeal's stage
      const jobRes = await apiJson('/v1/migrations/jobs', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          source: 'hubspot',
          options: { default_pipeline_slug: 'sales', date_format: 'iso' },
        }),
      });
      assert.equal(jobRes.status, 201);
      const jobId = jobRes.json.job.id;

      const cosCsv = [
        'Record ID,Name,Domain',
        'hs_co_prot,Protected Parent Co,protected-parent.example',
        'hs_co_safe,Safe Disposable Co,safe-disposable.example',
      ].join('\n');
      const peopleCsv = [
        'Record ID,First Name,Last Name,Email,Associated Company IDs,Opted Out of Email',
        'hs_p_opt,Opted,Out,optout-p001@safe-disposable.example,hs_co_safe,true',
      ].join('\n');
      const dealsCsv = [
        'Record ID,Deal Name,Deal Stage,Amount,Currency,Associated Company IDs',
        'hs_d_quoted,Deal With Post-Migration Draft Quote,Proposal,40000,USD,hs_co_prot',
        'hs_d_safe,Safe Disposable Deal,Qualification,10000,USD,hs_co_safe',
        'hs_pre_deal,Pre-Stage Historical Deal,Negotiation,65000,USD,',
      ].join('\n');

      assert.equal((await stageChunk(jobId, 'company', 0, cosCsv)).status, 201);
      assert.equal((await stageChunk(jobId, 'person', 0, peopleCsv)).status, 201);
      assert.equal((await stageChunk(jobId, 'deal', 0, dealsCsv)).status, 201);

      const commitRes = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(commitRes.status, 200, JSON.stringify(commitRes.json));
      assert.equal(commitRes.json.job.status, 'completed');

      // Locate imported deal & verify updated deal's stage_entered_at moved forward
      let quotedDealId;
      let protectedCompanyId;
      let quotedDealUpdatedBeforeQuote;
      await withOrgRead(appPool, ORG_ID, async (client) => {
        const dRow = (
          await client.query(
            `SELECT id, company_id, updated_at::text FROM public.crm_deals WHERE title = 'Deal With Post-Migration Draft Quote'`,
          )
        ).rows[0];
        assert.ok(dRow);
        quotedDealId = dRow.id;
        protectedCompanyId = dRow.company_id;
        quotedDealUpdatedBeforeQuote = dRow.updated_at;

        const preAfter = (
          await client.query(`SELECT stage_slug, stage_entered_at::text FROM public.crm_deals WHERE id = $1::uuid`, [
            preDealId,
          ])
        ).rows[0];
        assert.equal(preAfter.stage_slug, 'negotiation');
        assert.notEqual(
          new Date(preAfter.stage_entered_at).toISOString(),
          originalStageEnteredIso,
          'Stage change during import should advance stage_entered_at',
        );
      });

      // Create draft quote on imported deal with default sync_to_deal: false (exact Astra 6.3 P0-01 repro!)
      const quoteRes = await apiJson(`/v1/deals/${quotedDealId}/quotes`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          title: 'Q1 Draft Quote on Imported Deal',
          currency: 'USD',
          sync_to_deal: false,
          line_items: [{ name: 'Enterprise Platform', quantity: 1, unit_price_cents: 4_000_000 }],
        }),
      });
      assert.equal(quoteRes.status, 201, JSON.stringify(quoteRes.json));
      const quoteId = quoteRes.json.quote.id;

      // Confirm deal.updated_at did NOT change from draft quote creation (why naive updated_at checks missed it!)
      await withOrgRead(appPool, ORG_ID, async (client) => {
        const dealAfterQuote = (
          await client.query(`SELECT updated_at::text FROM public.crm_deals WHERE id = $1::uuid`, [quotedDealId])
        ).rows[0];
        assert.equal(dealAfterQuote.updated_at, quotedDealUpdatedBeforeQuote);
      });

      // 1. Default rollback MUST fail 409 ROLLBACK_CONFLICT naming crm_quotes with ZERO deletions!
      const rbDefault = await apiJson(`/v1/migrations/jobs/${jobId}/rollback`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(rbDefault.status, 409, JSON.stringify(rbDefault.json));
      assert.equal(rbDefault.json.error.code, 'ROLLBACK_CONFLICT');
      const quoteConflict = rbDefault.json.error.details.conflicts.find(
        (c) => c.entity_type === 'deal' && c.record_id === quotedDealId && c.dependent_table === 'crm_quotes',
      );
      assert.ok(quoteConflict, `Expected crm_quotes dependent conflict, got: ${JSON.stringify(rbDefault.json.error.details)}`);
      assert.equal(quoteConflict.dependent_count, 1);

      // 2. force: true MUST STILL be blocked 409 because external dependent work is NEVER cascade-deleted!
      const rbForce = await apiJson(`/v1/migrations/jobs/${jobId}/rollback`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ force: true }),
      });
      assert.equal(rbForce.status, 409, JSON.stringify(rbForce.json));
      assert.equal(rbForce.json.error.code, 'ROLLBACK_CONFLICT');

      // Verify zero records were deleted while aborted
      await withOrgRead(appPool, ORG_ID, async (client) => {
        const qCount = (await client.query(`SELECT count(*)::int AS c FROM public.crm_quotes WHERE id = $1::uuid`, [quoteId])).rows[0].c;
        const safeCount = (await client.query(`SELECT count(*)::int AS c FROM public.crm_deals WHERE title = 'Safe Disposable Deal'`)).rows[0].c;
        assert.equal(qCount, 1);
        assert.equal(safeCount, 1);
      });

      // 3. skip_modified: true preserves quoted deal + quote + parent company, rolls back safe records, restores stage_entered_at, and sets status='partially_rolled_back'!
      const rbPartial = await apiJson(`/v1/migrations/jobs/${jobId}/rollback`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ skip_modified: true, reason: 'Preserve quote & dependent work' }),
      });
      assert.equal(rbPartial.status, 200, JSON.stringify(rbPartial.json));
      assert.equal(rbPartial.json.rollback.status, 'partially_rolled_back');
      assert.ok(rbPartial.json.rollback.skipped_conflicts.length >= 2, JSON.stringify(rbPartial.json.rollback));
      assert.ok(
        rbPartial.json.rollback.skipped_conflicts.some(
          (c) => c.entity_type === 'deal' && c.record_id === quotedDealId && c.dependent_table === 'crm_quotes',
        ),
      );
      assert.ok(
        rbPartial.json.rollback.skipped_conflicts.some(
          (c) => c.entity_type === 'company' && c.record_id === protectedCompanyId,
        ),
      );
      assert.ok(rbPartial.json.rollback.preserved_suppressions_count >= 1);

      // Verify exact DB state after partial rollback
      await withOrgRead(appPool, ORG_ID, async (client) => {
        const quoteSurvives = (
          await client.query(`SELECT id, deal_id FROM public.crm_quotes WHERE id = $1::uuid`, [quoteId])
        ).rows[0];
        assert.ok(quoteSurvives, 'Post-migration draft quote MUST survive partial rollback');
        assert.equal(quoteSurvives.deal_id, quotedDealId);

        const lineItemsSurvive = (
          await client.query(`SELECT count(*)::int AS c FROM public.crm_quote_line_items WHERE quote_id = $1::uuid`, [quoteId])
        ).rows[0].c;
        assert.equal(lineItemsSurvive, 1);

        const parentCoSurvives = (
          await client.query(`SELECT id FROM public.crm_companies WHERE id = $1::uuid AND archived_at IS NULL`, [
            protectedCompanyId,
          ])
        ).rows[0];
        assert.ok(parentCoSurvives, 'Parent company of protected deal MUST survive partial rollback');

        const safeDealGone = (
          await client.query(`SELECT count(*)::int AS c FROM public.crm_deals WHERE title = 'Safe Disposable Deal'`)
        ).rows[0].c;
        assert.equal(safeDealGone, 0, 'Unmodified safe deal must be rolled back');

        const safeCoGone = (
          await client.query(`SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm = 'safe-disposable.example'`)
        ).rows[0].c;
        assert.equal(safeCoGone, 0, 'Unmodified safe company must be rolled back');

        const restoredPreDeal = (
          await client.query(
            `SELECT stage_slug, amount_cents::bigint AS amount_cents, stage_entered_at::text
             FROM public.crm_deals WHERE id = $1::uuid`,
            [preDealId],
          )
        ).rows[0];
        assert.equal(restoredPreDeal.stage_slug, 'qualification');
        assert.equal(Number(restoredPreDeal.amount_cents), 500_000);
        assert.equal(
          new Date(restoredPreDeal.stage_entered_at).toISOString(),
          originalStageEnteredIso,
          'Updated deal rollback MUST restore exact pre-import stage_entered_at',
        );

        const suppressed = (
          await client.query(
            `SELECT status FROM public.crm_email_suppressions WHERE email_norm = 'optout-p001@safe-disposable.example'`,
          )
        ).rows[0];
        assert.equal(suppressed?.status, 'suppressed', 'Email suppression must remain intact after partial rollback');

        const jobRow = (
          await client.query(`SELECT status, reconciliation_json FROM public.crm_migration_jobs WHERE id = $1::uuid`, [
            jobId,
          ])
        ).rows[0];
        assert.equal(jobRow.status, 'partially_rolled_back');
        assert.ok(Array.isArray(jobRow.reconciliation_json.skipped_conflicts));
        assert.ok(jobRow.reconciliation_json.skipped_conflicts.length >= 2);
      });
    });

    it('P0-02: enforces dedupe_strategy (fail | skip | update) identically in BOTH plan and commit across companies, people, and deals', async () => {
      // Seed baseline existing records
      const baseCo = (
        await apiJson('/v1/objects/company/records', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            name: 'Baseline Dedupe Corp',
            domain_norm: 'dedupe-base.example',
            industry: 'Original Industry',
          }),
        })
      ).json.record;
      const basePerson = (
        await apiJson('/v1/objects/person/records', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            first_name: 'Alice',
            last_name: 'Baseline',
            primary_email_norm: 'alice@dedupe-base.example',
            title: 'Original VP',
            company_id: baseCo.id,
            consent_state: 'unknown',
          }),
        })
      ).json.record;
      const baseDeal = (
        await apiJson('/v1/objects/deal/records', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            title: 'Baseline Dedupe Deal',
            company_id: baseCo.id,
            primary_person_id: basePerson.id,
            pipeline_slug: 'sales',
            stage_slug: 'qualification',
            amount_cents: 1_000_000,
            currency: 'USD',
          }),
        })
      ).json.record;

      // Give all 3 baseline records HubSpot external IDs so external-ID matching is deterministic across all 3 entities
      await withOrgTx(appPool, ORG_ID, async (client) => {
        await client.query(
          `UPDATE public.crm_companies SET external_refs = '{"hubspot_id":"hs_dup_co"}'::jsonb WHERE id = $1::uuid`,
          [baseCo.id],
        );
        await client.query(
          `UPDATE public.crm_people SET custom_fields = jsonb_set(COALESCE(custom_fields, '{}'::jsonb), '{external_refs}', '{"hubspot_id":"hs_dup_p"}'::jsonb) WHERE id = $1::uuid`,
          [basePerson.id],
        );
        await client.query(
          `UPDATE public.crm_deals
           SET custom_fields = jsonb_set(COALESCE(custom_fields, '{}'::jsonb), '{external_refs}', '{"hubspot_id":"hs_dup_d"}'::jsonb)
           WHERE id = $1::uuid`,
          [baseDeal.id],
        );
      });

      const dupCompaniesCsv = [
        'Record ID,Name,Domain,Industry',
        'hs_dup_co,Overwritten Dedupe Corp,dedupe-base.example,Mutated Industry',
        'hs_never_co,Never Written On Fail Co,never-fail.example,Tech',
      ].join('\n');
      const dupPeopleCsv = [
        'Record ID,First Name,Last Name,Email,Job Title,Opted Out of Email',
        'hs_dup_p,Alice Mutated,Baseline,alice@dedupe-base.example,Mutated CTO,true',
      ].join('\n');
      const dupDealsCsv = [
        'Record ID,Deal Name,Deal Stage,Amount,Currency',
        'hs_dup_d,Baseline Dedupe Deal,Proposal,99999,USD',
      ].join('\n');

      // 1) dedupe_strategy = 'fail'
      const failJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            source: 'hubspot',
            options: { dedupe_strategy: 'fail', default_pipeline_slug: 'sales' },
          }),
        })
      ).json.job.id;
      assert.equal((await stageChunk(failJobId, 'company', 0, dupCompaniesCsv)).status, 201);
      assert.equal((await stageChunk(failJobId, 'person', 0, dupPeopleCsv)).status, 201);
      assert.equal((await stageChunk(failJobId, 'deal', 0, dupDealsCsv)).status, 201);

      const failPlan = await apiJson(`/v1/migrations/jobs/${failJobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(failPlan.status, 200, JSON.stringify(failPlan.json));
      assert.equal(failPlan.json.plan.has_blocking_conflicts, true);
      assert.ok(failPlan.json.plan.dedupe_conflicts.length >= 3, JSON.stringify(failPlan.json.plan.dedupe_conflicts));
      const conflictEntities = new Set(failPlan.json.plan.dedupe_conflicts.map((c) => c.entity_type));
      assert.ok(conflictEntities.has('company') && conflictEntities.has('person') && conflictEntities.has('deal'));

      const failCommit = await apiJson(`/v1/migrations/jobs/${failJobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(failCommit.status, 409, JSON.stringify(failCommit.json));
      assert.equal(failCommit.json.error.code, 'DEDUPE_CONFLICT');

      // Prove ZERO business writes occurred on failed commit!
      await withOrgRead(appPool, ORG_ID, async (client) => {
        const neverCo = (
          await client.query(`SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm = 'never-fail.example'`)
        ).rows[0].c;
        assert.equal(neverCo, 0, 'dedupe_strategy=fail MUST abort BEFORE any business-record writes');
        const co = (await client.query(`SELECT name FROM public.crm_companies WHERE id = $1::uuid`, [baseCo.id])).rows[0];
        assert.equal(co.name, 'Baseline Dedupe Corp');
      });

      // 2) dedupe_strategy = 'skip' (leaves existing records untouched, creates new ones, AND STILL enforces sticky withdrawn consent!)
      const skipJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            source: 'hubspot',
            options: { dedupe_strategy: 'skip', default_pipeline_slug: 'sales' },
          }),
        })
      ).json.job.id;
      assert.equal((await stageChunk(skipJobId, 'company', 0, dupCompaniesCsv)).status, 201);
      assert.equal((await stageChunk(skipJobId, 'person', 0, dupPeopleCsv)).status, 201);
      assert.equal((await stageChunk(skipJobId, 'deal', 0, dupDealsCsv)).status, 201);

      const skipPlan = await apiJson(`/v1/migrations/jobs/${skipJobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(skipPlan.status, 200, JSON.stringify(skipPlan.json));
      assert.equal(skipPlan.json.plan.would_create.company, 1);
      assert.equal(skipPlan.json.plan.would_update.company, 0);
      assert.equal(skipPlan.json.plan.totals_by_entity.company.skipped, 1);
      assert.equal(skipPlan.json.plan.totals_by_entity.person.skipped, 1);
      assert.equal(skipPlan.json.plan.totals_by_entity.deal.skipped, 1);

      const skipCommit = await apiJson(`/v1/migrations/jobs/${skipJobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: skipPlan.json.plan.plan_sha256 }),
      });
      assert.equal(skipCommit.status, 200, JSON.stringify(skipCommit.json));
      assert.equal(skipCommit.json.reconciliation.balanced, true);
      assert.equal(skipCommit.json.reconciliation.totals_by_entity.company.created, 1);
      assert.equal(skipCommit.json.reconciliation.totals_by_entity.company.updated, 0);
      assert.equal(skipCommit.json.reconciliation.totals_by_entity.company.skipped, 1);
      assert.equal(skipCommit.json.reconciliation.totals_by_entity.person.skipped, 1);
      assert.equal(skipCommit.json.reconciliation.totals_by_entity.deal.skipped, 1);

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const co = (await client.query(`SELECT name, industry FROM public.crm_companies WHERE id = $1::uuid`, [baseCo.id])).rows[0];
        assert.equal(co.name, 'Baseline Dedupe Corp');
        assert.equal(co.industry, 'Original Industry');

        const newCo = (
          await client.query(`SELECT name FROM public.crm_companies WHERE domain_norm = 'never-fail.example'`)
        ).rows[0];
        assert.equal(newCo?.name, 'Never Written On Fail Co');

        const person = (
          await client.query(`SELECT first_name, title, consent_state FROM public.crm_people WHERE id = $1::uuid`, [
            basePerson.id,
          ])
        ).rows[0];
        assert.equal(person.first_name, 'Alice', 'dedupe_strategy=skip must leave person profile untouched');
        assert.equal(person.title, 'Original VP');
        assert.equal(
          person.consent_state,
          'withdrawn',
          'dedupe_strategy=skip MUST still enforce sticky withdrawn consent when incoming row is opted out',
        );

        const sup = (
          await client.query(`SELECT status FROM public.crm_email_suppressions WHERE email_norm = 'alice@dedupe-base.example'`)
        ).rows[0];
        assert.equal(sup?.status, 'suppressed');

        const deal = (
          await client.query(`SELECT stage_slug, amount_cents::bigint AS amount_cents FROM public.crm_deals WHERE id = $1::uuid`, [
            baseDeal.id,
          ])
        ).rows[0];
        assert.equal(deal.stage_slug, 'qualification');
        assert.equal(Number(deal.amount_cents), 1_000_000);
      });

      // 3) dedupe_strategy = 'update' -> identical row records explicit 'unchanged', changed row records 'updated'
      const updJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            source: 'hubspot',
            options: { dedupe_strategy: 'update', default_pipeline_slug: 'sales' },
          }),
        })
      ).json.job.id;

      const mixedUpdateCsv = [
        'Record ID,Name,Domain,Industry',
        'hs_dup_co,Baseline Dedupe Corp,dedupe-base.example,Original Industry',
        'hs_never_co,Never Written On Fail Co Updated,never-fail.example,FinTech',
      ].join('\n');
      assert.equal((await stageChunk(updJobId, 'company', 0, mixedUpdateCsv)).status, 201);

      const updPlan = await apiJson(`/v1/migrations/jobs/${updJobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(updPlan.status, 200, JSON.stringify(updPlan.json));
      assert.equal(updPlan.json.plan.totals_by_entity.company.unchanged, 1);
      assert.equal(updPlan.json.plan.totals_by_entity.company.updated, 1);

      const updCommit = await apiJson(`/v1/migrations/jobs/${updJobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: updPlan.json.plan.plan_sha256 }),
      });
      assert.equal(updCommit.status, 200, JSON.stringify(updCommit.json));
      assert.equal(updCommit.json.reconciliation.balanced, true);
      assert.equal(updCommit.json.reconciliation.clean, true);
      assert.equal(updCommit.json.reconciliation.totals_by_entity.company.unchanged, 1);
      assert.equal(updCommit.json.reconciliation.totals_by_entity.company.updated, 1);

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const items = (
          await client.query(
            `SELECT action, reason_code, source_external_id
             FROM public.crm_migration_job_items
             WHERE job_id = $1::uuid AND entity_type = 'company'
             ORDER BY source_row_number ASC`,
            [updJobId],
          )
        ).rows;
        assert.equal(items.length, 2);
        assert.equal(items[0].action, 'unchanged');
        assert.equal(items[0].reason_code, 'identical_existing_record');
        assert.equal(items[1].action, 'updated');
      });
    });

    it('P0-03: persists explicit row outcomes for email-less contacts (skipped=2, unchanged=0, balanced=true, clean=false) and exports non-empty CSV', async () => {
      const jobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;

      // Exact Astra 6.3 P0-03 repro: 2 contacts missing both email and external_id + 1 valid contact
      const peopleCsv = [
        'First Name,Last Name,Email,Job Title',
        'NoEmail,One,,VP Operations',
        'NoEmail,Two,,Director Finance',
        'Valid,Contact,valid-p003@example.test,CTO',
      ].join('\n');
      assert.equal((await stageChunk(jobId, 'person', 0, peopleCsv)).status, 201);

      const planRes = await apiJson(`/v1/migrations/jobs/${jobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(planRes.status, 200, JSON.stringify(planRes.json));
      assert.equal(planRes.json.plan.totals_by_entity.person.source_rows, 3);
      assert.equal(planRes.json.plan.totals_by_entity.person.created, 1);
      assert.equal(planRes.json.plan.totals_by_entity.person.skipped, 2);
      assert.equal(planRes.json.plan.totals_by_entity.person.unchanged, 0);

      const commitRes = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: planRes.json.plan.plan_sha256 }),
      });
      assert.equal(commitRes.status, 200, JSON.stringify(commitRes.json));
      const rec = commitRes.json.reconciliation;
      assert.equal(rec.balanced, true);
      assert.equal(rec.clean, false, 'Job with skipped rows MUST report clean=false');
      assert.equal(rec.totals_by_entity.person.source_rows, 3);
      assert.equal(rec.totals_by_entity.person.created, 1);
      assert.equal(rec.totals_by_entity.person.skipped, 2);
      assert.equal(rec.totals_by_entity.person.unchanged, 0);
      assert.equal(rec.totals_by_entity.person.unaccounted, 0);

      const csvRes = await apiJson(`/v1/migrations/jobs/${jobId}/reconciliation?format=csv`, {
        headers: adminHeaders,
      });
      assert.equal(csvRes.status, 200);
      assert.match(csvRes.headers.get('content-type') ?? '', /text\/csv/);
      const lines = csvRes.text.trimEnd().split('\n');
      assert.equal(
        lines[0],
        'entity_type,chunk_index,source_row_number,action,reason_code,source_external_id,record_id,error_message,target_entity_type,target_ref',
      );
      const skippedLines = lines.filter((l) => l.includes(',skipped,missing_identity_key,'));
      assert.equal(skippedLines.length, 2, `Expected 2 skipped missing_identity_key rows in CSV:\n${csvRes.text}`);
      const createdLines = lines.filter((l) => l.includes(',created,'));
      assert.equal(createdLines.length, 1, `Expected 1 created row in CSV:\n${csvRes.text}`);
    });

    it('P1-01: rejects chunk gaps (422 CHUNK_SEQUENCE_GAP) and mismatched headers (422 INCOMPATIBLE_CHUNK_HEADERS), executes real chunk_limit partial+resume, plans Folk lists in dry-run, and resolves standalone list chunks against pre-existing records', async () => {
      // 1) Chunk sequence gap (chunks 0 and 2 without 1) -> 422 CHUNK_SEQUENCE_GAP on plan & commit
      const gapJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      const gapCsv0 = 'Record ID,Name,Domain\ngap_0,Gap Zero Co,gap0.example\n';
      const gapCsv2 = 'Record ID,Name,Domain\ngap_2,Gap Two Co,gap2.example\n';
      assert.equal((await stageChunk(gapJobId, 'company', 0, gapCsv0, { row_start: 0 })).status, 201);
      assert.equal((await stageChunk(gapJobId, 'company', 2, gapCsv2, { row_start: 2 })).status, 201);

      const gapPlan = await apiJson(`/v1/migrations/jobs/${gapJobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(gapPlan.status, 422, JSON.stringify(gapPlan.json));
      assert.equal(gapPlan.json.error.code, 'CHUNK_SEQUENCE_GAP');

      const gapCommit = await apiJson(`/v1/migrations/jobs/${gapJobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(gapCommit.status, 422, JSON.stringify(gapCommit.json));
      assert.equal(gapCommit.json.error.code, 'CHUNK_SEQUENCE_GAP');

      // 2) Incompatible headers across chunks -> 422 INCOMPATIBLE_CHUNK_HEADERS
      const hdrJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      assert.equal((await stageChunk(hdrJobId, 'company', 0, 'Record ID,Name,Domain\nh_0,Hdr Co 0,hdr0.example\n')).status, 201);
      assert.equal(
        (await stageChunk(hdrJobId, 'company', 1, 'Email,First Name,Last Name\nwrong@hdr.example,Bad,Header\n')).status,
        201,
      );
      const hdrPlan = await apiJson(`/v1/migrations/jobs/${hdrJobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(hdrPlan.status, 422, JSON.stringify(hdrPlan.json));
      assert.equal(hdrPlan.json.error.code, 'INCOMPATIBLE_CHUNK_HEADERS');

      // 3) Real chunk_limit=1 partial commit -> resume -> completed
      const limJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      const limCsv0 = 'Record ID,Name,Domain\nlim_0,Limit Zero Co,lim0.example\n';
      const limCsv1 = 'Record ID,Name,Domain\nlim_1,Limit One Co,lim1.example\n';
      assert.equal((await stageChunk(limJobId, 'company', 0, limCsv0, { row_start: 0 })).status, 201);
      assert.equal((await stageChunk(limJobId, 'company', 1, limCsv1, { row_start: 1 })).status, 201);

      const firstBatch = await apiJson(`/v1/migrations/jobs/${limJobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ chunk_limit: 1 }),
      });
      assert.equal(firstBatch.status, 200, JSON.stringify(firstBatch.json));
      assert.equal(firstBatch.json.job.status, 'partial');
      assert.equal(firstBatch.json.committed_chunks, 1);
      assert.equal(firstBatch.json.remaining_chunks, 1);

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const c0 = (await client.query(`SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm = 'lim0.example'`)).rows[0].c;
        const c1 = (await client.query(`SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm = 'lim1.example'`)).rows[0].c;
        assert.equal(c0, 1, 'Chunk 0 company must exist after chunk_limit=1 commit');
        assert.equal(c1, 0, 'Chunk 1 company MUST NOT exist yet before resume');
      });

      const resumeBatch = await apiJson(`/v1/migrations/jobs/${limJobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ chunk_limit: 1 }),
      });
      assert.equal(resumeBatch.status, 200, JSON.stringify(resumeBatch.json));
      assert.equal(resumeBatch.json.job.status, 'completed');
      assert.equal(resumeBatch.json.committed_chunks, 1);
      assert.equal(resumeBatch.json.remaining_chunks, 0);
      assert.equal(resumeBatch.json.reconciliation.balanced, true);

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const c1 = (await client.query(`SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm = 'lim1.example'`)).rows[0].c;
        assert.equal(c1, 1, 'Chunk 1 company must exist after resume commit');
      });

      // 4) Folk dry-run list planning (Prospects group reports lists_to_create >= 1, list_entries_to_create >= 1 without DB writes)
      const folkJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'folk' }),
        })
      ).json.job.id;
      const folkPeopleCsv = [
        'Full Name,Email,Groups',
        'Clara Folk,clara@folk-prospects.example,"Prospects;Founders Q2"',
      ].join('\n');
      assert.equal((await stageChunk(folkJobId, 'person', 0, folkPeopleCsv)).status, 201);

      const folkPlan = await apiJson(`/v1/migrations/jobs/${folkJobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(folkPlan.status, 200, JSON.stringify(folkPlan.json));
      assert.equal(folkPlan.json.plan.lists_to_create, 2, JSON.stringify(folkPlan.json.plan));
      assert.equal(folkPlan.json.plan.list_entries_to_create, 2, JSON.stringify(folkPlan.json.plan));

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const listCount = (
          await client.query(`SELECT count(*)::int AS c FROM public.crm_lists WHERE slug IN ('prospects', 'founders_q2')`)
        ).rows[0].c;
        assert.equal(listCount, 0, 'Dry-run plan must NOT mutate crm_lists');
      });

      // 5) Standalone list chunk resolving pre-existing workspace person & company
      const preListCo = (
        await apiJson('/v1/objects/company/records', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ name: 'Existing List Co', domain_norm: 'prelist-co.example' }),
        })
      ).json.record;
      const preListPerson = (
        await apiJson('/v1/objects/person/records', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            first_name: 'Sam',
            last_name: 'Existing',
            primary_email_norm: 'sam@prelist-co.example',
            company_id: preListCo.id,
          }),
        })
      ).json.record;

      const listJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'generic' }),
        })
      ).json.job.id;
      const standaloneListCsv = [
        'list_name,target_object,email,domain',
        'Existing VIP People,person,sam@prelist-co.example,',
        'Existing VIP Accounts,company,,prelist-co.example',
      ].join('\n');
      assert.equal((await stageChunk(listJobId, 'list', 0, standaloneListCsv)).status, 201);

      const listCommit = await apiJson(`/v1/migrations/jobs/${listJobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(listCommit.status, 200, JSON.stringify(listCommit.json));
      assert.equal(listCommit.json.reconciliation.totals_by_entity.list_entry.created, 2);
      assert.equal(listCommit.json.reconciliation.totals_by_entity.list_entry.orphaned, 0);

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const entries = (
          await client.query(
            `SELECT l.slug, e.record_id
             FROM public.crm_list_entries e
             JOIN public.crm_lists l ON l.id = e.list_id
             WHERE l.slug IN ('existing_vip_people', 'existing_vip_accounts')
             ORDER BY l.slug ASC`,
          )
        ).rows;
        assert.equal(entries.length, 2);
        assert.ok(entries.some((e) => e.slug === 'existing_vip_people' && e.record_id === preListPerson.id));
        assert.ok(entries.some((e) => e.slug === 'existing_vip_accounts' && e.record_id === preListCo.id));
      });
    });

    it('P1-02 + 0042 upgrade: purges staged CSV payloads idempotently (admin-only), blocks replanning purged staging jobs, and upgrades cleanly from 0001..0041 to 0042', async () => {
      // 1) Staged payload purge lifecycle
      const purgeJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      const purgeCsv = 'Record ID,Name,Domain\npurge_1,Purge Corp,purge-corp.example\n';
      assert.equal((await stageChunk(purgeJobId, 'company', 0, purgeCsv)).status, 201);
      assert.equal(
        (await apiJson(`/v1/migrations/jobs/${purgeJobId}/plan`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({}) }))
          .status,
        200,
      );

      // Non-admin RBAC gate (rep & read_only MUST get 403 FORBIDDEN)
      for (const h of [repHeaders, readOnlyHeaders]) {
        const denied = await apiJson(`/v1/migrations/jobs/${purgeJobId}/staged-payloads`, {
          method: 'DELETE',
          headers: h,
        });
        assert.equal(denied.status, 403);
        assert.equal(denied.json.error.code, 'FORBIDDEN');
      }

      // Admin purge succeeds and clears payload_csv while keeping metadata
      const purge1 = await apiJson(`/v1/migrations/jobs/${purgeJobId}/staged-payloads`, {
        method: 'DELETE',
        headers: adminHeaders,
      });
      assert.equal(purge1.status, 200, JSON.stringify(purge1.json));
      assert.equal(purge1.json.purge.job_id, purgeJobId);
      assert.equal(purge1.json.purge.purged_chunks, 1);
      assert.equal(purge1.json.purge.total_chunks, 1);
      assert.equal(purge1.json.purge.reconciliation_retained, true);

      // Idempotent second purge returns purged_chunks=0
      const purge2 = await apiJson(`/v1/migrations/jobs/${purgeJobId}/staged-payloads`, {
        method: 'DELETE',
        headers: adminHeaders,
      });
      assert.equal(purge2.status, 200, JSON.stringify(purge2.json));
      assert.equal(purge2.json.purge.purged_chunks, 0);

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const ch = (
          await client.query(
            `SELECT payload_csv, payload_purged_at FROM public.crm_migration_job_chunks WHERE job_id = $1::uuid`,
            [purgeJobId],
          )
        ).rows[0];
        assert.equal(ch.payload_csv, '');
        assert.ok(ch.payload_purged_at !== null);
      });

      // Re-planning purged staging job fails cleanly with 409 STAGED_PAYLOAD_PURGED
      const replan = await apiJson(`/v1/migrations/jobs/${purgeJobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(replan.status, 409, JSON.stringify(replan.json));
      assert.equal(replan.json.error.code, 'STAGED_PAYLOAD_PURGED');

      // 2) Live PG 18.7 incremental upgrade: apply 0001..0041 via applyCrmMigrations(sqlDir), then upgrade to 0042
      const upgSuffix = randomBytes(4).toString('hex');
      const upgDb = `crm_w14a_upg_${upgSuffix}`;
      const upgRole = `crm_app_w14a_upg_${upgSuffix}`;
      const upgPass = `upg_pw_${randomBytes(12).toString('hex')}`;
      const pre0042Dir = mkdtempSync(path.join(os.tmpdir(), 'crm-pre0042-'));
      let upgAdminPool;
      let upgAppPool;
      try {
        for (const f of readdirSync(SQL_DIR)) {
          if (/^\d{4}_/.test(f) && Number(f.slice(0, 4)) >= 42) continue;
          symlinkSync(path.join(SQL_DIR, f), path.join(pre0042Dir, f));
        }

        await serverPool.query(`CREATE DATABASE ${upgDb}`);
        upgAdminPool = createCrmPool(makeDbUrl(ADMIN_URL, upgDb), { max: 4, pipeline: false });
        upgAdminPool.on('error', () => {});

        // Apply 0001..0041 only via official applyCrmMigrations()
        await applyCrmMigrations(upgAdminPool, { sqlDir: pre0042Dir, appRole: upgRole, appPassword: upgPass });
        const preCount = (await upgAdminPool.query(`SELECT count(*)::int AS c FROM public.crm_schema_migrations`)).rows[0].c;
        assert.equal(preCount, 41);

        // Now run incremental applyCrmMigrations() against full sql/ (applies ONLY 0042 cleanly!)
        await applyCrmMigrations(upgAdminPool, { appRole: upgRole, appPassword: upgPass });

        const meta = (
          await upgAdminPool.query(`
            SELECT
              (SELECT count(*)::int FROM public.crm_schema_migrations) AS mig_count,
              (SELECT count(*)::int FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public' AND c.relkind = 'r'
                 AND c.relname LIKE 'crm_%' AND c.relname <> 'crm_schema_migrations'
                 AND c.relrowsecurity = true AND c.relforcerowsecurity = true) AS rls_tables
          `)
        ).rows[0];
        assert.equal(meta.mig_count, 43);
        assert.equal(meta.rls_tables, 112);

        // Verify least-privilege upgRole can insert partially_rolled_back / unchanged and STILL cannot DELETE chunks
        upgAppPool = createCrmPool(makeDbUrl(ADMIN_URL, upgDb, { user: upgRole, password: upgPass }), {
          max: 2,
          pipeline: false,
        });
        upgAppPool.on('error', () => {});
        await assertNonPrivilegedRuntimeRole(upgAppPool);

        await withOrgTx(upgAppPool, 'org_upg_test', async (client) => {
          const jRes = await client.query(
            `INSERT INTO public.crm_migration_jobs (org_id, source, status, created_by)
             VALUES ('org_upg_test', 'hubspot', 'partially_rolled_back', 'upg_tester')
             RETURNING id`,
          );
          const jId = jRes.rows[0].id;
          await client.query(
            `INSERT INTO public.crm_migration_job_items
               (org_id, job_id, entity_type, action, chunk_index, source_row_number, reason_code, error_message)
             VALUES ('org_upg_test', $1::uuid, 'person', 'unchanged', 0, 1, 'identical_existing_record', NULL)`,
            [jId],
          );
          await assert.rejects(
            () => client.query(`DELETE FROM public.crm_migration_job_chunks WHERE job_id = $1::uuid`, [jId]),
            /permission denied/i,
            'crm_app must still be denied DELETE on crm_migration_job_chunks after 0042',
          );
        });
      } finally {
        rmSync(pre0042Dir, { recursive: true, force: true });
        await upgAppPool?.end().catch(() => {});
        await upgAdminPool?.end().catch(() => {});
        await serverPool?.query(`DROP DATABASE IF EXISTS ${upgDb} WITH (FORCE)`).catch(() => {});
        await serverPool?.query(`DROP ROLE IF EXISTS ${upgRole}`).catch(() => {});
      }
    });

    it('Reconciliation CSV & idempotent commit + chunk>=1 orphan row origins: zero bogus rejected rows for confirmed updates or consent conflicts, zero phantom DUPLICATE_DEAL_CONFLICT duplicates, stripped internal fields on repeat commit, and exact global row numbers on partial resumes', async () => {
      // Seed an existing externally-keyed company so an unkeyed name match triggers existing_has_external_id
      const keyedCo = (
        await apiJson('/v1/objects/company/records', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            name: 'Ambiguous Keyed Corp',
            domain_norm: 'ambiguous-keyed.example',
            industry: 'Legacy SaaS',
          }),
        })
      ).json.record;
      await withOrgTx(appPool, ORG_ID, async (client) => {
        await client.query(
          `UPDATE public.crm_companies SET external_refs = '{"hubspot_id":"hs_existing_keyed_co"}'::jsonb WHERE id = $1::uuid`,
          [keyedCo.id],
        );
      });

      const jobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            source: 'hubspot',
            options: {
              default_pipeline_slug: 'sales',
              confirm_ambiguous_matches: true,
              date_format: 'iso',
            },
          }),
        })
      ).json.job.id;

      // 1) Unkeyed company matching existing keyed company by name (updated_confirmed)
      const companyCsv = ['Name,Industry', 'Ambiguous Keyed Corp,Modern AI'].join('\n');
      // 2) Two contact rows triggering consent_conflict (CONSENT_WITHDRAWN_CONFLICT) — withdrawn wins, processed not rejected
      const peopleCsv = [
        'First Name,Last Name,Email,Opted Out of Email',
        'Morgan,Consent,consent-csv-conflict@example.test,true',
        'Morgan,Consent,consent-csv-conflict@example.test,false',
      ].join('\n');
      // 3) Two deals triggering DUPLICATE_DEAL_CONFLICT with source_row_numbers: [1, 2]
      const dealsCsv = [
        'Record ID,Deal Name,Deal Stage,Amount,Currency',
        'hs_dup_deal_csv,Contradictory Deal,Proposal,10000,USD',
        'hs_dup_deal_csv,Contradictory Deal,Negotiation,25000,USD',
      ].join('\n');

      assert.equal((await stageChunk(jobId, 'company', 0, companyCsv)).status, 201);
      assert.equal((await stageChunk(jobId, 'person', 0, peopleCsv)).status, 201);
      assert.equal((await stageChunk(jobId, 'deal', 0, dealsCsv)).status, 201);

      const commitRes = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(commitRes.status, 200, JSON.stringify(commitRes.json));
      const rec = commitRes.json.reconciliation;
      assert.equal(rec.balanced, true);
      assert.equal(rec.totals_by_entity.company.updated, 1);
      assert.equal(rec.totals_by_entity.company.rejected, 0);
      assert.equal(rec.totals_by_entity.person.created, 1);
      assert.equal(rec.totals_by_entity.person.skipped, 1);
      assert.equal(rec.totals_by_entity.person.rejected, 0);
      assert.equal(rec.totals_by_entity.deal.rejected, 2);

      // Confirm all 3 conflict records actually fired in report.conflicts
      assert.ok(
        rec.conflicts.some((c) => c.object === 'company' && c.action === 'updated_confirmed'),
        `Expected company updated_confirmed conflict in report.conflicts: ${JSON.stringify(rec.conflicts)}`,
      );
      assert.ok(
        rec.conflicts.some((c) => c.object === 'person' && c.reason === 'consent_conflict'),
        `Expected person consent_conflict in report.conflicts: ${JSON.stringify(rec.conflicts)}`,
      );
      assert.ok(
        rec.conflicts.some((c) => c.object === 'deal' && c.code === 'DUPLICATE_DEAL_CONFLICT'),
        `Expected deal DUPLICATE_DEAL_CONFLICT in report.conflicts: ${JSON.stringify(rec.conflicts)}`,
      );

      // Verify exact CSV rows: header + 1 updated company + 2 person rows (1 created, 1 merged_duplicate_in_batch) + 2 rejected deal rows = 6 lines!
      const csvRes = await apiJson(`/v1/migrations/jobs/${jobId}/reconciliation?format=csv`, {
        headers: adminHeaders,
      });
      assert.equal(csvRes.status, 200);
      const csvLines = csvRes.text.trimEnd().split('\n');
      assert.equal(
        csvLines.length,
        6,
        `Expected exactly 6 CSV lines (header + 5 accounted source rows) with zero bogus rejected rows or phantom duplicates:\n${csvRes.text}`,
      );
      const dataLines = csvLines.slice(1);
      assert.equal(
        dataLines.filter((l) => l.startsWith('company,') && l.includes(',updated,')).length,
        1,
        `Expected 1 updated company row:\n${csvRes.text}`,
      );
      assert.equal(
        dataLines.filter((l) => l.startsWith('company,') && l.includes(',rejected,')).length,
        0,
        `Confirmed company update MUST NOT emit a bogus rejected row:\n${csvRes.text}`,
      );
      assert.equal(
        dataLines.filter((l) => l.startsWith('person,') && l.includes(',rejected,')).length,
        0,
        `consent_conflict MUST NOT emit a bogus rejected row:\n${csvRes.text}`,
      );
      const dealRejectedLines = dataLines.filter((l) => l.startsWith('deal,') && l.includes(',rejected,DUPLICATE_DEAL_CONFLICT,'));
      assert.equal(
        dealRejectedLines.length,
        2,
        `DUPLICATE_DEAL_CONFLICT MUST emit exactly 2 rows (rows 1 & 2) with zero phantom 3rd row:\n${csvRes.text}`,
      );
      assert.ok(dealRejectedLines.some((l) => l.startsWith('deal,0,1,rejected,DUPLICATE_DEAL_CONFLICT,hs_dup_deal_csv,')));
      assert.ok(dealRejectedLines.some((l) => l.startsWith('deal,0,2,rejected,DUPLICATE_DEAL_CONFLICT,hs_dup_deal_csv,')));

      // Verify idempotent repeat commit strips internal inline_list_entries_created key
      const repeatCommit = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(repeatCommit.status, 200, JSON.stringify(repeatCommit.json));
      assert.equal(repeatCommit.json.committed_chunks, 0);
      assert.equal(
        'inline_list_entries_created' in repeatCommit.json.reconciliation,
        false,
        'Idempotent repeat commit MUST strip internal inline_list_entries_created field',
      );

      // Verify chunk >= 1 partial resume translates orphaned_associations source_row_number to exact global row numbers
      const orphanJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot', options: { date_format: 'iso' } }),
        })
      ).json.job.id;
      const actChunk0 = [
        'Record ID,Activity Type,Summary,Occurred At,Associated Company Domain',
        'act_ok_0,note,Valid Chunk 0 Activity,2026-01-10T10:00:00Z,ambiguous-keyed.example',
      ].join('\n');
      const actChunk1 = [
        'Record ID,Activity Type,Summary,Occurred At,Associated Company Domain',
        'act_orph_1,note,Orphaned Chunk 1 Activity,2026-01-11T10:00:00Z,missing-chunk1-co.example',
      ].join('\n');
      const listChunk0 = [
        'list_name,target_object,domain',
        'Chunked List,company,ambiguous-keyed.example',
      ].join('\n');
      const listChunk1 = [
        'list_name,target_object,domain',
        'Chunked List,company,missing-list-chunk1.example',
      ].join('\n');

      assert.equal((await stageChunk(orphanJobId, 'activity', 0, actChunk0, { row_start: 0 })).status, 201);
      assert.equal((await stageChunk(orphanJobId, 'activity', 1, actChunk1, { row_start: 1 })).status, 201);
      assert.equal((await stageChunk(orphanJobId, 'list', 0, listChunk0, { row_start: 0 })).status, 201);
      assert.equal((await stageChunk(orphanJobId, 'list', 1, listChunk1, { row_start: 1 })).status, 201);

      // Commit 1 chunk at a time across all 4 chunks so chunk 1 runs as an isolated partial resume
      for (let step = 0; step < 4; step += 1) {
        const stepRes = await apiJson(`/v1/migrations/jobs/${orphanJobId}/commit`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ chunk_limit: 1 }),
        });
        assert.equal(stepRes.status, 200, JSON.stringify(stepRes.json));
      }

      const orphanRecRes = await apiJson(`/v1/migrations/jobs/${orphanJobId}/reconciliation`, {
        headers: adminHeaders,
      });
      assert.equal(orphanRecRes.status, 200);
      const actOrphan = orphanRecRes.json.reconciliation.orphaned_associations.find(
        (o) => o.entity_type === 'activity' && o.source_external_id === 'act_orph_1',
      );
      assert.ok(actOrphan, `Expected activity orphan in reconciliation: ${JSON.stringify(orphanRecRes.json.reconciliation.orphaned_associations)}`);
      assert.equal(actOrphan.source_row_number, 2, 'Chunk 1 activity orphan must carry global source_row_number=2');

      const listOrphan = orphanRecRes.json.reconciliation.orphaned_associations.find(
        (o) => o.entity_type === 'list_entry' && o.target_ref === 'missing-list-chunk1.example',
      );
      assert.ok(listOrphan, `Expected list_entry orphan in reconciliation: ${JSON.stringify(orphanRecRes.json.reconciliation.orphaned_associations)}`);
      assert.equal(listOrphan.source_row_number, 2, 'Chunk 1 list_entry orphan must carry global source_row_number=2');

      const orphanCsvRes = await apiJson(`/v1/migrations/jobs/${orphanJobId}/reconciliation?format=csv`, {
        headers: adminHeaders,
      });
      assert.equal(orphanCsvRes.status, 200);
      const orphanCsvLines = orphanCsvRes.text.trimEnd().split('\n');
      assert.equal(
        orphanCsvLines.filter((l) => l.includes(',orphaned,')).length,
        2,
        `Expected exactly 2 orphan CSV rows (no duplicate chunk-local fallback rows):\n${orphanCsvRes.text}`,
      );
      assert.ok(
        orphanCsvLines.some((l) => l.startsWith('activity,1,2,orphaned,orphaned_association,act_orph_1,') && l.endsWith(',company,missing-chunk1-co.example')),
        `Activity orphan CSV row must merge target metadata via matching global row 2:\n${orphanCsvRes.text}`,
      );
      assert.ok(
        orphanCsvLines.some((l) => l.startsWith('list_entry,1,2,orphaned,unresolved_list_target,') && l.endsWith(',company,missing-list-chunk1.example')),
        `List entry orphan CSV row must merge target metadata via matching global row 2:\n${orphanCsvRes.text}`,
      );
    });
  },
);
