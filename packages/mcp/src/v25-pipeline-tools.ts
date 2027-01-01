import {
  createPipelineRequestSchema,
  createPipelineStageRequestSchema,
  deletePipelineRequestSchema,
  deletePipelineStageRequestSchema,
  PIPELINE_STARTER_TEMPLATES,
  replacePipelineStagesRequestSchema,
  transferDealPipelineRequestSchema,
  updatePipelineRequestSchema,
  updatePipelineStageRequestSchema,
  type CreatePipelineRequest,
  type CreatePipelineStageRequest,
  type DeletePipelineRequest,
  type DeletePipelineStageRequest,
  type PipelineStarterTemplate,
  type ReplacePipelineStagesRequest,
  type StageGateConfig,
  type StageGateWeakeningReport,
  type UpdatePipelineRequest,
  type UpdatePipelineStageRequest,
} from '@archwayai/crm-contracts';
import {
  CrmDomainError,
  type ActorContext,
  type PipelineImpactPreview,
  type PipelineRecord,
  type PipelineStageRecord,
  type ReplaceStagesImpactPreview,
  type StageDeleteImpactPreview,
} from '@archwayai/crm-db';
// Type-only, so index.ts can import this module without a runtime cycle.
import type { McpToolDefinition } from './index.js';
import { computeCanonicalInputDigest, type ActionLedgerPort } from './ledger.js';
import { zodToJsonSchema, zodToMcpInputSchema } from './schema.js';

const WARRANT_TOKEN = {
  type: 'string',
  minLength: 8,
  maxLength: 4096,
  description: 'Action Ledger war_v1 warrant. Omit it on the first call to request approval.',
};

const CREATE_PIPELINE_JSON = zodToJsonSchema(createPipelineRequestSchema);
const UPDATE_PIPELINE_JSON = zodToJsonSchema(updatePipelineRequestSchema);
const DELETE_PIPELINE_JSON = zodToJsonSchema(deletePipelineRequestSchema);
const CREATE_STAGE_JSON = zodToJsonSchema(createPipelineStageRequestSchema);
const UPDATE_STAGE_JSON = zodToJsonSchema(updatePipelineStageRequestSchema);
const REPLACE_STAGES_JSON = zodToJsonSchema(replacePipelineStagesRequestSchema);
const DELETE_STAGE_JSON = zodToJsonSchema(deletePipelineStageRequestSchema);

const SLUG_PROP = { type: 'string', pattern: '^[a-z][a-z0-9_]{1,62}$' };

