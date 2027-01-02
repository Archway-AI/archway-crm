import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();

const STUB_NEXT_NAV = 'stub:r7-next-navigation';
registerHooks({
  resolve: (specifier, context, next) => {
    if (specifier === 'next/navigation') {
      return { url: STUB_NEXT_NAV, format: 'commonjs', shortCircuit: true };
    }
    return next(specifier, context);
  },
  load: (url, context, next) => {
    if (url === STUB_NEXT_NAV) {
      return {
        format: 'commonjs',
        source: `
          exports.useRouter = () => ({ push() {}, refresh() {}, replace() {}, back() {} });
          exports.usePathname = () => '/governance';
          exports.useSearchParams = () => new URLSearchParams('');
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
const { NextRequest } = require('next/server');

const { CpqQuoteBuilder, customUnitCents } = require('../src/components/CpqQuoteBuilder.tsx');
const { catalogUnitMinorUnits } = require('../src/components/CatalogSettingsView.tsx');
const {
  DeliveryHealthPanel,
  formatDeliveryHealthSummary,
} = require('../src/components/DeliveryHealthPanel.tsx');
const crmProxy = require('../src/app/api/crm/[...path]/route.ts');

describe('Round 7 P0-4: CpqQuoteBuilder & CatalogSettingsView currency exponents + opt-in sync_to_deal', () => {
  it('parses and renders JPY (0-decimal) and KWD (3-decimal) amounts without 100x scaling drift', (t) => {
    // A new draft opens blank, so this test supplies the priced line it renders.
    const React = require('react');
    const useState = React.useState;
    t.mock.method(React, 'useState', (initial) => useState(
      Array.isArray(initial) && initial[0]?.key === 'line-1'
        ? [{ ...initial[0], name: 'Annual Platform Subscription', unitDollars: '12000' }]
        : initial,
    ));
    assert.equal(customUnitCents('12000', 'USD'), 1_200_000);
    assert.equal(customUnitCents('12000', 'JPY'), 12_000);
    assert.equal(customUnitCents('12000', 'KWD'), 12_000_000);
    assert.equal(customUnitCents('12.500', 'KWD'), 12_500);
    assert.equal(customUnitCents('12.5', 'JPY'), null);

    assert.equal(catalogUnitMinorUnits('12000', 'JPY'), 12_000);
    assert.equal(catalogUnitMinorUnits('12000', 'KWD'), 12_000_000);
    assert.equal(catalogUnitMinorUnits('12.5', 'JPY'), null);

    const baseProps = {
      dealId: 'deal_1',
      dealTitle: 'APAC Expansion',
      nextVersionNum: 1,
      onCreated: () => {},
      onCheckQuotes: async () => [],
      onCancel: () => {},
    };

    const jpyHtml = renderToStaticMarkup(
      createElement(CpqQuoteBuilder, { ...baseProps, defaultCurrency: 'JPY' }),
    );
    assert.match(jpyHtml, /¥12,000/);
    assert.doesNotMatch(jpyHtml, /¥1,200,000/);

    const kwdHtml = renderToStaticMarkup(
      createElement(CpqQuoteBuilder, { ...baseProps, defaultCurrency: 'KWD' }),
    );
    assert.match(kwdHtml, /KWD 12,000\.000/);
    assert.doesNotMatch(kwdHtml, /KWD 1,200\.000/);

    // Supports arbitrary valid ISO-4217 deal currencies and defaults sync_to_deal to unchecked (false)
    const bhdHtml = renderToStaticMarkup(
      createElement(CpqQuoteBuilder, { ...baseProps, defaultCurrency: 'BHD' }),
    );
    assert.match(bhdHtml, /BHD 12,000\.000/);
    assert.match(bhdHtml, /Update deal amount and currency when saving draft/);
    assert.match(bhdHtml, /aria-checked="false"|data-state="unchecked"/);
    assert.match(bhdHtml, /Saving keeps the deal amount unchanged unless checked above/);
  });
});

describe('Round 7 P0-7: DeliveryHealthPanel uncertain quote deliveries & preview proxy reconciliation', () => {
  it('surfaces uncertain initial quote deliveries with Confirm sent and Release for retry controls', async () => {
    const quoteId = '01944444-1111-7222-8333-000000000777';
    const snapshot = {
      ok: true,
      generated_at: '2027-01-01T12:00:00.000Z',
      stale_claim_ms: 300_000,
      summary: {
        awaiting_receipt_count: 0,
        unknown_outcome_count: 0,
        acknowledged_unadvanced_count: 0,
        pending_buyer_effects_count: 0,
        dead_letter_buyer_effects_count: 0,
        uncertain_quote_deliveries_count: 1,
        unhealthy_mailboxes_count: 0,
        pending_approvals_count: 0,
        consent_suppressed_people_count: 0,
        consent_stopped_cadences_count: 0,
        next_scheduled_cadence_at: null,
      },
      cadence_dispatches: [],
      buyer_effects: [],
      uncertain_quote_deliveries: [
        {
          quote_id: quoteId,
          deal_id: '01944444-1111-7222-8333-000000000700',
          deal_title: 'Osaka Rollout',
          version_num: 2,
          title: 'Osaka Annual Quote',
          status: 'draft',
          delivery_status: 'delivery_uncertain',
          recipient_email: 'buyer@osaka.example',
          total_cents: 12_000,
          currency: 'JPY',
          provider: 'ses',
          last_error: 'socket hang up after SES submit',
          last_attempt_at: '2027-01-01T11:55:00.000Z',
          ledger_action_id: 'act_777',
          rest_idempotency_key: null,
          updated_at: '2027-01-01T11:55:00.000Z',
          recommended_action: 'Check SES logs before confirming sent or releasing for retry.',
        },
      ],
      mailboxes: [],
      pending_approvals: [],
      upcoming_cadences: [],
    };

    const summary = formatDeliveryHealthSummary(snapshot);
    assert.equal(summary.hasIssues, true);
    assert.equal(summary.totalAttentionCount, 1);
    assert.equal(summary.pillClass, 'crm-pill-err');
    assert.equal(summary.metrics.find((m) => m.id === 'buyer_effects').detail, '1 uncertain quote send');

    const html = renderToStaticMarkup(createElement(DeliveryHealthPanel, { initialSnapshot: snapshot }));
    assert.match(html, /Uncertain Quote Proposal Deliveries \(1\)/);
    assert.match(html, /Quote v2: Osaka Annual Quote/);
    assert.match(html, /¥12,000/);
    assert.match(html, /Delivery uncertain/);
    assert.match(html, /Confirm sent/);
    assert.match(html, /Release for retry/);

    const confirmRes = await crmProxy.POST(
      new NextRequest(`http://localhost:3001/api/crm/ops/delivery-health/quotes/${quoteId}/confirm-sent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider_message_id: 'ses-msg-777', reason: 'Confirmed in SES CloudWatch logs' }),
      }),
      { params: Promise.resolve({ path: ['ops', 'delivery-health', 'quotes', quoteId, 'confirm-sent'] }) },
    );
    assert.equal(confirmRes.status, 200);
    const confirmJson = await confirmRes.json();
    assert.equal(confirmJson.ok, true);
    assert.equal(confirmJson.quote.delivery_status, 'provider_accepted');

    const releaseRes = await crmProxy.POST(
      new NextRequest(`http://localhost:3001/api/crm/ops/delivery-health/quotes/${quoteId}/release-for-retry`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: 'Verified no SES delivery record' }),
      }),
      { params: Promise.resolve({ path: ['ops', 'delivery-health', 'quotes', quoteId, 'release-for-retry'] }) },
    );
    assert.equal(releaseRes.status, 200);
    const releaseJson = await releaseRes.json();
    assert.equal(releaseJson.ok, true);
    assert.equal(releaseJson.quote.delivery_status, 'failed');

    const badRes = await crmProxy.POST(
      new NextRequest(`http://localhost:3001/api/crm/ops/delivery-health/quotes/${quoteId}/release-for-retry`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reason: '   ' }),
      }),
      { params: Promise.resolve({ path: ['ops', 'delivery-health', 'quotes', quoteId, 'release-for-retry'] }) },
    );
    assert.equal(badRes.status, 422);
  });
});
