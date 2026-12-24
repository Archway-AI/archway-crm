import { z } from 'zod';
import type { StageGateConfig } from './index.js';

const slugSchema = z.string().regex(/^[a-z][a-z0-9_]{1,62}$/, 'Invalid slug');
const fieldSlugSchema = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/, 'Invalid field slug');

const pipelineValidationRuleSchema = z.object({
  id: slugSchema,
  field: fieldSlugSchema.optional().nullable(),
  expr: z.string().min(1).max(1000),
  message: z.string().min(1).max(300),
}).strict();

const pipelineStageGateSchema = z.object({
  required_fields: z.array(z.string().min(1).max(128)).default([]),
  required_link_roles: z.array(slugSchema).default([]),
  rules: z.array(pipelineValidationRuleSchema).default([]),
  requires_approval: z.boolean().default(false),
}).strict();

export const currencyCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/, 'Must be a 3-letter ISO currency code');

export const pipelineStageCategorySchema = z.enum(['open', 'won', 'lost']);

export const pipelineStageInputSchema = z.object({
  slug: slugSchema,
  name: z.string().trim().min(1).max(128),
  position: z.number().int().min(0).max(1000).optional(),
  probability_bps: z.number().int().min(0).max(10000).default(0),
  stage_category: pipelineStageCategorySchema.default('open'),
  rotting_days: z.number().int().min(1).max(365).nullable().optional(),
  stage_gate: pipelineStageGateSchema.optional(),
}).strict();

function assertValidStagesList(
  stages: Array<z.infer<typeof pipelineStageInputSchema>>,
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  let openCount = 0;
  for (let i = 0; i < stages.length; i += 1) {
    const st = stages[i]!;
    if (seen.has(st.slug)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['stages', i, 'slug'],
        message: `Duplicate stage slug '${st.slug}'`,
      });
    }
    seen.add(st.slug);
    if (st.stage_category === 'open') openCount += 1;
  }
  if (openCount === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['stages'],
      message: 'Pipeline must contain at least one open stage',
    });
  }
}

export const createPipelineRequestSchema = z.object({
  slug: slugSchema,
  name: z.string().trim().min(1).max(128),
  description: z.string().trim().max(500).nullable().optional(),
  currency: currencyCodeSchema.default('USD'),
  display_order: z.number().int().min(0).max(10000).optional(),
  is_default: z.boolean().default(false),
  stages: z.array(pipelineStageInputSchema).min(1).max(30),
}).strict().superRefine((val, ctx) => assertValidStagesList(val.stages, ctx));

export const updatePipelineRequestSchema = z.object({
  name: z.string().trim().min(1).max(128).optional(),
  description: z.string().trim().max(500).nullable().optional(),
  currency: currencyCodeSchema.optional(),
  display_order: z.number().int().min(0).max(10000).optional(),
  is_default: z.boolean().optional(),
  unarchive: z.boolean().optional(),
}).strict();

export const deletePipelineRequestSchema = z.object({
  mode: z.enum(['archive', 'delete']).default('archive'),
  migrate_to_pipeline_slug: slugSchema.optional(),
  migrate_to_stage_slug: slugSchema.optional(),
  dry_run: z.boolean().default(false),
  warrant_token: z.string().min(8).max(4096).optional(),
}).strict();

export const createPipelineStageRequestSchema = pipelineStageInputSchema;

export const updatePipelineStageRequestSchema = z.object({
  name: z.string().trim().min(1).max(128).optional(),
  position: z.number().int().min(0).max(1000).optional(),
  probability_bps: z.number().int().min(0).max(10000).optional(),
  stage_category: pipelineStageCategorySchema.optional(),
  rotting_days: z.number().int().min(1).max(365).nullable().optional(),
  stage_gate: pipelineStageGateSchema.optional(),
  warrant_token: z.string().min(8).max(4096).optional(),
}).strict();

