import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import {
  CRM_MCP_TOOLS,
  getMcpZodSchema,
  handleCrmMcpRequest,
  isZodDerivedMcpInputSchema,
  toMcpStructuredObject,
} from '../dist/index.js';
import { zodToMcpInputSchema } from '../dist/schema.js';

const SAMPLE_UUID = '00000000-0000-4000-8000-000000000001';
const SAMPLE_UUID_2 = '00000000-0000-4000-8000-000000000002';

function isPlainJsonObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sampleForSchema(schema, depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > 8) return 'sample';
  if ('const' in schema) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    return sampleForSchema(schema.oneOf[0], depth + 1);
  }
  let effective = schema;
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    if (schema.properties) {
      const branch = schema.anyOf[0];
      effective = {
        ...schema,
        anyOf: undefined,
        required: [
          ...(Array.isArray(schema.required) ? schema.required : []),
          ...(Array.isArray(branch.required) ? branch.required : []),
        ],
      };
    } else {
      const nonNull = schema.anyOf.find((b) => b.type !== 'null') ?? schema.anyOf[0];
      return sampleForSchema(nonNull, depth + 1);
    }
  }
  const rawType = effective.type;
  const primary = Array.isArray(rawType)
    ? rawType.find((t) => t !== 'null') ?? 'string'
    : rawType ?? (effective.properties ? 'object' : 'string');

  if (primary === 'null') return null;
  if (primary === 'boolean') return true;
  if (primary === 'integer') return typeof effective.minimum === 'number' ? Math.max(1, effective.minimum) : 1;
  if (primary === 'number') return typeof effective.minimum === 'number' ? effective.minimum : 0.5;
  if (primary === 'string') {
    if (effective.format === 'uuid') return SAMPLE_UUID;
    if (effective.format === 'email') return 'buyer@acme.example';
    if (effective.format === 'uri' || effective.format === 'url') return 'https://acme.example/resource';
    if (effective.format === 'date-time') return '2026-10-01T12:00:00.000Z';
    if (effective.format === 'date') return '2026-10-01';
    if (effective.pattern === '^[A-Z]{3}$') return 'USD';
    if (effective.pattern?.includes('connect|env|vault')) return 'env:CRM_TEST_SECRET';
    return 'sample_slug';
  }
  if (primary === 'array') {
    const count = typeof effective.minItems === 'number' ? Math.max(1, effective.minItems) : 1;
    return Array.from({ length: count }, () => sampleForSchema(effective.items ?? { type: 'string' }, depth + 1));
  }
  if (primary === 'object') {
    const out = {};
    const props = effective.properties ?? {};
    const req = new Set(Array.isArray(effective.required) ? effective.required : []);
    for (const [k, v] of Object.entries(props)) {
      if (req.has(k)) out[k] = sampleForSchema(v, depth + 1);
    }
    return out;
  }
  return {};
}

