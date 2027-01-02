import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  createCrmPool,
  CrmEnterpriseRepository,
  CrmPhase2Repository,
  CrmRepository,
  CrmV17Repository,
  CrmV21WorkerRepository,
  withOrgReadQuery,
  withOrgTx,
} from '@archwayai/crm-db';
import { buildSignedRecordReplyTo, SandboxMailTransport } from '@archwayai/crm-mail';
import {
  drainQueuedPlaybookRuns,
  runCustomPlaybookRulesForEvent,
  runOrgMailboxSyncSweep,
} from '@archwayai/crm-workers';
import { buildWorkerHeartbeatFromTick, runWorkerTickForOrg } from '../../../packages/workers/dist/runner.js';
import { createCrmApp } from '../dist/app.js';
import { ConnectionsEventEmitter } from '../dist/events.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const APP_PW = 'crm_mail_webhooks_e2e_pw_2026';

function makeAppUrl(adminUrl) {
  const u = new URL(adminUrl);
  u.username = 'crm_app';
  u.password = APP_PW;
  return u.toString();
}

function signSvix(rawBody, secret, id = `msg_${randomUUID()}`) {
  const ts = String(Math.floor(Date.now() / 1000));
  const rawKey = secret.startsWith('whsec_') ? Buffer.from(secret.slice(6), 'base64') : Buffer.from(secret, 'utf8');
  const sig = createHmac('sha256', rawKey).update(`${id}.${ts}.${rawBody}`).digest('base64');
  return {
    'svix-id': id,
    'svix-timestamp': ts,
    'svix-signature': `v1,${sig}`,
  };
}

