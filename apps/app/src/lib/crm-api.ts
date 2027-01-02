import { createHash } from 'node:crypto';
import { cache } from 'react';
import { cookies, headers } from 'next/headers';
import {
  getCookieNames,
  readConsoleConfig,
  readConsoleSessionFromCookie,
  type ConsoleSession,
  type ConsoleSignInConfig,
} from './console-session';
import {
  isSecureStandaloneRequest,
  readStandaloneSessionFromCookies,
  type StandaloneSession,
} from './standalone-session';
import {
  DEMO_COMPANIES,
  DEMO_CUSTOM_CONTRACTS,
  DEMO_DEALS,
  DEMO_METADATA,
  DEMO_PEOPLE,
  getDemoPipelineBoard,
  getDemoRecordContext,
  getDemoTodayBriefing,
} from './demo-data';
import {
  getPreviewCatalogBootstrap,
  getPreviewGovernanceBootstrap,
  getPreviewInboxBootstrap,
  getPreviewReportsBootstrap,
} from './preview-bootstraps';
import { getCurrentQuarter } from './quarters';

export interface RequestConsoleAuth {
  readonly consoleConfigured: boolean;
  readonly allowStandaloneFallback: boolean;
  readonly allowUnauthenticatedLocal: boolean;
  readonly apiConfigured: boolean;
  readonly cfg: ConsoleSignInConfig | null;
  readonly session: ConsoleSession | null;
  readonly standaloneSession: StandaloneSession | null;
}

export function isPreviewFallbackAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const baseUrl = (env.CRM_API_URL ?? '').trim();
  if (!baseUrl) return true;
  return env.ARCHWAY_PREVIEW_MODE === '1';
}

export async function resolveRequestConsoleAuth(deps: {
  getCookie: (name: string) => string | undefined;
  getHeader: (name: string) => string | null;
  env?: NodeJS.ProcessEnv;
}): Promise<RequestConsoleAuth> {
  const env = deps.env ?? process.env;
  const allowStandaloneFallback = env.ARCHWAY_CRM_ALLOW_STANDALONE_FALLBACK === '1';
  const allowUnauthenticatedLocal = env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL === '1';
  const apiConfigured = Boolean((env.CRM_API_URL ?? '').trim());

  const readStandalone = (): StandaloneSession | null => {
    if (!apiConfigured) return null;
    const secure = isSecureStandaloneRequest({
      forwardedProto: deps.getHeader('x-forwarded-proto'),
      env,
    });
    return readStandaloneSessionFromCookies(deps.getCookie, { secure, env });
  };

  try {
    const cfg = readConsoleConfig(env);
    if (!cfg) {
      return {
        consoleConfigured: false,
        allowStandaloneFallback: true,
        allowUnauthenticatedLocal,
        apiConfigured,
        cfg: null,
        session: null,
        standaloneSession: readStandalone(),
      };
    }
    const rawSession = deps.getCookie(getCookieNames(cfg).sessionCookie);
    const session = await readConsoleSessionFromCookie(rawSession, cfg);
    return {
      consoleConfigured: true,
      allowStandaloneFallback,
      allowUnauthenticatedLocal,
      apiConfigured,
      cfg,
      session,
      standaloneSession: !session && allowStandaloneFallback ? readStandalone() : null,
    };
  } catch {
    return {
      consoleConfigured: true,
      allowStandaloneFallback,
      allowUnauthenticatedLocal,
      apiConfigured,
      cfg: null,
      session: null,
      standaloneSession: allowStandaloneFallback ? readStandalone() : null,
    };
  }
}

export const getRequestConsoleAuth = cache(async (): Promise<RequestConsoleAuth> => {
  const [cookieStore, headerStore] = await Promise.all([
    Promise.resolve().then(() => cookies()).catch(() => null),
    Promise.resolve().then(() => headers()).catch(() => null),
  ]);
  return resolveRequestConsoleAuth({
    getCookie: (name) => cookieStore?.get(name)?.value,
    getHeader: (name) => headerStore?.get(name) ?? null,
  });
});

