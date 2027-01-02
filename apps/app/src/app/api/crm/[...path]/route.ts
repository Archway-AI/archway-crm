import { NextRequest, NextResponse } from 'next/server';
import { publicGovernanceData } from '@/lib/governance-bootstrap';
import {
  getCookieNames,
  readConsoleConfig,
  readConsoleSessionFromCookie,
} from '@/lib/console-session';
import {
  isSecureStandaloneRequest,
  readStandaloneSessionFromCookies,
} from '@/lib/standalone-session';
import { invalidateServerReadCaches } from '@/lib/crm-api';
import { handlePreviewCrmRequest } from '@/lib/preview-simulator/index';

export const dynamic = 'force-dynamic';

const FORWARDED_REQUEST_HEADERS = [
  'idempotency-key',
  'x-idempotency-key',
  'if-match',
  'x-archway-warrant',
] as const;

const CSV_PASSTHROUGH_HEADERS = [
  'content-disposition',
  'x-export-truncated',
  'x-export-row-count',
  'x-export-limit-rows',
  'x-export-limit-bytes',
] as const;

const NO_STORE_EXACT_PATHS = new Set([
  'webhooks/transcripts/config',
  'bulk/csv/manifests',
  'migrations/jobs',
  'warrants',
  'subscriptions',
  'analytics/saas-metrics',
  'lists',
  'records/merges',
]);

const NO_STORE_PREFIXES = [
  'bulk/csv/manifests/',
  'migrations/jobs/',
  'warrants/',
  'ops/delivery-health',
  'subscriptions/',
  'lists/',
  'records/merges/',
] as const;

const NO_STORE_MAILBOX_RE =
  /^mailboxes\/[^/]+\/(?:backfill(?:\/|$)|verify-reply-routing$|reply-routing-status$)/;

function shouldAddNoStoreHeader(joined: string): boolean {
  return (
    NO_STORE_EXACT_PATHS.has(joined) ||
    NO_STORE_PREFIXES.some((prefix) => joined.startsWith(prefix)) ||
    NO_STORE_MAILBOX_RE.test(joined)
  );
}

function getUpstreamConfig() {
  return {
    baseUrl: (process.env.CRM_API_URL ?? '').trim().replace(/\/+$/, ''),
    token: process.env.ARCHWAY_CRM_TOKEN ?? 'dev_crm_token',
    orgId: process.env.ARCHWAY_CRM_ORG_ID ?? 'org_demo',
    actorId: process.env.ARCHWAY_CRM_ACTOR_ID ?? 'operator',
  };
}

async function resolveUpstreamAuthHeaders(
  req: NextRequest,
  config: ReturnType<typeof getUpstreamConfig>,
): Promise<{ headers: Record<string, string> } | { errorResponse: NextResponse }> {
  const authHeaders: Record<string, string> = {};
  const allowStandaloneFallback = process.env.ARCHWAY_CRM_ALLOW_STANDALONE_FALLBACK === '1';
  const allowUnauthenticatedLocal = process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL === '1';
  let consoleConfigured = false;
  let consoleAccessToken: string | null = null;

  try {
    const cfg = readConsoleConfig();
    if (cfg) {
      consoleConfigured = true;
      const rawCookie = req.cookies.get(getCookieNames(cfg).sessionCookie)?.value;
      const session = await readConsoleSessionFromCookie(rawCookie, cfg);
      consoleAccessToken = session?.accessToken ?? null;
    }
  } catch {
    consoleConfigured = true;
  }

  if (consoleAccessToken) {
    authHeaders.authorization = `Bearer ${consoleAccessToken}`;
    authHeaders['x-archway-channel'] = 'in_app';
    return { headers: authHeaders };
  }

  if (consoleConfigured && !allowStandaloneFallback) {
    return {
      errorResponse: NextResponse.json(
        {
          ok: false,
          error: {
            code: 'AUTH_REQUIRED',
            message: 'Sign in with Archway Console to access this workspace.',
          },
        },
        { status: 401 },
      ),
    };
  }

  const secure = isSecureStandaloneRequest({
    url: req.nextUrl?.href ?? req.url,
    forwardedProto: req.headers.get('x-forwarded-proto'),
  });
  const standaloneSession = readStandaloneSessionFromCookies(
    (name) => req.cookies.get(name)?.value,
    { secure },
  );

  if (standaloneSession) {
    authHeaders.authorization = `Bearer ${standaloneSession.token}`;
    authHeaders['x-archway-channel'] = 'in_app';
    return { headers: authHeaders };
  }

  if (allowUnauthenticatedLocal) {
    authHeaders.authorization = `Bearer ${config.token}`;
    authHeaders['x-archway-org-id'] = config.orgId;
    authHeaders['x-archway-actor-id'] = config.actorId;
    authHeaders['x-archway-role'] = 'admin';
    authHeaders['x-archway-channel'] = 'in_app';
    return { headers: authHeaders };
  }

  return {
    errorResponse: NextResponse.json(
      {
        ok: false,
        error: {
          code: 'AUTH_REQUIRED',
          message: 'Sign in to access this workspace.',
        },
      },
      { status: 401 },
    ),
  };
}

