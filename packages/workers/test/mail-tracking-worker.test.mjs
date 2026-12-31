import assert from 'node:assert/strict';
import test from 'node:test';
import {
  advanceRepCadenceStep,
  buildUnsubscribeToken,
  renderCadenceHtmlBody,
  runOrgMailboxSyncSweep,
  verifyTrackingToken,
  verifyUnsubscribeToken,
} from '../dist/index.js';
import { buildWorkerHeartbeatFromTick, runWorkerTickForOrg } from '../dist/runner.js';

const ctx = {
  orgId: 'org_mail_test',
  actorId: 'worker_1',
  actorKind: 'flow',
  sourceKind: 'flow',
  role: 'admin',
};
const now = new Date('2026-04-15T12:00:00Z');

function makeCadenceFixture({
  provider = 'gmail',
  connectBindingRef = 'connect:google/rep',
  variantKey = 'A',
  trackOpens = false,
  trackClicks = false,
  steps = [
    {
      delay_hours: 0,
      subject: 'Hello {{first_name}}',
      body_text: 'Check https://archwayai.com/demo for {{company_name}}.',
      subject_b: 'Quick idea for {{company_name}}',
      body_text_b: 'Variant B link: https://archwayai.com/pricing',
    },
  ],
  adapters,
  resolveConnectToken,
  trackingSecret,
  publicBaseUrl,
  allowSandboxFallback,
} = {}) {
  const run = {
    id: '01944444-3000-7000-8000-000000000010',
    cadence_slug: 'ab_outbound_v1',
    person_id: '01944444-3000-7000-8000-000000000020',
    mailbox_id: '01944444-3000-7000-8000-000000000030',
    deal_id: null,
    status: 'active',
    stopped_reason: null,
    started_at: '2026-04-15T10:00:00Z',
    next_run_at: now.toISOString(),
    current_step: 0,
    variant_key: variantKey,
    steps_json: steps,
  };
  const person = {
    id: run.person_id,
    first_name: 'Maya',
    last_name: 'Lin',
    primary_email_norm: 'maya@northstar.example',
    consent_state: 'granted',
    company_name: 'Northstar',
  };
  const claims = [];
  const audits = [];
  const trackingEvents = [];
  const ingested = [];
  const sentMessages = [];

  const client = {
    release() {},
    async query(sql, params = []) {
      const text = sql.replace(/\s+/g, ' ').trim();
      if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(text)) return { rows: [], rowCount: 0 };
      if (text.includes('INSERT INTO public.crm_cadence_dispatch_claims')) {
        claims.push({ params });
        return { rows: [], rowCount: 1 };
      }
      if (text.includes('UPDATE public.crm_cadence_dispatch_claims')) {
        return { rows: [], rowCount: 1 };
      }
      if (text.includes('INSERT INTO public.crm_audit_events')) {
        audits.push({ action: params[5], detail: params[6] });
        return { rows: [], rowCount: 1 };
      }
      if (text.includes('INSERT INTO public.crm_email_tracking_events')) {
        trackingEvents.push({
          org_id: params[0],
          message_ref: params[1],
          cadence_run_id: params[2],
          template_slug: params[3],
          variant_key: params[4],
          recipient_email: params[7],
          event_type: params[8],
        });
        return { rows: [{ id: 'evt_track_1', occurred_at: now.toISOString() }], rowCount: 1 };
      }
      if (text.includes('AS has_inbound_reply')) {
        return {
          rows: [
            {
              status: run.status,
              current_step: run.current_step,
              consent_state: person.consent_state,
              has_inbound_reply: false,
            },
          ],
          rowCount: 1,
        };
      }
      if (text.includes('FROM public.crm_cadence_runs')) return { rows: [{ ...run, is_due: true }], rowCount: 1 };
      if (text.includes('FROM public.crm_people')) return { rows: [{ ...person }], rowCount: 1 };
      if (text.includes('FROM public.crm_mailbox_sync_events')) return { rows: [], rowCount: 0 };
      if (text.startsWith('UPDATE public.crm_cadence_runs')) {
        if (text.includes("SET status = 'paused'")) {
          run.status = 'paused';
          run.stopped_reason = params[1];
        } else if (text.includes('SET current_step = $2')) {
          run.current_step = params[1];
          run.status = params[2];
        }
        return { rows: [], rowCount: 1 };
      }
      assert.fail(`Unexpected query: ${text}`);
    },
  };

  const deps = {
    pool: { connect: async () => client },
    repo: {},
    phase2: {
      async getCommercialEligibilityFlags() {
        return { [person.id]: { is_existing_customer: false, has_open_critical_support: false } };
      },
      async getRecipientConsentAndDailyCount() {
        return {
          personId: person.id,
          recipientConsentState: person.consent_state,
          dailySentCount: 0,
          mailbox: {
            id: run.mailbox_id,
            provider,
            status: 'active',
            connect_binding_ref: connectBindingRef,
            daily_send_cap: 100,
            email_address: 'rep@archwayai.example',
            privacy_tier: 'full_content',
            tracking_opens_enabled: trackOpens,
            tracking_clicks_enabled: trackClicks,
          },
        };
      },
      async ingestMailboxMessages(_ctx, _mbId, msgs) {
        ingested.push(...msgs);
      },
    },
    adapters: adapters ?? {
      gmail: {
        provider: 'gmail',
        sync: async () => ({ messages: [], nextCursor: {} }),
        send: async (msg) => {
          sentMessages.push(msg);
          return { provider: 'gmail', externalMessageId: 'gm_real_msg_1', threadId: 'thr_1' };
        },
      },
    },
    resolveConnectToken,
    trackingSecret,
    publicBaseUrl,
    allowSandboxFallback,
  };

  return { run, deps, claims, audits, trackingEvents, ingested, sentMessages };
}

