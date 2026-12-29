import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';

export interface ConsoleJwks {
  keys: JsonWebKey[];
}

export interface CrmConsoleAuthConfig {
  issuerUrl: string;
  resourceUri: string;
  jwks?: ConsoleJwks;
  jwksUri?: string;
  allowedClientIds?: readonly string[];
  clockSkewSeconds?: number;
  allowLoopbackHttp?: boolean;
}

export interface VerifiedConsoleActor {
  ok: true;
  actorKind: 'person';
  subject: string;
  email?: string;
  name?: string;
  orgId: string;
  orgRole: string;
  crmRole: 'admin' | 'rep' | 'read_only';
  storeId?: string;
  scopes: string[];
  expiresAtMs: number;
}

export type VerifyConsoleJwtResult =
  | VerifiedConsoleActor
  | { ok: false; status: 401 | 403 | 503; error: string };

interface CachedJwksEntry {
  keys: JsonWebKey[];
  keyObjects: Map<string, KeyObject>;
  fetchedAtMs: number;
}

const jwksCache = new Map<string, CachedJwksEntry>();
const inlineKeyCache = new WeakMap<JsonWebKey, KeyObject>();

const ROLE_MAP: Record<string, 'admin' | 'rep' | 'read_only'> = {
  owner: 'admin',
  admin: 'admin',
  editor: 'rep',
  member: 'rep',
  viewer: 'read_only',
};

function decodeBase64Url(part: string): Buffer {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new Error('Invalid base64url');
  const buf = Buffer.from(part, 'base64url');
  if (buf.toString('base64url') !== part) throw new Error('Non-canonical base64url');
  return buf;
}

function decodeJsonObject(part: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(decodeBase64Url(part).toString('utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JWT segment is not a JSON object');
  }
  return parsed as Record<string, unknown>;
}

async function resolveJwks(
  cfg: CrmConsoleAuthConfig,
  kid: string,
  fetchImpl: typeof fetch,
  nowMs: number,
): Promise<{ keys: JsonWebKey[]; keyObjects?: Map<string, KeyObject> }> {
  if (cfg.jwks) return { keys: cfg.jwks.keys };
  if (!cfg.jwksUri) throw new Error('No JWKS source configured');
  const cached = jwksCache.get(cfg.jwksUri);
  if (cached && nowMs - cached.fetchedAtMs < 300_000 && cached.keys.some((k) => k.kid === kid)) {
    return cached;
  }
  const res = await fetchImpl(cfg.jwksUri, { headers: { accept: 'application/json' }, redirect: 'error' });
  if (!res.ok) throw new Error(`JWKS_HTTP_${res.status}`);
  const body = (await res.json()) as { keys?: JsonWebKey[] };
  if (!Array.isArray(body.keys)) throw new Error('Invalid JWKS document');
  const entry: CachedJwksEntry = { keys: body.keys, keyObjects: new Map(), fetchedAtMs: nowMs };
  jwksCache.set(cfg.jwksUri, entry);
  return entry;
}

function selectVerificationKey(
  keys: JsonWebKey[],
  kid: string,
  alg: string,
  keyObjects?: Map<string, KeyObject>,
): KeyObject {
  const cacheKey = `${alg}:${kid}`;
  const cachedObj = keyObjects?.get(cacheKey);
  if (cachedObj) return cachedObj;

  const matches = keys.filter((k) => k.kid === kid);
  if (matches.length !== 1) throw new Error('Unknown or ambiguous kid');
  const key = matches[0]!;
  if (key.d !== undefined) throw new Error('Private key material forbidden in JWKS');
  if (alg === 'RS256' && key.kty !== 'RSA') throw new Error('Key type mismatch');
  if (alg === 'ES256' && (key.kty !== 'EC' || key.crv !== 'P-256')) throw new Error('EC key mismatch');
  const inlineHit = inlineKeyCache.get(key);
  if (inlineHit) {
    keyObjects?.set(cacheKey, inlineHit);
    return inlineHit;
  }
  const imported = createPublicKey({ key, format: 'jwk' });
  inlineKeyCache.set(key, imported);
  keyObjects?.set(cacheKey, imported);
  return imported;
}

