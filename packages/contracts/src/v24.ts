import { z } from 'zod';

const slugRegex = /^[a-z][a-z0-9_-]{1,62}$/;
const objectSlugRegex = /^[a-z][a-z0-9_]{1,62}$/;
const fieldSlugRegex = /^[a-z][a-z0-9_]{0,62}$/;
const secretRefRegex = /^(connect|env|vault|custody|secret):[A-Za-z][A-Za-z0-9._/-]{1,160}$/;

export const askProposedActionKindV24Schema = z.enum([
  'create_task',
  'log_note',
  'stage_move',
  'pause_cadence',
  'queue_autopilot_proposal',
  'assign_thread',
  'create_record',
  'update_record',
  'enrich_record',
  'propose_schema_field',
  'start_field_backfill',
]);

export const askArtifactTableSchema = z.object({
  id: z.string().min(1).max(80),
  kind: z.literal('table'),
  title: z.string().min(1).max(200),
  object_slug: z.string().min(1).max(64).optional(),
  columns: z.array(z.object({
    key: z.string().min(1).max(80),
    label: z.string().min(1).max(120),
    format: z.enum(['text', 'currency_cents', 'number', 'date', 'badge', 'link']).default('text'),
  })).min(1).max(16),
  rows: z.array(z.record(z.unknown())).max(100),
}).strict();

export const askArtifactChartSchema = z.object({
  id: z.string().min(1).max(80),
  kind: z.literal('chart'),
  chart_type: z.enum(['bar', 'line', 'area', 'funnel', 'stacked_bar']),
  title: z.string().min(1).max(200),
  subtitle: z.string().max(240).optional(),
  unit: z.enum(['count', 'currency_cents', 'percent']).default('count'),
  series: z.array(z.object({
    label: z.string().min(1).max(120),
    value: z.number(),
    secondary_value: z.number().optional(),
    href: z.string().max(300).optional(),
  })).max(60),
}).strict();

export const askSchemaProposalSchema = z.object({
  id: z.string().min(1).max(80),
  object_slug: z.string().regex(objectSlugRegex),
  field_slug: z.string().regex(fieldSlugRegex),
  label: z.string().min(1).max(128),
  field_type: z.enum(['text', 'select', 'number', 'money', 'date', 'boolean', 'url', 'email', 'ai_magic']),
  options: z.array(z.string().min(1).max(120)).max(40).optional(),
  backfill_prompt: z.string().min(1).max(1000).optional(),
  rationale: z.string().min(1).max(500),
}).strict();

export const askToolTraceSchema = z.object({
  id: z.string().min(1).max(80),
  tool: z.string().min(1).max(80),
  args_summary: z.string().max(300),
  result_summary: z.string().max(400),
  duration_ms: z.number().int().min(0),
}).strict();

export const askRequestV24Schema = z.object({
  question: z.string().min(1).max(4000),
  thread_id: z.string().uuid().optional().nullable(),
  route_context: z.string().max(200).optional(),
  record_object_slug: z.string().regex(objectSlugRegex).optional(),
  record_id: z.string().uuid().optional(),
  enable_tools: z.boolean().default(true),
  stream: z.boolean().default(false),
}).strict();

export const createFieldBackfillJobSchema = z.object({
  object_slug: z.string().regex(objectSlugRegex),
  field_slug: z.string().regex(fieldSlugRegex),
  prompt: z.string().min(3).max(2000),
  filter_ast: z.record(z.unknown()).optional().nullable(),
  mode: z.enum(['propose', 'apply']).default('propose'),
  max_records: z.number().int().min(1).max(250).default(50),
}).strict();

export const applyFieldBackfillJobSchema = z.object({
  record_ids: z.array(z.string().uuid()).max(250).optional(),
  min_confidence: z.number().min(0).max(1).default(0.5),
}).strict();

export const semanticSourceKindSchema = z.enum([
  'company',
  'person',
  'deal',
  'activity',
  'transcript',
  'email',
  'note',
  'memory',
  'document',
  'deal_room_comment',
  'workspace_file',
]);

