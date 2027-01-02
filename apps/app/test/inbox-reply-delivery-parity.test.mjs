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
  applySentMessageToThread,
  buildInboxReplyPayload,
  classifyInboxReplyResponse,
  classifyMailboxSendResponse,
  hasOriginalEmailSubject,
  isRfc5322MessageId,
  isSimulatedEmailResponse,
  MAILBOX_RECONNECT_HREF,
  resolveDefaultReplySubject,
  resolveReplyMailboxId,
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

  // Cross-mailbox switch suppresses thread_id and in_reply_to_message_id from the original mailbox
  const mbA = '01944444-3000-7000-8000-000000000010';
  const mbB = '01944444-3000-7000-8000-000000000020';
  const switched = buildInboxReplyPayload({
    toEmail: 'buyer@northstar.example',
    subject: 'Re: Proposal',
    text: 'Switching to secondary mailbox.',
    mailboxId: mbB,
    threadMailboxId: mbA,
    threadId: 'gm_thread_abc',
    inReplyToMessageId: '<orig-1@northstar.example>',
  });
  assert.deepEqual(switched, {
    to_email: 'buyer@northstar.example',
    subject: 'Re: Proposal',
    text: 'Switching to secondary mailbox.',
    mailbox_id: mbB,
  });

  // Same-mailbox reply suppresses synthetic IMAP fallback IDs (which ImapSmtpMailboxAdapter rejects with 403 INVALID_MESSAGE_ID)
  assert.equal(isRfc5322MessageId('imap:12345:67'), false);
  assert.equal(isRfc5322MessageId('gm_msg_orig_1'), false);
  assert.equal(isRfc5322MessageId('<orig-1@northstar.example>'), true);

  const syntheticImap = buildInboxReplyPayload({
    toEmail: 'buyer@northstar.example',
    subject: 'Re: Proposal',
    text: 'Replying over IMAP/SMTP.',
    mailboxId: mbA,
    threadMailboxId: mbA,
    threadId: 'imap_thread_1',
    inReplyToMessageId: 'imap:12345:67',
  });
  assert.deepEqual(syntheticImap, {
    to_email: 'buyer@northstar.example',
    subject: 'Re: Proposal',
    text: 'Replying over IMAP/SMTP.',
    mailbox_id: mbA,
    thread_id: 'imap_thread_1',
  });

  // Same-mailbox reply with a real RFC 5322 Message-ID forwards both thread_id and in_reply_to_message_id
  const sameMailboxRfc = buildInboxReplyPayload({
    toEmail: 'buyer@northstar.example',
    subject: 'Re: Proposal',
    text: 'Replying on same mailbox.',
    mailboxId: mbA,
    threadMailboxId: mbA,
    threadId: 'imap_thread_1',
    inReplyToMessageId: '<orig-1@northstar.example>',
  });
  assert.deepEqual(sameMailboxRfc, {
    to_email: 'buyer@northstar.example',
    subject: 'Re: Proposal',
    text: 'Replying on same mailbox.',
    mailbox_id: mbA,
    thread_id: 'imap_thread_1',
    in_reply_to_message_id: '<orig-1@northstar.example>',
  });
});

