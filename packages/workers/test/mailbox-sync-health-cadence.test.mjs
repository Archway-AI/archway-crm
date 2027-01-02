import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmEnterpriseRepository,
  CrmPhase2Repository,
  CrmRepository,
  withOrgReadQuery,
  withOrgWriteQuery,
} from '@archwayai/crm-db';
import { GmailWorkspaceAdapter, Microsoft365GraphAdapter } from '@archwayai/crm-mail';
import {
  advanceRepCadenceStep,
  DEFAULT_MAILBOX_MAX_SYNC_AGE_MS,
  enrollRepCadence,
  OAuthTokenBroker,
  runOrgMailboxSyncSweep,
} from '../dist/index.js';
import { runWorkerTickForOrg } from '../dist/runner.js';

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

test('R2 P0-8: advanceRepCadenceStep defers across M365 unfinished @odata.nextLink, IMAP pending UIDs, and stale sync timestamps', async () => {
  // 1. M365 unfinished continuation cursor blocks dispatch even if syncHealth were not degraded
  const m365Fx = makeUnitCadenceFixture({
    deltaLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=old',
    m365NextLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=p2',
    inboxNextLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=p2',
    hasPendingPages: true,
    syncHealth: 'degraded',
  });
  const m365Deferred = await advanceRepCadenceStep(m365Fx.deps, ctx, m365Fx.run.id, {
    scheduled: true,
    now,
    env: {},
  });
  assert.equal(m365Deferred.outcome, 'deferred_mailbox_unhealthy');
  assert.equal(m365Deferred.reason, 'mailbox_sync_unhealthy');
  assert.equal(m365Fx.sent.length, 0);
  assert.equal(m365Fx.claims.length, 0);

  // 2. Legacy M365 $skiptoken in deltaLink blocks dispatch
  m365Fx.setCursor({
    deltaLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=legacy',
    syncHealth: 'healthy',
  });
  const legacyDeferred = await advanceRepCadenceStep(m365Fx.deps, ctx, m365Fx.run.id, {
    scheduled: true,
    now,
    env: {},
  });
  assert.equal(legacyDeferred.outcome, 'deferred_mailbox_unhealthy');
  assert.equal(m365Fx.sent.length, 0);

  // 3. IMAP pending UIDs block dispatch
  m365Fx.setCursor({ lastUid: 120, imapPendingUids: [121, 122], syncHealth: 'healthy' });
  const imapDeferred = await advanceRepCadenceStep(m365Fx.deps, ctx, m365Fx.run.id, {
    scheduled: true,
    now,
    env: {},
  });
  assert.equal(imapDeferred.outcome, 'deferred_mailbox_unhealthy');
  assert.equal(m365Fx.sent.length, 0);

  // 4. Stale lastHealthySyncAt exceeds maxMailboxSyncStaleMs -> deferred
  m365Fx.setCursor({
    deltaLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=fresh',
    syncHealth: 'healthy',
    lastHealthySyncAt: new Date(now.getTime() - 45 * 60_000).toISOString(),
  });
  const staleDeferred = await advanceRepCadenceStep(m365Fx.deps, ctx, m365Fx.run.id, {
    scheduled: true,
    now,
    maxMailboxSyncStaleMs: 15 * 60_000,
    env: {},
  });
  assert.equal(staleDeferred.outcome, 'deferred_mailbox_unhealthy');
  assert.equal(m365Fx.sent.length, 0);

  // 5. Fresh completed M365 checkpoint dispatches cleanly
  m365Fx.setCursor({
    deltaLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=fresh',
    syncHealth: 'healthy',
    lastHealthySyncAt: new Date(now.getTime() - 60_000).toISOString(),
  });
  const okRes = await advanceRepCadenceStep(m365Fx.deps, ctx, m365Fx.run.id, {
    scheduled: true,
    now,
    maxMailboxSyncStaleMs: 15 * 60_000,
    env: {},
  });
  assert.equal(okRes.outcome, 'completed');
  assert.equal(m365Fx.sent.length, 1);
});

test('advanceRepCadenceStep honors process.env.CRM_MAILBOX_MAX_SYNC_AGE_MS when opts.env is omitted', async () => {
  const prevEnv = process.env.CRM_MAILBOX_MAX_SYNC_AGE_MS;
  process.env.CRM_MAILBOX_MAX_SYNC_AGE_MS = String(15 * 60_000);
  try {
    const fx = makeUnitCadenceFixture({
      deltaLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=stale',
      syncHealth: 'healthy',
      lastHealthySyncAt: new Date(now.getTime() - 45 * 60_000).toISOString(),
    });
    const deferred = await advanceRepCadenceStep(fx.deps, ctx, fx.run.id, {
      scheduled: true,
      now,
    });
    assert.equal(deferred.outcome, 'deferred_mailbox_unhealthy');
    assert.equal(deferred.reason, 'mailbox_sync_unhealthy');
    assert.equal(fx.sent.length, 0);
    assert.equal(fx.claims.length, 0);

    fx.setCursor({
      deltaLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=fresh',
      syncHealth: 'healthy',
      lastHealthySyncAt: new Date(now.getTime() - 60_000).toISOString(),
    });
    const dispatched = await advanceRepCadenceStep(fx.deps, ctx, fx.run.id, {
      scheduled: true,
      now,
    });
    assert.equal(dispatched.outcome, 'completed');
    assert.equal(fx.sent.length, 1);
  } finally {
    if (prevEnv === undefined) {
      delete process.env.CRM_MAILBOX_MAX_SYNC_AGE_MS;
    } else {
      process.env.CRM_MAILBOX_MAX_SYNC_AGE_MS = prevEnv;
    }
  }
});

