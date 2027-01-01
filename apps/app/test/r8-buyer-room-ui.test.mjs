import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();

const STUB_NEXT_NAV = 'stub:r8-next-navigation';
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
          exports.usePathname = () => '/records/deal/01944444-3000-7000-8000-000000000099';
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

const { Record360View, planBuyerRoomShareAction } = require('../src/components/Record360View.tsx');
const { classifyBulkBuyerRoomOutcome } = require('../src/components/DirectoryView.tsx');

describe('Round 8 P0-1: Share Buyer Room UI guards in Record360View and DirectoryView', () => {
  it('planBuyerRoomShareAction requires an eligible open quote on deals and never emits package_preset', () => {
    const withQuote = planBuyerRoomShareAction({
      slug: 'deal',
      recordId: '01944444-3000-7000-8000-000000000001',
      title: 'Tokyo Annual Deal',
      recordStatus: 'open',
      quotes: [
        { id: '01944444-5000-7000-8000-000000000001', status: 'expired' },
        { id: '01944444-5000-7000-8000-000000000002', status: 'draft' },
      ],
    });
    assert.equal(withQuote.action, 'share_quote');
    assert.deepEqual(withQuote.body, {
      deal_id: '01944444-3000-7000-8000-000000000001',
      quote_id: '01944444-5000-7000-8000-000000000002',
      headline: 'Prepared exclusively for Tokyo Annual Deal',
    });
    assert.equal('package_preset' in withQuote.body, false);

    // Deal without any eligible quote routes user to Create draft quote flow instead of fabricating USD preset
    const withoutQuote = planBuyerRoomShareAction({
      slug: 'deal',
      recordId: '01944444-3000-7000-8000-000000000009',
      title: 'Osaka JPY Deal',
      recordStatus: 'open',
      quotes: [],
    });
    assert.equal(withoutQuote.action, 'create_draft_quote');
    assert.match(withoutQuote.notice, /Create a draft quote first/i);

    const onlySuperseded = planBuyerRoomShareAction({
      slug: 'deal',
      recordId: '01944444-3000-7000-8000-000000000010',
      title: 'Kyoto Deal',
      recordStatus: 'open',
      quotes: [{ id: '01944444-5000-7000-8000-000000000009', status: 'superseded' }],
    });
    assert.equal(onlySuperseded.action, 'create_draft_quote');

    // Closed deals (won or lost) are blocked cleanly
    for (const closedStatus of ['won', 'lost']) {
      const closedPlan = planBuyerRoomShareAction({
        slug: 'deal',
        recordId: '01944444-3000-7000-8000-000000000011',
        title: 'Closed Deal',
        recordStatus: closedStatus,
        quotes: [{ id: '01944444-5000-7000-8000-000000000011', status: 'sent' }],
      });
      assert.equal(closedPlan.action, 'blocked_closed');
      assert.match(closedPlan.notice, /already closed/i);
    }

    // Company record omits package_preset completely
    const companyPlan = planBuyerRoomShareAction({
      slug: 'company',
      recordId: '01944444-1000-7000-8000-000000000001',
      title: 'Kansai Corp',
    });
    assert.equal(companyPlan.action, 'share_company');
    assert.deepEqual(companyPlan.body, {
      company_id: '01944444-1000-7000-8000-000000000001',
      headline: 'Prepared exclusively for Kansai Corp',
    });
    assert.equal('package_preset' in companyPlan.body, false);
  });

  it('classifyBulkBuyerRoomOutcome reports actionable skip reasons for missing quotes and closed deals', () => {
    const okRes = classifyBulkBuyerRoomOutcome({
      ok: true,
      portalUrl: 'https://portals.archway.example/q/pt1.org.abc.sig',
    });
    assert.equal(okRes.url, 'https://portals.archway.example/q/pt1.org.abc.sig');

    const quoteNeeded = classifyBulkBuyerRoomOutcome({
      ok: false,
      errorCode: 'QUOTE_REQUIRED_FOR_BUYER_ROOM',
      errorMessage: 'Create a draft quote first before sharing a buyer room',
    });
    assert.equal(quoteNeeded.url, null);
    assert.match(quoteNeeded.reason ?? '', /draft quote first/i);

    const closed = classifyBulkBuyerRoomOutcome({
      ok: false,
      errorCode: 'DEAL_ALREADY_CLOSED',
      errorMessage: 'Deal is closed',
    });
    assert.equal(closed.url, null);
    assert.match(closed.reason ?? '', /already closed/i);

    const fallback = classifyBulkBuyerRoomOutcome({ ok: false });
    assert.equal(fallback.url, null);
    assert.match(fallback.reason ?? '', /Could not create/);
  });

  it('renders Record360View cleanly for a JPY ¥25,000 deal with zero quotes', () => {
    const html = renderToStaticMarkup(
      createElement(Record360View, {
        slug: 'deal',
        initialContext: {
          source: 'preview',
          object: { slug: 'deal', singular_name: 'Deal', plural_name: 'Deals', kind: 'standard', fields: [] },
          record: {
            id: '01944444-3000-7000-8000-000000000099',
            title: 'Tokyo ¥25,000 Deal',
            status: 'open',
            stage_slug: 'proposal',
            pipeline_slug: 'sales',
            amount_cents: 25_000,
            currency: 'JPY',
            owner_id: 'alice',
            created_at: '2027-01-01T00:00:00Z',
            updated_at: '2027-01-01T00:00:00Z',
          },
          links: [],
          related: { company: null, people: [], deals: [], quotes: [] },
          activities: [],
          tasks: [],
          history: [],
          memories: [],
          documents: [],
          meetingPreps: [],
          relationshipBreakdown: null,
        },
        portalsBaseUrl: 'https://portals.archway.example',
      }),
    );
    assert.match(html, /<dd>¥25,000<\/dd>/);
    assert.match(html, /Quotes<span class="aui-tab-count">0<\/span>/);
    assert.doesNotMatch(html, /\$19,788|\$250\.00/);
  });
});