test('InboxWorkspace SSR excludes capture-only bcc mailboxes, preserves revoked sendable mailboxes, and treats shadow_sink as simulated even with active Gmail', () => {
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
            in_reply_to_message_id: '<gm-orig-1@northstar.example>',
          },
        ],
      },
    }),
  );
  assert.match(mailboxHtml, /From founder@acme\.example \(Gmail\)/);
  assert.match(mailboxHtml, /Send reply/);

  // Blocking #1: BCC-captured thread with a BCC-only mailbox falls back to workspace sender (never selecting BCC)
  const bccMbId = '01944444-3000-7000-8000-0000000000bb';
  const revokedGmailId = '01944444-3000-7000-8000-0000000000cc';
  assert.equal(
    resolveReplyMailboxId(
      [{ id: bccMbId, provider: 'bcc' }],
      bccMbId,
    ),
    '',
  );
  assert.equal(
    resolveReplyMailboxId(
      [{ id: bccMbId, provider: 'bcc' }],
      bccMbId,
      bccMbId,
    ),
    '',
  );
  // Disconnected/revoked sendable mailbox remains selected so backend fails closed with 503 + reconnect CTA
  assert.equal(
    resolveReplyMailboxId(
      [{ id: revokedGmailId, provider: 'gmail' }],
      revokedGmailId,
    ),
    revokedGmailId,
  );

  const bccPayload = buildInboxReplyPayload({
    toEmail: 'nadia@northstar.example',
    subject: 'Re: Pricing inquiry',
    text: 'Following up.',
    mailboxId: resolveReplyMailboxId([{ id: bccMbId, provider: 'bcc' }], bccMbId) || undefined,
    threadMailboxId: bccMbId,
    threadId: 'bcc_thread_1',
    inReplyToMessageId: '<orig-bcc@northstar.example>',
  });
  assert.equal('mailbox_id' in bccPayload, false);
  assert.equal('in_reply_to_message_id' in bccPayload, false);

  const bccHtml = renderToStaticMarkup(
    createElement(InboxWorkspace, {
      initialData: {
        ok: true,
        integrations: { mail_transport: { from: 'quotes@crm.example.org', provider: 'resend' } },
        mailboxes: [{ id: bccMbId, email_address: 'bcc-capture@inbound.example', provider: 'bcc', status: 'active' }],
        threads: [
          {
            ...thread,
            mailbox_id: bccMbId,
            mailbox_email: 'bcc-capture@inbound.example',
            mailbox_provider: 'bcc',
          },
        ],
      },
    }),
  );
  assert.match(bccHtml, /From quotes@crm\.example\.org/);
  assert.doesNotMatch(bccHtml, /bcc-capture@inbound\.example/);
  assert.match(bccHtml, /Send reply/);

  // Blocking #2: shadow_sink with an active Gmail mailbox selected MUST still show simulated warning & Simulate reply CTA
  for (const shadowProvider of ['shadow_sink', 'shadow']) {
    const shadowWithGmailHtml = renderToStaticMarkup(
      createElement(InboxWorkspace, {
        initialData: {
          ok: true,
          integrations: { mail_transport: { from: 'quotes@crm.example.org', provider: shadowProvider } },
          mailboxes: [{ id: mbId, email_address: 'founder@acme.example', provider: 'gmail', status: 'active' }],
          threads: [
            {
              ...thread,
              mailbox_id: mbId,
              mailbox_email: 'founder@acme.example',
              mailbox_provider: 'gmail',
            },
          ],
        },
      }),
    );
    assert.match(shadowWithGmailHtml, /From founder@acme\.example \(Gmail\)/, shadowProvider);
    assert.match(shadowWithGmailHtml, /Simulated mode \(shadow sink\)\. No external email will be sent\./, shadowProvider);
    assert.match(shadowWithGmailHtml, /Simulate reply/, shadowProvider);
    assert.doesNotMatch(shadowWithGmailHtml, />Send reply</, shadowProvider);
  }

  // Sandbox transactional transport with an active Gmail mailbox still sends live through Gmail
  const sandboxWithGmailHtml = renderToStaticMarkup(
    createElement(InboxWorkspace, {
      initialData: {
        ok: true,
        integrations: { mail_transport: { from: 'quotes@crm.example.org', provider: 'sandbox' } },
        mailboxes: [{ id: mbId, email_address: 'founder@acme.example', provider: 'gmail', status: 'active' }],
        threads: [
          {
            ...thread,
            mailbox_id: mbId,
            mailbox_email: 'founder@acme.example',
            mailbox_provider: 'gmail',
          },
        ],
      },
    }),
  );
  assert.match(sandboxWithGmailHtml, /From founder@acme\.example \(Gmail\)/);
  assert.match(sandboxWithGmailHtml, />Send reply</);
  assert.doesNotMatch(sandboxWithGmailHtml, /Test mode\. No email goes to the buyer\./);

  // Polish #2: active Gmail mailbox with empty workspace senderEmail still enables reply submission
  const mailboxOnlyHtml = renderToStaticMarkup(
    createElement(InboxWorkspace, {
      initialData: {
        ok: true,
        integrations: { mail_transport: { from: '', provider: 'resend' } },
        mailboxes: [{ id: mbId, email_address: 'founder@acme.example', provider: 'gmail', status: 'active' }],
        threads: [
          {
            ...thread,
            mailbox_id: mbId,
            mailbox_email: 'founder@acme.example',
            mailbox_provider: 'gmail',
          },
        ],
      },
    }),
  );
  assert.match(mailboxOnlyHtml, /From founder@acme\.example \(Gmail\)/);
  assert.match(mailboxOnlyHtml, /<button type="submit"[^>]*>Send reply<\/button>/);
  assert.doesNotMatch(mailboxOnlyHtml, /<button type="submit"[^>]*disabled[^>]*>Send reply<\/button>/);
});

