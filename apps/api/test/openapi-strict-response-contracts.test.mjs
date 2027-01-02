import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { CrmDomainError } from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';
import { buildCrmOpenApiSpec } from '../dist/openapi.js';

const TOKEN = 'tok_openapi_strict_contract_secret_32_bytes_min';
const ORG_ID = 'org_openapi_strict_contract';
const SAMPLE_UUID = '00000000-0000-4000-8000-000000000001';
const SAMPLE_UUID_2 = '00000000-0000-4000-8000-000000000002';

function resolveRef(spec, ref) {
  assert.ok(typeof ref === 'string' && ref.startsWith('#/'), `invalid $ref: ${ref}`);
  const parts = ref.slice(2).split('/');
  let cur = spec;
  for (const part of parts) {
    assert.ok(cur && typeof cur === 'object' && part in cur, `broken $ref ${ref} at segment '${part}'`);
    cur = cur[part];
  }
  return cur;
}

function validateAgainstOpenApiSchema(spec, schemaNode, value, pathLabel = '$', depth = 0) {
  assert.ok(depth < 16, `schema recursion limit exceeded at ${pathLabel}`);
  const schema = schemaNode?.$ref ? resolveRef(spec, schemaNode.$ref) : schemaNode;
  if (!schema || typeof schema !== 'object' || Object.keys(schema).length === 0) return;

  if (Array.isArray(schema.anyOf)) {
    const errors = [];
    for (const branch of schema.anyOf) {
      try {
        validateAgainstOpenApiSchema(spec, branch, value, pathLabel, depth + 1);
        return;
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    assert.fail(`${pathLabel} did not match anyOf branches: ${errors.join('; ')}`);
  }

  if ('const' in schema) {
    assert.deepEqual(value, schema.const, `${pathLabel} expected const ${JSON.stringify(schema.const)}`);
  }
  if (Array.isArray(schema.enum)) {
    assert.ok(schema.enum.includes(value), `${pathLabel} expected one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`);
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual =
      value === null
        ? 'null'
        : Array.isArray(value)
          ? 'array'
          : typeof value === 'number' && Number.isInteger(value)
            ? 'integer'
            : typeof value;
    const ok = allowed.includes(actual) || (actual === 'integer' && allowed.includes('number'));
    assert.ok(ok, `${pathLabel} expected type ${JSON.stringify(allowed)}, got ${actual} (${JSON.stringify(value)})`);
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const reqKey of schema.required ?? []) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(value, reqKey),
        `${pathLabel} missing required property '${reqKey}' in ${JSON.stringify(Object.keys(value))}`,
      );
    }
    for (const [k, propSchema] of Object.entries(schema.properties ?? {})) {
      if (Object.prototype.hasOwnProperty.call(value, k)) {
        validateAgainstOpenApiSchema(spec, propSchema, value[k], `${pathLabel}.${k}`, depth + 1);
      }
    }
  } else if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i += 1) {
      validateAgainstOpenApiSchema(spec, schema.items, value[i], `${pathLabel}[${i}]`, depth + 1);
    }
  }
}

function getResponseSchema(spec, method, routePath, statusCode) {
  const op = spec.paths?.[routePath]?.[method.toLowerCase()];
  assert.ok(op, `missing OpenAPI operation ${method} ${routePath}`);
  let resp = op.responses?.[String(statusCode)];
  assert.ok(resp, `missing OpenAPI response ${statusCode} on ${method} ${routePath}`);
  if (resp.$ref) resp = resolveRef(spec, resp.$ref);
  const schema = resp?.content?.['application/json']?.schema;
  assert.ok(schema, `missing application/json schema on ${method} ${routePath} (${statusCode})`);
  return schema.$ref ? resolveRef(spec, schema.$ref) : schema;
}

