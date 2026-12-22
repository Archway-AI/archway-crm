import { compositeRequestSchema } from '@archwayai/crm-contracts';
import { CrmDomainError, type ActorContext, type CrmRepository } from '@archwayai/crm-db';
import { initKernel, type FilterNode, type SortSpec } from '@archwayai/crm-kernel-wasm';
import { buildSignedReplyTo, type TransactionalMailTransport } from '@archwayai/crm-mail';
import type { ActionLedgerPort } from './ledger.js';

export * from './ledger.js';

export interface McpToolDefinition {
  name: string;
  description: string;
  annotations: {
    readOnlyHint: boolean;
    idempotentHint: boolean;
    destructiveHint: boolean;
    requiresActionLedgerWarrant?: boolean;
  };
  inputSchema: Record<string, unknown>;
}

export const CRM_MCP_TOOLS: McpToolDefinition[] = [
  {
    name: 'crm_query_records',
    description: 'Query standard or custom CRM objects using a validated crm-kernel Filter AST (zero raw SQL).',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string' },
        filter: { type: 'object' },
        sort: { type: 'object' },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      required: ['object'],
    },
  },
  {
    name: 'crm_get_record',
    description: 'Fetch a single CRM record by ID, transparently resolving merge redirects.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string' },
        id: { type: 'string' },
      },
      required: ['object', 'id'],
    },
  },
  {
    name: 'crm_get_record_history',
    description: 'Fetch unlimited per-property field change history and Action Ledger receipts for a record.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        object: { type: 'string' },
        id: { type: 'string' },
        field: { type: 'string' },
      },
      required: ['object', 'id'],
    },
  },
  {
    name: 'crm_score_dedupe',
    description: 'Deterministically score whether two CRM contacts/companies are duplicates.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        a_name: { type: 'string' },
        b_name: { type: 'string' },
        a_domain: { type: 'string' },
        b_domain: { type: 'string' },
        a_email: { type: 'string' },
        b_email: { type: 'string' },
      },
      required: ['a_name', 'b_name'],
    },
  },
  {
    name: 'crm_composite',
    description: 'Execute up to 25 dependent create/upsert/update/link operations atomically in one Postgres transaction with @refId references.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        rollbackOnFail: { type: 'boolean' },
        operations: { type: 'array' },
      },
      required: ['operations'],
    },
  },
  {
    name: 'crm_issue_quote',
    description: 'Issue a versioned B2B quote via Lane 2 transactional mail. High-risk external side effect gated by Archway Action Ledger.',
    annotations: {
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: false,
      requiresActionLedgerWarrant: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        quote_id: { type: 'string' },
        recipient_email: { type: 'string' },
        warrant_token: { type: 'string' },
      },
      required: ['quote_id', 'recipient_email'],
    },
  },
];

