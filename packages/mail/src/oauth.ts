import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { MailPolicyError } from './index.js';

export type OAuthProviderSlug = 'google' | 'microsoft';
export type OAuthScopePreset = 'mail_and_calendar' | 'mail_only' | 'calendar_only';
export type MailboxOAuthOperation = 'send' | 'sync';

export const MICROSOFT_MAIL_SEND_SCOPES = ['Mail.ReadWrite', 'Mail.Send'] as const;
export const GOOGLE_MAIL_SEND_SCOPES = ['https://www.googleapis.com/auth/gmail.send'] as const;

export interface GrantedMailboxScopeValidation {
  ok: boolean;
  provider: OAuthProviderSlug;
  operation: MailboxOAuthOperation;
  grantedScopes: string[];
  missingScopes: string[];
  reconsentRequired: boolean;
  code?: 'MAILBOX_INSUFFICIENT_SCOPE';
  message?: string;
}

export interface SealedEnvelope {
  keyVersion: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

export interface SealedOAuthTokenBundle {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: string;
  scope: string;
  tokenType: string;
}

export interface OAuthProviderConfig {
  provider: OAuthProviderSlug;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  tenantId?: string;
  authorizeEndpoint?: string;
  tokenEndpoint?: string;
  userinfoEndpoint?: string;
  revokeEndpoint?: string;
}

export interface OAuthTokenExchangeResult {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: string;
  scope: string;
  tokenType: string;
}

const DEFAULT_ENDPOINTS = {
  google: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    userinfo: 'https://openidconnect.googleapis.com/v1/userinfo',
    revoke: 'https://oauth2.googleapis.com/revoke',
  },
  microsoft: {
    authorize: (tenant: string) =>
      `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`,
    token: (tenant: string) =>
      `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
    userinfo: 'https://graph.microsoft.com/v1.0/me',
  },
} as const;

export function deriveVaultKey(masterSecret: string, keyVersion = 'v1'): Buffer {
  const secret = masterSecret.trim();
  if (secret.length < 16) {
    throw new MailPolicyError(
      'VAULT_MASTER_KEY_WEAK',
      'CRM_VAULT_MASTER_KEY must be at least 16 characters to seal OAuth credentials',
    );
  }
  const derived = hkdfSync(
    'sha256',
    Buffer.from(secret, 'utf8'),
    Buffer.from(`archway-crm-oauth-vault:${keyVersion}`, 'utf8'),
    Buffer.from('aes-256-gcm-v1', 'utf8'),
    32,
  );
  return Buffer.from(derived);
}

export function sealJsonEnvelope<T>(
  payload: T,
  aad: string,
  masterSecret: string,
  keyVersion = 'v1',
): SealedEnvelope {
  const key = deriveVaultKey(masterSecret, keyVersion);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    keyVersion,
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ciphertext: encrypted.toString('base64url'),
  };
}

export function unsealJsonEnvelope<T>(
  envelope: SealedEnvelope,
  aad: string,
  masterSecret: string,
): T {
  const key = deriveVaultKey(masterSecret, envelope.keyVersion || 'v1');
  const iv = Buffer.from(envelope.iv, 'base64url');
  const tag = Buffer.from(envelope.tag, 'base64url');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(decrypted.toString('utf8')) as T;
}

export function generatePkcePair(): {
  verifier: string;
  challenge: string;
  method: 'S256';
} {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge, method: 'S256' };
}

export function mintSignedOAuthState(
  orgId: string,
  signingSecret: string,
): { rawState: string; stateSha256: string } {
  const nonce = randomBytes(18).toString('hex');
  const payload = `st1.${orgId}.${nonce}`;
  const sig = createHmac('sha256', signingSecret).update(payload).digest('hex').slice(0, 16);
  const rawState = `${payload}.${sig}`;
  const stateSha256 = createHash('sha256').update(rawState).digest('hex');
  return { rawState, stateSha256 };
}

export function verifySignedOAuthState(
  rawState: string,
  signingSecret: string,
): { ok: true; orgId: string; stateSha256: string } | { ok: false } {
  const match = /^st1\.([A-Za-z0-9_-]{1,128})\.([0-9a-f]{36})\.([0-9a-f]{16})$/.exec(rawState.trim());
  if (!match) return { ok: false };
  const [, orgId, nonce, providedHex] = match;
  if (!orgId || !nonce || !providedHex) return { ok: false };
  const expectedHex = createHmac('sha256', signingSecret)
    .update(`st1.${orgId}.${nonce}`)
    .digest('hex')
    .slice(0, 16);
  const a = Buffer.from(providedHex.toLowerCase(), 'utf8');
  const b = Buffer.from(expectedHex, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false };
  const stateSha256 = createHash('sha256').update(rawState.trim()).digest('hex');
  return { ok: true, orgId, stateSha256 };
}

export function resolveProviderScopes(
  provider: OAuthProviderSlug,
  preset: OAuthScopePreset = 'mail_and_calendar',
): string[] {
  if (provider === 'google') {
    const base = ['openid', 'email', 'profile'];
    const mail = [
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.send',
    ];
    const cal = [
      'https://www.googleapis.com/auth/calendar.readonly',
      'https://www.googleapis.com/auth/calendar.events',
    ];
    if (preset === 'mail_only') return [...base, ...mail];
    if (preset === 'calendar_only') return [...base, ...cal];
    return [...base, ...mail, ...cal];
  }
  const base = ['openid', 'email', 'profile', 'offline_access', 'User.Read'];
  const mail = [...MICROSOFT_MAIL_SEND_SCOPES];
  const cal = ['Calendars.ReadWrite'];
  if (preset === 'mail_only') return [...base, ...mail];
  if (preset === 'calendar_only') return [...base, ...cal];
  return [...base, ...mail, ...cal];
}

export function normalizeOAuthScopeList(
  scopes: string | readonly string[] | null | undefined,
): string[] {
  if (!scopes) return [];
  const rawList = typeof scopes === 'string' ? [scopes] : scopes;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    for (const token of item.split(/[\s,]+/)) {
      const cleaned = token.trim();
      if (!cleaned || seen.has(cleaned)) continue;
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

function normalizeProviderForScopeCheck(
  provider: OAuthProviderSlug | 'gmail' | 'm365' | 'microsoft_365',
): OAuthProviderSlug {
  return provider === 'google' || provider === 'gmail' ? 'google' : 'microsoft';
}

function normalizeMicrosoftScopeToken(scope: string): string {
  return scope
    .trim()
    .replace(/^https:\/\/graph\.microsoft\.com\//i, '')
    .toLowerCase();
}

export function hasRequiredM365SendScopes(
  grantedScopes: string | readonly string[] | null | undefined,
): boolean {
  const normalized = new Set(normalizeOAuthScopeList(grantedScopes).map(normalizeMicrosoftScopeToken));
  return normalized.has('mail.readwrite') && normalized.has('mail.send');
}

export function validateGrantedMailboxScopes(
  provider: OAuthProviderSlug | 'gmail' | 'm365' | 'microsoft_365',
  grantedScopes: string | readonly string[] | null | undefined,
  operation: MailboxOAuthOperation = 'send',
): GrantedMailboxScopeValidation {
  const canonicalProvider = normalizeProviderForScopeCheck(provider);
  const scopeList = normalizeOAuthScopeList(grantedScopes);

  if (canonicalProvider === 'microsoft') {
    const normalized = new Set(scopeList.map(normalizeMicrosoftScopeToken));
    const missingScopes: string[] = [];
    if (operation === 'send') {
      if (!normalized.has('mail.readwrite')) missingScopes.push('Mail.ReadWrite');
      if (!normalized.has('mail.send')) missingScopes.push('Mail.Send');
    } else {
      if (!normalized.has('mail.readwrite') && !normalized.has('mail.read')) {
        missingScopes.push('Mail.ReadWrite');
      }
    }
    if (missingScopes.length > 0) {
      return {
        ok: false,
        provider: 'microsoft',
        operation,
        grantedScopes: scopeList,
        missingScopes,
        reconsentRequired: true,
        code: 'MAILBOX_INSUFFICIENT_SCOPE',
        message:
          operation === 'send'
            ? `Microsoft 365 mailbox lacks required delegated Graph scope(s): ${missingScopes.join(', ')}. Draft-then-Send requires Mail.ReadWrite and Mail.Send. Reconnect and re-consent Microsoft 365 in Governance -> Mailboxes.`
            : `Microsoft 365 mailbox lacks required delegated Graph scope(s) to sync mail: ${missingScopes.join(', ')}. Reconnect and re-consent Microsoft 365 in Governance -> Mailboxes.`,
      };
    }
    return {
      ok: true,
      provider: 'microsoft',
      operation,
      grantedScopes: scopeList,
      missingScopes: [],
      reconsentRequired: false,
    };
  }

  const normalizedGoogle = new Set(scopeList.map((s) => s.toLowerCase()));
  const missingScopes: string[] = [];
  if (operation === 'send') {
    if (
      !normalizedGoogle.has('https://www.googleapis.com/auth/gmail.send') &&
      !normalizedGoogle.has('https://mail.google.com/')
    ) {
      missingScopes.push('https://www.googleapis.com/auth/gmail.send');
    }
  } else {
    if (
      !normalizedGoogle.has('https://www.googleapis.com/auth/gmail.readonly') &&
      !normalizedGoogle.has('https://www.googleapis.com/auth/gmail.modify') &&
      !normalizedGoogle.has('https://mail.google.com/')
    ) {
      missingScopes.push('https://www.googleapis.com/auth/gmail.readonly');
    }
  }

  if (missingScopes.length > 0) {
    return {
      ok: false,
      provider: 'google',
      operation,
      grantedScopes: scopeList,
      missingScopes,
      reconsentRequired: true,
      code: 'MAILBOX_INSUFFICIENT_SCOPE',
      message: `Google Workspace mailbox lacks required Gmail OAuth scope(s): ${missingScopes.join(', ')}. Reconnect and re-consent Google Workspace in Governance -> Mailboxes.`,
    };
  }

  return {
    ok: true,
    provider: 'google',
    operation,
    grantedScopes: scopeList,
    missingScopes: [],
    reconsentRequired: false,
  };
}

export function assertGrantedMailboxScopes(
  provider: OAuthProviderSlug | 'gmail' | 'm365' | 'microsoft_365',
  grantedScopes: string | readonly string[] | null | undefined,
  operation: MailboxOAuthOperation = 'send',
): void {
  const result = validateGrantedMailboxScopes(provider, grantedScopes, operation);
  if (!result.ok) {
    throw new MailPolicyError(
      'MAILBOX_INSUFFICIENT_SCOPE',
      result.message ?? 'Mailbox OAuth connection lacks required scopes; reconnect and re-consent.',
    );
  }
}

export function buildOAuthAuthorizeUrl(
  cfg: OAuthProviderConfig,
  opts: {
    state: string;
    codeChallenge: string;
    scopes: string[];
    loginHint?: string;
  },
): string {
  const tenant = cfg.tenantId ?? 'common';
  const base =
    cfg.authorizeEndpoint ??
    (cfg.provider === 'google'
      ? DEFAULT_ENDPOINTS.google.authorize
      : DEFAULT_ENDPOINTS.microsoft.authorize(tenant));
  const url = new URL(base);
  url.searchParams.set('client_id', cfg.clientId);
  url.searchParams.set('redirect_uri', cfg.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', opts.scopes.join(' '));
  url.searchParams.set('state', opts.state);
  url.searchParams.set('code_challenge', opts.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  if (cfg.provider === 'google') {
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('prompt', 'consent');
    url.searchParams.set('include_granted_scopes', 'true');
  } else {
    url.searchParams.set('response_mode', 'query');
  }
  if (opts.loginHint) {
    url.searchParams.set('login_hint', opts.loginHint);
  }
  return url.toString();
}

export async function exchangeOAuthCode(
  cfg: OAuthProviderConfig,
  opts: { code: string; codeVerifier: string },
  fetchImpl: typeof fetch = fetch,
): Promise<OAuthTokenExchangeResult> {
  const tenant = cfg.tenantId ?? 'common';
  const endpoint =
    cfg.tokenEndpoint ??
    (cfg.provider === 'google'
      ? DEFAULT_ENDPOINTS.google.token
      : DEFAULT_ENDPOINTS.microsoft.token(tenant));
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    redirect_uri: cfg.redirectUri,
    code: opts.code,
    code_verifier: opts.codeVerifier,
  });
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  });
  if (!res.ok) {
    throw new MailPolicyError(
      'OAUTH_EXCHANGE_FAILED',
      `OAuth code exchange failed for ${cfg.provider} (${res.status})`,
    );
  }
  const body = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    token_type?: string;
  };
  if (!body.access_token) {
    throw new MailPolicyError('OAUTH_EXCHANGE_FAILED', `OAuth token response for ${cfg.provider} omitted access_token`);
  }
  const expiresSec = Math.max(60, Number(body.expires_in ?? 3600));
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token ?? null,
    expiresAt: new Date(Date.now() + expiresSec * 1000).toISOString(),
    scope: body.scope ?? '',
    tokenType: body.token_type ?? 'Bearer',
  };
}

export async function refreshOAuthToken(
  cfg: OAuthProviderConfig,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<OAuthTokenExchangeResult> {
  const tenant = cfg.tenantId ?? 'common';
  const endpoint =
    cfg.tokenEndpoint ??
    (cfg.provider === 'google'
      ? DEFAULT_ENDPOINTS.google.token
      : DEFAULT_ENDPOINTS.microsoft.token(tenant));
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    refresh_token: refreshToken,
  });
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  });
  if (!res.ok) {
    throw new MailPolicyError(
      'OAUTH_REFRESH_FAILED',
      `OAuth token refresh failed for ${cfg.provider} (${res.status})`,
    );
  }
  const body = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    token_type?: string;
  };
  if (!body.access_token) {
    throw new MailPolicyError('OAUTH_REFRESH_FAILED', `OAuth refresh response for ${cfg.provider} omitted access_token`);
  }
  const expiresSec = Math.max(60, Number(body.expires_in ?? 3600));
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token ?? refreshToken,
    expiresAt: new Date(Date.now() + expiresSec * 1000).toISOString(),
    scope: body.scope ?? '',
    tokenType: body.token_type ?? 'Bearer',
  };
}

export async function fetchOAuthAccountEmail(
  cfg: OAuthProviderConfig,
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const endpoint =
    cfg.userinfoEndpoint ??
    (cfg.provider === 'google'
      ? DEFAULT_ENDPOINTS.google.userinfo
      : DEFAULT_ENDPOINTS.microsoft.userinfo);
  const res = await fetchImpl(endpoint, {
    headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
  });
  if (!res.ok) {
    throw new MailPolicyError(
      'OAUTH_PROFILE_FAILED',
      `Unable to resolve authenticated account email for ${cfg.provider} (${res.status})`,
    );
  }
  const body = (await res.json()) as {
    email?: string;
    mail?: string;
    userPrincipalName?: string;
  };
  const email = (body.email ?? body.mail ?? body.userPrincipalName ?? '').trim().toLowerCase();
  if (!email || !email.includes('@')) {
    throw new MailPolicyError('OAUTH_PROFILE_FAILED', `Authenticated profile for ${cfg.provider} lacked an email address`);
  }
  return email;
}

export async function revokeProviderOAuthToken(
  cfg: OAuthProviderConfig,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  if (cfg.provider !== 'google' && !cfg.revokeEndpoint) {
    return true;
  }
  const endpoint = cfg.revokeEndpoint ?? DEFAULT_ENDPOINTS.google.revoke;
  const form = new URLSearchParams({ token });
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  }).catch(() => null);
  return Boolean(res && (res.ok || res.status === 400));
}

export function buildVaultBindingRef(provider: OAuthProviderSlug, email: string): string {
  const safe = email
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '_')
    .replace(/^[^a-z]+/, 'u_');
  return `vault:${provider}/${safe}`.slice(0, 160);
}

export function resolveOAuthProvidersFromEnv(
  env: Record<string, string | undefined>,
  apiPublicBaseUrl: string,
): Partial<Record<OAuthProviderSlug, OAuthProviderConfig>> {
  const base = apiPublicBaseUrl.replace(/\/+$/, '');
  const out: Partial<Record<OAuthProviderSlug, OAuthProviderConfig>> = {};
  if (env.GOOGLE_OAUTH_CLIENT_ID?.trim() && env.GOOGLE_OAUTH_CLIENT_SECRET?.trim()) {
    out.google = {
      provider: 'google',
      clientId: env.GOOGLE_OAUTH_CLIENT_ID.trim(),
      clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET.trim(),
      redirectUri: env.GOOGLE_OAUTH_REDIRECT_URI?.trim() || `${base}/v1/oauth/google/callback`,
    };
  }
  if (env.MICROSOFT_OAUTH_CLIENT_ID?.trim() && env.MICROSOFT_OAUTH_CLIENT_SECRET?.trim()) {
    out.microsoft = {
      provider: 'microsoft',
      clientId: env.MICROSOFT_OAUTH_CLIENT_ID.trim(),
      clientSecret: env.MICROSOFT_OAUTH_CLIENT_SECRET.trim(),
      redirectUri: env.MICROSOFT_OAUTH_REDIRECT_URI?.trim() || `${base}/v1/oauth/microsoft/callback`,
      tenantId: env.MICROSOFT_OAUTH_TENANT_ID?.trim() || 'common',
    };
  }
  return out;
}
