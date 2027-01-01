import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  bootstrapWorkspace,
  createCrmPool,
  CrmRepository,
  withOrgReadQuery,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { runChunkedCsvIngest } from '@archwayai/crm-workers';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

const TOKEN = 'tok_r8_live_pg_test_secret_32_bytes_min';

function getCurrentUtcQuarter() {
  const now = new Date();
  const q = Math.floor(now.getUTCMonth() / 3) + 1;
  return `${now.getUTCFullYear()}-Q${q}`;
}

describe('Round 8 P1-1, P1-2, P1-3 live PostgreSQL 18 behavioral verification', () => {
  if (!ADMIN_URL) {
    if (REQUIRE_PG) {
      it('requires CRM_TEST_DATABASE_URL when CRM_REQUIRE_PG=1', () => {
        assert.fail('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      });
    } else {
      it.skip('skipped (set CRM_TEST_DATABASE_URL to run live PostgreSQL 18 tests)', () => {});
    }
    return;
  }

  const dbName = `crm_r8_w9c_${randomBytes(4).toString('hex')}`;
  const appRole = `crm_r8_app_${randomBytes(4).toString('hex')}`;
  const appPassword = `r8_pw_${randomBytes(16).toString('hex')}`;
  let serverPool;
  let adminPool;
  let pool;
  let repo;
  let app;

  const makeHeaders = (orgId) => ({
    authorization: `Bearer ${TOKEN}`,
    'x-archway-org-id': orgId,
    'x-archway-actor-id': 'usr_founder',
    'x-archway-role': 'admin',
    'content-type': 'application/json',
  });

  const api = async (orgId, method, path, body) => {
    const res = await app.fetch(
      new Request(`http://local${path}`, {
        method,
        headers: makeHeaders(orgId),
        body: body !== undefined ? JSON.stringify(body) : undefined,
      }),
    );
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  };

  async function bootstrapOrg(orgId) {
    const boot = await bootstrapWorkspace(pool, {
      orgId,
      env: { CRM_SEED_DEMO_RECORDS: '0' },
    });
    assert.equal(boot.ok, true);
  }

  before(async () => {
    serverPool = createCrmPool(ADMIN_URL, { max: 2, pipeline: false });
    serverPool.on('error', () => {});
    await serverPool.query(`CREATE DATABASE ${dbName}`);
    const dbUrl = new URL(ADMIN_URL);
    dbUrl.pathname = `/${dbName}`;
    adminPool = createCrmPool(dbUrl.toString(), { max: 4, pipeline: false });
    adminPool.on('error', () => {});
    await applyCrmMigrations(adminPool, { appRole, appPassword });

    const appUrl = new URL(dbUrl.toString());
    appUrl.username = appRole;
    appUrl.password = appPassword;
    pool = createCrmPool(appUrl.toString(), { max: 8, pipeline: false });
    pool.on('error', () => {});

    repo = new CrmRepository(pool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archway.example',
      replyToDomain: 'inbound.archway.example',
      replySigningSecret: 'r8_live_reply_secret_32_bytes_minimum',
      portalSigningSecret: 'r8_live_portal_secret_32_bytes_minimum',
      auth: { standaloneToken: TOKEN, defaultOrgId: 'org_r8_default' },
    });
    app = created.app;
  });

  after(async () => {
    await pool?.end().catch(() => {});
    await adminPool?.end().catch(() => {});
    if (serverPool) {
      await serverPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
      await serverPool.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
      await serverPool.end().catch(() => {});
    }
  });

  it('P1-1 live PG18: historical won deals land in source quarter or unattributedWonCents, never fabricating current-quarter revenue, and re-import repairs undated wins', async () => {
    const orgId = `org_r8_won_${randomBytes(4).toString('hex')}`;
    await bootstrapOrg(orgId);
    const currentQuarter = getCurrentUtcQuarter();
    assert.notEqual(currentQuarter, '2024-Q4');

    // 1. Historical HubSpot won deal with US 12/31/2024 close date -> dry-run preview & commit -> 2024-Q4 (NOT current quarter)
    const datedCsv = [
      'Record ID,Deal Name,Amount,Deal Stage,Close Date',
      '8,Annual,50000,Closed Won,12/31/2024',
    ].join('\n');

    const dryDated = await api(orgId, 'POST', '/v1/import/migrate', {
      source: 'hubspot',
      deals_csv: datedCsv,
      dry_run: true,
    });
    assert.equal(dryDated.status, 200, JSON.stringify(dryDated.json));
    assert.deepEqual(dryDated.json.won_revenue_by_quarter, { '2024-Q4': { USD: 5_000_000 } });
    assert.equal(dryDated.json.unattributed_won_cents, 0);

    const commitDated = await api(orgId, 'POST', '/v1/import/migrate', {
      source: 'hubspot',
      deals_csv: datedCsv,
      dry_run: false,
    });
    assert.equal(commitDated.status, 201, JSON.stringify(commitDated.json));
    assert.equal(commitDated.json.imported.deals, 1);

    const fc2024Q4Before = await api(orgId, 'GET', '/v1/forecast?quarter=2024-Q4');
    assert.equal(fc2024Q4Before.status, 200);
    assert.equal(fc2024Q4Before.json.forecast.totals.closed_won_cents, 5_000_000);
    assert.equal(fc2024Q4Before.json.forecast.totals.unattributed_won_cents, 0);

    const fcNowAfterDated = await api(orgId, 'GET', `/v1/forecast?quarter=${currentQuarter}`);
    assert.equal(fcNowAfterDated.status, 200);
    assert.equal(fcNowAfterDated.json.forecast.totals.closed_won_cents, 0);

    // 2. Historical won deal with BLANK Close Date -> won_at=NULL, close_date=NULL -> unattributedWonCents (current quarter stays 0!)
    const undatedCsv = [
      'Record ID,Deal Name,Amount,Deal Stage,Close Date',
      '9,Undated Legacy Win,40000,Closed Won,',
    ].join('\n');

    const dryUndated = await api(orgId, 'POST', '/v1/import/migrate', {
      source: 'hubspot',
      deals_csv: undatedCsv,
      dry_run: true,
    });
    assert.equal(dryUndated.status, 200);
    assert.deepEqual(dryUndated.json.won_revenue_by_quarter, { unattributed: { USD: 4_000_000 } });
    assert.equal(dryUndated.json.unattributed_won_cents, 4_000_000);

    const commitUndated = await api(orgId, 'POST', '/v1/import/migrate', {
      source: 'hubspot',
      deals_csv: undatedCsv,
      dry_run: false,
    });
    assert.equal(commitUndated.status, 201);

    const deal9Before = await withOrgReadQuery(
      pool,
      orgId,
      `SELECT title, status, close_date::text, won_at FROM public.crm_deals WHERE custom_fields->'external_refs'->>'hubspot_id' = '9'`,
    );
    assert.equal(deal9Before.rows.length, 1);
    assert.equal(deal9Before.rows[0].status, 'won');
    assert.equal(deal9Before.rows[0].close_date, null);
    assert.equal(deal9Before.rows[0].won_at, null);

    const fcNowAfterUndated = await api(orgId, 'GET', `/v1/forecast?quarter=${currentQuarter}`);
    assert.equal(fcNowAfterUndated.status, 200);
    assert.equal(fcNowAfterUndated.json.forecast.totals.closed_won_cents, 0, 'Undated historical win MUST NOT fabricate current-quarter revenue');
    assert.equal(fcNowAfterUndated.json.forecast.totals.unattributed_won_cents, 4_000_000);

    // 3. Re-importing deal 9 with 2024-12-31 repairs won_at -> moves from unattributedWonCents into 2024-Q4
    const repairedCsv = [
      'Record ID,Deal Name,Amount,Deal Stage,Close Date',
      '9,Undated Legacy Win,40000,Closed Won,2024-12-31',
    ].join('\n');
    const commitRepair = await api(orgId, 'POST', '/v1/import/migrate', {
      source: 'hubspot',
      deals_csv: repairedCsv,
      dry_run: false,
    });
    assert.equal(commitRepair.status, 201);
    assert.equal(commitRepair.json.updated.deals, 1);
    assert.deepEqual(commitRepair.json.won_revenue_by_quarter, { '2024-Q4': { USD: 4_000_000 } });
    assert.equal(commitRepair.json.unattributed_won_cents, 0);

    const deal9After = await withOrgReadQuery(
      pool,
      orgId,
      `SELECT close_date::text, to_char(won_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS won_at_utc
       FROM public.crm_deals
       WHERE custom_fields->'external_refs'->>'hubspot_id' = '9'`,
    );
    assert.equal(deal9After.rows[0].close_date, '2024-12-31');
    assert.equal(deal9After.rows[0].won_at_utc, '2024-12-31T00:00:00Z');

    const fc2024Q4After = await api(orgId, 'GET', '/v1/forecast?quarter=2024-Q4');
    assert.equal(fc2024Q4After.status, 200);
    assert.equal(fc2024Q4After.json.forecast.totals.closed_won_cents, 9_000_000);
    assert.equal(fc2024Q4After.json.forecast.totals.unattributed_won_cents, 0);

    // 4. Ambiguous date 04/05/2024 in auto mode flags AMBIGUOUS_DATE_FORMAT; mdy/dmy parses deterministically
    const ambigCsv = [
      'Record ID,Deal Name,Amount,Deal Stage,Close Date',
      '10,Ambiguous Close,15000,Closed Won,04/05/2024',
    ].join('\n');
    const ambigAuto = await api(orgId, 'POST', '/v1/import/migrate', {
      source: 'hubspot',
      deals_csv: ambigCsv,
      dry_run: true,
    });
    assert.equal(ambigAuto.status, 200);
    assert.equal(ambigAuto.json.would_create.deals, 0);
    assert.equal(ambigAuto.json.conflicts[0]?.code, 'AMBIGUOUS_DATE_FORMAT');

    const ambigDmy = await api(orgId, 'POST', '/v1/import/migrate', {
      source: 'hubspot',
      deals_csv: ambigCsv,
      dry_run: false,
      date_format: 'dmy',
    });
    assert.equal(ambigDmy.status, 201);
    assert.equal(ambigDmy.json.created.deals, 1);
    assert.deepEqual(ambigDmy.json.won_revenue_by_quarter, { '2024-Q2': { USD: 1_500_000 } });

    // 5. Generic bulk CSV chunked import of undated won deal on a pipeline without a close_date stage gate
    //    leaves won_at=NULL (zero current-quarter fabrication), re-import by external_id repairs won_at,
    //    while live operational PATCH open->won STILL sets won_at=now()!
    const customPipe = await api(orgId, 'POST', '/v1/pipelines', {
      slug: 'legacy_import',
      name: 'Legacy Import',
      currency: 'USD',
      stages: [
        { slug: 'open_stage', name: 'Open', position: 0, probability_bps: 2500, stage_category: 'open' },
        { slug: 'closed_won', name: 'Closed Won', position: 1, probability_bps: 10000, stage_category: 'won' },
        { slug: 'closed_lost', name: 'Closed Lost', position: 2, probability_bps: 0, stage_category: 'lost' },
      ],
    });
    assert.equal(customPipe.status, 201, JSON.stringify(customPipe.json));

    const bulkUndatedCsv = 'external_id,title,pipeline_slug,stage_slug,status,amount,close_date\next_bulk_1,Bulk Undated Win,legacy_import,closed_won,won,12000,';
    const bulkCreate = await api(orgId, 'POST', '/v1/bulk/csv/chunked', {
      object_slug: 'deal',
      unique_field: 'external_id',
      csv_text: bulkUndatedCsv,
      chunk_size: 50,
    });
    assert.equal(bulkCreate.status, 201, JSON.stringify(bulkCreate.json));
    assert.equal(bulkCreate.json.processedRows, 1, JSON.stringify(bulkCreate.json));

    const bulkRowBefore = await withOrgReadQuery(
      pool,
      orgId,
      `SELECT id, won_at, close_date::text FROM public.crm_deals WHERE title = 'Bulk Undated Win'`,
    );
    assert.equal(bulkRowBefore.rows.length, 1);
    assert.equal(bulkRowBefore.rows[0].won_at, null);
    assert.equal(bulkRowBefore.rows[0].close_date, null);

    const fcNowAfterBulkUndated = await api(orgId, 'GET', `/v1/forecast?quarter=${currentQuarter}`);
    assert.equal(fcNowAfterBulkUndated.status, 200);
    assert.equal(fcNowAfterBulkUndated.json.forecast.totals.closed_won_cents, 0, 'Bulk CSV undated win must not fabricate current-quarter revenue');
    assert.equal(fcNowAfterBulkUndated.json.forecast.totals.unattributed_won_cents, 1_200_000);

    const bulkRepairCsv = 'external_id,title,pipeline_slug,stage_slug,status,amount,close_date\next_bulk_1,Bulk Undated Win,legacy_import,closed_won,won,12000,2024-11-15';
    const bulkRepair = await api(orgId, 'POST', '/v1/bulk/csv/chunked', {
      object_slug: 'deal',
      unique_field: 'external_id',
      csv_text: bulkRepairCsv,
      chunk_size: 50,
    });
    assert.equal(bulkRepair.status, 201, JSON.stringify(bulkRepair.json));
    assert.equal(bulkRepair.json.processedRows, 1, JSON.stringify(bulkRepair.json));

    const bulkRowAfter = await withOrgReadQuery(
      pool,
      orgId,
      `SELECT close_date::text, to_char(won_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS won_at_utc
       FROM public.crm_deals WHERE id = $1::uuid`,
      [bulkRowBefore.rows[0].id],
    );
    assert.equal(bulkRowAfter.rows[0].close_date, '2024-11-15');
    assert.equal(bulkRowAfter.rows[0].won_at_utc, '2024-11-15T00:00:00Z');

    // Live operational PATCH moving open deal -> closed_won (even with null close_date) STILL sets won_at = now()
    const openDeal = await api(orgId, 'POST', '/v1/objects/deal/records', {
      title: 'Live Operational Win',
      pipeline_slug: 'legacy_import',
      stage_slug: 'open_stage',
      amount_cents: 300_000,
      currency: 'USD',
    });
    assert.equal(openDeal.status, 201, JSON.stringify(openDeal.json));
    const liveWon = await api(orgId, 'PATCH', `/v1/objects/deal/records/${openDeal.json.record.id}`, {
      stage_slug: 'closed_won',
    });
    assert.equal(liveWon.status, 200, JSON.stringify(liveWon.json));
    assert.ok(liveWon.json.record.won_at, 'Live operational PATCH moving open deal to won must populate won_at = now()');
  });

  it('P1-2 live PG18: HubSpot internal API property headers import cleanly with JPY minor units and zero custom_fields leaks', async () => {
    const orgId = `org_r8_hs_${randomBytes(4).toString('hex')}`;
    await bootstrapOrg(orgId);

    const hsDealCsv = [
      'hs_object_id,dealname,dealstage,amount,deal_currency_code,closedate',
      '9001,Enterprise Renewal,closedwon,25000,JPY,2024-12-31',
    ].join('\n');

    const res = await api(orgId, 'POST', '/v1/import/migrate', {
      source: 'hubspot',
      deals_csv: hsDealCsv,
      dry_run: false,
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.imported.deals, 1);
    assert.deepEqual(res.json.won_revenue_by_quarter, { '2024-Q4': { JPY: 25_000 } });

    const rowRes = await withOrgReadQuery(
      pool,
      orgId,
      `SELECT title, status, stage_slug, currency, amount_cents::text, close_date::text,
              to_char(won_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS won_at_utc,
              custom_fields
       FROM public.crm_deals`,
    );
    assert.equal(rowRes.rows.length, 1);
    const deal = rowRes.rows[0];
    assert.equal(deal.title, 'Enterprise Renewal');
    assert.equal(deal.status, 'won');
    assert.equal(deal.stage_slug, 'closed_won');
    assert.equal(deal.currency, 'JPY');
    assert.equal(Number(deal.amount_cents), 25_000);
    assert.equal(deal.close_date, '2024-12-31');
    assert.equal(deal.won_at_utc, '2024-12-31T00:00:00Z');
    assert.deepEqual(deal.custom_fields, { external_refs: { hubspot_id: '9001' } });
  });

  it('P1-3 live PG18: 251-row create-only import interrupted after chunk 0 surfaces via GET /v1/bulk/csv/manifests and resumes with exact 251 rows (zero duplicates)', async () => {
    const orgId = `org_r8_res_${randomBytes(4).toString('hex')}`;
    await bootstrapOrg(orgId);

    const lines = ['title,amount,stage_slug'];
    for (let i = 1; i <= 251; i += 1) {
      lines.push(`Create-Only Deal ${String(i).padStart(3, '0')},${1000 + i},qualification`);
    }
    const csvText = lines.join('\n');
    const fileSha256 = createHash('sha256').update(csvText, 'utf8').digest('hex');

    const actorCtx = {
      orgId,
      actorId: 'usr_founder',
      actorKind: 'person',
      sourceKind: 'bulk',
      role: 'admin',
    };

    // 1. Interrupt after chunk 0 (250 rows) commits by failing inside chunk 1 tx
    await assert.rejects(
      () =>
        runChunkedCsvIngest(
          { pool, repo },
          actorCtx,
          {
            objectSlug: 'deal',
            uniqueField: 'none',
            csvText,
            chunkSize: 250,
            fileSha256,
            onChunkAfterRowRecordingTx: (chunkIndex) =>
              chunkIndex === 1
                ? async () => {
                    throw new Error(`simulated_browser_disconnect_${randomUUID()}`);
                  }
                : undefined,
          },
        ),
      /simulated_browser_disconnect/,
    );

    const countAfterCrash = await withOrgReadQuery(
      pool,
      orgId,
      `SELECT count(*)::int AS cnt FROM public.crm_deals`,
    );
    assert.equal(countAfterCrash.rows[0].cnt, 250, 'Chunk 0 (250 rows) must be durably committed');

    // 2. Browser reload queries GET /v1/bulk/csv/manifests?file_sha256=... and discovers exact incomplete manifest
    const listBefore = await api(
      orgId,
      'GET',
      `/v1/bulk/csv/manifests?object_slug=deal&unique_field=none&file_sha256=${fileSha256}`,
    );
    assert.equal(listBefore.status, 200, JSON.stringify(listBefore.json));
    assert.equal(listBefore.json.ok, true);
    assert.equal(listBefore.json.manifests.length, 1);
    const manifest = listBefore.json.manifests[0];
    assert.equal(manifest.status, 'partial');
    assert.equal(manifest.object_slug, 'deal');
    assert.equal(manifest.unique_field, 'none');
    assert.equal(manifest.file_sha256, fileSha256);
    assert.equal(Number(manifest.total_source_rows), 251);
    assert.equal(Number(manifest.total_chunks), 2);
    assert.deepEqual(manifest.committed_chunks_json, [0]);

    // 3. Resume via POST /v1/bulk/csv/chunked using the recovered manifest_id -> skips chunk 0, commits chunk 1
    const resumed = await api(orgId, 'POST', '/v1/bulk/csv/chunked', {
      object_slug: 'deal',
      unique_field: 'none',
      csv_text: csvText,
      chunk_size: 250,
      manifest_id: manifest.id,
      file_sha256: fileSha256,
      resume: true,
    });
    assert.equal(resumed.status, 201, JSON.stringify(resumed.json));
    assert.equal(resumed.json.manifestId, manifest.id);
    assert.equal(resumed.json.resumed, true);
    assert.equal(resumed.json.resumedChunks, 1);
    assert.equal(resumed.json.chunksProcessed, 1);
    assert.equal(resumed.json.status, 'completed');
    assert.equal(resumed.json.reconciliation.balanced, true);
    assert.equal(resumed.json.reconciliation.created, 251);
    assert.equal(resumed.json.reconciliation.unconfirmed, 0);

    // 4. Verify EXACT 251 rows in DB (ZERO duplicates!)
    const countAfterResume = await withOrgReadQuery(
      pool,
      orgId,
      `SELECT count(*)::int AS cnt FROM public.crm_deals`,
    );
    assert.equal(countAfterResume.rows[0].cnt, 251, 'Resumed create-only import must have EXACTLY 251 rows (zero duplicates)');

    // 5. Completed manifest no longer returned by GET /v1/bulk/csv/manifests
    const listAfter = await api(
      orgId,
      'GET',
      `/v1/bulk/csv/manifests?file_sha256=${fileSha256}`,
    );
    assert.equal(listAfter.status, 200);
    assert.deepEqual(listAfter.json.manifests, []);
  });
});
