import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import type { FrameConsole, FrameLinks } from '@archwayai/ui/frame';
import { verifyConsoleJwt, type VerifiedConsoleActor } from '@archwayai/crm-contracts/server';

export const CONSOLE_FRAME_SCHEMA = 'archway.console-frame.v1' as const;

export interface ConsoleSignInConfig {
  readonly consoleUrl: string;
  readonly clientId: string;
  readonly resourceUri: string;
  readonly redirectUri: string;
  readonly jwksUri: string;
  readonly cookieKeys: readonly string[];
  readonly allowLoopbackHttp: boolean;
}

export interface ConsoleSession {
  readonly accessToken: string;
  readonly actor: VerifiedConsoleActor;
}

export function crmAccountName(actor: Pick<VerifiedConsoleActor, 'subject' | 'name'>): string {
  const name = actor.name?.replace(/[\p{Cf}\p{Cc}]/gu, '').trim();
  if (!name || name.toLowerCase() === actor.subject.trim().toLowerCase()
    || /^(?:console:|(?:usr|user|actor|acct|sub|org)[_:])\S+$/i.test(name)
    || /^\d+$|^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(name)
    || /^(?=.*[\d_])[a-z\d_-]{24,}$/i.test(name)) return 'Your account';
  return name;
}

function shortHash(val: string | Buffer): string {
  return createHash('sha256').update(val).digest('base64url').slice(0, 10);
}

function deriveKey(encoded: string): { id: string; key: Buffer } {
  const secret = Buffer.from(encoded, 'base64');
  if (secret.length < 32) {
    throw new Error('ARCHWAY_CONSOLE_COOKIE_KEYS entries must decode to >= 32 bytes');
  }
  const key = Buffer.from(hkdfSync('sha256', secret, '', 'archway.crm-console-session.v1', 32));
  return { id: shortHash(key), key };
}