function getApiConfig() {
  const baseUrl = (process.env.CRM_API_URL ?? '').trim().replace(/\/+$/, '');
  const token = process.env.ARCHWAY_CRM_TOKEN ?? 'dev_crm_token';
  const orgId = process.env.ARCHWAY_CRM_ORG_ID ?? 'org_demo';
  const actorId = process.env.ARCHWAY_CRM_ACTOR_ID ?? 'operator';
  return { baseUrl, token, orgId, actorId };
}

export async function crmServerFetch<T>(
  apiPath: string,
  init?: RequestInit,
): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string; retryAfter?: string | null }> {
  const { baseUrl, token, orgId, actorId } = getApiConfig();
  if (!baseUrl) {
    return { ok: false, status: 503, error: 'CRM_API_URL not configured' };
  }

  const auth = await getRequestConsoleAuth();
  const authHeaders: Record<string, string> = {};
  if (auth.session) {
    // Forward the verified Console OAuth 2.1 access token so crm-api enforces
    // Postgres 18 FORCE RLS strictly on the signed-in user's Console org & role.
    authHeaders.authorization = `Bearer ${auth.session.accessToken}`;
  } else if (auth.consoleConfigured && !auth.allowStandaloneFallback) {
    return { ok: false, status: 401, error: 'Sign in with Archway Console required' };
  } else if (auth.standaloneSession) {
    authHeaders.authorization = `Bearer ${auth.standaloneSession.token}`;
    authHeaders['x-archway-channel'] = 'in_app';
  } else if (auth.allowUnauthenticatedLocal) {
    authHeaders.authorization = `Bearer ${token}`;
    authHeaders['x-archway-org-id'] = orgId;
    authHeaders['x-archway-actor-id'] = actorId;
    authHeaders['x-archway-role'] = 'admin';
    authHeaders['x-archway-channel'] = 'in_app';
  } else {
    return { ok: false, status: 401, error: 'Sign in required' };
  }

  try {
    const res = await fetch(`${baseUrl}${apiPath}`, {
      ...init,
      cache: 'no-store',
      headers: {
        'content-type': 'application/json',
        ...authHeaders,
        ...(init?.headers ?? {}),
      },
    });
    const json = (await res.json().catch(() => null)) as (T & { ok?: boolean; error?: { message?: string } }) | null;
    if (!json) {
      return {
        ok: false,
        status: res.status >= 500 ? res.status : 502,
        retryAfter: res.headers.get('retry-after'),
        error: `HTTP ${res.status}`,
      };
    }
    if (!res.ok || json?.ok === false) {
      return { ok: false, status: res.status, retryAfter: res.headers.get('retry-after'), error: json?.error?.message ?? `HTTP ${res.status}` };
    }
    return { ok: true, data: json };
  } catch (err) {
    return { ok: false, status: 503, error: err instanceof Error ? err.message : 'API unreachable' };
  }
}

const SHELL_SSR_CACHE_TTL_MS = 5_000;
const METADATA_SSR_CACHE_TTL_MS = 15_000;
const SSR_CACHE_MAX_ENTRIES = 500;

interface SsrCacheEntry<T> {
  value: T;
  expiresAt: number;
}

const shellSsrCache = new Map<string, SsrCacheEntry<NonNullable<Awaited<ReturnType<typeof loadShellSummaryLive>>>>>();
const metadataSsrCache = new Map<string, SsrCacheEntry<typeof DEMO_METADATA & { source: 'live' }>>();

export function invalidateServerReadCaches(): void {
  shellSsrCache.clear();
  metadataSsrCache.clear();
}

function setBoundedSsrCache<T>(map: Map<string, SsrCacheEntry<T>>, key: string, value: T, ttlMs: number): void {
  if (map.size >= SSR_CACHE_MAX_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, { value, expiresAt: Date.now() + ttlMs });
}