export const CRM_V25_PIPELINE_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'crm_list_pipelines',
    description:
      'List all deal pipelines in the workspace with ordered stages, Stage-Gate Blueprints, live deal counts, and starter templates. Pass include_archived=true to include archived pipelines.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        include_archived: {
          type: 'boolean',
          description: 'Include archived pipelines in the response (default false).',
        },
      },
    },
  },
  {
    name: 'crm_manage_pipeline',
    description:
      'Create, update, set default, archive, or permanently delete a deal pipeline. Supports dry_run impact previews and atomic deal migration via migrate_to_pipeline_slug + migrate_to_stage_slug. Non-dry-run archive and delete require a verified Action Ledger war_v1 warrant.',
    annotations: {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: true,
      requiresActionLedgerWarrant: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'update', 'set_default', 'archive', 'delete'],
        },
        ...(CREATE_PIPELINE_JSON.properties as Record<string, unknown>),
        unarchive: (UPDATE_PIPELINE_JSON.properties as Record<string, unknown>).unarchive,
        migrate_to_pipeline_slug: (DELETE_PIPELINE_JSON.properties as Record<string, unknown>).migrate_to_pipeline_slug,
        migrate_to_stage_slug: (DELETE_PIPELINE_JSON.properties as Record<string, unknown>).migrate_to_stage_slug,
        dry_run: (DELETE_PIPELINE_JSON.properties as Record<string, unknown>).dry_run,
        warrant_token: WARRANT_TOKEN,
      },
      required: ['action', 'slug'],
      oneOf: [
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'create' },
            ...(CREATE_PIPELINE_JSON.properties as Record<string, unknown>),
          },
          required: ['action', ...(CREATE_PIPELINE_JSON.required as string[])],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'update' },
            slug: SLUG_PROP,
            ...(UPDATE_PIPELINE_JSON.properties as Record<string, unknown>),
          },
          required: ['action', 'slug'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'set_default' },
            slug: SLUG_PROP,
          },
          required: ['action', 'slug'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['archive', 'delete'] },
            slug: SLUG_PROP,
            migrate_to_pipeline_slug: (DELETE_PIPELINE_JSON.properties as Record<string, unknown>).migrate_to_pipeline_slug,
            migrate_to_stage_slug: (DELETE_PIPELINE_JSON.properties as Record<string, unknown>).migrate_to_stage_slug,
            dry_run: (DELETE_PIPELINE_JSON.properties as Record<string, unknown>).dry_run,
            warrant_token: WARRANT_TOKEN,
          },
          required: ['action', 'slug'],
        },
      ],
    },
  },
  {
    name: 'crm_manage_pipeline_stages',
    description:
      'Add, update, bulk reorder/replace, or delete stages within a pipeline, including Stage-Gate Blueprints. Enforces a verified Action Ledger war_v1 warrant for non-dry-run delete, for reorder_replace when any stage is removed, deals are migrated, or any Stage-Gate Blueprint is weakened, and for update when Stage-Gate Blueprints are weakened.',
    annotations: {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: true,
      requiresActionLedgerWarrant: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'update', 'reorder_replace', 'delete'],
        },
        pipeline_slug: { ...SLUG_PROP, description: 'Target pipeline slug.' },
        stage_slug: { ...SLUG_PROP, description: 'Target stage slug (required for update and delete).' },
        stage: {
          type: 'object',
          description: 'Stage payload (requires slug and name for add; patch fields for update).',
          properties: CREATE_STAGE_JSON.properties,
        },
        stages: (REPLACE_STAGES_JSON.properties as Record<string, unknown>).stages,
        migrate_to_stage_slug: (DELETE_STAGE_JSON.properties as Record<string, unknown>).migrate_to_stage_slug,
        migrate_removed_to: (REPLACE_STAGES_JSON.properties as Record<string, unknown>).migrate_removed_to,
        dry_run: (DELETE_STAGE_JSON.properties as Record<string, unknown>).dry_run,
        warrant_token: WARRANT_TOKEN,
      },
      required: ['action', 'pipeline_slug'],
      oneOf: [
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'add' },
            pipeline_slug: SLUG_PROP,
            stage: CREATE_STAGE_JSON,
          },
          required: ['action', 'pipeline_slug', 'stage'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'update' },
            pipeline_slug: SLUG_PROP,
            stage_slug: SLUG_PROP,
            stage: UPDATE_STAGE_JSON,
            warrant_token: WARRANT_TOKEN,
          },
          required: ['action', 'pipeline_slug', 'stage_slug', 'stage'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'reorder_replace' },
            pipeline_slug: SLUG_PROP,
            ...(REPLACE_STAGES_JSON.properties as Record<string, unknown>),
          },
          required: ['action', 'pipeline_slug', 'stages'],
        },
        {
          type: 'object',
          properties: {
            action: { type: 'string', const: 'delete' },
            pipeline_slug: SLUG_PROP,
            stage_slug: SLUG_PROP,
            ...(DELETE_STAGE_JSON.properties as Record<string, unknown>),
          },
          required: ['action', 'pipeline_slug', 'stage_slug'],
        },
      ],
    },
  },
  {
    name: 'crm_transfer_deal_pipeline',
    description:
      'Move an existing deal to another active pipeline and stage, evaluating target Stage-Gate Blueprints and recording an audit event and timeline note. Enforces a verified Action Ledger war_v1 warrant when the destination stage has requires_approval=true or stage_category=won.',
    annotations: {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: false,
      requiresActionLedgerWarrant: true,
    },
    inputSchema: zodToMcpInputSchema(transferDealPipelineRequestSchema, {
      extraProperties: {
        deal_id: { type: 'string', format: 'uuid', description: 'UUID of the deal to transfer.' },
      },
      extraRequired: ['deal_id'],
      descriptions: {
        pipeline_slug: 'Destination active pipeline slug.',
        stage_slug: 'Destination stage slug within pipeline_slug.',
        notes: 'Optional rationale recorded in deal activity.',
        warrant_token: WARRANT_TOKEN.description,
      },
    }),
  },
];

