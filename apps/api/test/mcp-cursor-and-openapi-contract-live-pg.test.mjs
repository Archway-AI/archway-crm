import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, afterEach, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  createCrmPool,
  CrmRepository,
  withOrgTx,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';
import { buildCrmOpenApiSpec } from '../dist/openapi.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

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

function validateAgainstOpenApiSchema(spec, rawSchema, value, jsonPath = '$') {
  const errors = [];
  if (!rawSchema || typeof rawSchema !== 'object') return errors;
  const schema = rawSchema.$ref ? resolveJsonPointer(spec, rawSchema.$ref) : rawSchema;

  if (Array.isArray(schema.anyOf)) {
    const branchErrors = schema.anyOf.map((branch) =>
      validateAgainstOpenApiSchema(spec, branch, value, jsonPath),
    );
    if (!branchErrors.some((errs) => errs.length === 0)) {
      errors.push(`${jsonPath}: did not match anyOf (${branchErrors.map((e) => e[0]).join(' | ')})`);
    }
    return errors;
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = allowed.some((t) => {
      if (t === 'null') return value === null;
      if (t === 'array') return Array.isArray(value);
      if (t === 'object') return typeof value === 'object' && value !== null && !Array.isArray(value);
      if (t === 'integer') return typeof value === 'number' && Number.isInteger(value);
      if (t === 'number') return typeof value === 'number' && Number.isFinite(value);
      if (t === 'boolean') return typeof value === 'boolean';
      if (t === 'string') return typeof value === 'string';
      return false;
    });
    if (!ok) {
      errors.push(`${jsonPath}: expected ${JSON.stringify(schema.type)}, got ${JSON.stringify(value)}`);
      return errors;
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${jsonPath}: expected enum ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`);
  }

  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i += 1) {
      errors.push(...validateAgainstOpenApiSchema(spec, schema.items, value[i], `${jsonPath}[${i}]`));
    }
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const props = schema.properties ?? {};
    for (const reqKey of schema.required ?? []) {
      if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
        errors.push(`${jsonPath}: missing required property '${reqKey}'`);
      }
    }
    for (const [k, v] of Object.entries(value)) {
      if (Object.hasOwn(props, k)) {
        errors.push(...validateAgainstOpenApiSchema(spec, props[k], v, `${jsonPath}.${k}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${jsonPath}: unexpected additional property '${k}'`);
      }
    }
  }
  return errors;
}

function assertMatchesOpenApi(spec, method, routePath, statusCode, payload) {
  const op = spec.paths?.[routePath]?.[method.toLowerCase()];
  assert.ok(op, `missing OpenAPI operation ${method} ${routePath}`);
  const rawResp = op.responses?.[String(statusCode)];
  assert.ok(rawResp, `missing status ${statusCode} on ${method} ${routePath}`);
  const resp = rawResp.$ref ? resolveJsonPointer(spec, rawResp.$ref) : rawResp;
  const schema = resp?.content?.['application/json']?.schema;
  assert.ok(schema?.$ref, `expected $ref schema for ${method} ${routePath} (${statusCode})`);
  const errs = validateAgainstOpenApiSchema(spec, schema, payload, `${method} ${routePath} (${statusCode})`);
  assert.deepEqual(errs, [], `Live response failed OpenAPI ${schema.$ref}:\n${errs.join('\n')}`);
}

describe(
  'R5 Wave 6B Live PG18: MCP cursor pagination (>200 rows, ties, NULLS LAST, custom objects), MCP schema parity, and OpenAPI documented query-param execution',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const suffix = randomBytes(4).toString('hex');
    const scratchDb = `crm_r5_mcp_oa_${suffix}`;
    const appRole = `crm_r5_mcp_oa_app_${suffix}`;
    const appPassword = `r5_mcp_oa_pw_${randomUUID()}`;
    const TOKEN = `r5_mcp_oa_admin_${suffix}_32bytes_minimum`;
    const ORG_ID = `org_r5_mcp_oa_${suffix}`;

    let serverPool;
    let adminPool;
    let appPool;
    let repo;
    let app;
    let events;
    const spec = buildCrmOpenApiSpec('http://127.0.0.1:4201');

    const headers = (extra = {}) => ({
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      'x-archway-org-id': ORG_ID,
      'x-archway-actor-id': 'founder_admin',
      'x-archway-role': 'admin',
      ...extra,
    });

    async function callMcp(method, params, id = 1) {
      const res = await app.fetch(
        new Request('http://local/v1/mcp', {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        }),
      );
      assert.equal(res.status, 200, `MCP HTTP error: ${res.status}`);
      return res.json();
    }

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      events = new FixtureEvents();
      serverPool = createCrmPool(ADMIN_URL, { max: 2 });
      serverPool.on('error', () => {});
      await serverPool.query(`CREATE DATABASE ${scratchDb}`);

      const url = new URL(ADMIN_URL);
      url.pathname = `/${scratchDb}`;
      adminPool = createCrmPool(url.toString(), { max: 4 });
      adminPool.on('error', () => {});
      await applyCrmMigrations(adminPool, { appRole, appPassword });

      const appUrl = new URL(url.toString());
      appUrl.username = appRole;
      appUrl.password = appPassword;
      appPool = createCrmPool(appUrl.toString(), { max: 8 });
      appPool.on('error', () => {});
      await assertNonPrivilegedRuntimeRole(appPool);

      repo = new CrmRepository(appPool);
      const pack = JSON.parse(
        readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
      );
      await repo.applyConfigPack(
        { orgId: ORG_ID, actorId: 'founder_admin', actorKind: 'person', sourceKind: 'api', role: 'admin' },
        pack,
        { dryRun: false },
      );

      app = createCrmApp({
        repo,
        events,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway.example',
        replyToDomain: 'inbound.archway.example',
        replySigningSecret: 'r5_mcp_oa_reply_secret_32_bytes_min_012345',
        portalSigningSecret: 'r5_mcp_oa_portal_secret_32_bytes_min_012345',
        auth: { standaloneToken: TOKEN, defaultOrgId: ORG_ID },
      }).app;
      await events.settleHooks().catch(() => {});
    });

    afterEach(async () => {
      await events?.settleHooks().catch(() => {});
    });

    after(async () => {
      await events?.settleHooks().catch(() => {});
      await appPool?.end().catch(() => {});
      await adminPool?.end().catch(() => {});
      if (serverPool) {
        await serverPool.query(`DROP DATABASE IF EXISTS ${scratchDb} WITH (FORCE)`).catch(() => {});
        await serverPool.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
        await serverPool.end().catch(() => {});
      }
    });

    it('4.1: traverses 225 deals (>200) across MCP crm_query_records with sort ties, NULLS LAST tails, compact/fields projection, and custom object indexed sorts with zero duplicates or skips', async () => {
      // Seed 225 deals directly via one batched org-scoped INSERT:
      // - amount_cents: 60 deals tied at 90000, 60 tied at 50000, 105 distinct (tests ties across page boundaries!)
      // - close_date (nullable): 60 tied at 2027-06-15, 150 distinct dates, 15 NULL (tests NULLS LAST tails split across page boundaries!)
      const TOTAL_DEALS = 225;
      const expectedIds = new Set();
      await withOrgTx(appPool, ORG_ID, async (client) => {
        const titles = [];
        const amounts = [];
        const closeDates = [];
        for (let i = 0; i < TOTAL_DEALS; i += 1) {
          titles.push(`Cursor Deal ${String(i + 1).padStart(3, '0')}`);
          if (i < 60) amounts.push(90000);
          else if (i < 120) amounts.push(50000);
          else amounts.push(40000 - (i - 120) * 100);

          if (i < 60) {
            closeDates.push('2027-06-15');
          } else if (i < 210) {
            const d = new Date(Date.UTC(2027, 0, 1 + (i - 60)));
            closeDates.push(d.toISOString().slice(0, 10));
          } else {
            closeDates.push(null);
          }
        }
        const inserted = await client.query(
          `INSERT INTO public.crm_deals
            (org_id, title, pipeline_slug, stage_slug, status, amount_cents, close_date, currency, probability_bps, owner_id)
           SELECT $1, t, 'sales', 'discovery', 'open', a, cd, 'USD', 3000, 'founder_admin'
           FROM unnest($2::text[], $3::bigint[], $4::date[]) AS u(t, a, cd)
           RETURNING id`,
          [ORG_ID, titles, amounts, closeDates],
        );
        for (const r of inserted.rows) expectedIds.add(String(r.id));
      });
      assert.equal(expectedIds.size, TOTAL_DEALS);

      // Helper to traverse all pages via real HTTP /mcp tools/call crm_query_records
      async function traverseAll(extraArgs) {
        const collected = [];
        const seen = new Set();
        let cursor = null;
        let pages = 0;
        while (pages < 40) {
          pages += 1;
          const rpc = await callMcp(
            'tools/call',
            {
              name: 'crm_query_records',
              arguments: {
                object: 'deal',
                ...extraArgs,
                ...(cursor !== null ? { cursor } : {}),
              },
            },
            pages,
          );
          assert.equal(rpc.result.isError, undefined, `page ${pages} failed: ${JSON.stringify(rpc.result)}`);
          const out = rpc.result.structuredContent;
          for (const row of out.rows) {
            const id = String(row.id);
            assert.equal(seen.has(id), false, `duplicate record ${id} returned on page ${pages}`);
            seen.add(id);
            collected.push(row);
          }
          cursor = out.nextCursor;
          if (!cursor) break;
        }
        return { collected, seen, pages };
      }

      // 1. DESC amount_cents traversal (limit=50 -> 5 pages: 50, 50, 50, 50, 25; splits 90k & 50k tie blocks)
      const descAmountRun = await traverseAll({ sort: { field: 'amount_cents', dir: 'desc' }, limit: 50 });
      assert.equal(descAmountRun.pages, 5);
      assert.equal(descAmountRun.collected.length, TOTAL_DEALS);
      assert.deepEqual(descAmountRun.seen, expectedIds);
      for (let i = 1; i < TOTAL_DEALS; i += 1) {
        assert.ok(
          Number(descAmountRun.collected[i - 1].amount_cents) >= Number(descAmountRun.collected[i].amount_cents),
          `DESC amount_cents sort violation at index ${i}`,
        );
      }

      // 2. DESC close_date traversal with limit=20 (12 pages; splits 60-row date ties AND splits the 15-row NULL tail across pages 11 and 12!)
      const descDateRun = await traverseAll({ sort: { field: 'close_date', dir: 'desc' }, limit: 20, compact: true });
      assert.equal(descDateRun.pages, 12);
      assert.equal(descDateRun.collected.length, TOTAL_DEALS);
      assert.deepEqual(descDateRun.seen, expectedIds);
      for (let i = 0; i < 210; i += 1) {
        assert.notEqual(descDateRun.collected[i].close_date, null, `row ${i} should have non-null close_date`);
        if (i > 0) {
          assert.ok(
            String(descDateRun.collected[i - 1].close_date) >= String(descDateRun.collected[i].close_date),
            `DESC close_date sort violation at index ${i}`,
          );
        }
      }
      for (let i = 210; i < TOTAL_DEALS; i += 1) {
        assert.equal(descDateRun.collected[i].close_date, null, `row ${i} should be NULLS LAST`);
      }

      // 3. ASC close_date traversal with limit=20 (verifies NULLS LAST in ASC mode too!)
      const ascDateRun = await traverseAll({ sort: { field: 'close_date', dir: 'asc' }, limit: 20, compact: true });
      assert.equal(ascDateRun.pages, 12);
      assert.equal(ascDateRun.collected.length, TOTAL_DEALS);
      assert.deepEqual(ascDateRun.seen, expectedIds);
      for (let i = 0; i < 210; i += 1) {
        assert.notEqual(ascDateRun.collected[i].close_date, null);
        if (i > 0) {
          assert.ok(
            String(ascDateRun.collected[i - 1].close_date) <= String(ascDateRun.collected[i].close_date),
            `ASC close_date sort violation at index ${i}`,
          );
        }
      }
      for (let i = 210; i < TOTAL_DEALS; i += 1) {
        assert.equal(ascDateRun.collected[i].close_date, null);
      }

      // 4. fields projection traversal
      const fieldsRun = await traverseAll({
        sort: { field: 'amount_cents', dir: 'desc' },
        limit: 75,
        fields: ['title', 'amount_cents'],
      });
      assert.equal(fieldsRun.collected.length, TOTAL_DEALS);
      assert.deepEqual(fieldsRun.seen, expectedIds);
      assert.deepEqual(Object.keys(fieldsRun.collected[0]).sort(), ['amount_cents', 'id', 'title']);

      // 4. Custom object `subscription` traversal with indexed custom field `mrr_cents`, ties & NULLS LAST
      const customActor = {
        orgId: ORG_ID,
        actorId: 'founder_admin',
        actorKind: 'person',
        sourceKind: 'api',
        role: 'admin',
      };
      const customIds = new Set();
      const seatValues = [500, 500, 500, 500, 250, 250, 100, null, null, null, null];
      for (let i = 0; i < seatValues.length; i += 1) {
        const rec = await repo.createRecord(customActor, 'workspace_deployment', {
          display_name: `Deployment ${i + 1}`,
          deployment_code: `DEP-${String(i + 1).padStart(3, '0')}`,
          ...(seatValues[i] !== null ? { seat_capacity: seatValues[i] } : {}),
          environment_tier: i % 2 === 0 ? 'growth' : 'enterprise',
        });
        customIds.add(String(rec.id));
      }

      const customSeen = new Set();
      const customCollected = [];
      let customCursor = null;
      let customPages = 0;
      while (customPages < 10) {
        customPages += 1;
        const rpc = await callMcp(
          'tools/call',
          {
            name: 'crm_query_records',
            arguments: {
              object: 'workspace_deployment',
              sort: { field: 'seat_capacity', dir: 'desc' },
              limit: 3,
              ...(customCursor !== null ? { cursor: customCursor } : {}),
            },
          },
          100 + customPages,
        );
        assert.equal(rpc.result.isError, undefined, `custom page ${customPages} failed: ${JSON.stringify(rpc.result)}`);
        const out = rpc.result.structuredContent;
        for (const row of out.rows) {
          const id = String(row.id);
          assert.equal(customSeen.has(id), false, `duplicate custom record ${id}`);
          customSeen.add(id);
          customCollected.push(row);
        }
        customCursor = out.nextCursor;
        if (!customCursor) break;
      }
      assert.equal(customPages, 4);
      assert.equal(customCollected.length, seatValues.length);
      assert.deepEqual(customSeen, customIds);
      // Last 4 custom rows must be NULLS LAST
      for (let i = seatValues.length - 4; i < seatValues.length; i += 1) {
        const seats = customCollected[i].values_json?.seat_capacity ?? customCollected[i].seat_capacity ?? null;
        assert.equal(seats, null, `custom row ${i} should have null seat_capacity`);
      }

      // 5. Also validate live REST POST /v1/objects/deal/query nextCursor against OpenAPI ListEnvelope!
      const q1Res = await app.fetch(
        new Request('http://local/v1/objects/deal/query', {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({ sort: { field: 'amount_cents', dir: 'desc' }, limit: 2 }),
        }),
      );
      assert.equal(q1Res.status, 200);
      const q1Body = await q1Res.json();
      assertMatchesOpenApi(spec, 'POST', '/v1/objects/{slug}/query', 200, q1Body);
      assert.equal(typeof q1Body.nextCursor, 'object');
      assert.ok(q1Body.nextCursor && typeof q1Body.nextCursor.record_id === 'string');

      const q2Res = await app.fetch(
        new Request('http://local/v1/objects/deal/query', {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({
            sort: { field: 'amount_cents', dir: 'desc' },
            limit: 2,
            cursor: q1Body.nextCursor,
          }),
        }),
      );
      assert.equal(q2Res.status, 200);
      const q2Body = await q2Res.json();
      assertMatchesOpenApi(spec, 'POST', '/v1/objects/{slug}/query', 200, q2Body);
      assert.notEqual(q2Body.rows[0].id, q1Body.rows[0].id);
      assert.notEqual(q2Body.rows[0].id, q1Body.rows[1].id);
    });

    it('4.2: executes live MCP tools (including crm_enroll_cadence) using payloads matching live tools/list inputSchemas', async () => {
      const listRpc = await callMcp('tools/list', {}, 200);
      const tools = listRpc.result.tools;
      assert.equal(tools.length, 104);
      const enrollTool = tools.find((t) => t.name === 'crm_enroll_cadence');
      assert.deepEqual([...enrollTool.inputSchema.required].sort(), [
        'cadence_slug',
        'mailbox_id',
        'person_id',
        'steps',
      ]);

      // Seed a person + mailbox so crm_enroll_cadence succeeds end-to-end in live PG18
      const personRes = await app.fetch(
        new Request('http://local/v1/objects/person/records', {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({
            first_name: 'Elena',
            last_name: 'Vance',
            primary_email: 'elena@cadence-parity.example',
            consent_state: 'granted',
          }),
        }),
      );
      assert.equal(personRes.status, 201);
      const person = (await personRes.json()).record;

      const mbRes = await app.fetch(
        new Request('http://local/v1/mailboxes', {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({
            email_address: 'founder@cadence-parity.example',
            provider: 'gmail',
            connect_binding_ref: 'connect:google-workspace/founder',
            privacy_tier: 'full_content',
          }),
        }),
      );
      assert.equal(mbRes.status, 201);
      const mailbox = (await mbRes.json()).mailbox;

      const enrollRpc = await callMcp(
        'tools/call',
        {
          name: 'crm_enroll_cadence',
          arguments: {
            cadence_slug: 'post_demo_checkin',
            mailbox_id: mailbox.id,
            person_id: person.id,
            steps: [
              {
                delay_hours: 0,
                subject: 'Follow-up after demo',
                body_text: 'Hi Elena, sharing the recap.',
                requires_approval: true,
              },
            ],
          },
        },
        201,
      );
      assert.equal(enrollRpc.result.isError, undefined, JSON.stringify(enrollRpc.result));
      assert.ok(enrollRpc.result.structuredContent.run?.id);

      // Also exercise crm_run_custom_analytics with newly exposed win_rate metric
      const analyticsRpc = await callMcp(
        'tools/call',
        {
          name: 'crm_run_custom_analytics',
          arguments: { object_slug: 'deal', metric: 'win_rate', group_by: 'stage_slug', limit: 10 },
        },
        202,
      );
      assert.equal(analyticsRpc.result.isError, undefined, JSON.stringify(analyticsRpc.result));
    });

    it('4.2b: proves real parameter forwarding through apps/api MCP wiring in live PG18 (classify reply threading, enrich_batch overwrite, sequence A/B persistence, ask_v2 stream omission, email template slug pattern)', async () => {
      const listRpc = await callMcp('tools/list', {}, 250);
      const byName = new Map(listRpc.result.tools.map((t) => [t.name, t]));

      // 1. crm_ask_v2 must NOT advertise stream on live tools/list
      const askTool = byName.get('crm_ask_v2');
      assert.ok(askTool, 'crm_ask_v2 missing from live tools/list');
      assert.equal(Object.hasOwn(askTool.inputSchema.properties, 'stream'), false);

      // 2. crm_manage_sequence_templates must advertise subject_b/body_template_b and NOT ab_variant
      const seqTool = byName.get('crm_manage_sequence_templates');
      assert.ok(seqTool, 'crm_manage_sequence_templates missing from live tools/list');
      assert.equal(Object.hasOwn(seqTool.inputSchema.properties.steps.items.properties, 'ab_variant'), false);
      assert.ok(seqTool.inputSchema.properties.steps.items.properties.subject_b);
      assert.ok(seqTool.inputSchema.properties.steps.items.properties.body_template_b);
      const seqUpsert = seqTool.inputSchema.oneOf.find((b) => b.properties?.action?.const === 'upsert');
      assert.equal(Object.hasOwn(seqUpsert.properties.steps.items.properties, 'ab_variant'), false);
      assert.ok(seqUpsert.properties.steps.items.properties.subject_b);
      assert.ok(seqUpsert.properties.steps.items.properties.body_template_b);

      // 3. crm_manage_email_templates render/delete slug pattern parity
      const emailTplTool = byName.get('crm_manage_email_templates');
      const renderBranch = emailTplTool.inputSchema.oneOf.find((b) => b.properties?.action?.const === 'render');
      const deleteBranch = emailTplTool.inputSchema.oneOf.find((b) => b.properties?.action?.const === 'delete');
      assert.equal(renderBranch.properties.slug.pattern, '^[a-z][a-z0-9_]{1,62}$');
      assert.equal(deleteBranch.properties.slug.pattern, '^[a-z][a-z0-9_]{1,62}$');

      // 4. crm_classify_reply_intent forwards thread_id & external_message_id through apps/api -> processInboundReplyIntent -> PG18 proposal payload
      const replyPersonRes = await app.fetch(
        new Request('http://local/v1/objects/person/records', {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({
            first_name: 'Marcus',
            last_name: 'Lin',
            primary_email: 'marcus@reply-forward.example',
            consent_state: 'granted',
          }),
        }),
      );
      assert.equal(replyPersonRes.status, 201);
      const replyPerson = (await replyPersonRes.json()).record;

      const replyDealRes = await app.fetch(
        new Request('http://local/v1/objects/deal/records', {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({
            title: 'Reply Forwarding Deal',
            pipeline_slug: 'sales',
            stage_slug: 'proposal',
            amount_cents: 450000,
            currency: 'USD',
          }),
        }),
      );
      assert.equal(replyDealRes.status, 201);
      const replyDeal = (await replyDealRes.json()).record;

      const classifyRpc = await callMcp(
        'tools/call',
        {
          name: 'crm_classify_reply_intent',
          arguments: {
            from_email: 'marcus@reply-forward.example',
            subject: 'Re: Final MSA & Order Form',
            body_text: 'We are ready to sign today. Please send the final contract over.',
            deal_id: replyDeal.id,
            person_id: replyPerson.id,
            thread_id: 'thr_live_pg_forward_94',
            external_message_id: '<msg-live-pg-94@reply-forward.example>',
          },
        },
        251,
      );
      assert.equal(classifyRpc.result.isError, undefined, JSON.stringify(classifyRpc.result));
      const createdProposal = classifyRpc.result.structuredContent.proposal;
      assert.ok(createdProposal, 'expected persisted agent proposal');
      assert.equal(createdProposal.payload_json.thread_id, 'thr_live_pg_forward_94');
      assert.equal(createdProposal.payload_json.external_message_id, '<msg-live-pg-94@reply-forward.example>');

      const proposalsRes = await app.fetch(
        new Request('http://local/v1/agent-proposals?status=pending&limit=20', { headers: headers() }),
      );
      assert.equal(proposalsRes.status, 200);
      const persistedProposal = (await proposalsRes.json()).proposals.find((p) => p.id === createdProposal.id);
      assert.ok(persistedProposal, 'created proposal must persist in PG18');
      assert.equal(persistedProposal.payload_json.thread_id, 'thr_live_pg_forward_94');
      assert.equal(persistedProposal.payload_json.external_message_id, '<msg-live-pg-94@reply-forward.example>');

      // 5. crm_manage_sequence_templates persists ab_enabled + subject_b + body_template_b in live PG18
      const seqUpsertRpc = await callMcp(
        'tools/call',
        {
          name: 'crm_manage_sequence_templates',
          arguments: {
            action: 'upsert',
            slug: 'ab_forward_live_seq',
            name: 'A/B Forward Live Sequence',
            ab_enabled: true,
            steps: [
              {
                delay_days: 0,
                subject: 'Intro A for {{company_name}}',
                body_template: 'Hi {{first_name}}, variant A body.',
                subject_b: 'Intro B for {{company_name}}',
                body_template_b: 'Hi {{first_name}}, variant B body.',
              },
            ],
          },
        },
        252,
      );
      assert.equal(seqUpsertRpc.result.isError, undefined, JSON.stringify(seqUpsertRpc.result));
      assert.equal(seqUpsertRpc.result.structuredContent.template.ab_enabled, true);
      assert.equal(seqUpsertRpc.result.structuredContent.template.steps_json[0].subject_b, 'Intro B for {{company_name}}');
      assert.equal(
        seqUpsertRpc.result.structuredContent.template.steps_json[0].body_template_b,
        'Hi {{first_name}}, variant B body.',
      );

      const seqListRpc = await callMcp(
        'tools/call',
        { name: 'crm_manage_sequence_templates', arguments: { action: 'list' } },
        253,
      );
      assert.equal(seqListRpc.result.isError, undefined, JSON.stringify(seqListRpc.result));
      const persistedSeq = seqListRpc.result.structuredContent.templates.find((t) => t.slug === 'ab_forward_live_seq');
      assert.ok(persistedSeq, 'sequence template must persist in PG18');
      assert.equal(persistedSeq.ab_enabled, true);
      assert.equal(persistedSeq.steps_json[0].subject_b, 'Intro B for {{company_name}}');
      assert.equal(persistedSeq.steps_json[0].body_template_b, 'Hi {{first_name}}, variant B body.');

      // 6. crm_enrich_batch forwards overwrite through apps/api -> runBatchEnrichment -> PG18 record update
      const enrichApp = createCrmApp({
        repo,
        events,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway.example',
        replyToDomain: 'inbound.archway.example',
        replySigningSecret: 'r5_mcp_oa_reply_secret_32_bytes_min_012345',
        portalSigningSecret: 'r5_mcp_oa_portal_secret_32_bytes_min_012345',
        ai: {
          provider: 'openai_compatible',
          model: 'test-overwrite-model',
          configured: true,
          completeJson: async () => ({
            provider: 'openai_compatible',
            model: 'test-overwrite-model',
            latencyMs: 1,
            json: {
              industry: 'Quantum Logistics',
              segment: 'Enterprise',
              summary: 'Enriched by deterministic test AI client.',
              buying_committee_hints: ['Engage VP Supply Chain'],
            },
          }),
        },
        ledger: {
          propose: async () => ({
            status: 'approved',
            actionId: `act_enrich_${randomUUID()}`,
            warrantToken: `war_v1_enrich_${randomUUID()}`,
          }),
          verifyWarrant: async (token) => ({
            valid: true,
            actionId: `act_enrich_${randomUUID()}`,
            warrantToken: token,
          }),
          complete: async () => ({ receiptId: `rcpt_${randomUUID()}`, status: 'succeeded' }),
        },
        auth: { standaloneToken: TOKEN, defaultOrgId: ORG_ID },
      }).app;

      const callEnrichMcp = async (params, id) => {
        const res = await enrichApp.fetch(
          new Request('http://local/v1/mcp', {
            method: 'POST',
            headers: headers(),
            body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params }),
          }),
        );
        assert.equal(res.status, 200);
        return res.json();
      };

      // Lock enrichment policy to deterministic-only so no live DNS/HTTP calls occur
      const policyRpc = await callEnrichMcp(
        {
          name: 'crm_manage_enrichment_policy',
          arguments: { action: 'update', policy: { provider_order: ['deterministic'], providers_config: {} } },
        },
        254,
      );
      assert.equal(policyRpc.result.isError, undefined, JSON.stringify(policyRpc.result));

      const companyRes = await enrichApp.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({
            name: 'Overwrite Proof Logistics',
            domain: 'overwrite-proof.example',
            industry: 'Legacy Manufacturing',
          }),
        }),
      );
      assert.equal(companyRes.status, 201);
      const company = (await companyRes.json()).record;

      // overwrite: false must preserve the existing industry value
      const noOverwriteRpc = await callEnrichMcp(
        {
          name: 'crm_enrich_batch',
          arguments: {
            object_slug: 'company',
            record_ids: [company.id],
            apply_fields: true,
            overwrite: false,
          },
        },
        255,
      );
      assert.equal(noOverwriteRpc.result.isError, undefined, JSON.stringify(noOverwriteRpc.result));
      assert.equal(noOverwriteRpc.result.structuredContent.succeeded, 1);

      const afterNoOverwrite = await (
        await enrichApp.fetch(new Request(`http://local/v1/objects/company/records/${company.id}`, { headers: headers() }))
      ).json();
      assert.equal(afterNoOverwrite.record.industry, 'Legacy Manufacturing');

      // overwrite: true must propagate through apps/api -> runBatchEnrichment and overwrite industry in PG18
      const overwriteRpc = await callEnrichMcp(
        {
          name: 'crm_enrich_batch',
          arguments: {
            object_slug: 'company',
            record_ids: [company.id],
            apply_fields: true,
            overwrite: true,
          },
        },
        256,
      );
      assert.equal(overwriteRpc.result.isError, undefined, JSON.stringify(overwriteRpc.result));
      assert.equal(overwriteRpc.result.structuredContent.succeeded, 1);

      const afterOverwrite = await (
        await enrichApp.fetch(new Request(`http://local/v1/objects/company/records/${company.id}`, { headers: headers() }))
      ).json();
      assert.equal(afterOverwrite.record.industry, 'Quantum Logistics');
    });

    it('4.4: sends real OpenAPI-documented query parameters (including pipeline & stage delete migrations) against live PG18 and validates responses against OpenAPI schemas', async () => {
      // Create two custom pipelines so we can test stage delete + pipeline delete with real deal migration
      const createAlpha = await app.fetch(
        new Request('http://local/v1/pipelines', {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({
            slug: 'alpha_mig',
            name: 'Alpha Migration Pipe',
            currency: 'USD',
            stages: [
              { slug: 'alpha_one', name: 'Alpha One', position: 0, probability_bps: 2000, stage_category: 'open' },
              { slug: 'alpha_two', name: 'Alpha Two', position: 1, probability_bps: 5000, stage_category: 'open' },
              { slug: 'alpha_won', name: 'Alpha Won', position: 2, probability_bps: 10000, stage_category: 'won' },
            ],
          }),
        }),
      );
      assert.equal(createAlpha.status, 201);
      assertMatchesOpenApi(spec, 'POST', '/v1/pipelines', 201, await createAlpha.json());

      const createBeta = await app.fetch(
        new Request('http://local/v1/pipelines', {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({
            slug: 'beta_dest',
            name: 'Beta Destination Pipe',
            currency: 'USD',
            stages: [
              { slug: 'beta_intake', name: 'Beta Intake', position: 0, probability_bps: 2500, stage_category: 'open' },
              { slug: 'beta_target', name: 'Beta Target', position: 1, probability_bps: 6000, stage_category: 'open' },
            ],
          }),
        }),
      );
      assert.equal(createBeta.status, 201);
      assertMatchesOpenApi(spec, 'POST', '/v1/pipelines', 201, await createBeta.json());

      // Seed a deal inside alpha_mig / alpha_one
      const dealRes = await app.fetch(
        new Request('http://local/v1/objects/deal/records', {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({
            title: 'Pipeline Migration Proof Deal',
            pipeline_slug: 'alpha_mig',
            stage_slug: 'alpha_one',
            amount_cents: 1200000,
            currency: 'USD',
          }),
        }),
      );
      assert.equal(dealRes.status, 201);
      const deal = (await dealRes.json()).record;

      // 1. GET /v1/pipelines?include_archived=true
      const listPipesRes = await app.fetch(
        new Request('http://local/v1/pipelines?include_archived=true', { headers: headers() }),
      );
      assert.equal(listPipesRes.status, 200);
      assertMatchesOpenApi(spec, 'GET', '/v1/pipelines', 200, await listPipesRes.json());

      // 2. DELETE /v1/pipelines/alpha_mig/stages/alpha_one?dry_run=true&migrate_to_stage_slug=alpha_two
      const stageDryRes = await app.fetch(
        new Request(
          'http://local/v1/pipelines/alpha_mig/stages/alpha_one?dry_run=true&migrate_to_stage_slug=alpha_two',
          { method: 'DELETE', headers: headers() },
        ),
      );
      assert.equal(stageDryRes.status, 200);
      const stageDryBody = await stageDryRes.json();
      assertMatchesOpenApi(spec, 'DELETE', '/v1/pipelines/{slug}/stages/{stageSlug}', 200, stageDryBody);
      assert.equal(stageDryBody.dry_run, true);
      assert.equal(stageDryBody.affected_deals, 1);
      assert.equal(stageDryBody.migrate_to_stage_slug, 'alpha_two');

      // 3. Real DELETE stage using documented query parameter migrate_to_stage_slug=alpha_two
      const stageDelRes = await app.fetch(
        new Request(
          'http://local/v1/pipelines/alpha_mig/stages/alpha_one?migrate_to_stage_slug=alpha_two',
          { method: 'DELETE', headers: headers() },
        ),
      );
      assert.equal(stageDelRes.status, 200);
      const stageDelBody = await stageDelRes.json();
      assertMatchesOpenApi(spec, 'DELETE', '/v1/pipelines/{slug}/stages/{stageSlug}', 200, stageDelBody);
      assert.equal(stageDelBody.migrated_deals, 1);

      // Verify deal moved to alpha_two in live PG18
      const afterStageMove = await (
        await app.fetch(new Request(`http://local/v1/objects/deal/records/${deal.id}`, { headers: headers() }))
      ).json();
      assert.equal(afterStageMove.record.stage_slug, 'alpha_two');

      // 4. DELETE /v1/pipelines/alpha_mig?dry_run=true&mode=delete&migrate_to_pipeline_slug=beta_dest&migrate_to_stage_slug=beta_target
      const pipeDryRes = await app.fetch(
        new Request(
          'http://local/v1/pipelines/alpha_mig?dry_run=true&mode=delete&migrate_to_pipeline_slug=beta_dest&migrate_to_stage_slug=beta_target',
          { method: 'DELETE', headers: headers() },
        ),
      );
      assert.equal(pipeDryRes.status, 200);
      const pipeDryBody = await pipeDryRes.json();
      assertMatchesOpenApi(spec, 'DELETE', '/v1/pipelines/{slug}', 200, pipeDryBody);
      assert.equal(pipeDryBody.dry_run, true);
      assert.equal(pipeDryBody.affected_deals, 1);
      assert.equal(pipeDryBody.migrate_to_pipeline_slug, 'beta_dest');
      assert.equal(pipeDryBody.migrate_to_stage_slug, 'beta_target');

      // 5. Real DELETE pipeline using documented migrate_to_pipeline_slug AND migrate_to_stage_slug
      const pipeDelRes = await app.fetch(
        new Request(
          'http://local/v1/pipelines/alpha_mig?mode=delete&migrate_to_pipeline_slug=beta_dest&migrate_to_stage_slug=beta_target',
          { method: 'DELETE', headers: headers() },
        ),
      );
      assert.equal(pipeDelRes.status, 200);
      const pipeDelBody = await pipeDelRes.json();
      assertMatchesOpenApi(spec, 'DELETE', '/v1/pipelines/{slug}', 200, pipeDelBody);
      assert.equal(pipeDelBody.deleted, true);
      assert.equal(pipeDelBody.migrated_deals, 1);

      // Verify deal actually landed in beta_dest / beta_target in live PG18!
      const afterPipeMove = await (
        await app.fetch(new Request(`http://local/v1/objects/deal/records/${deal.id}`, { headers: headers() }))
      ).json();
      assert.equal(afterPipeMove.record.pipeline_slug, 'beta_dest');
      assert.equal(afterPipeMove.record.stage_slug, 'beta_target');

      // 6. Exercise additional repaired query-parameter routes & repaired 201 status codes against live PG18
      const liveGetChecks = [
        ['/v1/forecast', `/v1/forecast?pipeline=beta_dest&currency=USD`],
        ['/v1/analytics/attribution', '/v1/analytics/attribution?currency=USD'],
        ['/v1/analytics/revenue', '/v1/analytics/revenue'],
        ['/v1/analytics/threading-gaps', '/v1/analytics/threading-gaps?min_amount_cents=100000'],
        ['/v1/reports/bootstrap', '/v1/reports/bootstrap?currency=USD'],
        ['/v1/views', '/v1/views?object_slug=deal'],
        ['/v1/objects/{slug}/records/{id}/360', `/v1/objects/deal/records/${deal.id}/360?compact=true`],
        ['/v1/portals/tokens', '/v1/portals/tokens?kind=lead_form'],
        ['/v1/memory', `/v1/memory?object_slug=deal&record_id=${deal.id}&limit=5`],
        ['/v1/agents/leases', '/v1/agents/leases?object_slug=deal'],
        ['/v1/agents/runs', '/v1/agents/runs?limit=5'],
        ['/v1/notifications', '/v1/notifications?unread_only=true&limit=5'],
        ['/v1/deleted-items', '/v1/deleted-items?object_slug=deal&limit=5'],
        ['/v1/formula-fields', '/v1/formula-fields?object_slug=deal'],
        ['/v1/admin/territories', '/v1/admin/territories?object_slug=company'],
        ['/v1/intelligence/relationships', '/v1/intelligence/relationships?object_slug=company&limit=10'],
      ];

      for (const [oaPath, liveUrl] of liveGetChecks) {
        const res = await app.fetch(new Request(`http://local${liveUrl}`, { headers: headers() }));
        assert.equal(res.status, 200, `GET ${liveUrl} returned ${res.status}`);
        assertMatchesOpenApi(spec, 'GET', oaPath, 200, await res.json());
      }

      // Repaired 201 status codes
      const composeRes = await app.fetch(
        new Request(`http://local/v1/objects/deal/records/${deal.id}/compose-email`, {
          method: 'POST',
          headers: headers(),
          body: JSON.stringify({
            to_email: 'buyer@openapi-live.example',
            subject: 'Contract check',
            text: 'Verifying 201 response conformance.',
          }),
        }),
      );
      assert.equal(composeRes.status, 201);
      assertMatchesOpenApi(spec, 'POST', '/v1/objects/{slug}/records/{id}/compose-email', 201, await composeRes.json());

      const packRes = await app.fetch(
        new Request('http://local/v1/workspace/starter-packs/saas_gtm/apply', {
          method: 'POST',
          headers: headers(),
        }),
      );
      assert.equal(packRes.status, 201);
      assertMatchesOpenApi(spec, 'POST', '/v1/workspace/starter-packs/{packId}/apply', 201, await packRes.json());
    });
  },
);