function makeContractApp(opts = {}) {
  const rolePolicies = opts.rolePolicies ?? [];
  const client = {
    query: async (sql) => {
      if (typeof sql === 'string' && sql.includes('crm_role_policies')) {
        return { rows: rolePolicies, rowCount: rolePolicies.length };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {},
  };
  const pool = {
    connect: async () => client,
    query: async (sql) => client.query(sql),
  };

  const repo = new Proxy(
    {
      pool,
      getMetadata: async () => ({ objects: [], pipelines: [], relations: [], lists: [] }),
      queryRecords: async () => ({
        rows: [{ id: SAMPLE_UUID, title: 'Enterprise Deal', amount_cents: 250000, currency: 'USD', owner_id: 'admin_1' }],
        nextCursor: { sort_value: 250000, record_id: SAMPLE_UUID },
        sql: 'SELECT 1',
      }),
      getRecord: async (_ctx, slug, id) => {
        if (id === SAMPLE_UUID_2) {
          throw new CrmDomainError(404, 'RECORD_NOT_FOUND', `Record '${id}' not found`);
        }
        return {
          record: { id, object_slug: slug, title: 'Enterprise Deal', owner_id: 'admin_1', amount_cents: 250000 },
          redirectedFrom: null,
        };
      },
      getRecordHistory: async () => [
        { id: SAMPLE_UUID, field_slug: 'stage_slug', old_value: 'qualified', new_value: 'proposal' },
      ],
      getRecordContext: async (_ctx, slug, id) => ({
        object: { slug },
        record: { id, object_slug: slug, title: 'Enterprise Deal', owner_id: 'admin_1' },
        links: [],
        related: { companies: [], people: [], deals: [], quotes: [] },
        quotes: [],
        activities: [],
        tasks: [],
        history: [],
        memories: [],
        documents: [],
      }),
      executeComposite: async () => ({ results: { c1: { id: SAMPLE_UUID } } }),
      createLink: async (_ctx, input) => ({ id: SAMPLE_UUID, ...input }),
      deleteLink: async (_ctx, id) => ({ id, deleted: true }),
      listViews: async () => [{ slug: 'all_deals', name: 'All Deals', object_slug: 'deal' }],
      listLists: async () => [{ slug: 'vip', name: 'VIP' }],
      getPipelineBoard: async () => ({
        sqlScopedAggregates: true,
        paginated: true,
        stageLimit: 25,
        sort: 'amount_desc',
        availableOwners: [],
        pipeline: { slug: 'default', name: 'Default' },
        availablePipelines: [],
        columns: [],
        totals: { dealCount: 0, rawCents: 0, weightedCents: 0, currency: 'USD', totalsByCurrency: {}, openTotalsByCurrency: {} },
      }),
      listPipelineStageDeals: async (_ctx, slug, stageSlug) => ({
        pipeline_slug: slug,
        stage_slug: stageSlug,
        deals: [],
        next_cursor: null,
        has_more: false,
      }),
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop];
        return async () => [];
      },
    },
  );

  const { app } = createCrmApp({
    repo,
    mail: new SandboxMailTransport(),
    mailFrom: 'quotes@archway.example',
    replyToDomain: 'inbound.archway.example',
    replySigningSecret: 'openapi_strict_reply_signing_secret_32b_min',
    portalSigningSecret: 'openapi_strict_portal_signing_secret_32b_min',
    auth: { standaloneToken: TOKEN, defaultOrgId: ORG_ID },
  });
  return app;
}

