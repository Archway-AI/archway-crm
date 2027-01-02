import { classifyReplyRequestSchema, type DecideAgentProposalRequest } from '@archwayai/crm-contracts';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import {
  CADENCE_DISPATCH_RELEASED_PREFIX,
  checkEmailSuppression,
  checkRecipientComplianceHold,
  CrmDomainError,
  CrmPhase2Repository,
  CrmWave6Repository,
  findSuppressedPersonIds,
  isLivePostgresPool,
  withOrgReadQuery,
  withOrgTx,
  type ActorContext,
} from '@archwayai/crm-db';
import { assessMailboxSyncHealth, MailPolicyError } from '@archwayai/crm-mail';
import { buildWarrantBinding, type ActionLedgerPort } from '@archwayai/crm-mcp';
import {
  advanceRepCadenceStep,
  isAutomatedOutboundInterlocked,
  resolveMailboxMaxSyncAgeMs,
  type CrmWorkerDeps,
} from '@archwayai/crm-workers';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_ACTOR_ID_RE = /^(?:agent|mcp):/i;

export interface CadenceProposalDecideDeps {
  workerDeps: CrmWorkerDeps;
  wave6: CrmWave6Repository;
  phase2: CrmPhase2Repository;
  effectiveLedger: ActionLedgerPort | null;
  emitEvent: (orgId: string, eventName: string, properties: Record<string, unknown>) => Promise<void>;
  isAgentActor: (actor: ActorContext) => boolean;
}

export interface CadenceProposalDecideResponse {
  status: number;
  body: Record<string, unknown>;
}

interface ParsedCadenceProposalPayload {
  cadenceRunId: string;
  cadenceSlug: string;
  stepIndex: number;
  mailboxId: string;
  mailboxEmail: string;
  recipientEmail: string;
  personId: string;
  subject: string;
  bodyText: string;
}

function parseCadenceProposalPayload(
  proposal: Record<string, unknown>,
  parsed: DecideAgentProposalRequest,
): ParsedCadenceProposalPayload {
  const payload = (proposal.payload_json ?? {}) as Record<string, unknown>;
  const cadenceRunId = typeof payload.cadence_run_id === 'string' ? payload.cadence_run_id.trim() : '';
  const mailboxId = typeof payload.mailbox_id === 'string' ? payload.mailbox_id.trim() : '';
  const stepIndex = Number(payload.step_index);
  if (!UUID_RE.test(cadenceRunId) || !UUID_RE.test(mailboxId) || !Number.isInteger(stepIndex) || stepIndex < 0) {
    throw new CrmDomainError(
      409,
      'INVALID_CADENCE_PROPOSAL',
      'Cadence proposal is missing a valid cadence_run_id, mailbox_id, or step_index.',
    );
  }
  const personIdRaw = proposal.person_id ?? (proposal.object_slug === 'person' ? proposal.record_id : null);
  const personId = typeof personIdRaw === 'string' ? personIdRaw.trim() : '';
  if (!UUID_RE.test(personId)) {
    throw new CrmDomainError(409, 'INVALID_CADENCE_PROPOSAL', 'Cadence proposal is missing a linked person_id.');
  }
  const rawRecipient = payload.recipient_email;
  const emailCheck = classifyReplyRequestSchema.shape.from_email.safeParse(rawRecipient);
  if (!emailCheck.success) {
    throw new CrmDomainError(409, 'INVALID_RECIPIENT', 'Cadence proposal has an invalid recipient_email.');
  }
  const recipientEmail = emailCheck.data.toLowerCase();
  if (parsed.expected_recipient !== undefined && parsed.expected_recipient.trim().toLowerCase() !== recipientEmail) {
    throw new CrmDomainError(409, 'RECIPIENT_CHANGED', 'The cadence recipient changed. Review the proposal again.');
  }

  const subject = String(
    parsed.edited_reply_subject ?? proposal.draft_reply_subject ?? payload.subject ?? '',
  ).trim();
  const bodyText = String(
    parsed.edited_reply_text ?? proposal.draft_reply_text ?? payload.body_text ?? '',
  ).trim();
  if (!subject || !bodyText) {
    throw new CrmDomainError(409, 'MISSING_REPLY', 'Cadence proposal is missing rendered email subject or body.');
  }

  return {
    cadenceRunId,
    cadenceSlug: typeof payload.cadence_slug === 'string' ? payload.cadence_slug : 'cadence',
    stepIndex,
    mailboxId,
    mailboxEmail: typeof payload.mailbox_email === 'string' ? payload.mailbox_email : '',
    recipientEmail,
    personId,
    subject,
    bodyText,
  };
}

