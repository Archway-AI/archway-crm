import { z } from 'zod';
import { safeEmailHeaderTokenSchema } from './enterprise.js';
import { isValidIsoCurrency } from './money.js';
import { upsertPlaybookRuleSchema } from './rbac.js';
import { viewColumnsConfigSchema } from './v24.js';

export const CRM_CONFIG_SCHEMA = 'archway.crm.config.v1' as const;
export const CRM_EVENT_SCHEMA = 'archway.event.v1' as const;

export const slugSchema = z.string().regex(/^[a-z][a-z0-9_]{1,62}$/);
export const fieldSlugSchema = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/);
export const orgIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const currencySchema = z
  .string()
  .regex(/^[A-Z]{3}$/)
  .refine((code) => isValidIsoCurrency(code), 'Invalid ISO-4217 currency code');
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
  description: z.string().max(500).nullable().optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  display_order: z.number().int().min(0).max(10000).optional(),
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

export const billingFrequencySchema = z.enum(['one_time', 'monthly', 'annual']);

export const quoteLineItemInputSchema = z.object({
  name: z.string().min(1).max(256),
  sku: z.string().max(128).optional(),
  quantity: z.number().int().min(1),
  unit_price_cents: z.number().int().min(0),
  discount_bps: z.number().int().min(0).max(10000).default(0),
  billing_interval: billingFrequencySchema.optional(),
  billing_frequency: billingFrequencySchema.optional(),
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
  sync_to_deal: z.boolean().default(false),
}).strict();

export const mergeRecordsRequestSchema = z.object({
  winner_id: z.string().uuid(),
  loser_id: z.string().uuid(),
  reason: z.string().max(300).optional(),
  winning_fields: z.record(z.unknown()).optional(),
  warrant_token: z.string().min(8).max(4096).optional(),
}).strict();

export const createSavedViewSchema = z.object({
  slug: slugSchema,
  name: z.string().min(1).max(160),
  object_slug: slugSchema,
  view_type: z.enum(['table', 'kanban', 'calendar']).default('table'),
  filter_ast: z.record(z.unknown()).nullable().optional(),
  sort: z
    .object({
      field: z.string().min(1).max(64).optional(),
      direction: z.enum(['asc', 'desc']).optional(),
      columns: z.array(z.string().min(1).max(64)).max(30).optional(),
      query: z.string().max(400).optional(),
    })
    .nullable()
    .optional(),
  columns_config: viewColumnsConfigSchema.nullable().optional(),
  visibility: z.enum(['private', 'team', 'workspace']).default('workspace'),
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
  add_only: z.boolean().optional(),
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
  consent_state: z.enum(['unknown', 'granted', 'withdrawn']).default('unknown'),
  traits: z.record(z.unknown()).default({}),
}).strict();

export const cdpCohortSyncRequestSchema = z.object({
  cohort_slug: slugSchema,
  cohort_name: z.string().min(1).max(128),
  list_slug: slugSchema.optional(),
  members: z.array(cdpCohortMemberSchema).min(1).max(500),
}).strict();

export type CdpCohortSyncRequest = z.infer<typeof cdpCohortSyncRequestSchema>;

// =========================================================================
// PHASE 2: LANE 1 MAILBOXES, SIGNED PORTALS, BOOKINGS & ESTATE MESH SCHEMAS
// =========================================================================

export const createMailboxRequestSchema = z.object({
  email_address: z.string().email(),
  provider: z.enum(['gmail', 'm365', 'imap_smtp', 'bcc']),
  connect_binding_ref: z
    .string()
    .regex(/^(connect|env|vault|custody|secret):[A-Za-z][A-Za-z0-9._/-]{1,160}$/)
    .optional(),
  privacy_tier: z.enum(['metadata_only', 'subject_and_metadata', 'full_content']).default('metadata_only'),
  daily_send_cap: z.number().int().min(1).max(500).default(100),
}).strict();

