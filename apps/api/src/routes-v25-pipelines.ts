import { createHash } from 'node:crypto';
import type { Context, Hono } from 'hono';
import {
  applyReadFieldMask,
  askPipelineProposalSchema,
  assertObjectAccess,
  createPipelineRequestSchema,
  createPipelineStageRequestSchema,
  deletePipelineRequestSchema,
  deletePipelineStageRequestSchema,
  matchesRowScope,
  PIPELINE_STARTER_TEMPLATES,
  replacePipelineStagesRequestSchema,
  transferDealPipelineRequestSchema,
  updatePipelineRequestSchema,
  updatePipelineStageRequestSchema,
  type EffectiveRolePolicy,
} from '@archwayai/crm-contracts';
import {
  assertChannelPolicyAllowed,
  CrmDomainError,
  CrmPipelineAdminRepository,
  CrmRepository,
  CrmV23Repository,
  CrmWave6Repository,
  ORG_LEVEL_AUDIT_ID,
  type ActorContext,
  type DealPipelineTransfer,
  type PipelineRecord,
  type WorkspacePolicy,
} from '@archwayai/crm-db';
import { buildWarrantBinding, type ActionLedgerPort } from '@archwayai/crm-mcp';
import { mutateWithRecordEvent, type RecordEventEmitter } from './record-events.js';

type ApiVariables = {
  actor: ActorContext;
  scimScopes?: string[];
};

type ApiContext = Context<{ Variables: ApiVariables }>;

export type PipelineEventEmitter = RecordEventEmitter;

export interface V25PipelineRoutesDeps {
  repo: CrmRepository;
  pipelines: CrmPipelineAdminRepository;
  v23: CrmV23Repository;
  wave6: CrmWave6Repository;
  events: PipelineEventEmitter;
  ledger?: ActionLedgerPort;
  isLocalLedger?: boolean;
  resolveActorPolicy: (actor: ActorContext) => Promise<EffectiveRolePolicy>;
  isShadowAgent?: (actor: ActorContext) => boolean;
  invalidateOrgCache?: (orgId: string) => void;
}

interface VerifiedWarrant {
  actionId: string;
  warrantToken: string;
}

type WarrantGateOutcome =
  | { allowed: true; warrant: VerifiedWarrant }
  | { allowed: false; response: Response };

function isAgentActor(actor: ActorContext): boolean {
  return actor.actorKind === 'agent' || Boolean(actor.agentPrincipal);
}

function isAgentInShadowMode(
  actor: ActorContext,
  c: ApiContext,
  isShadowAgent?: (actor: ActorContext) => boolean,
): boolean {
  if (isShadowAgent?.(actor)) return true;
  if (actor.agentPrincipal?.autonomyRung === 'shadow_mode') return true;
  const rawPrincipal = (c.get as (key: string) => unknown)('agentPrincipal');
  if (rawPrincipal && typeof rawPrincipal === 'object') {
    const p = rawPrincipal as {
      shadow_mode?: unknown;
      autonomyRung?: unknown;
      autonomy_rung?: unknown;
    };
    if (p.shadow_mode === true || p.autonomyRung === 'shadow_mode' || p.autonomy_rung === 'shadow_mode') {
      return true;
    }
  }
  return false;
}