test('resolveDefaultReplySubject preserves real email subjects, NEVER fabricates Re: <Contact Name>, prompts for new thread when subjectless, and handles MAILBOX_INSUFFICIENT_SCOPE + EMAIL_DELIVERY_UNCERTAIN', () => {
  assert.equal(
    hasOriginalEmailSubject({ latest_subject: 'Annual renewal pricing' }),
    true,
  );
  assert.equal(
    resolveDefaultReplySubject({ latest_subject: 'Annual renewal pricing', record_title: 'Chris Park' }),
    'Re: Annual renewal pricing',
  );
  assert.equal(
    resolveDefaultReplySubject({ latest_subject: 'Re: Annual renewal pricing', record_title: 'Chris Park' }),
    'Re: Annual renewal pricing',
  );
  assert.equal(
    resolveDefaultReplySubject({
      latest_subject: 'Email from chris@example.org: SOC 2 questionnaire',
      record_title: 'Chris Park',
    }),
    'Re: SOC 2 questionnaire',
  );

  // Redacted, role-restricted, empty, or subjectless threads NEVER fabricate "Re: Chris Park"
  for (const missingSubject of [
    'Email from chris@example.org [subject redacted · metadata_only]',
    'Email details are restricted by your role policy',
    '(no subject)',
    'Email from chris@example.org: (no subject)',
    '',
    null,
  ]) {
    assert.equal(hasOriginalEmailSubject({ latest_subject: missingSubject }), false, String(missingSubject));
    const resolved = resolveDefaultReplySubject({ latest_subject: missingSubject, record_title: 'Chris Park' });
    assert.equal(resolved, '', `subject must remain empty when original subject is unavailable (${String(missingSubject)})`);
    assert.notEqual(resolved, 'Re: Chris Park');
    assert.doesNotMatch(resolved, /Chris Park/i);
  }

  // When no original subject exists, preserveThread: false omits Gmail thread_id and in_reply_to_message_id
  const mbId = '01944444-3000-7000-8000-000000000010';
  const newThreadPayload = buildInboxReplyPayload({
    toEmail: 'chris@example.org',
    subject: 'Follow-up on renewal',
    text: 'Starting a fresh thread.',
    mailboxId: mbId,
    threadMailboxId: mbId,
    threadId: 'gm_thread_redacted',
    inReplyToMessageId: '<redacted-1@example.org>',
    preserveThread: false,
  });
  assert.deepEqual(newThreadPayload, {
    to_email: 'chris@example.org',
    subject: 'Follow-up on renewal',
    text: 'Starting a fresh thread.',
    mailbox_id: mbId,
  });

  // SSR on a legacy metadata_only thread shows the explicit prompt and NEVER renders "Re: Chris Park"
  const redactedHtml = renderToStaticMarkup(
    createElement(InboxWorkspace, {
      initialData: {
        ok: true,
        integrations: { mail_transport: { from: 'quotes@crm.example.org', provider: 'resend' } },
        mailboxes: [{ id: mbId, email_address: 'founder@acme.example', provider: 'gmail', status: 'active' }],
        threads: [
          {
            thread_key: 'person:p_chris',
            record_title: 'Chris Park',
            object_slug: 'person',
            record_id: 'p_chris',
            contact_email: 'chris@example.org',
            mailbox_id: mbId,
            mailbox_email: 'founder@acme.example',
            mailbox_provider: 'gmail',
            provider_thread_id: 'gm_thread_redacted',
            in_reply_to_message_id: '<redacted-1@example.org>',
            latest_subject: 'Email from chris@example.org [subject redacted · metadata_only]',
            messages: [],
            message_count: 1,
            latest_occurred_at: new Date().toISOString(),
            latest_direction: 'inbound',
          },
        ],
      },
    }),
  );
  assert.doesNotMatch(redactedHtml, /Re: Chris Park/);
  assert.match(redactedHtml, /No original email subject available/);

  // 403 MAILBOX_INSUFFICIENT_SCOPE surfaces reconnect / re-consent CTA
  const insufficientScope = classifyInboxReplyResponse(
    403,
    false,
    {
      ok: false,
      error: {
        code: 'MAILBOX_INSUFFICIENT_SCOPE',
        message: 'Microsoft 365 mailbox lacks Mail.ReadWrite. Reconnect and re-consent.',
        details: { reconnect_required: true },
      },
    },
    'chris@example.org',
  );
  assert.equal(insufficientScope.kind, 'error');
  assert.equal(insufficientScope.reconnectRequired, true);
  assert.equal(insufficientScope.reconnectHref, MAILBOX_RECONNECT_HREF);

  // 409 EMAIL_DELIVERY_UNCERTAIN must be treated as unconfirmed (warning banner, never safe auto-retry)
  const uncertainOutcome = classifyInboxReplyResponse(
    409,
    false,
    {
      ok: false,
      error: {
        code: 'EMAIL_DELIVERY_UNCERTAIN',
        message: 'A prior outbound email with this Idempotency-Key has uncertain delivery.',
      },
    },
    'chris@example.org',
  );
  assert.equal(uncertainOutcome.kind, 'unconfirmed');
});

