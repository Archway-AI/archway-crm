import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmDomainError,
  CrmRepository,
  withOrgReadQuery,
  withOrgWriteQuery,
} from '@archwayai/crm-db';
import { ShadowSinkMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const ORG = 'org_r2_quote_outbox';
const ORG_OTHER = 'org_r2_quote_other';
const TOKEN = 'r2_quote_booking_outbox_token_32_bytes_ok';
const PORTALS_BASE = 'https://portals.r2.example';
const PUBLIC_API_BASE = 'https://api.r2.example';
const TEST_GCAL_ENV_KEY = 'CRM_R2_TEST_GCAL_ACCESS_TOKEN';

function createToggleMailTransport(provider = 'resend') {
  let seq = 0;
  const sent = [];
  let failError = null;
  return {
    provider,
    sent,
    setFailure(err) {
      failError = err;
    },
    async send(msg) {
      if (failError) {
        throw failError;
      }
      sent.push(msg);
      return {
        provider,
        messageId: `${provider}_r2_msg_${++seq}`,
        replyTo: msg.replyTo ?? null,
      };
    },
  };
}

function createAutoApprovingLedger() {
  let seq = 0;
  const warrants = new Map();
  return {
    async propose(req) {
      const actionId = `act_r2_${++seq}`;
      const warrantToken = `war_v1.r2_${seq}`;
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
    async complete(actionId, _warrantToken, outcome) {
      return { receiptId: `rcpt_${actionId}`, status: outcome };
    },
  };
}

function nextFutureMondayUtc() {
  const now = new Date();
  const base = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 2));
  while (base.getUTCDay() !== 1) {
    base.setUTCDate(base.getUTCDate() + 1);
  }
  return base;
}