test('runOrgMailboxSyncSweep marks active imap_smtp mailbox degraded when vaultMasterKey or connect_binding_ref is missing', async () => {
  const degradedUpdates = [];
  const mockClient = {
    release() {},
    async query(sql, params) {
      const text = sql.replace(/\s+/g, ' ').trim();
      if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(text)) return { rows: [], rowCount: 0 };
      if (text.includes('UPDATE public.crm_mailboxes')) {
        degradedUpdates.push(params);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const missingKeyMailboxId = '01944444-3000-7000-8000-000000000801';
  const missingRefMailboxId = '01944444-3000-7000-8000-000000000802';
  const out = await runOrgMailboxSyncSweep(
    {
      pool: { connect: async () => mockClient },
      repo: {},
      phase2: {
        async listMailboxes() {
          return [
            {
              id: missingKeyMailboxId,
              provider: 'imap_smtp',
              status: 'active',
              email_address: 'imap-no-key@archway.example',
              connect_binding_ref: 'vault:imap_smtp/rep-1',
              privacy_tier: 'metadata_only',
              cursor_json: { cursor: 'uid:10', syncHealth: 'healthy' },
            },
            {
              id: missingRefMailboxId,
              provider: 'imap_smtp',
              status: 'active',
              email_address: 'imap-no-ref@archway.example',
              connect_binding_ref: null,
              privacy_tier: 'metadata_only',
              cursor_json: { cursor: 'uid:20', syncHealth: 'healthy' },
            },
          ];
        },
        async ingestMailboxMessages() {
          throw new Error('ingestMailboxMessages must not be called for unconfigured imap_smtp mailboxes');
        },
      },
      // vaultMasterKey intentionally omitted and no custom imap_smtp adapter injected
    },
    'org_imap_unconfigured_sweep',
  );

  assert.equal(out.mailboxesPolled, 0);
  assert.equal(out.errors.length, 2);
  assert.deepEqual(
    out.errors.map((e) => ({ mailboxId: e.mailboxId, provider: e.provider, error: e.error })),
    [
      {
        mailboxId: missingKeyMailboxId,
        provider: 'imap_smtp',
        error: 'Mailbox credentials unavailable or disconnected',
      },
      {
        mailboxId: missingRefMailboxId,
        provider: 'imap_smtp',
        error: 'Mailbox credentials unavailable or disconnected',
      },
    ],
  );
  assert.equal(degradedUpdates.length, 1);
  assert.deepEqual(degradedUpdates[0][0], [missingKeyMailboxId, missingRefMailboxId]);
  assert.deepEqual(degradedUpdates[0][1], [
    'Mailbox credentials unavailable or disconnected',
    'Mailbox credentials unavailable or disconnected',
  ]);
});

test('R2 P0-8: runOrgMailboxSyncSweep preserves degraded health while M365 has unfinished @odata.nextLink pages and records degraded health when OAuth token is missing', async () => {
  const persistedCursors = new Map();
  const degradedUpdates = [];
  const mockClient = {
    release() {},
    async query(sql, params) {
      const text = sql.replace(/\s+/g, ' ').trim();
      if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(text)) return { rows: [], rowCount: 0 };
      if (text.includes('UPDATE public.crm_mailboxes')) {
        degradedUpdates.push(params);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const m365Adapter = new Microsoft365GraphAdapter({
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/mailFolders/sentitems/')) {
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/sent-done',
            value: [],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=still_more',
          value: Array.from({ length: 50 }, (_, idx) => ({
            id: `p_${idx}`,
            subject: `Subject ${idx}`,
            from: { emailAddress: { address: `u${idx}@acme.io` } },
            toRecipients: [{ emailAddress: { address: 'rep@archway.example' } }],
          })),
        }),
        { status: 200 },
      );
    },
  });

  const out = await runOrgMailboxSyncSweep(
    {
      pool: { connect: async () => mockClient },
      repo: {},
      phase2: {
        async listMailboxes() {
          return [
            {
              id: '01944444-3000-7000-8000-000000000701',
              provider: 'm365',
              status: 'active',
              email_address: 'rep@archway.example',
              connect_binding_ref: 'connect:m365/rep',
              privacy_tier: 'metadata_only',
              cursor_json: {
                deltaLink: 'https://graph.microsoft.com/v1.0/old-delta',
                m365NextLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=page1',
                syncHealth: 'degraded',
                lastSyncError: 'Microsoft 365 delta sync has unfinished continuation pages (inbox)',
              },
            },
            {
              id: '01944444-3000-7000-8000-000000000702',
              provider: 'gmail',
              status: 'active',
              email_address: 'disconnected@archway.example',
              connect_binding_ref: 'connect:google/disconnected',
              privacy_tier: 'metadata_only',
              cursor_json: { historyId: '99', syncHealth: 'healthy' },
            },
          ];
        },
        async ingestMailboxMessages(_ctx, mailboxId, msgs, nextCursor) {
          persistedCursors.set(mailboxId, nextCursor);
          return { syncedCount: msgs.length, deduplicatedCount: 0, updatedPeopleIds: [], inbound: new Map() };
        },
      },
      resolveConnectToken: async (ref) => (ref.includes('disconnected') ? undefined : 'tok_live_m365'),
      adapters: { m365: m365Adapter, gmail: new GmailWorkspaceAdapter() },
    },
    'org_m365_sweep_p08',
  );

  const m365Cursor = persistedCursors.get('01944444-3000-7000-8000-000000000701');
  assert.ok(m365Cursor);
  assert.equal(m365Cursor.syncHealth, 'degraded', 'normalizeSyncCursor must NOT flip M365 to healthy while nextLink remains');
  assert.equal(m365Cursor.deltaLink, 'https://graph.microsoft.com/v1.0/old-delta');
  assert.equal(
    m365Cursor.m365NextLink,
    'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=still_more',
  );
  assert.equal(out.errors.length, 2);
  assert.equal(degradedUpdates.length, 1);
  assert.deepEqual(degradedUpdates[0][0], ['01944444-3000-7000-8000-000000000702']);
});

