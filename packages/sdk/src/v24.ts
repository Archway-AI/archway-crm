/** Sends one API request. Path and query are already encoded. */
export type V24Request = <T>(method: string, path: string, body?: unknown) => Promise<T>;

export interface DeletedResponse {
  ok: true;
  deleted: boolean;
}

// -- Ask workspace, schema evolution and field backfill ----------------------

export interface AskV2Request {
  question: string;
  /** Continues an existing thread. Omit it to start a new one. */
  thread_id?: string | null;
  route_context?: string;
  record_object_slug?: string;
  record_id?: string;
  enable_tools?: boolean;
}

export interface AskCitation {
  id: string;
  object_slug: string;
  title: string;
  href: string;
  snippet?: string;
}

export interface AskProposedAction {
  id: string;
  kind:
    | 'create_task'
    | 'log_note'
    | 'stage_move'
    | 'pause_cadence'
    | 'queue_autopilot_proposal'
    | 'assign_thread'
    | 'create_record'
    | 'update_record'
    | 'enrich_record'
    | 'propose_schema_field'
    | 'start_field_backfill';
  title: string;
  rationale: string;
  risk: 'standard' | 'high';
  requires_approval: boolean;
  object_slug: string | null;
  record_id: string | null;
  payload: Record<string, unknown>;
}

export interface AskToolTrace {
  id: string;
  tool: string;
  args_summary: string;
  result_summary: string;
  duration_ms: number;
}

export interface AskTableArtifact {
  id: string;
  kind: 'table';
  title: string;
  object_slug?: string;
  columns: Array<{
    key: string;
    label: string;
    format: 'text' | 'currency_cents' | 'number' | 'date' | 'badge' | 'link';
  }>;
  rows: Array<Record<string, unknown>>;
}

export interface AskChartArtifact {
  id: string;
  kind: 'chart';
  chart_type: 'bar' | 'line' | 'area' | 'funnel' | 'stacked_bar';
  title: string;
  subtitle?: string;
  unit: 'count' | 'currency_cents' | 'percent';
  series: Array<{ label: string; value: number; secondary_value?: number; href?: string }>;
}

export type AskArtifact = AskTableArtifact | AskChartArtifact;

export type SchemaFieldType =
  | 'text'
  | 'select'
  | 'number'
  | 'money'
  | 'date'
  | 'boolean'
  | 'url'
  | 'email'
  | 'ai_magic';

export interface AskSchemaProposal {
  id: string;
  object_slug: string;
  field_slug: string;
  label: string;
  field_type: SchemaFieldType;
  options?: string[];
  backfill_prompt?: string;
  rationale: string;
}