function makeRealisticRuntime() {
  const genericAsync = async () => ({ ok: true, id: SAMPLE_UUID });
  const repo = new Proxy(
    {
      queryRecords: async () => ({ rows: [{ id: SAMPLE_UUID, title: 'Acme' }], nextCursor: null, sql: 'SELECT 1' }),
      getRecord: async (_ctx, slug, id) => ({
        record: { id, object_slug: slug, stage_slug: 'discovery', amount_cents: 10000, currency: 'USD' },
      }),
      // Matches real CrmRepository.getRecordHistory return type (bare array of history rows)
      getRecordHistory: async () => [
        {
          id: SAMPLE_UUID,
          field_slug: 'stage_slug',
          old_value: 'qualified',
          new_value: 'proposal',
          changed_at: '2026-12-01T10:00:00.000Z',
        },
      ],
      getTodayBriefing: async () => ({ openDeals: 1 }),
      getPipelineBoard: async () => ({ stages: [] }),
      getRecordContext: async (_ctx, slug, id) => ({
        record: { id, object_slug: slug },
        tasks: [],
        activities: [],
        related: {},
      }),
      getMetadata: async () => ({ objects: [] }),
      createRecord: async (_ctx, slug, data) => ({ id: SAMPLE_UUID, object_slug: slug, ...data }),
      updateRecord: async (_ctx, slug, id, patch) => ({ id, object_slug: slug, ...patch }),
      executeComposite: async () => ({ results: [] }),
      createTask: async (_ctx, data) => ({ id: SAMPLE_UUID, ...data }),
      createActivity: async (_ctx, data) => ({ id: SAMPLE_UUID, ...data }),
      createLink: async (_ctx, data) => ({ id: SAMPLE_UUID, ...data }),
      createQuote: async (_ctx, dealId, data) => ({
        quote: {
          id: SAMPLE_UUID,
          deal_id: dealId,
          version_num: 1,
          total_cents: 1000,
          currency: data.currency ?? 'USD',
        },
      }),
      getQuote: async (_ctx, id) => ({
        id,
        deal_id: SAMPLE_UUID,
        status: 'draft',
        total_cents: 1000,
        currency: 'USD',
        version_num: 1,
        title: 'Q1',
      }),
      markQuotePendingApproval: async () => ({}),
      markQuoteIssued: async (_ctx, id) => ({ id, status: 'sent' }),
      recordQuoteDeliveryAttempt: async (_ctx, id) => ({ id, status: 'draft' }),
      listQuoteLineItems: async () => [],
      mergeRecords: async () => ({ merged: true, winner_id: SAMPLE_UUID, loser_id: SAMPLE_UUID_2 }),
      upsertListEntry: async () => ({ id: SAMPLE_UUID }),
      removeListEntry: async () => ({ removed: true }),
      listViews: async () => [],
      findDuplicateCandidates: async () => [],
    },
    { get: (t, p) => (p in t ? t[p] : genericAsync) },
  );

  const base = {
    repo,
    phase2: {
      listPortalTokens: async () => [],
      revokePortalToken: async (_ctx, id) => ({ id }),
      createPortalToken: async (_ctx, data) => ({ id: SAMPLE_UUID, ...data }),
      findActiveQuoteRoomToken: async () => null,
    },
    ledger: {
      propose: async () => ({
        status: 'pending_approval',
        actionId: 'act_mcp_obj_1',
        approvalUrl: 'https://app.example/approve/1',
      }),
      verifyWarrant: async () => ({ valid: true, actionId: 'act_mcp_obj_1' }),
      complete: async () => ({ receiptId: 'rcpt_mcp_obj_1' }),
    },
    mail: new SandboxMailTransport(),
    mailFrom: 'quotes@archway.example',
    replyToDomain: 'inbound.archway.example',
    replySigningSecret: 'mcp_contract_reply_secret_32bytes_min',
    portalSigningSecret: 'mcp_contract_portal_secret_32bytes_min',
    portalsBaseUrl: 'https://portals.archway.example',
    publicBaseUrl: 'https://api.archway.example',
    // Matches real apps/api listMemories callback return type (bare array)
    listMemories: async () => [
      { id: SAMPLE_UUID, object_slug: 'deal', record_id: SAMPLE_UUID_2, category: 'objection', summary: 'Net-60 requested' },
    ],
    listEmailTemplates: async () => [
      { slug: 'sample_slug', subject_template: 'Hi {{name}}', body_template: 'Body' },
    ],
    listInboxThreads: async () => [],
    listPipelines: async () => [],
    getPipeline: async (_ctx, slug) => ({
      id: SAMPLE_UUID,
      slug,
      archived_at: null,
      stages: [{ slug: 'sample_slug', stage_category: 'open', stage_gate_json: null }],
    }),
    inspectStageUpdateWeakening: async () => ({
      stage: { slug: 'sample_slug' },
      weakening: { weakened: false, reasons: [] },
    }),
    inspectReplaceStages: async () => ({
      removed_stages: [],
      total_deals_to_migrate: 0,
      weakened_stages: [],
    }),
    releaseLease: async (_ctx, input) => ({
      released: true,
      object_slug: input.object_slug,
      record_id: input.record_id,
    }),
    logAgentRun: async () => ({ id: SAMPLE_UUID }),
    queueProposal: async () => ({ id: SAMPLE_UUID }),
    updateStage: async () => ({
      pipeline: { id: SAMPLE_UUID },
      weakening: { weakened: false, reasons: [] },
    }),
  };

  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop === 'string') return genericAsync;
      return undefined;
    },
  });
}

