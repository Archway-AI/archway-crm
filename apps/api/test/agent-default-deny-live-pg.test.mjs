import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, CrmRepository } from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { CRM_MCP_TOOLS } from '@archwayai/crm-mcp';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const ORG = 'org_default_deny';
const TOKEN = 'default_deny_operator_token';
// A principal that still holds '*' in memory, as a row read before the migration would.
const STAR_TOKEN = 'default_deny_star_agent_token';
const STAR_ACTOR = {
  orgId: ORG,
  actorId: 'agent:star',
  actorKind: 'agent',
  sourceKind: 'agent',
  role: 'admin',
  teamIds: [],
  agentPrincipal: {
    id: '00000000-0000-7000-8000-00000000000a',
    slug: 'star',
    autonomyRung: 'bounded_autonomous',
    allowedTools: ['*'],
    maxMutationsPerHour: 100_000,
    maxAutoDealCents: 0,
  },
};

// The only non-GET /v1 routes that the agent gate in app.ts does not refuse.
const OPEN_TO_AGENT_KEYS = [
  // Exempt for agents.
  'POST /v1/agent-proposals',
  'POST /v1/agents/leases',
  'POST /v1/agents/leases/release',
  'POST /v1/agents/runs',
  'POST /v1/agents/simulate',
  'POST /v1/analytics/query',
  'POST /v1/mcp',
  'POST /v1/nl-filter',
  'POST /v1/objects/:slug/query',
  'POST /v1/quotes/price-preview',
  'POST /v1/search/hybrid',
  // No bearer auth, so the key is ignored: each checks its own signature or signed token,
  // or serves public CORS preflight for embedded forms, estimators, and tracker scripts.
  'OPTIONS /v1/public/estimator/:token/submit',
  'OPTIONS /v1/public/forms/:token',
  'OPTIONS /v1/public/forms/:token/submit',
  'OPTIONS /v1/public/tracker/:token/events',
  'POST /v1/commerce/payments/webhook',
  'POST /v1/mail/inbound/bcc',
  'POST /v1/mail/inbound/reply',
  'POST /v1/public/bookings/:token',
  'POST /v1/public/estimator/:token/submit',
  'POST /v1/public/forms/:token/submit',
  'POST /v1/public/quotes/:token/accept',
  'POST /v1/public/quotes/:token/checkout',
  'POST /v1/public/quotes/:token/comments',
  'POST /v1/public/quotes/:token/documents',
  'POST /v1/public/quotes/:token/milestones/:milestoneId',
  'POST /v1/public/slack/interactions/:orgId',
  'POST /v1/public/tracker/:token/events',
  'POST /v1/public/webhooks/transcripts/:orgId/:provider',
];