test('buildUnsubscribeToken and verifyUnsubscribeToken enforce HMAC integrity and expiration', () => {
  const secret = 'unsub_secret_32_bytes_minimum_value!';
  const token = buildUnsubscribeToken(
    {
      org_id: 'org_abc',
      person_id: '01944444-3000-7000-8000-000000000001',
      email: 'Buyer@Acme.Example ',
      cadence_run_id: '01944444-3000-7000-8000-000000000002',
      template_slug: 'cold_intro',
      variant_key: 'B',
      message_ref: 'cadence_1_step_0',
    },
    secret,
    30,
  );

  const verified = verifyUnsubscribeToken(token, secret);
  assert.ok(verified);
  assert.equal(verified.org_id, 'org_abc');
  assert.equal(verified.email, 'buyer@acme.example');
  assert.equal(verified.variant_key, 'B');

  assert.equal(verifyUnsubscribeToken(token, 'wrong_secret'), null);
  assert.equal(verifyUnsubscribeToken(`${token}x`, secret), null);
  assert.equal(verifyUnsubscribeToken(token, secret, Date.now() + 31 * 86_400_000), null);

  const html = renderCadenceHtmlBody(
    'Hello <Alice>!\n\nVisit https://archwayai.com/docs?a=1&b=2.',
    'https://api.crm.archwayai.com/v1/public/unsubscribe/tok1',
  );
  assert.ok(html.includes('&lt;Alice&gt;'));
  assert.ok(html.includes('<a href="https://archwayai.com/docs?a=1&amp;b=2">'));
  assert.ok(html.includes('data-no-track="1"'));
});

