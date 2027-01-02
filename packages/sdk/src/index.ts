import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createPlatformExtendedSdkMethods } from './platform-extended.js';
import { createV24SdkMethods } from './v24.js';
import { createV25SdkMethods } from './v25.js';
import { createWave12SdkMethods } from './wave12.js';

export interface CrmClientConfig {
  baseUrl: string;
  token: string;
  orgId?: string;
  actorId?: string;
  role?: 'admin' | 'rep' | 'read_only';
  maxRetries?: number;
  fetchImpl?: typeof fetch;
}

export interface CadenceBatchInput {
  sequence_slug: string;
  person_ids: string[];
  mailbox_ids?: string[];
  max_batch_size?: number;
}

export interface CadenceTemplateConfirmation {
  template_id: string;
  template_revision: string;
}

export interface RecordQueryCursor {
  sort_value: string | number | boolean | null;
  record_id: string;
}

export interface QueryRecordsOptions {
  filter?: unknown;
  sort?: unknown;
  cursor?: RecordQueryCursor | string | null;
  limit?: number;
  compact?: boolean;
  fields?: string[];
}

export interface QueryRecordsResponse<T = Record<string, unknown>> {
  ok: true;
  rows: T[];
  nextCursor: RecordQueryCursor | null;
}

export interface IterateRecordsOptions extends QueryRecordsOptions {
  /**
   * Optional upper bound on pages fetched. Omit to exhaust all pages.
   * When set and the server still returns a `nextCursor` on the final allowed page,
   * throws `PaginationLimitExceededError` (carrying `nextCursor`) unless `allowTruncate: true`.
   */
  maxPages?: number;
  /**
   * When `true` alongside `maxPages`, stops silently at `maxPages` instead of throwing
   * `PaginationLimitExceededError`. Defaults to `false`.
   */
  allowTruncate?: boolean;
}

export interface ListInboxThreadsOptions {
  limit?: number;
  cursor?: string | null;
  status?: 'open' | 'snoozed' | 'closed';
  assignee?: string;
}

export interface ListInboxThreadsResponse<T = Record<string, unknown>> {
  ok: true;
  threads: T[];
  next_cursor: string | null;
}

export interface AgentBudgetSnapshot {
  slug: string | null;
  autonomyRung: string | null;
  limit: number | null;
  remaining: number | null;
}

export class CrmApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
    public readonly remediation?: { action: string; suggested_tool?: string; hint: string },
  ) {
    super(message);
    this.name = 'CrmApiError';
  }
}

export class PaginationCursorLoopError extends Error {
  readonly code = 'PAGINATION_CURSOR_LOOP' as const;
  constructor(
    public readonly cursor: RecordQueryCursor | string,
    public readonly pagesFetched: number,
    public readonly itemsYielded: number,
    message?: string,
  ) {
    super(
      message ??
        `Pagination aborted after ${pagesFetched} page(s) (${itemsYielded} items): server returned a repeating cursor`,
    );
    this.name = 'PaginationCursorLoopError';
  }
}

export class PaginationLimitExceededError extends Error {
  readonly code = 'PAGINATION_LIMIT_EXCEEDED' as const;
  constructor(
    public readonly maxPages: number,
    public readonly nextCursor: RecordQueryCursor,
    public readonly pagesFetched: number,
    public readonly itemsYielded: number,
    message?: string,
  ) {
    super(
      message ??
        `Pagination stopped at maxPages=${maxPages} after yielding ${itemsYielded} item(s) with more pages remaining; pass nextCursor to resume or allowTruncate: true`,
    );
    this.name = 'PaginationLimitExceededError';
  }
}

export function verifyArchwayWebhookSignature(input: {
  secret: string;
  signatureHeader: string;
  rawBody: string | Buffer;
  maxAgeSeconds?: number;
  nowUnixSeconds?: number;
}): { valid: boolean; reason?: string; timestamp?: number } {
  const parts = Object.fromEntries(
    input.signatureHeader
      .split(',')
      .map((seg) => seg.trim().split('=', 2))
      .filter((pair): pair is [string, string] => pair.length === 2),
  );
  const ts = Number(parts.t);
  const sigHex = parts.v1 ?? '';
  if (!Number.isFinite(ts) || !/^[0-9a-f]{64}$/i.test(sigHex)) {
    return { valid: false, reason: 'Malformed x-archway-signature header' };
  }
  const now = input.nowUnixSeconds ?? Math.floor(Date.now() / 1000);
  const maxAge = input.maxAgeSeconds ?? 300;
  if (Math.abs(now - ts) > maxAge) {
    return { valid: false, reason: 'Webhook signature timestamp outside replay window', timestamp: ts };
  }
  const payload = typeof input.rawBody === 'string' ? input.rawBody : input.rawBody.toString('utf8');
  const expected = createHmac('sha256', input.secret).update(`${ts}.${payload}`).digest('hex');
  const a = Buffer.from(sigHex, 'hex');
  const b = Buffer.from(expected, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { valid: false, reason: 'Signature digest mismatch', timestamp: ts };
  }
  return { valid: true, timestamp: ts };
}

function canonicalJsonKey(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJsonKey(item))).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJsonKey(v)}`).join(',')}}`;
}

