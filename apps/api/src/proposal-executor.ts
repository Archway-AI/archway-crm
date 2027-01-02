import {
  assertObjectAccess,
  classifyReplyRequestSchema,
  getObjectRule,
  type EffectiveRolePolicy,
} from '@archwayai/crm-contracts';
import {
  CrmDomainError,
  withOrgReadQuery,
  type ActorContext,
  type CreateAgentProposalInput,
  type CrmRepository,
  type CrmWave6Repository,
} from '@archwayai/crm-db';
import {
  classifyMailSendError,
  MailPolicyError,
  resolveOutboundRecordReplyTo,
  transportSupportsProviderIdempotency,
  type TransactionalMailTransport,
} from '@archwayai/crm-mail';
import type { AskProposedAction } from '@archwayai/crm-workers';
import { classifyMailDeliveryResult, type ClassifiedMailDelivery } from './delivery-status.js';
import type { ProposalApproval } from './proposal-reply.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const SLUG_RE = /^[a-z][a-z0-9_]{0,63}$/;

export interface ProposalExecutorDeps {
  repo: CrmRepository;
  wave6: CrmWave6Repository;
  mailTransport: TransactionalMailTransport;
  mailFrom: string;
  replyToDomain?: string | null;
  allowArchwayHostedReplyDomain?: boolean;
  replySigningSecret: string;
  shadowEnabled?: boolean;
  resolveActorPolicy: (actor: ActorContext) => Promise<EffectiveRolePolicy>;
  emitEvent: (orgId: string, eventName: string, properties: Record<string, unknown>) => Promise<void>;
  beforeInternalCommit?: (args: {
    proposalId: string;
    effect: Record<string, unknown>;
  }) => Promise<void> | void;
}

export interface ExecutedProposalOutcome {
  effect: Record<string, unknown>;
  deal?: Record<string, unknown>;
  task?: Record<string, unknown>;
  activity?: Record<string, unknown>;
  link?: Record<string, unknown>;
  mailResult?: { provider: string; messageId: string };
  mailClassification?: ClassifiedMailDelivery;
  activitySummary: string;
  postCommitEvents?: Array<{ eventName: string; properties: Record<string, unknown> }>;
}

export type InternalProposalApproval = Exclude<ProposalApproval, { kind: 'review' | 'reply' }>;

export interface ApprovedProposalExecutionResult {
  proposal: Record<string, unknown>;
  outcome: ExecutedProposalOutcome;
  ledgerReceiptId: string | null;
  ledgerReceiptPending: boolean;
}

const PROPOSAL_CLAIM_ERROR_CODES = new Set([
  'PROPOSAL_NOT_FOUND',
  'PROPOSAL_EXPIRED',
  'PROPOSAL_ALREADY_DECIDED',
  'PROPOSAL_UNAVAILABLE',
]);

export function isInternalProposalApproval(
  approval: Exclude<ProposalApproval, { kind: 'review' }>,
): approval is InternalProposalApproval {
  return approval.kind !== 'reply';
}

function validUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!UUID_RE.test(trimmed) || trimmed.toLowerCase() === NIL_UUID) return null;
  return trimmed;
}

function assertRecordRowScope(
  policy: EffectiveRolePolicy,
  actor: ActorContext,
  objectSlug: string,
  record: Record<string, unknown>,
): void {
  const scope = getObjectRule(policy, objectSlug).row_scope;
  if (scope === 'all') return;
  const ownerId = record.owner_id ? String(record.owner_id) : null;
  if (scope === 'owned' && ownerId !== actor.actorId) {
    throw new CrmDomainError(403, 'FORBIDDEN', `Actor lacks row-level access to ${objectSlug} record.`);
  }
  if (scope === 'team') {
    const teamId = record.team_id ? String(record.team_id) : null;
    const allowedTeams = actor.teamIds ?? [];
    if (ownerId !== actor.actorId && (!teamId || !allowedTeams.includes(teamId))) {
      throw new CrmDomainError(403, 'FORBIDDEN', `Actor lacks team-level access to ${objectSlug} record.`);
    }
  }
}

