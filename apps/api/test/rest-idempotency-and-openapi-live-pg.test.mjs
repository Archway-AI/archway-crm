import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, afterEach, before, describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  applyCrmMigrations,
  buildRestIdempotencyActorScope,
  computeRestIdempotencyDigest,
  createCrmPool,
  CrmPhase2Repository,
  CrmRepository,
  CrmRestIdempotencyRepository,
  IDEMPOTENCY_UNCACHED_CONTENT_TYPE,
  withOrgReadQuery,
  withOrgWriteQuery,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { deriveOrgSlackSigningSecret } from '@archwayai/crm-workers';
import { createCrmApp } from '../dist/index.js';
import { buildCrmOpenApiSpec } from '../dist/openapi.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

// Explicit allowlist for any intentionally undocumented internal /v1 routes.
// Keep empty unless a strictly internal-only test/debug route is ever added.
const INTERNAL_UNDOCUMENTED_V1_ALLOWLIST = new Set();

function normalizeHonoPathToOpenApi(honoPath) {
  return honoPath
    .replace(/:([A-Za-z0-9_]+)\{[^}]+\}/g, '{$1}')
    .replace(/:([A-Za-z0-9_]+)/g, '{$1}')
    .replace(/\/\*$/, '/{path}');
}

function normalizePathShape(oaPath) {
  return oaPath.replace(/\{[^}]+\}/g, '{}');
}

function resolveJsonPointer(root, ref) {
  assert.ok(typeof ref === 'string' && ref.startsWith('#/'), `invalid $ref pointer: ${String(ref)}`);
  const parts = ref
    .slice(2)
    .split('/')
    .map((p) => p.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur = root;
  for (const part of parts) {
    assert.ok(cur && typeof cur === 'object' && Object.hasOwn(cur, part), `dangling $ref pointer: ${ref}`);
    cur = cur[part];
  }
  return cur;
}

function collectAllRefs(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectAllRefs(item, out);
    return out;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === '$ref' && typeof v === 'string') out.push(v);
    else collectAllRefs(v, out);
  }
  return out;
}

function extractResponseSchemaRef(spec, op, statusCode) {
  const rawResp = op?.responses?.[statusCode];
  assert.ok(rawResp, `missing status ${statusCode} response`);
  const resp = rawResp.$ref ? resolveJsonPointer(spec, rawResp.$ref) : rawResp;
  const schema = resp?.content?.['application/json']?.schema;
  assert.ok(schema?.$ref, `expected typed $ref schema for status ${statusCode}, got ${JSON.stringify(schema)}`);
  resolveJsonPointer(spec, schema.$ref);
  return schema.$ref;
}

function validateValueAgainstOpenApiSchema(spec, rawSchema, value, jsonPath = '$') {
  const errors = [];
  if (!rawSchema || typeof rawSchema !== 'object') return errors;
  const schema = rawSchema.$ref ? resolveJsonPointer(spec, rawSchema.$ref) : rawSchema;

  if (Array.isArray(schema.anyOf)) {
    const branchErrors = schema.anyOf.map((branch) =>
      validateValueAgainstOpenApiSchema(spec, branch, value, jsonPath),
    );
    if (!branchErrors.some((errs) => errs.length === 0)) {
      errors.push(`${jsonPath}: did not match any branch of anyOf (${branchErrors.map((e) => e[0]).join(' | ')})`);
    }
    return errors;
  }

  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(
      (branch) => validateValueAgainstOpenApiSchema(spec, branch, value, jsonPath).length === 0,
    );
    if (matches.length !== 1) {
      errors.push(`${jsonPath}: expected exactly 1 oneOf branch match, got ${matches.length}`);
    }
    return errors;
  }

  if (Object.hasOwn(schema, 'const') && value !== schema.const) {
    errors.push(`${jsonPath}: expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${jsonPath}: expected one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`);
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    const matchesType = allowedTypes.some((t) => {
      if (t === 'null') return value === null;
      if (t === 'array') return Array.isArray(value);
      if (t === 'object') return typeof value === 'object' && value !== null && !Array.isArray(value);
      if (t === 'integer') return typeof value === 'number' && Number.isInteger(value);
      if (t === 'number') return typeof value === 'number' && Number.isFinite(value);
      if (t === 'boolean') return typeof value === 'boolean';
      if (t === 'string') return typeof value === 'string';
      return false;
    });
    if (!matchesType) {
      errors.push(
        `${jsonPath}: expected type ${JSON.stringify(schema.type)}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value} (${JSON.stringify(value)})`,
      );
      return errors;
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${jsonPath}: ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${jsonPath}: ${value} > maximum ${schema.maximum}`);
    }
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${jsonPath}: length ${value.length} < minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${jsonPath}: length ${value.length} > maxLength ${schema.maxLength}`);
    }
  }

  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++) {
      errors.push(...validateValueAgainstOpenApiSchema(spec, schema.items, value[i], `${jsonPath}[${i}]`));
    }
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
          errors.push(`${jsonPath}: missing required property '${reqKey}'`);
        }
      }
    }
    for (const [k, v] of Object.entries(value)) {
      if (Object.hasOwn(props, k)) {
        errors.push(...validateValueAgainstOpenApiSchema(spec, props[k], v, `${jsonPath}.${k}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${jsonPath}: unexpected additional property '${k}'`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        errors.push(
          ...validateValueAgainstOpenApiSchema(spec, schema.additionalProperties, v, `${jsonPath}.${k}`),
        );
      }
    }
  }

  return errors;
}

function assertMatchesOpenApiResponse(spec, method, routePath, statusCode, payload) {
  const op = spec.paths?.[routePath]?.[method.toLowerCase()];
  assert.ok(op, `missing OpenAPI operation ${method} ${routePath}`);
  const ref = extractResponseSchemaRef(spec, op, String(statusCode));
  const errors = validateValueAgainstOpenApiSchema(spec, { $ref: ref }, payload, `${method} ${routePath} (${statusCode})`);
  assert.deepEqual(
    errors,
    [],
    `Live response violated OpenAPI schema ${ref}:\n${errors.join('\n')}\nPayload: ${JSON.stringify(payload)}`,
  );
}

