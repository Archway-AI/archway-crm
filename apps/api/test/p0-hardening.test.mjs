import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';
import { currentFiscalQuarter } from '@archwayai/crm-db';
import {
  createCrmApp,
  DEV_REPLY_SIGNING_SECRET_FALLBACK,
  resolveApiSecretsFromEnv,
} from '../dist/index.js';

function createBaseRepo(poolOverrides = {}) {
  const configCalls = [];
  const latestConfig = {
    revision: 'cfg_0123456789abcdef',
    content_sha256: 'sha256_abc',
    pack: { schema: 'archway.crm.config.v1', schema_version: '1', pack_slug: 'test_pack', resources: {} },
  };
  return {
    configCalls,
    pool: {
      query: async () => ({ rows: [{ '?column?': 1 }] }),
      connect: async () => ({
        query: async () => ({ rows: [] }),
        release: () => {},
      }),
      ...poolOverrides,
    },
    async getLatestConfig() {
      return latestConfig;
    },
    async applyConfigPack(_actor, pack, opts) {
      configCalls.push({ pack, opts });
      return {
        applied: !opts?.dryRun,
        revision: opts?.dryRun ? latestConfig.revision : 'cfg_fedcba9876543210',
        plan: {
          plan_hash: 'sha256:plan_test',
          dry_run: Boolean(opts?.dryRun),
          from_revision: latestConfig.revision,
          to_revision: 'cfg_fedcba9876543210',
          changes: [],
        },
      };
    },
  };
}

function buildTestApp(repo, extra = {}) {
  return createCrmApp({
    repo,
    mail: { provider: 'sandbox', send: async () => ({ provider: 'sandbox', messageId: 'm_1', replyTo: null }) },
    mailFrom: 'quotes@archway.example',
    replyToDomain: 'inbound.archway.example',
    replySigningSecret: 'test_reply_signing_secret_at_least_32_bytes_long',
    auth: { standaloneToken: 'tok_admin', defaultOrgId: 'org_test' },
    ...extra,
  }).app;
}