function assertStagePreconditions(
  existingDeal: Record<string, unknown>,
  approval: Extract<ProposalApproval, { kind: 'stage_move' }>,
): void {
  if (approval.expectedStageSlug && String(existingDeal.stage_slug ?? '') !== approval.expectedStageSlug) {
    throw new CrmDomainError(
      409,
      'STAGE_CONFLICT',
      `Deal stage changed from expected '${approval.expectedStageSlug}' to '${String(existingDeal.stage_slug ?? '')}'.`,
    );
  }
  if (approval.expectedUpdatedAt) {
    const actualMs = Date.parse(String(existingDeal.updated_at ?? ''));
    const expectedMs = Date.parse(approval.expectedUpdatedAt);
    if (Number.isFinite(expectedMs) && (!Number.isFinite(actualMs) || actualMs !== expectedMs)) {
      throw new CrmDomainError(
        409,
        'RECORD_VERSION_CONFLICT',
        'Deal was modified since this proposal was created. Refresh and review before approving.',
      );
    }
  }
}

/**
 * Validates actor RBAC permissions, record visibility, and optimistic preconditions
 * BEFORE claiming the proposal or minting/consuming an Action Ledger warrant.
 */
export async function prevalidateProposalExecution(
  deps: Pick<ProposalExecutorDeps, 'repo' | 'resolveActorPolicy'>,
  actor: ActorContext,
  approval: ProposalApproval,
): Promise<{ requiresWarrant: boolean }> {
  if (approval.kind === 'review' || approval.kind === 'reply') {
    return { requiresWarrant: approval.kind === 'reply' };
  }

  const policy = await deps.resolveActorPolicy(actor);
  if (approval.kind === 'stage_move') {
    assertObjectAccess(policy, 'deal', 'update');
    const { record: existingDeal } = await deps.repo.getRecord(actor, 'deal', approval.dealId);
    assertRecordRowScope(policy, actor, 'deal', existingDeal);
    assertStagePreconditions(existingDeal, approval);
    let requiresWarrant = approval.stageSlug === 'closed_won';
    if (!requiresWarrant && deps.repo.pool) {
      const targetPipeline = approval.pipelineSlug ?? String(existingDeal.pipeline_slug ?? '').trim();
      if (targetPipeline) {
        const stageRes = await withOrgReadQuery<{
          stage_category: string | null;
          requires_approval: boolean;
        }>(
          deps.repo.pool,
          actor.orgId,
          `SELECT s.stage_category,
                  COALESCE((s.stage_gate_json->>'requires_approval')::boolean, false) AS requires_approval
           FROM public.crm_pipelines p
           JOIN public.crm_pipeline_stages s
             ON s.org_id = p.org_id AND s.pipeline_id = p.id
           WHERE p.slug = $1 AND p.archived_at IS NULL AND s.slug = $2
           LIMIT 1`,
          [targetPipeline, approval.stageSlug],
        );
        const stageRow = stageRes.rows[0];
        if (stageRow && (stageRow.stage_category === 'won' || stageRow.requires_approval)) {
          requiresWarrant = true;
        }
      }
    }
    return { requiresWarrant };
  }

  if (approval.kind === 'create_task' || approval.kind === 'log_note') {
    assertObjectAccess(policy, approval.objectSlug, 'update');
    const { record } = await deps.repo.getRecord(actor, approval.objectSlug, approval.recordId);
    assertRecordRowScope(policy, actor, approval.objectSlug, record);
    return { requiresWarrant: false };
  }

  if (approval.kind === 'buying_committee_add') {
    assertObjectAccess(policy, 'deal', 'update');
    assertObjectAccess(policy, 'person', 'read');
    const { record: deal } = await deps.repo.getRecord(actor, 'deal', approval.dealId);
    const { record: person } = await deps.repo.getRecord(actor, 'person', approval.personId);
    assertRecordRowScope(policy, actor, 'deal', deal);
    assertRecordRowScope(policy, actor, 'person', person);
  }
  return { requiresWarrant: false };
}

