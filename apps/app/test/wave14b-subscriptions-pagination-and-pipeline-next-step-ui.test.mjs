import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const {
  SubscriptionsAndNdrPanel,
  fetchSubscriptionsPage,
  fetchSubscriptionsPanelData,
  formatScheduledRevisionNotice,
  mergeSubscriptionPages,
  shouldSkipInitialSubscriptionLoad,
} = require('../src/components/SubscriptionsAndNdrPanel.tsx');
const { deriveDealNextStep } = require('../src/components/PipelineBoard.tsx');

describe('Wave 14B UI: Scheduled subscription revisions, 51-row pagination & derived PipelineBoard next steps', () => {
  it('renders upcoming scheduled churn notice without prematurely losing current ARR', () => {
    const notice = formatScheduledRevisionNotice({
      id: 'rev_2',
      revision_num: 2,
      event_type: 'churn',
      effective_from: '2027-03-01',
      currency: 'USD',
      previous_arr_cents: 120_000,
      new_arr_cents: 0,
      delta_arr_cents: -120_000,
    });
    assert.equal(notice, 'Scheduled churn on 2027-03-01');

    const html = renderToStaticMarkup(
      createElement(SubscriptionsAndNdrPanel, {
        mode: 'org',
        initialSubscriptions: [
          {
            id: '0198c0de-0000-7000-8000-000000000101',
            company_id: '0198c0de-0000-7000-8000-000000000201',
            company_name: 'Helios Cloud',
            plan_name: 'Enterprise Annual',
            currency: 'USD',
            billing_interval: 'annual',
            status: 'active',
            current_arr_cents: 120_000,
            current_mrr_cents: 10_000,
            seat_count: 25,
            started_on: '2026-06-01',
            current_term_start: '2026-06-01',
            current_term_end: '2027-06-01',
            auto_renew: true,
            churned_on: null,
            churn_reason_code: null,
            scheduled_revision: {
              id: 'rev_2',
              revision_num: 2,
              event_type: 'churn',
              effective_from: '2027-03-01',
              currency: 'USD',
              previous_arr_cents: 120_000,
              new_arr_cents: 0,
              delta_arr_cents: -120_000,
            },
          },
        ],
        initialTotalCount: 51,
        initialNextCursor: '2027-06-01|0198c0de-0000-7000-8000-000000000101',
      }),
    );

    assert.match(html, /\$1,200/);
    assert.match(html, /Scheduled churn on 2027-03-01/);
    assert.match(html, /Showing 1 of 51 subscriptions/);
    assert.match(html, /Load more subscriptions \(50 remaining\)/);
  });

  it('paginates all 51 canonical subscriptions cleanly across pages with status filtering and zero duplicates', async () => {
    const allSubs = Array.from({ length: 51 }, (_, idx) => ({
      id: `0198c0de-0000-7000-8000-${String(idx + 1).padStart(12, '0')}`,
      company_id: `0198c0de-1000-7000-8000-${String(idx + 1).padStart(12, '0')}`,
      company_name: `Company ${idx + 1}`,
      plan_name: `Plan ${idx + 1}`,
      currency: 'USD',
      billing_interval: 'annual',
      status: idx === 50 ? 'paused' : 'active',
      current_arr_cents: 120_000,
      current_mrr_cents: 10_000,
      seat_count: 10,
      started_on: '2026-01-01',
      current_term_start: '2026-01-01',
      current_term_end: '2027-01-01',
      auto_renew: true,
      churned_on: null,
      churn_reason_code: null,
      scheduled_revision: null,
    }));

    const seenUrls = [];
    const mockFetch = async (url) => {
      const s = String(url);
      seenUrls.push(s);
      if (s.startsWith('/api/crm/analytics/saas-metrics')) {
        return new Response(
          JSON.stringify({
            ok: true,
            metrics: {
              generated_at: '2027-01-02T00:00:00.000Z',
              start_date: '2027-01-01',
              end_date: '2027-01-02',
              cohort_grain: 'quarter',
              target_currency: null,
              fx_conversion_complete: true,
              missing_fx_pairs: [],
              data_source: 'canonical_subscriptions',
              by_currency: [],
              consolidated: null,
              cohorts: [],
              consolidated_cohorts: null,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      const parsed = new URL(s, 'http://local');
      const status = parsed.searchParams.get('status') || '';
      const cursor = parsed.searchParams.get('cursor');
      const limit = Number(parsed.searchParams.get('limit') || '50');
      const filtered = status ? allSubs.filter((item) => item.status === status) : allSubs;
      const startIdx = cursor ? Number(cursor.replace('offset:', '')) : 0;
      const slice = filtered.slice(startIdx, startIdx + limit);
      const hasMore = startIdx + limit < filtered.length;
      return new Response(
        JSON.stringify({
          ok: true,
          subscriptions: slice,
          next_cursor: hasMore ? `offset:${startIdx + limit}` : null,
          has_more: hasMore,
          total_count: filtered.length,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const page1 = await fetchSubscriptionsPanelData({ mode: 'org', cohortGrain: 'quarter' }, mockFetch);
    assert.equal(page1.error, null);
    assert.equal(page1.subscriptions?.length, 50);
    assert.equal(page1.totalCount, 51);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextCursor, 'offset:50');

    const page2 = await fetchSubscriptionsPage({ cursor: page1.nextCursor, limit: 50 }, mockFetch);
    assert.equal(page2.error, null);
    assert.equal(page2.subscriptions.length, 1);
    assert.equal(page2.hasMore, false);
    assert.equal(page2.nextCursor, null);
    assert.equal(page2.totalCount, 51);

    const combined = mergeSubscriptionPages(page1.subscriptions, page2.subscriptions);
    assert.equal(combined.length, 51);
    assert.equal(new Set(combined.map((r) => r.id)).size, 51);

    // Status filter passes status query param cleanly
    const pausedPage = await fetchSubscriptionsPage({ status: 'paused', limit: 50 }, mockFetch);
    assert.equal(pausedPage.totalCount, 1);
    assert.equal(pausedPage.subscriptions[0].status, 'paused');
    assert.ok(seenUrls.some((u) => u.includes('status=paused')));
  });

  it('derives helpful PipelineBoard next steps from deal context instead of showing "No next step listed"', () => {
    // 1. Explicit next_step always wins
    assert.equal(
      deriveDealNextStep({
        custom_fields: { next_step: 'Send redlined MSA' },
        pending_quote: true,
        next_task_title: 'Call CFO',
        close_date: '2027-02-15',
      }),
      'Send redlined MSA',
    );

    // 2. Pending quote fallback
    assert.equal(
      deriveDealNextStep({
        custom_fields: {},
        pending_quote: true,
        next_task_title: 'Call CFO',
      }),
      'Follow up on quote',
    );
    assert.equal(
      deriveDealNextStep({
        custom_fields: {},
        pending_quote: true,
        pending_quote_title: 'Annual Order Form v2',
      }),
      'Follow up on quote: Annual Order Form v2',
    );

    // 3. Open task title fallback
    assert.equal(
      deriveDealNextStep({
        custom_fields: {},
        next_task_title: 'Confirm security review with Maya Chen',
        next_activity_summary: 'Discovery call recap',
        close_date: '2027-02-15',
      }),
      'Confirm security review with Maya Chen',
    );

    // 4. Next activity summary fallback
    assert.equal(
      deriveDealNextStep({
        custom_fields: {},
        next_activity_summary: 'Demo scheduled with engineering lead',
        close_date: '2027-02-15',
      }),
      'Demo scheduled with engineering lead',
    );

    // 5. Close target date fallback for open deals
    const closeDerived = deriveDealNextStep({
      status: 'open',
      custom_fields: {},
      close_date: '2027-03-15',
    });
    assert.match(closeDerived, /^Close target /);
    assert.match(closeDerived, /(?:15 Mar|Mar 15)/);

    // 6. Clean actionable default only when truly no context exists (never "No next step listed")
    const emptyDerived = deriveDealNextStep({ status: 'open', custom_fields: {} });
    assert.equal(emptyDerived, 'Schedule next step');
    assert.notEqual(emptyDerived, 'No next step listed');
  });

  it('skips only the first SSR-hydrated mount and ALWAYS re-fetches when resetting filters back to initial props', () => {
    const initialSubscriptions = [
      {
        id: '0198c0de-0000-7000-8000-000000000301',
        company_id: '0198c0de-0000-7000-8000-000000000401',
        plan_name: 'Core Annual',
        currency: 'USD',
        billing_interval: 'annual',
        status: 'active',
        current_arr_cents: 120_000,
        current_mrr_cents: 10_000,
        seat_count: 10,
        started_on: '2026-01-01',
        current_term_start: '2026-01-01',
        current_term_end: '2027-01-01',
        auto_renew: true,
        churned_on: null,
        churn_reason_code: null,
      },
    ];
    const initialMetrics = {
      generated_at: '2027-01-02T00:00:00.000Z',
      start_date: '2026-01-01',
      end_date: '2027-01-02',
      cohort_grain: 'quarter',
      target_currency: null,
      fx_conversion_complete: true,
      missing_fx_pairs: [],
      data_source: 'canonical_subscriptions',
      by_currency: [],
      consolidated: null,
      cohorts: [],
      consolidated_cohorts: null,
    };

    // Company mode: '' (mount -> skip) -> 'paused' (fetch) -> '' (All statuses reset -> MUST fetch!)
    let companyState = { initialHydrated: true };
    const companyMount = shouldSkipInitialSubscriptionLoad(companyState, {
      mode: 'company',
      initialSubscriptions,
      statusFilter: '',
      cohortGrain: 'quarter',
      targetCurrency: '',
    });
    assert.equal(companyMount.skip, true);
    assert.equal(companyMount.nextInitialHydrated, false);
    companyState = { initialHydrated: companyMount.nextInitialHydrated };

    const companyPaused = shouldSkipInitialSubscriptionLoad(companyState, {
      mode: 'company',
      initialSubscriptions,
      statusFilter: 'paused',
      cohortGrain: 'quarter',
      targetCurrency: '',
    });
    assert.equal(companyPaused.skip, false);
    companyState = { initialHydrated: companyPaused.nextInitialHydrated };

    const companyResetAll = shouldSkipInitialSubscriptionLoad(companyState, {
      mode: 'company',
      initialSubscriptions,
      statusFilter: '',
      cohortGrain: 'quarter',
      targetCurrency: '',
    });
    assert.equal(companyResetAll.skip, false, 'Resetting paused -> All statuses ("") must re-fetch');

    // Org mode: mount skips, then toggling statusFilter, cohortGrain, or targetCurrency back to initial props ALWAYS fetches
    let orgState = { initialHydrated: true };
    const orgMount = shouldSkipInitialSubscriptionLoad(orgState, {
      mode: 'org',
      initialMetrics,
      initialSubscriptions,
      statusFilter: '',
      cohortGrain: 'quarter',
      targetCurrency: '',
    });
    assert.equal(orgMount.skip, true);
    orgState = { initialHydrated: orgMount.nextInitialHydrated };

    for (const step of [
      { statusFilter: 'paused', cohortGrain: 'quarter', targetCurrency: '' },
      { statusFilter: '', cohortGrain: 'quarter', targetCurrency: '' },
      { statusFilter: '', cohortGrain: 'month', targetCurrency: '' },
      { statusFilter: '', cohortGrain: 'quarter', targetCurrency: '' },
      { statusFilter: '', cohortGrain: 'quarter', targetCurrency: 'USD' },
      { statusFilter: '', cohortGrain: 'quarter', targetCurrency: '' },
    ]) {
      const res = shouldSkipInitialSubscriptionLoad(orgState, {
        mode: 'org',
        initialMetrics,
        initialSubscriptions,
        ...step,
      });
      assert.equal(res.skip, false, `Expected re-fetch for ${JSON.stringify(step)}`);
      orgState = { initialHydrated: res.nextInitialHydrated };
    }

    // Without initial props: first mount fetches immediately
    const unhydratedMount = shouldSkipInitialSubscriptionLoad(
      { initialHydrated: false },
      {
        mode: 'org',
        initialMetrics: null,
        initialSubscriptions: null,
        statusFilter: '',
        cohortGrain: 'quarter',
        targetCurrency: '',
      },
    );
    assert.equal(unhydratedMount.skip, false);
  });
});
