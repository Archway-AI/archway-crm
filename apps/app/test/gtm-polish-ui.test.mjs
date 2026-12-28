import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const COMPONENTS_URL = new URL('../src/components/', import.meta.url).href;

const UI_DECISION = '@archwayai/ui/decision';
const uiDecisionUrl = import.meta.resolve(UI_DECISION);
const STUB_NEXT_NAV = 'stub:next/navigation';

registerHooks({
  resolve: (specifier, context, next) => {
    if (specifier === UI_DECISION) return { url: uiDecisionUrl, format: 'module', shortCircuit: true };
    if (specifier === 'next/navigation') return { url: STUB_NEXT_NAV, format: 'commonjs', shortCircuit: true };
    if (context.parentURL?.startsWith(COMPONENTS_URL) && /^\.\/[\w-]+$/.test(specifier)) {
      return next('@/components/' + specifier.slice(2), context);
    }
    return next(specifier, context);
  },
  load: (url, context, next) => {
    if (url === STUB_NEXT_NAV) {
      return {
        format: 'commonjs',
        source: `
          exports.useRouter = () => ({ push() {}, refresh() {}, replace() {}, back() {} });
          exports.usePathname = () => '/records/deal/42';
          exports.useSearchParams = () => new URLSearchParams('tab=activity&auth=expired&state=old');
        `,
        shortCircuit: true,
      };
    }
    return next(url, context);
  },
});

const require = createRequire(import.meta.url);
const { createElement } = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { DealOutcomeDialog, resolveClosedDealOutcome } = require('../src/components/DealOutcomeDialog.tsx');
const { Record360View } = require('../src/components/Record360View.tsx');
const {
  ExecutiveDigestCommandPills,
  ReportsDashboardView,
  formatMissingFxNotice,
  resolveRevivalCurrency,
} = require('../src/components/ReportsDashboardView.tsx');

describe('record currency fields', () => {
  const { CreateRecordDialog } = require('../src/components/CreateRecordDialog.tsx');
  const { EditRecordDialog } = require('../src/components/EditRecordDialog.tsx');
  const contract = {
    slug: 'contract',
    kind: 'custom',
    fields: [
      { slug: 'price', label: 'Price', field_type: 'money' },
      { slug: 'quantity', label: 'Quantity', field_type: 'number' },
    ],
  };

  for (const [object, field] of [
    [{ slug: 'deal' }, 'deal-amount'],
    [{ slug: 'company' }, 'company-arr'],
    [contract, 'custom-price'],
  ]) {
    for (const [action, dialog, props] of [
      ['create', CreateRecordDialog, { initialObjectSlug: object.slug, objects: [object] }],
      ['edit', EditRecordDialog, { slug: object.slug, objectMeta: object, record: {} }],
    ]) {
      it(`${action} ${object.slug} accepts nonnegative amounts in cents`, () => {
        const html = renderToStaticMarkup(createElement(dialog, { open: true, ...props }));
        const inputs = html.match(/<input\b[^>]*type="number"[^>]*>/g);
        const amount = inputs.find(input => input.includes(`-${field}"`));
        assert.match(amount, / step="0\.01"/);
        assert.match(amount, / min="0"/);
        if (object === contract) {
          const quantity = inputs.find(input => input.includes('-custom-quantity"'));
          assert.doesNotMatch(quantity, / (?:min|step)=/);
        }
      });
    }
  }
});

describe('Console sign-in', () => {
  const { ConsoleSignIn } = require('../src/components/ConsoleSignIn.tsx');

  it('keeps the record and tab on the sign-in button without callback parameters', () => {
    const html = renderToStaticMarkup(createElement(ConsoleSignIn));
    assert.match(html, />Sign in with Archway Console<\/a>/);
    const href = new URL(html.match(/href="([^"]+)"/)[1], 'https://crm.example');
    assert.equal(href.pathname, '/api/auth/sign-in');
    assert.equal(href.searchParams.get('returnTo'), '/records/deal/42?tab=activity');
    assert.doesNotMatch(html, /OAuth 2.1 PKCE|Postgres 18 FORCE RLS|Archway Estate Workspace/);
  });

  it('explains an expired sign-in attempt in an alert', () => {
    const html = renderToStaticMarkup(createElement(ConsoleSignIn));
    assert.match(html, /role="alert"[^>]*>Your sign-in link expired/);
  });
});