async function runInternalProposalMutation(
  deps: Pick<ProposalExecutorDeps, 'repo'>,
  actor: ActorContext,
  approval: InternalProposalApproval,
  opts: {
    proposalId: string;
    ledgerActionId: string | null;
    hasApprovalWarrant: boolean;
  },
): Promise<ExecutedProposalOutcome> {
  const { proposalId, ledgerActionId, hasApprovalWarrant } = opts;

  if (approval.kind === 'stage_move') {
    const { record: existingDeal } = await deps.repo.getRecord(actor, 'deal', approval.dealId);
    assertStagePreconditions(existingDeal, approval);
    const fromStage = String(existingDeal.stage_slug ?? '');
    const updatedDeal = await deps.repo.updateRecord(
      actor,
      'deal',
      approval.dealId,
      {
        stage_slug: approval.stageSlug,
        ...(approval.pipelineSlug ? { pipeline_slug: approval.pipelineSlug } : {}),
      },
      { hasApprovalWarrant },
    );
    if (!updatedDeal || String(updatedDeal.stage_slug ?? '') !== approval.stageSlug) {
      throw new CrmDomainError(
        500,
        'PROPOSAL_EFFECT_UNVERIFIED',
        `Deal '${approval.dealId}' did not transition to stage '${approval.stageSlug}'.`,
      );
    }
    return {
      deal: updatedDeal,
      effect: {
        type: 'stage_move',
        deal_id: String(updatedDeal.id),
        from_stage: fromStage,
        stage_slug: String(updatedDeal.stage_slug),
        status: String(updatedDeal.status ?? 'open'),
        probability_bps: Number(updatedDeal.probability_bps ?? 0),
        forecast_category: String(updatedDeal.forecast_category ?? ''),
      },
      activitySummary: `Approved & moved deal to stage '${String(updatedDeal.stage_slug)}' (from '${fromStage}')`,
      postCommitEvents: [
        {
          eventName: 'crm_deal_stage_changed',
          properties: {
            deal_id: String(updatedDeal.id),
            pipeline_slug: String(updatedDeal.pipeline_slug ?? ''),
            from_stage: fromStage,
            to_stage: String(updatedDeal.stage_slug),
            amount_cents: Number(updatedDeal.amount_cents ?? 0),
            currency: String(updatedDeal.currency ?? 'USD'),
            proposal_id: proposalId,
            ledger_action_id: ledgerActionId,
            occurred_at: new Date().toISOString(),
          },
        },
      ],
    };
  }

  if (approval.kind === 'create_task') {
    const task = await deps.repo.createTask(actor, {
      object_slug: approval.objectSlug,
      record_id: approval.recordId,
      title: approval.title,
      priority: approval.priority,
      due_at: approval.dueAt,
      assignee_id: approval.assigneeId ?? actor.actorId,
    });
    const taskId = typeof task?.id === 'string' ? task.id.trim() : '';
    if (!taskId) {
      throw new CrmDomainError(500, 'PROPOSAL_EFFECT_UNVERIFIED', 'Task creation did not return a valid task id.');
    }
    return {
      task,
      effect: {
        type: 'create_task',
        task_id: taskId,
        object_slug: approval.objectSlug,
        record_id: approval.recordId,
        title: String(task.title ?? approval.title),
      },
      activitySummary: `Approved & created task '${String(task.title ?? approval.title)}' (${taskId})`,
    };
  }

  if (approval.kind === 'log_note') {
    const activity = await deps.repo.createActivity(actor, {
      object_slug: approval.objectSlug,
      record_id: approval.recordId,
      kind: 'note',
      summary: approval.summary,
      body_text: approval.bodyText,
    });
    const activityId = typeof activity?.id === 'string' ? activity.id.trim() : '';
    if (!activityId) {
      throw new CrmDomainError(
        500,
        'PROPOSAL_EFFECT_UNVERIFIED',
        'Note activity creation did not return a valid activity id.',
      );
    }
    return {
      activity,
      effect: {
        type: 'log_note',
        activity_id: activityId,
        object_slug: approval.objectSlug,
        record_id: approval.recordId,
        summary: String(activity.summary ?? approval.summary),
      },
      activitySummary: `Approved & logged note on ${approval.objectSlug}: ${String(activity.summary ?? approval.summary)}`,
    };
  }

  const link = await deps.repo.createLink(actor, {
    relation_slug: 'deal_buying_committee',
    source_object_slug: 'deal',
    source_record_id: approval.dealId,
    target_object_slug: 'person',
    target_record_id: approval.personId,
    role: approval.role ?? 'stakeholder',
  });
  const linkId = typeof link?.id === 'string' ? link.id.trim() : '';
  if (!linkId) {
    throw new CrmDomainError(
      500,
      'PROPOSAL_EFFECT_UNVERIFIED',
      'Buying committee link creation did not return a valid link id.',
    );
  }
  return {
    link,
    effect: {
      type: 'buying_committee_add',
      link_id: linkId,
      deal_id: approval.dealId,
      person_id: approval.personId,
      role: String(link.role ?? approval.role ?? 'stakeholder'),
    },
    activitySummary: `Approved & added buying committee member (${approval.personId}) to deal ${approval.dealId}`,
  };
}

