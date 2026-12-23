import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  buildSignedRecordReplyTo,
  buildSignedReplyTo,
  MailPolicyError,
  ResendMailTransport,
  SandboxMailTransport,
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
    const resend = new ResendMailTransport('re_test_key_mock', {
      fetch: async (_url, init) => {
        capturedHeaders = init?.headers ?? {};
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
    });
    assert.equal(out.messageId, 'email_resend_123');
    assert.equal(capturedHeaders['idempotency-key'], 'act_warrant_999');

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
});
