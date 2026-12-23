import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { createCrmClient, verifyArchwayWebhookSignature } from '../dist/index.js';

describe('@archwayai/crm-sdk', () => {
  it('retries transient 503 writes with the same Idempotency-Key and tracks agent budget headers', async () => {
    const seenKeys = [];
    let calls = 0;
    const mockFetch = async (_url, init) => {
      calls += 1;
      seenKeys.push(init.headers['idempotency-key']);
      if (calls === 1) {
        return new Response(JSON.stringify({ ok: false, error: { code: 'UNAVAILABLE', message: 'busy' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true, record: { id: 'co_1', name: 'Northstar' } }), {
        status: 201,
        headers: {
          'content-type': 'application/json',
          'x-agent-slug': 'hermes-ops',
          'x-agent-autonomy-rung': 'bounded_autonomous',
          'x-agent-mutations-limit': '120',
          'x-agent-mutations-remaining': '118',
        },
      });
    };

    const client = createCrmClient({
      baseUrl: 'https://api.crm.archwayai.com',
      token: 'acrm_ag.org_demo.abc123',
      fetchImpl: mockFetch,
    });

    const out = await client.createRecord('company', { name: 'Northstar' });
    assert.equal(out.record.id, 'co_1');
    assert.equal(calls, 2);
    assert.equal(seenKeys[0], seenKeys[1]);
    assert.ok(seenKeys[0]);
    assert.equal(client.lastAgentBudget.slug, 'hermes-ops');
    assert.equal(client.lastAgentBudget.remaining, 118);
  });

  it('verifies Archway HMAC-SHA256 webhook signatures and rejects tampered or expired payloads', () => {
    const secret = 'whsec_test_secret_value';
    const rawBody = JSON.stringify({ event_name: 'crm_agent_handoff', to_agent: 'eve' });
    const now = 1798000000;
    const digest = createHmac('sha256', secret).update(`${now}.${rawBody}`).digest('hex');

    const ok = verifyArchwayWebhookSignature({
      secret,
      signatureHeader: `t=${now},v1=${digest}`,
      rawBody,
      nowUnixSeconds: now + 30,
    });
    assert.equal(ok.valid, true);

    const tampered = verifyArchwayWebhookSignature({
      secret,
      signatureHeader: `t=${now},v1=${digest}`,
      rawBody: rawBody + ' ',
      nowUnixSeconds: now + 30,
    });
    assert.equal(tampered.valid, false);

    const expired = verifyArchwayWebhookSignature({
      secret,
      signatureHeader: `t=${now},v1=${digest}`,
      rawBody,
      nowUnixSeconds: now + 600,
    });
    assert.equal(expired.valid, false);
  });
});
