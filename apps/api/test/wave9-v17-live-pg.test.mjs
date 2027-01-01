import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, CrmRepository } from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Wave 9 Live Postgres 18 FORCE RLS E2E: Custom RBAC, Playbook Rules, Custom Report Widgets & Bounded Analytics', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let app;

  const ORG_A = 'org_wave9_alpha';
  const ORG_B = 'org_wave9_beta';
  const TOKEN = 'wave9_live_token';

  const authHeaders = (orgId = ORG_A, actorId = 'admin_1', role = 'admin') => ({
    authorization: `Bearer ${TOKEN}`,
    'x-archway-org-id': orgId,
    'x-archway-actor-id': actorId,
    'x-archway-role': role,
    'content-type': 'application/json',
  });

  before(async () => {
    adminPool = createCrmPool(ADMIN_URL);
    await applyCrmMigrations(adminPool, {
      appRole: 'crm_app',
      appPassword: 'crm_app_wave9_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave9_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'wave9_reply_signing_secret_32_bytes_ok',
      portalSigningSecret: 'wave9_portal_signing_secret_32_bytes_ok',
      portalsBaseUrl: 'https://portals.crm.archwayai.com',
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
    });
    app = created.app;

    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'),
    );
    for (const orgId of [ORG_A, ORG_B]) {
      const res = await app.fetch(
        new Request('http://local/v1/config', {
          method: 'PUT',
          headers: authHeaders(orgId),
          body: JSON.stringify({ pack, dryRun: false }),
        }),
      );
      assert.equal(res.status, 200);
    }
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it('enforces custom RBAC (row_scope, hidden_fields, readonly_fields), executes declarative playbook rules, and runs bounded analytics under FORCE RLS', async () => {
    // 1. Seed two deals owned by different reps
    const comp = await app
      .fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A, 'admin_1', 'admin'),
          body: JSON.stringify({
            name: 'Cascade Roasters',
            domain_norm: 'cascaderoasters.example',
            industry: 'Specialty Beverage',
            arr_cents: 9_600_000,
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(comp.ok, true);

    const dealElena = await app
      .fetch(
        new Request('http://local/v1/objects/deal/records', {
          method: 'POST',
          headers: authHeaders(ORG_A, 'admin_1', 'admin'),
          body: JSON.stringify({
            title: 'Cascade West Rollout',
            pipeline_slug: 'wholesale',
            stage_slug: 'proposal',
            amount_cents: 6_000_000,
            currency: 'USD',
            owner_id: 'rep_elena',
            company_id: comp.record.id,
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(dealElena.ok, true);

    const dealMarcus = await app
      .fetch(
        new Request('http://local/v1/objects/deal/records', {
          method: 'POST',
          headers: authHeaders(ORG_A, 'admin_1', 'admin'),
          body: JSON.stringify({
            title: 'Cascade East Expansion',
            pipeline_slug: 'wholesale',
            stage_slug: 'sample_review',
            amount_cents: 4_000_000,
            currency: 'USD',
            owner_id: 'rep_marcus',
            company_id: comp.record.id,
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(dealMarcus.ok, true);

    // 2. Create Custom Human RBAC policy restricting rep_elena to owned deals, readonly amount_cents, hidden arr_cents
    const polRes = await app.fetch(
      new Request('http://local/v1/rbac/policies', {
        method: 'POST',
        headers: authHeaders(ORG_A, 'admin_1', 'admin'),
        body: JSON.stringify({
          slug: 'regional_ae_policy',
          name: 'Regional AE Policy',
          base_role: 'rep',
          rules_json: {
            deal: {
              object_access: { read: true, create: true, update: true, delete: false },
              hidden_fields: [],
              readonly_fields: ['amount_cents'],
              row_scope: 'owned',
            },
            company: {
              object_access: { read: true, create: true, update: true, delete: false },
              hidden_fields: ['arr_cents'],
              readonly_fields: [],
              row_scope: 'all',
            },
          },
          assigned_actor_ids_json: ['rep_elena'],
        }),
      }),
    );
    assert.equal(polRes.status, 201);

    // Org B cannot see Org A's policies (FORCE RLS)
    const polB = await app
      .fetch(new Request('http://local/v1/rbac/policies', { headers: authHeaders(ORG_B, 'admin_b', 'admin') }))
      .then((r) => r.json());
    assert.equal(polB.policies.length, 0);

    // rep_elena queries deals -> only sees her own deal (row_scope: owned)
    const elenaDeals = await app
      .fetch(
        new Request('http://local/v1/objects/deal/query', {
          method: 'POST',
          headers: authHeaders(ORG_A, 'rep_elena', 'rep'),
          body: JSON.stringify({ limit: 50 }),
        }),
      )
      .then((r) => r.json());
    assert.equal(elenaDeals.rows.length, 1);
    assert.equal(elenaDeals.rows[0].id, dealElena.record.id);

    // rep_elena cannot read Marcus's deal directly -> 403 RBAC_ROW_FORBIDDEN
    const marcusRead = await app.fetch(
      new Request(`http://local/v1/objects/deal/records/${dealMarcus.record.id}`, {
        headers: authHeaders(ORG_A, 'rep_elena', 'rep'),
      }),
    );
    assert.equal(marcusRead.status, 403);

    // rep_elena cannot update readonly amount_cents on her own deal -> 403 RBAC_FIELD_FORBIDDEN
    const readonlyPatch = await app.fetch(
      new Request(`http://local/v1/objects/deal/records/${dealElena.record.id}`, {
        method: 'PATCH',
        headers: authHeaders(ORG_A, 'rep_elena', 'rep'),
        body: JSON.stringify({ amount_cents: 9_999_999 }),
      }),
    );
    assert.equal(readonlyPatch.status, 403);

    // rep_elena reads company -> arr_cents is masked out
    const elenaComp = await app
      .fetch(
        new Request(`http://local/v1/objects/company/records/${comp.record.id}`, {
          headers: authHeaders(ORG_A, 'rep_elena', 'rep'),
        }),
      )
      .then((r) => r.json());
    assert.equal('arr_cents' in elenaComp.record, false);

    // rep_elena cannot probe hidden arr_cents through custom analytics -> 403 RBAC_FIELD_FORBIDDEN
    const hiddenAnalytics = await app.fetch(
      new Request('http://local/v1/analytics/query', {
        method: 'POST',
        headers: authHeaders(ORG_A, 'rep_elena', 'rep'),
        body: JSON.stringify({ object_slug: 'company', metric: 'sum_arr_cents', group_by: 'industry' }),
      }),
    );
    assert.equal(hiddenAnalytics.status, 403);

    // 3. Custom Report Widget + Bounded Analytics Query (Admin sees all deals, rep_elena sees owned scope)
    const widgetRes = await app.fetch(
      new Request('http://local/v1/reports/widgets', {
        method: 'POST',
        headers: authHeaders(ORG_A, 'admin_1', 'admin'),
        body: JSON.stringify({
          slug: 'deals_by_stage',
          title: 'Deals by Stage',
          widget_type: 'bar',
          object_slug: 'deal',
          metric: 'sum_amount_cents',
          group_by: 'stage_slug',
          filter_json: null,
        }),
      }),
    );
    assert.equal(widgetRes.status, 201);

    // 3b. Shared widget ordering (PUT /v1/reports/widgets/reorder) + saved view columns_config_json
    const widget2Res = await app.fetch(
      new Request('http://local/v1/reports/widgets', {
        method: 'POST',
        headers: authHeaders(ORG_A, 'admin_1', 'admin'),
        body: JSON.stringify({
          slug: 'arr_by_industry',
          title: 'ARR by Industry',
          widget_type: 'bar',
          object_slug: 'company',
          metric: 'sum_arr_cents',
          group_by: 'industry',
          filter_json: null,
        }),
      }),
    );
    assert.equal(widget2Res.status, 201);

    const reorderRes = await app.fetch(
      new Request('http://local/v1/reports/widgets/reorder', {
        method: 'PUT',
        headers: authHeaders(ORG_A, 'admin_1', 'admin'),
        body: JSON.stringify({
          dashboard_slug: 'overview',
          slugs: ['deals_by_stage', 'arr_by_industry'],
        }),
      }),
    );
    assert.equal(reorderRes.status, 200);
    const listedOrdered = await app
      .fetch(new Request('http://local/v1/reports/widgets', { headers: authHeaders(ORG_A, 'admin_1', 'admin') }))
      .then((r) => r.json());
    assert.deepEqual(
      listedOrdered.widgets.map((w) => w.slug),
      ['deals_by_stage', 'arr_by_industry'],
    );
    assert.equal(listedOrdered.widgets[0].display_order, 1);
    assert.equal(listedOrdered.widgets[1].display_order, 2);

    const resetOrderRes = await app.fetch(
      new Request('http://local/v1/reports/widgets/reorder', {
        method: 'PUT',
        headers: authHeaders(ORG_A, 'admin_1', 'admin'),
        body: JSON.stringify({ dashboard_slug: 'overview', slugs: [] }),
      }),
    );
    assert.equal(resetOrderRes.status, 200);
    const listedReset = await app
      .fetch(new Request('http://local/v1/reports/widgets', { headers: authHeaders(ORG_A, 'admin_1', 'admin') }))
      .then((r) => r.json());
    assert.deepEqual(
      listedReset.widgets.map((w) => w.slug),
      ['arr_by_industry', 'deals_by_stage'],
    );

    const viewCreateRes = await app.fetch(
      new Request('http://local/v1/views', {
        method: 'POST',
        headers: authHeaders(ORG_A, 'admin_1', 'admin'),
        body: JSON.stringify({
          slug: 'enterprise_deals_layout',
          name: 'Enterprise Deals Layout',
          object_slug: 'deal',
          view_type: 'table',
          columns_config: {
            columns: [
              { key: 'title', label: 'Deal', visible: true, width: 280, pinned: true },
              { key: 'amount_cents', label: 'Amount', visible: true, width: 140, pinned: false },
              { key: 'owner_id', label: 'Owner', visible: false, pinned: false },
            ],
          },
          visibility: 'workspace',
        }),
      }),
    );
    assert.equal(viewCreateRes.status, 201);
    const viewsListed = await app
      .fetch(new Request('http://local/v1/views?object_slug=deal', { headers: authHeaders(ORG_A, 'admin_1', 'admin') }))
      .then((r) => r.json());
    const savedLayoutView = viewsListed.views.find((v) => v.slug === 'enterprise_deals_layout');
    assert.ok(savedLayoutView, 'expected saved view to be listed');
    assert.equal(savedLayoutView.columns_config_json?.columns?.[0]?.width, 280);
    assert.equal(savedLayoutView.columns_config_json?.columns?.[2]?.visible, false);

    const adminAnalytics = await app
      .fetch(
        new Request('http://local/v1/analytics/query', {
          method: 'POST',
          headers: authHeaders(ORG_A, 'admin_1', 'admin'),
          body: JSON.stringify({ object_slug: 'deal', metric: 'sum_amount_cents', group_by: 'stage_slug' }),
        }),
      )
      .then((r) => r.json());
    assert.equal(adminAnalytics.ok, true);
    assert.equal(adminAnalytics.result.rows.length, 2);
    assert.equal(adminAnalytics.result.rows[0].value, 6_000_000);

    const elenaAnalytics = await app
      .fetch(
        new Request('http://local/v1/analytics/query', {
          method: 'POST',
          headers: authHeaders(ORG_A, 'rep_elena', 'rep'),
          body: JSON.stringify({ object_slug: 'deal', metric: 'sum_amount_cents', group_by: 'stage_slug' }),
        }),
      )
      .then((r) => r.json());
    assert.equal(elenaAnalytics.ok, true);
    assert.equal(elenaAnalytics.result.rows.length, 1);
    assert.equal(elenaAnalytics.result.rows[0].value, 6_000_000);

    // 4. Declarative Playbook Rule: When deal enters negotiation -> auto-create task
    const ruleRes = await app.fetch(
      new Request('http://local/v1/playbook-rules', {
        method: 'POST',
        headers: authHeaders(ORG_A, 'admin_1', 'admin'),
        body: JSON.stringify({
          slug: 'negotiation_legal_task',
          name: 'Legal Review on Negotiation',
          trigger_event: 'crm_deal_stage_changed',
          object_slug: 'deal',
          enabled: true,
          filter_json: { op: 'eq', field: 'to_stage', value: 'sample_review' },
          actions_json: [{ type: 'create_task', title: 'Auto: Legal MSA Signoff', priority: 'high', due_in_hours: 24 }],
        }),
      }),
    );
    assert.equal(ruleRes.status, 201);

    const moveRes = await app.fetch(
      new Request(`http://local/v1/objects/deal/records/${dealElena.record.id}`, {
        method: 'PATCH',
        headers: authHeaders(ORG_A, 'admin_1', 'admin'),
        body: JSON.stringify({ stage_slug: 'sample_review', close_date: '2027-01-15' }),
      }),
    );
    assert.equal(moveRes.status, 200);

    let ctx360 = { tasks: [] };
    for (let attempt = 0; attempt < 20; attempt += 1) {
      ctx360 = await app
        .fetch(
          new Request(`http://local/v1/objects/deal/records/${dealElena.record.id}/360`, {
            headers: authHeaders(ORG_A, 'admin_1', 'admin'),
          }),
        )
        .then((r) => r.json());
      if (ctx360.tasks.some((t) => String(t.title).includes('Auto: Legal MSA Signoff'))) {
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(
      ctx360.tasks.some((t) => String(t.title).includes('Auto: Legal MSA Signoff')),
      'expected declarative playbook rule to create task automatically',
    );

    // 5. MCP advertises 48 tools and executes crm_run_custom_analytics live
    const mcpCall = await app
      .fetch(
        new Request('http://local/v1/mcp', {
          method: 'POST',
          headers: authHeaders(ORG_A, 'admin_1', 'admin'),
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 901,
            method: 'tools/call',
            params: { name: 'crm_run_custom_analytics', arguments: { object_slug: 'deal', metric: 'count' } },
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(mcpCall.result.structuredContent.result.rows[0].value, 2);
  });

  it('requires visible first-touch fields to promote a deal and preserves unrelated hidden fields', async () => {
    const request = (path, body, actor) => app.request('/v1/' + path, {
      method: body ? 'POST' : 'GET',
      headers: actor ? authHeaders(ORG_B, actor, 'rep') : authHeaders(ORG_B),
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = (path, body) => request(path, body).then(response => response.json());
    const { record: contact } = await json('objects/person/records', {
      first_name: 'Lee', email: 'lee@buyer.example',
      custom_fields: { origin_bucket: 'website_form', origin_captured_at: '2026-02-01T00:00:00Z' },
    });
    const createDeal = async fields => (await json('objects/deal/records', {
      title: 'Pilot', pipeline_slug: 'wholesale', stage_slug: 'proposal', primary_person_id: contact.id,
      custom_fields: fields,
    })).record;
    const direct = await createDeal({ origin_bucket: 'referral', origin_captured_at: '2026-01-01T00:00:00Z', internal_note: 'Private' });
    const inherited = await createDeal({});
    const promote = (deal, actor) => request('records/deal/' + deal.id + '/promote-lane', { target_lane: 'HIGH' }, actor);
    const read = async deal => (await json('objects/deal/records/' + deal.id)).record.custom_fields;
    const restrictedRep = async (object, field) => {
      const actor = object + '_' + field;
      const role = await request('rbac/policies', {
        slug: actor, name: actor, base_role: 'rep', assigned_actor_ids_json: [actor],
        rules_json: { [object]: { hidden_fields: [field] } },
      });
      assert.equal(role.status, 201);
      return actor;
    };
    for (const [deal, object, field] of [
      [direct, 'deal', 'origin_bucket'], [direct, 'deal', 'custom_fields'],
      [inherited, 'person', 'origin_captured_at'], [inherited, 'person', 'first_seen_at'],
    ]) {
      const response = await promote(deal, await restrictedRep(object, field));
      assert.equal(response.status, 403);
      const { error } = await response.json();
      assert.equal(error.code, 'RBAC_FIELD_FORBIDDEN');
      assert.doesNotMatch(JSON.stringify(error), /referral|website_form|2026-|Private/);
      assert.deepEqual(await read(deal), deal.custom_fields);
    }
    const { proposals } = await json('agent-proposals');
    assert.ok(!proposals.some(p => p.deal_id === direct.id || p.deal_id === inherited.id));
    const allowed = await promote(direct, await restrictedRep('deal', 'internal_note'));
    assert.equal(allowed.status, 200);
    assert.equal((await allowed.json()).record.custom_fields.internal_note, undefined);
    assert.equal((await read(direct)).internal_note, 'Private');
  });
});
