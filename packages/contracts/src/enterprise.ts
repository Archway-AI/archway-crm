import { z } from 'zod';
import { allowedToolsSchema } from './allowed-tools.js';

const slugRe = /^[a-z][a-z0-9_]{1,62}$/;
const agentSlugRe = /^[a-z][a-z0-9_-]{1,62}$/;
const currencyRe = /^[A-Z]{3}$/;

export const createWebhookSubscriptionSchema = z.object({
  name: z.string().min(1).max(160),
  target_url: z.string().url().refine((u) => /^https?:\/\//i.test(u), 'Must be http or https URL'),
  event_types: z.array(z.string().min(1).max(128)).min(1).max(50).default(['*']),
  max_retries: z.number().int().min(0).max(10).default(5),
}).strict();

export const updateWebhookSubscriptionSchema = z.object({
  name: z.string().min(1).max(160).optional(),
  event_types: z.array(z.string().min(1).max(128)).min(1).max(50).optional(),
  status: z.enum(['active', 'paused', 'disabled']).optional(),
}).strict();

export const createAgentPrincipalSchema = z.object({
  slug: z.string().regex(agentSlugRe),
  display_name: z.string().min(1).max(160),
  role: z.enum(['read_only', 'rep', 'admin']).default('rep'),
  agent_profile: z.enum(['general', 'enrichment', 'sdr', 'deal_desk', 'analyst']).default('general'),
  autonomy_rung: z.enum(['shadow_mode', 'human_approved', 'bounded_autonomous']).default('human_approved'),
  allowed_tools: allowedToolsSchema,
  max_mutations_per_hour: z.number().int().min(0).max(100_000).default(120),
  max_auto_deal_cents: z.number().int().min(0).default(0),
}).strict();

export const updateAgentPrincipalSchema = z.object({
  display_name: z.string().min(1).max(160).optional(),
  autonomy_rung: z.enum(['shadow_mode', 'human_approved', 'bounded_autonomous']).optional(),
  allowed_tools: allowedToolsSchema.optional(),
  max_mutations_per_hour: z.number().int().min(0).max(100_000).optional(),
  max_auto_deal_cents: z.number().int().min(0).optional(),
  status: z.enum(['active', 'paused', 'killed']).optional(),
  killed_reason: z.string().max(300).optional(),
}).strict();

export const upsertRepQuotaSchema = z.object({
  fiscal_quarter: z.string().regex(/^\d{4}-Q[1-4]$/),
  owner_id: z.string().min(1).max(128),
  team_id: z.string().uuid().optional(),
  quota_cents: z.number().int().min(0),
  currency: z.string().regex(currencyRe).default('USD'),
  manager_commit_override_cents: z.number().int().min(0).nullable().optional(),
  override_note: z.string().max(500).optional(),
}).strict();

export const createAttributionTouchSchema = z.object({
  deal_id: z.string().uuid(),
  person_id: z.string().uuid().optional(),
  channel: z.string().min(1).max(64),
  campaign_slug: z.string().max(128).optional(),
  utm_source: z.string().max(128).optional(),
  utm_medium: z.string().max(128).optional(),
  utm_campaign: z.string().max(128).optional(),
  weight_bps: z.number().int().min(0).max(10000).optional(),
  touched_at: z.string().datetime().optional(),
}).strict();

export const volumeTierSchema = z.object({
  min_qty: z.number().int().min(1),
  discount_bps: z.number().int().min(0).max(10000),
}).strict();

export const createProductSchema = z.object({
  sku: z.string().min(1).max(128),
  name: z.string().min(1).max(256),
  description: z.string().max(1000).optional(),
  billing_interval: z.enum(['one_time', 'monthly', 'annual']).default('one_time'),
  default_unit_price_cents: z.number().int().min(0),
  currency: z.string().regex(currencyRe).default('USD'),
  volume_tiers: z.array(volumeTierSchema).max(20).default([]),
  commerce_variant_id: z.string().max(128).optional(),
}).strict();

export const createPriceBookSchema = z.object({
  slug: z.string().regex(slugRe),
  name: z.string().min(1).max(160),
  currency: z.string().regex(currencyRe).default('USD'),
  default_discount_bps: z.number().int().min(0).max(10000).default(0),
  entries: z
    .array(
      z.object({
        sku: z.string().min(1).max(128),
        unit_price_cents: z.number().int().min(0),
        discount_bps: z.number().int().min(0).max(10000).optional(),
      }).strict(),
    )
    .max(500)
    .default([]),
  is_default: z.boolean().default(false),
}).strict();

export const priceQuotePreviewSchema = z.object({
  price_book_slug: z.string().regex(slugRe).optional(),
  target_currency: z.string().regex(currencyRe).default('USD'),
  items: z
    .array(
      z.object({
        sku: z.string().min(1).max(128),
        quantity: z.number().int().min(1),
        extra_discount_bps: z.number().int().min(0).max(10000).default(0),
      }).strict(),
    )
    .min(1)
    .max(100),
}).strict();

export const upsertFxRateSchema = z.object({
  from_currency: z.string().regex(currencyRe),
  to_currency: z.string().regex(currencyRe),
  rate_micros: z.number().int().min(1),
  as_of_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).strict();

export const publicQuoteCheckoutSchema = z.object({
  payer_email: z.string().email(),
  payment_method: z.enum(['ach', 'card', 'wire_po', 'commerce_checkout']).default('ach'),
  po_number: z.string().max(128).optional(),
}).strict();

export const commercePaymentWebhookSchema = z.object({
  org_id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  quote_id: z.string().uuid(),
  event_type: z.enum(['payment_succeeded', 'payment_failed', 'payment_refunded']),
  provider: z.enum(['archway_commerce', 'stripe', 'ach_bank', 'wire_ap']).default('archway_commerce'),
  payment_reference: z.string().min(1).max(160),
  amount_cents: z.number().int().min(0),
  currency: z.string().regex(currencyRe).default('USD'),
  receipt_url: z
    .string()
    .url()
    .refine((u) => /^https:\/\//i.test(u), 'Receipt URL must use https://')
    .optional(),
}).strict();

export const createAccountMemorySchema = z.object({
  object_slug: z.string().regex(slugRe),
  record_id: z.string().uuid(),
  category: z.enum(['objection', 'concession', 'competitor', 'commitment', 'stakeholder_preference', 'enrichment']),
  summary: z.string().min(1).max(500),
  details: z.record(z.unknown()).default({}),
  confidence_bps: z.number().int().min(0).max(10000).default(8500),
}).strict();

export const enrichRecordRequestSchema = z.object({
  domain: z.string().max(255).optional(),
  email: z.string().email().optional(),
  apply_fields: z.boolean().default(true),
  overwrite: z.boolean().default(false),
}).strict();

export const upsertCalendarConnectionSchema = z.object({
  provider: z.enum(['google_calendar', 'm365_calendar', 'caldav', 'local']).default('local'),
  calendar_email: z.string().email(),
  connect_binding_ref: z
    .string()
    .regex(/^(connect|env|vault|custody|secret):[A-Za-z][A-Za-z0-9._/-]{1,160}$/)
    .optional(),
  timezone: z.string().min(2).max(64).default('America/New_York'),
  working_hours: z
    .object({
      days: z.array(z.number().int().min(0).max(6)).min(1).max(7).default([1, 2, 3, 4, 5]),
      startHour: z.number().int().min(0).max(23).default(9),
      endHour: z.number().int().min(1).max(24).default(17),
      slotMinutes: z.number().int().min(15).max(120).default(30),
      bufferMinutes: z.number().int().min(0).max(60).default(15),
    })
    .optional(),
  meeting_link_template: z.string().max(300).optional(),
}).strict();

export const createDealDocumentSchema = z.object({
  title: z.string().min(1).max(240),
  doc_kind: z.enum(['w9', 'msa', 'soc2', 'proposal_pdf', 'order_form', 'other']).default('other'),
  storage_ref: z.string().min(1).max(500),
  content_type: z.string().min(3).max(128).default('application/pdf'),
  byte_size: z.number().int().min(0).default(0),
  share_with_buyer_portal: z.boolean().default(false),
}).strict();

export const safeEmailHeaderTokenSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\r\n\u0000]*$/, 'Must not contain CR, LF, or NUL characters');

export const composeRecordEmailSchema = z.object({
  to_email: z.string().email(),
  subject: z.string().min(1).max(250),
  text: z.string().min(1).max(16000),
  mailbox_id: z.string().uuid().optional(),
  thread_id: safeEmailHeaderTokenSchema.optional(),
  in_reply_to_message_id: safeEmailHeaderTokenSchema.optional(),
  references: z.array(safeEmailHeaderTokenSchema).max(20).optional(),
}).strict();

export const runShadowEvalSchema = z.object({
  cases: z
    .array(
      z.object({
        id: z.string().min(1).max(64),
        from_email: z.string().email(),
        subject: z.string().max(300).default(''),
        body_text: z.string().min(1).max(4000),
        expected_intent: z.enum([
          'unsubscribe_optout',
          'ready_to_sign',
          'pricing_objection',
          'procurement_handoff',
          'timeline_delay',
          'general_question',
        ]),
      }).strict(),
    )
    .max(50)
    .optional(),
  mode: z.enum(['deterministic', 'live_ai', 'both']).default('both'),
}).strict();

export const claimAgentLeaseSchema = z.object({
  object_slug: z.string().regex(/^[a-z][a-z0-9_]{1,62}$/),
  record_id: z.string().uuid(),
  purpose: z.string().min(1).max(200),
  ttl_seconds: z.number().int().min(30).max(3600).default(300),
  holder_agent_slug: z.string().min(1).max(80).optional(),
}).strict();

export const releaseAgentLeaseSchema = z.object({
  object_slug: z.string().regex(/^[a-z][a-z0-9_]{1,62}$/),
  record_id: z.string().uuid(),
  lease_token: z.string().min(1).max(128).optional(),
}).strict();

export const logAgentRunSchema = z.object({
  run_kind: z.enum(['tool_call', 'workflow', 'handoff', 'proposal', 'eval']).default('handoff'),
  status: z.enum(['running', 'completed', 'handoff', 'blocked', 'failed']).optional(),
  object_slug: z.string().regex(/^[a-z][a-z0-9_]{1,62}$/).optional(),
  record_id: z.string().uuid().optional(),
  handoff_to_agent: z.string().min(1).max(80).optional(),
  summary: z.string().min(1).max(2000),
  input: z.record(z.unknown()).default({}),
  output: z.record(z.unknown()).default({}),
  duration_ms: z.number().int().min(0).optional(),
}).strict();

export const upsertEmailTemplateSchema = z.object({
  slug: z.string().regex(slugRe),
  name: z.string().min(1).max(160),
  category: z.enum(['follow_up', 'quote_send', 'intro', 'renewal', 'onboarding', 'other']).default('follow_up'),
  subject_template: z.string().min(1).max(300),
  body_template: z.string().min(1).max(16000),
}).strict();

export const uploadDealDocumentSchema = z.object({
  title: z.string().min(1).max(240),
  doc_kind: z.enum(['w9', 'msa', 'soc2', 'proposal_pdf', 'order_form', 'other']).default('other'),
  filename: z.string().min(1).max(200),
  content_type: z
    .enum([
      'application/pdf',
      'image/png',
      'image/jpeg',
      'text/plain',
      'text/csv',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ])
    .default('application/pdf'),
  content_base64: z.string().min(4).max(7_100_000),
  share_with_buyer_portal: z.boolean().default(false),
}).strict();

const TEMPLATE_VAR_RE = /\{\{\s*([a-zA-Z0-9_.]{1,64})\s*\}\}/g;

export function extractTemplateVariables(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(TEMPLATE_VAR_RE)) {
    if (match[1]) found.add(match[1]);
  }
  return Array.from(found);
}

export function renderTemplateVariables(template: string, variables: Record<string, string | null | undefined>): string {
  return template.replace(TEMPLATE_VAR_RE, (full, key: string) => {
    const val = variables[key];
    return val !== undefined && val !== null && val !== '' ? val : full;
  });
}
