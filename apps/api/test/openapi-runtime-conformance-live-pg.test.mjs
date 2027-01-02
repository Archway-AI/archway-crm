import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  bootstrapWorkspace,
  createCrmPool,
  CrmRepository,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';
import { buildCrmOpenApiSpec } from '../dist/openapi.js';
import { FixtureEvents } from './fixture-events.mjs';
import { OPENAPI_RUNTIME_CONFORMANCE_OPERATIONS } from './openapi-runtime-conformance-manifest.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export { OPENAPI_RUNTIME_CONFORMANCE_OPERATIONS };

function resolveRef(spec, ref) {
  assert.ok(typeof ref === 'string' && ref.startsWith('#/'), `Invalid $ref: ${String(ref)}`);
  let cur = spec;
  for (const part of ref.slice(2).split('/')) {
    assert.ok(cur && typeof cur === 'object' && part in cur, `Broken $ref ${ref} at '${part}'`);
    cur = cur[part];
  }
  return cur;
}

function validateFormat(format, value, pathLabel) {
  if (typeof value !== 'string') return;
  if (format === 'uuid') {
    assert.match(value, UUID_RE, `${pathLabel} expected uuid format, got ${JSON.stringify(value)}`);
  } else if (format === 'date-time') {
    assert.ok(
      ISO_DATETIME_RE.test(value) || !Number.isNaN(Date.parse(value)),
      `${pathLabel} expected date-time format, got ${JSON.stringify(value)}`,
    );
  } else if (format === 'email') {
    assert.match(value, EMAIL_RE, `${pathLabel} expected email format, got ${JSON.stringify(value)}`);
  } else if (format === 'uri') {
    assert.doesNotThrow(() => new URL(value), `${pathLabel} expected uri format, got ${JSON.stringify(value)}`);
  }
}

