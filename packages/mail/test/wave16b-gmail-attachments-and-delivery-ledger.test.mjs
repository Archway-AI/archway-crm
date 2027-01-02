import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyPrivacyTier,
  computeMailAttemptRequestDigest,
  computeProviderIdempotencyExpiresAt,
  evaluatePriorMailAttemptRetrySafety,
  fetchGmailBackfillPage,
  GmailWorkspaceAdapter,
  RESEND_IDEMPOTENCY_TTL_MS,
} from '../dist/index.js';

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('Wave 16B P0-4: Gmail attachmentId body retrieval & explicit contentStatus', () => {
  const anchorAt = '2026-12-31T00:00:00.000Z';
  const sinceAt = '2026-12-01T00:00:00.000Z';

  it('GmailWorkspaceAdapter.sync fetches text/plain attachmentId on full_content and sets contentStatus=complete, bodyAvailable=true', async () => {
    const fetchedUrls = [];
    const optOutText = 'Thanks for writing.\n\nPlease unsubscribe and stop emailing me immediately.';
    const fetchImpl = async (url) => {
      const s = String(url);
      fetchedUrls.push(s);
      if (s.endsWith('/users/me/profile')) {
        return jsonResponse({ emailAddress: 'rep@acme.io', historyId: '500' });
      }
      if (s.includes('/users/me/messages?')) {
        return jsonResponse({ messages: [{ id: 'gm_att_1', threadId: 'th_att_1' }] });
      }
      if (s.includes('/users/me/messages/gm_att_1?format=full')) {
        return jsonResponse({
          id: 'gm_att_1',
          threadId: 'th_att_1',
          labelIds: ['INBOX'],
          internalDate: String(Date.parse('2026-12-20T12:00:00.000Z')),
          snippet: 'Thanks for writing.',
          payload: {
            mimeType: 'multipart/alternative',
            headers: [
              { name: 'From', value: 'Buyer <buyer@example.com>' },
              { name: 'To', value: 'rep@acme.io' },
              { name: 'Subject', value: 'Re: Intro' },
            ],
            parts: [
              {
                mimeType: 'text/plain',
                filename: '',
                body: { attachmentId: 'att_plain_1', size: Buffer.byteLength(optOutText, 'utf8') },
              },
            ],
          },
        });
      }
      if (s.endsWith('/users/me/messages/gm_att_1/attachments/att_plain_1')) {
        return jsonResponse({
          size: Buffer.byteLength(optOutText, 'utf8'),
          data: Buffer.from(optOutText, 'utf8').toString('base64url'),
        });
      }
      return new Response('not found', { status: 404 });
    };

    const adapter = new GmailWorkspaceAdapter({ fetch: fetchImpl, retryBaseDelayMs: 0 });
    const synced = await adapter.sync({}, { accessToken: 'tok', privacyTier: 'full_content' });
    assert.equal(synced.messages.length, 1);
    const msg = synced.messages[0];
    assert.equal(msg.bodyAvailable, true);
    assert.equal(msg.bodyOmittedByPrivacyTier, false);
    assert.equal(msg.contentStatus, 'complete');
    assert.match(String(msg.bodyText), /Please unsubscribe and stop emailing me/);
    assert.ok(
      fetchedUrls.some((u) => u.endsWith('/users/me/messages/gm_att_1/attachments/att_plain_1')),
      'Expected Gmail attachment endpoint fetch',
    );

    const redacted = applyPrivacyTier(msg, 'full_content');
    assert.equal(redacted.bodyAvailable, true);
    assert.equal(redacted.contentStatus, 'complete');
  });

  it('GmailWorkspaceAdapter.sync NEVER promotes snippet to bodyAvailable=true when attachmentId fetch fails or only snippet exists', async () => {
    const fetchImpl = async (url) => {
      const s = String(url);
      if (s.endsWith('/users/me/profile')) {
        return jsonResponse({ emailAddress: 'rep@acme.io', historyId: '501' });
      }
      if (s.includes('/users/me/messages?')) {
        return jsonResponse({
          messages: [
            { id: 'gm_att_fail', threadId: 'th_fail' },
            { id: 'gm_snippet_only', threadId: 'th_snip' },
            { id: 'gm_att_oversize', threadId: 'th_big' },
            { id: 'gm_real_file_att', threadId: 'th_file' },
          ],
        });
      }
      if (s.includes('/users/me/messages/gm_att_fail?format=full')) {
        return jsonResponse({
          id: 'gm_att_fail',
          threadId: 'th_fail',
          labelIds: ['INBOX'],
          internalDate: String(Date.parse('2026-12-20T12:00:00.000Z')),
          snippet: 'Thanks for writing.',
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: 'fail@example.com' },
              { name: 'To', value: 'rep@acme.io' },
              { name: 'Subject', value: 'Re: Follow up' },
            ],
            body: { attachmentId: 'att_broken', size: 120 },
          },
        });
      }
      if (s.endsWith('/users/me/messages/gm_att_fail/attachments/att_broken')) {
        return new Response('upstream error', { status: 500 });
      }
      if (s.includes('/users/me/messages/gm_snippet_only?format=full')) {
        return jsonResponse({
          id: 'gm_snippet_only',
          threadId: 'th_snip',
          labelIds: ['INBOX'],
          internalDate: String(Date.parse('2026-12-20T12:01:00.000Z')),
          snippet: 'Thanks for writing.',
          payload: {
            mimeType: 'multipart/mixed',
            headers: [
              { name: 'From', value: 'snip@example.com' },
              { name: 'To', value: 'rep@acme.io' },
              { name: 'Subject', value: 'Re: Snippet only' },
            ],
            parts: [],
          },
        });
      }
      if (s.includes('/users/me/messages/gm_att_oversize?format=full')) {
        return jsonResponse({
          id: 'gm_att_oversize',
          threadId: 'th_big',
          labelIds: ['INBOX'],
          internalDate: String(Date.parse('2026-12-20T12:02:00.000Z')),
          snippet: 'Thanks for writing.',
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: 'big@example.com' },
              { name: 'To', value: 'rep@acme.io' },
              { name: 'Subject', value: 'Re: Huge' },
            ],
            body: { attachmentId: 'att_huge', size: 10 * 1024 * 1024 },
          },
        });
      }
      if (s.includes('/users/me/messages/gm_real_file_att?format=full')) {
        return jsonResponse({
          id: 'gm_real_file_att',
          threadId: 'th_file',
          labelIds: ['INBOX'],
          internalDate: String(Date.parse('2026-12-20T12:03:00.000Z')),
          snippet: 'See attached file.',
          payload: {
            mimeType: 'multipart/mixed',
            headers: [
              { name: 'From', value: 'file@example.com' },
              { name: 'To', value: 'rep@acme.io' },
              { name: 'Subject', value: 'Re: Attached txt' },
            ],
            parts: [
              {
                mimeType: 'text/plain',
                filename: 'notes.txt',
                headers: [{ name: 'Content-Disposition', value: 'attachment; filename="notes.txt"' }],
                body: { attachmentId: 'att_file_not_body', size: 200 },
              },
            ],
          },
        });
      }
      return new Response('not found', { status: 404 });
    };

    const adapter = new GmailWorkspaceAdapter({ fetch: fetchImpl, maxRetries: 0, retryBaseDelayMs: 0 });
    const synced = await adapter.sync({}, { accessToken: 'tok', privacyTier: 'full_content' });
    assert.equal(synced.messages.length, 4);

    const byId = new Map(synced.messages.map((m) => [m.externalMessageId, m]));
    const failed = byId.get('gm_att_fail');
    assert.equal(failed.bodyAvailable, false);
    assert.equal(failed.contentStatus, 'retrieval_failed');
    assert.equal(failed.bodyText, 'Thanks for writing.');
    assert.equal(applyPrivacyTier(failed, 'full_content').bodyAvailable, false);
    assert.equal(applyPrivacyTier(failed, 'full_content').contentStatus, 'retrieval_failed');

    const snipOnly = byId.get('gm_snippet_only');
    assert.equal(snipOnly.bodyAvailable, false);
    assert.equal(snipOnly.contentStatus, 'snippet_only');
    assert.equal(snipOnly.bodyText, 'Thanks for writing.');

    const oversize = byId.get('gm_att_oversize');
    assert.equal(oversize.bodyAvailable, false);
    assert.equal(oversize.contentStatus, 'retrieval_failed');

    const fileAtt = byId.get('gm_real_file_att');
    assert.equal(fileAtt.bodyAvailable, false);
    assert.equal(fileAtt.contentStatus, 'snippet_only');
  });

  it('fetchGmailBackfillPage retrieves attachmentId body on full_content and fails closed on attachment error or 429', async () => {
    const htmlBody = '<html><body><p>Thanks for writing.</p><p>Please unsubscribe and stop emailing me.</p></body></html>';
    const fetchImpl = async (url) => {
      const s = String(url);
      if (s.includes('/users/me/messages?q=')) {
        return jsonResponse({
          messages: [
            { id: 'bf_att_ok', threadId: 'th_ok' },
            { id: 'bf_att_err', threadId: 'th_err' },
          ],
        });
      }
      if (s.includes('/users/me/messages/bf_att_ok?format=full')) {
        return jsonResponse({
          id: 'bf_att_ok',
          threadId: 'th_ok',
          labelIds: ['INBOX'],
          internalDate: String(Date.parse('2026-12-20T12:00:00.000Z')),
          snippet: 'Thanks for writing.',
          payload: {
            mimeType: 'text/html',
            headers: [
              { name: 'From', value: 'ok@example.com' },
              { name: 'To', value: 'rep@acme.io' },
              { name: 'Subject', value: 'Re: Pricing' },
            ],
            body: { attachmentId: 'att_html_1', size: Buffer.byteLength(htmlBody, 'utf8') },
          },
        });
      }
      if (s.endsWith('/users/me/messages/bf_att_ok/attachments/att_html_1')) {
        return jsonResponse({
          size: Buffer.byteLength(htmlBody, 'utf8'),
          data: Buffer.from(htmlBody, 'utf8').toString('base64url'),
        });
      }
      if (s.includes('/users/me/messages/bf_att_err?format=full')) {
        return jsonResponse({
          id: 'bf_att_err',
          threadId: 'th_err',
          labelIds: ['INBOX'],
          internalDate: String(Date.parse('2026-12-20T12:01:00.000Z')),
          snippet: 'Thanks for writing.',
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: 'err@example.com' },
              { name: 'To', value: 'rep@acme.io' },
              { name: 'Subject', value: 'Re: Pricing' },
            ],
            body: { attachmentId: 'att_err_1', size: 80 },
          },
        });
      }
      if (s.endsWith('/users/me/messages/bf_att_err/attachments/att_err_1')) {
        return new Response('boom', { status: 503 });
      }
      return new Response('not found', { status: 404 });
    };

    const page = await fetchGmailBackfillPage({
      accessToken: 'tok',
      anchorAt,
      sinceAt,
      privacyTier: 'full_content',
      fetchImpl,
    });
    assert.equal(page.messages.length, 2);
    const okMsg = page.messages.find((m) => m.externalMessageId === 'bf_att_ok');
    assert.equal(okMsg.bodyAvailable, true);
    assert.equal(okMsg.contentStatus, 'complete');
    assert.match(String(okMsg.bodyText), /Please unsubscribe and stop emailing me/);

    const errMsg = page.messages.find((m) => m.externalMessageId === 'bf_att_err');
    assert.equal(errMsg.bodyAvailable, false);
    assert.equal(errMsg.contentStatus, 'retrieval_failed');
    assert.equal(errMsg.bodyText, 'Thanks for writing.');

    // HTTP 429 during attachment fetch pauses backfill and keeps message pending
    const page429 = await fetchGmailBackfillPage({
      accessToken: 'tok',
      anchorAt,
      sinceAt,
      privacyTier: 'full_content',
      fetchImpl: async (url) => {
        const s = String(url);
        if (s.includes('/users/me/messages?q=')) {
          return jsonResponse({ messages: [{ id: 'bf_429' }] });
        }
        if (s.includes('/users/me/messages/bf_429?format=full')) {
          return jsonResponse({
            id: 'bf_429',
            labelIds: ['INBOX'],
            snippet: 'Thanks',
            payload: {
              mimeType: 'text/plain',
              headers: [{ name: 'From', value: 'a@b.com' }, { name: 'To', value: 'rep@acme.io' }],
              body: { attachmentId: 'att_429', size: 64 },
            },
          });
        }
        if (s.endsWith('/attachments/att_429')) {
          return new Response('rate limited', { status: 429, headers: { 'retry-after': '120' } });
        }
        return new Response('not found', { status: 404 });
      },
    });
    assert.ok(page429.rateLimitedUntil);
    assert.deepEqual(page429.pendingMessageIds, ['bf_429']);
  });
});

