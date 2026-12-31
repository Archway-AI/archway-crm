import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';

export type StandaloneUserRole = 'admin' | 'manager' | 'rep' | 'read_only';

export interface StandaloneSessionUser {
  readonly id: string;
  readonly orgId: string;
  readonly email: string;
  readonly name: string;
  readonly role: StandaloneUserRole;
}

export interface StandaloneSession {
  readonly token: string;
  readonly user: StandaloneSessionUser;
  readonly expiresAtMs: number;
}

const STANDALONE_COOKIE_BASE = 'archway-crm-standalone-session';
const DEV_DEFAULT_TOKEN = 'dev_crm_token';
const HKDF_INFO = 'archway.crm-standalone-session.v1';
const VALID_ROLES = new Set<StandaloneUserRole>(['admin', 'manager', 'rep', 'read_only']);

function shortHash(val: string | Buffer): string {
  return createHash('sha256').update(val).digest('base64url').slice(0, 10);
}

function resolveRawSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const sessionSecret = env.ARCHWAY_CRM_SESSION_SECRET?.trim();
  if (sessionSecret) return sessionSecret;

  const consoleKeys = (env.ARCHWAY_CONSOLE_COOKIE_KEYS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (consoleKeys[0]) return consoleKeys[0];

  const crmToken = env.ARCHWAY_CRM_TOKEN?.trim();
  if (crmToken) return crmToken;

  return null;
}

export function deriveStandaloneSessionKey(
  env: NodeJS.ProcessEnv = process.env,
): { id: string; key: Buffer } | null {
  const isProd = env.NODE_ENV === 'production';
  const raw = resolveRawSecret(env);

  if (!raw || raw === DEV_DEFAULT_TOKEN) {
    if (isProd) return null;
    if (!raw) return null;
    // Non-production dev fallback only when explicitly running outside NODE_ENV=production.
    const devKey = Buffer.from(hkdfSync('sha256', Buffer.from(`dev-local:${raw}`, 'utf8'), '', HKDF_INFO, 32));
    return { id: shortHash(devKey), key: devKey };
  }

  if (isProd && Buffer.byteLength(raw, 'utf8') < 16) {
    return null;
  }

  const key = Buffer.from(hkdfSync('sha256', Buffer.from(raw, 'utf8'), '', HKDF_INFO, 32));
  return { id: shortHash(key), key };
}

export function isSecureStandaloneRequest(
  opts: { url?: string; forwardedProto?: string | null; env?: NodeJS.ProcessEnv } = {},
): boolean {
  const env = opts.env ?? process.env;
  const proto = opts.forwardedProto?.split(',')[0]?.trim().toLowerCase();
  if (proto === 'https') return true;
  if (proto === 'http') return false;
  if (opts.url) {
    try {
      return new URL(opts.url).protocol === 'https:';
    } catch {
      // fall through
    }
  }
  const appUrl = env.CRM_APP_URL?.trim();
  if (appUrl) {
    try {
      return new URL(appUrl).protocol === 'https:';
    } catch {
      // fall through
    }
  }
  return false;
}

export function getStandaloneSessionCookieName(secure: boolean): string {
  return secure ? `__Host-${STANDALONE_COOKIE_BASE}` : STANDALONE_COOKIE_BASE;
}

