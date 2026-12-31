import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const COMPONENTS_URL = new URL('../src/components/', import.meta.url).href;

const UI_DECISION = '@archwayai/ui/decision';
const uiDecisionUrl = import.meta.resolve(UI_DECISION);
const STUB_NEXT_NAV = 'stub:next/navigation';
const uiUrl = import.meta.resolve('@archwayai/ui/ui');
const STATIC_PANEL = 'stub:static-panel';

registerHooks({
  resolve: (specifier, context, next) => {
    if (specifier === '@archwayai/ui/ui') {
      return { url: STATIC_PANEL, format: 'module', shortCircuit: true };
    }
    if (specifier === UI_DECISION) return { url: uiDecisionUrl, format: 'module', shortCircuit: true };
    if (specifier === 'next/navigation') return { url: STUB_NEXT_NAV, format: 'commonjs', shortCircuit: true };
    if (context.parentURL?.startsWith(COMPONENTS_URL) && /^\.\/[\w-]+$/.test(specifier)) {
      return next('@/components/' + specifier.slice(2), context);
    }
    return next(specifier, context);
  },
  load: (url, context, next) => {
    if (url === STATIC_PANEL) {
      // SidePanel portals its form and footer only after mounting in a browser.
      return {
        format: 'module',
        source: `
          export * from ${JSON.stringify(uiUrl)};
          import { createElement, Fragment } from ${JSON.stringify(import.meta.resolve('react'))};
          export function SidePanel({ children, footer }) {
            return createElement(Fragment, null, children, footer);
          }
        `,
        shortCircuit: true,
      };
    }
    if (url === STUB_NEXT_NAV) {
      return {
        format: 'commonjs',
        source: `
          exports.useRouter = () => ({ push() {}, refresh() {}, replace() {}, back() {} });
          exports.usePathname = () => '/records/deal/42';
          exports.useSearchParams = () => new URLSearchParams(globalThis.__gtmTestSearch ?? 'tab=activity&auth=expired&state=old');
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
        const inputs = html.match(/<input\b[^>]*>/g) ?? [];
        const amount = inputs.find(input => input.includes(`-${field}"`));
        assert.ok(amount, 'missing amount input ' + field);
        if (object === contract && action === 'create') {
          assert.match(amount, /inputMode="decimal"/i);
        } else {
          assert.match(amount, / step="0\.01"/);
          assert.match(amount, / min="0"/);
        }
        if (object === contract) {
          const quantity = inputs.find(input => input.includes('-custom-quantity"'));
          assert.doesNotMatch(quantity, / (?:min|step)=/);
        }
      });
    }
  }
});

describe('Console sign-in', () => {
  const { CrmSignIn } = require('../src/components/CrmSignIn.tsx');

  it('keeps the record and tab on the sign-in button without callback parameters', () => {
    const html = renderToStaticMarkup(createElement(CrmSignIn));
    assert.match(html, />Sign in with Archway Console<\/a>/);
    const href = new URL(html.match(/href="(\/api\/auth\/sign-in[^"]+)"/)[1].replaceAll('&amp;', '&'), 'https://crm.example');
    assert.equal(href.pathname, '/api/auth/sign-in');
    assert.equal(href.searchParams.get('returnTo'), '/records/deal/42?tab=activity');
    assert.doesNotMatch(html, /OAuth 2.1 PKCE|Postgres 18 FORCE RLS|Archway Estate Workspace/);
  });

  it('explains an expired sign-in attempt in an alert', () => {
    const html = renderToStaticMarkup(createElement(CrmSignIn));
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

function renderReport(tab, initialData) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, '__gtmTestSearch');
  try {
    globalThis.__gtmTestSearch = 'tab=' + tab;
    return renderToStaticMarkup(createElement(ReportsDashboardView, { initialData }));
  } finally {
    if (previous) Object.defineProperty(globalThis, '__gtmTestSearch', previous);
    else delete globalThis.__gtmTestSearch;
  }
}

function submitButton(html) {
  const submit = html.match(/<button\b[^>]*type="submit"[^>]*>/)?.[0];
  assert.ok(submit, 'Expected an outcome submit button');
  return submit;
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
        existingCustomFields: { origin_bucket: 'newsletter_sub' },
        onClose: () => {},
      }),
    );
    assert.match(wonHtml, /Closed Won/);
    assert.match(wonHtml, /Why did we win\?/);
    assert.doesNotMatch(wonHtml, /crm-chip-toggle/);
    assert.match(wonHtml, /Newsletter signup/);
    assert.match(wonHtml, /It cannot change/);
    assert.doesNotMatch(submitButton(wonHtml), /\sdisabled=""/);

    // Backwards compatibility with PipelineBoard (omits closedOutcome after moving to a lost stage)
    const pipelineLostHtml = renderToStaticMarkup(
      createElement(DealOutcomeDialog, {
        open: true,
        dealId: 'deal_02',
        dealTitle: 'Redwood Pilot',
        defaultOutcome: 'lost',
        existingCustomFields: { origin_bucket: 'demo_or_early_access' },
        onClose: () => {},
      }),
    );
    assert.match(pipelineLostHtml, /Closed Lost/);
    assert.match(pipelineLostHtml, /Why did we lose\?/);
    assert.match(pipelineLostHtml, /Demo or early access request/);
    assert.match(pipelineLostHtml, /<textarea\b(?=[^>]*required)(?=[^>]*minlength="4")[^>]*>/i);
    assert.doesNotMatch(submitButton(pipelineLostHtml), /\sdisabled=""/);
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
    assert.match(submitButton(openHtml), /\sdisabled=""/);
    assert.doesNotMatch(openHtml, /Why did we (?:lose|win)\?/);
  });
});

