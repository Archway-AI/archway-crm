import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Context, Hono } from 'hono';
import {
  CrmDomainError,
  CrmStandaloneAuthRepository,
  hashPasswordScrypt,
  mapLocalRoleToActorRole,
  toPublicLocalWarrant,
  verifyPasswordScrypt,
  type ActorContext,
  type LocalUserRole,
  type LocalWarrantStatus,
  type PublicLocalUser,
} from '@archwayai/crm-db';
import type { PostgresLocalActionLedger } from '@archwayai/crm-mcp';

export const STANDALONE_USER_TOKEN_PREFIX = 'acrm_usr';
export const STANDALONE_USER_TOKEN_TTL_SECONDS = 24 * 60 * 60;
const STANDALONE_USER_TOKEN_DOMAIN = 'archway.crm.standalone_user.v1';

const ORG_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VALID_LOCAL_ROLES = new Set<LocalUserRole>(['admin', 'manager', 'rep', 'read_only']);
const VALID_WARRANT_STATUSES = new Set<LocalWarrantStatus | 'all'>([
  'pending',
  'approved',
  'rejected',
  'consumed',
  'expired',
  'all',
]);

// Constant-time dummy hash evaluated on unknown email logins to avoid timing side channels.
const DUMMY_SCRYPT_HASH =
  'scrypt$N=16384,r=8,p=1$0123456789abcdef0123456789abcdef$' + '00'.repeat(64);

export interface StandaloneUserTokenPayload {
  sub: string;
  org_id: string;
  email: string;
  name: string;
  role: LocalUserRole;
  iat: number;
  exp: number;
}

export interface RequestAuthMeta {
  mode: 'standalone_user' | 'console_jwt' | 'standalone_token' | 'agent' | 'scim' | 'custom';
  email?: string | null;
  name?: string | null;
  localRole?: LocalUserRole;
}

type StandaloneApiVariables = {
  actor: ActorContext;
  scimScopes?: string[];
  authMeta?: RequestAuthMeta;
};

type StandaloneApiContext = Context<{ Variables: StandaloneApiVariables }>;

export function mintStandaloneUserToken(
  user: Pick<PublicLocalUser, 'id' | 'org_id' | 'email' | 'display_name' | 'role'>,
  signingSecret: string,
  opts: { nowMs?: number; ttlSeconds?: number } = {},
): string {
  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000);
  const ttlSec = Math.max(60, opts.ttlSeconds ?? STANDALONE_USER_TOKEN_TTL_SECONDS);
  const payload: StandaloneUserTokenPayload = {
    sub: user.id,
    org_id: user.org_id,
    email: user.email,
    name: user.display_name,
    role: user.role,
    iat: nowSec,
    exp: nowSec + ttlSec,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', signingSecret)
    .update(`${STANDALONE_USER_TOKEN_DOMAIN}:${payloadB64}`)
    .digest('base64url');
  return `${STANDALONE_USER_TOKEN_PREFIX}.${payloadB64}.${sig}`;
}

export function verifyStandaloneUserToken(
  token: string,
  signingSecret: string,
  nowMs: number = Date.now(),
): StandaloneUserTokenPayload | null {
  const parts = token.trim().split('.');
  if (parts.length !== 3 || parts[0] !== STANDALONE_USER_TOKEN_PREFIX) return null;
  const payloadB64 = parts[1]!;
  const providedSig = parts[2]!;
  const expectedSig = createHmac('sha256', signingSecret)
    .update(`${STANDALONE_USER_TOKEN_DOMAIN}:${payloadB64}`)
    .digest('base64url');
  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Partial<StandaloneUserTokenPayload>;
    if (
      typeof parsed.sub !== 'string' ||
      !UUID_RE.test(parsed.sub) ||
      typeof parsed.org_id !== 'string' ||
      !ORG_ID_RE.test(parsed.org_id) ||
      typeof parsed.email !== 'string' ||
      !EMAIL_RE.test(parsed.email) ||
      typeof parsed.name !== 'string' ||
      typeof parsed.role !== 'string' ||
      !VALID_LOCAL_ROLES.has(parsed.role as LocalUserRole) ||
      typeof parsed.iat !== 'number' ||
      typeof parsed.exp !== 'number' ||
      !Number.isFinite(parsed.exp)
    ) {
      return null;
    }
    const nowSec = Math.floor(nowMs / 1000);
    if (parsed.exp <= nowSec) return null;
    return parsed as StandaloneUserTokenPayload;
  } catch {
    return null;
  }
}

