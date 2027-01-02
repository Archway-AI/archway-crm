import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  createCrmPool,
  CrmRepository,
  withOrgTx,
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

function signRs256Jwt(header, payload, privateKey) {
  const enc = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const h = enc(header);
  const p = enc(payload);
  const s = createSign('RSA-SHA256');
  s.update(`${h}.${p}`);
  s.end();
  return `${h}.${p}.${s.sign(privateKey).toString('base64url')}`;
}

test('Phase 2 Live Postgres 18 FORCE RLS E2E: Lane 1 Mailboxes, Privacy Tiers, Caps, Signed Portals, Estate Mesh, Semantic Rollups & Console JWKS Auth', async (t) => {
  if (!ADMIN_URL) {
    if (REQUIRE_PG) assert.fail('CRM_TEST_DATABASE_URL must be set when CRM_REQUIRE_PG=1');
    t.skip('CRM_TEST_DATABASE_URL not set; skipping live Postgres 18 Phase 2 E2E');
    return;
  }

  const adminPool = createCrmPool(ADMIN_URL);
  await applyCrmMigrations(adminPool, { appRole: 'crm_app', appPassword: APP_PW });
  await adminPool.end();

  const appPool = createCrmPool(makeAppUrl(ADMIN_URL));
  const roleInfo = await assertNonPrivilegedRuntimeRole(appPool);
  assert.equal(roleInfo.role, 'crm_app');

  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const consoleJwk = { ...publicKey.export({ format: 'jwk' }), kid: 'p2-kid', use: 'sig', alg: 'RS256' };

  const mail = new SandboxMailTransport();
  const events = new ConnectionsEventEmitter();
  const webhookCalls = [];
  const { app } = createCrmApp({
    repo: new CrmRepository(appPool),
    mail,
    mailFrom: 'quotes@crm.archway.local',
    replyToDomain: 'inbound.archway.example',
    replySigningSecret: 'p2_reply_secret_2026',
    portalSigningSecret: 'p2_portal_secret_2026',
    connectBrokerUrl: 'https://connect.phase2.fixture.invalid',
    oauthFetch: async (url) => {
      const u = String(url);
      if (u.includes('/v1/bindings/')) {
        return new Response(JSON.stringify({ access_token: 'tok_p2_gmail_fixture' }), { status: 200 });
      }
      if (u.includes('/users/me/messages/send')) {
        return new Response(JSON.stringify({ id: 'gm_p2_sent_1', threadId: 'thr_p2_1' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
    webhookFetch: async (url, init) => {
      webhookCalls.push({ url: String(url), body: String(init?.body ?? '') });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
    events,
    auth: {
      standaloneToken: 'phase2_token',
      allowStandaloneFallback: true,
      defaultOrgId: 'org_p2_a',
      consoleAuth: {
        issuerUrl: 'https://console.archwayai.com',
        resourceUri: 'https://api.crm.archwayai.com',
        jwks: { keys: [consoleJwk] },
        allowedClientIds: ['crm-studio'],
      },
    },
  });

  const api = async (
    method,
    path,
    body,
    { orgId = 'org_p2_a', token = 'phase2_token', unauth = false, headers: extraHeaders = {} } = {},
  ) => {
    const headers = { ...extraHeaders };
    if (!unauth) {
      headers.authorization = `Bearer ${token}`;
      headers['x-archway-org-id'] = orgId;
      headers['x-archway-actor-id'] = 'alice';
      headers['x-archway-role'] = 'admin';
    }
    if (body) headers['content-type'] = 'application/json';
    const res = await app.request(path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    return { status: res.status, json };
  };

  try {
    // 1. Seed pack & baseline company/person/deal/quote
    const pack = JSON.parse(readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'));
    assert.equal((await api('PUT', '/v1/config', { pack, dryRun: false })).status, 200);

    const comp = await api('POST', '/v1/composite', {
      rollbackOnFail: true,
      operations: [
        { refId: 'co', op: 'upsert', object: 'company', uniqueField: 'domain_norm', data: { name: 'Northstar Roasters', domain_norm: 'northstar.io', owner_id: 'alice' } },
        { refId: 'p', op: 'upsert', object: 'person', uniqueField: 'primary_email_norm', data: { first_name: 'Maya', last_name: 'Chen', primary_email_norm: 'maya@northstar.io', company_id: '@co.id', relationship_score: 20 } },
        { refId: 'optout', op: 'upsert', object: 'person', uniqueField: 'primary_email_norm', data: { first_name: 'Pat', last_name: 'Optout', primary_email_norm: 'optout@northstar.io', company_id: '@co.id' } },
        { refId: 'deal', op: 'create', object: 'deal', data: { title: 'Northstar Phase 2 Rollout', pipeline_slug: 'wholesale', stage_slug: 'proposal', amount_cents: 6_000_000, company_id: '@co.id', primary_person_id: '@p.id' } },
      ],
    });
    assert.equal(comp.status, 201);
    const dealId = comp.json.results.deal.id;
    const personId = comp.json.results.p.id;

    // Mark optout@northstar.io consent_state = 'withdrawn' via CDP sync
    await api('POST', '/v1/cdp/cohort-sync', {
      cohort_slug: 'consent_sync',
      cohort_name: 'Consent Sync',
      members: [{ email: 'optout@northstar.io', consent_state: 'withdrawn' }],
    });

    const quoteRes = await api('POST', `/v1/deals/${dealId}/quotes`, {
      title: 'Northstar Wholesale Quote v1',
      currency: 'USD',
      recipient_email: 'maya@northstar.io',
      line_items: [{ name: 'Pallet x48', quantity: 25, unit_price_cents: 240_000 }],
    });
    assert.equal(quoteRes.status, 201);
    const quoteId = quoteRes.json.quote.id;

    // 2. Lane 1 Mailboxes: refuse Gmail without connect_binding_ref, then connect with binding ref & daily_send_cap=1
    const badMbox = await api('POST', '/v1/mailboxes', { email_address: 'alice@archway.io', provider: 'gmail' });
    assert.equal(badMbox.status, 422);

    const mbox = await api('POST', '/v1/mailboxes', {
      email_address: 'alice@archway.io',
      provider: 'gmail',
      connect_binding_ref: 'connect:google-workspace/rep-alice',
      privacy_tier: 'metadata_only',
      daily_send_cap: 1,
    });
    assert.equal(mbox.status, 201);
    const mailboxId = mbox.json.mailbox.id;
    const signedBcc = mbox.json.bcc_address;
    assert.ok(signedBcc.startsWith('bcc+org_p2_a.'));

    // Sync inbound reply under metadata_only privacy tier -> redacts subject/body + recalculates Warmest Intro!
    const sync1 = await api('POST', `/v1/mailboxes/${mailboxId}/sync`, {
      messages: [
        {
          external_message_id: 'gm_msg_001',
          direction: 'inbound',
          from_email: 'maya@northstar.io',
          to_emails: ['alice@archway.io'],
          subject: 'Secret Negotiated Discount',
          body_text: 'Confidential body text',
        },
      ],
      next_cursor: { historyId: '9001' },
    });
    assert.equal(sync1.status, 200);
    assert.equal(sync1.json.syncedCount, 1);
    assert.equal(sync1.json.privacy_tier, 'metadata_only');

    // Replay same message -> idempotently deduplicated
    const syncReplay = await api('POST', `/v1/mailboxes/${mailboxId}/sync`, {
      messages: [
        {
          external_message_id: 'gm_msg_001',
          direction: 'inbound',
          from_email: 'maya@northstar.io',
          to_emails: ['alice@archway.io'],
          subject: 'Secret Negotiated Discount',
        },
      ],
    });
    assert.equal(syncReplay.json.deduplicatedCount, 1);

    // Verify metadata_only privacy redaction in Maya's 360 timeline
    const maya360 = await api('GET', `/v1/objects/person/records/${personId}/context`);
    assert.ok(maya360.json.activities.some((a) => String(a.summary).includes('metadata_only') && !String(a.summary).includes('Secret')));
    assert.equal(maya360.json.activities[0].body_text, null);

    // Lane 1 send blocks consent_state='withdrawn' fail-closed
    const blockedConsent = await api('POST', `/v1/mailboxes/${mailboxId}/send`, {
      to_email: 'optout@northstar.io',
      subject: 'Checking in',
      text: 'Hi Pat',
    });
    assert.equal(blockedConsent.status, 403);
    assert.equal(blockedConsent.json.error.code, 'CONSENT_WITHDRAWN');

    // First valid send succeeds (1/1 cap) with explicit provider_accepted status; second hits DAILY_SEND_CAP_REACHED (403)
    const send1 = await api('POST', `/v1/mailboxes/${mailboxId}/send`, {
      to_email: 'maya@northstar.io',
      subject: 'Follow up',
      text: 'Sent quote link',
    });
    assert.equal(send1.status, 200);
    assert.equal(send1.json.delivery_status, 'provider_accepted');
    assert.equal(send1.json.simulated, false);
    assert.equal(send1.json.external_message_id, 'gm_p2_sent_1');
    assert.equal(send1.json.daily_sent_count, 1);

    const send2 = await api('POST', `/v1/mailboxes/${mailboxId}/send`, {
      to_email: 'maya@northstar.io',
      subject: 'Second email',
      text: 'Should hit cap',
    });
    assert.equal(send2.status, 403);
    assert.equal(send2.json.error.code, 'DAILY_SEND_CAP_REACHED');

    // Zero-OAuth Cloudflare Signed BCC Capture: rejects tampered sig (401), accepts valid signed address (200)
    const badBcc = await api(
      'POST',
      '/v1/mail/inbound/bcc',
      {
        bcc_address: signedBcc.replace(/\.([0-9a-f]{16})@/, '.0000000000000000@'),
        external_message_id: 'bcc_1',
        from_email: 'maya@northstar.io',
        to_emails: ['alice@archway.io'],
        subject: 'BCC note',
      },
      { unauth: true },
    );
    assert.equal(badBcc.status, 401);

    const okBcc = await api(
      'POST',
      '/v1/mail/inbound/bcc',
      {
        bcc_address: signedBcc,
        external_message_id: 'bcc_1',
        from_email: 'maya@northstar.io',
        to_emails: ['alice@archway.io'],
        subject: 'BCC captured thread',
      },
      { unauth: true },
    );
    assert.equal(okBcc.status, 200);
    assert.equal(okBcc.json.syncedCount, 1);

    // 3. Signed Public Portals (Quote Room, Lead Form, Booking Link)
    const quoteTok = await api('POST', '/v1/portals/tokens', {
      kind: 'quote_room',
      target_object_slug: 'quote',
      target_record_id: quoteId,
    });
    assert.equal(quoteTok.status, 201);
    const rawQuoteToken = quoteTok.json.token;

    // Tampered token rejected fail-closed (401) before touching Postgres
    const badPortal = await api('GET', `/v1/public/quotes/${rawQuoteToken.slice(0, -4)}dead`, undefined, { unauth: true });
    assert.equal(badPortal.status, 401);

    // Public GET quote room + POST buyer acceptance (quote must be issued 'sent' before signing)
    await withOrgTx(appPool, 'org_p2_a', (client) =>
      client.query(`UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1`, [quoteId]),
    );
    const getRoom = await api('GET', `/v1/public/quotes/${rawQuoteToken}`, undefined, { unauth: true });
    assert.equal(getRoom.status, 200);
    assert.equal(getRoom.json.quote.total_cents, 6_000_000);

    const acceptRoom = await api(
      'POST',
      `/v1/public/quotes/${rawQuoteToken}/accept`,
      { signer_name: 'Maya Chen', signer_email: 'maya@northstar.io', po_number: 'PO-777' },
      { unauth: true },
    );
    assert.equal(acceptRoom.status, 200);
    assert.equal(acceptRoom.json.quote.status, 'accepted');
    assert.ok(events.emitted.some((e) => e.event.event_name === 'crm_deal_won'));

    const rooms = await api('GET', '/v1/portals/tokens?kind=quote_room');
    const issued = rooms.json.portals.find(row => row.id === quoteTok.json.portal.id);
    assert.equal(issued.quote_title, getRoom.json.quote.title);
    assert.equal(issued.version_num, getRoom.json.quote.version_num);
    assert.equal(issued.company_name, getRoom.json.company?.name ?? null);
    const revokeRoom = await api('DELETE', `/v1/portals/tokens/${issued.id}`);
    assert.equal(revokeRoom.json.revoked, true);
    const closed = await api('GET', `/v1/public/quotes/${rawQuoteToken}`, undefined, { unauth: true });
    assert.equal(closed.status, 404);

    // Public B2B Lead Application Form -> deterministic routing + Lane 2 auto-reply
    const formTok = await api('POST', '/v1/portals/tokens', {
      kind: 'lead_form',
      slug: 'wholesale_intake',
      config: {
        preset: 'saas_demo',
        title: 'Book a Product Demo',
        eyebrow: 'SaaS Demo Request',
        submit_label: 'Request Demo',
        success_message: 'Demo request received.',
        redirect_url: 'https://acme.example.com/thanks',
        pipeline_slug: 'wholesale',
        round_robin_pool: ['bob', 'carol'],
        allowed_origins: ['https://acme.example.com'],
      },
    });
    assert.equal(formTok.status, 201);
    assert.ok(String(formTok.json.embed_iframe_url).endsWith('?embed=1'));
    assert.ok(String(formTok.json.submit_url).includes('/v1/public/forms/'));

    // Public GET form config exposes safe display fields and never leaks round_robin_pool
    const getFormCfg = await api('GET', `/v1/public/forms/${formTok.json.token}`, undefined, { unauth: true });
    assert.equal(getFormCfg.status, 200);
    assert.equal(getFormCfg.json.form.title, 'Book a Product Demo');
    assert.equal(getFormCfg.json.form.redirect_url, 'https://acme.example.com/thanks');
    assert.equal('round_robin_pool' in getFormCfg.json.form, false);

    // Disallowed cross-origin website rejected fail-closed (403)
    const blockedOriginRes = await app.fetch(
      new Request(`http://local/v1/public/forms/${formTok.json.token}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://evil.example.net' },
        body: JSON.stringify({ first_name: 'Bad', email: 'bad@evil.example.net' }),
      }),
    );
    assert.equal(blockedOriginRes.status, 403);

    // Honeypot submission silently filtered without creating records or sending email
    const sentBeforeHp = mail.sent.length;
    const hpRes = await api(
      'POST',
      `/v1/public/forms/${formTok.json.token}/submit`,
      { first_name: 'Bot', email: 'bot@spam.example', website_hp: 'http://spam.link' },
      { unauth: true },
    );
    assert.equal(hpRes.status, 201);
    assert.equal(hpRes.json.spam_filtered, true);
    assert.equal(mail.sent.length, sentBeforeHp);

    // Valid allowlisted submission with UTM attribution creates deal + attribution touch + auto-reply
    const submitFormRaw = await app.fetch(
      new Request(`http://local/v1/public/forms/${formTok.json.token}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://acme.example.com' },
        body: JSON.stringify({
          first_name: 'Sam',
          email: 'sam@northstar.io',
          company_name: 'Northstar Roasters',
          title: 'VP Growth',
          estimated_annual_cents: 3_500_000,
          notes: 'Looking to roll out across 40 seats in Q1',
          utm_source: 'google',
          utm_medium: 'cpc',
          utm_campaign: 'q1_saas_launch',
          page_url: 'https://acme.example.com/demo',
        }),
      }),
    );
    assert.equal(submitFormRaw.status, 201);
    assert.equal(submitFormRaw.headers.get('access-control-allow-origin'), 'https://acme.example.com');
    const submitFormJson = await submitFormRaw.json();
    assert.equal(submitFormJson.assigned_owner_id, 'alice');
    assert.equal(submitFormJson.routing_reason, 'existing_account_owner');
    assert.equal(submitFormJson.redirect_url, 'https://acme.example.com/thanks');
    assert.ok(submitFormJson.deal_id);

    // Verify GET /v1/portals/tokens lists tokens cleanly without exposing token_sha256, and DELETE revokes it
    const listPortals = await api('GET', '/v1/portals/tokens?kind=lead_form');
    assert.equal(listPortals.status, 200);
    const listedForm = listPortals.json.portals.find((p) => p.id === formTok.json.portal.id);
    assert.ok(listedForm);
    assert.equal('token_sha256' in listedForm, false);

    const revokeForm = await api('DELETE', `/v1/portals/tokens/${formTok.json.portal.id}`);
    assert.equal(revokeForm.status, 200);
    assert.equal(revokeForm.json.revoked, true);

    const revokedLookup = await api('GET', `/v1/public/forms/${formTok.json.token}`, undefined, { unauth: true });
    assert.equal(revokedLookup.status, 404);

    // 3b. One-Click Workspace Starter Pack (SaaS GTM) + Form-to-Booking Handoff + Auto AI Lead Qualification
    const packsList = await api('GET', '/v1/workspace/starter-packs');
    assert.equal(packsList.status, 200);
    assert.equal(packsList.json.packs.length, 3);
    assert.equal(packsList.json.packs.find((p) => p.id === 'saas_gtm')?.installed, false);

    const applyPack = await api('POST', '/v1/workspace/starter-packs/saas_gtm/apply');
    assert.equal(applyPack.status, 201, `Expected 201 applying saas_gtm starter pack, got ${applyPack.status}: ${JSON.stringify(applyPack.json)}`);
    assert.equal(applyPack.json.pipeline_slug, 'saas_new_business');
    assert.equal(applyPack.json.pipeline_created, true);
    assert.equal(applyPack.json.playbook_applied, true);
    assert.ok(applyPack.json.knowledge_files_written.includes('knowledge/workspace/icp-saas-gtm.md'));
    assert.ok(applyPack.json.lead_form.token);
    assert.ok(applyPack.json.booking_link.token);
    assert.ok(String(applyPack.json.booking_link.embed_iframe_url).endsWith('?embed=1'));

    // Re-applying the same pack is idempotent (does not duplicate the pipeline)
    const reapplyPack = await api('POST', '/v1/workspace/starter-packs/saas_gtm/apply');
    assert.equal(reapplyPack.status, 201, `Expected 201 re-applying saas_gtm starter pack, got ${reapplyPack.status}: ${JSON.stringify(reapplyPack.json)}`);
    assert.equal(reapplyPack.json.pipeline_created, false);

    // Booking slots return custom booking_meta from the starter pack
    const saasSlots = await api('GET', `/v1/public/bookings/${applyPack.json.booking_link.token}/slots`, undefined, { unauth: true });
    assert.equal(saasSlots.status, 200, `Expected 200 for starter pack booking slots: ${JSON.stringify(saasSlots.json)}`);
    assert.equal(saasSlots.json.booking_meta.title, 'Book Your Product Demo');

    // Submitting the SaaS demo form returns pre-filled booking_handoff_url AND queues a Grade A /today reply proposal
    const saasLeadSubmit = await api(
      'POST',
      `/v1/public/forms/${applyPack.json.lead_form.token}/submit`,
      {
        first_name: 'Elena',
        last_name: 'Park',
        email: 'elena@velocitycloud.io',
        company_name: 'Velocity Cloud',
        title: 'VP of Revenue Operations',
        estimated_annual_cents: 7_200_000,
        notes: 'Evaluating CRM demo for 60 seats in Q1 with SOC 2 review',
        utm_source: 'linkedin',
        utm_medium: 'paid_social',
        utm_campaign: 'q1_revops',
      },
      { unauth: true },
    );
    assert.equal(saasLeadSubmit.status, 201, `Expected 201 for SaaS demo lead submit: ${JSON.stringify(saasLeadSubmit.json)}`);
    assert.equal(saasLeadSubmit.json.qualification_queued, true);
    assert.equal('qualification_grade' in saasLeadSubmit.json, false);
    const formEvents = events.emitted.map(e => e.event)
      .filter(e => e.properties.person_id === saasLeadSubmit.json.person_id);
    const assignment = formEvents.find(e => e.event_name === 'crm_lead_routed');
    assert.equal(assignment.properties.assigned_owner_id, saasLeadSubmit.json.assigned_owner_id);
    assert.equal('utm_campaign' in assignment.properties, false);
    const context = formEvents.find(e => e.event_name === 'crm_lead_form_context_v1');
    assert.equal(context.properties.utm_campaign, 'q1_revops');
    assert.equal(context.properties.occurred_at, assignment.properties.occurred_at);
    assert.ok(String(saasLeadSubmit.json.booking_handoff_url).includes('email=elena%40velocitycloud.io'));

    const proposals = await api('GET', '/v1/agent-proposals');
    assert.equal(proposals.status, 200);
    const qualProposal = proposals.json.proposals.find((p) => String(p.intent) === 'inbound_lead_qualification');
    assert.ok(qualProposal, 'Expected autonomous inbound lead qualification proposal queued onto /today');
    assert.ok(String(qualProposal.headline).includes('Grade A'));
    assert.ok(String(qualProposal.draft_reply_text).includes('Velocity Cloud'));

    // 3c. Wave I: Website & SaaS Product Intent Tracker (archway.js) + Deduplicated /today Proposals + Quote Booking URL
    const trackerTok = await api('POST', '/v1/portals/tokens', {
      kind: 'lead_form',
      slug: 'velocity_site_tracker',
      config: {
        mode: 'site_tracker',
        form_disabled: true,
        tracker_enabled: true,
        site_name: 'Velocity Cloud App',
        allowed_origins: ['https://velocitycloud.io'],
        high_intent_paths: ['/enterprise-pricing'],
      },
    });
    assert.equal(trackerTok.status, 201, `Expected 201 minting tracker token: ${JSON.stringify(trackerTok.json)}`);
    assert.ok(String(trackerTok.json.tracker_script_url).endsWith('/archway.js'));

    // Serve archway.js script cleanly
    const jsRes = await app.request(`/v1/public/tracker/${encodeURIComponent(trackerTok.json.token)}/archway.js`);
    assert.equal(jsRes.status, 200);
    assert.ok(String(jsRes.headers.get('content-type') ?? '').includes('application/javascript'));
    const jsBody = await jsRes.text();
    assert.ok(jsBody.includes('w.archway=api'));

    // Tracker-only token refuses public form display and submission
    const blockedFormGet = await api('GET', `/v1/public/forms/${trackerTok.json.token}`, undefined, { unauth: true });
    assert.equal(blockedFormGet.status, 404);
    const blockedFormPost = await api(
      'POST',
      `/v1/public/forms/${trackerTok.json.token}/submit`,
      { first_name: 'Test', email: 'test@velocitycloud.io' },
      { unauth: true },
    );
    assert.equal(blockedFormPost.status, 403);

    // Disallowed CORS origin is blocked
    const badOriginRes = await app.request(
      `/v1/public/tracker/${encodeURIComponent(trackerTok.json.token)}/events`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
        body: JSON.stringify({ event: 'page_view', path: '/pricing', email: 'elena@velocitycloud.io' }),
      },
    );
    assert.equal(badOriginRes.status, 403);

    // High-intent burst from allowlisted origin records hot signal and queues deduplicated /today proposal
    const hotPayload = JSON.stringify({
      events: [
        { event: 'page_view', path: '/pricing', email: 'elena@velocitycloud.io' },
        { event: 'page_view', path: '/security/soc2', email: 'elena@velocitycloud.io' },
        { event: 'trial_activated', path: '/app/onboarding', email: 'elena@velocitycloud.io' },
      ],
    });
    const hotRes1 = await app.request(
      `/v1/public/tracker/${encodeURIComponent(trackerTok.json.token)}/events`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://velocitycloud.io' },
        body: hotPayload,
      },
    );
    assert.equal(hotRes1.status, 202);
    const hotJson1 = await hotRes1.json();
    assert.equal(hotJson1.ok, true);
    assert.equal(hotJson1.accepted, 3);
    assert.equal(hotJson1.high_intent_recorded, true);
    assert.equal('record_id' in hotJson1, false);

    // Repeat burst must NOT duplicate pending web_intent_signal proposal
    const hotRes2 = await app.request(
      `/v1/public/tracker/${encodeURIComponent(trackerTok.json.token)}/events`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://velocitycloud.io' },
        body: hotPayload,
      },
    );
    assert.equal(hotRes2.status, 202);
    const proposalsAfterIntent = await api('GET', '/v1/agent-proposals?limit=50');
    const intentProposals = proposalsAfterIntent.json.proposals.filter(
      (p) => String(p.intent) === 'web_intent_signal',
    );
    assert.equal(intentProposals.length, 1, 'Expected exactly one deduplicated web_intent_signal proposal');
    assert.ok(String(intentProposals[0].headline).includes('High-intent signal'));

    // Quote room exposes safe portal_booking_url when configured
    const quoteRoomWithBook = await api('POST', '/v1/portals/tokens', {
      kind: 'quote_room',
      target_object_slug: 'quote',
      target_record_id: quoteId,
      config: { booking_url: 'https://portals.crm.archwayai.com/book/demo' },
    });
    assert.equal(quoteRoomWithBook.status, 201);
    const publicQuoteWithBook = await api('GET', `/v1/public/quotes/${quoteRoomWithBook.json.token}`, undefined, { unauth: true });
    assert.equal(publicQuoteWithBook.status, 200);
    assert.equal(publicQuoteWithBook.json.portal_booking_url, 'https://portals.crm.archwayai.com/book/demo');

    // 3d. Wave J: Buyer document / asset handoff in Deal Room
    const badBuyerDoc = await api(
      'POST',
      `/v1/public/quotes/${quoteRoomWithBook.json.token}/documents`,
      {
        title: 'Bad Link',
        doc_kind: 'order_form',
        url: 'http://insecure.example/po.pdf',
        submitted_by_name: 'Maya Chen',
      },
      { unauth: true },
    );
    assert.equal(badBuyerDoc.status, 422);

    const buyerDocRes = await api(
      'POST',
      `/v1/public/quotes/${quoteRoomWithBook.json.token}/documents`,
      {
        title: 'Signed PO #2026-884',
        doc_kind: 'order_form',
        url: 'https://drive.google.com/file/d/po-884',
        submitted_by_name: 'Maya Chen',
        submitted_by_email: 'maya@northstar.io',
      },
      { unauth: true },
    );
    assert.equal(buyerDocRes.status, 201, `Expected 201 sharing buyer doc: ${JSON.stringify(buyerDocRes.json)}`);
    assert.equal('org_id' in buyerDocRes.json.document, false);
    const quoteAfterBuyerDoc = await api('GET', `/v1/public/quotes/${quoteRoomWithBook.json.token}`, undefined, { unauth: true });
    assert.ok(
      quoteAfterBuyerDoc.json.documents.some((d) => String(d.title) === 'Signed PO #2026-884'),
      'Expected buyer-shared document to appear in Deal Room documents list',
    );

    // Public Meeting Scheduler -> creates crm_bookings + Lane 2 booking confirmation + auto-pauses active outbound cadence
    // Earlier metadata_only inbound sync/BCC for Maya opened compliance review hold(s); clear them explicitly
    // before enrolling Maya in an outbound cadence so P0-4 compliance holds remain strictly enforced.
    const mayaProposalsBeforeEnroll = await api('GET', '/v1/agent-proposals?limit=50');
    assert.equal(mayaProposalsBeforeEnroll.status, 200);
    const mayaHolds = mayaProposalsBeforeEnroll.json.proposals.filter(
      (p) =>
        String(p.person_id) === String(personId) &&
        p.kind === 'opt_out_compliance' &&
        p.status === 'pending',
    );
    assert.ok(mayaHolds.length >= 1, 'Expected metadata_only inbound reply to open a compliance review hold for Maya');
    for (const hold of mayaHolds) {
      const clearRes = await api('POST', `/v1/agent-proposals/${hold.id}/decide`, {
        decision: 'decline',
        compliance_resolution: 'clear_hold',
        note: 'Reviewed metadata_only inbound sync before enrolling outbound cadence',
      });
      assert.equal(clearRes.status, 200, `Expected 200 clearing compliance hold: ${JSON.stringify(clearRes.json)}`);
    }

    const cadenceEnroll = await api('POST', '/v1/cadences/enroll', {
      cadence_slug: 'saas_outbound_auto_pause',
      mailbox_id: mailboxId,
      person_id: personId,
      deal_id: dealId,
      steps: [
        { delay_hours: 0, subject: 'Quick demo intro', body_text: 'Hi Maya, want to connect?' },
        { delay_hours: 72, subject: 'Following up', body_text: 'Bumping this note.' },
      ],
    });
    assert.equal(cadenceEnroll.status, 201, `Expected 201 enrolling cadence: ${JSON.stringify(cadenceEnroll.json)}`);
    const enrolledRunId = cadenceEnroll.json.run.id;

    const bookTok = await api('POST', '/v1/portals/tokens', {
      kind: 'booking_link',
      slug: 'alice_discovery',
      config: { host_owner_id: 'alice' },
    });
    const bookSlots = await api('GET', `/v1/public/bookings/${bookTok.json.token}/slots`, undefined, { unauth: true });
    assert.equal(bookSlots.status, 200);
    assert.ok(bookSlots.json.slots.length > 0, 'Expected at least one available booking slot');
    const bookRes = await api(
      'POST',
      `/v1/public/bookings/${bookTok.json.token}`,
      {
        guest_name: 'Maya Chen',
        guest_email: 'maya@northstar.io',
        company_name: 'Northstar Roasters',
        slot_start_at: bookSlots.json.slots[0].start_at,
        timezone: 'America/Chicago',
      },
      { unauth: true },
    );
    assert.equal(bookRes.status, 201);
    assert.equal(bookRes.json.booking.status, 'confirmed');
    assert.equal(bookRes.json.cadences_paused, 1, 'Expected booking a meeting to auto-pause Maya active cadence');

    const cadencesAfterBook = await api('GET', '/v1/cadences');
    const pausedRun = cadencesAfterBook.json.runs.find((r) => String(r.id) === String(enrolledRunId));
    assert.equal(pausedRun?.status, 'paused');
    assert.equal(pausedRun?.stopped_reason, 'meeting_booked');
    assert.ok(mail.sent.some((m) => m.category === 'booking_confirmation'));
    assert.ok(mail.sent.some((m) => m.category === 'form_auto_reply'));

    // 3e. Wave J: 1-RTT Website Capture, Intent & Booking Funnel Analytics (direct + folded into /v1/reports/bootstrap)
    const funnelDirect = await api('GET', '/v1/analytics/web-funnel');
    assert.equal(funnelDirect.status, 200, `Expected 200 from web-funnel: ${JSON.stringify(funnelDirect.json)}`);
    assert.ok(funnelDirect.json.funnel.active_forms >= 1);
    assert.ok(funnelDirect.json.funnel.active_trackers >= 1);
    assert.ok(funnelDirect.json.funnel.active_booking_links >= 1);
    assert.ok(funnelDirect.json.funnel.qualified_web_leads >= 1);
    assert.ok(funnelDirect.json.funnel.grade_a_leads >= 1);
    assert.ok(funnelDirect.json.funnel.hot_intent_signals >= 1);
    assert.ok(funnelDirect.json.funnel.bookings_confirmed >= 1);
    assert.ok(funnelDirect.json.funnel.recent_signals.some((s) => s.source === 'web_tracker'));
    assert.ok(funnelDirect.json.funnel.recent_signals.some((s) => s.source === 'web_form'));

    const reportsBoot = await api('GET', '/v1/reports/bootstrap');
    assert.equal(reportsBoot.status, 200);
    assert.equal(reportsBoot.json.funnel.hot_intent_signals, funnelDirect.json.funnel.hot_intent_signals);

    // 3f. Wave K: White-Label Portal Branding across Quote Rooms, Forms, and Booking Schedulers + Live Webhook Test Alert
    const defaultBrand = await api('GET', '/v1/workspace/portal-branding');
    assert.equal(defaultBrand.status, 200);
    assert.equal(defaultBrand.json.branding.brand_name, 'Archway CRM');

    const badBrand = await api('PUT', '/v1/workspace/portal-branding', {
      brand_name: 'Bad Brand',
      accent_color: 'not-a-hex',
    });
    assert.equal(badBrand.status, 422);

    const savedBrand = await api('PUT', '/v1/workspace/portal-branding', {
      brand_name: 'Velocity Cloud Studio',
      logo_url: 'https://cdn.velocitycloud.io/logo.svg',
      accent_color: '#2563eb',
      support_email: 'deals@velocitycloud.io',
      footer_text: 'Velocity Cloud · Client Portal',
    });
    assert.equal(savedBrand.status, 200);
    assert.equal(savedBrand.json.branding.brand_name, 'Velocity Cloud Studio');

    const brandedQuote = await api('GET', `/v1/public/quotes/${quoteRoomWithBook.json.token}`, undefined, { unauth: true });
    assert.equal(brandedQuote.status, 200);
    assert.equal(brandedQuote.json.branding.brand_name, 'Velocity Cloud Studio');
    assert.equal(brandedQuote.json.branding.accent_color, '#2563eb');

    const brandedForm = await api('GET', `/v1/public/forms/${applyPack.json.lead_form.token}`, undefined, { unauth: true });
    assert.equal(brandedForm.status, 200);
    assert.equal(brandedForm.json.branding.brand_name, 'Velocity Cloud Studio');

    const brandedBooking = await api('GET', `/v1/public/bookings/${bookTok.json.token}/slots`, undefined, { unauth: true });
    assert.equal(brandedBooking.status, 200);
    assert.equal(brandedBooking.json.branding.brand_name, 'Velocity Cloud Studio');

    const slackSub = await api('POST', '/v1/webhooks', {
      name: 'Slack #inbound-leads',
      target_url: 'https://hooks.slack.com/services/T000/B000/XXX',
      event_types: ['crm_lead_routed', 'crm_intent_signal_detected'],
    });
    assert.equal(slackSub.status, 201, `Expected 201 creating Slack webhook: ${JSON.stringify(slackSub.json)}`);
    const testPing = await api('POST', `/v1/webhooks/${slackSub.json.subscription.id}/test`);
    assert.equal(testPing.status, 200, `Expected 200 testing Slack webhook: ${JSON.stringify(testPing.json)}`);
    assert.equal(testPing.json.delivery.status, 'delivered');
    assert.equal(testPing.json.delivery.event_name, 'crm_webhook_test');
    const slackCall = webhookCalls.find((c) => c.url.includes('hooks.slack.com'));
    assert.ok(slackCall, 'Expected Slack test webhook HTTP call');
    assert.ok(JSON.parse(slackCall.body).text.includes('[Archway CRM]'));

    // 3g. Wave L: Executive Pipeline Review & Weekly GTM Digest with webhook dispatch
    const execDigest = await api('POST', '/v1/reports/executive-digest', {
      quarter: '2026-Q4',
      currency: 'USD',
      dispatch_webhooks: true,
    });
    assert.equal(execDigest.status, 200, `Expected 200 generating executive digest: ${JSON.stringify(execDigest.json)}`);
    assert.equal(execDigest.json.webhooks_dispatched, false);
    assert.equal(execDigest.json.webhook_status, 'unconfirmed');
    assert.ok(String(execDigest.json.digest.headline).includes('2026-Q4'));
    assert.ok(execDigest.json.digest.kpis.hot_intent_signals >= 1);
    assert.ok(execDigest.json.digest.kpis.grade_a_leads >= 1);
    assert.ok(String(execDigest.json.digest.markdown).includes('Executive GTM Pipeline Digest'));
    assert.ok(execDigest.json.digest.recommended_actions.length >= 1);

    // 4. Deep Archway Estate Mesh (Commerce B2B, Subscriptions Renewal, Helpdesk Ticket)
    const commRes = await api('POST', '/v1/estate/commerce/order', {
      commerce_company_id: 'com_co_42',
      company_name: 'Northstar Roasters',
      company_domain: 'northstar.io',
      order_id: 'ord_9912',
      order_number: '#B2B-9912',
      total_cents: 1_500_000,
      currency: 'USD',
    });
    assert.equal(commRes.status, 201);
    assert.equal(commRes.json.company.commerce_company_id, 'com_co_42');

    const subRes = await api('POST', '/v1/estate/subscriptions/renewal', {
      subscription_contract_id: 'sub_contract_99',
      company_domain: 'northstar.io',
      company_name: 'Northstar Roasters',
      event_kind: 'billing_attempt_failed',
      annual_value_cents: 4_200_000,
      currency: 'USD',
      renewal_date: '2027-02-01',
    });
    assert.equal(subRes.status, 201);
    assert.equal(subRes.json.task.priority, 'urgent');

    const hdRes = await api('POST', '/v1/estate/helpdesk/ticket', {
      ticket_id: 'tkt_504',
      helpdesk_contact_id: 'hd_c_1',
      contact_email: 'maya@northstar.io',
      subject: 'Pallet delivery dock timing question',
      priority: 'urgent',
      status: 'escalated',
    });
    assert.equal(hdRes.status, 200);
    assert.equal(hdRes.json.loggedActivities, 2);

    // 5. Semantic Layer v3 Live Analytics Rollup + Console OIDC RS256 JWKS Auth verification
    const nowSec = Math.floor(Date.now() / 1000);
    const consoleJwt = signRs256Jwt(
      { alg: 'RS256', kid: 'p2-kid', typ: 'at+jwt' },
      {
        iss: 'https://console.archwayai.com',
        aud: 'https://api.crm.archwayai.com',
        sub: 'usr_console_alice',
        org_id: 'org_p2_a',
        org_role: 'admin',
        actor_kind: 'person',
        client_id: 'crm-studio',
        scope: 'profile',
        iat: nowSec - 10,
        exp: nowSec + 3600,
      },
      privateKey,
    );

    const analytics = await api('GET', '/v1/analytics/revenue', undefined, { token: consoleJwt });
    assert.equal(analytics.status, 200, JSON.stringify(analytics.json));
    assert.equal(analytics.json.group, 'crm_revenue');
    assert.equal(analytics.json.measures.closed_won_revenue_cents, 6_000_000);
    assert.equal(analytics.json.measures.quotes_accepted, 1);
    assert.equal(analytics.json.measures.bookings_confirmed, 1);
    assert.ok(analytics.json.measures.open_pipeline_cents >= 7_700_000);

    // 5b. Wave M: GTM ICP Scoring Policy, Self-Reported Attribution, Viewed/Skipped Intent & Renewal Radar
    const putScoring = await api('PUT', '/v1/workspace/gtm-scoring', {
      tier1_min_score: 76,
      tier2_min_score: 56,
      work_email_bonus: 15,
      senior_title_bonus: 16,
      enterprise_budget_cents: 5_000_000,
      enterprise_budget_bonus: 18,
      target_industries: ['saas', 'ecommerce', 'agency'],
      target_industry_bonus: 10,
      key_buyer_paths: ['/pricing', '/security', '/demo', '/case-studies'],
      speed_to_lead_webhooks: true,
    });
    assert.equal(putScoring.status, 200, `Expected 200 saving GTM scoring: ${JSON.stringify(putScoring.json)}`);
    assert.equal(putScoring.json.policy.tier1_min_score, 76);

    const selfReportedSubmit = await api(
      'POST',
      `/v1/public/forms/${applyPack.json.lead_form.token}/submit`,
      {
        first_name: 'Riley',
        last_name: 'Kwon',
        email: 'riley@cobalt-saas.io',
        company_name: 'Cobalt SaaS',
        title: 'VP of Growth',
        industry: 'B2B SaaS',
        estimated_annual_cents: 6_500_000,
        heard_about_us: 'YouTube lo-fi build walkthrough',
        notes: 'Evaluating CRM and buyer quote rooms for Q1 rollout.',
      },
      { unauth: true },
    );
    assert.equal(selfReportedSubmit.status, 201, `Expected 201 submitting self-reported lead: ${JSON.stringify(selfReportedSubmit.json)}`);

    const funnelAfter = await api('GET', '/v1/analytics/web-funnel');
    assert.equal(funnelAfter.status, 200);
    assert.ok(
      Array.isArray(funnelAfter.json.funnel.self_reported_sources) &&
        funnelAfter.json.funnel.self_reported_sources.some((s) => s.bucket === 'YouTube' && s.count >= 1),
      `Expected YouTube in self_reported_sources: ${JSON.stringify(funnelAfter.json.funnel.self_reported_sources)}`,
    );

    const renewalsRes = await api('GET', '/v1/analytics/renewals');
    assert.equal(renewalsRes.status, 200, `Expected 200 loading renewal radar: ${JSON.stringify(renewalsRes.json)}`);
    assert.ok(renewalsRes.json.renewals.active_arr_cents > 0);
    assert.ok(renewalsRes.json.renewals.implied_mrr_cents > 0);

    for (const limit of ['companies', 'deals']) {
      await t.test(`renewal totals stay available at the ${limit} limit and warn on overflow`, async () => {
        const orgId = `p2_renewal_${limit}_${Date.now()}`;
        const read = async () => {
          const res = await api('GET', '/v1/analytics/renewals', undefined, { orgId });
          assert.equal(res.status, 200);
          return res.json.renewals;
        };
        await withOrgTx(appPool, orgId, async client => {
          await client.query(`INSERT INTO crm_companies (org_id, name, arr_cents, currency)
            SELECT $1, 'Customer ' || i, 10000, 'USD' FROM generate_series(1, 200) i`, [orgId]);
          if (limit === 'deals') {
            await client.query(`INSERT INTO crm_deals (org_id, title, amount_cents, currency)
              SELECT $1, 'Renewal ' || i, 10000, 'USD' FROM generate_series(1, 300) i`, [orgId]);
          }
        });
        const complete = await read();
        assert.equal(complete.active_arr_cents, 2_000_000);
        assert.equal(complete.net_dollar_retention_bps, 10_000);
        assert.equal(complete.renewal_pipeline_cents, limit === 'deals' ? 3_000_000 : 0);

        await withOrgTx(appPool, orgId, async client => {
          if (limit === 'companies') {
            await client.query(`WITH extra AS (
              INSERT INTO crm_companies (org_id, name, arr_cents, currency)
              VALUES ($1, 'Customer 201', 0, 'EUR') RETURNING id
            )
            INSERT INTO crm_deals (org_id, company_id, title, status, amount_cents, currency)
            SELECT $1, id, 'Annual renewal', 'won', 10000, 'EUR' FROM extra`, [orgId]);
          } else {
            await client.query(`INSERT INTO crm_deals (org_id, title, amount_cents, currency, updated_at)
              VALUES ($1, 'Renewal 301', 10000, 'EUR', now() - interval '1 day')`, [orgId]);
          }
        });
        const incomplete = await read();
        assert.equal(incomplete.active_arr_cents, null);
        assert.equal(incomplete.renewal_pipeline_cents, null);
        assert.equal(incomplete.net_dollar_retention_bps, null);
        assert.equal(incomplete.retention_unavailable_reason, 'Incomplete company or deal data');
      });
    }

    await t.test('the digest and sweep warn when a renewal falls beyond the deal sample', async () => {
      const orgId = 'p2_renewal_reports';
      const reports = async () => {
        const digest = await api('POST', '/v1/reports/executive-digest', {}, { orgId });
        const sweep = await api('POST', '/v1/gtm/command-sweep', { dry_run: true }, { orgId });
        assert.equal(digest.status, 200);
        assert.equal(sweep.status, 200);
        return [digest.json.digest, sweep.json.sweep];
      };
      await withOrgTx(appPool, orgId, client => client.query(
        `INSERT INTO public.crm_deals (org_id, title, amount_cents, currency, close_date, updated_at)
         VALUES ($1, 'Annual renewal', 5000, 'USD', current_date + 9, now() - interval '1 day')`, [orgId],
      ));
      const [digest, sweep] = await reports();
      assert.equal(digest.source_incomplete, false);
      assert.equal(sweep.source_incomplete, false);
      assert.equal(digest.kpis.upcoming_renewals_90d, 1);
      assert.equal(sweep.counts.renewals_upcoming_90d, 1);
      assert.doesNotMatch(digest.markdown + JSON.stringify(sweep.top_actions), /partial|sample limit/i);
      await withOrgTx(appPool, orgId, client => client.query(
        `INSERT INTO public.crm_deals (org_id, title, amount_cents, currency)
         SELECT $1, 'New sale ' || i, 10000, 'USD' FROM generate_series(1, 300) i`, [orgId],
      ));
      const [partialDigest, partialSweep] = await reports();
      assert.equal(partialDigest.source_incomplete, true);
      assert.equal(partialSweep.source_incomplete, true);
      assert.equal(partialDigest.kpis.upcoming_renewals_90d, 0);
      assert.equal(partialSweep.counts.renewals_upcoming_90d, 0);
      assert.match(partialDigest.markdown, /renewal counts are partial.*sample limit/i);
      assert.match(JSON.stringify(partialSweep.top_actions), /renewal counts are partial.*sample limit/i);
    });

    const queueRenewals = await api('POST', '/v1/renewals/queue-proposals', { max_days: 90, max_count: 3 });
    assert.equal(queueRenewals.status, 200, `Expected 200 queueing renewal proposals: ${JSON.stringify(queueRenewals.json)}`);
    assert.equal(typeof queueRenewals.json.queued, 'number');

    // 5c. Wave N: Self-Serve Pricing Estimator -> Instant 1:1 Quote Room, ABM Room Generator & Enriched Meeting Prep
    const estTokenRes = await api('POST', '/v1/portals/tokens', {
      kind: 'lead_form',
      slug: 'saas_pricing_calc',
      config: {
        mode: 'pricing_estimator',
        preset: 'saas_pricing',
        title: 'Build Your SaaS Estimate',
        annual_discount_pct: 15,
      },
    });
    assert.equal(estTokenRes.status, 201, `Expected 201 minting pricing estimator: ${JSON.stringify(estTokenRes.json)}`);
    assert.ok(String(estTokenRes.json.estimator_url).includes('/estimate/'));

    const estGet = await api('GET', `/v1/public/estimator/${estTokenRes.json.token}`, undefined, { unauth: true });
    assert.equal(estGet.status, 200);
    assert.ok(Array.isArray(estGet.json.estimator.packages) && estGet.json.estimator.packages.length >= 2);

    const estSubmit = await api(
      'POST',
      `/v1/public/estimator/${estTokenRes.json.token}/submit`,
      {
        first_name: 'Jordan',
        email: 'jordan@veloce-cloud.io',
        company_name: 'Veloce Cloud',
        title: 'VP of Engineering',
        heard_about_us: 'Found via Claude MCP',
        billing_cycle: 'annual',
        selections: [
          { package_id: 'platform_core', quantity: 1 },
          { package_id: 'revenue_seats', quantity: 8 },
        ],
      },
      { unauth: true },
    );
    assert.equal(estSubmit.status, 201, `Expected 201 submitting pricing estimator: ${JSON.stringify(estSubmit.json)}`);
    assert.ok(estSubmit.json.quote_total_cents > 0);
    assert.ok(String(estSubmit.json.quote_room_url).includes('/q/'));
    const generatedRoomTok = String(estSubmit.json.quote_room_url).split('/q/')[1];
    const generatedRoomGet = await api('GET', `/v1/public/quotes/${generatedRoomTok}`, undefined, { unauth: true });
    assert.equal(generatedRoomGet.status, 200);
    assert.ok(String(generatedRoomGet.json.abm_headline).includes('Veloce Cloud'));
    assert.ok(generatedRoomGet.json.milestones.length >= 2);

    const abmRoom = await api('POST', '/v1/abm/rooms', {
      deal_id: estSubmit.json.deal_id,
      headline: 'Executive Proposal for Veloce Cloud',
      welcome_note: 'Tailored rollout plan for your Q1 migration.',
      package_preset: 'saas_growth',
    });
    assert.equal(abmRoom.status, 201, `Expected 201 creating 1:1 ABM room: ${JSON.stringify(abmRoom.json)}`);
    assert.ok(String(abmRoom.json.portal_url).includes('/q/'));

    const prepRes = await api('POST', '/v1/meetings/prep', {
      object_slug: 'deal',
      record_id: estSubmit.json.deal_id,
      title: 'Veloce Cloud Call Prep',
    });
    assert.equal(prepRes.status, 201, `Expected 201 generating enriched meeting prep: ${JSON.stringify(prepRes.json)}`);
    assert.ok(
      String(prepRes.json.prep.brief_markdown).includes('Website Behavior & Attribution (Call Prep)'),
      `Expected Viewed/Skipped/Attribution section in meeting prep: ${String(prepRes.json.prep.brief_markdown).slice(-300)}`,
    );

    // 5d. Wave O: Git-Backed GTM Config-as-Code Export, Dry-Run Diff, and Idempotent Apply
    const gtmExport = await api('GET', '/v1/gtm/config/export');
    assert.equal(gtmExport.status, 200, `Expected 200 exporting GTM bundle: ${JSON.stringify(gtmExport.json)}`);
    assert.equal(gtmExport.json.bundle.schema, 'archway.gtm.bundle.v1');
    assert.ok(typeof gtmExport.json.content_sha256 === 'string' && gtmExport.json.content_sha256.length === 64);

    const proposedBundle = {
      schema: 'archway.gtm.bundle.v1',
      portal_branding: {
        brand_name: 'Archway GitOps Studio',
        logo_url: '',
        accent_color: '#0f766e',
        support_email: 'sales@archwayai.com',
        footer_text: 'Archway GitOps Verified Portal',
      },
      gtm_scoring_rules: {
        ...gtmExport.json.bundle.gtm_scoring_rules,
        tier1_min_score: 74,
      },
      knowledge_files: [
        {
          path: 'knowledge/workspace/gtm-gitops-play.md',
          title: 'GTM GitOps Playbook',
          tldr: 'Version-controlled ICP rules and buyer rooms.',
          content_markdown: '# GTM GitOps\nAlways preview diffs before applying GTM config changes.',
        },
      ],
    };

    const gtmDiff = await api('POST', '/v1/gtm/config/diff', { bundle: proposedBundle });
    assert.equal(gtmDiff.status, 200, `Expected 200 diffing GTM bundle: ${JSON.stringify(gtmDiff.json)}`);
    assert.equal(gtmDiff.json.diff.has_changes, true);
    assert.ok(gtmDiff.json.diff.summary.added >= 1);
    assert.ok(gtmDiff.json.diff.summary.updated >= 2);

    const gtmApply = await api('POST', '/v1/gtm/config/apply', { bundle: proposedBundle });
    assert.equal(gtmApply.status, 200, `Expected 200 applying GTM bundle: ${JSON.stringify(gtmApply.json)}`);
    assert.equal(gtmApply.json.applied.portal_branding, true);
    assert.equal(gtmApply.json.applied.gtm_scoring_rules, true);
    assert.equal(gtmApply.json.applied.knowledge_upserted, 1);

    const gtmReDiff = await api('POST', '/v1/gtm/config/diff', { bundle: proposedBundle });
    assert.equal(gtmReDiff.status, 200);
    assert.equal(gtmReDiff.json.diff.has_changes, false, `Expected zero drift after apply: ${JSON.stringify(gtmReDiff.json.diff)}`);

    // 5e. Wave P: First-15-Minutes Live Sync Readiness endpoint under FORCE RLS
    const readinessRes = await api('GET', '/v1/workspace/sync-readiness');
    assert.equal(readinessRes.status, 200, `Expected 200 loading sync readiness: ${JSON.stringify(readinessRes.json)}`);
    assert.equal(readinessRes.json.readiness.total_count, 5);
    assert.equal(readinessRes.json.readiness.checks.mailbox_connected, true);
    assert.equal(readinessRes.json.readiness.checks.web_capture_live, true);
    assert.ok(readinessRes.json.readiness.score_pct >= 40);

    // 5f. Wave Q: Middle-Out GTM Capture Router, Immutable origin_bucket, 4-Field Return Stroke & Bucket ROI
    const firstCap = await api('POST', '/v1/gtm/capture', {
      origin_bucket: 'linkedin_post_engager',
      event_type: 'commented_on_post',
      source_url: 'https://www.linkedin.com/in/karen-gtm',
      person: {
        first_name: 'Karen',
        last_name: 'Vance',
        email: 'karen.vance@gmail.com',
        title: 'Growth Analyst',
      },
      note: 'Commented on 2027 agentic GTM post.',
      auto_enrich: false,
    });
    assert.equal(firstCap.status, 201, `Expected 201 on first GTM capture: ${JSON.stringify(firstCap.json)}`);
    assert.equal(firstCap.json.origin_bucket, 'linkedin_post_engager');
    assert.equal(firstCap.json.origin_locked, false);
    assert.equal(firstCap.json.router.motion_lane, 'LOW');

    // Second touch from a DIFFERENT bucket must NEVER overwrite origin_bucket and promotes dynamically to HIGH
    const secondCap = await api('POST', '/v1/gtm/capture', {
      origin_bucket: 'pricing_estimator',
      event_type: 'completed_pricing_calculator',
      source_url: 'https://www.archwayai.com/pricing',
      person: {
        first_name: 'Karen',
        last_name: 'Vance',
        email: 'karen.vance@gmail.com',
        title: 'VP of Revenue Operations',
      },
      company: {
        name: 'Vance Cloud',
        domain: 'vancecloud.io',
        industry: 'SaaS',
      },
      estimated_budget_cents: 6_500_000,
      auto_enrich: false,
    });
    assert.equal(secondCap.status, 201, `Expected 201 on second GTM capture: ${JSON.stringify(secondCap.json)}`);
    assert.equal(secondCap.json.origin_bucket, 'linkedin_post_engager', 'Immutable origin_bucket must not be overwritten');
    assert.equal(secondCap.json.origin_locked, true);
    assert.equal(secondCap.json.distinct_bucket_count, 2);
    assert.equal(secondCap.json.router.motion_lane, 'HIGH');
    assert.equal(secondCap.json.router.promoted, true);
    assert.equal(secondCap.json.proposal_queued, true);
    const scored = events.emitted.find(({ event }) =>
      event.event_name === 'crm_lead_scored_v1' && event.properties.person_id === secondCap.json.person.id);
    assert.equal(scored.event.properties.simulated, false);
    assert.equal(scored.event.properties.score, secondCap.json.router.total_score);

    // Outcome feedback must agree with the closed pipeline state.
    const lossDeal = await api('POST', '/v1/objects/deal/records', {
      title: 'Closed lost opportunity', stage_slug: 'closed_lost', status: 'lost',
    });
    assert.equal(lossDeal.status, 201);
    const lossId = lossDeal.json.record.id;
    assert.equal((await api('POST', `/v1/deals/${lossId}/outcome`, { deal_outcome: 'won' })).status, 409);
    const outcomeRes = await api('POST', `/v1/deals/${lossId}/outcome`, {
      deal_outcome: 'lost',
      reason_for_loss: 'Buyer locked into a 2-year Salesforce renewal until Q4 2027.',
      origin_bucket: 'linkedin_dm',
      competitor: 'Salesforce',
      time_in_motion_days: 27,
    });
    assert.equal(outcomeRes.status, 200, `Expected 200 recording deal outcome: ${JSON.stringify(outcomeRes.json)}`);
    assert.equal(outcomeRes.json.return_stroke.deal_outcome, 'lost');
    assert.equal(outcomeRes.json.return_stroke.origin_bucket, 'linkedin_dm');
    assert.equal(outcomeRes.json.return_stroke.time_in_motion_days, 27);

    const originReport = await api('GET', '/v1/analytics/origin-buckets');
    assert.equal(originReport.status, 200, `Expected 200 loading origin-bucket ROI: ${JSON.stringify(originReport.json)}`);
    assert.ok(originReport.json.origin_buckets.motion_lanes.total_routed >= 1);
    assert.ok(originReport.json.origin_buckets.motion_lanes.promoted_count >= 1);
    assert.ok(
      originReport.json.origin_buckets.recent_loss_reasons.some((r) =>
        String(r.reason_for_loss).includes('2-year Salesforce renewal'),
      ),
    );

    // Active rows beyond all three former sample limits must contribute to the same report.
    const largeOrg = `gtm_${Date.now()}`;
    await withOrgTx(appPool, largeOrg, async client => {
      await client.query(`INSERT INTO crm_companies (org_id, name, custom_fields)
        SELECT $1, 'Firm ' || i, '{"origin_bucket":"referral"}'::jsonb FROM generate_series(1,301) i`, [largeOrg]);
      await client.query(`INSERT INTO crm_people (org_id, company_id)
        SELECT $1, id FROM crm_companies ORDER BY name`, [largeOrg]);
      await client.query(`INSERT INTO crm_people (org_id) SELECT $1 FROM generate_series(1,200)`, [largeOrg]);
      await client.query(`INSERT INTO crm_deals (org_id, title, status, currency, amount_cents)
        SELECT $1, 'Sale ' || i, 'won', 'EUR', 1000 FROM generate_series(1,401) i`, [largeOrg]);
      await client.query(`INSERT INTO crm_fx_rates (org_id, from_currency, to_currency, rate_micros)
        VALUES ($1,'EUR','USD',1200000)`, [largeOrg]);
    });
    const full = await api('GET', '/v1/analytics/origin-buckets', undefined, { orgId: largeOrg });
    assert.equal(full.status, 200, JSON.stringify(full.json));
    const { totals, buckets } = full.json.origin_buckets;
    assert.equal(totals.total_leads, 501);
    assert.equal(buckets.find(b => b.bucket === 'referral').leads_count, 301);
    assert.equal(totals.total_won_deals, 401);
    assert.equal(totals.total_won_revenue_cents, 401 * 1200);

    // Only deals with the same status contribute to a monetary measure.
    const mixedOrg = 'org_p2_mixed_revenue';
    await withOrgTx(appPool, mixedOrg, client => client.query(
      `INSERT INTO crm_deals (org_id, title, status, currency, amount_cents, probability_bps)
       VALUES ($1, 'First', 'open', 'GBP', 5000, 2000), ($1, 'Second', 'open', 'USD', 10000, 5000),
              ($1, 'Third', 'won', 'GBP', 700, 10000)`, [mixedOrg],
    ));
    const mixedRevenue = await api('GET', '/v1/analytics/revenue', undefined, { orgId: mixedOrg });
    assert.equal(mixedRevenue.status, 200);
    const mixedMeasures = mixedRevenue.json.measures;
    assert.equal(mixedMeasures.deals_created, 3);
    assert.equal(mixedMeasures.open_pipeline_cents, null);
    assert.equal(mixedMeasures.weighted_pipeline_cents, null);
    assert.equal(mixedMeasures.closed_won_revenue_cents, 700);

    // 5g. Wave R: Closed-Lost Revival Radar, Revival Proposal Queue & Zero-PII Evidence Drop under FORCE RLS
    const revivalComp = await api('POST', '/v1/objects/company/records', {
      name: 'Revival Window Co',
      domain: 'revivalwindow.io',
    });
    assert.equal(revivalComp.status, 201);
    const revivalDeal = await api('POST', '/v1/objects/deal/records', {
      title: 'Revival Window Enterprise Pilot',
      stage_slug: 'closed_lost', status: 'lost',
      company_id: revivalComp.json.record.id,
      amount_cents: 4_500_000,
    });
    assert.equal(revivalDeal.status, 201);
    const revivalDealId = revivalDeal.json.record.id;
    const revivalOutcome = await api('POST', `/v1/deals/${revivalDealId}/outcome`, {
      deal_outcome: 'lost',
      reason_for_loss: 'Budget freeze until Q3 2027 board approval.',
      origin_bucket: 'linkedin_post_engager',
      competitor: 'HubSpot',
      time_in_motion_days: 22,
    });
    assert.equal(revivalOutcome.status, 200);

    const revivalRes = await api('GET', '/v1/analytics/revival-radar');
    assert.equal(revivalRes.status, 200, `Expected 200 loading revival radar: ${JSON.stringify(revivalRes.json)}`);
    assert.ok(revivalRes.json.revival_radar.total_revivable_deals >= 1);
    assert.ok(
      revivalRes.json.revival_radar.items.some((item) => item.deal_id === revivalDealId && item.timing_confidence === 'high'),
    );

    const queueRevivals = await api('POST', '/v1/revivals/queue-proposals', { deal_ids: [revivalDealId], max_count: 3 });
    assert.equal(queueRevivals.status, 200, `Expected 200 queueing revival proposals: ${JSON.stringify(queueRevivals.json)}`);
    assert.equal(queueRevivals.json.queued, 1);

    const evidenceRes = await api('POST', '/v1/reports/evidence-drop', { quarter: '2026-Q4' });
    assert.equal(evidenceRes.status, 200, `Expected 200 generating zero-PII evidence drop: ${JSON.stringify(evidenceRes.json)}`);
    assert.equal(evidenceRes.json.evidence_drop.zero_pii_verified, true);
    assert.ok(evidenceRes.json.evidence_drop.loss_themes.length >= 1);
    assert.doesNotMatch(evidenceRes.json.evidence_drop.markdown, /karen\.vance@gmail\.com|Revival Window Co/i);

    // 5h. Wave S: Living Account GTM Journey Brief & Manual Motion-Lane Promotion under FORCE RLS
    const journeyRes = await api('GET', `/v1/records/deal/${revivalDealId}/gtm-journey`);
    assert.equal(journeyRes.status, 200, `Expected 200 loading GTM journey: ${JSON.stringify(journeyRes.json)}`);
    assert.equal(journeyRes.json.journey.origin_bucket, 'linkedin_post_engager');
    assert.equal(journeyRes.json.journey.return_stroke.deal_outcome, 'lost');

    const promoteRes = await api('POST', `/v1/records/company/${revivalComp.json.record.id}/promote-lane`, {
      target_lane: 'HIGH',
      reason: 'Founder requested live 15-minute Collison install walkthrough.',
    });
    assert.equal(promoteRes.status, 200, `Expected 200 promoting lane: ${JSON.stringify(promoteRes.json)}`);
    assert.equal(promoteRes.json.motion_lane, 'HIGH');
    assert.equal(promoteRes.json.promoted, true);
    assert.equal(promoteRes.json.proposal_queued, true);

    const bJourney = await api('GET', `/v1/records/deal/${revivalDealId}/gtm-journey`, undefined, { orgId: 'org_p2_b' });
    assert.equal(bJourney.status, 404, 'Cross-tenant GTM journey read must fail closed under FORCE RLS');

    // 5i. Wave T: Buying Committee Multi-Threading Gaps, GTM Knowledge Dreaming & Live Buyer Journey Simulator
    const threadComp = await api('POST', '/v1/objects/company/records', {
      name: 'Single Thread Enterprise Co',
      domain: 'singlethread.io',
    });
    assert.equal(threadComp.status, 201);
    const threadDeal = await api('POST', '/v1/objects/deal/records', {
      title: 'Single Thread Enterprise Expansion',
      company_id: threadComp.json.record.id,
      amount_cents: 6_000_000,
      stage_slug: 'sample_review',
    });
    assert.equal(threadDeal.status, 201);
    const threadDealId = threadDeal.json.record.id;

    const threadRes = await api('GET', '/v1/analytics/threading-gaps?min_amount_cents=2500000');
    assert.equal(threadRes.status, 200, `Expected 200 loading threading gaps: ${JSON.stringify(threadRes.json)}`);
    assert.ok(threadRes.json.threading_gaps.single_threaded_count >= 1);
    assert.ok(
      threadRes.json.threading_gaps.gaps.some((g) => g.deal_id === threadDealId && g.severity === 'high'),
      'Expected high-severity threading gap on $60k single-threaded negotiation deal',
    );

    const queueThreadRes = await api('POST', '/v1/analytics/threading-gaps/queue-proposals', {
      deal_ids: [threadDealId],
      max_count: 3,
    });
    assert.equal(queueThreadRes.status, 200, `Expected 200 queueing multi-thread drafts: ${JSON.stringify(queueThreadRes.json)}`);
    assert.equal(queueThreadRes.json.queued, 1);

    const dreamPreview = await api('POST', '/v1/gtm/dream', { apply: false });
    assert.equal(dreamPreview.status, 200, `Expected 200 previewing GTM dreaming: ${JSON.stringify(dreamPreview.json)}`);
    assert.equal(dreamPreview.json.applied, false);
    assert.equal(dreamPreview.json.proposal.target_path, 'knowledge/workspace/gtm-learnings.md');
    assert.equal(dreamPreview.json.proposal.changed, true);

    const dreamApply = await api('POST', '/v1/gtm/dream', { apply: true });
    assert.equal(dreamApply.status, 200, `Expected 200 applying GTM dreaming: ${JSON.stringify(dreamApply.json)}`);
    assert.equal(dreamApply.json.applied, true);
    assert.ok(dreamApply.json.file);

    const simRes = await api('POST', '/v1/gtm/simulate-journey', {
      company_name: 'Simulated GTM Smoke Co',
    });
    assert.equal(simRes.status, 201, `Expected 201 running buyer journey simulator: ${JSON.stringify(simRes.json)}`);
    assert.equal(simRes.json.origin_bucket, 'linkedin_post_engager');
    assert.equal(simRes.json.origin_locked, true);
    assert.equal(simRes.json.motion_lane, 'HIGH');
    assert.equal(simRes.json.promoted, true);
    assert.equal(simRes.json.proposal_queued, true);
    assert.equal(simRes.json.steps.length, 3);
    assert.equal(simRes.json.notification_status, 'dispatched');
    assert.ok(events.emitted.some(({ event }) =>
      event.event_name === 'crm_lead_scored_v1' && event.properties.person_id === simRes.json.person_id &&
      event.properties.simulated === true));

    // 5j. Wave U: Multi-Inbox Sequence Rotation, Morning GTM Command Sweep & Unified Executive Digest under FORCE RLS
    const mbRotA = await api('POST', '/v1/mailboxes', {
      email_address: 'marcus.rotate@archwayai.com',
      provider: 'm365',
      connect_binding_ref: 'connect:m365/rep-marcus',
      privacy_tier: 'full_content',
      daily_send_cap: 40,
    });
    assert.equal(mbRotA.status, 201, `Expected 201 creating rotation mailbox A: ${JSON.stringify(mbRotA.json)}`);
    const mbRotB = await api('POST', '/v1/mailboxes', {
      email_address: 'priya.rotate@archwayai.com',
      provider: 'gmail',
      connect_binding_ref: 'connect:google-workspace/rep-priya',
      privacy_tier: 'full_content',
      daily_send_cap: 40,
    });
    assert.equal(mbRotB.status, 201, `Expected 201 creating rotation mailbox B: ${JSON.stringify(mbRotB.json)}`);

    const seqTpl = await api('POST', '/v1/sequence-templates', {
      slug: 'wave_u_rotation_test',
      name: 'Wave U Multi-Inbox Rotation Test',
      stop_on_reply: true,
      stop_on_deal_close: true,
      steps: [
        { delay_days: 0, subject: 'Hello {{first_name}}', body_template: 'Quick intro for {{company_name}}.' },
        { delay_days: 3, subject: 'Follow-up {{first_name}}', body_template: 'Checking back in.' },
      ],
    });
    assert.equal(seqTpl.status, 201, `Expected 201 creating sequence template: ${JSON.stringify(seqTpl.json)}`);

    const rotP1 = await api('POST', '/v1/objects/person/records', {
      first_name: 'Rot',
      last_name: 'One',
      email: 'rot.one@waveu.io',
    });
    const rotP2 = await api('POST', '/v1/objects/person/records', {
      first_name: 'Rot',
      last_name: 'Two',
      email: 'rot.two@waveu.io',
    });
    assert.equal(rotP1.status, 201);
    assert.equal(rotP2.status, 201);

    const preview = await api('POST', '/v1/cadences/preview-batch', {
      sequence_slug: 'wave_u_rotation_test',
      person_ids: [rotP1.json.record.id, rotP2.json.record.id],
    });
    assert.equal(preview.status, 200);
    assert.deepEqual(new Set(preview.json.assigned), new Set([rotP1.json.record.id, rotP2.json.record.id]));

    const confirmation = {
      template_id: preview.json.template_id,
      template_revision: preview.json.template_revision,
    };
    assert.equal(confirmation.template_id, seqTpl.json.template.id);
    assert.ok(confirmation.template_revision);

    const batchEnroll = await api('POST', '/v1/cadences/enroll-batch', {
      ...confirmation,
      sequence_slug: 'wave_u_rotation_test',
      person_ids: [rotP1.json.record.id, rotP2.json.record.id],
    });
    assert.equal(batchEnroll.status, 201, `Expected 201 on multi-inbox batch enroll: ${JSON.stringify(batchEnroll.json)}`);
    assert.equal(batchEnroll.json.enrolled_count, 2);
    assert.equal(
      new Set(batchEnroll.json.enrolled.map((e) => e.mailbox_id)).size,
      2,
      'Expected round-robin rotation across both active mailboxes',
    );

    const batchReplay = await api('POST', '/v1/cadences/enroll-batch', {
      ...confirmation,
      sequence_slug: 'wave_u_rotation_test',
      person_ids: [rotP1.json.record.id],
    });
    assert.equal(batchReplay.status, 201);
    assert.equal(batchReplay.json.enrolled_count, 0);
    assert.equal(batchReplay.json.skipped[0]?.reason, 'ALREADY_ENROLLED');

    const cadList = await api('GET', '/v1/cadences');
    assert.equal(cadList.status, 200);
    assert.ok(cadList.json.health.active >= 2);

    const sweepRes = await api('POST', '/v1/gtm/command-sweep', { dry_run: false });
    assert.equal(sweepRes.status, 200, `Expected 200 running GTM command sweep: ${JSON.stringify(sweepRes.json)}`);
    assert.ok(sweepRes.json.sweep.counts.single_threaded_deals >= 1);
    assert.ok(sweepRes.json.sweep.cadence_health.active >= 2);
    assert.ok(Array.isArray(sweepRes.json.sweep.top_actions) && sweepRes.json.sweep.top_actions.length >= 1);

    const waveUExecDigest = await api('POST', '/v1/reports/executive-digest', { quarter: '2026-Q4' });
    assert.equal(waveUExecDigest.status, 200, `Expected 200 generating unified executive digest: ${JSON.stringify(waveUExecDigest.json)}`);
    assert.ok(waveUExecDigest.json.digest.gtm_command_center.single_threaded_deals >= 1);
    assert.match(waveUExecDigest.json.digest.markdown, /GTM Command Center/);

    await withOrgTx(appPool, 'org_p2_a', async client => {
      await client.query("UPDATE public.crm_cadence_runs SET status = 'paused' WHERE id = $1", [batchEnroll.json.enrolled[1].run_id]);
      await client.query(
        `INSERT INTO public.crm_cadence_runs (org_id, cadence_slug, mailbox_id, person_id, status, started_by, started_at)
         SELECT org_id, 'unrelated', mailbox_id, person_id, 'completed', started_by, started_at + interval '1 day'
         FROM public.crm_cadence_runs CROSS JOIN generate_series(1, 101) WHERE id = $1`,
        [batchEnroll.json.enrolled[0].run_id],
      );
    });
    for (const endpoint of ['preview-batch', 'enroll-reviewed']) {
      const older = await api('POST', '/v1/cadences/' + endpoint, {
        ...confirmation, sequence_slug: 'wave_u_rotation_test',
        person_ids: [rotP1.json.record.id, rotP2.json.record.id],
      });
      assert.equal(older.status, endpoint === 'preview-batch' ? 200 : 201);
      assert.deepEqual(older.json.skipped.map(row => row.reason), ['ALREADY_ENROLLED', 'ALREADY_ENROLLED']);
    }

    await t.test('replayed automation and MCP calls leave one open run each', async t => {
      const person = rotP1.json.record.id;
      const trigger = 'crm_test_enroll';
      const title = 'Enrollment replay processed';
      const rule = await api('POST', '/v1/playbook-rules', {
        slug: 'rule_replay', name: 'Enrollment replay', trigger_event: trigger,
        actions_json: [
          { type: 'enroll_cadence', cadence_slug: 'rule_intro' },
          { type: 'create_task', title },
        ],
      });
      assert.equal(rule.status, 201);
      for (const count of [1, 2]) {
        await events.emit('org_p2_a', trigger, { person_id: person });
        await t.waitFor(async () => {
          const tasks = await withOrgTx(appPool, 'org_p2_a', client =>
            client.query('SELECT id FROM public.crm_tasks WHERE title = $1', [title]));
          assert.equal(tasks.rowCount, count);
        }, { timeout: 5000 });
      }

      const enroll = id => api('POST', '/v1/mcp', {
        jsonrpc: '2.0', id, method: 'tools/call',
        params: { name: 'crm_enroll_cadence', arguments: {
          person_id: person, mailbox_id: mbRotA.json.mailbox.id, cadence_slug: 'mcp_intro',
          steps: [{ subject: 'Welcome', body_text: 'Hello.' }],
        } },
      });
      const first = await enroll(1);
      assert.equal(first.status, 200);
      assert.equal(first.json.result.structuredContent.run.cadence_slug, 'mcp_intro');
      const replay = await enroll(2);
      assert.equal(replay.status, 200);
      assert.equal(replay.json.result.isError, true);
      assert.equal(JSON.parse(replay.json.result.content[0].text).code, 'ALREADY_ENROLLED');
      const open = await withOrgTx(appPool, 'org_p2_a', client => client.query(
        `SELECT cadence_slug FROM public.crm_cadence_runs
         WHERE person_id = $1 AND cadence_slug IN ('rule_intro', 'mcp_intro')
           AND status IN ('active', 'paused') ORDER BY cadence_slug`, [person],
      ));
      assert.deepEqual(open.rows.map(row => row.cadence_slug), ['mcp_intro', 'rule_intro']);
    });

    await t.test('Inbox, Directory and batch share a locked template and one open run per person', async () => {
      const template = {
        slug: 'intro_', name: 'Intro',
        steps: [{ delay_days: 0, subject: 'Welcome', body_template: 'Hello.' }],
      };
      const save = async fields => {
        const result = await api('POST', '/v1/sequence-templates', { ...template, ...fields });
        assert.equal(result.status, 201);
        return result.json.template;
      };
      const original = await save({});
      const inbox = await api('GET', '/v1/inbox/bootstrap');
      assert.equal(inbox.status, 200);
      const selected = inbox.json.sequence_templates.find(row => row.id === original.id);
      assert.ok(selected.template_revision);
      const saved = {
        sequence_slug: selected.slug, template_id: selected.id, template_revision: selected.template_revision,
      };
      const single = (person, fields = {}) => api('POST', '/v1/cadences/enroll', {
        ...saved, mailbox_id: mbRotA.json.mailbox.id, person_id: person.id, ...fields,
      });
      const batch = person => api('POST', '/v1/cadences/enroll-batch', { ...saved, person_ids: [person.id] });
      const first = rotP1.json.record;
      const second = rotP2.json.record;
      const directory = await single(first, { cadence_slug: 'intro' });
      assert.equal(directory.status, 201);
      assert.equal(directory.json.run.cadence_slug, 'intro_');
      const retry = await single(first);
      assert.equal(retry.status, 409);
      assert.equal(retry.json.error.code, 'ALREADY_ENROLLED');
      const replay = await batch(first);
      assert.equal(replay.status, 201);
      assert.equal(replay.json.enrolled_count, 0);
      assert.equal(replay.json.skipped[0].reason, 'ALREADY_ENROLLED');

      const [one, many] = await Promise.all([single(second, { cadence_slug: 'intro' }), batch(second)]);
      assert.equal(many.status, 201);
      if (one.status === 201) {
        assert.equal(one.json.run.cadence_slug, 'intro_');
        assert.equal(many.json.enrolled_count, 0);
        assert.equal(many.json.skipped[0].reason, 'ALREADY_ENROLLED');
      } else {
        assert.equal(one.status, 409);
        assert.equal(one.json.error.code, 'ALREADY_ENROLLED');
        assert.equal(many.json.enrolled_count, 1);
      }

      const rejectStale = async () => {
        const result = await single(first);
        assert.equal(result.status, 409);
        assert.equal(result.json.error.code, 'CADENCE_TEMPLATE_CHANGED');
      };
      for (const fields of [
        { steps: [{ ...template.steps[0], subject: 'Changed' }] }, { status: 'paused' }, { status: 'archived' },
      ]) {
        await save(fields);
        await rejectStale();
      }
      assert.equal((await api('DELETE', '/v1/sequence-templates/intro_')).status, 200);
      await rejectStale();
      assert.notEqual((await save({})).id, selected.id);
      await rejectStale();

      const open = await withOrgTx(appPool, 'org_p2_a', client => client.query(
        `SELECT person_id, cadence_slug FROM public.crm_cadence_runs
         WHERE cadence_slug IN ('intro', 'intro_') AND status IN ('active', 'paused') ORDER BY person_id`,
      ));
      assert.deepEqual(open.rows, [first.id, second.id].sort().map(person_id => ({ person_id, cadence_slug: 'intro_' })));
    });

    await t.test('historical active and paused enrollments block single and batch duplicates', async () => {
      const people = [];
      for (const status of ['active', 'paused']) {
        const res = await api('POST', '/v1/objects/person/records', { first_name: status, email: status + '@legacy.example' });
        assert.equal(res.status, 201);
        people.push(res.json.record.id);
      }
      const save = async (slug, status = 'active') => {
        const res = await api('POST', '/v1/sequence-templates', {
          slug, status, name: slug, steps: [{ delay_days: 0, subject: 'Welcome', body_template: 'Hello.' }],
        });
        assert.equal(res.status, 201);
      };
      const seed = alias => withOrgTx(appPool, 'org_p2_a', client => client.query(
        `INSERT INTO public.crm_cadence_runs (org_id, cadence_slug, mailbox_id, person_id, status, started_by)
         VALUES ('org_p2_a', $1, $2, $3, 'active', 'alice'), ('org_p2_a', $1, $2, $4, 'paused', 'alice')`,
        [alias, mbRotA.json.mailbox.id, ...people],
      ));
      const blocked = async (sequence_slug, reason) => {
        const preview = await api('POST', '/v1/cadences/preview-batch', { sequence_slug, person_ids: people });
        assert.equal(preview.status, 200);
        assert.deepEqual(preview.json.assigned, []);
        assert.deepEqual(preview.json.skipped.map(row => row.reason), [reason, reason]);
        const { template_id, template_revision } = preview.json;
        const saved = { sequence_slug, template_id, template_revision };
        for (const person_id of people) {
          const single = await api('POST', '/v1/cadences/enroll', { ...saved, person_id, mailbox_id: mbRotA.json.mailbox.id });
          assert.equal(single.status, 409);
          assert.equal(single.json.error.code, reason);
        }
        for (const endpoint of ['enroll-batch', 'enroll-reviewed']) {
          const batch = await api('POST', '/v1/cadences/' + endpoint, { ...saved, person_ids: people });
          assert.equal(batch.status, 201);
          assert.equal(batch.json.enrolled_count, 0);
          assert.deepEqual(batch.json.skipped.map(row => row.reason), [reason, reason]);
        }
      };
      await seed('intro');
      await blocked('intro_', 'ALREADY_ENROLLED');
      const long = 'a'.repeat(63);
      await save(long);
      await seed(long.slice(0, 62));
      await blocked(long, 'ALREADY_ENROLLED');
      await save('intro', 'archived');
      await blocked('intro_', 'CADENCE_LEGACY_ALIAS_AMBIGUOUS');
      await save(long.slice(0, 62) + 'b', 'paused');
      await blocked(long, 'CADENCE_LEGACY_ALIAS_AMBIGUOUS');
      const stored = await withOrgTx(appPool, 'org_p2_a', client => client.query(
        'SELECT cadence_slug FROM public.crm_cadence_runs WHERE person_id = ANY($1::uuid[]) ORDER BY cadence_slug', [people],
      ));
      assert.deepEqual(stored.rows.map(row => row.cadence_slug), [long.slice(0, 62), long.slice(0, 62), 'intro', 'intro']);
    });

    await t.test('concurrent detached requests create one open run until it completes', async () => {
      const person = rotP1.json.record.id;
      const enroll = person_id => api('POST', '/v1/cadences/enroll', {
        person_id, mailbox_id: mbRotA.json.mailbox.id, cadence_slug: 'detached_intro',
        steps: [{ subject: 'Hi', body_text: 'Welcome.' }],
      });
      const attempts = await Promise.all([enroll(person), enroll(person.toUpperCase())]);
      assert.deepEqual(attempts.map(row => row.status).sort(), [201, 409]);
      assert.equal(attempts.find(row => row.status === 409).json.error.code, 'ALREADY_ENROLLED');
      const run = attempts.find(row => row.status === 201).json.run;
      const changeStatus = status => withOrgTx(appPool, 'org_p2_a', client => client.query(
        'UPDATE public.crm_cadence_runs SET status = $1 WHERE id = $2', [status, run.id],
      ));
      await changeStatus('paused');
      const replay = await enroll(person);
      assert.equal(replay.status, 409);
      assert.equal(replay.json.error.code, 'ALREADY_ENROLLED');
      assert.equal((await enroll(rotP2.json.record.id)).status, 201);
      await changeStatus('completed');
      assert.equal((await enroll(person)).status, 201);
      const stored = await withOrgTx(appPool, 'org_p2_a', client => client.query(
        `SELECT status FROM public.crm_cadence_runs
         WHERE person_id = $1 AND cadence_slug = 'detached_intro' ORDER BY status`, [person],
      ));
      assert.deepEqual(stored.rows.map(row => row.status), ['active', 'completed']);
    });

    await t.test('hyphenated templates cannot be created, updated, previewed or enrolled', async () => {
      const template = {
        slug: 'intro-test', name: 'Legacy intro', steps: [{ delay_days: 0, subject: 'Hi', body_template: 'Hello' }],
      };
      const reject = async (path, body) => {
        const res = await api('POST', path, body);
        assert.equal(res.status, 422);
        assert.equal(res.json.error.code, 'INVALID_CADENCE_SLUG');
      };
      await reject('/v1/sequence-templates', template);
      await withOrgTx(appPool, 'org_p2_a', client => client.query(
        `INSERT INTO public.crm_sequence_templates (org_id, slug, name, steps_json, created_by)
         VALUES ('org_p2_a', $1, $2, $3, 'alice')`,
        [template.slug, template.name, JSON.stringify(template.steps)],
      ));
      await reject('/v1/sequence-templates', { ...template, name: 'Changed' });
      const catalog = await api('GET', '/v1/sequence-templates');
      const legacy = catalog.json.templates.find(row => row.slug === template.slug);
      assert.equal(legacy.name, template.name);
      const saved = { sequence_slug: legacy.slug, template_id: legacy.id, template_revision: legacy.template_revision };
      for (const endpoint of ['preview-batch', 'enroll-batch', 'enroll-reviewed']) {
        await reject('/v1/cadences/' + endpoint, { ...saved, person_ids: [rotP1.json.record.id] });
      }
      await reject('/v1/cadences/enroll', { ...saved, person_id: rotP1.json.record.id, mailbox_id: mbRotA.json.mailbox.id });
    });

    // 5k. Wave V: Capture Idempotency (HTTP + Durable Postgres submission_id), Consumer-Domain Hygiene & Execution-Time Commercial Eligibility Interlock
    const idemKey = 'wave-v-capture-idem-001';
    const subId = 'wave-v-capture-sub-001';
    const capturePayload = {
      origin_bucket: 'pricing_estimator',
      event_type: 'completed_pricing_calculator',
      submission_id: subId,
      person: {
        first_name: 'Devon',
        last_name: 'Idem',
        email: 'devon.idem@gmail.com',
        title: 'Head of Ops',
      },
      company: {
        name: 'Devon Consulting',
        domain: 'gmail.com',
      },
      auto_enrich: false,
    };
    const idemFirst = await api('POST', '/v1/gtm/capture', capturePayload, {
      headers: { 'idempotency-key': idemKey },
    });
    assert.equal(idemFirst.status, 201, `Expected 201 on first idempotent capture: ${JSON.stringify(idemFirst.json)}`);
    assert.equal(idemFirst.json.deduplicated, false);
    assert.equal(idemFirst.json.company.domain_norm, null, 'Consumer domain gmail.com must not be stored as company domain_norm');
    const firstCaptureCount = idemFirst.json.capture_event_count;

    // Layer 1: same Idempotency-Key header replays cached response without side effects
    const idemHeaderReplay = await api('POST', '/v1/gtm/capture', capturePayload, {
      headers: { 'idempotency-key': idemKey },
    });
    assert.equal(idemHeaderReplay.status, 201);
    assert.equal(idemHeaderReplay.json.capture_event_count, firstCaptureCount);

    // Layer 2: fresh transport key (simulating cross-replica / post-restart retry) deduplicates durably via Postgres submission_id
    const idemRetry = await api('POST', '/v1/gtm/capture', capturePayload, {
      headers: { 'idempotency-key': 'wave-v-capture-idem-002' },
    });
    assert.equal(idemRetry.status, 200, `Expected 200 durable submission_id replay: ${JSON.stringify(idemRetry.json)}`);
    assert.equal(idemRetry.json.deduplicated, true);
    assert.equal(idemRetry.json.notification_status, 'skipped');
    assert.equal(idemRetry.json.capture_event_count, firstCaptureCount);

    const devonCompanies = await api('POST', '/v1/objects/company/query', {
      filter: { op: 'eq', field: 'name', value: 'Devon Consulting' },
    });
    assert.equal(devonCompanies.json.rows.length, 1, 'Consumer-domain retry must not create duplicate company rows');

    // Commercial eligibility: existing customer & critical Helpdesk escalation suppressed at enrollment
    const custComp = await api('POST', '/v1/objects/company/records', {
      name: 'Paying Customer Co',
      domain: 'payingcustomer.io',
      lifecycle_stage: 'customer',
      arr_cents: 12_000_000,
    });
    assert.equal(custComp.status, 201);
    const custPerson = await api('POST', '/v1/objects/person/records', {
      first_name: 'Clara',
      last_name: 'Customer',
      email: 'clara@payingcustomer.io',
      company_id: custComp.json.record.id,
    });
    assert.equal(custPerson.status, 201);

    const escComp = await api('POST', '/v1/objects/company/records', {
      name: 'Escalated Support Co',
      domain: 'escalatedsupport.io',
    });
    assert.equal(escComp.status, 201);
    const escPerson = await api('POST', '/v1/objects/person/records', {
      first_name: 'Evan',
      last_name: 'Support',
      email: 'evan@escalatedsupport.io',
      company_id: escComp.json.record.id,
    });
    assert.equal(escPerson.status, 201);
    const escTicket = await api('POST', '/v1/estate/helpdesk/ticket', {
      ticket_id: 'HD-WAVEV-991',
      contact_email: 'evan@escalatedsupport.io',
      subject: 'Production SSO outage blocking onboarding',
      priority: 'urgent',
      status: 'escalated',
    });
    assert.equal(escTicket.status, 200, `Expected 200 syncing urgent Helpdesk escalation: ${JSON.stringify(escTicket.json)}`);

    const guardBatch = await api('POST', '/v1/cadences/enroll-batch', {
      ...confirmation,
      sequence_slug: 'wave_u_rotation_test',
      person_ids: [custPerson.json.record.id, escPerson.json.record.id],
    });
    assert.equal(guardBatch.status, 201, `Expected 201 on guarded batch enroll: ${JSON.stringify(guardBatch.json)}`);
    assert.equal(guardBatch.json.enrolled_count, 0);
    const guardReasons = new Map(guardBatch.json.skipped.map((s) => [s.person_id, s.reason]));
    assert.equal(guardReasons.get(custPerson.json.record.id), 'EXISTING_CUSTOMER_SUPPRESSED');
    assert.equal(guardReasons.get(escPerson.json.record.id), 'OPEN_CRITICAL_SUPPORT_ESCALATION');

    // Execution-time revalidation: prospect enrolled BEFORE conversion pauses automatically when company becomes customer
    const convComp = await api('POST', '/v1/objects/company/records', {
      name: 'Converts Mid Sequence Co',
      domain: 'convertsmidseq.io',
      lifecycle_stage: 'lead',
    });
    assert.equal(convComp.status, 201);
    const convPerson = await api('POST', '/v1/objects/person/records', {
      first_name: 'Nora',
      last_name: 'Converts',
      email: 'nora@convertsmidseq.io',
      company_id: convComp.json.record.id,
    });
    assert.equal(convPerson.status, 201);
    const enrollConverted = () => api('POST', '/v1/cadences/enroll-batch', {
      ...confirmation,
      sequence_slug: 'wave_u_rotation_test',
      person_ids: [convPerson.json.record.id],
    });
    const attempts = await Promise.all([enrollConverted(), enrollConverted()]);
    assert.deepEqual(attempts.map(result => result.status), [201, 201]);
    assert.deepEqual(attempts.map(result => result.json.enrolled_count).sort(), [0, 1]);
    assert.equal(attempts.flatMap(result => result.json.skipped)[0].reason, 'ALREADY_ENROLLED');
    const convEnroll = attempts.find(result => result.json.enrolled_count === 1);
    const convRunId = convEnroll.json.enrolled[0].run_id;

    // Convert company to paying customer AFTER enrollment
    const convPatch = await api('PATCH', `/v1/objects/company/records/${convComp.json.record.id}`, {
      lifecycle_stage: 'customer',
      arr_cents: 8_400_000,
    });
    assert.equal(convPatch.status, 200);

    const convAdvance = await api('POST', `/v1/cadences/${convRunId}/advance`, {});
    assert.equal(convAdvance.status, 200, `Expected 200 advancing converted-customer run: ${JSON.stringify(convAdvance.json)}`);
    assert.equal(convAdvance.json.outcome, 'paused_existing_customer');

    // 6. Strict Cross-Tenant FORCE RLS Isolation on Phase 2 Tables
    const bMailboxes = await api('GET', '/v1/mailboxes', undefined, { orgId: 'org_p2_b' });
    assert.equal(bMailboxes.json.mailboxes.length, 0);

    const bAnalytics = await api('GET', '/v1/analytics/revenue', undefined, { orgId: 'org_p2_b' });
    assert.equal(bAnalytics.json.measures.deals_created, 0);
    assert.equal(bAnalytics.json.measures.bookings_confirmed, 0);

    const bRenewals = await api('GET', '/v1/analytics/renewals', undefined, { orgId: 'org_p2_b' });
    assert.equal(bRenewals.json.renewals.active_arr_cents, 0);
    const bOriginBuckets = await api('GET', '/v1/analytics/origin-buckets', undefined, { orgId: 'org_p2_b' });
    assert.equal(bOriginBuckets.json.origin_buckets.motion_lanes.total_routed, 0);
    const bRevivals = await api('GET', '/v1/analytics/revival-radar', undefined, { orgId: 'org_p2_b' });
    assert.equal(bRevivals.json.revival_radar.total_revivable_deals, 0);
    const bThreading = await api('GET', '/v1/analytics/threading-gaps', undefined, { orgId: 'org_p2_b' });
    assert.equal(bThreading.json.threading_gaps.gaps.length, 0);
    const bSweep = await api('POST', '/v1/gtm/command-sweep', { dry_run: true }, { orgId: 'org_p2_b' });
    assert.equal(bSweep.status, 200);
    assert.equal(bSweep.json.sweep.counts.single_threaded_deals, 0);
    assert.equal(bSweep.json.sweep.cadence_health.total, 0);
    const bScoring = await api('GET', '/v1/workspace/gtm-scoring', undefined, { orgId: 'org_p2_b' });
    assert.equal(bScoring.json.policy.tier1_min_score, 78);
  } finally {
    await appPool.end();
  }
});

test('historical saved runs block MCP and playbooks and report both ambiguous owners',
  { skip: !ADMIN_URL && !REQUIRE_PG }, async t => {
    assert.ok(ADMIN_URL);
    const admin = createCrmPool(ADMIN_URL);
    try {
      await applyCrmMigrations(admin, { appRole: 'crm_app', appPassword: APP_PW });
    } finally {
      await admin.end();
    }
    const pool = createCrmPool(makeAppUrl(ADMIN_URL));
    t.after(() => pool.end());
    const org = 'legacy_' + crypto.randomUUID();
    const events = new ConnectionsEventEmitter();
    const { app } = createCrmApp({
      repo: new CrmRepository(pool), mail: new SandboxMailTransport(), events,
      auth: { standaloneToken: 'test', defaultOrgId: org },
    });
    const post = async (path, body, status = 201) => {
      const response = await app.request('/v1/' + path, {
        method: 'POST', headers: { authorization: 'Bearer test', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, status);
      return response.json();
    };
    const recipient = await withOrgTx(pool, org, async client => {
      const person = await client.query("INSERT INTO public.crm_people (org_id, first_name) VALUES ($1, 'Pat') RETURNING id", [org]);
      const mailbox = await client.query(
        `INSERT INTO public.crm_mailboxes (org_id, owner_id, email_address, provider)
         VALUES ($1, 'alice', 'rep@legacy.example', 'imap_smtp') RETURNING id`, [org]);
      await client.query(
        `INSERT INTO public.crm_cadence_runs (org_id, cadence_slug, mailbox_id, person_id, status, started_by)
         VALUES ($1, 'intro', $2, $3, 'paused', 'alice')`, [org, mailbox.rows[0].id, person.rows[0].id]);
      return { person_id: person.rows[0].id, mailbox_id: mailbox.rows[0].id };
    });
    const save = slug => post('sequence-templates', {
      slug, name: slug, status: 'active', steps: [{ delay_days: 0, subject: 'Welcome', body_template: 'Hello.' }],
    });
    const blocked = async (slug, reason) => {
      const { result } = await post('mcp', {
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'crm_enroll_cadence', arguments: {
          ...recipient, cadence_slug: slug, steps: [{ subject: 'Welcome', body_text: 'Hello.' }],
        } },
      }, 200);
      assert.equal(result.isError, true);
      assert.equal(JSON.parse(result.content[0].text).code, reason);
      const { template_id, template_revision } = await post('cadences/preview-batch', {
        sequence_slug: slug, person_ids: [recipient.person_id],
      }, 200);
      const single = await post('cadences/enroll', { ...recipient, sequence_slug: slug, template_id, template_revision }, 409);
      assert.equal(single.error.code, reason);
    };
    const trigger = 'crm_legacy_enroll';
    const title = 'Legacy enrollment processed';
    await save('intro_');
    await post('playbook-rules', {
      slug: 'legacy_enroll', name: 'Historical enrollment', trigger_event: trigger,
      actions_json: [{ type: 'enroll_cadence', cadence_slug: 'intro_' }, { type: 'create_task', title }],
    });
    const playbook = async count => {
      await events.emit(org, trigger, { person_id: recipient.person_id });
      await t.waitFor(async () => {
        const tasks = await withOrgTx(pool, org, client => client.query('SELECT id FROM public.crm_tasks WHERE title = $1', [title]));
        assert.equal(tasks.rowCount, count);
      }, { timeout: 5000 });
      const runs = await withOrgTx(pool, org, client => client.query('SELECT cadence_slug, status FROM public.crm_cadence_runs'));
      assert.deepEqual(runs.rows, [{ cadence_slug: 'intro', status: 'paused' }]);
    };
    await blocked('intro_', 'ALREADY_ENROLLED');
    await playbook(1);
    await save('intro');
    await blocked('intro', 'CADENCE_LEGACY_ALIAS_AMBIGUOUS');
    await blocked('intro_', 'CADENCE_LEGACY_ALIAS_AMBIGUOUS');
    await playbook(2);
  });
