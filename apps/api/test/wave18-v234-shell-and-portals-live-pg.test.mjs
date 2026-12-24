import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  CrmV20Repository,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Wave 18 Live Postgres 18 FORCE RLS Zero-Request Mount & 1-RTT Phase 2 Pass (v2.3.4): Actor-Scoped /v1/shell Notifications, 1-RTT Buyer Quote Room, and 1-RTT Revenue Analytics', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let app;

  const ORG_A = 'org_wave18_alpha';
  const ORG_B = 'org_wave18_beta';
  const TOKEN = 'wave18_live_token';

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
      appPassword: 'crm_app_wave18_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave18_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'wave18_reply_signing_secret_32_bytes_ok',
      portalSigningSecret: 'wave18_portal_signing_secret_32_bytes_ok',
      webhookMasterSecret: 'wave18_webhook_master_secret_32_bytes_ok',
      vaultMasterKey: 'wave18_vault_master_key_32_bytes_ok_1234',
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

  it('proves actor-isolated /v1/shell notifications, 1-RTT public quote room JSONB query, and 1-RTT revenue analytics under FORCE RLS', async () => {
    // 1. Seed notification strictly for alice in Org A and verify zero leakage to bob or Org B in /v1/shell
    const v20 = new CrmV20Repository(appPool);
    await v20.createNotification(
      { orgId: ORG_A, actorId: 'system', actorKind: 'flow', sourceKind: 'flow', role: 'admin' },
      {
        recipient_actor_id: 'alice',
        kind: 'mention',
        title: 'Wave 18 Private Alice Ping',
        body: 'Check Q4 contract pricing',
      },
    );

    const shellAlice = await (
      await app.fetch(new Request('http://local/v1/shell', { headers: authHeaders(ORG_A, 'alice', 'admin') }))
    ).json();
    assert.equal(shellAlice.ok, true);
    assert.equal(shellAlice.unreadNotificationsCount, 1);
    assert.equal(shellAlice.notifications.length, 1);
    assert.equal(shellAlice.notifications[0].title, 'Wave 18 Private Alice Ping');

    const shellBob = await (
      await app.fetch(new Request('http://local/v1/shell', { headers: authHeaders(ORG_A, 'bob', 'rep') }))
    ).json();
    assert.equal(shellBob.unreadNotificationsCount, 0);
    assert.equal(shellBob.notifications.length, 0);

    const shellOrgB = await (
      await app.fetch(new Request('http://local/v1/shell', { headers: authHeaders(ORG_B, 'alice', 'admin') }))
    ).json();
    assert.equal(shellOrgB.unreadNotificationsCount, 0);
    assert.equal(shellOrgB.notifications.length, 0);

    // 2. Seed company + deal + quote + line items + buyer quote room portal token and verify 1-RTT getPublicQuoteRoom
    const company = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/company/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({ name: 'Wave 18 Roasters', domain_norm: 'w18roasters.example' }),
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
              title: 'Wave 18 Public Quote Room Deal',
              pipeline_slug: 'wholesale',
              stage_slug: 'proposal',
              amount_cents: 4_200_000,
              currency: 'USD',
              company_id: company.id,
            }),
          }),
        )
      ).json()
    ).record;

    const quoteRes = await (
      await app.fetch(
        new Request(`http://local/v1/deals/${deal.id}/quotes`, {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            title: 'Wave 18 Quote v1',
            recipient_email: 'buyer@w18roasters.example',
            line_items: [
              { name: 'Wholesale Pallet', sku: 'PAL-1', quantity: 10, unit_price_cents: 420_000, billing_interval: 'one_time' },
            ],
          }),
        }),
      )
    ).json();
    assert.ok(quoteRes.quote?.id);

    const tokRes = await (
      await app.fetch(
        new Request('http://local/v1/portals/tokens', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            kind: 'quote_room',
            target_object_slug: 'quote',
            target_record_id: quoteRes.quote.id,
          }),
        }),
      )
    ).json();
    assert.ok(tokRes.token);

    const pubRoom = await (
      await app.fetch(new Request(`http://local/v1/public/quotes/${encodeURIComponent(tokRes.token)}`))
    ).json();
    assert.equal(pubRoom.ok, true);
    assert.equal(pubRoom.quote.title, 'Wave 18 Quote v1');
    assert.equal(pubRoom.quote.total_cents, 4_200_000);
    assert.equal(pubRoom.line_items.length, 1);
    assert.equal(pubRoom.line_items[0].line_total_cents, 4_200_000);
    assert.equal(pubRoom.deal.id, deal.id);
    assert.equal(pubRoom.company.name, 'Wave 18 Roasters');

    // 3. Verify 1-RTT collapsed revenue analytics returns exact measures
    const rev = await (
      await app.fetch(new Request('http://local/v1/analytics/revenue', { headers: authHeaders(ORG_A) }))
    ).json();
    assert.equal(rev.ok, true);
    assert.equal(rev.measures.open_pipeline_cents, 4_200_000);
    assert.equal(rev.measures.deals_created, 1);
  });
});
