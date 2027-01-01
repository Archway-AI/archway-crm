import assert from 'node:assert/strict';
import test from 'node:test';
import { assessMailboxSyncHealth, GmailWorkspaceAdapter } from '../dist/index.js';

function gmailDetailResponse({ id, threadId = `thr_${id}`, from, to = 'rep@archway.io', subject, snippet = '', labels = ['INBOX'] }) {
  return new Response(
    JSON.stringify({
      id,
      threadId,
      labelIds: labels,
      snippet,
      internalDate: String(Date.parse('2026-12-23T15:00:00Z')),
      payload: {
        headers: [
          { name: 'From', value: from },
          { name: 'To', value: to },
          { name: 'Subject', value: subject },
        ],
      },
    }),
    { status: 200 },
  );
}

test('Gmail sync reproduces Astra 6.3 scenario: preserves historyId=100, pendingMessageIds, and historyPageToken on 503, then recovers both pages and advances to 200', async () => {
  let page1DetailFail = true;
  const requestedUrls = [];

  const gmail = new GmailWorkspaceAdapter({
    maxRetries: 2,
    retryBaseDelayMs: 0,
    now: () => new Date('2026-12-23T16:00:00.000Z'),
    fetch: async (url) => {
      const u = String(url);
      requestedUrls.push(u);

      if (u.includes('/users/me/history') && !u.includes('pageToken=')) {
        return new Response(
          JSON.stringify({
            historyId: '200',
            nextPageToken: 'page2',
            history: [{ messagesAdded: [{ message: { id: 'msg_page1', threadId: 'thr_1' } }] }],
          }),
          { status: 200 },
        );
      }

      if (u.includes('/users/me/history') && u.includes('pageToken=page2')) {
        return new Response(
          JSON.stringify({
            historyId: '200',
            history: [{ messagesAdded: [{ message: { id: 'msg_reply_page2', threadId: 'thr_2' } }] }],
          }),
          { status: 200 },
        );
      }

      if (u.includes('/users/me/messages/msg_page1')) {
        if (page1DetailFail) {
          return new Response('Service Unavailable', { status: 503 });
        }
        return gmailDetailResponse({
          id: 'msg_page1',
          threadId: 'thr_1',
          from: 'ops@northstar.io',
          subject: 'Page 1 notice',
          snippet: 'Initial notice',
        });
      }

      if (u.includes('/users/me/messages/msg_reply_page2')) {
        return gmailDetailResponse({
          id: 'msg_reply_page2',
          threadId: 'thr_2',
          from: 'Maya Chen <maya@northstar.io>',
          subject: 'Re: Follow up - please stop outreach',
          snippet: 'Thanks, we already spoke with your team.',
        });
      }

      return new Response('Unexpected URL', { status: 404 });
    },
  });

  // Sync 1: page 1 detail returns persistent HTTP 503 across bounded retries.
  const first = await gmail.sync({ historyId: '100' }, { accessToken: 'tok_gmail' });
  assert.equal(first.messages.length, 0);
  assert.equal(first.nextCursor.historyId, '100');
  assert.equal(first.nextCursor.syncHealth, 'degraded');
  assert.deepEqual(first.nextCursor.pendingMessageIds, ['msg_page1']);
  assert.equal(first.nextCursor.historyPageToken, 'page2');
  assert.equal(first.nextCursor.pendingTargetHistoryId, '200');
  assert.match(String(first.nextCursor.lastSyncError), /503/);
  assert.equal(first.nextCursor.lastSyncAttemptAt, '2026-12-23T16:00:00.000Z');
  assert.equal(first.nextCursor.lastHealthySyncAt, undefined);
  assert.equal(
    requestedUrls.filter((u) => u.includes('/users/me/messages/msg_page1')).length,
    3,
    'expected 1 initial attempt + 2 bounded retries for HTTP 503',
  );
  assert.equal(
    requestedUrls.some((u) => u.includes('pageToken=page2')),
    false,
    'should preserve page2 for retry instead of advancing past page1 failure',
  );

  // Sync 2: HTTP 503 recovers; adapter drains pending msg_page1, fetches page2 prospect reply, and commits historyId=200.
  page1DetailFail = false;
  const second = await gmail.sync(first.nextCursor, { accessToken: 'tok_gmail' });
  assert.deepEqual(
    second.messages.map((m) => ({ id: m.externalMessageId, from: m.fromEmail })),
    [
      { id: 'msg_page1', from: 'ops@northstar.io' },
      { id: 'msg_reply_page2', from: 'maya@northstar.io' },
    ],
  );
  assert.equal(second.nextCursor.historyId, '200');
  assert.equal(second.nextCursor.syncHealth, 'healthy');
  assert.equal(second.nextCursor.lastHealthySyncAt, '2026-12-23T16:00:00.000Z');
  assert.equal('pendingMessageIds' in second.nextCursor, false);
  assert.equal('historyPageToken' in second.nextCursor, false);
  assert.equal('pendingTargetHistoryId' in second.nextCursor, false);
  assert.equal('lastSyncError' in second.nextCursor, false);
});

