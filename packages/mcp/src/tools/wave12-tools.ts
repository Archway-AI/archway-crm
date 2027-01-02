import {
  createSubscriptionRequestSchema,
  isValidIsoCurrency,
  mergeSnapshotStatusSchema,
  migrationV2JobStatusSchema,
  slugSchema,
  subscriptionStatusSchema,
  undoRecordMergeRequestSchema,
  updateListSchemaRequestSchema,
  type CreateSubscriptionRequest,
  type MergeSnapshotStatus,
  type MigrationV2JobStatus,
  type SubscriptionStatus,
  type UpdateListSchemaRequest,
} from '@archwayai/crm-contracts';
import { CrmDomainError, type ActorContext } from '@archwayai/crm-db';
import { buildWarrantBinding, type ActionLedgerPort } from '../ledger.js';
import type { McpToolDefinition, McpToolDispatchResult } from '../runtime-types.js';
import { MCP_TOOL_ZOD_SCHEMAS, zodToMcpInputSchema } from '../schema.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function toolInput(name: string): Record<string, unknown> {
  const schema = MCP_TOOL_ZOD_SCHEMAS[name];
  if (!schema) {
    throw new Error(`Missing MCP_TOOL_ZOD_SCHEMAS entry for ${name}`);
  }
  return zodToMcpInputSchema(schema);
}

export const CRM_WAVE12_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'crm_get_pipeline_stage_deals',
    description:
      'Paginate deals in a single pipeline stage using opaque keyset cursors, respecting RBAC row_scope and hidden_fields masking.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: toolInput('crm_get_pipeline_stage_deals'),
  },
  {
    name: 'crm_get_saas_metrics',
    description:
      'Compute whole-org multi-currency SaaS ARR movement waterfall, exact cohort NDR/GRR, retention matrix, bookings split, and canonical renewals.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: toolInput('crm_get_saas_metrics'),
  },
  {
    name: 'crm_list_subscriptions',
    description:
      'List canonical effective-dated B2B subscriptions with cursor pagination, scoped to the caller RBAC visibility policy.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: toolInput('crm_list_subscriptions'),
  },
  {
    name: 'crm_create_subscription',
    description:
      'Create a canonical effective-dated B2B subscription and initial revision. Requires a pre-verified Action Ledger war_v1/war_local_v1 warrant; omit warrant_token to propose for human approval.',
    annotations: {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: false,
      requiresActionLedgerWarrant: true,
    },
    inputSchema: toolInput('crm_create_subscription'),
  },
  {
    name: 'crm_list_record_merges',
    description:
      'List reversible record merge snapshots and undo audit metadata under RBAC row_scope and field-masking enforcement.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: toolInput('crm_list_record_merges'),
  },
  {
    name: 'crm_undo_record_merge',
    description:
      'Atomically undo a reversible record merge while preserving withdrawn consent and email suppressions. Requires a pre-verified Action Ledger war_v1/war_local_v1 warrant; omit warrant_token to propose for human approval.',
    annotations: {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: true,
      requiresActionLedgerWarrant: true,
    },
    inputSchema: toolInput('crm_undo_record_merge'),
  },
  {
    name: 'crm_update_list_attributes',
    description:
      'Update a curated list name, description, and typed per-list custom attribute columns (requires admin role and target object update access).',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: toolInput('crm_update_list_attributes'),
  },
  {
    name: 'crm_list_migration_jobs',
    description:
      'List resumable multi-entity Migration v2 jobs for the workspace (requires admin role).',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: toolInput('crm_list_migration_jobs'),
  },
  {
    name: 'crm_get_migration_reconciliation',
    description:
      'Inspect before/delta/after Migration v2 reconciliation totals, unresolved rows, and SHA-256 ledger digest (requires admin role).',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: toolInput('crm_get_migration_reconciliation'),
  },
  {
    name: 'crm_get_mailbox_reply_routing_status',
    description:
      'Inspect latest reply-routing self-test probe status, routing mode, signing validity, and round-trip latency for a connected mailbox.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: toolInput('crm_get_mailbox_reply_routing_status'),
  },
];

const WAVE12_TOOL_NAMES = new Set(CRM_WAVE12_MCP_TOOLS.map((t) => t.name));

export interface PreparedCreateSubscription {
  effectiveOwnerId?: string | null;
}

export interface PreparedUndoRecordMerge {
  merge_id: string;
  object_slug: string;
  winner_id: string;
  loser_id: string;
  replayConsumedWarrant?: (
    warrantActionId: string,
    warrantInputDigest: string,
    opts: { reason?: string; force: boolean },
  ) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null;
}

