import { z } from 'zod';

export const CRM_CONFIG_SCHEMA = 'archway.crm.config.v1' as const;
export const CRM_EVENT_SCHEMA = 'archway.event.v1' as const;

export const slugSchema = z.string().regex(/^[a-z][a-z0-9_]{1,62}$/);
export const fieldSlugSchema = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/);
export const orgIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const currencySchema = z.string().regex(/^[A-Z]{3}$/);
export const secretRefSchema = z.object({
  $secretRef: z.string().regex(/^(connect|env|vault|custody|secret):[A-Za-z][A-Za-z0-9._/-]{1,160}$/),
}).strict();

export const fieldTypeSchema = z.enum([
  'text',
  'select',
  'number',
  'money',
  'date',
  'timestamptz',
  'boolean',
  'uuid',
  'email',
  'phone',
  'url',
  'formula',
  'ai_magic',
]);

export const validationRuleSchema = z.object({
  id: slugSchema,
  field: fieldSlugSchema.optional().nullable(),
  expr: z.string().min(1).max(1000),
  message: z.string().min(1).max(300),
}).strict();

export const stageGateSchema = z.object({
  required_fields: z.array(z.string().min(1).max(128)).default([]),
  required_link_roles: z.array(slugSchema).default([]),
  rules: z.array(validationRuleSchema).default([]),
  requires_approval: z.boolean().default(false),
}).strict();

export const fieldDefinitionConfigSchema = z.object({
  slug: fieldSlugSchema,
  label: z.string().min(1).max(128),
  field_type: fieldTypeSchema,
  is_required: z.boolean().default(false),
  is_unique: z.boolean().default(false),
  is_indexed: z.boolean().default(false),
  pii_class: z.enum(['none', 'internal', 'pii', 'restricted']).default('none'),
  formula_expr: z.string().max(1000).optional(),
  options: z.array(z.string().min(1).max(128)).optional(),
}).strict();

export const objectDefinitionConfigSchema = z.object({
  slug: slugSchema,
  singular_name: z.string().min(1).max(128),
  plural_name: z.string().min(1).max(128),
  kind: z.enum(['standard', 'custom']).default('custom'),
  fields: z.array(fieldDefinitionConfigSchema).default([]),
  validation_rules: z.array(validationRuleSchema).default([]),
}).strict();

export const relationDefinitionConfigSchema = z.object({
  slug: slugSchema,
  source_object: slugSchema,
  target_object: slugSchema,
  cardinality: z.enum(['1:N', 'N:1', 'N:M']).default('N:M'),
  roles: z.array(slugSchema).default([]),
  inverse_slug: slugSchema.optional(),
}).strict();

export const pipelineStageConfigSchema = z.object({
  slug: slugSchema,
  name: z.string().min(1).max(128),
  position: z.number().int().min(0).max(1000),
  probability_bps: z.number().int().min(0).max(10000),
  stage_category: z.enum(['open', 'won', 'lost']).default('open'),
  rotting_days: z.number().int().min(1).max(365).optional(),
  stage_gate: stageGateSchema.optional(),
}).strict();

export const pipelineConfigSchema = z.object({
  slug: slugSchema,
  name: z.string().min(1).max(128),
  is_default: z.boolean().default(false),
  stages: z.array(pipelineStageConfigSchema).min(1),
}).strict();

export const teamConfigSchema = z.object({
  slug: slugSchema,
  name: z.string().min(1).max(128),
  territory_filter_ast: z.record(z.unknown()).optional(),
}).strict();

export const viewConfigSchema = z.object({
  slug: slugSchema,
  name: z.string().min(1).max(128),
  object_slug: slugSchema,
  view_type: z.enum(['table', 'kanban', 'calendar']).default('table'),
  filter_ast: z.record(z.unknown()).optional(),
  sort: z.object({ field: fieldSlugSchema, dir: z.enum(['asc', 'desc']) }).optional(),
  visibility: z.enum(['private', 'team', 'workspace']).default('workspace'),
}).strict();