test('Gmail sync returns healthy messages from a partially failing page without delaying replies, then drains unresolved IDs and catches up via history', async () => {
  let badAttempts = 0;
  let recoverBad = false;
  const historyStarts = [];

  const gmail = new GmailWorkspaceAdapter({
    maxRetries: 1,
    retryBaseDelayMs: 0,
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/users/me/history')) {
        const startHistoryId = new URL(u).searchParams.get('startHistoryId');
        historyStarts.push(startHistoryId);
        if (startHistoryId === '300') {
          return new Response(
            JSON.stringify({
              historyId: '310',
              history: [
                {
                  messagesAdded: [
                    { message: { id: 'msg_bad' } },
                    { message: { id: 'msg_good_reply' } },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (startHistoryId === '310') {
          return new Response(JSON.stringify({ historyId: '310' }), { status: 200 });
        }
      }
      if (u.includes('/users/me/messages/msg_bad')) {
        badAttempts += 1;
        if (!recoverBad) return new Response('Backend Error', { status: 503 });
        return gmailDetailResponse({ id: 'msg_bad', from: 'cfo@acme.io', subject: 'Recovered' });
      }
      if (u.includes('/users/me/messages/msg_good_reply')) {
        return gmailDetailResponse({ id: 'msg_good_reply', from: 'buyer@acme.io', subject: 'Re: Demo' });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const first = await gmail.sync({ historyId: '300' }, { accessToken: 'tok_partial' });
  assert.deepEqual(first.messages.map((m) => m.externalMessageId), ['msg_good_reply']);
  assert.equal(first.nextCursor.historyId, '300');
  assert.equal(first.nextCursor.syncHealth, 'degraded');
  assert.deepEqual(first.nextCursor.pendingMessageIds, ['msg_bad']);
  assert.equal(first.nextCursor.pendingTargetHistoryId, '310');
  assert.equal(badAttempts, 2);

  recoverBad = true;
  const second = await gmail.sync(first.nextCursor, { accessToken: 'tok_partial' });
  assert.deepEqual(second.messages.map((m) => m.externalMessageId), ['msg_bad']);
  assert.equal(second.nextCursor.historyId, '310');
  assert.equal(second.nextCursor.syncHealth, 'healthy');
  assert.equal('pendingMessageIds' in second.nextCursor, false);
  assert.deepEqual(historyStarts, ['300', '310']);
});

test('Gmail sync retries HTTP 429 and transient network errors with backoff and completes cleanly on recovery', async () => {
  const sleepCalls = [];
  let detailAttempts = 0;

  const gmail = new GmailWorkspaceAdapter({
    maxRetries: 3,
    retryBaseDelayMs: 25,
    sleep: async (ms) => {
      sleepCalls.push(ms);
    },
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/users/me/history')) {
        return new Response(
          JSON.stringify({
            historyId: '450',
            history: [{ messagesAdded: [{ message: { id: 'msg_429' } }] }],
          }),
          { status: 200 },
        );
      }
      if (u.includes('/users/me/messages/msg_429')) {
        detailAttempts += 1;
        if (detailAttempts === 1) {
          return new Response('Rate Limit Exceeded', { status: 429, headers: { 'retry-after': '1' } });
        }
        if (detailAttempts === 2) {
          throw new Error('ECONNRESET');
        }
        return gmailDetailResponse({ id: 'msg_429', from: 'vp@northstar.io', subject: 'Recovered after 429' });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const out = await gmail.sync({ historyId: '400' }, { accessToken: 'tok_429' });
  assert.equal(detailAttempts, 3);
  assert.deepEqual(sleepCalls, [1000, 50]);
  assert.equal(out.messages.length, 1);
  assert.equal(out.messages[0].externalMessageId, 'msg_429');
  assert.equal(out.nextCursor.historyId, '450');
  assert.equal(out.nextCursor.syncHealth, 'healthy');
});

test('Gmail sync skips genuine HTTP 404 deleted messages cleanly without wedging historyId', async () => {
  const gmail = new GmailWorkspaceAdapter({
    maxRetries: 2,
    retryBaseDelayMs: 0,
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/users/me/history')) {
        return new Response(
          JSON.stringify({
            historyId: '520',
            history: [
              {
                messagesAdded: [
                  { message: { id: 'msg_purged' } },
                  { message: { id: 'msg_alive' } },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes('/users/me/messages/msg_purged')) {
        return new Response(JSON.stringify({ error: { code: 404, message: 'Requested entity was not found.' } }), {
          status: 404,
        });
      }
      if (u.includes('/users/me/messages/msg_alive')) {
        return gmailDetailResponse({ id: 'msg_alive', from: 'lead@acme.io', subject: 'Still here' });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const out = await gmail.sync({ historyId: '500' }, { accessToken: 'tok_404' });
  assert.deepEqual(out.messages.map((m) => m.externalMessageId), ['msg_alive']);
  assert.equal(out.nextCursor.historyId, '520');
  assert.equal(out.nextCursor.syncHealth, 'healthy');
  assert.equal('pendingMessageIds' in out.nextCursor, false);
});

test('Gmail sync paginates multiple history pages, deduplicates IDs, and handles maxMessages chunked continuation without early historyId advance', async () => {
  const detailFetches = [];
  const gmail = new GmailWorkspaceAdapter({
    retryBaseDelayMs: 0,
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/users/me/history') && !u.includes('pageToken=')) {
        return new Response(
          JSON.stringify({
            historyId: '999',
            nextPageToken: 'p2',
            history: [
              {
                messagesAdded: [
                  { message: { id: 'm1' } },
                  { message: { id: 'm1' } }, // duplicate within page
                  { message: { id: 'm2' } },
                  { message: { id: 'm3' } },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes('/users/me/history') && u.includes('pageToken=p2')) {
        return new Response(
          JSON.stringify({
            historyId: '1005', // numerically higher than '999'
            history: [
              {
                messagesAdded: [
                  { message: { id: 'm3' } }, // duplicate across page boundary
                  { message: { id: 'm4' } },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      const match = /\/users\/me\/messages\/([^?]+)/.exec(u);
      if (match) {
        detailFetches.push(match[1]);
        return gmailDetailResponse({ id: match[1], from: `${match[1]}@acme.io`, subject: `Subj ${match[1]}` });
      }
      return new Response('not found', { status: 404 });
    },
  });

  // Chunk 1 (maxMessages=2): fetches m1, m2; preserves m3 in pendingMessageIds and p2 in historyPageToken; historyId stays 900.
  const c1 = await gmail.sync({ historyId: '900' }, { accessToken: 'tok_chunk', maxMessages: 2 });
  assert.deepEqual(c1.messages.map((m) => m.externalMessageId), ['m1', 'm2']);
  assert.equal(c1.nextCursor.historyId, '900');
  assert.deepEqual(c1.nextCursor.pendingMessageIds, ['m3']);
  assert.equal(c1.nextCursor.historyPageToken, 'p2');
  assert.equal(c1.nextCursor.pendingTargetHistoryId, '999');

  // Chunk 2 (maxMessages=2): drains m3, then fetches p2 (skipping duplicate m3, fetching m4), commits historyId=1005.
  const c2 = await gmail.sync(c1.nextCursor, { accessToken: 'tok_chunk', maxMessages: 2 });
  assert.deepEqual(c2.messages.map((m) => m.externalMessageId), ['m3', 'm4']);
  assert.equal(c2.nextCursor.historyId, '1005');
  assert.equal(c2.nextCursor.syncHealth, 'healthy');
  assert.equal('pendingMessageIds' in c2.nextCursor, false);
  assert.equal('historyPageToken' in c2.nextCursor, false);
  assert.equal('pendingTargetHistoryId' in c2.nextCursor, false);
  assert.deepEqual(detailFetches, ['m1', 'm2', 'm3', 'm4']);
});

test('Gmail sync reconciles expired historyId (404) across multiple pages with bounded q=after window and commits fresh profile historyId only after completion', async () => {
  let failRec2 = true;
  let profileCalls = 0;
  const seenUrls = [];
  const fixedNow = new Date('2026-12-23T16:00:00.000Z');
  const expectedAfter = `after:${Math.floor(Date.parse('2026-12-16T16:00:00.000Z') / 1000)}`;

  const gmail = new GmailWorkspaceAdapter({
    maxRetries: 1,
    retryBaseDelayMs: 0,
    now: () => fixedNow,
    fetch: async (url) => {
      const u = String(url);
      seenUrls.push(u);
      if (u.includes('/users/me/history')) {
        const startHistoryId = new URL(u).searchParams.get('startHistoryId');
        if (startHistoryId === '100') {
          return new Response(JSON.stringify({ error: { code: 404, message: 'Start historyId too old' } }), { status: 404 });
        }
        if (startHistoryId === '7777') {
          return new Response(JSON.stringify({ historyId: '7777' }), { status: 200 });
        }
      }
      if (u.endsWith('/users/me/profile')) {
        profileCalls += 1;
        return new Response(JSON.stringify({ emailAddress: 'rep@archway.io', historyId: '7777' }), { status: 200 });
      }
      if (u.includes('/users/me/messages?') && !u.includes('pageToken=')) {
        assert.equal(new URL(u).searchParams.get('q'), expectedAfter);
        return new Response(
          JSON.stringify({
            messages: [{ id: 'rec_1' }, { id: 'rec_2' }],
            nextPageToken: 'rec_page_2',
          }),
          { status: 200 },
        );
      }
      if (u.includes('/users/me/messages?') && u.includes('pageToken=rec_page_2')) {
        assert.equal(new URL(u).searchParams.get('q'), expectedAfter);
        return new Response(
          JSON.stringify({
            messages: [{ id: 'rec_3' }],
          }),
          { status: 200 },
        );
      }
      if (u.includes('/users/me/messages/rec_2')) {
        if (failRec2) return new Response('Temporary failure', { status: 503 });
        return gmailDetailResponse({ id: 'rec_2', from: 'rec2@acme.io', subject: 'Reconciled 2' });
      }
      const match = /\/users\/me\/messages\/(rec_\d+)/.exec(u);
      if (match) {
        return gmailDetailResponse({ id: match[1], from: `${match[1]}@acme.io`, subject: `Reconciled ${match[1]}` });
      }
      return new Response('not found', { status: 404 });
    },
  });

  // Step 1: 404 on history triggers profile snapshot BEFORE messages.list; rec_1 succeeds, rec_2 fails 503 -> historyId stays '100'.
  const s1 = await gmail.sync({ historyId: '100' }, { accessToken: 'tok_rec' });
  assert.deepEqual(s1.messages.map((m) => m.externalMessageId), ['rec_1']);
  assert.equal(s1.nextCursor.historyId, '100');
  assert.equal(s1.nextCursor.syncHealth, 'degraded');
  assert.equal(s1.nextCursor.reconciliationRequired, true);
  assert.equal(s1.nextCursor.reconciliationPageToken, 'rec_page_2');
  assert.equal(s1.nextCursor.reconciliationQuery, expectedAfter);
  assert.deepEqual(s1.nextCursor.pendingMessageIds, ['rec_2']);
  assert.equal(s1.nextCursor.pendingTargetHistoryId, '7777');
  assert.equal(profileCalls, 1);
  const profileIdx = seenUrls.findIndex((u) => u.endsWith('/users/me/profile'));
  const listPage1Idx = seenUrls.findIndex((u) => u.includes('/users/me/messages?'));
  assert.ok(profileIdx >= 0 && listPage1Idx > profileIdx, 'profile must be fetched BEFORE listing page 1');

  // Step 2: rec_2 recovers, reconciliation fetches rec_page_2 (rec_3), runs live catch-up from 7777, then commits '7777'.
  failRec2 = false;
  const s2 = await gmail.sync(s1.nextCursor, { accessToken: 'tok_rec' });
  assert.deepEqual(s2.messages.map((m) => m.externalMessageId), ['rec_2', 'rec_3']);
  assert.equal(s2.nextCursor.historyId, '7777');
  assert.equal(s2.nextCursor.syncHealth, 'healthy');
  assert.equal('reconciliationRequired' in s2.nextCursor, false);
  assert.equal('reconciliationPageToken' in s2.nextCursor, false);
  assert.equal('reconciliationQuery' in s2.nextCursor, false);
  assert.equal('reconciliationPagesFetched' in s2.nextCursor, false);
  assert.equal('pendingMessageIds' in s2.nextCursor, false);
  assert.equal('pendingTargetHistoryId' in s2.nextCursor, false);
  assert.equal(profileCalls, 1, 'should reuse captured reconciliation target historyId without extra profile call');
});

test('assessMailboxSyncHealth flags degraded, pendingMessageIds, pending pages, and incomplete reconciliation', () => {
  assert.equal(assessMailboxSyncHealth({}).healthy, true);
  assert.equal(assessMailboxSyncHealth({ historyId: '200', syncHealth: 'healthy' }).healthy, true);

  const degraded = assessMailboxSyncHealth({ historyId: '100', syncHealth: 'degraded', lastSyncError: 'HTTP 503' });
  assert.equal(degraded.healthy, false);
  assert.equal(degraded.reason, 'mailbox_sync_unhealthy');

  const pending = assessMailboxSyncHealth({ historyId: '100', pendingMessageIds: ['m1'] });
  assert.equal(pending.healthy, false);
  assert.equal(pending.reason, 'mailbox_sync_unhealthy');
  assert.equal(pending.pendingCount, 1);

  const reconciling = assessMailboxSyncHealth({ historyId: '100', reconciliationRequired: true });
  assert.equal(reconciling.healthy, false);
  assert.equal(reconciling.reconciliationRequired, true);

  const paged = assessMailboxSyncHealth({ historyId: '100', historyPageToken: 'page2' });
  assert.equal(paged.healthy, false);
  assert.equal(paged.hasPendingPages, true);
});

test('Gmail sync preserves page 1 messages and historyPageToken when page 2 history fetch fails with HTTP 503', async () => {
  let failPage2 = true;
  const gmail = new GmailWorkspaceAdapter({
    maxRetries: 1,
    retryBaseDelayMs: 0,
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/users/me/history') && !u.includes('pageToken=')) {
        return new Response(
          JSON.stringify({
            historyId: '250',
            nextPageToken: 'page2',
            history: [{ messagesAdded: [{ message: { id: 'p1_ok' } }] }],
          }),
          { status: 200 },
        );
      }
      if (u.includes('/users/me/history') && u.includes('pageToken=page2')) {
        if (failPage2) return new Response('Upstream 503', { status: 503 });
        return new Response(
          JSON.stringify({
            historyId: '250',
            history: [{ messagesAdded: [{ message: { id: 'p2_ok' } }] }],
          }),
          { status: 200 },
        );
      }
      const match = /\/users\/me\/messages\/(p\d_ok)/.exec(u);
      if (match) {
        return gmailDetailResponse({ id: match[1], from: `${match[1]}@acme.io`, subject: `Msg ${match[1]}` });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const s1 = await gmail.sync({ historyId: '200' }, { accessToken: 'tok_p2' });
  assert.deepEqual(s1.messages.map((m) => m.externalMessageId), ['p1_ok']);
  assert.equal(s1.nextCursor.historyId, '200');
  assert.equal(s1.nextCursor.historyPageToken, 'page2');
  assert.equal(s1.nextCursor.pendingTargetHistoryId, '250');
  assert.equal(s1.nextCursor.syncHealth, 'degraded');

  failPage2 = false;
  const s2 = await gmail.sync(s1.nextCursor, { accessToken: 'tok_p2' });
  assert.deepEqual(s2.messages.map((m) => m.externalMessageId), ['p2_ok']);
  assert.equal(s2.nextCursor.historyId, '250');
  assert.equal(s2.nextCursor.syncHealth, 'healthy');
  assert.equal('historyPageToken' in s2.nextCursor, false);
});

test('Gmail expired-history reconciliation fetches /users/me/profile before page 1, aborts degraded without listing page 1 or page 2 on 503, and recovers on retry', async () => {
  let failProfile = true;
  const requestedUrls = [];
  const gmail = new GmailWorkspaceAdapter({
    maxRetries: 1,
    retryBaseDelayMs: 0,
    now: () => new Date('2026-12-23T16:00:00.000Z'),
    fetch: async (url) => {
      const u = String(url);
      requestedUrls.push(u);
      if (u.includes('/users/me/history')) {
        return new Response('History expired', { status: 404 });
      }
      if (u.endsWith('/users/me/profile')) {
        if (failProfile) return new Response('Profile unavailable', { status: 503 });
        return new Response(JSON.stringify({ emailAddress: 'rep@archway.io', historyId: '8888' }), { status: 200 });
      }
      if (u.includes('/users/me/messages?') && !u.includes('pageToken=')) {
        return new Response(JSON.stringify({ messages: [{ id: 'm_rec_1' }], nextPageToken: 'page2' }), { status: 200 });
      }
      if (u.includes('/users/me/messages?') && u.includes('pageToken=page2')) {
        return new Response(JSON.stringify({ messages: [{ id: 'm_rec_2' }] }), { status: 200 });
      }
      const match = /\/users\/me\/messages\/(m_rec_\d+)/.exec(u);
      if (match) {
        return gmailDetailResponse({ id: match[1], from: 'buyer@acme.io', subject: `Reconciled ${match[1]}` });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const s1 = await gmail.sync({ historyId: '100' }, { accessToken: 'tok_prof' });
  assert.deepEqual(s1.messages, []);
  assert.equal(s1.nextCursor.historyId, '100');
  assert.equal(s1.nextCursor.reconciliationRequired, true);
  assert.equal('reconciliationPageToken' in s1.nextCursor, false);
  assert.equal(s1.nextCursor.syncHealth, 'degraded');
  assert.match(String(s1.nextCursor.lastSyncError), /503/);
  assert.equal(
    requestedUrls.some((u) => u.includes('/users/me/messages?')),
    false,
    'must not call messages.list (page 1 or page 2) when /users/me/profile fails',
  );

  requestedUrls.length = 0;
  failProfile = false;
  const s2 = await gmail.sync(s1.nextCursor, { accessToken: 'tok_prof' });
  const profileIdx = requestedUrls.findIndex((u) => u.endsWith('/users/me/profile'));
  const page1Idx = requestedUrls.findIndex((u) => u.includes('/users/me/messages?') && !u.includes('pageToken='));
  const page2Idx = requestedUrls.findIndex((u) => u.includes('pageToken=page2'));
  assert.ok(profileIdx === 0 && page1Idx > profileIdx && page2Idx > page1Idx, 'expected profile -> page 1 -> page 2');
  assert.deepEqual(s2.messages.map((m) => m.externalMessageId), ['m_rec_1', 'm_rec_2']);
  assert.equal(s2.nextCursor.historyId, '8888');
  assert.equal(s2.nextCursor.syncHealth, 'healthy');
  assert.equal('reconciliationRequired' in s2.nextCursor, false);
});

test('Finding 1: Initial Gmail sync snapshots profile before page 1, commits healthy immediately without crawling older archive pages, and only degrades on detail failure', async () => {
  const seenUrls = [];
  const gmail = new GmailWorkspaceAdapter({
    maxRetries: 1,
    retryBaseDelayMs: 0,
    now: () => new Date('2026-12-23T16:00:00.000Z'),
    fetch: async (url) => {
      const u = String(url);
      seenUrls.push(u);
      if (u.endsWith('/users/me/profile')) {
        return new Response(JSON.stringify({ emailAddress: 'rep@archway.io', historyId: '5555' }), { status: 200 });
      }
      if (u.includes('/users/me/messages?') && !u.includes('pageToken=')) {
        return new Response(
          JSON.stringify({
            messages: [{ id: 'recent_1' }, { id: 'recent_2' }],
            nextPageToken: 'older_page_2',
          }),
          { status: 200 },
        );
      }
      if (u.includes('pageToken=older_page_2')) {
        throw new Error('Initial sync must never crawl older archive pages');
      }
      const match = /\/users\/me\/messages\/(recent_\d+)/.exec(u);
      if (match) {
        return gmailDetailResponse({ id: match[1], from: `${match[1]}@acme.io`, subject: `Recent ${match[1]}` });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const seeded = await gmail.sync({}, { accessToken: 'tok_init', maxMessages: 2 });
  assert.deepEqual(seeded.messages.map((m) => m.externalMessageId), ['recent_1', 'recent_2']);
  assert.equal(seeded.nextCursor.historyId, '5555');
  assert.equal(seeded.nextCursor.syncHealth, 'healthy');
  assert.equal(seeded.nextCursor.lastHealthySyncAt, '2026-12-23T16:00:00.000Z');
  assert.equal('reconciliationPageToken' in seeded.nextCursor, false);
  assert.equal('reconciliationRequired' in seeded.nextCursor, false);
  assert.equal('pendingTargetHistoryId' in seeded.nextCursor, false);
  assert.equal(assessMailboxSyncHealth(seeded.nextCursor).healthy, true);
  assert.ok(seenUrls[0].endsWith('/users/me/profile'), 'profile must be fetched BEFORE initial messages.list');
  assert.ok(seenUrls[1].includes('/users/me/messages?maxResults=2'));

  // Transient detail failure on initial page holds pendingMessageIds/pendingTargetHistoryId without crawling archive, then catches up cleanly.
  let failSecond = true;
  const retryGmail = new GmailWorkspaceAdapter({
    maxRetries: 0,
    retryBaseDelayMs: 0,
    now: () => new Date('2026-12-23T16:05:00.000Z'),
    fetch: async (url) => {
      const u = String(url);
      if (u.endsWith('/users/me/profile')) {
        return new Response(JSON.stringify({ emailAddress: 'rep@archway.io', historyId: '5600' }), { status: 200 });
      }
      if (u.includes('/users/me/messages?')) {
        return new Response(
          JSON.stringify({ messages: [{ id: 'init_ok' }, { id: 'init_fail' }], nextPageToken: 'older_archive' }),
          { status: 200 },
        );
      }
      if (u.includes('/users/me/history?startHistoryId=5600')) {
        return new Response(
          JSON.stringify({
            historyId: '5610',
            history: [{ messagesAdded: [{ message: { id: 'init_outage_reply' } }] }],
          }),
          { status: 200 },
        );
      }
      if (u.includes('/users/me/messages/init_fail')) {
        if (failSecond) return new Response('503', { status: 503 });
        return gmailDetailResponse({ id: 'init_fail', from: 'ops@acme.io', subject: 'Recovered initial' });
      }
      const match = /\/users\/me\/messages\/([^?]+)/.exec(u);
      if (match) {
        return gmailDetailResponse({ id: match[1], from: `${match[1]}@acme.io`, subject: match[1] });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const partial = await retryGmail.sync({}, { accessToken: 'tok_init_fail' });
  assert.deepEqual(partial.messages.map((m) => m.externalMessageId), ['init_ok']);
  assert.equal('historyId' in partial.nextCursor, false);
  assert.deepEqual(partial.nextCursor.pendingMessageIds, ['init_fail']);
  assert.equal(partial.nextCursor.pendingTargetHistoryId, '5600');
  assert.equal('reconciliationPageToken' in partial.nextCursor, false);
  assert.equal(partial.nextCursor.syncHealth, 'degraded');

  failSecond = false;
  const recovered = await retryGmail.sync(partial.nextCursor, { accessToken: 'tok_init_fail' });
  assert.deepEqual(recovered.messages.map((m) => m.externalMessageId), ['init_fail', 'init_outage_reply']);
  assert.equal(recovered.nextCursor.historyId, '5610');
  assert.equal(recovered.nextCursor.syncHealth, 'healthy');
  assert.equal(assessMailboxSyncHealth(recovered.nextCursor).healthy, true);
});

test('Finding 1: 404 expired-history reconciliation derives bounded q=after window from lastHealthySyncAt (clamped to max lookback) and enforces maxReconciliationPages cap across ticks', async () => {
  const fixedNow = new Date('2026-12-23T16:00:00.000Z');
  const seenQueries = [];

  // 1. Anchored to lastHealthySyncAt minus 24h overlap, paginated across ticks, capped at 2 total pages.
  const pagedGmail = new GmailWorkspaceAdapter({
    maxRetries: 0,
    retryBaseDelayMs: 0,
    now: () => fixedNow,
    maxPagesPerSync: 1,
    maxReconciliationPages: 2,
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/users/me/history')) {
        const startHistoryId = new URL(u).searchParams.get('startHistoryId');
        if (startHistoryId === '100') return new Response('expired', { status: 404 });
        if (startHistoryId === '9100') {
          return new Response(
            JSON.stringify({
              historyId: '9120',
              history: [{ messagesAdded: [{ message: { id: 'catchup_reply' } }] }],
            }),
            { status: 200 },
          );
        }
      }
      if (u.endsWith('/users/me/profile')) {
        return new Response(JSON.stringify({ emailAddress: 'rep@archway.io', historyId: '9100' }), { status: 200 });
      }
      if (u.includes('/users/me/messages?')) {
        const parsed = new URL(u);
        seenQueries.push({ q: parsed.searchParams.get('q'), pageToken: parsed.searchParams.get('pageToken') });
        const pt = parsed.searchParams.get('pageToken');
        if (!pt) {
          return new Response(JSON.stringify({ messages: [{ id: 'w_p1' }], nextPageToken: 'win_p2' }), { status: 200 });
        }
        if (pt === 'win_p2') {
          return new Response(JSON.stringify({ messages: [{ id: 'w_p2' }], nextPageToken: 'win_p3_over_cap' }), {
            status: 200,
          });
        }
        throw new Error('Must never crawl past maxReconciliationPages cap');
      }
      const match = /\/users\/me\/messages\/([^?]+)/.exec(u);
      if (match) {
        return gmailDetailResponse({ id: match[1], from: `${match[1]}@acme.io`, subject: match[1] });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const expectedAnchoredQuery = `after:${Math.floor(Date.parse('2026-12-19T12:00:00.000Z') / 1000)}`;
  const tick1 = await pagedGmail.sync(
    {
      historyId: '100',
      lastHealthySyncAt: '2026-12-20T12:00:00.000Z',
      lastSyncedAt: '2026-12-22T12:00:00.000Z',
    },
    { accessToken: 'tok_win' },
  );
  assert.deepEqual(tick1.messages.map((m) => m.externalMessageId), ['w_p1']);
  assert.equal(tick1.nextCursor.reconciliationRequired, true);
  assert.equal(tick1.nextCursor.reconciliationPageToken, 'win_p2');
  assert.equal(tick1.nextCursor.reconciliationQuery, expectedAnchoredQuery);
  assert.equal(tick1.nextCursor.reconciliationPagesFetched, 1);
  assert.equal(tick1.nextCursor.pendingTargetHistoryId, '9100');

  // Tick 2 consumes page 2 (reaches maxReconciliationPages=2), drops win_p3_over_cap, runs catch-up pending on next tick because maxPagesPerSync=1 was used by page 2.
  const tick2 = await pagedGmail.sync(tick1.nextCursor, { accessToken: 'tok_win' });
  assert.deepEqual(tick2.messages.map((m) => m.externalMessageId), ['w_p2']);
  assert.equal(tick2.nextCursor.historyId, '9100');
  assert.equal(tick2.nextCursor.syncHealth, 'degraded');
  assert.equal('reconciliationPageToken' in tick2.nextCursor, false);
  assert.equal('reconciliationRequired' in tick2.nextCursor, false);

  // Tick 3 runs live history catch-up from 9100 and flips healthy at 9120.
  const tick3 = await pagedGmail.sync(tick2.nextCursor, { accessToken: 'tok_win' });
  assert.deepEqual(tick3.messages.map((m) => m.externalMessageId), ['catchup_reply']);
  assert.equal(tick3.nextCursor.historyId, '9120');
  assert.equal(tick3.nextCursor.syncHealth, 'healthy');
  assert.equal(assessMailboxSyncHealth(tick3.nextCursor).healthy, true);
  assert.deepEqual(seenQueries, [
    { q: expectedAnchoredQuery, pageToken: null },
    { q: expectedAnchoredQuery, pageToken: 'win_p2' },
  ]);

  // 2. Ancient lastHealthySyncAt is clamped to the 30-day max lookback ceiling.
  let clampedQuery = null;
  const clampedGmail = new GmailWorkspaceAdapter({
    maxRetries: 0,
    retryBaseDelayMs: 0,
    now: () => fixedNow,
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/users/me/history')) return new Response('expired', { status: 404 });
      if (u.endsWith('/users/me/profile')) {
        return new Response(JSON.stringify({ emailAddress: 'rep@archway.io', historyId: '9200' }), { status: 200 });
      }
      if (u.includes('/users/me/messages?')) {
        clampedQuery = new URL(u).searchParams.get('q');
        return new Response(JSON.stringify({ messages: [] }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const clampedOut = await clampedGmail.sync(
    { historyId: '10', lastHealthySyncAt: '2021-01-01T00:00:00.000Z' },
    { accessToken: 'tok_clamp' },
  );
  const expected30dSec = Math.floor(fixedNow.getTime() / 1000) - 30 * 24 * 60 * 60;
  assert.equal(clampedQuery, `after:${expected30dSec}`);
  assert.equal(clampedOut.nextCursor.historyId, '9200');
  assert.equal(clampedOut.nextCursor.syncHealth, 'healthy');
});

test('Finding 3: drain_only recovery runs live /users/me/history catch-up from pendingTargetHistoryId and ingests outage replies before marking healthy', async () => {
  let failM1 = true;
  const seenUrls = [];

  const gmail = new GmailWorkspaceAdapter({
    maxRetries: 0,
    retryBaseDelayMs: 0,
    now: () => new Date('2026-12-23T17:00:00.000Z'),
    fetch: async (url) => {
      const u = String(url);
      seenUrls.push(u);
      if (u.includes('/users/me/history')) {
        const startHistoryId = new URL(u).searchParams.get('startHistoryId');
        if (startHistoryId === '100') {
          return new Response(
            JSON.stringify({
              historyId: '200',
              history: [{ messagesAdded: [{ message: { id: 'm1' } }] }],
            }),
            { status: 200 },
          );
        }
        if (startHistoryId === '200') {
          return new Response(
            JSON.stringify({
              historyId: '250',
              history: [{ messagesAdded: [{ message: { id: 'm_outage_reply' } }] }],
            }),
            { status: 200 },
          );
        }
      }
      if (u.includes('/users/me/messages/m1')) {
        if (failM1) return new Response('503', { status: 503 });
        return gmailDetailResponse({ id: 'm1', from: 'ops@acme.io', subject: 'Initial failed detail' });
      }
      if (u.includes('/users/me/messages/m_outage_reply')) {
        return gmailDetailResponse({
          id: 'm_outage_reply',
          from: 'prospect@northstar.io',
          subject: 'Re: Outreach - stop emailing me',
          snippet: 'Received during outage',
        });
      }
      return new Response('not found', { status: 404 });
    },
  });

  // Sync 1: single-page history 100 -> 200 fails on m1 detail (no historyPageToken).
  const s1 = await gmail.sync({ historyId: '100' }, { accessToken: 'tok_drain' });
  assert.equal(s1.messages.length, 0);
  assert.equal(s1.nextCursor.historyId, '100');
  assert.deepEqual(s1.nextCursor.pendingMessageIds, ['m1']);
  assert.equal(s1.nextCursor.pendingTargetHistoryId, '200');
  assert.equal('historyPageToken' in s1.nextCursor, false);
  assert.equal(s1.nextCursor.syncHealth, 'degraded');

  // Sync 2 (full budget): drains m1, immediately runs /users/me/history?startHistoryId=200, ingests m_outage_reply at 250, then flips healthy.
  failM1 = false;
  const s2 = await gmail.sync(s1.nextCursor, { accessToken: 'tok_drain', maxMessages: 10 });
  assert.deepEqual(
    s2.messages.map((m) => ({ id: m.externalMessageId, from: m.fromEmail })),
    [
      { id: 'm1', from: 'ops@acme.io' },
      { id: 'm_outage_reply', from: 'prospect@northstar.io' },
    ],
  );
  assert.equal(s2.nextCursor.historyId, '250');
  assert.equal(s2.nextCursor.syncHealth, 'healthy');
  assert.equal(assessMailboxSyncHealth(s2.nextCursor).healthy, true);
  assert.ok(seenUrls.some((u) => u.includes('/users/me/history?startHistoryId=200')));

  // Budget exhaustion variant: maxMessages=1 exhausted while draining m1 must NOT flip healthy before live catch-up runs.
  const s2Exhausted = await gmail.sync(s1.nextCursor, { accessToken: 'tok_drain', maxMessages: 1 });
  assert.deepEqual(s2Exhausted.messages.map((m) => m.externalMessageId), ['m1']);
  assert.equal(s2Exhausted.nextCursor.historyId, '200');
  assert.equal('pendingMessageIds' in s2Exhausted.nextCursor, false);
  assert.equal('pendingTargetHistoryId' in s2Exhausted.nextCursor, false);
  assert.equal(s2Exhausted.nextCursor.syncHealth, 'degraded');
  assert.equal(assessMailboxSyncHealth(s2Exhausted.nextCursor).healthy, false);

  // Subsequent tick executes live catch-up from 200, ingests m_outage_reply, and transitions healthy at 250.
  const s3CatchUp = await gmail.sync(s2Exhausted.nextCursor, { accessToken: 'tok_drain', maxMessages: 5 });
  assert.deepEqual(s3CatchUp.messages.map((m) => m.externalMessageId), ['m_outage_reply']);
  assert.equal(s3CatchUp.nextCursor.historyId, '250');
  assert.equal(s3CatchUp.nextCursor.syncHealth, 'healthy');
  assert.equal(assessMailboxSyncHealth(s3CatchUp.nextCursor).healthy, true);
});