async function computeSsrAuthScopeKey(includeActor: boolean): Promise<string | null> {
  const { baseUrl, token, orgId, actorId } = getApiConfig();
  if (!baseUrl) return null;
  const auth = await getRequestConsoleAuth();
  if (auth.session) {
    const raw = includeActor
      ? `${baseUrl}|console|${auth.session.actor.orgId}|${auth.session.actor.subject}|${auth.session.accessToken}`
      : `${baseUrl}|console|${auth.session.actor.orgId}|${auth.session.accessToken}`;
    return createHash('sha256').update(raw).digest('hex');
  }
  if (auth.consoleConfigured && !auth.allowStandaloneFallback) {
    return null;
  }
  if (auth.standaloneSession) {
    const raw = includeActor
      ? `${baseUrl}|standalone_user|${auth.standaloneSession.user.orgId}|${auth.standaloneSession.user.id}|${auth.standaloneSession.token}`
      : `${baseUrl}|standalone_user|${auth.standaloneSession.user.orgId}|${auth.standaloneSession.token}`;
    return createHash('sha256').update(raw).digest('hex');
  }
  if (!auth.allowUnauthenticatedLocal) {
    return null;
  }
  const raw = includeActor
    ? `${baseUrl}|standalone|${orgId}|${actorId}|${token}`
    : `${baseUrl}|standalone|${orgId}|${token}`;
  return createHash('sha256').update(raw).digest('hex');
}

async function loadShellSummaryLive() {
  const live = await crmServerFetch<{
    pendingDecisionsCount: number;
    customObjects: Array<{ slug: string; pluralName: string }>;
    notifications?: Array<{
      id: string;
      kind: string;
      title: string;
      body: string | null;
      href: string | null;
      read_at: string | null;
      created_at: string;
    }>;
    unreadNotificationsCount?: number;
  }>('/v1/shell');
  if (!live.ok || !live.data || !Array.isArray(live.data.customObjects) ||
      !Number.isInteger(live.data.pendingDecisionsCount) || live.data.pendingDecisionsCount < 0 ||
      !Number.isInteger(live.data.unreadNotificationsCount) || Number(live.data.unreadNotificationsCount) < 0 || !Array.isArray(live.data.notifications)) return null;
  return {
    pendingDecisionsCount: live.data.pendingDecisionsCount,
    customObjects: live.data.customObjects,
    notifications: live.data.notifications ?? [],
    unreadNotificationsCount: Number(live.data.unreadNotificationsCount ?? 0),
    source: 'live' as const,
  };
}

export class ReadFailure extends Error {
  constructor(readonly status: number, readonly retryAfter?: string | null) { super('CRM read failed'); }
}

export const fetchMetadata = cache(async () => {
  const scopeKey = await computeSsrAuthScopeKey(true);
  if (scopeKey) {
    const hit = metadataSsrCache.get(scopeKey);
    if (hit && hit.expiresAt > Date.now()) return hit.value;
  }
  const live = await crmServerFetch<typeof DEMO_METADATA>('/v1/metadata');
  if (live.ok) {
    const val = { ...live.data, source: 'live' as const };
    if (scopeKey) setBoundedSsrCache(metadataSsrCache, scopeKey, val, METADATA_SSR_CACHE_TTL_MS);
    return val;
  }
  if (!isPreviewFallbackAllowed()) throw new ReadFailure(live.status);
  return { ...DEMO_METADATA, source: 'preview' as const };
});

export const fetchShellSummary = cache(async () => {
  const scopeKey = await computeSsrAuthScopeKey(true);
  if (scopeKey) {
    const hit = shellSsrCache.get(scopeKey);
    if (hit && hit.expiresAt > Date.now()) return hit.value;
  }
  const live = await loadShellSummaryLive();
  if (live) {
    if (scopeKey) setBoundedSsrCache(shellSsrCache, scopeKey, live, SHELL_SSR_CACHE_TTL_MS);
    return live;
  }
  if (!isPreviewFallbackAllowed()) return {
    source: 'failed' as const, pendingDecisionsCount: undefined, customObjects: [], notifications: undefined, unreadNotificationsCount: undefined,
  };
  const demoToday = getDemoTodayBriefing();
  const now = Date.now();
  return {
    pendingDecisionsCount: demoToday.summary.pendingDecisionsCount,
    customObjects: DEMO_METADATA.objects
      .filter((o) => o.kind === 'custom')
      .map((o) => ({ slug: String(o.slug), pluralName: String(o.plural_name) })),
    notifications: [
      {
        id: '01890000-0000-7000-8000-000000000901',
        kind: 'deal_room_question',
        title: 'Maya Chen asked a question on Northstar Q1 Wholesale Rollout',
        body: 'Can we confirm Net-30 invoicing starts after first pallet delivery?',
        href: `/records/deal/${String(DEMO_DEALS[0]?.id ?? '')}`,
        read_at: null,
        created_at: new Date(now - 14 * 60_000).toISOString(),
      },
      {
        id: '01890000-0000-7000-8000-000000000902',
        kind: 'mention',
        title: 'alex mentioned you in deal activity',
        body: '@operator Please review the revised 5% volume tier before Friday close.',
        href: `/records/deal/${String(DEMO_DEALS[0]?.id ?? '')}`,
        read_at: null,
        created_at: new Date(now - 55 * 60_000).toISOString(),
      },
      {
        id: '01890000-0000-7000-8000-000000000903',
        kind: 'quote_signed',
        title: 'Priya Raman (legal) signed Northstar Quote v1',
        body: 'Waiting on Daniel Ortiz (finance).',
        href: `/records/deal/${String(DEMO_DEALS[0]?.id ?? '')}`,
        read_at: new Date(now - 3 * 3600_000).toISOString(),
        created_at: new Date(now - 5 * 3600_000).toISOString(),
      },
    ],
    unreadNotificationsCount: 2,
    source: 'preview' as const,
  };
});

