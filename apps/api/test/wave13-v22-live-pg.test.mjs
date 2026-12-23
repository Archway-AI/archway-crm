import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  CrmV22Repository,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Wave 13 Live Postgres 18 FORCE RLS E2E: Grounded Ask & Act, Zero-Entry Auto-Capture, Collaborative Inbox 2.0 Copilot & 64-Tool MCP', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let app;
  let events;

  const ORG_A = 'org_wave13_alpha';
  const ORG_B = 'org_wave13_beta';
  const TOKEN = 'wave13_live_token';

  const authHeaders = (orgId = ORG_A, actorId = 'admin_a', role = 'admin') => ({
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
      appPassword: 'crm_app_wave13_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave13_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'wave13_reply_signing_secret_32_bytes_ok',
      portalSigningSecret: 'wave13_portal_signing_secret_32_bytes_ok',
      webhookMasterSecret: 'wave13_webhook_master_secret_32_bytes_ok',
      vaultMasterKey: 'wave13_vault_master_key_32_bytes_ok_1234',
      portalsBaseUrl: 'https://portals.crm.archwayai.com',
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
    });
    app = created.app;
    events = created.events;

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

  it('proves Ask & Act execution, zero-entry auto-capture scan/accept/dismiss, Collaborative Inbox 2.0 triage/notes/Copilot non-leakage, 64-tool MCP, and FORCE RLS isolation', async () => {
    const sseNotifications = [];
    events.addOnEmitHook(async (ev) => {
      if (ev.event_name === 'crm_notification_created') sseNotifications.push(ev);
    });

    // 1. Seed Company, Person, Deal, and inbound email activity with uncaptured external participants
    const company = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/company/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({
              name: 'Cascade Roasters',
              domain_norm: 'cascaderoasters.com',
              industry: 'Specialty Coffee',
              arr_cents: 12000000,
              owner_id: 'rep_maya',
            }),
          }),
        )
      ).json()
    ).record;

    const person = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/person/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({
              first_name: 'Nora',
              last_name: 'Bell',
              primary_email_norm: 'nora@cascaderoasters.com',
              company_id: company.id,
              owner_id: 'rep_maya',
            }),
          }),
        )
      ).json()
    ).record;

    const deal = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/deal/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({
              title: 'Cascade Q1 Pallet Rollout',
              pipeline_slug: 'wholesale',
              stage_slug: 'proposal',
              amount_cents: 6400000,
              currency: 'USD',
              company_id: company.id,
              primary_person_id: person.id,
              owner_id: 'rep_maya',
            }),
          }),
        )
      ).json()
    ).record;

    // Log an inbound email mentioning two brand-new external stakeholders for Auto-Capture
    const actRes = await app.fetch(
      new Request('http://local/v1/activities', {
        method: 'POST',
        headers: authHeaders(ORG_A, 'rep_maya', 'member'),
        body: JSON.stringify({
          object_slug: 'deal',
          record_id: deal.id,
          kind: 'email',
          summary: 'Inbound reply from Nora Bell: pricing and Net-30 question',
          body_text:
            'Hi team, can you sharpen pricing on the 20-pallet tier? Looping in Elena Vance <elena@summitfoods.co> (VP Operations) and Daniel Ortiz <dortiz@harborlogistics.io> (CFO) for approval.',
        }),
      }),
    );
    assert.equal(actRes.status, 201);

    // 2. Grounded Ask & Act Revenue Agent
    const askRes = await app.fetch(
      new Request('http://local/v1/agent/ask', {
        method: 'POST',
        headers: authHeaders(ORG_A, 'rep_maya', 'member'),
        body: JSON.stringify({
          question: 'Summarize Cascade Q1 Pallet Rollout and what should I do next?',
          route_context: `/records/deal/${deal.id}`,
          record_object_slug: 'deal',
          record_id: deal.id,
        }),
      }),
    );
    assert.equal(askRes.status, 200);
    const askJson = await askRes.json();
    assert.equal(askJson.ok, true);
    assert.ok(askJson.session_id);
    assert.ok(askJson.answer_markdown.includes('Cascade Q1 Pallet Rollout'));
    assert.ok(askJson.citations.some((c) => c.id === deal.id && c.href === `/records/deal/${deal.id}`));
    assert.ok(askJson.proposed_actions.length >= 1);

    // Execute first proposed action (create_task or log_note or queue_autopilot)
    const firstAction = askJson.proposed_actions[0];
    const execRes = await app.fetch(
      new Request('http://local/v1/agent/ask/execute', {
        method: 'POST',
        headers: authHeaders(ORG_A, 'rep_maya', 'member'),
        body: JSON.stringify({
          session_id: askJson.session_id,
          action_id: firstAction.id,
          mode: 'execute',
        }),
      }),
    );
    assert.equal(execRes.status, 200);
    const execJson = await execRes.json();
    assert.equal(execJson.ok, true);
    assert.equal(execJson.action_id, firstAction.id);

    // Ask history visible to owner & admin in ORG_A, invisible to ORG_B under FORCE RLS
    const histA = await (
      await app.fetch(new Request('http://local/v1/agent/ask/history', { headers: authHeaders(ORG_A, 'rep_maya', 'member') }))
    ).json();
    assert.equal(histA.sessions.length, 1);
    assert.equal(histA.sessions[0].executed_actions_json.length, 1);

    const histOtherMember = await (
      await app.fetch(new Request('http://local/v1/agent/ask/history', { headers: authHeaders(ORG_A, 'rep_other', 'member') }))
    ).json();
    assert.equal(histOtherMember.sessions.length, 0);

    const histB = await (
      await app.fetch(new Request('http://local/v1/agent/ask/history', { headers: authHeaders(ORG_B) }))
    ).json();
    assert.equal(histB.sessions.length, 0);

    // 3. Zero-Entry Auto-Capture scan, accept, dismiss, and non-resurrection
    const scanRes = await app.fetch(
      new Request('http://local/v1/capture/scan', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ lookback_days: 30 }),
      }),
    );
    assert.equal(scanRes.status, 200);
    const scanJson = await scanRes.json();
    assert.equal(scanJson.ok, true);
    assert.ok(scanJson.suggestions_created >= 2);

    const listCap = await (
      await app.fetch(new Request('http://local/v1/capture/suggestions?status=pending', { headers: authHeaders(ORG_A) }))
    ).json();
    assert.ok(listCap.pending_count >= 2);
    const elenaSug = listCap.suggestions.find((s) => s.email_norm === 'elena@summitfoods.co');
    const danielSug = listCap.suggestions.find((s) => s.email_norm === 'dortiz@harborlogistics.io');
    assert.ok(elenaSug, 'expected Elena Vance suggestion');
    assert.ok(danielSug, 'expected Daniel Ortiz suggestion');

    // Accept Elena -> creates Summit Foods company + Elena Vance contact atomically
    const accRes = await app.fetch(
      new Request(`http://local/v1/capture/suggestions/${elenaSug.id}/accept`, {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({}),
      }),
    );
    assert.equal(accRes.status, 200);
    const accJson = await accRes.json();
    assert.equal(accJson.ok, true);
    assert.ok(accJson.created_company_id);
    assert.ok(accJson.created_person_id);
    assert.equal(accJson.suggestion.status, 'accepted');

    // Dismiss Daniel -> stays dismissed even after re-scanning
    const disRes = await app.fetch(
      new Request(`http://local/v1/capture/suggestions/${danielSug.id}/dismiss`, {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({}),
      }),
    );
    assert.equal(disRes.status, 200);
    const rescan = await (
      await app.fetch(
        new Request('http://local/v1/capture/scan', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({}),
        }),
      )
    ).json();
    assert.equal(rescan.suggestions_created, 0);

    // Cross-org isolation on capture suggestions
    const listCapB = await (
      await app.fetch(new Request('http://local/v1/capture/suggestions?status=all', { headers: authHeaders(ORG_B) }))
    ).json();
    assert.equal(listCapB.suggestions.length, 0);

    // 4. Collaborative Inbox 2.0: Assign, Snooze + Worker Reopen, Internal Notes w/ @mentions, AI Copilot Non-Leakage
    const threadKey = `deal:${deal.id}`;
    const stateRes = await app.fetch(
      new Request(`http://local/v1/inbox/threads/${encodeURIComponent(threadKey)}/state`, {
        method: 'PATCH',
        headers: authHeaders(ORG_A, 'admin_a', 'admin'),
        body: JSON.stringify({
          status: 'snoozed',
          assignee_actor_id: 'rep_maya',
          priority: 'urgent',
          snoozed_until: new Date(Date.now() - 60_000).toISOString(),
          tags: ['pricing', 'q1'],
        }),
      }),
    );
    assert.equal(stateRes.status, 200);
    const stateJson = await stateRes.json();
    assert.equal(stateJson.state.status, 'snoozed');
    assert.equal(stateJson.state.assignee_actor_id, 'rep_maya');
    assert.equal(stateJson.state.priority, 'urgent');

    // Internal team note with sensitive pricing floor + @mention
    const noteRes = await app.fetch(
      new Request(`http://local/v1/inbox/threads/${encodeURIComponent(threadKey)}/notes`, {
        method: 'POST',
        headers: authHeaders(ORG_A, 'admin_a', 'admin'),
        body: JSON.stringify({
          body_text: '[INTERNAL NOTE] @rep_maya our absolute secret floor is 14% discount — never offer 14% upfront.',
          author_name: 'Admin Alice',
        }),
      }),
    );
    assert.equal(noteRes.status, 201);
    const noteJson = await noteRes.json();
    assert.deepEqual(noteJson.mentions, ['rep_maya']);
    assert.ok(sseNotifications.some((ev) => ev.properties?.recipient_actor_id === 'rep_maya'));

    // Verify GET /v1/inbox/threads includes triage_state + internal_notes
    const threadsJson = await (
      await app.fetch(new Request('http://local/v1/inbox/threads?status=snoozed', { headers: authHeaders(ORG_A) }))
    ).json();
    const targetThread = threadsJson.threads.find((t) => t.thread_key === threadKey);
    assert.ok(targetThread);
    assert.equal(targetThread.triage_state.status, 'snoozed');
    assert.equal(targetThread.internal_note_count, 1);

    // Worker expired-snooze reopen wakes up thread cleanly
    const v22 = new CrmV22Repository(appPool);
    const reopened = await v22.reopenExpiredSnoozedThreads(ORG_A);
    assert.equal(reopened.length, 1);
    assert.equal(reopened[0].thread_key, threadKey);

    // 1-Click Inbox Copilot Draft (must NOT leak private note markers or secret floor!)
    const copilotRes = await app.fetch(
      new Request(`http://local/v1/inbox/threads/${encodeURIComponent(threadKey)}/copilot-draft`, {
        method: 'POST',
        headers: authHeaders(ORG_A, 'rep_maya', 'member'),
        body: JSON.stringify({ tone: 'objection_handle' }),
      }),
    );
    assert.equal(copilotRes.status, 200);
    const copilotJson = await copilotRes.json();
    assert.equal(copilotJson.ok, true);
    assert.ok(copilotJson.draft.subject.length > 0);
    assert.ok(copilotJson.draft.body_text.length > 20);
    assert.equal(copilotJson.draft.body_text.includes('[INTERNAL NOTE]'), false);
    assert.equal(copilotJson.draft.body_text.includes('@rep_maya'), false);
    assert.equal(copilotJson.draft.body_text.includes('14%'), false);

    // 5. Verify 64-tool MCP, 103+ OpenAPI paths, and 2.2.0 Agent Card
    const mcpListRes = await app.fetch(
      new Request('http://local/v1/mcp', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
    );
    assert.equal(mcpListRes.status, 200);
    const mcpTools = (await mcpListRes.json()).result.tools;
    assert.equal(mcpTools.length, 64);

    const mcpAskRes = await app.fetch(
      new Request('http://local/v1/mcp', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'crm_ask_revenue_agent',
            arguments: { question: 'What is our open pipeline?' },
          },
        }),
      }),
    );
    assert.equal(mcpAskRes.status, 200);
    const mcpAskJson = await mcpAskRes.json();
    assert.ok(!mcpAskJson.error);

    const card = await (await app.fetch(new Request('http://local/v1/agent-card.json'))).json();
    assert.equal(card.version, '2.2.0');
    assert.equal(card.capabilities.mcp_tools, 64);

    const openapi = await (await app.fetch(new Request('http://local/v1/openapi.json'))).json();
    assert.equal(openapi.info.version, '2.2.0');
    assert.ok(Object.keys(openapi.paths).length >= 103);
    assert.ok(openapi.paths['/v1/agent/ask']);
    assert.ok(openapi.paths['/v1/capture/suggestions']);
    assert.ok(openapi.paths['/v1/inbox/threads/{threadKey}/copilot-draft']);
  });
});