function sealPayload(key: { id: string; key: Buffer }, aad: string, data: StandaloneSession): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key.key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const enc = Buffer.concat([iv, cipher.update(JSON.stringify(data), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return `${key.id}.${enc.toString('base64url')}`;
}

function openPayload(
  key: { id: string; key: Buffer },
  aad: string,
  raw: string,
): StandaloneSession | null {
  const dotIdx = raw.indexOf('.');
  if (dotIdx <= 0) return null;
  const id = raw.slice(0, dotIdx);
  const enc = raw.slice(dotIdx + 1);
  if (id !== key.id || !enc) return null;
  const buf = Buffer.from(enc, 'base64url');
  if (buf.length < 28) return null;
  try {
    const dec = createDecipheriv('aes-256-gcm', key.key, buf.subarray(0, 12), { authTagLength: 16 });
    dec.setAAD(Buffer.from(aad, 'utf8'));
    dec.setAuthTag(buf.subarray(-16));
    const plain = Buffer.concat([dec.update(buf.subarray(12, -16)), dec.final()]);
    const parsed = JSON.parse(plain.toString('utf8')) as Partial<StandaloneSession>;
    if (
      typeof parsed.token !== 'string' ||
      !parsed.token.startsWith('acrm_usr.') ||
      typeof parsed.expiresAtMs !== 'number' ||
      !Number.isFinite(parsed.expiresAtMs) ||
      !parsed.user ||
      typeof parsed.user.id !== 'string' ||
      typeof parsed.user.orgId !== 'string' ||
      typeof parsed.user.email !== 'string' ||
      typeof parsed.user.name !== 'string' ||
      typeof parsed.user.role !== 'string' ||
      !VALID_ROLES.has(parsed.user.role as StandaloneUserRole)
    ) {
      return null;
    }
    return parsed as StandaloneSession;
  } catch {
    return null;
  }
}

export function sealStandaloneSessionCookie(
  session: StandaloneSession,
  opts: { secure: boolean; env?: NodeJS.ProcessEnv; nowMs?: number },
): { name: string; value: string; setCookieHeader: string } {
  const key = deriveStandaloneSessionKey(opts.env);
  if (!key) {
    throw new Error(
      'Standalone session secret is not configured. Set ARCHWAY_CRM_SESSION_SECRET (or ARCHWAY_CRM_TOKEN >= 16 bytes) in production.',
    );
  }
  const name = getStandaloneSessionCookieName(opts.secure);
  const value = sealPayload(key, name, session);
  const nowMs = opts.nowMs ?? Date.now();
  const maxAge = Math.max(60, Math.min(86_400, Math.floor((session.expiresAtMs - nowMs) / 1000)));
  const attrs = `; Path=/; HttpOnly; SameSite=Lax${opts.secure ? '; Secure' : ''}; Max-Age=${maxAge}`;
  return {
    name,
    value,
    setCookieHeader: `${name}=${value}${attrs}`,
  };
}

export function openStandaloneSessionCookie(
  rawCookieVal: string | undefined,
  opts: { cookieName: string; env?: NodeJS.ProcessEnv; nowMs?: number },
): StandaloneSession | null {
  if (!rawCookieVal) return null;
  const key = deriveStandaloneSessionKey(opts.env);
  if (!key) return null;
  const parsed = openPayload(key, opts.cookieName, rawCookieVal);
  if (!parsed) return null;
  const nowMs = opts.nowMs ?? Date.now();
  if (parsed.expiresAtMs <= nowMs) return null;
  return parsed;
}

export function readStandaloneSessionFromCookies(
  getCookie: (name: string) => string | undefined,
  opts: { secure: boolean; env?: NodeJS.ProcessEnv; nowMs?: number },
): StandaloneSession | null {
  const secureName = getStandaloneSessionCookieName(true);
  if (opts.secure) {
    return openStandaloneSessionCookie(getCookie(secureName), {
      cookieName: secureName,
      env: opts.env,
      nowMs: opts.nowMs,
    });
  }
  const plainName = getStandaloneSessionCookieName(false);
  return (
    openStandaloneSessionCookie(getCookie(plainName), {
      cookieName: plainName,
      env: opts.env,
      nowMs: opts.nowMs,
    }) ??
    openStandaloneSessionCookie(getCookie(secureName), {
      cookieName: secureName,
      env: opts.env,
      nowMs: opts.nowMs,
    })
  );
}

export function buildClearStandaloneSessionCookies(): string[] {
  const secureName = getStandaloneSessionCookieName(true);
  const plainName = getStandaloneSessionCookieName(false);
  return [
    `${plainName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
    `${secureName}=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0`,
  ];
}