describe('P0 fresh-deploy hardening and Estate alignment (API)', () => {
  it('refuses missing, short, or dev-fallback secrets in production and preserves dev fallback outside production', () => {
    const devSecrets = resolveApiSecretsFromEnv({ NODE_ENV: 'development' });
    assert.equal(devSecrets.replySigningSecret, DEV_REPLY_SIGNING_SECRET_FALLBACK);
    assert.equal(devSecrets.commerceWebhookSecret, DEV_REPLY_SIGNING_SECRET_FALLBACK);

    assert.throws(
      () => resolveApiSecretsFromEnv({ NODE_ENV: 'production' }),
      /CRM_REPLY_SIGNING_SECRET is required/,
    );
    assert.throws(
      () => resolveApiSecretsFromEnv({ NODE_ENV: 'production', CRM_REPLY_SIGNING_SECRET: 'short_secret' }),
      /at least 32 bytes/,
    );
    assert.throws(
      () =>
        resolveApiSecretsFromEnv({
          NODE_ENV: 'production',
          CRM_REPLY_SIGNING_SECRET: DEV_REPLY_SIGNING_SECRET_FALLBACK,
        }),
      /at least 32 bytes|development fallback/,
    );

    const strongSecret = 'prod_reply_signing_secret_with_32_plus_bytes_0123';
    assert.throws(
      () =>
        resolveApiSecretsFromEnv({
          NODE_ENV: 'production',
          CRM_REPLY_SIGNING_SECRET: strongSecret,
          CRM_PORTAL_SIGNING_SECRET: 'too_short',
        }),
      /CRM_PORTAL_SIGNING_SECRET/,
    );
    assert.throws(
      () =>
        resolveApiSecretsFromEnv({
          NODE_ENV: 'production',
          CRM_REPLY_SIGNING_SECRET: strongSecret,
          CRM_COMMERCE_WEBHOOK_SECRET: 'too_short',
        }),
      /CRM_COMMERCE_WEBHOOK_SECRET/,
    );

    const okProd = resolveApiSecretsFromEnv({
      NODE_ENV: 'production',
      CRM_REPLY_SIGNING_SECRET: strongSecret,
    });
    assert.equal(okProd.replySigningSecret, strongSecret);
    assert.equal(okProd.commerceWebhookSecret, strongSecret);
    assert.equal(okProd.portalSigningSecret, undefined);
  });

  it('probes the database on GET /readyz and returns 200 on success and 503 on DB outage with cache-control: no-store', async () => {
    const queries = [];
    const healthyRepo = createBaseRepo({
      query: async (sql) => {
        queries.push(sql);
        return { rows: [{ '?column?': 1 }] };
      },
    });
    const healthyApp = buildTestApp(healthyRepo);
    const okRes = await healthyApp.fetch(new Request('http://local/readyz'));
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await okRes.json(), { ok: true, ready: true });
    assert.deepEqual(queries, ['SELECT 1']);

    // Pool without direct .query (connect-only mock harness) remains 100% compatible
    let connectQueried = false;
    let connectReleased = false;
    const connectOnlyRepo = createBaseRepo({
      query: undefined,
      connect: async () => ({
        query: async (sql) => {
          assert.equal(sql, 'SELECT 1');
          connectQueried = true;
          return { rows: [{ '?column?': 1 }] };
        },
        release: () => {
          connectReleased = true;
        },
      }),
    });
    const connectApp = buildTestApp(connectOnlyRepo);
    const connectRes = await connectApp.fetch(new Request('http://local/readyz'));
    assert.equal(connectRes.status, 200);
    assert.equal(connectQueried, true);
    assert.equal(connectReleased, true);

    // Failing DB query returns HTTP 503 { ok: false, ready: false } with no-store
    const brokenRepo = createBaseRepo({
      query: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    const brokenApp = buildTestApp(brokenRepo);
    const failRes = await brokenApp.fetch(new Request('http://local/readyz'));
    assert.equal(failRes.status, 503);
    assert.equal(failRes.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await failRes.json(), { ok: false, ready: false });

    // Injected checkReady returning false also returns 503
    const customCheckApp = buildTestApp(healthyRepo, { checkReady: async () => false });
    const customFailRes = await customCheckApp.fetch(new Request('http://local/readyz'));
    assert.equal(customFailRes.status, 503);
    assert.equal(customFailRes.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await customFailRes.json(), { ok: false, ready: false });
  });

  it('serves Estate-standard /v1/config/export, /v1/config/plan, and /v1/config/apply aliases and blocks non-admins and agents', async () => {
    const repo = createBaseRepo();
    const app = buildTestApp(repo, {
      auth: {
        standaloneToken: 'tok_admin',
        defaultOrgId: 'org_test',
        verifyToken: async (token) => {
          if (token === 'tok_agent') {
            return {
              orgId: 'org_test',
              actorId: 'agent_1',
              actorKind: 'agent',
              sourceKind: 'agent',
              role: 'admin',
              agentPrincipal: {
                id: 'ag_1',
                slug: 'ops-bot',
                autonomyRung: 'bounded_autonomous',
                allowedTools: ['*'],
                maxMutationsPerHour: 100,
                maxAutoDealCents: 0,
              },
            };
          }
          return null;
        },
      },
    });
    const pack = { schema: 'archway.crm.config.v1', schema_version: '1', pack_slug: 'p1', resources: {} };

    // GET /v1/config/export
    const expRes = await app.fetch(
      new Request('http://local/v1/config/export', {
        headers: { authorization: 'Bearer tok_admin' },
      }),
    );
    assert.equal(expRes.status, 200);
    const expJson = await expRes.json();
    assert.equal(expJson.ok, true);
    assert.equal(expJson.revision, 'cfg_0123456789abcdef');
    assert.equal(expJson.pack.pack_slug, 'test_pack');

    // POST /v1/config/plan forces dryRun=true even if caller sends dryRun=false
    const planRes = await app.fetch(
      new Request('http://local/v1/config/plan', {
        method: 'POST',
        headers: { authorization: 'Bearer tok_admin', 'content-type': 'application/json' },
        body: JSON.stringify({ pack, dryRun: false, prune: true }),
      }),
    );
    assert.equal(planRes.status, 200);
    const planJson = await planRes.json();
    assert.equal(planJson.applied, false);
    assert.equal(repo.configCalls.at(-1).opts.dryRun, true);
    assert.equal(repo.configCalls.at(-1).opts.prune, true);

    // POST /v1/config/apply defaults dryRun=false and accepts raw pack or wrapped { pack }
    const applyRes = await app.fetch(
      new Request('http://local/v1/config/apply', {
        method: 'POST',
        headers: { authorization: 'Bearer tok_admin', 'content-type': 'application/json' },
        body: JSON.stringify({ pack, expected_plan_hash: 'sha256:plan_test' }),
      }),
    );
    assert.equal(applyRes.status, 200);
    const applyJson = await applyRes.json();
    assert.equal(applyJson.applied, true);
    assert.equal(repo.configCalls.at(-1).opts.dryRun, false);
    assert.equal(repo.configCalls.at(-1).opts.expectedPlanHash, 'sha256:plan_test');

    // Non-admin role is forbidden
    const repPlan = await app.fetch(
      new Request('http://local/v1/config/plan', {
        method: 'POST',
        headers: {
          authorization: 'Bearer tok_admin',
          'x-archway-role': 'rep',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ pack }),
      }),
    );
    assert.equal(repPlan.status, 403);

    // Agent principals cannot access /v1/config/* admin aliases
    for (const [method, url] of [
      ['GET', 'http://local/v1/config/export'],
      ['POST', 'http://local/v1/config/plan'],
      ['POST', 'http://local/v1/config/apply'],
    ]) {
      const agRes = await app.fetch(
        new Request(url, {
          method,
          headers: { authorization: 'Bearer tok_agent', 'content-type': 'application/json' },
          body: method === 'POST' ? JSON.stringify({ pack }) : undefined,
        }),
      );
      assert.equal(agRes.status, 403);
      const agJson = await agRes.json();
      assert.equal(agJson.error.code, 'AGENT_ADMIN_FORBIDDEN');
    }

    // A '*' entry is not a licence to write through REST.
    const restWrite = await app.fetch(
      new Request('http://local/v1/tasks', {
        method: 'POST',
        headers: { authorization: 'Bearer tok_agent', 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'no' }),
      }),
    );
    assert.equal(restWrite.status, 403);
    assert.equal((await restWrite.json()).error.code, 'AGENT_SCOPED_TO_MCP');
  });

  it('serves /llms.txt at root and advertises MCP protocol version 2025-06-18 in Agent Card', async () => {
    const app = buildTestApp(createBaseRepo());

    const [rootLlms, v1Llms, cardRes] = await Promise.all([
      app.fetch(new Request('http://api.crm.archwayai.com/llms.txt', { headers: { 'x-forwarded-proto': 'https' } })),
      app.fetch(new Request('http://api.crm.archwayai.com/v1/llms.txt', { headers: { 'x-forwarded-proto': 'https' } })),
      app.fetch(new Request('http://api.crm.archwayai.com/.well-known/agent-card.json')),
    ]);

    assert.equal(rootLlms.status, 200);
    assert.match(rootLlms.headers.get('content-type') ?? '', /text\/plain/);
    assert.equal(await rootLlms.text(), await v1Llms.text());

    assert.equal(cardRes.status, 200);
    const card = await cardRes.json();
    assert.equal(card.capabilities.mcp_protocol_version, '2025-06-18');
  });

  it('enforces production token strength, standalone fallback guard, bodyLimit, public IP rate limits, BCC secret, and in-flight idempotency dedupe', async () => {
    const strongSecret = 'prod_reply_signing_secret_with_32_plus_bytes_0123';
    const strongToken = 'prod_standalone_token_with_32_plus_bytes_value_56';
    const strongBcc = 'prod_bcc_forward_secret_with_32_plus_bytes_val_78';

    // 1. ARCHWAY_CRM_TOKEN and CRM_BCC_FORWARD_SECRET strength in production
    assert.throws(
      () =>
        resolveApiSecretsFromEnv({
          NODE_ENV: 'production',
          CRM_REPLY_SIGNING_SECRET: strongSecret,
          ARCHWAY_CRM_TOKEN: 'short_tok',
        }),
      /ARCHWAY_CRM_TOKEN/,
    );
    assert.throws(
      () =>
        resolveApiSecretsFromEnv({
          NODE_ENV: 'production',
          CRM_REPLY_SIGNING_SECRET: strongSecret,
          CRM_BCC_FORWARD_SECRET: 'short_bcc',
        }),
      /CRM_BCC_FORWARD_SECRET/,
    );
    const okProd = resolveApiSecretsFromEnv({
      NODE_ENV: 'production',
      CRM_REPLY_SIGNING_SECRET: strongSecret,
      ARCHWAY_CRM_TOKEN: strongToken,
      CRM_BCC_FORWARD_SECRET: strongBcc,
    });
    assert.equal(okProd.standaloneToken, strongToken);
    assert.equal(okProd.bccForwardSecret, strongBcc);

    // 2. consoleAuth disallows static standaloneToken fallback unless explicitly opted in
    const consoleOnlyApp = buildTestApp(createBaseRepo(), {
      auth: {
        standaloneToken: 'root_fallback_tok',
        defaultOrgId: 'org_test',
        consoleAuth: {
          issuerUrl: 'https://console.example.com',
          resourceUri: 'https://api.example.com',
          jwks: { keys: [] },
        },
      },
    });
    const blockedFallback = await consoleOnlyApp.fetch(
      new Request('http://local/v1/metadata', {
        headers: { authorization: 'Bearer root_fallback_tok' },
      }),
    );
    assert.equal(blockedFallback.status, 401);

    const optInApp = buildTestApp(
      { ...createBaseRepo(), getMetadata: async () => ({ objects: [], relations: [], pipelines: [], views: [], lists: [], teams: [] }) },
      {
        auth: {
          standaloneToken: 'root_fallback_tok',
          allowStandaloneFallback: true,
          defaultOrgId: 'org_test',
          consoleAuth: {
            issuerUrl: 'https://console.example.com',
            resourceUri: 'https://api.example.com',
            jwks: { keys: [] },
          },
        },
      },
    );
    const allowedFallback = await optInApp.fetch(
      new Request('http://local/v1/metadata', {
        headers: { authorization: 'Bearer root_fallback_tok' },
      }),
    );
    assert.equal(allowedFallback.status, 200);

    // 3. Global bodyLimit: 2 MiB default, 5 MiB for CSV bulk / documents
    const limitApp = buildTestApp(createBaseRepo());
    const over2MiB = JSON.stringify({ data: 'x'.repeat(2 * 1024 * 1024 + 1024) });
    const tooBigJson = await limitApp.fetch(
      new Request('http://local/v1/tasks', {
        method: 'POST',
        headers: { authorization: 'Bearer tok_admin', 'content-type': 'application/json' },
        body: over2MiB,
      }),
    );
    assert.equal(tooBigJson.status, 413);
    assert.equal((await tooBigJson.json()).error.code, 'PAYLOAD_TOO_LARGE');

    const over5MiB = JSON.stringify({ csv_text: 'a'.repeat(5 * 1024 * 1024 + 1024) });
    const tooBigCsv = await limitApp.fetch(
      new Request('http://local/v1/bulk/csv', {
        method: 'POST',
        headers: { authorization: 'Bearer tok_admin', 'content-type': 'application/json' },
        body: over5MiB,
      }),
    );
    assert.equal(tooBigCsv.status, 413);

    // 4. Public IP rate limit + BCC forward secret enforcement
    const rateLimitedApp = buildTestApp(createBaseRepo(), {
      publicRateLimitRpm: 2,
      bccForwardSecret: 'edge_forward_secret_32_bytes_min_ok',
    });
    const noSecret = await rateLimitedApp.fetch(
      new Request('http://local/v1/mail/inbound/bcc', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
        body: JSON.stringify({}),
      }),
    );
    assert.equal(noSecret.status, 401);

    const badSecret = await rateLimitedApp.fetch(
      new Request('http://local/v1/mail/inbound/reply', {
        method: 'POST',
        headers: {
          authorization: 'Bearer wrong_secret',
          'content-type': 'application/json',
          'cf-connecting-ip': '203.0.113.10',
        },
        body: JSON.stringify({}),
      }),
    );
    assert.equal(badSecret.status, 401);

    // 3rd request from same IP hits public rate limit (429)
    const rateHit = await rateLimitedApp.fetch(
      new Request('http://local/v1/mail/inbound/bcc', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
        body: JSON.stringify({}),
      }),
    );
    assert.equal(rateHit.status, 429);
    assert.equal((await rateHit.json()).error.code, 'PUBLIC_RATE_LIMIT_EXCEEDED');
    assert.equal(rateHit.headers.get('retry-after'), '60');

    // Different IP is not rate limited and passes secret check to schema validation (422)
    const otherIp = await rateLimitedApp.fetch(
      new Request('http://local/v1/mail/inbound/bcc', {
        method: 'POST',
        headers: {
          authorization: 'Bearer edge_forward_secret_32_bytes_min_ok',
          'content-type': 'application/json',
          'cf-connecting-ip': '203.0.113.11',
        },
        body: JSON.stringify({}),
      }),
    );
    assert.notEqual(otherIp.status, 401);
    assert.notEqual(otherIp.status, 429);

    // 5. Concurrent Idempotency-Key in-flight dedupe executes handler only once
    let createTaskCalls = 0;
    let releaseTask;
    const gate = new Promise((r) => {
      releaseTask = r;
    });
    const idemRepo = {
      ...createBaseRepo(),
      createTask: async (_ctx, input) => {
        createTaskCalls += 1;
        await gate;
        return { id: `task_${createTaskCalls}`, title: input.title, status: 'open' };
      },
    };
    const idemApp = buildTestApp(idemRepo);
    const body = JSON.stringify({ title: 'Follow up with buyer' });
    const reqInit = () => ({
      method: 'POST',
      headers: {
        authorization: 'Bearer tok_admin',
        'content-type': 'application/json',
        'idempotency-key': 'idem-concurrent-1',
      },
      body,
    });
    const p1 = idemApp.fetch(new Request('http://local/v1/tasks', reqInit()));
    await new Promise((r) => setTimeout(r, 15));
    const p2 = idemApp.fetch(new Request('http://local/v1/tasks', reqInit()));
    const pMismatch = idemApp.fetch(
      new Request('http://local/v1/tasks', {
        method: 'POST',
        headers: {
          authorization: 'Bearer tok_admin',
          'content-type': 'application/json',
          'idempotency-key': 'idem-concurrent-1',
        },
        body: JSON.stringify({ title: 'Different payload' }),
      }),
    );
    assert.equal((await pMismatch).status, 409);

    releaseTask();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(createTaskCalls, 1);
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    assert.equal(r2.headers.get('x-idempotent-replayed'), 'true');
    assert.equal((await r1.json()).task.id, (await r2.json()).task.id);
  });

  it('resolves ARCHWAY_CRM_SESSION_SECRET, advertises 111 FORCE RLS tables under 65KB gzipped OpenAPI, and defaults omitted report quarters dynamically', async () => {
    const strongSecret = 'prod_reply_signing_secret_with_32_plus_bytes_0123';
    const strongSession = 'prod_standalone_session_secret_32_plus_bytes_89ab';

    assert.throws(
      () =>
        resolveApiSecretsFromEnv({
          NODE_ENV: 'production',
          CRM_REPLY_SIGNING_SECRET: strongSecret,
          ARCHWAY_CRM_SESSION_SECRET: 'short_session',
        }),
      /ARCHWAY_CRM_SESSION_SECRET/,
    );
    const resolved = resolveApiSecretsFromEnv({
      NODE_ENV: 'production',
      CRM_REPLY_SIGNING_SECRET: strongSecret,
      ARCHWAY_CRM_SESSION_SECRET: strongSession,
    });
    assert.equal(resolved.standaloneAuthSecret, strongSession);

    const mockQuery = async (sql) => {
      if (typeof sql === 'string' && sql.includes('AS payload')) {
        return {
          rows: [{ payload: { fx: [], people: [], companies: [], deals: [], memories: [] } }],
        };
      }
      return { rows: [] };
    };
    const app = buildTestApp({
      ...createBaseRepo({
        query: mockQuery,
        connect: async () => ({
          query: mockQuery,
          release: () => {},
        }),
      }),
      getPipelineBoard: async () => null,
    });
    const [llmsRes, oaRes] = await Promise.all([
      app.fetch(new Request('http://local/v1/llms.txt')),
      app.fetch(new Request('http://local/v1/openapi.json')),
    ]);
    assert.equal(llmsRes.status, 200);
    assert.match(await llmsRes.text(), /111 tables/);
    assert.equal(oaRes.status, 200);
    const oaText = await oaRes.text();
    const oaJson = JSON.parse(oaText);
    assert.match(oaJson.info.summary, /111 tables/);
    assert.ok(gzipSync(Buffer.from(oaText, 'utf8')).length < 65_000);

    const expectedQuarter = currentFiscalQuarter();
    const [evidenceRes, digestRes] = await Promise.all([
      app.fetch(
        new Request('http://local/v1/reports/evidence-drop', {
          method: 'POST',
          headers: { authorization: 'Bearer tok_admin', 'content-type': 'application/json' },
          body: JSON.stringify({}),
        }),
      ),
      app.fetch(
        new Request('http://local/v1/reports/executive-digest', {
          method: 'POST',
          headers: { authorization: 'Bearer tok_admin', 'content-type': 'application/json' },
          body: JSON.stringify({}),
        }),
      ),
    ]);
    assert.equal(evidenceRes.status, 200);
    assert.equal((await evidenceRes.json()).evidence_drop.quarter, expectedQuarter);
    assert.equal(digestRes.status, 200);
    assert.equal((await digestRes.json()).digest.quarter, expectedQuarter);
  });
});