test('advanceRepCadenceStep fails closed on BCC, missing OAuth token, and missing IMAP vault key without fake sends', async () => {
  // 1. Capture-only BCC mailbox fails closed even if allowSandboxFallback is true
  const bccFx = makeCadenceFixture({ provider: 'bcc', allowSandboxFallback: true });
  const bccOut = await advanceRepCadenceStep(bccFx.deps, ctx, bccFx.run.id, { now, env: {} });
  assert.equal(bccOut.outcome, 'paused_mailbox_error');
  assert.equal(bccFx.run.status, 'paused');
  assert.match(bccFx.run.stopped_reason, /BCC/);
  assert.equal(bccFx.claims.length, 0);
  assert.equal(bccFx.ingested.length, 0);
  assert.equal(bccFx.audits.length, 1);

  // 2. Gmail mailbox missing OAuth accessToken fails closed by default
  const gmailNoTok = makeCadenceFixture({
    provider: 'gmail',
    resolveConnectToken: async () => undefined,
  });
  const gmOut = await advanceRepCadenceStep(gmailNoTok.deps, ctx, gmailNoTok.run.id, { now, env: {} });
  assert.equal(gmOut.outcome, 'paused_mailbox_error');
  assert.equal(gmailNoTok.run.status, 'paused');
  assert.equal(gmailNoTok.claims.length, 0);
  assert.equal(gmailNoTok.ingested.length, 0);
  assert.equal(gmailNoTok.sentMessages.length, 0);

  // 3. IMAP/SMTP mailbox missing vaultMasterKey and custom adapter fails closed
  const imapNoKey = makeCadenceFixture({ provider: 'imap_smtp', adapters: {} });
  const imapOut = await advanceRepCadenceStep(imapNoKey.deps, ctx, imapNoKey.run.id, { now, env: {} });
  assert.equal(imapOut.outcome, 'paused_mailbox_error');
  assert.equal(imapNoKey.run.status, 'paused');
  assert.equal(imapNoKey.claims.length, 0);
  assert.equal(imapNoKey.ingested.length, 0);

  // 4. Explicit allowSandboxFallback permits isolated unit-test fallback for non-BCC
  const explicitSbx = makeCadenceFixture({
    provider: 'gmail',
    resolveConnectToken: async () => undefined,
    allowSandboxFallback: true,
  });
  const sbxOut = await advanceRepCadenceStep(explicitSbx.deps, ctx, explicitSbx.run.id, { now, env: {} });
  assert.equal(sbxOut.outcome, 'completed');
  assert.match(sbxOut.externalMessageId, /^cadence_sbx_/);
});

