#!/usr/bin/env node
/**
 * Example 03: MCP 2025-06-18 Streamable HTTP JSON-RPC flow.
 * Initializes the MCP session, lists tools, invokes a read-only Wave 12 tool,
 * and demonstrates the Action Ledger warrant proposal flow on a governed write.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

async function mcpRpc({ baseUrl, token, orgId, id, method, params }) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      ...(orgId ? { 'x-archway-org-id': orgId } : {}),
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    }),
  });
  if (!res.ok) {
    throw new Error(`MCP HTTP ${res.status}: ${await res.text()}`);
  }
  const body = await res.json();
  if (body.error) {
    throw new Error(`MCP error ${body.error.code}: ${body.error.message}`);
  }
  return body.result;
}

export async function runMcpWarrantFlowExample({
  baseUrl = process.env.ARCHWAY_CRM_API_URL ?? 'http://127.0.0.1:4201',
  token = process.env.ARCHWAY_CRM_AGENT_KEY ?? process.env.ARCHWAY_CRM_TOKEN ?? 'acrm_ag.org_demo.example',
  orgId = process.env.ARCHWAY_CRM_ORG_ID ?? 'org_demo',
  companyId = process.env.ARCHWAY_CRM_COMPANY_ID ?? '11111111-1111-4111-8111-111111111111',
  warrantToken = process.env.ARCHWAY_CRM_WARRANT_TOKEN ?? '',
} = {}) {
  const init = await mcpRpc({
    baseUrl,
    token,
    orgId,
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'example-03', version: '1.0.0' } },
  });

  const listed = await mcpRpc({
    baseUrl,
    token,
    orgId,
    id: 2,
    method: 'tools/list',
    params: {},
  });

  const metricsCall = await mcpRpc({
    baseUrl,
    token,
    orgId,
    id: 3,
    method: 'tools/call',
    params: {
      name: 'crm_get_saas_metrics',
      arguments: { cohort_grain: 'quarter', currency: 'USD' },
    },
  });

  const subscriptionArgs = {
    company_id: companyId,
    plan_name: 'Growth Annual',
    currency: 'USD',
    billing_interval: 'annual',
    current_arr_cents: 2400000,
    current_mrr_cents: 200000,
    started_on: '2026-01-01',
    current_term_start: '2026-01-01',
    current_term_end: '2026-12-31',
  };

  // Step 1: Call without warrant_token to receive an Action Ledger approval proposal.
  const proposalCall = await mcpRpc({
    baseUrl,
    token,
    orgId,
    id: 4,
    method: 'tools/call',
    params: {
      name: 'crm_create_subscription',
      arguments: subscriptionArgs,
    },
  });

  // Step 2: When an approved warrant_token is supplied, redeem it to execute the write.
  let redeemed = null;
  if (warrantToken) {
    const redeemCall = await mcpRpc({
      baseUrl,
      token,
      orgId,
      id: 5,
      method: 'tools/call',
      params: {
        name: 'crm_create_subscription',
        arguments: { ...subscriptionArgs, warrant_token: warrantToken },
      },
    });
    redeemed = redeemCall.structuredContent;
  }

  const saasMetrics = metricsCall.structuredContent?.metrics;
  return {
    protocol_version: init.protocolVersion,
    tool_count: listed.tools.length,
    ndr_bps: saasMetrics?.consolidated?.ndr_bps ?? saasMetrics?.by_currency?.[0]?.ndr_bps ?? null,
    governed: proposalCall.structuredContent.governed,
    action_id: proposalCall.structuredContent.actionId,
    approval_url: proposalCall.structuredContent.approvalUrl,
    redeemed_receipt_id: redeemed?.ledgerReceiptId ?? null,
  };
}

const isEntry =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntry) {
  runMcpWarrantFlowExample()
    .then((summary) => {
      console.log(JSON.stringify({ ok: true, example: '03-mcp-agent-warrant-flow', ...summary }, null, 2));
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
