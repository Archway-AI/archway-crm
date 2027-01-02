import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  applyCrmMigrations,
  assertNonPrivilegedRuntimeRole,
  createCrmPool,
  CrmRepository,
  withOrgTx,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/app.js';
import { ConnectionsEventEmitter } from '../dist/events.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const APP_PW = 'crm_phase0_e2e_app_secret_2026';

function makeAppUrl(adminUrl) {
  const u = new URL(adminUrl);
  u.username = 'crm_app';
  u.password = APP_PW;
  return u.toString();
}

test('Phase 3 Live Postgres 18 FORCE RLS E2E: Idempotent Rotting Sweep, Stop-on-Reply/Consent/Deal-Closed Cadences, Chunked CSV Error Reports & Tenant Isolation', async (t) => {
  if (!ADMIN_URL) {
    if (REQUIRE_PG) assert.fail('CRM_TEST_DATABASE_URL must be set when CRM_REQUIRE_PG=1');
    t.skip('CRM_TEST_DATABASE_URL not set; skipping live Postgres 18 Phase 3 E2E');
    return;
  }

  const adminPool = createCrmPool(ADMIN_URL);
  await applyCrmMigrations(adminPool, { appRole: 'crm_app', appPassword: APP_PW });
  await adminPool.end();

  const appPool = createCrmPool(makeAppUrl(ADMIN_URL));
  assert.equal((await assertNonPrivilegedRuntimeRole(appPool)).role, 'crm_app');

  const events = new ConnectionsEventEmitter();
  const { app } = createCrmApp({
    repo: new CrmRepository(appPool),
    mail: new SandboxMailTransport(),
    mailFrom: 'quotes@crm.archway.local',
    replyToDomain: 'inbound.archway.local',
    replySigningSecret: 'p3_secret_2026',
    connectBrokerUrl: 'https://connect.fixture.invalid',
    oauthFetch: async (url) => {
      const u = String(url);
      if (u.includes('/v1/bindings/')) {
        return new Response(JSON.stringify({ access_token: 'tok_p3_gmail_fixture' }), { status: 200 });
      }
      if (u.includes('/users/me/messages/send')) {
        return new Response(JSON.stringify({ id: 'gm_p3_sent_1', threadId: 'thr_p3_1' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    },
    events,
    auth: { standaloneToken: 'phase3_token', defaultOrgId: 'org_p3_a' },
  });

  const api = async (method, path, body, orgId = 'org_p3_a') => {
    const res = await app.request(path, {
      method,
      headers: {
        authorization: 'Bearer phase3_token',
        'x-archway-org-id': orgId,
        'x-archway-actor-id': 'alice',
        'x-archway-role': 'admin',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  };

  try {
    // 1. Apply pack & inspect registered Temporal workflow specs
    const pack = JSON.parse(readFileSync(new URL('../../../packs/b2b-wholesale-commerce.crm.json', import.meta.url), 'utf8'));
    assert.equal((await api('PUT', '/v1/config', { pack, dryRun: false })).status, 200);

    const specs = await api('GET', '/v1/workers/specs');
    assert.equal(specs.status, 200);
    assert.ok(specs.json.workflows.rottingDealSweepWorkflow);
    assert.ok(specs.json.workflows.repCadenceWorkflow);

    // 2. Seed Company, 3 People, 2 Deals, and Lane 1 Mailbox
    const comp = await api('POST', '/v1/composite', {
      rollbackOnFail: true,
      operations: [
        { refId: 'co', op: 'upsert', object: 'company', uniqueField: 'domain_norm', data: { name: 'Summit Goods', domain_norm: 'summitgoods.io', owner_id: 'alice' } },
        { refId: 'p1', op: 'upsert', object: 'person', uniqueField: 'primary_email_norm', data: { first_name: 'Riley', primary_email_norm: 'riley@summitgoods.io', company_id: '@co.id' } },
        { refId: 'p2', op: 'upsert', object: 'person', uniqueField: 'primary_email_norm', data: { first_name: 'Casey', primary_email_norm: 'casey@summitgoods.io', company_id: '@co.id' } },
        { refId: 'p3', op: 'upsert', object: 'person', uniqueField: 'primary_email_norm', data: { first_name: 'Morgan', primary_email_norm: 'morgan@summitgoods.io', company_id: '@co.id' } },
        { refId: 'd1', op: 'create', object: 'deal', data: { title: 'Summit Q1 Stale Deal', pipeline_slug: 'wholesale', stage_slug: 'proposal', amount_cents: 5_500_000, company_id: '@co.id', primary_person_id: '@p1.id' } },
        { refId: 'd2', op: 'create', object: 'deal', data: { title: 'Summit Quick Win', pipeline_slug: 'wholesale', stage_slug: 'proposal', amount_cents: 2_000_000, company_id: '@co.id', primary_person_id: '@p3.id' } },
      ],
    });
    assert.equal(comp.status, 201);
    const deal1Id = comp.json.results.d1.id;
    const deal2Id = comp.json.results.d2.id;
    const p1Id = comp.json.results.p1.id;
    const p2Id = comp.json.results.p2.id;
    const p3Id = comp.json.results.p3.id;

    // Backdate deal1 stage_entered_at by 20 days to trigger rotting SLA
    await withOrgTx(appPool, 'org_p3_a', async (client) => {
      await client.query(`UPDATE public.crm_deals SET stage_entered_at = now() - interval '20 days' WHERE id = $1`, [deal1Id]);
    });

    // 3. Idempotent Rotting-Deal Sweep
    const sweep1 = await api('POST', '/v1/workers/rotting-sweep', {});
    assert.equal(sweep1.status, 200);
    assert.equal(sweep1.json.escalatedCount, 1);
    assert.equal(sweep1.json.skippedExistingCount, 0);
    assert.ok(events.emitted.some((e) => e.event.event_name === 'crm_deal_rotting'));

    const sweep2 = await api('POST', '/v1/workers/rotting-sweep', {});
    assert.equal(sweep2.status, 200);
    assert.equal(sweep2.json.escalatedCount, 0);
    assert.equal(sweep2.json.skippedExistingCount, 1);

    // 4. Durable 1:1 Rep Cadence: Step 0 send -> Inbound reply -> Stop-on-Reply!
    const mb = await api('POST', '/v1/mailboxes', {
      email_address: 'alice@archway.io',
      provider: 'gmail',
      connect_binding_ref: 'connect:google-workspace/rep-alice',
      privacy_tier: 'metadata_only',
      daily_send_cap: 50,
    });
    const mailboxId = mb.json.mailbox.id;

    const cad1 = await api('POST', '/v1/cadences/enroll', {
      cadence_slug: 'wholesale_followup',
      mailbox_id: mailboxId,
      person_id: p1Id,
      deal_id: deal1Id,
      steps: [
        { delay_hours: 0, subject: 'Quick follow-up on Summit Q1', body_text: 'Hi Riley, any questions?' },
        { delay_hours: 72, subject: 'Checking back in', body_text: 'Bumping this up.' },
      ],
    });
    assert.equal(cad1.status, 201);
    const cad1Id = cad1.json.run.id;

    const adv0 = await api('POST', `/v1/cadences/${cad1Id}/advance`, {});
    assert.equal(adv0.status, 200);
    assert.equal(adv0.json.outcome, 'sent');
    assert.equal(adv0.json.stepExecuted, 0);

    // Simulate inbound reply from Riley via Lane 1 mailbox sync
    await api('POST', `/v1/mailboxes/${mailboxId}/sync`, {
      messages: [
        {
          external_message_id: 'reply_riley_1',
          direction: 'inbound',
          from_email: 'riley@summitgoods.io',
          to_emails: ['alice@archway.io'],
          subject: 'Re: Quick follow-up',
          occurred_at: new Date(Date.now() + 5000).toISOString(),
        },
      ],
    });

    const adv1 = await api('POST', `/v1/cadences/${cad1Id}/advance`, {});
    assert.equal(adv1.status, 200);
    assert.equal(adv1.json.outcome, 'stopped_reply');

    // 5. Consent withdrawal stops active cadence before sending and blocks re-enrollment
    const cad2 = await api('POST', '/v1/cadences/enroll', {
      cadence_slug: 'wholesale_followup',
      mailbox_id: mailboxId,
      person_id: p2Id,
      steps: [{ delay_hours: 0, subject: 'Hi', body_text: 'Should not send' }],
    });
    assert.equal(cad2.status, 201);
    await api('POST', '/v1/cdp/cohort-sync', {
      cohort_slug: 'optouts',
      cohort_name: 'Optouts',
      members: [{ email: 'casey@summitgoods.io', consent_state: 'withdrawn' }],
    });
    const adv2 = await api('POST', `/v1/cadences/${cad2.json.run.id}/advance`, {});
    assert.equal(adv2.json.outcome, 'stopped_consent');

    const blockedReenroll = await api('POST', '/v1/cadences/enroll', {
      cadence_slug: 'wholesale_followup_after_optout',
      mailbox_id: mailboxId,
      person_id: p2Id,
      steps: [{ delay_hours: 0, subject: 'Hi', body_text: 'Blocked at enroll' }],
    });
    assert.equal(blockedReenroll.status, 403);
    assert.equal(blockedReenroll.json.error.code, 'CONSENT_WITHDRAWN');

    await t.test('manual approval requires a verified warrant and cannot override withdrawal', async t => {
      const send = t.mock.fn(async () => ({ externalMessageId: 'synthetic-receipt' }));
      const approvedWarrant = crypto.randomUUID();
      const verifyWarrant = t.mock.fn(async (token, action) => ({
        valid: token === approvedWarrant && action === 'crm.send.cadence_email',
      }));
      const { app: manual } = createCrmApp({
        repo: new CrmRepository(appPool),
        mail: new SandboxMailTransport(),
        ledger: { verifyWarrant },
        mailboxAdapters: { imap_smtp: { send } },
        auth: { standaloneToken: 'phase3_token', defaultOrgId: 'org_p3_a' },
      });
      const box = await api('POST', '/v1/mailboxes', {
        email_address: 'approver@fixture.example', provider: 'imap_smtp',
        connect_binding_ref: 'connect:fixture/test',
      });
      const p4 = await api('POST', '/v1/objects/person/records', {
        first_name: 'Taylor',
        last_name: 'WithdrawnLater',
        email: 'taylor@summitgoods.io',
        company_id: comp.json.results.co.id,
        consent_state: 'granted',
      });
      assert.equal(p4.status, 201);
      const p4Id = p4.json.record.id;
      const enroll = async person_id => {
        const enrolled = await api('POST', '/v1/cadences/enroll', {
          cadence_slug: 'approval_fixture', mailbox_id: box.json.mailbox.id, person_id,
          steps: [{ delay_hours: 24, subject: 'Synthetic', body_text: 'Review', requires_approval: true }],
        });
        assert.equal(enrolled.status, 201);
        return enrolled.json.run.id;
      };
      const advance = async (id, warrant) => {
        const res = await manual.request(`/v1/cadences/${id}/advance`, {
          method: 'POST',
          headers: {
            authorization: 'Bearer phase3_token',
            ...(warrant ? { 'x-archway-warrant': warrant } : {}),
          },
        });
        return { status: res.status, body: await res.json() };
      };
      const eligible = await enroll(p3Id);
      const withdrawn = await enroll(p4Id);
      await withOrgTx(appPool, 'org_p3_a', (client) =>
        client.query(`UPDATE public.crm_people SET consent_state = 'withdrawn' WHERE id = $1`, [p4Id]),
      );
      assert.equal((await advance(eligible)).body.outcome, 'awaiting_approval');
      assert.equal((await advance(eligible, 'unverified')).status, 403);
      assert.equal((await advance(withdrawn, approvedWarrant)).body.outcome, 'stopped_consent');
      assert.equal(send.mock.callCount(), 0);
      assert.equal((await advance(eligible, approvedWarrant)).body.outcome, 'completed');
      assert.equal(verifyWarrant.mock.callCount(), 3);
      assert.equal(send.mock.callCount(), 1);
      assert.equal(send.mock.calls[0].arguments[0].toEmail, 'morgan@summitgoods.io');
    });

    // 6. Deal closed stops cadence + approval-gated step pauses cleanly
    const cad3 = await api('POST', '/v1/cadences/enroll', {
      cadence_slug: 'closing_check',
      mailbox_id: mailboxId,
      person_id: p3Id,
      deal_id: deal2Id,
      steps: [{ delay_hours: 0, subject: 'Discount offer', body_text: 'Special terms', requires_approval: true }],
    });
    const needApproval = await api('POST', `/v1/cadences/${cad3.json.run.id}/advance`, {});
    assert.equal(needApproval.json.outcome, 'awaiting_approval');

    await api('PATCH', `/v1/objects/deal/records/${deal2Id}`, { status: 'lost', stage_slug: 'closed_lost' });
    const closedStop = await api('POST', `/v1/cadences/${cad3.json.run.id}/advance`, {});
    assert.equal(closedStop.json.outcome, 'stopped_deal_closed');

    // 7. Chunked CSV Bulk Ingest with RFC-4180 Error CSV Report & standard-object custom_fields persistence
    const csv = [
      'Company Name,Domain,Industry,HQ City,Account Tier',
      'Alpha Coffee,alphacoffee.io,Beverage,Seattle,Enterprise',
      'Beta Tea,betatea.io,Beverage,Portland,Growth',
      'Broken Row,not_a_valid_domain,Retail,Austin,Starter',
      'Gamma Roasters,gammaroasters.io,Beverage,Denver,Enterprise',
    ].join('\n');
    const chunked = await api('POST', '/v1/bulk/csv/chunked', {
      object_slug: 'company',
      unique_field: 'domain_norm',
      csv_text: csv,
      chunk_size: 2,
    });
    assert.equal(chunked.status, 201);
    assert.equal(chunked.json.chunksProcessed, 2);
    assert.equal(chunked.json.processedRows, 3);
    assert.equal(chunked.json.failedRows, 1);
    assert.ok(chunked.json.errorCsv.includes('not_a_valid_domain'));

    const alphaQuery = await api('POST', '/v1/objects/company/query', {
      filter: { op: 'eq', field: 'domain_norm', value: 'alphacoffee.io' },
    });
    assert.equal(alphaQuery.status, 200);
    assert.equal(alphaQuery.json.rows[0].custom_fields.hq_city, 'Seattle');
    assert.equal(alphaQuery.json.rows[0].custom_fields.account_tier, 'Enterprise');

    // Seed immutable attribution on Alpha Coffee, then re-import via generic POST /v1/bulk/csv with new custom field + conflicting origin_bucket
    const alphaId = alphaQuery.json.rows[0].id;
    const setOrigin = await api('PATCH', `/v1/objects/company/records/${alphaId}`, {
      custom_fields: {
        origin_bucket: 'referral',
        origin_captured_at: '2026-01-15T00:00:00.000Z',
        first_seen_at: '2026-01-15T00:00:00.000Z',
      },
    });
    assert.equal(setOrigin.status, 200);

    const reimport = await api('POST', '/v1/bulk/csv', {
      object_slug: 'company',
      unique_field: 'domain_norm',
      dry_run: false,
      csv_text: [
        'Company Name,Domain,Sales Region,origin_bucket',
        'Alpha Coffee,alphacoffee.io,PNW,cold_outbound',
      ].join('\n'),
    });
    assert.equal(reimport.status, 201);
    assert.equal(reimport.json.job.processed_rows, 1);

    const alphaAfter = await api('GET', `/v1/objects/company/records/${alphaId}`);
    assert.equal(alphaAfter.status, 200);
    assert.equal(alphaAfter.json.record.custom_fields.hq_city, 'Seattle');
    assert.equal(alphaAfter.json.record.custom_fields.account_tier, 'Enterprise');
    assert.equal(alphaAfter.json.record.custom_fields.sales_region, 'PNW');
    assert.equal(alphaAfter.json.record.custom_fields.origin_bucket, 'referral');
    assert.equal(alphaAfter.json.record.custom_fields.origin_captured_at, '2026-01-15T00:00:00.000Z');

    // Person CSV import persists custom columns (phone, linkedin_url, persona_tier) into custom_fields
    const personCsvImport = await api('POST', '/v1/bulk/csv', {
      object_slug: 'person',
      unique_field: 'primary_email_norm',
      dry_run: false,
      csv_text: [
        'First Name,Last Name,Email,Phone,Persona Tier',
        'Nora,Berg,nora@alphacoffee.io,+1-206-555-0199,Champion',
      ].join('\n'),
    });
    assert.equal(personCsvImport.status, 201);
    assert.equal(personCsvImport.json.job.processed_rows, 1);
    const noraQuery = await api('POST', '/v1/objects/person/query', {
      filter: { op: 'eq', field: 'primary_email_norm', value: 'nora@alphacoffee.io' },
    });
    assert.equal(noraQuery.status, 200);
    assert.equal(noraQuery.json.rows[0].custom_fields.phone, '+1-206-555-0199');
    assert.equal(noraQuery.json.rows[0].custom_fields.persona_tier, 'Champion');

    // 8. Cross-Tenant FORCE RLS Isolation on crm_cadence_runs
    const bCadences = await api('GET', '/v1/cadences', undefined, 'org_p3_b');
    assert.equal(bCadences.status, 200);
    assert.equal(bCadences.json.runs.length, 0);
  } finally {
    await appPool.end();
  }
});