export async function decideCadenceSendProposal(
  deps: CadenceProposalDecideDeps,
  actor: ActorContext,
  proposal: Record<string, unknown>,
  parsed: DecideAgentProposalRequest,
  headerWarrantToken?: string,
): Promise<CadenceProposalDecideResponse> {
  if (deps.isAgentActor(actor) || AGENT_ACTOR_ID_RE.test((actor.actorId ?? '').trim())) {
    throw new CrmDomainError(
      403,
      'AGENT_APPROVAL_FORBIDDEN',
      'Agents cannot approve or decline cadence send proposals; human review is required.',
    );
  }

  const proposalId = String(proposal.id);
  const pool = deps.workerDeps.pool;
  const payload = (proposal.payload_json ?? {}) as Record<string, unknown>;
  const rawRunId = typeof payload.cadence_run_id === 'string' ? payload.cadence_run_id.trim() : '';

  // ---------------------------------------------------------------------------
  // DECLINE: mark declined + pause cadence run with approval_declined + audit
  // ---------------------------------------------------------------------------
  if (parsed.decision === 'decline') {
    const reason = parsed.reason_code ?? 'approval_declined';
    const noteSuffix = parsed.note ? `: ${parsed.note}` : '';
    const updated = await deps.wave6.updateAgentProposalDecision(actor, proposalId, {
      status: 'declined',
      declineReason: parsed.note ? `${reason}: ${parsed.note}` : reason,
      activitySummary: `Declined cadence send proposal (${reason})${noteSuffix}`,
    });

    let cadencePaused = false;
    if (UUID_RE.test(rawRunId)) {
      await withOrgTx(pool, actor.orgId, async (client) => {
        const upd = await client.query<{ id: string }>(
          `UPDATE public.crm_cadence_runs
           SET status = 'paused',
               stopped_reason = 'approval_declined',
               updated_at = now()
           WHERE id = $1::uuid
             AND status = 'active'
           RETURNING id`,
          [rawRunId],
        );
        cadencePaused = upd.rowCount === 1;
        if (cadencePaused) {
          const auditSourceKind =
            actor.sourceKind === 'ui' ||
            actor.sourceKind === 'api' ||
            actor.sourceKind === 'agent' ||
            actor.sourceKind === 'flow' ||
            actor.sourceKind === 'sync' ||
            actor.sourceKind === 'bulk' ||
            actor.sourceKind === 'cli'
              ? actor.sourceKind
              : 'api';
          const auditActorKind =
            actor.actorKind === 'person' ||
            actor.actorKind === 'agent' ||
            actor.actorKind === 'flow' ||
            actor.actorKind === 'sync'
              ? actor.actorKind
              : 'person';
          await client.query(
            `INSERT INTO public.crm_audit_events
               (org_id, actor_kind, actor_id, source_kind, object_slug, record_id, action, field_changes_json)
             VALUES ($1, $2, $3, $4, 'cadence_run', $5::uuid, 'cadence_run.approval_declined', $6::jsonb)`,
            [
              actor.orgId,
              auditActorKind,
              actor.actorId,
              auditSourceKind,
              rawRunId,
              JSON.stringify({
                proposal_id: proposalId,
                status: { before: 'active', after: 'paused' },
                stopped_reason: 'approval_declined',
                reason_code: reason,
                note: parsed.note ?? null,
              }),
            ],
          );
        }
      });
    }

    const occurredAt = new Date().toISOString();
    await deps.emitEvent(actor.orgId, 'crm_agent_proposal_declined', {
      proposal_id: proposalId,
      kind: 'cadence_send',
      cadence_run_id: rawRunId || null,
      reason_code: reason,
      occurred_at: occurredAt,
    });
    if (cadencePaused) {
      await deps.emitEvent(actor.orgId, 'crm_cadence_updated', {
        cadence_run_id: rawRunId,
        action: 'paused',
        reason: 'approval_declined',
        occurred_at: occurredAt,
      });
    }

    return {
      status: 200,
      body: {
        ok: true,
        status: 'declined',
        proposal: updated,
        cadence_run_id: rawRunId || null,
        cadence_status: cadencePaused ? 'paused' : null,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // APPROVE: recheck live run, consent/suppression, mailbox health & scopes
  // BEFORE minting single-use warrant or dispatching
  // ---------------------------------------------------------------------------
  const target = parseCadenceProposalPayload(proposal, parsed);

  if (isAutomatedOutboundInterlocked()) {
    throw new CrmDomainError(
      409,
      'OUTBOUND_INTERLOCK_ACTIVE',
      'Automated commercial outbound is locked by CRM_DISABLE_AUTOMATED_OUTBOUND',
    );
  }

  const stopCadenceForConsentAndExpire = async (reason: string) => {
    await withOrgTx(pool, actor.orgId, async (client) => {
      await client.query(
        `UPDATE public.crm_cadence_runs
         SET status = 'stopped_consent', stopped_reason = $2, updated_at = now()
         WHERE id = $1::uuid AND status = 'active'`,
        [target.cadenceRunId, reason],
      );
      await client.query(
        `UPDATE public.crm_agent_proposals
         SET status = 'expired', decline_reason = $2, updated_at = now()
         WHERE id = $1::uuid AND status IN ('pending', 'approved')`,
        [proposalId, reason],
      );
    });
  };

  // 1. Live cadence run + person snapshot
  const liveSnapshot = await withOrgReadQuery<{
    run_status: string;
    current_step: number;
    person_id: string;
    mailbox_id: string;
    consent_state: string;
    primary_email_norm: string | null;
    archived_at: string | null;
  }>(
    pool,
    actor.orgId,
    `SELECT r.status AS run_status,
            r.current_step,
            r.person_id,
            r.mailbox_id,
            p.consent_state,
            p.primary_email_norm,
            p.archived_at
     FROM public.crm_cadence_runs r
     JOIN public.crm_people p ON p.org_id = r.org_id AND p.id = r.person_id
     WHERE r.id = $1::uuid
     LIMIT 1`,
    [target.cadenceRunId],
  );
  const live = liveSnapshot.rows[0];
  if (!live) {
    throw new CrmDomainError(404, 'CADENCE_NOT_FOUND', `Cadence run '${target.cadenceRunId}' not found`);
  }
  if (String(live.person_id) !== target.personId || String(live.mailbox_id) !== target.mailboxId) {
    await deps.wave6.expireAgentProposal(actor, proposalId, {
      declineReason: 'proposal_target_mismatch',
      allowedStatuses: ['pending'],
    });
    throw new CrmDomainError(
      409,
      'PROPOSAL_TARGET_MISMATCH',
      'Cadence proposal target (person or mailbox) does not match the live cadence run.',
    );
  }
  if (live.run_status !== 'active') {
    await deps.wave6.expireAgentProposal(actor, proposalId, {
      declineReason: `cadence_status_${live.run_status}`,
      allowedStatuses: ['pending'],
    });
    throw new CrmDomainError(
      409,
      'CADENCE_NOT_ACTIVE',
      `Cadence run is in status '${live.run_status}' and cannot dispatch step ${target.stepIndex + 1}.`,
    );
  }
  if (Number(live.current_step) !== target.stepIndex) {
    await deps.wave6.expireAgentProposal(actor, proposalId, {
      declineReason: 'cadence_step_changed',
      allowedStatuses: ['pending'],
    });
    throw new CrmDomainError(
      409,
      'CADENCE_STEP_CHANGED',
      `Cadence run already moved to step ${Number(live.current_step) + 1}.`,
    );
  }
  if (live.archived_at) {
    throw new CrmDomainError(404, 'PERSON_NOT_FOUND', 'Cadence recipient has been archived.');
  }
  if (!live.primary_email_norm || live.primary_email_norm.trim().toLowerCase() !== target.recipientEmail) {
    throw new CrmDomainError(409, 'RECIPIENT_CHANGED', 'The recipient email changed since this proposal was created.');
  }

  // 2. Live suppression & consent check BEFORE warrant minting
  if (live.consent_state === 'withdrawn') {
    await stopCadenceForConsentAndExpire('Recipient withdrew consent');
    throw new CrmDomainError(
      403,
      'CONSENT_WITHDRAWN',
      'The recipient withdrew consent and cannot receive cadence email.',
    );
  }
  if (isLivePostgresPool(pool)) {
    const emailSup = await checkEmailSuppression(pool, actor.orgId, target.recipientEmail);
    if (emailSup.suppressed) {
      await stopCadenceForConsentAndExpire(`Email suppressed (${emailSup.reason ?? 'consent_withdrawn'})`);
      throw new CrmDomainError(
        403,
        'CONSENT_WITHDRAWN',
        'The recipient email is suppressed and cannot receive cadence email.',
      );
    }
    const suppressedIds = await findSuppressedPersonIds(pool, actor.orgId, [target.personId]);
    if (suppressedIds.has(target.personId)) {
      await stopCadenceForConsentAndExpire('Contact email identity suppressed');
      throw new CrmDomainError(
        403,
        'CONSENT_WITHDRAWN',
        'The recipient has a suppressed email identity and cannot receive cadence email.',
      );
    }
    const complianceHold = await checkRecipientComplianceHold(pool, actor.orgId, {
      personId: target.personId,
      email: target.recipientEmail,
    });
    if (complianceHold.held) {
      const leadHold = complianceHold.holds[0]!;
      await withOrgTx(pool, actor.orgId, async (client) => {
        await client.query(
          `UPDATE public.crm_cadence_runs
           SET status = 'stopped_reply', stopped_reason = $2, updated_at = now()
           WHERE id = $1::uuid AND status = 'active'`,
          [target.cadenceRunId, leadHold.intent],
        );
        await client.query(
          `UPDATE public.crm_agent_proposals
           SET status = 'expired', decline_reason = $2, updated_at = now()
           WHERE id = $1::uuid AND status IN ('pending', 'approved')`,
          [proposalId, leadHold.intent],
        );
      });
      throw new CrmDomainError(
        409,
        'COMPLIANCE_REVIEW_HOLD',
        `Cannot approve or send cadence email while an unresolved compliance review hold (${leadHold.intent}) is pending for this contact.`,
        { proposal_id: leadHold.proposalId, intent: leadHold.intent },
      );
    }
  }

  // 3. Live mailbox health & OAuth send-scope pre-flight BEFORE warrant minting
  const mailboxState = await deps.phase2.getRecipientConsentAndDailyCount(
    actor,
    target.mailboxId,
    target.recipientEmail,
  );
  if (mailboxState.recipientConsentState === 'withdrawn') {
    await stopCadenceForConsentAndExpire('Recipient withdrew consent');
    throw new CrmDomainError(
      403,
      'CONSENT_WITHDRAWN',
      'The recipient withdrew consent and cannot receive cadence email.',
    );
  }
  const mailboxStatus = String(mailboxState.mailbox.status ?? 'active');
  if (mailboxStatus !== 'active') {
    throw new CrmDomainError(
      409,
      'MAILBOX_UNHEALTHY',
      `Sending mailbox is '${mailboxStatus}' and cannot send cadence emails.`,
    );
  }
  const provider = String(mailboxState.mailbox.provider ?? '');
  if (provider === 'bcc') {
    throw new CrmDomainError(
      409,
      'MAILBOX_UNHEALTHY',
      'Cloudflare BCC mailbox is capture-only and cannot send outbound cadence emails.',
    );
  }
  const maxStaleMs = resolveMailboxMaxSyncAgeMs({
    depsMs: deps.workerDeps.maxMailboxSyncStaleMs,
    env: process.env,
  });
  const health = assessMailboxSyncHealth(mailboxState.mailbox.cursor_json, {
    now: new Date(),
    maxStaleMs,
    requireFreshSync: false,
  });
  if (!health.healthy) {
    throw new CrmDomainError(
      409,
      'MAILBOX_UNHEALTHY',
      `Sending mailbox sync is unhealthy (${health.reason ?? 'sync_degraded'}). Reconcile mailbox sync before approving.`,
    );
  }
  if (
    !deps.workerDeps.shadow?.enabled &&
    mailboxState.mailbox.connect_binding_ref &&
    deps.workerDeps.resolveConnectToken &&
    (provider === 'gmail' || provider === 'm365')
  ) {
    try {
      await deps.workerDeps.resolveConnectToken(
        String(mailboxState.mailbox.connect_binding_ref),
        actor.orgId,
        { requiredOperation: 'send' },
      );
    } catch (err) {
      if (
        (err instanceof CrmDomainError || err instanceof MailPolicyError) &&
        err.code === 'MAILBOX_INSUFFICIENT_SCOPE'
      ) {
        throw new CrmDomainError(409, 'MAILBOX_INSUFFICIENT_SCOPE', err.message);
      }
      throw err;
    }
  }

  // 4. Acquire atomic pending -> approved lock BEFORE minting/verifying single-use warrant
  //    so concurrent Approve clicks immediately return 409 PROPOSAL_ALREADY_DECIDED with zero orphan warrants.
  if (!deps.effectiveLedger) {
    throw new CrmDomainError(403, 'LEDGER_REQUIRED', 'Action Ledger is required to approve cadence send proposals.');
  }

  await deps.wave6.updateAgentProposalDecision(actor, proposalId, {
    status: 'approved',
  });

  const contentSha256 = sha256Hex(JSON.stringify([target.subject, target.bodyText]));
  const binding = buildWarrantBinding({
    action: 'crm.cadence.send',
    target: `cadence:${target.cadenceRunId}`,
    subject: `org:${actor.orgId}`,
    input: {
      proposal_id: proposalId,
      cadence_run_id: target.cadenceRunId,
      step_index: target.stepIndex,
      person_id: target.personId,
      recipient_email: target.recipientEmail,
      mailbox_id: target.mailboxId,
      content_sha256: contentSha256,
    },
  });

  let warrant: string;
  let verified: Awaited<ReturnType<ActionLedgerPort['verifyWarrant']>>;
  try {
    const ledgerRes = await deps.effectiveLedger.propose({
      action: binding.action,
      target: binding.target,
      subject: binding.subject,
      input: binding.input,
      risk: 'high',
      idempotencyKey: `crm_cadence_send_${actor.orgId}_${target.cadenceRunId}_s${target.stepIndex}_${proposalId}_${contentSha256.slice(0, 12)}`,
      metadata: {
        org_id: actor.orgId,
        actor_id: actor.actorId,
        actor_role: actor.role,
        actor_kind: 'human',
        summary: `Approve cadence '${target.cadenceSlug}' step ${target.stepIndex + 1} email to ${target.recipientEmail}`,
      },
    });
    if (ledgerRes.status === 'denied') {
      await deps.wave6.revertApprovedCadenceProposalToPending(actor, proposalId, null).catch(() => null);
      throw new CrmDomainError(403, 'ACTION_DENIED', ledgerRes.reason);
    }
    const suppliedWarrant = parsed.warrant_token ?? headerWarrantToken;
    if (ledgerRes.status === 'pending_approval' && !suppliedWarrant) {
      await deps.wave6.revertApprovedCadenceProposalToPending(actor, proposalId, null).catch(() => null);
      await deps.emitEvent(actor.orgId, 'crm_approval_requested', {
        kind: 'cadence_send',
        proposal_id: proposalId,
        cadence_run_id: target.cadenceRunId,
        step_index: target.stepIndex,
        action_id: ledgerRes.actionId,
        approval_url: ledgerRes.approvalUrl,
        occurred_at: new Date().toISOString(),
      });
      return {
        status: 202,
        body: {
          ok: true,
          status: 'pending_approval',
          actionId: ledgerRes.actionId,
          approvalUrl: ledgerRes.approvalUrl,
        },
      };
    }
    const candidateWarrant =
      suppliedWarrant ?? (ledgerRes.status === 'approved' ? ledgerRes.warrantToken : undefined);
    if (!candidateWarrant?.trim() || !ledgerRes.actionId?.trim()) {
      await deps.wave6.revertApprovedCadenceProposalToPending(actor, proposalId, null).catch(() => null);
      throw new CrmDomainError(403, 'INVALID_WARRANT', 'Missing approval warrant or action.');
    }
    const checked = await deps.effectiveLedger.verifyWarrant(candidateWarrant, binding.action, {
      target: binding.target,
      subject: binding.subject,
      inputDigest: binding.inputDigest,
    });
    if (
      checked.valid !== true ||
      checked.actionId !== ledgerRes.actionId ||
      checked.warrantToken !== candidateWarrant
    ) {
      await deps.wave6.revertApprovedCadenceProposalToPending(actor, proposalId, null).catch(() => null);
      throw new CrmDomainError(403, 'INVALID_WARRANT', 'This warrant does not authorize the current cadence send.');
    }
    warrant = candidateWarrant;
    verified = checked;
  } catch (err) {
    await deps.wave6.revertApprovedCadenceProposalToPending(actor, proposalId, null).catch(() => null);
    throw err;
  }

  const completeLedger = async (outcome: 'succeeded' | 'failed' | 'unknown', providerRef?: string) => {
    const receipt = await deps.effectiveLedger!
      .complete(verified.actionId, warrant, outcome, providerRef ?? proposalId)
      .catch(() => null);
    if (!receipt?.receiptId?.trim() || receipt.status !== outcome) {
      if (outcome === 'succeeded') {
        throw new CrmDomainError(
          502,
          'LEDGER_RECEIPT_UNCONFIRMED',
          'Check the action and delivery records before another attempt.',
        );
      }
      return null;
    }
    return receipt.receiptId;
  };

  // 5. Bind verified actionId onto the locked approved proposal before dispatching
  try {
    const attached = await deps.wave6.attachApprovedCadenceProposalAction(
      actor,
      proposalId,
      verified.actionId,
    );
    if (!attached) {
      throw new CrmDomainError(
        409,
        'PROPOSAL_ALREADY_DECIDED',
        'This proposal already has a decision. Refresh to review it.',
      );
    }
  } catch (err) {
    await completeLedger('failed', err instanceof Error ? err.message : 'attach_failed');
    await deps.wave6.revertApprovedCadenceProposalToPending(actor, proposalId, null).catch(() => null);
    throw err;
  }

  // 6. Execute cadence step with verified single-use warrant and full target binding
  let advanceOut: Awaited<ReturnType<typeof advanceRepCadenceStep>>;
  try {
    advanceOut = await advanceRepCadenceStep(deps.workerDeps, actor, target.cadenceRunId, {
      hasApprovalWarrant: true,
      actionWarrant: { actionId: verified.actionId, warrantToken: warrant, verified: true },
      expectedStepIndex: target.stepIndex,
      expectedPersonId: target.personId,
      expectedRecipientEmail: target.recipientEmail,
      expectedMailboxId: target.mailboxId,
      overrideSubject: target.subject,
      overrideBodyText: target.bodyText,
    });
  } catch (err) {
    const hasClaimRes = await withOrgReadQuery<{ exists: boolean }>(
      pool,
      actor.orgId,
      `SELECT EXISTS (
         SELECT 1 FROM public.crm_cadence_dispatch_claims
         WHERE org_id = $1
           AND run_id = $2::uuid
           AND step_index = $3
           AND (receipt_id IS NULL OR NOT starts_with(receipt_id, $4))
       ) AS exists`,
      [actor.orgId, target.cadenceRunId, target.stepIndex, CADENCE_DISPATCH_RELEASED_PREFIX],
    ).catch(() => ({ rows: [{ exists: true }] }));
    const claimCommitted = Boolean(hasClaimRes.rows[0]?.exists);
    if (claimCommitted) {
      await completeLedger('unknown', target.cadenceRunId);
      throw new CrmDomainError(
        502,
        'DELIVERY_UNCONFIRMED',
        'Cadence dispatch outcome could not be confirmed. Check Delivery Health before retrying.',
      );
    }
    await completeLedger('failed', err instanceof Error ? err.message : 'dispatch_failed');
    await deps.wave6.revertApprovedCadenceProposalToPending(actor, proposalId, verified.actionId).catch(() => null);
    throw err;
  }

  // 7. Mark proposal 'executed' ONLY when advanceRepCadenceStep actually sent or completed!
  if (advanceOut.outcome === 'sent' || advanceOut.outcome === 'completed') {
    const ledgerReceiptId = await completeLedger('succeeded', advanceOut.externalMessageId ?? proposalId);
    const updated = await deps.wave6.updateAgentProposalDecision(actor, proposalId, {
      status: 'executed',
      ledgerActionId: verified.actionId,
      ledgerReceiptId,
      activitySummary: `Approved & sent cadence '${target.cadenceSlug}' step ${target.stepIndex + 1} to ${target.recipientEmail} via ${target.mailboxEmail || target.mailboxId}`,
    });
    const occurredAt = new Date().toISOString();
    await deps.emitEvent(actor.orgId, 'crm_agent_proposal_executed', {
      proposal_id: proposalId,
      kind: 'cadence_send',
      intent: String(proposal.intent ?? 'cadence_step_send'),
      cadence_run_id: target.cadenceRunId,
      step_executed: advanceOut.stepExecuted ?? target.stepIndex,
      provider_message_id: advanceOut.externalMessageId ?? null,
      ledger_action_id: verified.actionId,
      ledger_receipt_id: ledgerReceiptId,
      occurred_at: occurredAt,
    });
    await deps.emitEvent(actor.orgId, 'crm_cadence_updated', {
      cadence_run_id: target.cadenceRunId,
      cadence_slug: target.cadenceSlug,
      action: advanceOut.outcome,
      step_executed: advanceOut.stepExecuted ?? target.stepIndex,
      occurred_at: occurredAt,
    });
    return {
      status: 200,
      body: {
        ok: true,
        status: 'executed',
        outcome: advanceOut.outcome,
        proposal: updated,
        cadence_run_id: target.cadenceRunId,
        step_executed: advanceOut.stepExecuted ?? target.stepIndex,
        providerMessageId: advanceOut.externalMessageId ?? null,
        ledgerActionId: verified.actionId,
        ledgerReceiptId,
      },
    };
  }

  // Non-executed outcomes MUST NOT be marked 'executed'
  await completeLedger('failed', advanceOut.outcome);

  if (advanceOut.outcome.startsWith('stopped_')) {
    await deps.wave6.expireAgentProposal(actor, proposalId, {
      declineReason: advanceOut.outcome,
      allowedStatuses: ['pending', 'approved'],
    });
    const status = advanceOut.outcome === 'stopped_consent' ? 403 : 409;
    const code = advanceOut.outcome === 'stopped_consent' ? 'CONSENT_WITHDRAWN' : 'CADENCE_STOPPED';
    throw new CrmDomainError(
      status,
      code,
      `Cadence stopped (${advanceOut.outcome}); proposal was not executed.`,
      { outcome: advanceOut.outcome, cadence_run_id: target.cadenceRunId, executed: false },
    );
  }

  if (
    advanceOut.outcome === 'deferred_daily_cap' ||
    advanceOut.outcome === 'deferred_mailbox_unhealthy' ||
    advanceOut.outcome === 'paused_mailbox_error' ||
    advanceOut.outcome === 'paused_outbound_interlock' ||
    advanceOut.outcome === 'paused_existing_customer' ||
    advanceOut.outcome === 'paused_support_escalation'
  ) {
    await deps.wave6.revertApprovedCadenceProposalToPending(actor, proposalId, verified.actionId).catch(() => null);
    const status = advanceOut.outcome === 'deferred_daily_cap' ? 429 : 409;
    const code =
      advanceOut.outcome === 'deferred_daily_cap'
        ? 'DAILY_SEND_CAP_REACHED'
        : advanceOut.outcome === 'paused_outbound_interlock'
          ? 'OUTBOUND_INTERLOCK_ACTIVE'
          : advanceOut.outcome === 'paused_mailbox_error' || advanceOut.outcome === 'deferred_mailbox_unhealthy'
            ? 'MAILBOX_UNHEALTHY'
            : 'CADENCE_PAUSED';
    throw new CrmDomainError(
      status,
      code,
      advanceOut.reason || `Cadence step could not be sent (${advanceOut.outcome}); proposal was not executed.`,
      { outcome: advanceOut.outcome, reason: advanceOut.reason ?? null, cadence_run_id: target.cadenceRunId, executed: false },
    );
  }

  if (advanceOut.outcome === 'noop') {
    if (advanceOut.reason === 'target_recipient_changed') {
      await deps.wave6.expireAgentProposal(actor, proposalId, {
        declineReason: 'recipient_changed',
        allowedStatuses: ['pending', 'approved'],
      });
      throw new CrmDomainError(
        409,
        'RECIPIENT_CHANGED',
        'The recipient email changed before cadence dispatch; proposal was not executed.',
        { outcome: advanceOut.outcome, reason: advanceOut.reason, cadence_run_id: target.cadenceRunId, executed: false },
      );
    }
    if (advanceOut.reason === 'target_person_changed' || advanceOut.reason === 'target_mailbox_changed') {
      await deps.wave6.expireAgentProposal(actor, proposalId, {
        declineReason: advanceOut.reason,
        allowedStatuses: ['pending', 'approved'],
      });
      throw new CrmDomainError(
        409,
        'PROPOSAL_TARGET_MISMATCH',
        'Cadence target changed before dispatch; proposal was not executed.',
        { outcome: advanceOut.outcome, reason: advanceOut.reason, cadence_run_id: target.cadenceRunId, executed: false },
      );
    }
    if (advanceOut.reason === 'step_already_advanced') {
      await deps.wave6.expireAgentProposal(actor, proposalId, {
        declineReason: 'cadence_step_changed',
        allowedStatuses: ['pending', 'approved'],
      });
      throw new CrmDomainError(
        409,
        'CADENCE_STEP_CHANGED',
        'Cadence run already advanced to another step; proposal was not executed.',
        { outcome: advanceOut.outcome, reason: advanceOut.reason, cadence_run_id: target.cadenceRunId, executed: false },
      );
    }
    // Re-check live target in case drift occurred between snapshot and FOR UPDATE claim
    const postCheck = await withOrgReadQuery<{
      run_status: string;
      current_step: number;
      person_id: string;
      mailbox_id: string;
      primary_email_norm: string | null;
      archived_at: string | null;
    }>(
      pool,
      actor.orgId,
      `SELECT r.status AS run_status, r.current_step, r.person_id, r.mailbox_id,
              p.primary_email_norm, p.archived_at
       FROM public.crm_cadence_runs r
       JOIN public.crm_people p ON p.org_id = r.org_id AND p.id = r.person_id
       WHERE r.id = $1::uuid
       LIMIT 1`,
      [target.cadenceRunId],
    ).catch(() => ({ rows: [] }));
    const postLive = postCheck.rows[0];
    if (
      postLive &&
      (postLive.archived_at ||
        (postLive.primary_email_norm?.trim().toLowerCase() ?? '') !== target.recipientEmail)
    ) {
      await deps.wave6.expireAgentProposal(actor, proposalId, {
        declineReason: 'recipient_changed',
        allowedStatuses: ['pending', 'approved'],
      });
      throw new CrmDomainError(
        409,
        'RECIPIENT_CHANGED',
        'The recipient email changed before cadence dispatch; proposal was not executed.',
        { outcome: advanceOut.outcome, cadence_run_id: target.cadenceRunId, executed: false },
      );
    }
    if (
      postLive &&
      (String(postLive.person_id) !== target.personId || String(postLive.mailbox_id) !== target.mailboxId)
    ) {
      await deps.wave6.expireAgentProposal(actor, proposalId, {
        declineReason: 'proposal_target_mismatch',
        allowedStatuses: ['pending', 'approved'],
      });
      throw new CrmDomainError(
        409,
        'PROPOSAL_TARGET_MISMATCH',
        'Cadence target changed before dispatch; proposal was not executed.',
        { outcome: advanceOut.outcome, cadence_run_id: target.cadenceRunId, executed: false },
      );
    }
    if (postLive && (postLive.run_status !== 'active' || Number(postLive.current_step) !== target.stepIndex)) {
      await deps.wave6.expireAgentProposal(actor, proposalId, {
        declineReason: postLive.run_status !== 'active' ? `cadence_status_${postLive.run_status}` : 'cadence_step_changed',
        allowedStatuses: ['pending', 'approved'],
      });
      throw new CrmDomainError(
        409,
        postLive.run_status !== 'active' ? 'CADENCE_NOT_ACTIVE' : 'CADENCE_STEP_CHANGED',
        'Cadence run state changed before dispatch; proposal was not executed.',
        { outcome: advanceOut.outcome, cadence_run_id: target.cadenceRunId, executed: false },
      );
    }
    await deps.wave6.revertApprovedCadenceProposalToPending(actor, proposalId, verified.actionId).catch(() => null);
  }

  throw new CrmDomainError(
    409,
    'CADENCE_STEP_NOT_EXECUTED',
    `Cadence step did not execute (${advanceOut.outcome}).`,
    { outcome: advanceOut.outcome, reason: advanceOut.reason ?? null, cadence_run_id: target.cadenceRunId, executed: false },
  );
}
