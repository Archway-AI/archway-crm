import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  withOrgTx,
} from '@archwayai/crm-db';
import {
  GmailWorkspaceAdapter,
  ResendMailTransport,
  SandboxMailTransport,
} from '@archwayai/crm-mail';
import {
  classifyMailDeliveryResult,
  createCrmApp,
  isLoopbackUrl,
  isTruthyFlag,
  resolvePublicServiceUrls,
  synthesizePublicUrls,
  validateHostedPublicUrls,
} from '../dist/index.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

function startShadowSink() {
  const requests = [];
  let seq = 0;
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        seq += 1;
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try {
          body = JSON.parse(rawBody);
        } catch {
          body = rawBody;
        }
        requests.push({ method: req.method, url: req.url, headers: req.headers, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: `shdw_r3_${seq}`, receiptId: `shdw_r3_${seq}` }));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

describe('R3 P0-6: Canonical hosted public URLs & startup non-loopback preflight', () => {
  it('prefers explicit canonical CRM_PORTALS_URL over loopback legacy PORTALS_URL with deprecation note', () => {
    const warnings = [];
    const resolved = resolvePublicServiceUrls(
      {
        CRM_PUBLIC_BASE_URL: 'https://api.example.org/',
        CRM_PUBLIC_API_URL: 'http://127.0.0.1:4201',
        CRM_PORTALS_URL: 'https://portals.example.org/',
        PORTALS_URL: 'http://127.0.0.1:4321',
        CRM_APP_URL: 'https://crm.example.org',
        CRM_APP_PUBLIC_URL: 'http://127.0.0.1:3020',
      },
      { logger: { warn: (msg) => warnings.push(msg) } },
    );

    assert.equal(resolved.publicBaseUrl, 'https://api.example.org');
    assert.equal(resolved.portalsBaseUrl, 'https://portals.example.org');
    assert.equal(resolved.appBaseUrl, 'https://crm.example.org');
    assert.equal(resolved.hostedMode, true);
    assert.equal(warnings.length, 3);
    assert.ok(warnings.some((w) => w.includes('PORTALS_URL') && w.includes('CRM_PORTALS_URL')));

    const preflight = validateHostedPublicUrls(resolved);
    const allUrls = Object.values(preflight);
    assert.equal(allUrls.length, 8);
    for (const u of allUrls) {
      assert.equal(isLoopbackUrl(u), false, `expected non-loopback hosted URL, got ${u}`);
    }
    assert.equal(preflight.quoteBuyerRoom, 'https://portals.example.org/q/preflight_quote_token');
    assert.equal(preflight.quotePdf, 'https://api.example.org/v1/public/quotes/preflight_quote_token/pdf');
    assert.equal(preflight.bookingPortal, 'https://portals.example.org/book/preflight_booking_token');
    assert.equal(preflight.approvalUrl, 'https://crm.example.org/governance?warrant=act_preflight');
    assert.equal(preflight.slackCallback, 'https://api.example.org/v1/public/slack/interactions/org_preflight');
    assert.equal(preflight.unsubscribeUrl, 'https://api.example.org/v1/public/unsubscribe/preflight_unsub_token');
    assert.equal(preflight.oauthRedirectGoogle, 'https://api.example.org/v1/oauth/google/callback');
    assert.equal(preflight.oauthRedirectMicrosoft, 'https://api.example.org/v1/oauth/microsoft/callback');
  });

  it('fails fast when canonical and legacy env vars specify different non-loopback origins', () => {
    assert.throws(
      () =>
        resolvePublicServiceUrls({
          CRM_PORTALS_URL: 'https://portals-a.example.org',
          PORTALS_URL: 'https://portals-b.example.org',
        }),
      /Conflicting CRM_PORTALS_URL .* PORTALS_URL/,
    );
    assert.throws(
      () =>
        resolvePublicServiceUrls({
          CRM_PUBLIC_BASE_URL: 'https://api-a.example.org',
          CRM_PUBLIC_API_URL: 'https://api-b.example.org',
        }),
      /Conflicting CRM_PUBLIC_BASE_URL .* CRM_PUBLIC_API_URL/,
    );
    assert.throws(
      () =>
        resolvePublicServiceUrls({
          CRM_APP_URL: 'https://crm-a.example.org',
          CRM_APP_PUBLIC_URL: 'https://crm-b.example.org',
        }),
      /Conflicting CRM_APP_URL .* CRM_APP_PUBLIC_URL/,
    );
  });

  it('rejects loopback customer/provider URLs in hosted mode unless CRM_ALLOW_LOOPBACK_PUBLIC_URLS=1', () => {
    // Reproduces Astra's exact partial hosted override: API + portals public, app still localhost
    const partialHosted = resolvePublicServiceUrls({
      CRM_PUBLIC_BASE_URL: 'https://api.example.org',
      CRM_PORTALS_URL: 'https://portals.example.org',
      CRM_APP_URL: 'http://127.0.0.1:3020',
    });
    assert.equal(partialHosted.hostedMode, true);
    assert.throws(
      () => validateHostedPublicUrls(partialHosted),
      /approval_url .*127\.0\.0\.1.*CRM_APP_URL/,
    );

    // Rejects localhost, ::1, and 0.0.0.0 in hosted mode
    for (const badPortals of ['http://localhost:4321', 'http://[::1]:4321', 'http://0.0.0.0:4321']) {
      const cfg = resolvePublicServiceUrls({
        CRM_PUBLIC_BASE_URL: 'https://api.example.org',
        CRM_APP_URL: 'https://crm.example.org',
        CRM_PORTALS_URL: badPortals,
      });
      assert.throws(() => validateHostedPublicUrls(cfg), /quote_buyer_room.*booking_portal|loopback/i);
    }

    // Rejects loopback OAuth redirect override in hosted mode
    const hostedOk = resolvePublicServiceUrls({
      CRM_PUBLIC_BASE_URL: 'https://api.example.org',
      CRM_APP_URL: 'https://crm.example.org',
      CRM_PORTALS_URL: 'https://portals.example.org',
    });
    assert.throws(
      () =>
        validateHostedPublicUrls(hostedOk, {
          GOOGLE_OAUTH_REDIRECT_URI: 'http://localhost:4201/v1/oauth/google/callback',
        }),
      /oauth_redirect_google.*GOOGLE_OAUTH_REDIRECT_URI/,
    );

    // Explicit CRM_HOSTED_MODE=1 or true with all loopback fails fast, and isTruthyFlag matches both
    for (const truthyVal of ['1', 'true', 'TRUE', 'yes']) {
      assert.equal(isTruthyFlag(truthyVal), true);
    }
    for (const falsyVal of ['0', 'false', '', undefined]) {
      assert.equal(isTruthyFlag(falsyVal), false);
    }
    for (const hostedVal of ['1', 'true']) {
      const explicitHosted = resolvePublicServiceUrls({
        CRM_HOSTED_MODE: hostedVal,
        CRM_PUBLIC_BASE_URL: 'http://127.0.0.1:4201',
        CRM_APP_URL: 'http://127.0.0.1:3020',
        CRM_PORTALS_URL: 'http://127.0.0.1:4321',
      });
      assert.equal(explicitHosted.hostedMode, true);
      assert.throws(() => validateHostedPublicUrls(explicitHosted), /Hosted public URL preflight failed/);
    }

    // Explicit CRM_ALLOW_LOOPBACK_PUBLIC_URLS=1 permits local override
    const devOverride = resolvePublicServiceUrls({
      CRM_HOSTED_MODE: '1',
      CRM_ALLOW_LOOPBACK_PUBLIC_URLS: '1',
      CRM_PUBLIC_BASE_URL: 'http://127.0.0.1:4201',
      CRM_APP_URL: 'http://127.0.0.1:3020',
      CRM_PORTALS_URL: 'http://127.0.0.1:4321',
    });
    const devUrls = validateHostedPublicUrls(devOverride);
    assert.equal(devUrls.quoteBuyerRoom, 'http://127.0.0.1:4321/q/preflight_quote_token');

    // Local standalone stack (all loopback, NODE_ENV=production like Dockerfile.api, CRM_HOSTED_MODE unset) passes
    const localStandalone = resolvePublicServiceUrls({
      NODE_ENV: 'production',
      CRM_PUBLIC_BASE_URL: 'http://127.0.0.1:4201',
      CRM_APP_URL: 'http://127.0.0.1:3020',
      CRM_PORTALS_URL: 'http://127.0.0.1:4321',
    });
    assert.equal(localStandalone.hostedMode, false);
    const localUrls = validateHostedPublicUrls(localStandalone);
    assert.deepEqual(localUrls, synthesizePublicUrls(localStandalone));
  });
});