/**
 * Verifies an Archway Console OAuth 2.1 JWT (`at+jwt`, RS256/ES256) and maps Console roles
 * (`owner`/`admin` -> `admin`, `member`/`editor` -> `rep`, `viewer` -> `read_only`) cleanly per console-app.manifest.json.
 */
export async function verifyConsoleJwt(
  token: string,
  cfg: CrmConsoleAuthConfig,
  opts: { fetch?: typeof fetch; nowMs?: () => number } = {},
): Promise<VerifyConsoleJwtResult> {
  const nowMs = (opts.nowMs ?? Date.now)();
  const nowSec = Math.floor(nowMs / 1000);
  const skew = cfg.clockSkewSeconds ?? 30;
  try {
    if (!token || token.length > 8192) return { ok: false, status: 401, error: 'invalid_token' };
    const parts = token.split('.');
    if (parts.length !== 3) return { ok: false, status: 401, error: 'invalid_token' };

    const header = decodeJsonObject(parts[0]!);
    const payload = decodeJsonObject(parts[1]!);
    const sig = decodeBase64Url(parts[2]!);

    const alg = String(header.alg ?? '');
    const kid = typeof header.kid === 'string' ? header.kid : '';
    const typ = typeof header.typ === 'string' ? header.typ : '';
    if (!['RS256', 'ES256'].includes(alg) || !kid || !/^(?:application\/)?at\+jwt$/i.test(typ)) {
      return { ok: false, status: 401, error: 'invalid_header' };
    }

    const aud = payload.aud;
    const audOk = aud === cfg.resourceUri || (Array.isArray(aud) && aud.includes(cfg.resourceUri));
    const exp = Number(payload.exp);
    const iat = Number(payload.iat);
    if (
      payload.iss !== cfg.issuerUrl ||
      !audOk ||
      typeof payload.sub !== 'string' ||
      typeof payload.org_id !== 'string' ||
      typeof payload.org_role !== 'string' ||
      !Number.isSafeInteger(exp) ||
      nowSec >= exp + skew ||
      !Number.isSafeInteger(iat) ||
      iat > nowSec + skew
    ) {
      return { ok: false, status: 401, error: 'invalid_claims' };
    }

    if (cfg.allowedClientIds?.length) {
      const clientId = String(payload.client_id ?? payload.azp ?? '');
      if (!cfg.allowedClientIds.includes(clientId)) {
        return { ok: false, status: 401, error: 'invalid_client' };
      }
    }

    let resolvedJwks: { keys: JsonWebKey[]; keyObjects?: Map<string, KeyObject> };
    try {
      resolvedJwks = await resolveJwks(cfg, kid, opts.fetch ?? fetch, nowMs);
    } catch {
      return { ok: false, status: 503, error: 'jwks_unavailable' };
    }
    const pubKey = selectVerificationKey(resolvedJwks.keys, kid, alg, resolvedJwks.keyObjects);
    const valid = verify(
      'sha256',
      Buffer.from(`${parts[0]}.${parts[1]}`),
      alg === 'ES256' ? { key: pubKey, dsaEncoding: 'ieee-p1363' } : pubKey,
      sig,
    );
    if (!valid) return { ok: false, status: 401, error: 'invalid_signature' };

    if (payload.actor_kind !== 'person') return { ok: false, status: 403, error: 'forbidden' };
    const crmRole = ROLE_MAP[payload.org_role];
    if (!crmRole) return { ok: false, status: 403, error: 'forbidden' };

    const scopes = typeof payload.scope === 'string' ? payload.scope.split(/\s+/).filter(Boolean) : [];
    return {
      ok: true,
      actorKind: 'person',
      subject: payload.sub,
      ...(typeof payload.email === 'string' && payload.email.trim() ? {email: payload.email.trim()} : {}),
      ...(typeof payload.name === 'string' && payload.name.trim() && payload.name.trim() !== payload.sub
        ? { name: payload.name.trim() } : {}),
      orgId: payload.org_id,
      orgRole: payload.org_role,
      crmRole,
      storeId: typeof payload.store_id === 'string' ? payload.store_id : undefined,
      scopes,
      expiresAtMs: exp * 1000,
    };
  } catch {
    return { ok: false, status: 401, error: 'invalid_token' };
  }
}
