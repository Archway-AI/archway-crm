import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES,
  MAX_MIGRATION_V2_CHUNK_CSV_BYTES,
  migrationV2CommitResponseSchema,
  migrationV2PlanResponseSchema,
  migrationV2ReconciliationSchema,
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
import { buildCrmOpenApiSpec } from '../dist/openapi.js';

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

describe(
  'Wave 17A Migration v2 Fixes: P0-1 Owner/Role Emails, P0-2 Partial vs Full Equivalence, P1-1 HubSpot Task hs_timestamp, P1-2 Quoted CSV Whitespace, P1-3 Attio Repeated Memberships, P1-5 OpenAPI Parity (live PG 18.7)',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const suffix = randomBytes(5).toString('hex');
    const dbName = `crm_w17a_${suffix}`;
    const appRole = `crm_app_w17a_${suffix}`;
    const appPassword = `w17a_pw_${randomBytes(16).toString('hex')}`;
    const ORG_ID = `org_w17a_${suffix}`;
    const HUMAN_TOKEN = 'wave17a_human_operator_token_32_bytes_ok';

    let serverPool;
    let appPool;
    let app;

    const headersForOrg = (orgId) => ({
      authorization: `Bearer ${HUMAN_TOKEN}`,
      'x-archway-org-id': orgId,
      'x-archway-actor-id': 'founder_operator',
      'x-archway-role': 'admin',
      'content-type': 'application/json',
    });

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

    const ensurePipeline = async (orgId) => {
      const pipRes = await apiJson('/v1/pipelines', {
        method: 'POST',
        headers: headersForOrg(orgId),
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
    };

    const stageChunk = async (orgId, jobId, entityType, chunkIndex, csvText, rowStart, rowCount, totalChunks, expectedRows) => {
      const res = await apiJson(`/v1/migrations/jobs/${jobId}/chunks`, {
        method: 'POST',
        headers: headersForOrg(orgId),
        body: JSON.stringify({
          entity_type: entityType,
          chunk_index: chunkIndex,
          file_sha256: sha256Hex(csvText),
          row_start: rowStart,
          row_count: rowCount,
          ...(totalChunks !== undefined ? { total_chunks: totalChunks } : {}),
          ...(expectedRows !== undefined ? { expected_rows: expectedRows } : {}),
          payload_csv: csvText,
        }),
      });
      assert.equal(res.status, 201, `Failed staging ${entityType}[${chunkIndex}]: ${JSON.stringify(res.json)}`);
      return res;
    };

    const stageCsvAutoChunked = async (orgId, jobId, entityType, csvText, maxRowsPerChunk = 500) => {
      const chunks = splitCsvIntoChunks(csvText, {
        maxRowsPerChunk,
        maxBytesPerChunk: DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES,
      });
      const expectedRows = chunks.reduce((sum, c) => sum + c.rowCount, 0);
      for (const ch of chunks) {
        assert.ok(new TextEncoder().encode(ch.csvText).byteLength < MAX_MIGRATION_V2_CHUNK_CSV_BYTES);
        await stageChunk(
          orgId,
          jobId,
          entityType,
          ch.chunkIndex,
          ch.csvText,
          ch.rowStart,
          ch.rowCount,
          chunks.length,
          expectedRows,
        );
      }
      return chunks;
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
        max: 8,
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
        replySigningSecret: 'wave17a_reply_signing_secret_32_bytes_ok',
        portalSigningSecret: 'wave17a_portal_signing_secret_32_bytes_ok',
        webhookMasterSecret: 'wave17a_webhook_master_secret_32_bytes_ok',
        vaultMasterKey: 'wave17a_vault_master_key_32_bytes_ok_1234',
        auth: {
          standaloneToken: HUMAN_TOKEN,
          defaultOrgId: ORG_ID,
        },
      });
      app = created.app;
      await ensurePipeline(ORG_ID);
    });

    after(async () => {
      await appPool?.end().catch(() => {});
      await serverPool?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
      await serverPool?.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
      await serverPool?.end().catch(() => {});
    });

    it('P0-1: 100-contact shared salesperson fixture puts 0 salesperson/manager/assistant/partner/referrer emails into customer identities or suppressions, preserves primary_email_norm=null when omitted, records identity_source_columns, and re-imports idempotently', async () => {
      const orgId = `org_w17a_p01_${suffix}`;
      await ensurePipeline(orgId);
      const hdrs = headersForOrg(orgId);

      const fixtureCsv = readFileSync(path.join(FIXTURES_DIR, 'hubspot', 'contacts-owner-emails.csv'), 'utf8');
      const createRes = await apiJson('/v1/migrations/jobs', {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          source: 'hubspot',
          options: { owner_map: { 'owner@us.example': 'ae_owner_1' } },
        }),
      });
      assert.equal(createRes.status, 201);
      const jobId = createRes.json.job.id;

      await stageCsvAutoChunked(orgId, jobId, 'person', fixtureCsv);

      const planRes = await apiJson(`/v1/migrations/jobs/${jobId}/plan`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({}),
      });
      assert.equal(planRes.status, 200, JSON.stringify(planRes.json));
      const plan = migrationV2PlanResponseSchema.parse(planRes.json.plan);
      assert.equal(plan.would_create.person, 100, 'All 100 keyed contacts (including 10 without customer email) must plan to create');
      assert.equal(plan.conflicts.length, 0);
      assert.ok(plan.warnings.some((w) => w.includes('Contact owner email')));
      assert.ok(plan.warnings.some((w) => w.includes('Manager Email')));
      assert.ok(plan.warnings.some((w) => w.includes('Assistant Email')));
      assert.ok(plan.warnings.some((w) => w.includes('Partner Email')));
      assert.ok(plan.warnings.some((w) => w.includes('Referrer Email')));

      const forbiddenEmails = [
        'owner@us.example',
        'manager@us.example',
        'assistant@us.example',
        'partner@channel.example',
        'referrer@network.example',
      ];
      for (const bad of forbiddenEmails) {
        assert.equal(plan.suppressed_emails.includes(bad), false, `Pre-commit suppressed_emails MUST NOT include ${bad}`);
      }

      // Pre-commit reconciliation must expose identity_source_columns & source_column per contact
      const preRecRes = await apiJson(`/v1/migrations/jobs/${jobId}/reconciliation`, { headers: hdrs });
      assert.equal(preRecRes.status, 200);
      const preRec = migrationV2ReconciliationSchema.parse(preRecRes.json.reconciliation);
      const preRow3 = preRec.items?.find((i) => i.source_external_id === 'hs_owner_c_003');
      assert.ok(preRow3, 'Expected pre-commit row for hs_owner_c_003');
      assert.equal(preRow3.source_column, 'Email');
      assert.deepEqual(preRow3.identity_source_columns, {
        'client.003@customer-003.example': 'Email',
        'client.003.alt@customer-003.example': 'Secondary Email',
      });
      const preRow10 = preRec.items?.find((i) => i.source_external_id === 'hs_owner_c_010');
      assert.ok(preRow10, 'Expected pre-commit row for email-less contact hs_owner_c_010');
      assert.equal(preRow10.source_column, null);
      assert.equal(preRow10.identity_source_columns, undefined);

      // Commit
      const commitRes = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ expected_plan_sha256: plan.plan_sha256 }),
      });
      assert.equal(commitRes.status, 200, JSON.stringify(commitRes.json));
      const committed = migrationV2CommitResponseSchema.parse({
        job: commitRes.json.job,
        reconciliation: commitRes.json.reconciliation,
        committed_chunks: commitRes.json.committed_chunks,
        remaining_chunks: commitRes.json.remaining_chunks,
      });
      assert.equal(committed.reconciliation.balanced, true);
      assert.equal(committed.reconciliation.clean, true);
      assert.equal(committed.reconciliation.totals_by_entity.person.created, 100);

      // Post-commit reconciliation also exposes identity_source_columns & source_column
      const postRecRes = await apiJson(`/v1/migrations/jobs/${jobId}/reconciliation`, { headers: hdrs });
      assert.equal(postRecRes.status, 200);
      const postRec = migrationV2ReconciliationSchema.parse(postRecRes.json.reconciliation);
      const postRow3 = postRec.items?.find((i) => i.source_external_id === 'hs_owner_c_003');
      assert.equal(postRow3?.commit_status, 'committed');
      assert.equal(postRow3?.source_column, 'Email');
      assert.deepEqual(postRow3?.identity_source_columns, {
        'client.003@customer-003.example': 'Email',
        'client.003.alt@customer-003.example': 'Secondary Email',
      });

      // Verify PostgreSQL tables directly
      await withOrgRead(appPool, orgId, async (client) => {
        const peopleRes = await client.query(
          `SELECT id, primary_email_norm, emails_json, owner_id, consent_state, custom_fields
           FROM public.crm_people
           WHERE archived_at IS NULL`,
        );
        assert.equal(peopleRes.rows.length, 100);
        const nullEmailPeople = peopleRes.rows.filter((r) => r.primary_email_norm === null);
        assert.equal(nullEmailPeople.length, 10, '10 contacts without customer email MUST have primary_email_norm = NULL');
        for (const p of nullEmailPeople) {
          assert.deepEqual(p.emails_json, []);
          assert.equal(p.owner_id, 'ae_owner_1');
        }
        for (const p of peopleRes.rows) {
          assert.equal(p.owner_id, 'ae_owner_1', 'Owner Email MUST map to owner_id via owner_map');
          assert.equal(p.custom_fields?.owner_ref, 'owner@us.example');
          for (const bad of forbiddenEmails) {
            assert.notEqual(p.primary_email_norm, bad);
            const arr = Array.isArray(p.emails_json) ? p.emails_json : [];
            assert.equal(arr.includes(bad), false, `Forbidden non-contact email ${bad} found in emails_json`);
          }
        }

        const idRes = await client.query(
          `SELECT email_norm FROM public.crm_contact_email_identities WHERE email_norm = ANY($1::text[])`,
          [forbiddenEmails],
        );
        assert.equal(idRes.rows.length, 0, `0 non-contact emails allowed in crm_contact_email_identities: ${JSON.stringify(idRes.rows)}`);

        const supRes = await client.query(
          `SELECT email_norm FROM public.crm_email_suppressions WHERE status = 'suppressed' ORDER BY email_norm ASC`,
        );
        const suppressedSet = new Set(supRes.rows.map((r) => r.email_norm));
        for (const bad of forbiddenEmails) {
          assert.equal(suppressedSet.has(bad), false, `0 non-contact emails allowed in crm_email_suppressions: ${bad}`);
        }
        // Contact 012 is i=12 (divisible by 3 AND 4 -> has primary + secondary + unsubscribed=true)
        assert.equal(suppressedSet.has('client.012@customer-012.example'), true);
        assert.equal(suppressedSet.has('client.012.alt@customer-012.example'), true);
        // Contact 004 is i=4 (unsubscribed=true, primary only)
        assert.equal(suppressedSet.has('client.004@customer-004.example'), true);

        // Verify SQL legacy custom_fields identity resolver does NOT match manager_email / assistant_email / partner_email
        const resolvedMap = await resolvePeopleByEmailIdentitiesTx(client, orgId, [
          ...forbiddenEmails,
          'client.012.alt@customer-012.example',
        ]);
        for (const bad of forbiddenEmails) {
          assert.equal(
            resolvedMap.get(bad)?.status,
            'unresolved',
            `SQL legacy resolver MUST NOT resolve non-contact role email ${bad}`,
          );
        }
        assert.equal(resolvedMap.get('client.012.alt@customer-012.example')?.status, 'resolved');
      });

      // Re-import exact same fixture -> 0 duplicates, 100 unchanged!
      const job2Id = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({
            source: 'hubspot',
            options: { owner_map: { 'owner@us.example': 'ae_owner_1' } },
          }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(orgId, job2Id, 'person', fixtureCsv);
      const plan2 = await apiJson(`/v1/migrations/jobs/${job2Id}/plan`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({}),
      });
      assert.equal(plan2.json.plan.would_create.person, 0);
      assert.equal(plan2.json.plan.estimated_counts.person.unchanged, 100);
      const commit2 = await apiJson(`/v1/migrations/jobs/${job2Id}/commit`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ expected_plan_sha256: plan2.json.plan.plan_sha256 }),
      });
      assert.equal(commit2.status, 200);
      assert.equal(commit2.json.reconciliation.totals_by_entity.person.created, 0);
      assert.equal(commit2.json.reconciliation.totals_by_entity.person.unchanged, 100);
    });

    it('P0-2: full commit, chunk_limit=1 repeated, reversed chunk orderings, interrupted/resumed, and interrupted/rolled-back all agree identically on cross-chunk contradictory deals & cross-chunk sticky consent withdrawal', async () => {
      const companyCsv = [
        'Record ID,Company name,Company Domain Name',
        'co_p02_1,Equivalence Corp,equiv.example',
      ].join('\n');

      const personHeader = 'Record ID,First Name,Last Name,Email,Secondary Email,Unsubscribed from all email,Associated Company IDs';
      const personRowA = 'pe_p02_1,Alice,Equiv,alice@equiv.example,alice.alt@equiv.example,false,co_p02_1';
      const personRowB = 'pe_p02_1,Alice,Equiv,alice@equiv.example,,true,co_p02_1';
      const personRowC = 'pe_p02_2,Bob,Equiv,bob@equiv.example,,false,co_p02_1';

      const dealHeader = 'Record ID,Deal Name,Amount,Currency,Deal Stage,Associated Company IDs';
      const dealRowSame100 = 'same-id,Conflicting Renewal,100,USD,qualification,co_p02_1';
      const dealRowSame200 = 'same-id,Conflicting Renewal,200,USD,qualification,co_p02_1';
      const dealRowGood1 = 'good-1,Clean Deal One,500,USD,proposal,co_p02_1';
      const dealRowGood2 = 'good-2,Clean Deal Two,300,EUR,qualification,co_p02_1';
      // Also complementary cross-chunk keyed deal (chunk 0 supplies amount, chunk 1 supplies currency JPY)
      const dealRowComp1 = 'comp-1,Tokyo Expansion,120000,,proposal,co_p02_1';
      const dealRowComp2 = 'comp-1,Tokyo Expansion,,JPY,proposal,co_p02_1';

      const snapshotOrgState = async (orgId) =>
        withOrgRead(appPool, orgId, async (client) => {
          const companies = (
            await client.query(
              `SELECT name, domain_norm, external_refs->>'hubspot_id' AS ext_id
               FROM public.crm_companies WHERE archived_at IS NULL ORDER BY ext_id ASC`,
            )
          ).rows;
          const people = (
            await client.query(
              `SELECT first_name, last_name, primary_email_norm, emails_json, consent_state,
                      custom_fields->'external_refs'->>'hubspot_id' AS ext_id
               FROM public.crm_people WHERE archived_at IS NULL ORDER BY ext_id ASC`,
            )
          ).rows;
          const identities = (
            await client.query(
              `SELECT p.custom_fields->'external_refs'->>'hubspot_id' AS ext_id, i.email_norm, i.is_primary
               FROM public.crm_contact_email_identities i
               JOIN public.crm_people p ON p.id = i.person_id
               WHERE p.archived_at IS NULL
               ORDER BY ext_id ASC, i.email_norm ASC`,
            )
          ).rows;
          const suppressions = (
            await client.query(
              `SELECT email_norm, status FROM public.crm_email_suppressions ORDER BY email_norm ASC`,
            )
          ).rows;
          const deals = (
            await client.query(
              `SELECT title, amount_cents::int AS amount_cents, currency, stage_slug,
                      custom_fields->'external_refs'->>'hubspot_id' AS ext_id
               FROM public.crm_deals WHERE archived_at IS NULL ORDER BY ext_id ASC`,
            )
          ).rows;
          return { companies, people, identities, suppressions, deals };
        });

      const normalizeRecSummary = (rec) => ({
        balanced: rec.balanced,
        clean: rec.clean,
        unconfirmed_chunks: rec.unconfirmed_chunks,
        deltas: rec.deltas,
        totals_by_entity: rec.totals_by_entity,
        conflicts: rec.conflicts
          .map((c) => ({
            object: c.object,
            reason: c.reason,
            code: c.code,
            incoming_external_id: c.incoming_external_id ?? null,
            incoming_email: c.incoming_email ?? null,
          }))
          .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
        suppressed_emails: [...(rec.withdrawn_addresses?.suppressed_emails ?? [])].sort(),
      });

      const setupJob = async (orgId, { reversed = false } = {}) => {
        await ensurePipeline(orgId);
        const hdrs = headersForOrg(orgId);
        const jobId = (
          await apiJson('/v1/migrations/jobs', {
            method: 'POST',
            headers: hdrs,
            body: JSON.stringify({ source: 'hubspot', options: { dedupe_strategy: 'update' } }),
          })
        ).json.job.id;

        const p0 = reversed ? `${personHeader}\n${personRowB}\n${personRowC}` : `${personHeader}\n${personRowA}`;
        const p1 = reversed ? `${personHeader}\n${personRowA}` : `${personHeader}\n${personRowB}\n${personRowC}`;
        const p0Rows = reversed ? 2 : 1;
        const p1Rows = reversed ? 1 : 2;

        const d0 = reversed
          ? `${dealHeader}\n${dealRowSame200}\n${dealRowGood2}\n${dealRowComp2}`
          : `${dealHeader}\n${dealRowSame100}\n${dealRowGood1}\n${dealRowComp1}`;
        const d1 = reversed
          ? `${dealHeader}\n${dealRowSame100}\n${dealRowGood1}\n${dealRowComp1}`
          : `${dealHeader}\n${dealRowSame200}\n${dealRowGood2}\n${dealRowComp2}`;

        await stageChunk(orgId, jobId, 'company', 0, companyCsv, 0, 1, 1, 1);
        await stageChunk(orgId, jobId, 'person', 0, p0, 0, p0Rows, 2, 3);
        await stageChunk(orgId, jobId, 'person', 1, p1, p0Rows, p1Rows, 2, 3);
        await stageChunk(orgId, jobId, 'deal', 0, d0, 0, 3, 2, 6);
        await stageChunk(orgId, jobId, 'deal', 1, d1, 3, 3, 2, 6);

        const planRes = await apiJson(`/v1/migrations/jobs/${jobId}/plan`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({}),
        });
        assert.equal(planRes.status, 200, JSON.stringify(planRes.json));
        const plan = migrationV2PlanResponseSchema.parse(planRes.json.plan);
        assert.equal(plan.would_create.deal, 3, 'Plan MUST predict 3 deals (good-1, good-2, comp-1) and 0 for same-id');
        assert.equal(plan.estimated_counts.deal.rejected, 2, 'Plan MUST reject both contradictory same-id rows');
        return { jobId, plan, hdrs };
      };

      // Path 1: One complete commit (chunk_limit omitted)
      const org1 = `org_w17a_p02_full_${suffix}`;
      const run1 = await setupJob(org1);
      const commit1 = await apiJson(`/v1/migrations/jobs/${run1.jobId}/commit`, {
        method: 'POST',
        headers: run1.hdrs,
        body: JSON.stringify({ expected_plan_sha256: run1.plan.plan_sha256 }),
      });
      assert.equal(commit1.status, 200, JSON.stringify(commit1.json));
      assert.equal(commit1.json.remaining_chunks, 0);
      const state1 = await snapshotOrgState(org1);
      const rec1 = normalizeRecSummary(commit1.json.reconciliation);

      assert.equal(state1.deals.find((d) => d.ext_id === 'same-id'), undefined, 'same-id MUST NOT be created');
      assert.deepEqual(
        state1.deals.map((d) => [d.ext_id, d.amount_cents, d.currency]),
        [
          ['comp-1', 120000, 'JPY'],
          ['good-1', 50000, 'USD'],
          ['good-2', 30000, 'EUR'],
        ],
      );
      assert.equal(state1.people.find((p) => p.ext_id === 'pe_p02_1')?.consent_state, 'withdrawn');
      assert.deepEqual(
        state1.suppressions.map((s) => s.email_norm),
        ['alice.alt@equiv.example', 'alice@equiv.example'],
      );

      // Path 2: One chunk at a time (chunk_limit: 1 repeated)
      const org2 = `org_w17a_p02_step_${suffix}`;
      const run2 = await setupJob(org2);
      let lastCommit2 = null;
      let stepIdx = 0;
      while (true) {
        stepIdx += 1;
        const body = stepIdx === 1 ? { chunk_limit: 1, expected_plan_sha256: run2.plan.plan_sha256 } : { chunk_limit: 1 };
        const res = await apiJson(`/v1/migrations/jobs/${run2.jobId}/commit`, {
          method: 'POST',
          headers: run2.hdrs,
          body: JSON.stringify(body),
        });
        assert.equal(res.status, 200, `Step ${stepIdx} failed: ${JSON.stringify(res.json)}`);
        lastCommit2 = res.json;

        // After person chunk 0 (step 2), Alice MUST ALREADY be withdrawn & suppressed fail-closed!
        if (stepIdx === 2) {
          const midState = await snapshotOrgState(org2);
          assert.equal(
            midState.people.find((p) => p.ext_id === 'pe_p02_1')?.consent_state,
            'withdrawn',
            'Cross-chunk consent withdrawal MUST enforce fail-closed on chunk 0 immediately',
          );
          assert.deepEqual(
            midState.suppressions.map((s) => s.email_norm),
            ['alice.alt@equiv.example', 'alice@equiv.example'],
          );
        }
        // After deal chunk 0 (step 4), same-id MUST NOT exist in crm_deals!
        if (stepIdx === 4) {
          const midState = await snapshotOrgState(org2);
          assert.equal(
            midState.deals.find((d) => d.ext_id === 'same-id'),
            undefined,
            'Partial chunk 0 MUST NOT create USD 100 for cross-chunk conflicting same-id deal!',
          );
        }
        if (res.json.remaining_chunks === 0) break;
        assert.ok(stepIdx <= 10, 'Too many partial commit iterations');
      }
      assert.equal(stepIdx, 5);
      const state2 = await snapshotOrgState(org2);
      const rec2 = normalizeRecSummary(lastCommit2.reconciliation);
      assert.deepEqual(state2, state1, 'Path 2 (chunk_limit=1) DB state MUST be identical to Path 1 (full commit)');
      assert.deepEqual(rec2, rec1, 'Path 2 (chunk_limit=1) reconciliation MUST be identical to Path 1 (full commit)');

      // Path 3: Reversed chunk orderings (committed chunk_limit=1)
      const org3 = `org_w17a_p02_rev_${suffix}`;
      const run3 = await setupJob(org3, { reversed: true });
      let lastCommit3 = null;
      for (let i = 0; i < 5; i += 1) {
        const res = await apiJson(`/v1/migrations/jobs/${run3.jobId}/commit`, {
          method: 'POST',
          headers: run3.hdrs,
          body: JSON.stringify(i === 0 ? { chunk_limit: 1, expected_plan_sha256: run3.plan.plan_sha256 } : { chunk_limit: 1 }),
        });
        assert.equal(res.status, 200, JSON.stringify(res.json));
        lastCommit3 = res.json;
      }
      assert.equal(lastCommit3.remaining_chunks, 0);
      const state3 = await snapshotOrgState(org3);
      const rec3 = normalizeRecSummary(lastCommit3.reconciliation);
      assert.deepEqual(state3, state1, 'Path 3 (reversed chunks) DB state MUST be identical to Path 1');
      assert.deepEqual(rec3, rec1, 'Path 3 (reversed chunks) reconciliation MUST be identical to Path 1');

      // Path 4: Interrupted after chunk 0..deal-0 (chunk_limit: 4) and resumed
      const org4 = `org_w17a_p02_res_${suffix}`;
      const run4 = await setupJob(org4);
      const part4 = await apiJson(`/v1/migrations/jobs/${run4.jobId}/commit`, {
        method: 'POST',
        headers: run4.hdrs,
        body: JSON.stringify({ chunk_limit: 4, expected_plan_sha256: run4.plan.plan_sha256 }),
      });
      assert.equal(part4.status, 200);
      assert.equal(part4.json.job.status, 'partial');
      assert.equal(part4.json.remaining_chunks, 1);
      const midState4 = await snapshotOrgState(org4);
      assert.equal(midState4.deals.find((d) => d.ext_id === 'same-id'), undefined);

      // Re-plan mid-flight on remaining chunk and resume to completion
      const midPlan4 = await apiJson(`/v1/migrations/jobs/${run4.jobId}/plan`, {
        method: 'POST',
        headers: run4.hdrs,
        body: JSON.stringify({}),
      });
      assert.equal(midPlan4.status, 200);
      assert.equal(midPlan4.json.plan.would_create.deal, 1, 'Remaining chunk plan must create ONLY good-2 (not same-id or comp-1)');
      const resume4 = await apiJson(`/v1/migrations/jobs/${run4.jobId}/commit`, {
        method: 'POST',
        headers: run4.hdrs,
        body: JSON.stringify({ expected_plan_sha256: midPlan4.json.plan.plan_sha256 }),
      });
      assert.equal(resume4.status, 200);
      assert.equal(resume4.json.remaining_chunks, 0);
      const state4 = await snapshotOrgState(org4);
      const rec4 = normalizeRecSummary(resume4.json.reconciliation);
      assert.deepEqual(state4, state1, 'Path 4 (interrupted & resumed) DB state MUST be identical to Path 1');
      assert.deepEqual(rec4, rec1, 'Path 4 (interrupted & resumed) reconciliation MUST be identical to Path 1');

      // Path 5: Interrupted after deal-0 and rolled back
      const org5 = `org_w17a_p02_rb_${suffix}`;
      const run5 = await setupJob(org5);
      const part5 = await apiJson(`/v1/migrations/jobs/${run5.jobId}/commit`, {
        method: 'POST',
        headers: run5.hdrs,
        body: JSON.stringify({ chunk_limit: 4, expected_plan_sha256: run5.plan.plan_sha256 }),
      });
      assert.equal(part5.status, 200);
      assert.equal(part5.json.job.status, 'partial');
      const rbRes = await apiJson(`/v1/migrations/jobs/${run5.jobId}/rollback`, {
        method: 'POST',
        headers: run5.hdrs,
        body: JSON.stringify({ reason: 'Abort partial import' }),
      });
      assert.equal(rbRes.status, 200, JSON.stringify(rbRes.json));
      const rb = migrationV2RollbackResponseSchema.parse(rbRes.json.rollback);
      assert.equal(rb.status, 'rolled_back');
      assert.ok(rb.preserved_suppressions_count >= 2, 'Email suppressions MUST be preserved on rollback');
      const state5 = await snapshotOrgState(org5);
      assert.equal(state5.companies.length, 0);
      assert.equal(state5.people.length, 0);
      assert.equal(state5.deals.length, 0);
      assert.deepEqual(
        state5.suppressions.map((s) => s.email_norm),
        ['alice.alt@equiv.example', 'alice@equiv.example'],
      );
    });

    it('P1-1 + P1-2: HubSpot task hs_timestamp -> due_at & hs_createdate -> occurred_at (keyed + unkeyed idempotent), and quoted CSV whitespace preserved byte-for-byte with honest content_fidelity', async () => {
      const orgId = `org_w17a_p11_p12_${suffix}`;
      await ensurePipeline(orgId);
      const hdrs = headersForOrg(orgId);

      // Seed contacts + deals matching fixtures/hubspot/tasks.csv
      const peopleCsv = [
        'Record ID,First Name,Last Name,Email',
        'hs_ct_elena,Elena,Vance,elena.vance@northstar-robotics.example',
        'hs_ct_marcus,Marcus,Lindholm,marcus.lindholm@kestrel-biolabs.example',
      ].join('\n');
      const dealsCsv = [
        'Record ID,Deal Name,Amount,Currency,Deal Stage',
        'hs_dl_3001,Northstar Robotics,50000,USD,proposal',
        'hs_dl_3002,Kestrel BioLabs,40000,EUR,proposal',
      ].join('\n');
      const tasksFixtureCsv = readFileSync(path.join(FIXTURES_DIR, 'hubspot', 'tasks.csv'), 'utf8');

      const job1Id = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(orgId, job1Id, 'person', peopleCsv);
      await stageCsvAutoChunked(orgId, job1Id, 'deal', dealsCsv);
      await stageCsvAutoChunked(orgId, job1Id, 'activity', tasksFixtureCsv);

      const plan1 = await apiJson(`/v1/migrations/jobs/${job1Id}/plan`, { method: 'POST', headers: hdrs, body: '{}' });
      assert.equal(plan1.status, 200);
      assert.equal(plan1.json.plan.would_create.task, 2);
      const commit1 = await apiJson(`/v1/migrations/jobs/${job1Id}/commit`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ expected_plan_sha256: plan1.json.plan.plan_sha256 }),
      });
      assert.equal(commit1.status, 200);
      assert.equal(commit1.json.reconciliation.totals_by_entity.task.created, 2);

      await withOrgRead(appPool, orgId, async (client) => {
        const rows = (
          await client.query(
            `SELECT title, due_at::text, occurred_at::text, status
             FROM public.crm_tasks
             ORDER BY title ASC`,
          )
        ).rows;
        assert.equal(rows.length, 2);
        const soc2 = rows.find((r) => r.title === 'Send signed SOC2 addendum');
        assert.equal(new Date(soc2.due_at).toISOString(), '2026-03-08T17:00:00.000Z');
        assert.equal(new Date(soc2.occurred_at).toISOString(), '2026-03-01T14:00:00.000Z');
        const vat = rows.find((r) => r.title === 'Verify EUR invoicing entity');
        assert.equal(new Date(vat.due_at).toISOString(), '2026-03-05T12:00:00.000Z');
        assert.equal(new Date(vat.occurred_at).toISOString(), '2026-03-02T09:30:00.000Z');
        assert.equal(vat.status, 'completed');
      });

      // Unkeyed HubSpot task with hs_timestamp + hs_createdate: creates 1 on first import, 0 on second import
      const unkeyedCsv = [
        'hs_task_subject,hs_task_status,hs_timestamp,hs_createdate,contact_email',
        'Follow up legal addendum,NOT_STARTED,2026-05-01T15:00:00Z,2026-04-20T09:00:00Z,elena.vance@northstar-robotics.example',
      ].join('\n');
      for (const expectedCreated of [1, 0]) {
        const jId = (
          await apiJson('/v1/migrations/jobs', {
            method: 'POST',
            headers: hdrs,
            body: JSON.stringify({ source: 'hubspot' }),
          })
        ).json.job.id;
        await stageCsvAutoChunked(orgId, jId, 'activity', unkeyedCsv);
        const pl = await apiJson(`/v1/migrations/jobs/${jId}/plan`, { method: 'POST', headers: hdrs, body: '{}' });
        assert.equal(pl.json.plan.would_create.task, expectedCreated);
        const cm = await apiJson(`/v1/migrations/jobs/${jId}/commit`, {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ expected_plan_sha256: pl.json.plan.plan_sha256 }),
        });
        assert.equal(cm.json.reconciliation.totals_by_entity.task.created, expectedCreated);
      }

      // P1-2: Quoted CSV whitespace preserved byte-for-byte across chunking & persisted in crm_activities!
      const rawQuotedBody1 = '  leading, trailing   ';
      const rawQuotedBody2 = '  padded without comma  ';
      const wsNotesCsv = [
        'hs_object_id,hs_note_body,hs_timestamp,contact_email',
        `hs_ws_1,"${rawQuotedBody1}",2026-04-01T10:00:00Z,elena.vance@northstar-robotics.example`,
        `hs_ws_2,"${rawQuotedBody2}",2026-04-02T10:00:00Z,elena.vance@northstar-robotics.example`,
      ].join('\n');
      const wsJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(orgId, wsJobId, 'activity', wsNotesCsv, 1); // 2 chunks to verify chunk re-serialization preserves whitespace!
      const wsPlan = await apiJson(`/v1/migrations/jobs/${wsJobId}/plan`, { method: 'POST', headers: hdrs, body: '{}' });
      assert.equal(wsPlan.json.plan.content_fidelity?.unchanged_rows, 2);
      assert.equal(wsPlan.json.plan.content_fidelity?.normalized_rows, 0);
      assert.equal(wsPlan.json.plan.content_fidelity?.content_preserved, true);

      const wsCommit = await apiJson(`/v1/migrations/jobs/${wsJobId}/commit`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ expected_plan_sha256: wsPlan.json.plan.plan_sha256 }),
      });
      assert.equal(wsCommit.status, 200);
      assert.equal(wsCommit.json.reconciliation.content_fidelity?.unchanged_rows, 2);
      assert.equal(wsCommit.json.reconciliation.content_fidelity?.normalized_rows, 0);
      assert.equal(wsCommit.json.reconciliation.content_fidelity?.content_preserved, true);

      await withOrgRead(appPool, orgId, async (client) => {
        const notes = (
          await client.query(
            `SELECT source_external_id, body_text FROM public.crm_activities
             WHERE source_external_id IN ('hs_ws_1', 'hs_ws_2')
             ORDER BY source_external_id ASC`,
          )
        ).rows;
        assert.equal(notes.length, 2);
        assert.equal(notes[0].body_text, rawQuotedBody1, 'Quoted CSV leading/trailing whitespace MUST persist byte-for-byte intact');
        assert.equal(notes[1].body_text, rawQuotedBody2, 'Quoted CSV whitespace without comma MUST survive chunk re-encoding intact');
      });

      // P1-2 honesty check: normalized quoted subject counts under normalized_rows & content_preserved=false
      const normCsv = [
        'external_id,type,subject,body_text,occurred_at,contact_email',
        'hs_ws_3,Note,"  trimmed subject  ","  exact body  ",2026-04-03T10:00:00Z,elena.vance@northstar-robotics.example',
      ].join('\n');
      const normJobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ source: 'hubspot' }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(orgId, normJobId, 'activity', normCsv);
      const normPlan = await apiJson(`/v1/migrations/jobs/${normJobId}/plan`, { method: 'POST', headers: hdrs, body: '{}' });
      assert.equal(normPlan.json.plan.content_fidelity?.normalized_rows, 1);
      assert.equal(normPlan.json.plan.content_fidelity?.content_preserved, false);
    });

    it('P1-3 + P1-5: rejects repeated distinct Attio Entry IDs for the same (list, record) with repeated_list_membership_unsupported and clean=false, and validates OpenAPI MigrationV2Reconciliation schema parity', async () => {
      const orgId = `org_w17a_p13_${suffix}`;
      await ensurePipeline(orgId);
      const hdrs = headersForOrg(orgId);

      // Seed Attio person
      const seedPersonRes = await apiJson('/v1/objects/person/records', {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({
          first_name: 'Ada',
          last_name: 'Attio',
          primary_email_norm: 'ada@attio-list.example',
          custom_fields: { external_refs: { attio_id: 'attio_rec_1' } },
        }),
      });
      assert.equal(seedPersonRes.status, 201);

      // Attio native list CSV with TWO distinct Entry IDs targeting the exact same record!
      const attioListCsv = [
        'Entry ID,Record ID,Name,Email addresses,Stage',
        'attio_ent_1,attio_rec_1,Ada Attio,ada@attio-list.example,Inbound',
        'attio_ent_2,attio_rec_1,Ada Attio,ada@attio-list.example,Expansion',
      ].join('\n');

      const job1Id = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({
            source: 'attio',
            options: { target_list_name: 'Enterprise Outbound' },
          }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(orgId, job1Id, 'list', attioListCsv);

      const plan1 = await apiJson(`/v1/migrations/jobs/${job1Id}/plan`, { method: 'POST', headers: hdrs, body: '{}' });
      assert.equal(plan1.status, 200, JSON.stringify(plan1.json));
      const parsedPlan1 = migrationV2PlanResponseSchema.parse(plan1.json.plan);
      assert.equal(parsedPlan1.has_blocking_conflicts, true, 'Distinct repeated Attio Entry ID MUST set has_blocking_conflicts=true');
      assert.equal(parsedPlan1.would_create.list_entry, 1);
      assert.equal(parsedPlan1.estimated_counts.list_entry.rejected, 1);
      assert.equal(parsedPlan1.estimated_counts.list_entry.skipped, 0, 'Must NOT silently fold distinct Entry ID as duplicate_in_batch skip');
      assert.ok(
        parsedPlan1.conflicts.some(
          (c) =>
            c.object === 'list_entry' &&
            c.reason === 'repeated_list_membership_unsupported' &&
            c.incoming_external_id === 'attio_ent_2' &&
            /UNIQUE \(org_id, list_id, record_id\)/.test(c.message ?? ''),
        ),
        `Expected repeated_list_membership_unsupported conflict: ${JSON.stringify(parsedPlan1.conflicts)}`,
      );

      const commit1 = await apiJson(`/v1/migrations/jobs/${job1Id}/commit`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ expected_plan_sha256: parsedPlan1.plan_sha256 }),
      });
      assert.equal(commit1.status, 200, JSON.stringify(commit1.json));
      assert.equal(commit1.json.reconciliation.balanced, true);
      assert.equal(commit1.json.reconciliation.clean, false, 'Repeated Attio membership conflict MUST force clean=false');
      assert.equal(commit1.json.reconciliation.totals_by_entity.list_entry.created, 1);
      assert.equal(commit1.json.reconciliation.totals_by_entity.list_entry.rejected, 1);

      const rec1Res = await apiJson(`/v1/migrations/jobs/${job1Id}/reconciliation`, { headers: hdrs });
      assert.equal(rec1Res.status, 200);
      const rec1 = migrationV2ReconciliationSchema.parse(rec1Res.json.reconciliation);
      const rejectedItem = rec1.items?.find((i) => i.entity_type === 'list_entry' && i.action === 'rejected');
      assert.ok(rejectedItem, 'Expected rejected list_entry item in reconciliation');
      assert.equal(rejectedItem.reason_code, 'repeated_list_membership_unsupported');
      assert.equal(rejectedItem.source_external_id, 'attio_ent_2');

      // Re-importing a THIRD distinct Entry ID against the existing DB entry MUST ALSO reject (never silently overwrite attio_ent_1!)
      const attioSecondImportCsv = [
        'Entry ID,Record ID,Name,Email addresses,Stage',
        'attio_ent_3,attio_rec_1,Ada Attio,ada@attio-list.example,Renewal',
      ].join('\n');
      const job2Id = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({
            source: 'attio',
            options: { target_list_name: 'Enterprise Outbound' },
          }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(orgId, job2Id, 'list', attioSecondImportCsv);
      const plan2 = await apiJson(`/v1/migrations/jobs/${job2Id}/plan`, { method: 'POST', headers: hdrs, body: '{}' });
      assert.equal(plan2.json.plan.has_blocking_conflicts, true);
      assert.equal(plan2.json.plan.estimated_counts.list_entry.rejected, 1);
      const commit2 = await apiJson(`/v1/migrations/jobs/${job2Id}/commit`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ expected_plan_sha256: plan2.json.plan.plan_sha256 }),
      });
      assert.equal(commit2.status, 200);
      assert.equal(commit2.json.reconciliation.clean, false);
      assert.equal(commit2.json.reconciliation.totals_by_entity.list_entry.rejected, 1);

      // Order-independent check: [Row 1: attio_ent_4 (conflicts with existing attio_ent_1), Row 2: attio_ent_1 (Stage=Expanded)]
      // MUST reject ONLY attio_ent_4 and update existing attio_ent_1 to Stage=Expanded!
      const attioReversedOrderCsv = [
        'Entry ID,Record ID,Name,Email addresses,Stage',
        'attio_ent_4,attio_rec_1,Ada Attio,ada@attio-list.example,Blocked',
        'attio_ent_1,attio_rec_1,Ada Attio,ada@attio-list.example,Expanded',
      ].join('\n');
      const job3Id = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({
            source: 'attio',
            options: { target_list_name: 'Enterprise Outbound' },
          }),
        })
      ).json.job.id;
      await stageCsvAutoChunked(orgId, job3Id, 'list', attioReversedOrderCsv);
      const plan3 = await apiJson(`/v1/migrations/jobs/${job3Id}/plan`, { method: 'POST', headers: hdrs, body: '{}' });
      assert.equal(plan3.status, 200, JSON.stringify(plan3.json));
      assert.equal(plan3.json.plan.would_update.list_entry, 1);
      assert.equal(plan3.json.plan.estimated_counts.list_entry.rejected, 1);
      const commit3 = await apiJson(`/v1/migrations/jobs/${job3Id}/commit`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ expected_plan_sha256: plan3.json.plan.plan_sha256 }),
      });
      assert.equal(commit3.status, 200, JSON.stringify(commit3.json));
      assert.equal(commit3.json.reconciliation.totals_by_entity.list_entry.updated, 1);
      assert.equal(commit3.json.reconciliation.totals_by_entity.list_entry.rejected, 1);
      await withOrgRead(appPool, orgId, async (client) => {
        const entryRow = (
          await client.query(
            `SELECT entry_values_json FROM public.crm_list_entries LIMIT 1`,
          )
        ).rows[0];
        assert.equal(entryRow?.entry_values_json?.stage, 'Expanded');
        assert.equal(entryRow?.entry_values_json?.source_entry_id, 'attio_ent_1');
      });

      // P1-5: OpenAPI MigrationV2Reconciliation & MigrationConflictItem schemas declare all runtime parity fields & enums!
      const spec = buildCrmOpenApiSpec();
      const recSchema = spec.components?.schemas?.MigrationV2Reconciliation;
      assert.ok(recSchema?.properties, 'Expected MigrationV2Reconciliation OpenAPI schema');
      for (const field of [
        'plan_sha256',
        'content_fidelity',
        'items',
        'skipped_conflicts',
        'unconfirmed_chunks',
        'remaining_chunks',
      ]) {
        assert.ok(
          Object.prototype.hasOwnProperty.call(recSchema.properties, field),
          `OpenAPI MigrationV2Reconciliation missing field "${field}"`,
        );
      }
      const conflictSchema = spec.components?.schemas?.MigrationConflictItem;
      assert.ok(conflictSchema?.properties?.object?.enum, 'Expected MigrationConflictItem object enum');
      for (const objVal of ['company', 'person', 'deal', 'activity', 'task', 'list_entry']) {
        assert.ok(
          conflictSchema.properties.object.enum.includes(objVal),
          `OpenAPI MigrationConflictItem.object enum missing "${objVal}"`,
        );
      }
      for (const reasonVal of [
        'repeated_list_membership_unsupported',
        'invalid_timestamp',
        'content_exceeds_limit',
        'dedupe_conflict',
      ]) {
        assert.ok(
          conflictSchema.properties.reason.enum.includes(reasonVal),
          `OpenAPI MigrationConflictItem.reason enum missing "${reasonVal}"`,
        );
      }
      const itemSchema = spec.components?.schemas?.MigrationV2JobItem;
      assert.ok(itemSchema?.properties?.identity_source_columns, 'OpenAPI MigrationV2JobItem missing identity_source_columns');
      assert.ok(itemSchema?.properties?.source_column, 'OpenAPI MigrationV2JobItem missing source_column');
      const fidSchema = spec.components?.schemas?.MigrationV2ContentFidelitySummary;
      assert.ok(fidSchema?.properties?.unchanged_rows, 'OpenAPI MigrationV2ContentFidelitySummary missing unchanged_rows');
      assert.ok(fidSchema?.properties?.normalized_rows, 'OpenAPI MigrationV2ContentFidelitySummary missing normalized_rows');
      assert.ok(fidSchema?.properties?.truncated_rows, 'OpenAPI MigrationV2ContentFidelitySummary missing truncated_rows');
    });

    it('P0-2 regression: staging an updated chunk in partial state invalidates stale job_wide_guards, recomputes plan_sha256 cleanly (0 PLAN_HASH_MISMATCH), and enforces new cross-chunk guards', async () => {
      const orgId = `org_w17a_p02_restage_${suffix}`;
      await ensurePipeline(orgId);
      const hdrs = headersForOrg(orgId);

      const companyCsv = [
        'Record ID,Company name,Company Domain Name',
        'co_rs_1,Restage Corp,restage.example',
      ].join('\n');
      const personHeader = 'Record ID,First Name,Last Name,Email,Unsubscribed from all email,Associated Company IDs';
      const personChunk0 = `${personHeader}\npe_rs_1,Clara,Restage,clara@restage.example,false,co_rs_1`;
      const personChunk1Initial = `${personHeader}\npe_rs_2,Dan,Restage,dan@restage.example,false,co_rs_1`;
      // Updated person chunk 1 withdraws Clara (contradicting already-committed chunk 0!)
      const personChunk1Updated = `${personHeader}\npe_rs_1,Clara,Restage,clara@restage.example,true,co_rs_1`;

      const dealHeader = 'Record ID,Deal Name,Amount,Currency,Deal Stage,Associated Company IDs';
      const dealChunk0 = `${dealHeader}\ndl_rs_1,Platform Renewal,100,USD,qualification,co_rs_1`;
      const dealChunk1Initial = `${dealHeader}\ndl_rs_2,Expansion Addon,250,USD,proposal,co_rs_1`;
      // Updated deal chunk 1 introduces contradictory Amount=200 for dl_rs_1
      const dealChunk1Updated = `${dealHeader}\ndl_rs_1,Platform Renewal,200,USD,qualification,co_rs_1`;

      const jobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ source: 'hubspot', options: { dedupe_strategy: 'update' } }),
        })
      ).json.job.id;

      await stageChunk(orgId, jobId, 'company', 0, companyCsv, 0, 1, 1, 1);
      await stageChunk(orgId, jobId, 'person', 0, personChunk0, 0, 1, 2, 2);
      await stageChunk(orgId, jobId, 'person', 1, personChunk1Initial, 1, 1, 2, 2);
      await stageChunk(orgId, jobId, 'deal', 0, dealChunk0, 0, 1, 2, 2);
      await stageChunk(orgId, jobId, 'deal', 1, dealChunk1Initial, 1, 1, 2, 2);

      const initPlan = await apiJson(`/v1/migrations/jobs/${jobId}/plan`, { method: 'POST', headers: hdrs, body: '{}' });
      assert.equal(initPlan.status, 200);

      // Commit company[0] + person[0] (2 chunks) -> job is now 'partial' with persisted job_wide_guards
      const part1 = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ expected_plan_sha256: initPlan.json.plan.plan_sha256, chunk_limit: 2 }),
      });
      assert.equal(part1.status, 200, JSON.stringify(part1.json));
      assert.equal(part1.json.job.status, 'partial');

      // Re-stage person[1] (withdrawing Clara) and deal[1] (conflicting dl_rs_1) while in 'partial' state!
      await stageChunk(orgId, jobId, 'person', 1, personChunk1Updated, 1, 1, 2, 2);
      await stageChunk(orgId, jobId, 'deal', 1, dealChunk1Updated, 1, 1, 2, 2);

      // Re-plan in 'partial' state MUST recompute job_wide_guards cleanly
      const midPlan = await apiJson(`/v1/migrations/jobs/${jobId}/plan`, { method: 'POST', headers: hdrs, body: '{}' });
      assert.equal(midPlan.status, 200, JSON.stringify(midPlan.json));
      assert.equal(midPlan.json.plan.would_create.deal, 0, 'Contradictory dl_rs_1 across deal chunks 0 & 1 MUST NOT plan to create');
      assert.equal(midPlan.json.plan.estimated_counts.deal.rejected, 2);
      assert.ok(midPlan.json.plan.suppressed_emails.includes('clara@restage.example'));

      // Commit next chunk (person[1]) with expected_plan_sha256 -> MUST NOT fail with 409 PLAN_HASH_MISMATCH!
      const part2 = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ expected_plan_sha256: midPlan.json.plan.plan_sha256, chunk_limit: 1 }),
      });
      assert.equal(part2.status, 200, `Expected 200 (0 PLAN_HASH_MISMATCH), got ${part2.status}: ${JSON.stringify(part2.json)}`);
      assert.equal(part2.json.job.status, 'partial');

      // Commit remaining deal chunks one by one via plan-then-commit
      const dealPlan = await apiJson(`/v1/migrations/jobs/${jobId}/plan`, { method: 'POST', headers: hdrs, body: '{}' });
      assert.equal(dealPlan.status, 200);
      const part3 = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ expected_plan_sha256: dealPlan.json.plan.plan_sha256, chunk_limit: 1 }),
      });
      assert.equal(part3.status, 200, JSON.stringify(part3.json));
      const part4 = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ chunk_limit: 1 }),
      });
      assert.equal(part4.status, 200, JSON.stringify(part4.json));
      assert.equal(part4.json.remaining_chunks, 0);

      await withOrgRead(appPool, orgId, async (client) => {
        const clara = (
          await client.query(`SELECT consent_state FROM public.crm_people WHERE primary_email_norm = 'clara@restage.example'`)
        ).rows[0];
        assert.equal(clara?.consent_state, 'withdrawn', 'Late-staged person[1] withdrawal MUST flip committed Clara to withdrawn');
        const sup = (
          await client.query(`SELECT email_norm FROM public.crm_email_suppressions WHERE email_norm = 'clara@restage.example'`)
        ).rows;
        assert.equal(sup.length, 1, 'Late-staged person[1] withdrawal MUST record suppression');
        const deals = (await client.query(`SELECT id FROM public.crm_deals WHERE archived_at IS NULL`)).rows;
        assert.equal(deals.length, 0, 'Contradictory deal dl_rs_1 MUST be rejected across both chunks');
      });
    });

    it('P0-2 regression: full commit vs chunk_limit=1 produce IDENTICAL last-non-null title, non-owner company/contact associations, and active-chunk-scoped intermediate suppressions', async () => {
      const companyCsv = [
        'Record ID,Company name,Company Domain Name',
        'co_m_1,Acme Corp,acme.example',
      ].join('\n');
      // Chunk 0 has Jane with Title=Manager and NO company; Chunk 1 updates Jane to Title=VP Sales + company_domain=acme.example
      // AND introduces unrelated withdrawn contact Dave (dave@acme.example) ONLY in chunk 1!
      const personHeader = 'Record ID,First Name,Last Name,Email,Job Title,company_domain,Unsubscribed from all email';
      const personChunk0 = `${personHeader}\npe_m_1,Jane,Doe,jane@personal.example,Manager,,false`;
      const personChunk1 = [
        personHeader,
        'pe_m_1,Jane,Doe,jane@personal.example,VP Sales,acme.example,false',
        'pe_m_2,Dave,Optout,dave@acme.example,Director,acme.example,true',
      ].join('\n');
      // Deal chunk 0 has Amount=500 and NO company/contact; Deal chunk 1 supplies Currency=USD + company_domain + contact_email!
      const dealHeader = 'Record ID,Deal Name,Amount,Currency,Deal Stage,company_domain,contact_email';
      const dealChunk0 = `${dealHeader}\ndl_m_1,Acme Enterprise,500,,proposal,,`;
      const dealChunk1 = `${dealHeader}\ndl_m_1,Acme Enterprise,,USD,proposal,acme.example,jane@personal.example`;

      const runScenario = async (orgId, mode) => {
        await ensurePipeline(orgId);
        const hdrs = headersForOrg(orgId);
        const jobId = (
          await apiJson('/v1/migrations/jobs', {
            method: 'POST',
            headers: hdrs,
            body: JSON.stringify({ source: 'hubspot', options: { dedupe_strategy: 'update' } }),
          })
        ).json.job.id;

        await stageChunk(orgId, jobId, 'company', 0, companyCsv, 0, 1, 1, 1);
        await stageChunk(orgId, jobId, 'person', 0, personChunk0, 0, 1, 2, 3);
        await stageChunk(orgId, jobId, 'person', 1, personChunk1, 1, 2, 2, 3);
        await stageChunk(orgId, jobId, 'deal', 0, dealChunk0, 0, 1, 2, 2);
        await stageChunk(orgId, jobId, 'deal', 1, dealChunk1, 1, 1, 2, 2);

        const planRes = await apiJson(`/v1/migrations/jobs/${jobId}/plan`, { method: 'POST', headers: hdrs, body: '{}' });
        assert.equal(planRes.status, 200, JSON.stringify(planRes.json));

        let finalCommit = null;
        if (mode === 'full') {
          const res = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
            method: 'POST',
            headers: hdrs,
            body: JSON.stringify({ expected_plan_sha256: planRes.json.plan.plan_sha256 }),
          });
          assert.equal(res.status, 200, JSON.stringify(res.json));
          finalCommit = res.json;
        } else {
          for (let step = 1; step <= 5; step += 1) {
            const res = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
              method: 'POST',
              headers: hdrs,
              body: JSON.stringify(
                step === 1
                  ? { chunk_limit: 1, expected_plan_sha256: planRes.json.plan.plan_sha256 }
                  : { chunk_limit: 1 },
              ),
            });
            assert.equal(res.status, 200, `Step ${step} failed: ${JSON.stringify(res.json)}`);
            if (step === 1) {
              // Company chunk 0 only -> MUST NOT report future person chunk 1's dave@acme.example
              assert.deepEqual(res.json.reconciliation.withdrawn_addresses.suppressed_emails, []);
            }
            if (step === 2) {
              // Person chunk 0 only (Jane, not Dave) -> MUST NOT report future chunk 1's dave@acme.example yet!
              assert.equal(
                res.json.reconciliation.withdrawn_addresses.suppressed_emails.includes('dave@acme.example'),
                false,
                'Intermediate chunk 0 reconciliation MUST NOT leak future chunk 1 withdrawn email dave@acme.example',
              );
            }
            if (step === 3) {
              // Person chunk 1 committed -> NOW dave@acme.example MUST be reported!
              assert.deepEqual(res.json.reconciliation.withdrawn_addresses.suppressed_emails, ['dave@acme.example']);
            }
            finalCommit = res.json;
          }
        }
        assert.equal(finalCommit.remaining_chunks, 0);

        return withOrgRead(appPool, orgId, async (client) => {
          const jane = (
            await client.query(
              `SELECT p.title, p.primary_email_norm, c.domain_norm AS company_domain
               FROM public.crm_people p
               LEFT JOIN public.crm_companies c ON c.id = p.company_id
               WHERE p.primary_email_norm = 'jane@personal.example'`,
            )
          ).rows[0];
          const deal = (
            await client.query(
              `SELECT d.title, d.amount_cents::int AS amount_cents, d.currency,
                      c.domain_norm AS company_domain, p.primary_email_norm AS contact_email
               FROM public.crm_deals d
               LEFT JOIN public.crm_companies c ON c.id = d.company_id
               LEFT JOIN public.crm_people p ON p.id = d.primary_person_id
               WHERE d.custom_fields->'external_refs'->>'hubspot_id' = 'dl_m_1'`,
            )
          ).rows[0];
          return {
            jane,
            deal,
            suppressedEmails: finalCommit.reconciliation.withdrawn_addresses.suppressed_emails,
          };
        });
      };

      const fullState = await runScenario(`org_w17a_m_full_${suffix}`, 'full');
      const stepState = await runScenario(`org_w17a_m_step_${suffix}`, 'step');

      assert.equal(fullState.jane?.title, 'VP Sales');
      assert.equal(fullState.jane?.company_domain, 'acme.example');
      assert.equal(fullState.deal?.amount_cents, 50000);
      assert.equal(fullState.deal?.currency, 'USD');
      assert.equal(fullState.deal?.company_domain, 'acme.example');
      assert.equal(fullState.deal?.contact_email, 'jane@personal.example');
      assert.deepEqual(stepState, fullState, 'chunk_limit=1 MUST match full commit identically for title, associations, and suppressions');
    });

    it('P0-2 compliance regression: restaging chunk 1 with Unsubscribed=true after blank chunk 0 withdraws crm_people, suppresses primary+secondary emails, stops active+paused cadences, and expires pending proposals', async () => {
      const orgId = `org_w17a_p02_blank_restage_${suffix}`;
      await ensurePipeline(orgId);
      const hdrs = headersForOrg(orgId);

      const personHeader = 'Record ID,First Name,Last Name,Email,Unsubscribed from all email';
      // Chunk 0 has BLANK Unsubscribed cell ("") so consent_state is unknown and consent_not_opted_out is undefined
      const personChunk0 = [
        personHeader,
        'pe_rs_1,Clara,Restage,clara@restage.example,',
        'pe_rs_2,Sara,Restage,sara@restage.example,',
        'pe_rs_3,NoEmail,Restage,,',
      ].join('\n');
      const personChunk1Initial = [
        personHeader,
        'pe_rs_4,Dan,Restage,dan@restage.example,',
        'pe_rs_5,Eva,Restage,eva@restage.example,',
        'pe_rs_6,Fox,Restage,fox@restage.example,',
      ].join('\n');
      // Restaged chunk 1 withdraws:
      // - Clara on the same email
      // - Sara on a NEW secondary email for the same Record ID
      // - NoEmail (committed without email) on a brand-new email for the same Record ID
      const personChunk1Updated = [
        personHeader,
        'pe_rs_1,Clara,Restage,clara@restage.example,true',
        'pe_rs_2,Sara,Restage,sara.alt@restage.example,true',
        'pe_rs_3,NoEmail,Restage,noemail.alt@restage.example,true',
      ].join('\n');

      const jobId = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: hdrs,
          body: JSON.stringify({ source: 'hubspot', options: { dedupe_strategy: 'update' } }),
        })
      ).json.job.id;

      await stageChunk(orgId, jobId, 'person', 0, personChunk0, 0, 3, 2, 6);
      await stageChunk(orgId, jobId, 'person', 1, personChunk1Initial, 3, 3, 2, 6);

      const initPlan = await apiJson(`/v1/migrations/jobs/${jobId}/plan`, { method: 'POST', headers: hdrs, body: '{}' });
      assert.equal(initPlan.status, 200, JSON.stringify(initPlan.json));

      // Commit person[0] -> job is 'partial'; Clara, Sara, and NoEmail are committed with consent_state='unknown'
      const part1 = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ expected_plan_sha256: initPlan.json.plan.plan_sha256, chunk_limit: 1 }),
      });
      assert.equal(part1.status, 200, JSON.stringify(part1.json));
      assert.equal(part1.json.job.status, 'partial');

      // Seed active + paused cadences and a pending outbound proposal for committed Clara and Sara
      const seeded = await withOrgTx(appPool, orgId, async (client) => {
        const people = (
          await client.query(
            `SELECT id, primary_email_norm, consent_state, custom_fields->'external_refs'->>'hubspot_id' AS ext_id
             FROM public.crm_people
             WHERE archived_at IS NULL
             ORDER BY ext_id ASC`,
          )
        ).rows;
        assert.equal(people.length, 3);
        const clara = people.find((r) => r.ext_id === 'pe_rs_1');
        const sara = people.find((r) => r.ext_id === 'pe_rs_2');
        const noEmail = people.find((r) => r.ext_id === 'pe_rs_3');
        assert.equal(clara?.consent_state, 'unknown');
        assert.equal(sara?.consent_state, 'unknown');
        assert.equal(noEmail?.consent_state, 'unknown');
        assert.equal(noEmail?.primary_email_norm, null);

        const mb = (
          await client.query(
            `INSERT INTO public.crm_mailboxes (org_id, owner_id, provider, email_address, status, daily_send_cap)
             VALUES ($1, 'founder_operator', 'gmail', 'rep@restage.example', 'active', 50)
             RETURNING id`,
            [orgId],
          )
        ).rows[0];
        const claraActiveRun = (
          await client.query(
            `INSERT INTO public.crm_cadence_runs
               (org_id, cadence_slug, mailbox_id, person_id, status, current_step, steps_json, next_run_at, started_by)
             VALUES ($1, 'restage_seq_active', $2, $3, 'active', 0, $4::jsonb, now() + interval '1 hour', 'founder_operator')
             RETURNING id`,
            [orgId, mb.id, clara.id, JSON.stringify([{ delay_hours: 1, subject: 'Hi', body_text: 'Hello' }])],
          )
        ).rows[0];
        const claraPausedRun = (
          await client.query(
            `INSERT INTO public.crm_cadence_runs
               (org_id, cadence_slug, mailbox_id, person_id, status, current_step, steps_json, next_run_at, started_by)
             VALUES ($1, 'restage_seq_paused', $2, $3, 'paused', 0, $4::jsonb, now() + interval '2 hours', 'founder_operator')
             RETURNING id`,
            [orgId, mb.id, clara.id, JSON.stringify([{ delay_hours: 1, subject: 'Hi', body_text: 'Hello' }])],
          )
        ).rows[0];
        const saraPausedRun = (
          await client.query(
            `INSERT INTO public.crm_cadence_runs
               (org_id, cadence_slug, mailbox_id, person_id, status, current_step, steps_json, next_run_at, started_by)
             VALUES ($1, 'restage_seq_sara', $2, $3, 'paused', 0, $4::jsonb, now() + interval '2 hours', 'founder_operator')
             RETURNING id`,
            [orgId, mb.id, sara.id, JSON.stringify([{ delay_hours: 1, subject: 'Hi', body_text: 'Hello' }])],
          )
        ).rows[0];
        const claraProp = (
          await client.query(
            `INSERT INTO public.crm_agent_proposals
               (org_id, kind, intent, risk, confidence_bps, object_slug, record_id, person_id, headline, rationale, payload_json, status)
             VALUES ($1, 'reply_response', 'follow_up', 'standard', 8000, 'person', $2, $2, 'Follow up Clara', 'Pending', '{"from_email":"clara@restage.example"}'::jsonb, 'pending')
             RETURNING id`,
            [orgId, clara.id],
          )
        ).rows[0];
        return {
          claraActiveRunId: claraActiveRun.id,
          claraPausedRunId: claraPausedRun.id,
          saraPausedRunId: saraPausedRun.id,
          claraPropId: claraProp.id,
        };
      });

      // Restage person[1] while in 'partial' state with Unsubscribed=true
      await stageChunk(orgId, jobId, 'person', 1, personChunk1Updated, 3, 3, 2, 6);

      const midPlan = await apiJson(`/v1/migrations/jobs/${jobId}/plan`, { method: 'POST', headers: hdrs, body: '{}' });
      assert.equal(midPlan.status, 200, JSON.stringify(midPlan.json));
      assert.deepEqual(
        [...(midPlan.json.plan.suppressed_emails ?? [])].sort(),
        ['clara@restage.example', 'noemail.alt@restage.example', 'sara.alt@restage.example', 'sara@restage.example'],
      );

      // Commit person[1]
      const part2 = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ expected_plan_sha256: midPlan.json.plan.plan_sha256 }),
      });
      assert.equal(part2.status, 200, JSON.stringify(part2.json));
      assert.equal(part2.json.remaining_chunks, 0);
      assert.deepEqual(
        [...(part2.json.reconciliation.withdrawn_addresses?.suppressed_emails ?? [])].sort(),
        ['clara@restage.example', 'noemail.alt@restage.example', 'sara.alt@restage.example', 'sara@restage.example'],
      );

      // Verify PostgreSQL actually persisted consent_state='withdrawn', suppressions, stopped cadences, and expired proposal!
      await withOrgRead(appPool, orgId, async (client) => {
        const people = (
          await client.query(
            `SELECT custom_fields->'external_refs'->>'hubspot_id' AS ext_id, primary_email_norm, consent_state
             FROM public.crm_people
             WHERE archived_at IS NULL
             ORDER BY ext_id ASC`,
          )
        ).rows;
        assert.deepEqual(people, [
          { ext_id: 'pe_rs_1', primary_email_norm: 'clara@restage.example', consent_state: 'withdrawn' },
          { ext_id: 'pe_rs_2', primary_email_norm: 'sara@restage.example', consent_state: 'withdrawn' },
          { ext_id: 'pe_rs_3', primary_email_norm: null, consent_state: 'withdrawn' },
        ]);

        const suppressions = (
          await client.query(
            `SELECT email_norm, status
             FROM public.crm_email_suppressions
             ORDER BY email_norm ASC`,
          )
        ).rows;
        assert.deepEqual(suppressions, [
          { email_norm: 'clara@restage.example', status: 'suppressed' },
          { email_norm: 'noemail.alt@restage.example', status: 'suppressed' },
          { email_norm: 'sara.alt@restage.example', status: 'suppressed' },
          { email_norm: 'sara@restage.example', status: 'suppressed' },
        ]);

        const runs = (
          await client.query(
            `SELECT id, status, stopped_reason
             FROM public.crm_cadence_runs
             WHERE id = ANY($1::uuid[])
             ORDER BY cadence_slug ASC`,
            [[seeded.claraActiveRunId, seeded.claraPausedRunId, seeded.saraPausedRunId]],
          )
        ).rows;
        assert.equal(runs.length, 3);
        for (const r of runs) {
          assert.equal(r.status, 'stopped_consent', `Cadence ${r.id} MUST be stopped_consent, got ${r.status}`);
          assert.equal(r.stopped_reason, 'incumbent_migration_conflict_suppression');
        }

        const prop = (
          await client.query(`SELECT status FROM public.crm_agent_proposals WHERE id = $1`, [seeded.claraPropId])
        ).rows[0];
        assert.equal(prop?.status, 'expired');
      });
    });
  },
);