export const syncMailboxRequestSchema = z.object({
  messages: z
    .array(
      z.object({
        external_message_id: z.string().min(1).max(256),
        thread_id: z.string().max(320).optional(),
        rfc_message_id: safeEmailHeaderTokenSchema.optional(),
        in_reply_to: safeEmailHeaderTokenSchema.optional(),
        direction: z.enum(['inbound', 'outbound']),
        from_email: z.string().min(3).max(255),
        to_emails: z.array(z.string().min(3).max(255)).min(1),
        subject: z.string().max(500).default(''),
        body_text: z.string().max(20000).optional(),
        occurred_at: z.string().datetime().optional(),
      }).strict(),
    )
    .max(200)
    .optional(),
  next_cursor: z.record(z.unknown()).optional(),
}).strict();

export const sendMailboxEmailRequestSchema = z.object({
  to_email: z.string().email(),
  subject: z.string().min(1).max(250),
  text: z.string().min(1).max(16000),
  deal_id: z.string().uuid().optional(),
  thread_id: safeEmailHeaderTokenSchema.optional(),
  in_reply_to_message_id: safeEmailHeaderTokenSchema.optional(),
  references: z.array(safeEmailHeaderTokenSchema).max(20).optional(),
  idempotency_key: z.string().min(4).max(128).optional(),
}).strict();

export const inboundBccWebhookSchema = z.object({
  bcc_address: z.string().email(),
  external_message_id: z.string().min(1).max(256),
  thread_id: safeEmailHeaderTokenSchema.optional(),
  rfc_message_id: safeEmailHeaderTokenSchema.optional(),
  in_reply_to: safeEmailHeaderTokenSchema.optional(),
  from_email: z.string().min(3).max(255),
  to_emails: z.array(z.string().min(3).max(255)).min(1),
  subject: z.string().max(500).default(''),
  body_text: z.string().max(20000).optional(),
  occurred_at: z.string().datetime().optional(),
}).strict();

export const inboundReplyWebhookSchema = z.object({
  reply_address: z.string().email(),
  external_message_id: z.string().min(1).max(256),
  thread_id: safeEmailHeaderTokenSchema.optional(),
  rfc_message_id: safeEmailHeaderTokenSchema.optional(),
  in_reply_to: safeEmailHeaderTokenSchema.optional(),
  from_email: z.string().min(3).max(255),
  to_emails: z.array(z.string().min(3).max(255)).min(1),
  subject: z.string().max(500).default(''),
  body_text: z.string().max(20000).optional(),
  occurred_at: z.string().datetime().optional(),
}).strict();

export const createPortalTokenRequestSchema = z.object({
  kind: z.enum(['quote_room', 'lead_form', 'booking_link']),
  slug: slugSchema.optional(),
  target_object_slug: slugSchema.optional(),
  target_record_id: z.string().uuid().optional(),
  expires_in_hours: z.number().int().min(1).max(24 * 365).default(24 * 14),
  config: z.record(z.unknown()).default({}),
}).strict();

export const acceptPublicQuoteSchema = z.object({
  signer_name: z.string().min(1).max(160),
  signer_email: z.string().email(),
  signer_title: z.string().max(160).optional(),
  po_number: z.string().max(128).optional(),
  mark_deal_won: z.boolean().default(true),
}).strict();

export const publicLeadFormSubmitSchema = z.object({
  email: z.string().email(),
  first_name: z.string().min(1).max(128),
  last_name: z.string().max(128).optional(),
  company_name: z.string().max(256).optional(),
  title: z.string().max(160).optional(),
  phone: z.string().max(40).optional(),
  domain: z.string().max(255).optional(),
  industry: z.string().max(128).optional(),
  estimated_annual_cents: z.number().int().min(0).optional(),
  notes: z.string().max(2000).optional(),
  heard_about_us: z.string().trim().max(240).optional(),
  utm_source: z.string().max(128).optional(),
  utm_medium: z.string().max(128).optional(),
  utm_campaign: z.string().max(128).optional(),
  utm_content: z.string().max(128).optional(),
  utm_term: z.string().max(128).optional(),
  referrer_url: z.string().max(1000).optional(),
  page_url: z.string().max(1000).optional(),
  website_hp: z.string().max(256).optional(),
}).strict();

