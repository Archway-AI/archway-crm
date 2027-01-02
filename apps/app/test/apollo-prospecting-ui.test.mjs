import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();

const STUB_NEXT_NAV = 'stub:apollo-next-navigation';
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
          exports.usePathname = () => '/directory/person';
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

const {
  APOLLO_EMPLOYEE_BAND_OPTIONS,
  APOLLO_MAX_SEARCH_PAGES,
  APOLLO_SETUP_HREF,
  ApolloProspectWorkflow,
  buildApolloSearchPayload,
  formatProspectDisplayName,
  getApolloPaginationState,
  matchExistingCrmRecord,
  parseApolloApiError,
  resolveApolloEnrichOutcome,
  runApolloEnrichRequest,
  runApolloSearchRequest,
  summarizeApolloImportResult,
} = require('../src/components/ApolloProspectModal.tsx');
const { DirectoryView } = require('../src/components/DirectoryView.tsx');
const { DEMO_COMPANIES, DEMO_METADATA, DEMO_PEOPLE } = require('../src/lib/demo-data.ts');
const crmProxy = require('../src/app/api/crm/[...path]/route.ts');

const SAMPLE_PROSPECTS = [
  {
    apollo_id: 'ap_search_soren',
    first_name: 'Soren',
    last_name: null,
    last_name_obfuscated: 'Kj***',
    full_name: 'Soren Kj***',
    title: 'VP of Operations',
    email: null,
    email_status: 'verified',
    has_email: true,
    has_phone: true,
    enrichment_required: true,
    linkedin_url: 'https://www.linkedin.com/in/soren-kjeldsen',
    hq_region: 'Seattle, WA, United States',
    phone: null,
    company: {
      name: 'Fjord Cold Chain',
      domain: 'fjordcold.example',
      industry: 'Logistics',
      employee_count: 140,
      employee_band: '51,200',
    },
  },
  {
    apollo_id: 'ap_search_maya',
    first_name: 'Maya',
    last_name: 'Chen',
    last_name_obfuscated: null,
    full_name: 'Maya Chen',
    title: 'VP of Wholesale Buying',
    email: 'maya@example.com',
    email_status: 'verified',
    has_email: true,
    has_phone: false,
    enrichment_required: false,
    linkedin_url: null,
    hq_region: 'Portland, OR, United States',
    phone: null,
    company: {
      name: 'Northstar Roasters',
      domain: 'example.com',
      industry: 'Specialty Beverage',
      employee_count: 85,
      employee_band: '51,200',
    },
  },
];

