import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, CrmRepository } from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { deriveOrgTranscriptWebhookSecret } from '@archwayai/crm-workers';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Wave 11 Live Postgres 18 FORCE RLS E2E: Full-Surface RBAC, Direct Public HMAC Transcript Webhooks, Notifications, Reusable Sequence Templates & 55-Tool MCP', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let app;

  const ORG_A = 'org_wave11_alpha';
  const ORG_B = 'org_wave11_beta';
  const TOKEN = 'wave11_live_token';
  const WEBHOOK_MASTER = 'wave11_webhook_master_secret_32_bytes_ok';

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
      appPassword: 'crm_app_wave11_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave11_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'wave11_reply_signing_secret_32_bytes_ok',
      portalSigningSecret: 'wave11_portal_signing_secret_32_bytes_ok',
      webhookMasterSecret: WEBHOOK_MASTER,
      vaultMasterKey: 'wave11_vault_master_key_32_bytes_ok_1234',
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

  it('proves full-surface custom RBAC, direct public HMAC transcript ingress, notifications with @mentions, reusable sequence templates, 55-tool MCP, and cross-tenant isolation under FORCE RLS', async () => {
    // 1. Seed Company, Person, and two Deals (one owned by rep_maya, one owned by rep_other)
    const compRes = await app.fetch(
      new Request('http://local/v1/objects/company/records', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          name: 'Cascade Roasters',
          domain_norm: 'cascaderoasters.com',
          industry: 'Specialty Beverage',
          arr_cents: 12000000,
          owner_id: 'rep_maya',
        }),
      }),
    );
    assert.equal(compRes.status, 201);
    const company = (await compRes.json()).record;

    const personRes = await app.fetch(
      new Request('http://local/v1/objects/person/records', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          first_name: 'Elena',
          last_name: 'Park',
          primary_email_norm: 'elena@cascaderoasters.com',
          title: 'VP Supply Chain',
          company_id: company.id,
          owner_id: 'rep_maya',
          consent_state: 'granted',
        }),
      }),
    );
    assert.equal(personRes.status, 201);
    const person = (await personRes.json()).record;

    const mayaDealRes = await app.fetch(
      new Request('http://local/v1/objects/deal/records', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          title: 'Cascade Q1 Pallet Rollout',
          pipeline_slug: 'wholesale',
          stage_slug: 'inbound_application',
          amount_cents: 5200000,
          currency: 'USD',
          company_id: company.id,
          primary_person_id: person.id,
          owner_id: 'rep_maya',
        }),
      }),
    );
    assert.equal(mayaDealRes.status, 201);
    const mayaDeal = (await mayaDealRes.json()).record;

    const otherDealRes = await app.fetch(
      new Request('http://local/v1/objects/deal/records', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          title: 'Secret Enterprise Deal',
          pipeline_slug: 'wholesale',
          stage_slug: 'inbound_application',
          amount_cents: 9900000,
          currency: 'USD',
          owner_id: 'rep_other',
        }),
      }),
    );
    assert.equal(otherDealRes.status, 201);
    const otherDeal = (await otherDealRes.json()).record;

    // 2. Full-Surface Custom RBAC: restrict rep_maya to owned deals and hide amount_cents
    const policyRes = await app.fetch(
      new Request('http://local/v1/rbac/policies', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          slug: 'scoped_rep_v20',
          name: 'Scoped Rep Policy',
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
    assert.equal(policyRes.status, 201);

    // 2a. Pipeline Board hides rep_other's deal and masks amount_cents / totals
    const boardRes = await app.fetch(
      new Request('http://local/v1/pipelines/board', {
        headers: authHeaders(ORG_A, 'rep_maya', 'rep'),
      }),
    );
    assert.equal(boardRes.status, 200);
    const board = await boardRes.json();
    const visibleDealIds = board.columns.flatMap((col) => col.deals.map((d) => d.id));
    assert.ok(visibleDealIds.includes(mayaDeal.id));
    assert.ok(!visibleDealIds.includes(otherDeal.id));
    const visibleMayaDeal = board.columns.flatMap((col) => col.deals).find((d) => d.id === mayaDeal.id);
    assert.equal(visibleMayaDeal.amount_cents, undefined);
    assert.equal(board.totals.rawCents, 0);

    // 2b. Record 360 Context blocks rep_other's deal (403) and masks amount_cents on rep_maya's deal
    const forbiddenCtx = await app.fetch(
      new Request(`http://local/v1/objects/deal/records/${otherDeal.id}/context`, {
        headers: authHeaders(ORG_A, 'rep_maya', 'rep'),
      }),
    );
    assert.equal(forbiddenCtx.status, 403);

    const ownCtxRes = await app.fetch(
      new Request(`http://local/v1/objects/deal/records/${mayaDeal.id}/context`, {
        headers: authHeaders(ORG_A, 'rep_maya', 'rep'),
      }),
    );
    assert.equal(ownCtxRes.status, 200);
    const ownCtx = await ownCtxRes.json();
    assert.equal(ownCtx.record.amount_cents, undefined);

    // 2c. Hybrid Search excludes rep_other's deal completely
    const searchRes = await app.fetch(
      new Request('http://local/v1/search/hybrid', {
        method: 'POST',
        headers: authHeaders(ORG_A, 'rep_maya', 'rep'),
        body: JSON.stringify({ query: 'Secret Enterprise Deal', object_slugs: ['deal'], limit: 10 }),
      }),
    );
    assert.equal(searchRes.status, 200);
    const searchBody = await searchRes.json();
    assert.ok(!searchBody.hits.some((h) => h.record_id === otherDeal.id));

    // 2d. Today Briefing scopes openDealsCount to rep_maya's 1 deal and zeros hidden pipeline totals
    const todayRes = await app.fetch(
      new Request('http://local/v1/today', {
        headers: authHeaders(ORG_A, 'rep_maya', 'rep'),
      }),
    );
    assert.equal(todayRes.status, 200);
    const todayBody = await todayRes.json();
    assert.equal(todayBody.summary.openDealsCount, 1);
    assert.equal(todayBody.summary.openPipelineCents, 0);

    // 2e. Org-wide Revenue Analytics rejects row-scoped rep with 403
    const revBlocked = await app.fetch(
      new Request('http://local/v1/analytics/revenue', {
        headers: authHeaders(ORG_A, 'rep_maya', 'rep'),
      }),
    );
    assert.equal(revBlocked.status, 403);

    // 3. Direct Zero-Middleware Public Per-Org HMAC Call Transcript Webhook
    const cfgRes = await app.fetch(
      new Request('http://local/v1/webhooks/transcripts/config', {
        headers: authHeaders(ORG_A),
      }),
    );
    assert.equal(cfgRes.status, 200);
    const cfgBody = await cfgRes.json();
    const granolaCfg = cfgBody.providers.find((p) => p.provider === 'granola');
    assert.ok(granolaCfg.public_webhook_url.endsWith(`/v1/public/webhooks/transcripts/${ORG_A}/granola`));
    assert.equal(
      granolaCfg.signing_secret,
      deriveOrgTranscriptWebhookSecret(WEBHOOK_MASTER, ORG_A, 'granola'),
    );

    // 3a. Fail-closed 401 when signature is missing or forged
    const badSigRes = await app.fetch(
      new Request(`http://local/v1/public/webhooks/transcripts/${ORG_A}/granola`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-archway-signature': 'sha256=deadbeef' },
        body: JSON.stringify({ title: 'Forged call', transcript: 'Elena: hi' }),
      }),
    );
    assert.equal(badSigRes.status, 401);

    // 3b. Signed Granola payload auto-matches single open deal by attendee email (201)
    const matchedPayload = JSON.stringify({
      id: 'gran_v20_001',
      title: 'Cascade Wholesale Discovery',
      attendees: [{ name: 'Elena Park', email: 'elena@cascaderoasters.com' }],
      transcript:
        'Elena Park: We need 24 pallets in Q1. Our CFO Marcus Chen signs Net-30 deals above $40k. Cold-chain SLA and SOC 2 are required. Next step is Quote v1 on Thursday.',
    });
    const matchedSig = `sha256=${createHmac('sha256', granolaCfg.signing_secret).update(matchedPayload).digest('hex')}`;
    const matchedRes = await app.fetch(
      new Request(`http://local/v1/public/webhooks/transcripts/${ORG_A}/granola`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-archway-signature': matchedSig },
        body: matchedPayload,
      }),
    );
    assert.equal(matchedRes.status, 201);
    const matchedBody = await matchedRes.json();
    assert.equal(matchedBody.matched, true);
    assert.equal(matchedBody.resolution.deal_id, mayaDeal.id);
    assert.equal(matchedBody.resolution.matched_by, 'attendee_email');
    assert.ok(matchedBody.activity_id);
    assert.ok(matchedBody.created_memories.length >= 1);

    // 3c. Signed Granola payload with unknown attendee routes to /today review queue (202)
    const unmatchedPayload = JSON.stringify({
      id: 'gran_v20_002',
      title: 'Unmatched Inbound Discovery',
      attendees: [{ name: 'Pat Lee', email: 'pat@unknownprospect.example' }],
      transcript: 'Pat Lee: Exploring a pilot next quarter.',
    });
    const unmatchedSig = `sha256=${createHmac('sha256', granolaCfg.signing_secret).update(unmatchedPayload).digest('hex')}`;
    const unmatchedRes = await app.fetch(
      new Request(`http://local/v1/public/webhooks/transcripts/${ORG_A}/granola`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-archway-signature': unmatchedSig },
        body: unmatchedPayload,
      }),
    );
    assert.equal(unmatchedRes.status, 202);
    const unmatchedBody = await unmatchedRes.json();
    assert.equal(unmatchedBody.matched, false);
    assert.equal(unmatchedBody.resolution.reason, 'no_matching_deal');
    assert.ok(unmatchedBody.queued_proposal?.id);

    // 4. Rep Notifications (@mention + transcript alert + mark-read + cross-tenant isolation)
    const actRes = await app.fetch(
      new Request('http://local/v1/activities', {
        method: 'POST',
        headers: authHeaders(ORG_A, 'admin_a', 'admin'),
        body: JSON.stringify({
          object_slug: 'deal',
          record_id: mayaDeal.id,
          kind: 'note',
          summary: 'Need pricing review',
          body_text: 'Hey @rep_maya please verify Net-30 terms before sending quote.',
        }),
      }),
    );
    assert.equal(actRes.status, 201);
    assert.equal((await actRes.json()).mentions_notified, 1);

    const mayaNotifRes = await app.fetch(
      new Request('http://local/v1/notifications?unread_only=1', {
        headers: authHeaders(ORG_A, 'rep_maya', 'rep'),
      }),
    );
    assert.equal(mayaNotifRes.status, 200);
    const mayaNotifs = await mayaNotifRes.json();
    assert.ok(mayaNotifs.unread_count >= 2);
    assert.ok(mayaNotifs.notifications.some((n) => n.kind === 'mention'));
    assert.ok(mayaNotifs.notifications.some((n) => n.kind === 'transcript_review'));

    // Cross-tenant isolation: Org B sees zero Org A notifications
    const orgBNotifs = await (
      await app.fetch(
        new Request('http://local/v1/notifications', {
          headers: authHeaders(ORG_B, 'rep_maya', 'rep'),
        }),
      )
    ).json();
    assert.equal(orgBNotifs.unread_count, 0);
    assert.equal(orgBNotifs.notifications.length, 0);

    // Mark all read for rep_maya
    const markRes = await app.fetch(
      new Request('http://local/v1/notifications/read', {
        method: 'POST',
        headers: authHeaders(ORG_A, 'rep_maya', 'rep'),
        body: JSON.stringify({ all: true }),
      }),
    );
    assert.equal(markRes.status, 200);
    assert.ok((await markRes.json()).updated >= 2);

    // 5. Reusable Multi-Step Sequence Templates + Enrollment by sequence_slug + Metrics + Cross-Tenant Isolation
    const tplCreate = await app.fetch(
      new Request('http://local/v1/sequence-templates', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          slug: 'wholesale_post_demo',
          name: 'Wholesale Post-Demo Sequence',
          description: 'Follow-up sequence with merge variables',
          steps: [
            { delay_days: 0, subject: 'Next steps for {{company_name}}', body_template: 'Hi {{first_name}}, recap attached.' },
            { delay_days: 3, subject: 'Checking in on {{company_name}}', body_template: 'Hi {{first_name}}, any questions?' },
          ],
        }),
      }),
    );
    assert.equal(tplCreate.status, 201);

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

    const catalog = await (
      await app.fetch(new Request('http://local/v1/sequence-templates', { headers: authHeaders(ORG_A) }))
    ).json();
    const selected = catalog.templates.find(t => t.slug === 'wholesale_post_demo');

    const enrollRes = await app.fetch(
      new Request('http://local/v1/cadences/enroll', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          sequence_slug: 'wholesale_post_demo',
          template_id: selected.id,
          template_revision: selected.template_revision,
          mailbox_id: mailbox.id,
          person_id: person.id,
          deal_id: mayaDeal.id,
        }),
      }),
    );
    assert.equal(enrollRes.status, 201);
    const enrolled = (await enrollRes.json()).run;
    assert.equal(enrolled.cadence_slug, 'wholesale_post_demo');

    const tplList = await (
      await app.fetch(new Request('http://local/v1/sequence-templates', { headers: authHeaders(ORG_A) }))
    ).json();
    const savedTpl = tplList.templates.find((t) => t.slug === 'wholesale_post_demo');
    assert.ok(savedTpl);
    assert.equal(savedTpl.metrics.enrolled, 1);
    assert.equal(savedTpl.metrics.active, 1);

    // Org B cannot see Org A's sequence templates
    const orgBTpls = await (
      await app.fetch(new Request('http://local/v1/sequence-templates', { headers: authHeaders(ORG_B) }))
    ).json();
    assert.equal(orgBTpls.templates.length, 0);

    // 6. 55-tool MCP listing and v2.0.0 tool calls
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

    const mcpTplCall = await (
      await app.fetch(
        new Request('http://local/v1/mcp', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'crm_manage_sequence_templates', arguments: { action: 'list' } },
          }),
        }),
      )
    ).json();
    assert.equal(mcpTplCall.result.structuredContent.templates.length, 1);
  });
});