test('applySentMessageToThread keeps redacted metadata_only threads detached so a second send before reload never attaches to the old redacted thread ID', () => {
  const mbId = '01944444-3000-7000-8000-000000000010';
  const redactedThread = {
    thread_key: `mailbox:${mbId}:thread:gm_thread_redacted`,
    object_slug: 'person',
    record_id: 'p_chris',
    record_title: 'Chris Park',
    contact_email: 'chris@example.org',
    mailbox_id: mbId,
    mailbox_email: 'founder@acme.example',
    mailbox_provider: 'gmail',
    provider_thread_id: 'gm_thread_redacted',
    thread_id: 'gm_thread_redacted',
    in_reply_to_message_id: '<redacted-1@example.org>',
    latest_direction: 'inbound',
    latest_subject: 'Email from chris@example.org [subject redacted · metadata_only]',
    latest_occurred_at: '2027-01-01T10:00:00.000Z',
    message_count: 1,
    messages: [],
  };

  // First send starts a brand new thread (preserveThread: false)
  const firstPreserve = hasOriginalEmailSubject(redactedThread);
  assert.equal(firstPreserve, false);
  const firstPayload = buildInboxReplyPayload({
    toEmail: 'chris@example.org',
    subject: 'New renewal kickoff',
    text: 'Starting a fresh thread.',
    mailboxId: mbId,
    threadMailboxId: redactedThread.mailbox_id,
    threadId: redactedThread.provider_thread_id ?? redactedThread.thread_id,
    inReplyToMessageId: redactedThread.in_reply_to_message_id,
    preserveThread: firstPreserve,
  });
  assert.deepEqual(firstPayload, {
    to_email: 'chris@example.org',
    subject: 'New renewal kickoff',
    text: 'Starting a fresh thread.',
    mailbox_id: mbId,
  });

  // Update client thread state after first send (before reload)
  const afterFirst = applySentMessageToThread(
    redactedThread,
    {
      id: 'local-msg-1',
      direction: 'outbound',
      summary: 'Email to chris@example.org: New renewal kickoff',
      body_text: 'Starting a fresh thread.',
      actor_id: 'founder',
      actor_kind: 'user',
      occurred_at: '2027-01-01T10:05:00.000Z',
    },
    { preserveThread: firstPreserve },
  );

  assert.equal(afterFirst.latest_subject, redactedThread.latest_subject);
  assert.equal(afterFirst.provider_thread_id, null);
  assert.equal(afterFirst.thread_id, null);
  assert.equal(afterFirst.in_reply_to_message_id, null);
  assert.equal(afterFirst.message_count, 2);
  assert.equal(afterFirst.messages.length, 1);

  // Second send before reload must NEVER attach to gm_thread_redacted or <redacted-1@example.org>
  assert.equal(hasOriginalEmailSubject(afterFirst), false);
  assert.equal(resolveDefaultReplySubject(afterFirst), '');
  const secondPayload = buildInboxReplyPayload({
    toEmail: 'chris@example.org',
    subject: 'Second follow-up',
    text: 'Another note before reload.',
    mailboxId: mbId,
    threadMailboxId: afterFirst.mailbox_id,
    threadId: afterFirst.provider_thread_id ?? afterFirst.thread_id ?? undefined,
    inReplyToMessageId: afterFirst.in_reply_to_message_id ?? undefined,
    preserveThread: hasOriginalEmailSubject(afterFirst),
  });
  assert.deepEqual(secondPayload, {
    to_email: 'chris@example.org',
    subject: 'Second follow-up',
    text: 'Another note before reload.',
    mailbox_id: mbId,
  });
  assert.equal('thread_id' in secondPayload, false);
  assert.equal('in_reply_to_message_id' in secondPayload, false);

  // Positive control: normal thread with real subject preserves thread IDs and updates latest_subject
  const normalThread = {
    ...redactedThread,
    latest_subject: 'Annual renewal pricing',
    provider_thread_id: 'gm_thread_live',
    thread_id: 'gm_thread_live',
    in_reply_to_message_id: '<live-1@example.org>',
  };
  const afterNormal = applySentMessageToThread(
    normalThread,
    {
      id: 'local-msg-2',
      direction: 'outbound',
      summary: 'Email to chris@example.org: Re: Annual renewal pricing',
      body_text: 'Reply on thread.',
      actor_id: 'founder',
      actor_kind: 'user',
      occurred_at: '2027-01-01T10:10:00.000Z',
    },
    { preserveThread: true },
  );
  assert.equal(afterNormal.latest_subject, 'Email to chris@example.org: Re: Annual renewal pricing');
  assert.equal(afterNormal.provider_thread_id, 'gm_thread_live');
  assert.equal(afterNormal.in_reply_to_message_id, '<live-1@example.org>');
});
