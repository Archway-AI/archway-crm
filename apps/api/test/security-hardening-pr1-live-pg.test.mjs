import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  CrmWave6Repository,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { deriveOrgSlackSigningSecret } from '@archwayai/crm-workers';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('PR-1 Security Hardening Live Postgres 18 Suite (MCP RBAC, Search Visibility, Stage-Gate, Concurrency, Budgets, Connectors, Route RBAC, Slack)', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let repo;
  let wave6;
  let app;

  const suffix = randomBytes(4).toString('hex');
  const ORG_A = `org_sec_pr1_${suffix}`;
  const TOKEN = 'pr1_security_hardening_live_token_32_bytes_ok';
  const WEBHOOK_SECRET = 'pr1_webhook_master_secret_32_bytes_minimum_ok';
  const connectorSeenAuth = [];

  const authHeaders = (actorId = 'admin_alice', role = 'admin', extra = {}) => ({
    authorization: `Bearer ${TOKEN}`,
    'x-archway-org-id': ORG_A,
    'x-archway-actor-id': actorId,
    'x-archway-role': role,
    'content-type': 'application/json',
    ...extra,
  });

  const apiJson = async (path, init = {}) => {
    const res = await app.fetch(new Request(`http://local${path}`, init));
    const json = await res.json().catch(() => null);
    return { status: res.status, headers: res.headers, json };
  };

  const mcpCall = async (toolName, args, headers) => {
    const res = await apiJson('/v1/mcp', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      }),
    });
    return res;
  };

  before(async () => {
    adminPool = createCrmPool(ADMIN_URL);
    await applyCrmMigrations(adminPool, {
      appRole: 'crm_app',
      appPassword: 'crm_app_pr1_sec_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_pr1_sec_test_password_2026';
    appPool = createCrmPool(parsed.toString());
    repo = new CrmRepository(appPool);
    wave6 = new CrmWave6Repository(appPool);

    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'pr1_reply_signing_secret_32_bytes_minimum_ok',
      portalSigningSecret: 'pr1_portal_signing_secret_32_bytes_minimum_ok',
      webhookMasterSecret: WEBHOOK_SECRET,
      vaultMasterKey: 'pr1_vault_master_key_32_bytes_minimum_ok_1234',
      connectBrokerUrl: 'https://connect.example.com',
      connectBrokerToken: 'broker_tok',
      oauthFetch: async (url) => {
        if (String(url).includes('/v1/bindings/')) {
          return new Response(JSON.stringify({ access_token: 'resolved_vendor_bearer_tok' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ok: false }), { status: 404 });
      },
      connectorFetch: async (_url, init) => {
        const hdrs = new Headers(init?.headers);
        connectorSeenAuth.push(hdrs.get('authorization'));
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (body.method === 'initialize') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { protocolVersion: '2025-11-25', serverInfo: { name: 'vendor', version: '1.0' }, capabilities: { tools: {} } },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (body.method === 'notifications/initialized') {
          return new Response('', { status: 202 });
        }
        if (body.method === 'tools/list') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: {
                tools: [
                  { name: 'lookup_account', description: 'Read-only lookup', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } },
                  { name: 'mutate_account', description: 'Write op', annotations: { readOnlyHint: false }, inputSchema: { type: 'object' } },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (body.method === 'tools/call') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id,
              result: { content: [{ type: 'text', text: 'ok' }], structuredContent: { echoed: body.params?.name } },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'unknown' } }), { status: 200 });
      },
      ledger: {
        propose: async () => ({ status: 'approved', actionId: 'act_sec_1', warrantToken: 'war_v1.sec_ok' }),
        verifyWarrant: async (tok, _act, binding) => ({
          valid: tok === 'war_v1.sec_ok',
          actionId: 'act_sec_1',
          warrantToken: tok,
          target: binding?.target,
          subject: binding?.subject,
          inputDigest: binding?.inputDigest,
        }),
        complete: async () => ({ receiptId: 'rcpt_sec_1', status: 'succeeded' }),
      },
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
    });
    app = created.app;

    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'),
    );
    const cfgRes = await apiJson('/v1/config', {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify({ pack, dryRun: false }),
    });
    assert.equal(cfgRes.status, 200);
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it('enforces crm_role_policies custom RBAC parity across /v1/mcp reads, queries, writes, search, reports, and merges', async () => {
    // Seed 2 companies + 2 deals owned by different reps
    const co1 = (
      await apiJson('/v1/objects/company/records', {
        method: 'POST',
        headers: authHeaders('rep_alice', 'rep'),
        body: JSON.stringify({ name: 'Alice Coffee Co', domain_norm: 'alicecoffee.example', owner_id: 'rep_alice' }),
      })
    ).json.record;
    const co2 = (
      await apiJson('/v1/objects/company/records', {
        method: 'POST',
        headers: authHeaders('rep_bob', 'rep'),
        body: JSON.stringify({ name: 'Bob Tea Co', domain_norm: 'bobtea.example', owner_id: 'rep_bob' }),
      })
    ).json.record;
    const personAlice = (
      await apiJson('/v1/objects/person/records', {
        method: 'POST',
        headers: authHeaders('rep_alice', 'rep'),
        body: JSON.stringify({
          first_name: 'Alice',
          last_name: 'Buyer',
          primary_email_norm: 'alice@alicecoffee.example',
          company_id: co1.id,
          owner_id: 'rep_alice',
        }),
      })
    ).json.record;
    const personBob = (
      await apiJson('/v1/objects/person/records', {
        method: 'POST',
        headers: authHeaders('rep_bob', 'rep'),
        body: JSON.stringify({
          first_name: 'Bob',
          last_name: 'Seller',
          primary_email_norm: 'bob@bobtea.example',
          company_id: co2.id,
          owner_id: 'rep_bob',
        }),
      })
    ).json.record;

    const dealAlice = (
      await apiJson('/v1/objects/deal/records', {
        method: 'POST',
        headers: authHeaders('rep_alice', 'rep'),
        body: JSON.stringify({
          title: 'Alice Owned Deal',
          pipeline_slug: 'wholesale',
          stage_slug: 'inbound_application',
          amount_cents: 500_000,
          company_id: co1.id,
          primary_person_id: personAlice.id,
          owner_id: 'rep_alice',
        }),
      })
    ).json.record;
    const dealBob = (
      await apiJson('/v1/objects/deal/records', {
        method: 'POST',
        headers: authHeaders('rep_bob', 'rep'),
        body: JSON.stringify({
          title: 'Bob Secret Deal',
          pipeline_slug: 'wholesale',
          stage_slug: 'inbound_application',
          amount_cents: 9_900_000,
          company_id: co2.id,
          primary_person_id: personBob.id,
          owner_id: 'rep_bob',
        }),
      })
    ).json.record;

    // Assign restrictive custom RBAC policy to rep_alice
    const polRes = await apiJson('/v1/rbac/policies', {
      method: 'POST',
      headers: authHeaders('admin_alice', 'admin'),
      body: JSON.stringify({
        slug: 'restricted_rep_mcp',
        name: 'Restricted Rep',
        base_role: 'rep',
        assigned_actor_ids_json: ['rep_alice'],
        rules_json: {
          deal: {
            object_access: { read: true, create: true, update: true, delete: false },
            hidden_fields: ['amount_cents'],
            readonly_fields: ['probability_bps'],
            row_scope: 'owned',
          },
          company: {
            object_access: { read: true, create: true, update: true, delete: false },
            hidden_fields: ['arr_cents'],
            readonly_fields: [],
            row_scope: 'owned',
          },
          person: {
            object_access: { read: true, create: true, update: true, delete: false },
            hidden_fields: [],
            readonly_fields: [],
            row_scope: 'owned',
          },
        },
      }),
    });
    assert.equal(polRes.status, 201);

    const aliceHdr = authHeaders('rep_alice', 'rep');

    // 1. crm_query_records returns only Alice's deal and strips hidden amount_cents
    const qRes = await mcpCall('crm_query_records', { object: 'deal', limit: 20 }, aliceHdr);
    assert.equal(qRes.status, 200);
    const rows = qRes.json.result.structuredContent.rows;
    assert.ok(rows.some((r) => r.id === dealAlice.id));
    assert.ok(!rows.some((r) => r.id === dealBob.id));
    assert.equal('amount_cents' in rows.find((r) => r.id === dealAlice.id), false);

    // 2. Filtering by hidden amount_cents fails closed with RBAC_FIELD_FORBIDDEN
    const probeRes = await mcpCall(
      'crm_query_records',
      { object: 'deal', filter: { op: 'gte', field: 'amount_cents', value: 100 } },
      aliceHdr,
    );
    assert.equal(probeRes.json.result.isError, true);
    assert.equal(JSON.parse(probeRes.json.result.content[0].text).code, 'RBAC_FIELD_FORBIDDEN');

    // 3. crm_get_record on Bob's deal fails closed with RBAC_ROW_FORBIDDEN
    const getBob = await mcpCall('crm_get_record', { object: 'deal', id: dealBob.id }, aliceHdr);
    assert.equal(getBob.json.result.isError, true);
    assert.equal(JSON.parse(getBob.json.result.content[0].text).code, 'RBAC_ROW_FORBIDDEN');

    // 4. crm_update_record writing hidden/readonly field fails closed with RBAC_FIELD_FORBIDDEN
    const writeHidden = await mcpCall(
      'crm_update_record',
      { object: 'deal', id: dealAlice.id, patch: { amount_cents: 123 } },
      aliceHdr,
    );
    assert.equal(writeHidden.json.result.isError, true);
    assert.equal(JSON.parse(writeHidden.json.result.content[0].text).code, 'RBAC_FIELD_FORBIDDEN');

    // 5. crm_get_pipeline_board masks amount_cents and omits Bob's deal
    const boardRes = await mcpCall('crm_get_pipeline_board', { pipeline_slug: 'wholesale' }, aliceHdr);
    const board = boardRes.json.result.structuredContent;
    assert.equal(board.totals.rawCents, 0);
    const allBoardDeals = board.columns.flatMap((col) => col.deals);
    assert.ok(!allBoardDeals.some((d) => d.id === dealBob.id));

    // 6. crm_get_forecast & crm_get_revenue_report denied under row_scope='owned'
    const forecastRes = await mcpCall('crm_get_forecast', {}, aliceHdr);
    assert.equal(forecastRes.json.result.isError, true);
    assert.equal(JSON.parse(forecastRes.json.result.content[0].text).code, 'RBAC_OBJECT_FORBIDDEN');

    const reportRes = await mcpCall('crm_get_revenue_report', {}, aliceHdr);
    assert.equal(reportRes.json.result.isError, true);
    assert.equal(JSON.parse(reportRes.json.result.content[0].text).code, 'RBAC_OBJECT_FORBIDDEN');

    // 7. crm_hybrid_search omits Bob's out-of-scope deal and masks hidden text
    const searchRes = await mcpCall('crm_hybrid_search', { query: 'Secret Deal' }, aliceHdr);
    assert.ok(!searchRes.json.result.structuredContent.hits.some((h) => h.record_id === dealBob.id));

    // 8. REST & MCP merge denied when policy forbids delete or row_scope mismatches
    const restMergeDenied = await apiJson('/v1/objects/company/merge', {
      method: 'POST',
      headers: aliceHdr,
      body: JSON.stringify({ winner_id: co1.id, loser_id: co2.id }),
    });
    assert.equal(restMergeDenied.status, 403);

    const mcpMergeDenied = await mcpCall(
      'crm_propose_merge',
      { object: 'company', winner_id: co1.id, loser_id: co2.id, warrant_token: 'war_v1.sec_ok' },
      aliceHdr,
    );
    assert.equal(mcpMergeDenied.json.result.isError, true);
    assert.equal(JSON.parse(mcpMergeDenied.json.result.content[0].text).code, 'RBAC_OBJECT_FORBIDDEN');

    // 9. REST enrich-batch denied when record is outside actor row_scope
    const batchDenied = await apiJson('/v1/objects/company/enrich-batch', {
      method: 'POST',
      headers: aliceHdr,
      body: JSON.stringify({ record_ids: [co2.id], apply_fields: false }),
    });
    assert.equal(batchDenied.status, 403);

    // 10. crm_run_deal_desk_autopilot enforces row_scope on both recipes and masks hidden amount_cents
    const autopilotPricingBob = await mcpCall(
      'crm_run_deal_desk_autopilot',
      {
        recipe: 'pricing_objection',
        deal_id: dealBob.id,
        buyer_email: 'bob@bobtea.example',
        requested_discount_bps: 800,
        objection_summary: 'Asking for 8% off',
      },
      aliceHdr,
    );
    assert.equal(autopilotPricingBob.json.result.isError, true);
    assert.equal(JSON.parse(autopilotPricingBob.json.result.content[0].text).code, 'RBAC_ROW_FORBIDDEN');

    const autopilotRescueBob = await mcpCall(
      'crm_run_deal_desk_autopilot',
      { recipe: 'stale_deal_rescue', deal_id: dealBob.id, days_since_activity: 20 },
      aliceHdr,
    );
    assert.equal(autopilotRescueBob.json.result.isError, true);
    assert.equal(JSON.parse(autopilotRescueBob.json.result.content[0].text).code, 'RBAC_ROW_FORBIDDEN');

    const autopilotRescueAlice = await mcpCall(
      'crm_run_deal_desk_autopilot',
      { recipe: 'stale_deal_rescue', deal_id: dealAlice.id, days_since_activity: 20 },
      aliceHdr,
    );
    assert.equal(autopilotRescueAlice.json.result.isError, undefined);
    const aliceRescueRationale = String(autopilotRescueAlice.json.result.structuredContent?.proposal?.rationale ?? '');
    assert.ok(!aliceRescueRationale.includes('5,000'), 'Hidden deal amount_cents must not leak into autopilot rationale');

    // 11. crm_clip_upsert blocks overwriting or reading another rep's company/person by domain_norm or primary_email_norm
    const clipBobCo = await mcpCall(
      'crm_clip_upsert',
      {
        source_url: 'https://bobtea.example/about',
        company: { name: 'Hijacked Bob Tea', domain: 'bobtea.example' },
      },
      aliceHdr,
    );
    assert.equal(clipBobCo.json.result.isError, true);
    assert.equal(JSON.parse(clipBobCo.json.result.content[0].text).code, 'RBAC_ROW_FORBIDDEN');

    const clipBobPerson = await mcpCall(
      'crm_clip_upsert',
      {
        source_url: 'https://bobtea.example/team',
        person: { full_name: 'Hijacked Bob', email: 'bob@bobtea.example', title: 'Intruder' },
      },
      aliceHdr,
    );
    assert.equal(clipBobPerson.json.result.isError, true);
    assert.equal(JSON.parse(clipBobPerson.json.result.content[0].text).code, 'RBAC_ROW_FORBIDDEN');

    const clipAliceCo = await mcpCall(
      'crm_clip_upsert',
      {
        source_url: 'https://alicecoffee.example/about',
        company: { name: 'Alice Coffee Co', domain: 'alicecoffee.example' },
      },
      aliceHdr,
    );
    assert.equal(clipAliceCo.json.result.isError, undefined);
    assert.equal(clipAliceCo.json.result.structuredContent.company.id, co1.id);
    assert.equal('arr_cents' in clipAliceCo.json.result.structuredContent.company, false);

    // 12. crm_composite upsert blocks overwriting another rep's company or person and rolls back cleanly
    const compositeBobCo = await mcpCall(
      'crm_composite',
      {
        operations: [
          {
            refId: 'hijack_co',
            op: 'upsert',
            object: 'company',
            uniqueField: 'domain_norm',
            data: { name: 'Composite Hijacked Tea', domain_norm: 'bobtea.example' },
          },
        ],
      },
      aliceHdr,
    );
    assert.equal(compositeBobCo.json.result.isError, true);
    assert.equal(JSON.parse(compositeBobCo.json.result.content[0].text).code, 'RBAC_ROW_FORBIDDEN');

    const compositeBobPerson = await mcpCall(
      'crm_composite',
      {
        operations: [
          {
            refId: 'hijack_person',
            op: 'upsert',
            object: 'person',
            uniqueField: 'primary_email_norm',
            data: { first_name: 'Hijacked', primary_email_norm: 'bob@bobtea.example' },
          },
        ],
      },
      aliceHdr,
    );
    assert.equal(compositeBobPerson.json.result.isError, true);
    assert.equal(JSON.parse(compositeBobPerson.json.result.content[0].text).code, 'RBAC_ROW_FORBIDDEN');

    // Verify Bob's company and person remained completely untouched in DB
    const bobCoAfter = (await apiJson(`/v1/objects/company/records/${co2.id}`, { headers: authHeaders() })).json.record;
    assert.equal(bobCoAfter.name, 'Bob Tea Co');
    const bobPersonAfter = (await apiJson(`/v1/objects/person/records/${personBob.id}`, { headers: authHeaders() })).json.record;
    assert.equal(bobPersonAfter.first_name, 'Bob');
    assert.equal(bobPersonAfter.last_name, 'Seller');

    const compositeAliceOk = await mcpCall(
      'crm_composite',
      {
        operations: [
          {
            refId: 'own_co',
            op: 'upsert',
            object: 'company',
            uniqueField: 'domain_norm',
            data: { name: 'Alice Coffee Co Updated', domain_norm: 'alicecoffee.example' },
          },
        ],
      },
      aliceHdr,
    );
    assert.equal(compositeAliceOk.json.result.isError, undefined);
    assert.equal(compositeAliceOk.json.result.structuredContent.results.own_co.id, co1.id);
    assert.equal('arr_cents' in compositeAliceOk.json.result.structuredContent.results.own_co, false);

    // 13. crm_get_meeting_brief blocks Bob's deal and runs through masked mcpRepo on Alice's deal
    const briefBob = await mcpCall('crm_get_meeting_brief', { object: 'deal', id: dealBob.id }, aliceHdr);
    assert.equal(briefBob.json.result.isError, true);
    assert.equal(JSON.parse(briefBob.json.result.content[0].text).code, 'RBAC_ROW_FORBIDDEN');

    const briefAlice = await mcpCall('crm_get_meeting_brief', { object: 'deal', id: dealAlice.id }, aliceHdr);
    assert.equal(briefAlice.json.result.isError, undefined);
    assert.equal(briefAlice.json.result.structuredContent.recordId, dealAlice.id);

    // 14. Composite @ref.<hidden_field> smuggling is blocked on BOTH MCP and REST POST /v1/composite
    const leakOps = {
      operations: [
        {
          refId: 'deal_1',
          op: 'update',
          object: 'deal',
          recordId: dealAlice.id,
          data: { title: 'Alice Owned Deal Ping' },
        },
        {
          refId: 'smuggle_co',
          op: 'create',
          object: 'company',
          data: { name: '@deal_1.amount_cents' },
        },
      ],
    };
    const mcpLeakAttempt = await mcpCall('crm_composite', leakOps, aliceHdr);
    assert.equal(mcpLeakAttempt.json.result.isError, true);
    assert.equal(JSON.parse(mcpLeakAttempt.json.result.content[0].text).code, 'RBAC_FIELD_FORBIDDEN');

    const restLeakAttempt = await apiJson('/v1/composite', {
      method: 'POST',
      headers: aliceHdr,
      body: JSON.stringify(leakOps),
    });
    assert.equal(restLeakAttempt.status, 403);
    assert.equal(restLeakAttempt.json.error.code, 'RBAC_FIELD_FORBIDDEN');

    // Nested hidden custom field cannot be smuggled via @ref.custom_fields either (intermediate result is masked)
    const nestedSecretDeal = (
      await apiJson('/v1/objects/deal/records', {
        method: 'POST',
        headers: authHeaders('admin_alice', 'admin'),
        body: JSON.stringify({
          title: 'Nested Secret Deal',
          pipeline_slug: 'wholesale',
          stage_slug: 'inbound_application',
          amount_cents: 120_000,
          owner_id: 'rep_cf_hide',
          custom_fields: { secret_margin: '42pct', public_tier: 'gold' },
        }),
      })
    ).json.record;
    const nestedPolRes = await apiJson('/v1/rbac/policies', {
      method: 'POST',
      headers: authHeaders('admin_alice', 'admin'),
      body: JSON.stringify({
        slug: 'hide_nested_margin',
        name: 'Hide Nested Margin',
        base_role: 'rep',
        assigned_actor_ids_json: ['rep_cf_hide'],
        rules_json: {
          deal: {
            object_access: { read: true, create: true, update: true, delete: false },
            hidden_fields: ['secret_margin'],
            readonly_fields: [],
            row_scope: 'owned',
          },
          company: {
            object_access: { read: true, create: true, update: true, delete: false },
            hidden_fields: [],
            readonly_fields: [],
            row_scope: 'owned',
          },
        },
      }),
    });
    assert.equal(nestedPolRes.status, 201);
    const cfCopyComposite = await apiJson('/v1/composite', {
      method: 'POST',
      headers: authHeaders('rep_cf_hide', 'rep'),
      body: JSON.stringify({
        operations: [
          {
            refId: 'd_cf',
            op: 'update',
            object: 'deal',
            recordId: nestedSecretDeal.id,
            data: { title: 'Nested Secret Deal Touched' },
          },
          {
            refId: 'co_cf',
            op: 'create',
            object: 'company',
            data: { name: 'Copied CF Co', custom_fields: '@d_cf.custom_fields' },
          },
        ],
      }),
    });
    assert.equal(cfCopyComposite.status, 201, JSON.stringify(cfCopyComposite.json));
    const copiedCoAdmin = (
      await apiJson(`/v1/objects/company/records/${cfCopyComposite.json.results.co_cf.id}`, { headers: authHeaders() })
    ).json.record;
    assert.equal(copiedCoAdmin.custom_fields.public_tier, 'gold');
    assert.equal('secret_margin' in copiedCoAdmin.custom_fields, false);

    // 15. REST POST /v1/composite enforces row_scope, readonly_fields, and response masking identically to MCP
    const restCompositeBobCo = await apiJson('/v1/composite', {
      method: 'POST',
      headers: aliceHdr,
      body: JSON.stringify({
        operations: [
          {
            refId: 'hijack_rest_co',
            op: 'upsert',
            object: 'company',
            uniqueField: 'domain_norm',
            data: { name: 'REST Composite Hijack', domain_norm: 'bobtea.example' },
          },
        ],
      }),
    });
    assert.equal(restCompositeBobCo.status, 403);
    assert.equal(restCompositeBobCo.json.error.code, 'RBAC_ROW_FORBIDDEN');

    const restCompositeReadonly = await apiJson('/v1/composite', {
      method: 'POST',
      headers: aliceHdr,
      body: JSON.stringify({
        operations: [
          {
            refId: 'ro_deal',
            op: 'update',
            object: 'deal',
            recordId: dealAlice.id,
            data: { probability_bps: 9900 },
          },
        ],
      }),
    });
    assert.equal(restCompositeReadonly.status, 403);
    assert.equal(restCompositeReadonly.json.error.code, 'RBAC_FIELD_FORBIDDEN');

    const restCompositeOwnOk = await apiJson('/v1/composite', {
      method: 'POST',
      headers: aliceHdr,
      body: JSON.stringify({
        operations: [
          {
            refId: 'own_rest_co',
            op: 'upsert',
            object: 'company',
            uniqueField: 'domain_norm',
            data: { name: 'Alice Coffee Co REST Composite', domain_norm: 'alicecoffee.example' },
          },
        ],
      }),
    });
    assert.equal(restCompositeOwnOk.status, 201);
    assert.equal('arr_cents' in restCompositeOwnOk.json.results.own_rest_co, false);

    // 16. REST POST /v1/clipper/upsert enforces row_scope, object_access, readonly_fields, and response masking identically to MCP
    const restClipBobCo = await apiJson('/v1/clipper/upsert', {
      method: 'POST',
      headers: aliceHdr,
      body: JSON.stringify({
        source_url: 'https://bobtea.example/about',
        company: { name: 'REST Clipped Bob Tea', domain: 'bobtea.example' },
      }),
    });
    assert.equal(restClipBobCo.status, 403);
    assert.equal(restClipBobCo.json.error.code, 'RBAC_ROW_FORBIDDEN');

    const restClipBobPerson = await apiJson('/v1/clipper/upsert', {
      method: 'POST',
      headers: aliceHdr,
      body: JSON.stringify({
        source_url: 'https://bobtea.example/team',
        person: { full_name: 'REST Clipped Bob', email: 'bob@bobtea.example', title: 'Intruder' },
      }),
    });
    assert.equal(restClipBobPerson.status, 403);
    assert.equal(restClipBobPerson.json.error.code, 'RBAC_ROW_FORBIDDEN');

    const restClipAliceCo = await apiJson('/v1/clipper/upsert', {
      method: 'POST',
      headers: aliceHdr,
      body: JSON.stringify({
        source_url: 'https://alicecoffee.example/about',
        company: { name: 'Alice Coffee Co', domain: 'alicecoffee.example' },
      }),
    });
    assert.equal(restClipAliceCo.status, 201);
    assert.equal(restClipAliceCo.json.company.id, co1.id);
    assert.equal('arr_cents' in restClipAliceCo.json.company, false);

    // 17. Standard-object PATCH merges custom_fields cleanly so editing field A never collides with readonly sibling field B
    const siblingPerson = (
      await apiJson('/v1/objects/person/records', {
        method: 'POST',
        headers: authHeaders('admin_alice', 'admin'),
        body: JSON.stringify({
          first_name: 'Sibling',
          last_name: 'Tester',
          primary_email_norm: 'sibling@alicecoffee.example',
          owner_id: 'rep_sibling_ro',
          custom_fields: {
            secret_readonly: 'keep_untouched',
            origin_bucket: 'referral',
            origin_captured_at: '2026-02-01T00:00:00.000Z',
            phone: '+1-555-0100',
            tier: 'silver',
          },
        }),
      })
    ).json.record;
    const siblingPol = await apiJson('/v1/rbac/policies', {
      method: 'POST',
      headers: authHeaders('admin_alice', 'admin'),
      body: JSON.stringify({
        slug: 'sibling_ro_policy',
        name: 'Sibling Readonly Policy',
        base_role: 'rep',
        assigned_actor_ids_json: ['rep_sibling_ro'],
        rules_json: {
          person: {
            object_access: { read: true, create: true, update: true, delete: false },
            hidden_fields: [],
            readonly_fields: ['secret_readonly', 'origin_bucket'],
            row_scope: 'owned',
          },
        },
      }),
    });
    assert.equal(siblingPol.status, 201);

    const siblingPatchOk = await apiJson(`/v1/objects/person/records/${siblingPerson.id}`, {
      method: 'PATCH',
      headers: authHeaders('rep_sibling_ro', 'rep'),
      body: JSON.stringify({ custom_fields: { phone: '+1-555-0199' } }),
    });
    assert.equal(siblingPatchOk.status, 200, JSON.stringify(siblingPatchOk.json));
    const siblingReadBack = (
      await apiJson(`/v1/objects/person/records/${siblingPerson.id}`, { headers: authHeaders() })
    ).json.record;
    assert.equal(siblingReadBack.custom_fields.phone, '+1-555-0199');
    assert.equal(siblingReadBack.custom_fields.secret_readonly, 'keep_untouched');
    assert.equal(siblingReadBack.custom_fields.tier, 'silver');
    assert.equal(siblingReadBack.custom_fields.origin_bucket, 'referral');
    assert.equal(siblingReadBack.custom_fields.origin_captured_at, '2026-02-01T00:00:00.000Z');
  });

  it('enforces activity private visibility_level and company/person/deal visibility_scope in hybridSearch', async () => {
    const coPrivate = (
      await apiJson('/v1/objects/company/records', {
        method: 'POST',
        headers: authHeaders('rep_owner', 'rep'),
        body: JSON.stringify({
          name: 'Zirconium Vault Holdings',
          domain_norm: 'zirconium.example',
          owner_id: 'rep_owner',
          visibility_scope: 'owner_only',
        }),
      })
    ).json.record;

    await apiJson('/v1/activities', {
      method: 'POST',
      headers: authHeaders('rep_owner', 'rep'),
      body: JSON.stringify({
        object_slug: 'company',
        record_id: coPrivate.id,
        kind: 'note',
        summary: 'Confidential Zirconium Compensation Note',
        body_text: 'Private founder negotiation details',
        visibility_level: 'private',
      }),
    });

    const ownerHits = await wave6.hybridSearch(
      { orgId: ORG_A, actorId: 'rep_owner', actorKind: 'person', sourceKind: 'api', role: 'rep', teamIds: [] },
      { query: 'Zirconium', objectSlugs: ['company', 'activity'], limit: 20 },
    );
    assert.ok(ownerHits.hits.some((h) => h.object_slug === 'company' && h.record_id === coPrivate.id));
    const actHit = ownerHits.hits.find((h) => h.object_slug === 'activity');
    assert.ok(actHit);
    assert.equal(actHit.metadata.visibility_level, 'private');

    const outsiderHits = await wave6.hybridSearch(
      { orgId: ORG_A, actorId: 'rep_outsider', actorKind: 'person', sourceKind: 'api', role: 'rep', teamIds: [] },
      { query: 'Zirconium', objectSlugs: ['company', 'activity'], limit: 20 },
    );
    assert.equal(
      outsiderHits.hits.some((h) => h.record_id === coPrivate.id || h.object_slug === 'activity'),
      false,
      'Outsider must not see owner_only company or private activity in hybridSearch',
    );
  });

  it('enforces stage-gate & won-approval on direct deal creation and status=won updates, prevents lost-update races, and persists view columns in metadata', async () => {
    const co = (
      await apiJson('/v1/objects/company/records', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ name: 'RaceTest Corp', domain_norm: 'racetest.example' }),
      })
    ).json.record;

    // 1. Direct deal creation into closed_won (without gate fields/champion/warrant) fails closed
    const directWonStage = await apiJson('/v1/objects/deal/records', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        title: 'Bypass Won Stage Create',
        pipeline_slug: 'wholesale',
        stage_slug: 'closed_won',
        amount_cents: 1_000_000,
      }),
    });
    assert.ok(directWonStage.status === 422 || directWonStage.status === 403);

    // 2. Direct deal creation with status='won' in open stage also fails closed
    const directWonStatus = await apiJson('/v1/objects/deal/records', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        title: 'Bypass Won Status Create',
        pipeline_slug: 'wholesale',
        stage_slug: 'inbound_application',
        status: 'won',
        amount_cents: 1_000_000,
      }),
    });
    assert.ok(directWonStatus.status === 422 || directWonStatus.status === 403);

    // 3. Normal deal create succeeds, and PATCH { status: 'won' } without changing stage_slug fails closed
    const deal = (
      await apiJson('/v1/objects/deal/records', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          title: 'Concurrent Deal Initial',
          pipeline_slug: 'wholesale',
          stage_slug: 'inbound_application',
          amount_cents: 2_000_000,
          company_id: co.id,
          close_date: '2027-06-01',
        }),
      })
    ).json.record;

    const wonBypassPatch = await apiJson(`/v1/objects/deal/records/${deal.id}`, {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify({ status: 'won' }),
    });
    assert.ok(wonBypassPatch.status === 422 || wonBypassPatch.status === 403);

    // 4. Concurrent disjoint PATCHes preserve both fields (zero lost updates)
    const [pTitle, pAmount] = await Promise.all([
      apiJson(`/v1/objects/deal/records/${deal.id}`, {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify({ title: 'Concurrent Deal Renamed' }),
      }),
      apiJson(`/v1/objects/deal/records/${deal.id}`, {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify({ amount_cents: 7_777_000 }),
      }),
    ]);
    assert.equal(pTitle.status, 200);
    assert.equal(pAmount.status, 200);

    const finalDeal = (
      await apiJson(`/v1/objects/deal/records/${deal.id}`, { headers: authHeaders() })
    ).json.record;
    assert.equal(finalDeal.title, 'Concurrent Deal Renamed');
    assert.equal(Number(finalDeal.amount_cents), 7_777_000);

    // 5. PUT /v1/views/:slug/columns enforces workspace admin RBAC and persists into GET /v1/metadata
    const repColDenied = await apiJson('/v1/views/active_wholesale_contracts/columns', {
      method: 'PUT',
      headers: authHeaders('rep_other', 'rep'),
      body: JSON.stringify({
        columns: [{ key: 'display_name', visible: true, width: 220, pinned: false }],
      }),
    });
    assert.equal(repColDenied.status, 403);

    const adminColOk = await apiJson('/v1/views/active_wholesale_contracts/columns', {
      method: 'PUT',
      headers: authHeaders('admin_alice', 'admin'),
      body: JSON.stringify({
        columns: [{ key: 'display_name', visible: true, width: 260, pinned: true }],
      }),
    });
    assert.equal(adminColOk.status, 200);

    const metaRes = await apiJson('/v1/metadata', { headers: authHeaders() });
    const viewMeta = metaRes.json.views.find((v) => v.slug === 'active_wholesale_contracts');
    assert.equal(viewMeta?.columns_config_json?.columns?.[0]?.width, 260);
    assert.equal(viewMeta?.columns_config_json?.columns?.[0]?.pinned, true);
  });

  it('does not charge read-only POSTs or read-only MCP calls against agent hourly mutation budget, and enforces connector fail-closed + bearerToken', async () => {
    // Provision an agent principal with budget = 2 mutations/hour
    const principalRes = await apiJson('/v1/agents/principals', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        slug: 'budget_tester',
        display_name: 'Budget Tester',
        role: 'rep',
        autonomy_rung: 'bounded_autonomous',
        max_mutations_per_hour: 2,
        allowed_tools: ['crm_query_records', 'crm_search_semantic', 'crm_create_record'],
      }),
    });
    assert.equal(principalRes.status, 201);
    const agentToken = principalRes.json.api_key;
    const agentHdr = { authorization: `Bearer ${agentToken}`, 'content-type': 'application/json' };

    // Seed one deal to simulate against
    const simDealRes = await apiJson('/v1/objects/deal/records', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        title: 'Sim Target Deal',
        pipeline_slug: 'wholesale',
        stage_slug: 'inbound_application',
        amount_cents: 100000,
      }),
    });
    assert.equal(simDealRes.status, 201);
    const simDealId = simDealRes.json.record.id;

    // Read-only POSTs do not decrement X-Agent-Mutations-Remaining
    for (const [path, body] of [
      ['/v1/objects/deal/query', { limit: 5 }],
      ['/v1/analytics/query', { object_slug: 'deal', metric: 'count' }],
      ['/v1/search/hybrid', { query: 'Concurrent' }],
      ['/v1/agents/simulate', { kind: 'stage_move', deal_id: simDealId, target_stage: 'proposal' }],
    ]) {
      const r = await apiJson(path, { method: 'POST', headers: agentHdr, body: JSON.stringify(body) });
      assert.equal(r.status, 200, `${path} failed: ${JSON.stringify(r.json)}`);
      assert.equal(r.headers.get('x-agent-mutations-remaining'), '2');
    }

    // POST /v1/search/semantic remains default-deny over REST (agents use crm_search_semantic on /v1/mcp)
    const restSemantic = await apiJson('/v1/search/semantic', {
      method: 'POST',
      headers: agentHdr,
      body: JSON.stringify({ query: 'Concurrent' }),
    });
    assert.equal(restSemantic.status, 403);
    assert.equal(restSemantic.json.error.code, 'AGENT_SCOPED_TO_MCP');

    // Read-only MCP JSON-RPC calls (including crm_search_semantic) do not decrement X-Agent-Mutations-Remaining
    for (const rpc of [
      { jsonrpc: '2.0', id: 1, method: 'initialize' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'resources/list' },
      { jsonrpc: '2.0', id: 4, method: 'prompts/list' },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'crm_query_records', arguments: { object: 'deal', limit: 5 } } },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'crm_search_semantic', arguments: { query: 'Concurrent' } } },
    ]) {
      const r = await apiJson('/v1/mcp', { method: 'POST', headers: agentHdr, body: JSON.stringify(rpc) });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('x-agent-mutations-remaining'), '2');
    }

    // Two mutating MCP calls consume budget; 3rd mutating call gets 429 while read-only MCP still works
    for (let i = 1; i <= 2; i += 1) {
      const w = await mcpCall('crm_create_record', { object: 'company', data: { name: `Agent Co ${i}` } }, agentHdr);
      assert.equal(w.status, 200);
      assert.equal(w.headers.get('x-agent-mutations-remaining'), String(2 - i));
    }
    const thirdWrite = await mcpCall('crm_create_record', { object: 'company', data: { name: 'Agent Co 3' } }, agentHdr);
    assert.equal(thirdWrite.status, 429);
    assert.equal(thirdWrite.json.error.code, 'AGENT_BUDGET_EXCEEDED');

    const readAfterExhausted = await mcpCall('crm_query_records', { object: 'deal', limit: 2 }, agentHdr);
    assert.equal(readAfterExhausted.status, 200);

    // Outbound MCP connector: resolves connect: bearerToken and fails closed on uncached/unknown tools
    const saveConn = await apiJson('/v1/connectors/mcp', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        slug: 'vendor_mcp',
        name: 'Vendor MCP',
        endpoint_url: 'https://mcp.vendor.example/rpc',
        auth_mode: 'connect_binding_ref',
        credential_ref: 'connect:primary/vendor',
        allow_writes: false,
      }),
    });
    assert.equal(saveConn.status, 201);

    // Before discovery, invoking an unknown/uncached tool must fail closed (CONNECTOR_WRITES_DISABLED, not treated as readOnly!)
    const uncachedBlocked = await apiJson('/v1/connectors/mcp/vendor_mcp/invoke', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ tool_name: 'uncached_tool', arguments: {} }),
    });
    assert.equal(uncachedBlocked.status, 403);
    assert.equal(uncachedBlocked.json.error.code, 'CONNECTOR_WRITES_DISABLED');

    // Discovery sends resolved bearer token and caches readOnlyHint
    connectorSeenAuth.length = 0;
    const disc = await apiJson('/v1/connectors/mcp/vendor_mcp/discover', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({}),
    });
    assert.equal(disc.status, 200);
    assert.equal(disc.json.discovered_count, 2);
    assert.ok(connectorSeenAuth.includes('Bearer resolved_vendor_bearer_tok'));

    // Cached readOnly tool succeeds with resolved bearer token; cached write tool still blocked
    connectorSeenAuth.length = 0;
    const readInvoke = await apiJson('/v1/connectors/mcp/vendor_mcp/invoke', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ tool_name: 'lookup_account', arguments: { id: '1' } }),
    });
    assert.equal(readInvoke.status, 200);
    assert.ok(connectorSeenAuth.includes('Bearer resolved_vendor_bearer_tok'));

    const writeInvoke = await apiJson('/v1/connectors/mcp/vendor_mcp/invoke', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ tool_name: 'mutate_account', arguments: {} }),
    });
    assert.equal(writeInvoke.status, 403);
    assert.equal(writeInvoke.json.error.code, 'CONNECTOR_WRITES_DISABLED');
  });

  it('enforces admin/owner RBAC on mailboxes, layouts, dashboards, and hardens Slack callback replay & non-escalated actor', async () => {
    // 1. Mailbox limits: owner can update, another rep gets 403
    const mbRes = await apiJson('/v1/mailboxes', {
      method: 'POST',
      headers: authHeaders('rep_owner_mb', 'rep'),
      body: JSON.stringify({
        email_address: 'rep_owner_mb@archwayai.com',
        provider: 'bcc',
        privacy_tier: 'full_content',
      }),
    });
    assert.equal(mbRes.status, 201);
    const mbId = mbRes.json.mailbox.id;

    const otherRepMb = await apiJson(`/v1/mailboxes/${mbId}/limits`, {
      method: 'PATCH',
      headers: authHeaders('rep_intruder', 'rep'),
      body: JSON.stringify({ daily_send_limit: 50 }),
    });
    assert.equal(otherRepMb.status, 403);

    const ownerMbOk = await apiJson(`/v1/mailboxes/${mbId}/limits`, {
      method: 'PATCH',
      headers: authHeaders('rep_owner_mb', 'rep'),
      body: JSON.stringify({ daily_send_limit: 75 }),
    });
    assert.equal(ownerMbOk.status, 200);
    assert.equal(ownerMbOk.json.mailbox.daily_send_limit, 75);
    assert.equal(ownerMbOk.json.mailbox.email_address, 'rep_owner_mb@archwayai.com');

    // 2. Layouts: non-admin rep gets 403, human admin gets 200
    const layoutPayload = {
      compact_header: true,
      sections: [{ id: 'overview', label: 'Overview', column: 'left', visible: true, pinned: true, order: 0 }],
    };
    const repLayout = await apiJson('/v1/layouts/company', {
      method: 'PUT',
      headers: authHeaders('rep_intruder', 'rep'),
      body: JSON.stringify(layoutPayload),
    });
    assert.equal(repLayout.status, 403);

    const adminLayout = await apiJson('/v1/layouts/company', {
      method: 'PUT',
      headers: authHeaders('admin_alice', 'admin'),
      body: JSON.stringify(layoutPayload),
    });
    assert.equal(adminLayout.status, 200);

    // 3. Report dashboards: another rep cannot overwrite or delete creator's dashboard; owner can
    const createdDash = await apiJson('/v1/reports/dashboards', {
      method: 'POST',
      headers: authHeaders('rep_dash_owner', 'rep'),
      body: JSON.stringify({ slug: 'rep_own_board', name: 'Rep Board', digest_schedule: 'off', digest_channel: 'slack' }),
    });
    assert.equal(createdDash.status, 201);

    const otherDelDash = await apiJson('/v1/reports/dashboards/rep_own_board', {
      method: 'DELETE',
      headers: authHeaders('rep_intruder', 'rep'),
    });
    assert.equal(otherDelDash.status, 403);

    const ownerDelDash = await apiJson('/v1/reports/dashboards/rep_own_board', {
      method: 'DELETE',
      headers: authHeaders('rep_dash_owner', 'rep'),
    });
    assert.equal(ownerDelDash.status, 200);
    assert.equal(ownerDelDash.json.deleted, true);

    // 4. Slack callback: atomic DB replay check + non-escalated actor subject to crm_role_policies
    await apiJson('/v1/integrations/slack', {
      method: 'PUT',
      headers: authHeaders(),
      body: JSON.stringify({ team_id: 'T_SEC', default_channel_id: 'C_SEC', enabled: true }),
    });

    const co = (
      await apiJson('/v1/objects/company/records', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ name: 'Slack Target Co', domain_norm: 'slacktarget.example' }),
      })
    ).json.record;
    const prop = await wave6.createAgentProposal(
      { orgId: ORG_A, actorId: 'agent_1', actorKind: 'agent', sourceKind: 'agent', role: 'rep' },
      {
        kind: 'stage_move',
        intent: 'advance_stage',
        confidenceBps: 9000,
        risk: 'standard',
        objectSlug: 'company',
        recordId: co.id,
        headline: 'Approve Slack Test',
        rationale: 'Testing Slack callback hardening',
      },
    );

    // Assign read_only policy to slack:U_READONLY to prove Slack callbacks do not escalate to admin
    await apiJson('/v1/rbac/policies', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        slug: 'slack_readonly_user',
        name: 'Slack Readonly',
        base_role: 'read_only',
        assigned_actor_ids_json: ['slack:U_READONLY'],
        rules_json: {},
      }),
    });

    const signSlack = (payloadObj, tsOffset = 0) => {
      const rawForm = `payload=${encodeURIComponent(JSON.stringify(payloadObj))}`;
      const ts = String(Math.floor(Date.now() / 1000) + tsOffset);
      const secret = deriveOrgSlackSigningSecret(WEBHOOK_SECRET, ORG_A);
      const sig = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${rawForm}`).digest('hex')}`;
      return { rawForm, ts, sig };
    };

    const roSlack = signSlack({
      type: 'block_actions',
      team: { id: 'T_SEC' },
      channel: { id: 'C_SEC' },
      user: { id: 'U_READONLY', username: 'ro_user' },
      actions: [{ action_id: 'crm_proposal_approve', value: prop.id }],
    });
    const roRes = await apiJson(`/v1/public/slack/interactions/${ORG_A}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-slack-request-timestamp': roSlack.ts,
        'x-slack-signature': roSlack.sig,
      },
      body: roSlack.rawForm,
    });
    assert.equal(roRes.status, 403, 'Slack user with read_only policy must not escalate to admin');

    // Authorized Slack rep approves cleanly, and immediate replay is ignored via atomic DB dedupe
    const okSlack = signSlack(
      {
        type: 'block_actions',
        team: { id: 'T_SEC' },
        channel: { id: 'C_SEC' },
        user: { id: 'U_REP', username: 'rep_user' },
        actions: [{ action_id: 'crm_proposal_approve', value: prop.id }],
      },
      1,
    );
    const firstCb = await apiJson(`/v1/public/slack/interactions/${ORG_A}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-slack-request-timestamp': okSlack.ts,
        'x-slack-signature': okSlack.sig,
      },
      body: okSlack.rawForm,
    });
    assert.equal(firstCb.status, 200);
    assert.equal(firstCb.json.decision?.status, 'approved');

    const replayCb = await apiJson(`/v1/public/slack/interactions/${ORG_A}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-slack-request-timestamp': okSlack.ts,
        'x-slack-signature': okSlack.sig,
      },
      body: okSlack.rawForm,
    });
    assert.equal(replayCb.status, 200);
    assert.match(replayCb.json.text ?? '', /Duplicate Slack interaction ignored/);
  });

  it('binds Action Ledger propose() and verifyWarrant() verbatim across all 4 REST flows and rejects tampered/cross-target replays', async () => {
    const canonicalize = (val) => {
      if (val === null || typeof val !== 'object') return val;
      if (Array.isArray(val)) return val.map(canonicalize);
      const out = {};
      for (const key of Object.keys(val).sort()) {
        if (val[key] !== undefined) out[key] = canonicalize(val[key]);
      }
      return out;
    };
    const strictDigest = (val) =>
      createHash('sha256').update(JSON.stringify(canonicalize(val)) ?? 'null').digest('hex');

    // Strict mock ActionLedgerPort that enforces exact (action, target, subject, inputDigest) matching.
    let seq = 0;
    let mode = 'pending_approval';
    const byIdempotency = new Map();
    const warrants = new Map();
    const tokenByActionId = new Map();

    const strictLedger = {
      async propose(req) {
        if (byIdempotency.has(req.idempotencyKey)) {
          const existing = byIdempotency.get(req.idempotencyKey);
          return mode === 'approved'
            ? { status: 'approved', actionId: existing.actionId, warrantToken: existing.warrantToken }
            : {
                status: 'pending_approval',
                actionId: existing.actionId,
                approvalUrl: `https://ledger.example/requests/${existing.actionId}`,
              };
        }
        seq += 1;
        const actionId = `act_strict_${seq}`;
        const warrantToken = `war_v1.strict_${seq}`;
        const entry = {
          actionId,
          warrantToken,
          action: req.action,
          target: req.target,
          subject: req.subject,
          inputDigest: strictDigest(req.input),
        };
        byIdempotency.set(req.idempotencyKey, entry);
        warrants.set(warrantToken, entry);
        tokenByActionId.set(actionId, warrantToken);
        return mode === 'approved'
          ? { status: 'approved', actionId, warrantToken }
          : {
              status: 'pending_approval',
              actionId,
              approvalUrl: `https://ledger.example/requests/${actionId}`,
            };
      },
      async verifyWarrant(token, expectedAction, binding) {
        const entry = warrants.get(token);
        if (!entry) return { valid: false, actionId: '', warrantToken: token, reason: 'unknown warrant' };
        if (!binding?.target || !binding?.subject || !binding?.inputDigest) {
          return { valid: false, actionId: entry.actionId, warrantToken: token, reason: 'missing strict binding' };
        }
        if (entry.action !== expectedAction) {
          return { valid: false, actionId: entry.actionId, warrantToken: token, reason: `action mismatch: ${entry.action} != ${expectedAction}` };
        }
        if (entry.target !== binding.target) {
          return { valid: false, actionId: entry.actionId, warrantToken: token, reason: `target mismatch: ${entry.target} != ${binding.target}` };
        }
        if (entry.subject !== binding.subject) {
          return { valid: false, actionId: entry.actionId, warrantToken: token, reason: `subject mismatch: ${entry.subject} != ${binding.subject}` };
        }
        if (entry.inputDigest !== binding.inputDigest) {
          return { valid: false, actionId: entry.actionId, warrantToken: token, reason: 'inputDigest mismatch' };
        }
        return {
          valid: true,
          actionId: entry.actionId,
          warrantToken: token,
          target: entry.target,
          subject: entry.subject,
          inputDigest: entry.inputDigest,
        };
      },
      async complete(actionId, _token, outcome) {
        return { receiptId: `rcpt_${actionId}`, status: outcome };
      },
    };

    const REST_AGENT_TOKEN = 'strict_rest_agent_token_32_bytes_minimum_ok';
    let strictMailSeq = 0;
    const strictApp = createCrmApp({
      repo,
      mail: {
        provider: 'resend',
        send: async (msg) => ({
          provider: 'resend',
          messageId: `re_strict_${++strictMailSeq}`,
          replyTo: msg.replyTo ?? null,
        }),
      },
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'pr1_reply_signing_secret_32_bytes_minimum_ok',
      portalSigningSecret: 'pr1_portal_signing_secret_32_bytes_minimum_ok',
      webhookMasterSecret: WEBHOOK_SECRET,
      ledger: strictLedger,
      auth: {
        standaloneToken: TOKEN,
        defaultOrgId: ORG_A,
        verifyToken: async (tok) =>
          tok === REST_AGENT_TOKEN
            ? {
                orgId: ORG_A,
                actorId: 'strict_rest_agent',
                actorKind: 'agent',
                sourceKind: 'agent',
                role: 'admin',
                teamIds: [],
              }
            : null,
      },
    }).app;

    const strictApi = async (path, init = {}) => {
      const res = await strictApp.fetch(new Request(`http://local${path}`, init));
      const json = await res.json().catch(() => null);
      return { status: res.status, headers: res.headers, json };
    };
    const restAgentHeaders = () => ({
      authorization: `Bearer ${REST_AGENT_TOKEN}`,
      'content-type': 'application/json',
    });

    // Seed shared company + consented contact for all 4 strict round-trips
    const co = (
      await strictApi('/v1/objects/company/records', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ name: 'Strict Ledger Co', domain_norm: `strict-${suffix}.example` }),
      })
    ).json.record;
    const contact = (
      await strictApi('/v1/objects/person/records', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          first_name: 'Clara',
          last_name: 'Buyer',
          primary_email_norm: `clara-${suffix}@strict.example`,
          company_id: co.id,
          consent_state: 'granted',
        }),
      })
    ).json.record;

    // --- Flow 1a: POST /v1/agent-proposals/:id/decide ---
    mode = 'pending_approval';
    const prop1 = (
      await strictApi('/v1/agent-proposals', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          kind: 'reply_response',
          intent: 'pricing_objection',
          risk: 'high',
          object_slug: 'person',
          record_id: contact.id,
          person_id: contact.id,
          headline: 'Send revised quote terms 1',
          rationale: 'Strict ledger test 1',
          draft_reply_subject: 'Terms 1',
          draft_reply_text: 'Original body 1',
          payload: { from_email: contact.primary_email_norm },
        }),
      })
    ).json.proposal;
    const prop2 = (
      await strictApi('/v1/agent-proposals', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          kind: 'reply_response',
          intent: 'pricing_objection',
          risk: 'high',
          object_slug: 'person',
          record_id: contact.id,
          person_id: contact.id,
          headline: 'Send revised quote terms 2',
          rationale: 'Strict ledger test 2',
          draft_reply_subject: 'Terms 2',
          draft_reply_text: 'Original body 2',
          payload: { from_email: contact.primary_email_norm },
        }),
      })
    ).json.proposal;

    const propPending = await strictApi(`/v1/agent-proposals/${prop1.id}/decide`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        decision: 'approve',
        edited_reply_subject: 'Reviewed Subject',
        edited_reply_text: 'Reviewed Body',
      }),
    });
    assert.equal(propPending.status, 202, JSON.stringify(propPending.json));
    const propWarrant = tokenByActionId.get(propPending.json.actionId);
    assert.ok(propWarrant);

    const propTamperedInput = await strictApi(`/v1/agent-proposals/${prop1.id}/decide`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        decision: 'approve',
        edited_reply_subject: 'Reviewed Subject',
        edited_reply_text: 'Tampered Body',
        warrant_token: propWarrant,
      }),
    });
    assert.equal(propTamperedInput.status, 403);

    const propWrongTarget = await strictApi(`/v1/agent-proposals/${prop2.id}/decide`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        decision: 'approve',
        edited_reply_subject: 'Reviewed Subject',
        edited_reply_text: 'Reviewed Body',
        warrant_token: propWarrant,
      }),
    });
    assert.equal(propWrongTarget.status, 403);

    const propOk = await strictApi(`/v1/agent-proposals/${prop1.id}/decide`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        decision: 'approve',
        edited_reply_subject: 'Reviewed Subject',
        edited_reply_text: 'Reviewed Body',
        warrant_token: propWarrant,
      }),
    });
    assert.equal(propOk.status, 200, JSON.stringify(propOk.json));
    assert.equal(propOk.json.status, 'executed');

    // --- Flow 1b: routes-v25-pipelines.ts (enforceAgentWarrant & POST /v1/deals/:id/transfer-pipeline) ---
    const makeReadyDeal = async (title) => {
      const d = (
        await strictApi('/v1/objects/deal/records', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            title,
            pipeline_slug: 'wholesale',
            stage_slug: 'inbound_application',
            amount_cents: 1_200_000,
            company_id: co.id,
            close_date: '2027-09-01',
          }),
        })
      ).json.record;
      const link = await strictApi('/v1/records/links', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          relation_slug: 'deal_buying_committee',
          source_object_slug: 'deal',
          source_record_id: d.id,
          target_object_slug: 'person',
          target_record_id: contact.id,
          role: 'champion',
        }),
      });
      assert.equal(link.status, 201);
      return d;
    };

    const pipeDeal1 = await makeReadyDeal('Strict Pipeline Deal 1');
    const pipeDeal2 = await makeReadyDeal('Strict Pipeline Deal 2');

    const pipePending = await strictApi(`/v1/deals/${pipeDeal1.id}/transfer-pipeline`, {
      method: 'POST',
      headers: restAgentHeaders(),
      body: JSON.stringify({
        pipeline_slug: 'wholesale',
        stage_slug: 'closed_won',
        notes: 'Approved close 1',
      }),
    });
    assert.equal(pipePending.status, 403, JSON.stringify(pipePending.json));
    assert.equal(pipePending.json.governed, 'pending_approval');
    const pipeWarrant = tokenByActionId.get(pipePending.json.actionId);
    assert.ok(pipeWarrant);

    // Tampered notes -> 403 INVALID_WARRANT
    const pipeTampered = await strictApi(`/v1/deals/${pipeDeal1.id}/transfer-pipeline`, {
      method: 'POST',
      headers: restAgentHeaders(),
      body: JSON.stringify({
        pipeline_slug: 'wholesale',
        stage_slug: 'closed_won',
        notes: 'Tampered notes',
        warrant_token: pipeWarrant,
      }),
    });
    assert.equal(pipeTampered.status, 403);
    assert.equal(pipeTampered.json.error.code, 'INVALID_WARRANT');

    // Cross-deal replay -> 403 INVALID_WARRANT
    const pipeWrongDeal = await strictApi(`/v1/deals/${pipeDeal2.id}/transfer-pipeline`, {
      method: 'POST',
      headers: restAgentHeaders(),
      body: JSON.stringify({
        pipeline_slug: 'wholesale',
        stage_slug: 'closed_won',
        notes: 'Approved close 1',
        warrant_token: pipeWarrant,
      }),
    });
    assert.equal(pipeWrongDeal.status, 403);
    assert.equal(pipeWrongDeal.json.error.code, 'INVALID_WARRANT');

    // Exact match via REST agent (enforceAgentWarrant) -> 200 OK
    const pipeOk = await strictApi(`/v1/deals/${pipeDeal1.id}/transfer-pipeline`, {
      method: 'POST',
      headers: restAgentHeaders(),
      body: JSON.stringify({
        pipeline_slug: 'wholesale',
        stage_slug: 'closed_won',
        notes: 'Approved close 1',
        warrant_token: pipeWarrant,
      }),
    });
    assert.equal(pipeOk.status, 200, JSON.stringify(pipeOk.json));
    assert.equal(pipeOk.json.to_stage_slug, 'closed_won');

    // Non-agent human redeeming a warrant proposed for pipeDeal2 also passes verbatim & rejects tampered notes
    const pipe2Pending = await strictApi(`/v1/deals/${pipeDeal2.id}/transfer-pipeline`, {
      method: 'POST',
      headers: restAgentHeaders(),
      body: JSON.stringify({
        pipeline_slug: 'wholesale',
        stage_slug: 'closed_won',
        notes: 'Human handoff',
      }),
    });
    const pipe2Warrant = tokenByActionId.get(pipe2Pending.json.actionId);
    const humanTampered = await strictApi(`/v1/deals/${pipeDeal2.id}/transfer-pipeline`, {
      method: 'POST',
      headers: authHeaders('rep_handoff', 'rep'),
      body: JSON.stringify({
        pipeline_slug: 'wholesale',
        stage_slug: 'closed_won',
        notes: 'Altered handoff',
        warrant_token: pipe2Warrant,
      }),
    });
    assert.equal(humanTampered.status, 403);
    const humanOk = await strictApi(`/v1/deals/${pipeDeal2.id}/transfer-pipeline`, {
      method: 'POST',
      headers: authHeaders('rep_handoff', 'rep'),
      body: JSON.stringify({
        pipeline_slug: 'wholesale',
        stage_slug: 'closed_won',
        notes: 'Human handoff',
        warrant_token: pipe2Warrant,
      }),
    });
    assert.equal(humanOk.status, 200, JSON.stringify(humanOk.json));

    // --- Flow 1c: POST /v1/quotes/:quoteId/decide -> executeGovernedQuoteSend ---
    const quoteDeal = await makeReadyDeal('Strict Quote Deal');
    const q1 = (
      await strictApi(`/v1/deals/${quoteDeal.id}/quotes`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          title: 'Strict Quote v1',
          recipient_email: contact.primary_email_norm,
          currency: 'USD',
          line_items: [{ sku: 'SKU-1', name: 'Beans', quantity: 10, unit_price_cents: 5000 }],
        }),
      })
    ).json.quote;
    const q2 = (
      await strictApi(`/v1/deals/${quoteDeal.id}/quotes`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          title: 'Strict Quote v2',
          recipient_email: contact.primary_email_norm,
          currency: 'USD',
          line_items: [{ sku: 'SKU-2', name: 'Roast', quantity: 20, unit_price_cents: 5000 }],
        }),
      })
    ).json.quote;

    // Auto-approved decide round-trip proves propose() and executeGovernedQuoteSend() verifyWarrant() match verbatim
    mode = 'approved';
    const q1Auto = await strictApi(`/v1/quotes/${q1.id}/decide`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ decision: 'approve', recipient_email: contact.primary_email_norm }),
    });
    assert.equal(q1Auto.status, 200, JSON.stringify(q1Auto.json));
    assert.equal(q1Auto.json.status, 'sent');

    // Pending approval -> reject tampered recipient + cross-quote replay -> accept exact match
    mode = 'pending_approval';
    const q2Pending = await strictApi(`/v1/quotes/${q2.id}/decide`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ decision: 'approve', recipient_email: contact.primary_email_norm }),
    });
    assert.equal(q2Pending.status, 202, JSON.stringify(q2Pending.json));
    const q2Warrant = tokenByActionId.get(q2Pending.json.actionId);
    assert.ok(q2Warrant);

    const q2TamperedRecipient = await strictApi(`/v1/quotes/${q2.id}/decide`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        decision: 'approve',
        recipient_email: 'attacker@evil.example',
        warrant_token: q2Warrant,
      }),
    });
    assert.equal(q2TamperedRecipient.status, 403);
    assert.equal(q2TamperedRecipient.json.error.code, 'INVALID_WARRANT');

    const qWrongTarget = await strictApi(`/v1/quotes/${q1.id}/issue`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ recipient_email: contact.primary_email_norm, warrant_token: q2Warrant }),
    });
    assert.equal(qWrongTarget.status, 403);
    assert.equal(qWrongTarget.json.error.code, 'INVALID_WARRANT');

    const q2Ok = await strictApi(`/v1/quotes/${q2.id}/decide`, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        decision: 'approve',
        recipient_email: contact.primary_email_norm,
        warrant_token: q2Warrant,
      }),
    });
    assert.equal(q2Ok.status, 200, JSON.stringify(q2Ok.json));
    assert.equal(q2Ok.json.status, 'sent');

    // --- Flow 1d: POST /v1/deals/:dealId/request-stage-approval -> PATCH /v1/objects/deal/records/:id ---
    const stageDeal1 = await makeReadyDeal('Strict Stage Deal 1');
    const stageDeal2 = await makeReadyDeal('Strict Stage Deal 2');

    mode = 'pending_approval';
    const stagePending = await strictApi(`/v1/deals/${stageDeal1.id}/request-stage-approval`, {
      method: 'POST',
      headers: authHeaders('rep_stage', 'rep'),
      body: JSON.stringify({
        target_stage: 'closed_won',
        patch: { title: 'Strict Stage Deal 1 Signed' },
      }),
    });
    assert.equal(stagePending.status, 202, JSON.stringify(stagePending.json));
    const stageWarrant = tokenByActionId.get(stagePending.json.actionId);
    assert.ok(stageWarrant);

    // Cross-deal replay -> 403 INVALID_WARRANT
    const stageWrongDeal = await strictApi(`/v1/objects/deal/records/${stageDeal2.id}`, {
      method: 'PATCH',
      headers: authHeaders('rep_stage', 'rep', { 'x-archway-warrant': stageWarrant }),
      body: JSON.stringify({ stage_slug: 'closed_won', title: 'Strict Stage Deal 1 Signed' }),
    });
    assert.equal(stageWrongDeal.status, 403);
    assert.equal(stageWrongDeal.json.error.code, 'INVALID_WARRANT');

    // Tampered patch -> 403 INVALID_WARRANT
    const stageTamperedPatch = await strictApi(`/v1/objects/deal/records/${stageDeal1.id}`, {
      method: 'PATCH',
      headers: authHeaders('rep_stage', 'rep', { 'x-archway-warrant': stageWarrant }),
      body: JSON.stringify({ stage_slug: 'closed_won', title: 'Tampered Title' }),
    });
    assert.equal(stageTamperedPatch.status, 403);
    assert.equal(stageTamperedPatch.json.error.code, 'INVALID_WARRANT');

    // Exact match (even with reordered JSON keys) -> 200 OK
    const stageOk = await strictApi(`/v1/objects/deal/records/${stageDeal1.id}`, {
      method: 'PATCH',
      headers: authHeaders('rep_stage', 'rep', { 'x-archway-warrant': stageWarrant }),
      body: JSON.stringify({ title: 'Strict Stage Deal 1 Signed', stage_slug: 'closed_won' }),
    });
    assert.equal(stageOk.status, 200, JSON.stringify(stageOk.json));
    assert.equal(stageOk.json.record.stage_slug, 'closed_won');
    assert.equal(stageOk.json.record.title, 'Strict Stage Deal 1 Signed');
  });
});
