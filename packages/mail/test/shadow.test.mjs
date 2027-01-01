import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { afterEach, describe, it } from 'node:test';
import {
  CloudflareBccAdapter,
  dispatchCrmShadowWebhook,
  GmailWorkspaceAdapter,
  MailPolicyError,
  Microsoft365GraphAdapter,
  parseCrmShadowModeFlag,
  parseCrmShadowSinkUrl,
  readCrmShadowEnv,
  resolveCrmMailTransportFromEnv,
  ShadowSinkMailTransport,
  wrapShadowRepMailboxAdapter,
} from '../dist/index.js';

async function startEphemeralSink(initialStatus = 202) {
  const requests = [];
  let status = initialStatus;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: raw ? JSON.parse(raw) : {},
      });
      res.statusCode = status;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: `sink_msg_${requests.length}`, receiptId: `sink_rcpt_${requests.length}` }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    setStatus(next) {
      status = next;
    },
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

describe('@archwayai/crm-mail shadow safety fence', () => {
  const closers = [];

  afterEach(async () => {
    while (closers.length > 0) {
      await closers.pop()();
    }
  });

  it('parses CRM_SHADOW_MODE and CRM_SHADOW_SINK_URL fail-closed', () => {
    assert.equal(parseCrmShadowModeFlag(undefined), false);
    assert.equal(parseCrmShadowModeFlag(''), false);
    assert.equal(parseCrmShadowModeFlag('0'), false);
    assert.equal(parseCrmShadowModeFlag('false'), false);
    assert.equal(parseCrmShadowModeFlag('1'), true);
    assert.equal(parseCrmShadowModeFlag('true'), true);
    assert.equal(parseCrmShadowModeFlag(' TRUE '), true);

    for (const bad of ['yes', 'on', 'enabled', '2']) {
      assert.throws(() => parseCrmShadowModeFlag(bad), /CRM_SHADOW_MODE/);
    }

    assert.equal(parseCrmShadowSinkUrl('http://127.0.0.1:4999/'), 'http://127.0.0.1:4999');
    assert.equal(parseCrmShadowSinkUrl('https://sink.archwayai.internal/crm/'), 'https://sink.archwayai.internal/crm');

    const blocked = [
      '',
      'ftp://127.0.0.1:4999',
      'file:///etc/passwd',
      'http://user:pass@127.0.0.1:4999',
      'https://tok@sink.archwayai.com',
      'http://127.0.0.1:4999?token=secret',
      'http://127.0.0.1:4999#frag',
      'http://127.0.0.1:4999/a/../b',
      'http://127.0.0.1:4999//double',
      'http://127.0.0.1:4999/bad%2fpath',
      'http://sink.archwayai.com./dot',
      'http://127.0.0.1:4999/with space',
    ];
    for (const raw of blocked) {
      assert.equal(parseCrmShadowSinkUrl(raw), null, `expected reject for ${raw}`);
    }

    // Fail-closed if CRM_SHADOW_SINK_URL is set without CRM_SHADOW_MODE or shadow_sink provider
    assert.throws(
      () => readCrmShadowEnv({ CRM_SHADOW_SINK_URL: 'http://127.0.0.1:4999' }),
      /CRM_SHADOW_SINK_URL requires CRM_SHADOW_MODE/,
    );
    assert.deepEqual(
      readCrmShadowEnv({ CRM_SHADOW_MODE: '0', CRM_SHADOW_SINK_URL: 'http://127.0.0.1:4999' }),
      { enabled: false },
    );
    assert.deepEqual(
      readCrmShadowEnv({ CRM_SHADOW_MODE: '1', CRM_SHADOW_SINK_URL: 'http://127.0.0.1:4999/' }),
      { enabled: true, sinkUrl: 'http://127.0.0.1:4999' },
    );
  });

  it('allows CRM_MAIL_PROVIDER=shadow_sink in NODE_ENV=production and auto-overrides resend/ses when CRM_SHADOW_MODE=1', () => {
    const explicit = resolveCrmMailTransportFromEnv({
      NODE_ENV: 'production',
      CRM_MAIL_PROVIDER: 'shadow_sink',
      CRM_SHADOW_SINK_URL: 'http://127.0.0.1:4999',
    });
    assert.equal(explicit.mail.provider, 'shadow_sink');
    assert.equal(explicit.shadow.enabled, false);

    const autoOverriddenResend = resolveCrmMailTransportFromEnv({
      NODE_ENV: 'production',
      CRM_SHADOW_MODE: '1',
      CRM_SHADOW_SINK_URL: 'http://127.0.0.1:4999',
      CRM_MAIL_PROVIDER: 'resend',
      RESEND_API_KEY: 're_live_secret_never_used',
    });
    assert.equal(autoOverriddenResend.mail.provider, 'shadow_sink');
    assert.equal(autoOverriddenResend.shadow.enabled, true);

    const autoOverriddenSes = resolveCrmMailTransportFromEnv({
      NODE_ENV: 'production',
      CRM_SHADOW_MODE: 'true',
      CRM_MAIL_PROVIDER: 'ses',
      AWS_SES_ACCESS_KEY_ID: 'AKIA_LIVE_NEVER_USED',
      AWS_SES_SECRET_ACCESS_KEY: 'aws_secret_never_used',
    });
    assert.equal(autoOverriddenSes.mail.provider, 'shadow_sink');
    assert.equal(autoOverriddenSes.shadow.enabled, true);

    assert.throws(
      () => resolveCrmMailTransportFromEnv({ NODE_ENV: 'production', CRM_MAIL_PROVIDER: 'typo_provider' }),
      /Invalid CRM_MAIL_PROVIDER/,
    );

    // Fail-closed in NODE_ENV=production when resend or ses is configured without credentials
    assert.throws(
      () => resolveCrmMailTransportFromEnv({ NODE_ENV: 'production', CRM_MAIL_PROVIDER: 'resend' }),
      /requires RESEND_API_KEY/,
    );
    assert.throws(
      () => resolveCrmMailTransportFromEnv({ NODE_ENV: 'production', CRM_MAIL_PROVIDER: 'ses' }),
      /requires AWS_SES_ACCESS_KEY_ID and AWS_SES_SECRET_ACCESS_KEY/,
    );
    assert.throws(
      () =>
        resolveCrmMailTransportFromEnv({
          NODE_ENV: 'production',
          CRM_MAIL_PROVIDER: 'ses',
          AWS_SES_ACCESS_KEY_ID: 'AKIA_ONLY_KEY_ID',
        }),
      /requires AWS_SES_ACCESS_KEY_ID and AWS_SES_SECRET_ACCESS_KEY/,
    );

    // Live providers resolve when credentials are present; non-production sandbox remains available
    const prodResend = resolveCrmMailTransportFromEnv({
      NODE_ENV: 'production',
      CRM_MAIL_PROVIDER: 'resend',
      RESEND_API_KEY: 're_live_configured_key',
    });
    assert.equal(prodResend.mail.provider, 'resend');
    const prodSes = resolveCrmMailTransportFromEnv({
      NODE_ENV: 'production',
      CRM_MAIL_PROVIDER: 'ses',
      AWS_SES_ACCESS_KEY_ID: 'AKIA_CONFIGURED',
      AWS_SES_SECRET_ACCESS_KEY: 'secret_configured',
    });
    assert.equal(prodSes.mail.provider, 'ses');
    const devSandbox = resolveCrmMailTransportFromEnv({ NODE_ENV: 'development', CRM_MAIL_PROVIDER: 'sandbox' });
    assert.equal(devSandbox.mail.provider, 'sandbox');
  });

  it('routes ShadowSinkMailTransport to /resend/emails with zero unbounded retention and blocks cold_outbound', async () => {
    const sink = await startEphemeralSink();
    closers.push(sink.close);

    const transport = new ShadowSinkMailTransport({ sinkUrl: sink.url });
    assert.equal(transport.provider, 'shadow_sink');
    assert.equal('sent' in transport, false, 'must not retain unbounded sent array in memory');

    await assert.rejects(
      () =>
        transport.send({
          to: ['buyer@example.com'],
          from: 'quotes@archway.example',
          subject: 'Blast',
          text: 'Cold',
          category: 'cold_outbound',
          idempotencyKey: 'cold_shadow_1',
        }),
      (err) => err instanceof MailPolicyError && err.code === 'COLD_OUTBOUND_FORBIDDEN_ON_LANE2',
    );
    assert.equal(sink.requests.length, 0);

    const res = await transport.send({
      to: ['cfo@fieldwork.example'],
      from: 'quotes@crm.archwayai.com',
      replyTo: 'reply+org_fw.q.123.abcdef1234567@inbound.crm.archwayai.com',
      subject: 'Deal Room Quote v1',
      text: 'Please review your proposal.',
      category: 'quote_proposal',
      idempotencyKey: 'idem_quote_1',
    });

    assert.equal(res.provider, 'shadow_sink');
    assert.equal(res.messageId, 'sink_msg_1');
    assert.equal(sink.requests.length, 1);
    assert.equal(sink.requests[0].method, 'POST');
    assert.equal(sink.requests[0].url, '/resend/emails');
    assert.equal(sink.requests[0].headers['x-archway-shadow-sink'], '1');
    assert.equal(sink.requests[0].headers['authorization'], undefined);
    assert.equal(sink.requests[0].headers['idempotency-key'], 'idem_quote_1');
    assert.equal(sink.requests[0].body.shadow, true);
    assert.deepEqual(sink.requests[0].body.to, ['cfo@fieldwork.example']);

    // Fail-closed when sink answers 500
    sink.setStatus(500);
    await assert.rejects(
      () =>
        transport.send({
          to: ['cfo@fieldwork.example'],
          from: 'quotes@crm.archwayai.com',
          subject: 'Quote v2',
          text: 'Retry',
          category: 'quote_proposal',
          idempotencyKey: 'idem_quote_2',
        }),
      /HTTP 500/,
    );

    // Local structured sink when no sinkUrl is configured (zero HTTP calls, zero memory retention)
    const logs = [];
    const localTransport = new ShadowSinkMailTransport({
      logger: {
        info: (event, detail) => logs.push({ event, detail }),
        warn: (event, detail) => logs.push({ event, detail }),
      },
    });
    const localRes = await localTransport.send({
      to: ['buyer@example.com'],
      from: 'quotes@crm.archwayai.com',
      subject: 'Local Shadow Email',
      text: 'Super private body never logged',
      category: 'deal_room_invite',
      idempotencyKey: 'idem_local_1',
    });
    assert.equal(localRes.provider, 'shadow_sink');
    assert.match(localRes.messageId, /^shdw_crm_mail_/);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].event, 'crm_shadow_mail_intercepted');
    assert.equal(JSON.stringify(logs).includes('Super private body'), false);
  });

  it('keeps Lane 1 mailbox sync() live while fencing send() to /webhook/crm/<topic> with 0 live provider calls', async () => {
    const sink = await startEphemeralSink();
    closers.push(sink.close);

    let liveSyncCalls = 0;
    let liveSendCalls = 0;
    const fakeGmail = new GmailWorkspaceAdapter({
      fetch: async (url) => {
        if (String(url).includes('/messages/send')) {
          liveSendCalls++;
          throw new Error('live Gmail send must never fire in shadow mode');
        }
        liveSyncCalls++;
        return new Response(
          JSON.stringify({
            historyId: '99',
            messages: [
              {
                id: 'gm_in_1',
                threadId: 'thr_1',
                direction: 'inbound',
                from: 'buyer@customer.example',
                to: ['rep@archwayai.com'],
                subject: 'Inbound inquiry',
                snippet: 'Hello!',
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    const wrappedGmail = wrapShadowRepMailboxAdapter(
      fakeGmail,
      { enabled: true, sinkUrl: sink.url },
      { topic: 'mailbox_send' },
    );

    // Inbound sync stays 100% live (/users/me/profile snapshot + /users/me/messages page 1)!
    const synced = await wrappedGmail.sync({}, { accessToken: 'live_oauth_token_secret' });
    assert.equal(liveSyncCalls, 2);
    assert.equal(synced.messages.length, 1);
    assert.equal(synced.messages[0].externalMessageId, 'gm_in_1');

    // Outbound send is fenced to /webhook/crm/mailbox_send with 0 live Gmail sends and 0 leaked OAuth tokens!
    const sent = await wrappedGmail.send(
      {
        fromEmail: 'rep@archwayai.com',
        toEmail: 'buyer@customer.example',
        subject: 'Follow up',
        text: 'Checking in.',
        idempotencyKey: 'l1_shadow_1',
      },
      { accessToken: 'live_oauth_token_secret' },
    );
    assert.equal(liveSendCalls, 0);
    assert.equal(sent.provider, 'gmail');
    assert.equal(sent.externalMessageId, 'sink_rcpt_1');
    assert.equal(sink.requests.length, 1);
    assert.equal(sink.requests[0].url, '/webhook/crm/mailbox_send');
    assert.equal(sink.requests[0].headers['authorization'], undefined);
    assert.equal(JSON.stringify(sink.requests).includes('live_oauth_token_secret'), false);

    // M365 send is equally fenced, and BCC still enforces capture-only policy.
    const wrappedM365 = wrapShadowRepMailboxAdapter(
      new Microsoft365GraphAdapter({
        fetch: async () => {
          throw new Error('live M365 send must never fire');
        },
      }),
      { enabled: true, sinkUrl: sink.url },
      { topic: 'cadence_send' },
    );
    const m365Out = await wrappedM365.send(
      {
        fromEmail: 'rep@archwayai.com',
        toEmail: 'buyer@customer.example',
        subject: 'Cadence Step 1',
        text: 'Hello',
        idempotencyKey: 'l1_m365_1',
      },
      { accessToken: 'm365_secret_token' },
    );
    assert.equal(m365Out.provider, 'm365');
    assert.equal(sink.requests[1].url, '/webhook/crm/cadence_send');

    const wrappedBcc = wrapShadowRepMailboxAdapter(new CloudflareBccAdapter(), { enabled: true, sinkUrl: sink.url });
    await assert.rejects(
      () => wrappedBcc.send({ fromEmail: 'a@b.com', toEmail: 'c@d.com', subject: 's', text: 't', idempotencyKey: 'k' }),
      (err) => err instanceof MailPolicyError && err.code === 'BCC_CAPTURE_ONLY',
    );

    // Direct webhook helper sanitizes topic & target URL credentials/query
    const wh = await dispatchCrmShadowWebhook(
      { enabled: true, sinkUrl: sink.url },
      'crm_deal_won',
      { deal_id: 'deal_1' },
      { originalTarget: 'https://user:pass@hooks.customer.example/crm?api_key=secret#frag' },
    );
    assert.equal(wh.ok, true);
    assert.equal(sink.requests[2].url, '/webhook/crm/crm_deal_won');
    assert.equal(sink.requests[2].headers['x-archway-shadow-target'], 'https://hooks.customer.example/crm');
    assert.equal(JSON.stringify(sink.requests[2]).includes('api_key=secret'), false);
  });

  it('rejects CRLF/NUL header injection in wrapShadowRepMailboxAdapter with parity to live adapters', async () => {
    const sink = await startEphemeralSink();
    closers.push(sink.close);

    const wrappedGmail = wrapShadowRepMailboxAdapter(
      new GmailWorkspaceAdapter({
        fetch: async () => {
          throw new Error('live Gmail send must never fire');
        },
      }),
      { enabled: true, sinkUrl: sink.url },
      { topic: 'mailbox_send' },
    );

    const baseInput = {
      fromEmail: 'rep@archwayai.com',
      toEmail: 'buyer@customer.example',
      subject: 'Follow up',
      text: 'Checking in.',
      idempotencyKey: 'l1_shadow_crlf',
    };

    for (const poisoned of ['\r\nBcc: attacker@evil.test', '<a@b>\r\n', '<a@b>\0']) {
      await assert.rejects(
        () => wrappedGmail.send({ ...baseInput, inReplyTo: poisoned }),
        (err) => err instanceof MailPolicyError && err.code === 'CRLF_INJECTION',
      );
      await assert.rejects(
        () => wrappedGmail.send({ ...baseInput, references: ['<ok@customer.example>', poisoned] }),
        (err) => err instanceof MailPolicyError && err.code === 'CRLF_INJECTION',
      );
      await assert.rejects(
        () => wrappedGmail.send({ ...baseInput, threadId: poisoned }),
        (err) => err instanceof MailPolicyError && err.code === 'CRLF_INJECTION',
      );
    }
    assert.equal(sink.requests.length, 0);
  });
});
