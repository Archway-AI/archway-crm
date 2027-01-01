import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { Hono } from 'hono';
import { applyCrmMigrations, createCrmPool, CrmRepository } from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { parseCsvRecords, resolveEffectiveRolePolicy } from '@archwayai/crm-contracts';
import { createCrmApp } from '../dist/index.js';
import {
  formatExportCellValue,
  neutralizeExportCsvCell,
  quoteExportCsvCell,
  registerCsvExportRoutes,
} from '../dist/routes-export.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

const ORG_A = 'org_csv_export_a';
const ORG_B = 'org_csv_export_b';
const TOKEN = 'csv_export_live_admin_token';
const REP_ALICE_TOKEN = 'csv_export_rep_alice_token';
const REP_NO_READ_TOKEN = 'csv_export_no_read_token';

function parseRfc4180Rows(csvText) {
  const text = csvText.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      i += 1;
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

describe('CSV export formula neutralization & quoting unit checks', () => {
  it('neutralizes spreadsheet formula triggers and leading control characters', () => {
    assert.equal(neutralizeExportCsvCell("=CMD|'/C calc'!A0"), "'=CMD|'/C calc'!A0");
    assert.equal(neutralizeExportCsvCell('+1+1'), "'+1+1");
    assert.equal(neutralizeExportCsvCell('-2+3'), "'-2+3");
    assert.equal(neutralizeExportCsvCell('@SUM(A1:A9)'), "'@SUM(A1:A9)");
    assert.equal(neutralizeExportCsvCell('\t=1+1'), "'\t=1+1");
    assert.equal(neutralizeExportCsvCell('\r=1+1'), "'\r=1+1");
    assert.equal(neutralizeExportCsvCell('\u0000\u0007=IMPORTXML("http://x","//a")'), '\'=IMPORTXML("http://x","//a")');
    assert.equal(neutralizeExportCsvCell('  =1+1'), "'  =1+1");
    assert.equal(neutralizeExportCsvCell('Acme Corp'), 'Acme Corp');
    assert.equal(neutralizeExportCsvCell('maya@acme.example'), 'maya@acme.example');
    assert.equal(quoteExportCsvCell('Acme, "Global" Inc.'), '"Acme, ""Global"" Inc."');
  });

  it('formats date-only columns using local calendar YYYY-MM-DD without UTC offset shift', () => {
    const closeDateCol = { key: 'close_date', fieldSlug: 'close_date', label: 'close_date', money: false };
    const customDateCol = { key: 'custom:renewal_date', fieldSlug: 'renewal_date', label: 'renewal_date', money: false };
    const dateOnlyFields = new Set(['close_date', 'renewal_date']);

    // Local midnight (as node-postgres constructs DATE OID 1082 values) and late-night local time
    assert.equal(formatExportCellValue(new Date(2026, 5, 15, 0, 0, 0), closeDateCol, dateOnlyFields), '2026-06-15');
    assert.equal(formatExportCellValue(new Date(2026, 5, 15, 23, 45, 0), closeDateCol, dateOnlyFields), '2026-06-15');
    assert.equal(formatExportCellValue(new Date(2026, 0, 1, 0, 0, 0), customDateCol, dateOnlyFields), '2026-01-01');
    // Plain YYYY-MM-DD string passthrough
    assert.equal(formatExportCellValue('2026-06-15', closeDateCol, dateOnlyFields), '2026-06-15');
    assert.equal(formatExportCellValue('2026-06-15T00:00:00.000Z', closeDateCol, dateOnlyFields), '2026-06-15');
  });

  it('stops scanning pages immediately when the client disconnects via AbortSignal', async () => {
    const ac = new AbortController();
    let queryCalls = 0;
    const unitApp = new Hono();
    unitApp.use('*', async (c, next) => {
      c.set('actor', { orgId: ORG_A, actorId: 'admin_ops', actorKind: 'person', sourceKind: 'api', role: 'admin' });
      await next();
    });
    registerCsvExportRoutes(unitApp, {
      repo: {
        getMetadata: async () => ({ objects: [] }),
        queryRecords: async () => {
          queryCalls += 1;
          ac.abort();
          return {
            rows: [{ id: '01944444-1111-7222-8333-000000000001', name: 'Row 1' }],
            nextCursor: { sort_value: null, record_id: '01944444-1111-7222-8333-000000000001' },
            sql: '',
          };
        },
      },
      resolveActorPolicy: async (actor) => resolveEffectiveRolePolicy([], actor.actorId, actor.role),
    });

    const res = await unitApp.fetch(
      new Request('http://local/v1/objects/company/export.csv', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ columns: ['name'] }),
        signal: ac.signal,
      }),
    );
    assert.equal(res.status, 499);
    assert.equal(queryCalls, 1, 'must stop scanning immediately after client abort');
  });

  it('enforces maxExportBytes ceiling cleanly at row boundary with X-Export-Truncated: true', async () => {
    let queryCalls = 0;
    const unitApp = new Hono();
    unitApp.use('*', async (c, next) => {
      c.set('actor', { orgId: ORG_A, actorId: 'admin_ops', actorKind: 'person', sourceKind: 'api', role: 'admin' });
      await next();
    });
    registerCsvExportRoutes(unitApp, {
      maxExportBytes: 90,
      repo: {
        getMetadata: async () => ({ objects: [] }),
        queryRecords: async () => {
          queryCalls += 1;
          return {
            rows: [
              { id: '01944444-1111-7222-8333-000000000001', name: 'Alpha Company 00000000000000001' },
              { id: '01944444-1111-7222-8333-000000000002', name: 'Beta  Company 00000000000000002' },
              { id: '01944444-1111-7222-8333-000000000003', name: 'Gamma Company 00000000000000003' },
            ],
            nextCursor: { sort_value: '01944444-1111-7222-8333-000000000003', record_id: '01944444-1111-7222-8333-000000000003' },
            sql: '',
          };
        },
      },
      resolveActorPolicy: async (actor) => resolveEffectiveRolePolicy([], actor.actorId, actor.role),
    });

    const res = await unitApp.fetch(
      new Request('http://local/v1/objects/company/export.csv', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ columns: ['name'] }),
      }),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-export-truncated'), 'true');
    assert.equal(res.headers.get('x-export-row-count'), '2');
    assert.equal(res.headers.get('x-export-limit-rows'), '10000');
    assert.equal(res.headers.get('x-export-limit-bytes'), '90');
    assert.equal(queryCalls, 1, 'must stop scanning once byte cap is hit');
    const body = await res.text();
    assert.ok(Buffer.byteLength(body, 'utf8') <= 90, `body bytes ${Buffer.byteLength(body, 'utf8')} must stay <= 90`);
    const rows = parseRfc4180Rows(body);
    assert.equal(rows.length, 3, 'header + 2 complete rows without partial row corruption');
    assert.equal(rows[1][0], 'Alpha Company 00000000000000001');
    assert.equal(rows[2][0], 'Beta  Company 00000000000000002');
  });
});

