import {
  claimAgentLeaseSchema,
  logAgentRunSchema,
  queueAgentProposalRequestSchema,
  releaseAgentLeaseSchema,
  simulateActionRequestSchema,
} from '@archwayai/crm-contracts';
import { CrmDomainError, type ActorContext } from '@archwayai/crm-db';
import {
  buildQuoteIssueWarrantBinding,
  buildRecordUpdateWarrantBinding,
  buildWarrantBinding,
} from '../ledger.js';
import { assertQuoteIssuable, executeGovernedQuoteSend } from '../quote-delivery.js';
import {
  emitMcpEvent,
  type CrmMcpRuntime,
  type McpToolDispatchResult,
} from '../runtime-types.js';

export async function dispatchAgentsKbGovernanceTool(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  name: string,
  args: Record<string, unknown>,
): Promise<McpToolDispatchResult> {
  if (name === 'crm_list_agent_runs') {
    if (!runtime.listAgentRuns) {
      throw new CrmDomainError(501, 'COORDINATION_NOT_CONFIGURED', 'Agent runs log is not enabled on this server');
    }
    const runs = await runtime.listAgentRuns(ctx, {
      agentSlug: args.agent_slug ? String(args.agent_slug) : undefined,
      handoffToAgent: args.handoff_to_agent ? String(args.handoff_to_agent) : undefined,
      objectSlug: args.object_slug ? String(args.object_slug) : undefined,
      recordId: args.record_id ? String(args.record_id) : undefined,
      limit: args.limit ? Number(args.limit) : 40,
    });
    return { handled: true, result: { runs } };
  }

  if (name === 'crm_simulate_action') {
    if (!runtime.simulateAction) {
      throw new CrmDomainError(503, 'SIMULATOR_UNAVAILABLE', 'Agent simulation sandbox not attached to MCP runtime');
    }
    const parsed = simulateActionRequestSchema.parse(args);
    return { handled: true, result: await runtime.simulateAction(ctx, parsed) };
  }

  if (name === 'crm_queue_proposal') {
    if (!runtime.queueProposal) {
      throw new CrmDomainError(501, 'PROPOSALS_NOT_CONFIGURED', 'Agent proposal inbox is not enabled on this server');
    }
    if (args && typeof args === 'object' && (args as Record<string, unknown>).kind === 'cadence_send') {
      throw new CrmDomainError(
        403,
        'CADENCE_PROPOSAL_SYSTEM_ONLY',
        "Proposals with kind 'cadence_send' are system-managed by the cadence worker and cannot be queued externally.",
      );
    }
    const parsed = queueAgentProposalRequestSchema.parse(args);
    const proposal = await runtime.queueProposal(ctx, {
      kind: parsed.kind,
      intent: parsed.intent,
      confidenceBps: parsed.confidence_bps,
      risk: parsed.risk,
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
    await emitMcpEvent(runtime, ctx.orgId, 'crm_agent_proposal_created', {
      proposal_id: String(proposal.id),
      kind: parsed.kind,
      risk: parsed.risk,
      object_slug: parsed.object_slug,
      record_id: parsed.record_id,
      headline: parsed.headline,
    });
    return { handled: true, result: { proposal, inbox_url: '/today' } };
  }

  if (name === 'crm_claim_record') {
    if (!runtime.claimLease) {
      throw new CrmDomainError(501, 'COORDINATION_NOT_CONFIGURED', 'Record leases are not enabled on this server');
    }
    const parsed = claimAgentLeaseSchema.parse(args);
    const lease = await runtime.claimLease(ctx, parsed);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_record_lease_claimed', {
      object_slug: parsed.object_slug,
      record_id: parsed.record_id,
      purpose: parsed.purpose,
    });
    return { handled: true, result: { lease } };
  }

  if (name === 'crm_release_record') {
    if (!runtime.releaseLease) {
      throw new CrmDomainError(501, 'COORDINATION_NOT_CONFIGURED', 'Record leases are not enabled on this server');
    }
    const parsed = releaseAgentLeaseSchema.parse(args);
    const result = await runtime.releaseLease(ctx, parsed);
    if (result.released) {
      await emitMcpEvent(runtime, ctx.orgId, 'crm_record_lease_released', {
        object_slug: parsed.object_slug,
        record_id: parsed.record_id,
      });
    }
    return { handled: true, result };
  }

  if (name === 'crm_log_handoff') {
    if (!runtime.logAgentRun) {
      throw new CrmDomainError(501, 'COORDINATION_NOT_CONFIGURED', 'Agent run logging is not enabled on this server');
    }
    const parsed = logAgentRunSchema.parse(args);
    const run = await runtime.logAgentRun(ctx, parsed);
    if (parsed.handoff_to_agent) {
      await emitMcpEvent(runtime, ctx.orgId, 'crm_agent_handoff', {
        run_id: String(run.id ?? ''),
        from_agent: ctx.agentPrincipal?.slug ?? ctx.actorId,
        to_agent: parsed.handoff_to_agent,
        object_slug: parsed.object_slug ?? null,
        record_id: parsed.record_id ?? null,
        summary: parsed.summary,
      });
    }
    return { handled: true, result: { run } };
  }

  if (name === 'crm_ask_revenue_agent') {
    if (!runtime.askRevenueAgent) {
      throw new CrmDomainError(501, 'ASK_AGENT_NOT_CONFIGURED', 'Grounded Ask & Act Revenue Agent is not enabled on this server');
    }
    const question = String(args.question ?? '').trim();
    if (!question) throw new CrmDomainError(422, 'INVALID_REQUEST', 'question is required');
    return {
      handled: true,
      result: await runtime.askRevenueAgent(ctx, {
        question,
        route_context: typeof args.route_context === 'string' ? args.route_context : undefined,
        record_object_slug: typeof args.record_object_slug === 'string' ? args.record_object_slug : undefined,
        record_id: typeof args.record_id === 'string' ? args.record_id : undefined,
      }),
    };
  }

  if (name === 'crm_list_capture_suggestions') {
    if (!runtime.listCaptureSuggestions) {
      throw new CrmDomainError(501, 'CAPTURE_NOT_CONFIGURED', 'Auto-capture suggestions are not enabled on this server');
    }
    const status =
      typeof args.status === 'string' ? (args.status as 'pending' | 'accepted' | 'dismissed' | 'all') : 'pending';
    return {
      handled: true,
      result: await runtime.listCaptureSuggestions(ctx, {
        status,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
      }),
    };
  }

  if (name === 'crm_scan_auto_capture') {
    if (!runtime.scanAutoCapture) {
      throw new CrmDomainError(501, 'CAPTURE_NOT_CONFIGURED', 'Auto-capture scanning is not enabled on this server');
    }
    return {
      handled: true,
      result: await runtime.scanAutoCapture(ctx, {
        lookback_days: typeof args.lookback_days === 'number' ? args.lookback_days : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
      }),
    };
  }

  if (name === 'crm_resolve_capture_suggestion') {
    if (!runtime.resolveCaptureSuggestion) {
      throw new CrmDomainError(501, 'CAPTURE_NOT_CONFIGURED', 'Auto-capture resolution is not enabled on this server');
    }
    const action = String(args.action ?? '');
    if (action !== 'accept' && action !== 'dismiss' && action !== 'accept_batch') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', "action must be 'accept', 'dismiss', or 'accept_batch'");
    }
    return {
      handled: true,
      result: await runtime.resolveCaptureSuggestion(ctx, {
        action,
        suggestion_id: typeof args.suggestion_id === 'string' ? args.suggestion_id : undefined,
        ids: Array.isArray(args.ids) ? args.ids.map(String) : undefined,
        min_confidence: typeof args.min_confidence === 'number' ? args.min_confidence : undefined,
      }),
    };
  }

  if (name === 'crm_list_filesystem') {
    if (!runtime.listFilesystem) {
      throw new CrmDomainError(501, 'FILESYSTEM_NOT_CONFIGURED', 'Knowledge and Skills filesystem is not enabled');
    }
    return {
      handled: true,
      result: await runtime.listFilesystem(ctx, {
        root: typeof args.root === 'string' ? args.root : undefined,
        scope: typeof args.scope === 'string' ? args.scope : undefined,
        query: typeof args.query === 'string' ? args.query : undefined,
      }),
    };
  }

  if (name === 'crm_read_filesystem') {
    if (!runtime.readFilesystem) {
      throw new CrmDomainError(501, 'FILESYSTEM_NOT_CONFIGURED', 'Knowledge and Skills filesystem is not enabled');
    }
    const p = String(args.path ?? '').trim();
    if (!p) throw new CrmDomainError(422, 'INVALID_REQUEST', 'path is required');
    return { handled: true, result: await runtime.readFilesystem(ctx, p) };
  }

  if (name === 'crm_put_filesystem') {
    if (!runtime.putFilesystem) {
      throw new CrmDomainError(501, 'FILESYSTEM_NOT_CONFIGURED', 'Knowledge and Skills filesystem is not enabled');
    }
    const p = String(args.path ?? '').trim();
    const content = typeof args.content_markdown === 'string' ? args.content_markdown : '';
    if (!p || !content) throw new CrmDomainError(422, 'INVALID_REQUEST', 'path and content_markdown are required');
    return {
      handled: true,
      result: await runtime.putFilesystem(ctx, {
        path: p,
        title: typeof args.title === 'string' ? args.title : undefined,
        tldr: typeof args.tldr === 'string' ? args.tldr : undefined,
        content_markdown: content,
        decline_code: typeof args.decline_code === 'string' ? args.decline_code : undefined,
      }),
    };
  }

  if (name === 'crm_manage_user_memory') {
    if (!runtime.manageUserMemory) {
      throw new CrmDomainError(501, 'MEMORY_NOT_CONFIGURED', 'User agent memory is not enabled');
    }
    const action = String(args.action ?? '');
    if (action !== 'list' && action !== 'add' && action !== 'delete') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', "action must be 'list', 'add', or 'delete'");
    }
    return {
      handled: true,
      result: await runtime.manageUserMemory(ctx, {
        action,
        kind: typeof args.kind === 'string' ? args.kind : undefined,
        content: typeof args.content === 'string' ? args.content : undefined,
        memory_id: typeof args.memory_id === 'string' ? args.memory_id : undefined,
      }),
    };
  }

  if (name === 'crm_get_workspace_policy') {
    if (!runtime.getWorkspacePolicy) {
      throw new CrmDomainError(501, 'POLICY_NOT_CONFIGURED', 'Workspace policies are not enabled');
    }
    return { handled: true, result: await runtime.getWorkspacePolicy(ctx) };
  }

  if (name === 'crm_list_rbac_policies') {
    if (!runtime.listRbacPolicies) {
      throw new CrmDomainError(501, 'RBAC_NOT_CONFIGURED', 'Custom RBAC policies are not enabled on this server');
    }
    return { handled: true, result: await runtime.listRbacPolicies(ctx) };
  }

  if (name === 'crm_restore_deleted_record') {
    if (!runtime.restoreDeletedRecord) {
      throw new CrmDomainError(501, 'DELETED_ITEMS_NOT_CONFIGURED', 'Deleted items restore is not enabled');
    }
    const action = String(args.action ?? '');
    if (action !== 'list' && action !== 'restore') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', "action must be 'list' or 'restore'");
    }
    return {
      handled: true,
      result: await runtime.restoreDeletedRecord(ctx, {
        action,
        object_slug: typeof args.object_slug === 'string' ? args.object_slug : undefined,
        record_id: typeof args.record_id === 'string' ? args.record_id : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
      }),
    };
  }

  if (name === 'crm_manage_capture_policy') {
    if (!runtime.manageCapturePolicy) {
      throw new CrmDomainError(501, 'CAPTURE_POLICY_NOT_CONFIGURED', 'Capture policies are not enabled');
    }
    const action = String(args.action ?? '');
    if (action !== 'get_policy' && action !== 'list_exclusions' && action !== 'restore_exclusion') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', "action must be 'get_policy', 'list_exclusions', or 'restore_exclusion'");
    }
    return {
      handled: true,
      result: await runtime.manageCapturePolicy(ctx, {
        action,
        mailbox_key: typeof args.mailbox_key === 'string' ? args.mailbox_key : undefined,
        exclusion_id: typeof args.exclusion_id === 'string' ? args.exclusion_id : undefined,
      }),
    };
  }

  if (name === 'crm_invoke_mcp_connector') {
    if (!runtime.invokeMcpConnector) {
      throw new CrmDomainError(501, 'CONNECTORS_NOT_CONFIGURED', 'Outbound MCP connectors are not enabled');
    }
    const action = String(args.action ?? '');
    if (action !== 'list' && action !== 'discover' && action !== 'invoke') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', "action must be 'list', 'discover', or 'invoke'");
    }
    return {
      handled: true,
      result: await runtime.invokeMcpConnector(ctx, {
        action,
        connector_slug: typeof args.connector_slug === 'string' ? args.connector_slug : undefined,
        tool_name: typeof args.tool_name === 'string' ? args.tool_name : undefined,
        arguments:
          args.arguments && typeof args.arguments === 'object' ? (args.arguments as Record<string, unknown>) : undefined,
        warrant_token: typeof args.warrant_token === 'string' ? args.warrant_token : undefined,
      }),
    };
  }

  if (name === 'crm_manage_rules_and_formulas') {
    if (!runtime.manageRulesAndFormulas) {
      throw new CrmDomainError(501, 'RULES_NOT_CONFIGURED', 'Validation rules and formulas are not enabled');
    }
    const action = String(args.action ?? '');
    if (action !== 'list' && action !== 'evaluate') {
      throw new CrmDomainError(422, 'INVALID_REQUEST', "action must be 'list' or 'evaluate'");
    }
    return {
      handled: true,
      result: await runtime.manageRulesAndFormulas(ctx, {
        action,
        object_slug: typeof args.object_slug === 'string' ? args.object_slug : undefined,
        record_id: typeof args.record_id === 'string' ? args.record_id : undefined,
      }),
    };
  }

  if (name === 'crm_generate_meeting_prep') {
    if (!runtime.generateMeetingPrep) {
      throw new CrmDomainError(501, 'MEETING_PREP_NOT_CONFIGURED', 'Meeting prep is not enabled');
    }
    const objectSlug = String(args.object_slug ?? '').trim();
    const recordId = String(args.record_id ?? '').trim();
    if (!objectSlug || !recordId) throw new CrmDomainError(422, 'INVALID_REQUEST', 'object_slug and record_id are required');
    return {
      handled: true,
      result: await runtime.generateMeetingPrep(ctx, {
        object_slug: objectSlug,
        record_id: recordId,
        booking_id: typeof args.booking_id === 'string' ? args.booking_id : undefined,
        title: typeof args.title === 'string' ? args.title : undefined,
      }),
    };
  }

  if (name === 'crm_issue_quote') {
    const quoteId = String(args.quote_id ?? '');
    const recipientEmail = String(args.recipient_email ?? '');
    const quote = await runtime.repo.getQuote(ctx, quoteId);
    assertQuoteIssuable(quote);

    if (!runtime.ledger) {
      throw new CrmDomainError(
        403,
        'LEDGER_REQUIRED',
        'Agent quote issuance fails closed when Action Ledger is not configured',
      );
    }

    const warrantToken = args.warrant_token ? String(args.warrant_token) : null;
    if (!warrantToken) {
      const binding = buildQuoteIssueWarrantBinding(quote, recipientEmail);
      const proposal = await runtime.ledger.propose({
        action: binding.action,
        target: binding.target,
        subject: binding.subject,
        input: binding.input,
        risk: 'high',
        amountCents: Number(quote.total_cents),
        currency: String(quote.currency),
        idempotencyKey: `crm:issue_quote:${quoteId}`,
      });
      if (proposal.status === 'pending_approval') {
        await runtime.repo.markQuotePendingApproval(ctx, quoteId, {
          ledgerActionId: proposal.actionId,
          approvalUrl: proposal.approvalUrl,
        });
        await emitMcpEvent(runtime, ctx.orgId, 'crm_approval_requested', {
          kind: 'quote_issue',
          quote_id: quoteId,
          deal_id: String(quote.deal_id),
          action_id: proposal.actionId,
          approval_url: proposal.approvalUrl,
        });
        return {
          handled: true,
          result: {
            governed: 'pending_approval',
            actionId: proposal.actionId,
            approvalUrl: proposal.approvalUrl,
            next_action:
              'Wait for human approval in Today / Action Ledger Cockpit or Slack, then re-invoke with warrant_token.',
          },
        };
      }
      if (proposal.status === 'denied') {
        throw new CrmDomainError(403, 'ACTION_DENIED', `Action Ledger denied quote issuance: ${proposal.reason}`);
      }
      const sent = await executeGovernedQuoteSend(runtime, ctx, quote, recipientEmail, proposal.warrantToken);
      if (!sent.simulated) {
        await emitMcpEvent(runtime, ctx.orgId, 'crm_quote_issued', {
          quote_id: quoteId,
          deal_id: String(quote.deal_id),
          ledger_receipt_id: sent.ledgerReceiptId,
        });
      }
      return { handled: true, result: sent };
    }

    const sent = await executeGovernedQuoteSend(runtime, ctx, quote, recipientEmail, warrantToken);
    if (!sent.simulated) {
      await emitMcpEvent(runtime, ctx.orgId, 'crm_quote_issued', {
        quote_id: quoteId,
        deal_id: String(quote.deal_id),
        ledger_receipt_id: sent.ledgerReceiptId,
      });
    }
    return { handled: true, result: sent };
  }

  if (name === 'crm_advance_deal_stage') {
    const dealId = String(args.deal_id ?? '');
    const targetStage = String(args.stage_slug ?? '');
    const extraPatch = (args.patch && typeof args.patch === 'object' ? args.patch : {}) as Record<string, unknown>;
    const patch = { ...extraPatch, stage_slug: targetStage };
    const before = (await runtime.repo.getRecord(ctx, 'deal', dealId)).record;
    const warrantToken = args.warrant_token ? String(args.warrant_token) : null;
    const binding = buildRecordUpdateWarrantBinding({
      objectSlug: 'deal',
      recordId: String(before.id ?? dealId),
      subject: `org:${ctx.orgId}`,
      patch,
    });

    let hasApprovalWarrant = false;
    let ledgerActionId: string | null = null;
    if (warrantToken) {
      if (!runtime.ledger) {
        throw new CrmDomainError(403, 'LEDGER_REQUIRED', 'Action Ledger is required to verify deal stage warrants');
      }
      const verified = await runtime.ledger.verifyWarrant(warrantToken, binding.action, {
        target: binding.target,
        subject: binding.subject,
        inputDigest: binding.inputDigest,
      });
      if (!verified.valid) {
        throw new CrmDomainError(403, 'INVALID_WARRANT', verified.reason ?? 'Invalid warrant');
      }
      hasApprovalWarrant = true;
      ledgerActionId = verified.actionId;
    }

    try {
      const record = await runtime.repo.updateRecord(ctx, 'deal', dealId, patch, { hasApprovalWarrant });
      if (warrantToken && ledgerActionId && runtime.ledger) {
        await runtime.ledger.complete(ledgerActionId, warrantToken, 'succeeded', String(record.id));
      }
      await emitMcpEvent(runtime, ctx.orgId, 'crm_deal_stage_changed', {
        deal_id: dealId,
        from_stage: String(before.stage_slug),
        to_stage: String(record.stage_slug),
        amount_cents: Number(record.amount_cents ?? 0),
        currency: String(record.currency ?? 'USD'),
      });
      return { handled: true, result: { record } };
    } catch (err) {
      if (err instanceof CrmDomainError && err.code === 'APPROVAL_REQUIRED') {
        if (!runtime.ledger) {
          throw new CrmDomainError(
            403,
            'LEDGER_REQUIRED',
            `Advancing deal '${dealId}' to '${targetStage}' requires Action Ledger approval, which is not configured`,
          );
        }
        const proposal = await runtime.ledger.propose({
          action: binding.action,
          target: binding.target,
          subject: binding.subject,
          input: binding.input,
          risk: 'high',
          amountCents: Number(before.amount_cents ?? 0),
          currency: String(before.currency ?? 'USD'),
          idempotencyKey: `crm:advance_stage:${dealId}:${targetStage}:${binding.inputDigest.slice(0, 16)}`,
        });
        if (proposal.status === 'pending_approval') {
          await emitMcpEvent(runtime, ctx.orgId, 'crm_approval_requested', {
            kind: 'deal_stage',
            deal_id: dealId,
            to_stage: targetStage,
            action_id: proposal.actionId,
            approval_url: proposal.approvalUrl,
          });
          return {
            handled: true,
            result: {
              governed: 'pending_approval',
              actionId: proposal.actionId,
              approvalUrl: proposal.approvalUrl,
              next_action:
                'Approve in Action Ledger Cockpit or Slack, then re-invoke crm_advance_deal_stage with warrant_token.',
            },
          };
        }
        if (proposal.status === 'denied') {
          throw new CrmDomainError(403, 'ACTION_DENIED', `Action Ledger denied stage move: ${proposal.reason}`);
        }
        const record = await runtime.repo.updateRecord(ctx, 'deal', dealId, patch, { hasApprovalWarrant: true });
        const completion = await runtime.ledger.complete(
          proposal.actionId,
          proposal.warrantToken,
          'succeeded',
          String(record.id),
        );
        await emitMcpEvent(runtime, ctx.orgId, 'crm_deal_stage_changed', {
          deal_id: dealId,
          from_stage: String(before.stage_slug),
          to_stage: String(record.stage_slug),
          ledger_receipt_id: completion.receiptId,
        });
        return {
          handled: true,
          result: { record, ledgerActionId: proposal.actionId, ledgerReceiptId: completion.receiptId },
        };
      }
      throw err;
    }
  }

  if (name === 'crm_propose_merge') {
    const objectSlug = String(args.object ?? '');
    const winnerId = String(args.winner_id ?? '');
    const loserId = String(args.loser_id ?? '');
    const reason = args.reason ? String(args.reason) : undefined;

    if (!runtime.ledger) {
      throw new CrmDomainError(
        403,
        'LEDGER_REQUIRED',
        'Destructive record merges via MCP fail closed when Action Ledger is not configured',
      );
    }

    const warrantToken = args.warrant_token ? String(args.warrant_token) : null;
    const binding = buildWarrantBinding({
      action: 'crm.merge_records',
      target: `${objectSlug}:${winnerId}`,
      subject: `${objectSlug}:${loserId}`,
      input: { objectSlug, winnerId, loserId, reason: reason ?? null },
    });
    if (!warrantToken) {
      const proposal = await runtime.ledger.propose({
        action: binding.action,
        target: binding.target,
        subject: binding.subject,
        input: binding.input,
        risk: 'high',
        idempotencyKey: `crm:merge:${objectSlug}:${winnerId}:${loserId}`,
      });
      if (proposal.status === 'pending_approval') {
        await emitMcpEvent(runtime, ctx.orgId, 'crm_approval_requested', {
          kind: 'record_merge',
          object_slug: objectSlug,
          winner_id: winnerId,
          loser_id: loserId,
          action_id: proposal.actionId,
          approval_url: proposal.approvalUrl,
        });
        return {
          handled: true,
          result: {
            governed: 'pending_approval',
            actionId: proposal.actionId,
            approvalUrl: proposal.approvalUrl,
            next_action:
              'Approve in Action Ledger Cockpit or Slack, then re-invoke crm_propose_merge with warrant_token.',
          },
        };
      }
      if (proposal.status === 'denied') {
        throw new CrmDomainError(403, 'ACTION_DENIED', `Action Ledger denied merge: ${proposal.reason}`);
      }
      const merged = await runtime.repo.mergeRecords(ctx, objectSlug, winnerId, loserId, reason);
      const completion = await runtime.ledger.complete(
        proposal.actionId,
        proposal.warrantToken,
        'succeeded',
        winnerId,
      );
      await emitMcpEvent(runtime, ctx.orgId, 'crm_record_merged', {
        object_slug: objectSlug,
        winner_id: winnerId,
        loser_id: loserId,
        ledger_receipt_id: completion.receiptId,
      });
      return {
        handled: true,
        result: { ...merged, ledgerActionId: proposal.actionId, ledgerReceiptId: completion.receiptId },
      };
    }

    const verified = await runtime.ledger.verifyWarrant(warrantToken, binding.action, {
      target: binding.target,
      subject: binding.subject,
      inputDigest: binding.inputDigest,
    });
    if (!verified.valid) {
      throw new CrmDomainError(403, 'INVALID_WARRANT', verified.reason ?? 'Invalid merge warrant');
    }
    const merged = await runtime.repo.mergeRecords(ctx, objectSlug, winnerId, loserId, reason);
    const completion = await runtime.ledger.complete(verified.actionId, warrantToken, 'succeeded', winnerId);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_record_merged', {
      object_slug: objectSlug,
      winner_id: winnerId,
      loser_id: loserId,
      ledger_receipt_id: completion.receiptId,
    });
    return {
      handled: true,
      result: { ...merged, ledgerActionId: verified.actionId, ledgerReceiptId: completion.receiptId },
    };
  }

  return { handled: false };
}
