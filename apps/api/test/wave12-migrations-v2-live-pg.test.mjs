import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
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

function makeDbUrl(baseUrl, dbName, creds) {
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  if (creds) {
    u.username = creds.user;
    u.password = creds.password;
  }
  return u.toString();
}

function createMockActionLedger() {
  let seq = 0;
  const warrants = new Map();
  const completed = [];
  return {
    warrants,
    completed,
    async propose(input) {
      seq += 1;
      const actionId = `act_w12a_${seq}`;
      const token = `war_v1_approved_${actionId}`;
      warrants.set(token, { actionId, action: input.action, target: input.target, subject: input.subject });
      return {
        status: 'pending_approval',
        actionId,
        approvalUrl: `https://ledger.archwayai.com/approvals/${actionId}`,
      };
    },
    async verifyWarrant(token, expectedAction, opts = {}) {
      const rec = warrants.get(token);
      if (!rec) return { valid: false, reason: 'Unknown warrant token' };
      if (expectedAction && rec.action !== expectedAction) {
        return { valid: false, reason: `Expected action ${expectedAction}, got ${rec.action}` };
      }
      if (opts.target && rec.target !== opts.target) {
        return { valid: false, reason: `Expected target ${opts.target}, got ${rec.target}` };
      }
      return { valid: true, actionId: rec.actionId, warrantToken: token };
    },
    async complete(actionId, warrantToken, outcome, providerRef) {
      const receiptId = `rcpt_${actionId}`;
      completed.push({ actionId, warrantToken, outcome, providerRef, receiptId });
      return { receiptId };
    },
  };
}

