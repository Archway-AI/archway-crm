import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyPrivacyTier,
  assessMailboxSyncHealth,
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
    fetch: async (url, init) => {
      const u = String(url);
      if (u.endsWith('/me/messages') && (init?.method ?? 'GET') === 'POST') {
        return new Response(
          JSON.stringify({
            id: 'm365_draft_1',
            internetMessageId: '<m365-draft-1@archway.io>',
            conversationId: 'm365_conv_1',
          }),
          { status: 201 },
        );
      }
      if (u.endsWith('/me/messages/m365_draft_1/send') && (init?.method ?? 'GET') === 'POST') {
        return new Response(null, { status: 202 });
      }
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
  assert.equal(msSend.externalMessageId, '<m365-draft-1@archway.io>');
  assert.equal(msSend.rfcMessageId, '<m365-draft-1@archway.io>');
  assert.equal(msSend.threadId, 'm365_conv_1');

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

test('M365 sync follows @odata.nextLink pagination, syncs Sent Items outbound, sends base64 MIME for non-X headers, and Draft-then-Send for X-only headers', async () => {
  const capturedSends = [];
  const m365 = new Microsoft365GraphAdapter({
    fetch: async (url, init) => {
      const u = String(url);
      if (u.includes('/sendMail')) {
        const headers = Object.fromEntries(
          Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
        );
        capturedSends.push({ url: u, contentType: headers['content-type'] ?? '', body: String(init?.body ?? '') });
        return new Response(null, { status: 202 });
      }
      if (u.endsWith('/me/messages') && (init?.method ?? 'GET') === 'POST') {
        const headers = Object.fromEntries(
          Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
        );
        capturedSends.push({ url: u, contentType: headers['content-type'] ?? '', body: String(init?.body ?? '') });
        return new Response(
          JSON.stringify({
            id: 'draft_x_only_1',
            internetMessageId: '<EXCH-X-ONLY-1@namprd01.prod.outlook.com>',
            conversationId: 'conv_x_only_1',
          }),
          { status: 201 },
        );
      }
      if (u.endsWith('/me/messages/draft_x_only_1/send') && (init?.method ?? 'GET') === 'POST') {
        capturedSends.push({ url: u, contentType: '', body: '' });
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

  // 1. Non-X headers (List-Unsubscribe / List-Unsubscribe-Post) must use base64 RFC 5322 MIME with Content-Type: text/plain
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
        'X-Archway-Campaign': 'q1_outreach',
      },
      idempotencyKey: 'ms_html_1',
    },
    { accessToken: 'tok_ms_2' },
  );
  assert.equal(capturedSends.length, 1);
  assert.equal(capturedSends[0].contentType, 'text/plain');
  assert.throws(() => JSON.parse(capturedSends[0].body), 'non-X headers must not be sent as JSON internetMessageHeaders');
  const decodedMime = Buffer.from(capturedSends[0].body, 'base64').toString('utf8');
  assert.match(decodedMime, /From: rep@archway\.io\r\n/);
  assert.match(decodedMime, /To: lead1@acme\.io\r\n/);
  assert.match(decodedMime, /Subject: HTML \+ Unsub\r\n/);
  assert.match(decodedMime, /List-Unsubscribe: <https:\/\/api\.crm\.archwayai\.com\/v1\/public\/unsubscribe\/tok456>\r\n/);
  assert.match(decodedMime, /List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n/);
  assert.match(decodedMime, /X-Archway-Idempotency-Key: ms_html_1\r\n/);
  assert.match(decodedMime, /X-Archway-Campaign: q1_outreach\r\n/);
  assert.match(decodedMime, /Content-Type: multipart\/alternative; boundary=/);
  assert.match(decodedMime, /Content-Type: text\/plain; charset="UTF-8"/);
  assert.match(decodedMime, /Content-Type: text\/html; charset="UTF-8"/);

  // 2. X-only custom headers use Graph Draft-then-Send (POST /me/messages -> POST /me/messages/{id}/send)
  const xOnlyRes = await m365.send(
    {
      fromEmail: 'rep@archway.io',
      toEmail: 'lead1@acme.io',
      subject: 'X-header JSON only',
      text: 'Plain fallback',
      html: '<p>Hello JSON</p>',
      headers: {
        'X-Archway-Trace': 'trace_99',
      },
      idempotencyKey: 'ms_json_x_1',
    },
    { accessToken: 'tok_ms_2' },
  );
  assert.equal(capturedSends.length, 3);
  assert.ok(capturedSends[1].url.endsWith('/me/messages'));
  assert.equal(capturedSends[1].contentType, 'application/json');
  const jsonPayload = JSON.parse(capturedSends[1].body);
  assert.equal('internetMessageId' in jsonPayload, false, 'Draft create must never write read-only internetMessageId');
  assert.equal(jsonPayload.body.contentType, 'HTML');
  assert.equal(jsonPayload.body.content, '<p>Hello JSON</p>');
  assert.deepEqual(jsonPayload.internetMessageHeaders, [
    { name: 'X-Archway-Idempotency-Key', value: 'ms_json_x_1' },
    { name: 'X-Archway-Trace', value: 'trace_99' },
  ]);
  assert.ok(capturedSends[2].url.endsWith('/me/messages/draft_x_only_1/send'));
  assert.equal(xOnlyRes.externalMessageId, '<EXCH-X-ONLY-1@namprd01.prod.outlook.com>');
  assert.equal(xOnlyRes.rfcMessageId, '<EXCH-X-ONLY-1@namprd01.prod.outlook.com>');
  assert.equal(xOnlyRes.threadId, 'conv_x_only_1');
});

test('M365 delta pagination resumes across >50 messages and >5 pages without wedging or skipping messages', async () => {
  // 7 pages x 10 messages = 70 total inbox messages (exceeds MAX_M365_DELTA_PAGES=5 and default maxMessages=50)
  const totalMessages = 70;
  const allInbox = Array.from({ length: totalMessages }, (_, idx) => ({
    id: `m365_msg_${String(idx + 1).padStart(3, '0')}`,
    subject: `Message ${idx + 1}`,
    bodyPreview: `Body ${idx + 1}`,
    from: { emailAddress: { address: `lead${idx + 1}@acme.io` } },
    toRecipients: [{ emailAddress: { address: 'rep@archway.io' } }],
  }));

  const inboxUrlsRequested = [];
  const m365 = new Microsoft365GraphAdapter({
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/mailFolders/sentitems/')) {
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$deltatoken=empty',
            value: [],
          }),
          { status: 200 },
        );
      }
      inboxUrlsRequested.push(u);
      const parsed = new URL(u);
      const skip = Number(parsed.searchParams.get('$skiptoken') ?? '0');
      const requestedTop = Number(parsed.searchParams.get('$top') ?? '10');
      const pageSize = Math.min(10, requestedTop);
      const slice = allInbox.slice(skip, skip + pageSize);
      const nextSkip = skip + slice.length;
      if (nextSkip < allInbox.length) {
        return new Response(
          JSON.stringify({
            '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$top=${requestedTop}&$skiptoken=${nextSkip}`,
            value: slice,
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=done70',
          value: slice,
        }),
        { status: 200 },
      );
    },
  });

  // Sync 1: consumes pages 1..5 (50 messages), keeps deltaLink unset, and stores page 6 @odata.nextLink separately
  const sync1 = await m365.sync({}, { accessToken: 'tok_ms_page', maxMessages: 100 });
  assert.equal(sync1.messages.length, 50);
  assert.equal(sync1.nextCursor.deltaLink, undefined);
  assert.equal(
    sync1.nextCursor.inboxNextLink,
    'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$top=50&$skiptoken=50',
  );
  assert.equal(
    sync1.nextCursor.m365NextLink,
    'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$top=50&$skiptoken=50',
  );
  assert.equal(sync1.nextCursor.hasPendingPages, true);
  assert.equal(sync1.nextCursor.syncHealth, 'degraded');
  const health1 = assessMailboxSyncHealth(sync1.nextCursor);
  assert.equal(health1.healthy, false);
  assert.equal(health1.hasPendingPages, true);

  // Sync 2: resumes directly at $skiptoken=50, consumes remaining 20 messages, clears nextLink, and stores final @odata.deltaLink
  const sync2 = await m365.sync(sync1.nextCursor, { accessToken: 'tok_ms_page', maxMessages: 100 });
  assert.equal(sync2.messages.length, 20);
  assert.equal(
    sync2.nextCursor.deltaLink,
    'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=done70',
  );
  assert.equal(sync2.nextCursor.inboxNextLink, undefined);
  assert.equal(sync2.nextCursor.m365NextLink, undefined);
  assert.equal(sync2.nextCursor.syncHealth, 'healthy');
  assert.equal(assessMailboxSyncHealth(sync2.nextCursor).healthy, true);

  const collectedIds = [...sync1.messages, ...sync2.messages].map((m) => m.externalMessageId);
  assert.deepEqual(
    collectedIds,
    allInbox.map((m) => m.id),
  );
  // Page 1 was never re-fetched on sync 2 (no wedge)
  assert.equal(inboxUrlsRequested.filter((u) => !u.includes('$skiptoken=')).length, 1);
});

