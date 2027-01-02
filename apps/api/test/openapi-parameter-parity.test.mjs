import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import * as contracts from '@archwayai/crm-contracts';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';
import { buildCrmOpenApiSpec } from '../dist/openapi.js';

const TOKEN = 'tok_openapi_param_parity_secret_32_bytes_min';
const ORG_ID = 'org_openapi_param_parity';
const SAMPLE_UUID = '00000000-0000-4000-8000-000000000001';

function makeNoopPool() {
  const client = {
    query: async () => ({ rows: [], rowCount: 0 }),
    release: () => {},
  };
  return {
    connect: async () => client,
    query: async () => ({ rows: [], rowCount: 0 }),
  };
}

function createSpyApp() {
  const recorded = { queries: new Set(), params: new Set() };
  const spy = new Hono();
  spy.use('*', async (c, next) => {
    const origQuery = c.req.query.bind(c.req);
    const origQueries = c.req.queries.bind(c.req);
    const origParam = c.req.param.bind(c.req);
    c.req.query = ((key) => {
      if (typeof key === 'string') recorded.queries.add(key);
      return origQuery(key);
    });
    c.req.queries = ((key) => {
      if (typeof key === 'string') recorded.queries.add(key);
      return origQueries(key);
    });
    c.req.param = ((key) => {
      if (typeof key === 'string') recorded.params.add(key);
      return origParam(key);
    });
    await next();
  });

  const pool = makeNoopPool();
  const noopRepo = new Proxy(
    {
      pool,
      getMetadata: async () => ({ objects: [], pipelines: [], relations: [], lists: [] }),
      getRecordContext: async () => ({
        record: { id: SAMPLE_UUID, owner_id: 'admin_1' },
        links: [],
        quotes: [],
        activities: [],
        tasks: [],
        history: [],
        memories: [],
        documents: [],
        related: { companies: [], people: [], deals: [], quotes: [] },
      }),
      listViews: async () => [],
      queryRecords: async () => ({ rows: [], nextCursor: null, sql: '' }),
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        return async () => [];
      },
    },
  );

  const { app } = createCrmApp({
    repo: noopRepo,
    mail: new SandboxMailTransport(),
    mailFrom: 'quotes@archway.example',
    replyToDomain: 'inbound.archway.example',
    replySigningSecret: 'openapi_param_parity_reply_signing_secret_32b',
    portalSigningSecret: 'openapi_param_parity_portal_signing_secret_32b',
    auth: { standaloneToken: TOKEN, defaultOrgId: ORG_ID },
  });
  spy.route('/', app);
  return { spy, recorded };
}

function sampleQueryValue(param) {
  const s = param.schema ?? {};
  if (Array.isArray(s.enum) && s.enum.length > 0) return String(s.enum[0]);
  if (s.type === 'boolean') return 'true';
  if (s.type === 'integer' || s.type === 'number') return String(s.minimum ?? 1);
  if (s.format === 'uuid') return SAMPLE_UUID;
  if (s.format === 'date-time') return '2026-10-01T12:00:00.000Z';
  return 'sample_slug';
}

function buildProbeUrl(oaPath, op, pathSubs = {}) {
  const filledPath = oaPath.replace(/\{([A-Za-z0-9_]+)\}/g, (_m, name) => {
    if (name in pathSubs) return encodeURIComponent(pathSubs[name]);
    if (name === 'id' || name.endsWith('Id')) return SAMPLE_UUID;
    if (name === 'provider') return 'granola';
    return 'sample_slug';
  });
  const qs = new URLSearchParams();
  for (const p of op.parameters ?? []) {
    if (p.in === 'query') qs.set(p.name, sampleQueryValue(p));
  }
  const qStr = qs.toString();
  return `http://local${filledPath}${qStr ? `?${qStr}` : ''}`;
}

function isZodOptional(schema) {
  let cur = schema;
  for (let i = 0; i < 12 && cur && typeof cur === 'object' && cur._def; i += 1) {
    const tn = cur._def.typeName;
    if (tn === 'ZodOptional' || tn === 'ZodDefault') return true;
    if (tn === 'ZodNullable') {
      cur = cur._def.innerType;
      continue;
    }
    if (tn === 'ZodEffects' || tn === 'ZodPreprocess') {
      cur = cur._def.schema;
      continue;
    }
    if (tn === 'ZodPipeline') {
      cur = cur._def.in;
      continue;
    }
    break;
  }
  return false;
}

function getZodObjectShape(schema) {
  let cur = schema;
  for (let i = 0; i < 12 && cur && typeof cur === 'object' && cur._def; i += 1) {
    const tn = cur._def.typeName;
    if (tn === 'ZodObject') return cur._def.shape();
    if (tn === 'ZodEffects' || tn === 'ZodPreprocess') {
      cur = cur._def.schema;
      continue;
    }
    if (tn === 'ZodPipeline') {
      cur = cur._def.in;
      continue;
    }
    break;
  }
  return null;
}

