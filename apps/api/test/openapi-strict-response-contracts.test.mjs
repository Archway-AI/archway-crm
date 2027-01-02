import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { CrmDomainError } from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { buildUnsubscribeToken, deriveOrgSlackSigningSecret } from '@archwayai/crm-workers';
import { createCrmApp } from '../dist/index.js';
import { buildCrmOpenApiSpec } from '../dist/openapi.js';

const TOKEN = 'tok_openapi_strict_contract_secret_32_bytes_min';
const ORG_ID = 'org_openapi_strict_contract';
const SAMPLE_UUID = '00000000-0000-4000-8000-000000000001';
const SAMPLE_UUID_2 = '00000000-0000-4000-8000-000000000002';
const REPLY_SECRET = 'openapi_strict_reply_signing_secret_32b_min';
const PORTAL_SECRET = 'openapi_strict_portal_signing_secret_32b_min';
const RESEND_WEBHOOK_SECRET = 'whsec_b3BlbmFwaV9zdHJpY3RfcmVzZW5kX3NlY3JldF8zMmI=';
const STRIPE_WEBHOOK_SECRET = 'whsec_openapi_strict_stripe_secret_32b_min';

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

function isStrictMultiKeySchema(spec, schema, visited = new Set()) {
  if (!schema || typeof schema !== 'object') return false;
  if (typeof schema.$ref === 'string') {
    if (visited.has(schema.$ref)) return false;
    visited.add(schema.$ref);
    const ok = isStrictMultiKeySchema(spec, resolveRef(spec, schema.$ref), visited);
    visited.delete(schema.$ref);
    return ok;
  }
  if (Array.isArray(schema.required) && schema.required.length >= 2) {
    return true;
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length >= 2) {
    return schema.anyOf.every((branch) => isStrictMultiKeySchema(spec, branch, visited));
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length >= 2) {
    return schema.oneOf.every((branch) => isStrictMultiKeySchema(spec, branch, visited));
  }
  return false;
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

  if (Array.isArray(schema.oneOf)) {
    let matches = 0;
    const errors = [];
    for (const branch of schema.oneOf) {
      try {
        validateAgainstOpenApiSchema(spec, branch, value, pathLabel, depth + 1);
        matches += 1;
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    assert.equal(matches, 1, `${pathLabel} expected exactly 1 oneOf match, got ${matches} (${errors.join('; ')})`);
    return;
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
  const portalTokensBySha = new Map();
  const slackDedupeKeys = new Set();
  const nowIso = new Date().toISOString();

  const client = {
    query: async (sql, params = []) => {
      if (typeof sql !== 'string') return { rows: [], rowCount: 0 };
      if (sql.includes('crm_role_policies')) {
        return { rows: rolePolicies, rowCount: rolePolicies.length };
      }
      if (sql.includes('FROM public.crm_local_warrants')) {
        return {
          rows: [
            {
              id: SAMPLE_UUID,
              org_id: ORG_ID,
              action_id: 'act_contract_1',
              action: 'crm.quote.send',
              target: `quote:${SAMPLE_UUID}`,
              subject: 'agent_1',
              input_digest_sha256: 'c'.repeat(64),
              input_json: {},
              status: 'pending',
              reason: null,
              approved_by: null,
              approved_at: null,
              rejected_by: null,
              rejected_at: null,
              consumed_at: null,
              expires_at: new Date(Date.now() + 3_600_000).toISOString(),
              created_at: nowIso,
              updated_at: nowIso,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('INSERT INTO public.crm_scim_tokens')) {
        return {
          rows: [
            {
              id: SAMPLE_UUID,
              label: params[1] ?? 'Contract SCIM',
              token_prefix: params[2] ?? 'crm_scim_test',
              scopes_json: ['users:read', 'users:write'],
              active: true,
              last_used_at: null,
              created_by: params[5] ?? 'admin_1',
              created_at: nowIso,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('INSERT INTO public.crm_pipeline_snapshots')) {
        return { rows: [{ cnt: '2' }], rowCount: 1 };
      }
      if (sql.includes('UPDATE public.crm_report_widgets')) {
        return { rows: [], rowCount: 2 };
      }
      if (sql.includes('INSERT INTO public.crm_portal_tokens')) {
        const rec = {
          id: SAMPLE_UUID,
          org_id: params[0] ?? ORG_ID,
          kind: params[1] ?? 'lead_form',
          slug: params[2] ?? 'contract-portal',
          target_object_slug: params[3] ?? null,
          target_record_id: params[4] ?? null,
          token_sha256: params[5],
          config_json: typeof params[6] === 'string' ? JSON.parse(params[6]) : (params[6] ?? {}),
          expires_at: params[7] ?? nowIso,
          created_by: params[8] ?? 'admin_1',
          revoked_at: null,
          created_at: nowIso,
        };
        if (rec.token_sha256) portalTokensBySha.set(String(rec.token_sha256), rec);
        return { rows: [rec], rowCount: 1 };
      }
      if (sql.includes('public.crm_portal_tokens') && !sql.includes('INSERT INTO')) {
        const sha = params.find((p) => typeof p === 'string' && portalTokensBySha.has(p));
        const found = sha ? portalTokensBySha.get(sha) : null;
        return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
      }
      if (sql.includes('FROM public.crm_slack_connections')) {
        return {
          rows: [
            {
              id: SAMPLE_UUID,
              org_id: ORG_ID,
              enabled: true,
              team_id: 'T_CONTRACT',
              team_name: 'Contract Workspace',
              default_channel_id: 'C_DEALS',
              signing_secret_ref: null,
              bot_token_ref: null,
              webhook_url_ref: null,
              created_at: nowIso,
              updated_at: nowIso,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('INSERT INTO public.crm_slack_deliveries')) {
        const dedupeKey = params.find((p) => typeof p === 'string' && p.startsWith('slack_cb:'));
        if (dedupeKey && sql.includes('DO NOTHING')) {
          if (slackDedupeKeys.has(dedupeKey)) {
            return { rows: [], rowCount: 0 };
          }
          slackDedupeKeys.add(dedupeKey);
        }
        return {
          rows: [
            {
              id: SAMPLE_UUID,
              org_id: ORG_ID,
              event_kind: 'interaction_callback',
              channel_id: 'C_DEALS',
              message_ts: null,
              dedupe_key: dedupeKey ?? null,
              related_object_slug: null,
              related_record_id: null,
              payload_json: {},
              status: 'acked',
              error_message: null,
              created_at: nowIso,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('INSERT INTO public.crm_inbox_thread_states')) {
        return {
          rows: [
            {
              id: SAMPLE_UUID,
              org_id: ORG_ID,
              thread_key: params[1] ?? `deal:${SAMPLE_UUID}`,
              object_slug: params[2] ?? 'deal',
              record_id: params[3] ?? SAMPLE_UUID,
              status: params[4] ?? 'open',
              assignee_actor_id: params[5] ?? null,
              priority: params[6] ?? 'high',
              snoozed_until: null,
              tags_json: [],
              updated_by: 'admin_1',
              created_at: nowIso,
              updated_at: nowIso,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('INSERT INTO public.crm_inbox_thread_notes')) {
        return {
          rows: [
            {
              id: SAMPLE_UUID,
              org_id: ORG_ID,
              thread_key: params[1] ?? `deal:${SAMPLE_UUID}`,
              author_actor_id: params[2] ?? 'admin_1',
              author_name: params[3] ?? 'Admin',
              body_text: params[4] ?? 'Internal note',
              mentions_json: [],
              created_at: nowIso,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('UPDATE public.crm_notifications SET read_at')) {
        return { rows: [], rowCount: 3 };
      }
      if (sql.includes('INSERT INTO public.crm_agent_ask_sessions')) {
        return {
          rows: [
            {
              id: SAMPLE_UUID,
              org_id: ORG_ID,
              actor_id: 'admin_1',
              question: params[2] ?? 'Pipeline summary',
              answer_markdown: 'Pipeline summary ready.',
              citations_json: [],
              proposed_actions_json: [],
              created_at: nowIso,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('INSERT INTO public.crm_workspace_files')) {
        return {
          rows: [
            {
              id: SAMPLE_UUID,
              org_id: ORG_ID,
              path: params[1] ?? 'knowledge/user/proposals/update.md',
              root: 'knowledge',
              scope: 'user',
              title: params[4] ?? 'Proposed update',
              tldr: params[5] ?? 'Summary',
              content_markdown: params[6] ?? '# Update',
              frontmatter_json: {},
              owner_actor_id: 'admin_1',
              created_at: nowIso,
              updated_at: nowIso,
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes("'fx', COALESCE(") && sql.includes('crm_fx_rates')) {
        return {
          rows: [{ payload: { fx: [], people: [], companies: [], deals: [] } }],
          rowCount: 1,
        };
      }
      if (sql.includes("'companies', COALESCE(") && sql.includes('crm_companies')) {
        return {
          rows: [{ payload: { companies: [], deals: [] } }],
          rowCount: 1,
        };
      }
      if (sql.includes("'found',") && sql.includes('crm_record_links')) {
        return {
          rows: [
            {
              payload: {
                found: true,
                deals: [],
                activities: [],
                memories: [],
                attribution_touches: [],
                quotes: [],
                tasks: [],
              },
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    release: () => {},
  };
  const pool = {
    connect: async () => client,
    query: async (sql, params) => client.query(sql, params),
  };

  const repo = new Proxy(
    {
      pool,
      getMetadata: async () => ({ objects: [], pipelines: [], relations: [], lists: [] }),
      getLatestConfig: async () => ({
        revision: 'rev_contract_1',
        content_sha256: 'a'.repeat(64),
        pack: { schema: 'archway.crm.config.v1', resources: { objects: [], relations: [], pipelines: [], lists: [] } },
      }),
      applyConfigPack: async () => ({
        applied: false,
        revision: 'rev_contract_1',
        plan: { plan_hash: 'b'.repeat(64), dry_run: true, changes: [] },
      }),
      getShellSummary: async () => ({
        pendingDecisionsCount: 1,
        customObjects: [],
        notifications: [],
        unreadNotificationsCount: 0,
      }),
      getTodayBriefing: async () => ({
        generatedAt: nowIso,
        summary: {
          openDealsCount: 1,
          openPipelineCents: 250000,
          weightedPipelineCents: 125000,
          rottingDealsCount: 0,
          openTasksCount: 0,
          pendingDecisionsCount: 0,
          currency: 'USD',
          openTotalsByCurrency: {},
        },
        pendingQuotes: [],
        agentProposals: [],
        rottingDeals: [],
        openDeals: [],
        openTasks: [],
        recentActivities: [],
        upcomingBookings: [],
        onboardingCounts: {
          mailboxCount: 0,
          agentCount: 0,
          evalRunCount: 0,
          companyCount: 0,
          personCount: 0,
          dealCount: 0,
          taskCount: 0,
          proposalCount: 0,
        },
        pendingCaptures: [],
        pendingCaptureCount: 0,
        meetingPreps: [],
      }),
      upsertListEntry: async (_ctx, _slug, recordId, _vals, addOnly) =>
        addOnly ? null : { id: SAMPLE_UUID, record_id: recordId },
      routeInboundLead: async (_ctx, input) => ({
        assignedOwnerId: 'admin_1',
        assignedTeamId: null,
        routingReason: 'default_owner',
        company: { id: SAMPLE_UUID, name: input.company_name ?? 'Acme Corp' },
        person: { id: SAMPLE_UUID_2, primary_email_norm: input.email, first_name: input.first_name ?? 'Pat' },
        deal: { id: SAMPLE_UUID, title: 'Inbound Deal' },
        task: { id: SAMPLE_UUID, title: 'Follow up' },
      }),
      syncCdpCohort: async (_ctx, input) => ({
        listSlug: input.list_slug ?? input.cohort_slug,
        upserted: input.members.length,
        removed: 0,
        consentSuppressed: 0,
      }),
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
        { id: SAMPLE_UUID, action: 'record.updated', occurred_at: nowIso, field_changes_json: { stage_slug: { before: 'qualified', after: 'proposal' } } },
      ],
      getRecordContext: async (_ctx, slug, id) => ({
        object: { slug },
        record: { id, object_slug: slug, title: 'Enterprise Deal', owner_id: 'admin_1' },
        links: [],
        related: { company: null, people: [], deals: [], quotes: [] },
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
        availableOwners: ['standalone_operator'],
        pipeline: { slug: 'default', name: 'Default' },
        availablePipelines: [],
        columns: [],
        totals: { dealCount: 0, openDealCount: 0, rottingCount: 0, rawCents: 0, weightedCents: 0, currency: 'USD', totalsByCurrency: {}, openTotalsByCurrency: {} },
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
    replySigningSecret: REPLY_SECRET,
    portalSigningSecret: PORTAL_SECRET,
    resendWebhookSecret: RESEND_WEBHOOK_SECRET,
    stripeWebhookSecret: STRIPE_WEBHOOK_SECRET,
    webhookMasterSecret: REPLY_SECRET,
    auth: { standaloneToken: TOKEN, defaultOrgId: ORG_ID },
  });
  return app;
}

describe('OpenAPI 3.1 strict 100% multi-key response and error contracts', () => {
  const spec = buildCrmOpenApiSpec('http://127.0.0.1:4201');

  it('enforces 100% strict multi-key /v1 JSON 2xx operations, zero OkEnvelope/dead envelopes, and keeps gzipped spec under 65,000 bytes', () => {
    const json = JSON.stringify(spec);
    const gzipBytes = gzipSync(Buffer.from(json, 'utf8')).length;
    assert.ok(gzipBytes < 65_000, `expected gzipped OpenAPI < 65,000 bytes, got ${gzipBytes}`);

    // Verify isStrictMultiKeySchema helper semantics directly (positive, negative, cyclic, multi-branch)
    const testSpec = {
      components: {
        schemas: {
          StrictA: { type: 'object', required: ['ok', 'a'] },
          StrictB: { type: 'object', required: ['ok', 'b'] },
          Loose: { type: 'object', required: ['ok'] },
          Cyclic: { $ref: '#/components/schemas/Cyclic' },
        },
      },
    };
    assert.equal(isStrictMultiKeySchema(testSpec, { $ref: '#/components/schemas/StrictA' }), true);
    assert.equal(isStrictMultiKeySchema(testSpec, { $ref: '#/components/schemas/Loose' }), false);
    assert.equal(
      isStrictMultiKeySchema(testSpec, {
        anyOf: [{ $ref: '#/components/schemas/StrictA' }, { $ref: '#/components/schemas/StrictB' }],
      }),
      true,
    );
    assert.equal(
      isStrictMultiKeySchema(testSpec, {
        oneOf: [{ $ref: '#/components/schemas/StrictA' }, { $ref: '#/components/schemas/StrictB' }],
      }),
      true,
    );
    assert.equal(
      isStrictMultiKeySchema(testSpec, {
        anyOf: [{ $ref: '#/components/schemas/StrictA' }, { $ref: '#/components/schemas/Loose' }],
      }),
      false,
    );
    assert.equal(isStrictMultiKeySchema(testSpec, { $ref: '#/components/schemas/Cyclic' }), false);

    assert.equal(spec.components?.schemas?.OkEnvelope, undefined, 'OkEnvelope must be pruned');
    assert.equal(spec.components?.responses?.Ok, undefined, 'components.responses.Ok must be pruned');

    let opsWithJson2xx = 0;
    let opsWithMultiKeyRequired = 0;
    const okOnlyOps = [];
    const okEnvelopeRefs = [];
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
        let all2xxStrict = true;
        for (const [code, rawResp] of Object.entries(op.responses ?? {})) {
          if (!code.startsWith('2')) continue;
          const resp = rawResp?.$ref ? resolveRef(spec, rawResp.$ref) : rawResp;
          const rawSchema = resp?.content?.['application/json']?.schema;
          if (!rawSchema) continue;
          hasJson2xx = true;
          if (rawSchema.$ref === '#/components/schemas/OkEnvelope') {
            okEnvelopeRefs.push(`${method.toUpperCase()} ${routePath} (${code})`);
          }
          if (!isStrictMultiKeySchema(spec, rawSchema)) {
            all2xxStrict = false;
          }
        }
        if (hasJson2xx) {
          opsWithJson2xx += 1;
          if (all2xxStrict) {
            opsWithMultiKeyRequired += 1;
          } else {
            okOnlyOps.push(`${method.toUpperCase()} ${routePath}`);
          }
        }
      }
    }

    assert.ok(opsWithJson2xx >= 354, `expected >= 354 /v1 JSON 2xx ops, got ${opsWithJson2xx}`);
    assert.deepEqual(okOnlyOps, [], `expected 0 ok-only /v1 JSON 2xx ops, got: ${okOnlyOps.join(', ')}`);
    assert.deepEqual(okEnvelopeRefs, [], `expected 0 OkEnvelope refs, got: ${okEnvelopeRefs.join(', ')}`);
    assert.equal(
      opsWithMultiKeyRequired,
      opsWithJson2xx,
      `expected 100% strict multi-key /v1 JSON 2xx ops (${opsWithMultiKeyRequired}/${opsWithJson2xx})`,
    );
    assert.equal(
      authenticatedOpsWith401,
      authenticatedOps,
      `every authenticated /v1 operation must document 401 ErrorEnvelope (${authenticatedOpsWith401}/${authenticatedOps})`,
    );

    // Ensure zero dead loose *Envelope schemas remain unreferenced in components.schemas
    const referencedSchemas = new Set();
    const walkRefs = (node) => {
      if (!node || typeof node !== 'object') return;
      if (typeof node.$ref === 'string' && node.$ref.startsWith('#/components/schemas/')) {
        const name = node.$ref.slice('#/components/schemas/'.length);
        if (!referencedSchemas.has(name)) {
          referencedSchemas.add(name);
          walkRefs(resolveRef(spec, node.$ref));
        }
      }
      for (const v of Object.values(node)) walkRefs(v);
    };
    walkRefs(spec.paths);
    walkRefs(spec.components.responses);
    const deadEnvelopes = Object.keys(spec.components.schemas).filter(
      (name) => name.endsWith('Envelope') && !referencedSchemas.has(name),
    );
    assert.deepEqual(deadEnvelopes, [], `found unreferenced *Envelope schemas: ${deadEnvelopes.join(', ')}`);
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
    validateAgainstOpenApiSchema(
      spec,
      schema,
      {
        ok: true,
        funnel: {
          active_forms: 1,
          active_trackers: 1,
          active_booking_links: 1,
          form_and_portal_views: 42,
          bookings_confirmed: 3,
          hot_intent_signals: 2,
          qualified_web_leads: 5,
          grade_a_leads: 1,
          recent_signals: [],
          self_reported_sources: [],
          top_forms: [],
        },
      },
      'GET /v1/analytics/web-funnel 200 (org)',
    );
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

  it('validates live HTTP responses across all 10 newly-strict domain groups plus POST /v1/mcp (including anyOf branches)', async () => {
    const app = makeContractApp();
    const adminHeaders = {
      authorization: `Bearer ${TOKEN}`,
      'x-archway-org-id': ORG_ID,
      'x-archway-actor-id': 'admin_1',
      'x-archway-role': 'admin',
      'content-type': 'application/json',
    };

    const runAndValidate = async ({ method, oaPath, url, headers = adminHeaders, body, expectedStatus }) => {
      const res = await app.fetch(
        new Request(url, {
          method,
          headers,
          body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
        }),
      );
      const rawText = await res.text();
      assert.equal(
        res.status,
        expectedStatus,
        `${method} ${url} returned ${res.status} (expected ${expectedStatus}): ${rawText}`,
      );
      if (expectedStatus === 202 && rawText === '') return null;
      const payload = JSON.parse(rawText);
      const schema = getResponseSchema(spec, method, oaPath, expectedStatus);
      validateAgainstOpenApiSchema(spec, schema, payload, `${method} ${oaPath} ${expectedStatus}`);
      return payload;
    };

    // Group 1 — Admin, Warrants & Config-as-Code
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/warrants/pending',
      url: 'http://local/v1/warrants/pending',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/warrants/{actionId}',
      url: 'http://local/v1/warrants/act_contract_1',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/config',
      url: 'http://local/v1/config',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/config/export',
      url: 'http://local/v1/config/export',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/config/plan',
      url: 'http://local/v1/config/plan',
      body: {
        pack: {
          schema: 'archway.crm.config.v1',
          resources: { objects: [], relations: [], pipelines: [], lists: [] },
        },
      },
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/admin/scim/tokens',
      url: 'http://local/v1/admin/scim/tokens',
      body: { label: 'Okta Contract SCIM' },
      expectedStatus: 201,
    });

    // Group 2 — Workspace, Shell, Bootstrap & Portal Settings
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/shell',
      url: 'http://local/v1/shell',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/today',
      url: 'http://local/v1/today',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/governance/bootstrap',
      url: 'http://local/v1/governance/bootstrap',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/reports/bootstrap',
      url: 'http://local/v1/reports/bootstrap',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/workspace/starter-packs',
      url: 'http://local/v1/workspace/starter-packs',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/workspace/portal-branding',
      url: 'http://local/v1/workspace/portal-branding',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/workspace/gtm-scoring',
      url: 'http://local/v1/workspace/gtm-scoring',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/workspace/sync-readiness',
      url: 'http://local/v1/workspace/sync-readiness',
      expectedStatus: 200,
    });

    // Group 3 — Pipelines, Lists & Search (including 201 vs 200 + anyOf branch schemas)
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/lists/{slug}/entries',
      url: 'http://local/v1/lists/vip/entries',
      body: { record_id: SAMPLE_UUID },
      expectedStatus: 201,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/lists/{slug}/entries',
      url: 'http://local/v1/lists/vip/entries',
      body: { record_id: SAMPLE_UUID, add_only: true },
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/nl-filter',
      url: 'http://local/v1/nl-filter',
      body: { object_slug: 'deal', query: 'amount>$10k' },
      expectedStatus: 200,
    });
    // Validate both anyOf branches of PipelineStagesReplaceResponse & PipelineStageDeleteResponse
    validateAgainstOpenApiSchema(
      spec,
      getResponseSchema(spec, 'PUT', '/v1/pipelines/{slug}/stages', 200),
      { ok: true, dry_run: true, pipeline_slug: 'default', removed_stages: [], weakened_stages: [], total_deals_to_migrate: 0 },
      'PUT /v1/pipelines/{slug}/stages (preview)',
    );
    validateAgainstOpenApiSchema(
      spec,
      getResponseSchema(spec, 'PUT', '/v1/pipelines/{slug}/stages', 200),
      { ok: true, pipeline: { slug: 'default', name: 'Default' }, migrated_deals: 0, removed_stages: [] },
      'PUT /v1/pipelines/{slug}/stages (applied)',
    );
    validateAgainstOpenApiSchema(
      spec,
      getResponseSchema(spec, 'DELETE', '/v1/pipelines/{slug}/stages/{stageSlug}', 200),
      { ok: true, dry_run: true, pipeline_slug: 'default', stage_slug: 'old', affected_deals: 0, open_deals: 0, migrate_to_stage_slug: null },
      'DELETE /v1/pipelines/{slug}/stages/{stageSlug} (preview)',
    );
    validateAgainstOpenApiSchema(
      spec,
      getResponseSchema(spec, 'DELETE', '/v1/pipelines/{slug}/stages/{stageSlug}', 200),
      { ok: true, pipeline: { slug: 'default', name: 'Default' }, deleted_stage_slug: 'old', migrated_deals: 0 },
      'DELETE /v1/pipelines/{slug}/stages/{stageSlug} (applied)',
    );

    // Group 4 — Forecasting, Analytics, Dashboards, Renewals & Estate Revenue
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/analytics/snapshots',
      url: 'http://local/v1/analytics/snapshots',
      body: { snapshot_date: '2027-01-02' },
      expectedStatus: 201,
    });
    await runAndValidate({
      method: 'PUT',
      oaPath: '/v1/reports/widgets/reorder',
      url: 'http://local/v1/reports/widgets/reorder',
      body: { dashboard_slug: 'overview', slugs: ['w1', 'w2'] },
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/reports/dashboards/{slug}/preview-digest',
      url: 'http://local/v1/reports/dashboards/overview/preview-digest',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/reports/dashboards/{slug}/send-digest',
      url: 'http://local/v1/reports/dashboards/overview/send-digest?preview=1',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/renewals/queue-proposals',
      url: 'http://local/v1/renewals/queue-proposals',
      body: {},
      expectedStatus: 200,
    });
    const stripeBody = JSON.stringify({ id: 'evt_contract_1', type: 'customer.created', data: { object: {} } });
    const stripeTs = Math.floor(Date.now() / 1000);
    const stripeSig = createHmac('sha256', STRIPE_WEBHOOK_SECRET).update(`${stripeTs}.${stripeBody}`).digest('hex');
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/commerce/payments/webhook',
      url: 'http://local/v1/commerce/payments/webhook',
      headers: { 'content-type': 'application/json', 'stripe-signature': `t=${stripeTs},v1=${stripeSig}` },
      body: stripeBody,
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/estate/signals',
      url: `http://local/v1/estate/signals?object_slug=deal&record_id=${SAMPLE_UUID}`,
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/estate/helpdesk/ticket',
      url: 'http://local/v1/estate/helpdesk/ticket',
      body: {
        ticket_id: 'HD-100',
        contact_email: 'buyer@acme.example',
        subject: 'SSO Login Issue',
        priority: 'urgent',
        status: 'open',
      },
      expectedStatus: 200,
    });

    // Group 5 — Public Portals, ABM Rooms, Estimator & Bookings
    const mintedForm = await runAndValidate({
      method: 'POST',
      oaPath: '/v1/portals/tokens',
      url: 'http://local/v1/portals/tokens',
      body: { kind: 'lead_form', slug: 'contract_web_form', expires_in_hours: 24 },
      expectedStatus: 201,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/public/forms/{token}',
      url: `http://local/v1/public/forms/${encodeURIComponent(mintedForm.token)}`,
      headers: {},
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/public/forms/{token}/submit',
      url: `http://local/v1/public/forms/${encodeURIComponent(mintedForm.token)}/submit`,
      headers: { 'content-type': 'application/json' },
      body: { first_name: 'Bot', email: 'bot@spam.example', website_hp: 'http://spam.example' },
      expectedStatus: 201,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/public/tracker/{token}/events',
      url: `http://local/v1/public/tracker/${encodeURIComponent(mintedForm.token)}/events`,
      headers: { 'content-type': 'application/json' },
      body: { event: 'page_view', page_url: 'https://acme.example/pricing' },
      expectedStatus: 202,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/public/estimator/{token}',
      url: `http://local/v1/public/estimator/${encodeURIComponent(mintedForm.token)}`,
      headers: {},
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/public/estimator/{token}/submit',
      url: `http://local/v1/public/estimator/${encodeURIComponent(mintedForm.token)}/submit`,
      headers: { 'content-type': 'application/json' },
      body: {
        first_name: 'Bot',
        email: 'bot@spam.example',
        billing_cycle: 'annual',
        selections: [{ package_id: 'growth', quantity: 1 }],
        website_hp: 'http://spam.example',
      },
      expectedStatus: 201,
    });
    const mintedBooking = await runAndValidate({
      method: 'POST',
      oaPath: '/v1/portals/tokens',
      url: 'http://local/v1/portals/tokens',
      body: { kind: 'booking_link', slug: 'contract_booking', expires_in_hours: 24 },
      expectedStatus: 201,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/public/bookings/{token}',
      url: `http://local/v1/public/bookings/${encodeURIComponent(mintedBooking.token)}`,
      headers: {},
      expectedStatus: 200,
    });

    // Group 6 — Mailboxes, Inbound Mail, Webhooks & OAuth Integrations
    const resendBody = JSON.stringify({ type: 'email.delivered', data: { email_id: 'em_contract_1' } });
    const svixId = 'msg_contract_1';
    const svixTs = String(Math.floor(Date.now() / 1000));
    const svixKey = Buffer.from(RESEND_WEBHOOK_SECRET.slice(6), 'base64');
    const svixSig = createHmac('sha256', svixKey).update(`${svixId}.${svixTs}.${resendBody}`).digest('base64');
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/mail/webhooks/resend',
      url: 'http://local/v1/mail/webhooks/resend',
      headers: {
        'content-type': 'application/json',
        'svix-id': svixId,
        'svix-timestamp': svixTs,
        'svix-signature': `v1,${svixSig}`,
      },
      body: resendBody,
      expectedStatus: 200,
    });
    const unsubToken = buildUnsubscribeToken({ org_id: ORG_ID, email: 'optout@acme.example' }, REPLY_SECRET);
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/public/unsubscribe/{token}',
      url: `http://local/v1/public/unsubscribe/${encodeURIComponent(unsubToken)}`,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'List-Unsubscribe=One-Click',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/integrations/status',
      url: 'http://local/v1/integrations/status',
      expectedStatus: 200,
    });

    // Group 7 — Cadences, Inbox Threads & Notifications
    const threadKey = `deal:${SAMPLE_UUID}`;
    await runAndValidate({
      method: 'PATCH',
      oaPath: '/v1/inbox/threads/{threadKey}/state',
      url: `http://local/v1/inbox/threads/${encodeURIComponent(threadKey)}/state`,
      body: { status: 'open', priority: 'high' },
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/inbox/threads/{threadKey}/notes',
      url: `http://local/v1/inbox/threads/${encodeURIComponent(threadKey)}/notes`,
      body: { body_text: 'Internal check on pricing terms' },
      expectedStatus: 201,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/inbox/threads/{threadKey}/copilot-draft',
      url: `http://local/v1/inbox/threads/${encodeURIComponent(threadKey)}/copilot-draft`,
      body: { tone: 'concise' },
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/notifications/read',
      url: 'http://local/v1/notifications/read',
      body: { all: true },
      expectedStatus: 200,
    });

    // Group 8 — Agents, Autopilot, Transcripts, Ask, Meeting Prep & Workers
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/workers/rotting-sweep',
      url: 'http://local/v1/workers/rotting-sweep',
      body: {},
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/webhooks/transcripts/{provider}',
      url: 'http://local/v1/webhooks/transcripts/granola',
      body: { id: 'call_contract_1', title: 'Discovery Call', transcript: 'Champion confirmed Q4 budget of $80k.' },
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/webhooks/transcripts/config',
      url: 'http://local/v1/webhooks/transcripts/config',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/agents/magic-fields/{slug}/{id}',
      url: `http://local/v1/agents/magic-fields/deal/${SAMPLE_UUID}`,
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/agent/ask',
      url: 'http://local/v1/agent/ask',
      body: { question: 'Summarize open pipeline' },
      expectedStatus: 200,
    });

    // Group 9 — Auto-Capture, Knowledge Filesystem, Slack & Outbound MCP Connectors
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/capture/suggestions',
      url: 'http://local/v1/capture/suggestions',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/capture/policy',
      url: 'http://local/v1/capture/policy',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/filesystem',
      url: 'http://local/v1/filesystem',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/filesystem',
      url: 'http://local/v1/filesystem?q=meddicc',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/kb/propose',
      url: 'http://local/v1/kb/propose',
      body: { target_ref: 'knowledge/workspace/icp.md', rationale: 'Add enterprise floor' },
      expectedStatus: 201,
    });
    const slackSigningSecret =
      process.env.CRM_SLACK_SIGNING_SECRET?.trim() || deriveOrgSlackSigningSecret(REPLY_SECRET, ORG_ID);
    const slackPayload = JSON.stringify({
      type: 'block_actions',
      team: { id: 'T_CONTRACT' },
      user: { id: 'U_CONTRACT', name: 'admin' },
      channel: { id: 'C_DEALS' },
      actions: [{ action_id: 'crm_noop', value: 'noop' }],
    });
    const slackFormBody = `payload=${encodeURIComponent(slackPayload)}`;
    const slackTs = String(Math.floor(Date.now() / 1000));
    const slackSig = `v0=${createHmac('sha256', slackSigningSecret).update(`v0:${slackTs}:${slackFormBody}`).digest('hex')}`;
    const slackHeaders = {
      'content-type': 'application/x-www-form-urlencoded',
      'x-slack-request-timestamp': slackTs,
      'x-slack-signature': slackSig,
    };
    // First call -> processed branch of SlackInteractionResponse anyOf
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/public/slack/interactions/{orgId}',
      url: `http://local/v1/public/slack/interactions/${ORG_ID}`,
      headers: slackHeaders,
      body: slackFormBody,
      expectedStatus: 200,
    });
    // Replay -> duplicate branch of SlackInteractionResponse anyOf
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/public/slack/interactions/{orgId}',
      url: `http://local/v1/public/slack/interactions/${ORG_ID}`,
      headers: slackHeaders,
      body: slackFormBody,
      expectedStatus: 200,
    });

    // Group 10 — GTM Router, Lead Capture, Cohort Sync, Revivals & Dreaming
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/routing/inbound',
      url: 'http://local/v1/routing/inbound',
      body: { email: 'lead@acme.example', first_name: 'Pat', company_name: 'Acme', source: 'website' },
      expectedStatus: 201,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/cdp/cohort-sync',
      url: 'http://local/v1/cdp/cohort-sync',
      body: { cohort_slug: 'high_intent', cohort_name: 'High Intent', members: [{ email: 'member@acme.example', action: 'upsert' }] },
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'GET',
      oaPath: '/v1/gtm/config/export',
      url: 'http://local/v1/gtm/config/export',
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/revivals/queue-proposals',
      url: 'http://local/v1/revivals/queue-proposals',
      body: {},
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/gtm/dream',
      url: 'http://local/v1/gtm/dream',
      body: { apply: false },
      expectedStatus: 200,
    });
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/gtm/command-sweep',
      url: 'http://local/v1/gtm/command-sweep',
      body: { dry_run: true },
      expectedStatus: 200,
    });

    // POST /v1/mcp — JSON-RPC 2.0 strict multi-key (jsonrpc + id) + 202 notification
    const mcpPing = await runAndValidate({
      method: 'POST',
      oaPath: '/v1/mcp',
      url: 'http://local/v1/mcp',
      body: { jsonrpc: '2.0', id: 42, method: 'ping' },
      expectedStatus: 200,
    });
    assert.equal(mcpPing.jsonrpc, '2.0');
    assert.equal(mcpPing.id, 42);
    await runAndValidate({
      method: 'POST',
      oaPath: '/v1/mcp',
      url: 'http://local/v1/mcp',
      body: { jsonrpc: '2.0', method: 'notifications/initialized' },
      expectedStatus: 202,
    });
  });
});