test('advanceRepCadenceStep wires A/B variant B, open/click tracking HTML, RFC 8058 unsubscribe headers, and sent event', async () => {
  const secret = 'track_secret_32_bytes_fixture_1234!';
  const fx = makeCadenceFixture({
    provider: 'gmail',
    variantKey: 'B',
    trackOpens: true,
    trackClicks: true,
    resolveConnectToken: async () => 'tok_gmail_live',
    trackingSecret: secret,
    publicBaseUrl: 'https://api.crm.archwayai.com',
  });

  const out = await advanceRepCadenceStep(fx.deps, ctx, fx.run.id, { now, env: {} });
  assert.equal(out.outcome, 'completed');
  assert.equal(out.variantKey, 'B');
  assert.equal(fx.sentMessages.length, 1);

  const sent = fx.sentMessages[0];
  assert.equal(sent.subject, 'Quick idea for Northstar');
  assert.match(sent.text, /Variant B link: https:\/\/archwayai\.com\/pricing/);
  assert.match(sent.text, /Unsubscribe: https:\/\/api\.crm\.archwayai\.com\/v1\/public\/unsubscribe\//);
  assert.equal(sent.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');

  const unsubMatch = /^<https:\/\/api\.crm\.archwayai\.com\/v1\/public\/unsubscribe\/([^>]+)>$/.exec(
    sent.headers['List-Unsubscribe'],
  );
  assert.ok(unsubMatch, 'expected RFC 8058 List-Unsubscribe header URL');
  const decodedUnsub = verifyUnsubscribeToken(decodeURIComponent(unsubMatch[1]), secret);
  assert.equal(decodedUnsub?.email, 'maya@northstar.example');
  assert.equal(decodedUnsub?.variant_key, 'B');

  // Verify HTML has click-tracked pricing link, open tracking pixel, and untracked unsubscribe link
  assert.ok(sent.html);
  const openMatch = /\/v1\/public\/track\/open\/([^"&]+)/.exec(sent.html);
  const clickMatch = /\/v1\/public\/track\/click\/([^"&]+)/.exec(sent.html);
  assert.ok(openMatch, 'expected open tracking pixel');
  assert.ok(clickMatch, 'expected rewritten click tracking URL');
  const openPayload = verifyTrackingToken(decodeURIComponent(openMatch[1]), secret);
  const clickPayload = verifyTrackingToken(decodeURIComponent(clickMatch[1]), secret);
  assert.equal(openPayload?.variant_key, 'B');
  assert.equal(openPayload?.template_slug, 'ab_outbound_v1');
  assert.equal(clickPayload?.target_url, 'https://archwayai.com/pricing');
  assert.ok(sent.html.includes('data-no-track="1"'));

  // Sent tracking event recorded with variant B
  assert.equal(fx.trackingEvents.length, 1);
  assert.equal(fx.trackingEvents[0].event_type, 'sent');
  assert.equal(fx.trackingEvents[0].variant_key, 'B');
  assert.equal(fx.trackingEvents[0].template_slug, 'ab_outbound_v1');
});

test('runOrgMailboxSyncSweep isolates failing Gmail/M365 mailboxes and classifies newly synced inbound replies', async () => {
  const eventsEmitted = [];
  const proposalsCreated = [];
  const mockClient = {
    release() {},
    async query(sql) {
      const text = sql.replace(/\s+/g, ' ').trim();
      if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(text)) return { rows: [], rowCount: 0 };
      if (text.includes('jsonb_build_object') && text.includes('crm_people')) {
        return {
          rows: [
            {
              payload: {
                person: { id: '01944444-3000-7000-8000-000000000099', primary_email_norm: 'buyer@acme.example' },
                deal: null,
              },
            },
          ],
          rowCount: 1,
        };
      }
      if (text.includes('INSERT INTO public.crm_agent_proposals')) {
        proposalsCreated.push(text);
        return { rows: [{ id: 'prop_1', status: 'pending' }], rowCount: 1 };
      }
      if (text.includes('INSERT INTO public.crm_audit_events')) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };

  const out = await runOrgMailboxSyncSweep(
    {
      pool: { connect: async () => mockClient },
      repo: {
        async getRecord() {
          throw new Error('not called');
        },
        async createActivity() {
          return { id: 'act_1' };
        },
        async createTask() {
          return { id: 'task_1' };
        },
      },
      phase2: {
        async listMailboxes() {
          return [
            {
              id: 'mb_broken_gmail',
              provider: 'gmail',
              status: 'active',
              email_address: 'broken@archway.example',
              connect_binding_ref: 'connect:google/broken',
              privacy_tier: 'full_content',
              cursor_json: {},
            },
            {
              id: 'mb_healthy_m365',
              provider: 'm365',
              status: 'active',
              email_address: 'healthy@archway.example',
              connect_binding_ref: 'connect:m365/healthy',
              privacy_tier: 'full_content',
              cursor_json: {},
            },
          ];
        },
        async ingestMailboxMessages(_ctx, mailboxId, msgs) {
          assert.equal(mailboxId, 'mb_healthy_m365');
          const inbound = new Map();
          for (const m of msgs) {
            inbound.set(m.externalMessageId, { personId: '01944444-3000-7000-8000-000000000099' });
          }
          return { syncedCount: msgs.length, deduplicatedCount: 0, updatedPeopleIds: [], inbound };
        },
      },
      resolveConnectToken: async (ref) => `tok_${ref}`,
      adapters: {
        gmail: {
          provider: 'gmail',
          async sync() {
            throw new Error('Gmail 401 token revoked');
          },
          async send() {
            throw new Error('unused');
          },
        },
        m365: {
          provider: 'm365',
          async sync() {
            return {
              messages: [
                {
                  externalMessageId: 'ms_reply_1',
                  direction: 'inbound',
                  fromEmail: 'buyer@acme.example',
                  toEmails: ['healthy@archway.example'],
                  subject: 'Re: Pricing quote',
                  bodyText: 'Can you give us a 15% discount with Net-60 terms?',
                  occurredAt: now.toISOString(),
                },
              ],
              nextCursor: { deltaLink: 'https://graph.microsoft.com/delta/next' },
            };
          },
          async send() {
            throw new Error('unused');
          },
        },
      },
      onEvent: async (orgId, eventName, props) => {
        eventsEmitted.push({ orgId, eventName, props });
      },
    },
    'org_mail_test',
  );

  assert.equal(out.mailboxesPolled, 2);
  assert.equal(out.messagesSynced, 1);
  assert.equal(out.inboundClassified, 1);
  assert.equal(out.errors.length, 1);
  assert.equal(out.errors[0].mailboxId, 'mb_broken_gmail');
  assert.match(out.errors[0].error, /Gmail 401 token revoked/);
  assert.equal(proposalsCreated.length, 1);
  assert.ok(eventsEmitted.some((e) => e.eventName === 'crm_reply_intent_classified'));
});

test('runWorkerTickForOrg captures subsystem errors instead of swallowing them and marks heartbeat degraded', async (t) => {
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args.join(' ')));

  const failingPool = {
    async connect() {
      throw new Error('pg connection refused');
    },
  };
  const deps = {
    pool: failingPool,
    repo: {},
    phase2: {
      async listMailboxes() {
        throw new Error('mailbox list timeout');
      },
    },
  };
  const enterprise = {
    async sweepRetryableWebhookDeliveries() {
      throw new Error('webhook sweep boom');
    },
  };

  const summary = await runWorkerTickForOrg(deps, enterprise, 'org_err', 'secret_123');
  assert.ok(summary.errors.length >= 4, `Expected subsystem errors collected, got ${JSON.stringify(summary.errors)}`);
  assert.ok(summary.errors.some((e) => e.includes('webhook_retry_sweep: webhook sweep boom')));
  assert.ok(summary.errors.some((e) => e.includes('mailbox_sync_sweep: mailbox list timeout')));
  assert.ok(logged.length >= 4);

  const heartbeat = buildWorkerHeartbeatFromTick(summary, { workerVersion: '2.5.0', shadowMode: false });
  assert.equal(heartbeat.status, 'degraded');
  assert.ok(heartbeat.lastError.includes('webhook_retry_sweep: webhook sweep boom'));

  const okHeartbeat = buildWorkerHeartbeatFromTick(
    { ...summary, errors: [] },
    { workerVersion: '2.5.0', shadowMode: false },
  );
  assert.equal(okHeartbeat.status, 'ok');
  assert.equal(okHeartbeat.lastError, null);
});

test('runOrgMailboxSyncSweep isolates throwing custom imap_smtp adapter without aborting remaining mailboxes', async () => {
  const out = await runOrgMailboxSyncSweep(
    {
      pool: { connect: async () => { throw new Error('unused'); } },
      repo: {},
      phase2: {
        async listMailboxes() {
          return [
            {
              id: 'mb_broken_imap',
              provider: 'imap_smtp',
              status: 'active',
              email_address: 'broken-imap@archway.example',
              connect_binding_ref: 'connect:imap/broken',
              privacy_tier: 'metadata_only',
              cursor_json: {},
            },
            {
              id: 'mb_healthy_gmail',
              provider: 'gmail',
              status: 'active',
              email_address: 'healthy-gm@archway.example',
              connect_binding_ref: 'connect:google/healthy',
              privacy_tier: 'metadata_only',
              cursor_json: {},
            },
          ];
        },
        async ingestMailboxMessages(_ctx, mailboxId, msgs) {
          assert.equal(mailboxId, 'mb_healthy_gmail');
          return { syncedCount: msgs.length, deduplicatedCount: 0, updatedPeopleIds: [], inbound: new Map() };
        },
      },
      resolveConnectToken: async (ref) => `tok_${ref}`,
      adapters: {
        imap_smtp: {
          provider: 'imap_smtp',
          async sync() {
            throw new Error('IMAP TLS handshake reset');
          },
          async send() {
            throw new Error('unused');
          },
        },
        gmail: {
          provider: 'gmail',
          async sync() {
            return {
              messages: [
                {
                  externalMessageId: 'gm_after_imap_err_1',
                  direction: 'inbound',
                  fromEmail: 'buyer@acme.example',
                  toEmails: ['healthy-gm@archway.example'],
                  subject: 'Still synced',
                  occurredAt: now.toISOString(),
                },
              ],
              nextCursor: { historyId: '501' },
            };
          },
          async send() {
            throw new Error('unused');
          },
        },
      },
    },
    'org_mail_test',
  );

  assert.equal(out.mailboxesPolled, 2);
  assert.equal(out.messagesSynced, 1);
  assert.equal(out.errors.length, 1);
  assert.equal(out.errors[0].mailboxId, 'mb_broken_imap');
  assert.equal(out.errors[0].provider, 'imap_smtp');
  assert.match(out.errors[0].error, /IMAP TLS handshake reset/);
});
