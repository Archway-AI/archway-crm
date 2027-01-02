import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { customAnalyticsQuerySchema } from '@archwayai/crm-contracts';
import { CrmDomainError } from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { CRM_MCP_TOOLS, handleCrmMcpRequest } from '../dist/index.js';

const SAMPLE_UUID = '00000000-0000-4000-8000-000000000001';
const SAMPLE_UUID_2 = '00000000-0000-4000-8000-000000000002';

/**
 * Pure JSON-Schema sample value generator. Uses ONLY JSON Schema keywords
 * (type, const, enum, format, pattern, minimum, maximum, minLength, minItems,
 * properties, required, items, additionalProperties, oneOf, anyOf) — never
 * infers formats from property names, so any missing format/pattern/required
 * constraint in a tool's published inputSchema fails the contract test.
 */
function sampleStringForPattern(pattern, minLength = 1) {
  if (!pattern) return 'sample_value'.padEnd(Math.max(1, minLength), 'x');
  if (pattern === '^[A-Z]{3}$') return 'USD';
  if (pattern.includes('connect|env|vault|custody|secret')) return 'env:CRM_TEST_SECRET';
  if (pattern.includes('[a-fA-F0-9:]')) return 'ab'.repeat(32);
  if (pattern.includes('[a-z][a-z0-9_')) return 'sample_slug';
  if (pattern.includes('[A-Za-z][A-Za-z0-9_')) return 'ref_one';
  if (pattern.includes('\\d{4}-\\d{2}-\\d{2}')) return '2026-10-01';
  if (pattern.includes('\\d{4}-Q[1-4]')) return '2026-Q4';
  if (pattern.startsWith('^[^\\r\\n')) return 'header_token_1';
  return 'sample_slug'.padEnd(Math.max(1, minLength), 'x');
}

function generateValueFromJsonSchema(schema, { includeOptional = false } = {}, depth = 0) {
  if (!schema || typeof schema !== 'object' || depth > 10) return 'sample_value';

  if ('const' in schema) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0];

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    return generateValueFromJsonSchema(schema.oneOf[0], { includeOptional }, depth + 1);
  }

  // Merge anyOf requirement branches onto the base object schema when present
  let effectiveSchema = schema;
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    if (schema.properties) {
      const branch = schema.anyOf[0];
      effectiveSchema = {
        ...schema,
        anyOf: undefined,
        required: [
          ...(Array.isArray(schema.required) ? schema.required : []),
          ...(Array.isArray(branch.required) ? branch.required : []),
        ],
      };
    } else {
      const hasOpaqueLeaf = (node) =>
        Boolean(
          node &&
            typeof node === 'object' &&
            ((node.type === 'object' && !node.properties && node.additionalProperties === true) ||
              (node.items && hasOpaqueLeaf(node.items)) ||
              (node.properties && Object.values(node.properties).some((p) => hasOpaqueLeaf(p)))),
        );
      const nonNullBranches = schema.anyOf.filter((b) => b.type !== 'null');
      const preferred = nonNullBranches.find((b) => !hasOpaqueLeaf(b)) ?? nonNullBranches[0] ?? schema.anyOf[0];
      return generateValueFromJsonSchema(preferred, { includeOptional }, depth + 1);
    }
  }

  const rawType = effectiveSchema.type;
  const primaryType = Array.isArray(rawType)
    ? rawType.find((t) => t !== 'null') ?? 'string'
    : rawType ?? (effectiveSchema.properties ? 'object' : 'string');

  if (primaryType === 'null') return null;
  if (primaryType === 'boolean') return true;
  if (primaryType === 'integer') {
    const min = typeof effectiveSchema.minimum === 'number' ? effectiveSchema.minimum : 1;
    const max = typeof effectiveSchema.maximum === 'number' ? effectiveSchema.maximum : min + 10;
    return Math.min(Math.max(1, min), max);
  }
  if (primaryType === 'number') {
    const min = typeof effectiveSchema.minimum === 'number' ? effectiveSchema.minimum : 0;
    const max = typeof effectiveSchema.maximum === 'number' ? effectiveSchema.maximum : min + 1;
    return Math.min(Math.max(0.5, min), max);
  }
  if (primaryType === 'string') {
    if (effectiveSchema.format === 'uuid') return SAMPLE_UUID;
    if (effectiveSchema.format === 'email') return 'buyer@acme.example';
    if (effectiveSchema.format === 'uri' || effectiveSchema.format === 'url') return 'https://acme.example/resource';
    if (effectiveSchema.format === 'date-time') return '2026-10-01T12:00:00.000Z';
    if (effectiveSchema.format === 'date') return '2026-10-01';
    const minLen = typeof effectiveSchema.minLength === 'number' ? effectiveSchema.minLength : 3;
    const val = sampleStringForPattern(effectiveSchema.pattern, minLen);
    return val.length < minLen ? val.padEnd(minLen, 'x') : val;
  }
  if (primaryType === 'array') {
    const count = typeof effectiveSchema.minItems === 'number' ? Math.max(1, effectiveSchema.minItems) : 1;
    const itemSchema = effectiveSchema.items ?? { type: 'string' };
    const arr = [];
    for (let i = 0; i < count; i += 1) {
      arr.push(generateValueFromJsonSchema(itemSchema, { includeOptional }, depth + 1));
    }
    return arr;
  }
  if (primaryType === 'object') {
    const props = effectiveSchema.properties ?? {};
    const required = new Set(Array.isArray(effectiveSchema.required) ? effectiveSchema.required : []);
    const out = {};
    for (const [key, propSchema] of Object.entries(props)) {
      if (includeOptional || required.has(key)) {
        out[key] = generateValueFromJsonSchema(propSchema, { includeOptional }, depth + 1);
      }
    }
    return out;
  }
  return {};
}

