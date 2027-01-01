import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/app.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

describe('P0 migration HTTP API, dry_run, opt-out outbound enforcement, and prospect eligibility live PG18', { skip: !ADMIN_URL && !REQUIRE_PG }, () => {
  const scratch = `crm_p0_api_${process.pid}_${Date.now()}`;
  const appPassword = 'crm_p0_api_test_password_2026';
  let serverPool;
  let adminPool;
  let appPool;
  let app;
  let mail;
  let sentOutbound;
  let prevOutboundInterlock;

  const orgId = 'org_p0_mig_api';

  const api = async (method, path, body) => {
    const headers = {
      authorization: 'Bearer p0_mig_token',
      'x-archway-org-id': orgId,
      'x-archway-actor-id': 'founder',
      'x-archway-role': 'admin',
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await app.request(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  };

  before(async () => {
    if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
    prevOutboundInterlock = process.env.CRM_DISABLE_AUTOMATED_OUTBOUND;
    process.env.CRM_DISABLE_AUTOMATED_OUTBOUND = '0';

    serverPool = createCrmPool(ADMIN_URL);
    await serverPool.query(`CREATE DATABASE ${scratch}`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${scratch}`;
    adminPool = createCrmPool(url.toString());
    await applyCrmMigrations(adminPool, { appRole: scratch, appPassword });
    url.username = scratch;
    url.password = appPassword;
    appPool = createCrmPool(url.toString());

    mail = new SandboxMailTransport();
    sentOutbound = [];
    ({ app } = createCrmApp({
      repo: new CrmRepository(appPool),
      mail,
      mailboxAdapters: {
        imap_smtp: {
          provider: 'imap_smtp',
          send: async (msg) => {
            sentOutbound.push(msg);
            return { externalMessageId: `msg_${sentOutbound.length}`, threadId: `thr_${sentOutbound.length}` };
          },
          syncDelta: async () => ({ messages: [], nextCursor: null }),
        },
      },
      mailFrom: 'sales@crm.archway.local',
      replyToDomain: 'inbound.archway.local',
      replySigningSecret: 'p0_mig_reply_secret_2026',
      portalSigningSecret: 'p0_mig_portal_secret_2026',
      auth: { standaloneToken: 'p0_mig_token', defaultOrgId: orgId },
    }));

    const b2bPack = JSON.parse(
      readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'),
    );
    const applyRes = await api('PUT', '/v1/config', { pack: b2bPack, dryRun: false });
    assert.equal(applyRes.status, 200);
  });

  after(async () => {
    if (prevOutboundInterlock === undefined) delete process.env.CRM_DISABLE_AUTOMATED_OUTBOUND;
    else process.env.CRM_DISABLE_AUTOMATED_OUTBOUND = prevOutboundInterlock;
    await appPool?.end();
    await adminPool?.end();
    await serverPool?.query(`DROP DATABASE IF EXISTS ${scratch}`);
    await serverPool?.query(`DROP ROLE IF EXISTS ${scratch}`);
    await serverPool?.end();
  });

  it('enforces dry_run, number_format, opt-out blocking across rep & cadence delivery paths, and does not suppress $5M Annual Revenue prospects', async () => {
    // 1. Dry-run via HTTP API returns 200 and leaves DB untouched
    const dryRes = await api('POST', '/v1/import/migrate', {
      source: 'hubspot',
      dry_run: true,
      number_format: 'eu',
      companies_csv: 'Record ID,Name,Domain,Annual Revenue\nco_1,Prospect FiveM,prospect5m.example,"5.000.000"',
      people_csv: [
        'Email,First Name,Company Domain,Opted out of email',
        'suppressed@prospect5m.example,NoMail,prospect5m.example,TRUE',
        'buyer@prospect5m.example,ActiveBuyer,prospect5m.example,FALSE',
      ].join('\n'),
      deals_csv: 'Record ID,Deal Name,Deal Stage,Amount,Currency,Company Domain\nd_1,EU Deal,Negotiation,"1.234,56",EUR,prospect5m.example',
    });
    assert.equal(dryRes.status, 200, JSON.stringify(dryRes.json));
    assert.equal(dryRes.json.dry_run, true);
    assert.equal(dryRes.json.suppressed_contacts, 1);
    assert.deepEqual(dryRes.json.would_create, { companies: 1, people: 2, deals: 1 });
    assert.deepEqual(dryRes.json.total_deal_amount_by_currency, { EUR: 123_456 });
    assert.equal((await api('POST', '/v1/objects/deal/query', { limit: 10 })).json.rows.length, 0);

    // 2. Live import via HTTP API
    const liveRes = await api('POST', '/v1/import/migrate', {
      source: 'hubspot',
      number_format: 'eu',
      companies_csv: 'Record ID,Name,Domain,Annual Revenue\nco_1,Prospect FiveM,prospect5m.example,"5.000.000"',
      people_csv: [
        'Email,First Name,Company Domain,Opted out of email',
        'suppressed@prospect5m.example,NoMail,prospect5m.example,TRUE',
        'buyer@prospect5m.example,ActiveBuyer,prospect5m.example,FALSE',
      ].join('\n'),
      deals_csv: 'Record ID,Deal Name,Deal Stage,Amount,Currency,Company Domain\nd_1,EU Deal,Negotiation,"1.234,56",EUR,prospect5m.example',
    });
    assert.equal(liveRes.status, 201, JSON.stringify(liveRes.json));
    assert.equal(liveRes.json.suppressed_contacts, 1);
    assert.deepEqual(liveRes.json.total_deal_amount_by_currency, { EUR: 123_456 });

    const people = (await api('POST', '/v1/objects/person/query', { limit: 10 })).json.rows;
    const suppressedPerson = people.find((p) => p.primary_email_norm === 'suppressed@prospect5m.example');
    const activeBuyer = people.find((p) => p.primary_email_norm === 'buyer@prospect5m.example');
    assert.equal(suppressedPerson.consent_state, 'withdrawn');
    assert.notEqual(activeBuyer.consent_state, 'withdrawn');

    // Provision an IMAP/SMTP mailbox backed by a test spy adapter for Lane 1 rep sends and cadence steps
    const mbRes = await api('POST', '/v1/mailboxes', {
      email_address: 'founder@vendor.example',
      provider: 'imap_smtp',
      connect_binding_ref: 'connect:smtp/rep-founder',
      privacy_tier: 'full_content',
      daily_send_cap: 50,
    });
    assert.equal(mbRes.status, 201, JSON.stringify(mbRes.json));
    const mailboxId = mbRes.json.mailbox.id;

    // Import suppressed contacts across the remaining providers (Salesforce, Folk, Attio, Apollo)
    const providerImports = [
      { source: 'salesforce', people_csv: 'Email,HasOptedOutOfEmail\nsf_optout@prospect5m.example,true' },
      { source: 'folk', people_csv: 'Email,Do Not Contact\nfolk_optout@prospect5m.example,yes' },
      { source: 'attio', people_csv: 'Email,Unsubscribed\nattio_optout@prospect5m.example,1' },
      { source: 'apollo', people_csv: 'Email,Email Status\napollo_optout@prospect5m.example,bounced' },
    ];
    for (const payload of providerImports) {
      const r = await api('POST', '/v1/import/migrate', payload);
      assert.equal(r.status, 201, JSON.stringify(r.json));
      assert.equal(r.json.suppressed_contacts, 1);
    }

    // 3. Rep 1:1 send to EVERY imported opt-out (all 5 providers) is rejected fail-closed with CONSENT_WITHDRAWN and 0 sends
    for (const email of [
      'suppressed@prospect5m.example',
      'sf_optout@prospect5m.example',
      'folk_optout@prospect5m.example',
      'attio_optout@prospect5m.example',
      'apollo_optout@prospect5m.example',
    ]) {
      const repBlocked = await api('POST', `/v1/mailboxes/${mailboxId}/send`, {
        to_email: email,
        subject: 'Checking in',
        text: 'Hello',
      });
      assert.equal(repBlocked.status, 403, `Expected 403 for ${email}: ${JSON.stringify(repBlocked.json)}`);
      assert.equal(repBlocked.json.error.code, 'CONSENT_WITHDRAWN');
    }
    assert.equal(mail.sent.length, 0);
    assert.equal(sentOutbound.length, 0);

    // 4. Cadence send to imported opt-out stops immediately with stopped_consent and 0 sends
    const supEnroll = await api('POST', '/v1/cadences/enroll', {
      cadence_slug: 'optout_check',
      mailbox_id: mailboxId,
      person_id: suppressedPerson.id,
      steps: [{ delay_hours: 0, subject: 'Hi', body_text: 'Body' }],
    });
    assert.equal(supEnroll.status, 201, JSON.stringify(supEnroll.json));
    const supAdvance = await api('POST', `/v1/cadences/${supEnroll.json.run.id}/advance`, {});
    assert.equal(supAdvance.status, 200);
    assert.equal(supAdvance.json.outcome, 'stopped_consent');
    assert.equal(mail.sent.length, 0);
    assert.equal(sentOutbound.length, 0);

    // 5. Cadence send to $5M Annual Revenue prospect is NOT paused as existing customer!
    const buyerEnroll = await api('POST', '/v1/cadences/enroll', {
      cadence_slug: 'prospect_outreach',
      mailbox_id: mailboxId,
      person_id: activeBuyer.id,
      steps: [{ delay_hours: 0, subject: 'Intro', body_text: 'Hello from Archway' }],
    });
    assert.equal(buyerEnroll.status, 201, JSON.stringify(buyerEnroll.json));
    const buyerAdvance = await api('POST', `/v1/cadences/${buyerEnroll.json.run.id}/advance`, {});
    assert.equal(buyerAdvance.status, 200);
    assert.notEqual(buyerAdvance.json.outcome, 'paused_existing_customer');
    assert.equal(buyerAdvance.json.outcome, 'completed');
    assert.equal(sentOutbound.length, 1);
    assert.equal(sentOutbound[0].toEmail, 'buyer@prospect5m.example');

    // 6. R4 P0-3 HTTP API verification:
    // (a) Malformed unterminated quote returns 422 MALFORMED_CSV identifying line 2
    const malformedRes = await api('POST', '/v1/import/migrate', {
      source: 'hubspot',
      dry_run: true,
      people_csv: 'Email,Name,Unsubscribed\na@example.org,"Hello,Yes\nb@example.org,B,Yes',
    });
    assert.equal(malformedRes.status, 422, JSON.stringify(malformedRes.json));
    assert.equal(malformedRes.json.error.code, 'MALFORMED_CSV');
    assert.match(malformedRes.json.error.message, /line 2/i);

    // (b) Folk colliding list slugs (VIP! vs VIP+) plan 2 distinct lists
    const folkDry = await api('POST', '/v1/import/migrate', {
      source: 'folk',
      dry_run: true,
      people_csv: 'Email,Groups\nvip1@prospect5m.example,VIP!\nvip2@prospect5m.example,VIP+',
    });
    assert.equal(folkDry.status, 200);
    assert.equal(folkDry.json.lists_planned, 2);
    assert.equal(folkDry.json.list_memberships_planned, 2);

    // (c) HubSpot Email hard bounce reason suppresses contact and blocks rep 1:1 send with 403 CONSENT_WITHDRAWN
    const bounceRes = await api('POST', '/v1/import/migrate', {
      source: 'hubspot',
      people_csv: 'Record ID - Contacts,Email,Record ID - Companies,Email hard bounce reason\nhs_b_1,hardbounce@prospect5m.example,co_1,UNKNOWN_USER',
    });
    assert.equal(bounceRes.status, 201, JSON.stringify(bounceRes.json));
    assert.equal(bounceRes.json.suppressed_contacts, 1);
    const bounceBlocked = await api('POST', `/v1/mailboxes/${mailboxId}/send`, {
      to_email: 'hardbounce@prospect5m.example',
      subject: 'Check',
      text: 'Hi',
    });
    assert.equal(bounceBlocked.status, 403);
    assert.equal(bounceBlocked.json.error.code, 'CONSENT_WITHDRAWN');

    // (d) Invalid deal currency is quarantined and excluded from USD totals
    const invCcyDry = await api('POST', '/v1/import/migrate', {
      source: 'hubspot',
      dry_run: true,
      deals_csv: 'Record ID,Deal Name,Deal Stage,Amount,Currency\nd_inv,Bad Ccy,Proposal,50000,INVALID',
    });
    assert.equal(invCcyDry.status, 200);
    assert.equal(invCcyDry.json.would_create.deals, 0);
    assert.deepEqual(invCcyDry.json.total_deal_amount_by_currency, {});
    assert.equal(invCcyDry.json.conflicts.length, 1);
    assert.equal(invCcyDry.json.conflicts[0].reason, 'invalid_currency');
  });
});