export function validateOpenApiValue(spec, schemaNode, value, pathLabel = '$', depth = 0) {
  assert.ok(depth < 20, `OpenAPI schema recursion limit exceeded at ${pathLabel}`);
  const schema = schemaNode?.$ref ? resolveRef(spec, schemaNode.$ref) : schemaNode;
  if (!schema || typeof schema !== 'object' || Object.keys(schema).length === 0) return;

  if (schema.nullable === true && value === null) return;

  if (Array.isArray(schema.anyOf)) {
    const errors = [];
    for (const branch of schema.anyOf) {
      try {
        validateOpenApiValue(spec, branch, value, pathLabel, depth + 1);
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
        validateOpenApiValue(spec, branch, value, pathLabel, depth + 1);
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
    assert.ok(
      schema.enum.includes(value),
      `${pathLabel} expected enum ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`,
    );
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
    const typeOk = allowed.includes(actual) || (actual === 'integer' && allowed.includes('number'));
    assert.ok(
      typeOk,
      `${pathLabel} expected type ${JSON.stringify(allowed)}, got ${actual} (${JSON.stringify(value)})`,
    );
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number') {
      assert.ok(value.length >= schema.minLength, `${pathLabel} length ${value.length} < minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number') {
      assert.ok(value.length <= schema.maxLength, `${pathLabel} length ${value.length} > maxLength ${schema.maxLength}`);
    }
    if (typeof schema.format === 'string') {
      validateFormat(schema.format, value, pathLabel);
    }
  } else if (typeof value === 'number') {
    if (typeof schema.minimum === 'number') {
      assert.ok(value >= schema.minimum, `${pathLabel} value ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number') {
      assert.ok(value <= schema.maximum, `${pathLabel} value ${value} > maximum ${schema.maximum}`);
    }
  } else if (Array.isArray(value)) {
    if (schema.items) {
      for (let i = 0; i < value.length; i += 1) {
        validateOpenApiValue(spec, schema.items, value[i], `${pathLabel}[${i}]`, depth + 1);
      }
    }
  } else if (value && typeof value === 'object') {
    for (const reqKey of schema.required ?? []) {
      assert.ok(
        Object.prototype.hasOwnProperty.call(value, reqKey),
        `${pathLabel} missing required property '${reqKey}' (present: ${JSON.stringify(Object.keys(value))})`,
      );
    }
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(props, k)) {
        validateOpenApiValue(spec, props[k], v, `${pathLabel}.${k}`, depth + 1);
      } else if (schema.additionalProperties === false) {
        assert.fail(`${pathLabel} contains unexpected additional property '${k}'`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        validateOpenApiValue(spec, schema.additionalProperties, v, `${pathLabel}.${k}`, depth + 1);
      }
    }
  }
}

function getOperationResponseSchema(spec, method, templatePath, statusCode) {
  const op = spec.paths?.[templatePath]?.[method.toLowerCase()];
  assert.ok(op, `Missing OpenAPI operation ${method} ${templatePath}`);
  let resp = op.responses?.[String(statusCode)];
  assert.ok(resp, `Missing OpenAPI response ${statusCode} for ${method} ${templatePath}`);
  if (resp.$ref) resp = resolveRef(spec, resp.$ref);
  const schema = resp?.content?.['application/json']?.schema;
  assert.ok(schema, `Missing application/json schema for ${method} ${templatePath} (${statusCode})`);
  return schema;
}

describe(
  'Wave 15C Live PG18: OpenAPI 3.1 Runtime Response Conformance Suite',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    let adminPool;
    let appPool;
    let app;
    const appRole = `crm_app_oa_${Date.now().toString(36)}`;
    const appPassword = `oa_${randomBytes(16).toString('hex')}`;
    const token = `tok_oa_conf_${randomBytes(12).toString('hex')}`;
    const orgId = `org_oa_conf_${randomBytes(4).toString('hex')}`;
    const spec = buildCrmOpenApiSpec('http://127.0.0.1:4201');
    const verifiedOps = new Set();
    const conformanceFailures = [];

    const headers = (extra = {}) => ({
      authorization: `Bearer ${token}`,
      'x-org-id': orgId,
      'x-actor-id': 'founder-oa-conf',
      'x-role': 'admin',
      'content-type': 'application/json',
      ...extra,
    });

    async function callAndValidate(method, templatePath, urlPath, opts = {}) {
      const { body, expectedStatus, customHeaders } = opts;
      const res = await app.fetch(
        new Request(`http://127.0.0.1:4201${urlPath}`, {
          method,
          headers: customHeaders ?? headers(),
          body: body !== undefined ? JSON.stringify(body) : undefined,
        }),
      );
      const raw = await res.text();
      if (expectedStatus !== undefined) {
        assert.equal(
          res.status,
          expectedStatus,
          `${method} ${urlPath} returned ${res.status} (expected ${expectedStatus}): ${raw}`,
        );
      } else {
        assert.ok(res.status >= 200 && res.status < 300, `${method} ${urlPath} failed (${res.status}): ${raw}`);
      }
      const json = JSON.parse(raw);
      try {
        const schema = getOperationResponseSchema(spec, method, templatePath, res.status);
        validateOpenApiValue(spec, schema, json, `${method} ${templatePath} (${res.status})`);
      } catch (err) {
        conformanceFailures.push(err instanceof Error ? err.message : String(err));
      }
      if (res.status >= 200 && res.status < 300) {
        verifiedOps.add(`${method.toUpperCase()} ${templatePath}`);
      }
      return { status: res.status, json };
    }

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      adminPool = createCrmPool(ADMIN_URL, { max: 4 });
      await applyCrmMigrations(adminPool, { appRole, appPassword });
      const appUrl = new URL(ADMIN_URL);
      appUrl.username = appRole;
      appUrl.password = appPassword;
      appPool = createCrmPool(appUrl.toString(), { max: 12 });
      await bootstrapWorkspace(appPool, { orgId, env: { CRM_SEED_DEMO_RECORDS: '0' } });

      const repo = new CrmRepository(appPool);
      const events = new FixtureEvents();
      app = createCrmApp({
        repo,
        events,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@oa-conf.example',
        replySigningSecret: 'oa_conf_reply_signing_secret_32_bytes_min_001',
        portalSigningSecret: 'oa_conf_portal_signing_secret_32_bytes_min_01',
        auth: { standaloneToken: token, defaultOrgId: orgId },
      }).app;
    });

    after(async () => {
      await appPool?.end();
      await adminPool?.end();
    });

    it('validates live PostgreSQL 18.7 HTTP JSON responses across all core domains against OpenAPI 3.1 schemas', async () => {
      // 1. Health, discovery, metadata, shell & today
      await callAndValidate('GET', '/healthz', '/healthz', { expectedStatus: 200, customHeaders: {} });
      await callAndValidate('GET', '/v1/openapi.json', '/v1/openapi.json', { expectedStatus: 200, customHeaders: {} });
      await callAndValidate('GET', '/v1/agent-card.json', '/v1/agent-card.json', { expectedStatus: 200, customHeaders: {} });
      await callAndValidate('GET', '/v1/metadata', '/v1/metadata', { expectedStatus: 200 });
      await callAndValidate('GET', '/v1/today', '/v1/today', { expectedStatus: 200 });
      await callAndValidate('GET', '/v1/shell', '/v1/shell', { expectedStatus: 200 });

      // 2. Companies, People, Deals CRUD + Query + 360 + History + Links + Archive
      const compA = (
        await callAndValidate('POST', '/v1/objects/{slug}/records', '/v1/objects/company/records', {
          expectedStatus: 201,
          body: { name: 'Conformance Alpha Inc', domain_norm: 'conf-alpha.example', currency: 'USD', arr_cents: 1200000 },
        })
      ).json.record;
      const compB = (
        await callAndValidate('POST', '/v1/objects/{slug}/records', '/v1/objects/company/records', {
          expectedStatus: 201,
          body: { name: 'Conformance Beta LLC', domain_norm: 'conf-beta.example', currency: 'USD' },
        })
      ).json.record;
      await callAndValidate('GET', '/v1/objects/{slug}/records/{id}', `/v1/objects/company/records/${compA.id}`, {
        expectedStatus: 200,
      });
      await callAndValidate('PATCH', '/v1/objects/{slug}/records/{id}', `/v1/objects/company/records/${compA.id}`, {
        expectedStatus: 200,
        body: { industry: 'Developer Tools' },
      });
      await callAndValidate('POST', '/v1/objects/{slug}/query', '/v1/objects/company/query', {
        expectedStatus: 200,
        body: { limit: 25 },
      });

      const personA = (
        await callAndValidate('POST', '/v1/objects/{slug}/records', '/v1/objects/person/records', {
          expectedStatus: 201,
          body: {
            first_name: 'Elena',
            last_name: 'Conformance',
            primary_email_norm: 'elena@conf-alpha.example',
            company_id: compA.id,
          },
        })
      ).json.record;
      const personDup = (
        await callAndValidate('POST', '/v1/objects/{slug}/records', '/v1/objects/person/records', {
          expectedStatus: 201,
          body: {
            first_name: 'Elena',
            last_name: 'Dup',
            primary_email_norm: 'elena-dup@conf-alpha.example',
            company_id: compA.id,
          },
        })
      ).json.record;

      const deal = (
        await callAndValidate('POST', '/v1/objects/{slug}/records', '/v1/objects/deal/records', {
          expectedStatus: 201,
          body: {
            title: 'Conformance Annual Platform',
            company_id: compA.id,
            primary_person_id: personA.id,
            pipeline_slug: 'sales',
            stage_slug: 'proposal',
            amount_cents: 6800000,
            currency: 'USD',
          },
        })
      ).json.record;

      await callAndValidate('GET', '/v1/objects/{slug}/records/{id}/360', `/v1/objects/deal/records/${deal.id}/360`, {
        expectedStatus: 200,
      });
      await callAndValidate('GET', '/v1/objects/{slug}/records/{id}/history', `/v1/objects/company/records/${compA.id}/history`, {
        expectedStatus: 200,
      });

      const link = (
        await callAndValidate('POST', '/v1/records/links', '/v1/records/links', {
          expectedStatus: 201,
          body: {
            relation_slug: 'deal_person',
            source_object_slug: 'deal',
            source_record_id: deal.id,
            target_object_slug: 'person',
            target_record_id: personA.id,
          },
        })
      ).json.link;
      await callAndValidate('DELETE', '/v1/records/links/{id}', `/v1/records/links/${link.id}`, { expectedStatus: 200 });
      await callAndValidate('DELETE', '/v1/objects/{slug}/records/{id}', `/v1/objects/company/records/${compB.id}`, {
        expectedStatus: 200,
      });

      // 3. Pipelines, Board, Stage Deals, Forecast & Revenue Analytics
      await callAndValidate('GET', '/v1/pipelines', '/v1/pipelines', { expectedStatus: 200 });
      await callAndValidate('GET', '/v1/pipelines/{slug}', '/v1/pipelines/sales', { expectedStatus: 200 });
      await callAndValidate('GET', '/v1/pipelines/board', '/v1/pipelines/board', { expectedStatus: 200 });
      await callAndValidate(
        'GET',
        '/v1/pipelines/{slug}/stages/{stageSlug}/deals',
        '/v1/pipelines/sales/stages/proposal/deals?limit=25',
        { expectedStatus: 200 },
      );
      await callAndValidate('GET', '/v1/forecast', '/v1/forecast?quarter=2027-Q1&currency=USD', { expectedStatus: 200 });
      await callAndValidate('GET', '/v1/analytics/revenue', '/v1/analytics/revenue', { expectedStatus: 200 });

      // 4. Activities & Tasks
      await callAndValidate('POST', '/v1/activities', '/v1/activities', {
        expectedStatus: 201,
        body: { object_slug: 'deal', record_id: deal.id, kind: 'note', summary: 'Conformance review call completed' },
      });
      const task = (
        await callAndValidate('POST', '/v1/tasks', '/v1/tasks', {
          expectedStatus: 201,
          body: { object_slug: 'deal', record_id: deal.id, title: 'Send security packet' },
        })
      ).json.task;
      await callAndValidate('PATCH', '/v1/tasks/{id}', `/v1/tasks/${task.id}`, {
        expectedStatus: 200,
        body: { status: 'completed' },
      });

      // 5. Products, CPQ Price Preview, Quotes, Signers & Issue
      await callAndValidate('POST', '/v1/products', '/v1/products', {
        expectedStatus: 201,
        body: {
          sku: 'CONF-ANNUAL',
          name: 'Conformance Annual Platform',
          currency: 'USD',
          billing_interval: 'annual',
          default_unit_price_cents: 6800000,
        },
      });
      await callAndValidate('GET', '/v1/products', '/v1/products', { expectedStatus: 200 });
      await callAndValidate('POST', '/v1/quotes/price-preview', '/v1/quotes/price-preview', {
        expectedStatus: 200,
        body: {
          target_currency: 'USD',
          items: [{ sku: 'CONF-ANNUAL', quantity: 1 }],
        },
      });
      const quote = (
        await callAndValidate('POST', '/v1/deals/{dealId}/quotes', `/v1/deals/${deal.id}/quotes`, {
          expectedStatus: 201,
          body: {
            title: 'Conformance Annual Order',
            currency: 'USD',
            recipient_email: 'elena@conf-alpha.example',
            line_items: [
              {
                name: 'Annual Platform',
                quantity: 1,
                unit_price_cents: 6800000,
                billing_interval: 'annual',
              },
            ],
          },
        })
      ).json.quote;
      await callAndValidate('PUT', '/v1/quotes/{id}/signers', `/v1/quotes/${quote.id}/signers`, {
        expectedStatus: 200,
        body: {
          signers: [
            { signer_role: 'business', signer_name: 'Elena Conformance', signer_email: 'elena@conf-alpha.example', signing_order: 1 },
          ],
        },
      });
      await callAndValidate('GET', '/v1/quotes/{id}/signers', `/v1/quotes/${quote.id}/signers`, { expectedStatus: 200 });
      await callAndValidate('POST', '/v1/quotes/{quoteId}/issue', `/v1/quotes/${quote.id}/issue`, {
        expectedStatus: 200,
        body: { recipient_email: 'elena@conf-alpha.example' },
      });

      // 6. Subscriptions, Revisions & SaaS Metrics
      const sub = (
        await callAndValidate('POST', '/v1/subscriptions', '/v1/subscriptions', {
          expectedStatus: 201,
          body: {
            company_id: compA.id,
            plan_name: 'Core Annual',
            currency: 'USD',
            billing_interval: 'annual',
            current_arr_cents: 1200000,
            current_mrr_cents: 100000,
            started_on: '2026-01-01',
            current_term_start: '2026-01-01',
            current_term_end: '2026-12-31',
          },
        })
      ).json.subscription;
      await callAndValidate('GET', '/v1/subscriptions', '/v1/subscriptions?limit=25', { expectedStatus: 200 });
      await callAndValidate('GET', '/v1/subscriptions/{id}', `/v1/subscriptions/${sub.id}`, { expectedStatus: 200 });
      await callAndValidate('POST', '/v1/subscriptions/{id}/revisions', `/v1/subscriptions/${sub.id}/revisions`, {
        expectedStatus: 201,
        body: {
          event_type: 'expansion',
          effective_from: '2026-06-01',
          currency: 'USD',
          new_arr_cents: 1800000,
          new_mrr_cents: 150000,
        },
      });
      await callAndValidate(
        'GET',
        '/v1/analytics/saas-metrics',
        '/v1/analytics/saas-metrics?start_date=2026-01-01&end_date=2026-12-31&cohort_grain=month&currency=USD',
        { expectedStatus: 200 },
      );

      // 7. Migration v2 full lifecycle: create, list, detail, chunk, plan, commit, reconcile, rollback, purge
      const migJob = (
        await callAndValidate('POST', '/v1/migrations/jobs', '/v1/migrations/jobs', {
          expectedStatus: 201,
          body: { source: 'hubspot', options: { default_pipeline_slug: 'sales' } },
        })
      ).json.job;
      await callAndValidate('GET', '/v1/migrations/jobs', '/v1/migrations/jobs?limit=10', { expectedStatus: 200 });
      await callAndValidate('GET', '/v1/migrations/jobs/{id}', `/v1/migrations/jobs/${migJob.id}`, { expectedStatus: 200 });
      const migCsv = 'Record ID,Name,Domain\nmig_co_1,Migrated Conformance Co,mig-conf.example\n';
      const migSha = createHash('sha256').update(migCsv, 'utf8').digest('hex');
      await callAndValidate('POST', '/v1/migrations/jobs/{id}/chunks', `/v1/migrations/jobs/${migJob.id}/chunks`, {
        expectedStatus: 201,
        body: {
          entity_type: 'company',
          chunk_index: 0,
          file_sha256: migSha,
          row_start: 0,
          row_count: 1,
          payload_csv: migCsv,
        },
      });
      const migPlan = (
        await callAndValidate('POST', '/v1/migrations/jobs/{id}/plan', `/v1/migrations/jobs/${migJob.id}/plan`, {
          expectedStatus: 200,
          body: { preserve_custom_schema: true },
        })
      ).json.plan;
      await callAndValidate('POST', '/v1/migrations/jobs/{id}/commit', `/v1/migrations/jobs/${migJob.id}/commit`, {
        expectedStatus: 200,
        body: { expected_plan_sha256: migPlan.plan_sha256 },
      });
      await callAndValidate(
        'GET',
        '/v1/migrations/jobs/{id}/reconciliation',
        `/v1/migrations/jobs/${migJob.id}/reconciliation`,
        { expectedStatus: 200 },
      );
      await callAndValidate('POST', '/v1/migrations/jobs/{id}/rollback', `/v1/migrations/jobs/${migJob.id}/rollback`, {
        expectedStatus: 200,
        body: { dry_run: false, reason: 'conformance check' },
      });
      await callAndValidate(
        'DELETE',
        '/v1/migrations/jobs/{id}/staged-payloads',
        `/v1/migrations/jobs/${migJob.id}/staged-payloads`,
        { expectedStatus: 200 },
      );

      // 8. Lists & Reversible Merges
      const listsRes = await callAndValidate('GET', '/v1/lists', '/v1/lists', { expectedStatus: 200 });
      const listSlug = listsRes.json.lists[0]?.slug ?? 'target_accounts';
      await callAndValidate('GET', '/v1/lists/{slug}', `/v1/lists/${listSlug}`, { expectedStatus: 200 });
      await callAndValidate('PATCH', '/v1/lists/{slug}/attributes', `/v1/lists/${listSlug}/attributes`, {
        expectedStatus: 200,
        body: {
          attributes_schema: [{ slug: 'priority_tier', label: 'Priority Tier', type: 'text' }],
        },
      });
      await callAndValidate('POST', '/v1/lists/{slug}/entries', `/v1/lists/${listSlug}/entries`, {
        body: { record_id: compA.id, entry_values: { priority_tier: 'tier_1' } },
      });
      await callAndValidate('GET', '/v1/lists/{slug}/entries', `/v1/lists/${listSlug}/entries`, { expectedStatus: 200 });
      await callAndValidate(
        'PATCH',
        '/v1/lists/{slug}/entries/{recordId}',
        `/v1/lists/${listSlug}/entries/${compA.id}`,
        { expectedStatus: 200, body: { entry_values: { priority_tier: 'tier_0' }, mode: 'merge' } },
      );

      const merged = (
        await callAndValidate('POST', '/v1/objects/{slug}/merge', '/v1/objects/person/merge', {
          expectedStatus: 200,
          body: { winner_id: personA.id, loser_id: personDup.id, reason: 'conformance dedupe' },
        })
      ).json;
      await callAndValidate('GET', '/v1/records/merges', '/v1/records/merges?object_slug=person', { expectedStatus: 200 });
      await callAndValidate('POST', '/v1/records/merges/{id}/undo', `/v1/records/merges/${merged.merge_id}/undo`, {
        expectedStatus: 200,
        body: { reason: 'conformance restore' },
      });

      // 9. Search, NL Filter & Embedding Stats
      await callAndValidate('POST', '/v1/search/hybrid', '/v1/search/hybrid', {
        expectedStatus: 200,
        body: { query: 'Conformance Annual', limit: 10 },
      });
      await callAndValidate('POST', '/v1/nl-filter', '/v1/nl-filter', {
        expectedStatus: 200,
        body: { object_slug: 'deal', query: 'deals over 10000' },
      });
      await callAndValidate('GET', '/v1/search/embeddings/stats', '/v1/search/embeddings/stats', { expectedStatus: 200 });

      // 10. Delivery Health, Mailboxes, Compose Email & Integrations Status
      await callAndValidate('GET', '/v1/ops/delivery-health', '/v1/ops/delivery-health', { expectedStatus: 200 });
      const mailbox = (
        await callAndValidate('POST', '/v1/mailboxes', '/v1/mailboxes', {
          expectedStatus: 201,
          body: { provider: 'bcc', email_address: 'rep@oa-conf.example' },
        })
      ).json.mailbox;
      await callAndValidate('GET', '/v1/mailboxes', '/v1/mailboxes', { expectedStatus: 200 });
      await callAndValidate('GET', '/v1/mailboxes/{id}/quota', `/v1/mailboxes/${mailbox.id}/quota`, {
        expectedStatus: 200,
      });
      await callAndValidate(
        'POST',
        '/v1/objects/{slug}/records/{id}/compose-email',
        `/v1/objects/deal/records/${deal.id}/compose-email`,
        {
          expectedStatus: 201,
          body: {
            to_email: 'elena@conf-alpha.example',
            subject: 'Conformance Follow Up',
            text: 'Sharing requested details.',
          },
        },
      );
      await callAndValidate('GET', '/v1/integrations/status', '/v1/integrations/status', { expectedStatus: 200 });

      // 11. Agents, Proposals, Warrants, Simulation & MCP
      await callAndValidate('POST', '/v1/agents/principals', '/v1/agents/principals', {
        expectedStatus: 201,
        body: { slug: 'conf_scout', display_name: 'Conformance Scout', allowed_tools: ['crm_query_records'] },
      });
      await callAndValidate('GET', '/v1/agents/principals', '/v1/agents/principals', { expectedStatus: 200 });
      const proposal = (
        await callAndValidate('POST', '/v1/agent-proposals', '/v1/agent-proposals', {
          expectedStatus: 201,
          body: {
            kind: 'stage_move',
            intent: 'conformance_stage_move',
            object_slug: 'deal',
            record_id: deal.id,
            deal_id: deal.id,
            headline: 'Advance conformance deal to negotiation',
            rationale: 'Buyer requested redlines',
            payload: { target_stage: 'negotiation' },
          },
        })
      ).json.proposal;
      await callAndValidate('GET', '/v1/agent-proposals', '/v1/agent-proposals', { expectedStatus: 200 });
      await callAndValidate('POST', '/v1/agent-proposals/{id}/decide', `/v1/agent-proposals/${proposal.id}/decide`, {
        expectedStatus: 200,
        body: { decision: 'approve' },
      });
      await callAndValidate('GET', '/v1/warrants/pending', '/v1/warrants/pending', { expectedStatus: 200 });
      await callAndValidate('POST', '/v1/agents/simulate', '/v1/agents/simulate', {
        expectedStatus: 200,
        body: { kind: 'stage_move', deal_id: deal.id, target_stage: 'closed_won' },
      });
      await callAndValidate('POST', '/v1/mcp', '/v1/mcp', {
        expectedStatus: 200,
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      });

      // 12. Views & Webhooks + ErrorEnvelope conformance (401, 404)
      await callAndValidate('POST', '/v1/views', '/v1/views', {
        expectedStatus: 201,
        body: { slug: 'conf_open_deals', name: 'Conformance Open Deals', object_slug: 'deal' },
      });
      await callAndValidate('GET', '/v1/views', '/v1/views?object_slug=deal', { expectedStatus: 200 });
      await callAndValidate('POST', '/v1/webhooks', '/v1/webhooks', {
        expectedStatus: 201,
        body: {
          name: 'Conformance Hook',
          target_url: 'https://hooks.conf-alpha.example/crm',
          event_types: ['crm_deal_won'],
        },
      });
      await callAndValidate('GET', '/v1/webhooks', '/v1/webhooks', { expectedStatus: 200 });

      await callAndValidate('GET', '/v1/objects/{slug}/records/{id}', `/v1/objects/deal/records/${compB.id}`, {
        expectedStatus: 404,
      });
      await callAndValidate('GET', '/v1/metadata', '/v1/metadata', {
        expectedStatus: 401,
        customHeaders: {},
      });

      assert.deepEqual(
        conformanceFailures,
        [],
        `OpenAPI 3.1 live-PG conformance failures (${conformanceFailures.length}):\n${conformanceFailures.join('\n')}`,
      );

      // Enforce exact parity between declared OPENAPI_RUNTIME_CONFORMANCE_OPERATIONS and executed live checks
      const expectedSorted = [...OPENAPI_RUNTIME_CONFORMANCE_OPERATIONS].sort();
      const verifiedSorted = [...verifiedOps].sort();
      assert.deepEqual(
        verifiedSorted,
        expectedSorted,
        'Executed live-PG runtime conformance operations must exactly match OPENAPI_RUNTIME_CONFORMANCE_OPERATIONS',
      );
      assert.ok(verifiedOps.size >= 70, `Expected >= 70 verified OpenAPI operations, got ${verifiedOps.size}`);
    });
  },
);
