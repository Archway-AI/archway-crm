import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyPrivacyTier,
  buildRfc5322Message,
  buildSignedBccAddress,
  CloudflareBccAdapter,
  enforceRepSendPolicy,
  GmailWorkspaceAdapter,
  ImapSmtpAdapter,
  mailboxReplyContent,
  MailPolicyError,
  Microsoft365GraphAdapter,
  verifySignedBccAddress,
} from '../dist/index.js';

test('applyPrivacyTier enforces metadata_only default and redacts secrets on full_content', () => {
  const msg = {
    externalMessageId: 'msg_1',
    direction: 'inbound',
    fromEmail: 'Maya Chen <MAYA@Northstar.io>',
    toEmails: ['alice@archway.io'],
    subject: 'Confidential pricing sk_live_1234567890abcdef1234',
    bodyText: 'Here is our API key re_abcdefghijklmnopqrstuvwxyz1234 and terms.',
    occurredAt: '2026-12-22T12:00:00Z',
  };

  const metaOnly = applyPrivacyTier(msg, 'metadata_only');
  assert.deepEqual(mailboxReplyContent(msg, 'metadata_only'), { subject: '', bodyText: '' });
  assert.deepEqual(mailboxReplyContent(msg, 'subject_and_metadata'), {
    subject: 'Confidential pricing [REDACTED]', bodyText: '',
  });
  assert.deepEqual(mailboxReplyContent(msg, 'full_content'), {
    subject: 'Confidential pricing [REDACTED]', bodyText: 'Here is our API key [REDACTED] and terms.',
  });
  assert.equal(metaOnly.fromEmail, 'maya@northstar.io');
  assert.ok(metaOnly.summary.includes('metadata_only'));
  assert.ok(!metaOnly.summary.includes('Confidential'));
  assert.equal(metaOnly.bodyText, null);

  const subjOnly = applyPrivacyTier(msg, 'subject_and_metadata');
  assert.ok(subjOnly.summary.includes('Confidential pricing [REDACTED]'));
  assert.equal(subjOnly.bodyText, null);

  const full = applyPrivacyTier(msg, 'full_content');
  assert.ok(full.bodyText.includes('[REDACTED]'));
  assert.ok(!full.bodyText.includes('re_abcdefghijklmnopqrstuvwxyz'));
});

test('enforceRepSendPolicy blocks withdrawn consent, paused mailboxes, and daily cap excess', () => {
  assert.throws(
    () => enforceRepSendPolicy({ dailySentCount: 5, dailySendCap: 100, recipientConsentState: 'withdrawn', mailboxStatus: 'active' }),
    (err) => err instanceof MailPolicyError && err.code === 'CONSENT_WITHDRAWN',
  );
  assert.throws(
    () => enforceRepSendPolicy({ dailySentCount: 100, dailySendCap: 100, recipientConsentState: 'granted', mailboxStatus: 'active' }),
    (err) => err instanceof MailPolicyError && err.code === 'DAILY_SEND_CAP_REACHED',
  );
  assert.throws(
    () => enforceRepSendPolicy({ dailySentCount: 0, dailySendCap: 100, recipientConsentState: 'granted', mailboxStatus: 'paused' }),
    (err) => err instanceof MailPolicyError && err.code === 'MAILBOX_NOT_ACTIVE',
  );
  assert.doesNotThrow(() =>
    enforceRepSendPolicy({ dailySentCount: 12, dailySendCap: 100, recipientConsentState: 'granted', mailboxStatus: 'active' }),
  );
});