function isReadOnlyPost(method: string, joined: string): boolean {
  return (
    method === 'POST' &&
    (joined.endsWith('/query') ||
      joined.endsWith('/export.csv') ||
      joined === 'cadences/preview-batch' ||
      joined === 'nl-filter' ||
      joined === 'search/hybrid' ||
      joined === 'quotes/price-preview' ||
      joined === 'agents/simulate')
  );
}

async function handleProxy(req: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const { path } = await context.params;
  const joined = path.join('/');
  const config = getUpstreamConfig();
  const bodyText = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.text();

  if (config.baseUrl && process.env.ARCHWAY_PREVIEW_MODE !== '1') {
    const auth = await resolveUpstreamAuthHeaders(req, config);
    if ('errorResponse' in auth) return auth.errorResponse;

    const isSseStream =
      (joined === 'events/stream' && req.method === 'GET') ||
      (joined === 'agent/ask/stream' && req.method === 'POST');
    const forwardedHeaders: Record<string, string> = {};
    for (const headerName of FORWARDED_REQUEST_HEADERS) {
      const value = req.headers.get(headerName);
      if (value && value.trim()) {
        forwardedHeaders[headerName] = value.trim();
      }
    }

    try {
      const qs = req.nextUrl.search;
      const upstream = await fetch(`${config.baseUrl}/v1/${joined}${qs}`, {
        method: req.method,
        body: bodyText,
        cache: 'no-store',
        signal: isSseStream ? req.signal : undefined,
        headers: {
          ...(isSseStream
            ? {
                accept: 'text/event-stream',
                ...(req.method === 'POST' ? { 'content-type': 'application/json' } : {}),
              }
            : { 'content-type': 'application/json' }),
          ...forwardedHeaders,
          ...auth.headers,
        },
      });

      if (
        (isSseStream || upstream.headers.get('content-type')?.includes('text/event-stream')) &&
        upstream.ok &&
        upstream.body
      ) {
        return new Response(upstream.body, {
          status: upstream.status,
          headers: {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          },
        });
      }

      const ct = upstream.headers.get('content-type') ?? 'application/json';
      if (ct.includes('text/csv') && upstream.ok && upstream.body) {
        const csvHeaders: Record<string, string> = {
          'content-type': ct,
          'cache-control': upstream.headers.get('cache-control') ?? 'no-store',
          'x-content-type-options': 'nosniff',
        };
        for (const h of CSV_PASSTHROUGH_HEADERS) {
          const val = upstream.headers.get(h);
          if (val) csvHeaders[h] = val;
        }
        return new Response(upstream.body, { status: upstream.status, headers: csvHeaders });
      }

      const isBinary =
        ct.includes('application/pdf') ||
        ct.includes('application/octet-stream') ||
        ct.startsWith('image/') ||
        ct.includes('openxmlformats');
      if (isBinary) {
        const bytes = await upstream.arrayBuffer();
        const passthroughHeaders: Record<string, string> = {
          'content-type': ct,
          'x-content-type-options': 'nosniff',
        };
        const disp = upstream.headers.get('content-disposition');
        if (disp) passthroughHeaders['content-disposition'] = disp;
        return new NextResponse(bytes, { status: upstream.status, headers: passthroughHeaders });
      }

      const text = await upstream.text();
      if (upstream.ok && req.method !== 'GET' && req.method !== 'HEAD' && !isReadOnlyPost(req.method, joined)) {
        invalidateServerReadCaches();
      }
      if (joined === 'governance/bootstrap' && upstream.ok) {
        return NextResponse.json(publicGovernanceData(JSON.parse(text)), {
          headers: { 'Cache-Control': 'no-store' },
        });
      }
      return new NextResponse(text, {
        status: upstream.status,
        headers: {
          'content-type': ct,
          ...(upstream.status === 429 ? { 'Retry-After': upstream.headers.get('Retry-After') ?? '60' } : {}),
          ...(shouldAddNoStoreHeader(joined) ? { 'Cache-Control': 'no-store' } : {}),
        },
      });
    } catch {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: 'UPSTREAM_UNAVAILABLE',
            message: 'CRM API is unavailable. Check the record before retrying.',
          },
        },
        { status: 503 },
      );
    }
  }

  return handlePreviewCrmRequest({
    req,
    path,
    joined,
    bodyText,
    orgId: config.orgId,
    actorId: config.actorId,
  });
}

export const GET = handleProxy;
export const POST = handleProxy;
export const PATCH = handleProxy;
export const PUT = handleProxy;
export const DELETE = handleProxy;