export interface CrmMcpWave12Runtime {
  ledger?: ActionLedgerPort;
  getPipelineStageDeals?: (
    ctx: ActorContext,
    input: {
      pipeline_slug: string;
      stage_slug: string;
      limit?: number;
      cursor?: string;
      sort?: 'amount_desc' | 'updated_desc';
      owner_id?: string;
      q?: string;
      rotting_only?: boolean;
    },
  ) => Promise<Record<string, unknown>>;
  getSaasMetrics?: (
    ctx: ActorContext,
    input: {
      start_date?: string;
      end_date?: string;
      cohort_grain?: 'month' | 'quarter';
      currency?: string;
    },
  ) => Promise<Record<string, unknown>>;
  listSubscriptions?: (
    ctx: ActorContext,
    input: {
      company_id?: string;
      status?: SubscriptionStatus;
      currency?: string;
      renewing_within_days?: number;
      limit?: number;
      cursor?: string;
    },
  ) => Promise<Record<string, unknown>>;
  prepareCreateSubscription?: (
    ctx: ActorContext,
    input: CreateSubscriptionRequest,
  ) => Promise<PreparedCreateSubscription | void>;
  createSubscription?: (
    ctx: ActorContext,
    input: CreateSubscriptionRequest,
    opts: { warrantActionId: string },
  ) => Promise<Record<string, unknown>>;
  listRecordMerges?: (
    ctx: ActorContext,
    input: {
      object_slug?: string;
      record_id?: string;
      status?: MergeSnapshotStatus;
      limit?: number;
    },
  ) => Promise<Record<string, unknown>>;
  prepareUndoRecordMerge?: (
    ctx: ActorContext,
    mergeId: string,
  ) => Promise<PreparedUndoRecordMerge>;
  undoRecordMerge?: (
    ctx: ActorContext,
    mergeId: string,
    input: {
      reason?: string;
      force: boolean;
      warrantActionId: string;
      warrantInputDigest: string;
    },
  ) => Promise<Record<string, unknown>>;
  updateListAttributes?: (
    ctx: ActorContext,
    slug: string,
    input: UpdateListSchemaRequest,
  ) => Promise<Record<string, unknown>>;
  listMigrationJobs?: (
    ctx: ActorContext,
    input: { status?: MigrationV2JobStatus; limit?: number },
  ) => Promise<Record<string, unknown>>;
  getMigrationReconciliation?: (
    ctx: ActorContext,
    jobId: string,
  ) => Promise<Record<string, unknown>>;
  getMailboxReplyRoutingStatus?: (
    ctx: ActorContext,
    mailboxId: string,
  ) => Promise<Record<string, unknown>>;
}

function assertConfigured<T>(callback: T, toolName: string): asserts callback is NonNullable<T> {
  if (!callback) {
    throw new CrmDomainError(
      501,
      'WAVE12_TOOL_NOT_CONFIGURED',
      `MCP tool '${toolName}' is not enabled on this server`,
    );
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
      `Agent principal '${ctx.agentPrincipal.slug}' is in shadow_mode and cannot execute mutating tool '${toolName}'.`,
    );
  }
}

function assertUuid(raw: unknown, field: string): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!UUID_RE.test(value)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', `${field} must be a valid UUID`);
  }
  return value;
}

function assertOptionalUuid(raw: unknown, field: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  return assertUuid(raw, field);
}

function assertOptionalSlug(raw: unknown, field: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const parsed = slugSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', `${field} must be a valid slug`);
  }
  return parsed.data;
}

function assertRequiredSlug(raw: unknown, field: string): string {
  const parsed = slugSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', `${field} must be a valid slug`);
  }
  return parsed.data;
}

function assertOptionalDate(raw: unknown, field: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!ISO_DATE_RE.test(value)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', `${field} must be a YYYY-MM-DD date`);
  }
  return value;
}

function assertOptionalCurrency(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const value = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}$/.test(value) || !isValidIsoCurrency(value)) {
    throw new CrmDomainError(422, 'INVALID_CURRENCY', `Invalid ISO-4217 currency '${String(raw)}'`);
  }
  return value;
}

function assertOptionalInt(raw: unknown, field: string, min: number, max: number): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', `${field} must be an integer between ${min} and ${max}`);
  }
  return raw;
}

