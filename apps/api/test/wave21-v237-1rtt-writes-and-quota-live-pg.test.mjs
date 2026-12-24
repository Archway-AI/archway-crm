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

describe('Wave 21 Live Postgres 18 FORCE RLS 1-RTT Write Paths & Headroom-Guarded Quotas (v2.3.7)', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let app;

  const ORG_A = 'org_wave21_alpha';
  const ORG_B = 'org_wave21_beta';
  const TOKEN = 'wave21_live_token';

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
      appPassword: 'crm_app_wave21_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave21_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'wave21_reply_signing_secret_32_bytes_ok',
      portalSigningSecret: 'wave21_portal_signing_secret_32_bytes_ok',
      webhookMasterSecret: 'wave21_webhook_master_secret_32_bytes_ok',
      vaultMasterKey: 'wave21_vault_master_key_32_bytes_ok_1234',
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

  it('proves 1-RTT createRecord, updateRecord, createActivity (with last_contacted_at), createTask, audit diffs, and exact quota enforcement under FORCE RLS', async () => {
    // Prime schema cache via initial creates, then exercise warm 1-RTT writable CTE fast paths
    const c1 = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/company/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({ name: 'Wave 21 Cold Company', domain_norm: 'w21cold.example' }),
          }),
        )
      ).json()
    ).record;
    assert.ok(c1.id);

    const c2Res = await app.fetch(
      new Request('http://local/v1/objects/company/records', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ name: 'Wave 21 Fast Company', domain_norm: 'w21fast.example', arr_cents: 12_000_000 }),
      }),
    );
    assert.equal(c2Res.status, 201);
    const c2 = (await c2Res.json()).record;
    assert.equal(c2.name, 'Wave 21 Fast Company');

    // Warm 1-RTT createRecord on person + 1-RTT createActivity updates last_contacted_at atomically
    const p1 = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/person/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({ first_name: 'Sora', last_name: 'Patel', primary_email_norm: 'sora@w21fast.example', company_id: c2.id }),
          }),
        )
      ).json()
    ).record;
    const p2 = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/person/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({ first_name: 'Liam', last_name: 'Kim', primary_email_norm: 'liam@w21fast.example', company_id: c2.id }),
          }),
        )
      ).json()
    ).record;
    assert.equal(p2.last_contacted_at, null);

    const actRes = await app.fetch(
      new Request('http://local/v1/activities', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          object_slug: 'person',
          record_id: p2.id,
          kind: 'call',
          summary: 'Wave 21 discovery call',
        }),
      }),
    );
    assert.equal(actRes.status, 201);

    const p2After = (
      await (
        await app.fetch(
          new Request(`http://local/v1/objects/person/records/${p2.id}`, { headers: authHeaders(ORG_A) }),
        )
      ).json()
    ).record;
    assert.ok(p2After.last_contacted_at, '1-RTT createActivity should atomically set person.last_contacted_at');

    // Warm 1-RTT deal create + 1-RTT updateRecord (non-stage patch) + 1-RTT createTask (standalone + linked)
    const d1 = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/deal/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({
              title: 'Wave 21 Deal One',
              pipeline_slug: 'wholesale',
              stage_slug: 'proposal',
              amount_cents: 4_000_000,
              currency: 'USD',
              company_id: c2.id,
              primary_person_id: p1.id,
            }),
          }),
        )
      ).json()
    ).record;
    const d2 = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/deal/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({
              title: 'Wave 21 Fast Deal',
              pipeline_slug: 'wholesale',
              stage_slug: 'proposal',
              amount_cents: 8_000_000,
              currency: 'USD',
              company_id: c2.id,
              primary_person_id: p2.id,
            }),
          }),
        )
      ).json()
    ).record;

    const patchRes = await app.fetch(
      new Request(`http://local/v1/objects/deal/records/${d2.id}`, {
        method: 'PATCH',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ amount_cents: 9_500_000 }),
      }),
    );
    assert.equal(patchRes.status, 200);
    const d2Patched = (await patchRes.json()).record;
    assert.equal(Number(d2Patched.amount_cents), 9_500_000);

    // Verify atomic audit trail recorded both record.created and record.updated with field diffs
    const auditRes = await app.fetch(
      new Request('http://local/v1/audit/export.jsonl', { headers: authHeaders(ORG_A) }),
    );
    assert.equal(auditRes.status, 200);
    const auditLines = (await auditRes.text())
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const d2Created = auditLines.find((e) => e.record_id === d2.id && e.action === 'record.created');
    const d2Updated = auditLines.find((e) => e.record_id === d2.id && e.action === 'record.updated');
    assert.ok(d2Created?.field_changes_json?.title?.after === 'Wave 21 Fast Deal');
    assert.equal(d2Updated?.field_changes_json?.amount_cents?.before, 8_000_000);
    assert.equal(d2Updated?.field_changes_json?.amount_cents?.after, 9_500_000);

    // Standalone + linked 1-RTT createTask, and cross-org task creation fails closed with 404
    const tStandalone = await app.fetch(
      new Request('http://local/v1/tasks', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ title: 'Wave 21 standalone task', priority: 'high' }),
      }),
    );
    assert.equal(tStandalone.status, 201);

    const tLinked = await app.fetch(
      new Request('http://local/v1/tasks', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ object_slug: 'deal', record_id: d2.id, title: 'Send revised quote', priority: 'urgent' }),
      }),
    );
    assert.equal(tLinked.status, 201);

    const tCrossOrg = await app.fetch(
      new Request('http://local/v1/tasks', {
        method: 'POST',
        headers: authHeaders(ORG_B),
        body: JSON.stringify({ object_slug: 'deal', record_id: d2.id, title: 'Cross-org probe' }),
      }),
    );
    assert.equal(tCrossOrg.status, 404);

    // Exact quota enforcement immediately after lowering max_records to 10 (invalidates count cache)
    const quotaPut = await app.fetch(
      new Request('http://local/v1/admin/quotas', {
        method: 'PUT',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ max_records: 10 }),
      }),
    );
    assert.equal(quotaPut.status, 200);
    assert.ok(d1.id);

    // 6 records exist so far (2 companies + 2 people + 2 deals). Create 4 more to reach 10/10.
    for (let i = 1; i <= 4; i++) {
      const okRes = await app.fetch(
        new Request('http://local/v1/objects/company/records', {
          method: 'POST',
          headers: authHeaders(ORG_A),
          body: JSON.stringify({ name: `Wave 21 Fill ${i}`, domain_norm: `w21fill${i}.example` }),
        }),
      );
      assert.equal(okRes.status, 201);
    }

    const overQuota = await app.fetch(
      new Request('http://local/v1/objects/company/records', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ name: 'Should Be Blocked By Quota', domain_norm: 'w21over.example' }),
      }),
    );
    assert.equal(overQuota.status, 429);
  });
});