export const reindexEmbeddingsRequestSchema = z.object({
  source_kinds: z.array(semanticSourceKindSchema).max(12).optional(),
  limit: z.number().int().min(1).max(500).default(150),
}).strict();

export const slackConnectionUpsertSchema = z.object({
  workspace_name: z.string().min(1).max(120).default('Workspace Slack'),
  team_id: z.string().max(64).optional().nullable(),
  bot_credential_ref: z.string().regex(secretRefRegex).optional().nullable(),
  signing_secret_ref: z.string().regex(secretRefRegex).optional().nullable(),
  webhook_url_ref: z.string().regex(secretRefRegex).optional().nullable(),
  default_channel_id: z.string().max(64).optional().nullable(),
  meeting_prep_channel_id: z.string().max(64).optional().nullable(),
  approvals_channel_id: z.string().max(64).optional().nullable(),
  deal_alerts_channel_id: z.string().max(64).optional().nullable(),
  lead_minutes_before_meeting: z.number().int().min(5).max(240).default(30),
  enabled: z.boolean().default(true),
}).strict();

export const slackNotifyRequestSchema = z.object({
  event_kind: z.enum(['meeting_prep', 'approval_card', 'deal_alert', 'digest', 'test']).default('deal_alert'),
  channel_id: z.string().min(1).max(64).optional(),
  headline: z.string().min(1).max(200),
  body_markdown: z.string().min(1).max(4000),
  related_object_slug: z.string().regex(objectSlugRegex).optional(),
  related_record_id: z.string().uuid().optional(),
  proposal_id: z.string().uuid().optional(),
  dedupe_key: z.string().max(160).optional(),
}).strict();

export const enrichmentProviderSlugSchema = z.enum([
  'apollo',
  'pdl',
  'clearbit',
  'webhook',
  'live_domain',
  'deterministic',
]);

export const enrichmentProviderConfigSchema = z.object({
  enabled: z.boolean().default(false),
  credential_ref: z.string().regex(secretRefRegex).optional().nullable(),
  endpoint_url: z.string().url().max(400).optional().nullable(),
  field_map: z.record(z.string().max(80)).optional(),
}).strict();

export const enrichmentPolicyUpsertSchema = z.object({
  auto_enrich_on_create: z.boolean().default(true),
  auto_enrich_on_capture: z.boolean().default(true),
  refresh_after_days: z.number().int().min(1).max(365).default(30),
  provider_order: z.array(enrichmentProviderSlugSchema).min(1).max(8).default(['live_domain', 'deterministic']),
  providers_config: z.record(enrichmentProviderSlugSchema, enrichmentProviderConfigSchema).default({}),
}).strict();

export const enrichBatchRequestSchema = z.object({
  record_ids: z.array(z.string().uuid()).min(1).max(50),
  apply_fields: z.boolean().default(true),
  overwrite: z.boolean().default(false),
}).strict();

export const apolloProspectSearchRequestSchema = z.object({
  q_keywords: z.string().min(1).max(200).optional(),
  person_titles: z.array(z.string().min(1).max(120)).max(25).optional(),
  person_locations: z.array(z.string().min(1).max(120)).max(25).optional(),
  person_seniorities: z.array(z.string().min(1).max(64)).max(15).optional(),
  q_organization_domains: z.array(z.string().min(1).max(200)).max(50).optional(),
  organization_locations: z.array(z.string().min(1).max(120)).max(25).optional(),
  organization_num_employees_ranges: z.array(z.string().min(1).max(40)).max(20).optional(),
  page: z.number().int().min(1).max(100).default(1),
  per_page: z.number().int().min(1).max(50).default(20),
  import_to_crm: z.boolean().default(false),
  selected_apollo_ids: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
}).strict();