function enumerateToolSchemaBranches(inputSchema) {
  if (Array.isArray(inputSchema.oneOf) && inputSchema.oneOf.length > 0) {
    return inputSchema.oneOf.map((branch, idx) => {
      const bProps = branch.properties ?? {};
      const tag =
        bProps.action?.const ??
        bProps.action?.enum?.[0] ??
        bProps.kind?.const ??
        bProps.recipe?.const ??
        `branch_${idx}`;
      return { label: String(tag), schema: branch };
    });
  }
  if (Array.isArray(inputSchema.anyOf) && inputSchema.anyOf.length > 0 && inputSchema.properties) {
    return inputSchema.anyOf.map((branch, idx) => ({
      label: `anyOf_${(branch.required ?? [idx]).join('+')}`,
      schema: {
        ...inputSchema,
        anyOf: undefined,
        required: [
          ...(Array.isArray(inputSchema.required) ? inputSchema.required : []),
          ...(Array.isArray(branch.required) ? branch.required : []),
        ],
      },
    }));
  }
  return [{ label: 'default', schema: inputSchema }];
}

function makeContractBoundaryRuntime() {
  const genericAsync = async () => ({
    ok: true,
    id: SAMPLE_UUID,
    status: 'ok',
    rows: [],
    pipelines: [],
    stages: [],
  });

  const repo = new Proxy(
    {
      queryRecords: async (_ctx, _slug, opts) => ({ rows: [], nextCursor: null, sql: 'SELECT 1', opts }),
      getRecord: async (_ctx, slug, id) => ({
        record: { id, object_slug: slug, stage_slug: 'discovery', amount_cents: 10000, currency: 'USD' },
      }),
      getRecordHistory: async () => ({ history: [] }),
      getTodayBriefing: async () => ({ openDeals: 0 }),
      getPipelineBoard: async () => ({ stages: [] }),
      getRecordContext: async (_ctx, slug, id) => ({
        record: { id, object_slug: slug },
        tasks: [],
        activities: [],
        related: {},
      }),
      getMetadata: async () => ({ objects: [] }),
      createRecord: async (_ctx, slug, data) => ({ id: SAMPLE_UUID, object_slug: slug, ...data }),
      updateRecord: async (_ctx, slug, id, patch) => ({
        id,
        object_slug: slug,
        stage_slug: patch.stage_slug ?? 'proposal',
        ...patch,
      }),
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
      mergeRecords: async () => ({ merged: true }),
      upsertListEntry: async () => ({ id: SAMPLE_UUID }),
      removeListEntry: async () => ({ removed: true }),
      listViews: async () => [],
      findDuplicateCandidates: async () => [],
    },
    { get: (t, p) => (p in t ? t[p] : genericAsync) },
  );

  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
        actionId: 'act_contract_1',
        approvalUrl: 'https://app.example/approve/1',
      }),
      verifyWarrant: async () => ({ valid: true, actionId: 'act_contract_1' }),
      complete: async () => ({ receiptId: 'rcpt_contract_1' }),
    },
    mail: new SandboxMailTransport(),
    mailFrom: 'quotes@archway.example',
    replyToDomain: 'inbound.archway.example',
    replySigningSecret: 'contract_test_reply_signing_secret_32bytes',
    portalSigningSecret: 'contract_test_portal_signing_secret_32bytes',
    portalsBaseUrl: 'https://portals.archway.example',
    publicBaseUrl: 'https://api.archway.example',
    // Mirror real downstream runtime contract validators for callback-delegated tools
    runCustomAnalytics: async (_ctx, input) => {
      const parsed = customAnalyticsQuerySchema.parse(input);
      return { object_slug: parsed.object_slug, metric: parsed.metric, rows: [] };
    },
    manageDealRoom: async (_ctx, input) => {
      const action = String(input.action ?? '');
      if (action === 'list_milestones') {
        if (!UUID_RE.test(String(input.deal_id ?? ''))) throw new CrmDomainError(422, 'INVALID_DEAL_ROOM_INPUT', 'deal_id must be uuid');
        return { milestones: [] };
      }
      if (action === 'upsert_milestone') {
        if (!UUID_RE.test(String(input.deal_id ?? ''))) throw new CrmDomainError(422, 'INVALID_DEAL_ROOM_INPUT', 'deal_id must be uuid');
        const m = input.milestone;
        if (!m || typeof m !== 'object' || !String(m.title ?? '').trim()) {
          throw new CrmDomainError(422, 'INVALID_DEAL_ROOM_INPUT', 'milestone.title is required');
        }
        return { milestone: { id: SAMPLE_UUID, ...m } };
      }
      if (action === 'add_comment') {
        if (!UUID_RE.test(String(input.deal_id ?? ''))) throw new CrmDomainError(422, 'INVALID_DEAL_ROOM_INPUT', 'deal_id must be uuid');
        if (!String(input.body_text ?? '').trim()) throw new CrmDomainError(422, 'INVALID_DEAL_ROOM_INPUT', 'body_text is required');
        return { comment: { id: SAMPLE_UUID } };
      }
      if (action === 'set_signers') {
        if (!UUID_RE.test(String(input.quote_id ?? ''))) throw new CrmDomainError(422, 'INVALID_DEAL_ROOM_INPUT', 'quote_id must be uuid');
        if (!Array.isArray(input.signers)) throw new CrmDomainError(422, 'INVALID_DEAL_ROOM_INPUT', 'signers must be array');
        for (const s of input.signers) {
          if (!String(s?.signer_name ?? '').trim()) throw new CrmDomainError(422, 'INVALID_DEAL_ROOM_INPUT', 'signer_name required');
          if (!EMAIL_RE.test(String(s?.signer_email ?? ''))) throw new CrmDomainError(422, 'INVALID_DEAL_ROOM_INPUT', 'signer_email must be valid email');
        }
        return { signers: input.signers };
      }
      throw new CrmDomainError(422, 'INVALID_REQUEST', `Unsupported deal room action '${action}'`);
    },
    runDealDeskAutopilot: async (_ctx, input) => {
      if (input.recipe === 'pricing_objection') {
        if (!EMAIL_RE.test(String(input.buyer_email ?? ''))) {
          throw new CrmDomainError(422, 'INVALID_BUYER_EMAIL', 'buyer_email must be valid email');
        }
      }
      return { outcome: 'queued_for_approval' };
    },
    manageSequenceTemplates: async (_ctx, input) => {
      if (input.action === 'list') return { templates: [] };
      if (input.action === 'delete') {
        if (!String(input.slug ?? '').trim()) throw new CrmDomainError(422, 'INVALID_REQUEST', 'slug required');
        return { deleted: true, slug: input.slug };
      }
      if (input.action === 'upsert') {
        if (!String(input.slug ?? '').trim() || !String(input.name ?? '').trim()) {
          throw new CrmDomainError(422, 'INVALID_REQUEST', 'slug and name required');
        }
        if (!Array.isArray(input.steps) || input.steps.length === 0) {
          throw new CrmDomainError(422, 'INVALID_REQUEST', 'steps required');
        }
        for (const step of input.steps) {
          if (typeof step.delay_days !== 'number' || !String(step.subject ?? '').trim() || !String(step.body_template ?? '').trim()) {
            throw new CrmDomainError(422, 'INVALID_REQUEST', 'invalid sequence step');
          }
        }
        return { template: { slug: input.slug } };
      }
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'invalid action');
    },
    resolveCaptureSuggestion: async (_ctx, input) => {
      if ((input.action === 'accept' || input.action === 'dismiss') && !input.suggestion_id) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'suggestion_id is required');
      }
      return { ok: true };
    },
    manageUserMemory: async (_ctx, input) => {
      if (input.action === 'add' && !String(input.content ?? '').trim()) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'content is required');
      }
      if (input.action === 'delete' && !input.memory_id) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'memory_id is required');
      }
      return { ok: true };
    },
    restoreDeletedRecord: async (_ctx, input) => {
      if (input.action === 'restore' && (!input.object_slug || !input.record_id)) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'object_slug and record_id are required');
      }
      return { ok: true };
    },
    manageCapturePolicy: async (_ctx, input) => {
      if (input.action === 'restore_exclusion' && !input.exclusion_id) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'exclusion_id is required');
      }
      return { ok: true };
    },
    invokeMcpConnector: async (_ctx, input) => {
      if (input.action === 'discover' && !input.connector_slug) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'connector_slug is required');
      }
      if (input.action === 'invoke' && (!input.connector_slug || !input.tool_name)) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'connector_slug and tool_name are required');
      }
      return { ok: true };
    },
    listEmailTemplates: async () => [
      { slug: 'sample_slug', subject_template: 'Hi {{name}}', body_template: 'Body' },
      { slug: 'sample_value', subject_template: 'Hi {{name}}', body_template: 'Body' },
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

describe('MCP 104-tool schema-to-runtime contract parity (Astra 4.1 & 4.2)', () => {
  const adminCtx = {
    orgId: 'org_contract_parity',
    actorId: 'admin_1',
    actorKind: 'person',
    sourceKind: 'mcp',
    role: 'admin',
  };

  it('accepts minimally valid payloads generated purely from inputSchema across ALL 104 tools and all oneOf/anyOf branches', async () => {
    assert.equal(CRM_MCP_TOOLS.length, 104, `expected 104 MCP tools, got ${CRM_MCP_TOOLS.length}`);
    const runtime = makeContractBoundaryRuntime();
    const failures = [];
    let exercisedCases = 0;

    for (const tool of CRM_MCP_TOOLS) {
      assert.equal(tool.inputSchema.type, 'object', `${tool.name} inputSchema must declare top-level type: 'object'`);
      const branches = enumerateToolSchemaBranches(tool.inputSchema);
      for (const branch of branches) {
        exercisedCases += 1;
        const payload = generateValueFromJsonSchema(branch.schema, { includeOptional: false });
        const res = await handleCrmMcpRequest(runtime, adminCtx, {
          jsonrpc: '2.0',
          id: exercisedCases,
          method: 'tools/call',
          params: { name: tool.name, arguments: payload },
        });
        if (res.result?.isError) {
          failures.push({
            tool: tool.name,
            branch: branch.label,
            payload,
            error: res.result.content?.[0]?.text,
          });
        }
      }
    }

    assert.ok(exercisedCases >= 130, `expected >= 130 tool+branch invocations, got ${exercisedCases}`);
    assert.deepEqual(
      failures,
      [],
      `Minimally valid schema payloads rejected by runtime validation (${failures.length}):\n${JSON.stringify(failures, null, 2)}`,
    );
  });

  it('accepts maximally populated payloads generated purely from inputSchema across ALL 104 tools and branches (catches .strict() key drift and range/enum mismatches)', async () => {
    const runtime = makeContractBoundaryRuntime();
    const failures = [];
    let exercisedCases = 0;

    for (const tool of CRM_MCP_TOOLS) {
      const branches = enumerateToolSchemaBranches(tool.inputSchema);
      for (const branch of branches) {
        exercisedCases += 1;
        const payload = generateValueFromJsonSchema(branch.schema, { includeOptional: true });
        const res = await handleCrmMcpRequest(runtime, adminCtx, {
          jsonrpc: '2.0',
          id: 1000 + exercisedCases,
          method: 'tools/call',
          params: { name: tool.name, arguments: payload },
        });
        if (res.result?.isError) {
          failures.push({
            tool: tool.name,
            branch: branch.label,
            payload,
            error: res.result.content?.[0]?.text,
          });
        }
      }
    }

    assert.deepEqual(
      failures,
      [],
      `Maximally valid schema payloads rejected by runtime validation (${failures.length}):\n${JSON.stringify(failures, null, 2)}`,
    );
  });

  it('aligns crm_enroll_cadence and other repaired tool schemas with runtime Zod contracts', () => {
    const byName = new Map(CRM_MCP_TOOLS.map((t) => [t.name, t]));

    // 4.2 canonical case: crm_enroll_cadence
    const enroll = byName.get('crm_enroll_cadence').inputSchema;
    assert.deepEqual([...enroll.required].sort(), ['cadence_slug', 'mailbox_id', 'person_id', 'steps']);
    assert.equal(enroll.properties.mailbox_id.format, 'uuid');
    assert.equal(enroll.properties.person_id.format, 'uuid');
    assert.equal(enroll.properties.deal_id.format, 'uuid');
    assert.equal(enroll.properties.steps.type, 'array');
    assert.equal(enroll.properties.steps.minItems, 1);
    assert.equal(enroll.properties.steps.maxItems, 12);
    assert.deepEqual([...enroll.properties.steps.items.required].sort(), ['body_text', 'subject']);

    // crm_composite typed operations
    const comp = byName.get('crm_composite').inputSchema;
    assert.deepEqual([...comp.properties.operations.items.required].sort(), ['data', 'op', 'refId']);

    // crm_create_quote typed line_items + deal_id uuid
    const quote = byName.get('crm_create_quote').inputSchema;
    assert.equal(quote.properties.deal_id.format, 'uuid');
    assert.deepEqual([...quote.properties.line_items.items.required].sort(), ['name', 'quantity', 'unit_price_cents']);

    // crm_simulate_action discriminated union branches
    const sim = byName.get('crm_simulate_action').inputSchema;
    assert.equal(sim.oneOf.length, 3);

    // crm_log_activity full enums + occurred_at
    const act = byName.get('crm_log_activity').inputSchema;
    assert.equal(act.properties.kind.enum.length, 11);
    assert.equal(act.properties.visibility_level.enum.length, 5);
    assert.equal(act.properties.occurred_at.format, 'date-time');

    // crm_run_custom_analytics full metrics + time/join params
    const analytics = byName.get('crm_run_custom_analytics').inputSchema;
    assert.ok(analytics.properties.metric.enum.includes('win_rate'));
    assert.ok(analytics.properties.time_bucket);
    assert.ok(analytics.properties.join_object);

    // crm_clip_upsert anyOf company/person requirement
    const clip = byName.get('crm_clip_upsert').inputSchema;
    assert.deepEqual(clip.anyOf, [{ required: ['company'] }, { required: ['person'] }]);

    // crm_ask_v2 must NOT advertise non-functional stream parameter
    const askV2 = byName.get('crm_ask_v2').inputSchema;
    assert.equal(Object.hasOwn(askV2.properties, 'stream'), false, 'crm_ask_v2 must omit stream from MCP schema');

    // crm_manage_sequence_templates must advertise real A/B step fields (subject_b, body_template_b), not fabricated ab_variant
    const seq = byName.get('crm_manage_sequence_templates').inputSchema;
    const topStepProps = seq.properties.steps.items.properties;
    assert.equal(Object.hasOwn(topStepProps, 'ab_variant'), false);
    assert.deepEqual(topStepProps.subject_b, { type: 'string', maxLength: 200 });
    assert.deepEqual(topStepProps.body_template_b, { type: 'string', maxLength: 8000 });
    const upsertBranch = seq.oneOf.find((b) => b.properties?.action?.const === 'upsert');
    const upsertStepProps = upsertBranch.properties.steps.items.properties;
    assert.equal(Object.hasOwn(upsertStepProps, 'ab_variant'), false);
    assert.deepEqual(upsertStepProps.subject_b, { type: 'string', maxLength: 200 });
    assert.deepEqual(upsertStepProps.body_template_b, { type: 'string', maxLength: 8000 });

    // crm_manage_email_templates render/delete branches must align slug pattern with upsert
    const emailTpl = byName.get('crm_manage_email_templates').inputSchema;
    const renderBranch = emailTpl.oneOf.find((b) => b.properties?.action?.const === 'render');
    const deleteBranch = emailTpl.oneOf.find((b) => b.properties?.action?.const === 'delete');
    assert.equal(renderBranch.properties.slug.pattern, '^[a-z][a-z0-9_]{1,62}$');
    assert.equal(deleteBranch.properties.slug.pattern, '^[a-z][a-z0-9_]{1,62}$');
  });

  it('forwards thread_id/external_message_id, overwrite, and sequence A/B fields cleanly from MCP arguments to runtime callbacks', async () => {
    const captured = {
      classify: null,
      enrichBatch: [],
      enrichLedgerProposals: [],
      sequenceTemplate: null,
    };

    const runtime = {
      ...makeContractBoundaryRuntime(),
      classifyReplyIntent: async (_ctx, input) => {
        captured.classify = input;
        return { ok: true, forwarded: input };
      },
      ledger: {
        propose: async (proposal) => {
          captured.enrichLedgerProposals.push(proposal);
          return { status: 'approved', actionId: 'act_enrich_1', warrantToken: 'war_v1_enrich_1' };
        },
        verifyWarrant: async () => ({ valid: true, actionId: 'act_enrich_1', warrantToken: 'war_v1_enrich_1' }),
        complete: async () => ({ receiptId: 'rcpt_enrich_1', status: 'succeeded' }),
      },
      enrichBatch: async (_ctx, objectSlug, input) => {
        captured.enrichBatch.push({ objectSlug, input });
        return { processed: input.record_ids.length, succeeded: input.record_ids.length, failed: 0, results: [] };
      },
      manageSequenceTemplates: async (_ctx, input) => {
        captured.sequenceTemplate = input;
        return { template: { slug: input.slug, ab_enabled: input.ab_enabled, steps_json: input.steps } };
      },
    };

    const classifyRes = await handleCrmMcpRequest(runtime, adminCtx, {
      jsonrpc: '2.0',
      id: 701,
      method: 'tools/call',
      params: {
        name: 'crm_classify_reply_intent',
        arguments: {
          from_email: 'buyer@acme.example',
          subject: 'Ready to sign',
          body_text: 'Please send the final order form.',
          deal_id: SAMPLE_UUID,
          person_id: SAMPLE_UUID_2,
          thread_id: 'thr_mcp_unit_001',
          external_message_id: '<msg-unit-001@acme.example>',
        },
      },
    });
    assert.equal(classifyRes.result.isError, undefined, JSON.stringify(classifyRes.result));
    assert.deepEqual(captured.classify, {
      fromEmail: 'buyer@acme.example',
      subject: 'Ready to sign',
      bodyText: 'Please send the final order form.',
      dealId: SAMPLE_UUID,
      personId: SAMPLE_UUID_2,
      threadId: 'thr_mcp_unit_001',
      externalMessageId: '<msg-unit-001@acme.example>',
    });

    const enrichDryRes = await handleCrmMcpRequest(runtime, adminCtx, {
      jsonrpc: '2.0',
      id: 702,
      method: 'tools/call',
      params: {
        name: 'crm_enrich_batch',
        arguments: {
          object_slug: 'company',
          record_ids: [SAMPLE_UUID],
          apply_fields: false,
          overwrite: true,
        },
      },
    });
    assert.equal(enrichDryRes.result.isError, undefined, JSON.stringify(enrichDryRes.result));

    const enrichApplyRes = await handleCrmMcpRequest(runtime, adminCtx, {
      jsonrpc: '2.0',
      id: 703,
      method: 'tools/call',
      params: {
        name: 'crm_enrich_batch',
        arguments: {
          object_slug: 'company',
          record_ids: [SAMPLE_UUID],
          apply_fields: true,
          overwrite: true,
        },
      },
    });
    assert.equal(enrichApplyRes.result.isError, undefined, JSON.stringify(enrichApplyRes.result));
    assert.deepEqual(captured.enrichBatch, [
      { objectSlug: 'company', input: { record_ids: [SAMPLE_UUID], apply_fields: false, overwrite: true } },
      { objectSlug: 'company', input: { record_ids: [SAMPLE_UUID], apply_fields: true, overwrite: true } },
    ]);
    assert.equal(captured.enrichLedgerProposals.length, 1);
    assert.equal(captured.enrichLedgerProposals[0].input.overwrite, true);

    const seqRes = await handleCrmMcpRequest(runtime, adminCtx, {
      jsonrpc: '2.0',
      id: 704,
      method: 'tools/call',
      params: {
        name: 'crm_manage_sequence_templates',
        arguments: {
          action: 'upsert',
          slug: 'ab_unit_seq',
          name: 'AB Unit Sequence',
          ab_enabled: true,
          steps: [
            {
              delay_days: 0,
              subject: 'Subject A',
              body_template: 'Hello {{first_name}} A',
              subject_b: 'Subject B',
              body_template_b: 'Hello {{first_name}} B',
            },
          ],
        },
      },
    });
    assert.equal(seqRes.result.isError, undefined, JSON.stringify(seqRes.result));
    assert.equal(captured.sequenceTemplate.ab_enabled, true);
    assert.equal(captured.sequenceTemplate.steps[0].subject_b, 'Subject B');
    assert.equal(captured.sequenceTemplate.steps[0].body_template_b, 'Hello {{first_name}} B');
  });

  it('4.1: exposes canonical cursor schema on crm_query_records, forwards cursor unchanged across pages (including ties & null sort values), preserves nextCursor under compact/fields, and rejects malformed cursors', async () => {
    const queryTool = CRM_MCP_TOOLS.find((t) => t.name === 'crm_query_records');
    assert.ok(queryTool, 'crm_query_records missing');
    const cursorSchema = queryTool.inputSchema.properties.cursor;
    assert.deepEqual(cursorSchema.type, ['object', 'null']);
    assert.deepEqual([...cursorSchema.required].sort(), ['record_id', 'sort_value']);
    assert.equal(cursorSchema.properties.record_id.format, 'uuid');
    assert.deepEqual(cursorSchema.properties.sort_value.type, ['string', 'number', 'boolean', 'null']);

    // Deterministic dataset with ties and NULLS LAST values
    const dataset = [
      { id: '00000000-0000-4000-8000-000000000001', title: 'Deal A', amount_cents: 50000 },
      { id: '00000000-0000-4000-8000-000000000002', title: 'Deal B', amount_cents: 50000 },
      { id: '00000000-0000-4000-8000-000000000003', title: 'Deal C', amount_cents: 10000 },
      { id: '00000000-0000-4000-8000-000000000004', title: 'Deal D', amount_cents: null },
      { id: '00000000-0000-4000-8000-000000000005', title: 'Deal E', amount_cents: null },
    ];
    const observedCursors = [];

    const runtime = {
      repo: {
        queryRecords: async (_ctx, _slug, opts) => {
          observedCursors.push(opts.cursor ?? null);
          const limit = opts.limit ?? 50;
          let startIdx = 0;
          if (opts.cursor) {
            const idx = dataset.findIndex(
              (r) => r.id === opts.cursor.record_id && r.amount_cents === opts.cursor.sort_value,
            );
            assert.ok(idx >= 0, `unexpected cursor ${JSON.stringify(opts.cursor)}`);
            startIdx = idx + 1;
          }
          const rows = dataset.slice(startIdx, startIdx + limit);
          const last = rows.at(-1);
          const nextCursor =
            rows.length === limit && last
              ? { sort_value: last.amount_cents, record_id: last.id }
              : null;
          return { rows, nextCursor, sql: 'SELECT ...' };
        },
      },
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archway.example',
      replyToDomain: 'inbound.archway.example',
      replySigningSecret: 'secret_cursor_test_32_bytes_minimum',
    };

    // Walk all 5 records with page size 2 (splits ties on page 1->2, splits NULL tail on page 2->3!)
    const seenIds = [];
    let cursor = null;
    for (let page = 0; page < 5; page += 1) {
      const res = await handleCrmMcpRequest(runtime, adminCtx, {
        jsonrpc: '2.0',
        id: 500 + page,
        method: 'tools/call',
        params: {
          name: 'crm_query_records',
          arguments: {
            object: 'deal',
            sort: { field: 'amount_cents', dir: 'desc' },
            limit: 2,
            compact: true,
            ...(cursor ? { cursor } : {}),
          },
        },
      });
      assert.equal(res.result.isError, undefined);
      const out = res.result.structuredContent;
      for (const row of out.rows) seenIds.push(row.id);
      cursor = out.nextCursor;
      if (!cursor) break;
    }

    assert.deepEqual(seenIds, dataset.map((d) => d.id));
    assert.deepEqual(observedCursors, [
      null,
      { sort_value: 50000, record_id: '00000000-0000-4000-8000-000000000002' },
      { sort_value: null, record_id: '00000000-0000-4000-8000-000000000004' },
    ]);

    // Malformed cursor fails cleanly with 422 INVALID_CURSOR
    for (const badCursor of ['not-an-object', { record_id: SAMPLE_UUID }, { sort_value: 10 }, []]) {
      const badRes = await handleCrmMcpRequest(runtime, adminCtx, {
        jsonrpc: '2.0',
        id: 600,
        method: 'tools/call',
        params: {
          name: 'crm_query_records',
          arguments: { object: 'deal', cursor: badCursor },
        },
      });
      assert.equal(badRes.result.isError, true);
      assert.equal(JSON.parse(badRes.result.content[0].text).code, 'INVALID_CURSOR');
    }

    // Explicit null cursor is accepted (first page)
    const nullCursorRes = await handleCrmMcpRequest(runtime, adminCtx, {
      jsonrpc: '2.0',
      id: 601,
      method: 'tools/call',
      params: {
        name: 'crm_query_records',
        arguments: { object: 'deal', cursor: null, limit: 2, fields: ['title'] },
      },
    });
    assert.equal(nullCursorRes.result.isError, undefined);
    assert.equal(nullCursorRes.result.structuredContent.rows.length, 2);
    assert.deepEqual(nullCursorRes.result.structuredContent.nextCursor, {
      sort_value: 50000,
      record_id: SAMPLE_UUID_2,
    });
  });
});