test('all 4 Lane 1 adapters (Gmail, M365, IMAP/SMTP, Cloudflare BCC) sync and send cleanly', async () => {
  // 1. Gmail
  const gmail = new GmailWorkspaceAdapter({
    fetch: async (url) => {
      if (String(url).includes('/messages/send')) {
        return new Response(JSON.stringify({ id: 'gm_sent_1', threadId: 'thr_1' }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          historyId: '42001',
          messages: [{ id: 'gm_in_1', from: 'maya@northstar.io', to: ['alice@archway.io'], subject: 'Re: Quote' }],
        }),
        { status: 200 },
      );
    },
  });
  const gmSync = await gmail.sync({}, { accessToken: 'tok_gm' });
  assert.equal(gmSync.messages.length, 1);
  assert.equal(gmSync.nextCursor.historyId, '42001');
  const gmSend = await gmail.send(
    { fromEmail: 'alice@archway.io', toEmail: 'maya@northstar.io', subject: 'Hi', text: 'Follow up', idempotencyKey: 'k1' },
    { accessToken: 'tok_gm' },
  );
  assert.equal(gmSend.externalMessageId, 'gm_sent_1');

  // 2. Microsoft 365 Graph
  const m365 = new Microsoft365GraphAdapter({
    fetch: async (url) => {
      if (String(url).includes('/sendMail')) return new Response(null, { status: 202 });
      return new Response(
        JSON.stringify({
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/delta?token=abc',
          value: [
            {
              id: 'm365_in_1',
              subject: 'Wholesale order',
              from: { emailAddress: { address: 'devon@pacificcraft.co' } },
              toRecipients: [{ emailAddress: { address: 'alice@archway.io' } }],
            },
          ],
        }),
        { status: 200 },
      );
    },
  });
  const msSync = await m365.sync({}, { accessToken: 'tok_ms' });
  assert.equal(msSync.messages.length, 1);
  assert.ok(String(msSync.nextCursor.deltaLink).includes('token=abc'));
  const msSend = await m365.send(
    { fromEmail: 'alice@archway.io', toEmail: 'devon@pacificcraft.co', subject: 'Hi', text: 'Checking in', idempotencyKey: 'k2' },
    { accessToken: 'tok_ms' },
  );
  assert.equal(msSend.provider, 'm365');

  // 3. IMAP/SMTP
  const imap = new ImapSmtpAdapter({
    fetchSinceUid: async (uid) => ({
      lastUid: uid + 5,
      messages: [
        {
          externalMessageId: 'imap_5',
          direction: 'inbound',
          fromEmail: 'elena@harborline.io',
          toEmails: ['marcus@archway.io'],
          subject: 'Tasting notes',
          occurredAt: '2026-12-22T12:00:00Z',
        },
      ],
    }),
    sendSmtp: async () => ({ messageId: 'smtp_msg_1' }),
  });
  const imapSync = await imap.sync({ lastUid: 10 });
  assert.equal(imapSync.nextCursor.lastUid, 15);
  assert.equal((await imap.send({ fromEmail: 'a@b.io', toEmail: 'c@d.io', subject: 's', text: 't', idempotencyKey: 'k3' })).externalMessageId, 'smtp_msg_1');

  // 4. Cloudflare Signed BCC Capture
  const mboxId = '01944444-aaaa-7bbb-8ccc-000000000001';
  const addr = buildSignedBccAddress('org_demo', mboxId, 'inbound.archway.local', 'bcc_secret_key');
  const verified = verifySignedBccAddress(addr, 'bcc_secret_key');
  assert.deepEqual(verified, { ok: true, orgId: 'org_demo', mailboxId: mboxId });
  assert.deepEqual(verifySignedBccAddress(addr, 'wrong_secret'), { ok: false });

  const bcc = new CloudflareBccAdapter();
  await assert.rejects(() => bcc.send(), (err) => err instanceof MailPolicyError && err.code === 'BCC_CAPTURE_ONLY');
});