export const apolloProspectEnrichRequestSchema = z
  .object({
    person_ids: z.array(z.string().uuid()).max(50).optional(),
    apollo_ids: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
    reveal_personal_emails: z.boolean().default(false),
    reveal_phone_number: z
      .boolean()
      .default(false)
      .describe(
        'Unsupported until an async Apollo HTTPS webhook receiver is configured; true fails closed with APOLLO_PHONE_REVEAL_UNSUPPORTED',
      ),
    confirm_credit_spend: z.boolean().default(false),
  })
  .strict()
  .superRefine((val, ctx) => {
    const total = (val.person_ids?.length ?? 0) + (val.apollo_ids?.length ?? 0);
    if (total === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide at least one person_id or apollo_id to enrich',
        path: ['person_ids'],
      });
    } else if (total > 50) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'At most 50 targets (person_ids + apollo_ids) may be enriched per request',
        path: ['person_ids'],
      });
    }
  });

export const relationshipTierSchema = z.enum(['very_strong', 'strong', 'warm', 'weak', 'cold']);

export const viewColumnItemSchema = z.object({
  key: z.string().min(1).max(120),
  label: z.string().min(1).max(120).optional(),
  visible: z.boolean().default(true),
  width: z.number().int().min(72).max(640).optional(),
  pinned: z.boolean().default(false),
  joined_object: z.enum(['company', 'person', 'deal']).optional(),
  joined_field: z.string().max(64).optional(),
}).strict();

export const viewColumnsConfigSchema = z.object({
  columns: z.array(viewColumnItemSchema).max(40),
}).strict();

export const recordLayoutSectionSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  column: z.enum(['left', 'center', 'right']).default('left'),
  visible: z.boolean().default(true),
  pinned: z.boolean().default(false),
  order: z.number().int().min(0).max(100),
}).strict();

export const recordLayoutUpsertSchema = z.object({
  sections: z.array(recordLayoutSectionSchema).min(1).max(30),
  compact_header: z.boolean().default(false),
  default_tab: z.enum(['timeline', 'quotes', 'deal_room', 'documents', 'tasks', 'history']).optional(),
}).strict();

export const reportDashboardUpsertSchema = z.object({
  slug: z.string().regex(slugRegex),
  name: z.string().min(1).max(120),
  description: z.string().max(400).optional().nullable(),
  digest_schedule: z.enum(['off', 'daily', 'weekly']).default('off'),
  digest_channel: z.enum(['slack', 'email', 'webhook']).default('slack'),
  digest_target: z.string().max(240).optional().nullable(),
  display_order: z.number().int().min(0).max(500).default(0),
}).strict();

export const reorderReportWidgetsSchema = z.object({
  dashboard_slug: z.string().regex(slugRegex).default('overview'),
  slugs: z.array(z.string().regex(/^[a-z][a-z0-9_]{1,62}$/)).max(60),
}).strict();

export const reportWidgetV24UpsertSchema = z.object({
  slug: z.string().regex(/^[a-z][a-z0-9_]{1,62}$/),
  title: z.string().min(1).max(120),
  dashboard_slug: z.string().regex(slugRegex).default('overview'),
  widget_type: z.enum(['kpi', 'bar', 'stacked_bar', 'line', 'area', 'funnel', 'table', 'pivot']),
  object_slug: z.string().regex(objectSlugRegex),
  metric: z.enum(['count', 'sum_amount_cents', 'avg_amount_cents', 'sum_arr_cents', 'win_rate']),
  group_by: z.string().max(80).optional().nullable(),
  time_bucket: z.enum(['day', 'week', 'month', 'quarter']).optional().nullable(),
  time_field: z.enum(['created_at', 'close_date', 'occurred_at', 'updated_at']).optional().nullable(),
  join_object: z.enum(['company', 'person']).optional().nullable(),
  join_field: z.enum(['industry', 'lifecycle_stage', 'currency', 'owner_id', 'domain_norm']).optional().nullable(),
  filter_json: z.record(z.unknown()).optional().nullable(),
  display_order: z.number().int().min(0).max(500).default(0),
}).strict();