/**
 * Executes an approved proposal with crash-safe durability:
 * - Internal DB-only proposals (`stage_move`, `create_task`, `log_note`, `buying_committee_add`)
 *   execute claim (`FOR UPDATE`), domain mutation, and `'executed'` status + `execution_effect`
 *   persistence inside ONE single atomic PostgreSQL transaction. Action Ledger completion runs
 *   best-effort right after commit without ever duplicating or rolling back committed internal effects.
 * - External-side-effect proposals (`reply`) keep durable pre-send `'executing'` claim and
 *   fail-closed `'delivery_uncertain'` / `'failed'` recovery.
 */
export async function executeApprovedProposal(
  deps: ProposalExecutorDeps,
  actor: ActorContext,
  proposal: Record<string, unknown>,
  approval: Exclude<ProposalApproval, { kind: 'review' }>,
  opts: {
    proposalId: string;
    ledgerActionId: string | null;
    hasApprovalWarrant: boolean;
    completeLedger: (outcome: 'succeeded' | 'failed' | 'unknown') => Promise<string | null>;
  },
): Promise<ApprovedProposalExecutionResult> {
  const { proposalId, ledgerActionId, hasApprovalWarrant, completeLedger } = opts;

  if (isInternalProposalApproval(approval) && typeof deps.wave6.executeInternalAgentProposalTx === 'function') {
    let committedProposal: Record<string, unknown>;
    let outcome: ExecutedProposalOutcome;
    try {
      const txOut = await deps.wave6.executeInternalAgentProposalTx(actor, proposalId, {
        ledgerActionId,
        ledgerReceiptPending: hasApprovalWarrant,
        runMutation: () =>
          runInternalProposalMutation(deps, actor, approval, {
            proposalId,
            ledgerActionId,
            hasApprovalWarrant,
          }),
        beforeCommit: deps.beforeInternalCommit
          ? ({ result }) => deps.beforeInternalCommit!({ proposalId, effect: result.effect })
          : undefined,
      });
      committedProposal = txOut.proposal;
      outcome = txOut.result;
    } catch (err) {
      const isClaimError = err instanceof CrmDomainError && PROPOSAL_CLAIM_ERROR_CODES.has(err.code);
      const isDeterministicDomainFailure =
        err instanceof CrmDomainError && err.status >= 400 && err.status < 500 && !isClaimError;
      if (isDeterministicDomainFailure) {
        const reason = err.message.slice(0, 500);
        await deps.wave6
          .updateAgentProposalDecision(actor, proposalId, {
            status: 'failed',
            ledgerActionId,
            failureReason: reason,
          })
          .catch(() => null);
        await completeLedger('failed').catch(() => null);
      } else if (!isClaimError && hasApprovalWarrant) {
        await completeLedger('failed').catch(() => null);
      }
      throw err;
    }

    for (const ev of outcome.postCommitEvents ?? []) {
      await deps.emitEvent(actor.orgId, ev.eventName, ev.properties);
    }

    if (!hasApprovalWarrant) {
      return {
        proposal: committedProposal,
        outcome,
        ledgerReceiptId: null,
        ledgerReceiptPending: false,
      };
    }

    try {
      const ledgerReceiptId = await completeLedger('succeeded');
      const reconciled =
        typeof deps.wave6.reconcileExecutedProposalLedgerReceipt === 'function'
          ? await deps.wave6
              .reconcileExecutedProposalLedgerReceipt(actor, proposalId, { ledgerReceiptId })
              .catch(() => null)
          : null;
      return {
        proposal: reconciled ?? committedProposal,
        outcome,
        ledgerReceiptId,
        ledgerReceiptPending: false,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'LEDGER_RECEIPT_UNCONFIRMED';
      const flagged =
        typeof deps.wave6.reconcileExecutedProposalLedgerReceipt === 'function'
          ? await deps.wave6
              .reconcileExecutedProposalLedgerReceipt(actor, proposalId, { error: errMsg })
              .catch(() => null)
          : null;
      return {
        proposal: flagged ?? committedProposal,
        outcome,
        ledgerReceiptId: null,
        ledgerReceiptPending: true,
      };
    }
  }

  // External-side-effect proposal (`reply`) or fallback mock repository without atomic TX method.
  await deps.wave6.updateAgentProposalDecision(actor, proposalId, {
    status: 'approved',
    ledgerActionId,
    recipient: approval.kind === 'reply' ? { email: approval.recipient, personId: approval.personId } : undefined,
  });
  await deps.wave6.updateAgentProposalDecision(actor, proposalId, {
    status: 'executing',
    ledgerActionId,
  });

  const outcome = await executeClaimedProposalEffect(deps, actor, proposal, approval, {
    proposalId,
    ledgerActionId,
    hasApprovalWarrant,
    completeLedger,
  });

  let ledgerReceiptId: string | null = null;
  try {
    ledgerReceiptId = await completeLedger('succeeded');
  } catch (err) {
    await deps.wave6
      .updateAgentProposalDecision(actor, proposalId, {
        status: 'delivery_uncertain',
        ledgerActionId,
        failureReason: err instanceof Error ? err.message : 'LEDGER_RECEIPT_UNCONFIRMED',
        executionResult: outcome.effect,
      })
      .catch(() => null);
    throw err;
  }

  const updated = await deps.wave6.updateAgentProposalDecision(actor, proposalId, {
    status: 'executed',
    ledgerActionId,
    ledgerReceiptId,
    executionResult: outcome.effect,
    activitySummary: outcome.activitySummary,
  });

  return {
    proposal: updated,
    outcome,
    ledgerReceiptId,
    ledgerReceiptPending: false,
  };
}

/**
 * Executes a claimed (`status = 'executing'`) proposal via its typed domain handler,
 * verifies the concrete post-execution state, and returns the structured effect.
 * On failure, marks the proposal `'failed'` or `'delivery_uncertain'`, completes the
 * Action Ledger accordingly, and rethrows.
 */
export async function executeClaimedProposalEffect(
  deps: ProposalExecutorDeps,
  actor: ActorContext,
  proposal: Record<string, unknown>,
  approval: Exclude<ProposalApproval, { kind: 'review' }>,
  opts: {
    proposalId: string;
    ledgerActionId: string | null;
    hasApprovalWarrant: boolean;
    completeLedger: (outcome: 'succeeded' | 'failed' | 'unknown') => Promise<string | null>;
  },
): Promise<ExecutedProposalOutcome> {
  const { proposalId, ledgerActionId, hasApprovalWarrant, completeLedger } = opts;

  const markFailedAndThrow = async (
    err: unknown,
    status: 'failed' | 'delivery_uncertain',
    ledgerOutcome: 'failed' | 'unknown',
    overrideError?: Error,
  ): Promise<never> => {
    const reason = err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500);
    await deps.wave6
      .updateAgentProposalDecision(actor, proposalId, {
        status,
        ledgerActionId,
        failureReason: reason,
      })
      .catch(() => null);
    await completeLedger(ledgerOutcome);
    throw overrideError ?? err;
  };

  if (isInternalProposalApproval(approval)) {
    try {
      const outcome = await runInternalProposalMutation(deps, actor, approval, {
        proposalId,
        ledgerActionId,
        hasApprovalWarrant,
      });
      for (const ev of outcome.postCommitEvents ?? []) {
        await deps.emitEvent(actor.orgId, ev.eventName, ev.properties);
      }
      return outcome;
    } catch (err) {
      return markFailedAndThrow(err, 'failed', 'failed');
    }
  }

  // approval.kind === 'reply'
  const replyTo = resolveOutboundRecordReplyTo({
    orgId: actor.orgId,
    targetKind: 'proposal',
    recordId: proposalId,
    replyToDomain: deps.replyToDomain,
    replySigningSecret: deps.replySigningSecret,
    fallbackReplyTo: deps.mailFrom,
    allowArchwayHostedDefault: deps.allowArchwayHostedReplyDomain,
  });
  try {
    const sent = await deps.mailTransport.send({
      to: [approval.recipient],
      from: deps.mailFrom,
      replyTo,
      subject: approval.subject,
      text: approval.text,
      category: 'quote_proposal',
      idempotencyKey: `agent_prop_${proposalId}`,
      orgId: actor.orgId,
      tags: { org_id: actor.orgId, proposal_id: proposalId },
    });
    if (!sent.messageId?.trim()) throw new Error('Missing delivery acknowledgement');
    const mailResult = { provider: sent.provider, messageId: sent.messageId };
    const mailClassification = classifyMailDeliveryResult({
      provider: sent.provider,
      messageId: sent.messageId,
      shadow: deps.shadowEnabled,
    });
    return {
      mailResult,
      mailClassification,
      effect: {
        type: 'reply_response',
        provider: mailResult.provider,
        provider_message_id: mailResult.messageId,
        recipient: approval.recipient,
        simulated: mailClassification.simulated,
        delivery_status: mailClassification.delivery_status,
      },
      activitySummary: mailClassification.simulated
        ? `Approved (simulated) Reply Agent response (${String(proposal.intent)}) to ${approval.recipient} via ${mailResult.provider}`
        : `Approved & sent Reply Agent response (${String(proposal.intent)}) to ${approval.recipient} via ${mailResult.provider}`,
    };
  } catch (err) {
    const classified = classifyMailSendError(err);
    const definitePreSend = err instanceof MailPolicyError || classified.definitePreSendFailure;
    return markFailedAndThrow(
      err,
      definitePreSend ? 'failed' : 'delivery_uncertain',
      definitePreSend ? 'failed' : 'unknown',
      definitePreSend
        ? undefined
        : new CrmDomainError(
            502,
            'DELIVERY_UNCONFIRMED',
            'Delivery could not be confirmed. Check the provider before sending another reply.',
          ),
    );
  }
}

