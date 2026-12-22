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

function getApiConfig() {
  const baseUrl = (process.env.CRM_API_URL ?? '').replace(/\/+$/, '');
  const token = process.env.ARCHWAY_CRM_TOKEN ?? 'dev_crm_token';
  const orgId = process.env.ARCHWAY_CRM_ORG_ID ?? 'org_demo';
  const actorId = process.env.ARCHWAY_CRM_ACTOR_ID ?? 'operator';
  return { baseUrl, token, orgId, actorId };
}

export async function crmServerFetch<T>(
  apiPath: string,
  init?: RequestInit,
): Promise<{ ok: true; data: T } | { ok: false; status: number; error: string }> {
  const { baseUrl, token, orgId, actorId } = getApiConfig();
  if (!baseUrl) {
    return { ok: false, status: 503, error: 'CRM_API_URL not configured' };
  }
  try {
    const res = await fetch(`${baseUrl}${apiPath}`, {
      ...init,
      cache: 'no-store',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'x-archway-org-id': orgId,
        'x-archway-actor-id': actorId,
        'x-archway-role': 'admin',
        ...(init?.headers ?? {}),
      },
    });
    const json = (await res.json()) as T & { ok?: boolean; error?: { message?: string } };
    if (!res.ok) {
      return { ok: false, status: res.status, error: json?.error?.message ?? `HTTP ${res.status}` };
    }
    return { ok: true, data: json };
  } catch (err) {
    return { ok: false, status: 503, error: err instanceof Error ? err.message : 'API unreachable' };
  }
}

export async function fetchMetadata() {
  const live = await crmServerFetch<typeof DEMO_METADATA>('/v1/metadata');
  if (live.ok) return { ...live.data, source: 'live' as const };
  return { ...DEMO_METADATA, source: 'preview' as const };
}

export async function fetchTodayBriefing() {
  const live = await crmServerFetch<Omit<ReturnType<typeof getDemoTodayBriefing>, 'source'>>('/v1/today');
  if (live.ok) return { ...live.data, source: 'live' as const };
  return getDemoTodayBriefing();
}

export async function fetchPipelineBoard(pipelineSlug?: string) {
  const path = pipelineSlug
    ? `/v1/pipelines/${encodeURIComponent(pipelineSlug)}/board`
    : '/v1/pipelines/board';
  const live = await crmServerFetch<Omit<ReturnType<typeof getDemoPipelineBoard>, 'source'>>(path);
  if (live.ok) return { ...live.data, source: 'live' as const };
  return getDemoPipelineBoard();
}

export async function fetchRecordContext(slug: string, id: string) {
  const live = await crmServerFetch<Omit<ReturnType<typeof getDemoRecordContext>, 'source'>>(
    `/v1/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(id)}/context`,
  );
  if (live.ok) return { ...live.data, source: 'live' as const };
  return getDemoRecordContext(slug, id);
}

export async function fetchDirectoryRecords(slug: string, filter?: unknown, sort?: unknown) {
  const live = await crmServerFetch<{ rows: Array<Record<string, unknown>>; nextCursor: unknown }>(
    `/v1/objects/${encodeURIComponent(slug)}/query`,
    {
      method: 'POST',
      body: JSON.stringify({ filter: filter ?? null, sort: sort ?? null, limit: 50 }),
    },
  );
  if (live.ok) return { rows: live.data.rows, source: 'live' as const };
  const rows =
    slug === 'company'
      ? DEMO_COMPANIES
      : slug === 'person'
        ? DEMO_PEOPLE
        : slug === 'deal'
          ? DEMO_DEALS
          : DEMO_CUSTOM_CONTRACTS;
  return { rows, source: 'preview' as const };
}
