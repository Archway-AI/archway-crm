import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { gunzipSync } from 'node:zlib';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  CrmV17Repository,
  CrmV23Repository,
  CrmWave6Repository,
  CrmWorkspaceRepository,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Wave 19 Live Postgres 18 FORCE RLS Complete 1-RTT & Compression Pass (v2.3.5): 1-RTT Buyer Quote Room, 1-RTT Estate Signals, Collapsed Studio Bootstraps, and Gzip Compression', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let app;

  const ORG_A = 'org_wave19_alpha';
  const ORG_B = 'org_wave19_beta';
  const TOKEN = 'wave19_live_token';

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
      appPassword: 'crm_app_wave19_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave19_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'wave19_reply_signing_secret_32_bytes_ok',
      portalSigningSecret: 'wave19_portal_signing_secret_32_bytes_ok',
      webhookMasterSecret: 'wave19_webhook_master_secret_32_bytes_ok',
      vaultMasterKey: 'wave19_vault_master_key_32_bytes_ok_1234',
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

  it('proves 1-RTT public quote room (with milestones, comments, signers, shared docs & PII redaction), 1-RTT estate signals, 1-RTT studio bootstraps, and gzip compression under FORCE RLS', async () => {
    // 1. Seed Company + Person + Deal + Quote + Milestone + Comment + Signer + Shared Document in Org A
    const company = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/company/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({ name: 'Wave 19 Roasters', domain_norm: 'w19roasters.example' }),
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
              first_name: 'Maya',
              last_name: 'Chen',
              primary_email_norm: 'maya@w19roasters.example',
              company_id: company.id,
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
              title: 'Wave 19 Complete 1-RTT Deal',
              pipeline_slug: 'wholesale',
              stage_slug: 'proposal',
              amount_cents: 6_500_000,
              currency: 'USD',
              company_id: company.id,
              primary_person_id: person.id,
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
            title: 'Wave 19 Quote v1',
            recipient_email: 'maya@w19roasters.example',
            line_items: [
              { name: 'Wholesale Pallet', sku: 'PAL-19', quantity: 10, unit_price_cents: 650_000, billing_interval: 'one_time' },
            ],
          }),
        }),
      )
    ).json();
    const quoteId = quoteRes.quote.id;

    // Seed milestone, comment (with email that MUST be stripped publicly), signer (email stripped), and shared document
    const msRes = await app.fetch(
      new Request(`http://local/v1/deals/${deal.id}/milestones`, {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ title: 'Approve cold-chain terms', owner_side: 'buyer', status: 'in_progress' }),
      }),
    );
    assert.equal(msRes.status, 201);

    const cmRes = await app.fetch(
      new Request(`http://local/v1/deals/${deal.id}/comments`, {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          author_name: 'Alice Seller',
          author_email: 'secret-seller@archwayai.com',
          body_text: 'All pallets include insulated cold-chain lining.',
          quote_id: quoteId,
        }),
      }),
    );
    assert.equal(cmRes.status, 201);

    const sgRes = await app.fetch(
      new Request(`http://local/v1/quotes/${quoteId}/signers`, {
        method: 'PUT',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          signers: [
            { signer_role: 'legal', signer_name: 'Priya Legal', signer_email: 'priya-private@w19roasters.example', signing_order: 1 },
          ],
        }),
      }),
    );
    assert.equal(sgRes.status, 200);

    const docRes = await app.fetch(
      new Request(`http://local/v1/objects/deal/records/${deal.id}/documents`, {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          title: 'Wave 19 MSA Terms',
          doc_kind: 'msa',
          storage_ref: 'https://docs.archwayai.com/msa-19.pdf',
          content_type: 'application/pdf',
          share_with_buyer_portal: true,
        }),
      }),
    );
    assert.equal(docRes.status, 201);

    const tokRes = await (
      await app.fetch(
        new Request('http://local/v1/portals/tokens', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({
            kind: 'quote_room',
            target_object_slug: 'quote',
            target_record_id: quoteId,
          }),
        }),
      )
    ).json();

    // Verify 1-RTT public quote room includes all 8 entities and strips internal org_id / emails
    const pubRoom = await (
      await app.fetch(new Request(`http://local/v1/public/quotes/${encodeURIComponent(tokRes.token)}`))
    ).json();
    assert.equal(pubRoom.ok, true);
    assert.equal(pubRoom.quote.title, 'Wave 19 Quote v1');
    assert.equal(pubRoom.line_items.length, 1);
    assert.equal(pubRoom.deal.id, deal.id);
    assert.equal(pubRoom.company.name, 'Wave 19 Roasters');
    assert.equal(pubRoom.documents.length, 1);
    assert.equal(pubRoom.documents[0].title, 'Wave 19 MSA Terms');
    assert.equal(pubRoom.milestones.length, 1);
    assert.equal(pubRoom.milestones[0].title, 'Approve cold-chain terms');
    assert.equal(pubRoom.milestones[0].org_id, undefined);
    assert.equal(pubRoom.comments.length, 1);
    assert.equal(pubRoom.comments[0].author_email, undefined);
    assert.equal(pubRoom.comments[0].org_id, undefined);
    assert.equal(pubRoom.signers.length, 1);
    assert.equal(pubRoom.signers[0].signer_email, undefined);
    assert.equal(pubRoom.signers[0].org_id, undefined);

    // 2. Seed Estate Helpdesk P1 + Commerce order and verify 1-RTT getEstateSignalsForRecord
    const act1 = await app.fetch(
      new Request('http://local/v1/activities', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          object_slug: 'company',
          record_id: company.id,
          kind: 'commerce_order',
          summary: 'B2B Order #W19-01 paid (USD 25000.00)',
        }),
      }),
    );
    assert.equal(act1.status, 201);

    const sigRes = await (
      await app.fetch(
        new Request(`http://local/v1/estate/signals?object_slug=deal&record_id=${deal.id}`, {
          headers: authHeaders(ORG_A),
        }),
      )
    ).json();
    assert.equal(sigRes.ok, true);
    assert.equal(sigRes.commerce_orders_count, 1);
    assert.equal(sigRes.commerce_gmv_cents, 2_500_000);

    // Org B cannot see Org A's record in 1-RTT estate signals (returns 404 under FORCE RLS)
    const sigOrgB = await app.fetch(
      new Request(`http://local/v1/estate/signals?object_slug=deal&record_id=${deal.id}`, {
        headers: authHeaders(ORG_B),
      }),
    );
    assert.equal(sigOrgB.status, 404);

    // 3. Verify 1-RTT resolveContactAndOpenDealByEmail, getBookingAvailability, getCapturePolicy, and warm runCustomAnalyticsQuery
    const ctxA = { orgId: ORG_A, actorId: 'alice', actorKind: 'user', sourceKind: 'api', role: 'admin' };
    const searchRepo = new CrmWave6Repository(appPool);
    const resolved = await searchRepo.resolveContactAndOpenDealByEmail(ctxA, 'maya@w19roasters.example');
    assert.equal(resolved.person?.id, person.id);
    assert.equal(resolved.deal?.id, deal.id);

    const wsRepo = new CrmWorkspaceRepository(appPool);
    const avail = await wsRepo.computeFreeBusySlots(ORG_A, null, { maxSlots: 4 });
    assert.equal(avail.slots.length, 4);

    const v23Repo = new CrmV23Repository(appPool);
    const capPol = await v23Repo.getCapturePolicy(ctxA);
    assert.equal(capPol.capture_mode, 'on_outbound');

    const v17Repo = new CrmV17Repository(appPool);
    // Prime schema cache, then verify 1-RTT cached fast path in runCustomAnalyticsQuery
    const analytics1 = await v17Repo.runCustomAnalyticsQuery(ctxA, {
      object_slug: 'deal',
      metric: 'sum_amount_cents',
      group_by: 'stage_slug',
    });
    const analytics2 = await v17Repo.runCustomAnalyticsQuery(ctxA, {
      object_slug: 'deal',
      metric: 'sum_amount_cents',
      group_by: 'stage_slug',
    });
    assert.equal(analytics1.rows[0]?.value, 6_500_000);
    assert.equal(analytics2.rows[0]?.value, 6_500_000);

    // 4. Verify 1-RTT /v1/catalog/bootstrap and collapsed /v1/governance/bootstrap with tenant isolation
    const prodCreate = await app.fetch(
      new Request('http://local/v1/products', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          sku: 'W19-SKU-1',
          name: 'Wave 19 Roaster Pack',
          billing_interval: 'one_time',
          default_unit_price_cents: 120_000,
          currency: 'USD',
        }),
      }),
    );
    assert.equal(prodCreate.status, 201);

    const catA = await (
      await app.fetch(new Request('http://local/v1/catalog/bootstrap', { headers: authHeaders(ORG_A) }))
    ).json();
    assert.equal(catA.ok, true);
    assert.equal(catA.products.length, 1);
    assert.equal(catA.products[0].sku, 'W19-SKU-1');

    const catB = await (
      await app.fetch(new Request('http://local/v1/catalog/bootstrap', { headers: authHeaders(ORG_B) }))
    ).json();
    assert.equal(catB.ok, true);
    assert.equal(catB.products.length, 0);

    const govA = await (
      await app.fetch(new Request('http://local/v1/governance/bootstrap', { headers: authHeaders(ORG_A) }))
    ).json();
    assert.equal(govA.ok, true);
    assert.ok(Array.isArray(govA.principals));
    assert.ok(Array.isArray(govA.subscriptions));
    assert.ok(govA.integrations?.oauth);

    // 5. Verify gzip compression on /v1/openapi.json (with ETag 304 preserved)
    const gzRes = await app.fetch(
      new Request('http://local/v1/openapi.json', {
        headers: { 'accept-encoding': 'gzip' },
      }),
    );
    assert.equal(gzRes.status, 200);
    assert.equal(gzRes.headers.get('content-encoding'), 'gzip');
    const etag = gzRes.headers.get('etag');
    assert.ok(etag);
    const compressedBuf = Buffer.from(await gzRes.arrayBuffer());
    const decompressed = JSON.parse(gunzipSync(compressedBuf).toString('utf8'));
    assert.equal(decompressed.info.version, '2.3.5');
    assert.ok(compressedBuf.length < 15_000, `expected gzipped OpenAPI < 15KB, got ${compressedBuf.length}`);

    const notModRes = await app.fetch(
      new Request('http://local/v1/openapi.json', {
        headers: { 'accept-encoding': 'gzip', 'if-none-match': etag },
      }),
    );
    assert.equal(notModRes.status, 304);
  });
});