export const replacePipelineStagesRequestSchema = z.object({
  stages: z.array(pipelineStageInputSchema).min(1).max(30),
  migrate_removed_to: z.record(slugSchema, slugSchema).optional(),
  dry_run: z.boolean().default(false),
  warrant_token: z.string().min(8).max(4096).optional(),
}).strict().superRefine((val, ctx) => assertValidStagesList(val.stages, ctx));

export const deletePipelineStageRequestSchema = z.object({
  migrate_to_stage_slug: slugSchema.optional(),
  dry_run: z.boolean().default(false),
  warrant_token: z.string().min(8).max(4096).optional(),
}).strict();

export const transferDealPipelineRequestSchema = z.object({
  pipeline_slug: slugSchema,
  stage_slug: slugSchema,
  notes: z.string().trim().max(1000).optional(),
  warrant_token: z.string().min(8).max(4096).optional(),
}).strict();

export const askPipelineProposalSchema = z.object({
  action: z.enum(['create_pipeline', 'add_stage', 'update_stage', 'reorder_stages']),
  pipeline_slug: slugSchema,
  pipeline_name: z.string().trim().min(1).max(128).optional(),
  description: z.string().trim().max(500).optional(),
  currency: currencyCodeSchema.optional(),
  is_default: z.boolean().optional(),
  stages: z.array(pipelineStageInputSchema).min(1).max(30).optional(),
  stage: pipelineStageInputSchema.optional(),
  rationale: z.string().trim().min(1).max(500).optional(),
}).strict();

export type PipelineStageInput = z.infer<typeof pipelineStageInputSchema>;
export type CreatePipelineRequest = z.infer<typeof createPipelineRequestSchema>;
export type UpdatePipelineRequest = z.infer<typeof updatePipelineRequestSchema>;
export type DeletePipelineRequest = z.infer<typeof deletePipelineRequestSchema>;
export type CreatePipelineStageRequest = z.infer<typeof createPipelineStageRequestSchema>;
export type UpdatePipelineStageRequest = z.infer<typeof updatePipelineStageRequestSchema>;
export type ReplacePipelineStagesRequest = z.infer<typeof replacePipelineStagesRequestSchema>;
export type DeletePipelineStageRequest = z.infer<typeof deletePipelineStageRequestSchema>;
export type TransferDealPipelineRequest = z.infer<typeof transferDealPipelineRequestSchema>;
export type AskPipelineProposal = z.infer<typeof askPipelineProposalSchema>;

export interface StageGateWeakeningReport {
  weakened: boolean;
  reasons: string[];
}

function normalizeGateStrict(raw: unknown): { ok: boolean; gate: StageGateConfig } {
  const obj = raw && typeof raw === 'object' ? raw : {};
  if (Object.keys(obj).length === 0) {
    return {
      ok: true,
      gate: { required_fields: [], required_link_roles: [], rules: [], requires_approval: false },
    };
  }
  const parsed = pipelineStageGateSchema.safeParse(obj);
  if (parsed.success) return { ok: true, gate: parsed.data };
  return {
    ok: false,
    gate: { required_fields: [], required_link_roles: [], rules: [], requires_approval: false },
  };
}

/**
 * Single authoritative detector for whether updating a stage's Stage-Gate Blueprint
 * or won category weakens existing governance controls (requiring an Action Ledger warrant for agents).
 */
