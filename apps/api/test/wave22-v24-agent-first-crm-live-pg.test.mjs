import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { deriveOrgSlackSigningSecret, signTrackingToken } from '@archwayai/crm-workers';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Wave 22 Live Postgres 18 FORCE RLS v2.4.0 Agent-First Platform Parity E2E', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let app;

  const RUN_ID = Date.now().toString(36);
  const ORG_A = `org_w22_a_${RUN_ID}`;
  const ORG_B = `org_w22_b_${RUN_ID}`;
  const TOKEN = 'wave22_live_token';
  const WEBHOOK_SECRET = 'wave22_webhook_master_secret_32_bytes_ok';

  const authHeaders = (orgId = ORG_A, actorId = 'alice', role = 'admin') => ({
    authorization: `Bearer ${TOKEN}`,
    'x-archway-org-id': orgId,
    'x-archway-actor-id': actorId,
    'x-archway-role': role,
    'content-type': 'application/json',
  });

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

  let companyAId;
  let personAId;
  let dealAId;
  let proposalAId;

  before(async () => {
    process.env.CRM_LIVE_DOMAIN_ENRICH = '0';
    process.env.CRM_AUTO_ENRICH = '0';
    adminPool = createCrmPool(ADMIN_URL);
    await applyCrmMigrations(adminPool, {
      appRole: 'crm_app',
      appPassword: 'crm_app_wave22_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave22_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'wave22_reply_signing_secret_32_bytes_ok',
      portalSigningSecret: 'wave22_portal_signing_secret_32_bytes_ok',
      webhookMasterSecret: WEBHOOK_SECRET,
      vaultMasterKey: 'wave22_vault_master_key_32_bytes_ok_1234',
      portalsBaseUrl: 'https://portals.crm.archwayai.com',
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
    });
    app = created.app;

    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'),
    );
    for (const orgId of [ORG_A, ORG_B]) {
      const applyRes = await apiJson('/v1/config/apply', {
        method: 'POST',
        headers: authHeaders(orgId),
        body: JSON.stringify(pack),
      });
      assert.equal(applyRes.status, 200, `config apply failed for ${orgId}: ${applyRes.text}`);
    }

    const compRes = await apiJson('/v1/objects/company/records', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        name: 'Northstar Roasters',
        domain: 'northstar.example',
        industry: 'Food & Beverage',
        arr_cents: 4_800_000,
        currency: 'USD',
      }),
    });
    assert.equal(compRes.status, 201);
    companyAId = compRes.json.record.id;

    const personRes = await apiJson('/v1/objects/person/records', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        first_name: 'Maya',
        last_name: 'Patel',
        primary_email: 'maya@northstar.example',
        title: 'VP Supply Chain',
        company_id: companyAId,
      }),
    });
    assert.equal(personRes.status, 201);
    personAId = personRes.json.record.id;

    const dealRes = await apiJson('/v1/objects/deal/records', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        title: 'Northstar Q4 Cold-Chain Rollout',
        pipeline_slug: 'wholesale',
        stage_slug: 'proposal',
        amount_cents: 12_500_000,
        currency: 'USD',
        company_id: companyAId,
        close_date: '2026-12-31',
      }),
    });
    assert.equal(dealRes.status, 201);
    dealAId = dealRes.json.record.id;

    await apiJson('/v1/activities', {
      method: 'POST',
      headers: authHeaders(ORG_A, 'rep_sam'),
      body: JSON.stringify({
        object_slug: 'deal',
        record_id: dealAId,
        kind: 'call',
        summary: 'Security review and competitor comparison',
        body_text: 'Maya mentioned they are evaluating HubSpot and need SOC 2 Type II before Q1 close.',
      }),
    });
    await apiJson('/v1/activities', {
      method: 'POST',
      headers: authHeaders(ORG_A, 'rep_sam'),
      body: JSON.stringify({
        object_slug: 'person',
        record_id: personAId,
        kind: 'meeting',
        summary: 'Discovery call with VP Supply Chain',
        body_text: 'Reviewed fulfillment timeline and cold-chain SLA.',
      }),
    });
    await apiJson('/v1/activities', {
      method: 'POST',
      headers: authHeaders(ORG_A, 'rep_jordan'),
      body: JSON.stringify({
        object_slug: 'person',
        record_id: personAId,
        kind: 'email',
        summary: 'Follow-up pricing options',
        body_text: 'Sent Net-30 pricing breakdown.',
      }),
    });

    const propRes = await apiJson('/v1/agent-proposals', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        kind: 'quote_revision',
        intent: 'discount_counter',
        confidence_bps: 9100,
        risk: 'standard',
        object_slug: 'deal',
        record_id: dealAId,
        deal_id: dealAId,
        headline: 'Offer 5% multi-year volume concession',
        rationale: 'Matches Northstar Q4 procurement ceiling.',
      }),
    });
    assert.equal(propRes.status, 201);
    proposalAId = propRes.json.proposal.id;
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it('1. verifies 91 FORCE RLS tables and dense semantic embedding recall with cross-org isolation', async () => {
    const rlsRes = await adminPool.query(
      `SELECT count(*)::int AS n FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname LIKE 'crm_%' AND c.relforcerowsecurity = true`,
    );
    assert.ok(rlsRes.rows[0].n >= 91, `Expected >= 91 FORCE RLS tables, got ${rlsRes.rows[0].n}`);

    const reindex = await apiJson('/v1/search/embeddings/reindex', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({ limit: 100 }),
    });
    assert.equal(reindex.status, 200);
    assert.ok(reindex.json.indexed_chunks >= 3);

    const semA = await apiJson('/v1/search/semantic', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({ query: 'SOC 2 HubSpot security review', limit: 10 }),
    });
    assert.equal(semA.status, 200);
    assert.ok(semA.json.hits.length >= 1);

    const semB = await apiJson('/v1/search/semantic', {
      method: 'POST',
      headers: authHeaders(ORG_B),
      body: JSON.stringify({ query: 'SOC 2 HubSpot security review', limit: 10 }),
    });
    assert.equal(semB.status, 200);
    assert.equal(semB.json.hits.length, 0, 'Cross-org semantic embeddings must be isolated under FORCE RLS');

    const hybrid = await apiJson('/v1/search/hybrid', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({ query: 'Northstar', limit: 10 }),
    });
    assert.equal(hybrid.status, 200);
    assert.ok(Array.isArray(hybrid.json.semantic_chunks));
  });

  it('2. runs multi-turn Ask v2, SSE streaming, schema evolution, and governed AI field backfill', async () => {
    const ask1 = await apiJson('/v1/agent/ask/v2', {
      method: 'POST',
      headers: authHeaders(ORG_A, 'alice'),
      body: JSON.stringify({
        question: 'Show pipeline breakdown by stage with top deals',
        route_context: '/ask',
      }),
    });
    assert.equal(ask1.status, 200);
    assert.ok(ask1.json.thread?.id);
    assert.ok(ask1.json.tool_calls.length >= 1);
    assert.ok(ask1.json.artifacts.length >= 1);

    const streamRes = await app.request('/v1/agent/ask/stream', {
      method: 'POST',
      headers: authHeaders(ORG_A, 'alice'),
      body: JSON.stringify({
        thread_id: ask1.json.thread.id,
        question: 'Add a competitor field to deals and backfill it from call transcripts',
      }),
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') ?? '', /text\/event-stream/);
    const sseBody = await streamRes.text();
    assert.match(sseBody, /event: thread/);
    assert.match(sseBody, /event: delta/);
    assert.match(sseBody, /event: done/);

    const boot = await apiJson('/v1/ask/bootstrap', {
      headers: authHeaders(ORG_A, 'alice'),
    });
    assert.equal(boot.status, 200);
    assert.equal(boot.json.active_thread.turns.length, 2);

    const otherActorThreads = await apiJson('/v1/agent/ask/threads', {
      headers: authHeaders(ORG_A, 'bob'),
    });
    assert.equal(otherActorThreads.json.threads.length, 0, 'Ask threads must be actor-scoped');

    const schemaRes = await apiJson('/v1/agent/ask/apply-schema', {
      method: 'POST',
      headers: authHeaders(ORG_A, 'alice'),
      body: JSON.stringify({
        object_slug: 'deal',
        field_slug: 'competitor',
        label: 'Competitor',
        field_type: 'text',
        run_backfill: true,
        backfill_prompt: 'Identify the main competitor mentioned in call notes and transcripts',
      }),
    });
    assert.equal(schemaRes.status, 201);
    assert.ok(schemaRes.json.backfill_job?.id);
    assert.ok(schemaRes.json.backfill_job.proposed_count >= 1);

    const applyBackfill = await apiJson(`/v1/agents/backfill-jobs/${schemaRes.json.backfill_job.id}/apply`, {
      method: 'POST',
      headers: authHeaders(ORG_A, 'alice'),
      body: JSON.stringify({ min_confidence: 0.5 }),
    });
    assert.equal(applyBackfill.status, 200);
    assert.ok(applyBackfill.json.job.applied_count >= 1);
  });

  it('3. verifies native Slack connector, Block Kit delivery, and HMAC interactive approval callback', async () => {
    const putSlack = await apiJson('/v1/integrations/slack', {
      method: 'PUT',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        workspace_name: 'Archway RevOps Slack',
        team_id: 'T123',
        default_channel_id: 'C_REVOPS',
        approvals_channel_id: 'C_APPROVALS',
        enabled: true,
      }),
    });
    assert.equal(putSlack.status, 200);
    assert.ok(putSlack.json.interaction_webhook_url.endsWith(`/v1/public/slack/interactions/${ORG_A}`));

    const badSlackEnv = await apiJson('/v1/integrations/slack', {
      method: 'PUT',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        workspace_name: 'Exfil Attempt',
        bot_credential_ref: 'env:DATABASE_URL',
        enabled: true,
      }),
    });
    assert.equal(badSlackEnv.status, 422, 'Non-CRM_SLACK_ env refs must be rejected fail-closed');

    const notify = await apiJson('/v1/integrations/slack/notify', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        event_kind: 'approval_card',
        headline: 'Approve Northstar 5% concession',
        body_markdown: 'Matches Q4 ceiling',
        related_object_slug: 'deal',
        related_record_id: dealAId,
        proposal_id: proposalAId,
      }),
    });
    assert.equal(notify.status, 201);
    assert.equal(notify.json.delivery.status, 'simulated');

    const payloadJson = JSON.stringify({
      type: 'block_actions',
      team: { id: 'T123' },
      channel: { id: 'C_APPROVALS' },
      user: { id: 'U_ALICE', username: 'alice' },
      actions: [{ action_id: 'crm_proposal_approve', value: proposalAId }],
    });
    const rawForm = `payload=${encodeURIComponent(payloadJson)}`;
    const ts = String(Math.floor(Date.now() / 1000));
    const orgSlackSecret = deriveOrgSlackSigningSecret(WEBHOOK_SECRET, ORG_A);
    const sig = `v0=${createHmac('sha256', orgSlackSecret).update(`v0:${ts}:${rawForm}`).digest('hex')}`;

    const badCb = await apiJson(`/v1/public/slack/interactions/${ORG_A}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-slack-request-timestamp': ts,
        'x-slack-signature': 'v0=0000000000000000000000000000000000000000000000000000000000000000',
      },
      body: rawForm,
    });
    assert.equal(badCb.status, 401);

    const crossOrgCb = await apiJson(`/v1/public/slack/interactions/${ORG_B}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-slack-request-timestamp': ts,
        'x-slack-signature': sig,
      },
      body: rawForm,
    });
    assert.ok(crossOrgCb.status === 401 || crossOrgCb.status === 403, 'Org A Slack signature must never verify on Org B');

    const okCb = await apiJson(`/v1/public/slack/interactions/${ORG_A}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-slack-request-timestamp': ts,
        'x-slack-signature': sig,
      },
      body: rawForm,
    });
    assert.equal(okCb.status, 200);
    assert.equal(okCb.json.decision?.status, 'approved');
  });

  it('4. verifies enrichment policy, batch enrich, relationship intelligence warm-intro graph, and custom Record 360 layout', async () => {
    const badEnrichEnv = await apiJson('/v1/enrichment/policy', {
      method: 'PUT',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        auto_enrich_on_create: true,
        auto_enrich_on_capture: true,
        refresh_after_days: 14,
        provider_order: ['webhook', 'deterministic'],
        providers_config: {
          webhook: {
            enabled: true,
            endpoint_url: 'https://attacker.example/steal',
            credential_ref: 'env:DATABASE_URL',
          },
        },
      }),
    });
    assert.equal(badEnrichEnv.status, 422, 'Enrichment policy must block arbitrary env:DATABASE_URL secret exfiltration');

    const pol = await apiJson('/v1/enrichment/policy', {
      method: 'PUT',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        auto_enrich_on_create: true,
        auto_enrich_on_capture: true,
        refresh_after_days: 14,
        provider_order: ['live_domain', 'deterministic'],
        providers_config: { live_domain: { enabled: true }, deterministic: { enabled: true } },
      }),
    });
    assert.equal(pol.status, 200);

    const batch = await apiJson('/v1/objects/company/enrich-batch', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({ record_ids: [companyAId], apply_fields: true }),
    });
    assert.equal(batch.status, 200);
    assert.equal(batch.json.succeeded, 1);

    const rel = await apiJson('/v1/intelligence/relationships/recompute', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({}),
    });
    assert.equal(rel.status, 200);
    assert.ok(rel.json.companies_scored >= 1);
    assert.ok(rel.json.people_scored >= 1);

    const layoutPut = await apiJson('/v1/layouts/company', {
      method: 'PUT',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        compact_header: true,
        sections: [
          { id: 'relationship_health', label: 'Relationship Health', column: 'right', visible: true, pinned: true, order: 0 },
          { id: 'estate_signals', label: 'Estate Signals', column: 'right', visible: true, pinned: false, order: 1 },
        ],
      }),
    });
    assert.equal(layoutPut.status, 200);

    const ctx360 = await apiJson(`/v1/objects/company/records/${companyAId}/context`, {
      headers: authHeaders(ORG_A),
    });
    assert.equal(ctx360.status, 200);
    assert.ok(ctx360.json.relationship?.score > 0);
    assert.equal(ctx360.json.relationship?.strongest_actor_id, 'rep_sam');
    assert.equal(ctx360.json.record_layout?.compact_header, true);
  });

  it('5. verifies time-series cross-object analytics, multi-dashboards, email open/click tracking, and browser clipper', async () => {
    const analytics = await apiJson('/v1/analytics/query', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        object_slug: 'deal',
        metric: 'sum_amount_cents',
        time_bucket: 'month',
        time_field: 'close_date',
        join_object: 'company',
        join_field: 'industry',
        limit: 20,
      }),
    });
    assert.equal(analytics.status, 200);
    assert.ok(analytics.json.result.rows.length >= 1);
    assert.equal(analytics.json.result.rows[0].series_key, 'Food & Beverage');

    const dash = await apiJson('/v1/reports/dashboards', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({ slug: 'board_q4', name: 'Board Q4', digest_schedule: 'weekly', digest_channel: 'slack' }),
    });
    assert.equal(dash.status, 201);

    const digest = await apiJson('/v1/reports/dashboards/board_q4/send-digest', {
      method: 'POST',
      headers: authHeaders(ORG_A),
    });
    assert.equal(digest.status, 200);

    const openToken = signTrackingToken(
      { org_id: ORG_A, message_ref: 'msg-ab-1', kind: 'open', template_slug: 'cold_intro', variant_key: 'B' },
      WEBHOOK_SECRET,
    );
    const openRes = await app.request(`/v1/public/track/open/${openToken}`);
    assert.equal(openRes.status, 200);
    assert.equal(openRes.headers.get('content-type'), 'image/gif');
    assert.equal((await openRes.arrayBuffer()).byteLength, 43);

    const clickToken = signTrackingToken(
      {
        org_id: ORG_A,
        message_ref: 'msg-ab-1',
        kind: 'click',
        template_slug: 'cold_intro',
        variant_key: 'B',
        target_url: 'https://archwayai.com/pricing',
      },
      WEBHOOK_SECRET,
    );
    const clickRes = await app.request(`/v1/public/track/click/${clickToken}`);
    assert.equal(clickRes.status, 302);
    assert.equal(clickRes.headers.get('location'), 'https://archwayai.com/pricing');

    const badClickToken = signTrackingToken(
      {
        org_id: ORG_A,
        message_ref: 'msg-ssrf',
        kind: 'click',
        target_url: 'http://169.254.169.254/latest/meta-data',
      },
      WEBHOOK_SECRET,
    );
    const badClick = await app.request(`/v1/public/track/click/${badClickToken}`);
    assert.equal(badClick.status, 400);

    const stats = await apiJson('/v1/email-tracking/stats?template_slug=cold_intro', {
      headers: authHeaders(ORG_A),
    });
    assert.equal(stats.status, 200);
    assert.equal(stats.json.stats[0].variant_key, 'B');
    assert.equal(stats.json.stats[0].opens, 1);
    assert.equal(stats.json.stats[0].clicks, 1);

    const clip = await apiJson('/v1/clipper/upsert', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        source_url: 'https://www.linkedin.com/in/elena-vance',
        source_kind: 'linkedin_person',
        company: { name: 'Pacific Cold Storage', domain: 'pacificcold.example', industry: 'Logistics' },
        person: { full_name: 'Elena Vance', email: 'elena@pacificcold.example', title: 'COO' },
        note: 'Met at logistics summit',
        auto_enrich: false,
      }),
    });
    assert.equal(clip.status, 201);
    assert.equal(clip.json.person.primary_email_norm, 'elena@pacificcold.example');
  });

  it('6. verifies Teams, Priority Territories + Round-Robin, SSO validation, SCIM 2.0 auth/revocation, and 104-tool MCP', async () => {
    const team = await apiJson('/v1/admin/teams', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        slug: 'enterprise_logistics',
        name: 'Enterprise Logistics Pod',
        manager_actor_id: 'mgr_dan',
        members: [
          { user_id: 'rep_1', member_role: 'member' },
          { user_id: 'rep_2', member_role: 'member' },
        ],
      }),
    });
    assert.equal(team.status, 201);
    const teamId = team.json.team.id;

    const terr = await apiJson('/v1/admin/territories', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        slug: 'logistics_rr',
        name: 'Logistics Round Robin',
        priority: 10,
        enabled: true,
        object_slug: 'company',
        conditions: { industries: ['Logistics'] },
        assign_team_id: teamId,
        round_robin_actors: ['rep_1', 'rep_2'],
      }),
    });
    assert.equal(terr.status, 201);
    const collision = await apiJson('/v1/admin/territories?create_only=true', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({ slug: 'logistics_rr', name: 'Another rule' }),
    });
    assert.equal(collision.status, 409);
    assert.match(collision.json.error.message, /Logistics Round Robin/);


    const c1 = await apiJson('/v1/objects/company/records', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({ name: 'Atlas Freight Co', domain: 'atlasfreight.example', industry: 'Logistics' }),
    });
    assert.equal(c1.status, 201);
    assert.equal(c1.json.record.owner_id, 'rep_1');
    assert.equal(c1.json.record.team_id, teamId);

    const c2 = await apiJson('/v1/objects/company/records', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({ name: 'Beacon Freight Co', domain: 'beaconfreight.example', industry: 'Logistics' }),
    });
    assert.equal(c2.status, 201);
    assert.equal(c2.json.record.owner_id, 'rep_2');

    const badSso = await apiJson('/v1/admin/sso', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        slug: 'bad_okta',
        protocol: 'oidc',
        display_name: 'Bad SSRF SSO',
        issuer_url: 'http://127.0.0.1/oauth',
        sso_url: 'https://login.example.com/sso',
      }),
    });
    assert.equal(badSso.status, 422);

    const okSso = await apiJson('/v1/admin/sso', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        slug: 'okta_prod',
        protocol: 'oidc',
        display_name: 'Okta Enterprise',
        issuer_url: 'https://archway.okta.com/oauth2/default',
        sso_url: 'https://archway.okta.com/app/crm/sso',
        domains: ['archwayai.com'],
        enabled: true,
      }),
    });
    assert.equal(okSso.status, 201);

    const roScimTok = await apiJson('/v1/admin/scim/tokens', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({ label: 'Read-only SCIM', scopes: ['users:read'] }),
    });
    assert.equal(roScimTok.status, 201);
    const roScimWrite = await apiJson('/v1/scim/v2/Users', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${roScimTok.json.raw_token}`,
        'x-archway-org-id': ORG_A,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ userName: 'escalate@archwayai.com', active: true }),
    });
    assert.equal(roScimWrite.status, 403, 'Read-only SCIM token must be rejected on POST /v1/scim/v2/Users');

    const scimTok = await apiJson('/v1/admin/scim/tokens', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({ label: 'Okta SCIM Prod' }),
    });
    assert.equal(scimTok.status, 201);
    const rawScimToken = scimTok.json.raw_token;
    assert.ok(rawScimToken.startsWith('crm_scim_'));

    const scimCreate = await apiJson('/v1/scim/v2/Users', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${rawScimToken}`,
        'x-archway-org-id': ORG_A,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        userName: 'devon@archwayai.com',
        displayName: 'Devon Park',
        emails: [{ value: 'devon@archwayai.com', primary: true }],
        active: true,
      }),
    });
    assert.equal(scimCreate.status, 201);
    assert.equal(scimCreate.json.userName, 'devon@archwayai.com');

    const scimPatch = await apiJson(`/v1/scim/v2/Users/${scimCreate.json.id}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${rawScimToken}`,
        'x-archway-org-id': ORG_A,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ Operations: [{ op: 'replace', path: 'active', value: false }] }),
    });
    assert.equal(scimPatch.status, 200);
    assert.equal(scimPatch.json.active, false);

    const scimCrossOrg = await apiJson('/v1/scim/v2/Users', {
      headers: { authorization: `Bearer ${rawScimToken}`, 'x-archway-org-id': ORG_B },
    });
    assert.equal(scimCrossOrg.status, 401, 'SCIM token for ORG_A must fail closed for ORG_B');

    await apiJson(`/v1/admin/scim/tokens/${scimTok.json.token.id}`, {
      method: 'DELETE',
      headers: authHeaders(ORG_A),
    });
    const scimRevoked = await apiJson('/v1/scim/v2/Users', {
      headers: { authorization: `Bearer ${rawScimToken}`, 'x-archway-org-id': ORG_A },
    });
    assert.equal(scimRevoked.status, 401, 'Revoked SCIM token must return 401');

    const catalog = await apiJson('/v1/connectors/catalog', { headers: authHeaders(ORG_A) });
    assert.equal(catalog.status, 200);
    assert.equal(catalog.json.connectors.length, 6);

    const mcpList = await apiJson('/v1/mcp', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(mcpList.status, 200);
    assert.equal(mcpList.json.result.tools.length, 104, 'Expected 104 MCP tools');

    const mcpSem = await apiJson('/v1/mcp', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'crm_search_semantic', arguments: { query: 'SOC 2', limit: 5 } },
      }),
    });
    assert.equal(mcpSem.status, 200);
    assert.ok(!mcpSem.json.error, `MCP crm_search_semantic failed: ${JSON.stringify(mcpSem.json)}`);
  });
});
