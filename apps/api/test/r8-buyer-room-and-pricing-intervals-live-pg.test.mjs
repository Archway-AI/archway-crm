import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import {
  calculateQuotePricing,
  QuotePricingError,
} from '@archwayai/crm-contracts';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  withOrgReadQuery,
  withOrgWriteQuery,
} from '@archwayai/crm-db';
import { buildQuoteProposalEmail, SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/index.js';
import { computeEstimatorTotals, SAAS_PRICING_PACKAGES } from '../dist/pricing-estimator.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const REQUIRE_PG = process.env.CRM_REQUIRE_PG === '1';

const UNIT_ACTOR = {
  orgId: 'org_r8_unit',
  actorId: 'usr_admin',
  actorKind: 'person',
  sourceKind: 'api',
  role: 'admin',
};

describe('Round 8 P0-1 & P0-2 non-live behavioral regressions', () => {
  it('P0-2 Finding A: custom annual $1,200 package with monthly billing emits $100/mo line item matching calculateQuotePricing (zero 12x mismatch)', () => {
    const customPackages = [
      {
        id: 'annual_license',
        name: 'Annual Core License',
        description: 'Core platform subscription',
        unit_label: 'license',
        unit_price_cents: 120_000, // $1,200.00/yr
        billing_interval: 'annual',
        min_qty: 1,
        max_qty: 100,
        default_qty: 1,
        included_by_default: true,
      },
    ];

    const monthlyEst = computeEstimatorTotals(
      customPackages,
      [{ package_id: 'annual_license', quantity: 1 }],
      'monthly',
      15,
    );
    assert.equal(monthlyEst.quote_total_cents, 10_000);
    assert.equal(monthlyEst.monthly_recurring_cents, 10_000);
    assert.equal(monthlyEst.annual_recurring_cents, 0);
    assert.equal(monthlyEst.initial_due_cents, 10_000);
    assert.equal(monthlyEst.contract_term_months, 1);
    assert.equal(monthlyEst.total_contract_value_cents, 10_000);
    assert.equal(monthlyEst.line_items.length, 1);
    assert.equal(monthlyEst.line_items[0].billing_frequency, 'monthly');
    assert.equal(monthlyEst.line_items[0].billing_interval, 'monthly');
    assert.equal(monthlyEst.line_items[0].unit_price_cents, 10_000);
    assert.equal(monthlyEst.line_items[0].line_total_cents, 10_000);

    // Passing the exact emitted line items to calculateQuotePricing yields an identical total
    const quoteCalc = calculateQuotePricing({
      targetCurrency: monthlyEst.currency,
      items: monthlyEst.line_items,
    });
    assert.equal(quoteCalc.total_cents, monthlyEst.quote_total_cents);
    assert.equal(quoteCalc.monthly_recurring_cents, monthlyEst.monthly_recurring_cents);
    assert.equal(quoteCalc.initial_due_cents, monthlyEst.initial_due_cents);

    // Annual selection keeps exact $1,200/yr annual line item
    const annualEst = computeEstimatorTotals(
      customPackages,
      [{ package_id: 'annual_license', quantity: 1 }],
      'annual',
      15,
    );
    assert.equal(annualEst.quote_total_cents, 120_000);
    assert.equal(annualEst.annual_recurring_cents, 120_000);
    assert.equal(annualEst.line_items[0].billing_frequency, 'annual');
    assert.equal(annualEst.line_items[0].unit_price_cents, 120_000);
    assert.equal(
      calculateQuotePricing({ targetCurrency: annualEst.currency, items: annualEst.line_items }).total_cents,
      annualEst.quote_total_cents,
    );
  });

  it('P0-2 Finding A: rejects indivisible annual unit price on monthly billing with 422 INCOMPATIBLE_BILLING_CYCLE', () => {
    const indivisibleAnnual = [
      {
        id: 'annual_flat',
        name: 'Annual Audit Bundle',
        description: 'Fixed annual fee not evenly divisible by 12',
        unit_label: 'bundle',
        unit_price_cents: 10_000, // $100.00 / 12 = $8.3333...
        billing_interval: 'annual',
        min_qty: 1,
        max_qty: 10,
        default_qty: 1,
        included_by_default: true,
      },
    ];

    assert.throws(
      () =>
        computeEstimatorTotals(
          indivisibleAnnual,
          [{ package_id: 'annual_flat', quantity: 1 }],
          'monthly',
          15,
        ),
      (err) => err instanceof QuotePricingError && err.status === 422 && err.code === 'INCOMPATIBLE_BILLING_CYCLE',
    );
  });

  it('P0-2: default SaaS estimator totals match calculateQuotePricing across monthly, annual, and one-time add-ons', () => {
    for (const cycle of ['monthly', 'annual']) {
      const est = computeEstimatorTotals(
        SAAS_PRICING_PACKAGES,
        [
          { package_id: 'platform_core', quantity: 2 },
          { package_id: 'revenue_seats', quantity: 13 },
          { package_id: 'onboarding_migration', quantity: 1 },
        ],
        cycle,
        15,
      );
      const calc = calculateQuotePricing({ targetCurrency: est.currency, items: est.line_items });
      assert.equal(calc.total_cents, est.quote_total_cents);
      assert.equal(calc.one_time_total_cents, est.one_time_total_cents);
      assert.equal(calc.monthly_recurring_cents, est.monthly_recurring_cents);
      assert.equal(calc.annual_recurring_cents, est.annual_recurring_cents);
      assert.equal(calc.initial_due_cents, est.initial_due_cents);
      assert.equal(calc.total_contract_value_cents, est.total_contract_value_cents);
    }
  });

  it('P0-1: POST /v1/abm/rooms blocks canned USD overwrite on a JPY ¥25,000 deal with mocked repo (Astra Round 8 repro)', async () => {
    const dealId = randomUUID();
    const companyId = randomUUID();
    const createQuoteCalls = [];
    const portalInsertQueries = [];
    const stubClient = {
      query: async (sql, params) => {
        const text = String(sql);
        if (text.includes('INSERT INTO public.crm_portal_tokens')) {
          portalInsertQueries.push({ sql: text, params });
          return {
            rows: [
              {
                id: randomUUID(),
                org_id: UNIT_ACTOR.orgId,
                kind: 'quote_room',
                slug: params?.[1] ?? 'abm_room',
                target_object_slug: 'quote',
                target_record_id: params?.[2] ?? null,
                config_json: {},
                expires_at: params?.[5] ?? new Date().toISOString(),
                created_at: new Date().toISOString(),
              },
            ],
          };
        }
        return { rows: [] };
      },
      release: () => {},
    };
    const mockRepo = {
      pool: {
        connect: async () => stubClient,
        query: stubClient.query,
      },
      getRecordContext: async (_actor, slug, id) => {
        if (slug === 'deal' && id === dealId) {
          return {
            record: {
              id: dealId,
              title: 'Tokyo Enterprise Deal',
              status: 'open',
              amount_cents: 25_000,
              currency: 'JPY',
              company_id: companyId,
            },
            related: {
              company: { id: companyId, name: 'Tokyo Robotics KK' },
              quotes: [],
              deals: [],
              people: [],
            },
          };
        }
        throw new Error(`Unexpected getRecordContext(${slug}, ${id})`);
      },
      createQuote: async (_actor, targetDealId, input) => {
        createQuoteCalls.push({ dealId: targetDealId, input });
        return {
          quote: {
            id: randomUUID(),
            deal_id: targetDealId,
            version_num: 1,
            title: input.title,
            currency: input.currency,
            total_cents: input.line_items.reduce((s, li) => s + li.unit_price_cents * li.quantity, 0),
            status: 'draft',
            synced_to_deal: Boolean(input.sync_to_deal),
          },
          line_items: input.line_items,
        };
      },
      createActivity: async () => ({}),
    };

    const { app } = createCrmApp({
      repo: mockRepo,
      mail: new SandboxMailTransport(),
      auth: { standaloneToken: 'r8_unit_tok', defaultOrgId: UNIT_ACTOR.orgId },
      portalSigningSecret: 'test-r8-portal-secret-0123456789abcdef',
      portalsBaseUrl: 'https://portals.archway.example',
    });
    const authHeaders = {
      authorization: 'Bearer r8_unit_tok',
      'content-type': 'application/json',
    };

    // 1. Default / saas_growth preset on deal with NO quote -> 409 QUOTE_REQUIRED_FOR_BUYER_ROOM
    const saasGrowthRes = await app.request('/v1/abm/rooms', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ deal_id: dealId, package_preset: 'saas_growth' }),
    });
    assert.equal(saasGrowthRes.status, 409);
    const saasGrowthBody = await saasGrowthRes.json();
    assert.equal(saasGrowthBody.error.code, 'QUOTE_REQUIRED_FOR_BUYER_ROOM');
    assert.equal(createQuoteCalls.length, 0);
    assert.equal(portalInsertQueries.length, 0);

    // 2. custom_quote WITHOUT explicit create_draft_quote -> 409 QUOTE_REQUIRED_FOR_BUYER_ROOM
    const customNoOptIn = await app.request('/v1/abm/rooms', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ deal_id: dealId, package_preset: 'custom_quote' }),
    });
    assert.equal(customNoOptIn.status, 409);
    assert.equal(createQuoteCalls.length, 0);

    // 3. Explicit create_draft_quote + custom_quote preserves JPY currency & 25000 minor units with sync_to_deal: false
    const customOptIn = await app.request('/v1/abm/rooms', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        deal_id: dealId,
        create_draft_quote: true,
        package_preset: 'custom_quote',
      }),
    });
    assert.equal(customOptIn.status, 201);
    assert.equal(createQuoteCalls.length, 1);
    assert.equal(createQuoteCalls[0].input.currency, 'JPY');
    assert.equal(createQuoteCalls[0].input.sync_to_deal, false);
    assert.equal(createQuoteCalls[0].input.line_items[0].unit_price_cents, 25_000);
    assert.equal(portalInsertQueries.length, 1);
  });
});