describe('Record and Pipeline outcome controls', () => {
  const { DealOutcomeButton } = require('../src/components/DealOutcomeDialog.tsx');

  for (const [status, forecast_category, expected] of [
    ['open', 'pipeline', null], ['won', 'closed', 'Won'], ['lost', 'omitted', 'Lost'],
  ]) {
    it(`enforces the recorded stage for a deal with status ${status}`, () => {
      const { record } = makeDealContext({ status, forecast_category });
      const html = renderToStaticMarkup(createElement(DealOutcomeButton, { deal: record, onOpen() {} }));
      assert.match(html, /Won or lost/);
      if (!expected) {
        assert.match(html, /<button\b[^>]*\sdisabled=""/);
        assert.match(html, /Move this deal to a Closed Won or Closed Lost stage before logging outcome feedback\./);
      } else {
        assert.doesNotMatch(html, /<button\b[^>]*\sdisabled=""/);
        assert.ok(html.includes(`Log Closed ${expected} outcome feedback`));
      }
    });
  }
});

describe('Today proposal review', () => {
  const { TodayWorkspace } = require('../src/components/TodayWorkspace.tsx');

  function renderQualification(extraPayload = {}) {
    return renderToStaticMarkup(createElement(TodayWorkspace, { initialData: {
      source: 'live', generatedAt: '2026-12-25T00:00:00Z',
      summary: { openDealsCount: 0, openTasksCount: 0, pendingDecisionsCount: 1, currency: 'USD' },
      openTasks: [], pendingQuotes: [], rottingDeals: [], recentActivities: [],
      agentProposals: [{
        id: 'proposal1', person_id: 'person1', kind: 'reply_response', intent: 'inbound_lead_qualification',
        object_slug: 'person', record_id: 'person1', headline: 'Requested a demo',
        draft_reply_subject: 'Demo options', draft_reply_text: 'Would Friday work?',
        payload_json: { form_slug: 'demo', recipient_email: 'Buyer@Example.test', ...extraPayload },
      }],
    } }));
  }

  it('shows the direct form recipient in the waiting list', () => {
    const html = renderQualification();
    assert.ok(html.includes('buyer@example.test'));
    assert.match(html, /Review proposal/);
  });

  it('flags conflicting addresses before the proposal is opened', () => {
    const html = renderQualification({ from_email: 'wrong@example.test' });
    assert.match(html, /The proposal contains conflicting email addresses/);
    assert.doesNotMatch(html, /wrong@example/);
    assert.doesNotMatch(html, /Enroll in sequence|Suggested sequence|Start Sequence/);
  });
});