export async function authenticateStandaloneUserBearer(
  token: string,
  opts: {
    signingSecret: string;
    repo: CrmStandaloneAuthRepository;
    requestedOrgHeader?: string;
    sourceKind: ActorContext['sourceKind'];
  },
): Promise<
  | { ok: true; actor: ActorContext; meta: RequestAuthMeta }
  | { ok: false; status: 401 | 403; code: string; message: string }
> {
  const payload = verifyStandaloneUserToken(token, opts.signingSecret);
  if (!payload) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', message: 'Invalid or expired standalone session token' };
  }
  const headerOrg = opts.requestedOrgHeader?.trim();
  if (headerOrg && headerOrg !== payload.org_id) {
    return { ok: false, status: 403, code: 'ORG_MISMATCH', message: 'Token organization does not match requested organization' };
  }

  const found = await opts.repo.findUserByIdForAuth(payload.org_id, payload.sub);
  if (!found) {
    return { ok: false, status: 401, code: 'UNAUTHORIZED', message: 'Standalone user account not found' };
  }
  if (!found.user.is_active || found.scimDeactivated) {
    return { ok: false, status: 401, code: 'USER_DEACTIVATED', message: 'User account has been deactivated' };
  }

  const actor: ActorContext = {
    orgId: found.user.org_id,
    actorId: `user:${found.user.id}`,
    actorKind: 'person',
    sourceKind: opts.sourceKind,
    role: mapLocalRoleToActorRole(found.user.role),
    teamIds: [],
  };
  return {
    ok: true,
    actor,
    meta: {
      mode: 'standalone_user',
      email: found.user.email,
      name: found.user.display_name,
      localRole: found.user.role,
    },
  };
}

function parseJsonObjectBody(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function resolvePinnedOrgId(
  c: StandaloneApiContext,
  bodyOrgId: unknown,
  defaultOrgId: string,
): string {
  const pinnedOrgId = defaultOrgId.trim();
  if (!ORG_ID_RE.test(pinnedOrgId)) {
    throw new CrmDomainError(422, 'INVALID_ORG_ID', 'Invalid org_id format');
  }
  if (bodyOrgId !== undefined && bodyOrgId !== null && typeof bodyOrgId !== 'string') {
    throw new CrmDomainError(422, 'INVALID_ORG_ID', 'Invalid org_id format');
  }

  const requestedValues = [
    c.req.header('x-archway-org-id')?.trim() ?? '',
    typeof bodyOrgId === 'string' ? bodyOrgId.trim() : '',
    c.req.query('org_id')?.trim() ?? '',
  ];
  for (const requested of requestedValues) {
    if (!requested) continue;
    if (requested !== pinnedOrgId) {
      throw new CrmDomainError(
        403,
        'ORG_MISMATCH',
        'Requested organization does not match this standalone workspace',
      );
    }
  }
  return pinnedOrgId;
}

function parseEmail(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'A valid email address is required');
  }
  const trimmed = raw.trim();
  if (trimmed.length < 3 || trimmed.length > 254 || !EMAIL_RE.test(trimmed)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'A valid email address is required');
  }
  return trimmed;
}

function parsePassword(raw: unknown, opts: { requireMinLength: boolean }): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 256) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'Password is required');
  }
  if (opts.requireMinLength && raw.length < 10) {
    throw new CrmDomainError(422, 'WEAK_PASSWORD', 'Password must be at least 10 characters');
  }
  return raw;
}

function parseDisplayName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'display_name is required');
  }
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > 160) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'display_name must be between 1 and 160 characters');
  }
  return trimmed;
}

function assertHumanAdmin(actor: ActorContext, actionDesc: string): void {
  if (actor.actorKind === 'agent' || actor.agentPrincipal) {
    throw new CrmDomainError(403, 'AGENT_ADMIN_FORBIDDEN', `Agents cannot ${actionDesc}`);
  }
  if (actor.role !== 'admin') {
    throw new CrmDomainError(403, 'FORBIDDEN', `Admin role is required to ${actionDesc}`);
  }
}

