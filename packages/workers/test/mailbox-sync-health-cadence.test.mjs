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
  enrollRepCadence,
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
    [healthyMailboxId, { historyId: '500', syncHealth: 'healthy' }],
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