export interface AskThread {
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

export interface AskTurn {
  id: string;
  thread_id: string | null;
  turn_index: number;
  actor_id: string;
  question: string;
  route_context: string | null;
  record_object_slug: string | null;
  record_id: string | null;
  answer_markdown: string;
  citations: AskCitation[];
  proposed_actions: AskProposedAction[];
  executed_actions: unknown[];
  tool_calls: AskToolTrace[];
  artifacts: AskArtifact[];
  schema_proposals: AskSchemaProposal[];
  ai_provider: string;
  ai_model: string;
  latency_ms: number;
  created_at: string;
}

export interface AskV2Response {
  ok: true;
  session_id: string;
  thread: AskThread;
  turn: AskTurn;
  answer_markdown: string;
  citations: AskCitation[];
  proposed_actions: AskProposedAction[];
  tool_calls: AskToolTrace[];
  artifacts: AskArtifact[];
  schema_proposals: AskSchemaProposal[];
  ai_meta: { provider: string; model: string; usedLlm: boolean; latencyMs?: number; fallbackReason?: string };
}

export interface ApplySchemaFieldRequest {
  object_slug: string;
  field_slug: string;
  label?: string;
  field_type?: SchemaFieldType;
  options?: string[];
  /** Also starts a propose-only backfill of the new field. */
  run_backfill?: boolean;
  backfill_prompt?: string;
}

export interface ApplySchemaFieldResponse {
  ok: true;
  object_slug: string;
  field_slug: string;
  applied: { already_exists: boolean } & Record<string, unknown>;
  backfill_job: FieldBackfillJob | null;
}

export interface FieldBackfillJob {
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

export interface RunFieldBackfillRequest {
  object_slug: string;
  field_slug: string;
  prompt: string;
  filter_ast?: Record<string, unknown> | null;
  /** `propose` (the default) stores proposals only. `apply` also writes them to the records. */
  mode?: 'propose' | 'apply';
  max_records?: number;
}

export interface ApplyFieldBackfillRequest {
  /** Omit it to apply every proposal that meets `min_confidence`. */
  record_ids?: string[];
  min_confidence?: number;
}

// -- Semantic embeddings -----------------------------------------------------

export type SemanticSourceKind =
  | 'company'
  | 'person'
  | 'deal'
  | 'activity'
  | 'transcript'
  | 'email'
  | 'note'
  | 'memory'
  | 'document'
  | 'deal_room_comment'
  | 'workspace_file';

export interface EmbeddingStats {
  total_chunks: number;
  by_kind: Record<string, number>;
  models: string[];
  last_indexed_at: string | null;
}

export interface ReindexEmbeddingsRequest {
  source_kinds?: SemanticSourceKind[];
  limit?: number;
}

export interface ReindexEmbeddingsResponse {
  ok: true;
  indexed_chunks: number;
  model: string;
  dimensions: number;
  used_api: boolean;
}

export interface SearchSemanticRequest {
  query: string;
  source_kinds?: SemanticSourceKind[];
  object_slug?: string;
  limit?: number;
}

export interface SemanticHit {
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

export interface SearchSemanticResponse {
  ok: true;
  query: string;
  embedding_model: string;
  dimensions: number;
  used_api: boolean;
  hits: SemanticHit[];
}

// -- Slack -------------------------------------------------------------------

/** The `*_ref` fields take a secret reference such as `connect:<profile>/<binding>` or `env:NAME`. */
export interface SlackConfigUpsert {
  workspace_name?: string;
  team_id?: string | null;
  bot_credential_ref?: string | null;
  signing_secret_ref?: string | null;
  webhook_url_ref?: string | null;
  default_channel_id?: string | null;
  meeting_prep_channel_id?: string | null;
  approvals_channel_id?: string | null;
  deal_alerts_channel_id?: string | null;
  lead_minutes_before_meeting?: number;
  enabled?: boolean;
}

export interface SlackConnection {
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

export interface SlackDelivery {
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

export interface SlackNotificationRequest {
  event_kind?: 'meeting_prep' | 'approval_card' | 'deal_alert' | 'digest' | 'test';
  channel_id?: string;
  headline: string;
  body_markdown: string;
  related_object_slug?: string;
  related_record_id?: string;
  /** With `event_kind: 'approval_card'`, adds approve and reject buttons for this proposal. */
  proposal_id?: string;
  dedupe_key?: string;
}

// -- Enrichment and relationship intelligence --------------------------------

export type EnrichmentProviderSlug = 'apollo' | 'pdl' | 'clearbit' | 'webhook' | 'live_domain' | 'deterministic';

export interface EnrichmentProviderConfig {
  enabled?: boolean;
  credential_ref?: string | null;
  endpoint_url?: string | null;
  field_map?: Record<string, string>;
}

/** Replaces the whole policy. Omitted settings return to their defaults. */
export interface EnrichmentPolicyUpdate {
  auto_enrich_on_create?: boolean;
  auto_enrich_on_capture?: boolean;
  refresh_after_days?: number;
  provider_order?: EnrichmentProviderSlug[];
  providers_config?: Partial<Record<EnrichmentProviderSlug, EnrichmentProviderConfig>>;
}

export interface EnrichmentPolicy {
  org_id: string;
  auto_enrich_on_create: boolean;
  auto_enrich_on_capture: boolean;
  refresh_after_days: number;
  provider_order: string[];
  providers_config: Record<string, EnrichmentProviderConfig & { enabled: boolean }>;
  updated_by: string;
  updated_at: string;
}

export interface EnrichBatchRequest {
  record_ids: string[];
  /** Defaults to true, which writes the found fields to the records. */
  apply_fields?: boolean;
}

export interface EnrichBatchResponse {
  ok: true;
  processed: number;
  succeeded: number;
  failed: number;
  results: Array<{ record_id: string; ok: boolean; sources_used?: string[]; error?: string }>;
}

export interface RelationshipScore {
  id: string;
  object_slug: 'company' | 'person' | 'deal';
  record_id: string;
  score: number;
  tier: 'very_strong' | 'strong' | 'warm' | 'weak' | 'cold';
  emails_sent: number;
  emails_received: number;
  meetings_count: number;
  calls_count: number;
  touch_count?: number;
  median_reply_hours: number | null;
  response_rate_bps?: number | null;
  last_interaction_at: string | null;
  last_inbound_at?: string | null;
  last_outbound_at?: string | null;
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

export interface RecomputeRelationshipsResponse {
  ok: true;
  companies_scored: number;
  people_scored: number;
  deals_scored?: number;
  top_relationships: RelationshipScore[];
}

// -- View columns, record layouts and dashboards -----------------------------

export interface ViewColumn {
  key: string;
  label?: string;
  visible?: boolean;
  width?: number;
  pinned?: boolean;
  joined_object?: 'company' | 'person' | 'deal';
  joined_field?: string;
}

export interface ViewColumnsConfig {
  columns: ViewColumn[];
}

export interface RecordLayoutUpdate {
  sections: Array<{
    id: string;
    label: string;
    column?: 'left' | 'center' | 'right';
    visible?: boolean;
    pinned?: boolean;
    order: number;
  }>;
  compact_header?: boolean;
  default_tab?: 'timeline' | 'quotes' | 'deal_room' | 'documents' | 'tasks' | 'history';
}

export interface RecordLayout {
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
}

export interface UpdateRecordLayoutResponse {
  ok: true;
  org_id: string;
  object_slug: string;
  layout: RecordLayout;
  updated_by: string;
  updated_at: string;
}

export interface DashboardUpsert {
  slug: string;
  name: string;
  description?: string | null;
  digest_schedule?: 'off' | 'daily' | 'weekly';
  digest_channel?: 'slack' | 'email' | 'webhook';
  digest_target?: string | null;
  display_order?: number;
}

export interface Dashboard {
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

export interface SendDashboardDigestResponse {
  ok: true;
  dashboard_slug: string;
  widget_count: number;
  delivery: SlackDelivery;
}

// -- Mailbox limits, email tracking and the clipper --------------------------

export interface MailboxLimitsUpdate {
  daily_send_limit?: number;
  hourly_send_limit?: number;
  tracking_opens_enabled?: boolean;
  tracking_clicks_enabled?: boolean;
}

export interface MailboxLimits {
  id: string;
  account_email: string;
  provider: string;
  daily_send_limit: number;
  hourly_send_limit: number;
  tracking_opens_enabled: boolean;
  tracking_clicks_enabled: boolean;
}

export interface MailboxQuota {
  allowed: boolean;
  hourly_sent: number;
  hourly_limit: number;
  daily_sent: number;
  daily_limit: number;
  tracking_opens_enabled: boolean;
  tracking_clicks_enabled: boolean;
}

export interface EmailTrackingStats {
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

/** Needs at least one of `company` and `person`. */
export interface ClipUpsertRequest {
  source_url: string;
  source_kind?: 'linkedin_person' | 'linkedin_company' | 'gmail_thread' | 'webpage';
  person?: {
    first_name?: string;
    last_name?: string;
    full_name?: string;
    email?: string;
    title?: string;
    linkedin_url?: string;
  };
  company?: { name: string; domain?: string; industry?: string; linkedin_url?: string };
  note?: string;
  auto_enrich?: boolean;
}

export interface ClipUpsertResponse {
  ok: true;
  company: Record<string, unknown> | null;
  person: Record<string, unknown> | null;
  enrichment: Record<string, unknown> | null;
}

// -- Enterprise admin --------------------------------------------------------

export interface ConnectorTemplate {
  slug: string;
  name: string;
  category: 'billing' | 'engineering' | 'messaging' | 'cdp' | 'support' | 'warehouse';
  transport: 'webhook' | 'mcp' | 'slack_app' | 'api_sync';
  auth_kind: 'hmac_webhook' | 'bearer_secret_ref' | 'slack_bot' | 'oauth2';
  description: string;
  default_endpoint: string;
  docs_url: string;
  sample_events: string[];
  setup_steps: string[];
}

export interface TeamUpsert {
  slug: string;
  name: string;
  description?: string | null;
  parent_team_id?: string | null;
  manager_actor_id?: string | null;
  members?: Array<{ user_id: string; member_role?: 'member' | 'lead' | 'manager' }>;
}

export interface Team {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  parent_team_id: string | null;
  manager_actor_id: string | null;
  members: Array<{ user_id: string; member_role: string }>;
  created_at: string;
}

export type TerritoryObjectSlug = 'company' | 'person' | 'deal';

export interface TerritoryConditions {
  industries?: string[];
  domains_suffix?: string[];
  currencies?: string[];
  min_amount_cents?: number;
  max_amount_cents?: number;
  min_arr_cents?: number;
  regions?: string[];
  lifecycle_stages?: string[];
}

export interface TerritoryUpsert {
  slug: string;
  name: string;
  priority?: number;
  enabled?: boolean;
  object_slug?: TerritoryObjectSlug;
  conditions?: TerritoryConditions;
  assign_team_id?: string | null;
  assign_owner_id?: string | null;
  round_robin_actors?: string[];
}

export interface TerritoryRule {
  id: string;
  slug: string;
  name: string;
  priority: number;
  enabled: boolean;
  object_slug: TerritoryObjectSlug;
  conditions: TerritoryConditions;
  assign_team_id: string | null;
  assign_owner_id: string | null;
  round_robin_actors: string[];
  round_robin_cursor: number;
  updated_by: string;
  updated_at: string;
}

export interface EvaluateTerritoriesRequest {
  /** Defaults to `company`. */
  object_slug?: TerritoryObjectSlug;
  record: Record<string, unknown>;
  /** Also advances the matched rule's round-robin position. */
  commit_cursor?: boolean;
}

export interface TerritoryEvaluation {
  matched_rule: TerritoryRule | null;
  assign_team_id: string | null;
  assign_owner_id: string | null;
  next_round_robin_cursor: number | null;
}

export interface SsoProviderUpsert {
  slug: string;
  protocol: 'saml' | 'oidc';
  display_name: string;
  issuer_url: string;
  sso_url: string;
  client_id?: string | null;
  /** A secret reference, never the raw client secret. */
  client_credential_ref?: string | null;
  certificate_fingerprint_sha256?: string | null;
  domains?: string[];
  default_role?: 'admin' | 'manager' | 'rep' | 'read_only';
  jit_provisioning?: boolean;
  enabled?: boolean;
}

export interface SsoProvider {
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

export type ScimScope = 'users:read' | 'users:write' | 'groups:read' | 'groups:write';

export interface ScimTokenCreate {
  label: string;
  scopes?: ScimScope[];
}

export interface ScimToken {
  id: string;
  label: string;
  token_prefix: string;
  scopes: string[];
  active: boolean;
  last_used_at: string | null;
  created_by: string;
  created_at: string;
}

export interface ScimUser {
  schemas: string[];
  id: string;
  externalId?: string;
  userName: string;
  displayName: string;
  name: { formatted: string; givenName: string; familyName: string };
  emails: Array<{ value: string; primary: boolean; type: string }>;
  active: boolean;
  roles: Array<{ value: string; primary: boolean }>;
  groups: Array<{ value: string }>;
  meta: { resourceType: string; created: string; lastModified: string; location: string };
}

/** The standard SCIM 2.0 list envelope. It has no `ok` field. */
export interface ScimUserListResponse {
  schemas: string[];
  totalResults: number;
  startIndex: number;
  itemsPerPage: number;
  Resources: ScimUser[];
}

const seg = encodeURIComponent;

function withQuery(path: string, params: Record<string, string | number | undefined>): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) qs.set(key, String(value));
  }
  const q = qs.toString();
  return q ? `${path}?${q}` : path;
}

export function createV24SdkMethods(req: V24Request) {
  return {
    askV2: (input: AskV2Request) => req<AskV2Response>('POST', '/v1/agent/ask/v2', input),
    listAskThreads: (opts: { limit?: number } = {}) =>
      req<{ ok: true; threads: AskThread[] }>('GET', withQuery('/v1/agent/ask/threads', { limit: opts.limit })),
    getAskThread: (threadId: string) =>
      req<{ ok: true; thread: AskThread; turns: AskTurn[] }>('GET', `/v1/agent/ask/threads/${seg(threadId)}`),
    deleteAskThread: (threadId: string) =>
      req<DeletedResponse>('DELETE', `/v1/agent/ask/threads/${seg(threadId)}`),
    applySchemaField: (input: ApplySchemaFieldRequest) =>
      req<ApplySchemaFieldResponse>('POST', '/v1/agent/ask/apply-schema', input),
    listBackfillJobs: (opts: { limit?: number } = {}) =>
      req<{ ok: true; jobs: FieldBackfillJob[] }>('GET', withQuery('/v1/agents/backfill-jobs', { limit: opts.limit })),
    runFieldBackfill: (input: RunFieldBackfillRequest) =>
      req<{ ok: true; job: FieldBackfillJob }>('POST', '/v1/agents/backfill-field', input),
    applyFieldBackfill: (jobId: string, input: ApplyFieldBackfillRequest = {}) =>
      req<{ ok: true; job: FieldBackfillJob }>('POST', `/v1/agents/backfill-jobs/${seg(jobId)}/apply`, input),

    getEmbeddingStats: () => req<{ ok: true; stats: EmbeddingStats }>('GET', '/v1/search/embeddings/stats'),
    reindexEmbeddings: (input: ReindexEmbeddingsRequest = {}) =>
      req<ReindexEmbeddingsResponse>('POST', '/v1/search/embeddings/reindex', input),
    searchSemantic: (input: SearchSemanticRequest) =>
      req<SearchSemanticResponse>('POST', '/v1/search/semantic', input),

    getSlackConfig: () =>
      req<{
        ok: true;
        connection: SlackConnection | null;
        deliveries: SlackDelivery[];
        interaction_webhook_url: string;
      }>('GET', '/v1/integrations/slack'),
    upsertSlackConfig: (input: SlackConfigUpsert) =>
      req<{ ok: true; connection: SlackConnection; interaction_webhook_url: string }>(
        'PUT',
        '/v1/integrations/slack',
        input,
      ),
    deleteSlackConfig: () => req<DeletedResponse>('DELETE', '/v1/integrations/slack'),
    sendSlackNotification: (input: SlackNotificationRequest) =>
      req<{ ok: true; delivery: SlackDelivery }>('POST', '/v1/integrations/slack/notify', input),
    sendMeetingPrepToSlack: (prepId: string) =>
      req<{ ok: true; delivery: SlackDelivery }>(
        'POST',
        `/v1/integrations/slack/meeting-prep/${seg(prepId)}/send`,
        {},
      ),

    getEnrichmentPolicy: () => req<{ ok: true; policy: EnrichmentPolicy }>('GET', '/v1/enrichment/policy'),
    updateEnrichmentPolicy: (input: EnrichmentPolicyUpdate) =>
      req<{ ok: true; policy: EnrichmentPolicy }>('PUT', '/v1/enrichment/policy', input),
    enrichBatch: (objectSlug: string, input: EnrichBatchRequest) =>
      req<EnrichBatchResponse>('POST', `/v1/objects/${seg(objectSlug)}/enrich-batch`, input),

    listRelationships: (opts: { object_slug?: 'company' | 'person' | 'deal'; limit?: number } = {}) =>
      req<{ ok: true; scores: RelationshipScore[] }>(
        'GET',
        withQuery('/v1/intelligence/relationships', { object_slug: opts.object_slug, limit: opts.limit }),
      ),
    getRelationshipScore: (objectSlug: 'company' | 'person' | 'deal', recordId: string) =>
      req<{ ok: true; relationship: RelationshipScore | null }>(
        'GET',
        `/v1/objects/${seg(objectSlug)}/records/${seg(recordId)}/relationship`,
      ),
    recomputeRelationships: () =>
      req<RecomputeRelationshipsResponse>('POST', '/v1/intelligence/relationships/recompute', {}),

    updateViewColumns: (viewSlug: string, input: ViewColumnsConfig) =>
      req<{ ok: true; slug: string; columns_config: ViewColumnsConfig }>(
        'PUT',
        `/v1/views/${seg(viewSlug)}/columns`,
        input,
      ),
    getRecordLayout: (objectSlug: string) =>
      req<{ ok: true; object_slug: string; layout: RecordLayout | null }>('GET', `/v1/layouts/${seg(objectSlug)}`),
    updateRecordLayout: (objectSlug: string, input: RecordLayoutUpdate) =>
      req<UpdateRecordLayoutResponse>('PUT', `/v1/layouts/${seg(objectSlug)}`, input),

    listDashboards: () => req<{ ok: true; dashboards: Dashboard[] }>('GET', '/v1/reports/dashboards'),
    upsertDashboard: (input: DashboardUpsert) =>
      req<{ ok: true; dashboard: Dashboard }>('POST', '/v1/reports/dashboards', input),
    deleteDashboard: (slug: string) => req<DeletedResponse>('DELETE', `/v1/reports/dashboards/${seg(slug)}`),
    sendDashboardDigest: (slug: string) =>
      req<SendDashboardDigestResponse>('POST', `/v1/reports/dashboards/${seg(slug)}/send-digest`, {}),

    updateMailboxLimits: (mailboxId: string, input: MailboxLimitsUpdate) =>
      req<{ ok: true; mailbox: MailboxLimits }>('PATCH', `/v1/mailboxes/${seg(mailboxId)}/limits`, input),
    getMailboxQuota: (mailboxId: string) =>
      req<{ ok: true; quota: MailboxQuota }>('GET', `/v1/mailboxes/${seg(mailboxId)}/quota`),
    getEmailTrackingStats: (opts: { template_slug?: string } = {}) =>
      req<{ ok: true; stats: EmailTrackingStats[] }>(
        'GET',
        withQuery('/v1/email-tracking/stats', { template_slug: opts.template_slug }),
      ),
    clipUpsert: (input: ClipUpsertRequest) => req<ClipUpsertResponse>('POST', '/v1/clipper/upsert', input),

    listConnectorCatalog: () => req<{ ok: true; connectors: ConnectorTemplate[] }>('GET', '/v1/connectors/catalog'),

    listTeams: () => req<{ ok: true; teams: Team[] }>('GET', '/v1/admin/teams'),
    upsertTeam: (input: TeamUpsert) => req<{ ok: true; team: Team }>('POST', '/v1/admin/teams', input),
    deleteTeam: (slug: string) => req<DeletedResponse>('DELETE', `/v1/admin/teams/${seg(slug)}`),

    listTerritories: (opts: { object_slug?: TerritoryObjectSlug } = {}) =>
      req<{ ok: true; rules: TerritoryRule[] }>(
        'GET',
        withQuery('/v1/admin/territories', { object_slug: opts.object_slug }),
      ),
    upsertTerritory: (input: TerritoryUpsert) =>
      req<{ ok: true; rule: TerritoryRule }>('POST', '/v1/admin/territories', input),
    deleteTerritory: (slug: string) => req<DeletedResponse>('DELETE', `/v1/admin/territories/${seg(slug)}`),
    evaluateTerritories: (input: EvaluateTerritoriesRequest) =>
      req<{ ok: true; evaluation: TerritoryEvaluation }>('POST', '/v1/admin/territories/evaluate', input),

    listSsoProviders: () => req<{ ok: true; providers: SsoProvider[] }>('GET', '/v1/admin/sso'),
    upsertSsoProvider: (input: SsoProviderUpsert) =>
      req<{ ok: true; provider: SsoProvider }>('POST', '/v1/admin/sso', input),
    deleteSsoProvider: (slug: string) => req<DeletedResponse>('DELETE', `/v1/admin/sso/${seg(slug)}`),

    listScimTokens: () => req<{ ok: true; tokens: ScimToken[] }>('GET', '/v1/admin/scim/tokens'),
    /** `raw_token` is returned only this once. */
    createScimToken: (input: ScimTokenCreate) =>
      req<{ ok: true; token: ScimToken; raw_token: string }>('POST', '/v1/admin/scim/tokens', input),
    revokeScimToken: (tokenId: string) =>
      req<{ ok: true; revoked: boolean }>('DELETE', `/v1/admin/scim/tokens/${seg(tokenId)}`),
    listScimUsers: () => req<ScimUserListResponse>('GET', '/v1/scim/v2/Users'),
  };
}
