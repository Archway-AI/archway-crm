import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, CrmRepository, withOrgReadQuery, withOrgWriteQuery } from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const ORG = 'org_p0_quote_booking';
const TOKEN = 'p0_quote_booking_live_token_32_bytes_ok';
const PORTALS_BASE = 'https://portals.p0.example';
const PUBLIC_API_BASE = 'https://api.p0.example';

function createStubMailTransport(provider = 'resend') {
  let seq = 0;
  const sent = [];
  let failNextError = null;
  return {
    provider,
    sent,
    failNext(err) {
      failNextError = err;
    },
    async send(msg) {
      if (failNextError) {
        const err = failNextError;
        failNextError = null;
        throw err;
      }
      sent.push(msg);
      return {
        provider,
        messageId: `${provider}_msg_${++seq}`,
        replyTo: msg.replyTo ?? null,
      };
    },
  };
}

function createAutoApprovingLedger() {
  let seq = 0;
  const warrants = new Map();
  return {
    completed: [],
    async propose(req) {
      const actionId = `act_p0_${++seq}`;
      const warrantToken = `war_v1.p0_${seq}`;
      warrants.set(warrantToken, { actionId, action: req.action });
      return { status: 'approved', actionId, warrantToken };
    },
    async verifyWarrant(token, expectedAction) {
      const entry = warrants.get(token);
      if (!entry || entry.action !== expectedAction) {
        return { valid: false, actionId: '', warrantToken: token, reason: 'invalid' };
      }
      return { valid: true, actionId: entry.actionId, warrantToken: token };
    },
    async complete(actionId, warrantToken, outcome, providerRef) {
      const receiptId = `rcpt_${actionId}`;
      this.completed.push({ actionId, warrantToken, outcome, providerRef, receiptId });
      return { receiptId, status: outcome };
    },
  };
}