describe(
  'Astra 6.3 R2 P0-7, P0-9, & 5.5 — Buyer Effect Outbox, Quote Validity/Currency/Shadow Parity, & Duration-Aware Booking Availability (live PG18)',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const suffix = randomBytes(4).toString('hex');
    const scratch = `crm_r2qb_${suffix}`;
    const appPassword = `crm_r2qb_pw_${suffix}_2027!`;
    let serverPool;
    let adminPool;
    let appPool;
    let repo;
    let liveMail;
    let liveEvents;
    let liveApp;
    let drainBuyerEffectOutbox;
    let shadowMail;
    let shadowEvents;
    let shadowApp;
    let companyId;
    let personId;
    let externalBusyByHost;
    let calendarFailError = null;
    const createdCalendarEvents = [];
    const previousGcalToken = process.env[TEST_GCAL_ENV_KEY];

    const callApp = async (targetApp, method, path, { body, unauth = false, orgId = ORG, actorId = 'alice_admin' } = {}) => {
      const headers = {};
      if (!unauth) {
        headers.authorization = `Bearer ${TOKEN}`;
        headers['x-archway-org-id'] = orgId;
        headers['x-archway-actor-id'] = actorId;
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
      return { status: res.status, headers: res.headers, json: await res.json().catch(() => null) };
    };

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      process.env[TEST_GCAL_ENV_KEY] = 'r2_test_gcal_access_token_value';
      externalBusyByHost = new Map();

      serverPool = createCrmPool(ADMIN_URL, { pipeline: false });
      await serverPool.query(`CREATE DATABASE ${scratch}`);
      const url = new URL(ADMIN_URL);
      url.pathname = `/${scratch}`;
      adminPool = createCrmPool(url.toString(), { pipeline: false });
      adminPool.on('error', () => {});
      await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
      url.username = scratch;
      url.password = appPassword;
      appPool = createCrmPool(url.toString(), { pipeline: false });
      appPool.on('error', () => {});
      repo = new CrmRepository(appPool);

      const googleCalendarAdapter = {
        provider: 'google_calendar',
        async fetchFreeBusy(input) {
          return externalBusyByHost.get(input.calendarEmail) ?? [];
        },
        async createEvent(input) {
          if (calendarFailError) {
            throw calendarFailError;
          }
          const id = `gcal_evt_${createdCalendarEvents.length + 1}`;
          const rec = {
            provider: 'google_calendar',
            externalEventId: id,
            htmlLink: `https://calendar.example/event/${id}`,
            meetingLink: `https://meet.example/${id}`,
          };
          createdCalendarEvents.push({ input, result: rec });
          return rec;
        },
      };

      liveMail = createToggleMailTransport('resend');
      liveEvents = new FixtureEvents();
      const created = createCrmApp({
        repo,
        mail: liveMail,
        events: liveEvents,
        ledger: createAutoApprovingLedger(),
        calendarAdapters: { google_calendar: googleCalendarAdapter },
        mailFrom: 'quotes@r2.example',
        replyToDomain: 'inbound.r2.example',
        replySigningSecret: 'r2_reply_secret_32_bytes_minimum_value',
        portalSigningSecret: 'r2_portal_secret_32_bytes_minimum_value',
        portalsBaseUrl: PORTALS_BASE,
        publicBaseUrl: PUBLIC_API_BASE,
        auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
      });
      liveApp = created.app;
      drainBuyerEffectOutbox = created.drainBuyerEffectOutbox;

      shadowMail = new ShadowSinkMailTransport({
        logger: { info: () => {}, warn: () => {} },
      });
      shadowEvents = new FixtureEvents();
      shadowApp = createCrmApp({
        repo,
        mail: shadowMail,
        events: shadowEvents,
        ledger: createAutoApprovingLedger(),
        mailFrom: 'quotes@r2.example',
        replyToDomain: 'inbound.r2.example',
        replySigningSecret: 'r2_reply_secret_32_bytes_minimum_value',
        portalSigningSecret: 'r2_portal_secret_32_bytes_minimum_value',
        portalsBaseUrl: PORTALS_BASE,
        publicBaseUrl: PUBLIC_API_BASE,
        auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
      }).app;

      const pack = JSON.parse(
        readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'),
      );
      const cfgRes = await callApp(liveApp, 'PUT', '/v1/config', { body: { pack, dryRun: false } });
      assert.equal(cfgRes.status, 200, JSON.stringify(cfgRes.json));

      const coRes = await callApp(liveApp, 'POST', '/v1/objects/company/records', {
        body: { name: 'Northwind Freight', domain_norm: 'northwindfreight.example' },
      });
      assert.equal(coRes.status, 201);
      companyId = coRes.json.record.id;

      const personRes = await callApp(liveApp, 'POST', '/v1/objects/person/records', {
        body: {
          first_name: 'Maya',
          last_name: 'Lin',
          primary_email_norm: 'maya@northwindfreight.example',
          company_id: companyId,
          consent_state: 'granted',
        },
      });
      assert.equal(personRes.status, 201);
      personId = personRes.json.record.id;
    });

    after(async () => {
      if (previousGcalToken === undefined) delete process.env[TEST_GCAL_ENV_KEY];
      else process.env[TEST_GCAL_ENV_KEY] = previousGcalToken;
      await liveEvents?.settleHooks().catch(() => {});
      await shadowEvents?.settleHooks().catch(() => {});
      await appPool?.end();
      await adminPool?.end();
      await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`);
      await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
      await serverPool?.end();
    });

    it('P0-7: quote accept survives mail outage with HTTP 200, emits crm_deal_won once, and drainBuyerEffectOutbox sends email once without duplicating events + enforces FORCE RLS', async () => {
      const dealRes = await callApp(liveApp, 'POST', '/v1/objects/deal/records', {
        body: {
          title: 'Outbox Resilience Deal',
          stage_slug: 'proposal',
          amount_cents: 3_000_000,
          currency: 'USD',
          company_id: companyId,
          primary_person_id: personId,
        },
      });
      assert.equal(dealRes.status, 201);
      const dealId = dealRes.json.record.id;

      const quoteRes = await callApp(liveApp, 'POST', `/v1/deals/${dealId}/quotes`, {
        body: {
          title: 'Outbox Quote v1',
          recipient_email: 'maya@northwindfreight.example',
          currency: 'USD',
          line_items: [{ name: 'Core Platform', quantity: 1, unit_price_cents: 3_000_000 }],
        },
      });
      assert.equal(quoteRes.status, 201);
      const quoteId = quoteRes.json.quote.id;

      const tokRes = await callApp(liveApp, 'POST', '/v1/portals/tokens', {
        body: { kind: 'quote_room', target_object_slug: 'quote', target_record_id: quoteId },
      });
      assert.equal(tokRes.status, 201);
      const rawToken = tokRes.json.token;

      const wonBefore = liveEvents.emitted.filter((e) => e.event.event_name === 'crm_deal_won').length;
      const mailBefore = liveMail.sent.length;
      liveMail.setFailure(new Error('Resend 503 outage'));

      try {
        const acceptRes = await callApp(
          liveApp,
          'POST',
          `/v1/public/quotes/${encodeURIComponent(rawToken)}/accept`,
          {
            unauth: true,
            body: {
              signer_name: 'Maya Lin',
              signer_email: 'maya@northwindfreight.example',
              po_number: 'PO-OUTBOX-1',
            },
          },
        );
        assert.equal(acceptRes.status, 200, JSON.stringify(acceptRes.json));
        assert.equal(acceptRes.json.ok, true);
        assert.equal(acceptRes.json.already_accepted, false);
        assert.equal(acceptRes.json.delivery_pending, true);
        assert.deepEqual(acceptRes.json.pending_effects, ['mail_sent']);
        assert.equal(acceptRes.json.quote.status, 'accepted');

        // crm_deal_won was STILL emitted despite the mail outage!
        assert.equal(
          liveEvents.emitted.filter((e) => e.event.event_name === 'crm_deal_won').length,
          wonBefore + 1,
        );
        assert.equal(liveMail.sent.length, mailBefore);

        // Outbox row exists in PG18 with status='retrying' and per-step receipts (mail_sent missing, event_emitted present)
        const outboxBeforeDrain = await withOrgReadQuery(
          appPool,
          ORG,
          `SELECT status, attempts, next_attempt_at, last_error, step_receipts_json
           FROM public.crm_buyer_effect_outbox
           WHERE effect_key = $1`,
          [`quote_accept:${quoteId}`],
        );
        assert.equal(outboxBeforeDrain.rows.length, 1);
        assert.equal(outboxBeforeDrain.rows[0].status, 'retrying');
        assert.equal(Number(outboxBeforeDrain.rows[0].attempts), 1);
        assert.ok(outboxBeforeDrain.rows[0].next_attempt_at);
        assert.match(String(outboxBeforeDrain.rows[0].last_error), /Resend 503 outage/);
        assert.ok(outboxBeforeDrain.rows[0].step_receipts_json.event_emitted);
        assert.ok(outboxBeforeDrain.rows[0].step_receipts_json.estate_handoff);
        assert.ok(outboxBeforeDrain.rows[0].step_receipts_json.owner_notified);
        assert.equal(outboxBeforeDrain.rows[0].step_receipts_json.mail_sent, undefined);

        // FORCE RLS tenant isolation on crm_buyer_effect_outbox
        const otherOrgRows = await withOrgReadQuery(
          appPool,
          ORG_OTHER,
          `SELECT effect_key FROM public.crm_buyer_effect_outbox`,
        );
        assert.equal(otherOrgRows.rows.length, 0);

        // Retrying the buyer HTTP accept returns 200 already_accepted without duplicating crm_deal_won
        const retryAcceptRes = await callApp(
          liveApp,
          'POST',
          `/v1/public/quotes/${encodeURIComponent(rawToken)}/accept`,
          {
            unauth: true,
            body: {
              signer_name: 'Maya Lin',
              signer_email: 'maya@northwindfreight.example',
              po_number: 'PO-OUTBOX-1',
            },
          },
        );
        assert.equal(retryAcceptRes.status, 200);
        assert.equal(retryAcceptRes.json.already_accepted, true);
        assert.equal(retryAcceptRes.json.delivery_pending, true);
        assert.equal(
          liveEvents.emitted.filter((e) => e.event.event_name === 'crm_deal_won').length,
          wonBefore + 1,
        );
      } finally {
        liveMail.setFailure(null);
      }

      // Mail recovers -> drainBuyerEffectOutbox sends confirmation email ONCE without re-emitting crm_deal_won!
      const drained = await drainBuyerEffectOutbox(ORG, { forceDue: true });
      assert.equal(drained.claimed, 1);
      assert.equal(drained.completed, 1);
      assert.equal(drained.retrying, 0);
      assert.equal(liveMail.sent.length, mailBefore + 1);
      assert.equal(liveMail.sent.at(-1).idempotencyKey, `quote_accept_${quoteId}`);
      assert.equal(
        liveEvents.emitted.filter((e) => e.event.event_name === 'crm_deal_won').length,
        wonBefore + 1,
        'drainBuyerEffectOutbox must NOT re-emit crm_deal_won',
      );

      const outboxAfterDrain = await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT status, next_attempt_at, last_error, step_receipts_json
         FROM public.crm_buyer_effect_outbox
         WHERE effect_key = $1`,
        [`quote_accept:${quoteId}`],
      );
      assert.equal(outboxAfterDrain.rows[0].status, 'completed');
      assert.equal(outboxAfterDrain.rows[0].next_attempt_at, null);
      assert.equal(outboxAfterDrain.rows[0].last_error, null);
      assert.ok(outboxAfterDrain.rows[0].step_receipts_json.mail_sent?.message_id);

      // Second drain is a no-op
      const drainedAgain = await drainBuyerEffectOutbox(ORG, { forceDue: true });
      assert.equal(drainedAgain.claimed, 0);
      assert.equal(liveMail.sent.length, mailBefore + 1);
    });

    it('P0-7: booking survives simultaneous calendar AND mail outages with HTTP 201, pauses cadence immediately, and drainBuyerEffectOutbox creates calendar event and sends email once', async () => {
      // Connect Google Calendar for host_outbox
      const calRes = await callApp(liveApp, 'PUT', '/v1/calendars', {
        actorId: 'host_outbox',
        body: {
          provider: 'google_calendar',
          calendar_email: 'host-outbox@r2.example',
          connect_binding_ref: `env:${TEST_GCAL_ENV_KEY}`,
          timezone: 'America/New_York',
          working_hours: { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 17, slotMinutes: 30, bufferMinutes: 0 },
        },
      });
      assert.equal(calRes.status, 200, JSON.stringify(calRes.json));

      // Seed a rep mailbox + active cadence run for Maya so we can prove cadence pauses immediately on booking commit
      const mbRes = await callApp(liveApp, 'POST', '/v1/mailboxes', {
        actorId: 'host_outbox',
        body: {
          provider: 'gmail',
          email_address: 'host-outbox@r2.example',
          connect_binding_ref: `env:${TEST_GCAL_ENV_KEY}`,
        },
      });
      assert.equal(mbRes.status, 201, JSON.stringify(mbRes.json));
      const mailboxId = mbRes.json.mailbox.id;

      await withOrgWriteQuery(
        appPool,
        ORG,
        `INSERT INTO public.crm_cadence_runs
          (org_id, mailbox_id, person_id, cadence_slug, status, current_step, steps_json, started_by)
         VALUES ($1, $2::uuid, $3::uuid, 'outbound_r2_intro', 'active', 0, '[]'::jsonb, 'host_outbox')`,
        [ORG, mailboxId, personId],
      );

      const bookTok = await callApp(liveApp, 'POST', '/v1/portals/tokens', {
        body: {
          kind: 'booking_link',
          slug: 'host_outbox_call',
          config: { host_owner_id: 'host_outbox', duration_minutes: 30 },
        },
      });
      assert.equal(bookTok.status, 201);
      const token = bookTok.json.token;

      const monday = nextFutureMondayUtc();
      // 15:00 UTC = 10:00 AM EST (or 11:00 AM EDT), always inside 09:00-17:00 America/New_York
      const slotStart = new Date(
        Date.UTC(monday.getUTCFullYear(), monday.getUTCMonth(), monday.getUTCDate(), 15, 0, 0),
      ).toISOString();

      const bookingEventsBefore = liveEvents.emitted.filter((e) => e.event.event_name === 'crm_booking_created').length;
      const mailBefore = liveMail.sent.length;
      const calEventsBefore = createdCalendarEvents.length;

      calendarFailError = new Error('Google Calendar 503 unavailable');
      liveMail.setFailure(new Error('Resend 503 unavailable'));
      let bookingId;
      try {
        const res = await callApp(liveApp, 'POST', `/v1/public/bookings/${encodeURIComponent(token)}`, {
          unauth: true,
          body: {
            guest_name: 'Maya Lin',
            guest_email: 'maya@northwindfreight.example',
            company_name: 'Northwind Freight',
            slot_start_at: slotStart,
            duration_minutes: 30,
            timezone: 'America/New_York',
          },
        });
        assert.equal(res.status, 201, JSON.stringify(res.json));
        assert.equal(res.json.ok, true);
        assert.equal(res.json.delivery_pending, true);
        assert.deepEqual(res.json.pending_effects, ['calendar_created', 'mail_sent']);
        assert.equal(res.json.cadences_paused, 1);
        assert.equal(res.json.calendar_event, null);
        bookingId = String(res.json.booking.id);

        // Active cadence is ALREADY paused and crm_booking_created emitted once
        const cadenceCheck = await withOrgReadQuery(
          appPool,
          ORG,
          `SELECT status, stopped_reason FROM public.crm_cadence_runs WHERE person_id = $1::uuid AND cadence_slug = 'outbound_r2_intro'`,
          [personId],
        );
        assert.equal(cadenceCheck.rows[0].status, 'paused');
        assert.equal(cadenceCheck.rows[0].stopped_reason, 'meeting_booked');
        assert.equal(
          liveEvents.emitted.filter((e) => e.event.event_name === 'crm_booking_created').length,
          bookingEventsBefore + 1,
        );
        assert.equal(createdCalendarEvents.length, calEventsBefore);
        assert.equal(liveMail.sent.length, mailBefore);
      } finally {
        calendarFailError = null;
        liveMail.setFailure(null);
      }

      // Calendar + mail recover -> drainBuyerEffectOutbox creates calendar event and sends email ONCE with meeting link
      const drained = await drainBuyerEffectOutbox(ORG, { forceDue: true });
      assert.equal(drained.claimed, 1);
      assert.equal(drained.completed, 1);
      assert.equal(createdCalendarEvents.length, calEventsBefore + 1);
      assert.equal(liveMail.sent.length, mailBefore + 1);
      assert.ok(
        liveMail.sent.at(-1).text.includes(createdCalendarEvents.at(-1).result.meetingLink),
        'Recovered confirmation email should include the newly created meeting link',
      );
      // crm_booking_created is NOT duplicated on retry
      assert.equal(
        liveEvents.emitted.filter((e) => e.event.event_name === 'crm_booking_created').length,
        bookingEventsBefore + 1,
      );

      const outboxRow = await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT status, next_attempt_at, step_receipts_json FROM public.crm_buyer_effect_outbox WHERE effect_key = $1`,
        [`booking_create:${bookingId}`],
      );
      assert.equal(outboxRow.rows[0].status, 'completed');
      assert.equal(outboxRow.rows[0].next_attempt_at, null);
      assert.ok(outboxRow.rows[0].step_receipts_json.calendar_created?.calendar_event?.externalEventId);
      assert.ok(outboxRow.rows[0].step_receipts_json.mail_sent?.message_id);
      assert.equal(outboxRow.rows[0].step_receipts_json.cadences_paused?.count, 1);
    });

    it('P0-9: caps 30-min quote buyer-room expiry, rejects 2020-expired quote accept with 409 QUOTE_EXPIRED, syncs EUR currency to USD deal, guards markQuoteIssued on terminal statuses, and classifies ShadowSinkMailTransport as simulated', async () => {
      // 1. Quote expiring in 30 minutes gets buyer-room expiry <= 30 minutes (NOT 14 days!)
      const shortDealRes = await callApp(liveApp, 'POST', '/v1/objects/deal/records', {
        body: {
          title: 'Short Expiry Deal',
          stage_slug: 'proposal',
          amount_cents: 500_000,
          currency: 'USD',
          company_id: companyId,
          primary_person_id: personId,
        },
      });
      const shortDealId = shortDealRes.json.record.id;
      const thirtyMinExp = new Date(Date.now() + 30 * 60_000);
      const shortQuoteRes = await callApp(liveApp, 'POST', `/v1/deals/${shortDealId}/quotes`, {
        body: {
          title: '30-Minute Flash Quote',
          recipient_email: 'maya@northwindfreight.example',
          currency: 'USD',
          expires_at: thirtyMinExp.toISOString(),
          line_items: [{ name: 'Flash Pack', quantity: 1, unit_price_cents: 500_000 }],
        },
      });
      assert.equal(shortQuoteRes.status, 201);
      const shortQuoteId = shortQuoteRes.json.quote.id;

      const issueShortRes = await callApp(liveApp, 'POST', `/v1/quotes/${shortQuoteId}/decide`, {
        body: { decision: 'approve', recipient_email: 'maya@northwindfreight.example' },
      });
      assert.equal(issueShortRes.status, 200, JSON.stringify(issueShortRes.json));

      const shortPortalRows = await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT expires_at FROM public.crm_portal_tokens WHERE kind = 'quote_room' AND target_record_id = $1::uuid`,
        [shortQuoteId],
      );
      assert.equal(shortPortalRows.rows.length, 1);
      const portalExpMs = Date.parse(String(shortPortalRows.rows[0].expires_at));
      assert.ok(
        portalExpMs <= thirtyMinExp.getTime() + 1_000,
        `Buyer room expiry ${shortPortalRows.rows[0].expires_at} exceeded 30m quote expiry ${thirtyMinExp.toISOString()}`,
      );
      assert.ok(
        portalExpMs < Date.now() + 35 * 60_000,
        'Buyer room expiry must NOT fall back to 14 days when < 1 hour remains',
      );

      // 2. Quote with expires_at in 2020 is rejected with 409 QUOTE_EXPIRED on issue AND on accept
      const expDealRes = await callApp(liveApp, 'POST', '/v1/objects/deal/records', {
        body: {
          title: 'Expired Quote Deal',
          stage_slug: 'proposal',
          amount_cents: 400_000,
          currency: 'USD',
          company_id: companyId,
          primary_person_id: personId,
        },
      });
      const expDealId = expDealRes.json.record.id;
      const expQuoteRes = await callApp(liveApp, 'POST', `/v1/deals/${expDealId}/quotes`, {
        body: {
          title: '2020 Expired Quote',
          recipient_email: 'maya@northwindfreight.example',
          currency: 'USD',
          expires_at: '2020-01-01T00:00:00.000Z',
          line_items: [{ name: 'Legacy Plan', quantity: 1, unit_price_cents: 400_000 }],
        },
      });
      assert.equal(expQuoteRes.status, 201);
      const expQuoteId = expQuoteRes.json.quote.id;

      // Issuing an already-expired quote returns 409 QUOTE_EXPIRED
      const mailCountBeforeExpiredIssue = liveMail.sent.length;
      const issueExpiredRes = await callApp(liveApp, 'POST', `/v1/quotes/${expQuoteId}/decide`, {
        body: { decision: 'approve', recipient_email: 'maya@northwindfreight.example' },
      });
      assert.equal(issueExpiredRes.status, 409, JSON.stringify(issueExpiredRes.json));
      assert.equal(issueExpiredRes.json.error.code, 'QUOTE_EXPIRED');
      assert.equal(liveMail.sent.length, mailCountBeforeExpiredIssue);

      // Even if quote status was 'sent' with an active portal token, acceptPublicQuote enforces expires_at <= now()
      await withOrgWriteQuery(
        appPool,
        ORG,
        `UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1::uuid`,
        [expQuoteId],
      );
      const expTokRes = await callApp(liveApp, 'POST', '/v1/portals/tokens', {
        body: { kind: 'quote_room', target_object_slug: 'quote', target_record_id: expQuoteId },
      });
      assert.equal(expTokRes.status, 201);

      const acceptExpRes = await callApp(
        liveApp,
        'POST',
        `/v1/public/quotes/${encodeURIComponent(expTokRes.json.token)}/accept`,
        {
          unauth: true,
          body: { signer_name: 'Maya Lin', signer_email: 'maya@northwindfreight.example' },
        },
      );
      assert.equal(acceptExpRes.status, 409, JSON.stringify(acceptExpRes.json));
      assert.equal(acceptExpRes.json.error.code, 'QUOTE_EXPIRED');

      const expQuoteAfter = await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT status FROM public.crm_quotes WHERE id = $1::uuid`,
        [expQuoteId],
      );
      assert.equal(expQuoteAfter.rows[0].status, 'expired');

      // 3. Accepting EUR quote (sync_to_deal: false) on USD deal updates BOTH amount_cents AND currency='EUR'
      const fxDealRes = await callApp(liveApp, 'POST', '/v1/objects/deal/records', {
        body: {
          title: 'Multi-Currency Expansion Deal',
          stage_slug: 'proposal',
          amount_cents: 100_000,
          currency: 'USD',
          company_id: companyId,
          primary_person_id: personId,
        },
      });
      const fxDealId = fxDealRes.json.record.id;
      const eurQuoteRes = await callApp(liveApp, 'POST', `/v1/deals/${fxDealId}/quotes`, {
        body: {
          title: 'EMEA EUR Quote',
          recipient_email: 'maya@northwindfreight.example',
          currency: 'EUR',
          sync_to_deal: false,
          line_items: [{ name: 'EMEA Annual Suite', quantity: 1, unit_price_cents: 250_000 }],
        },
      });
      assert.equal(eurQuoteRes.status, 201);
      const eurQuoteId = eurQuoteRes.json.quote.id;

      // Deal stays USD 100_000 before acceptance
      const dealBeforeAccept = await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT amount_cents, currency, status FROM public.crm_deals WHERE id = $1::uuid`,
        [fxDealId],
      );
      assert.equal(Number(dealBeforeAccept.rows[0].amount_cents), 100_000);
      assert.equal(dealBeforeAccept.rows[0].currency, 'USD');

      const eurTokRes = await callApp(liveApp, 'POST', '/v1/portals/tokens', {
        body: { kind: 'quote_room', target_object_slug: 'quote', target_record_id: eurQuoteId },
      });
      const acceptEurRes = await callApp(
        liveApp,
        'POST',
        `/v1/public/quotes/${encodeURIComponent(eurTokRes.json.token)}/accept`,
        {
          unauth: true,
          body: { signer_name: 'Maya Lin', signer_email: 'maya@northwindfreight.example' },
        },
      );
      assert.equal(acceptEurRes.status, 200, JSON.stringify(acceptEurRes.json));

      const dealAfterAccept = await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT amount_cents, currency, status FROM public.crm_deals WHERE id = $1::uuid`,
        [fxDealId],
      );
      assert.equal(dealAfterAccept.rows[0].status, 'won');
      assert.equal(Number(dealAfterAccept.rows[0].amount_cents), 250_000);
      assert.equal(dealAfterAccept.rows[0].currency, 'EUR');

      // 4. markQuoteIssued refuses to revert an accepted (or expired) quote back to 'sent'
      const actorCtx = {
        orgId: ORG,
        actorId: 'alice_admin',
        actorKind: 'user',
        sourceKind: 'api',
        role: 'admin',
      };
      await assert.rejects(
        () =>
          repo.markQuoteIssued(actorCtx, eurQuoteId, {
            ledgerActionId: 'act_stale',
            ledgerReceiptId: 'rcpt_stale',
            providerMessageId: 'msg_stale',
            provider: 'resend',
          }),
        (err) => err instanceof CrmDomainError && err.status === 409 && err.code === 'QUOTE_TERMINAL_STATE',
      );
      const eurQuoteAfterStale = await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT status FROM public.crm_quotes WHERE id = $1::uuid`,
        [eurQuoteId],
      );
      assert.equal(eurQuoteAfterStale.rows[0].status, 'accepted');

      await assert.rejects(
        () =>
          repo.markQuoteIssued(actorCtx, expQuoteId, {
            ledgerActionId: 'act_stale_exp',
            ledgerReceiptId: 'rcpt_stale_exp',
            providerMessageId: 'msg_stale_exp',
            provider: 'resend',
          }),
        (err) => err instanceof CrmDomainError && err.status === 409 && err.code === 'QUOTE_TERMINAL_STATE',
      );

      // 5. ShadowSinkMailTransport returns simulated:true, delivery_status:'simulated', keeps quote pre-sent
      const shadowDealRes = await callApp(shadowApp, 'POST', '/v1/objects/deal/records', {
        body: {
          title: 'Shadow Parity Deal',
          stage_slug: 'proposal',
          amount_cents: 800_000,
          currency: 'USD',
          company_id: companyId,
          primary_person_id: personId,
        },
      });
      const shadowQuoteRes = await callApp(shadowApp, 'POST', `/v1/deals/${shadowDealRes.json.record.id}/quotes`, {
        body: {
          title: 'Shadow Sink Quote',
          recipient_email: 'maya@northwindfreight.example',
          currency: 'USD',
          line_items: [{ name: 'Shadow Tier', quantity: 1, unit_price_cents: 800_000 }],
        },
      });
      const shadowQuoteId = shadowQuoteRes.json.quote.id;
      const issuedEventsBefore = shadowEvents.emitted.filter((e) => e.event.event_name === 'crm_quote_issued').length;

      const shadowIssueRes = await callApp(shadowApp, 'POST', `/v1/quotes/${shadowQuoteId}/decide`, {
        body: { decision: 'approve', recipient_email: 'maya@northwindfreight.example' },
      });
      assert.equal(shadowIssueRes.status, 200, JSON.stringify(shadowIssueRes.json));
      assert.equal(shadowIssueRes.json.simulated, true);
      assert.equal(shadowIssueRes.json.delivery_status, 'simulated');
      assert.equal(shadowIssueRes.json.status, 'draft');
      assert.equal(shadowIssueRes.json.provider, 'shadow_sink');
      assert.equal(
        shadowEvents.emitted.filter((e) => e.event.event_name === 'crm_quote_issued').length,
        issuedEventsBefore,
      );

      const shadowQuoteDb = await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT status, delivery_status FROM public.crm_quotes WHERE id = $1::uuid`,
        [shadowQuoteId],
      );
      assert.equal(shadowQuoteDb.rows[0].status, 'draft');
      assert.equal(shadowQuoteDb.rows[0].delivery_status, 'simulated');
    });

    it('Section 5.5: 60-minute booking portal with externalBusy at 9:45 AM excludes 9:00 AM slot AND rejects 9:00 AM POST with HTTP 409', async () => {
      const hostEmail = 'host-60m@r2.example';
      const calRes = await callApp(liveApp, 'PUT', '/v1/calendars', {
        actorId: 'host_60m',
        body: {
          provider: 'google_calendar',
          calendar_email: hostEmail,
          connect_binding_ref: `env:${TEST_GCAL_ENV_KEY}`,
          timezone: 'UTC',
          working_hours: {
            days: [1],
            startHour: 9,
            endHour: 17,
            slotMinutes: 30,
            bufferMinutes: 0,
          },
        },
      });
      assert.equal(calRes.status, 200, JSON.stringify(calRes.json));

      const monday = nextFutureMondayUtc();
      const y = monday.getUTCFullYear();
      const m = monday.getUTCMonth();
      const d = monday.getUTCDate();
      const slot900Iso = new Date(Date.UTC(y, m, d, 9, 0, 0)).toISOString();
      const busy945Start = new Date(Date.UTC(y, m, d, 9, 45, 0)).toISOString();
      const busy1015End = new Date(Date.UTC(y, m, d, 10, 15, 0)).toISOString();
      const slot1030Iso = new Date(Date.UTC(y, m, d, 10, 30, 0)).toISOString();

      externalBusyByHost.set(hostEmail, [{ start: busy945Start, end: busy1015End }]);

      const portalRes = await callApp(liveApp, 'POST', '/v1/portals/tokens', {
        body: {
          kind: 'booking_link',
          slug: 'host_60m_deep_dive',
          config: { host_owner_id: 'host_60m', duration_minutes: 60 },
        },
      });
      assert.equal(portalRes.status, 201);
      const token = portalRes.json.token;

      // 1. Discovery excludes 9:00 AM (and 9:30, 10:00) for a 60-minute portal when busy at 9:45-10:15
      const slotsRes = await callApp(liveApp, 'GET', `/v1/public/bookings/${encodeURIComponent(token)}/slots?days=10`, {
        unauth: true,
      });
      assert.equal(slotsRes.status, 200, JSON.stringify(slotsRes.json));
      assert.equal(slotsRes.json.external_calendar_synced, true);
      assert.ok(slotsRes.json.slots.length > 0);
      for (const s of slotsRes.json.slots) {
        assert.equal(s.duration_minutes, 60);
        assert.equal(Date.parse(s.end_at) - Date.parse(s.start_at), 60 * 60_000);
      }
      const offeredStarts = slotsRes.json.slots.map((s) => s.start_at);
      assert.equal(
        offeredStarts.includes(slot900Iso),
        false,
        `9:00 AM 60-min slot must be excluded when externalBusy starts at 9:45 AM; offered=${JSON.stringify(offeredStarts)}`,
      );
      assert.ok(
        offeredStarts.includes(slot1030Iso),
        `10:30 AM 60-min slot should be offered; offered=${JSON.stringify(offeredStarts)}`,
      );

      // 2. Direct POST for 9:00 AM (60-min) is rejected with HTTP 409 BOOKING_SLOT_UNAVAILABLE
      const conflictRes = await callApp(liveApp, 'POST', `/v1/public/bookings/${encodeURIComponent(token)}`, {
        unauth: true,
        body: {
          guest_name: 'Conflict Guest',
          guest_email: 'conflict60m@northwindfreight.example',
          slot_start_at: slot900Iso,
          duration_minutes: 60,
          timezone: 'UTC',
        },
      });
      assert.equal(conflictRes.status, 409, JSON.stringify(conflictRes.json));
      assert.equal(conflictRes.json.error.code, 'BOOKING_SLOT_UNAVAILABLE');

      const rejectedBookings = await withOrgReadQuery(
        appPool,
        ORG,
        `SELECT id FROM public.crm_bookings WHERE host_owner_id = 'host_60m'`,
      );
      assert.equal(rejectedBookings.rows.length, 0);

      // 3. Direct POST for 10:30 AM (60-min, clear of externalBusy) succeeds with HTTP 201
      const okRes = await callApp(liveApp, 'POST', `/v1/public/bookings/${encodeURIComponent(token)}`, {
        unauth: true,
        body: {
          guest_name: 'Clear Slot Guest',
          guest_email: 'clear60m@northwindfreight.example',
          slot_start_at: slot1030Iso,
          duration_minutes: 60,
          timezone: 'UTC',
        },
      });
      assert.equal(okRes.status, 201, JSON.stringify(okRes.json));
      assert.equal(okRes.json.delivery_pending, false);
    });
  },
);
