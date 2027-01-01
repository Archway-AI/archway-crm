import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  createCrmPool,
  CrmPhase2Repository,
  CrmRepository,
  withOrgReadQuery,
} from '@archwayai/crm-db';
import {
  assessMailboxSyncHealth,
  Microsoft365GraphAdapter,
  SandboxMailTransport,
} from '@archwayai/crm-mail';
import { advanceRepCadenceStep, enrollRepCadence } from '@archwayai/crm-workers';
import { createCrmApp } from '../dist/app.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe(
  'R2 P0-1 & P0-8 Live PG18: Fail-closed personal mailbox send/sync and M365 continuation cursor cadence guard',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const scratch = `crm_r2_mail_${process.pid}_${Date.now()}`;
    const appPassword = `crm_r2_mail_pw_${randomUUID()}`;
    const orgId = `org_r2_mail_${randomUUID().slice(0, 8)}`;
    const token = 'r2_mail_test_token';

    let serverPool;
    let adminPool;
    let appPool;
    let repo;
    let phase2;

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      serverPool = createCrmPool(ADMIN_URL);
      await serverPool.query(`CREATE DATABASE ${scratch}`);

      const url = new URL(ADMIN_URL);
      url.pathname = `/${scratch}`;
      adminPool = createCrmPool(url.toString());
      await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });

      url.username = scratch;
      url.password = appPassword;
      appPool = createCrmPool(url.toString());
      const roleInfo = await assertNonPrivilegedRuntimeRole(appPool);
      assert.equal(roleInfo.role, scratch);

      repo = new CrmRepository(appPool);
      phase2 = new CrmPhase2Repository(appPool, repo);

      const pack = JSON.parse(
        readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
      );
      await repo.applyConfigPack(
        { orgId, actorId: 'founder', actorKind: 'person', sourceKind: 'api', role: 'admin' },
        pack,
        { dryRun: false },
      );
    });

    after(async () => {
      await appPool?.end();
      await adminPool?.end();
      if (serverPool) {
        await serverPool.query(`DROP DATABASE IF EXISTS ${scratch}`);
        await serverPool.query(`DROP ROLE IF EXISTS ${scratch}`);
        await serverPool.end();
      }
    });

    const makeApiCaller = (app) => async (method, path, body, extraHeaders = {}) => {
      const headers = {
        authorization: `Bearer ${token}`,
        'x-archway-org-id': orgId,
        'x-archway-actor-id': 'founder',
        'x-archway-role': 'admin',
        ...extraHeaders,
      };
      if (body !== undefined) headers['content-type'] = 'application/json';
      const res = await app.request(path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, json: await res.json() };
    };

    it('P0-1: disconnected Gmail/M365/IMAP send fails closed with 503 MAILBOX_CREDENTIALS_UNAVAILABLE, 0 provider calls, 0 sync events, 0 quota increments, and sync persists degraded health', async () => {
      let providerCalls = 0;
      const { app } = createCrmApp({
        repo,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@crm.archway.local',
        replyToDomain: 'inbound.archway.local',
        replySigningSecret: 'r2_mail_reply_secret_32_bytes_ok!',
        portalSigningSecret: 'r2_mail_portal_secret_32_bytes_ok!',
        oauthFetch: async (url) => {
          providerCalls += 1;
          const u = String(url);
          if (u.includes('/users/me/messages/send')) {
            return new Response(JSON.stringify({ id: 'gm_provider_real_1', threadId: 'thr_real_1' }), {
              status: 200,
            });
          }
          return new Response('unexpected provider call', { status: 500 });
        },
        auth: { standaloneToken: token, defaultOrgId: orgId },
      });
      const api = makeApiCaller(app);

      // Provision a prospect and three disconnected mailboxes (Gmail, M365, IMAP/SMTP)
      const personRes = await api('POST', '/v1/objects/person/records', {
        first_name: 'Maya',
        last_name: 'Chen',
        primary_email_norm: 'maya@northstar.example',
      });
      assert.equal(personRes.status, 201);

      const gmailMb = (
        await api('POST', '/v1/mailboxes', {
          email_address: 'founder.gmail@archway.example',
          provider: 'gmail',
          connect_binding_ref: 'connect:google-workspace/disconnected-rep',
          privacy_tier: 'full_content',
          daily_send_cap: 100,
        })
      ).json.mailbox;

      const m365Mb = (
        await api('POST', '/v1/mailboxes', {
          email_address: 'founder.m365@archway.example',
          provider: 'm365',
          connect_binding_ref: 'connect:m365/disconnected-rep',
          privacy_tier: 'full_content',
          daily_send_cap: 100,
        })
      ).json.mailbox;

      const imapMb = (
        await api('POST', '/v1/mailboxes', {
          email_address: 'founder.imap@archway.example',
          provider: 'imap_smtp',
          connect_binding_ref: 'vault:imap_smtp/disconnected',
          privacy_tier: 'full_content',
          daily_send_cap: 100,
        })
      ).json.mailbox;

      // 1. Disconnected Gmail send -> 503 MAILBOX_CREDENTIALS_UNAVAILABLE, 0 provider calls, 0 DB rows, 0 quota
      const gmailSend = await api('POST', `/v1/mailboxes/${gmailMb.id}/send`, {
        to_email: 'maya@northstar.example',
        subject: 'Follow up',
        text: 'Checking in on your proposal.',
      });
      assert.equal(gmailSend.status, 503, JSON.stringify(gmailSend.json));
      assert.equal(gmailSend.json.ok, false);
      assert.equal(gmailSend.json.error.code, 'MAILBOX_CREDENTIALS_UNAVAILABLE');
      assert.equal(gmailSend.json.error.details.reconnect_required, true);
      assert.equal(providerCalls, 0);

      // Disconnected M365 & IMAP sends also fail closed with 503 MAILBOX_CREDENTIALS_UNAVAILABLE
      for (const mb of [m365Mb, imapMb]) {
        const res = await api('POST', `/v1/mailboxes/${mb.id}/send`, {
          to_email: 'maya@northstar.example',
          subject: 'Follow up',
          text: 'Should not fabricate receipt.',
        });
        assert.equal(res.status, 503, JSON.stringify(res.json));
        assert.equal(res.json.error.code, 'MAILBOX_CREDENTIALS_UNAVAILABLE');
        assert.equal(res.json.error.details.reconnect_required, true);
      }
      assert.equal(providerCalls, 0);

      // Verify zero rows written to crm_mailbox_sync_events and zero outbound activities, daily_sent_count = 0
      const syncEvents = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT id FROM public.crm_mailbox_sync_events WHERE mailbox_id = ANY($1::uuid[])`,
        [[gmailMb.id, m365Mb.id, imapMb.id]],
      );
      assert.equal(syncEvents.rows.length, 0);

      const activities = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT id FROM public.crm_activities WHERE kind = 'email'`,
      );
      assert.equal(activities.rows.length, 0);

      const quotaBefore = await api('GET', `/v1/mailboxes/${gmailMb.id}/quota`);
      assert.equal(quotaBefore.status, 200);
      assert.equal(quotaBefore.json.quota.daily_sent, 0);

      const dailyCountBefore = await phase2.getRecipientConsentAndDailyCount(
        { orgId, actorId: 'founder', actorKind: 'person', sourceKind: 'api', role: 'admin' },
        String(gmailMb.id),
        'maya@northstar.example',
      );
      assert.equal(dailyCountBefore.dailySentCount, 0);

      // 2. Disconnected Gmail sync -> 503 MAILBOX_CREDENTIALS_UNAVAILABLE AND persists syncHealth='degraded'
      const gmailSync = await api('POST', `/v1/mailboxes/${gmailMb.id}/sync`, {});
      assert.equal(gmailSync.status, 503, JSON.stringify(gmailSync.json));
      assert.equal(gmailSync.json.ok, false);
      assert.equal(gmailSync.json.error.code, 'MAILBOX_CREDENTIALS_UNAVAILABLE');
      assert.equal(gmailSync.json.error.details.reconnect_required, true);
      assert.equal(providerCalls, 0);

      const mbRow = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT cursor_json FROM public.crm_mailboxes WHERE id = $1`,
        [gmailMb.id],
      );
      const degradedCursor = mbRow.rows[0].cursor_json;
      assert.equal(degradedCursor.syncHealth, 'degraded');
      assert.equal(degradedCursor.lastSyncError, 'Mailbox credentials unavailable or disconnected');
      assert.ok(typeof degradedCursor.lastSyncAttemptAt === 'string' && degradedCursor.lastSyncAttemptAt.length > 0);
      assert.equal(assessMailboxSyncHealth(degradedCursor).healthy, false);

      // 3. Connected Gmail send (with valid access token) succeeds with delivery_status='provider_accepted'
      const realSend = await api(
        'POST',
        `/v1/mailboxes/${gmailMb.id}/send`,
        {
          to_email: 'maya@northstar.example',
          subject: 'Real follow up',
          text: 'Sent through live Gmail transport.',
        },
        { 'x-connect-access-token': 'tok_live_gmail_valid' },
      );
      assert.equal(realSend.status, 200, JSON.stringify(realSend.json));
      assert.equal(realSend.json.ok, true);
      assert.equal(realSend.json.delivery_status, 'provider_accepted');
      assert.equal(realSend.json.simulated, false);
      assert.equal(realSend.json.external_message_id, 'gm_provider_real_1');
      assert.equal(realSend.json.daily_sent_count, 1);
      assert.equal(providerCalls, 1);

      const eventsAfterReal = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT external_message_id FROM public.crm_mailbox_sync_events WHERE mailbox_id = $1`,
        [gmailMb.id],
      );
      assert.deepEqual(eventsAfterReal.rows.map((r) => r.external_message_id), ['gm_provider_real_1']);

      // 4. Shadow mode explicitly returns delivery_status='simulated' and simulated=true (never provider_accepted)
      const { app: shadowApp } = createCrmApp({
        repo,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@crm.archway.local',
        replyToDomain: 'inbound.archway.local',
        replySigningSecret: 'r2_mail_reply_secret_32_bytes_ok!',
        portalSigningSecret: 'r2_mail_portal_secret_32_bytes_ok!',
        shadow: { enabled: true },
        oauthFetch: async () => {
          throw new Error('shadow mode must never call live provider');
        },
        auth: { standaloneToken: token, defaultOrgId: orgId },
      });
      const shadowApi = makeApiCaller(shadowApp);
      const shadowSend = await shadowApi('POST', `/v1/mailboxes/${gmailMb.id}/send`, {
        to_email: 'maya@northstar.example',
        subject: 'Shadow check',
        text: 'Intercepted by shadow mode.',
      });
      assert.equal(shadowSend.status, 200, JSON.stringify(shadowSend.json));
      assert.equal(shadowSend.json.ok, true);
      assert.equal(shadowSend.json.delivery_status, 'simulated');
      assert.equal(shadowSend.json.simulated, true);
      assert.notEqual(shadowSend.json.delivery_status, 'provider_accepted');
    });

    it('P0-8: live PG18 M365 @odata.nextLink with maxMessages=1 preserves m365NextLink separately from deltaLink and defers advanceRepCadenceStep until @odata.deltaLink arrives', async () => {
      const m365OrgId = `org_r2_m365_${randomUUID().slice(0, 8)}`;
      const liveCtx = {
        orgId: m365OrgId,
        actorId: 'rep_m365',
        actorKind: 'flow',
        sourceKind: 'api',
        role: 'admin',
      };
      const pack = JSON.parse(
        readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
      );
      await repo.applyConfigPack(liveCtx, pack, { dryRun: false });

      const mailbox = await phase2.createMailbox(liveCtx, {
        email_address: 'rep@m365-p08.example',
        provider: 'm365',
        connect_binding_ref: 'connect:m365/rep-live',
        privacy_tier: 'full_content',
        daily_send_cap: 50,
      });

      const priorDelta = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=seed_1';
      const nextPage = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=page_2';
      const finalDelta = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=final_2';
      const sentDelta = 'https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$deltatoken=sent_done';

      // Seed initial completed checkpoint
      await phase2.ingestMailboxMessages(liveCtx, String(mailbox.id), [], {
        deltaLink: priorDelta,
        sentDeltaLink: sentDelta,
        syncHealth: 'healthy',
        lastHealthySyncAt: new Date().toISOString(),
      });

      const repliedProspect = await repo.createRecord(liveCtx, 'person', {
        first_name: 'Elena',
        primary_email_norm: `elena.${randomUUID().slice(0, 8)}@buyer.example`,
      });
      const silentProspect = await repo.createRecord(liveCtx, 'person', {
        first_name: 'Marcus',
        primary_email_norm: `marcus.${randomUUID().slice(0, 8)}@buyer.example`,
      });

      const outboundSends = [];
      const draftsById = new Map();
      const m365Adapter = new Microsoft365GraphAdapter({
        fetch: async (url, init) => {
          const u = String(url);
          const method = (init?.method ?? 'GET').toUpperCase();
          if (method === 'POST' && u.endsWith('/me/messages')) {
            const draftPayload = JSON.parse(String(init?.body ?? '{}'));
            assert.equal('internetMessageId' in draftPayload, false);
            const draftId = `m365_draft_${draftsById.size + 1}`;
            draftsById.set(draftId, draftPayload);
            return new Response(
              JSON.stringify({
                id: draftId,
                internetMessageId: `<${draftId}@m365-p08.example>`,
                conversationId: `conv_${draftId}`,
              }),
              { status: 201 },
            );
          }
          if (method === 'POST' && /\/me\/messages\/[^/]+\/send$/.test(u)) {
            const draftId = decodeURIComponent(u.split('/me/messages/')[1].replace(/\/send$/, ''));
            const draftPayload = draftsById.get(draftId);
            assert.ok(draftPayload, `draft ${draftId} must exist before /send`);
            outboundSends.push(draftPayload);
            return new Response(null, { status: 202 });
          }
          if (u === priorDelta) {
            return new Response(
              JSON.stringify({
                '@odata.nextLink': nextPage,
                value: [
                  {
                    id: 'm365_p1_noise',
                    subject: 'Newsletter',
                    bodyPreview: 'Weekly update',
                    receivedDateTime: new Date().toISOString(),
                    from: { emailAddress: { address: 'digest@vendor.example' } },
                    toRecipients: [{ emailAddress: { address: 'rep@m365-p08.example' } }],
                  },
                ],
              }),
              { status: 200 },
            );
          }
          if (u === nextPage) {
            return new Response(
              JSON.stringify({
                '@odata.deltaLink': finalDelta,
                value: [
                  {
                    id: 'm365_p2_reply',
                    subject: 'Re: Intro',
                    bodyPreview: 'Yes, let us meet tomorrow!',
                    receivedDateTime: new Date(Date.now() + 5_000).toISOString(),
                    from: { emailAddress: { address: String(repliedProspect.primary_email_norm) } },
                    toRecipients: [{ emailAddress: { address: 'rep@m365-p08.example' } }],
                  },
                ],
              }),
              { status: 200 },
            );
          }
          if (u === sentDelta) {
            return new Response(JSON.stringify({ '@odata.deltaLink': sentDelta, value: [] }), { status: 200 });
          }
          return new Response('not found', { status: 404 });
        },
      });

      const deps = {
        pool: appPool,
        repo,
        phase2,
        resolveConnectToken: async () => 'tok_m365_live_pg18',
        adapters: { m365: m365Adapter },
      };

      const step = { delay_hours: 0, subject: 'Quick follow up', body_text: 'Hi {{first_name}}' };
      const repliedRun = await enrollRepCadence(deps, liveCtx, {
        cadence_slug: 'm365_p08_cadence',
        mailbox_id: String(mailbox.id),
        person_id: String(repliedProspect.id),
        steps: [step, { ...step, delay_hours: 24 }],
      });
      const silentRun = await enrollRepCadence(deps, liveCtx, {
        cadence_slug: 'm365_p08_cadence',
        mailbox_id: String(mailbox.id),
        person_id: String(silentProspect.id),
        steps: [step, { ...step, delay_hours: 24 }],
      });

      const readCursor = async () =>
        (
          await withOrgReadQuery(appPool, m365OrgId, 'SELECT cursor_json FROM public.crm_mailboxes WHERE id = $1', [
            mailbox.id,
          ])
        ).rows[0].cursor_json;

      // 1. Sync 1 with maxMessages=1 stops on @odata.nextLink -> persists m365NextLink separately, keeps prior deltaLink!
      const sync1 = await m365Adapter.sync(await readCursor(), {
        accessToken: 'tok_m365_live_pg18',
        maxMessages: 1,
        privacyTier: 'full_content',
      });
      await phase2.ingestMailboxMessages(
        liveCtx,
        String(mailbox.id),
        sync1.messages.map((m) => ({
          externalMessageId: m.externalMessageId,
          threadId: m.threadId ?? null,
          direction: m.direction,
          fromEmail: m.fromEmail,
          toEmails: m.toEmails,
          summary: m.subject,
          bodyText: m.bodyText ?? null,
          visibilityLevel: 'full_content',
          occurredAt: m.occurredAt,
        })),
        sync1.nextCursor,
      );

      const cursorAfterPage1 = await readCursor();
      assert.equal(cursorAfterPage1.deltaLink, priorDelta);
      assert.equal(cursorAfterPage1.m365NextLink, nextPage);
      assert.equal(cursorAfterPage1.inboxNextLink, nextPage);
      assert.equal(cursorAfterPage1.hasPendingPages, true);
      assert.equal(cursorAfterPage1.syncHealth, 'degraded');
      assert.equal(assessMailboxSyncHealth(cursorAfterPage1).healthy, false);

      // 2. While page 2 (holding Elena's reply!) is unsynced, advanceRepCadenceStep MUST defer both runs with 0 sends!
      const defReplied = await advanceRepCadenceStep(deps, liveCtx, String(repliedRun.id), {
        scheduled: true,
        env: {},
      });
      const defSilent = await advanceRepCadenceStep(deps, liveCtx, String(silentRun.id), {
        scheduled: true,
        env: {},
      });
      assert.equal(defReplied.outcome, 'deferred_mailbox_unhealthy');
      assert.equal(defReplied.reason, 'mailbox_sync_unhealthy');
      assert.equal(defSilent.outcome, 'deferred_mailbox_unhealthy');
      assert.equal(defSilent.reason, 'mailbox_sync_unhealthy');
      assert.equal(outboundSends.length, 0);

      // 3. Sync 2 drains nextPage -> receives @odata.deltaLink + Elena's reply, clears m365NextLink, becomes healthy!
      const sync2 = await m365Adapter.sync(cursorAfterPage1, {
        accessToken: 'tok_m365_live_pg18',
        maxMessages: 1,
        privacyTier: 'full_content',
      });
      await phase2.ingestMailboxMessages(
        liveCtx,
        String(mailbox.id),
        sync2.messages.map((m) => ({
          externalMessageId: m.externalMessageId,
          threadId: m.threadId ?? null,
          direction: m.direction,
          fromEmail: m.fromEmail,
          toEmails: m.toEmails,
          summary: m.subject,
          bodyText: m.bodyText ?? null,
          visibilityLevel: 'full_content',
          occurredAt: m.occurredAt,
        })),
        sync2.nextCursor,
      );

      const cursorAfterPage2 = await readCursor();
      assert.equal(cursorAfterPage2.deltaLink, finalDelta);
      assert.equal(cursorAfterPage2.m365NextLink, undefined);
      assert.equal(cursorAfterPage2.inboxNextLink, undefined);
      assert.equal(cursorAfterPage2.syncHealth, 'healthy');
      assert.equal(assessMailboxSyncHealth(cursorAfterPage2).healthy, true);

      // 4. Now Elena's cadence stops on reply (0 sends to Elena!) while Marcus's cadence sends cleanly!
      const afterReplied = await advanceRepCadenceStep(deps, liveCtx, String(repliedRun.id), {
        scheduled: true,
        env: {},
      });
      const afterSilent = await advanceRepCadenceStep(deps, liveCtx, String(silentRun.id), {
        scheduled: true,
        env: {},
      });
      assert.equal(afterReplied.outcome, 'stopped_reply');
      assert.equal(afterSilent.outcome, 'sent');
      assert.equal(outboundSends.length, 1);
      assert.equal(
        outboundSends[0].toRecipients[0].emailAddress.address,
        silentProspect.primary_email_norm,
      );
    });
  },
);