test('M365 delta adjusts $top to remaining capacity and refuses to advance cursor past a truncated page', async () => {
  // Part A: Server honoring $top receives remaining capacity (50, then 15 for maxMessages=65)
  const seenTops = [];
  const allItems = Array.from({ length: 80 }, (_, idx) => ({
    id: `cap_msg_${idx + 1}`,
    subject: `Cap ${idx + 1}`,
    from: { emailAddress: { address: `u${idx + 1}@acme.io` } },
    toRecipients: [{ emailAddress: { address: 'rep@archway.io' } }],
  }));
  const honoringAdapter = new Microsoft365GraphAdapter({
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/mailFolders/sentitems/')) {
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$deltatoken=ok',
            value: [],
          }),
          { status: 200 },
        );
      }
      const parsed = new URL(u);
      const top = Number(parsed.searchParams.get('$top') ?? '50');
      const skip = Number(parsed.searchParams.get('$skiptoken') ?? '0');
      seenTops.push(top);
      const slice = allItems.slice(skip, skip + top);
      const nextSkip = skip + slice.length;
      if (nextSkip < allItems.length) {
        return new Response(
          JSON.stringify({
            '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$top=50&$skiptoken=${nextSkip}`,
            value: slice,
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=cap_done',
          value: slice,
        }),
        { status: 200 },
      );
    },
  });

  const capSync1 = await honoringAdapter.sync({}, { accessToken: 'tok_cap', maxMessages: 65 });
  assert.equal(capSync1.messages.length, 65);
  assert.deepEqual(seenTops, [50, 15]);
  assert.equal(capSync1.nextCursor.deltaLink, undefined);
  assert.equal(
    capSync1.nextCursor.m365NextLink,
    'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$top=50&$skiptoken=65',
  );
  assert.equal(assessMailboxSyncHealth(capSync1.nextCursor).healthy, false);
  const capSync2 = await honoringAdapter.sync(capSync1.nextCursor, { accessToken: 'tok_cap', maxMessages: 65 });
  assert.equal(capSync2.messages.length, 15);
  assert.deepEqual(seenTops, [50, 15, 50]);
  assert.equal(
    capSync2.nextCursor.deltaLink,
    'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=cap_done',
  );
  assert.equal(capSync2.nextCursor.m365NextLink, undefined);
  assert.equal(assessMailboxSyncHealth(capSync2.nextCursor).healthy, true);
  assert.deepEqual(
    [...capSync1.messages, ...capSync2.messages].map((m) => m.externalMessageId),
    allItems.map((m) => m.id),
  );

  // Part B: If server ignores $top and returns more items than remaining on the final @odata.deltaLink page,
  // @odata.deltaLink MUST NOT be stored so the truncated tail is recovered on the next sync.
  const page1Items = Array.from({ length: 4 }, (_, i) => ({
    id: `trunc_${i + 1}`,
    subject: `Trunc ${i + 1}`,
    from: { emailAddress: { address: 'a@acme.io' } },
    toRecipients: [{ emailAddress: { address: 'rep@archway.io' } }],
  }));
  const page2Items = Array.from({ length: 4 }, (_, i) => ({
    id: `trunc_${i + 5}`,
    subject: `Trunc ${i + 5}`,
    from: { emailAddress: { address: 'a@acme.io' } },
    toRecipients: [{ emailAddress: { address: 'rep@archway.io' } }],
  }));
  const oversizedPageAdapter = new Microsoft365GraphAdapter({
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/mailFolders/sentitems/')) {
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$deltatoken=ok',
            value: [],
          }),
          { status: 200 },
        );
      }
      if (u === 'https://graph.microsoft.com/v1.0/trunc-page-2') {
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/trunc-delta-final',
            value: page2Items,
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          '@odata.nextLink': 'https://graph.microsoft.com/v1.0/trunc-page-2',
          value: page1Items,
        }),
        { status: 200 },
      );
    },
  });

  // maxMessages=6: page 1 (4) fully consumed, page 2 (4) truncated to 2 -> continuation stays on trunc-page-2, NOT deltaLink
  const trunc1 = await oversizedPageAdapter.sync({}, { accessToken: 'tok_trunc', maxMessages: 6 });
  assert.deepEqual(
    trunc1.messages.map((m) => m.externalMessageId),
    ['trunc_1', 'trunc_2', 'trunc_3', 'trunc_4', 'trunc_5', 'trunc_6'],
  );
  assert.equal(trunc1.nextCursor.deltaLink, undefined);
  assert.equal(trunc1.nextCursor.inboxNextLink, 'https://graph.microsoft.com/v1.0/trunc-page-2');
  assert.equal(trunc1.nextCursor.m365NextLink, 'https://graph.microsoft.com/v1.0/trunc-page-2');
  assert.equal(assessMailboxSyncHealth(trunc1.nextCursor).healthy, false);

  // Next sync replays trunc-page-2 (4 <= 6), consumes trunc_5..trunc_8, clears nextLink, and advances to trunc-delta-final
  const trunc2 = await oversizedPageAdapter.sync(trunc1.nextCursor, { accessToken: 'tok_trunc', maxMessages: 6 });
  assert.equal(trunc2.nextCursor.deltaLink, 'https://graph.microsoft.com/v1.0/trunc-delta-final');
  assert.equal(trunc2.nextCursor.inboxNextLink, undefined);
  assert.equal(trunc2.nextCursor.m365NextLink, undefined);
  assert.equal(assessMailboxSyncHealth(trunc2.nextCursor).healthy, true);
  const recoveredUnique = [...new Set([...trunc1.messages, ...trunc2.messages].map((m) => m.externalMessageId))];
  assert.deepEqual(recoveredUnique, ['trunc_1', 'trunc_2', 'trunc_3', 'trunc_4', 'trunc_5', 'trunc_6', 'trunc_7', 'trunc_8']);
});