async function runWave12WarrantGated(
  runtime: CrmMcpWave12Runtime,
  ctx: ActorContext,
  toolName: string,
  warrantInput: { provided: boolean; rawToken: unknown },
  spec: {
    action: string;
    target: string;
    input: Record<string, unknown>;
    providerRef: (result: Record<string, unknown>) => string;
    onConsumedWarrantReplay?: (verified: {
      actionId: string;
      inputDigest: string;
    }) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null;
  },
  execute: (verified: { actionId: string; inputDigest: string }) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  let token = '';
  if (warrantInput.provided) {
    if (typeof warrantInput.rawToken !== 'string' || !warrantInput.rawToken.trim()) {
      throw new CrmDomainError(
        403,
        'INVALID_WARRANT',
        'Approval warrant token must be a non-empty string',
      );
    }
    token = warrantInput.rawToken.trim();
    if (token.length > 4096) {
      throw new CrmDomainError(
        403,
        'INVALID_WARRANT',
        'Approval warrant token exceeds maximum allowed length',
      );
    }
  }

  const { ledger } = runtime;
  if (!ledger) {
    throw new CrmDomainError(
      403,
      'LEDGER_REQUIRED',
      `Governed mutation '${toolName}' fails closed when Action Ledger is not configured`,
    );
  }

  const binding = buildWarrantBinding({
    action: spec.action,
    target: spec.target,
    subject: `org:${ctx.orgId}`,
    input: spec.input,
  });

  if (!token) {
    const day = new Date().toISOString().slice(0, 10);
    const decision = await ledger.propose({
      action: binding.action,
      target: binding.target,
      subject: binding.subject,
      input: binding.input,
      risk: 'high',
      idempotencyKey: `${binding.action}:${ctx.orgId}:${day}:${binding.inputDigest}`,
    });
    if (decision.status === 'pending_approval') {
      return {
        governed: 'pending_approval',
        actionId: decision.actionId,
        approvalUrl: decision.approvalUrl,
        next_action: `Approve in Action Ledger Cockpit or /governance, then re-invoke ${toolName} with warrant_token.`,
      };
    }
    if (decision.status === 'denied') {
      throw new CrmDomainError(403, 'ACTION_DENIED', `Action Ledger denied ${toolName}: ${decision.reason}`);
    }
    token = decision.warrantToken;
  }

  const verified = await ledger.verifyWarrant(token, binding.action, {
    target: binding.target,
    subject: binding.subject,
    inputDigest: binding.inputDigest,
  });
  if (!verified.valid || !verified.actionId) {
    if (
      verified.actionId &&
      verified.reason === 'Warrant already consumed' &&
      spec.onConsumedWarrantReplay
    ) {
      const replayed = await spec.onConsumedWarrantReplay({
        actionId: verified.actionId,
        inputDigest: binding.inputDigest,
      });
      if (replayed) {
        return {
          ...replayed,
          ledgerActionId: verified.actionId,
        };
      }
    }
    throw new CrmDomainError(403, 'INVALID_WARRANT', verified.reason ?? `Invalid warrant for ${toolName}`);
  }

  let result: Record<string, unknown>;
  try {
    result = await execute({ actionId: verified.actionId, inputDigest: binding.inputDigest });
  } catch (err) {
    await ledger.complete(verified.actionId, token, 'failed').catch(() => {});
    throw err;
  }
  const completion = await ledger.complete(
    verified.actionId,
    token,
    'succeeded',
    spec.providerRef(result),
  );
  return {
    ...result,
    ledgerActionId: verified.actionId,
    ledgerReceiptId: completion.receiptId,
  };
}