export const publicBookingSubmitSchema = z.object({
  guest_name: z.string().min(1).max(160),
  guest_email: z.string().email(),
  company_name: z.string().max(256).optional(),
  slot_start_at: z.string().datetime(),
  duration_minutes: z.number().int().min(15).max(120).optional(),
  timezone: z.string().min(2).max(64).default('UTC'),
  notes: z.string().max(1000).optional(),
}).strict();

export const publicTrackerEventSchema = z.object({
  event: z.string().trim().min(1).max(80).default('page_view'),
  path: z.string().trim().max(500).optional(),
  page_url: z.string().trim().max(1000).optional(),
  title: z.string().trim().max(240).optional(),
  referrer_url: z.string().trim().max(1000).optional(),
  visitor_id: z.string().trim().max(128).optional(),
  email: z.string().trim().email().max(254).optional(),
  first_name: z.string().trim().max(128).optional(),
  last_name: z.string().trim().max(128).optional(),
  company_name: z.string().trim().max(160).optional(),
  domain: z.string().trim().max(253).optional(),
  job_title: z.string().trim().max(128).optional(),
  utm_source: z.string().trim().max(128).optional(),
  utm_medium: z.string().trim().max(128).optional(),
  utm_campaign: z.string().trim().max(128).optional(),
  properties: z.record(z.unknown()).optional(),
}).strict();

export type PublicTrackerEvent = z.infer<typeof publicTrackerEventSchema>;

export const publicTrackerIngestSchema = z.union([
  z.object({ events: z.array(publicTrackerEventSchema).min(1).max(20) }).strict(),
  publicTrackerEventSchema,
]);

export const publicQuoteDocumentSubmitSchema = z.object({
  title: z.string().trim().min(1).max(180),
  doc_kind: z.enum(['w9', 'msa', 'soc2', 'proposal_pdf', 'order_form', 'other']).default('other'),
  url: z
    .string()
    .trim()
    .url()
    .max(1000)
    .refine((v) => v.startsWith('https://'), 'Document or asset link must start with https://'),
  submitted_by_name: z.string().trim().min(1).max(160),
  submitted_by_email: z.string().trim().email().max(254).optional(),
}).strict();

export const portalBrandingSchema = z.object({
  brand_name: z.string().trim().min(1).max(100).default('Archway CRM'),
  logo_url: z
    .string()
    .trim()
    .max(600)
    .refine((v) => v === '' || /^https:\/\//i.test(v), 'Logo URL must start with https://')
    .optional()
    .default(''),
  accent_color: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{6}$/, 'Accent color must be a 6-digit hex code like #0f766e')
    .default('#0f766e'),
  support_email: z
    .string()
    .trim()
    .max(254)
    .refine((v) => v === '' || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), 'Invalid support email')
    .optional()
    .default(''),
  footer_text: z.string().trim().max(180).optional().default(''),
}).strict();

export type PortalBranding = z.infer<typeof portalBrandingSchema>;

export const gtmScoringPolicySchema = z.object({
  tier1_min_score: z.number().int().min(50).max(99).default(78),
  tier2_min_score: z.number().int().min(20).max(95).default(58),
  work_email_bonus: z.number().int().min(0).max(40).default(14),
  senior_title_bonus: z.number().int().min(0).max(40).default(16),
  enterprise_budget_cents: z.number().int().min(0).max(100_000_000_00).default(5_000_000),
  enterprise_budget_bonus: z.number().int().min(0).max(40).default(18),
  target_industries: z
    .array(z.string().trim().min(1).max(64))
    .max(20)
    .default(['saas', 'software', 'ecommerce', 'agency', 'fintech']),
  target_industry_bonus: z.number().int().min(0).max(30).default(10),
  key_buyer_paths: z
    .array(z.string().trim().min(1).max(120))
    .max(12)
    .default(['/pricing', '/security', '/demo', '/docs', '/case-studies']),
  speed_to_lead_webhooks: z.boolean().default(true),
}).strict();