function extractWarrantToken(bodyToken: string | undefined, headerToken: string | undefined): string | undefined {
  const raw = bodyToken ?? headerToken;
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseOptionalBooleanQuery(raw: string | undefined): unknown {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return raw;
}

async function readJsonObject(c: ApiContext, opts: { allowEmpty?: boolean } = {}): Promise<Record<string, unknown>> {
  const text = await c.req.text();
  if (!text.trim()) {
    if (opts.allowEmpty) return {};
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'Request body must be a JSON object');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'Request body must be valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function titleFromSlug(slug: string): string {
  return slug
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function buildIdempotencyKey(orgId: string, action: string, target: string, payload: Record<string, unknown>): string {
  const digest = createHash('sha256')
    .update(JSON.stringify({ orgId, action, target, payload }))
    .digest('hex')
    .slice(0, 24);
  return `crm_v25_${action.replace(/[^a-z0-9]/gi, '_')}_${digest}`;
}

export function registerV25PipelineRoutes(
  app: Hono<{ Variables: ApiVariables }>,
  deps: V25PipelineRoutesDeps,
): void {
  const { repo, pipelines, v23, wave6, events, ledger, isLocalLedger, resolveActorPolicy, isShadowAgent, invalidateOrgCache } = deps;

  const enforcePipelineGovernance = async (
    actor: ActorContext,
    opts: { requireDeletion?: boolean } = {},
  ): Promise<{ wsPolicy: WorkspacePolicy; rbacPolicy: EffectiveRolePolicy }> => {
    const [wsPolicy, rbacPolicy] = await Promise.all([
      v23.getWorkspacePolicy(actor),
      resolveActorPolicy(actor),
    ]);
    assertChannelPolicyAllowed(wsPolicy, actor, 'data_model');
    if (opts.requireDeletion) {
      assertChannelPolicyAllowed(wsPolicy, actor, 'deletion');
    }
    assertObjectAccess(rbacPolicy, 'deal', 'update');
    return { wsPolicy, rbacPolicy };
  };

  const queueShadowProposal = async (
    c: ApiContext,
    actor: ActorContext,
    spec: {
      intent: string;
      risk: 'low' | 'standard' | 'high';
      headline: string;
      rationale: string;
      recordId?: string;
      dealId?: string | null;
      payload: Record<string, unknown>;
    },
  ): Promise<Response> => {
    const recordId = spec.recordId ?? ORG_LEVEL_AUDIT_ID;
    const proposal = await wave6.createAgentProposal(actor, {
      kind: 'stage_move',
      intent: spec.intent,
      confidenceBps: 9000,
      risk: spec.risk,
      status: 'pending',
      objectSlug: 'deal',
      recordId,
      dealId: spec.dealId ?? null,
      headline: spec.headline,
      rationale: spec.rationale,
      payload: spec.payload,
    });
    await events.emit(actor.orgId, 'crm_agent_proposal_created', {
      proposal_id: String(proposal.id),
      kind: 'stage_move',
      intent: spec.intent,
      risk: spec.risk,
      object_slug: 'deal',
      record_id: recordId,
      headline: spec.headline,
      created_by: actor.agentPrincipal?.slug ?? actor.actorId,
      occurred_at: new Date().toISOString(),
    });
    return c.json({ ok: true, shadow_queued: true, proposal }, 202);
  };

  const enforceAgentWarrant = async (
    c: ApiContext,
    actor: ActorContext,
    spec: {
      expectedAction: 'crm.manage_pipeline' | 'crm.manage_pipeline_stages' | 'crm.transfer_deal_pipeline';
      target: string;
      warrantToken: string | undefined;
      codeWhenMissing: string;
      codeWhenInvalid: string;
      codeWhenNoLedger: string;
      message: string;
      input: Record<string, unknown>;
      details?: Record<string, unknown>;
    },
  ): Promise<WarrantGateOutcome> => {
    const baseDetails = {
      ...(spec.details ?? {}),
      action: spec.expectedAction,
    };

    const binding = buildWarrantBinding({
      action: spec.expectedAction,
      target: spec.target,
      subject: `org:${actor.orgId}`,
      input: spec.input,
    });

    if (spec.warrantToken) {
      if (!ledger) {
        throw new CrmDomainError(
          403,
          spec.codeWhenNoLedger,
          'Archway Action Ledger must be configured to verify approval warrants for this agent action',
          { ...baseDetails, ledger_configured: false },
        );
      }
      const verified = await ledger.verifyWarrant(spec.warrantToken, binding.action, {
        target: binding.target,
        subject: binding.subject,
        inputDigest: binding.inputDigest,
      });
      if (!verified.valid || !verified.actionId) {
        throw new CrmDomainError(
          403,
          spec.codeWhenInvalid,
          verified.reason ?? spec.message,
          { ...baseDetails, reason: verified.reason ?? 'invalid_warrant' },
        );
      }
      return {
        allowed: true,
        warrant: { actionId: verified.actionId, warrantToken: spec.warrantToken },
      };
    }

    if (!ledger) {
      throw new CrmDomainError(
        403,
        spec.codeWhenNoLedger,
        spec.message,
        { ...baseDetails, ledger_configured: false, requires_warrant: true },
      );
    }

    const proposal = await ledger.propose({
      action: binding.action,
      target: binding.target,
      subject: binding.subject,
      input: binding.input,
      risk: 'high',
      idempotencyKey: buildIdempotencyKey(actor.orgId, binding.action, binding.target, binding.input),
    });

    if (proposal.status === 'denied') {
      throw new CrmDomainError(
        403,
        'ACTION_DENIED',
        proposal.reason || `Action '${spec.expectedAction}' denied by Action Ledger`,
        { ...baseDetails, actionId: proposal.actionId },
      );
    }

    if (proposal.status === 'pending_approval') {
      await events.emit(actor.orgId, 'crm_approval_requested', {
        kind: spec.expectedAction,
        target: spec.target,
        action_id: proposal.actionId,
        approval_url: proposal.approvalUrl,
        occurred_at: new Date().toISOString(),
      });
      return {
        allowed: false,
        response: c.json(
          {
            ok: false,
            governed: 'pending_approval' as const,
            actionId: proposal.actionId,
            approvalUrl: proposal.approvalUrl,
            error: {
              code: spec.codeWhenMissing,
              message: spec.message,
              details: {
                ...baseDetails,
                governed: 'pending_approval',
                actionId: proposal.actionId,
                approvalUrl: proposal.approvalUrl,
              },
            },
          },
          403,
        ),
      };
    }

    if (!proposal.warrantToken || !proposal.actionId) {
      throw new CrmDomainError(403, spec.codeWhenMissing, spec.message, baseDetails);
    }

    return {
      allowed: true,
      warrant: { actionId: proposal.actionId, warrantToken: proposal.warrantToken },
    };
  };

  const completeLedgerWarrant = async (
    warrant: VerifiedWarrant | null,
    providerRef: string,
    outcome: 'succeeded' | 'failed' | 'unknown' = 'succeeded',
  ): Promise<void> => {
    if (!warrant || !ledger) return;
    await ledger.complete(warrant.actionId, warrant.warrantToken, outcome, providerRef);
  };

  const runWithWarrantOutcome = async <T>(
    warrant: VerifiedWarrant | null,
    providerRef: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    try {
      const result = await fn();
      await completeLedgerWarrant(warrant, providerRef, 'succeeded');
      return result;
    } catch (err) {
      await completeLedgerWarrant(warrant, providerRef, 'unknown').catch(() => {});
      throw err;
    }
  };

  const emitPipelineUpdated = async (
    actor: ActorContext,
    payload: Record<string, unknown>,
  ): Promise<void> => {
    invalidateOrgCache?.(actor.orgId);
    await events.emit(actor.orgId, 'crm_pipeline_updated', {
      ...payload,
      actor_id: actor.actorId,
      actor_kind: actor.actorKind,
      occurred_at: new Date().toISOString(),
    });
  };

  // =========================================================================
  // 1. GET /v1/pipelines
  // =========================================================================
  app.get('/v1/pipelines', async (c) => {
    const actor = c.get('actor');
    const rbacPolicy = await resolveActorPolicy(actor);
    assertObjectAccess(rbacPolicy, 'deal', 'read');
    const includeArchivedRaw = c.req.query('include_archived');
    const includeArchived = includeArchivedRaw === 'true' || includeArchivedRaw === '1';
    const list = await pipelines.listPipelines(actor, { includeArchived });
    return c.json({
      ok: true,
      pipelines: list,
      starter_templates: PIPELINE_STARTER_TEMPLATES,
    });
  });

  // =========================================================================
  // 2. POST /v1/pipelines
  // =========================================================================
  app.post('/v1/pipelines', async (c) => {
    const actor = c.get('actor');
    const input = createPipelineRequestSchema.parse(await readJsonObject(c));
    await enforcePipelineGovernance(actor);

    if (isAgentActor(actor) && isAgentInShadowMode(actor, c, isShadowAgent)) {
      return queueShadowProposal(c, actor, {
        intent: 'pipeline_create',
        risk: 'standard',
        headline: `Create pipeline '${input.name}' (${input.slug})`,
        rationale: `Shadow-mode agent proposed creating pipeline '${input.slug}' with ${input.stages.length} stage(s).`,
        payload: { operation: 'create_pipeline', input },
      });
    }

    const pipeline = await pipelines.createPipeline(actor, input);
    await emitPipelineUpdated(actor, {
      action: 'create',
      pipeline_id: pipeline.id,
      pipeline_slug: pipeline.slug,
      stage_count: pipeline.stages.length,
    });
    return c.json({ ok: true, pipeline }, 201);
  });

  // =========================================================================
  // 3. GET /v1/pipelines/:slug
  // =========================================================================
  app.get('/v1/pipelines/:slug', async (c) => {
    const actor = c.get('actor');
    const rbacPolicy = await resolveActorPolicy(actor);
    assertObjectAccess(rbacPolicy, 'deal', 'read');
    const pipeline = await pipelines.getPipeline(actor, c.req.param('slug'));
    return c.json({ ok: true, pipeline });
  });

  // =========================================================================
  // 4. PATCH /v1/pipelines/:slug
  // =========================================================================
  app.patch('/v1/pipelines/:slug', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const input = updatePipelineRequestSchema.parse(await readJsonObject(c));
    await enforcePipelineGovernance(actor);

    if (isAgentActor(actor) && isAgentInShadowMode(actor, c, isShadowAgent)) {
      return queueShadowProposal(c, actor, {
        intent: 'pipeline_update',
        risk: 'standard',
        headline: `Update pipeline '${slug}'`,
        rationale: `Shadow-mode agent proposed updating metadata on pipeline '${slug}'.`,
        payload: { operation: 'update_pipeline', pipeline_slug: slug, patch: input },
      });
    }

    const pipeline = await pipelines.updatePipeline(actor, slug, input);
    await emitPipelineUpdated(actor, {
      action: 'update',
      pipeline_id: pipeline.id,
      pipeline_slug: pipeline.slug,
    });
    return c.json({ ok: true, pipeline });
  });

  // =========================================================================
  // 5. POST /v1/pipelines/:slug/set-default
  // =========================================================================
  app.post('/v1/pipelines/:slug/set-default', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    await enforcePipelineGovernance(actor);

    if (isAgentActor(actor) && isAgentInShadowMode(actor, c, isShadowAgent)) {
      return queueShadowProposal(c, actor, {
        intent: 'pipeline_set_default',
        risk: 'standard',
        headline: `Set default pipeline to '${slug}'`,
        rationale: `Shadow-mode agent proposed making pipeline '${slug}' the workspace default.`,
        payload: { operation: 'set_default_pipeline', pipeline_slug: slug },
      });
    }

    const pipeline = await pipelines.setDefaultPipeline(actor, slug);
    await emitPipelineUpdated(actor, {
      action: 'set_default',
      pipeline_id: pipeline.id,
      pipeline_slug: pipeline.slug,
    });
    return c.json({ ok: true, pipeline });
  });

  // =========================================================================
  // 6. DELETE /v1/pipelines/:slug
  // =========================================================================
  app.delete('/v1/pipelines/:slug', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const body = await readJsonObject(c, { allowEmpty: true });
    const merged: Record<string, unknown> = { ...body };
    const dryRunQ = parseOptionalBooleanQuery(c.req.query('dry_run'));
    if (dryRunQ !== undefined) merged.dry_run = dryRunQ;
    const modeQ = c.req.query('mode');
    if (modeQ !== undefined && modeQ !== '') merged.mode = modeQ;
    const migPipQ = c.req.query('migrate_to_pipeline_slug');
    if (migPipQ !== undefined && migPipQ !== '') merged.migrate_to_pipeline_slug = migPipQ;
    const migStageQ = c.req.query('migrate_to_stage_slug');
    if (migStageQ !== undefined && migStageQ !== '') merged.migrate_to_stage_slug = migStageQ;

    const input = deletePipelineRequestSchema.parse(merged);
    await enforcePipelineGovernance(actor, { requireDeletion: true });

    if (input.dry_run) {
      const preview = await pipelines.archiveOrDeletePipeline(actor, slug, { ...input, dry_run: true });
      return c.json({ ok: true, ...preview });
    }

    let verifiedWarrant: VerifiedWarrant | null = null;
    if (isAgentActor(actor)) {
      if (isAgentInShadowMode(actor, c, isShadowAgent)) {
        const { warrant_token: _ignored, ...safeInput } = input;
        return queueShadowProposal(c, actor, {
          intent: 'pipeline_delete',
          risk: 'high',
          headline: `${input.mode === 'delete' ? 'Delete' : 'Archive'} pipeline '${slug}'`,
          rationale: `Shadow-mode agent proposed ${input.mode} on pipeline '${slug}'.`,
          payload: { operation: 'delete_pipeline', pipeline_slug: slug, input: safeInput },
        });
      }

      const warrantToken = extractWarrantToken(input.warrant_token, c.req.header('x-archway-warrant'));
      const gate = await enforceAgentWarrant(c, actor, {
        expectedAction: 'crm.manage_pipeline',
        target: `pipeline:${slug}`,
        warrantToken,
        codeWhenMissing: 'APPROVAL_REQUIRED',
        codeWhenInvalid: 'INVALID_WARRANT',
        codeWhenNoLedger: 'LEDGER_REQUIRED',
        message: `Agent ${input.mode} of pipeline '${slug}' requires a verified Action Ledger approval warrant`,
        input: {
          pipeline_slug: slug,
          mode: input.mode,
          migrate_to_pipeline_slug: input.migrate_to_pipeline_slug ?? null,
          migrate_to_stage_slug: input.migrate_to_stage_slug ?? null,
        },
        details: { pipeline_slug: slug, mode: input.mode },
      });
      if (!gate.allowed) return gate.response;
      verifiedWarrant = gate.warrant;
    }

    const out = await runWithWarrantOutcome(verifiedWarrant, slug, () =>
      pipelines.archiveOrDeletePipeline(actor, slug, input),
    );
    await emitPipelineUpdated(actor, {
      action: input.mode,
      pipeline_slug: slug,
      ...('migrated_deals' in out ? { migrated_deals: out.migrated_deals } : {}),
    });
    return c.json({ ok: true, ...out });
  });

  // =========================================================================
  // 7. POST /v1/pipelines/:slug/stages
  // =========================================================================
  app.post('/v1/pipelines/:slug/stages', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const input = createPipelineStageRequestSchema.parse(await readJsonObject(c));
    await enforcePipelineGovernance(actor);

    if (isAgentActor(actor) && isAgentInShadowMode(actor, c, isShadowAgent)) {
      return queueShadowProposal(c, actor, {
        intent: 'pipeline_stage_create',
        risk: 'standard',
        headline: `Add stage '${input.name}' to pipeline '${slug}'`,
        rationale: `Shadow-mode agent proposed adding stage '${input.slug}' to pipeline '${slug}'.`,
        payload: { operation: 'create_stage', pipeline_slug: slug, stage: input },
      });
    }

    const pipeline = await pipelines.createStage(actor, slug, input);
    await emitPipelineUpdated(actor, {
      action: 'stage_create',
      pipeline_id: pipeline.id,
      pipeline_slug: pipeline.slug,
      stage_slug: input.slug,
    });
    return c.json({ ok: true, pipeline }, 201);
  });

  // =========================================================================
  // 8. PUT /v1/pipelines/:slug/stages
  // =========================================================================
  app.put('/v1/pipelines/:slug/stages', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const input = replacePipelineStagesRequestSchema.parse(await readJsonObject(c));
    const { wsPolicy } = await enforcePipelineGovernance(actor);

    const preview = await pipelines.inspectReplaceStages(actor, slug, input);
    if (input.dry_run) {
      return c.json({ ok: true, ...preview });
    }

    if (preview.removed_stages.length > 0) {
      assertChannelPolicyAllowed(wsPolicy, actor, 'deletion');
    }

    const needsWarrant =
      preview.removed_stages.length > 0 ||
      preview.total_deals_to_migrate > 0 ||
      preview.weakened_stages.length > 0;

    let verifiedWarrant: VerifiedWarrant | null = null;
    if (isAgentActor(actor)) {
      if (isAgentInShadowMode(actor, c, isShadowAgent)) {
        const { warrant_token: _ignored, ...safeInput } = input;
        return queueShadowProposal(c, actor, {
          intent: 'pipeline_stages_replace',
          risk: needsWarrant ? 'high' : 'standard',
          headline: `Replace stages on pipeline '${slug}'`,
          rationale: `Shadow-mode agent proposed replacing stages on pipeline '${slug}' (${input.stages.length} stage(s), ${preview.removed_stages.length} removed, ${preview.weakened_stages.length} weakened).`,
          payload: { operation: 'replace_stages', pipeline_slug: slug, input: safeInput, preview },
        });
      }

      if (needsWarrant) {
        const warrantToken = extractWarrantToken(input.warrant_token, c.req.header('x-archway-warrant'));
        const onlyWeakening =
          preview.weakened_stages.length > 0 &&
          preview.removed_stages.length === 0 &&
          preview.total_deals_to_migrate === 0;
        const gate = await enforceAgentWarrant(c, actor, {
          expectedAction: 'crm.manage_pipeline_stages',
          target: `pipeline:${slug}:stages`,
          warrantToken,
          codeWhenMissing: onlyWeakening ? 'STAGE_GATE_WEAKENING_APPROVAL_REQUIRED' : 'APPROVAL_REQUIRED',
          codeWhenInvalid: onlyWeakening ? 'STAGE_GATE_WEAKENING_APPROVAL_REQUIRED' : 'INVALID_WARRANT',
          codeWhenNoLedger: onlyWeakening ? 'STAGE_GATE_WEAKENING_APPROVAL_REQUIRED' : 'LEDGER_REQUIRED',
          message: `Replacing stages on pipeline '${slug}' removes stages, migrates deals, or weakens stage gates and requires a verified Action Ledger approval warrant`,
          input: {
            pipeline_slug: slug,
            stages: input.stages,
            migrate_removed_to: input.migrate_removed_to ?? null,
            removed_stages: preview.removed_stages,
            weakened_stages: preview.weakened_stages,
            total_deals_to_migrate: preview.total_deals_to_migrate,
          },
          details: {
            pipeline_slug: slug,
            removed_stages: preview.removed_stages,
            weakened_stages: preview.weakened_stages,
            total_deals_to_migrate: preview.total_deals_to_migrate,
          },
        });
        if (!gate.allowed) return gate.response;
        verifiedWarrant = gate.warrant;
      }
    }

    const replaceGuard =
      isAgentActor(actor) && !verifiedWarrant
        ? { requireNoWeakening: true, requireNoRemovals: true, requireNoDealMigration: true }
        : undefined;
    const out = await runWithWarrantOutcome(verifiedWarrant, slug, () =>
      pipelines.replaceStages(actor, slug, input, replaceGuard),
    );
    await emitPipelineUpdated(actor, {
      action: 'stages_replace',
      pipeline_slug: slug,
      ...('pipeline' in out ? { pipeline_id: out.pipeline.id, migrated_deals: out.migrated_deals, removed_stages: out.removed_stages } : {}),
    });
    return c.json({ ok: true, ...out });
  });

  // =========================================================================
  // 9. PATCH /v1/pipelines/:slug/stages/:stageSlug
  // =========================================================================
  app.patch('/v1/pipelines/:slug/stages/:stageSlug', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const stageSlug = c.req.param('stageSlug');
    const input = updatePipelineStageRequestSchema.parse(await readJsonObject(c));
    await enforcePipelineGovernance(actor);

    const { weakening } = await pipelines.inspectStageUpdateWeakening(actor, slug, stageSlug, input);

    let verifiedWarrant: VerifiedWarrant | null = null;
    if (isAgentActor(actor)) {
      if (isAgentInShadowMode(actor, c, isShadowAgent)) {
        const { warrant_token: _ignored, ...safeInput } = input;
        return queueShadowProposal(c, actor, {
          intent: 'pipeline_stage_update',
          risk: weakening.weakened ? 'high' : 'standard',
          headline: `Update stage '${stageSlug}' in pipeline '${slug}'`,
          rationale: weakening.weakened
            ? `Shadow-mode agent proposed stage update that weakens stage gates: ${weakening.reasons.join('; ')}`
            : `Shadow-mode agent proposed updating stage '${stageSlug}' in pipeline '${slug}'.`,
          payload: {
            operation: 'update_stage',
            pipeline_slug: slug,
            stage_slug: stageSlug,
            patch: safeInput,
            weakening,
          },
        });
      }

      if (weakening.weakened) {
        const warrantToken = extractWarrantToken(input.warrant_token, c.req.header('x-archway-warrant'));
        const gate = await enforceAgentWarrant(c, actor, {
          expectedAction: 'crm.manage_pipeline_stages',
          target: `pipeline:${slug}:stage:${stageSlug}`,
          warrantToken,
          codeWhenMissing: 'STAGE_GATE_WEAKENING_APPROVAL_REQUIRED',
          codeWhenInvalid: 'STAGE_GATE_WEAKENING_APPROVAL_REQUIRED',
          codeWhenNoLedger: 'STAGE_GATE_WEAKENING_APPROVAL_REQUIRED',
          message: `Updating stage '${stageSlug}' in pipeline '${slug}' weakens existing stage-gate controls (${weakening.reasons.join('; ')}) and requires a verified Action Ledger approval warrant`,
          input: {
            pipeline_slug: slug,
            stage_slug: stageSlug,
            patch: {
              ...(input.name !== undefined ? { name: input.name } : {}),
              ...(input.stage_category !== undefined ? { stage_category: input.stage_category } : {}),
              ...(input.stage_gate !== undefined ? { stage_gate: input.stage_gate } : {}),
            },
            reasons: weakening.reasons,
          },
          details: {
            pipeline_slug: slug,
            stage_slug: stageSlug,
            reasons: weakening.reasons,
            weakening,
          },
        });
        if (!gate.allowed) return gate.response;
        verifiedWarrant = gate.warrant;
      }
    }

    const stageGuard = isAgentActor(actor) && !verifiedWarrant ? { requireNoWeakening: true } : undefined;
    const out = await runWithWarrantOutcome(verifiedWarrant, `${slug}:${stageSlug}`, () =>
      pipelines.updateStage(actor, slug, stageSlug, input, stageGuard),
    );
    await emitPipelineUpdated(actor, {
      action: 'stage_update',
      pipeline_id: out.pipeline.id,
      pipeline_slug: out.pipeline.slug,
      stage_slug: stageSlug,
      weakened: out.weakening.weakened,
    });
    return c.json({ ok: true, pipeline: out.pipeline, weakening: out.weakening });
  });

  // =========================================================================
  // 10. DELETE /v1/pipelines/:slug/stages/:stageSlug
  // =========================================================================
  app.delete('/v1/pipelines/:slug/stages/:stageSlug', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const stageSlug = c.req.param('stageSlug');
    const body = await readJsonObject(c, { allowEmpty: true });
    const merged: Record<string, unknown> = { ...body };
    const dryRunQ = parseOptionalBooleanQuery(c.req.query('dry_run'));
    if (dryRunQ !== undefined) merged.dry_run = dryRunQ;
    const migStageQ = c.req.query('migrate_to_stage_slug');
    if (migStageQ !== undefined && migStageQ !== '') merged.migrate_to_stage_slug = migStageQ;

    const input = deletePipelineStageRequestSchema.parse(merged);
    await enforcePipelineGovernance(actor, { requireDeletion: true });

    if (input.dry_run) {
      const preview = await pipelines.deleteStage(actor, slug, stageSlug, { ...input, dry_run: true });
      return c.json({ ok: true, ...preview });
    }

    let verifiedWarrant: VerifiedWarrant | null = null;
    if (isAgentActor(actor)) {
      if (isAgentInShadowMode(actor, c, isShadowAgent)) {
        const { warrant_token: _ignored, ...safeInput } = input;
        return queueShadowProposal(c, actor, {
          intent: 'pipeline_stage_delete',
          risk: 'high',
          headline: `Delete stage '${stageSlug}' from pipeline '${slug}'`,
          rationale: `Shadow-mode agent proposed deleting stage '${stageSlug}' from pipeline '${slug}'.`,
          payload: {
            operation: 'delete_stage',
            pipeline_slug: slug,
            stage_slug: stageSlug,
            input: safeInput,
          },
        });
      }

      const warrantToken = extractWarrantToken(input.warrant_token, c.req.header('x-archway-warrant'));
      const gate = await enforceAgentWarrant(c, actor, {
        expectedAction: 'crm.manage_pipeline_stages',
        target: `pipeline:${slug}:stage:${stageSlug}`,
        warrantToken,
        codeWhenMissing: 'APPROVAL_REQUIRED',
        codeWhenInvalid: 'INVALID_WARRANT',
        codeWhenNoLedger: 'LEDGER_REQUIRED',
        message: `Agent deletion of stage '${stageSlug}' from pipeline '${slug}' requires a verified Action Ledger approval warrant`,
        input: {
          pipeline_slug: slug,
          stage_slug: stageSlug,
          migrate_to_stage_slug: input.migrate_to_stage_slug ?? null,
        },
        details: { pipeline_slug: slug, stage_slug: stageSlug },
      });
      if (!gate.allowed) return gate.response;
      verifiedWarrant = gate.warrant;
    }

    const out = await runWithWarrantOutcome(verifiedWarrant, `${slug}:${stageSlug}`, () =>
      pipelines.deleteStage(actor, slug, stageSlug, input),
    );
    await emitPipelineUpdated(actor, {
      action: 'stage_delete',
      pipeline_slug: slug,
      deleted_stage_slug: stageSlug,
      ...('pipeline' in out ? { pipeline_id: out.pipeline.id, migrated_deals: out.migrated_deals } : {}),
    });
    return c.json({ ok: true, ...out });
  });

  // =========================================================================
  // 11. POST /v1/deals/:id/transfer-pipeline
  // =========================================================================
  app.post('/v1/deals/:id/transfer-pipeline', async (c) => {
    const actor = c.get('actor');
    const dealId = c.req.param('id');
    const input = transferDealPipelineRequestSchema.parse(await readJsonObject(c));

    const rbacPolicy = await resolveActorPolicy(actor);
    assertObjectAccess(rbacPolicy, 'deal', 'update');

    const { record: deal } = await repo.getRecord(actor, 'deal', dealId);
    if (!matchesRowScope(deal, rbacPolicy, 'deal', actor.actorId, actor.teamIds ?? [])) {
      throw new CrmDomainError(403, 'RBAC_ROW_FORBIDDEN', `Role policy restricts transferring deal '${dealId}'`);
    }

    if (isAgentActor(actor) && isAgentInShadowMode(actor, c, isShadowAgent)) {
      return queueShadowProposal(c, actor, {
        intent: 'deal_transfer_pipeline',
        risk: 'high',
        headline: `Transfer deal '${String(deal.title ?? dealId)}' to ${input.pipeline_slug}/${input.stage_slug}`,
        rationale: `Shadow-mode agent proposed moving deal from ${String(deal.pipeline_slug ?? 'default')}/${String(deal.stage_slug ?? '')} to ${input.pipeline_slug}/${input.stage_slug}.`,
        recordId: dealId,
        dealId,
        payload: {
          operation: 'transfer_deal_pipeline',
          deal_id: dealId,
          from_pipeline_slug: String(deal.pipeline_slug ?? ''),
          from_stage_slug: String(deal.stage_slug ?? ''),
          pipeline_slug: input.pipeline_slug,
          stage_slug: input.stage_slug,
          notes: input.notes ?? null,
        },
      });
    }

    const warrantToken = extractWarrantToken(input.warrant_token, c.req.header('x-archway-warrant'));
    let hasApprovalWarrant = false;
    let verifiedWarrant: VerifiedWarrant | null = null;

    const transferBinding = buildWarrantBinding({
      action: 'crm.transfer_deal_pipeline',
      target: `deal:${dealId}`,
      subject: `org:${actor.orgId}`,
      input: {
        deal_id: dealId,
        pipeline_slug: input.pipeline_slug,
        stage_slug: input.stage_slug,
        notes: input.notes ?? null,
      },
    });

    if (isAgentActor(actor)) {
      const targetPip = await pipelines.getPipeline(actor, input.pipeline_slug);
      if (targetPip.archived_at) {
        throw new CrmDomainError(404, 'TARGET_STAGE_NOT_FOUND', `Active pipeline '${input.pipeline_slug}' not found`);
      }
      const targetStage = targetPip.stages.find((s) => s.slug === input.stage_slug);
      if (!targetStage) {
        throw new CrmDomainError(
          404,
          'TARGET_STAGE_NOT_FOUND',
          `Active pipeline '${input.pipeline_slug}' / stage '${input.stage_slug}' not found`,
        );
      }
      const needsApproval = Boolean(targetStage.stage_gate_json?.requires_approval) || targetStage.stage_category === 'won';
      if (needsApproval) {
        const gate = await enforceAgentWarrant(c, actor, {
          expectedAction: 'crm.transfer_deal_pipeline',
          target: transferBinding.target,
          warrantToken,
          codeWhenMissing: 'APPROVAL_REQUIRED',
          codeWhenInvalid: 'INVALID_WARRANT',
          codeWhenNoLedger: 'LEDGER_REQUIRED',
          message: `Transferring deal '${dealId}' into '${input.pipeline_slug}/${input.stage_slug}' requires a verified Action Ledger approval warrant`,
          input: transferBinding.input,
          details: {
            deal_id: dealId,
            pipeline_slug: input.pipeline_slug,
            stage_slug: input.stage_slug,
            requires_approval: true,
          },
        });
        if (!gate.allowed) return gate.response;
        hasApprovalWarrant = true;
        verifiedWarrant = gate.warrant;
      }
    } else if (warrantToken) {
      if (!ledger) {
        throw new CrmDomainError(
          403,
          'LEDGER_REQUIRED',
          'Archway Action Ledger must be configured to verify transfer approval warrants',
          { action: 'crm.transfer_deal_pipeline', deal_id: dealId },
        );
      }
      const verified = await ledger.verifyWarrant(warrantToken, transferBinding.action, {
        target: transferBinding.target,
        subject: transferBinding.subject,
        inputDigest: transferBinding.inputDigest,
      });
      if (!verified.valid || !verified.actionId) {
        throw new CrmDomainError(
          403,
          'INVALID_WARRANT',
          verified.reason ?? 'Invalid or expired Action Ledger warrant for crm.transfer_deal_pipeline',
          { action: 'crm.transfer_deal_pipeline', deal_id: dealId },
        );
      }
      hasApprovalWarrant = true;
      verifiedWarrant = { actionId: verified.actionId, warrantToken };
    } else if (isLocalLedger && ledger && actor.role === 'admin') {
      const targetPip = await pipelines.getPipeline(actor, input.pipeline_slug).catch(() => null);
      const targetStage = targetPip && !targetPip.archived_at
        ? targetPip.stages.find((s) => s.slug === input.stage_slug)
        : undefined;
      const needsApproval = Boolean(targetStage?.stage_gate_json?.requires_approval) || targetStage?.stage_category === 'won';
      if (needsApproval) {
        const proposal = await ledger.propose({
          action: transferBinding.action,
          target: transferBinding.target,
          subject: transferBinding.subject,
          input: transferBinding.input,
          risk: 'high',
          idempotencyKey: buildIdempotencyKey(actor.orgId, transferBinding.action, transferBinding.target, transferBinding.input),
        });
        if (proposal.status === 'approved') {
          const verified = await ledger.verifyWarrant(proposal.warrantToken, transferBinding.action, {
            target: transferBinding.target,
            subject: transferBinding.subject,
            inputDigest: transferBinding.inputDigest,
          });
          if (verified.valid && verified.actionId) {
            hasApprovalWarrant = true;
            verifiedWarrant = { actionId: verified.actionId, warrantToken: proposal.warrantToken };
          }
        }
      }
    }

    const out = await mutateWithRecordEvent<DealPipelineTransfer>(events, actor.orgId, 'crm_record_updated',
      beforeCommit => runWithWarrantOutcome(verifiedWarrant, dealId, () =>
        pipelines.transferDealPipeline(actor, dealId, input.pipeline_slug, input.stage_slug, {
          hasApprovalWarrant,
          notes: input.notes,
          beforeCommit: verifiedWarrant ? undefined : beforeCommit,
        }),
      ),
      transfer => ({
        object_slug: 'deal',
        record_id: dealId,
        action: 'transfer_pipeline',
        from_pipeline_slug: transfer.from_pipeline_slug,
        from_stage_slug: transfer.from_stage_slug,
        to_pipeline_slug: transfer.to_pipeline_slug,
        to_stage_slug: transfer.to_stage_slug,
        occurred_at: new Date().toISOString(),
      }),
    );

    return c.json({
      ok: true,
      ...out,
      deal: applyReadFieldMask(out.deal, rbacPolicy, 'deal'),
    });
  });

  // =========================================================================
  // 12. POST /v1/agent/ask/apply-pipeline
  // =========================================================================
  app.post('/v1/agent/ask/apply-pipeline', async (c) => {
    const actor = c.get('actor');
    const rawBody = await readJsonObject(c);
    let bodyWarrantToken: string | undefined;
    let proposalBody: Record<string, unknown> = rawBody;
    if ('warrant_token' in rawBody) {
      const { warrant_token, ...rest } = rawBody;
      if (warrant_token !== undefined) {
        if (typeof warrant_token !== 'string' || warrant_token.length < 8 || warrant_token.length > 4096) {
          throw new CrmDomainError(
            422,
            'INVALID_REQUEST',
            'warrant_token must be a string between 8 and 4096 characters',
          );
        }
        bodyWarrantToken = warrant_token;
      }
      proposalBody = rest;
    }

    const input = askPipelineProposalSchema.parse(proposalBody);
    const { wsPolicy } = await enforcePipelineGovernance(actor);
    const warrantToken = extractWarrantToken(bodyWarrantToken, c.req.header('x-archway-warrant'));

    if (isAgentActor(actor) && isAgentInShadowMode(actor, c, isShadowAgent)) {
      return queueShadowProposal(c, actor, {
        intent: 'pipeline_ask_apply',
        risk: input.action === 'reorder_stages' || input.action === 'update_stage' ? 'high' : 'standard',
        headline: `Apply Ask pipeline proposal (${input.action}) on '${input.pipeline_slug}'`,
        rationale: input.rationale ?? `Shadow-mode agent proposed '${input.action}' on pipeline '${input.pipeline_slug}'.`,
        payload: { operation: 'ask_apply_pipeline', proposal: input },
      });
    }

    let verifiedWarrant: VerifiedWarrant | null = null;
    let pipeline: PipelineRecord;

    switch (input.action) {
      case 'create_pipeline': {
        const createInput = createPipelineRequestSchema.parse({
          slug: input.pipeline_slug,
          name: input.pipeline_name ?? titleFromSlug(input.pipeline_slug),
          ...(input.description !== undefined ? { description: input.description } : {}),
          currency: input.currency ?? 'USD',
          is_default: input.is_default ?? false,
          stages: input.stages ?? [],
        });
        pipeline = await pipelines.createPipeline(actor, createInput);
        break;
      }

      case 'add_stage': {
        if (!input.stage) {
          throw new CrmDomainError(422, 'INVALID_REQUEST', "Ask pipeline action 'add_stage' requires a 'stage' definition");
        }
        pipeline = await pipelines.createStage(actor, input.pipeline_slug, input.stage);
        break;
      }

      case 'update_stage': {
        if (!input.stage) {
          throw new CrmDomainError(422, 'INVALID_REQUEST', "Ask pipeline action 'update_stage' requires a 'stage' definition");
        }
        const stagePatch = updatePipelineStageRequestSchema.parse({
          name: input.stage.name,
          ...(input.stage.position !== undefined ? { position: input.stage.position } : {}),
          probability_bps: input.stage.probability_bps,
          stage_category: input.stage.stage_category,
          ...(input.stage.rotting_days !== undefined ? { rotting_days: input.stage.rotting_days } : {}),
          ...(input.stage.stage_gate !== undefined ? { stage_gate: input.stage.stage_gate } : {}),
        });
        const { weakening } = await pipelines.inspectStageUpdateWeakening(
          actor,
          input.pipeline_slug,
          input.stage.slug,
          stagePatch,
        );
        if (isAgentActor(actor) && weakening.weakened) {
          const gate = await enforceAgentWarrant(c, actor, {
            expectedAction: 'crm.manage_pipeline_stages',
            target: `pipeline:${input.pipeline_slug}:stage:${input.stage.slug}`,
            warrantToken,
            codeWhenMissing: 'STAGE_GATE_WEAKENING_APPROVAL_REQUIRED',
            codeWhenInvalid: 'STAGE_GATE_WEAKENING_APPROVAL_REQUIRED',
            codeWhenNoLedger: 'STAGE_GATE_WEAKENING_APPROVAL_REQUIRED',
            message: `Applying Ask stage update on '${input.pipeline_slug}/${input.stage.slug}' weakens stage gates (${weakening.reasons.join('; ')}) and requires a verified Action Ledger approval warrant`,
            input: {
              pipeline_slug: input.pipeline_slug,
              stage_slug: input.stage.slug,
              patch: stagePatch,
              reasons: weakening.reasons,
            },
            details: {
              pipeline_slug: input.pipeline_slug,
              stage_slug: input.stage.slug,
              reasons: weakening.reasons,
              weakening,
            },
          });
          if (!gate.allowed) return gate.response;
          verifiedWarrant = gate.warrant;
        }
        const askStageGuard = isAgentActor(actor) && !verifiedWarrant ? { requireNoWeakening: true } : undefined;
        const updated = await runWithWarrantOutcome(
          verifiedWarrant,
          `${input.pipeline_slug}:${input.stage.slug}`,
          () => pipelines.updateStage(actor, input.pipeline_slug, input.stage!.slug, stagePatch, askStageGuard),
        );
        pipeline = updated.pipeline;
        break;
      }

      case 'reorder_stages': {
        const replaceInput = replacePipelineStagesRequestSchema.parse({
          stages: input.stages ?? [],
          dry_run: false,
        });
        const preview = await pipelines.inspectReplaceStages(actor, input.pipeline_slug, replaceInput);
        if (preview.removed_stages.length > 0) {
          assertChannelPolicyAllowed(wsPolicy, actor, 'deletion');
        }
        if (isAgentActor(actor)) {
          const hasWeakening = preview.weakened_stages.length > 0;
          const gate = await enforceAgentWarrant(c, actor, {
            expectedAction: 'crm.manage_pipeline_stages',
            target: `pipeline:${input.pipeline_slug}:stages`,
            warrantToken,
            codeWhenMissing: hasWeakening ? 'STAGE_GATE_WEAKENING_APPROVAL_REQUIRED' : 'APPROVAL_REQUIRED',
            codeWhenInvalid: hasWeakening ? 'STAGE_GATE_WEAKENING_APPROVAL_REQUIRED' : 'INVALID_WARRANT',
            codeWhenNoLedger: hasWeakening ? 'STAGE_GATE_WEAKENING_APPROVAL_REQUIRED' : 'LEDGER_REQUIRED',
            message: `Reordering or replacing stages on pipeline '${input.pipeline_slug}' by an agent requires a verified Action Ledger approval warrant`,
            input: {
              pipeline_slug: input.pipeline_slug,
              stages: replaceInput.stages,
              removed_stages: preview.removed_stages,
              weakened_stages: preview.weakened_stages,
              total_deals_to_migrate: preview.total_deals_to_migrate,
            },
            details: {
              pipeline_slug: input.pipeline_slug,
              removed_stages: preview.removed_stages,
              weakened_stages: preview.weakened_stages,
              total_deals_to_migrate: preview.total_deals_to_migrate,
            },
          });
          if (!gate.allowed) return gate.response;
          verifiedWarrant = gate.warrant;
        }
        const replaced = await runWithWarrantOutcome(verifiedWarrant, input.pipeline_slug, () =>
          pipelines.replaceStages(actor, input.pipeline_slug, replaceInput),
        );
        if ('dry_run' in replaced) {
          throw new CrmDomainError(500, 'INTERNAL_ERROR', 'Unexpected dry_run result when applying pipeline reorder');
        }
        pipeline = replaced.pipeline;
        break;
      }
    }

    await emitPipelineUpdated(actor, {
      action: input.action,
      pipeline_id: pipeline.id,
      pipeline_slug: pipeline.slug,
      source: 'ask',
    });

    return c.json({ ok: true, applied: true, pipeline });
  });
}
