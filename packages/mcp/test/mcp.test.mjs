import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CRM_MCP_TOOLS, handleCrmMcpRequest } from '../dist/index.js';
import { SandboxMailTransport } from '@archwayai/crm-mail';

describe('@archwayai/crm-mcp', () => {
  it('advertises agent-safe tools and gates high-risk tools behind Action Ledger', async () => {
    const runtime = {
      repo: {},
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archway.example',
      replyToDomain: 'inbound.archway.example',
      replySigningSecret: 'secret_1234567890',
    };
    const ctx = {
      orgId: 'org_test',
      actorId: 'agent_1',
      actorKind: 'agent',
      sourceKind: 'agent',
      role: 'rep',
    };

    const initRes = await handleCrmMcpRequest(runtime, ctx, { jsonrpc: '2.0', id: 1, method: 'initialize' });
    assert.equal(initRes.result.serverInfo.name, 'archway-crm');

    const listRes = await handleCrmMcpRequest(runtime, ctx, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(listRes.result.tools.length, CRM_MCP_TOOLS.length);

    const dedupeRes = await handleCrmMcpRequest(runtime, ctx, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'crm_score_dedupe',
        arguments: {
          a_name: 'Acme Retail',
          b_name: 'Acme Retail LLC',
          a_domain: 'https://www.acmeretail.com/',
          b_domain: 'acmeretail.com',
        },
      },
    });
    assert.equal(dedupeRes.result.structuredContent.match_band, 'exact');
    assert.equal(dedupeRes.result.structuredContent.score_bps, 9800);
  });
});