export function createCrmClient(cfg: CrmClientConfig) {
  const baseUrl = cfg.baseUrl.replace(/\/+$/, '');
  const fetchFn = cfg.fetchImpl ?? fetch;
  const maxRetries = Math.min(Math.max(cfg.maxRetries ?? 2, 0), 5);
  let lastBudget: AgentBudgetSnapshot = { slug: null, autonomyRung: null, limit: null, remaining: null };

  const request = async <T = Record<string, unknown>>(
    method: string,
    path: string,
    opts: { body?: unknown; idempotencyKey?: string; skipAuth?: boolean; expectText?: boolean } = {},
  ): Promise<T> => {
    const isWrite = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
    const isMcp = path === '/v1/mcp';
    const idemKey = opts.idempotencyKey ?? (isWrite && !isMcp ? randomUUID() : undefined);
    const body = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;

    let attempt = 0;
    while (true) {
      const headers: Record<string, string> = {};
      if (!opts.skipAuth) headers.authorization = `Bearer ${cfg.token}`;
      if (cfg.orgId) headers['x-archway-org-id'] = cfg.orgId;
      if (cfg.actorId) headers['x-archway-actor-id'] = cfg.actorId;
      if (cfg.role) headers['x-archway-role'] = cfg.role;
      if (idemKey) headers['idempotency-key'] = idemKey;
      if (body !== undefined) headers['content-type'] = 'application/json';

      const res = await fetchFn(`${baseUrl}${path}`, {
        method,
        headers,
        body,
      });

      const slugHeader = res.headers.get('x-agent-slug');
      if (slugHeader) {
        lastBudget = {
          slug: slugHeader,
          autonomyRung: res.headers.get('x-agent-autonomy-rung'),
          limit: res.headers.get('x-agent-mutations-limit') ? Number(res.headers.get('x-agent-mutations-limit')) : null,
          remaining: res.headers.get('x-agent-mutations-remaining')
            ? Number(res.headers.get('x-agent-mutations-remaining'))
            : null,
        };
      }

      const retryable = res.status === 429 || (!isMcp && [502, 503, 504].includes(res.status));
      if (retryable && attempt < maxRetries) {
        attempt += 1;
        await new Promise((r) => setTimeout(r, 150 * attempt));
        continue;
      }

      if (opts.expectText) {
        const text = await res.text();
        if (!res.ok) throw new CrmApiError(res.status, 'HTTP_ERROR', text || `HTTP ${res.status}`);
        return text as T;
      }

      const json = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: { code?: string; message?: string; details?: unknown; remediation?: CrmApiError['remediation'] };
      };
      if (!res.ok) {
        throw new CrmApiError(
          res.status,
          json.error?.code ?? 'API_ERROR',
          json.error?.message ?? `Request failed (${res.status})`,
          json.error?.details,
          json.error?.remediation,
        );
      }
      return json as T;
    }
  };

  let rpcSeq = 0;

  return {
    get lastAgentBudget(): AgentBudgetSnapshot {
      return { ...lastBudget };
    },
    healthz: () => request('GET', '/healthz', { skipAuth: true }),
    getAgentCard: () => request('GET', '/v1/agent-card.json', { skipAuth: true }),
    getLlmsTxt: () => request<string>('GET', '/v1/llms.txt', { skipAuth: true, expectText: true }),
    getOpenApi: () => request('GET', '/v1/openapi.json', { skipAuth: true }),

    queryRecords: <T = Record<string, unknown>>(
      slug: string,
      opts: QueryRecordsOptions = {},
    ) => request<QueryRecordsResponse<T>>('POST', `/v1/objects/${encodeURIComponent(slug)}/query`, { body: opts }),
    async *iterateRecords<T = Record<string, unknown>>(
      slug: string,
      opts: IterateRecordsOptions = {},
    ): AsyncGenerator<T, void, undefined> {
      const { maxPages, allowTruncate = false, cursor: initialCursor, ...rest } = opts;
      let cap: number | null = null;
      if (maxPages !== undefined) {
        if (!Number.isFinite(maxPages) || Math.floor(maxPages) < 1) {
          throw new RangeError('maxPages must be a positive integer');
        }
        cap = Math.floor(maxPages);
      }

      let cursor: RecordQueryCursor | string | null | undefined = initialCursor;
      const seenCursorKeys = new Set<string>();
      if (initialCursor != null && initialCursor !== '') {
        seenCursorKeys.add(canonicalJsonKey(initialCursor));
      }

      let pagesFetched = 0;
      let itemsYielded = 0;
      while (true) {
        const body: QueryRecordsOptions = cursor !== undefined ? { ...rest, cursor } : { ...rest };
        const res = await request<QueryRecordsResponse<T>>(
          'POST',
          `/v1/objects/${encodeURIComponent(slug)}/query`,
          { body },
        );
        pagesFetched += 1;
        const rows = Array.isArray(res.rows) ? res.rows : [];
        for (const row of rows) {
          itemsYielded += 1;
          yield row;
        }
        const nextCursor =
          res.nextCursor ??
          ((res as unknown as { next_cursor?: RecordQueryCursor | null }).next_cursor ?? null);
        if (!nextCursor) break;

        const nextCursorKey = canonicalJsonKey(nextCursor);
        if (seenCursorKeys.has(nextCursorKey)) {
          throw new PaginationCursorLoopError(nextCursor, pagesFetched, itemsYielded);
        }
        seenCursorKeys.add(nextCursorKey);

        if (cap !== null && pagesFetched >= cap) {
          if (allowTruncate) break;
          throw new PaginationLimitExceededError(cap, nextCursor, pagesFetched, itemsYielded);
        }
        cursor = nextCursor;
      }
    },
    createRecord: (slug: string, data: Record<string, unknown>, idempotencyKey?: string) =>
      request('POST', `/v1/objects/${encodeURIComponent(slug)}/records`, { body: data, idempotencyKey }),
    getRecord: (slug: string, id: string) =>
      request('GET', `/v1/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(id)}`),
    getRecord360: (slug: string, id: string, compact = false) =>
      request(
        'GET',
        `/v1/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(id)}/360${compact ? '?compact=1' : ''}`,
      ),
    updateRecord: (slug: string, id: string, patch: Record<string, unknown>, idempotencyKey?: string) =>
      request('PATCH', `/v1/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(id)}`, {
        body: patch,
        idempotencyKey,
      }),
    archiveRecord: (slug: string, id: string) =>
      request('DELETE', `/v1/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(id)}`),

    hybridSearch: (query: string, opts: { object_slugs?: string[]; limit?: number } = {}) =>
      request('POST', '/v1/search/hybrid', { body: { query, ...opts } }),
    simulate: (input: Record<string, unknown>) => request('POST', '/v1/agents/simulate', { body: input }),
    getForecast: (opts: { quarter?: string; currency?: string } = {}) => {
      const qs = new URLSearchParams();
      if (opts.quarter) qs.set('quarter', opts.quarter);
      if (opts.currency) qs.set('currency', opts.currency);
      const q = qs.toString();
      return request('GET', `/v1/forecast${q ? `?${q}` : ''}`);
    },

    listLeases: (opts: { object_slug?: string; record_id?: string; holder_agent_slug?: string } = {}) => {
      const qs = new URLSearchParams();
      if (opts.object_slug) qs.set('object_slug', opts.object_slug);
      if (opts.record_id) qs.set('record_id', opts.record_id);
      if (opts.holder_agent_slug) qs.set('holder_agent_slug', opts.holder_agent_slug);
      const q = qs.toString();
      return request('GET', `/v1/agents/leases${q ? `?${q}` : ''}`);
    },
    claimLease: (input: { object_slug: string; record_id: string; purpose: string; ttl_seconds?: number }) =>
      request('POST', '/v1/agents/leases', { body: input }),
    releaseLease: (input: { object_slug: string; record_id: string; lease_token?: string }) =>
      request('POST', '/v1/agents/leases/release', { body: input }),
    listRuns: (
      opts: {
        agent_slug?: string;
        handoff_to_agent?: string;
        object_slug?: string;
        record_id?: string;
        limit?: number;
      } = {},
    ) => {
      const qs = new URLSearchParams();
      if (opts.agent_slug) qs.set('agent_slug', opts.agent_slug);
      if (opts.handoff_to_agent) qs.set('handoff_to_agent', opts.handoff_to_agent);
      if (opts.object_slug) qs.set('object_slug', opts.object_slug);
      if (opts.record_id) qs.set('record_id', opts.record_id);
      if (opts.limit) qs.set('limit', String(opts.limit));
      const q = qs.toString();
      return request('GET', `/v1/agents/runs${q ? `?${q}` : ''}`);
    },
    logHandoff: (input: {
      summary: string;
      run_kind?: 'tool_call' | 'workflow' | 'handoff' | 'proposal' | 'eval';
      status?: 'running' | 'completed' | 'handoff' | 'blocked' | 'failed';
      object_slug?: string;
      record_id?: string;
      handoff_to_agent?: string;
      input?: Record<string, unknown>;
      output?: Record<string, unknown>;
      duration_ms?: number;
    }) => request('POST', '/v1/agents/runs', { body: input }),
    queueProposal: (input: Record<string, unknown>, idempotencyKey?: string) =>
      request('POST', '/v1/agent-proposals', { body: input, idempotencyKey }),

    getIntegrationsStatus: () => request('GET', '/v1/integrations/status'),
    startOAuthConnect: (
      provider: 'google' | 'microsoft',
      opts: { scope_preset?: 'mail_and_calendar' | 'mail_only' | 'calendar_only'; return_to?: string; login_hint?: string } = {},
    ) => request('POST', `/v1/oauth/${provider}/start`, { body: opts }),
    revokeOAuthBinding: (bindingRef: string) =>
      request('POST', '/v1/oauth/bindings/revoke', { body: { binding_ref: bindingRef } }),
    mintPortalLink: (input: {
      kind: 'quote_room' | 'lead_form' | 'booking_link';
      target_object_slug?: string;
      target_record_id?: string;
      slug?: string;
      expires_in_hours?: number;
      config?: Record<string, unknown>;
    }) => request('POST', '/v1/portals/tokens', { body: input }),

    listViews: (objectSlug?: string) =>
      request('GET', `/v1/views${objectSlug ? `?object_slug=${encodeURIComponent(objectSlug)}` : ''}`),
    saveView: (input: {
      slug: string;
      name: string;
      object_slug: string;
      view_type?: 'table' | 'board' | 'list';
      columns?: string[];
      filter?: Record<string, unknown> | null;
      sort?: Record<string, unknown> | null;
    }) => request('POST', '/v1/views', { body: input }),
    deleteView: (slug: string) => request('DELETE', `/v1/views/${encodeURIComponent(slug)}`),
    scanDuplicates: (slug: string, opts: { min_score_bps?: number; limit?: number } = {}) => {
      const qs = new URLSearchParams();
      if (opts.min_score_bps) qs.set('min_score_bps', String(opts.min_score_bps));
      if (opts.limit) qs.set('limit', String(opts.limit));
      const q = qs.toString();
      return request('GET', `/v1/objects/${encodeURIComponent(slug)}/duplicates${q ? `?${q}` : ''}`);
    },
    mergeRecords: (
      slug: string,
      input: {
        winner_id: string;
        loser_id: string;
        reason?: string;
        winning_fields?: Record<string, unknown>;
      },
      idempotencyKey?: string,
    ) => request('POST', `/v1/objects/${encodeURIComponent(slug)}/merge`, { body: input, idempotencyKey }),

    listInboxThreads: <T = Record<string, unknown>>(
      limitOrOpts?: number | ListInboxThreadsOptions,
    ) => {
      const opts: ListInboxThreadsOptions =
        typeof limitOrOpts === 'number' ? { limit: limitOrOpts } : (limitOrOpts ?? {});
      const qs = new URLSearchParams();
      if (opts.limit !== undefined) qs.set('limit', String(opts.limit));
      if (opts.cursor) qs.set('cursor', opts.cursor);
      if (opts.status) qs.set('status', opts.status);
      if (opts.assignee) qs.set('assignee', opts.assignee);
      const q = qs.toString();
      return request<ListInboxThreadsResponse<T>>('GET', `/v1/inbox/threads${q ? `?${q}` : ''}`);
    },
    listEmailTemplates: (category?: string) =>
      request('GET', `/v1/email-templates${category ? `?category=${encodeURIComponent(category)}` : ''}`),
    saveEmailTemplate: (input: {
      slug: string;
      name: string;
      category?: 'follow_up' | 'quote_send' | 'intro' | 'renewal' | 'onboarding' | 'other';
      subject_template: string;
      body_template: string;
    }) => request('POST', '/v1/email-templates', { body: input }),
    deleteEmailTemplate: (slug: string) => request('DELETE', `/v1/email-templates/${encodeURIComponent(slug)}`),

    getRevenueAnalytics: () => request('GET', '/v1/analytics/revenue'),
    getAttribution: (currency?: string) =>
      request('GET', `/v1/analytics/attribution${currency ? `?currency=${encodeURIComponent(currency)}` : ''}`),
    uploadDealDocument: (
      slug: string,
      id: string,
      input: {
        title: string;
        doc_kind?: 'w9' | 'msa' | 'soc2' | 'proposal_pdf' | 'order_form' | 'other';
        filename: string;
        content_type: string;
        content_base64: string;
        share_with_buyer_portal?: boolean;
      },
    ) =>
      request('POST', `/v1/objects/${encodeURIComponent(slug)}/records/${encodeURIComponent(id)}/documents/upload`, {
        body: input,
      }),
    downloadDealDocument: async (documentId: string): Promise<{ bytes: ArrayBuffer; contentType: string; filename: string | null }> => {
      const headers: Record<string, string> = { authorization: `Bearer ${cfg.token}` };
      if (cfg.orgId) headers['x-archway-org-id'] = cfg.orgId;
      if (cfg.actorId) headers['x-archway-actor-id'] = cfg.actorId;
      if (cfg.role) headers['x-archway-role'] = cfg.role;
      const res = await fetchFn(`${baseUrl}/v1/documents/${encodeURIComponent(documentId)}/download`, { headers });
      if (!res.ok) throw new CrmApiError(res.status, 'DOWNLOAD_ERROR', `Document download failed (${res.status})`);
      const cd = res.headers.get('content-disposition') ?? '';
      const fnMatch = /filename="([^"]+)"/.exec(cd);
      return {
        bytes: await res.arrayBuffer(),
        contentType: res.headers.get('content-type') ?? 'application/octet-stream',
        filename: fnMatch?.[1] ?? null,
      };
    },

    listRolePolicies: () => request('GET', '/v1/rbac/policies'),
    saveRolePolicy: (input: Record<string, unknown>) => request('POST', '/v1/rbac/policies', { body: input }),
    deleteRolePolicy: (slug: string) => request('DELETE', `/v1/rbac/policies/${encodeURIComponent(slug)}`),
    getEffectiveRolePolicy: () => request('GET', '/v1/rbac/effective'),
    listPlaybookRules: () => request('GET', '/v1/playbook-rules'),
    savePlaybookRule: (input: Record<string, unknown>) => request('POST', '/v1/playbook-rules', { body: input }),
    deletePlaybookRule: (slug: string) => request('DELETE', `/v1/playbook-rules/${encodeURIComponent(slug)}`),
    listReportWidgets: () => request('GET', '/v1/reports/widgets'),
    saveReportWidget: (input: Record<string, unknown>) => request('POST', '/v1/reports/widgets', { body: input }),
    deleteReportWidget: (slug: string) => request('DELETE', `/v1/reports/widgets/${encodeURIComponent(slug)}`),
    runCustomAnalyticsQuery: (input: {
      object_slug: string;
      metric: 'count' | 'sum_amount_cents' | 'avg_amount_cents' | 'sum_arr_cents';
      group_by?: string | null;
      filter_json?: Record<string, unknown> | null;
      limit?: number;
    }) => request('POST', '/v1/analytics/query', { body: input }),

    getEstateSignals: (objectSlug: string, recordId: string) =>
      request(
        'GET',
        `/v1/estate/signals?object_slug=${encodeURIComponent(objectSlug)}&record_id=${encodeURIComponent(recordId)}`,
      ),
    listEvalRuns: (agentSlugOrOpts?: string | { agent_slug?: string; limit?: number }) => {
      const opts =
        typeof agentSlugOrOpts === 'string' ? { agent_slug: agentSlugOrOpts } : (agentSlugOrOpts ?? {});
      const qs = new URLSearchParams();
      if (opts.agent_slug) qs.set('agent_slug', opts.agent_slug);
      if (opts.limit !== undefined) qs.set('limit', String(opts.limit));
      const q = qs.toString();
      return request('GET', `/v1/agents/eval/runs${q ? `?${q}` : ''}`);
    },
    runAgentEval: (input: { agent_slug: string; mode?: 'deterministic' | 'shadow_ai' }) =>
      request('POST', '/v1/agents/eval/runs', { body: input }),
    listDealMilestones: (dealId: string) => request('GET', `/v1/deals/${encodeURIComponent(dealId)}/milestones`),
    upsertDealMilestone: (dealId: string, input: Record<string, unknown>) =>
      request('POST', `/v1/deals/${encodeURIComponent(dealId)}/milestones`, { body: input }),
    listDealComments: (dealId: string) => request('GET', `/v1/deals/${encodeURIComponent(dealId)}/comments`),
    postDealComment: (dealId: string, input: { body_text: string; author_name?: string; quote_id?: string }) =>
      request('POST', `/v1/deals/${encodeURIComponent(dealId)}/comments`, { body: input }),
    setQuoteSigners: (quoteId: string, signers: Array<Record<string, unknown>>) =>
      request('PUT', `/v1/quotes/${encodeURIComponent(quoteId)}/signers`, { body: { signers } }),
    runPricingObjectionAutopilot: (input: Record<string, unknown>) =>
      request('POST', '/v1/autopilot/pricing-objection', { body: input }),
    runStaleDealRescue: (input: Record<string, unknown>) =>
      request('POST', '/v1/autopilot/stale-deal-rescue', { body: input }),
    ingestProviderTranscript: (
      provider: 'granola' | 'fireflies' | 'zoom' | 'google_meet' | 'recall_ai',
      input: { deal_id: string; payload: Record<string, unknown>; missing_stage_gate_fields?: string[] },
    ) => request('POST', `/v1/webhooks/transcripts/${encodeURIComponent(provider)}`, { body: input }),

    getTranscriptWebhookConfig: () => request('GET', '/v1/webhooks/transcripts/config'),
    listNotifications: (opts: { unread_only?: boolean; limit?: number } = {}) => {
      const qs = new URLSearchParams();
      if (opts.unread_only) qs.set('unread_only', '1');
      if (opts.limit) qs.set('limit', String(opts.limit));
      const q = qs.toString();
      return request('GET', `/v1/notifications${q ? `?${q}` : ''}`);
    },
    markNotificationsRead: (input: { ids?: string[]; all?: boolean }) =>
      request('POST', '/v1/notifications/read', { body: input }),
    listSequenceTemplates: () => request('GET', '/v1/sequence-templates'),
    saveSequenceTemplate: (input: {
      slug: string;
      name: string;
      description?: string;
      status?: 'active' | 'paused' | 'archived';
      steps: Array<{ delay_days: number; subject: string; body_template: string }>;
      stop_on_reply?: boolean;
      stop_on_deal_close?: boolean;
    }) => request('POST', '/v1/sequence-templates', { body: input }),
    deleteSequenceTemplate: (slug: string) =>
      request('DELETE', `/v1/sequence-templates/${encodeURIComponent(slug)}`),
    pauseCadence: (cadenceRunId: string, reason?: string) =>
      request('POST', `/v1/cadences/${encodeURIComponent(cadenceRunId)}/pause`, { body: reason ? { reason } : {} }),
    resumeCadence: (cadenceRunId: string) =>
      request('POST', `/v1/cadences/${encodeURIComponent(cadenceRunId)}/resume`, { body: {} }),
    cancelCadence: (cadenceRunId: string, reason?: string) =>
      request('POST', `/v1/cadences/${encodeURIComponent(cadenceRunId)}/cancel`, { body: reason ? { reason } : {} }),
    getWorkerStatus: () => request('GET', '/v1/workers/status'),

    askRevenueAgent: (input: {
      question: string;
      route_context?: string;
      record_object_slug?: string;
      record_id?: string;
    }) => request('POST', '/v1/agent/ask', { body: input }),
    executeAskAction: (input: { session_id: string; action_id: string; mode?: 'execute' | 'queue_autopilot' }) =>
      request('POST', '/v1/agent/ask/execute', { body: input }),
    listAskHistory: (limit = 15) => request('GET', `/v1/agent/ask/history?limit=${limit}`),

    listCaptureSuggestions: (opts: { status?: 'pending' | 'accepted' | 'dismissed' | 'all'; limit?: number } = {}) => {
      const qs = new URLSearchParams();
      if (opts.status) qs.set('status', opts.status);
      if (opts.limit) qs.set('limit', String(opts.limit));
      const q = qs.toString();
      return request('GET', `/v1/capture/suggestions${q ? `?${q}` : ''}`);
    },
    scanAutoCapture: (input: { lookback_days?: number; limit?: number } = {}) =>
      request('POST', '/v1/capture/scan', { body: input }),
    acceptCaptureSuggestion: (id: string) =>
      request('POST', `/v1/capture/suggestions/${encodeURIComponent(id)}/accept`, { body: {} }),
    dismissCaptureSuggestion: (id: string) =>
      request('POST', `/v1/capture/suggestions/${encodeURIComponent(id)}/dismiss`, { body: {} }),
    acceptCaptureSuggestionsBatch: (input: { ids?: string[]; min_confidence?: number }) =>
      request('POST', '/v1/capture/suggestions/accept-batch', { body: input }),

    updateInboxThreadState: (
      threadKey: string,
      input: {
        status?: 'open' | 'snoozed' | 'closed';
        assignee_actor_id?: string | null;
        priority?: 'normal' | 'high' | 'urgent';
        snoozed_until?: string | null;
        tags?: string[];
      },
    ) => request('PATCH', `/v1/inbox/threads/${encodeURIComponent(threadKey)}/state`, { body: input }),
    listInboxThreadNotes: (threadKey: string) =>
      request('GET', `/v1/inbox/threads/${encodeURIComponent(threadKey)}/notes`),
    addInboxThreadNote: (threadKey: string, input: { body_text: string; author_name?: string }) =>
      request('POST', `/v1/inbox/threads/${encodeURIComponent(threadKey)}/notes`, { body: input }),
    draftInboxCopilotReply: (
      threadKey: string,
      input: { tone?: 'concise' | 'warm' | 'executive' | 'objection_handle'; instruction?: string } = {},
    ) => request('POST', `/v1/inbox/threads/${encodeURIComponent(threadKey)}/copilot-draft`, { body: input }),

    listFilesystem: (opts: { root?: 'knowledge' | 'skills'; scope?: 'workspace' | 'user' | 'system'; query?: string } = {}) => {
      const qs = new URLSearchParams();
      if (opts.root) qs.set('root', opts.root);
      if (opts.scope) qs.set('scope', opts.scope);
      if (opts.query) qs.set('q', opts.query);
      const q = qs.toString();
      return request('GET', `/v1/filesystem${q ? `?${q}` : ''}`);
    },
    readFilesystem: (path: string) => request('GET', `/v1/filesystem/${path.replace(/^\/+/, '')}`),
    putFilesystem: (path: string, input: { title?: string; tldr?: string; content_markdown: string; frontmatter?: Record<string, unknown> }) =>
      request('PUT', `/v1/filesystem/${path.replace(/^\/+/, '')}`, { body: input }),
    deleteFilesystem: (path: string) => request('DELETE', `/v1/filesystem/${path.replace(/^\/+/, '')}`),
    proposeKbUpdate: (input: { path: string; title?: string; tldr?: string; content_markdown: string; decline_code?: string }) =>
      request('POST', '/v1/kb/propose', { body: input }),

    listUserMemories: () => request('GET', '/v1/agent/memory'),
    addUserMemory: (input: { content: string; kind?: 'preference' | 'follow_up' | 'correction' | 'context' }) =>
      request('POST', '/v1/agent/memory', { body: input }),
    deleteUserMemory: (id: string) => request('DELETE', `/v1/agent/memory/${encodeURIComponent(id)}`),

    getWorkspacePolicy: () => request('GET', '/v1/governance/policies'),
    updateWorkspacePolicy: (input: Record<string, unknown>) => request('PUT', '/v1/governance/policies', { body: input }),
    getAgentSettings: () => request('GET', '/v1/agent/settings'),
    updateAgentSettings: (input: Record<string, unknown>) => request('PUT', '/v1/agent/settings', { body: input }),

    listDeletedItems: (opts: { object_slug?: string; limit?: number } = {}) => {
      const qs = new URLSearchParams();
      if (opts.object_slug) qs.set('object_slug', opts.object_slug);
      if (opts.limit) qs.set('limit', String(opts.limit));
      const q = qs.toString();
      return request('GET', `/v1/deleted-items${q ? `?${q}` : ''}`);
    },
    restoreDeletedRecord: (objectSlug: string, recordId: string) =>
      request('POST', `/v1/objects/${encodeURIComponent(objectSlug)}/records/${encodeURIComponent(recordId)}/restore`, { body: {} }),

    getCapturePolicy: (mailboxKey?: string) =>
      request('GET', `/v1/capture/policy${mailboxKey ? `?mailbox_key=${encodeURIComponent(mailboxKey)}` : ''}`),
    updateCapturePolicy: (input: Record<string, unknown>) => request('PUT', '/v1/capture/policy', { body: input }),
    listExcludedActivities: (status?: string) =>
      request('GET', `/v1/capture/exclusions${status ? `?status=${encodeURIComponent(status)}` : ''}`),
    restoreExcludedActivity: (id: string) =>
      request('POST', `/v1/capture/exclusions/${encodeURIComponent(id)}/restore`, { body: {} }),

    listMcpConnectors: () => request('GET', '/v1/connectors/mcp'),
    saveMcpConnector: (input: Record<string, unknown>) => request('POST', '/v1/connectors/mcp', { body: input }),
    discoverMcpConnector: (slug: string) => request('POST', `/v1/connectors/mcp/${encodeURIComponent(slug)}/discover`, { body: {} }),
    invokeMcpConnector: (slug: string, input: { tool_name: string; arguments?: Record<string, unknown>; warrant_token?: string }) =>
      request('POST', `/v1/connectors/mcp/${encodeURIComponent(slug)}/invoke`, { body: input }),
    deleteMcpConnector: (slug: string) => request('DELETE', `/v1/connectors/mcp/${encodeURIComponent(slug)}`),

    listValidationRules: (objectSlug?: string) =>
      request('GET', `/v1/validation-rules${objectSlug ? `?object_slug=${encodeURIComponent(objectSlug)}` : ''}`),
    saveValidationRule: (input: Record<string, unknown>) => request('POST', '/v1/validation-rules', { body: input }),
    deleteValidationRule: (id: string) => request('DELETE', `/v1/validation-rules/${encodeURIComponent(id)}`),
    listFormulaFields: (objectSlug?: string) =>
      request('GET', `/v1/formula-fields${objectSlug ? `?object_slug=${encodeURIComponent(objectSlug)}` : ''}`),
    saveFormulaField: (input: Record<string, unknown>) => request('POST', '/v1/formula-fields', { body: input }),
    deleteFormulaField: (id: string) => request('DELETE', `/v1/formula-fields/${encodeURIComponent(id)}`),

    listMeetingPreps: (opts: { object_slug?: string; record_id?: string } = {}) => {
      const qs = new URLSearchParams();
      if (opts.object_slug) qs.set('object_slug', opts.object_slug);
      if (opts.record_id) qs.set('record_id', opts.record_id);
      const q = qs.toString();
      return request('GET', `/v1/meetings/prep${q ? `?${q}` : ''}`);
    },
    generateMeetingPrep: (input: { object_slug: string; record_id: string; booking_id?: string; title?: string }) =>
      request('POST', '/v1/meetings/prep', { body: input }),
    correctMeetingPrep: (id: string, correction: string) =>
      request('PATCH', `/v1/meetings/prep/${encodeURIComponent(id)}/correction`, { body: { correction } }),

    releasePlaybookRun: (runId: string) => request('POST', `/v1/playbooks/runs/${encodeURIComponent(runId)}/release`, { body: {} }),
    dismissPlaybookRun: (runId: string) => request('POST', `/v1/playbooks/runs/${encodeURIComponent(runId)}/dismiss`, { body: {} }),
    retryPlaybookRun: (runId: string) => request('POST', `/v1/playbooks/runs/${encodeURIComponent(runId)}/retry`, { body: {} }),

    getWorkspaceSyncReadiness: () => request('GET', '/v1/workspace/sync-readiness'),
    getPortalBranding: () => request('GET', '/v1/workspace/portal-branding'),
    updatePortalBranding: (branding: Record<string, unknown>) =>
      request('PUT', '/v1/workspace/portal-branding', { body: branding }),
    getGtmScoringPolicy: () => request('GET', '/v1/workspace/gtm-scoring'),
    updateGtmScoringPolicy: (policy: Record<string, unknown>) =>
      request('PUT', '/v1/workspace/gtm-scoring', { body: policy }),
    exportGtmConfig: () => request('GET', '/v1/gtm/config/export'),
    diffGtmConfig: (bundle: Record<string, unknown>) =>
      request('POST', '/v1/gtm/config/diff', { body: { bundle } }),
    applyGtmConfig: (bundle: Record<string, unknown>) =>
      request('POST', '/v1/gtm/config/apply', { body: { bundle } }),
    captureGtmLead: (input: {
      origin_bucket: string;
      event_type?: string;
      source_url?: string;
      person?: {
        first_name?: string;
        last_name?: string;
        full_name?: string;
        email?: string;
        title?: string;
        linkedin_url?: string;
      };
      company?: {
        name: string;
        domain?: string;
        industry?: string;
        linkedin_url?: string;
      };
      estimated_budget_cents?: number;
      heard_about_us?: string;
      note?: string;
      auto_enrich?: boolean;
    }) => request('POST', '/v1/gtm/capture', { body: input }),
    recordDealOutcome: (
      dealId: string,
      input: {
        deal_outcome: 'won' | 'lost';
        reason_for_loss?: string | null;
        win_reason?: string | null;
        origin_bucket?: string | null;
        competitor?: string | null;
        time_in_motion_days?: number | null;
        closed_at?: string;
      },
    ) => request('POST', `/v1/deals/${encodeURIComponent(dealId)}/outcome`, { body: input }),
    getOriginBucketAnalytics: () => request('GET', '/v1/analytics/origin-buckets'),
    getRevivalRadar: () => request('GET', '/v1/analytics/revival-radar'),
    queueRevivalProposals: (opts: { max_days?: number; max_count?: number; deal_ids?: string[] } = {}) =>
      request('POST', '/v1/revivals/queue-proposals', { body: opts }),
    generateEvidenceDrop: (opts: { quarter?: string } = {}) =>
      request('POST', '/v1/reports/evidence-drop', { body: opts }),
    getAccountGtmJourney: (objectSlug: 'person' | 'company' | 'deal', recordId: string) =>
      request('GET', `/v1/records/${encodeURIComponent(objectSlug)}/${encodeURIComponent(recordId)}/gtm-journey`),
    promoteRecordMotionLane: (
      objectSlug: 'person' | 'company' | 'deal',
      recordId: string,
      input: { target_lane?: 'HIGH' | 'MID' | 'LOW'; reason?: string; queue_today_draft?: boolean } = {},
    ) =>
      request('POST', `/v1/records/${encodeURIComponent(objectSlug)}/${encodeURIComponent(recordId)}/promote-lane`, {
        body: input,
      }),
    runGtmDreaming: (opts: { apply?: boolean } = {}) =>
      request('POST', '/v1/gtm/dream', { body: opts }),
    getThreadingGaps: (opts: { min_amount_cents?: number } = {}) => {
      const qs =
        typeof opts.min_amount_cents === 'number'
          ? `?min_amount_cents=${encodeURIComponent(String(opts.min_amount_cents))}`
          : '';
      return request('GET', `/v1/analytics/threading-gaps${qs}`);
    },
    queueThreadingProposals: (opts: { deal_ids?: string[]; max_count?: number; min_amount_cents?: number } = {}) =>
      request('POST', '/v1/analytics/threading-gaps/queue-proposals', { body: opts }),
    simulateGtmJourney: (opts: {
      email?: string;
      full_name?: string;
      company_name?: string;
      domain?: string;
      title?: string;
    } = {}) => request('POST', '/v1/gtm/simulate-journey', { body: opts }),
    runGtmCommandSweep: (opts: { dry_run?: boolean; max_per_category?: number } = {}) =>
      request('POST', '/v1/gtm/command-sweep', { body: opts }),
    previewCadenceBatch: (input: CadenceBatchInput) =>
      request<CadenceTemplateConfirmation & { assigned: string[]; skipped: Array<{ person_id: string; reason: string }> }>(
        'POST', '/v1/cadences/preview-batch', { body: input },
      ),
    enrollCadenceBatch: (input: CadenceBatchInput & CadenceTemplateConfirmation) =>
      request('POST', '/v1/cadences/enroll-batch', { body: input }),
    getRenewalRadar: () => request('GET', '/v1/analytics/renewals'),
    queueRenewalProposals: (opts: { max_days?: number; max_count?: number } = {}) =>
      request('POST', '/v1/renewals/queue-proposals', { body: opts }),
    generateExecutiveDigest: (opts: { quarter?: string; currency?: string; dispatch_webhooks?: boolean } = {}) =>
      request('POST', '/v1/reports/executive-digest', { body: opts }),
    createAbmRoom: (input: {
      company_id?: string;
      deal_id?: string;
      headline?: string;
      welcome_note?: string;
      package_preset?: 'saas_growth' | 'agency_retainer' | 'custom_quote';
      booking_url?: string;
      expires_in_hours?: number;
    }) => request('POST', '/v1/abm/rooms', { body: input }),

    mcp: (method: string, params?: Record<string, unknown>) =>
      request('POST', '/v1/mcp', {
        body: { jsonrpc: '2.0', id: ++rpcSeq, method, ...(params ? { params } : {}) },
      }),
    callTool: (name: string, args: Record<string, unknown> = {}) =>
      request('POST', '/v1/mcp', {
        body: { jsonrpc: '2.0', id: ++rpcSeq, method: 'tools/call', params: { name, arguments: args } },
      }),

    ...createV24SdkMethods(<T>(method: string, path: string, body?: unknown) =>
      request<T>(method, path, body !== undefined ? { body } : {}),
    ),
    ...createV25SdkMethods(<T>(method: string, path: string, body?: unknown) =>
      request<T>(method, path, body !== undefined ? { body } : {}),
    ),
    ...createWave12SdkMethods(<T>(
      method: string,
      path: string,
      opts?: { body?: unknown; expectText?: boolean },
    ) => request<T>(method, path, opts ?? {})),
    ...createPlatformExtendedSdkMethods(<T>(
      method: string,
      path: string,
      body?: unknown,
      opts?: { idempotencyKey?: string },
    ) =>
      request<T>(method, path, {
        ...(body !== undefined ? { body } : {}),
        ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
      }),
    ),
  };
}

export * from './v24.js';
export * from './v25.js';
export * from './wave12.js';
export * from './platform-extended.js';