describe('R3 P0-7: DeliveryStatus classifier unit contract', () => {
  it('classifies sandbox, shadow, shadow_sink, and simulated flags uniformly vs live provider acceptance', () => {
    for (const input of [
      { provider: 'sandbox', messageId: 'sbx_1' },
      { provider: 'shadow_sink', messageId: 'shdw_1' },
      { provider: 'shadow', messageId: 'shdw_2' },
      { provider: 'gmail', simulated: true, messageId: 'sim_1' },
      { provider: 'resend', shadow: true, messageId: 'shdw_3' },
      { provider: 'm365', delivery_status: 'simulated', messageId: 'sim_2' },
    ]) {
      const classified = classifyMailDeliveryResult(input);
      assert.equal(classified.simulated, true, JSON.stringify(input));
      assert.equal(classified.delivery_status, 'simulated', JSON.stringify(input));
      assert.equal(classified.event_name, 'crm_email_simulated', JSON.stringify(input));
    }

    const liveResend = classifyMailDeliveryResult({ provider: 'resend', messageId: 're_live_1' });
    assert.deepEqual(liveResend, {
      simulated: false,
      delivery_status: 'provider_accepted',
      event_name: 'crm_email_sent',
      provider: 'resend',
    });

    const missingId = classifyMailDeliveryResult({ provider: 'resend', messageId: '' });
    assert.deepEqual(missingId, {
      simulated: false,
      delivery_status: 'unknown',
      event_name: 'crm_email_sent',
      provider: 'resend',
    });
  });
});