describe('MCP 2025-06-18 structuredContent object contract and 94/94 Zod schema provenance (Round 7 P1-2)', () => {
  const adminCtx = {
    orgId: 'org_mcp_2025_contract',
    actorId: 'admin_1',
    actorKind: 'person',
    sourceKind: 'mcp',
    role: 'admin',
  };

  it('proves ALL 94 registered MCP tools derive their inputSchema from a runtime Zod schema', async () => {
    assert.equal(CRM_MCP_TOOLS.length, 94, `expected 94 MCP tools, got ${CRM_MCP_TOOLS.length}`);

    const missingProvenance = [];
    for (const tool of CRM_MCP_TOOLS) {
      if (!isZodDerivedMcpInputSchema(tool.inputSchema)) {
        missingProvenance.push(tool.name);
        continue;
      }
      const zodSchema = getMcpZodSchema(tool.inputSchema);
      assert.ok(zodSchema && typeof zodSchema.safeParse === 'function', `${tool.name} missing runtime Zod schema`);
      assert.equal(tool.inputSchema.type, 'object', `${tool.name} inputSchema must be top-level object`);

      // JSON serialization sent via tools/list must remain pure JSON Schema with no leaked metadata
      const roundTripped = JSON.parse(JSON.stringify(tool.inputSchema));
      assert.equal(roundTripped.type, 'object');
      assert.equal(isZodDerivedMcpInputSchema(roundTripped), false);
    }

    assert.deepEqual(
      missingProvenance,
      [],
      `Found MCP tools with handwritten non-Zod inputSchema (${missingProvenance.length}): ${missingProvenance.join(', ')}`,
    );

    // Passing a raw handwritten JSON schema object to zodToMcpInputSchema must fail loudly
    assert.throws(
      () => zodToMcpInputSchema({ type: 'object', properties: { id: { type: 'string' } } }),
      TypeError,
    );

    // tools/list returns all 94 tools with object schemas
    const listRes = await handleCrmMcpRequest(makeRealisticRuntime(), adminCtx, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
    });
    assert.equal(listRes.result.tools.length, 94);
  });

  it('wraps crm_get_record_history and crm_list_deal_memories bare arrays into semantic MCP 2025-06-18 object envelopes', async () => {
    const runtime = makeRealisticRuntime();

    const historyRes = await handleCrmMcpRequest(runtime, adminCtx, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'crm_get_record_history',
        arguments: { object: 'deal', id: SAMPLE_UUID },
      },
    });
    assert.equal(historyRes.result.isError, undefined);
    const historySc = historyRes.result.structuredContent;
    assert.equal(isPlainJsonObject(historySc), true, 'crm_get_record_history structuredContent must be an object');
    assert.equal(Array.isArray(historySc.history), true);
    assert.equal(historySc.count, 1);
    assert.equal(historySc.history[0].field_slug, 'stage_slug');
    assert.deepEqual(JSON.parse(historyRes.result.content[0].text), historySc);

    const memRes = await handleCrmMcpRequest(runtime, adminCtx, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'crm_list_deal_memories',
        arguments: { object_slug: 'deal', record_id: SAMPLE_UUID_2 },
      },
    });
    assert.equal(memRes.result.isError, undefined);
    const memSc = memRes.result.structuredContent;
    assert.equal(isPlainJsonObject(memSc), true, 'crm_list_deal_memories structuredContent must be an object');
    assert.equal(Array.isArray(memSc.memories), true);
    assert.equal(memSc.count, 1);
    assert.equal(memSc.memories[0].category, 'objection');
    assert.deepEqual(JSON.parse(memRes.result.content[0].text), memSc);
  });

  it('guarantees toMcpStructuredObject and handleCrmMcpRequest NEVER emit a non-object structuredContent', async () => {
    assert.deepEqual(toMcpStructuredObject({ ok: true }), { ok: true });
    assert.deepEqual(toMcpStructuredObject([1, 2]), { items: [1, 2] });
    assert.deepEqual(toMcpStructuredObject('hello'), { value: 'hello' });
    assert.deepEqual(toMcpStructuredObject(42), { value: 42 });
    assert.deepEqual(toMcpStructuredObject(true), { value: true });
    assert.deepEqual(toMcpStructuredObject(null), { value: null });
    assert.deepEqual(toMcpStructuredObject(undefined), { value: null });
    assert.deepEqual(toMcpStructuredObject(new Date('2026-10-01T00:00:00.000Z')), {
      value: '2026-10-01T00:00:00.000Z',
    });

    // Simulate hostile runtime callbacks returning bare arrays, primitives, and null
    const badReturns = [[{ id: 'x' }], 'plain-string', 123, false, null, undefined];
    for (let i = 0; i < badReturns.length; i += 1) {
      const val = badReturns[i];
      const runtime = {
        ...makeRealisticRuntime(),
        listPlaybooks: async () => val,
      };
      const res = await handleCrmMcpRequest(runtime, adminCtx, {
        jsonrpc: '2.0',
        id: 200 + i,
        method: 'tools/call',
        params: { name: 'crm_list_playbooks', arguments: {} },
      });
      assert.equal(res.result.isError, undefined);
      const sc = res.result.structuredContent;
      assert.equal(isPlainJsonObject(sc), true, `structuredContent must be object for raw return ${JSON.stringify(val)}`);
      const parsedText = JSON.parse(res.result.content[0].text);
      assert.equal(isPlainJsonObject(parsedText), true);
      assert.deepEqual(parsedText, sc);
    }
  });

  it('invokes ALL 94 tools via tools/call and verifies every structuredContent is a plain JSON object matching content[0].text', async () => {
    const runtime = makeRealisticRuntime();
    let id = 1000;

    for (const tool of CRM_MCP_TOOLS) {
      id += 1;
      const args = sampleForSchema(tool.inputSchema);
      const res = await handleCrmMcpRequest(runtime, adminCtx, {
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: tool.name, arguments: args },
      });
      assert.equal(
        res.result?.isError,
        undefined,
        `${tool.name} failed with args=${JSON.stringify(args)}: ${res.result?.content?.[0]?.text}`,
      );
      const sc = res.result.structuredContent;
      assert.equal(
        isPlainJsonObject(sc),
        true,
        `${tool.name} returned non-object structuredContent: ${JSON.stringify(sc)}`,
      );
      const textPayload = JSON.parse(res.result.content[0].text);
      assert.deepEqual(textPayload, JSON.parse(JSON.stringify(sc)), `${tool.name} content[0].text must match structuredContent`);
    }
  });
});