describe('OpenAPI 3.1 route coverage, typed $ref schemas, and gzipped byte budget', () => {
  it('documents 100% of registered /v1 routes with valid $ref schemas, typed request bodies, and complete path params under 65,000 gzipped bytes', () => {
    const spec = buildCrmOpenApiSpec('http://127.0.0.1:4201');
    const json = JSON.stringify(spec);
    const gzipBytes = gzipSync(Buffer.from(json, 'utf8')).length;

    assert.equal(spec.openapi, '3.1.0');
    assert.match(spec.info.summary, /111 tables/);
    assert.ok(
      gzipBytes < 65_000,
      `expected gzipped OpenAPI < 65,000 bytes, got ${gzipBytes} bytes`,
    );

    assert.equal(spec.components?.schemas?.OkEnvelope, undefined, 'OkEnvelope must be pruned once all /v1 JSON 2xx responses are strict');

    const requiredSchemas = [
      'ErrorEnvelope',
      'RecordEnvelope',
      'ListEnvelope',
      'MigrationResult',
      'WarrantsListResponse',
      'WarrantDetailResponse',
      'WarrantApproveResponse',
      'WarrantRejectResponse',
      'ApolloSearchResult',
      'ApolloEnrichResult',
      'QuoteEnvelope',
      'PublicBookingPortalResponse',
      'PublicBookingCreateResponse',
      'AuthEnvelope',
      'PipelineStagesReplaceResponse',
      'PipelineBoardEnvelope',
      'MailboxItemResponse',
      'MailboxSyncResponse',
      'MailboxSendResponse',
      'CadenceRunItemResponse',
      'CadenceAdvanceResponse',
      'TaskEnvelope',
      'SlackConfigResponse',
      'SlackInteractionResponse',
    ];
    for (const schemaName of requiredSchemas) {
      assert.ok(
        spec.components?.schemas?.[schemaName],
        `missing reusable component schema #/components/schemas/${schemaName}`,
      );
    }

    // Verify MigrationResult exposes all rich runtime fields (R4 S5.4)
    const migResultProps = spec.components.schemas.MigrationResult.properties;
    for (const field of [
      'dry_run',
      'import_batch_id',
      'would_create',
      'would_update',
      'created',
      'updated',
      'imported',
      'lists_planned',
      'list_memberships_planned',
      'suppressed_contacts',
      'total_deal_amount_by_currency',
      'conflicts',
      'warnings',
      'reconciliation',
    ]) {
      assert.ok(migResultProps?.[field], `MigrationResult OpenAPI schema missing property '${field}'`);
    }
    // Verify GtmCaptureRequest documents person.consent_state (R4 P0-2)
    assert.deepEqual(
      spec.components.schemas.GtmCaptureRequest.properties.person.properties.consent_state.enum,
      ['granted', 'withdrawn', 'pending', 'unknown'],
    );
    // Negative self-test proving runtime OpenAPI validator catches schema violations
    assert.throws(
      () =>
        assertMatchesOpenApiResponse(spec, 'POST', '/v1/import/migrate', 200, {
          ok: true,
          source: 'hubspot',
          dry_run: true,
          import_batch_id: 'mig_bad',
          imported: { companies: 'not_an_int' },
          conflicts: [],
          warnings: [],
        }),
      /expected type|missing required property/,
    );

    // Every $ref anywhere in the spec must resolve cleanly within components.
    const allRefs = collectAllRefs(spec);
    assert.ok(allRefs.length >= 400, `expected >= 400 $ref links across spec, got ${allRefs.length}`);
    for (const ref of allRefs) {
      resolveJsonPointer(spec, ref);
    }

    // Inspect every operation in spec.paths:
    // 1. No repetitive inline ok-only JSON responses
    // 2. Zero bare untyped `{ type: 'object' }` JSON request bodies
    // 3. Every {param} template segment has a matching required path parameter
    const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
    const documentedV1Ops = new Map();
    for (const [routePath, methods] of Object.entries(spec.paths)) {
      const pathVarNames = [...routePath.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]);
      for (const [methodLower, op] of Object.entries(methods)) {
        const method = methodLower.toUpperCase();
        if (!HTTP_METHODS.has(method)) continue;

        if (routePath.startsWith('/v1/') || routePath === '/v1') {
          documentedV1Ops.set(`${method} ${normalizePathShape(routePath)}`, { method, routePath });
        }

        const definedPathParams = new Set(
          (op.parameters ?? [])
            .filter((p) => p && p.in === 'path' && p.required === true)
            .map((p) => p.name),
        );
        for (const varName of pathVarNames) {
          assert.ok(
            definedPathParams.has(varName),
            `${method} ${routePath} is missing required path parameter '${varName}'`,
          );
        }

        const reqJsonSchema = op.requestBody?.content?.['application/json']?.schema;
        if (reqJsonSchema) {
          const resolvedReq = reqJsonSchema.$ref
            ? resolveJsonPointer(spec, reqJsonSchema.$ref)
            : reqJsonSchema;
          const hasTypedShape = Boolean(
            resolvedReq &&
              ((resolvedReq.properties && Object.keys(resolvedReq.properties).length > 0) ||
                Array.isArray(resolvedReq.oneOf) ||
                Array.isArray(resolvedReq.anyOf) ||
                resolvedReq.items),
          );
          assert.ok(
            hasTypedShape,
            `${method} ${routePath} has an untyped bare requestBody schema: ${JSON.stringify(reqJsonSchema)}`,
          );
        }

        for (const [status, resp] of Object.entries(op.responses ?? {})) {
          const inlineSchema = resp?.content?.['application/json']?.schema;
          if (inlineSchema && !inlineSchema.$ref) {
            const keys = Object.keys(inlineSchema.properties ?? {});
            assert.notDeepEqual(
              keys,
              ['ok'],
              `${method} ${routePath} (${status}) still uses inline ok-only schema instead of $ref`,
            );
          }
        }
      }
    }

    // Cross-check EVERY registered /v1 route in live Hono app.routes against spec.paths (100% coverage CI gate).
    const mockRepo = {
      pool: {
        connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
      },
    };
    const { app } = createCrmApp({
      repo: mockRepo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archway.example',
      replyToDomain: 'inbound.archway.example',
      replySigningSecret: 'openapi_coverage_guard_secret_at_least_32_bytes_long',
      auth: { standaloneToken: 'tok_openapi_guard', defaultOrgId: 'org_openapi' },
    });

    const registeredRoutes = new Set();
    const liveV1Ops = new Map();
    for (const r of app.routes) {
      const method = r.method.toUpperCase();
      if (!HTTP_METHODS.has(method)) continue;
      const oaPath = normalizeHonoPathToOpenApi(r.path);
      registeredRoutes.add(`${method} ${oaPath}`);
      if (oaPath.startsWith('/v1/') || oaPath === '/v1') {
        const key = `${method} ${normalizePathShape(oaPath)}`;
        if (!liveV1Ops.has(key)) {
          liveV1Ops.set(key, { method, routePath: oaPath });
        }
      }
    }

    const undocumentedV1 = [];
    const pathParamMismatches = [];
    for (const [key, live] of liveV1Ops.entries()) {
      if (INTERNAL_UNDOCUMENTED_V1_ALLOWLIST.has(`${live.method} ${live.routePath}`)) continue;
      const doc = documentedV1Ops.get(key);
      if (!doc) {
        undocumentedV1.push(`${live.method} ${live.routePath}`);
      } else if (doc.routePath !== live.routePath) {
        pathParamMismatches.push(`${live.method} live=${live.routePath} vs openapi=${doc.routePath}`);
      }
    }
    const staleDocumentedV1 = [];
    for (const [key, doc] of documentedV1Ops.entries()) {
      if (!liveV1Ops.has(key)) {
        staleDocumentedV1.push(`${doc.method} ${doc.routePath}`);
      }
    }

    assert.deepEqual(
      undocumentedV1,
      [],
      `Found ${undocumentedV1.length} undocumented /v1 routes:\n${undocumentedV1.join('\n')}`,
    );
    assert.deepEqual(
      staleDocumentedV1,
      [],
      `Found ${staleDocumentedV1.length} stale /v1 routes in OpenAPI absent from app.routes:\n${staleDocumentedV1.join('\n')}`,
    );
    assert.deepEqual(
      pathParamMismatches,
      [],
      `Found path parameter name mismatches between Hono and OpenAPI:\n${pathParamMismatches.join('\n')}`,
    );
    assert.ok(liveV1Ops.size >= 360, `expected >= 360 live /v1 operations, got ${liveV1Ops.size}`);

    const criticalRouteContracts = [
      ['POST', '/v1/import/migrate', '200', '#/components/schemas/MigrationResult'],
      ['POST', '/v1/import/migrate', '201', '#/components/schemas/MigrationResult'],
      ['POST', '/v1/enrichment/apollo/search', '200', '#/components/schemas/ApolloSearchResult'],
      ['POST', '/v1/enrichment/apollo/enrich', '200', '#/components/schemas/ApolloEnrichResult'],
      ['GET', '/v1/warrants/pending', '200', '#/components/schemas/WarrantsListResponse'],
      ['GET', '/v1/warrants/{actionId}', '200', '#/components/schemas/WarrantDetailResponse'],
      ['POST', '/v1/warrants/{actionId}/approve', '200', '#/components/schemas/WarrantApproveResponse'],
      ['POST', '/v1/warrants/{actionId}/reject', '200', '#/components/schemas/WarrantRejectResponse'],
      ['POST', '/v1/quotes/{quoteId}/issue', '200', '#/components/schemas/QuoteEnvelope'],
      ['POST', '/v1/quotes/{quoteId}/decide', '200', '#/components/schemas/QuoteEnvelope'],
      ['POST', '/v1/deals/{dealId}/quotes', '201', '#/components/schemas/QuoteEnvelope'],
      ['GET', '/v1/public/quotes/{token}', '200', '#/components/schemas/QuoteEnvelope'],
      ['POST', '/v1/public/quotes/{token}/accept', '200', '#/components/schemas/QuoteEnvelope'],
      ['GET', '/v1/public/bookings/{token}', '200', '#/components/schemas/PublicBookingPortalResponse'],
      ['POST', '/v1/public/bookings/{token}', '201', '#/components/schemas/PublicBookingCreateResponse'],
      ['POST', '/v1/objects/{slug}/records', '201', '#/components/schemas/RecordEnvelope'],
      ['POST', '/v1/objects/{slug}/query', '200', '#/components/schemas/ListEnvelope'],
      ['PUT', '/v1/objects/{slug}/upsert/{uniqueField}/{value}', '200', '#/components/schemas/RecordEnvelope'],
      ['POST', '/v1/objects/{slug}/batch/upsert', '200', '#/components/schemas/BatchUpsertEnvelope'],
      ['GET', '/v1/objects/{slug}/records/{id}/history', '200', '#/components/schemas/HistoryEnvelope'],
      ['GET', '/v1/pipelines/board', '200', '#/components/schemas/PipelineBoardEnvelope'],
      ['POST', '/v1/auth/standalone/setup', '201', '#/components/schemas/AuthEnvelope'],
      ['POST', '/v1/auth/standalone/login', '200', '#/components/schemas/AuthEnvelope'],
      ['GET', '/v1/auth/me', '200', '#/components/schemas/AuthEnvelope'],
      ['POST', '/v1/mailboxes', '201', '#/components/schemas/MailboxItemResponse'],
      ['POST', '/v1/mailboxes/{id}/sync', '200', '#/components/schemas/MailboxSyncResponse'],
      ['POST', '/v1/mailboxes/{id}/send', '200', '#/components/schemas/MailboxSendResponse'],
      ['POST', '/v1/cadences/enroll', '201', '#/components/schemas/CadenceRunItemResponse'],
      ['POST', '/v1/cadences/{id}/advance', '200', '#/components/schemas/CadenceAdvanceResponse'],
      ['POST', '/v1/tasks', '201', '#/components/schemas/TaskEnvelope'],
      ['POST', '/v1/bulk/csv/chunked', '201', '#/components/schemas/BulkJobEnvelope'],
    ];

    for (const [method, routePath, statusCode, expectedRef] of criticalRouteContracts) {
      assert.ok(
        registeredRoutes.has(`${method} ${routePath}`),
        `OpenAPI route ${method} ${routePath} does not match any live registered Hono route`,
      );
      const op = spec.paths?.[routePath]?.[method.toLowerCase()];
      assert.ok(op, `missing OpenAPI operation ${method} ${routePath}`);
      const actualRef = extractResponseSchemaRef(spec, op, statusCode);
      assert.equal(actualRef, expectedRef, `${method} ${routePath} (${statusCode}) schema $ref`);
    }
  });

  it('matches live handler schemas, enums, required fields, and status codes across all repaired OpenAPI contracts', () => {
    const spec = buildCrmOpenApiSpec('http://127.0.0.1:4201');
    const schemas = spec.components.schemas;

    // 1. POST /v1/agent/ask/execute
    assert.equal(schemas.ErrorEnvelope.properties.error.properties.retryable.type, 'boolean');
    assert.deepEqual(schemas.AskExecuteRequest.properties.mode.enum, ['execute', 'queue_autopilot']);
    assert.equal(schemas.AskExecuteRequest.properties.deal_id, undefined);

    // 2. CadenceBatchPreviewResponse & CadenceBatchRequest template_revision
    assert.equal(schemas.CadenceBatchPreviewResponse.properties.template_revision.type, 'string');
    assert.equal(schemas.CadenceBatchRequest.properties.template_revision.type, 'string');
    assert.equal(schemas.CadenceBatchRequest.properties.max_batch_size.type, 'integer');

    // 3. POST /v1/objects/{slug}/export.csv (RecordExportCsvRequest)
    assert.deepEqual(
      Object.keys(schemas.RecordExportCsvRequest.properties).sort(),
      ['bom', 'columns', 'filter', 'max_rows', 'search', 'sort'],
    );
    assert.equal(schemas.RecordExportCsvRequest.additionalProperties, false);
    assert.equal(schemas.RecordExportCsvRequest.properties.fields, undefined);
    assert.equal(schemas.RecordExportCsvRequest.properties.limit, undefined);

    // 4. POST /v1/validation-rules (ValidationRuleUpsertRequest)
    assert.equal(schemas.ValidationRuleUpsertRequest.properties.conditions.type, 'object');
    assert.equal(schemas.ValidationRuleUpsertRequest.properties.requirements.type, 'object');

    // 5. POST /v1/connectors/mcp (McpConnectorUpsertRequest)
    assert.deepEqual(
      Object.keys(schemas.McpConnectorUpsertRequest.properties).sort(),
      [
        'allow_in_playbooks',
        'allow_writes',
        'auth_mode',
        'credential_ref',
        'endpoint_url',
        'name',
        'slug',
        'status',
        'transport',
      ],
    );
    assert.deepEqual(schemas.McpConnectorUpsertRequest.properties.auth_mode.enum, [
      'none',
      'sealed_vault_ref',
      'connect_binding_ref',
      'estate_oidc',
    ]);
    assert.deepEqual(schemas.McpConnectorUpsertRequest.properties.transport.enum, [
      'streamable_http',
      'archway_estate',
    ]);
    assert.deepEqual(schemas.McpConnectorUpsertRequest.properties.status.enum, ['active', 'paused', 'error']);
    assert.equal(schemas.McpConnectorUpsertRequest.properties.enabled, undefined);
    assert.equal(schemas.McpConnectorUpsertRequest.properties.allowed_tools, undefined);

    // 6. POST /v1/quotes/{quoteId}/decide (QuoteDecideRequest)
    assert.deepEqual(schemas.QuoteDecideRequest.properties.decision.enum, ['approve', 'decline']);
    assert.ok(spec.paths['/v1/quotes/{quoteId}/decide'].post.responses['200']);
    assert.ok(spec.paths['/v1/quotes/{quoteId}/decide'].post.responses['202']);

    // 7. PUT /v1/quotes/{id}/signers (QuoteSignersPutRequest)
    const signerItem = schemas.QuoteSignersPutRequest.properties.signers.items;
    assert.equal(signerItem.properties.role, undefined);
    assert.deepEqual(signerItem.properties.signer_role.enum, ['business', 'legal', 'finance', 'executive']);
    assert.deepEqual([...signerItem.required].sort(), ['signer_email', 'signer_name']);

    // 8. POST /v1/oauth/{provider}/start (OAuthStartRequest)
    assert.deepEqual(schemas.OAuthStartRequest.properties.scope_preset.enum, [
      'mail_only',
      'calendar_only',
      'mail_and_calendar',
    ]);

    // 9. PUT /v1/agent/settings (AgentSettingsPutRequest)
    const expectedAgentModes = ['ask', 'ask_every_time', 'auto_run', 'auto_approve', 'always_allow', 'never'];
    for (const key of ['record_writes', 'record_edits', 'external_http', 'external_calls']) {
      assert.deepEqual(schemas.AgentSettingsPutRequest.properties[key].enum, expectedAgentModes);
    }

    // 10. POST /v1/formula-fields (FormulaFieldUpsertRequest)
    assert.deepEqual(schemas.FormulaFieldUpsertRequest.properties.output_type.enum, [
      'number',
      'currency',
      'boolean',
      'text',
    ]);

    // 11. POST /v1/mailboxes/imap (ImapMailboxConnectRequest)
    assert.deepEqual(schemas.ImapMailboxConnectRequest.properties.privacy_tier.enum, [
      'metadata_only',
      'subject_and_metadata',
      'full_content',
    ]);

    // 12. POST /v1/agent/ask/apply-schema (AskApplySchemaRequest)
    assert.equal(schemas.AskApplySchemaRequest.properties.launch_backfill, undefined);
    assert.equal(schemas.AskApplySchemaRequest.properties.run_backfill.type, 'boolean');
    assert.equal(schemas.AskApplySchemaRequest.properties.backfill_prompt.type, 'string');
    assert.deepEqual([...schemas.AskApplySchemaRequest.required].sort(), ['field_slug', 'object_slug']);
    assert.ok(spec.paths['/v1/agent/ask/apply-schema'].post.responses['201']);

    // 13. POST /v1/capture/scan (CaptureScanRequest)
    assert.equal(schemas.CaptureScanRequest.properties.since, undefined);
    assert.equal(schemas.CaptureScanRequest.properties.mailbox_id, undefined);
    assert.equal(schemas.CaptureScanRequest.properties.lookback_days.type, 'integer');

    // 14. POST /v1/inbox/threads/{threadKey}/copilot-draft (InboxCopilotDraftRequest)
    assert.deepEqual(schemas.InboxCopilotDraftRequest.properties.tone.enum, [
      'concise',
      'warm',
      'executive',
      'objection_handle',
    ]);

    // 15. POST /v1/sequence-templates (SequenceTemplateUpsertRequest)
    assert.equal(schemas.SequenceTemplateUpsertRequest.properties.active, undefined);
    assert.deepEqual(schemas.SequenceTemplateUpsertRequest.properties.status.enum, ['active', 'paused', 'archived']);
    assert.equal(schemas.SequenceTemplateUpsertRequest.properties.stop_on_reply.type, 'boolean');
    assert.equal(schemas.SequenceTemplateUpsertRequest.properties.stop_on_deal_close.type, 'boolean');

    // 16. POST /v1/deals/{id}/milestones & PATCH /v1/deals/{id}/milestones/{milestoneId}
    assert.equal(schemas.DealMilestoneUpsertRequest.properties.description, undefined);
    assert.equal(schemas.DealMilestoneUpsertRequest.properties.sort_order, undefined);
    assert.equal(schemas.DealMilestoneUpsertRequest.properties.id.format, 'uuid');
    assert.ok(schemas.DealMilestoneUpsertRequest.properties.owner_name);
    assert.equal(schemas.DealMilestoneUpsertRequest.properties.position.type, 'integer');
    assert.deepEqual(Object.keys(schemas.DealMilestonePatchRequest.properties), ['status']);

    // 17. PUT /v1/governance/policies (GovernancePoliciesPutRequest & GovernancePoliciesResponse)
    assert.equal(schemas.GovernancePoliciesPutRequest.properties.policies.type, 'array');
    assert.deepEqual(
      Object.keys(schemas.GovernancePoliciesPutRequest.properties.policies.items.properties).sort(),
      ['channel', 'domain', 'level'],
    );
    assert.equal(schemas.GovernancePoliciesResponse.properties.policies.type, 'array');

    // 18. Minor gaps + status codes + full-sweep checks
    assert.deepEqual(schemas.EmailTrackingEventCreateRequest.properties.event_type.enum, [
      'sent',
      'open',
      'click',
      'reply',
      'bounce',
      'unsubscribe',
    ]);
    assert.deepEqual(schemas.UserMemoryCreateRequest.properties.kind.enum, [
      'preference',
      'follow_up',
      'correction',
      'context',
    ]);
    assert.deepEqual(schemas.PublicMilestoneToggleRequest.properties.status.enum, [
      'pending',
      'in_progress',
      'completed',
      'blocked',
    ]);
    assert.equal(schemas.StaleDealRescueAutopilotRequest.properties.note, undefined);
    assert.equal(schemas.StaleDealRescueAutopilotRequest.properties.days_since_activity.type, 'number');
    assert.equal(schemas.StaleDealRescueAutopilotRequest.properties.person_id.format, 'uuid');
    assert.ok(spec.paths['/v1/autopilot/pricing-objection'].post.responses['201']);
    assert.equal(spec.paths['/v1/autopilot/pricing-objection'].post.responses['200'], undefined);
    assert.ok(spec.paths['/v1/autopilot/stale-deal-rescue'].post.responses['201']);
    assert.equal(spec.paths['/v1/autopilot/stale-deal-rescue'].post.responses['200'], undefined);
    assert.deepEqual(schemas.ConfigPackEnvelopeRequest.properties.expectedRevision.type, ['string', 'null']);
    assert.deepEqual(schemas.ConfigApplyResponse.properties.revision.type, ['string', 'null']);
    assert.deepEqual(schemas.ConfigExportResponse.properties.revision.type, ['string', 'null']);
    assert.equal(schemas.ExecutiveDigestRequest.properties.dispatch_slack, undefined);
    assert.equal(schemas.EvidenceDropRequest.properties.custom_fields, undefined);
    assert.ok(spec.paths['/v1/gtm/simulate-journey'].post.responses['201']);
    assert.ok(spec.paths['/v1/clipper/upsert'].post.responses['201']);
    assert.ok(spec.paths['/v1/estate/helpdesk/ticket'].post.responses['200']);
    assert.equal(spec.paths['/v1/estate/helpdesk/ticket'].post.responses['201'], undefined);

    // 19. R4 S5.1: DeliveryHealthEnvelope & CadenceDispatchResolveRequest include acknowledged_unadvanced recovery
    assert.deepEqual(schemas.CadenceDispatchResolveRequest.properties.action.enum, [
      'confirm_sent',
      'release_for_retry',
      'advance_acknowledged',
    ]);
    assert.deepEqual(schemas.CadenceDispatchResolveEnvelope.properties.action.enum, [
      'confirm_sent',
      'release_for_retry',
      'advance_acknowledged',
    ]);
    assert.equal(
      schemas.DeliveryHealthEnvelope.properties.summary.properties.acknowledged_unadvanced_count.type,
      'integer',
    );
    assert.deepEqual(
      schemas.DeliveryHealthEnvelope.properties.cadence_dispatches.items.properties.status.enum,
      ['awaiting_receipt', 'unknown_outcome', 'acknowledged_unadvanced'],
    );

    // 20. R5 4.4: Pipeline & stage deletion query params, RecordQueryCursor, and optional().nullable() parity
    assert.deepEqual(
      spec.paths['/v1/pipelines/{slug}'].delete.parameters.filter((p) => p.in === 'query').map((p) => p.name).sort(),
      ['dry_run', 'migrate_to_pipeline_slug', 'migrate_to_stage_slug', 'mode'],
    );
    assert.deepEqual(
      spec.paths['/v1/pipelines/{slug}/stages/{stageSlug}'].delete.parameters
        .filter((p) => p.in === 'query')
        .map((p) => p.name)
        .sort(),
      ['dry_run', 'migrate_to_stage_slug'],
    );
    assert.equal(schemas.RecordQueryRequest.properties.limit.maximum, 200);
    assert.deepEqual(schemas.ListEnvelope.properties.nextCursor, {
      anyOf: [{ $ref: '#/components/schemas/RecordQueryCursor' }, { type: 'null' }],
    });
    assert.deepEqual(schemas.DealOutcomeReturnStrokeRequest.required, ['deal_outcome']);
    assert.deepEqual(schemas.SlackConnectionUpsertRequest.required, undefined);
  });
});

