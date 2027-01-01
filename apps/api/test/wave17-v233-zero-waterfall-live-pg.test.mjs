import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmPhase4Repository,
  CrmRepository,
  withOrgTx,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('Wave 17 Live Postgres 18 FORCE RLS Zero-Waterfall Pass (v2.3.3): SSR-Complete Today, Folded Record 360 Context, and Pre-Evaluated Reports Widgets', () => {
  if (!ADMIN_URL) {
    it('skips when CRM_TEST_DATABASE_URL is not configured', { skip: !REQUIRE_PG }, () => {
      assert.fail('CRM_REQUIRE_PG=1 requires CRM_TEST_DATABASE_URL');
    });
    return;
  }

  let adminPool;
  let appPool;
  let app;

  const ORG_A = 'org_wave17_alpha';
  const ORG_B = 'org_wave17_beta';
  const TOKEN = 'wave17_live_token';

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
      appPassword: 'crm_app_wave17_test_password_2026',
    });

    const parsed = new URL(ADMIN_URL);
    parsed.username = 'crm_app';
    parsed.password = 'crm_app_wave17_test_password_2026';
    appPool = createCrmPool(parsed.toString());

    const repo = new CrmRepository(appPool);
    const created = createCrmApp({
      repo,
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archwayai.com',
      replyToDomain: 'inbound.crm.archwayai.com',
      replySigningSecret: 'wave17_reply_signing_secret_32_bytes_ok',
      portalSigningSecret: 'wave17_portal_signing_secret_32_bytes_ok',
      webhookMasterSecret: 'wave17_webhook_master_secret_32_bytes_ok',
      vaultMasterKey: 'wave17_vault_master_key_32_bytes_ok_1234',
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

  it('keeps ongoing and future meetings visible after twenty older confirmed bookings', async () => {
    const orgId = 'today_' + randomUUID();
    const [first, second] = [randomUUID(), randomUUID()].sort();
    await withOrgTx(appPool, orgId, async client => {
      await client.query(
        `INSERT INTO public.crm_bookings
           (org_id, host_owner_id, guest_email_norm, guest_name, slot_start_at, slot_end_at)
         SELECT $1, 'admin_a', 'past@example.test', 'Past',
                now() - n * interval '1 day' - interval '1 hour', now() - n * interval '1 day'
         FROM generate_series(2, 21) AS days(n)`,
        [orgId],
      );
      await client.query(
        `INSERT INTO public.crm_bookings
           (id, org_id, host_owner_id, guest_email_norm, guest_name, slot_start_at, slot_end_at, status)
         SELECT id, $1, host_owner_id, 'guest@example.test', name, now() + offset_hours * interval '1 hour',
                now() + (offset_hours + 2) * interval '1 hour', status
         FROM (VALUES
            ($3::uuid, 'admin_b', 'Second', 3, 'confirmed'),
            ($2::uuid, 'admin_a', 'First', 3, 'confirmed'),
            (uuidv7(), 'admin_a', 'Cancelled', 1, 'cancelled'),
            (uuidv7(), 'admin_a', 'Moved', 2, 'rescheduled'),
            (uuidv7(), 'admin_a', 'Ongoing', -1, 'confirmed')
         ) AS slots(id, host_owner_id, name, offset_hours, status)`,
        [orgId, first, second],
      );
    });

    const response = await app.request('/v1/today', { headers: authHeaders(orgId) });
    assert.equal(response.status, 200);
    const today = await response.json();
    const calendar = new CrmPhase4Repository(appPool, new CrmRepository(appPool));
    const bookings = await calendar.listUpcomingBookings(orgId);
    const expected = ['Ongoing', 'First', 'Second'];
    assert.deepEqual(today.upcomingBookings.map(row => row.guest_name), expected);
    assert.deepEqual(bookings.map(row => row.guest_name), expected);
  });

  it('proves 1-RTT /v1/today captures+preps, 1-RTT Record 360 memories+documents+preps, and pre-evaluated /v1/reports/bootstrap widgets under FORCE RLS', async () => {
    // 1. Seed a deal with memory, document, meeting prep, and a custom report widget
    const deal = (
      await (
        await app.fetch(
          new Request('http://local/v1/objects/deal/records', {
            method: 'POST',
            headers: authHeaders(ORG_A),
            body: JSON.stringify({
              title: 'Wave 17 Zero-Waterfall Deal',
              pipeline_slug: 'wholesale',
              stage_slug: 'proposal',
              amount_cents: 6_400_000,
              currency: 'USD',
              owner_id: 'admin_a',
            }),
          }),
        )
      ).json()
    ).record;

    await app.fetch(
      new Request('http://local/v1/memory', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          object_slug: 'deal',
          record_id: deal.id,
          category: 'commitment',
          summary: 'CFO confirmed Friday signature target',
        }),
      }),
    );

    await app.fetch(
      new Request(`http://local/v1/objects/deal/records/${deal.id}/documents`, {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          title: 'Wave 17 Signed MSA.pdf',
          doc_kind: 'msa',
          storage_ref: 's3://docs/w17-msa.pdf',
          share_with_buyer_portal: true,
        }),
      }),
    );

    const prepCreate = await app.fetch(
      new Request('http://local/v1/meetings/prep', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({ object_slug: 'deal', record_id: deal.id }),
      }),
    );
    assert.equal(prepCreate.status, 201);

    const widgetCreate = await app.fetch(
      new Request('http://local/v1/reports/widgets', {
        method: 'POST',
        headers: authHeaders(ORG_A),
        body: JSON.stringify({
          slug: 'w17_stage_totals',
          title: 'Wave 17 Stage Totals',
          widget_type: 'bar',
          object_slug: 'deal',
          metric: 'sum_amount_cents',
          group_by: 'stage_slug',
          filter_json: null,
        }),
      }),
    );
    assert.equal(widgetCreate.status, 201);

    // 2. Verify /v1/today includes pendingCaptures, pendingCaptureCount, and meetingPreps in 1 RTT
    const todayA = await (
      await app.fetch(new Request('http://local/v1/today', { headers: authHeaders(ORG_A) }))
    ).json();
    assert.equal(todayA.ok, true);
    assert.ok(Array.isArray(todayA.pendingCaptures));
    assert.equal(typeof todayA.pendingCaptureCount, 'number');
    assert.ok(Array.isArray(todayA.meetingPreps) && todayA.meetingPreps.length >= 1);
    assert.ok(todayA.meetingPreps.some((p) => String(p.record_id) === String(deal.id)));

    // Org B cannot see Org A's meetingPreps (FORCE RLS)
    const todayB = await (
      await app.fetch(new Request('http://local/v1/today', { headers: authHeaders(ORG_B) }))
    ).json();
    assert.equal(todayB.meetingPreps.length, 0);

    // 3. Verify /v1/objects/deal/records/:id/context includes memories, documents, and meetingPreps in 1 RTT
    const ctx360 = await (
      await app.fetch(
        new Request(`http://local/v1/objects/deal/records/${deal.id}/context`, { headers: authHeaders(ORG_A) }),
      )
    ).json();
    assert.equal(ctx360.ok, true);
    assert.ok(Array.isArray(ctx360.memories) && ctx360.memories.some((m) => String(m.summary).includes('Friday signature')));
    assert.ok(Array.isArray(ctx360.documents) && ctx360.documents.some((d) => String(d.title) === 'Wave 17 Signed MSA.pdf'));
    assert.ok(Array.isArray(ctx360.meetingPreps) && ctx360.meetingPreps.length >= 1);

    // 4. Verify /v1/reports/bootstrap returns pre-evaluated widget_results + objects in 1 request
    const repBoot = await (
      await app.fetch(
        new Request('http://local/v1/reports/bootstrap?quarter=2026-Q4', { headers: authHeaders(ORG_A) }),
      )
    ).json();
    assert.equal(repBoot.ok, true);
    assert.ok(Array.isArray(repBoot.widgets) && repBoot.widgets.some((w) => w.slug === 'w17_stage_totals'));
    assert.ok(Array.isArray(repBoot.widget_results?.w17_stage_totals));
    assert.equal(repBoot.widget_results.w17_stage_totals[0]?.value, 6_400_000);
    assert.ok(Array.isArray(repBoot.objects) && repBoot.objects.length >= 3);
  });
});