describe('Server-side streaming CSV export (Live PG18 + FORCE RLS)', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const scratch = `crm_csv_export_${process.pid}_${Date.now()}`;
  const appPassword = 'crm_csv_export_test_password_2026';
  let serverPool;
  let adminPool;
  let appPool;
  let app;

  const fetchApi = async (method, path, body, { bearer = TOKEN, orgId = ORG_A } = {}) =>
    app.fetch(
      new Request(`http://local${path}`, {
        method,
        headers: {
          authorization: `Bearer ${bearer}`,
          'x-archway-org-id': orgId,
          'content-type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );

  before(async () => {
    if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
    serverPool = createCrmPool(ADMIN_URL);
    await serverPool.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    adminPool = createCrmPool(url.toString());

    await applyCrmMigrations(adminPool, {
      appRole: scratch,
      appPassword,
    });

    const appUrl = new URL(url.toString());
    appUrl.username = scratch;
    appUrl.password = appPassword;
    appPool = createCrmPool(appUrl.toString());

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'exports@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'csv_export_reply_secret_32_bytes_ok',
      portalSigningSecret: 'csv_export_portal_secret_32_bytes_ok',
      vaultMasterKey: 'csv_export_vault_secret_32_bytes_ok_1',
      events: {
        emit: async (orgId, eventName, properties) => ({
          schema: 'archway.event.v1',
          event_id: 'evt_export_test',
          org_id: orgId,
          event_name: eventName,
          occurred_at: new Date().toISOString(),
          source: 'archway-crm',
          properties,
        }),
      },
      auth: {
        standaloneToken: TOKEN,
        defaultOrgId: ORG_A,
        verifyToken: async (tok, headers) => {
          const orgId = headers.get('x-archway-org-id') ?? ORG_A;
          if (tok === TOKEN) {
            return { orgId, actorId: 'admin_ops', actorKind: 'person', sourceKind: 'api', role: 'admin' };
          }
          if (tok === REP_ALICE_TOKEN) {
            return { orgId, actorId: 'rep_alice', actorKind: 'person', sourceKind: 'api', role: 'rep' };
          }
          if (tok === REP_NO_READ_TOKEN) {
            return { orgId, actorId: 'rep_blocked', actorKind: 'person', sourceKind: 'api', role: 'rep' };
          }
          return null;
        },
      },
    });
    app = created.app;

    const pack = JSON.parse(readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'));
    for (const orgId of [ORG_A, ORG_B]) {
      const cfgRes = await fetchApi('PUT', '/v1/config', { pack, dryRun: false }, { orgId });
      assert.equal(cfgRes.status, 200, `config failed: ${await cfgRes.clone().text()}`);
    }

    // Seed 260 companies in ORG_A via chunked CSV bulk ingest:
    // - 125 SaaS owned by rep_alice
    // - 105 SaaS owned by rep_bob (total 230 SaaS > 200 single-page kernel limit!)
    // - 25 Logistics owned by rep_bob
    // - 5 formula-injection test companies owned by rep_alice
    const csvLines = ['name,domain_norm,industry,arr_cents,owner_id,lifecycle_stage'];
    for (let i = 1; i <= 125; i += 1) {
      csvLines.push(`Alice SaaS Co ${String(i).padStart(3, '0')},alice-saas-${i}.example,SaaS,${(10_000 + i) * 100},rep_alice,prospect`);
    }
    for (let i = 1; i <= 105; i += 1) {
      csvLines.push(`Bob SaaS Co ${String(i).padStart(3, '0')},bob-saas-${i}.example,SaaS,${(20_000 + i) * 100},rep_bob,customer`);
    }
    for (let i = 1; i <= 25; i += 1) {
      csvLines.push(`Bob Logistics Co ${String(i).padStart(3, '0')},bob-log-${i}.example,Logistics,${(5_000 + i) * 100},rep_bob,prospect`);
    }
    const bulkRes = await fetchApi('POST', '/v1/bulk/csv/chunked', {
      object_slug: 'company',
      unique_field: 'domain_norm',
      csv_text: csvLines.join('\n'),
      chunk_size: 250,
    });
    assert.ok(bulkRes.status === 200 || bulkRes.status === 201, `bulk failed (${bulkRes.status}): ${await bulkRes.clone().text()}`);
    const bulkJson = await bulkRes.json();
    assert.equal(bulkJson.processedRows, 255);

    // Seed 5 formula-injection companies directly (preserving exact dangerous leading characters)
    const dangerousNames = [
      "=CMD|'/C calc'!A0",
      '+1+1',
      '-2+3',
      '@SUM(A1:A9)',
      '\t=HYPERLINK("http://evil.example","Click")',
    ];
    for (let i = 0; i < dangerousNames.length; i += 1) {
      const createRes = await fetchApi('POST', '/v1/objects/company/records', {
        name: dangerousNames[i],
        domain_norm: `formula-${i + 1}.example`,
        industry: 'SecurityAudit',
        arr_cents: 99_900,
        owner_id: 'rep_alice',
        lifecycle_stage: 'prospect',
      });
      assert.equal(createRes.status, 201);
    }

    // Seed 230 NullableSortAudit companies (25 with non-null arr_cents, 205 with NULL arr_cents)
    // owned by rep_bob so rep_alice owned-scope count (130) stays unaffected.
    const nullableLines = ['name,domain_norm,industry,arr_cents,owner_id,lifecycle_stage'];
    for (let i = 1; i <= 25; i += 1) {
      nullableLines.push(
        `Nullable NonNull Co ${String(i).padStart(3, '0')},nullsort-nonnull-${i}.example,NullableSortAudit,${i * 100_000},rep_bob,prospect`,
      );
    }
    for (let i = 1; i <= 205; i += 1) {
      nullableLines.push(
        `Nullable Null Co ${String(i).padStart(3, '0')},nullsort-null-${i}.example,NullableSortAudit,,rep_bob,prospect`,
      );
    }
    const nullableBulkRes = await fetchApi('POST', '/v1/bulk/csv/chunked', {
      object_slug: 'company',
      unique_field: 'domain_norm',
      csv_text: nullableLines.join('\n'),
      chunk_size: 250,
    });
    assert.ok(
      nullableBulkRes.status === 200 || nullableBulkRes.status === 201,
      `nullable bulk failed (${nullableBulkRes.status}): ${await nullableBulkRes.clone().text()}`,
    );
    assert.equal((await nullableBulkRes.json()).processedRows, 230);

    // Seed 3 deals with explicit and null DATE close_date values to verify YYYY-MM-DD formatting and NULLS LAST sort
    for (const deal of [
      { title: 'Deal June', pipeline_slug: 'wholesale-new-business', stage_slug: 'discovery', amount_cents: 500_000, close_date: '2026-06-15', owner_id: 'rep_bob' },
      { title: 'Deal Dec', pipeline_slug: 'wholesale-new-business', stage_slug: 'discovery', amount_cents: 900_000, close_date: '2026-12-31', owner_id: 'rep_bob' },
      { title: 'Deal Undated', pipeline_slug: 'wholesale-new-business', stage_slug: 'discovery', amount_cents: 100_000, owner_id: 'rep_bob' },
    ]) {
      const dRes = await fetchApi('POST', '/v1/objects/deal/records', deal);
      assert.equal(dRes.status, 201, `deal seed failed: ${await dRes.clone().text()}`);
    }

    // Seed 2 custom object records (wholesale_contract) to verify custom values_json export + money formatting
    for (const item of [
      { display_name: 'WC-Northstar', values_json: { contract_code: 'WC-101', tier: 'enterprise', annual_contract_value: 250_000, net_terms_days: 30 }, owner_id: 'rep_alice' },
      { display_name: 'WC-Harbor', values_json: { contract_code: 'WC-102', tier: 'growth', annual_contract_value: 120_000, net_terms_days: 45 }, owner_id: 'rep_bob' },
    ]) {
      const cRes = await fetchApi('POST', '/v1/objects/wholesale_contract/records', item);
      assert.equal(cRes.status, 201, `custom record failed: ${await cRes.clone().text()}`);
    }

    // Seed 1 company in ORG_B to verify FORCE RLS cross-org isolation
    const orgBRes = await fetchApi(
      'POST',
      '/v1/objects/company/records',
      {
        name: 'Org B Confidential Co',
        domain_norm: 'org-b-secret.example',
        industry: 'SaaS',
        arr_cents: 777_700,
        owner_id: 'rep_alice',
      },
      { orgId: ORG_B },
    );
    assert.equal(orgBRes.status, 201);

    // Assign RBAC policy for rep_alice: row_scope='owned' and hidden_fields=['arr_cents']
    const alicePolRes = await fetchApi('POST', '/v1/rbac/policies', {
      slug: 'export_restricted_alice',
      name: 'Export Restricted Alice',
      base_role: 'rep',
      assigned_actor_ids_json: ['rep_alice'],
      rules_json: {
        company: {
          object_access: { read: true, create: true, update: true, delete: false },
          hidden_fields: ['arr_cents'],
          readonly_fields: [],
          row_scope: 'owned',
        },
      },
    });
    assert.equal(alicePolRes.status, 201);

    // Assign RBAC policy for rep_blocked: object_access.read=false on company
    const blockedPolRes = await fetchApi('POST', '/v1/rbac/policies', {
      slug: 'export_no_read_company',
      name: 'No Company Read',
      base_role: 'rep',
      assigned_actor_ids_json: ['rep_blocked'],
      rules_json: {
        company: {
          object_access: { read: false, create: false, update: false, delete: false },
          hidden_fields: [],
          readonly_fields: [],
          row_scope: 'owned',
        },
      },
    });
    assert.equal(blockedPolRes.status, 201);
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (serverPool) {
      await serverPool.query(`DROP DATABASE IF EXISTS ${scratch}`).catch(() => {});
      await serverPool.query(`DROP ROLE IF EXISTS ${scratch}`).catch(() => {});
      await serverPool.end();
    }
  });

  it('exports all 230 filtered records across multiple cursor pages with exact headers and money sort', async () => {
    const res = await fetchApi('POST', '/v1/objects/company/export.csv', {
      filter: { op: 'eq', field: 'industry', value: 'SaaS' },
      sort: { field: 'arr_cents', dir: 'desc' },
      columns: ['name', 'domain_norm', 'industry', 'arr_cents', 'owner_id'],
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.equal(res.headers.get('content-disposition'), 'attachment; filename="company-export.csv"');
    assert.equal(res.headers.get('x-export-truncated'), 'false');
    assert.equal(res.headers.get('x-export-row-count'), '230');
    assert.equal(res.headers.get('x-export-limit-rows'), '10000');
    assert.equal(res.headers.get('x-export-limit-bytes'), String(25 * 1024 * 1024));
    assert.equal(res.headers.get('cache-control'), 'no-store');

    const body = await res.text();
    const rows = parseRfc4180Rows(body);
    assert.deepEqual(rows[0], ['name', 'domain_norm', 'industry', 'arr_cents', 'owner_id']);
    assert.equal(rows.length, 231, 'header + all 230 filtered SaaS records across 2 cursor pages');
    // Verify strictly descending arr_cents order across page boundary (>200) in exact integer minor units
    assert.equal(rows[1][0], 'Bob SaaS Co 105');
    assert.equal(rows[1][3], '2010500');
    assert.equal(rows[230][0], 'Alice SaaS Co 001');
    assert.equal(rows[230][3], '1000100');
    // Verify cross-org isolation (Org B never leaks into Org A export)
    assert.equal(body.includes('Org B Confidential Co'), false);
    assert.equal(body.includes('Bob Logistics Co'), false);
  });

  it('sets X-Export-Truncated: true on both exact page boundary (200) and mid-page (210) max_rows caps, and exports all 230 with default sort', async () => {
    // Default sort (no explicit sort) must still paginate cleanly across >200 bulk-inserted records
    const fullDefaultRes = await fetchApi('POST', '/v1/objects/company/export.csv', {
      filter: { op: 'eq', field: 'industry', value: 'SaaS' },
      columns: ['name', 'domain_norm'],
    });
    assert.equal(fullDefaultRes.status, 200);
    assert.equal(fullDefaultRes.headers.get('x-export-truncated'), 'false');
    assert.equal(fullDefaultRes.headers.get('x-export-row-count'), '230');
    assert.equal(parseRfc4180Rows(await fullDefaultRes.text()).length, 231);

    // Exact page-boundary cap (200 of 230) must peek next page and report truncated=true
    const boundaryRes = await fetchApi('POST', '/v1/objects/company/export.csv', {
      filter: { op: 'eq', field: 'industry', value: 'SaaS' },
      max_rows: 200,
      columns: ['name', 'domain_norm'],
    });
    assert.equal(boundaryRes.status, 200);
    assert.equal(boundaryRes.headers.get('x-export-truncated'), 'true');
    assert.equal(boundaryRes.headers.get('x-export-row-count'), '200');
    assert.equal(boundaryRes.headers.get('x-export-limit-rows'), '200');
    assert.equal(boundaryRes.headers.get('x-export-limit-bytes'), String(25 * 1024 * 1024));
    assert.equal(parseRfc4180Rows(await boundaryRes.text()).length, 201);

    // Mid-page cap (210 of 230)
    const res = await fetchApi('POST', '/v1/objects/company/export.csv', {
      filter: { op: 'eq', field: 'industry', value: 'SaaS' },
      max_rows: 210,
      columns: ['name', 'domain_norm'],
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-export-truncated'), 'true');
    assert.equal(res.headers.get('x-export-row-count'), '210');

    const rows = parseRfc4180Rows(await res.text());
    assert.equal(rows.length, 211);
  });

  it('supports natural-language search queries compiled through crm-kernel', async () => {
    const res = await fetchApi('POST', '/v1/objects/company/export.csv', {
      search: 'industry:Logistics',
      columns: ['name', 'industry'],
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-export-truncated'), 'false');
    assert.equal(res.headers.get('x-export-row-count'), '25');
    const rows = parseRfc4180Rows(await res.text());
    assert.equal(rows.length, 26);
    assert.ok(rows.slice(1).every((r) => r[1] === 'Logistics'));
  });

  it('enforces RBAC row_scope=owned, strips hidden_fields from headers and cells, and blocks hidden-field probes', async () => {
    // 1. Default columns: only Alice's 130 companies (125 SaaS + 5 SecurityAudit), NO arr_cents header or values
    const defaultRes = await fetchApi(
      'POST',
      '/v1/objects/company/export.csv',
      {},
      { bearer: REP_ALICE_TOKEN },
    );
    assert.equal(defaultRes.status, 200);
    assert.equal(defaultRes.headers.get('x-export-truncated'), 'false');
    assert.equal(defaultRes.headers.get('x-export-row-count'), '130');

    const defaultCsv = await defaultRes.text();
    const defaultRows = parseRfc4180Rows(defaultCsv);
    const header = defaultRows[0];
    assert.equal(header.includes('arr_cents'), false, 'hidden arr_cents must never appear in CSV headers');
    assert.equal(defaultRows.length, 131);
    const ownerIdx = header.indexOf('owner_id');
    assert.ok(ownerIdx >= 0);
    assert.ok(defaultRows.slice(1).every((r) => r[ownerIdx] === 'rep_alice'));
    assert.equal(defaultCsv.includes('Bob SaaS Co'), false);
    assert.equal(defaultCsv.includes('Bob Logistics Co'), false);

    // 2. Explicit column list including hidden arr_cents and derived implied_mrr_cents strips both
    const explicitRes = await fetchApi(
      'POST',
      '/v1/objects/company/export.csv',
      {
        columns: [
          { key: 'name', label: 'Company' },
          { key: 'arr_cents', label: 'Annual Revenue' },
          { key: 'implied_mrr_cents', label: 'Implied MRR' },
          { key: 'domain_norm', label: 'Domain' },
        ],
      },
      { bearer: REP_ALICE_TOKEN },
    );
    assert.equal(explicitRes.status, 200);
    const explicitRows = parseRfc4180Rows(await explicitRes.text());
    assert.deepEqual(explicitRows[0], ['Company', 'Domain']);
    assert.equal(explicitRows.length, 131);

    // 3. Probing hidden field in filter or sort is denied with 403 RBAC_FIELD_FORBIDDEN
    const filterProbe = await fetchApi(
      'POST',
      '/v1/objects/company/export.csv',
      { filter: { op: 'gt', field: 'arr_cents', value: 1 } },
      { bearer: REP_ALICE_TOKEN },
    );
    assert.equal(filterProbe.status, 403);
    assert.equal((await filterProbe.json()).error.code, 'RBAC_FIELD_FORBIDDEN');

    const sortProbe = await fetchApi(
      'POST',
      '/v1/objects/company/export.csv',
      { sort: { field: 'arr_cents', dir: 'desc' } },
      { bearer: REP_ALICE_TOKEN },
    );
    assert.equal(sortProbe.status, 403);
    assert.equal((await sortProbe.json()).error.code, 'RBAC_FIELD_FORBIDDEN');

    // 4. Object read denial returns 403 RBAC_OBJECT_FORBIDDEN
    const noReadRes = await fetchApi(
      'POST',
      '/v1/objects/company/export.csv',
      {},
      { bearer: REP_NO_READ_TOKEN },
    );
    assert.equal(noReadRes.status, 403);
    assert.equal((await noReadRes.json()).error.code, 'RBAC_OBJECT_FORBIDDEN');
  });

  it('neutralizes formula-injection payloads in exported CSV cells', async () => {
    const res = await fetchApi('POST', '/v1/objects/company/export.csv', {
      filter: { op: 'eq', field: 'industry', value: 'SecurityAudit' },
      sort: { field: 'domain_norm', dir: 'asc' },
      columns: ['domain_norm', 'name'],
    });
    assert.equal(res.status, 200);
    const body = await res.text();
    const rows = parseRfc4180Rows(body);
    assert.deepEqual(rows[0], ['domain_norm', 'name']);
    assert.equal(rows.length, 6);
    assert.equal(rows[1][1], "'=CMD|'/C calc'!A0");
    assert.equal(rows[2][1], "'+1+1");
    assert.equal(rows[3][1], "'-2+3");
    assert.equal(rows[4][1], "'@SUM(A1:A9)");
    assert.equal(rows[5][1], '\'\t=HYPERLINK("http://evil.example","Click")');
    // Also verify the raw CSV stays RFC 4180 parseable by our contracts CSV parser
    const parsed = parseCsvRecords(body, 'raw');
    assert.equal(parsed.rows.length, 5);
  });

  it('exports custom object records with values_json custom fields and money formatting', async () => {
    const res = await fetchApi('POST', '/v1/objects/wholesale_contract/export.csv', {
      filter: { op: 'eq', field: 'tier', value: 'enterprise' },
      columns: [
        { key: 'name', label: 'Contract' },
        { key: 'custom:contract_code', label: 'Code' },
        { key: 'custom:annual_contract_value', label: 'ACV', money: true },
        { key: 'owner_id', label: 'Owner' },
      ],
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-disposition'), 'attachment; filename="wholesale_contract-export.csv"');
    assert.equal(res.headers.get('x-export-truncated'), 'false');
    assert.equal(res.headers.get('x-export-row-count'), '1');
    const rows = parseRfc4180Rows(await res.text());
    assert.deepEqual(rows, [
      ['Contract', 'Code', 'ACV', 'Owner'],
      ['WC-Northstar', 'WC-101', '2500.00', 'rep_alice'],
    ]);
  });

  it('paginates all 230 companies sorted by nullable arr_cents (25 non-null + 205 null) in both desc and asc order with zero duplicates', async () => {
    for (const dir of ['desc', 'asc']) {
      const res = await fetchApi('POST', '/v1/objects/company/export.csv', {
        filter: { op: 'eq', field: 'industry', value: 'NullableSortAudit' },
        sort: { field: 'arr_cents', dir },
        columns: ['name', 'domain_norm', 'arr_cents'],
      });
      assert.equal(res.status, 200, `dir=${dir} expected 200`);
      assert.equal(res.headers.get('x-export-row-count'), '230', `dir=${dir} must export all 230 rows`);
      assert.equal(res.headers.get('x-export-truncated'), 'false', `dir=${dir} must not truncate`);

      const rows = parseRfc4180Rows(await res.text());
      assert.deepEqual(rows[0], ['name', 'domain_norm', 'arr_cents']);
      const dataRows = rows.slice(1);
      assert.equal(dataRows.length, 230, `dir=${dir} CSV must contain all 230 data rows`);

      const seenDomains = new Set(dataRows.map((r) => r[1]));
      assert.equal(seenDomains.size, 230, `dir=${dir} must have zero duplicate domains`);

      const nonNullSlice = dataRows.slice(0, 25);
      const nullSlice = dataRows.slice(25);
      assert.equal(nonNullSlice.length, 25);
      assert.equal(nullSlice.length, 205);

      const expectedAmounts = Array.from({ length: 25 }, (_, idx) => {
        const n = dir === 'desc' ? 25 - idx : idx + 1;
        return String(n * 100_000);
      });
      assert.deepEqual(
        nonNullSlice.map((r) => r[2]),
        expectedAmounts,
        `dir=${dir} non-null arr_cents rows must come first in ${dir} order`,
      );
      assert.ok(
        nullSlice.every((r) => r[2] === '' && r[1].startsWith('nullsort-null-')),
        `dir=${dir} all 205 null arr_cents rows must trail after NULLS LAST`,
      );
    }
  });

  it('exports deal DATE close_date values as exact YYYY-MM-DD with NULLS LAST sorting', async () => {
    const res = await fetchApi('POST', '/v1/objects/deal/export.csv', {
      sort: { field: 'close_date', dir: 'asc' },
      columns: ['title', 'close_date'],
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-export-row-count'), '3');
    assert.equal(res.headers.get('x-export-truncated'), 'false');
    const rows = parseRfc4180Rows(await res.text());
    assert.deepEqual(rows, [
      ['title', 'close_date'],
      ['Deal June', '2026-06-15'],
      ['Deal Dec', '2026-12-31'],
      ['Deal Undated', ''],
    ]);
  });

  it('documents POST /v1/objects/{slug}/export.csv and GET /v1/analytics/snapshots/export.ndjson completeness headers in OpenAPI', async () => {
    const res = await app.fetch(new Request('http://local/v1/openapi.json'));
    assert.equal(res.status, 200);
    const spec = await res.json();
    const op = spec.paths?.['/v1/objects/{slug}/export.csv']?.post;
    assert.ok(op, 'OpenAPI spec must document POST /v1/objects/{slug}/export.csv');
    assert.ok(op.responses?.['200']?.content?.['text/csv']);
    const headers = op.responses?.['200']?.headers ?? {};
    for (const name of ['X-Export-Row-Count', 'X-Export-Truncated', 'X-Export-Limit-Rows', 'X-Export-Limit-Bytes']) {
      assert.ok(headers[name], `OpenAPI export.csv 200 response must document header ${name}`);
    }

    const ndjsonOp = spec.paths?.['/v1/analytics/snapshots/export.ndjson']?.get;
    assert.ok(ndjsonOp, 'OpenAPI spec must document GET /v1/analytics/snapshots/export.ndjson');
    assert.ok(ndjsonOp.responses?.['200']?.content?.['application/x-ndjson']);
    const paramNames = new Set((ndjsonOp.parameters ?? []).map((p) => p.name));
    assert.ok(paramNames.has('limit'), 'OpenAPI snapshot NDJSON export must document limit query param');
    assert.ok(paramNames.has('cursor'), 'OpenAPI snapshot NDJSON export must document cursor query param');
    const ndjsonHeaders = ndjsonOp.responses?.['200']?.headers ?? {};
    for (const name of ['X-Export-Row-Count', 'X-Export-Truncated', 'X-Export-Limit-Rows', 'X-Export-Next-Cursor']) {
      assert.ok(ndjsonHeaders[name], `OpenAPI snapshot NDJSON 200 response must document header ${name}`);
    }
  });

  it('R3 P0-1: round-trips exported companies (arr_cents=1234567), deals (amount_cents=1234567), and quotes (total_cents=1234567) into fresh orgs with exact cent parity (diff === 0) and rejects fractional *_cents', async () => {
    const SRC_ORG = 'org_r3_p0_1_src';
    const DEST_GENERIC_ORG = 'org_r3_p0_1_dest_generic';
    const DEST_MIGRATE_ORG = 'org_r3_p0_1_dest_migrate';
    const DEST_DISPLAY_ORG = 'org_r3_p0_1_dest_display';
    const pack = JSON.parse(readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'));
    for (const orgId of [SRC_ORG, DEST_GENERIC_ORG, DEST_MIGRATE_ORG, DEST_DISPLAY_ORG]) {
      const cfgRes = await fetchApi('PUT', '/v1/config', { pack, dryRun: false }, { orgId });
      assert.equal(cfgRes.status, 200);
    }

    const coRes = await fetchApi(
      'POST',
      '/v1/objects/company/records',
      {
        name: 'Exact Cent Corp',
        domain_norm: 'exact-cent.example',
        industry: 'FinTech',
        arr_cents: 1_234_567,
        currency: 'USD',
        lifecycle_stage: 'customer',
      },
      { orgId: SRC_ORG },
    );
    assert.equal(coRes.status, 201);
    const srcCo = (await coRes.json()).record;

    const dealRes = await fetchApi(
      'POST',
      '/v1/objects/deal/records',
      {
        title: 'Exact Cent Annual',
        pipeline_slug: 'sales',
        stage_slug: 'proposal',
        amount_cents: 1_234_567,
        currency: 'USD',
        close_date: '2027-06-30',
        company_id: srcCo.id,
      },
      { orgId: SRC_ORG },
    );
    assert.equal(dealRes.status, 201);
    const srcDeal = (await dealRes.json()).record;

    const quoteRes = await fetchApi(
      'POST',
      `/v1/deals/${srcDeal.id}/quotes`,
      {
        title: 'Exact Cent Quote v1',
        currency: 'USD',
        line_items: [{ name: 'Platform License', quantity: 1, unit_price_cents: 1_234_567 }],
      },
      { orgId: SRC_ORG },
    );
    assert.equal(quoteRes.status, 201);

    // 1. Export companies, deals, and quotes with canonical default *_cents headers
    const coExportRes = await fetchApi('POST', '/v1/objects/company/export.csv', {}, { orgId: SRC_ORG });
    assert.equal(coExportRes.status, 200);
    const coCsv = await coExportRes.text();
    const coRows = parseRfc4180Rows(coCsv);
    assert.equal(coRows[1][coRows[0].indexOf('arr_cents')], '1234567');

    const dealExportRes = await fetchApi('POST', '/v1/objects/deal/export.csv', {}, { orgId: SRC_ORG });
    assert.equal(dealExportRes.status, 200);
    const dealCsv = await dealExportRes.text();
    const dealRows = parseRfc4180Rows(dealCsv);
    assert.equal(dealRows[1][dealRows[0].indexOf('amount_cents')], '1234567');

    const quoteExportRes = await fetchApi('POST', '/v1/objects/quote/export.csv', {}, { orgId: SRC_ORG });
    assert.equal(quoteExportRes.status, 200);
    const quoteCsv = await quoteExportRes.text();
    const quoteRows = parseRfc4180Rows(quoteCsv);
    assert.equal(quoteRows[1][quoteRows[0].indexOf('total_cents')], '1234567');
    const parsedQuote = parseCsvRecords(quoteCsv, 'quote');
    assert.equal(parsedQuote.errors.length, 0);
    assert.equal(parsedQuote.rows[0].total_cents, 1_234_567);

    // 2. Re-import exported companies & deals into fresh org via Generic CSV (/v1/bulk/csv/chunked)
    const dealGenericCsvRes = await fetchApi(
      'POST',
      '/v1/objects/deal/export.csv',
      { columns: ['title', 'pipeline_slug', 'stage_slug', 'status', 'amount_cents', 'currency', 'close_date'] },
      { orgId: SRC_ORG },
    );
    const dealGenericCsv = await dealGenericCsvRes.text();

    const genCoImport = await fetchApi(
      'POST',
      '/v1/bulk/csv/chunked',
      { object_slug: 'company', unique_field: 'domain_norm', csv_text: coCsv },
      { orgId: DEST_GENERIC_ORG },
    );
    assert.equal(genCoImport.status, 201);
    assert.equal((await genCoImport.json()).processedRows, 1);

    const genDealImport = await fetchApi(
      'POST',
      '/v1/bulk/csv/chunked',
      { object_slug: 'deal', unique_field: 'none', csv_text: dealGenericCsv },
      { orgId: DEST_GENERIC_ORG },
    );
    assert.equal(genDealImport.status, 201);
    assert.equal((await genDealImport.json()).processedRows, 1);

    const destGenCo = (await (await fetchApi('POST', '/v1/objects/company/query', { limit: 10 }, { orgId: DEST_GENERIC_ORG })).json()).rows[0];
    const destGenDeal = (await (await fetchApi('POST', '/v1/objects/deal/query', { limit: 10 }, { orgId: DEST_GENERIC_ORG })).json()).rows[0];
    assert.equal(Number(destGenCo.arr_cents) - 1_234_567, 0);
    assert.equal(Number(destGenDeal.amount_cents) - 1_234_567, 0);

    // 3. Re-import exported companies & deals into fresh org via HubSpot/incumbent importer (/v1/import/migrate)
    const migRes = await fetchApi(
      'POST',
      '/v1/import/migrate',
      { source: 'hubspot', companies_csv: coCsv, deals_csv: dealCsv },
      { orgId: DEST_MIGRATE_ORG },
    );
    assert.equal(migRes.status, 201);
    const migJson = await migRes.json();
    assert.equal(migJson.warnings.length, 0, JSON.stringify(migJson.warnings));
    assert.equal(migJson.total_deal_amount_by_currency.USD, 1_234_567);

    const destMigCo = (await (await fetchApi('POST', '/v1/objects/company/query', { limit: 10 }, { orgId: DEST_MIGRATE_ORG })).json()).rows[0];
    const destMigDeal = (await (await fetchApi('POST', '/v1/objects/deal/query', { limit: 10 }, { orgId: DEST_MIGRATE_ORG })).json()).rows[0];
    assert.equal(Number(destMigCo.arr_cents) - 1_234_567, 0);
    assert.equal(Number(destMigDeal.amount_cents) - 1_234_567, 0);
    assert.equal(destMigDeal.stage_slug, 'proposal');
    assert.equal(destMigDeal.company_id, destMigCo.id);

    // 4. Spreadsheet-friendly major-unit headers (customer_arr, amount) also round-trip losslessly to 1_234_567
    const coDisplayCsv = await (await fetchApi(
      'POST',
      '/v1/objects/company/export.csv',
      {
        columns: [
          { key: 'name', label: 'name' },
          { key: 'domain_norm', label: 'domain_norm' },
          { key: 'arr_cents', label: 'customer_arr' },
        ],
      },
      { orgId: SRC_ORG },
    )).text();
    const dealDisplayCsv = await (await fetchApi(
      'POST',
      '/v1/objects/deal/export.csv',
      {
        columns: [
          { key: 'title', label: 'title' },
          { key: 'amount_cents', label: 'amount' },
          { key: 'currency', label: 'currency' },
        ],
      },
      { orgId: SRC_ORG },
    )).text();
    assert.equal(parseRfc4180Rows(coDisplayCsv)[1][2], '12345.67');
    assert.equal(parseRfc4180Rows(dealDisplayCsv)[1][1], '12345.67');

    const dispMigRes = await fetchApi(
      'POST',
      '/v1/import/migrate',
      { source: 'hubspot', companies_csv: coDisplayCsv, deals_csv: dealDisplayCsv },
      { orgId: DEST_DISPLAY_ORG },
    );
    assert.equal(dispMigRes.status, 201);
    const destDispCo = (await (await fetchApi('POST', '/v1/objects/company/query', { limit: 10 }, { orgId: DEST_DISPLAY_ORG })).json()).rows[0];
    const destDispDeal = (await (await fetchApi('POST', '/v1/objects/deal/query', { limit: 10 }, { orgId: DEST_DISPLAY_ORG })).json()).rows[0];
    assert.equal(Number(destDispCo.arr_cents) - 1_234_567, 0);
    assert.equal(Number(destDispDeal.amount_cents) - 1_234_567, 0);

    // 5. Reject fractional values in *_cents columns on /v1/bulk/csv (dry_run errors + live 422) and /v1/bulk/csv/chunked (failedRows=1)
    const badBulkDryRes = await fetchApi(
      'POST',
      '/v1/bulk/csv',
      { object_slug: 'deal', unique_field: 'none', dry_run: true, csv_text: 'title,amount_cents\nCorrupt,12345.67' },
      { orgId: DEST_GENERIC_ORG },
    );
    assert.equal(badBulkDryRes.status, 200);
    const badBulkDryJson = await badBulkDryRes.json();
    assert.equal(badBulkDryJson.errors.length, 1);
    assert.match(badBulkDryJson.errors[0].message, /Fractional value "12345\.67" is invalid for integer \*_cents column/);

    const badBulkRes = await fetchApi(
      'POST',
      '/v1/bulk/csv',
      { object_slug: 'deal', unique_field: 'none', dry_run: false, csv_text: 'title,amount_cents\nCorrupt,12345.67' },
      { orgId: DEST_GENERIC_ORG },
    );
    assert.equal(badBulkRes.status, 422);
    const badBulkJson = await badBulkRes.json();
    assert.match(badBulkJson.error.message, /Fractional value "12345\.67" is invalid for integer \*_cents column/);

    const badChunkedRes = await fetchApi(
      'POST',
      '/v1/bulk/csv/chunked',
      { object_slug: 'company', unique_field: 'domain_norm', csv_text: 'name,domain_norm,arr_cents\nBad Co,bad.example,100.00' },
      { orgId: DEST_GENERIC_ORG },
    );
    assert.equal(badChunkedRes.status, 201);
    const badChunkedJson = await badChunkedRes.json();
    assert.equal(badChunkedJson.processedRows, 0);
    assert.equal(badChunkedJson.failedRows, 1);
    const errRows = parseRfc4180Rows(badChunkedJson.errorCsv);
    assert.match(errRows[1][2], /Fractional value "100\.00" is invalid for integer \*_cents column/);
    assert.ok(badChunkedJson.warnings.some((w) => w.includes('Fractional value "100.00"')));
  });

  it('R3 S5-E: paginates GET /v1/analytics/snapshots/export.ndjson with cursor, limit, and completeness headers with zero duplicates', async () => {
    const SNAP_ORG = 'org_r3_s5_e_snap_export';
    const pack = JSON.parse(readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'));
    const cfgRes = await fetchApi('PUT', '/v1/config', { pack, dryRun: false }, { orgId: SNAP_ORG });
    assert.equal(cfgRes.status, 200);

    // Seed 3 deals and capture snapshots on 2 dates -> 5 total snapshot rows (3 on 2027-02-01 + 2 on 2027-01-15)
    for (let i = 1; i <= 2; i++) {
      const r = await fetchApi(
        'POST',
        '/v1/objects/deal/records',
        { title: `Snap Deal ${i}`, pipeline_slug: 'sales', stage_slug: 'discovery', amount_cents: i * 100_000 },
        { orgId: SNAP_ORG },
      );
      assert.equal(r.status, 201);
    }
    const cap1 = await fetchApi('POST', '/v1/analytics/snapshots', { snapshot_date: '2027-01-15' }, { orgId: SNAP_ORG });
    assert.equal(cap1.status, 201);

    const d3 = await fetchApi(
      'POST',
      '/v1/objects/deal/records',
      { title: 'Snap Deal 3', pipeline_slug: 'sales', stage_slug: 'proposal', amount_cents: 300_000 },
      { orgId: SNAP_ORG },
    );
    assert.equal(d3.status, 201);
    const cap2 = await fetchApi('POST', '/v1/analytics/snapshots', { snapshot_date: '2027-02-01' }, { orgId: SNAP_ORG });
    assert.equal(cap2.status, 201);

    // Page 1: limit=2 -> truncated=true, row-count=2, limit-rows=2, next-cursor set
    const p1 = await fetchApi('GET', '/v1/analytics/snapshots/export.ndjson?limit=2', undefined, { orgId: SNAP_ORG });
    assert.equal(p1.status, 200);
    assert.equal(p1.headers.get('x-export-truncated'), 'true');
    assert.equal(p1.headers.get('x-export-row-count'), '2');
    assert.equal(p1.headers.get('x-export-limit-rows'), '2');
    const c1 = p1.headers.get('x-export-next-cursor');
    assert.ok(c1 && c1.length > 0, 'Expected x-export-next-cursor on truncated page 1');
    const rows1 = (await p1.text()).trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows1.length, 2);

    // Page 2: follow cursor -> truncated=true, row-count=2, next-cursor set
    const p2 = await fetchApi(
      'GET',
      `/v1/analytics/snapshots/export.ndjson?limit=2&cursor=${encodeURIComponent(c1)}`,
      undefined,
      { orgId: SNAP_ORG },
    );
    assert.equal(p2.status, 200);
    assert.equal(p2.headers.get('x-export-truncated'), 'true');
    assert.equal(p2.headers.get('x-export-row-count'), '2');
    assert.equal(p2.headers.get('x-export-limit-rows'), '2');
    const c2 = p2.headers.get('x-export-next-cursor');
    assert.ok(c2 && c2 !== c1, 'Expected advancing x-export-next-cursor on page 2');
    const rows2 = (await p2.text()).trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows2.length, 2);

    // Page 3: final page -> truncated=false, row-count=1, no next-cursor
    const p3 = await fetchApi(
      'GET',
      `/v1/analytics/snapshots/export.ndjson?limit=2&cursor=${encodeURIComponent(c2)}`,
      undefined,
      { orgId: SNAP_ORG },
    );
    assert.equal(p3.status, 200);
    assert.equal(p3.headers.get('x-export-truncated'), 'false');
    assert.equal(p3.headers.get('x-export-row-count'), '1');
    assert.equal(p3.headers.get('x-export-limit-rows'), '2');
    assert.equal(p3.headers.get('x-export-next-cursor'), null);
    const rows3 = (await p3.text()).trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows3.length, 1);

    const allRows = [...rows1, ...rows2, ...rows3];
    assert.equal(allRows.length, 5);
    const uniqueKeys = new Set(allRows.map((r) => `${r.snapshot_date}:${r.deal_id}`));
    assert.equal(uniqueKeys.size, 5, 'Paginated snapshot export must produce zero duplicates');

    // Validation guards: invalid limit and malformed cursor return 422
    const badLimit = await fetchApi('GET', '/v1/analytics/snapshots/export.ndjson?limit=50001', undefined, { orgId: SNAP_ORG });
    assert.equal(badLimit.status, 422);
    const badCursor = await fetchApi('GET', '/v1/analytics/snapshots/export.ndjson?cursor=not-a-valid-cursor', undefined, { orgId: SNAP_ORG });
    assert.equal(badCursor.status, 422);
  });

  it('R4 S5.5: preserves arbitrary-precision Postgres bigint money strings (9007199254740993) verbatim in CSV export', async () => {
    const BIGINT_ORG = 'org_r4_s55_bigint_export';
    const pack = JSON.parse(readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'));
    const cfgRes = await fetchApi('PUT', '/v1/config', { pack, dryRun: false }, { orgId: BIGINT_ORG });
    assert.equal(cfgRes.status, 200);

    const dealRes = await fetchApi(
      'POST',
      '/v1/objects/deal/records',
      { title: 'BigInt Precision Deal', pipeline_slug: 'sales', stage_slug: 'proposal', amount_cents: 100, currency: 'USD' },
      { orgId: BIGINT_ORG },
    );
    assert.equal(dealRes.status, 201);
    const dealId = (await dealRes.json()).record.id;

    // Store an exact Postgres BIGINT value exceeding Number.MAX_SAFE_INTEGER (9007199254740991)
    await adminPool.query(
      `UPDATE public.crm_deals SET amount_cents = 9007199254740993::bigint WHERE id = $1::uuid`,
      [dealId],
    );

    const minorExpRes = await fetchApi(
      'POST',
      '/v1/objects/deal/export.csv',
      {
        columns: [
          { key: 'title', label: 'title' },
          { key: 'amount_cents', label: 'amount_cents', money: true },
        ],
      },
      { orgId: BIGINT_ORG },
    );
    assert.equal(minorExpRes.status, 200);
    const minorRows = parseRfc4180Rows(await minorExpRes.text());
    assert.deepEqual(minorRows[0], ['title', 'amount_cents']);
    assert.equal(minorRows[1][0], 'BigInt Precision Deal');
    assert.equal(minorRows[1][1], '9007199254740993', 'must NOT lose precision to 9007199254740992');

    const majorExpRes = await fetchApi(
      'POST',
      '/v1/objects/deal/export.csv',
      {
        columns: [
          { key: 'title', label: 'title' },
          { key: 'amount_cents', label: 'amount', money: true },
        ],
      },
      { orgId: BIGINT_ORG },
    );
    assert.equal(majorExpRes.status, 200);
    const majorRows = parseRfc4180Rows(await majorExpRes.text());
    assert.deepEqual(majorRows[0], ['title', 'amount']);
    assert.equal(majorRows[1][1], '90071992547409.93', 'major-unit BigInt formatting must stay exact to the cent');
  });
});