describe('Owner attribution', () => {
  const { TodayWorkspace } = require('../src/components/TodayWorkspace.tsx');
  const { deriveAccountGrade } = require('../src/components/AiReasoningCell.tsx');

  for (const [owner_id, owner_name, expected] of [
    ['internal_assignee_491', 'Riley Gray', 'Riley Gray'],
    ['internal_assignee_491', undefined, 'Assigned owner'],
    [null, 'Previous owner', 'Unassigned'],
  ]) {
    it(`shows ${expected} across a deal record, Today tasks and account reasoning`, () => {
      const context = makeDealContext({ owner_id, owner_name });
      const record = renderToStaticMarkup(createElement(Record360View, {
        slug: 'deal', initialContext: context,
      }));
      const today = renderToStaticMarkup(createElement(TodayWorkspace, { initialData: {
        source: 'live', generatedAt: '2026-12-25T00:00:00Z',
        summary: { openDealsCount: 1, openTasksCount: 1, pendingDecisionsCount: 0, currency: 'USD' },
        openTasks: [{ id: 'task1', title: 'Follow up', assignee_id: owner_id, assignee_name: owner_name }],
        pendingQuotes: [], rottingDeals: [], recentActivities: [],
      } }));
      const grade = deriveAccountGrade(context.record, 'deal');
      for (const html of [record, today, JSON.stringify(grade)]) {
        assert.ok(html.includes(expected));
        assert.doesNotMatch(html, /internal_assignee_491|Internal Assignee 491|Previous owner/);
      }
      if (expected === 'Riley Gray') assert.match(grade.summary, /Owned by Riley Gray\./);
      else assert.doesNotMatch(grade.summary, /Owned by/);
    });
  }

  it('treats the unassigned sentinel as an empty assignment when scoring', () => {
    const base = { title: 'Director', consent_state: 'granted' };
    assert.deepEqual(deriveAccountGrade({ ...base, owner_id: 'unassigned' }, 'person'), deriveAccountGrade(base, 'person'));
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

  it('uses distinct currencies for follow-up and single-contact values in the digest', () => {
    const html = renderToStaticMarkup(
      createElement(ExecutiveDigestCommandPills, {
        digest: {
          currency: 'EUR',
          gtm_command_center: {
            high_lane_share_pct: 8,
            top_origin_bucket: 'Incomplete attribution',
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
    assert.match(html, /Ready for follow-up<\/dt><dd>2 · \$45,000/);
    assert.doesNotMatch(html, /€45,000/);
    assert.match(html, /One contact<\/dt><dd>1 · €30,000/);
    assert.doesNotMatch(html, /Incomplete attribution/);
    assert.match(html, /Missing FX: CAD-&gt;USD/);
  });

  it('shows the renewal sample warning in the executive digest', () => {
    const warning = 'Renewal counts are partial because company or deal data exceeded the sample limit.';
    const html = renderToStaticMarkup(createElement(ExecutiveDigestCommandPills, {
      digest: { source_incomplete: true, incomplete_reason: warning, gtm_command_center: {} },
    }));
    assert.ok(html.includes(warning));
  });

  it('uses attribution currency and discloses excluded deals on the sources tab', () => {
    const html = renderReport('attribution', {
      ok: true,
      origin_buckets: {
        currency: 'GBP', missing_fx_pairs: ['CAD->GBP'],
        motion_lanes: { high_count: 1, mid_count: 1, low_count: 0, promoted_count: 0 },
        totals: { active_buckets: 1 },
        buckets: [{
          bucket: 'newsletter_sub', label: 'Newsletter signup', leads_count: 2,
          won_deals_count: 1, lost_deals_count: 1, win_rate_bps: 5000,
          won_revenue_cents: 123450, revenue_per_lead_cents: 61725,
          avg_won_days_in_motion: 5, avg_lost_days_in_motion: 3,
        }],
        recent_loss_reasons: [], calibration_alerts: [],
      },
    });
    assert.match(html, /Newsletter signup/);
    assert.match(html, /£1,234\.50/);
    assert.match(html, /£617\.25/);
    assert.match(html, /Won revenue totals exclude deals with missing exchange rates for CAD-&gt;GBP/);
  });

  it('renders lost deal currency and a missing FX warning alongside a EUR forecast', () => {
    const html = renderReport('lost', {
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
          weighted_pipeline_cents: 4_500_000,
          quota_cents: 10_000_000,
          attainment_bps: 5000,
        },
        reps: [],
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
    });
    assert.match(html, /Could come back \(USD\)/);
    assert.ok((html.match(/\$45,000/g) ?? []).length >= 2, 'Expected the total and ready window to use USD');
    assert.doesNotMatch(html, /€45,000|Currency unavailable/);
    assert.match(html, /Incomplete FX coverage\./);
    assert.match(html, /CAD-&gt;USD/);
  });
});
