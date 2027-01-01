import assert from 'node:assert/strict';
import test from 'node:test';
import { GmailWorkspaceAdapter } from '../dist/index.js';

function gmailDetailResponse({
  id,
  threadId = `thr_${id}`,
  from,
  to = 'buyer@prospect.example',
  subject = 'Re: Follow-up',
  snippet = '',
  labels = ['INBOX'],
}) {
  return new Response(
    JSON.stringify({
      id,
      threadId,
      labelIds: labels,
      snippet,
      internalDate: String(Date.parse('2027-01-01T12:00:00Z')),
      payload: {
        headers: [
          { name: 'From', value: from },
          { name: 'To', value: to },
          { name: 'Subject', value: subject },
        ],
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

test('R9 P1-1: Gmail initial_seed sync skips DRAFT messages with opt-out snippet while syncing genuine INBOX replies and advancing historyId', async () => {
  const gmail = new GmailWorkspaceAdapter({
    retryBaseDelayMs: 0,
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/users/me/profile')) {
        return new Response(JSON.stringify({ emailAddress: 'founder@acme.example', historyId: '500' }), { status: 200 });
      }
      if (u.includes('/users/me/messages?')) {
        return new Response(
          JSON.stringify({
            messages: [
              { id: 'draft_1', threadId: 'thr_1' },
              { id: 'reply_1', threadId: 'thr_1' },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes('/users/me/messages/draft_1')) {
        return gmailDetailResponse({
          id: 'draft_1',
          threadId: 'thr_1',
          from: 'founder@acme.example',
          to: 'buyer@prospect.example',
          subject: 'Draft unsubscribe test',
          snippet: 'Please unsubscribe me',
          labels: ['DRAFT'],
        });
      }
      if (u.includes('/users/me/messages/reply_1')) {
        return gmailDetailResponse({
          id: 'reply_1',
          threadId: 'thr_1',
          from: 'buyer@prospect.example',
          to: 'founder@acme.example',
          subject: 'Re: Intro',
          snippet: 'Sounds interesting, let us chat Tuesday.',
          labels: ['INBOX'],
        });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const out = await gmail.sync({}, { accessToken: 'tok_gmail' });
  assert.equal(out.messages.length, 1);
  assert.equal(out.messages[0].externalMessageId, 'reply_1');
  assert.equal(out.messages[0].direction, 'inbound');
  assert.equal(out.messages[0].fromEmail, 'buyer@prospect.example');
  assert.equal(out.nextCursor.historyId, '500');
  assert.equal(out.nextCursor.syncHealth, 'healthy');
});

test('R9 P1-1: Gmail history.list sync handles edited draft, deleted draft, sent draft, and genuine incoming reply in the same thread while advancing historyId cleanly', async () => {
  const detailCalls = [];
  let phase = 'created_draft';

  const gmail = new GmailWorkspaceAdapter({
    retryBaseDelayMs: 0,
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/users/me/history')) {
        if (phase === 'created_draft') {
          return new Response(
            JSON.stringify({
              historyId: '110',
              history: [
                {
                  messagesAdded: [
                    // Stub includes DRAFT label directly — must be skipped before detail fetch!
                    { message: { id: 'draft_stub_1', threadId: 'thr_same', labelIds: ['DRAFT'] } },
                    // Stub omits labelIds — detail response returns lowercase ['draft']!
                    { message: { id: 'draft_detail_1', threadId: 'thr_same' } },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (phase === 'edited_and_deleted_draft') {
          return new Response(
            JSON.stringify({
              historyId: '120',
              history: [
                {
                  messagesAdded: [
                    { message: { id: 'draft_deleted_v1', threadId: 'thr_same' } },
                    { message: { id: 'draft_edited_v2', threadId: 'thr_same' } },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (phase === 'sent_and_reply') {
          return new Response(
            JSON.stringify({
              historyId: '130',
              history: [
                {
                  messagesAdded: [
                    { message: { id: 'sent_v3', threadId: 'thr_same', labelIds: ['SENT'] } },
                    { message: { id: 'reply_v4', threadId: 'thr_same', labelIds: ['INBOX'] } },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
      }

      detailCalls.push(u);
      if (u.includes('/users/me/messages/draft_detail_1')) {
        return gmailDetailResponse({
          id: 'draft_detail_1',
          threadId: 'thr_same',
          from: 'founder@acme.example',
          snippet: 'Please unsubscribe me',
          labels: ['draft'],
        });
      }
      if (u.includes('/users/me/messages/draft_deleted_v1')) {
        return new Response('Not Found', { status: 404 });
      }
      if (u.includes('/users/me/messages/draft_edited_v2')) {
        return gmailDetailResponse({
          id: 'draft_edited_v2',
          threadId: 'thr_same',
          from: 'founder@acme.example',
          snippet: 'Please unsubscribe me right away',
          labels: ['DRAFT', 'INBOX'],
        });
      }
      if (u.includes('/users/me/messages/sent_v3')) {
        return gmailDetailResponse({
          id: 'sent_v3',
          threadId: 'thr_same',
          from: 'founder@acme.example',
          to: 'buyer@prospect.example',
          subject: 'Proposal',
          snippet: 'Here is our proposal.',
          labels: ['SENT'],
        });
      }
      if (u.includes('/users/me/messages/reply_v4')) {
        return gmailDetailResponse({
          id: 'reply_v4',
          threadId: 'thr_same',
          from: 'buyer@prospect.example',
          to: 'founder@acme.example',
          subject: 'Re: Proposal',
          snippet: 'Thanks, reviewing with our team today.',
          labels: ['INBOX'],
        });
      }
      return new Response('not found', { status: 404 });
    },
  });

  // 1. Created drafts (both stub-labeled and detail-labeled): 0 messages emitted, cursor advances 100 -> 110
  const s1 = await gmail.sync({ historyId: '100' }, { accessToken: 'tok_gmail' });
  assert.equal(s1.messages.length, 0);
  assert.equal(s1.nextCursor.historyId, '110');
  assert.equal(s1.nextCursor.syncHealth, 'healthy');
  assert.equal(
    detailCalls.some((u) => u.includes('draft_stub_1')),
    false,
    'stub carrying DRAFT label should be skipped without fetching detail',
  );

  // 2. Edited + deleted drafts: 0 messages emitted, cursor advances 110 -> 120
  phase = 'edited_and_deleted_draft';
  const s2 = await gmail.sync(s1.nextCursor, { accessToken: 'tok_gmail' });
  assert.equal(s2.messages.length, 0);
  assert.equal(s2.nextCursor.historyId, '120');
  assert.equal(s2.nextCursor.syncHealth, 'healthy');

  // 3. Sent draft + genuine incoming reply in same thread: both synced with correct directions, cursor 120 -> 130
  phase = 'sent_and_reply';
  const s3 = await gmail.sync(s2.nextCursor, { accessToken: 'tok_gmail' });
  assert.deepEqual(
    s3.messages.map((m) => ({ id: m.externalMessageId, threadId: m.threadId, direction: m.direction, from: m.fromEmail })),
    [
      { id: 'sent_v3', threadId: 'thr_same', direction: 'outbound', from: 'founder@acme.example' },
      { id: 'reply_v4', threadId: 'thr_same', direction: 'inbound', from: 'buyer@prospect.example' },
    ],
  );
  assert.equal(s3.nextCursor.historyId, '130');
  assert.equal(s3.nextCursor.syncHealth, 'healthy');
});

test('R9 P1-1: Gmail 404 history reconciliation and pendingMessageIds drain exclude DRAFT messages and advance cursor cleanly', async () => {
  const gmail = new GmailWorkspaceAdapter({
    retryBaseDelayMs: 0,
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/users/me/history?startHistoryId=10')) {
        return new Response('History expired', { status: 404 });
      }
      if (u.includes('/users/me/profile')) {
        return new Response(JSON.stringify({ emailAddress: 'founder@acme.example', historyId: '900' }), { status: 200 });
      }
      if (u.includes('/users/me/messages?') && u.includes('q=')) {
        return new Response(
          JSON.stringify({
            messages: [
              { id: 'reconcile_draft', threadId: 'thr_rec' },
              { id: 'reconcile_reply', threadId: 'thr_rec' },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes('/users/me/messages/reconcile_draft') || u.includes('/users/me/messages/pending_draft')) {
        return gmailDetailResponse({
          id: 'reconcile_draft',
          threadId: 'thr_rec',
          from: 'founder@acme.example',
          snippet: 'Please unsubscribe me',
          labels: ['DRAFT'],
        });
      }
      if (u.includes('/users/me/messages/reconcile_reply')) {
        return gmailDetailResponse({
          id: 'reconcile_reply',
          threadId: 'thr_rec',
          from: 'customer@example.com',
          to: 'founder@acme.example',
          snippet: 'Ready to move forward.',
          labels: ['INBOX'],
        });
      }
      if (u.includes('/users/me/history?startHistoryId=950')) {
        return new Response(JSON.stringify({ historyId: '950', history: [] }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
  });

  // Reconciliation after 404 history expiration
  const rec = await gmail.sync({ historyId: '10' }, { accessToken: 'tok_gmail' });
  assert.deepEqual(rec.messages.map((m) => m.externalMessageId), ['reconcile_reply']);
  assert.equal(rec.nextCursor.historyId, '900');
  assert.equal(rec.nextCursor.syncHealth, 'healthy');

  // Pending drain where queued pendingMessageId became a DRAFT
  const drained = await gmail.sync(
    {
      historyId: '900',
      pendingMessageIds: ['pending_draft'],
      pendingTargetHistoryId: '950',
      syncHealth: 'degraded',
    },
    { accessToken: 'tok_gmail' },
  );
  assert.equal(drained.messages.length, 0);
  assert.equal(drained.nextCursor.historyId, '950');
  assert.equal(drained.nextCursor.syncHealth, 'healthy');
  assert.equal('pendingMessageIds' in drained.nextCursor, false);
});