const V25_PIPELINE_TOOL_NAMES = new Set(CRM_V25_PIPELINE_MCP_TOOLS.map((t) => t.name));

export type ArchiveOrDeletePipelineResult =
  | PipelineImpactPreview
  | {
      deleted: boolean;
      archived: boolean;
      pipeline_slug: string;
      migrated_deals: number;
      promoted_default_slug: string | null;
    };

export type ReplaceStagesResult =
  | ReplaceStagesImpactPreview
  | {
      pipeline: PipelineRecord;
      migrated_deals: number;
      removed_stages: string[];
    };

export type DeleteStageResult =
  | StageDeleteImpactPreview
  | {
      pipeline: PipelineRecord;
      deleted_stage_slug: string;
      migrated_deals: number;
    };

export interface TransferDealPipelineResult {
  deal: Record<string, unknown>;
  from_pipeline_slug: string;
  from_stage_slug: string;
  to_pipeline_slug: string;
  to_stage_slug: string;
}

/**
 * Callbacks receive validated input. handleV25PipelineMcpTool has already enforced read-only role,
 * shadow-mode, and Action Ledger warrant checks before invoking mutating callbacks.
 */
export interface V25PipelineToolRuntime {
  /** Needed by warrant-gated pipeline/stage mutations and approval-gated deal transfers. Without it they fail closed. */
  ledger?: ActionLedgerPort;
  listPipelines?: (
    ctx: ActorContext,
    opts: { includeArchived?: boolean },
  ) => Promise<
    PipelineRecord[] | { pipelines: PipelineRecord[]; starter_templates?: readonly PipelineStarterTemplate[] }
  >;
  getPipeline?: (ctx: ActorContext, slug: string) => Promise<PipelineRecord>;
  createPipeline?: (ctx: ActorContext, input: CreatePipelineRequest) => Promise<PipelineRecord>;
  updatePipeline?: (ctx: ActorContext, slug: string, patch: UpdatePipelineRequest) => Promise<PipelineRecord>;
  setDefaultPipeline?: (ctx: ActorContext, slug: string) => Promise<PipelineRecord>;
  archiveOrDeletePipeline?: (
    ctx: ActorContext,
    slug: string,
    opts: DeletePipelineRequest,
  ) => Promise<ArchiveOrDeletePipelineResult>;
  createStage?: (
    ctx: ActorContext,
    pipelineSlug: string,
    input: CreatePipelineStageRequest,
  ) => Promise<PipelineRecord>;
  inspectStageUpdateWeakening?: (
    ctx: ActorContext,
    pipelineSlug: string,
    stageSlug: string,
    patch: UpdatePipelineStageRequest,
  ) => Promise<{ stage: PipelineStageRecord; weakening: StageGateWeakeningReport }>;
  updateStage?: (
    ctx: ActorContext,
    pipelineSlug: string,
    stageSlug: string,
    patch: UpdatePipelineStageRequest,
    guard?: { requireNoWeakening?: boolean },
  ) => Promise<{ pipeline: PipelineRecord; weakening: StageGateWeakeningReport }>;
  inspectReplaceStages?: (
    ctx: ActorContext,
    pipelineSlug: string,
    input: ReplacePipelineStagesRequest,
  ) => Promise<ReplaceStagesImpactPreview>;
  replaceStages?: (
    ctx: ActorContext,
    pipelineSlug: string,
    input: ReplacePipelineStagesRequest,
    guard?: { requireNoWeakening?: boolean; requireNoRemovals?: boolean; requireNoDealMigration?: boolean },
  ) => Promise<ReplaceStagesResult>;
  deleteStage?: (
    ctx: ActorContext,
    pipelineSlug: string,
    stageSlug: string,
    opts: DeletePipelineStageRequest,
  ) => Promise<DeleteStageResult>;
  transferDealPipeline?: (
    ctx: ActorContext,
    dealId: string,
    targetPipelineSlug: string,
    targetStageSlug: string,
    opts: { hasApprovalWarrant?: boolean; notes?: string },
  ) => Promise<TransferDealPipelineResult>;
}

