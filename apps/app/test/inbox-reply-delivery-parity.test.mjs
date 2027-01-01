import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const {
  InboxWorkspace,
  buildInboxReplyPayload,
  classifyInboxReplyResponse,
  classifyMailboxSendResponse,
  isSimulatedEmailResponse,
  MAILBOX_RECONNECT_HREF,
} = require('../src/components/InboxWorkspace.tsx');

test('InboxWorkspace reply classification marks both sandbox and shadow_sink as simulated (never claiming sent)', () => {
  for (const payload of [
    { ok: true, provider: 'sandbox', providerMessageId: 'sbx_1' },
    { ok: true, provider: 'shadow_sink', providerMessageId: 'shdw_1' },
    { ok: true, provider: 'shadow', providerMessageId: 'shdw_2' },
    { ok: true, provider: 'gmail', simulated: true, delivery_status: 'simulated', providerMessageId: 'shdw_3' },
    { ok: true, provider: 'resend', delivery_status: 'simulated', providerMessageId: 'shdw_4' },
  ]) {
    assert.equal(isSimulatedEmailResponse(payload), true, JSON.stringify(payload));

    const replyOutcome = classifyInboxReplyResponse(201, true, payload, 'buyer@northstar.example');
    assert.equal(replyOutcome.kind, 'simulated', JSON.stringify(payload));
    assert.equal(replyOutcome.simulated, true);
    assert.match(replyOutcome.notice, /Simulated only - no external email was sent/i);
    assert.doesNotMatch(replyOutcome.notice, /^Sent reply/i);

    const mailboxOutcome = classifyMailboxSendResponse(201, true, payload, 'buyer@northstar.example');
    assert.equal(mailboxOutcome.kind, 'simulated', JSON.stringify(payload));
    assert.equal(mailboxOutcome.simulated, true);
    assert.doesNotMatch(mailboxOutcome.notice, /^Email sent/i);
  }

  const realReply = classifyInboxReplyResponse(
    201,
    true,
    {
      ok: true,
      provider: 'gmail',
      transport_provider: 'gmail',
      simulated: false,
      delivery_status: 'provider_accepted',
      providerMessageId: 'gm_live_42',
    },
    'buyer@northstar.example',
  );
  assert.deepEqual(realReply, {
    kind: 'sent',
    simulated: false,
    notice: 'Sent reply to buyer@northstar.example.',
  });

  // 503 MAILBOX_CREDENTIALS_UNAVAILABLE surfaces reconnect CTA
  const disconnected = classifyInboxReplyResponse(
    503,
    false,
    {
      ok: false,
      error: {
        code: 'MAILBOX_CREDENTIALS_UNAVAILABLE',
        message: 'Mailbox credentials are unavailable or disconnected.',
        details: { reconnect_required: true },
      },
    },
    'buyer@northstar.example',
  );
  assert.equal(disconnected.kind, 'error');
  assert.equal(disconnected.reconnectRequired, true);
  assert.equal(disconnected.reconnectHref, MAILBOX_RECONNECT_HREF);
});

test('buildInboxReplyPayload preserves mailbox_id, thread_id, and in_reply_to_message_id when replying to an inbox thread', () => {
  const full = buildInboxReplyPayload({
    toEmail: ' buyer@northstar.example ',
    subject: ' Re: Proposal ',
    text: ' Happy to clarify pricing. ',
    mailboxId: '01944444-3000-7000-8000-000000000010',
    threadId: 'gm_thread_abc',
    inReplyToMessageId: '<orig-1@northstar.example>',
  });
  assert.deepEqual(full, {
    to_email: 'buyer@northstar.example',
    subject: 'Re: Proposal',
    text: 'Happy to clarify pricing.',
    mailbox_id: '01944444-3000-7000-8000-000000000010',
    thread_id: 'gm_thread_abc',
    in_reply_to_message_id: '<orig-1@northstar.example>',
  });

  const minimal = buildInboxReplyPayload({
    toEmail: 'buyer@northstar.example',
    subject: 'Hello',
    text: 'Transactional reply',
  });
  assert.deepEqual(minimal, {
    to_email: 'buyer@northstar.example',
    subject: 'Hello',
    text: 'Transactional reply',
  });
});

test('InboxWorkspace SSR clearly renders shadow_sink simulation warning and connected mailbox sender', () => {
  const thread = {
    thread_key: 'person:p1',
    record_title: 'Nadia Chen',
    object_slug: 'person',
    record_id: 'p1',
    contact_email: 'nadia@northstar.example',
    latest_subject: 'Pricing inquiry',
    messages: [],
    message_count: 1,
    latest_occurred_at: new Date().toISOString(),
    latest_direction: 'inbound',
  };

  // Shadow sink transactional transport renders simulated warning & Simulate reply button
  const shadowHtml = renderToStaticMarkup(
    createElement(InboxWorkspace, {
      initialData: {
        ok: true,
        integrations: { mail_transport: { from: 'quotes@crm.example.org', provider: 'shadow_sink' } },
        threads: [thread],
      },
    }),
  );
  assert.match(shadowHtml, /Simulated mode \(shadow sink\)\. No external email will be sent\./);
  assert.match(shadowHtml, /Simulate reply/);

  // Mailbox-backed thread defaults reply sender to the connected Gmail mailbox
  const mbId = '01944444-3000-7000-8000-000000000010';
  const mailboxHtml = renderToStaticMarkup(
    createElement(InboxWorkspace, {
      initialData: {
        ok: true,
        integrations: { mail_transport: { from: 'quotes@crm.example.org', provider: 'resend' } },
        mailboxes: [{ id: mbId, email_address: 'founder@acme.example', provider: 'gmail', status: 'active' }],
        threads: [
          {
            ...thread,
            mailbox_id: mbId,
            mailbox_email: 'founder@acme.example',
            mailbox_provider: 'gmail',
            in_reply_to_message_id: 'gm_msg_orig_1',
          },
        ],
      },
    }),
  );
  assert.match(mailboxHtml, /From founder@acme\.example \(Gmail\)/);
  assert.match(mailboxHtml, /Send reply/);
});