test('R2 P0-8: M365 preserves prior completed deltaLink while @odata.nextLink is pending, tracks inbox and sent independently, and unifies assessMailboxSyncHealth across Gmail, M365, IMAP, and staleness', async () => {
  const t1 = new Date('2027-01-01T10:00:00.000Z');
  const t2 = new Date('2027-01-01T10:05:00.000Z');
  let clock = t1;

  const priorInboxDelta = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=old_inbox';
  const priorSentDelta = 'https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$deltatoken=old_sent';
  const inboxNext = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=inbox_p2';
  const sentNext = 'https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$skiptoken=sent_p2';
  const finalInboxDelta = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=new_inbox';
  const finalSentDelta = 'https://graph.microsoft.com/v1.0/me/mailFolders/sentitems/messages/delta?$deltatoken=new_sent';

  const requestedUrls = [];
  const adapter = new Microsoft365GraphAdapter({
    now: () => clock,
    fetch: async (url) => {
      const u = String(url);
      requestedUrls.push(u);
      if (u === priorInboxDelta) {
        return new Response(
          JSON.stringify({
            '@odata.nextLink': inboxNext,
            value: [
              {
                id: 'in_p1',
                subject: 'Page 1 inbound',
                from: { emailAddress: { address: 'lead1@acme.io' } },
                toRecipients: [{ emailAddress: { address: 'rep@archway.io' } }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u === inboxNext) {
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': finalInboxDelta,
            value: [
              {
                id: 'in_p2_reply',
                subject: 'Re: Intro (page 2 reply)',
                from: { emailAddress: { address: 'buyer@acme.io' } },
                toRecipients: [{ emailAddress: { address: 'rep@archway.io' } }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u === priorSentDelta) {
        return new Response(
          JSON.stringify({
            '@odata.nextLink': sentNext,
            value: [
              {
                id: 'sent_p1',
                subject: 'Sent page 1',
                from: { emailAddress: { address: 'rep@archway.io' } },
                toRecipients: [{ emailAddress: { address: 'lead1@acme.io' } }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u === sentNext) {
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': finalSentDelta,
            value: [
              {
                id: 'sent_p2',
                subject: 'Sent page 2',
                from: { emailAddress: { address: 'rep@archway.io' } },
                toRecipients: [{ emailAddress: { address: 'buyer@acme.io' } }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (u === finalInboxDelta) {
        return new Response(JSON.stringify({ '@odata.deltaLink': finalInboxDelta, value: [] }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
  });

  // Sync 1 with maxMessages=1 stops on @odata.nextLink for BOTH inbox and sent:
  // prior completed deltaLink & sentDeltaLink MUST stay untouched while nextLinks are persisted separately!
  const seedCursor = {
    deltaLink: priorInboxDelta,
    sentDeltaLink: priorSentDelta,
    lastHealthySyncAt: '2027-01-01T09:50:00.000Z',
    syncHealth: 'healthy',
  };
  const s1 = await adapter.sync(seedCursor, { accessToken: 'tok_ms_p08', maxMessages: 1 });
  assert.deepEqual(s1.messages.map((m) => m.externalMessageId), ['in_p1', 'sent_p1']);
  assert.equal(s1.nextCursor.deltaLink, priorInboxDelta);
  assert.equal(s1.nextCursor.inboxDeltaLink, priorInboxDelta);
  assert.equal(s1.nextCursor.sentDeltaLink, priorSentDelta);
  assert.equal(s1.nextCursor.inboxNextLink, inboxNext);
  assert.equal(s1.nextCursor.sentNextLink, sentNext);
  assert.equal(s1.nextCursor.m365NextLink, inboxNext);
  assert.equal(s1.nextCursor.hasPendingPages, true);
  assert.equal(s1.nextCursor.syncHealth, 'degraded');
  assert.equal(s1.nextCursor.lastHealthySyncAt, '2027-01-01T09:50:00.000Z');
  const h1 = assessMailboxSyncHealth(s1.nextCursor);
  assert.equal(h1.healthy, false);
  assert.equal(h1.reason, 'mailbox_sync_unhealthy');
  assert.equal(h1.hasPendingPages, true);

  // Sync 2 resumes from inboxNext and sentNext, completes both -> deltaLinks advance, nextLinks clear, healthy!
  clock = t2;
  const s2 = await adapter.sync(s1.nextCursor, { accessToken: 'tok_ms_p08', maxMessages: 1 });
  assert.deepEqual(s2.messages.map((m) => m.externalMessageId), ['in_p2_reply', 'sent_p2']);
  assert.equal(s2.nextCursor.deltaLink, finalInboxDelta);
  assert.equal(s2.nextCursor.inboxDeltaLink, finalInboxDelta);
  assert.equal(s2.nextCursor.sentDeltaLink, finalSentDelta);
  assert.equal(s2.nextCursor.inboxNextLink, undefined);
  assert.equal(s2.nextCursor.sentNextLink, undefined);
  assert.equal(s2.nextCursor.m365NextLink, undefined);
  assert.equal(s2.nextCursor.hasPendingPages, undefined);
  assert.equal(s2.nextCursor.syncHealth, 'healthy');
  assert.equal(s2.nextCursor.lastHealthySyncAt, t2.toISOString());
  assert.equal(assessMailboxSyncHealth(s2.nextCursor).healthy, true);
  assert.ok(requestedUrls.includes(inboxNext));
  assert.ok(requestedUrls.includes(sentNext));

  // Independent folder completion: Inbox completed while Sent still has pending continuation -> overall unhealthy
  const sentOnlyPending = assessMailboxSyncHealth({
    deltaLink: finalInboxDelta,
    sentDeltaLink: priorSentDelta,
    sentNextLink: sentNext,
    syncHealth: 'healthy',
  });
  assert.equal(sentOnlyPending.healthy, false);
  assert.equal(sentOnlyPending.hasPendingPages, true);

  // Legacy cursor that stored a $skiptoken= URL directly in deltaLink MUST be flagged unhealthy
  const legacySkipToken = assessMailboxSyncHealth({
    deltaLink: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$top=50&$skiptoken=50',
    syncHealth: 'healthy',
  });
  assert.equal(legacySkipToken.healthy, false);
  assert.equal(legacySkipToken.hasPendingPages, true);

  // Unified IMAP pending UIDs and hasMore detection
  const imapPending = assessMailboxSyncHealth({ lastUid: 40, imapPendingUids: [41, 42], syncHealth: 'healthy' });
  assert.equal(imapPending.healthy, false);
  assert.equal(imapPending.pendingCount, 2);

  const imapMore = assessMailboxSyncHealth({ lastUid: 40, hasMore: true, syncHealth: 'healthy' });
  assert.equal(imapMore.healthy, false);
  assert.equal(imapMore.hasPendingPages, true);

  // Unified staleness check via opts.maxStaleMs and cursor.maxHealthyAgeMs
  const fresh = assessMailboxSyncHealth(
    { deltaLink: finalInboxDelta, syncHealth: 'healthy', lastHealthySyncAt: '2027-01-01T10:00:00.000Z' },
    { now: new Date('2027-01-01T10:05:00.000Z'), maxStaleMs: 10 * 60_000 },
  );
  assert.equal(fresh.healthy, true);
  assert.equal(fresh.stale, false);

  const staleByOpt = assessMailboxSyncHealth(
    { deltaLink: finalInboxDelta, syncHealth: 'healthy', lastHealthySyncAt: '2027-01-01T10:00:00.000Z' },
    { now: new Date('2027-01-01T10:25:00.000Z'), maxStaleMs: 10 * 60_000 },
  );
  assert.equal(staleByOpt.healthy, false);
  assert.equal(staleByOpt.stale, true);

  const staleByCursor = assessMailboxSyncHealth(
    {
      historyId: '500',
      syncHealth: 'healthy',
      lastHealthySyncAt: '2027-01-01T10:00:00.000Z',
      maxHealthyAgeMs: 5 * 60_000,
    },
    { now: new Date('2027-01-01T10:15:00.000Z') },
  );
  assert.equal(staleByCursor.healthy, false);
  assert.equal(staleByCursor.stale, true);
});

test('R4 P0-1: Gmail and M365 sync extract rfcMessageId/inReplyTo/threadId and applyPrivacyTier enforces metadata_only subject redaction', async () => {
  const gmUrls = [];
  const gm = new GmailWorkspaceAdapter({
    retryBaseDelayMs: 0,
    fetch: async (url, init) => {
      const u = String(url);
      gmUrls.push(u);
      if (u.includes('/users/me/profile')) {
        return new Response(JSON.stringify({ historyId: '900' }), { status: 200 });
      }
      if (u.includes('/users/me/messages/send')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const mime = Buffer.from(body.raw, 'base64url').toString('utf8');
        assert.match(mime, /^Message-ID:\s*<acrm\.gm\.[0-9a-f]{32}@archway\.io>/m);
        return new Response(JSON.stringify({ id: 'gm_out_1', threadId: body.threadId ?? 'gm_thr_1' }), { status: 200 });
      }
      if (u.includes('/users/me/messages?')) {
        return new Response(JSON.stringify({ messages: [{ id: 'gm_1', threadId: 'gm_thr_1' }] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          id: 'gm_1',
          threadId: 'gm_thr_1',
          labelIds: ['INBOX'],
          payload: {
            headers: [
              { name: 'From', value: 'chris@example.org' },
              { name: 'To', value: 'rep@archway.io' },
              { name: 'Subject', value: 'Confidential Pricing' },
              { name: 'Message-ID', value: '<gm-rfc-1@example.org>' },
              { name: 'In-Reply-To', value: '<gm-rfc-0@archway.io>' },
            ],
          },
        }),
        { status: 200 },
      );
    },
  });

  const gmSynced = await gm.sync({}, { accessToken: 'tok_gm', privacyTier: 'subject_and_metadata' });
  assert.ok(gmUrls.some((u) => u.includes('metadataHeaders=Message-ID') && u.includes('metadataHeaders=In-Reply-To')));
  assert.equal(gmSynced.messages.length, 1);
  assert.equal(gmSynced.messages[0].threadId, 'gm_thr_1');
  assert.equal(gmSynced.messages[0].rfcMessageId, '<gm-rfc-1@example.org>');
  assert.equal(gmSynced.messages[0].inReplyTo, '<gm-rfc-0@archway.io>');

  const metaRedacted = applyPrivacyTier(gmSynced.messages[0], 'metadata_only');
  assert.equal(metaRedacted.subjectMetadata, null);
  assert.equal(metaRedacted.rfcMessageId, '<gm-rfc-1@example.org>');
  assert.equal(metaRedacted.inReplyTo, '<gm-rfc-0@archway.io>');

  const subjRedacted = applyPrivacyTier(gmSynced.messages[0], 'subject_and_metadata');
  assert.equal(subjRedacted.subjectMetadata, 'Confidential Pricing');

  const gmSent = await gm.send(
    {
      fromEmail: 'rep@archway.io',
      toEmail: 'chris@example.org',
      subject: 'Re: Confidential Pricing',
      text: 'Attached.',
      threadId: 'gm_thr_1',
      inReplyTo: '<gm-rfc-1@example.org>',
      idempotencyKey: 'gm_send_rfc_1',
    },
    { accessToken: 'tok_gm' },
  );
  assert.match(gmSent.rfcMessageId ?? '', /^<acrm\.gm\.[0-9a-f]{32}@archway\.io>$/);

  const m365 = new Microsoft365GraphAdapter({
    fetch: async (url) => {
      if (String(url).includes('/inbox/')) {
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/delta?i=1',
            value: [
              {
                id: 'm365_in_1',
                conversationId: 'm365_conv_1',
                internetMessageId: '<m365-rfc-1@example.org>',
                internetMessageHeaders: [{ name: 'In-Reply-To', value: '<m365-rfc-0@archway.io>' }],
                subject: 'M365 Thread Subject',
                from: { emailAddress: { address: 'chris@example.org' } },
                toRecipients: [{ emailAddress: { address: 'rep@archway.io' } }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/delta?s=1', value: [] }), {
        status: 200,
      });
    },
  });
  const msSynced = await m365.sync({}, { accessToken: 'tok_ms' });
  assert.equal(msSynced.messages.length, 1);
  assert.equal(msSynced.messages[0].threadId, 'm365_conv_1');
  assert.equal(msSynced.messages[0].rfcMessageId, '<m365-rfc-1@example.org>');
  assert.equal(msSynced.messages[0].inReplyTo, '<m365-rfc-0@archway.io>');
});

test('R4 P0-6: M365 delta skips @removed tombstones and partial items without fabricating unknown@example.com, requires valid checkpoint before marking healthy, rejects empty idempotencyKey, and uses Draft-then-Send for Sent Items reconciliation', async () => {
  const fixedNow = new Date('2027-02-01T12:00:00.000Z');

  // 1. Exact Astra reproduction: @removed tombstone + partial update item emit 0 fabricated inbound messages
  const tombstoneAdapter = new Microsoft365GraphAdapter({
    now: () => fixedNow,
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/mailFolders/sentitems/')) {
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/sent-delta-ok',
            value: [],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/inbox-delta-ok',
          value: [
            { id: 'gone', '@removed': { reason: 'deleted' } },
            { id: 'partial_read_flag', isRead: true },
          ],
        }),
        { status: 200 },
      );
    },
  });
  const tombSync = await tombstoneAdapter.sync({}, { accessToken: 'tok_ms_r4' });
  assert.equal(tombSync.messages.length, 0, '@removed tombstone and partial items must emit 0 inbound messages');
  assert.equal(tombSync.removedCount, 1);
  assert.equal(tombSync.nextCursor.syncHealth, 'healthy');
  assert.equal(tombSync.nextCursor.deltaLink, 'https://graph.microsoft.com/v1.0/inbox-delta-ok');

  // 2. HTTP 200 missing BOTH @odata.nextLink AND @odata.deltaLink must mark degraded with m365_missing_delta_checkpoint
  const missingCheckpointAdapter = new Microsoft365GraphAdapter({
    now: () => fixedNow,
    fetch: async (url) => {
      const u = String(url);
      if (u.includes('/mailFolders/sentitems/')) {
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/sent-delta-ok',
            value: [],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          value: [
            {
              id: 'real_in_1',
              conversationId: 'conv_123',
              internetMessageId: '<buyer-msg-1@northstar.example>',
              subject: 'Checking pricing',
              from: { emailAddress: { address: 'buyer@northstar.example' } },
              toRecipients: [{ emailAddress: { address: 'rep@archway.io' } }],
              receivedDateTime: '2027-02-01T11:55:00.000Z',
            },
          ],
        }),
        { status: 200 },
      );
    },
  });
  const missingOut = await missingCheckpointAdapter.sync(
    { lastHealthySyncAt: '2027-02-01T10:00:00.000Z', syncHealth: 'healthy' },
    { accessToken: 'tok_ms_r4' },
  );
  assert.equal(missingOut.messages.length, 1);
  assert.equal(missingOut.messages[0].rfcMessageId, '<buyer-msg-1@northstar.example>');
  assert.equal(missingOut.messages[0].threadId, 'conv_123');
  assert.equal(missingOut.nextCursor.syncHealth, 'degraded');
  assert.equal(missingOut.nextCursor.lastSyncError, 'm365_missing_delta_checkpoint');
  assert.equal(missingOut.nextCursor.missingDeltaCheckpoint, true);
  assert.equal(
    missingOut.nextCursor.lastHealthySyncAt,
    '2027-02-01T10:00:00.000Z',
    'missing checkpoint must not advance lastHealthySyncAt',
  );
  assert.equal(assessMailboxSyncHealth(missingOut.nextCursor).healthy, false);
  assert.equal(
    assessMailboxSyncHealth({ ...missingOut.nextCursor, syncHealth: 'healthy' }).healthy,
    false,
  );

  // 3. Reject empty or whitespace-only idempotencyKey before making any Graph request
  let emptyKeyRequests = 0;
  const strictKeyAdapter = new Microsoft365GraphAdapter({
    now: () => fixedNow,
    fetch: async () => {
      emptyKeyRequests += 1;
      return new Response(null, { status: 202 });
    },
  });
  for (const badKey of ['', '   ', '\t\n']) {
    await assert.rejects(
      () =>
        strictKeyAdapter.send(
          {
            fromEmail: 'rep@archway.io',
            toEmail: 'buyer@northstar.example',
            subject: 'Outbound intro',
            text: 'Hello there',
            idempotencyKey: badKey,
          },
          { accessToken: 'tok_ms_r4' },
        ),
      (err) => err instanceof MailPolicyError && err.code === 'MISSING_IDEMPOTENCY_KEY',
    );
  }
  assert.equal(emptyKeyRequests, 0);

  // 4. Draft-then-Send on JSON path (never writing read-only internetMessageId) + MIME path + Sent Items reconciliation
  const captured = [];
  const exchangeDraftId = 'AAMkAGI2DraftId+Encoded/1';
  const exchangeInternetMessageId = '<BL0PR01MB9999@BL0PR01MB9999.namprd01.prod.outlook.com>';
  const exchangeConversationId = 'AAQk_conv_outbound_1';
  const sendAndSyncAdapter = new Microsoft365GraphAdapter({
    now: () => fixedNow,
    fetch: async (url, init) => {
      const u = String(url);
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = Object.fromEntries(
        Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
      );
      if (method === 'POST' && u.endsWith('/me/messages')) {
        captured.push({ url: u, method, contentType: headers['content-type'] ?? '', body: String(init?.body ?? '') });
        return new Response(
          JSON.stringify({
            id: exchangeDraftId,
            internetMessageId: exchangeInternetMessageId,
            conversationId: exchangeConversationId,
          }),
          { status: 201 },
        );
      }
      if (method === 'POST' && u.endsWith(`/me/messages/${encodeURIComponent(exchangeDraftId)}/send`)) {
        captured.push({ url: u, method, contentType: headers['content-type'] ?? '', body: String(init?.body ?? '') });
        return new Response(null, { status: 202 });
      }
      if (method === 'POST' && u.includes('/me/sendMail')) {
        captured.push({ url: u, method, contentType: headers['content-type'] ?? '', body: String(init?.body ?? '') });
        return new Response(null, { status: 202 });
      }
      if (u.includes('/mailFolders/inbox/')) {
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/inbox-delta-done',
            value: [],
          }),
          { status: 200 },
        );
      }
      if (u.includes('/mailFolders/sentitems/')) {
        return new Response(
          JSON.stringify({
            '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/sent-delta-done',
            value: [
              {
                id: 'AAMkAGI2RealGraphSentId',
                conversationId: exchangeConversationId,
                internetMessageId: exchangeInternetMessageId,
                subject: 'Outbound intro',
                from: { emailAddress: { address: 'rep@archway.io' } },
                toRecipients: [{ emailAddress: { address: 'buyer@northstar.example' } }],
                sentDateTime: '2027-02-01T12:00:00.000Z',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response('not found', { status: 404 });
    },
  });

  const jsonSend = await sendAndSyncAdapter.send(
    {
      fromEmail: 'rep@archway.io',
      toEmail: 'buyer@northstar.example',
      subject: 'Outbound intro',
      text: 'Hello there',
      idempotencyKey: 'cadence_run_42_step_0',
    },
    { accessToken: 'tok_ms_r4' },
  );
  assert.equal(captured.length, 2, 'JSON send must execute POST /me/messages followed by POST /me/messages/{id}/send');
  assert.ok(captured[0].url.endsWith('/me/messages'));
  assert.equal(captured[0].contentType, 'application/json');
  const draftBody = JSON.parse(captured[0].body);
  assert.equal('internetMessageId' in draftBody, false, 'POST /me/messages must NOT send read-only internetMessageId');
  assert.deepEqual(draftBody.toRecipients, [{ emailAddress: { address: 'buyer@northstar.example' } }]);
  assert.deepEqual(draftBody.internetMessageHeaders, [
    { name: 'X-Archway-Idempotency-Key', value: 'cadence_run_42_step_0' },
  ]);
  assert.ok(captured[1].url.endsWith(`/me/messages/${encodeURIComponent(exchangeDraftId)}/send`));
  assert.equal(jsonSend.externalMessageId, exchangeInternetMessageId);
  assert.equal(jsonSend.rfcMessageId, exchangeInternetMessageId);
  assert.equal(jsonSend.threadId, exchangeConversationId);

  // MIME path (non-X headers / threading) uses POST /me/sendMail with text/plain base64 MIME + X-Archway-Idempotency-Key
  const mimeSend = await sendAndSyncAdapter.send(
    {
      fromEmail: 'rep@archway.io',
      toEmail: 'buyer@northstar.example',
      subject: 'Tracked cadence',
      text: 'Plain body',
      headers: { 'List-Unsubscribe': '<https://crm.example/unsub/1>' },
      idempotencyKey: 'cadence_run_42_step_1',
    },
    { accessToken: 'tok_ms_r4' },
  );
  assert.equal(captured.length, 3);
  assert.ok(captured[2].url.endsWith('/me/sendMail'));
  assert.equal(captured[2].contentType, 'text/plain');
  assert.match(String(mimeSend.rfcMessageId), /^<acrm\.m365\.[0-9a-f]{32}@archway\.io>$/);
  assert.equal(mimeSend.externalMessageId, mimeSend.rfcMessageId);
  const decodedMime = Buffer.from(captured[2].body, 'base64').toString('utf8');
  assert.ok(decodedMime.includes(`Message-ID: ${mimeSend.rfcMessageId}\r\n`), decodedMime);
  assert.ok(decodedMime.includes('X-Archway-Idempotency-Key: cadence_run_42_step_1\r\n'), decodedMime);

  // Sent Items sync extracts Exchange's authoritative internetMessageId + conversationId and reconciles with jsonSend
  const sentSync = await sendAndSyncAdapter.sync({}, { accessToken: 'tok_ms_r4' });
  assert.equal(sentSync.messages.length, 1);
  assert.equal(sentSync.messages[0].direction, 'outbound');
  assert.equal(sentSync.messages[0].rfcMessageId, exchangeInternetMessageId);
  assert.equal(sentSync.messages[0].externalMessageId, jsonSend.externalMessageId);
  assert.equal(sentSync.messages[0].threadId, exchangeConversationId);
});
