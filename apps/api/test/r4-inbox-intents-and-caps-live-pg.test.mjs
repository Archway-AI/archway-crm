import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmPhase2Repository,
  CrmRepository,
  CrmWorkspaceRepository,
  getMailboxDailySendUsage,
  getOutboundMailIntent,
  markOutboundMailIntentUncertain,
  reserveMailboxDailySendSlot,
  withOrgReadQuery,
  withOrgWriteQuery,
} from '@archwayai/crm-db';
import { GmailWorkspaceAdapter, SandboxMailTransport } from '@archwayai/crm-mail';
import { advanceRepCadenceStep, enrollRepCadence } from '@archwayai/crm-workers';
import { createCrmApp } from '../dist/index.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe(
  'Astra R4 Wave 5A: Shared Inbox Threading (P0-1), Outbound Mail Intents (P0-4), and Atomic Daily Caps (S5.2) — Live PG18',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    let adminPool;
    let appPool;
    const appRole = `crm_app_r4_w5a_${Date.now().toString(36)}`;
    const appPassword = `r4_w5a_${randomBytes(16).toString('hex')}`;
    const orgId = `org_r4_w5a_${randomBytes(4).toString('hex')}`;
    const token = `tok_r4_w5a_${randomBytes(8).toString('hex')}`;

    const authHeaders = (extra = {}) => ({
      authorization: `Bearer ${token}`,
      'x-org-id': orgId,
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
      appPool = createCrmPool(appUrl.toString(), { max: 12 });
    });

    after(async () => {
      await appPool?.end();
      await adminPool?.end();
    });

    it('P0-1: separates provider conversations for the same person, marks inbound emails as Needs a reply, preserves RFC Message-ID/threadId/Re: subject on reply, reconciles Sent Items by rfc_message_id, respects metadata_only privacy, and paginates conversations', async () => {
      const repo = new CrmRepository(appPool);
      const events = new FixtureEvents();
      const gmailSends = [];
      let syncPhase = 'inbound_two_conversations';
      let sentRfcMessageIdToReconcile = null;

      const gmailAdapter = new GmailWorkspaceAdapter({
        retryBaseDelayMs: 0,
        fetch: async (url, init) => {
          const u = String(url);
          if (u.includes('/users/me/profile')) {
            return new Response(
              JSON.stringify({ emailAddress: 'rep@archway-r4.example', historyId: '5001' }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (u.includes('/users/me/messages/send')) {
            const payload = JSON.parse(String(init?.body ?? '{}'));
            const decodedMime = Buffer.from(payload.raw, 'base64url').toString('utf8');
            gmailSends.push({ threadId: payload.threadId ?? null, mime: decodedMime });
            const msgIdMatch = /^Message-ID:\s*(.+)$/im.exec(decodedMime);
            sentRfcMessageIdToReconcile = msgIdMatch ? msgIdMatch[1].trim() : null;
            return new Response(
              JSON.stringify({ id: `gm_sent_${gmailSends.length}`, threadId: payload.threadId ?? 'gm_thr_fallback' }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (syncPhase === 'inbound_two_conversations' && u.includes('/users/me/messages?')) {
            return new Response(
              JSON.stringify({
                messages: [
                  { id: 'gm_in_sec_1', threadId: 'gm_thr_security' },
                  { id: 'gm_in_ren_2', threadId: 'gm_thr_renewal' },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (u.includes('/users/me/messages/gm_in_sec_1')) {
            return new Response(
              JSON.stringify({
                id: 'gm_in_sec_1',
                threadId: 'gm_thr_security',
                labelIds: ['INBOX'],
                snippet: 'Can you share your SOC 2 Type II bridge letter?',
                internalDate: String(Date.parse('2027-01-01T09:00:00Z')),
                payload: {
                  mimeType: 'text/plain',
                  headers: [
                    { name: 'From', value: 'Chris Park <chris@example.org>' },
                    { name: 'To', value: 'rep@archway-r4.example' },
                    { name: 'Subject', value: 'SOC 2 questionnaire' },
                    { name: 'Message-ID', value: '<msg-sec-1@example.org>' },
                  ],
                  body: { data: Buffer.from('Can you share your SOC 2 Type II bridge letter?').toString('base64url') },
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (u.includes('/users/me/messages/gm_in_ren_2')) {
            return new Response(
              JSON.stringify({
                id: 'gm_in_ren_2',
                threadId: 'gm_thr_renewal',
                labelIds: ['INBOX'],
                snippet: 'Ready to review annual renewal pricing tiers.',
                internalDate: String(Date.parse('2027-01-01T10:00:00Z')),
                payload: {
                  mimeType: 'text/plain',
                  headers: [
                    { name: 'From', value: 'Chris Park <chris@example.org>' },
                    { name: 'To', value: 'rep@archway-r4.example' },
                    { name: 'Subject', value: 'Annual renewal pricing' },
                    { name: 'Message-ID', value: '<msg-ren-2@example.org>' },
                  ],
                  body: { data: Buffer.from('Ready to review annual renewal pricing tiers.').toString('base64url') },
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (syncPhase === 'sent_reconcile' && u.includes('/users/me/history?')) {
            return new Response(
              JSON.stringify({
                historyId: '5002',
                history: [{ messagesAdded: [{ message: { id: 'gm_sent_reconciled_from_folder', threadId: 'gm_thr_renewal' } }] }],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (u.includes('/users/me/messages/gm_sent_reconciled_from_folder')) {
            return new Response(
              JSON.stringify({
                id: 'gm_sent_reconciled_from_folder',
                threadId: 'gm_thr_renewal',
                labelIds: ['SENT'],
                snippet: 'Sending over the updated annual renewal tiers now.',
                internalDate: String(Date.parse('2027-01-01T10:05:00Z')),
                payload: {
                  mimeType: 'text/plain',
                  headers: [
                    { name: 'From', value: 'rep@archway-r4.example' },
                    { name: 'To', value: 'chris@example.org' },
                    { name: 'Subject', value: 'Re: Annual renewal pricing' },
                    { name: 'Message-ID', value: sentRfcMessageIdToReconcile },
                    { name: 'In-Reply-To', value: '<msg-ren-2@example.org>' },
                  ],
                  body: { data: Buffer.from('Sending over the updated annual renewal tiers now.').toString('base64url') },
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response('not found', { status: 404 });
        },
      });

      const { app } = createCrmApp({
        repo,
        events,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway-r4.example',
        replyToDomain: 'inbound.archway-r4.example',
        replySigningSecret: 'r4_p01_reply_signing_secret_32_bytes_min_0001',
        auth: { standaloneToken: token, defaultOrgId: orgId },
        mailboxAdapters: { gmail: gmailAdapter },
      });

      // Create Chris Park contact and full_content Gmail mailbox
      const personRes = await app.fetch(
        new Request('http://local/v1/objects/person/records', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            first_name: 'Chris',
            last_name: 'Park',
            primary_email_norm: 'chris@example.org',
          }),
        }),
      );
      assert.equal(personRes.status, 201);
      const chrisId = (await personRes.json()).record.id;

      const mbRes = await app.fetch(
        new Request('http://local/v1/mailboxes', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            email_address: 'rep@archway-r4.example',
            provider: 'gmail',
            connect_binding_ref: 'connect:google-workspace/rep-r4',
            privacy_tier: 'full_content',
            daily_send_cap: 50,
          }),
        }),
      );
      assert.equal(mbRes.status, 201);
      const mailboxId = (await mbRes.json()).mailbox.id;

      // Sync both unrelated inbound conversations from chris@example.org
      const syncRes = await app.fetch(
        new Request(`http://local/v1/mailboxes/${mailboxId}/sync`, {
          method: 'POST',
          headers: authHeaders({ 'x-connect-access-token': 'tok_gmail_r4_live' }),
          body: JSON.stringify({}),
        }),
      );
      assert.equal(syncRes.status, 200);
      const syncJson = await syncRes.json();
      assert.equal(syncJson.syncedCount, 2);

      // Verify GET /v1/inbox/threads returns TWO distinct conversations, BOTH inbound ("Needs a reply")
      const threadsRes = await app.fetch(
        new Request('http://local/v1/inbox/threads', { headers: authHeaders() }),
      );
      assert.equal(threadsRes.status, 200);
      const threadsJson = await threadsRes.json();
      assert.equal(threadsJson.threads.length, 2, 'Two distinct provider threads with the same person must NOT collapse');
      assert.equal(threadsJson.next_cursor, null);

      const renThread = threadsJson.threads.find((t) => t.provider_thread_id === 'gm_thr_renewal');
      const secThread = threadsJson.threads.find((t) => t.provider_thread_id === 'gm_thr_security');
      assert.ok(renThread, 'Expected renewal thread');
      assert.ok(secThread, 'Expected security thread');

      assert.equal(secThread.thread_key, `mailbox:${mailboxId}:thread:gm_thr_security`);
      assert.equal(secThread.latest_direction, 'inbound');
      assert.equal(secThread.in_reply_to_message_id, '<msg-sec-1@example.org>');
      assert.equal(secThread.latest_subject, 'SOC 2 questionnaire');

      assert.equal(renThread.thread_key, `mailbox:${mailboxId}:thread:gm_thr_renewal`);
      assert.equal(renThread.latest_direction, 'inbound');
      assert.equal(renThread.in_reply_to_message_id, '<msg-ren-2@example.org>');
      assert.equal(renThread.latest_subject, 'Annual renewal pricing');

      // Cursor pagination over conversations
      const page1Res = await app.fetch(
        new Request('http://local/v1/inbox/threads?limit=1', { headers: authHeaders() }),
      );
      assert.equal(page1Res.status, 200);
      const page1 = await page1Res.json();
      assert.equal(page1.threads.length, 1);
      assert.equal(page1.threads[0].provider_thread_id, 'gm_thr_renewal');
      assert.ok(page1.next_cursor, 'Expected non-null next_cursor on page 1');

      const page2Res = await app.fetch(
        new Request(`http://local/v1/inbox/threads?limit=1&cursor=${encodeURIComponent(page1.next_cursor)}`, {
          headers: authHeaders(),
        }),
      );
      assert.equal(page2Res.status, 200);
      const page2 = await page2Res.json();
      assert.equal(page2.threads.length, 1);
      assert.equal(page2.threads[0].provider_thread_id, 'gm_thr_security');
      assert.equal(page2.next_cursor, null);

      // Triage & internal notes work on provider-threaded conversation keys
      const triageRes = await app.fetch(
        new Request(`http://local/v1/inbox/threads/${encodeURIComponent(secThread.thread_key)}/state`, {
          method: 'PATCH',
          headers: authHeaders(),
          body: JSON.stringify({ priority: 'high', status: 'open' }),
        }),
      );
      assert.equal(triageRes.status, 200);

      // Reply specifically to conversation #2 (renewal) using its real provider_thread_id + RFC Message-ID + Re: subject
      const replyRes = await app.fetch(
        new Request(`http://local/v1/objects/person/records/${chrisId}/compose-email`, {
          method: 'POST',
          headers: authHeaders({
            'x-connect-access-token': 'tok_gmail_r4_live',
            'idempotency-key': 'idem-r4-p01-reply-renewal',
          }),
          body: JSON.stringify({
            to_email: 'chris@example.org',
            subject: `Re: ${renThread.latest_subject}`,
            text: 'Sending over the updated annual renewal tiers now.',
            mailbox_id: mailboxId,
            thread_id: renThread.provider_thread_id,
            in_reply_to_message_id: renThread.in_reply_to_message_id,
          }),
        }),
      );
      assert.equal(replyRes.status, 201);
      assert.equal(gmailSends.length, 1);
      assert.equal(gmailSends[0].threadId, 'gm_thr_renewal');
      assert.match(gmailSends[0].mime, /^In-Reply-To:\s*<msg-ren-2@example\.org>/m);
      assert.match(gmailSends[0].mime, /^Subject:\s*Re: Annual renewal pricing/m);
      assert.ok(sentRfcMessageIdToReconcile, 'Outbound Gmail MIME must include an RFC Message-ID');

      // Re-fetch inbox threads: renewal is now outbound with 2 messages, security STILL inbound ("Needs a reply")!
      const afterReplyRes = await app.fetch(
        new Request('http://local/v1/inbox/threads', { headers: authHeaders() }),
      );
      assert.equal(afterReplyRes.status, 200);
      const afterReply = await afterReplyRes.json();
      assert.equal(afterReply.threads.length, 2);
      const afterRen = afterReply.threads.find((t) => t.provider_thread_id === 'gm_thr_renewal');
      const afterSec = afterReply.threads.find((t) => t.provider_thread_id === 'gm_thr_security');
      assert.equal(afterRen.message_count, 2);
      assert.equal(afterRen.latest_direction, 'outbound');
      assert.equal(afterSec.message_count, 1);
      assert.equal(afterSec.latest_direction, 'inbound');
      assert.equal(afterSec.triage_state.priority, 'high');

      // Reconcile Sent Items sync by rfc_message_id (different external_message_id -> updates instead of duplicating!)
      syncPhase = 'sent_reconcile';
      const reconcileRes = await app.fetch(
        new Request(`http://local/v1/mailboxes/${mailboxId}/sync`, {
          method: 'POST',
          headers: authHeaders({ 'x-connect-access-token': 'tok_gmail_r4_live' }),
          body: JSON.stringify({}),
        }),
      );
      assert.equal(reconcileRes.status, 200);
      const reconcileJson = await reconcileRes.json();
      assert.equal(reconcileJson.syncedCount, 0);
      assert.equal(reconcileJson.deduplicatedCount, 1);

      const syncedRow = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT external_message_id, rfc_message_id, provider_thread_id
           FROM public.crm_mailbox_sync_events
           WHERE mailbox_id = $1 AND rfc_message_id = $2`,
          [mailboxId, sentRfcMessageIdToReconcile],
        )
      ).rows;
      assert.equal(syncedRow.length, 1);
      assert.equal(syncedRow[0].external_message_id, 'gm_sent_reconciled_from_folder');
      assert.equal(syncedRow[0].provider_thread_id, 'gm_thr_renewal');

      // Privacy tier metadata_only must store subject_metadata = NULL and never leak subject text
      const metaMbRes = await app.fetch(
        new Request('http://local/v1/mailboxes', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            email_address: 'privacy-meta@archway-r4.example',
            provider: 'gmail',
            connect_binding_ref: 'connect:google-workspace/privacy-meta',
            privacy_tier: 'metadata_only',
            daily_send_cap: 50,
          }),
        }),
      );
      assert.equal(metaMbRes.status, 201);
      const metaMailboxId = (await metaMbRes.json()).mailbox.id;

      const metaSyncRes = await app.fetch(
        new Request(`http://local/v1/mailboxes/${metaMailboxId}/sync`, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            messages: [
              {
                external_message_id: 'meta_ext_1',
                thread_id: 'meta_thr_secret',
                rfc_message_id: '<meta-secret-1@example.org>',
                direction: 'inbound',
                from_email: 'chris@example.org',
                to_emails: ['privacy-meta@archway-r4.example'],
                subject: 'Top Secret Acquisition Terms',
                body_text: 'Strictly confidential body',
                occurred_at: '2027-01-01T11:00:00.000Z',
              },
            ],
          }),
        }),
      );
      assert.equal(metaSyncRes.status, 200);
      const metaRow = (
        await withOrgReadQuery(
          appPool,
          orgId,
          `SELECT subject_metadata, provider_thread_id, rfc_message_id
           FROM public.crm_mailbox_sync_events
           WHERE mailbox_id = $1 AND external_message_id = 'meta_ext_1'`,
          [metaMailboxId],
        )
      ).rows[0];
      assert.equal(metaRow.subject_metadata, null);
      assert.equal(metaRow.provider_thread_id, 'meta_thr_secret');
      assert.equal(metaRow.rfc_message_id, '<meta-secret-1@example.org>');

      const metaThreads = (
        await (await app.fetch(new Request('http://local/v1/inbox/threads', { headers: authHeaders() }))).json()
      ).threads;
      const metaThread = metaThreads.find((t) => t.provider_thread_id === 'meta_thr_secret');
      assert.ok(metaThread);
      assert.equal(metaThread.latest_direction, 'inbound');
      assert.ok(!metaThread.latest_subject.includes('Top Secret Acquisition Terms'));
    });

    it('P0-4: durable crm_outbound_mail_intents prevents duplicate provider sends when CRM activity persistence fails after provider acceptance, blocks uncertain/mismatched retries, and allows safe retry after pre-acceptance transport failure', async () => {
      const baseRepo = new CrmRepository(appPool);
      let failActivityOnce = true;
      let transportCalls = 0;
      let failTransportOnce = false;

      const repoProxy = Object.create(baseRepo);
      repoProxy.createActivity = async (actor, input) => {
        if (failActivityOnce) {
          failActivityOnce = false;
          throw new Error('Injected transient PG failure right after provider acceptance');
        }
        return baseRepo.createActivity(actor, input);
      };

      const stubTransport = {
        provider: 'resend',
        async send(msg) {
          transportCalls += 1;
          if (failTransportOnce) {
            failTransportOnce = false;
            throw new Error('Transient pre-acceptance SMTP/API connection refused');
          }
          return {
            provider: 'resend',
            messageId: `resend_r4_intent_${transportCalls}`,
            replyTo: msg.replyTo ?? null,
          };
        },
      };

      const { app } = createCrmApp({
        repo: repoProxy,
        events: new FixtureEvents(),
        mail: stubTransport,
        mailFrom: 'quotes@archway-r4.example',
        replyToDomain: 'inbound.archway-r4.example',
        replySigningSecret: 'r4_p04_reply_signing_secret_32_bytes_min_0002',
        auth: { standaloneToken: token, defaultOrgId: orgId },
      });

      const personRes = await app.fetch(
        new Request('http://local/v1/objects/person/records', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            first_name: 'Nadia',
            last_name: 'Lin',
            primary_email_norm: 'nadia-p04@example.org',
          }),
        }),
      );
      assert.equal(personRes.status, 201);
      const personId = (await personRes.json()).record.id;

      const composeUrl = `http://local/v1/objects/person/records/${personId}/compose-email`;
      const payload = {
        to_email: 'nadia-p04@example.org',
        subject: 'Proposal follow-up',
        text: 'Following up on the signed quote room link.',
      };
      const idemKey = `idem-r4-p04-${randomUUID()}`;

      // Attempt 1: transport succeeds (transportCalls -> 1), then createActivity throws -> HTTP 500
      const res1 = await app.fetch(
        new Request(composeUrl, {
          method: 'POST',
          headers: authHeaders({ 'idempotency-key': idemKey }),
          body: JSON.stringify(payload),
        }),
      );
      assert.equal(res1.status, 500);
      assert.equal(transportCalls, 1);

      // Verify durable intent persisted in 'provider_accepted' state with provider_message_id
      const midIntent = await getOutboundMailIntent(
        { pool: appPool, orgId },
        `compose:${idemKey}`,
      );
      assert.ok(midIntent);
      assert.equal(midIntent.state, 'provider_accepted');
      assert.equal(midIntent.provider_message_id, 'resend_r4_intent_1');

      // Attempt 2 with same Idempotency-Key: MUST NOT re-call transport (transportCalls stays 1!),
      // MUST finish recording activity and return 201 with the original providerMessageId!
      const res2 = await app.fetch(
        new Request(composeUrl, {
          method: 'POST',
          headers: authHeaders({ 'idempotency-key': idemKey }),
          body: JSON.stringify(payload),
        }),
      );
      assert.equal(res2.status, 201);
      const body2 = await res2.json();
      assert.equal(transportCalls, 1, 'Retry after provider_accepted MUST NOT re-send email');
      assert.equal(body2.providerMessageId, 'resend_r4_intent_1');
      assert.ok(body2.activity?.id, 'Resumed attempt must record the missing CRM activity');

      const completedIntent = await getOutboundMailIntent(
        { pool: appPool, orgId },
        `compose:${idemKey}`,
      );
      assert.equal(completedIntent.state, 'completed');
      assert.equal(completedIntent.activity_id, body2.activity.id);

      // Attempt 3 with same Idempotency-Key: replays completed response with transportCalls still 1
      const res3 = await app.fetch(
        new Request(composeUrl, {
          method: 'POST',
          headers: authHeaders({ 'idempotency-key': idemKey }),
          body: JSON.stringify(payload),
        }),
      );
      assert.equal(res3.status, 201);
      const body3 = await res3.json();
      assert.equal(transportCalls, 1);
      assert.equal(body3.providerMessageId, 'resend_r4_intent_1');
      assert.equal(body3.activity.id, body2.activity.id);

      // Digest mismatch on same Idempotency-Key -> 409 IDEMPOTENCY_KEY_REUSED
      const conflictRes = await app.fetch(
        new Request(composeUrl, {
          method: 'POST',
          headers: authHeaders({ 'idempotency-key': idemKey }),
          body: JSON.stringify({ ...payload, text: 'Different body with reused key' }),
        }),
      );
      assert.equal(conflictRes.status, 409);
      assert.equal((await conflictRes.json()).error.code, 'IDEMPOTENCY_KEY_REUSED');
      assert.equal(transportCalls, 1);

      // Pre-acceptance transport failure transitions to 'failed' -> safe retry succeeds!
      failTransportOnce = true;
      const retryKey = `idem-r4-p04-retry-${randomUUID()}`;
      const failedRes = await app.fetch(
        new Request(composeUrl, {
          method: 'POST',
          headers: authHeaders({ 'idempotency-key': retryKey }),
          body: JSON.stringify(payload),
        }),
      );
      assert.equal(failedRes.status, 500);
      assert.equal(transportCalls, 2);
      const failedIntent = await getOutboundMailIntent({ pool: appPool, orgId }, `compose:${retryKey}`);
      assert.equal(failedIntent.state, 'failed');

      const retryOkRes = await app.fetch(
        new Request(composeUrl, {
          method: 'POST',
          headers: authHeaders({ 'idempotency-key': retryKey }),
          body: JSON.stringify(payload),
        }),
      );
      assert.equal(retryOkRes.status, 201);
      assert.equal(transportCalls, 3);
      assert.equal((await retryOkRes.json()).providerMessageId, 'resend_r4_intent_3');

      // delivery_uncertain intent blocks retry fail-closed with 409 EMAIL_DELIVERY_UNCERTAIN (0 transport calls)
      const uncertainKey = `idem-r4-p04-uncertain-${randomUUID()}`;
      const uncertainIntentKey = `compose:${uncertainKey}`;
      // Seed an intent in delivery_uncertain state with matching digest by running a failing pre-check or direct insert
      failTransportOnce = true;
      await app.fetch(
        new Request(composeUrl, {
          method: 'POST',
          headers: authHeaders({ 'idempotency-key': uncertainKey }),
          body: JSON.stringify(payload),
        }),
      );
      assert.equal(transportCalls, 4);
      // Force intent into delivery_uncertain via state machine (first back to prepared? update state to dispatching -> mark uncertain)
      await withOrgWriteQuery(
        appPool,
        orgId,
        `UPDATE public.crm_outbound_mail_intents SET state = 'dispatching' WHERE intent_key = $1`,
        [uncertainIntentKey],
      );
      await markOutboundMailIntentUncertain(
        { pool: appPool, orgId },
        { intentKey: uncertainIntentKey, error: 'Lost acknowledgement after handoff' },
      );
      const uncertainRes = await app.fetch(
        new Request(composeUrl, {
          method: 'POST',
          headers: authHeaders({ 'idempotency-key': uncertainKey }),
          body: JSON.stringify(payload),
        }),
      );
      assert.equal(uncertainRes.status, 409);
      assert.equal((await uncertainRes.json()).error.code, 'EMAIL_DELIVERY_UNCERTAIN');
      assert.equal(transportCalls, 4, 'delivery_uncertain intent MUST NOT re-call transport');
    });

    it('S5.2: atomic crm_mailbox_daily_sends enforces daily_send_cap=1 across 4 concurrent API + worker sends with zero cap overrun', async () => {
      const repo = new CrmRepository(appPool);
      const phase2 = new CrmPhase2Repository(appPool, repo);
      const events = new FixtureEvents();
      let providerSendCalls = 0;

      const sharedAdapter = {
        provider: 'gmail',
        async sync(cursor) {
          return { messages: [], nextCursor: cursor };
        },
        async send(input) {
          providerSendCalls += 1;
          await new Promise((r) => setTimeout(r, 20));
          return {
            provider: 'gmail',
            externalMessageId: `gm_cap_live_${providerSendCalls}_${randomUUID().slice(0, 6)}`,
            threadId: `thr_${input.idempotencyKey}`,
            rfcMessageId: `<cap-${providerSendCalls}@archway-r4.example>`,
          };
        },
      };

      const { app } = createCrmApp({
        repo,
        events,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway-r4.example',
        replyToDomain: 'inbound.archway-r4.example',
        replySigningSecret: 'r4_s52_reply_signing_secret_32_bytes_min_0003',
        auth: { standaloneToken: token, defaultOrgId: orgId },
        mailboxAdapters: { gmail: sharedAdapter },
      });

      const ctx = {
        orgId,
        actorId: 'rep_cap_test',
        actorKind: 'person',
        sourceKind: 'api',
        role: 'admin',
      };

      // Create a mailbox with daily_send_cap = 1 and healthy sync cursor
      const mbRes = await app.fetch(
        new Request('http://local/v1/mailboxes', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            email_address: 'cap1-rep@archway-r4.example',
            provider: 'gmail',
            connect_binding_ref: 'connect:google-workspace/cap1-rep',
            privacy_tier: 'full_content',
            daily_send_cap: 1,
          }),
        }),
      );
      assert.equal(mbRes.status, 201);
      const mailboxId = (await mbRes.json()).mailbox.id;

      const freshSyncIso = new Date().toISOString();
      await withOrgWriteQuery(
        appPool,
        orgId,
        `UPDATE public.crm_mailboxes SET cursor_json = $2::jsonb WHERE id = $1`,
        [mailboxId, JSON.stringify({ syncHealth: 'healthy', lastSyncedAt: freshSyncIso, lastHealthySyncAt: freshSyncIso })],
      );

      // Verify fail-closed dailyCap <= 0
      const zeroCap = await reserveMailboxDailySendSlot(
        { pool: appPool, orgId },
        { mailboxId, dailyCap: 0 },
      );
      assert.equal(zeroCap.allowed, false);

      // Create 4 distinct contacts: 2 for concurrent worker cadences, 2 for concurrent API sends
      const people = [];
      for (let i = 1; i <= 4; i += 1) {
        const p = await repo.createRecord(ctx, 'person', {
          first_name: `Prospect${i}`,
          primary_email_norm: `prospect-cap-${i}-${randomUUID().slice(0, 6)}@example.org`,
        });
        people.push(p);
      }

      const workerDeps = {
        pool: appPool,
        repo,
        phase2,
        adapters: { gmail: sharedAdapter },
        resolveConnectToken: async () => 'tok_gmail_cap_worker',
      };
      const cadenceStep = {
        delay_hours: 0,
        subject: 'Quick intro',
        body_text: 'Checking in with your team.',
        requires_approval: false,
      };
      const run1 = await enrollRepCadence(workerDeps, ctx, {
        mailbox_id: mailboxId,
        person_id: people[0].id,
        cadence_slug: 'cap_race_1',
        steps: [cadenceStep],
      });
      const run2 = await enrollRepCadence(workerDeps, ctx, {
        mailbox_id: mailboxId,
        person_id: people[1].id,
        cadence_slug: 'cap_race_2',
        steps: [cadenceStep],
      });

      // Fire 4 concurrent sends (2 worker cadences + 2 API mailbox sends) against daily_send_cap = 1
      const results = await Promise.all([
        advanceRepCadenceStep(workerDeps, ctx, run1.id, { env: {} }).then((r) => ({
          caller: 'worker1',
          succeeded: r.outcome === 'sent' || r.outcome === 'completed',
          detail: r.outcome,
        })),
        advanceRepCadenceStep(workerDeps, ctx, run2.id, { env: {} }).then((r) => ({
          caller: 'worker2',
          succeeded: r.outcome === 'sent' || r.outcome === 'completed',
          detail: r.outcome,
        })),
        app
          .fetch(
            new Request(`http://local/v1/mailboxes/${mailboxId}/send`, {
              method: 'POST',
              headers: authHeaders({ 'x-connect-access-token': 'tok_gmail_cap_api' }),
              body: JSON.stringify({
                to_email: people[2].primary_email_norm,
                subject: 'Direct API send 1',
                text: 'Direct outreach #1',
                idempotency_key: `cap_api_1_${randomUUID().slice(0, 8)}`,
              }),
            }),
          )
          .then(async (res) => ({
            caller: 'api1',
            succeeded: res.status === 200,
            detail: `${res.status}:${(await res.json()).error?.code ?? 'ok'}`,
          })),
        app
          .fetch(
            new Request(`http://local/v1/mailboxes/${mailboxId}/send`, {
              method: 'POST',
              headers: authHeaders({ 'x-connect-access-token': 'tok_gmail_cap_api' }),
              body: JSON.stringify({
                to_email: people[3].primary_email_norm,
                subject: 'Direct API send 2',
                text: 'Direct outreach #2',
                idempotency_key: `cap_api_2_${randomUUID().slice(0, 8)}`,
              }),
            }),
          )
          .then(async (res) => ({
            caller: 'api2',
            succeeded: res.status === 200,
            detail: `${res.status}:${(await res.json()).error?.code ?? 'ok'}`,
          })),
      ]);

      const winners = results.filter((r) => r.succeeded);
      const losers = results.filter((r) => !r.succeeded);
      assert.equal(
        winners.length,
        1,
        `Expected EXACTLY 1 concurrent send to succeed under daily_send_cap=1, got ${JSON.stringify(results)}`,
      );
      assert.equal(losers.length, 3, `Expected 3 concurrent sends to be rejected/deferred, got ${JSON.stringify(results)}`);
      assert.equal(providerSendCalls, 1, 'Provider send must be called EXACTLY ONCE across 4 concurrent callers');

      // Verify durable counter in crm_mailbox_daily_sends is strictly 1
      const usage = await getMailboxDailySendUsage(
        { pool: appPool, orgId },
        { mailboxId, dailyCap: 1 },
      );
      assert.equal(usage.sendCount, 1);
      assert.equal(usage.remaining, 0);

      // Verify any deferred worker cadence left ZERO orphan dispatch claims
      for (const [runId, callerName] of [
        [run1.id, 'worker1'],
        [run2.id, 'worker2'],
      ]) {
        const res = results.find((r) => r.caller === callerName);
        if (!res.succeeded) {
          assert.equal(res.detail, 'deferred_daily_cap');
          const claims = (
            await withOrgReadQuery(
              appPool,
              orgId,
              `SELECT * FROM public.crm_cadence_dispatch_claims WHERE run_id = $1`,
              [runId],
            )
          ).rows;
          assert.equal(claims.length, 0, 'Deferred cadence run must roll back its dispatch claim');
        }
      }

      // Verify simulated sends do NOT burn live daily send quota
      const simMailboxRes = await app.fetch(
        new Request('http://local/v1/mailboxes', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            email_address: 'sim-cap@archway-r4.example',
            provider: 'gmail',
            connect_binding_ref: 'connect:google-workspace/sim-cap',
            privacy_tier: 'metadata_only',
            daily_send_cap: 1,
          }),
        }),
      );
      const simMailboxId = (await simMailboxRes.json()).mailbox.id;
      const simAdapter = {
        provider: 'gmail',
        simulated: true,
        async sync(cursor) {
          return { messages: [], nextCursor: cursor };
        },
        async send(input) {
          return { provider: 'gmail', externalMessageId: `sim_${input.idempotencyKey}`, threadId: null };
        },
      };
      const { app: simApp } = createCrmApp({
        repo,
        events: new FixtureEvents(),
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway-r4.example',
        replyToDomain: 'inbound.archway-r4.example',
        replySigningSecret: 'r4_s52_sim_secret_32_bytes_minimum_0004',
        auth: { standaloneToken: token, defaultOrgId: orgId },
        mailboxAdapters: { gmail: simAdapter },
      });
      const simSendRes = await simApp.fetch(
        new Request(`http://local/v1/mailboxes/${simMailboxId}/send`, {
          method: 'POST',
          headers: authHeaders({ 'x-connect-access-token': 'tok_sim' }),
          body: JSON.stringify({
            to_email: 'sim-buyer@example.org',
            subject: 'Simulated test',
            text: 'Does not consume live daily cap',
            idempotency_key: `sim_cap_${randomUUID().slice(0, 8)}`,
          }),
        }),
      );
      assert.equal(simSendRes.status, 200);
      const simUsage = await getMailboxDailySendUsage(
        { pool: appPool, orgId },
        { mailboxId: simMailboxId, dailyCap: 1 },
      );
      assert.equal(simUsage.sendCount, 0, 'Simulated send must NOT consume live crm_mailbox_daily_sends quota');
    });

    it('P0-1 pagination hardening: GET /v1/inbox/bootstrap returns next_cursor across 55 threads and GET /v1/inbox/threads rejects malformed cursors and invalid limits with 422', async () => {
      const pagOrgId = `org_r4_pag_${randomBytes(4).toString('hex')}`;
      const pagHeaders = (extra = {}) => ({
        authorization: `Bearer ${token}`,
        'x-org-id': pagOrgId,
        'content-type': 'application/json',
        ...extra,
      });

      const repo = new CrmRepository(appPool);
      const workspace = new CrmWorkspaceRepository(appPool);
      const { app } = createCrmApp({
        repo,
        events: new FixtureEvents(),
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway-r4.example',
        replyToDomain: 'inbound.archway-r4.example',
        replySigningSecret: 'r4_p01_pag_reply_signing_secret_32_bytes_0005',
        auth: { standaloneToken: token, defaultOrgId: pagOrgId },
      });

      const personRes = await app.fetch(
        new Request('http://local/v1/objects/person/records', {
          method: 'POST',
          headers: pagHeaders(),
          body: JSON.stringify({
            first_name: 'Jordan',
            last_name: 'Lee',
            primary_email_norm: 'jordan-pag@example.org',
          }),
        }),
      );
      assert.equal(personRes.status, 201);

      const mbRes = await app.fetch(
        new Request('http://local/v1/mailboxes', {
          method: 'POST',
          headers: pagHeaders(),
          body: JSON.stringify({
            email_address: 'pag-rep@archway-r4.example',
            provider: 'gmail',
            connect_binding_ref: 'connect:google-workspace/pag-rep',
            privacy_tier: 'full_content',
            daily_send_cap: 50,
          }),
        }),
      );
      assert.equal(mbRes.status, 201);
      const mailboxId = (await mbRes.json()).mailbox.id;

      // Seed 55 distinct provider-threaded conversations across two sync calls
      const baseMs = Date.parse('2027-02-01T00:00:00.000Z');
      const allMessages = Array.from({ length: 55 }, (_, i) => {
        const idx = String(i + 1).padStart(2, '0');
        return {
          external_message_id: `pag_ext_${idx}`,
          thread_id: `pag_thr_${idx}`,
          rfc_message_id: `<pag-${idx}@example.org>`,
          direction: 'inbound',
          from_email: 'jordan-pag@example.org',
          to_emails: ['pag-rep@archway-r4.example'],
          subject: `Pagination thread ${idx}`,
          body_text: `Message body for conversation ${idx}`,
          occurred_at: new Date(baseMs + i * 60_000).toISOString(),
        };
      });

      for (const batch of [allMessages.slice(0, 30), allMessages.slice(30)]) {
        const syncRes = await app.fetch(
          new Request(`http://local/v1/mailboxes/${mailboxId}/sync`, {
            method: 'POST',
            headers: pagHeaders(),
            body: JSON.stringify({ messages: batch }),
          }),
        );
        assert.equal(syncRes.status, 200);
        const syncJson = await syncRes.json();
        assert.equal(syncJson.syncedCount, batch.length);
      }

      // 1. GET /v1/inbox/bootstrap returns first 50 threads and non-null next_cursor
      const bootRes = await app.fetch(
        new Request('http://local/v1/inbox/bootstrap', { headers: pagHeaders() }),
      );
      assert.equal(bootRes.status, 200);
      const boot = await bootRes.json();
      assert.equal(boot.ok, true);
      assert.equal(boot.threads.length, 50);
      assert.equal(typeof boot.next_cursor, 'string');
      assert.ok(boot.next_cursor.length > 0, 'Expected non-empty next_cursor from /v1/inbox/bootstrap');

      // Follow next_cursor from bootstrap to load remaining 5 threads via GET /v1/inbox/threads
      const tailRes = await app.fetch(
        new Request(`http://local/v1/inbox/threads?cursor=${encodeURIComponent(boot.next_cursor)}`, {
          headers: pagHeaders(),
        }),
      );
      assert.equal(tailRes.status, 200);
      const tail = await tailRes.json();
      assert.equal(tail.ok, true);
      assert.equal(tail.threads.length, 5);
      assert.equal(tail.next_cursor, null);

      const combinedKeys = new Set([
        ...boot.threads.map((t) => t.thread_key),
        ...tail.threads.map((t) => t.thread_key),
      ]);
      assert.equal(combinedKeys.size, 55, 'Bootstrap + next_cursor tail must cover all 55 distinct threads without overlap');

      // 2. Malformed / V8-only / invalid-calendar cursor timestamps ALWAYS return 422 INVALID_CURSOR (never 500)
      const badOccurredAtValues = [
        '1',
        'foo 1',
        '2027-02-30T00:00:00Z',
        '2027-04-31 12:00:00+00',
        '2027-01-01T25:00:00Z',
        '2027-01-01T10:00:00+99:00',
        '0000-01-01T00:00:00Z',
      ];
      for (const badOccurredAt of badOccurredAtValues) {
        const badCursor = Buffer.from(
          JSON.stringify({ occurred_at: badOccurredAt, thread_key: `mailbox:${mailboxId}:thread:pag_thr_01` }),
          'utf8',
        ).toString('base64url');
        const res = await app.fetch(
          new Request(`http://local/v1/inbox/threads?cursor=${encodeURIComponent(badCursor)}`, {
            headers: pagHeaders(),
          }),
        );
        assert.equal(res.status, 422, `Expected 422 for cursor occurred_at=${JSON.stringify(badOccurredAt)}, got ${res.status}`);
        const body = await res.json();
        assert.equal(body.error?.code, 'INVALID_CURSOR');
      }

      // 3. Invalid limit query params ALWAYS return 422 INVALID_LIMIT (never 500)
      for (const badLimit of ['abc', '0', '-1', '-5', '1.5', 'NaN', '101']) {
        const res = await app.fetch(
          new Request(`http://local/v1/inbox/threads?limit=${encodeURIComponent(badLimit)}`, {
            headers: pagHeaders(),
          }),
        );
        assert.equal(res.status, 422, `Expected 422 for limit=${badLimit}, got ${res.status}`);
        const body = await res.json();
        assert.equal(body.error?.code, 'INVALID_LIMIT');
      }

      // Direct repo caller passing NaN / Infinity limit falls back safely without reaching PG LIMIT $3 with NaN
      const repoPage = await workspace.listInboxThreadsPage(
        { orgId: pagOrgId, actorId: 'rep_pag', actorKind: 'person', sourceKind: 'api', role: 'admin' },
        { limit: Number.NaN },
      );
      assert.equal(repoPage.threads.length, 50);
      assert.ok(repoPage.next_cursor);
    });
  },
);
