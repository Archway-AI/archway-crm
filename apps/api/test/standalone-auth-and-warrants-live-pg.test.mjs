import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { applyCrmMigrations, createCrmPool, CrmRepository, withOrgTx } from '@archwayai/crm-db';
import { PostgresLocalActionLedger, runWithLocalLedgerActor } from '@archwayai/crm-mcp';
import { createCrmApp } from '../dist/index.js';
import { FixtureEvents } from './fixture-events.mjs';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const ORG = 'org_standalone_auth';
const OTHER_ORG = 'org_standalone_other';
const STATIC_TOKEN = 'standalone_auth_test_static_token_32_bytes_min';

describe('standalone auth, SCIM deactivation, and PostgreSQL local warrants (live PG18)', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const scratch = `crm_sauth_${process.pid}_${Date.now()}`;
  const appPassword = 'crm_standalone_auth_test_pw_2026';
  let serverPool;
  let adminPool;
  let appPool;
  let app;
  let mail;
  let events;

  const call = async (method, path, { bearer, orgId, body, extraHeaders } = {}) => {
    const headers = { 'content-type': 'application/json', ...(extraHeaders ?? {}) };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    if (orgId) headers['x-archway-org-id'] = orgId;
    const res = await app.fetch(
      new Request(`http://local${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    return { status: res.status, json: await res.json().catch(() => null) };
  };

  before(async () => {
    if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
    serverPool = createCrmPool(ADMIN_URL);
    await serverPool.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    adminPool = createCrmPool(url.toString());
    adminPool.on('error', () => {});
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    url.username = scratch;
    url.password = appPassword;
    appPool = createCrmPool(url.toString());
    appPool.on('error', () => {});
    let mailSeq = 0;
    mail = {
      provider: 'resend',
      sent: [],
      async send(msg) {
        this.sent.push(msg);
        return {
          provider: 'resend',
          messageId: `re_standalone_${++mailSeq}`,
          replyTo: msg.replyTo ?? null,
        };
      },
    };
    events = new FixtureEvents();

    // Notice: NO external `ledger` is passed! PostgresLocalActionLedger is wired automatically.
    app = createCrmApp({
      repo: new CrmRepository(appPool),
      mail,
      events,
      mailFrom: 'quotes@standalone.example',
      replyToDomain: 'inbound.standalone.example',
      replySigningSecret: 'standalone_test_reply_secret_at_least_32_bytes_ok',
      portalSigningSecret: 'standalone_test_portal_secret_at_least_32_bytes_ok',
      standaloneAuthSecret: 'standalone_test_auth_secret_at_least_32_bytes_ok',
      portalsBaseUrl: 'https://portals.standalone.example',
      auth: {
        standaloneToken: STATIC_TOKEN,
        defaultOrgId: ORG,
      },
    }).app;

    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'),
    );
    const applyRes = await call('PUT', '/v1/config', {
      bearer: STATIC_TOKEN,
      orgId: ORG,
      body: { pack, dryRun: false },
    });
    assert.equal(applyRes.status, 200);
  });

  after(async () => {
    await events?.settleHooks().catch(() => {});
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  it('completes first-run admin setup once, blocks second setup with 409, authenticates login, creates users, and enforces SCIM deactivation', async () => {
    // 1. Fresh org requires setup
    const statusBefore = await call('GET', '/v1/auth/standalone/status', { orgId: ORG });
    assert.equal(statusBefore.status, 200);
    assert.deepEqual(statusBefore.json, {
      ok: true,
      enabled: true,
      setup_required: true,
      org_id: ORG,
    });

    // 2. Weak password rejected (422)
    const weakSetup = await call('POST', '/v1/auth/standalone/setup', {
      orgId: ORG,
      body: { email: 'admin@acme.example', display_name: 'Alice Admin', password: 'short' },
    });
    assert.equal(weakSetup.status, 422);
    assert.equal(weakSetup.json.error.code, 'WEAK_PASSWORD');

    // 3. Concurrent first-run setup race: exactly one succeeds (201), the other gets 409 ALREADY_INITIALIZED
    const [setupA, setupB] = await Promise.all([
      call('POST', '/v1/auth/standalone/setup', {
        orgId: ORG,
        body: { email: 'Admin@Acme.Example', display_name: 'Alice Admin', password: 'SuperSecurePassword123!' },
      }),
      call('POST', '/v1/auth/standalone/setup', {
        orgId: ORG,
        body: { email: 'racer@acme.example', display_name: 'Racer Admin', password: 'AnotherSecurePassword123!' },
      }),
    ]);
    const statuses = [setupA.status, setupB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [201, 409]);
    const winner = setupA.status === 201 ? setupA : setupB;
    const loser = setupA.status === 201 ? setupB : setupA;
    assert.equal(loser.json.error.code, 'ALREADY_INITIALIZED');
    assert.match(winner.json.token, /^acrm_usr\./);
    assert.equal(winner.json.user.role, 'admin');
    assert.equal('password_scrypt_hash' in winner.json.user, false);

    // 4. Status now reports setup_required: false (and omits x-archway-org-id cleanly using defaultOrgId)
    const statusAfter = await call('GET', '/v1/auth/standalone/status', { orgId: ORG });
    assert.equal(statusAfter.status, 200);
    assert.equal(statusAfter.json.setup_required, false);

    const statusDefaultOrg = await call('GET', '/v1/auth/standalone/status');
    assert.equal(statusDefaultOrg.status, 200);
    assert.equal(statusDefaultOrg.json.org_id, ORG);
    assert.equal(statusDefaultOrg.json.setup_required, false);

    // 4b. Unauthenticated callers CANNOT invent arbitrary tenants on /setup, /status, or /login (403 ORG_MISMATCH)
    const evilSetupHeader = await call('POST', '/v1/auth/standalone/setup', {
      orgId: 'org_evil',
      body: { email: 'evil@attacker.example', display_name: 'Evil Admin', password: 'EvilSecurePassword123!' },
    });
    assert.equal(evilSetupHeader.status, 403);
    assert.equal(evilSetupHeader.json.error.code, 'ORG_MISMATCH');

    const evilSetupBody = await call('POST', '/v1/auth/standalone/setup', {
      orgId: ORG,
      body: {
        org_id: 'org_evil',
        email: 'evil@attacker.example',
        display_name: 'Evil Admin',
        password: 'EvilSecurePassword123!',
      },
    });
    assert.equal(evilSetupBody.status, 403);
    assert.equal(evilSetupBody.json.error.code, 'ORG_MISMATCH');

    const evilSetupQuery = await call('POST', '/v1/auth/standalone/setup?org_id=org_evil', {
      body: { email: 'evil@attacker.example', display_name: 'Evil Admin', password: 'EvilSecurePassword123!' },
    });
    assert.equal(evilSetupQuery.status, 403);
    assert.equal(evilSetupQuery.json.error.code, 'ORG_MISMATCH');

    const evilStatusHeader = await call('GET', '/v1/auth/standalone/status', { orgId: 'org_evil' });
    assert.equal(evilStatusHeader.status, 403);
    assert.equal(evilStatusHeader.json.error.code, 'ORG_MISMATCH');

    const evilStatusQuery = await call('GET', '/v1/auth/standalone/status?org_id=org_evil');
    assert.equal(evilStatusQuery.status, 403);
    assert.equal(evilStatusQuery.json.error.code, 'ORG_MISMATCH');

    const evilLoginHeader = await call('POST', '/v1/auth/standalone/login', {
      orgId: 'org_evil',
      body: { email: winner.json.user.email, password: 'WrongPassword123!' },
    });
    assert.equal(evilLoginHeader.status, 403);
    assert.equal(evilLoginHeader.json.error.code, 'ORG_MISMATCH');

    const evilLoginBody = await call('POST', '/v1/auth/standalone/login', {
      body: { org_id: 'org_evil', email: winner.json.user.email, password: 'WrongPassword123!' },
    });
    assert.equal(evilLoginBody.status, 403);
    assert.equal(evilLoginBody.json.error.code, 'ORG_MISMATCH');

    const evilUserRows = await withOrgTx(appPool, 'org_evil', async (client) => {
      const r = await client.query(`SELECT count(*)::int AS cnt FROM public.crm_local_users WHERE org_id = 'org_evil'`);
      return Number(r.rows[0]?.cnt ?? 0);
    });
    assert.equal(evilUserRows, 0);

    // 5. Wrong password returns 401 INVALID_CREDENTIALS
    const badLogin = await call('POST', '/v1/auth/standalone/login', {
      orgId: ORG,
      body: { email: winner.json.user.email, password: 'WrongPassword123!' },
    });
    assert.equal(badLogin.status, 401);
    assert.equal(badLogin.json.error.code, 'INVALID_CREDENTIALS');

    // 6. Valid login returns signed acrm_usr.* token and GET /v1/auth/me reflects exact identity
    const goodPassword = winner === setupA ? 'SuperSecurePassword123!' : 'AnotherSecurePassword123!';
    const loginRes = await call('POST', '/v1/auth/standalone/login', {
      orgId: ORG,
      body: { email: winner.json.user.email.toUpperCase(), password: goodPassword },
    });
    assert.equal(loginRes.status, 200);
    const adminToken = loginRes.json.token;
    assert.match(adminToken, /^acrm_usr\./);

    const meRes = await call('GET', '/v1/auth/me', { bearer: adminToken });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.json.user.email, winner.json.user.email);
    assert.equal(meRes.json.user.role, 'admin');
    assert.equal(meRes.json.user.org_id, ORG);
    assert.equal(meRes.json.user.auth_mode, 'standalone_user');

    // 7. Cross-org header mismatch rejected (403 ORG_MISMATCH)
    const crossOrg = await call('GET', '/v1/auth/me', { bearer: adminToken, orgId: OTHER_ORG });
    assert.equal(crossOrg.status, 403);
    assert.equal(crossOrg.json.error.code, 'ORG_MISMATCH');

    // 8. Admin creates a rep user; rep cannot create users (403)
    const createRep = await call('POST', '/v1/auth/standalone/users', {
      bearer: adminToken,
      body: {
        email: 'rep@acme.example',
        display_name: 'Riley Rep',
        role: 'rep',
        password: 'RepSecurePassword123!',
      },
    });
    assert.equal(createRep.status, 201);
    assert.equal(createRep.json.user.role, 'rep');

    const repLogin = await call('POST', '/v1/auth/standalone/login', {
      orgId: ORG,
      body: { email: 'rep@acme.example', password: 'RepSecurePassword123!' },
    });
    assert.equal(repLogin.status, 200);
    const repToken = repLogin.json.token;

    const repForbidden = await call('POST', '/v1/auth/standalone/users', {
      bearer: repToken,
      body: {
        email: 'sneaky@acme.example',
        display_name: 'Sneaky',
        role: 'admin',
        password: 'SneakyPassword123!',
      },
    });
    assert.equal(repForbidden.status, 403);

    // 9. SCIM deactivation IMMEDIATELY revokes rep's existing token AND blocks new logins (401 USER_DEACTIVATED)
    await withOrgTx(appPool, ORG, async (client) => {
      await client.query(
        `INSERT INTO public.crm_scim_users (org_id, user_name, email, display_name, active, role)
         VALUES ($1, $2, $3, $4, false, 'rep')`,
        [ORG, 'rep@acme.example', 'REP@ACME.EXAMPLE', 'Riley Rep'],
      );
    });

    const revokedTokenRes = await call('GET', '/v1/auth/me', { bearer: repToken });
    assert.equal(revokedTokenRes.status, 401);
    assert.equal(revokedTokenRes.json.error.code, 'USER_DEACTIVATED');

    const deactivatedLogin = await call('POST', '/v1/auth/standalone/login', {
      orgId: ORG,
      body: { email: 'rep@acme.example', password: 'RepSecurePassword123!' },
    });
    assert.equal(deactivatedLogin.status, 401);
    assert.equal(deactivatedLogin.json.error.code, 'USER_DEACTIVATED');
  });

  it('enables standalone human admins to close deals, transfer pipelines, and issue quotes via crm_local_warrants while keeping strict single-use target-bound warrants for agents and reps', async () => {
    // Log in as the admin created in test 1 (or create a fresh org? reuse ORG's active admin)
    const usersRes = await call('GET', '/v1/auth/standalone/users', { bearer: STATIC_TOKEN, orgId: ORG });
    assert.equal(usersRes.status, 200);
    const adminUser = usersRes.json.users.find((u) => u.role === 'admin');
    assert.ok(adminUser);

    // Create a second active rep for warrant approval testing
    const repCreate = await call('POST', '/v1/auth/standalone/users', {
      bearer: STATIC_TOKEN,
      orgId: ORG,
      body: {
        email: 'warrant-rep@acme.example',
        display_name: 'Warrant Rep',
        role: 'rep',
        password: 'WarrantRepPassword123!',
      },
    });
    assert.equal(repCreate.status, 201);
    const repToken = (
      await call('POST', '/v1/auth/standalone/login', {
        orgId: ORG,
        body: { email: 'warrant-rep@acme.example', password: 'WarrantRepPassword123!' },
      })
    ).json.token;

    // Mint a standalone human admin token via fresh admin user so we test with real acrm_usr.* admin bearer
    const admin2Create = await call('POST', '/v1/auth/standalone/users', {
      bearer: STATIC_TOKEN,
      orgId: ORG,
      body: {
        email: 'warrant-admin@acme.example',
        display_name: 'Warrant Admin',
        role: 'admin',
        password: 'WarrantAdminPassword123!',
      },
    });
    assert.equal(admin2Create.status, 201);
    const adminToken = (
      await call('POST', '/v1/auth/standalone/login', {
        orgId: ORG,
        body: { email: 'warrant-admin@acme.example', password: 'WarrantAdminPassword123!' },
      })
    ).json.token;

    // Seed company, champion person, and 3 deals that satisfy Stage-Gate required fields & champion link
    const company = (
      await call('POST', '/v1/objects/company/records', {
        bearer: adminToken,
        body: { name: 'Bluebird Coffee', domain: 'bluebird.example' },
      })
    ).json.record;
    const person = (
      await call('POST', '/v1/objects/person/records', {
        bearer: adminToken,
        body: { first_name: 'Morgan', last_name: 'Buyer', email: 'morgan@bluebird.example', company_id: company.id },
      })
    ).json.record;

    const createReadyDeal = async (title) => {
      const created = await call('POST', '/v1/objects/deal/records', {
        bearer: adminToken,
        body: {
          title,
          company_id: company.id,
          primary_person_id: person.id,
          pipeline_slug: 'wholesale',
          stage_slug: 'inbound_application',
          amount_cents: 2_500_000,
          currency: 'USD',
          close_date: '2027-06-30',
        },
      });
      assert.equal(created.status, 201, JSON.stringify(created.json));
      const deal = created.json.record;
      const link = await call('POST', '/v1/records/links', {
        bearer: adminToken,
        body: {
          relation_slug: 'deal_buying_committee',
          source_object_slug: 'deal',
          source_record_id: deal.id,
          target_object_slug: 'person',
          target_record_id: person.id,
          role: 'champion',
        },
      });
      assert.equal(link.status, 201, JSON.stringify(link.json));
      const movedToProposal = await call('PATCH', `/v1/objects/deal/records/${deal.id}`, {
        bearer: adminToken,
        body: { stage_slug: 'proposal' },
      });
      assert.equal(movedToProposal.status, 200, JSON.stringify(movedToProposal.json));
      return movedToProposal.json.record;
    };

    const dealAdminDirect = await createReadyDeal('Standalone Admin Direct Close');
    const dealAgentGated = await createReadyDeal('Standalone Agent Gated Close');
    const dealOtherTarget = await createReadyDeal('Standalone Other Deal Target');

    // 1. Human admin closes deal directly to closed_won WITHOUT any external Action Ledger!
    const directWon = await call('PATCH', `/v1/objects/deal/records/${dealAdminDirect.id}`, {
      bearer: adminToken,
      body: { stage_slug: 'closed_won', status: 'won' },
    });
    assert.equal(directWon.status, 200, JSON.stringify(directWon.json));
    assert.equal(directWon.json.record.stage_slug, 'closed_won');

    // Verify a consumed local warrant audit record exists in crm_local_warrants!
    const consumedWarrants = await call('GET', '/v1/warrants/pending?status=consumed', { bearer: adminToken });
    assert.equal(consumedWarrants.status, 200);
    assert.equal(consumedWarrants.json.mode, 'local');
    assert.ok(
      consumedWarrants.json.warrants.some(
        (w) => w.action === 'crm.update.deal' && w.target === `deal:${dealAdminDirect.id}` && w.status === 'consumed',
      ),
      'Expected consumed local warrant row for admin direct close',
    );

    // 2. Human admin issues a quote via POST /v1/quotes/:id/issue WITHOUT external Action Ledger!
    const quoteCreate = await call('POST', `/v1/deals/${dealAdminDirect.id}/quotes`, {
      bearer: adminToken,
      body: {
        title: 'Standalone Quote v1',
        recipient_email: 'morgan@bluebird.example',
        line_items: [{ name: 'Wholesale Roaster Tier', sku: 'ROAST-1', quantity: 2, unit_price_cents: 1_250_000 }],
      },
    });
    assert.equal(quoteCreate.status, 201, JSON.stringify(quoteCreate.json));
    const quoteId = quoteCreate.json.quote.id;

    const issueRes = await call('POST', `/v1/quotes/${quoteId}/issue`, {
      bearer: adminToken,
      body: { recipient_email: 'morgan@bluebird.example' },
    });
    assert.equal(issueRes.status, 200, JSON.stringify(issueRes.json));
    assert.equal(issueRes.json.status, 'sent');
    assert.match(issueRes.json.ledgerReceiptId, /^rcpt_local_/);

    // 3. Human admin transfers deal across pipeline into closed_won WITHOUT external Action Ledger!
    const transferRes = await call('POST', `/v1/deals/${dealOtherTarget.id}/transfer-pipeline`, {
      bearer: adminToken,
      body: { pipeline_slug: 'wholesale', stage_slug: 'closed_won', notes: 'Admin signed off' },
    });
    assert.equal(transferRes.status, 200, JSON.stringify(transferRes.json));
    assert.equal(transferRes.json.to_stage_slug, 'closed_won');

    // 4. Agent CANNOT bypass warrants via MCP: gets pending_approval until human admin approves!
    const agentMint = await call('POST', '/v1/agents/principals', {
      bearer: adminToken,
      body: {
        slug: 'deal_closer_bot',
        display_name: 'Deal Closer Bot',
        role: 'admin',
        autonomy_rung: 'bounded_autonomous',
        allowed_tools: ['crm_advance_deal_stage', 'crm_update_record', 'crm_issue_quote'],
      },
    });
    assert.equal(agentMint.status, 201, JSON.stringify(agentMint.json));
    const agentKey = agentMint.json.api_key;

    // Direct crm_update_record into closed_won by agent fails closed (APPROVAL_REQUIRED)
    const directAgentFail = await call('POST', '/v1/mcp', {
      bearer: agentKey,
      body: {
        jsonrpc: '2.0',
        id: 0,
        method: 'tools/call',
        params: {
          name: 'crm_update_record',
          arguments: {
            object: 'deal',
            id: dealAgentGated.id,
            patch: { stage_slug: 'closed_won', status: 'won' },
          },
        },
      },
    });
    assert.equal(directAgentFail.json.result.isError, true);
    assert.match(directAgentFail.json.result.content[0].text, /APPROVAL_REQUIRED/);

    // Governed crm_advance_deal_stage queues a pending local warrant in crm_local_warrants
    const mcpPending = await call('POST', '/v1/mcp', {
      bearer: agentKey,
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'crm_advance_deal_stage',
          arguments: {
            deal_id: dealAgentGated.id,
            stage_slug: 'closed_won',
            patch: { status: 'won' },
          },
        },
      },
    });
    assert.equal(mcpPending.status, 200);
    assert.equal(mcpPending.json.result.structuredContent.governed, 'pending_approval');
    const pendingActionId = mcpPending.json.result.structuredContent.actionId;
    assert.match(pendingActionId, /^act_local_/);

    // Deal is STILL in 'proposal' (not closed_won!)
    const stillProposal = await call('GET', `/v1/objects/deal/records/${dealAgentGated.id}`, { bearer: adminToken });
    assert.equal(stillProposal.json.record.stage_slug, 'proposal');

    // Agent CANNOT list, inspect, or approve its own warrant (403 AGENT_ADMIN_FORBIDDEN)
    const agentListWarrants = await call('GET', '/v1/warrants/pending', { bearer: agentKey });
    assert.equal(agentListWarrants.status, 403);
    assert.equal(agentListWarrants.json.error.code, 'AGENT_ADMIN_FORBIDDEN');

    const agentInspectWarrant = await call('GET', `/v1/warrants/${pendingActionId}`, { bearer: agentKey });
    assert.equal(agentInspectWarrant.status, 403);
    assert.equal(agentInspectWarrant.json.error.code, 'AGENT_ADMIN_FORBIDDEN');

    const agentSelfApprove = await call('POST', `/v1/warrants/${pendingActionId}/approve`, { bearer: agentKey });
    assert.equal(agentSelfApprove.status, 403);
    assert.equal(agentSelfApprove.json.error.code, 'AGENT_ADMIN_FORBIDDEN');

    // Non-admin rep also CANNOT inspect or approve warrants (403 FORBIDDEN)
    const repInspect = await call('GET', `/v1/warrants/${pendingActionId}`, { bearer: repToken });
    assert.equal(repInspect.status, 403);

    const repApprove = await call('POST', `/v1/warrants/${pendingActionId}/approve`, { bearer: repToken });
    assert.equal(repApprove.status, 403);

    // Human admin can inspect the specific deep-linked warrant directly without leaking warrant_sha256
    const inspectPending = await call('GET', `/v1/warrants/${pendingActionId}`, { bearer: adminToken });
    assert.equal(inspectPending.status, 200, JSON.stringify(inspectPending.json));
    assert.equal(inspectPending.json.ok, true);
    assert.equal(inspectPending.json.mode, 'local');
    assert.equal(inspectPending.json.warrant.action_id, pendingActionId);
    assert.equal(inspectPending.json.warrant.status, 'pending');
    assert.equal(inspectPending.json.warrant.action, 'crm.update.deal');
    assert.equal(inspectPending.json.warrant.target, `deal:${dealAgentGated.id}`);
    assert.equal('warrant_sha256' in inspectPending.json.warrant, false);

    // Missing or cross-org warrant lookup returns 404 WARRANT_NOT_FOUND
    const inspectMissing = await call('GET', '/v1/warrants/act_local_0000_missing_nonexistent', { bearer: adminToken });
    assert.equal(inspectMissing.status, 404);
    assert.equal(inspectMissing.json.error.code, 'WARRANT_NOT_FOUND');

    // Human admin sees pending warrant and approves it
    const pendingList = await call('GET', '/v1/warrants/pending', { bearer: adminToken });
    assert.equal(pendingList.status, 200);
    assert.ok(pendingList.json.warrants.some((w) => w.action_id === pendingActionId && w.status === 'pending'));

    const approved = await call('POST', `/v1/warrants/${pendingActionId}/approve`, { bearer: adminToken });
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    const warrantToken = approved.json.warrant_token;
    assert.match(warrantToken, /^war_local_v1\./);

    const inspectApproved = await call('GET', `/v1/warrants/${pendingActionId}`, { bearer: adminToken });
    assert.equal(inspectApproved.status, 200);
    assert.equal(inspectApproved.json.warrant.status, 'approved');
    assert.equal('warrant_sha256' in inspectApproved.json.warrant, false);

    // 5. Substituting a DIFFERENT dealId returns 403 INVALID_WARRANT (and does NOT consume the warrant)
    const wrongTarget = await call('PATCH', `/v1/objects/deal/records/${dealOtherTarget.id}`, {
      bearer: repToken,
      extraHeaders: { 'x-archway-warrant': warrantToken },
      body: { stage_slug: 'closed_won', status: 'won' },
    });
    assert.equal(wrongTarget.status, 403);
    assert.equal(wrongTarget.json.error.code, 'INVALID_WARRANT');

    // 6. Tampering the patch payload returns 403 INVALID_WARRANT
    const tamperedPatch = await call('PATCH', `/v1/objects/deal/records/${dealAgentGated.id}`, {
      bearer: repToken,
      extraHeaders: { 'x-archway-warrant': warrantToken },
      body: { stage_slug: 'closed_won', status: 'won', amount_cents: 1 },
    });
    assert.equal(tamperedPatch.status, 403);
    assert.equal(tamperedPatch.json.error.code, 'INVALID_WARRANT');

    // 7. Redeeming on exact target + exact patch succeeds via MCP!
    const mcpRedeem = await call('POST', '/v1/mcp', {
      bearer: agentKey,
      body: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'crm_advance_deal_stage',
          arguments: {
            deal_id: dealAgentGated.id,
            stage_slug: 'closed_won',
            patch: { status: 'won' },
            warrant_token: warrantToken,
          },
        },
      },
    });
    assert.equal(mcpRedeem.status, 200);
    assert.equal(Boolean(mcpRedeem.json.result.isError), false, JSON.stringify(mcpRedeem.json));

    const closedDeal = await call('GET', `/v1/objects/deal/records/${dealAgentGated.id}`, { bearer: adminToken });
    assert.equal(closedDeal.json.record.stage_slug, 'closed_won');

    // Direct lookup now reports consumed status and receipt
    const inspectConsumed = await call('GET', `/v1/warrants/${pendingActionId}`, { bearer: adminToken });
    assert.equal(inspectConsumed.status, 200);
    assert.equal(inspectConsumed.json.warrant.status, 'consumed');
    assert.ok(inspectConsumed.json.warrant.consumed_at);
    assert.match(inspectConsumed.json.warrant.reason ?? '', /^receipt:succeeded:/);

    // 8. Replaying the consumed warrant returns 403 INVALID_WARRANT!
    const replayRes = await call('PATCH', `/v1/objects/deal/records/${dealAgentGated.id}`, {
      bearer: repToken,
      extraHeaders: { 'x-archway-warrant': warrantToken },
      body: { stage_slug: 'closed_won', status: 'won' },
    });
    assert.equal(replayRes.status, 403);
    assert.equal(replayRes.json.error.code, 'INVALID_WARRANT');

    // 9. Rejecting a rep's pending warrant prevents approval
    const dealReject = await createReadyDeal('Standalone Reject Test Deal');
    const repReq = await call('POST', `/v1/deals/${dealReject.id}/request-stage-approval`, {
      bearer: repToken,
      body: { target_stage: 'closed_won' },
    });
    assert.equal(repReq.status, 202);
    const rejectActionId = repReq.json.actionId;
    const rejectRes = await call('POST', `/v1/warrants/${rejectActionId}/reject`, {
      bearer: adminToken,
      body: { reason: 'Missing signed PO' },
    });
    assert.equal(rejectRes.status, 200);
    assert.equal(rejectRes.json.status, 'rejected');

    const approveAfterReject = await call('POST', `/v1/warrants/${rejectActionId}/approve`, { bearer: adminToken });
    assert.equal(approveAfterReject.status, 409);

    // 10. Expired pending warrant does NOT permanently wedge retries (both rep/agent and admin allocate fresh action_id)
    const dealExpiredRetry = await createReadyDeal('Standalone Expired Pending Retry Deal');
    const firstRepReq = await call('POST', `/v1/deals/${dealExpiredRetry.id}/request-stage-approval`, {
      bearer: repToken,
      body: { target_stage: 'closed_won' },
    });
    assert.equal(firstRepReq.status, 202, JSON.stringify(firstRepReq.json));
    const expiredActionId = firstRepReq.json.actionId;

    // Backdate expires_at while row remains in 'pending' status
    await withOrgTx(appPool, ORG, async (client) => {
      await client.query(
        `UPDATE public.crm_local_warrants
         SET expires_at = now() - interval '5 minutes'
         WHERE org_id = $1 AND action_id = $2`,
        [ORG, expiredActionId],
      );
    });

    // Rep retries exact same request -> fresh action_id allocated and approvable by admin
    const retryRepReq = await call('POST', `/v1/deals/${dealExpiredRetry.id}/request-stage-approval`, {
      bearer: repToken,
      body: { target_stage: 'closed_won' },
    });
    assert.equal(retryRepReq.status, 202, JSON.stringify(retryRepReq.json));
    const freshRepActionId = retryRepReq.json.actionId;
    assert.notEqual(freshRepActionId, expiredActionId);

    const approveFresh = await call('POST', `/v1/warrants/${freshRepActionId}/approve`, { bearer: adminToken });
    assert.equal(approveFresh.status, 200, JSON.stringify(approveFresh.json));
    assert.match(approveFresh.json.warrant_token, /^war_local_v1\./);

    // Admin retrying exact same idempotencyKey after an expired pending warrant succeeds with fresh auto-approved warrant,
    // and AsyncLocalStorage actor always beats spoofed req.metadata.actor_role
    const directLedger = new PostgresLocalActionLedger({
      pool: appPool,
      signingSecret: 'standalone_test_auth_secret_at_least_32_bytes_ok',
      defaultOrgId: ORG,
    });
    const repActor = {
      orgId: ORG,
      actorId: 'user:rep-expiry-test',
      actorKind: 'person',
      sourceKind: 'ui',
      role: 'rep',
      teamIds: [],
    };
    const adminActor = {
      orgId: ORG,
      actorId: 'user:admin-expiry-test',
      actorKind: 'person',
      sourceKind: 'ui',
      role: 'admin',
      teamIds: [],
    };
    const sharedProposal = {
      action: 'crm.update.deal',
      target: `deal:${dealExpiredRetry.id}`,
      subject: `org:${ORG}`,
      input: { stage_slug: 'closed_won' },
      risk: 'high',
      idempotencyKey: `expired_pending_admin_retry_${dealExpiredRetry.id}`,
    };

    const spoofedRepProposal = await runWithLocalLedgerActor(repActor, () =>
      directLedger.propose({
        ...sharedProposal,
        metadata: {
          org_id: OTHER_ORG,
          actor_id: 'user:spoofed-admin',
          actor_role: 'admin',
          actor_kind: 'human',
        },
      }),
    );
    assert.equal(spoofedRepProposal.status, 'pending_approval', 'Spoofed metadata.actor_role must not auto-approve a rep');

    await withOrgTx(appPool, ORG, async (client) => {
      await client.query(
        `UPDATE public.crm_local_warrants
         SET expires_at = now() - interval '5 minutes'
         WHERE org_id = $1 AND action_id = $2`,
        [ORG, spoofedRepProposal.actionId],
      );
    });

    const adminRetry = await runWithLocalLedgerActor(adminActor, () => directLedger.propose(sharedProposal));
    assert.equal(adminRetry.status, 'approved');
    assert.notEqual(adminRetry.actionId, spoofedRepProposal.actionId);
    const verifiedAdminRetry = await runWithLocalLedgerActor(adminActor, () =>
      directLedger.verifyWarrant(adminRetry.warrantToken, sharedProposal.action, {
        target: sharedProposal.target,
        subject: sharedProposal.subject,
      }),
    );
    assert.equal(verifiedAdminRetry.valid, true);

    // 11. External Action Ledger mode returns { ok: true, mode: 'external', warrant: null } on GET /v1/warrants/:actionId
    const externalApp = createCrmApp({
      repo: new CrmRepository(appPool),
      mail,
      events,
      ledger: {
        propose: async () => ({ status: 'pending_approval', actionId: 'act_ext_1', approvalUrl: 'https://ledger.example/requests/act_ext_1' }),
        dryRun: async () => ({ verdict: 'require_approval', reason: 'External ledger', source: 'action_ledger' }),
        verifyWarrant: async () => ({ valid: false, actionId: '', warrantToken: '', reason: 'external' }),
        complete: async () => ({ receiptId: 'rcpt_ext_1', status: 'succeeded' }),
        recordReceipt: async () => ({ receiptId: 'rcpt_ext_1', status: 'succeeded' }),
      },
      mailFrom: 'quotes@standalone.example',
      replyToDomain: 'inbound.standalone.example',
      replySigningSecret: 'standalone_test_reply_secret_at_least_32_bytes_ok',
      portalSigningSecret: 'standalone_test_portal_secret_at_least_32_bytes_ok',
      standaloneAuthSecret: 'standalone_test_auth_secret_at_least_32_bytes_ok',
      portalsBaseUrl: 'https://portals.standalone.example',
      auth: { standaloneToken: STATIC_TOKEN, defaultOrgId: ORG },
    }).app;
    const extRes = await externalApp.fetch(
      new Request(`http://local/v1/warrants/${pendingActionId}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${adminToken}` },
      }),
    );
    assert.equal(extRes.status, 200);
    assert.deepEqual(await extRes.json(), { ok: true, mode: 'external', warrant: null });
  });
});