export const analyticsQueryV24Schema = z.object({
  object_slug: z.string().regex(objectSlugRegex),
  metric: z.enum(['count', 'sum_amount_cents', 'avg_amount_cents', 'sum_arr_cents', 'win_rate']).default('count'),
  group_by: z.string().max(80).optional().nullable(),
  time_bucket: z.enum(['day', 'week', 'month', 'quarter']).optional().nullable(),
  time_field: z.enum(['created_at', 'close_date', 'occurred_at', 'updated_at']).optional().nullable(),
  join_object: z.enum(['company', 'person']).optional().nullable(),
  join_field: z.enum(['industry', 'lifecycle_stage', 'currency', 'owner_id', 'domain_norm']).optional().nullable(),
  filter: z.record(z.unknown()).optional().nullable(),
  limit: z.number().int().min(1).max(100).default(24),
}).strict();

export const mailboxLimitsUpdateSchema = z.object({
  daily_send_limit: z.number().int().min(1).max(5000).optional(),
  hourly_send_limit: z.number().int().min(1).max(1000).optional(),
  tracking_opens_enabled: z.boolean().optional(),
  tracking_clicks_enabled: z.boolean().optional(),
}).strict();

export const gtmOriginBucketSchema = z.enum([
  'linkedin_profile_viewer',
  'linkedin_post_engager',
  'linkedin_connection',
  'linkedin_dm',
  'linkedin_company_page',
  'website_intent',
  'newsletter_sub',
  'demo_or_early_access',
  'website_form',
  'pricing_estimator',
  'mcp_install',
  'cold_outbound',
  'gmail_thread',
  'referral',
  'other',
]);

export const gtmMotionLaneSchema = z.enum(['HIGH', 'MID', 'LOW']);

// Normalize acquisition feed labels at the HTTP boundary. Stored values and
// output contracts always use one canonical name per origin.
const captureOrigins = new Map<string, GtmOriginBucket>([
  ['li_page_follower', 'linkedin_company_page'],
  ['li_connection', 'linkedin_connection'],
  ['li_profile_viewer', 'linkedin_profile_viewer'],
  ['li_post_engager', 'linkedin_post_engager'],
  ['li_dm', 'linkedin_dm'],
  ['web_visitor', 'website_intent'],
]);

export const gtmCaptureRequestSchema = z.object({
  origin_bucket: z.preprocess(value =>
    typeof value === 'string' ? captureOrigins.get(value) ?? value : value, gtmOriginBucketSchema),
  event_type: z.string().min(1).max(80).default('signal_captured'),
  source_url: z.string().url().max(1000).optional(),
  person: z.object({
    first_name: z.string().max(120).optional(),
    last_name: z.string().max(120).optional(),
    full_name: z.string().max(240).optional(),
    email: z.string().email().max(240).optional(),
    title: z.string().max(200).optional(),
    linkedin_url: z.string().url().max(500).optional(),
    consent_state: z.enum(['granted', 'withdrawn', 'pending', 'unknown']).optional(),
  }).strict().optional(),
  company: z.object({
    name: z.string().min(1).max(200),
    domain: z.string().max(200).optional(),
    industry: z.string().max(120).optional(),
    linkedin_url: z.string().url().max(500).optional(),
  }).strict().optional(),
  estimated_budget_cents: z.number().int().min(0).max(1_000_000_000_000).optional(),
  heard_about_us: z.string().max(240).optional(),
  note: z.string().max(4000).optional(),
  submission_id: z.string().min(1).max(160).optional(),
  auto_enrich: z.boolean().default(true),
}).strict();

export const dealOutcomeReturnStrokeSchema = z.object({
  deal_outcome: z.enum(['won', 'lost']),
  reason_for_loss: z.string().max(2000).optional().nullable(),
  win_reason: z.string().max(2000).optional().nullable(),
  origin_bucket: gtmOriginBucketSchema.optional().nullable(),
  competitor: z.string().max(160).optional().nullable(),
  time_in_motion_days: z.number().int().min(0).max(3650).optional().nullable(),
  closed_at: z.string().max(64).optional(),
}).strict();

