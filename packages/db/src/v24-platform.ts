import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withOrgReadQuery, withOrgTx, withOrgWriteQuery } from './pool.js';
import { CrmDomainError, type ActorContext } from './repository.js';

function compareUtf8Bytes(a: string, b: string): number {
  if (a === b) return 0;
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * Canonicalizes PostgreSQL-accepted UUID representations (trimmed, optional `{...}`,
 * optional hyphens, any hex case) to lowercase `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`,
 * whose UTF-8 byte order matches PostgreSQL's big-endian 16-byte `uuid` sort order.
 * Invalid inputs are returned trimmed so PostgreSQL rejects them with SQLSTATE 22P02.
 */
function canonicalizeUuidKey(raw: string): string {
  let s = raw.trim().toLowerCase();
  if (s.startsWith('{') && s.endsWith('}')) {
    s = s.slice(1, -1);
  }
  if (/^[0-9a-f]+(?:-[0-9a-f]+)*$/.test(s)) {
    const hex = s.replaceAll('-', '');
    if (hex.length === 32) {
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
    }
  }
  return raw.trim();
}

export interface AskThreadRow {
  id: string;
  org_id: string;
  actor_id: string;
  title: string;
  route_context: string | null;
  record_object_slug: string | null;
  record_id: string | null;
  turn_count: number;
  last_message_at: string;
  created_at: string;
  updated_at: string;
}

export interface AskTurnRow {
  id: string;
  thread_id: string | null;
  turn_index: number;
  actor_id: string;
  question: string;
  route_context: string | null;
  record_object_slug: string | null;
  record_id: string | null;
  answer_markdown: string;
  citations: unknown[];
  proposed_actions: unknown[];
  executed_actions: unknown[];
  tool_calls: unknown[];
  artifacts: unknown[];
  schema_proposals: unknown[];
  ai_provider: string;
  ai_model: string;
  latency_ms: number;
  created_at: string;
}

export interface FieldBackfillJobRow {
  id: string;
  org_id: string;
  object_slug: string;
  field_slug: string;
  prompt: string;
  filter_ast: Record<string, unknown> | null;
  mode: 'propose' | 'apply';
  status: 'queued' | 'running' | 'completed' | 'failed';
  total_records: number;
  processed_records: number;
  proposed_count: number;
  applied_count: number;
  proposals: Array<{
    record_id: string;
    record_title: string;
    proposed_value: unknown;
    confidence: number;
    evidence: string;
    applied?: boolean;
  }>;
  error_message: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface SemanticEmbeddingRow {
  id: string;
  source_kind: string;
  source_id: string;
  object_slug: string;
  record_id: string | null;
  chunk_index: number;
  content_sha256: string;
  content_preview: string;
  embedding_model: string;
  dimensions: number;
  similarity: number;
  metadata: Record<string, unknown>;
  updated_at: string;
}

export interface SlackConnectionRow {
  org_id: string;
  workspace_name: string;
  team_id: string | null;
  bot_credential_ref: string | null;
  signing_secret_ref: string | null;
  webhook_url_ref: string | null;
  default_channel_id: string | null;
  meeting_prep_channel_id: string | null;
  approvals_channel_id: string | null;
  deal_alerts_channel_id: string | null;
  lead_minutes_before_meeting: number;
  enabled: boolean;
  updated_by: string;
  updated_at: string;
}

export interface SlackDeliveryRow {
  id: string;
  event_kind: string;
  channel_id: string;
  message_ts: string | null;
  dedupe_key: string | null;
  related_object_slug: string | null;
  related_record_id: string | null;
  payload: Record<string, unknown>;
  status: string;
  error_message: string | null;
  created_at: string;
}

export interface EnrichmentPolicyRow {
  org_id: string;
  auto_enrich_on_create: boolean;
  auto_enrich_on_capture: boolean;
  refresh_after_days: number;
  provider_order: string[];
  providers_config: Record<string, {
    enabled: boolean;
    credential_ref?: string | null;
    endpoint_url?: string | null;
    field_map?: Record<string, string>;
  }>;
  updated_by: string;
  updated_at: string;
}

export type RelationshipScoreObjectSlug = 'company' | 'person' | 'deal';

export interface RelationshipScoreRow {
  id: string;
  object_slug: RelationshipScoreObjectSlug;
  record_id: string;
  score: number;
  tier: 'very_strong' | 'strong' | 'warm' | 'weak' | 'cold';
  emails_sent: number;
  emails_received: number;
  meetings_count: number;
  calls_count: number;
  touch_count: number;
  median_reply_hours: number | null;
  response_rate_bps: number | null;
  last_interaction_at: string | null;
  last_inbound_at: string | null;
  last_outbound_at: string | null;
  strongest_actor_id: string | null;
  strongest_actor_score: number;
  team_connections: Array<{
    actor_id: string;
    score: number;
    interactions: number;
    last_interaction_at: string | null;
  }>;
  trend: 'rising' | 'steady' | 'cooling';
  computed_at: string;
}

export type RelationshipScoreUpsertInput = Omit<
  RelationshipScoreRow,
  'id' | 'computed_at' | 'touch_count' | 'response_rate_bps' | 'last_inbound_at' | 'last_outbound_at'
> & {
  touch_count?: number;
  response_rate_bps?: number | null;
  last_inbound_at?: string | null;
  last_outbound_at?: string | null;
};

export interface RecordLayoutRow {
  org_id: string;
  object_slug: string;
  layout: {
    sections: Array<{
      id: string;
      label: string;
      column: 'left' | 'center' | 'right';
      visible: boolean;
      pinned: boolean;
      order: number;
    }>;
    compact_header: boolean;
    default_tab?: string;
  };
  updated_by: string;
  updated_at: string;
}

export interface ReportDashboardRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  digest_schedule: 'off' | 'daily' | 'weekly';
  digest_channel: 'slack' | 'email' | 'webhook';
  digest_target: string | null;
  last_digest_at: string | null;
  display_order: number;
  created_by: string;
  updated_at: string;
}

export interface TeamWithMembersRow {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  parent_team_id: string | null;
  manager_actor_id: string | null;
  members: Array<{ user_id: string; member_role: string }>;
  created_at: string;
}

export interface TerritoryRuleRow {
  id: string;
  slug: string;
  name: string;
  priority: number;
  enabled: boolean;
  object_slug: 'company' | 'person' | 'deal';
  conditions: Record<string, unknown>;
  assign_team_id: string | null;
  assign_owner_id: string | null;
  round_robin_actors: string[];
  round_robin_cursor: number;
  updated_by: string;
  updated_at: string;
}

export interface SsoProviderRow {
  id: string;
  slug: string;
  protocol: 'saml' | 'oidc';
  display_name: string;
  issuer_url: string;
  sso_url: string;
  client_id: string | null;
  client_credential_ref: string | null;
  certificate_fingerprint_sha256: string | null;
  domains: string[];
  default_role: string;
  jit_provisioning: boolean;
  enabled: boolean;
  updated_by: string;
  updated_at: string;
}

export interface ScimTokenRow {
  id: string;
  label: string;
  token_prefix: string;
  scopes: string[];
  active: boolean;
  last_used_at: string | null;
  created_by: string;
  created_at: string;
}

export interface ScimUserRow {
  id: string;
  external_id: string | null;
  user_name: string;
  email: string;
  display_name: string;
  active: boolean;
  role: string;
  team_ids: string[];
  raw_scim: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface EmailTrackingStatsRow {
  template_slug: string;
  variant_key: 'A' | 'B';
  sent: number;
  opens: number;
  clicks: number;
  replies: number;
  bounces: number;
  unsubscribes: number;
  open_rate_pct: number | null;
  click_rate_pct: number | null;
  reply_rate_pct: number | null;
}

export const DEFAULT_ENRICHMENT_POLICY: Omit<EnrichmentPolicyRow, 'org_id' | 'updated_by' | 'updated_at'> = {
  auto_enrich_on_create: true,
  auto_enrich_on_capture: true,
  refresh_after_days: 30,
  provider_order: ['live_domain', 'deterministic'],
  providers_config: {
    live_domain: { enabled: true },
    deterministic: { enabled: true },
  },
};

function mapAskTurn(r: Record<string, unknown>): AskTurnRow {
  return {
    id: String(r.id),
    thread_id: r.thread_id ? String(r.thread_id) : null,
    turn_index: Number(r.turn_index ?? 0),
    actor_id: String(r.actor_id),
    question: String(r.question),
    route_context: r.route_context ? String(r.route_context) : null,
    record_object_slug: r.record_object_slug ? String(r.record_object_slug) : null,
    record_id: r.record_id ? String(r.record_id) : null,
    answer_markdown: String(r.answer_markdown),
    citations: Array.isArray(r.citations_json) ? r.citations_json : [],
    proposed_actions: Array.isArray(r.proposed_actions_json) ? r.proposed_actions_json : [],
    executed_actions: Array.isArray(r.executed_actions_json) ? r.executed_actions_json : [],
    tool_calls: Array.isArray(r.tool_calls_json) ? r.tool_calls_json : [],
    artifacts: Array.isArray(r.artifacts_json) ? r.artifacts_json : [],
    schema_proposals: Array.isArray(r.schema_proposals_json) ? r.schema_proposals_json : [],
    ai_provider: String(r.ai_provider ?? 'deterministic'),
    ai_model: String(r.ai_model ?? 'rule-engine-v1'),
    latency_ms: Number(r.latency_ms ?? 0),
    created_at: new Date(String(r.created_at)).toISOString(),
  };
}

function mapBackfillJob(r: Record<string, unknown>): FieldBackfillJobRow {
  return {
    id: String(r.id),
    org_id: String(r.org_id),
    object_slug: String(r.object_slug),
    field_slug: String(r.field_slug),
    prompt: String(r.prompt),
    filter_ast: (r.filter_ast_json as Record<string, unknown> | null) ?? null,
    mode: r.mode === 'apply' ? 'apply' : 'propose',
    status: (r.status as FieldBackfillJobRow['status']) ?? 'queued',
    total_records: Number(r.total_records ?? 0),
    processed_records: Number(r.processed_records ?? 0),
    proposed_count: Number(r.proposed_count ?? 0),
    applied_count: Number(r.applied_count ?? 0),
    proposals: Array.isArray(r.proposals_json) ? (r.proposals_json as FieldBackfillJobRow['proposals']) : [],
    error_message: r.error_message ? String(r.error_message) : null,
    created_by: String(r.created_by),
    created_at: new Date(String(r.created_at)).toISOString(),
    updated_at: new Date(String(r.updated_at)).toISOString(),
  };
}

function mapRelationship(r: Record<string, unknown>): RelationshipScoreRow {
  const slugRaw = String(r.object_slug ?? 'company');
  const object_slug: RelationshipScoreObjectSlug =
    slugRaw === 'person' || slugRaw === 'deal' ? slugRaw : 'company';
  const emailsSent = Number(r.emails_sent ?? 0);
  const emailsReceived = Number(r.emails_received ?? 0);
  const meetingsCount = Number(r.meetings_count ?? 0);
  const callsCount = Number(r.calls_count ?? 0);
  const touchCount =
    r.touch_count == null
      ? emailsSent + emailsReceived + meetingsCount + callsCount
      : Number(r.touch_count);
  return {
    id: String(r.id),
    object_slug,
    record_id: String(r.record_id),
    score: Number(r.score ?? 0),
    tier: (r.tier as RelationshipScoreRow['tier']) ?? 'cold',
    emails_sent: emailsSent,
    emails_received: emailsReceived,
    meetings_count: meetingsCount,
    calls_count: callsCount,
    touch_count: touchCount,
    median_reply_hours: r.median_reply_hours == null ? null : Number(r.median_reply_hours),
    response_rate_bps: r.response_rate_bps == null ? null : Number(r.response_rate_bps),
    last_interaction_at: r.last_interaction_at ? new Date(String(r.last_interaction_at)).toISOString() : null,
    last_inbound_at: r.last_inbound_at ? new Date(String(r.last_inbound_at)).toISOString() : null,
    last_outbound_at: r.last_outbound_at ? new Date(String(r.last_outbound_at)).toISOString() : null,
    strongest_actor_id: r.strongest_actor_id ? String(r.strongest_actor_id) : null,
    strongest_actor_score: Number(r.strongest_actor_score ?? 0),
    team_connections: Array.isArray(r.team_connections_json)
      ? (r.team_connections_json as RelationshipScoreRow['team_connections'])
      : [],
    trend: (r.trend as RelationshipScoreRow['trend']) ?? 'steady',
    computed_at: new Date(String(r.computed_at)).toISOString(),
  };
}

export class CrmV24Repository {
  constructor(public readonly pool: Pool) {}

  // ---------------------------------------------------------------------------
  // 1. MULTI-TURN ASK & ACT THREADS
  // ---------------------------------------------------------------------------

  async listAskThreads(ctx: ActorContext, limit = 25): Promise<AskThreadRow[]> {
    const safeLimit = Math.max(1, Math.min(limit, 100));
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT id, org_id, actor_id, title, route_context, record_object_slug, record_id,
              turn_count, last_message_at, created_at, updated_at
       FROM public.crm_agent_ask_threads
       WHERE org_id = $1 AND actor_id = $2
       ORDER BY last_message_at DESC, created_at DESC
       LIMIT $3`,
      [ctx.orgId, ctx.actorId, safeLimit],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      org_id: String(r.org_id),
      actor_id: String(r.actor_id),
      title: String(r.title),
      route_context: r.route_context ? String(r.route_context) : null,
      record_object_slug: r.record_object_slug ? String(r.record_object_slug) : null,
      record_id: r.record_id ? String(r.record_id) : null,
      turn_count: Number(r.turn_count ?? 0),
      last_message_at: new Date(String(r.last_message_at)).toISOString(),
      created_at: new Date(String(r.created_at)).toISOString(),
      updated_at: new Date(String(r.updated_at)).toISOString(),
    }));
  }

  async getAskThreadWithTurns(
    ctx: ActorContext,
    threadId: string,
  ): Promise<{ thread: AskThreadRow; turns: AskTurnRow[] } | null> {
    const res = await withOrgReadQuery<{ payload: { thread: Record<string, unknown> | null; turns: Record<string, unknown>[] } }>(
      this.pool,
      ctx.orgId,
      `SELECT jsonb_build_object(
        'thread', (
          SELECT to_jsonb(t) FROM public.crm_agent_ask_threads t
          WHERE t.org_id = $1 AND t.id = $2::uuid AND t.actor_id = $3
        ),
        'turns', COALESCE((
          SELECT jsonb_agg(to_jsonb(s) ORDER BY s.turn_index ASC, s.created_at ASC)
          FROM public.crm_agent_ask_sessions s
          WHERE s.org_id = $1 AND s.thread_id = $2::uuid AND s.actor_id = $3
        ), '[]'::jsonb)
      ) AS payload`,
      [ctx.orgId, threadId, ctx.actorId],
    );
    const payload = res.rows[0]?.payload;
    if (!payload?.thread) return null;
    const r = payload.thread;
    return {
      thread: {
        id: String(r.id),
        org_id: String(r.org_id),
        actor_id: String(r.actor_id),
        title: String(r.title),
        route_context: r.route_context ? String(r.route_context) : null,
        record_object_slug: r.record_object_slug ? String(r.record_object_slug) : null,
        record_id: r.record_id ? String(r.record_id) : null,
        turn_count: Number(r.turn_count ?? 0),
        last_message_at: new Date(String(r.last_message_at)).toISOString(),
        created_at: new Date(String(r.created_at)).toISOString(),
        updated_at: new Date(String(r.updated_at)).toISOString(),
      },
      turns: (payload.turns ?? []).map(mapAskTurn),
    };
  }

  async createOrAppendAskTurn(
    ctx: ActorContext,
    input: {
      thread_id?: string | null;
      question: string;
      route_context?: string | null;
      record_object_slug?: string | null;
      record_id?: string | null;
      answer_markdown: string;
      citations: unknown[];
      proposed_actions: unknown[];
      tool_calls: unknown[];
      artifacts: unknown[];
      schema_proposals: unknown[];
      ai_provider: string;
      ai_model: string;
      latency_ms: number;
    },
  ): Promise<{ thread: AskThreadRow; turn: AskTurnRow }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      let threadRow: Record<string, unknown> | null = null;
      let turnIndex = 0;

      if (input.thread_id) {
        const existing = await client.query<Record<string, unknown>>(
          `UPDATE public.crm_agent_ask_threads
           SET turn_count = turn_count + 1,
               last_message_at = now(),
               updated_at = now()
           WHERE org_id = $1 AND id = $2::uuid AND actor_id = $3
           RETURNING *`,
          [ctx.orgId, input.thread_id, ctx.actorId],
        );
        threadRow = existing.rows[0] ?? null;
        if (!threadRow) {
          throw new CrmDomainError(404, 'ASK_THREAD_NOT_FOUND', 'Ask thread not found for actor');
        }
        turnIndex = Math.max(0, Number(threadRow.turn_count) - 1);
      } else {
        const title = input.question.trim().replace(/\s+/g, ' ').slice(0, 96) || 'New conversation';
        const inserted = await client.query<Record<string, unknown>>(
          `INSERT INTO public.crm_agent_ask_threads (
             org_id, actor_id, title, route_context, record_object_slug, record_id, turn_count
           ) VALUES ($1, $2, $3, $4, $5, $6::uuid, 1)
           RETURNING *`,
          [
            ctx.orgId,
            ctx.actorId,
            title,
            input.route_context ?? '/ask',
            input.record_object_slug ?? null,
            input.record_id ?? null,
          ],
        );
        threadRow = inserted.rows[0]!;
        turnIndex = 0;
      }

      const sessionRes = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_agent_ask_sessions (
           org_id, actor_id, thread_id, turn_index, question, route_context,
           record_object_slug, record_id, answer_markdown,
           citations_json, proposed_actions_json, tool_calls_json,
           artifacts_json, schema_proposals_json,
           ai_provider, ai_model, latency_ms
         ) VALUES (
           $1, $2, $3::uuid, $4, $5, $6,
           $7, $8::uuid, $9,
           $10::jsonb, $11::jsonb, $12::jsonb,
           $13::jsonb, $14::jsonb,
           $15, $16, $17
         )
         RETURNING *`,
        [
          ctx.orgId,
          ctx.actorId,
          threadRow.id,
          turnIndex,
          input.question,
          input.route_context ?? '/ask',
          input.record_object_slug ?? null,
          input.record_id ?? null,
          input.answer_markdown,
          JSON.stringify(input.citations),
          JSON.stringify(input.proposed_actions),
          JSON.stringify(input.tool_calls),
          JSON.stringify(input.artifacts),
          JSON.stringify(input.schema_proposals),
          input.ai_provider,
          input.ai_model,
          Math.max(0, Math.round(input.latency_ms)),
        ],
      );

      return {
        thread: {
          id: String(threadRow.id),
          org_id: String(threadRow.org_id),
          actor_id: String(threadRow.actor_id),
          title: String(threadRow.title),
          route_context: threadRow.route_context ? String(threadRow.route_context) : null,
          record_object_slug: threadRow.record_object_slug ? String(threadRow.record_object_slug) : null,
          record_id: threadRow.record_id ? String(threadRow.record_id) : null,
          turn_count: Number(threadRow.turn_count ?? 1),
          last_message_at: new Date(String(threadRow.last_message_at)).toISOString(),
          created_at: new Date(String(threadRow.created_at)).toISOString(),
          updated_at: new Date(String(threadRow.updated_at)).toISOString(),
        },
        turn: mapAskTurn(sessionRes.rows[0]!),
      };
    });
  }

  async deleteAskThread(ctx: ActorContext, threadId: string): Promise<boolean> {
    const res = await withOrgWriteQuery<{ id: string }>(
      this.pool,
      ctx.orgId,
      `WITH del_sessions AS (
         DELETE FROM public.crm_agent_ask_sessions
         WHERE org_id = $1 AND thread_id = $2::uuid AND actor_id = $3
       )
       DELETE FROM public.crm_agent_ask_threads
       WHERE org_id = $1 AND id = $2::uuid AND actor_id = $3
       RETURNING id`,
      [ctx.orgId, threadId, ctx.actorId],
    );
    return res.rows.length > 0;
  }

  // ---------------------------------------------------------------------------
  // 2. FIELD BACKFILL JOBS
  // ---------------------------------------------------------------------------

  async createFieldBackfillJob(
    ctx: ActorContext,
    input: {
      object_slug: string;
      field_slug: string;
      prompt: string;
      filter_ast?: Record<string, unknown> | null;
      mode: 'propose' | 'apply';
      status: 'queued' | 'running' | 'completed' | 'failed';
      total_records: number;
      processed_records: number;
      proposed_count: number;
      applied_count: number;
      proposals: FieldBackfillJobRow['proposals'];
      error_message?: string | null;
    },
  ): Promise<FieldBackfillJobRow> {
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `INSERT INTO public.crm_field_backfill_jobs (
         org_id, object_slug, field_slug, prompt, filter_ast_json, mode, status,
         total_records, processed_records, proposed_count, applied_count,
         proposals_json, error_message, created_by
       ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14)
       RETURNING *`,
      [
        ctx.orgId,
        input.object_slug,
        input.field_slug,
        input.prompt,
        input.filter_ast ? JSON.stringify(input.filter_ast) : null,
        input.mode,
        input.status,
        input.total_records,
        input.processed_records,
        input.proposed_count,
        input.applied_count,
        JSON.stringify(input.proposals),
        input.error_message ?? null,
        ctx.actorId,
      ],
    );
    return mapBackfillJob(res.rows[0]!);
  }

  async listFieldBackfillJobs(ctx: ActorContext, limit = 25): Promise<FieldBackfillJobRow[]> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_field_backfill_jobs
       WHERE org_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [ctx.orgId, Math.max(1, Math.min(limit, 100))],
    );
    return res.rows.map(mapBackfillJob);
  }

  async getFieldBackfillJob(ctx: ActorContext, jobId: string): Promise<FieldBackfillJobRow | null> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_field_backfill_jobs
       WHERE org_id = $1 AND id = $2::uuid`,
      [ctx.orgId, jobId],
    );
    return res.rows[0] ? mapBackfillJob(res.rows[0]) : null;
  }

  async updateFieldBackfillJobProposals(
    ctx: ActorContext,
    jobId: string,
    input: {
      applied_count: number;
      proposals: FieldBackfillJobRow['proposals'];
      status?: FieldBackfillJobRow['status'];
    },
  ): Promise<FieldBackfillJobRow | null> {
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `UPDATE public.crm_field_backfill_jobs
       SET applied_count = $3,
           proposals_json = $4::jsonb,
           status = COALESCE($5, status),
           updated_at = now()
       WHERE org_id = $1 AND id = $2::uuid
       RETURNING *`,
      [ctx.orgId, jobId, input.applied_count, JSON.stringify(input.proposals), input.status ?? null],
    );
    return res.rows[0] ? mapBackfillJob(res.rows[0]) : null;
  }

  // ---------------------------------------------------------------------------
  // 3. DENSE SEMANTIC EMBEDDINGS
  // ---------------------------------------------------------------------------

  async upsertSemanticEmbeddings(
    ctx: ActorContext,
    chunks: Array<{
      source_kind: string;
      source_id: string;
      object_slug: string;
      record_id?: string | null;
      chunk_index?: number;
      content_sha256: string;
      content_preview: string;
      embedding_model: string;
      embedding: number[];
      metadata?: Record<string, unknown>;
    }>,
  ): Promise<number> {
    if (chunks.length === 0) return 0;

    // Deduplicate by unique key (last-write-wins) to prevent PG 21000 intra-batch conflict,
    // and validate + serialize each embedding vector as a PG array literal to avoid 2D array flattening.
    const dedupedMap = new Map<
      string,
      { chunk: (typeof chunks)[number]; chunkIndex: number; embeddingLiteral: string }
    >();
    for (const chunk of chunks) {
      for (let i = 0; i < chunk.embedding.length; i++) {
        if (!Number.isFinite(chunk.embedding[i])) {
          throw new CrmDomainError(
            422,
            'INVALID_EMBEDDING_VECTOR',
            `Embedding vector contains non-finite float at index ${i}`,
          );
        }
      }
      const chunkIndex = chunk.chunk_index ?? 0;
      const key = `${chunk.source_kind}\0${chunk.source_id}\0${chunkIndex}`;
      dedupedMap.set(key, {
        chunk,
        chunkIndex,
        embeddingLiteral: `{${chunk.embedding.join(',')}}`,
      });
    }

    // Globally sort in exact PostgreSQL COLLATE "C" UTF-8 byte order before 500-row chunking
    // so concurrent multi-chunk upserts acquire row locks in identical order (deadlock-free).
    const deduped = [...dedupedMap.values()].sort(
      (a, b) =>
        compareUtf8Bytes(a.chunk.source_kind, b.chunk.source_kind) ||
        compareUtf8Bytes(a.chunk.source_id, b.chunk.source_id) ||
        a.chunkIndex - b.chunkIndex,
    );
    const BATCH_SIZE = 500;

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      for (let off = 0; off < deduped.length; off += BATCH_SIZE) {
        const batch = deduped.slice(off, off + BATCH_SIZE);
        await client.query(
          `INSERT INTO public.crm_semantic_embeddings (
             org_id, source_kind, source_id, object_slug, record_id, chunk_index,
             content_sha256, content_preview, embedding_model, dimensions, embedding, metadata_json
           )
           SELECT DISTINCT ON (u.source_kind COLLATE "C", u.source_id COLLATE "C", u.chunk_index)
             $1,
             u.source_kind,
             u.source_id,
             u.object_slug,
             u.record_id,
             u.chunk_index,
             u.content_sha256,
             u.content_preview,
             u.embedding_model,
             u.dimensions,
             u.embedding_lit::real[],
             u.metadata_json
           FROM unnest(
             $2::text[],
             $3::text[],
             $4::text[],
             $5::uuid[],
             $6::int[],
             $7::text[],
             $8::text[],
             $9::text[],
             $10::int[],
             $11::text[],
             $12::jsonb[]
           ) WITH ORDINALITY AS u(
             source_kind,
             source_id,
             object_slug,
             record_id,
             chunk_index,
             content_sha256,
             content_preview,
             embedding_model,
             dimensions,
             embedding_lit,
             metadata_json,
             ord
           )
           ORDER BY u.source_kind COLLATE "C", u.source_id COLLATE "C", u.chunk_index, u.ord DESC
           ON CONFLICT (org_id, source_kind, source_id, chunk_index) DO UPDATE SET
             object_slug = EXCLUDED.object_slug,
             record_id = EXCLUDED.record_id,
             content_sha256 = EXCLUDED.content_sha256,
             content_preview = EXCLUDED.content_preview,
             embedding_model = EXCLUDED.embedding_model,
             dimensions = EXCLUDED.dimensions,
             embedding = EXCLUDED.embedding,
             metadata_json = EXCLUDED.metadata_json,
             updated_at = now()`,
          [
            ctx.orgId,
            batch.map((b) => b.chunk.source_kind),
            batch.map((b) => b.chunk.source_id),
            batch.map((b) => b.chunk.object_slug),
            batch.map((b) => (b.chunk.record_id ? canonicalizeUuidKey(b.chunk.record_id) : null)),
            batch.map((b) => b.chunkIndex),
            batch.map((b) => b.chunk.content_sha256),
            batch.map((b) => b.chunk.content_preview.slice(0, 1000)),
            batch.map((b) => b.chunk.embedding_model),
            batch.map((b) => b.chunk.embedding.length),
            batch.map((b) => b.embeddingLiteral),
            batch.map((b) => JSON.stringify(b.chunk.metadata ?? {})),
          ],
        );
      }
      return chunks.length;
    });
  }

  async searchSemanticEmbeddings(
    ctx: ActorContext,
    queryEmbedding: number[],
    opts: {
      sourceKinds?: string[];
      objectSlug?: string;
      limit?: number;
      minSimilarity?: number;
    } = {},
  ): Promise<SemanticEmbeddingRow[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
    const minSim = opts.minSimilarity ?? 0.05;
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT id, source_kind, source_id, object_slug, record_id, chunk_index,
              content_sha256, content_preview, embedding_model, dimensions,
              metadata_json, updated_at,
              public.crm_cosine_similarity(embedding, $2::real[]) AS similarity
       FROM public.crm_semantic_embeddings
       WHERE org_id = $1
         AND dimensions = $3
         AND ($4::text[] IS NULL OR source_kind = ANY($4::text[]))
         AND ($5::text IS NULL OR object_slug = $5)
         AND public.crm_cosine_similarity(embedding, $2::real[]) >= $6
       ORDER BY similarity DESC, updated_at DESC
       LIMIT $7`,
      [
        ctx.orgId,
        queryEmbedding,
        queryEmbedding.length,
        opts.sourceKinds && opts.sourceKinds.length > 0 ? opts.sourceKinds : null,
        opts.objectSlug ?? null,
        minSim,
        limit,
      ],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      source_kind: String(r.source_kind),
      source_id: String(r.source_id),
      object_slug: String(r.object_slug),
      record_id: r.record_id ? String(r.record_id) : null,
      chunk_index: Number(r.chunk_index ?? 0),
      content_sha256: String(r.content_sha256),
      content_preview: String(r.content_preview),
      embedding_model: String(r.embedding_model),
      dimensions: Number(r.dimensions),
      similarity: Number(Number(r.similarity ?? 0).toFixed(4)),
      metadata: (r.metadata_json as Record<string, unknown>) ?? {},
      updated_at: new Date(String(r.updated_at)).toISOString(),
    }));
  }

  async getEmbeddingStats(ctx: ActorContext): Promise<{
    total_chunks: number;
    by_kind: Record<string, number>;
    models: string[];
    last_indexed_at: string | null;
  }> {
    const res = await withOrgReadQuery<{
      source_kind: string;
      embedding_model: string;
      cnt: string;
      last_at: string | null;
    }>(
      this.pool,
      ctx.orgId,
      `SELECT source_kind, embedding_model, count(*)::text AS cnt, max(updated_at)::text AS last_at
       FROM public.crm_semantic_embeddings
       WHERE org_id = $1
       GROUP BY source_kind, embedding_model`,
      [ctx.orgId],
    );
    let total = 0;
    const byKind: Record<string, number> = {};
    const models = new Set<string>();
    let lastAt: string | null = null;
    for (const row of res.rows) {
      const c = Number(row.cnt);
      total += c;
      byKind[row.source_kind] = (byKind[row.source_kind] ?? 0) + c;
      models.add(row.embedding_model);
      if (row.last_at && (!lastAt || row.last_at > lastAt)) lastAt = row.last_at;
    }
    return { total_chunks: total, by_kind: byKind, models: [...models], last_indexed_at: lastAt };
  }

  // ---------------------------------------------------------------------------
  // 4. NATIVE SLACK CONNECTOR
  // ---------------------------------------------------------------------------

  async getSlackConnection(ctx: ActorContext): Promise<SlackConnectionRow | null> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_slack_connections WHERE org_id = $1`,
      [ctx.orgId],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      org_id: String(r.org_id),
      workspace_name: String(r.workspace_name),
      team_id: r.team_id ? String(r.team_id) : null,
      bot_credential_ref: r.bot_credential_ref ? String(r.bot_credential_ref) : null,
      signing_secret_ref: r.signing_secret_ref ? String(r.signing_secret_ref) : null,
      webhook_url_ref: r.webhook_url_ref ? String(r.webhook_url_ref) : null,
      default_channel_id: r.default_channel_id ? String(r.default_channel_id) : null,
      meeting_prep_channel_id: r.meeting_prep_channel_id ? String(r.meeting_prep_channel_id) : null,
      approvals_channel_id: r.approvals_channel_id ? String(r.approvals_channel_id) : null,
      deal_alerts_channel_id: r.deal_alerts_channel_id ? String(r.deal_alerts_channel_id) : null,
      lead_minutes_before_meeting: Number(r.lead_minutes_before_meeting ?? 30),
      enabled: Boolean(r.enabled),
      updated_by: String(r.updated_by),
      updated_at: new Date(String(r.updated_at)).toISOString(),
    };
  }

  async upsertSlackConnection(
    ctx: ActorContext,
    input: {
      workspace_name: string;
      team_id?: string | null;
      bot_credential_ref?: string | null;
      signing_secret_ref?: string | null;
      webhook_url_ref?: string | null;
      default_channel_id?: string | null;
      meeting_prep_channel_id?: string | null;
      approvals_channel_id?: string | null;
      deal_alerts_channel_id?: string | null;
      lead_minutes_before_meeting?: number;
      enabled: boolean;
    },
  ): Promise<SlackConnectionRow> {
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `INSERT INTO public.crm_slack_connections (
         org_id, workspace_name, team_id, bot_credential_ref, signing_secret_ref,
         webhook_url_ref, default_channel_id, meeting_prep_channel_id,
         approvals_channel_id, deal_alerts_channel_id, lead_minutes_before_meeting,
         enabled, updated_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       ON CONFLICT (org_id) DO UPDATE SET
         workspace_name = EXCLUDED.workspace_name,
         team_id = EXCLUDED.team_id,
         bot_credential_ref = EXCLUDED.bot_credential_ref,
         signing_secret_ref = EXCLUDED.signing_secret_ref,
         webhook_url_ref = EXCLUDED.webhook_url_ref,
         default_channel_id = EXCLUDED.default_channel_id,
         meeting_prep_channel_id = EXCLUDED.meeting_prep_channel_id,
         approvals_channel_id = EXCLUDED.approvals_channel_id,
         deal_alerts_channel_id = EXCLUDED.deal_alerts_channel_id,
         lead_minutes_before_meeting = EXCLUDED.lead_minutes_before_meeting,
         enabled = EXCLUDED.enabled,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()
       RETURNING *`,
      [
        ctx.orgId,
        input.workspace_name,
        input.team_id ?? null,
        input.bot_credential_ref ?? null,
        input.signing_secret_ref ?? null,
        input.webhook_url_ref ?? null,
        input.default_channel_id ?? null,
        input.meeting_prep_channel_id ?? null,
        input.approvals_channel_id ?? null,
        input.deal_alerts_channel_id ?? null,
        input.lead_minutes_before_meeting ?? 30,
        input.enabled,
        ctx.actorId,
      ],
    );
    const r = res.rows[0]!;
    return {
      org_id: String(r.org_id),
      workspace_name: String(r.workspace_name),
      team_id: r.team_id ? String(r.team_id) : null,
      bot_credential_ref: r.bot_credential_ref ? String(r.bot_credential_ref) : null,
      signing_secret_ref: r.signing_secret_ref ? String(r.signing_secret_ref) : null,
      webhook_url_ref: r.webhook_url_ref ? String(r.webhook_url_ref) : null,
      default_channel_id: r.default_channel_id ? String(r.default_channel_id) : null,
      meeting_prep_channel_id: r.meeting_prep_channel_id ? String(r.meeting_prep_channel_id) : null,
      approvals_channel_id: r.approvals_channel_id ? String(r.approvals_channel_id) : null,
      deal_alerts_channel_id: r.deal_alerts_channel_id ? String(r.deal_alerts_channel_id) : null,
      lead_minutes_before_meeting: Number(r.lead_minutes_before_meeting ?? 30),
      enabled: Boolean(r.enabled),
      updated_by: String(r.updated_by),
      updated_at: new Date(String(r.updated_at)).toISOString(),
    };
  }

  async deleteSlackConnection(ctx: ActorContext): Promise<boolean> {
    const res = await withOrgWriteQuery<{ org_id: string }>(
      this.pool,
      ctx.orgId,
      `DELETE FROM public.crm_slack_connections WHERE org_id = $1 RETURNING org_id`,
      [ctx.orgId],
    );
    return res.rows.length > 0;
  }

  async claimSlackDeliveryDedupeKey(
    ctx: ActorContext,
    input: {
      event_kind: string;
      channel_id: string;
      message_ts?: string | null;
      dedupe_key: string;
      payload: Record<string, unknown>;
      status: string;
    },
  ): Promise<boolean> {
    const res = await withOrgWriteQuery<{ id: string }>(
      this.pool,
      ctx.orgId,
      `INSERT INTO public.crm_slack_deliveries (
         org_id, event_kind, channel_id, message_ts, dedupe_key, payload_json, status
       ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)
       ON CONFLICT (org_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
       RETURNING id`,
      [
        ctx.orgId,
        input.event_kind,
        input.channel_id,
        input.message_ts ?? null,
        input.dedupe_key,
        JSON.stringify(input.payload),
        input.status,
      ],
    );
    return res.rows.length > 0;
  }

  async recordSlackDelivery(
    ctx: ActorContext,
    input: {
      event_kind: string;
      channel_id: string;
      message_ts?: string | null;
      dedupe_key?: string | null;
      related_object_slug?: string | null;
      related_record_id?: string | null;
      payload: Record<string, unknown>;
      status: string;
      error_message?: string | null;
    },
  ): Promise<SlackDeliveryRow> {
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `INSERT INTO public.crm_slack_deliveries (
         org_id, event_kind, channel_id, message_ts, dedupe_key,
         related_object_slug, related_record_id, payload_json, status, error_message
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::uuid,$8::jsonb,$9,$10)
       ON CONFLICT (org_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO UPDATE SET
         status = EXCLUDED.status,
         message_ts = COALESCE(EXCLUDED.message_ts, public.crm_slack_deliveries.message_ts)
       RETURNING *`,
      [
        ctx.orgId,
        input.event_kind,
        input.channel_id,
        input.message_ts ?? null,
        input.dedupe_key ?? null,
        input.related_object_slug ?? null,
        input.related_record_id ?? null,
        JSON.stringify(input.payload),
        input.status,
        input.error_message ?? null,
      ],
    );
    const r = res.rows[0]!;
    return {
      id: String(r.id),
      event_kind: String(r.event_kind),
      channel_id: String(r.channel_id),
      message_ts: r.message_ts ? String(r.message_ts) : null,
      dedupe_key: r.dedupe_key ? String(r.dedupe_key) : null,
      related_object_slug: r.related_object_slug ? String(r.related_object_slug) : null,
      related_record_id: r.related_record_id ? String(r.related_record_id) : null,
      payload: (r.payload_json as Record<string, unknown>) ?? {},
      status: String(r.status),
      error_message: r.error_message ? String(r.error_message) : null,
      created_at: new Date(String(r.created_at)).toISOString(),
    };
  }

  async listSlackDeliveries(ctx: ActorContext, limit = 30): Promise<SlackDeliveryRow[]> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_slack_deliveries
       WHERE org_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [ctx.orgId, Math.max(1, Math.min(limit, 100))],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      event_kind: String(r.event_kind),
      channel_id: String(r.channel_id),
      message_ts: r.message_ts ? String(r.message_ts) : null,
      dedupe_key: r.dedupe_key ? String(r.dedupe_key) : null,
      related_object_slug: r.related_object_slug ? String(r.related_object_slug) : null,
      related_record_id: r.related_record_id ? String(r.related_record_id) : null,
      payload: (r.payload_json as Record<string, unknown>) ?? {},
      status: String(r.status),
      error_message: r.error_message ? String(r.error_message) : null,
      created_at: new Date(String(r.created_at)).toISOString(),
    }));
  }

  // ---------------------------------------------------------------------------
  // 5. ENRICHMENT POLICIES
  // ---------------------------------------------------------------------------

  async getEnrichmentPolicy(ctx: ActorContext): Promise<EnrichmentPolicyRow> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_enrichment_policies WHERE org_id = $1`,
      [ctx.orgId],
    );
    const r = res.rows[0];
    if (!r) {
      return {
        org_id: ctx.orgId,
        ...DEFAULT_ENRICHMENT_POLICY,
        updated_by: 'system',
        updated_at: new Date(0).toISOString(),
      };
    }
    return {
      org_id: String(r.org_id),
      auto_enrich_on_create: Boolean(r.auto_enrich_on_create),
      auto_enrich_on_capture: Boolean(r.auto_enrich_on_capture),
      refresh_after_days: Number(r.refresh_after_days ?? 30),
      provider_order: Array.isArray(r.provider_order_json) ? (r.provider_order_json as string[]) : ['live_domain', 'deterministic'],
      providers_config: (r.providers_config_json as EnrichmentPolicyRow['providers_config']) ?? {},
      updated_by: String(r.updated_by),
      updated_at: new Date(String(r.updated_at)).toISOString(),
    };
  }

  async upsertEnrichmentPolicy(
    ctx: ActorContext,
    input: {
      auto_enrich_on_create: boolean;
      auto_enrich_on_capture: boolean;
      refresh_after_days: number;
      provider_order: string[];
      providers_config: EnrichmentPolicyRow['providers_config'];
    },
  ): Promise<EnrichmentPolicyRow> {
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `INSERT INTO public.crm_enrichment_policies (
         org_id, auto_enrich_on_create, auto_enrich_on_capture, refresh_after_days,
         provider_order_json, providers_config_json, updated_by
       ) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7)
       ON CONFLICT (org_id) DO UPDATE SET
         auto_enrich_on_create = EXCLUDED.auto_enrich_on_create,
         auto_enrich_on_capture = EXCLUDED.auto_enrich_on_capture,
         refresh_after_days = EXCLUDED.refresh_after_days,
         provider_order_json = EXCLUDED.provider_order_json,
         providers_config_json = EXCLUDED.providers_config_json,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()
       RETURNING *`,
      [
        ctx.orgId,
        input.auto_enrich_on_create,
        input.auto_enrich_on_capture,
        input.refresh_after_days,
        JSON.stringify(input.provider_order),
        JSON.stringify(input.providers_config),
        ctx.actorId,
      ],
    );
    const r = res.rows[0]!;
    return {
      org_id: String(r.org_id),
      auto_enrich_on_create: Boolean(r.auto_enrich_on_create),
      auto_enrich_on_capture: Boolean(r.auto_enrich_on_capture),
      refresh_after_days: Number(r.refresh_after_days ?? 30),
      provider_order: Array.isArray(r.provider_order_json) ? (r.provider_order_json as string[]) : ['live_domain', 'deterministic'],
      providers_config: (r.providers_config_json as EnrichmentPolicyRow['providers_config']) ?? {},
      updated_by: String(r.updated_by),
      updated_at: new Date(String(r.updated_at)).toISOString(),
    };
  }

  // ---------------------------------------------------------------------------
  // 6. RELATIONSHIP INTELLIGENCE SCORES
  // ---------------------------------------------------------------------------

  async upsertRelationshipScores(
    ctx: ActorContext,
    scores: RelationshipScoreUpsertInput[],
  ): Promise<number> {
    if (scores.length === 0) return 0;

    // Deduplicate by (object_slug, canonical UUID) last-write-wins in JS (preserving original ordinal),
    // globally sort in exact PG (COLLATE "C", uuid) byte order before 500-row chunking (deadlock-free),
    // and keep native PG DISTINCT ON ... ORDER BY ..., u.orig_ord DESC as belt-and-suspenders.
    const dedupedMap = new Map<
      string,
      {
        row: Omit<RelationshipScoreRow, 'id' | 'computed_at'>;
        canonicalRecordId: string;
        origOrd: number;
      }
    >();
    for (let idx = 0; idx < scores.length; idx++) {
      const s = scores[idx]!;
      const canonicalRecordId = canonicalizeUuidKey(s.record_id);
      const touchCount =
        typeof s.touch_count === 'number' && Number.isFinite(s.touch_count) && s.touch_count >= 0
          ? Math.trunc(s.touch_count)
          : Math.max(
              0,
              Math.trunc(
                (s.emails_sent ?? 0) +
                  (s.emails_received ?? 0) +
                  (s.meetings_count ?? 0) +
                  (s.calls_count ?? 0),
              ),
            );
      const responseRateBps =
        typeof s.response_rate_bps === 'number' && Number.isFinite(s.response_rate_bps)
          ? Math.max(0, Math.min(10000, Math.round(s.response_rate_bps)))
          : null;
      dedupedMap.set(`${s.object_slug}\0${canonicalRecordId}`, {
        row: {
          ...s,
          record_id: canonicalRecordId,
          touch_count: touchCount,
          response_rate_bps: responseRateBps,
          last_inbound_at: s.last_inbound_at ?? null,
          last_outbound_at: s.last_outbound_at ?? null,
        },
        canonicalRecordId,
        origOrd: idx,
      });
    }
    const deduped = [...dedupedMap.values()].sort(
      (a, b) =>
        compareUtf8Bytes(a.row.object_slug, b.row.object_slug) ||
        compareUtf8Bytes(a.canonicalRecordId, b.canonicalRecordId),
    );
    const BATCH_SIZE = 500;

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      for (let off = 0; off < deduped.length; off += BATCH_SIZE) {
        const batch = deduped.slice(off, off + BATCH_SIZE);
        await client.query(
          `INSERT INTO public.crm_relationship_scores (
             org_id, object_slug, record_id, score, tier,
             emails_sent, emails_received, meetings_count, calls_count, touch_count,
             median_reply_hours, response_rate_bps,
             last_interaction_at, last_inbound_at, last_outbound_at,
             strongest_actor_id, strongest_actor_score, team_connections_json, trend, computed_at
           )
           SELECT DISTINCT ON (u.object_slug COLLATE "C", u.record_id)
             $1,
             u.object_slug,
             u.record_id,
             u.score,
             u.tier,
             u.emails_sent,
             u.emails_received,
             u.meetings_count,
             u.calls_count,
             u.touch_count,
             u.median_reply_hours,
             u.response_rate_bps,
             u.last_interaction_at,
             u.last_inbound_at,
             u.last_outbound_at,
             u.strongest_actor_id,
             u.strongest_actor_score,
             u.team_connections_json,
             u.trend,
             now()
           FROM unnest(
             $2::text[],
             $3::uuid[],
             $4::int[],
             $5::text[],
             $6::int[],
             $7::int[],
             $8::int[],
             $9::int[],
             $10::int[],
             $11::double precision[],
             $12::int[],
             $13::timestamptz[],
             $14::timestamptz[],
             $15::timestamptz[],
             $16::text[],
             $17::int[],
             $18::jsonb[],
             $19::text[],
             $20::int[]
           ) AS u(
             object_slug,
             record_id,
             score,
             tier,
             emails_sent,
             emails_received,
             meetings_count,
             calls_count,
             touch_count,
             median_reply_hours,
             response_rate_bps,
             last_interaction_at,
             last_inbound_at,
             last_outbound_at,
             strongest_actor_id,
             strongest_actor_score,
             team_connections_json,
             trend,
             orig_ord
           )
           ORDER BY u.object_slug COLLATE "C", u.record_id, u.orig_ord DESC
           ON CONFLICT (org_id, object_slug, record_id) DO UPDATE SET
             score = EXCLUDED.score,
             tier = EXCLUDED.tier,
             emails_sent = EXCLUDED.emails_sent,
             emails_received = EXCLUDED.emails_received,
             meetings_count = EXCLUDED.meetings_count,
             calls_count = EXCLUDED.calls_count,
             touch_count = EXCLUDED.touch_count,
             median_reply_hours = EXCLUDED.median_reply_hours,
             response_rate_bps = EXCLUDED.response_rate_bps,
             last_interaction_at = EXCLUDED.last_interaction_at,
             last_inbound_at = EXCLUDED.last_inbound_at,
             last_outbound_at = EXCLUDED.last_outbound_at,
             strongest_actor_id = EXCLUDED.strongest_actor_id,
             strongest_actor_score = EXCLUDED.strongest_actor_score,
             team_connections_json = EXCLUDED.team_connections_json,
             trend = EXCLUDED.trend,
             computed_at = now(),
             updated_at = now()`,
          [
            ctx.orgId,
            batch.map((b) => b.row.object_slug),
            batch.map((b) => b.row.record_id),
            batch.map((b) => b.row.score),
            batch.map((b) => b.row.tier),
            batch.map((b) => b.row.emails_sent),
            batch.map((b) => b.row.emails_received),
            batch.map((b) => b.row.meetings_count),
            batch.map((b) => b.row.calls_count),
            batch.map((b) => b.row.touch_count),
            batch.map((b) => b.row.median_reply_hours),
            batch.map((b) => b.row.response_rate_bps),
            batch.map((b) => b.row.last_interaction_at),
            batch.map((b) => b.row.last_inbound_at),
            batch.map((b) => b.row.last_outbound_at),
            batch.map((b) => b.row.strongest_actor_id),
            batch.map((b) => b.row.strongest_actor_score),
            batch.map((b) => JSON.stringify(b.row.team_connections)),
            batch.map((b) => b.row.trend),
            batch.map((b) => b.origOrd),
          ],
        );
      }
      return scores.length;
    });
  }

  async listRelationshipScores(
    ctx: ActorContext,
    opts: { object_slug?: RelationshipScoreObjectSlug; record_ids?: string[]; limit?: number } = {},
  ): Promise<RelationshipScoreRow[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 200, 500));
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_relationship_scores
       WHERE org_id = $1
         AND ($2::text IS NULL OR object_slug = $2)
         AND ($3::uuid[] IS NULL OR record_id = ANY($3::uuid[]))
       ORDER BY score DESC, updated_at DESC
       LIMIT $4`,
      [
        ctx.orgId,
        opts.object_slug ?? null,
        opts.record_ids && opts.record_ids.length > 0 ? opts.record_ids : null,
        limit,
      ],
    );
    return res.rows.map(mapRelationship);
  }

  async getRelationshipScore(
    ctx: ActorContext,
    objectSlug: RelationshipScoreObjectSlug,
    recordId: string,
  ): Promise<RelationshipScoreRow | null> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_relationship_scores
       WHERE org_id = $1 AND object_slug = $2 AND record_id = $3::uuid`,
      [ctx.orgId, objectSlug, recordId],
    );
    return res.rows[0] ? mapRelationship(res.rows[0]) : null;
  }

  // ---------------------------------------------------------------------------
  // 7. RECORD 360 LAYOUTS & SAVED VIEW COLUMN CONFIG
  // ---------------------------------------------------------------------------

  async getRecordLayout(ctx: ActorContext, objectSlug: string): Promise<RecordLayoutRow | null> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_record_layouts WHERE org_id = $1 AND object_slug = $2`,
      [ctx.orgId, objectSlug],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      org_id: String(r.org_id),
      object_slug: String(r.object_slug),
      layout: (r.layout_json as RecordLayoutRow['layout']) ?? { sections: [], compact_header: false },
      updated_by: String(r.updated_by),
      updated_at: new Date(String(r.updated_at)).toISOString(),
    };
  }

  async upsertRecordLayout(
    ctx: ActorContext,
    objectSlug: string,
    layout: RecordLayoutRow['layout'],
  ): Promise<RecordLayoutRow> {
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `INSERT INTO public.crm_record_layouts (org_id, object_slug, layout_json, updated_by)
       VALUES ($1, $2, $3::jsonb, $4)
       ON CONFLICT (org_id, object_slug) DO UPDATE SET
         layout_json = EXCLUDED.layout_json,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()
       RETURNING *`,
      [ctx.orgId, objectSlug, JSON.stringify(layout), ctx.actorId],
    );
    const r = res.rows[0]!;
    return {
      org_id: String(r.org_id),
      object_slug: String(r.object_slug),
      layout: (r.layout_json as RecordLayoutRow['layout']) ?? layout,
      updated_by: String(r.updated_by),
      updated_at: new Date(String(r.updated_at)).toISOString(),
    };
  }

  async getViewMeta(
    ctx: ActorContext,
    viewSlug: string,
  ): Promise<{ id: string; slug: string; object_slug: string; visibility: string } | null> {
    const res = await withOrgReadQuery<{ id: string; slug: string; object_slug: string; visibility: string }>(
      this.pool,
      ctx.orgId,
      `SELECT id, slug, object_slug, visibility
       FROM public.crm_views
       WHERE org_id = $1 AND slug = $2
       LIMIT 1`,
      [ctx.orgId, viewSlug],
    );
    return res.rows[0] ?? null;
  }

  async updateViewColumnsConfig(
    ctx: ActorContext,
    viewSlug: string,
    columnsConfig: Record<string, unknown>,
  ): Promise<boolean> {
    const res = await withOrgWriteQuery<{ id: string }>(
      this.pool,
      ctx.orgId,
      `UPDATE public.crm_views
       SET columns_config_json = $3::jsonb, updated_at = now()
       WHERE org_id = $1 AND slug = $2
       RETURNING id`,
      [ctx.orgId, viewSlug, JSON.stringify(columnsConfig)],
    );
    return res.rows.length > 0;
  }

  // ---------------------------------------------------------------------------
  // 8. MULTI-DASHBOARD REPORTING
  // ---------------------------------------------------------------------------

  async listReportDashboards(ctx: ActorContext): Promise<ReportDashboardRow[]> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_report_dashboards
       WHERE org_id = $1
       ORDER BY display_order ASC, slug ASC`,
      [ctx.orgId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      slug: String(r.slug),
      name: String(r.name),
      description: r.description ? String(r.description) : null,
      digest_schedule: (r.digest_schedule as ReportDashboardRow['digest_schedule']) ?? 'off',
      digest_channel: (r.digest_channel as ReportDashboardRow['digest_channel']) ?? 'slack',
      digest_target: r.digest_target ? String(r.digest_target) : null,
      last_digest_at: r.last_digest_at ? new Date(String(r.last_digest_at)).toISOString() : null,
      display_order: Number(r.display_order ?? 0),
      created_by: String(r.created_by),
      updated_at: new Date(String(r.updated_at)).toISOString(),
    }));
  }

  async upsertReportDashboard(
    ctx: ActorContext,
    input: {
      slug: string;
      name: string;
      description?: string | null;
      digest_schedule: 'off' | 'daily' | 'weekly';
      digest_channel: 'slack' | 'email' | 'webhook';
      digest_target?: string | null;
      display_order?: number;
    },
  ): Promise<ReportDashboardRow> {
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `INSERT INTO public.crm_report_dashboards (
         org_id, slug, name, description, digest_schedule, digest_channel,
         digest_target, display_order, created_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (org_id, slug) DO UPDATE SET
         name = EXCLUDED.name,
         description = EXCLUDED.description,
         digest_schedule = EXCLUDED.digest_schedule,
         digest_channel = EXCLUDED.digest_channel,
         digest_target = EXCLUDED.digest_target,
         display_order = EXCLUDED.display_order,
         updated_at = now()
       RETURNING *`,
      [
        ctx.orgId,
        input.slug,
        input.name,
        input.description ?? null,
        input.digest_schedule,
        input.digest_channel,
        input.digest_target ?? null,
        input.display_order ?? 0,
        ctx.actorId,
      ],
    );
    const r = res.rows[0]!;
    return {
      id: String(r.id),
      slug: String(r.slug),
      name: String(r.name),
      description: r.description ? String(r.description) : null,
      digest_schedule: (r.digest_schedule as ReportDashboardRow['digest_schedule']) ?? 'off',
      digest_channel: (r.digest_channel as ReportDashboardRow['digest_channel']) ?? 'slack',
      digest_target: r.digest_target ? String(r.digest_target) : null,
      last_digest_at: r.last_digest_at ? new Date(String(r.last_digest_at)).toISOString() : null,
      display_order: Number(r.display_order ?? 0),
      created_by: String(r.created_by),
      updated_at: new Date(String(r.updated_at)).toISOString(),
    };
  }

  async getReportDashboard(ctx: ActorContext, slug: string): Promise<ReportDashboardRow | null> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_report_dashboards WHERE org_id = $1 AND slug = $2 LIMIT 1`,
      [ctx.orgId, slug],
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: String(r.id),
      slug: String(r.slug),
      name: String(r.name),
      description: r.description ? String(r.description) : null,
      digest_schedule: (r.digest_schedule as ReportDashboardRow['digest_schedule']) ?? 'off',
      digest_channel: (r.digest_channel as ReportDashboardRow['digest_channel']) ?? 'slack',
      digest_target: r.digest_target ? String(r.digest_target) : null,
      last_digest_at: r.last_digest_at ? new Date(String(r.last_digest_at)).toISOString() : null,
      display_order: Number(r.display_order ?? 0),
      created_by: String(r.created_by),
      updated_at: new Date(String(r.updated_at)).toISOString(),
    };
  }

  async deleteReportDashboard(ctx: ActorContext, slug: string): Promise<boolean> {
    const res = await withOrgWriteQuery<{ id: string }>(
      this.pool,
      ctx.orgId,
      `DELETE FROM public.crm_report_dashboards WHERE org_id = $1 AND slug = $2 RETURNING id`,
      [ctx.orgId, slug],
    );
    return res.rows.length > 0;
  }

  async markDashboardDigestSent(ctx: ActorContext, slug: string): Promise<void> {
    await withOrgWriteQuery(
      this.pool,
      ctx.orgId,
      `UPDATE public.crm_report_dashboards SET last_digest_at = now(), updated_at = now()
       WHERE org_id = $1 AND slug = $2`,
      [ctx.orgId, slug],
    );
  }

  // ---------------------------------------------------------------------------
  // 9. EMAIL TRACKING & MAILBOX LIMITS
  // ---------------------------------------------------------------------------

  async recordEmailTrackingEvent(
    ctx: ActorContext,
    input: {
      message_ref: string;
      cadence_run_id?: string | null;
      template_slug?: string | null;
      variant_key?: 'A' | 'B';
      object_slug?: string | null;
      record_id?: string | null;
      recipient_email?: string | null;
      event_type: 'sent' | 'open' | 'click' | 'reply' | 'bounce' | 'unsubscribe';
      target_url?: string | null;
      user_agent?: string | null;
    },
  ): Promise<{ id: string; occurred_at: string }> {
    const res = await withOrgWriteQuery<{ id: string; occurred_at: string }>(
      this.pool,
      ctx.orgId,
      `INSERT INTO public.crm_email_tracking_events (
         org_id, message_ref, cadence_run_id, template_slug, variant_key,
         object_slug, record_id, recipient_email, event_type, target_url, user_agent
       ) VALUES ($1,$2,$3::uuid,$4,$5,$6,$7::uuid,$8,$9,$10,$11)
       RETURNING id, occurred_at`,
      [
        ctx.orgId,
        input.message_ref,
        input.cadence_run_id ?? null,
        input.template_slug ?? null,
        input.variant_key === 'B' ? 'B' : 'A',
        input.object_slug ?? null,
        input.record_id ?? null,
        input.recipient_email ?? null,
        input.event_type,
        input.target_url ?? null,
        input.user_agent ? input.user_agent.slice(0, 300) : null,
      ],
    );
    const r = res.rows[0]!;
    return { id: String(r.id), occurred_at: new Date(String(r.occurred_at)).toISOString() };
  }

  async getEmailTrackingStats(ctx: ActorContext, templateSlug?: string): Promise<EmailTrackingStatsRow[]> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT
         COALESCE(template_slug, 'direct') AS template_slug,
         variant_key,
         count(*) FILTER (WHERE event_type = 'sent')::int AS sent,
         count(DISTINCT message_ref) FILTER (WHERE event_type = 'open')::int AS opens,
         count(DISTINCT message_ref) FILTER (WHERE event_type = 'click')::int AS clicks,
         count(DISTINCT message_ref) FILTER (WHERE event_type = 'reply')::int AS replies,
         count(DISTINCT message_ref) FILTER (WHERE event_type = 'bounce')::int AS bounces,
         count(DISTINCT message_ref) FILTER (WHERE event_type = 'unsubscribe')::int AS unsubscribes
       FROM public.crm_email_tracking_events
       WHERE org_id = $1
         AND ($2::text IS NULL OR template_slug = $2)
       GROUP BY COALESCE(template_slug, 'direct'), variant_key
       ORDER BY template_slug ASC, variant_key ASC`,
      [ctx.orgId, templateSlug ?? null],
    );
    return res.rows.map((r) => {
      const sent = Math.max(0, Number(r.sent ?? 0));
      const opens = Number(r.opens ?? 0);
      const clicks = Number(r.clicks ?? 0);
      const replies = Number(r.replies ?? 0);
      const rate = (count: number) => sent ? Number(((count / sent) * 100).toFixed(1)) : null;
      return {
        template_slug: String(r.template_slug),
        variant_key: r.variant_key === 'B' ? 'B' : 'A',
        sent,
        opens,
        clicks,
        replies,
        bounces: Number(r.bounces ?? 0),
        unsubscribes: Number(r.unsubscribes ?? 0),
        open_rate_pct: rate(opens),
        click_rate_pct: rate(clicks),
        reply_rate_pct: rate(replies),
      };
    });
  }

  async getMailboxOwner(ctx: ActorContext, mailboxId: string): Promise<{ id: string; owner_id: string } | null> {
    const res = await withOrgReadQuery<{ id: string; owner_id: string }>(
      this.pool,
      ctx.orgId,
      `SELECT id, owner_id FROM public.crm_mailboxes WHERE org_id = $1 AND id = $2::uuid LIMIT 1`,
      [ctx.orgId, mailboxId],
    );
    return res.rows[0] ?? null;
  }

  async updateMailboxLimits(
    ctx: ActorContext,
    mailboxId: string,
    input: {
      daily_send_limit?: number;
      hourly_send_limit?: number;
      tracking_opens_enabled?: boolean;
      tracking_clicks_enabled?: boolean;
    },
  ): Promise<Record<string, unknown> | null> {
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `UPDATE public.crm_mailboxes
       SET daily_send_limit = COALESCE($3, daily_send_limit),
           hourly_send_limit = COALESCE($4, hourly_send_limit),
           tracking_opens_enabled = COALESCE($5, tracking_opens_enabled),
           tracking_clicks_enabled = COALESCE($6, tracking_clicks_enabled),
           updated_at = now()
       WHERE org_id = $1 AND id = $2::uuid
       RETURNING id, owner_id, email_address, email_address AS account_email, provider,
                 daily_send_limit, hourly_send_limit,
                 tracking_opens_enabled, tracking_clicks_enabled`,
      [
        ctx.orgId,
        mailboxId,
        input.daily_send_limit ?? null,
        input.hourly_send_limit ?? null,
        input.tracking_opens_enabled ?? null,
        input.tracking_clicks_enabled ?? null,
      ],
    );
    return res.rows[0] ?? null;
  }

  async checkMailboxSendQuota(
    ctx: ActorContext,
    mailboxId: string,
  ): Promise<{
    allowed: boolean;
    hourly_sent: number;
    hourly_limit: number;
    daily_sent: number;
    daily_limit: number;
    tracking_opens_enabled: boolean;
    tracking_clicks_enabled: boolean;
  }> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT
         m.daily_send_limit,
         m.hourly_send_limit,
         m.tracking_opens_enabled,
         m.tracking_clicks_enabled,
         (SELECT count(*)::int FROM public.crm_email_tracking_events e
          WHERE e.org_id = $1 AND e.event_type = 'sent'
            AND e.occurred_at >= now() - interval '1 hour') AS hourly_sent,
         (SELECT count(*)::int FROM public.crm_email_tracking_events e
          WHERE e.org_id = $1 AND e.event_type = 'sent'
            AND e.occurred_at >= now() - interval '24 hours') AS daily_sent
       FROM public.crm_mailboxes m
       WHERE m.org_id = $1 AND m.id = $2::uuid`,
      [ctx.orgId, mailboxId],
    );
    const r = res.rows[0];
    if (!r) {
      return {
        allowed: true,
        hourly_sent: 0,
        hourly_limit: 40,
        daily_sent: 0,
        daily_limit: 200,
        tracking_opens_enabled: false,
        tracking_clicks_enabled: false,
      };
    }
    const hourlySent = Number(r.hourly_sent ?? 0);
    const hourlyLimit = Number(r.hourly_send_limit ?? 40);
    const dailySent = Number(r.daily_sent ?? 0);
    const dailyLimit = Number(r.daily_send_limit ?? 200);
    return {
      allowed: hourlySent < hourlyLimit && dailySent < dailyLimit,
      hourly_sent: hourlySent,
      hourly_limit: hourlyLimit,
      daily_sent: dailySent,
      daily_limit: dailyLimit,
      tracking_opens_enabled: Boolean(r.tracking_opens_enabled),
      tracking_clicks_enabled: Boolean(r.tracking_clicks_enabled),
    };
  }

  // ---------------------------------------------------------------------------
  // 10. ENTERPRISE ADMIN: TEAMS, TERRITORIES, SSO & SCIM 2.0
  // ---------------------------------------------------------------------------

  async listTeams(ctx: ActorContext): Promise<TeamWithMembersRow[]> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT
         t.id, t.slug, t.name, t.description, t.parent_team_id, t.manager_actor_id, t.created_at,
         COALESCE((
           SELECT jsonb_agg(jsonb_build_object('user_id', m.user_id, 'member_role', m.member_role) ORDER BY m.user_id)
           FROM public.crm_team_members m
           WHERE m.org_id = t.org_id AND m.team_id = t.id
         ), '[]'::jsonb) AS members_json
       FROM public.crm_teams t
       WHERE t.org_id = $1
       ORDER BY t.name ASC`,
      [ctx.orgId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      slug: String(r.slug),
      name: String(r.name),
      description: r.description ? String(r.description) : null,
      parent_team_id: r.parent_team_id ? String(r.parent_team_id) : null,
      manager_actor_id: r.manager_actor_id ? String(r.manager_actor_id) : null,
      members: Array.isArray(r.members_json) ? (r.members_json as TeamWithMembersRow['members']) : [],
      created_at: new Date(String(r.created_at)).toISOString(),
    }));
  }

  async upsertTeam(
    ctx: ActorContext,
    input: {
      slug: string;
      name: string;
      description?: string | null;
      parent_team_id?: string | null;
      manager_actor_id?: string | null;
      members?: Array<{ user_id: string; member_role: string }>;
    },
  ): Promise<TeamWithMembersRow> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const teamRes = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_teams (org_id, slug, name, description, parent_team_id, manager_actor_id)
         VALUES ($1, $2, $3, $4, $5::uuid, $6)
         ON CONFLICT (org_id, slug) DO UPDATE SET
           name = EXCLUDED.name,
           description = EXCLUDED.description,
           parent_team_id = EXCLUDED.parent_team_id,
           manager_actor_id = EXCLUDED.manager_actor_id
         RETURNING *`,
        [
          ctx.orgId,
          input.slug,
          input.name,
          input.description ?? null,
          input.parent_team_id ?? null,
          input.manager_actor_id ?? null,
        ],
      );
      const t = teamRes.rows[0]!;
      const teamId = String(t.id);
      if (input.members) {
        await client.query(`DELETE FROM public.crm_team_members WHERE org_id = $1 AND team_id = $2::uuid`, [
          ctx.orgId,
          teamId,
        ]);
        const dedupedMembers = new Map<string, string>();
        for (const m of input.members) {
          dedupedMembers.set(m.user_id, m.member_role || 'member');
        }
        if (dedupedMembers.size > 0) {
          await client.query(
            `INSERT INTO public.crm_team_members (org_id, team_id, user_id, member_role)
             SELECT $1, $2::uuid, u.user_id, u.member_role
             FROM unnest($3::text[], $4::text[]) AS u(user_id, member_role)
             ON CONFLICT (org_id, team_id, user_id) DO UPDATE SET member_role = EXCLUDED.member_role`,
            [ctx.orgId, teamId, [...dedupedMembers.keys()], [...dedupedMembers.values()]],
          );
        }
      }
      const membersRes = await client.query<{ user_id: string; member_role: string }>(
        `SELECT user_id, member_role FROM public.crm_team_members
         WHERE org_id = $1 AND team_id = $2::uuid ORDER BY user_id ASC`,
        [ctx.orgId, teamId],
      );
      return {
        id: teamId,
        slug: String(t.slug),
        name: String(t.name),
        description: t.description ? String(t.description) : null,
        parent_team_id: t.parent_team_id ? String(t.parent_team_id) : null,
        manager_actor_id: t.manager_actor_id ? String(t.manager_actor_id) : null,
        members: membersRes.rows,
        created_at: new Date(String(t.created_at)).toISOString(),
      };
    });
  }

  async deleteTeam(ctx: ActorContext, slug: string): Promise<boolean> {
    const res = await withOrgWriteQuery<{ id: string }>(
      this.pool,
      ctx.orgId,
      `DELETE FROM public.crm_teams WHERE org_id = $1 AND slug = $2 RETURNING id`,
      [ctx.orgId, slug],
    );
    return res.rows.length > 0;
  }

  async listTerritoryRules(ctx: ActorContext, objectSlug?: string): Promise<TerritoryRuleRow[]> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_territory_rules
       WHERE org_id = $1 AND ($2::text IS NULL OR object_slug = $2)
       ORDER BY priority ASC, slug ASC`,
      [ctx.orgId, objectSlug ?? null],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      slug: String(r.slug),
      name: String(r.name),
      priority: Number(r.priority ?? 100),
      enabled: Boolean(r.enabled),
      object_slug: (r.object_slug as TerritoryRuleRow['object_slug']) ?? 'company',
      conditions: (r.conditions_json as Record<string, unknown>) ?? {},
      assign_team_id: r.assign_team_id ? String(r.assign_team_id) : null,
      assign_owner_id: r.assign_owner_id ? String(r.assign_owner_id) : null,
      round_robin_actors: Array.isArray(r.round_robin_actors_json) ? (r.round_robin_actors_json as string[]) : [],
      round_robin_cursor: Number(r.round_robin_cursor ?? 0),
      updated_by: String(r.updated_by),
      updated_at: new Date(String(r.updated_at)).toISOString(),
    }));
  }

  async upsertTerritoryRule(
    ctx: ActorContext,
    input: {
      slug: string;
      name: string;
      priority: number;
      enabled: boolean;
      object_slug: 'company' | 'person' | 'deal';
      conditions: Record<string, unknown>;
      assign_team_id?: string | null;
      assign_owner_id?: string | null;
      round_robin_actors: string[];
    },
    createOnly = false,
  ): Promise<TerritoryRuleRow> {
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `INSERT INTO public.crm_territory_rules (
         org_id, slug, name, priority, enabled, object_slug, conditions_json,
         assign_team_id, assign_owner_id, round_robin_actors_json, updated_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::uuid,$9,$10::jsonb,$11)
       ON CONFLICT (org_id, slug) DO UPDATE SET
         name = EXCLUDED.name,
         priority = EXCLUDED.priority,
         enabled = EXCLUDED.enabled,
         object_slug = EXCLUDED.object_slug,
         conditions_json = EXCLUDED.conditions_json,
         assign_team_id = EXCLUDED.assign_team_id,
         assign_owner_id = EXCLUDED.assign_owner_id,
         round_robin_actors_json = EXCLUDED.round_robin_actors_json,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()
       WHERE NOT $12::boolean
       RETURNING *`,
      [
        ctx.orgId,
        input.slug,
        input.name,
        input.priority,
        input.enabled,
        input.object_slug,
        JSON.stringify(input.conditions),
        input.assign_team_id ?? null,
        input.assign_owner_id ?? null,
        JSON.stringify(input.round_robin_actors),
        ctx.actorId,
        createOnly,
      ],
    );
    const r = res.rows[0];
    if (!r) {
      const existing = (await this.listTerritoryRules(ctx)).find(rule => rule.slug === input.slug);
      throw new CrmDomainError(409, 'RULE_NAME_TAKEN',
        `${existing?.name ?? 'Another rule'} already uses the short name “${input.slug}”. Choose another short name.`);
    }
    return {
      id: String(r.id),
      slug: String(r.slug),
      name: String(r.name),
      priority: Number(r.priority ?? 100),
      enabled: Boolean(r.enabled),
      object_slug: (r.object_slug as TerritoryRuleRow['object_slug']) ?? 'company',
      conditions: (r.conditions_json as Record<string, unknown>) ?? {},
      assign_team_id: r.assign_team_id ? String(r.assign_team_id) : null,
      assign_owner_id: r.assign_owner_id ? String(r.assign_owner_id) : null,
      round_robin_actors: Array.isArray(r.round_robin_actors_json) ? (r.round_robin_actors_json as string[]) : [],
      round_robin_cursor: Number(r.round_robin_cursor ?? 0),
      updated_by: String(r.updated_by),
      updated_at: new Date(String(r.updated_at)).toISOString(),
    };
  }

  // Serialize competing creates on this rule. A rollback releases the same turn.
  async takeTerritoryTurnTx(
    client: PoolClient,
    ctx: ActorContext,
    rule: TerritoryRuleRow,
  ): Promise<TerritoryRuleRow> {
    const result = await client.query<{ cursor: number }>(
      `UPDATE public.crm_territory_rules
       SET round_robin_cursor = round_robin_cursor + 1, updated_at = now()
       WHERE org_id = $1 AND id = $2::uuid AND enabled AND object_slug = $3
         AND assign_owner_id IS NULL AND assign_team_id IS NOT DISTINCT FROM $4::uuid
         AND round_robin_actors_json = $5::jsonb AND conditions_json = $6::jsonb
       RETURNING round_robin_cursor - 1 AS cursor`,
      [ctx.orgId, rule.id, rule.object_slug, rule.assign_team_id,
        JSON.stringify(rule.round_robin_actors), JSON.stringify(rule.conditions)],
    );
    const turn = result.rows[0];
    if (!turn) throw new CrmDomainError(409, 'TERRITORY_CHANGED', 'The territory assignment changed. Retry the request.');
    return { ...rule, round_robin_cursor: turn.cursor };
  }

  async advanceTerritoryCursor(ctx: ActorContext, ruleId: string, nextCursor: number): Promise<void> {
    await withOrgWriteQuery(
      this.pool,
      ctx.orgId,
      `UPDATE public.crm_territory_rules SET round_robin_cursor = $3, updated_at = now()
       WHERE org_id = $1 AND id = $2::uuid`,
      [ctx.orgId, ruleId, nextCursor],
    );
  }

  async deleteTerritoryRule(ctx: ActorContext, slug: string): Promise<boolean> {
    const res = await withOrgWriteQuery<{ id: string }>(
      this.pool,
      ctx.orgId,
      `DELETE FROM public.crm_territory_rules WHERE org_id = $1 AND slug = $2 RETURNING id`,
      [ctx.orgId, slug],
    );
    return res.rows.length > 0;
  }

  async listSsoProviders(ctx: ActorContext): Promise<SsoProviderRow[]> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_sso_providers WHERE org_id = $1 ORDER BY slug ASC`,
      [ctx.orgId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      slug: String(r.slug),
      protocol: r.protocol === 'saml' ? 'saml' : 'oidc',
      display_name: String(r.display_name),
      issuer_url: String(r.issuer_url),
      sso_url: String(r.sso_url),
      client_id: r.client_id ? String(r.client_id) : null,
      client_credential_ref: r.client_credential_ref ? String(r.client_credential_ref) : null,
      certificate_fingerprint_sha256: r.certificate_fingerprint_sha256 ? String(r.certificate_fingerprint_sha256) : null,
      domains: Array.isArray(r.domains_json) ? (r.domains_json as string[]) : [],
      default_role: String(r.default_role ?? 'rep'),
      jit_provisioning: Boolean(r.jit_provisioning),
      enabled: Boolean(r.enabled),
      updated_by: String(r.updated_by),
      updated_at: new Date(String(r.updated_at)).toISOString(),
    }));
  }

  async upsertSsoProvider(
    ctx: ActorContext,
    input: {
      slug: string;
      protocol: 'saml' | 'oidc';
      display_name: string;
      issuer_url: string;
      sso_url: string;
      client_id?: string | null;
      client_credential_ref?: string | null;
      certificate_fingerprint_sha256?: string | null;
      domains: string[];
      default_role: string;
      jit_provisioning: boolean;
      enabled: boolean;
    },
  ): Promise<SsoProviderRow> {
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `INSERT INTO public.crm_sso_providers (
         org_id, slug, protocol, display_name, issuer_url, sso_url,
         client_id, client_credential_ref, certificate_fingerprint_sha256,
         domains_json, default_role, jit_provisioning, enabled, updated_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14)
       ON CONFLICT (org_id, slug) DO UPDATE SET
         protocol = EXCLUDED.protocol,
         display_name = EXCLUDED.display_name,
         issuer_url = EXCLUDED.issuer_url,
         sso_url = EXCLUDED.sso_url,
         client_id = EXCLUDED.client_id,
         client_credential_ref = EXCLUDED.client_credential_ref,
         certificate_fingerprint_sha256 = EXCLUDED.certificate_fingerprint_sha256,
         domains_json = EXCLUDED.domains_json,
         default_role = EXCLUDED.default_role,
         jit_provisioning = EXCLUDED.jit_provisioning,
         enabled = EXCLUDED.enabled,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()
       RETURNING *`,
      [
        ctx.orgId,
        input.slug,
        input.protocol,
        input.display_name,
        input.issuer_url,
        input.sso_url,
        input.client_id ?? null,
        input.client_credential_ref ?? null,
        input.certificate_fingerprint_sha256 ?? null,
        JSON.stringify(input.domains),
        input.default_role,
        input.jit_provisioning,
        input.enabled,
        ctx.actorId,
      ],
    );
    const r = res.rows[0]!;
    return {
      id: String(r.id),
      slug: String(r.slug),
      protocol: r.protocol === 'saml' ? 'saml' : 'oidc',
      display_name: String(r.display_name),
      issuer_url: String(r.issuer_url),
      sso_url: String(r.sso_url),
      client_id: r.client_id ? String(r.client_id) : null,
      client_credential_ref: r.client_credential_ref ? String(r.client_credential_ref) : null,
      certificate_fingerprint_sha256: r.certificate_fingerprint_sha256 ? String(r.certificate_fingerprint_sha256) : null,
      domains: Array.isArray(r.domains_json) ? (r.domains_json as string[]) : [],
      default_role: String(r.default_role ?? 'rep'),
      jit_provisioning: Boolean(r.jit_provisioning),
      enabled: Boolean(r.enabled),
      updated_by: String(r.updated_by),
      updated_at: new Date(String(r.updated_at)).toISOString(),
    };
  }

  async deleteSsoProvider(ctx: ActorContext, slug: string): Promise<boolean> {
    const res = await withOrgWriteQuery<{ id: string }>(
      this.pool,
      ctx.orgId,
      `DELETE FROM public.crm_sso_providers WHERE org_id = $1 AND slug = $2 RETURNING id`,
      [ctx.orgId, slug],
    );
    return res.rows.length > 0;
  }

  async createScimToken(
    ctx: ActorContext,
    input: { label: string; scopes: string[] },
  ): Promise<{ token: ScimTokenRow; raw_token: string }> {
    const rawToken = `crm_scim_${randomBytes(24).toString('base64url')}`;
    const tokenPrefix = rawToken.slice(0, 16);
    const tokenSha = createHash('sha256').update(rawToken).digest('hex');
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `INSERT INTO public.crm_scim_tokens (org_id, label, token_prefix, token_sha256, scopes_json, created_by)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       RETURNING id, label, token_prefix, scopes_json, active, last_used_at, created_by, created_at`,
      [ctx.orgId, input.label, tokenPrefix, tokenSha, JSON.stringify(input.scopes), ctx.actorId],
    );
    const r = res.rows[0]!;
    return {
      raw_token: rawToken,
      token: {
        id: String(r.id),
        label: String(r.label),
        token_prefix: String(r.token_prefix),
        scopes: Array.isArray(r.scopes_json) ? (r.scopes_json as string[]) : [],
        active: Boolean(r.active),
        last_used_at: r.last_used_at ? new Date(String(r.last_used_at)).toISOString() : null,
        created_by: String(r.created_by),
        created_at: new Date(String(r.created_at)).toISOString(),
      },
    };
  }

  async listScimTokens(ctx: ActorContext): Promise<ScimTokenRow[]> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT id, label, token_prefix, scopes_json, active, last_used_at, created_by, created_at
       FROM public.crm_scim_tokens WHERE org_id = $1 ORDER BY created_at DESC`,
      [ctx.orgId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      label: String(r.label),
      token_prefix: String(r.token_prefix),
      scopes: Array.isArray(r.scopes_json) ? (r.scopes_json as string[]) : [],
      active: Boolean(r.active),
      last_used_at: r.last_used_at ? new Date(String(r.last_used_at)).toISOString() : null,
      created_by: String(r.created_by),
      created_at: new Date(String(r.created_at)).toISOString(),
    }));
  }

  async revokeScimToken(ctx: ActorContext, tokenId: string): Promise<boolean> {
    const res = await withOrgWriteQuery<{ id: string }>(
      this.pool,
      ctx.orgId,
      `UPDATE public.crm_scim_tokens SET active = false WHERE org_id = $1 AND id = $2::uuid RETURNING id`,
      [ctx.orgId, tokenId],
    );
    return res.rows.length > 0;
  }

  async verifyScimToken(orgId: string, rawToken: string): Promise<{ id: string; scopes: string[] } | null> {
    const tokenSha = createHash('sha256').update(rawToken).digest('hex');
    const res = await withOrgWriteQuery<{ id: string; scopes_json: string[] }>(
      this.pool,
      orgId,
      `UPDATE public.crm_scim_tokens
       SET last_used_at = now()
       WHERE org_id = $1 AND token_sha256 = $2 AND active = true
       RETURNING id, scopes_json`,
      [orgId, tokenSha],
    );
    const r = res.rows[0];
    if (!r) return null;
    return { id: String(r.id), scopes: Array.isArray(r.scopes_json) ? r.scopes_json : [] };
  }

  async listScimUsers(ctx: ActorContext): Promise<ScimUserRow[]> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_scim_users WHERE org_id = $1 ORDER BY user_name ASC`,
      [ctx.orgId],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      external_id: r.external_id ? String(r.external_id) : null,
      user_name: String(r.user_name),
      email: String(r.email),
      display_name: String(r.display_name),
      active: Boolean(r.active),
      role: String(r.role ?? 'rep'),
      team_ids: Array.isArray(r.team_ids_json) ? (r.team_ids_json as string[]) : [],
      raw_scim: (r.raw_scim_json as Record<string, unknown>) ?? {},
      created_at: new Date(String(r.created_at)).toISOString(),
      updated_at: new Date(String(r.updated_at)).toISOString(),
    }));
  }

  async upsertScimUser(
    ctx: ActorContext,
    input: {
      external_id?: string | null;
      user_name: string;
      email: string;
      display_name: string;
      active: boolean;
      role: string;
      team_ids: string[];
      raw_scim: Record<string, unknown>;
    },
  ): Promise<ScimUserRow> {
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `INSERT INTO public.crm_scim_users (
         org_id, external_id, user_name, email, display_name, active, role, team_ids_json, raw_scim_json
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb)
       ON CONFLICT (org_id, user_name) DO UPDATE SET
         external_id = COALESCE(EXCLUDED.external_id, public.crm_scim_users.external_id),
         email = EXCLUDED.email,
         display_name = EXCLUDED.display_name,
         active = EXCLUDED.active,
         role = EXCLUDED.role,
         team_ids_json = EXCLUDED.team_ids_json,
         raw_scim_json = EXCLUDED.raw_scim_json,
         updated_at = now()
       RETURNING *`,
      [
        ctx.orgId,
        input.external_id ?? null,
        input.user_name,
        input.email,
        input.display_name,
        input.active,
        input.role,
        JSON.stringify(input.team_ids),
        JSON.stringify(input.raw_scim),
      ],
    );
    const r = res.rows[0]!;
    return {
      id: String(r.id),
      external_id: r.external_id ? String(r.external_id) : null,
      user_name: String(r.user_name),
      email: String(r.email),
      display_name: String(r.display_name),
      active: Boolean(r.active),
      role: String(r.role ?? 'rep'),
      team_ids: Array.isArray(r.team_ids_json) ? (r.team_ids_json as string[]) : [],
      raw_scim: (r.raw_scim_json as Record<string, unknown>) ?? {},
      created_at: new Date(String(r.created_at)).toISOString(),
      updated_at: new Date(String(r.updated_at)).toISOString(),
    };
  }

  async deactivateScimUser(ctx: ActorContext, userId: string): Promise<boolean> {
    const res = await withOrgWriteQuery<{ id: string }>(
      this.pool,
      ctx.orgId,
      `UPDATE public.crm_scim_users SET active = false, updated_at = now()
       WHERE org_id = $1 AND id = $2::uuid RETURNING id`,
      [ctx.orgId, userId],
    );
    return res.rows.length > 0;
  }
}