export const listConfigSchema = z.object({
  slug: slugSchema,
  name: z.string().min(1).max(128),
  target_object: slugSchema,
}).strict();

export const mailTransportConfigSchema = z.object({
  provider: z.enum(['resend', 'ses']),
  from_email: z.string().email(),
  reply_to_domain: z.string().min(3).max(255).optional(),
  credential_ref: secretRefSchema,
  allow_cold_outbound: z.literal(false).default(false),
}).strict();

export const crmConfigPackSchema = z.object({
  schema: z.literal(CRM_CONFIG_SCHEMA),
  schema_version: z.literal('1'),
  pack_slug: slugSchema.optional(),
  resources: z.object({
    objects: z.array(objectDefinitionConfigSchema).default([]),
    relations: z.array(relationDefinitionConfigSchema).default([]),
    pipelines: z.array(pipelineConfigSchema).default([]),
    views: z.array(viewConfigSchema).default([]),
    lists: z.array(listConfigSchema).default([]),
    teams: z.array(teamConfigSchema).default([]),
    mail_transports: z.array(mailTransportConfigSchema).default([]),
  }).strict(),
  content_sha256: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
}).strict();

export type CrmConfigPack = z.infer<typeof crmConfigPackSchema>;
export type ObjectDefinitionConfig = z.infer<typeof objectDefinitionConfigSchema>;
export type FieldDefinitionConfig = z.infer<typeof fieldDefinitionConfigSchema>;
export type PipelineConfig = z.infer<typeof pipelineConfigSchema>;
export type StageGateConfig = z.infer<typeof stageGateSchema>;

export const visibilityScopeSchema = z.enum(['org', 'team', 'owner_only']);

export const compositeOpSchema = z.object({
  refId: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,62}$/),
  op: z.enum(['create', 'upsert', 'update', 'link']),
  object: slugSchema.optional(),
  uniqueField: fieldSlugSchema.optional(),
  recordId: z.string().optional(),
  data: z.record(z.unknown()),
}).strict();

export const compositeRequestSchema = z.object({
  rollbackOnFail: z.boolean().default(true),
  operations: z.array(compositeOpSchema).min(1).max(25),
}).strict();

export type CompositeRequest = z.infer<typeof compositeRequestSchema>;
export type CompositeOp = z.infer<typeof compositeOpSchema>;

export const batchUpsertRequestSchema = z.object({
  uniqueField: fieldSlugSchema,
  records: z.array(z.record(z.unknown())).min(1).max(100),
}).strict();

export const quoteLineItemInputSchema = z.object({
  name: z.string().min(1).max(256),
  sku: z.string().max(128).optional(),
  quantity: z.number().int().min(1),
  unit_price_cents: z.number().int().min(0),
  discount_bps: z.number().int().min(0).max(10000).default(0),
  billing_interval: z.enum(['one_time', 'monthly', 'annual']).default('one_time'),
  commerce_variant_id: z.string().max(128).optional(),
  selling_plan_id: z.string().max(128).optional(),
}).strict();

export const createQuoteRequestSchema = z.object({
  title: z.string().min(1).max(256),
  currency: currencySchema.default('USD'),
  price_list_ref: z.string().max(128).optional(),
  expires_at: z.string().datetime().optional(),
  recipient_email: z.string().email().optional(),
  line_items: z.array(quoteLineItemInputSchema).min(1),
  sync_to_deal: z.boolean().default(true),
}).strict();

export const mergeRecordsRequestSchema = z.object({
  winner_id: z.string().uuid(),
  loser_id: z.string().uuid(),
  reason: z.string().max(300).optional(),
}).strict();

export const createLinkRequestSchema = z.object({
  relation_slug: slugSchema,
  source_object_slug: slugSchema,
  source_record_id: z.string().uuid(),
  target_object_slug: slugSchema,
  target_record_id: z.string().uuid(),
  role: slugSchema.optional(),
  metadata: z.record(z.unknown()).default({}),
}).strict();