/**
 * Materializes a concrete, executable `CreateAgentProposalInput` when queueing an Ask action
 * into Today approvals, eliminating generic non-executable `reply_response` fallbacks.
 */
export function materializeAskProposalInput(
  actor: ActorContext,
  session: { id: string; record_id?: string | null },
  action: AskProposedAction,
): { proposalInput: CreateAgentProposalInput; targetSlug: string; targetId: string } {
  const payload = (action.payload ?? {}) as Record<string, unknown>;
  const askMeta = { ask_session_id: session.id, ask_action_id: action.id };

  if (action.kind === 'stage_move') {
    const dealId =
      validUuid(payload.deal_id) ??
      (action.object_slug === 'deal' ? validUuid(action.record_id) : null) ??
      validUuid(session.record_id);
    const stageSlug = String(payload.stage_slug ?? payload.target_stage ?? '').trim();
    if (!dealId || !SLUG_RE.test(stageSlug)) {
      throw new CrmDomainError(
        422,
        'INVALID_ACTION_PAYLOAD',
        'Queued stage_move action requires a valid deal_id and target stage_slug.',
      );
    }
    return {
      targetSlug: 'deal',
      targetId: dealId,
      proposalInput: {
        kind: 'stage_move',
        intent: 'ask_agent_stage_move',
        confidenceBps: 8500,
        risk: action.risk === 'high' || stageSlug === 'closed_won' ? 'high' : 'standard',
        objectSlug: 'deal',
        recordId: dealId,
        dealId,
        headline: action.title,
        rationale: action.rationale,
        payload: {
          ...payload,
          deal_id: dealId,
          stage_slug: stageSlug,
          target_stage: stageSlug,
          ...askMeta,
        },
      },
    };
  }

  if (action.kind === 'create_task') {
    const targetSlug = String(payload.object_slug ?? action.object_slug ?? 'deal').trim();
    const targetId = validUuid(payload.record_id) ?? validUuid(action.record_id) ?? validUuid(session.record_id);
    if (!SLUG_RE.test(targetSlug) || !targetId) {
      throw new CrmDomainError(422, 'INVALID_ACTION_PAYLOAD', 'Queued create_task action requires a valid record_id.');
    }
    const title = String(payload.title ?? action.title).trim();
    const priority =
      payload.priority === 'urgent' || payload.priority === 'high' || payload.priority === 'low'
        ? payload.priority
        : 'normal';
    return {
      targetSlug,
      targetId,
      proposalInput: {
        kind: 'create_task',
        intent: 'ask_agent_create_task',
        confidenceBps: 8500,
        risk: action.risk === 'high' ? 'high' : 'standard',
        objectSlug: targetSlug,
        recordId: targetId,
        dealId: targetSlug === 'deal' ? targetId : undefined,
        headline: action.title,
        rationale: action.rationale,
        payload: {
          ...payload,
          object_slug: targetSlug,
          record_id: targetId,
          title,
          priority,
          ...(typeof payload.due_at === 'string' ? { due_at: payload.due_at } : {}),
          assignee_id: typeof payload.assignee_id === 'string' ? payload.assignee_id : actor.actorId,
          ...askMeta,
        },
      },
    };
  }

  if (action.kind === 'log_note') {
    const targetSlug = String(payload.object_slug ?? action.object_slug ?? 'deal').trim();
    const targetId = validUuid(payload.record_id) ?? validUuid(action.record_id) ?? validUuid(session.record_id);
    if (!SLUG_RE.test(targetSlug) || !targetId) {
      throw new CrmDomainError(422, 'INVALID_ACTION_PAYLOAD', 'Queued log_note action requires a valid record_id.');
    }
    const summary = String(payload.summary ?? action.title).trim();
    const bodyText = String(payload.body_text ?? action.rationale).trim();
    return {
      targetSlug,
      targetId,
      proposalInput: {
        kind: 'log_note',
        intent: 'ask_agent_log_note',
        confidenceBps: 8500,
        risk: action.risk === 'high' ? 'high' : 'standard',
        objectSlug: targetSlug,
        recordId: targetId,
        dealId: targetSlug === 'deal' ? targetId : undefined,
        headline: action.title,
        rationale: action.rationale,
        payload: {
          ...payload,
          object_slug: targetSlug,
          record_id: targetId,
          summary,
          body_text: bodyText,
          ...askMeta,
        },
      },
    };
  }

  if (action.kind === 'queue_autopilot_proposal' || String(action.kind) === 'stale_deal_rescue') {
    const dealId =
      validUuid(payload.deal_id) ??
      (action.object_slug === 'deal' ? validUuid(action.record_id) : null) ??
      validUuid(session.record_id);
    const targetSlug = dealId ? 'deal' : String(payload.object_slug ?? action.object_slug ?? 'deal').trim();
    const targetId = dealId ?? validUuid(payload.record_id) ?? validUuid(action.record_id);
    if (!SLUG_RE.test(targetSlug) || !targetId) {
      throw new CrmDomainError(
        422,
        'INVALID_ACTION_PAYLOAD',
        'Queued rescue proposal requires a valid target deal_id or record_id.',
      );
    }

    const rawEmail = payload.from_email ?? payload.recipient_email;
    const validEmail = classifyReplyRequestSchema.shape.from_email.safeParse(rawEmail);
    const personId = validUuid(payload.person_id);
    const draftText = String(payload.draft_reply_text ?? payload.reply_text ?? '').trim();
    const draftSubject = String(payload.draft_reply_subject ?? payload.subject ?? action.title).trim();

    if (validEmail.success && personId && draftText) {
      return {
        targetSlug,
        targetId,
        proposalInput: {
          kind: 'reply_response',
          intent: typeof payload.recipe === 'string' && payload.recipe.trim() ? payload.recipe.trim() : 'stale_deal_rescue',
          confidenceBps: 8500,
          risk: action.risk === 'high' ? 'high' : 'standard',
          objectSlug: targetSlug,
          recordId: targetId,
          dealId: targetSlug === 'deal' ? targetId : undefined,
          personId,
          headline: action.title,
          rationale: action.rationale,
          draftReplySubject: draftSubject,
          draftReplyText: draftText,
          payload: {
            ...payload,
            from_email: validEmail.data.toLowerCase(),
            ...askMeta,
          },
        },
      };
    }

    // Materialize a concrete follow-up rescue task when no recipient+draft email exists.
    const rescueTitle = String(payload.title ?? action.title).trim() || 'Follow up on stale deal';
    return {
      targetSlug,
      targetId,
      proposalInput: {
        kind: 'create_task',
        intent: typeof payload.recipe === 'string' && payload.recipe.trim() ? payload.recipe.trim() : 'stale_deal_rescue',
        confidenceBps: 8500,
        risk: action.risk === 'high' ? 'high' : 'standard',
        objectSlug: targetSlug,
        recordId: targetId,
        dealId: targetSlug === 'deal' ? targetId : undefined,
        headline: action.title,
        rationale: action.rationale,
        payload: {
          ...payload,
          object_slug: targetSlug,
          record_id: targetId,
          ...(targetSlug === 'deal' ? { deal_id: targetId } : {}),
          title: rescueTitle,
          priority: 'high',
          assignee_id: typeof payload.assignee_id === 'string' ? payload.assignee_id : actor.actorId,
          ...askMeta,
        },
      },
    };
  }

  throw new CrmDomainError(
    422,
    'UNSUPPORTED_ACTION',
    `Ask action kind '${String(action.kind)}' cannot be queued as an executable proposal.`,
  );
}
