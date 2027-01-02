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
  computeDefaultTermEndIso,
  fetchSubscriptionsPanelData,
  formatSaasMoney,
  formatSignedSaasMoney,
  formatRetentionBps,
} = require('../src/components/SubscriptionsAndNdrPanel.tsx');

describe('Wave 12D UI: SubscriptionsAndNdrPanel multi-currency ISO-4217 formatting, waterfall & cohort matrix', () => {
  it('formats JPY ¥25,000 (0-decimal) as ¥25,000 (never ¥250) and renders separated multi-currency KPIs + waterfall + cohort matrix', () => {
    assert.equal(formatSaasMoney(25_000, 'JPY'), '¥25,000');
    assert.notEqual(formatSaasMoney(25_000, 'JPY'), '¥250');
    assert.equal(formatSignedSaasMoney(10_000, 'JPY'), '+¥10,000');
    assert.equal(formatRetentionBps(12000), '120.0%');
    assert.equal(formatRetentionBps(null), 'Unavailable');

    const html = renderToStaticMarkup(
      createElement(SubscriptionsAndNdrPanel, {
        mode: 'org',
        initialMetrics: {
          generated_at: '2026-03-31T00:00:00.000Z',
          start_date: '2026-01-01',
          end_date: '2026-03-31',
          cohort_grain: 'quarter',
          target_currency: null,
          fx_conversion_complete: true,
          missing_fx_pairs: [],
          data_source: 'canonical_subscriptions',
          by_currency: [
            {
              currency: 'USD',
              active_subscriptions: 2,
              active_customers: 2,
              active_arr_cents: 24_000_000,
              active_mrr_cents: 2_000_000,
              arpa_cents: 12_000_000,
              beginning_arr_cents: 20_000_000,
              new_arr_cents: 0,
              expansion_arr_cents: 6_000_000,
              reactivation_arr_cents: 0,
              contraction_arr_cents: 2_000_000,
              churn_arr_cents: 0,
              net_new_arr_cents: 4_000_000,
              ending_arr_cents: 24_000_000,
              cohort_starting_arr_cents: 20_000_000,
              cohort_ending_arr_cents: 24_000_000,
              ndr_bps: 12000,
              grr_bps: 9000,
              logo_retention_bps: 10000,
              unavailable_reason: null,
              recurring_bookings_cents: 6_000_000,
              one_time_bookings_cents: 250_000,
            },
            {
              currency: 'JPY',
              active_subscriptions: 1,
              active_customers: 1,
              active_arr_cents: 25_000,
              active_mrr_cents: 2_083,
              arpa_cents: 25_000,
              beginning_arr_cents: 25_000,
              new_arr_cents: 0,
              expansion_arr_cents: 0,
              reactivation_arr_cents: 0,
              contraction_arr_cents: 0,
              churn_arr_cents: 0,
              net_new_arr_cents: 0,
              ending_arr_cents: 25_000,
              cohort_starting_arr_cents: 25_000,
              cohort_ending_arr_cents: 25_000,
              ndr_bps: 10000,
              grr_bps: 10000,
              logo_retention_bps: 10000,
              unavailable_reason: null,
              recurring_bookings_cents: 25_000,
              one_time_bookings_cents: 0,
            },
          ],
          consolidated: null,
          cohorts: [
            {
              cohort_period: '2026-Q1',
              cohort_start: '2026-01-01',
              currency: 'USD',
              starting_subscriptions: 2,
              starting_customers: 2,
              starting_arr_cents: 20_000_000,
              retained_subscriptions: 2,
              retained_customers: 2,
              current_arr_cents: 24_000_000,
              logo_retention_bps: 10000,
              grr_bps: 9000,
              ndr_bps: 12000,
              periods: [
                {
                  period_index: 0,
                  period_label: '2026-Q1',
                  as_of_date: '2026-03-31',
                  retained_subscriptions: 2,
                  retained_customers: 2,
                  retained_arr_cents: 24_000_000,
                  ndr_bps: 12000,
                  grr_bps: 9000,
                },
              ],
            },
          ],
          consolidated_cohorts: null,
        },
        initialSubscriptions: [
          {
            id: '0198c0de-0000-7000-8000-000000000001',
            company_id: '0198c0de-0000-7000-8000-000000000011',
            company_name: 'Tokyo Cloud KK',
            plan_name: 'Enterprise JP',
            currency: 'JPY',
            billing_interval: 'annual',
            status: 'active',
            current_arr_cents: 25_000,
            current_mrr_cents: 2_083,
            seat_count: 10,
            started_on: '2026-01-01',
            current_term_start: '2026-01-01',
            current_term_end: '2027-01-01',
            auto_renew: true,
            churned_on: null,
            churn_reason_code: null,
          },
        ],
      }),
    );

    assert.match(html, /\$240,000/);
    assert.match(html, /120\.0%/);
    assert.match(html, /90\.0%/);
    assert.match(html, /¥25,000/);
    assert.doesNotMatch(html, /¥250\b/);
    assert.match(html, /2026-Q1/);
    assert.match(html, /Recurring \$60,000 · One-time \$2,500/);
  });

  it('renders Company 360 subscriptions table with Record Expansion / Renewal / Contraction / Churn action', () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionsAndNdrPanel, {
        mode: 'company',
        companyId: '0198c0de-0000-7000-8000-000000000011',
        companyName: 'Helios SaaS',
        defaultCurrency: 'USD',
        initialSubscriptions: [
          {
            id: '0198c0de-0000-7000-8000-000000000002',
            company_id: '0198c0de-0000-7000-8000-000000000011',
            company_name: 'Helios SaaS',
            plan_name: 'Core Platform Annual',
            currency: 'USD',
            billing_interval: 'annual',
            status: 'active',
            current_arr_cents: 240_000,
            current_mrr_cents: 20_000,
            seat_count: 25,
            started_on: '2026-01-01',
            current_term_start: '2026-01-01',
            current_term_end: '2027-01-01',
            auto_renew: true,
            churned_on: null,
            churn_reason_code: null,
          },
        ],
      }),
    );

    assert.match(html, /Core Platform Annual/);
    assert.match(html, /\$2,400/);
    assert.match(html, /Record Expansion \/ Renewal \/ Contraction \/ Churn/);
    assert.match(html, /New subscription/);
  });

  it('surfaces non-2xx HTTP errors (403/422/500/503) instead of swallowing them as empty state', async () => {
    const makeJsonRes = (status, body) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });

    // 403 RBAC denied on saas-metrics + 200 on subscriptions in org mode
    const org403 = await fetchSubscriptionsPanelData(
      { mode: 'org', cohortGrain: 'quarter' },
      async (url) => {
        if (String(url).includes('/analytics/saas-metrics')) {
          return makeJsonRes(403, {
            ok: false,
            error: {
              code: 'RBAC_OBJECT_FORBIDDEN',
              message: 'Role policy restricts access to org-wide SaaS metrics analytics',
            },
          });
        }
        return makeJsonRes(200, { ok: true, subscriptions: [] });
      },
    );
    assert.equal(org403.metrics, undefined);
    assert.equal(org403.error, 'Role policy restricts access to org-wide SaaS metrics analytics');

    // 503 service unavailable on company subscriptions endpoint
    const company503 = await fetchSubscriptionsPanelData(
      { mode: 'company', companyId: '0198c0de-0000-7000-8000-000000000011', cohortGrain: 'quarter' },
      async () =>
        makeJsonRes(503, {
          ok: false,
          error: { code: 'SERVICE_UNAVAILABLE', message: 'Database pool saturated' },
        }),
    );
    assert.equal(company503.error, 'Database pool saturated');

    // 500 non-JSON fallback includes HTTP status cleanly
    const org500 = await fetchSubscriptionsPanelData(
      { mode: 'org', cohortGrain: 'month' },
      async () => new Response('Internal Server Error', { status: 500 }),
    );
    assert.match(org500.error ?? '', /HTTP 500/);

    // Rendering with error displays visible Notice and NEVER shows misleading "No canonical subscriptions recorded yet"
    const errorHtml = renderToStaticMarkup(
      createElement(SubscriptionsAndNdrPanel, {
        mode: 'org',
        initialMetrics: null,
        initialSubscriptions: [],
        initialError: org403.error,
      }),
    );
    assert.match(errorHtml, /Role policy restricts access to org-wide SaaS metrics analytics/);
    assert.doesNotMatch(errorHtml, /No canonical subscriptions recorded yet/);
  });

  it('renders Unavailable instead of $0 when RBAC redacts ARR, ARPA, waterfall, or booking cents to null', () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionsAndNdrPanel, {
        mode: 'org',
        initialMetrics: {
          generated_at: '2026-03-31T00:00:00.000Z',
          start_date: '2026-01-01',
          end_date: '2026-03-31',
          cohort_grain: 'quarter',
          target_currency: null,
          fx_conversion_complete: true,
          missing_fx_pairs: [],
          data_source: 'canonical_subscriptions',
          by_currency: [
            {
              currency: 'USD',
              active_subscriptions: 1,
              active_customers: 1,
              active_arr_cents: null,
              active_mrr_cents: null,
              arpa_cents: null,
              beginning_arr_cents: null,
              new_arr_cents: null,
              expansion_arr_cents: null,
              reactivation_arr_cents: null,
              contraction_arr_cents: null,
              churn_arr_cents: null,
              net_new_arr_cents: null,
              ending_arr_cents: null,
              cohort_starting_arr_cents: null,
              cohort_ending_arr_cents: null,
              ndr_bps: 10000,
              grr_bps: 10000,
              logo_retention_bps: 10000,
              unavailable_reason: null,
              recurring_bookings_cents: null,
              one_time_bookings_cents: null,
            },
          ],
          consolidated: null,
          cohorts: [],
          consolidated_cohorts: null,
        },
        initialSubscriptions: [],
      }),
    );

    assert.match(html, /ARPA Unavailable/);
    assert.match(html, /Recurring Unavailable · One-time Unavailable/);
    assert.doesNotMatch(html, /\$0\b/);
    assert.doesNotMatch(html, /-\$0\b/);
  });

  it('computes interval-aware default current_term_end for monthly, quarterly, annual, and multi_year', () => {
    assert.equal(computeDefaultTermEndIso('2026-01-15', 'monthly'), '2026-02-15');
    assert.equal(computeDefaultTermEndIso('2026-01-31', 'monthly'), '2026-02-28');
    assert.equal(computeDefaultTermEndIso('2026-01-15', 'quarterly'), '2026-04-15');
    assert.equal(computeDefaultTermEndIso('2026-01-15', 'annual'), '2027-01-15');
    assert.equal(computeDefaultTermEndIso('2026-01-15', 'multi_year'), '2028-01-15');
  });

  it('Wave 15B P1-7: explicitly renders Customer Cohort NRR separately from Subscription Retention and Gross Retention (GRR)', () => {
    const html = renderToStaticMarkup(
      createElement(SubscriptionsAndNdrPanel, {
        mode: 'org',
        initialMetrics: {
          generated_at: '2026-06-30T00:00:00.000Z',
          start_date: '2026-01-01',
          end_date: '2026-06-30',
          cohort_grain: 'quarter',
          target_currency: null,
          fx_conversion_complete: true,
          missing_fx_pairs: [],
          data_source: 'canonical_subscriptions',
          by_currency: [
            {
              currency: 'USD',
              active_subscriptions: 2,
              active_customers: 1,
              active_arr_cents: 180_000,
              active_mrr_cents: 15_000,
              arpa_cents: 180_000,
              beginning_arr_cents: 120_000,
              new_arr_cents: 60_000,
              expansion_arr_cents: 0,
              reactivation_arr_cents: 0,
              contraction_arr_cents: 0,
              churn_arr_cents: 0,
              net_new_arr_cents: 60_000,
              ending_arr_cents: 180_000,
              cohort_starting_arr_cents: 120_000,
              cohort_ending_arr_cents: 180_000,
              customer_cohort_ending_arr_cents: 180_000,
              subscription_cohort_ending_arr_cents: 120_000,
              ndr_bps: 15000,
              grr_bps: 10000,
              customer_cohort_nrr_bps: 15000,
              customer_cohort_nrr_pct: 150,
              subscription_cohort_retention_bps: 10000,
              subscription_cohort_retention_pct: 100,
              gross_retention_pct: 100,
              logo_retention_bps: 10000,
              unavailable_reason: null,
              recurring_bookings_cents: 180_000,
              one_time_bookings_cents: 0,
            },
          ],
          consolidated: null,
          cohorts: [],
          consolidated_cohorts: null,
        },
        initialSubscriptions: [],
      }),
    );

    assert.match(html, /Customer Cohort NRR/);
    assert.match(html, /150\.0%/);
    assert.match(html, /Subscription Retention/);
    assert.match(html, /100\.0%/);
    assert.match(html, /Gross Retention \(GRR\)/);
    assert.match(html, /All active subs of starting customers/);
    assert.match(html, /Starting subscription IDs only/);
  });
});
