import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  materializeSubscriptionFromQuoteTx,
  withOrgReadQuery,
  withOrgTx,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { buildWarrantBinding } from '@archwayai/crm-mcp';
import { createCrmApp } from '../dist/app.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const APP_TOKEN = 'w12d_subscriptions_ndr_test_token_32b_min';
const AGENT_TOKEN = 'w12d_agent_direct_test_token_32b_minimum';

describe('Wave 12D: Canonical Subscriptions, Quote Write-Through, Exact Waterfall & Cohort NDR/GRR (live PG 18.7)', { skip: !ADMIN_URL }, () => {
  let serverPool;
  let adminPool;
  let appPool;
  let dbName;
  let appRole;
  let appPass;
  let repo;
  let app;

  const pack = JSON.parse(readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'));

  // Controlled Action Ledger mock verifying war_v1 warrants strictly by action, target, subject, and inputDigest
  const issuedWarrants = new Map();
  const completedActions = [];
  const mockLedger = {
    async propose() {
      return { status: 'denied', actionId: 'act_denied', reason: 'Agent revisions require pre-verified war_v1 warrant' };
    },
    async verifyWarrant(token, expectedAction, binding) {
      const rec = issuedWarrants.get(token);
      if (!rec) return { valid: false, actionId: '', warrantToken: token, reason: 'unknown warrant' };
      if (rec.action !== expectedAction) {
        return { valid: false, actionId: rec.actionId, warrantToken: token, reason: 'action mismatch' };
      }
      if (binding?.target && rec.target !== binding.target) {
        return { valid: false, actionId: rec.actionId, warrantToken: token, reason: 'target mismatch' };
      }
      if (binding?.subject && rec.subject !== binding.subject) {
        return { valid: false, actionId: rec.actionId, warrantToken: token, reason: 'subject mismatch' };
      }
      if (binding?.inputDigest && rec.inputDigest !== binding.inputDigest) {
        return { valid: false, actionId: rec.actionId, warrantToken: token, reason: 'input digest mismatch' };
      }
      return {
        valid: true,
        actionId: rec.actionId,
        warrantToken: token,
        target: rec.target,
        subject: rec.subject,
        inputDigest: rec.inputDigest,
      };
    },
    async complete(actionId, warrantToken, outcome, providerRef) {
      completedActions.push({ actionId, warrantToken, outcome, providerRef });
      return { receiptId: `rcpt_${actionId}`, status: outcome };
    },
  };

  const headersFor = (orgId, opts = {}) => ({
    authorization: `Bearer ${opts.token ?? APP_TOKEN}`,
    'content-type': 'application/json',
    'x-archway-org-id': orgId,
    'x-archway-actor-id': opts.actorId ?? 'usr_founder',
    'x-archway-role': opts.role ?? 'admin',
    ...(opts.warrant ? { 'x-archway-warrant': opts.warrant } : {}),
  });

  const api = async (method, urlPath, body, orgId, opts = {}) => {
    const res = await app.fetch(
      new Request(`http://local${urlPath}`, {
        method,
        headers: headersFor(orgId, opts),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  };

  const provisionOrg = async (prefix) => {
    const orgId = `org_w12d_${prefix}_${randomBytes(3).toString('hex')}`;
    const res = await api('PUT', '/v1/config', { pack, dryRun: false }, orgId);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return orgId;
  };

  before(async () => {
    dbName = `crm_w12d_${randomBytes(4).toString('hex')}`;
    appRole = `crm_w12d_app_${randomBytes(4).toString('hex')}`;
    appPass = `w12d_${randomBytes(16).toString('hex')}`;

    serverPool = createCrmPool(ADMIN_URL, { max: 2, pipeline: false });
    serverPool.on('error', () => {});
    await serverPool.query(`CREATE DATABASE ${dbName}`);

    const adminDbUrl = new URL(ADMIN_URL);
    adminDbUrl.pathname = `/${dbName}`;
    adminPool = createCrmPool(adminDbUrl.toString(), { max: 4, pipeline: false });
    adminPool.on('error', () => {});
    try {
      await applyCrmMigrations(adminPool, { appRole, appPassword: appPass });
    } finally {
      await adminPool.end().catch(() => {});
      adminPool = null;
    }

    const appDbUrl = new URL(adminDbUrl.toString());
    appDbUrl.username = appRole;
    appDbUrl.password = appPass;
    appPool = createCrmPool(appDbUrl.toString(), { max: 8, pipeline: false });
    appPool.on('error', () => {});

    repo = new CrmRepository(appPool);

    const created = createCrmApp({
      repo,
      ledger: mockLedger,
      mail: new SandboxMailTransport(),
      mailFrom: 'sales@archway.test',
      replyToDomain: 'reply.archway.test',
      replySigningSecret: 'w12d_test_reply_signing_secret_32_bytes_min',
      portalSigningSecret: 'w12d_test_portal_signing_secret_32_bytes_min',
      auth: {
        standaloneToken: APP_TOKEN,
        defaultOrgId: 'org_w12d_default',
        verifyToken: async (token, headers) => {
          if (token === AGENT_TOKEN) {
            return {
              orgId: headers.get('x-archway-org-id') ?? 'org_w12d_default',
              actorId: headers.get('x-archway-actor-id') ?? 'agent_revops',
              actorKind: 'agent',
              sourceKind: 'agent',
              role: 'admin',
              teamIds: [],
            };
          }
          return null;
        },
      },
    });
    app = created.app;
  });

  after(async () => {
    await appPool?.end().catch(() => {});
    await adminPool?.end().catch(() => {});
    if (serverPool && dbName) {
      await serverPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
    }
    if (serverPool && appRole) {
      await serverPool.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
    }
    await serverPool?.end().catch(() => {});
  });

  it('1. Quote acceptance auto-materializes canonical subscription for mixed SaaS quotes (excluding one-time setup) and creates 0 subscriptions for pure one-time quotes', async () => {
    const orgId = await provisionOrg('qwt');

    // Company A: mixed recurring + one-time quote
    const compA = await api('POST', '/v1/objects/company/records', { name: 'Helios SaaS', currency: 'USD', arr_cents: 0 }, orgId);
    assert.equal(compA.status, 201);
    const companyAId = compA.json.record.id;

    const dealA = await api(
      'POST',
      '/v1/objects/deal/records',
      { title: 'Helios Annual Platform', stage_slug: 'proposal', amount_cents: 380_000, currency: 'USD', company_id: companyAId },
      orgId,
    );
    assert.equal(dealA.status, 201);
    const dealAId = dealA.json.record.id;

    const quoteA = await api(
      'POST',
      `/v1/deals/${dealAId}/quotes`,
      {
        title: 'Helios SaaS Order Form',
        currency: 'USD',
        recipient_email: 'cfo@helios.test',
        line_items: [
          { name: 'Implementation Setup', sku: 'SETUP', quantity: 1, unit_price_cents: 250_000, billing_interval: 'one_time' },
          { name: 'Core Platform Annual', sku: 'CORE-YR', quantity: 1, unit_price_cents: 120_000, billing_interval: 'annual' },
          { name: 'Analytics Add-on Monthly', sku: 'ADDON-MO', quantity: 1, unit_price_cents: 10_000, billing_interval: 'monthly' },
        ],
      },
      orgId,
    );
    assert.equal(quoteA.status, 201);
    const quoteAId = quoteA.json.quote.id;

    await withOrgTx(appPool, orgId, async (client) => {
      await client.query(`UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1::uuid`, [quoteAId]);
    });
    const tokA = await api(
      'POST',
      '/v1/portals/tokens',
      { kind: 'quote_room', target_object_slug: 'quote', target_record_id: quoteAId },
      orgId,
    );
    assert.equal(tokA.status, 201);

    const acceptA = await app.fetch(
      new Request(`http://local/v1/public/quotes/${encodeURIComponent(tokA.json.token)}/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          signer_name: 'Nadia Park',
          signer_email: 'cfo@helios.test',
          mark_deal_won: true,
        }),
      }),
    );
    assert.equal(acceptA.status, 200, JSON.stringify(await acceptA.clone().json()));

    // Verify canonical subscription materialized with exact $2,400 ARR ($1,200 + 12*$100), excluding $2,500 one-time setup!
    const subsList = await api('GET', `/v1/subscriptions?company_id=${companyAId}`, undefined, orgId);
    assert.equal(subsList.status, 200, JSON.stringify(subsList.json));
    assert.equal(subsList.json.total_count, 1);
    const subA = subsList.json.subscriptions[0];
    assert.equal(subA.current_arr_cents, 240_000);
    assert.equal(subA.current_mrr_cents, 20_000);
    assert.equal(subA.currency, 'USD');
    assert.equal(subA.status, 'active');

    const subADetail = await api('GET', `/v1/subscriptions/${subA.id}`, undefined, orgId);
    assert.equal(subADetail.status, 200);
    assert.equal(subADetail.json.revisions.length, 1);
    assert.equal(subADetail.json.revisions[0].event_type, 'new');
    assert.equal(subADetail.json.revisions[0].new_arr_cents, 240_000);
    assert.equal(subADetail.json.revisions[0].one_time_cents, 250_000);
    assert.equal(subADetail.json.revisions[0].source_quote_id, quoteAId);

    // Company A arr_cents monotonically updated to $2,400
    const compAAfter = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT arr_cents::text AS arr_cents FROM public.crm_companies WHERE id = $1::uuid`,
      [companyAId],
    );
    assert.equal(Number(compAAfter.rows[0].arr_cents), 240_000);

    // Idempotency: calling materializeSubscriptionFromQuoteTx again for the same quoteId returns alreadyExisted=true
    const idemp = await withOrgTx(appPool, orgId, (client) =>
      materializeSubscriptionFromQuoteTx(client, orgId, {
        quoteId: quoteAId,
        dealId: dealAId,
        companyId: companyAId,
        currency: 'USD',
        signedAtIso: new Date().toISOString(),
        lineItems: [{ name: 'Core Platform Annual', quantity: 1, unit_price_cents: 120_000, billing_interval: 'annual' }],
        actorId: 'cfo@helios.test',
      }),
    );
    assert.equal(idemp.materialized, true);
    assert.equal(idemp.alreadyExisted, true);
    assert.equal(idemp.subscription.id, subA.id);

    // Company B: PURE ONE-TIME quote ($10,000 implementation) -> MUST create 0 subscriptions!
    const compB = await api('POST', '/v1/objects/company/records', { name: 'Services Only LLC', currency: 'USD', arr_cents: 0 }, orgId);
    assert.equal(compB.status, 201);
    const companyBId = compB.json.record.id;

    const dealB = await api(
      'POST',
      '/v1/objects/deal/records',
      { title: 'One-Time Migration Services', stage_slug: 'proposal', amount_cents: 1_000_000, currency: 'USD', company_id: companyBId },
      orgId,
    );
    const dealBId = dealB.json.record.id;

    const quoteB = await api(
      'POST',
      `/v1/deals/${dealBId}/quotes`,
      {
        title: 'Services SOW',
        currency: 'USD',
        recipient_email: 'ops@services.test',
        line_items: [
          { name: 'Data Migration Fee', sku: 'MIG-OT', quantity: 1, unit_price_cents: 1_000_000, billing_interval: 'one_time' },
        ],
      },
      orgId,
    );
    assert.equal(quoteB.status, 201);
    const quoteBId = quoteB.json.quote.id;

    await withOrgTx(appPool, orgId, async (client) => {
      await client.query(`UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1::uuid`, [quoteBId]);
    });
    const tokB = await api(
      'POST',
      '/v1/portals/tokens',
      { kind: 'quote_room', target_object_slug: 'quote', target_record_id: quoteBId },
      orgId,
    );
    const acceptB = await app.fetch(
      new Request(`http://local/v1/public/quotes/${encodeURIComponent(tokB.json.token)}/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          signer_name: 'Sam Ops',
          signer_email: 'ops@services.test',
          mark_deal_won: true,
        }),
      }),
    );
    assert.equal(acceptB.status, 200);

    const subsB = await api('GET', `/v1/subscriptions?company_id=${companyBId}`, undefined, orgId);
    assert.equal(subsB.status, 200);
    assert.equal(subsB.json.total_count, 0, 'pure one-time quote MUST create 0 subscriptions');

    const compBAfter = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT arr_cents::text AS arr_cents FROM public.crm_companies WHERE id = $1::uuid`,
      [companyBId],
    );
    assert.equal(Number(compBAfter.rows[0].arr_cents), 0, 'one-time fees must NEVER inflate company ARR');

    // /v1/analytics/renewals uses canonical subscriptions and splits one-time bookings cleanly
    const renewals = await api('GET', '/v1/analytics/renewals', undefined, orgId);
    assert.equal(renewals.status, 200, JSON.stringify(renewals.json));
    assert.equal(renewals.json.renewals.data_source, 'canonical_subscriptions');
    assert.equal(renewals.json.renewals.source_incomplete, false);
    assert.equal(renewals.json.renewals.active_arr_cents, 240_000);
    assert.equal(renewals.json.renewals.active_arr_currency, 'USD');
    assert.equal(renewals.json.renewals.one_time_won_cents, 1_250_000); // $2,500 + $10,000

    // /v1/reports/executive-digest includes canonical data_source and ARR KPIs
    const digest = await api('POST', '/v1/reports/executive-digest', {}, orgId);
    assert.equal(digest.status, 200, JSON.stringify(digest.json));
    assert.equal(digest.json.digest.data_source, 'canonical_subscriptions');
    assert.equal(digest.json.digest.kpis.data_source, 'canonical_subscriptions');
    assert.equal(digest.json.digest.kpis.active_arr_cents, 240_000);
    assert.equal(digest.json.digest.kpis.net_new_arr_cents, 240_000);
  });

  it('2. Full revision lifecycle (new -> expansion -> contraction -> renewal -> churn -> reactivation) preserves exact waterfall identity', async () => {
    const orgId = await provisionOrg('waterfall');

    const comp1 = (await api('POST', '/v1/objects/company/records', { name: 'Alpha Inc', currency: 'USD' }, orgId)).json.record;
    const comp2 = (await api('POST', '/v1/objects/company/records', { name: 'Beta Inc', currency: 'USD' }, orgId)).json.record;
    const comp3 = (await api('POST', '/v1/objects/company/records', { name: 'Gamma New Logo', currency: 'USD' }, orgId)).json.record;

    // Sub 1 starts on 2026-01-01 at $100,000 ARR
    const sub1Res = await api(
      'POST',
      '/v1/subscriptions',
      {
        company_id: comp1.id,
        plan_name: 'Alpha Enterprise',
        currency: 'USD',
        billing_interval: 'annual',
        status: 'active',
        current_arr_cents: 10_000_000,
        current_mrr_cents: 833_333,
        started_on: '2026-01-01',
        current_term_start: '2026-01-01',
        current_term_end: '2027-01-01',
      },
      orgId,
    );
    assert.equal(sub1Res.status, 201, JSON.stringify(sub1Res.json));
    const sub1Id = sub1Res.json.subscription.id;

    // Sub 2 starts on 2026-01-01 at $100,000 ARR
    const sub2Res = await api(
      'POST',
      '/v1/subscriptions',
      {
        company_id: comp2.id,
        plan_name: 'Beta Core',
        currency: 'USD',
        billing_interval: 'annual',
        status: 'active',
        current_arr_cents: 10_000_000,
        current_mrr_cents: 833_333,
        started_on: '2026-01-01',
        current_term_start: '2026-01-01',
        current_term_end: '2027-01-01',
      },
      orgId,
    );
    assert.equal(sub2Res.status, 201);
    const sub2Id = sub2Res.json.subscription.id;

    // Sub 1: expansion (+$40k -> $140k) on 2026-02-01
    const expRes = await api(
      'POST',
      `/v1/subscriptions/${sub1Id}/revisions`,
      { event_type: 'expansion', effective_from: '2026-02-01', currency: 'USD', new_arr_cents: 14_000_000, new_mrr_cents: 1_166_667 },
      orgId,
    );
    assert.equal(expRes.status, 201, JSON.stringify(expRes.json));

    // Reject overlapping/earlier effective_from (2026-01-15 < 2026-02-01)
    const overlapRes = await api(
      'POST',
      `/v1/subscriptions/${sub1Id}/revisions`,
      { event_type: 'expansion', effective_from: '2026-01-15', currency: 'USD', new_arr_cents: 15_000_000, new_mrr_cents: 1_250_000 },
      orgId,
    );
    assert.equal(overlapRes.status, 422);
    assert.equal(overlapRes.json.error.code, 'EFFECTIVE_DATE_OVERLAP');

    // Sub 1: contraction (-$20k -> $120k) on 2026-03-01
    const contRes = await api(
      'POST',
      `/v1/subscriptions/${sub1Id}/revisions`,
      { event_type: 'contraction', effective_from: '2026-03-01', currency: 'USD', new_arr_cents: 12_000_000, new_mrr_cents: 1_000_000 },
      orgId,
    );
    assert.equal(contRes.status, 201);

    // Sub 1: flat renewal ($120k -> $120k) on 2026-04-01
    const renRes = await api(
      'POST',
      `/v1/subscriptions/${sub1Id}/revisions`,
      {
        event_type: 'renewal',
        effective_from: '2026-04-01',
        currency: 'USD',
        new_arr_cents: 12_000_000,
        new_mrr_cents: 1_000_000,
        new_term_start: '2026-04-01',
        new_term_end: '2027-04-01',
      },
      orgId,
    );
    assert.equal(renRes.status, 201);

    // Reject churn with non-zero ARR
    const badChurn = await api(
      'POST',
      `/v1/subscriptions/${sub2Id}/revisions`,
      { event_type: 'churn', effective_from: '2026-02-15', currency: 'USD', new_arr_cents: 100, new_mrr_cents: 8 },
      orgId,
    );
    assert.equal(badChurn.status, 422);

    // Sub 2: churn (-$100k -> $0) on 2026-02-15, then reactivation (+$80k -> $80k) on 2026-05-01
    const churnRes = await api(
      'POST',
      `/v1/subscriptions/${sub2Id}/revisions`,
      { event_type: 'churn', effective_from: '2026-02-15', currency: 'USD', new_arr_cents: 0, new_mrr_cents: 0, churn_reason_code: 'budget' },
      orgId,
    );
    assert.equal(churnRes.status, 201);
    assert.equal(churnRes.json.subscription.status, 'churned');

    const reactRes = await api(
      'POST',
      `/v1/subscriptions/${sub2Id}/revisions`,
      { event_type: 'reactivation', effective_from: '2026-05-01', currency: 'USD', new_arr_cents: 8_000_000, new_mrr_cents: 666_667 },
      orgId,
    );
    assert.equal(reactRes.status, 201);
    assert.equal(reactRes.json.subscription.status, 'active');

    // Sub 3: new logo acquired on 2026-03-15 at $50,000 ARR
    const sub3Res = await api(
      'POST',
      '/v1/subscriptions',
      {
        company_id: comp3.id,
        plan_name: 'Gamma Growth',
        currency: 'USD',
        billing_interval: 'annual',
        status: 'active',
        current_arr_cents: 5_000_000,
        current_mrr_cents: 416_667,
        started_on: '2026-03-15',
        current_term_start: '2026-03-15',
        current_term_end: '2027-03-15',
      },
      orgId,
    );
    assert.equal(sub3Res.status, 201);

    // Check revision effective_to continuity on Sub 1
    const sub1Detail = await api('GET', `/v1/subscriptions/${sub1Id}`, undefined, orgId);
    assert.equal(sub1Detail.json.revisions.length, 4);
    assert.equal(sub1Detail.json.revisions[0].effective_to, '2026-01-31');
    assert.equal(sub1Detail.json.revisions[1].effective_to, '2026-02-28');
    assert.equal(sub1Detail.json.revisions[2].effective_to, '2026-03-31');
    assert.equal(sub1Detail.json.revisions[3].effective_to, null);

    // Verify exact ARR Movement Waterfall over [2026-01-01, 2026-06-30]
    const metricsRes = await api(
      'GET',
      '/v1/analytics/saas-metrics?start_date=2026-01-01&end_date=2026-06-30&cohort_grain=quarter',
      undefined,
      orgId,
    );
    assert.equal(metricsRes.status, 200, JSON.stringify(metricsRes.json));
    const usd = metricsRes.json.metrics.by_currency.find((b) => b.currency === 'USD');
    assert.ok(usd);
    assert.equal(usd.beginning_arr_cents, 20_000_000);
    assert.equal(usd.new_arr_cents, 5_000_000);
    assert.equal(usd.expansion_arr_cents, 4_000_000);
    assert.equal(usd.reactivation_arr_cents, 8_000_000);
    assert.equal(usd.contraction_arr_cents, 2_000_000);
    assert.equal(usd.churn_arr_cents, 10_000_000);
    assert.equal(usd.net_new_arr_cents, 5_000_000);
    assert.equal(usd.ending_arr_cents, 25_000_000);
    assert.equal(
      usd.beginning_arr_cents +
        usd.new_arr_cents +
        usd.expansion_arr_cents +
        usd.reactivation_arr_cents -
        usd.contraction_arr_cents -
        usd.churn_arr_cents,
      usd.ending_arr_cents,
      'Exact accounting identity must hold',
    );
  });

  it('3. Exact Cohort NDR & GRR exclude post-start new logos, compute exact bps (12000 / 9000), disclose empty cohorts, and build cohort retention matrix', async () => {
    const orgId = await provisionOrg('cohort');

    const compA = (await api('POST', '/v1/objects/company/records', { name: 'Cohort Alpha', currency: 'USD' }, orgId)).json.record;
    const compB = (await api('POST', '/v1/objects/company/records', { name: 'Cohort Beta', currency: 'USD' }, orgId)).json.record;
    const compNew = (await api('POST', '/v1/objects/company/records', { name: 'Post-Start Logo', currency: 'USD' }, orgId)).json.record;

    // Starting cohort on 2026-01-01: Sub A ($100k) + Sub B ($100k) = $200k
    const subA = (
      await api(
        'POST',
        '/v1/subscriptions',
        {
          company_id: compA.id,
          plan_name: 'Alpha Plan',
          currency: 'USD',
          billing_interval: 'annual',
          current_arr_cents: 10_000_000,
          current_mrr_cents: 833_333,
          started_on: '2026-01-01',
          current_term_start: '2026-01-01',
          current_term_end: '2027-01-01',
        },
        orgId,
      )
    ).json.subscription;

    const subB = (
      await api(
        'POST',
        '/v1/subscriptions',
        {
          company_id: compB.id,
          plan_name: 'Beta Plan',
          currency: 'USD',
          billing_interval: 'annual',
          current_arr_cents: 10_000_000,
          current_mrr_cents: 833_333,
          started_on: '2026-01-01',
          current_term_start: '2026-01-01',
          current_term_end: '2027-01-01',
        },
        orgId,
      )
    ).json.subscription;

    // Sub A expands to $160k (+60%), Sub B contracts to $80k (-20%):
    //   Cohort ending = $160k + $80k = $240k -> NDR = 240/200 = 120% = 12000 bps!
    //   Cohort GRR capped = min(160k, 100k) + min(80k, 100k) = 180k -> GRR = 180/200 = 90% = 9000 bps!
    assert.equal(
      (
        await api(
          'POST',
          `/v1/subscriptions/${subA.id}/revisions`,
          { event_type: 'expansion', effective_from: '2026-02-01', currency: 'USD', new_arr_cents: 16_000_000, new_mrr_cents: 1_333_333 },
          orgId,
        )
      ).status,
      201,
    );
    assert.equal(
      (
        await api(
          'POST',
          `/v1/subscriptions/${subB.id}/revisions`,
          { event_type: 'contraction', effective_from: '2026-02-15', currency: 'USD', new_arr_cents: 8_000_000, new_mrr_cents: 666_667 },
          orgId,
        )
      ).status,
      201,
    );

    // Massive $500k new logo acquired AFTER startDate (2026-03-01) -> MUST NOT inflate cohort NDR/GRR!
    assert.equal(
      (
        await api(
          'POST',
          '/v1/subscriptions',
          {
            company_id: compNew.id,
            plan_name: 'Mega New Logo',
            currency: 'USD',
            billing_interval: 'annual',
            current_arr_cents: 50_000_000,
            current_mrr_cents: 4_166_667,
            started_on: '2026-03-01',
            current_term_start: '2026-03-01',
            current_term_end: '2027-03-01',
          },
          orgId,
        )
      ).status,
      201,
    );

    const res = await api(
      'GET',
      '/v1/analytics/saas-metrics?start_date=2026-01-01&end_date=2026-06-30&cohort_grain=quarter',
      undefined,
      orgId,
    );
    assert.equal(res.status, 200);
    const usd = res.json.metrics.by_currency[0];
    assert.equal(usd.cohort_starting_arr_cents, 20_000_000);
    assert.equal(usd.cohort_ending_arr_cents, 24_000_000, 'post-start new logo MUST be excluded from cohort ending ARR');
    assert.equal(usd.ndr_bps, 12000);
    assert.equal(usd.grr_bps, 9000);
    assert.equal(usd.unavailable_reason, null);

    // Cohort retention matrix check: 2026-Q1 cohort has periods 0 (2026-Q1) and 1 (2026-Q2)
    const q1Cohort = res.json.metrics.cohorts.find((c) => c.cohort_period === '2026-Q1' && c.currency === 'USD');
    assert.ok(q1Cohort, JSON.stringify(res.json.metrics.cohorts));
    assert.equal(q1Cohort.starting_subscriptions, 3);
    assert.equal(q1Cohort.starting_arr_cents, 70_000_000);
    assert.equal(q1Cohort.periods.length, 2);
    assert.equal(q1Cohort.periods[0].retained_arr_cents, 74_000_000);
    assert.equal(q1Cohort.periods[1].retained_arr_cents, 74_000_000);

    // Empty starting cohort window (2025-01-01..2025-03-31) returns null NDR/GRR with unavailable_reason='no_starting_cohort'
    const emptyRes = await api(
      'GET',
      '/v1/analytics/saas-metrics?start_date=2025-01-01&end_date=2025-03-31&cohort_grain=quarter',
      undefined,
      orgId,
    );
    assert.equal(emptyRes.status, 200);
    const emptyUsd = emptyRes.json.metrics.by_currency.find((b) => b.currency === 'USD');
    assert.ok(emptyUsd);
    assert.equal(emptyUsd.cohort_starting_arr_cents, 0);
    assert.equal(emptyUsd.ndr_bps, null);
    assert.equal(emptyUsd.grr_bps, null);
    assert.equal(emptyUsd.unavailable_reason, 'no_starting_cohort');
  });

  it('4. Multi-currency isolation (USD + JPY + EUR never summed blindly) and fail-closed FX consolidation via crm_fx_rates', async () => {
    const orgId = await provisionOrg('multiccy');

    const compUsd = (await api('POST', '/v1/objects/company/records', { name: 'US Corp', currency: 'USD' }, orgId)).json.record;
    const compEur = (await api('POST', '/v1/objects/company/records', { name: 'Berlin GmbH', currency: 'EUR' }, orgId)).json.record;
    const compJpy = (await api('POST', '/v1/objects/company/records', { name: 'Tokyo KK', currency: 'JPY' }, orgId)).json.record;

    // USD $10,000, EUR €5,000, JPY ¥25,000 (0-decimal!)
    assert.equal(
      (
        await api(
          'POST',
          '/v1/subscriptions',
          {
            company_id: compUsd.id,
            plan_name: 'US Annual',
            currency: 'USD',
            billing_interval: 'annual',
            current_arr_cents: 1_000_000,
            current_mrr_cents: 83_333,
            started_on: '2026-01-01',
            current_term_start: '2026-01-01',
            current_term_end: '2026-04-15',
          },
          orgId,
        )
      ).status,
      201,
    );
    assert.equal(
      (
        await api(
          'POST',
          '/v1/subscriptions',
          {
            company_id: compEur.id,
            plan_name: 'EU Annual',
            currency: 'EUR',
            billing_interval: 'annual',
            current_arr_cents: 500_000,
            current_mrr_cents: 41_667,
            started_on: '2026-01-01',
            current_term_start: '2026-01-01',
            current_term_end: '2026-05-01',
          },
          orgId,
        )
      ).status,
      201,
    );
    const subJpy = (
      await api(
        'POST',
        '/v1/subscriptions',
        {
          company_id: compJpy.id,
          plan_name: 'JP Annual',
          currency: 'JPY',
          billing_interval: 'annual',
          current_arr_cents: 25_000,
          current_mrr_cents: 2_083,
          started_on: '2026-01-01',
          current_term_start: '2026-01-01',
          current_term_end: '2026-04-10',
        },
        orgId,
      )
    ).json.subscription;

    // Expand JPY ¥25,000 -> ¥35,000 (+¥10,000) on 2026-02-01 to verify FX waterfall telescoping too!
    assert.equal(
      (
        await api(
          'POST',
          `/v1/subscriptions/${subJpy.id}/revisions`,
          { event_type: 'expansion', effective_from: '2026-02-01', currency: 'JPY', new_arr_cents: 35_000, new_mrr_cents: 2_917 },
          orgId,
        )
      ).status,
      201,
    );

    // 4a. Without targetCurrency: 3 strictly separated buckets, consolidated = null
    const nativeRes = await api(
      'GET',
      '/v1/analytics/saas-metrics?start_date=2026-01-01&end_date=2026-03-31&cohort_grain=quarter',
      undefined,
      orgId,
    );
    assert.equal(nativeRes.status, 200);
    const buckets = nativeRes.json.metrics.by_currency;
    assert.deepEqual(buckets.map((b) => b.currency).sort(), ['EUR', 'JPY', 'USD']);
    assert.equal(buckets.find((b) => b.currency === 'USD').ending_arr_cents, 1_000_000);
    assert.equal(buckets.find((b) => b.currency === 'EUR').ending_arr_cents, 500_000);
    assert.equal(buckets.find((b) => b.currency === 'JPY').ending_arr_cents, 35_000);
    assert.equal(nativeRes.json.metrics.consolidated, null);

    // 4b. With currency=USD BEFORE FX rates: fail-closed with missing_fx_pairs!
    const missingFxRes = await api(
      'GET',
      '/v1/analytics/saas-metrics?start_date=2026-01-01&end_date=2026-03-31&currency=USD',
      undefined,
      orgId,
    );
    assert.equal(missingFxRes.status, 200);
    assert.equal(missingFxRes.json.metrics.fx_conversion_complete, false);
    assert.equal(missingFxRes.json.metrics.consolidated, null);
    assert.deepEqual(missingFxRes.json.metrics.missing_fx_pairs, ['EUR->USD', 'JPY->USD']);

    // 4c. Seed crm_fx_rates (EUR->USD = 1.10 = 1_100_000 micros; JPY->USD = 0.0067 = 6_700 micros)
    await withOrgTx(appPool, orgId, async (client) => {
      await client.query(
        `INSERT INTO public.crm_fx_rates (org_id, from_currency, to_currency, rate_micros)
         VALUES ($1, 'EUR', 'USD', 1100000), ($1, 'JPY', 'USD', 6700)`,
        [orgId],
      );
    });

    const consRes = await api(
      'GET',
      '/v1/analytics/saas-metrics?start_date=2026-01-01&end_date=2026-03-31&currency=USD',
      undefined,
      orgId,
    );
    assert.equal(consRes.status, 200);
    assert.equal(consRes.json.metrics.fx_conversion_complete, true);
    assert.deepEqual(consRes.json.metrics.missing_fx_pairs, []);
    const cons = consRes.json.metrics.consolidated;
    assert.ok(cons);
    // Beginning: USD 1_000_000 + EUR 500_000*1.10 (550_000) + JPY 25_000*0.0067*100 (16_750) = 1_566_750
    // Expansion: JPY +10_000*0.0067*100 = +6_700
    // Ending: 1_573_450
    assert.equal(cons.beginning_arr_cents, 1_566_750);
    assert.equal(cons.expansion_arr_cents, 6_700);
    assert.equal(cons.ending_arr_cents, 1_573_450);
    assert.equal(
      cons.beginning_arr_cents +
        cons.new_arr_cents +
        cons.expansion_arr_cents +
        cons.reactivation_arr_cents -
        cons.contraction_arr_cents -
        cons.churn_arr_cents,
      cons.ending_arr_cents,
      'Consolidated FX waterfall must satisfy exact accounting identity with zero rounding drift',
    );
  });

  it('5. Agent revision writes are blocked without a pre-verified war_v1 warrant and execute idempotently keyed by warrant.actionId', async () => {
    const orgId = await provisionOrg('warrant');
    const comp = (await api('POST', '/v1/objects/company/records', { name: 'Warrant Corp', currency: 'USD' }, orgId)).json.record;
    const sub = (
      await api(
        'POST',
        '/v1/subscriptions',
        {
          company_id: comp.id,
          plan_name: 'Governed Plan',
          currency: 'USD',
          billing_interval: 'annual',
          current_arr_cents: 1_000_000,
          current_mrr_cents: 83_333,
          started_on: '2026-01-01',
          current_term_start: '2026-01-01',
          current_term_end: '2027-01-01',
        },
        orgId,
      )
    ).json.subscription;

    const revBody = {
      event_type: 'expansion',
      effective_from: '2026-02-01',
      currency: 'USD',
      new_arr_cents: 1_500_000,
      new_mrr_cents: 125_000,
    };

    // 5a. Agent without warrant -> 403 WARRANT_REQUIRED
    const blocked = await api('POST', `/v1/subscriptions/${sub.id}/revisions`, revBody, orgId, {
      token: AGENT_TOKEN,
      actorId: 'agent_revops',
    });
    assert.equal(blocked.status, 403, JSON.stringify(blocked.json));
    assert.equal(blocked.json.error.code, 'WARRANT_REQUIRED');

    // 5b. Agent with non-war_v1 token -> 403 INVALID_WARRANT
    const badFormat = await api('POST', `/v1/subscriptions/${sub.id}/revisions`, revBody, orgId, {
      token: AGENT_TOKEN,
      actorId: 'agent_revops',
      warrant: 'fake_token_123',
    });
    assert.equal(badFormat.status, 403);
    assert.equal(badFormat.json.error.code, 'INVALID_WARRANT');

    // 5c. Issue pre-verified war_v1 warrant matching exact binding
    const binding = buildWarrantBinding({
      action: 'crm.record_subscription_revision',
      target: `subscription:${sub.id}`,
      subject: `org:${orgId}`,
      input: {
        subscription_id: sub.id,
        event_type: revBody.event_type,
        effective_from: revBody.effective_from,
        currency: revBody.currency,
        new_arr_cents: revBody.new_arr_cents,
        new_mrr_cents: revBody.new_mrr_cents,
      },
    });
    const warrantToken = `war_v1.sub_rev_${randomBytes(6).toString('hex')}`;
    const actionId = `act_sub_${randomBytes(4).toString('hex')}`;
    issuedWarrants.set(warrantToken, { ...binding, actionId });

    const allowed = await api('POST', `/v1/subscriptions/${sub.id}/revisions`, revBody, orgId, {
      token: AGENT_TOKEN,
      actorId: 'agent_revops',
      warrant: warrantToken,
    });
    assert.equal(allowed.status, 201, JSON.stringify(allowed.json));
    assert.equal(allowed.json.revision.revision_num, 2);
    assert.equal(allowed.json.subscription.current_arr_cents, 1_500_000);
    assert.ok(
      completedActions.some((c) => c.actionId === actionId && c.outcome === 'succeeded' && c.providerRef === allowed.json.revision.id),
      'Action Ledger must record completion keyed by warrant.actionId',
    );

    // 5d. Replaying the exact same warrant.actionId returns the same revision idempotently (no duplicate rev #3!)
    const replay = await api('POST', `/v1/subscriptions/${sub.id}/revisions`, revBody, orgId, {
      token: AGENT_TOKEN,
      actorId: 'agent_revops',
      warrant: warrantToken,
    });
    assert.equal(replay.status, 201);
    assert.equal(replay.json.revision.id, allowed.json.revision.id);
    assert.equal(replay.json.revision.revision_num, 2);
  });

  it('6. Zero 200-company / 300-deal sample cap: 210 subscriptions aggregate completely with source_incomplete=false', async () => {
    const orgId = await provisionOrg('scale210');

    await withOrgTx(appPool, orgId, async (client) => {
      await client.query(
        `WITH inserted_companies AS (
           INSERT INTO public.crm_companies (org_id, name, currency, arr_cents, lifecycle_stage)
           SELECT $1, 'Scale Co ' || i, 'USD', 100000, 'customer'
           FROM generate_series(1, 210) AS i
           RETURNING id, name
         ),
         inserted_subs AS (
           INSERT INTO public.crm_subscriptions (
             org_id, company_id, plan_name, currency, billing_interval, status,
             current_arr_cents, current_mrr_cents, started_on, current_term_start, current_term_end
           )
           SELECT $1, id, name || ' Plan', 'USD', 'annual', 'active', 100000, 8333, '2026-01-01', '2026-01-01', '2027-01-01'
           FROM inserted_companies
           RETURNING id
         )
         INSERT INTO public.crm_subscription_revisions (
           org_id, subscription_id, revision_num, event_type, effective_from, effective_to,
           currency, previous_arr_cents, new_arr_cents, previous_mrr_cents, new_mrr_cents, created_by
         )
         SELECT $1, id, 1, 'new', '2026-01-01', NULL, 'USD', 0, 100000, 0, 8333, 'scale_seed'
         FROM inserted_subs`,
        [orgId],
      );
    });

    const metricsRes = await api(
      'GET',
      '/v1/analytics/saas-metrics?start_date=2026-01-01&end_date=2026-03-31',
      undefined,
      orgId,
    );
    assert.equal(metricsRes.status, 200);
    const usd = metricsRes.json.metrics.by_currency.find((b) => b.currency === 'USD');
    assert.equal(usd.active_subscriptions, 210);
    assert.equal(usd.ending_arr_cents, 21_000_000);

    const renewalsRes = await api('GET', '/v1/analytics/renewals', undefined, orgId);
    assert.equal(renewalsRes.status, 200);
    assert.equal(renewalsRes.json.renewals.data_source, 'canonical_subscriptions');
    assert.equal(renewalsRes.json.renewals.source_incomplete, false);
    assert.equal(renewalsRes.json.renewals.active_arr_cents, 21_000_000);
    assert.equal(renewalsRes.json.renewals.customer_count, 210);
  });
});