// The preview has a labelled USD subtotal. The API leaves cross-currency amounts unavailable.
type LiveToday = Omit<ReturnType<typeof getDemoTodayBriefing>, 'source'>;
type LiveBoard = Omit<ReturnType<typeof getDemoPipelineBoard>, 'source'>;
type NullableFields<T, K extends keyof T> = Omit<T, K> & { [P in K]: T[P] | null };

export const fetchTodayBriefing = cache(async () => {
  const live = await crmServerFetch<Omit<LiveToday, 'summary'> & {
    summary: NullableFields<LiveToday['summary'], 'openPipelineCents' | 'weightedPipelineCents' | 'currency'>;
  }>('/v1/today');
  if (live.ok) return { ...live.data, source: 'live' as const };
  if (!isPreviewFallbackAllowed()) throw new ReadFailure(live.status);
  return getDemoTodayBriefing();
});

type CurrencyTotalsMap = Record<
  string,
  { dealCount: number; rawCents: number; weightedCents: number; rottingCount?: number }
>;

export const fetchPipelineBoard = cache(async (pipelineSlug?: string) => {
  const basePath = pipelineSlug
    ? `/v1/pipelines/${encodeURIComponent(pipelineSlug)}/board`
    : '/v1/pipelines/board';
  const path = `${basePath}?stage_limit=25`;
  const live = await crmServerFetch<Omit<LiveBoard, 'totals' | 'columns'> & {
    sqlScopedAggregates?: boolean;
    paginated?: boolean;
    stageLimit?: number;
    sort?: 'amount_desc' | 'updated_desc';
    availableOwners?: string[];
    totals: NullableFields<LiveBoard['totals'], 'rawCents' | 'weightedCents' | 'currency'> & {
      openDealCount?: number;
      rottingCount?: number;
      totalsByCurrency?: CurrencyTotalsMap;
      openTotalsByCurrency?: CurrencyTotalsMap;
    };
    columns: Array<
      NullableFields<LiveBoard['columns'][number], 'rawCents' | 'weightedCents'> & {
        rottingCount?: number;
        totalsByCurrency?: CurrencyTotalsMap;
        nextCursor?: string | null;
        hasMore?: boolean;
      }
    >;
  }>(path);
  if (live.ok) return { ...live.data, source: 'live' as const };
  if (live.status === 404) {
    return {
      source: 'live' as const,
      pipeline: { slug: pipelineSlug ?? 'default', name: 'Pipeline' },
      availablePipelines: [],
      availableOwners: [] as string[],
      totals: {
        dealCount: 0,
        openDealCount: 0,
        rottingCount: 0,
        rawCents: 0,
        weightedCents: 0,
        currency: 'USD',
        totalsByCurrency: {} as CurrencyTotalsMap,
        openTotalsByCurrency: {} as CurrencyTotalsMap,
      },
      columns: [],
    };
  }
  if (!isPreviewFallbackAllowed()) throw new ReadFailure(live.status);
  return getDemoPipelineBoard();
});

