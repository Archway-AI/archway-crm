import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { assessMailboxSyncHealth, Microsoft365GraphAdapter } from '@archwayai/crm-mail';
import {
  advanceRepCadenceStep,
  DEFAULT_SUBSCRIPTION_RECONCILE_INTERVAL_MS,
  resetSubscriptionReconcileThrottle,
  runOrgMailboxBackfillTick,
  runOrgMailboxSyncSweep,
  runWorkerTickForOrg,
  shouldRunSubscriptionReconcile,
} from '../dist/index.js';

describe('Wave 14B P1-06: Worker M365 410 recovery deferral & backfill time-budget isolation', () => {
  it('M365 410 syncStateNotFound clears expired cursor, defers cadence outreach fail-closed during recovery, and recovers cleanly on tick 2', async () => {
    const expiredDelta =
      'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=stale_410';
    const nextPage =
      'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=fresh_p2';
    const freshDelta =
      'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=fresh_ok';
    const mailboxId = '01950000-0000-7000-8000-000000000410';
    const orgId = 'org_m365_410';
    const seenUrls = [];
    let currentCursor = {
      deltaLink: expiredDelta,
      inboxDeltaLink: expiredDelta,
      syncHealth: 'healthy',
    };
    const persistedMessageIds = new Set();
    let maxMessagesThisTick = 1;

    const baseAdapter = new Microsoft365GraphAdapter({
      now: () => new Date('2027-01-02T08:00:00.000Z'),
      fetch: async (url) => {
        const u = String(url);
        seenUrls.push(u);
        if (u.includes('stale_410')) {
          return new Response(
            JSON.stringify({ error: { code: 'syncStateNotFound', message: 'Expired sync token' } }),
            { status: 410 },
          );
        }
        if (u.includes('fresh_p2')) {
          return new Response(
            JSON.stringify({
              '@odata.deltaLink': freshDelta,
              value: [
                {
                  id: 'msg_rec_2',
                  subject: 'Second recovered message',
                  from: { emailAddress: { address: 'lead@prospect.io' } },
                  toRecipients: [{ emailAddress: { address: 'rep@acme.io' } }],
                  receivedDateTime: '2027-01-02T07:55:00.000Z',
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (u.includes('/mailFolders/inbox/messages/delta')) {
          return new Response(
            JSON.stringify({
              '@odata.nextLink': nextPage,
              value: [
                {
                  id: 'msg_rec_1',
                  subject: 'First recovered message',
                  from: { emailAddress: { address: 'lead@prospect.io' } },
                  toRecipients: [{ emailAddress: { address: 'rep@acme.io' } }],
                  receivedDateTime: '2027-01-02T07:50:00.000Z',
                },
                {
                  id: 'msg_rec_1b',
                  subject: 'Overflow triggers continuation',
                  from: { emailAddress: { address: 'lead@prospect.io' } },
                  toRecipients: [{ emailAddress: { address: 'rep@acme.io' } }],
                  receivedDateTime: '2027-01-02T07:51:00.000Z',
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/sent-fresh',
            value: [],
          }),
          { status: 200 },
        );
      },
    });

    const adapter = {
      provider: 'm365',
      sync: (cursor, opts) => baseAdapter.sync(cursor, { ...opts, maxMessages: maxMessagesThisTick }),
      send: baseAdapter.send.bind(baseAdapter),
    };

    const mockDeps = {
      pool: null,
      adapters: { m365: adapter },
      resolveConnectToken: async () => 'tok_m365',
      phase2: {
        listMailboxes: async () => [
          {
            id: mailboxId,
            provider: 'm365',
            status: 'active',
            email_address: 'rep@acme.io',
            privacy_tier: 'subject_and_metadata',
            connect_binding_ref: 'connect:m365/rep',
            cursor_json: currentCursor,
          },
        ],
        ingestMailboxMessages: async (_actor, _mbId, msgs, nextCursor) => {
          let syncedCount = 0;
          let deduplicatedCount = 0;
          for (const m of msgs) {
            if (persistedMessageIds.has(m.externalMessageId)) {
              deduplicatedCount += 1;
            } else {
              persistedMessageIds.add(m.externalMessageId);
              syncedCount += 1;
            }
          }
          if (nextCursor) currentCursor = nextCursor;
          return { syncedCount, deduplicatedCount, updatedPeopleIds: [], inbound: new Map() };
        },
      },
    };

    // Tick 1: hits 410 -> clears expired delta cursor, starts fresh sync, pauses mid-recovery
    const sweep1 = await runOrgMailboxSyncSweep(mockDeps, orgId);
    assert.equal(sweep1.mailboxesPolled, 1);
    assert.ok(sweep1.failedMailboxIds.includes(mailboxId), 'reconciling mailbox must be marked unhealthy for cadence gating');
    assert.equal(currentCursor.inboxDeltaLink, undefined, 'expired cursor must not remain persisted');
    assert.equal(currentCursor.reconciling, true);
    assert.equal(currentCursor.m365ReconcilePending, true);
    assert.equal(assessMailboxSyncHealth(currentCursor).healthy, false);

    // Cadence advance MUST defer fail-closed while reconciling
    const cadencePool = {
      connect: async () => ({
        query: async (sql) => {
          const text = String(sql);
          if (text.includes('FROM public.crm_cadence_runs')) {
            return {
              rows: [
                {
                  id: '01950000-0000-7000-8000-000000000999',
                  org_id: orgId,
                  cadence_slug: 'outbound_q1',
                  mailbox_id: mailboxId,
                  person_id: '01950000-0000-7000-8000-000000000111',
                  deal_id: null,
                  status: 'active',
                  current_step: 0,
                  steps_json: [{ subject: 'Check in', body_text: 'Hello', delay_hours: 0 }],
                  started_at: '2027-01-01T00:00:00.000Z',
                  next_run_at: '2027-01-01T00:00:00.000Z',
                  is_due: true,
                  variant_key: 'A',
                  origin_actor_type: 'human',
                },
              ],
            };
          }
          if (text.includes('FROM public.crm_people')) {
            return {
              rows: [
                {
                  id: '01950000-0000-7000-8000-000000000111',
                  first_name: 'Pat',
                  last_name: 'Lee',
                  primary_email_norm: 'pat@prospect.io',
                  consent_state: 'granted',
                  company_name: 'Prospect Co',
                  is_email_suppressed: false,
                },
              ],
            };
          }
          if (text.includes('FROM public.crm_mailboxes')) {
            return {
              rows: [
                {
                  id: mailboxId,
                  provider: 'm365',
                  status: 'active',
                  email_address: 'rep@acme.io',
                  privacy_tier: 'subject_and_metadata',
                  daily_send_cap: 100,
                  cursor_json: currentCursor,
                  connect_binding_ref: 'connect:m365/rep',
                },
              ],
            };
          }
          return { rows: [] };
        },
        release: () => {},
      }),
    };
    const cadenceRes = await advanceRepCadenceStep(
      {
        ...mockDeps,
        pool: cadencePool,
        phase2: {
          ...mockDeps.phase2,
          getCommercialEligibilityFlags: async () => ({
            '01950000-0000-7000-8000-000000000111': {
              is_existing_customer: false,
              has_open_critical_support: false,
            },
          }),
          getRecipientConsentAndDailyCount: async () => ({
            mailbox: {
              id: mailboxId,
              provider: 'm365',
              status: 'active',
              email_address: 'rep@acme.io',
              privacy_tier: 'subject_and_metadata',
              daily_send_cap: 100,
              cursor_json: currentCursor,
              connect_binding_ref: 'connect:m365/rep',
            },
            dailySentCount: 0,
            personId: '01950000-0000-7000-8000-000000000111',
            recipientConsentState: 'granted',
          }),
        },
      },
      { orgId, actorId: 'worker', actorKind: 'flow', sourceKind: 'flow', role: 'admin' },
      '01950000-0000-7000-8000-000000000999',
      {
        scheduled: true,
        blockedMailboxIds: new Set(sweep1.failedMailboxIds),
      },
    );
    assert.equal(cadenceRes.outcome, 'deferred_mailbox_unhealthy');

    // Tick 2: recovers cleanly with fresh delta link and zero duplicates
    seenUrls.length = 0;
    maxMessagesThisTick = 10;
    const sweep2 = await runOrgMailboxSyncSweep(mockDeps, orgId);
    assert.equal(sweep2.errors.length, 0);
    assert.equal(sweep2.failedMailboxIds.length, 0);
    assert.equal(seenUrls.some((u) => u.includes('stale_410')), false, 'Tick 2 must never touch expired cursor');
    assert.equal(currentCursor.inboxDeltaLink, freshDelta);
    assert.equal(currentCursor.syncHealth, 'healthy');
    assert.equal(currentCursor.reconciling, undefined);
    assert.equal(assessMailboxSyncHealth(currentCursor).healthy, true);
    assert.equal(persistedMessageIds.size, 3);
  });

  it('enforces strict per-tick wall-clock time budget in runOrgMailboxBackfillTick and yields job back to queued without starving realtime worker ticks', async () => {
    const orgId = 'org_bf_budget';
    const mailboxId = '01950000-0000-7000-8000-000000000500';
    const jobId = '01950000-0000-7000-8000-000000000501';

    let jobState = {
      id: jobId,
      org_id: orgId,
      mailbox_id: mailboxId,
      provider: 'gmail',
      status: 'running',
      window_days: 90,
      anchor_at: '2027-01-01T00:00:00.000Z',
      since_at: '2026-10-03T00:00:00.000Z',
      max_messages: 5000,
      checkpoint_json: { provider: 'gmail', pageToken: null },
      pages_processed: 0,
      messages_scanned: 0,
      messages_imported: 0,
      messages_deduped: 0,
      contacts_matched: 0,
      retry_after_at: null,
      last_error: null,
      started_at: '2027-01-02T00:00:00.000Z',
      completed_at: null,
      created_by: 'founder',
      created_at: '2027-01-02T00:00:00.000Z',
      updated_at: '2027-01-02T00:00:00.000Z',
    };
    const checkpoints = [];

    const mockPool = {
      connect: async () => ({
        query: async (sql, params) => {
          const text = String(sql);
          if (text.includes('FROM public.crm_mailbox_backfill_jobs') && text.includes('FOR UPDATE SKIP LOCKED')) {
            return { rows: [jobState] };
          }
          if (text.includes('UPDATE public.crm_mailbox_backfill_jobs')) {
            // Claim or checkpoint ($3=pagesDelta, $4=scanned, $5=imported, $8=checkpointJson, $11=nextStatus)
            if (text.includes('pages_processed = pages_processed +')) {
              const nextStatus = params[10];
              jobState = {
                ...jobState,
                pages_processed: jobState.pages_processed + Number(params[2] ?? 0),
                messages_scanned: jobState.messages_scanned + Number(params[3] ?? 0),
                messages_imported: jobState.messages_imported + Number(params[4] ?? 0),
                checkpoint_json: JSON.parse(String(params[7] ?? '{}')),
                status: String(nextStatus),
              };
              checkpoints.push({ status: jobState.status, pages: jobState.pages_processed });
            }
            return { rows: [jobState] };
          }
          return { rows: [] };
        },
        release: () => {},
      }),
    };

    let fakeNowMs = 0;
    let listCalls = 0;
    const backfillFetch = async (url) => {
      const s = String(url);
      if (s.includes('/users/me/messages?')) {
        listCalls += 1;
        // Simulate each page taking 1,200ms -> 2nd page exceeds 2,000ms budget!
        fakeNowMs += 1_200;
        return new Response(
          JSON.stringify({
            nextPageToken: `pg_${listCalls + 1}`,
            messages: [
              {
                id: `bf_msg_${listCalls}`,
                from: 'old@customer.io',
                to: ['rep@acme.io'],
                subject: `Historical ${listCalls}`,
                internalDate: String(Date.parse('2026-11-01T12:00:00.000Z')),
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const tick = await runOrgMailboxBackfillTick(
      {
        pool: mockPool,
        resolveConnectToken: async () => 'tok_gmail',
        phase2: {
          getMailbox: async () => ({
            id: mailboxId,
            provider: 'gmail',
            status: 'active',
            privacy_tier: 'subject_and_metadata',
            connect_binding_ref: 'connect:google/rep',
          }),
          ingestMailboxMessages: async () => ({
            syncedCount: 1,
            deduplicatedCount: 0,
            updatedPeopleIds: [],
            inbound: new Map(),
          }),
        },
      },
      orgId,
      {
        maxPagesPerTick: 10,
        maxMessagesPerTick: 500,
        maxTickDurationMs: 2_000,
        monotonicNowMs: () => fakeNowMs,
        fetchImpl: backfillFetch,
      },
    );

    assert.equal(tick.jobsProcessed, 1);
    assert.equal(tick.pagesProcessed, 2, 'should stop after 2400ms exceeds 2000ms budget instead of running all 10 pages');
    assert.equal(tick.timeBudgetExceeded, true);
    assert.equal(tick.job?.status, 'queued', 'job must yield cleanly back to queued for next tick');
    assert.equal(listCalls, 2);

    // Verify runWorkerTickForOrg runs realtime mailbox sync BEFORE historical backfill
    const order = [];
    const runnerPool = {
      connect: async () => ({
        query: async (sql) => {
          const text = String(sql);
          if (text.includes('FROM public.crm_mailbox_backfill_jobs')) {
            order.push('backfill_claim');
          }
          return { rows: [] };
        },
        release: () => {},
      }),
    };
    const summary = await runWorkerTickForOrg(
      {
        pool: runnerPool,
        phase2: {
          listMailboxes: async () => {
            order.push('realtime_mailbox_sync');
            return [];
          },
        },
      },
      {
        sweepRetryableWebhookDeliveries: async () => {
          order.push('realtime_webhooks');
          return { attempted: 0, delivered: 0, failed: 0 };
        },
      },
      orgId,
      'test_secret_32_bytes_minimum_length',
      { backfillMaxTickDurationMs: 2_000 },
    );
    assert.equal(summary.orgId, orgId);
    const syncIdx = order.indexOf('realtime_mailbox_sync');
    const backfillIdx = order.indexOf('backfill_claim');
    assert.ok(syncIdx >= 0 && backfillIdx > syncIdx, `expected realtime mailbox sync before backfill, got order=${JSON.stringify(order)}`);
  });

  it('reconciles effective-dated subscriptions under interval guard and immediately on UTC day rollover', async () => {
    resetSubscriptionReconcileThrottle();
    const orgId = 'org_sub_reconcile_guard';

    // Pure guard behavior
    assert.equal(shouldRunSubscriptionReconcile(undefined, 1_000, '2027-02-28'), true);
    assert.equal(
      shouldRunSubscriptionReconcile({ atMs: 1_000, asOfDate: '2027-02-28' }, 1_000 + 60_000, '2027-02-28'),
      false,
    );
    assert.equal(
      shouldRunSubscriptionReconcile(
        { atMs: 1_000, asOfDate: '2027-02-28' },
        1_000 + DEFAULT_SUBSCRIPTION_RECONCILE_INTERVAL_MS,
        '2027-02-28',
      ),
      true,
    );
    // Day rollover triggers immediately even 1ms later
    assert.equal(
      shouldRunSubscriptionReconcile({ atMs: 1_000, asOfDate: '2027-02-28' }, 1_001, '2027-03-01'),
      true,
    );

    let subReconcileQueries = 0;
    const subPool = {
      connect: async () => ({
        query: async (sql) => {
          const text = String(sql);
          if (text.includes('FROM public.crm_subscriptions s') && text.includes('FOR UPDATE OF s SKIP LOCKED')) {
            subReconcileQueries += 1;
          }
          return { rows: [] };
        },
        release: () => {},
      }),
    };
    const deps = {
      pool: subPool,
      phase2: { listMailboxes: async () => [] },
    };
    const enterprise = {
      sweepRetryableWebhookDeliveries: async () => ({ attempted: 0, delivered: 0, failed: 0 }),
    };

    const baseMs = Date.parse('2027-02-28T23:55:00.000Z');
    // Tick 1 (first run): executes reconciliation
    await runWorkerTickForOrg(deps, enterprise, orgId, 'secret_32_bytes_minimum_length_1234', {
      subscriptionReconcileNowMs: () => baseMs,
    });
    assert.equal(subReconcileQueries, 1);

    // Tick 2 (2 minutes later, same UTC day): skipped by 15m interval guard
    await runWorkerTickForOrg(deps, enterprise, orgId, 'secret_32_bytes_minimum_length_1234', {
      subscriptionReconcileNowMs: () => baseMs + 120_000,
    });
    assert.equal(subReconcileQueries, 1);

    // Tick 3 (6 minutes later, crossed 00:00 UTC into 2027-03-01): runs immediately on UTC day rollover!
    await runWorkerTickForOrg(deps, enterprise, orgId, 'secret_32_bytes_minimum_length_1234', {
      subscriptionReconcileNowMs: () => baseMs + 360_000,
    });
    assert.equal(subReconcileQueries, 2);
  });

  it('Wave 15B P1-4: enforces 2,000ms deadline inside large 100-ID Gmail detail fetch (concurrency 5, 500ms/batch), checkpoints pending IDs without advancing pageToken, and resumes cleanly with zero duplicates', async () => {
    const orgId = 'org_bf_w15b_p14';
    const mailboxId = '01950000-0000-7000-8000-000000000510';
    const jobId = '01950000-0000-7000-8000-000000000511';
    const allIds = Array.from({ length: 100 }, (_, i) => `gm_id_${String(i + 1).padStart(3, '0')}`);

    let jobState = {
      id: jobId,
      org_id: orgId,
      mailbox_id: mailboxId,
      provider: 'gmail',
      status: 'queued',
      window_days: 90,
      anchor_at: '2027-01-01T00:00:00.000Z',
      since_at: '2026-10-03T00:00:00.000Z',
      max_messages: 5000,
      checkpoint_json: { provider: 'gmail', pageToken: null },
      pages_processed: 0,
      messages_scanned: 0,
      messages_imported: 0,
      messages_deduped: 0,
      contacts_matched: 0,
      retry_after_at: null,
      last_error: null,
      started_at: '2027-01-02T00:00:00.000Z',
      completed_at: null,
      created_by: 'founder',
      created_at: '2027-01-02T00:00:00.000Z',
      updated_at: '2027-01-02T00:00:00.000Z',
    };

    const mockPool = {
      connect: async () => ({
        query: async (sql, params) => {
          const text = String(sql);
          if (text.includes('FROM public.crm_mailbox_backfill_jobs') && text.includes('FOR UPDATE SKIP LOCKED')) {
            if (jobState.status === 'completed') return { rows: [] };
            return { rows: [jobState] };
          }
          if (text.includes('UPDATE public.crm_mailbox_backfill_jobs')) {
            if (text.includes('pages_processed = pages_processed +')) {
              jobState = {
                ...jobState,
                pages_processed: jobState.pages_processed + Number(params[2] ?? 0),
                messages_scanned: jobState.messages_scanned + Number(params[3] ?? 0),
                messages_imported: jobState.messages_imported + Number(params[4] ?? 0),
                messages_deduped: jobState.messages_deduped + Number(params[5] ?? 0),
                checkpoint_json: JSON.parse(String(params[7] ?? '{}')),
                status: String(params[10]),
              };
            }
            return { rows: [jobState] };
          }
          return { rows: [] };
        },
        release: () => {},
      }),
    };

    const importedIds = new Set();
    let totalDetailFetches = 0;
    let totalListFetches = 0;
    let duplicateIngestAttempts = 0;

    let fakeNowMs = 0;
    let inBatchCount = 0;
    const backfillFetch = async (url) => {
      const s = String(url);
      if (s.includes('/users/me/messages?')) {
        totalListFetches += 1;
        return new Response(
          JSON.stringify({
            nextPageToken: null,
            messages: allIds.map((id) => ({ id })),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      const match = /\/users\/me\/messages\/([^?]+)/.exec(s);
      if (match) {
        totalDetailFetches += 1;
        const msgId = decodeURIComponent(match[1]);
        // Simulate concurrency-5 batch taking 500ms total per batch (100ms per call across 5 parallel calls = 500ms/batch)
        inBatchCount += 1;
        if (inBatchCount === 5) {
          fakeNowMs += 500;
          inBatchCount = 0;
        }
        return new Response(
          JSON.stringify({
            id: msgId,
            threadId: `thr_${msgId}`,
            internalDate: String(Date.parse('2026-11-15T12:00:00.000Z')),
            labelIds: ['INBOX'],
            payload: {
              headers: [
                { name: 'From', value: 'buyer@customer.example' },
                { name: 'To', value: 'rep@acme.example' },
                { name: 'Subject', value: `Message ${msgId}` },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    };

    const deps = {
      pool: mockPool,
      resolveConnectToken: async () => 'tok_gmail_w15b',
      phase2: {
        getMailbox: async () => ({
          id: mailboxId,
          provider: 'gmail',
          status: 'active',
          privacy_tier: 'subject_and_metadata',
          connect_binding_ref: 'connect:google/rep',
        }),
        ingestMailboxMessages: async (_actor, _mbId, msgs) => {
          let syncedCount = 0;
          let deduplicatedCount = 0;
          for (const m of msgs) {
            if (importedIds.has(m.externalMessageId)) {
              deduplicatedCount += 1;
              duplicateIngestAttempts += 1;
            } else {
              importedIds.add(m.externalMessageId);
              syncedCount += 1;
            }
          }
          return { syncedCount, deduplicatedCount, updatedPeopleIds: [], inbound: new Map() };
        },
      },
    };

    // Tick 1: starts at t=0 with 2,000ms budget -> fetches 4 batches of 5 = 20 messages in 2,000ms (NOT 10,000ms!)
    const tick1 = await runOrgMailboxBackfillTick(deps, orgId, {
      maxPagesPerTick: 5,
      maxMessagesPerTick: 250,
      maxTickDurationMs: 2_000,
      monotonicNowMs: () => fakeNowMs,
      fetchImpl: backfillFetch,
    });

    assert.equal(tick1.elapsedMs, 2_000, 'must stop at 2,000ms budget instead of 10,000ms');
    assert.equal(tick1.budget_exceeded, true);
    assert.equal(tick1.timeBudgetExceeded, true);
    assert.equal(tick1.messagesImported, 20);
    assert.equal(tick1.job?.status, 'queued');
    assert.equal(tick1.job?.checkpoint_json.pageToken, null, 'must NOT advance pageToken while IDs remain');
    assert.equal(tick1.job?.checkpoint_json.pending_message_ids.length, 80);
    assert.equal(totalListFetches, 1);

    // Subsequent ticks drain all remaining 80 IDs (4 more ticks x 20 msgs = 80) without re-listing page 1
    let ticks = 1;
    while (jobState.status !== 'completed' && ticks < 10) {
      ticks += 1;
      const tickStart = fakeNowMs;
      const tick = await runOrgMailboxBackfillTick(deps, orgId, {
        maxPagesPerTick: 5,
        maxMessagesPerTick: 250,
        maxTickDurationMs: 2_000,
        monotonicNowMs: () => fakeNowMs,
        fetchImpl: backfillFetch,
      });
      assert.ok(fakeNowMs - tickStart <= 2_000, `tick ${ticks} must respect 2,000ms budget`);
      if (jobState.status !== 'completed') {
        assert.equal(tick.budget_exceeded, true);
      }
    }

    assert.equal(ticks, 5, '100 IDs at 20 IDs per 2,000ms tick completes in exactly 5 ticks');
    assert.equal(jobState.status, 'completed');
    assert.equal(importedIds.size, 100);
    assert.equal(totalDetailFetches, 100);
    assert.equal(totalListFetches, 1, 'resumed partial page ticks must not re-list Gmail page');
    assert.equal(duplicateIngestAttempts, 0, 'zero duplicate messages imported across partial-page resumes');
    assert.deepEqual(jobState.checkpoint_json.pending_message_ids, []);
  });
});