describe('OpenAPI 3.1 runtime parameter & Zod contract parity (Astra 4.4)', () => {
  const spec = buildCrmOpenApiSpec('http://127.0.0.1:4201');

  it('proves bidirectional query & path parameter parity on real Hono route handlers via runtime request spying', async () => {
    const { spy, recorded } = createSpyApp();

    // Every route below is executed against the real Hono router with query params generated
    // from buildCrmOpenApiSpec(). We assert that:
    //  1) Every query parameter actually read by the live Hono handler IS documented in OpenAPI.
    //  2) Every query parameter documented in OpenAPI IS actually read by the live Hono handler
    //     (unless explicitly noted as a conditional branch param such as OAuth error vs success).
    const probeCases = [
      { method: 'GET', path: '/v1/pipelines' },
      { method: 'GET', path: '/v1/pipelines/board' },
      { method: 'GET', path: '/v1/pipelines/{slug}/board' },
      { method: 'GET', path: '/v1/pipelines/{slug}/stages/{stageSlug}/deals' },
      { method: 'DELETE', path: '/v1/pipelines/{slug}', body: {} },
      { method: 'DELETE', path: '/v1/pipelines/{slug}/stages/{stageSlug}', body: {} },
      { method: 'GET', path: '/v1/analytics/revenue' },
      { method: 'GET', path: '/v1/analytics/attribution' },
      { method: 'GET', path: '/v1/analytics/threading-gaps' },
      { method: 'GET', path: '/v1/analytics/saas-metrics' },
      { method: 'GET', path: '/v1/subscriptions' },
      { method: 'GET', path: '/v1/forecast' },
      { method: 'GET', path: '/v1/reports/bootstrap' },
      { method: 'GET', path: '/v1/views' },
      { method: 'GET', path: '/v1/objects/{slug}/records/{id}/360', pathSubs: { slug: 'deal', id: SAMPLE_UUID } },
      { method: 'GET', path: '/v1/portals/tokens' },
      { method: 'GET', path: '/v1/memory' },
      { method: 'GET', path: '/v1/agents/leases' },
      { method: 'GET', path: '/v1/agents/runs' },
      { method: 'GET', path: '/v1/agents/eval/runs' },
      { method: 'GET', path: '/v1/webhooks/deliveries' },
      { method: 'GET', path: '/v1/agent/ask/history' },
      { method: 'GET', path: '/v1/ask/bootstrap' },
      { method: 'GET', path: '/v1/agent/ask/threads' },
      { method: 'GET', path: '/v1/agents/backfill-jobs' },
      { method: 'GET', path: '/v1/capture/suggestions' },
      { method: 'GET', path: '/v1/capture/policy' },
      { method: 'GET', path: '/v1/notifications' },
      { method: 'GET', path: '/v1/deleted-items' },
      { method: 'GET', path: '/v1/formula-fields' },
      { method: 'GET', path: '/v1/meetings/prep' },
      { method: 'GET', path: '/v1/intelligence/relationships' },
      { method: 'GET', path: '/v1/admin/territories' },
      {
        method: 'POST',
        path: '/v1/admin/territories',
        body: { slug: 'emea_rule', name: 'EMEA', object_slug: 'company' },
      },
      {
        method: 'POST',
        path: '/v1/webhooks/transcripts/{provider}',
        pathSubs: { provider: 'granola' },
        body: { payload: { transcript: 'Budget confirmed' } },
      },
      {
        method: 'GET',
        path: '/v1/reports/dashboards/{slug}/preview-digest',
        pathSubs: { slug: 'overview' },
      },
      {
        method: 'POST',
        path: '/v1/reports/dashboards/{slug}/send-digest',
        pathSubs: { slug: 'overview' },
        body: {},
      },
    ];

    const mismatches = [];

    for (const tc of probeCases) {
      const op = spec.paths?.[tc.path]?.[tc.method.toLowerCase()];
      assert.ok(op, `missing OpenAPI operation ${tc.method} ${tc.path}`);

      recorded.queries.clear();
      recorded.params.clear();

      const url = buildProbeUrl(tc.path, op, tc.pathSubs);
      const headers = {
        authorization: `Bearer ${TOKEN}`,
        'x-archway-org-id': ORG_ID,
        'x-archway-actor-id': 'admin_1',
        'x-archway-role': 'admin',
        ...(tc.body !== undefined ? { 'content-type': 'application/json' } : {}),
      };
      await spy.fetch(
        new Request(url, {
          method: tc.method,
          headers,
          body: tc.body !== undefined ? JSON.stringify(tc.body) : undefined,
        }),
      );

      const docQueries = new Set(
        (op.parameters ?? []).filter((p) => p.in === 'query').map((p) => p.name),
      );
      const docPaths = new Set(
        (op.parameters ?? []).filter((p) => p.in === 'path').map((p) => p.name),
      );

      const undocumentedRead = [...recorded.queries].filter((q) => !docQueries.has(q));
      const unreadDocumented = [...docQueries].filter((q) => !recorded.queries.has(q));
      const undocumentedPath = [...recorded.params].filter((p) => !docPaths.has(p));

      if (undocumentedRead.length > 0 || unreadDocumented.length > 0 || undocumentedPath.length > 0) {
        mismatches.push({
          route: `${tc.method} ${tc.path}`,
          undocumentedRead,
          unreadDocumented,
          undocumentedPath,
        });
      }
    }

    assert.deepEqual(
      mismatches,
      [],
      `OpenAPI vs live Hono handler parameter mismatches:\n${JSON.stringify(mismatches, null, 2)}`,
    );
  });

  it('verifies pipeline & stage deletion query parameters, RecordQueryCursor, and status codes in buildCrmOpenApiSpec()', () => {
    const delPipeOp = spec.paths['/v1/pipelines/{slug}'].delete;
    const delPipeQuery = (delPipeOp.parameters ?? []).filter((p) => p.in === 'query').map((p) => p.name).sort();
    assert.deepEqual(delPipeQuery, ['dry_run', 'migrate_to_pipeline_slug', 'migrate_to_stage_slug', 'mode']);
    assert.equal(delPipeOp.requestBody?.required, false);
    assert.equal(
      delPipeOp.requestBody?.content?.['application/json']?.schema?.$ref,
      '#/components/schemas/DeletePipelineRequest',
    );

    const delStageOp = spec.paths['/v1/pipelines/{slug}/stages/{stageSlug}'].delete;
    const delStageQuery = (delStageOp.parameters ?? []).filter((p) => p.in === 'query').map((p) => p.name).sort();
    assert.deepEqual(delStageQuery, ['dry_run', 'migrate_to_stage_slug']);
    assert.equal(delStageOp.requestBody?.required, false);
    assert.equal(
      delStageOp.requestBody?.content?.['application/json']?.schema?.$ref,
      '#/components/schemas/DeletePipelineStageRequest',
    );

    // Record query cursor and limit parity with crm-kernel MAX_LIMIT=200
    assert.equal(spec.components.schemas.RecordQueryRequest.properties.limit.maximum, 200);
    assert.deepEqual(spec.components.schemas.RecordQueryCursor.required.sort(), ['record_id', 'sort_value']);
    assert.deepEqual(spec.components.schemas.ListEnvelope.properties.nextCursor, {
      anyOf: [{ $ref: '#/components/schemas/RecordQueryCursor' }, { type: 'null' }],
    });

    // Repaired success status codes
    assert.ok(spec.paths['/v1/workspace/starter-packs/{packId}/apply'].post.responses['201']);
    assert.ok(spec.paths['/v1/public/tracker/{token}/events'].post.responses['202']);
    assert.ok(spec.paths['/v1/objects/{slug}/records/{id}/compose-email'].post.responses['201']);
  });

  it('keeps optional().nullable() Zod fields out of OpenAPI required arrays across all converted component schemas', () => {
    const schemaPairs = [
      ['DealOutcomeReturnStrokeRequest', contracts.dealOutcomeReturnStrokeSchema],
      ['CreateFieldBackfillJobRequest', contracts.createFieldBackfillJobSchema],
      ['SlackConnectionUpsertRequest', contracts.slackConnectionUpsertSchema],
      ['ReportDashboardUpsertRequest', contracts.reportDashboardUpsertSchema],
      ['TeamUpsertRequest', contracts.teamUpsertSchema],
      ['TerritoryRuleUpsertRequest', contracts.territoryRuleUpsertSchema],
      ['SsoProviderUpsertRequest', contracts.ssoProviderUpsertSchema],
      ['ScimUserUpsertRequest', contracts.scimUserUpsertSchema],
      ['DeletePipelineRequest', contracts.deletePipelineRequestSchema],
      ['DeletePipelineStageRequest', contracts.deletePipelineStageRequestSchema],
      ['EnrollCadenceRequest', contracts.enrollCadenceRequestSchema],
    ];

    for (const [oaName, zodSchema] of schemaPairs) {
      const oaSchema = spec.components.schemas[oaName];
      assert.ok(oaSchema, `missing component schema ${oaName}`);
      const shape = getZodObjectShape(zodSchema);
      assert.ok(shape, `expected ZodObject for ${oaName}`);
      const expectedRequired = Object.entries(shape)
        .filter(([, fieldSchema]) => !isZodOptional(fieldSchema))
        .map(([k]) => k)
        .sort();
      const actualRequired = [...(oaSchema.required ?? [])].sort();
      assert.deepEqual(
        actualRequired,
        expectedRequired,
        `OpenAPI schema ${oaName}.required drifted from Zod runtime contract`,
      );
    }
  });
});
