import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmBuyerEffectOutboxRepository,
  CrmPhase2Repository,
  CrmRepository,
  CrmSubscriptionsRepository,
  CrmV20Repository,
  getOutboundMailIntent,
  mergeRecordsReversible,
  undoRecordMerge,
  withOrgReadQuery,
  withOrgWriteQuery,
} from '@archwayai/crm-db';
import {
  fetchGmailBackfillPage,
  GmailWorkspaceAdapter,
  MailTransportError,
  RESEND_IDEMPOTENCY_TTL_MS,
  SandboxMailTransport,
} from '@archwayai/crm-mail';
import { prepareMailboxMessage } from '@archwayai/crm-workers';
import { createBuyerEffectDispatcher } from '../dist/buyer-effects.js';
import { createCrmApp } from '../dist/index.js';
import { buildCrmOpenApiSpec } from '../dist/openapi.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe(
  'Wave 16B Live PG18: P0-3 Provider-Switch/Resend-24h/Form-AutoReply, P0-4 Gmail AttachmentId, P0-6 Merge ARR & Cadences, P1-1 OpenAPI Plan',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    let adminPool;
    let appPool;
    const appRole = `crm_app_w16b_${Date.now().toString(36)}`;
    const appPassword = `w16b_${randomBytes(16).toString('hex')}`;
    const token = `tok_w16b_${randomBytes(8).toString('hex')}`;
    const portalSecret = `w16b_portal_secret_${randomBytes(16).toString('hex')}`;

    const makeOrgId = (suffix) => `org_w16b_${suffix}_${randomBytes(3).toString('hex')}`;
    const makeActor = (orgId) => ({
      orgId,
      actorId: 'founder-w16b',
      actorKind: 'person',
      sourceKind: 'api',
      role: 'admin',
    });
    const authHeaders = (orgId, extra = {}) => ({
      authorization: `Bearer ${token}`,
      'x-org-id': orgId,
      'x-actor-id': 'founder-w16b',
      'x-role': 'admin',
      'content-type': 'application/json',
      ...extra,
    });

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      adminPool = createCrmPool(ADMIN_URL, { max: 4 });
      await applyCrmMigrations(adminPool, { appRole, appPassword });
      const appUrl = new URL(ADMIN_URL);
      appUrl.username = appRole;
      appUrl.password = appPassword;
      appPool = createCrmPool(appUrl.toString(), { max: 16 });
    });

    after(async () => {
      await appPool?.end();
      await adminPool?.end();
    });

    it('P0-3A: Unresolved SES receipt dead-letters with 0 sends after switching to Resend or Sandbox, and Resend dead-letters after 24h TTL across buyer-effects, compose-email, and quote delivery', async () => {
      const orgId = makeOrgId('p03a');
      const actor = makeActor(orgId);
      const repo = new CrmRepository(appPool);
      const phase2 = new CrmPhase2Repository(appPool);
      const v20 = new CrmV20Repository(appPool);
      const outbox = new CrmBuyerEffectOutboxRepository(appPool);
      const events = new FixtureEvents();
      const mailFrom = 'deals@archway-w16b.example';

      const makeQuotePayload = (quoteId) => ({
        quote: {
          id: quoteId,
          version_num: 1,
          title: 'Enterprise Plan',
          total_cents: 1_200_000,
          currency: 'USD',
          signed_at: '2026-12-20T00:00:00.000Z',
        },
        dealId: randomUUID(),
        deal: null,
        company: null,
        line_items: [],
        signers: [],
        signer: { signer_name: 'Maya Buyer', signer_email: 'maya@buyer-w16b.example' },
        dealTransitionedToWon: false,
        wonStageSlug: null,
      });

      const noopOAuth = { createExternalCalendarEvent: async () => null };
      const notifyOwner = (a, input) => v20.createNotification(a, input);

      // 1. Seed unresolved SES attempt -> switch transport to Resend -> MUST dead-letter with 0 sends!
      const effectSesToResend = `quote_accept:${randomUUID()}`;
      await withOrgWriteQuery(
        appPool,
        orgId,
        `INSERT INTO public.crm_buyer_effect_outbox
          (org_id, effect_key, kind, payload_json, step_receipts_json, status, attempts, lease_id, next_attempt_at)
         VALUES ($1, $2, 'quote_accepted', $3::jsonb, $4::jsonb, 'retrying', 1, NULL, now() - interval '1 minute')`,
        [
          orgId,
          effectSesToResend,
          JSON.stringify(makeQuotePayload(randomUUID())),
          JSON.stringify({
            mail_attempt_started: {
              completed_at: '2026-12-20T00:00:00.000Z',
              started_at: '2026-12-20T00:00:00.000Z',
              provider: 'ses',
              from_address: mailFrom,
              supports_provider_idempotency: false,
              idempotency_expires_at: null,
              state: 'dispatched_unresolved',
            },
          }),
        ],
      );

      let resendCalls = 0;
      const resendTransport = {
        provider: 'resend',
        supportsProviderIdempotency: true,
        async send(msg) {
          resendCalls += 1;
          return { provider: 'resend', messageId: `re_ok_${resendCalls}`, replyTo: msg.replyTo ?? null };
        },
      };
      const resendDispatcher = createBuyerEffectDispatcher({
        outbox,
        phase2,
        oauthBroker: noopOAuth,
        mailTransport: resendTransport,
        mailFrom,
        events,
        notifyOwner,
      });
      const drain1 = await resendDispatcher.drainBuyerEffectOutbox(orgId, { forceDue: true });
      assert.equal(drain1.deadLettered, 1, 'SES -> Resend switch must dead-letter');
      assert.equal(drain1.completed, 0, 'SES -> Resend switch must NOT complete');
      assert.equal(resendCalls, 0, 'SES -> Resend switch must perform 0 send attempts');
      const row1 = await outbox.getByKey(orgId, effectSesToResend);
      assert.equal(row1.status, 'dead_letter');
      assert.equal(row1.payload_json.delivery_uncertain, true);
      assert.equal(row1.payload_json.delivery_uncertain_provider, 'ses');

      // 2. Seed unresolved SES attempt -> switch transport to Sandbox -> MUST dead-letter with 0 sends!
      const effectSesToSandbox = `quote_accept:${randomUUID()}`;
      await withOrgWriteQuery(
        appPool,
        orgId,
        `INSERT INTO public.crm_buyer_effect_outbox
          (org_id, effect_key, kind, payload_json, step_receipts_json, status, attempts, lease_id, next_attempt_at)
         VALUES ($1, $2, 'quote_accepted', $3::jsonb, $4::jsonb, 'retrying', 1, NULL, now() - interval '1 minute')`,
        [
          orgId,
          effectSesToSandbox,
          JSON.stringify(makeQuotePayload(randomUUID())),
          JSON.stringify({
            mail_attempt_started: {
              completed_at: '2026-12-20T00:00:00.000Z',
              started_at: '2026-12-20T00:00:00.000Z',
              provider: 'ses',
            },
          }),
        ],
      );
      const sandbox = new SandboxMailTransport();
      const sandboxDispatcher = createBuyerEffectDispatcher({
        outbox,
        phase2,
        oauthBroker: noopOAuth,
        mailTransport: sandbox,
        mailFrom,
        events,
        notifyOwner,
      });
      const drain2 = await sandboxDispatcher.drainBuyerEffectOutbox(orgId, { forceDue: true });
      assert.equal(drain2.deadLettered, 1, 'SES -> Sandbox switch must dead-letter');
      assert.equal(sandbox.sent.length, 0, 'SES -> Sandbox switch must perform 0 send attempts');
      const row2 = await outbox.getByKey(orgId, effectSesToSandbox);
      assert.equal(row2.status, 'dead_letter');
      assert.equal(row2.payload_json.delivery_uncertain, true);

      // 3. Resend ambiguous 502 retries cleanly inside 24h (preserving first_dispatched_at) and dead-letters at t + 25h with 0 sends!
      const t0 = Date.parse('2026-12-20T00:00:00.000Z');
      let nowMs = t0;
      let flakyResendCalls = 0;
      const flakyResend = {
        provider: 'resend',
        supportsProviderIdempotency: true,
        async send() {
          flakyResendCalls += 1;
          throw new MailTransportError('resend', 502, false, 'Resend API error 502: Bad Gateway');
        },
      };
      const clockedResendDispatcher = createBuyerEffectDispatcher({
        outbox,
        phase2,
        oauthBroker: noopOAuth,
        mailTransport: flakyResend,
        mailFrom,
        events,
        notifyOwner,
        now: () => new Date(nowMs),
      });
      const effectResendTtl = `quote_accept:${randomUUID()}`;
      await withOrgWriteQuery(
        appPool,
        orgId,
        `INSERT INTO public.crm_buyer_effect_outbox
          (org_id, effect_key, kind, payload_json, step_receipts_json, status, attempts, lease_id, next_attempt_at)
         VALUES ($1, $2, 'quote_accepted', $3::jsonb, '{}'::jsonb, 'pending', 0, NULL, now() - interval '1 minute')`,
        [orgId, effectResendTtl, JSON.stringify(makeQuotePayload(randomUUID()))],
      );

      // Attempt 1 at t0: ambiguous 502 -> retrying with 24h idempotency_expires_at
      const r1 = await clockedResendDispatcher.drainBuyerEffectOutbox(orgId, { forceDue: true });
      assert.equal(r1.retrying, 1);
      assert.equal(flakyResendCalls, 1);
      const afterR1 = await outbox.getByKey(orgId, effectResendTtl);
      assert.equal(afterR1.step_receipts_json.mail_attempt_started.provider, 'resend');
      assert.equal(afterR1.step_receipts_json.mail_attempt_started.supports_provider_idempotency, true);
      assert.equal(afterR1.step_receipts_json.mail_attempt_started.first_dispatched_at, new Date(t0).toISOString());
      assert.equal(
        afterR1.step_receipts_json.mail_attempt_started.idempotency_expires_at,
        new Date(t0 + RESEND_IDEMPOTENCY_TTL_MS).toISOString(),
      );

      // Attempt 2 at t0 + 1h: within 24h window -> retries and preserves original first_dispatched_at
      nowMs = t0 + 1 * 3600_000;
      const r2 = await clockedResendDispatcher.drainBuyerEffectOutbox(orgId, { forceDue: true });
      assert.equal(r2.retrying, 1);
      assert.equal(flakyResendCalls, 2);
      const afterR2 = await outbox.getByKey(orgId, effectResendTtl);
      assert.equal(afterR2.step_receipts_json.mail_attempt_started.first_dispatched_at, new Date(t0).toISOString());
      assert.equal(
        afterR2.step_receipts_json.mail_attempt_started.idempotency_expires_at,
        new Date(t0 + RESEND_IDEMPOTENCY_TTL_MS).toISOString(),
      );

      // Attempt 3 at t0 + 25h: past Resend 24h TTL -> MUST dead-letter with 0 additional sends!
      nowMs = t0 + 25 * 3600_000;
      const r3 = await clockedResendDispatcher.drainBuyerEffectOutbox(orgId, { forceDue: true });
      assert.equal(r3.deadLettered, 1, 'Expired Resend 24h idempotency window must dead-letter');
      assert.equal(flakyResendCalls, 2, 'Expired Resend 24h window must perform 0 additional sends');
      const afterR3 = await outbox.getByKey(orgId, effectResendTtl);
      assert.equal(afterR3.status, 'dead_letter');
      assert.equal(afterR3.payload_json.delivery_uncertain, true);

      // 4. Verify compose-email (crm_outbound_mail_intents) enforces provider-switch fail-closed after Resend 502!
      let composeResendCalls = 0;
      const flakyComposeResend = {
        provider: 'resend',
        supportsProviderIdempotency: true,
        async send() {
          composeResendCalls += 1;
          throw new MailTransportError('resend', 502, false, 'Resend API error 502');
        },
      };
      const composeApp1 = createCrmApp({
        repo,
        events,
        mail: flakyComposeResend,
        mailFrom,
        portalSecret,
        auth: { standaloneToken: token, defaultOrgId: orgId },
      }).app;
      const pRes = await composeApp1.fetch(
        new Request('http://local/v1/objects/person/records', {
          method: 'POST',
          headers: authHeaders(orgId),
          body: JSON.stringify({ first_name: 'Sam', last_name: 'Lead', primary_email_norm: 'sam@w16b.example' }),
        }),
      );
      const personId = (await pRes.json()).record.id;
      const composeIdem = `idem-resend-switch-${randomUUID()}`;
      const composeBody = JSON.stringify({
        to_email: 'sam@w16b.example',
        subject: 'Hello Sam',
        text: 'Checking in on the renewal.',
      });
      const firstCompose = await composeApp1.fetch(
        new Request(`http://local/v1/objects/person/records/${personId}/compose-email`, {
          method: 'POST',
          headers: authHeaders(orgId, { 'idempotency-key': composeIdem }),
          body: composeBody,
        }),
      );
      assert.equal(firstCompose.status, 500);
      assert.equal(composeResendCalls, 1);

      // Switch compose app to Sandbox transport and retry same Idempotency-Key -> MUST fail closed (409, 0 sends)!
      const sandboxCompose = new SandboxMailTransport();
      const composeApp2 = createCrmApp({
        repo,
        events,
        mail: sandboxCompose,
        mailFrom,
        portalSecret,
        auth: { standaloneToken: token, defaultOrgId: orgId },
      }).app;
      const switchedCompose = await composeApp2.fetch(
        new Request(`http://local/v1/objects/person/records/${personId}/compose-email`, {
          method: 'POST',
          headers: authHeaders(orgId, { 'idempotency-key': composeIdem }),
          body: composeBody,
        }),
      );
      assert.equal(switchedCompose.status, 409);
      const switchedJson = await switchedCompose.json();
      assert.equal(switchedJson.error.code, 'EMAIL_DELIVERY_UNCERTAIN');
      assert.equal(sandboxCompose.sent.length, 0, 'Switched transport must NOT duplicate compose-email');

      // 5. Verify quote delivery reserveQuoteIssueDispatch enforces provider-switch fail-closed after Resend 502!
      const dealRow = await repo.createRecord(actor, 'deal', { title: 'Quote Switch Deal', amount_cents: 500_000 });
      const { quote: quoteRow } = await repo.createQuote(actor, String(dealRow.id), {
        title: 'Switch Quote',
        currency: 'USD',
        recipient_email: 'sam@w16b.example',
        line_items: [{ name: 'Pro Plan', quantity: 1, unit_price_cents: 500_000, billing_interval: 'annual' }],
      });
      await repo.reserveQuoteIssueDispatch(actor, String(quoteRow.id), {
        provider: 'resend',
        fromAddress: mailFrom,
        operationKey: `quote_issue_${quoteRow.id}`,
        requestDigest: 'a'.repeat(64),
        supportsProviderIdempotency: true,
        recipientEmail: 'sam@w16b.example',
      });
      await repo.recordQuoteDeliveryAttempt(actor, String(quoteRow.id), {
        attempted_at: new Date().toISOString(),
        provider: 'resend',
        message_id: null,
        delivery_status: 'failed',
        recipient_email: 'sam@w16b.example',
        buyer_room_url: null,
        pdf_url: null,
        error: 'Resend API error 502',
        ledger_action_id: null,
        ledger_receipt_id: null,
        attempt_state: 'dispatched_unresolved',
      });
      await assert.rejects(
        () =>
          repo.reserveQuoteIssueDispatch(actor, String(quoteRow.id), {
            provider: 'sandbox',
            fromAddress: mailFrom,
            operationKey: `quote_issue_${quoteRow.id}`,
            requestDigest: 'a'.repeat(64),
            supportsProviderIdempotency: true,
            recipientEmail: 'sam@w16b.example',
          }),
        (err) => err?.code === 'QUOTE_DELIVERY_UNCERTAIN',
      );
      const qAfterSwitch = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT delivery_status FROM public.crm_quotes WHERE id = $1`,
        [quoteRow.id],
      );
      assert.equal(qAfterSwitch.rows[0].delivery_status, 'delivery_uncertain');
    });

    it('P0-3B: Form auto-replies persist durable crm_outbound_mail_intents, surface uncertain SES sends in delivery-health, and prevent duplicate retries', async () => {
      const orgId = makeOrgId('p03b');
      const repo = new CrmRepository(appPool);
      const events = new FixtureEvents();

      let sesCalls = 0;
      const flakySes = {
        provider: 'ses',
        supportsProviderIdempotency: false,
        async send() {
          sesCalls += 1;
          throw new Error('socket hang up during SES SendEmail');
        },
      };

      const appSes = createCrmApp({
        repo,
        events,
        mail: flakySes,
        mailFrom: 'forms@archway-w16b.example',
        portalSecret,
        auth: { standaloneToken: token, defaultOrgId: orgId },
      }).app;

      const tokenRes = await appSes.fetch(
        new Request('http://local/v1/portals/tokens', {
          method: 'POST',
          headers: authHeaders(orgId),
          body: JSON.stringify({
            kind: 'lead_form',
            slug: 'demo_intake_w16b',
            config: { title: 'Request a Demo', create_deal: true, auto_enrich: false },
          }),
        }),
      );
      assert.equal(tokenRes.status, 201);
      const { token: formToken } = await tokenRes.json();

      // 1. Submit form when SES drops response -> lead routed (201) + durable intent marked delivery_uncertain
      const subId1 = `sub_ses_${randomUUID().slice(0, 12)}`;
      const formPayload = {
        email: 'buyer.form@w16b.example',
        first_name: 'Clara',
        last_name: 'Form',
        company_name: 'FormCorp',
      };
      const submit1 = await appSes.fetch(
        new Request(`http://local/v1/public/forms/${encodeURIComponent(formToken)}/submit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': subId1 },
          body: JSON.stringify(formPayload),
        }),
      );
      assert.equal(submit1.status, 201);
      assert.equal(sesCalls, 1);

      const intentKey1 = `form_submission:${subId1}:auto_reply`;
      const intent1 = await getOutboundMailIntent({ pool: appPool, orgId }, intentKey1);
      assert.ok(intent1, 'Expected durable form auto-reply intent row');
      assert.equal(intent1.state, 'delivery_uncertain');
      assert.equal(intent1.transport_provider, 'ses');

      // Verify Delivery Health surfaces the uncertain form confirmation
      const healthRes = await appSes.fetch(
        new Request('http://local/v1/ops/delivery-health', {
          method: 'GET',
          headers: authHeaders(orgId),
        }),
      );
      assert.equal(healthRes.status, 200);
      const healthJson = await healthRes.json();
      assert.ok(healthJson.summary.uncertain_outbound_mail_intents_count >= 1);
      assert.ok(
        healthJson.uncertain_outbound_mail_intents.some(
          (item) => item.intent_key === intentKey1 && item.state === 'delivery_uncertain',
        ),
        'Expected uncertain form auto-reply in GET /v1/ops/delivery-health',
      );

      // 2. Retry same submission even after switching transport to healthy Sandbox -> MUST NOT duplicate auto-reply!
      const healthySandbox = new SandboxMailTransport();
      const appSandbox = createCrmApp({
        repo,
        events,
        mail: healthySandbox,
        mailFrom: 'forms@archway-w16b.example',
        portalSecret,
        auth: { standaloneToken: token, defaultOrgId: orgId },
      }).app;
      const retryUncertain = await appSandbox.fetch(
        new Request(`http://local/v1/public/forms/${encodeURIComponent(formToken)}/submit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': subId1 },
          body: JSON.stringify(formPayload),
        }),
      );
      assert.equal(retryUncertain.status, 201);
      assert.equal(healthySandbox.sent.length, 0, 'Uncertain form auto-reply must NOT resend on retry');

      // 3. Healthy submission completes intent and prevents duplicate sends on retry
      const subId2 = `sub_ok_${randomUUID().slice(0, 12)}`;
      const okSubmit1 = await appSandbox.fetch(
        new Request(`http://local/v1/public/forms/${encodeURIComponent(formToken)}/submit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': subId2 },
          body: JSON.stringify({
            email: 'second.buyer@w16b.example',
            first_name: 'Devon',
            company_name: 'SecondCorp',
          }),
        }),
      );
      assert.equal(okSubmit1.status, 201);
      assert.equal(healthySandbox.sent.length, 1);
      const intent2 = await getOutboundMailIntent(
        { pool: appPool, orgId },
        `form_submission:${subId2}:auto_reply`,
      );
      assert.equal(intent2.state, 'completed');

      const okSubmitRetry = await appSandbox.fetch(
        new Request(`http://local/v1/public/forms/${encodeURIComponent(formToken)}/submit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'idempotency-key': subId2 },
          body: JSON.stringify({
            email: 'second.buyer@w16b.example',
            first_name: 'Devon',
            company_name: 'SecondCorp',
          }),
        }),
      );
      assert.equal(okSubmitRetry.status, 201);
      assert.equal(healthySandbox.sent.length, 1, 'Completed form auto-reply must NOT duplicate on retry');
    });

    it('P0-4: Gmail attachmentId body retrieval detects opt-out and failed fetch opens review hold across both incremental sync and historical backfill on live PG', async () => {
      const orgId = makeOrgId('p04');
      const actor = makeActor(orgId);
      const repo = new CrmRepository(appPool);
      const phase2 = new CrmPhase2Repository(appPool);

      const mailbox = await phase2.createMailbox(actor, {
        email_address: 'rep@w16b-gmail.example',
        provider: 'gmail',
        connect_binding_ref: 'connect:google-workspace/w16b-rep',
        privacy_tier: 'full_content',
      });
      const mailboxId = String(mailbox.id);

      // Seed 4 contacts: 2 for incremental sync, 2 for historical backfill
      const pSyncOk = await repo.createRecord(actor, 'person', {
        first_name: 'Sync',
        last_name: 'OptOut',
        primary_email_norm: 'sync.optout@w16b.example',
      });
      const pSyncFail = await repo.createRecord(actor, 'person', {
        first_name: 'Sync',
        last_name: 'FailAtt',
        primary_email_norm: 'sync.failatt@w16b.example',
      });
      const pBfOk = await repo.createRecord(actor, 'person', {
        first_name: 'Backfill',
        last_name: 'OptOut',
        primary_email_norm: 'bf.optout@w16b.example',
      });
      const pBfFail = await repo.createRecord(actor, 'person', {
        first_name: 'Backfill',
        last_name: 'FailAtt',
        primary_email_norm: 'bf.failatt@w16b.example',
      });

      const optOutBody = 'Thanks for writing.\n\nPlease unsubscribe and stop emailing me';

      // --- Part A: Incremental GmailWorkspaceAdapter.sync ---
      const syncAdapter = new GmailWorkspaceAdapter({
        maxRetries: 0,
        retryBaseDelayMs: 0,
        fetch: async (url) => {
          const s = String(url);
          if (s.endsWith('/users/me/profile')) return jsonResponse({ historyId: '900' });
          if (s.includes('/users/me/messages?')) {
            return jsonResponse({
              messages: [
                { id: 'sync_msg_ok', threadId: 'th_s1' },
                { id: 'sync_msg_fail', threadId: 'th_s2' },
              ],
            });
          }
          if (s.includes('/users/me/messages/sync_msg_ok?format=full')) {
            return jsonResponse({
              id: 'sync_msg_ok',
              threadId: 'th_s1',
              labelIds: ['INBOX'],
              internalDate: String(Date.parse('2026-12-20T12:00:00.000Z')),
              snippet: 'Thanks for writing.',
              payload: {
                mimeType: 'text/plain',
                headers: [
                  { name: 'From', value: 'sync.optout@w16b.example' },
                  { name: 'To', value: 'rep@w16b-gmail.example' },
                  { name: 'Subject', value: 'Re: Quick question' },
                ],
                body: { attachmentId: 'att_sync_ok', size: Buffer.byteLength(optOutBody, 'utf8') },
              },
            });
          }
          if (s.endsWith('/users/me/messages/sync_msg_ok/attachments/att_sync_ok')) {
            return jsonResponse({
              size: Buffer.byteLength(optOutBody, 'utf8'),
              data: Buffer.from(optOutBody, 'utf8').toString('base64url'),
            });
          }
          if (s.includes('/users/me/messages/sync_msg_fail?format=full')) {
            return jsonResponse({
              id: 'sync_msg_fail',
              threadId: 'th_s2',
              labelIds: ['INBOX'],
              internalDate: String(Date.parse('2026-12-20T12:05:00.000Z')),
              snippet: 'Thanks for writing.',
              payload: {
                mimeType: 'text/plain',
                headers: [
                  { name: 'From', value: 'sync.failatt@w16b.example' },
                  { name: 'To', value: 'rep@w16b-gmail.example' },
                  { name: 'Subject', value: 'Re: Quick question' },
                ],
                body: { attachmentId: 'att_sync_fail', size: 120 },
              },
            });
          }
          if (s.endsWith('/users/me/messages/sync_msg_fail/attachments/att_sync_fail')) {
            return new Response('attachment fetch failed', { status: 500 });
          }
          return new Response('not found', { status: 404 });
        },
      });

      const syncOut = await syncAdapter.sync({}, { accessToken: 'tok_sync', privacyTier: 'full_content' });
      const syncPrepared = syncOut.messages.map((m) => prepareMailboxMessage(m, 'full_content'));
      const syncOkPrepared = syncPrepared.find((m) => m.externalMessageId === 'sync_msg_ok');
      const syncFailPrepared = syncPrepared.find((m) => m.externalMessageId === 'sync_msg_fail');
      assert.equal(syncOkPrepared.contentStatus, 'complete');
      assert.equal(syncOkPrepared.bodyAvailable, true);
      assert.equal(syncOkPrepared.explicitOptOut, true);
      assert.equal(syncFailPrepared.contentStatus, 'retrieval_failed');
      assert.equal(syncFailPrepared.bodyAvailable, false);
      assert.equal(syncFailPrepared.explicitOptOut, undefined);

      const syncIngested = await phase2.ingestMailboxMessages(actor, mailboxId, syncPrepared, syncOut.nextCursor);
      assert.equal(syncIngested.syncedCount, 2);

      const syncOptOutPerson = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT consent_state FROM public.crm_people WHERE id = $1`,
        [pSyncOk.id],
      );
      assert.equal(syncOptOutPerson.rows[0].consent_state, 'withdrawn');

      const syncHoldProposals = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT kind, intent, status, payload_json
         FROM public.crm_agent_proposals
         WHERE person_id = $1 AND kind = 'opt_out_compliance' AND status = 'pending'`,
        [pSyncFail.id],
      );
      assert.equal(syncHoldProposals.rows.length, 1, 'Failed attachment fetch on full_content MUST open review hold');
      assert.equal(syncHoldProposals.rows[0].intent, 'metadata_only_reply_requires_review');
      assert.equal(syncHoldProposals.rows[0].payload_json.body_available, false);
      assert.equal(syncHoldProposals.rows[0].payload_json.content_status, 'retrieval_failed');

      // --- Part B: Historical fetchGmailBackfillPage ---
      const bfPage = await fetchGmailBackfillPage({
        accessToken: 'tok_bf',
        anchorAt: '2026-12-31T00:00:00.000Z',
        sinceAt: '2026-12-01T00:00:00.000Z',
        privacyTier: 'full_content',
        fetchImpl: async (url) => {
          const s = String(url);
          if (s.includes('/users/me/messages?q=')) {
            return jsonResponse({
              messages: [
                { id: 'bf_msg_ok', threadId: 'th_b1' },
                { id: 'bf_msg_fail', threadId: 'th_b2' },
              ],
            });
          }
          if (s.includes('/users/me/messages/bf_msg_ok?format=full')) {
            return jsonResponse({
              id: 'bf_msg_ok',
              threadId: 'th_b1',
              labelIds: ['INBOX'],
              internalDate: String(Date.parse('2026-12-18T12:00:00.000Z')),
              snippet: 'Thanks for writing.',
              payload: {
                mimeType: 'text/plain',
                headers: [
                  { name: 'From', value: 'bf.optout@w16b.example' },
                  { name: 'To', value: 'rep@w16b-gmail.example' },
                  { name: 'Subject', value: 'Re: Backfill' },
                ],
                body: { attachmentId: 'att_bf_ok', size: Buffer.byteLength(optOutBody, 'utf8') },
              },
            });
          }
          if (s.endsWith('/users/me/messages/bf_msg_ok/attachments/att_bf_ok')) {
            return jsonResponse({
              size: Buffer.byteLength(optOutBody, 'utf8'),
              data: Buffer.from(optOutBody, 'utf8').toString('base64url'),
            });
          }
          if (s.includes('/users/me/messages/bf_msg_fail?format=full')) {
            return jsonResponse({
              id: 'bf_msg_fail',
              threadId: 'th_b2',
              labelIds: ['INBOX'],
              internalDate: String(Date.parse('2026-12-18T12:05:00.000Z')),
              snippet: 'Thanks for writing.',
              payload: {
                mimeType: 'text/plain',
                headers: [
                  { name: 'From', value: 'bf.failatt@w16b.example' },
                  { name: 'To', value: 'rep@w16b-gmail.example' },
                  { name: 'Subject', value: 'Re: Backfill' },
                ],
                body: { attachmentId: 'att_bf_fail', size: 120 },
              },
            });
          }
          if (s.endsWith('/users/me/messages/bf_msg_fail/attachments/att_bf_fail')) {
            return new Response('attachment unavailable', { status: 502 });
          }
          return new Response('not found', { status: 404 });
        },
      });
      const bfPrepared = bfPage.messages.map((m) => prepareMailboxMessage(m, 'full_content'));
      await phase2.ingestMailboxMessages(actor, mailboxId, bfPrepared);

      const bfOptOutPerson = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT consent_state FROM public.crm_people WHERE id = $1`,
        [pBfOk.id],
      );
      assert.equal(bfOptOutPerson.rows[0].consent_state, 'withdrawn');

      const bfHoldProposals = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT kind, intent, status, payload_json
         FROM public.crm_agent_proposals
         WHERE person_id = $1 AND kind = 'opt_out_compliance' AND status = 'pending'`,
        [pBfFail.id],
      );
      assert.equal(bfHoldProposals.rows.length, 1, 'Backfill failed attachment fetch MUST open review hold');
      assert.equal(bfHoldProposals.rows[0].payload_json.content_status, 'retrieval_failed');
      assert.equal(bfHoldProposals.rows[0].payload_json.body_available, false);
    });

    it('P0-6A: Company merge immediately recomputes canonical effective-dated ARR (including mixed-currency FX) and undo restores both companies', async () => {
      const orgId = makeOrgId('p06a');
      const actor = makeActor(orgId);
      const repo = new CrmRepository(appPool);
      const subsRepo = new CrmSubscriptionsRepository(appPool);

      const todayIso = new Date().toISOString().slice(0, 10);
      const nextYearIso = `${Number(todayIso.slice(0, 4)) + 1}${todayIso.slice(4)}`;

      // Single-currency reproduction: Survivor $0 ARR + Duplicate with $12,000 active subscription (no won deal)
      const survivor = await repo.createRecord(actor, 'company', {
        name: 'Survivor Co',
        domain_norm: 'survivor-w16b.example',
        currency: 'USD',
        arr_cents: 0,
      });
      const duplicate = await repo.createRecord(actor, 'company', {
        name: 'Duplicate Co',
        domain_norm: 'duplicate-w16b.example',
        currency: 'USD',
        arr_cents: 0,
      });
      await subsRepo.createSubscription(actor, {
        company_id: String(duplicate.id),
        plan_name: 'Annual Growth',
        currency: 'USD',
        billing_interval: 'annual',
        status: 'active',
        current_arr_cents: 1_200_000,
        current_mrr_cents: 100_000,
        started_on: todayIso,
        current_term_start: todayIso,
        current_term_end: nextYearIso,
        auto_renew: true,
        custom_fields: {},
        line_items_snapshot: [],
      });

      const merged = await mergeRecordsReversible(appPool, actor, {
        objectSlug: 'company',
        winnerId: String(survivor.id),
        loserId: String(duplicate.id),
        reason: 'Deduplicate customer account',
      });
      assert.equal(merged.repointed.subscriptions, 1);

      const afterMerge = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT id::text AS id, arr_cents::text AS arr_cents FROM public.crm_companies WHERE id = ANY($1::uuid[])`,
        [[survivor.id, duplicate.id]],
      );
      const arrMapAfterMerge = new Map(afterMerge.rows.map((r) => [r.id, Number(r.arr_cents)]));
      assert.equal(arrMapAfterMerge.get(String(survivor.id)), 1_200_000, 'Survivor ARR must immediately reflect $12,000');
      assert.equal(arrMapAfterMerge.get(String(duplicate.id)), 0, 'Archived loser ARR must be zeroed after subscription transfer');

      await undoRecordMerge(appPool, actor, merged.merge_id, { reason: 'Undo verification' });
      const afterUndo = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT id::text AS id, arr_cents::text AS arr_cents, archived_at FROM public.crm_companies WHERE id = ANY($1::uuid[])`,
        [[survivor.id, duplicate.id]],
      );
      const rowMapAfterUndo = new Map(afterUndo.rows.map((r) => [r.id, r]));
      assert.equal(Number(rowMapAfterUndo.get(String(survivor.id)).arr_cents), 0, 'Survivor ARR must revert to $0 on undo');
      assert.equal(Number(rowMapAfterUndo.get(String(duplicate.id)).arr_cents), 1_200_000, 'Restored company ARR must return to $12,000 on undo');
      assert.equal(rowMapAfterUndo.get(String(duplicate.id)).archived_at, null);

      // Mixed-currency merge with FX conversion via crm_fx_rates
      await withOrgWriteQuery(
        appPool,
        orgId,
        `INSERT INTO public.crm_fx_rates (org_id, from_currency, to_currency, rate_micros)
         VALUES ($1, 'EUR', 'USD', 1100000)
         ON CONFLICT (org_id, from_currency, to_currency) DO UPDATE SET rate_micros = EXCLUDED.rate_micros`,
        [orgId],
      );
      const coUsd = await repo.createRecord(actor, 'company', {
        name: 'US Parent',
        domain_norm: 'us-parent-w16b.example',
        currency: 'USD',
        arr_cents: 0,
      });
      const coEur = await repo.createRecord(actor, 'company', {
        name: 'EU Sub',
        domain_norm: 'eu-sub-w16b.example',
        currency: 'EUR',
        arr_cents: 0,
      });
      await subsRepo.createSubscription(actor, {
        company_id: String(coUsd.id),
        plan_name: 'US Plan',
        currency: 'USD',
        billing_interval: 'annual',
        status: 'active',
        current_arr_cents: 1_000_000,
        current_mrr_cents: 83_333,
        started_on: todayIso,
        current_term_start: todayIso,
        current_term_end: nextYearIso,
        auto_renew: true,
        custom_fields: {},
        line_items_snapshot: [],
      });
      await subsRepo.createSubscription(actor, {
        company_id: String(coEur.id),
        plan_name: 'EU Plan',
        currency: 'EUR',
        billing_interval: 'annual',
        status: 'active',
        current_arr_cents: 1_000_000,
        current_mrr_cents: 83_333,
        started_on: todayIso,
        current_term_start: todayIso,
        current_term_end: nextYearIso,
        auto_renew: true,
        custom_fields: {},
        line_items_snapshot: [],
      });
      const fxMerge = await mergeRecordsReversible(appPool, actor, {
        objectSlug: 'company',
        winnerId: String(coUsd.id),
        loserId: String(coEur.id),
      });
      const fxAfter = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT arr_cents::text AS arr_cents FROM public.crm_companies WHERE id = $1`,
        [coUsd.id],
      );
      assert.equal(Number(fxAfter.rows[0].arr_cents), 2_100_000, 'Mixed-currency merge must convert EUR->USD deterministically');
      await undoRecordMerge(appPool, actor, fxMerge.merge_id);
      const fxUndo = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT id::text AS id, arr_cents::text AS arr_cents FROM public.crm_companies WHERE id = ANY($1::uuid[])`,
        [[coUsd.id, coEur.id]],
      );
      const fxUndoMap = new Map(fxUndo.rows.map((r) => [r.id, Number(r.arr_cents)]));
      assert.equal(fxUndoMap.get(String(coUsd.id)), 1_000_000);
      assert.equal(fxUndoMap.get(String(coEur.id)), 1_000_000);
    });

    it('P0-6B: Person merge repoints non-duplicate active cadence, pauses duplicate active cadence (0 active runs on archived loser), and undo restores both cleanly', async () => {
      const orgId = makeOrgId('p06b');
      const actor = makeActor(orgId);
      const repo = new CrmRepository(appPool);
      const phase2 = new CrmPhase2Repository(appPool);

      const mailbox = await phase2.createMailbox(actor, {
        email_address: 'sender@w16b-cadence.example',
        provider: 'gmail',
        connect_binding_ref: 'connect:google-workspace/w16b-cadence',
        privacy_tier: 'full_content',
      });
      const personA = await repo.createRecord(actor, 'person', {
        first_name: 'Alice',
        last_name: 'Survivor',
        primary_email_norm: 'alice.survivor@w16b.example',
      });
      const personB = await repo.createRecord(actor, 'person', {
        first_name: 'Alice',
        last_name: 'Duplicate',
        primary_email_norm: 'alice.dup@w16b.example',
      });

      const steps = JSON.stringify([{ subject: 'Step 1', body: 'Hello there', delay_hours: 24 }]);
      const insertRun = async (personId, cadenceSlug) => {
        const res = await withOrgWriteQuery(
          appPool,
          orgId,
          `INSERT INTO public.crm_cadence_runs
             (org_id, cadence_slug, mailbox_id, person_id, status, current_step, steps_json, next_run_at, started_by)
           VALUES ($1, $2, $3::uuid, $4::uuid, 'active', 0, $5::jsonb, now() + interval '1 day', 'founder-w16b')
           RETURNING id::text AS id`,
          [orgId, cadenceSlug, mailbox.id, personId, steps],
        );
        return res.rows[0].id;
      };

      // Survivor A already enrolled in cadence_y; Loser B enrolled in cadence_x (unique) AND cadence_y (duplicate)
      const runAY = await insertRun(personA.id, 'cadence_y');
      const runBX = await insertRun(personB.id, 'cadence_x');
      const runBY = await insertRun(personB.id, 'cadence_y');

      const merged = await mergeRecordsReversible(appPool, actor, {
        objectSlug: 'person',
        winnerId: String(personA.id),
        loserId: String(personB.id),
        reason: 'Deduplicate contact',
      });
      assert.equal(merged.repointed.cadence_runs_repointed, 1);
      assert.equal(merged.repointed.cadence_runs_paused_duplicates, 1);

      const runsAfterMerge = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT id::text AS id, person_id::text AS person_id, cadence_slug, status, stopped_reason
         FROM public.crm_cadence_runs
         WHERE id = ANY($1::uuid[])`,
        [[runAY, runBX, runBY]],
      );
      const runMap = new Map(runsAfterMerge.rows.map((r) => [r.id, r]));

      // Cadence X repointed to survivor A and stays active
      assert.equal(runMap.get(runBX).person_id, String(personA.id));
      assert.equal(runMap.get(runBX).status, 'active');

      // Cadence Y on loser B paused as duplicate; survivor A keeps its single active cadence_y
      assert.equal(runMap.get(runBY).status, 'paused');
      assert.equal(runMap.get(runBY).stopped_reason, 'record_merge_duplicate_cadence');
      assert.equal(runMap.get(runAY).person_id, String(personA.id));
      assert.equal(runMap.get(runAY).status, 'active');

      // Zero active runs remain on archived loser B
      const activeOnLoser = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT count(*)::int AS cnt FROM public.crm_cadence_runs WHERE person_id = $1 AND status = 'active'`,
        [personB.id],
      );
      assert.equal(activeOnLoser.rows[0].cnt, 0, 'Zero active cadence runs may remain on archived loser');

      // Undo merge restores BOTH cadence_x and cadence_y cleanly onto personB
      const undone = await undoRecordMerge(appPool, actor, merged.merge_id, { reason: 'Undo person merge' });
      assert.equal(undone.restored_counts.cadence_runs, 2);

      const runsAfterUndo = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT id::text AS id, person_id::text AS person_id, status, stopped_reason
         FROM public.crm_cadence_runs
         WHERE id = ANY($1::uuid[])`,
        [[runAY, runBX, runBY]],
      );
      const undoMap = new Map(runsAfterUndo.rows.map((r) => [r.id, r]));
      assert.equal(undoMap.get(runBX).person_id, String(personB.id));
      assert.equal(undoMap.get(runBX).status, 'active');
      assert.equal(undoMap.get(runBY).person_id, String(personB.id));
      assert.equal(undoMap.get(runBY).status, 'active');
      assert.equal(undoMap.get(runBY).stopped_reason, null);
      assert.equal(undoMap.get(runAY).person_id, String(personA.id));
      assert.equal(undoMap.get(runAY).status, 'active');
    });

    it('P1-1: OpenAPI MigrationV2PlanResponse documents all 10 previously missing plan fields with typed schemas', () => {
      const spec = buildCrmOpenApiSpec('http://127.0.0.1:4201');
      const planProps = spec.components.schemas.MigrationV2PlanResponse.properties.plan.properties;
      const expectedFields = [
        'dedupe_strategy',
        'totals_by_entity',
        'unmapped_owners',
        'unmapped_stages',
        'stage_distribution',
        'custom_fields_to_register',
        'orphaned_associations',
        'conflicts',
        'won_revenue_by_quarter',
        'ambiguous_matches',
      ];
      for (const field of expectedFields) {
        assert.ok(field in planProps, `Expected MigrationV2PlanResponse.plan.properties.${field} to be documented`);
      }
      assert.deepEqual(planProps.dedupe_strategy.enum, ['skip', 'update', 'fail']);
      assert.equal(
        planProps.totals_by_entity.additionalProperties.$ref,
        '#/components/schemas/MigrationV2EntityReconciliationRow',
      );
      assert.equal(
        planProps.custom_fields_to_register.items.$ref,
        '#/components/schemas/MigrationV2InferredField',
      );
      assert.equal(
        planProps.orphaned_associations.items.$ref,
        '#/components/schemas/MigrationV2OrphanedAssociation',
      );
    });

    it('Fix-round regressions: quote Resend 5xx -> 4xx never clears attempt_state before SES/>24h retry, booking_created records prior uncertain provider=ses, /v1/today populates full onboardingCounts, and form CORS allows Idempotency-Key', async () => {
      const orgId = makeOrgId('fixrnd');
      const actor = makeActor(orgId);
      const repo = new CrmRepository(appPool);
      const phase2 = new CrmPhase2Repository(appPool);
      const v20 = new CrmV20Repository(appPool);
      const outbox = new CrmBuyerEffectOutboxRepository(appPool);
      const events = new FixtureEvents();
      const mailFrom = 'deals@archway-w16b.example';

      // 1. Blocker 2: Quote Resend 5xx (ambiguous) -> Resend 4xx (definite) -> SES switch AND >24h retry MUST fail closed (0 duplicate sends)!
      const deal = await repo.createRecord(actor, 'deal', { title: 'Ambiguous Then 4xx Deal', amount_cents: 400_000 });
      const createQ = async (title) =>
        (
          await repo.createQuote(actor, String(deal.id), {
            title,
            currency: 'USD',
            recipient_email: 'cfo@w16b.example',
            line_items: [{ name: 'Pro Plan', quantity: 1, unit_price_cents: 400_000, billing_interval: 'annual' }],
          })
        ).quote;

      const t0 = new Date('2026-12-20T00:00:00.000Z');
      const t1 = new Date('2026-12-20T01:00:00.000Z');
      const t25h = new Date(t0.getTime() + 25 * 3600_000);

      // Subcase A: Resend 502 -> Resend 422 -> switch to SES -> MUST reject with QUOTE_DELIVERY_UNCERTAIN
      const qSwitch = await createQ('Resend 502 -> 422 -> SES');
      const opKeySwitch = `quote_5xx_4xx_ses_${qSwitch.id}`;
      const digestSwitch = 'b'.repeat(64);
      await repo.reserveQuoteIssueDispatch(actor, String(qSwitch.id), {
        provider: 'resend',
        fromAddress: mailFrom,
        operationKey: opKeySwitch,
        requestDigest: digestSwitch,
        supportsProviderIdempotency: true,
        recipientEmail: 'cfo@w16b.example',
        attemptedAt: t0.toISOString(),
        now: t0,
      });
      await repo.recordQuoteDeliveryAttempt(actor, String(qSwitch.id), {
        attempted_at: t0.toISOString(),
        provider: 'resend',
        message_id: null,
        delivery_status: 'failed',
        recipient_email: 'cfo@w16b.example',
        buyer_room_url: null,
        pdf_url: null,
        error: 'Resend API error 502',
        ledger_action_id: null,
        ledger_receipt_id: null,
        operation_key: opKeySwitch,
        request_digest: digestSwitch,
        supports_provider_idempotency: true,
        attempt_state: 'dispatched_unresolved',
      });
      // Attempt 2 within 24h on Resend succeeds at reserve, then fails with definite 422
      await repo.reserveQuoteIssueDispatch(actor, String(qSwitch.id), {
        provider: 'resend',
        fromAddress: mailFrom,
        operationKey: opKeySwitch,
        requestDigest: digestSwitch,
        supportsProviderIdempotency: true,
        recipientEmail: 'cfo@w16b.example',
        attemptedAt: t1.toISOString(),
        now: t1,
      });
      await repo.recordQuoteDeliveryAttempt(actor, String(qSwitch.id), {
        attempted_at: t1.toISOString(),
        provider: 'resend',
        message_id: null,
        delivery_status: 'failed',
        recipient_email: 'cfo@w16b.example',
        buyer_room_url: null,
        pdf_url: null,
        error: 'Resend API error 422: Invalid recipient',
        ledger_action_id: null,
        ledger_receipt_id: null,
        operation_key: opKeySwitch,
        request_digest: digestSwitch,
        supports_provider_idempotency: true,
        attempt_state: 'cleared_definite_pre_send_failure',
      });
      const qSwitchMid = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT delivery_attempts_json FROM public.crm_quotes WHERE id = $1`,
        [qSwitch.id],
      );
      const latestSwitchAttempt = qSwitchMid.rows[0].delivery_attempts_json.at(-1);
      assert.equal(latestSwitchAttempt.attempt_state, 'dispatched_unresolved');
      assert.equal(latestSwitchAttempt.had_ambiguous_failure, true);
      // Attempt 3 switches to SES -> MUST fail closed with QUOTE_DELIVERY_UNCERTAIN
      await assert.rejects(
        () =>
          repo.reserveQuoteIssueDispatch(actor, String(qSwitch.id), {
            provider: 'ses',
            fromAddress: mailFrom,
            operationKey: opKeySwitch,
            requestDigest: digestSwitch,
            supportsProviderIdempotency: false,
            recipientEmail: 'cfo@w16b.example',
            attemptedAt: t1.toISOString(),
            now: t1,
          }),
        (err) => err?.code === 'QUOTE_DELIVERY_UNCERTAIN',
      );

      // Subcase B: Resend 502 -> Resend 422 -> Resend retry after >24h -> MUST reject with QUOTE_DELIVERY_UNCERTAIN
      const qTtl = await createQ('Resend 502 -> 422 -> >24h');
      const opKeyTtl = `quote_5xx_4xx_ttl_${qTtl.id}`;
      const digestTtl = 'c'.repeat(64);
      await repo.reserveQuoteIssueDispatch(actor, String(qTtl.id), {
        provider: 'resend',
        fromAddress: mailFrom,
        operationKey: opKeyTtl,
        requestDigest: digestTtl,
        supportsProviderIdempotency: true,
        recipientEmail: 'cfo@w16b.example',
        attemptedAt: t0.toISOString(),
        now: t0,
      });
      await repo.recordQuoteDeliveryAttempt(actor, String(qTtl.id), {
        attempted_at: t0.toISOString(),
        provider: 'resend',
        message_id: null,
        delivery_status: 'failed',
        recipient_email: 'cfo@w16b.example',
        buyer_room_url: null,
        pdf_url: null,
        error: 'Resend API error 502',
        ledger_action_id: null,
        ledger_receipt_id: null,
        operation_key: opKeyTtl,
        request_digest: digestTtl,
        supports_provider_idempotency: true,
        attempt_state: 'dispatched_unresolved',
      });
      await repo.reserveQuoteIssueDispatch(actor, String(qTtl.id), {
        provider: 'resend',
        fromAddress: mailFrom,
        operationKey: opKeyTtl,
        requestDigest: digestTtl,
        supportsProviderIdempotency: true,
        recipientEmail: 'cfo@w16b.example',
        attemptedAt: t1.toISOString(),
        now: t1,
      });
      await repo.recordQuoteDeliveryAttempt(actor, String(qTtl.id), {
        attempted_at: t1.toISOString(),
        provider: 'resend',
        message_id: null,
        delivery_status: 'failed',
        recipient_email: 'cfo@w16b.example',
        buyer_room_url: null,
        pdf_url: null,
        error: 'Resend API error 422: Validation error',
        ledger_action_id: null,
        ledger_receipt_id: null,
        operation_key: opKeyTtl,
        request_digest: digestTtl,
        supports_provider_idempotency: true,
        attempt_state: 'cleared_definite_pre_send_failure',
      });
      await assert.rejects(
        () =>
          repo.reserveQuoteIssueDispatch(actor, String(qTtl.id), {
            provider: 'resend',
            fromAddress: mailFrom,
            operationKey: opKeyTtl,
            requestDigest: digestTtl,
            supportsProviderIdempotency: true,
            recipientEmail: 'cfo@w16b.example',
            attemptedAt: t25h.toISOString(),
            now: t25h,
          }),
        (err) => err?.code === 'QUOTE_DELIVERY_UNCERTAIN',
      );

      // 2. Blocker 1 end-to-end: Governed POST /v1/quotes/:id/issue Resend 503 -> retry reuses exact Resend idempotencyKey and succeeds!
      const seenKeys = [];
      let failOnce503 = true;
      const flakyResendIssue = {
        provider: 'resend',
        supportsProviderIdempotency: true,
        async send(msg) {
          seenKeys.push(msg.idempotencyKey);
          if (failOnce503) {
            failOnce503 = false;
            throw new MailTransportError('resend', 503, false, 'Resend API error 503: Service Unavailable');
          }
          return { provider: 'resend', messageId: 're_retry_ok_1', replyTo: msg.replyTo ?? null };
        },
      };
      const issueApp = createCrmApp({
        repo,
        events,
        mail: flakyResendIssue,
        mailFrom,
        portalSigningSecret: portalSecret,
        auth: { standaloneToken: token, defaultOrgId: orgId },
      }).app;
      const qGov = await createQ('Governed Resend 503 Retry');
      const govIdem = `idem_gov_503_${randomUUID()}`;
      const govAttempt1 = await issueApp.fetch(
        new Request(`http://local/v1/quotes/${qGov.id}/issue`, {
          method: 'POST',
          headers: authHeaders(orgId, { 'idempotency-key': govIdem }),
          body: JSON.stringify({ recipient_email: 'cfo@w16b.example' }),
        }),
      );
      assert.equal(govAttempt1.status, 500);
      const govAttempt2 = await issueApp.fetch(
        new Request(`http://local/v1/quotes/${qGov.id}/issue`, {
          method: 'POST',
          headers: authHeaders(orgId, { 'idempotency-key': govIdem }),
          body: JSON.stringify({ recipient_email: 'cfo@w16b.example' }),
        }),
      );
      assert.equal(govAttempt2.status, 200, JSON.stringify(await govAttempt2.clone().json()));
      assert.equal(seenKeys.length, 2);
      assert.equal(
        seenKeys[1],
        seenKeys[0],
        'Governed Resend retry MUST send the exact same Resend Idempotency-Key so provider deduplicates',
      );

      // 3. Blocker 3: booking_created SES -> Resend/Sandbox switch records delivery_uncertain_provider === 'ses' with 0 sends!
      const makeBookingPayload = (bookingId) => ({
        booking_id: bookingId,
        portal_id: randomUUID(),
        host_owner_id: 'founder-w16b',
        guest_name: 'Riley Guest',
        guest_email: 'riley@guest-w16b.example',
        company_name: 'GuestCorp',
        notes: 'Discovery call',
        slot_start_at: '2026-12-22T15:00:00.000Z',
        slot_end_at: '2026-12-22T15:30:00.000Z',
        duration_minutes: 30,
        timezone: 'UTC',
        person_id: null,
      });
      const bookingEffectResend = `booking_created:${randomUUID()}`;
      await withOrgWriteQuery(
        appPool,
        orgId,
        `INSERT INTO public.crm_buyer_effect_outbox
          (org_id, effect_key, kind, payload_json, step_receipts_json, status, attempts, lease_id, next_attempt_at)
         VALUES ($1, $2, 'booking_created', $3::jsonb, $4::jsonb, 'retrying', 1, NULL, now() - interval '1 minute')`,
        [
          orgId,
          bookingEffectResend,
          JSON.stringify(makeBookingPayload(randomUUID())),
          JSON.stringify({
            calendar_created: { completed_at: '2026-12-20T00:00:00.000Z', skipped: true, calendar_event: null },
            mail_attempt_started: {
              completed_at: '2026-12-20T00:00:00.000Z',
              started_at: '2026-12-20T00:00:00.000Z',
              provider: 'ses',
              from_address: mailFrom,
              supports_provider_idempotency: false,
              state: 'dispatched_unresolved',
            },
          }),
        ],
      );
      let bookingResendCalls = 0;
      const bookingResendDispatcher = createBuyerEffectDispatcher({
        outbox,
        phase2,
        oauthBroker: { createExternalCalendarEvent: async () => null },
        mailTransport: {
          provider: 'resend',
          supportsProviderIdempotency: true,
          async send(msg) {
            bookingResendCalls += 1;
            return { provider: 'resend', messageId: `re_bk_${bookingResendCalls}`, replyTo: msg.replyTo ?? null };
          },
        },
        mailFrom,
        events,
        notifyOwner: (a, input) => v20.createNotification(a, input),
      });
      const bkDrain = await bookingResendDispatcher.drainBuyerEffectOutbox(orgId, { forceDue: true });
      assert.equal(bkDrain.deadLettered, 1);
      assert.equal(bookingResendCalls, 0);
      const bkRow = await outbox.getByKey(orgId, bookingEffectResend);
      assert.equal(bkRow.status, 'dead_letter');
      assert.equal(bkRow.payload_json.delivery_uncertain, true);
      assert.equal(
        bkRow.payload_json.delivery_uncertain_provider,
        'ses',
        'booking_created provider-switch dead-letter must report the prior uncertain provider (ses)',
      );

      // 4. Blocker 4: GET /v1/today populates persisted companyCount, personCount, dealCount, taskCount, proposalCount
      const liveCompany = await repo.createRecord(actor, 'company', { name: 'Live Onboarding Co', domain_norm: 'live-onb.example' });
      const archivedCompany = await repo.createRecord(actor, 'company', { name: 'Archived Onboarding Co', domain_norm: 'arch-onb.example' });
      await repo.archiveRecord(actor, 'company', String(archivedCompany.id));
      await repo.createRecord(actor, 'person', {
        first_name: 'Nora',
        last_name: 'Buyer',
        primary_email_norm: 'nora@live-onb.example',
        company_id: String(liveCompany.id),
      });
      await repo.createTask(actor, {
        title: 'Follow up with Nora',
        object_slug: 'company',
        record_id: String(liveCompany.id),
      });
      const todayRes = await issueApp.fetch(
        new Request('http://local/v1/today', { method: 'GET', headers: authHeaders(orgId) }),
      );
      assert.equal(todayRes.status, 200);
      const todayJson = await todayRes.json();
      assert.equal(todayJson.onboardingCounts.companyCount, 1);
      assert.equal(todayJson.onboardingCounts.personCount, 1);
      assert.ok(todayJson.onboardingCounts.dealCount >= 1);
      assert.ok(todayJson.onboardingCounts.taskCount >= 1);
      assert.equal(typeof todayJson.onboardingCounts.proposalCount, 'number');

      // 5. Polish 1: Public form CORS preflight includes Idempotency-Key in Access-Control-Allow-Headers
      const formTokenRes = await issueApp.fetch(
        new Request('http://local/v1/portals/tokens', {
          method: 'POST',
          headers: authHeaders(orgId),
          body: JSON.stringify({ kind: 'lead_form', slug: 'cors_idem_form', config: { title: 'CORS Test' } }),
        }),
      );
      assert.equal(formTokenRes.status, 201);
      const { token: corsFormToken } = await formTokenRes.json();
      const optRes = await issueApp.fetch(
        new Request(`http://local/v1/public/forms/${encodeURIComponent(corsFormToken)}/submit`, {
          method: 'OPTIONS',
          headers: { origin: 'https://buyer-site.example' },
        }),
      );
      const allowHeaders = optRes.headers.get('access-control-allow-headers') ?? '';
      assert.match(allowHeaders, /\bIdempotency-Key\b/i, `Expected Idempotency-Key in CORS allow-headers: ${allowHeaders}`);
    });
  },
);
