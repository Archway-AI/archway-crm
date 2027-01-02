import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  fetchGmailBackfillPage,
  fetchM365BackfillPage,
  parseRetryAfterHeader,
} from '../dist/index.js';

describe('Wave 12B historical backfill adapters (Gmail & Microsoft 365)', () => {
  it('parseRetryAfterHeader handles numeric seconds, HTTP-date, and missing fallback', () => {
    const nowMs = Date.parse('2027-01-02T00:00:00.000Z');
    assert.equal(parseRetryAfterHeader('45', nowMs), '2027-01-02T00:00:45.000Z');
    assert.equal(
      parseRetryAfterHeader('Sat, 02 Jan 2027 00:02:30 GMT', nowMs),
      '2027-01-02T00:02:30.000Z',
    );
    assert.equal(parseRetryAfterHeader(null, nowMs, 30), '2027-01-02T00:00:30.000Z');
  });

  it('fetchGmailBackfillPage paginates with bounded epoch query, skips DRAFT messages (R9 P1-1), and never mutates historyId', async () => {
    const anchorAt = '2027-01-01T00:00:00.000Z';
    const sinceAt = '2026-10-03T00:00:00.000Z';
    const anchorEpoch = Math.floor(Date.parse(anchorAt) / 1000);
    const sinceEpoch = Math.floor(Date.parse(sinceAt) / 1000);
    const requests = [];

    const fetchImpl = async (url) => {
      requests.push(String(url));
      const parsed = new URL(String(url));
      if (parsed.pathname.endsWith('/users/me/messages')) {
        const token = parsed.searchParams.get('pageToken');
        assert.equal(parsed.searchParams.get('q'), `before:${anchorEpoch} after:${sinceEpoch}`);
        if (!token) {
          return new Response(
            JSON.stringify({
              historyId: '99999999',
              nextPageToken: 'pg_2',
              messages: [
                { id: 'gm_msg_1', threadId: 'th_1' },
                { id: 'gm_draft_stub', threadId: 'th_d1', labelIds: ['DRAFT'] },
                { id: 'gm_draft_detail', threadId: 'th_d2' },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            messages: [
              { id: 'gm_msg_2', threadId: 'th_2' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (parsed.pathname.endsWith('/users/me/messages/gm_msg_1')) {
        return new Response(
          JSON.stringify({
            id: 'gm_msg_1',
            threadId: 'th_1',
            labelIds: ['INBOX'],
            internalDate: String(Date.parse('2026-12-20T12:00:00.000Z')),
            snippet: 'Interested in Q1 rollout',
            payload: {
              mimeType: 'text/plain',
              headers: [
                { name: 'From', value: 'Maya Lin <maya@northstar.io>' },
                { name: 'To', value: 'rep@acme.io' },
                { name: 'Subject', value: 'Re: Pricing' },
                { name: 'Message-ID', value: '<msg1@northstar.io>' },
              ],
              body: { data: Buffer.from('Interested in Q1 rollout full body', 'utf8').toString('base64url') },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (parsed.pathname.endsWith('/users/me/messages/gm_draft_detail')) {
        return new Response(
          JSON.stringify({
            id: 'gm_draft_detail',
            threadId: 'th_d2',
            labelIds: ['DRAFT', 'INBOX'],
            internalDate: String(Date.parse('2026-12-19T12:00:00.000Z')),
            payload: { headers: [{ name: 'From', value: 'rep@acme.io' }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (parsed.pathname.endsWith('/users/me/messages/gm_msg_2')) {
        return new Response(
          JSON.stringify({
            id: 'gm_msg_2',
            threadId: 'th_2',
            labelIds: ['SENT'],
            internalDate: String(Date.parse('2026-12-18T10:00:00.000Z')),
            payload: {
              headers: [
                { name: 'From', value: 'rep@acme.io' },
                { name: 'To', value: 'maya@northstar.io' },
                { name: 'Subject', value: 'Pricing' },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      return new Response('not found', { status: 404 });
    };

    const page1 = await fetchGmailBackfillPage({
      accessToken: 'tok_gmail',
      anchorAt,
      sinceAt,
      maxResults: 100,
      privacyTier: 'full_content',
      fetchImpl,
    });
    assert.equal(page1.rateLimitedUntil, null);
    assert.equal(page1.nextPageToken, 'pg_2');
    assert.equal(page1.exhausted, false);
    assert.equal(page1.scannedCount, 3);
    assert.equal(page1.skippedDraftCount, 2);
    assert.equal(page1.messages.length, 1);
    assert.equal(page1.messages[0].externalMessageId, 'gm_msg_1');
    assert.equal(page1.messages[0].direction, 'inbound');
    assert.equal(page1.messages[0].bodyAvailable, true);
    assert.equal('historyId' in page1, false);

    const page2 = await fetchGmailBackfillPage({
      accessToken: 'tok_gmail',
      anchorAt,
      sinceAt,
      pageToken: page1.nextPageToken,
      maxResults: 100,
      privacyTier: 'metadata_only',
      fetchImpl,
    });
    assert.equal(page2.nextPageToken, null);
    assert.equal(page2.exhausted, true);
    assert.equal(page2.messages.length, 1);
    assert.equal(page2.messages[0].externalMessageId, 'gm_msg_2');
    assert.equal(page2.messages[0].direction, 'outbound');
    assert.equal(requests.some((u) => u.includes('/history')), false, 'backfill must never touch live history API');
  });

  it('fetchGmailBackfillPage honors HTTP 429 Retry-After on list and detail without losing pageToken', async () => {
    const fixedNow = new Date('2027-01-02T01:00:00.000Z');
    const list429 = await fetchGmailBackfillPage({
      accessToken: 'tok_gmail',
      anchorAt: '2027-01-01T00:00:00.000Z',
      sinceAt: '2026-12-01T00:00:00.000Z',
      pageToken: 'pg_resume_me',
      now: () => fixedNow,
      fetchImpl: async () => new Response('rate limited', { status: 429, headers: { 'retry-after': '120' } }),
    });
    assert.equal(list429.messages.length, 0);
    assert.equal(list429.nextPageToken, 'pg_resume_me');
    assert.equal(list429.rateLimitedUntil, '2027-01-02T01:02:00.000Z');
    assert.equal(list429.exhausted, false);

    let callNum = 0;
    const detail429 = await fetchGmailBackfillPage({
      accessToken: 'tok_gmail',
      anchorAt: '2027-01-01T00:00:00.000Z',
      sinceAt: '2026-12-01T00:00:00.000Z',
      pageToken: 'pg_mid',
      now: () => fixedNow,
      fetchImpl: async (url) => {
        callNum += 1;
        if (String(url).includes('/users/me/messages?')) {
          return new Response(
            JSON.stringify({ nextPageToken: 'pg_next', messages: [{ id: 'm1' }, { id: 'm2' }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (callNum === 2) {
          return new Response(
            JSON.stringify({
              id: 'm1',
              labelIds: ['INBOX'],
              internalDate: String(Date.parse('2026-12-10T00:00:00.000Z')),
              payload: { headers: [{ name: 'From', value: 'a@b.io' }, { name: 'To', value: 'rep@acme.io' }, { name: 'Subject', value: 'Hi' }] },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '90' } });
      },
    });
    assert.equal(detail429.messages.length, 1);
    assert.equal(detail429.nextPageToken, 'pg_mid', 'must keep current pageToken when detail hits 429');
    assert.equal(detail429.rateLimitedUntil, '2027-01-02T01:01:30.000Z');
  });

  it('fetchM365BackfillPage filters receivedDateTime, follows @odata.nextLink, skips isDraft, honors 429, and ignores deltaLink', async () => {
    const anchorAt = '2027-01-01T00:00:00.000Z';
    const sinceAt = '2026-11-01T00:00:00.000Z';
    const fixedNow = new Date('2027-01-02T02:00:00.000Z');
    const seenUrls = [];

    const fetchImpl = async (url) => {
      const s = String(url);
      seenUrls.push(s);
      if (s.includes('skiptoken=page2')) {
        return new Response('throttled', { status: 429, headers: { 'retry-after': '30' } });
      }
      if (s.includes('/mailFolders/inbox/messages')) {
        assert.match(decodeURIComponent(s), /receivedDateTime ge 2026-11-01T00:00:00\.000Z and receivedDateTime lt 2027-01-01T00:00:00\.000Z/);
        assert.match(decodeURIComponent(s), /\$orderby=receivedDateTime desc/);
        return new Response(
          JSON.stringify({
            '@odata.nextLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=page2',
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/should-never-be-read',
            value: [
              {
                id: 'm365_in_1',
                isDraft: false,
                conversationId: 'conv_1',
                internetMessageId: '<in1@buyer.io>',
                subject: 'Quarterly review',
                bodyPreview: 'Looking forward',
                receivedDateTime: '2026-12-15T14:00:00.000Z',
                from: { emailAddress: { address: 'buyer@northstar.io' } },
                toRecipients: [{ emailAddress: { address: 'rep@acme.io' } }],
              },
              {
                id: 'm365_draft_1',
                isDraft: true,
                subject: 'Unsent draft',
                receivedDateTime: '2026-12-14T14:00:00.000Z',
                from: { emailAddress: { address: 'rep@acme.io' } },
                toRecipients: [{ emailAddress: { address: 'buyer@northstar.io' } }],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          value: [
            {
              id: 'm365_sent_1',
              isDraft: false,
              conversationId: 'conv_1',
              internetMessageId: '<out1@acme.io>',
              subject: 'Re: Quarterly review',
              sentDateTime: '2026-12-15T15:00:00.000Z',
              from: { emailAddress: { address: 'rep@acme.io' } },
              toRecipients: [{ emailAddress: { address: 'buyer@northstar.io' } }],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const p1 = await fetchM365BackfillPage({
      accessToken: 'tok_m365',
      folder: 'inbox',
      anchorAt,
      sinceAt,
      pageSize: 50,
      privacyTier: 'subject_and_metadata',
      fetchImpl,
      now: () => fixedNow,
    });
    assert.equal(p1.messages.length, 1);
    assert.equal(p1.skippedDraftCount, 1);
    assert.equal(p1.messages[0].externalMessageId, 'm365_in_1');
    assert.equal(p1.messages[0].direction, 'inbound');
    assert.equal(p1.nextLink, 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$skiptoken=page2');
    assert.equal('deltaLink' in p1, false);

    const p2RateLimited = await fetchM365BackfillPage({
      accessToken: 'tok_m365',
      folder: 'inbox',
      anchorAt,
      sinceAt,
      nextLink: p1.nextLink,
      fetchImpl,
      now: () => fixedNow,
    });
    assert.equal(p2RateLimited.messages.length, 0);
    assert.equal(p2RateLimited.nextLink, p1.nextLink);
    assert.equal(p2RateLimited.rateLimitedUntil, '2027-01-02T02:00:30.000Z');

    const sentPage = await fetchM365BackfillPage({
      accessToken: 'tok_m365',
      folder: 'sentitems',
      anchorAt,
      sinceAt,
      fetchImpl,
      now: () => fixedNow,
    });
    assert.equal(sentPage.messages.length, 1);
    assert.equal(sentPage.messages[0].direction, 'outbound');
    assert.equal(sentPage.messages[0].externalMessageId, '<out1@acme.io>');
    assert.equal(sentPage.exhausted, true);
    assert.equal(seenUrls.some((u) => u.includes('/delta')), false, 'backfill must never touch Graph delta endpoint');
  });
});