test(
  'Live PG18 E2E: mailbox limits SQL fix, A/B tracking + RFC 8058 unsubscribe, Resend bounce/complaint webhooks, fail-closed cadence & worker loop',
  async (t) => {
    if (!ADMIN_URL) {
      if (REQUIRE_PG) assert.fail('CRM_TEST_DATABASE_URL must be set when CRM_REQUIRE_PG=1');
      t.skip('CRM_TEST_DATABASE_URL not set; skipping live Postgres 18 mail webhooks E2E');
      return;
    }

    const adminPool = createCrmPool(ADMIN_URL);
    await applyCrmMigrations(adminPool, { appRole: 'crm_app', appPassword: APP_PW });
    await adminPool.end();

    const appPool = createCrmPool(makeAppUrl(ADMIN_URL));
    t.after(() => appPool.end());
    assert.equal((await assertNonPrivilegedRuntimeRole(appPool)).role, 'crm_app');

    const orgId = `org_mw_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const resendSecret = 'whsec_' + Buffer.from('resend_webhook_e2e_secret_32byte').toString('base64');
    const sentMailPayloads = [];
    const events = new ConnectionsEventEmitter();
    const { app } = createCrmApp({
      repo: new CrmRepository(appPool),
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@crm.archway.local',
      replyToDomain: 'inbound.archway.local',
      replySigningSecret: 'mw_reply_secret_2026_32_bytes_ok!',
      webhookMasterSecret: 'mw_track_secret_2026_32_bytes_ok!',
      resendWebhookSecret: resendSecret,
      publicBaseUrl: 'https://api.crm.archwayai.com',
      mailboxAdapters: {
        imap_smtp: {
          provider: 'imap_smtp',
          sync: async () => ({ messages: [], nextCursor: {} }),
          send: async (msg) => {
            sentMailPayloads.push(msg);
            return { provider: 'imap_smtp', externalMessageId: `smtp_live_${sentMailPayloads.length}`, threadId: null };
          },
        },
      },
      events,
      auth: { standaloneToken: 'mw_token', defaultOrgId: orgId },
    });

    const api = async (method, path, body, extraHeaders = {}) => {
      const res = await app.request(path, {
        method,
        headers: {
          authorization: 'Bearer mw_token',
          'x-archway-org-id': orgId,
          'x-archway-actor-id': 'alice',
          'x-archway-role': 'admin',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...extraHeaders,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        // HTML or binary response
      }
      return { status: res.status, headers: res.headers, text, json };
    };

    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'),
    );
    assert.equal((await api('PUT', '/v1/config', { pack, dryRun: false })).status, 200);

    // 1. PATCH /v1/mailboxes/:id/limits succeeds without Postgres 42703 account_email crash
    const mbRes = await api('POST', '/v1/mailboxes', {
      email_address: 'sender@archway.example',
      provider: 'imap_smtp',
      connect_binding_ref: 'connect:imap/sender',
      privacy_tier: 'full_content',
      daily_send_cap: 150,
    });
    assert.equal(mbRes.status, 201);
    const mailboxId = mbRes.json.mailbox.id;

    const limitsRes = await api('PATCH', `/v1/mailboxes/${mailboxId}/limits`, {
      daily_send_limit: 250,
      hourly_send_limit: 45,
      tracking_opens_enabled: true,
      tracking_clicks_enabled: true,
    });
    assert.equal(limitsRes.status, 200, `Expected 200 updating mailbox limits: ${limitsRes.text}`);
    assert.equal(limitsRes.json.mailbox.account_email, 'sender@archway.example');
    assert.equal(limitsRes.json.mailbox.email_address, 'sender@archway.example');
    assert.equal(limitsRes.json.mailbox.daily_send_limit, 250);
    assert.equal(limitsRes.json.mailbox.hourly_send_limit, 45);
    assert.equal(limitsRes.json.mailbox.tracking_opens_enabled, true);
    assert.equal(limitsRes.json.mailbox.tracking_clicks_enabled, true);

    // 2. Fail-closed cadence send when Gmail mailbox has no OAuth token
    const brokenGmailRes = await api('POST', '/v1/mailboxes', {
      email_address: 'no-token@archway.example',
      provider: 'gmail',
      connect_binding_ref: 'connect:google/missing-token',
      privacy_tier: 'full_content',
    });
    assert.equal(brokenGmailRes.status, 201);
    const noTokPerson = await api('POST', '/v1/objects/person/records', {
      first_name: 'Unconfigured',
      email: 'notok-buyer@acme.example',
    });
    assert.equal(noTokPerson.status, 201);
    const noTokRun = await api('POST', '/v1/cadences/enroll', {
      cadence_slug: 'fail_closed_check',
      mailbox_id: brokenGmailRes.json.mailbox.id,
      person_id: noTokPerson.json.record.id,
      steps: [{ delay_hours: 0, subject: 'Should never fake send', body_text: 'No silent fake send' }],
    });
    assert.equal(noTokRun.status, 201);
    const noTokAdv = await api('POST', `/v1/cadences/${noTokRun.json.run.id}/advance`, {});
    assert.equal(noTokAdv.status, 200);
    assert.equal(noTokAdv.json.outcome, 'paused_mailbox_error');
    const noTokRows = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT
         (SELECT status FROM public.crm_cadence_runs WHERE id = $1) AS run_status,
         (SELECT count(*)::int FROM public.crm_cadence_dispatch_claims WHERE run_id = $1) AS claim_count,
         (SELECT count(*)::int FROM public.crm_mailbox_sync_events WHERE mailbox_id = $2) AS sync_count`,
      [noTokRun.json.run.id, brokenGmailRes.json.mailbox.id],
    );
    assert.deepEqual(noTokRows.rows[0], { run_status: 'paused', claim_count: 0, sync_count: 0 });

    // 3. A/B Sequence + Open/Click Tracking + RFC 8058 One-Click Unsubscribe E2E
    const seqRes = await api('POST', '/v1/sequence-templates', {
      slug: 'ab_growth_test',
      name: 'AB Growth Test',
      ab_enabled: true,
      steps: [
        {
          delay_days: 0,
          subject: 'Variant A intro for {{first_name}}',
          body_template: 'Read https://archwayai.com/case-study today.',
          subject_b: 'Variant B intro for {{first_name}}',
          body_template_b: 'Read https://archwayai.com/case-study-b today.',
        },
        {
          delay_days: 3,
          subject: 'Follow-up step 2',
          body_template: 'Checking back in.',
        },
      ],
    });
    assert.equal(seqRes.status, 201, `Expected 201 creating AB template: ${seqRes.text}`);
    assert.equal(seqRes.json.template.ab_enabled, true);

    const buyerRes = await api('POST', '/v1/objects/person/records', {
      first_name: 'Jordan',
      email: 'jordan@buyer.example',
      consent_state: 'granted',
    });
    assert.equal(buyerRes.status, 201);
    const buyerId = buyerRes.json.record.id;

    const previewRes = await api('POST', '/v1/cadences/preview-batch', {
      sequence_slug: 'ab_growth_test',
      person_ids: [buyerId],
    });
    assert.equal(previewRes.status, 200, `Expected 200 previewing AB sequence: ${previewRes.text}`);

    const enrollRes = await api('POST', '/v1/cadences/enroll', {
      sequence_slug: 'ab_growth_test',
      template_id: previewRes.json.template_id,
      template_revision: previewRes.json.template_revision,
      mailbox_id: mailboxId,
      person_id: buyerId,
    });
    assert.equal(enrollRes.status, 201, `Expected 201 enrolling AB sequence: ${enrollRes.text}`);
    const runId = enrollRes.json.run.id;
    const assignedVariant = enrollRes.json.run.variant_key;
    assert.ok(assignedVariant === 'A' || assignedVariant === 'B');

    const advRes = await api('POST', `/v1/cadences/${runId}/advance`, {});
    assert.equal(advRes.status, 200);
    assert.equal(advRes.json.outcome, 'sent');
    assert.equal(sentMailPayloads.length, 1);

    const sentMsg = sentMailPayloads[0];
    assert.equal(
      sentMsg.subject,
      assignedVariant === 'B' ? 'Variant B intro for Jordan' : 'Variant A intro for Jordan',
    );
    assert.equal(sentMsg.headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');

    // Trigger public open pixel and click redirect (no Bearer token required)
    const openMatch = /\/v1\/public\/track\/open\/([^"&]+)/.exec(sentMsg.html);
    const clickMatch = /\/v1\/public\/track\/click\/([^"&]+)/.exec(sentMsg.html);
    const unsubMatch = /\/v1\/public\/unsubscribe\/([^>]+)/.exec(sentMsg.headers['List-Unsubscribe']);
    assert.ok(openMatch && clickMatch && unsubMatch);

    const openRes = await app.request(`/v1/public/track/open/${openMatch[1]}`);
    assert.equal(openRes.status, 200);
    assert.equal(openRes.headers.get('content-type'), 'image/gif');

    const clickRes = await app.request(`/v1/public/track/click/${clickMatch[1]}`);
    assert.equal(clickRes.status, 302);
    assert.equal(
      clickRes.headers.get('location'),
      assignedVariant === 'B' ? 'https://archwayai.com/case-study-b' : 'https://archwayai.com/case-study',
    );

    // Invalid unsubscribe token fails closed (400) on both GET and POST
    const badUnsubGet = await app.request('/v1/public/unsubscribe/invalid.token', { method: 'GET' });
    assert.equal(badUnsubGet.status, 400);
    const badUnsub = await app.request('/v1/public/unsubscribe/invalid.token', { method: 'POST' });
    assert.equal(badUnsub.status, 400);

    // RFC 8058 safety: GET renders confirmation HTML with POST form and performs ZERO DB mutations
    const getUnsubHtml = await app.request(`/v1/public/unsubscribe/${unsubMatch[1]}`, {
      headers: { accept: 'text/html' },
    });
    assert.equal(getUnsubHtml.status, 200);
    const getHtmlBody = await getUnsubHtml.text();
    assert.match(getHtmlBody, /<form[^>]+method="POST"[^>]+action="\/v1\/public\/unsubscribe\//i);
    assert.match(getHtmlBody, /Confirm Unsubscribe/i);

    const personAfterGet = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT p.consent_state, r.status AS cadence_status,
              (SELECT count(*)::int FROM public.crm_email_suppressions WHERE email_norm = 'jordan@buyer.example' AND status = 'suppressed') AS sup_n,
              (SELECT count(*)::int FROM public.crm_email_tracking_events WHERE event_type = 'unsubscribe' AND recipient_email = 'jordan@buyer.example') AS unsub_ev_n
       FROM public.crm_people p
       JOIN public.crm_cadence_runs r ON r.person_id = p.id
       WHERE p.id = $1 AND r.id = $2`,
      [buyerId, runId],
    );
    assert.equal(personAfterGet.rows[0].consent_state, 'granted', 'GET unsubscribe MUST NOT withdraw consent');
    assert.equal(personAfterGet.rows[0].cadence_status, 'active', 'GET unsubscribe MUST NOT stop active cadences');
    assert.equal(personAfterGet.rows[0].sup_n, 0, 'GET unsubscribe MUST NOT write suppressions');
    assert.equal(personAfterGet.rows[0].unsub_ev_n, 0, 'GET unsubscribe MUST NOT log unsubscribe tracking event');

    // Valid RFC 8058 POST one-click unsubscribe opts contact out and stops active cadence
    const postUnsub = await app.request(`/v1/public/unsubscribe/${unsubMatch[1]}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
    });
    assert.equal(postUnsub.status, 200);
    const postUnsubJson = await postUnsub.json();
    assert.equal(postUnsubJson.ok, true);
    assert.equal(postUnsubJson.unsubscribed, true);
    assert.deepEqual(postUnsubJson.stopped_cadence_ids, [runId]);

    // Repeat POST (including browser HTML form submit) stays idempotent and returns confirmation HTML
    const postUnsubHtml = await app.request(`/v1/public/unsubscribe/${unsubMatch[1]}`, {
      method: 'POST',
      headers: { accept: 'text/html' },
    });
    assert.equal(postUnsubHtml.status, 200);
    assert.match(await postUnsubHtml.text(), /You have been unsubscribed/);

    const personAfterUnsub = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT p.consent_state, p.custom_fields, r.status AS cadence_status
       FROM public.crm_people p
       JOIN public.crm_cadence_runs r ON r.person_id = p.id
       WHERE p.id = $1 AND r.id = $2`,
      [buyerId, runId],
    );
    assert.equal(personAfterUnsub.rows[0].consent_state, 'withdrawn');
    assert.equal(personAfterUnsub.rows[0].custom_fields.marketing_opt_out, true);
    assert.equal(personAfterUnsub.rows[0].cadence_status, 'stopped_consent');

    const statsRes = await api('GET', '/v1/email-tracking/stats?template_slug=ab_growth_test');
    assert.equal(statsRes.status, 200);
    assert.equal(statsRes.json.stats.length, 1);
    assert.equal(statsRes.json.stats[0].variant_key, assignedVariant);
    assert.equal(statsRes.json.stats[0].sent, 1);
    assert.equal(statsRes.json.stats[0].opens, 1);
    assert.equal(statsRes.json.stats[0].clicks, 1);
    assert.equal(statsRes.json.stats[0].unsubscribes, 1);

    // 4. Resend Bounce & Complaint Webhooks (/v1/mail/webhooks/resend)
    const bouncedPerson = await api('POST', '/v1/objects/person/records', {
      first_name: 'Bounce',
      email: 'bounce-user@acme.example',
    });
    const complainedPerson = await api('POST', '/v1/objects/person/records', {
      first_name: 'Spam',
      email: 'spam-user@acme.example',
    });
    const bouncedRun = await api('POST', '/v1/cadences/enroll', {
      cadence_slug: 'bounce_test_seq',
      mailbox_id: mailboxId,
      person_id: bouncedPerson.json.record.id,
      steps: [{ delay_hours: 24, subject: 'Hi', body_text: 'Body' }],
    });
    const complainedRun = await api('POST', '/v1/cadences/enroll', {
      cadence_slug: 'complaint_test_seq',
      mailbox_id: mailboxId,
      person_id: complainedPerson.json.record.id,
      steps: [{ delay_hours: 24, subject: 'Hi', body_text: 'Body' }],
    });

    // Reject missing/invalid Svix signature with 401
    const unauthWebhook = await app.request('/v1/mail/webhooks/resend', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'email.bounced', data: { to: ['bounce-user@acme.example'] } }),
    });
    assert.equal(unauthWebhook.status, 401);

    // Reject unsigned x-archway-org-id header when signed Svix payload lacks org_id tag and signed reply-to (422 MISSING_ORG_ID)
    const unsignedHeaderBody = JSON.stringify({
      type: 'email.bounced',
      data: {
        email_id: 're_email_no_org_1',
        to: ['bounce-user@acme.example'],
      },
    });
    const unsignedHeaderRes = await app.request('/v1/mail/webhooks/resend', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgId,
        ...signSvix(unsignedHeaderBody, resendSecret),
      },
      body: unsignedHeaderBody,
    });
    assert.equal(unsignedHeaderRes.status, 422);
    const unsignedHeaderJson = await unsignedHeaderRes.json();
    assert.equal(unsignedHeaderJson.error.code, 'MISSING_ORG_ID');

    // Reject tampered reply+ address in data.reply_to with 422 MISSING_ORG_ID
    const tamperedReplyBody = JSON.stringify({
      type: 'email.bounced',
      data: {
        email_id: 're_email_tampered_reply_1',
        to: ['bounce-user@acme.example'],
        reply_to: [`reply+${orgId}.q.aaaaaaaabbbbbbbbcccccccccc.2222222222222@inbound.archway.local`],
      },
    });
    const tamperedReplyRes = await app.request('/v1/mail/webhooks/resend', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...signSvix(tamperedReplyBody, resendSecret) },
      body: tamperedReplyBody,
    });
    assert.equal(tamperedReplyRes.status, 422);
    assert.equal((await tamperedReplyRes.json()).error.code, 'MISSING_ORG_ID');

    // Verify zero mutation happened to bounce-user from the rejected webhooks
    const beforeValidBounce = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT consent_state FROM public.crm_people WHERE id = $1`,
      [bouncedPerson.json.record.id],
    );
    assert.notEqual(beforeValidBounce.rows[0].consent_state, 'withdrawn');

    // Valid Svix email.bounced webhook suppresses person, pauses active cadence & logs bounce event
    const bounceBody = JSON.stringify({
      type: 'email.bounced',
      data: {
        email_id: 're_email_bounce_1',
        to: ['bounce-user@acme.example'],
        bounce: { type: 'Permanent', message: '550 5.1.1 User unknown' },
        tags: [
          { name: 'org_id', value: orgId },
          { name: 'template_slug', value: 'bounce_test_seq' },
        ],
      },
    });
    const bounceRes = await app.request('/v1/mail/webhooks/resend', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...signSvix(bounceBody, resendSecret) },
      body: bounceBody,
    });
    assert.equal(bounceRes.status, 200);
    const bounceJson = await bounceRes.json();
    assert.equal(bounceJson.handled, true);
    assert.equal(bounceJson.deduplicated, false);
    assert.deepEqual(bounceJson.paused_cadence_ids, [bouncedRun.json.run.id]);

    // Svix retry of the same email.bounced event is deduplicated (no double-counted bounce tracking or audit row)
    const bounceRetryRes = await app.request('/v1/mail/webhooks/resend', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...signSvix(bounceBody, resendSecret) },
      body: bounceBody,
    });
    assert.equal(bounceRetryRes.status, 200);
    assert.equal((await bounceRetryRes.json()).deduplicated, true);

    const bounceCounts = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT
         (SELECT count(*)::int FROM public.crm_email_tracking_events WHERE org_id = $1 AND message_ref = 're_email_bounce_1' AND event_type = 'bounce') AS track_n,
         (SELECT count(*)::int FROM public.crm_audit_events WHERE org_id = $1 AND record_id = $2 AND action = 'person.email_bounced') AS audit_n`,
      [orgId, bouncedPerson.json.record.id],
    );
    assert.deepEqual(bounceCounts.rows[0], { track_n: 1, audit_n: 1 });

    // Multi-recipient bounce for a second recipient on the same email_id records its own tracking + audit row, then deduplicates on retry
    const secondBouncedPerson = await api('POST', '/v1/objects/person/records', {
      first_name: 'BounceTwo',
      email: 'bounce-user-2@acme.example',
    });
    assert.equal(secondBouncedPerson.status, 201);
    const secondBounceBody = JSON.stringify({
      type: 'email.bounced',
      data: {
        email_id: 're_email_bounce_1',
        to: ['bounce-user-2@acme.example'],
        bounce: { type: 'Permanent', message: '550 5.1.1 Mailbox unavailable' },
        tags: [
          { name: 'org_id', value: orgId },
          { name: 'template_slug', value: 'bounce_test_seq' },
        ],
      },
    });
    const secondBounceRes = await app.request('/v1/mail/webhooks/resend', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...signSvix(secondBounceBody, resendSecret) },
      body: secondBounceBody,
    });
    assert.equal(secondBounceRes.status, 200);
    assert.equal((await secondBounceRes.json()).deduplicated, false);

    const secondBounceRetryRes = await app.request('/v1/mail/webhooks/resend', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...signSvix(secondBounceBody, resendSecret) },
      body: secondBounceBody,
    });
    assert.equal(secondBounceRetryRes.status, 200);
    assert.equal((await secondBounceRetryRes.json()).deduplicated, true);

    const multiBounceCounts = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT
         (SELECT count(*)::int FROM public.crm_email_tracking_events WHERE org_id = $1 AND message_ref = 're_email_bounce_1' AND event_type = 'bounce') AS total_track_n,
         (SELECT count(*)::int FROM public.crm_email_tracking_events WHERE org_id = $1 AND message_ref = 're_email_bounce_1' AND event_type = 'bounce' AND recipient_email = 'bounce-user-2@acme.example') AS second_track_n,
         (SELECT count(*)::int FROM public.crm_audit_events WHERE org_id = $1 AND record_id = $2 AND action = 'person.email_bounced') AS first_audit_n,
         (SELECT count(*)::int FROM public.crm_audit_events WHERE org_id = $1 AND record_id = $3 AND action = 'person.email_bounced') AS second_audit_n`,
      [orgId, bouncedPerson.json.record.id, secondBouncedPerson.json.record.id],
    );
    assert.deepEqual(multiBounceCounts.rows[0], {
      total_track_n: 2,
      second_track_n: 1,
      first_audit_n: 1,
      second_audit_n: 1,
    });

    // Valid Svix email.bounced resolving org_id strictly from HMAC-verified signed reply_to when tags omit org_id
    const replySignedPerson = await api('POST', '/v1/objects/person/records', {
      first_name: 'SignedReply',
      email: 'signed-reply-bounce@acme.example',
    });
    assert.equal(replySignedPerson.status, 201);
    const signedReplyTo = buildSignedRecordReplyTo(
      orgId,
      'person',
      replySignedPerson.json.record.id,
      'inbound.archway.local',
      'mw_reply_secret_2026_32_bytes_ok!',
    );
    const replyBounceBody = JSON.stringify({
      type: 'email.bounced',
      data: {
        email_id: 're_email_reply_bounce_1',
        to: ['signed-reply-bounce@acme.example'],
        headers: [{ name: 'Reply-To', value: `Archway CRM <${signedReplyTo}>` }],
      },
    });
    const replyBounceRes = await app.request('/v1/mail/webhooks/resend', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...signSvix(replyBounceBody, resendSecret) },
      body: replyBounceBody,
    });
    assert.equal(replyBounceRes.status, 200);
    const replyBounceJson = await replyBounceRes.json();
    assert.equal(replyBounceJson.org_id, orgId);
    assert.deepEqual(replyBounceJson.affected_person_ids, [replySignedPerson.json.record.id]);

    const bouncedDb = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT p.consent_state, p.custom_fields, r.status AS cadence_status
       FROM public.crm_people p
       JOIN public.crm_cadence_runs r ON r.person_id = p.id
       WHERE p.id = $1 AND r.id = $2`,
      [bouncedPerson.json.record.id, bouncedRun.json.run.id],
    );
    assert.equal(bouncedDb.rows[0].consent_state, 'withdrawn');
    assert.equal(bouncedDb.rows[0].custom_fields.email_bounced, true);
    assert.equal(bouncedDb.rows[0].custom_fields.email_suppressed, true);
    assert.equal(bouncedDb.rows[0].cadence_status, 'paused');

    // Valid Svix email.complained webhook stops cadence and records complaint, deduplicated on retry
    const complaintBody = JSON.stringify({
      type: 'email.complained',
      data: {
        email_id: 're_email_complaint_1',
        to: ['spam-user@acme.example'],
        tags: { org_id: orgId, template_slug: 'complaint_test_seq' },
      },
    });
    const complaintRes = await app.request('/v1/mail/webhooks/resend', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...signSvix(complaintBody, resendSecret) },
      body: complaintBody,
    });
    assert.equal(complaintRes.status, 200);
    const complaintRetryRes = await app.request('/v1/mail/webhooks/resend', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...signSvix(complaintBody, resendSecret) },
      body: complaintBody,
    });
    assert.equal(complaintRetryRes.status, 200);
    assert.equal((await complaintRetryRes.json()).deduplicated, true);
    const complaintCounts = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT count(*)::int AS track_n FROM public.crm_email_tracking_events
       WHERE org_id = $1 AND message_ref = 're_email_complaint_1' AND event_type = 'unsubscribe'`,
      [orgId],
    );
    assert.equal(complaintCounts.rows[0].track_n, 1);
    const complaintDb = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT p.consent_state, p.custom_fields, r.status AS cadence_status
       FROM public.crm_people p
       JOIN public.crm_cadence_runs r ON r.person_id = p.id
       WHERE p.id = $1 AND r.id = $2`,
      [complainedPerson.json.record.id, complainedRun.json.run.id],
    );
    assert.equal(complaintDb.rows[0].consent_state, 'withdrawn');
    assert.equal(complaintDb.rows[0].custom_fields.email_complained, true);
    assert.equal(complaintDb.rows[0].custom_fields.marketing_opt_out, true);
    assert.equal(complaintDb.rows[0].cadence_status, 'stopped_consent');

    // Ignored event type returns 200 ignored:true
    const deliveredBody = JSON.stringify({ type: 'email.delivered', data: { email_id: 're_ok' } });
    const deliveredRes = await app.request('/v1/mail/webhooks/resend', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...signSvix(deliveredBody, resendSecret) },
      body: deliveredBody,
    });
    assert.equal(deliveredRes.status, 200);
    assert.equal((await deliveredRes.json()).ignored, true);

    // 5. Worker loop reliability on live PG18: custom playbook rules, queued playbook drain & degraded heartbeat
    const repo = new CrmRepository(appPool);
    const phase2 = new CrmPhase2Repository(appPool, repo);
    const v17 = new CrmV17Repository(appPool);
    const heartbeats = new CrmV21WorkerRepository(appPool);
    const sysActor = { orgId, actorId: 'worker_e2e', actorKind: 'flow', sourceKind: 'flow', role: 'admin' };

    await v17.upsertPlaybookRule(sysActor, {
      slug: 'worker_custom_task_rule',
      name: 'Worker Custom Rule',
      trigger_event: 'crm_deal_rotting',
      object_slug: 'deal',
      enabled: true,
      filter_json: null,
      actions_json: [{ type: 'create_task', title: '[CustomRule] Follow up rotting deal', priority: 'high' }],
    });

    const workerDeps = { pool: appPool, repo, phase2 };
    const ruleOut = await runCustomPlaybookRulesForEvent(workerDeps, {
      event_id: `evt_custom_${randomUUID()}`,
      org_id: orgId,
      event_name: 'crm_deal_rotting',
      occurred_at: new Date().toISOString(),
      properties: {},
    });
    assert.deepEqual(ruleOut.matchedRules, ['worker_custom_task_rule']);
    assert.equal(ruleOut.executedActions.length, 1);

    // Insert a queued playbook run and drain it via drainQueuedPlaybookRuns
    const queuedRunId = await withOrgTx(appPool, orgId, async (client) => {
      const ins = await client.query(
        `INSERT INTO public.crm_playbook_runs
           (org_id, playbook_slug, trigger_event_id, trigger_event_name, status, resume_from_step)
         VALUES ($1, 'worker_custom_task_rule', $2, 'crm_deal_rotting', 'queued', 0)
         RETURNING id`,
        [orgId, `evt_queued_${randomUUID()}`],
      );
      return ins.rows[0].id;
    });
    const drained = await drainQueuedPlaybookRuns(workerDeps, orgId);
    assert.equal(drained.claimed, 1);
    assert.equal(drained.completed, 1);
    const drainedRow = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT status, actions_executed_json FROM public.crm_playbook_runs WHERE id = $1`,
      [queuedRunId],
    );
    assert.equal(drainedRow.rows[0].status, 'completed');

    // Payload-dependent custom rules (queue_proposal, add_memory, enroll_cadence) must mark payloadless queued runs 'skipped' with explicit reason
    await v17.upsertPlaybookRule(sysActor, {
      slug: 'worker_payload_dependent_rule',
      name: 'Payload Dependent Rule',
      trigger_event: 'crm_deal_rotting',
      object_slug: 'deal',
      enabled: true,
      filter_json: null,
      actions_json: [
        {
          type: 'queue_proposal',
          kind: 'stage_move',
          risk: 'standard',
          headline: 'Advance deal',
          rationale: 'Needs deal_id context',
          payload: {},
        },
        {
          type: 'add_memory',
          category: 'objection',
          summary: 'Needs deal_id context',
          confidence_bps: 8500,
        },
        {
          type: 'enroll_cadence',
          cadence_slug: 'follow_up_seq',
        },
      ],
    });
    const skippedRunId = await withOrgTx(appPool, orgId, async (client) => {
      const ins = await client.query(
        `INSERT INTO public.crm_playbook_runs
           (org_id, playbook_slug, trigger_event_id, trigger_event_name, status, resume_from_step)
         VALUES ($1, 'worker_payload_dependent_rule', $2, 'crm_deal_rotting', 'queued', 0)
         RETURNING id`,
        [orgId, `evt_queued_payloadless_${randomUUID()}`],
      );
      return ins.rows[0].id;
    });
    const drainedPayloadless = await drainQueuedPlaybookRuns(workerDeps, orgId);
    assert.equal(drainedPayloadless.claimed, 1);
    assert.equal(drainedPayloadless.completed, 0);
    assert.equal(drainedPayloadless.skipped, 1);
    const skippedRow = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT status, actions_executed_json, error_message FROM public.crm_playbook_runs WHERE id = $1`,
      [skippedRunId],
    );
    assert.equal(skippedRow.rows[0].status, 'skipped');
    assert.match(String(skippedRow.rows[0].error_message ?? ''), /no stored trigger payload/i);
    assert.deepEqual(skippedRow.rows[0].actions_executed_json, [
      'step_0:queue_proposal:skipped_missing_trigger_payload',
      'step_1:add_memory:skipped_missing_trigger_payload',
      'step_2:enroll_cadence:skipped_missing_trigger_payload',
    ]);

    // Verify enroll_cadence rule handler excludes capture-only BCC mailboxes
    const bccOnlyOrg = `org_bcc_only_${randomUUID().slice(0, 8)}`;
    const bccActor = { orgId: bccOnlyOrg, actorId: 'worker_bcc', actorKind: 'flow', sourceKind: 'flow', role: 'admin' };
    await phase2.createMailbox(bccActor, {
      email_address: 'capture@bcc-only.example',
      provider: 'bcc',
      privacy_tier: 'metadata_only',
    });
    const bccPerson = await repo.createRecord(bccActor, 'person', {
      first_name: 'Bcc',
      last_name: 'Target',
      primary_email_norm: 'target@bcc-only.example',
      consent_state: 'granted',
    });
    await v17.upsertPlaybookRule(bccActor, {
      slug: 'bcc_enroll_guard_rule',
      name: 'BCC Guard Rule',
      trigger_event: 'crm_deal_rotting',
      object_slug: 'deal',
      enabled: true,
      filter_json: null,
      actions_json: [{ type: 'enroll_cadence', cadence_slug: 'bcc_guard_seq' }],
    });
    await runCustomPlaybookRulesForEvent(workerDeps, {
      event_id: `evt_bcc_${randomUUID()}`,
      org_id: bccOnlyOrg,
      event_name: 'crm_deal_rotting',
      occurred_at: new Date().toISOString(),
      properties: { person_id: bccPerson.id, title: 'BCC Test' },
    });
    const bccRuns = await withOrgReadQuery(
      appPool,
      bccOnlyOrg,
      `SELECT id FROM public.crm_cadence_runs WHERE person_id = $1`,
      [bccPerson.id],
    );
    assert.equal(bccRuns.rows.length, 0, 'enroll_cadence must never enroll using a bcc capture-only mailbox');

    // Worker tick records degraded heartbeat when a mailbox fails during background sweep
    const sweepErrSummary = await runWorkerTickForOrg(
      {
        ...workerDeps,
        resolveConnectToken: async () => 'tok_broken_gmail',
        adapters: {
          gmail: {
            provider: 'gmail',
            sync: async () => {
              throw new Error('Gmail quota exceeded 429');
            },
            send: async () => {
              throw new Error('unused');
            },
          },
        },
      },
      new CrmEnterpriseRepository(appPool),
      orgId,
      'mw_track_secret_2026_32_bytes_ok!',
    );
    assert.ok(sweepErrSummary.errors.some((e) => e.includes('Gmail quota exceeded 429')));
    const hb = buildWorkerHeartbeatFromTick(sweepErrSummary, { workerVersion: '2.5.0', shadowMode: false });
    await heartbeats.recordHeartbeat(orgId, hb);
    const storedHb = await heartbeats.getHeartbeat(sysActor);
    assert.equal(storedHb?.status, 'degraded');
    assert.match(String(storedHb?.last_error ?? ''), /Gmail quota exceeded 429/);

    // Verify runOrgMailboxSyncSweep isolates Gmail error while still polling healthy mailbox
    const sweepOut = await runOrgMailboxSyncSweep(
      {
        ...workerDeps,
        resolveConnectToken: async () => 'tok_broken_gmail',
        adapters: {
          gmail: {
            provider: 'gmail',
            sync: async () => {
              throw new Error('Gmail 503 temporary error');
            },
            send: async () => {
              throw new Error('unused');
            },
          },
          imap_smtp: {
            provider: 'imap_smtp',
            sync: async () => ({ messages: [], nextCursor: { ok: true } }),
            send: async () => {
              throw new Error('unused');
            },
          },
        },
      },
      orgId,
    );
    assert.equal(sweepOut.mailboxesPolled, 2);
    assert.equal(sweepOut.errors.length, 1);
    assert.match(sweepOut.errors[0].error, /Gmail 503 temporary error/);
  },
);