describe(
  'Durable PostgreSQL 18 REST Idempotency-Key store (multi-instance survival, 409 conflict, in-progress lock, 5xx release, FORCE RLS)',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const suffix = randomBytes(4).toString('hex');
    const scratchDb = `crm_idem_live_${suffix}`;
    const appRole = `crm_idem_app_${suffix}`;
    const appPassword = `crm_idem_pw_${suffix}_2026!`;
    const ORG_A = `org_idem_a_${suffix}`;
    const ORG_B = `org_idem_b_${suffix}`;
    const TOKEN = 'idem_live_test_token_at_least_32_bytes_0123456789';

    let serverPool;
    let adminPool;
    let appPool;
    let events;

    function makeApiInstance(orgId, repoOverride) {
      const repo = repoOverride ?? new CrmRepository(appPool);
      return createCrmApp({
        repo,
        events,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway.example',
        replyToDomain: 'inbound.archway.example',
        replySigningSecret: 'idem_live_reply_signing_secret_32_bytes_min_0123',
        auth: { standaloneToken: TOKEN, defaultOrgId: orgId },
      }).app;
    }

    function authHeaders(orgId, extra = {}) {
      return {
        authorization: `Bearer ${TOKEN}`,
        'x-archway-org-id': orgId,
        'content-type': 'application/json',
        ...extra,
      };
    }

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      events = new FixtureEvents();
      serverPool = createCrmPool(ADMIN_URL, { max: 2 });
      serverPool.on('error', () => {});
      await serverPool.query(`CREATE DATABASE ${scratchDb}`);

      const adminUrl = new URL(ADMIN_URL);
      adminUrl.pathname = `/${scratchDb}`;
      adminPool = createCrmPool(adminUrl.toString(), { max: 4 });
      adminPool.on('error', () => {});
      await applyCrmMigrations(adminPool, { appRole, appPassword });

      const appUrl = new URL(adminUrl.toString());
      appUrl.username = appRole;
      appUrl.password = appPassword;
      appPool = createCrmPool(appUrl.toString(), { max: 6 });
      appPool.on('error', () => {});

      const pack = JSON.parse(
        readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
      );
      const bootApp = makeApiInstance(ORG_A);
      for (const orgId of [ORG_A, ORG_B]) {
        const res = await bootApp.fetch(
          new Request('http://local/v1/config', {
            method: 'PUT',
            headers: authHeaders(orgId),
            body: JSON.stringify({ pack, dryRun: false }),
          }),
        );
        assert.equal(res.status, 200, `failed to seed pack for ${orgId}`);
      }
      await events.settleHooks().catch(() => {});
    });

    afterEach(async () => {
      await events?.settleHooks().catch(() => {});
    });

    after(async () => {
      await events?.settleHooks().catch(() => {});
      await appPool?.end().catch(() => {});
      await adminPool?.end().catch(() => {});
      await serverPool?.query(`DROP DATABASE IF EXISTS ${scratchDb} WITH (FORCE)`).catch(() => {});
      await serverPool?.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
      await serverPool?.end().catch(() => {});
    });

    it('enforces ENABLE + FORCE RLS and least-privilege grants on public.crm_rest_idempotency_keys', async () => {
      const rlsRes = await adminPool.query(
        `SELECT c.relrowsecurity, c.relforcerowsecurity,
                pg_catalog.obj_description(c.oid, 'pg_class') AS comment,
                has_table_privilege($1, c.oid, 'SELECT') AS can_select,
                has_table_privilege($1, c.oid, 'INSERT') AS can_insert,
                has_table_privilege($1, c.oid, 'UPDATE') AS can_update,
                has_table_privilege($1, c.oid, 'DELETE') AS can_delete,
                has_table_privilege($1, c.oid, 'TRUNCATE') AS can_truncate
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = 'crm_rest_idempotency_keys'`,
        [appRole],
      );
      assert.equal(rlsRes.rows.length, 1);
      assert.equal(rlsRes.rows[0].relrowsecurity, true);
      assert.equal(rlsRes.rows[0].relforcerowsecurity, true);
      assert.ok(rlsRes.rows[0].comment && rlsRes.rows[0].comment.length > 10);
      assert.equal(rlsRes.rows[0].can_select, true);
      assert.equal(rlsRes.rows[0].can_insert, true);
      assert.equal(rlsRes.rows[0].can_update, true);
      assert.equal(rlsRes.rows[0].can_delete, true);
      assert.equal(rlsRes.rows[0].can_truncate, false);

      // Unscoped runtime queries fail closed under FORCE RLS.
      const unscoped = await appPool.query(`SELECT count(*)::int AS c FROM public.crm_rest_idempotency_keys`);
      assert.equal(unscoped.rows[0].c, 0);
    });

    it('survives restarts across two separate API instances, blocks payload mismatch with 409, and isolates tenants', async () => {
      const appInstance1 = makeApiInstance(ORG_A);
      const appInstance2 = makeApiInstance(ORG_A);

      const payload = JSON.stringify({
        name: 'Harbor Durable Systems',
        domain: 'harbordurable.example',
      });

      // 1. Instance 1 creates company with Idempotency-Key: k1
      const res1 = await appInstance1.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k1' }),
          body: payload,
        }),
      );
      assert.equal(res1.status, 201);
      assert.equal(res1.headers.get('x-idempotency-key'), 'k1');
      assert.equal(res1.headers.get('x-idempotent-replayed'), null);
      const body1 = await res1.json();
      assert.equal(body1.ok, true);
      assert.ok(body1.record?.id);

      // 2. Instance 2 (fresh memory!) replays Idempotency-Key: k1 and gets identical record ID without inserting a second row
      const res2 = await appInstance2.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k1' }),
          body: payload,
        }),
      );
      assert.equal(res2.status, 201);
      assert.equal(res2.headers.get('x-idempotent-replayed'), 'true');
      assert.equal(res2.headers.get('x-idempotency-replayed'), 'true');
      assert.equal(res2.headers.get('x-idempotency-key'), 'k1');
      const body2 = await res2.json();
      assert.equal(body2.record.id, body1.record.id);

      const countA1 = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm = 'harbordurable.example'`,
      );
      assert.equal(countA1.rows[0].c, 1);

      // 3. Instance 2 reusing Idempotency-Key: k1 with a DIFFERENT payload returns HTTP 409
      const conflictRes = await appInstance2.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k1' }),
          body: JSON.stringify({
            name: 'Different Payload Corp',
            domain: 'differentpayload.example',
          }),
        }),
      );
      assert.equal(conflictRes.status, 409);
      const conflictBody = await conflictRes.json();
      assert.equal(conflictBody.ok, false);
      assert.equal(conflictBody.error.code, 'IDEMPOTENCY_KEY_REUSED');
      assert.equal(conflictBody.error.remediation?.action, 'generate_fresh_idempotency_key');

      const countTampered = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm = 'differentpayload.example'`,
      );
      assert.equal(countTampered.rows[0].c, 0);

      // 4. Tenant isolation: ORG_B cannot read ORG_A's receipt and can reuse Idempotency-Key: k1 independently
      const orgBReceipts = await withOrgReadQuery(
        appPool,
        ORG_B,
        `SELECT idempotency_key FROM public.crm_rest_idempotency_keys`,
      );
      assert.deepEqual(orgBReceipts.rows, []);

      const appOrgB = makeApiInstance(ORG_B);
      const resOrgB = await appOrgB.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_B, { 'idempotency-key': 'k1' }),
          body: JSON.stringify({ name: 'Beta Isolated Corp', domain: 'betaisolated.example' }),
        }),
      );
      assert.equal(resOrgB.status, 201);
      assert.equal(resOrgB.headers.get('x-idempotent-replayed'), null);
      const bodyOrgB = await resOrgB.json();
      assert.notEqual(bodyOrgB.record.id, body1.record.id);

      // 5. Expiry reclamation: once k1 expires in Postgres, reusing k1 with a new payload succeeds cleanly
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `UPDATE public.crm_rest_idempotency_keys
         SET expires_at = now() - interval '5 seconds'
         WHERE idempotency_key = 'k1'`,
      );
      const afterExpiryRes = await appInstance2.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k1' }),
          body: JSON.stringify({ name: 'Post Expiry Corp', domain: 'postexpiry.example' }),
        }),
      );
      assert.equal(afterExpiryRes.status, 201);
      assert.equal(afterExpiryRes.headers.get('x-idempotent-replayed'), null);
    });

    it('returns 409 IDEMPOTENCY_REQUEST_IN_PROGRESS with Retry-After on concurrent in-flight keys and releases keys on 5xx failures', async () => {
      const idemRepo = new CrmRestIdempotencyRepository(appPool);
      const path = '/v1/objects/company/records';
      const bodyStr = JSON.stringify({ name: 'InFlight Corp', domain: 'inflight.example' });
      const actorScope = buildRestIdempotencyActorScope('standalone_operator', 'POST', path);
      const digest = computeRestIdempotencyDigest('POST', path, bodyStr);

      // Hold an active in_progress claim as if another instance is mid-request.
      const firstClaim = await idemRepo.claim(ORG_A, {
        actorScope,
        idempotencyKey: 'k_inflight_1',
        requestDigestSha256: digest,
      });
      assert.equal(firstClaim.kind, 'claimed');

      const appInstance = makeApiInstance(ORG_A);
      const inFlightRes = await appInstance.fetch(
        new Request(`http://local${path}`, {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_inflight_1' }),
          body: bodyStr,
        }),
      );
      assert.equal(inFlightRes.status, 409);
      assert.equal(inFlightRes.headers.get('retry-after'), '1');
      const inFlightJson = await inFlightRes.json();
      assert.equal(inFlightJson.ok, false);
      assert.equal(inFlightJson.error.code, 'IDEMPOTENCY_REQUEST_IN_PROGRESS');

      // Backdate updated_at to simulate a crashed worker (> 60s stale); retry reclaims and completes.
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `UPDATE public.crm_rest_idempotency_keys
         SET updated_at = now() - interval '90 seconds'
         WHERE idempotency_key = 'k_inflight_1'`,
      );
      const reclaimedRes = await appInstance.fetch(
        new Request(`http://local${path}`, {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_inflight_1' }),
          body: bodyStr,
        }),
      );
      assert.equal(reclaimedRes.status, 201);
      const reclaimedBody = await reclaimedRes.json();
      assert.ok(reclaimedBody.record?.id);

      // Transient 5xx deletes the in_progress row so caller can safely retry with the same Idempotency-Key.
      const baseRepo = new CrmRepository(appPool);
      const origCreate = baseRepo.createRecord.bind(baseRepo);
      let attempts = 0;
      baseRepo.createRecord = async (...args) => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('simulated transient 500 failure');
        }
        return origCreate(...args);
      };
      const flakyApp = makeApiInstance(ORG_A, baseRepo);
      const retryPayload = JSON.stringify({ name: 'Transient Retry Corp', domain: 'transientretry.example' });

      const failed500 = await flakyApp.fetch(
        new Request(`http://local${path}`, {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_retry_500' }),
          body: retryPayload,
        }),
      );
      assert.equal(failed500.status, 500);

      // Verify the in_progress row was released from PostgreSQL immediately on 500.
      const lingering = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT state FROM public.crm_rest_idempotency_keys WHERE idempotency_key = 'k_retry_500'`,
      );
      assert.deepEqual(lingering.rows, []);

      // Retry with the exact same Idempotency-Key now succeeds and persists the completed receipt.
      const recovered = await flakyApp.fetch(
        new Request(`http://local${path}`, {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_retry_500' }),
          body: retryPayload,
        }),
      );
      assert.equal(recovered.status, 201);
      const recoveredJson = await recovered.json();
      assert.ok(recoveredJson.record?.id);

      const replayedRecovered = await makeApiInstance(ORG_A).fetch(
        new Request(`http://local${path}`, {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_retry_500' }),
          body: retryPayload,
        }),
      );
      assert.equal(replayedRecovered.status, 201);
      assert.equal(replayedRecovered.headers.get('x-idempotent-replayed'), 'true');
      assert.equal((await replayedRecovered.json()).record.id, recoveredJson.record.id);
      assert.equal(attempts, 2);
    });

    it('replays 204 No Content cleanly across instances without TypeError 500 or bogus content-type', async () => {
      const app1 = makeApiInstance(ORG_A);
      const app2 = makeApiInstance(ORG_A);

      // Provision a real SCIM user so DELETE /v1/scim/v2/Users/:id returns a real 204 No Content.
      const createRes = await app1.fetch(
        new Request('http://local/v1/scim/v2/Users', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            userName: `scim-204-${suffix}@harbor.example`,
            displayName: 'SCIM Delete Replay User',
            emails: [{ value: `scim-204-${suffix}@harbor.example`, primary: true }],
            active: true,
          }),
        }),
      );
      assert.equal(createRes.status, 201);
      const scimUser = await createRes.json();
      assert.ok(scimUser.id);

      const del1 = await app1.fetch(
        new Request(`http://local/v1/scim/v2/Users/${scimUser.id}`, {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_scim_del_204' }),
        }),
      );
      assert.equal(del1.status, 204);
      assert.equal(del1.headers.get('x-idempotency-key'), 'k_scim_del_204');
      assert.equal(del1.headers.get('x-idempotent-replayed'), null);
      assert.equal(del1.headers.get('content-type'), null);
      assert.equal(await del1.text(), '');

      // Replaying on a second fresh instance must return 204 with replay headers, never 500 TypeError.
      const del2 = await app2.fetch(
        new Request(`http://local/v1/scim/v2/Users/${scimUser.id}`, {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_scim_del_204' }),
        }),
      );
      assert.equal(del2.status, 204);
      assert.equal(del2.headers.get('x-idempotent-replayed'), 'true');
      assert.equal(del2.headers.get('x-idempotency-replayed'), 'true');
      assert.equal(del2.headers.get('x-idempotency-key'), 'k_scim_del_204');
      assert.equal(del2.headers.get('content-type'), null);
      assert.equal(await del2.text(), '');

      // Also verify the in-memory fallback replay branch on 204 No Content.
      const fallbackRepo = {
        pool: {
          connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
        },
        getOrgQuotas: async () => ({ api_rpm_limit: 1000 }),
      };
      const fallbackApp = createCrmApp({
        repo: fallbackRepo,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway.example',
        replyToDomain: 'inbound.archway.example',
        replySigningSecret: 'idem_live_reply_signing_secret_32_bytes_min_0123',
        auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
      }).app;
      let fallbackCalls = 0;
      fallbackApp.delete('/v1/_test/null-body-204', () => {
        fallbackCalls += 1;
        return new Response(null, { status: 204 });
      });

      const fb1 = await fallbackApp.fetch(
        new Request('http://local/v1/_test/null-body-204', {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_fb_204' }),
        }),
      );
      assert.equal(fb1.status, 204);
      assert.equal(fb1.headers.get('x-idempotency-key'), 'k_fb_204');
      assert.equal(fb1.headers.get('content-type'), null);

      const fb2 = await fallbackApp.fetch(
        new Request('http://local/v1/_test/null-body-204', {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_fb_204' }),
        }),
      );
      assert.equal(fb2.status, 204);
      assert.equal(fb2.headers.get('x-idempotent-replayed'), 'true');
      assert.equal(fb2.headers.get('content-type'), null);
      assert.equal(fallbackCalls, 1);
    });

    it('never caches 403 WARRANT_REQUIRED and binds X-Archway-Warrant into the idempotency digest', async () => {
      let mailSentCount = 0;
      const validWarrant = 'war_v1.idem_quote_approved_001';
      const otherWarrant = 'war_v1.idem_quote_other_002';
      const strictLedger = {
        async propose() {
          return { status: 'pending_approval', actionId: 'act_pending_1', approvalUrl: 'https://ledger.example/a/1' };
        },
        async verifyWarrant(token) {
          if (token !== validWarrant) {
            return { valid: false, actionId: '', warrantToken: token, reason: 'invalid warrant' };
          }
          return { valid: true, actionId: 'act_idem_quote_1', warrantToken: token };
        },
        async complete(actionId, _token, outcome) {
          return { receiptId: `rcpt_${actionId}`, status: outcome };
        },
      };

      const makeGovernedApp = () =>
        createCrmApp({
          repo: new CrmRepository(appPool),
          events,
          mail: {
            provider: 'resend',
            send: async (msg) => {
              mailSentCount += 1;
              return { provider: 'resend', messageId: `re_idem_${mailSentCount}`, replyTo: msg.replyTo ?? null };
            },
          },
          mailFrom: 'quotes@archway.example',
          replyToDomain: 'inbound.archway.example',
          replySigningSecret: 'idem_live_reply_signing_secret_32_bytes_min_0123',
          ledger: strictLedger,
          auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
        }).app;

      const app1 = makeGovernedApp();
      const companyRes = await app1.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ name: 'Warrant Retry Co', domain: `warrant-${suffix}.example` }),
        }),
      );
      assert.equal(companyRes.status, 201);
      const company = (await companyRes.json()).record;

      const dealRes = await app1.fetch(
        new Request('http://local/v1/objects/deal/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Warrant Retry Deal',
            company_id: company.id,
            amount_cents: 250_000,
          }),
        }),
      );
      assert.equal(dealRes.status, 201);
      const deal = (await dealRes.json()).record;

      const quoteRes = await app1.fetch(
        new Request(`http://local/v1/deals/${deal.id}/quotes`, {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Warrant Retry Quote v1',
            recipient_email: 'buyer@warrant.example',
            currency: 'USD',
            line_items: [{ sku: 'PRO-1', name: 'Pro Seat', quantity: 5, unit_price_cents: 50_000 }],
          }),
        }),
      );
      assert.equal(quoteRes.status, 201);
      const quote = (await quoteRes.json()).quote;

      const issueBody = JSON.stringify({ recipient_email: 'buyer@warrant.example' });
      const issueUrl = `http://local/v1/quotes/${quote.id}/issue`;

      // 1. Warrantless call fails with 403 WARRANT_REQUIRED and MUST NOT cache or emit X-Idempotency-Key.
      const deniedRes = await app1.fetch(
        new Request(issueUrl, {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_warrant_retry' }),
          body: issueBody,
        }),
      );
      assert.equal(deniedRes.status, 403);
      assert.equal((await deniedRes.json()).error.code, 'WARRANT_REQUIRED');
      assert.equal(deniedRes.headers.get('x-idempotency-key'), null);

      const after403 = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT state FROM public.crm_rest_idempotency_keys WHERE idempotency_key = 'k_warrant_retry'`,
      );
      assert.deepEqual(after403.rows, []);

      // 2. Retrying with the SAME Idempotency-Key plus a valid X-Archway-Warrant succeeds cleanly.
      const issuedRes = await app1.fetch(
        new Request(issueUrl, {
          method: 'POST',
          headers: authHeaders(ORG_A, {
            'idempotency-key': 'k_warrant_retry',
            'x-archway-warrant': validWarrant,
          }),
          body: issueBody,
        }),
      );
      assert.equal(issuedRes.status, 200);
      assert.equal(issuedRes.headers.get('x-idempotency-key'), 'k_warrant_retry');
      assert.equal(issuedRes.headers.get('x-idempotent-replayed'), null);
      assert.equal((await issuedRes.json()).status, 'sent');
      assert.equal(mailSentCount, 1);

      // 3. Replaying with the exact same warrant replays cleanly without re-sending mail.
      const app2 = makeGovernedApp();
      const replayedRes = await app2.fetch(
        new Request(issueUrl, {
          method: 'POST',
          headers: authHeaders(ORG_A, {
            'idempotency-key': 'k_warrant_retry',
            'x-archway-warrant': validWarrant,
          }),
          body: issueBody,
        }),
      );
      assert.equal(replayedRes.status, 200);
      assert.equal(replayedRes.headers.get('x-idempotent-replayed'), 'true');
      assert.equal(mailSentCount, 1);

      // 4. Reusing the same Idempotency-Key without the warrant or with a different warrant returns 409 conflict.
      const noWarrantConflict = await app2.fetch(
        new Request(issueUrl, {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_warrant_retry' }),
          body: issueBody,
        }),
      );
      assert.equal(noWarrantConflict.status, 409);
      assert.equal((await noWarrantConflict.json()).error.code, 'IDEMPOTENCY_KEY_REUSED');

      const differentWarrantConflict = await app2.fetch(
        new Request(issueUrl, {
          method: 'POST',
          headers: authHeaders(ORG_A, {
            'idempotency-key': 'k_warrant_retry',
            'x-archway-warrant': otherWarrant,
          }),
          body: issueBody,
        }),
      );
      assert.equal(differentWarrantConflict.status, 409);
      assert.equal((await differentWarrantConflict.json()).error.code, 'IDEMPOTENCY_KEY_REUSED');
    });

    it('includes canonical sorted query parameters in requestDigest and rejects differing query params with 409', async () => {
      const app1 = makeApiInstance(ORG_A);
      const app2 = makeApiInstance(ORG_A);

      // Create a non-default pipeline so DELETE ?dry_run=true returns 200 preview.
      const createPipRes = await app1.fetch(
        new Request('http://local/v1/pipelines', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            slug: 'partners_idem',
            name: 'Partners Idempotency Pipeline',
            stages: [
              { slug: 'discovery', name: 'Discovery', stage_category: 'open', probability_bps: 2000 },
              { slug: 'won', name: 'Won', stage_category: 'won', probability_bps: 10000 },
            ],
          }),
        }),
      );
      assert.equal(createPipRes.status, 201);

      // 1. DELETE /v1/pipelines/partners_idem?dry_run=true vs ?dry_run=false with the same Idempotency-Key -> 409
      const dryRunPreview = await app1.fetch(
        new Request('http://local/v1/pipelines/partners_idem?dry_run=true', {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_query_dryrun' }),
        }),
      );
      assert.equal(dryRunPreview.status, 200);
      assert.equal(dryRunPreview.headers.get('x-idempotency-key'), 'k_query_dryrun');

      const dryRunReplay = await app2.fetch(
        new Request('http://local/v1/pipelines/partners_idem?dry_run=true', {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_query_dryrun' }),
        }),
      );
      assert.equal(dryRunReplay.status, 200);
      assert.equal(dryRunReplay.headers.get('x-idempotent-replayed'), 'true');

      const liveDeleteMismatch = await app2.fetch(
        new Request('http://local/v1/pipelines/partners_idem?dry_run=false', {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_query_dryrun' }),
        }),
      );
      assert.equal(liveDeleteMismatch.status, 409);
      assert.equal((await liveDeleteMismatch.json()).error.code, 'IDEMPOTENCY_KEY_REUSED');

      // 2. Equivalent query parameter order (?mode=archive&dry_run=true vs ?dry_run=true&mode=archive) replays cleanly.
      const orderA = await app1.fetch(
        new Request('http://local/v1/pipelines/partners_idem?mode=archive&dry_run=true', {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_query_order' }),
        }),
      );
      assert.equal(orderA.status, 200);

      const orderB = await app2.fetch(
        new Request('http://local/v1/pipelines/partners_idem?dry_run=true&mode=archive', {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_query_order' }),
        }),
      );
      assert.equal(orderB.status, 200);
      assert.equal(orderB.headers.get('x-idempotent-replayed'), 'true');

      // 3. DELETE /v1/agents/leases/:objectSlug/:recordId?lease_token=token_A vs ?lease_token=token_B -> 409
      const compRes = await app1.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ name: 'Lease Query Co', domain: `lease-query-${suffix}.example` }),
        }),
      );
      assert.equal(compRes.status, 201);
      const company = (await compRes.json()).record;

      const leaseA = await app1.fetch(
        new Request(`http://local/v1/agents/leases/company/${company.id}?lease_token=token_A`, {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_lease_token_diff' }),
        }),
      );
      assert.equal(leaseA.status, 200);

      const leaseB = await app2.fetch(
        new Request(`http://local/v1/agents/leases/company/${company.id}?lease_token=token_B`, {
          method: 'DELETE',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_lease_token_diff' }),
        }),
      );
      assert.equal(leaseB.status, 409);
      assert.equal((await leaseB.json()).error.code, 'IDEMPOTENCY_KEY_REUSED');
    });

    it('enforces per-claim ownership predicate in complete() and release() after stale lock reclaim', async () => {
      const idemRepo = new CrmRestIdempotencyRepository(appPool);
      const path = '/v1/objects/company/records';
      const bodyStr = JSON.stringify({ name: 'Ownership Guard Corp' });
      const actorScope = buildRestIdempotencyActorScope('standalone_operator', 'POST', path);
      const digest = computeRestIdempotencyDigest('POST', path, bodyStr);

      // 1. Worker A acquires initial claim.
      const claimA = await idemRepo.claim(ORG_A, {
        actorScope,
        idempotencyKey: 'k_owner_predicate',
        requestDigestSha256: digest,
      });
      assert.equal(claimA.kind, 'claimed');
      assert.ok(typeof claimA.claimToken === 'string' && claimA.claimToken.length > 0);

      // 2. Worker A stalls past stale timeout; Worker B reclaims the lock.
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `UPDATE public.crm_rest_idempotency_keys
         SET updated_at = clock_timestamp() - interval '90 seconds'
         WHERE idempotency_key = 'k_owner_predicate'`,
      );
      const claimB = await idemRepo.claim(ORG_A, {
        actorScope,
        idempotencyKey: 'k_owner_predicate',
        requestDigestSha256: digest,
      });
      assert.equal(claimB.kind, 'claimed');
      assert.notEqual(claimB.claimToken, claimA.claimToken);

      // 3. Late Worker A CANNOT release Worker B's active in_progress lock.
      const staleRelease = await idemRepo.release(ORG_A, {
        actorScope,
        idempotencyKey: 'k_owner_predicate',
        requestDigestSha256: digest,
        claimToken: claimA.claimToken,
      });
      assert.equal(staleRelease, false);

      // 4. Late Worker A CANNOT overwrite Worker B's active in_progress lock with complete().
      const staleComplete = await idemRepo.complete(ORG_A, {
        actorScope,
        idempotencyKey: 'k_owner_predicate',
        requestDigestSha256: digest,
        claimToken: claimA.claimToken,
        statusCode: 201,
        contentType: 'application/json; charset=utf-8',
        responseBody: JSON.stringify({ ok: true, owner: 'stale_A' }),
      });
      assert.equal(staleComplete, false);

      const midRow = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT state, response_body FROM public.crm_rest_idempotency_keys WHERE idempotency_key = 'k_owner_predicate'`,
      );
      assert.equal(midRow.rows.length, 1);
      assert.equal(midRow.rows[0].state, 'in_progress');
      assert.equal(midRow.rows[0].response_body, null);

      // 5. Worker B completes cleanly with its own claimToken and subsequent replays return Worker B's response.
      const winnerComplete = await idemRepo.complete(ORG_A, {
        actorScope,
        idempotencyKey: 'k_owner_predicate',
        requestDigestSha256: digest,
        claimToken: claimB.claimToken,
        statusCode: 201,
        contentType: 'application/json; charset=utf-8',
        responseBody: JSON.stringify({ ok: true, owner: 'winner_B' }),
      });
      assert.equal(winnerComplete, true);

      const replay = await idemRepo.claim(ORG_A, {
        actorScope,
        idempotencyKey: 'k_owner_predicate',
        requestDigestSha256: digest,
      });
      assert.equal(replay.kind, 'replay');
      assert.equal(replay.statusCode, 201);
      assert.deepEqual(JSON.parse(replay.responseBody), { ok: true, owner: 'winner_B' });
    });

    it('persists compact receipts for oversized/binary/NUL 2xx responses (zero double execution), retains uncertain claims on complete() failure, and skips excluded paths/401', async () => {
      const app1 = makeApiInstance(ORG_A);
      const app2 = makeApiInstance(ORG_A);

      const counts = {
        binary: 0,
        nul: 0,
        oversizedCl: 0,
        oversizedNoCl: 0,
        oversizedStream: 0,
        auth401: 0,
      };
      const mountTestRoutes = (targetApp) => {
        targetApp.post('/v1/_test/binary-pdf', () => {
          counts.binary += 1;
          return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff]), {
            status: 200,
            headers: { 'content-type': 'application/pdf' },
          });
        });
        targetApp.post('/v1/_test/raw-nul-body', () => {
          counts.nul += 1;
          return new Response('prefix\u0000suffix', {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          });
        });
        targetApp.post('/v1/_test/oversized-body', () => {
          counts.oversizedCl += 1;
          return new Response('x'.repeat(600_000), {
            status: 201,
            headers: { 'content-type': 'text/plain; charset=utf-8', 'content-length': '600000' },
          });
        });
        targetApp.post('/v1/_test/oversized-no-cl', () => {
          counts.oversizedNoCl += 1;
          return new Response('y'.repeat(600_000), {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          });
        });
        targetApp.post('/v1/_test/oversized-stream', () => {
          counts.oversizedStream += 1;
          const chunk = new Uint8Array(64 * 1024).fill(0x73);
          let sent = 0;
          const stream = new ReadableStream({
            pull(controller) {
              if (sent >= 10) {
                controller.close();
                return;
              }
              sent += 1;
              controller.enqueue(chunk);
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          });
        });
        targetApp.post('/v1/_test/export.csv', () =>
          new Response('id,name\n1,Harbor\n', {
            status: 200,
            headers: { 'content-type': 'text/csv; charset=utf-8' },
          }),
        );
        targetApp.post('/v1/_test/downstream-401', (c) => {
          counts.auth401 += 1;
          if (counts.auth401 === 1) {
            return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Upstream 401' } }, 401);
          }
          return c.json({ ok: true, attempt: counts.auth401 }, 200);
        });
      };
      mountTestRoutes(app1);
      mountTestRoutes(app2);

      // 1. /v1/agent/ask/stream and */export.csv remain excluded from idempotency caching and emit no X-Idempotency-Key.
      const streamRes = await app1.fetch(
        new Request('http://local/v1/agent/ask/stream', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_ask_stream_skip' }),
          body: JSON.stringify({ question: 'Which deals need attention?' }),
        }),
      );
      assert.equal(streamRes.status, 200);
      assert.match(streamRes.headers.get('content-type') ?? '', /^text\/event-stream/i);
      assert.equal(streamRes.headers.get('x-idempotency-key'), null);
      await streamRes.text();

      const exportCsvRes = await app1.fetch(
        new Request('http://local/v1/_test/export.csv', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_export_csv_skip' }),
          body: '{}',
        }),
      );
      assert.equal(exportCsvRes.status, 200);
      assert.equal(exportCsvRes.headers.get('x-idempotency-key'), null);

      // 2. Oversized (> 512 KiB, with and without Content-Length), binary PDF, and NUL-byte 2xx responses
      //    NEVER release their claim. They persist a compact completed receipt so retries execute handler ONCE.
      const uncacheableCases = [
        { key: 'k_binary_compact', path: '/v1/_test/binary-pdf', status: 200, counter: 'binary', expectedLen: 6 },
        { key: 'k_nul_compact', path: '/v1/_test/raw-nul-body', status: 200, counter: 'nul', expectedLen: 13 },
        { key: 'k_oversized_cl_compact', path: '/v1/_test/oversized-body', status: 201, counter: 'oversizedCl', expectedLen: 600_000 },
        { key: 'k_oversized_nocl_compact', path: '/v1/_test/oversized-no-cl', status: 200, counter: 'oversizedNoCl', expectedLen: 600_000 },
        { key: 'k_oversized_stream_compact', path: '/v1/_test/oversized-stream', status: 200, counter: 'oversizedStream', expectedLen: 655_360 },
      ];
      for (const tc of uncacheableCases) {
        const first = await app1.fetch(
          new Request(`http://local${tc.path}`, {
            method: 'POST',
            headers: authHeaders(ORG_A, { 'idempotency-key': tc.key }),
            body: '{}',
          }),
        );
        assert.equal(first.status, tc.status, tc.key);
        assert.equal(first.headers.get('x-idempotency-key'), tc.key, tc.key);
        assert.equal(first.headers.get('x-idempotent-replayed'), null, tc.key);
        const firstBytes = new Uint8Array(await first.arrayBuffer());
        assert.equal(firstBytes.byteLength, tc.expectedLen, tc.key);
        assert.equal(counts[tc.counter], 1, tc.key);

        // Retry on a second fresh instance MUST replay compact receipt without re-running handler!
        const second = await app2.fetch(
          new Request(`http://local${tc.path}`, {
            method: 'POST',
            headers: authHeaders(ORG_A, { 'idempotency-key': tc.key }),
            body: '{}',
          }),
        );
        assert.equal(second.status, tc.status, `${tc.key} replay status`);
        assert.equal(second.headers.get('x-idempotent-replayed'), 'true', `${tc.key} replay header`);
        assert.equal(second.headers.get('x-idempotency-replayed'), 'true', `${tc.key} replay header 2`);
        assert.equal(second.headers.get('x-idempotency-body-omitted'), 'true', `${tc.key} omitted header`);
        assert.equal(second.headers.get('x-idempotency-key'), tc.key, `${tc.key} key header`);
        assert.match(second.headers.get('content-type') ?? '', /^application\/json/i);
        const replayJson = await second.json();
        assert.equal(replayJson.ok, true);
        assert.equal(replayJson.idempotency_body_omitted, true);
        assert.equal(replayJson.original_status, tc.status);
        assert.equal(counts[tc.counter], 1, `${tc.key} handler MUST execute exactly once across 2 identical requests`);
      }

      // Verify compact receipts are persisted in PostgreSQL with IDEMPOTENCY_UNCACHED_CONTENT_TYPE.
      const compactRows = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT idempotency_key, state, content_type
         FROM public.crm_rest_idempotency_keys
         WHERE idempotency_key IN ('k_binary_compact', 'k_nul_compact', 'k_oversized_cl_compact', 'k_oversized_nocl_compact', 'k_oversized_stream_compact')
         ORDER BY idempotency_key`,
      );
      assert.equal(compactRows.rows.length, 5);
      for (const row of compactRows.rows) {
        assert.equal(row.state, 'completed');
        assert.equal(row.content_type, IDEMPOTENCY_UNCACHED_CONTENT_TYPE);
      }

      // 3. Downstream 401 is still NOT cached and releases its claim so retry succeeds cleanly.
      const first401 = await app1.fetch(
        new Request('http://local/v1/_test/downstream-401', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_downstream_401' }),
          body: '{}',
        }),
      );
      assert.equal(first401.status, 401);
      assert.equal(first401.headers.get('x-idempotency-key'), null);

      const retryAfter401 = await app1.fetch(
        new Request('http://local/v1/_test/downstream-401', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_downstream_401' }),
          body: '{}',
        }),
      );
      assert.equal(retryAfter401.status, 200);
      assert.equal(retryAfter401.headers.get('x-idempotency-key'), 'k_downstream_401');
      assert.equal((await retryAfter401.json()).attempt, 2);

      // Verify zero rows for excluded paths.
      const skippedRows = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT idempotency_key
         FROM public.crm_rest_idempotency_keys
         WHERE idempotency_key IN ('k_ask_stream_skip', 'k_export_csv_skip')`,
      );
      assert.deepEqual(skippedRows.rows, []);

      // 4a. If full-body complete() throws once after a committed 2xx mutation, middleware falls back
      //     to compact complete() so retry #2 replays cleanly with ZERO double execution.
      const origComplete = CrmRestIdempotencyRepository.prototype.complete;
      let completeAttempt = 0;
      CrmRestIdempotencyRepository.prototype.complete = async function (orgId, input) {
        completeAttempt += 1;
        if (completeAttempt === 1) {
          throw new Error('simulated transient pg failure on full-body complete');
        }
        return origComplete.call(this, orgId, input);
      };
      const fallbackDomain = `complete-fallback-${suffix}.example`;
      const fallbackPayload = JSON.stringify({
        name: 'Compact Fallback Committed Co',
        domain: fallbackDomain,
      });
      try {
        const res1 = await app1.fetch(
          new Request('http://local/v1/objects/company/records', {
            method: 'POST',
            headers: authHeaders(ORG_A, { 'idempotency-key': 'k_complete_fallback' }),
            body: fallbackPayload,
          }),
        );
        assert.equal(res1.status, 201);
        assert.equal(res1.headers.get('x-idempotency-key'), 'k_complete_fallback');
        assert.equal(completeAttempt, 2);
      } finally {
        CrmRestIdempotencyRepository.prototype.complete = origComplete;
      }

      const fallbackReplay = await app2.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_complete_fallback' }),
          body: fallbackPayload,
        }),
      );
      assert.equal(fallbackReplay.status, 201);
      assert.equal(fallbackReplay.headers.get('x-idempotent-replayed'), 'true');
      assert.equal(fallbackReplay.headers.get('x-idempotency-body-omitted'), 'true');
      const fallbackCount = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm = $1`,
        [fallbackDomain],
      );
      assert.equal(fallbackCount.rows[0].c, 1);

      // 4b. If BOTH full-body and compact complete() throw after a committed 2xx mutation,
      //     response stays 201 (not 500), omits X-Idempotency-Key, and marks the claim
      //     'receipt_uncertain' (storing status_code = 201). Even AFTER backdating updated_at
      //     by 120 seconds (2x past the 60s stale window), a retry from a second independent
      //     API instance MUST fail closed with 409 IDEMPOTENCY_RECEIPT_UNCERTAIN and NEVER
      //     double-execute!
      const totalFailDomain = `complete-err-${suffix}.example`;
      const totalFailPayload = JSON.stringify({
        name: 'Committed Despite Total Complete Error Co',
        domain: totalFailDomain,
      });
      CrmRestIdempotencyRepository.prototype.complete = async () => {
        throw new Error('simulated total pg failure during idempotency complete');
      };
      try {
        const resAfterCompleteErr = await app1.fetch(
          new Request('http://local/v1/objects/company/records', {
            method: 'POST',
            headers: authHeaders(ORG_A, { 'idempotency-key': 'k_complete_error' }),
            body: totalFailPayload,
          }),
        );
        assert.equal(resAfterCompleteErr.status, 201);
        assert.equal(resAfterCompleteErr.headers.get('x-idempotency-key'), null);
        const created = await resAfterCompleteErr.json();
        assert.equal(created.ok, true);
        assert.ok(created.record?.id);
      } finally {
        CrmRestIdempotencyRepository.prototype.complete = origComplete;
      }

      // Claim MUST transition to non-reclaimable 'receipt_uncertain' with status_code = 201.
      const uncertainClaim = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT state, status_code FROM public.crm_rest_idempotency_keys WHERE idempotency_key = 'k_complete_error'`,
      );
      assert.deepEqual(uncertainClaim.rows, [{ state: 'receipt_uncertain', status_code: 201 }]);

      // Backdate updated_at by 120 seconds (2x past the 60s stale in_progress window!).
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `UPDATE public.crm_rest_idempotency_keys
         SET updated_at = now() - interval '120 seconds'
         WHERE idempotency_key = 'k_complete_error'`,
      );

      // Retry from a second independent API instance past stale timeout MUST return 409 IDEMPOTENCY_RECEIPT_UNCERTAIN.
      const blockedRetry = await app2.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_complete_error' }),
          body: totalFailPayload,
        }),
      );
      assert.equal(blockedRetry.status, 409);
      const blockedJson = await blockedRetry.json();
      assert.equal(blockedJson.error.code, 'IDEMPOTENCY_RECEIPT_UNCERTAIN');
      assert.equal(blockedJson.error.details.prior_status, 201);
      assert.equal(blockedJson.error.details.reconciliation_required, true);
      assert.equal(blockedJson.error.remediation.action, 'reconcile_before_retrying');

      // pruneExpired() MUST also preserve receipt_uncertain rows even if expires_at passed.
      await withOrgWriteQuery(
        appPool,
        ORG_A,
        `UPDATE public.crm_rest_idempotency_keys
         SET expires_at = now() - interval '5 minutes'
         WHERE idempotency_key = 'k_complete_error'`,
      );
      const idemRepoForPrune = new CrmRestIdempotencyRepository(appPool);
      await idemRepoForPrune.pruneExpired(ORG_A);
      const retryAfterExpiry = await app2.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_complete_error' }),
          body: totalFailPayload,
        }),
      );
      assert.equal(retryAfterExpiry.status, 409);
      assert.equal((await retryAfterExpiry.json()).error.code, 'IDEMPOTENCY_RECEIPT_UNCERTAIN');

      const persistedCompany = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm = $1`,
        [totalFailDomain],
      );
      assert.equal(persistedCompany.rows[0].c, 1, 'committed mutation must NOT execute twice after complete() failure even past stale interval');

      // 4c. If BOTH complete() AND markReceiptUncertain() throw (total DB outage after commit),
      //     response stays 201 and claim stays unreleased as 'in_progress' so immediate retry gets 409.
      const outageDomain = `complete-outage-${suffix}.example`;
      const outagePayload = JSON.stringify({
        name: 'Committed Despite Total DB Outage Co',
        domain: outageDomain,
      });
      const origMarkUncertain = CrmRestIdempotencyRepository.prototype.markReceiptUncertain;
      CrmRestIdempotencyRepository.prototype.complete = async () => {
        throw new Error('simulated total db outage on complete');
      };
      CrmRestIdempotencyRepository.prototype.markReceiptUncertain = async () => {
        throw new Error('simulated total db outage on markReceiptUncertain');
      };
      try {
        const resOutage = await app1.fetch(
          new Request('http://local/v1/objects/company/records', {
            method: 'POST',
            headers: authHeaders(ORG_A, { 'idempotency-key': 'k_complete_outage' }),
            body: outagePayload,
          }),
        );
        assert.equal(resOutage.status, 201);
        assert.equal(resOutage.headers.get('x-idempotency-key'), null);
      } finally {
        CrmRestIdempotencyRepository.prototype.complete = origComplete;
        CrmRestIdempotencyRepository.prototype.markReceiptUncertain = origMarkUncertain;
      }

      const retainedOutage = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT state FROM public.crm_rest_idempotency_keys WHERE idempotency_key = 'k_complete_outage'`,
      );
      assert.deepEqual(retainedOutage.rows, [{ state: 'in_progress' }]);

      const blockedOutageRetry = await app2.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_complete_outage' }),
          body: outagePayload,
        }),
      );
      assert.equal(blockedOutageRetry.status, 409);
      assert.equal(blockedOutageRetry.headers.get('retry-after'), '1');
      assert.equal((await blockedOutageRetry.json()).error.code, 'IDEMPOTENCY_REQUEST_IN_PROGRESS');

      const outageCount = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm = $1`,
        [outageDomain],
      );
      assert.equal(outageCount.rows[0].c, 1);

      // 5. Verify in-memory fallback cache also prevents double execution on oversized (> 512 KiB) 2xx responses.
      const fallbackRepo = {
        pool: { connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }) },
        getOrgQuotas: async () => ({ api_rpm_limit: 1000 }),
      };
      const memApp = createCrmApp({
        repo: fallbackRepo,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway.example',
        replyToDomain: 'inbound.archway.example',
        replySigningSecret: 'idem_live_reply_signing_secret_32_bytes_min_0123',
        auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
      }).app;
      let memOversizedCalls = 0;
      memApp.post('/v1/_test/mem-oversized', () => {
        memOversizedCalls += 1;
        return new Response('z'.repeat(600_000), {
          status: 201,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
        });
      });
      const mem1 = await memApp.fetch(
        new Request('http://local/v1/_test/mem-oversized', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_mem_oversized' }),
          body: '{}',
        }),
      );
      assert.equal(mem1.status, 201);
      assert.equal((await mem1.text()).length, 600_000);
      const mem2 = await memApp.fetch(
        new Request('http://local/v1/_test/mem-oversized', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_mem_oversized' }),
          body: '{}',
        }),
      );
      assert.equal(mem2.status, 201);
      assert.equal(mem2.headers.get('x-idempotent-replayed'), 'true');
      assert.equal(mem2.headers.get('x-idempotency-body-omitted'), 'true');
      assert.equal((await mem2.json()).idempotency_body_omitted, true);
      assert.equal(memOversizedCalls, 1);
    });

    it('extends active in_progress leases via touchLease() and live middleware heartbeats past stale threshold', async () => {
      const idemRepo = new CrmRestIdempotencyRepository(appPool);
      const path = '/v1/import/migrate';
      const bodyStr = JSON.stringify({ source: 'hubspot', dry_run: false });
      const actorScope = buildRestIdempotencyActorScope('standalone_operator', 'POST', path);
      const digest = computeRestIdempotencyDigest('POST', path, bodyStr);

      // 1. Deterministic clock verification of touchLease() ownership & stale-claim prevention.
      const t0 = Date.now();
      const claim1 = await idemRepo.claim(ORG_A, {
        actorScope,
        idempotencyKey: 'k_lease_heartbeat_repo',
        requestDigestSha256: digest,
        staleInProgressMs: 2_000,
        nowMs: t0,
      });
      assert.equal(claim1.kind, 'claimed');

      const refreshedToken = await idemRepo.touchLease(ORG_A, {
        actorScope,
        idempotencyKey: 'k_lease_heartbeat_repo',
        requestDigestSha256: digest,
        claimToken: claim1.claimToken,
        nowMs: t0 + 1_500,
      });
      assert.ok(refreshedToken && refreshedToken !== claim1.claimToken);

      // At t0 + 2_500 (past original 2s stale threshold from t0), lease MUST still block reclaim!
      const contender = await idemRepo.claim(ORG_A, {
        actorScope,
        idempotencyKey: 'k_lease_heartbeat_repo',
        requestDigestSha256: digest,
        staleInProgressMs: 2_000,
        nowMs: t0 + 2_500,
      });
      assert.equal(contender.kind, 'in_progress');

      // Stale pre-heartbeat token cannot touch, release, or complete.
      assert.equal(
        await idemRepo.touchLease(ORG_A, {
          actorScope,
          idempotencyKey: 'k_lease_heartbeat_repo',
          requestDigestSha256: digest,
          claimToken: claim1.claimToken,
          nowMs: t0 + 2_600,
        }),
        null,
      );
      assert.equal(
        await idemRepo.complete(ORG_A, {
          actorScope,
          idempotencyKey: 'k_lease_heartbeat_repo',
          requestDigestSha256: digest,
          claimToken: claim1.claimToken,
          statusCode: 201,
          contentType: 'application/json',
          responseBody: '{"ok":true}',
          nowMs: t0 + 2_600,
        }),
        false,
      );

      // Current refreshed token completes cleanly.
      assert.equal(
        await idemRepo.complete(ORG_A, {
          actorScope,
          idempotencyKey: 'k_lease_heartbeat_repo',
          requestDigestSha256: digest,
          claimToken: refreshedToken,
          statusCode: 201,
          contentType: 'application/json',
          responseBody: '{"ok":true,"heartbeated":true}',
          nowMs: t0 + 2_600,
        }),
        true,
      );

      // 2. End-to-end live middleware heartbeat test with 1,000ms stale threshold and 200ms heartbeat interval.
      const prevStale = process.env.CRM_IDEMPOTENCY_STALE_IN_PROGRESS_MS;
      const prevHb = process.env.CRM_IDEMPOTENCY_HEARTBEAT_MS;
      process.env.CRM_IDEMPOTENCY_STALE_IN_PROGRESS_MS = '1000';
      process.env.CRM_IDEMPOTENCY_HEARTBEAT_MS = '200';
      let slowApp1;
      let slowApp2;
      try {
        slowApp1 = makeApiInstance(ORG_A);
        slowApp2 = makeApiInstance(ORG_A);
      } finally {
        if (prevStale === undefined) delete process.env.CRM_IDEMPOTENCY_STALE_IN_PROGRESS_MS;
        else process.env.CRM_IDEMPOTENCY_STALE_IN_PROGRESS_MS = prevStale;
        if (prevHb === undefined) delete process.env.CRM_IDEMPOTENCY_HEARTBEAT_MS;
        else process.env.CRM_IDEMPOTENCY_HEARTBEAT_MS = prevHb;
      }

      let slowExecutions = 0;
      const mountSlow = (targetApp) => {
        targetApp.post('/v1/_test/slow-import', async (c) => {
          slowExecutions += 1;
          await new Promise((resolve) => setTimeout(resolve, 1_350));
          return c.json({ ok: true, execution: slowExecutions }, 201);
        });
      };
      mountSlow(slowApp1);
      mountSlow(slowApp2);

      const firstPromise = slowApp1.fetch(
        new Request('http://local/v1/_test/slow-import', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_slow_heartbeat_live' }),
          body: '{"batch":1}',
        }),
      );

      // Wait 1,150ms (past the 1,000ms stale threshold) and send a contending retry on instance 2.
      await new Promise((resolve) => setTimeout(resolve, 1_150));
      const midRetry = await slowApp2.fetch(
        new Request('http://local/v1/_test/slow-import', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_slow_heartbeat_live' }),
          body: '{"batch":1}',
        }),
      );
      assert.equal(midRetry.status, 409, 'Active heartbeat must keep long-running claim protected past stale threshold');
      assert.equal((await midRetry.json()).error.code, 'IDEMPOTENCY_REQUEST_IN_PROGRESS');

      const firstRes = await firstPromise;
      assert.equal(firstRes.status, 201);
      assert.equal(firstRes.headers.get('x-idempotency-key'), 'k_slow_heartbeat_live');
      assert.deepEqual(await firstRes.json(), { ok: true, execution: 1 });

      const replayRes = await slowApp2.fetch(
        new Request('http://local/v1/_test/slow-import', {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'idempotency-key': 'k_slow_heartbeat_live' }),
          body: '{"batch":1}',
        }),
      );
      assert.equal(replayRes.status, 201);
      assert.equal(replayRes.headers.get('x-idempotent-replayed'), 'true');
      assert.deepEqual(await replayRes.json(), { ok: true, execution: 1 });
      assert.equal(slowExecutions, 1);
    });

    it('prioritizes CRM_SLACK_SIGNING_SECRET and explicit signing_secret_ref on Slack callbacks and fails closed in production', async () => {
      const app = makeApiInstance(ORG_A);

      // Enable Slack integration for ORG_A with no org-level signing_secret_ref first.
      const putRes = await app.fetch(
        new Request('http://local/v1/integrations/slack', {
          method: 'PUT',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            workspace_name: 'Standalone Slack Workspace',
            team_id: 'T_STANDALONE_SLACK',
            default_channel_id: 'C_GENERAL',
            enabled: true,
          }),
        }),
      );
      assert.equal(putRes.status, 200);

      const signSlack = (secret, actionId, tsOverride) => {
        const payload = JSON.stringify({
          type: 'block_actions',
          team: { id: 'T_STANDALONE_SLACK' },
          channel: { id: 'C_GENERAL' },
          user: { id: 'U_FOUNDER', username: 'founder' },
          actions: [{ action_id: actionId, value: 'noop' }],
        });
        const rawForm = `payload=${encodeURIComponent(payload)}`;
        const ts = tsOverride ?? String(Math.floor(Date.now() / 1000));
        const sig = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${rawForm}`).digest('hex')}`;
        return { rawForm, ts, sig };
      };

      const prevNodeEnv = process.env.NODE_ENV;
      const prevSlackSecret = process.env.CRM_SLACK_SIGNING_SECRET;
      const prevCustomSecret = process.env.CRM_SLACK_CUSTOM_ORG_SECRET;

      try {
        // 1. In production with no signing_secret_ref and no CRM_SLACK_SIGNING_SECRET, fail closed 503.
        process.env.NODE_ENV = 'production';
        delete process.env.CRM_SLACK_SIGNING_SECRET;
        const synthetic = signSlack(
          deriveOrgSlackSigningSecret('idem_live_reply_signing_secret_32_bytes_min_0123', ORG_A),
          'crm_noop_prod_unconfigured',
        );
        const prodUnconfigured = await app.fetch(
          new Request(`http://local/v1/public/slack/interactions/${ORG_A}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              'x-slack-request-timestamp': synthetic.ts,
              'x-slack-signature': synthetic.sig,
            },
            body: synthetic.rawForm,
          }),
        );
        assert.equal(prodUnconfigured.status, 503);
        assert.equal((await prodUnconfigured.json()).error.code, 'SLACK_SIGNING_SECRET_NOT_CONFIGURED');

        // 2. With CRM_SLACK_SIGNING_SECRET set in production, real Slack signature verifies directly (NOT derived HMAC).
        process.env.CRM_SLACK_SIGNING_SECRET = 'real_slack_app_signing_secret_v1';
        const derivedAttempt = signSlack(
          deriveOrgSlackSigningSecret('real_slack_app_signing_secret_v1', ORG_A),
          'crm_noop_derived_rejected',
        );
        const derivedRes = await app.fetch(
          new Request(`http://local/v1/public/slack/interactions/${ORG_A}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              'x-slack-request-timestamp': derivedAttempt.ts,
              'x-slack-signature': derivedAttempt.sig,
            },
            body: derivedAttempt.rawForm,
          }),
        );
        assert.equal(derivedRes.status, 401);

        const realSlackAttempt = signSlack('real_slack_app_signing_secret_v1', 'crm_noop_real_env');
        const realSlackRes = await app.fetch(
          new Request(`http://local/v1/public/slack/interactions/${ORG_A}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              'x-slack-request-timestamp': realSlackAttempt.ts,
              'x-slack-signature': realSlackAttempt.sig,
            },
            body: realSlackAttempt.rawForm,
          }),
        );
        assert.equal(realSlackRes.status, 200);

        // 3. Explicit org signing_secret_ref takes priority over CRM_SLACK_SIGNING_SECRET.
        process.env.CRM_SLACK_CUSTOM_ORG_SECRET = 'org_specific_slack_secret_v2';
        const putRefRes = await app.fetch(
          new Request('http://local/v1/integrations/slack', {
            method: 'PUT',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({
              workspace_name: 'Standalone Slack Workspace',
              team_id: 'T_STANDALONE_SLACK',
              default_channel_id: 'C_GENERAL',
              signing_secret_ref: 'env:CRM_SLACK_CUSTOM_ORG_SECRET',
              enabled: true,
            }),
          }),
        );
        assert.equal(putRefRes.status, 200);

        const globalAttempt = signSlack('real_slack_app_signing_secret_v1', 'crm_noop_global_overridden');
        const globalOverriddenRes = await app.fetch(
          new Request(`http://local/v1/public/slack/interactions/${ORG_A}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              'x-slack-request-timestamp': globalAttempt.ts,
              'x-slack-signature': globalAttempt.sig,
            },
            body: globalAttempt.rawForm,
          }),
        );
        assert.equal(globalOverriddenRes.status, 401);

        const customAttempt = signSlack('org_specific_slack_secret_v2', 'crm_noop_custom_ref');
        const customRes = await app.fetch(
          new Request(`http://local/v1/public/slack/interactions/${ORG_A}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              'x-slack-request-timestamp': customAttempt.ts,
              'x-slack-signature': customAttempt.sig,
            },
            body: customAttempt.rawForm,
          }),
        );
        assert.equal(customRes.status, 200);

        // 4. Missing signature headers and stale (> 5 min) timestamps are rejected fail-closed with 401.
        const missingSigRes = await app.fetch(
          new Request(`http://local/v1/public/slack/interactions/${ORG_A}`, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: customAttempt.rawForm,
          }),
        );
        assert.equal(missingSigRes.status, 401);
        assert.equal((await missingSigRes.json()).error.code, 'INVALID_SLACK_SIGNATURE');

        const staleTs = String(Math.floor(Date.now() / 1000) - 600);
        const staleAttempt = signSlack('org_specific_slack_secret_v2', 'crm_noop_stale_ts', staleTs);
        const staleRes = await app.fetch(
          new Request(`http://local/v1/public/slack/interactions/${ORG_A}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              'x-slack-request-timestamp': staleAttempt.ts,
              'x-slack-signature': staleAttempt.sig,
            },
            body: staleAttempt.rawForm,
          }),
        );
        assert.equal(staleRes.status, 401);
        assert.equal((await staleRes.json()).error.code, 'INVALID_SLACK_SIGNATURE');

        // 5. Unresolvable explicit org signing_secret_ref fails closed with 401 SLACK_SECRET_UNRESOLVED.
        delete process.env.CRM_SLACK_CUSTOM_ORG_SECRET;
        const unresolvedAttempt = signSlack('org_specific_slack_secret_v2', 'crm_noop_unresolved_ref');
        const unresolvedRes = await app.fetch(
          new Request(`http://local/v1/public/slack/interactions/${ORG_A}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              'x-slack-request-timestamp': unresolvedAttempt.ts,
              'x-slack-signature': unresolvedAttempt.sig,
            },
            body: unresolvedAttempt.rawForm,
          }),
        );
        assert.equal(unresolvedRes.status, 401);
        assert.equal((await unresolvedRes.json()).error.code, 'SLACK_SECRET_UNRESOLVED');
      } finally {
        if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = prevNodeEnv;
        if (prevSlackSecret === undefined) delete process.env.CRM_SLACK_SIGNING_SECRET;
        else process.env.CRM_SLACK_SIGNING_SECRET = prevSlackSecret;
        if (prevCustomSecret === undefined) delete process.env.CRM_SLACK_CUSTOM_ORG_SECRET;
        else process.env.CRM_SLACK_CUSTOM_ORG_SECRET = prevCustomSecret;
      }
    });

    it('accepts OpenAPI spec-derived payloads end-to-end across repaired live PG18 endpoints and returns documented status codes', async () => {
      const app = makeApiInstance(ORG_A);
      const spec = buildCrmOpenApiSpec('http://127.0.0.1:4201');
      const schemas = spec.components.schemas;

      // Helper to verify every top-level key we send is declared in the OpenAPI request schema.
      const assertConformsKeys = (schemaName, payload) => {
        const schema = schemas[schemaName];
        assert.ok(schema?.properties, `missing schema ${schemaName}`);
        for (const key of Object.keys(payload)) {
          assert.ok(Object.hasOwn(schema.properties, key), `payload key '${key}' not declared in ${schemaName}`);
        }
        for (const reqKey of schema.required ?? []) {
          assert.ok(Object.hasOwn(payload, reqKey), `required key '${reqKey}' missing from payload for ${schemaName}`);
        }
      };

      // Seed a deal + quote for deal-room, signers, and autopilot endpoints.
      const dealRes = await app.fetch(
        new Request('http://local/v1/objects/deal/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'OpenAPI Contract Verification Deal',
            amount_cents: 500_000,
            currency: 'USD',
          }),
        }),
      );
      assert.equal(dealRes.status, 201);
      const dealId = (await dealRes.json()).record.id;

      const quoteRes = await app.fetch(
        new Request(`http://local/v1/deals/${dealId}/quotes`, {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Contract Test Quote',
            currency: 'USD',
            line_items: [{ name: 'Platform Seat', quantity: 5, unit_price_cents: 100_000 }],
          }),
        }),
      );
      assert.equal(quoteRes.status, 201);
      const quoteId = (await quoteRes.json()).quote.id;

      // 1. POST /v1/objects/{slug}/export.csv (RecordExportCsvRequest)
      const exportPayload = { search: 'acme', columns: ['name', 'domain'], max_rows: 100, bom: false };
      assertConformsKeys('RecordExportCsvRequest', exportPayload);
      const exportRes = await app.fetch(
        new Request('http://local/v1/objects/company/export.csv', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify(exportPayload),
        }),
      );
      assert.equal(exportRes.status, 200);
      assert.match(exportRes.headers.get('content-type') ?? '', /text\/csv/);

      // 2. POST /v1/validation-rules (ValidationRuleUpsertRequest — object conditions/requirements)
      const rulePayload = {
        slug: 'require_close_plan',
        name: 'Require Close Plan',
        object_slug: 'deal',
        conditions: { stage_slug: 'proposal' },
        requirements: { required_fields: ['close_date'] },
      };
      assertConformsKeys('ValidationRuleUpsertRequest', rulePayload);
      const ruleRes = await app.fetch(
        new Request('http://local/v1/validation-rules', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify(rulePayload),
        }),
      );
      assert.equal(ruleRes.status, 201);
      assert.ok(spec.paths['/v1/validation-rules'].post.responses[String(ruleRes.status)]);

      // 3. POST /v1/formula-fields (FormulaFieldUpsertRequest — output_type: 'currency')
      const formulaPayload = {
        slug: 'weighted_value',
        object_slug: 'deal',
        label: 'Weighted Value',
        expression: 'amount_cents * 0.5',
        output_type: 'currency',
      };
      assertConformsKeys('FormulaFieldUpsertRequest', formulaPayload);
      const formulaRes = await app.fetch(
        new Request('http://local/v1/formula-fields', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify(formulaPayload),
        }),
      );
      assert.equal(formulaRes.status, 201);
      assert.equal((await formulaRes.json()).field.output_type, 'currency');

      // 4. POST /v1/connectors/mcp (McpConnectorUpsertRequest)
      const connectorPayload = {
        slug: 'docs_mcp_contract',
        name: 'Docs MCP Contract',
        endpoint_url: 'https://mcp.example.com/v1',
        transport: 'streamable_http',
        auth_mode: 'none',
        allow_in_playbooks: false,
        allow_writes: false,
        status: 'active',
      };
      assertConformsKeys('McpConnectorUpsertRequest', connectorPayload);
      const connectorRes = await app.fetch(
        new Request('http://local/v1/connectors/mcp', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify(connectorPayload),
        }),
      );
      assert.equal(connectorRes.status, 201);

      // 5. PUT /v1/governance/policies (GovernancePoliciesPutRequest — array policies)
      const policyPayload = {
        policies: [{ channel: 'agents', domain: 'data_model', level: 'owners_and_admins' }],
      };
      assertConformsKeys('GovernancePoliciesPutRequest', policyPayload);
      const policyRes = await app.fetch(
        new Request('http://local/v1/governance/policies', {
          method: 'PUT',
          headers: authHeaders(ORG_A),
          body: JSON.stringify(policyPayload),
        }),
      );
      assert.equal(policyRes.status, 200);
      assert.ok(Array.isArray((await policyRes.json()).policies));

      // 6. PUT /v1/agent/settings (AgentSettingsPutRequest)
      const settingsPayload = { record_writes: 'auto_run', external_http: 'ask_every_time' };
      assertConformsKeys('AgentSettingsPutRequest', settingsPayload);
      const settingsRes = await app.fetch(
        new Request('http://local/v1/agent/settings', {
          method: 'PUT',
          headers: authHeaders(ORG_A),
          body: JSON.stringify(settingsPayload),
        }),
      );
      assert.equal(settingsRes.status, 200);

      // 7. POST /v1/sequence-templates (SequenceTemplateUpsertRequest) + POST /v1/cadences/preview-batch (CadenceBatchRequest -> string template_revision)
      const seqPayload = {
        slug: 'openapi_contract_seq',
        name: 'OpenAPI Contract Sequence',
        status: 'active',
        stop_on_reply: true,
        stop_on_deal_close: true,
        steps: [{ delay_days: 0, subject: 'Quick hello', body_template: 'Checking in on your timeline.' }],
      };
      assertConformsKeys('SequenceTemplateUpsertRequest', seqPayload);
      const seqRes = await app.fetch(
        new Request('http://local/v1/sequence-templates', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify(seqPayload),
        }),
      );
      assert.equal(seqRes.status, 201);
      const seqBody = await seqRes.json();
      assert.equal(seqBody.template.status, 'active');
      assert.equal(seqBody.template.stop_on_reply, true);
      assert.equal(seqBody.template.stop_on_deal_close, true);

      const personRes = await app.fetch(
        new Request('http://local/v1/objects/person/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            first_name: 'Taylor',
            last_name: 'Contract',
            primary_email: 'taylor.contract@buyer.example',
          }),
        }),
      );
      assert.equal(personRes.status, 201);
      const personId = (await personRes.json()).record.id;

      const previewPayload = {
        sequence_slug: 'openapi_contract_seq',
        person_ids: [personId],
        max_batch_size: 10,
      };
      assertConformsKeys('CadenceBatchRequest', previewPayload);
      const previewRes = await app.fetch(
        new Request('http://local/v1/cadences/preview-batch', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify(previewPayload),
        }),
      );
      assert.equal(previewRes.status, 200);
      const previewBody = await previewRes.json();
      assert.equal(typeof previewBody.template_revision, 'string');
      assert.ok(previewBody.template_revision.length >= 16);

      // 8. POST /v1/deals/{id}/milestones & PUT /v1/quotes/{id}/signers
      const milestonePayload = {
        title: 'Security Questionnaire',
        owner_side: 'buyer',
        owner_name: 'Pat Security',
        status: 'pending',
        position: 0,
      };
      assertConformsKeys('DealMilestoneUpsertRequest', milestonePayload);
      const msRes = await app.fetch(
        new Request(`http://local/v1/deals/${dealId}/milestones`, {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify(milestonePayload),
        }),
      );
      assert.equal(msRes.status, 201);

      const signersPayload = {
        signers: [
          {
            signer_role: 'legal',
            signer_name: 'Alex Counsel',
            signer_email: 'alex.counsel@buyer.example',
            signing_order: 1,
          },
        ],
      };
      assertConformsKeys('QuoteSignersPutRequest', signersPayload);
      const signersRes = await app.fetch(
        new Request(`http://local/v1/quotes/${quoteId}/signers`, {
          method: 'PUT',
          headers: authHeaders(ORG_A),
          body: JSON.stringify(signersPayload),
        }),
      );
      assert.equal(signersRes.status, 200);
      assert.equal((await signersRes.json()).signers[0].signer_role, 'legal');

      // 9. POST /v1/autopilot/pricing-objection & /v1/autopilot/stale-deal-rescue (status 201)
      const pricingPayload = {
        deal_id: dealId,
        buyer_email: 'cfo@buyer.example',
        requested_discount_bps: 750,
        objection_summary: 'Requesting 7.5% multi-year discount',
      };
      assertConformsKeys('PricingObjectionAutopilotRequest', pricingPayload);
      const pricingRes = await app.fetch(
        new Request('http://local/v1/autopilot/pricing-objection', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify(pricingPayload),
        }),
      );
      assert.equal(pricingRes.status, 201);
      assert.ok(spec.paths['/v1/autopilot/pricing-objection'].post.responses['201']);

      const rescuePayload = { deal_id: dealId, days_since_activity: 21 };
      assertConformsKeys('StaleDealRescueAutopilotRequest', rescuePayload);
      const rescueRes = await app.fetch(
        new Request('http://local/v1/autopilot/stale-deal-rescue', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify(rescuePayload),
        }),
      );
      assert.equal(rescueRes.status, 201);
      assert.ok(spec.paths['/v1/autopilot/stale-deal-rescue'].post.responses['201']);

      // 10. POST /v1/email-tracking/events ('unsubscribe') & POST /v1/agent/memory ('follow_up')
      const trackPayload = { message_ref: 'msg_contract_1', event_type: 'unsubscribe' };
      assertConformsKeys('EmailTrackingEventCreateRequest', trackPayload);
      const trackRes = await app.fetch(
        new Request('http://local/v1/email-tracking/events', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify(trackPayload),
        }),
      );
      assert.equal(trackRes.status, 201);

      const memPayload = { content: 'Always confirm renewal dates with procurement', kind: 'follow_up' };
      assertConformsKeys('UserMemoryCreateRequest', memPayload);
      const memRes = await app.fetch(
        new Request('http://local/v1/agent/memory', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify(memPayload),
        }),
      );
      assert.equal(memRes.status, 201);
    });

    it('persists pre-send pending mailbox event before provider dispatch and records uncertain delivery state on post-send persistence failure', async () => {
      let providerCalls = 0;
      let sawPendingEventDuringSend = false;
      let sawPendingAuditDuringSend = false;
      const sendIdemKey = `mb_send_uncertain_${randomBytes(4).toString('hex')}`;

      const mbRepo = new CrmRepository(appPool);
      const mbRes = await createCrmApp({
        repo: mbRepo,
        events,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway.example',
        replyToDomain: 'inbound.archway.example',
        replySigningSecret: 'idem_live_reply_signing_secret_32_bytes_min_0123',
        auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
      }).app.fetch(
        new Request('http://local/v1/mailboxes', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            email_address: `rep-uncertain-${randomBytes(3).toString('hex')}@archway.example`,
            provider: 'gmail',
            connect_binding_ref: 'connect:google/rep-uncertain',
            privacy_tier: 'full_content',
            daily_send_cap: 50,
          }),
        }),
      );
      assert.equal(mbRes.status, 201);
      const mailboxId = (await mbRes.json()).mailbox.id;

      const { app: sendApp } = createCrmApp({
        repo: mbRepo,
        events,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway.example',
        replyToDomain: 'inbound.archway.example',
        replySigningSecret: 'idem_live_reply_signing_secret_32_bytes_min_0123',
        oauthFetch: async (url) => {
          if (String(url).includes('/users/me/messages/send')) {
            providerCalls += 1;
            const pendingRow = await withOrgReadQuery(
              appPool,
              ORG_A,
              `SELECT external_message_id
               FROM public.crm_mailbox_sync_events
               WHERE mailbox_id = $1 AND external_message_id = $2`,
              [mailboxId, `pending:${sendIdemKey}`],
            );
            sawPendingEventDuringSend = pendingRow.rows.length === 1;
            const pendingAudit = await withOrgReadQuery(
              appPool,
              ORG_A,
              `SELECT action
               FROM public.crm_audit_events
               WHERE object_slug = 'mailbox' AND record_id = $1::uuid AND action = 'mailbox.send.pending'
                 AND field_changes_json->>'idempotency_key' = $2`,
              [mailboxId, sendIdemKey],
            );
            sawPendingAuditDuringSend = pendingAudit.rows.length === 1;
            return new Response(
              JSON.stringify({ id: 'gm_accepted_then_db_fail_1', threadId: 'thr_fail_1' }),
              { status: 200 },
            );
          }
          return new Response('unexpected', { status: 500 });
        },
        auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
      });

      const origFinalize = CrmPhase2Repository.prototype.finalizeOutboundMailboxSend;
      CrmPhase2Repository.prototype.finalizeOutboundMailboxSend = async () => {
        throw new Error('simulated pg failure after provider accepted outbound mail');
      };
      try {
        const res = await sendApp.fetch(
          new Request(`http://local/v1/mailboxes/${mailboxId}/send`, {
            method: 'POST',
            headers: authHeaders(ORG_A, { 'x-connect-access-token': 'tok_live_gmail_pre_send' }),
            body: JSON.stringify({
              to_email: 'buyer-uncertain@northstar.example',
              subject: 'Order form',
              text: 'Please review the attached order form.',
              idempotency_key: sendIdemKey,
            }),
          }),
        );
        assert.equal(res.status, 502);
        const body = await res.json();
        assert.equal(body.ok, false);
        assert.equal(body.error.code, 'MAILBOX_DELIVERY_PERSISTENCE_UNCERTAIN');
        assert.equal(body.error.details.external_message_id, 'gm_accepted_then_db_fail_1');
        assert.equal(body.error.details.reconciliation_required, true);
      } finally {
        CrmPhase2Repository.prototype.finalizeOutboundMailboxSend = origFinalize;
      }

      assert.equal(providerCalls, 1);
      assert.equal(sawPendingEventDuringSend, true, 'pending sync event MUST be committed BEFORE provider dispatch');
      assert.equal(sawPendingAuditDuringSend, true, 'mailbox.send.pending audit event MUST be committed BEFORE provider dispatch');

      const uncertainSyncRows = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT external_message_id
         FROM public.crm_mailbox_sync_events
         WHERE mailbox_id = $1`,
        [mailboxId],
      );
      assert.deepEqual(
        uncertainSyncRows.rows.map((r) => r.external_message_id),
        [`uncertain:${sendIdemKey}`],
      );

      const uncertainAudit = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT field_changes_json
         FROM public.crm_audit_events
         WHERE object_slug = 'mailbox' AND record_id = $1::uuid AND action = 'mailbox.send.delivery_uncertain'
           AND field_changes_json->>'idempotency_key' = $2`,
        [mailboxId, sendIdemKey],
      );
      assert.equal(uncertainAudit.rows.length, 1);
      assert.equal(uncertainAudit.rows[0].field_changes_json.external_message_id, 'gm_accepted_then_db_fail_1');
      assert.equal(uncertainAudit.rows[0].field_changes_json.reconciliation_required, true);

      // Retrying with the same idempotency_key MUST fail closed with 409 MAILBOX_SEND_DELIVERY_UNCERTAIN
      // and invoke ZERO additional external provider sends.
      const retryRes = await sendApp.fetch(
        new Request(`http://local/v1/mailboxes/${mailboxId}/send`, {
          method: 'POST',
          headers: authHeaders(ORG_A, { 'x-connect-access-token': 'tok_live_gmail_pre_send' }),
          body: JSON.stringify({
            to_email: 'buyer-uncertain@northstar.example',
            subject: 'Order form',
            text: 'Please review the attached order form.',
            idempotency_key: sendIdemKey,
          }),
        }),
      );
      assert.equal(retryRes.status, 409);
      const retryBody = await retryRes.json();
      assert.equal(retryBody.error.code, 'MAILBOX_SEND_DELIVERY_UNCERTAIN');
      assert.equal(providerCalls, 1, 'uncertain outbound send MUST NOT be double-sent on retry');
    });

    it('R4 S5.4: validates live PG18 runtime JSON responses from core founder routes against their published OpenAPI 3.1 $ref schemas', async () => {
      const spec = buildCrmOpenApiSpec('http://127.0.0.1:4201');
      const { app } = createCrmApp({
        repo: new CrmRepository(appPool),
        events,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway.example',
        replyToDomain: 'inbound.archway.example',
        replySigningSecret: 'idem_live_reply_signing_secret_32_bytes_min_0123',
        auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
      });

      // 1. POST /v1/import/migrate (dry_run: true -> 200 AND dry_run: false -> 201)
      const migPayload = {
        source: 'folk',
        people_csv: 'Email,First Name,Groups,Unsubscribed\nschema_a@openapi.example,Alice,VIP!,No\nschema_b@openapi.example,Bob,VIP+,Yes',
        deals_csv: 'Record ID,Deal Name,Deal Stage,Amount,Currency\nd_oa_1,OpenAPI Deal,Proposal,15000,USD\nd_oa_bad,Invalid Ccy Deal,Proposal,5000,XYZ123',
      };
      const migDryRes = await app.fetch(
        new Request('http://local/v1/import/migrate', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ ...migPayload, dry_run: true }),
        }),
      );
      assert.equal(migDryRes.status, 200);
      const migDryBody = await migDryRes.json();
      assertMatchesOpenApiResponse(spec, 'POST', '/v1/import/migrate', 200, migDryBody);
      assert.deepEqual(migDryBody.would_create, { companies: 0, people: 2, deals: 1 });
      assert.deepEqual(migDryBody.would_update, { companies: 0, people: 0, deals: 0 });
      assert.equal(migDryBody.lists_planned, 2);
      assert.equal(migDryBody.list_memberships_planned, 2);
      assert.equal(migDryBody.suppressed_contacts, 1);

      const migLiveRes = await app.fetch(
        new Request('http://local/v1/import/migrate', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ ...migPayload, dry_run: false }),
        }),
      );
      assert.equal(migLiveRes.status, 201);
      const migLiveBody = await migLiveRes.json();
      assertMatchesOpenApiResponse(spec, 'POST', '/v1/import/migrate', 201, migLiveBody);
      assert.deepEqual(migLiveBody.created, { companies: 0, people: 2, deals: 1 });
      assert.deepEqual(migLiveBody.updated, { companies: 0, people: 0, deals: 0 });

      // 2. POST /v1/objects/company/records (201)
      const coRes = await app.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            name: 'OpenAPI Contract Corp',
            domain: `openapi-${randomBytes(3).toString('hex')}.example`,
            industry: 'Software',
          }),
        }),
      );
      assert.equal(coRes.status, 201);
      assertMatchesOpenApiResponse(spec, 'POST', '/v1/objects/{slug}/records', 201, await coRes.json());

      // 3. GET /v1/pipelines/board (200)
      const boardRes = await app.fetch(
        new Request('http://local/v1/pipelines/board', {
          method: 'GET',
          headers: authHeaders(ORG_A),
        }),
      );
      assert.equal(boardRes.status, 200);
      assertMatchesOpenApiResponse(spec, 'GET', '/v1/pipelines/board', 200, await boardRes.json());

      // 4. GET /v1/ops/delivery-health (200)
      const healthRes = await app.fetch(
        new Request('http://local/v1/ops/delivery-health', {
          method: 'GET',
          headers: authHeaders(ORG_A),
        }),
      );
      assert.equal(healthRes.status, 200);
      assertMatchesOpenApiResponse(spec, 'GET', '/v1/ops/delivery-health', 200, await healthRes.json());

      // 5. GET /v1/warrants/pending (200)
      const warrantsRes = await app.fetch(
        new Request('http://local/v1/warrants/pending', {
          method: 'GET',
          headers: authHeaders(ORG_A),
        }),
      );
      assert.equal(warrantsRes.status, 200);
      assertMatchesOpenApiResponse(spec, 'GET', '/v1/warrants/pending', 200, await warrantsRes.json());

      // 6. POST /v1/gtm/capture (201) with withdrawn consent_state
      const gtmRes = await app.fetch(
        new Request('http://local/v1/gtm/capture', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            origin_bucket: 'linkedin_post_engager',
            event_type: 'csv_batch_capture',
            person: {
              email: `gtm-oa-${randomBytes(3).toString('hex')}@openapi.example`,
              consent_state: 'withdrawn',
            },
            auto_enrich: false,
          }),
        }),
      );
      assert.equal(gtmRes.status, 201);
      const gtmBody = await gtmRes.json();
      assertMatchesOpenApiResponse(spec, 'POST', '/v1/gtm/capture', 201, gtmBody);
      assert.equal(gtmBody.consent_state, 'withdrawn');
      assert.equal(gtmBody.suppressed_contacts, 1);
    });
  },
);
