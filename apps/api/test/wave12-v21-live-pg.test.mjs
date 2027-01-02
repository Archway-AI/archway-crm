import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  CrmV21WorkerRepository,
} from '@archwayai/crm-db';
import { buildSignedRecordReplyTo, SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Wave 12 Live Postgres 18 FORCE RLS E2E: Cadence Controls, Real-Time Notifications, Complete RBAC, Worker Heartbeats & 57-Tool MCP', () => {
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

  const ORG_A = 'org_wave12_alpha';
  const ORG_B = 'org_wave12_beta';
  const TOKEN = 'wave12_live_token';
  const REPLY_SECRET = 'wave12_reply_signing_secret_32_bytes_ok';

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
      appPassword: 'crm_app_wave12_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave12_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: REPLY_SECRET,
      portalSigningSecret: 'wave12_portal_signing_secret_32_bytes_ok',
      webhookMasterSecret: 'wave12_webhook_master_secret_32_bytes_ok',
      vaultMasterKey: 'wave12_vault_master_key_32_bytes_ok_1234',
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

  it('proves cadence pause/resume/cancel, inbox/forecast/attribution/waterfall/deal-room RBAC, buyer_reply & Deal Room mention notifications with SSE, SQL 0015 worker heartbeats & org discovery, and 57-tool MCP under FORCE RLS', async () => {
    const sseNotifications = [];
    events.addOnEmitHook(async (ev) => {
      if (ev.event_name === 'crm_notification_created') sseNotifications.push(ev);
    });

    // 1. Seed Company, Person, and two Deals (rep_maya vs rep_other)
    const company = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/company/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({
              name: 'Timberline Coffee',
              domain_norm: 'timberlinecoffee.com',
              industry: 'Specialty Beverage',
              arr_cents: 9500000,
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
              last_name: 'Vance',
              primary_email_norm: 'nora@timberlinecoffee.com',
              company_id: company.id,
              owner_id: 'rep_maya',
              consent_state: 'granted',
            }),
          }),
        )
      ).json()
    ).record;

    const mayaDeal = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/deal/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({
              title: 'Timberline Q2 Supply',
              pipeline_slug: 'wholesale',
              stage_slug: 'inbound_application',
              amount_cents: 4100000,
              currency: 'USD',
              company_id: company.id,
              primary_person_id: person.id,
              owner_id: 'rep_maya',
            }),
          }),
        )
      ).json()
    ).record;

    const otherDeal = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/deal/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({
              title: 'Other Rep Private Deal',
              pipeline_slug: 'wholesale',
              stage_slug: 'inbound_application',
              amount_cents: 8800000,
              currency: 'USD',
              owner_id: 'rep_other',
            }),
          }),
        )
      ).json()
    ).record;

    // Seed email activities on both deals so both appear in inbox threads
    for (const deal of [mayaDeal, otherDeal]) {
      const actRes = await app.fetch(
        new Request('http://local/v1/activities', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            object_slug: 'deal',
            record_id: deal.id,
            kind: 'email',
            summary: `Thread for ${deal.title}`,
            body_text: 'Checking in on wholesale order.',
          }),
        }),
      );
      assert.equal(actRes.status, 201);
    }

    // 2. Cadence lifecycle controls: enroll -> pause -> double-pause 409 -> resume -> cancel -> resume 409
    const mbRes = await app.fetch(
      new Request('http://local/v1/mailboxes', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          provider: 'gmail',
          email_address: 'maya@archwayai.com',
          connect_binding_ref: 'connect:google-workspace/rep-maya',
          privacy_tier: 'full_content',
          daily_send_cap: 50,
        }),
      }),
    );
    assert.equal(mbRes.status, 201);
    const mailbox = (await mbRes.json()).mailbox;

    const enrollRes = await app.fetch(
      new Request('http://local/v1/cadences/enroll', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          cadence_slug: 'q2_supply_followup',
          mailbox_id: mailbox.id,
          person_id: person.id,
          deal_id: mayaDeal.id,
          steps: [
            { delay_hours: 0, subject: 'Step 1 for {{company_name}}', body_text: 'Hi {{first_name}}', requires_approval: false },
            { delay_hours: 72, subject: 'Step 2', body_text: 'Following up', requires_approval: false },
          ],
        }),
      }),
    );
    assert.equal(enrollRes.status, 201);
    const run = (await enrollRes.json()).run;

    const pauseRes = await app.fetch(
      new Request(`http://local/v1/cadences/${run.id}/pause`, {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ reason: 'Buyer out of office' }),
      }),
    );
    assert.equal(pauseRes.status, 200);
    assert.equal((await pauseRes.json()).run.status, 'paused');

    const doublePause = await app.fetch(
      new Request(`http://local/v1/cadences/${run.id}/pause`, {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({}),
      }),
    );
    assert.equal(doublePause.status, 409);

    // Cross-tenant isolation: Org B cannot pause or cancel Org A's cadence run
    const orgBCancel = await app.fetch(
      new Request(`http://local/v1/cadences/${run.id}/cancel`, {
        method: 'POST',
        headers: authHeaders(ORG_B),
        body: JSON.stringify({}),
      }),
    );
    assert.equal(orgBCancel.status, 404);

    const resumeRes = await app.fetch(
      new Request(`http://local/v1/cadences/${run.id}/resume`, {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({}),
      }),
    );
    assert.equal(resumeRes.status, 200);
    assert.equal((await resumeRes.json()).run.status, 'active');

    const cancelRes = await app.fetch(
      new Request(`http://local/v1/cadences/${run.id}/cancel`, {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ reason: 'Switched to direct call' }),
      }),
    );
    assert.equal(cancelRes.status, 200);
    assert.equal((await cancelRes.json()).run.status, 'cancelled');

    const resumeAfterCancel = await app.fetch(
      new Request(`http://local/v1/cadences/${run.id}/resume`, {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({}),
      }),
    );
    assert.equal(resumeAfterCancel.status, 409);

    // 3. Complete RBAC Enforcement on Inbox Threads, Forecast, Attribution, Waterfall, and Deal Room
    const polRes = await app.fetch(
      new Request('http://local/v1/rbac/policies', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          slug: 'scoped_rep_v21',
          name: 'Scoped Rep v2.1',
          base_role: 'rep',
          assigned_actor_ids_json: ['rep_maya'],
          rules_json: {
            deal: {
              object_access: { read: true, create: true, update: true, delete: false },
              row_scope: 'owned',
              hidden_fields: ['amount_cents'],
              readonly_fields: [],
            },
          },
        }),
      }),
    );
    assert.equal(polRes.status, 201);

    const inboxRes = await app.fetch(
      new Request('http://local/v1/inbox/threads', {
        headers: authHeaders(ORG_A, 'rep_maya', 'rep'),
      }),
    );
    assert.equal(inboxRes.status, 200);
    const inboxBody = await inboxRes.json();
    assert.ok(inboxBody.threads.some((t) => t.record_id === mayaDeal.id));
    assert.ok(!inboxBody.threads.some((t) => t.record_id === otherDeal.id));

    assert.equal(
      (await app.fetch(new Request('http://local/v1/forecast', { headers: authHeaders(ORG_A, 'rep_maya', 'rep') }))).status,
      403,
    );
    assert.equal(
      (await app.fetch(new Request('http://local/v1/analytics/attribution', { headers: authHeaders(ORG_A, 'rep_maya', 'rep') }))).status,
      403,
    );
    assert.equal(
      (await app.fetch(new Request('http://local/v1/analytics/snapshots/export.ndjson', { headers: authHeaders(ORG_A, 'rep_maya', 'rep') }))).status,
      403,
    );
    assert.equal(
      (
        await app.fetch(
          new Request('http://local/v1/analytics/pipeline-waterfall', {
            method: 'POST',
            headers: authHeaders(ORG_A, 'rep_maya', 'rep'),
            body: JSON.stringify({ start_date: '2026-12-01', end_date: '2026-12-23' }),
          }),
        )
      ).status,
      403,
    );
    assert.equal(
      (await app.fetch(new Request(`http://local/v1/deals/${otherDeal.id}/milestones`, { headers: authHeaders(ORG_A, 'rep_maya', 'rep') }))).status,
      403,
    );
    assert.equal(
      (await app.fetch(new Request(`http://local/v1/deals/${otherDeal.id}/comments`, { headers: authHeaders(ORG_A, 'rep_maya', 'rep') }))).status,
      403,
    );
    assert.equal(
      (await app.fetch(new Request(`http://local/v1/deals/${mayaDeal.id}/comments`, { headers: authHeaders(ORG_A, 'rep_maya', 'rep') }))).status,
      200,
    );

    // 4. Real-Time Notifications & SSE: Deal Room @mention + signed inbound buyer_reply
    const commentRes = await app.fetch(
      new Request(`http://local/v1/deals/${mayaDeal.id}/comments`, {
        method: 'POST',
        headers: authHeaders(ORG_A, 'admin_a', 'admin'),
        body: JSON.stringify({ body_text: 'Hey @rep_maya can we confirm dock times?' }),
      }),
    );
    assert.equal(commentRes.status, 201);
    assert.equal((await commentRes.json()).mentions_notified, 1);

    const signedReplyTo = buildSignedRecordReplyTo(ORG_A, 'deal', mayaDeal.id, 'inbound.crm.archwayai.com', REPLY_SECRET);
    const replyRes = await app.fetch(
      new Request('http://local/v1/mail/inbound/reply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          reply_address: signedReplyTo,
          external_message_id: 'msg_wave12_reply_1',
          from_email: 'nora@timberlinecoffee.com',
          to_emails: [signedReplyTo],
          subject: 'Re: Timberline Q2 Supply',
          body_text: 'We are ready to review the quote this afternoon.',
        }),
      }),
    );
    assert.equal(replyRes.status, 200);

    const mayaNotifs = await (
      await app.fetch(new Request('http://local/v1/notifications?unread_only=1', { headers: authHeaders(ORG_A, 'rep_maya', 'rep') }))
    ).json();
    assert.ok(mayaNotifs.notifications.some((n) => n.kind === 'mention'));
    assert.ok(mayaNotifs.notifications.some((n) => n.kind === 'buyer_reply'));
    assert.ok(sseNotifications.length >= 2);

    // 5. SQL 0015 Worker Heartbeats + Multi-Org Auto-Discovery + Cross-Tenant Isolation
    const workerRepo = new CrmV21WorkerRepository(appPool);
    const discovered = await workerRepo.discoverActiveOrgs([]);
    assert.ok(discovered.includes(ORG_A));
    assert.ok(discovered.includes(ORG_B));

    await workerRepo.recordHeartbeat(ORG_A, {
      status: 'ok',
      workerVersion: '2.1.0',
      shadowMode: false,
      webhooksRetried: 3,
      webhooksDelivered: 3,
      rottingEscalated: 1,
      mailboxesPolled: 2,
      cadencesAdvanced: 4,
    });

    const statusA = await (await app.fetch(new Request('http://local/v1/workers/status', { headers: authHeaders(ORG_A) }))).json();
    assert.equal(statusA.ok, true);
    assert.equal(statusA.heartbeat.status, 'healthy');
    assert.equal(statusA.heartbeat.cadences_advanced, 4);

    // Org B cannot see Org A's heartbeat under FORCE RLS
    const statusB = await (await app.fetch(new Request('http://local/v1/workers/status', { headers: authHeaders(ORG_B) }))).json();
    assert.equal(statusB.heartbeat, null);

    // 6. 57-Tool MCP listing and v2.1.0 tools
    const mcpList = await (
      await app.fetch(
        new Request('http://local/v1/mcp', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        }),
      )
    ).json();
    assert.equal(mcpList.result.tools.length, 104);

    const mcpWorker = await (
      await app.fetch(
        new Request('http://local/v1/mcp', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'crm_get_worker_status', arguments: {} },
          }),
        }),
      )
    ).json();
    assert.equal(mcpWorker.result.structuredContent.heartbeat.status, 'healthy');
  });
});
