import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CRM_MCP_TOOLS, handleCrmMcpRequest } from '../dist/index.js';

const runtime = {
  repo: { getTodayBriefing: async () => ({ openDeals: 3 }) },
  getForecast: async () => ({ commit_cents: 1 }),
  listAgentPrincipals: async () => [{ slug: 'other-bot' }],
};

const human = { orgId: 'org_test', actorId: 'rep_1', actorKind: 'person', sourceKind: 'ui', role: 'admin' };
const agent = (allowedTools) => ({
  ...human,
  actorId: 'agent:bot',
  actorKind: 'agent',
  sourceKind: 'agent',
  agentPrincipal: { id: 'ag_1', slug: 'bot', autonomyRung: 'bounded_autonomous', allowedTools, maxMutationsPerHour: 10, maxAutoDealCents: 0 },
});

const rpc = (ctx, method, params) => handleCrmMcpRequest(runtime, ctx, { jsonrpc: '2.0', id: 1, method, params });
const listed = async (ctx) => (await rpc(ctx, 'tools/list')).result.tools.map((t) => t.name);
const call = async (ctx, name) => (await rpc(ctx, 'tools/call', { name, arguments: {} })).result;

describe('MCP tool policy for agent principals', () => {
  it('lists and runs nothing for an empty allowlist', async () => {
    assert.deepEqual(await listed(agent([])), []);
    for (const tool of CRM_MCP_TOOLS) {
      const result = await call(agent([]), tool.name);
      assert.equal(result.isError, true, tool.name);
      assert.match(result.content[0].text, /not permitted/, tool.name);
    }
  });

  it('matches names exactly, so wildcard entries grant nothing', async () => {
    for (const allowed of [['*'], ['crm_*'], ['crm_get_*']]) {
      assert.deepEqual(await listed(agent(allowed)), [], allowed[0]);
      assert.match((await call(agent(allowed), 'crm_get_forecast')).content[0].text, /not permitted/, allowed[0]);
    }
  });

  it('lists and runs exactly the named tools', async () => {
    const ctx = agent(['crm_get_forecast']);
    assert.deepEqual(await listed(ctx), ['crm_get_forecast']);
    assert.deepEqual((await call(ctx, 'crm_get_forecast')).structuredContent, { commit_cents: 1 });
    assert.match((await call(ctx, 'crm_get_today_briefing')).content[0].text, /not permitted/);
  });

  it('refuses each pipeline tool to an agent that does not name it, however close the name', async () => {
    for (const tool of ['crm_list_pipelines', 'crm_manage_pipeline', 'crm_manage_pipeline_stages', 'crm_transfer_deal_pipeline']) {
      const others = CRM_MCP_TOOLS.map((t) => t.name).filter((name) => name !== tool);
      assert.match((await call(agent(others), tool)).content[0].text, /TOOL_NOT_ALLOWED/, tool);
    }
    assert.match((await call(agent(['crm_manage_pipeline']), 'crm_manage_pipeline_stages')).content[0].text, /TOOL_NOT_ALLOWED/);
  });

  it('refuses the agent status resource to every agent principal and serves it to a person', async () => {
    const read = (ctx) => rpc(ctx, 'resources/read', { uri: 'crm://agents/status' });
    for (const allowed of [[], ['*'], CRM_MCP_TOOLS.map((t) => t.name)]) {
      assert.ok((await read(agent(allowed))).error, `${allowed.length} tools`);
    }
    assert.match((await read(human)).result.contents[0].text, /other-bot/);
  });

  it('gates resources behind the matching tool name', async () => {
    const read = (ctx) => rpc(ctx, 'resources/read', { uri: 'crm://today' });
    assert.ok((await read(agent([]))).error);
    assert.ok((await read(agent(['crm_get_today_briefing']))).result);
  });

  it('leaves people unrestricted', async () => {
    assert.equal((await listed(human)).length, CRM_MCP_TOOLS.length);
  });
});