export const clipperUpsertRequestSchema = z.object({
  source_url: z.string().url().max(1000),
  source_kind: z.enum(['linkedin_person', 'linkedin_company', 'gmail_thread', 'webpage']).default('webpage'),
  origin_bucket: gtmOriginBucketSchema.optional(),
  person: z.object({
    first_name: z.string().max(120).optional(),
    last_name: z.string().max(120).optional(),
    full_name: z.string().max(240).optional(),
    email: z.string().email().max(240).optional(),
    title: z.string().max(200).optional(),
    linkedin_url: z.string().url().max(500).optional(),
  }).strict().optional(),
  company: z.object({
    name: z.string().min(1).max(200),
    domain: z.string().max(200).optional(),
    industry: z.string().max(120).optional(),
    linkedin_url: z.string().url().max(500).optional(),
  }).strict().optional(),
  note: z.string().max(4000).optional(),
  auto_enrich: z.boolean().default(true),
}).strict();

export const teamUpsertSchema = z.object({
  slug: z.string().regex(objectSlugRegex),
  name: z.string().min(1).max(120),
  description: z.string().max(400).optional().nullable(),
  parent_team_id: z.string().uuid().optional().nullable(),
  manager_actor_id: z.string().max(128).optional().nullable(),
  members: z.array(z.object({
    user_id: z.string().min(1).max(128),
    member_role: z.enum(['member', 'lead', 'manager']).default('member'),
  }).strict()).max(200).optional(),
}).strict();

export const territoryConditionSchema = z.object({
  industries: z.array(z.string().min(1).max(120)).max(30).optional(),
  domains_suffix: z.array(z.string().min(2).max(80)).max(30).optional(),
  currencies: z.array(z.string().regex(/^[A-Z]{3}$/)).max(10).optional(),
  min_amount_cents: z.number().int().min(0).optional(),
  max_amount_cents: z.number().int().min(0).optional(),
  min_arr_cents: z.number().int().min(0).optional(),
  regions: z.array(z.string().min(1).max(80)).max(30).optional(),
  lifecycle_stages: z.array(z.string().min(1).max(80)).max(20).optional(),
}).strict();

export const territoryRuleUpsertSchema = z.object({
  slug: z.string().regex(slugRegex),
  name: z.string().min(1).max(120),
  priority: z.number().int().min(1).max(10000).default(100),
  enabled: z.boolean().default(true),
  object_slug: z.enum(['company', 'person', 'deal']).default('company'),
  conditions: territoryConditionSchema.default({}),
  assign_team_id: z.string().uuid().optional().nullable(),
  assign_owner_id: z.string().max(128).optional().nullable(),
  round_robin_actors: z.array(z.string().min(1).max(128)).max(100).default([]),
}).strict();

export const ssoProviderUpsertSchema = z.object({
  slug: z.string().regex(slugRegex),
  protocol: z.enum(['saml', 'oidc']),
  display_name: z.string().min(1).max(120),
  issuer_url: z.string().url().max(400),
  sso_url: z.string().url().max(400),
  client_id: z.string().max(200).optional().nullable(),
  client_credential_ref: z.string().regex(secretRefRegex).optional().nullable(),
  certificate_fingerprint_sha256: z.string().regex(/^[a-fA-F0-9:]{32,128}$/).optional().nullable(),
  domains: z.array(z.string().min(3).max(120)).max(50).default([]),
  default_role: z.enum(['admin', 'manager', 'rep', 'read_only']).default('rep'),
  jit_provisioning: z.boolean().default(true),
  enabled: z.boolean().default(false),
}).strict();

export const scimTokenCreateSchema = z.object({
  label: z.string().min(1).max(120),
  scopes: z.array(z.enum(['users:read', 'users:write', 'groups:read', 'groups:write'])).min(1).default(['users:write', 'groups:write']),
}).strict();

