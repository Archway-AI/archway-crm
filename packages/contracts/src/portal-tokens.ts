import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const ORG_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface MintedPortalToken {
  rawToken: string;
  tokenSha256: string;
}

/**
 * Mints a cryptographically signed public portal token:
 *   pt1.<orgId>.<randomHex24>.<hmac16>
 * Only `tokenSha256` is persisted in Postgres `crm_portal_tokens` (never the raw token).
 * The HMAC signature proves `orgId` before touching Postgres, preserving fail-closed FORCE RLS.
 */
export function mintSignedPortalToken(orgId: string, signingSecret: string): MintedPortalToken {
  if (!ORG_ID_RE.test(orgId)) {
    throw new Error(`Invalid orgId '${orgId}'`);
  }
  const nonce = randomBytes(12).toString('hex');
  const payload = `pt1.${orgId}.${nonce}`;
  const sig = createHmac('sha256', signingSecret).update(payload).digest('hex').slice(0, 16);
  const rawToken = `${payload}.${sig}`;
  const tokenSha256 = createHash('sha256').update(rawToken).digest('hex');
  return { rawToken, tokenSha256 };
}

export function verifySignedPortalToken(
  rawToken: string,
  signingSecret: string,
): { ok: true; orgId: string; tokenSha256: string } | { ok: false } {
  const match = /^pt1\.([A-Za-z0-9_-]{1,128})\.([0-9a-f]{24})\.([0-9a-f]{16})$/.exec(rawToken.trim());
  if (!match) return { ok: false };
  const [, orgId, nonce, providedSig] = match;
  if (!orgId || !nonce || !providedSig) return { ok: false };
  const expectedSig = createHmac('sha256', signingSecret)
    .update(`pt1.${orgId}.${nonce}`)
    .digest('hex')
    .slice(0, 16);
  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false };
  const tokenSha256 = createHash('sha256').update(rawToken.trim()).digest('hex');
  return { ok: true, orgId, tokenSha256 };
}
