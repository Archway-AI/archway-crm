import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES,
  MAX_MIGRATION_V2_CHUNK_CSV_BYTES,
  migrationV2ChunkUploadSchema,
  migrationV2CommitResponseSchema,
  migrationV2PlanResponseSchema,
  migrationV2RollbackResponseSchema,
  splitCsvIntoChunks,
} from '@archwayai/crm-contracts';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  createCrmPool,
  CrmRepository,
  resolvePeopleByEmailIdentitiesTx,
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
  'Wave 15A Migration v2 Correctness: P0-2 State/Immutability, P0-3 Identity/Tasks/Timestamps, P0-4 Email-Identity Rollback, P1-1 Contract Parity, P1-5 Byte Chunking (live PG 18.7)',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const suffix = randomBytes(5).toString('hex');
    const dbName = `crm_w15a_${suffix}`;
    const appRole = `crm_app_w15a_${suffix}`;
    const appPassword = `w15a_pw_${randomBytes(16).toString('hex')}`;
    const ORG_ID = `org_w15a_${suffix}`;
    const HUMAN_TOKEN = 'wave15a_human_operator_token_32_bytes_ok';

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
        replySigningSecret: 'wave15a_reply_signing_secret_32_bytes_ok',
        portalSigningSecret: 'wave15a_portal_signing_secret_32_bytes_ok',
        webhookMasterSecret: 'wave15a_webhook_master_secret_32_bytes_ok',
        vaultMasterKey: 'wave15a_vault_master_key_32_bytes_ok_1234',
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
            { slug: 'closed_won', name: 'Closed Won', position: 2, probability_bps: 10000, stage_category: 'won' },
            { slug: 'closed_lost', name: 'Closed Lost', position: 3, probability_bps: 0, stage_category: 'lost' },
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

    it('P0-2 + P1-1: preserves partial status across replan, keeps committed chunks immutable (idempotent on identical SHA, 409 on modified SHA), binds target updated_at in plan_sha256, validates real plan against migrationV2PlanResponseSchema, and rolls back from partial + legacy journal state', async () => {
      // Seed an existing company to test target updated_at plan_sha256 invalidation
      const existingCoRes = await apiJson('/v1/objects/company/records', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          name: 'Plan Hash Target Co',
          domain_norm: 'plan-hash-target.example',
          industry: 'Old Industry',
        }),
      });
      assert.equal(existingCoRes.status, 201);
      const existingCoId = existingCoRes.json.record.id;

      const jobRes = await apiJson('/v1/migrations/jobs', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          source: 'hubspot',
          options: { dedupe_strategy: 'update', date_format: 'iso' },
        }),
      });
      assert.equal(jobRes.status, 201);
      const jobId = jobRes.json.job.id;

      const chunk0Csv = 'Record ID,Name,Domain,Industry\np02_c0,Chunk Zero Co,p02-c0.example,SaaS\n';
      const chunk1Csv =
        'Record ID,Name,Domain,Industry\np02_c1,Plan Hash Target Co,plan-hash-target.example,New Industry\n';

      assert.equal(
        (await stageChunk(jobId, 'company', 0, chunk0Csv, { row_start: 0, total_chunks: 2, expected_rows: 2 })).status,
        201,
      );
      assert.equal(
        (await stageChunk(jobId, 'company', 1, chunk1Csv, { row_start: 1, total_chunks: 2, expected_rows: 2 })).status,
        201,
      );

      // P1-1: Real planner output MUST parse strictly under published migrationV2PlanResponseSchema!
      const initialPlanRes = await apiJson(`/v1/migrations/jobs/${jobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(initialPlanRes.status, 200, JSON.stringify(initialPlanRes.json));
      const parsedPlan = migrationV2PlanResponseSchema.parse(initialPlanRes.json.plan);
      assert.equal(parsedPlan.status, 'planning');
      assert.equal(parsedPlan.would_create.company, 1);
      assert.equal(parsedPlan.would_update.company, 1);

      // Commit ONLY chunk 0 -> job enters 'partial'
      const partialCommitRes = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ chunk_limit: 1, expected_plan_sha256: parsedPlan.plan_sha256 }),
      });
      assert.equal(partialCommitRes.status, 200, JSON.stringify(partialCommitRes.json));
      const parsedPartialCommit = migrationV2CommitResponseSchema.parse({
        job: partialCommitRes.json.job,
        reconciliation: partialCommitRes.json.reconciliation,
        committed_chunks: partialCommitRes.json.committed_chunks,
        remaining_chunks: partialCommitRes.json.remaining_chunks,
      });
      assert.equal(parsedPartialCommit.job.status, 'partial');
      assert.equal(parsedPartialCommit.committed_chunks, 1);
      assert.equal(parsedPartialCommit.remaining_chunks, 1);

      // Capture committed_at on chunk 0
      let originalCommittedAt;
      await withOrgRead(appPool, ORG_ID, async (client) => {
        const ch0 = (
          await client.query(
            `SELECT status, committed_at::text FROM public.crm_migration_job_chunks
             WHERE job_id = $1::uuid AND entity_type = 'company' AND chunk_index = 0`,
            [jobId],
          )
        ).rows[0];
        assert.equal(ch0.status, 'committed');
        assert.ok(ch0.committed_at);
        originalCommittedAt = ch0.committed_at;
      });

      // 1) Re-uploading IDENTICAL chunk 0 returns existing committed receipt idempotently (MUST NOT revert to 'staged' or clear committed_at!)
      const idempotentUpload = await stageChunk(jobId, 'company', 0, chunk0Csv, {
        row_start: 0,
        total_chunks: 2,
        expected_rows: 2,
      });
      assert.equal(idempotentUpload.status, 201, JSON.stringify(idempotentUpload.json));
      assert.equal(idempotentUpload.json.chunk.status, 'committed');
      assert.ok(idempotentUpload.json.chunk.committed_at);
      assert.equal(idempotentUpload.json.job.status, 'partial');

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const ch0 = (
          await client.query(
            `SELECT status, committed_at::text FROM public.crm_migration_job_chunks
             WHERE job_id = $1::uuid AND entity_type = 'company' AND chunk_index = 0`,
            [jobId],
          )
        ).rows[0];
        assert.equal(ch0.status, 'committed');
        assert.equal(ch0.committed_at, originalCommittedAt);
      });

      // 2) Re-uploading MODIFIED chunk 0 rejects with 409 COMMITTED_CHUNK_IMMUTABLE!
      const modifiedChunk0Csv = 'Record ID,Name,Domain,Industry\np02_c0,MUTATED Co,p02-c0.example,Evil\n';
      const rejectedUpload = await stageChunk(jobId, 'company', 0, modifiedChunk0Csv, {
        row_start: 0,
        total_chunks: 2,
        expected_rows: 2,
      });
      assert.equal(rejectedUpload.status, 409, JSON.stringify(rejectedUpload.json));
      assert.equal(rejectedUpload.json.error.code, 'COMMITTED_CHUNK_IMMUTABLE');

      // 3) Mutating frozen options/mappings after commit rejects with 409 MIGRATION_OPTIONS_FROZEN!
      const frozenOptPlan = await apiJson(`/v1/migrations/jobs/${jobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ dedupe_strategy: 'skip' }),
      });
      assert.equal(frozenOptPlan.status, 409, JSON.stringify(frozenOptPlan.json));
      assert.equal(frozenOptPlan.json.error.code, 'MIGRATION_OPTIONS_FROZEN');

      // 4) Replanning remaining pending chunk 1 on a partial job MUST preserve status = 'partial' (NEVER regress to 'planning'!)
      const replanRes = await apiJson(`/v1/migrations/jobs/${jobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(replanRes.status, 200, JSON.stringify(replanRes.json));
      const parsedReplan = migrationV2PlanResponseSchema.parse(replanRes.json.plan);
      assert.equal(parsedReplan.status, 'partial', 'Replanning a partial job MUST preserve status = partial');
      assert.equal(parsedReplan.staged_chunks, 1);
      assert.equal(parsedReplan.would_create.company, 0);
      assert.equal(parsedReplan.would_update.company, 1);

      // 5) Strengthened plan_sha256: editing the matched target record between /plan and /commit
      //    (keeping would_update.company === 1 unchanged!) MUST fail with 409 PLAN_HASH_MISMATCH!
      await apiJson(`/v1/objects/company/records/${existingCoId}`, {
        method: 'PATCH',
        headers: adminHeaders,
        body: JSON.stringify({ industry: 'Concurrent Operator Edit' }),
      });
      const staleCommitRes = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: parsedReplan.plan_sha256 }),
      });
      assert.equal(staleCommitRes.status, 409, JSON.stringify(staleCommitRes.json));
      assert.equal(staleCommitRes.json.error.code, 'PLAN_HASH_MISMATCH');

      // 6) Rollback dry-run AND execute on the partial job MUST succeed cleanly!
      const rbDry = await apiJson(`/v1/migrations/jobs/${jobId}/rollback`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ dry_run: true }),
      });
      assert.equal(rbDry.status, 200, JSON.stringify(rbDry.json));
      const parsedRbDry = migrationV2RollbackResponseSchema.parse(rbDry.json.rollback);
      assert.equal(parsedRbDry.reverted_created, 1);

      const rbExec = await apiJson(`/v1/migrations/jobs/${jobId}/rollback`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ reason: 'Abort partial import cleanly' }),
      });
      assert.equal(rbExec.status, 200, JSON.stringify(rbExec.json));
      const parsedRbExec = migrationV2RollbackResponseSchema.parse(rbExec.json.rollback);
      assert.equal(parsedRbExec.status, 'rolled_back');
      assert.equal(parsedRbExec.reverted_created, 1);
      assert.equal(parsedRbExec.reverted_by_entity.company, 1);

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const c0Count = (
          await client.query(`SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm = 'p02-c0.example'`)
        ).rows[0].c;
        assert.equal(c0Count, 0, 'Chunk 0 company must be removed on partial-job rollback');
        const idCount = (
          await client.query(
            `SELECT count(*)::int AS c FROM public.crm_migration_source_identities WHERE source_record_id = 'p02_c0'`,
          )
        ).rows[0].c;
        assert.equal(idCount, 0, 'Source identity pointer must be cleaned up on rollback');
      });

      // 7) Journal-backed rollback recovery: even if a legacy DB row has status='planning' while committed items exist, rollback MUST still succeed!
      const legacyJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      assert.equal(
        (await stageChunk(legacyJobId, 'company', 0, 'Record ID,Name,Domain\nleg_1,Legacy Status Co,legacy-status.example\n')).status,
        201,
      );
      assert.equal(
        (await apiJson(`/v1/migrations/jobs/${legacyJobId}/commit`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({}) })).status,
        200,
      );
      await withOrgTx(appPool, ORG_ID, async (client) => {
        await client.query(`UPDATE public.crm_migration_jobs SET status = 'planning' WHERE id = $1::uuid`, [legacyJobId]);
      });
      const recoverRb = await apiJson(`/v1/migrations/jobs/${legacyJobId}/rollback`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ reason: 'Recover from legacy status drift' }),
      });
      assert.equal(recoverRb.status, 200, JSON.stringify(recoverRb.json));
      assert.equal(recoverRb.json.rollback.status, 'rolled_back');
      assert.equal(recoverRb.json.rollback.reverted_created, 1);
    });

    it('P0-3 Reproductions A, B, C: exact Plan === Commit parity on distinct-ID same-title/timestamp tasks, zero duplicates on keyed & unkeyed re-import without due_at, time-of-day + description + secondary links preserved, and clean rollback of source identities', async () => {
      // Seed company, contact, and deal for task associations
      const coRes = await apiJson('/v1/objects/company/records', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ name: 'Task Parity Corp', domain_norm: 'task-parity.example' }),
      });
      assert.equal(coRes.status, 201);
      const coId = coRes.json.record.id;

      const personRes = await apiJson('/v1/objects/person/records', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          first_name: 'Nora',
          last_name: 'Tasker',
          primary_email_norm: 'nora@task-parity.example',
          company_id: coId,
        }),
      });
      assert.equal(personRes.status, 201);
      const personId = personRes.json.record.id;

      // Reproduction A + C: Two HubSpot tasks with DIFFERENT hs_task_id, IDENTICAL title,
      // same contact, same timestamp 06/16/2026 15:45, NO due_at, rich descriptions,
      // secondary company association, and an unmapped custom column.
      const keyedTasksCsv = [
        'hs_task_id,hs_engagement_type,hs_task_subject,hs_task_body,hs_timestamp,contact_email,company_domain,unsupported_vendor_field',
        'hs_task_101,TASK,Follow up on MSA,Send redlined MSA section 4,06/16/2026 15:45,nora@task-parity.example,task-parity.example,legacy_val_1',
        'hs_task_102,TASK,Follow up on MSA,Confirm security questionnaire signoff,06/16/2026 15:45,nora@task-parity.example,task-parity.example,legacy_val_2',
      ].join('\n');

      const job1Id = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot', options: { date_format: 'auto' } }),
        })
      ).json.job.id;
      assert.equal((await stageChunk(job1Id, 'activity', 0, keyedTasksCsv)).status, 201);

      const plan1 = await apiJson(`/v1/migrations/jobs/${job1Id}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(plan1.status, 200, JSON.stringify(plan1.json));
      const parsedPlan1 = migrationV2PlanResponseSchema.parse(plan1.json.plan);
      assert.equal(parsedPlan1.would_create.task, 2, 'Dry-run MUST predict 2 creates for 2 distinct hs_task_id tasks');
      assert.equal(parsedPlan1.estimated_counts.task.skipped, 0);
      assert.ok(parsedPlan1.warnings.some((w) => /UTC/i.test(w)));
      assert.ok(parsedPlan1.warnings.some((w) => w.includes('unsupported_vendor_field')));

      const commit1 = await apiJson(`/v1/migrations/jobs/${job1Id}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: parsedPlan1.plan_sha256 }),
      });
      assert.equal(commit1.status, 200, JSON.stringify(commit1.json));
      assert.equal(commit1.json.reconciliation.totals_by_entity.task.created, 2, 'Commit MUST create 2 tasks matching Plan');
      assert.equal(commit1.json.reconciliation.totals_by_entity.task.skipped, 0);
      assert.equal(commit1.json.reconciliation.balanced, true);
      assert.equal(commit1.json.reconciliation.clean, true);

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const tasks = (
          await client.query(
            `SELECT id, object_slug, record_id, title, description, due_at::text, occurred_at::text
             FROM public.crm_tasks
             WHERE record_id = $1::uuid
             ORDER BY description ASC`,
            [personId],
          )
        ).rows;
        assert.equal(tasks.length, 2, 'Both distinct-ID tasks MUST persist in crm_tasks');
        assert.equal(tasks[0].description, 'Confirm security questionnaire signoff');
        assert.equal(tasks[1].description, 'Send redlined MSA section 4');
        for (const tk of tasks) {
          assert.equal(
            new Date(tk.due_at).toISOString(),
            '2026-06-16T15:45:00.000Z',
            'HubSpot task hs_timestamp MUST map to due_at preserving exact 15:45:00.000Z time-of-day (not truncated to midnight)',
          );
          assert.equal(tk.occurred_at, null, 'occurred_at MUST remain NULL when CSV omitted hs_createdate');
        }

        const links = (
          await client.query(
            `SELECT source_object_slug, source_record_id, target_object_slug, target_record_id, role
             FROM public.crm_record_links
             WHERE source_object_slug = 'task' AND target_object_slug = 'company' AND target_record_id = $1::uuid`,
            [coId],
          )
        ).rows;
        assert.equal(links.length, 2, 'Secondary company associations on both tasks MUST persist in crm_record_links');

        const identities = (
          await client.query(
            `SELECT source_record_id, target_entity_type, target_record_id
             FROM public.crm_migration_source_identities
             WHERE source_provider = 'hubspot' AND source_object_type = 'task'
             ORDER BY source_record_id ASC`,
          )
        ).rows;
        assert.deepEqual(
          identities.map((r) => r.source_record_id),
          ['hs_task_101', 'hs_task_102'],
        );
      });

      // Reproduction B (keyed re-import): re-importing exact same CSV creates 0 duplicates!
      const job2Id = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot', options: { date_format: 'auto' } }),
        })
      ).json.job.id;
      assert.equal((await stageChunk(job2Id, 'activity', 0, keyedTasksCsv)).status, 201);
      const plan2 = await apiJson(`/v1/migrations/jobs/${job2Id}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(plan2.status, 200);
      assert.equal(plan2.json.plan.would_create.task, 0);
      assert.equal(plan2.json.plan.estimated_counts.task.skipped, 2);

      const commit2 = await apiJson(`/v1/migrations/jobs/${job2Id}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: plan2.json.plan.plan_sha256 }),
      });
      assert.equal(commit2.status, 200);
      assert.equal(commit2.json.reconciliation.totals_by_entity.task.created, 0);
      assert.equal(commit2.json.reconciliation.totals_by_entity.task.skipped, 2);

      // Reproduction B (unkeyed re-import with hs_timestamp and NO due_at): creates 1 on first import, 0 on second import!
      const unkeyedTaskCsv = [
        'hs_engagement_type,hs_task_subject,hs_task_body,hs_timestamp,contact_email',
        'TASK,Quarterly check-in call,Review adoption scorecard,06/17/2026 10:30,nora@task-parity.example',
      ].join('\n');

      const job3Id = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot', options: { date_format: 'auto' } }),
        })
      ).json.job.id;
      assert.equal((await stageChunk(job3Id, 'activity', 0, unkeyedTaskCsv)).status, 201);
      const plan3 = await apiJson(`/v1/migrations/jobs/${job3Id}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(plan3.json.plan.would_create.task, 1);
      const commit3 = await apiJson(`/v1/migrations/jobs/${job3Id}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: plan3.json.plan.plan_sha256 }),
      });
      assert.equal(commit3.status, 200);
      assert.equal(commit3.json.reconciliation.totals_by_entity.task.created, 1);

      const job4Id = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot', options: { date_format: 'auto' } }),
        })
      ).json.job.id;
      assert.equal((await stageChunk(job4Id, 'activity', 0, unkeyedTaskCsv)).status, 201);
      const plan4 = await apiJson(`/v1/migrations/jobs/${job4Id}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(plan4.json.plan.would_create.task, 0, 'Unkeyed re-import plan MUST predict 0 duplicates');
      assert.equal(plan4.json.plan.estimated_counts.task.skipped, 1);
      const commit4 = await apiJson(`/v1/migrations/jobs/${job4Id}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: plan4.json.plan.plan_sha256 }),
      });
      assert.equal(commit4.status, 200);
      assert.equal(commit4.json.reconciliation.totals_by_entity.task.created, 0, 'Unkeyed re-import commit MUST create 0 duplicates');

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const unkeyedRow = (
          await client.query(
            `SELECT title, description, due_at::text, occurred_at::text
             FROM public.crm_tasks
             WHERE record_id = $1::uuid AND title = 'Quarterly check-in call'`,
            [personId],
          )
        ).rows;
        assert.equal(unkeyedRow.length, 1);
        assert.equal(unkeyedRow[0].description, 'Review adoption scorecard');
        assert.equal(new Date(unkeyedRow[0].due_at).toISOString(), '2026-06-17T10:30:00.000Z');
        assert.equal(unkeyedRow[0].occurred_at, null);
      });

      // Roll back job1 and confirm tasks, secondary links, AND source_identities are all cleaned up!
      const rb1 = await apiJson(`/v1/migrations/jobs/${job1Id}/rollback`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(rb1.status, 200, JSON.stringify(rb1.json));
      assert.equal(rb1.json.rollback.status, 'rolled_back');
      assert.equal(rb1.json.rollback.reverted_by_entity.task, 2);
      assert.equal(rb1.json.rollback.reverted_by_entity.record_link, 2);

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const remIdCount = (
          await client.query(
            `SELECT count(*)::int AS c FROM public.crm_migration_source_identities
             WHERE source_provider = 'hubspot' AND source_object_type = 'task'`,
          )
        ).rows[0].c;
        assert.equal(remIdCount, 0);
      });
    });

    it('P0-4: rollback restores crm_contact_email_identities (removing mistakenly imported alias like Bob on Alice), preserves sticky withdrawn consent & crm_email_suppressions, and detects intervening manual identity edits as ROLLBACK_CONFLICT', async () => {
      // Seed Alice with primary_email_norm = alice-p04@acme.example and hubspot_id = hs_alice_p04
      const aliceRes = await apiJson('/v1/objects/person/records', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          first_name: 'Alice',
          last_name: 'Original',
          primary_email_norm: 'alice-p04@acme.example',
          consent_state: 'unknown',
        }),
      });
      assert.equal(aliceRes.status, 201);
      const aliceId = aliceRes.json.record.id;

      await withOrgTx(appPool, ORG_ID, async (client) => {
        await client.query(
          `UPDATE public.crm_people
           SET custom_fields = jsonb_set(COALESCE(custom_fields, '{}'::jsonb), '{external_refs}', '{"hubspot_id":"hs_alice_p04"}'::jsonb)
           WHERE id = $1::uuid`,
          [aliceId],
        );
        await client.query(
          `INSERT INTO public.crm_contact_email_identities (org_id, person_id, email_norm, is_primary, source)
           VALUES ($1, $2::uuid, 'alice-p04@acme.example', true, 'crm')
           ON CONFLICT (org_id, person_id, email_norm) DO UPDATE SET is_primary = true`,
          [ORG_ID, aliceId],
        );
      });

      // Import mistakenly attaches bob-p04@acme.example as alias onto Alice AND withdraws consent on Alice
      const aliasJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      const peopleCsv = [
        'Record ID,First Name,Last Name,Email,Additional email addresses,Opted Out of Email',
        'hs_alice_p04,Alice,Original,alice-p04@acme.example,bob-p04@acme.example,true',
      ].join('\n');
      assert.equal((await stageChunk(aliasJobId, 'person', 0, peopleCsv)).status, 201);

      const commitAlias = await apiJson(`/v1/migrations/jobs/${aliasJobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(commitAlias.status, 200, JSON.stringify(commitAlias.json));

      // Confirm Bob's email currently resolves to Alice AND suppression exists
      await withOrgRead(appPool, ORG_ID, async (client) => {
        const resolved = await resolvePeopleByEmailIdentitiesTx(client, ORG_ID, [
          'alice-p04@acme.example',
          'bob-p04@acme.example',
        ]);
        assert.equal(resolved.get('alice-p04@acme.example')?.personId, aliceId);
        assert.equal(resolved.get('bob-p04@acme.example')?.personId, aliceId);
      });

      // Roll back the mistaken alias import
      const rbAlias = await apiJson(`/v1/migrations/jobs/${aliasJobId}/rollback`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ reason: 'Remove mistakenly merged Bob alias from Alice' }),
      });
      assert.equal(rbAlias.status, 200, JSON.stringify(rbAlias.json));
      assert.equal(rbAlias.json.rollback.status, 'rolled_back');
      assert.equal(rbAlias.json.rollback.reverted_updated, 1);
      assert.ok(rbAlias.json.rollback.preserved_suppressions_count >= 1);

      // Verify DB state: Bob's email MUST NOT resolve to Alice anymore, Alice's identity restored,
      // consent_state stays sticky 'withdrawn', and crm_email_suppressions remain intact!
      await withOrgRead(appPool, ORG_ID, async (client) => {
        const resolved = await resolvePeopleByEmailIdentitiesTx(client, ORG_ID, [
          'alice-p04@acme.example',
          'bob-p04@acme.example',
        ]);
        assert.equal(resolved.get('alice-p04@acme.example')?.status, 'resolved');
        assert.equal(resolved.get('alice-p04@acme.example')?.personId, aliceId);
        assert.equal(
          resolved.get('bob-p04@acme.example')?.status,
          'unresolved',
          'Rollback MUST remove mistakenly imported Bob email identity from Alice',
        );

        const identities = (
          await client.query(
            `SELECT email_norm, is_primary FROM public.crm_contact_email_identities WHERE person_id = $1::uuid ORDER BY email_norm`,
            [aliceId],
          )
        ).rows;
        assert.deepEqual(identities, [{ email_norm: 'alice-p04@acme.example', is_primary: true }]);

        const aliceRow = (
          await client.query(`SELECT consent_state FROM public.crm_people WHERE id = $1::uuid`, [aliceId])
        ).rows[0];
        assert.equal(aliceRow.consent_state, 'withdrawn', 'Sticky withdrawn consent MUST NEVER be un-withdrawn on rollback');

        const supRows = (
          await client.query(
            `SELECT email_norm, status FROM public.crm_email_suppressions
             WHERE email_norm IN ('alice-p04@acme.example', 'bob-p04@acme.example')
             ORDER BY email_norm`,
          )
        ).rows;
        assert.equal(supRows.length, 2);
        assert.ok(supRows.every((r) => r.status === 'suppressed'));
      });

      // Intervening manual edit to crm_contact_email_identities MUST be detected as ROLLBACK_CONFLICT!
      const conflictJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      const people2Csv = [
        'Record ID,First Name,Last Name,Email,Additional email addresses',
        'hs_alice_p04,Alice,Original,alice-p04@acme.example,temp-alias@acme.example',
        'hs_safe_p04,Safe,Contact,safe-p04@acme.example,',
      ].join('\n');
      assert.equal((await stageChunk(conflictJobId, 'person', 0, people2Csv)).status, 201);
      assert.equal(
        (await apiJson(`/v1/migrations/jobs/${conflictJobId}/commit`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({}) })).status,
        200,
      );

      // Operator manually adds a new email identity for Alice directly (WITHOUT modifying crm_people.updated_at!)
      await withOrgTx(appPool, ORG_ID, async (client) => {
        await client.query(
          `INSERT INTO public.crm_contact_email_identities (org_id, person_id, email_norm, is_primary, source)
           VALUES ($1, $2::uuid, 'alice-manual@acme.example', false, 'manual_operator')`,
          [ORG_ID, aliceId],
        );
      });

      // Default rollback MUST reject 409 ROLLBACK_CONFLICT naming crm_contact_email_identities
      const rbConflict = await apiJson(`/v1/migrations/jobs/${conflictJobId}/rollback`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(rbConflict.status, 409, JSON.stringify(rbConflict.json));
      assert.equal(rbConflict.json.error.code, 'ROLLBACK_CONFLICT');
      assert.ok(
        rbConflict.json.error.details.conflicts.some(
          (c) => c.record_id === aliceId && c.dependent_table === 'crm_contact_email_identities',
        ),
        `Expected crm_contact_email_identities conflict, got: ${JSON.stringify(rbConflict.json.error.details)}`,
      );

      // skip_modified: true preserves Alice's manual identity edit and rolls back Safe Contact!
      const rbSkip = await apiJson(`/v1/migrations/jobs/${conflictJobId}/rollback`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ skip_modified: true }),
      });
      assert.equal(rbSkip.status, 200, JSON.stringify(rbSkip.json));
      assert.equal(rbSkip.json.rollback.status, 'partially_rolled_back');
      assert.equal(rbSkip.json.rollback.reverted_created, 1);
      assert.equal(rbSkip.json.rollback.skipped_modified, 1);

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const manualExists = (
          await client.query(
            `SELECT count(*)::int AS c FROM public.crm_contact_email_identities
             WHERE person_id = $1::uuid AND email_norm = 'alice-manual@acme.example'`,
            [aliceId],
          )
        ).rows[0].c;
        assert.equal(manualExists, 1, 'Manual identity edit MUST be preserved when skip_modified=true');

        const safeGone = (
          await client.query(`SELECT count(*)::int AS c FROM public.crm_people WHERE primary_email_norm = 'safe-p04@acme.example'`)
        ).rows[0].c;
        assert.equal(safeGone, 0, 'Unmodified Safe Contact must be rolled back');
      });
    });

    it('P1-5 + P1-1 end-to-end: uploads 500 x 9,000-char notes (~4.5 MB) via byte-bounded chunks, plans, and commits all 500 notes cleanly over live HTTP API', async () => {
      const targetCo = (
        await apiJson('/v1/objects/company/records', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ name: 'Big Notes Corp', domain_norm: 'bignotes.example' }),
        })
      ).json.record;
      assert.ok(targetCo.id);

      const noteBody = 'N'.repeat(9_000);
      const lines = ['hs_object_id,hs_engagement_type,hs_timestamp,hs_note_body,company_domain'];
      for (let i = 1; i <= 500; i += 1) {
        lines.push(`bn_${i},NOTE,2026-06-16T12:00:00Z,"${noteBody}",bignotes.example`);
      }
      const bigNotesCsv = `${lines.join('\n')}\n`;
      const encoder = new TextEncoder();
      assert.ok(encoder.encode(bigNotesCsv).byteLength > MAX_MIGRATION_V2_CHUNK_CSV_BYTES);

      const chunks = splitCsvIntoChunks(bigNotesCsv, {
        maxRowsPerChunk: 500,
        maxBytesPerChunk: DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES,
      });
      assert.ok(chunks.length >= 2);

      const bigJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;

      for (const ch of chunks) {
        const body = migrationV2ChunkUploadSchema.parse({
          entity_type: 'activity',
          chunk_index: ch.chunkIndex,
          file_sha256: sha256Hex(ch.csvText),
          row_start: ch.rowStart,
          row_count: ch.rowCount,
          total_chunks: chunks.length,
          expected_rows: 500,
          payload_csv: ch.csvText,
        });
        const stageRes = await apiJson(`/v1/migrations/jobs/${bigJobId}/chunks`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify(body),
        });
        assert.equal(stageRes.status, 201, JSON.stringify(stageRes.json));
      }

      const planRes = await apiJson(`/v1/migrations/jobs/${bigJobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(planRes.status, 200, JSON.stringify(planRes.json));
      const parsedPlan = migrationV2PlanResponseSchema.parse(planRes.json.plan);
      assert.equal(parsedPlan.would_create.activity, 500);

      const commitRes = await apiJson(`/v1/migrations/jobs/${bigJobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: parsedPlan.plan_sha256 }),
      });
      assert.equal(commitRes.status, 200, JSON.stringify(commitRes.json));
      const parsedCommit = migrationV2CommitResponseSchema.parse({
        job: commitRes.json.job,
        reconciliation: commitRes.json.reconciliation,
        committed_chunks: commitRes.json.committed_chunks,
        remaining_chunks: commitRes.json.remaining_chunks,
      });
      assert.equal(parsedCommit.reconciliation.totals_by_entity.activity.created, 500);
      assert.equal(parsedCommit.reconciliation.balanced, true);
      assert.equal(parsedCommit.reconciliation.clean, true);
    });

    it('0043 incremental upgrade & FORCE RLS: upgrades cleanly from 0001..0042 to 0043 (112 FORCE RLS tables) and enforces cross-tenant isolation on crm_migration_source_identities', async () => {
      const upgSuffix = randomBytes(4).toString('hex');
      const upgDb = `crm_w15a_upg_${upgSuffix}`;
      const upgRole = `crm_app_w15a_upg_${upgSuffix}`;
      const upgPass = `upg_pw_${randomBytes(12).toString('hex')}`;
      const pre0043Dir = mkdtempSync(path.join(os.tmpdir(), 'crm-pre0043-'));
      let upgAdminPool;
      let upgAppPool;
      try {
        for (const f of readdirSync(SQL_DIR)) {
          if (/^\d{4}_/.test(f) && Number(f.slice(0, 4)) >= 43) continue;
          symlinkSync(path.join(SQL_DIR, f), path.join(pre0043Dir, f));
        }

        await serverPool.query(`CREATE DATABASE ${upgDb}`);
        upgAdminPool = createCrmPool(makeDbUrl(ADMIN_URL, upgDb), { max: 4, pipeline: false });
        upgAdminPool.on('error', () => {});

        await applyCrmMigrations(upgAdminPool, { sqlDir: pre0043Dir, appRole: upgRole, appPassword: upgPass });
        const preCount = (await upgAdminPool.query(`SELECT count(*)::int AS c FROM public.crm_schema_migrations`)).rows[0].c;
        assert.equal(preCount, 42);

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

        upgAppPool = createCrmPool(makeDbUrl(ADMIN_URL, upgDb, { user: upgRole, password: upgPass }), {
          max: 2,
          pipeline: false,
        });
        upgAppPool.on('error', () => {});
        await assertNonPrivilegedRuntimeRole(upgAppPool);

        const recId = '01950000-0000-7000-8000-000000000043';
        await withOrgTx(upgAppPool, 'org_a_0043', async (client) => {
          await client.query(
            `INSERT INTO public.crm_migration_source_identities
               (org_id, source_provider, source_workspace, source_object_type, source_record_id, target_entity_type, target_record_id)
             VALUES ('org_a_0043', 'hubspot', '', 'task', 'src_1', 'task', $1::uuid)`,
            [recId],
          );
        });

        await withOrgRead(upgAppPool, 'org_b_0043', async (client) => {
          const leaked = (
            await client.query(`SELECT count(*)::int AS c FROM public.crm_migration_source_identities`)
          ).rows[0].c;
          assert.equal(leaked, 0, 'org_b MUST NOT read org_a source identities under FORCE RLS');
        });

        await withOrgTx(upgAppPool, 'org_a_0043', async (client) => {
          const del = await client.query(
            `DELETE FROM public.crm_migration_source_identities WHERE source_record_id = 'src_1' RETURNING id`,
          );
          assert.equal(del.rows.length, 1, 'crm_app MUST be able to DELETE own-tenant source identities during rollback');
        });
      } finally {
        rmSync(pre0043Dir, { recursive: true, force: true });
        await upgAppPool?.end().catch(() => {});
        await upgAdminPool?.end().catch(() => {});
        await serverPool?.query(`DROP DATABASE IF EXISTS ${upgDb} WITH (FORCE)`).catch(() => {});
        await serverPool?.query(`DROP ROLE IF EXISTS ${upgRole}`).catch(() => {});
      }
    });

    it('Fix-Round Blocker 1: rejects /plan (and /chunks) with 409 MIGRATION_JOB_LOCKED on completed, rolled_back, and failed jobs without mutating options_json, orphaned_associations_json, or staged_payloads_purged_at', async () => {
      // 1) Completed job with orphaned association + purged staged payloads
      const completedJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            source: 'hubspot',
            options: { dedupe_strategy: 'update', date_format: 'iso' },
          }),
        })
      ).json.job.id;

      const actWithOrphanCsv = [
        'hs_task_id,hs_engagement_type,hs_task_subject,hs_timestamp,contact_email',
        'b1_orph_1,TASK,Orphaned task on completed job,2026-06-16T12:00:00Z,nobody-b1@missing.example',
      ].join('\n');
      assert.equal((await stageChunk(completedJobId, 'activity', 0, actWithOrphanCsv)).status, 201);
      assert.equal(
        (await apiJson(`/v1/migrations/jobs/${completedJobId}/commit`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({}) })).status,
        200,
      );
      assert.equal(
        (await apiJson(`/v1/migrations/jobs/${completedJobId}/staged-payloads`, { method: 'DELETE', headers: adminHeaders })).status,
        200,
      );

      const beforeCompleted = (await apiJson(`/v1/migrations/jobs/${completedJobId}`, { headers: adminHeaders })).json.job;
      assert.equal(beforeCompleted.status, 'completed');
      assert.equal(beforeCompleted.orphaned_associations_json.length, 1);
      assert.ok(typeof beforeCompleted.file_hashes_json.staged_payloads_purged_at === 'string');

      const planCompleted = await apiJson(`/v1/migrations/jobs/${completedJobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ dedupe_strategy: 'skip' }),
      });
      assert.equal(planCompleted.status, 409, JSON.stringify(planCompleted.json));
      assert.equal(planCompleted.json.error.code, 'MIGRATION_JOB_LOCKED');

      const afterCompleted = (await apiJson(`/v1/migrations/jobs/${completedJobId}`, { headers: adminHeaders })).json.job;
      assert.deepEqual(afterCompleted.options_json, beforeCompleted.options_json);
      assert.deepEqual(afterCompleted.orphaned_associations_json, beforeCompleted.orphaned_associations_json);
      assert.equal(
        afterCompleted.file_hashes_json.staged_payloads_purged_at,
        beforeCompleted.file_hashes_json.staged_payloads_purged_at,
      );

      // 2) Rolled-back job rejects /plan with 409 MIGRATION_JOB_LOCKED without mutating options or orphans
      const rbJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            source: 'hubspot',
            options: { dedupe_strategy: 'update' },
          }),
        })
      ).json.job.id;
      assert.equal(
        (await stageChunk(rbJobId, 'company', 0, 'Record ID,Name,Domain\nb1_rb_1,B1 Rollback Co,b1-rb.example\n')).status,
        201,
      );
      assert.equal((await stageChunk(rbJobId, 'activity', 0, actWithOrphanCsv)).status, 201);
      assert.equal(
        (await apiJson(`/v1/migrations/jobs/${rbJobId}/commit`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({}) })).status,
        200,
      );
      assert.equal(
        (await apiJson(`/v1/migrations/jobs/${rbJobId}/rollback`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({}) })).status,
        200,
      );

      const beforeRb = (await apiJson(`/v1/migrations/jobs/${rbJobId}`, { headers: adminHeaders })).json.job;
      assert.equal(beforeRb.status, 'rolled_back');
      assert.equal(beforeRb.orphaned_associations_json.length, 1);

      const planRb = await apiJson(`/v1/migrations/jobs/${rbJobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ dedupe_strategy: 'fail' }),
      });
      assert.equal(planRb.status, 409, JSON.stringify(planRb.json));
      assert.equal(planRb.json.error.code, 'MIGRATION_JOB_LOCKED');

      const afterRb = (await apiJson(`/v1/migrations/jobs/${rbJobId}`, { headers: adminHeaders })).json.job;
      assert.deepEqual(afterRb.options_json, beforeRb.options_json);
      assert.deepEqual(afterRb.orphaned_associations_json, beforeRb.orphaned_associations_json);

      // 3) Failed job rejects BOTH /plan and /chunks with 409 MIGRATION_JOB_LOCKED
      const failedJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      await withOrgTx(appPool, ORG_ID, async (client) => {
        await client.query(`UPDATE public.crm_migration_jobs SET status = 'failed' WHERE id = $1::uuid`, [failedJobId]);
      });
      const planFailed = await apiJson(`/v1/migrations/jobs/${failedJobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(planFailed.status, 409, JSON.stringify(planFailed.json));
      assert.equal(planFailed.json.error.code, 'MIGRATION_JOB_LOCKED');

      const stageFailed = await stageChunk(failedJobId, 'company', 0, 'Record ID,Name,Domain\nb1_f1,Fail Co,b1-f1.example\n');
      assert.equal(stageFailed.status, 409, JSON.stringify(stageFailed.json));
      assert.equal(stageFailed.json.error.code, 'MIGRATION_JOB_LOCKED');
    });

    it('Fix-Round Blocker 2: rolling back an update job preserves earlier-job source identities, restores repointed identities, and deletes only newly introduced identities', async () => {
      // Seed a manually-created company (no prior crm_migration_source_identities row)
      const manualCo = (
        await apiJson('/v1/objects/company/records', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ name: 'Manual B2 Corp', domain_norm: 'manual-b2.example', industry: 'Seed' }),
        })
      ).json.record;
      assert.ok(manualCo.id);

      // Job 1 creates keyed Company 1 and Company RepointA
      const job1Id = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      const job1Csv = [
        'Record ID,Name,Domain,Industry',
        'b2_co_1,B2 Original Co,b2-co1.example,Fintech',
        'b2_repoint,B2 Repoint Old Co,b2-repoint-old.example,Energy',
      ].join('\n');
      assert.equal((await stageChunk(job1Id, 'company', 0, job1Csv)).status, 201);
      assert.equal(
        (await apiJson(`/v1/migrations/jobs/${job1Id}/commit`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({}) })).status,
        200,
      );

      let co1Id;
      let repointOldId;
      await withOrgRead(appPool, ORG_ID, async (client) => {
        const rows = (
          await client.query(
            `SELECT source_record_id, target_record_id, last_job_id
             FROM public.crm_migration_source_identities
             WHERE source_provider = 'hubspot' AND source_record_id IN ('b2_co_1', 'b2_repoint')
             ORDER BY source_record_id ASC`,
          )
        ).rows;
        assert.equal(rows.length, 2);
        assert.equal(rows[0].last_job_id, job1Id);
        assert.equal(rows[1].last_job_id, job1Id);
        co1Id = rows[0].target_record_id;
        repointOldId = rows[1].target_record_id;
      });

      // Archive repointOld so Job 2 creates a new company for 'b2_repoint' (repointing b2_repoint from repointOld -> repointNew)
      await withOrgTx(appPool, ORG_ID, async (client) => {
        await client.query(`UPDATE public.crm_companies SET archived_at = now() WHERE id = $1::uuid`, [repointOldId]);
      });

      // Job 2:
      // - Updates b2_co_1 (existing identity owned by Job 1 -> MUST NOT overwrite last_job_id or delete on rollback)
      // - Updates Manual B2 Corp by domain while introducing brand-new source ID b2_manual_new (MUST delete on rollback)
      // - Creates brand-new keyed company b2_brand_new (MUST delete on rollback)
      // - Creates new company for b2_repoint, repointing b2_repoint from (repointOldId, job1Id) -> (repointNewId, job2Id) (MUST restore on rollback)
      const job2Id = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      const job2Csv = [
        'Record ID,Name,Domain,Industry',
        'b2_co_1,B2 Original Co,b2-co1.example,Updated By Job2',
        'b2_manual_new,Manual B2 Corp,manual-b2.example,Updated Manual By Job2',
        'b2_brand_new,B2 Brand New Co,b2-brand-new.example,SaaS',
        'b2_repoint,B2 Repoint New Co,b2-repoint-new.example,Solar',
      ].join('\n');
      assert.equal((await stageChunk(job2Id, 'company', 0, job2Csv)).status, 201);
      assert.equal(
        (await apiJson(`/v1/migrations/jobs/${job2Id}/commit`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({}) })).status,
        200,
      );

      let repointNewId;
      await withOrgRead(appPool, ORG_ID, async (client) => {
        const rows = (
          await client.query(
            `SELECT source_record_id, target_record_id, last_job_id
             FROM public.crm_migration_source_identities
             WHERE source_provider = 'hubspot'
               AND source_record_id IN ('b2_co_1', 'b2_manual_new', 'b2_brand_new', 'b2_repoint')
             ORDER BY source_record_id ASC`,
          )
        ).rows;
        const bySrc = new Map(rows.map((r) => [r.source_record_id, r]));
        assert.equal(bySrc.get('b2_co_1')?.target_record_id, co1Id);
        assert.equal(bySrc.get('b2_co_1')?.last_job_id, job1Id, 'Updating same target MUST preserve Job 1 last_job_id');
        assert.equal(bySrc.get('b2_manual_new')?.target_record_id, manualCo.id);
        assert.equal(bySrc.get('b2_manual_new')?.last_job_id, job2Id);
        assert.equal(bySrc.get('b2_brand_new')?.last_job_id, job2Id);
        assert.equal(bySrc.get('b2_repoint')?.last_job_id, job2Id);
        assert.notEqual(bySrc.get('b2_repoint')?.target_record_id, repointOldId);
        repointNewId = bySrc.get('b2_repoint')?.target_record_id;
      });

      // Roll back Job 2
      const rb2 = await apiJson(`/v1/migrations/jobs/${job2Id}/rollback`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ reason: 'Verify source-identity rollback preservation and restoration' }),
      });
      assert.equal(rb2.status, 200, JSON.stringify(rb2.json));
      assert.equal(rb2.json.rollback.status, 'rolled_back');

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const rows = (
          await client.query(
            `SELECT source_record_id, target_record_id, last_job_id
             FROM public.crm_migration_source_identities
             WHERE source_provider = 'hubspot'
               AND source_record_id IN ('b2_co_1', 'b2_manual_new', 'b2_brand_new', 'b2_repoint')
             ORDER BY source_record_id ASC`,
          )
        ).rows;
        const bySrc = new Map(rows.map((r) => [r.source_record_id, r]));

        // 1) Job 1's identity row STILL EXISTS intact!
        assert.equal(bySrc.get('b2_co_1')?.target_record_id, co1Id, 'Job 1 source identity MUST survive Job 2 rollback');
        assert.equal(bySrc.get('b2_co_1')?.last_job_id, job1Id);

        // 2) Repointed identity row RESTORED to Job 1's prior mapping!
        assert.equal(
          bySrc.get('b2_repoint')?.target_record_id,
          repointOldId,
          'Repointed source identity MUST be restored to prior target_record_id on rollback',
        );
        assert.equal(
          bySrc.get('b2_repoint')?.last_job_id,
          job1Id,
          'Repointed source identity MUST restore prior last_job_id on rollback',
        );

        // 3) Rows newly introduced by Job 2 ARE DELETED!
        assert.equal(bySrc.has('b2_manual_new'), false, 'Identity newly added on updated record by Job 2 MUST be deleted');
        assert.equal(bySrc.has('b2_brand_new'), false, 'Identity on record created by Job 2 MUST be deleted');

        // Also confirm company field restoration and created company deletion
        const co1Row = (await client.query(`SELECT industry FROM public.crm_companies WHERE id = $1::uuid`, [co1Id])).rows[0];
        assert.equal(co1Row.industry, 'Fintech');
        const repointNewCount = (
          await client.query(`SELECT count(*)::int AS c FROM public.crm_companies WHERE id = $1::uuid`, [repointNewId])
        ).rows[0].c;
        assert.equal(repointNewCount, 0);
      });
    });

    it('Fix-Round Blocker 3: bounds long orphan reason/target_ref/source_external_id in /plan and summarizes 16+ modified email aliases with (+N more) in /rollback without ZodError', async () => {
      // 1) /plan with 300-char task summary + 180-char missing ref AND 290-char source_external_id + 280-char missing ref
      const longSummary = `Follow up on ${'X'.repeat(287)}`; // 300 chars
      const longMissingEmail = `${'a'.repeat(160)}@missing-domain.example`; // 183 chars
      const hugeExtId = `ext_${'E'.repeat(286)}`; // 290 chars
      const hugeMissingRef = `ref_${'R'.repeat(276)}`; // 280 chars

      const orphanJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      const longOrphanCsv = [
        'hs_task_id,hs_engagement_type,hs_task_subject,hs_timestamp,contact_email,contact_external_id',
        `b3_t1,TASK,${longSummary},2026-06-16T12:00:00Z,${longMissingEmail},`,
        `${hugeExtId},TASK,${longSummary},2026-06-16T12:00:00Z,,${hugeMissingRef}`,
      ].join('\n');
      assert.equal((await stageChunk(orphanJobId, 'activity', 0, longOrphanCsv)).status, 201);

      const planRes = await apiJson(`/v1/migrations/jobs/${orphanJobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(planRes.status, 200, JSON.stringify(planRes.json));
      const parsedPlan = migrationV2PlanResponseSchema.parse(planRes.json.plan);
      assert.equal(parsedPlan.orphaned_associations.length, 2);
      for (const orph of parsedPlan.orphaned_associations) {
        assert.ok(orph.reason.length >= 1 && orph.reason.length <= 500, `reason length ${orph.reason.length}`);
        assert.ok(orph.target_ref.length >= 1 && orph.target_ref.length <= 256, `target_ref length ${orph.target_ref.length}`);
        assert.ok(
          !orph.source_external_id || orph.source_external_id.length <= 256,
          `source_external_id length ${orph.source_external_id?.length}`,
        );
      }

      // 2) /rollback with 18 manually added email aliases (>700 chars if joined raw) MUST NOT throw ZodError
      const aliasJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      const peopleCsv = [
        'Record ID,First Name,Last Name,Email',
        'b3_person_1,Bulk,Aliases,b3-primary@aliases.example',
      ].join('\n');
      assert.equal((await stageChunk(aliasJobId, 'person', 0, peopleCsv)).status, 201);
      assert.equal(
        (await apiJson(`/v1/migrations/jobs/${aliasJobId}/commit`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({}) })).status,
        200,
      );

      let b3PersonId;
      await withOrgTx(appPool, ORG_ID, async (client) => {
        b3PersonId = (
          await client.query(`SELECT id FROM public.crm_people WHERE primary_email_norm = 'b3-primary@aliases.example'`)
        ).rows[0].id;
        const extraAliases = Array.from(
          { length: 18 },
          (_, idx) => `extra-alias-${String(idx + 1).padStart(2, '0')}@very-long-manual-domain.example`,
        );
        await client.query(
          `INSERT INTO public.crm_contact_email_identities (org_id, person_id, email_norm, is_primary, source)
           SELECT $1, $2::uuid, u.email_norm, false, 'manual_operator'
           FROM unnest($3::text[]) AS u(email_norm)`,
          [ORG_ID, b3PersonId, extraAliases],
        );
      });

      const rbDry = await apiJson(`/v1/migrations/jobs/${aliasJobId}/rollback`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ dry_run: true }),
      });
      assert.equal(rbDry.status, 200, JSON.stringify(rbDry.json));
      const parsedDry = migrationV2RollbackResponseSchema.parse(rbDry.json.rollback);
      assert.equal(parsedDry.conflicts.length, 1);
      assert.ok(parsedDry.conflicts[0].reason.length <= 500, `reason length ${parsedDry.conflicts[0].reason.length}`);
      assert.match(parsedDry.conflicts[0].reason, /\(\+\d+ more\)/);

      const rbSkip = await apiJson(`/v1/migrations/jobs/${aliasJobId}/rollback`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ skip_modified: true }),
      });
      assert.equal(rbSkip.status, 200, JSON.stringify(rbSkip.json));
      const parsedSkip = migrationV2RollbackResponseSchema.parse(rbSkip.json.rollback);
      assert.equal(parsedSkip.status, 'partially_rolled_back');
      assert.ok(parsedSkip.skipped_conflicts[0].reason.length <= 500);
      assert.match(parsedSkip.skipped_conflicts[0].reason, /\(\+\d+ more\)/);
    });

    it('Fix-Round Polish 1-4: detects email-identity source & microsecond edits, binds task/activity parent targetRecordId in plan_sha256, preserves committed-chunk orphans & purged timestamp on partial replan, restores earliest pre-job multi-chunk snapshot, and preserves modified task parents + secondary links under skip_modified', async () => {
      // --- Polish 1: detectModifiedEmailIdentitiesTx catches source mutation AND sub-millisecond updated_at mutation ---
      const p1JobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      assert.equal(
        (await stageChunk(p1JobId, 'person', 0, 'Record ID,First Name,Last Name,Email\np1_src_1,Pol,One,polish1@example.test\n')).status,
        201,
      );
      assert.equal(
        (await apiJson(`/v1/migrations/jobs/${p1JobId}/commit`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({}) })).status,
        200,
      );

      let p1PersonId;
      let p1OriginalSource;
      let p1OriginalUpdatedAt;
      await withOrgTx(appPool, ORG_ID, async (client) => {
        p1PersonId = (
          await client.query(`SELECT id FROM public.crm_people WHERE primary_email_norm = 'polish1@example.test'`)
        ).rows[0].id;
        const orig = (
          await client.query(
            `SELECT source, updated_at::text FROM public.crm_contact_email_identities
             WHERE person_id = $1::uuid AND email_norm = 'polish1@example.test'`,
            [p1PersonId],
          )
        ).rows[0];
        p1OriginalSource = orig.source;
        p1OriginalUpdatedAt = orig.updated_at;
        // Mutate ONLY `source` without changing `is_primary` or `updated_at`
        await client.query(
          `UPDATE public.crm_contact_email_identities
           SET source = 'operator_override'
           WHERE person_id = $1::uuid AND email_norm = 'polish1@example.test'`,
          [p1PersonId],
        );
      });

      const rbSrcConflict = await apiJson(`/v1/migrations/jobs/${p1JobId}/rollback`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(rbSrcConflict.status, 409, JSON.stringify(rbSrcConflict.json));
      assert.equal(rbSrcConflict.json.error.code, 'ROLLBACK_CONFLICT');
      assert.ok(
        rbSrcConflict.json.error.details.conflicts.some(
          (c) => c.record_id === p1PersonId && c.dependent_table === 'crm_contact_email_identities',
        ),
      );

      // Restore original `source` AND advance `updated_at` by ONLY +100 microseconds (same JS millisecond!)
      await withOrgTx(appPool, ORG_ID, async (client) => {
        await client.query(
          `UPDATE public.crm_contact_email_identities
           SET source = $2,
               updated_at = $3::timestamptz + interval '100 microseconds'
           WHERE person_id = $1::uuid AND email_norm = 'polish1@example.test'`,
          [p1PersonId, p1OriginalSource, p1OriginalUpdatedAt],
        );
      });
      const rbMicrosConflict = await apiJson(`/v1/migrations/jobs/${p1JobId}/rollback`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(rbMicrosConflict.status, 409, JSON.stringify(rbMicrosConflict.json));
      assert.equal(rbMicrosConflict.json.error.code, 'ROLLBACK_CONFLICT');

      // --- Polish 2: plan_sha256 detects intervening contact email reassignment to a different record ---
      const contactA = (
        await apiJson('/v1/objects/person/records', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ first_name: 'Contact', last_name: 'Alpha', primary_email_norm: 'reassign-p2@example.test' }),
        })
      ).json.record;
      const contactB = (
        await apiJson('/v1/objects/person/records', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ first_name: 'Contact', last_name: 'Beta', primary_email_norm: 'beta-p2@example.test' }),
        })
      ).json.record;

      const p2JobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      const p2TaskCsv = [
        'hs_task_id,hs_engagement_type,hs_task_subject,hs_timestamp,contact_email',
        'p2_task_1,TASK,Check reassigned target,2026-06-16T12:00:00Z,reassign-p2@example.test',
      ].join('\n');
      assert.equal((await stageChunk(p2JobId, 'activity', 0, p2TaskCsv)).status, 201);
      const p2Plan = await apiJson(`/v1/migrations/jobs/${p2JobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(p2Plan.status, 200);

      // Reassign reassign-p2@example.test from Contact A to Contact B
      await withOrgTx(appPool, ORG_ID, async (client) => {
        await client.query(
          `UPDATE public.crm_people SET primary_email_norm = 'old-alpha-p2@example.test' WHERE id = $1::uuid`,
          [contactA.id],
        );
        await client.query(
          `DELETE FROM public.crm_contact_email_identities WHERE person_id = $1::uuid AND email_norm = 'reassign-p2@example.test'`,
          [contactA.id],
        );
        await client.query(
          `INSERT INTO public.crm_contact_email_identities (org_id, person_id, email_norm, is_primary, source)
           VALUES ($1, $2::uuid, 'reassign-p2@example.test', false, 'crm')
           ON CONFLICT (org_id, person_id, email_norm) DO NOTHING`,
          [ORG_ID, contactB.id],
        );
      });

      const p2Commit = await apiJson(`/v1/migrations/jobs/${p2JobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: p2Plan.json.plan.plan_sha256 }),
      });
      assert.equal(p2Commit.status, 409, JSON.stringify(p2Commit.json));
      assert.equal(p2Commit.json.error.code, 'PLAN_HASH_MISMATCH');

      // --- Polish 3: Partial job replan preserves committed-chunk orphans AND staged_payloads_purged_at ---
      const p3JobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      const p3Chunk0 = [
        'hs_task_id,hs_engagement_type,hs_task_subject,hs_timestamp,contact_email',
        'p3_ch0_1,TASK,Chunk0 orphan,2026-06-16T12:00:00Z,missing-p3-ch0@example.test',
      ].join('\n');
      const p3Chunk1 = [
        'hs_task_id,hs_engagement_type,hs_task_subject,hs_timestamp,contact_email',
        'p3_ch1_1,TASK,Chunk1 orphan,2026-06-16T12:00:00Z,missing-p3-ch1@example.test',
      ].join('\n');
      assert.equal((await stageChunk(p3JobId, 'activity', 0, p3Chunk0, { row_start: 0, total_chunks: 2, expected_rows: 2 })).status, 201);
      assert.equal((await stageChunk(p3JobId, 'activity', 1, p3Chunk1, { row_start: 1, total_chunks: 2, expected_rows: 2 })).status, 201);

      const p3Commit0 = await apiJson(`/v1/migrations/jobs/${p3JobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ chunk_limit: 1 }),
      });
      assert.equal(p3Commit0.status, 200);
      assert.equal(p3Commit0.json.job.status, 'partial');

      // Stamp staged_payloads_purged_at on file_hashes_json to verify replan preserves it
      const syntheticPurgedAt = '2027-01-02T05:00:00.000Z';
      await withOrgTx(appPool, ORG_ID, async (client) => {
        await client.query(
          `UPDATE public.crm_migration_jobs
           SET file_hashes_json = jsonb_set(file_hashes_json, '{staged_payloads_purged_at}', to_jsonb($2::text), true)
           WHERE id = $1::uuid`,
          [p3JobId, syntheticPurgedAt],
        );
      });

      const p3Replan1 = await apiJson(`/v1/migrations/jobs/${p3JobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(p3Replan1.status, 200, JSON.stringify(p3Replan1.json));
      const p3JobAfterReplan1 = (await apiJson(`/v1/migrations/jobs/${p3JobId}`, { headers: adminHeaders })).json.job;
      assert.equal(p3JobAfterReplan1.status, 'partial');
      assert.equal(p3JobAfterReplan1.file_hashes_json.staged_payloads_purged_at, syntheticPurgedAt);
      const orphanRefs1 = p3JobAfterReplan1.orphaned_associations_json.map((o) => o.target_ref).sort();
      assert.deepEqual(orphanRefs1, ['missing-p3-ch0@example.test', 'missing-p3-ch1@example.test']);

      // Replanning a second time MUST NOT duplicate orphans!
      assert.equal(
        (await apiJson(`/v1/migrations/jobs/${p3JobId}/plan`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({}) })).status,
        200,
      );
      const p3JobAfterReplan2 = (await apiJson(`/v1/migrations/jobs/${p3JobId}`, { headers: adminHeaders })).json.job;
      assert.deepEqual(
        p3JobAfterReplan2.orphaned_associations_json.map((o) => o.target_ref).sort(),
        ['missing-p3-ch0@example.test', 'missing-p3-ch1@example.test'],
      );

      // --- Polish 4A: Multi-chunk updates to same record restore earliest pre-job snapshot cleanly ---
      const multiCo = (
        await apiJson('/v1/objects/company/records', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            name: 'Multi Chunk Corp',
            domain_norm: 'multi-chunk-p4.example',
            industry: 'Pre-Job Original Industry',
          }),
        })
      ).json.record;

      const p4MultiJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      const mcChunk0 = 'Record ID,Name,Domain,Industry\np4_mc_1,Multi Chunk Corp,multi-chunk-p4.example,Chunk Zero Industry\n';
      const mcChunk1 = 'Record ID,Name,Domain,Industry\np4_mc_1,Multi Chunk Corp,multi-chunk-p4.example,Chunk One Industry\n';
      assert.equal((await stageChunk(p4MultiJobId, 'company', 0, mcChunk0, { row_start: 0, total_chunks: 2, expected_rows: 2 })).status, 201);
      assert.equal((await stageChunk(p4MultiJobId, 'company', 1, mcChunk1, { row_start: 1, total_chunks: 2, expected_rows: 2 })).status, 201);

      // Commit chunks in TWO separate commits so two distinct crm_migration_job_items rows exist with different timestamps
      assert.equal(
        (await apiJson(`/v1/migrations/jobs/${p4MultiJobId}/commit`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ chunk_limit: 1 }) })).status,
        200,
      );
      assert.equal(
        (await apiJson(`/v1/migrations/jobs/${p4MultiJobId}/commit`, { method: 'POST', headers: adminHeaders, body: JSON.stringify({ chunk_limit: 1 }) })).status,
        200,
      );

      const rbMulti = await apiJson(`/v1/migrations/jobs/${p4MultiJobId}/rollback`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ reason: 'Restore earliest pre-job snapshot across multi-chunk update' }),
      });
      assert.equal(rbMulti.status, 200, JSON.stringify(rbMulti.json));
      assert.equal(rbMulti.json.rollback.status, 'rolled_back');
      assert.equal(rbMulti.json.rollback.reverted_updated, 1);

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const restored = (await client.query(`SELECT industry FROM public.crm_companies WHERE id = $1::uuid`, [multiCo.id])).rows[0];
        assert.equal(
          restored.industry,
          'Pre-Job Original Industry',
          'Multi-chunk rollback MUST restore earliest pre-job snapshot (not Chunk 0 intermediate state)',
        );
      });

      // --- Polish 4B: Transitive parent + secondary link preservation for kept modified task under skip_modified: true ---
      const p4TaskJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;

      const p4CoCsv = [
        'Record ID,Name,Domain',
        'p4_co_parent,Protected Task Parent Co,p4-parent-co.example',
        'p4_co_disposable,Disposable Task Test Co,p4-disposable-co.example',
      ].join('\n');
      const p4PeopleCsv = [
        'Record ID,First Name,Last Name,Email,Company Domain',
        'p4_p_parent,Pat,Parent,pat@p4-parent-co.example,p4-parent-co.example',
      ].join('\n');
      const p4DealsCsv = [
        'Record ID,Deal Name,Stage,Amount,Currency,Company Domain,Contact Email',
        'p4_d_parent,Protected Parent Deal,Proposal,50000,USD,p4-parent-co.example,pat@p4-parent-co.example',
      ].join('\n');
      const p4ActCsv = [
        'hs_task_id,hs_engagement_type,hs_task_subject,hs_timestamp,deal_external_id,company_domain',
        'p4_t_protected,TASK,Edited Protected Task,2026-06-16T14:00:00Z,p4_d_parent,p4-parent-co.example',
      ].join('\n');

      assert.equal((await stageChunk(p4TaskJobId, 'company', 0, p4CoCsv)).status, 201);
      assert.equal((await stageChunk(p4TaskJobId, 'person', 0, p4PeopleCsv)).status, 201);
      assert.equal((await stageChunk(p4TaskJobId, 'deal', 0, p4DealsCsv)).status, 201);
      assert.equal((await stageChunk(p4TaskJobId, 'activity', 0, p4ActCsv)).status, 201);

      const p4TaskCommit = await apiJson(`/v1/migrations/jobs/${p4TaskJobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(p4TaskCommit.status, 200, JSON.stringify(p4TaskCommit.json));

      // Operator edits the imported task post-commit (bumping crm_tasks.updated_at)
      let protectedTaskId;
      await withOrgTx(appPool, ORG_ID, async (client) => {
        const res = await client.query(
          `UPDATE public.crm_tasks
           SET title = 'Edited Protected Task (Operator Updated)',
               updated_at = updated_at + interval '5 seconds'
           WHERE title = 'Edited Protected Task'
           RETURNING id`,
        );
        assert.equal(res.rows.length, 1);
        protectedTaskId = res.rows[0].id;
      });

      const rbTaskSkip = await apiJson(`/v1/migrations/jobs/${p4TaskJobId}/rollback`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ skip_modified: true }),
      });
      assert.equal(rbTaskSkip.status, 200, JSON.stringify(rbTaskSkip.json));
      const parsedTaskSkip = migrationV2RollbackResponseSchema.parse(rbTaskSkip.json.rollback);
      assert.equal(parsedTaskSkip.status, 'partially_rolled_back');

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const taskCount = (
          await client.query(`SELECT count(*)::int AS c FROM public.crm_tasks WHERE id = $1::uuid`, [protectedTaskId])
        ).rows[0].c;
        assert.equal(taskCount, 1, 'Modified task MUST be preserved');

        const linkCount = (
          await client.query(
            `SELECT count(*)::int AS c FROM public.crm_record_links
             WHERE source_object_slug = 'task' AND source_record_id = $1::uuid`,
            [protectedTaskId],
          )
        ).rows[0].c;
        assert.equal(linkCount, 1, 'Secondary record_link owned by preserved task MUST be preserved');

        const dealCount = (
          await client.query(`SELECT count(*)::int AS c FROM public.crm_deals WHERE title = 'Protected Parent Deal'`)
        ).rows[0].c;
        assert.equal(dealCount, 1, 'Parent deal of preserved task MUST be preserved');

        const personCount = (
          await client.query(`SELECT count(*)::int AS c FROM public.crm_people WHERE primary_email_norm = 'pat@p4-parent-co.example'`)
        ).rows[0].c;
        assert.equal(personCount, 1, 'Parent contact of preserved deal MUST be preserved transitively');

        const parentCoCount = (
          await client.query(`SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm = 'p4-parent-co.example'`)
        ).rows[0].c;
        assert.equal(parentCoCount, 1, 'Parent company of preserved task/deal MUST be preserved transitively');

        const disposableCoCount = (
          await client.query(`SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm = 'p4-disposable-co.example'`)
        ).rows[0].c;
        assert.equal(disposableCoCount, 0, 'Unrelated disposable company MUST be rolled back cleanly');
      });
    });
  },
);