describe('P0-6 & P0-7 Quote Delivery Separation, Idempotent Acceptance, and Atomic Bookings (live PG18)', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const scratch = `crm_p0qb_${process.pid}_${Date.now()}`;
  const appPassword = 'crm_p0qb_test_password_2027';
  let serverPool;
  let adminPool;
  let appPool;
  let repo;
  let liveMail;
  let liveEvents;
  let liveApp;
  let sandboxMail;
  let sandboxEvents;
  let sandboxApp;
  let companyId;
  let personId;

  const callApp = async (targetApp, method, path, { body, unauth = false, extraHeaders } = {}) => {
    const headers = { ...(extraHeaders ?? {}) };
    if (!unauth) {
      headers.authorization = `Bearer ${TOKEN}`;
      headers['x-archway-org-id'] = ORG;
      headers['x-archway-actor-id'] = 'alice_admin';
      headers['x-archway-role'] = 'admin';
    }
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await targetApp.fetch(
      new Request(`http://local${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    const contentType = res.headers.get('content-type') ?? '';
    if (contentType.includes('application/pdf')) {
      return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) };
    }
    return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) };
  };

  before(async () => {
    if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
    serverPool = createCrmPool(ADMIN_URL);
    await serverPool.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    adminPool = createCrmPool(url.toString());
    adminPool.on('error', () => {});
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    url.username = scratch;
    url.password = appPassword;
    appPool = createCrmPool(url.toString());
    appPool.on('error', () => {});
    repo = new CrmRepository(appPool);

    liveMail = createStubMailTransport('resend');
    liveEvents = new FixtureEvents();
    liveApp = createCrmApp({
      repo,
      mail: liveMail,
      events: liveEvents,
      ledger: createAutoApprovingLedger(),
      mailFrom: 'quotes@p0.example',
      replyToDomain: 'inbound.p0.example',
      replySigningSecret: 'p0_reply_secret_32_bytes_minimum_value',
      portalSigningSecret: 'p0_portal_secret_32_bytes_minimum_value',
      portalsBaseUrl: PORTALS_BASE,
      publicBaseUrl: PUBLIC_API_BASE,
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
    }).app;

    sandboxMail = new SandboxMailTransport();
    sandboxEvents = new FixtureEvents();
    sandboxApp = createCrmApp({
      repo,
      mail: sandboxMail,
      events: sandboxEvents,
      ledger: createAutoApprovingLedger(),
      mailFrom: 'quotes@p0.example',
      replyToDomain: 'inbound.p0.example',
      replySigningSecret: 'p0_reply_secret_32_bytes_minimum_value',
      portalSigningSecret: 'p0_portal_secret_32_bytes_minimum_value',
      portalsBaseUrl: PORTALS_BASE,
      publicBaseUrl: PUBLIC_API_BASE,
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
    }).app;

    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'),
    );
    const cfgRes = await callApp(liveApp, 'PUT', '/v1/config', { body: { pack, dryRun: false } });
    assert.equal(cfgRes.status, 200, JSON.stringify(cfgRes.json));

    // Create custom pipeline with a non-default won stage slug ('contract_executed', NOT 'closed_won')
    const pipRes = await callApp(liveApp, 'POST', '/v1/pipelines', {
      body: {
        slug: 'enterprise_direct',
        name: 'Enterprise Direct',
        currency: 'USD',
        is_default: false,
        stages: [
          { slug: 'discovery', name: 'Discovery', probability_bps: 2000, stage_category: 'open' },
          { slug: 'proposal_review', name: 'Proposal Review', probability_bps: 6000, stage_category: 'open' },
          { slug: 'contract_executed', name: 'Contract Executed', probability_bps: 10000, stage_category: 'won' },
          { slug: 'disqualified', name: 'Disqualified', probability_bps: 0, stage_category: 'lost' },
        ],
      },
    });
    assert.equal(pipRes.status, 201, JSON.stringify(pipRes.json));

    const coRes = await callApp(liveApp, 'POST', '/v1/objects/company/records', {
      body: { name: 'Cascade Roasters', domain_norm: 'cascaderoasters.example' },
    });
    assert.equal(coRes.status, 201);
    companyId = coRes.json.record.id;

    const personRes = await callApp(liveApp, 'POST', '/v1/objects/person/records', {
      body: {
        first_name: 'Elena',
        last_name: 'Vance',
        primary_email_norm: 'elena@cascaderoasters.example',
        company_id: companyId,
        consent_state: 'granted',
      },
    });
    assert.equal(personRes.status, 201);
    personId = personRes.json.record.id;
  });

  after(async () => {
    await liveEvents?.settleHooks().catch(() => {});
    await sandboxEvents?.settleHooks().catch(() => {});
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  it('delivers quote via REST and MCP with buyer room link, PDF link, line items, and accepts into custom won stage', async () => {
    const dealRes = await callApp(liveApp, 'POST', '/v1/objects/deal/records', {
      body: {
        title: 'Cascade Enterprise Rollout',
        pipeline_slug: 'enterprise_direct',
        stage_slug: 'proposal_review',
        amount_cents: 4_500_000,
        currency: 'USD',
        company_id: companyId,
        primary_person_id: personId,
      },
    });
    assert.equal(dealRes.status, 201, JSON.stringify(dealRes.json));
    const dealId = dealRes.json.record.id;

    const quoteRes = await callApp(liveApp, 'POST', `/v1/deals/${dealId}/quotes`, {
      body: {
        title: 'Cascade Annual Platform Quote',
        recipient_email: 'elena@cascaderoasters.example',
        currency: 'USD',
        line_items: [
          { name: 'Enterprise Core License', sku: 'ENT-CORE', quantity: 10, unit_price_cents: 400_000 },
          { name: 'Dedicated Onboarding', sku: 'SVC-ONB', quantity: 1, unit_price_cents: 500_000 },
        ],
      },
    });
    assert.equal(quoteRes.status, 201, JSON.stringify(quoteRes.json));
    const quoteId = quoteRes.json.quote.id;

    // Issue via REST POST /v1/quotes/:quoteId/decide
    const sentCountBefore = liveMail.sent.length;
    const issueRes = await callApp(liveApp, 'POST', `/v1/quotes/${quoteId}/decide`, {
      body: { decision: 'approve', recipient_email: 'elena@cascaderoasters.example' },
    });
    assert.equal(issueRes.status, 200, JSON.stringify(issueRes.json));
    assert.equal(issueRes.json.status, 'sent');
    assert.equal(issueRes.json.delivery_status, 'provider_accepted');
    assert.equal(issueRes.json.simulated, false);
    assert.equal(liveMail.sent.length, sentCountBefore + 1);

    // Parse buyer_room_url and pdf_url directly from the captured outbound email
    const email = liveMail.sent.at(-1);
    assert.ok(email.html, 'Expected HTML body in quote proposal email');
    assert.match(email.text, /Enterprise Core License \(Qty 10\): USD 40,000\.00/);
    assert.match(email.text, /Dedicated Onboarding \(Qty 1\): USD 5,000\.00/);
    assert.match(email.html, /Enterprise Core License/);
    assert.match(email.html, /Dedicated Onboarding/);

    const roomMatch = /Review & Accept Quote: (https:\/\/portals\.p0\.example\/q\/(pt1\.[^\s]+))/.exec(email.text);
    const pdfMatch = /Download PDF: (https:\/\/api\.p0\.example(\/v1\/public\/quotes\/[^\s]+\/pdf))/.exec(email.text);
    assert.ok(roomMatch, `Expected buyer_room_url in email text: ${email.text}`);
    assert.ok(pdfMatch, `Expected pdf_url in email text: ${email.text}`);
    assert.ok(email.html.includes(roomMatch[1]), 'Expected buyer_room_url in email HTML');
    assert.ok(email.html.includes(pdfMatch[1]), 'Expected pdf_url in email HTML');

    const rawPortalToken = roomMatch[2];
    const pdfPath = pdfMatch[2];

    // Verify DB persisted delivery_status, delivery_attempts_json, buyer_room_url, ledger IDs, and provider_message_id
    const quoteRowRes = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT status, delivery_status, buyer_room_url, delivery_attempts_json,
              ledger_action_id, ledger_receipt_id, provider_message_id
       FROM public.crm_quotes
       WHERE id = $1`,
      [quoteId],
    );
    assert.equal(quoteRowRes.rows[0].status, 'sent');
    assert.equal(quoteRowRes.rows[0].delivery_status, 'provider_accepted');
    assert.equal(quoteRowRes.rows[0].buyer_room_url, roomMatch[1]);
    assert.equal(quoteRowRes.rows[0].delivery_attempts_json.length, 1);
    assert.equal(quoteRowRes.rows[0].delivery_attempts_json[0].delivery_status, 'provider_accepted');
    assert.ok(quoteRowRes.rows[0].ledger_action_id);
    assert.ok(quoteRowRes.rows[0].ledger_receipt_id);
    assert.ok(quoteRowRes.rows[0].provider_message_id);

    const INTERNAL_QUOTE_FIELDS = [
      'delivery_attempts_json',
      'delivery_status',
      'buyer_room_url',
      'ledger_action_id',
      'ledger_receipt_id',
      'provider_message_id',
    ];
    const assertPublicQuoteSanitized = (quoteObj, routeLabel) => {
      for (const field of INTERNAL_QUOTE_FIELDS) {
        assert.equal(field in quoteObj, false, `${routeLabel} must omit internal quote field ${field}`);
      }
    };

    // GET public buyer room using parsed token (and verify internal delivery/ledger fields are NOT leaked)
    const roomRes = await callApp(liveApp, 'GET', `/v1/public/quotes/${encodeURIComponent(rawPortalToken)}`, {
      unauth: true,
    });
    assert.equal(roomRes.status, 200, JSON.stringify(roomRes.json));
    assert.equal(roomRes.json.quote.id, quoteId);
    assert.equal(roomRes.json.line_items.length, 2);
    assertPublicQuoteSanitized(roomRes.json.quote, 'GET /v1/public/quotes/:token');

    // GET public PDF using parsed URL and verify real PDF header
    const pdfRes = await callApp(liveApp, 'GET', pdfPath, { unauth: true });
    assert.equal(pdfRes.status, 200);
    assert.match(pdfRes.headers.get('content-type') ?? '', /application\/pdf/);
    const pdfHeader = new TextDecoder().decode(pdfRes.bytes.slice(0, 7));
    assert.equal(pdfHeader, '%PDF-1.');

    // Re-issuing via MCP crm_issue_quote reuses the same active buyer_room_url token and uses the same builder
    const mcpIssueRes = await callApp(liveApp, 'POST', '/v1/mcp', {
      body: {
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: {
          name: 'crm_issue_quote',
          arguments: { quote_id: quoteId, recipient_email: 'elena@cascaderoasters.example' },
        },
      },
    });
    assert.equal(mcpIssueRes.status, 200);
    assert.equal(mcpIssueRes.json.result.isError, undefined, JSON.stringify(mcpIssueRes.json));
    assert.equal(mcpIssueRes.json.result.structuredContent.buyer_room_url, roomMatch[1]);
    const mcpEmail = liveMail.sent.at(-1);
    assert.ok(mcpEmail.text.includes(roomMatch[1]));
    assert.ok(mcpEmail.text.includes(pdfMatch[1]));
    assert.ok(mcpEmail.text.includes('Enterprise Core License'));
    assert.ok(mcpEmail.html.includes(roomMatch[1]));

    // POST accept quote -> deal transitions to custom won stage 'contract_executed', NOT hardcoded 'closed_won'
    const wonEventsBefore = liveEvents.emitted.filter((e) => e.event.event_name === 'crm_deal_won').length;
    const acceptRes = await callApp(liveApp, 'POST', `/v1/public/quotes/${encodeURIComponent(rawPortalToken)}/accept`, {
      unauth: true,
      body: {
        signer_name: 'Elena Vance',
        signer_email: 'elena@cascaderoasters.example',
        po_number: 'PO-CASCADE-2027',
      },
    });
    assert.equal(acceptRes.status, 200, JSON.stringify(acceptRes.json));
    assert.equal(acceptRes.json.already_accepted, false);
    assert.equal(acceptRes.json.dealTransitionedToWon, true);
    assert.equal(acceptRes.json.wonStageSlug, 'contract_executed');
    assert.equal(acceptRes.json.quote.status, 'accepted');
    assertPublicQuoteSanitized(acceptRes.json.quote, 'POST /v1/public/quotes/:token/accept');

    const dealAfter = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT status, stage_slug, probability_bps, forecast_category, amount_cents FROM public.crm_deals WHERE id = $1`,
      [dealId],
    );
    assert.equal(dealAfter.rows[0].status, 'won');
    assert.equal(dealAfter.rows[0].stage_slug, 'contract_executed');
    assert.equal(Number(dealAfter.rows[0].probability_bps), 10000);
    assert.equal(dealAfter.rows[0].forecast_category, 'closed');
    assert.equal(Number(dealAfter.rows[0].amount_cents), 4_500_000);

    const wonEventsAfter = liveEvents.emitted.filter((e) => e.event.event_name === 'crm_deal_won');
    assert.equal(wonEventsAfter.length, wonEventsBefore + 1);
    assert.equal(wonEventsAfter.at(-1).event.properties.stage_slug, 'contract_executed');

    // POST checkout (initial + idempotent replay) also strips internal quote delivery and ledger fields
    const checkoutRes = await callApp(liveApp, 'POST', `/v1/public/quotes/${encodeURIComponent(rawPortalToken)}/checkout`, {
      unauth: true,
      body: {
        payer_email: 'ap@cascaderoasters.example',
        payment_method: 'ach',
        po_number: 'PO-CASCADE-2027',
      },
    });
    assert.equal(checkoutRes.status, 200, JSON.stringify(checkoutRes.json));
    assert.equal(checkoutRes.json.alreadyProcessed, false);
    assert.equal(checkoutRes.json.paymentStatus, 'pending');
    assertPublicQuoteSanitized(checkoutRes.json.quote, 'POST /v1/public/quotes/:token/checkout');

    const checkoutReplayRes = await callApp(
      liveApp,
      'POST',
      `/v1/public/quotes/${encodeURIComponent(rawPortalToken)}/checkout`,
      {
        unauth: true,
        body: {
          payer_email: 'ap@cascaderoasters.example',
          payment_method: 'ach',
          po_number: 'PO-CASCADE-2027',
        },
      },
    );
    assert.equal(checkoutReplayRes.status, 200, JSON.stringify(checkoutReplayRes.json));
    assert.equal(checkoutReplayRes.json.alreadyProcessed, true);
    assertPublicQuoteSanitized(checkoutReplayRes.json.quote, 'POST /v1/public/quotes/:token/checkout (replay)');
  });

  it('keeps sandbox quote sends simulated without transitioning status to sent and records failed delivery attempts', async () => {
    const dealRes = await callApp(sandboxApp, 'POST', '/v1/objects/deal/records', {
      body: {
        title: 'Sandbox Deal',
        pipeline_slug: 'enterprise_direct',
        stage_slug: 'discovery',
        amount_cents: 1_200_000,
        currency: 'USD',
        company_id: companyId,
        primary_person_id: personId,
      },
    });
    const dealId = dealRes.json.record.id;

    const quoteRes = await callApp(sandboxApp, 'POST', `/v1/deals/${dealId}/quotes`, {
      body: {
        title: 'Sandbox Quote v1',
        recipient_email: 'elena@cascaderoasters.example',
        currency: 'USD',
        line_items: [{ name: 'Starter Package', quantity: 1, unit_price_cents: 1_200_000 }],
      },
    });
    const quoteId = quoteRes.json.quote.id;

    // 1. Sandbox send via REST
    const sbxEventsBefore = sandboxEvents.emitted.filter((e) => e.event.event_name === 'crm_quote_issued').length;
    const sbxRes = await callApp(sandboxApp, 'POST', `/v1/quotes/${quoteId}/decide`, {
      body: { decision: 'approve', recipient_email: 'elena@cascaderoasters.example' },
    });
    assert.equal(sbxRes.status, 200, JSON.stringify(sbxRes.json));
    assert.equal(sbxRes.json.simulated, true);
    assert.equal(sbxRes.json.delivery_status, 'simulated');
    assert.equal(sbxRes.json.status, 'draft');
    assert.ok(sbxRes.json.buyer_room_url?.startsWith(`${PORTALS_BASE}/q/pt1.`));
    assert.equal(
      sandboxEvents.emitted.filter((e) => e.event.event_name === 'crm_quote_issued').length,
      sbxEventsBefore,
      'Sandbox quote send must not emit crm_quote_issued',
    );

    const dbQuote = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT status, delivery_status, delivery_attempts_json, buyer_room_url FROM public.crm_quotes WHERE id = $1`,
      [quoteId],
    );
    assert.equal(dbQuote.rows[0].status, 'draft');
    assert.equal(dbQuote.rows[0].delivery_status, 'simulated');
    assert.equal(dbQuote.rows[0].delivery_attempts_json.length, 1);
    assert.equal(dbQuote.rows[0].delivery_attempts_json[0].provider, 'sandbox');
    assert.equal(dbQuote.rows[0].delivery_attempts_json[0].delivery_status, 'simulated');

    const quoteSentActs = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT kind, summary FROM public.crm_activities WHERE object_slug = 'deal' AND record_id = $1`,
      [dealId],
    );
    assert.equal(quoteSentActs.rows.filter((r) => r.kind === 'quote_sent').length, 0);
    assert.ok(quoteSentActs.rows.some((r) => r.kind === 'note' && String(r.summary).includes('Simulated sandbox delivery')));

    // 2. Provider failure records delivery_status='failed' attempt and preserves buyer_room_url for retry
    const savedRoomUrl = dbQuote.rows[0].buyer_room_url;
    liveMail.failNext(new Error('Resend 503 upstream timeout'));
    const failRes = await callApp(liveApp, 'POST', `/v1/quotes/${quoteId}/decide`, {
      body: { decision: 'approve', recipient_email: 'elena@cascaderoasters.example' },
    });
    assert.ok(failRes.status >= 500, `Expected 5xx on provider error, got ${failRes.status}`);

    const afterFail = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT status, delivery_status, delivery_attempts_json, buyer_room_url FROM public.crm_quotes WHERE id = $1`,
      [quoteId],
    );
    assert.equal(afterFail.rows[0].status, 'draft');
    assert.equal(afterFail.rows[0].delivery_status, 'failed');
    assert.equal(afterFail.rows[0].buyer_room_url, savedRoomUrl);
    assert.equal(afterFail.rows[0].delivery_attempts_json.length, 2);
    assert.equal(afterFail.rows[0].delivery_attempts_json[1].delivery_status, 'failed');
    assert.match(afterFail.rows[0].delivery_attempts_json[1].error, /Resend 503 upstream timeout/);

    // Retry succeeds via live provider, transitions to sent + provider_accepted, and reuses buyer_room_url
    const retryRes = await callApp(liveApp, 'POST', `/v1/quotes/${quoteId}/decide`, {
      body: { decision: 'approve', recipient_email: 'elena@cascaderoasters.example' },
    });
    assert.equal(retryRes.status, 200, JSON.stringify(retryRes.json));
    assert.equal(retryRes.json.status, 'sent');
    assert.equal(retryRes.json.delivery_status, 'provider_accepted');
    assert.equal(retryRes.json.buyer_room_url, savedRoomUrl);
  });

  it('makes concurrent and repeat quote acceptance idempotent and honors mark_deal_won=false', async () => {
    // 1. Concurrent Promise.all([accept, accept]) + sequential repeat
    const dealRes = await callApp(liveApp, 'POST', '/v1/objects/deal/records', {
      body: {
        title: 'Concurrent Accept Deal',
        pipeline_slug: 'enterprise_direct',
        stage_slug: 'proposal_review',
        amount_cents: 2_000_000,
        currency: 'USD',
        company_id: companyId,
        primary_person_id: personId,
      },
    });
    const dealId = dealRes.json.record.id;

    const quoteRes = await callApp(liveApp, 'POST', `/v1/deals/${dealId}/quotes`, {
      body: {
        title: 'Concurrent Accept Quote',
        recipient_email: 'elena@cascaderoasters.example',
        currency: 'USD',
        line_items: [{ name: 'Pro Seat Pack', quantity: 5, unit_price_cents: 400_000 }],
      },
    });
    const quoteId = quoteRes.json.quote.id;
    await withOrgWriteQuery(appPool, ORG, `UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1`, [quoteId]);

    const tokRes = await callApp(liveApp, 'POST', '/v1/portals/tokens', {
      body: {
        kind: 'quote_room',
        target_object_slug: 'quote',
        target_record_id: quoteId,
      },
    });
    assert.equal(tokRes.status, 201, JSON.stringify(tokRes.json));
    const rawToken = tokRes.json.token;

    const wonBefore = liveEvents.emitted.filter((e) => e.event.event_name === 'crm_deal_won').length;
    const mailBefore = liveMail.sent.length;
    const payload = {
      signer_name: 'Elena Vance',
      signer_email: 'elena@cascaderoasters.example',
      po_number: 'PO-CONC-1',
    };

    const [acceptA, acceptB] = await Promise.all([
      callApp(liveApp, 'POST', `/v1/public/quotes/${encodeURIComponent(rawToken)}/accept`, { unauth: true, body: payload }),
      callApp(liveApp, 'POST', `/v1/public/quotes/${encodeURIComponent(rawToken)}/accept`, { unauth: true, body: payload }),
    ]);
    assert.equal(acceptA.status, 200);
    assert.equal(acceptB.status, 200);

    const acceptRepeat = await callApp(liveApp, 'POST', `/v1/public/quotes/${encodeURIComponent(rawToken)}/accept`, {
      unauth: true,
      body: payload,
    });
    assert.equal(acceptRepeat.status, 200);

    const results = [acceptA.json, acceptB.json, acceptRepeat.json];
    assert.equal(results.filter((r) => r.already_accepted === false).length, 1);
    assert.equal(results.filter((r) => r.already_accepted === true).length, 2);
    assert.equal(acceptRepeat.json.already_accepted, true);

    const signedAts = new Set(results.map((r) => String(r.quote.signed_at)));
    assert.equal(signedAts.size, 1, `Expected immutable signed_at across repeats, got ${[...signedAts]}`);

    // Exactly 1 deal_won activity, 1 quote.accepted audit event, 1 crm_deal_won event, 1 confirmation email
    const wonActivities = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT count(*)::int AS cnt FROM public.crm_activities WHERE object_slug = 'deal' AND record_id = $1 AND kind = 'deal_won'`,
      [dealId],
    );
    assert.equal(wonActivities.rows[0].cnt, 1);

    const auditAccepted = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT count(*)::int AS cnt FROM public.crm_audit_events WHERE object_slug = 'quote' AND record_id = $1 AND action = 'quote.accepted'`,
      [quoteId],
    );
    assert.equal(auditAccepted.rows[0].cnt, 1);

    assert.equal(
      liveEvents.emitted.filter((e) => e.event.event_name === 'crm_deal_won').length,
      wonBefore + 1,
    );
    assert.equal(liveMail.sent.length, mailBefore + 1);

    // 2. mark_deal_won: false accepts quote without marking deal won or emitting crm_deal_won
    const dealNoWonRes = await callApp(liveApp, 'POST', '/v1/objects/deal/records', {
      body: {
        title: 'Multi-Quote Open Deal',
        pipeline_slug: 'enterprise_direct',
        stage_slug: 'proposal_review',
        amount_cents: 900_000,
        currency: 'USD',
        company_id: companyId,
        primary_person_id: personId,
      },
    });
    const dealNoWonId = dealNoWonRes.json.record.id;

    const qNoWonRes = await callApp(liveApp, 'POST', `/v1/deals/${dealNoWonId}/quotes`, {
      body: {
        title: 'Add-On Quote',
        recipient_email: 'elena@cascaderoasters.example',
        currency: 'USD',
        line_items: [{ name: 'Add-On Module', quantity: 1, unit_price_cents: 900_000 }],
      },
    });
    const qNoWonId = qNoWonRes.json.quote.id;
    await withOrgWriteQuery(appPool, ORG, `UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1`, [qNoWonId]);
    const tokNoWon = await callApp(liveApp, 'POST', '/v1/portals/tokens', {
      body: {
        kind: 'quote_room',
        target_object_slug: 'quote',
        target_record_id: qNoWonId,
      },
    });

    const wonEventsBeforeNoWon = liveEvents.emitted.filter((e) => e.event.event_name === 'crm_deal_won').length;
    const acceptNoWon = await callApp(
      liveApp,
      'POST',
      `/v1/public/quotes/${encodeURIComponent(tokNoWon.json.token)}/accept`,
      {
        unauth: true,
        body: {
          signer_name: 'Elena Vance',
          signer_email: 'elena@cascaderoasters.example',
          mark_deal_won: false,
        },
      },
    );
    assert.equal(acceptNoWon.status, 200, JSON.stringify(acceptNoWon.json));
    assert.equal(acceptNoWon.json.quote.status, 'accepted');
    assert.equal(acceptNoWon.json.dealTransitionedToWon, false);
    assert.equal(
      liveEvents.emitted.filter((e) => e.event.event_name === 'crm_deal_won').length,
      wonEventsBeforeNoWon,
      'mark_deal_won=false must emit zero crm_deal_won events',
    );

    const openDealCheck = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT status, stage_slug FROM public.crm_deals WHERE id = $1`,
      [dealNoWonId],
    );
    assert.equal(openDealCheck.rows[0].status, 'open');
    assert.equal(openDealCheck.rows[0].stage_slug, 'proposal_review');
  });

  it('rejects concurrent overlapping public bookings atomically with 409 and enforces slot bounds', async () => {
    const bookTok = await callApp(liveApp, 'POST', '/v1/portals/tokens', {
      body: {
        kind: 'booking_link',
        slug: 'host_alice_atomic',
        config: { host_owner_id: 'host_alice' },
      },
    });
    assert.equal(bookTok.status, 201, JSON.stringify(bookTok.json));
    const token = bookTok.json.token;

    const slotsRes = await callApp(liveApp, 'GET', `/v1/public/bookings/${encodeURIComponent(token)}/slots`, {
      unauth: true,
    });
    assert.equal(slotsRes.status, 200, JSON.stringify(slotsRes.json));
    assert.ok(slotsRes.json.slots.length >= 2, 'Expected at least 2 available booking slots');
    const slotList = slotsRes.json.slots;
    const targetSlot =
      slotList.find((s) =>
        slotList.some((next) => Date.parse(next.start_at) === Date.parse(s.start_at) + 60 * 60_000),
      ) ?? slotList[0];

    // 1. Concurrent overlapping slot booking race (4 simultaneous requests) -> EXACTLY ONE 201 and THREE 409 BOOKING_SLOT_UNAVAILABLE
    const mailBefore = liveMail.sent.length;
    const racers = [
      { name: 'Guest Alpha', email: 'alpha-racer@bookrace.example', company: 'Alpha Race Co', start: targetSlot.start_at },
      { name: 'Guest Beta', email: 'beta-racer@bookrace.example', company: 'Beta Race Co', start: targetSlot.start_at },
      { name: 'Guest Gamma', email: 'gamma-racer@bookrace.example', company: 'Gamma Race Co', start: targetSlot.start_at },
      { name: 'Guest Delta', email: 'delta-racer@bookrace.example', company: 'Delta Race Co', start: new Date(Date.parse(targetSlot.start_at) + 15 * 60_000).toISOString() },
    ];
    const raceResults = await Promise.all(
      racers.map((r) =>
        callApp(liveApp, 'POST', `/v1/public/bookings/${encodeURIComponent(token)}`, {
          unauth: true,
          body: {
            guest_name: r.name,
            guest_email: r.email,
            company_name: r.company,
            slot_start_at: r.start,
            duration_minutes: 30,
            timezone: 'America/New_York',
          },
        }),
      ),
    );

    const statuses = raceResults.map((r) => r.status).sort((a, b) => a - b);
    assert.deepEqual(
      statuses,
      [201, 409, 409, 409],
      `Expected [201, 409, 409, 409], got ${JSON.stringify(raceResults.map((r) => ({ status: r.status, body: r.json })))}`,
    );

    const winner = raceResults.find((r) => r.status === 201);
    const losers = raceResults.filter((r) => r.status === 409);
    for (const loser of losers) {
      assert.equal(loser.json.error.code, 'BOOKING_SLOT_UNAVAILABLE');
    }
    assert.equal(liveMail.sent.length, mailBefore + 1, 'Only winning booking may send confirmation email');

    const bookingsRes = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT id, guest_email_norm, status FROM public.crm_bookings WHERE host_owner_id = 'host_alice' AND status = 'confirmed'`,
    );
    assert.equal(bookingsRes.rows.length, 1);

    // Rolled-back 409 losers must not leave orphaned crm_people rows
    const winnerEmail = bookingsRes.rows[0].guest_email_norm;
    const loserEmails = racers.map((r) => r.email).filter((e) => e !== winnerEmail);
    const loserPersons = await withOrgReadQuery(
      appPool,
      ORG,
      `SELECT primary_email_norm FROM public.crm_people WHERE primary_email_norm = ANY($1::text[])`,
      [loserEmails],
    );
    assert.equal(
      loserPersons.rows.length,
      0,
      `409 losers must not leave orphaned person rows: ${JSON.stringify(loserPersons.rows)}`,
    );
    assert.equal(winner.json.booking.status, 'confirmed');

    // 2. Partial overlap (+15m into the 30m booking) after commit is also rejected by GiST exclusion constraint with 409
    const partialOverlapStart = new Date(Date.parse(targetSlot.start_at) + 15 * 60_000).toISOString();
    const partialRes = await callApp(liveApp, 'POST', `/v1/public/bookings/${encodeURIComponent(token)}`, {
      unauth: true,
      body: {
        guest_name: 'Overlap Guest',
        guest_email: 'overlap@bookrace.example',
        slot_start_at: partialOverlapStart,
        duration_minutes: 30,
        timezone: 'America/New_York',
      },
    });
    assert.equal(partialRes.status, 409, JSON.stringify(partialRes.json));
    assert.equal(partialRes.json.error.code, 'BOOKING_SLOT_UNAVAILABLE');

    // 3. Adjacent non-overlapping slot ([t+30m, t+60m)) succeeds (range is half-open '[)')
    const winningEndIso = String(winner.json.booking.slot_end_at);
    const adjacentRes = await callApp(liveApp, 'POST', `/v1/public/bookings/${encodeURIComponent(token)}`, {
      unauth: true,
      body: {
        guest_name: 'Adjacent Guest',
        guest_email: 'adjacent@bookrace.example',
        slot_start_at: winningEndIso,
        duration_minutes: 30,
        timezone: 'America/New_York',
      },
    });
    assert.equal(adjacentRes.status, 201, JSON.stringify(adjacentRes.json));

    // 4. Past slot rejected with 422 BOOKING_SLOT_IN_PAST; off-hours slot rejected with 409 BOOKING_SLOT_UNAVAILABLE
    const pastRes = await callApp(liveApp, 'POST', `/v1/public/bookings/${encodeURIComponent(token)}`, {
      unauth: true,
      body: {
        guest_name: 'Past Guest',
        guest_email: 'past@bookrace.example',
        slot_start_at: new Date(Date.now() - 3_600_000).toISOString(),
        duration_minutes: 30,
      },
    });
    assert.equal(pastRes.status, 422);
    assert.equal(pastRes.json.error.code, 'BOOKING_SLOT_IN_PAST');

    // 03:00 AM New York on a future weekday is always outside default 09:00-17:00 working hours
    const offHoursDate = new Date(Date.parse(targetSlot.start_at));
    offHoursDate.setUTCHours(8, 0, 0, 0);
    if (offHoursDate.getTime() <= Date.now()) {
      offHoursDate.setUTCDate(offHoursDate.getUTCDate() + 7);
    }
    const offHoursRes = await callApp(liveApp, 'POST', `/v1/public/bookings/${encodeURIComponent(token)}`, {
      unauth: true,
      body: {
        guest_name: 'Off Hours Guest',
        guest_email: 'offhours@bookrace.example',
        slot_start_at: offHoursDate.toISOString(),
        duration_minutes: 30,
      },
    });
    assert.equal(offHoursRes.status, 409);
    assert.equal(offHoursRes.json.error.code, 'BOOKING_SLOT_UNAVAILABLE');

    // 5. Custom 45-minute booking link honors omitted duration_minutes and rejects mismatched duration_minutes
    const book45Tok = await callApp(liveApp, 'POST', '/v1/portals/tokens', {
      body: {
        kind: 'booking_link',
        slug: 'host_bob_45m',
        config: { host_owner_id: 'host_bob', duration_minutes: 45 },
      },
    });
    assert.equal(book45Tok.status, 201);
    const mismatchRes = await callApp(liveApp, 'POST', `/v1/public/bookings/${encodeURIComponent(book45Tok.json.token)}`, {
      unauth: true,
      body: {
        guest_name: 'Wrong Duration Guest',
        guest_email: 'wrongdur@bookrace.example',
        slot_start_at: targetSlot.start_at,
        duration_minutes: 30,
      },
    });
    assert.equal(mismatchRes.status, 422);
    assert.equal(mismatchRes.json.error.code, 'INVALID_BOOKING_DURATION');

    const default45Res = await callApp(liveApp, 'POST', `/v1/public/bookings/${encodeURIComponent(book45Tok.json.token)}`, {
      unauth: true,
      body: {
        guest_name: 'Default 45m Guest',
        guest_email: 'default45@bookrace.example',
        slot_start_at: targetSlot.start_at,
      },
    });
    assert.equal(default45Res.status, 201, JSON.stringify(default45Res.json));
    const durMs =
      Date.parse(default45Res.json.booking.slot_end_at) - Date.parse(default45Res.json.booking.slot_start_at);
    assert.equal(durMs, 45 * 60_000);
  });
});