export interface StandaloneRoutesDeps {
  standaloneAuthRepo: CrmStandaloneAuthRepository | null;
  standaloneAuthSecret: string;
  standaloneAuthEnabled: boolean;
  defaultOrgId: string;
  localLedger: PostgresLocalActionLedger | null;
}

export function registerStandaloneAuthAndWarrantRoutes(
  app: Hono<{ Variables: StandaloneApiVariables }>,
  deps: StandaloneRoutesDeps,
): void {
  app.get('/v1/auth/standalone/status', async (c) => {
    const orgId = resolvePinnedOrgId(c, undefined, deps.defaultOrgId);
    if (!deps.standaloneAuthEnabled || !deps.standaloneAuthRepo) {
      return c.json({ ok: true, enabled: false, setup_required: false, org_id: orgId });
    }
    const status = await deps.standaloneAuthRepo.getSetupStatus(orgId);
    return c.json({
      ok: true,
      enabled: true,
      setup_required: status.setupRequired,
      org_id: orgId,
    });
  });

  app.post('/v1/auth/standalone/setup', async (c) => {
    if (!deps.standaloneAuthEnabled || !deps.standaloneAuthRepo) {
      throw new CrmDomainError(403, 'STANDALONE_AUTH_DISABLED', 'Standalone authentication is disabled');
    }
    const body = parseJsonObjectBody(await c.req.json().catch(() => ({})));
    const orgId = resolvePinnedOrgId(c, body.org_id, deps.defaultOrgId);
    const email = parseEmail(body.email);
    const password = parsePassword(body.password, { requireMinLength: true });
    const displayName = parseDisplayName(body.display_name);

    const passwordHash = hashPasswordScrypt(password);
    const user = await deps.standaloneAuthRepo.setupInitialAdmin(orgId, {
      email,
      displayName,
      passwordHash,
    });
    const token = mintStandaloneUserToken(user, deps.standaloneAuthSecret);
    return c.json({ ok: true, token, user }, 201);
  });

  app.post('/v1/auth/standalone/login', async (c) => {
    if (!deps.standaloneAuthEnabled || !deps.standaloneAuthRepo) {
      throw new CrmDomainError(403, 'STANDALONE_AUTH_DISABLED', 'Standalone authentication is disabled');
    }
    const body = parseJsonObjectBody(await c.req.json().catch(() => ({})));
    const orgId = resolvePinnedOrgId(c, body.org_id, deps.defaultOrgId);
    const email = parseEmail(body.email);
    const password = parsePassword(body.password, { requireMinLength: false });

    const found = await deps.standaloneAuthRepo.findUserByEmailForAuth(orgId, email);
    if (!found) {
      verifyPasswordScrypt(password, DUMMY_SCRYPT_HASH);
      throw new CrmDomainError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }

    const passwordOk = verifyPasswordScrypt(password, found.user.password_scrypt_hash);
    if (!passwordOk) {
      throw new CrmDomainError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
    }
    if (!found.user.is_active || found.scimDeactivated) {
      throw new CrmDomainError(401, 'USER_DEACTIVATED', 'User account has been deactivated');
    }

    await deps.standaloneAuthRepo.touchLastLogin(orgId, found.user.id);
    const { password_scrypt_hash: _omit, ...publicUser } = found.user;
    const token = mintStandaloneUserToken(publicUser, deps.standaloneAuthSecret);
    return c.json({ ok: true, token, user: publicUser });
  });

  app.get('/v1/auth/me', (c) => {
    const actor = c.get('actor');
    const meta = c.get('authMeta');
    return c.json({
      ok: true,
      user: {
        actor_id: actor.actorId,
        email: meta?.email ?? null,
        name: meta?.name ?? actor.actorId,
        role: meta?.localRole ?? actor.role,
        org_id: actor.orgId,
        auth_mode: meta?.mode ?? 'standalone_token',
      },
    });
  });

  app.get('/v1/auth/standalone/users', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'list workspace users');
    if (!deps.standaloneAuthRepo) {
      throw new CrmDomainError(503, 'STANDALONE_AUTH_UNAVAILABLE', 'Database pool is required');
    }
    const users = await deps.standaloneAuthRepo.listLocalUsers(actor.orgId);
    return c.json({ ok: true, users });
  });

  app.post('/v1/auth/standalone/users', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'create workspace users');
    if (!deps.standaloneAuthRepo) {
      throw new CrmDomainError(503, 'STANDALONE_AUTH_UNAVAILABLE', 'Database pool is required');
    }
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const email = parseEmail(body.email);
    const password = parsePassword(body.password, { requireMinLength: true });
    const displayName = parseDisplayName(body.display_name);
    const rawRole = typeof body.role === 'string' ? body.role.trim() : 'rep';
    if (!VALID_LOCAL_ROLES.has(rawRole as LocalUserRole)) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', "role must be 'admin', 'manager', 'rep', or 'read_only'");
    }
    const passwordHash = hashPasswordScrypt(password);
    const user = await deps.standaloneAuthRepo.createLocalUser(actor.orgId, {
      email,
      displayName,
      role: rawRole as LocalUserRole,
      passwordHash,
    });
    return c.json({ ok: true, user }, 201);
  });

  // =========================================================================
  // LOCAL ACTION LEDGER WARRANT MANAGEMENT (STANDALONE SELF-HOSTING)
  // =========================================================================

  app.get('/v1/warrants/pending', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'list workspace warrants');
    if (!deps.localLedger) {
      return c.json({ ok: true, mode: 'external', warrants: [] });
    }
    const rawStatus = (c.req.query('status') ?? 'pending').trim();
    if (!VALID_WARRANT_STATUSES.has(rawStatus as LocalWarrantStatus | 'all')) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'Invalid status filter');
    }
    const rawLimit = Number(c.req.query('limit') ?? '50');
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 50;
    const warrants = await deps.localLedger.listWarrants(actor, {
      status: rawStatus as LocalWarrantStatus | 'all',
      limit,
    });
    return c.json({ ok: true, mode: 'local', warrants });
  });

  app.get('/v1/warrants/:actionId', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'inspect workspace warrants');
    if (!deps.localLedger) {
      return c.json({ ok: true, mode: 'external', warrant: null });
    }
    const actionId = c.req.param('actionId').trim();
    if (!actionId || actionId.length > 200) {
      throw new CrmDomainError(404, 'WARRANT_NOT_FOUND', `Local warrant '${actionId}' not found`);
    }
    const row = await deps.localLedger.repo.findByActionId(actor.orgId, actionId);
    if (!row) {
      throw new CrmDomainError(404, 'WARRANT_NOT_FOUND', `Local warrant '${actionId}' not found`);
    }
    return c.json({ ok: true, mode: 'local', warrant: toPublicLocalWarrant(row) });
  });

  app.post('/v1/warrants/:actionId/approve', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'approve pending warrants');
    if (!deps.localLedger) {
      throw new CrmDomainError(
        400,
        'EXTERNAL_LEDGER_ACTIVE',
        'Local warrant approval is only available when using the local standalone warrant ledger',
      );
    }
    const actionId = c.req.param('actionId');
    const { warrant, warrantToken } = await deps.localLedger.approvePendingWarrant(actor, actionId);
    return c.json({
      ok: true,
      actionId: warrant.action_id,
      status: warrant.status,
      warrant_token: warrantToken,
      expires_at: warrant.expires_at,
      warrant,
    });
  });

  app.post('/v1/warrants/:actionId/reject', async (c) => {
    const actor = c.get('actor');
    assertHumanAdmin(actor, 'reject pending warrants');
    if (!deps.localLedger) {
      throw new CrmDomainError(
        400,
        'EXTERNAL_LEDGER_ACTIVE',
        'Local warrant rejection is only available when using the local standalone warrant ledger',
      );
    }
    const actionId = c.req.param('actionId');
    const body = (await c.req.json().catch(() => ({}))) as { reason?: unknown };
    const reason = typeof body.reason === 'string' ? body.reason.slice(0, 500) : undefined;
    const warrant = await deps.localLedger.rejectPendingWarrant(actor, actionId, reason);
    return c.json({
      ok: true,
      actionId: warrant.action_id,
      status: warrant.status,
      warrant,
    });
  });
}