describe(
  'Wave 12A Migration v2 (chunked multi-entity, activities, custom schema, reconciliation, consent-preserving rollback, warrant gating) live PG 18.7',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const suffix = randomBytes(5).toString('hex');
    const dbName = `crm_w12a_${suffix}`;
    const appRole = `crm_app_w12a_${suffix}`;
    const appPassword = `w12a_pw_${randomBytes(16).toString('hex')}`;
    const ORG_ID = `org_w12a_${suffix}`;
    const HUMAN_TOKEN = 'wave12a_human_operator_token_32_bytes_ok';
    const AGENT_TOKEN = 'wave12a_agent_migrator_token_32_bytes_ok';

    let serverPool;
    let appPool;
    let app;
    let mockLedger;

    const humanHeaders = {
      authorization: `Bearer ${HUMAN_TOKEN}`,
      'x-archway-org-id': ORG_ID,
      'x-archway-actor-id': 'founder_operator',
      'x-archway-role': 'admin',
      'content-type': 'application/json',
    };

    const agentHeaders = {
      authorization: `Bearer ${AGENT_TOKEN}`,
      'content-type': 'application/json',
    };

    const apiJson = async (path, opts = {}) => {
      const res = await app.request(path, opts);
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = { raw: text };
      }
      return { status: res.status, headers: res.headers, json, text };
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

      mockLedger = createMockActionLedger();
      const repo = new CrmRepository(appPool);
      const created = createCrmApp({
        repo,
        ledger: mockLedger,
        mail: new SandboxMailTransport(),
        mailFrom: 'migrations@archwayai.com',
        replyToDomain: 'inbound.crm.archwayai.com',
        replySigningSecret: 'wave12a_reply_signing_secret_32_bytes_ok',
        portalSigningSecret: 'wave12a_portal_signing_secret_32_bytes_ok',
        webhookMasterSecret: 'wave12a_webhook_master_secret_32_bytes_ok',
        vaultMasterKey: 'wave12a_vault_master_key_32_bytes_ok_1234',
        auth: {
          standaloneToken: HUMAN_TOKEN,
          defaultOrgId: ORG_ID,
          verifyToken: async (token) => {
            if (token === AGENT_TOKEN) {
              return {
                orgId: ORG_ID,
                actorId: 'agent_migrator',
                actorKind: 'agent',
                sourceKind: 'api',
                role: 'admin',
                teamIds: [],
              };
            }
            return null;
          },
        },
      });
      app = created.app;

      // Seed custom enterprise pipeline so pipeline_map + stage_map work end-to-end
      const pipRes = await apiJson('/v1/pipelines', {
        method: 'POST',
        headers: humanHeaders,
        body: JSON.stringify({
          slug: 'enterprise_sales',
          name: 'Enterprise Sales',
          currency: 'USD',
          stages: [
            { slug: 'qualification', name: 'Qualification', position: 0, probability_bps: 2000, stage_category: 'open' },
            { slug: 'negotiation', name: 'Negotiation', position: 1, probability_bps: 7500, stage_category: 'open' },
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

    it('1. executes chunked HubSpot multi-entity import with activities, custom schema, SHA-256 reconciliation, post-edit 409 rollback conflict, force override, and 100% preserved suppressions', async () => {
      // Pre-seed 1 company + 1 person to prove update snapshot restoration AND consent preservation
      const preCoRes = await apiJson('/v1/objects/company/records', {
        method: 'POST',
        headers: humanHeaders,
        body: JSON.stringify({
          name: 'Legacy Pre-Import Co',
          domain_norm: 'existing.example',
          arr_cents: 100000,
          currency: 'USD',
        }),
      });
      assert.equal(preCoRes.status, 201);
      const existingCompanyId = preCoRes.json.record.id;

      const prePersonRes = await apiJson('/v1/objects/person/records', {
        method: 'POST',
        headers: humanHeaders,
        body: JSON.stringify({
          first_name: 'Grace',
          last_name: 'Hopper',
          primary_email_norm: 'grace@existing.example',
          title: 'Principal Engineer',
          company_id: existingCompanyId,
          consent_state: 'unknown',
        }),
      });
      assert.equal(prePersonRes.status, 201);
      const existingPersonId = prePersonRes.json.record.id;

      // Create Migration v2 job
      const jobRes = await apiJson('/v1/migrations/jobs', {
        method: 'POST',
        headers: humanHeaders,
        body: JSON.stringify({
          source: 'hubspot',
          options: {
            default_pipeline_slug: 'enterprise_sales',
            date_format: 'iso',
            preserve_custom_schema: true,
            owner_map: { hs_owner_alice: 'alice_ae' },
            pipeline_map: { 'Legacy Enterprise Pipeline': 'enterprise_sales' },
            stage_map: { 'Legal Redline': 'negotiation' },
          },
        }),
      });
      assert.equal(jobRes.status, 201, JSON.stringify(jobRes.json));
      const jobId = jobRes.json.job.id;
      assert.equal(jobRes.json.job.before_totals_json.companies, 1);
      assert.equal(jobRes.json.job.before_totals_json.people, 1);

      // Stage Companies across 2 chunks (and verify bad SHA-256 fails closed with 422 CHECKSUM_MISMATCH)
      const coChunk0 = [
        'Record ID,Name,Domain,Company Owner,Customer ARR,Currency,Segment Tier,Seat Limit,Strategic Flag,Renewal Target',
        'hs_co_1,Updated Pre-Import Co,existing.example,hs_owner_alice,2500,USD,Enterprise,150,true,2026-12-31',
      ].join('\n');
      const coChunk1 = [
        'Record ID,Name,Domain,Company Owner,Customer ARR,Currency,Segment Tier,Seat Limit,Strategic Flag,Renewal Target',
        'hs_co_2,Acme Robotics,acme-robo.example,hs_owner_alice,12000,USD,Enterprise,500,true,2027-01-15',
        'hs_co_3,Tokyo Systems,tokyo-sys.jp,hs_owner_unmapped,800000,JPY,Mid-Market,80,false,2027-03-01',
      ].join('\n');

      const badShaRes = await apiJson(`/v1/migrations/jobs/${jobId}/chunks`, {
        method: 'POST',
        headers: humanHeaders,
        body: JSON.stringify({
          entity_type: 'company',
          chunk_index: 0,
          file_sha256: '0'.repeat(64),
          row_start: 0,
          row_count: 1,
          payload_csv: coChunk0,
        }),
      });
      assert.equal(badShaRes.status, 422);
      assert.equal(badShaRes.json.error.code, 'CHECKSUM_MISMATCH');

      for (const [idx, rowStart, rowCount, csv] of [
        [0, 0, 1, coChunk0],
        [1, 1, 2, coChunk1],
      ]) {
        const stRes = await apiJson(`/v1/migrations/jobs/${jobId}/chunks`, {
          method: 'POST',
          headers: humanHeaders,
          body: JSON.stringify({
            entity_type: 'company',
            chunk_index: idx,
            file_sha256: sha256Hex(csv),
            row_start: rowStart,
            row_count: rowCount,
            payload_csv: csv,
          }),
        });
        assert.equal(stRes.status, 201, JSON.stringify(stRes.json));
      }

      // Stage People (1 updated person becoming withdrawn + 1 created withdrawn person with Billing + Backup emails + 1 active contact)
      const peopleCsv = [
        'Record ID,First Name,Last Name,Email,Billing Email,Backup Email,Job Title,Associated Company IDs,Opted Out of Email,Contact Owner',
        'hs_p_1,Grace Updated,Hopper,grace@existing.example,,,VP Engineering,hs_co_1,true,hs_owner_alice',
        'hs_p_2,Bob,Optout,bob@acme-robo.example,billing@acme-robo.example,backup@acme-robo.example,CFO,hs_co_2,true,hs_owner_alice',
        'hs_p_3,Kenji,Sato,kenji@tokyo-sys.jp,,,CTO,hs_co_3,false,hs_owner_alice',
      ].join('\n');
      const stPeople = await apiJson(`/v1/migrations/jobs/${jobId}/chunks`, {
        method: 'POST',
        headers: humanHeaders,
        body: JSON.stringify({
          entity_type: 'person',
          chunk_index: 0,
          file_sha256: sha256Hex(peopleCsv),
          row_start: 0,
          row_count: 3,
          payload_csv: peopleCsv,
        }),
      });
      assert.equal(stPeople.status, 201, JSON.stringify(stPeople.json));

      // Stage Deals (USD open via mapped pipeline+stage + JPY won zero-decimal exact units)
      const dealsCsv = [
        'Record ID,Deal Name,Pipeline,Deal Stage,Amount,Currency,Close Date,Associated Company IDs,Associated Contact IDs,Deal Owner',
        'hs_d_1,Acme Annual Platform,Legacy Enterprise Pipeline,Legal Redline,45000,USD,2026-09-30,hs_co_2,hs_p_2,hs_owner_alice',
        'hs_d_2,Tokyo Enterprise License,Legacy Enterprise Pipeline,Closed Won,1500000,JPY,2026-05-15,hs_co_3,hs_p_3,hs_owner_alice',
      ].join('\n');
      const stDeals = await apiJson(`/v1/migrations/jobs/${jobId}/chunks`, {
        method: 'POST',
        headers: humanHeaders,
        body: JSON.stringify({
          entity_type: 'deal',
          chunk_index: 0,
          file_sha256: sha256Hex(dealsCsv),
          row_start: 0,
          row_count: 2,
          payload_csv: dealsCsv,
        }),
      });
      assert.equal(stDeals.status, 201, JSON.stringify(stDeals.json));

      // Stage Activities & Tasks (note + call + email + task + 1 orphaned activity referencing missing deal d_ghost_999)
      const activitiesCsv = [
        'hs_object_id,hs_engagement_type,hs_timestamp,hs_email_subject,hs_note_body,hs_task_due_date,hs_task_status,hs_task_priority,hubspot_owner_id,associated_deal_ids,contact_email,company_domain',
        'hs_act_note_1,NOTE,2026-01-10T11:00:00Z,Security review note,Customer approved SOC2,,,normal,hs_owner_alice,hs_d_1,,',
        'hs_act_call_1,CALL,2026-01-12T15:30:00Z,Pricing call,Reviewed multi-year terms,,,normal,hs_owner_alice,,kenji@tokyo-sys.jp,',
        'hs_act_email_1,EMAIL,2026-01-14T09:15:00Z,MSA redlines,Sent redlines to legal,,,normal,hs_owner_alice,,,acme-robo.example',
        'hs_act_task_1,TASK,2026-01-15T10:00:00Z,Send countersigned order form,Upload PDF,2026-01-25,NOT_STARTED,HIGH,hs_owner_alice,hs_d_1,,',
        'hs_act_orphan_1,NOTE,2026-01-16T08:00:00Z,Ghost deal note,Should be quarantined as orphan,,,normal,hs_owner_alice,d_ghost_999,,',
      ].join('\n');
      const stAct = await apiJson(`/v1/migrations/jobs/${jobId}/chunks`, {
        method: 'POST',
        headers: humanHeaders,
        body: JSON.stringify({
          entity_type: 'activity',
          chunk_index: 0,
          file_sha256: sha256Hex(activitiesCsv),
          row_start: 0,
          row_count: 5,
          payload_csv: activitiesCsv,
        }),
      });
      assert.equal(stAct.status, 201, JSON.stringify(stAct.json));

      // Plan (dry-run)
      const planRes = await apiJson(`/v1/migrations/jobs/${jobId}/plan`, {
        method: 'POST',
        headers: humanHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(planRes.status, 200, JSON.stringify(planRes.json));
      const plan = planRes.json.plan;
      assert.equal(plan.staged_chunks, 5);
      assert.equal(plan.would_create.company, 2);
      assert.equal(plan.would_update.company, 1);
      assert.equal(plan.would_create.person, 2);
      assert.equal(plan.would_update.person, 1);
      assert.equal(plan.would_create.deal, 2);
      assert.equal(plan.would_create.activity, 3);
      assert.equal(plan.would_create.task, 1);
      assert.deepEqual(plan.unmapped_owners, ['hs_owner_unmapped']);
      assert.equal(plan.orphaned_associations.length, 1);
      assert.equal(plan.orphaned_associations[0].target_ref, 'd_ghost_999');
      assert.equal(plan.orphaned_associations[0].source_row_number, 5);
      assert.ok(plan.custom_fields_to_register.some((f) => f.slug === 'segment_tier' && f.inferred_field_type === 'select'));
      assert.ok(plan.custom_fields_to_register.some((f) => f.slug === 'seat_limit' && f.inferred_field_type === 'number'));
      assert.ok(plan.custom_fields_to_register.some((f) => f.slug === 'strategic_flag' && f.inferred_field_type === 'boolean'));
      assert.ok(plan.custom_fields_to_register.some((f) => f.slug === 'renewal_target' && f.inferred_field_type === 'date'));

      // Commit with plan_sha256
      const commitRes = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
        method: 'POST',
        headers: humanHeaders,
        body: JSON.stringify({ expected_plan_sha256: plan.plan_sha256 }),
      });
      assert.equal(commitRes.status, 200, JSON.stringify(commitRes.json));
      assert.equal(commitRes.json.job.status, 'completed');
      const rec = commitRes.json.reconciliation;
      assert.equal(rec.balanced, true, JSON.stringify(rec));
      assert.equal(rec.deltas.companies, 2);
      assert.equal(rec.deltas.people, 2);
      assert.equal(rec.deltas.deals, 2);
      assert.equal(rec.deltas.tasks, 1);
      assert.equal(rec.deal_pipeline_totals.after.open.USD, 4_500_000);
      assert.equal(rec.deal_pipeline_totals.after.won.JPY, 1_500_000);
      assert.equal(rec.withdrawn_addresses.after_suppressions, 4); // grace + bob + billing + backup
      assert.equal(rec.orphaned_associations.length, 1);
      assert.ok(rec.custom_fields_registered.length >= 4);

      // Idempotent second commit returns completed job without duplicating rows
      const recommit = await apiJson(`/v1/migrations/jobs/${jobId}/commit`, {
        method: 'POST',
        headers: humanHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(recommit.status, 200);
      assert.equal(recommit.json.job.status, 'completed');

      // Reconciliation JSON + CSV download
      const recGet = await apiJson(`/v1/migrations/jobs/${jobId}/reconciliation`, { headers: humanHeaders });
      assert.equal(recGet.status, 200);
      assert.equal(recGet.json.reconciliation.balanced, true);
      const recCsv = await apiJson(`/v1/migrations/jobs/${jobId}/reconciliation?format=csv`, { headers: humanHeaders });
      assert.equal(recCsv.status, 200);
      assert.match(recCsv.headers.get('content-type') ?? '', /text\/csv/);
      assert.match(recCsv.text, /orphaned_association,activity,5,hs_act_orphan_1,deal,d_ghost_999/);

      // Verify historical occurred_at & custom_fields registered in live Postgres
      await withOrgRead(appPool, ORG_ID, async (client) => {
        const actRow = (
          await client.query(
            `SELECT kind, summary, occurred_at::text, actor_id, source_vendor, source_external_id
             FROM public.crm_activities WHERE source_external_id = 'hs_act_note_1'`,
          )
        ).rows[0];
        assert.ok(actRow);
        assert.equal(actRow.kind, 'note');
        assert.equal(actRow.actor_id, 'alice_ae');
        assert.equal(new Date(actRow.occurred_at).toISOString(), '2026-01-10T11:00:00.000Z');

        const fieldRows = (
          await client.query(
            `SELECT slug, field_type FROM public.crm_field_definitions WHERE slug IN ('segment_tier', 'seat_limit', 'strategic_flag', 'renewal_target')`,
          )
        ).rows;
        assert.equal(fieldRows.length, 4);
      });

      // Mutate an imported company AFTER commit -> rollback without force MUST fail 409 ROLLBACK_CONFLICT
      const editRes = await apiJson(`/v1/objects/company/records/${existingCompanyId}`, {
        method: 'PATCH',
        headers: humanHeaders,
        body: JSON.stringify({ industry: 'Post-Import Manual Edit' }),
      });
      assert.equal(editRes.status, 200);

      const blockedRb = await apiJson(`/v1/migrations/jobs/${jobId}/rollback`, {
        method: 'POST',
        headers: humanHeaders,
        body: JSON.stringify({ reason: 'Attempt rollback after manual edit' }),
      });
      assert.equal(blockedRb.status, 409, JSON.stringify(blockedRb.json));
      assert.equal(blockedRb.json.error.code, 'ROLLBACK_CONFLICT');
      assert.ok(blockedRb.json.error.details.modified_record_ids.includes(existingCompanyId));

      // Force rollback succeeds atomically AND preserves 100% of suppressions + withdrawn consent!
      const forceRb = await apiJson(`/v1/migrations/jobs/${jobId}/rollback`, {
        method: 'POST',
        headers: humanHeaders,
        body: JSON.stringify({ force: true, reason: 'Force rollback verified' }),
      });
      assert.equal(forceRb.status, 200, JSON.stringify(forceRb.json));
      assert.equal(forceRb.json.rollback.status, 'rolled_back');
      assert.equal(forceRb.json.rollback.preserved_suppressions_count, 4);
      assert.ok(forceRb.json.rollback.reverted_created >= 10);
      assert.equal(forceRb.json.rollback.reverted_updated, 2);

      // Verify exact DB state post-rollback:
      // 1) Updated company restored to pre-import name & ARR; created companies deleted
      // 2) Updated person restored first_name='Grace' BUT consent_state REMAINED 'withdrawn'!
      // 3) Created withdrawn person archived with consent_state='withdrawn' intact
      // 4) ALL 4 email suppressions (grace + bob + billing + backup) remain 100% 'suppressed'!
      // 5) Created deals, activities, tasks, custom fields deleted!
      await withOrgRead(appPool, ORG_ID, async (client) => {
        const companies = (await client.query(`SELECT id, name, arr_cents::text, industry FROM public.crm_companies WHERE archived_at IS NULL`)).rows;
        assert.equal(companies.length, 1);
        assert.equal(companies[0].id, existingCompanyId);
        assert.equal(companies[0].name, 'Legacy Pre-Import Co');
        assert.equal(Number(companies[0].arr_cents), 100000);

        const grace = (await client.query(`SELECT first_name, consent_state, archived_at FROM public.crm_people WHERE id = $1`, [existingPersonId])).rows[0];
        assert.equal(grace.first_name, 'Grace');
        assert.equal(grace.consent_state, 'withdrawn', 'HARD COMPLIANCE INVARIANT: withdrawn consent must NEVER revert on rollback');
        assert.equal(grace.archived_at, null);

        const bob = (await client.query(`SELECT consent_state, archived_at FROM public.crm_people WHERE primary_email_norm = 'bob@acme-robo.example'`)).rows[0];
        assert.ok(bob);
        assert.equal(bob.consent_state, 'withdrawn');
        assert.ok(bob.archived_at !== null, 'Created withdrawn person must be archived, not active');

        const activePeople = (await client.query(`SELECT count(*)::int AS c FROM public.crm_people WHERE archived_at IS NULL`)).rows[0].c;
        assert.equal(activePeople, 1);

        const activeDeals = (await client.query(`SELECT count(*)::int AS c FROM public.crm_deals WHERE archived_at IS NULL`)).rows[0].c;
        assert.equal(activeDeals, 0);

        const tasks = (await client.query(`SELECT count(*)::int AS c FROM public.crm_tasks`)).rows[0].c;
        assert.equal(tasks, 0);

        const migActivities = (await client.query(`SELECT count(*)::int AS c FROM public.crm_activities WHERE source_vendor = 'hubspot'`)).rows[0].c;
        assert.equal(migActivities, 0);

        const customFields = (
          await client.query(
            `SELECT count(*)::int AS c FROM public.crm_field_definitions WHERE slug IN ('segment_tier', 'seat_limit', 'strategic_flag', 'renewal_target')`,
          )
        ).rows[0].c;
        assert.equal(customFields, 0);

        const suppressions = (
          await client.query(
            `SELECT email_norm, status FROM public.crm_email_suppressions ORDER BY email_norm ASC`,
          )
        ).rows;
        assert.deepEqual(
          suppressions.map((s) => `${s.email_norm}:${s.status}`),
          [
            'backup@acme-robo.example:suppressed',
            'billing@acme-robo.example:suppressed',
            'bob@acme-robo.example:suppressed',
            'grace@existing.example:suppressed',
          ],
        );
      });
    });

    it('2. supports Salesforce Tasks/Events with idempotent activity deduplication, bulk CSV manifest rollback, and agent war_v1 warrant gating', async () => {
      // Create Salesforce job
      const sfJob1 = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: humanHeaders,
          body: JSON.stringify({
            source: 'salesforce',
            options: { default_pipeline_slug: 'enterprise_sales', owner_map: { '005SF_OWNER': 'sf_rep_1' } },
          }),
        })
      ).json.job.id;

      const sfCos = 'Id,Name,Website,OwnerId\n001SF1,Salesforce Co,sf-co.example,005SF_OWNER\n';
      const sfDeals = 'Id,Name,StageName,Amount,CurrencyIsoCode,AccountId,OwnerId\n006SF1,SF Expansion,Qualification,18000,USD,001SF1,005SF_OWNER\n';
      const sfActs = [
        'Id,Subject,Description,TaskSubtype,ActivityDate,Status,Priority,OwnerId,WhatId',
        '00TSF_CALL_1,Intro Call,Spoke with VP,Call,2026-02-01,Completed,Normal,005SF_OWNER,006SF1',
        '00TSF_TASK_1,Follow up procurement,Send W9,Task,2026-02-10,Not Started,High,005SF_OWNER,001SF1',
      ].join('\n');

      for (const [et, csv] of [
        ['company', sfCos],
        ['deal', sfDeals],
        ['activity', sfActs],
      ]) {
        const res = await apiJson(`/v1/migrations/jobs/${sfJob1}/chunks`, {
          method: 'POST',
          headers: humanHeaders,
          body: JSON.stringify({
            entity_type: et,
            chunk_index: 0,
            file_sha256: sha256Hex(csv),
            row_start: 0,
            row_count: csv.trim().split('\n').length - 1,
            payload_csv: csv,
          }),
        });
        assert.equal(res.status, 201, JSON.stringify(res.json));
      }

      // Agent commit WITHOUT warrant MUST fail closed with 403 APPROVAL_REQUIRED
      const agentCommitBlocked = await apiJson(`/v1/migrations/jobs/${sfJob1}/commit`, {
        method: 'POST',
        headers: agentHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(agentCommitBlocked.status, 403, JSON.stringify(agentCommitBlocked.json));
      assert.equal(agentCommitBlocked.json.error.code, 'APPROVAL_REQUIRED');
      assert.ok(agentCommitBlocked.json.actionId);

      // Agent commit WITH pre-verified war_v1 warrant keyed by actionId succeeds!
      const commitToken = `war_v1_approved_${agentCommitBlocked.json.actionId}`;
      const agentCommitOk = await apiJson(`/v1/migrations/jobs/${sfJob1}/commit`, {
        method: 'POST',
        headers: agentHeaders,
        body: JSON.stringify({ warrant_token: commitToken }),
      });
      assert.equal(agentCommitOk.status, 200, JSON.stringify(agentCommitOk.json));
      assert.equal(agentCommitOk.json.job.status, 'completed');
      assert.equal(agentCommitOk.json.reconciliation.totals_by_entity.activity.created, 1);
      assert.equal(agentCommitOk.json.reconciliation.totals_by_entity.task.created, 1);
      assert.ok(
        mockLedger.completed.some((c) => c.actionId === agentCommitBlocked.json.actionId && c.outcome === 'succeeded'),
      );

      // Re-importing the exact same Salesforce activity external_id in a second job is idempotently skipped (0 duplicates)
      const sfJob2 = (
        await apiJson('/v1/migrations/jobs', {
          method: 'POST',
          headers: humanHeaders,
          body: JSON.stringify({ source: 'salesforce' }),
        })
      ).json.job.id;
      await apiJson(`/v1/migrations/jobs/${sfJob2}/chunks`, {
        method: 'POST',
        headers: humanHeaders,
        body: JSON.stringify({
          entity_type: 'activity',
          chunk_index: 0,
          file_sha256: sha256Hex(sfActs),
          row_start: 0,
          row_count: 2,
          payload_csv: sfActs,
        }),
      });
      const commit2 = await apiJson(`/v1/migrations/jobs/${sfJob2}/commit`, {
        method: 'POST',
        headers: humanHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(commit2.status, 200, JSON.stringify(commit2.json));
      assert.equal(commit2.json.reconciliation.totals_by_entity.activity.created, 0);
      assert.equal(commit2.json.reconciliation.totals_by_entity.activity.skipped, 1);
      assert.equal(commit2.json.reconciliation.totals_by_entity.task.created, 0);
      assert.equal(commit2.json.reconciliation.totals_by_entity.task.skipped, 1);

      // Agent rollback WITHOUT warrant MUST fail closed with 403 APPROVAL_REQUIRED
      const agentRbBlocked = await apiJson(`/v1/migrations/jobs/${sfJob1}/rollback`, {
        method: 'POST',
        headers: agentHeaders,
        body: JSON.stringify({}),
      });
      assert.equal(agentRbBlocked.status, 403, JSON.stringify(agentRbBlocked.json));
      assert.equal(agentRbBlocked.json.error.code, 'APPROVAL_REQUIRED');
      assert.ok(agentRbBlocked.json.actionId);

      // Agent rollback WITH pre-verified war_v1 warrant succeeds!
      const rbToken = `war_v1_approved_${agentRbBlocked.json.actionId}`;
      const agentRbOk = await apiJson(`/v1/migrations/jobs/${sfJob1}/rollback`, {
        method: 'POST',
        headers: agentHeaders,
        body: JSON.stringify({ warrant_token: rbToken }),
      });
      assert.equal(agentRbOk.status, 200, JSON.stringify(agentRbOk.json));
      assert.equal(agentRbOk.json.rollback.status, 'rolled_back');

      // Verify GET /v1/migrations/jobs and GET /v1/migrations/jobs/:id return job details + chunks
      const listRes = await apiJson('/v1/migrations/jobs?limit=10', { headers: humanHeaders });
      assert.equal(listRes.status, 200);
      assert.ok(listRes.json.jobs.length >= 3);

      const getJobRes = await apiJson(`/v1/migrations/jobs/${sfJob1}`, { headers: humanHeaders });
      assert.equal(getJobRes.status, 200, JSON.stringify(getJobRes.json));
      assert.equal(getJobRes.json.job.id, sfJob1);
      assert.equal(getJobRes.json.job.status, 'rolled_back');
      assert.equal(getJobRes.json.chunks.length, 3);

      // Bulk CSV Manifest Rollback (/v1/bulk/csv/manifests/:id/rollback) + agent war_v1 warrant gating + post-edit 409 conflict
      const bulkCsv = 'name,domain_norm,industry\nManifest Rollback Co,manifest-rb.example,Fintech\n';
      const bulkRes = await apiJson('/v1/bulk/csv/chunked', {
        method: 'POST',
        headers: humanHeaders,
        body: JSON.stringify({
          object_slug: 'company',
          unique_field: 'domain_norm',
          csv_text: bulkCsv,
          chunk_size: 250,
          file_sha256: sha256Hex(bulkCsv),
        }),
      });
      assert.equal(bulkRes.status, 201, JSON.stringify(bulkRes.json));
      const manifestId = bulkRes.json.manifestId;
      assert.ok(manifestId);

      // Agent manifest rollback WITHOUT warrant MUST fail closed with 403 APPROVAL_REQUIRED
      const agentManifestBlocked = await apiJson(`/v1/bulk/csv/manifests/${manifestId}/rollback`, {
        method: 'POST',
        headers: agentHeaders,
        body: JSON.stringify({ reason: 'Agent rollback without warrant' }),
      });
      assert.equal(agentManifestBlocked.status, 403, JSON.stringify(agentManifestBlocked.json));
      assert.equal(agentManifestBlocked.json.error.code, 'APPROVAL_REQUIRED');
      assert.ok(agentManifestBlocked.json.actionId);

      // Mutate imported company after bulk CSV manifest import -> rollback without force returns 409 ROLLBACK_CONFLICT
      let manifestCompanyId;
      await withOrgRead(appPool, ORG_ID, async (client) => {
        manifestCompanyId = (
          await client.query(`SELECT id FROM public.crm_companies WHERE domain_norm = 'manifest-rb.example'`)
        ).rows[0]?.id;
      });
      assert.ok(manifestCompanyId);
      const mEditRes = await apiJson(`/v1/objects/company/records/${manifestCompanyId}`, {
        method: 'PATCH',
        headers: humanHeaders,
        body: JSON.stringify({ industry: 'Post-Manifest Edit' }),
      });
      assert.equal(mEditRes.status, 200);

      const mRbConflict = await apiJson(`/v1/bulk/csv/manifests/${manifestId}/rollback`, {
        method: 'POST',
        headers: humanHeaders,
        body: JSON.stringify({ reason: 'Attempt rollback after manual edit' }),
      });
      assert.equal(mRbConflict.status, 409, JSON.stringify(mRbConflict.json));
      assert.equal(mRbConflict.json.error.code, 'ROLLBACK_CONFLICT');
      assert.ok(mRbConflict.json.error.details.modified_record_ids.includes(manifestCompanyId));

      // Agent manifest rollback WITH pre-verified war_v1 warrant + force=true succeeds!
      const manifestToken = `war_v1_approved_${agentManifestBlocked.json.actionId}`;
      const mRbRes = await apiJson(`/v1/bulk/csv/manifests/${manifestId}/rollback`, {
        method: 'POST',
        headers: agentHeaders,
        body: JSON.stringify({
          warrant_token: manifestToken,
          force: true,
          reason: 'Undo chunked CSV upload with warrant + force',
        }),
      });
      assert.equal(mRbRes.status, 200, JSON.stringify(mRbRes.json));
      assert.equal(mRbRes.json.rollback.status, 'rolled_back');
      assert.equal(mRbRes.json.rollback.reverted_created, 1);

      await withOrgRead(appPool, ORG_ID, async (client) => {
        const gone = (
          await client.query(`SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm = 'manifest-rb.example'`)
        ).rows[0].c;
        assert.equal(gone, 0);
      });
    });
  },
);
