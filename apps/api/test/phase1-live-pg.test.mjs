import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  createCrmPool,
  CrmRepository,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/app.js';
import { ConnectionsEventEmitter } from '../dist/events.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const APP_PW = 'crm_phase0_e2e_app_secret_2026';

function makeAppUrl(adminUrl) {
  const u = new URL(adminUrl);
  u.username = 'crm_app';
  u.password = APP_PW;
  return u.toString();
}

test('Phase 1 Live Postgres 18 FORCE RLS E2E: Today, Pipeline Board, 360 Context, NL Filter, CSV Dedupe, Routing, CDP Sync & Tenant Isolation', async (t) => {
  if (!ADMIN_URL) {
    if (REQUIRE_PG) assert.fail('CRM_TEST_DATABASE_URL must be set when CRM_REQUIRE_PG=1');
    t.skip('CRM_TEST_DATABASE_URL not set; skipping live Postgres 18 Phase 1 E2E');
    return;
  }

  // Bootstrap schema & least-privilege role
  const adminPool = createCrmPool(ADMIN_URL);
  await applyCrmMigrations(adminPool, { appRole: 'crm_app', appPassword: APP_PW });
  await adminPool.end();

  const appPool = createCrmPool(makeAppUrl(ADMIN_URL));
  const roleInfo = await assertNonPrivilegedRuntimeRole(appPool);
  assert.equal(roleInfo.role, 'crm_app');

  const events = new ConnectionsEventEmitter();
  const { app } = createCrmApp({
    repo: new CrmRepository(appPool),
    mail: new SandboxMailTransport(),
    mailFrom: 'quotes@crm.archway.local',
    replyToDomain: 'inbound.archway.local',
    replySigningSecret: 'test_secret',
    events,
    auth: { standaloneToken: 'phase1_token', defaultOrgId: 'org_p1_a' },
  });

  const api = async (method, path, body, orgId = 'org_p1_a') => {
    const res = await app.request(path, {
      method,
      headers: {
        authorization: 'Bearer phase1_token',
        'x-archway-org-id': orgId,
        'x-archway-actor-id': 'alice',
        'x-archway-role': 'admin',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    return { status: res.status, headers: res.headers, json };
  };

  try {
    // 1. Apply b2b-wholesale-commerce pack to org_p1_a
    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'),
    );
    const applied = await api('PUT', '/v1/config', { pack, dryRun: false });
    assert.equal(applied.status, 200);
    assert.equal(applied.json.applied, true);

    // 2. Verify GET /v1/metadata returns custom object + wholesale pipeline + teams + lists
    const metaRes = await api('GET', '/v1/metadata');
    assert.equal(metaRes.status, 200);
    assert.ok(metaRes.json.objects.some((o) => o.slug === 'wholesale_contract'));
    assert.ok(metaRes.json.pipelines.some((p) => p.slug === 'wholesale'));

    // 3. Seed Company + Person + Deal + Buying Committee Link + Draft Quote + Custom Contract
    const compRes = await api('POST', '/v1/composite', {
      rollbackOnFail: true,
      operations: [
        {
          refId: 'co',
          op: 'upsert',
          object: 'company',
          uniqueField: 'domain_norm',
          data: { name: 'Northstar Roasters', domain_norm: 'northstar.io', industry: 'Specialty Beverage', arr_cents: 42_000_000, owner_id: 'alice' },
        },
        {
          refId: 'p',
          op: 'upsert',
          object: 'person',
          uniqueField: 'primary_email_norm',
          data: { first_name: 'Maya', last_name: 'Chen', primary_email_norm: 'maya@northstar.io', title: 'VP Buying', company_id: '@co.id', relationship_score: 82 },
        },
        {
          refId: 'deal',
          op: 'create',
          object: 'deal',
          data: {
            title: 'Northstar Q1 Wholesale',
            pipeline_slug: 'wholesale',
            stage_slug: 'proposal',
            amount_cents: 4_800_000,
            probability_bps: 6000,
            close_date: '2026-12-30',
            company_id: '@co.id',
            primary_person_id: '@p.id',
          },
        },
        {
          refId: 'link',
          op: 'link',
          data: {
            relation_slug: 'deal_buying_committee',
            source_object_slug: 'deal',
            source_record_id: '@deal.id',
            target_object_slug: 'person',
            target_record_id: '@p.id',
            role: 'champion',
          },
        },
      ],
    });
    assert.equal(compRes.status, 201, JSON.stringify(compRes.json));
    const dealId = compRes.json.results.deal.id;
    const personId = compRes.json.results.p.id;

    // Create draft quote (shows up in /v1/today Needs Decision)
    const quoteRes = await api('POST', `/v1/deals/${dealId}/quotes`, {
      title: 'Northstar Quote v1',
      currency: 'USD',
      recipient_email: 'maya@northstar.io',
      line_items: [{ name: 'Roast Pallet', quantity: 20, unit_price_cents: 240_000 }],
    });
    assert.equal(quoteRes.status, 201);

    // Create custom wholesale_contract record
    const contractRes = await api('POST', '/v1/objects/wholesale_contract/records', {
      display_name: 'WC-2026-999',
      contract_code: 'WC-2026-999',
      payment_terms: 'net_30',
      annual_commitment_cents: 4_800_000,
      company_id: compRes.json.results.co.id,
    });
    assert.equal(contractRes.status, 201, JSON.stringify(contractRes.json));
    const contractId = contractRes.json.record.id;

    // 4. Activities & Tasks lifecycle
    const actRes = await api('POST', '/v1/activities', {
      object_slug: 'deal',
      record_id: dealId,
      kind: 'call',
      summary: 'Aligned with Maya on Q1 delivery cadence',
    });
    assert.equal(actRes.status, 201);

    const taskRes = await api('POST', '/v1/tasks', {
      object_slug: 'deal',
      record_id: dealId,
      title: 'Send finalized price list PDF',
      priority: 'high',
    });
    assert.equal(taskRes.status, 201);
    const taskId = taskRes.json.task.id;

    // 5. Verify GET /v1/today
    const todayRes = await api('GET', '/v1/today');
    assert.equal(todayRes.status, 200);
    assert.equal(todayRes.json.summary.openDealsCount, 1);
    assert.equal(todayRes.json.summary.openPipelineCents, 4_800_000);
    assert.equal(todayRes.json.summary.weightedPipelineCents, 2_880_000);
    assert.equal(todayRes.json.pendingQuotes.length, 1);
    assert.equal(todayRes.json.openTasks.length, 1);

    // Complete task and verify auto-logged task_done activity
    const doneTask = await api('PATCH', `/v1/tasks/${taskId}`, { status: 'completed' });
    assert.equal(doneTask.status, 200);
    assert.equal(doneTask.json.task.status, 'completed');

    // 6. Verify GET /v1/pipelines/wholesale/board
    const boardRes = await api('GET', '/v1/pipelines/wholesale/board');
    assert.equal(boardRes.status, 200);
    assert.equal(boardRes.json.totals.rawCents, 4_800_000);
    assert.equal(boardRes.json.totals.weightedCents, 2_880_000);
    const propCol = boardRes.json.columns.find((c) => c.stage.slug === 'proposal');
    assert.equal(propCol.dealCount, 1);
    assert.equal(propCol.deals[0].company_name, 'Northstar Roasters');

    // 7. Verify Universal 360 Context on standard Deal AND Custom Object
    const deal360 = await api('GET', `/v1/objects/deal/records/${dealId}/context`);
    assert.equal(deal360.status, 200);
    assert.equal(deal360.json.related.company.name, 'Northstar Roasters');
    assert.equal(deal360.json.related.people.length, 1);
    assert.equal(deal360.json.related.people[0].committee_role, 'champion');
    assert.equal(deal360.json.related.quotes.length, 1);
    assert.ok(deal360.json.activities.some((a) => a.kind === 'task_done'));

    const custom360 = await api('GET', `/v1/objects/wholesale_contract/records/${contractId}/context`);
    assert.equal(custom360.status, 200);
    assert.equal(custom360.json.object.kind, 'custom');
    assert.equal(custom360.json.record.values_json.contract_code, 'WC-2026-999');

    // 8. Verify NL-to-Filter-AST executes cleanly through crm-kernel + live Postgres 18!
    const nlRes = await api('POST', '/v1/nl-filter', {
      object_slug: 'deal',
      query: 'open deals > $25k in proposal largest first',
    });
    assert.equal(nlRes.status, 200);
    assert.ok(nlRes.json.chips.length >= 3);

    const queryRes = await api('POST', '/v1/objects/deal/query', {
      filter: nlRes.json.filter,
      sort: nlRes.json.sort,
      limit: 20,
    });
    assert.equal(queryRes.status, 200, JSON.stringify(queryRes.json));
    assert.equal(queryRes.json.rows.length, 1);
    assert.equal(queryRes.json.rows[0].id, dealId);

    // 9. Verify CSV Bulk Preview (crm-kernel exact + fuzzy dedupe) and Live Import
    const csvText = [
      'Company Name,Domain,Industry,Annual Revenue',
      'Northstar Roasters,northstar.io,Specialty Beverage,450000',
      'Northstar Roasters West,northstar-west.io,Specialty Beverage,300000',
      'Fresh Brand Co,freshbrand.co,Retail,200000',
    ].join('\n');

    const csvPreview = await api('POST', '/v1/bulk/csv', {
      object_slug: 'company',
      unique_field: 'domain_norm',
      csv_text: csvText,
      dry_run: true,
    });
    assert.equal(csvPreview.status, 200);
    assert.equal(csvPreview.json.exactUpdates, 1);
    assert.ok(csvPreview.json.creates + csvPreview.json.possibleDuplicates === 2);

    const csvRun = await api('POST', '/v1/bulk/csv', {
      object_slug: 'company',
      unique_field: 'domain_norm',
      csv_text: csvText,
      dry_run: false,
    });
    assert.equal(csvRun.status, 201);
    assert.equal(csvRun.json.job.processed_rows, 3);
    assert.equal(csvRun.json.job.failed_rows, 0);

    // 10. Deterministic Inbound Lead Routing (owner stickiness + round-robin fallback)
    const stickyRoute = await api('POST', '/v1/routing/inbound', {
      email: 'sam@northstar.io',
      first_name: 'Sam',
      last_name: 'Lee',
      company_name: 'Northstar Roasters',
      source: 'wholesale_form',
      create_deal: true,
      pipeline_slug: 'wholesale',
      round_robin_pool: ['bob', 'carol'],
    });
    assert.equal(stickyRoute.status, 201, JSON.stringify(stickyRoute.json));
    assert.equal(stickyRoute.json.assignedOwnerId, 'alice');
    assert.equal(stickyRoute.json.routingReason, 'existing_account_owner');
    assert.ok(stickyRoute.json.deal.id);

    const rrRoute = await api('POST', '/v1/routing/inbound', {
      email: 'alex@netnewbrand.com',
      first_name: 'Alex',
      company_name: 'Net New Brand',
      source: 'partner_referral',
      round_robin_pool: ['bob', 'carol'],
    });
    assert.equal(rrRoute.status, 201);
    assert.ok(['bob', 'carol'].includes(rrRoute.json.assignedOwnerId));
    assert.equal(rrRoute.json.routingReason, 'round_robin_pool');
    assert.ok(events.emitted.some((e) => e.event.event_name === 'crm_lead_routed'));

    // 11. connections-cdp Cohort Sync honoring consent_state='withdrawn'
    const cdpRes = await api('POST', '/v1/cdp/cohort-sync', {
      cohort_slug: 'cdp_high_intent_buyers',
      cohort_name: 'CDP High-Intent Buyers',
      members: [
        {
          email: 'maya@northstar.io',
          first_name: 'Maya',
          last_name: 'Chen',
          cdp_profile_id: 'cdp_prof_1',
          consent_state: 'granted',
          traits: { intent_score: 94 },
        },
        {
          email: 'optout@freshbrand.co',
          first_name: 'Pat',
          last_name: 'Optout',
          cdp_profile_id: 'cdp_prof_2',
          consent_state: 'withdrawn',
          traits: { intent_score: 88 },
        },
      ],
    });
    assert.equal(cdpRes.status, 200, JSON.stringify(cdpRes.json));
    assert.equal(cdpRes.json.upserted, 1);
    assert.equal(cdpRes.json.consentSuppressed, 1);

    const listEntries = await api('GET', '/v1/lists/cdp_high_intent_buyers/entries');
    assert.equal(listEntries.status, 200);
    assert.equal(listEntries.json.entries.length, 1);
    assert.equal(listEntries.json.entries[0].primary_email_norm, 'maya@northstar.io');

    // 12. Strict Cross-Tenant FORCE RLS Isolation Check (org_p1_b sees zero records from org_p1_a)
    const bToday = await api('GET', '/v1/today', undefined, 'org_p1_b');
    assert.equal(bToday.status, 200);
    assert.equal(bToday.json.summary.openDealsCount, 0);
    assert.equal(bToday.json.openTasks.length, 0);

    const bDeal = await api('GET', `/v1/objects/deal/records/${dealId}/context`, undefined, 'org_p1_b');
    assert.equal(bDeal.status, 404);

    const bLists = await api('GET', '/v1/lists', undefined, 'org_p1_b');
    assert.equal(bLists.status, 200);
    assert.equal(bLists.json.lists.length, 0);
  } finally {
    await appPool.end();
  }
});