export const fetchRecordContext = cache(async (slug: string, id: string) => {
  const live = await crmServerFetch<Omit<NonNullable<ReturnType<typeof getDemoRecordContext>>, 'source'>>(
    `/v1/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(id)}/context`,
  );
  if (live.ok) return { ...live.data, source: 'live' as const };
  if (!isPreviewFallbackAllowed()) throw new ReadFailure(live.status);
  const sample = getDemoRecordContext(slug, id);
  if (!sample) throw new ReadFailure(404);
  return sample;
});

export const fetchEstateSignals = cache(async (slug: string, id: string) => {
  if (slug !== 'deal' && slug !== 'company' && slug !== 'person') return null;
  const query = new URLSearchParams({ object_slug: slug, record_id: id });
  const live = await crmServerFetch<{
    commerce_orders_count: number;
    commerce_gmv_cents: number;
    subscription_mrr_cents: number;
    subscription_risk_band: 'healthy' | 'watch' | 'at_risk';
    open_critical_tickets: number;
    campaign_touches_count: number;
    upsell_blocked: boolean;
    upsell_blocked_reason: string | null;
    currency: string;
    excluded_currencies: string[];
    signals: Array<{
      source: 'commerce' | 'subscriptions' | 'helpdesk' | 'campaigns';
      severity: 'info' | 'warning' | 'critical';
      headline: string;
      detail: string;
      occurred_at: string;
    }>;
  }>(`/v1/estate/signals?${query}`);
  if (live.ok && Array.isArray(live.data.signals)) {
    return live.data;
  }
  if (!isPreviewFallbackAllowed()) return null;
  const now = Date.now();
  return {
    currency: 'USD',
    excluded_currencies: [],
    commerce_orders_count: 3,
    commerce_gmv_cents: 14_200_000,
    subscription_mrr_cents: 1_850_000,
    subscription_risk_band: 'watch' as const,
    open_critical_tickets: 1,
    campaign_touches_count: 4,
    upsell_blocked: true,
    upsell_blocked_reason:
      'Open critical Helpdesk ticket requires resolution before issuing upsell or renewal expansion quotes.',
    signals: [
      {
        source: 'helpdesk' as const,
        severity: 'critical' as const,
        headline: 'P1 Cold-chain pallet delivery exception',
        detail: 'Ticket #HD-4921 escalated for Northstar Roasters.',
        occurred_at: new Date(now - 2 * 3600_000).toISOString(),
      },
      {
        source: 'commerce' as const,
        severity: 'info' as const,
        headline: 'Wholesale Order #ORD-8821 ($48,000)',
        detail: 'Paid via Net-30 ACH settlement.',
        occurred_at: new Date(now - 36 * 3600_000).toISOString(),
      },
      {
        source: 'subscriptions' as const,
        severity: 'warning' as const,
        headline: 'Annual replenishment contract renewal in 42 days',
        detail: '$18,500/mo recurring wholesale tier.',
        occurred_at: new Date(now - 72 * 3600_000).toISOString(),
      },
    ],
  };
});

export const fetchInboxBootstrap = cache(async (): Promise<Record<string, unknown> | null> => {
  const live = await crmServerFetch<Record<string, unknown>>('/v1/inbox/bootstrap');
  if (live.ok) return live.data;
  if (!isPreviewFallbackAllowed()) return null;
  return getPreviewInboxBootstrap();
});

export const fetchCatalogBootstrap = cache(async (): Promise<Record<string, unknown> | null> => {
  const live = await crmServerFetch<Record<string, unknown>>('/v1/catalog/bootstrap');
  if (live.ok) return live.data;
  if (!isPreviewFallbackAllowed()) return null;
  return getPreviewCatalogBootstrap();
});

export const fetchReportsBootstrap = cache(
  async (quarter = getCurrentQuarter()): Promise<Record<string, unknown> | null> => {
    const live = await crmServerFetch<Record<string, unknown>>(
      `/v1/reports/bootstrap?quarter=${encodeURIComponent(quarter)}`,
    );
    if (live.ok) return live.data;
    if (!isPreviewFallbackAllowed()) return null;
    return getPreviewReportsBootstrap(quarter);
  },
);

export const fetchGovernanceBootstrap = cache(async (): Promise<Record<string, unknown> | null> => {
  const live = await crmServerFetch<Record<string, unknown>>('/v1/governance/bootstrap');
  if (live.ok) return live.data;
  if (!isPreviewFallbackAllowed()) return null;
  return getPreviewGovernanceBootstrap();
});

