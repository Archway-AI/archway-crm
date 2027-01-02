import { createHash } from 'node:crypto';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { compress } from 'hono/compress';
import {
  CsvMalformedError,
  LARGE_CSV_BODY_LIMIT_BYTES,
  RbacDeniedError,
} from '@archwayai/crm-contracts';
import { verifyConsoleJwt } from '@archwayai/crm-contracts/server';
import {
  buildRestIdempotencyActorScope,
  computeRestIdempotencyDigest,
  consumeAgentMutationBudget,
  CrmDomainError,
  getAgentMutationBudgetUsage,
  IDEMPOTENCY_UNCACHED_CONTENT_TYPE,
  type ActorContext,
} from '@archwayai/crm-db';
import {
  loadCrmFlowExtensionManifest,
  loadCrmFlowTemplates,
} from '@archwayai/crm-flow-extension';
import { KernelError } from '@archwayai/crm-kernel-wasm';
import { MailPolicyError } from '@archwayai/crm-mail';
import {
  CRM_MCP_TOOLS,
  isMcpToolReadOnly,
  runWithLocalLedgerActor,
} from '@archwayai/crm-mcp';
import {
  buildAgentCard,
  buildErrorRemediation,
  buildLlmsFullTxt,
  buildLlmsTxt,
} from '../agent-discovery.js';
import type { ApiApp, CrmAppContext } from '../app-context.js';
import { renderOpenApiDocsHtml } from '../docs-html.js';
import { resolveCriticalRouteStaleClaimReconciler } from '../idempotency-reconcile.js';
import { buildCrmOpenApiSpec } from '../openapi.js';
import {
  buildCompactUncachedReceiptBody,
  buildIdempotentReplayResponse,
  captureCacheableIdempotentResponse,
  extractClientIp,
  IDEMPOTENCY_TTL_MS,
  isCacheableIdempotentStatus,
  MAX_IDEMPOTENCY_ENTRIES,
  timingSafeTokenEqual,
} from '../services/workspace-helpers.js';
import { authenticateStandaloneUserBearer, type RequestAuthMeta } from '../standalone-auth.js';

const DEFAULT_BODY_LIMIT_BYTES = 2 * 1024 * 1024;
const LARGE_BODY_LIMIT_BYTES = LARGE_CSV_BODY_LIMIT_BYTES;
const LARGE_BODY_ROUTE_RE =
  /^\/v1\/(?:objects\/[^/]+\/records\/[^/]+\/documents(?:\/upload)?|public\/quotes\/[^/]+\/documents|bulk\/(?:csv(?:\/chunked)?|jobs)|import\/migrate|migrations\/jobs\/[^/]+\/chunks)$/;
const MCP_READ_ONLY_RPC_METHODS = new Set([
  'initialize',
  'notifications/initialized',
  'notifications/cancelled',
  'notifications/roots/list_changed',
  'ping',
  'tools/list',
  'resources/list',
  'resources/read',
  'prompts/list',
  'prompts/get',
]);

const MAX_RATE_BUCKET_ORGS = 10_000;
const RATE_WINDOW_MS = 60_000;
const AGENT_HOUR_MS = 3_600_000;

export function registerGlobalMiddleware(app: ApiApp): void {
  const bodyTooLarge = (c: Context) =>
    c.json(
      {
        ok: false,
        error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds maximum allowed size' },
      },
      413,
    );
  const defaultBodyLimit = bodyLimit({ maxSize: DEFAULT_BODY_LIMIT_BYTES, onError: bodyTooLarge });
  const largeBodyLimit = bodyLimit({ maxSize: LARGE_BODY_LIMIT_BYTES, onError: bodyTooLarge });
  app.use('*', (c, next) =>
    LARGE_BODY_ROUTE_RE.test(c.req.path) ? largeBodyLimit(c, next) : defaultBodyLimit(c, next),
  );
  const compressMiddleware = compress();
  app.use('*', async (c, next) => {
    const path = c.req.path;
    if (
      path === '/v1/events/stream' ||
      path === '/v1/agent/ask/stream' ||
      path.startsWith('/v1/public/track/') ||
      path.endsWith('/pdf') ||
      path.endsWith('/download')
    ) {
      return next();
    }
    return compressMiddleware(c, next);
  });
  app.use('*', async (c, next) => {
    if (c.req.path === '/v1/events/stream') return next();
    const startedAt = performance.now();
    await next();
    const dur = (performance.now() - startedAt).toFixed(1);
    try {
      c.res.headers.set('Server-Timing', `app;dur=${dur}`);
    } catch {
      // Ignore if downstream returned an immutable Response header map
    }
  });
}

