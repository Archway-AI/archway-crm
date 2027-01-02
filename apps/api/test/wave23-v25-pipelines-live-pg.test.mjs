import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { CRM_MCP_TOOLS } from '@archwayai/crm-mcp';
import { createCrmClient } from '../../../packages/sdk/dist/index.js';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

function createMockActionLedger() {
  let seq = 0;
  const warrants = new Map();
  const completed = [];
  return {
    warrants,
    completed,
    async propose(input) {
      seq += 1;
      const actionId = `act_v25_${seq}`;
      const token = `war_v1_valid_${actionId}`;
      warrants.set(token, { actionId, action: input.action, orgId: input.orgId });
      return {
        status: 'pending_approval',
        actionId,
        approvalUrl: `https://ledger.archwayai.com/approvals/${actionId}`,
        token,
      };
    },
    async verifyWarrant(token, expectedAction) {
      const rec = warrants.get(token);
      if (!rec) {
        return { valid: false, reason: 'Unknown or unapproved warrant token' };
      }
      if (expectedAction && rec.action !== expectedAction) {
        return { valid: false, reason: `Warrant action mismatch: expected ${expectedAction}, got ${rec.action}` };
      }
      return { valid: true, actionId: rec.actionId, warrantToken: token };
    },
    async complete(actionId, warrantToken, outcome, providerRef) {
      const receiptId = `rcpt_${actionId}`;
      completed.push({ actionId, warrantToken, outcome, providerRef, receiptId });
      return { receiptId };
    },
  };
}