export type GtmScoringPolicy = z.infer<typeof gtmScoringPolicySchema>;

export const DEFAULT_GTM_SCORING_POLICY: GtmScoringPolicy = {
  tier1_min_score: 78,
  tier2_min_score: 58,
  work_email_bonus: 14,
  senior_title_bonus: 16,
  enterprise_budget_cents: 5_000_000,
  enterprise_budget_bonus: 18,
  target_industries: ['saas', 'software', 'ecommerce', 'agency', 'fintech'],
  target_industry_bonus: 10,
  key_buyer_paths: ['/pricing', '/security', '/demo', '/docs', '/case-studies'],
  speed_to_lead_webhooks: true,
};

export const pricingEstimatorPackageSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(300).default(''),
  unit_label: z.string().trim().min(1).max(40).default('unit'),
  unit_price_cents: z.number().int().min(0).max(100_000_000_00),
  billing_interval: z.enum(['monthly', 'annual', 'one_time']).default('monthly'),
  min_qty: z.number().int().min(0).max(10000).default(0),
  max_qty: z.number().int().min(1).max(10000).default(100),
  default_qty: z.number().int().min(0).max(10000).default(1),
  included_by_default: z.boolean().default(false),
}).strict();

export type PricingEstimatorPackage = z.infer<typeof pricingEstimatorPackageSchema>;

export const publicPricingEstimatorSubmitSchema = z.object({
  first_name: z.string().trim().min(1).max(128),
  last_name: z.string().trim().max(128).optional(),
  email: z.string().trim().email().max(254),
  company_name: z.string().trim().max(256).optional(),
  title: z.string().trim().max(160).optional(),
  domain: z.string().trim().max(255).optional(),
  industry: z.string().trim().max(128).optional(),
  notes: z.string().trim().max(2000).optional(),
  heard_about_us: z.string().trim().max(240).optional(),
  billing_cycle: z.enum(['monthly', 'annual']).default('annual'),
  selections: z
    .array(
      z.object({
        package_id: z.string().trim().min(1).max(64),
        quantity: z.number().int().min(1).max(10000),
      }).strict(),
    )
    .min(1)
    .max(20),
  utm_source: z.string().max(128).optional(),
  utm_medium: z.string().max(128).optional(),
  utm_campaign: z.string().max(128).optional(),
  referrer_url: z.string().max(1000).optional(),
  page_url: z.string().max(1000).optional(),
  website_hp: z.string().max(256).optional(),
}).strict();