test('Gmail sync fetches real /users/me/profile historyId, extracts full_content MIME body, and sends multipart HTML + safe custom headers', async () => {
  const seenUrls = [];
  const plainBody = 'Hello Riley,\n\nHere is the full proposal breakdown with all 200+ characters so nothing gets truncated to a 160-character snippet when privacy_tier is full_content.';
  const htmlOnlyBody = '<div><p>Line one</p><p>Line two &amp; details</p></div>';
  let capturedSendRaw = '';

  const gmail = new GmailWorkspaceAdapter({
    fetch: async (url, init) => {
      const u = String(url);
      seenUrls.push(u);
      if (u.endsWith('/users/me/messages?maxResults=50')) {
        return new Response(JSON.stringify({ messages: [{ id: 'm_plain' }, { id: 'm_html' }] }), { status: 200 });
      }
      if (u.endsWith('/users/me/profile')) {
        return new Response(JSON.stringify({ emailAddress: 'rep@archway.io', historyId: '987654' }), { status: 200 });
      }
      if (u.includes('/users/me/messages/m_plain?format=full')) {
        return new Response(
          JSON.stringify({
            id: 'm_plain',
            threadId: 'thr_plain',
            snippet: 'short snippet',
            payload: {
              headers: [
                { name: 'From', value: 'Buyer <buyer@acme.io>' },
                { name: 'To', value: 'rep@archway.io' },
                { name: 'Subject', value: 'Full proposal details' },
              ],
              parts: [
                {
                  mimeType: 'text/plain',
                  body: { data: Buffer.from(plainBody, 'utf8').toString('base64url') },
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (u.includes('/users/me/messages/m_html?format=full')) {
        return new Response(
          JSON.stringify({
            id: 'm_html',
            threadId: 'thr_html',
            snippet: 'html snippet',
            payload: {
              headers: [
                { name: 'From', value: 'ops@acme.io' },
                { name: 'To', value: 'rep@archway.io' },
                { name: 'Subject', value: 'HTML only message' },
              ],
              parts: [
                {
                  mimeType: 'text/html',
                  body: { data: Buffer.from(htmlOnlyBody, 'utf8').toString('base64url') },
                },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (u.includes('/users/me/messages/send')) {
        const payload = JSON.parse(String(init?.body ?? '{}'));
        capturedSendRaw = Buffer.from(payload.raw, 'base64url').toString('utf8');
        return new Response(JSON.stringify({ id: 'gm_multi_1', threadId: 'thr_m' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
  });

  const syncOut = await gmail.sync({}, { accessToken: 'tok_full', privacyTier: 'full_content' });
  assert.equal(syncOut.nextCursor.historyId, '987654');
  assert.ok(seenUrls.some((u) => u.endsWith('/users/me/profile')));
  assert.equal(syncOut.messages.length, 2);
  assert.equal(syncOut.messages[0].bodyText, plainBody);
  assert.match(syncOut.messages[1].bodyText, /Line one/);
  assert.match(syncOut.messages[1].bodyText, /Line two & details/);

  await gmail.send(
    {
      fromEmail: 'rep@archway.io',
      toEmail: 'buyer@acme.io',
      subject: 'Tracked follow-up',
      text: 'Plain body',
      html: '<p>HTML body</p>',
      headers: {
        'List-Unsubscribe': '<https://api.crm.archwayai.com/v1/public/unsubscribe/tok123>',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
      idempotencyKey: 'gm_multi_key',
    },
    { accessToken: 'tok_full' },
  );
  assert.match(capturedSendRaw, /Content-Type: multipart\/alternative; boundary=/);
  assert.match(capturedSendRaw, /List-Unsubscribe: <https:\/\/api\.crm\.archwayai\.com\/v1\/public\/unsubscribe\/tok123>/);
  assert.match(capturedSendRaw, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/);
  assert.match(capturedSendRaw, /Content-Type: text\/plain; charset="UTF-8"/);
  assert.match(capturedSendRaw, /Content-Type: text\/html; charset="UTF-8"/);

  // Header injection guard rejects CRLF and reserved headers on Gmail and SMTP
  await assert.rejects(
    () =>
      gmail.send(
        {
          fromEmail: 'rep@archway.io',
          toEmail: 'buyer@acme.io',
          subject: 'Hi',
          text: 'Body',
          headers: { 'List-Unsubscribe': '<https://ok.test>\r\nBcc: evil@attacker.test' },
          idempotencyKey: 'bad_hdr_1',
        },
        { accessToken: 'tok_full' },
      ),
    (err) => err instanceof MailPolicyError && err.code === 'CRLF_INJECTION',
  );
  assert.throws(
    () =>
      buildRfc5322Message({
        from: 'rep@archway.io',
        to: ['buyer@acme.io'],
        subject: 'Hi',
        text: 'Body',
        headers: { Bcc: 'evil@attacker.test' },
        idempotencyKey: 'smtp_bad_hdr',
      }),
    (err) => err instanceof MailPolicyError && err.code === 'RESERVED_HEADER_NAME',
  );
  const smtpBuilt = buildRfc5322Message({
    from: 'rep@archway.io',
    to: ['buyer@acme.io'],
    subject: 'RFC 8058 test',
    text: 'Plain',
    html: '<p>HTML</p>',
    headers: {
      'List-Unsubscribe': '<https://api.crm.archwayai.com/v1/public/unsubscribe/tok999>',
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
    idempotencyKey: 'smtp_ok_hdr',
  });
  assert.match(smtpBuilt.data, /List-Unsubscribe: <https:\/\/api\.crm\.archwayai\.com\/v1\/public\/unsubscribe\/tok999>/);
  assert.match(smtpBuilt.data, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/);
  assert.match(smtpBuilt.data, /Content-Type: multipart\/alternative/);
});

test('M365 sync follows @odata.nextLink pagination, syncs Sent Items outbound, and sends HTML + internetMessageHeaders', async () => {
  let capturedSendBody = null;
  const m365 = new Microsoft365GraphAdapter({
    fetch: async (url, init) => {
      const u = String(url);
      if (u.includes('/sendMail')) {
        capturedSendBody = JSON.parse(String(init?.body ?? '{}'));
        return new Response(null, { status: 202 });
      }
      if (u.includes('/mailFolders/inbox/messages/delta')) {
        return new Response(
          JSON.stringify({
            '@odata.nextLink': 'https://graph.microsoft.com/v1.0/inbox-page-2',
            value: [
              {
                id: 'inbox_1',
                subject: 'Inbound page 1',
                bodyPreview: 'Preview 1',
                from: { emailAddress: { address: 'lead1@acme.io' } },
                toRecipients: [{ emailAddress: { address: 'rep@archway.io' } }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u === 'https://graph.microsoft.com/v1.0/inbox-page-2') {
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/inbox-delta-final',
            value: [
              {
                id: 'inbox_2',
                subject: 'Inbound page 2',
                bodyPreview: 'Preview 2',
                from: { emailAddress: { address: 'lead2@acme.io' } },
                toRecipients: [{ emailAddress: { address: 'rep@archway.io' } }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes('/mailFolders/sentitems/messages/delta')) {
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/sent-delta-final',
            value: [
              {
                id: 'sent_1',
                subject: 'Outbound pitch',
                bodyPreview: 'Sent preview',
                from: { emailAddress: { address: 'rep@archway.io' } },
                toRecipients: [{ emailAddress: { address: 'lead1@acme.io' } }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    },
  });

  const syncOut = await m365.sync({}, { accessToken: 'tok_ms_2' });
  assert.equal(syncOut.messages.length, 3);
  assert.deepEqual(
    syncOut.messages.map((m) => ({ id: m.externalMessageId, dir: m.direction })),
    [
      { id: 'inbox_1', dir: 'inbound' },
      { id: 'inbox_2', dir: 'inbound' },
      { id: 'sent_1', dir: 'outbound' },
    ],
  );
  assert.equal(syncOut.nextCursor.deltaLink, 'https://graph.microsoft.com/v1.0/inbox-delta-final');
  assert.equal(syncOut.nextCursor.sentDeltaLink, 'https://graph.microsoft.com/v1.0/sent-delta-final');

  await m365.send(
    {
      fromEmail: 'rep@archway.io',
      toEmail: 'lead1@acme.io',
      subject: 'HTML + Unsub',
      text: 'Plain fallback',
      html: '<p>Hello HTML</p>',
      headers: {
        'List-Unsubscribe': '<https://api.crm.archwayai.com/v1/public/unsubscribe/tok456>',
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
      idempotencyKey: 'ms_html_1',
    },
    { accessToken: 'tok_ms_2' },
  );
  assert.equal(capturedSendBody.message.body.contentType, 'HTML');
  assert.equal(capturedSendBody.message.body.content, '<p>Hello HTML</p>');
  assert.deepEqual(capturedSendBody.message.internetMessageHeaders, [
    { name: 'List-Unsubscribe', value: '<https://api.crm.archwayai.com/v1/public/unsubscribe/tok456>' },
    { name: 'List-Unsubscribe-Post', value: 'List-Unsubscribe=One-Click' },
  ]);
});