function makeDealContext(recordOverrides = {}) {
  return {
    source: 'live',
    object: { slug: 'deal', singular_name: 'Deal', plural_name: 'Deals', fields_json: [] },
    record: {
      id: 'deal_01',
      title: 'Northstar Renewal',
      stage_slug: 'proposal',
      status: 'open',
      forecast_category: 'pipeline',
      amount_cents: 4_800_000,
      currency: 'USD',
      probability_bps: 6000,
      custom_fields: {},
      ...recordOverrides,
    },
    redirectedFrom: null,
    links: [],
    related: { company: null, people: [], deals: [], quotes: [] },
    activities: [],
    tasks: [],
    history: [],
    memories: [],
    documents: [],
    meetingPreps: [],
    relationship: null,
    record_layout: null,
    relationshipBreakdown: null,
  };
}

describe('resolveClosedDealOutcome and DealOutcomeDialog', () => {
  it('mirrors server forecastOutcome for open, won, and lost deals', () => {
    assert.equal(resolveClosedDealOutcome({ status: 'open', forecast_category: 'pipeline' }), null);
    assert.equal(resolveClosedDealOutcome({ status: 'open', forecast_category: 'best_case' }), null);
    assert.equal(resolveClosedDealOutcome({ status: 'open', stage_slug: 'closed_won' }), null);
    assert.equal(resolveClosedDealOutcome({ status: 'won', forecast_category: 'closed' }), 'won');
    assert.equal(resolveClosedDealOutcome({ status: 'open', forecast_category: 'closed' }), 'won');
    assert.equal(resolveClosedDealOutcome({ status: 'lost', forecast_category: 'omitted' }), 'lost');
    assert.equal(resolveClosedDealOutcome({ status: 'lost', forecast_category: 'closed' }), 'lost');
  });

  it('locks closed outcome to stage without toggle buttons that trigger 409 mismatches', () => {
    const wonHtml = renderToStaticMarkup(
      createElement(DealOutcomeDialog, {
        open: true,
        dealId: 'deal_01',
        dealTitle: 'Northstar Rollout',
        defaultOutcome: 'won',
        closedOutcome: 'won',
        onClose: () => {},
      }),
    );
    assert.match(wonHtml, /Closed Won/);
    assert.match(wonHtml, /Why did we win\?/);
    assert.doesNotMatch(wonHtml, /crm-chip-toggle/);
    assert.doesNotMatch(wonHtml, /Save Return Stroke<\/button>.*disabled/);
    assert.match(wonHtml, /<button type="submit" class="crm-btn crm-btn-primary">/);

    // Backwards compatibility with PipelineBoard (omits closedOutcome after moving to a lost stage)
    const pipelineLostHtml = renderToStaticMarkup(
      createElement(DealOutcomeDialog, {
        open: true,
        dealId: 'deal_02',
        dealTitle: 'Redwood Pilot',
        defaultOutcome: 'lost',
        onClose: () => {},
      }),
    );
    assert.match(pipelineLostHtml, /Closed Lost/);
    assert.match(pipelineLostHtml, /Reason for loss/);
    assert.doesNotMatch(pipelineLostHtml, /crm-chip-toggle/);
  });

  it('blocks submission and explains stage requirement when opened for an open deal', () => {
    const openHtml = renderToStaticMarkup(
      createElement(DealOutcomeDialog, {
        open: true,
        dealId: 'deal_03',
        dealTitle: 'Open Opportunity',
        defaultOutcome: 'lost',
        closedOutcome: null,
        onClose: () => {},
      }),
    );
    assert.match(openHtml, /Move this deal to a Closed Won or Closed Lost stage before recording outcome feedback\./);
    assert.match(openHtml, /Open deal/);
    assert.match(openHtml, /<button type="submit" class="crm-btn crm-btn-primary" disabled="">/);
  });
});

describe('Record360View Log Outcome open-deal guard', () => {
  it('disables Log Outcome on open deals and enables it on closed won and closed lost deals', () => {
    const openHtml = renderToStaticMarkup(
      createElement(Record360View, {
        slug: 'deal',
        recordId: 'deal_01',
        initialContext: makeDealContext({ status: 'open', forecast_category: 'pipeline' }),
      }),
    );
    assert.match(
      openHtml,
      /<button[^>]*disabled=""[^>]*title="Move this deal to a Closed Won or Closed Lost stage before logging outcome feedback\."[^>]*>[^]*Log Outcome<\/button>/,
    );

    const wonHtml = renderToStaticMarkup(
      createElement(Record360View, {
        slug: 'deal',
        recordId: 'deal_01',
        initialContext: makeDealContext({ status: 'won', stage_slug: 'closed_won', forecast_category: 'closed' }),
      }),
    );
    assert.match(wonHtml, /title="Log Closed Won outcome feedback"/);
    assert.doesNotMatch(wonHtml, /disabled=""[^>]*title="Log Closed Won outcome feedback"/);

    const lostHtml = renderToStaticMarkup(
      createElement(Record360View, {
        slug: 'deal',
        recordId: 'deal_01',
        initialContext: makeDealContext({ status: 'lost', stage_slug: 'closed_lost', forecast_category: 'omitted' }),
      }),
    );
    assert.match(lostHtml, /title="Log Closed Lost outcome feedback"/);
    assert.doesNotMatch(lostHtml, /disabled=""[^>]*title="Log Closed Lost outcome feedback"/);
  });
});

