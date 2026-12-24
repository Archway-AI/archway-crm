import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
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
});