describe('R3 P0-7 live PG18: compose-email simulation parity, mailbox/thread routing, and approved agent replies', () => {
  if (!ADMIN_URL && !REQUIRE_PG) {
    it('skips live PG18 suite when CRM_TEST_DATABASE_URL is unset', () => {});
    return;
  }

  const ORG_ID = 'org_r3_delivery';
  const OTHER_ORG_ID = 'org_r3_other';
  const APP_TOKEN = 'tok_r3_delivery_admin_secret_32bytes';
  let adminPool;
  let appPool;
  let appRoleName;
  let appPassword;
  let sink;
  let personId;
  let dealId;
  let contactEmail;

  const authHeaders = (orgId = ORG_ID, extra = {}) => ({
    authorization: `Bearer ${APP_TOKEN}`,
    'x-archway-org-id': orgId,
    'x-archway-role': 'admin',
    'x-archway-actor-id': 'founder_r3',
    'content-type': 'application/json',
    ...extra,
  });

  before(async () => {
    assert.ok(ADMIN_URL, 'CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
    adminPool = createCrmPool(ADMIN_URL);
    await applyCrmMigrations(adminPool);

    appRoleName = `crm_app_r3_${randomBytes(4).toString('hex')}`;
    appPassword = `pw_${randomBytes(16).toString('hex')}`;
    await adminPool.query(
      `DO $$
       BEGIN
         EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', '${appRoleName}', '${appPassword}');
         EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', '${appRoleName}');
         EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO %I', '${appRoleName}');
         EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', '${appRoleName}');
         EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO %I', '${appRoleName}');
       END $$;`,
    );

    const parsed = new URL(ADMIN_URL);
    parsed.username = appRoleName;
    parsed.password = appPassword;
    appPool = createCrmPool(parsed.toString());
    sink = await startShadowSink();

    // Seed baseline company, consenting person, and deal using sandbox app
    const seedApp = createCrmApp({
      repo: new CrmRepository(appPool),
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@crm.example.org',
      replyToDomain: 'inbound.example.org',
      replySigningSecret: 'r3_test_reply_signing_secret_32_bytes_minimum',
      portalSigningSecret: 'r3_test_portal_signing_secret_32_bytes_minimum',
      auth: { standaloneToken: APP_TOKEN, defaultOrgId: ORG_ID },
    }).app;

    contactEmail = 'buyer@northstar.example';
    const personRes = await seedApp.fetch(
      new Request('http://local/v1/objects/person/records', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          first_name: 'Nadia',
          last_name: 'Chen',
          email: contactEmail,
        }),
      }),
    );
    assert.equal(personRes.status, 201);
    const personJson = await personRes.json();
    personId = personJson.record.id;

    // Grant consent so reply proposals can execute cleanly
    await withOrgTx(appPool, ORG_ID, async (client) => {
      await client.query(
        `UPDATE public.crm_people SET consent_state = 'granted', last_contacted_at = NULL WHERE id = $1`,
        [personId],
      );
    });

    const dealRes = await seedApp.fetch(
      new Request('http://local/v1/objects/deal/records', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          title: 'Northstar Enterprise Plan',
          stage_slug: 'discovery',
          amount_cents: 4500000,
          currency: 'USD',
          primary_person_id: personId,
        }),
      }),
    );
    assert.equal(dealRes.status, 201);
    dealId = (await dealRes.json()).record.id;
  });

  after(async () => {
    if (sink) await sink.close();
    if (appPool) await appPool.end();
    if (adminPool) {
      if (appRoleName) {
        await adminPool
          .query(
            `DO $$
             BEGIN
               EXECUTE format('REASSIGN OWNED BY %I TO CURRENT_USER', '${appRoleName}');
               EXECUTE format('DROP OWNED BY %I', '${appRoleName}');
               EXECUTE format('DROP ROLE IF EXISTS %I', '${appRoleName}');
             END $$;`,
          )
          .catch(() => {});
      }
      await adminPool.end();
    }
  });

  it('compose-email on sandbox AND shadow_sink emits crm_email_simulated (0 crm_email_sent), returns simulated/delivery_status, and tags activity without touching last_contacted_at', async () => {
    // 1. Sandbox transport
    const sandboxEvents = new FixtureEvents();
    const sandboxEmitted = [];
    sandboxEvents.subscribe(ORG_ID, (evt) => sandboxEmitted.push(evt));
    const sandboxApp = createCrmApp({
      repo: new CrmRepository(appPool),
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@crm.example.org',
      replyToDomain: 'inbound.example.org',
      replySigningSecret: 'r3_test_reply_signing_secret_32_bytes_minimum',
      portalSigningSecret: 'r3_test_portal_signing_secret_32_bytes_minimum',
      events: sandboxEvents,
      auth: { standaloneToken: APP_TOKEN, defaultOrgId: ORG_ID },
    }).app;

    const sbxRes = await sandboxApp.fetch(
      new Request(`http://local/v1/objects/person/records/${personId}/compose-email`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          to_email: contactEmail,
          subject: 'Sandbox check-in',
          text: 'Testing sandbox delivery parity.',
        }),
      }),
    );
    assert.equal(sbxRes.status, 201);
    const sbxJson = await sbxRes.json();
    assert.equal(sbxJson.ok, true);
    assert.equal(sbxJson.provider, 'sandbox');
    assert.equal(sbxJson.transport_provider, 'sandbox');
    assert.equal(sbxJson.sender_email, 'quotes@crm.example.org');
    assert.equal(sbxJson.mailbox_id, null);
    assert.equal(sbxJson.simulated, true);
    assert.equal(sbxJson.delivery_status, 'simulated');
    assert.equal(sbxJson.activity.simulated, true);
    assert.equal(sbxJson.activity.delivery_status, 'simulated');
    assert.equal(sbxJson.activity.delivery_metadata.simulated, true);
    assert.equal(sbxJson.activity.delivery_metadata.transport, 'sandbox');
    assert.match(sbxJson.activity.summary, /^\[Simulated \(sandbox\)\]/);

    assert.equal(
      sandboxEmitted.filter((e) => e.event_name === 'crm_email_sent').length,
      0,
      'sandbox must never emit crm_email_sent',
    );
    assert.equal(
      sandboxEmitted.filter((e) => e.event_name === 'crm_email_simulated').length,
      1,
    );

    // Confirm person.last_contacted_at stayed NULL after simulated send
    const personAfterSbx = await withOrgTx(appPool, ORG_ID, async (client) => {
      const r = await client.query(`SELECT last_contacted_at FROM public.crm_people WHERE id = $1`, [personId]);
      return r.rows[0];
    });
    assert.equal(personAfterSbx.last_contacted_at, null);

    // 2. Shadow sink transport (wrapping live Resend that MUST receive 0 calls)
    let liveResendCalls = 0;
    const liveResend = new ResendMailTransport('re_must_never_fire_r3', {
      fetch: async () => {
        liveResendCalls += 1;
        throw new Error('Live Resend must never be called under shadow mode');
      },
    });
    const shadowEvents = new FixtureEvents();
    const shadowEmitted = [];
    shadowEvents.subscribe(ORG_ID, (evt) => shadowEmitted.push(evt));
    const shadowApp = createCrmApp({
      repo: new CrmRepository(appPool),
      mail: liveResend,
      mailFrom: 'quotes@crm.example.org',
      replyToDomain: 'inbound.example.org',
      replySigningSecret: 'r3_test_reply_signing_secret_32_bytes_minimum',
      portalSigningSecret: 'r3_test_portal_signing_secret_32_bytes_minimum',
      events: shadowEvents,
      shadow: { enabled: true, sinkUrl: sink.url },
      auth: { standaloneToken: APP_TOKEN, defaultOrgId: ORG_ID },
    }).app;

    const shdwRes = await shadowApp.fetch(
      new Request(`http://local/v1/objects/person/records/${personId}/compose-email`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          to_email: contactEmail,
          subject: 'Shadow check-in',
          text: 'Testing shadow sink delivery parity.',
        }),
      }),
    );
    assert.equal(shdwRes.status, 201);
    const shdwJson = await shdwRes.json();
    assert.equal(liveResendCalls, 0);
    assert.equal(shdwJson.provider, 'shadow_sink');
    assert.equal(shdwJson.transport_provider, 'shadow_sink');
    assert.equal(shdwJson.simulated, true);
    assert.equal(shdwJson.delivery_status, 'simulated');
    assert.equal(shdwJson.activity.simulated, true);
    assert.equal(shdwJson.activity.delivery_status, 'simulated');
    assert.equal(shdwJson.activity.delivery_metadata.transport, 'shadow_sink');
    assert.match(shdwJson.activity.summary, /^\[Simulated \(shadow_sink\)\]/);
    assert.equal(
      shadowEmitted.filter((e) => e.event_name === 'crm_email_sent').length,
      0,
      'shadow_sink must never emit crm_email_sent',
    );
    assert.equal(
      shadowEmitted.filter((e) => e.event_name === 'crm_email_simulated').length,
      1,
    );
  });

  it('compose-email with mailbox_id + thread_id routes through Gmail adapter (never falling back to cfg.mailFrom), fails closed 503 when disconnected, and surfaces mailbox/thread info in /v1/inbox/threads', async () => {
    let transactionalSends = 0;
    const transactionalMail = {
      provider: 'resend',
      send: async () => {
        transactionalSends += 1;
        return { provider: 'resend', messageId: 're_should_not_be_used', replyTo: null };
      },
    };

    const gmailApiCalls = [];
    const gmailAdapter = new GmailWorkspaceAdapter({
      baseUrl: 'https://gmail.test.local/gmail/v1',
      fetch: async (url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const decodedMime = Buffer.from(body.raw, 'base64url').toString('utf8');
        gmailApiCalls.push({
          url: String(url),
          auth: new Headers(init?.headers).get('authorization'),
          threadId: body.threadId ?? null,
          mime: decodedMime,
        });
        return new Response(
          JSON.stringify({ id: 'gm_msg_threaded_42', threadId: body.threadId ?? 'gm_thread_new' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const events = new FixtureEvents();
    const emitted = [];
    events.subscribe(ORG_ID, (evt) => emitted.push(evt));
    const { app } = createCrmApp({
      repo: new CrmRepository(appPool),
      mail: transactionalMail,
      mailFrom: 'noreply-transactional@crm.example.org',
      replyToDomain: 'inbound.example.org',
      replySigningSecret: 'r3_test_reply_signing_secret_32_bytes_minimum',
      portalSigningSecret: 'r3_test_portal_signing_secret_32_bytes_minimum',
      mailboxAdapters: { gmail: gmailAdapter },
      events,
      auth: { standaloneToken: APP_TOKEN, defaultOrgId: ORG_ID },
    });

    // 1. Unknown mailbox_id returns 404 (0 transactional sends)
    const missingMbRes = await app.fetch(
      new Request(`http://local/v1/objects/person/records/${personId}/compose-email`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          to_email: contactEmail,
          subject: 'Missing mailbox test',
          text: 'Should 404.',
          mailbox_id: '01944444-3000-7000-8000-000000000099',
        }),
      }),
    );
    assert.equal(missingMbRes.status, 404);
    assert.equal(transactionalSends, 0);

    // Create a Gmail mailbox whose Connect binding is disconnected (unresolvable token)
    const createMbRes = await app.fetch(
      new Request('http://local/v1/mailboxes', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          provider: 'gmail',
          email_address: 'founder@acme.example',
          connect_binding_ref: 'connect:google-workspace/founder-r3',
          privacy_tier: 'full_content',
          daily_send_cap: 100,
        }),
      }),
    );
    assert.equal(createMbRes.status, 201);
    const mailboxId = (await createMbRes.json()).mailbox.id;

    // 2. Disconnected mailbox fails closed with 503 MAILBOX_CREDENTIALS_UNAVAILABLE (NEVER falls back to cfg.mailFrom!)
    const disconnRes = await app.fetch(
      new Request(`http://local/v1/objects/person/records/${personId}/compose-email`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          to_email: contactEmail,
          subject: 'Disconnected mailbox reply',
          text: 'Must fail closed with 503.',
          mailbox_id: mailboxId,
          thread_id: 'gm_thread_orig_777',
          in_reply_to_message_id: '<msg-orig-777@northstar.example>',
        }),
      }),
    );
    assert.equal(disconnRes.status, 503);
    const disconnJson = await disconnRes.json();
    assert.equal(disconnJson.error.code, 'MAILBOX_CREDENTIALS_UNAVAILABLE');
    assert.equal(disconnJson.error.details.reconnect_required, true);
    assert.equal(transactionalSends, 0);
    assert.equal(gmailApiCalls.length, 0);

    // 3. Connected mailbox send with runtime OAuth token routes through GmailWorkspaceAdapter preserving threadId, In-Reply-To, and References
    const connectedRes = await app.fetch(
      new Request(`http://local/v1/objects/person/records/${personId}/compose-email`, {
        method: 'POST',
        headers: authHeaders(ORG_ID, { 'x-connect-access-token': 'ya29.r3_gmail_access_token' }),
        body: JSON.stringify({
          to_email: contactEmail,
          subject: 'Re: Enterprise Proposal',
          text: 'Replying directly from my connected Gmail mailbox.',
          mailbox_id: mailboxId,
          thread_id: 'gm_thread_orig_777',
          in_reply_to_message_id: '<msg-orig-777@northstar.example>',
          references: ['<msg-root-001@northstar.example>'],
        }),
      }),
    );
    assert.equal(connectedRes.status, 201);
    const connectedJson = await connectedRes.json();
    assert.equal(transactionalSends, 0, 'mailbox_id compose must NEVER fall back to transactional transport');
    assert.equal(gmailApiCalls.length, 1);
    assert.equal(gmailApiCalls[0].url, 'https://gmail.test.local/gmail/v1/users/me/messages/send');
    assert.equal(gmailApiCalls[0].auth, 'Bearer ya29.r3_gmail_access_token');
    assert.equal(gmailApiCalls[0].threadId, 'gm_thread_orig_777');
    assert.match(gmailApiCalls[0].mime, /^From: founder@acme\.example\r\n/m);
    assert.match(gmailApiCalls[0].mime, /^In-Reply-To: <msg-orig-777@northstar\.example>\r\n/m);
    assert.match(
      gmailApiCalls[0].mime,
      /^References: <msg-root-001@northstar\.example> <msg-orig-777@northstar\.example>\r\n/m,
    );

    assert.equal(connectedJson.sender_email, 'founder@acme.example');
    assert.equal(connectedJson.mailbox_id, mailboxId);
    assert.equal(connectedJson.transport_provider, 'gmail');
    assert.equal(connectedJson.provider, 'gmail');
    assert.equal(connectedJson.thread_id, 'gm_thread_orig_777');
    assert.equal(connectedJson.providerMessageId, 'gm_msg_threaded_42');
    assert.equal(connectedJson.simulated, false);
    assert.equal(connectedJson.delivery_status, 'provider_accepted');
    assert.equal(emitted.filter((e) => e.event_name === 'crm_email_sent').length, 1);

    // 4. Cross-org mailbox isolation returns 404
    const crossOrgRes = await app.fetch(
      new Request(`http://local/v1/objects/person/records/${personId}/compose-email`, {
        method: 'POST',
        headers: authHeaders(OTHER_ORG_ID),
        body: JSON.stringify({
          to_email: contactEmail,
          subject: 'Cross-org probe',
          text: 'Must fail.',
          mailbox_id: mailboxId,
        }),
      }),
    );
    assert.equal(crossOrgRes.status, 404);

    // 5. Revoked mailbox status fails closed with 503 MAILBOX_CREDENTIALS_UNAVAILABLE
    await withOrgTx(appPool, ORG_ID, async (client) => {
      await client.query(`UPDATE public.crm_mailboxes SET status = 'revoked' WHERE id = $1`, [mailboxId]);
    });
    const revokedRes = await app.fetch(
      new Request(`http://local/v1/objects/person/records/${personId}/compose-email`, {
        method: 'POST',
        headers: authHeaders(ORG_ID, { 'x-connect-access-token': 'ya29.r3_gmail_access_token' }),
        body: JSON.stringify({
          to_email: contactEmail,
          subject: 'Revoked mailbox test',
          text: 'Must fail closed.',
          mailbox_id: mailboxId,
        }),
      }),
    );
    assert.equal(revokedRes.status, 503);
    assert.equal((await revokedRes.json()).error.code, 'MAILBOX_CREDENTIALS_UNAVAILABLE');
    assert.equal(gmailApiCalls.length, 1);

    // 6. GET /v1/inbox/threads exposes provider-threaded conversation with mailbox_id, mailbox_email, mailbox_provider, provider_thread_id, and real RFC in_reply_to_message_id
    const threadsRes = await app.fetch(
      new Request('http://local/v1/inbox/threads', { headers: authHeaders() }),
    );
    assert.equal(threadsRes.status, 200);
    const threadsJson = await threadsRes.json();
    const gmailThread = threadsJson.threads.find(
      (t) => t.thread_key === `mailbox:${mailboxId}:thread:gm_thread_orig_777`,
    );
    assert.ok(gmailThread, 'expected provider-threaded Gmail inbox conversation');
    assert.equal(gmailThread.record_id, personId);
    assert.equal(gmailThread.mailbox_id, mailboxId);
    assert.equal(gmailThread.mailbox_email, 'founder@acme.example');
    assert.equal(gmailThread.mailbox_provider, 'gmail');
    assert.equal(gmailThread.provider_thread_id, 'gm_thread_orig_777');
    assert.equal(gmailThread.thread_id, 'gm_thread_orig_777');
    assert.match(gmailThread.in_reply_to_message_id ?? '', /^<acrm\.gm\.[0-9a-f]{32}@acme\.example>$/);
  });

  it('rejects leading CRLF/NUL injection in in_reply_to_message_id, references, and thread_id across both live and shadow modes', async () => {
    let liveGmailCalls = 0;
    const gmailAdapter = new GmailWorkspaceAdapter({
      baseUrl: 'https://gmail.test.local/gmail/v1',
      fetch: async () => {
        liveGmailCalls += 1;
        throw new Error('poisoned threading headers must never reach Gmail');
      },
    });

    const liveApp = createCrmApp({
      repo: new CrmRepository(appPool),
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@crm.example.org',
      replyToDomain: 'inbound.example.org',
      replySigningSecret: 'r3_test_reply_signing_secret_32_bytes_minimum',
      portalSigningSecret: 'r3_test_portal_signing_secret_32_bytes_minimum',
      mailboxAdapters: { gmail: gmailAdapter },
      auth: { standaloneToken: APP_TOKEN, defaultOrgId: ORG_ID },
    }).app;

    const createMbRes = await liveApp.fetch(
      new Request('http://local/v1/mailboxes', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({
          provider: 'gmail',
          email_address: 'crlf-guard@acme.example',
          connect_binding_ref: 'connect:google-workspace/crlf-guard',
          privacy_tier: 'full_content',
          daily_send_cap: 100,
        }),
      }),
    );
    assert.equal(createMbRes.status, 201);
    const mbId = (await createMbRes.json()).mailbox.id;

    const shadowApp = createCrmApp({
      repo: new CrmRepository(appPool),
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@crm.example.org',
      replyToDomain: 'inbound.example.org',
      replySigningSecret: 'r3_test_reply_signing_secret_32_bytes_minimum',
      portalSigningSecret: 'r3_test_portal_signing_secret_32_bytes_minimum',
      mailboxAdapters: { gmail: gmailAdapter },
      shadow: { enabled: true, sinkUrl: sink.url },
      auth: { standaloneToken: APP_TOKEN, defaultOrgId: ORG_ID },
    }).app;

    const sinkBefore = sink.requests.length;
    const poisoned = '\r\nBcc: attacker@evil.test';
    const cases = [
      { label: 'in_reply_to_message_id', patch: { in_reply_to_message_id: poisoned } },
      { label: 'references', patch: { references: ['<ok@northstar.example>', poisoned] } },
      { label: 'thread_id', patch: { thread_id: poisoned } },
    ];

    for (const [mode, targetApp] of [
      ['live', liveApp],
      ['shadow', shadowApp],
    ]) {
      for (const tc of cases) {
        const composeRes = await targetApp.fetch(
          new Request(`http://local/v1/objects/person/records/${personId}/compose-email`, {
            method: 'POST',
            headers: authHeaders(ORG_ID, { 'x-connect-access-token': 'ya29.r3_crlf_guard' }),
            body: JSON.stringify({
              to_email: contactEmail,
              subject: 'Re: Security check',
              text: 'Should be rejected.',
              mailbox_id: mbId,
              ...tc.patch,
            }),
          }),
        );
        assert.equal(composeRes.status, 422, `${mode} compose-email ${tc.label}`);
        assert.equal((await composeRes.json()).error.code, 'INVALID_REQUEST');

        const mailboxRes = await targetApp.fetch(
          new Request(`http://local/v1/mailboxes/${mbId}/send`, {
            method: 'POST',
            headers: authHeaders(ORG_ID, { 'x-connect-access-token': 'ya29.r3_crlf_guard' }),
            body: JSON.stringify({
              to_email: contactEmail,
              subject: 'Re: Security check',
              text: 'Should be rejected.',
              ...tc.patch,
            }),
          }),
        );
        assert.equal(mailboxRes.status, 422, `${mode} mailbox send ${tc.label}`);
        assert.equal((await mailboxRes.json()).error.code, 'INVALID_REQUEST');
      }
    }

    assert.equal(liveGmailCalls, 0);
    assert.equal(sink.requests.length, sinkBefore);
  });

  it('approved agent reply under sandbox and shadow_sink returns simulated=true, delivery_status=simulated, emits crm_email_simulated, and records Approved (simulated) activity', async () => {
    const autoApproveLedger = {
      async propose(req) {
        return { status: 'approved', actionId: `act_${req.idempotencyKey.slice(0, 16)}`, warrantToken: 'war_v1_r3_ok' };
      },
      async verifyWarrant(token, _action, opts) {
        return { valid: true, actionId: `act_${opts.target.slice(0, 16)}`, warrantToken: token };
      },
      async complete(_actionId, _warrant, status) {
        return { receiptId: `rcpt_r3_${Date.now()}`, status };
      },
    };
    // Make actionId consistent between propose and verifyWarrant
    let lastActionId = 'act_r3_fixed';
    autoApproveLedger.propose = async () => {
      lastActionId = `act_r3_${randomBytes(4).toString('hex')}`;
      return { status: 'approved', actionId: lastActionId, warrantToken: 'war_v1_r3_ok' };
    };
    autoApproveLedger.verifyWarrant = async (token) => ({
      valid: true,
      actionId: lastActionId,
      warrantToken: token,
    });

    for (const mode of ['sandbox', 'shadow_sink']) {
      const events = new FixtureEvents();
      const emitted = [];
      events.subscribe(ORG_ID, (evt) => emitted.push(evt));
      const { app } = createCrmApp({
        repo: new CrmRepository(appPool),
        mail:
          mode === 'sandbox'
            ? new SandboxMailTransport()
            : new ResendMailTransport('re_must_never_fire_prop', {
                fetch: async () => {
                  throw new Error('Live Resend must never fire in shadow mode');
                },
              }),
        mailFrom: 'quotes@crm.example.org',
        replyToDomain: 'inbound.example.org',
        replySigningSecret: 'r3_test_reply_signing_secret_32_bytes_minimum',
        portalSigningSecret: 'r3_test_portal_signing_secret_32_bytes_minimum',
        ledger: autoApproveLedger,
        events,
        ...(mode === 'shadow_sink' ? { shadow: { enabled: true, sinkUrl: sink.url } } : {}),
        auth: { standaloneToken: APP_TOKEN, defaultOrgId: ORG_ID },
      });

      const queueRes = await app.fetch(
        new Request('http://local/v1/agent-proposals', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            kind: 'reply_response',
            intent: 'pricing_objection',
            object_slug: 'deal',
            record_id: dealId,
            deal_id: dealId,
            person_id: personId,
            headline: `Follow up (${mode})`,
            rationale: 'Address pricing tiers.',
            draft_reply_subject: `Re: Pricing (${mode})`,
            draft_reply_text: 'Here is our updated tier breakdown.',
            payload: { from_email: contactEmail },
          }),
        }),
      );
      assert.equal(queueRes.status, 201, mode);
      const proposalId = (await queueRes.json()).proposal.id;

      const decideRes = await app.fetch(
        new Request(`http://local/v1/agent-proposals/${proposalId}/decide`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ decision: 'approve', expected_recipient: contactEmail }),
        }),
      );
      assert.equal(decideRes.status, 200, mode);
      const decideJson = await decideRes.json();
      assert.equal(decideJson.status, 'executed', mode);
      assert.equal(decideJson.provider, mode, mode);
      assert.equal(decideJson.simulated, true, mode);
      assert.equal(decideJson.delivery_status, 'simulated', mode);

      assert.equal(
        emitted.filter((e) => e.event_name === 'crm_email_sent').length,
        0,
        `${mode}: approved simulated reply must NEVER emit crm_email_sent`,
      );
      assert.equal(
        emitted.filter((e) => e.event_name === 'crm_email_simulated').length,
        1,
        `${mode}: approved simulated reply must emit crm_email_simulated`,
      );

      // Verify activity logged in Postgres says "Approved (simulated)", NEVER "Approved & sent"
      const latestActivity = await withOrgTx(appPool, ORG_ID, async (client) => {
        const r = await client.query(
          `SELECT summary FROM public.crm_activities
           WHERE object_slug = 'deal' AND record_id = $1 AND ledger_action_id = $2
           ORDER BY created_at DESC LIMIT 1`,
          [dealId, decideJson.ledgerActionId],
        );
        return r.rows[0];
      });
      assert.ok(latestActivity, `${mode}: expected activity row`);
      assert.match(latestActivity.summary, /^Approved \(simulated\)/, mode);
      assert.doesNotMatch(latestActivity.summary, /Approved & sent/, mode);
    }
  });
});
