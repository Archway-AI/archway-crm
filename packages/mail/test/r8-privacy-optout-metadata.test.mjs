import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyPrivacyTier,
  GmailWorkspaceAdapter,
  isFullBodyPrivacyTier,
  Microsoft365GraphAdapter,
  normalizeInboundText,
} from '../dist/index.js';

describe('Round 8 P0-4: mailbox privacy metadata and curly-apostrophe normalization', () => {
  it('classifies full_content and full_body as supporting automatic opt-out body detection', () => {
    assert.equal(isFullBodyPrivacyTier('full_content'), true);
    assert.equal(isFullBodyPrivacyTier('full_body'), true);
    assert.equal(isFullBodyPrivacyTier('subject_and_metadata'), false);
    assert.equal(isFullBodyPrivacyTier('metadata_only'), false);
    assert.equal(isFullBodyPrivacyTier(null), false);
    assert.equal(isFullBodyPrivacyTier(undefined), false);
  });

  it('normalizes curly apostrophes, smart quotes, and NBSP consistently', () => {
    assert.equal(normalizeInboundText('Don\u2019t contact me again.\u00A0\u201CSTOP\u201D'), 'Don\'t contact me again. "STOP"');
  });

  it('emits bodyAvailable=false, bodyOmittedByPrivacyTier=true, and requests List-Unsubscribe in Gmail subject_and_metadata mode', async () => {
    const requestedUrls = [];
    const adapter = new GmailWorkspaceAdapter({
      retryBaseDelayMs: 0,
      fetch: async (url) => {
        const u = String(url);
        requestedUrls.push(u);
        if (u.includes('/users/me/profile')) {
          return new Response(JSON.stringify({ historyId: '5001' }), { status: 200 });
        }
        if (u.includes('/users/me/messages?')) {
          return new Response(JSON.stringify({ messages: [{ id: 'gm_meta_1', threadId: 'thr_meta_1' }] }), { status: 200 });
        }
        // Conform strictly to Gmail format=metadata docs: headers + labels, NO body/snippet returned
        return new Response(
          JSON.stringify({
            id: 'gm_meta_1',
            threadId: 'thr_meta_1',
            labelIds: ['INBOX'],
            payload: {
              headers: [
                { name: 'From', value: 'Buyer <buyer@example.test>' },
                { name: 'To', value: 'rep@archway.test' },
                { name: 'Subject', value: 'Re: hello' },
                { name: 'Message-ID', value: '<meta-1@example.test>' },
                { name: 'List-Unsubscribe', value: '<mailto:unsub@example.test>' },
              ],
            },
          }),
          { status: 200 },
        );
      },
    });

    const synced = await adapter.sync({}, { accessToken: 'tok_gm', privacyTier: 'subject_and_metadata' });
    assert.equal(synced.optOutBodyDetectionAvailable, false);
    assert.equal(synced.messages.length, 1);
    assert.ok(
      requestedUrls.some((u) => u.includes('format=metadata') && u.includes('metadataHeaders=List-Unsubscribe')),
      'Gmail metadata fetch must request List-Unsubscribe header',
    );
    const msg = synced.messages[0];
    assert.equal(msg.bodyText, null);
    assert.equal(msg.bodyAvailable, false);
    assert.equal(msg.bodyOmittedByPrivacyTier, true);
    assert.equal(msg.listUnsubscribe, '<mailto:unsub@example.test>');

    const redacted = applyPrivacyTier(msg, 'subject_and_metadata');
    assert.equal(redacted.bodyText, null);
    assert.equal(redacted.bodyAvailable, false);
    assert.equal(redacted.bodyOmittedByPrivacyTier, true);
    assert.equal(redacted.listUnsubscribe, '<mailto:unsub@example.test>');
  });

  it('emits bodyAvailable=true, bodyOmittedByPrivacyTier=false, optOutBodyDetectionAvailable=true, and normalizes curly apostrophes in Gmail full_content mode', async () => {
    const encodedBody = Buffer.from('Don\u2019t contact me again.', 'utf8').toString('base64url');
    const adapter = new GmailWorkspaceAdapter({
      retryBaseDelayMs: 0,
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('/users/me/profile')) {
          return new Response(JSON.stringify({ historyId: '5002' }), { status: 200 });
        }
        if (u.includes('/users/me/messages?')) {
          return new Response(JSON.stringify({ messages: [{ id: 'gm_full_1', threadId: 'thr_full_1' }] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            id: 'gm_full_1',
            threadId: 'thr_full_1',
            labelIds: ['INBOX'],
            payload: {
              mimeType: 'text/plain',
              headers: [
                { name: 'From', value: 'buyer@example.test' },
                { name: 'To', value: 'rep@archway.test' },
                { name: 'Subject', value: 'Re: hello' },
              ],
              body: { data: encodedBody },
            },
          }),
          { status: 200 },
        );
      },
    });

    const synced = await adapter.sync({}, { accessToken: 'tok_gm', privacyTier: 'full_content' });
    assert.equal(synced.optOutBodyDetectionAvailable, true);
    assert.equal(synced.messages.length, 1);
    const msg = synced.messages[0];
    assert.equal(msg.bodyText, "Don't contact me again.");
    assert.equal(msg.bodyAvailable, true);
    assert.equal(msg.bodyOmittedByPrivacyTier, false);

    const redacted = applyPrivacyTier(msg, 'full_content');
    assert.equal(redacted.bodyAvailable, true);
    assert.equal(redacted.bodyOmittedByPrivacyTier, false);
    assert.equal(redacted.bodyText, "Don't contact me again.");
  });

  it('emits bodyOmittedByPrivacyTier and optOutBodyDetectionAvailable on M365 sync', async () => {
    const adapter = new Microsoft365GraphAdapter({
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('sentitems')) {
          return new Response(JSON.stringify({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/sent-delta' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            value: [
              {
                id: 'm365_meta_1',
                conversationId: 'conv_1',
                subject: 'Re: intro',
                from: { emailAddress: { address: 'buyer@contoso.test' } },
                toRecipients: [{ emailAddress: { address: 'rep@archway.test' } }],
                receivedDateTime: '2027-01-02T10:00:00Z',
              },
            ],
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/inbox-delta',
          }),
          { status: 200 },
        );
      },
    });

    const meta = await adapter.sync({}, { accessToken: 'tok_ms', privacyTier: 'subject_and_metadata' });
    assert.equal(meta.optOutBodyDetectionAvailable, false);
    assert.equal(meta.messages.length, 1);
    assert.equal(meta.messages[0].bodyAvailable, false);
    assert.equal(meta.messages[0].bodyOmittedByPrivacyTier, true);

    const full = await adapter.sync({}, { accessToken: 'tok_ms', privacyTier: 'full_content' });
    assert.equal(full.optOutBodyDetectionAvailable, true);
    assert.equal(full.messages[0].bodyOmittedByPrivacyTier, false);
  });

  it('keeps bodyAvailable=false and bodyOmittedByPrivacyTier=true on Gmail format=metadata even when truncated snippet is present', async () => {
    const adapter = new GmailWorkspaceAdapter({
      retryBaseDelayMs: 0,
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('/users/me/profile')) {
          return new Response(JSON.stringify({ historyId: '5010' }), { status: 200 });
        }
        if (u.includes('/users/me/messages?')) {
          return new Response(JSON.stringify({ messages: [{ id: 'gm_snip_1', threadId: 'thr_snip_1' }] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            id: 'gm_snip_1',
            threadId: 'thr_snip_1',
            labelIds: ['INBOX'],
            snippet: 'Thanks for reaching out, quick question about your enterprise pricing tiers...',
            payload: {
              headers: [
                { name: 'From', value: 'Buyer <buyer.snip@example.test>' },
                { name: 'To', value: 'rep@archway.test' },
                { name: 'Subject', value: 'Re: intro' },
              ],
            },
          }),
          { status: 200 },
        );
      },
    });

    const synced = await adapter.sync({}, { accessToken: 'tok_gm', privacyTier: 'subject_and_metadata' });
    assert.equal(synced.optOutBodyDetectionAvailable, false);
    assert.equal(synced.messages.length, 1);
    const msg = synced.messages[0];
    assert.match(msg.bodyText ?? '', /Thanks for reaching out/);
    assert.equal(msg.bodyAvailable, false);
    assert.equal(msg.bodyOmittedByPrivacyTier, true);

    const redacted = applyPrivacyTier(msg, 'subject_and_metadata');
    assert.equal(redacted.bodyText, null);
    assert.equal(redacted.bodyAvailable, false);
    assert.equal(redacted.bodyOmittedByPrivacyTier, true);
  });

  it('keeps bodyAvailable=false and bodyOmittedByPrivacyTier=true on M365 subject_and_metadata even when truncated bodyPreview is present', async () => {
    const adapter = new Microsoft365GraphAdapter({
      fetch: async (url) => {
        const u = String(url);
        if (u.includes('sentitems')) {
          return new Response(JSON.stringify({ value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/sent-delta' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            value: [
              {
                id: 'm365_preview_1',
                conversationId: 'conv_prev_1',
                subject: 'Re: deck',
                bodyPreview: 'Thanks for the deck, quick question about implementation timeline...',
                from: { emailAddress: { address: 'buyer.prev@contoso.test' } },
                toRecipients: [{ emailAddress: { address: 'rep@archway.test' } }],
                receivedDateTime: '2027-01-02T10:00:00Z',
              },
            ],
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/inbox-delta',
          }),
          { status: 200 },
        );
      },
    });

    const synced = await adapter.sync({}, { accessToken: 'tok_ms', privacyTier: 'subject_and_metadata' });
    assert.equal(synced.optOutBodyDetectionAvailable, false);
    assert.equal(synced.messages.length, 1);
    const msg = synced.messages[0];
    assert.match(msg.bodyText ?? '', /Thanks for the deck/);
    assert.equal(msg.bodyAvailable, false);
    assert.equal(msg.bodyOmittedByPrivacyTier, true);

    const redacted = applyPrivacyTier(msg, 'subject_and_metadata');
    assert.equal(redacted.bodyText, null);
    assert.equal(redacted.bodyAvailable, false);
    assert.equal(redacted.bodyOmittedByPrivacyTier, true);
  });
});
