import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  createSubscription,
  CrmPhase2Repository,
  CrmRepository,
  getCanonicalSaasMetrics,
  getSubscriptionWithRevisions,
  listSubscriptions,
  projectSubscriptionStateAsOf,
  reconcileDueSubscriptionsAndCompanyArr,
  recordSubscriptionRevision,
  syncCompanyArrFromSubscriptions,
  withOrgReadQuery,
  withOrgTx,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { CrmEnterpriseRepository } from '@archwayai/crm-db';
import { resetSubscriptionReconcileThrottle, runWorkerTickForOrg } from '@archwayai/crm-workers';
import { createCrmApp } from '../dist/app.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';
const APP_TOKEN = 'w14b_subscriptions_mailbox_recency_token_32b';

describe(
  'Wave 14B (P1-03, P1-04, P1-05): Effective-date subscriptions, 51-row pagination, and historical mailbox recency (live PG 18.7)',
  { skip: !ADMIN_URL && !REQUIRE_PG },
  () => {
    let serverPool;
    let adminPool;
    let appPool;
    let dbName;
    let appRole;
    let appPass;
    let repo;
    let phase2;
    let app;

    const pack = JSON.parse(readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'));

    const actorFor = (orgId) => ({
      orgId,
      actorId: 'usr_founder',
      actorKind: 'person',
      sourceKind: 'api',
      role: 'admin',
    });

    const api = async (method, urlPath, body, orgId) => {
      const res = await app.fetch(
        new Request(`http://local${urlPath}`, {
          method,
          headers: {
            authorization: `Bearer ${APP_TOKEN}`,
            'content-type': 'application/json',
            'x-archway-org-id': orgId,
            'x-archway-actor-id': 'usr_founder',
            'x-archway-role': 'admin',
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
      );
      const json = await res.json().catch(() => ({}));
      return { status: res.status, json };
    };

    const provisionOrg = async (prefix) => {
      const orgId = `org_w14b_${prefix}_${randomBytes(3).toString('hex')}`;
      const res = await api('PUT', '/v1/config', { pack, dryRun: false }, orgId);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      return orgId;
    };

    before(async () => {
      if (!ADMIN_URL) throw new Error('CRM_TEST_DATABASE_URL is required when CRM_REQUIRE_PG=1');
      dbName = `crm_w14b_${randomBytes(4).toString('hex')}`;
      appRole = `crm_w14b_app_${randomBytes(4).toString('hex')}`;
      appPass = `w14b_${randomBytes(16).toString('hex')}`;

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
      phase2 = new CrmPhase2Repository(appPool, repo);

      const created = createCrmApp({
        repo,
        mail: new SandboxMailTransport(),
        mailFrom: 'sales@archway.test',
        replyToDomain: 'reply.archway.test',
        replySigningSecret: 'w14b_test_reply_signing_secret_32_bytes_min',
        portalSigningSecret: 'w14b_test_portal_signing_secret_32_bytes_min',
        auth: {
          standaloneToken: APP_TOKEN,
          defaultOrgId: 'org_w14b_default',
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

    it('P1-03: Future-dated churn/expansion/start revisions preserve current ARR on day-before, transition cleanly on effective-date & day-after, and exclude pending/paused from active paying ARR', async () => {
      const orgId = await provisionOrg('p103');
      const ctx = actorFor(orgId);

      // 1. Active subscription ($120,000 cents = $1,200/yr) scheduled to churn on 2027-03-01 (today = 2027-01-01)
      const compChurn = (
        await api('POST', '/v1/objects/company/records', { name: 'Notice Given Co', currency: 'USD', arr_cents: 0 }, orgId)
      ).json.record;
      const createdChurnSub = await createSubscription(
        appPool,
        ctx,
        {
          company_id: compChurn.id,
          plan_name: 'Core Annual',
          currency: 'USD',
          billing_interval: 'annual',
          status: 'active',
          current_arr_cents: 120_000,
          current_mrr_cents: 10_000,
          seat_count: 15,
          started_on: '2026-06-01',
          current_term_start: '2026-06-01',
          current_term_end: '2027-03-01',
          auto_renew: false,
          custom_fields: {},
          line_items_snapshot: [],
        },
        { asOfDate: '2027-01-01' },
      );
      assert.equal(createdChurnSub.subscription.status, 'active');
      assert.equal(createdChurnSub.subscription.current_arr_cents, 120_000);

      // Record future-dated churn (effective_from = 2027-03-01) while asOfDate = 2027-01-01
      const revOut = await recordSubscriptionRevision(
        appPool,
        ctx,
        createdChurnSub.subscription.id,
        {
          event_type: 'churn',
          effective_from: '2027-03-01',
          currency: 'USD',
          new_arr_cents: 0,
          new_mrr_cents: 0,
          one_time_cents: 0,
          churn_reason_code: 'customer_notice',
          line_items_snapshot: [],
        },
        { asOfDate: '2027-01-01' },
      );
      // MUST NOT prematurely zero current state or company ARR!
      assert.equal(revOut.subscription.status, 'active');
      assert.equal(revOut.subscription.current_arr_cents, 120_000);
      assert.equal(revOut.subscription.current_mrr_cents, 10_000);
      assert.equal(revOut.subscription.churned_on, null);
      assert.equal(revOut.subscription.scheduled_revision?.event_type, 'churn');
      assert.equal(revOut.subscription.scheduled_revision?.effective_from, '2027-03-01');

      const compArrOnJan1 = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT arr_cents::text AS arr_cents FROM public.crm_companies WHERE id = $1::uuid`,
        [compChurn.id],
      );
      assert.equal(Number(compArrOnJan1.rows[0].arr_cents), 120_000, 'company.arr_cents must remain 120_000 before churn effective_from');

      // Day before (2027-02-28): STILL active with scheduled churn
      const dayBefore = await getSubscriptionWithRevisions(
        appPool,
        ctx,
        createdChurnSub.subscription.id,
        { asOfDate: '2027-02-28' },
      );
      assert.equal(dayBefore.subscription.status, 'active');
      assert.equal(dayBefore.subscription.current_arr_cents, 120_000);
      assert.equal(dayBefore.subscription.scheduled_revision?.effective_from, '2027-03-01');
      assert.equal(
        projectSubscriptionStateAsOf(dayBefore.revisions, '2027-02-28').status,
        'active',
      );
      const syncBefore = await syncCompanyArrFromSubscriptions(appPool, ctx, compChurn.id, {
        asOfDate: '2027-02-28',
        subscriptionCurrency: 'USD',
      });
      assert.equal(syncBefore.arr_cents, 120_000);

      // Effective date (2027-03-01): transitions cleanly to churned with 0 ARR
      const onEffectiveDate = await getSubscriptionWithRevisions(
        appPool,
        ctx,
        createdChurnSub.subscription.id,
        { asOfDate: '2027-03-01' },
      );
      assert.equal(onEffectiveDate.subscription.status, 'churned');
      assert.equal(onEffectiveDate.subscription.current_arr_cents, 0);
      assert.equal(onEffectiveDate.subscription.current_mrr_cents, 0);
      assert.equal(onEffectiveDate.subscription.churned_on, '2027-03-01');
      assert.equal(onEffectiveDate.subscription.scheduled_revision, null);

      const listActiveOnMar1 = await listSubscriptions(appPool, ctx, {
        companyId: compChurn.id,
        status: 'active',
        asOfDate: '2027-03-01',
      });
      assert.equal(listActiveOnMar1.total_count, 0);
      const listChurnedOnMar1 = await listSubscriptions(appPool, ctx, {
        companyId: compChurn.id,
        status: 'churned',
        asOfDate: '2027-03-01',
      });
      assert.equal(listChurnedOnMar1.total_count, 1);

      // Day after (2027-03-02): stays churned and company ARR syncs cleanly to 0
      const dayAfter = await getSubscriptionWithRevisions(
        appPool,
        ctx,
        createdChurnSub.subscription.id,
        { asOfDate: '2027-03-02' },
      );
      assert.equal(dayAfter.subscription.status, 'churned');
      assert.equal(dayAfter.subscription.current_arr_cents, 0);
      const syncAfter = await syncCompanyArrFromSubscriptions(appPool, ctx, compChurn.id, {
        asOfDate: '2027-03-02',
        subscriptionCurrency: 'USD',
      });
      assert.equal(syncAfter.arr_cents, 0);

      // 2. Future-dated expansion (120_000 -> 180_000 on 2027-03-01) + future-start subscription (starts 2027-03-01)
      const compExp = (
        await api('POST', '/v1/objects/company/records', { name: 'Expanding Co', currency: 'USD', arr_cents: 0 }, orgId)
      ).json.record;
      const expSub = await createSubscription(
        appPool,
        ctx,
        {
          company_id: compExp.id,
          plan_name: 'Growth Annual',
          currency: 'USD',
          billing_interval: 'annual',
          status: 'active',
          current_arr_cents: 120_000,
          current_mrr_cents: 10_000,
          started_on: '2026-06-01',
          current_term_start: '2026-06-01',
          current_term_end: '2027-06-01',
          auto_renew: true,
          custom_fields: {},
          line_items_snapshot: [],
        },
        { asOfDate: '2027-01-01' },
      );
      const expScheduled = await recordSubscriptionRevision(
        appPool,
        ctx,
        expSub.subscription.id,
        {
          event_type: 'expansion',
          effective_from: '2027-03-01',
          currency: 'USD',
          new_arr_cents: 180_000,
          new_mrr_cents: 15_000,
          one_time_cents: 0,
          line_items_snapshot: [],
        },
        { asOfDate: '2027-01-01' },
      );
      assert.equal(expScheduled.subscription.current_arr_cents, 120_000);
      assert.equal(expScheduled.subscription.scheduled_revision?.event_type, 'expansion');
      assert.equal(expScheduled.subscription.scheduled_revision?.new_arr_cents, 180_000);

      const expOnMar1 = await getSubscriptionWithRevisions(appPool, ctx, expSub.subscription.id, {
        asOfDate: '2027-03-01',
      });
      assert.equal(expOnMar1.subscription.current_arr_cents, 180_000);
      assert.equal(expOnMar1.subscription.scheduled_revision, null);

      const compFutureStart = (
        await api('POST', '/v1/objects/company/records', { name: 'Future Launch Co', currency: 'USD', arr_cents: 0 }, orgId)
      ).json.record;
      const futureStartSub = await createSubscription(
        appPool,
        ctx,
        {
          company_id: compFutureStart.id,
          plan_name: 'Scheduled Launch',
          currency: 'USD',
          billing_interval: 'annual',
          status: 'active',
          current_arr_cents: 60_000,
          current_mrr_cents: 5_000,
          started_on: '2027-03-01',
          current_term_start: '2027-03-01',
          current_term_end: '2028-03-01',
          auto_renew: true,
          custom_fields: {},
          line_items_snapshot: [],
        },
        { asOfDate: '2027-01-01' },
      );
      assert.equal(futureStartSub.subscription.status, 'pending');
      assert.equal(futureStartSub.subscription.current_arr_cents, 0);
      assert.equal(futureStartSub.subscription.scheduled_revision?.event_type, 'new');
      assert.equal(futureStartSub.subscription.scheduled_revision?.effective_from, '2027-03-01');

      const futureStartOnMar1 = await getSubscriptionWithRevisions(appPool, ctx, futureStartSub.subscription.id, {
        asOfDate: '2027-03-01',
      });
      assert.equal(futureStartOnMar1.subscription.status, 'active');
      assert.equal(futureStartOnMar1.subscription.current_arr_cents, 60_000);

      // 3. Paused and manually pending subscriptions with positive ARR MUST be excluded from active paying metrics
      const compPaused = (
        await api('POST', '/v1/objects/company/records', { name: 'Paused Account', currency: 'USD', arr_cents: 0 }, orgId)
      ).json.record;
      await createSubscription(
        appPool,
        ctx,
        {
          company_id: compPaused.id,
          plan_name: 'Paused Enterprise',
          currency: 'USD',
          billing_interval: 'annual',
          status: 'paused',
          current_arr_cents: 200_000,
          current_mrr_cents: 16_667,
          started_on: '2026-06-01',
          current_term_start: '2026-06-01',
          current_term_end: '2027-06-01',
          auto_renew: true,
          custom_fields: {},
          line_items_snapshot: [],
        },
        { asOfDate: '2027-01-01' },
      );
      const compPending = (
        await api('POST', '/v1/objects/company/records', { name: 'Pending Account', currency: 'USD', arr_cents: 0 }, orgId)
      ).json.record;
      await createSubscription(
        appPool,
        ctx,
        {
          company_id: compPending.id,
          plan_name: 'Pending Hold',
          currency: 'USD',
          billing_interval: 'annual',
          status: 'pending',
          current_arr_cents: 150_000,
          current_mrr_cents: 12_500,
          started_on: '2026-06-01',
          current_term_start: '2026-06-01',
          current_term_end: '2027-06-01',
          auto_renew: true,
          custom_fields: {},
          line_items_snapshot: [],
        },
        { asOfDate: '2027-01-01' },
      );

      // Metrics on day-before (2027-02-28): ONLY Notice Given Co ($1,200) + Expanding Co ($1,200) = $2,400 (2 active customers)
      const metricsBefore = await getCanonicalSaasMetrics(appPool, ctx, {
        startDate: '2027-01-01',
        endDate: '2027-02-28',
        cohortGrain: 'quarter',
        renewalsAnchorDate: '2027-02-28',
      });
      const usdBefore = metricsBefore.by_currency.find((b) => b.currency === 'USD');
      assert.ok(usdBefore);
      assert.equal(usdBefore.active_subscriptions, 2);
      assert.equal(usdBefore.active_customers, 2);
      assert.equal(usdBefore.active_arr_cents, 240_000);
      assert.equal(usdBefore.churn_arr_cents, 0);
      assert.equal(usdBefore.expansion_arr_cents, 0);
      const noticeRenewal = metricsBefore.upcoming_renewals.items.find(
        (i) => i.subscription_id === createdChurnSub.subscription.id,
      );
      assert.ok(noticeRenewal, 'Active subscription with future churn still appears in 2027-02-28 renewal radar');
      assert.ok(noticeRenewal.risk_reasons.some((r) => r.includes('Scheduled churn on 2027-03-01')));

      // Metrics on effective date (2027-03-01): Notice Given churns (-$1,200), Expanding grows (+$600 -> $1,800), Future Launch starts (+$600)
      // Total active paying = $1,800 + $600 = $2,400 across 2 active paying customers; paused & manually pending STILL excluded!
      const metricsOn = await getCanonicalSaasMetrics(appPool, ctx, {
        startDate: '2027-01-01',
        endDate: '2027-03-01',
        cohortGrain: 'quarter',
        renewalsAnchorDate: '2027-03-01',
      });
      const usdOn = metricsOn.by_currency.find((b) => b.currency === 'USD');
      assert.ok(usdOn);
      assert.equal(usdOn.active_subscriptions, 2);
      assert.equal(usdOn.active_customers, 2);
      assert.equal(usdOn.beginning_arr_cents, 240_000);
      assert.equal(usdOn.new_arr_cents, 60_000);
      assert.equal(usdOn.expansion_arr_cents, 60_000);
      assert.equal(usdOn.churn_arr_cents, 120_000);
      assert.equal(usdOn.ending_arr_cents, 240_000);
      assert.equal(
        metricsOn.upcoming_renewals.items.some((i) => i.subscription_id === createdChurnSub.subscription.id),
        false,
        'Churned subscription must exit renewal radar on effective date 2027-03-01',
      );
    });

    it('P1-03B: reconcileDueSubscriptionsAndCompanyArr and worker rollover converge crm_subscriptions + crm_companies.arr_cents automatically and materialize scheduled future renewal term dates', async () => {
      const orgId = await provisionOrg('p103b');
      const ctx = actorFor(orgId);

      // 1. Future churn effective 2027-03-01: keeps company ARR = 120_000 on 2027-02-28, converges both tables to 0 on 2027-03-01 with zero manual writes
      const compChurn = (
        await api('POST', '/v1/objects/company/records', { name: 'Rollover Churn Co', currency: 'USD', arr_cents: 0 }, orgId)
      ).json.record;
      const churnSub = await createSubscription(
        appPool,
        ctx,
        {
          company_id: compChurn.id,
          plan_name: 'Enterprise Annual',
          currency: 'USD',
          billing_interval: 'annual',
          status: 'active',
          current_arr_cents: 120_000,
          current_mrr_cents: 10_000,
          seat_count: 20,
          started_on: '2026-03-01',
          current_term_start: '2026-03-01',
          current_term_end: '2027-03-01',
          auto_renew: false,
          custom_fields: {},
          line_items_snapshot: [],
        },
        { asOfDate: '2027-01-15' },
      );

      await recordSubscriptionRevision(
        appPool,
        ctx,
        churnSub.subscription.id,
        {
          event_type: 'churn',
          effective_from: '2027-03-01',
          currency: 'USD',
          new_arr_cents: 0,
          new_mrr_cents: 0,
          one_time_cents: 0,
          churn_reason_code: 'customer_notice',
          line_items_snapshot: [],
        },
        { asOfDate: '2027-01-15' },
      );

      // 2. Future renewal recorded on 2027-02-15 effective 2027-03-01 with new_term_start='2027-03-01', new_term_end='2028-03-01'
      const compRenew = (
        await api('POST', '/v1/objects/company/records', { name: 'Early Renewal Co', currency: 'USD', arr_cents: 0 }, orgId)
      ).json.record;
      const renewSub = await createSubscription(
        appPool,
        ctx,
        {
          company_id: compRenew.id,
          plan_name: 'Platform Annual',
          currency: 'USD',
          billing_interval: 'annual',
          status: 'active',
          current_arr_cents: 120_000,
          current_mrr_cents: 10_000,
          seat_count: 15,
          started_on: '2026-03-01',
          current_term_start: '2026-03-01',
          current_term_end: '2027-03-01',
          auto_renew: true,
          custom_fields: { tier: 'gold' },
          line_items_snapshot: [],
        },
        { asOfDate: '2027-02-15' },
      );

      const scheduledRenewal = await recordSubscriptionRevision(
        appPool,
        ctx,
        renewSub.subscription.id,
        {
          event_type: 'renewal',
          effective_from: '2027-03-01',
          currency: 'USD',
          new_arr_cents: 120_000,
          new_mrr_cents: 10_000,
          one_time_cents: 0,
          new_term_start: '2027-03-01',
          new_term_end: '2028-03-01',
          line_items_snapshot: [],
        },
        { asOfDate: '2027-02-15' },
      );
      assert.equal(scheduledRenewal.subscription.current_term_start, '2026-03-01');
      assert.equal(scheduledRenewal.subscription.current_term_end, '2027-03-01');

      // On 2027-02-28 (day before rollover): reconcile is a no-op, company ARR stays 120_000, renewal term_end stays 2027-03-01
      const recBefore = await reconcileDueSubscriptionsAndCompanyArr(appPool, orgId, '2027-02-28');
      assert.equal(recBefore.subscriptions_reconciled, 0);
      assert.equal(recBefore.companies_synced, 0);

      const churnCompBefore = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT arr_cents::text AS arr_cents FROM public.crm_companies WHERE id = $1::uuid`,
        [compChurn.id],
      );
      assert.equal(Number(churnCompBefore.rows[0].arr_cents), 120_000);

      const renewBefore = await getSubscriptionWithRevisions(appPool, ctx, renewSub.subscription.id, {
        asOfDate: '2027-02-28',
      });
      assert.equal(renewBefore.subscription.current_term_end, '2027-03-01');

      // On 2027-03-01 BEFORE reconcile: live projection + listSubscriptions + Renewal Radar ALREADY see renewed term 2028-03-01!
      const renewLiveProj = await getSubscriptionWithRevisions(appPool, ctx, renewSub.subscription.id, {
        asOfDate: '2027-03-01',
      });
      assert.equal(renewLiveProj.subscription.current_term_start, '2027-03-01');
      assert.equal(renewLiveProj.subscription.current_term_end, '2028-03-01');
      assert.equal(renewLiveProj.subscription.scheduled_revision, null);

      const renewListProj = await listSubscriptions(appPool, ctx, {
        companyId: compRenew.id,
        asOfDate: '2027-03-01',
      });
      assert.equal(renewListProj.subscriptions.length, 1);
      assert.equal(renewListProj.subscriptions[0].current_term_start, '2027-03-01');
      assert.equal(renewListProj.subscriptions[0].current_term_end, '2028-03-01');

      const metricsLiveOnMar1 = await getCanonicalSaasMetrics(appPool, ctx, {
        startDate: '2027-01-01',
        endDate: '2027-03-01',
        cohortGrain: 'quarter',
        renewalsAnchorDate: '2027-03-01',
      });
      assert.equal(
        metricsLiveOnMar1.upcoming_renewals.items.some((i) => i.subscription_id === renewSub.subscription.id),
        false,
        'Renewed subscription must NOT be flagged overdue in Renewal Radar on 2027-03-01 (pre-reconcile)',
      );

      // Run bulk reconcileDueSubscriptionsAndCompanyArr on 2027-03-01 with ZERO manual writes!
      const recOnMar1 = await reconcileDueSubscriptionsAndCompanyArr(appPool, orgId, '2027-03-01');
      assert.equal(recOnMar1.subscriptions_reconciled, 2);
      assert.equal(recOnMar1.companies_synced, 1);
      assert.ok(recOnMar1.reconciled_subscription_ids.includes(churnSub.subscription.id));
      assert.ok(recOnMar1.reconciled_subscription_ids.includes(renewSub.subscription.id));
      assert.deepEqual(recOnMar1.synced_company_ids, [compChurn.id]);

      // Verify materialized crm_subscriptions + crm_companies rows directly in PostgreSQL 18.7
      const materializedSubs = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT id, status, current_arr_cents::text, current_mrr_cents::text,
                current_term_start::text, current_term_end::text, churned_on::text,
                churn_reason_code, custom_fields
         FROM public.crm_subscriptions
         WHERE id = ANY($1::uuid[])`,
        [[churnSub.subscription.id, renewSub.subscription.id]],
      );
      const subById = new Map(materializedSubs.rows.map((r) => [String(r.id), r]));

      const matChurn = subById.get(churnSub.subscription.id);
      assert.equal(matChurn.status, 'churned');
      assert.equal(Number(matChurn.current_arr_cents), 0);
      assert.equal(Number(matChurn.current_mrr_cents), 0);
      assert.equal(String(matChurn.churned_on).slice(0, 10), '2027-03-01');
      assert.equal(matChurn.churn_reason_code, 'customer_notice');

      const churnCompAfter = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT arr_cents::text AS arr_cents FROM public.crm_companies WHERE id = $1::uuid`,
        [compChurn.id],
      );
      assert.equal(Number(churnCompAfter.rows[0].arr_cents), 0, 'crm_companies.arr_cents must automatically converge to 0 on 2027-03-01');

      const matRenew = subById.get(renewSub.subscription.id);
      assert.equal(matRenew.status, 'active');
      assert.equal(Number(matRenew.current_arr_cents), 120_000);
      assert.equal(String(matRenew.current_term_start).slice(0, 10), '2027-03-01');
      assert.equal(String(matRenew.current_term_end).slice(0, 10), '2028-03-01');
      assert.equal(matRenew.custom_fields.tier, 'gold', 'User custom fields must be preserved');
      assert.equal(
        matRenew.custom_fields._scheduled_term_updates,
        undefined,
        'Applied _scheduled_term_updates entries must be pruned after materialization',
      );

      // Post-reconcile Renewal Radar on 2027-03-05 must NEVER flag the renewed contract as overdue
      const metricsAfterMar5 = await getCanonicalSaasMetrics(appPool, ctx, {
        startDate: '2027-01-01',
        endDate: '2027-03-05',
        cohortGrain: 'quarter',
        renewalsAnchorDate: '2027-03-05',
      });
      assert.equal(
        metricsAfterMar5.upcoming_renewals.items.some((i) => i.subscription_id === renewSub.subscription.id),
        false,
        'Materialized renewed subscription must NOT appear overdue on 2027-03-05',
      );

      // Idempotency: re-running reconciliation on 2027-03-01 performs 0 updates
      const recRepeat = await reconcileDueSubscriptionsAndCompanyArr(appPool, orgId, '2027-03-01');
      assert.equal(recRepeat.subscriptions_reconciled, 0);
      assert.equal(recRepeat.companies_synced, 0);

      // 3. Verify runWorkerTickForOrg invokes effective-date reconciliation automatically on rollover
      const compWorker = (
        await api('POST', '/v1/objects/company/records', { name: 'Worker Expansion Co', currency: 'USD', arr_cents: 0 }, orgId)
      ).json.record;
      const workerSub = await createSubscription(
        appPool,
        ctx,
        {
          company_id: compWorker.id,
          plan_name: 'Worker Growth',
          currency: 'USD',
          billing_interval: 'annual',
          status: 'active',
          current_arr_cents: 100_000,
          current_mrr_cents: 8_333,
          started_on: '2026-06-01',
          current_term_start: '2026-06-01',
          current_term_end: '2027-06-01',
          auto_renew: true,
          custom_fields: {},
          line_items_snapshot: [],
        },
        { asOfDate: '2027-03-01' },
      );
      await recordSubscriptionRevision(
        appPool,
        ctx,
        workerSub.subscription.id,
        {
          event_type: 'expansion',
          effective_from: '2027-04-01',
          currency: 'USD',
          new_arr_cents: 160_000,
          new_mrr_cents: 13_333,
          one_time_cents: 0,
          line_items_snapshot: [],
        },
        { asOfDate: '2027-03-01' },
      );

      resetSubscriptionReconcileThrottle();
      const enterprise = new CrmEnterpriseRepository(appPool);
      const tickSummary = await runWorkerTickForOrg(
        { pool: appPool, repo, phase2 },
        enterprise,
        orgId,
        'w14b_worker_test_webhook_secret_32_bytes_min',
        {
          subscriptionReconcileAsOfDate: '2027-04-01',
          subscriptionReconcileIntervalMs: 0,
        },
      );
      assert.equal(tickSummary.subscriptionsReconciled, 1);
      assert.equal(tickSummary.subscriptionCompaniesSynced, 1);
      const workerCompAfter = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT arr_cents::text AS arr_cents FROM public.crm_companies WHERE id = $1::uuid`,
        [compWorker.id],
      );
      assert.equal(Number(workerCompAfter.rows[0].arr_cents), 160_000);
    });

    it('P1-04: 51 canonical subscriptions paginate cleanly across pages with exact total_count=51 and no duplicate custom subscription object', async () => {
      const orgId = await provisionOrg('p104');

      // Confirm b2b-core has workspace_deployment and ZERO duplicate custom subscription object
      const objDefs = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT slug FROM public.crm_object_definitions WHERE slug IN ('subscription', 'workspace_deployment') ORDER BY slug`,
      );
      assert.deepEqual(
        objDefs.rows.map((r) => r.slug),
        ['workspace_deployment'],
      );

      // Seed 51 canonical subscriptions in one bulk SQL transaction
      await withOrgTx(appPool, orgId, async (client) => {
        await client.query(
          `WITH comps AS (
             INSERT INTO public.crm_companies (org_id, name, currency, arr_cents, lifecycle_stage)
             SELECT $1, 'Paginate Co ' || lpad(i::text, 2, '0'), 'USD', 120000, 'customer'
             FROM generate_series(1, 51) AS i
             RETURNING id, name
           ),
           subs AS (
             INSERT INTO public.crm_subscriptions (
               org_id, company_id, plan_name, currency, billing_interval, status,
               current_arr_cents, current_mrr_cents, started_on, current_term_start, current_term_end
             )
             SELECT $1, id, name || ' Plan', 'USD', 'annual', 'active',
                    120000, 10000, '2026-01-01', '2026-01-01', '2027-06-01'
             FROM comps
             RETURNING id
           )
           INSERT INTO public.crm_subscription_revisions (
             org_id, subscription_id, revision_num, event_type, effective_from, effective_to,
             currency, previous_arr_cents, new_arr_cents, previous_mrr_cents, new_mrr_cents, created_by
           )
           SELECT $1, id, 1, 'new', '2026-01-01', NULL, 'USD', 0, 120000, 0, 10000, 'seed'
           FROM subs`,
          [orgId],
        );
      });

      const page1 = await api('GET', '/v1/subscriptions?limit=50', undefined, orgId);
      assert.equal(page1.status, 200, JSON.stringify(page1.json));
      assert.equal(page1.json.total_count, 51);
      assert.equal(page1.json.has_more, true);
      assert.equal(page1.json.subscriptions.length, 50);
      assert.ok(typeof page1.json.next_cursor === 'string' && page1.json.next_cursor.length > 0);

      const page2 = await api(
        'GET',
        `/v1/subscriptions?limit=50&cursor=${encodeURIComponent(page1.json.next_cursor)}`,
        undefined,
        orgId,
      );
      assert.equal(page2.status, 200, JSON.stringify(page2.json));
      assert.equal(page2.json.total_count, 51);
      assert.equal(page2.json.has_more, false);
      assert.equal(page2.json.next_cursor, null);
      assert.equal(page2.json.subscriptions.length, 1);

      const allIds = [...page1.json.subscriptions, ...page2.json.subscriptions].map((s) => s.id);
      assert.equal(new Set(allIds).size, 51, 'Expected all 51 distinct subscriptions across 2 pages');
    });

    it('P1-05: Historical mailbox backfill sets actual occurred_at on untouched contacts, preserves newer recency, ignores failed deliveries, and converges under replay/out-of-order arrival', async () => {
      const orgId = await provisionOrg('p105');
      const ctx = actorFor(orgId);

      const mailbox = await phase2.createMailbox(ctx, {
        provider: 'gmail',
        email_address: 'founder@archway.test',
        connect_binding_ref: 'connect:google/founder',
        privacy_tier: 'subject_and_metadata',
        daily_send_cap: 100,
      });

      const personUntouched = await repo.createRecord(ctx, 'person', {
        first_name: 'Alice',
        last_name: 'Historic',
        primary_email_norm: 'alice@historic.test',
      });
      const personRecent = await repo.createRecord(ctx, 'person', {
        first_name: 'Bob',
        last_name: 'Recent',
        primary_email_norm: 'bob@recent.test',
      });
      const personOutOfOrder = await repo.createRecord(ctx, 'person', {
        first_name: 'Cara',
        last_name: 'Chrono',
        primary_email_norm: 'cara@chrono.test',
      });

      const twoYearsAgoIso = '2025-01-02T10:00:00.000Z';
      const yesterdayIso = '2027-01-01T15:30:00.000Z';

      // Set Bob's last_contacted_at to yesterday
      await withOrgTx(appPool, orgId, async (client) => {
        await client.query(
          `UPDATE public.crm_people SET last_contacted_at = $2::timestamptz WHERE id = $1::uuid`,
          [personRecent.id, yesterdayIso],
        );
      });

      // Import 2-year-old historical emails for both Alice (untouched) and Bob (contacted yesterday)
      await phase2.ingestMailboxMessages(ctx, String(mailbox.id), [
        {
          externalMessageId: 'hist_alice_2025',
          direction: 'inbound',
          fromEmail: 'alice@historic.test',
          toEmails: ['founder@archway.test'],
          summary: 'Intro from 2 years ago',
          bodyText: null,
          visibilityLevel: 'subject_and_metadata',
          occurredAt: twoYearsAgoIso,
        },
        {
          externalMessageId: 'hist_bob_2025',
          direction: 'outbound',
          fromEmail: 'founder@archway.test',
          toEmails: ['bob@recent.test'],
          summary: 'Old follow-up from 2 years ago',
          bodyText: null,
          visibilityLevel: 'subject_and_metadata',
          occurredAt: twoYearsAgoIso,
        },
        {
          externalMessageId: 'failed_alice_2027',
          direction: 'outbound',
          deliveryStatus: 'failed',
          fromEmail: 'founder@archway.test',
          toEmails: ['alice@historic.test'],
          summary: 'Failed send attempt',
          bodyText: null,
          visibilityLevel: 'subject_and_metadata',
          occurredAt: '2027-01-02T01:00:00.000Z',
        },
      ]);

      const checkPeople = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT id, last_contacted_at FROM public.crm_people WHERE id = ANY($1::uuid[])`,
        [[personUntouched.id, personRecent.id]],
      );
      const byId = new Map(checkPeople.rows.map((r) => [String(r.id), r.last_contacted_at]));
      assert.equal(
        new Date(byId.get(String(personUntouched.id))).toISOString(),
        twoYearsAgoIso,
        '2-year-old email on untouched contact must set last_contacted_at to 2 years ago (never now() and never failed send timestamp)',
      );
      assert.equal(
        new Date(byId.get(String(personRecent.id))).toISOString(),
        yesterdayIso,
        '2-year-old historical backfill must preserve yesterday last_contacted_at',
      );

      // Out-of-order arrival + backfill replay on Cara converges to exact latest qualifying timestamp
      const tsMay = '2025-05-10T09:00:00.000Z';
      const tsNov = '2026-11-20T18:45:00.000Z';
      const tsAug = '2025-08-01T14:00:00.000Z';

      await phase2.ingestMailboxMessages(ctx, String(mailbox.id), [
        {
          externalMessageId: 'cara_1_may',
          direction: 'inbound',
          fromEmail: 'cara@chrono.test',
          toEmails: ['founder@archway.test'],
          summary: 'May check-in',
          bodyText: null,
          visibilityLevel: 'subject_and_metadata',
          occurredAt: tsMay,
        },
      ]);
      await phase2.ingestMailboxMessages(ctx, String(mailbox.id), [
        {
          externalMessageId: 'cara_2_nov',
          direction: 'outbound',
          fromEmail: 'founder@archway.test',
          toEmails: ['cara@chrono.test'],
          summary: 'Nov proposal',
          bodyText: null,
          visibilityLevel: 'subject_and_metadata',
          occurredAt: tsNov,
        },
      ]);
      // Older Aug message + duplicate May replay arrive later
      await phase2.ingestMailboxMessages(ctx, String(mailbox.id), [
        {
          externalMessageId: 'cara_3_aug',
          direction: 'inbound',
          fromEmail: 'cara@chrono.test',
          toEmails: ['founder@archway.test'],
          summary: 'Aug thread',
          bodyText: null,
          visibilityLevel: 'subject_and_metadata',
          occurredAt: tsAug,
        },
        {
          externalMessageId: 'cara_1_may',
          direction: 'inbound',
          fromEmail: 'cara@chrono.test',
          toEmails: ['founder@archway.test'],
          summary: 'May check-in',
          bodyText: null,
          visibilityLevel: 'subject_and_metadata',
          occurredAt: tsMay,
        },
      ]);

      const caraAfter = await withOrgReadQuery(
        appPool,
        orgId,
        `SELECT last_contacted_at FROM public.crm_people WHERE id = $1::uuid`,
        [personOutOfOrder.id],
      );
      assert.equal(
        new Date(caraAfter.rows[0].last_contacted_at).toISOString(),
        tsNov,
        'Out-of-order messages and backfill replay must converge to the exact latest qualifying timestamp',
      );
    });
  },
);
