import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES,
  MAX_MIGRATION_ACTIVITY_BODY_CHARS,
  MAX_MIGRATION_V2_CHUNK_CSV_BYTES,
  migrationV2CommitResponseSchema,
  migrationV2PlanResponseSchema,
  migrationV2ReconciliationSchema,
  migrationV2RollbackResponseSchema,
  parseStrictCsvMatrix,
  splitCsvIntoChunks,
} from '@archwayai/crm-contracts';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  createCrmPool,
  CrmRepository,
  withOrgRead,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const FIXTURES_DIR = path.join(REPO_ROOT, 'fixtures');

function makeDbUrl(baseUrl, dbName, creds) {
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  if (creds) {
    u.username = creds.user;
    u.password = creds.password;
  }
  return u.toString();
}

function csvCell(value) {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function makeRichBody(targetChars, tag) {
  const prefix = `<div data-tag="${tag}"><p>Multilingual: 日本語テスト / Überprüfung / Café résumé 🚀</p>\n<p>Quoted: "exact byte-for-byte preservation, with commas & line breaks"</p>\n`;
  const suffix = `\n<p>Closing signature [${tag}].</p></div>`;
  const block = '<p>Historical thread paragraph preserving HTML markup, UTF-8 characters, and embedded newlines.</p>\n';
  let out = prefix;
  while (out.length + block.length + suffix.length <= targetChars) {
    out += block;
  }
  const rem = targetChars - (out.length + suffix.length);
  if (rem > 0) {
    out += 'x'.repeat(rem);
  }
  out += suffix;
  assert.equal(out.length, targetChars);
  return out;
}

function makeSubject(targetChars, prefixLabel) {
  const base = `${prefixLabel} — Enterprise Architecture, Multi-Region PostgreSQL 18.7 Compliance & Annual Renewal Addendum `;
  const out = `${base}${'R'.repeat(Math.max(0, targetChars - base.length))}`.slice(0, targetChars);
  assert.equal(out.length, targetChars);
  return out;
}

describe(
  'Wave 16A Migration v2 Fidelity: P0-1 No Truncation, P0-2 Classification/Timestamps/Unkeyed Dedupe, P0-5 Pre-Commit Reconciliation, P1-2 Attio Native Lists, P1-4 Fixtures Corpus (live PG 18.7)',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const suffix = randomBytes(5).toString('hex');
    const dbName = `crm_w16a_${suffix}`;
    const appRole = `crm_app_w16a_${suffix}`;
    const appPassword = `w16a_pw_${randomBytes(16).toString('hex')}`;
    const ORG_ID = `org_w16a_${suffix}`;
    const HUMAN_TOKEN = 'wave16a_human_operator_token_32_bytes_ok';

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

    const stageCsvAutoChunked = async (jobId, entityType, csvText) => {
      const chunks = splitCsvIntoChunks(csvText, {
        maxRowsPerChunk: 500,
        maxBytesPerChunk: DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES,
      });
      const expectedRows = chunks.reduce((sum, c) => sum + c.rowCount, 0);
      for (const ch of chunks) {
        const bytes = new TextEncoder().encode(ch.csvText).byteLength;
        assert.ok(bytes < MAX_MIGRATION_V2_CHUNK_CSV_BYTES, `Chunk ${entityType}[${ch.chunkIndex}] exceeded 4 MiB`);
        const res = await apiJson(`/v1/migrations/jobs/${jobId}/chunks`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            entity_type: entityType,
            chunk_index: ch.chunkIndex,
            file_sha256: sha256Hex(ch.csvText),
            row_start: ch.rowStart,
            row_count: ch.rowCount,
            total_chunks: chunks.length,
            expected_rows: expectedRows,
            payload_csv: ch.csvText,
          }),
        });
        assert.equal(res.status, 201, `Failed staging ${entityType}[${ch.chunkIndex}]: ${JSON.stringify(res.json)}`);
      }
      return { chunks, expectedRows };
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
        replySigningSecret: 'wave16a_reply_signing_secret_32_bytes_ok',
        portalSigningSecret: 'wave16a_portal_signing_secret_32_bytes_ok',
        webhookMasterSecret: 'wave16a_webhook_master_secret_32_bytes_ok',
        vaultMasterKey: 'wave16a_vault_master_key_32_bytes_ok_1234',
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

    it('P0-1: imports and reads back exact 17,000-char, 100,000-char, and 1,000,000-char bodies + 360-char subjects across HubSpot, Attio, Folk, and Apollo presets with 0 truncation, and quarantines >1 MiB bodies with clean=false', async () => {
      const personRes = await apiJson('/v1/objects/person/records', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          first_name: 'Fidelity',
          last_name: 'Contact',
          primary_email_norm: 'fidelity@wave16a.example',
        }),
      });
      assert.equal(personRes.status, 201);
      const personId = personRes.json.record.id;

      const presets = ['hubspot', 'attio', 'folk', 'apollo'];
      for (const preset of presets) {
        const b17 = makeRichBody(17_000, `${preset}_17k`);
        const b100 = makeRichBody(100_000, `${preset}_100k`);
        const b1m = makeRichBody(1_000_000, `${preset}_1m`);
        const subj360 = makeSubject(360, `Subject-${preset}`);

        const csv = [
          'external_id,type,subject,body_text,occurred_at,contact_email',
          [`${preset}_17k`, 'Email', subj360, b17, '2026-04-01T10:00:00Z', 'fidelity@wave16a.example'].map(csvCell).join(','),
          [`${preset}_100k`, 'Email', subj360, b100, '2026-04-02T10:00:00Z', 'fidelity@wave16a.example'].map(csvCell).join(','),
          [`${preset}_1m`, 'Email', subj360, b1m, '2026-04-03T10:00:00Z', 'fidelity@wave16a.example'].map(csvCell).join(','),
        ].join('\n');

        const jobId = (
          await apiJson('/v1/migrations/jobs', {
            method: 'POST',
            headers: adminHeaders,
            body: JSON.stringify({ source: preset, options: { date_format: 'iso' } }),
          })
        ).json.job.id;

        await stageCsvAutoChunked(jobId, 'activity', csv);

        const planRes = await apiJson(`/v1/migrations/jobs/${jobId}/plan`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({}),
        });
        assert.equal(planRes.status, 200, JSON.stringify(planRes.json));
        const plan = migrationV2PlanResponseSchema.parse(planRes.json.plan);
        assert.equal(plan.would_create.activity, 3);
        assert.equal(plan.content_fidelity?.content_preserved, true);
        assert.equal(plan.content_fidelity?.max_stored_body_length, 1_000_000);

        const commitRes = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ expected_plan_sha256: plan.plan_sha256 }),
        });
        assert.equal(commitRes.status, 200, JSON.stringify(commitRes.json));
        const committed = migrationV2CommitResponseSchema.parse({
          job: commitRes.json.job,
          reconciliation: commitRes.json.reconciliation,
          committed_chunks: commitRes.json.committed_chunks,
          remaining_chunks: commitRes.json.remaining_chunks,
        });
        assert.equal(committed.reconciliation.clean, true);
        assert.equal(committed.reconciliation.content_fidelity?.content_preserved, true);
        assert.equal(committed.reconciliation.content_fidelity?.preserved_rows, 3);
        assert.equal(committed.reconciliation.content_fidelity?.max_stored_body_length, 1_000_000);

        // Read back directly from live PostgreSQL 18.7 and assert exact byte-for-byte equality!
        await withOrgRead(appPool, ORG_ID, async (client) => {
          const rows = (
            await client.query(
              `SELECT source_external_id, kind, summary, body_text
               FROM public.crm_activities
               WHERE record_id = $1::uuid AND source_vendor = $2
               ORDER BY occurred_at ASC`,
              [personId, preset],
            )
          ).rows;
          assert.equal(rows.length, 3);
          const byExt = new Map(rows.map((r) => [r.source_external_id, r]));

          for (const [extId, expectedBody] of [
            [`${preset}_17k`, b17],
            [`${preset}_100k`, b100],
            [`${preset}_1m`, b1m],
          ]) {
            const row = byExt.get(extId);
            assert.ok(row, `Missing activity ${extId}`);
            assert.equal(row.kind, 'email');
            assert.equal(row.summary.length, 360, `${extId}: subject length mismatch`);
            assert.equal(row.summary, subj360, `${extId}: subject content mismatch`);
            assert.equal(row.body_text.length, expectedBody.length, `${extId}: body length mismatch`);
            assert.equal(row.body_text, expectedBody, `${extId}: body content mismatch`);
            assert.equal(
              Buffer.byteLength(row.body_text, 'utf8'),
              Buffer.byteLength(expectedBody, 'utf8'),
              `${extId}: UTF-8 byte length mismatch`,
            );
          }
        });

        // Also read back via live HTTP API (/360 record timeline) and verify zero HTTP-layer truncation on the 1 MB email!
        const ctx360 = await apiJson(`/v1/objects/person/records/${personId}/360`, { headers: adminHeaders });
        assert.equal(ctx360.status, 200);
        const apiAct1m = (ctx360.json.activities ?? []).find(
          (a) => a.summary === subj360 && typeof a.body_text === 'string' && a.body_text.length === 1_000_000,
        );
        assert.ok(apiAct1m, `${preset}: expected 1,000,000-char email in GET /360 response`);
        assert.equal(apiAct1m.body_text, b1m, `${preset}: GET /360 1M body mismatch`);
      }

      // Over-limit body (> 1,048,576 chars) MUST be explicitly quarantined with reason_code=content_exceeds_limit & clean=false
      const overLimitBody = 'Q'.repeat(MAX_MIGRATION_ACTIVITY_BODY_CHARS + 1);
      const overCsv = [
        'external_id,type,subject,body_text,occurred_at,contact_email',
        ['over_limit_1', 'Email', 'Too Big Body', overLimitBody, '2026-04-04T10:00:00Z', 'fidelity@wave16a.example']
          .map(csvCell)
          .join(','),
      ].join('\n');
      const overJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot', options: { date_format: 'iso' } }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(overJobId, 'activity', overCsv);
      const overPlan = (
        await apiJson(`/v1/migrations/jobs/${overJobId}/plan`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({}),
        })
      ).json.plan;
      assert.equal(overPlan.totals_by_entity.activity.rejected, 1);
      assert.equal(overPlan.content_fidelity?.content_preserved, false);
      assert.equal(overPlan.content_fidelity?.rejected_over_limit_rows, 1);

      const overCommit = await apiJson(`/v1/migrations/jobs/${overJobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: overPlan.plan_sha256 }),
      });
      assert.equal(overCommit.status, 200);
      assert.equal(overCommit.json.reconciliation.clean, false);
      assert.equal(overCommit.json.reconciliation.totals_by_entity.activity.rejected, 1);
      assert.equal(overCommit.json.reconciliation.content_fidelity?.content_preserved, false);

      const overRec = await apiJson(`/v1/migrations/jobs/${overJobId}/reconciliation`, { headers: adminHeaders });
      assert.equal(overRec.status, 200);
      assert.equal(overRec.json.reconciliation.items[0]?.reason_code, 'content_exceeds_limit');
      assert.equal(overRec.json.reconciliation.items[0]?.action, 'rejected');
    });

    it('P0-2: classifies all 9 Astra 6.3 Round 12 activity/task cases, quarantines malformed timestamps without fabricating now(), and deduplicates unkeyed activities across skip/update/fail', async () => {
      const personRes = await apiJson('/v1/objects/person/records', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          first_name: 'Classifier',
          last_name: 'Contact',
          primary_email_norm: 'classifier@wave16a.example',
        }),
      });
      assert.equal(personRes.status, 201);
      const personId = personRes.json.record.id;

      // 1. All 9 classification cases + malformed timestamps + blank timestamp
      const classifyCsv = [
        'hs_object_id,hs_timestamp,hs_email_text,hs_call_body,hs_call_duration,hs_meeting_body,hs_task_subject,hs_task_body,hs_task_status,Type,Channel,Summary,Body,contact_email',
        'c1,2026-03-01T10:00:00Z,Email body via hs_email_text,,,,,,,,,,,classifier@wave16a.example',
        'c2,2026-03-01T11:00:00Z,,Call body via hs_call_body,420,,,,,,,,,classifier@wave16a.example',
        'c3,2026-03-01T12:00:00Z,,,,Meeting body via hs_meeting_body,,,,,,,,classifier@wave16a.example',
        'c4,2026-03-01T13:00:00Z,,,,,Open HS Task,Task desc open,NOT_STARTED,,,,,classifier@wave16a.example',
        'c5,2026-03-01T14:00:00Z,,,,,Completed HS Task,Task desc done,COMPLETED,,,,,classifier@wave16a.example',
        'c6,2026-03-01T15:00:00Z,,,,,,,,Call,Sales,Sales channel call,Call details,classifier@wave16a.example',
        'c7,2026-03-01T16:00:00Z,,,,,,,,Email,Sales,Sales channel email,Email details,classifier@wave16a.example',
        'c8,2026-03-01T17:00:00Z,,,,,,,,Meeting,Sales,Sales channel meeting,Meeting details,classifier@wave16a.example',
        'c9,2026-03-01T18:00:00Z,,,,,,,,Task,Sales,Sales channel task,Task details,classifier@wave16a.example',
        'c_bad_ts_1,not-a-date,,,,,,,,Call,Sales,Malformed ts 1,Must quarantine,classifier@wave16a.example',
        'c_bad_ts_2,2026-99-99,,,,,,,,Email,Sales,Malformed ts 2,Must quarantine,classifier@wave16a.example',
        'c_bad_ts_3,yesterday-ish,,,,,,,,Note,Sales,Malformed ts 3,Must quarantine,classifier@wave16a.example',
        'c_blank_ts,,,,,,,,,Note,Sales,Legitimate blank ts,Allowed blank date,classifier@wave16a.example',
      ].join('\n');

      const job1 = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot', options: { date_format: 'iso' } }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(job1, 'activity', classifyCsv);
      const plan1 = (
        await apiJson(`/v1/migrations/jobs/${job1}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
      ).json.plan;
      assert.equal(plan1.would_create.activity, 7, '6 classified activities + 1 blank-ts note');
      assert.equal(plan1.would_create.task, 3, 'NOT_STARTED + COMPLETED + Type=Task');
      assert.equal(plan1.totals_by_entity.activity.rejected, 3, '3 malformed timestamps quarantined');

      const commit1 = await apiJson(`/v1/migrations/jobs/${job1}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: plan1.plan_sha256 }),
      });
      assert.equal(commit1.status, 200, JSON.stringify(commit1.json));
      assert.equal(commit1.json.reconciliation.clean, false);
      assert.equal(commit1.json.reconciliation.totals_by_entity.activity.rejected, 3);

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const acts = (
          await client.query(
            `SELECT source_external_id, kind, summary FROM public.crm_activities WHERE record_id = $1::uuid`,
            [personId],
          )
        ).rows;
        const actKindByExt = new Map(acts.map((r) => [r.source_external_id, r.kind]));
        assert.equal(actKindByExt.get('c1'), 'email');
        assert.equal(actKindByExt.get('c2'), 'call');
        assert.equal(actKindByExt.get('c3'), 'meeting');
        assert.equal(actKindByExt.get('c6'), 'call');
        assert.equal(actKindByExt.get('c7'), 'email');
        assert.equal(actKindByExt.get('c8'), 'meeting');
        assert.equal(actKindByExt.get('c_blank_ts'), 'note');
        assert.equal(actKindByExt.has('c_bad_ts_1'), false);
        assert.equal(actKindByExt.has('c_bad_ts_2'), false);
        assert.equal(actKindByExt.has('c_bad_ts_3'), false);
        assert.equal(actKindByExt.has('c5'), false, 'COMPLETED HubSpot task MUST NOT land in crm_activities as a note');

        const tasks = (
          await client.query(`SELECT title, status FROM public.crm_tasks WHERE record_id = $1::uuid`, [personId])
        ).rows;
        const taskStatusByTitle = new Map(tasks.map((r) => [r.title, r.status]));
        assert.equal(taskStatusByTitle.get('Open HS Task'), 'open');
        assert.equal(taskStatusByTitle.get('Completed HS Task'), 'completed');
        assert.equal(taskStatusByTitle.get('Sales channel task'), 'open');
      });

      const rec1 = (await apiJson(`/v1/migrations/jobs/${job1}/reconciliation`, { headers: adminHeaders })).json
        .reconciliation;
      const badTsItems = rec1.items.filter((i) => i.reason_code === 'invalid_timestamp');
      assert.equal(badTsItems.length, 3);

      // 2. Unkeyed activity deterministic deduplication across Plan + Commit (update, skip, fail)
      const unkeyedCsv = [
        'Type,Channel,Summary,Body,occurred_at,contact_email',
        'Call,Sales,Unkeyed Discovery Call,Discussed Q3 migration timeline.,2026-05-01T14:00:00Z,classifier@wave16a.example',
        'Email,Sales,Unkeyed Proposal Email,Attached pricing matrix.,2026-05-02T15:00:00Z,classifier@wave16a.example',
        'Note,Sales,Unkeyed Dateless Note,Logged quick call note without date.,,classifier@wave16a.example',
        // Intentional within-batch duplicate of row 1
        'Call,Sales,Unkeyed Discovery Call,Discussed Q3 migration timeline.,2026-05-01T14:00:00Z,classifier@wave16a.example',
      ].join('\n');

      const uJob1 = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'folk', options: { date_format: 'iso', dedupe_strategy: 'update' } }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(uJob1, 'activity', unkeyedCsv);
      const uPlan1 = (
        await apiJson(`/v1/migrations/jobs/${uJob1}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
      ).json.plan;
      assert.equal(uPlan1.would_create.activity, 3);
      assert.equal(uPlan1.totals_by_entity.activity.skipped, 1, 'In-batch unkeyed duplicate skipped in Plan');
      const uCommit1 = await apiJson(`/v1/migrations/jobs/${uJob1}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: uPlan1.plan_sha256 }),
      });
      assert.equal(uCommit1.status, 200);
      assert.equal(uCommit1.json.reconciliation.totals_by_entity.activity.created, 3);
      assert.equal(uCommit1.json.reconciliation.totals_by_entity.activity.skipped, 1);

      // Re-import exact same unkeyed CSV under 'update' and 'skip' -> 0 duplicates!
      for (const strategy of ['update', 'skip']) {
        const uJobRe = (
          await apiJson('/v1/migrations/jobs', {
            method: 'POST',
            headers: adminHeaders,
            body: JSON.stringify({ source: 'folk', options: { date_format: 'iso', dedupe_strategy: strategy } }),
          })
        ).json.job.id;
        await stageCsvAutoChunked(uJobRe, 'activity', unkeyedCsv);
        const uPlanRe = (
          await apiJson(`/v1/migrations/jobs/${uJobRe}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
        ).json.plan;
        assert.equal(uPlanRe.would_create.activity, 0, `${strategy}: Plan must predict 0 new unkeyed activities`);
        assert.equal(uPlanRe.totals_by_entity.activity.skipped, 4, `${strategy}: Plan must skip all 4 rows`);
        const uCommitRe = await apiJson(`/v1/migrations/jobs/${uJobRe}/commit`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ expected_plan_sha256: uPlanRe.plan_sha256 }),
        });
        assert.equal(uCommitRe.status, 200);
        assert.equal(uCommitRe.json.reconciliation.totals_by_entity.activity.created, 0);
        assert.equal(uCommitRe.json.reconciliation.totals_by_entity.activity.skipped, 4);
      }

      // Re-import exact same unkeyed CSV under 'fail' -> Plan has blocking conflicts AND Commit fails 409 DEDUPE_CONFLICT!
      const uJobFail = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'folk', options: { date_format: 'iso', dedupe_strategy: 'fail' } }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(uJobFail, 'activity', unkeyedCsv);
      const uPlanFail = (
        await apiJson(`/v1/migrations/jobs/${uJobFail}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
      ).json.plan;
      assert.equal(uPlanFail.has_blocking_conflicts, true);
      assert.equal(uPlanFail.dedupe_conflicts.length, 3);
      assert.ok(uPlanFail.dedupe_conflicts.every((c) => c.entity_type === 'activity'));
      const uCommitFail = await apiJson(`/v1/migrations/jobs/${uJobFail}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: uPlanFail.plan_sha256 }),
      });
      assert.equal(uCommitFail.status, 409);
      assert.equal(uCommitFail.json.error.code, 'DEDUPE_CONFLICT');

      // Confirm exact count in PG = 3 folk unkeyed activities (0 duplicates!)
      await withOrgRead(appPool, ORG_ID, async (client) => {
        const cnt = (
          await client.query(
            `SELECT count(*)::int AS c FROM public.crm_activities WHERE record_id = $1::uuid AND source_vendor = 'folk'`,
            [personId],
          )
        ).rows[0].c;
        assert.equal(cnt, 3);
      });
    });

    it('P0-5: persists and serves complete per-row pre-commit reconciliation JSON + CSV, invalidates on chunk change, merges committed+pending on partial commit, and completes post-commit', async () => {
      // Seed an existing company so we verify action=updated + match_reason + changed_fields + record_id
      const existingCoRes = await apiJson('/v1/objects/company/records', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          name: 'Preflight Existing Co',
          domain_norm: 'preflight-existing.example',
          industry: 'Old Industry',
        }),
      });
      assert.equal(existingCoRes.status, 201);
      const existingCoId = existingCoRes.json.record.id;

      const jobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot', options: { date_format: 'iso', dedupe_strategy: 'update' } }),
        })
      ).json.job.id;

      const coChunk0 = [
        'Record ID,Name,Domain,Industry',
        'pf_co_1,Preflight Existing Co,preflight-existing.example,Updated Industry',
        'pf_co_2,Preflight Brand New Co,preflight-new.example,SaaS',
      ].join('\n');
      const peChunk0 = [
        'Record ID,First Name,Last Name,Email,Opted out of email',
        'pf_pe_1,OptOut,User,optout-pf@preflight-new.example,true',
      ].join('\n');

      await apiJson(`/v1/migrations/jobs/${jobId}/chunks`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          entity_type: 'company',
          chunk_index: 0,
          file_sha256: sha256Hex(coChunk0),
          row_start: 0,
          row_count: 2,
          payload_csv: coChunk0,
        }),
      });
      await apiJson(`/v1/migrations/jobs/${jobId}/chunks`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          entity_type: 'person',
          chunk_index: 0,
          file_sha256: sha256Hex(peChunk0),
          row_start: 0,
          row_count: 1,
          payload_csv: peChunk0,
        }),
      });

      const planRes = await apiJson(`/v1/migrations/jobs/${jobId}/plan`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(planRes.status, 200);
      const planSha1 = planRes.json.plan.plan_sha256;

      // 1. BEFORE COMMIT: GET /reconciliation JSON + CSV MUST return ALL 3 planned rows with non-zero source_rows!
      const preJsonRes = await apiJson(`/v1/migrations/jobs/${jobId}/reconciliation`, { headers: adminHeaders });
      assert.equal(preJsonRes.status, 200);
      const preRec = migrationV2ReconciliationSchema.parse(preJsonRes.json.reconciliation);
      assert.equal(preRec.status, 'planning');
      assert.equal(preRec.plan_sha256, planSha1);
      assert.equal(preRec.totals_by_entity.company.source_rows, 2);
      assert.equal(preRec.totals_by_entity.person.source_rows, 1);
      assert.equal(preRec.items?.length, 3);
      assert.ok(preRec.items?.every((r) => r.commit_status === 'pending'));

      const updRow = preRec.items?.find((r) => r.source_external_id === 'pf_co_1');
      assert.equal(updRow?.action, 'updated');
      assert.equal(updRow?.record_id, existingCoId);
      assert.equal(updRow?.match_reason, 'domain');
      assert.ok(updRow?.changed_fields?.includes('industry'), `Expected industry in changed_fields: ${JSON.stringify(updRow)}`);

      const createRow = preRec.items?.find((r) => r.source_external_id === 'pf_co_2');
      assert.equal(createRow?.action, 'created');
      assert.equal(createRow?.match_reason, 'new_record');

      const personRow = preRec.items?.find((r) => r.source_external_id === 'pf_pe_1');
      assert.equal(personRow?.action, 'created');
      assert.equal(personRow?.consent_effect, 'withdrawn_suppressed');

      const preCsvRes = await apiJson(`/v1/migrations/jobs/${jobId}/reconciliation?format=csv`, {
        headers: adminHeaders,
      });
      assert.equal(preCsvRes.status, 200);
      const preCsvLines = preCsvRes.text.trimEnd().split('\n');
      assert.equal(preCsvLines.length, 4, `Expected header + 3 pre-commit rows:\n${preCsvRes.text}`);

      // 2. Uploading a new chunk MUST invalidate stale pre-commit planned rows until re-planned
      const peChunk1 = [
        'Record ID,First Name,Last Name,Email,Opted out of email',
        'pf_pe_2,Second,User,second-pf@preflight-new.example,false',
      ].join('\n');
      await apiJson(`/v1/migrations/jobs/${jobId}/chunks`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          entity_type: 'person',
          chunk_index: 1,
          file_sha256: sha256Hex(peChunk1),
          row_start: 1,
          row_count: 1,
          payload_csv: peChunk1,
        }),
      });
      const invalidatedRec = (
        await apiJson(`/v1/migrations/jobs/${jobId}/reconciliation`, { headers: adminHeaders })
      ).json.reconciliation;
      assert.equal(invalidatedRec.plan_sha256, null);
      assert.equal(invalidatedRec.items.length, 0);

      // Re-plan refreshes planned rows to all 4 rows with new plan_sha256
      const plan2 = (
        await apiJson(`/v1/migrations/jobs/${jobId}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
      ).json.plan;
      assert.notEqual(plan2.plan_sha256, planSha1);
      const refreshedRec = (
        await apiJson(`/v1/migrations/jobs/${jobId}/reconciliation`, { headers: adminHeaders })
      ).json.reconciliation;
      assert.equal(refreshedRec.plan_sha256, plan2.plan_sha256);
      assert.equal(refreshedRec.items.length, 4);

      // 3. PARTIAL COMMIT (chunk_limit: 1 commits company[0]; person[0] and person[1] remain staged)
      const partialRes = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ chunk_limit: 1, expected_plan_sha256: plan2.plan_sha256 }),
      });
      assert.equal(partialRes.status, 200);
      assert.equal(partialRes.json.job.status, 'partial');
      assert.equal(partialRes.json.remaining_chunks, 2);

      const partialRecRes = await apiJson(`/v1/migrations/jobs/${jobId}/reconciliation`, { headers: adminHeaders });
      const partialRec = migrationV2ReconciliationSchema.parse(partialRecRes.json.reconciliation);
      const committedRows = partialRec.items?.filter((r) => r.commit_status === 'committed') ?? [];
      const pendingRows = partialRec.items?.filter((r) => r.commit_status === 'pending') ?? [];
      assert.equal(committedRows.length, 2, '2 committed company rows');
      assert.equal(pendingRows.length, 2, '2 remaining pending person rows');

      const partialCsvRes = await apiJson(`/v1/migrations/jobs/${jobId}/reconciliation?format=csv`, {
        headers: adminHeaders,
      });
      assert.equal(partialCsvRes.text.trimEnd().split('\n').length, 5, 'Header + 2 committed + 2 pending rows');

      // 4. FULL COMMIT remaining chunks -> all 4 rows committed
      const finalCommit = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(finalCommit.status, 200);
      assert.equal(finalCommit.json.job.status, 'completed');

      const postRec = migrationV2ReconciliationSchema.parse(
        (await apiJson(`/v1/migrations/jobs/${jobId}/reconciliation`, { headers: adminHeaders })).json.reconciliation,
      );
      assert.equal(postRec.items?.length, 4);
      assert.ok(postRec.items?.every((r) => r.commit_status === 'committed'));
      assert.equal(postRec.balanced, true);
      assert.equal(postRec.clean, true);
    });

    it('P1-2: imports native Attio list exports without manual mapping, preserves Entry ID, updates existing list-entry attributes under update/skip/fail, and restores prior attributes on rollback', async () => {
      // Seed Attio people and companies
      const seedJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'attio' }),
        })
      ).json.job.id;

      const attioPeopleCsv = [
        'Record ID,Name,Email addresses,Job title',
        'attio_rec_p1,Alice Attio,"alice.attio@example.test, alice.alt@example.test",VP Sales',
        'attio_rec_p2,Bob Attio,"bob.primary@example.test; bob.secondary@example.test",Head of Ops',
      ].join('\n');
      const attioCompaniesCsv = [
        'Record ID,Name,Domains,Industry',
        'attio_rec_c1,Attio Target Corp,"attio-target.example, attio-target.io",Software',
      ].join('\n');
      await stageCsvAutoChunked(seedJobId, 'company', attioCompaniesCsv);
      await stageCsvAutoChunked(seedJobId, 'person', attioPeopleCsv);
      const seedPlan = (
        await apiJson(`/v1/migrations/jobs/${seedJobId}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
      ).json.plan;
      assert.equal(
        (
          await apiJson(`/v1/migrations/jobs/${seedJobId}/commit`, {
            method: 'POST',
            headers: adminHeaders,
            body: JSON.stringify({ expected_plan_sha256: seedPlan.plan_sha256 }),
          })
        ).status,
        200,
      );

      // 1. Native Attio list export (Entry ID, Record ID, Name, Email addresses, Status, Priority) — NO list_name column!
      // Row 1 matches by Record ID, Row 2 matches by fallback plural Email addresses (unknown Record ID)
      const listCsvV1 = [
        'Entry ID,Record ID,Name,Email addresses,Status,Priority',
        'attio_entry_1,attio_rec_p1,Alice Attio,"alice.attio@example.test, alice.alt@example.test",Qualified,High',
        'attio_entry_2,,Bob Attio,"unmatched@example.test; bob.secondary@example.test",Prospect,Medium',
      ].join('\n');

      const listJob1 = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            source: 'attio',
            options: { list_filename: 'lists-pipeline.csv' },
          }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(listJob1, 'list', listCsvV1);
      const listPlan1 = (
        await apiJson(`/v1/migrations/jobs/${listJob1}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
      ).json.plan;
      assert.equal(listPlan1.lists_to_create, 1, 'Name column MUST NOT create per-person lists');
      assert.equal(listPlan1.list_entries_to_create, 2);

      const listCommit1 = await apiJson(`/v1/migrations/jobs/${listJob1}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: listPlan1.plan_sha256 }),
      });
      assert.equal(listCommit1.status, 200, JSON.stringify(listCommit1.json));
      assert.equal(listCommit1.json.reconciliation.totals_by_entity.list.created, 1);
      assert.equal(listCommit1.json.reconciliation.totals_by_entity.list_entry.created, 2);
      assert.equal(listCommit1.json.reconciliation.clean, true);

      // Verify exact list name ('Lists Pipeline'), preserved Entry ID, and entry_values_json
      await withOrgRead(appPool, ORG_ID, async (client) => {
        const lists = (
          await client.query(`SELECT id, slug, name, target_object_slug FROM public.crm_lists WHERE slug = 'lists_pipeline'`)
        ).rows;
        assert.equal(lists.length, 1);
        assert.equal(lists[0].name, 'Lists Pipeline');
        assert.equal(lists[0].target_object_slug, 'person');

        const entries = (
          await client.query(
            `SELECT entry_values_json FROM public.crm_list_entries WHERE list_id = $1::uuid ORDER BY entry_values_json->>'source_entry_id' ASC`,
            [lists[0].id],
          )
        ).rows;
        assert.equal(entries.length, 2);
        assert.equal(entries[0].entry_values_json.source_entry_id, 'attio_entry_1');
        assert.equal(entries[0].entry_values_json.status, 'Qualified');
        assert.equal(entries[0].entry_values_json.priority, 'High');
        assert.equal(entries[0].entry_values_json.name, undefined, 'Record display Name must not pollute entry_values_json');
        assert.equal(entries[1].entry_values_json.source_entry_id, 'attio_entry_2');
        assert.equal(entries[1].entry_values_json.status, 'Prospect');
      });

      // Also verify native Attio company list export with Domains fallback + target_list_name
      const coListCsv = [
        'Entry ID,Record ID,Name,Domains,Tier',
        'attio_co_ent_1,,Attio Target Corp,"attio-target.example, attio-target.io",Enterprise',
      ].join('\n');
      const coListJob = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'attio', options: { target_list_name: 'Strategic Accounts' } }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(coListJob, 'list', coListCsv);
      const coListPlan = (
        await apiJson(`/v1/migrations/jobs/${coListJob}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
      ).json.plan;
      assert.equal(coListPlan.lists_to_create, 1);
      assert.equal(coListPlan.list_entries_to_create, 1);
      const coListCommit = await apiJson(`/v1/migrations/jobs/${coListJob}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: coListPlan.plan_sha256 }),
      });
      assert.equal(coListCommit.status, 200);
      assert.equal(coListCommit.json.reconciliation.totals_by_entity.list_entry.created, 1);

      // 2. Identical re-import -> unchanged (0 updates, 0 creates)
      const listJobIdentical = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            source: 'attio',
            options: { list_filename: 'lists-pipeline.csv', dedupe_strategy: 'update' },
          }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(listJobIdentical, 'list', listCsvV1);
      const idPlan = (
        await apiJson(`/v1/migrations/jobs/${listJobIdentical}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
      ).json.plan;
      assert.equal(idPlan.would_create.list_entry, 0);
      assert.equal(idPlan.would_update.list_entry, 0);
      assert.equal(idPlan.totals_by_entity.list_entry.unchanged, 2);
      const idCommit = await apiJson(`/v1/migrations/jobs/${listJobIdentical}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: idPlan.plan_sha256 }),
      });
      assert.equal(idCommit.status, 200);
      assert.equal(idCommit.json.reconciliation.totals_by_entity.list_entry.unchanged, 2);
      assert.equal(idCommit.json.reconciliation.totals_by_entity.list_entry.updated, 0);

      // 3. Changed attributes (Status & Priority updated) -> test skip, fail, update + rollback!
      const listCsvV2 = [
        'Entry ID,Record ID,Name,Email addresses,Status,Priority',
        'attio_entry_1,attio_rec_p1,Alice Attio,"alice.attio@example.test, alice.alt@example.test",Negotiation,Urgent',
        'attio_entry_2,,Bob Attio,"bob.secondary@example.test",Qualified,High',
      ].join('\n');

      // 3a. dedupe_strategy: 'skip' -> records skipped, DB unchanged
      const skipJob = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'attio', options: { list_filename: 'lists-pipeline.csv', dedupe_strategy: 'skip' } }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(skipJob, 'list', listCsvV2);
      const skipPlan = (
        await apiJson(`/v1/migrations/jobs/${skipJob}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
      ).json.plan;
      assert.equal(skipPlan.totals_by_entity.list_entry.skipped, 2);
      const skipCommit = await apiJson(`/v1/migrations/jobs/${skipJob}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: skipPlan.plan_sha256 }),
      });
      assert.equal(skipCommit.status, 200);
      assert.equal(skipCommit.json.reconciliation.totals_by_entity.list_entry.skipped, 2);

      // 3b. dedupe_strategy: 'fail' -> Plan has blocking conflicts AND Commit fails 409 DEDUPE_CONFLICT
      const failJob = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'attio', options: { list_filename: 'lists-pipeline.csv', dedupe_strategy: 'fail' } }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(failJob, 'list', listCsvV2);
      const failPlan = (
        await apiJson(`/v1/migrations/jobs/${failJob}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
      ).json.plan;
      assert.equal(failPlan.has_blocking_conflicts, true);
      assert.equal(failPlan.dedupe_conflicts.length, 2);
      assert.ok(failPlan.dedupe_conflicts.every((c) => c.entity_type === 'list_entry'));
      const failCommit = await apiJson(`/v1/migrations/jobs/${failJob}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: failPlan.plan_sha256 }),
      });
      assert.equal(failCommit.status, 409);
      assert.equal(failCommit.json.error.code, 'DEDUPE_CONFLICT');

      // 3c. dedupe_strategy: 'update' -> updates entry_values_json, records action=updated + before_snapshot_json, and rolls back cleanly!
      const updJob = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'attio', options: { list_filename: 'lists-pipeline.csv', dedupe_strategy: 'update' } }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(updJob, 'list', listCsvV2);
      const updPlan = (
        await apiJson(`/v1/migrations/jobs/${updJob}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
      ).json.plan;
      assert.equal(updPlan.would_update.list_entry, 2);
      assert.equal(updPlan.totals_by_entity.list_entry.updated, 2);

      // Verify pre-commit reconciliation lists changed_fields = ['status', 'priority']!
      const updPreRec = (
        await apiJson(`/v1/migrations/jobs/${updJob}/reconciliation`, { headers: adminHeaders })
      ).json.reconciliation;
      assert.equal(updPreRec.items.length, 2);
      assert.ok(updPreRec.items.every((r) => r.action === 'updated' && r.changed_fields.includes('status') && r.changed_fields.includes('priority')));

      const updCommit = await apiJson(`/v1/migrations/jobs/${updJob}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: updPlan.plan_sha256 }),
      });
      assert.equal(updCommit.status, 200);
      assert.equal(updCommit.json.reconciliation.totals_by_entity.list_entry.updated, 2);
      assert.equal(updCommit.json.reconciliation.clean, true);

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const entries = (
          await client.query(
            `SELECT e.entry_values_json
             FROM public.crm_list_entries e
             JOIN public.crm_lists l ON l.id = e.list_id
             WHERE l.slug = 'lists_pipeline'
             ORDER BY e.entry_values_json->>'source_entry_id' ASC`,
          )
        ).rows;
        assert.equal(entries[0].entry_values_json.status, 'Negotiation');
        assert.equal(entries[0].entry_values_json.priority, 'Urgent');
        assert.equal(entries[1].entry_values_json.status, 'Qualified');
        assert.equal(entries[1].entry_values_json.priority, 'High');
      });

      // Rollback the list-entry update job -> MUST restore prior entry_values_json cleanly!
      const rbRes = await apiJson(`/v1/migrations/jobs/${updJob}/rollback`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ reason: 'Restore Attio list attributes' }),
      });
      assert.equal(rbRes.status, 200, JSON.stringify(rbRes.json));
      const rb = migrationV2RollbackResponseSchema.parse(rbRes.json.rollback);
      assert.equal(rb.status, 'rolled_back');
      assert.equal(rb.reverted_updated, 2);
      assert.equal(rb.reverted_by_entity.list_entry, 2);

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const entries = (
          await client.query(
            `SELECT e.entry_values_json
             FROM public.crm_list_entries e
             JOIN public.crm_lists l ON l.id = e.list_id
             WHERE l.slug = 'lists_pipeline'
             ORDER BY e.entry_values_json->>'source_entry_id' ASC`,
          )
        ).rows;
        assert.equal(entries[0].entry_values_json.status, 'Qualified');
        assert.equal(entries[0].entry_values_json.priority, 'High');
        assert.equal(entries[1].entry_values_json.status, 'Prospect');
        assert.equal(entries[1].entry_values_json.priority, 'Medium');
      });
    });

    it('P1-4: executes real Migration v2 pipeline against EVERY fixture in fixtures/ (HubSpot, Attio, Folk, Apollo), proving exact counts, fidelity, classifications, re-import idempotency, pre-commit reconciliation, and clean rollback', async () => {
      // --- 1. HubSpot full multi-entity fixture suite (companies, contacts, deals, activities + tasks) ---
      const hsCompanies = readFileSync(path.join(FIXTURES_DIR, 'hubspot', 'companies.csv'), 'utf8');
      const hsContacts = readFileSync(path.join(FIXTURES_DIR, 'hubspot', 'contacts.csv'), 'utf8');
      const hsDeals = readFileSync(path.join(FIXTURES_DIR, 'hubspot', 'deals.csv'), 'utf8');
      const hsActivities = readFileSync(path.join(FIXTURES_DIR, 'hubspot', 'activities.csv'), 'utf8');
      const hsTasks = readFileSync(path.join(FIXTURES_DIR, 'hubspot', 'tasks.csv'), 'utf8');
      const attioCompanies = readFileSync(path.join(FIXTURES_DIR, 'attio', 'companies.csv'), 'utf8');
      const attioPeople = readFileSync(path.join(FIXTURES_DIR, 'attio', 'people.csv'), 'utf8');
      const attioListsPipeline = readFileSync(path.join(FIXTURES_DIR, 'attio', 'lists-pipeline.csv'), 'utf8');
      const folkContacts = readFileSync(path.join(FIXTURES_DIR, 'folk', 'contacts-multi-group.csv'), 'utf8');
      const apolloAccounts = readFileSync(path.join(FIXTURES_DIR, 'apollo', 'accounts.csv'), 'utf8');
      const apolloContacts = readFileSync(path.join(FIXTURES_DIR, 'apollo', 'contacts.csv'), 'utf8');

      const hsJob1 = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            source: 'hubspot',
            options: {
              date_format: 'iso',
              owner_map: { hs_owner_alice: 'alice_ae', hs_owner_bob: 'bob_ae' },
            },
          }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(hsJob1, 'company', hsCompanies);
      await stageCsvAutoChunked(hsJob1, 'person', hsContacts);
      await stageCsvAutoChunked(hsJob1, 'deal', hsDeals);
      await stageCsvAutoChunked(hsJob1, 'activity', hsActivities);

      const hsPlan1 = (
        await apiJson(`/v1/migrations/jobs/${hsJob1}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
      ).json.plan;
      assert.equal(hsPlan1.would_create.company, 3);
      assert.equal(hsPlan1.would_create.person, 3);
      assert.equal(hsPlan1.would_create.deal, 2);
      assert.equal(hsPlan1.would_create.activity, 6);
      assert.equal(hsPlan1.would_create.task, 1);
      assert.equal(hsPlan1.totals_by_entity.activity.rejected, 1, 'Row 8 invalid timestamp quarantined');

      // Pre-commit reconciliation JSON + CSV must account for all 16 source rows (3+3+2+8)
      const hsPreRec = migrationV2ReconciliationSchema.parse(
        (await apiJson(`/v1/migrations/jobs/${hsJob1}/reconciliation`, { headers: adminHeaders })).json.reconciliation,
      );
      assert.equal(hsPreRec.items?.length, 16);
      const hsPreCsv = await apiJson(`/v1/migrations/jobs/${hsJob1}/reconciliation?format=csv`, { headers: adminHeaders });
      assert.equal(hsPreCsv.text.trimEnd().split('\n').length, 17, 'Header + 16 planned rows');

      const hsCommit1 = await apiJson(`/v1/migrations/jobs/${hsJob1}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: hsPlan1.plan_sha256 }),
      });
      assert.equal(hsCommit1.status, 200, JSON.stringify(hsCommit1.json));
      assert.equal(hsCommit1.json.reconciliation.totals_by_entity.activity.created, 6);
      assert.equal(hsCommit1.json.reconciliation.totals_by_entity.task.created, 1);
      assert.equal(hsCommit1.json.reconciliation.totals_by_entity.activity.rejected, 1);
      assert.equal(hsCommit1.json.reconciliation.clean, false, 'Quarantined invalid timestamp prevents clean verdict');

      // Import HubSpot tasks.csv (NOT_STARTED + COMPLETED)
      const hsTasksJob = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot', options: { date_format: 'iso' } }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(hsTasksJob, 'activity', hsTasks);
      const hsTasksPlan = (
        await apiJson(`/v1/migrations/jobs/${hsTasksJob}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
      ).json.plan;
      assert.equal(hsTasksPlan.would_create.task, 2);
      assert.equal(hsTasksPlan.would_create.activity, 0);
      const hsTasksCommit = await apiJson(`/v1/migrations/jobs/${hsTasksJob}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: hsTasksPlan.plan_sha256 }),
      });
      assert.equal(hsTasksCommit.status, 200);
      assert.equal(hsTasksCommit.json.reconciliation.clean, true);

      // Verify live PG content fidelity (exact 17,500-char body & 360-char subject), classifications, and task statuses
      const parsedFixtureMatrix = parseStrictCsvMatrix(hsActivities).rows;
      const expectedFixtureSubject = parsedFixtureMatrix[1].cells[2];
      const expectedFixtureBody = parsedFixtureMatrix[1].cells[3];
      assert.equal(expectedFixtureSubject.length, 360);
      assert.equal(expectedFixtureBody.length, 17_500);

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const longAct = (
          await client.query(
            `SELECT kind, summary, body_text FROM public.crm_activities WHERE source_vendor = 'hubspot' AND source_external_id = 'hs_act_101'`,
          )
        ).rows[0];
        assert.equal(longAct.kind, 'email');
        assert.equal(longAct.summary, expectedFixtureSubject);
        assert.equal(longAct.body_text, expectedFixtureBody);

        const completedTask = (
          await client.query(`SELECT title, status FROM public.crm_tasks WHERE title = 'Verify EUR invoicing entity'`)
        ).rows[0];
        assert.equal(completedTask?.status, 'completed');
        const openTask = (
          await client.query(`SELECT title, status FROM public.crm_tasks WHERE title = 'Send signed SOC2 addendum'`)
        ).rows[0];
        assert.equal(openTask?.status, 'open');

        const suppressed = (
          await client.query(
            `SELECT status FROM public.crm_email_suppressions WHERE email_norm = 'priya.natarajan@veridian-cloud.example'`,
          )
        ).rows[0];
        assert.equal(suppressed?.status, 'suppressed');
      });

      // Re-import HubSpot fixtures -> 0 duplicate records created (including unkeyed activities!)
      const hsJob2 = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            source: 'hubspot',
            options: {
              date_format: 'iso',
              owner_map: { hs_owner_alice: 'alice_ae', hs_owner_bob: 'bob_ae' },
            },
          }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(hsJob2, 'company', hsCompanies);
      await stageCsvAutoChunked(hsJob2, 'person', hsContacts);
      await stageCsvAutoChunked(hsJob2, 'deal', hsDeals);
      await stageCsvAutoChunked(hsJob2, 'activity', hsActivities);
      const hsPlan2 = (
        await apiJson(`/v1/migrations/jobs/${hsJob2}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
      ).json.plan;
      assert.equal(hsPlan2.would_create.company, 0);
      assert.equal(hsPlan2.would_create.person, 0);
      assert.equal(hsPlan2.would_create.deal, 0);
      assert.equal(hsPlan2.would_create.activity, 0, 'Unkeyed + keyed HubSpot activities MUST produce 0 duplicates on re-import');
      assert.equal(hsPlan2.would_create.task, 0);
      const hsCommit2 = await apiJson(`/v1/migrations/jobs/${hsJob2}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: hsPlan2.plan_sha256 }),
      });
      assert.equal(hsCommit2.status, 200);
      assert.equal(hsCommit2.json.reconciliation.totals_by_entity.activity.created, 0);
      assert.equal(hsCommit2.json.reconciliation.totals_by_entity.task.created, 0);

      // --- 2. Attio fixtures (companies, people, native lists-pipeline.csv) ---
      const attioJob = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'attio', options: { list_filename: 'lists-pipeline.csv', target_list_name: 'Attio Fixture Pipeline' } }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(attioJob, 'company', attioCompanies);
      await stageCsvAutoChunked(attioJob, 'person', attioPeople);
      await stageCsvAutoChunked(attioJob, 'list', attioListsPipeline);
      const attioPlan = (
        await apiJson(`/v1/migrations/jobs/${attioJob}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
      ).json.plan;
      assert.equal(attioPlan.would_create.company, 2);
      assert.equal(attioPlan.would_create.person, 2);
      assert.equal(attioPlan.lists_to_create, 1);
      assert.equal(attioPlan.list_entries_to_create, 2);
      const attioCommit = await apiJson(`/v1/migrations/jobs/${attioJob}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: attioPlan.plan_sha256 }),
      });
      assert.equal(attioCommit.status, 200);
      assert.equal(attioCommit.json.reconciliation.clean, true);

      // --- 3. Folk fixture (contacts-multi-group.csv) ---
      const folkJob = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'folk' }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(folkJob, 'person', folkContacts);
      const folkPlan = (
        await apiJson(`/v1/migrations/jobs/${folkJob}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
      ).json.plan;
      assert.equal(folkPlan.would_create.person, 3);
      assert.equal(folkPlan.lists_to_create, 3, 'VIP Founders, Q2 Design Partners, Investors');
      assert.equal(folkPlan.list_entries_to_create, 5);
      const folkCommit = await apiJson(`/v1/migrations/jobs/${folkJob}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: folkPlan.plan_sha256 }),
      });
      assert.equal(folkCommit.status, 200);
      assert.equal(folkCommit.json.reconciliation.clean, true);

      // --- 4. Apollo fixtures (accounts.csv + contacts.csv with bounced suppression) ---
      const apolloJob = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'apollo' }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(apolloJob, 'company', apolloAccounts);
      await stageCsvAutoChunked(apolloJob, 'person', apolloContacts);
      const apolloPlan = (
        await apiJson(`/v1/migrations/jobs/${apolloJob}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
      ).json.plan;
      assert.equal(apolloPlan.would_create.company, 2);
      assert.equal(apolloPlan.would_create.person, 3);
      assert.equal(apolloPlan.suppressed_contacts, 1);
      const apolloCommit = await apiJson(`/v1/migrations/jobs/${apolloJob}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: apolloPlan.plan_sha256 }),
      });
      assert.equal(apolloCommit.status, 200);
      assert.equal(apolloCommit.json.reconciliation.clean, true);

      // --- 5. Clean rollback of all fixture jobs (reverse order, preserving durable suppressions!) ---
      for (const jid of [apolloJob, folkJob, attioJob, hsTasksJob, hsJob1]) {
        const rbRes = await apiJson(`/v1/migrations/jobs/${jid}/rollback`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ reason: 'Wave 16A fixture clean rollback proof' }),
        });
        assert.equal(rbRes.status, 200, `Rollback failed for job ${jid}: ${JSON.stringify(rbRes.json)}`);
        assert.equal(rbRes.json.rollback.status, 'rolled_back');
        assert.ok(rbRes.json.rollback.preserved_suppressions_count >= 2, 'Durable suppressions MUST survive rollback');
      }

      // Verify fixture records cleanly removed while durable email suppressions remain intact!
      await withOrgRead(appPool, ORG_ID, async (client) => {
        const remainingHsCo = (
          await client.query(`SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm = 'northstar-robotics.example' AND archived_at IS NULL`)
        ).rows[0].c;
        assert.equal(remainingHsCo, 0);
        const remainingFolk = (
          await client.query(`SELECT count(*)::int AS c FROM public.crm_people WHERE primary_email_norm = 'camille.laurent@atelier-lumiere.example' AND archived_at IS NULL`)
        ).rows[0].c;
        assert.equal(remainingFolk, 0);
        const supps = (
          await client.query(
            `SELECT email_norm FROM public.crm_email_suppressions WHERE status = 'suppressed' AND email_norm IN ('priya.natarajan@veridian-cloud.example', 'liam.bouchard@redwood-freight.example')`,
          )
        ).rows;
        assert.equal(supps.length, 2, 'Both HubSpot opted-out and Apollo bounced suppressions MUST survive rollback');
      });
    });

    it('P0-5 regression: partial job replan updates reconciliation.plan_sha256 for commit, staging a new chunk clears plan_sha256 and refreshes unconfirmed_chunks, and planned created activity/task/list_entry + duplicate_in_batch rows emit record_id=null', async () => {
      // --- Part A: Partial commit -> replan -> commit({ expected_plan_sha256: reconciliation.plan_sha256 })
      //             AND partial commit -> stage new chunk -> reconciliation.plan_sha256 === null + refreshed chunk counters ---
      const partialJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'hubspot', options: { date_format: 'iso', dedupe_strategy: 'update' } }),
        })
      ).json.job.id;

      const coCsv0 = [
        'Record ID,Name,Domain',
        'p05_reg_co_1,Partial Replan Co,partial-replan.example',
      ].join('\n');
      const peCsv0 = [
        'Record ID,First Name,Last Name,Email',
        'p05_reg_pe_1,ChunkZero,Person,chunk0@partial-replan.example',
      ].join('\n');
      const peCsv1 = [
        'Record ID,First Name,Last Name,Email',
        'p05_reg_pe_2,ChunkOne,Person,chunk1@partial-replan.example',
      ].join('\n');
      const peCsv2 = [
        'Record ID,First Name,Last Name,Email',
        'p05_reg_pe_3,ChunkTwo,Person,chunk2@partial-replan.example',
      ].join('\n');

      for (const [entityType, chunkIndex, rowStart, csv] of [
        ['company', 0, 0, coCsv0],
        ['person', 0, 0, peCsv0],
        ['person', 1, 1, peCsv1],
      ]) {
        const st = await apiJson(`/v1/migrations/jobs/${partialJobId}/chunks`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            entity_type: entityType,
            chunk_index: chunkIndex,
            file_sha256: sha256Hex(csv),
            row_start: rowStart,
            row_count: 1,
            payload_csv: csv,
          }),
        });
        assert.equal(st.status, 201, JSON.stringify(st.json));
      }

      const initialPlan = (
        await apiJson(`/v1/migrations/jobs/${partialJobId}/plan`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({}),
        })
      ).json.plan;
      assert.ok(initialPlan.plan_sha256);

      // Partial commit chunk 0 (company[0]) -> person[0] and person[1] remain staged
      const partialCommit1 = await apiJson(`/v1/migrations/jobs/${partialJobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ chunk_limit: 1, expected_plan_sha256: initialPlan.plan_sha256 }),
      });
      assert.equal(partialCommit1.status, 200, JSON.stringify(partialCommit1.json));
      assert.equal(partialCommit1.json.job.status, 'partial');
      assert.equal(partialCommit1.json.remaining_chunks, 2);

      // Re-plan chunk 1 & 2 (person[0], person[1]) while job is partial
      const replan1 = (
        await apiJson(`/v1/migrations/jobs/${partialJobId}/plan`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({}),
        })
      ).json.plan;
      assert.notEqual(replan1.plan_sha256, initialPlan.plan_sha256);

      const recAfterReplan = migrationV2ReconciliationSchema.parse(
        (await apiJson(`/v1/migrations/jobs/${partialJobId}/reconciliation`, { headers: adminHeaders })).json
          .reconciliation,
      );
      assert.equal(recAfterReplan.plan_sha256, replan1.plan_sha256, 'GET /reconciliation MUST return fresh replan plan_sha256');
      assert.equal(recAfterReplan.unconfirmed_chunks, 2);
      assert.equal(recAfterReplan.remaining_chunks, 2);

      // Commit 1 more chunk using reconciliation.plan_sha256 directly -> MUST succeed (not 409 PLAN_HASH_MISMATCH)
      const partialCommit2 = await apiJson(`/v1/migrations/jobs/${partialJobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ chunk_limit: 1, expected_plan_sha256: recAfterReplan.plan_sha256 }),
      });
      assert.equal(partialCommit2.status, 200, JSON.stringify(partialCommit2.json));
      assert.equal(partialCommit2.json.job.status, 'partial');
      assert.equal(partialCommit2.json.remaining_chunks, 1);

      // Stage brand-new chunk person[2] while partial -> MUST clear reconciliation.plan_sha256 to null and update unconfirmed_chunks to 2!
      const stageNewChunk = await apiJson(`/v1/migrations/jobs/${partialJobId}/chunks`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          entity_type: 'person',
          chunk_index: 2,
          file_sha256: sha256Hex(peCsv2),
          row_start: 2,
          row_count: 1,
          payload_csv: peCsv2,
        }),
      });
      assert.equal(stageNewChunk.status, 201, JSON.stringify(stageNewChunk.json));

      const recAfterNewChunk = migrationV2ReconciliationSchema.parse(
        (await apiJson(`/v1/migrations/jobs/${partialJobId}/reconciliation`, { headers: adminHeaders })).json
          .reconciliation,
      );
      assert.equal(recAfterNewChunk.plan_sha256, null, 'Staging a new chunk on a partial job MUST clear plan_sha256 to null');
      assert.equal(recAfterNewChunk.unconfirmed_chunks, 2, 'unconfirmed_chunks MUST reflect newly staged chunk');
      assert.equal(recAfterNewChunk.remaining_chunks, 2, 'remaining_chunks MUST reflect newly staged chunk');
      assert.equal(
        recAfterNewChunk.items?.filter((i) => i.commit_status === 'pending').length ?? 0,
        0,
        'Stale pending planned rows MUST be cleared until re-planned',
      );

      // Re-plan again -> reconciliation.plan_sha256 matches new plan and final commit succeeds with it
      const replan2 = (
        await apiJson(`/v1/migrations/jobs/${partialJobId}/plan`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({}),
        })
      ).json.plan;
      const recAfterReplan2 = migrationV2ReconciliationSchema.parse(
        (await apiJson(`/v1/migrations/jobs/${partialJobId}/reconciliation`, { headers: adminHeaders })).json
          .reconciliation,
      );
      assert.equal(recAfterReplan2.plan_sha256, replan2.plan_sha256);
      assert.equal(recAfterReplan2.unconfirmed_chunks, 2);
      assert.equal(recAfterReplan2.remaining_chunks, 2);

      const finalPartialCommit = await apiJson(`/v1/migrations/jobs/${partialJobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: recAfterReplan2.plan_sha256 }),
      });
      assert.equal(finalPartialCommit.status, 200, JSON.stringify(finalPartialCommit.json));
      assert.equal(finalPartialCommit.json.job.status, 'completed');
      assert.equal(finalPartialCommit.json.reconciliation.unconfirmed_chunks, 0);
      assert.equal(finalPartialCommit.json.reconciliation.remaining_chunks, 0);
      assert.equal(finalPartialCommit.json.reconciliation.plan_sha256, replan2.plan_sha256);

      // --- Part B: Planned created activity, task, and list_entry rows MUST emit record_id === null (not parent UUID!),
      //             AND duplicate_in_batch for list_entry MUST emit record_id === null in both pre-commit & post-commit ---
      const parentPersonRes = await apiJson('/v1/objects/person/records', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          first_name: 'Parent',
          last_name: 'RecordLeakCheck',
          primary_email_norm: 'parent-leak-check@wave16a.example',
        }),
      });
      assert.equal(parentPersonRes.status, 201);
      const parentPersonId = parentPersonRes.json.record.id;

      const leakCheckJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({
            source: 'attio',
            options: { date_format: 'iso', target_list_name: 'Leak Check List' },
          }),
        })
      ).json.job.id;

      const actTaskCsv = [
        'external_id,type,subject,body_text,occurred_at,contact_email',
        'leak_act_1,Email,New Planned Activity,Activity body,2026-06-01T10:00:00Z,parent-leak-check@wave16a.example',
        'leak_task_1,Task,New Planned Task,Task body,2026-06-02T10:00:00Z,parent-leak-check@wave16a.example',
      ].join('\n');
      const listDupCsv = [
        'Entry ID,Name,Email addresses,Status',
        'leak_entry_1,Parent RecordLeakCheck,parent-leak-check@wave16a.example,Active',
        'leak_entry_dup,Parent RecordLeakCheck,parent-leak-check@wave16a.example,Active',
      ].join('\n');

      await stageCsvAutoChunked(leakCheckJobId, 'activity', actTaskCsv);
      await stageCsvAutoChunked(leakCheckJobId, 'list', listDupCsv);

      const leakPlan = (
        await apiJson(`/v1/migrations/jobs/${leakCheckJobId}/plan`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({}),
        })
      ).json.plan;
      assert.equal(leakPlan.would_create.activity, 1);
      assert.equal(leakPlan.would_create.task, 1);
      assert.equal(leakPlan.would_create.list_entry, 1);

      const leakPreRec = migrationV2ReconciliationSchema.parse(
        (await apiJson(`/v1/migrations/jobs/${leakCheckJobId}/reconciliation`, { headers: adminHeaders })).json
          .reconciliation,
      );
      const plannedAct = leakPreRec.items?.find((r) => r.entity_type === 'activity' && r.action === 'created');
      const plannedTask = leakPreRec.items?.find((r) => r.entity_type === 'task' && r.action === 'created');
      const plannedListEntry = leakPreRec.items?.find((r) => r.entity_type === 'list_entry' && r.action === 'created');
      const plannedListDup = leakPreRec.items?.find(
        (r) => r.entity_type === 'list_entry' && r.reason_code === 'duplicate_in_batch',
      );
      assert.ok(plannedAct, 'Expected planned created activity item');
      assert.ok(plannedTask, 'Expected planned created task item');
      assert.ok(plannedListEntry, 'Expected planned created list_entry item');
      assert.ok(plannedListDup, 'Expected planned duplicate_in_batch list_entry item');

      assert.equal(plannedAct.record_id, null, `Planned created activity leaked parent UUID ${parentPersonId}`);
      assert.equal(plannedTask.record_id, null, `Planned created task leaked parent UUID ${parentPersonId}`);
      assert.equal(plannedListEntry.record_id, null, `Planned created list_entry leaked parent UUID ${parentPersonId}`);
      assert.equal(plannedListDup.record_id, null, `Planned duplicate_in_batch list_entry leaked parent UUID ${parentPersonId}`);

      // Commit with expected_plan_sha256 MUST still succeed (target_record_id binding intact!)
      const leakCommit = await apiJson(`/v1/migrations/jobs/${leakCheckJobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: leakPlan.plan_sha256 }),
      });
      assert.equal(leakCommit.status, 200, JSON.stringify(leakCommit.json));

      const leakPostRec = migrationV2ReconciliationSchema.parse(
        (await apiJson(`/v1/migrations/jobs/${leakCheckJobId}/reconciliation`, { headers: adminHeaders })).json
          .reconciliation,
      );
      const committedListDup = leakPostRec.items?.find(
        (r) => r.entity_type === 'list_entry' && r.reason_code === 'duplicate_in_batch',
      );
      assert.ok(committedListDup, 'Expected committed duplicate_in_batch list_entry item');
      assert.equal(committedListDup.record_id, null, 'Committed duplicate_in_batch list_entry MUST have record_id=null');
    });

    it('P1-2 regression: migrateStandaloneListsTx orphans Attio list entries whose source-identity target person, company, or deal is archived instead of linking archived records', async () => {
      // 1. Seed an Attio company, person, and deal via Migration v2 commit so crm_migration_source_identities holds durable mappings
      const seedJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ source: 'attio', options: { date_format: 'iso' } }),
        })
      ).json.job.id;

      await stageCsvAutoChunked(
        seedJobId,
        'company',
        ['Record ID,Name,Domains', 'attio_arch_co_1,Archived Attio Corp,archived-attio.example'].join('\n'),
      );
      await stageCsvAutoChunked(
        seedJobId,
        'person',
        ['Record ID,Name,Email addresses', 'attio_arch_pe_1,Archived Person,archived-attio-p@archived-attio.example'].join('\n'),
      );
      await stageCsvAutoChunked(
        seedJobId,
        'deal',
        ['Record ID,Name,Stage,Value,Company Domain', 'attio_arch_dl_1,Archived Deal,Qualification,25000,archived-attio.example'].join('\n'),
      );

      const seedPlan = (
        await apiJson(`/v1/migrations/jobs/${seedJobId}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
      ).json.plan;
      const seedCommit = await apiJson(`/v1/migrations/jobs/${seedJobId}/commit`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ expected_plan_sha256: seedPlan.plan_sha256 }),
      });
      assert.equal(seedCommit.status, 200, JSON.stringify(seedCommit.json));

      // Fetch created UUIDs and archive all three via real DELETE endpoints
      let personId;
      let companyId;
      let dealId;
      await withOrgRead(appPool, ORG_ID, async (client) => {
        personId = (
          await client.query(`SELECT id FROM public.crm_people WHERE primary_email_norm = 'archived-attio-p@archived-attio.example'`)
        ).rows[0]?.id;
        companyId = (
          await client.query(`SELECT id FROM public.crm_companies WHERE domain_norm = 'archived-attio.example'`)
        ).rows[0]?.id;
        dealId = (
          await client.query(`SELECT id FROM public.crm_deals WHERE title = 'Archived Deal'`)
        ).rows[0]?.id;
      });
      assert.ok(personId && companyId && dealId, 'Expected seeded Attio person, company, and deal');

      for (const [slug, id] of [
        ['deal', dealId],
        ['person', personId],
        ['company', companyId],
      ]) {
        const delRes = await apiJson(`/v1/objects/${slug}/records/${id}`, {
          method: 'DELETE',
          headers: adminHeaders,
        });
        assert.equal(delRes.status, 200, `Failed archiving ${slug} ${id}: ${JSON.stringify(delRes.json)}`);
      }

      // 2. Import Attio list exports targeting each archived person, company, and deal by Record ID
      for (const [label, targetObject, recordExtId, listName] of [
        ['archived person', 'person', 'attio_arch_pe_1', 'Archived Person List'],
        ['archived company', 'company', 'attio_arch_co_1', 'Archived Company List'],
        ['archived deal', 'deal', 'attio_arch_dl_1', 'Archived Deal List'],
      ]) {
        const listCsv = [
          'Entry ID,Record ID,target_object,Status',
          `attio_arch_ent_${targetObject},${recordExtId},${targetObject},Active`,
        ].join('\n');

        const archListJob = (
          await apiJson('/v1/migrations/jobs', {
            method: 'POST',
            headers: adminHeaders,
            body: JSON.stringify({ source: 'attio', options: { target_list_name: listName } }),
          })
        ).json.job.id;
        await stageCsvAutoChunked(archListJob, 'list', listCsv);

        const archPlan = (
          await apiJson(`/v1/migrations/jobs/${archListJob}/plan`, { method: 'POST', headers: adminHeaders, body: '{}' })
        ).json.plan;
        assert.equal(archPlan.would_create.list_entry, 0, `${label}: archived record MUST NOT schedule a list entry`);
        assert.equal(archPlan.totals_by_entity.list_entry.orphaned, 1, `${label}: archived record MUST be orphaned in Plan`);

        const archCommit = await apiJson(`/v1/migrations/jobs/${archListJob}/commit`, {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ expected_plan_sha256: archPlan.plan_sha256 }),
        });
        assert.equal(archCommit.status, 200, JSON.stringify(archCommit.json));
        assert.equal(archCommit.json.reconciliation.totals_by_entity.list_entry.created, 0, `${label}: 0 list entries created`);
        assert.equal(archCommit.json.reconciliation.totals_by_entity.list_entry.orphaned, 1, `${label}: 1 list entry orphaned`);
        assert.equal(archCommit.json.reconciliation.clean, false, `${label}: orphaned entry prevents clean verdict`);
      }

      // 3. Confirm zero crm_list_entries rows point at any of the archived UUIDs in live PG!
      await withOrgRead(appPool, ORG_ID, async (client) => {
        const cnt = (
          await client.query(
            `SELECT count(*)::int AS c FROM public.crm_list_entries WHERE record_id = ANY($1::uuid[])`,
            [[personId, companyId, dealId]],
          )
        ).rows[0].c;
        assert.equal(cnt, 0, 'Archived Attio records MUST NEVER receive new list entries');
      });
    });
  },
);
