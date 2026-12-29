import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyPrivacyTier,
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
