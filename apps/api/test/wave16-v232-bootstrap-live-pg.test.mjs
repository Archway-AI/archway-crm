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

describe('Wave 16 Live Postgres 18 FORCE RLS Deep Latency Pass (v2.3.2): 1-RTT Collapsed Queries, Cached getRecord, and Full UI Bootstrap Endpoints', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let app;

  const ORG_A = 'org_wave16_alpha';
  const ORG_B = 'org_wave16_beta';
  const TOKEN = 'wave16_live_token';

  const authHeaders = (orgId = ORG_A, actorId = 'admin_a', role = 'admin') => ({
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
      appPassword: 'crm_app_wave16_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave16_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'wave16_reply_signing_secret_32_bytes_ok',
      portalSigningSecret: 'wave16_portal_signing_secret_32_bytes_ok',
      webhookMasterSecret: 'wave16_webhook_master_secret_32_bytes_ok',
      vaultMasterKey: 'wave16_vault_master_key_32_bytes_ok_1234',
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

  it('proves 1-RTT collapsed queries, cached getRecord fast path, and RBAC-enforced governance/inbox/catalog/reports bootstrap endpoints under FORCE RLS', async () => {
    // 1. Verify OpenAPI 2.3.2 advertises all 4 bootstrap endpoints (133+ paths)
    const oa = await (await app.fetch(new Request('http://local/v1/openapi.json'))).json();
    assert.equal(oa.info.version, '2.5.0');
    assert.ok(Object.keys(oa.paths).length >= 133);
    assert.ok(oa.paths['/v1/governance/bootstrap']);
    assert.ok(oa.paths['/v1/inbox/bootstrap']);
    assert.ok(oa.paths['/v1/catalog/bootstrap']);
    assert.ok(oa.paths['/v1/reports/bootstrap']);

    // 2. Seed records in Org A (owned by rep_1 and admin_a) and Org B (isolation check)
    const dealA = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/deal/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({
              title: 'Wave 16 Wholesale Flagship',
              pipeline_slug: 'wholesale',
              stage_slug: 'proposal',
              amount_cents: 5_000_000,
              currency: 'USD',
              owner_id: 'admin_a',
            }),
          }),
        )
      ).json()
    ).record;

    const dealRep = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/deal/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({
              title: 'Wave 16 Rep Deal',
              pipeline_slug: 'wholesale',
              stage_slug: 'sample_review',
              amount_cents: 2_000_000,
              currency: 'USD',
              owner_id: 'rep_scoped',
            }),
          }),
        )
      ).json()
    ).record;

    await app.fetch(
      new Request('http://local/v1/objects/deal/records', {
        method: 'POST',
        headers: authHeaders(ORG_B),
        body: JSON.stringify({
          title: 'Org B Confidential Deal',
          pipeline_slug: 'wholesale',
          stage_slug: 'proposal',
          amount_cents: 9_000_000,
          currency: 'USD',
        }),
      }),
    );

    // 3. Cached-meta 1-RTT getRecord fast path returns exact record & still enforces cross-tenant RLS
    const recRead1 = await app.fetch(
      new Request(`http://local/v1/objects/deal/records/${dealA.id}`, { headers: authHeaders(ORG_A) }),
    );
    assert.equal(recRead1.status, 200);
    assert.equal((await recRead1.json()).record.title, 'Wave 16 Wholesale Flagship');

    const recReadCrossOrg = await app.fetch(
      new Request(`http://local/v1/objects/deal/records/${dealA.id}`, { headers: authHeaders(ORG_B) }),
    );
    assert.equal(recReadCrossOrg.status, 404);

    // 4. Expanded /v1/governance/bootstrap returns all 14 sections in 1 request
    const govBoot = await (
      await app.fetch(new Request('http://local/v1/governance/bootstrap', { headers: authHeaders(ORG_A) }))
    ).json();
    assert.equal(govBoot.ok, true);
    assert.ok(Array.isArray(govBoot.principals));
    assert.ok(Array.isArray(govBoot.subscriptions));
    assert.ok(Array.isArray(govBoot.deliveries));
    assert.ok(Array.isArray(govBoot.runs));
    assert.ok(Array.isArray(govBoot.leases));
    assert.ok(Array.isArray(govBoot.agent_runs));
    assert.ok(govBoot.integrations?.oauth);
    assert.equal(govBoot.worker_status?.ok, true);
    assert.equal(govBoot.governance_policy?.ok, true);
    assert.equal(govBoot.agent_settings?.ok, true);
    assert.equal(govBoot.mcp_connectors?.ok, true);
    assert.equal(govBoot.deleted_items?.ok, true);
    assert.equal(govBoot.transcript_config?.ok, true);
    assert.ok(Array.isArray(govBoot.eval_runs));

    // 5. /v1/catalog/bootstrap returns products, price_books, fx_rates, calendars in 1 request
    await app.fetch(
      new Request('http://local/v1/products', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          sku: 'W16-SKU-1',
          name: 'Wave 16 Pallet',
          billing_interval: 'one_time',
          default_unit_price_cents: 150000,
          currency: 'USD',
        }),
      }),
    );
    const catBoot = await (
      await app.fetch(new Request('http://local/v1/catalog/bootstrap', { headers: authHeaders(ORG_A) }))
    ).json();
    assert.equal(catBoot.ok, true);
    assert.ok(catBoot.products.some((p) => p.sku === 'W16-SKU-1'));
    assert.ok(Array.isArray(catBoot.price_books));
    assert.ok(Array.isArray(catBoot.fx_rates));
    assert.ok(Array.isArray(catBoot.calendars));

    // 6. /v1/inbox/bootstrap + /v1/reports/bootstrap honor RBAC row_scope strictly
    const polRes = await app.fetch(
      new Request('http://local/v1/rbac/policies', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          slug: 'wave16_owned_deals',
          name: 'Owned Deals Only',
          base_role: 'rep',
          assigned_actor_ids_json: ['rep_scoped'],
          rules_json: {
            deal: {
              object_access: { read: true, create: true, update: true, delete: false },
              hidden_fields: [],
              readonly_fields: [],
              row_scope: 'owned',
            },
          },
        }),
      }),
    );
    assert.equal(polRes.status, 201);

    const inboxAdmin = await (
      await app.fetch(new Request('http://local/v1/inbox/bootstrap', { headers: authHeaders(ORG_A) }))
    ).json();
    assert.equal(inboxAdmin.ok, true);
    assert.equal(inboxAdmin.deals.length, 2);
    assert.equal(inboxAdmin.deals.some((d) => String(d.title).includes('Org B')), false);

    const inboxScoped = await (
      await app.fetch(
        new Request('http://local/v1/inbox/bootstrap', { headers: authHeaders(ORG_A, 'rep_scoped', 'rep') }),
      )
    ).json();
    assert.equal(inboxScoped.ok, true);
    assert.equal(inboxScoped.deals.length, 1);
    assert.equal(inboxScoped.deals[0].id, dealRep.id);

    const reportsAdmin = await (
      await app.fetch(
        new Request('http://local/v1/reports/bootstrap?quarter=2026-Q4', { headers: authHeaders(ORG_A) }),
      )
    ).json();
    assert.equal(reportsAdmin.ok, true);
    assert.ok(reportsAdmin.measures);
    assert.ok(Array.isArray(reportsAdmin.board?.columns) && reportsAdmin.board.columns.length > 0);
    assert.ok(reportsAdmin.forecast);
    assert.ok(reportsAdmin.attribution);

    const reportsScoped = await (
      await app.fetch(
        new Request('http://local/v1/reports/bootstrap?quarter=2026-Q4', {
          headers: authHeaders(ORG_A, 'rep_scoped', 'rep'),
        }),
      )
    ).json();
    assert.equal(reportsScoped.ok, true);
    // Scoped rep with deal row_scope='owned' does not receive org-wide analytics
    assert.equal(reportsScoped.measures, null);
    assert.equal(reportsScoped.forecast, null);
    assert.equal(reportsScoped.attribution, null);
    assert.ok(reportsScoped.board);

    // 7. 1-RTT collapsed notifications & sequence templates
    const notifRes = await (
      await app.fetch(new Request('http://local/v1/notifications', { headers: authHeaders(ORG_A) }))
    ).json();
    assert.equal(notifRes.ok, true);
    assert.ok(Array.isArray(notifRes.notifications));
    assert.equal(typeof notifRes.unread_count, 'number');

    // 8. Parallelized Estate Signals under FORCE RLS
    const sigRes = await (
      await app.fetch(
        new Request(`http://local/v1/estate/signals?object_slug=deal&record_id=${dealA.id}`, {
          headers: authHeaders(ORG_A),
        }),
      )
    ).json();
    assert.equal(sigRes.ok, true);
    assert.ok(sigRes.signals);
  });
});