describe('Wave 23 Live Postgres 18 FORCE RLS v2.5.0 Multi-Pipeline Customization & Governed Agent Authoring E2E', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let app;
  let mockLedger;

  const RUN_ID = Date.now().toString(36);
  const ORG_A = `org_w23_a_${RUN_ID}`;
  const ORG_B = `org_w23_b_${RUN_ID}`;
  const TOKEN = 'wave23_live_token';

  let activeAgentKey = '';
  let shadowAgentKey = '';
  let companyAId = '';
  let personAId = '';
  let dealAId = '';

  const authHeaders = (orgId = ORG_A, actorId = 'alice', role = 'admin') => ({
    authorization: `Bearer ${TOKEN}`,
    'x-archway-org-id': orgId,
    'x-archway-actor-id': actorId,
    'x-archway-role': role,
    'content-type': 'application/json',
  });

  const agentHeaders = (key) => ({
    authorization: `Bearer ${key}`,
    'content-type': 'application/json',
  });

  const apiJson = async (path, opts = {}) => {
    const res = await app.request(path, opts);
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }
    return { status: res.status, headers: res.headers, json, text };
  };

  // Agent keys write through MCP; REST refuses them.
  const agentTool = async (name, args) => {
    const res = await apiJson('/v1/mcp', {
      method: 'POST',
      headers: agentHeaders(activeAgentKey),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return res.json.result;
  };

  before(async () => {
    process.env.CRM_LIVE_DOMAIN_ENRICH = '0';
    process.env.CRM_AUTO_ENRICH = '0';
    adminPool = createCrmPool(ADMIN_URL);
    await applyCrmMigrations(adminPool, {
      appRole: 'crm_app',
      appPassword: 'crm_app_wave23_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave23_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    mockLedger = createMockActionLedger();
    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      ledger: mockLedger,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'wave23_reply_signing_secret_32_bytes_ok',
      portalSigningSecret: 'wave23_portal_signing_secret_32_bytes_ok',
      webhookMasterSecret: 'wave23_webhook_master_secret_32_bytes_ok',
      vaultMasterKey: 'wave23_vault_master_key_32_bytes_ok_1234',
      portalsBaseUrl: 'https://portals.crm.archwayai.com',
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
    });
    app = created.app;

    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'),
    );
    for (const orgId of [ORG_A, ORG_B]) {
      const applyRes = await apiJson('/v1/config/apply', {
        method: 'POST',
        headers: authHeaders(orgId),
        body: JSON.stringify({ pack, dryRun: false }),
      });
      assert.equal(applyRes.status, 200, JSON.stringify(applyRes.json));
    }

    // Create seed company, contact, and deal in Org A
    const coRes = await apiJson('/v1/objects/company/records', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({ name: 'Vertex Channel Co', domain: 'vertexchannel.example' }),
    });
    assert.equal(coRes.status, 201);
    companyAId = coRes.json.record.id;

    const pRes = await apiJson('/v1/objects/person/records', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        first_name: 'Maya',
        last_name: 'Lin',
        primary_email: 'maya@vertexchannel.example',
        company_id: companyAId,
      }),
    });
    assert.equal(pRes.status, 201);
    personAId = pRes.json.record.id;

    const initialPipelines = await apiJson('/v1/pipelines', { headers: authHeaders(ORG_A) });
    assert.equal(initialPipelines.status, 200);
    const defaultPip = initialPipelines.json.pipelines[0];
    const firstStage = defaultPip.stages[0];

    const dealRes = await apiJson('/v1/objects/deal/records', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        title: 'Vertex Enterprise Rollout',
        pipeline_slug: defaultPip.slug,
        stage_slug: firstStage.slug,
        amount_cents: 4500000,
        currency: 'USD',
        company_id: companyAId,
        primary_person_id: personAId,
      }),
    });
    assert.equal(dealRes.status, 201);
    dealAId = dealRes.json.record.id;

    // Mint one bounded_autonomous agent key (admin) and one shadow_mode agent key (admin)
    const ag1 = await apiJson('/v1/agents/principals', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        slug: 'revops_builder_bot',
        display_name: 'RevOps Builder Bot',
        role: 'admin',
        autonomy_rung: 'bounded_autonomous',
        allowed_tools: CRM_MCP_TOOLS.map((t) => t.name),
      }),
    });
    assert.equal(ag1.status, 201, JSON.stringify(ag1.json));
    activeAgentKey = ag1.json.api_key ?? ag1.json.token;

    const ag2 = await apiJson('/v1/agents/principals', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        slug: 'shadow_pipeline_bot',
        display_name: 'Shadow Pipeline Bot',
        role: 'admin',
        autonomy_rung: 'shadow_mode',
        allowed_tools: CRM_MCP_TOOLS.map((t) => t.name),
      }),
    });
    assert.equal(ag2.status, 201, JSON.stringify(ag2.json));
    shadowAgentKey = ag2.json.api_key ?? ag2.json.token;
  });

  after(async () => {
    await appPool?.end();
    await adminPool?.end();
  });

  it('1. lists pipelines with starter templates, creates a second custom pipeline, updates metadata, and syncs /v1/config/export', async () => {
    const listRes = await apiJson('/v1/pipelines', { headers: authHeaders(ORG_A) });
    assert.equal(listRes.status, 200);
    assert.ok(listRes.json.pipelines.length >= 1);
    assert.equal(listRes.json.starter_templates.length, 4);

    // Create a second pipeline (Partner Channel, EUR) with Stage-Gate Blueprint
    const createRes = await apiJson('/v1/pipelines', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        slug: 'partner_channel',
        name: 'Partner Channel',
        description: 'Agency and reseller channel motions',
        currency: 'EUR',
        is_default: false,
        stages: [
          { slug: 'intro_fit', name: 'Intro & Fit', probability_bps: 2000, stage_category: 'open', rotting_days: 14 },
          {
            slug: 'tech_review',
            name: 'Technical Alignment',
            probability_bps: 5000,
            stage_category: 'open',
            rotting_days: 10,
            stage_gate: {
              required_fields: ['amount_cents', 'close_date'],
              required_link_roles: ['champion'],
              rules: [],
              requires_approval: true,
            },
          },
          { slug: 'active_partner', name: 'Active Partner', probability_bps: 10000, stage_category: 'won' },
          { slug: 'declined', name: 'Declined', probability_bps: 0, stage_category: 'lost' },
        ],
      }),
    });
    assert.equal(createRes.status, 201, JSON.stringify(createRes.json));
    assert.equal(createRes.json.pipeline.slug, 'partner_channel');
    assert.equal(createRes.json.pipeline.currency, 'EUR');
    assert.equal(createRes.json.pipeline.stages.length, 4);

    // Update pipeline metadata & verify board loads for the new pipeline
    const patchRes = await apiJson('/v1/pipelines/partner_channel', {
      method: 'PATCH',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({ name: 'EMEA Partner Channel', description: 'Updated partner motion' }),
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.json.pipeline.name, 'EMEA Partner Channel');

    const boardRes = await apiJson('/v1/pipelines/partner_channel/board', { headers: authHeaders(ORG_A) });
    assert.equal(boardRes.status, 200);
    assert.equal(boardRes.json.pipeline.slug, 'partner_channel');
    assert.equal(boardRes.json.columns.length, 4);
    assert.ok(boardRes.json.availablePipelines.some((p) => p.slug === 'partner_channel'));

    // Verify /v1/config/export reflects live pipelines without drift
    const exportRes = await apiJson('/v1/config/export', { headers: authHeaders(ORG_A) });
    assert.equal(exportRes.status, 200);
    const exportedPips = exportRes.json.pack?.resources?.pipelines ?? [];
    assert.ok(exportedPips.some((p) => p.slug === 'partner_channel' && p.name === 'EMEA Partner Channel'));

    // Cross-tenant FORCE RLS: Org B must NOT see Org A's partner_channel pipeline
    const orgBRes = await apiJson('/v1/pipelines/partner_channel', { headers: authHeaders(ORG_B) });
    assert.equal(orgBRes.status, 404);
  });

  it('2. adds, reorders, and safely deletes stages with dry-run impact preview and atomic deal migration (zero orphans)', async () => {
    // Add a new stage at position 1
    const addStage = await apiJson('/v1/pipelines/partner_channel/stages', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        slug: 'security_audit',
        name: 'Security Audit',
        position: 1,
        probability_bps: 3500,
        stage_category: 'open',
        rotting_days: 7,
      }),
    });
    assert.equal(addStage.status, 201, JSON.stringify(addStage.json));
    assert.equal(addStage.json.pipeline.stages[1].slug, 'security_audit');
    assert.equal(addStage.json.pipeline.stages.length, 5);

    // Put a live deal into security_audit
    const pDeal = await apiJson('/v1/objects/deal/records', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        title: 'Channel Pilot Deal',
        pipeline_slug: 'partner_channel',
        stage_slug: 'security_audit',
        amount_cents: 1200000,
        currency: 'EUR',
        company_id: companyAId,
      }),
    });
    assert.equal(pDeal.status, 201);
    const pDealId = pDeal.json.record.id;

    // Dry-run stage deletion reports affected_deals = 1 without deleting
    const dryRes = await apiJson('/v1/pipelines/partner_channel/stages/security_audit?dry_run=true', {
      method: 'DELETE',
      headers: authHeaders(ORG_A),
    });
    assert.equal(dryRes.status, 200);
    assert.equal(dryRes.json.dry_run, true);
    assert.equal(dryRes.json.affected_deals, 1);

    // Deleting stage with deals and NO migrate_to_stage_slug fails with 409 (no orphan deals!)
    const blockedDel = await apiJson('/v1/pipelines/partner_channel/stages/security_audit', {
      method: 'DELETE',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({}),
    });
    assert.equal(blockedDel.status, 409);
    assert.equal(blockedDel.json.error.code, 'STAGE_HAS_ACTIVE_DEALS');

    // Deleting with migrate_to_stage_slug atomically moves the deal to intro_fit and removes security_audit
    const okDel = await apiJson('/v1/pipelines/partner_channel/stages/security_audit', {
      method: 'DELETE',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({ migrate_to_stage_slug: 'intro_fit' }),
    });
    assert.equal(okDel.status, 200, JSON.stringify(okDel.json));
    assert.equal(okDel.json.migrated_deals, 1);
    assert.equal(okDel.json.pipeline.stages.length, 4);

    // Verify deal landed in intro_fit
    const movedDeal = await apiJson(`/v1/objects/deal/records/${pDealId}`, { headers: authHeaders(ORG_A) });
    assert.equal(movedDeal.status, 200);
    assert.equal(movedDeal.json.record.stage_slug, 'intro_fit');
  });

  it('3. enforces Stage-Gate Blueprints and Action Ledger warrants on cross-pipeline deal transfers', async () => {
    // Attempt transfer into partner_channel/tech_review (missing close_date + champion link -> 422)
    const gateFail = await apiJson(`/v1/deals/${dealAId}/transfer-pipeline`, {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({ pipeline_slug: 'partner_channel', stage_slug: 'tech_review' }),
    });
    assert.equal(gateFail.status, 422, JSON.stringify(gateFail.json));
    assert.equal(gateFail.json.error.code, 'VALIDATION_OR_STAGE_GATE_FAILED');

    // Transfer into open ungated intro_fit succeeds cleanly
    const transferOk = await apiJson(`/v1/deals/${dealAId}/transfer-pipeline`, {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        pipeline_slug: 'partner_channel',
        stage_slug: 'intro_fit',
        notes: 'Routed to EMEA partner team',
      }),
    });
    assert.equal(transferOk.status, 200, JSON.stringify(transferOk.json));
    assert.equal(transferOk.json.to_pipeline_slug, 'partner_channel');
    assert.equal(transferOk.json.to_stage_slug, 'intro_fit');

    // Agent transferring deal into won stage (active_partner) WITHOUT warrant gets pending_approval with approvalUrl
    const restRefused = await apiJson(`/v1/deals/${dealAId}/transfer-pipeline`, {
      method: 'POST',
      headers: agentHeaders(activeAgentKey),
      body: JSON.stringify({ pipeline_slug: 'partner_channel', stage_slug: 'active_partner' }),
    });
    assert.equal(restRefused.status, 403, JSON.stringify(restRefused.json));
    assert.equal(restRefused.json.error.code, 'AGENT_SCOPED_TO_MCP');

    const transfer = { deal_id: dealAId, pipeline_slug: 'partner_channel', stage_slug: 'active_partner' };
    const agentWonFail = (await agentTool('crm_transfer_deal_pipeline', transfer)).structuredContent;
    assert.equal(agentWonFail.governed, 'pending_approval', JSON.stringify(agentWonFail));
    assert.ok(agentWonFail.approvalUrl);

    // Retry with verified warrant minted by ledger.propose -> succeeds!
    const agentWonOk = await agentTool('crm_transfer_deal_pipeline', {
      ...transfer,
      warrant_token: `war_v1_valid_${agentWonFail.actionId}`,
    });
    assert.equal(agentWonOk.structuredContent?.deal?.status, 'won', JSON.stringify(agentWonOk));

    // Security regression (HIGH #1): downgrading a 'won' stage to 'open' without warrant is blocked as gate weakening
    const catDowngrade = (
      await agentTool('crm_manage_pipeline_stages', {
        action: 'update',
        pipeline_slug: 'partner_channel',
        stage_slug: 'active_partner',
        stage: { stage_category: 'open' },
      })
    ).structuredContent;
    assert.equal(catDowngrade.governed, 'pending_approval', JSON.stringify(catDowngrade));

    // Security regression (HIGH #3): non-admin human rep cannot bypass requires_approval on transfer-pipeline
    const repGateDeal = await apiJson('/v1/objects/deal/records', {
      method: 'POST',
      headers: authHeaders(ORG_A, 'rep_bob', 'rep'),
      body: JSON.stringify({
        title: 'Rep Gated Transfer Deal',
        pipeline_slug: 'partner_channel',
        stage_slug: 'intro_fit',
        amount_cents: 500000,
        currency: 'EUR',
        close_date: '2026-12-31',
        company_id: companyAId,
      }),
    });
    assert.equal(repGateDeal.status, 201);
    const repLink = await apiJson('/v1/records/links', {
      method: 'POST',
      headers: authHeaders(ORG_A, 'rep_bob', 'rep'),
      body: JSON.stringify({
        relation_slug: 'deal_buying_committee',
        source_object_slug: 'deal',
        source_record_id: repGateDeal.json.record.id,
        target_object_slug: 'person',
        target_record_id: personAId,
        role: 'champion',
      }),
    });
    assert.equal(repLink.status, 201);
    const repApprovalBypass = await apiJson(`/v1/deals/${repGateDeal.json.record.id}/transfer-pipeline`, {
      method: 'POST',
      headers: authHeaders(ORG_A, 'rep_bob', 'rep'),
      body: JSON.stringify({ pipeline_slug: 'partner_channel', stage_slug: 'tech_review' }),
    });
    assert.equal(repApprovalBypass.status, 403, JSON.stringify(repApprovalBypass.json));
    assert.equal(repApprovalBypass.json.error.code, 'APPROVAL_REQUIRED');

    // Security regression (MEDIUM #10): non-admin human rep cannot call GET /v1/config/export
    const repExport = await apiJson('/v1/config/export', { headers: authHeaders(ORG_A, 'rep_bob', 'rep') });
    assert.equal(repExport.status, 403);
  });

  it('4. enforces two-tier agent governance: shadow-mode queueing, Stage-Gate weakening warrants, workspace channel policy, and 104-tool MCP', async () => {
    // 4a. Shadow-mode agent can read pipelines, but direct mutations are blocked with 403 SHADOW_MODE_ONLY
    const shadowRead = await apiJson('/v1/pipelines', { headers: agentHeaders(shadowAgentKey) });
    assert.equal(shadowRead.status, 200);
    const shadowCreate = await apiJson('/v1/pipelines', {
      method: 'POST',
      headers: agentHeaders(shadowAgentKey),
      body: JSON.stringify({
        slug: 'shadow_only_pip',
        name: 'Shadow Only Pipeline',
        currency: 'USD',
        stages: [{ slug: 'lead', name: 'Lead', probability_bps: 1000, stage_category: 'open' }],
      }),
    });
    assert.equal(shadowCreate.status, 403, JSON.stringify(shadowCreate.json));
    assert.equal(shadowCreate.json.error.code, 'SHADOW_MODE_ONLY');
    const notCreated = await apiJson('/v1/pipelines/shadow_only_pip', { headers: authHeaders(ORG_A) });
    assert.equal(notCreated.status, 404);

    // 4b. Agent trying to WEAKEN Stage-Gate Blueprint (drop requires_approval / required_fields) without warrant -> pending_approval
    const weaken = (required_fields, required_link_roles, extra = {}) =>
      agentTool('crm_manage_pipeline_stages', {
        action: 'update',
        pipeline_slug: 'partner_channel',
        stage_slug: 'tech_review',
        stage: { stage_gate: { required_fields, required_link_roles, rules: [], requires_approval: false } },
        ...extra,
      });
    const weakFail = (await weaken([], [])).structuredContent;
    assert.equal(weakFail.governed, 'pending_approval', JSON.stringify(weakFail));
    assert.ok(weakFail.approvalUrl);

    // Retry weakening with verified warrant -> succeeds with weakening report
    const weakOk = await weaken(['amount_cents'], ['champion'], {
      warrant_token: `war_v1_valid_${weakFail.actionId}`,
    });
    assert.equal(weakOk.structuredContent?.weakening?.weakened, true, JSON.stringify(weakOk));

    // 4c. Workspace policy: setting agents.data_model = 'no_one' blocks MCP pipeline mutations
    const polUpdate = await apiJson('/v1/governance/policies', {
      method: 'PUT',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        policy: { agents: { data_model: 'no_one' } },
      }),
    });
    assert.equal(polUpdate.status, 200, JSON.stringify(polUpdate.json));

    const denied = await agentTool('crm_manage_pipeline', {
      action: 'create',
      slug: 'policy_blocked_pip',
      name: 'Policy Blocked',
      currency: 'USD',
      stages: [{ slug: 's1', name: 'S1', probability_bps: 2000, stage_category: 'open' }],
    });
    assert.equal(denied.isError, true, JSON.stringify(denied));
    assert.match(denied.content[0].text, /WORKSPACE_POLICY_DENIED/);

    // Restore agents.data_model = 'owners_and_admins'
    await apiJson('/v1/governance/policies', {
      method: 'PUT',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        policy: { agents: { data_model: 'owners_and_admins' } },
      }),
    });

    // 4d. MCP tools/list returns 104 tools and crm_list_pipelines + crm_manage_pipeline work end to end
    const mcpList = await apiJson('/v1/mcp', {
      method: 'POST',
      headers: agentHeaders(activeAgentKey),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(mcpList.status, 200);
    assert.equal(mcpList.json.result.tools.length, 104, 'Expected 104 MCP tools');

    const mcpCreate = await apiJson('/v1/mcp', {
      method: 'POST',
      headers: agentHeaders(activeAgentKey),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'crm_manage_pipeline',
          arguments: {
            action: 'create',
            slug: 'renewals_bot_pip',
            name: 'Renewals Motion',
            currency: 'USD',
            stages: [
              { slug: 'health_check', name: 'Health Check', probability_bps: 4000, stage_category: 'open', rotting_days: 14 },
              { slug: 'renewed', name: 'Renewed', probability_bps: 10000, stage_category: 'won' },
            ],
          },
        },
      }),
    });
    assert.equal(mcpCreate.status, 200, JSON.stringify(mcpCreate.json));
    assert.equal(mcpCreate.json.result.structuredContent.pipeline.slug, 'renewals_bot_pip');

    // MCP archive without warrant triggers Action Ledger pending_approval, then succeeds with warrant!
    const mcpArchiveGate = await apiJson('/v1/mcp', {
      method: 'POST',
      headers: agentHeaders(activeAgentKey),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'crm_manage_pipeline',
          arguments: { action: 'archive', slug: 'renewals_bot_pip' },
        },
      }),
    });
    assert.equal(mcpArchiveGate.status, 200);
    const gateBody = mcpArchiveGate.json.result.structuredContent;
    assert.equal(gateBody.governed, 'pending_approval');
    assert.ok(gateBody.actionId);

    // With default agents.deletion = 'no_one', even a valid warrant is blocked by Workspace Policy
    const mcpArchivePolicyDenied = await apiJson('/v1/mcp', {
      method: 'POST',
      headers: agentHeaders(activeAgentKey),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'crm_manage_pipeline',
          arguments: {
            action: 'archive',
            slug: 'renewals_bot_pip',
            warrant_token: `war_v1_valid_${gateBody.actionId}`,
          },
        },
      }),
    });
    assert.equal(mcpArchivePolicyDenied.status, 200);
    assert.equal(mcpArchivePolicyDenied.json.result?.isError, true, JSON.stringify(mcpArchivePolicyDenied.json));
    assert.match(
      JSON.stringify(mcpArchivePolicyDenied.json),
      /WORKSPACE_POLICY_DENIED|deletion/i,
      'Expected WORKSPACE_POLICY_DENIED when agents.deletion is no_one',
    );

    // Once workspace owner enables agents.deletion = 'owners_and_admins', the warranted archive succeeds
    await apiJson('/v1/governance/policies', {
      method: 'PUT',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        policy: { agents: { data_model: 'owners_and_admins', deletion: 'owners_and_admins' } },
      }),
    });
    const mcpArchiveOk = await apiJson('/v1/mcp', {
      method: 'POST',
      headers: agentHeaders(activeAgentKey),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'crm_manage_pipeline',
          arguments: {
            action: 'archive',
            slug: 'renewals_bot_pip',
            warrant_token: `war_v1_valid_${gateBody.actionId}`,
          },
        },
      }),
    });
    assert.equal(mcpArchiveOk.status, 200, JSON.stringify(mcpArchiveOk.json));
    assert.equal(mcpArchiveOk.json.result.structuredContent.archived, true);
  });

  it('5. supports /ask natural-language pipeline proposal + apply, safe pipeline archival with deal migration, and TypeScript SDK', async () => {
    // Ask v2.5 detects natural-language pipeline creation and emits pipeline_proposals
    const askRes = await apiJson('/v1/agent/ask/v2', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        question: 'Create an Enterprise Direct pipeline with stages Discovery, Security Review, Commercials, Closed Won',
        route_context: '/ask',
      }),
    });
    assert.equal(askRes.status, 200, JSON.stringify(askRes.json));
    assert.ok(Array.isArray(askRes.json.pipeline_proposals) && askRes.json.pipeline_proposals.length >= 1);
    const proposal = askRes.json.pipeline_proposals[0];
    assert.equal(proposal.action, 'create_pipeline');

    const applyProp = await apiJson('/v1/agent/ask/apply-pipeline', {
      method: 'POST',
      headers: authHeaders(ORG_A),
      body: JSON.stringify(proposal),
    });
    assert.equal(applyProp.status, 200, JSON.stringify(applyProp.json));
    assert.equal(applyProp.json.applied, true);
    assert.equal(applyProp.json.pipeline.slug, proposal.pipeline_slug);

    // Safe pipeline archival with live deals: archive partner_channel and migrate its deals to the default pipeline
    const listBefore = await apiJson('/v1/pipelines', { headers: authHeaders(ORG_A) });
    const defaultPip = listBefore.json.pipelines.find((p) => p.is_default);
    const defaultStage = defaultPip.stages[0];

    const blockedArchive = await apiJson('/v1/pipelines/partner_channel', {
      method: 'DELETE',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({ mode: 'archive' }),
    });
    assert.equal(blockedArchive.status, 409);
    assert.equal(blockedArchive.json.error.code, 'PIPELINE_HAS_ACTIVE_DEALS');

    const archiveOk = await apiJson('/v1/pipelines/partner_channel', {
      method: 'DELETE',
      headers: authHeaders(ORG_A),
      body: JSON.stringify({
        mode: 'archive',
        migrate_to_pipeline_slug: defaultPip.slug,
        migrate_to_stage_slug: defaultStage.slug,
      }),
    });
    assert.equal(archiveOk.status, 200, JSON.stringify(archiveOk.json));
    assert.equal(archiveOk.json.archived, true);
    assert.ok(archiveOk.json.migrated_deals >= 2);

    // TypeScript SDK live verification against Hono app.request
    const sdk = createCrmClient({
      baseUrl: 'http://crm.test',
      token: TOKEN,
      orgId: ORG_A,
      actorId: 'alice',
      role: 'admin',
      fetchImpl: (url, init) => app.request(new URL(String(url)).pathname + new URL(String(url)).search, init),
    });
    const sdkList = await sdk.listPipelines({ includeArchived: true });
    assert.equal(sdkList.ok, true);
    assert.ok(sdkList.pipelines.some((p) => p.slug === 'partner_channel' && p.archived_at !== null));

    // Unarchive via SDK
    const unarchived = await sdk.updatePipeline('partner_channel', { unarchive: true });
    assert.equal(unarchived.pipeline.archived_at, null);
  });
});
