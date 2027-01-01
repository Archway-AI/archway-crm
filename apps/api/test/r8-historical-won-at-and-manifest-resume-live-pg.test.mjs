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

    // 6. Non-bulk PATCH on an already-won undated historical deal must NEVER fabricate won_at = now()
    const undatedPatchOrg = `org_r8_patch_${randomBytes(4).toString('hex')}`;
    await bootstrapOrg(undatedPatchOrg);

    const undatedPatchCsv = [
      'Record ID,Deal Name,Amount,Deal Stage,Close Date',
      '11,Annual,35000,Closed Won,',
    ].join('\n');
    const importUndatedPatch = await api(undatedPatchOrg, 'POST', '/v1/import/migrate', {
      source: 'hubspot',
      deals_csv: undatedPatchCsv,
      dry_run: false,
    });
    assert.equal(importUndatedPatch.status, 201, JSON.stringify(importUndatedPatch.json));

    const deal11Row = await withOrgReadQuery(
      pool,
      undatedPatchOrg,
      `SELECT id, won_at, close_date::text FROM public.crm_deals WHERE custom_fields->'external_refs'->>'hubspot_id' = '11'`,
    );
    assert.equal(deal11Row.rows.length, 1);
    const deal11Id = deal11Row.rows[0].id;
    assert.equal(deal11Row.rows[0].won_at, null);

    // 6a. Renaming title on already-won undated deal keeps won_at = NULL and currentQuarter closed_won_cents === 0
    const renamedUndated = await api(undatedPatchOrg, 'PATCH', `/v1/objects/deal/records/${deal11Id}`, {
      title: 'Annual (Renamed)',
    });
    assert.equal(renamedUndated.status, 200, JSON.stringify(renamedUndated.json));
    assert.equal(renamedUndated.json.record.title, 'Annual (Renamed)');
    assert.equal(renamedUndated.json.record.won_at, null, 'Non-bulk PATCH renaming undated historical won deal must NOT fabricate won_at = now()');

    const fcNowAfterRename = await api(undatedPatchOrg, 'GET', `/v1/forecast?quarter=${currentQuarter}`);
    assert.equal(fcNowAfterRename.status, 200);
    assert.equal(fcNowAfterRename.json.forecast.totals.closed_won_cents, 0);
    assert.equal(fcNowAfterRename.json.forecast.totals.unattributed_won_cents, 3_500_000);

    // 6b. Setting close_date = '2024-12-31' via non-bulk PATCH cleanly anchors won_at to 2024-12-31T00:00:00.000Z and moves revenue to 2024-Q4
    const backfilledDate = await api(undatedPatchOrg, 'PATCH', `/v1/objects/deal/records/${deal11Id}`, {
      close_date: '2024-12-31',
    });
    assert.equal(backfilledDate.status, 200, JSON.stringify(backfilledDate.json));
    assert.equal(
      new Date(String(backfilledDate.json.record.won_at)).toISOString(),
      '2024-12-31T00:00:00.000Z',
    );

    const fc2024Q4AfterBackfill = await api(undatedPatchOrg, 'GET', '/v1/forecast?quarter=2024-Q4');
    assert.equal(fc2024Q4AfterBackfill.status, 200);
    assert.equal(fc2024Q4AfterBackfill.json.forecast.totals.closed_won_cents, 3_500_000);
    assert.equal(fc2024Q4AfterBackfill.json.forecast.totals.unattributed_won_cents, 0);

    const fcNowAfterBackfill = await api(undatedPatchOrg, 'GET', `/v1/forecast?quarter=${currentQuarter}`);
    assert.equal(fcNowAfterBackfill.status, 200);
    assert.equal(fcNowAfterBackfill.json.forecast.totals.closed_won_cents, 0);
    assert.equal(fcNowAfterBackfill.json.forecast.totals.unattributed_won_cents, 0);
  });

  it('P1-2 live PG18: HubSpot internal API property headers persist ALL structured company, contact, and deal fields (including crm_people.phones_json) without dropping or clobbering on update', async () => {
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

    // Full HubSpot company 5001, contact 3001, and deal 9002 via live POST /v1/import/migrate
    const hsCompaniesCsv = [
      'hs_object_id,name,domain,website,industry,numberofemployees,annualrevenue,city,state,country,hubspot_owner_id',
      '5001,Acme Japan,acme.jp,https://acme.jp,SaaS,240,8500000,Tokyo,Tokyo,JP,42001',
    ].join('\n');
    const hsContactsCsv = [
      'hs_object_id,firstname,lastname,email,hs_additional_emails,hs_email_optout,jobtitle,phone,mobilephone,company,associatedcompanyid,lifecyclestage,hs_lead_status,hubspot_owner_id',
      '3001,Mina,Sato,mina@acme.jp,"mina.alt@acme.jp;billing@acme.jp",true,VP Engineering,+81-3-5555-0100,+81-90-5555-0101,Acme Japan,5001,customer,CONNECTED,42001',
    ].join('\n');
    const hsFullDealCsv = [
      'hs_object_id,dealname,dealstage,amount,hs_deal_currency_code,closedate,pipeline,hubspot_owner_id,hs_deal_stage_probability,dealtype,description,associatedcompanyid,associatedcontactid',
      '9002,Expansion FY25,proposal,12000,EUR,2025-03-15,sales,42001,0.6,existingbusiness,Multi-year seat expansion,5001,3001',
    ].join('\n');

    const fullRes = await api(orgId, 'POST', '/v1/import/migrate', {
      source: 'hubspot',
      companies_csv: hsCompaniesCsv,
      people_csv: hsContactsCsv,
      deals_csv: hsFullDealCsv,
      dry_run: false,
    });
    assert.equal(fullRes.status, 201, JSON.stringify(fullRes.json));
    assert.equal(fullRes.json.imported.companies, 1);
    assert.equal(fullRes.json.imported.people, 1);
    assert.equal(fullRes.json.imported.deals, 1);

    const companyRes = await withOrgReadQuery(
      pool,
      orgId,
      `SELECT id, name, domain_norm, industry, external_refs, custom_fields
       FROM public.crm_companies
       WHERE external_refs->>'hubspot_id' = '5001'`,
    );
    assert.equal(companyRes.rows.length, 1);
    const company5001 = companyRes.rows[0];
    assert.equal(company5001.name, 'Acme Japan');
    assert.equal(company5001.domain_norm, 'acme.jp');
    assert.equal(company5001.industry, 'SaaS');
    assert.deepEqual(company5001.external_refs, { hubspot_id: '5001' });
    assert.equal(company5001.custom_fields.annual_revenue_cents, 850_000_000);
    assert.equal(company5001.custom_fields.employee_count, 240);
    assert.equal(company5001.custom_fields.city, 'Tokyo');
    assert.equal(company5001.custom_fields.state, 'Tokyo');
    assert.equal(company5001.custom_fields.country, 'JP');
    assert.equal(company5001.custom_fields.source_owner_id, '42001');

    const personRes = await withOrgReadQuery(
      pool,
      orgId,
      `SELECT id, first_name, last_name, primary_email_norm, emails_json, phones_json, title, company_id, consent_state, custom_fields
       FROM public.crm_people
       WHERE custom_fields->'external_refs'->>'hubspot_id' = '3001'`,
    );
    assert.equal(personRes.rows.length, 1);
    const person3001 = personRes.rows[0];
    assert.equal(person3001.first_name, 'Mina');
    assert.equal(person3001.last_name, 'Sato');
    assert.equal(person3001.primary_email_norm, 'mina@acme.jp');
    assert.deepEqual(person3001.emails_json, ['mina@acme.jp', 'mina.alt@acme.jp', 'billing@acme.jp']);
    assert.deepEqual(person3001.phones_json, ['+81-3-5555-0100', '+81-90-5555-0101']);
    assert.equal(person3001.title, 'VP Engineering');
    assert.equal(person3001.company_id, company5001.id);
    assert.equal(person3001.consent_state, 'withdrawn');
    assert.equal(person3001.custom_fields.lifecycle_stage, 'customer');
    assert.equal(person3001.custom_fields.lead_status, 'CONNECTED');
    assert.equal(person3001.custom_fields.source_owner_id, '42001');

    const deal9002Res = await withOrgReadQuery(
      pool,
      orgId,
      `SELECT title, stage_slug, status, currency, amount_cents::text, probability_bps, company_id, primary_person_id, custom_fields
       FROM public.crm_deals
       WHERE custom_fields->'external_refs'->>'hubspot_id' = '9002'`,
    );
    assert.equal(deal9002Res.rows.length, 1);
    const deal9002 = deal9002Res.rows[0];
    assert.equal(deal9002.title, 'Expansion FY25');
    assert.equal(deal9002.stage_slug, 'proposal');
    assert.equal(deal9002.status, 'open');
    assert.equal(deal9002.currency, 'EUR');
    assert.equal(Number(deal9002.amount_cents), 1_200_000);
    assert.equal(Number(deal9002.probability_bps), 6000);
    assert.equal(deal9002.company_id, company5001.id);
    assert.equal(deal9002.primary_person_id, person3001.id);
    assert.equal(deal9002.custom_fields.deal_type, 'existingbusiness');
    assert.equal(deal9002.custom_fields.description, 'Multi-year seat expansion');
    assert.equal(deal9002.custom_fields.source_owner_id, '42001');

    // Partial re-import UPDATE merges phones_json (deduplicated) and custom_fields without clobbering omitted attributes
    const updateRes = await api(orgId, 'POST', '/v1/import/migrate', {
      source: 'hubspot',
      companies_csv: 'hs_object_id,name,industry\n5001,Acme Japan,Enterprise SaaS',
      people_csv: 'hs_object_id,email,phone,mobilephone\n3001,mina@acme.jp,+81-3-5555-0100,+81-80-5555-0202',
      deals_csv: 'hs_object_id,dealname,amount,hs_deal_currency_code\n9002,Expansion FY25,15000,EUR',
      dry_run: false,
    });
    assert.equal(updateRes.status, 201, JSON.stringify(updateRes.json));
    assert.equal(updateRes.json.updated.companies, 1);
    assert.equal(updateRes.json.updated.people, 1);
    assert.equal(updateRes.json.updated.deals, 1);

    const companyAfterUpdate = (
      await withOrgReadQuery(
        pool,
        orgId,
        `SELECT industry, custom_fields FROM public.crm_companies WHERE id = $1::uuid`,
        [company5001.id],
      )
    ).rows[0];
    assert.equal(companyAfterUpdate.industry, 'Enterprise SaaS');
    assert.equal(companyAfterUpdate.custom_fields.employee_count, 240);
    assert.equal(companyAfterUpdate.custom_fields.city, 'Tokyo');
    assert.equal(companyAfterUpdate.custom_fields.state, 'Tokyo');
    assert.equal(companyAfterUpdate.custom_fields.country, 'JP');
    assert.equal(companyAfterUpdate.custom_fields.source_owner_id, '42001');

    const personAfterUpdate = (
      await withOrgReadQuery(
        pool,
        orgId,
        `SELECT phones_json, custom_fields FROM public.crm_people WHERE id = $1::uuid`,
        [person3001.id],
      )
    ).rows[0];
    assert.deepEqual(personAfterUpdate.phones_json, [
      '+81-3-5555-0100',
      '+81-90-5555-0101',
      '+81-80-5555-0202',
    ]);
    assert.equal(personAfterUpdate.custom_fields.lifecycle_stage, 'customer');
    assert.equal(personAfterUpdate.custom_fields.lead_status, 'CONNECTED');
    assert.equal(personAfterUpdate.custom_fields.source_owner_id, '42001');

    const dealAfterUpdate = (
      await withOrgReadQuery(
        pool,
        orgId,
        `SELECT amount_cents::text, custom_fields FROM public.crm_deals WHERE custom_fields->'external_refs'->>'hubspot_id' = '9002'`,
      )
    ).rows[0];
    assert.equal(Number(dealAfterUpdate.amount_cents), 1_500_000);
    assert.equal(dealAfterUpdate.custom_fields.deal_type, 'existingbusiness');
    assert.equal(dealAfterUpdate.custom_fields.description, 'Multi-year seat expansion');
    assert.equal(dealAfterUpdate.custom_fields.source_owner_id, '42001');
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