export function detectStageGateWeakening(
  beforeRaw: unknown,
  afterRaw: unknown,
  categories?: {
    beforeCategory?: 'open' | 'won' | 'lost';
    afterCategory?: 'open' | 'won' | 'lost';
  },
): StageGateWeakeningReport {
  const beforeParsed = normalizeGateStrict(beforeRaw);
  const afterParsed = normalizeGateStrict(afterRaw);
  const reasons: string[] = [];

  if (categories?.beforeCategory === 'won' && categories?.afterCategory && categories.afterCategory !== 'won') {
    reasons.push(`Downgraded stage_category from won to ${categories.afterCategory}`);
  }

  if (!beforeParsed.ok) {
    reasons.push('Existing stage_gate_json failed strict validation; treating replacement as gate weakening');
    return { weakened: true, reasons };
  }

  const before = beforeParsed.gate;
  const after = afterParsed.gate;

  if (before.requires_approval && !after.requires_approval) {
    reasons.push('Removed requires_approval Action Ledger gate');
  }

  const afterFields = new Set(after.required_fields);
  const removedFields = before.required_fields.filter((f) => !afterFields.has(f));
  if (removedFields.length > 0) {
    reasons.push(`Removed required_fields: ${removedFields.join(', ')}`);
  }

  const afterRoles = new Set(after.required_link_roles);
  const removedRoles = before.required_link_roles.filter((r) => !afterRoles.has(r));
  if (removedRoles.length > 0) {
    reasons.push(`Removed required_link_roles: ${removedRoles.join(', ')}`);
  }

  const afterRulesById = new Map(after.rules.map((r) => [r.id, r]));
  const alteredRules: string[] = [];
  for (const rule of before.rules) {
    const next = afterRulesById.get(rule.id);
    if (!next || next.expr.trim() !== rule.expr.trim() || (next.field ?? null) !== (rule.field ?? null)) {
      alteredRules.push(rule.id);
    }
  }
  if (alteredRules.length > 0) {
    reasons.push(`Removed or relaxed stage-gate rules: ${alteredRules.join(', ')}`);
  }

  return {
    weakened: reasons.length > 0,
    reasons,
  };
}

export interface PipelineStarterTemplate {
  key: 'b2b_sales' | 'renewals_expansion' | 'partnerships' | 'wholesale_enterprise';
  name: string;
  slug: string;
  description: string;
  currency: string;
  stages: PipelineStageInput[];
}