export const createAbmRoomRequestSchema = z.object({
  company_id: z.string().uuid().optional(),
  deal_id: z.string().uuid().optional(),
  quote_id: z.string().uuid().optional(),
  headline: z.string().trim().max(180).optional(),
  welcome_note: z.string().trim().max(1500).optional(),
  package_preset: z.enum(['saas_growth', 'agency_retainer', 'custom_quote']).optional(),
  create_draft_quote: z.boolean().default(false),
  quote_title: z.string().trim().min(1).max(256).optional(),
  currency: currencySchema.optional(),
  line_items: z.array(quoteLineItemInputSchema).min(1).optional(),
  sync_to_deal: z.boolean().default(false),
  confirm_overwrite_deal_value: z.boolean().default(false),
  allow_closed_deal_revision: z.boolean().default(false),
  booking_url: z
    .string()
    .trim()
    .max(1000)
    .refine((v) => v === '' || /^https:\/\//i.test(v), 'Booking URL must start with https://')
    .optional(),
  expires_in_hours: z.number().int().min(1).max(8760).default(720),
}).strict();

export const gtmConfigBundleSchema = z.object({
  schema: z.literal('archway.gtm.bundle.v1').default('archway.gtm.bundle.v1'),
  exported_at: z.string().optional(),
  portal_branding: portalBrandingSchema.optional(),
  gtm_scoring_rules: gtmScoringPolicySchema.optional(),
  pipelines: z.array(pipelineConfigSchema).max(20).optional(),
  sequence_templates: z
    .array(
      z.object({
        slug: slugSchema,
        name: z.string().trim().min(1).max(160),
        description: z.string().max(500).optional(),
        status: z.enum(['active', 'paused', 'archived']).default('active'),
        steps_json: z
          .array(
            z.object({
              delay_days: z.number().int().min(0).max(365),
              subject: z.string().min(1).max(300),
              body_template: z.string().min(1).max(16000),
              ab_variant: z.string().max(16).optional(),
            }),
          )
          .min(1)
          .max(20),
      }),
    )
    .max(30)
    .optional(),
  playbook_rules: z.array(upsertPlaybookRuleSchema).max(40).optional(),
  knowledge_files: z
    .array(
      z.object({
        path: z.string().trim().min(3).max(240),
        title: z.string().trim().min(1).max(200),
        tldr: z.string().max(400).optional(),
        content_markdown: z.string().min(1).max(50000),
      }),
    )
    .max(50)
    .optional(),
}).strict();

export type GtmConfigBundle = z.infer<typeof gtmConfigBundleSchema>;

export const estateCommerceOrderSyncSchema = z.object({
  commerce_company_id: z.string().min(1).max(128),
  company_name: z.string().min(1).max(256),
  company_domain: z.string().max(255).optional(),
  order_id: z.string().min(1).max(128),
  order_number: z.string().max(64).optional(),
  total_cents: z.number().int().min(0),
  currency: currencySchema.default('USD'),
  buyer_email: z.string().email().optional(),
  occurred_at: z.string().datetime().optional(),
}).strict();

export const estateSubscriptionRenewalSchema = z.object({
  subscription_contract_id: z.string().min(1).max(128),
  company_domain: z.string().min(3).max(255),
  company_name: z.string().min(1).max(256),
  event_kind: z.enum(['renewal_upcoming', 'billing_attempt_failed', 'cancelled']),
  annual_value_cents: z.number().int().min(0),
  currency: currencySchema.default('USD'),
  renewal_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  pipeline_slug: slugSchema.optional(),
}).strict();

export const estateHelpdeskTicketSchema = z.object({
  ticket_id: z.string().min(1).max(128),
  helpdesk_contact_id: z.string().max(128).optional(),
  contact_email: z.string().email(),
  subject: z.string().min(1).max(300),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('high'),
  status: z.enum(['open', 'escalated', 'resolved']).default('escalated'),
}).strict();

export const cadenceStepSchema = z.object({
  delay_hours: z.number().int().min(0).max(24 * 60).default(0),
  subject: z.string().min(1).max(250),
  body_text: z.string().min(1).max(16000),
  requires_approval: z.boolean().default(false),
}).strict();

export const enrollCadenceRequestSchema = z.object({
  cadence_slug: slugSchema,
  mailbox_id: z.string().uuid(),
  person_id: z.string().uuid(),
  deal_id: z.string().uuid().optional(),
  steps: z.array(cadenceStepSchema).min(1).max(12),
}).strict();

/** Maximum HTTP request body size (bytes) for CSV bulk and migration routes. */
export const LARGE_CSV_BODY_LIMIT_BYTES = 5 * 1024 * 1024;
/** Maximum combined UTF-8 byte length across CSV string fields within a single JSON request (fits inside 5 MiB HTTP body). */
export const MAX_MIGRATION_CSV_BYTES = 4 * 1024 * 1024;

export const chunkedCsvIngestRequestSchema = z.object({
  object_slug: slugSchema,
  unique_field: fieldSlugSchema,
  csv_text: z.string().min(1).max(MAX_MIGRATION_CSV_BYTES),
  chunk_size: z.number().int().min(1).max(1000).default(250),
  chunk_index: z.number().int().min(0).optional(),
  manifest_id: z.string().uuid().optional(),
  file_sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  resume: z.boolean().optional(),
  mapping: z.record(z.string(), z.string()).optional(),
}).strict().superRefine((val, ctx) => {
  const bytes = new TextEncoder().encode(val.csv_text).byteLength;
  if (bytes > MAX_MIGRATION_CSV_BYTES) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['csv_text'],
      message: `csv_text exceeds ${MAX_MIGRATION_CSV_BYTES} UTF-8 bytes (${bytes} bytes)`,
    });
  }
});