export function registerErrorHandler(app: ApiApp): void {
  // Global error handler translating domain/kernel/mail/Zod errors cleanly with agent remediation hints
  app.onError((err, c) => {
    if (err instanceof CrmDomainError) {
      const remediation = buildErrorRemediation(err.code, err.details);
      return c.json(
        {
          ok: false,
          error: {
            code: err.code,
            message: err.message,
            details: err.details,
            ...(remediation ? { remediation } : {}),
          },
        },
        err.status as 400 | 403 | 404 | 409 | 422 | 429 | 502 | 503,
      );
    }
    if (err instanceof CsvMalformedError) {
      return c.json(
        {
          ok: false,
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        },
        422,
      );
    }
    if (err instanceof RbacDeniedError) {
      return c.json(
        {
          ok: false,
          error: { code: err.code, message: err.message, details: err.fields.length ? { fields: err.fields } : undefined },
        },
        403,
      );
    }
    if (err instanceof MailPolicyError) {
      return c.json({ ok: false, error: { code: err.code, message: err.message } }, 403);
    }
    if (err instanceof KernelError) {
      return c.json({ ok: false, error: { code: err.code, message: err.message } }, 400);
    }
    if (err && typeof err === 'object' && 'name' in err && err.name === 'ZodError') {
      return c.json({ ok: false, error: { code: 'INVALID_REQUEST', message: err.message } }, 422);
    }
    if (err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === '23505') {
      const remediation = buildErrorRemediation('DUPLICATE_RECORD');
      return c.json(
        {
          ok: false,
          error: {
            code: 'DUPLICATE_RECORD',
            message: 'A record with that unique email or domain already exists in this organization.',
            ...(remediation ? { remediation } : {}),
          },
        },
        409,
      );
    }
    return c.json(
      { ok: false, error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : 'Internal error' } },
      500,
    );
  });
}

export function registerPublicDiscoveryRoutes(app: ApiApp, appCtx: CrmAppContext): void {
  const { cfg, oauthBroker, resolveOrigin, shadow } = appCtx;

  app.get('/healthz', (c) =>
    c.json({
      ok: true,
      service: 'archway-crm-api',
      version: '2.7.0',
      ai: {
        configured: Boolean(cfg.ai?.configured),
        provider: cfg.ai?.provider ?? 'deterministic',
        model: cfg.ai?.model ?? 'rule-engine-v1',
      },
      oauth: oauthBroker.getStatus(),
      ...(shadow?.enabled ? { shadow_mode: true } : {}),
    }),
  );
  app.get('/readyz', async (c) => {
    c.header('cache-control', 'no-store');
    try {
      if (cfg.checkReady) {
        const ready = await cfg.checkReady();
        if (!ready) {
          return c.json({ ok: false, ready: false }, 503);
        }
      } else {
        const pool = cfg.repo.pool as Partial<{
          query: (sql: string) => Promise<unknown>;
          connect: () => Promise<{ query: (sql: string) => Promise<unknown>; release: () => void }>;
        }> | undefined;
        if (pool && typeof pool.query === 'function') {
          await pool.query('SELECT 1');
        } else if (pool && typeof pool.connect === 'function') {
          const client = await pool.connect();
          try {
            await client.query('SELECT 1');
          } finally {
            client.release();
          }
        }
      }
      return c.json({ ok: true, ready: true }, 200);
    } catch {
      return c.json({ ok: false, ready: false }, 503);
    }
  });

  const discoveryCache = new Map<
    string,
    {
      openapi: string;
      openapiEtag: string;
      card: string;
      cardEtag: string;
      llms: string;
      llmsEtag: string;
      llmsFull: string;
      llmsFullEtag: string;
    }
  >();
  const getCachedDiscovery = (origin: string) => {
    const hit = discoveryCache.get(origin);
    if (hit) return hit;
    if (discoveryCache.size >= 32) {
      const oldest = discoveryCache.keys().next().value;
      if (oldest !== undefined) discoveryCache.delete(oldest);
    }
    const specObj = buildCrmOpenApiSpec(origin) as {
      paths?: Record<string, Record<string, { summary?: string; tags?: string[] }>>;
    };
    const openapi = JSON.stringify(specObj);
    const card = JSON.stringify(buildAgentCard(origin, cfg.appBaseUrl));
    const llms = buildLlmsTxt(origin);
    const llmsFull = buildLlmsFullTxt(origin, CRM_MCP_TOOLS, specObj.paths ?? {});
    const tag = (body: string) => `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"`;
    const entry = {
      openapi,
      openapiEtag: tag(openapi),
      card,
      cardEtag: tag(card),
      llms,
      llmsEtag: tag(llms),
      llmsFull,
      llmsFullEtag: tag(llmsFull),
    };
    discoveryCache.set(origin, entry);
    return entry;
  };
  const sendCachedDiscovery = (
    reqUrl: string,
    headers: Headers,
    kind: 'openapi' | 'card' | 'llms' | 'llmsFull',
    contentType: string,
  ) => {
    const d = getCachedDiscovery(resolveOrigin(reqUrl, headers));
    const body = kind === 'openapi' ? d.openapi : kind === 'card' ? d.card : kind === 'llms' ? d.llms : d.llmsFull;
    const etag =
      kind === 'openapi' ? d.openapiEtag : kind === 'card' ? d.cardEtag : kind === 'llms' ? d.llmsEtag : d.llmsFullEtag;
    const cacheHeaders = {
      'content-type': contentType,
      'cache-control': 'public, max-age=300, s-maxage=300',
      etag,
    };
    const inm = headers.get('if-none-match');
    const stripWeak = (v: string) => v.trim().replace(/^W\//i, '');
    const etagMatched = Boolean(
      inm &&
        inm
          .split(',')
          .some((candidate) => candidate.trim() === '*' || stripWeak(candidate) === stripWeak(etag)),
    );
    if (etagMatched) {
      return new Response(null, { status: 304, headers: cacheHeaders });
    }
    return new Response(body, { status: 200, headers: cacheHeaders });
  };

  app.get('/v1/openapi.json', (c) =>
    sendCachedDiscovery(c.req.url, c.req.raw.headers, 'openapi', 'application/json; charset=utf-8'),
  );
  app.get('/v1/agent-card.json', (c) =>
    sendCachedDiscovery(c.req.url, c.req.raw.headers, 'card', 'application/json; charset=utf-8'),
  );
  app.get('/.well-known/agent-card.json', (c) =>
    sendCachedDiscovery(c.req.url, c.req.raw.headers, 'card', 'application/json; charset=utf-8'),
  );
  app.get('/v1/llms.txt', (c) =>
    sendCachedDiscovery(c.req.url, c.req.raw.headers, 'llms', 'text/plain; charset=utf-8'),
  );
  app.get('/llms.txt', (c) =>
    sendCachedDiscovery(c.req.url, c.req.raw.headers, 'llms', 'text/plain; charset=utf-8'),
  );
  app.get('/v1/llms-full.txt', (c) =>
    sendCachedDiscovery(c.req.url, c.req.raw.headers, 'llmsFull', 'text/markdown; charset=utf-8'),
  );
  app.get('/llms-full.txt', (c) =>
    sendCachedDiscovery(c.req.url, c.req.raw.headers, 'llmsFull', 'text/markdown; charset=utf-8'),
  );
  const docsHtml = renderOpenApiDocsHtml('/v1/openapi.json', cfg.appBaseUrl);
  const sendDocsHtml = () =>
    new Response(docsHtml, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'content-security-policy':
          "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:",
      },
    });
  app.get('/v1/docs', () => sendDocsHtml());
  app.get('/docs', (c) => c.redirect('/v1/docs', 302));
  app.get('/v1/extensions/manifest', (c) => c.json(loadCrmFlowExtensionManifest()));
  app.get('/v1/extensions/templates', (c) => c.json({ ok: true, templates: loadCrmFlowTemplates() }));
}