describe('OpenAPI 3.1 strict core response and error contracts (Round 7 P1-4)', () => {
  const spec = buildCrmOpenApiSpec('http://127.0.0.1:4201');

  it('enforces >= 240 strict multi-key /v1 JSON success operations and keeps gzipped spec under 65,000 bytes', () => {
    const json = JSON.stringify(spec);
    const gzipBytes = gzipSync(Buffer.from(json, 'utf8')).length;
    assert.ok(gzipBytes < 65_000, `expected gzipped OpenAPI < 65,000 bytes, got ${gzipBytes}`);

    let opsWithJson2xx = 0;
    let opsWithMultiKeyRequired = 0;
    let authenticatedOps = 0;
    let authenticatedOpsWith401 = 0;

    for (const [routePath, methods] of Object.entries(spec.paths)) {
      if (!routePath.startsWith('/v1/')) continue;
      for (const [method, op] of Object.entries(methods)) {
        if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;

        if (Array.isArray(op.security) && op.security.length > 0) {
          authenticatedOps += 1;
          if (op.responses?.['401']) authenticatedOpsWith401 += 1;
        }

        let hasJson2xx = false;
        let hasMultiKey = false;
        for (const [code, rawResp] of Object.entries(op.responses ?? {})) {
          if (!code.startsWith('2')) continue;
          const resp = rawResp?.$ref ? resolveRef(spec, rawResp.$ref) : rawResp;
          const rawSchema = resp?.content?.['application/json']?.schema;
          if (!rawSchema) continue;
          hasJson2xx = true;
          const resolved = rawSchema.$ref ? resolveRef(spec, rawSchema.$ref) : rawSchema;
          if (Array.isArray(resolved?.required) && resolved.required.length >= 2) {
            hasMultiKey = true;
          }
        }
        if (hasJson2xx) {
          opsWithJson2xx += 1;
          if (hasMultiKey) opsWithMultiKeyRequired += 1;
        }
      }
    }

    assert.ok(opsWithJson2xx >= 340, `expected >= 340 /v1 JSON 2xx ops, got ${opsWithJson2xx}`);
    assert.ok(
      opsWithMultiKeyRequired >= 240,
      `expected >= 240 strict multi-key /v1 JSON 2xx ops, got ${opsWithMultiKeyRequired} / ${opsWithJson2xx}`,
    );
    assert.equal(
      authenticatedOpsWith401,
      authenticatedOps,
      `every authenticated /v1 operation must document 401 ErrorEnvelope (${authenticatedOpsWith401}/${authenticatedOps})`,
    );
  });

  it('declares strict multi-key response schemas and ErrorEnvelope across all 9 core API categories', () => {
    const coreRequiredContracts = [
      // 1. Record CRUD, 360, history, batch upsert, merge, composite
      ['POST', '/v1/objects/{slug}/records', 201, ['ok', 'record']],
      ['GET', '/v1/objects/{slug}/records/{id}', 200, ['ok', 'record']],
      ['PATCH', '/v1/objects/{slug}/records/{id}', 200, ['ok', 'record']],
      ['DELETE', '/v1/objects/{slug}/records/{id}', 200, ['ok', 'archived']],
      ['GET', '/v1/objects/{slug}/records/{id}/360', 200, ['ok', 'record', 'links', 'activities', 'tasks', 'history']],
      ['GET', '/v1/objects/{slug}/records/{id}/history', 200, ['ok', 'history']],
      ['POST', '/v1/objects/{slug}/batch/upsert', 200, ['ok', 'coalescedInputCount', 'results']],
      ['POST', '/v1/objects/{slug}/merge', 200, ['ok', 'winnerId', 'loserId', 'redirectRecorded', 'appliedFields']],
      ['POST', '/v1/composite', 201, ['ok', 'results']],
      // 2. Query & pagination
      ['POST', '/v1/objects/{slug}/query', 200, ['ok', 'rows', 'nextCursor']],
      // 3. Relationships & links
      ['POST', '/v1/records/links', 201, ['ok', 'link']],
      ['DELETE', '/v1/records/links/{id}', 200, ['ok', 'id', 'deleted']],
      ['GET', '/v1/objects/{slug}/records/{id}/relationship', 200, ['ok', 'relationship']],
      ['GET', '/v1/intelligence/relationships', 200, ['ok', 'scores']],
      // 4. Import preview, chunked manifests, migration
      ['POST', '/v1/bulk/csv', 200, ['ok', 'dryRun', 'headers', 'warnings']],
      ['POST', '/v1/bulk/csv', 201, ['ok', 'dryRun', 'headers', 'warnings', 'job']],
      ['POST', '/v1/bulk/csv/chunked', 201, ['ok', 'fileSha256', 'totalRows', 'totalChunks', 'processedRows', 'reconciliation']],
      ['GET', '/v1/bulk/csv/manifests', 200, ['ok', 'manifests']],
      ['POST', '/v1/import/migrate', 200, ['ok', 'source', 'dry_run', 'import_batch_id', 'imported', 'conflicts', 'warnings']],
      // 5. Pipelines, stages, forecast
      ['GET', '/v1/pipelines', 200, ['ok', 'pipelines']],
      ['POST', '/v1/pipelines', 201, ['ok', 'pipeline']],
      ['GET', '/v1/pipelines/{slug}', 200, ['ok', 'pipeline']],
      ['PATCH', '/v1/pipelines/{slug}/stages/{stageSlug}', 200, ['ok', 'pipeline', 'weakening']],
      ['GET', '/v1/pipelines/board', 200, ['ok', 'pipeline', 'columns', 'totals']],
      ['GET', '/v1/pipelines/{slug}/stages/{stageSlug}/deals', 200, ['ok', 'pipeline_slug', 'stage_slug', 'deals', 'next_cursor', 'has_more']],
      ['GET', '/v1/forecast', 200, ['ok', 'forecast']],
      // 6. Quotes & buyer rooms
      ['POST', '/v1/deals/{dealId}/quotes', 201, ['ok', 'quote']],
      ['POST', '/v1/quotes/price-preview', 200, ['ok', 'pricing']],
      ['POST', '/v1/quotes/{quoteId}/issue', 200, ['ok', 'quote']],
      ['POST', '/v1/quotes/{quoteId}/decide', 200, ['ok', 'quote']],
      ['GET', '/v1/public/quotes/{token}', 200, ['ok', 'quote']],
      ['POST', '/v1/public/quotes/{token}/accept', 200, ['ok', 'quote']],
      ['POST', '/v1/ops/delivery-health/quotes/{quoteId}/confirm-sent', 200, ['ok', 'already_resolved', 'quote']],
      ['POST', '/v1/ops/delivery-health/quotes/{quoteId}/release-for-retry', 200, ['ok', 'already_resolved', 'quote']],
      // 7. Mailboxes, inbox threads, cadences
      ['GET', '/v1/mailboxes', 200, ['ok', 'mailboxes']],
      ['GET', '/v1/mailboxes/{id}/quota', 200, ['ok', 'quota']],
      ['GET', '/v1/inbox/threads', 200, ['ok', 'threads', 'next_cursor']],
      ['GET', '/v1/cadences', 200, ['ok', 'runs', 'health']],
      ['POST', '/v1/cadences/preview-batch', 200, ['ok', 'template_id', 'template_revision', 'assigned', 'skipped']],
      ['POST', '/v1/cadences/enroll-batch', 201, ['ok', 'cadence_slug', 'enrolled_count', 'skipped_count', 'enrolled', 'skipped']],
      ['POST', '/v1/cadences/{id}/pause', 200, ['ok', 'run']],
      // 8. Agent proposals, principals, leases, runs, stage approvals
      ['GET', '/v1/agent-proposals', 200, ['ok', 'proposals']],
      ['POST', '/v1/agent-proposals', 201, ['ok', 'proposal']],
      ['POST', '/v1/agent-proposals/{id}/decide', 200, ['ok', 'status']],
      ['GET', '/v1/agents/principals', 200, ['ok', 'principals']],
      ['POST', '/v1/agents/principals', 201, ['ok', 'principal', 'api_key']],
      ['POST', '/v1/agents/simulate', 200, ['ok', 'simulation']],
      ['POST', '/v1/deals/{dealId}/request-stage-approval', 200, ['ok', 'status', 'actionId']],
    ];

    for (const [method, routePath, statusCode, expectedKeys] of coreRequiredContracts) {
      const schema = getResponseSchema(spec, method, routePath, statusCode);
      for (const key of expectedKeys) {
        assert.ok(
          Array.isArray(schema.required) && schema.required.includes(key),
          `${method} ${routePath} (${statusCode}) must require '${key}'; got required=${JSON.stringify(schema.required)}`,
        );
      }
    }

    // 9. Strict ErrorEnvelope attached to 400/401/403/404/409 on core mutation routes
    const errRoutes = [
      ['POST', '/v1/objects/{slug}/records', ['400', '401', '403', '404', '409']],
      ['PATCH', '/v1/objects/{slug}/records/{id}', ['400', '401', '403', '404', '409']],
      ['POST', '/v1/objects/{slug}/query', ['400', '401', '403', '404']],
      ['POST', '/v1/quotes/{quoteId}/decide', ['400', '401', '403', '404', '409']],
      ['POST', '/v1/agent-proposals/{id}/decide', ['400', '401', '403', '404', '409']],
      ['POST', '/v1/mailboxes/{id}/send', ['400', '401', '403', '404', '409']],
      ['POST', '/v1/pipelines', ['400', '401', '403', '409']],
      ['POST', '/v1/import/migrate', ['400', '401', '403', '409']],
      ['POST', '/v1/ops/delivery-health/quotes/{quoteId}/confirm-sent', ['400', '401', '403', '404', '409']],
      ['POST', '/v1/ops/delivery-health/quotes/{quoteId}/release-for-retry', ['400', '401', '403', '404', '409']],
    ];
    for (const [method, routePath, codes] of errRoutes) {
      for (const code of codes) {
        const errSchema = getResponseSchema(spec, method, routePath, code);
        assert.deepEqual([...errSchema.required].sort(), ['error', 'ok']);
        assert.equal(errSchema.properties.ok.const, false);
        assert.deepEqual([...errSchema.properties.error.required].sort(), ['code', 'message']);
      }
    }
  });

  it('validates live HTTP success and ErrorEnvelope responses from createCrmApp against OpenAPI 3.1 schemas', async () => {
    const app = makeContractApp();
    const adminHeaders = {
      authorization: `Bearer ${TOKEN}`,
      'x-archway-org-id': ORG_ID,
      'x-archway-actor-id': 'admin_1',
      'x-archway-role': 'admin',
      'content-type': 'application/json',
    };

    const successProbes = [
      {
        method: 'POST',
        oaPath: '/v1/objects/{slug}/query',
        url: 'http://local/v1/objects/deal/query',
        body: { limit: 10 },
        expectedStatus: 200,
      },
      {
        method: 'GET',
        oaPath: '/v1/objects/{slug}/records/{id}',
        url: `http://local/v1/objects/deal/records/${SAMPLE_UUID}`,
        expectedStatus: 200,
      },
      {
        method: 'GET',
        oaPath: '/v1/objects/{slug}/records/{id}/360',
        url: `http://local/v1/objects/deal/records/${SAMPLE_UUID}/360`,
        expectedStatus: 200,
      },
      {
        method: 'GET',
        oaPath: '/v1/objects/{slug}/records/{id}/history',
        url: `http://local/v1/objects/deal/records/${SAMPLE_UUID}/history`,
        expectedStatus: 200,
      },
      {
        method: 'POST',
        oaPath: '/v1/composite',
        url: 'http://local/v1/composite',
        body: {
          operations: [{ refId: 'c1', op: 'create', object: 'company', data: { name: 'Acme' } }],
        },
        expectedStatus: 201,
      },
      {
        method: 'POST',
        oaPath: '/v1/records/links',
        url: 'http://local/v1/records/links',
        body: {
          relation_slug: 'deal_person',
          source_object_slug: 'deal',
          source_record_id: SAMPLE_UUID,
          target_object_slug: 'person',
          target_record_id: SAMPLE_UUID_2,
        },
        expectedStatus: 201,
      },
      {
        method: 'DELETE',
        oaPath: '/v1/records/links/{id}',
        url: `http://local/v1/records/links/${SAMPLE_UUID}`,
        expectedStatus: 200,
      },
      {
        method: 'GET',
        oaPath: '/v1/views',
        url: 'http://local/v1/views',
        expectedStatus: 200,
      },
      {
        method: 'GET',
        oaPath: '/v1/pipelines/board',
        url: 'http://local/v1/pipelines/board',
        expectedStatus: 200,
      },
      {
        method: 'GET',
        oaPath: '/v1/pipelines/{slug}/stages/{stageSlug}/deals',
        url: 'http://local/v1/pipelines/sales/stages/proposal/deals?limit=25&sort=amount_desc',
        expectedStatus: 200,
      },
      {
        method: 'GET',
        oaPath: '/v1/bulk/csv/manifests',
        url: 'http://local/v1/bulk/csv/manifests?object_slug=deal',
        expectedStatus: 200,
      },
    ];

    for (const tc of successProbes) {
      const res = await app.fetch(
        new Request(tc.url, {
          method: tc.method,
          headers: adminHeaders,
          body: tc.body !== undefined ? JSON.stringify(tc.body) : undefined,
        }),
      );
      assert.equal(res.status, tc.expectedStatus, `${tc.method} ${tc.url} returned ${res.status}`);
      const payload = await res.json();
      const schema = getResponseSchema(spec, tc.method, tc.oaPath, tc.expectedStatus);
      validateAgainstOpenApiSchema(spec, schema, payload, `${tc.method} ${tc.oaPath} ${tc.expectedStatus}`);
    }

    // Live 401 ErrorEnvelope (missing bearer token)
    const unauthRes = await app.fetch(new Request('http://local/v1/objects/deal/query', { method: 'POST', body: '{}' }));
    assert.equal(unauthRes.status, 401);
    validateAgainstOpenApiSchema(
      spec,
      getResponseSchema(spec, 'POST', '/v1/objects/{slug}/query', 401),
      await unauthRes.json(),
      '401',
    );

    // Live 403 ErrorEnvelope (read_only role attempting record create)
    const forbiddenRes = await app.fetch(
      new Request('http://local/v1/objects/deal/records', {
        method: 'POST',
        headers: { ...adminHeaders, 'x-archway-role': 'read_only' },
        body: JSON.stringify({ title: 'Blocked' }),
      }),
    );
    assert.equal(forbiddenRes.status, 403);
    validateAgainstOpenApiSchema(
      spec,
      getResponseSchema(spec, 'POST', '/v1/objects/{slug}/records', 403),
      await forbiddenRes.json(),
      '403',
    );

    // Live 404 ErrorEnvelope (missing record)
    const notFoundRes = await app.fetch(
      new Request(`http://local/v1/objects/deal/records/${SAMPLE_UUID_2}`, {
        method: 'GET',
        headers: adminHeaders,
      }),
    );
    assert.equal(notFoundRes.status, 404);
    validateAgainstOpenApiSchema(
      spec,
      getResponseSchema(spec, 'GET', '/v1/objects/{slug}/records/{id}', 404),
      await notFoundRes.json(),
      '404',
    );
  });

  it('validates GET /v1/analytics/web-funnel returning { ok: true, funnel: null } for a scoped rep actor against WebFunnelResponse', async () => {
    const app = makeContractApp({
      rolePolicies: [
        {
          slug: 'scoped_reps',
          base_role: 'rep',
          assigned_actor_ids_json: ['rep_scoped_1'],
          rules_json: { deal: { row_scope: 'owned' } },
        },
      ],
    });

    const res = await app.fetch(
      new Request('http://local/v1/analytics/web-funnel', {
        method: 'GET',
        headers: {
          authorization: `Bearer ${TOKEN}`,
          'x-archway-org-id': ORG_ID,
          'x-archway-actor-id': 'rep_scoped_1',
          'x-archway-role': 'rep',
        },
      }),
    );
    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.deepEqual(payload, { ok: true, funnel: null });

    const schema = getResponseSchema(spec, 'GET', '/v1/analytics/web-funnel', 200);
    validateAgainstOpenApiSchema(spec, schema, payload, 'GET /v1/analytics/web-funnel 200 (scoped)');
    validateAgainstOpenApiSchema(spec, schema, { ok: true, funnel: { visitors: 42 } }, 'GET /v1/analytics/web-funnel 200 (org)');
    assert.throws(() =>
      validateAgainstOpenApiSchema(spec, schema, { ok: true, funnel: 'not-an-object' }, 'invalid funnel'),
    );
  });

  it('Round 8 P1-4: validates live raw-document discovery and extension endpoints against non-OkEnvelope OpenAPI schemas', async () => {
    const app = makeContractApp();
    const rawDocEndpoints = [
      { oaPath: '/v1/openapi.json', url: 'http://local/v1/openapi.json', mustNotRequireOk: true },
      { oaPath: '/v1/agent-card.json', url: 'http://local/v1/agent-card.json', mustNotRequireOk: true },
      { oaPath: '/.well-known/agent-card.json', url: 'http://local/.well-known/agent-card.json', mustNotRequireOk: true },
      { oaPath: '/v1/extensions/manifest', url: 'http://local/v1/extensions/manifest', mustNotRequireOk: true },
      { oaPath: '/v1/extensions/templates', url: 'http://local/v1/extensions/templates', mustNotRequireOk: false },
    ];

    for (const ep of rawDocEndpoints) {
      const schema = getResponseSchema(spec, 'GET', ep.oaPath, 200);
      if (ep.mustNotRequireOk) {
        assert.ok(
          !Array.isArray(schema.required) || !schema.required.includes('ok'),
          `${ep.oaPath} must NOT require 'ok' in OpenAPI schema`,
        );
      }

      const res = await app.fetch(new Request(ep.url, { method: 'GET' }));
      assert.equal(res.status, 200, `GET ${ep.oaPath} returned ${res.status}`);
      assert.match(res.headers.get('content-type') ?? '', /^application\/json/i);
      const payload = await res.json();
      if (ep.mustNotRequireOk) {
        assert.equal('ok' in payload, false, `${ep.oaPath} returns a raw document without an ok envelope`);
      }
      validateAgainstOpenApiSchema(spec, schema, payload, `GET ${ep.oaPath} 200`);
    }

    // Negative check: verify OkEnvelope-shaped payload is rejected by OpenApiDocument / AgentCardDocument / ExtensionManifestDocument
    assert.throws(() =>
      validateAgainstOpenApiSchema(spec, getResponseSchema(spec, 'GET', '/v1/openapi.json', 200), { ok: true }, 'bad openapi'),
    );
    assert.throws(() =>
      validateAgainstOpenApiSchema(spec, getResponseSchema(spec, 'GET', '/v1/agent-card.json', 200), { ok: true }, 'bad card'),
    );
    assert.throws(() =>
      validateAgainstOpenApiSchema(spec, getResponseSchema(spec, 'GET', '/v1/extensions/manifest', 200), { ok: true }, 'bad manifest'),
    );
  });

  it('Round 9: MigrationConflictItem.reason.enum documents consent_conflict and duplicate_deal_conflict', () => {
    const conflictSchema = spec.components?.schemas?.MigrationConflictItem;
    const reasons = conflictSchema?.properties?.reason?.enum ?? [];
    assert.ok(reasons.includes('consent_conflict'), 'Expected consent_conflict in MigrationConflictItem.reason.enum');
    assert.ok(
      reasons.includes('duplicate_deal_conflict'),
      'Expected duplicate_deal_conflict in MigrationConflictItem.reason.enum',
    );
    for (const reason of ['consent_conflict', 'duplicate_deal_conflict']) {
      validateAgainstOpenApiSchema(
        spec,
        conflictSchema,
        {
          object: reason === 'consent_conflict' ? 'person' : 'deal',
          reason,
          matched_ids: [],
          existing_external_ids: [],
          action: 'skipped',
        },
        `MigrationConflictItem(${reason})`,
      );
    }
  });
});
