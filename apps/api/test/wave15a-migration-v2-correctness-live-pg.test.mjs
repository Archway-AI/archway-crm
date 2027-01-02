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
          assert.equal(tk.due_at, null, 'due_at MUST remain NULL when CSV had only hs_timestamp');
          assert.equal(
            new Date(tk.occurred_at).toISOString(),
            '2026-06-16T15:45:00.000Z',
            'occurred_at MUST preserve exact 15:45:00.000Z time-of-day (not truncated to midnight)',
          );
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
        assert.equal(unkeyedRow[0].due_at, null);
        assert.equal(new Date(unkeyedRow[0].occurred_at).toISOString(), '2026-06-17T10:30:00.000Z');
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
  },
);
