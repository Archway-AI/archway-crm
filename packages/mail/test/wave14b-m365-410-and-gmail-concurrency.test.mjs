import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assessMailboxSyncHealth,
  DEFAULT_DETAIL_CONCURRENCY,
  fetchGmailBackfillPage,
  isM365ExpiredDeltaError,
  Microsoft365GraphAdapter,
} from '../dist/index.js';

describe('Wave 14B P1-06: M365 410 syncStateNotFound auto-recovery & Gmail bounded concurrency backfill', () => {
  it('detects HTTP 410 and Graph syncStateNotFound / resyncRequired error codes', () => {
    assert.equal(isM365ExpiredDeltaError(410, ''), true);
    assert.equal(
      isM365ExpiredDeltaError(400, JSON.stringify({ error: { code: 'syncStateNotFound', message: 'Expired' } })),
      true,
    );
    assert.equal(
      isM365ExpiredDeltaError(400, JSON.stringify({ error: { innerError: { code: 'resyncRequired' } } })),
      true,
    );
    assert.equal(isM365ExpiredDeltaError(500, 'Internal Server Error'), false);
  });

  it('recovers automatically from M365 410 syncStateNotFound in one tick without reusing the expired delta cursor', async () => {
    const seenUrls = [];
    const expiredTokenUrl =
      'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=expired_token_1';
    const freshDeltaLink =
      'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=fresh_token_2';
    const sentDeltaLink =
      'https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$deltatoken=sent_ok_1';

    const adapter = new Microsoft365GraphAdapter({
      now: () => new Date('2027-01-02T05:00:00.000Z'),
      fetch: async (url) => {
        const u = String(url);
        seenUrls.push(u);
        if (u.includes('expired_token_1')) {
          return new Response(
            JSON.stringify({
              error: {
                code: 'syncStateNotFound',
                message: 'The sync state generation is not found.',
              },
            }),
            { status: 410, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u.includes('/mailFolders/inbox/messages/delta')) {
          return new Response(
            JSON.stringify({
              '@odata.deltaLink': freshDeltaLink,
              value: [
                {
                  id: 'm365_recovered_1',
                  subject: 'Re: Contract ready',
                  from: { emailAddress: { address: 'buyer@northstar.io' } },
                  toRecipients: [{ emailAddress: { address: 'rep@acme.io' } }],
                  receivedDateTime: '2027-01-02T04:55:00.000Z',
                  conversationId: 'conv_rec_1',
                  internetMessageId: '<rec1@northstar.io>',
                  bodyPreview: 'Let us sign today.',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': sentDeltaLink,
            value: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const res = await adapter.sync(
      {
        deltaLink: expiredTokenUrl,
        inboxDeltaLink: expiredTokenUrl,
        sentDeltaLink,
        syncHealth: 'healthy',
      },
      { accessToken: 'tok_m365' },
    );

    assert.equal(res.deltaReset, true);
    assert.deepEqual(res.resetFolders, ['inbox']);
    assert.equal(res.reconciling, undefined);
    assert.equal(res.messages.length, 1);
    assert.equal(res.messages[0].externalMessageId, 'm365_recovered_1');
    assert.equal(res.nextCursor.inboxDeltaLink, freshDeltaLink);
    assert.equal(res.nextCursor.deltaLink, freshDeltaLink);
    assert.equal(res.nextCursor.sentDeltaLink, sentDeltaLink);
    assert.equal(res.nextCursor.syncHealth, 'healthy');
    assert.equal(res.nextCursor.m365DeltaResetCount, 1);
    assert.equal(res.nextCursor.lastDeltaResetAt, '2027-01-02T05:00:00.000Z');
    assert.equal(assessMailboxSyncHealth(res.nextCursor).healthy, true);

    // Tick 2 uses the fresh cursor and NEVER calls the expired cursor again
    seenUrls.length = 0;
    const res2 = await adapter.sync(res.nextCursor, { accessToken: 'tok_m365' });
    assert.equal(res2.deltaReset, undefined);
    assert.equal(seenUrls.some((u) => u.includes('expired_token_1')), false);
    assert.equal(seenUrls.some((u) => u.includes('fresh_token_2')), true);
  });

  it('persists cleared cursor and reconciling state when 410 recovery spans multiple pages or encounters transient errors, then recovers cleanly on tick 2 with zero duplicates', async () => {
    const expiredUrl =
      'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=old_expired';
    const nextPageUrl =
      'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=fresh_page_2';
    const finalDeltaUrl =
      'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=fresh_final';
    const seenUrls = [];

    const adapter = new Microsoft365GraphAdapter({
      now: () => new Date('2027-01-02T06:00:00.000Z'),
      fetch: async (url) => {
        const u = String(url);
        seenUrls.push(u);
        if (u.includes('old_expired')) {
          return new Response(
            JSON.stringify({ error: { code: 'syncStateNotFound', message: 'Sync state expired' } }),
            { status: 410, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u.includes('fresh_page_2')) {
          return new Response(
            JSON.stringify({
              '@odata.deltaLink': finalDeltaUrl,
              value: [
                {
                  id: 'm365_p2_msg',
                  subject: 'Page 2 reply',
                  from: { emailAddress: { address: 'buyer@northstar.io' } },
                  toRecipients: [{ emailAddress: { address: 'rep@acme.io' } }],
                  receivedDateTime: '2027-01-02T05:59:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (u.includes('/mailFolders/inbox/messages/delta')) {
          return new Response(
            JSON.stringify({
              '@odata.nextLink': nextPageUrl,
              value: [
                {
                  id: 'm365_p1_msg',
                  subject: 'Page 1 reply',
                  from: { emailAddress: { address: 'buyer@northstar.io' } },
                  toRecipients: [{ emailAddress: { address: 'rep@acme.io' } }],
                  receivedDateTime: '2027-01-02T05:58:00.000Z',
                },
                {
                  id: 'm365_p1_extra_triggers_truncation',
                  subject: 'Overflow item',
                  from: { emailAddress: { address: 'buyer@northstar.io' } },
                  toRecipients: [{ emailAddress: { address: 'rep@acme.io' } }],
                  receivedDateTime: '2027-01-02T05:57:00.000Z',
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/sent-ok',
            value: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    // Tick 1: maxMessages = 1 forces pagination mid-recovery
    const tick1 = await adapter.sync(
      { deltaLink: expiredUrl, inboxDeltaLink: expiredUrl },
      { accessToken: 'tok_m365', maxMessages: 1 },
    );
    assert.equal(tick1.deltaReset, true);
    assert.equal(tick1.reconciling, true);
    assert.equal(tick1.nextCursor.inboxDeltaLink, undefined, 'expired inboxDeltaLink must be wiped');
    assert.equal(tick1.nextCursor.deltaLink, undefined, 'expired deltaLink must be wiped');
    assert.equal(tick1.nextCursor.reconciling, true);
    assert.equal(tick1.nextCursor.m365ReconcilePending, true);
    assert.equal(tick1.nextCursor.syncHealth, 'degraded');
    const health1 = assessMailboxSyncHealth(tick1.nextCursor);
    assert.equal(health1.healthy, false);
    assert.equal(health1.code, 'm365_reconcile_incomplete');

    // Tick 2: completes recovery with maxMessages = 10
    seenUrls.length = 0;
    const tick2 = await adapter.sync(tick1.nextCursor, { accessToken: 'tok_m365', maxMessages: 10 });
    assert.equal(seenUrls.some((u) => u.includes('old_expired')), false, 'Tick 2 must NEVER reuse expired cursor');
    assert.equal(tick2.reconciling, undefined);
    assert.equal(tick2.nextCursor.inboxDeltaLink, finalDeltaUrl);
    assert.equal(tick2.nextCursor.syncHealth, 'healthy');
    assert.equal(tick2.nextCursor.m365ReconcilePending, undefined);
    assert.equal(assessMailboxSyncHealth(tick2.nextCursor).healthy, true);

    // Also verify transient 503 immediately after 410 still wipes expired cursor so Tick 2 recovers
    let attempt = 0;
    const flakyAdapter = new Microsoft365GraphAdapter({
      now: () => new Date('2027-01-02T07:00:00.000Z'),
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('old_expired')) {
          return new Response(JSON.stringify({ error: { code: 'syncStateNotFound' } }), { status: 410 });
        }
        if (u.includes('/mailFolders/inbox/messages/delta')) {
          attempt += 1;
          if (attempt === 1) {
            return new Response('Graph temporarily unavailable', { status: 503 });
          }
          return new Response(JSON.stringify({ '@odata.deltaLink': finalDeltaUrl, value: [] }), { status: 200 });
        }
        return new Response(JSON.stringify({ '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/sent-ok', value: [] }), { status: 200 });
      },
    });
    const flakyTick1 = await flakyAdapter.sync(
      { deltaLink: expiredUrl, inboxDeltaLink: expiredUrl },
      { accessToken: 'tok_m365' },
    );
    assert.equal(flakyTick1.deltaReset, true);
    assert.equal(flakyTick1.reconciling, true);
    assert.equal(flakyTick1.nextCursor.inboxDeltaLink, undefined);
    assert.equal(assessMailboxSyncHealth(flakyTick1.nextCursor).healthy, false);

    const flakyTick2 = await flakyAdapter.sync(flakyTick1.nextCursor, { accessToken: 'tok_m365' });
    assert.equal(flakyTick2.nextCursor.inboxDeltaLink, finalDeltaUrl);
    assert.equal(flakyTick2.nextCursor.syncHealth, 'healthy');
    assert.equal(assessMailboxSyncHealth(flakyTick2.nextCursor).healthy, true);
  });

  it('fetches 100 Gmail backfill message details with bounded concurrency <= 5, deterministic order, and timeout signal', async () => {
    assert.equal(DEFAULT_DETAIL_CONCURRENCY, 5);
    let inFlight = 0;
    let peakInFlight = 0;
    let signalsSeen = 0;
    const total = 100;
    const stubs = Array.from({ length: total }, (_, i) => ({
      id: `gm_msg_${String(i).padStart(3, '0')}`,
      threadId: `th_${i}`,
    }));

    const startMs = performance.now();
    const page = await fetchGmailBackfillPage({
      accessToken: 'tok_gmail',
      anchorAt: '2027-01-01T00:00:00.000Z',
      sinceAt: '2025-01-01T00:00:00.000Z',
      maxResults: 100,
      privacyTier: 'subject_and_metadata',
      fetchImpl: async (url, init) => {
        if (init?.signal) signalsSeen += 1;
        const s = String(url);
        if (s.includes('/users/me/messages?')) {
          return new Response(JSON.stringify({ messages: stubs, nextPageToken: 'pg_next' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 15));
          const id = s.split('/users/me/messages/')[1].split('?')[0];
          return new Response(
            JSON.stringify({
              id,
              threadId: `th_${id}`,
              labelIds: ['INBOX'],
              internalDate: String(Date.parse('2025-06-15T12:00:00.000Z')),
              payload: {
                headers: [
                  { name: 'From', value: `${id}@customer.example` },
                  { name: 'To', value: 'rep@acme.example' },
                  { name: 'Subject', value: `Message ${id}` },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        } finally {
          inFlight -= 1;
        }
      },
    });
    const elapsedMs = performance.now() - startMs;

    assert.equal(page.messages.length, total);
    assert.equal(page.scannedCount, total);
    assert.equal(page.nextPageToken, 'pg_next');
    assert.equal(page.rateLimitedUntil, null);
    assert.equal(signalsSeen, total + 1, 'every list and detail request must attach AbortSignal.timeout');
    assert.ok(peakInFlight >= 2 && peakInFlight <= 5, `expected bounded concurrency in [2..5], got peak=${peakInFlight}`);
    assert.ok(
      elapsedMs < 1100,
      `expected bounded concurrent fetch of 100x15ms to beat sequential 1500ms, got ${Math.round(elapsedMs)}ms`,
    );
    // Order must stay strictly deterministic matching list stub order
    assert.equal(page.messages[0].externalMessageId, 'gm_msg_000');
    assert.equal(page.messages[99].externalMessageId, 'gm_msg_099');
  });
});
