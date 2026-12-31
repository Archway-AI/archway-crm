import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  AmazonSesMailTransport,
  buildSignedRecordReplyTo,
  buildSignedReplyTo,
  DEFAULT_SANDBOX_MAX_SENT,
  MailPolicyError,
  ResendMailTransport,
  SandboxMailTransport,
  signAwsSigV4,
  verifyResendSvixSignature,
  verifySignedRecordReplyTo,
  verifySignedReplyTo,
} from '../dist/index.js';

describe('@archwayai/crm-mail', () => {
  it('blocks cold_outbound blasts on Lane 2 transactional transports fail-closed', async () => {
    const sbx = new SandboxMailTransport();
    await assert.rejects(
      () =>
        sbx.send({
          to: ['prospect@example.com'],
          from: 'sales@archway.example',
          subject: 'Cold blast',
          text: 'Buy now',
          category: 'cold_outbound',
          idempotencyKey: 'cold_1',
        }),
      (err) => err instanceof MailPolicyError && err.code === 'COLD_OUTBOUND_FORBIDDEN_ON_LANE2',
    );
  });

  it('sends idempotent quote via Resend adapter with signed Reply-To and verifies Svix webhook', async () => {
    const secret = 'reply_secret_test_123456';
    const replyTo = buildSignedReplyTo('deal_019444', 'inbound.archway.example', secret);
    const verified = verifySignedReplyTo(replyTo, secret);
    assert.deepEqual(verified, { ok: true, threadToken: 'deal_019444' });
    assert.deepEqual(verifySignedReplyTo('reply+deal_019444.0000000000000000@inbound.archway.example', secret), {
      ok: false,
    });

    let capturedHeaders = {};
    let capturedBody = null;
    const resend = new ResendMailTransport('re_test_key_mock', {
      fetch: async (_url, init) => {
        capturedHeaders = init?.headers ?? {};
        capturedBody = JSON.parse(String(init?.body ?? '{}'));
        return new Response(JSON.stringify({ id: 'email_resend_123' }), { status: 200 });
      },
    });
    const out = await resend.send({
      to: ['vp@acme.example'],
      from: 'quotes@archway.example',
      replyTo,
      subject: 'Wholesale Quote v1 — $48,000',
      text: 'Attached quote for Q1.',
      category: 'quote_proposal',
      idempotencyKey: 'act_warrant_999',
      orgId: 'org_acme',
      tags: { quote_id: 'q_123' },
    });
    assert.equal(out.messageId, 'email_resend_123');
    assert.equal(capturedHeaders['idempotency-key'], 'act_warrant_999');
    assert.deepEqual(capturedBody.tags, [
      { name: 'org_id', value: 'org_acme' },
      { name: 'quote_id', value: 'q_123' },
    ]);

    // Svix signature check
    const rawBody = JSON.stringify({ type: 'email.delivered', data: { email_id: 'email_resend_123' } });
    const svixSecret = 'whsec_' + Buffer.from('svix_secret_bytes_32_characters!').toString('base64');
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac('sha256', Buffer.from('svix_secret_bytes_32_characters!'))
      .update(`msg_1.${ts}.${rawBody}`)
      .digest('base64');
    assert.equal(
      verifyResendSvixSignature(rawBody, { id: 'msg_1', timestamp: ts, signature: `v1,${sig}` }, svixSecret),
      true,
    );
  });

  it('builds and verifies RFC-5321-safe signed record Reply-To addresses', () => {
    const secret = 'reply_hmac_secret_2026';
    const dealId = '01944444-3000-7000-8000-000000000001';
    const addr = buildSignedRecordReplyTo('org_archwayai', 'deal', dealId, 'inbound.crm.archwayai.com', secret);
    const [localPart] = addr.split('@');
    assert.ok(localPart.length <= 64, `Expected local-part <= 64 chars, got ${localPart.length}`);
    assert.deepEqual(verifySignedRecordReplyTo(addr, secret), {
      ok: true,
      orgId: 'org_archwayai',
      targetKind: 'deal',
      recordId: dealId,
    });
    assert.deepEqual(verifySignedRecordReplyTo(addr.toLowerCase(), secret), {
      ok: true,
      orgId: 'org_archwayai',
      targetKind: 'deal',
      recordId: dealId,
    });
    assert.equal(verifySignedReplyTo(addr, secret).ok, true);
    assert.deepEqual(verifySignedRecordReplyTo(addr, 'wrong_secret'), { ok: false });
    const tampered = addr.replace('org_archwayai', 'org_other');
    assert.deepEqual(verifySignedRecordReplyTo(tampered, secret), { ok: false });
  });

  it('matches official AWS Signature Version 4 test vectors and signs Amazon SES v2 requests', async () => {
    // Official AWS SigV4 documentation IAM ListUsers test vector
    // https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv4-create-canonical-request.html
    const iamSigned = signAwsSigV4({
      method: 'GET',
      url: 'https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08',
      region: 'us-east-1',
      service: 'iam',
      accessKeyId: 'AKIDEXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
      },
      body: '',
      now: new Date('2015-08-30T12:36:00Z'),
      includeContentSha256Header: false,
    });
    assert.equal(iamSigned.amzDate, '20150830T123600Z');
    assert.equal(iamSigned.credentialScope, '20150830/us-east-1/iam/aws4_request');
    assert.equal(iamSigned.signedHeaders, 'content-type;host;x-amz-date');
    assert.equal(iamSigned.signature, '5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7');
    assert.equal(
      iamSigned.authorization,
      'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/iam/aws4_request, SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7',
    );

    // Official AWS S3 GET Object SigV4 test vector (includes x-amz-content-sha256)
    const s3Signed = signAwsSigV4({
      method: 'GET',
      url: 'https://examplebucket.s3.amazonaws.com/test.txt',
      region: 'us-east-1',
      service: 's3',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      headers: {
        Range: 'bytes=0-9',
      },
      body: '',
      now: new Date('2013-05-24T00:00:00Z'),
      includeContentSha256Header: true,
    });
    assert.equal(s3Signed.payloadHash, 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    assert.equal(s3Signed.signedHeaders, 'host;range;x-amz-content-sha256;x-amz-date');
    assert.equal(s3Signed.signature, 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');

    // AmazonSesMailTransport sends real SigV4 headers including host, x-amz-date, x-amz-content-sha256 & SignedHeaders
    let capturedUrl = '';
    let capturedHeaders = {};
    let capturedBody = '';
    const fixedNow = new Date('2026-04-15T14:22:10Z');
    const ses = new AmazonSesMailTransport(
      {
        region: 'us-west-2',
        accessKeyId: 'AKIA_TEST_SES_KEY',
        secretAccessKey: 'secret_ses_key_value_123456',
        sessionToken: 'sess_tok_abc',
      },
      {
        now: () => fixedNow,
        fetch: async (url, init) => {
          capturedUrl = String(url);
          capturedHeaders = init?.headers ?? {};
          capturedBody = String(init?.body ?? '');
          return new Response(JSON.stringify({ MessageId: 'ses_msg_777' }), { status: 200 });
        },
      },
    );
    const out = await ses.send({
      to: ['buyer@acme.example'],
      from: 'quotes@archway.example',
      subject: 'Final Quote',
      text: 'Please review your quote.',
      html: '<p>Please review your quote.</p>',
      category: 'quote_proposal',
      idempotencyKey: 'ses_idem_1',
    });
    assert.equal(out.provider, 'ses');
    assert.equal(out.messageId, 'ses_msg_777');
    assert.equal(capturedUrl, 'https://email.us-west-2.amazonaws.com/v2/email/outbound-emails');
    assert.equal(capturedHeaders.host, 'email.us-west-2.amazonaws.com');
    assert.equal(capturedHeaders['x-amz-date'], '20260415T142210Z');
    assert.equal(capturedHeaders['x-amz-security-token'], 'sess_tok_abc');
    assert.match(capturedHeaders['x-amz-content-sha256'], /^[0-9a-f]{64}$/);
    const expectedSesSig = signAwsSigV4({
      method: 'POST',
      url: capturedUrl,
      region: 'us-west-2',
      service: 'ses',
      accessKeyId: 'AKIA_TEST_SES_KEY',
      secretAccessKey: 'secret_ses_key_value_123456',
      sessionToken: 'sess_tok_abc',
      headers: {
        'content-type': 'application/json',
        'x-archway-idempotency-key': 'ses_idem_1',
      },
      body: capturedBody,
      now: fixedNow,
    });
    assert.equal(capturedHeaders.authorization, expectedSesSig.authorization);
    assert.ok(capturedHeaders.authorization.includes('SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token;x-archway-idempotency-key'));
  });

  it('caps SandboxMailTransport in-memory sent buffer to prevent unbounded memory growth', async () => {
    assert.equal(DEFAULT_SANDBOX_MAX_SENT, 500);
    const sbx = new SandboxMailTransport({ maxSent: 3 });
    for (let i = 1; i <= 5; i += 1) {
      await sbx.send({
        to: [`user${i}@example.com`],
        from: 'quotes@archway.example',
        subject: `Msg ${i}`,
        text: `Body ${i}`,
        category: 'quote_proposal',
        idempotencyKey: `idem_${i}`,
      });
    }
    assert.equal(sbx.sent.length, 3);
    assert.deepEqual(
      sbx.sent.map((m) => m.idempotencyKey),
      ['idem_3', 'idem_4', 'idem_5'],
    );
  });
});
