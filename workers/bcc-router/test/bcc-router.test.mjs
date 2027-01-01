import assert from 'node:assert/strict';
import test from 'node:test';
import worker, {
  buildInboundBccPayload,
  buildInboundReplyPayload,
  decodeRfc2047Header,
  extractEmailAddresses,
  extractPlainTextFromRawMime,
  handleEmailEvent,
  handleFetchRequest,
} from '../src/index.ts';

function streamFromBytes(bytes) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function streamFromUtf8(text) {
  return streamFromBytes(new TextEncoder().encode(text));
}

test('extractEmailAddresses parses RFC-5322 headers cleanly', () => {
  assert.deepEqual(
    extractEmailAddresses('Maya Chen <Maya@Northstar.io>, "Ops" <ops@northstar.io>'),
    ['maya@northstar.io', 'ops@northstar.io'],
  );
  assert.deepEqual(
    extractEmailAddresses('=?UTF-8?B?TWF5YSBDaGVu?= <maya@northstar.io>, =?ISO-8859-1?Q?Jos=E9_Garc=EDa?= <jose@example.es>'),
    ['maya@northstar.io', 'jose@example.es'],
  );
  assert.deepEqual(
    extractEmailAddresses('Contact maya@northstar.io., user@a.com@other.com, foo@bar@baz.com'),
    ['maya@northstar.io', 'user@a.com', 'bar@baz.com'],
  );
});

test('HTML-to-text handles list items, tables, and literal less-than comparisons cleanly', () => {
  const raw = [
    'Content-Type: text/html; charset=utf-8',
    '',
    '<html><body>',
    '<ul><li>First item</li><li>Second item</li></ul>',
    '<p>Discount applies when qty < 50 and total > 10.</p>',
    '<table><tr><td>SKU</td><td>$40</td></tr><tr><td>Tax</td><td>$4</td></tr></table>',
    '</body></html>',
  ].join('\r\n');

  const text = extractPlainTextFromRawMime(raw);
  assert.match(text, /- First item/);
  assert.match(text, /- Second item/);
  assert.match(text, /Discount applies when qty < 50 and total > 10\./);
  assert.match(text, /SKU \$40/);
  assert.match(text, /Tax \$4/);
});