describe('agent principals are default-deny over REST and MCP', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const scratch = `crm_deny_${process.pid}_${Date.now()}`;
  const appPassword = 'crm_default_deny_test_password_2026';
  let serverPool;
  let adminPool;
  let appPool;
  let app;
  let everyTool;

  const send = async (bearer, method, path, body) => {
    const res = await app.fetch(
      new Request(`http://local${path}`, {
        method,
        headers: { authorization: `Bearer ${bearer}`, 'x-archway-org-id': ORG, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const mint = (slug, extra = {}) =>
    send(TOKEN, 'POST', '/v1/agents/principals', { slug, display_name: slug, ...extra });
  const mcp = async (bearer, method, params) => (await send(bearer, 'POST', '/v1/mcp', { jsonrpc: '2.0', id: 1, method, params })).body;

  before(async () => {
    if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
    serverPool = createCrmPool(ADMIN_URL);
    await serverPool.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    adminPool = createCrmPool(url.toString());
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    url.username = scratch;
    url.password = appPassword;
    appPool = createCrmPool(url.toString());
    app = createCrmApp({
      repo: new CrmRepository(appPool),
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archway.example',
      replyToDomain: 'inbound.archway.example',
      replySigningSecret: 'default_deny_test_secret_32_bytes_min',
      portalsBaseUrl: 'https://portals.archway.example',
      auth: {
        standaloneToken: TOKEN,
        defaultOrgId: ORG,
        verifyToken: async (token) => (token === STAR_TOKEN ? STAR_ACTOR : null),
      },
    }).app;
    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'),
    );
    assert.equal((await send(TOKEN, 'PUT', '/v1/config', { pack, dryRun: false })).status, 200);
    everyTool = (await mint('every_tool', { allowed_tools: CRM_MCP_TOOLS.map((t) => t.name) })).body;
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  it('mints an agent with no tools when allowed_tools is omitted or empty', async () => {
    for (const [slug, extra] of [['omitted', {}], ['empty', { allowed_tools: [] }]]) {
      const minted = await mint(slug, extra);
      assert.equal(minted.status, 201);
      assert.deepEqual(minted.body.principal.allowed_tools_json, []);
      assert.deepEqual((await mcp(minted.body.api_key, 'tools/list')).result.tools, []);
      const call = await mcp(minted.body.api_key, 'tools/call', { name: 'crm_get_forecast', arguments: {} });
      assert.match(call.result.content[0].text, /not permitted/);
    }
  });

  it('refuses wildcard and blank entries on create and update', async () => {
    const target = (await mint('patch_target', { allowed_tools: ['crm_get_forecast'] })).body.principal;
    for (const [index, bad] of [['*'], ['crm_*'], [''], ['crm_get_forecast', 'crm_get_*']].entries()) {
      assert.equal((await mint(`refused_${index}`, { allowed_tools: bad })).status, 422, JSON.stringify(bad));
      const patch = await send(TOKEN, 'PATCH', `/v1/agents/principals/${target.id}`, { allowed_tools: bad });
      assert.equal(patch.status, 422, JSON.stringify(bad));
    }
  });

  it('keeps tools on an unrelated update and removes them on an explicit empty list', async () => {
    const minted = (await mint('patched', { allowed_tools: ['crm_get_forecast'] })).body;
    const path = `/v1/agents/principals/${minted.principal.id}`;
    const renamed = await send(TOKEN, 'PATCH', path, { display_name: 'Renamed' });
    assert.deepEqual(renamed.body.principal.allowed_tools_json, ['crm_get_forecast']);
    assert.equal((await mcp(minted.api_key, 'tools/list')).result.tools.length, 1);
    const cleared = await send(TOKEN, 'PATCH', path, { allowed_tools: [] });
    assert.deepEqual(cleared.body.principal.allowed_tools_json, []);
    assert.deepEqual((await mcp(minted.api_key, 'tools/list')).result.tools, []);
  });

  it('lists and runs exactly the named tools over /v1/mcp', async () => {
    const key = (await mint('forecaster', { allowed_tools: ['crm_get_forecast'] })).body.api_key;
    assert.deepEqual((await mcp(key, 'tools/list')).result.tools.map((t) => t.name), ['crm_get_forecast']);
    const allowed = await mcp(key, 'tools/call', { name: 'crm_get_forecast', arguments: {} });
    assert.equal(Boolean(allowed.result.isError), false);
    const refused = await mcp(key, 'tools/call', { name: 'crm_create_task', arguments: { title: 'no' } });
    assert.match(refused.result.content[0].text, /not permitted/);
  });

  it('does not let a resource named query pass as a query route', async () => {
    const template = { slug: 'query', name: 'Query', subject_template: 'Hi', body_template: 'Hello' };
    assert.ok((await send(TOKEN, 'POST', '/v1/email-templates', template)).status < 300);
    const del = await send(everyTool.api_key, 'DELETE', '/v1/email-templates/query');
    assert.equal(del.status, 403, `DELETE /v1/email-templates/query -> ${del.status}`);
    const listed = await send(TOKEN, 'GET', '/v1/email-templates');
    assert.ok(listed.body.templates.some((t) => t.slug === 'query'));
  });

  it('denies REST mutations to an agent even when it names every tool', async () => {
    const mutations = [
      ['POST', '/v1/tasks', { title: 'no' }],
      ['POST', '/v1/objects/company/records', { name: 'no' }],
      // The last segment of these two is caller-chosen and must not pass as a query route.
      ['PUT', '/v1/objects/company/upsert/name/query', { name: 'query' }],
      ['DELETE', '/v1/views/query'],
    ];
    for (const [method, path, body] of mutations) {
      const res = await send(everyTool.api_key, method, path, body);
      assert.equal(res.status, 403, `${method} ${path} -> ${res.status}`);
      assert.equal(res.body.error.code, 'AGENT_SCOPED_TO_MCP', `${method} ${path}`);
    }
    const written = await send(TOKEN, 'POST', '/v1/objects/company/query', {});
    assert.deepEqual(written.body.rows, []);
  });

  it('refuses every other registered write route to an admin agent, whatever its tools', async (t) => {
    const everyAdmin = await mint('every_tool_admin', {
      role: 'admin',
      autonomy_rung: 'bounded_autonomous',
      allowed_tools: CRM_MCP_TOOLS.map((t) => t.name),
      max_mutations_per_hour: 100_000,
    });
    assert.equal(everyAdmin.status, 201);
    // Middleware registers as ALL. Any other ALL route would be a write route this test skips.
    assert.deepEqual([...new Set(app.routes.filter((r) => r.method === 'ALL').map((r) => r.path))].sort(), ['/*', '/v1/*']);
    const writes = [
      ...new Set(
        app.routes
          .filter((r) => !['ALL', 'GET'].includes(r.method) && r.path.startsWith('/v1/'))
          .map((r) => `${r.method} ${r.path}`),
      ),
    ];
    // Guard against a table that misses the routes registered by the versioned modules.
    for (const route of [
      'POST /v1/clipper/upsert',
      'PATCH /v1/pipelines/:slug',
      'PUT /v1/pipelines/:slug/stages',
      'DELETE /v1/pipelines/:slug/stages/:stageSlug',
      'POST /v1/deals/:id/transfer-pipeline',
      'POST /v1/agent/ask/apply-pipeline',
    ]) {
      assert.ok(writes.includes(route), route);
    }
    t.diagnostic(`${writes.length} write routes, ${writes.length - OPEN_TO_AGENT_KEYS.length} refused to agent keys`);

    const open = new Set();
    for (const bearer of [everyAdmin.body.api_key, STAR_TOKEN]) {
      // A caller picks path parameters, so also try one that looks like an exempt route's last segment.
      for (const value of ['00000000-0000-7000-8000-000000000001', 'query']) {
        for (const route of writes) {
          const [method, pattern] = route.split(' ');
          const path = pattern.replace(/:[A-Za-z_]+(\{[^}]*\})?\??|\*/g, value);
          const res = await send(bearer, method, path, {});
          const code = res.body?.error?.code;
          if (res.status !== 403 || !['AGENT_SCOPED_TO_MCP', 'AGENT_ADMIN_FORBIDDEN'].includes(code)) open.add(route);
        }
      }
    }
    assert.deepEqual([...open].sort(), [...OPEN_TO_AGENT_KEYS].sort());
  });

  it('still serves reads and the read and proposal routes to an agent with no tools', async () => {
    const key = (await mint('reader')).body.api_key;
    assert.equal((await send(key, 'GET', '/v1/today')).status, 200);
    assert.equal((await send(key, 'POST', '/v1/objects/company/query', {})).status, 200);
    const analytics = await send(key, 'POST', '/v1/analytics/query', { object_slug: 'deal', metric: 'count' });
    assert.equal(analytics.status, 200);
    const company = await send(TOKEN, 'POST', '/v1/objects/company/records', { name: 'Northstar' });
    const proposal = await send(key, 'POST', '/v1/agent-proposals', {
      kind: 'reply_response',
      object_slug: 'company',
      record_id: company.body.record.id,
      headline: 'Reply to the buyer',
      rationale: 'The buyer asked for terms.',
    });
    assert.equal(proposal.status, 201, JSON.stringify(proposal.body));
  });
});