export const PIPELINE_STARTER_TEMPLATES: readonly PipelineStarterTemplate[] = [
  {
    key: 'b2b_sales',
    name: 'New Business',
    slug: 'new_business',
    description: 'Core B2B new logo acquisition pipeline with MEDDICC qualification and approval-gated negotiation.',
    currency: 'USD',
    stages: [
      { slug: 'qualification', name: 'Qualification', position: 0, probability_bps: 1500, stage_category: 'open', rotting_days: 14 },
      { slug: 'discovery', name: 'Discovery', position: 1, probability_bps: 3000, stage_category: 'open', rotting_days: 14, stage_gate: { required_fields: ['amount_cents'], required_link_roles: [], rules: [], requires_approval: false } },
      { slug: 'proposal', name: 'Proposal', position: 2, probability_bps: 6000, stage_category: 'open', rotting_days: 10, stage_gate: { required_fields: ['amount_cents', 'close_date'], required_link_roles: ['champion'], rules: [], requires_approval: false } },
      { slug: 'negotiation', name: 'Negotiation', position: 3, probability_bps: 8000, stage_category: 'open', rotting_days: 7, stage_gate: { required_fields: ['amount_cents', 'close_date'], required_link_roles: ['economic_buyer'], rules: [], requires_approval: true } },
      { slug: 'closed_won', name: 'Closed Won', position: 4, probability_bps: 10000, stage_category: 'won', stage_gate: { required_fields: ['amount_cents', 'close_date'], required_link_roles: [], rules: [], requires_approval: true } },
      { slug: 'closed_lost', name: 'Closed Lost', position: 5, probability_bps: 0, stage_category: 'lost' },
    ],
  },
  {
    key: 'renewals_expansion',
    name: 'Renewals & Expansion',
    slug: 'renewals_expansion',
    description: 'Customer renewal, seat expansion, and multi-year upsell motions.',
    currency: 'USD',
    stages: [
      { slug: 'health_check', name: 'Health Check', position: 0, probability_bps: 4000, stage_category: 'open', rotting_days: 21 },
      { slug: 'exec_review', name: 'Executive Review', position: 1, probability_bps: 6500, stage_category: 'open', rotting_days: 14 },
      { slug: 'commercial_terms', name: 'Commercial Terms', position: 2, probability_bps: 8500, stage_category: 'open', rotting_days: 10, stage_gate: { required_fields: ['amount_cents', 'close_date'], required_link_roles: [], rules: [], requires_approval: false } },
      { slug: 'renewed', name: 'Renewed', position: 3, probability_bps: 10000, stage_category: 'won', stage_gate: { required_fields: ['amount_cents'], required_link_roles: [], rules: [], requires_approval: true } },
      { slug: 'churned', name: 'Churned', position: 4, probability_bps: 0, stage_category: 'lost' },
    ],
  },
  {
    key: 'partnerships',
    name: 'Partner Channel',
    slug: 'partner_channel',
    description: 'Agency, reseller, and co-sell channel partner onboarding pipeline.',
    currency: 'USD',
    stages: [
      { slug: 'intro_fit', name: 'Intro & Fit', position: 0, probability_bps: 2000, stage_category: 'open', rotting_days: 14 },
      { slug: 'technical_alignment', name: 'Technical Alignment', position: 1, probability_bps: 4500, stage_category: 'open', rotting_days: 14 },
      { slug: 'cosell_agreement', name: 'Co-Sell Agreement', position: 2, probability_bps: 7500, stage_category: 'open', rotting_days: 10, stage_gate: { required_fields: ['amount_cents'], required_link_roles: [], rules: [], requires_approval: false } },
      { slug: 'active_partner', name: 'Active Partner', position: 3, probability_bps: 10000, stage_category: 'won', stage_gate: { required_fields: [], required_link_roles: [], rules: [], requires_approval: true } },
      { slug: 'declined', name: 'Declined', position: 4, probability_bps: 0, stage_category: 'lost' },
    ],
  },
  {
    key: 'wholesale_enterprise',
    name: 'Wholesale & Enterprise',
    slug: 'wholesale_enterprise',
    description: 'High-volume B2B wholesale accounts with credit review, samples, and tier pricing.',
    currency: 'USD',
    stages: [
      { slug: 'application_review', name: 'Application Review', position: 0, probability_bps: 1500, stage_category: 'open', rotting_days: 7 },
      { slug: 'credit_samples', name: 'Credit & Samples', position: 1, probability_bps: 4000, stage_category: 'open', rotting_days: 14 },
      { slug: 'volume_pricing', name: 'Volume Pricing', position: 2, probability_bps: 7000, stage_category: 'open', rotting_days: 10, stage_gate: { required_fields: ['amount_cents'], required_link_roles: [], rules: [], requires_approval: false } },
      { slug: 'contract_approval', name: 'Contract Approval', position: 3, probability_bps: 8500, stage_category: 'open', rotting_days: 7, stage_gate: { required_fields: ['amount_cents', 'close_date'], required_link_roles: ['economic_buyer'], rules: [], requires_approval: true } },
      { slug: 'wholesale_active', name: 'Wholesale Active', position: 4, probability_bps: 10000, stage_category: 'won', stage_gate: { required_fields: ['amount_cents'], required_link_roles: [], rules: [], requires_approval: true } },
      { slug: 'declined', name: 'Declined', position: 5, probability_bps: 0, stage_category: 'lost' },
    ],
  },
];

export const STAGE_GATE_COMMON_FIELDS: ReadonlyArray<{ slug: string; label: string }> = [
  { slug: 'amount_cents', label: 'Deal value (amount_cents)' },
  { slug: 'close_date', label: 'Target close date (close_date)' },
  { slug: 'company_id', label: 'Primary company (company_id)' },
  { slug: 'primary_person_id', label: 'Primary contact (primary_person_id)' },
  { slug: 'owner_id', label: 'Deal owner (owner_id)' },
];

export const STAGE_GATE_COMMON_ROLES: ReadonlyArray<{ slug: string; label: string }> = [
  { slug: 'champion', label: 'Champion' },
  { slug: 'economic_buyer', label: 'Economic Buyer' },
  { slug: 'decision_maker', label: 'Decision Maker' },
  { slug: 'technical_evaluator', label: 'Technical Evaluator' },
  { slug: 'legal', label: 'Legal / Procurement' },
];

export { pipelineStageGateSchema };