test('advanceRepCadenceStep re-checks mailbox health inside dispatch claim transaction if sync degrades in flight', async () => {
  const fx = makeUnitCadenceFixture({
    historyId: '100',
    syncHealth: 'healthy',
    lastHealthySyncAt: now.toISOString(),
  });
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

test('R3 P0-4B: advanceRepCadenceStep enforces default 15-minute freshness window (blocking 20m stale and never-synced cursors by default and rejecting 0 override in production)', async () => {
  assert.equal(DEFAULT_MAILBOX_MAX_SYNC_AGE_MS, 15 * 60_000);

  // 1. 20-minute-old cursor is blocked by default when CRM_MAILBOX_MAX_SYNC_AGE_MS is unset
  const staleFx = makeUnitCadenceFixture({
    historyId: '500',
    syncHealth: 'healthy',
    lastHealthySyncAt: new Date(now.getTime() - 20 * 60_000).toISOString(),
  });
  const staleBlocked = await advanceRepCadenceStep(staleFx.deps, ctx, staleFx.run.id, {
    scheduled: true,
    now,
    env: {},
  });
  assert.equal(staleBlocked.outcome, 'deferred_mailbox_unhealthy');
  assert.equal(staleBlocked.reason, 'mailbox_sync_unhealthy');
  assert.equal(staleFx.sent.length, 0);

  // 2. Production ignores CRM_MAILBOX_MAX_SYNC_AGE_MS=0 so freshness is never silently infinite
  const prodBlocked = await advanceRepCadenceStep(staleFx.deps, ctx, staleFx.run.id, {
    scheduled: true,
    now,
    env: { NODE_ENV: 'production', CRM_MAILBOX_MAX_SYNC_AGE_MS: '0' },
  });
  assert.equal(prodBlocked.outcome, 'deferred_mailbox_unhealthy');
  assert.equal(staleFx.sent.length, 0);

  // 3. Scheduled cadence on a cursor with NO lastSyncedAt/lastHealthySyncAt is blocked fail-closed
  const missingTsFx = makeUnitCadenceFixture({
    historyId: '500',
    syncHealth: 'healthy',
  });
  const missingTsBlocked = await advanceRepCadenceStep(missingTsFx.deps, ctx, missingTsFx.run.id, {
    scheduled: true,
    now,
    env: {},
  });
  assert.equal(missingTsBlocked.outcome, 'deferred_mailbox_unhealthy');
  assert.equal(missingTsFx.sent.length, 0);

  // 4. Fresh 5-minute-old cursor dispatches cleanly under the default 15-minute window
  staleFx.setCursor({
    historyId: '501',
    syncHealth: 'healthy',
    lastHealthySyncAt: new Date(now.getTime() - 5 * 60_000).toISOString(),
  });
  const freshOk = await advanceRepCadenceStep(staleFx.deps, ctx, staleFx.run.id, {
    scheduled: true,
    now,
    env: {},
  });
  assert.equal(freshOk.outcome, 'completed');
  assert.equal(staleFx.sent.length, 1);
});

test('R3 P0-4B: runWorkerTickForOrg skips all cadence sends when listMailboxes fails AND blocks individual mailbox sends when that mailbox sync fails even if older cursor says healthy', async (t) => {
  t.mock.method(console, 'error', () => {});
  const failingMailboxId = '01944444-3000-7000-8000-000000000901';
  const healthyMailboxId = '01944444-3000-7000-8000-000000000902';
  const freshIso = new Date().toISOString();

  function buildRunnerHarness({ listMailboxesThrows = false, failingMailboxThrows = false } = {}) {
    const runs = [
      {
        id: '01944444-3000-7000-8000-000000090001',
        cadence_slug: 'seq_fail_mb',
        person_id: '01944444-3000-7000-8000-000000091001',
        person_email: 'prospect.fail@northstar.example',
        mailbox_id: failingMailboxId,
        deal_id: null,
        status: 'active',
        current_step: 0,
        started_at: new Date(Date.now() - 60_000).toISOString(),
        next_run_at: new Date(Date.now() - 10_000).toISOString(),
        is_due: true,
        steps_json: [{ delay_hours: 0, subject: 'Follow up', body_text: 'Hi {{first_name}}' }],
      },
      {
        id: '01944444-3000-7000-8000-000000090002',
        cadence_slug: 'seq_ok_mb',
        person_id: '01944444-3000-7000-8000-000000091002',
        person_email: 'prospect.ok@northstar.example',
        mailbox_id: healthyMailboxId,
        deal_id: null,
        status: 'active',
        current_step: 0,
        started_at: new Date(Date.now() - 60_000).toISOString(),
        next_run_at: new Date(Date.now() - 5_000).toISOString(),
        is_due: true,
        steps_json: [{ delay_hours: 0, subject: 'Follow up', body_text: 'Hi {{first_name}}' }],
      },
    ];
    const runsById = new Map(runs.map((r) => [r.id, r]));
    const runsByPerson = new Map(runs.map((r) => [r.person_id, r]));
    // Both cursors still claim healthy+fresh in DB (even if degraded UPDATE fails!)
    const cursors = new Map([
      [failingMailboxId, { historyId: '100', syncHealth: 'healthy', lastHealthySyncAt: freshIso }],
      [healthyMailboxId, { historyId: '200', syncHealth: 'healthy', lastHealthySyncAt: freshIso }],
    ]);
    const sent = [];

    const client = {
      release() {},
      async query(sql, params = []) {
        const text = sql.replace(/\s+/g, ' ').trim();
        if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(text)) return { rows: [], rowCount: 0 };
        if (text.includes('WITH due AS NOT MATERIALIZED')) {
          return {
            rows: runs
              .filter((r) => r.status === 'active')
              .map((r) => ({ id: r.id, current_step: r.current_step, approval_check: false, priority: r.next_run_at })),
            rowCount: runs.length,
          };
        }
        if (text.includes('UPDATE public.crm_mailboxes m')) {
          // Simulate DB cursor degradation write failing so older healthy cursor remains persisted
          throw new Error('simulated degraded cursor write error');
        }
        if (text.includes('AS has_inbound_reply')) {
          const r = runsById.get(params[0]);
          return {
            rows: r
              ? [
                  {
                    status: r.status,
                    current_step: r.current_step,
                    consent_state: 'granted',
                    has_inbound_reply: false,
                    mailbox_cursor_json: cursors.get(r.mailbox_id),
                  },
                ]
              : [],
            rowCount: r ? 1 : 0,
          };
        }
        if (text.includes('FROM public.crm_cadence_runs WHERE id = $1')) {
          const r = runsById.get(params[0]);
          return { rows: r ? [{ ...r }] : [], rowCount: r ? 1 : 0 };
        }
        if (text.includes('FROM public.crm_people p')) {
          const r = runsByPerson.get(params[0]);
          return {
            rows: r
              ? [
                  {
                    id: r.person_id,
                    first_name: 'Buyer',
                    last_name: 'Test',
                    primary_email_norm: r.person_email,
                    consent_state: 'granted',
                    company_name: 'Northstar',
                  },
                ]
              : [],
            rowCount: r ? 1 : 0,
          };
        }
        if (text.includes('INSERT INTO public.crm_cadence_dispatch_claims')) return { rows: [], rowCount: 1 };
        if (text.includes('UPDATE public.crm_cadence_dispatch_claims')) return { rows: [], rowCount: 1 };
        if (text.includes('UPDATE public.crm_cadence_runs') && text.includes('SET current_step = $2')) {
          const r = runsById.get(params[0]);
          if (r) {
            r.current_step = params[1];
            r.status = params[2];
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
        async listMailboxes() {
          if (listMailboxesThrows) {
            throw new Error('mailbox listing DB timeout');
          }
          return [
            {
              id: failingMailboxId,
              provider: 'gmail',
              status: 'active',
              email_address: 'failing@archway.example',
              connect_binding_ref: 'connect:google/failing',
              privacy_tier: 'metadata_only',
              cursor_json: cursors.get(failingMailboxId),
            },
            {
              id: healthyMailboxId,
              provider: 'm365',
              status: 'active',
              email_address: 'healthy@archway.example',
              connect_binding_ref: 'connect:m365/healthy',
              privacy_tier: 'metadata_only',
              cursor_json: cursors.get(healthyMailboxId),
            },
          ];
        },
        async getCommercialEligibilityFlags(_ctx, ids) {
          return Object.fromEntries(
            ids.map((id) => [id, { is_existing_customer: false, has_open_critical_support: false }]),
          );
        },
        async getRecipientConsentAndDailyCount(_ctx, mailboxId) {
          return {
            personId: 'p',
            recipientConsentState: 'granted',
            dailySentCount: 0,
            mailbox: {
              id: mailboxId,
              provider: mailboxId === failingMailboxId ? 'gmail' : 'm365',
              status: 'active',
              connect_binding_ref: `connect:test/${mailboxId}`,
              daily_send_cap: 100,
              email_address: mailboxId === failingMailboxId ? 'failing@archway.example' : 'healthy@archway.example',
              privacy_tier: 'metadata_only',
              cursor_json: cursors.get(mailboxId),
            },
          };
        },
        async ingestMailboxMessages(_ctx, mailboxId, _msgs, nextCursor) {
          if (nextCursor) cursors.set(mailboxId, nextCursor);
          return { syncedCount: 0, deduplicatedCount: 0, updatedPeopleIds: [], inbound: new Map() };
        },
      },
      resolveConnectToken: async () => 'tok_sweep_guard',
      adapters: {
        gmail: {
          provider: 'gmail',
          async sync(cursor) {
            if (failingMailboxThrows) throw new Error('Gmail 503 outage');
            return { messages: [], nextCursor: { ...cursor, lastHealthySyncAt: new Date().toISOString() } };
          },
          async send(msg) {
            sent.push(msg);
            return { provider: 'gmail', externalMessageId: `gm_${sent.length}`, threadId: 't1' };
          },
        },
        m365: {
          provider: 'm365',
          async sync(cursor) {
            return { messages: [], nextCursor: { ...cursor, lastHealthySyncAt: new Date().toISOString() } };
          },
          async send(msg) {
            sent.push(msg);
            return { provider: 'm365', externalMessageId: `ms_${sent.length}`, threadId: 't2' };
          },
        },
      },
    };
    const fakeEnterprise = {
      async sweepRetryableWebhookDeliveries() {
        return { attempted: 0, delivered: 0, failed: 0 };
      },
    };
    return { deps, fakeEnterprise, sent, runs };
  }

  // Case 1 (Astra P0-4B): listMailboxes throws -> 0 cadence sends across the ENTIRE org!
  const listFail = buildRunnerHarness({ listMailboxesThrows: true });
  const listFailSummary = await runWorkerTickForOrg(
    listFail.deps,
    listFail.fakeEnterprise,
    'org_list_fail',
    'secret',
  );
  assert.equal(listFailSummary.cadencesAdvanced, 0);
  assert.equal(listFail.sent.length, 0, 'mailbox listing failure must emit 0 cadence sends (not 1)');
  assert.ok(listFailSummary.errors.some((e) => e.includes('mailbox_sync_sweep: mailbox listing DB timeout')));
  assert.ok(listFailSummary.errors.some((e) => e.includes('cadence_advance_skipped')));

  // Case 2: Individual Gmail mailbox sync fails -> 0 sends for Gmail mailbox even if cursor write failed; sibling M365 still sends!
  const singleFail = buildRunnerHarness({ failingMailboxThrows: true });
  const singleFailSummary = await runWorkerTickForOrg(
    singleFail.deps,
    singleFail.fakeEnterprise,
    'org_single_mb_fail',
    'secret',
  );
  assert.equal(singleFailSummary.cadencesAdvanced, 1);
  assert.equal(singleFail.sent.length, 1);
  assert.equal(singleFail.sent[0].toEmail, 'prospect.ok@northstar.example');
  assert.equal(singleFail.runs[0].status, 'active');
  assert.equal(singleFail.runs[1].status, 'completed');
});

test('R3 P0-4A verbatim: 11-page expired Gmail history with inbound reply on page 11 sends 0 follow-ups across tick 1 and tick 2 in runWorkerTickForOrg', async (t) => {
  t.mock.method(console, 'error', () => {});
  const mailboxId = '01944444-3000-7000-8000-000000000911';
  const personId = '01944444-3000-7000-8000-000000000912';
  const prospectEmail = 'prospect.page11@northstar.example';
  const startedAt = new Date(Date.now() - 120_000).toISOString();
  let cursor = {
    historyId: '100',
    syncHealth: 'healthy',
    lastHealthySyncAt: new Date(Date.now() - 60_000).toISOString(),
  };
  let hasInboundReply = false;
  const run = {
    id: '01944444-3000-7000-8000-000000000913',
    cadence_slug: 'astra_11_page_guard',
    person_id: personId,
    mailbox_id: mailboxId,
    deal_id: null,
    status: 'active',
    stopped_reason: null,
    current_step: 0,
    started_at: startedAt,
    next_run_at: new Date(Date.now() - 30_000).toISOString(),
    is_due: true,
    steps_json: [{ delay_hours: 0, subject: 'Just following up', body_text: 'Checking in {{first_name}}' }],
  };
  const outboundSends = [];

  const gmailAdapter = new GmailWorkspaceAdapter({
    maxRetries: 0,
    retryBaseDelayMs: 0,
    fetch: async (url, init) => {
      const u = String(url);
      if (u.includes('/users/me/messages/send')) {
        outboundSends.push(init?.body ?? null);
        return new Response(JSON.stringify({ id: 'should_never_send', threadId: 't_never' }), { status: 200 });
      }
      if (u.includes('/users/me/history')) {
        const startHistoryId = new URL(u).searchParams.get('startHistoryId');
        if (startHistoryId === '100') return new Response('expired', { status: 404 });
        if (startHistoryId === '9100') return new Response(JSON.stringify({ historyId: '9100' }), { status: 200 });
      }
      if (u.endsWith('/users/me/profile')) {
        return new Response(JSON.stringify({ emailAddress: 'rep@archway.example', historyId: '9100' }), { status: 200 });
      }
      if (u.includes('/users/me/messages?')) {
        const pt = new URL(u).searchParams.get('pageToken');
        const pageNum = pt ? Number(pt.replace('p_', '')) : 1;
        const id = pageNum === 11 ? 'msg_page_11_reply' : `msg_page_${pageNum}`;
        const nextPageToken = pageNum < 11 ? `p_${pageNum + 1}` : undefined;
        return new Response(
          JSON.stringify({ messages: [{ id }], ...(nextPageToken ? { nextPageToken } : {}) }),
          { status: 200 },
        );
      }
      if (u.includes('/users/me/messages/msg_page_11_reply')) {
        return new Response(
          JSON.stringify({
            id: 'msg_page_11_reply',
            threadId: 'thr_p11',
            labelIds: ['INBOX'],
            snippet: 'Already replied! Please do not follow up.',
            internalDate: String(Date.now()),
            payload: {
              headers: [
                { name: 'From', value: prospectEmail },
                { name: 'To', value: 'rep@archway.example' },
                { name: 'Subject', value: 'Re: Intro' },
              ],
            },
          }),
          { status: 200 },
        );
      }
      const match = /\/users\/me\/messages\/(msg_page_\d+)/.exec(u);
      if (match) {
        return new Response(
          JSON.stringify({
            id: match[1],
            threadId: `thr_${match[1]}`,
            labelIds: ['INBOX'],
            snippet: 'Noise',
            internalDate: String(Date.now()),
            payload: {
              headers: [
                { name: 'From', value: `${match[1]}@newsletter.example` },
                { name: 'To', value: 'rep@archway.example' },
                { name: 'Subject', value: `Newsletter ${match[1]}` },
              ],
            },
          }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    },
  });

  const client = {
    release() {},
    async query(sql, params = []) {
      const text = sql.replace(/\s+/g, ' ').trim();
      if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(text)) return { rows: [], rowCount: 0 };
      if (text.includes('WITH due AS NOT MATERIALIZED')) {
        return {
          rows:
            run.status === 'active'
              ? [{ id: run.id, current_step: run.current_step, approval_check: false, priority: run.next_run_at }]
              : [],
          rowCount: run.status === 'active' ? 1 : 0,
        };
      }
      if (text.includes('FROM public.crm_cadence_runs WHERE id = $1')) return { rows: [{ ...run }], rowCount: 1 };
      if (text.includes('FROM public.crm_people p')) {
        return {
          rows: [
            {
              id: personId,
              first_name: 'Maya',
              last_name: 'Prospect',
              primary_email_norm: prospectEmail,
              consent_state: 'granted',
              company_name: 'Northstar',
            },
          ],
          rowCount: 1,
        };
      }
      if (text.includes('FROM public.crm_mailbox_sync_events')) {
        return { rows: hasInboundReply ? [{ id: 'evt_reply_p11' }] : [], rowCount: hasInboundReply ? 1 : 0 };
      }
      if (text.includes('AS has_inbound_reply')) {
        return {
          rows: [
            {
              status: run.status,
              current_step: run.current_step,
              consent_state: 'granted',
              has_inbound_reply: hasInboundReply,
              mailbox_cursor_json: cursor,
            },
          ],
          rowCount: 1,
        };
      }
      if (text.includes('UPDATE public.crm_cadence_runs SET status = $2')) {
        run.status = params[1];
        run.stopped_reason = params[2];
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const deps = {
    pool: { connect: async () => client },
    repo: {},
    phase2: {
      async listMailboxes() {
        return [
          {
            id: mailboxId,
            provider: 'gmail',
            status: 'active',
            email_address: 'rep@archway.example',
            connect_binding_ref: 'connect:google/rep-11p',
            privacy_tier: 'full_content',
            cursor_json: { ...cursor },
          },
        ];
      },
      async getCommercialEligibilityFlags() {
        return { [personId]: { is_existing_customer: false, has_open_critical_support: false } };
      },
      async getRecipientConsentAndDailyCount() {
        return {
          personId,
          recipientConsentState: 'granted',
          dailySentCount: 0,
          mailbox: {
            id: mailboxId,
            provider: 'gmail',
            status: 'active',
            connect_binding_ref: 'connect:google/rep-11p',
            daily_send_cap: 100,
            email_address: 'rep@archway.example',
            privacy_tier: 'full_content',
            cursor_json: { ...cursor },
          },
        };
      },
      async ingestMailboxMessages(_ctx, _mbId, msgs, nextCursor) {
        if (nextCursor) cursor = { ...nextCursor };
        for (const m of msgs) {
          if (m.direction === 'inbound' && m.fromEmail === prospectEmail) {
            hasInboundReply = true;
          }
        }
        return { syncedCount: msgs.length, deduplicatedCount: 0, updatedPeopleIds: [], inbound: new Map() };
      },
    },
    resolveConnectToken: async () => 'tok_11p_worker',
    adapters: { gmail: gmailAdapter },
  };
  const fakeEnterprise = {
    async sweepRetryableWebhookDeliveries() {
      return { attempted: 0, delivered: 0, failed: 0 };
    },
  };

  // Tick 1: fetches 10 pages, keeps mailbox degraded with pendingPages=true & gmailReconcilePending=true -> 0 sends!
  const tick1 = await runWorkerTickForOrg(deps, fakeEnterprise, 'org_11p_guard', 'secret');
  assert.equal(cursor.syncHealth, 'degraded');
  assert.equal(cursor.pendingPages, true);
  assert.equal(cursor.gmailReconcilePending, true);
  assert.equal(cursor.gmailReconcileNextPageToken, 'p_11');
  assert.equal(cursor.historyId, '100');
  assert.equal(tick1.cadencesAdvanced, 0);
  assert.equal(outboundSends.length, 0, 'tick 1 must send 0 emails while page 11 is still pending');
  assert.equal(run.status, 'active');

  // Tick 2: ingests page 11 reply, marks mailbox healthy, and halts cadence as stopped_reply with 0 follow-up sends!
  const tick2 = await runWorkerTickForOrg(deps, fakeEnterprise, 'org_11p_guard', 'secret');
  assert.equal(cursor.syncHealth, 'healthy');
  assert.equal(cursor.historyId, '9100');
  assert.equal(hasInboundReply, true);
  assert.equal(run.status, 'stopped_reply');
  assert.equal(tick2.cadencesAdvanced, 1);
  assert.equal(outboundSends.length, 0, 'tick 2 must halt cadence on page-11 reply and send 0 follow-ups');
});

test('R3 P0-5: OAuthTokenBroker.fetchExternalCalendarBusy models verified, local_only, and unavailable across Google and Microsoft HTTP 200 per-calendar errors', async () => {
  const makeBroker = (calRow, fetchImpl) => {
    const mockPool = {
      connect: async () => ({
        release() {},
        async query(sql) {
          const text = String(sql);
          if (text.includes('FROM public.crm_calendar_connections')) {
            return { rows: calRow ? [calRow] : [], rowCount: calRow ? 1 : 0 };
          }
          return { rows: [], rowCount: 0 };
        },
      }),
    };
    return new OAuthTokenBroker({
      pool: mockPool,
      stateSigningSecret: 'calendar_status_secret_32_bytes_001',
      env: { TEST_CAL_TOK: 'live_cal_token' },
      fetchImpl,
    });
  };

  // 1. No connected external calendar -> local_only
  const localBroker = makeBroker(null, async () => {
    throw new Error('should not fetch');
  });
  const localRes = await localBroker.fetchExternalCalendarBusy('org_cal', 'rep_1');
  assert.equal(localRes.availability_status, 'local_only');
  assert.equal(localRes.synced, false);
  assert.equal(localRes.error, null);

  // 2. Google HTTP 200 with per-calendar errors[].reason = 'notFound' -> unavailable, synced: false
  const gcalErrBroker = makeBroker(
    {
      id: 'cal_g',
      owner_id: 'rep_1',
      provider: 'google_calendar',
      calendar_email: 'primary',
      connect_binding_ref: 'env:TEST_CAL_TOK',
      timezone: 'UTC',
      meeting_link_template: null,
    },
    async () =>
      new Response(
        JSON.stringify({
          calendars: { primary: { errors: [{ domain: 'global', reason: 'notFound' }] } },
        }),
        { status: 200 },
      ),
  );
  const gErrRes = await gcalErrBroker.fetchExternalCalendarBusy('org_cal', 'rep_1');
  assert.equal(gErrRes.availability_status, 'unavailable');
  assert.equal(gErrRes.synced, false);
  assert.match(String(gErrRes.error), /notFound/);

  // 3. Microsoft HTTP 200 with value[0].error.responseCode = 'ErrorMailRecipientNotFound' -> unavailable, synced: false
  const m365ErrBroker = makeBroker(
    {
      id: 'cal_m',
      owner_id: 'rep_1',
      provider: 'm365_calendar',
      calendar_email: 'bob@archway.example',
      connect_binding_ref: 'env:TEST_CAL_TOK',
      timezone: 'UTC',
      meeting_link_template: null,
    },
    async () =>
      new Response(
        JSON.stringify({
          value: [
            {
              scheduleId: 'bob@archway.example',
              error: { responseCode: 'ErrorMailRecipientNotFound', message: 'Not found' },
            },
          ],
        }),
        { status: 200 },
      ),
  );
  const mErrRes = await m365ErrBroker.fetchExternalCalendarBusy('org_cal', 'rep_1');
  assert.equal(mErrRes.availability_status, 'unavailable');
  assert.equal(mErrRes.synced, false);
  assert.match(String(mErrRes.error), /ErrorMailRecipientNotFound/);

  // 4. Clean Google FreeBusy response -> verified, synced: true
  const gcalOkBroker = makeBroker(
    {
      id: 'cal_g_ok',
      owner_id: 'rep_1',
      provider: 'google_calendar',
      calendar_email: 'rep@archway.example',
      connect_binding_ref: 'env:TEST_CAL_TOK',
      timezone: 'UTC',
      meeting_link_template: null,
    },
    async () =>
      new Response(
        JSON.stringify({
          calendars: {
            'rep@archway.example': {
              busy: [{ start: '2026-12-24T15:00:00Z', end: '2026-12-24T16:00:00Z' }],
            },
          },
        }),
        { status: 200 },
      ),
  );
  const gOkRes = await gcalOkBroker.fetchExternalCalendarBusy('org_cal', 'rep_1');
  assert.equal(gOkRes.availability_status, 'verified');
  assert.equal(gOkRes.synced, true);
  assert.equal(gOkRes.busy.length, 1);
  assert.equal(gOkRes.error, null);

  // 5. Revoked or errored external calendar (no active row, non-active history) -> unavailable (fail-closed)
  const makeHistoryBroker = (activeRow, historyRows) => {
    const mockPool = {
      connect: async () => ({
        release() {},
        async query(sql) {
          const text = String(sql);
          if (text.includes('AS unbound')) {
            return { rows: historyRows, rowCount: historyRows.length };
          }
          if (text.includes('FROM public.crm_calendar_connections')) {
            return { rows: activeRow ? [activeRow] : [], rowCount: activeRow ? 1 : 0 };
          }
          return { rows: [], rowCount: 0 };
        },
      }),
    };
    return new OAuthTokenBroker({
      pool: mockPool,
      stateSigningSecret: 'calendar_status_secret_32_bytes_002',
      env: { TEST_CAL_TOK: 'live_cal_token' },
      fetchImpl: async () => {
        throw new Error('should not fetch when revoked/error');
      },
    });
  };

  const revokedBroker = makeHistoryBroker(null, [
    { owner_id: 'rep_1', provider: 'google_calendar', status: 'revoked', unbound: false },
  ]);
  const revokedRes = await revokedBroker.fetchExternalCalendarBusy('org_cal', 'rep_1');
  assert.equal(revokedRes.availability_status, 'unavailable');
  assert.equal(revokedRes.synced, false);
  assert.equal(revokedRes.provider, 'google_calendar');
  assert.match(String(revokedRes.error), /revoked or unavailable/i);

  const errorCalBroker = makeHistoryBroker(null, [
    { owner_id: 'rep_1', provider: 'm365_calendar', status: 'error', unbound: false },
  ]);
  const errorCalRes = await errorCalBroker.fetchExternalCalendarBusy('org_cal', 'rep_1');
  assert.equal(errorCalRes.availability_status, 'unavailable');
  assert.equal(errorCalRes.synced, false);
  assert.equal(errorCalRes.provider, 'm365_calendar');

  // 6. Active local row alongside revoked external row cannot hide revocation -> unavailable
  const maskedRevokedBroker = makeHistoryBroker(
    {
      id: 'cal_local',
      owner_id: 'rep_1',
      provider: 'local',
      calendar_email: 'rep@archway.example',
      connect_binding_ref: null,
      timezone: 'UTC',
      meeting_link_template: null,
    },
    [
      { owner_id: 'rep_1', provider: 'local', status: 'active', unbound: true },
      { owner_id: 'rep_1', provider: 'google_calendar', status: 'revoked', unbound: false },
    ],
  );
  const maskedRevokedRes = await maskedRevokedBroker.fetchExternalCalendarBusy('org_cal', 'rep_1');
  assert.equal(maskedRevokedRes.availability_status, 'unavailable');
  assert.equal(maskedRevokedRes.provider, 'google_calendar');

  // 7. R4 P0-5: Malformed Google & M365 busy items missing `end` fail closed as unavailable, synced: false
  const gcalMalformedBroker = makeBroker(
    {
      id: 'cal_g_malformed',
      owner_id: 'rep_1',
      provider: 'google_calendar',
      calendar_email: 'rep@archway.example',
      connect_binding_ref: 'env:TEST_CAL_TOK',
      timezone: 'UTC',
      meeting_link_template: null,
    },
    async () =>
      new Response(
        JSON.stringify({
          calendars: {
            'rep@archway.example': {
              busy: [{ start: '2026-12-24T15:00:00Z' }],
            },
          },
        }),
        { status: 200 },
      ),
  );
  const gMalformedRes = await gcalMalformedBroker.fetchExternalCalendarBusy('org_cal', 'rep_1');
  assert.equal(gMalformedRes.availability_status, 'unavailable');
  assert.equal(gMalformedRes.synced, false);
  assert.deepEqual(gMalformedRes.busy, []);

  const m365MalformedBroker = makeBroker(
    {
      id: 'cal_m_malformed',
      owner_id: 'rep_1',
      provider: 'm365_calendar',
      calendar_email: 'bob@archway.example',
      connect_binding_ref: 'env:TEST_CAL_TOK',
      timezone: 'UTC',
      meeting_link_template: null,
    },
    async () =>
      new Response(
        JSON.stringify({
          value: [
            {
              scheduleId: 'bob@archway.example',
              scheduleItems: [{ status: 'busy', start: { dateTime: '2026-12-24T18:00:00' } }],
            },
          ],
        }),
        { status: 200 },
      ),
  );
  const mMalformedRes = await m365MalformedBroker.fetchExternalCalendarBusy('org_cal', 'rep_1');
  assert.equal(mMalformedRes.availability_status, 'unavailable');
  assert.equal(mMalformedRes.synced, false);
  assert.deepEqual(mMalformedRes.busy, []);
});

test('R4 P0-6: M365 @removed tombstone emits 0 messages and missing delta checkpoint stays degraded across ticks and blocks cadence dispatch', async () => {
  const mailboxId = '01944444-3000-7000-8000-000000000955';
  let storedCursor = {
    deltaLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=seed',
    syncHealth: 'healthy',
    lastHealthySyncAt: now.toISOString(),
  };
  const ingestedBatches = [];

  const mockClient = {
    release() {},
    async query(sql) {
      const text = sql.replace(/\s+/g, ' ').trim();
      if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(text)) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    },
  };

  const m365BadCheckpoint = new Microsoft365GraphAdapter({
    now: () => now,
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/mailFolders/sentitems/')) {
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/sent-ok',
            value: [],
          }),
          { status: 200 },
        );
      }
      // HTTP 200 containing a @removed tombstone and NO @odata.nextLink or @odata.deltaLink
      return new Response(
        JSON.stringify({
          value: [{ id: 'gone', '@removed': { reason: 'deleted' } }],
        }),
        { status: 200 },
      );
    },
  });

  const sweepDeps = {
    pool: { connect: async () => mockClient },
    repo: {},
    phase2: {
      async listMailboxes() {
        return [
          {
            id: mailboxId,
            provider: 'm365',
            status: 'active',
            email_address: 'rep@archway.example',
            connect_binding_ref: 'connect:m365/rep',
            privacy_tier: 'metadata_only',
            cursor_json: storedCursor,
          },
        ];
      },
      async ingestMailboxMessages(_ctx, _mbId, msgs, nextCursor) {
        ingestedBatches.push(msgs);
        storedCursor = nextCursor;
        return { syncedCount: msgs.length, deduplicatedCount: 0, updatedPeopleIds: [], inbound: new Map() };
      },
    },
    resolveConnectToken: async () => 'tok_m365_r4',
    adapters: { m365: m365BadCheckpoint },
  };

  // Run two consecutive sweeps so normalizeSyncCursor is exercised on repeated identical lastSyncError too!
  const sweep1 = await runOrgMailboxSyncSweep(sweepDeps, 'org_m365_r4_p06');
  assert.equal(ingestedBatches[0].length, 0, '@removed entry must ingest 0 inbound emails');
  assert.equal(storedCursor.syncHealth, 'degraded');
  assert.equal(storedCursor.lastSyncError, 'm365_missing_delta_checkpoint');
  assert.ok(sweep1.failedMailboxIds.includes(mailboxId));

  const sweep2 = await runOrgMailboxSyncSweep(sweepDeps, 'org_m365_r4_p06');
  assert.equal(ingestedBatches[1].length, 0);
  assert.equal(
    storedCursor.syncHealth,
    'degraded',
    'repeated missing checkpoint must stay degraded and never flip healthy in normalizeSyncCursor',
  );
  assert.equal(storedCursor.lastSyncError, 'm365_missing_delta_checkpoint');
  assert.ok(sweep2.failedMailboxIds.includes(mailboxId));

  // Automated cadence dispatch on this mailbox stays blocked fail-closed
  const cadenceFx = makeUnitCadenceFixture(storedCursor);
  const cadenceRes = await advanceRepCadenceStep(cadenceFx.deps, ctx, cadenceFx.run.id, {
    scheduled: true,
    now,
    env: {},
  });
  assert.equal(cadenceRes.outcome, 'deferred_mailbox_unhealthy');
  assert.equal(cadenceRes.reason, 'mailbox_sync_unhealthy');
  assert.equal(cadenceFx.sent.length, 0);
  assert.equal(cadenceFx.claims.length, 0);
});

test('R3 P0-4A: runOrgMailboxSyncSweep preserves cleared pageToken on persistent HTTP 400 rather than re-injecting dead token', async () => {
  const persistedCursors = [];
  const degradedUpdates = [];
  const mockClient = {
    release() {},
    async query(sql, params) {
      const text = sql.replace(/\s+/g, ' ').trim();
      if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(text)) return { rows: [], rowCount: 0 };
      if (text.includes('UPDATE public.crm_mailboxes')) {
        degradedUpdates.push({ sql: text, params });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const gmail = new GmailWorkspaceAdapter({
    maxRetries: 0,
    retryBaseDelayMs: 0,
    fetch: async (url) => {
      const u = String(url);
      if (u.endsWith('/users/me/profile')) {
        return new Response(JSON.stringify({ emailAddress: 'rep@archway.example', historyId: '9999' }), { status: 200 });
      }
      if (u.includes('/users/me/messages?')) {
        return new Response(JSON.stringify({ error: { code: 400, message: 'Invalid pageToken' } }), { status: 400 });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const out = await runOrgMailboxSyncSweep(
    {
      pool: { connect: async () => mockClient },
      repo: {},
      phase2: {
        async listMailboxes() {
          return [
            {
              id: '01944444-3000-7000-8000-000000000599',
              provider: 'gmail',
              status: 'active',
              email_address: 'rep@archway.example',
              connect_binding_ref: 'connect:google/rep',
              privacy_tier: 'metadata_only',
              cursor_json: {
                historyId: '100',
                syncHealth: 'degraded',
                reconciliationRequired: true,
                gmailReconcilePending: true,
                reconciliationPageToken: 'tok_p3_expired',
                gmailReconcileNextPageToken: 'tok_p3_expired',
                pendingTargetHistoryId: '9100',
                gmailReconcileTargetHistoryId: '9100',
              },
            },
          ];
        },
        async ingestMailboxMessages(_ctx, mailboxId, _msgs, nextCursor) {
          persistedCursors.push({ mailboxId, nextCursor });
          return { syncedCount: 0, deduplicatedCount: 0, updatedPeopleIds: [], inbound: new Map() };
        },
      },
      resolveConnectToken: async () => 'tok_gmail_sweep',
      adapters: { gmail },
    },
    'org_expired_token_sweep',
  );

  assert.equal(out.mailboxesPolled, 1);
  assert.deepEqual(out.failedMailboxIds, ['01944444-3000-7000-8000-000000000599']);
  assert.equal(degradedUpdates.length, 0, 'cleared degraded cursor should be written via ingestMailboxMessages without re-merging stale DB cursor');
  assert.equal(persistedCursors.length, 1);
  assert.equal(persistedCursors[0].nextCursor.syncHealth, 'degraded');
  assert.equal(persistedCursors[0].nextCursor.reconciliationRequired, true);
  assert.equal('gmailReconcileNextPageToken' in persistedCursors[0].nextCursor, false);
  assert.equal('reconciliationPageToken' in persistedCursors[0].nextCursor, false);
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

test('Finding 2: runWorkerTickForOrg rotates deferred_mailbox_unhealthy runs via stalled without incrementing cadencesAdvanced or starving healthy mailboxes', async () => {
  const degradedMailboxId = '01944444-3000-7000-8000-000000000601';
  const healthyMailboxId = '01944444-3000-7000-8000-000000000602';
  const baseMs = Date.parse('2026-12-23T12:00:00.000Z');
  let clockMs = Date.parse('2026-12-23T16:30:00.000Z');

  // 20 older due cadences on the degraded mailbox + 1 newer due cadence on the healthy mailbox.
  const runs = Array.from({ length: 21 }, (_, idx) => {
    const isHealthy = idx === 20;
    const suffix = String(idx + 1).padStart(4, '0');
    return {
      id: `01944444-3000-7000-8000-00000001${suffix}`,
      cadence_slug: `cadence_${idx + 1}`,
      person_id: `01944444-3000-7000-8000-00000002${suffix}`,
      person_email: isHealthy ? 'healthy.lead@northstar.example' : `blocked.${idx + 1}@northstar.example`,
      mailbox_id: isHealthy ? healthyMailboxId : degradedMailboxId,
      deal_id: null,
      status: 'active',
      current_step: 0,
      started_at: new Date(baseMs - 60_000).toISOString(),
      next_run_at_ms: baseMs + idx * 1000,
      scheduler_polled_at_ms: null,
      is_due: true,
      steps_json: [{ delay_hours: 0, subject: 'Check in', body_text: 'Hi {{first_name}}' }],
    };
  });
  const runsById = new Map(runs.map((r) => [r.id, r]));
  const runsByPersonId = new Map(runs.map((r) => [r.person_id, r]));
  const mailboxCursors = new Map([
    [degradedMailboxId, { historyId: '100', syncHealth: 'degraded', lastSyncError: 'HTTP 503' }],
    [healthyMailboxId, { historyId: '500', syncHealth: 'healthy', lastHealthySyncAt: new Date().toISOString() }],
  ]);
  const sent = [];
  const stalledUpdates = [];

  const mockClient = {
    release() {},
    async query(sql, params = []) {
      const text = sql.replace(/\s+/g, ' ').trim();
      if (/^(BEGIN|COMMIT|ROLLBACK|SELECT set_config)/.test(text)) return { rows: [], rowCount: 0 };

      if (text.includes('WITH due AS NOT MATERIALIZED')) {
        const limit = Number(params[0] ?? 21);
        const active = runs
          .filter((r) => r.status === 'active')
          .map((r) => ({
            id: r.id,
            current_step: r.current_step,
            approval_check: false,
            priority: Math.max(r.scheduler_polled_at_ms ?? -Infinity, r.next_run_at_ms),
          }))
          .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
          .slice(0, limit);
        return { rows: active, rowCount: active.length };
      }

      if (text.includes('SET scheduler_polled_at = statement_timestamp()')) {
        const ids = params[0] ?? [];
        const steps = params[1] ?? [];
        stalledUpdates.push([...ids]);
        clockMs += 1000;
        for (let i = 0; i < ids.length; i += 1) {
          const r = runsById.get(ids[i]);
          if (r && r.status === 'active' && r.current_step === steps[i]) {
            r.scheduler_polled_at_ms = clockMs;
          }
        }
        return { rows: [], rowCount: ids.length };
      }

      if (text.includes('AS has_inbound_reply')) {
        const r = runsById.get(params[0]);
        return {
          rows: r
            ? [
                {
                  status: r.status,
                  current_step: r.current_step,
                  consent_state: 'granted',
                  has_inbound_reply: false,
                  mailbox_cursor_json: mailboxCursors.get(r.mailbox_id),
                },
              ]
            : [],
          rowCount: r ? 1 : 0,
        };
      }

      if (text.includes('FROM public.crm_cadence_runs WHERE id = $1')) {
        const r = runsById.get(params[0]);
        return { rows: r ? [{ ...r }] : [], rowCount: r ? 1 : 0 };
      }

      if (text.includes('FROM public.crm_people p')) {
        const r = runsByPersonId.get(params[0]);
        return {
          rows: r
            ? [
                {
                  id: r.person_id,
                  first_name: 'Buyer',
                  last_name: 'Test',
                  primary_email_norm: r.person_email,
                  consent_state: 'granted',
                  company_name: 'Northstar',
                },
              ]
            : [],
          rowCount: r ? 1 : 0,
        };
      }

      if (text.includes('INSERT INTO public.crm_cadence_dispatch_claims')) return { rows: [], rowCount: 1 };
      if (text.includes('UPDATE public.crm_cadence_dispatch_claims')) return { rows: [], rowCount: 1 };
      if (text.includes('UPDATE public.crm_cadence_runs') && text.includes('SET current_step = $2')) {
        const r = runsById.get(params[0]);
        if (r) {
          r.current_step = params[1];
          r.status = params[2];
          r.scheduler_polled_at_ms = null;
        }
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const deps = {
    pool: { connect: async () => mockClient },
    repo: {},
    phase2: {
      async listMailboxes() {
        return [];
      },
      async getCommercialEligibilityFlags(_ctx, personIds) {
        return Object.fromEntries(
          personIds.map((id) => [id, { is_existing_customer: false, has_open_critical_support: false }]),
        );
      },
      async getRecipientConsentAndDailyCount(_ctx, mailboxId) {
        return {
          personId: 'p',
          recipientConsentState: 'granted',
          dailySentCount: 0,
          mailbox: {
            id: mailboxId,
            provider: 'gmail',
            status: 'active',
            connect_binding_ref: `connect:google/${mailboxId}`,
            daily_send_cap: 100,
            email_address: mailboxId === healthyMailboxId ? 'healthy@archway.example' : 'degraded@archway.example',
            privacy_tier: 'metadata_only',
            cursor_json: mailboxCursors.get(mailboxId),
          },
        };
      },
      async ingestMailboxMessages() {
        return { syncedCount: 1, deduplicatedCount: 0, updatedPeopleIds: [], inbound: new Map() };
      },
    },
    resolveConnectToken: async () => 'tok_runner_test',
    adapters: {
      gmail: {
        provider: 'gmail',
        async sync(cursor) {
          return { messages: [], nextCursor: cursor };
        },
        async send(msg) {
          sent.push(msg);
          return { provider: 'gmail', externalMessageId: `gm_sent_${sent.length}`, threadId: 'thr_1' };
        },
      },
    },
  };
  const fakeEnterprise = {
    async sweepRetryableWebhookDeliveries() {
      return { attempted: 0, delivered: 0, failed: 0 };
    },
  };

  // Tick 1: all 20 runs in batch belong to the degraded mailbox -> cadencesAdvanced MUST stay 0, and all 20 rotate via stalled.
  const tick1 = await runWorkerTickForOrg(deps, fakeEnterprise, 'org_runner_starvation', 'secret');
  assert.equal(tick1.cadencesAdvanced, 0);
  assert.equal(sent.length, 0);
  assert.equal(stalledUpdates.length, 1);
  assert.equal(stalledUpdates[0].length, 20);

  // Tick 2: healthy mailbox cadence moves ahead of rotated degraded runs and dispatches cleanly without being starved.
  const tick2 = await runWorkerTickForOrg(deps, fakeEnterprise, 'org_runner_starvation', 'secret');
  assert.equal(tick2.cadencesAdvanced, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].toEmail, 'healthy.lead@northstar.example');
  assert.equal(runs[20].status, 'completed');
  assert.equal(runs.slice(0, 20).every((r) => r.status === 'active' && r.current_step === 0), true);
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

    // 6. Finding 3 live PG18: single-page drain_only recovery catches up via /users/me/history?startHistoryId=200
    //    and ingests an outage reply at historyId=250 BEFORE marking healthy, preventing a follow-up send.
    await t.test('live PG18 Finding 3: single-page drain recovery catches up on outage reply before marking healthy', async () => {
      const f3Ctx = {
        orgId: `org_${randomUUID()}`,
        actorId: 'rep_f3',
        actorKind: 'flow',
        sourceKind: 'api',
        role: 'admin',
      };
      await repo.applyConfigPack(f3Ctx, pack, { dryRun: false });
      const mb = await phase2.createMailbox(f3Ctx, {
        email_address: 'rep.f3@gmail-sync-test.example',
        provider: 'gmail',
        connect_binding_ref: 'connect:google/rep-f3',
        privacy_tier: 'full_content',
      });
      await phase2.ingestMailboxMessages(f3Ctx, String(mb.id), [], { historyId: '100', syncHealth: 'healthy' });

      const prospect = await repo.createRecord(f3Ctx, 'person', {
        first_name: 'Nora',
        primary_email_norm: `nora.${randomUUID()}@prospect.example`,
      });
      let failM1 = true;
      const f3Sends = [];
      const f3Gmail = new GmailWorkspaceAdapter({
        maxRetries: 0,
        retryBaseDelayMs: 0,
        fetch: async (targetUrl, init) => {
          const u = String(targetUrl);
          if (u.includes('/users/me/messages/send')) {
            const payload = JSON.parse(String(init?.body ?? '{}'));
            f3Sends.push(Buffer.from(payload.raw, 'base64url').toString('utf8'));
            return new Response(JSON.stringify({ id: 'gm_f3_out', threadId: 'thr_f3' }), { status: 200 });
          }
          if (u.includes('/users/me/history')) {
            const start = new URL(u).searchParams.get('startHistoryId');
            if (start === '100') {
              return new Response(
                JSON.stringify({
                  historyId: '200',
                  history: [{ messagesAdded: [{ message: { id: 'gm_f3_m1' } }] }],
                }),
                { status: 200 },
              );
            }
            if (start === '200') {
              return new Response(
                JSON.stringify({
                  historyId: '250',
                  history: [{ messagesAdded: [{ message: { id: 'gm_f3_outage_reply' } }] }],
                }),
                { status: 200 },
              );
            }
          }
          if (u.includes('/users/me/messages/gm_f3_m1')) {
            if (failM1) return new Response('503', { status: 503 });
            return new Response(
              JSON.stringify({
                id: 'gm_f3_m1',
                threadId: 'thr_f3_1',
                labelIds: ['INBOX'],
                snippet: 'Noise',
                internalDate: String(Date.now()),
                payload: {
                  headers: [
                    { name: 'From', value: 'digest@vendor.example' },
                    { name: 'To', value: 'rep.f3@gmail-sync-test.example' },
                    { name: 'Subject', value: 'Digest' },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          if (u.includes('/users/me/messages/gm_f3_outage_reply')) {
            return new Response(
              JSON.stringify({
                id: 'gm_f3_outage_reply',
                threadId: 'thr_f3_reply',
                labelIds: ['INBOX'],
                snippet: 'Replied during outage - please do not follow up',
                internalDate: String(Date.now()),
                payload: {
                  headers: [
                    { name: 'From', value: String(prospect.primary_email_norm) },
                    { name: 'To', value: 'rep.f3@gmail-sync-test.example' },
                    { name: 'Subject', value: 'Re: Follow up' },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          return new Response('not found', { status: 404 });
        },
      });
      const f3Deps = {
        pool,
        repo,
        phase2,
        resolveConnectToken: async () => 'tok_f3',
        adapters: { gmail: f3Gmail },
      };
      const run = await enrollRepCadence(f3Deps, f3Ctx, {
        cadence_slug: 'f3_drain_catchup',
        mailbox_id: String(mb.id),
        person_id: String(prospect.id),
        steps: [step],
      });

      const sw1 = await runOrgMailboxSyncSweep(f3Deps, f3Ctx.orgId);
      assert.equal(sw1.errors.length, 1);
      const deferred = await advanceRepCadenceStep(f3Deps, f3Ctx, String(run.id), { scheduled: true, env: {} });
      assert.equal(deferred.outcome, 'deferred_mailbox_unhealthy');

      // Recovery: drains gm_f3_m1 AND catches up 200->250 ingesting Nora's reply BEFORE flipping healthy.
      failM1 = false;
      const sw2 = await runOrgMailboxSyncSweep(f3Deps, f3Ctx.orgId);
      assert.equal(sw2.errors.length, 0);
      assert.equal(sw2.messagesSynced, 2);
      const afterCursor = (
        await withOrgReadQuery(pool, f3Ctx.orgId, 'SELECT cursor_json FROM public.crm_mailboxes WHERE id = $1', [mb.id])
      ).rows[0].cursor_json;
      assert.equal(afterCursor.historyId, '250');
      assert.equal(afterCursor.syncHealth, 'healthy');

      const afterAdv = await advanceRepCadenceStep(f3Deps, f3Ctx, String(run.id), { scheduled: true, env: {} });
      assert.equal(afterAdv.outcome, 'stopped_reply');
      assert.equal(f3Sends.length, 0);
    });

    // 7. Finding 2 live PG18: 20+ due cadences on one degraded mailbox rotate via stalled, keep cadencesAdvanced=0,
    //    and let healthy mailboxes in the same org advance on the next worker tick.
    await t.test('live PG18 Finding 2: runWorkerTickForOrg rotates deferred_mailbox_unhealthy runs without starving healthy mailboxes', async () => {
      const f2Ctx = {
        orgId: `org_${randomUUID()}`,
        actorId: 'rep_f2',
        actorKind: 'flow',
        sourceKind: 'api',
        role: 'admin',
      };
      await repo.applyConfigPack(f2Ctx, pack, { dryRun: false });

      const degradedMb = await phase2.createMailbox(f2Ctx, {
        email_address: 'degraded.rep@gmail-sync-test.example',
        provider: 'gmail',
        connect_binding_ref: 'connect:google/degraded',
      });
      await phase2.ingestMailboxMessages(f2Ctx, String(degradedMb.id), [], {
        historyId: '100',
        syncHealth: 'degraded',
        lastSyncError: 'Gmail detail 503',
      });
      const healthyMb = await phase2.createMailbox(f2Ctx, {
        email_address: 'healthy.rep@gmail-sync-test.example',
        provider: 'imap_smtp',
        connect_binding_ref: 'connect:imap/healthy',
      });

      const sent = [];
      const f2Deps = {
        pool,
        repo,
        phase2,
        resolveConnectToken: async () => undefined, // skip live Gmail sync during tick so degraded state persists
        adapters: {
          imap_smtp: {
            provider: 'imap_smtp',
            async sync(cursor) {
              return { messages: [], nextCursor: cursor };
            },
            async send(msg) {
              sent.push(msg);
              return { provider: 'imap_smtp', externalMessageId: `imap_sent_${sent.length}`, threadId: null };
            },
          },
        },
      };

      const blockedPerson = await repo.createRecord(f2Ctx, 'person', {
        first_name: 'Blocked',
        primary_email_norm: `blocked.${randomUUID()}@prospect.example`,
      });
      const healthyPerson = await repo.createRecord(f2Ctx, 'person', {
        first_name: 'Healthy',
        primary_email_norm: `healthy.${randomUUID()}@prospect.example`,
      });

      const seedBlocked = await enrollRepCadence(f2Deps, f2Ctx, {
        cadence_slug: 'degraded_backlog_0',
        mailbox_id: String(degradedMb.id),
        person_id: String(blockedPerson.id),
        steps: [step],
      });
      await withOrgWriteQuery(
        pool,
        f2Ctx.orgId,
        `UPDATE public.crm_cadence_runs SET next_run_at = now() - interval '2 hours' WHERE id = $1`,
        [seedBlocked.id],
      );
      await withOrgWriteQuery(
        pool,
        f2Ctx.orgId,
        `INSERT INTO public.crm_cadence_runs
           (org_id, cadence_slug, mailbox_id, person_id, steps_json, next_run_at, started_by)
         SELECT org_id, 'degraded_backlog_' || g, mailbox_id, person_id, steps_json,
                now() - interval '1 hour' + (g * interval '1 second'), started_by
         FROM public.crm_cadence_runs CROSS JOIN generate_series(1, 19) AS g
         WHERE id = $1`,
        [seedBlocked.id],
      );

      const healthyRun = await enrollRepCadence(f2Deps, f2Ctx, {
        cadence_slug: 'healthy_ready',
        mailbox_id: String(healthyMb.id),
        person_id: String(healthyPerson.id),
        steps: [step],
      });

      const enterprise = new CrmEnterpriseRepository(pool);
      const tick1 = await runWorkerTickForOrg(f2Deps, enterprise, f2Ctx.orgId, 'synthetic_secret');
      assert.equal(tick1.cadencesAdvanced, 0);
      assert.equal(sent.length, 0);
      const polledCount = (
        await withOrgReadQuery(
          pool,
          f2Ctx.orgId,
          'SELECT count(scheduler_polled_at)::int AS n FROM public.crm_cadence_runs WHERE mailbox_id = $1',
          [degradedMb.id],
        )
      ).rows[0].n;
      assert.equal(polledCount, 20, 'all 20 deferred runs on degraded mailbox must be rotated via scheduler_polled_at');

      const tick2 = await runWorkerTickForOrg(f2Deps, enterprise, f2Ctx.orgId, 'synthetic_secret');
      assert.equal(tick2.cadencesAdvanced, 1);
      assert.equal(sent.length, 1);
      assert.equal(sent[0].toEmail, healthyPerson.primary_email_norm);
      const healthyRow = (
        await withOrgReadQuery(pool, f2Ctx.orgId, 'SELECT status, current_step FROM public.crm_cadence_runs WHERE id = $1', [
          healthyRun.id,
        ])
      ).rows[0];
      assert.equal(healthyRow.status, 'completed');
      assert.equal(healthyRow.current_step, 1);
    });
  },
);