export type LocalWarrantStatus = 'pending' | 'approved' | 'rejected' | 'consumed' | 'expired';

export interface LocalWarrantRecord {
  id: string;
  org_id: string;
  action_id: string;
  action: string;
  target: string;
  subject: string;
  input_digest_sha256: string;
  status: LocalWarrantStatus;
  requested_by: string;
  requested_actor_kind: string;
  approved_by: string | null;
  summary: string | null;
  reason: string | null;
  expires_at: string;
  consumed_at: string | null;
  created_at: string;
  updated_at: string;
}

export type WarrantLedgerMode = 'local' | 'external' | 'preview' | 'unauthorized' | 'unavailable';

export interface WarrantsListResult {
  mode: WarrantLedgerMode;
  warrants: LocalWarrantRecord[];
  errorStatus?: number;
  errorMessage?: string;
}

export interface WarrantDetailResult {
  mode: WarrantLedgerMode;
  warrant: LocalWarrantRecord | null;
  notFound?: boolean;
  errorStatus?: number;
  errorMessage?: string;
}

export function getPreviewWarrants(nowMs = Date.now()): LocalWarrantRecord[] {
  const dealId = String(DEMO_DEALS[0]?.id ?? '01944444-3000-7000-8000-000000000001');
  const dealTitle = String(DEMO_DEALS[0]?.title ?? 'Northstar Q1 Regional Wholesale Rollout');
  return [
    {
      id: '01890000-0000-7000-8000-000000009001',
      org_id: 'org_demo',
      action_id: 'act_local_6f72675f64656d6f_000000000000000000000001',
      action: 'crm.deal.close_won',
      target: `deal:${dealId}`,
      subject: 'org:org_demo',
      input_digest_sha256: '9e4c8b02d6a1f47c5520a1b8e3c7d904128a5f6b7c8d9e0f1a2b3c4d5e6f7081',
      status: 'pending',
      requested_by: 'agent:deal-desk-bot',
      requested_actor_kind: 'agent',
      approved_by: null,
      summary: `Move ${dealTitle} to Closed Won ($48,000)`,
      reason: null,
      expires_at: new Date(nowMs + 30 * 60_000).toISOString(),
      consumed_at: null,
      created_at: new Date(nowMs - 4 * 60_000).toISOString(),
      updated_at: new Date(nowMs - 4 * 60_000).toISOString(),
    },
    {
      id: '01890000-0000-7000-8000-000000009002',
      org_id: 'org_demo',
      action_id: 'act_local_6f72675f64656d6f_000000000000000000000002',
      action: 'crm.issue_quote',
      target: 'quote:01944444-5000-7000-8000-000000000001',
      subject: `deal:${dealId}`,
      input_digest_sha256: '4a1f9c08e2b7d31490ab67cd5512ef3490ab12cd34ef567890abcdef12345678',
      status: 'consumed',
      requested_by: 'agent:sales-follow-up',
      requested_actor_kind: 'agent',
      approved_by: 'user:preview_admin',
      summary: 'Send Quote v2 ($48,000) externally to maya@example.com',
      reason: 'receipt:succeeded:rcpt_preview_quote_v2',
      expires_at: new Date(nowMs - 15 * 60_000).toISOString(),
      consumed_at: new Date(nowMs - 42 * 60_000).toISOString(),
      created_at: new Date(nowMs - 50 * 60_000).toISOString(),
      updated_at: new Date(nowMs - 42 * 60_000).toISOString(),
    },
  ];
}

export async function fetchPendingWarrants(
  opts: { status?: LocalWarrantStatus | 'all'; limit?: number } = {},
): Promise<WarrantsListResult> {
  const status = opts.status ?? 'pending';
  const limit = opts.limit ?? 50;
  const qs = new URLSearchParams({ status, limit: String(limit) });
  const live = await crmServerFetch<{
    ok: boolean;
    mode?: 'local' | 'external';
    warrants?: LocalWarrantRecord[];
  }>(`/v1/warrants/pending?${qs.toString()}`);
  if (live.ok) {
    return {
      mode: live.data.mode === 'external' ? 'external' : 'local',
      warrants: Array.isArray(live.data.warrants) ? live.data.warrants : [],
    };
  }
  if (isPreviewFallbackAllowed()) {
    const sample = getPreviewWarrants();
    const filtered = status === 'all' ? sample : sample.filter((w) => w.status === status);
    return { mode: 'preview', warrants: filtered.slice(0, limit) };
  }
  if (live.status === 401 || live.status === 403) {
    return { mode: 'unauthorized', warrants: [], errorStatus: live.status, errorMessage: live.error };
  }
  return { mode: 'unavailable', warrants: [], errorStatus: live.status, errorMessage: live.error };
}

