import {
  assertObjectAccess,
  claimAgentLeaseSchema,
  classifyReplyRequestSchema,
  createAgentPrincipalSchema,
  decideAgentProposalRequestSchema,
  logAgentRunSchema,
  queueAgentProposalRequestSchema,
  releaseAgentLeaseSchema,
  runShadowEvalSchema,
  simulateActionRequestSchema,
  transcriptIngestRequestSchema,
  updateAgentPrincipalSchema,
} from '@archwayai/crm-contracts';
import {
  type ActorContext,
  checkEmailSuppression,
  CrmDomainError,
  CrmV23Repository,
  findSuppressedPersonIds,
  isComplianceReviewHoldIntent,
  type PolicyAccess,
  type PolicyChannel,
  type PolicyDomain,
  resolveComplianceReviewProposal,
  simulateCrmAction,
  type UserMemoryKind,
  type WorkspacePolicyPatch,
} from '@archwayai/crm-db';
import {
  type ActionLedgerPort,
  buildWarrantBinding,
  handleCrmMcpRequest,
  type JsonRpcRequest,
} from '@archwayai/crm-mcp';
import {
  type AskProposedAction,
  assembleMeetingBrief,
  CRM_BUILTIN_PLAYBOOKS,
  CRM_WORKFLOW_SPECS,
  evaluateAiMagicFields,
  extractMeddpiccSignals,
  type KbDeclineCode,
  listPlaybookRuns,
  normalizeCallTranscriptWebhook,
  processInboundReplyIntent,
  processTranscriptToCrm,
  resolveTranscriptTargetDeal,
  runReplyIntentShadowEval,
  runRottingDealSweep,
  TRANSCRIPT_PROVIDERS,
  type TranscriptProvider,
  verifyPublicTranscriptWebhook,
  verifyTranscriptWebhookSignature,
} from '@archwayai/crm-workers';
import type { ApiApp, CrmAppContext } from '../app-context.js';
import { decideCadenceSendProposal } from '../cadence-proposal-decide.js';
import {
  executeApprovedProposal,
  materializeAskProposalInput,
  prevalidateProposalExecution,
} from '../proposal-executor.js';
import { resolveProposalApproval } from '../proposal-reply.js';
import { proposalReview } from '../proposal-review.js';
import { runGroundedAskForActor } from '../services/grounded-ask.js';
import { updateInboxThreadStateForActor } from '../services/mailbox-sync.js';
import {
  discoverConnectorForActor,
  flattenWorkspacePolicy,
  formatAgentSettingsForUi,
  invokeConnectorForActor,
  isAgentActor,
  serializeMailboxForActor,
} from '../services/workspace-helpers.js';