describe('ApolloProspectModal domain helpers and request contracts', () => {
  it('builds strict Apollo search payloads without empty filters, keeps commas inside locations, and uses Apollo 10k+ band syntax', () => {
    const tenKPlus = APOLLO_EMPLOYEE_BAND_OPTIONS.find((opt) => opt.label === '10k+');
    assert.deepEqual(tenKPlus, { value: '10001,', label: '10k+' });
    assert.equal(
      APOLLO_EMPLOYEE_BAND_OPTIONS.some((opt) => opt.value === '10001+'),
      false,
    );

    const payload = buildApolloSearchPayload(
      {
        keywords: '  cold chain  ',
        titles: 'VP of Operations, Head of Sales, vp of operations',
        domains: 'https://www.FjordCold.example/about, pacificcraft.co',
        locations: 'Seattle, WA; New York, NY\nseattle, wa',
        seniorities: ['vp', 'head'],
        employeeBands: ['51,200', '10001,'],
      },
      { page: 2, perPage: 25, importToCrm: false },
    );

    assert.deepEqual(payload, {
      page: 2,
      per_page: 25,
      import_to_crm: false,
      q_keywords: 'cold chain',
      person_titles: ['VP of Operations', 'Head of Sales'],
      q_organization_domains: ['fjordcold.example', 'pacificcraft.co'],
      person_locations: ['Seattle, WA', 'New York, NY'],
      person_seniorities: ['vp', 'head'],
      organization_num_employees_ranges: ['51,200', '10001,'],
    });

    const singleCityCountry = buildApolloSearchPayload({
      keywords: '',
      titles: '',
      domains: '',
      locations: 'Seattle, United States',
      seniorities: [],
      employeeBands: [],
    });
    assert.deepEqual(singleCityCountry.person_locations, ['Seattle, United States']);

    const importPayload = buildApolloSearchPayload(
      { keywords: '', titles: '', domains: '', locations: '', seniorities: [], employeeBands: [] },
      { importToCrm: true, selectedApolloIds: ['ap_1', 'ap_2', 'ap_1'] },
    );
    assert.deepEqual(importPayload, {
      page: 1,
      per_page: 20,
      import_to_crm: true,
      selected_apollo_ids: ['ap_1', 'ap_2'],
    });
  });

  it('parses partial-enrichment 429 responses, preserves remainingPersonIds on a second non-partial 429 retry, and merges on final success', () => {
    const partialError = parseApolloApiError(429, {
      ok: false,
      error: {
        code: 'APOLLO_RATE_LIMITED',
        message: 'Apollo rate limit reached (1/2 chunks persisted; retry to enrich remaining targets without re-spending credits)',
        details: {
          partial: true,
          completed_chunks: 1,
          total_chunks: 2,
          failed_chunk_index: 1,
          credits_estimated: 3,
          credits_consumed: 1,
          enriched: 1,
          updated: 1,
          unresolved: 0,
          duplicates: 0,
          suppressed: 0,
          duplicate_conflicts: [],
          people: [
            {
              person_id: '01944444-2000-7000-8000-000000000901',
              apollo_id: 'ap_search_soren',
              status: 'enriched',
              email: 'soren@fjordcold.example',
              phone: null,
            },
          ],
          remaining_person_ids: [
            '01944444-2000-7000-8000-000000000902',
            '01944444-2000-7000-8000-000000000903',
          ],
        },
      },
    });
    assert.equal(partialError.kind, 'partial_enrich');
    assert.deepEqual(partialError.remainingPersonIds, [
      '01944444-2000-7000-8000-000000000902',
      '01944444-2000-7000-8000-000000000903',
    ]);
    assert.equal(partialError.partial.enriched, 1);

    // First attempt hits mid-batch 429
    const afterFirstPartial = resolveApolloEnrichOutcome(
      { step: 'confirm', enrichResult: null, errorState: null },
      { ok: false, error: partialError },
    );
    assert.equal(afterFirstPartial.step, 'result');
    assert.equal(afterFirstPartial.errorState?.kind, 'partial_enrich');
    assert.deepEqual(afterFirstPartial.errorState.remainingPersonIds, [
      '01944444-2000-7000-8000-000000000902',
      '01944444-2000-7000-8000-000000000903',
    ]);
    assert.match(afterFirstPartial.completedSummary ?? '', /partially completed/);
    assert.doesNotMatch(afterFirstPartial.completedSummary ?? '', /Apollo enrichment complete:/);

    // Retry attempt hits a second 429 before any chunk persists (no details.partial)
    const secondRateLimit = parseApolloApiError(429, {
      ok: false,
      error: {
        code: 'APOLLO_RATE_LIMITED',
        message: 'Apollo rate limit exceeded; retry shortly.',
      },
    });
    assert.equal(secondRateLimit.kind, 'error');

    const afterSecondRateLimit = resolveApolloEnrichOutcome(
      afterFirstPartial,
      { ok: false, error: secondRateLimit },
      afterFirstPartial.errorState.remainingPersonIds,
    );
    assert.equal(afterSecondRateLimit.step, 'result');
    assert.equal(afterSecondRateLimit.errorState?.kind, 'partial_enrich');
    assert.equal(afterSecondRateLimit.errorState.message, 'Apollo rate limit exceeded; retry shortly.');
    assert.deepEqual(afterSecondRateLimit.errorState.remainingPersonIds, [
      '01944444-2000-7000-8000-000000000902',
      '01944444-2000-7000-8000-000000000903',
    ]);
    assert.equal(afterSecondRateLimit.enrichResult?.enriched, 1);
    assert.equal(afterSecondRateLimit.completedSummary, null);

    // Final retry succeeds and merges persisted counts with previous partial chunk
    const afterFinalSuccess = resolveApolloEnrichOutcome(
      afterSecondRateLimit,
      {
        ok: true,
        data: {
          ok: true,
          confirmation_required: false,
          credits_estimated: 2,
          credits_consumed: 2,
          enriched: 2,
          updated: 2,
          unresolved: 0,
          duplicates: 0,
          suppressed: 0,
          duplicate_conflicts: [],
          people: [
            {
              person_id: '01944444-2000-7000-8000-000000000902',
              apollo_id: 'ap_search_priya',
              status: 'enriched',
              email: 'priya@example.com',
              phone: null,
            },
            {
              person_id: '01944444-2000-7000-8000-000000000903',
              apollo_id: 'ap_search_morgan',
              status: 'enriched',
              email: 'morgan@harborline.io',
              phone: null,
            },
          ],
        },
      },
      afterSecondRateLimit.errorState.remainingPersonIds,
    );
    assert.equal(afterFinalSuccess.step, 'result');
    assert.equal(afterFinalSuccess.errorState, null);
    assert.equal(afterFinalSuccess.enrichResult?.enriched, 3);
    assert.equal(afterFinalSuccess.enrichResult?.credits_consumed, 3);
    assert.equal(afterFinalSuccess.enrichResult?.people.length, 3);
    assert.match(afterFinalSuccess.completedSummary ?? '', /^Apollo enrichment complete: 3 enriched/);
  });

  it('summarizes Step 2a imported email-less records for directory refresh on early close/back', () => {
    assert.equal(
      summarizeApolloImportResult({
        companies: 0,
        people: 0,
        updated: 0,
        enrichment_required: 0,
        duplicates: 1,
        suppressed: 0,
        person_ids: [],
      }),
      null,
    );
    assert.equal(
      summarizeApolloImportResult({
        companies: 1,
        people: 2,
        updated: 0,
        enrichment_required: 2,
        duplicates: 0,
        suppressed: 0,
        person_ids: ['p1', 'p2'],
      }),
      'Imported from Apollo (0 credits spent): 2 new contacts, 1 company.',
    );
  });

  it('formats redacted prospect names and matches existing CRM records by email, apollo_id, or company domain', () => {
    assert.deepEqual(formatProspectDisplayName(SAMPLE_PROSPECTS[0]), {
      name: 'Soren Kj***',
      isRedacted: true,
    });
    assert.deepEqual(formatProspectDisplayName(SAMPLE_PROSPECTS[1]), {
      name: 'Maya Chen',
      isRedacted: false,
    });

    const personMatch = matchExistingCrmRecord(SAMPLE_PROSPECTS[1], DEMO_PEOPLE, 'person');
    assert.equal(personMatch?.kind, 'person');
    assert.equal(personMatch?.recordId, '01944444-2000-7000-8000-000000000001');
    assert.equal(matchExistingCrmRecord(SAMPLE_PROSPECTS[0], DEMO_PEOPLE, 'person'), null);

    const companyMatch = matchExistingCrmRecord(SAMPLE_PROSPECTS[1], DEMO_COMPANIES, 'company');
    assert.equal(companyMatch?.kind, 'company');
    assert.equal(companyMatch?.recordId, '01944444-1000-7000-8000-000000000001');
  });

  it('executes Step 1 search, Step 2 import + credit preview, Step 3 confirmed enrich, and handles 422 APOLLO_NOT_CONFIGURED', async () => {
    const calls = [];
    const mockFetch = async (url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      calls.push({ url, body });
      if (url === '/api/crm/enrichment/apollo/search' && body.q_keywords === 'unconfigured') {
        return new Response(
          JSON.stringify({
            ok: false,
            error: {
              code: 'APOLLO_NOT_CONFIGURED',
              message: 'Apollo is not enabled or configured for this org.',
            },
          }),
          { status: 422, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === '/api/crm/enrichment/apollo/search') {
        return new Response(
          JSON.stringify({
            ok: true,
            prospects: SAMPLE_PROSPECTS,
            pagination: { page: 1, per_page: 20, total_entries: 2, total_pages: 1 },
            ...(body.import_to_crm
              ? {
                  imported: {
                    companies: 1,
                    people: 1,
                    updated: 0,
                    enrichment_required: 1,
                    duplicates: 0,
                    suppressed: 0,
                    person_ids: ['01944444-2000-7000-8000-000000000901'],
                  },
                }
              : {}),
            credits_estimated_to_enrich: 1,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === '/api/crm/enrichment/apollo/enrich' && body.confirm_credit_spend === false) {
        return new Response(
          JSON.stringify({
            ok: true,
            confirmation_required: true,
            estimated_credits: 1,
            target_count: 1,
            skipped_suppressed: 1,
            skipped_already_enriched: 0,
            unresolved_targets: 0,
            targets: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          confirmation_required: false,
          credits_estimated: 1,
          credits_consumed: 1,
          enriched: 1,
          updated: 1,
          unresolved: 0,
          duplicates: 0,
          suppressed: 1,
          duplicate_conflicts: [],
          people: [
            {
              person_id: '01944444-2000-7000-8000-000000000901',
              apollo_id: 'ap_search_soren',
              status: 'enriched',
              email: 'soren@fjordcold.example',
              phone: null,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const unconfigured = await runApolloSearchRequest(
      { keywords: 'unconfigured', titles: '', domains: '', locations: '', seniorities: [], employeeBands: [] },
      { importToCrm: false, fetchImpl: mockFetch },
    );
    assert.equal(unconfigured.ok, false);
    assert.equal(unconfigured.error.kind, 'not_configured');

    const step1 = await runApolloSearchRequest(
      { keywords: 'cold chain', titles: '', domains: '', locations: '', seniorities: [], employeeBands: [] },
      { importToCrm: false, fetchImpl: mockFetch },
    );
    assert.equal(step1.ok, true);
    assert.equal(step1.data.prospects.length, 2);

    const step2Preview = await runApolloEnrichRequest(
      { apolloIds: ['ap_search_soren', 'ap_withdrawn'], confirmCreditSpend: false },
      mockFetch,
    );
    assert.equal(step2Preview.ok, true);
    assert.equal(step2Preview.data.confirmation_required, true);
    assert.equal(step2Preview.data.estimated_credits, 1);
    assert.equal(step2Preview.data.skipped_suppressed, 1);

    const step3Confirm = await runApolloEnrichRequest(
      { apolloIds: ['ap_search_soren', 'ap_withdrawn'], confirmCreditSpend: true },
      mockFetch,
    );
    assert.equal(step3Confirm.ok, true);
    assert.equal(step3Confirm.data.confirmation_required, false);
    assert.equal(step3Confirm.data.enriched, 1);
    assert.equal(step3Confirm.data.suppressed, 1);

    // Phone reveal must always stay false
    assert.equal(calls.at(-1).body.reveal_phone_number, false);
    assert.equal(calls.at(-1).body.confirm_credit_spend, true);
  });
});

describe('ApolloProspectWorkflow rendered UI states', () => {
  it('Step 1 renders redacted prospects, availability badges, and existing CRM match state', () => {
    const html = renderToStaticMarkup(
      createElement(ApolloProspectWorkflow, {
        activeSlug: 'person',
        existingRecords: DEMO_PEOPLE,
        onClose: () => {},
        initialState: {
          step: 'search',
          selectedApolloIds: ['ap_search_soren'],
          searchResult: {
            ok: true,
            prospects: SAMPLE_PROSPECTS,
            pagination: { page: 1, per_page: 20, total_entries: 2, total_pages: 1 },
            credits_estimated_to_enrich: 1,
          },
        },
      }),
    );

    assert.match(html, /Locations \(semicolon-separated\)/);
    assert.match(html, /placeholder="Seattle, WA; New York, NY"/);
    assert.match(html, /Search Apollo \(0 credits\)/);
    assert.match(html, /Soren Kj\*\*\*/);
    assert.match(html, /Redacted/);
    assert.match(html, /Has email/);
    assert.match(html, /Enrichment required/);
    assert.match(html, /Fjord Cold Chain/);
    assert.match(html, /Seattle, WA, United States/);
    assert.match(html, /In CRM/);
    assert.match(html, /href="\/records\/person\/01944444-2000-7000-8000-000000000001"/);
    assert.match(html, /Review &amp; estimate credits \(1 selected\)/);
  });

  it('Step 2 renders exact credit preview, suppressed count, and explicit Confirm & Enrich gate', () => {
    const html = renderToStaticMarkup(
      createElement(ApolloProspectWorkflow, {
        activeSlug: 'person',
        onClose: () => {},
        initialState: {
          step: 'confirm',
          selectedApolloIds: ['ap_search_soren', 'ap_withdrawn'],
          importSummary: {
            companies: 1,
            people: 1,
            updated: 0,
            enrichment_required: 1,
            duplicates: 0,
            suppressed: 1,
            person_ids: ['01944444-2000-7000-8000-000000000901'],
          },
          creditPreview: {
            ok: true,
            confirmation_required: true,
            estimated_credits: 2,
            target_count: 2,
            skipped_suppressed: 1,
            skipped_already_enriched: 1,
            unresolved_targets: 0,
            targets: [
              {
                person_id: '01944444-2000-7000-8000-000000000901',
                apollo_id: 'ap_search_soren',
                first_name: 'Soren',
                last_name: null,
                last_name_obfuscated: 'Kj***',
                title: 'VP of Operations',
                company_name: 'Fjord Cold Chain',
                company_domain: 'fjordcold.example',
                has_email: true,
                has_phone: true,
                needs_email: true,
                needs_phone: false,
                estimated_credits: 1,
              },
            ],
          },
        },
      }),
    );

    assert.match(html, /Estimated credits/);
    assert.match(html, /Contacts to enrich/);
    assert.match(html, /Skipped \(suppressed\)/);
    assert.match(html, /No Apollo credits have been spent yet/);
    assert.match(html, /Confirm &amp; Enrich \(2 credits\)/);
  });

  it('Step 3 renders structured breakdown (enriched, updated, unresolved, duplicates, suppressed) and contact links', () => {
    const html = renderToStaticMarkup(
      createElement(ApolloProspectWorkflow, {
        activeSlug: 'person',
        onClose: () => {},
        initialState: {
          step: 'result',
          enrichResult: {
            ok: true,
            confirmation_required: false,
            credits_estimated: 3,
            credits_consumed: 2,
            enriched: 2,
            updated: 2,
            unresolved: 1,
            duplicates: 1,
            suppressed: 1,
            duplicate_conflicts: [{ existing_person_id: '01944444-2000-7000-8000-000000000001' }],
            people: [
              {
                person_id: '01944444-2000-7000-8000-000000000901',
                apollo_id: 'ap_search_soren',
                status: 'enriched',
                email: 'soren@fjordcold.example',
                phone: null,
              },
              {
                person_id: '01944444-2000-7000-8000-000000000903',
                apollo_id: 'ap_withdrawn',
                status: 'suppressed',
                email: null,
                phone: null,
              },
            ],
          },
        },
      }),
    );

    assert.match(html, /Apollo enrichment complete: 2 enriched, 2 updated, 1 unresolved, 1 duplicate, 1 suppressed\./);
    assert.match(html, /Enriched/);
    assert.match(html, /Updated/);
    assert.match(html, /Unresolved/);
    assert.match(html, /Duplicates/);
    assert.match(html, /Suppressed/);
    assert.match(html, /Credits consumed/);
    assert.match(html, /soren@fjordcold\.example/);
    assert.match(html, /href="\/records\/person\/01944444-2000-7000-8000-000000000901"/);
  });

  it('Step 3 suppresses the green completion banner while partial_enrich retries remain', () => {
    const partialError = parseApolloApiError(429, {
      ok: false,
      error: {
        code: 'APOLLO_RATE_LIMITED',
        message: 'Apollo rate limit reached (1/2 chunks persisted).',
        details: {
          partial: true,
          credits_estimated: 3,
          credits_consumed: 1,
          enriched: 1,
          updated: 1,
          unresolved: 0,
          duplicates: 0,
          suppressed: 0,
          duplicate_conflicts: [],
          people: [
            {
              person_id: '01944444-2000-7000-8000-000000000901',
              apollo_id: 'ap_search_soren',
              status: 'enriched',
              email: 'soren@fjordcold.example',
              phone: null,
            },
          ],
          remaining_person_ids: [
            '01944444-2000-7000-8000-000000000902',
            '01944444-2000-7000-8000-000000000903',
          ],
        },
      },
    });
    assert.equal(partialError.kind, 'partial_enrich');

    const html = renderToStaticMarkup(
      createElement(ApolloProspectWorkflow, {
        activeSlug: 'person',
        onClose: () => {},
        initialState: {
          step: 'result',
          enrichResult: partialError.partial,
          errorState: partialError,
        },
      }),
    );

    assert.match(html, /Enrichment partially completed/);
    assert.match(html, /Retry remaining 2 contacts/);
    assert.match(html, /soren@fjordcold\.example/);
    assert.doesNotMatch(html, /Apollo enrichment complete:/);
  });

  it('renders clear setup guidance and link when 422 APOLLO_NOT_CONFIGURED occurs', () => {
    const err = parseApolloApiError(422, {
      ok: false,
      error: {
        code: 'APOLLO_NOT_CONFIGURED',
        message: 'Apollo is not enabled or configured for this org.',
      },
    });
    assert.equal(err.kind, 'not_configured');

    const html = renderToStaticMarkup(
      createElement(ApolloProspectWorkflow, {
        activeSlug: 'person',
        onClose: () => {},
        initialState: {
          step: 'search',
          errorState: err,
        },
      }),
    );

    assert.match(html, /Apollo is not configured for this workspace/);
    assert.match(html, /CRM_ENRICH_APOLLO_KEY/);
    assert.match(html, new RegExp(`href="${APOLLO_SETUP_HREF.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/&/g, '&amp;')}"`));
  });

  it('mounts Find prospects (Apollo) button on person and company directories, not on deal directory', () => {
    const baseProps = {
      objects: DEMO_METADATA.objects,
      lists: [],
      initialRows: [],
      initialQuery: '',
      initialChips: [],
      initialFilterAst: null,
      dataSource: 'preview',
    };

    const personHtml = renderToStaticMarkup(
      createElement(DirectoryView, { ...baseProps, activeSlug: 'person', initialRows: DEMO_PEOPLE }),
    );
    const companyHtml = renderToStaticMarkup(
      createElement(DirectoryView, { ...baseProps, activeSlug: 'company', initialRows: DEMO_COMPANIES }),
    );
    const dealHtml = renderToStaticMarkup(
      createElement(DirectoryView, { ...baseProps, activeSlug: 'deal', initialRows: [] }),
    );

    assert.match(personHtml, /id="apollo-prospect-search"/);
    assert.match(personHtml, /Find prospects \(Apollo\)/);
    assert.match(companyHtml, /id="apollo-prospect-search"/);
    assert.match(companyHtml, /Find prospects \(Apollo\)/);
    assert.doesNotMatch(dealHtml, /id="apollo-prospect-search"/);
  });
});

describe('BFF preview-mode Apollo routes (/api/crm/enrichment/apollo/*)', () => {
  it('supports zero-credit search, selected import, credit confirmation gate, and confirmed enrichment in preview mode', async (t) => {
    const prevBase = process.env.CRM_API_URL;
    const prevPreview = process.env.ARCHWAY_PREVIEW_MODE;
    t.after(() => {
      if (prevBase === undefined) delete process.env.CRM_API_URL;
      else process.env.CRM_API_URL = prevBase;
      if (prevPreview === undefined) delete process.env.ARCHWAY_PREVIEW_MODE;
      else process.env.ARCHWAY_PREVIEW_MODE = prevPreview;
    });
    delete process.env.CRM_API_URL;
    delete process.env.ARCHWAY_PREVIEW_MODE;

    // Step 1: Zero-credit discovery
    const searchRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/enrichment/apollo/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ q_keywords: 'cold', import_to_crm: false }),
      }),
      { params: Promise.resolve({ path: ['enrichment', 'apollo', 'search'] }) },
    );
    assert.equal(searchRes.status, 200);
    const searchJson = await searchRes.json();
    assert.equal(searchJson.ok, true);
    assert.equal(searchJson.previewMode, true);
    assert.equal(searchJson.imported, undefined);
    assert.ok(searchJson.prospects.some((p) => p.apollo_id === 'ap_preview_soren' && p.last_name_obfuscated === 'Kj***'));

    // Preview location matcher: "Seattle, United States" must match Seattle without matching Portland or San Francisco
    const seattleRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/enrichment/apollo/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ person_locations: ['Seattle, United States'], import_to_crm: false }),
      }),
      { params: Promise.resolve({ path: ['enrichment', 'apollo', 'search'] }) },
    );
    assert.equal(seattleRes.status, 200);
    const seattleJson = await seattleRes.json();
    assert.deepEqual(
      seattleJson.prospects.map((p) => p.apollo_id),
      ['ap_preview_soren', 'ap_preview_already'],
    );

    const multiLocRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/enrichment/apollo/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ person_locations: ['Seattle, WA', 'Portland, OR'], import_to_crm: false }),
      }),
      { params: Promise.resolve({ path: ['enrichment', 'apollo', 'search'] }) },
    );
    assert.equal(multiLocRes.status, 200);
    const multiLocJson = await multiLocRes.json();
    assert.deepEqual(
      multiLocJson.prospects.map((p) => p.apollo_id),
      ['ap_preview_soren', 'ap_preview_priya', 'ap_preview_already'],
    );

    // Step 2a: Import selected subset
    const importRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/enrichment/apollo/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          import_to_crm: true,
          selected_apollo_ids: ['ap_preview_soren', 'ap_preview_withdrawn'],
        }),
      }),
      { params: Promise.resolve({ path: ['enrichment', 'apollo', 'search'] }) },
    );
    assert.equal(importRes.status, 200);
    const importJson = await importRes.json();
    assert.equal(importJson.imported.people, 1);
    assert.equal(importJson.imported.suppressed, 1);

    // Step 2b: Credit preview MUST enforce confirmation_required: true when confirm_credit_spend is false/omitted
    const previewRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/enrichment/apollo/enrich', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          apollo_ids: ['ap_preview_soren', 'ap_preview_withdrawn', 'ap_preview_already'],
          confirm_credit_spend: false,
        }),
      }),
      { params: Promise.resolve({ path: ['enrichment', 'apollo', 'enrich'] }) },
    );
    assert.equal(previewRes.status, 200);
    const previewJson = await previewRes.json();
    assert.equal(previewJson.ok, true);
    assert.equal(previewJson.confirmation_required, true);
    assert.equal(previewJson.estimated_credits, 1);
    assert.equal(previewJson.target_count, 1);
    assert.equal(previewJson.skipped_suppressed, 1);
    assert.equal(previewJson.skipped_already_enriched, 1);

    // Phone reveal must fail closed even in preview mode
    const phoneRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/enrichment/apollo/enrich', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          apollo_ids: ['ap_preview_soren'],
          reveal_phone_number: true,
          confirm_credit_spend: true,
        }),
      }),
      { params: Promise.resolve({ path: ['enrichment', 'apollo', 'enrich'] }) },
    );
    assert.equal(phoneRes.status, 422);
    assert.equal((await phoneRes.json()).error.code, 'APOLLO_PHONE_REVEAL_UNSUPPORTED');

    // Step 3: Confirmed enrich returns structured reconciliation breakdown
    const confirmRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/enrichment/apollo/enrich', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          apollo_ids: ['ap_preview_soren', 'ap_preview_withdrawn', 'ap_unknown_999'],
          confirm_credit_spend: true,
        }),
      }),
      { params: Promise.resolve({ path: ['enrichment', 'apollo', 'enrich'] }) },
    );
    assert.equal(confirmRes.status, 200);
    const confirmJson = await confirmRes.json();
    assert.equal(confirmJson.ok, true);
    assert.equal(confirmJson.confirmation_required, false);
    assert.equal(confirmJson.enriched, 1);
    assert.equal(confirmJson.updated, 1);
    assert.equal(confirmJson.unresolved, 1);
    assert.equal(confirmJson.duplicates, 0);
    assert.equal(confirmJson.suppressed, 1);
    assert.ok(confirmJson.people.some((p) => p.apollo_id === 'ap_preview_soren' && p.email === 'soren@fjordcold.example'));
  });

  it('forwards /api/crm/enrichment/apollo/* to upstream CRM_API_URL when configured (never falls back to preview)', async (t) => {
    const prevBase = process.env.CRM_API_URL;
    const prevPreview = process.env.ARCHWAY_PREVIEW_MODE;
    const prevAllowLocal = process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL;
    t.after(() => {
      if (prevBase === undefined) delete process.env.CRM_API_URL;
      else process.env.CRM_API_URL = prevBase;
      if (prevPreview === undefined) delete process.env.ARCHWAY_PREVIEW_MODE;
      else process.env.ARCHWAY_PREVIEW_MODE = prevPreview;
      if (prevAllowLocal === undefined) delete process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL;
      else process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL = prevAllowLocal;
    });

    process.env.CRM_API_URL = 'http://127.0.0.1:4299';
    delete process.env.ARCHWAY_PREVIEW_MODE;
    process.env.ARCHWAY_CRM_ALLOW_UNAUTHENTICATED_LOCAL = '1';

    let forwardedUrl = '';
    t.mock.method(globalThis, 'fetch', async (url) => {
      forwardedUrl = String(url);
      return new Response(
        JSON.stringify({
          ok: false,
          error: { code: 'APOLLO_NOT_CONFIGURED', message: 'Configure Apollo key.' },
        }),
        { status: 422, headers: { 'content-type': 'application/json' } },
      );
    });

    const res = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/enrichment/apollo/search', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ q_keywords: 'saas' }),
      }),
      { params: Promise.resolve({ path: ['enrichment', 'apollo', 'search'] }) },
    );
    assert.equal(forwardedUrl, 'http://127.0.0.1:4299/v1/enrichment/apollo/search');
    assert.equal(res.status, 422);
    const json = await res.json();
    assert.equal(json.error.code, 'APOLLO_NOT_CONFIGURED');
    assert.equal(json.previewMode, undefined);
  });

  it('Wave 15B P1-6: aligns pagination controls with Apollo 100-page (2,000-result) cap, disables Next at page 100, and renders filter-narrowing guidance', () => {
    assert.equal(APOLLO_MAX_SEARCH_PAGES, 100);

    const uncapped = getApolloPaginationState({ page: 2, per_page: 20, total_entries: 120, total_pages: 6 });
    assert.equal(uncapped.reachablePages, 6);
    assert.equal(uncapped.isCapped, false);
    assert.equal(uncapped.canPrev, true);
    assert.equal(uncapped.canNext, true);

    const cappedMid = getApolloPaginationState({ page: 99, per_page: 20, total_entries: 10000, total_pages: 500 });
    assert.equal(cappedMid.reachablePages, 100);
    assert.equal(cappedMid.isCapped, true);
    assert.equal(cappedMid.canNext, true);
    assert.equal(cappedMid.maxReachableResults, 2000);

    const cappedEnd = getApolloPaginationState({ page: 100, per_page: 20, total_entries: 10000, total_pages: 500 });
    assert.equal(cappedEnd.currentPage, 100);
    assert.equal(cappedEnd.reachablePages, 100);
    assert.equal(cappedEnd.isCapped, true);
    assert.equal(cappedEnd.canPrev, true);
    assert.equal(cappedEnd.canNext, false, 'Next must be disabled at page 100 even when total_pages=500');

    const html = renderToStaticMarkup(
      createElement(ApolloProspectWorkflow, {
        activeSlug: 'person',
        existingRecords: [],
        onClose: () => {},
        initialState: {
          step: 'search',
          searchResult: {
            ok: true,
            prospects: [
              {
                apollo_id: 'ap_cap_1',
                first_name: 'Maya',
                last_name: 'Chen',
                title: 'VP Ops',
                has_email: true,
                has_phone: false,
                enrichment_required: true,
                company: { name: 'Northstar', domain: 'northstar.example', employee_band: '51-200' },
                hq_region: 'Seattle, WA',
              },
            ],
            pagination: { page: 100, per_page: 20, total_entries: 10000, total_pages: 500 },
            credits_estimated_to_enrich: 1,
          },
        },
      }),
    );

    assert.match(html, /Page 100 of 100/);
    assert.match(html, /100-page \/ 2,000-result cap/);
    assert.match(html, /Narrow your titles, domains, locations, seniority, or company size filters/);
    assert.match(html, /<button[^>]*disabled=""[^>]*>Next page<\/button>/);
  });
});
