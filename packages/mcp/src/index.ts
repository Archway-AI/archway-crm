import { RbacDeniedError } from '@archwayai/crm-contracts';
import { CrmDomainError, type ActorContext } from '@archwayai/crm-db';
import type { CrmMcpRuntime, JsonRpcRequest, McpToolDefinition } from './runtime-types.js';
import {
  getMcpZodSchema,
  isZodDerivedMcpInputSchema,
  MCP_TOOL_ZOD_SCHEMAS,
  MCP_ZOD_SCHEMA_PROVENANCE,
  zodToMcpInputSchema,
} from './schema.js';
import { dispatchAgentsKbGovernanceTool } from './tools/agents-kb-governance.js';
import { CORE_MCP_TOOLS, CRM_MCP_PROMPTS, CRM_MCP_RESOURCES } from './tools/catalog.js';
import { dispatchMailInboxCadencesTool } from './tools/mail-inbox-cadences.js';
import { dispatchRecordsAndRevenueTool } from './tools/records-and-revenue.js';
import { CRM_WAVE12_MCP_TOOLS, handleWave12McpTool } from './tools/wave12-tools.js';
import { CRM_V24_MCP_TOOLS, handleV24McpTool } from './v24-tools.js';
import { CRM_V25_PIPELINE_MCP_TOOLS, handleV25PipelineMcpTool } from './v25-pipeline-tools.js';

export * from './ledger.js';
export * from './local-ledger.js';
export * from './v24-tools.js';
export * from './v25-pipeline-tools.js';
export * from './tools/wave12-tools.js';
export {
  assertQuoteIssuable,
  deliverQuoteProposalEmail,
  executeGovernedQuoteSend,
} from './quote-delivery.js';
export type {
  CrmMcpRuntime,
  JsonRpcRequest,
  McpPromptDefinition,
  McpResourceDefinition,
  McpToolDefinition,
  McpToolDispatchResult,
} from './runtime-types.js';
export { getMcpZodSchema, isZodDerivedMcpInputSchema, MCP_ZOD_SCHEMA_PROVENANCE };
export { CRM_MCP_PROMPTS, CRM_MCP_RESOURCES };

export const CRM_MCP_TOOLS: McpToolDefinition[] = [
  ...CORE_MCP_TOOLS,
  ...[...CRM_V24_MCP_TOOLS, ...CRM_V25_PIPELINE_MCP_TOOLS].map((tool) => {
    const zodSchema = MCP_TOOL_ZOD_SCHEMAS[tool.name];
    return zodSchema ? { ...tool, inputSchema: zodToMcpInputSchema(zodSchema) } : tool;
  }),
  ...CRM_WAVE12_MCP_TOOLS,
];

const MCP_TOOL_BY_NAME = new Map<string, McpToolDefinition>(CRM_MCP_TOOLS.map((t) => [t.name, t]));

const SHADOW_MODE_SAFE_TOOLS = new Set([
  'crm_queue_proposal',
  'crm_claim_record',
  'crm_release_record',
  'crm_log_handoff',
]);

export function isMcpToolReadOnly(name: string): boolean {
  return MCP_TOOL_BY_NAME.get(name)?.annotations.readOnlyHint === true;
}

export function assertAgentToolPolicy(ctx: ActorContext, toolName: string): void {
  const principal = ctx.agentPrincipal;
  if (!principal) return;

  if (!principal.allowedTools.includes(toolName)) {
    throw new CrmDomainError(
      403,
      'TOOL_NOT_ALLOWED',
      `Agent principal '${principal.slug}' is not permitted to invoke tool '${toolName}'`,
    );
  }

  const toolDef = MCP_TOOL_BY_NAME.get(toolName);
  if (
    principal.autonomyRung === 'shadow_mode' &&
    toolDef &&
    !toolDef.annotations.readOnlyHint &&
    !SHADOW_MODE_SAFE_TOOLS.has(toolName)
  ) {
    throw new CrmDomainError(
      403,
      'SHADOW_MODE_ONLY',
      `Agent principal '${principal.slug}' is in shadow_mode and cannot execute mutating tool '${toolName}'. Invoke crm_simulate_action, crm_queue_proposal, or crm_log_handoff instead, or graduate autonomy_rung.`,
    );
  }
}

