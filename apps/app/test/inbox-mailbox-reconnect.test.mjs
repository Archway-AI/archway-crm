import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const {
  classifyMailboxSendResponse,
  MAILBOX_RECONNECT_HREF,
  MailboxSendErrorBanner,
  submitMailboxOrContactEmail,
} = require('../src/components/InboxWorkspace.tsx');

test('Inbox mailbox send classifies 503 MAILBOX_CREDENTIALS_UNAVAILABLE as a reconnect error and renders clickable reconnect CTA', async () => {
  const requests = [];
  const draft = {
    mailboxId: 'mb_gmail_disconnected',
    contactId: '',
    toEmail: 'buyer@northstar.example',
    subject: 'Follow up on proposal',
    body: 'Draft text that must remain intact.',
  };

  const outcome = await submitMailboxOrContactEmail({
    ...draft,
    idempotencyKey: 'idem_r2_ui_1',
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), init });
      return new Response(
        JSON.stringify({
          ok: false,
          error: {
            code: 'MAILBOX_CREDENTIALS_UNAVAILABLE',
            message:
              'Mailbox credentials are unavailable or disconnected. Reconnect this mailbox in Governance -> Mailboxes before sending.',
            details: { reconnect_required: true },
          },
        }),
        { status: 503, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/crm/mailboxes/mb_gmail_disconnected/send');
  assert.equal(outcome.kind, 'error');
  assert.equal(outcome.reconnectRequired, true);
  assert.equal(outcome.reconnectHref, '/governance?section=mailboxes');
  assert.match(outcome.message, /Reconnect this mailbox/i);

  // Simulate composer state update on error: no onSent callback, draft untouched, banner rendered with Reconnect mailbox link
  let sentCalls = 0;
  let draftCleared = false;
  if (outcome.kind !== 'error') {
    sentCalls += 1;
    draftCleared = true;
  }
  assert.equal(sentCalls, 0);
  assert.equal(draftCleared, false);
  assert.equal(draft.body, 'Draft text that must remain intact.');

  const bannerHtml = renderToStaticMarkup(
    createElement(MailboxSendErrorBanner, {
      message: outcome.message,
      reconnectRequired: outcome.reconnectRequired,
    }),
  );

  assert.match(bannerHtml, /role="alert"/);
  assert.match(bannerHtml, /Reconnect this mailbox/);
  assert.match(bannerHtml, /href="\/governance\?section=mailboxes"[^>]*>Reconnect mailbox<\/a>/);
});

test('Inbox mailbox send distinguishes simulated delivery from real provider_accepted sends', async () => {
  const simulatedOutcome = await submitMailboxOrContactEmail({
    mailboxId: 'mb_shadow_1',
    contactId: '',
    toEmail: 'buyer@northstar.example',
    subject: 'Shadow run',
    body: 'Testing shadow fence',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          ok: true,
          provider: 'gmail',
          delivery_status: 'simulated',
          simulated: true,
          external_message_id: 'shdw_crm_1',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });

  assert.equal(simulatedOutcome.kind, 'simulated');
  assert.equal(simulatedOutcome.simulated, true);
  assert.doesNotMatch(simulatedOutcome.notice, /^Email sent/i);
  assert.match(simulatedOutcome.notice, /Simulated delivery/i);

  const realOutcome = await submitMailboxOrContactEmail({
    mailboxId: 'mb_gmail_live',
    contactId: '',
    toEmail: 'buyer@northstar.example',
    subject: 'Live email',
    body: 'Sent for real',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          ok: true,
          provider: 'gmail',
          delivery_status: 'provider_accepted',
          simulated: false,
          external_message_id: 'gm_live_999',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
  });

  assert.equal(realOutcome.kind, 'sent');
  assert.equal(realOutcome.simulated, false);
  assert.equal(realOutcome.notice, 'Email sent to buyer@northstar.example.');

  // Non-credential error omits the reconnect CTA
  const nonCredErr = classifyMailboxSendResponse(
    403,
    false,
    { ok: false, error: { code: 'CONSENT_WITHDRAWN', message: 'Recipient withdrew consent' } },
    'optout@northstar.example',
  );
  assert.equal(nonCredErr.kind, 'error');
  assert.equal(nonCredErr.reconnectRequired, false);

  const plainBanner = renderToStaticMarkup(
    createElement(MailboxSendErrorBanner, { message: nonCredErr.message, reconnectRequired: false }),
  );
  assert.match(plainBanner, /role="alert"/);
  assert.match(plainBanner, /Recipient withdrew consent/);
  assert.doesNotMatch(plainBanner, new RegExp(MAILBOX_RECONNECT_HREF.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // 503 UPSTREAM_UNAVAILABLE (CRM API outage) must NOT show the misleading "Reconnect mailbox" button
  const upstreamOutage = classifyMailboxSendResponse(
    503,
    false,
    {
      ok: false,
      error: {
        code: 'UPSTREAM_UNAVAILABLE',
        message: 'CRM API is unreachable. Check your server and try again.',
      },
    },
    'buyer@northstar.example',
  );
  assert.equal(upstreamOutage.kind, 'error');
  assert.equal(upstreamOutage.reconnectRequired, false);
  assert.equal(upstreamOutage.reconnectHref, undefined);
  assert.match(upstreamOutage.message, /CRM API is unreachable/i);

  const outageBanner = renderToStaticMarkup(
    createElement(MailboxSendErrorBanner, {
      message: upstreamOutage.message,
      reconnectRequired: upstreamOutage.reconnectRequired,
    }),
  );
  assert.match(outageBanner, /role="alert"/);
  assert.doesNotMatch(outageBanner, /Reconnect mailbox/);
});