export function registerAuthAndIdempotencyMiddleware(app: ApiApp, appCtx: CrmAppContext): void {
  const {
    cfg,
    enterprise,
    hasLivePostgresPool,
    idempotencyHeartbeatMs,
    idempotencyStaleInProgressMs,
    phase4,
    publicRateLimitRpm,
    restIdempotency,
    standaloneAuthRepo,
    standaloneAuthSecret,
    v24,
  } = appCtx;

  const orgRateBuckets = new Map<string, { windowStart: number; count: number; prevCount: number }>();
  const publicIpRateBuckets = new Map<string, { windowStart: number; count: number; prevCount: number }>();
  const agentMutationBuckets = hasLivePostgresPool
    ? null
    : new Map<string, { windowStart: number; count: number }>();
  const idempotencyFallbackCache = restIdempotency
    ? null
    : new Map<
        string,
        { bodyHash: string; status: number; contentType: string | null; responseText: string; expiresAt: number }
      >();
  const idempotencyFallbackInFlight = restIdempotency
    ? null
    : new Map<
        string,
        {
          bodyHash: string;
          promise: Promise<{ status: number; contentType: string | null; responseText: string } | null>;
        }
      >();

  // Fail-closed authentication middleware for all /v1/* mutations and reads
  // Public signed-token routes (/v1/public/* and /v1/mail/inbound/bcc) verify HMAC signatures before any DB access.
  app.use('/v1/*', async (c, next) => {
    const isUnauthPublicOrWebhook =
      c.req.path === '/v1/auth/standalone/status' ||
      c.req.path === '/v1/auth/standalone/setup' ||
      c.req.path === '/v1/auth/standalone/login' ||
      c.req.path === '/v1/mail/inbound/bcc' ||
      c.req.path === '/v1/mail/inbound/reply' ||
      c.req.path === '/v1/mail/webhooks/resend' ||
      c.req.path === '/v1/commerce/payments/webhook' ||
      c.req.path === '/v1/oauth/google/callback' ||
      c.req.path === '/v1/oauth/microsoft/callback' ||
      c.req.path.startsWith('/v1/public/');

    if (isUnauthPublicOrWebhook) {
      const nowMs = Date.now();
      const windowStart = Math.floor(nowMs / RATE_WINDOW_MS) * RATE_WINDOW_MS;
      const ipKey = extractClientIp(c);
      let ipBucket = publicIpRateBuckets.get(ipKey);
      if (!ipBucket) {
        if (publicIpRateBuckets.size >= MAX_RATE_BUCKET_ORGS) {
          const oldest = publicIpRateBuckets.keys().next().value;
          if (oldest !== undefined) publicIpRateBuckets.delete(oldest);
        }
        ipBucket = { windowStart, count: 0, prevCount: 0 };
        publicIpRateBuckets.set(ipKey, ipBucket);
      } else if (ipBucket.windowStart !== windowStart) {
        ipBucket.prevCount = ipBucket.windowStart === windowStart - RATE_WINDOW_MS ? ipBucket.count : 0;
        ipBucket.windowStart = windowStart;
        ipBucket.count = 0;
      }
      const elapsedFraction = (nowMs - windowStart) / RATE_WINDOW_MS;
      const effectiveCount = ipBucket.prevCount * (1 - elapsedFraction) + ipBucket.count;
      if (effectiveCount >= publicRateLimitRpm) {
        c.header('Retry-After', '60');
        return c.json(
          {
            ok: false,
            error: {
              code: 'PUBLIC_RATE_LIMIT_EXCEEDED',
              message: `Public endpoint rate limit exceeded (${publicRateLimitRpm} requests/min)`,
            },
          },
          429,
        );
      }
      ipBucket.count += 1;
      return next();
    }

    if (
      c.req.path === '/v1/openapi.json' ||
      c.req.path === '/v1/agent-card.json' ||
      c.req.path === '/v1/llms.txt' ||
      c.req.path === '/v1/llms-full.txt' ||
      c.req.path === '/v1/docs' ||
      c.req.path === '/v1/extensions/manifest' ||
      c.req.path === '/v1/extensions/templates'
    ) {
      return next();
    }

    const authHeader = c.req.header('authorization') ?? '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Missing Bearer token' } }, 401);
    }

    let actor: ActorContext | null = null;
    let authMeta: RequestAuthMeta | undefined;
    const channelHeader = c.req.header('x-archway-channel');
    const sourceKind: ActorContext['sourceKind'] = channelHeader === 'in_app' ? 'ui' : 'api';
    const allowStandaloneFallback =
      !cfg.auth.consoleAuth ||
      cfg.auth.allowStandaloneFallback === true ||
      process.env.ARCHWAY_CRM_ALLOW_STANDALONE_FALLBACK === '1';
    if (token.startsWith('acrm_usr.')) {
      if (!allowStandaloneFallback || !standaloneAuthRepo) {
        return c.json(
          { ok: false, error: { code: 'UNAUTHORIZED', message: 'Standalone user authentication is disabled' } },
          401,
        );
      }
      const userAuth = await authenticateStandaloneUserBearer(token, {
        signingSecret: standaloneAuthSecret,
        repo: standaloneAuthRepo,
        requestedOrgHeader: c.req.header('x-archway-org-id'),
        sourceKind,
      });
      if (!userAuth.ok) {
        return c.json({ ok: false, error: { code: userAuth.code, message: userAuth.message } }, userAuth.status);
      }
      actor = userAuth.actor;
      authMeta = userAuth.meta;
    } else if (token.startsWith('acrm_ag.')) {
      const agentAuth = await enterprise.authenticateAgentToken(token);
      if (!agentAuth.ok) {
        const status = agentAuth.code === 'AGENT_KILLED' || agentAuth.code === 'AGENT_PAUSED' ? 403 : 401;
        return c.json({ ok: false, error: { code: agentAuth.code, message: agentAuth.message } }, status);
      }
      actor = agentAuth.actor;
      authMeta = { mode: 'agent', name: agentAuth.actor.agentPrincipal?.slug ?? agentAuth.actor.actorId };
    } else if (token.startsWith('crm_scim_') && c.req.path.startsWith('/v1/scim/v2/')) {
      const scimOrgId = c.req.header('x-archway-org-id') ?? cfg.auth.defaultOrgId ?? '';
      if (scimOrgId && cfg.repo.pool) {
        const verifiedScim = await v24.verifyScimToken(scimOrgId, token).catch(() => null);
        if (verifiedScim) {
          c.set('scimScopes', verifiedScim.scopes);
          actor = {
            orgId: scimOrgId,
            actorId: `scim:${verifiedScim.id}`,
            actorKind: 'sync',
            sourceKind: 'api',
            role: 'admin',
            teamIds: [],
          };
          authMeta = { mode: 'scim', name: `scim:${verifiedScim.id}` };
        }
      }
    } else if (cfg.auth.verifyToken) {
      actor = await cfg.auth.verifyToken(token, c.req.raw.headers);
      if (actor) authMeta = { mode: 'custom', name: actor.actorId };
    } else if (cfg.auth.consoleAuth) {
      const verified = await verifyConsoleJwt(token, cfg.auth.consoleAuth);
      if (verified.ok) {
        actor = {
          orgId: verified.orgId,
          actorId: verified.subject,
          actorKind: 'person',
          sourceKind,
          role: verified.crmRole,
          teamIds: [],
        };
        authMeta = { mode: 'console_jwt', email: verified.email ?? null, name: verified.name ?? verified.subject };
      }
    }
    if (
      !actor &&
      allowStandaloneFallback &&
      cfg.auth.standaloneToken &&
      timingSafeTokenEqual(token, cfg.auth.standaloneToken)
    ) {
      const orgId = c.req.header('x-archway-org-id') ?? cfg.auth.defaultOrgId ?? 'org_demo';
      const roleHeader = c.req.header('x-archway-role');
      const role: ActorContext['role'] =
        roleHeader === 'rep' || roleHeader === 'read_only' ? roleHeader : 'admin';
      const actorId = c.req.header('x-archway-actor-id') ?? 'standalone_operator';
      const teamIdsHeader = c.req.header('x-archway-team-ids');
      const teamIds = teamIdsHeader ? teamIdsHeader.split(',').map((s) => s.trim()).filter(Boolean) : [];
      actor = {
        orgId,
        actorId,
        actorKind: 'person',
        sourceKind,
        role,
        teamIds,
      };
      authMeta = { mode: 'standalone_token', name: actorId };
    }

    if (!actor) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid Bearer token' } }, 401);
    }

    // Agent principal defense-in-depth guards across REST + MCP
    if (actor.agentPrincipal) {
      const p = c.req.path;
      const isMutationMethod = c.req.method !== 'GET' && c.req.method !== 'HEAD';
      const isGovernanceAdminPath =
        p.startsWith('/v1/webhooks') ||
        p.startsWith('/v1/agents/principals') ||
        p === '/v1/agents/kill-switch' ||
        p === '/v1/governance/bootstrap' ||
        p.startsWith('/v1/governance/bootstrap/') ||
        p.startsWith('/v1/admin') ||
        p.startsWith('/v1/scim/') ||
        p.startsWith('/v1/warrants') ||
        p === '/v1/ops' ||
        p.startsWith('/v1/ops/') ||
        p.startsWith('/v1/auth/standalone/users') ||
        p === '/v1/config' ||
        p.startsWith('/v1/config/');
      if (isGovernanceAdminPath) {
        return c.json(
          {
            ok: false,
            error: {
              code: 'AGENT_ADMIN_FORBIDDEN',
              message: 'Agent principals cannot manage webhooks, agent keys, kill switch, governance bootstrap, or org admin settings',
            },
          },
          403,
        );
      }

      const isReadOnlyPost =
        c.req.method === 'POST' &&
        (p === '/v1/mcp' ||
          p === '/v1/agents/simulate' ||
          p === '/v1/search/hybrid' ||
          p === '/v1/nl-filter' ||
          p === '/v1/quotes/price-preview' ||
          // Exact routes: a caller chooses the last segment of many mutation paths.
          p === '/v1/analytics/query' ||
          /^\/v1\/objects\/[^/]+\/query$/.test(p));

      if (actor.agentPrincipal.autonomyRung === 'shadow_mode' && isMutationMethod && !isReadOnlyPost) {
        return c.json(
          {
            ok: false,
            error: {
              code: 'SHADOW_MODE_ONLY',
              message: `Agent '${actor.agentPrincipal.slug}' is in shadow_mode; use /v1/agents/simulate or /v1/mcp with explicitly granted tools (such as crm_queue_proposal). Writes require /v1/mcp, not REST`,
              remediation: buildErrorRemediation('SHADOW_MODE_ONLY'),
            },
          },
          403,
        );
      }

      // REST has no per-tool policy, so agents write through /v1/mcp.
      if (isMutationMethod && !isReadOnlyPost) {
        return c.json(
          {
            ok: false,
            error: {
              code: 'AGENT_SCOPED_TO_MCP',
              message: `Agent '${actor.agentPrincipal.slug}' must execute mutations through /v1/mcp`,
              remediation: buildErrorRemediation('AGENT_SCOPED_TO_MCP'),
            },
          },
          403,
        );
      }

      let chargesMutationBudget = isMutationMethod && !isReadOnlyPost;
      if (c.req.method === 'POST' && p === '/v1/mcp') {
        const rpcBody = (await c.req.raw.clone().json().catch(() => null)) as
          | { method?: unknown; params?: { name?: unknown } }
          | null;
        const rpcMethod = typeof rpcBody?.method === 'string' ? rpcBody.method : '';
        if (MCP_READ_ONLY_RPC_METHODS.has(rpcMethod) || rpcMethod.startsWith('notifications/')) {
          chargesMutationBudget = false;
        } else if (rpcMethod === 'tools/call') {
          const toolName = typeof rpcBody?.params?.name === 'string' ? rpcBody.params.name : '';
          chargesMutationBudget = !isMcpToolReadOnly(toolName);
        } else {
          chargesMutationBudget = true;
        }
      }

      // Per-agent hourly mutation budget guard + live observability headers.
      // Uses atomic PostgreSQL counters across API processes/restarts when PG is active,
      // with an in-memory fallback only for unit/fixture repos without a Postgres pool.
      if (hasLivePostgresPool) {
        if (chargesMutationBudget) {
          const budget = await consumeAgentMutationBudget(
            { pool: cfg.repo.pool, orgId: actor.orgId },
            {
              principalId: actor.agentPrincipal.id,
              maxPerHour: actor.agentPrincipal.maxMutationsPerHour,
            },
          );
          c.header('X-Agent-Slug', actor.agentPrincipal.slug);
          c.header('X-Agent-Autonomy-Rung', actor.agentPrincipal.autonomyRung);
          c.header('X-Agent-Mutations-Limit', String(budget.limit));
          c.header('X-Agent-Mutations-Remaining', String(budget.remaining));
          c.header('X-Agent-Mutations-Reset', budget.resetAt);
          if (!budget.allowed) {
            return c.json(
              {
                ok: false,
                error: {
                  code: 'AGENT_BUDGET_EXCEEDED',
                  message: `Agent '${actor.agentPrincipal.slug}' exceeded ${budget.limit} mutations/hour`,
                  details: { reset_at: budget.resetAt },
                  remediation: buildErrorRemediation('AGENT_BUDGET_EXCEEDED'),
                },
              },
              429,
            );
          }
        } else {
          const usage = await getAgentMutationBudgetUsage(
            { pool: cfg.repo.pool, orgId: actor.orgId },
            {
              principalId: actor.agentPrincipal.id,
              maxPerHour: actor.agentPrincipal.maxMutationsPerHour,
            },
          );
          c.header('X-Agent-Slug', actor.agentPrincipal.slug);
          c.header('X-Agent-Autonomy-Rung', actor.agentPrincipal.autonomyRung);
          c.header('X-Agent-Mutations-Limit', String(usage.limit));
          c.header('X-Agent-Mutations-Remaining', String(usage.remaining));
          c.header('X-Agent-Mutations-Reset', usage.resetAt);
        }
      } else if (agentMutationBuckets) {
        const hourStart = Math.floor(Date.now() / AGENT_HOUR_MS) * AGENT_HOUR_MS;
        const resetAt = new Date(hourStart + AGENT_HOUR_MS).toISOString();
        const bucketKey = `${actor.orgId}:${actor.agentPrincipal.id}`;
        let ab = agentMutationBuckets.get(bucketKey);
        if (!ab || ab.windowStart !== hourStart) {
          if (agentMutationBuckets.size >= MAX_RATE_BUCKET_ORGS) {
            const oldest = agentMutationBuckets.keys().next().value;
            if (oldest !== undefined) agentMutationBuckets.delete(oldest);
          }
          ab = { windowStart: hourStart, count: 0 };
          agentMutationBuckets.set(bucketKey, ab);
        }
        if (chargesMutationBudget) {
          if (ab.count >= actor.agentPrincipal.maxMutationsPerHour) {
            c.header('X-Agent-Slug', actor.agentPrincipal.slug);
            c.header('X-Agent-Autonomy-Rung', actor.agentPrincipal.autonomyRung);
            c.header('X-Agent-Mutations-Limit', String(actor.agentPrincipal.maxMutationsPerHour));
            c.header('X-Agent-Mutations-Remaining', '0');
            c.header('X-Agent-Mutations-Reset', resetAt);
            return c.json(
              {
                ok: false,
                error: {
                  code: 'AGENT_BUDGET_EXCEEDED',
                  message: `Agent '${actor.agentPrincipal.slug}' exceeded ${actor.agentPrincipal.maxMutationsPerHour} mutations/hour`,
                  details: { reset_at: resetAt },
                  remediation: buildErrorRemediation('AGENT_BUDGET_EXCEEDED'),
                },
              },
              429,
            );
          }
          ab.count += 1;
        }
        c.header('X-Agent-Slug', actor.agentPrincipal.slug);
        c.header('X-Agent-Autonomy-Rung', actor.agentPrincipal.autonomyRung);
        c.header('X-Agent-Mutations-Limit', String(actor.agentPrincipal.maxMutationsPerHour));
        c.header(
          'X-Agent-Mutations-Remaining',
          String(Math.max(0, actor.agentPrincipal.maxMutationsPerHour - ab.count)),
        );
        c.header('X-Agent-Mutations-Reset', resetAt);
      }
    }

    // Per-org O(1) bounded two-window sliding rate limit (60s window backed by cached crm_org_quotas.api_rpm_limit)
    const nowMs = Date.now();
    const windowStart = Math.floor(nowMs / RATE_WINDOW_MS) * RATE_WINDOW_MS;
    let bucket = orgRateBuckets.get(actor.orgId);
    if (!bucket) {
      if (orgRateBuckets.size >= MAX_RATE_BUCKET_ORGS) {
        const oldest = orgRateBuckets.keys().next().value;
        if (oldest !== undefined) orgRateBuckets.delete(oldest);
      }
      bucket = { windowStart, count: 0, prevCount: 0 };
      orgRateBuckets.set(actor.orgId, bucket);
    } else if (bucket.windowStart !== windowStart) {
      bucket.prevCount = bucket.windowStart === windowStart - RATE_WINDOW_MS ? bucket.count : 0;
      bucket.windowStart = windowStart;
      bucket.count = 0;
    }
    const elapsedFraction = (nowMs - windowStart) / RATE_WINDOW_MS;
    const effectiveCount = bucket.prevCount * (1 - elapsedFraction) + bucket.count;
    const quota = await phase4.getOrgQuotas(actor.orgId);
    if (effectiveCount >= quota.api_rpm_limit) {
      return c.json(
        {
          ok: false,
          error: {
            code: 'RATE_LIMIT_EXCEEDED',
            message: `Org '${actor.orgId}' exceeded ${quota.api_rpm_limit} requests/min`,
          },
        },
        429,
      );
    }
    bucket.count += 1;

    c.set('actor', actor);
    if (authMeta) c.set('authMeta', authMeta);

    const idemKey = c.req.header('idempotency-key')?.trim();
    const isIdempotentWrite =
      Boolean(idemKey && idemKey.length <= 128) &&
      (c.req.method === 'POST' || c.req.method === 'PUT' || c.req.method === 'PATCH' || c.req.method === 'DELETE') &&
      c.req.path !== '/v1/mcp' &&
      c.req.path !== '/v1/agent/ask/stream' &&
      !c.req.path.endsWith('/query') &&
      !c.req.path.endsWith('/export.csv') &&
      c.req.path !== '/v1/search/hybrid' &&
      c.req.path !== '/v1/nl-filter' &&
      c.req.path !== '/v1/agents/simulate';

    if (isIdempotentWrite && idemKey) {
      const rawBody = await c.req.raw.clone().text().catch(() => '');
      const reqUrl = new URL(c.req.url, 'http://local');
      const requestDigest = computeRestIdempotencyDigest(c.req.method, c.req.path, rawBody, {
        searchParams: reqUrl.searchParams,
        warrantHeader: c.req.header('x-archway-warrant'),
      });
      const actorScope = buildRestIdempotencyActorScope(actor.actorId, c.req.method, c.req.path);

      if (restIdempotency) {
        const reconcileStaleClaim = resolveCriticalRouteStaleClaimReconciler(c.req.method, c.req.path, {
          actorId: actor.actorId,
          rawBody,
        });
        const claimResult = await restIdempotency.claim(actor.orgId, {
          actorScope,
          idempotencyKey: idemKey,
          requestDigestSha256: requestDigest,
          ttlMs: IDEMPOTENCY_TTL_MS,
          staleInProgressMs: idempotencyStaleInProgressMs,
          ...(reconcileStaleClaim ? { reconcileStaleClaim } : {}),
        });

        if (claimResult.kind === 'conflict') {
          return c.json(
            {
              ok: false,
              error: {
                code: 'IDEMPOTENCY_KEY_REUSED',
                message: 'Idempotency-Key was already used with a different request payload.',
                remediation: buildErrorRemediation('IDEMPOTENCY_KEY_REUSED'),
              },
            },
            409,
          );
        }

        if (claimResult.kind === 'in_progress') {
          return c.json(
            {
              ok: false,
              error: {
                code: 'IDEMPOTENCY_REQUEST_IN_PROGRESS',
                message: 'A request with this Idempotency-Key is currently in progress. Retry shortly.',
              },
            },
            409,
            { 'retry-after': '1' },
          );
        }

        if (claimResult.kind === 'receipt_uncertain') {
          return c.json(
            {
              ok: false,
              error: {
                code: 'IDEMPOTENCY_RECEIPT_UNCERTAIN',
                message:
                  'A prior request with this Idempotency-Key may have committed, but its durable receipt could not be saved. Reconcile the target resource before retrying with a fresh Idempotency-Key.',
                details: {
                  idempotency_key: idemKey,
                  prior_status: claimResult.statusCode,
                  reconciliation_required: true,
                  ...(claimResult.details ?? {}),
                },
                remediation: buildErrorRemediation('IDEMPOTENCY_RECEIPT_UNCERTAIN'),
              },
            },
            409,
          );
        }

        if (claimResult.kind === 'reconciled') {
          return buildIdempotentReplayResponse(
            claimResult.statusCode,
            claimResult.contentType,
            claimResult.responseBody,
            idemKey,
            { reconciled: true },
          );
        }

        if (claimResult.kind === 'replay') {
          return buildIdempotentReplayResponse(
            claimResult.statusCode,
            claimResult.contentType,
            claimResult.responseBody,
            idemKey,
          );
        }

        let activeClaimToken = claimResult.claimToken;
        let leaseTouchInFlight: Promise<void> | null = null;
        let settlingLease = false;
        let completedInTx = false;
        const leaseHeartbeat = setInterval(() => {
          if (settlingLease || leaseTouchInFlight) return;
          leaseTouchInFlight = restIdempotency
            .touchLease(actor.orgId, {
              actorScope,
              idempotencyKey: idemKey,
              requestDigestSha256: requestDigest,
              claimToken: activeClaimToken,
              ttlMs: IDEMPOTENCY_TTL_MS,
            })
            .then((refreshedToken) => {
              if (refreshedToken) {
                activeClaimToken = refreshedToken;
              }
            })
            .catch(() => {})
            .finally(() => {
              leaseTouchInFlight = null;
            });
        }, idempotencyHeartbeatMs);
        leaseHeartbeat.unref?.();

        const stopLeaseHeartbeat = async (): Promise<void> => {
          settlingLease = true;
          clearInterval(leaseHeartbeat);
          if (leaseTouchInFlight) {
            await leaseTouchInFlight;
          }
        };

        c.set('restIdempotency', {
          idempotencyKey: idemKey,
          actorScope,
          requestDigestSha256: requestDigest,
          ttlMs: IDEMPOTENCY_TTL_MS,
          getClaimToken: () => activeClaimToken,
          pauseHeartbeat: async () => {
            await stopLeaseHeartbeat();
            return activeClaimToken;
          },
          markCompletedInTx: () => {
            completedInTx = true;
          },
          isCompletedInTx: () => completedInTx,
        });

        let completed = false;
        let shouldRelease = true;
        try {
          await runWithLocalLedgerActor(actor, () => next());
          await stopLeaseHeartbeat();
          if (completedInTx) {
            completed = true;
            shouldRelease = false;
            try {
              c.header('X-Idempotency-Key', idemKey);
            } catch {
              // Ignore if downstream returned an immutable Response header map
            }
          } else {
            const status = c.res.status;
            if (isCacheableIdempotentStatus(status)) {
              const isSuccess2xx = status >= 200 && status < 300;
              const compactBody = buildCompactUncachedReceiptBody(status);
              const tryCompactComplete = async (): Promise<boolean> => {
                try {
                  return await restIdempotency.complete(actor.orgId, {
                    actorScope,
                    idempotencyKey: idemKey,
                    requestDigestSha256: requestDigest,
                    claimToken: activeClaimToken,
                    statusCode: status,
                    contentType: IDEMPOTENCY_UNCACHED_CONTENT_TYPE,
                    responseBody: compactBody,
                    ttlMs: IDEMPOTENCY_TTL_MS,
                  });
                } catch {
                  return false;
                }
              };
              const tryMarkReceiptUncertain = async (): Promise<void> => {
                try {
                  await restIdempotency.markReceiptUncertain(actor.orgId, {
                    actorScope,
                    idempotencyKey: idemKey,
                    requestDigestSha256: requestDigest,
                    claimToken: activeClaimToken,
                    statusCode: status,
                  });
                } catch {
                  // Keep claim row unreleased even if PostgreSQL is temporarily unreachable.
                }
              };

              const captured = await captureCacheableIdempotentResponse(c.res);
              // Do not cache 409 delivery-uncertain state-machine guard responses so operator
              // reconciliation (confirm-sent / release-for-retry) immediately takes effect on retry.
              const isTransientUncertainGuard =
                status === 409 &&
                captured !== null &&
                /"(?:EMAIL_DELIVERY_UNCERTAIN|QUOTE_DELIVERY_UNCERTAIN|MAILBOX_SEND_DELIVERY_UNCERTAIN|DELIVERY_UNCERTAIN)"/.test(
                  captured.responseBody,
                );
              if (isTransientUncertainGuard) {
                shouldRelease = true;
              } else if (captured) {
                try {
                  completed = await restIdempotency.complete(actor.orgId, {
                    actorScope,
                    idempotencyKey: idemKey,
                    requestDigestSha256: requestDigest,
                    claimToken: activeClaimToken,
                    statusCode: status,
                    contentType: captured.contentType,
                    responseBody: captured.responseBody,
                    ttlMs: IDEMPOTENCY_TTL_MS,
                  });
                  if (!completed && isSuccess2xx) {
                    await tryMarkReceiptUncertain();
                  }
                  shouldRelease = false;
                } catch {
                  completed = await tryCompactComplete();
                  if (!completed && isSuccess2xx) {
                    await tryMarkReceiptUncertain();
                  }
                  shouldRelease = !completed && !isSuccess2xx;
                }
              } else {
                completed = await tryCompactComplete();
                if (!completed && isSuccess2xx) {
                  await tryMarkReceiptUncertain();
                }
                shouldRelease = !completed && !isSuccess2xx;
              }

              if (completed) {
                try {
                  c.header('X-Idempotency-Key', idemKey);
                } catch {
                  // Ignore if downstream returned an immutable Response header map
                }
              }
            }
          }
        } finally {
          await stopLeaseHeartbeat();
          if (shouldRelease && !completedInTx) {
            await restIdempotency
              .release(actor.orgId, {
                actorScope,
                idempotencyKey: idemKey,
                requestDigestSha256: requestDigest,
                claimToken: activeClaimToken,
              })
              .catch(() => {});
          }
        }
        return;
      }

      const cacheKey = `${actor.orgId}:${actorScope}:${idemKey}`;
      const existing = idempotencyFallbackCache?.get(cacheKey);
      if (existing && existing.expiresAt > nowMs) {
        if (existing.bodyHash !== requestDigest) {
          return c.json(
            {
              ok: false,
              error: {
                code: 'IDEMPOTENCY_KEY_REUSED',
                message: 'Idempotency-Key was already used with a different request payload.',
                remediation: buildErrorRemediation('IDEMPOTENCY_KEY_REUSED'),
              },
            },
            409,
          );
        }
        return buildIdempotentReplayResponse(
          existing.status,
          existing.contentType,
          existing.responseText,
          idemKey,
        );
      }

      const inflight = idempotencyFallbackInFlight?.get(cacheKey);
      if (inflight) {
        if (inflight.bodyHash !== requestDigest) {
          return c.json(
            {
              ok: false,
              error: {
                code: 'IDEMPOTENCY_KEY_REUSED',
                message: 'Idempotency-Key was already used with a different request payload.',
                remediation: buildErrorRemediation('IDEMPOTENCY_KEY_REUSED'),
              },
            },
            409,
          );
        }
        const settled = await inflight.promise;
        if (settled) {
          return buildIdempotentReplayResponse(
            settled.status,
            settled.contentType,
            settled.responseText,
            idemKey,
          );
        }
      }

      let resolveInFlight!: (val: { status: number; contentType: string | null; responseText: string } | null) => void;
      const inFlightPromise = new Promise<{ status: number; contentType: string | null; responseText: string } | null>(
        (resolve) => {
          resolveInFlight = resolve;
        },
      );
      idempotencyFallbackInFlight?.set(cacheKey, { bodyHash: requestDigest, promise: inFlightPromise });

      let settledValue: { status: number; contentType: string | null; responseText: string } | null = null;
      try {
        await runWithLocalLedgerActor(actor, () => next());
        const status = c.res.status;
        if (isCacheableIdempotentStatus(status) && idempotencyFallbackCache) {
          const captured = await captureCacheableIdempotentResponse(c.res);
          const storedContentType = captured ? captured.contentType : IDEMPOTENCY_UNCACHED_CONTENT_TYPE;
          const storedResponseText = captured
            ? captured.responseBody
            : buildCompactUncachedReceiptBody(status);
          settledValue = {
            status,
            contentType: storedContentType,
            responseText: storedResponseText,
          };
          if (idempotencyFallbackCache.size >= MAX_IDEMPOTENCY_ENTRIES) {
            const oldest = idempotencyFallbackCache.keys().next().value;
            if (oldest !== undefined) idempotencyFallbackCache.delete(oldest);
          }
          idempotencyFallbackCache.set(cacheKey, {
            bodyHash: requestDigest,
            status,
            contentType: storedContentType,
            responseText: storedResponseText,
            expiresAt: nowMs + IDEMPOTENCY_TTL_MS,
          });
          try {
            c.header('X-Idempotency-Key', idemKey);
          } catch {
            // Ignore if downstream returned an immutable Response header map
          }
        }
      } finally {
        idempotencyFallbackInFlight?.delete(cacheKey);
        resolveInFlight(settledValue);
      }
      return;
    }

    await runWithLocalLedgerActor(actor, () => next());
  });
}