test('adversarial 100KB-256KB MIME, HTML, and header payloads complete in linear time (<100ms)', () => {
  const BUDGET_MS = 100;

  const cases = [
    {
      name: 'multipart body line with 100K leading spaces + x',
      run: () =>
        extractPlainTextFromRawMime(
          [
            'Content-Type: multipart/mixed; boundary=adv_bound',
            '',
            '--adv_bound',
            'Content-Type: text/plain; charset=utf-8',
            '',
            `${' '.repeat(100_000)}x`,
            '--adv_bound--',
          ].join('\r\n'),
        ),
      expected: 'x',
    },
    {
      name: '256KB unclosed HTML comments',
      run: () =>
        extractPlainTextFromRawMime(
          `Content-Type: text/html; charset=utf-8\r\n\r\n<p>Keep me</p>${'<!--'.repeat(64_000)}`,
        ),
      expected: 'Keep me',
    },
    {
      name: '252KB unclosed <head> tags',
      run: () =>
        extractPlainTextFromRawMime(
          `Content-Type: text/html; charset=utf-8\r\n\r\n<p>Keep me</p>${'<head>'.repeat(42_000)}`,
        ),
      expected: 'Keep me',
    },
    {
      name: '224KB unclosed <style> tags',
      run: () =>
        extractPlainTextFromRawMime(
          `Content-Type: text/html; charset=utf-8\r\n\r\n<p>Keep me</p>${'<style>'.repeat(32_000)}`,
        ),
      expected: 'Keep me',
    },
    {
      name: '240KB unclosed <script  open tags',
      run: () =>
        extractPlainTextFromRawMime(
          `Content-Type: text/html; charset=utf-8\r\n\r\n<p>Keep me</p>${'<script '.repeat(30_000)}`,
        ),
      expected: 'Keep me',
    },
    {
      name: '250KB unclosed <div  open tags',
      run: () =>
        extractPlainTextFromRawMime(
          `Content-Type: text/html; charset=utf-8\r\n\r\n<p>Keep me</p>${'<div '.repeat(50_000)}`,
        ),
      expected: 'Keep me',
    },
    {
      name: '100KB repeated bare < characters',
      run: () =>
        extractPlainTextFromRawMime(`Content-Type: text/html; charset=utf-8\r\n\r\n${'<'.repeat(100_000)}`),
      expected: '<'.repeat(16_000),
    },
    {
      name: '100KB repeated bare < followed by >',
      run: () =>
        extractPlainTextFromRawMime(`Content-Type: text/html; charset=utf-8\r\n\r\n${'<'.repeat(100_000)}>`),
      expected: '<'.repeat(16_000),
    },
    {
      name: '100KB non-email To/Cc header in extractEmailAddresses',
      run: () => extractEmailAddresses('a'.repeat(100_000)),
      expected: [],
    },
    {
      name: '100KB non-email To + Cc headers with valid recipient in buildInboundBccPayload',
      run: () =>
        buildInboundBccPayload({
          envelopeTo: 'bcc+org_demo.mb1.sig@inbound.crm.archwayai.com',
          envelopeFrom: 'maya@northstar.io',
          headers: new Headers({
            from: 'maya@northstar.io',
            to: `${'a'.repeat(100_000)}, buyer@northstar.io`,
            cc: 'a'.repeat(100_000),
            subject: 'Adversarial header check',
          }),
          rawText: 'Subject: Adversarial header check\r\n\r\nClean body.',
        }).to_emails,
      expected: ['buyer@northstar.io'],
    },
  ];

  for (const tc of cases) {
    const start = performance.now();
    const actual = tc.run();
    const elapsedMs = performance.now() - start;
    assert.deepEqual(actual, tc.expected, `${tc.name}: unexpected output`);
    assert.ok(
      elapsedMs < BUDGET_MS,
      `${tc.name}: took ${elapsedMs.toFixed(2)}ms (budget < ${BUDGET_MS}ms)`,
    );
  }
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

test('extractPlainTextFromRawMime decodes base64 including line-wrapped and UTF-8 multibyte text', () => {
  const unsubRaw = [
    'From: buyer@acme.test',
    'Subject: Re: Intro',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    'UGxlYXNlIHVuc3Vic2NyaWJl',
  ].join('\r\n');
  assert.equal(extractPlainTextFromRawMime(unsubRaw), 'Please unsubscribe');

  // Line-wrapped UTF-8 base64 containing multibyte Latin, Euro sign, Japanese, and emoji
  const richText = 'Café renewal: €48,000 approved — よろしくお願いします 🚀';
  const b64 = Buffer.from(richText, 'utf8').toString('base64');
  const wrapped = b64.match(/.{1,16}/g).join('\r\n');
  const wrappedRaw = [
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: BASE64',
    '',
    wrapped,
  ].join('\r\n');
  assert.equal(extractPlainTextFromRawMime(wrappedRaw), richText);
});

test('extractPlainTextFromRawMime decodes quoted-printable soft breaks, UTF-8, and ISO-8859-1 charsets', () => {
  const qpUtf8 = [
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Please unsub=',
    'scribe me from this list. Caf=C3=A9 total =E2=82=AC120.',
  ].join('\r\n');
  assert.equal(
    extractPlainTextFromRawMime(qpUtf8),
    'Please unsubscribe me from this list. Café total €120.',
  );

  const qpLatin1 = [
    'Content-Type: text/plain; charset=iso-8859-1',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Bonjour Ren=E9, merci pour le caf=E9!',
  ].join('\r\n');
  assert.equal(extractPlainTextFromRawMime(qpLatin1), 'Bonjour René, merci pour le café!');
});

test('extractPlainTextFromRawMime parses nested multipart/mixed -> multipart/alternative and ignores binary attachments', () => {
  const nestedMime = [
    'From: Maya Chen <maya@northstar.io>',
    'Subject: Signed Order Form',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; BOUNDARY="==outer+boundary/1=="',
    '',
    'This is a MIME preamble that should be ignored.',
    '--==outer+boundary/1==',
    'Content-Type: multipart/alternative; boundary="inner-alt_2"',
    '',
    '--inner-alt_2',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    'UGxlYXNlIHVuc3Vic2NyaWJlIGZyb20gZnV0dXJlIHNlcXVlbmNlcy4=',
    '--inner-alt_2',
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    '<html><body><p>HTML alternative that should NOT win over plain text</p></body></html>',
    '--inner-alt_2--',
    '--==outer+boundary/1==',
    'Content-Type: application/pdf; name="order.pdf"',
    'Content-Disposition: attachment; filename="order.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    'JVBERi0xLjQKMSAwIG9iago8PC9UeXBlL0NhdGFsb2c+PgplbmRvYmoK',
    '--==outer+boundary/1==',
    'Content-Type: image/png; name="logo.png"',
    'Content-Disposition: inline; filename="logo.png"',
    'Content-Transfer-Encoding: base64',
    '',
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    '--==outer+boundary/1==--',
    'Trailing epilogue ignored.',
  ].join('\r\n');

  assert.equal(extractPlainTextFromRawMime(nestedMime), 'Please unsubscribe from future sequences.');
});

test('extractPlainTextFromRawMime falls back to clean HTML-to-text for HTML-only and multipart/related messages', () => {
  const htmlOnly = [
    'Content-Type: multipart/related; boundary=rel_01',
    '',
    '--rel_01',
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    '<html><head><style>p { color: red; }</style></head><body>',
    '<!-- hidden comment -->',
    '<p>Hello &amp; welcome to <b>Archway</b>!</p>',
    '<p>Quote &lt;v2&gt; total: &#x20AC;12,000 &mdash; &quot;approved&quot; &amp;lt;ok&amp;gt;.</p>',
    '<script>alert("ignore")</script>',
    '</body></html>',
    '--rel_01',
    'Content-Type: image/png',
    'Content-Transfer-Encoding: base64',
    '',
    'iVBORw0KGgo=',
    '--rel_01--',
  ].join('\r\n');

  const extracted = extractPlainTextFromRawMime(htmlOnly);
  assert.match(extracted, /Hello & welcome to Archway!/);
  assert.match(extracted, /Quote <v2> total: €12,000 — "approved" &lt;ok&gt;\./);
  assert.doesNotMatch(extracted, /color:\s*red|hidden comment|alert\(/);
});

test('extractPlainTextFromRawMime falls back to HTML when multipart/alternative has empty text/plain', () => {
  const raw = [
    'Content-Type: multipart/alternative; boundary=emptyplain',
    '',
    '--emptyplain',
    'Content-Type: text/plain; charset=utf-8',
    '',
    '   ',
    '--emptyplain',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<div>Please remove me from follow-ups.<br/>Thanks!</div>',
    '--emptyplain--',
  ].join('\r\n');

  assert.equal(extractPlainTextFromRawMime(raw), 'Please remove me from follow-ups.\nThanks!');
});

test('decodeRfc2047Header and payload builders decode UTF-8 B/Q and ISO-8859-1 headers cleanly', () => {
  assert.equal(
    decodeRfc2047Header('=?UTF-8?B?UmU6IENhZsOpIHF1b3RlIOKCrDQ4LDAwMA==?='),
    'Re: Café quote €48,000',
  );
  assert.equal(
    decodeRfc2047Header('=?UTF-8?Q?Re:_Caf=C3=A9_?= =?UTF-8?Q?renewal_=F0=9F=9A=80?='),
    'Re: Café renewal 🚀',
  );
  assert.equal(
    decodeRfc2047Header('=?ISO-8859-1?Q?Facture_n=B0_42_=E9t=E9?='),
    'Facture n° 42 été',
  );

  const payload = buildInboundReplyPayload({
    envelopeTo: 'reply+org_demo.d.123.sig@inbound.crm.archwayai.com',
    envelopeFrom: 'buyer@northstar.io',
    headers: new Headers({
      from: '=?UTF-8?B?TWF5YSBDaGVu?= <buyer@northstar.io>',
      to: 'reply+org_demo.d.123.sig@inbound.crm.archwayai.com',
      subject: '=?UTF-8?B?UmU6IENhZsOpIHF1b3RlIOKCrDQ4LDAwMA==?=',
    }),
    rawText: [
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      'UGxlYXNlIHVuc3Vic2NyaWJl',
    ].join('\r\n'),
  });

  assert.equal(payload.subject, 'Re: Café quote €48,000');
  assert.equal(payload.from_email, 'buyer@northstar.io');
  assert.equal(payload.body_text, 'Please unsubscribe');
});

test('handleEmailEvent decodes raw 8-bit non-UTF-8 wire bytes (windows-1252 / iso-8859-1) and unknown charset fallback', async () => {
  const headerBytes = new TextEncoder().encode(
    'Content-Type: text/plain; charset=windows-1252\r\nContent-Transfer-Encoding: 8bit\r\n\r\n',
  );
  // Windows-1252: 0x80 = €, 0xE9 = é, 0x97 = —
  const bodyBytes = Uint8Array.from([0x43, 0x61, 0x66, 0xe9, 0x20, 0x80, 0x35, 0x30, 0x20, 0x97, 0x20, 0x6f, 0x6b]);
  const wire = new Uint8Array(headerBytes.length + bodyBytes.length);
  wire.set(headerBytes, 0);
  wire.set(bodyBytes, headerBytes.length);

  let postedBody = null;
  const res = await handleEmailEvent(
    {
      from: 'buyer@eu.example',
      to: 'reply+org_demo.d.123.sig@inbound.crm.archwayai.com',
      headers: new Headers({ from: 'buyer@eu.example', subject: 'Invoice' }),
      raw: streamFromBytes(wire),
    },
    { CRM_API_URL: 'https://api.crm.archwayai.com' },
    async (_url, init) => {
      postedBody = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  );
  assert.equal(res.forwarded, true);
  assert.equal(postedBody.body_text, 'Café €50 — ok');

  const unknownCharset = [
    'Content-Type: text/plain; charset=x-made-up-charset-999',
    'Content-Transfer-Encoding: base64',
    '',
    'UGxlYXNlIHVuc3Vic2NyaWJl',
  ].join('\r\n');
  assert.equal(extractPlainTextFromRawMime(unknownCharset), 'Please unsubscribe');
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
      raw: streamFromUtf8('Subject: Approved\r\n\r\nSend over the PO link.'),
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
      raw: streamFromUtf8('Subject: Re: Quote v2\r\n\r\nReady to sign with PO-4411.'),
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

test('permanent 4xx CRM API rejections call message.setReject and return forwarded: false without throwing', async () => {
  for (const status of [400, 401, 403, 422]) {
    let rejectedReason = null;
    const res = await handleEmailEvent(
      {
        from: 'buyer@northstar.io',
        to: 'reply+org_demo.d.bad.sig@inbound.crm.archwayai.com',
        headers: new Headers({ from: 'buyer@northstar.io', subject: 'Re: Test' }),
        raw: streamFromUtf8('Subject: Re: Test\r\n\r\nPlease unsubscribe'),
        setReject(reason) {
          rejectedReason = reason;
        },
      },
      { CRM_API_URL: 'https://api.crm.archwayai.com' },
      async () => new Response(JSON.stringify({ ok: false }), { status }),
    );
    assert.equal(res.forwarded, false, `HTTP ${status} must not report forwarded`);
    assert.equal(res.status, status);
    assert.ok(rejectedReason && rejectedReason.length > 0, `HTTP ${status} must call setReject with a clear reason`);
  }

  // Verify default.email() also resolves cleanly on 401 after invoking setReject
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: false }), { status: 401 });
  try {
    let rejected = null;
    await worker.email(
      {
        from: 'buyer@northstar.io',
        to: 'bcc+org_demo.mb1.bad@inbound.crm.archwayai.com',
        headers: new Headers({ from: 'buyer@northstar.io', subject: 'Test' }),
        raw: streamFromUtf8('Subject: Test\r\n\r\nBody'),
        setReject(reason) {
          rejected = reason;
        },
      },
      { CRM_API_URL: 'https://api.crm.archwayai.com' },
    );
    assert.equal(rejected, 'Invalid signed BCC address signature');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('default.email() throws on HTTP 5xx, 429, and network failures without calling setReject', async () => {
  const origFetch = globalThis.fetch;
  try {
    for (const status of [429, 500, 502, 503, 504]) {
      globalThis.fetch = async () => new Response('upstream unavailable', { status });
      let rejectCalled = false;
      await assert.rejects(
        () =>
          worker.email(
            {
              from: 'buyer@northstar.io',
              to: 'reply+org_demo.d.123.sig@inbound.crm.archwayai.com',
              headers: new Headers({ from: 'buyer@northstar.io', subject: 'Re: Stop' }),
              raw: streamFromUtf8(
                'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\nUGxlYXNlIHVuc3Vic2NyaWJl',
              ),
              setReject() {
                rejectCalled = true;
              },
            },
            { CRM_API_URL: 'https://api.crm.archwayai.com' },
          ),
        new RegExp(`HTTP ${status}`),
        `HTTP ${status} must throw so Cloudflare retries transient failures`,
      );
      assert.equal(rejectCalled, false, `HTTP ${status} must not permanently reject message`);
    }

    globalThis.fetch = async () => {
      throw new TypeError('connect ECONNRESET');
    };
    let rejectCalled = false;
    await assert.rejects(
      () =>
        worker.email(
          {
            from: 'buyer@northstar.io',
            to: 'reply+org_demo.d.123.sig@inbound.crm.archwayai.com',
            headers: new Headers({ from: 'buyer@northstar.io', subject: 'Re: Stop' }),
            raw: streamFromUtf8('Subject: Re: Stop\r\n\r\nPlease unsubscribe'),
            setReject() {
              rejectCalled = true;
            },
          },
          { CRM_API_URL: 'https://api.crm.archwayai.com' },
        ),
      /network error.*ECONNRESET/i,
    );
    assert.equal(rejectCalled, false, 'Network failure must not permanently reject message');
  } finally {
    globalThis.fetch = origFetch;
  }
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
