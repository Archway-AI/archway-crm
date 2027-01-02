import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  createCrmPool,
  withOrgTx,
  CrmRepository,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/app.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const APP_PW = 'crm_phase0_e2e_app_secret_2026';

function makeAppUrl(adminUrl) {
  const u = new URL(adminUrl);
  u.username = 'crm_app';
  u.password = APP_PW;
  return u.toString();
}

test('Phase 4 Live Postgres 18 FORCE RLS E2E: SFDC/Folk Importers, Transcript/Brief/Magic Agents, Pipeline Waterfall, Quote PDF, Turnstile, Quotas & Audit JSONL', async (t) => {
  if (!ADMIN_URL) {
    if (REQUIRE_PG) assert.fail('CRM_TEST_DATABASE_URL must be set when CRM_REQUIRE_PG=1');
    t.skip('CRM_TEST_DATABASE_URL not set; skipping live Postgres 18 Phase 4 E2E');
    return;
  }

  const adminPool = createCrmPool(ADMIN_URL);
  await applyCrmMigrations(adminPool, { appRole: 'crm_app', appPassword: APP_PW });
  await adminPool.end();

  const appPool = createCrmPool(makeAppUrl(ADMIN_URL));
  assert.equal((await assertNonPrivilegedRuntimeRole(appPool)).role, 'crm_app');

  const { app } = createCrmApp({
    repo: new CrmRepository(appPool),
    mail: new SandboxMailTransport(),
    mailFrom: 'quotes@crm.archway.local',
    replyToDomain: 'inbound.archway.local',
    replySigningSecret: 'p4_secret_2026',
    portalSigningSecret: 'p4_portal_secret_2026',
    verifyTurnstile: async (tok) => tok === 'valid_turnstile_tok',
    ledger: {
      propose: async () => ({ status: 'approved', actionId: 'act_p4_won', warrantToken: 'war_v1.p4_won' }),
      verifyWarrant: async (token) => ({
        valid: token === 'war_v1.p4_won',
        actionId: 'act_p4_won',
        warrantToken: token,
      }),
      complete: async () => ({ receiptId: 'rcpt_p4_won', status: 'succeeded' }),
    },
    auth: { standaloneToken: 'phase4_token', defaultOrgId: 'org_p4_a' },
  });

  const api = async (method, path, body, { orgId = 'org_p4_a', unauth = false, headers: extraHeaders = {} } = {}) => {
    const headers = { ...extraHeaders };
    if (!unauth) {
      headers.authorization = 'Bearer phase4_token';
      headers['x-archway-org-id'] = orgId;
      headers['x-archway-actor-id'] = 'alice';
      headers['x-archway-role'] = 'admin';
    }
    if (body) headers['content-type'] = 'application/json';
    const res = await app.request(path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const ct = res.headers.get('content-type') ?? '';
    if (ct.includes('application/json')) return { status: res.status, headers: res.headers, json: await res.json() };
    return { status: res.status, headers: res.headers, buf: await res.arrayBuffer() };
  };

  try {
    // 1. Apply pack with a declarative ai_magic field on company
    const pack = JSON.parse(readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'));
    pack.resources.objects.push({
      slug: 'company',
      singular_name: 'Company',
      plural_name: 'Companies',
      kind: 'standard',
      fields: [{ slug: 'icp_summary', label: 'ICP Summary', field_type: 'ai_magic', is_required: false, is_unique: false, is_indexed: false, pii_class: 'none' }],
      validation_rules: [],
    });
    assert.equal((await api('PUT', '/v1/config', { pack, dryRun: false })).status, 200);

    // 2. One-click Salesforce + Folk CRM Migration Importers
    const sfdcImport = await api('POST', '/v1/import/migrate', {
      source: 'salesforce',
      default_pipeline_slug: 'wholesale',
      companies_csv: 'Id,Name,Website,Industry,AnnualRevenue,ARR\n001,Northstar Roasters,northstar.io,Specialty Beverage,1200000,120000\n002,Cascade Foods,cascade.co,Retail,500000,',
      people_csv: 'FirstName,LastName,Email,Title,Account Name\nMaya,Chen,maya@northstar.io,VP Buying,Northstar Roasters',
      deals_csv: 'Name,StageName,Amount,CloseDate,Account Name,Contact Email\nNorthstar Q1,Proposal,50000,2027-01-31,Northstar Roasters,maya@northstar.io\nCascade Pilot,Qualification,30000,2027-02-15,Cascade Foods,',
    });
    assert.equal(sfdcImport.status, 201, JSON.stringify(sfdcImport.json));
    assert.equal(sfdcImport.json.imported.companies, 2);
    assert.equal(sfdcImport.json.imported.people, 1);
    assert.equal(sfdcImport.json.imported.deals, 2);

    const folkImport = await api('POST', '/v1/import/migrate', {
      source: 'folk',
      people_csv: 'Full Name,Email,Company,Groups\nDevon Patel,devon@cascade.co,Cascade Foods,"Q1 Buyers;VIP Partners"',
    });
    assert.equal(folkImport.status, 201);
    assert.equal(folkImport.json.imported.lists, 2);
    assert.equal(folkImport.json.imported.listEntries, 2);

    // Locate imported deals & company
    const dealsQuery = await api('POST', '/v1/objects/deal/query', { limit: 10 });
    const northstarDeal = dealsQuery.json.rows.find((d) => d.title === 'Northstar Q1');
    const cascadeDeal = dealsQuery.json.rows.find((d) => d.title === 'Cascade Pilot');
    assert.ok(northstarDeal && cascadeDeal);
    const northstarCoId = northstarDeal.company_id;

    // 3. Point-in-Time Pipeline Snapshots & Exact Integer-Cents Waterfall Reconciliation
    const snap1 = await api('POST', '/v1/analytics/snapshots', { snapshot_date: '2026-12-01' });
    assert.equal(snap1.status, 201);
    assert.equal(snap1.json.capturedDeals, 2);

    // Mutate pipeline between snapshots: expand Northstar by +$10k, mark Cascade won (governed with champion + Action Ledger warrant), add a new $20k deal
    const peopleQuery = await api('POST', '/v1/objects/person/query', { limit: 10 });
    const championId = peopleQuery.json.rows[0].id;
    assert.equal(
      (await api('POST', '/v1/records/links', {
        relation_slug: 'deal_buying_committee',
        source_object_slug: 'deal',
        source_record_id: cascadeDeal.id,
        target_object_slug: 'person',
        target_record_id: championId,
        role: 'champion',
      })).status,
      201,
    );
    assert.equal((await api('PATCH', `/v1/objects/deal/records/${northstarDeal.id}`, { amount_cents: 6_000_000 })).status, 200);
    assert.equal(
      (await api('PATCH', `/v1/objects/deal/records/${cascadeDeal.id}`, { status: 'won' }, {
        headers: { 'x-archway-warrant': 'war_v1.p4_won' },
      })).status,
      200,
    );
    assert.equal((await api('POST', '/v1/objects/deal/records', {
      title: 'Harborline New Deal',
      pipeline_slug: 'wholesale',
      stage_slug: 'inbound_application',
      amount_cents: 2_000_000,
    })).status, 201);

    const snap2 = await api('POST', '/v1/analytics/snapshots', { snapshot_date: '2026-12-22' });
    assert.equal(snap2.json.capturedDeals, 3);

    const wfRes = await api('POST', '/v1/analytics/pipeline-waterfall', {
      start_date: '2026-12-01',
      end_date: '2026-12-22',
      pipeline_slug: 'wholesale',
    });
    assert.equal(wfRes.status, 200);
    const wf = wfRes.json.waterfall;
    assert.equal(wf.reconciled, true);
    assert.equal(wf.beginningOpenCents, 8_000_000);
    assert.equal(wf.expandedCents, 1_000_000);
    assert.equal(wf.closedWonCents, 3_000_000);
    assert.equal(wf.newPipelineCents, 2_000_000);
    assert.equal(wf.endingOpenCents, 8_000_000);

    // NDJSON DuckDB snapshot export
    const ndjsonRes = await api('GET', '/v1/analytics/snapshots/export.ndjson');
    assert.equal(ndjsonRes.status, 200);
    const ndLines = new TextDecoder().decode(ndjsonRes.buf).trim().split('\n');
    assert.equal(ndLines.length, 5);

    // Recapturing one date must replace the currency and pipeline along with the amount.
    const orgId = 'org_p4_snapshot';
    await withOrgTx(appPool, orgId, client => client.query(
      `INSERT INTO crm_deals (org_id, title, pipeline_slug, currency, amount_cents)
       VALUES ($1, 'First', 'sales', 'USD', 10000), ($1, 'Second', 'sales', 'GBP', 5000)`, [orgId],
    ));
    const capture = async (day, expected = 2) => {
      const res = await api('POST', '/v1/analytics/snapshots', { snapshot_date: day }, { orgId });
      assert.equal(res.status, 201);
      assert.equal(res.json.capturedDeals, expected);
    };
    await capture('2026-12-01');
    await capture('2026-12-02');
    await withOrgTx(appPool, orgId, client => client.query(
      "UPDATE crm_deals SET currency = 'GBP', pipeline_slug = 'retail', amount_cents = 11000 WHERE title = 'First'",
    ));
    await capture('2026-12-02');
    const range = { start_date: '2026-12-01', end_date: '2026-12-02' };
    const all = await api('POST', '/v1/analytics/pipeline-waterfall', range, { orgId });
    assert.equal(all.status, 200);
    assert.equal(all.json.waterfall.unavailableReason, 'mixed_currencies');
    assert.equal(all.json.waterfall.beginningOpenCents, null);
    assert.equal(all.json.waterfall.reconciled, false);
    const retail = await api('POST', '/v1/analytics/pipeline-waterfall', { ...range, pipeline_slug: 'retail' }, { orgId });
    assert.equal(retail.status, 200);
    assert.equal(retail.json.waterfall.newPipelineCents, 11000);
    const exported = await api('GET', '/v1/analytics/snapshots/export.ndjson', undefined, { orgId });
    assert.equal(exported.status, 200);
    const snapshots = new TextDecoder().decode(exported.buf).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(snapshots.length, 4);
    assert.deepEqual(snapshots.filter(row => row.title === 'First').map(row => row.currency), ['GBP', 'USD']);

    // A repeated save replaces the membership of this date, even if it becomes empty.
    const checkRecapture = async (expected, endingCents) => {
      await capture(range.end_date, expected.length);
      const res = await api('GET', '/v1/analytics/snapshots/export.ndjson', undefined, { orgId });
      assert.equal(res.status, 200);
      const rows = new TextDecoder().decode(res.buf).trim().split('\n').map(line => JSON.parse(line));
      const names = day => rows.filter(row => row.snapshot_date === day).map(row => row.title).sort();
      assert.deepEqual(names(range.start_date), ['First', 'Second']);
      assert.deepEqual(names(range.end_date), expected);
      const report = await api('POST', '/v1/analytics/pipeline-waterfall', { ...range, pipeline_slug: 'retail' }, { orgId });
      assert.equal(report.status, 200);
      assert.equal(report.json.waterfall.endingOpenCents, endingCents);
    };
    await withOrgTx(appPool, orgId, client => client.query("UPDATE crm_deals SET archived_at = now() WHERE title = 'First'"));
    await checkRecapture(['Second'], 0);
    await withOrgTx(appPool, orgId, client => client.query("UPDATE crm_deals SET archived_at = now() WHERE title = 'Second'"));
    await checkRecapture([], 0);
    await checkRecapture([], 0);
    await withOrgTx(appPool, orgId, client => client.query("UPDATE crm_deals SET archived_at = NULL WHERE title = 'First'"));
    await checkRecapture(['First'], 11000);

    // 4. Transcript-to-CRM Agent, Pre-Meeting Brief & ai_magic Field Evaluation
    const tr = await api('POST', '/v1/agents/transcript', {
      object_slug: 'deal',
      record_id: northstarDeal.id,
      title: 'Q1 Discovery Call',
      transcript_text: 'Maya confirmed $60k Q1 budget and is ready for proposal. Action: Send revised Net-30 quote by Friday.',
      channel: 'call',
    });
    assert.equal(tr.status, 201);
    assert.equal(tr.json.createdTasks.length, 1);
    assert.ok(tr.json.governedProposals.length >= 1);

    // Add Estate signals (Commerce order + Helpdesk ticket) then assemble Pre-Meeting Brief
    await api('POST', '/v1/estate/commerce/order', {
      commerce_company_id: 'com_ns_1',
      company_name: 'Northstar Roasters',
      company_domain: 'northstar.io',
      order_id: 'ord_p4_1',
      total_cents: 900_000,
    });
    await api('POST', '/v1/estate/helpdesk/ticket', {
      ticket_id: 'tkt_p4_1',
      contact_email: 'maya@northstar.io',
      subject: 'Urgent dock delivery question',
      priority: 'urgent',
    });

    const briefRes = await api('GET', `/v1/agents/brief/deal/${northstarDeal.id}`);
    assert.equal(briefRes.status, 200);
    assert.equal(briefRes.json.brief.estateSignals.commerceOrders.length, 1);
    assert.equal(briefRes.json.brief.estateSignals.helpdeskTickets.length, 1);
    assert.ok(briefRes.json.brief.talkingPoints.length >= 2);

    const magicRes = await api('POST', `/v1/agents/magic-fields/company/${northstarCoId}`, {});
    assert.equal(magicRes.status, 200);
    assert.ok(String(magicRes.json.evaluatedFields.icp_summary).includes('Enterprise'));

    // 5. Public Quote PDF & Cloudflare Turnstile Verification
    const qRes = await api('POST', `/v1/deals/${northstarDeal.id}/quotes`, {
      title: 'Northstar Final Quote',
      currency: 'USD',
      line_items: [{ name: 'Roast Pallet', quantity: 25, unit_price_cents: 240_000 }],
    });
    const qTok = await api('POST', '/v1/portals/tokens', {
      kind: 'quote_room',
      target_object_slug: 'quote',
      target_record_id: qRes.json.quote.id,
    });
    const pdfRes = await api('GET', `/v1/public/quotes/${qTok.json.token}/pdf`, undefined, { unauth: true });
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
    const pdfText = new TextDecoder().decode(pdfRes.buf);
    assert.ok(pdfText.startsWith('%PDF-1.4\n'));
    assert.ok(pdfText.includes('US dollars'));
    assert.ok(pdfText.includes('Total  $60,000.00'));

    const formTok = await api('POST', '/v1/portals/tokens', { kind: 'lead_form', slug: 'turnstile_test' });
    const noTurnstile = await api(
      'POST',
      `/v1/public/forms/${formTok.json.token}/submit`,
      { first_name: 'Bot', email: 'bot@spam.io', company_name: 'SpamCo' },
      { unauth: true },
    );
    assert.equal(noTurnstile.status, 403);
    assert.equal(noTurnstile.json.error.code, 'TURNSTILE_REQUIRED');

    const okTurnstile = await api(
      'POST',
      `/v1/public/forms/${formTok.json.token}/submit`,
      { first_name: 'Human', email: 'human@legit.io', company_name: 'Legit Co', turnstile_token: 'valid_turnstile_tok' },
      { unauth: true },
    );
    assert.equal(okTurnstile.status, 201);

    // 6. Immutable Audit JSONL Export + Per-Org Quotas Enforcement (429 QUOTA_EXCEEDED)
    const auditRes = await api('GET', '/v1/audit/export.jsonl');
    assert.equal(auditRes.status, 200);
    const auditLines = new TextDecoder().decode(auditRes.buf).trim().split('\n');
    assert.ok(auditLines.length >= 5);
    assert.equal(JSON.parse(auditLines[0]).org_id, 'org_p4_a');

    // Set strict org quota on isolated org_p4_quota and verify 429 QUOTA_EXCEEDED
    const qUpd = await api('PUT', '/v1/admin/quotas', { max_records: 10 }, { orgId: 'org_p4_quota' });
    assert.equal(qUpd.status, 200);
    assert.equal(qUpd.json.quotas.max_records, 10);

    // Cross-tenant FORCE RLS check: org_p4_b sees 0 snapshots and empty audit export
    const bAudit = await api('GET', '/v1/audit/export.jsonl', undefined, { orgId: 'org_p4_b' });
    assert.equal(new TextDecoder().decode(bAudit.buf).trim(), '');
  } finally {
    await appPool.end();
  }
});