describe('ReportsDashboardView revivable pipeline currency and missing FX disclosures', () => {
  it('resolves revival currency independently of forecast currency and formats missing FX pairs', () => {
    assert.equal(resolveRevivalCurrency({ revivable_pipeline_currency: 'USD' }), 'USD');
    assert.equal(resolveRevivalCurrency({ currency: 'gbp' }), 'GBP');
    assert.equal(resolveRevivalCurrency(null), 'USD');

    assert.equal(formatMissingFxNotice([]), null);
    assert.equal(formatMissingFxNotice(undefined), null);
    assert.equal(
      formatMissingFxNotice(['GBP->USD', 'CAD->USD', 'CAD->USD'], 'digest'),
      'Missing FX: CAD->USD, GBP->USD',
    );
    assert.match(
      formatMissingFxNotice(['CAD->USD'], 'revival'),
      /Revivable pipeline totals exclude closed-lost deals with missing exchange rates for CAD->USD/,
    );
  });

  it('formats Executive Digest revivable pipeline in revivable_pipeline_currency rather than EUR forecast currency', () => {
    const html = renderToStaticMarkup(
      createElement(ExecutiveDigestCommandPills, {
        digest: {
          currency: 'EUR',
          gtm_command_center: {
            high_lane_share_pct: 8,
            top_origin_bucket: null,
            revivable_pipeline_currency: 'USD',
            missing_fx_pairs: ['CAD->USD'],
            revivable_pipeline_cents: 4_500_000,
            ready_revivals: 2,
            single_threaded_deals: 1,
            threading_at_risk_cents: 3_000_000,
            dreaming_has_drift: false,
          },
        },
      }),
    );
    assert.match(html, /Revivals Ready: 2 \(\$45,000\)/);
    assert.doesNotMatch(html, /Revivals Ready: 2 \(€45,000\)/);
    assert.match(html, /Single-Threaded: 1 \(€30,000\)/);
    assert.match(html, /Missing FX: CAD-&gt;USD/);
  });

  it('renders Revival Radar currency header and missing FX warning banner alongside EUR forecast', () => {
    const html = renderToStaticMarkup(
      createElement(ReportsDashboardView, {
        initialData: {
          ok: true,
          measures: {
            deals_created: 5,
            open_pipeline_cents: 10_000_000,
            weighted_pipeline_cents: 6_000_000,
            closed_won_revenue_cents: 5_000_000,
            win_rate_bps: 4000,
            quotes_sent: 4,
            quotes_accepted: 2,
            bookings_confirmed: 3,
          },
          forecast: {
            quarter: '2026-Q4',
            currency: 'EUR',
            totals: {
              closed_won_cents: 5_000_000,
              commit_cents: 3_000_000,
              best_case_cents: 2_000_000,
              pipeline_cents: 4_000_000,
              weighted_open_cents: 4_500_000,
              quota_cents: 10_000_000,
              attainment_bps: 5000,
            },
            by_rep: [],
            missing_fx_pairs: [],
          },
          revival_radar: {
            currency: 'USD',
            missing_fx_pairs: ['CAD->USD'],
            generated_at: '2026-12-25T00:00:00.000Z',
            total_revivable_deals: 1,
            total_revivable_pipeline_cents: 4_500_000,
            counts: { ready_now: 1, next_30d: 0, next_60d: 0, next_90d: 0, later: 0 },
            items: [
              {
                deal_id: 'deal_rev_1',
                deal_title: 'Cascade Annual',
                company_id: 'comp_1',
                company_name: 'Cascade Foods',
                primary_person_id: null,
                amount_cents: 4_500_000,
                origin_bucket: 'newsletter_sub',
                origin_label: 'Newsletter signup',
                reason_for_loss: 'Budget frozen until Q1 2027',
                competitor: 'HubSpot',
                recorded_at: '2026-10-01T00:00:00.000Z',
                timing_cue: 'Q1 2027 renewal',
                timing_confidence: 'high',
                target_event_date: '2027-01-01',
                revival_date: '2026-12-20',
                days_until_revival: -5,
                window: 'ready_now',
                priority: 'high',
              },
            ],
          },
        },
      }),
    );
    assert.match(html, /Revivable Pipeline \(USD\)/);
    assert.match(html, /\$45,000/);
    assert.match(html, /Incomplete FX coverage\./);
    assert.match(html, /CAD-&gt;USD/);
  });
});