export const transcriptIngestRequestSchema = z.object({
  object_slug: slugSchema,
  record_id: z.string().uuid(),
  title: z.string().min(1).max(240).default('Call / Meeting Notes'),
  transcript_text: z.string().min(1).max(60000),
  channel: z.enum(['call', 'meeting', 'chat', 'voice']).default('call'),
}).strict();

export const migrationNumberFormatSchema = z.enum(['auto', 'us', 'eu']);
export const migrationDateFormatSchema = z.enum(['auto', 'iso', 'mdy', 'dmy']);

export const migrationImportRequestSchema = z.object({
  source: z.enum(['salesforce', 'hubspot', 'folk', 'attio', 'apollo']),
  default_pipeline_slug: slugSchema.optional(),
  companies_csv: z.string().max(MAX_MIGRATION_CSV_BYTES).optional(),
  people_csv: z.string().max(MAX_MIGRATION_CSV_BYTES).optional(),
  deals_csv: z.string().max(MAX_MIGRATION_CSV_BYTES).optional(),
  dry_run: z.boolean().optional(),
  number_format: migrationNumberFormatSchema.optional(),
  date_format: migrationDateFormatSchema.optional(),
  confirm_ambiguous_matches: z.boolean().optional(),
  stage_map: z.record(z.string(), z.string()).optional(),
}).strict().superRefine((val, ctx) => {
  const encoder = new TextEncoder();
  const totalBytes =
    (val.companies_csv ? encoder.encode(val.companies_csv).byteLength : 0) +
    (val.people_csv ? encoder.encode(val.people_csv).byteLength : 0) +
    (val.deals_csv ? encoder.encode(val.deals_csv).byteLength : 0);
  if (totalBytes > MAX_MIGRATION_CSV_BYTES) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['companies_csv'],
      message: `Combined CSV payload exceeds ${MAX_MIGRATION_CSV_BYTES} UTF-8 bytes (${totalBytes} bytes; HTTP body limit is ${LARGE_CSV_BODY_LIMIT_BYTES} bytes)`,
    });
  }
});

export const pipelineWaterfallRequestSchema = z.object({
  start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  pipeline_slug: slugSchema.optional(),
}).strict();

export const updateQuotasRequestSchema = z.object({
  max_records: z.number().int().min(10).max(10_000_000).optional(),
  max_mailboxes: z.number().int().min(1).max(10_000).optional(),
  max_bulk_rows_per_job: z.number().int().min(10).max(500_000).optional(),
  api_rpm_limit: z.number().int().min(10).max(100_000).optional(),
}).strict();

// =========================================================================
// WAVE 6 (v0.3.0): REPLY-INTENT AGENT, HYBRID SEARCH & AGENT SIMULATION
// =========================================================================

export const classifyReplyRequestSchema = z.object({
  from_email: z.string().email(),
  subject: z.string().max(500).default(''),
  body_text: z.string().min(1).max(20000),
  deal_id: z.string().uuid().optional(),
  person_id: z.string().uuid().optional(),
  thread_id: z.string().max(256).optional(),
  external_message_id: z.string().max(256).optional(),
}).strict();