export const scimUserUpsertSchema = z.object({
  schemas: z.array(z.string()).optional(),
  externalId: z.string().max(200).optional().nullable(),
  userName: z.string().min(1).max(240),
  displayName: z.string().max(200).optional(),
  name: z.object({
    givenName: z.string().max(120).optional(),
    familyName: z.string().max(120).optional(),
    formatted: z.string().max(240).optional(),
  }).optional(),
  emails: z.array(z.object({
    value: z.string().email().max(240),
    primary: z.boolean().optional(),
  })).optional(),
  active: z.boolean().default(true),
  roles: z.array(z.object({ value: z.string() })).optional(),
  groups: z.array(z.object({ value: z.string() })).optional(),
}).passthrough();

export type AskProposedActionKindV24 = z.infer<typeof askProposedActionKindV24Schema>;
export type AskArtifactTable = z.infer<typeof askArtifactTableSchema>;
export type AskArtifactChart = z.infer<typeof askArtifactChartSchema>;
export type AskSchemaProposal = z.infer<typeof askSchemaProposalSchema>;
export type AskToolTrace = z.infer<typeof askToolTraceSchema>;
export type AskRequestV24 = z.infer<typeof askRequestV24Schema>;
export type CreateFieldBackfillJobRequest = z.infer<typeof createFieldBackfillJobSchema>;
export type ApplyFieldBackfillJobRequest = z.infer<typeof applyFieldBackfillJobSchema>;
export type SemanticSourceKind = z.infer<typeof semanticSourceKindSchema>;
export type SlackConnectionUpsert = z.infer<typeof slackConnectionUpsertSchema>;
export type SlackNotifyRequest = z.infer<typeof slackNotifyRequestSchema>;
export type EnrichmentProviderSlug = z.infer<typeof enrichmentProviderSlugSchema>;
export type EnrichmentPolicyUpsert = z.infer<typeof enrichmentPolicyUpsertSchema>;
export type ApolloProspectSearchRequest = z.infer<typeof apolloProspectSearchRequestSchema>;
export type ApolloProspectEnrichRequest = z.infer<typeof apolloProspectEnrichRequestSchema>;
export type RelationshipTier = z.infer<typeof relationshipTierSchema>;
export type ViewColumnsConfig = z.infer<typeof viewColumnsConfigSchema>;
export type RecordLayoutUpsert = z.infer<typeof recordLayoutUpsertSchema>;
export type ReportDashboardUpsert = z.infer<typeof reportDashboardUpsertSchema>;
export type ReorderReportWidgetsInput = z.input<typeof reorderReportWidgetsSchema>;
export type ReportWidgetV24Upsert = z.infer<typeof reportWidgetV24UpsertSchema>;
export type AnalyticsQueryV24 = z.infer<typeof analyticsQueryV24Schema>;
export type MailboxLimitsUpdate = z.infer<typeof mailboxLimitsUpdateSchema>;
export type GtmOriginBucket = z.infer<typeof gtmOriginBucketSchema>;
export type GtmMotionLane = z.infer<typeof gtmMotionLaneSchema>;
export type GtmCaptureRequest = z.infer<typeof gtmCaptureRequestSchema>;
export type DealOutcomeReturnStroke = z.infer<typeof dealOutcomeReturnStrokeSchema>;
export type ClipperUpsertRequest = z.infer<typeof clipperUpsertRequestSchema>;
export type TeamUpsert = z.infer<typeof teamUpsertSchema>;
export type TerritoryRuleUpsert = z.infer<typeof territoryRuleUpsertSchema>;
export type SsoProviderUpsert = z.infer<typeof ssoProviderUpsertSchema>;
export type ScimTokenCreate = z.infer<typeof scimTokenCreateSchema>;
export type ScimUserUpsert = z.infer<typeof scimUserUpsertSchema>;
