import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  checkEmailSuppression,
  createCrmPool,
  CrmPhase2Repository,
  CrmRepository,
  CrmRevenueRepository,
  CrmWave6Repository,
  withOrgReadQuery,
  withOrgTx,
} from '@archwayai/crm-db';
import {
  fetchM365BackfillPage,
  GmailWorkspaceAdapter,
  Microsoft365GraphAdapter,
  SandboxMailTransport,
} from '@archwayai/crm-mail';
import {
  advanceRepCadenceStep,
  buildUnsubscribeToken,
  enrollRepCadence,
  prepareMailboxMessage,
  runOrgMailboxSyncSweep,
} from '@archwayai/crm-workers';
import { createCrmApp } from '../dist/app.js';
import { ConnectionsEventEmitter } from '../dist/events.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const APP_PW = 'crm_w17b_live_pg_pw_2027';
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const WORKER_RUNNER_JS = path.join(REPO_ROOT, 'packages', 'workers', 'dist', 'runner.js');

function makeAppUrl(adminUrl) {
  const u = new URL(adminUrl);
  u.username = 'crm_app';
  u.password = APP_PW;
  return u.toString();
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Wave 17B Live PostgreSQL 18.7 End-to-End Verification (All 5 Defects)', () => {
  it('verifies P0-3A, P0-3B, P0-4, P0-5B, and P1-4 end-to-end against live PG 18.7', async (t) => {
    if (!ADMIN_URL) {
      if (REQUIRE_PG) assert.fail('CRM_TEST_DATABASE_URL must be set when CRM_REQUIRE_PG=1');
      t.skip('CRM_TEST_DATABASE_URL not set');
      return;
    }

    const adminPool = createCrmPool(ADMIN_URL);
    await applyCrmMigrations(adminPool, { appRole: 'crm_app', appPassword: APP_PW });
    await adminPool.end();

    const appUrl = makeAppUrl(ADMIN_URL);
    const appPool = createCrmPool(appUrl);
    t.after(() => appPool.end());
    assert.equal((await assertNonPrivilegedRuntimeRole(appPool)).role, 'crm_app');

    const repo = new CrmRepository(appPool);
    const phase2 = new CrmPhase2Repository(appPool, repo);
    const wave6 = new CrmWave6Repository(appPool);
    const revenue = new CrmRevenueRepository(appPool);

    const makeOrg = (tag) => `org_w17b_${tag}_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
    );

    const ledgerCalls = [];
    const mockLedger = {
      async propose(req) {
        const actionId = `act_${randomUUID().slice(0, 10)}`;
        const warrantToken = `war_v1_${actionId}`;
        ledgerCalls.push({ op: 'propose', actionId, req });
        return { status: 'approved', actionId, warrantToken };
      },
      async verifyWarrant(token, action) {
        const found = ledgerCalls.find((c) => c.op === 'propose' && `war_v1_${c.actionId}` === token);
        if (!found) return { valid: false, reason: 'unknown_warrant' };
        return { valid: true, actionId: found.actionId, warrantToken: token, action };
      },
      async complete(actionId, _warrant, outcome) {
        ledgerCalls.push({ op: 'complete', actionId, outcome });
        return { receiptId: `rcpt_${actionId}`, status: outcome };
      },
    };

    const sentEmails = [];
    const events = new ConnectionsEventEmitter();
    const trackingSecret = 'w17b_tracking_secret_32_bytes_ok!';

    const { app } = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'sales@w17b.example',
      replyToDomain: 'inbound.w17b.example',
      replySigningSecret: trackingSecret,
      webhookMasterSecret: trackingSecret,
      publicBaseUrl: 'https://api.w17b.example',
      ledger: mockLedger,
      mailboxAdapters: {
        imap_smtp: {
          provider: 'imap_smtp',
          sync: async () => ({ messages: [], nextCursor: { lastSyncedAt: new Date().toISOString(), syncHealth: 'healthy' } }),
          send: async (msg) => {
            sentEmails.push(msg);
            return { provider: 'imap_smtp', externalMessageId: `smtp_w17b_${sentEmails.length}`, threadId: null };
          },
        },
      },
      events,
      auth: { standaloneToken: 'w17b_tok', defaultOrgId: 'org_w17b_default' },
    });

    const api = async (orgId, method, routePath, body, opts = {}) => {
      const res = await app.request(routePath, {
        method,
        headers: {
          authorization: 'Bearer w17b_tok',
          'x-archway-org-id': orgId,
          'x-archway-actor-id': opts.actorId ?? 'usr_admin',
          'x-archway-role': opts.role ?? 'admin',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(opts.headers ?? {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        // HTML response
      }
      return { status: res.status, headers: res.headers, text, json };
    };

    const bootstrapOrg = async (tag) => {
      const orgId = makeOrg(tag);
      const put = await api(orgId, 'PUT', '/v1/config', { pack, dryRun: false });
      assert.equal(put.status, 200, put.text);
      return orgId;
    };

    // =========================================================================
    // 1. P0-3A: Quoted HTML email history vs real opt-out vs contextual question
    // =========================================================================
    {
      const orgId = await bootstrapOrg('p03a');
      const actor = { orgId, actorId: 'usr_admin', actorKind: 'person', sourceKind: 'sync', role: 'admin' };

      const buyerPositive = await repo.createRecord(actor, 'person', {
        first_name: 'Elena',
        last_name: 'Positive',
        primary_email_norm: 'elena.positive@buyer.example',
        consent_state: 'granted',
      });
      const buyerOptOut = await repo.createRecord(actor, 'person', {
        first_name: 'Sam',
        last_name: 'OptOut',
        primary_email_norm: 'sam.optout@buyer.example',
        consent_state: 'granted',
      });
      const buyerStop = await repo.createRecord(actor, 'person', {
        first_name: 'Alex',
        last_name: 'Stop',
        primary_email_norm: 'alex.stop@buyer.example',
        consent_state: 'granted',
      });
      const buyerQuestion = await repo.createRecord(actor, 'person', {
        first_name: 'Priya',
        last_name: 'Question',
        primary_email_norm: 'priya.question@buyer.example',
        consent_state: 'granted',
      });
      const buyerQuotedOnly = await repo.createRecord(actor, 'person', {
        first_name: 'Noah',
        last_name: 'QuotedOnly',
        primary_email_norm: 'noah.quoted@buyer.example',
        consent_state: 'granted',
      });

      const mb = await phase2.createMailbox(actor, {
        email_address: 'rep@w17b.example',
        provider: 'm365',
        connect_binding_ref: 'connect:m365/rep',
        privacy_tier: 'full_content',
      });

      const m365Adapter = new Microsoft365GraphAdapter({
        fetch: async (url) => {
          const u = String(url);
          if (u.includes('sentitems')) {
            return jsonResponse({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/sent-delta' });
          }
          return jsonResponse({
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/inbox-delta',
            value: [
              {
                id: 'm365_positive_quoted',
                conversationId: 'c_pos',
                subject: 'Re: Intro',
                bodyPreview: 'Yes, send the contract. Here is an intro --- Unsubscribe: https://crm.example/v1/public/unsubscribe/example',
                body: {
                  contentType: 'html',
                  content:
                    '<p>Yes, send the contract.</p><blockquote><p>Here is an intro</p><p>---</p><p>Unsubscribe: https://crm.example/v1/public/unsubscribe/example</p></blockquote>',
                },
                from: { emailAddress: { address: 'elena.positive@buyer.example' } },
                toRecipients: [{ emailAddress: { address: 'rep@w17b.example' } }],
                receivedDateTime: '2027-01-02T10:00:00Z',
              },
              {
                id: 'm365_explicit_unsub',
                conversationId: 'c_unsub',
                subject: 'Re: Intro',
                bodyPreview: 'Please unsubscribe me',
                body: { contentType: 'html', content: '<p>Please unsubscribe me</p><blockquote><p>Old thread</p></blockquote>' },
                from: { emailAddress: { address: 'sam.optout@buyer.example' } },
                toRecipients: [{ emailAddress: { address: 'rep@w17b.example' } }],
                receivedDateTime: '2027-01-02T10:01:00Z',
              },
              {
                id: 'm365_explicit_stop',
                conversationId: 'c_stop',
                subject: 'Re: Intro',
                bodyPreview: 'STOP',
                body: { contentType: 'text', content: 'STOP' },
                from: { emailAddress: { address: 'alex.stop@buyer.example' } },
                toRecipients: [{ emailAddress: { address: 'rep@w17b.example' } }],
                receivedDateTime: '2027-01-02T10:02:00Z',
              },
              {
                id: 'm365_contextual_question',
                conversationId: 'c_question',
                subject: 'Re: Product notifications',
                bodyPreview: 'How do I unsubscribe from your product notifications?',
                body: {
                  contentType: 'html',
                  content: '<p>How do I unsubscribe from your product notifications?</p>',
                },
                from: { emailAddress: { address: 'priya.question@buyer.example' } },
                toRecipients: [{ emailAddress: { address: 'rep@w17b.example' } }],
                receivedDateTime: '2027-01-02T10:03:00Z',
              },
              {
                id: 'm365_quoted_only',
                conversationId: 'c_qonly',
                subject: 'Re: Intro',
                bodyPreview: 'Here is an intro --- Unsubscribe: https://crm.example/v1/public/unsubscribe/example',
                body: {
                  contentType: 'html',
                  content:
                    '<blockquote><p>Here is an intro</p><p>---</p><p>Unsubscribe: https://crm.example/v1/public/unsubscribe/example</p></blockquote>',
                },
                from: { emailAddress: { address: 'noah.quoted@buyer.example' } },
                toRecipients: [{ emailAddress: { address: 'rep@w17b.example' } }],
                receivedDateTime: '2027-01-02T10:04:00Z',
              },
            ],
          });
        },
      });

      const sweep = await runOrgMailboxSyncSweep(
        {
          pool: appPool,
          repo,
          phase2,
          adapters: { m365: m365Adapter },
          resolveConnectToken: async () => 'tok_m365_live',
        },
        orgId,
      );
      assert.equal(sweep.errors.length, 0);
      assert.equal(sweep.messagesSynced, 5);

      // 1. Interested buyer is NOT suppressed and classified as ready_to_sign
      assert.equal((await checkEmailSuppression(appPool, orgId, 'elena.positive@buyer.example')).suppressed, false);
      assert.equal((await repo.getRecord(actor, 'person', String(buyerPositive.id))).record.consent_state, 'granted');
      const posProps = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT kind, intent, status FROM public.crm_agent_proposals WHERE person_id = $1`,
        [buyerPositive.id],
      );
      assert.equal(posProps.rows.length, 1);
      assert.equal(posProps.rows[0].intent, 'ready_to_sign');

      // 2 & 3. Explicit opt-outs ("Please unsubscribe me", "STOP") immediately suppressed
      assert.equal((await checkEmailSuppression(appPool, orgId, 'sam.optout@buyer.example')).suppressed, true);
      assert.equal((await repo.getRecord(actor, 'person', String(buyerOptOut.id))).record.consent_state, 'withdrawn');
      assert.equal((await checkEmailSuppression(appPool, orgId, 'alex.stop@buyer.example')).suppressed, true);
      assert.equal((await repo.getRecord(actor, 'person', String(buyerStop.id))).record.consent_state, 'withdrawn');

      // 4. Contextual question -> opt_out_review hold (NOT immediate suppression)
      assert.equal((await checkEmailSuppression(appPool, orgId, 'priya.question@buyer.example')).suppressed, false);
      assert.equal((await repo.getRecord(actor, 'person', String(buyerQuestion.id))).record.consent_state, 'granted');
      const qProps = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT kind, intent, status FROM public.crm_agent_proposals WHERE person_id = $1`,
        [buyerQuestion.id],
      );
      assert.equal(qProps.rows.length, 1);
      assert.equal(qProps.rows[0].kind, 'opt_out_compliance');
      assert.equal(qProps.rows[0].intent, 'opt_out_review');
      assert.equal(qProps.rows[0].status, 'pending');

      // 5. Quoted-only reply -> zero suppression
      assert.equal((await checkEmailSuppression(appPool, orgId, 'noah.quoted@buyer.example')).suppressed, false);
      assert.equal((await repo.getRecord(actor, 'person', String(buyerQuotedOnly.id))).record.consent_state, 'granted');

      // Also verify Gmail .gmail_quote HTML sync produces zero false suppression
      const gmailBuyer = await repo.createRecord(actor, 'person', {
        first_name: 'Grace',
        last_name: 'Gmail',
        primary_email_norm: 'grace.gmail@buyer.example',
        consent_state: 'granted',
      });
      const gmailHtml =
        '<div dir="ltr">Yes, send the contract.</div><div class="gmail_quote"><div class="gmail_attr">On Mon Rep wrote:</div><blockquote class="gmail_quote"><p>Unsubscribe: https://crm.example/v1/public/unsubscribe/gm</p></blockquote></div>';
      const gmailAdapter = new GmailWorkspaceAdapter({
        retryBaseDelayMs: 0,
        fetch: async (url) => {
          const u = String(url);
          if (u.includes('/users/me/profile')) return jsonResponse({ historyId: '500' });
          if (u.includes('/users/me/messages?')) return jsonResponse({ messages: [{ id: 'gm_html_1', threadId: 't_gm' }] });
          return jsonResponse({
            id: 'gm_html_1',
            threadId: 't_gm',
            labelIds: ['INBOX'],
            internalDate: String(Date.parse('2027-01-02T10:10:00Z')),
            payload: {
              mimeType: 'text/html',
              headers: [
                { name: 'From', value: 'grace.gmail@buyer.example' },
                { name: 'To', value: 'rep@w17b.example' },
                { name: 'Subject', value: 'Re: Intro' },
              ],
              body: { data: Buffer.from(gmailHtml, 'utf8').toString('base64url') },
            },
          });
        },
      });
      const gmSync = await gmailAdapter.sync({}, { accessToken: 'tok_gm', privacyTier: 'full_content' });
      const gmPrepared = gmSync.messages.map((m) => prepareMailboxMessage(m, 'full_content'));
      assert.notEqual(gmPrepared[0].explicitOptOut, true);
      await phase2.ingestMailboxMessages(actor, String(mb.id), gmPrepared);
      assert.equal((await checkEmailSuppression(appPool, orgId, 'grace.gmail@buyer.example')).suppressed, false);
      assert.equal((await repo.getRecord(actor, 'person', String(gmailBuyer.id))).record.consent_state, 'granted');
    }

    // =========================================================================
    // 2. P0-3B: RFC 8058 Unsubscribe GET safety + POST idempotency
    // =========================================================================
    {
      const orgId = await bootstrapOrg('p03b');
      const actor = { orgId, actorId: 'usr_admin', actorKind: 'person', sourceKind: 'api', role: 'admin' };

      const mb = await phase2.createMailbox(actor, {
        email_address: 'sender@w17b-unsub.example',
        provider: 'imap_smtp',
        connect_binding_ref: 'connect:imap/sender',
        privacy_tier: 'full_content',
      });
      const person = await repo.createRecord(actor, 'person', {
        first_name: 'Scanner',
        last_name: 'Target',
        primary_email_norm: 'scanner.target@buyer.example',
        consent_state: 'granted',
      });
      const enrollRes = await api(orgId, 'POST', '/v1/cadences/enroll', {
        cadence_slug: 'unsub_safety_seq',
        mailbox_id: String(mb.id),
        person_id: String(person.id),
        steps: [{ delay_hours: 24, subject: 'Hello', body_text: 'Checking in' }],
      });
      assert.equal(enrollRes.status, 201);
      const runId = enrollRes.json.run.id;

      const token = buildUnsubscribeToken(
        {
          org_id: orgId,
          person_id: String(person.id),
          email: 'scanner.target@buyer.example',
          cadence_run_id: runId,
          message_ref: 'msg_unsub_safety_1',
        },
        trackingSecret,
      );

      // Prefetch GET (simulating email security gateway) -> 200 HTML form, ZERO DB writes!
      const getRes = await app.request(`/v1/public/unsubscribe/${encodeURIComponent(token)}`, {
        method: 'GET',
        headers: { 'user-agent': 'Proofpoint-URL-Scanner/1.0' },
      });
      assert.equal(getRes.status, 200);
      assert.match(getRes.headers.get('content-type') ?? '', /text\/html/i);
      const html = await getRes.text();
      assert.match(html, /<form[^>]+method="POST"[^>]+action="\/v1\/public\/unsubscribe\//i);
      assert.match(html, /Confirm Unsubscribe/i);

      const afterGet = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT p.consent_state, r.status AS run_status,
                (SELECT count(*)::int FROM public.crm_email_suppressions WHERE email_norm = 'scanner.target@buyer.example') AS sup_n,
                (SELECT count(*)::int FROM public.crm_email_tracking_events WHERE event_type = 'unsubscribe') AS ev_n
         FROM public.crm_people p
         JOIN public.crm_cadence_runs r ON r.person_id = p.id
         WHERE p.id = $1 AND r.id = $2`,
        [person.id, runId],
      );
      assert.deepEqual(afterGet.rows[0], {
        consent_state: 'granted',
        run_status: 'active',
        sup_n: 0,
        ev_n: 0,
      });

      // Invalid token returns 400 on GET and POST
      assert.equal((await app.request('/v1/public/unsubscribe/bad.token', { method: 'GET' })).status, 400);
      assert.equal((await app.request('/v1/public/unsubscribe/bad.token', { method: 'POST' })).status, 400);

      // POST RFC 8058 One-Click withdraws consent, stops cadence, suppresses email idempotently
      const post1 = await app.request(`/v1/public/unsubscribe/${encodeURIComponent(token)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
      });
      assert.equal(post1.status, 200);
      const post1Json = await post1.json();
      assert.equal(post1Json.unsubscribed, true);
      assert.deepEqual(post1Json.stopped_cadence_ids, [runId]);

      // Repeat POST with empty body is idempotent
      const post2 = await app.request(`/v1/public/unsubscribe/${encodeURIComponent(token)}`, {
        method: 'POST',
      });
      assert.equal(post2.status, 200);
      assert.equal((await post2.json()).unsubscribed, true);

      const afterPost = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT p.consent_state, r.status AS run_status,
                (SELECT count(*)::int FROM public.crm_email_suppressions WHERE email_norm = 'scanner.target@buyer.example' AND status = 'suppressed') AS sup_n,
                (SELECT count(*)::int FROM public.crm_email_tracking_events WHERE event_type = 'unsubscribe') AS ev_n
         FROM public.crm_people p
         JOIN public.crm_cadence_runs r ON r.person_id = p.id
         WHERE p.id = $1 AND r.id = $2`,
        [person.id, runId],
      );
      assert.deepEqual(afterPost.rows[0], {
        consent_state: 'withdrawn',
        run_status: 'stopped_consent',
        sup_n: 1,
        ev_n: 1,
      });
    }

    // =========================================================================
    // 3. P0-4: Authoritative compliance-review hold across ALL cadences +
    //          Operator resolution (clear_hold & confirm_withdrawal) +
    //          M365 bodyPreview-only hold
    // =========================================================================
    {
      const orgId = await bootstrapOrg('p04');
      const actor = { orgId, actorId: 'usr_admin', actorKind: 'person', sourceKind: 'api', role: 'admin' };

      const mb = await phase2.createMailbox(actor, {
        email_address: 'cadence@w17b-hold.example',
        provider: 'imap_smtp',
        connect_binding_ref: 'connect:imap/hold',
        privacy_tier: 'full_content',
      });
      // Mark mailbox healthy so scheduled/manual advance is allowed when no compliance hold exists
      await withOrgTx(appPool, orgId, (client) =>
        client.query(
          `UPDATE public.crm_mailboxes SET cursor_json = $2::jsonb WHERE id = $1`,
          [mb.id, JSON.stringify({ syncHealth: 'healthy', lastSyncedAt: new Date().toISOString(), lastHealthySyncAt: new Date().toISOString() })],
        ),
      );

      const clearContact = await repo.createRecord(actor, 'person', {
        first_name: 'Morgan',
        last_name: 'Clearable',
        primary_email_norm: 'morgan.clear@buyer.example',
        consent_state: 'granted',
      });
      const withdrawContact = await repo.createRecord(actor, 'person', {
        first_name: 'Taylor',
        last_name: 'Withdrawable',
        primary_email_norm: 'taylor.withdraw@buyer.example',
        consent_state: 'granted',
      });
      const previewContact = await repo.createRecord(actor, 'person', {
        first_name: 'Riley',
        last_name: 'PreviewOnly',
        primary_email_norm: 'riley.preview@buyer.example',
        consent_state: 'granted',
      });

      // Open unresolved opt_out_review holds via classify-reply (simulating reply received 3 days ago)
      const classifyClear = await api(orgId, 'POST', '/v1/agents/classify-reply', {
        from_email: 'morgan.clear@buyer.example',
        subject: 'Re: Outreach',
        body_text: 'How did you get my email address?',
        person_id: String(clearContact.id),
      });
      assert.equal(classifyClear.status, 201);
      const clearProposalId = classifyClear.json.proposal.id;
      assert.equal(classifyClear.json.proposal.intent, 'opt_out_review');

      const classifyWithdraw = await api(orgId, 'POST', '/v1/agents/classify-reply', {
        from_email: 'taylor.withdraw@buyer.example',
        subject: 'Re: Outreach',
        body_text: 'How did you get my email address?',
        person_id: String(withdrawContact.id),
      });
      assert.equal(classifyWithdraw.status, 201);
      const withdrawProposalId = classifyWithdraw.json.proposal.id;

      // 3a. Enrolling a brand-new cadence while opt_out_review hold exists is BLOCKED (409 COMPLIANCE_REVIEW_HOLD)
      const blockedEnroll = await api(orgId, 'POST', '/v1/cadences/enroll', {
        cadence_slug: 'new_cadence_days_later',
        mailbox_id: String(mb.id),
        person_id: String(clearContact.id),
        steps: [{ delay_hours: 0, subject: 'Follow-up', body_text: 'Should be blocked' }],
      });
      assert.equal(blockedEnroll.status, 409, blockedEnroll.text);
      assert.equal(blockedEnroll.json.error.code, 'COMPLIANCE_REVIEW_HOLD');

      // 3b. Even if a cadence run already existed with started_at AFTER the reply (days later),
      //     advanceRepCadenceStep MUST dispatch 0 emails and stop it!
      const sentBefore = sentEmails.length;
      const preExistingRunId = await withOrgTx(appPool, orgId, async (client) => {
        const ins = await client.query(
          `INSERT INTO public.crm_cadence_runs
             (org_id, cadence_slug, mailbox_id, person_id, status, current_step, steps_json, started_at, next_run_at, started_by, variant_key, origin_actor_type)
           VALUES ($1, 'days_later_seq', $2, $3, 'active', 0, $4::jsonb, now() + interval '2 days', now() - interval '1 minute', 'usr_admin', 'A', 'human')
           RETURNING id`,
          [orgId, mb.id, clearContact.id, JSON.stringify([{ delay_hours: 0, subject: 'Should not send', body_text: 'Held' }])],
        );
        return ins.rows[0].id;
      });
      const advHeld = await api(orgId, 'POST', `/v1/cadences/${preExistingRunId}/advance`, {});
      assert.equal(advHeld.status, 200);
      assert.equal(advHeld.json.outcome, 'stopped_reply');
      assert.equal(sentEmails.length, sentBefore, 'Worker MUST dispatch 0 emails while opt_out_review hold is unresolved');

      // 3c. Human approval of a pending cadence_send proposal is ALSO blocked BEFORE warrant minting
      const gatedRunId = await withOrgTx(appPool, orgId, async (client) => {
        const ins = await client.query(
          `INSERT INTO public.crm_cadence_runs
             (org_id, cadence_slug, mailbox_id, person_id, status, current_step, steps_json, started_at, next_run_at, started_by, variant_key, origin_actor_type)
           VALUES ($1, 'gated_seq', $2, $3, 'active', 0, $4::jsonb, now() + interval '2 days', now(), 'agent:sdr', 'A', 'agent')
           RETURNING id`,
          [
            orgId,
            mb.id,
            clearContact.id,
            JSON.stringify([{ delay_hours: 0, subject: 'Gated email', body_text: 'Must not approve', requires_approval: true }]),
          ],
        );
        return ins.rows[0].id;
      });
      const cadenceSendProp = await wave6.createAgentProposal(actor, {
        kind: 'cadence_send',
        intent: 'cadence_step_send',
        confidenceBps: 9500,
        risk: 'high',
        status: 'pending',
        objectSlug: 'person',
        recordId: String(clearContact.id),
        personId: String(clearContact.id),
        headline: 'Approve cadence send',
        rationale: 'Agent cadence step',
        draftReplySubject: 'Gated email',
        draftReplyText: 'Must not approve',
        payload: {
          cadence_run_id: gatedRunId,
          cadence_slug: 'gated_seq',
          step_index: 0,
          mailbox_id: String(mb.id),
          mailbox_email: 'cadence@w17b-hold.example',
          recipient_email: 'morgan.clear@buyer.example',
          subject: 'Gated email',
          body_text: 'Must not approve',
        },
      });
      const ledgerLenBefore = ledgerCalls.length;
      const decideHeldCadence = await api(orgId, 'POST', `/v1/agent-proposals/${cadenceSendProp.id}/decide`, {
        decision: 'approve',
      });
      assert.equal(decideHeldCadence.status, 409, decideHeldCadence.text);
      assert.equal(decideHeldCadence.json.error.code, 'COMPLIANCE_REVIEW_HOLD');
      assert.equal(ledgerCalls.length, ledgerLenBefore, 'Compliance hold must block BEFORE minting Action Ledger warrant');
      assert.equal(sentEmails.length, sentBefore);

      // 3d. Bare approve without compliance_resolution fails closed (422); mismatched decision/resolution fails closed (422); non-admin rep cannot clear_hold (403)
      const bareApprove = await api(orgId, 'POST', `/v1/agent-proposals/${clearProposalId}/decide`, {
        decision: 'approve',
      });
      assert.equal(bareApprove.status, 422);
      assert.equal(bareApprove.json.error.code, 'UNSUPPORTED_PROPOSAL_ACTION');

      const badClearDecision = await api(orgId, 'POST', `/v1/agent-proposals/${clearProposalId}/decide`, {
        decision: 'approve',
        compliance_resolution: 'clear_hold',
      });
      assert.equal(badClearDecision.status, 422);
      assert.equal(badClearDecision.json.error.code, 'INVALID_PROPOSAL_ACTION');

      const badConfirmDecision = await api(orgId, 'POST', `/v1/agent-proposals/${withdrawProposalId}/decide`, {
        decision: 'decline',
        compliance_resolution: 'confirm_withdrawal',
      });
      assert.equal(badConfirmDecision.status, 422);
      assert.equal(badConfirmDecision.json.error.code, 'INVALID_PROPOSAL_ACTION');

      const repClear = await api(
        orgId,
        'POST',
        `/v1/agent-proposals/${clearProposalId}/decide`,
        { decision: 'decline', compliance_resolution: 'clear_hold', note: 'Attempt by rep' },
        { actorId: 'usr_rep', role: 'rep' },
      );
      assert.equal(repClear.status, 403);

      // 3e. Admin explicitly resolves clear_hold -> audited clear -> new cadence enrolls and dispatches!
      const adminClear = await api(orgId, 'POST', `/v1/agent-proposals/${clearProposalId}/decide`, {
        decision: 'decline',
        compliance_resolution: 'clear_hold',
        note: 'Verified buyer asked about CRM source, explicitly confirmed interest',
      });
      assert.equal(adminClear.status, 200, adminClear.text);
      assert.equal(adminClear.json.compliance_resolution, 'clear_hold');
      assert.equal(adminClear.json.status, 'declined');

      const clearAudit = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT action, field_changes_json FROM public.crm_audit_events WHERE record_id = $1 AND action = 'compliance_review.hold_cleared'`,
        [clearProposalId],
      );
      assert.equal(clearAudit.rows.length, 1);

      const postClearEnroll = await api(orgId, 'POST', '/v1/cadences/enroll', {
        cadence_slug: 'post_clear_seq',
        mailbox_id: String(mb.id),
        person_id: String(clearContact.id),
        steps: [{ delay_hours: 0, subject: 'Post-clear intro', body_text: 'Allowed after audited clear' }],
      });
      assert.equal(postClearEnroll.status, 201, postClearEnroll.text);
      const postClearAdv = await api(orgId, 'POST', `/v1/cadences/${postClearEnroll.json.run.id}/advance`, {});
      assert.equal(postClearAdv.status, 200);
      assert.equal(postClearAdv.json.outcome, 'completed');
      assert.equal(sentEmails.length, sentBefore + 1);

      // 3f. Operator resolves confirm_withdrawal -> withdraws consent, stops PAUSED cadences too, suppresses durably, blocks future enrollment AND resume permanently
      const pausedBeforeWithdrawRunId = await withOrgTx(appPool, orgId, async (client) => {
        const ins = await client.query(
          `INSERT INTO public.crm_cadence_runs
             (org_id, cadence_slug, mailbox_id, person_id, status, current_step, steps_json, started_at, next_run_at, started_by, variant_key, origin_actor_type, stopped_reason)
           VALUES ($1, 'paused_before_withdraw_seq', $2, $3, 'paused', 0, $4::jsonb, now() - interval '1 hour', now() + interval '1 day', 'usr_admin', 'A', 'human', 'Paused by rep')
           RETURNING id`,
          [orgId, mb.id, withdrawContact.id, JSON.stringify([{ delay_hours: 0, subject: 'Paused step', body_text: 'Must stop on withdraw' }])],
        );
        return ins.rows[0].id;
      });

      const confirmWithdraw = await api(orgId, 'POST', `/v1/agent-proposals/${withdrawProposalId}/decide`, {
        decision: 'approve',
        compliance_resolution: 'confirm_withdrawal',
        note: 'Operator confirmed opt-out request',
      });
      assert.equal(confirmWithdraw.status, 200, confirmWithdraw.text);
      assert.equal(confirmWithdraw.json.status, 'executed');
      assert.equal(confirmWithdraw.json.compliance_resolution, 'confirm_withdrawal');
      assert.ok(
        confirmWithdraw.json.stopped_cadence_ids.includes(pausedBeforeWithdrawRunId),
        `Expected paused cadence to be stopped by confirm_withdrawal: ${JSON.stringify(confirmWithdraw.json)}`,
      );
      const stoppedPausedRun = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT status FROM public.crm_cadence_runs WHERE id = $1`,
        [pausedBeforeWithdrawRunId],
      );
      assert.equal(stoppedPausedRun.rows[0].status, 'stopped_consent');
      assert.equal((await checkEmailSuppression(appPool, orgId, 'taylor.withdraw@buyer.example')).suppressed, true);
      assert.equal((await repo.getRecord(actor, 'person', String(withdrawContact.id))).record.consent_state, 'withdrawn');

      const enrollAfterWithdraw = await api(orgId, 'POST', '/v1/cadences/enroll', {
        cadence_slug: 'post_withdraw_seq',
        mailbox_id: String(mb.id),
        person_id: String(withdrawContact.id),
        steps: [{ delay_hours: 0, subject: 'Should fail', body_text: 'Withdrawn' }],
      });
      assert.equal(enrollAfterWithdraw.status, 403);
      assert.equal(enrollAfterWithdraw.json.error.code, 'CONSENT_WITHDRAWN');

      // 3f-2. Resuming a paused cadence for a withdrawn OR durably suppressed contact fails closed (409 CONSENT_WITHDRAWN)
      const pausedWithdrawnRunId = await withOrgTx(appPool, orgId, async (client) => {
        const ins = await client.query(
          `INSERT INTO public.crm_cadence_runs
             (org_id, cadence_slug, mailbox_id, person_id, status, current_step, steps_json, started_at, next_run_at, started_by, variant_key, origin_actor_type, stopped_reason)
           VALUES ($1, 'paused_withdrawn_resume_seq', $2, $3, 'paused', 0, $4::jsonb, now() - interval '1 hour', now() + interval '1 day', 'usr_admin', 'A', 'human', 'Paused earlier')
           RETURNING id`,
          [orgId, mb.id, withdrawContact.id, JSON.stringify([{ delay_hours: 0, subject: 'Should not resume', body_text: 'Withdrawn' }])],
        );
        return ins.rows[0].id;
      });
      const resumeWithdrawn = await api(orgId, 'POST', `/v1/cadences/${pausedWithdrawnRunId}/resume`, {});
      assert.equal(resumeWithdrawn.status, 409, resumeWithdrawn.text);
      assert.equal(resumeWithdrawn.json.error.code, 'CONSENT_WITHDRAWN');

      const suppressedEmailContact = await repo.createRecord(actor, 'person', {
        first_name: 'Jordan',
        last_name: 'SuppressedSecondary',
        primary_email_norm: 'jordan.primary@buyer.example',
        custom_fields: { secondary_emails: ['taylor.withdraw@buyer.example'] },
        consent_state: 'granted',
      });
      const pausedSuppressedRunId = await withOrgTx(appPool, orgId, async (client) => {
        const ins = await client.query(
          `INSERT INTO public.crm_cadence_runs
             (org_id, cadence_slug, mailbox_id, person_id, status, current_step, steps_json, started_at, next_run_at, started_by, variant_key, origin_actor_type, stopped_reason)
           VALUES ($1, 'paused_suppressed_resume_seq', $2, $3, 'paused', 0, $4::jsonb, now() - interval '1 hour', now() + interval '1 day', 'usr_admin', 'A', 'human', 'Paused earlier')
           RETURNING id`,
          [orgId, mb.id, suppressedEmailContact.id, JSON.stringify([{ delay_hours: 0, subject: 'Should not resume', body_text: 'Suppressed email' }])],
        );
        return ins.rows[0].id;
      });
      const resumeSuppressed = await api(orgId, 'POST', `/v1/cadences/${pausedSuppressedRunId}/resume`, {});
      assert.equal(resumeSuppressed.status, 409, resumeSuppressed.text);
      assert.equal(resumeSuppressed.json.error.code, 'CONSENT_WITHDRAWN');

      // 3f-3. Ambiguous opt-out review matching multiple active contacts persists ambiguous_person_ids and confirm_withdrawal withdraws + stops active/paused cadences for ALL matching contacts
      const ambigA = await repo.createRecord(actor, 'person', {
        first_name: 'Casey',
        last_name: 'SharedOne',
        primary_email_norm: 'casey.one@buyer.example',
        custom_fields: { secondary_emails: ['shared.ambig@buyer.example'] },
        consent_state: 'granted',
      });
      const ambigB = await repo.createRecord(actor, 'person', {
        first_name: 'Casey',
        last_name: 'SharedTwo',
        primary_email_norm: 'casey.two@buyer.example',
        custom_fields: { secondary_emails: ['shared.ambig@buyer.example'] },
        consent_state: 'granted',
      });
      const ambigEnrollA = await api(orgId, 'POST', '/v1/cadences/enroll', {
        cadence_slug: 'ambig_active_seq',
        mailbox_id: String(mb.id),
        person_id: String(ambigA.id),
        steps: [{ delay_hours: 24, subject: 'Active step', body_text: 'Active' }],
      });
      assert.equal(ambigEnrollA.status, 201, ambigEnrollA.text);
      const ambigEnrollB = await api(orgId, 'POST', '/v1/cadences/enroll', {
        cadence_slug: 'ambig_paused_seq',
        mailbox_id: String(mb.id),
        person_id: String(ambigB.id),
        steps: [{ delay_hours: 24, subject: 'Paused step', body_text: 'Paused' }],
      });
      assert.equal(ambigEnrollB.status, 201, ambigEnrollB.text);
      const ambigPauseB = await api(orgId, 'POST', `/v1/cadences/${ambigEnrollB.json.run.id}/pause`, {
        reason: 'Paused prior to ambiguous reply',
      });
      assert.equal(ambigPauseB.status, 200, ambigPauseB.text);

      const ambigPrepared = prepareMailboxMessage(
        {
          externalMessageId: 'ambig_opt_out_review_1',
          direction: 'inbound',
          fromEmail: 'shared.ambig@buyer.example',
          toEmails: ['cadence@w17b-hold.example'],
          subject: 'Re: Outreach',
          bodyText: 'How do I unsubscribe from your product notifications?',
          bodyAvailable: true,
          bodyOmittedByPrivacyTier: false,
          occurredAt: '2027-01-02T12:00:00Z',
        },
        'full_content',
      );
      assert.equal(ambigPrepared.complianceReviewRequired, true);
      const ambigIngest = await phase2.ingestMailboxMessages(actor, String(mb.id), [ambigPrepared]);
      const ambigProposalId = ambigIngest.inbound.get('ambig_opt_out_review_1')?.complianceReviewProposalId;
      assert.ok(ambigProposalId, 'Expected complianceReviewProposalId for ambiguous opt-out review');

      const ambigPropRow = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT payload_json FROM public.crm_agent_proposals WHERE id = $1`,
        [ambigProposalId],
      );
      const storedAmbigIds = ambigPropRow.rows[0].payload_json.ambiguous_person_ids;
      assert.deepEqual([...storedAmbigIds].sort(), [String(ambigA.id), String(ambigB.id)].sort());

      const confirmAmbig = await api(orgId, 'POST', `/v1/agent-proposals/${ambigProposalId}/decide`, {
        decision: 'approve',
        compliance_resolution: 'confirm_withdrawal',
        note: 'Withdraw all matching contacts',
      });
      assert.equal(confirmAmbig.status, 200, confirmAmbig.text);
      assert.deepEqual(
        [...confirmAmbig.json.withdrawn_person_ids].sort(),
        [String(ambigA.id), String(ambigB.id)].sort(),
      );
      assert.deepEqual(
        [...confirmAmbig.json.stopped_cadence_ids].sort(),
        [String(ambigEnrollA.json.run.id), String(ambigEnrollB.json.run.id)].sort(),
      );
      assert.equal((await repo.getRecord(actor, 'person', String(ambigA.id))).record.consent_state, 'withdrawn');
      assert.equal((await repo.getRecord(actor, 'person', String(ambigB.id))).record.consent_state, 'withdrawn');
      const ambigRunsAfter = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT id, status FROM public.crm_cadence_runs WHERE id = ANY($1::uuid[])`,
        [[ambigEnrollA.json.run.id, ambigEnrollB.json.run.id]],
      );
      assert.equal(ambigRunsAfter.rows.length, 2);
      for (const row of ambigRunsAfter.rows) {
        assert.equal(row.status, 'stopped_consent');
      }

      // 3g. M365 Graph bodyPreview-only on full_content sets bodyAvailable=false, contentStatus='snippet_only',
      //     opens compliance hold in mailboxes.ts, and blocks cadence sends!
      const m365Mb = await phase2.createMailbox(actor, {
        email_address: 'm365-preview@w17b-hold.example',
        provider: 'm365',
        connect_binding_ref: 'connect:m365/preview',
        privacy_tier: 'full_content',
      });
      const m365PreviewAdapter = new Microsoft365GraphAdapter({
        fetch: async (url) => {
          const u = String(url);
          if (u.includes('sentitems')) {
            return jsonResponse({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/sent-p' });
          }
          return jsonResponse({
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/inbox-p',
            value: [
              {
                id: 'm365_preview_only_live',
                conversationId: 'conv_prev_live',
                subject: 'Re: Follow-up',
                bodyPreview: 'Thanks for reaching out, quick note...',
                from: { emailAddress: { address: 'riley.preview@buyer.example' } },
                toRecipients: [{ emailAddress: { address: 'm365-preview@w17b-hold.example' } }],
                receivedDateTime: '2027-01-02T11:00:00Z',
              },
            ],
          });
        },
      });
      const m365Synced = await m365PreviewAdapter.sync({}, { accessToken: 'tok_ms', privacyTier: 'full_content' });
      assert.equal(m365Synced.messages[0].bodyAvailable, false);
      assert.equal(m365Synced.messages[0].contentStatus, 'snippet_only');
      const m365Prepared = m365Synced.messages.map((m) => prepareMailboxMessage(m, 'full_content'));
      await phase2.ingestMailboxMessages(actor, String(m365Mb.id), m365Prepared, m365Synced.nextCursor);

      const previewHoldRows = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT kind, intent, status, payload_json FROM public.crm_agent_proposals WHERE person_id = $1 AND status = 'pending'`,
        [previewContact.id],
      );
      assert.equal(previewHoldRows.rows.length, 1);
      assert.equal(previewHoldRows.rows[0].kind, 'opt_out_compliance');
      assert.equal(previewHoldRows.rows[0].intent, 'metadata_only_reply_requires_review');
      assert.equal(previewHoldRows.rows[0].payload_json.content_status, 'snippet_only');
      assert.equal(previewHoldRows.rows[0].payload_json.body_available, false);

      // Backfill path obeys exact same bodyPreview-only rule
      const bfPage = await fetchM365BackfillPage({
        accessToken: 'tok_ms_bf',
        folder: 'inbox',
        anchorAt: '2027-01-03T00:00:00.000Z',
        sinceAt: '2027-01-01T00:00:00.000Z',
        privacyTier: 'full_content',
        fetchImpl: async () =>
          jsonResponse({
            value: [
              {
                id: 'm365_bf_preview_only',
                isDraft: false,
                subject: 'Re: Backfill',
                bodyPreview: 'Preview only',
                body: { contentType: 'html', content: '   ' },
                from: { emailAddress: { address: 'riley.preview@buyer.example' } },
                toRecipients: [{ emailAddress: { address: 'm365-preview@w17b-hold.example' } }],
                receivedDateTime: '2027-01-02T11:30:00Z',
              },
            ],
          }),
      });
      assert.equal(bfPage.messages[0].bodyAvailable, false);
      assert.equal(bfPage.messages[0].contentStatus, 'snippet_only');

      const previewEnrollBlocked = await api(orgId, 'POST', '/v1/cadences/enroll', {
        cadence_slug: 'preview_hold_seq',
        mailbox_id: String(mb.id),
        person_id: String(previewContact.id),
        steps: [{ delay_hours: 0, subject: 'Should block', body_text: 'Held by snippet_only' }],
      });
      assert.equal(previewEnrollBlocked.status, 409);
      assert.equal(previewEnrollBlocked.json.error.code, 'COMPLIANCE_REVIEW_HOLD');
    }

    // =========================================================================
    // 4. P0-5B: Mixed-currency USD 30,000 + JPY 3,000,000 in GTM dreaming,
    //           threading gaps, and executive digest (with & without FX rates)
    // =========================================================================
    {
      const orgId = await bootstrapOrg('p05b');
      const actor = { orgId, actorId: 'usr_admin', actorKind: 'person', sourceKind: 'api', role: 'admin' };

      const pUsd = await repo.createRecord(actor, 'person', {
        first_name: 'Alice',
        last_name: 'US',
        primary_email_norm: 'alice.us@acme.example',
      });
      const pJpy = await repo.createRecord(actor, 'person', {
        first_name: 'Kenji',
        last_name: 'JP',
        primary_email_norm: 'kenji.jp@tokyo.example',
      });
      await repo.createRecord(actor, 'deal', {
        title: 'US Enterprise Deal',
        pipeline_slug: 'sales',
        stage_slug: 'proposal',
        status: 'open',
        amount_cents: 3_000_000, // USD 30,000.00
        currency: 'USD',
        primary_person_id: String(pUsd.id),
      });
      await repo.createRecord(actor, 'deal', {
        title: 'Tokyo Robotics Deal',
        pipeline_slug: 'sales',
        stage_slug: 'proposal',
        status: 'open',
        amount_cents: 3_000_000, // JPY 3,000,000 (0 minor decimals!)
        currency: 'JPY',
        primary_person_id: String(pJpy.id),
      });

      // Without FX rates: NEVER sums to $60,000; preserves per-currency totals and withholds consolidated total
      const gapsNoFx = await api(orgId, 'GET', '/v1/analytics/threading-gaps');
      assert.equal(gapsNoFx.status, 200, gapsNoFx.text);
      const tgNoFx = gapsNoFx.json.threading_gaps;
      assert.equal(tgNoFx.single_threaded_count, 2);
      assert.equal(tgNoFx.at_risk_pipeline_cents, null, 'Mixed-currency total without FX MUST be withheld (null)');
      assert.equal(tgNoFx.currency, null);
      assert.deepEqual(tgNoFx.totals_by_currency, { JPY: 3_000_000, USD: 3_000_000 });
      assert.deepEqual(tgNoFx.missing_fx_pairs, ['JPY->USD']);

      const dreamNoFx = await api(orgId, 'POST', '/v1/gtm/dream', { apply: false });
      assert.equal(dreamNoFx.status, 200, dreamNoFx.text);
      const dreamText = `${dreamNoFx.json.proposal.highlights.join('\n')}\n${dreamNoFx.json.proposal.content_markdown}`;
      assert.doesNotMatch(dreamText, /\$60,000/, 'GTM dreaming MUST NEVER sum raw USD + JPY minor units into $60,000');
      assert.match(dreamText, /\$30,000/);
      assert.match(dreamText, /¥3,000,000/);

      const digestNoFx = await api(orgId, 'POST', '/v1/reports/executive-digest', { quarter: '2027-Q1' });
      assert.equal(digestNoFx.status, 200, digestNoFx.text);
      const dNoFx = digestNoFx.json.digest;
      assert.equal(dNoFx.gtm_command_center.threading_at_risk_cents, null);
      assert.deepEqual(dNoFx.gtm_command_center.threading_at_risk_by_currency, { JPY: 3_000_000, USD: 3_000_000 });
      assert.ok(dNoFx.gtm_command_center.missing_fx_pairs.includes('JPY->USD'));
      const digestText = `${dNoFx.markdown}\n${dNoFx.recommended_actions.join('\n')}`;
      assert.doesNotMatch(digestText, /\$60,000/, 'Executive digest MUST NEVER report $60,000 at risk');
      assert.match(digestText, /\$30,000/);
      assert.match(digestText, /¥3,000,000/);

      // Insert USD -> JPY = 150 (150_000_000 micros), so JPY 3,000,000 = USD 20,000 (2_000_000 cents) -> total USD 50,000!
      await revenue.upsertFxRate(actor, {
        from_currency: 'USD',
        to_currency: 'JPY',
        rate_micros: 150_000_000,
      });

      const gapsWithFx = await api(
        orgId,
        'GET',
        '/v1/analytics/threading-gaps?min_amount_cents=1000000&currency=USD',
      );
      assert.equal(gapsWithFx.status, 200, gapsWithFx.text);
      const tgFx = gapsWithFx.json.threading_gaps;
      assert.equal(tgFx.single_threaded_count, 2);
      assert.equal(tgFx.currency, 'USD');
      assert.equal(tgFx.at_risk_pipeline_cents, 5_000_000, 'USD 30,000 + JPY 3,000,000 @ 150 JPY/USD = USD 50,000 (5,000,000 cents)');
      assert.deepEqual(tgFx.totals_by_currency, { JPY: 3_000_000, USD: 3_000_000 });
      assert.deepEqual(tgFx.missing_fx_pairs, []);
    }

    // =========================================================================
    // 5. P1-4: Clean-shell .env bootstrap running built worker --once against live PG 18.7
    // =========================================================================
    {
      const orgId = await bootstrapOrg('p14env');
      const cleanDir = mkdtempSync(path.join(tmpdir(), 'crm-w17b-live-env-'));
      try {
        writeFileSync(
          path.join(cleanDir, '.env'),
          [
            `DATABASE_URL=${appUrl}`,
            `ARCHWAY_CRM_WORKER_ORGS=${orgId}`,
            'ARCHWAY_CRM_WORKER_DISCOVER_ORGS=false',
            'CRM_WEBHOOK_MASTER_SECRET=w17b_live_worker_env_secret_32bytes',
          ].join('\n') + '\n',
        );

        const cleanShellEnv = {
          PATH: process.env.PATH ?? '',
          HOME: process.env.HOME ?? tmpdir(),
          NODE_ENV: 'development',
        };
        const run = spawnSync(process.execPath, [WORKER_RUNNER_JS, '--once'], {
          cwd: cleanDir,
          env: cleanShellEnv,
          encoding: 'utf8',
          timeout: 30_000,
        });
        assert.equal(
          run.status,
          0,
          `Built worker runner --once must succeed in clean shell using .env (stdout=${run.stdout}, stderr=${run.stderr})`,
        );
        const lines = run.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        assert.equal(lines[0]?.service, 'archway-crm-worker');
        assert.equal(lines[0]?.discover_orgs, false);
        assert.deepEqual(lines[0]?.orgs, [orgId]);
        const tickLines = lines.filter((line) => line && typeof line.tick === 'object');
        assert.equal(tickLines.length, 1, `Expected worker with ARCHWAY_CRM_WORKER_DISCOVER_ORGS=false to tick only ${orgId}, got ${JSON.stringify(tickLines)}`);
        assert.equal(tickLines[0].tick.orgId, orgId);
        assert.equal(tickLines[0].status, 'ok');
      } finally {
        rmSync(cleanDir, { recursive: true, force: true });
      }
    }
  });
});