export async function handleWave12McpTool(
  runtime: CrmMcpWave12Runtime,
  ctx: ActorContext,
  name: string,
  args: Record<string, unknown>,
): Promise<McpToolDispatchResult> {
  if (!WAVE12_TOOL_NAMES.has(name)) {
    return { handled: false };
  }

  switch (name) {
    case 'crm_get_pipeline_stage_deals': {
      assertConfigured(runtime.getPipelineStageDeals, name);
      const pipeline_slug = assertRequiredSlug(args.pipeline_slug, 'pipeline_slug');
      const stage_slug = assertRequiredSlug(args.stage_slug, 'stage_slug');
      const limit = assertOptionalInt(args.limit, 'limit', 1, 200);
      const sort =
        args.sort === undefined
          ? undefined
          : args.sort === 'amount_desc' || args.sort === 'updated_desc'
            ? args.sort
            : (() => {
                throw new CrmDomainError(
                  422,
                  'INVALID_REQUEST',
                  "sort must be 'amount_desc' or 'updated_desc'",
                );
              })();
      const result = await runtime.getPipelineStageDeals(ctx, {
        pipeline_slug,
        stage_slug,
        limit,
        cursor: typeof args.cursor === 'string' && args.cursor.trim() ? args.cursor.trim() : undefined,
        sort,
        owner_id: typeof args.owner_id === 'string' && args.owner_id.trim() ? args.owner_id.trim() : undefined,
        q: typeof args.q === 'string' && args.q.trim() ? args.q.trim() : undefined,
        rotting_only: typeof args.rotting_only === 'boolean' ? args.rotting_only : undefined,
      });
      return { handled: true, result };
    }

    case 'crm_get_saas_metrics': {
      assertConfigured(runtime.getSaasMetrics, name);
      const start_date = assertOptionalDate(args.start_date, 'start_date');
      const end_date = assertOptionalDate(args.end_date, 'end_date');
      const currency = assertOptionalCurrency(args.currency);
      const cohort_grain =
        args.cohort_grain === undefined
          ? undefined
          : args.cohort_grain === 'month' || args.cohort_grain === 'quarter'
            ? args.cohort_grain
            : (() => {
                throw new CrmDomainError(
                  422,
                  'INVALID_REQUEST',
                  "cohort_grain must be 'month' or 'quarter'",
                );
              })();
      const result = await runtime.getSaasMetrics(ctx, {
        start_date,
        end_date,
        cohort_grain,
        currency,
      });
      return { handled: true, result };
    }

    case 'crm_list_subscriptions': {
      assertConfigured(runtime.listSubscriptions, name);
      const company_id = assertOptionalUuid(args.company_id, 'company_id');
      let status: SubscriptionStatus | undefined;
      if (args.status !== undefined) {
        const parsed = subscriptionStatusSchema.safeParse(args.status);
        if (!parsed.success) {
          throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid subscription status '${String(args.status)}'`);
        }
        status = parsed.data;
      }
      const currency = assertOptionalCurrency(args.currency);
      const renewing_within_days = assertOptionalInt(args.renewing_within_days, 'renewing_within_days', 0, 3650);
      const limit = assertOptionalInt(args.limit, 'limit', 1, 200);
      const cursor = typeof args.cursor === 'string' && args.cursor.trim() ? args.cursor.trim() : undefined;
      const result = await runtime.listSubscriptions(ctx, {
        company_id,
        status,
        currency,
        renewing_within_days,
        limit,
        cursor,
      });
      return { handled: true, result };
    }

    case 'crm_create_subscription': {
      assertCanMutate(ctx, name);
      assertConfigured(runtime.createSubscription, name);
      assertConfigured(runtime.prepareCreateSubscription, name);
      const warrantTokenProvided =
        Object.prototype.hasOwnProperty.call(args, 'warrant_token') &&
        args.warrant_token !== undefined;
      const { warrant_token: rawWarrantToken, ...createRaw } = args;
      const parsed = createSubscriptionRequestSchema.safeParse(createRaw);
      if (!parsed.success) {
        throw new CrmDomainError(
          422,
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
        );
      }
      await runtime.prepareCreateSubscription(ctx, parsed.data);
      const { createSubscription } = runtime;
      const result = await runWave12WarrantGated(
        runtime,
        ctx,
        name,
        { provided: warrantTokenProvided, rawToken: rawWarrantToken },
        {
          action: 'crm.create_subscription',
          target: `company:${parsed.data.company_id}`,
          input: {
            company_id: parsed.data.company_id,
            plan_name: parsed.data.plan_name,
            currency: parsed.data.currency,
            billing_interval: parsed.data.billing_interval,
            current_arr_cents: parsed.data.current_arr_cents,
            current_mrr_cents: parsed.data.current_mrr_cents,
            started_on: parsed.data.started_on,
            current_term_start: parsed.data.current_term_start,
            current_term_end: parsed.data.current_term_end,
            ...(parsed.data.external_contract_key
              ? { external_contract_key: parsed.data.external_contract_key }
              : {}),
          },
          providerRef: (out) => {
            const sub = out.subscription as { id?: string } | undefined;
            return sub?.id ? String(sub.id) : parsed.data.company_id;
          },
        },
        ({ actionId }) => createSubscription(ctx, parsed.data, { warrantActionId: actionId }),
      );
      return { handled: true, result };
    }

    case 'crm_list_record_merges': {
      assertConfigured(runtime.listRecordMerges, name);
      const object_slug = assertOptionalSlug(args.object_slug, 'object_slug');
      const record_id = assertOptionalUuid(args.record_id, 'record_id');
      let status: MergeSnapshotStatus | undefined;
      if (args.status !== undefined) {
        const parsed = mergeSnapshotStatusSchema.safeParse(args.status);
        if (!parsed.success) {
          throw new CrmDomainError(422, 'INVALID_REQUEST', "status must be 'applied' or 'undone'");
        }
        status = parsed.data;
      }
      const limit = assertOptionalInt(args.limit, 'limit', 1, 100);
      const result = await runtime.listRecordMerges(ctx, {
        object_slug,
        record_id,
        status,
        limit,
      });
      return { handled: true, result };
    }

    case 'crm_undo_record_merge': {
      assertCanMutate(ctx, name);
      assertConfigured(runtime.undoRecordMerge, name);
      assertConfigured(runtime.prepareUndoRecordMerge, name);
      const mergeId = assertUuid(args.merge_id, 'merge_id');
      const warrantTokenProvided =
        Object.prototype.hasOwnProperty.call(args, 'warrant_token') &&
        args.warrant_token !== undefined;
      const { merge_id: _ignoredId, warrant_token: rawWarrantToken, ...undoRaw } = args;
      const parsed = undoRecordMergeRequestSchema.safeParse(undoRaw);
      if (!parsed.success) {
        throw new CrmDomainError(
          422,
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
        );
      }
      const prepared = await runtime.prepareUndoRecordMerge(ctx, mergeId);
      const effectiveForce = Boolean(parsed.data.force || parsed.data.force_overwrite_modified);
      const { undoRecordMerge } = runtime;
      const result = await runWave12WarrantGated(
        runtime,
        ctx,
        name,
        { provided: warrantTokenProvided, rawToken: rawWarrantToken },
        {
          action: 'crm.record.merge_undo',
          target: `merge:${mergeId}`,
          input: {
            merge_id: mergeId,
            object_slug: prepared.object_slug,
            winner_id: prepared.winner_id,
            loser_id: prepared.loser_id,
            force: effectiveForce,
            reason: parsed.data.reason ?? null,
          },
          providerRef: () => mergeId,
          onConsumedWarrantReplay: prepared.replayConsumedWarrant
            ? ({ actionId, inputDigest }) =>
                prepared.replayConsumedWarrant!(actionId, inputDigest, {
                  force: effectiveForce,
                  reason: parsed.data.reason,
                })
            : undefined,
        },
        ({ actionId, inputDigest }) =>
          undoRecordMerge(ctx, mergeId, {
            reason: parsed.data.reason,
            force: effectiveForce,
            warrantActionId: actionId,
            warrantInputDigest: inputDigest,
          }),
      );
      return { handled: true, result };
    }

    case 'crm_update_list_attributes': {
      assertCanMutate(ctx, name);
      assertConfigured(runtime.updateListAttributes, name);
      if (ctx.role !== 'admin') {
        throw new CrmDomainError(
          403,
          'FORBIDDEN',
          'Admin role is required to update list attribute schemas',
        );
      }
      const slug = assertRequiredSlug(args.slug, 'slug');
      const { slug: _ignoredSlug, ...updateRaw } = args;
      const parsed = updateListSchemaRequestSchema.safeParse(updateRaw);
      if (!parsed.success) {
        throw new CrmDomainError(
          422,
          'VALIDATION_ERROR',
          parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
        );
      }
      const result = await runtime.updateListAttributes(ctx, slug, parsed.data);
      return { handled: true, result };
    }

    case 'crm_list_migration_jobs': {
      assertConfigured(runtime.listMigrationJobs, name);
      if (ctx.role !== 'admin') {
        throw new CrmDomainError(403, 'FORBIDDEN', 'Admin role is required to list migration jobs');
      }
      let status: MigrationV2JobStatus | undefined;
      if (args.status !== undefined) {
        const parsed = migrationV2JobStatusSchema.safeParse(args.status);
        if (!parsed.success) {
          throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid migration status '${String(args.status)}'`);
        }
        status = parsed.data;
      }
      const limit = assertOptionalInt(args.limit, 'limit', 1, 100);
      const result = await runtime.listMigrationJobs(ctx, { status, limit });
      return { handled: true, result };
    }

    case 'crm_get_migration_reconciliation': {
      assertConfigured(runtime.getMigrationReconciliation, name);
      if (ctx.role !== 'admin') {
        throw new CrmDomainError(
          403,
          'FORBIDDEN',
          'Admin role is required to view migration reconciliation reports',
        );
      }
      const jobId = assertUuid(args.job_id, 'job_id');
      const result = await runtime.getMigrationReconciliation(ctx, jobId);
      return { handled: true, result };
    }

    case 'crm_get_mailbox_reply_routing_status': {
      assertConfigured(runtime.getMailboxReplyRoutingStatus, name);
      const mailboxId = assertUuid(args.mailbox_id, 'mailbox_id');
      const result = await runtime.getMailboxReplyRoutingStatus(ctx, mailboxId);
      return { handled: true, result };
    }

    default:
      return { handled: false };
  }
}
