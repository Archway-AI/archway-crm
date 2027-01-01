import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmPhase2Repository,
  CrmRepository,
  withOrgReadQuery,
} from '@archwayai/crm-db';
import { GmailWorkspaceAdapter } from '@archwayai/crm-mail';
import {
  advanceRepCadenceStep,
  enrollRepCadence,
  runOrgMailboxSyncSweep,
} from '../dist/index.js';

const ctx = {
  orgId: 'org_sync_health_unit',
  actorId: 'worker_sync_test',
  actorKind: 'flow',
  sourceKind: 'flow',
  role: 'admin',
};
const now = new Date('2026-12-23T16:30:00.000Z');

function makeUnitCadenceFixture(initialCursorJson) {
  let cursorJson = { ...initialCursorJson };
  const run = {
    id: '01944444-3000-7000-8000-000000000111',
    cadence_slug: 'outbound_guard',
    person_id: '01944444-3000-7000-8000-000000000222',
    mailbox_id: '01944444-3000-7000-8000-000000000333',
    deal_id: null,
    status: 'active',
    current_step: 0,
    started_at: '2026-12-23T12:00:00.000Z',
    next_run_at: now.toISOString(),
    is_due: true,
    steps_json: [{ delay_hours: 0, subject: 'Checking in', body_text: 'Hello {{first_name}}' }],
  };
  const claims = [];
  const sent = [];

  const client = {
    release() {},
    async query(sql, params) {
      const text = sql.replace(/\s+/g, ' ').trim();
      if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(text)) return { rows: [], rowCount: 0 };
      if (text.includes('AS has_inbound_reply')) {
        return {
          rows: [
            {
              status: run.status,
              current_step: run.current_step,
              consent_state: 'granted',
              has_inbound_reply: false,
              mailbox_cursor_json: cursorJson,
            },
          ],
          rowCount: 1,
        };
      }
      if (text.includes('FROM public.crm_cadence_runs')) return { rows: [{ ...run }], rowCount: 1 };
      if (text.includes('FROM public.crm_people')) {
        return {
          rows: [
            {
              id: run.person_id,
              first_name: 'Maya',
              last_name: 'Chen',
              primary_email_norm: 'maya@northstar.example',
              consent_state: 'granted',
              company_name: 'Northstar',
            },
          ],
          rowCount: 1,
        };
      }
      if (text.includes('FROM public.crm_mailbox_sync_events')) return { rows: [], rowCount: 0 };
      if (text.includes('INSERT INTO public.crm_cadence_dispatch_claims')) {
        claims.push(params);
        return { rows: [], rowCount: 1 };
      }
      if (text.includes('UPDATE public.crm_cadence_dispatch_claims')) return { rows: [], rowCount: 1 };
      if (text.startsWith('UPDATE public.crm_cadence_runs')) {
        if (text.includes('SET current_step = $2')) {
          run.current_step = params[1];
          run.status = params[2];
        }
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const deps = {
    pool: { connect: async () => client },
    repo: {},
    phase2: {
      async getCommercialEligibilityFlags() {
        return { [run.person_id]: { is_existing_customer: false, has_open_critical_support: false } };
      },
      async getRecipientConsentAndDailyCount() {
        return {
          personId: run.person_id,
          recipientConsentState: 'granted',
          dailySentCount: 0,
          mailbox: {
            id: run.mailbox_id,
            provider: 'gmail',
            status: 'active',
            connect_binding_ref: 'connect:google/rep',
            daily_send_cap: 100,
            email_address: 'rep@archway.example',
            privacy_tier: 'metadata_only',
            cursor_json: { ...cursorJson },
          },
        };
      },
      async ingestMailboxMessages() {
        return { syncedCount: 1, deduplicatedCount: 0, updatedPeopleIds: [], inbound: new Map() };
      },
    },
    resolveConnectToken: async () => 'tok_live_gmail',
    adapters: {
      gmail: {
        provider: 'gmail',
        async sync() {
          return { messages: [], nextCursor: cursorJson };
        },
        async send(msg) {
          sent.push(msg);
          return { provider: 'gmail', externalMessageId: 'gm_sent_ok', threadId: 'thr_sent' };
        },
      },
    },
  };

  return {
    run,
    deps,
    claims,
    sent,
    setCursor(next) {
      cursorJson = { ...next };
    },
  };
}

test('advanceRepCadenceStep defers automated sends while mailbox syncHealth is degraded or pendingMessageIds is non-empty, then resumes once healthy', async () => {
  // 1. Degraded syncHealth blocks dispatch
  const degradedFx = makeUnitCadenceFixture({
    historyId: '100',
    syncHealth: 'degraded',
    lastSyncError: 'Gmail message msg_1 detail failed (HTTP 503)',
  });
  const degradedRes = await advanceRepCadenceStep(degradedFx.deps, ctx, degradedFx.run.id, {
    scheduled: true,
    now,
    env: {},
  });
  assert.equal(degradedRes.outcome, 'deferred_mailbox_unhealthy');
  assert.equal(degradedRes.reason, 'mailbox_sync_unhealthy');
  assert.equal(degradedFx.sent.length, 0);
  assert.equal(degradedFx.claims.length, 0);
  assert.equal(degradedFx.run.status, 'active');

  // 2. Non-empty pendingMessageIds blocks dispatch even without syncHealth='degraded'
  degradedFx.setCursor({ historyId: '100', syncHealth: 'healthy', pendingMessageIds: ['msg_pending_1'] });
  const pendingRes = await advanceRepCadenceStep(degradedFx.deps, ctx, degradedFx.run.id, {
    scheduled: true,
    now,
    env: {},
  });
  assert.equal(pendingRes.outcome, 'deferred_mailbox_unhealthy');
  assert.equal(pendingRes.reason, 'mailbox_sync_unhealthy');
  assert.equal(degradedFx.sent.length, 0);
  assert.equal(degradedFx.claims.length, 0);

  // 3. Once healthy with no pending IDs, scheduled cadence immediately resumes and dispatches
  degradedFx.setCursor({ historyId: '200', syncHealth: 'healthy', lastHealthySyncAt: now.toISOString() });
  const resumedRes = await advanceRepCadenceStep(degradedFx.deps, ctx, degradedFx.run.id, {
    scheduled: true,
    now,
    env: {},
  });
  assert.equal(resumedRes.outcome, 'completed');
  assert.equal(degradedFx.sent.length, 1);
  assert.equal(degradedFx.claims.length, 1);
});

test('advanceRepCadenceStep re-checks mailbox health inside dispatch claim transaction if sync degrades in flight', async () => {
  const fx = makeUnitCadenceFixture({ historyId: '100', syncHealth: 'healthy' });
  fx.deps.resolveConnectToken = async () => {
    fx.setCursor({ historyId: '100', syncHealth: 'degraded', pendingMessageIds: ['in_flight_fail'] });
    return 'tok_live_gmail';
  };

  const out = await advanceRepCadenceStep(fx.deps, ctx, fx.run.id, { scheduled: true, now, env: {} });
  assert.equal(out.outcome, 'deferred_mailbox_unhealthy');
  assert.equal(out.reason, 'mailbox_sync_unhealthy');
  assert.equal(fx.claims.length, 0);
  assert.equal(fx.sent.length, 0);
});

test('runOrgMailboxSyncSweep persists syncHealth=degraded on mailbox sync failure and surfaces degraded Gmail partial sync errors', async () => {
  const cursorUpdates = [];
  const mockClient = {
    release() {},
    async query(sql, params) {
      const text = sql.replace(/\s+/g, ' ').trim();
      if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(text)) return { rows: [], rowCount: 0 };
      if (text.includes('UPDATE public.crm_mailboxes')) {
        cursorUpdates.push({ sql: text, params });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const out = await runOrgMailboxSyncSweep(
    {
      pool: { connect: async () => mockClient },
      repo: {},
      phase2: {
        async listMailboxes() {
          return [
            {
              id: '01944444-3000-7000-8000-000000000501',
              provider: 'gmail',
              status: 'active',
              email_address: 'throw@archway.example',
              connect_binding_ref: 'connect:google/throw',
              privacy_tier: 'metadata_only',
              cursor_json: { historyId: '100' },
            },
            {
              id: '01944444-3000-7000-8000-000000000502',
              provider: 'm365',
              status: 'active',
              email_address: 'recover@archway.example',
              connect_binding_ref: 'connect:m365/recover',
              privacy_tier: 'metadata_only',
              cursor_json: {
                deltaLink: 'https://graph.microsoft.com/delta/1',
                syncHealth: 'degraded',
                lastSyncError: 'Old transient outage',
              },
            },
          ];
        },
        async ingestMailboxMessages(_ctx, mailboxId, msgs, nextCursor) {
          assert.equal(mailboxId, '01944444-3000-7000-8000-000000000502');
          assert.equal(nextCursor.syncHealth, 'healthy');
          assert.equal('lastSyncError' in nextCursor, false);
          return { syncedCount: msgs.length, deduplicatedCount: 0, updatedPeopleIds: [], inbound: new Map() };
        },
      },
      resolveConnectToken: async (ref) => `tok_${ref}`,
      adapters: {
        gmail: {
          provider: 'gmail',
          async sync() {
            throw new Error('Gmail API sync failed (503): backend unavailable');
          },
          async send() {
            throw new Error('unused');
          },
        },
        m365: {
          provider: 'm365',
          async sync(cursor) {
            return { messages: [], nextCursor: { ...cursor, deltaLink: 'https://graph.microsoft.com/delta/2' } };
          },
          async send() {
            throw new Error('unused');
          },
        },
      },
    },
    'org_sync_sweep_health',
  );

  assert.equal(out.mailboxesPolled, 2);
  assert.equal(out.errors.length, 1);
  assert.match(out.errors[0].error, /503/);
  assert.equal(cursorUpdates.length, 1, 'should persist degraded syncHealth in a single batched UPDATE');
  assert.deepEqual(cursorUpdates[0].params[0], ['01944444-3000-7000-8000-000000000501']);
  assert.match(cursorUpdates[0].params[1][0], /503/);
});

const database = process.env.CRM_TEST_DATABASE_URL;

test(
  'live PG18 end-to-end: degraded Gmail sync blocks cadence sends, recovery ingests page 2 reply to trigger stop-on-reply and resumes non-replied cadences',
  { skip: !database && process.env.CRM_REQUIRE_PG !== '1' },
  async (t) => {
    assert.ok(database, 'CRM_REQUIRE_PG requires CRM_TEST_DATABASE_URL');
    const admin = createCrmPool(database);
    const url = new URL(database);
    url.username = 'crm_gmail_health_test';
    url.password = randomUUID();
    try {
      await applyCrmMigrations(admin, { appRole: url.username, appPassword: url.password });
    } finally {
      await admin.end();
    }

    const pool = createCrmPool(url.toString());
    t.after(() => pool.end());

    const liveCtx = {
      orgId: `org_${randomUUID()}`,
      actorId: 'rep_live',
      actorKind: 'flow',
      sourceKind: 'api',
      role: 'admin',
    };
    const repo = new CrmRepository(pool);
    const phase2 = new CrmPhase2Repository(pool, repo);
    const pack = JSON.parse(readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url)));
    await repo.applyConfigPack(liveCtx, pack, { dryRun: false });

    const mailbox = await phase2.createMailbox(liveCtx, {
      email_address: 'rep@gmail-sync-test.example',
      provider: 'gmail',
      connect_binding_ref: 'connect:google/rep-live',
      privacy_tier: 'full_content',
    });

    // Seed initial safe watermark historyId = '100'
    await phase2.ingestMailboxMessages(liveCtx, String(mailbox.id), [], {
      historyId: '100',
      syncHealth: 'healthy',
    });

    const repliedProspect = await repo.createRecord(liveCtx, 'person', {
      first_name: 'Maya',
      primary_email_norm: `maya.${randomUUID()}@prospect.example`,
    });
    const silentProspect = await repo.createRecord(liveCtx, 'person', {
      first_name: 'Devon',
      primary_email_norm: `devon.${randomUUID()}@prospect.example`,
    });

    let failPage1Detail = true;
    const sentEmails = [];
    const gmailAdapter = new GmailWorkspaceAdapter({
      maxRetries: 1,
      retryBaseDelayMs: 0,
      fetch: async (targetUrl, init) => {
        const u = String(targetUrl);
        if (u.includes('/users/me/messages/send')) {
          const payload = JSON.parse(String(init?.body ?? '{}'));
          sentEmails.push(Buffer.from(payload.raw, 'base64url').toString('utf8'));
          return new Response(JSON.stringify({ id: `gm_out_${sentEmails.length}`, threadId: 'thr_out' }), {
            status: 200,
          });
        }
        if (u.includes('/users/me/history') && !u.includes('pageToken=')) {
          return new Response(
            JSON.stringify({
              historyId: '200',
              nextPageToken: 'page2',
              history: [{ messagesAdded: [{ message: { id: 'gm_p1_failing' } }] }],
            }),
            { status: 200 },
          );
        }
        if (u.includes('/users/me/history') && u.includes('pageToken=page2')) {
          return new Response(
            JSON.stringify({
              historyId: '200',
              history: [{ messagesAdded: [{ message: { id: 'gm_p2_reply' } }] }],
            }),
            { status: 200 },
          );
        }
        if (u.includes('/users/me/messages/gm_p1_failing')) {
          if (failPage1Detail) return new Response('Service Unavailable', { status: 503 });
          return new Response(
            JSON.stringify({
              id: 'gm_p1_failing',
              threadId: 'thr_p1',
              labelIds: ['INBOX'],
              snippet: 'Regular update',
              internalDate: String(Date.now()),
              payload: {
                headers: [
                  { name: 'From', value: 'newsletter@vendor.example' },
                  { name: 'To', value: 'rep@gmail-sync-test.example' },
                  { name: 'Subject', value: 'Weekly digest' },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (u.includes('/users/me/messages/gm_p2_reply')) {
          return new Response(
            JSON.stringify({
              id: 'gm_p2_reply',
              threadId: 'thr_reply',
              labelIds: ['INBOX'],
              snippet: 'Sounds good, let us meet Thursday!',
              internalDate: String(Date.now()),
              payload: {
                headers: [
                  { name: 'From', value: String(repliedProspect.primary_email_norm) },
                  { name: 'To', value: 'rep@gmail-sync-test.example' },
                  { name: 'Subject', value: 'Re: Intro' },
                ],
              },
            }),
            { status: 200 },
          );
        }
        return new Response('not found', { status: 404 });
      },
    });

    const deps = {
      pool,
      repo,
      phase2,
      resolveConnectToken: async () => 'tok_live_gmail_pg18',
      adapters: { gmail: gmailAdapter },
    };

    const step = { delay_hours: 0, subject: 'Follow up', body_text: 'Checking in {{first_name}}' };
    const repliedRun = await enrollRepCadence(deps, liveCtx, {
      cadence_slug: 'gmail_health_cadence',
      mailbox_id: String(mailbox.id),
      person_id: String(repliedProspect.id),
      steps: [step, { ...step, delay_hours: 24 }],
    });
    const silentRun = await enrollRepCadence(deps, liveCtx, {
      cadence_slug: 'gmail_health_cadence',
      mailbox_id: String(mailbox.id),
      person_id: String(silentProspect.id),
      steps: [step, { ...step, delay_hours: 24 }],
    });

    const readCursor = async () =>
      (
        await withOrgReadQuery(pool, liveCtx.orgId, 'SELECT cursor_json FROM public.crm_mailboxes WHERE id = $1', [
          mailbox.id,
        ])
      ).rows[0].cursor_json;

    // 1. First sync hits HTTP 503 on page 1 -> mailbox becomes degraded, historyId remains '100', page2 preserved.
    const sweep1 = await runOrgMailboxSyncSweep(deps, liveCtx.orgId);
    assert.equal(sweep1.mailboxesPolled, 1);
    assert.equal(sweep1.errors.length, 1);
    const cursor1 = await readCursor();
    assert.equal(cursor1.historyId, '100');
    assert.equal(cursor1.syncHealth, 'degraded');
    assert.deepEqual(cursor1.pendingMessageIds, ['gm_p1_failing']);
    assert.equal(cursor1.historyPageToken, 'page2');
    assert.equal(cursor1.pendingTargetHistoryId, '200');

    // 2. Automated cadence advances MUST NOT send through the unhealthy mailbox.
    const blockedReplied = await advanceRepCadenceStep(deps, liveCtx, String(repliedRun.id), {
      scheduled: true,
      env: {},
    });
    const blockedSilent = await advanceRepCadenceStep(deps, liveCtx, String(silentRun.id), {
      scheduled: true,
      env: {},
    });
    assert.equal(blockedReplied.outcome, 'deferred_mailbox_unhealthy');
    assert.equal(blockedReplied.reason, 'mailbox_sync_unhealthy');
    assert.equal(blockedSilent.outcome, 'deferred_mailbox_unhealthy');
    assert.equal(blockedSilent.reason, 'mailbox_sync_unhealthy');
    assert.equal(sentEmails.length, 0);

    // 3. Gmail recovers: retry drains gm_p1_failing AND ingests page2 reply from repliedProspect, advancing historyId to '200'.
    failPage1Detail = false;
    const sweep2 = await runOrgMailboxSyncSweep(deps, liveCtx.orgId);
    assert.equal(sweep2.mailboxesPolled, 1);
    assert.equal(sweep2.messagesSynced, 2);
    assert.equal(sweep2.errors.length, 0);
    const cursor2 = await readCursor();
    assert.equal(cursor2.historyId, '200');
    assert.equal(cursor2.syncHealth, 'healthy');
    assert.equal('pendingMessageIds' in cursor2, false);
    assert.equal('historyPageToken' in cursor2, false);

    // 4. Now mailbox is healthy: repliedProspect stops on reply (0 sends); silentProspect resumes and sends!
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
    assert.equal(sentEmails.length, 1);
    assert.match(sentEmails[0], new RegExp(String(silentProspect.primary_email_norm)));

    // 5. Verify a throwing mailbox sync marks cursor_json degraded in PG while preserving historyId and blocks subsequent sends
    const throwingDeps = {
      ...deps,
      adapters: {
        gmail: {
          provider: 'gmail',
          async sync() {
            throw new Error('Gmail 503 list outage');
          },
          async send() {
            throw new Error('must not send while degraded');
          },
        },
      },
    };
    const sweepErr = await runOrgMailboxSyncSweep(throwingDeps, liveCtx.orgId);
    assert.equal(sweepErr.errors.length, 1);
    const degradedCursor = await readCursor();
    assert.equal(degradedCursor.historyId, '200');
    assert.equal(degradedCursor.syncHealth, 'degraded');
    assert.match(String(degradedCursor.lastSyncError), /Gmail 503 list outage/);

    const blockedStep2 = await advanceRepCadenceStep(throwingDeps, liveCtx, String(silentRun.id), {
      scheduled: false,
      env: {},
    });
    assert.equal(blockedStep2.outcome, 'deferred_mailbox_unhealthy');
    assert.equal(blockedStep2.reason, 'mailbox_sync_unhealthy');
  },
);
