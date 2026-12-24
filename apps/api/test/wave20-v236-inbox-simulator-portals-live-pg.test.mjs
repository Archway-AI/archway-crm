import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Wave 20 Live Postgres 18 FORCE RLS Inbox 1-RTT, Simulator 1-RTT & Server-Timing Pass (v2.3.6)', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let app;

  const ORG_A = 'org_wave20_alpha';
  const ORG_B = 'org_wave20_beta';
  const TOKEN = 'wave20_live_token';

  const authHeaders = (orgId = ORG_A, actorId = 'alice', role = 'admin') => ({
    authorization: `Bearer ${TOKEN}`,
    'x-archway-org-id': orgId,
    'x-archway-actor-id': actorId,
    'x-archway-role': role,
    'content-type': 'application/json',
  });

  before(async () => {
    adminPool = createCrmPool(ADMIN_URL);
    await applyCrmMigrations(adminPool, {
      appRole: 'crm_app',
      appPassword: 'crm_app_wave20_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave20_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'wave20_reply_signing_secret_32_bytes_ok',
      portalSigningSecret: 'wave20_portal_signing_secret_32_bytes_ok',
      webhookMasterSecret: 'wave20_webhook_master_secret_32_bytes_ok',
      vaultMasterKey: 'wave20_vault_master_key_32_bytes_ok_1234',
      portalsBaseUrl: 'https://portals.crm.archwayai.com',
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
    await appPool?.end();
    await adminPool?.end();
  });

  it('proves 1-RTT inbox threads with folded triage state and internal notes, 1-RTT inbox bootstrap, 1-RTT agent simulations, and Server-Timing under FORCE RLS', async () => {
    // 1. Seed Company + Person + 2 Deals + Quote + Email activity + Thread triage state + Internal note in Org A
    const companyA = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/company/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({ name: 'Wave 20 Coffee Co', domain_norm: 'w20coffee.example' }),
          }),
        )
      ).json()
    ).record;

    const companyADup = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/company/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({ name: 'Wave 20 Coffee LLC', domain_norm: 'w20coffee-alt.example' }),
          }),
        )
      ).json()
    ).record;

    const person = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/person/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({
              first_name: 'Jordan',
              last_name: 'Lee',
              primary_email_norm: 'jordan@w20coffee.example',
              company_id: companyA.id,
            }),
          }),
        )
      ).json()
    ).record;

    const deal = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/deal/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({
              title: 'Wave 20 Inbox & Simulator Deal',
              pipeline_slug: 'wholesale',
              stage_slug: 'proposal',
              amount_cents: 5_000_000,
              currency: 'USD',
              company_id: companyA.id,
              primary_person_id: person.id,
            }),
          }),
        )
      ).json()
    ).record;

    const actRes = await app.fetch(
      new Request('http://local/v1/activities', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          object_slug: 'deal',
          record_id: deal.id,
          kind: 'email',
          summary: 'Inbound reply from jordan@w20coffee.example: Ready for Net-30 review',
          body_text: 'Please confirm pallet lead time for Q1.',
        }),
      }),
    );
    assert.equal(actRes.status, 201);

    const threadKey = `deal:${deal.id}`;
    const stateRes = await app.fetch(
      new Request(`http://local/v1/inbox/threads/${encodeURIComponent(threadKey)}/state`, {
        method: 'PATCH',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ status: 'open', priority: 'urgent', assignee_actor_id: 'alice', tags: ['vip'] }),
      }),
    );
    assert.equal(stateRes.status, 200);

    const noteRes = await app.fetch(
      new Request(`http://local/v1/inbox/threads/${encodeURIComponent(threadKey)}/notes`, {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ body_text: 'Looping in @ops for pallet slot confirmation' }),
      }),
    );
    assert.equal(noteRes.status, 201);

    // Verify 1-RTT /v1/inbox/bootstrap returns folded triage_state + internal_notes + Server-Timing header
    const bootRaw = await app.fetch(
      new Request('http://local/v1/inbox/bootstrap', { headers: authHeaders(ORG_A) }),
    );
    assert.equal(bootRaw.status, 200);
    assert.match(bootRaw.headers.get('server-timing') ?? '', /^app;dur=\d+(\.\d+)?$/);
    const bootA = await bootRaw.json();
    assert.equal(bootA.ok, true);
    assert.equal(bootA.threads.length, 1);
    assert.equal(bootA.threads[0].record_title, 'Wave 20 Inbox & Simulator Deal');
    assert.equal(bootA.threads[0].contact_email, 'jordan@w20coffee.example');
    assert.equal(bootA.threads[0].triage_state.priority, 'urgent');
    assert.equal(bootA.threads[0].triage_state.assignee_actor_id, 'alice');
    assert.deepEqual(bootA.threads[0].triage_state.tags, ['vip']);
    assert.equal(bootA.threads[0].internal_note_count, 1);
    assert.equal(bootA.threads[0].internal_notes[0].body_text, 'Looping in @ops for pallet slot confirmation');

    // Org B sees zero threads under FORCE RLS
    const bootB = await (
      await app.fetch(new Request('http://local/v1/inbox/bootstrap', { headers: authHeaders(ORG_B) }))
    ).json();
    assert.equal(bootB.ok, true);
    assert.equal(bootB.threads.length, 0);

    // 2. Verify all 3 1-RTT agent simulations (stage_move, quote_issue, merge)
    const simStage = await (
      await app.fetch(
        new Request('http://local/v1/agents/simulate', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ kind: 'stage_move', deal_id: deal.id, target_stage: 'closed_won' }),
        }),
      )
    ).json();
    assert.equal(simStage.ok, true);
    assert.equal(simStage.simulation.dry_run, true);
    assert.equal(simStage.simulation.impact.from_stage, 'proposal');
    assert.equal(simStage.simulation.impact.to_stage, 'closed_won');

    const quoteRes = await (
      await app.fetch(
        new Request(`http://local/v1/deals/${deal.id}/quotes`, {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Wave 20 Quote v1',
            recipient_email: 'jordan@w20coffee.example',
            line_items: [{ name: 'Pallet', sku: 'PAL-20', quantity: 5, unit_price_cents: 1_000_000, billing_interval: 'one_time' }],
          }),
        }),
      )
    ).json();

    const simQuote = await (
      await app.fetch(
        new Request('http://local/v1/agents/simulate', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ kind: 'quote_issue', quote_id: quoteRes.quote.id }),
        }),
      )
    ).json();
    assert.equal(simQuote.ok, true);
    assert.equal(simQuote.simulation.impact.quote_total_cents, 5_000_000);
    assert.equal(simQuote.simulation.impact.recipient_email, 'jordan@w20coffee.example');

    const simMerge = await (
      await app.fetch(
        new Request('http://local/v1/agents/simulate', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            kind: 'merge',
            object_slug: 'company',
            winner_id: companyA.id,
            loser_id: companyADup.id,
          }),
        }),
      )
    ).json();
    assert.equal(simMerge.ok, true);
    assert.equal(simMerge.simulation.impact.winner_label, 'Wave 20 Coffee Co');
    assert.equal(simMerge.simulation.impact.loser_label, 'Wave 20 Coffee LLC');

    // Cross-org simulation fails closed with 404 under FORCE RLS
    const simOrgB = await app.fetch(
      new Request('http://local/v1/agents/simulate', {
        method: 'POST',
        headers: authHeaders(ORG_B),
        body: JSON.stringify({ kind: 'stage_move', deal_id: deal.id, target_stage: 'closed_won' }),
      }),
    );
    assert.equal(simOrgB.status, 404);
  });
});