export const decideAgentProposalRequestSchema = z.object({
  decision: z.enum(['approve', 'decline']),
  compliance_resolution: z.enum(['confirm_withdrawal', 'clear_hold']).optional(),
  reason_code: z.string().max(64).optional(),
  note: z.string().max(2000).optional(),
  expected_recipient: z.string().min(1).max(320).optional(),
  edited_reply_subject: z.string().min(1).max(300).regex(/^[^\r\n]+$/).refine(value => !!value.trim()).optional(),
  edited_reply_text: z.string().max(16000).optional(),
  warrant_token: z.string().max(1024).optional(),
}).strict();

export const hybridSearchRequestSchema = z.object({
  query: z.string().min(1).max(500),
  object_slugs: z
    .array(z.enum(['deal', 'company', 'person', 'activity', 'quote', 'memory']))
    .min(1)
    .max(6)
    .optional(),
  limit: z.number().int().min(1).max(50).default(15),
}).strict();

export const simulateActionRequestSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('stage_move'),
    deal_id: z.string().uuid(),
    target_stage: slugSchema,
    patch: z.record(z.unknown()).optional(),
  }).strict(),
  z.object({
    kind: z.literal('quote_issue'),
    quote_id: z.string().uuid(),
    recipient_email: z.string().email().optional(),
  }).strict(),
  z.object({
    kind: z.literal('merge'),
    object_slug: slugSchema,
    winner_id: z.string().uuid(),
    loser_id: z.string().uuid(),
  }).strict(),
]);

export const externalAgentProposalKindSchema = z.enum([
  'reply_response',
  'quote_revision',
  'stage_move',
  'buying_committee_add',
  'opt_out_compliance',
  'portal_link_send',
]);

export type ExternalAgentProposalKind = z.infer<typeof externalAgentProposalKindSchema>;

export const agentProposalKindSchema = z.enum([
  'reply_response',
  'quote_revision',
  'stage_move',
  'buying_committee_add',
  'opt_out_compliance',
  'portal_link_send',
  'cadence_send',
]);

export type AgentProposalKind = z.infer<typeof agentProposalKindSchema>;

export const queueAgentProposalRequestSchema = z.object({
  kind: externalAgentProposalKindSchema,
  intent: z.string().min(1).max(80).default('agent_recommendation'),
  risk: z.enum(['low', 'standard', 'high']).default('standard'),
  confidence_bps: z.number().int().min(0).max(10000).default(8500),
  object_slug: slugSchema,
  record_id: z.string().uuid(),
  deal_id: z.string().uuid().optional(),
  person_id: z.string().uuid().optional(),
  headline: z.string().min(1).max(200),
  rationale: z.string().min(1).max(4000),
  draft_reply_subject: z.string().max(300).optional(),
  draft_reply_text: z.string().max(16000).optional(),
  payload: z.record(z.unknown()).default({}),
}).strict();

export type ClassifyReplyRequest = z.infer<typeof classifyReplyRequestSchema>;
export type DecideAgentProposalRequest = z.infer<typeof decideAgentProposalRequestSchema>;
export type QueueAgentProposalRequest = z.infer<typeof queueAgentProposalRequestSchema>;
export type HybridSearchRequest = z.infer<typeof hybridSearchRequestSchema>;
export type SimulateActionRequest = z.infer<typeof simulateActionRequestSchema>;

export * from './filter-types.js';
export * from './nl-filter.js';
export * from './money.js';
export * from './quote-pricing.js';
export * from './csv.js';
export * from './importers.js';
export * from './enterprise.js';
export * from './allowed-tools.js';
export * from './rbac.js';
export * from './deal-totals.js';
export * from './rbac-surfaces.js';
export * from './v23-rules-formulas.js';
export * from './v24.js';
export * from './v25-pipelines.js';
export * from './normalize.js';

export * from './estimate-presets.js';
export * from './wave12.js';
