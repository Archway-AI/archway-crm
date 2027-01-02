import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { afterEach, describe, it } from 'node:test';
import { CrmEnterpriseRepository } from '@archwayai/crm-db';
import { ResendMailTransport } from '@archwayai/crm-mail';
import { advanceRepCadenceStep, OAuthTokenBroker } from '@archwayai/crm-workers';
import { ConnectionsEventEmitter, createCrmApp } from '../dist/index.js';

async function startEphemeralSink() {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: raw ? JSON.parse(raw) : {},
      });
      res.statusCode = 202;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: `sink_id_${requests.length}`, receiptId: `sink_rcpt_${requests.length}` }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function createFakeWebhookPool() {
  const deliveries = new Map();
  let seq = 0;
  const subscription = {
    id: 'sub_shadow_1',
    status: 'active',
    target_url: 'https://live-customer-webhook.example.com/crm-events?token=live_query_secret',
    event_types_json: ['crm_*'],
    max_retries: 3,
  };
  const runQuery = async (sql, params = []) => {
    const text = String(sql);
    if (text.includes('FROM public.crm_webhook_subscriptions') && !text.includes('crm_webhook_deliveries')) {
      return { rows: [subscription], rowCount: 1 };
    }
    if (text.includes('INSERT INTO public.crm_webhook_deliveries')) {
      if (text.includes('FROM unnest(')) {
        const subIds = Array.isArray(params[4]) ? params[4] : [];
        const maxAttemptsArr = Array.isArray(params[5]) ? params[5] : [];
        const payload = JSON.parse(params[3]);
        const inserted = [];
        for (let i = 0; i < subIds.length; i++) {
          const id = `del_${++seq}`;
          const subId = subIds[i];
          deliveries.set(id, {
            id,
            subscription_id: subId,
            subscription_status: 'active',
            target_url: subscription.target_url,
            event_id: params[1],
            event_name: params[2],
            payload_json: payload,
            status: 'pending',
            http_status: null,
            attempts: 1,
            max_attempts: maxAttemptsArr[i],
            last_error: null,
          });
          inserted.push({ id, subscription_id: subId });
        }
        return { rows: inserted, rowCount: inserted.length };
      }
      const id = `del_${++seq}`;
      deliveries.set(id, {
        id,
        subscription_id: params[1],
        subscription_status: 'active',
        target_url: subscription.target_url,
        event_id: params[2],
        event_name: params[3],
        payload_json: JSON.parse(params[4]),
        status: 'pending',
        http_status: null,
        attempts: 1,
        max_attempts: params[5],
        last_error: null,
      });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (text.includes('FROM public.crm_webhook_deliveries d')) {
      const row = deliveries.get(params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (text.includes('UPDATE public.crm_webhook_deliveries')) {
      if (text.includes('FROM unnest(')) {
        const ids = Array.isArray(params[0]) ? params[0] : [];
        const statuses = Array.isArray(params[1]) ? params[1] : [];
        const httpStatuses = Array.isArray(params[2]) ? params[2] : [];
        const lastErrors = Array.isArray(params[3]) ? params[3] : [];
        const nextRetryAts = Array.isArray(params[4]) ? params[4] : [];
        const updated = [];
        for (let i = 0; i < ids.length; i++) {
          const row = deliveries.get(ids[i]);
          if (row) {
            row.status = statuses[i];
            row.http_status = httpStatuses[i];
            row.last_error = lastErrors[i];
            row.next_retry_at = nextRetryAts[i];
            updated.push(row);
          }
        }
        return { rows: updated, rowCount: updated.length };
      }
      const row = deliveries.get(params[0]);
      if (row) {
        row.status = params[1];
        row.http_status = params[2];
        if (text.includes('attempts = $4')) {
          row.attempts = params[3];
          row.last_error = params[4];
        } else {
          row.last_error = params[3];
        }
      }
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    return { rows: [{ '?column?': 1 }], rowCount: 1 };
  };
  return {
    deliveries,
    pool: {
      query: runQuery,
      connect: async () => ({
        query: runQuery,
        release: () => {},
      }),
    },
  };
}

describe('Archway CRM shadow safety fence (API + Webhooks + Workers + Calendar)', () => {
  const closers = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()();
    }
  });

  it('fences outbound mail, ConnectionsEventEmitter, and API reads with 0 live external HTTP calls', async () => {
    const sink = await startEphemeralSink();
    closers.push(sink.close);

    let liveResendCalls = 0;
    let liveConnectionsCalls = 0;

    // Deliberately pass a live ResendMailTransport + live ConnectionsEventEmitter URL into createCrmApp with shadow enabled!
    const liveResend = new ResendMailTransport('re_live_key_must_never_fire', {
      fetch: async () => {
        liveResendCalls++;
        throw new Error('live Resend API must never be called in CRM shadow mode');
      },
    });
    const emitter = new ConnectionsEventEmitter({
      url: 'https://live-connections.example.com/v1/events',
      webhookSecret: 'live_connections_hmac_secret_32bytes_xyz',
      fetch: async () => {
        liveConnectionsCalls++;
        throw new Error('live Connections webhook must never be called in CRM shadow mode');
      },
    });

    const sseReceived = [];
    emitter.subscribe('org_shadow', (ev) => sseReceived.push(ev.event_name));

    const fakePool = {
      query: async () => ({ rows: [{ '?column?': 1 }] }),
      connect: async () => ({
        query: async () => ({ rows: [] }),
        release: () => {},
      }),
    };
    const repo = {
      pool: fakePool,
      async getRecord(_actor, slug, id) {
        return { id, object_slug: slug, title: 'Fieldwork Goods Enterprise' };
      },
      async createActivity(_actor, input) {
        return { id: 'act_shadow_1', ...input };
      },
    };

    const { app } = createCrmApp({
      repo,
      mail: liveResend,
      mailFrom: 'deals@crm.archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'shadow_reply_secret_at_least_32_bytes_long',
      events: emitter,
      shadow: { enabled: true, sinkUrl: sink.url },
      auth: { standaloneToken: 'tok_shadow_admin', defaultOrgId: 'org_shadow' },
    });

    // 1. CRM UI/reads stay alive and /healthz advertises shadow_mode=true
    const healthRes = await app.fetch(new Request('http://local/healthz'));
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.shadow_mode, true);

    const readyRes = await app.fetch(new Request('http://local/readyz'));
    assert.equal(readyRes.status, 200);

    // 2. Outbound 1:1 / Deal-Room compose email is auto-overridden from live Resend -> /resend/emails
    const emailRes = await app.fetch(
      new Request('http://local/v1/objects/deal/records/01944444-3000-7000-8000-000000000001/compose-email', {
        method: 'POST',
        headers: {
          authorization: 'Bearer tok_shadow_admin',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          to_email: 'vp@fieldwork.example',
          subject: 'Deal Room Proposal & E-Sign',
          text: 'Please review the enterprise agreement.',
        }),
      }),
    );
    assert.equal(emailRes.status, 201);
    const emailJson = await emailRes.json();
    assert.equal(emailJson.provider, 'shadow_sink');
    assert.equal(emailJson.providerMessageId, 'sink_id_1');
    assert.equal(emailJson.simulated, true);
    assert.equal(emailJson.delivery_status, 'simulated');
    assert.equal(emailJson.activity.simulated, true);
    assert.equal(emailJson.activity.delivery_status, 'simulated');

    // Live Resend and live Connections webhook received ZERO calls, while SSE listener still fired simulated event!
    assert.equal(liveResendCalls, 0);
    assert.equal(liveConnectionsCalls, 0);
    assert.deepEqual(sseReceived, ['crm_email_simulated']);

    // Shadow sink caught BOTH the Resend email AND the ConnectionsEventEmitter simulated webhook!
    const paths = sink.requests.map((r) => r.url);
    assert.deepEqual(paths, ['/resend/emails', '/webhook/crm/crm_email_simulated']);
    assert.equal(sink.requests[1].headers['x-archway-signature'], undefined);
    assert.equal(sink.requests[1].headers['x-archway-shadow-target'], 'https://live-connections.example.com/v1/events');
    const serialized = JSON.stringify(sink.requests);
    assert.equal(serialized.includes('re_live_key_must_never_fire'), false);
    assert.equal(serialized.includes('live_connections_hmac_secret_32bytes_xyz'), false);
  });

  it('fences CrmEnterpriseRepository webhook dispatches and replays to /webhook/crm/<topic> with 0 live calls', async () => {
    const sink = await startEphemeralSink();
    closers.push(sink.close);

    const { pool, deliveries } = createFakeWebhookPool();
    const shadow = { enabled: true, sinkUrl: sink.url };
    const enterprise = new CrmEnterpriseRepository(pool, { shadow });
    const masterSecret = 'live_webhook_master_secret_32_bytes_minimum';

    const dispatchRes = await enterprise.dispatchWebhookEvent(
      'org_shadow',
      {
        event_id: 'evt_deal_1',
        org_id: 'org_shadow',
        event_name: 'crm_deal_won',
        occurred_at: '2026-12-23T18:00:00.000Z',
        properties: { deal_id: 'deal_99', amount_cents: 450000 },
      },
      masterSecret,
    );
    assert.deepEqual(dispatchRes, { dispatched: 1, delivered: 1, retrying: 0, deadLettered: 0 });
    assert.equal(deliveries.get('del_1').status, 'delivered');

    const replayRes = await enterprise.replayWebhookDelivery(
      { orgId: 'org_shadow', actorId: 'admin_1', actorKind: 'person', sourceKind: 'ui', role: 'admin' },
      'del_1',
      masterSecret,
    );
    assert.equal(replayRes.status, 'delivered');

    assert.equal(sink.requests.length, 2);
    assert.deepEqual(
      sink.requests.map((r) => r.url),
      ['/webhook/crm/crm_deal_won', '/webhook/crm/crm_deal_won'],
    );
    for (const req of sink.requests) {
      assert.equal(req.headers['x-archway-shadow-sink'], '1');
      assert.equal(req.headers['x-archway-signature'], undefined);
      assert.equal(req.headers['x-archway-shadow-target'], 'https://live-customer-webhook.example.com/crm-events');
      assert.equal(JSON.stringify(req).includes('live_query_secret'), false);
      assert.equal(JSON.stringify(req).includes(masterSecret), false);
    }
    assert.equal(sink.requests[1].body.replay, true);
  });

  it('fences Lane 1 cadence sends and external calendar writes while keeping calendar free-busy reads live', async () => {
    const sink = await startEphemeralSink();
    closers.push(sink.close);

    const shadow = { enabled: true, sinkUrl: sink.url };
    let liveAdapterSendCalls = 0;
    let liveTokenResolveCalls = 0;
    const ingested = [];

    const cadenceRun = {
      id: 'cad_1',
      mailbox_id: 'mb_1',
      person_id: 'per_1',
      deal_id: null,
      status: 'active',
      current_step: 0,
      steps_json: [{ delay_hours: 0, subject: 'Cadence hello', body_text: 'Checking in!' }],
    };
    const fakeCadencePool = {
      connect: async () => ({
        query: async (sql) => {
          const text = String(sql);
          if (text.includes('FROM public.crm_cadence_runs')) return { rows: [cadenceRun], rowCount: 1 };
          if (text.includes('FROM public.crm_people')) {
            return { rows: [{ id: cadenceRun.person_id, primary_email_norm: 'prospect@example.com', consent_state: 'granted' }], rowCount: 1 };
          }
          return { rows: [], rowCount: 1 };
        },
        release: () => {},
      }),
    };

    const cadenceOut = await advanceRepCadenceStep(
      {
        pool: fakeCadencePool,
        repo: {},
        phase2: {
          async getCommercialEligibilityFlags() {
            return { [cadenceRun.person_id]: { is_existing_customer: false, has_open_critical_support: false } };
          },
          async getRecipientConsentAndDailyCount() {
            return {
              dailySentCount: 0,
              recipientConsentState: 'granted',
              mailbox: {
                id: 'mb_1',
                provider: 'gmail',
                email_address: 'rep@archwayai.com',
                daily_send_cap: 100,
                status: 'active',
                privacy_tier: 'full_content',
                connect_binding_ref: 'connect:rep/gmail',
              },
            };
          },
          async ingestMailboxMessages(_ctx, _mbId, msgs) {
            ingested.push(...msgs);
          },
        },
        adapters: {
          gmail: {
            provider: 'gmail',
            sync: async () => ({ messages: [], nextCursor: {} }),
            send: async () => {
              liveAdapterSendCalls++;
              throw new Error('live Gmail cadence send must never fire');
            },
          },
        },
        resolveConnectToken: async () => {
          liveTokenResolveCalls++;
          return 'live_gmail_token_never_resolved_for_send';
        },
        shadow,
      },
      { orgId: 'org_shadow', actorId: 'worker', actorKind: 'flow', sourceKind: 'flow', role: 'admin' },
      'cad_1',
    );

    assert.equal(cadenceOut.outcome, 'completed');
    assert.equal(liveAdapterSendCalls, 0);
    assert.equal(liveTokenResolveCalls, 0);
    assert.equal(ingested.length, 1);
    assert.equal(sink.requests.length, 1);
    assert.equal(sink.requests[0].url, '/webhook/crm/cadence_send');
    assert.equal(sink.requests[0].body.payload.toEmail, 'prospect@example.com');

    // OAuthTokenBroker: read-only fetchExternalCalendarBusy stays live while createExternalCalendarEvent is fenced
    let calendarBusyCalls = 0;
    let calendarCreateCalls = 0;
    const brokerPool = {
      connect: async () => ({
        query: async (sql) => {
          if (String(sql).includes('crm_calendar_connections')) {
            return {
              rows: [
                {
                  id: 'cal_1',
                  provider: 'google_calendar',
                  calendar_email: 'rep@archwayai.com',
                  timezone: 'America/Chicago',
                  connect_binding_ref: 'env:TEST_GCAL_TOKEN',
                  status: 'active',
                },
              ],
              rowCount: 1,
            };
          }
          return { rows: [], rowCount: 0 };
        },
        release: () => {},
      }),
    };
    const broker = new OAuthTokenBroker({
      pool: brokerPool,
      stateSigningSecret: 'shadow_state_secret_32_bytes_long_000',
      shadow,
      env: { TEST_GCAL_TOKEN: 'live_gcal_access_token_secret' },
      calendarAdapters: {
        google_calendar: {
          provider: 'google_calendar',
          async fetchFreeBusy() {
            calendarBusyCalls++;
            return [{ start: '2026-12-23T19:00:00.000Z', end: '2026-12-23T19:30:00.000Z' }];
          },
          async createEvent() {
            calendarCreateCalls++;
            throw new Error('live Google Calendar event creation must never fire');
          },
        },
      },
    });

    const busy = await broker.fetchExternalCalendarBusy('org_shadow', 'rep_1', { daysAhead: 3 });
    assert.equal(busy.synced, true);
    assert.equal(calendarBusyCalls, 1);

    const created = await broker.createExternalCalendarEvent('org_shadow', 'rep_1', {
      summary: 'Discovery Call',
      startAt: '2026-12-24T15:00:00.000Z',
      endAt: '2026-12-24T15:30:00.000Z',
      attendeeEmail: 'guest@fieldwork.example',
    });
    assert.equal(calendarCreateCalls, 0);
    assert.equal(created.provider, 'google_calendar');
    assert.equal(created.externalEventId, 'sink_rcpt_2');
    assert.equal(sink.requests.length, 2);
    assert.equal(sink.requests[1].url, '/webhook/crm/calendar_event');
    assert.equal(JSON.stringify(sink.requests[1]).includes('live_gcal_access_token_secret'), false);
  });

  it('rejects leading CRLF header injection in in_reply_to_message_id, references, and thread_id under shadow mode with 0 sink calls', async () => {
    const sink = await startEphemeralSink();
    closers.push(sink.close);

    const fakePool = {
      query: async () => ({ rows: [{ '?column?': 1 }] }),
      connect: async () => ({
        query: async () => ({ rows: [] }),
        release: () => {},
      }),
    };
    const repo = {
      pool: fakePool,
      async getRecord(_actor, slug, id) {
        return { id, object_slug: slug, title: 'Fieldwork Goods Enterprise' };
      },
      async createActivity(_actor, input) {
        return { id: 'act_shadow_crlf', ...input };
      },
    };

    const { app } = createCrmApp({
      repo,
      mail: new ResendMailTransport('re_live_key_must_never_fire', {
        fetch: async () => {
          throw new Error('live Resend must never fire');
        },
      }),
      mailFrom: 'deals@crm.archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'shadow_reply_secret_at_least_32_bytes_long',
      shadow: { enabled: true, sinkUrl: sink.url },
      auth: { standaloneToken: 'tok_shadow_admin', defaultOrgId: 'org_shadow' },
    });

    const poisoned = '\r\nBcc: attacker@evil.test';
    for (const patch of [
      { in_reply_to_message_id: poisoned },
      { references: ['<ok@fieldwork.example>', poisoned] },
      { thread_id: poisoned },
    ]) {
      const composeRes = await app.fetch(
        new Request('http://local/v1/objects/deal/records/01944444-3000-7000-8000-000000000001/compose-email', {
          method: 'POST',
          headers: {
            authorization: 'Bearer tok_shadow_admin',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            to_email: 'vp@fieldwork.example',
            subject: 'Deal Room Follow-up',
            text: 'Poisoned threading header must be rejected.',
            ...patch,
          }),
        }),
      );
      assert.equal(composeRes.status, 422);
      assert.equal((await composeRes.json()).error.code, 'INVALID_REQUEST');

      const sendRes = await app.fetch(
        new Request('http://local/v1/mailboxes/01944444-3000-7000-8000-000000000010/send', {
          method: 'POST',
          headers: {
            authorization: 'Bearer tok_shadow_admin',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            to_email: 'vp@fieldwork.example',
            subject: 'Mailbox Follow-up',
            text: 'Poisoned threading header must be rejected.',
            ...patch,
          }),
        }),
      );
      assert.equal(sendRes.status, 422);
      assert.equal((await sendRes.json()).error.code, 'INVALID_REQUEST');
    }
    assert.equal(sink.requests.length, 0);
  });
});
