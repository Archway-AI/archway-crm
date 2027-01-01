import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildInboundBccPayload,
  extractEmailAddresses,
  extractPlainTextFromRawMime,
  handleEmailEvent,
  handleFetchRequest,
} from '../src/index.ts';

test('extractEmailAddresses parses RFC-5322 headers cleanly', () => {
  assert.deepEqual(
    extractEmailAddresses('Maya Chen <Maya@Northstar.io>, "Ops" <ops@northstar.io>'),
    ['maya@northstar.io', 'ops@northstar.io'],
  );
});

test('buildInboundBccPayload strips BCC address from to_emails and extracts body text', () => {
  const headers = new Headers({
    from: 'Maya Chen <maya@northstar.io>',
    to: 'Rep <rep@archwayai.com>, bcc+org_demo.mb1.sig@inbound.crm.archwayai.com',
    subject: 'Re: Wholesale Quote v2',
    'message-id': '<msg-123@northstar.io>',
  });
  const payload = buildInboundBccPayload({
    envelopeTo: 'bcc+org_demo.mb1.sig@inbound.crm.archwayai.com',
    envelopeFrom: 'maya@northstar.io',
    headers,
    rawText: 'From: maya@northstar.io\r\nSubject: Re: Wholesale Quote v2\r\n\r\nWe are ready to sign!',
  });

  assert.equal(payload.external_message_id, 'msg-123@northstar.io');
  assert.equal(payload.from_email, 'maya@northstar.io');
  assert.deepEqual(payload.to_emails, ['rep@archwayai.com']);
  assert.equal(payload.body_text, 'We are ready to sign!');
  assert.equal(
    extractPlainTextFromRawMime('H: 1\n\n--bound123\nContent-Type: text/html\n\n<p>Hello world</p>\n--bound123--'),
    'Hello world',
  );
});

test('handleEmailEvent rejects non-bcc addresses and forwards valid signed BCC messages', async () => {
  let rejectedReason = null;
  const badRes = await handleEmailEvent(
    {
      from: 'a@b.com',
      to: 'random@inbound.crm.archwayai.com',
      headers: new Headers(),
      raw: new ReadableStream({ start(c) { c.close(); } }),
      setReject(r) { rejectedReason = r; },
    },
    { CRM_API_URL: 'https://api.crm.archwayai.com' },
  );
  assert.equal(badRes.forwarded, false);
  assert.ok(rejectedReason);

  let postedUrl = null;
  let postedBody = null;
  const okRes = await handleEmailEvent(
    {
      from: 'maya@northstar.io',
      to: 'bcc+org_demo.mb1.sig@inbound.crm.archwayai.com',
      headers: new Headers({ from: 'maya@northstar.io', to: 'rep@archwayai.com', subject: 'Approved' }),
      raw: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('Subject: Approved\r\n\r\nSend over the PO link.'));
          c.close();
        },
      }),
    },
    { CRM_API_URL: 'https://api.crm.archwayai.com' },
    async (url, init) => {
      postedUrl = String(url);
      postedBody = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  );
  assert.equal(okRes.forwarded, true);
  assert.equal(okRes.route, 'bcc');
  assert.equal(postedUrl, 'https://api.crm.archwayai.com/v1/mail/inbound/bcc');
  assert.equal(postedBody.body_text, 'Send over the PO link.');

  let replyUrl = null;
  let replyBody = null;
  let replyAuth = null;
  const replyRes = await handleEmailEvent(
    {
      from: 'maya@northstar.io',
      to: 'reply+org_archwayai.d.afkeirccabyaaaiaaaaaaaaaaa.abcdefg234567@inbound.crm.archwayai.com',
      headers: new Headers({ from: 'maya@northstar.io', to: 'reply+org_archwayai.d.afkeirccabyaaaiaaaaaaaaaaa.abcdefg234567@inbound.crm.archwayai.com', subject: 'Re: Quote v2' }),
      raw: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('Subject: Re: Quote v2\r\n\r\nReady to sign with PO-4411.'));
          c.close();
        },
      }),
    },
    { CRM_API_URL: 'https://api.crm.archwayai.com', BCC_FORWARD_BEARER_TOKEN: 'edge_secret_32_bytes_minimum_value' },
    async (url, init) => {
      replyUrl = String(url);
      replyBody = JSON.parse(String(init.body));
      replyAuth = init.headers.authorization;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  );
  assert.equal(replyRes.forwarded, true);
  assert.equal(replyRes.route, 'reply');
  assert.equal(replyUrl, 'https://api.crm.archwayai.com/v1/mail/inbound/reply');
  assert.equal(replyAuth, 'Bearer edge_secret_32_bytes_minimum_value');
  assert.equal(replyBody.reply_address, 'reply+org_archwayai.d.afkeirccabyaaaiaaaaaaaaaaa.abcdefg234567@inbound.crm.archwayai.com');
  assert.equal(replyBody.body_text, 'Ready to sign with PO-4411.');
});

test('handleFetchRequest serves /healthz and 404 for unknown paths', async () => {
  const health = handleFetchRequest(new Request('https://bcc.example/healthz'), {
    CRM_API_URL: 'https://api.crm.archwayai.com',
  });
  assert.equal(health.status, 200);
  const json = await health.json();
  assert.equal(json.ok, true);
  assert.equal(json.service, 'archway-crm-bcc-router');
  assert.equal(json.version, '2.7.0');
  assert.deepEqual(json.supported_routes, ['bcc+', 'reply+']);

  const miss = handleFetchRequest(new Request('https://bcc.example/nope'), {
    CRM_API_URL: 'https://api.crm.archwayai.com',
  });
  assert.equal(miss.status, 404);
});
