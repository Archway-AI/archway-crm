import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, CrmRepository, withOrgWriteQuery } from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Wave 10 Live Postgres 18 FORCE RLS E2E: Deal Room 2.0, Estate Signals, Eval Promotion Gate, Deal Desk Autopilot & MEDDPICC Transcripts', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let app;

  const ORG_A = 'org_wave10_alpha';
  const ORG_B = 'org_wave10_beta';
  const TOKEN = 'wave10_live_token';

  const authHeaders = (orgId = ORG_A) => ({
    authorization: `Bearer ${TOKEN}`,
    'x-archway-org-id': orgId,
    'content-type': 'application/json',
  });

  before(async () => {
    adminPool = createCrmPool(ADMIN_URL);
    await applyCrmMigrations(adminPool, {
      appRole: 'crm_app',
      appPassword: 'crm_app_wave10_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave10_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'wave10_reply_signing_secret_32_bytes_ok',
      portalSigningSecret: 'wave10_portal_signing_secret_32_bytes_ok',
      vaultMasterKey: 'wave10_vault_master_key_32_bytes_ok_1234',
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

  it('proves Deal Room 2.0 (MAP + buyer Q&A to inbox + multi-signer e-sign + Estate handoff), Estate P1 upsell guard, server-side eval promotion gate, autopilot, MEDDPICC transcripts, and 52-tool MCP under FORCE RLS', async () => {
    // 1. Seed Company, Person, Deal, Quote (with recurring + one-time line items), and Portal Token
    const comp = await app
      .fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ name: 'Summit Cold Chain', domain_norm: 'summitcold.example', arr_cents: 12_000_000 }),
        }),
      )
      .then((r) => r.json());

    const person = await app
      .fetch(
        new Request('http://local/v1/objects/person/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            first_name: 'Nora',
            last_name: 'Vance',
            primary_email_norm: 'nora@summitcold.example',
            company_id: comp.record.id,
          }),
        }),
      )
      .then((r) => r.json());

    const deal = await app
      .fetch(
        new Request('http://local/v1/objects/deal/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Summit Annual Wholesale + SaaS Rollout',
            pipeline_slug: 'wholesale',
            stage_slug: 'proposal',
            amount_cents: 8_400_000,
            currency: 'USD',
            company_id: comp.record.id,
            primary_person_id: person.record.id,
          }),
        }),
      )
      .then((r) => r.json());

    const quote = await app
      .fetch(
        new Request(`http://local/v1/deals/${deal.record.id}/quotes`, {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Summit 2027 Wholesale + Replenishment Order Form',
            currency: 'USD',
            line_items: [
              { name: 'Cold-Chain Launch Kit', sku: 'SKU-KIT', quantity: 1, unit_price_cents: 2_400_000, billing_interval: 'one_time' },
              { name: 'Monthly Auto-Replenishment Tier', sku: 'SKU-SUB', quantity: 1, unit_price_cents: 500_000, billing_interval: 'monthly' },
            ],
          }),
        }),
      )
      .then((r) => r.json());

    // 2. Buyer Deal Room 2.0: MAP milestones (buyer can update joint, blocked from seller), Q&A -> /inbox, sequential multi-signer
    const sellerMs = await app
      .fetch(
        new Request(`http://local/v1/deals/${deal.record.id}/milestones`, {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ title: 'Deliver SOC 2 Type II packet', owner_side: 'seller', status: 'in_progress' }),
        }),
      )
      .then((r) => r.json());
    const jointMs = await app
      .fetch(
        new Request(`http://local/v1/deals/${deal.record.id}/milestones`, {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ title: 'Approve Net-30 redlines', owner_side: 'joint', status: 'pending' }),
        }),
      )
      .then((r) => r.json());

    const signersRes = await app.fetch(
      new Request(`http://local/v1/quotes/${quote.quote.id}/signers`, {
        method: 'PUT',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          signers: [
            { signer_role: 'legal', signer_name: 'Devon Park', signer_email: 'legal@summitcold.example', signing_order: 1 },
            { signer_role: 'finance', signer_name: 'Nora Vance', signer_email: 'nora@summitcold.example', signing_order: 2 },
          ],
        }),
      }),
    );
    assert.equal(signersRes.status, 200);

    const portalTok = await app
      .fetch(
        new Request('http://local/v1/portals/tokens', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ kind: 'quote_room', target_object_slug: 'quote', target_record_id: quote.quote.id }),
        }),
      )
      .then((r) => r.json());

    // Public quote GET scrubs org_id and signer/author emails
    const roomBefore = await app
      .fetch(new Request(`http://local/v1/public/quotes/${encodeURIComponent(portalTok.token)}`))
      .then((r) => r.json());
    assert.equal(roomBefore.milestones.length, 2);
    assert.equal(roomBefore.signers.length, 2);
    assert.equal('signer_email' in roomBefore.signers[0], false);
    assert.equal('org_id' in roomBefore.milestones[0], false);

    // Buyer can complete joint milestone, rejected 403 on seller milestone
    const okToggle = await app.fetch(
      new Request(`http://local/v1/public/quotes/${encodeURIComponent(portalTok.token)}/milestones/${jointMs.milestone.id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'completed' }),
      }),
    );
    assert.equal(okToggle.status, 200);

    const blockedToggle = await app.fetch(
      new Request(`http://local/v1/public/quotes/${encodeURIComponent(portalTok.token)}/milestones/${sellerMs.milestone.id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'completed' }),
      }),
    );
    assert.equal(blockedToggle.status, 403);

    // Buyer Q&A comment lands in Team Inbox (/v1/inbox/threads) atomically
    const commentRes = await app.fetch(
      new Request(`http://local/v1/public/quotes/${encodeURIComponent(portalTok.token)}/comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          author_name: 'Nora Vance',
          author_email: 'nora@summitcold.example',
          body_text: 'Can we confirm Tuesday dock delivery SLA in writing?',
        }),
      }),
    );
    assert.equal(commentRes.status, 201);

    const inboxA = await app
      .fetch(new Request('http://local/v1/inbox/threads', { headers: authHeaders(ORG_A) }))
      .then((r) => r.json());
    assert.ok(inboxA.threads.some((t) => t.record_id === deal.record.id && t.latest_direction === 'inbound'));

    // Multi-signer sequential signing (quote must be issued 'sent' first): Legal signs first -> allSigned=false; CFO signs second -> allSigned=true + Estate Handoff
    await withOrgWriteQuery(appPool, ORG_A, `UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1`, [quote.quote.id]);
    const legalSign = await app
      .fetch(
        new Request(`http://local/v1/public/quotes/${encodeURIComponent(portalTok.token)}/accept`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ signer_name: 'Devon Park', signer_email: 'legal@summitcold.example' }),
        }),
      )
      .then((r) => r.json());
    assert.equal(legalSign.ok, true);
    assert.equal(legalSign.allSigned, false);
    assert.equal(legalSign.nextPendingSigner.signer_role, 'finance');

    const cfoSign = await app
      .fetch(
        new Request(`http://local/v1/public/quotes/${encodeURIComponent(portalTok.token)}/accept`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ signer_name: 'Nora Vance', signer_email: 'nora@summitcold.example', po_number: 'PO-2027-44' }),
        }),
      )
      .then((r) => r.json());
    assert.equal(cfoSign.ok, true);
    assert.equal(cfoSign.allSigned, true);
    assert.equal(cfoSign.estate_handoff.subscriptions.target, 'archway-subscriptions');
    assert.equal(cfoSign.estate_handoff.commerce.target, 'archway-commerce');
    assert.equal(cfoSign.estate_handoff.helpdesk.target, 'archway-helpdesk');

    // 3. Live Estate Signals: P1 Helpdesk escalation automatically sets upsell_blocked=true
    const ticketRes = await app.fetch(
      new Request('http://local/v1/estate/helpdesk/ticket', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          ticket_id: 'HD-P1-99',
          contact_email: 'nora@summitcold.example',
          subject: 'P1 freezer outage on regional pallet',
          priority: 'urgent',
          status: 'escalated',
        }),
      }),
    );
    assert.equal(ticketRes.status, 200);

    const signals = await app
      .fetch(new Request(`http://local/v1/estate/signals?object_slug=deal&record_id=${deal.record.id}`, { headers: authHeaders(ORG_A) }))
      .then((r) => r.json());
    assert.equal(signals.ok, true);
    assert.equal(signals.upsell_blocked, true);
    assert.ok(signals.open_critical_tickets >= 1);

    // 4. Server-Side Agent Eval Promotion Gate + Cross-Tenant Isolation
    const agent = await app
      .fetch(
        new Request('http://local/v1/agents/principals', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            slug: 'eve-deal-desk',
            display_name: 'Eve Deal Desk',
            autonomy_rung: 'shadow_mode',
            allowed_tools: ['crm_get_estate_signals', 'crm_run_deal_desk_autopilot'],
          }),
        }),
      )
      .then((r) => r.json());

    // Promoting without a passing eval run MUST fail closed with 409 EVAL_GATE_REQUIRED
    const prematurePromote = await app.fetch(
      new Request(`http://local/v1/agents/principals/${agent.principal.id}`, {
        method: 'PATCH',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ autonomy_rung: 'human_approved' }),
      }),
    );
    assert.equal(prematurePromote.status, 409);

    // Run shadow eval -> passes gate -> promotion now succeeds
    const evalRun = await app
      .fetch(
        new Request('http://local/v1/agents/eval/runs', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ agent_slug: 'eve-deal-desk', mode: 'deterministic' }),
        }),
      )
      .then((r) => r.json());
    assert.equal(evalRun.ok, true);
    assert.equal(evalRun.run.passed_promotion_gate, true);

    const evalsB = await app
      .fetch(new Request('http://local/v1/agents/eval/runs', { headers: authHeaders(ORG_B) }))
      .then((r) => r.json());
    assert.equal(evalsB.runs.length, 0);

    const promoted = await app.fetch(
      new Request(`http://local/v1/agents/principals/${agent.principal.id}`, {
        method: 'PATCH',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ autonomy_rung: 'human_approved' }),
      }),
    );
    assert.equal(promoted.status, 200);

    // 5. Deal Desk Autopilot + Granola Transcript MEDDPICC Ingestion + 52-Tool MCP
    const autoRes = await app
      .fetch(
        new Request('http://local/v1/autopilot/pricing-objection', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            deal_id: deal.record.id,
            buyer_email: 'nora@summitcold.example',
            requested_discount_bps: 1500,
            max_auto_discount_bps: 1000,
            objection_summary: 'Buyer requested 15% discount and Net-45 terms.',
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(autoRes.ok, true);
    assert.equal(autoRes.result.outcome, 'escalated');
    assert.equal(autoRes.result.offeredDiscountBps, 1000);
    assert.ok(autoRes.result.queued.id);

    const trRes = await app
      .fetch(
        new Request('http://local/v1/webhooks/transcripts/granola', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            deal_id: deal.record.id,
            deal_title: 'Summit Annual Wholesale',
            missing_stage_gate_fields: ['economic_buyer', 'competition'],
            payload: {
              id: 'granola-call-1',
              title: 'Summit Pricing & Legal Sync',
              transcript:
                'Nora Vance: Our CFO Nora Vance holds final budget approval and we need to cut spoilage by 22%.\nAlice: Are you comparing other vendors?\nNora Vance: We are evaluating Sysco alongside Archway, and our security review finishes Friday.',
            },
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(trRes.ok, true);
    assert.ok(trRes.created_memories.length >= 1);
    assert.ok(trRes.queued_proposal?.id);

    const mcpList = await app
      .fetch(
        new Request('http://local/v1/mcp', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ jsonrpc: '2.0', id: 1001, method: 'tools/list' }),
        }),
      )
      .then((r) => r.json());
    assert.equal(mcpList.result.tools.length, 104);

    // 6. v1.9.0: Dry-run transcript extraction without deal_id + Sealed IMAP/SMTP/CalDAV Vault
    const dryTr = await app
      .fetch(
        new Request('http://local/v1/webhooks/transcripts/granola', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            payload: {
              id: 'granola-dry-1',
              title: 'Discovery Call',
              transcript: 'Nora Vance: Our CFO Nora Vance holds final budget approval and we are evaluating Sysco.',
            },
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(dryTr.ok, true);
    assert.equal(dryTr.dry_run, true);
    assert.ok(dryTr.meddpicc);

    const ssrfBlocked = await app.fetch(
      new Request('http://local/v1/mailboxes/imap', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          email_address: 'rep@fastmail.example',
          password: 'app-password-secret',
          imap_host: '169.254.169.254',
          imap_port: 993,
          smtp_host: 'smtp.fastmail.com',
          smtp_port: 465,
        }),
      }),
    );
    assert.equal(ssrfBlocked.status, 403);

    const imapOk = await app.fetch(
      new Request('http://local/v1/mailboxes/imap', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          email_address: 'rep@fastmail.example',
          password: 'super-secret-app-password-xyz',
          imap_host: 'imap.fastmail.com',
          imap_port: 993,
          smtp_host: 'smtp.fastmail.com',
          smtp_port: 465,
          caldav_url: 'https://caldav.fastmail.com/dav/calendars/user/rep@fastmail.example/',
          privacy_tier: 'metadata_only',
          daily_send_cap: 100,
        }),
      }),
    );
    assert.equal(imapOk.status, 201);
    const imapJson = await imapOk.json();
    assert.equal(imapJson.ok, true);
    assert.equal(imapJson.sealed, true);
    assert.equal(imapJson.mailbox.provider, 'imap_smtp');
    assert.equal(imapJson.calendar.provider, 'caldav');
    assert.ok(!JSON.stringify(imapJson).includes('super-secret-app-password-xyz'));

    // Org B cannot see Org A's sealed IMAP mailbox
    const mbB = await app
      .fetch(new Request('http://local/v1/mailboxes', { headers: authHeaders(ORG_B) }))
      .then((r) => r.json());
    assert.equal(mbB.mailboxes.length, 0);
  });
});