describe('Wave 16B P0-3: Provider-aware delivery attempt retry safety ledger', () => {
  const baseMsg = {
    to: ['buyer@example.com'],
    from: 'sales@acme.test',
    subject: 'Quote accepted',
    text: 'Thank you for signing.',
    category: 'quote_proposal',
    idempotencyKey: 'quote_accept_123',
  };
  const digest = computeMailAttemptRequestDigest(baseMsg);
  const t0 = Date.parse('2026-12-20T00:00:00.000Z');
  const t0Iso = new Date(t0).toISOString();

  it('blocks switching from unresolved SES attempt to Resend or Sandbox', () => {
    const sesPrior = {
      provider: 'ses',
      from_address: baseMsg.from,
      operation_key: baseMsg.idempotencyKey,
      request_digest: digest,
      first_dispatched_at: t0Iso,
      idempotency_expires_at: null,
      supports_provider_idempotency: false,
      state: 'dispatched_unresolved',
    };

    const toResend = evaluatePriorMailAttemptRetrySafety(
      sesPrior,
      {
        provider: 'resend',
        supportsProviderIdempotency: true,
        fromAddress: baseMsg.from,
        operationKey: baseMsg.idempotencyKey,
        requestDigest: digest,
      },
      t0 + 60_000,
    );
    assert.equal(toResend.allowRetry, false);
    assert.equal(toResend.reason, 'prior_provider_non_idempotent');

    const toSandbox = evaluatePriorMailAttemptRetrySafety(
      sesPrior,
      {
        provider: 'sandbox',
        supportsProviderIdempotency: true,
        fromAddress: baseMsg.from,
        operationKey: baseMsg.idempotencyKey,
        requestDigest: digest,
      },
      t0 + 60_000,
    );
    assert.equal(toSandbox.allowRetry, false);
    assert.equal(toSandbox.reason, 'prior_provider_non_idempotent');
  });

  it('allows Resend retries within 24h while preserving first_dispatched_at, and fails closed after 24h or on provider/sender change', () => {
    const expiresAt = computeProviderIdempotencyExpiresAt('resend', t0Iso, true);
    assert.equal(expiresAt, new Date(t0 + RESEND_IDEMPOTENCY_TTL_MS).toISOString());

    const resendPrior = {
      provider: 'resend',
      from_address: baseMsg.from,
      operation_key: baseMsg.idempotencyKey,
      request_digest: digest,
      first_dispatched_at: t0Iso,
      idempotency_expires_at: expiresAt,
      supports_provider_idempotency: true,
      state: 'dispatched_unresolved',
    };

    // Within 24h: allowed and preserves original dispatch timestamp
    const withinWindow = evaluatePriorMailAttemptRetrySafety(
      resendPrior,
      {
        provider: 'resend',
        supportsProviderIdempotency: true,
        fromAddress: baseMsg.from,
        operationKey: baseMsg.idempotencyKey,
        requestDigest: digest,
      },
      t0 + 23 * 3600_000,
    );
    assert.equal(withinWindow.allowRetry, true);
    assert.equal(withinWindow.reuseOriginalDispatchAt, t0Iso);
    assert.equal(withinWindow.priorIdempotencyExpiresAt, expiresAt);

    // At 25h: blocked!
    const expired = evaluatePriorMailAttemptRetrySafety(
      resendPrior,
      {
        provider: 'resend',
        supportsProviderIdempotency: true,
        fromAddress: baseMsg.from,
        operationKey: baseMsg.idempotencyKey,
        requestDigest: digest,
      },
      t0 + 25 * 3600_000,
    );
    assert.equal(expired.allowRetry, false);
    assert.equal(expired.reason, 'idempotency_window_expired');

    // Switched provider Resend -> Sandbox: blocked!
    const providerSwitched = evaluatePriorMailAttemptRetrySafety(
      resendPrior,
      {
        provider: 'sandbox',
        supportsProviderIdempotency: true,
        fromAddress: baseMsg.from,
        operationKey: baseMsg.idempotencyKey,
        requestDigest: digest,
      },
      t0 + 60_000,
    );
    assert.equal(providerSwitched.allowRetry, false);
    assert.equal(providerSwitched.reason, 'provider_changed');

    // Changed from_address: blocked!
    const senderChanged = evaluatePriorMailAttemptRetrySafety(
      resendPrior,
      {
        provider: 'resend',
        supportsProviderIdempotency: true,
        fromAddress: 'billing@acme.test',
        operationKey: baseMsg.idempotencyKey,
        requestDigest: digest,
      },
      t0 + 60_000,
    );
    assert.equal(senderChanged.allowRetry, false);
    assert.equal(senderChanged.reason, 'from_address_changed');
  });
});
