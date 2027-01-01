import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { after, afterEach, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  consumeAgentMutationBudget,
  createCrmPool,
  CrmRepository,
  withOrgReadQuery,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const CLI_BIN = fileURLToPath(new URL('../../../packages/cli/dist/index.js', import.meta.url));

function serveHonoOverHttp(app) {
  return createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
      }
      const rawBody = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(', '));
      }
      const webReq = new Request(`http://127.0.0.1${req.url ?? '/'}`, {
        method: req.method ?? 'GET',
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : rawBody,
      });
      const webRes = await app.fetch(webReq);
      res.statusCode = webRes.status;
      webRes.headers.forEach((value, key) => {
        res.setHeader(key, value);
      });
      const buf = Buffer.from(await webRes.arrayBuffer());
      res.end(buf);
    } catch (err) {
      res.statusCode = 500;
      res.end(err instanceof Error ? err.message : String(err));
    }
  });
}

describe(
  'R3 S5-B & S5-C Live PG18: MCP 2025-06-18 HTTP/stdio compliance and durable multi-instance PostgreSQL agent mutation budgets',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    const suffix = randomBytes(4).toString('hex');
    const scratchDb = `crm_r3_mcp_budget_${suffix}`;
    const appRole = `crm_r3_mcp_app_${suffix}`;
    const appPassword = `r3_mcp_budget_pw_${randomUUID()}`;
    const TOKEN = `r3_mcp_admin_${suffix}`;
    const ORG_A = `org_r3_mcp_a_${suffix}`;
    const ORG_B = `org_r3_mcp_b_${suffix}`;

    let serverPool;
    let adminPool;
    let appPool;
    let repo;
    let events;

    const makeApi = () =>
      createCrmApp({
        repo,
        events,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway.example',
        replyToDomain: 'inbound.archway.example',
        replySigningSecret: 'r3_mcp_budget_reply_secret_32_bytes_min_0123',
        portalSigningSecret: 'r3_mcp_budget_portal_secret_32_bytes_min_0123',
        auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
      }).app;

    const adminHeaders = (orgId = ORG_A) => ({
      authorization: `Bearer ${TOKEN}`,
      'content-type': 'application/json',
      'x-archway-org-id': orgId,
      'x-archway-actor-id': 'founder_admin',
      'x-archway-role': 'admin',
    });

    before(async () => {
      if (!ADMIN_URL) {
        throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      }
      events = new FixtureEvents();
      serverPool = createCrmPool(ADMIN_URL);
      serverPool.on('error', () => {});
      await serverPool.query(`CREATE DATABASE ${scratchDb}`);

      const url = new URL(ADMIN_URL);
      url.pathname = `/${scratchDb}`;
      adminPool = createCrmPool(url.toString());
      adminPool.on('error', () => {});
      await applyCrmMigrations(adminPool, { appRole, appPassword });

      const appUrl = new URL(url.toString());
      appUrl.username = appRole;
      appUrl.password = appPassword;
      appPool = createCrmPool(appUrl.toString());
      appPool.on('error', () => {});
      const roleInfo = await assertNonPrivilegedRuntimeRole(appPool);
      assert.equal(roleInfo.role, appRole);

      repo = new CrmRepository(appPool);
      const pack = JSON.parse(
        readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
      );
      for (const orgId of [ORG_A, ORG_B]) {
        await repo.applyConfigPack(
          { orgId, actorId: 'founder_admin', actorKind: 'person', sourceKind: 'api', role: 'admin' },
          pack,
          { dryRun: false },
        );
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
      if (serverPool) {
        await serverPool.query(`DROP DATABASE IF EXISTS ${scratchDb} WITH (FORCE)`).catch(() => {});
        await serverPool.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
        await serverPool.end().catch(() => {});
      }
    });

    it('S5-B: conforms to MCP 2025-06-18 over HTTP Streamable and CLI stdio bridge (initialize, notifications/*, ping, tools/resources/prompts/call)', async () => {
      const app = makeApi();
      const principalRes = await app.fetch(
        new Request('http://local/v1/agents/principals', {
          method: 'POST',
          headers: adminHeaders(ORG_A),
          body: JSON.stringify({
            slug: `mcp_spec_bot_${suffix}`,
            display_name: 'MCP Spec Bot',
            role: 'rep',
            autonomy_rung: 'bounded_autonomous',
            max_mutations_per_hour: 10,
            allowed_tools: ['crm_query_records', 'crm_create_record'],
          }),
        }),
      );
      assert.equal(principalRes.status, 201);
      const agentKey = (await principalRes.json()).api_key;
      const agentHeaders = {
        authorization: `Bearer ${agentKey}`,
        'content-type': 'application/json',
      };

      const postMcp = async (payload) => {
        const res = await app.fetch(
          new Request('http://local/v1/mcp', {
            method: 'POST',
            headers: agentHeaders,
            body: JSON.stringify(payload),
          }),
        );
        const text = await res.text();
        return {
          status: res.status,
          headers: res.headers,
          text,
          json: text ? JSON.parse(text) : null,
        };
      };

      // 1. initialize -> 200 with protocolVersion 2025-06-18, serverInfo, capabilities
      const init = await postMcp({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'spec-test-client', version: '1.0.0' },
        },
      });
      assert.equal(init.status, 200);
      assert.equal(init.json.jsonrpc, '2.0');
      assert.equal(init.json.id, 1);
      assert.equal(init.json.result.protocolVersion, '2025-06-18');
      assert.equal(init.json.result.serverInfo.name, 'archway-crm');
      assert.ok(init.json.result.capabilities.tools);
      assert.ok(init.json.result.capabilities.resources);
      assert.ok(init.json.result.capabilities.prompts);
      assert.equal(init.headers.get('x-agent-mutations-remaining'), '10');

      // 2. notifications/initialized, notifications/cancelled, notifications/roots/list_changed (no id) -> 202 empty body!
      for (const notif of [
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 99, reason: 'client_cancelled' } },
        { jsonrpc: '2.0', method: 'notifications/roots/list_changed' },
      ]) {
        const res = await postMcp(notif);
        assert.equal(res.status, 202, `Expected 202 for ${notif.method}, got ${res.status} (${res.text})`);
        assert.equal(res.text, '', `Expected empty body for ${notif.method}`);
        assert.equal(res.headers.get('x-agent-mutations-remaining'), '10');
      }

      // 3. notifications/initialized WITH an id -> 200 { result: {} } (zero -32601)
      const notifWithId = await postMcp({
        jsonrpc: '2.0',
        id: 'notif-with-id',
        method: 'notifications/initialized',
      });
      assert.equal(notifWithId.status, 200);
      assert.deepEqual(notifWithId.json, { jsonrpc: '2.0', id: 'notif-with-id', result: {} });
      assert.equal(notifWithId.headers.get('x-agent-mutations-remaining'), '10');

      // 4. ping -> 200 { jsonrpc: '2.0', id, result: {} } (does not decrement mutation budget)
      const ping = await postMcp({ jsonrpc: '2.0', id: 'ping-1', method: 'ping' });
      assert.equal(ping.status, 200);
      assert.deepEqual(ping.json, { jsonrpc: '2.0', id: 'ping-1', result: {} });
      assert.equal(ping.headers.get('x-agent-mutations-remaining'), '10');

      // 4b. Invalid JSON-RPC envelope (missing jsonrpc: '2.0') -> 400/-32600; ID-less recognized method -> 202 empty
      const badEnvelope = await postMcp({ id: 1, method: 'ping' });
      assert.equal(badEnvelope.status, 400);
      assert.equal(badEnvelope.json.error.code, -32600);

      const idlessList = await postMcp({ jsonrpc: '2.0', method: 'tools/list' });
      assert.equal(idlessList.status, 202);
      assert.equal(idlessList.text, '');

      // 5. tools/list, resources/list, prompts/list, tools/call (read + write)
      const toolsList = await postMcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      assert.equal(toolsList.status, 200);
      assert.deepEqual(
        toolsList.json.result.tools.map((t) => t.name).sort(),
        ['crm_create_record', 'crm_query_records'],
      );

      const resList = await postMcp({ jsonrpc: '2.0', id: 3, method: 'resources/list' });
      assert.equal(resList.status, 200);
      assert.ok(resList.json.result.resources.length >= 6);

      const promptsList = await postMcp({ jsonrpc: '2.0', id: 4, method: 'prompts/list' });
      assert.equal(promptsList.status, 200);
      assert.ok(promptsList.json.result.prompts.length >= 4);

      const createCall = await postMcp({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'crm_create_record',
          arguments: { object: 'company', data: { name: 'MCP Spec Co', domain: `mcp-spec-${suffix}.example` } },
        },
      });
      assert.equal(createCall.status, 200);
      assert.equal(createCall.json.result.isError, undefined);
      assert.equal(createCall.headers.get('x-agent-mutations-remaining'), '9');

      const queryCall = await postMcp({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'crm_query_records', arguments: { object: 'company', limit: 10 } },
      });
      assert.equal(queryCall.status, 200);
      assert.equal(queryCall.headers.get('x-agent-mutations-remaining'), '9');

      // 6. End-to-end CLI mcp-stdio bridge against the real HTTP server backed by live PG18!
      const server = serveHonoOverHttp(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const apiUrl = `http://127.0.0.1:${server.address().port}`;
      try {
        const runStdio = (lines) =>
          new Promise((resolve) => {
            const child = spawn(
              process.execPath,
              [CLI_BIN, 'mcp-stdio', '--api-url', apiUrl, '--token', agentKey],
              { env: { PATH: process.env.PATH } },
            );
            let stdout = '';
            let stderr = '';
            child.stdout.on('data', (d) => {
              stdout += d.toString();
            });
            child.stderr.on('data', (d) => {
              stderr += d.toString();
            });
            child.on('close', (code) => resolve({ code, stdout, stderr }));
            child.stdin.end(`${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
          });

        // Pure notifications/initialized emits 0 stdout bytes.
        const notifOut = await runStdio([
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'x' } },
        ]);
        assert.equal(notifOut.code, 0, notifOut.stderr);
        assert.equal(notifOut.stdout.length, 0, `Expected 0 stdout bytes, got: ${JSON.stringify(notifOut.stdout)}`);

        // Full lifecycle over stdio: initialize -> notifications/initialized -> ping -> tools/list
        const lifecycleOut = await runStdio([
          { jsonrpc: '2.0', id: 10, method: 'initialize' },
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          { jsonrpc: '2.0', id: 11, method: 'ping' },
          { jsonrpc: '2.0', id: 12, method: 'tools/list' },
        ]);
        assert.equal(lifecycleOut.code, 0, lifecycleOut.stderr);
        const outLines = lifecycleOut.stdout.trim().split('\n').map((l) => JSON.parse(l));
        assert.equal(outLines.length, 3, `Expected exactly 3 response lines (0 for notification), got ${outLines.length}`);
        assert.equal(outLines[0].id, 10);
        assert.equal(outLines[0].result.protocolVersion, '2025-06-18');
        assert.deepEqual(outLines[1], { jsonrpc: '2.0', id: 11, result: {} });
        assert.equal(outLines[2].id, 12);
        assert.equal(outLines[2].result.tools.length, 2);
      } finally {
        server.closeAllConnections?.();
        server.close();
      }
    });

    it('S5-C: enforces ENABLE + FORCE RLS and shares one exact atomic hourly agent mutation budget across two independent API instances and restarts', async () => {
      // 1. Verify FORCE RLS and tenant_isolation on public.crm_agent_mutation_budgets
      const rlsMeta = await adminPool.query(
        `SELECT c.relrowsecurity, c.relforcerowsecurity,
                (SELECT count(*)::int FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_isolation') AS policy_count
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = 'crm_agent_mutation_budgets'`,
      );
      assert.deepEqual(rlsMeta.rows, [
        { relrowsecurity: true, relforcerowsecurity: true, policy_count: 1 },
      ]);

      // 2. Spin up TWO independent createCrmApp() instances sharing the same PostgreSQL 18 DB
      const app1 = makeApi();
      const app2 = makeApi();

      const principalRes = await app1.fetch(
        new Request('http://local/v1/agents/principals', {
          method: 'POST',
          headers: adminHeaders(ORG_A),
          body: JSON.stringify({
            slug: `budget_replica_bot_${suffix}`,
            display_name: 'Shared Budget Bot',
            role: 'rep',
            autonomy_rung: 'bounded_autonomous',
            max_mutations_per_hour: 4,
            allowed_tools: ['crm_query_records', 'crm_create_record'],
          }),
        }),
      );
      assert.equal(principalRes.status, 201);
      const createdPrincipal = await principalRes.json();
      const agentKey = createdPrincipal.api_key;
      const principalId = createdPrincipal.principal.id;
      const agentHeaders = {
        authorization: `Bearer ${agentKey}`,
        'content-type': 'application/json',
      };

      const callCreateOn = (targetApp, idx) =>
        targetApp.fetch(
          new Request('http://local/v1/mcp', {
            method: 'POST',
            headers: agentHeaders,
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: idx,
              method: 'tools/call',
              params: {
                name: 'crm_create_record',
                arguments: {
                  object: 'company',
                  data: {
                    name: `Concurrent Budget Co ${idx}`,
                    domain: `budget-co-${idx}-${suffix}.example`,
                  },
                },
              },
            }),
          }),
        );

      // 3. Fire 8 concurrent mutating requests split evenly across app1 (4) and app2 (4).
      const responses = await Promise.all([
        callCreateOn(app1, 1),
        callCreateOn(app2, 2),
        callCreateOn(app1, 3),
        callCreateOn(app2, 4),
        callCreateOn(app1, 5),
        callCreateOn(app2, 6),
        callCreateOn(app1, 7),
        callCreateOn(app2, 8),
      ]);

      const statuses = responses.map((r) => r.status);
      const okCount = statuses.filter((s) => s === 200).length;
      const limitedResponses = responses.filter((r) => r.status === 429);
      assert.equal(okCount, 4, `Expected exactly 4 allowed mutations across both instances, got statuses=${JSON.stringify(statuses)}`);
      assert.equal(limitedResponses.length, 4, `Expected exactly 4 HTTP 429 responses, got statuses=${JSON.stringify(statuses)}`);

      for (const limited of limitedResponses) {
        assert.equal(limited.headers.get('x-agent-mutations-limit'), '4');
        assert.equal(limited.headers.get('x-agent-mutations-remaining'), '0');
        assert.ok(limited.headers.get('x-agent-mutations-reset'));
        const body = await limited.json();
        assert.equal(body.error.code, 'AGENT_BUDGET_EXCEEDED');
      }

      // Confirm exact DB row count and budget counter in PostgreSQL
      const createdCos = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT count(*)::int AS c FROM public.crm_companies WHERE domain_norm LIKE $1`,
        [`budget-co-%-${suffix}.example`],
      );
      assert.equal(createdCos.rows[0].c, 4);

      const budgetRows = await withOrgReadQuery(
        appPool,
        ORG_A,
        `SELECT principal_id, mutation_count FROM public.crm_agent_mutation_budgets WHERE principal_id = $1`,
        [principalId],
      );
      assert.equal(budgetRows.rows.length, 1);
      assert.equal(budgetRows.rows[0].mutation_count, 4);

      // Verify tenant isolation: unscoped crm_app and ORG_B see ZERO budget rows from ORG_A
      const unscoped = await appPool.query(`SELECT count(*)::int AS c FROM public.crm_agent_mutation_budgets`);
      assert.equal(unscoped.rows[0].c, 0);
      const orgBRead = await withOrgReadQuery(
        appPool,
        ORG_B,
        `SELECT count(*)::int AS c FROM public.crm_agent_mutation_budgets`,
      );
      assert.equal(orgBRead.rows[0].c, 0);

      // 4. Spin up a THIRD fresh createCrmApp() instance (simulating process restart!)
      const app3 = makeApi();
      const postRestartWrite = await callCreateOn(app3, 99);
      assert.equal(postRestartWrite.status, 429);
      assert.equal(postRestartWrite.headers.get('x-agent-mutations-remaining'), '0');
      assert.equal((await postRestartWrite.json()).error.code, 'AGENT_BUDGET_EXCEEDED');

      // Read-only ping & query on app3 still succeed and report remaining = 0
      const postRestartPing = await app3.fetch(
        new Request('http://local/v1/mcp', {
          method: 'POST',
          headers: agentHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', id: 'p-after', method: 'ping' }),
        }),
      );
      assert.equal(postRestartPing.status, 200);
      assert.equal(postRestartPing.headers.get('x-agent-mutations-remaining'), '0');
      assert.deepEqual(await postRestartPing.json(), { jsonrpc: '2.0', id: 'p-after', result: {} });

      // 5. Next UTC hour bucket starts a fresh counter at 1.
      const nextHour = await consumeAgentMutationBudget(
        { pool: appPool, orgId: ORG_A },
        { principalId, maxPerHour: 4, now: Date.now() + 3_600_000 },
      );
      assert.equal(nextHour.allowed, true);
      assert.equal(nextHour.count, 1);
      assert.equal(nextHour.remaining, 3);
    });
  },
);
