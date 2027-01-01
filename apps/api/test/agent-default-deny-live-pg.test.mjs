import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, CrmRepository } from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { CRM_MCP_TOOLS } from '@archwayai/crm-mcp';
import { runHandoff } from '../../../examples/deal-handoff.mjs';
import { createCrmApp } from '../dist/index.js';
import { FixtureEvents } from './fixture-events.mjs';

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
  // Exempt read/simulation/MCP dispatch routes for agents.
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
  'POST /v1/auth/standalone/login',
  'POST /v1/auth/standalone/setup',
  'POST /v1/commerce/payments/webhook',
  'POST /v1/mail/inbound/bcc',
  'POST /v1/mail/inbound/reply',
  'POST /v1/mail/webhooks/resend',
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
  'POST /v1/public/unsubscribe/:token',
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

  it('two agents hand off one deal without moving it', async (t) => {
    const tools = ['crm_claim_record', 'crm_list_agent_runs', 'crm_log_handoff', 'crm_release_record', 'crm_simulate_action'];
    const slugs = ['reviewer_a', 'reviewer_b'];
    const created = await send(TOKEN, 'POST', '/v1/objects/deal/records', {
      title: 'Synthetic wholesale application',
      pipeline_slug: 'wholesale',
      stage_slug: 'inbound_application',
      amount_cents: 200000,
      currency: 'USD',
    });
    assert.equal(created.status, 201);
    const dealId = created.body.record.id;
    const dealPath = `/v1/objects/deal/records/${dealId}`;
    const readAsOwner = async (path) => {
      const { status, body } = await send(TOKEN, 'GET', path);
      assert.equal(status, 200);
      return body;
    };
    const { record } = await readAsOwner(dealPath);
    const { history } = await readAsOwner(`${dealPath}/history`);
    assert.equal(record.stage_slug, 'inbound_application');
    assert.ok(history.length > 0);

    const filter = `?object_slug=deal&record_id=${dealId}`;
    const observations = [];
    const agents = await Promise.all(slugs.map(async (slug) => {
      const { status, body } = await mint(slug, { role: 'rep', autonomy_rung: 'shadow_mode', allowed_tools: tools });
      assert.equal(status, 201);
      assert.equal(body.principal.role, 'rep');
      assert.equal(body.principal.autonomy_rung, 'shadow_mode');
      const listed = await mcp(body.api_key, 'tools/list');
      assert.deepEqual(listed.result.tools.map((tool) => tool.name).sort(), tools);
      return {
        slug,
        async callTool(name, args) {
          if (name === 'crm_log_handoff' || name === 'crm_list_agent_runs' || name === 'crm_simulate_action') {
            const { leases } = await readAsOwner(`/v1/agents/leases${filter}`);
            observations.push([name, slug, leases.map((lease) => lease.holder_agent_slug)]);
          }
          return mcp(body.api_key, 'tools/call', { name, arguments: args });
        },
      };
    }));

    const { winner, recipient, conflict, missingCloseDate, wouldPass } = await runHandoff({ agents, dealId });
    assert.deepEqual([winner, recipient].sort(), slugs);
    assert.equal(conflict, 'RECORD_LEASE_HELD');
    assert.equal(missingCloseDate, true);
    assert.equal(wouldPass, false);
    assert.deepEqual(observations, [
      ['crm_log_handoff', winner, [winner]],
      ['crm_list_agent_runs', recipient, []],
      ['crm_simulate_action', recipient, [recipient]],
    ]);

    const { runs } = await readAsOwner(`/v1/agents/runs${filter}`);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].agent_slug, winner);
    assert.equal(runs[0].handoff_to_agent, recipient);
    assert.equal(runs[0].run_kind, 'handoff');
    assert.equal(runs[0].status, 'handoff');
    assert.equal(runs[0].object_slug, 'deal');
    assert.equal(runs[0].record_id, dealId);
    const { leases } = await readAsOwner(`/v1/agents/leases${filter}`);
    assert.equal(leases.length, 0);
    assert.deepEqual((await readAsOwner(dealPath)).record, record);
    assert.deepEqual((await readAsOwner(`${dealPath}/history`)).history, history);
    t.diagnostic(
      `${winner} claimed the deal. ${recipient} saw ${conflict} and received the handoff. ` +
      `Proposal preview found a missing close_date. Deal and history unchanged. ${leases.length} active leases.`,
    );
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

  it('serves read routes but refuses empty-allowlist persistent writes on REST and MCP with zero DB mutations', async () => {
    const company = await send(TOKEN, 'POST', '/v1/objects/company/records', { name: 'Northstar' });
    assert.equal(company.status, 201);
    const companyId = company.body.record.id;

    // Seed an existing human lease so release attempts target a real active lease.
    const humanLease = await send(TOKEN, 'POST', '/v1/agents/leases', {
      object_slug: 'company',
      record_id: companyId,
      purpose: 'human_review',
    });
    assert.equal(humanLease.status, 201);
    const leaseToken = humanLease.body.lease.lease_token;

    const countRows = async () => {
      const [p, l, r] = await Promise.all([
        adminPool.query('SELECT count(*)::int AS n FROM public.crm_agent_proposals WHERE org_id = $1', [ORG]),
        adminPool.query('SELECT count(*)::int AS n FROM public.crm_agent_leases WHERE org_id = $1 AND expires_at > now()', [ORG]),
        adminPool.query('SELECT count(*)::int AS n FROM public.crm_agent_runs WHERE org_id = $1', [ORG]),
      ]);
      return { proposals: p.rows[0].n, leases: l.rows[0].n, runs: r.rows[0].n };
    };
    const beforeCounts = await countRows();

    const emptyCases = [
      ['reader_human_approved', { role: 'admin', autonomy_rung: 'human_approved' }, 'AGENT_SCOPED_TO_MCP'],
      ['reader_bounded_admin', { role: 'admin', autonomy_rung: 'bounded_autonomous' }, 'AGENT_SCOPED_TO_MCP'],
      ['reader_shadow_admin', { role: 'admin', autonomy_rung: 'shadow_mode' }, 'SHADOW_MODE_ONLY'],
    ];

    for (const [slug, extra, expectedCode] of emptyCases) {
      const key = (await mint(slug, extra)).body.api_key;
      assert.equal((await send(key, 'GET', '/v1/today')).status, 200);
      assert.equal((await send(key, 'POST', '/v1/objects/company/query', {})).status, 200);
      assert.equal((await send(key, 'POST', '/v1/analytics/query', { object_slug: 'deal', metric: 'count' })).status, 200);

      const restAttempts = [
        ['POST', '/v1/agent-proposals', { kind: 'reply_response', object_slug: 'company', record_id: companyId, headline: 'Reply', rationale: 'No tools.' }],
        ['POST', '/v1/agents/leases', { object_slug: 'company', record_id: companyId, purpose: 'hijack' }],
        ['POST', '/v1/agents/leases/release', { object_slug: 'company', record_id: companyId, lease_token: leaseToken }],
        ['POST', '/v1/agents/runs', { run_kind: 'handoff', object_slug: 'company', record_id: companyId, summary: 'Unauthorized run' }],
      ];
      for (const [method, path, body] of restAttempts) {
        const res = await send(key, method, path, body);
        assert.equal(res.status, 403, `${slug} ${method} ${path} -> ${res.status}`);
        assert.equal(res.body.error.code, expectedCode, `${slug} ${method} ${path}`);
      }

      const mcpAttempts = [
        ['crm_queue_proposal', { kind: 'reply_response', object_slug: 'company', record_id: companyId, headline: 'Reply', rationale: 'No tools.' }],
        ['crm_claim_record', { object_slug: 'company', record_id: companyId, purpose: 'hijack' }],
        ['crm_release_record', { object_slug: 'company', record_id: companyId, lease_token: leaseToken }],
        ['crm_log_handoff', { run_kind: 'handoff', object_slug: 'company', record_id: companyId, summary: 'Unauthorized run' }],
      ];
      for (const [toolName, args] of mcpAttempts) {
        const res = await mcp(key, 'tools/call', { name: toolName, arguments: args });
        assert.equal(res.result.isError, true, `${slug} MCP ${toolName}`);
        assert.match(res.result.content[0].text, /TOOL_NOT_ALLOWED|not permitted/);
      }
    }

    assert.deepEqual(await countRows(), beforeCounts, 'empty-allowlist agent must cause zero DB mutations');

    // Release human lease via REST (human operator flow remains intact)
    const humanRelease = await send(TOKEN, 'POST', '/v1/agents/leases/release', {
      object_slug: 'company',
      record_id: companyId,
      lease_token: leaseToken,
    });
    assert.equal(humanRelease.status, 200);
    assert.equal(humanRelease.body.released, true);

    // An agent explicitly granted those exact 4 tools succeeds through /v1/mcp (even in shadow_mode),
    // while REST still refuses it with 403.
    const grantedKey = (
      await mint('shadow_coordinator', {
        role: 'rep',
        autonomy_rung: 'shadow_mode',
        allowed_tools: ['crm_queue_proposal', 'crm_claim_record', 'crm_release_record', 'crm_log_handoff'],
      })
    ).body.api_key;
    assert.equal(
      (await send(grantedKey, 'POST', '/v1/agent-proposals', {
        kind: 'reply_response',
        object_slug: 'company',
        record_id: companyId,
        headline: 'REST should still fail',
        rationale: 'Must use MCP.',
      })).status,
      403,
    );
    const mcpProp = await mcp(grantedKey, 'tools/call', {
      name: 'crm_queue_proposal',
      arguments: { kind: 'reply_response', object_slug: 'company', record_id: companyId, headline: 'Via MCP', rationale: 'Explicitly allowed.' },
    });
    assert.equal(Boolean(mcpProp.result.isError), false, JSON.stringify(mcpProp));
    const mcpClaim = await mcp(grantedKey, 'tools/call', {
      name: 'crm_claim_record',
      arguments: { object_slug: 'company', record_id: companyId, purpose: 'draft_review' },
    });
    assert.equal(Boolean(mcpClaim.result.isError), false, JSON.stringify(mcpClaim));
    const mcpRun = await mcp(grantedKey, 'tools/call', {
      name: 'crm_log_handoff',
      arguments: { run_kind: 'handoff', object_slug: 'company', record_id: companyId, summary: 'Queued draft via MCP' },
    });
    assert.equal(Boolean(mcpRun.result.isError), false, JSON.stringify(mcpRun));
    const mcpRelease = await mcp(grantedKey, 'tools/call', {
      name: 'crm_release_record',
      arguments: { object_slug: 'company', record_id: companyId, lease_token: mcpClaim.result.structuredContent.lease.lease_token },
    });
    assert.equal(Boolean(mcpRelease.result.isError), false, JSON.stringify(mcpRelease));
    assert.equal(mcpRelease.result.structuredContent.released, true);
  });

  it('redacts signed BCC ingestion addresses from agent reads and blocks governance bootstrap (P1-03 + P2-08)', async () => {
    const mboxRes = await send(TOKEN, 'POST', '/v1/mailboxes', {
      email_address: 'rep-bcc@northstar.example',
      provider: 'bcc',
      privacy_tier: 'full_content',
    });
    assert.equal(mboxRes.status, 201, JSON.stringify(mboxRes.body));
    const signedBcc = mboxRes.body.bcc_address;
    assert.match(signedBcc, /^bcc\+/);

    const whRes = await send(TOKEN, 'POST', '/v1/webhooks', {
      name: 'Secret Partner Hook',
      target_url: 'https://hooks.secret-partner.example/crm',
      event_types: ['crm_*'],
    });
    assert.equal(whRes.status, 201, JSON.stringify(whRes.body));

    // Human operator still receives signed BCC addresses and full governance bootstrap.
    for (const path of ['/v1/mailboxes', '/v1/integrations/status', '/v1/inbox/bootstrap', '/v1/governance/bootstrap']) {
      const humanRes = await send(TOKEN, 'GET', path);
      assert.equal(humanRes.status, 200, `human GET ${path}`);
      assert.ok(JSON.stringify(humanRes.body).includes(signedBcc), `human GET ${path} should retain bcc_address`);
    }
    const humanGov = await send(TOKEN, 'GET', '/v1/governance/bootstrap');
    assert.ok(humanGov.body.principals.length >= 1);
    assert.ok(humanGov.body.subscriptions.some((s) => s.target_url === 'https://hooks.secret-partner.example/crm'));

    const emptyKey = (await mint('no_secrets_empty', { role: 'admin', autonomy_rung: 'bounded_autonomous' })).body.api_key;
    for (const [label, bearer] of [['empty', emptyKey], ['every_tool', everyTool.api_key]]) {
      // Governance bootstrap must be blocked with 403 AGENT_ADMIN_FORBIDDEN and leak zero metadata/secrets.
      const govRes = await send(bearer, 'GET', '/v1/governance/bootstrap');
      assert.equal(govRes.status, 403, `${label} GET /v1/governance/bootstrap`);
      assert.equal(govRes.body.error.code, 'AGENT_ADMIN_FORBIDDEN');
      const govText = JSON.stringify(govRes.body);
      assert.equal(govText.includes(signedBcc), false);
      assert.equal(govText.includes('hooks.secret-partner.example'), false);
      assert.equal(govText.includes('every_tool'), false);

      // All agent-readable mailbox / integration / inbox bootstrap endpoints must omit signed BCC addresses.
      for (const path of ['/v1/mailboxes', '/v1/integrations/status', '/v1/inbox/bootstrap']) {
        const res = await send(bearer, 'GET', path);
        assert.equal(res.status, 200, `${label} GET ${path}`);
        const text = JSON.stringify(res.body);
        assert.equal(text.includes(signedBcc), false, `${label} GET ${path} leaked signed BCC address`);
        assert.equal(text.includes('bcc+'), false, `${label} GET ${path} leaked bcc+ address`);
        assert.equal(text.includes('bcc_address'), false, `${label} GET ${path} exposed bcc_address key`);
        assert.equal(text.includes('inbound_address'), false, `${label} GET ${path} exposed inbound_address key`);
      }
    }

    // MCP crm_list_integrations must also omit signed BCC addresses for agent principals.
    const mcpInt = await mcp(everyTool.api_key, 'tools/call', { name: 'crm_list_integrations', arguments: {} });
    assert.equal(Boolean(mcpInt.result.isError), false, JSON.stringify(mcpInt));
    const mcpIntText = JSON.stringify(mcpInt.result);
    assert.equal(mcpIntText.includes(signedBcc), false, 'MCP crm_list_integrations leaked signed BCC address');
    assert.equal(mcpIntText.includes('bcc+'), false, 'MCP crm_list_integrations leaked bcc+ address');
    assert.equal(mcpIntText.includes('bcc_address'), false, 'MCP crm_list_integrations exposed bcc_address key');
  });

  it('enforces revocation, pause, and kill switch immediately across independent replica pools (P1-04)', async () => {
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    url.username = scratch;
    url.password = appPassword;
    const replicaPoolB = createCrmPool(url.toString());
    const replicaEvents = new FixtureEvents();
    const replicaAppB = createCrmApp({
      events: replicaEvents,
      webhookFetch: async () => new Response(null, { status: 204 }),
      repo: new CrmRepository(replicaPoolB),
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archway.example',
      replyToDomain: 'inbound.archway.example',
      replySigningSecret: 'default_deny_test_secret_32_bytes_min',
      portalsBaseUrl: 'https://portals.archway.example',
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG },
    }).app;
    const sendB = async (bearer, method, path, body) => {
      const res = await replicaAppB.fetch(
        new Request(`http://local${path}`, {
          method,
          headers: { authorization: `Bearer ${bearer}`, 'x-archway-org-id': ORG, 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
      return { status: res.status, body: await res.json().catch(() => null) };
    };

    try {
      const minted = (await mint('replica_test_agent', { allowed_tools: ['crm_get_forecast'] })).body;

      // 1. Warm authentication on Replica A.
      const warm = await mcp(minted.api_key, 'tools/call', { name: 'crm_get_forecast', arguments: {} });
      assert.equal(Boolean(warm.result.isError), false);

      // 2. Revoke allowed_tools on Replica B -> immediate refusal on Replica A.
      const revoked = await sendB(TOKEN, 'PATCH', `/v1/agents/principals/${minted.principal.id}`, { allowed_tools: [] });
      assert.equal(revoked.status, 200);
      const afterRevoke = await mcp(minted.api_key, 'tools/call', { name: 'crm_get_forecast', arguments: {} });
      assert.equal(afterRevoke.result.isError, true);
      assert.match(afterRevoke.result.content[0].text, /not permitted/);

      // 3. Pause on Replica B -> immediate 403 AGENT_PAUSED on Replica A.
      const paused = await sendB(TOKEN, 'PATCH', `/v1/agents/principals/${minted.principal.id}`, { status: 'paused' });
      assert.equal(paused.status, 200);
      const afterPause = await send(minted.api_key, 'GET', '/v1/today');
      assert.equal(afterPause.status, 403);
      assert.equal(afterPause.body.error.code, 'AGENT_PAUSED');

      // 4. Reactivate on Replica B -> Replica A immediately accepts reads again.
      const reactivated = await sendB(TOKEN, 'PATCH', `/v1/agents/principals/${minted.principal.id}`, { status: 'active' });
      assert.equal(reactivated.status, 200);
      assert.equal((await send(minted.api_key, 'GET', '/v1/today')).status, 200);

      // 5. Trigger kill switch on Replica B -> immediate 403 AGENT_KILLED on Replica A.
      const killed = await sendB(TOKEN, 'POST', '/v1/agents/kill-switch', { reason: 'Cross-replica emergency stop' });
      assert.equal(killed.status, 200);
      const afterKill = await send(minted.api_key, 'GET', '/v1/today');
      assert.equal(afterKill.status, 403);
      assert.equal(afterKill.body.error.code, 'AGENT_KILLED');
    } finally {
      try {
        await replicaEvents.settleHooks();
      } finally {
        await replicaPoolB.end();
      }
    }
  });
});