function assertConfigured<T>(callback: T, toolName: string): asserts callback is NonNullable<T> {
  if (!callback) {
    throw new CrmDomainError(501, 'V25_TOOL_NOT_CONFIGURED', `MCP tool '${toolName}' is not enabled on this server`);
  }
}

function assertCanMutate(ctx: ActorContext, toolName: string): void {
  if (ctx.role === 'read_only') {
    throw new CrmDomainError(403, 'FORBIDDEN', `Read-only role cannot invoke mutating tool '${toolName}'`);
  }
  if (ctx.agentPrincipal?.autonomyRung === 'shadow_mode') {
    throw new CrmDomainError(
      403,
      'SHADOW_MODE_ONLY',
      `Agent principal '${ctx.agentPrincipal.slug}' is in shadow_mode and cannot execute mutating tool '${toolName}'. Invoke crm_simulate_action, crm_queue_proposal, or crm_log_handoff instead, or graduate autonomy_rung.`,
    );
  }
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = typeof args[key] === 'string' ? args[key].trim() : '';
  if (!value) throw new CrmDomainError(422, 'INVALID_REQUEST', `${key} is required`);
  return value;
}

function pickDefined(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (source[key] !== undefined) out[key] = source[key];
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Runs a governed pipeline mutation under a verified Action Ledger war_v1 warrant.
 * Without a warrant it proposes the action and returns the approval link when human review is required.
 */
async function runWarrantGated(
  runtime: V25PipelineToolRuntime,
  ctx: ActorContext,
  toolName: string,
  warrantToken: unknown,
  proposal: { action: string; target: string; input: Record<string, unknown> },
  execute: () => Promise<object>,
): Promise<Record<string, unknown>> {
  const { ledger } = runtime;
  if (!ledger) {
    throw new CrmDomainError(
      403,
      'LEDGER_REQUIRED',
      `Governed mutation '${toolName}' fails closed when Action Ledger is not configured`,
    );
  }

  const inputDigest = computeCanonicalInputDigest(proposal.input);
  let token = typeof warrantToken === 'string' ? warrantToken.trim() : '';
  if (!token) {
    const day = new Date().toISOString().slice(0, 10);
    const decision = await ledger.propose({
      ...proposal,
      subject: `org:${ctx.orgId}`,
      risk: 'high',
      idempotencyKey: `${proposal.action}:${ctx.orgId}:${day}:${inputDigest}`,
    });
    if (decision.status === 'pending_approval') {
      return {
        governed: 'pending_approval',
        actionId: decision.actionId,
        approvalUrl: decision.approvalUrl,
        next_action: `Approve in Action Ledger Cockpit or Slack, then re-invoke ${toolName} with warrant_token.`,
      };
    }
    if (decision.status === 'denied') {
      throw new CrmDomainError(403, 'ACTION_DENIED', `Action Ledger denied ${toolName}: ${decision.reason}`);
    }
    token = decision.warrantToken;
  }

  const verified = await ledger.verifyWarrant(token, proposal.action, {
    target: proposal.target,
    subject: `org:${ctx.orgId}`,
    inputDigest,
  });
  if (!verified.valid) {
    throw new CrmDomainError(403, 'INVALID_WARRANT', verified.reason ?? `Invalid warrant for ${toolName}`);
  }

  let result: object;
  try {
    result = await execute();
  } catch (err) {
    await ledger.complete(verified.actionId, token, 'unknown').catch(() => {});
    throw err;
  }
  const completion = await ledger.complete(verified.actionId, token, 'succeeded', proposal.target);
  return { ...result, ledgerActionId: verified.actionId, ledgerReceiptId: completion.receiptId };
}

export async function handleV25PipelineMcpTool(
  runtime: V25PipelineToolRuntime,
  ctx: ActorContext,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown | undefined> {
  if (!V25_PIPELINE_TOOL_NAMES.has(name)) return undefined;

  switch (name) {
    case 'crm_list_pipelines': {
      assertConfigured(runtime.listPipelines, name);
      const out = await runtime.listPipelines(ctx, { includeArchived: args.include_archived === true });
      if (Array.isArray(out)) {
        return { pipelines: out, starter_templates: PIPELINE_STARTER_TEMPLATES };
      }
      return {
        ...out,
        starter_templates: out.starter_templates ?? PIPELINE_STARTER_TEMPLATES,
      };
    }

    case 'crm_manage_pipeline':
      return handleManagePipeline(runtime, ctx, name, args);

    case 'crm_manage_pipeline_stages':
      return handleManagePipelineStages(runtime, ctx, name, args);

    case 'crm_transfer_deal_pipeline':
      return handleTransferDealPipeline(runtime, ctx, name, args);

    default:
      return undefined;
  }
}

async function handleManagePipeline(
  runtime: V25PipelineToolRuntime,
  ctx: ActorContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const action = requiredString(args, 'action');
  const slug = requiredString(args, 'slug');

  switch (action) {
    case 'create': {
      assertCanMutate(ctx, toolName);
      assertConfigured(runtime.createPipeline, toolName);
      const input = createPipelineRequestSchema.parse(
        pickDefined(args, ['slug', 'name', 'description', 'currency', 'display_order', 'is_default', 'stages']),
      );
      const pipeline = await runtime.createPipeline(ctx, input);
      return { pipeline };
    }

    case 'update': {
      assertCanMutate(ctx, toolName);
      assertConfigured(runtime.updatePipeline, toolName);
      const patch = updatePipelineRequestSchema.parse(
        pickDefined(args, ['name', 'description', 'currency', 'display_order', 'is_default', 'unarchive']),
      );
      const pipeline = await runtime.updatePipeline(ctx, slug, patch);
      return { pipeline };
    }

    case 'set_default': {
      assertCanMutate(ctx, toolName);
      assertConfigured(runtime.setDefaultPipeline, toolName);
      const pipeline = await runtime.setDefaultPipeline(ctx, slug);
      return { pipeline };
    }

    case 'archive':
    case 'delete': {
      const input = deletePipelineRequestSchema.parse(
        pickDefined(
          {
            mode: action,
            migrate_to_pipeline_slug: args.migrate_to_pipeline_slug,
            migrate_to_stage_slug: args.migrate_to_stage_slug,
            dry_run: args.dry_run,
            warrant_token: args.warrant_token,
          },
          ['mode', 'migrate_to_pipeline_slug', 'migrate_to_stage_slug', 'dry_run', 'warrant_token'],
        ),
      );
      assertConfigured(runtime.archiveOrDeletePipeline, toolName);
      const { archiveOrDeletePipeline } = runtime;
      if (input.dry_run) {
        return archiveOrDeletePipeline(ctx, slug, input);
      }
      assertCanMutate(ctx, toolName);
      return runWarrantGated(
        runtime,
        ctx,
        toolName,
        input.warrant_token,
        {
          action: 'crm.manage_pipeline',
          target: `pipeline:${slug}`,
          input: {
            action,
            slug,
            mode: input.mode,
            migrate_to_pipeline_slug: input.migrate_to_pipeline_slug ?? null,
            migrate_to_stage_slug: input.migrate_to_stage_slug ?? null,
          },
        },
        () => archiveOrDeletePipeline(ctx, slug, input),
      );
    }

    default:
      throw new CrmDomainError(
        422,
        'INVALID_REQUEST',
        "action must be one of: 'create', 'update', 'set_default', 'archive', 'delete'",
      );
  }
}

async function handleManagePipelineStages(
  runtime: V25PipelineToolRuntime,
  ctx: ActorContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const action = requiredString(args, 'action');
  const pipelineSlug = requiredString(args, 'pipeline_slug');

  switch (action) {
    case 'add': {
      assertCanMutate(ctx, toolName);
      assertConfigured(runtime.createStage, toolName);
      if (!isPlainObject(args.stage)) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'stage object is required for action=add');
      }
      const stageInput = createPipelineStageRequestSchema.parse(args.stage);
      const pipeline = await runtime.createStage(ctx, pipelineSlug, stageInput);
      return { pipeline };
    }

    case 'update': {
      assertCanMutate(ctx, toolName);
      assertConfigured(runtime.inspectStageUpdateWeakening, toolName);
      assertConfigured(runtime.updateStage, toolName);
      if (!isPlainObject(args.stage)) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'stage object is required for action=update');
      }
      const rawStage = args.stage;
      const stageSlugFromArgs = typeof args.stage_slug === 'string' ? args.stage_slug.trim() : '';
      const stageSlugFromBody = typeof rawStage.slug === 'string' ? rawStage.slug.trim() : '';
      if (stageSlugFromArgs && stageSlugFromBody && stageSlugFromArgs !== stageSlugFromBody) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'stage_slug does not match stage.slug');
      }
      const stageSlug = stageSlugFromArgs || stageSlugFromBody;
      if (!stageSlug) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'stage_slug is required for action=update');
      }

      const { slug: _ignoredSlug, ...stagePatchFields } = rawStage;
      const patchRaw: Record<string, unknown> = { ...stagePatchFields };
      if (args.warrant_token !== undefined && patchRaw.warrant_token === undefined) {
        patchRaw.warrant_token = args.warrant_token;
      }
      const patch = updatePipelineStageRequestSchema.parse(patchRaw);

      const { weakening } = await runtime.inspectStageUpdateWeakening(ctx, pipelineSlug, stageSlug, patch);
      const { updateStage } = runtime;
      if (!weakening.weakened) {
        return updateStage(ctx, pipelineSlug, stageSlug, patch, { requireNoWeakening: true });
      }

      const { warrant_token: _wt, ...safePatch } = patch;
      return runWarrantGated(
        runtime,
        ctx,
        toolName,
        patch.warrant_token,
        {
          action: 'crm.manage_pipeline_stages',
          target: `pipeline:${pipelineSlug}:stage:${stageSlug}`,
          input: {
            action: 'update',
            pipeline_slug: pipelineSlug,
            stage_slug: stageSlug,
            patch: safePatch,
            reasons: weakening.reasons,
          },
        },
        () => updateStage(ctx, pipelineSlug, stageSlug, patch),
      );
    }

    case 'reorder_replace': {
      assertConfigured(runtime.inspectReplaceStages, toolName);
      const input = replacePipelineStagesRequestSchema.parse(
        pickDefined(args, ['stages', 'migrate_removed_to', 'dry_run', 'warrant_token']),
      );
      const preview = await runtime.inspectReplaceStages(ctx, pipelineSlug, input);
      if (input.dry_run) {
        return preview;
      }

      assertCanMutate(ctx, toolName);
      assertConfigured(runtime.replaceStages, toolName);
      const { replaceStages } = runtime;
      const needsWarrant =
        preview.removed_stages.length > 0 ||
        preview.total_deals_to_migrate > 0 ||
        preview.weakened_stages.length > 0;
      if (!needsWarrant) {
        return replaceStages(ctx, pipelineSlug, input, {
          requireNoWeakening: true,
          requireNoRemovals: true,
          requireNoDealMigration: true,
        });
      }

      return runWarrantGated(
        runtime,
        ctx,
        toolName,
        input.warrant_token,
        {
          action: 'crm.manage_pipeline_stages',
          target: `pipeline:${pipelineSlug}:stages`,
          input: {
            action: 'reorder_replace',
            pipeline_slug: pipelineSlug,
            stages: input.stages,
            migrate_removed_to: input.migrate_removed_to ?? null,
            removed_stages: preview.removed_stages,
            weakened_stages: preview.weakened_stages,
            total_deals_to_migrate: preview.total_deals_to_migrate,
          },
        },
        () => replaceStages(ctx, pipelineSlug, input),
      );
    }

    case 'delete': {
      const stageSlug = requiredString(args, 'stage_slug');
      const input = deletePipelineStageRequestSchema.parse(
        pickDefined(args, ['migrate_to_stage_slug', 'dry_run', 'warrant_token']),
      );
      assertConfigured(runtime.deleteStage, toolName);
      const { deleteStage } = runtime;
      if (input.dry_run) {
        return deleteStage(ctx, pipelineSlug, stageSlug, input);
      }
      assertCanMutate(ctx, toolName);
      return runWarrantGated(
        runtime,
        ctx,
        toolName,
        input.warrant_token,
        {
          action: 'crm.manage_pipeline_stages',
          target: `pipeline:${pipelineSlug}:stage:${stageSlug}`,
          input: {
            action: 'delete',
            pipeline_slug: pipelineSlug,
            stage_slug: stageSlug,
            migrate_to_stage_slug: input.migrate_to_stage_slug ?? null,
          },
        },
        () => deleteStage(ctx, pipelineSlug, stageSlug, input),
      );
    }

    default:
      throw new CrmDomainError(
        422,
        'INVALID_REQUEST',
        "action must be one of: 'add', 'update', 'reorder_replace', 'delete'",
      );
  }
}