describe(
  'Round 8 P0-1 & P0-2 Live PostgreSQL 18.7 behavioral regressions',
  { skip: !ADMIN_URL && !REQUIRE_PG ? 'Set CRM_TEST_DATABASE_URL to run live PG 18 tests' : false },
  () => {
    let serverPool;
    let adminPool;
    let pool;
    let repo;
    let app;
    let dbName;
    let appRole;
    const orgId = `org_r8_${Date.now().toString(36)}`;
    const liveToken = `r8_live_tok_${Date.now().toString(36)}`;
    const actor = {
      orgId,
      actorId: 'usr_r8_founder',
      actorKind: 'person',
      sourceKind: 'api',
      role: 'admin',
    };

    async function api(method, urlPath, body, opts = {}) {
      const headers = {};
      if (!opts.unauth) headers.authorization = `Bearer ${liveToken}`;
      if (body !== undefined) headers['content-type'] = 'application/json';
      const res = await app.request(urlPath, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (opts.raw) return res;
      const json = await res.json().catch(() => null);
      return { status: res.status, json, headers: res.headers };
    }

    before(async () => {
      assert.ok(ADMIN_URL, 'CRM_TEST_DATABASE_URL must be set when CRM_REQUIRE_PG=1');
      const suffix = randomBytes(4).toString('hex');
      dbName = `crm_r8_live_${suffix}`;
      appRole = `crm_r8_app_${suffix}`;
      const appPassword = `r8_pass_${suffix}`;

      serverPool = createCrmPool(ADMIN_URL, { max: 2, pipeline: false });
      serverPool.on('error', () => {});
      await serverPool.query(`CREATE DATABASE ${dbName}`);

      const targetUrl = new URL(ADMIN_URL);
      targetUrl.pathname = `/${dbName}`;
      adminPool = createCrmPool(targetUrl.toString(), { max: 4, pipeline: false });
      adminPool.on('error', () => {});
      await applyCrmMigrations(adminPool, { appRole, appPassword });
      await adminPool.end();
      adminPool = null;

      const appUrl = new URL(targetUrl.toString());
      appUrl.username = appRole;
      appUrl.password = appPassword;
      pool = createCrmPool(appUrl.toString(), { max: 16, pipeline: false });
      pool.on('error', () => {});

      repo = new CrmRepository(pool);
      ({ app } = createCrmApp({
        repo,
        mail: new SandboxMailTransport(),
        mailFrom: 'quotes@archway.example',
        replyToDomain: 'inbound.archway.example',
        replySigningSecret: 'r8_reply_signing_secret_32_bytes_minimum',
        portalSigningSecret: 'r8-live-pg-portal-secret-0123456789abcdef',
        portalsBaseUrl: 'https://portals.archway.example',
        publicBaseUrl: 'https://api.archway.example',
        auth: { standaloneToken: liveToken, defaultOrgId: orgId },
      }));
    });

    after(async () => {
      await pool?.end().catch(() => {});
      await adminPool?.end().catch(() => {});
      if (serverPool) {
        await serverPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(() => {});
        await serverPool.query(`DROP ROLE IF EXISTS ${appRole}`).catch(() => {});
        await serverPool.end().catch(() => {});
      }
    });

    it('P0-1: protects USD, JPY, and KWD deals from silent overwrites, rejects closed deals, enforces atomic rollback, and makes room issuance idempotent', async () => {
      const coJpy = await repo.createRecord(actor, 'company', {
        name: 'Tokyo Instruments KK',
        domain_norm: 'tokyo-instruments.example',
      });
      const coKwd = await repo.createRecord(actor, 'company', {
        name: 'Gulf Cloud LLC',
        domain_norm: 'gulf-cloud.example',
      });
      const coClosedOnly = await repo.createRecord(actor, 'company', {
        name: 'Legacy Closed Corp',
        domain_norm: 'legacy-closed.example',
      });
      const coNoDeals = await repo.createRecord(actor, 'company', {
        name: 'Empty Prospect Inc',
        domain_norm: 'empty-prospect.example',
      });

      const dealJpy = await repo.createRecord(actor, 'deal', {
        title: 'Tokyo Platform License',
        company_id: String(coJpy.id),
        amount_cents: 25_000,
        currency: 'JPY',
        stage_slug: 'proposal',
      });
      const dealKwd = await repo.createRecord(actor, 'deal', {
        title: 'Kuwait Annual Rollout',
        company_id: String(coKwd.id),
        amount_cents: 12_500, // KWD 12.500
        currency: 'KWD',
        stage_slug: 'proposal',
      });
      const dealUsd = await repo.createRecord(actor, 'deal', {
        title: 'US Core Expansion',
        company_id: String(coJpy.id),
        amount_cents: 1_800_000,
        currency: 'USD',
        stage_slug: 'proposal',
      });
      const dealWon = await repo.createRecord(actor, 'deal', {
        title: 'Closed Won Historical',
        company_id: String(coClosedOnly.id),
        amount_cents: 500_000,
        currency: 'USD',
        stage_slug: 'lead',
      });
      await withOrgWriteQuery(
        pool,
        orgId,
        `UPDATE public.crm_deals SET stage_slug = 'closed_won', status = 'won', won_at = now() WHERE id = $1::uuid`,
        [String(dealWon.id)],
      );
      const dealLost = await repo.createRecord(actor, 'deal', {
        title: 'Closed Lost Historical',
        company_id: String(coClosedOnly.id),
        amount_cents: 300_000,
        currency: 'USD',
        stage_slug: 'lead',
      });
      await withOrgWriteQuery(
        pool,
        orgId,
        `UPDATE public.crm_deals SET stage_slug = 'closed_lost', status = 'lost' WHERE id = $1::uuid`,
        [String(dealLost.id)],
      );

      // 1. Sharing buyer room with saas_growth or custom_quote on JPY/KWD deals with NO quotes -> 409 QUOTE_REQUIRED_FOR_BUYER_ROOM
      for (const preset of ['saas_growth', 'agency_retainer', 'custom_quote']) {
        const resJpy = await api('POST', '/v1/abm/rooms', {
          deal_id: String(dealJpy.id),
          package_preset: preset,
        });
        assert.equal(resJpy.status, 409, `Expected 409 for preset=${preset}: ${JSON.stringify(resJpy.json)}`);
        assert.equal(resJpy.json.error.code, 'QUOTE_REQUIRED_FOR_BUYER_ROOM');
      }

      const resKwdNoQuote = await api('POST', '/v1/abm/rooms', { deal_id: String(dealKwd.id) });
      assert.equal(resKwdNoQuote.status, 409);
      assert.equal(resKwdNoQuote.json.error.code, 'QUOTE_REQUIRED_FOR_BUYER_ROOM');

      // Verify DB: JPY and KWD deals untouched, ZERO quotes created, ZERO portal tokens created
      const jpyRow = await withOrgReadQuery(
        pool,
        orgId,
        `SELECT amount_cents, currency, status FROM public.crm_deals WHERE id = $1::uuid`,
        [String(dealJpy.id)],
      );
      assert.equal(Number(jpyRow.rows[0].amount_cents), 25_000);
      assert.equal(jpyRow.rows[0].currency, 'JPY');
      assert.equal(jpyRow.rows[0].status, 'open');

      const jpyQuotesCount = await withOrgReadQuery(
        pool,
        orgId,
        `SELECT count(*)::int AS cnt FROM public.crm_quotes WHERE deal_id = $1::uuid`,
        [String(dealJpy.id)],
      );
      assert.equal(jpyQuotesCount.rows[0].cnt, 0);

      // 2. Reject closed deals (won & lost) and company-with-only-closed-deals -> 409 DEAL_ALREADY_CLOSED
      for (const closedDeal of [dealWon, dealLost]) {
        const resClosed = await api('POST', '/v1/abm/rooms', { deal_id: String(closedDeal.id) });
        assert.equal(resClosed.status, 409);
        assert.equal(resClosed.json.error.code, 'DEAL_ALREADY_CLOSED');
      }
      const resClosedCompany = await api('POST', '/v1/abm/rooms', { company_id: String(coClosedOnly.id) });
      assert.equal(resClosedCompany.status, 409);
      assert.equal(resClosedCompany.json.error.code, 'DEAL_ALREADY_CLOSED');

      // 3. Company with NO deals -> 409 QUOTE_REQUIRED_FOR_BUYER_ROOM and ZERO fabricated deals
      const resNoDeals = await api('POST', '/v1/abm/rooms', { company_id: String(coNoDeals.id) });
      assert.equal(resNoDeals.status, 409);
      assert.equal(resNoDeals.json.error.code, 'QUOTE_REQUIRED_FOR_BUYER_ROOM');
      const fabricatedDeals = await withOrgReadQuery(
        pool,
        orgId,
        `SELECT count(*)::int AS cnt FROM public.crm_deals WHERE company_id = $1::uuid`,
        [String(coNoDeals.id)],
      );
      assert.equal(fabricatedDeals.rows[0].cnt, 0);

      // 4. Explicit create_draft_quote guards: currency mismatch rejected; sync_to_deal without confirmation rejected
      const badCurrency = await api('POST', '/v1/abm/rooms', {
        deal_id: String(dealJpy.id),
        create_draft_quote: true,
        currency: 'USD',
        line_items: [{ name: 'Wrong Currency', quantity: 1, unit_price_cents: 1978800, billing_frequency: 'annual' }],
      });
      assert.equal(badCurrency.status, 422);
      assert.equal(badCurrency.json.error.code, 'QUOTE_CURRENCY_MISMATCH');

      const unconfirmedSync = await api('POST', '/v1/abm/rooms', {
        deal_id: String(dealJpy.id),
        create_draft_quote: true,
        currency: 'JPY',
        line_items: [{ name: 'Tokyo Scope', quantity: 1, unit_price_cents: 30_000, billing_frequency: 'annual' }],
        sync_to_deal: true,
      });
      assert.equal(unconfirmedSync.status, 409);
      assert.equal(unconfirmedSync.json.error.code, 'DEAL_OVERWRITE_CONFIRMATION_REQUIRED');

      // 5. Explicit create_draft_quote with custom_quote preserves JPY currency & 25,000 minor units with sync_to_deal=false
      const jpyCustomRoom = await api('POST', '/v1/abm/rooms', {
        deal_id: String(dealJpy.id),
        create_draft_quote: true,
        package_preset: 'custom_quote',
      });
      assert.equal(jpyCustomRoom.status, 201, JSON.stringify(jpyCustomRoom.json));
      assert.equal(jpyCustomRoom.json.reused, false);
      const createdJpyQuote = await withOrgReadQuery(
        pool,
        orgId,
        `SELECT currency, total_cents, synced_to_deal, buyer_room_url FROM public.crm_quotes WHERE id = $1::uuid`,
        [String(jpyCustomRoom.json.quote_id)],
      );
      assert.equal(createdJpyQuote.rows[0].currency, 'JPY');
      assert.equal(Number(createdJpyQuote.rows[0].total_cents), 25_000);
      assert.equal(createdJpyQuote.rows[0].synced_to_deal, false);
      assert.equal(createdJpyQuote.rows[0].buyer_room_url, jpyCustomRoom.json.portal_url);

      // 6. Repeated & concurrent clicks on same (org_id, deal_id, quote_id) are 100% idempotent
      const replayJpyRoom = await api('POST', '/v1/abm/rooms', {
        deal_id: String(dealJpy.id),
        quote_id: String(jpyCustomRoom.json.quote_id),
      });
      assert.equal(replayJpyRoom.status, 200);
      assert.equal(replayJpyRoom.json.reused, true);
      assert.equal(replayJpyRoom.json.token, jpyCustomRoom.json.token);
      assert.equal(replayJpyRoom.json.portal_url, jpyCustomRoom.json.portal_url);

      // Create explicit KWD quote and fire 3 concurrent POST /v1/abm/rooms requests -> exact 1 token row!
      const kwdQuote = await repo.createQuote(actor, String(dealKwd.id), {
        title: 'Kuwait Annual Proposal',
        currency: 'KWD',
        sync_to_deal: false,
        line_items: [{ name: 'Platform Annual', quantity: 1, unit_price_cents: 12_500, billing_frequency: 'annual' }],
      });
      const concurrentKwd = await Promise.all([
        api('POST', '/v1/abm/rooms', { deal_id: String(dealKwd.id), quote_id: String(kwdQuote.quote.id) }),
        api('POST', '/v1/abm/rooms', { deal_id: String(dealKwd.id), quote_id: String(kwdQuote.quote.id) }),
        api('POST', '/v1/abm/rooms', { deal_id: String(dealKwd.id), quote_id: String(kwdQuote.quote.id) }),
      ]);
      const uniqueKwdTokens = new Set(concurrentKwd.map((r) => r.json.token));
      assert.equal(uniqueKwdTokens.size, 1, 'Concurrent clicks must converge to a single buyer room token');
      const kwdTokenRows = await withOrgReadQuery(
        pool,
        orgId,
        `SELECT count(*)::int AS cnt FROM public.crm_portal_tokens WHERE kind = 'quote_room' AND target_record_id = $1::uuid`,
        [String(kwdQuote.quote.id)],
      );
      assert.equal(kwdTokenRows.rows[0].cnt, 1);

      // Verify KWD deal untouched
      const kwdDealAfter = await withOrgReadQuery(
        pool,
        orgId,
        `SELECT amount_cents, currency, status FROM public.crm_deals WHERE id = $1::uuid`,
        [String(dealKwd.id)],
      );
      assert.equal(Number(kwdDealAfter.rows[0].amount_cents), 12_500);
      assert.equal(kwdDealAfter.rows[0].currency, 'KWD');
      assert.equal(kwdDealAfter.rows[0].status, 'open');

      // 7. Atomic rollback proof: if token persistence fails during create_draft_quote, ZERO orphan quote is left behind
      await assert.rejects(
        () =>
          repo.issueBuyerRoomAtomic(actor, {
            dealId: String(dealUsd.id),
            createDraftQuote: true,
            currency: 'USD',
            lineItems: [{ name: 'Rollback Test', quantity: 1, unit_price_cents: 100_000, billing_frequency: 'annual' }],
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
            portalsBaseUrl: 'https://portals.archway.example',
            mintToken: () => ({ rawToken: 'bad', tokenSha256: 'not-a-64-hex-sha256' }),
            verifyToken: () => ({ ok: false }),
          }),
      );
      const orphanQuotes = await withOrgReadQuery(
        pool,
        orgId,
        `SELECT count(*)::int AS cnt FROM public.crm_quotes WHERE deal_id = $1::uuid`,
        [String(dealUsd.id)],
      );
      assert.equal(orphanQuotes.rows[0].cnt, 0, 'Failed token creation must roll back draft quote atomically');

      // 8. Explicit authorized overwrite updates deal ONLY when BOTH sync_to_deal=true AND confirm_overwrite_deal_value=true
      const explicitOverwrite = await api('POST', '/v1/abm/rooms', {
        deal_id: String(dealUsd.id),
        create_draft_quote: true,
        currency: 'USD',
        line_items: [{ name: 'Approved Revised Scope', quantity: 1, unit_price_cents: 2_100_000, billing_frequency: 'annual' }],
        sync_to_deal: true,
        confirm_overwrite_deal_value: true,
      });
      assert.equal(explicitOverwrite.status, 201);
      const usdDealAfter = await withOrgReadQuery(
        pool,
        orgId,
        `SELECT amount_cents, currency FROM public.crm_deals WHERE id = $1::uuid`,
        [String(dealUsd.id)],
      );
      assert.equal(Number(usdDealAfter.rows[0].amount_cents), 2_100_000);
      assert.equal(usdDealAfter.rows[0].currency, 'USD');

      // 9. Bulk selection across mixed deals (open with quote, open JPY without quote, closed won)
      const dealJpyBulkNoQuote = await repo.createRecord(actor, 'deal', {
        title: 'Bulk Osaka JPY Deal',
        company_id: String(coJpy.id),
        amount_cents: 40_000,
        currency: 'JPY',
        stage_slug: 'proposal',
      });
      const bulkTargets = [String(dealKwd.id), String(dealJpyBulkNoQuote.id), String(dealWon.id)];
      const bulkResponses = await Promise.all(
        bulkTargets.map((targetId) => api('POST', '/v1/abm/rooms', { deal_id: targetId })),
      );
      assert.equal(bulkResponses[0].status, 200); // reuses existing KWD buyer room cleanly
      assert.equal(bulkResponses[0].json.reused, true);
      assert.equal(bulkResponses[1].status, 409);
      assert.equal(bulkResponses[1].json.error.code, 'QUOTE_REQUIRED_FOR_BUYER_ROOM');
      assert.equal(bulkResponses[2].status, 409);
      assert.equal(bulkResponses[2].json.error.code, 'DEAL_ALREADY_CLOSED');

      const bulkJpyAfter = await withOrgReadQuery(
        pool,
        orgId,
        `SELECT amount_cents, currency, status FROM public.crm_deals WHERE id = $1::uuid`,
        [String(dealJpyBulkNoQuote.id)],
      );
      assert.equal(Number(bulkJpyAfter.rows[0].amount_cents), 40_000);
      assert.equal(bulkJpyAfter.rows[0].currency, 'JPY');
      assert.equal(bulkJpyAfter.rows[0].status, 'open');
    });

    it('P0-1 deadlock regression: 15 concurrent mixed { deal_id }, { deal_id, quote_id }, and { company_id } POST /v1/abm/rooms races converge with zero 500 deadlocks', async () => {
      const coRace = await repo.createRecord(actor, 'company', {
        name: 'Lock Hierarchy Labs',
        domain_norm: 'lock-hierarchy-labs.example',
      });
      const dealRace = await repo.createRecord(actor, 'deal', {
        title: 'Concurrent Buyer Room Race Deal',
        company_id: String(coRace.id),
        amount_cents: 450_000,
        currency: 'USD',
        stage_slug: 'proposal',
      });
      const quoteRace = await repo.createQuote(actor, String(dealRace.id), {
        title: 'Concurrent Race Proposal',
        currency: 'USD',
        sync_to_deal: false,
        line_items: [{ name: 'Core Plan', quantity: 1, unit_price_cents: 450_000, billing_frequency: 'annual' }],
      });

      const payloads = Array.from({ length: 15 }, (_, idx) => {
        if (idx % 3 === 0) {
          return { deal_id: String(dealRace.id), quote_id: String(quoteRace.quote.id) };
        }
        if (idx % 3 === 1) {
          return { deal_id: String(dealRace.id) };
        }
        return { company_id: String(coRace.id) };
      });

      // Wave 1 (cold): 15 concurrent mixed requests racing to mint the first buyer room token
      const coldResults = await Promise.all(payloads.map((body) => api('POST', '/v1/abm/rooms', body)));
      const cold500s = coldResults.filter((r) => r.status >= 500);
      assert.equal(
        cold500s.length,
        0,
        `Expected zero 500 deadlocks in cold 15x mixed race, got ${cold500s.length}: ${JSON.stringify(cold500s.map((r) => r.json))}`,
      );
      for (const r of coldResults) {
        assert.ok(r.status === 200 || r.status === 201, `Unexpected status ${r.status}: ${JSON.stringify(r.json)}`);
        assert.equal(r.json.quote_id, String(quoteRace.quote.id));
        assert.equal(r.json.deal_id, String(dealRace.id));
      }
      assert.equal(
        coldResults.filter((r) => r.status === 201 && r.json.reused === false).length,
        1,
        'Exactly one request must mint the room token',
      );
      assert.equal(
        coldResults.filter((r) => r.status === 200 && r.json.reused === true).length,
        14,
        'All other 14 concurrent requests must reuse the single minted room token',
      );
      const coldTokens = new Set(coldResults.map((r) => r.json.token));
      assert.equal(coldTokens.size, 1, 'All 15 cold mixed-payload races must converge to 1 token');

      // Wave 2 (warm): 15 more concurrent mixed requests hitting reuse path simultaneously
      const warmResults = await Promise.all(payloads.map((body) => api('POST', '/v1/abm/rooms', body)));
      const warm500s = warmResults.filter((r) => r.status >= 500);
      assert.equal(
        warm500s.length,
        0,
        `Expected zero 500 deadlocks in warm 15x mixed race, got ${warm500s.length}: ${JSON.stringify(warm500s.map((r) => r.json))}`,
      );
      for (const r of warmResults) {
        assert.equal(r.status, 200, `Unexpected warm status ${r.status}: ${JSON.stringify(r.json)}`);
        assert.equal(r.json.reused, true);
        assert.equal(r.json.token, [...coldTokens][0]);
      }

      const activeRoomRows = await withOrgReadQuery(
        pool,
        orgId,
        `SELECT count(*)::int AS cnt
         FROM public.crm_portal_tokens
         WHERE kind = 'quote_room'
           AND target_record_id = $1::uuid
           AND revoked_at IS NULL`,
        [String(quoteRace.quote.id)],
      );
      assert.equal(activeRoomRows.rows[0].cnt, 1, 'PostgreSQL must contain exactly 1 active quote_room token row');
    });

    it('P0-2: aligns estimator totals with persisted quotes, rejects indivisible annual->monthly, and produces distinct monthly vs annual PDFs and emails', async () => {
      // 1. Custom annual $1,200 package estimator submitted with monthly billing -> $100/mo everywhere (zero 12x mismatch)
      const estToken = await api('POST', '/v1/portals/tokens', {
        kind: 'lead_form',
        slug: 'r8_custom_annual_est',
        config: {
          mode: 'pricing_estimator',
          packages: [
            {
              id: 'core_annual',
              name: 'Core Platform',
              description: 'Annual base license',
              unit_label: 'workspace',
              unit_price_cents: 120_000,
              billing_interval: 'annual',
              min_qty: 1,
              max_qty: 20,
              default_qty: 1,
              included_by_default: true,
            },
          ],
        },
      });
      assert.equal(estToken.status, 201);

      const defaultEstGet = await api('GET', `/v1/public/estimator/${estToken.json.token}`, undefined, { unauth: true });
      assert.equal(defaultEstGet.status, 200);
      assert.equal(defaultEstGet.json.estimator.currency, 'USD');

      // Non-USD estimator propagates currency on GET and aligns created deal + quote currencies on submit
      const eurEstToken = await api('POST', '/v1/portals/tokens', {
        kind: 'lead_form',
        slug: 'r8_eur_estimator',
        config: {
          mode: 'pricing_estimator',
          currency: 'eur',
          packages: [
            {
              id: 'eu_core',
              name: 'EU Core Workspace',
              description: 'Monthly EU platform subscription',
              unit_label: 'workspace',
              unit_price_cents: 50_000,
              billing_interval: 'monthly',
              min_qty: 1,
              max_qty: 20,
              default_qty: 1,
              included_by_default: true,
            },
          ],
        },
      });
      assert.equal(eurEstToken.status, 201);
      const eurEstGet = await api('GET', `/v1/public/estimator/${eurEstToken.json.token}`, undefined, { unauth: true });
      assert.equal(eurEstGet.status, 200);
      assert.equal(eurEstGet.json.estimator.currency, 'EUR');

      const eurEstSubmit = await api(
        'POST',
        `/v1/public/estimator/${eurEstToken.json.token}/submit`,
        {
          first_name: 'Lukas',
          email: 'lukas@berlin-cloud.example',
          company_name: 'Berlin Cloud GmbH',
          billing_cycle: 'monthly',
          selections: [{ package_id: 'eu_core', quantity: 2 }],
        },
        { unauth: true },
      );
      assert.equal(eurEstSubmit.status, 201, JSON.stringify(eurEstSubmit.json));
      assert.equal(eurEstSubmit.json.currency, 'EUR');
      const eurDealRow = await withOrgReadQuery(
        pool,
        orgId,
        `SELECT currency, amount_cents FROM public.crm_deals WHERE id = $1::uuid`,
        [String(eurEstSubmit.json.deal_id)],
      );
      assert.equal(eurDealRow.rows[0].currency, 'EUR');
      assert.equal(Number(eurDealRow.rows[0].amount_cents), 100_000);
      const eurQuoteRow = await withOrgReadQuery(
        pool,
        orgId,
        `SELECT currency, total_cents FROM public.crm_quotes WHERE id = $1::uuid`,
        [String(eurEstSubmit.json.quote_id)],
      );
      assert.equal(eurQuoteRow.rows[0].currency, 'EUR');
      assert.equal(Number(eurQuoteRow.rows[0].total_cents), 100_000);

      const estSubmit = await api('POST', `/v1/public/estimator/${estToken.json.token}/submit`, {
        first_name: 'Hana',
        email: 'hana@orbit-saas.example',
        company_name: 'Orbit SaaS',
        billing_cycle: 'monthly',
        selections: [{ package_id: 'core_annual', quantity: 1 }],
      });
      assert.equal(estSubmit.status, 201, JSON.stringify(estSubmit.json));
      assert.equal(estSubmit.json.quote_total_cents, 10_000);
      assert.equal(estSubmit.json.monthly_recurring_cents, 10_000);
      assert.equal(estSubmit.json.annual_recurring_cents, 0);
      assert.equal(estSubmit.json.initial_due_cents, 10_000);
      assert.equal(estSubmit.json.contract_term_months, 1);

      const estQuoteRow = await withOrgReadQuery(
        pool,
        orgId,
        `SELECT total_cents, currency, synced_to_deal, pricing_metadata_json FROM public.crm_quotes WHERE id = $1::uuid`,
        [String(estSubmit.json.quote_id)],
      );
      assert.equal(Number(estQuoteRow.rows[0].total_cents), 10_000);
      assert.equal(estQuoteRow.rows[0].synced_to_deal, false);
      assert.equal(estQuoteRow.rows[0].pricing_metadata_json.monthly_recurring_cents, 10_000);

      const estItems = await withOrgReadQuery(
        pool,
        orgId,
        `SELECT unit_price_cents, line_total_cents, billing_interval FROM public.crm_quote_line_items WHERE quote_id = $1::uuid`,
        [String(estSubmit.json.quote_id)],
      );
      assert.equal(estItems.rows.length, 1);
      assert.equal(Number(estItems.rows[0].unit_price_cents), 10_000);
      assert.equal(Number(estItems.rows[0].line_total_cents), 10_000);
      assert.equal(estItems.rows[0].billing_interval, 'monthly');

      // 2. Indivisible annual unit price ($100/yr) submitted with monthly billing -> 422 INCOMPATIBLE_BILLING_CYCLE
      const badEstToken = await api('POST', '/v1/portals/tokens', {
        kind: 'lead_form',
        slug: 'r8_indivisible_annual_est',
        config: {
          mode: 'pricing_estimator',
          packages: [
            {
              id: 'flat_annual',
              name: 'Annual Security Pack',
              description: 'Indivisible annual package',
              unit_label: 'pack',
              unit_price_cents: 10_000,
              billing_interval: 'annual',
              min_qty: 1,
              max_qty: 10,
              default_qty: 1,
              included_by_default: true,
            },
          ],
        },
      });
      const badEstSubmit = await api('POST', `/v1/public/estimator/${badEstToken.json.token}/submit`, {
        first_name: 'Ken',
        email: 'ken@indivisible.example',
        company_name: 'Indivisible Labs',
        billing_cycle: 'monthly',
        selections: [{ package_id: 'flat_annual', quantity: 1 }],
      });
      assert.equal(badEstSubmit.status, 422);
      assert.equal(badEstSubmit.json.error.code, 'INCOMPATIBLE_BILLING_CYCLE');

      // 3. Monthly vs Annual identical $1,200 quotes -> live PDF route bytes DIFFER and emails DIFFER
      const deal = await repo.createRecord(actor, 'deal', {
        title: 'Monthly vs Annual Parity Deal',
        amount_cents: 120_000,
        currency: 'USD',
        stage_slug: 'proposal',
      });
      const monthlyQuoteRes = await api('POST', `/v1/deals/${deal.id}/quotes`, {
        title: 'License Proposal',
        currency: 'USD',
        line_items: [{ name: 'License', quantity: 1, unit_price_cents: 120_000, billing_frequency: 'monthly' }],
      });
      const annualQuoteRes = await api('POST', `/v1/deals/${deal.id}/quotes`, {
        title: 'License Proposal',
        currency: 'USD',
        line_items: [{ name: 'License', quantity: 1, unit_price_cents: 120_000, billing_frequency: 'annual' }],
      });
      assert.equal(monthlyQuoteRes.status, 201);
      assert.equal(annualQuoteRes.status, 201);

      const monthlyRoom = await api('POST', '/v1/abm/rooms', {
        deal_id: String(deal.id),
        quote_id: String(monthlyQuoteRes.json.quote.id),
      });
      const annualRoom = await api('POST', '/v1/abm/rooms', {
        deal_id: String(deal.id),
        quote_id: String(annualQuoteRes.json.quote.id),
      });
      assert.equal(monthlyRoom.status, 201);
      assert.equal(annualRoom.status, 201);

      const monthlyPdfRes = await api('GET', `/v1/public/quotes/${monthlyRoom.json.token}/pdf`, undefined, { raw: true });
      const annualPdfRes = await api('GET', `/v1/public/quotes/${annualRoom.json.token}/pdf`, undefined, { raw: true });
      assert.equal(monthlyPdfRes.status, 200);
      assert.equal(annualPdfRes.status, 200);
      const monthlyPdfBuf = Buffer.from(await monthlyPdfRes.arrayBuffer());
      const annualPdfBuf = Buffer.from(await annualPdfRes.arrayBuffer());
      assert.equal(monthlyPdfBuf.equals(annualPdfBuf), false, 'Monthly and annual PDFs must not be byte-identical');
      const monthlyPdfStr = monthlyPdfBuf.toString('utf8');
      const annualPdfStr = annualPdfBuf.toString('utf8');
      assert.ok(monthlyPdfStr.includes('Monthly \\(/mo\\)'));
      assert.ok(monthlyPdfStr.includes('$1,200.00 /mo'));
      assert.ok(annualPdfStr.includes('Annual \\(/yr\\)'));
      assert.ok(annualPdfStr.includes('$1,200.00 /yr'));

      const monthlyEmail = buildQuoteProposalEmail({
        quote: monthlyQuoteRes.json.quote,
        lineItems: monthlyQuoteRes.json.line_items,
        buyerRoomUrl: monthlyRoom.json.portal_url,
      });
      const annualEmail = buildQuoteProposalEmail({
        quote: annualQuoteRes.json.quote,
        lineItems: annualQuoteRes.json.line_items,
        buyerRoomUrl: annualRoom.json.portal_url,
      });
      assert.notEqual(monthlyEmail.text, annualEmail.text);
      assert.notEqual(monthlyEmail.html, annualEmail.html);

      // 4. Mixed SaaS quote persisted via REST API stores exact canonical commercial breakdown
      const mixedRes = await api('POST', `/v1/deals/${deal.id}/quotes`, {
        title: 'Mixed SaaS Order Form',
        currency: 'USD',
        line_items: [
          { name: 'Setup Fee', quantity: 1, unit_price_cents: 250_000, billing_frequency: 'one_time' },
          { name: 'Seats', quantity: 10, unit_price_cents: 5_000, billing_frequency: 'monthly' },
          { name: 'Platform Core', quantity: 1, unit_price_cents: 120_000, billing_frequency: 'annual' },
        ],
      });
      assert.equal(mixedRes.status, 201);
      const mixedMeta = mixedRes.json.quote.pricing_metadata_json;
      assert.equal(mixedMeta.one_time_total_cents, 250_000);
      assert.equal(mixedMeta.monthly_recurring_cents, 50_000);
      assert.equal(mixedMeta.annual_recurring_cents, 120_000);
      assert.equal(mixedMeta.initial_due_cents, 420_000);
      assert.equal(mixedMeta.contract_term_months, 12);
      assert.equal(mixedMeta.total_contract_value_cents, 970_000);
    });
  },
);