export async function fetchWarrantByActionId(actionId: string): Promise<WarrantDetailResult> {
  const trimmed = actionId.trim();
  if (!trimmed) {
    return { mode: 'local', warrant: null, notFound: true };
  }
  const live = await crmServerFetch<{
    ok: boolean;
    mode?: 'local' | 'external';
    warrant?: LocalWarrantRecord | null;
  }>(`/v1/warrants/${encodeURIComponent(trimmed)}`);
  if (live.ok) {
    if (live.data.mode === 'external') {
      return { mode: 'external', warrant: null };
    }
    const warrant = live.data.warrant ?? null;
    return { mode: 'local', warrant, notFound: !warrant };
  }
  if (isPreviewFallbackAllowed()) {
    const found = getPreviewWarrants().find((w) => w.action_id === trimmed) ?? null;
    return { mode: 'preview', warrant: found, notFound: !found };
  }
  if (live.status === 404) {
    return { mode: 'local', warrant: null, notFound: true, errorStatus: 404, errorMessage: live.error };
  }
  if (live.status === 401 || live.status === 403) {
    return { mode: 'unauthorized', warrant: null, errorStatus: live.status, errorMessage: live.error };
  }
  return { mode: 'unavailable', warrant: null, errorStatus: live.status, errorMessage: live.error };
}

export interface AgentProposalRecord {
  id: string;
  org_id?: string;
  kind: string;
  intent: string;
  confidence_bps?: number;
  risk: string;
  status: string;
  object_slug: string;
  record_id: string;
  deal_id?: string | null;
  person_id?: string | null;
  person_email?: string | null;
  person_name?: string | null;
  headline: string;
  rationale: string;
  draft_reply_subject?: string | null;
  draft_reply_text?: string | null;
  payload_json?: Record<string, unknown>;
  ledger_action_id?: string | null;
  ledger_receipt_id?: string | null;
  created_by?: string | null;
  created_at?: string;
  updated_at?: string;
}

export async function fetchAgentProposals(
  opts: { status?: 'pending' | 'approved' | 'declined' | 'executed' | 'expired' | 'all'; limit?: number } = {},
): Promise<AgentProposalRecord[]> {
  const status = opts.status ?? 'pending';
  const limit = opts.limit ?? 50;
  const qs = new URLSearchParams({ status, limit: String(limit) });
  const live = await crmServerFetch<{ ok: boolean; proposals?: AgentProposalRecord[] }>(
    `/v1/agent-proposals?${qs.toString()}`,
  );
  if (live.ok && Array.isArray(live.data.proposals)) {
    return live.data.proposals;
  }
  return [];
}

export async function fetchDirectoryRecords(slug: string, filter?: unknown, sort?: unknown) {
  const live = await crmServerFetch<{ rows: Array<Record<string, unknown>>; nextCursor: unknown }>(
    `/v1/objects/${encodeURIComponent(slug)}/query`,
    {
      method: 'POST',
      body: JSON.stringify({ filter: filter ?? null, sort: sort ?? null, limit: 50 }),
    },
  );
  if (live.ok) {
    return {
      rows: live.data.rows,
      hasMore: Boolean(live.data.nextCursor),
      nextCursor: live.data.nextCursor ?? null,
      source: 'live' as const,
    };
  }
  if (!isPreviewFallbackAllowed()) throw new ReadFailure(live.status, live.retryAfter);
  const rows =
    slug === 'company'
      ? DEMO_COMPANIES
      : slug === 'person'
        ? DEMO_PEOPLE
        : slug === 'deal'
          ? DEMO_DEALS
          : DEMO_CUSTOM_CONTRACTS;
  return { rows, hasMore: false, nextCursor: null, source: 'preview' as const };
}