async function handleTransferDealPipeline(
  runtime: V25PipelineToolRuntime,
  ctx: ActorContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  assertCanMutate(ctx, toolName);
  assertConfigured(runtime.getPipeline, toolName);
  assertConfigured(runtime.transferDealPipeline, toolName);

  const dealId = requiredString(args, 'deal_id');
  const input = transferDealPipelineRequestSchema.parse(
    pickDefined(args, ['pipeline_slug', 'stage_slug', 'notes', 'warrant_token']),
  );

  const pipeline = await runtime.getPipeline(ctx, input.pipeline_slug);
  if (pipeline.archived_at) {
    throw new CrmDomainError(
      404,
      'TARGET_STAGE_NOT_FOUND',
      `Active pipeline '${input.pipeline_slug}' / stage '${input.stage_slug}' not found`,
    );
  }
  const targetStage = pipeline.stages.find((s) => s.slug === input.stage_slug);
  if (!targetStage) {
    throw new CrmDomainError(
      404,
      'TARGET_STAGE_NOT_FOUND',
      `Active pipeline '${input.pipeline_slug}' / stage '${input.stage_slug}' not found`,
    );
  }

  const stageGate =
    targetStage.stage_gate_json ?? (targetStage as { stage_gate?: StageGateConfig }).stage_gate;
  const requiresWarrant = Boolean(stageGate?.requires_approval) || targetStage.stage_category === 'won';
  const { transferDealPipeline } = runtime;

  if (!requiresWarrant) {
    return transferDealPipeline(ctx, dealId, input.pipeline_slug, input.stage_slug, {
      hasApprovalWarrant: false,
      notes: input.notes,
    });
  }

  return runWarrantGated(
    runtime,
    ctx,
    toolName,
    input.warrant_token,
    {
      action: 'crm.transfer_deal_pipeline',
      target: `deal:${dealId}`,
      input: {
        deal_id: dealId,
        pipeline_slug: input.pipeline_slug,
        stage_slug: input.stage_slug,
        notes: input.notes ?? null,
      },
    },
    () =>
      transferDealPipeline(ctx, dealId, input.pipeline_slug, input.stage_slug, {
        hasApprovalWarrant: true,
        notes: input.notes,
      }),
  );
}