export const createBulkJobRequestSchema = z.object({
  kind: z.enum(['ingest', 'export']),
  object_slug: slugSchema,
  unique_field: fieldSlugSchema.optional(),
  rows: z.array(z.record(z.unknown())).max(10000).optional(),
}).strict();

export const createActivityRequestSchema = z.object({
  object_slug: slugSchema,
  record_id: z.string().uuid(),
  kind: z.enum([
    'email',
    'meeting',
    'call',
    'note',
    'task_done',
    'stage_change',
    'quote_sent',
    'deal_won',
    'commerce_order',
    'helpdesk_ticket',
    'ledger_receipt',
  ]),
  summary: z.string().min(1).max(300),
  body_text: z.string().max(16000).optional(),
  visibility_level: z
    .enum(['metadata_only', 'subject_only', 'full_content', 'workspace', 'private'])
    .default('workspace'),
  occurred_at: z.string().datetime().optional(),
}).strict();

export const createTaskRequestSchema = z.object({
  object_slug: slugSchema.optional(),
  record_id: z.string().uuid().optional(),
  title: z.string().min(1).max(300),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
  assignee_id: z.string().min(1).max(128).optional(),
  due_at: z.string().datetime().optional(),
}).strict();

export const updateTaskRequestSchema = z.object({
  status: z.enum(['open', 'completed', 'cancelled']).optional(),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).optional(),
  title: z.string().min(1).max(300).optional(),
  assignee_id: z.string().min(1).max(128).optional(),
  due_at: z.string().datetime().nullable().optional(),
}).strict();

export const nlFilterRequestSchema = z.object({
  object_slug: slugSchema,
  query: z.string().max(500),
}).strict();

export const csvBulkRequestSchema = z.object({
  object_slug: slugSchema,
  unique_field: fieldSlugSchema,
  csv_text: z.string().min(1).max(2_000_000),
  dry_run: z.boolean().default(true),
  column_map: z.record(z.string()).optional(),
}).strict();

export const listEntryRequestSchema = z.object({
  record_id: z.string().uuid(),
  entry_values: z.record(z.unknown()).default({}),
}).strict();

export const inboundLeadRouteRequestSchema = z.object({
  email: z.string().email(),
  first_name: z.string().max(128).optional(),
  last_name: z.string().max(128).optional(),
  title: z.string().max(128).optional(),
  company_name: z.string().max(256).optional(),
  domain: z.string().max(255).optional(),
  industry: z.string().max(128).optional(),
  arr_cents: z.number().int().min(0).optional(),
  source: z.string().max(128).default('inbound_form'),
  create_deal: z.boolean().default(false),
  deal_title: z.string().max(256).optional(),
  deal_amount_cents: z.number().int().min(0).optional(),
  pipeline_slug: slugSchema.optional(),
  round_robin_pool: z.array(z.string().min(1).max(128)).max(50).optional(),
}).strict();

export type InboundLeadRouteRequest = z.infer<typeof inboundLeadRouteRequestSchema>;

export const cdpCohortMemberSchema = z.object({
  action: z.enum(['upsert', 'remove']).default('upsert'),
  email: z.string().email(),
  first_name: z.string().max(128).optional(),
  last_name: z.string().max(128).optional(),
  title: z.string().max(128).optional(),
  cdp_profile_id: z.string().max(128).optional(),
  company_domain: z.string().max(255).optional(),
  company_name: z.string().max(256).optional(),
  cdp_account_id: z.string().max(128).optional(),
  consent_state: z.enum(['unknown', 'granted', 'withdrawn']).default('granted'),
  traits: z.record(z.unknown()).default({}),
}).strict();

export const cdpCohortSyncRequestSchema = z.object({
  cohort_slug: slugSchema,
  cohort_name: z.string().min(1).max(128),
  list_slug: slugSchema.optional(),
  members: z.array(cdpCohortMemberSchema).min(1).max(500),
}).strict();

export type CdpCohortSyncRequest = z.infer<typeof cdpCohortSyncRequestSchema>;

export * from './filter-types.js';
export * from './nl-filter.js';
export * from './csv.js';