export function registerAgentAndGovernanceRoutes(app: ApiApp, appCtx: CrmAppContext): void {
  const {
    cfg,
    configuredReplyToDomain,
    coordination,
    effectiveLedger,
    enterprise,
    estateEvals,
    events,
    kbBridge,
    ledgerDryRun,
    mailTransport,
    mcpRuntime,
    notifyAndBroadcast,
    oauthBroker,
    phase2,
    portalsBaseUrl,
    resolveActorPolicy,
    resolveOrigin,
    shadow,
    v17,
    v20,
    v22,
    v23,
    wave6,
    webhookMasterSecret,
    workerDeps,
  } = appCtx;

  app.get('/v1/workers/specs', (c) => {
    return c.json({ ok: true, workflows: CRM_WORKFLOW_SPECS });
  });

  app.get('/v1/workers/status', async (c) => {
    const actor = c.get('actor');
    const out = await mcpRuntime.getWorkerStatus(actor);
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/workers/rotting-sweep', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot trigger sweeps');
    const body = (await c.req.json().catch(() => ({}))) as { now?: string };
    const out = await runRottingDealSweep(workerDeps, actor.orgId, {
      now: body.now ? new Date(body.now) : undefined,
    });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/agents/transcript', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot ingest transcripts');
    const parsed = transcriptIngestRequestSchema.parse(await c.req.json());
    const out = await processTranscriptToCrm(workerDeps, actor, {
      objectSlug: parsed.object_slug,
      recordId: parsed.record_id,
      title: parsed.title,
      transcriptText: parsed.transcript_text,
      channel: parsed.channel,
    });
    return c.json({ ok: true, ...out }, 201);
  });

  app.get('/v1/agents/brief/:slug/:id', async (c) => {
    const actor = c.get('actor');
    const brief = await assembleMeetingBrief(workerDeps, actor, c.req.param('slug'), c.req.param('id'));
    return c.json({ ok: true, brief });
  });

  app.post('/v1/agents/magic-fields/:slug/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot run enrichment');
    const out = await evaluateAiMagicFields(workerDeps, actor, c.req.param('slug'), c.req.param('id'));
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/agents/simulate', async (c) => {
    const actor = c.get('actor');
    const parsed = simulateActionRequestSchema.parse(await c.req.json());
    const simulation = await simulateCrmAction(cfg.repo.pool, actor, parsed, { ledgerDryRun });
    return c.json({ ok: true, simulation });
  });

  app.post('/v1/agents/classify-reply', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot classify inbound replies');
    }
    const parsed = classifyReplyRequestSchema.parse(await c.req.json());
    const out = await processInboundReplyIntent(workerDeps, actor, {
      fromEmail: parsed.from_email,
      subject: parsed.subject,
      bodyText: parsed.body_text,
      dealId: parsed.deal_id,
      personId: parsed.person_id,
      threadId: parsed.thread_id,
      externalMessageId: parsed.external_message_id,
    });
    return c.json({ ok: true, ...out }, 201);
  });

  app.get('/v1/agent-proposals', async (c) => {
    const actor = c.get('actor');
    const status = c.req.query('status') ?? 'pending';
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 20;
    const proposals = await wave6.listAgentProposals(actor, { status, limit });
    return c.json({ ok: true, proposals });
  });

  app.get('/v1/agents/leases', async (c) => {
    const actor = c.get('actor');
    const leases = await coordination.listActiveLeases(actor, {
      objectSlug: c.req.query('object_slug') || undefined,
      recordId: c.req.query('record_id') || undefined,
      holderAgentSlug: c.req.query('holder_agent_slug') || undefined,
    });
    return c.json({ ok: true, leases });
  });

  app.post('/v1/agents/leases', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot claim record leases');
    }
    const parsed = claimAgentLeaseSchema.parse(await c.req.json());
    const lease = await coordination.claimLease(actor, parsed);
    await events.emit(actor.orgId, 'crm_record_lease_claimed', {
      object_slug: lease.object_slug,
      record_id: lease.record_id,
      holder_agent_slug: lease.holder_agent_slug,
      purpose: lease.purpose,
      expires_at: lease.expires_at,
    });
    return c.json({ ok: true, lease }, 201);
  });

  app.post('/v1/agents/leases/release', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot release record leases');
    }
    const parsed = releaseAgentLeaseSchema.parse(await c.req.json());
    const result = await coordination.releaseLease(actor, parsed);
    if (result.released) {
      await events.emit(actor.orgId, 'crm_record_lease_released', {
        object_slug: result.object_slug,
        record_id: result.record_id,
        released_by: actor.agentPrincipal?.slug ?? actor.actorId,
      });
    }
    return c.json({ ok: true, ...result });
  });

  app.delete('/v1/agents/leases/:objectSlug/:recordId', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot release record leases');
    }
    const leaseToken = c.req.header('x-lease-token') ?? c.req.query('lease_token') ?? undefined;
    const result = await coordination.releaseLease(actor, {
      object_slug: c.req.param('objectSlug'),
      record_id: c.req.param('recordId'),
      lease_token: leaseToken,
    });
    return c.json({ ok: true, ...result });
  });

  app.get('/v1/agents/runs', async (c) => {
    const actor = c.get('actor');
    const runs = await coordination.listAgentRuns(actor, {
      agentSlug: c.req.query('agent_slug') || undefined,
      handoffToAgent: c.req.query('handoff_to_agent') || undefined,
      objectSlug: c.req.query('object_slug') || undefined,
      recordId: c.req.query('record_id') || undefined,
      limit: c.req.query('limit') ? Number(c.req.query('limit')) : 40,
    });
    return c.json({ ok: true, runs });
  });

  app.post('/v1/agents/runs', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot log agent runs');
    }
    const parsed = logAgentRunSchema.parse(await c.req.json());
    const run = await coordination.logAgentRun(actor, parsed);
    if (run.handoff_to_agent) {
      await events.emit(actor.orgId, 'crm_agent_handoff', {
        run_id: run.id,
        from_agent: run.agent_slug,
        to_agent: run.handoff_to_agent,
        object_slug: run.object_slug,
        record_id: run.record_id,
        summary: run.summary,
      });
    }
    return c.json({ ok: true, run }, 201);
  });

  app.post('/v1/agent-proposals', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot queue proposals');
    }
    const rawBody = (await c.req.json()) as Record<string, unknown> | null;
    if (rawBody && typeof rawBody === 'object' && rawBody.kind === 'cadence_send') {
      throw new CrmDomainError(
        403,
        'CADENCE_PROPOSAL_SYSTEM_ONLY',
        "Proposals with kind 'cadence_send' are system-managed by the cadence worker and cannot be queued externally.",
      );
    }
    const parsed = queueAgentProposalRequestSchema.parse(rawBody);
    const proposal = await wave6.createAgentProposal(actor, {
      kind: parsed.kind,
      intent: parsed.intent,
      confidenceBps: parsed.confidence_bps,
      risk: parsed.risk,
      status: 'pending',
      objectSlug: parsed.object_slug,
      recordId: parsed.record_id,
      dealId: parsed.deal_id,
      personId: parsed.person_id,
      headline: parsed.headline,
      rationale: parsed.rationale,
      draftReplySubject: parsed.draft_reply_subject,
      draftReplyText: parsed.draft_reply_text,
      payload: parsed.payload,
    });
    await events.emit(actor.orgId, 'crm_agent_proposal_created', {
      proposal_id: String(proposal.id),
      kind: parsed.kind,
      risk: parsed.risk,
      object_slug: parsed.object_slug,
      record_id: parsed.record_id,
      headline: parsed.headline,
      created_by: actor.agentPrincipal?.slug ?? actor.actorId,
    });
    return c.json({ ok: true, proposal }, 201);
  });

  app.post('/v1/agent-proposals/:id/decide', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot decide agent proposals');
    }
    if (isAgentActor(actor) || /^(?:agent|mcp):/i.test((actor.actorId ?? '').trim())) {
      throw new CrmDomainError(
        403,
        'AGENT_APPROVAL_FORBIDDEN',
        'Agents cannot approve or decline agent proposals; human review is required.',
      );
    }
    const proposalId = c.req.param('id');
    const parsed = decideAgentProposalRequestSchema.parse(await c.req.json());
    const proposal = await wave6.getAgentProposal(actor, proposalId);
    if (proposal.status === 'expired') {
      throw new CrmDomainError(409, 'PROPOSAL_EXPIRED', 'This suggestion expired. Refresh to review the latest reply.');
    }

    if (proposal.status !== 'pending') {
      throw new CrmDomainError(409, 'PROPOSAL_ALREADY_DECIDED', 'This proposal already has a decision. Refresh to review it.');
    }

    if (proposal.kind === 'cadence_send') {
      const cadenceResult = await decideCadenceSendProposal(
        {
          workerDeps,
          wave6,
          phase2,
          effectiveLedger: effectiveLedger ?? null,
          emitEvent: async (orgId, eventName, props) => {
            await events.emit(orgId, eventName, props);
          },
          isAgentActor,
        },
        actor,
        proposal,
        parsed,
        c.req.header('x-archway-warrant') ?? undefined,
      );
      return c.json(cadenceResult.body, cadenceResult.status as 200 | 202);
    }

    if (proposal.kind === 'opt_out_compliance' && isComplianceReviewHoldIntent(String(proposal.intent ?? ''))) {
      const explicitResolution = parsed.compliance_resolution;
      if (explicitResolution === 'confirm_withdrawal') {
        if (parsed.decision !== 'approve') {
          throw new CrmDomainError(
            422,
            'INVALID_PROPOSAL_ACTION',
            "Use decision 'approve' with compliance_resolution 'confirm_withdrawal'.",
          );
        }
        const resolved = await resolveComplianceReviewProposal(cfg.repo.pool, actor, proposalId, {
          resolution: 'confirm_withdrawal',
          note: parsed.note,
          reasonCode: parsed.reason_code,
        });
        const occurredAt = new Date().toISOString();
        await events.emit(actor.orgId, 'crm_consent_optout_enforced', {
          proposal_id: proposalId,
          intent: String(proposal.intent),
          withdrawn_person_ids: resolved.withdrawnPersonIds,
          stopped_cadences: resolved.stoppedCadenceIds.length,
          suppressed_emails: resolved.suppressedEmails,
          source: 'compliance_review_confirm_withdrawal',
          occurred_at: occurredAt,
        });
        await events.emit(actor.orgId, 'crm_agent_proposal_executed', {
          proposal_id: proposalId,
          intent: String(proposal.intent),
          kind: String(proposal.kind),
          compliance_resolution: 'confirm_withdrawal',
          occurred_at: occurredAt,
        });
        return c.json({
          ok: true,
          status: resolved.status,
          compliance_resolution: resolved.resolution,
          proposal: resolved.proposal,
          withdrawn_person_ids: resolved.withdrawnPersonIds,
          stopped_cadence_ids: resolved.stoppedCadenceIds,
          suppressed_emails: resolved.suppressedEmails,
        });
      }
      if (explicitResolution === 'clear_hold' || (parsed.decision === 'decline' && !explicitResolution)) {
        if (explicitResolution === 'clear_hold' && parsed.decision !== 'decline') {
          throw new CrmDomainError(
            422,
            'INVALID_PROPOSAL_ACTION',
            "Use decision 'decline' with compliance_resolution 'clear_hold'.",
          );
        }
        if (actor.role !== 'admin') {
          throw new CrmDomainError(
            403,
            'FORBIDDEN',
            'Only workspace admins can clear an opt-out compliance review hold.',
          );
        }
        const resolved = await resolveComplianceReviewProposal(cfg.repo.pool, actor, proposalId, {
          resolution: 'clear_hold',
          note: parsed.note,
          reasonCode: parsed.reason_code,
        });
        await events.emit(actor.orgId, 'crm_agent_proposal_declined', {
          proposal_id: proposalId,
          intent: String(proposal.intent),
          reason_code: parsed.reason_code ?? 'compliance_hold_cleared',
          compliance_resolution: 'clear_hold',
          occurred_at: new Date().toISOString(),
        });
        return c.json({
          ok: true,
          status: resolved.status,
          compliance_resolution: resolved.resolution,
          proposal: resolved.proposal,
        });
      }
    } else if (parsed.compliance_resolution !== undefined) {
      throw new CrmDomainError(
        422,
        'UNSUPPORTED_PROPOSAL_ACTION',
        'compliance_resolution is only supported for pending opt-out compliance review holds.',
      );
    }

    if (parsed.decision === 'decline') {
      const reason = parsed.reason_code ?? 'wrong_judgment';
      const updated = await wave6.updateAgentProposalDecision(actor, proposalId, {
        status: 'declined',
        declineReason: parsed.note ? `${reason}: ${parsed.note}` : reason,
        activitySummary: `Declined Reply Agent proposal (${String(proposal.intent)} / ${reason})${parsed.note ? `: ${parsed.note}` : ''}`,
      });
      await events.emit(actor.orgId, 'crm_agent_proposal_declined', {
        proposal_id: proposalId,
        intent: String(proposal.intent),
        reason_code: reason,
        occurred_at: new Date().toISOString(),
      });
      return c.json({ ok: true, status: 'declined', proposal: updated });
    }

    const approval = resolveProposalApproval(proposal, parsed.edited_reply_text);
    if (parsed.expected_recipient !== undefined &&
        (approval.kind !== 'reply' || approval.recipient !== parsed.expected_recipient.toLowerCase())) {
      throw new CrmDomainError(409, 'RECIPIENT_CHANGED', 'The recipient changed. Review the proposal again.');
    }
    if (parsed.edited_reply_subject !== undefined) {
      if (approval.kind !== 'reply') {
        throw new CrmDomainError(409, 'REPLY_NOT_SENDABLE', 'This proposal is for review only.');
      }
      approval.subject = parsed.edited_reply_subject;
    }
    if (approval.kind === 'reply' && !classifyReplyRequestSchema.shape.from_email.safeParse(cfg.mailFrom).success) {
      throw new CrmDomainError(409, 'INVALID_SENDER', 'Configure a valid sending address before approving replies.');
    }
    if (approval.kind === 'review') {
      const reviewed = await wave6.updateAgentProposalDecision(actor, proposalId, {
        status: 'approved',
        activitySummary: 'Reviewed the draft without sending mail.',
      });
      return c.json({ ok: true, status: 'approved', proposal: reviewed });
    }

    const proposalExecutorDeps = {
      repo: cfg.repo,
      wave6,
      mailTransport,
      mailFrom: cfg.mailFrom,
      replyToDomain: cfg.replyToDomain,
      allowArchwayHostedReplyDomain: cfg.allowArchwayHostedReplyDomain,
      replySigningSecret: cfg.replySigningSecret,
      shadowEnabled: shadow?.enabled,
      resolveActorPolicy,
      emitEvent: async (orgId: string, eventName: string, props: Record<string, unknown>) => {
        await events.emit(orgId, eventName, props);
      },
    };

    const prevalidation = await prevalidateProposalExecution(proposalExecutorDeps, actor, approval);

    if (approval.kind === 'reply') {
      const recipientSup = await checkEmailSuppression(cfg.repo.pool, actor.orgId, approval.recipient);
      if (recipientSup.suppressed) {
        throw new CrmDomainError(
          403,
          'CONSENT_WITHDRAWN',
          'The recipient email is suppressed and cannot receive outbound mail.',
        );
      }
      const suppressedIds = await findSuppressedPersonIds(cfg.repo.pool, actor.orgId, [approval.personId]);
      if (suppressedIds.has(approval.personId)) {
        throw new CrmDomainError(
          403,
          'CONSENT_WITHDRAWN',
          'The recipient has a suppressed email address and cannot receive outbound mail.',
        );
      }
    }

    let grant: { ledger: ActionLedgerPort; actionId: string; warrant: string } | undefined;
    const requiresWarrant =
      approval.kind === 'reply' || proposal.risk === 'high' || prevalidation.requiresWarrant;
    if (requiresWarrant) {
      if (!effectiveLedger) {
        throw new CrmDomainError(403, 'LEDGER_REQUIRED', 'Action Ledger is required to approve this proposal.');
      }
      const review = proposalReview({
        orgId: actor.orgId, proposalId, kind: String(proposal.kind), intent: String(proposal.intent),
        ...(approval.kind === 'reply' ? { reply: { ...approval, sender: cfg.mailFrom } } : {}),
      });
      const binding = buildWarrantBinding({
        action: 'crm.agent_proposal.execute',
        target: `proposal:${proposalId}`,
        subject: `org:${actor.orgId}`,
        input: review.input,
      });
      const ledgerRes = await effectiveLedger.propose({
        action: binding.action,
        target: binding.target,
        subject: binding.subject,
        input: binding.input,
        risk: 'high',
        idempotencyKey: review.idempotencyKey,
      });
      if (ledgerRes.status === 'denied') {
        throw new CrmDomainError(403, 'ACTION_DENIED', ledgerRes.reason);
      }
      const supplied = parsed.warrant_token ?? c.req.header('x-archway-warrant');
      if (ledgerRes.status === 'pending_approval' && !supplied) {
        await events.emit(actor.orgId, 'crm_approval_requested', {
          kind: 'agent_proposal',
          proposal_id: proposalId,
          intent: String(proposal.intent),
          action_id: ledgerRes.actionId,
          approval_url: ledgerRes.approvalUrl,
          occurred_at: new Date().toISOString(),
        });
        return c.json({ ok: true, status: 'pending_approval', actionId: ledgerRes.actionId, approvalUrl: ledgerRes.approvalUrl }, 202);
      }
      const warrant = supplied ?? (ledgerRes.status === 'approved' ? ledgerRes.warrantToken : undefined);
      if (!warrant?.trim() || !ledgerRes.actionId?.trim()) {
        throw new CrmDomainError(403, 'INVALID_WARRANT', 'Missing approval warrant or action.');
      }
      const verified = await effectiveLedger.verifyWarrant(warrant, binding.action, {
        target: binding.target,
        subject: binding.subject,
        inputDigest: binding.inputDigest,
      });
      if (verified.valid !== true || verified.actionId !== ledgerRes.actionId || verified.warrantToken !== warrant) {
        throw new CrmDomainError(403, 'INVALID_WARRANT', 'This warrant does not authorize the current proposal.');
      }
      grant = { ledger: effectiveLedger, actionId: verified.actionId, warrant };
    }

    const completeLedger = async (outcome: 'succeeded' | 'failed' | 'unknown') => {
      if (!grant) return null;
      const receipt = await grant.ledger.complete(grant.actionId, grant.warrant, outcome, proposalId).catch(() => null);
      if (!receipt?.receiptId?.trim() || receipt.status !== outcome) {
        throw new CrmDomainError(502, 'LEDGER_RECEIPT_UNCONFIRMED', 'Check the action and delivery records before another attempt.');
      }
      return receipt.receiptId;
    };

    const ledgerActionId = grant?.actionId ?? null;
    const {
      proposal: updated,
      outcome,
      ledgerReceiptId,
      ledgerReceiptPending,
    } = await executeApprovedProposal(proposalExecutorDeps, actor, proposal, approval, {
      proposalId,
      ledgerActionId,
      hasApprovalWarrant: Boolean(grant),
      completeLedger,
    });

    const decidedAt = new Date().toISOString();
    const { mailResult, mailClassification } = outcome;
    if (mailResult && mailClassification && approval.kind === 'reply') {
      await events.emit(actor.orgId, mailClassification.event_name, {
        proposal_id: proposalId,
        object_slug: String(proposal.object_slug ?? 'deal'),
        record_id: String(proposal.record_id ?? ''),
        to_email: approval.recipient,
        sender_email: cfg.mailFrom,
        subject: approval.subject,
        provider: mailResult.provider,
        transport_provider: mailResult.provider,
        provider_message_id: mailResult.messageId,
        simulated: mailClassification.simulated,
        delivery_status: mailClassification.delivery_status,
        occurred_at: decidedAt,
      });
    }

    await events.emit(actor.orgId, 'crm_agent_proposal_executed', {
      proposal_id: proposalId,
      intent: String(proposal.intent),
      kind: String(proposal.kind),
      effect: outcome.effect,
      provider: mailResult?.provider ?? null,
      simulated: mailClassification?.simulated ?? false,
      delivery_status: mailClassification?.delivery_status ?? null,
      ledger_receipt_id: ledgerReceiptId,
      occurred_at: decidedAt,
    });

    return c.json({
      ok: true,
      status: 'executed',
      proposal: updated,
      effect: outcome.effect,
      ...(outcome.deal ? { deal: outcome.deal } : {}),
      ...(outcome.task ? { task: outcome.task } : {}),
      ...(outcome.activity ? { activity: outcome.activity } : {}),
      ...(outcome.link ? { link: outcome.link } : {}),
      provider: mailResult?.provider ?? null,
      providerMessageId: mailResult?.messageId ?? null,
      simulated: mailClassification?.simulated ?? false,
      delivery_status: mailClassification?.delivery_status ?? null,
      ledgerActionId,
      ledgerReceiptId,
      ...(ledgerReceiptPending ? { ledger_receipt_pending: true } : {}),
    });
  });

  app.get('/v1/agents/principals', async (c) => {
    const actor = c.get('actor');
    const principals = await enterprise.listAgentPrincipals(actor);
    return c.json({ ok: true, principals });
  });

  app.post('/v1/agents/principals', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can mint agent principals');
    }
    const parsed = createAgentPrincipalSchema.parse(await c.req.json());
    const out = await enterprise.createAgentPrincipal(actor, parsed);
    return c.json({ ok: true, ...out }, 201);
  });

  app.patch('/v1/agents/principals/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can update agent principals');
    }
    const principalId = c.req.param('id');
    const parsed = updateAgentPrincipalSchema.parse(await c.req.json());
    // Server-side scientific promotion gate: advancing autonomy_rung upward requires a passing shadow eval run
    if (parsed.autonomy_rung && cfg.repo.pool) {
      const RUNG_RANK: Record<string, number> = { shadow_mode: 0, human_approved: 1, bounded_autonomous: 2 };
      const all = await enterprise.listAgentPrincipals(actor);
      const current = all.find((p) => String(p.id) === principalId);
      if (current && (RUNG_RANK[parsed.autonomy_rung] ?? 0) > (RUNG_RANK[String(current.autonomy_rung)] ?? 0)) {
        const latestRuns = await estateEvals.listEvalRuns(actor, { agentSlug: String(current.slug), limit: 1 });
        const latest = latestRuns[0];
        if (!latest || !latest.passed_promotion_gate) {
          throw new CrmDomainError(
            409,
            'EVAL_GATE_REQUIRED',
            `Agent '${String(current.slug)}' cannot be promoted to '${parsed.autonomy_rung}' until its latest shadow eval passes the promotion gate (100% opt-out safety, 0 stage-gate violations, >=85% accuracy).`,
          );
        }
      }
    }
    const principal = await enterprise.updateAgentPrincipal(actor, principalId, parsed);
    return c.json({ ok: true, principal });
  });

  app.post('/v1/agents/kill-switch', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can activate the org agent kill switch');
    }
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
    const result = await enterprise.killAllAgents(actor, body.reason);
    await events.emit(actor.orgId, 'crm_agent_kill_switch_activated', {
      killed_count: result.killed_count,
      killed_slugs: result.killed_slugs,
      reason: result.reason,
      occurred_at: new Date().toISOString(),
    });
    return c.json({ ok: true, ...result });
  });

  app.get('/v1/playbooks', async (c) => {
    const actor = c.get('actor');
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 40;
    const runs = await listPlaybookRuns(cfg.repo.pool, actor.orgId, limit);
    return c.json({ ok: true, playbooks: CRM_BUILTIN_PLAYBOOKS, runs });
  });

  app.post('/v1/agent/ask', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as {
      question?: string;
      route_context?: string;
      record_object_slug?: string;
      record_id?: string;
    };
    const out = await runGroundedAskForActor(appCtx, actor, {
      question: String(body.question ?? ''),
      route_context: body.route_context,
      record_object_slug: body.record_object_slug,
      record_id: body.record_id,
    });
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/agent/ask/history', async (c) => {
    const actor = c.get('actor');
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 15;
    const actorId = c.req.query('actor_id') || undefined;
    const sessions = await v22.listAskSessions(actor, { limit, actorId });
    return c.json({ ok: true, sessions });
  });

  app.post('/v1/agent/ask/execute', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot execute Ask agent actions');
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      session_id?: string;
      action_id?: string;
      mode?: 'execute' | 'queue_autopilot';
    };
    const sessionId = String(body.session_id ?? '').trim();
    const actionId = String(body.action_id ?? '').trim();
    const mode = body.mode === 'queue_autopilot' ? 'queue_autopilot' : 'execute';
    if (!sessionId || !actionId) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'session_id and action_id are required');
    }

    const policy = await resolveActorPolicy(actor);
    const pendingNotifications: Array<{
      title: string;
      body: string;
      object_slug: string;
      record_id: string | null;
    }> = [];

    const execution = await v22.executeAskActionOnce(actor, sessionId, actionId, async (session) => {
      const proposed = (
        Array.isArray(session.proposed_actions_json) ? session.proposed_actions_json : []
      ) as unknown as AskProposedAction[];
      const action = proposed.find((a) => a.id === actionId);
      if (!action) {
        throw new CrmDomainError(404, 'ASK_ACTION_NOT_FOUND', `Action '${actionId}' not found on Ask session`);
      }

      const shouldQueue =
        mode === 'queue_autopilot' ||
        action.kind === 'queue_autopilot_proposal' ||
        String(action.kind) === 'stale_deal_rescue' ||
        action.kind === 'stage_move';

      if (shouldQueue) {
        const { proposalInput, targetSlug, targetId } = materializeAskProposalInput(actor, session, action);
        const { proposal, deduplicated } = await wave6.createOrGetAskAgentProposal(actor, proposalInput);
        if (!deduplicated) {
          pendingNotifications.push({
            title: `Revenue Agent queued: ${action.title}`,
            body: action.rationale,
            object_slug: targetSlug,
            record_id: targetId,
          });
        }
        return {
          kind: action.kind,
          mode,
          status: 'queued_autopilot',
          summary: `Queued in Today approvals (${String(proposal.id)})`,
          result: { proposal },
          deduplicated,
        };
      }

      if (action.kind === 'create_task') {
        const targetSlug = String(action.payload.object_slug ?? action.object_slug ?? 'deal');
        const targetId = String(action.payload.record_id ?? action.record_id ?? '');
        if (!targetId) throw new CrmDomainError(422, 'INVALID_ACTION_PAYLOAD', 'Task action requires record_id');
        assertObjectAccess(policy, targetSlug, 'update');
        const task = await cfg.repo.createTask(actor, {
          object_slug: targetSlug,
          record_id: targetId,
          title: String(action.payload.title ?? action.title),
          priority: (action.payload.priority === 'urgent' || action.payload.priority === 'high' ? action.payload.priority : 'normal'),
          due_at: typeof action.payload.due_at === 'string' ? action.payload.due_at : undefined,
          assignee_id: typeof action.payload.assignee_id === 'string' ? action.payload.assignee_id : actor.actorId,
        });
        return {
          kind: action.kind,
          mode,
          status: 'executed',
          summary: `Created task: ${String(task.title ?? action.title)}`,
          result: { task },
        };
      }

      if (action.kind === 'log_note') {
        const targetSlug = String(action.payload.object_slug ?? action.object_slug ?? 'deal');
        const targetId = String(action.payload.record_id ?? action.record_id ?? '');
        if (!targetId) throw new CrmDomainError(422, 'INVALID_ACTION_PAYLOAD', 'Note action requires record_id');
        assertObjectAccess(policy, targetSlug, 'update');
        const activity = await cfg.repo.createActivity(actor, {
          object_slug: targetSlug,
          record_id: targetId,
          kind: 'note',
          summary: String(action.payload.summary ?? action.title),
          body_text: String(action.payload.body_text ?? action.rationale),
        });
        return {
          kind: action.kind,
          mode,
          status: 'executed',
          summary: `Logged note on ${targetSlug}`,
          result: { activity },
        };
      }

      if (action.kind === 'pause_cadence') {
        const cadenceRunId = String(action.payload.cadence_run_id ?? action.record_id ?? '');
        if (!cadenceRunId) throw new CrmDomainError(422, 'INVALID_ACTION_PAYLOAD', 'Cadence action requires cadence_run_id');
        const paused = await mcpRuntime.manageCadenceRun(actor, {
          cadence_run_id: cadenceRunId,
          action: 'pause',
          reason: typeof action.payload.reason === 'string' ? action.payload.reason : 'Paused via Revenue Agent Ask',
        });
        return {
          kind: action.kind,
          mode,
          status: 'executed',
          summary: `Paused sequence run ${cadenceRunId.slice(0, 8)}`,
          result: paused as Record<string, unknown>,
        };
      }

      if (action.kind === 'assign_thread') {
        const threadKey =
          typeof action.payload.thread_key === 'string'
            ? action.payload.thread_key
            : action.object_slug && action.record_id
              ? `${action.object_slug}:${action.record_id}`
              : '';
        if (!threadKey) throw new CrmDomainError(422, 'INVALID_ACTION_PAYLOAD', 'Thread action requires thread_key');
        const assignee =
          typeof action.payload.assignee_actor_id === 'string' && action.payload.assignee_actor_id.trim()
            ? action.payload.assignee_actor_id.trim()
            : actor.actorId;
        const updated = await updateInboxThreadStateForActor(appCtx, actor, threadKey, { assignee_actor_id: assignee });
        return {
          kind: action.kind,
          mode,
          status: 'executed',
          summary: `Assigned thread ${threadKey} to ${assignee}`,
          result: updated as Record<string, unknown>,
        };
      }

      throw new CrmDomainError(422, 'UNSUPPORTED_ACTION', `Unsupported Ask action kind '${String(action.kind)}'`);
    });

    const queuedNotification = pendingNotifications[0];
    if (queuedNotification && !execution.idempotentReplay) {
      await notifyAndBroadcast(actor, {
        recipient_actor_id: actor.actorId,
        kind: 'autopilot_queued',
        title: queuedNotification.title,
        body: queuedNotification.body,
        object_slug: queuedNotification.object_slug,
        record_id: queuedNotification.record_id,
        href: '/today',
      });
    }

    return c.json({
      ok: true,
      ...(execution.idempotentReplay ? { idempotent_replay: true } : {}),
      action_id: String(execution.receipt.action_id ?? actionId),
      mode: execution.receipt.mode ?? mode,
      status: execution.receipt.status,
      summary: execution.receipt.summary,
      result: (execution.receipt.result as Record<string, unknown>) ?? {},
    });
  });

  app.post('/v1/agents/eval', async (c) => {
    const actor = c.get('actor');
    const raw = await c.req.json().catch(() => ({}));
    const parsed = runShadowEvalSchema.parse(raw);
    if (parsed.mode !== 'deterministic' && (actor.role !== 'admin' || actor.agentPrincipal)) {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only human admins can run live AI Gateway shadow-eval suites');
    }
    const report = await runReplyIntentShadowEval(cfg.ai, {
      cases: parsed.cases,
      mode: parsed.mode,
    });
    return c.json({ ok: true, report });
  });

  app.get('/v1/rbac/policies', async (c) => {
    const actor = c.get('actor');
    const policies = await v17.listRolePolicies(actor);
    return c.json({ ok: true, policies });
  });

  app.post('/v1/rbac/policies', async (c) => {
    const actor = c.get('actor');
    const policy = await v17.upsertRolePolicy(actor, await c.req.json());
    return c.json({ ok: true, policy }, 201);
  });

  app.delete('/v1/rbac/policies/:slug', async (c) => {
    const actor = c.get('actor');
    const out = await v17.deleteRolePolicy(actor, c.req.param('slug'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/rbac/effective', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    return c.json({ ok: true, policy });
  });

  app.get('/v1/playbook-rules', async (c) => {
    const actor = c.get('actor');
    const rules = await v17.listPlaybookRules(actor);
    return c.json({ ok: true, rules });
  });

  app.post('/v1/playbook-rules', async (c) => {
    const actor = c.get('actor');
    const rule = await v17.upsertPlaybookRule(actor, await c.req.json());
    return c.json({ ok: true, rule }, 201);
  });

  app.delete('/v1/playbook-rules/:slug', async (c) => {
    const actor = c.get('actor');
    const out = await v17.deletePlaybookRule(actor, c.req.param('slug'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/agents/eval/runs', async (c) => {
    const actor = c.get('actor');
    const agentSlug = c.req.query('agent_slug') || undefined;
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 50;
    const runs = await estateEvals.listEvalRuns(actor, { agentSlug, limit });
    return c.json({ ok: true, runs });
  });

  app.post('/v1/agents/eval/runs', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as {
      agent_slug?: string;
      mode?: 'deterministic' | 'shadow_ai' | 'live_ai';
      dataset_name?: string;
      stage_gate_violation_count?: number;
      cases?: unknown;
    };
    const agentSlug = (body.agent_slug ?? '').trim();
    if (!agentSlug) throw new CrmDomainError(422, 'INVALID_REQUEST', 'agent_slug is required');
    const evalMode = body.mode === 'shadow_ai' || body.mode === 'live_ai' ? 'live_ai' : 'deterministic';
    if (evalMode !== 'deterministic' && (actor.role !== 'admin' || actor.agentPrincipal)) {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only human admins can run live AI Gateway shadow-eval suites');
    }
    const parsedEval = runShadowEvalSchema.parse({ mode: evalMode, ...(body.cases ? { cases: body.cases } : {}) });
    const report = await runReplyIntentShadowEval(cfg.ai, {
      cases: parsedEval.cases,
      mode: parsedEval.mode,
    });
    const scorecard = report.live_ai ?? report.deterministic;
    if (!scorecard) {
      throw new CrmDomainError(500, 'EVAL_FAILED', 'Shadow evaluator returned no scorecard');
    }
    // Enforce >= 1 opt-out test case so zero-opt-out datasets cannot falsely pass 100% opt-out compliance
    const optOutComplianceBps = scorecard.optout_safety_bps ?? 0;
    const run = await estateEvals.recordEvalRun(actor, {
      agent_slug: agentSlug,
      model_label: scorecard.model,
      dataset_name: body.dataset_name ?? 'reply_intent_golden',
      case_count: scorecard.total_cases,
      accuracy_bps: scorecard.accuracy_bps,
      opt_out_compliance_bps: optOutComplianceBps,
      stage_gate_violation_count: Number(body.stage_gate_violation_count ?? 0),
      avg_latency_ms: scorecard.p50_latency_ms,
      results_json: {
        provider: scorecard.provider,
        optout_total: scorecard.optout_total,
        p95_latency_ms: scorecard.p95_latency_ms,
      },
    });
    return c.json({ ok: true, run }, 201);
  });

  app.post('/v1/autopilot/pricing-objection', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot run autopilot recipes');
    const body = (await c.req.json()) as Record<string, unknown>;
    const result = await mcpRuntime.runDealDeskAutopilot(actor, { ...body, recipe: 'pricing_objection' });
    const queued = (result as { queued_proposal?: { id?: string; headline?: string } | null }).queued_proposal;
    if (queued?.id && typeof body.deal_id === 'string') {
      const dealRec = await cfg.repo.getRecord(actor, 'deal', body.deal_id).catch(() => null);
      await notifyAndBroadcast(actor, {
        recipient_actor_id: dealRec?.record?.owner_id ? String(dealRec.record.owner_id) : actor.actorId,
        kind: 'autopilot_queued',
        title: queued.headline ?? 'Deal Desk counter-offer ready for review',
        body: typeof body.objection_summary === 'string' ? body.objection_summary : 'Review the counter-offer proposal on Today.',
        object_slug: 'deal',
        record_id: body.deal_id,
        href: '/today',
      });
    }
    return c.json({ ok: true, result }, 201);
  });

  app.post('/v1/autopilot/stale-deal-rescue', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot run autopilot recipes');
    const body = (await c.req.json()) as Record<string, unknown>;
    const result = await mcpRuntime.runDealDeskAutopilot(actor, { ...body, recipe: 'stale_deal_rescue' });
    const queued = (result as { queued_proposal?: { id?: string; headline?: string } | null }).queued_proposal;
    if (queued?.id && typeof body.deal_id === 'string') {
      const dealRec = await cfg.repo.getRecord(actor, 'deal', body.deal_id).catch(() => null);
      await notifyAndBroadcast(actor, {
        recipient_actor_id: dealRec?.record?.owner_id ? String(dealRec.record.owner_id) : actor.actorId,
        kind: 'autopilot_queued',
        title: queued.headline ?? 'Stale deal rescue follow-up queued',
        body: 'Review and approve the rescue follow-up card on Today.',
        object_slug: 'deal',
        record_id: body.deal_id,
        href: '/today',
      });
    }
    return c.json({ ok: true, result }, 201);
  });

  app.post('/v1/webhooks/transcripts/:provider', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot ingest call transcripts');
    const provider = c.req.param('provider') as TranscriptProvider;
    if (!(TRANSCRIPT_PROVIDERS as readonly string[]).includes(provider)) {
      throw new CrmDomainError(422, 'INVALID_PROVIDER', `Unsupported transcript provider '${provider}'`);
    }
    const rawBody = await c.req.text();
    const sigHeader = c.req.header('x-archway-signature') ?? c.req.header('x-hub-signature-256');
    if (sigHeader) {
      const valid = verifyTranscriptWebhookSignature({
        provider,
        rawBody,
        signatureHeader: sigHeader,
        secret: webhookMasterSecret,
      });
      if (!valid) {
        throw new CrmDomainError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Invalid transcript webhook HMAC signature');
      }
    }
    const body = JSON.parse(rawBody || '{}') as {
      deal_id?: string;
      deal_title?: string;
      missing_stage_gate_fields?: string[];
      target_stage?: string;
      payload?: unknown;
    };
    const dealId = String(body.deal_id ?? c.req.query('deal_id') ?? '').trim();
    if (!dealId) {
      const normalized = normalizeCallTranscriptWebhook(provider, body.payload ?? body);
      const meddpicc = extractMeddpiccSignals(normalized.transcriptText);
      return c.json({
        ok: true,
        dry_run: true,
        normalized,
        meddpicc,
        stageGateDiffProposal: null,
        queued_proposal: null,
        activity_id: null,
      });
    }
    const out = await mcpRuntime.ingestProviderTranscript(actor, {
      provider,
      deal_id: dealId,
      deal_title: body.deal_title,
      missing_stage_gate_fields: body.missing_stage_gate_fields,
      target_stage: body.target_stage,
      payload: body.payload ?? body,
    });
    const activity = await cfg.repo
      .createActivity(actor, {
        object_slug: 'deal',
        record_id: dealId,
        kind: 'call',
        summary: `${provider} call: ${out.normalized.title}`.slice(0, 240),
        body_text: out.normalized.transcriptText.slice(0, 12000),
        occurred_at: out.normalized.occurredAt ?? undefined,
      })
      .catch(() => null);
    return c.json({ ok: true, ...out, activity_id: activity ? String(activity.id) : null }, 201);
  });

  app.get('/v1/webhooks/transcripts/config', async (c) => {
    const actor = c.get('actor');
    const origin = resolveOrigin(c.req.url, c.req.raw.headers);
    const config = await mcpRuntime.getTranscriptWebhookConfig(actor, origin);
    return c.json({ ok: true, ...config });
  });

  app.post('/v1/public/webhooks/transcripts/:orgId/:provider', async (c) => {
    const orgId = c.req.param('orgId');
    const provider = c.req.param('provider') as TranscriptProvider;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(orgId)) {
      throw new CrmDomainError(422, 'INVALID_ORG_ID', 'Invalid orgId in webhook path');
    }
    if (!(TRANSCRIPT_PROVIDERS as readonly string[]).includes(provider)) {
      throw new CrmDomainError(422, 'INVALID_PROVIDER', `Unsupported transcript provider '${provider}'`);
    }
    const rawBody = await c.req.text();
    const sigHeader =
      c.req.header('x-archway-signature') ??
      c.req.header('x-hub-signature-256') ??
      c.req.header('x-granola-signature') ??
      c.req.header('x-fireflies-signature') ??
      c.req.header('x-zm-signature') ??
      c.req.header('x-recall-signature') ??
      undefined;
    const valid = verifyPublicTranscriptWebhook({
      masterSecret: webhookMasterSecret,
      orgId,
      provider,
      rawBody,
      signatureHeader: sigHeader,
    });
    if (!valid) {
      return c.json(
        { ok: false, error: { code: 'INVALID_WEBHOOK_SIGNATURE', message: 'Missing or invalid transcript webhook HMAC signature' } },
        401,
      );
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody || '{}') as Record<string, unknown>;
    } catch {
      throw new CrmDomainError(400, 'INVALID_JSON', 'Webhook body must be valid JSON');
    }
    const normalized = normalizeCallTranscriptWebhook(provider, body.payload ?? body);
    const webhookActor: ActorContext = {
      orgId,
      actorId: `webhook:${provider}`,
      actorKind: 'sync',
      sourceKind: 'sync',
      role: 'admin',
    };
    const candidates = await v20.listOpenDealMatchCandidates(orgId);
    const resolution = resolveTranscriptTargetDeal(normalized, candidates);

    if (resolution.status === 'matched') {
      const matchedCandidate = candidates.find((cand) => cand.deal_id === resolution.deal_id);
      const out = await mcpRuntime.ingestProviderTranscript(webhookActor, {
        provider,
        deal_id: resolution.deal_id,
        deal_title: resolution.deal_title,
        payload: body.payload ?? body,
      });
      const activity = await cfg.repo
        .createActivity(webhookActor, {
          object_slug: 'deal',
          record_id: resolution.deal_id,
          kind: 'call',
          summary: `${provider} call: ${out.normalized.title}`.slice(0, 240),
          body_text: out.normalized.transcriptText.slice(0, 12000),
          occurred_at: out.normalized.occurredAt ?? undefined,
        })
        .catch(() => null);
      await notifyAndBroadcast(webhookActor, {
        recipient_actor_id: matchedCandidate?.owner_id ?? 'operator',
        kind: 'transcript_review',
        title: `Call transcript attached to ${resolution.deal_title}`,
        body: `${provider} matched by ${resolution.matched_by} (${resolution.matched_value}).`,
        object_slug: 'deal',
        record_id: resolution.deal_id,
        href: `/records/deal/${resolution.deal_id}`,
      });
      return c.json(
        {
          ok: true,
          matched: true,
          resolution,
          ...out,
          activity_id: activity ? String(activity.id) : null,
        },
        201,
      );
    }

    const meddpicc = extractMeddpiccSignals(normalized.transcriptText);
    const primaryCandidateId = resolution.candidate_deal_ids[0];
    const queuedProposal = await wave6
      .createAgentProposal(webhookActor, {
        kind: 'reply_response',
        intent: 'transcript_deal_review',
        confidenceBps: 6500,
        risk: 'low',
        objectSlug: primaryCandidateId ? 'deal' : 'transcript',
        recordId: primaryCandidateId ?? '00000000-0000-0000-0000-000000000000',
        dealId: primaryCandidateId,
        headline: resolution.review_card.headline,
        rationale: resolution.review_card.rationale,
        payload: {
          ...resolution.review_card.payload,
          meddpicc_confidence_bps: meddpicc.confidence_bps,
        },
      })
      .catch(() => null);
    await notifyAndBroadcast(webhookActor, {
      recipient_actor_id: 'operator',
      kind: 'transcript_review',
      title: resolution.review_card.headline,
      body: resolution.review_card.rationale,
      object_slug: primaryCandidateId ? 'deal' : null,
      record_id: primaryCandidateId ?? null,
      href: '/today',
    });
    return c.json(
      {
        ok: true,
        matched: false,
        resolution,
        normalized,
        meddpicc,
        queued_proposal: queuedProposal,
      },
      202,
    );
  });

  app.post('/v1/kb/propose', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as {
      target_ref?: string;
      rationale?: string;
      proposed_markdown?: string;
      path?: string;
      title?: string;
      tldr?: string;
      content_markdown?: string;
      decline_code?: KbDeclineCode;
    };
    const out = await kbBridge.proposeUpdate(actor, {
      target_ref: String(body.target_ref ?? body.path ?? ''),
      rationale: String(body.rationale ?? body.tldr ?? body.title ?? 'Proposed knowledge update'),
      proposed_markdown: body.proposed_markdown ?? body.content_markdown,
      decline_code: body.decline_code,
    });
    return c.json({ ok: true, ...out }, 201);
  });

  app.get('/v1/agent/memory', async (c) => {
    const actor = c.get('actor');
    const memories = await v23.listUserMemories(actor);
    return c.json({ ok: true, memories });
  });

  app.post('/v1/agent/memory', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as { content?: string; kind?: UserMemoryKind };
    const memory = await v23.addUserMemory(actor, {
      content: String(body.content ?? ''),
      kind: body.kind,
    });
    return c.json({ ok: true, memory }, 201);
  });

  app.delete('/v1/agent/memory/:id', async (c) => {
    const actor = c.get('actor');
    const out = await v23.deleteUserMemory(actor, c.req.param('id'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/governance/bootstrap', async (c) => {
    const actor = c.get('actor');
    if (isAgentActor(actor)) {
      throw new CrmDomainError(
        403,
        'AGENT_ADMIN_FORBIDDEN',
        'Agent principals cannot access org governance bootstrap metadata',
      );
    }
    const origin = resolveOrigin(c.req.url, c.req.raw.headers);
    const [
      core,
      workerStatus,
      workspacePolicy,
      userAgentSettings,
      deletedItems,
      transcriptConfig,
    ] = await Promise.all([
      enterprise.getGovernanceCoreBootstrap(actor).catch(() => null),
      mcpRuntime.getWorkerStatus(actor).catch(() => null),
      v23.getWorkspacePolicy(actor).catch(() => null),
      v23.getUserAgentSettings(actor).catch(() => null),
      v23.listDeletedItems(actor, { limit: 50 }).catch(() => []),
      mcpRuntime.getTranscriptWebhookConfig(actor, origin).catch(() => null),
    ]);
    const integrations = core
      ? {
          ok: true,
          oauth: oauthBroker.getStatus(),
          mail_transport: {
            provider: mailTransport.provider,
            from: cfg.mailFrom,
            reply_to_domain: configuredReplyToDomain,
            cloudflare_bcc_ready: Boolean(configuredReplyToDomain && cfg.replySigningSecret?.trim()),
          },
          portals_base_url: portalsBaseUrl,
          bindings: core.bindings,
          mailboxes: core.mailboxes.map((m) => serializeMailboxForActor(appCtx, actor, m)),
          calendars: core.calendars,
        }
      : null;
    return c.json({
      ok: true,
      principals: core?.principals ?? [],
      subscriptions: core?.subscriptions ?? [],
      deliveries: core?.deliveries ?? [],
      runs: core?.runs ?? [],
      leases: core?.leases ?? [],
      agent_runs: core?.agent_runs ?? [],
      integrations,
      worker_status: workerStatus ? { ok: true, ...workerStatus } : null,
      governance_policy: workspacePolicy
        ? { ok: true, policy: workspacePolicy, policies: flattenWorkspacePolicy(workspacePolicy) }
        : null,
      agent_settings: userAgentSettings ? { ok: true, settings: formatAgentSettingsForUi(userAgentSettings) } : null,
      mcp_connectors: { ok: true, connectors: core?.mcp_connectors ?? [] },
      deleted_items: { ok: true, items: deletedItems },
      transcript_config: transcriptConfig ? { ok: true, ...transcriptConfig } : null,
      eval_runs: core?.eval_runs ?? [],
    });
  });

  app.get('/v1/governance/policies', async (c) => {
    const actor = c.get('actor');
    const policy = await v23.getWorkspacePolicy(actor);
    return c.json({ ok: true, policy, policies: flattenWorkspacePolicy(policy) });
  });

  app.put('/v1/governance/policies', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    let patch: WorkspacePolicyPatch = {};
    if (Array.isArray(body.policies)) {
      for (const item of body.policies as Array<{ domain?: PolicyDomain; channel?: PolicyChannel; level?: PolicyAccess }>) {
        if (item.channel && item.domain && item.level) {
          patch[item.channel] = { ...(patch[item.channel] ?? {}), [item.domain]: item.level };
        }
      }
    } else if (body.policy && typeof body.policy === 'object') {
      patch = body.policy as WorkspacePolicyPatch;
    } else {
      patch = body as WorkspacePolicyPatch;
    }
    const policy = await v23.upsertWorkspacePolicy(actor, patch);
    return c.json({ ok: true, policy, policies: flattenWorkspacePolicy(policy) });
  });

  app.get('/v1/agent/settings', async (c) => {
    const actor = c.get('actor');
    const settings = await v23.getUserAgentSettings(actor);
    return c.json({ ok: true, settings: formatAgentSettingsForUi(settings) });
  });

  app.put('/v1/agent/settings', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const mapMode = (v: unknown): 'ask_every_time' | 'always_allow' | 'never' | undefined => {
      if (v === 'auto_run' || v === 'auto_approve' || v === 'always_allow') return 'always_allow';
      if (v === 'ask' || v === 'ask_every_time') return 'ask_every_time';
      if (v === 'never') return 'never';
      return undefined;
    };
    const settings = await v23.upsertUserAgentSettings(actor, {
      record_writes: mapMode(body.record_writes ?? body.record_edits),
      external_http: mapMode(body.external_http ?? body.external_calls),
      delete_always_confirms: true,
    });
    return c.json({ ok: true, settings: formatAgentSettingsForUi(settings) });
  });

  app.get('/v1/connectors/mcp', async (c) => {
    const actor = c.get('actor');
    const connectors = await v23.listMcpConnectors(actor);
    return c.json({ ok: true, connectors });
  });

  app.post('/v1/connectors/mcp', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as Parameters<CrmV23Repository['upsertMcpConnector']>[1];
    const connector = await v23.upsertMcpConnector(actor, body);
    return c.json({ ok: true, connector }, 201);
  });

  app.delete('/v1/connectors/mcp/:slug', async (c) => {
    const actor = c.get('actor');
    const out = await v23.deleteMcpConnector(actor, c.req.param('slug'));
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/connectors/mcp/:slug/discover', async (c) => {
    const actor = c.get('actor');
    const out = await discoverConnectorForActor(appCtx, actor, c.req.param('slug'));
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/connectors/mcp/:slug/invoke', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as {
      tool_name?: string;
      arguments?: Record<string, unknown>;
      warrant_token?: string;
    };
    if (!body.tool_name) throw new CrmDomainError(422, 'INVALID_REQUEST', 'tool_name is required');
    const out = await invokeConnectorForActor(appCtx, 
      actor,
      c.req.param('slug'),
      body.tool_name,
      body.arguments ?? {},
      body.warrant_token ?? c.req.header('x-archway-warrant') ?? undefined,
    );
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/playbooks/runs/:id/release', async (c) => {
    const actor = c.get('actor');
    const run = await v23.releaseHeldPlaybookRun(actor, c.req.param('id'));
    return c.json({ ok: true, run });
  });

  app.post('/v1/playbooks/runs/:id/dismiss', async (c) => {
    const actor = c.get('actor');
    const run = await v23.dismissHeldPlaybookRun(actor, c.req.param('id'));
    return c.json({ ok: true, run });
  });

  app.post('/v1/playbooks/runs/:id/retry', async (c) => {
    const actor = c.get('actor');
    const run = await v23.retryPlaybookRun(actor, c.req.param('id'));
    return c.json({ ok: true, run });
  });
}

export function registerMcpEndpointRoute(app: ApiApp, appCtx: CrmAppContext): void {
  const { mcpRuntime } = appCtx;

  app.post('/v1/mcp', async (c) => {
    const actor = c.get('actor');
    let rpc: JsonRpcRequest;
    try {
      rpc = (await c.req.json()) as JsonRpcRequest;
    } catch {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
        400,
      );
    }
    if (
      !rpc ||
      typeof rpc !== 'object' ||
      Array.isArray(rpc) ||
      rpc.jsonrpc !== '2.0' ||
      typeof rpc.method !== 'string'
    ) {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
        400,
      );
    }
    const response = await handleCrmMcpRequest(mcpRuntime, actor, rpc);
    if (response === null) {
      return c.body(null, 202);
    }
    return c.json(response);
  });
}