/**
 * Enforce MCP 2025-06-18 structuredContent contract: every tool result must serialize as a
 * plain JSON object (never a bare array, primitive, or null).
 */
export function toMcpStructuredObject(value: unknown): Record<string, unknown> {
  if (Array.isArray(value)) {
    return { items: value };
  }
  if (
    value !== null &&
    typeof value === 'object' &&
    !(value instanceof Date) &&
    !(value instanceof RegExp) &&
    !(value instanceof Map) &&
    !(value instanceof Set) &&
    !ArrayBuffer.isView(value)
  ) {
    return value as Record<string, unknown>;
  }
  return { value: value instanceof Date ? value.toISOString() : value === undefined ? null : value };
}

export async function handleCrmMcpRequest(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  rpc: JsonRpcRequest,
): Promise<Record<string, unknown> | null> {
  const hasId = Object.prototype.hasOwnProperty.call(rpc, 'id') && rpc.id !== undefined;
  const id = hasId ? (rpc.id ?? null) : null;
  const result = await dispatchCrmMcpRequest(runtime, ctx, rpc, id);
  return hasId ? result : null;
}

export async function dispatchCrmMcpRequest(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  rpc: JsonRpcRequest,
  id: string | number | null,
): Promise<Record<string, unknown>> {
  if (rpc.method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (typeof rpc.method === 'string' && rpc.method.startsWith('notifications/')) {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (rpc.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-06-18',
        serverInfo: { name: 'archway-crm', version: '2.7.0' },
        capabilities: { tools: {}, resources: {}, prompts: {} },
      },
    };
  }

  if (rpc.method === 'tools/list') {
    const allowed = ctx.agentPrincipal?.allowedTools;
    const tools = allowed ? CRM_MCP_TOOLS.filter((t) => allowed.includes(t.name)) : CRM_MCP_TOOLS;
    return { jsonrpc: '2.0', id, result: { tools } };
  }

  if (rpc.method === 'resources/list') {
    return { jsonrpc: '2.0', id, result: { resources: CRM_MCP_RESOURCES } };
  }

  if (rpc.method === 'resources/read') {
    const uri = String(rpc.params?.uri ?? '');
    try {
      let data: unknown;
      if (uri === 'crm://today') {
        assertAgentToolPolicy(ctx, 'crm_get_today_briefing');
        data = await runtime.repo.getTodayBriefing(ctx);
      } else if (uri === 'crm://pipeline/default') {
        assertAgentToolPolicy(ctx, 'crm_get_pipeline_board');
        data = await runtime.repo.getPipelineBoard(ctx);
      } else if (uri === 'crm://forecast/current') {
        assertAgentToolPolicy(ctx, 'crm_get_forecast');
        data = runtime.getForecast
          ? await runtime.getForecast(ctx)
          : { note: 'Forecast repository not attached' };
      } else if (uri === 'crm://agents/status') {
        if (ctx.agentPrincipal) {
          throw new CrmDomainError(403, 'TOOL_NOT_ALLOWED', 'Agent principals cannot inspect org agent status');
        }
        data = runtime.listAgentPrincipals
          ? await runtime.listAgentPrincipals(ctx)
          : { principals: [] };
      } else if (uri === 'crm://agents/runs') {
        assertAgentToolPolicy(ctx, 'crm_list_agent_runs');
        data = runtime.listAgentRuns ? await runtime.listAgentRuns(ctx, { limit: 40 }) : [];
      } else if (uri === 'crm://openapi') {
        data = runtime.getOpenApiSpec
          ? runtime.getOpenApiSpec()
          : { openapi: '3.1.0', info: { title: 'Archway CRM API' } };
      } else {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown resource URI: ${uri}` } };
      }
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(data) }],
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  if (rpc.method === 'prompts/list') {
    return { jsonrpc: '2.0', id, result: { prompts: CRM_MCP_PROMPTS } };
  }

  if (rpc.method === 'prompts/get') {
    const promptName = String(rpc.params?.name ?? '');
    const pArgs = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
    const promptDef = CRM_MCP_PROMPTS.find((p) => p.name === promptName);
    if (!promptDef) {
      return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown prompt: ${promptName}` } };
    }
    let text = '';
    if (promptName === 'triage_rotting_deals') {
      const slug = pArgs.pipeline_slug ? String(pArgs.pipeline_slug) : 'default';
      text = `1. Call crm_get_pipeline_board (pipeline_slug=${slug}) and crm_get_today_briefing.\n2. Identify deals exceeding their stage rotting SLA.\n3. For each rotting deal, inspect crm_list_deal_memories and simulate next stage readiness via crm_simulate_action before proposing tasks or follow-up emails.`;
    } else if (promptName === 'prepare_call_brief') {
      text = `1. Call crm_get_meeting_brief and crm_list_deal_memories for ${String(pArgs.object ?? 'deal')} ${String(pArgs.id ?? '<id>')}.\n2. Summarize open buyer objections, recent concessions, buying committee champions/blockers, and top 3 call talking points.`;
    } else if (promptName === 'draft_quote_revision') {
      text = `1. Call crm_get_360_context and crm_list_deal_memories for deal ${String(pArgs.deal_id ?? '<deal_id>')}.\n2. Context note: ${String(pArgs.discount_note ?? 'Review prior quote terms')}.\n3. Draft a revised quote with crm_create_quote (surfaces as a governed Decision Card on /today) and never send externally without an Action Ledger warrant.`;
    } else if (promptName === 'quarterly_forecast_review') {
      text = `1. Call crm_get_forecast (quarter=${String(pArgs.quarter ?? 'current')}) and crm_get_pipeline_board.\n2. Compare Commit + Closed Won against rep quotas, flag Commit deals missing Stage-Gate requirements via crm_simulate_action, and summarize gap-to-quota actions.`;
    }
    return {
      jsonrpc: '2.0',
      id,
      result: {
        description: promptDef.description,
        messages: [{ role: 'user', content: { type: 'text', text } }],
      },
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
      assertAgentToolPolicy(agentCtx, name);
      const value = await dispatchTool(runtime, agentCtx, name, args);
      const structured = toMcpStructuredObject(value);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(structured) }],
          structuredContent: structured,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code =
        err instanceof RbacDeniedError
          ? err.code
          : err instanceof CrmDomainError
            ? err.code
            : 'TOOL_ERROR';
      const details =
        err instanceof RbacDeniedError
          ? err.fields.length > 0
            ? { fields: err.fields }
            : undefined
          : err instanceof CrmDomainError
            ? err.details
            : undefined;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ code, message, ...(details ? { details } : {}) }) }],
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
  const toolDef = MCP_TOOL_BY_NAME.get(name);
  if (!toolDef) {
    throw new CrmDomainError(404, 'UNKNOWN_TOOL', `Unknown MCP tool '${name}'`);
  }
  if (ctx.role === 'read_only' && toolDef.annotations.readOnlyHint !== true) {
    throw new CrmDomainError(403, 'FORBIDDEN', `Read-only role cannot invoke mutating tool '${name}'`);
  }

  const recordsResult = await dispatchRecordsAndRevenueTool(runtime, ctx, name, args);
  if (recordsResult.handled) return recordsResult.result;

  const mailResult = await dispatchMailInboxCadencesTool(runtime, ctx, name, args);
  if (mailResult.handled) return mailResult.result;

  const agentsResult = await dispatchAgentsKbGovernanceTool(runtime, ctx, name, args);
  if (agentsResult.handled) return agentsResult.result;

  const v24Handled = await handleV24McpTool(runtime, ctx, name, args);
  if (v24Handled.handled) return v24Handled.result;

  const v25PipelineResult = await handleV25PipelineMcpTool(runtime, ctx, name, args);
  if (v25PipelineResult !== undefined) return v25PipelineResult;

  const wave12Handled = await handleWave12McpTool(runtime, ctx, name, args);
  if (wave12Handled.handled) return wave12Handled.result;

  throw new CrmDomainError(404, 'UNKNOWN_TOOL', `Unknown MCP tool '${name}'`);
}
