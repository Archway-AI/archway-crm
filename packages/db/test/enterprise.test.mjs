import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertSafeWebhookUrl,
  deriveWebhookSigningKey,
  isPrivateOrBlockedHost,
  matchesWebhookEvent,
  mintAgentApiKey,
  parseAgentApiKeyOrg,
  signOutboundWebhookPayload,
} from '../dist/enterprise.js';

test('assertSafeWebhookUrl enforces HTTPS and blocks SSRF loopback/private/metadata targets', () => {
  assert.equal(assertSafeWebhookUrl('https://hooks.example.com/crm').hostname, 'hooks.example.com');

  const blocked = [
    'http://hooks.example.com/crm',
    'https://localhost/hook',
    'https://127.0.0.1/hook',
    'https://10.0.0.5/hook',
    'https://172.16.4.2/hook',
    'https://192.168.1.10/hook',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/hook',
    'https://[::ffff:169.254.169.254]/latest/meta-data',
    'https://[::ffff:a9fe:a9fe]/latest/meta-data',
    'https://metadata.google.internal./computeMetadata/v1/',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://user:pass@hooks.example.com/crm',
    'https://2130706433/hook',
  ];
  for (const url of blocked) {
    assert.throws(() => assertSafeWebhookUrl(url), `Expected SSRF guard to block ${url}`);
  }
  assert.equal(isPrivateOrBlockedHost('hooks.example.com'), false);
  assert.equal(isPrivateOrBlockedHost('169.254.169.254'), true);

  // Local test opt-in allows http loopback explicitly
  assert.equal(
    assertSafeWebhookUrl('http://127.0.0.1:9999/test', { allowPrivateUrls: true }).hostname,
    '127.0.0.1',
  );
});

test('webhook signing derives deterministic per-subscription key, rejects weak secrets, and matches wildcard patterns', () => {
  assert.throws(() => deriveWebhookSigningKey('short', 'org_a', 'sub_1'));
  const secret = 'master_secret_minimum_32_bytes_ok';
  const k1 = deriveWebhookSigningKey(secret, 'org_a', 'sub_1');
  const k2 = deriveWebhookSigningKey(secret, 'org_a', 'sub_1');
  const k3 = deriveWebhookSigningKey(secret, 'org_b', 'sub_1');
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
  assert.ok(k1.startsWith('whsec_'));

  const sig = signOutboundWebhookPayload('{"event":"crm_deal_won"}', k1, 1700000000);
  assert.match(sig, /^t=1700000000,v1=[0-9a-f]{64}$/);

  assert.equal(matchesWebhookEvent(['*'], 'crm_quote_issued'), true);
  assert.equal(matchesWebhookEvent(['crm_deal_*'], 'crm_deal_stage_changed'), true);
  assert.equal(matchesWebhookEvent(['crm_deal_*'], 'crm_quote_issued'), false);
  assert.equal(matchesWebhookEvent(['crm_quote_issued'], 'crm_quote_issued'), true);
});

test('agent API key minting encodes orgId cleanly without leaking secrets or accepting malformed keys', () => {
  const minted = mintAgentApiKey('org_archwayai');
  assert.ok(minted.rawKey.startsWith('acrm_ag.org_archwayai.'));
  assert.equal(parseAgentApiKeyOrg(minted.rawKey), 'org_archwayai');
  assert.equal(minted.keyHash.length, 64);

  assert.equal(parseAgentApiKeyOrg('invalid_token'), null);
  assert.equal(parseAgentApiKeyOrg('acrm_ag.bad org.deadbeef'), null);
  assert.equal(parseAgentApiKeyOrg('acrm_ag.org_a.tooshort'), null);
});
