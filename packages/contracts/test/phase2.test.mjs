import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import {
  mintSignedPortalToken,
  verifyConsoleJwt,
  verifySignedPortalToken,
} from '../dist/server.js';

function signJwt(header, payload, privateKey, alg = 'RS256') {
  const enc = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const h = enc(header);
  const p = enc(payload);
  const signer = createSign('RSA-SHA256');
  signer.update(`${h}.${p}`);
  signer.end();
  const sig = signer.sign(
    alg === 'ES256' ? { key: privateKey, dsaEncoding: 'ieee-p1363' } : privateKey,
  );
  return `${h}.${p}.${sig.toString('base64url')}`;
}

test('mintSignedPortalToken & verifySignedPortalToken bind orgId cryptographically and reject tampering', () => {
  const minted = mintSignedPortalToken('org_wholesale_1', 'portal_signing_secret_2026');
  assert.match(minted.tokenSha256, /^[0-9a-f]{64}$/);
  assert.ok(minted.rawToken.startsWith('pt1.org_wholesale_1.'));

  const ok = verifySignedPortalToken(minted.rawToken, 'portal_signing_secret_2026');
  assert.deepEqual(ok, { ok: true, orgId: 'org_wholesale_1', tokenSha256: minted.tokenSha256 });

  // Wrong secret or tampered orgId fails closed
  assert.deepEqual(verifySignedPortalToken(minted.rawToken, 'wrong_secret'), { ok: false });
  const tampered = minted.rawToken.replace('org_wholesale_1', 'org_other');
  assert.deepEqual(verifySignedPortalToken(tampered, 'portal_signing_secret_2026'), { ok: false });
});

test('verifyConsoleJwt verifies RS256 at+jwt against JWKS and maps Console roles to CRM roles', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'console-k1', use: 'sig', alg: 'RS256' };
  const nowSec = Math.floor(Date.now() / 1000);

  const token = signJwt(
    { alg: 'RS256', kid: 'console-k1', typ: 'at+jwt' },
    {
      iss: 'https://console.archwayai.com',
      aud: 'https://api.crm.archwayai.com',
      sub: 'usr_alice',
      name: 'Alice Green',
      org_id: 'org_archway',
      org_role: 'editor',
      actor_kind: 'person',
      email: 'alice@example.test',
      client_id: 'crm-studio',
      scope: 'profile crm:write',
      iat: nowSec - 5,
      exp: nowSec + 3600,
    },
    privateKey,
  );

  const verified = await verifyConsoleJwt(token, {
    issuerUrl: 'https://console.archwayai.com',
    resourceUri: 'https://api.crm.archwayai.com',
    jwks: { keys: [jwk] },
    allowedClientIds: ['crm-studio'],
  });
  assert.equal(verified.ok, true);
  if (verified.ok) {
    assert.equal(verified.orgId, 'org_archway');
    assert.equal(verified.subject, 'usr_alice');
    assert.equal(verified.email, 'alice@example.test');
    assert.equal(verified.name, 'Alice Green');
    assert.equal(verified.crmRole, 'rep');
  }

  // Console FRAME_ROLES 'member' maps cleanly to CRM 'rep'
  const memberToken = signJwt(
    { alg: 'RS256', kid: 'console-k1', typ: 'at+jwt' },
    {
      iss: 'https://console.archwayai.com',
      aud: 'https://api.crm.archwayai.com',
      sub: 'usr_bob',
      org_id: 'org_archway',
      org_role: 'member',
      actor_kind: 'person',
      client_id: 'crm-studio',
      scope: 'profile',
      iat: nowSec - 5,
      exp: nowSec + 3600,
    },
    privateKey,
  );
  const memberVerified = await verifyConsoleJwt(memberToken, {
    issuerUrl: 'https://console.archwayai.com',
    resourceUri: 'https://api.crm.archwayai.com',
    jwks: { keys: [jwk] },
    allowedClientIds: ['crm-studio'],
  });
  assert.equal(memberVerified.ok, true);
  if (memberVerified.ok) {
    assert.equal(memberVerified.orgRole, 'member');
    assert.equal(memberVerified.crmRole, 'rep');
  }

  // Expired token rejected fail-closed
  const expired = signJwt(
    { alg: 'RS256', kid: 'console-k1', typ: 'at+jwt' },
    {
      iss: 'https://console.archwayai.com',
      aud: 'https://api.crm.archwayai.com',
      sub: 'usr_alice',
      org_id: 'org_archway',
      org_role: 'admin',
      actor_kind: 'person',
      iat: nowSec - 7200,
      exp: nowSec - 100,
    },
    privateKey,
  );
  const bad = await verifyConsoleJwt(expired, {
    issuerUrl: 'https://console.archwayai.com',
    resourceUri: 'https://api.crm.archwayai.com',
    jwks: { keys: [jwk] },
  });
  assert.equal(bad.ok, false);
});