function seal(key: { id: string; key: Buffer }, aad: string, data: object): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key.key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const enc = Buffer.concat([iv, cipher.update(JSON.stringify(data), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return `${key.id}.${enc.toString('base64url')}`;
}

function open<T>(keys: Array<{ id: string; key: Buffer }>, aad: string, raw: string): T | null {
  const [id, enc] = raw.split('.');
  const match = keys.find((k) => k.id === id);
  if (!match || !enc) return null;
  const buf = Buffer.from(enc, 'base64url');
  if (buf.length < 28) return null;
  try {
    const dec = createDecipheriv('aes-256-gcm', match.key, buf.subarray(0, 12), { authTagLength: 16 });
    dec.setAAD(Buffer.from(aad, 'utf8'));
    dec.setAuthTag(buf.subarray(-16));
    const plain = Buffer.concat([dec.update(buf.subarray(12, -16)), dec.final()]);
    return JSON.parse(plain.toString('utf8')) as T;
  } catch {
    return null;
  }
}

export function readConsoleConfig(env: NodeJS.ProcessEnv = process.env): ConsoleSignInConfig | null {
  const consoleUrl = env.ARCHWAY_CONSOLE_URL?.trim();
  if (!consoleUrl) return null;
  const origin = new URL(consoleUrl).origin;
  const clientId = env.ARCHWAY_CONSOLE_CLIENT_ID?.trim() ?? '';
  const resourceUri = env.ARCHWAY_CONSOLE_RESOURCE_URI?.trim() || env.CRM_API_URL?.trim() || '';
  const redirectUri = env.ARCHWAY_CONSOLE_REDIRECT_URI?.trim() ?? '';
  const jwksUri = env.ARCHWAY_CONSOLE_JWKS_URL?.trim() || `${origin}/api/auth/jwks`;
  const cookieKeys = (env.ARCHWAY_CONSOLE_COOKIE_KEYS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!clientId || !resourceUri || !redirectUri || cookieKeys.length === 0) {
    throw new Error('Incomplete Archway Console PKCE configuration');
  }
  cookieKeys.forEach(deriveKey);
  return {
    consoleUrl: origin,
    clientId,
    resourceUri,
    redirectUri,
    jwksUri,
    cookieKeys,
    allowLoopbackHttp: env.ARCHWAY_CONSOLE_ALLOW_LOOPBACK_HTTP === '1',
  };
}

export function getCookieNames(cfg: ConsoleSignInConfig) {
  const secure = new URL(cfg.redirectUri).protocol === 'https:';
  const prefix = `${secure ? '__Host-' : ''}archway-crm`;
  const ch = shortHash(cfg.clientId);
  return {
    sessionCookie: `${prefix}-session-${ch}`,
    pendingPrefix: `${prefix}-signin-${ch}.`,
    attrs: `; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`,
  };
}

export function crmReturnPath(path: string | null): string {
  if (!path || path.length > 1536 || !path.startsWith('/') || /[\\\u0000-\u001f\u007f]/.test(path)) return '/today';
  try {
    const url = new URL(path, 'https://crm.invalid');
    if (url.origin !== 'https://crm.invalid' || url.pathname.startsWith('//') || /%2f|%5c/i.test(url.pathname)
      || url.pathname === '/api' || url.pathname.startsWith('/api/')) return '/today';
    for (const key of ['auth', 'code', 'state', '_rsc']) url.searchParams.delete(key);
    return url.pathname + url.search;
  } catch {
    return '/today';
  }
}

function organizationMismatch(): Response {
  return new Response('Choose the requested organization in Console and open CRM again.', {
    status: 403,
    headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

// The link selects a destination, never a tenant. Recheck the verified session on the way back.
export function consolePageGate(page: URL, sessionOrgId?: string): Response | undefined {
  const orgs = page.searchParams.getAll('org_id');
  if (!orgs.length) return;
  const [org] = orgs;
  if (orgs.length !== 1 || !org?.trim() || org.length > 128) {
    return new Response('Open a new organization link from Console.', { status: 400 });
  }
  if (org === sessionOrgId) return;
  if (page.searchParams.get('crm_reauth') === '1') return organizationMismatch();

  const back = new URL(page);
  back.searchParams.set('crm_reauth', '1');
  const returnTo = crmReturnPath(back.pathname + back.search);
  const signIn = new URL('/api/auth/sign-in', page);
  signIn.search = new URLSearchParams({ org_id: org, returnTo }).toString();
  return new Response(null, { status: 302, headers: { Location: signIn.href, 'Cache-Control': 'no-store' } });
}

export function startConsolePkceSignIn(request: Request, cfg: ConsoleSignInConfig): Response {
  const names = getCookieNames(cfg);
  const key = deriveKey(cfg.cookieKeys[0]!);
  const query = new URL(request.url).searchParams;
  const returnTo = crmReturnPath(query.get('returnTo'));
  const expectedOrgId = query.get('org_id') || undefined;

  const state = randomBytes(32).toString('base64url');
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const pendingName = `${names.pendingPrefix}${shortHash(state)}`;
  const pendingVal = seal(key, pendingName, { codeVerifier, returnTo, expectedOrgId, expiresAtMs: Date.now() + 600_000 });

  const authorize = new URL(`${cfg.consoleUrl}/api/auth/oauth2/authorize`);
  authorize.searchParams.set('response_type', 'code');
  authorize.searchParams.set('client_id', cfg.clientId);
  authorize.searchParams.set('redirect_uri', cfg.redirectUri);
  authorize.searchParams.set('scope', 'profile');
  authorize.searchParams.set('resource', cfg.resourceUri);
  authorize.searchParams.set('state', state);
  authorize.searchParams.set('code_challenge', codeChallenge);
  authorize.searchParams.set('code_challenge_method', 'S256');

  const headers = new Headers({
    Location: authorize.toString(),
    'Cache-Control': 'no-store',
    'Set-Cookie': `${pendingName}=${pendingVal}${names.attrs}; Max-Age=600`,
  });
  return new Response(null, { status: 302, headers });
}

export async function completeConsolePkceCallback(request: Request, cfg: ConsoleSignInConfig): Promise<Response> {
  const names = getCookieNames(cfg);
  const keys = cfg.cookieKeys.map(deriveKey);
  const query = new URL(request.url).searchParams;
  const state = query.get('state');
  const code = query.get('code');
  if (!state || !code) return new Response(null, { status: 302, headers: { Location: '/today?auth=invalid' } });

  const cookieHeader = request.headers.get('cookie') ?? '';
  const cookies = new Map(
    cookieHeader
      .split(';')
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => {
        const i = p.indexOf('=');
        return i > 0 ? [p.slice(0, i), p.slice(i + 1)] : ['', ''];
      }),
  );

  const pendingName = `${names.pendingPrefix}${shortHash(state)}`;
  const rawPending = cookies.get(pendingName);
  const pending = rawPending ? open<{ codeVerifier: string; returnTo: string; expectedOrgId?: string; expiresAtMs: number }>(keys, pendingName, rawPending) : null;
  if (!pending || pending.expiresAtMs <= Date.now()) {
    return new Response(null, { status: 302, headers: { Location: '/today?auth=expired' } });
  }

  const tokRes = await fetch(`${cfg.consoleUrl}/api/auth/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: pending.codeVerifier,
      redirect_uri: cfg.redirectUri,
      client_id: cfg.clientId,
      resource: cfg.resourceUri,
    }).toString(),
  });
  if (!tokRes.ok) return new Response(null, { status: 302, headers: { Location: '/today?auth=token_failed' } });
  const tokJson = (await tokRes.json()) as { access_token?: string };
  if (!tokJson.access_token) return new Response(null, { status: 302, headers: { Location: '/today?auth=token_failed' } });

  const verified = await verifyConsoleJwt(tokJson.access_token, {
    issuerUrl: cfg.consoleUrl,
    resourceUri: cfg.resourceUri,
    jwksUri: cfg.jwksUri,
    allowedClientIds: [cfg.clientId],
    allowLoopbackHttp: cfg.allowLoopbackHttp,
  });
  if (!verified.ok) return new Response(null, { status: 302, headers: { Location: '/today?auth=refused' } });

  if (pending.expectedOrgId && pending.expectedOrgId !== verified.orgId) {
    return organizationMismatch();
  }
  const sealed = seal(keys[0]!, names.sessionCookie, { accessToken: tokJson.access_token });
  const ttlSec = Math.max(60, Math.floor((verified.expiresAtMs - Date.now()) / 1000));
  const headers = new Headers({ Location: crmReturnPath(pending.returnTo), 'Cache-Control': 'no-store' });
  headers.append('Set-Cookie', `${pendingName}=${names.attrs}; Max-Age=0`);
  headers.append('Set-Cookie', `${names.sessionCookie}=${sealed}${names.attrs}; Max-Age=${ttlSec}`);
  return new Response(null, { status: 302, headers });
}

export function buildConsoleSignOut(cfg: ConsoleSignInConfig | null): Response {
  const headers = new Headers({ Location: '/today', 'Cache-Control': 'no-store' });
  if (cfg) {
    const names = getCookieNames(cfg);
    headers.append('Set-Cookie', `${names.sessionCookie}=${names.attrs}; Max-Age=0`);
  }
  return new Response(null, { status: 303, headers });
}

export async function readConsoleSessionFromCookie(
  cookieVal: string | undefined,
  cfg: ConsoleSignInConfig,
): Promise<ConsoleSession | null> {
  if (!cookieVal) return null;
  const names = getCookieNames(cfg);
  const keys = cfg.cookieKeys.map(deriveKey);
  const payload = open<{ accessToken: string }>(keys, names.sessionCookie, cookieVal);
  if (!payload?.accessToken) return null;
  const verified = await verifyConsoleJwt(payload.accessToken, {
    issuerUrl: cfg.consoleUrl,
    resourceUri: cfg.resourceUri,
    jwksUri: cfg.jwksUri,
    allowedClientIds: [cfg.clientId],
    allowLoopbackHttp: cfg.allowLoopbackHttp,
  });
  return verified.ok ? { accessToken: payload.accessToken, actor: verified } : null;
}

function resolveConsoleLink(
  raw: unknown,
  consoleOrigin: string,
  allowLoopbackHttp: boolean,
  nullable: false,
): string | undefined;
function resolveConsoleLink(
  raw: unknown,
  consoleOrigin: string,
  allowLoopbackHttp: boolean,
  nullable: true,
): string | null | undefined;
function resolveConsoleLink(
  raw: unknown,
  consoleOrigin: string,
  allowLoopbackHttp: boolean,
  nullable: boolean,
): string | null | undefined {
  if (raw === null) {
    return nullable ? null : undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  let resolved: URL;
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.includes('\\')) return undefined;
    try {
      resolved = new URL(trimmed, consoleOrigin);
    } catch {
      return undefined;
    }
  } else {
    try {
      resolved = new URL(trimmed);
    } catch {
      return undefined;
    }
    if (resolved.protocol !== 'https:' && !(allowLoopbackHttp && resolved.protocol === 'http:')) {
      return undefined;
    }
  }

  if (resolved.origin !== consoleOrigin) return undefined;
  return resolved.toString();
}

export function normalizeConsoleFrame(
  body: unknown,
  consoleUrl: string,
  opts: { expectedOrgId?: string; allowLoopbackHttp?: boolean } = {},
): FrameConsole | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  let consoleOrigin: string;
  try {
    consoleOrigin = new URL(consoleUrl.replace(/\/+$/, '')).origin;
  } catch {
    return null;
  }

  const allowLoopbackHttp = Boolean(opts.allowLoopbackHttp);
  const raw = body as Partial<FrameConsole> & { schema?: unknown };
  if (raw.schema !== CONSOLE_FRAME_SCHEMA || !raw.org || !raw.links) return null;
  if (
    typeof raw.org.id !== 'string' ||
    !raw.org.id ||
    typeof raw.org.name !== 'string' ||
    typeof raw.org.role !== 'string'
  ) {
    return null;
  }
  if (opts.expectedOrgId && raw.org.id !== opts.expectedOrgId) {
    return null;
  }

  const rawLinks = raw.links as unknown as Record<string, unknown>;
  const home = resolveConsoleLink(rawLinks.home, consoleOrigin, allowLoopbackHttp, false);
  const stores = resolveConsoleLink(rawLinks.stores, consoleOrigin, allowLoopbackHttp, false);
  const people = resolveConsoleLink(rawLinks.people, consoleOrigin, allowLoopbackHttp, true);
  const attention = resolveConsoleLink(rawLinks.attention, consoleOrigin, allowLoopbackHttp, false);
  const orgSettings = resolveConsoleLink(rawLinks.orgSettings, consoleOrigin, allowLoopbackHttp, true);
  const mySettings = resolveConsoleLink(rawLinks.mySettings, consoleOrigin, allowLoopbackHttp, false);

  if (
    home === undefined ||
    stores === undefined ||
    people === undefined ||
    attention === undefined ||
    orgSettings === undefined ||
    mySettings === undefined
  ) {
    return null;
  }

  const links: FrameLinks = {
    home,
    stores,
    people,
    attention,
    orgSettings,
    mySettings,
  };

  return {
    org: raw.org,
    otherOrgs: Array.isArray(raw.otherOrgs) ? raw.otherOrgs : [],
    apps: Array.isArray(raw.apps) ? raw.apps : [],
    stores: Array.isArray(raw.stores) ? raw.stores : [],
    attention: raw.attention ?? { total: 0, byApp: {}, incomplete: [] },
    links,
  };
}

const CONSOLE_FRAME_CACHE_TTL_MS = 30_000;
const CONSOLE_FRAME_CACHE_MAX_ENTRIES = 500;
const consoleFrameCache = new Map<string, { value: FrameConsole | null; expiresAt: number }>();

export async function fetchConsoleFrame(
  cfg: ConsoleSignInConfig,
  accessToken: string,
  expectedOrgId?: string,
  opts: { fetch?: typeof fetch } = {},
): Promise<FrameConsole | null> {
  try {
    const origin = new URL(cfg.consoleUrl.replace(/\/+$/, '')).origin;
    const useCache = !opts.fetch;
    const cacheKey = useCache
      ? createHash('sha256')
          .update(`${origin}|${expectedOrgId ?? ''}|${accessToken}`)
          .digest('hex')
      : '';
    if (useCache) {
      const hit = consoleFrameCache.get(cacheKey);
      if (hit && hit.expiresAt > Date.now()) {
        return hit.value;
      }
      if (hit) consoleFrameCache.delete(cacheKey);
    }

    const fetchFn = opts.fetch ?? fetch;
    const res = await fetchFn(`${origin}/api/apps/v1/frame`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${accessToken}` },
      cache: 'no-store',
    });
    if (!res.ok) return null;
    const body: unknown = await res.json();
    const normalized = normalizeConsoleFrame(body, origin, {
      expectedOrgId,
      allowLoopbackHttp: cfg.allowLoopbackHttp,
    });
    if (useCache && normalized) {
      if (consoleFrameCache.size >= CONSOLE_FRAME_CACHE_MAX_ENTRIES) {
        const oldest = consoleFrameCache.keys().next().value;
        if (oldest !== undefined) consoleFrameCache.delete(oldest);
      }
      consoleFrameCache.set(cacheKey, {
        value: normalized,
        expiresAt: Date.now() + CONSOLE_FRAME_CACHE_TTL_MS,
      });
    }
    return normalized;
  } catch {
    return null;
  }
}
