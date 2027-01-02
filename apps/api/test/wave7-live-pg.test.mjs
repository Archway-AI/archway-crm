import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  withOrgWriteQuery,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Wave 7 Live Postgres 18 FORCE RLS E2E: State-of-the-Art Enterprise & Agent-First CRM', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let app;
  const events = new FixtureEvents();
  const receivedWebhooks = [];
  let failNextWebhook = false;

  const ORG_A = 'org_wave7_alpha';
  const ORG_B = 'org_wave7_beta';
  const TOKEN = 'wave7_live_token';

  const authHeaders = (orgId = ORG_A, bearer = TOKEN) => ({
    authorization: `Bearer ${bearer}`,
    'x-archway-org-id': orgId,
    'content-type': 'application/json',
  });

  before(async () => {
    adminPool = createCrmPool(ADMIN_URL);
    await applyCrmMigrations(adminPool, {
      appRole: 'crm_app',
      appPassword: 'crm_app_wave7_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave7_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      events,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'replies.archwayai.com',
      replySigningSecret: 'wave7_secret_minimum_32_bytes_value',
      portalsBaseUrl: 'https://portals.crm.archwayai.com',
      vaultMasterKey: 'wave7_vault_master_key_32_bytes_minimum',
      oauthProviders: {
        google: {
          provider: 'google',
          clientId: 'test-google-client-id',
          clientSecret: 'test-google-client-secret',
          redirectUri: 'https://api.crm.archwayai.com/v1/oauth/google/callback',
        },
      },
      oauthFetch: async (url) => {
        const u = String(url);
        if (u.includes('oauth2.googleapis.com/token')) {
          return new Response(
            JSON.stringify({
              access_token: 'ya29.wave7_live_token',
              refresh_token: '1//wave7_refresh_token',
              expires_in: 3600,
              scope: 'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.events',
              token_type: 'Bearer',
            }),
            { status: 200 },
          );
        }
        if (u.includes('userinfo')) {
          return new Response(JSON.stringify({ email: 'elena@archwayai.com' }), { status: 200 });
        }
        if (u.includes('oauth2.googleapis.com/revoke')) {
          return new Response('', { status: 200 });
        }
        if (u.includes('calendar/v3/freeBusy')) {
          return new Response(
            JSON.stringify({
              calendars: {
                'elena@archwayai.com': {
                  busy: [{ start: '2026-12-25T15:00:00Z', end: '2026-12-25T16:00:00Z' }],
                },
              },
            }),
            { status: 200 },
          );
        }
        if (u.includes('calendar/v3/calendars/') && u.includes('/events')) {
          return new Response(
            JSON.stringify({
              id: 'gevt_wave7_1',
              htmlLink: 'https://calendar.google.com/event?eid=wave7',
              hangoutLink: 'https://meet.google.com/w7a-bcde-fgh',
            }),
            { status: 200 },
          );
        }
        return new Response('not mocked', { status: 404 });
      },
      webhookFetch: async (url, init) => {
        if (failNextWebhook) {
          failNextWebhook = false;
          return new Response('upstream error', { status: 503 });
        }
        receivedWebhooks.push({
          url: String(url),
          headers: Object.fromEntries(new Headers(init?.headers).entries()),
          body: JSON.parse(String(init?.body ?? '{}')),
        });
        return new Response(JSON.stringify({ received: true }), { status: 200 });
      },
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
    try {
      await events.settleHooks();
    } finally {
      await Promise.all([appPool?.end(), adminPool?.end()]);
    }
  });

  it('exercises all Wave 7 capabilities under strict Postgres 18 FORCE RLS tenant isolation', async () => {
    // 1. OpenAPI 3.1 discovery (public)
    const oaRes = await app.fetch(new Request('http://local/v1/openapi.json'));
    assert.equal(oaRes.status, 200);
    const oa = await oaRes.json();
    assert.equal(oa.openapi, '3.1.0');
    assert.ok(oa.paths['/v1/webhooks']);
    assert.ok(oa.paths['/v1/forecast']);

    // 2. Outbound Webhooks + SSRF block + signed delivery + DLQ replay + tenant isolation
    const ssrfRes = await app.fetch(
      new Request('http://local/v1/webhooks', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ name: 'Bad Local', target_url: 'https://169.254.169.254/latest', event_types: ['*'] }),
      }),
    );
    assert.equal(ssrfRes.status, 422);

    const whCreate = await app
      .fetch(
        new Request('http://local/v1/webhooks', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            name: 'Org A Deal Hook',
            target_url: 'https://hooks.partner-a.example/crm',
            event_types: ['crm_*'],
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(whCreate.ok, true);
    assert.ok(whCreate.signing_secret.startsWith('whsec_'));

    // Org B cannot see Org A's webhooks (FORCE RLS!)
    const whOrgB = await app
      .fetch(new Request('http://local/v1/webhooks', { headers: authHeaders(ORG_B) }))
      .then((r) => r.json());
    assert.equal(whOrgB.subscriptions.length, 0);

    // 3. First-Class Agent Principals, Shadow Mode Guard & 1-Click Kill Switch
    const shadowAgent = await app
      .fetch(
        new Request('http://local/v1/agents/principals', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            slug: 'sdr-shadow',
            display_name: 'Shadow SDR',
            autonomy_rung: 'shadow_mode',
            allowed_tools: ['crm_get_forecast', 'crm_create_task'],
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(shadowAgent.ok, true);
    assert.ok(shadowAgent.api_key.startsWith(`acrm_ag.${ORG_A}.`));

    // Shadow agent can read forecast via MCP but is blocked from mutating tool
    const mcpForecast = await app
      .fetch(
        new Request('http://local/v1/mcp', {
          method: 'POST',
          headers: { authorization: `Bearer ${shadowAgent.api_key}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'crm_get_forecast', arguments: {} },
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(Boolean(mcpForecast.result.isError), false);

    const mcpBlockedWrite = await app
      .fetch(
        new Request('http://local/v1/mcp', {
          method: 'POST',
          headers: { authorization: `Bearer ${shadowAgent.api_key}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'crm_create_task', arguments: { title: 'Should fail in shadow mode' } },
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(mcpBlockedWrite.result.isError, true);
    assert.ok(mcpBlockedWrite.result.content[0].text.includes('SHADOW_MODE_ONLY'));

    // Shadow agent is ALSO blocked on REST mutation and governance admin endpoints!
    const restBlockedWrite = await app.fetch(
      new Request('http://local/v1/tasks', {
        method: 'POST',
        headers: { authorization: `Bearer ${shadowAgent.api_key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Should fail on REST too' }),
      }),
    );
    assert.equal(restBlockedWrite.status, 403);
    const restBlockedAdmin = await app.fetch(
      new Request('http://local/v1/webhooks', {
        headers: { authorization: `Bearer ${shadowAgent.api_key}` },
      }),
    );
    assert.equal(restBlockedAdmin.status, 403);

    // Activate 1-click kill switch -> immediate 403 AGENT_KILLED!
    const killRes = await app
      .fetch(
        new Request('http://local/v1/agents/kill-switch', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ reason: 'E2E kill switch test' }),
        }),
      )
      .then((r) => r.json());
    assert.equal(killRes.killed_count, 1);

    const afterKill = await app.fetch(
      new Request('http://local/v1/forecast', {
        headers: { authorization: `Bearer ${shadowAgent.api_key}` },
      }),
    );
    assert.equal(afterKill.status, 403);
    const killErr = await afterKill.json();
    assert.equal(killErr.error.code, 'AGENT_KILLED');

    // 4. CPQ Product Catalog, Price Books, Multi-Currency FX & Forecasting + Quotas + Attribution
    await app.fetch(
      new Request('http://local/v1/fx-rates', {
        method: 'PUT',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ from_currency: 'EUR', to_currency: 'USD', rate_micros: 1_100_000 }),
      }),
    );
    await app.fetch(
      new Request('http://local/v1/products', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          sku: 'SKU-PALLET-EU',
          name: 'European Roast Pallet',
          default_unit_price_cents: 100_000,
          currency: 'EUR',
          volume_tiers: [{ min_qty: 10, discount_bps: 1000 }],
        }),
      }),
    );
    const preview = await app
      .fetch(
        new Request('http://local/v1/quotes/price-preview', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            target_currency: 'USD',
            items: [{ sku: 'SKU-PALLET-EU', quantity: 10 }],
          }),
        }),
      )
      .then((r) => r.json());
    // 10 * EUR 1,000 * 1.10 = $11,000, minus 10% volume tier = $9,900 (990,000 cents)
    assert.equal(preview.pricing.total_cents, 990_000);

    // Seed company, person, deal, quota, attribution touch, document, memory, enrichment
    const comp = await app
      .fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ name: 'Nordic Coffee Roasters', domain_norm: 'nordiccoffee.example' }),
        }),
      )
      .then((r) => r.json());
    const deal = await app
      .fetch(
        new Request('http://local/v1/objects/deal/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Nordic Q4 Rollout',
            company_id: comp.record.id,
            pipeline_slug: 'wholesale',
            stage_slug: 'proposal',
            amount_cents: 5_000_000,
            currency: 'USD',
            probability_bps: 8000,
            owner_id: 'rep_elena',
          }),
        }),
      )
      .then((r) => r.json());

    const now = new Date();
    const currentQuarter = `${now.getUTCFullYear()}-Q${Math.floor(now.getUTCMonth() / 3) + 1}`;
    await app.fetch(
      new Request('http://local/v1/forecast/quotas', {
        method: 'PUT',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          fiscal_quarter: currentQuarter,
          owner_id: 'rep_elena',
          quota_cents: 10_000_000,
          currency: 'USD',
        }),
      }),
    );
    await app.fetch(
      new Request(`http://local/v1/deals/${deal.record.id}/attribution`, {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ channel: 'organic_search', campaign_slug: 'wholesale-q4', weight_bps: 5000 }),
      }),
    );

    const forecastRes = await app
      .fetch(new Request(`http://local/v1/forecast?quarter=${currentQuarter}&currency=USD`, { headers: authHeaders(ORG_A) }))
      .then((r) => r.json());
    assert.equal(forecastRes.forecast.totals.quota_cents, 10_000_000);
    assert.ok(forecastRes.forecast.totals.commit_cents >= 5_000_000);

    // Forecast ?pipeline=<slug> filters crm_deals to that pipeline and rejects invalid slugs
    const partnerPipRes = await app
      .fetch(
        new Request('http://local/v1/pipelines', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            slug: 'partner_channel',
            name: 'Partner Channel',
            stages: [
              { slug: 'proposal', name: 'Proposal', stage_category: 'open', probability_bps: 7000 },
              { slug: 'closed_won', name: 'Closed Won', stage_category: 'won', probability_bps: 10000 },
              { slug: 'closed_lost', name: 'Closed Lost', stage_category: 'lost', probability_bps: 0 },
            ],
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(partnerPipRes.ok, true);

    const secondDeal = await app
      .fetch(
        new Request('http://local/v1/objects/deal/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Partner Channel Deal',
            company_id: comp.record.id,
            pipeline_slug: 'partner_channel',
            stage_slug: 'proposal',
            amount_cents: 2_500_000,
            currency: 'USD',
            probability_bps: 8000,
            owner_id: 'rep_elena',
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(secondDeal.ok, true);

    const allPipelinesForecast = await app
      .fetch(new Request(`http://local/v1/forecast?quarter=${currentQuarter}&currency=USD`, { headers: authHeaders(ORG_A) }))
      .then((r) => r.json());
    const wholesaleOnlyForecast = await app
      .fetch(
        new Request(`http://local/v1/forecast?quarter=${currentQuarter}&currency=USD&pipeline=wholesale`, {
          headers: authHeaders(ORG_A),
        }),
      )
      .then((r) => r.json());
    const partnerOnlyForecast = await app
      .fetch(
        new Request(`http://local/v1/forecast?quarter=${currentQuarter}&currency=USD&pipeline=partner_channel`, {
          headers: authHeaders(ORG_A),
        }),
      )
      .then((r) => r.json());
    assert.equal(wholesaleOnlyForecast.forecast.pipeline_slug, 'wholesale');
    assert.equal(partnerOnlyForecast.forecast.pipeline_slug, 'partner_channel');
    assert.equal(wholesaleOnlyForecast.forecast.totals.commit_cents, 5_000_000);
    assert.equal(partnerOnlyForecast.forecast.totals.commit_cents, 2_500_000);
    assert.equal(allPipelinesForecast.forecast.totals.commit_cents, 7_500_000);

    const invalidPipelineForecast = await app.fetch(
      new Request(`http://local/v1/forecast?quarter=${currentQuarter}&pipeline=BAD!!PIPELINE`, {
        headers: authHeaders(ORG_A),
      }),
    );
    assert.ok(invalidPipelineForecast.status === 400 || invalidPipelineForecast.status === 422);

    const attrRes = await app
      .fetch(new Request('http://local/v1/analytics/attribution', { headers: authHeaders(ORG_A) }))
      .then((r) => r.json());
    assert.equal(attrRes.attribution.by_channel[0].channel, 'organic_search');

    // 5. Deal Document Vault + Quote Room Checkout + Playbook Trigger
    const docRes = await app
      .fetch(
        new Request(`http://local/v1/objects/deal/records/${deal.record.id}/documents`, {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Archway W-9 2026',
            doc_kind: 'w9',
            storage_ref: 'r2://crm-docs/w9-2026.pdf',
            share_with_buyer_portal: true,
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(docRes.document.share_with_buyer_portal, true);

    const quote = await app
      .fetch(
        new Request(`http://local/v1/deals/${deal.record.id}/quotes`, {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Nordic Q4 Quote v1',
            currency: 'USD',
            line_items: [{ name: 'Wholesale Pallet', quantity: 10, unit_price_cents: 500_000 }],
          }),
        }),
      )
      .then((r) => r.json());
    const qPortal = await app
      .fetch(
        new Request('http://local/v1/portals/tokens', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            kind: 'quote_room',
            target_object_slug: 'quote',
            target_record_id: quote.quote.id,
          }),
        }),
      )
      .then((r) => r.json());

    const room = await app
      .fetch(new Request(`http://local/v1/public/quotes/${qPortal.token}`))
      .then((r) => r.json());
    assert.equal(room.documents.length, 1);
    assert.equal(room.documents[0].title, 'Archway W-9 2026');

    await withOrgWriteQuery(appPool, ORG_A, `UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1`, [quote.quote.id]);
    await app.fetch(
      new Request(`http://local/v1/public/quotes/${qPortal.token}/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ signer_name: 'Soren Lind', signer_email: 'soren@nordiccoffee.example' }),
      }),
    );
    const checkout = await app
      .fetch(
        new Request(`http://local/v1/public/quotes/${qPortal.token}/checkout`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ payer_email: 'ap@nordiccoffee.example', payment_method: 'ach' }),
        }),
      )
      .then((r) => r.json());
    assert.equal(checkout.paymentStatus, 'pending');
    assert.equal(checkout.alreadyProcessed, false);

    // Duplicate replay is strictly idempotent
    const checkoutReplay = await app
      .fetch(
        new Request(`http://local/v1/public/quotes/${qPortal.token}/checkout`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ payer_email: 'ap@nordiccoffee.example', payment_method: 'ach' }),
        }),
      )
      .then((r) => r.json());
    assert.equal(checkoutReplay.alreadyProcessed, true);
    assert.equal(checkoutReplay.paymentReference, checkout.paymentReference);

    // Verified server-side Commerce/Stripe payment settlement webhook:
    // 1. Tampered signature fails closed (401)
    const settlePayload = JSON.stringify({
      org_id: ORG_A,
      quote_id: quote.quote.id,
      event_type: 'payment_succeeded',
      provider: 'archway_commerce',
      payment_reference: 'ch_live_987654',
      amount_cents: Number(quote.quote.total_cents),
      currency: 'USD',
      receipt_url: 'https://commerce.archwayai.com/receipts/ch_live_987654',
    });
    const badSigRes = await app.fetch(
      new Request('http://local/v1/commerce/payments/webhook', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-archway-signature': 't=1700000000,v1=' + '0'.repeat(64) },
        body: settlePayload,
      }),
    );
    assert.equal(badSigRes.status, 401);

    // 2. Valid HMAC-SHA256 settlement transitions quote pending -> paid and fires crm_quote_paid once
    const nowSec = Math.floor(Date.now() / 1000);
    const validSig = createHmac('sha256', 'wave7_secret_minimum_32_bytes_value')
      .update(`${nowSec}.${settlePayload}`)
      .digest('hex');
    const settleRes = await app
      .fetch(
        new Request('http://local/v1/commerce/payments/webhook', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-archway-signature': `t=${nowSec},v1=${validSig}` },
          body: settlePayload,
        }),
      )
      .then((r) => r.json());
    assert.equal(settleRes.ok, true);
    assert.equal(settleRes.paymentStatus, 'paid');
    assert.equal(settleRes.alreadySettled, false);

    // 3. Replaying the same signed settlement webhook is strictly idempotent
    const settleReplay = await app
      .fetch(
        new Request('http://local/v1/commerce/payments/webhook', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-archway-signature': `t=${nowSec},v1=${validSig}` },
          body: settlePayload,
        }),
      )
      .then((r) => r.json());
    assert.equal(settleReplay.ok, true);
    assert.equal(settleReplay.alreadySettled, true);

    // 6. Calendar Free-Busy Slots + Record 360 Email Composer + Enrichment + Memory Hybrid Search
    await app.fetch(
      new Request('http://local/v1/calendars', {
        method: 'PUT',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          provider: 'local',
          calendar_email: 'elena@archwayai.com',
          timezone: 'America/New_York',
        }),
      }),
    );
    const bookPortal = await app
      .fetch(
        new Request('http://local/v1/portals/tokens', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ kind: 'booking_link', slug: 'elena_30m' }),
        }),
      )
      .then((r) => r.json());
    assert.equal(bookPortal.ok, true);
    const slotsRes = await app
      .fetch(new Request(`http://local/v1/public/bookings/${bookPortal.token}/slots`))
      .then((r) => r.json());
    assert.equal(slotsRes.ok, true);
    assert.ok(Array.isArray(slotsRes.slots) && slotsRes.slots.length > 0);

    const emailRes = await app
      .fetch(
        new Request(`http://local/v1/objects/deal/records/${deal.record.id}/compose-email`, {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            to_email: 'soren@nordiccoffee.example',
            subject: 'Welcome to Archway Wholesale',
            text: 'Thanks for completing your ACH deposit.',
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(emailRes.ok, true);
    assert.equal(emailRes.activity.kind, 'email');

    const enrichRes = await app
      .fetch(
        new Request(`http://local/v1/objects/company/records/${comp.record.id}/enrich`, {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ apply_fields: true }),
        }),
      )
      .then((r) => r.json());
    assert.equal(enrichRes.enrichment.firmographics.industry, 'Food & Beverage');

    // Memory is indexed & searchable via Hybrid RRF Search (and isolated from Org B!)
    const memSearchA = await app
      .fetch(
        new Request('http://local/v1/search/hybrid', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ query: 'Nordic Food Beverage', object_slugs: ['memory', 'company'] }),
        }),
      )
      .then((r) => r.json());
    assert.ok(memSearchA.hits.some((h) => h.object_slug === 'memory'));

    const memSearchB = await app
      .fetch(
        new Request('http://local/v1/search/hybrid', {
          method: 'POST',
          headers: authHeaders(ORG_B),
          body: JSON.stringify({ query: 'Nordic Food Beverage', object_slugs: ['memory', 'company'] }),
        }),
      )
      .then((r) => r.json());
    assert.equal(memSearchB.hits.length, 0);

    // 7. AI Shadow-Eval Harness
    const evalRes = await app
      .fetch(
        new Request('http://local/v1/agents/eval', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ mode: 'deterministic' }),
        }),
      )
      .then((r) => r.json());
    assert.equal(evalRes.report.overall_passed, true);
    assert.equal(evalRes.report.deterministic.optout_safety_bps, 10000);

    await events.settleHooks();
    const pbRes = await app
      .fetch(new Request('http://local/v1/playbooks', { headers: authHeaders(ORG_A) }))
      .then((r) => r.json());
    assert.ok(pbRes.runs.some((r) => r.playbook_slug === 'deal_won_provision'));
    assert.ok(receivedWebhooks.length > 0);
    assert.ok(receivedWebhooks[0].headers['x-archway-signature'].startsWith('t='));

    // Verify failed webhook records retrying delivery and replays cleanly
    failNextWebhook = true;
    await app.fetch(
      new Request('http://local/v1/tasks', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ title: 'Trigger retry webhook delivery' }),
      }),
    );
    await events.settleHooks();
    const dlvRes = await app
      .fetch(new Request('http://local/v1/webhooks/deliveries?status=retrying', { headers: authHeaders(ORG_A) }))
      .then((r) => r.json());
    assert.ok(dlvRes.deliveries.length >= 1);
    const replayed = await app
      .fetch(
        new Request(`http://local/v1/webhooks/deliveries/${dlvRes.deliveries[0].id}/replay`, {
          method: 'POST',
          headers: authHeaders(ORG_A),
        }),
      )
      .then((r) => r.json());
    assert.equal(replayed.delivery.status, 'delivered');

    // 8. Multi-agent record lease mutual exclusion, cross-org FORCE RLS isolation, and handoff log
    const leaseClaimA = await app.fetch(
      new Request('http://local/v1/agents/leases', {
        method: 'POST',
        headers: { ...authHeaders(ORG_A), 'x-archway-actor-id': 'hermes-sdr' },
        body: JSON.stringify({
          object_slug: 'deal',
          record_id: deal.record.id,
          purpose: 'quote_revision',
          ttl_seconds: 300,
        }),
      }),
    );
    assert.equal(leaseClaimA.status, 201);
    const leaseJsonA = await leaseClaimA.json();
    assert.ok(leaseJsonA.lease.lease_token.startsWith('acl_'));

    // Concurrent bot in same org gets 409 RECORD_LEASE_HELD with remediation hint
    const leaseConflict = await app.fetch(
      new Request('http://local/v1/agents/leases', {
        method: 'POST',
        headers: { ...authHeaders(ORG_A), 'x-archway-actor-id': 'grok-bot' },
        body: JSON.stringify({
          object_slug: 'deal',
          record_id: deal.record.id,
          purpose: 'competing_edit',
        }),
      }),
    );
    assert.equal(leaseConflict.status, 409);
    const conflictBody = await leaseConflict.json();
    assert.equal(conflictBody.error.code, 'RECORD_LEASE_HELD');
    assert.equal(conflictBody.error.details.holder_agent_slug, 'hermes-sdr');
    assert.equal(conflictBody.error.remediation.action, 'wait_or_handoff');

    // ORG_B sees zero ORG_A leases under FORCE RLS
    const leasesOrgB = await app
      .fetch(new Request('http://local/v1/agents/leases', { headers: authHeaders(ORG_B) }))
      .then((r) => r.json());
    assert.equal(leasesOrgB.leases.length, 0);

    // Log handoff trace from hermes-sdr to eve and release lease
    const handoffPost = await app.fetch(
      new Request('http://local/v1/agents/runs', {
        method: 'POST',
        headers: { ...authHeaders(ORG_A), 'x-archway-actor-id': 'hermes-sdr' },
        body: JSON.stringify({
          run_kind: 'handoff',
          object_slug: 'deal',
          record_id: deal.record.id,
          handoff_to_agent: 'eve',
          summary: 'Verified buyer Net-30 terms and attached W-9; ready for quote approval.',
        }),
      }),
    );
    assert.equal(handoffPost.status, 201);

    const eveRuns = await app
      .fetch(new Request('http://local/v1/agents/runs?handoff_to_agent=eve', { headers: authHeaders(ORG_A) }))
      .then((r) => r.json());
    assert.equal(eveRuns.runs.length, 1);
    assert.equal(eveRuns.runs[0].agent_slug, 'hermes-sdr');

    const releaseRes = await app.fetch(
      new Request('http://local/v1/agents/leases/release', {
        method: 'POST',
        headers: { ...authHeaders(ORG_A), 'x-archway-actor-id': 'hermes-sdr' },
        body: JSON.stringify({
          object_slug: 'deal',
          record_id: deal.record.id,
          lease_token: leaseJsonA.lease.lease_token,
        }),
      }),
    );
    assert.equal(releaseRes.status, 200);
    const releasedJson = await releaseRes.json();
    assert.equal(releasedJson.released, true);

    // 9. v1.1.0 Sealed OAuth 2.0 PKCE Connect -> Auto Mailbox + Calendar -> Live Free-Busy -> Revoke + RLS Isolation
    assert.ok(bookPortal.portal_url.startsWith('https://portals.crm.archwayai.com/book/'));

    const oauthStartRes = await app.fetch(
      new Request('http://local/v1/oauth/google/start', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ scope_preset: 'mail_and_calendar', return_to: '/governance' }),
      }),
    );
    assert.equal(oauthStartRes.status, 200);
    const oauthStart = await oauthStartRes.json();
    assert.equal(oauthStart.ok, true);
    assert.ok(oauthStart.authorize_url.includes('accounts.google.com'));
    assert.ok(oauthStart.state.startsWith('st1.'));

    // Complete OAuth callback (no Bearer header — verified solely via HMAC state + single-use PKCE row under FORCE RLS)
    const cbRes = await app.fetch(
      new Request(
        `http://local/v1/oauth/google/callback?code=auth_code_123&state=${encodeURIComponent(oauthStart.state)}&format=json`,
      ),
    );
    assert.equal(cbRes.status, 200);
    const cbJson = await cbRes.json();
    assert.equal(cbJson.ok, true);
    assert.equal(cbJson.accountEmail, 'elena@archwayai.com');
    assert.equal(cbJson.bindingRef, 'vault:google/elena_archwayai.com');
    assert.ok(cbJson.mailboxId);
    assert.ok(cbJson.calendarId);

    // Replay of consumed OAuth state fails closed
    const cbReplay = await app.fetch(
      new Request(
        `http://local/v1/oauth/google/callback?code=auth_code_123&state=${encodeURIComponent(oauthStart.state)}&format=json`,
      ),
    );
    assert.equal(cbReplay.status, 400);

    // Integrations status reflects active sealed binding for ORG_A and ZERO for ORG_B
    const intA = await app
      .fetch(new Request('http://local/v1/integrations/status', { headers: authHeaders(ORG_A) }))
      .then((r) => r.json());
    assert.equal(intA.oauth.vault_configured, true);
    assert.equal(intA.bindings.length, 1);
    assert.equal(intA.bindings[0].sealed_ciphertext, undefined);

    const intB = await app
      .fetch(new Request('http://local/v1/integrations/status', { headers: authHeaders(ORG_B) }))
      .then((r) => r.json());
    assert.equal(intB.bindings.length, 0);

    // Public booking slots now merge live Google Calendar Free-Busy via sealed OAuth token
    const liveSlots = await app
      .fetch(new Request(`http://local/v1/public/bookings/${bookPortal.token}/slots`))
      .then((r) => r.json());
    assert.equal(liveSlots.ok, true);
    assert.equal(liveSlots.external_calendar_synced, true);
    assert.equal(liveSlots.external_calendar_provider, 'google_calendar');

    // Public booking creation automatically creates a Google Calendar event + Meet link
    const bookCreate = await app
      .fetch(
        new Request(`http://local/v1/public/bookings/${bookPortal.token}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            guest_name: 'Maya Chen',
            guest_email: 'maya@northstar.io',
            company_name: 'Northstar Roasters',
            slot_start_at: liveSlots.slots[0].start_at,
            duration_minutes: 30,
            timezone: 'America/New_York',
          }),
        }),
      )
      .then((r) => r.json());
    assert.equal(bookCreate.ok, true);
    assert.equal(bookCreate.calendar_event.meetingLink, 'https://meet.google.com/w7a-bcde-fgh');
    await events.settleHooks();
    assert.ok(receivedWebhooks.some(({ body }) => body.event_name === 'crm_booking_created'));

    // MCP reports all 45 tools including crm_list_integrations, crm_sync_mailbox, views, duplicates, inbox, templates, and revenue reports
    const mcpList = await app
      .fetch(
        new Request('http://local/v1/mcp', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ jsonrpc: '2.0', id: 40, method: 'tools/list' }),
        }),
      )
      .then((r) => r.json());
    assert.equal(mcpList.result.tools.length, 104);

    // Revoking sealed OAuth binding wipes ciphertext and pauses linked mailbox & calendar
    const revokeRes = await app.fetch(
      new Request('http://local/v1/oauth/bindings/revoke', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ binding_ref: cbJson.bindingRef }),
      }),
    );
    assert.equal(revokeRes.status, 200);
    const revokeJson = await revokeRes.json();
    assert.equal(revokeJson.revoked, true);
    assert.ok(revokeJson.pausedMailboxes >= 1);
    assert.ok(revokeJson.pausedCalendars >= 1);
  });
});