export interface CrmMcpRuntime {
  repo: CrmRepository;
  mail: TransactionalMailTransport;
  mailFrom: string;
  replyToDomain: string;
  replySigningSecret: string;
  ledger?: ActionLedgerPort;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export async function handleCrmMcpRequest(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  rpc: JsonRpcRequest,
): Promise<Record<string, unknown>> {
  const id = rpc.id ?? null;

  if (rpc.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2026-07-28',
        serverInfo: { name: 'archway-crm', version: '0.1.0' },
        capabilities: { tools: {} },
      },
    };
  }

  if (rpc.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: CRM_MCP_TOOLS },
    };
  }

  if (rpc.method === 'tools/call') {
    const params = rpc.params ?? {};
    const name = String(params.name ?? '');
    const args = (params.arguments ?? {}) as Record<string, unknown>;
    const agentCtx: ActorContext = {
      ...ctx,
      actorKind: 'agent',
      sourceKind: 'agent',
    };

    try {
      const value = await dispatchTool(runtime, agentCtx, name, args);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(value) }],
          structuredContent: value,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = err instanceof CrmDomainError ? err.code : 'TOOL_ERROR';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ code, message }) }],
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${rpc.method}` },
  };
}

async function dispatchTool(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (name === 'crm_query_records') {
    return runtime.repo.queryRecords(ctx, String(args.object), {
      filter: (args.filter as FilterNode | undefined) ?? null,
      sort: (args.sort as SortSpec | undefined) ?? null,
      limit: args.limit ? Number(args.limit) : 50,
    });
  }

  if (name === 'crm_get_record') {
    return runtime.repo.getRecord(ctx, String(args.object), String(args.id));
  }

  if (name === 'crm_get_record_history') {
    return runtime.repo.getRecordHistory(
      ctx,
      String(args.object),
      String(args.id),
      args.field ? String(args.field) : undefined,
    );
  }

  if (name === 'crm_score_dedupe') {
    const k = await initKernel();
    return k.scoreDedupe({
      a_name: String(args.a_name ?? ''),
      b_name: String(args.b_name ?? ''),
      a_domain: args.a_domain ? String(args.a_domain) : null,
      b_domain: args.b_domain ? String(args.b_domain) : null,
      a_email: args.a_email ? String(args.a_email) : null,
      b_email: args.b_email ? String(args.b_email) : null,
    });
  }

  if (name === 'crm_composite') {
    const parsed = compositeRequestSchema.parse(args);
    return runtime.repo.executeComposite(ctx, parsed);
  }

  if (name === 'crm_issue_quote') {
    const quoteId = String(args.quote_id ?? '');
    const recipientEmail = String(args.recipient_email ?? '');
    const quote = await runtime.repo.getQuote(ctx, quoteId);

    if (!runtime.ledger) {
      throw new CrmDomainError(
        403,
        'LEDGER_REQUIRED',
        'Agent quote issuance fails closed when Action Ledger is not configured',
      );
    }

    const warrantToken = args.warrant_token ? String(args.warrant_token) : null;
    if (!warrantToken) {
      const proposal = await runtime.ledger.propose({
        action: 'crm.issue_quote',
        target: `quote:${quoteId}`,
        subject: `deal:${String(quote.deal_id)}`,
        input: {
          quoteId,
          recipientEmail,
          totalCents: Number(quote.total_cents),
          currency: String(quote.currency),
        },
        risk: 'high',
        amountCents: Number(quote.total_cents),
        currency: String(quote.currency),
        idempotencyKey: `crm:issue_quote:${quoteId}`,
      });
      if (proposal.status === 'pending_approval') {
        return {
          governed: 'pending_approval',
          actionId: proposal.actionId,
          approvalUrl: proposal.approvalUrl,
          next_action: 'Wait for human approval in Action Ledger Cockpit or Slack, then re-invoke with warrant_token.',
        };
      }
      if (proposal.status === 'denied') {
        throw new CrmDomainError(403, 'ACTION_DENIED', `Action Ledger denied quote issuance: ${proposal.reason}`);
      }
      return executeGovernedQuoteSend(runtime, ctx, quote, recipientEmail, proposal.warrantToken);
    }

    return executeGovernedQuoteSend(runtime, ctx, quote, recipientEmail, warrantToken);
  }

  throw new CrmDomainError(404, 'UNKNOWN_TOOL', `Unknown MCP tool '${name}'`);
}

export async function executeGovernedQuoteSend(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  quote: Record<string, unknown>,
  recipientEmail: string,
  warrantToken: string,
): Promise<Record<string, unknown>> {
  if (!runtime.ledger) {
    throw new CrmDomainError(403, 'LEDGER_REQUIRED', 'Action Ledger is required for governed quote issuance');
  }
  const verified = await runtime.ledger.verifyWarrant(warrantToken, 'crm.issue_quote');
  if (!verified.valid) {
    throw new CrmDomainError(403, 'INVALID_WARRANT', `Warrant verification failed: ${verified.reason ?? 'invalid'}`);
  }

  const replyTo = buildSignedReplyTo(
    `quote_${String(quote.id).replace(/-/g, '').slice(0, 16)}`,
    runtime.replyToDomain,
    runtime.replySigningSecret,
  );

  try {
    const sent = await runtime.mail.send({
      to: [recipientEmail],
      from: runtime.mailFrom,
      replyTo,
      subject: `Quote v${quote.version_num}: ${quote.title}`,
      text: `Hello,\n\nPlease review Quote v${quote.version_num} (${quote.title}) for ${quote.currency} ${(Number(quote.total_cents) / 100).toFixed(2)}.\nReply directly to this email to log feedback on the deal timeline.\n`,
      category: 'quote_proposal',
      idempotencyKey: verified.actionId,
      tags: { deal_id: String(quote.deal_id), quote_id: String(quote.id) },
    });

    const completion = await runtime.ledger.complete(
      verified.actionId,
      warrantToken,
      'succeeded',
      sent.messageId,
    );

    const updated = await runtime.repo.markQuoteIssued(
      { ...ctx, ledgerReceiptId: completion.receiptId },
      String(quote.id),
      {
        ledgerActionId: verified.actionId,
        ledgerReceiptId: completion.receiptId,
        providerMessageId: sent.messageId,
      },
    );

    return {
      status: 'sent',
      quote: updated,
      provider: sent.provider,
      providerMessageId: sent.messageId,
      replyTo: sent.replyTo,
      ledgerActionId: verified.actionId,
      ledgerReceiptId: completion.receiptId,
    };
  } catch (err) {
    await runtime.ledger.complete(verified.actionId, warrantToken, 'failed').catch(() => {});
    throw err;
  }
}
