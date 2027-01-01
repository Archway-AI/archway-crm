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
    // Verify strictly descending arr_cents order across page boundary (>200)
    assert.equal(rows[1][0], 'Bob SaaS Co 105');
    assert.equal(rows[1][3], '20105.00');
    assert.equal(rows[230][0], 'Alice SaaS Co 001');
    assert.equal(rows[230][3], '10001.00');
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
        return (n * 1000).toFixed(2);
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

  it('documents POST /v1/objects/{slug}/export.csv and completeness headers in OpenAPI', async () => {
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
  });
});
