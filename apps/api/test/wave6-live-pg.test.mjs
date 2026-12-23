import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  withOrgTx,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Wave 6 Live Postgres 18 FORCE RLS E2E: Hybrid Search, Reply-Intent Agent & Simulation Sandbox', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let app;

  const ORG_A = 'org_wave6_alpha';
  const ORG_B = 'org_wave6_beta';
  const TOKEN = 'wave6_live_token';

  const authHeaders = (orgId = ORG_A) => ({
    authorization: `Bearer ${TOKEN}`,
    'x-archway-org-id': orgId,
    'content-type': 'application/json',
  });

  before(async () => {
    adminPool = createCrmPool(ADMIN_URL);
    await applyCrmMigrations(adminPool, {
      appRole: 'crm_app',
      appPassword: 'crm_app_wave6_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave6_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'replies.archwayai.com',
      replySigningSecret: 'wave6_secret_minimum_32_bytes_value',
      ledger: {
        propose: async () => ({
          status: 'approved',
          actionId: 'act_w6_1',
          warrantToken: 'war_w6_1',
        }),
        dryRun: async (input) => ({
          verdict: input.risk === 'high' ? 'require_approval' : 'auto_approve',
          reason: 'Mock Action Ledger dry-run policy evaluation',
          policyId: 'pol_w6_high_risk',
          source: 'action_ledger',
        }),
        verifyWarrant: async (token) => ({
          valid: token === 'war_w6_1',
          actionId: 'act_w6_1',
          warrantToken: token,
        }),
        complete: async () => ({ receiptId: 'rcpt_w6_1', status: 'succeeded' }),
      },
      auth: { standaloneToken: TOKEN, defaultOrgId: ORG_A },
    });
    app = created.app;

    const pack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'),
    );
    for (const orgId of [ORG_A, ORG_B]) {
      const res = await app.fetch(
        new Request('http://local/v1/config', {
          method: 'PUT',
          headers: authHeaders(orgId),
          body: JSON.stringify({ pack, dryRun: false }),
        }),
      );
      assert.equal(res.status, 200);
    }
  });

  after(async () => {
    if (appPool) await appPool.end();
    if (adminPool) await adminPool.end();
  });

  it('runs tenant-isolated Hybrid Search, Reply-Intent Classification (including zero-lag opt-out), and Zero-Write Simulation', async () => {
    // Seed Org A and Org B records
    const compA = await app
      .fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            name: 'Alpine Cold-Chain Logistics',
            domain_norm: 'alpinecold.example',
            industry: 'Cold Chain Wholesale',
          }),
        }),
      )
      .then((r) => r.json());
    const personA = await app
      .fetch(
        new Request('http://local/v1/objects/person/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            first_name: 'Elena',
            last_name: 'Vance',
            primary_email_norm: 'elena@alpinecold.example',
            title: 'VP Procurement',
            company_id: compA.record.id,
            consent_state: 'granted',
          }),
        }),
      )
      .then((r) => r.json());
    const dealA = await app
      .fetch(
        new Request('http://local/v1/objects/deal/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Alpine Regional Pallet Rollout',
            pipeline_slug: 'wholesale',
            stage_slug: 'inbound_application',
            amount_cents: 6500000,
            currency: 'USD',
            company_id: compA.record.id,
            primary_person_id: personA.record.id,
          }),
        }),
      )
      .then((r) => r.json());

    // Seed Org B confidential deal to verify zero cross-tenant search leakage
    await app.fetch(
      new Request('http://local/v1/objects/deal/records', {
        method: 'POST',
        headers: authHeaders(ORG_B),
        body: JSON.stringify({
          title: 'Secret Beta Cold-Chain Acquisition',
          pipeline_slug: 'wholesale',
          stage_slug: 'inbound_application',
          amount_cents: 99900000,
          currency: 'USD',
        }),
      }),
    );

    // 1. Hybrid Search strictly scoped to Org A (zero Org B leakage)
    const searchRes = await app.fetch(
      new Request('http://local/v1/search/hybrid', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ query: 'cold chain pallet wholesale', limit: 10 }),
      }),
    );
    assert.equal(searchRes.status, 200);
    const searchJson = await searchRes.json();
    assert.ok(searchJson.hits.length >= 1);
    assert.ok(searchJson.hits.some((h) => h.record_id === dealA.record.id));
    assert.ok(!searchJson.hits.some((h) => String(h.title).includes('Secret Beta')));

    // 2. Reply-Intent Agent: pricing_objection creates pending proposal surfaced in /v1/today
    const replyRes = await app.fetch(
      new Request('http://local/v1/agents/classify-reply', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          from_email: 'elena@alpinecold.example',
          subject: 'Re: Alpine Pallet Rollout',
          body_text: 'Can we look at a 10% discount and Net-45 terms? Slightly over budget.',
        }),
      }),
    );
    assert.equal(replyRes.status, 201);
    const replyJson = await replyRes.json();
    assert.equal(replyJson.classification.intent, 'pricing_objection');
    assert.ok(replyJson.proposal.id);

    const todayA = await app
      .fetch(new Request('http://local/v1/today', { headers: authHeaders(ORG_A) }))
      .then((r) => r.json());
    assert.ok(todayA.agentProposals.some((p) => p.id === replyJson.proposal.id));

    const todayB = await app
      .fetch(new Request('http://local/v1/today', { headers: authHeaders(ORG_B) }))
      .then((r) => r.json());
    assert.equal(todayB.agentProposals.length, 0);

    // Decide proposal via /v1/agent-proposals/:id/decide
    const decideRes = await app.fetch(
      new Request(`http://local/v1/agent-proposals/${replyJson.proposal.id}/decide`, {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ decision: 'approve' }),
      }),
    );
    assert.equal(decideRes.status, 200);
    const decideJson = await decideRes.json();
    assert.equal(decideJson.status, 'executed');
    assert.equal(decideJson.ledgerReceiptId, 'rcpt_w6_1');

    // 3. Zero-Write Agent Simulation Sandbox (stage_move to approval-gated closed_won + Action Ledger dry-run)
    const simRes = await app.fetch(
      new Request('http://local/v1/agents/simulate', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          kind: 'stage_move',
          deal_id: dealA.record.id,
          target_stage: 'closed_won',
        }),
      }),
    );
    assert.equal(simRes.status, 200);
    const simJson = await simRes.json();
    assert.equal(simJson.simulation.dry_run, true);
    assert.equal(simJson.simulation.zero_writes, true);
    assert.equal(simJson.simulation.requires_approval, true);
    assert.ok(simJson.simulation.violations.some((v) => v.field === 'close_date'));
    assert.equal(simJson.simulation.ledger_verdict.source, 'action_ledger');
    assert.match(simJson.simulation.simulation_digest, /^sha256:/);

    // Confirm deal stage was NEVER mutated by simulation
    const afterSimDeal = await app
      .fetch(
        new Request(`http://local/v1/objects/deal/records/${dealA.record.id}`, {
          headers: authHeaders(ORG_A),
        }),
      )
      .then((r) => r.json());
    assert.equal(afterSimDeal.record.stage_slug, 'inbound_application');

    // 4. Zero-lag opt-out compliance enforcement flips consent_state='withdrawn' immediately
    const optOutRes = await app.fetch(
      new Request('http://local/v1/agents/classify-reply', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          from_email: 'elena@alpinecold.example',
          subject: 'Stop',
          body_text: 'Please unsubscribe me and do not contact again.',
        }),
      }),
    );
    assert.equal(optOutRes.status, 201);
    const optOutJson = await optOutRes.json();
    assert.equal(optOutJson.classification.intent, 'unsubscribe_optout');
    assert.equal(optOutJson.complianceEnforcement.personUpdated, true);

    const personAfter = await withOrgTx(appPool, ORG_A, async (client) => {
      const r = await client.query(`SELECT consent_state FROM public.crm_people WHERE id = $1`, [
        personA.record.id,
      ]);
      return r.rows[0];
    });
    assert.equal(personAfter.consent_state, 'withdrawn');
  });
});
