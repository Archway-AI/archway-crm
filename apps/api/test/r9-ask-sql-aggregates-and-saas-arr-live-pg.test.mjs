import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import {
  applyCrmMigrations,
  createCrmPool,
  CrmRepository,
  CrmRevenueRepository,
  withOrgReadQuery,
  withOrgTx,
} from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { createCrmApp } from '../dist/app.js';
import { buildExecutivePipelineDigest } from '../dist/executive-digest.js';
import { buildRenewalCheckinProposal, computeRenewalRadar } from '../dist/renewal-radar.js';

const ADMIN_URL = process.env.CRM_TEST_DATABASE_URL;
const APP_TOKEN = 'r9_p0_test_token_32bytes_minimum_value';

describe('Round 9 P0-3 & P0-4 unit regressions (in-process)', () => {
  it('P0-3: Ask API returns explicit unavailability on DB retrieval failure instead of $0', async () => {
    const failingPool = {
      async connect() {
        throw new Error('simulated connection refused');
      },
    };
    const fakeRepo = {
      pool: failingPool,
      async getTodayBriefing() {
        return null;
      },
      async queryRecords(_ctx, slug) {
        if (slug === 'deal') throw new Error('simulated deal read outage');
        return { rows: [], nextCursor: null };
      },
    };

    const { app } = createCrmApp({
      repo: fakeRepo,
      mail: new SandboxMailTransport(),
      auth: { standaloneToken: APP_TOKEN, defaultOrgId: 'org_r9_fail' },
    });

    const headers = {
      authorization: `Bearer ${APP_TOKEN}`,
      'content-type': 'application/json',
      'x-archway-org-id': 'org_r9_fail',
      'x-archway-actor-id': 'usr_founder',
      'x-archway-role': 'admin',
    };

    // Mock v22 ask session recording doesn't block checking unavailability, or if DB fails on recordAskSession
    // test buildAskSnapshot indirectly via runGroundedAsk when queryRecords fails and session pool works.
    const hybridPool = {
      async connect() {
        return {
          async query(sql) {
            if (sql.includes('FROM public.crm_deals')) {
              throw new Error('simulated deal aggregate query failure');
            }
            const now = new Date().toISOString();
            if (sql.includes('INSERT INTO public.crm_agent_ask_threads')) {
              return {
                rows: [{
                  id: '0198c0de-0000-7000-8000-000000000098',
                  org_id: 'org_r9_fail',
                  actor_id: 'usr_founder',
                  title: 'Pipeline',
                  turn_count: 1,
                  last_message_at: now,
                  created_at: now,
                  updated_at: now,
                }],
                rowCount: 1,
              };
            }
            if (sql.includes('INSERT INTO public.crm_agent_ask_sessions')) {
              return {
                rows: [{
                  id: '0198c0de-0000-7000-8000-000000000099',
                  org_id: 'org_r9_fail',
                  actor_id: 'usr_founder',
                  thread_id: '0198c0de-0000-7000-8000-000000000098',
                  turn_index: 0,
                  question: 'Show open pipeline breakdown',
                  answer_markdown: '',
                  citations_json: [],
                  proposed_actions_json: [],
                  tool_calls_json: [],
                  artifacts_json: [],
                  schema_proposals_json: [],
                  ai_provider: 'deterministic',
                  ai_model: 'rule-engine-v24',
                  latency_ms: 1,
                  created_at: now,
                }],
                rowCount: 1,
              };
            }
            return { rows: [], rowCount: 0 };
          },
          release() {},
        };
      },
    };
    const { app: hybridApp } = createCrmApp({
      repo: { ...fakeRepo, pool: hybridPool },
      mail: new SandboxMailTransport(),
      auth: { standaloneToken: APP_TOKEN, defaultOrgId: 'org_r9_fail' },
    });

    const v1Res = await hybridApp.fetch(
      new Request('http://local/v1/agent/ask', {
        method: 'POST',
        headers,
        body: JSON.stringify({ question: 'What is our total open pipeline?' }),
      }),
    );
    assert.equal(v1Res.status, 200);
    const v1Json = await v1Res.json();
    assert.equal(v1Json.data_unavailable, true);
    assert.match(v1Json.answer_markdown, /Unable to calculate pipeline totals because deal data could not be retrieved/i);
    assert.doesNotMatch(v1Json.answer_markdown, /0 open deals|\$0/);

    const v2Res = await hybridApp.fetch(
      new Request('http://local/v1/agent/ask/v2', {
        method: 'POST',
        headers,
        body: JSON.stringify({ question: 'Show open pipeline breakdown' }),
      }),
    );
    assert.equal(v2Res.status, 200);
    const v2Json = await v2Res.json();
    assert.equal(v2Json.data_unavailable, true);
    assert.match(v2Json.answer_markdown, /Unable to calculate pipeline totals because deal data could not be retrieved/i);
    assert.doesNotMatch(v2Json.answer_markdown, /0 open deals|\$0/);

    // Verify POST /v1/agent/ask forwards pipeline_summary on success as well
    const healthyPool = {
      async connect() {
        return {
          async query(sql) {
            const now = new Date().toISOString();
            if (sql.includes('INSERT INTO public.crm_agent_ask_sessions')) {
              return {
                rows: [{ id: '0198c0de-0000-7000-8000-000000000100', question: 'What is our total open pipeline?', created_at: now }],
                rowCount: 1,
              };
            }
            return { rows: [], rowCount: 0 };
          },
          release() {},
        };
      },
    };
    const { app: healthyApp } = createCrmApp({
      repo: {
        pool: healthyPool,
        async getTodayBriefing() {
          return null;
        },
        async queryRecords(_ctx, slug) {
          if (slug === 'deal') {
            return {
              rows: [
                {
                  id: '0198c0de-0000-7000-8000-000000000201',
                  title: 'Healthy Pipeline Deal',
                  stage_slug: 'proposal',
                  status: 'open',
                  amount_cents: 50_000,
                  currency: 'USD',
                  probability_bps: 5000,
                },
              ],
              nextCursor: null,
            };
          }
          return { rows: [], nextCursor: null };
        },
      },
      mail: new SandboxMailTransport(),
      auth: { standaloneToken: APP_TOKEN, defaultOrgId: 'org_r9_ok' },
    });
    const okRes = await healthyApp.fetch(
      new Request('http://local/v1/agent/ask', {
        method: 'POST',
        headers: { ...headers, 'x-archway-org-id': 'org_r9_ok' },
        body: JSON.stringify({ question: 'What is our total open pipeline?' }),
      }),
    );
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.data_unavailable, undefined);
    assert.ok(okJson.pipeline_summary, 'POST /v1/agent/ask must forward pipeline_summary on success');
    assert.equal(okJson.pipeline_summary.openDealCount, 1);
    assert.equal(okJson.pipeline_summary.byCurrency[0].total_cents, 50_000);
    void app;
  });

  it('P0-3: Ask API refuses to report a truncated 40-deal sample as the whole pipeline when nextCursor != null', async () => {
    const first40 = Array.from({ length: 40 }, (_, i) => ({
      id: `0198c0de-7700-7000-8000-${String(i + 1).padStart(12, '0')}`,
      title: `Deal ${i + 1}`,
      stage_slug: 'proposal',
      status: 'open',
      amount_cents: 10_000,
      currency: 'USD',
      probability_bps: 5000,
    }));
    const stubPool = {
      async connect() {
        return {
          async query(sql) {
            if (sql.includes('INSERT INTO public.crm_agent_ask_sessions')) {
              return { rows: [{ id: '0198c0de-0000-7000-8000-000000000101' }], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
          },
          release() {},
        };
      },
    };
    const { app } = createCrmApp({
      repo: {
        pool: stubPool,
        async getTodayBriefing() {
          return null;
        },
        async queryRecords(_ctx, slug) {
          if (slug === 'deal') return { rows: first40, nextCursor: { id: first40[39].id } };
          return { rows: [], nextCursor: null };
        },
      },
      mail: new SandboxMailTransport(),
      auth: { standaloneToken: APP_TOKEN, defaultOrgId: 'org_r9_trunc' },
    });

    const res = await app.fetch(
      new Request('http://local/v1/agent/ask', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${APP_TOKEN}`,
          'content-type': 'application/json',
          'x-archway-org-id': 'org_r9_trunc',
        },
        body: JSON.stringify({ question: 'What is our open pipeline total?' }),
      }),
    );
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.match(json.answer_markdown, /Unable to calculate complete pipeline totals/i);
    assert.doesNotMatch(json.answer_markdown, /40 open deals worth \$4,000/);
  });

  it('P0-4: one-time $10,000 implementation deal reports one_time_won_cents = 1000000 and active_arr_cents = 0', () => {
    const radar = computeRenewalRadar({
      nowIso: '2026-10-01T00:00:00Z',
      companies: [{ id: 'co_impl', name: 'Impl Corp', arr_cents: 0, currency: 'USD' }],
      deals: [
        {
          id: 'd_impl',
          title: 'Acme Implementation',
          stage_slug: 'closed_won',
          status: 'won',
          amount_cents: 1_000_000,
          recurring_arr_cents: 0,
          one_time_cents: 1_000_000,
          line_item_count: 1,
          currency: 'USD',
          company_id: 'co_impl',
          close_date: '2026-09-15',
        },
      ],
    });
    assert.equal(radar.active_arr_cents, 0);
    assert.equal(radar.one_time_won_cents, 1_000_000);
    assert.equal(radar.one_time_won_currency, 'USD');
    assert.equal(radar.unclassified_won_cents, 0);

    // Also verify explicit recurring_arr_cents: 0 without one_time_cents or line_item_count still never falls back to deal.amount_cents
    const explicitZero = computeRenewalRadar({
      nowIso: '2026-10-01T00:00:00Z',
      companies: [],
      deals: [
        {
          id: 'd_impl_2',
          title: 'Onboarding Setup',
          stage_slug: 'closed_won',
          status: 'won',
          amount_cents: 1_000_000,
          recurring_arr_cents: 0,
          currency: 'USD',
        },
      ],
    });
    assert.equal(explicitZero.active_arr_cents, 0);
    assert.equal(explicitZero.one_time_won_cents, 1_000_000);

    // Legacy deal with zero line items and no recurring metadata goes to unclassified_won_cents, not active_arr_cents
    const legacy = computeRenewalRadar({
      nowIso: '2026-10-01T00:00:00Z',
      companies: [],
      deals: [
        {
          id: 'd_legacy',
          title: 'Legacy Custom Project',
          stage_slug: 'closed_won',
          status: 'won',
          amount_cents: 1_000_000,
          recurring_arr_cents: null,
          one_time_cents: null,
          line_item_count: 0,
          currency: 'USD',
        },
      ],
    });
    assert.equal(legacy.active_arr_cents, 0);
    assert.equal(legacy.unclassified_won_cents, 1_000_000);
    assert.equal(legacy.unclassified_won_currency, 'USD');
  });

  it('P0-4: consecutive $10,000/yr annual renewals report $10,000 active ARR (never $20,000) in either input order', () => {
    const company = { id: 'co_sub', name: 'Northstar SaaS', arr_cents: 0, currency: 'USD' };
    const win2025 = {
      id: 'd_2025',
      title: 'Northstar Annual Subscription 2025',
      stage_slug: 'closed_won',
      status: 'won',
      amount_cents: 1_000_000,
      recurring_arr_cents: 1_000_000,
      currency: 'USD',
      company_id: company.id,
      subscription_contract_id: 'sub_northstar_core',
      close_date: '2025-03-01',
    };
    const win2026 = {
      id: 'd_2026',
      title: 'Northstar Annual Renewal 2026',
      stage_slug: 'closed_won',
      status: 'won',
      amount_cents: 1_000_000,
      recurring_arr_cents: 1_000_000,
      currency: 'USD',
      company_id: company.id,
      subscription_contract_id: 'sub_northstar_core',
      close_date: '2026-03-01',
    };

    for (const deals of [
      [win2025, win2026],
      [win2026, win2025],
    ]) {
      const radar = computeRenewalRadar({ nowIso: '2026-10-01T00:00:00Z', companies: [company], deals });
      assert.equal(radar.active_arr_cents, 1_000_000, 'same subscription_contract_id must not double-count ARR');
      assert.equal(radar.active_arr_currency, 'USD');
    }

    // Also verify without subscription_contract_id (same company, consecutive annual dates)
    const noSubKey2025 = { ...win2025, subscription_contract_id: null };
    const noSubKey2026 = { ...win2026, subscription_contract_id: null };
    const radarNoKey = computeRenewalRadar({
      nowIso: '2026-10-01T00:00:00Z',
      companies: [company],
      deals: [noSubKey2025, noSubKey2026],
    });
    assert.equal(radarNoKey.active_arr_cents, 1_000_000);

    // Also verify explicit renewal_of_deal_id chain without company_id
    const standalone2025 = { ...win2025, company_id: null, subscription_contract_id: null };
    const standalone2026 = {
      ...win2026,
      company_id: null,
      subscription_contract_id: null,
      custom_fields: { renewal_of_deal_id: standalone2025.id },
    };
    const radarChain = computeRenewalRadar({
      nowIso: '2026-10-01T00:00:00Z',
      companies: [],
      deals: [standalone2025, standalone2026],
    });
    assert.equal(radarChain.active_arr_cents, 1_000_000);

    // Unkeyed consecutive annual wins 1 year apart WITHOUT the word "renewal" still deduplicate to $10,000 ARR
    const annual2025 = {
      id: 'd_ann_2025',
      title: 'Northstar Core Platform Annual Subscription',
      stage_slug: 'closed_won',
      status: 'won',
      amount_cents: 1_000_000,
      recurring_arr_cents: 1_000_000,
      currency: 'USD',
      company_id: company.id,
      close_date: '2025-03-01',
    };
    const annual2026 = {
      id: 'd_ann_2026',
      title: 'Northstar Core Platform Annual Subscription',
      stage_slug: 'closed_won',
      status: 'won',
      amount_cents: 1_000_000,
      recurring_arr_cents: 1_000_000,
      currency: 'USD',
      company_id: company.id,
      close_date: '2026-03-01',
    };
    for (const deals of [
      [annual2025, annual2026],
      [annual2026, annual2025],
    ]) {
      const radarYearly = computeRenewalRadar({ nowIso: '2026-10-01T00:00:00Z', companies: [company], deals });
      assert.equal(radarYearly.active_arr_cents, 1_000_000);
    }

    // Distinct unkeyed annual product lines bought 1 day apart stay separate and sum to $15,000 active ARR
    const coreLine = {
      id: 'd_core_line',
      title: 'Core Platform Annual Subscription',
      stage_slug: 'closed_won',
      status: 'won',
      amount_cents: 1_000_000,
      recurring_arr_cents: 1_000_000,
      currency: 'USD',
      company_id: company.id,
      close_date: '2026-03-01',
    };
    const securityLine = {
      id: 'd_security_line',
      title: 'Security Module Annual Subscription',
      stage_slug: 'closed_won',
      status: 'won',
      amount_cents: 500_000,
      recurring_arr_cents: 500_000,
      currency: 'USD',
      company_id: company.id,
      close_date: '2026-03-02',
    };
    for (const deals of [
      [coreLine, securityLine],
      [securityLine, coreLine],
    ]) {
      const radarMultiLine = computeRenewalRadar({ nowIso: '2026-10-01T00:00:00Z', companies: [company], deals });
      assert.equal(radarMultiLine.active_arr_cents, 1_500_000);
      assert.equal(radarMultiLine.active_arr_currency, 'USD');
    }
  });

  it('P0-4: JPY ¥25,000 renewal renders as ¥25,000 (never ¥250) in renewal proposals and executive digest', () => {
    const radar = computeRenewalRadar({
      nowIso: '2026-12-01T00:00:00Z',
      companies: [
        {
          id: 'co_jp',
          name: 'Tokyo Cloud KK',
          arr_cents: 25_000,
          currency: 'JPY',
          custom_fields: { renewal_date: '2026-12-20' },
        },
      ],
      deals: [
        {
          id: 'd_jp_ren',
          title: 'Tokyo Cloud Annual Renewal',
          stage_slug: 'negotiation',
          status: 'open',
          amount_cents: 25_000,
          recurring_arr_cents: 25_000,
          currency: 'JPY',
          company_id: 'co_jp',
          close_date: '2026-12-20',
        },
      ],
    });
    assert.equal(radar.active_arr_cents, 25_000);
    assert.equal(radar.active_arr_currency, 'JPY');
    const draft = buildRenewalCheckinProposal(radar.upcoming_renewals[0]);
    assert.match(draft.headline, /¥25,000 ARR/);
    assert.doesNotMatch(draft.headline, /¥250\b/);

    const digest = buildExecutivePipelineDigest({
      quarter: '2026-Q4',
      currency: 'JPY',
      forecast: {
        fiscal_quarter: '2026-Q4',
        currency: 'JPY',
        totals: { closed_won_cents: 25_000, pipeline_cents: 25_000, weighted_pipeline_cents: 12_500, commit_cents: 0 },
        missing_fx_pairs: [],
      },
      renewals: radar,
    });
    assert.match(digest.headline, /¥25,000 JPY Closed Won/);
    assert.match(digest.markdown, /¥25,000 ARR/);
    assert.match(digest.markdown, /¥25,000 at risk/);
    assert.doesNotMatch(digest.headline + '\n' + digest.markdown, /¥250\b/);
  });

  it('P0-4: Q3 won $10,000 and Q4 won $0 never leak lifetime revenue into the Q4 executive digest', () => {
    const lifetimeMeasures = {
      open_pipeline_cents: 0,
      weighted_pipeline_cents: 0,
      closed_won_revenue_cents: 1_000_000,
      lifetime_closed_won_revenue_cents: 1_000_000,
    };

    const q3 = buildExecutivePipelineDigest({
      quarter: '2026-Q3',
      measures: lifetimeMeasures,
      forecast: {
        fiscal_quarter: '2026-Q3',
        currency: 'USD',
        totals: { closed_won_cents: 1_000_000, pipeline_cents: 0, weighted_pipeline_cents: 0, commit_cents: 0 },
        missing_fx_pairs: [],
      },
    });
    assert.equal(q3.currency, 'USD');
    assert.equal(q3.kpis.closed_won_cents, 1_000_000);
    assert.match(q3.headline, /2026-Q3 GTM Review: \$10,000 USD Closed Won/);

    const q4 = buildExecutivePipelineDigest({
      quarter: '2026-Q4',
      measures: lifetimeMeasures,
      forecast: {
        fiscal_quarter: '2026-Q4',
        currency: 'USD',
        totals: { closed_won_cents: 0, pipeline_cents: 0, weighted_pipeline_cents: 0, commit_cents: 0 },
        missing_fx_pairs: [],
      },
    });
    assert.equal(q4.currency, 'USD');
    assert.equal(q4.kpis.closed_won_cents, 0);
    assert.equal(q4.kpis.lifetime_closed_won_cents, 1_000_000);
    assert.match(q4.headline, /2026-Q4 GTM Review: \$0 USD Closed Won/);
    assert.doesNotMatch(q4.headline, /\$10,000|Currency unavailable/);
    assert.match(q4.markdown, /Closed Won \(2026-Q4\):\*\* \$0 USD/);

    // Single-currency JPY measures still render ¥25,000 JPY Closed Won when USD forecast has missing JPY->USD FX
    const jpyFallbackDigest = buildExecutivePipelineDigest({
      quarter: '2026-Q3',
      measures: {
        open_pipeline_cents: 0,
        open_pipeline_currency: null,
        weighted_pipeline_cents: 0,
        closed_won_revenue_cents: 25_000,
        closed_won_currency: 'JPY',
        lifetime_closed_won_revenue_cents: 25_000,
      },
      forecast: {
        fiscal_quarter: '2026-Q3',
        currency: 'USD',
        totals: { closed_won_cents: 0, pipeline_cents: 0, weighted_pipeline_cents: 0, commit_cents: 0 },
        missing_fx_pairs: ['JPY->USD'],
      },
    });
    assert.equal(jpyFallbackDigest.currency, 'JPY');
    assert.equal(jpyFallbackDigest.kpis.closed_won_cents, 25_000);
    assert.equal(jpyFallbackDigest.kpis.closed_won_currency, 'JPY');
    assert.match(jpyFallbackDigest.headline, /¥25,000 JPY Closed Won/);
    assert.doesNotMatch(jpyFallbackDigest.headline, /Unavailable Closed Won|¥250\b/);

    // Mixed-currency measures (null closed_won_revenue_cents) still report Unavailable Closed Won on missing FX
    const mixedFxDigest = buildExecutivePipelineDigest({
      quarter: '2026-Q3',
      measures: {
        open_pipeline_cents: null,
        open_pipeline_currency: null,
        weighted_pipeline_cents: null,
        closed_won_revenue_cents: null,
        closed_won_currency: null,
      },
      forecast: {
        fiscal_quarter: '2026-Q3',
        currency: 'USD',
        totals: { closed_won_cents: 10_000, pipeline_cents: 0, weighted_pipeline_cents: 0, commit_cents: 0 },
        missing_fx_pairs: ['JPY->USD'],
      },
    });
    assert.equal(mixedFxDigest.kpis.closed_won_cents, null);
    assert.match(mixedFxDigest.headline, /Unavailable Closed Won/);
  });
});

describe('Round 9 P0-3 & P0-4 live PostgreSQL 18.7 end-to-end verification', { skip: !ADMIN_URL }, () => {
  let serverPool;
  let adminPool;
  let appPool;
  let dbName;
  let appRole;
  let appPass;
  let repo;
  let revenue;
  let app;

  const pack = JSON.parse(readFileSync(new URL('../../../packs/b2b-core.crm.json', import.meta.url), 'utf8'));

  const headersFor = (orgId, actorId = 'usr_founder', role = 'admin') => ({
    authorization: `Bearer ${APP_TOKEN}`,
    'content-type': 'application/json',
    'x-archway-org-id': orgId,
    'x-archway-actor-id': actorId,
    'x-archway-role': role,
  });

  const api = async (method, urlPath, body, orgId, actorId = 'usr_founder', role = 'admin') => {
    const res = await app.fetch(
      new Request(`http://local${urlPath}`, {
        method,
        headers: headersFor(orgId, actorId, role),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  };

  const provisionOrg = async (prefix) => {
    const orgId = `org_r9_${prefix}_${randomBytes(3).toString('hex')}`;
    const res = await api('PUT', '/v1/config', { pack, dryRun: false }, orgId);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return orgId;
  };

  before(async () => {
    dbName = `crm_r9_w10b_${randomBytes(4).toString('hex')}`;
    appRole = `crm_r9_app_${randomBytes(4).toString('hex')}`;
    appPass = `r9_${randomBytes(16).toString('hex')}`;
    serverPool = createCrmPool(ADMIN_URL, { max: 2, pipeline: false });
    serverPool.on('error', () => {});
    await serverPool.query(`CREATE DATABASE ${dbName}`);

    const adminDbUrl = new URL(ADMIN_URL);
    adminDbUrl.pathname = `/${dbName}`;
    adminPool = createCrmPool(adminDbUrl.toString(), { max: 4, pipeline: false });
    adminPool.on('error', () => {});
    await applyCrmMigrations(adminPool, { appRole, appPassword: appPass });
    await adminPool.end().catch(() => {});
    adminPool = null;

    const appDbUrl = new URL(adminDbUrl.toString());
    appDbUrl.username = appRole;
    appDbUrl.password = appPass;
    appPool = createCrmPool(appDbUrl.toString(), { max: 8, pipeline: false });
    appPool.on('error', () => {});

    repo = new CrmRepository(appPool);
    revenue = new CrmRevenueRepository(appPool);

    const created = createCrmApp({
      repo,
      mailTransport: new SandboxMailTransport(),
      mailFrom: 'sales@archway.test',
      replyToDomain: 'reply.archway.test',
      replySigningSecret: 'r9_test_reply_signing_secret_32_bytes_min',
      portalSigningSecret: 'r9_test_portal_signing_secret_32_bytes_min',
      auth: { standaloneToken: APP_TOKEN, defaultOrgId: 'org_r9_default' },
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

  it('P0-3 Live PG: 45 open deals (40 x $100 + 4 x $250 + 1 x $100,000 on page 2) aggregate to exact $105,000, 45 deals, largest $100,000', async () => {
    const orgId = await provisionOrg('p45');

    // Insert the $100,000 deal FIRST with an older updated_at so it falls onto page 2 beyond limit=40!
    let megaDealId;
    await withOrgTx(appPool, orgId, async (client) => {
      const mega = await client.query(
        `INSERT INTO public.crm_deals
           (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, owner_id, created_at, updated_at)
         VALUES ($1, 'Page-2 Enterprise Mega Deal', 'sales', 'proposal', 'open', 10000000, 'USD', 5000, 'usr_founder', now() - interval '10 days', now() - interval '10 days')
         RETURNING id`,
        [orgId],
      );
      megaDealId = mega.rows[0].id;

      await client.query(
        `INSERT INTO public.crm_deals
           (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, owner_id, created_at, updated_at)
         SELECT $1, 'Small Deal ' || i, 'sales', 'qualification', 'open', 10000, 'USD', 2500, 'usr_founder', now() - ((50 - i) || ' minutes')::interval, now() - ((50 - i) || ' minutes')::interval
         FROM generate_series(1, 40) AS i`,
        [orgId],
      );

      await client.query(
        `INSERT INTO public.crm_deals
           (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, owner_id, created_at, updated_at)
         SELECT $1, 'Mid Deal ' || i, 'sales', 'negotiation', 'open', 25000, 'USD', 7500, 'usr_founder', now() - ((5 - i) || ' seconds')::interval, now() - ((5 - i) || ' seconds')::interval
         FROM generate_series(1, 4) AS i`,
        [orgId],
      );
    });

    // Verify directly that the SQL summary sees all 45 deals
    const summary = await revenue.getAuthoritativePipelineSummary({ orgId, actorId: 'usr_founder' });
    assert.equal(summary.completeness.authoritative, true);
    assert.equal(summary.openDealCount, 45);
    assert.equal(summary.byCurrency.length, 1);
    assert.equal(summary.byCurrency[0].total_cents, 10_500_000); // $105,000
    assert.equal(summary.byCurrency[0].max_deal_cents, 10_000_000);
    assert.equal(summary.byCurrency[0].max_deal_id, megaDealId);

    // Hit Ask v1 endpoint
    const v1 = await api('POST', '/v1/agent/ask', { question: 'What is our total open pipeline and largest deal?' }, orgId);
    assert.equal(v1.status, 200, JSON.stringify(v1.json));
    assert.match(v1.json.answer_markdown, /45 open deals worth \$105,000/);
    assert.match(v1.json.answer_markdown, /Page-2 Enterprise Mega Deal.*\$100,000/);
    assert.ok(v1.json.citations.some((c) => c.id === megaDealId));
    assert.ok(v1.json.pipeline_summary, 'POST /v1/agent/ask must return pipeline_summary');
    assert.equal(v1.json.pipeline_summary.openDealCount, 45);
    assert.equal(v1.json.pipeline_summary.byCurrency[0].total_cents, 10_500_000);

    // Hit Ask v2 endpoint
    const v2 = await api('POST', '/v1/agent/ask/v2', { question: 'Show open pipeline breakdown and top deals' }, orgId);
    assert.equal(v2.status, 200, JSON.stringify(v2.json));
    assert.match(v2.json.answer_markdown, /45 open deals worth \$105,000/);
    assert.match(v2.json.answer_markdown, /Page-2 Enterprise Mega Deal.*\$100,000/);
    const chart = v2.json.artifacts.find((a) => a.id === 'art_pipeline_chart');
    assert.ok(chart);
    const totalChartCents = chart.series.reduce((sum, s) => sum + s.value, 0);
    assert.equal(totalChartCents, 10_500_000);
  });

  it('P0-3 Live PG: mixed ¥25,000 JPY and $100 USD in proposal stage stay separated across Ask v1, Ask v2, and artifacts', async () => {
    const orgId = await provisionOrg('mixcur');
    await withOrgTx(appPool, orgId, async (client) => {
      await client.query(
        `INSERT INTO public.crm_deals (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, owner_id)
         VALUES
           ($1, 'Tokyo Proposal', 'sales', 'proposal', 'open', 25000, 'JPY', 5000, 'usr_founder'),
           ($1, 'Austin Proposal', 'sales', 'proposal', 'open', 10000, 'USD', 5000, 'usr_founder')`,
        [orgId],
      );
    });

    const v1 = await api('POST', '/v1/agent/ask', { question: 'Pipeline summary by stage' }, orgId);
    assert.equal(v1.status, 200, JSON.stringify(v1.json));
    assert.match(v1.json.answer_markdown, /¥25,000 \+ \$100|\$100 \+ ¥25,000/);
    assert.doesNotMatch(v1.json.answer_markdown, /\$350|¥250\b/);

    const v2 = await api('POST', '/v1/agent/ask/v2', { question: 'Show open pipeline breakdown by stage' }, orgId);
    assert.equal(v2.status, 200, JSON.stringify(v2.json));
    assert.match(v2.json.answer_markdown, /Proposal: ¥25,000 \+ \$100 \(2 deals\)|Proposal: \$100 \+ ¥25,000 \(2 deals\)/);
    assert.doesNotMatch(v2.json.answer_markdown, /\$350|¥250\b/);

    const chart = v2.json.artifacts.find((a) => a.id === 'art_pipeline_chart');
    assert.ok(chart);
    assert.deepEqual(
      chart.series.map((s) => ({ label: s.label, value: s.value, count: s.secondary_value })),
      [
        { label: 'Proposal (JPY)', value: 25_000, count: 1 },
        { label: 'Proposal (USD)', value: 10_000, count: 1 },
      ],
    );
  });

  it('P0-3 Live PG: restricted RBAC rep (row_scope=owned) sees ONLY their own deals in SQL aggregates', async () => {
    const orgId = await provisionOrg('rbac');

    // Create custom role policy restricting rep_alice to row_scope = 'owned' on deals
    const polRes = await api(
      'POST',
      '/v1/rbac/policies',
      {
        slug: 'rep_owned_only',
        name: 'Owned Deals Only',
        base_role: 'rep',
        assigned_actor_ids_json: ['rep_alice'],
        rules_json: {
          deal: {
            object_access: { read: true, create: true, update: true, delete: false },
            row_scope: 'owned',
            hidden_fields: [],
            readonly_fields: [],
          },
        },
      },
      orgId,
    );
    assert.equal(polRes.status, 201, JSON.stringify(polRes.json));

    await withOrgTx(appPool, orgId, async (client) => {
      await client.query(
        `INSERT INTO public.crm_deals (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, owner_id)
         VALUES
           ($1, 'Alice Owned Deal', 'sales', 'proposal', 'open', 50000, 'USD', 5000, 'rep_alice'),
           ($1, 'Bob Secret Mega Deal', 'sales', 'proposal', 'open', 9000000, 'USD', 5000, 'rep_bob'),
           ($1, 'Unowned Org Deal', 'sales', 'proposal', 'open', 5000000, 'USD', 5000, NULL)`,
        [orgId],
      );
    });

    const repV1 = await api('POST', '/v1/agent/ask', { question: 'What is our total open pipeline?' }, orgId, 'rep_alice', 'rep');
    assert.equal(repV1.status, 200, JSON.stringify(repV1.json));
    assert.match(repV1.json.answer_markdown, /1 open deal worth \$500/);
    assert.doesNotMatch(repV1.json.answer_markdown, /Bob Secret|Unowned|\$90,000|\$50,000|\$140,500/);

    const repV2 = await api('POST', '/v1/agent/ask/v2', { question: 'Pipeline breakdown' }, orgId, 'rep_alice', 'rep');
    assert.equal(repV2.status, 200, JSON.stringify(repV2.json));
    assert.match(repV2.json.answer_markdown, /1 open deal worth \$500/);
    assert.doesNotMatch(repV2.json.answer_markdown, /Bob Secret|Unowned|\$90,000/);
  });

  it('P0-3 Live PG: record-level visibility_scope=owner_only hides founder deals from rep across Ask v1 and Ask v2', async () => {
    const orgId = await provisionOrg('visscope');
    await withOrgTx(appPool, orgId, async (client) => {
      await client.query(
        `INSERT INTO public.crm_deals (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, owner_id, visibility_scope)
         VALUES
           ($1, 'Public Deal', 'sales', 'proposal', 'open', 50000, 'USD', 5000, 'rep_alice', 'org'),
           ($1, 'Founder Secret M&A Deal', 'sales', 'proposal', 'open', 99000000, 'USD', 5000, 'usr_founder', 'owner_only')`,
        [orgId],
      );
    });

    const repV1 = await api('POST', '/v1/agent/ask', { question: 'What is our total open pipeline?' }, orgId, 'rep_alice', 'rep');
    assert.equal(repV1.status, 200, JSON.stringify(repV1.json));
    assert.match(repV1.json.answer_markdown, /1 open deal worth \$500/);
    assert.doesNotMatch(repV1.json.answer_markdown, /Founder Secret M&A Deal|\$990,000|\$990,500/);
    assert.equal(repV1.json.pipeline_summary?.openDealCount, 1);
    assert.equal(repV1.json.pipeline_summary?.byCurrency?.[0]?.total_cents, 50_000);

    const repV2 = await api('POST', '/v1/agent/ask/v2', { question: 'Show open pipeline breakdown' }, orgId, 'rep_alice', 'rep');
    assert.equal(repV2.status, 200, JSON.stringify(repV2.json));
    assert.match(repV2.json.answer_markdown, /1 open deal worth \$500/);
    assert.doesNotMatch(repV2.json.answer_markdown, /Founder Secret M&A Deal|\$990,000|\$990,500/);
    assert.equal(repV2.json.pipeline_summary?.openDealCount, 1);
    assert.equal(repV2.json.pipeline_summary?.byCurrency?.[0]?.total_cents, 50_000);

    // Admin still sees both deals
    const adminV1 = await api('POST', '/v1/agent/ask', { question: 'What is our total open pipeline?' }, orgId, 'usr_founder', 'admin');
    assert.equal(adminV1.status, 200, JSON.stringify(adminV1.json));
    assert.match(adminV1.json.answer_markdown, /2 open deals worth \$990,500/);
  });

  it('P0-4 Live PG: quote acceptance writes through line items to crm_deal_line_items -> exact $2,400 ARR and $2,500 one-time', async () => {
    const orgId = await provisionOrg('qwt');

    // Create company and open deal
    const compRes = await api('POST', '/v1/objects/company/records', { name: 'Cascade SaaS', currency: 'USD', arr_cents: 0 }, orgId);
    assert.equal(compRes.status, 201, JSON.stringify(compRes.json));
    const companyId = compRes.json.record.id;

    const dealRes = await api(
      'POST',
      '/v1/objects/deal/records',
      {
        title: 'Cascade Platform Order',
        stage_slug: 'proposal',
        amount_cents: 380_000,
        currency: 'USD',
        company_id: companyId,
      },
      orgId,
    );
    assert.equal(dealRes.status, 201, JSON.stringify(dealRes.json));
    const dealId = dealRes.json.record.id;

    // Create quote with mixed line items: $2,500 one-time + $1,200/yr annual + $100/mo monthly
    const quoteRes = await api(
      'POST',
      `/v1/deals/${dealId}/quotes`,
      {
        title: 'Cascade Annual Order Form',
        currency: 'USD',
        recipient_email: 'cfo@cascade.test',
        line_items: [
          { name: 'Implementation Setup', sku: 'SETUP', quantity: 1, unit_price_cents: 250_000, billing_interval: 'one_time' },
          { name: 'Core Platform Annual', sku: 'CORE-YR', quantity: 1, unit_price_cents: 120_000, billing_interval: 'annual' },
          { name: 'Analytics Add-on Monthly', sku: 'ADDON-MO', quantity: 1, unit_price_cents: 10_000, billing_interval: 'monthly' },
        ],
      },
      orgId,
    );
    assert.equal(quoteRes.status, 201, JSON.stringify(quoteRes.json));
    const quoteId = quoteRes.json.quote.id;

    // Mark quote sent, issue a signed buyer portal token, and accept via public buyer acceptance route
    await withOrgTx(appPool, orgId, async (client) => {
      await client.query(`UPDATE public.crm_quotes SET status = 'sent' WHERE id = $1`, [quoteId]);
    });

    const tokRes = await api(
      'POST',
      '/v1/portals/tokens',
      { kind: 'quote_room', target_object_slug: 'quote', target_record_id: quoteId },
      orgId,
    );
    assert.equal(tokRes.status, 201, JSON.stringify(tokRes.json));
    const rawToken = tokRes.json.token;

    const acceptRes = await app.fetch(
      new Request(`http://local/v1/public/quotes/${encodeURIComponent(rawToken)}/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          signer_name: 'Elena Cho',
          signer_email: 'cfo@cascade.test',
          signer_title: 'CFO',
          mark_deal_won: true,
        }),
      }),
    );
    const acceptJson = await acceptRes.json();
    assert.equal(acceptRes.status, 200, JSON.stringify(acceptJson));
    assert.equal(acceptJson.quote.status, 'accepted');

    // Verify write-through persisted all 3 line items into crm_deal_line_items
    const dealLines = await withOrgReadQuery(
      appPool,
      orgId,
      `SELECT sku, billing_interval, unit_price_cents, quantity FROM public.crm_deal_line_items WHERE deal_id = $1 ORDER BY created_at ASC`,
      [dealId],
    );
    assert.equal(dealLines.rows.length, 3);
    assert.deepEqual(
      dealLines.rows.map((r) => ({ sku: r.sku, interval: r.billing_interval, price: Number(r.unit_price_cents) })),
      [
        { sku: 'SETUP', interval: 'one_time', price: 250_000 },
        { sku: 'CORE-YR', interval: 'annual', price: 120_000 },
        { sku: 'ADDON-MO', interval: 'monthly', price: 10_000 },
      ],
    );

    // Verify Renewal Radar computes exact $2,400/yr ARR ($1,200 + 12*$100) and $2,500 one-time
    const renewalsRes = await api('GET', '/v1/analytics/renewals', undefined, orgId);
    assert.equal(renewalsRes.status, 200, JSON.stringify(renewalsRes.json));
    assert.equal(renewalsRes.json.renewals.active_arr_cents, 240_000);
    assert.equal(renewalsRes.json.renewals.active_arr_currency, 'USD');
    assert.equal(renewalsRes.json.renewals.one_time_won_cents, 250_000);
    assert.equal(renewalsRes.json.renewals.one_time_won_currency, 'USD');
  });

  it('P0-4 Live PG: one-time deal reports $0 ARR, consecutive renewals do not double-count, and Q3/Q4 digests stay period-scoped', async () => {
    const orgId = await provisionOrg('saasarr');

    // 1. Seed a one-time $10,000 implementation deal (with one_time line item) -> $0 ARR, $10,000 one-time
    // 2. Seed two consecutive $10,000/yr wins in 2025 and 2026 for the same subscription -> $10,000 active ARR (NOT $20,000)
    await withOrgTx(appPool, orgId, async (client) => {
      const compA = await client.query(
        `INSERT INTO public.crm_companies (org_id, name, currency, arr_cents, lifecycle_stage)
         VALUES ($1, 'Services Only Co', 'USD', 0, 'customer') RETURNING id`,
        [orgId],
      );
      const implDeal = await client.query(
        `INSERT INTO public.crm_deals
           (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, company_id, close_date, won_at)
         VALUES ($1, 'Implementation Services', 'sales', 'closed_won', 'won', 1000000, 'USD', 10000, $2, '2026-08-15', '2026-08-15T12:00:00Z')
         RETURNING id`,
        [orgId, compA.rows[0].id],
      );
      await client.query(
        `INSERT INTO public.crm_deal_line_items (org_id, deal_id, name, sku, quantity, unit_price_cents, discount_bps, billing_interval)
         VALUES ($1, $2, 'Implementation Package', 'IMPL', 1, 1000000, 0, 'one_time')`,
        [orgId, implDeal.rows[0].id],
      );

      const compB = await client.query(
        `INSERT INTO public.crm_companies (org_id, name, currency, arr_cents, lifecycle_stage)
         VALUES ($1, 'Consecutive Renew Co', 'USD', 0, 'customer') RETURNING id`,
        [orgId],
      );
      const ren2025 = await client.query(
        `INSERT INTO public.crm_deals
           (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, company_id, subscription_contract_id, close_date, won_at)
         VALUES ($1, 'Annual Plan 2025', 'sales', 'closed_won', 'won', 1000000, 'USD', 10000, $2, 'sub_consec_1', '2025-02-01', '2025-02-01T12:00:00Z')
         RETURNING id`,
        [orgId, compB.rows[0].id],
      );
      const ren2026 = await client.query(
        `INSERT INTO public.crm_deals
           (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, company_id, subscription_contract_id, close_date, won_at)
         VALUES ($1, 'Annual Renewal 2026', 'sales', 'closed_won', 'won', 1000000, 'USD', 10000, $2, 'sub_consec_1', '2026-02-01', '2026-02-01T12:00:00Z')
         RETURNING id`,
        [orgId, compB.rows[0].id],
      );
      for (const id of [ren2025.rows[0].id, ren2026.rows[0].id]) {
        await client.query(
          `INSERT INTO public.crm_deal_line_items (org_id, deal_id, name, sku, quantity, unit_price_cents, discount_bps, billing_interval)
           VALUES ($1, $2, 'Annual License', 'LIC-YR', 1, 1000000, 0, 'annual')`,
          [orgId, id],
        );
      }
    });

    const renewalsRes = await api('GET', '/v1/analytics/renewals', undefined, orgId);
    assert.equal(renewalsRes.status, 200, JSON.stringify(renewalsRes.json));
    // Active ARR is ONLY the single active $10,000/yr subscription (NOT $30,000 or $20,000!)
    assert.equal(renewalsRes.json.renewals.active_arr_cents, 1_000_000);
    assert.equal(renewalsRes.json.renewals.one_time_won_cents, 1_000_000);

    // Quarterly Executive Digest: 2026-Q3 has $10,000 won (Implementation Services on 2026-08-15); 2026-Q4 has $0 won!
    const q3Digest = await api('POST', '/v1/reports/executive-digest', { quarter: '2026-Q3', currency: 'USD' }, orgId);
    assert.equal(q3Digest.status, 200, JSON.stringify(q3Digest.json));
    assert.equal(q3Digest.json.digest.currency, 'USD');
    assert.equal(q3Digest.json.digest.kpis.closed_won_cents, 1_000_000);
    assert.match(q3Digest.json.digest.headline, /2026-Q3 GTM Review: \$10,000 USD Closed Won/);

    const q4Digest = await api('POST', '/v1/reports/executive-digest', { quarter: '2026-Q4', currency: 'USD' }, orgId);
    assert.equal(q4Digest.status, 200, JSON.stringify(q4Digest.json));
    assert.equal(q4Digest.json.digest.currency, 'USD');
    assert.equal(q4Digest.json.digest.kpis.closed_won_cents, 0);
    assert.equal(q4Digest.json.digest.kpis.lifetime_closed_won_cents, 3_000_000);
    assert.match(q4Digest.json.digest.headline, /2026-Q4 GTM Review: \$0 USD Closed Won/);
    assert.doesNotMatch(q4Digest.json.digest.headline, /\$10,000|\$30,000|Currency unavailable/);

    // Also verify JPY ¥25,000 renewal in a JPY org renders ¥25,000 (never ¥250) through live PG digest
    const jpyOrgId = await provisionOrg('jpyren');
    await withOrgTx(appPool, jpyOrgId, async (client) => {
      const renewalDate = new Date(Date.now() + 15 * 86_400_000).toISOString().slice(0, 10);
      const compRes = await client.query(
        `INSERT INTO public.crm_companies (org_id, name, currency, arr_cents, lifecycle_stage, custom_fields)
         VALUES ($1, 'Shibuya Tech KK', 'JPY', 25000, 'customer', $2::jsonb)
         RETURNING id`,
        [jpyOrgId, JSON.stringify({ renewal_date: renewalDate })],
      );
      await client.query(
        `INSERT INTO public.crm_deals
           (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, company_id, close_date, won_at)
         VALUES ($1, 'Shibuya Annual Plan', 'sales', 'closed_won', 'won', 25000, 'JPY', 10000, $2, '2026-08-15', '2026-08-15T12:00:00Z')`,
        [jpyOrgId, compRes.rows[0].id],
      );
    });
    const jpyDigest = await api('POST', '/v1/reports/executive-digest', { quarter: '2026-Q4', currency: 'JPY' }, jpyOrgId);
    assert.equal(jpyDigest.status, 200, JSON.stringify(jpyDigest.json));
    assert.match(jpyDigest.json.digest.markdown, /¥25,000 ARR/);
    assert.match(jpyDigest.json.digest.markdown, /¥25,000 at risk/);
    assert.doesNotMatch(jpyDigest.json.digest.markdown, /¥250\b/);

    // Omitting explicit currency on a single-currency JPY org must still render ¥25,000 JPY Closed Won (NOT Unavailable)
    const jpyAutoQ3 = await api('POST', '/v1/reports/executive-digest', { quarter: '2026-Q3' }, jpyOrgId);
    assert.equal(jpyAutoQ3.status, 200, JSON.stringify(jpyAutoQ3.json));
    assert.equal(jpyAutoQ3.json.digest.currency, 'JPY');
    assert.equal(jpyAutoQ3.json.digest.kpis.closed_won_cents, 25_000);
    assert.equal(jpyAutoQ3.json.digest.kpis.closed_won_currency, 'JPY');
    assert.match(jpyAutoQ3.json.digest.headline, /¥25,000 JPY Closed Won/);
    assert.doesNotMatch(jpyAutoQ3.json.digest.headline, /Unavailable Closed Won|¥250\b/);
  });
});
