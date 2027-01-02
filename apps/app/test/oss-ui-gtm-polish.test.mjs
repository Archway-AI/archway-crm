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
const frameUrl = import.meta.resolve('@archwayai/ui/frame');
const STATIC_PANEL = 'stub:static-panel';
const STATIC_FRAME = 'stub:static-frame';

registerHooks({
  resolve: (specifier, context, next) => {
    if (specifier === '@archwayai/ui/ui') {
      return { url: STATIC_PANEL, format: 'module', shortCircuit: true };
    }
    if (specifier === '@archwayai/ui/frame') {
      return { url: STATIC_FRAME, format: 'module', shortCircuit: true };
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
    if (url === STATIC_FRAME) {
      return {
        format: 'module',
        source: `
          export * from ${JSON.stringify(frameUrl)};
          import { createElement, Fragment } from ${JSON.stringify(import.meta.resolve('react'))};
          export function PageActions({ titleBadge, children }) {
            return createElement('div', { className: 'aui-frame__actions' }, titleBadge, children);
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
          exports.usePathname = () => globalThis.__ossPolishPathname ?? '/today';
          exports.useSearchParams = () => new URLSearchParams(globalThis.__ossPolishSearch ?? '');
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

const {
  ensureQuarterInOptions,
  getCurrentQuarter,
  getSurroundingQuarters,
  shiftQuarter,
} = require('../src/lib/quarters.ts');
const {
  buildCustomObjectValuesPatch,
  buildStandardCustomFieldsPatch,
  extractFieldSelectOptions,
  getEditableCustomFields,
  initCustomFieldStrings,
  parseCustomFieldValues,
  parseSelectOptionsCsv,
} = require('../src/lib/record-custom-fields.ts');
const {
  autoMapCsvHeaders,
  formatMigrateImportSummary,
  getCsvTargetFields,
  getUniqueCustomFields,
  resolveCsvUniqueField,
} = require('../src/lib/csv-import.ts');
const {
  applyMergedConfigPack,
  canRequireCustomField,
  mergeCustomObjectIntoPack,
  mergeFieldIntoPack,
  mergeListIntoPack,
} = require('../src/lib/config-pack-merge.ts');
const {
  assertFieldWriteAllowed,
  crmConfigPackSchema,
  resolveEffectiveRolePolicy,
} = require('@archwayai/crm-contracts');
const { CreateRecordDialog } = require('../src/components/CreateRecordDialog.tsx');
const { EditRecordDialog } = require('../src/components/EditRecordDialog.tsx');
const { Record360View } = require('../src/components/Record360View.tsx');
const { CsvImportWizardDialog } = require('../src/components/CsvImportWizardDialog.tsx');
const { validateEnrichmentDraft } = require('../src/components/EnrichmentProvidersPanel.tsx');
const { PipelineBoard, adjustCurrencyTotals } = require('../src/components/PipelineBoard.tsx');
const {
  ReportsDashboardView,
  parseBoardStages,
  parseBoardCurrencyTotals,
  detectMixedBoardCurrencies,
} = require('../src/components/ReportsDashboardView.tsx');
const { TodayWorkspace } = require('../src/components/TodayWorkspace.tsx');
const { InboxWorkspace } = require('../src/components/InboxWorkspace.tsx');
const { DirectoryView } = require('../src/components/DirectoryView.tsx');
const { GovernanceView } = require('../src/components/GovernanceView.tsx');
const { CpqQuoteBuilder } = require('../src/components/CpqQuoteBuilder.tsx');

function withSearchParams(search, pathname, fn) {
  const prevSearch = globalThis.__ossPolishSearch;
  const prevPath = globalThis.__ossPolishPathname;
  globalThis.__ossPolishSearch = search;
  globalThis.__ossPolishPathname = pathname;
  try {
    return fn();
  } finally {
    globalThis.__ossPolishSearch = prevSearch;
    globalThis.__ossPolishPathname = prevPath;
  }
}

describe('dynamic fiscal quarters', () => {
  it('computes current quarter and surrounding ±4 quarters across year boundaries', () => {
    assert.equal(getCurrentQuarter(new Date('2028-01-10T00:00:00Z')), '2028-Q1');
    assert.equal(getCurrentQuarter(new Date('2028-05-15T00:00:00Z')), '2028-Q2');
    assert.equal(getCurrentQuarter(new Date('2028-11-20T00:00:00Z')), '2028-Q4');
    assert.equal(shiftQuarter('2028-Q1', -1), '2027-Q4');
    assert.equal(shiftQuarter('2028-Q4', 1), '2029-Q1');

    const window = getSurroundingQuarters('2028-Q2', 4, 4);
    assert.deepEqual(window, [
      '2027-Q2',
      '2027-Q3',
      '2027-Q4',
      '2028-Q1',
      '2028-Q2',
      '2028-Q3',
      '2028-Q4',
      '2029-Q1',
      '2029-Q2',
    ]);

    assert.deepEqual(ensureQuarterInOptions(['2028-Q1', '2028-Q2'], '2028-Q1'), ['2028-Q1', '2028-Q2']);
    assert.deepEqual(ensureQuarterInOptions(['2028-Q1', '2028-Q2'], '2026-Q4'), ['2026-Q4', '2028-Q1', '2028-Q2']);
  });

  it('defaults ReportsDashboardView to the computed current quarter instead of hardcoded 2026-Q4', () => {
    const current = getCurrentQuarter();
    const expectedLabel = `${current.slice(-2)} ${current.slice(0, 4)}`;
    const html = renderToStaticMarkup(createElement(ReportsDashboardView, { initialData: { ok: true } }));
    assert.ok(html.includes(expectedLabel), `expected ${expectedLabel} in ReportsDashboardView`);
  });
});

describe('standard object custom fields and person phone/linkedin CRUD', () => {
  const personMeta = {
    slug: 'person',
    kind: 'standard',
    singular_name: 'Person',
    plural_name: 'People',
    fields: [
      { slug: 'first_name', label: 'First name', field_type: 'text' },
      { slug: 'persona_tier', label: 'Persona Tier', field_type: 'select', config_json: { options: ['Champion', 'Exec'] } },
      { slug: 'target_budget', label: 'Target Budget', field_type: 'money' },
      { slug: 'computed_score', label: 'Score', field_type: 'formula' },
    ],
  };

  it('extracts select options from both options and config_json, filters built-ins and parses values', () => {
    assert.deepEqual(
      extractFieldSelectOptions({ config_json: { options: ['Enterprise', 'SMB', 'Enterprise'] } }),
      [
        { value: 'Enterprise', label: 'Enterprise' },
        { value: 'SMB', label: 'SMB' },
      ],
    );
    assert.deepEqual(parseSelectOptionsCsv(' Enterprise , SMB, Mid-Market, SMB '), ['Enterprise', 'SMB', 'Mid-Market']);

    const editable = getEditableCustomFields('person', personMeta.fields);
    assert.deepEqual(
      editable.map((f) => f.slug),
      ['persona_tier', 'target_budget'],
    );

    const parsed = parseCustomFieldValues(editable, { persona_tier: 'Champion', target_budget: '1250.50' });
    assert.deepEqual(parsed, { ok: true, values: { persona_tier: 'Champion', target_budget: 125050 } });

    const cleared = parseCustomFieldValues(editable, { persona_tier: '', target_budget: '' }, { includeEmptyAsNull: true });
    assert.deepEqual(cleared, { ok: true, values: { persona_tier: null, target_budget: null } });

    const initialStrings = initCustomFieldStrings(editable, { persona_tier: 'Exec', target_budget: 50000 });
    assert.deepEqual(initialStrings, { persona_tier: 'Exec', target_budget: '500' });
  });

  it('renders phone, LinkedIn URL, and custom fields in CreateRecordDialog and EditRecordDialog', () => {
    const createHtml = renderToStaticMarkup(
      createElement(CreateRecordDialog, {
        open: true,
        initialObjectSlug: 'person',
        objects: [personMeta],
        onClose: () => {},
      }),
    );
    assert.match(createHtml, /Phone/);
    assert.match(createHtml, /LinkedIn URL/);
    assert.match(createHtml, /Persona Tier/);
    assert.match(createHtml, /Target Budget/);

    const editHtml = renderToStaticMarkup(
      createElement(EditRecordDialog, {
        open: true,
        slug: 'person',
        objectMeta: personMeta,
        record: {
          id: 'p_1',
          first_name: 'Ada',
          last_name: 'Lovelace',
          primary_email_norm: 'ada@acme.io',
          custom_fields: {
            phone: '+1 415 555 0199',
            linkedin_url: 'https://linkedin.com/in/adalovelace',
            persona_tier: 'Champion',
            target_budget: 75000,
          },
        },
        onClose: () => {},
        onSaved: () => {},
      }),
    );
    assert.ok(editHtml.includes('+1 415 555 0199'));
    assert.ok(editHtml.includes('https://linkedin.com/in/adalovelace'));
    assert.match(editHtml, /Persona Tier/);
    assert.ok(editHtml.includes('750'));
  });

  it('displays person phone, LinkedIn URL, and standard custom fields in Record360View', () => {
    const html = renderToStaticMarkup(
      createElement(Record360View, {
        slug: 'person',
        initialContext: {
          source: 'live',
          object: personMeta,
          record: {
            id: 'p_1',
            first_name: 'Ada',
            last_name: 'Lovelace',
            primary_email_norm: 'ada@acme.io',
            title: 'CTO',
            custom_fields: {
              phone: '+1 415 555 0199',
              linkedin_url: 'https://linkedin.com/in/adalovelace',
              persona_tier: 'Champion',
            },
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
        },
      }),
    );
    assert.ok(html.includes('+1 415 555 0199'));
    assert.ok(html.includes('href="https://linkedin.com/in/adalovelace"'));
    assert.match(html, /Persona Tier/);
    assert.match(html, /Champion/);
  });
});

describe('CSV import migrate formatting and custom object support', () => {
  it('formats migrate summary cleanly with zero [object Object] output', () => {
    const summary = formatMigrateImportSummary(
      { companies: 3, people: 10, deals: 2, lists: 1, listEntries: 5 },
      'company',
      15,
      ['Skipped 1 blank line', { message: 'Normalized domains' }],
    );
    assert.equal(
      summary,
      'Imported 3 companies, 10 people, 2 deals, 1 list (5 entries) from 15 rows. Skipped 1 blank line Normalized domains',
    );
    assert.doesNotMatch(summary, /\[object Object\]/);
    assert.equal(formatMigrateImportSummary(null, 'company', 1), null);
  });

  it('supports custom object target fields, unique field selection, and no-unique-field guard in CsvImportWizardDialog', () => {
    const uniqueCustomFields = [
      { slug: 'contract_code', label: 'Contract Code', is_unique: true, is_required: true },
      { slug: 'external_ref', label: 'External Ref', is_unique: true },
      { slug: 'plan_name', label: 'Plan Name', is_unique: false },
    ];
    assert.deepEqual(
      getUniqueCustomFields(uniqueCustomFields).map((f) => f.slug),
      ['contract_code', 'external_ref'],
    );
    assert.equal(resolveCsvUniqueField('company'), 'domain_norm');
    assert.equal(resolveCsvUniqueField('person'), 'primary_email_norm');
    assert.equal(resolveCsvUniqueField('deal'), 'none');
    assert.equal(resolveCsvUniqueField('deal', undefined, 'external_id'), 'external_id');
    assert.equal(resolveCsvUniqueField('subscription', uniqueCustomFields), 'contract_code');
    assert.equal(resolveCsvUniqueField('subscription', uniqueCustomFields, 'external_ref'), 'external_ref');
    assert.equal(resolveCsvUniqueField('subscription', uniqueCustomFields, 'plan_name'), 'contract_code');
    assert.equal(resolveCsvUniqueField('subscription', [{ slug: 'plan_name', label: 'Plan Name' }]), null);

    const fields = getCsvTargetFields('subscription', [{ slug: 'plan_name', label: 'Plan Name' }]);
    assert.deepEqual(
      fields.map((f) => f.slug),
      ['name', 'plan_name'],
    );
    const uniqueTargetFields = getCsvTargetFields('subscription', uniqueCustomFields, 'contract_code');
    assert.equal(
      uniqueTargetFields.find((f) => f.slug === 'contract_code')?.label,
      'Contract Code (used to match records)',
    );
    const mapped = autoMapCsvHeaders(['Display Name', 'Contract Code', 'Plan Name'], 'subscription', uniqueCustomFields);
    assert.deepEqual(mapped, {
      'Display Name': 'name',
      'Contract Code': 'contract_code',
      'Plan Name': 'plan_name',
    });

    const withUniqueHtml = renderToStaticMarkup(
      createElement(CsvImportWizardDialog, {
        open: true,
        objectSlug: 'subscription',
        objectLabel: 'Subscriptions',
        customFields: uniqueCustomFields,
        onClose: () => {},
        onImported: () => {},
      }),
    );
    assert.match(withUniqueHtml, /Import subscriptions/);
    assert.match(withUniqueHtml, /Unique field for matching/);
    assert.match(withUniqueHtml, /Contract Code \(contract_code\)/);
    assert.doesNotMatch(withUniqueHtml, /Add a unique field in Studio/);

    const withoutUniqueHtml = renderToStaticMarkup(
      createElement(CsvImportWizardDialog, {
        open: true,
        objectSlug: 'subscription',
        objectLabel: 'Subscriptions',
        customFields: [{ slug: 'plan_name', label: 'Plan Name', is_unique: false }],
        onClose: () => {},
        onImported: () => {},
      }),
    );
    assert.match(withoutUniqueHtml, /role="alert"/);
    assert.match(withoutUniqueHtml, /Add a unique field in Studio/);
    assert.match(withoutUniqueHtml, /<button\b[^>]*disabled[^>]*>Next<\/button>/);
  });
});

describe('enrichment credential ref validation', () => {
  it('requires CRM_ENRICH_ prefix for env refs while allowing connect refs', () => {
    const baseDraft = {
      auto_enrich_on_create: true,
      auto_enrich_on_capture: true,
      refresh_after_days: 30,
      provider_order: ['apollo', 'pdl', 'clearbit', 'webhook', 'live_domain', 'deterministic'],
      providers_config: {
        apollo: { enabled: true, credential_ref: 'env:APOLLO_API_KEY', endpoint_url: '' },
        pdl: { enabled: false, credential_ref: '', endpoint_url: '' },
        clearbit: { enabled: false, credential_ref: '', endpoint_url: '' },
        webhook: { enabled: false, credential_ref: '', endpoint_url: '' },
        live_domain: { enabled: true, credential_ref: '', endpoint_url: '' },
        deterministic: { enabled: true, credential_ref: '', endpoint_url: '' },
      },
      updated_at: null,
    };
    const bad = validateEnrichmentDraft(baseDraft);
    assert.match(bad ?? '', /env:CRM_ENRICH_APOLLO_KEY/);

    baseDraft.providers_config.apollo.credential_ref = 'env:CRM_ENRICH_APOLLO_KEY';
    baseDraft.providers_config.pdl.credential_ref = 'env:CRM_ENRICH_PDL_KEY';
    baseDraft.providers_config.clearbit.credential_ref = 'env:CRM_ENRICH_CLEARBIT_KEY';
    assert.equal(validateEnrichmentDraft(baseDraft), null);

    baseDraft.providers_config.apollo.credential_ref = 'connect:apollo/api';
    assert.equal(validateEnrichmentDraft(baseDraft), null);
  });
});

describe('PipelineBoard inline filters and Today auth error banner', () => {
  it('renders search input and rotting-only toggle on PipelineBoard', () => {
    const html = renderToStaticMarkup(
      createElement(PipelineBoard, {
        initialBoard: {
          source: 'preview',
          pipeline: { id: 'pip_1', slug: 'sales', name: 'Sales' },
          availablePipelines: [{ slug: 'sales', name: 'Sales', is_default: true }],
          columns: [
            {
              stage: { slug: 'proposal', name: 'Proposal', probability_bps: 6000, stage_category: 'open', rotting_days: 14 },
              dealCount: 2,
              rawCents: 200000,
              weightedCents: 120000,
              deals: [
                { id: 'd1', title: 'Acme Pro', company_name: 'Acme', stage_slug: 'proposal', status: 'open', amount_cents: 100000, currency: 'USD', is_rotting: true },
                { id: 'd2', title: 'Beta Starter', company_name: 'Beta', stage_slug: 'proposal', status: 'open', amount_cents: 100000, currency: 'USD', is_rotting: false },
              ],
            },
          ],
          totals: { dealCount: 2, rawCents: 200000, weightedCents: 120000 },
        },
      }),
    );
    assert.match(html, /aria-label="Filter deals"/);
    assert.match(html, /Rotting only \(1\)/);
  });

  it('renders server-authoritative multi-currency totals, Load more buttons, and availableOwners on paginated PipelineBoard', () => {
    const { formatTotalsByCurrency } = require('../src/lib/format.ts');
    assert.equal(
      formatTotalsByCurrency(
        {
          USD: { dealCount: 10, rawCents: 12_000_000, weightedCents: 6_000_000 },
          EUR: { dealCount: 4, rawCents: 4_500_000, weightedCents: 2_250_000 },
          JPY: { dealCount: 2, rawCents: 25_000, weightedCents: 12_500 },
        },
        'rawCents',
      ),
      '€45,000 · ¥25,000 · $120,000',
    );
    assert.equal(formatTotalsByCurrency({}, 'rawCents'), '-');

    const html = renderToStaticMarkup(
      createElement(PipelineBoard, {
        initialBoard: {
          source: 'live',
          sqlScopedAggregates: true,
          paginated: true,
          stageLimit: 1,
          sort: 'amount_desc',
          availableOwners: ['alice', 'zara'],
          pipeline: { id: 'pip_1', slug: 'sales', name: 'Sales' },
          availablePipelines: [{ slug: 'sales', name: 'Sales', is_default: true }],
          totals: {
            dealCount: 40,
            openDealCount: 35,
            rottingCount: 6,
            rawCents: null,
            weightedCents: null,
            currency: null,
            totalsByCurrency: {
              USD: { dealCount: 30, rawCents: 12_000_000, weightedCents: 6_000_000, rottingCount: 4 },
              JPY: { dealCount: 10, rawCents: 25_000, weightedCents: 12_500, rottingCount: 2 },
            },
            openTotalsByCurrency: {
              USD: { dealCount: 25, rawCents: 10_000_000, weightedCents: 5_000_000, rottingCount: 4 },
              JPY: { dealCount: 10, rawCents: 25_000, weightedCents: 12_500, rottingCount: 2 },
            },
          },
          columns: [
            {
              stage: { slug: 'proposal', name: 'Proposal', probability_bps: 5000, stage_category: 'open', rotting_days: 14 },
              dealCount: 27,
              rottingCount: 6,
              rawCents: null,
              weightedCents: null,
              totalsByCurrency: {
                USD: { dealCount: 17, rawCents: 8_000_000, weightedCents: 4_000_000, rottingCount: 4 },
                JPY: { dealCount: 10, rawCents: 25_000, weightedCents: 12_500, rottingCount: 2 },
              },
              nextCursor: 'eyJzIjoiYW1vdW50X2Rlc2MiLCJ2IjoxMDAwMDAsImlkIjoiMDAwMDAwMDAtMDAwMC00MDAwLTgwMDAtMDAwMDAwMDAwMDAxIn0',
              hasMore: true,
              deals: [
                {
                  id: 'd1',
                  title: 'Acme Pro',
                  company_name: 'Acme',
                  owner_id: 'alice',
                  stage_slug: 'proposal',
                  status: 'open',
                  amount_cents: 100000,
                  weighted_cents: 50000,
                  currency: 'USD',
                  is_rotting: true,
                },
              ],
            },
          ],
        },
      }),
    );

    assert.match(html, /35 deals/);
    assert.match(html, /¥25,000 · \$100,000/);
    assert.match(html, /Rotting only \(6\)/);
    assert.match(html, /Load more \(26 remaining\)/);
  });

  it('uses authoritative totalsByCurrency on ReportsDashboardView stage chart and detects mixed currencies past card #25', () => {
    const usdPageDeals = Array.from({ length: 25 }, (_, i) => ({
      id: `d_open_${i}`,
      title: `Open Deal ${i}`,
      status: 'open',
      amount_cents: 200_000,
      currency: 'USD',
    }));
    const wonUsdPageDeals = Array.from({ length: 25 }, (_, i) => ({
      id: `d_won_${i}`,
      title: `Won Deal ${i}`,
      status: 'won',
      amount_cents: 400_000,
      currency: 'USD',
    }));
    const paginatedBoard = {
      sqlScopedAggregates: true,
      paginated: true,
      stageLimit: 25,
      totals: {
        dealCount: 56,
        openDealCount: 30,
        rottingCount: 0,
        rawCents: null,
        weightedCents: null,
        currency: null,
        totalsByCurrency: {
          USD: { dealCount: 50, rawCents: 15_000_000, weightedCents: 12_500_000 },
          EUR: { dealCount: 5, rawCents: 2_000_000, weightedCents: 1_000_000 },
          GBP: { dealCount: 1, rawCents: 400_000, weightedCents: 400_000 },
        },
        openTotalsByCurrency: {
          USD: { dealCount: 25, rawCents: 5_000_000, weightedCents: 2_500_000 },
          EUR: { dealCount: 5, rawCents: 2_000_000, weightedCents: 1_000_000 },
        },
      },
      columns: [
        {
          stage: { slug: 'proposal', name: 'Proposal', probability_bps: 5000, stage_category: 'open' },
          dealCount: 30,
          rawCents: null,
          weightedCents: null,
          totalsByCurrency: {
            USD: { dealCount: 25, rawCents: 5_000_000, weightedCents: 2_500_000 },
            EUR: { dealCount: 5, rawCents: 2_000_000, weightedCents: 1_000_000 },
          },
          hasMore: true,
          nextCursor: 'cursor_proposal_2',
          deals: usdPageDeals,
        },
        {
          stage: { slug: 'closed_won', name: 'Closed Won', probability_bps: 10000, stage_category: 'won' },
          dealCount: 26,
          rawCents: null,
          weightedCents: null,
          totalsByCurrency: {
            USD: { dealCount: 25, rawCents: 10_000_000, weightedCents: 10_000_000 },
            GBP: { dealCount: 1, rawCents: 400_000, weightedCents: 400_000 },
          },
          hasMore: true,
          nextCursor: 'cursor_won_2',
          deals: wonUsdPageDeals,
        },
      ],
    };

    const parsedStages = parseBoardStages(paginatedBoard);
    assert.equal(parsedStages.length, 2);
    assert.equal(parsedStages[0].deal_count, 30);
    assert.deepEqual(parsedStages[0].amounts, ['€20,000 EUR', '$50,000 USD']);
    assert.deepEqual(parsedStages[1].amounts, ['£4,000 GBP', '$100,000 USD']);

    const mixed = detectMixedBoardCurrencies(parsedStages, parseBoardCurrencyTotals(paginatedBoard));
    assert.deepEqual(mixed, { mixedOpen: true, mixedWon: true });

    // Single-currency won + EUR closed_lost must NOT false-positive mixedWon
    const nonMixedWonBoard = {
      totals: {
        totalsByCurrency: {
          USD: { dealCount: 15, rawCents: 1_500_000, weightedCents: 1_000_000 },
          EUR: { dealCount: 2, rawCents: 200_000, weightedCents: 0 },
        },
        openTotalsByCurrency: {
          USD: { dealCount: 10, rawCents: 1_000_000, weightedCents: 500_000 },
        },
      },
      columns: [
        {
          stage: { slug: 'proposal', name: 'Proposal', stage_category: 'open' },
          dealCount: 10,
          totalsByCurrency: { USD: { dealCount: 10, rawCents: 1_000_000, weightedCents: 500_000 } },
          deals: [],
        },
        {
          stage: { slug: 'closed_won', name: 'Closed Won', stage_category: 'won' },
          dealCount: 5,
          totalsByCurrency: { USD: { dealCount: 5, rawCents: 500_000, weightedCents: 500_000 } },
          deals: [],
        },
        {
          stage: { slug: 'closed_lost', name: 'Closed Lost', stage_category: 'lost' },
          dealCount: 2,
          totalsByCurrency: { EUR: { dealCount: 2, rawCents: 200_000, weightedCents: 0 } },
          deals: [],
        },
      ],
    };
    assert.deepEqual(
      detectMixedBoardCurrencies(parseBoardStages(nonMixedWonBoard), parseBoardCurrencyTotals(nonMixedWonBoard)),
      { mixedOpen: false, mixedWon: false },
    );

    const html = renderToStaticMarkup(
      createElement(ReportsDashboardView, {
        initialData: {
          ok: true,
          board: paginatedBoard,
          measures: {
            open_pipeline_cents: 7_000_000,
            weighted_pipeline_cents: 3_500_000,
            closed_won_revenue_cents: 10_400_000,
            deals_created: 56,
            deals_won: 26,
            deals_lost: 0,
            win_rate_bps: 10000,
            quotes_issued: 0,
            quotes_accepted: 0,
            quote_acceptance_rate_bps: null,
            bookings_confirmed: 0,
          },
        },
      }),
    );
    assert.match(html, /Proposal.*30 deals.*€20,000 EUR.*\$50,000 USD/s);
    assert.match(html, /Closed Won.*26 deals.*£4,000 GBP.*\$100,000 USD/s);
    // Open deals, Expected, and Won all trigger the multi-currency guard even though card #1-#25 were USD-only
    assert.equal((html.match(/Multiple currencies/g) ?? []).length, 3);
  });

  it('adjustCurrencyTotals skips concealed currency or amount deltas without fabricating USD', () => {
    const emptyHidden = {};
    assert.deepEqual(adjustCurrencyTotals(emptyHidden, undefined, 1, 50_000, 25_000, 0, true), {});
    assert.deepEqual(adjustCurrencyTotals(emptyHidden, '', 1, 50_000, 25_000, 0, true), {});
    assert.deepEqual(adjustCurrencyTotals(emptyHidden, null, 1, 50_000, 25_000, 0, true), {});
    const existing = { USD: { dealCount: 3, rawCents: 0, weightedCents: 0 } };
    assert.deepEqual(adjustCurrencyTotals(existing, 'USD', 1, 0, 0, 0, false), existing);
    const updated = adjustCurrencyTotals(existing, 'EUR', 1, 100_000, 50_000, 0, true);
    assert.deepEqual(updated, {
      USD: { dealCount: 3, rawCents: 0, weightedCents: 0 },
      EUR: { dealCount: 1, rawCents: 100_000, weightedCents: 50_000, rottingCount: 0 },
    });
  });

  it('surfaces OAuth callback ?auth= failure banners on TodayWorkspace', () => {
    const baseBriefing = {
      source: 'live',
      generatedAt: '2026-06-01T12:00:00Z',
      summary: {
        openDealsCount: 2,
        openPipelineCents: 100000,
        weightedPipelineCents: 50000,
        rottingDealsCount: 0,
        openTasksCount: 0,
        pendingProposalsCount: 0,
      },
      pendingProposals: [],
      rottingDeals: [],
      openTasks: [],
      pendingQuotes: [],
      upcomingBookings: [],
      recentActivities: [],
    };
    const expiredHtml = withSearchParams('auth=expired', '/today', () =>
      renderToStaticMarkup(createElement(TodayWorkspace, { initialData: baseBriefing })),
    );
    assert.match(expiredHtml, /role="alert"/);
    assert.match(expiredHtml, /Your sign-in link expired/);
    assert.match(expiredHtml, /Sign in again/);

    const cleanHtml = withSearchParams('', '/today', () =>
      renderToStaticMarkup(createElement(TodayWorkspace, { initialData: baseBriefing })),
    );
    assert.doesNotMatch(cleanHtml, /Sign-in did not finish/);
  });

  it('feeds persisted /v1/today onboardingCounts through TodayWorkspace to TodayOnboardingChecklist so Step 2 completes and reaches 100%', () => {
    const makeLiveToday = (onboardingCounts) => ({
      source: 'live',
      generatedAt: '2026-12-22T12:00:00Z',
      summary: {
        openDealsCount: onboardingCounts.dealCount,
        openPipelineCents: onboardingCounts.dealCount > 0 ? 500000 : 0,
        weightedPipelineCents: onboardingCounts.dealCount > 0 ? 250000 : 0,
        rottingDealsCount: 0,
        openTasksCount: onboardingCounts.taskCount,
        pendingDecisionsCount: onboardingCounts.proposalCount,
        currency: 'USD',
      },
      pendingQuotes: [],
      agentProposals: [],
      rottingDeals: [],
      openTasks: [],
      recentActivities: [],
      upcomingBookings: [],
      onboardingCounts,
    });

    const withoutCustomersHtml = withSearchParams('', '/today', () =>
      renderToStaticMarkup(
        createElement(TodayWorkspace, {
          initialData: makeLiveToday({
            mailboxCount: 1,
            agentCount: 1,
            evalRunCount: 1,
            companyCount: 0,
            personCount: 0,
            dealCount: 1,
            taskCount: 1,
            proposalCount: 1,
          }),
          organizationConnected: true,
          organizationName: 'North',
          initialShowSetup: true,
        }),
      ),
    );
    assert.match(withoutCustomersHtml, /4 of 5 done \(80%\)/);
    assert.match(withoutCustomersHtml, /Bring in your companies/);

    const completeLiveHtml = withSearchParams('', '/today', () =>
      renderToStaticMarkup(
        createElement(TodayWorkspace, {
          initialData: makeLiveToday({
            mailboxCount: 1,
            agentCount: 1,
            evalRunCount: 1,
            companyCount: 2,
            personCount: 1,
            dealCount: 1,
            taskCount: 1,
            proposalCount: 1,
          }),
          organizationConnected: true,
          organizationName: 'North',
          initialShowSetup: true,
        }),
      ),
    );
    assert.match(completeLiveHtml, /5 of 5 done \(100%\)/);
    assert.match(completeLiveHtml, /Customers ready in your CRM/);
    assert.match(completeLiveHtml, /3 customer records persisted in your workspace/);
    assert.match(completeLiveHtml, /Setup complete/);
    assert.match(completeLiveHtml, /Finish setup/);
  });
});

describe('Inbox standalone compose, Directory lists + Load more, Governance section, and copy scrub', () => {
  it('enables Compose email in InboxWorkspace when a mailbox is connected and avoids wholesale copy', () => {
    const html = renderToStaticMarkup(
      createElement(InboxWorkspace, {
        initialData: {
          ok: true,
          threads: [],
          templates: [{ id: 't1', slug: 'intro', name: 'Intro', category: 'intro', subject_template: 'Hi {{first_name}}', body_template: 'Hello {{first_name}}' }],
          cadences: [],
          mailboxes: [{ id: 'mb_1', email_address: 'founder@acme.io', provider: 'gmail' }],
          people: [{ id: 'p_1', first_name: 'Ada', last_name: 'Lovelace', primary_email_norm: 'ada@acme.io', company_name: 'Acme' }],
          deals: [],
          sequence_templates: [],
          integrations: { mail_transport: {} },
        },
      }),
    );
    assert.match(html, />Compose email<\/button>/);
    const composeBtn = html.match(/<button\b[^>]*>Compose email<\/button>/)?.[0] ?? '';
    assert.ok(composeBtn, 'Compose email button missing');
    assert.doesNotMatch(composeBtn, /\sdisabled(?:=|\s|>)/);
    assert.doesNotMatch(html, /Mailboxes could not load/);
    assert.doesNotMatch(html, /post_sample_followup|wholesale tasting kit/i);

    const inactiveMailboxHtml = renderToStaticMarkup(
      createElement(InboxWorkspace, {
        initialData: {
          ok: true,
          threads: [],
          templates: [],
          cadences: [],
          mailboxes: [
            { id: 'mb_bcc', email_address: 'bcc@acme.io', provider: 'bcc', status: 'active' },
            { id: 'mb_err', email_address: 'broken@acme.io', provider: 'gmail', status: 'error' },
            { id: 'mb_paused', email_address: 'paused@acme.io', provider: 'outlook', status: 'disconnected' },
          ],
          people: [],
          deals: [],
          sequence_templates: [],
          integrations: { mail_transport: {} },
        },
      }),
    );
    const disabledComposeBtn = inactiveMailboxHtml.match(/<button\b[^>]*>Compose email<\/button>/)?.[0] ?? '';
    assert.ok(disabledComposeBtn, 'Compose email button missing for inactive mailboxes');
    assert.match(disabledComposeBtn, /\sdisabled(?:=|\s|>)/);

  });

  it('opens the new quote with empty fields and no ready-to-save example', () => {
    const quoteHtml = renderToStaticMarkup(
      createElement(CpqQuoteBuilder, {
        dealId: 'd1',
        dealTitle: 'Acme Annual',
        nextVersionNum: 1,
        onCreated: () => {},
        onCheckQuotes: async () => [],
        onCancel: () => {},
      }),
    );
    assert.doesNotMatch(quoteHtml, /Annual Platform Subscription|value="12000"/);
    const inputs = quoteHtml.match(/<input\b[^>]*>/g);
    for (const label of ['Line item description', 'Line 1 unit price']) {
      const input = inputs.find(tag => tag.includes(label));
      assert.ok(input, label);
      assert.match(input, /value=""/);
      assert.match(input, /required/);
    }
    assert.match(quoteHtml, /<button[^>]*disabled[^>]*>Save draft<\/button>/);
    assert.match(quoteHtml, /Total unavailable/);
    assert.doesNotMatch(quoteHtml, /Annual Wholesale Package/);
  });

  it('renders Create list on /directory/lists and Load more when initialNextCursor is present', () => {
    const listsHtml = renderToStaticMarkup(
      createElement(DirectoryView, {
        activeSlug: 'lists',
        objects: [{ slug: 'company', singular_name: 'Company', plural_name: 'Companies', kind: 'standard', fields: [] }],
        lists: [{ slug: 'vip', name: 'VIP Accounts', target_object_slug: 'company', entry_count: 2 }],
        initialRows: [],
        initialQuery: '',
        initialChips: [],
        initialFilterAst: null,
        dataSource: 'preview',
      }),
    );
    assert.match(listsHtml, /Create list/);
    assert.match(listsHtml, /VIP Accounts/);

    const paginatedHtml = renderToStaticMarkup(
      createElement(DirectoryView, {
        activeSlug: 'company',
        objects: [{ slug: 'company', singular_name: 'Company', plural_name: 'Companies', kind: 'standard', fields: [] }],
        lists: [],
        initialRows: [{ id: 'c1', name: 'Acme Cloud', domain_norm: 'acme.io', lifecycle_stage: 'prospect' }],
        initialQuery: '',
        initialChips: [],
        initialFilterAst: null,
        initialHasMore: true,
        initialNextCursor: { sort_value: '2026-01-01T00:00:00Z', record_id: 'c1' },
        dataSource: 'live',
      }),
    );
    assert.match(paginatedHtml, />Load more<\/button>/);
  });

  it('honors ?connected=google on GovernanceView by opening connectors tabs', () => {
    const html = withSearchParams('connected=google', '/governance', () =>
      renderToStaticMarkup(
        createElement(GovernanceView, {
          initialData: {
            ok: true,
            principals: [],
            subscriptions: [],
            deliveries: [],
            runs: [],
            leases: [],
            agent_runs: [],
            integrations: { oauth: { google_configured: true, microsoft_configured: false }, bindings: [], mailboxes: [], calendars: [] },
          },
        }),
      ),
    );
    assert.match(html, /Mail and calendar/);
    assert.match(html, /Company details/);
  });
});

describe('CRM API proxy SSE streaming and header forwarding', () => {
  it('streams POST agent/ask/stream as text/event-stream and forwards idempotency and if-match headers', async () => {
    const { POST } = require('../src/app/api/crm/[...path]/route.ts');
    const { sealStandaloneSessionCookie } = require('../src/lib/standalone-session.ts');
    const prevBase = process.env.CRM_API_URL;
    const prevSessionSecret = process.env.ARCHWAY_CRM_SESSION_SECRET;
    const prevFetch = globalThis.fetch;
    let capturedUrl = '';
    let capturedHeaders = {};
    process.env.CRM_API_URL = 'https://api.crm.example';
    process.env.ARCHWAY_CRM_SESSION_SECRET = 'test_sse_proxy_session_secret_32_bytes_min';
    const sealed = sealStandaloneSessionCookie(
      {
        token: 'acrm_usr.testpayload.testsig',
        user: {
          id: '00000000-0000-4000-8000-000000000001',
          orgId: 'org_test',
          email: 'admin@example.com',
          name: 'Admin User',
          role: 'admin',
        },
        expiresAtMs: Date.now() + 3600_000,
      },
      { secure: true },
    );
    globalThis.fetch = async (url, init) => {
      capturedUrl = String(url);
      capturedHeaders = init?.headers ?? {};
      const encoder = new TextEncoder();
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: delta\ndata: {"text":"hello"}\n\n'));
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      });
    };
    try {
      const req = {
        method: 'POST',
        nextUrl: new URL('https://app.crm.example/api/crm/agent/ask/stream'),
        headers: new Headers({
          'content-type': 'application/json',
          'idempotency-key': 'idem_12345',
          'x-idempotency-key': 'x_idem_12345',
          'if-match': '"v4"',
        }),
        cookies: { get: (name) => (name === sealed.name ? { value: sealed.value } : undefined) },
        signal: new AbortController().signal,
        text: async () => JSON.stringify({ question: 'Pipeline summary' }),
      };
      const res = await POST(req, { params: Promise.resolve({ path: ['agent', 'ask', 'stream'] }) });
      assert.equal(capturedUrl, 'https://api.crm.example/v1/agent/ask/stream');
      assert.equal(capturedHeaders.accept, 'text/event-stream');
      assert.equal(capturedHeaders['content-type'], 'application/json');
      assert.equal(capturedHeaders.authorization, 'Bearer acrm_usr.testpayload.testsig');
      assert.equal('x-archway-role' in capturedHeaders, false);
      assert.equal(capturedHeaders['idempotency-key'], 'idem_12345');
      assert.equal(capturedHeaders['x-idempotency-key'], 'x_idem_12345');
      assert.equal(capturedHeaders['if-match'], '"v4"');
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
      const streamedText = await res.text();
      assert.ok(streamedText.includes('event: delta'));
      assert.ok(streamedText.includes('"hello"'));
    } finally {
      globalThis.fetch = prevFetch;
      if (prevBase === undefined) delete process.env.CRM_API_URL;
      else process.env.CRM_API_URL = prevBase;
      if (prevSessionSecret === undefined) delete process.env.ARCHWAY_CRM_SESSION_SECRET;
      else process.env.ARCHWAY_CRM_SESSION_SECRET = prevSessionSecret;
    }
  });

  it('handles preview mailbox send and list entry removal cleanly without upstream API', async () => {
    const { POST, DELETE } = require('../src/app/api/crm/[...path]/route.ts');
    const prevBase = process.env.CRM_API_URL;
    delete process.env.CRM_API_URL;
    try {
      const sendRes = await POST(
        {
          method: 'POST',
          nextUrl: new URL('https://app.crm.example/api/crm/mailboxes/mb_1/send'),
          headers: new Headers({ 'content-type': 'application/json' }),
          cookies: { get: () => undefined },
          text: async () => JSON.stringify({ to_email: 'ada@acme.io', subject: 'Hello', text: 'Checking in' }),
        },
        { params: Promise.resolve({ path: ['mailboxes', 'mb_1', 'send'] }) },
      );
      assert.equal(sendRes.status, 201);
      const sendJson = await sendRes.json();
      assert.equal(sendJson.ok, true);
      assert.equal(sendJson.mailbox_id, 'mb_1');

      const delRes = await DELETE(
        {
          method: 'DELETE',
          nextUrl: new URL('https://app.crm.example/api/crm/lists/vip/entries/rec_1'),
          headers: new Headers(),
          cookies: { get: () => undefined },
          text: async () => '',
        },
        { params: Promise.resolve({ path: ['lists', 'vip', 'entries', 'rec_1'] }) },
      );
      assert.equal(delRes.status, 200);
      const delJson = await delRes.json();
      assert.equal(delJson.ok, true);
      assert.equal(delJson.removed, true);

      const { GET } = require('../src/app/api/crm/[...path]/route.ts');
      const cfgRes = await GET(
        {
          method: 'GET',
          nextUrl: new URL('https://app.crm.example/api/crm/config'),
          headers: new Headers(),
          cookies: { get: () => undefined },
        },
        { params: Promise.resolve({ path: ['config'] }) },
      );
      assert.equal(cfgRes.status, 200);
      const cfgJson = await cfgRes.json();
      assert.equal(cfgJson.ok, true);
      assert.equal(crmConfigPackSchema.safeParse(cfgJson.config.pack).success, true);
    } finally {
      if (prevBase !== undefined) process.env.CRM_API_URL = prevBase;
    }
  });
});

describe('live-API regression guards: standard required fields, config pack merge, and EditRecordDialog custom_fields diff', () => {
  const existingFullPack = {
    schema: 'archway.crm.config.v1',
    schema_version: '1',
    pack_slug: 'acme_crm',
    content_sha256: `sha256:${'a'.repeat(64)}`,
    resources: {
      objects: [
        {
          slug: 'company',
          singular_name: 'Company',
          plural_name: 'Companies',
          kind: 'standard',
          fields: [
            {
              slug: 'segment',
              label: 'Segment',
              field_type: 'select',
              is_required: false,
              is_unique: false,
              is_indexed: true,
              pii_class: 'none',
              options: ['Enterprise', 'SMB'],
            },
          ],
          validation_rules: [],
        },
        {
          slug: 'contract',
          singular_name: 'Contract',
          plural_name: 'Contracts',
          kind: 'custom',
          fields: [
            {
              slug: 'contract_code',
              label: 'Contract Code',
              field_type: 'text',
              is_required: true,
              is_unique: true,
              is_indexed: true,
              pii_class: 'none',
            },
          ],
          validation_rules: [],
        },
      ],
      relations: [
        {
          slug: 'deal_buying_committee',
          source_object: 'deal',
          target_object: 'person',
          cardinality: 'N:M',
          roles: ['champion'],
        },
      ],
      pipelines: [
        {
          slug: 'sales',
          name: 'Sales',
          is_default: true,
          stages: [
            {
              slug: 'qualification',
              name: 'Qualification',
              position: 0,
              probability_bps: 2000,
              stage_category: 'open',
            },
          ],
        },
      ],
      views: [
        {
          slug: 'all_companies',
          name: 'All Companies',
          object_slug: 'company',
          view_type: 'table',
          visibility: 'workspace',
        },
      ],
      lists: [{ slug: 'vip', name: 'VIP Accounts', target_object: 'company' }],
      teams: [{ slug: 'west', name: 'West Team' }],
      mail_transports: [
        {
          provider: 'resend',
          from_email: 'sales@acme.io',
          credential_ref: { $secretRef: 'env:RESEND_API_KEY' },
          allow_cold_outbound: false,
        },
      ],
    },
  };

  it('prevents is_required=true and is_unique=true on standard objects while allowing them on custom objects', () => {
    assert.equal(canRequireCustomField({ slug: 'company', kind: 'standard' }), false);
    assert.equal(canRequireCustomField({ slug: 'person', kind: 'standard' }), false);
    assert.equal(canRequireCustomField({ slug: 'deal', kind: 'standard' }), false);
    assert.equal(canRequireCustomField({ slug: 'company', kind: 'custom' }), false);
    assert.equal(canRequireCustomField({ slug: 'contract', kind: 'custom' }), true);

    const stdMerged = mergeFieldIntoPack(
      existingFullPack,
      { slug: 'company', singular_name: 'Company', plural_name: 'Companies', kind: 'standard' },
      {
        slug: 'tier',
        label: 'Tier',
        field_type: 'text',
        is_required: true,
        is_unique: true,
        is_indexed: true,
        pii_class: 'none',
      },
    );
    assert.equal(stdMerged.ok, true);
    assert.equal(crmConfigPackSchema.safeParse(stdMerged.pack).success, true);
    const companyObj = stdMerged.pack.resources.objects.find((o) => o.slug === 'company');
    const addedStd = companyObj.fields.find((f) => f.slug === 'tier');
    assert.equal(addedStd.is_required, false);
    assert.equal(addedStd.is_unique, false);
    assert.equal(companyObj.fields.length, 2, 'must preserve existing company fields');

    const customMerged = mergeFieldIntoPack(
      existingFullPack,
      { slug: 'contract', singular_name: 'Contract', plural_name: 'Contracts', kind: 'custom' },
      {
        slug: 'external_id',
        label: 'External ID',
        field_type: 'text',
        is_required: true,
        is_unique: true,
        is_indexed: true,
        pii_class: 'none',
      },
    );
    assert.equal(customMerged.ok, true);
    assert.equal(crmConfigPackSchema.safeParse(customMerged.pack).success, true);
    const contractObj = customMerged.pack.resources.objects.find((o) => o.slug === 'contract');
    const addedCustom = contractObj.fields.find((f) => f.slug === 'external_id');
    assert.equal(addedCustom.is_required, true);
    assert.equal(addedCustom.is_unique, true);
    assert.equal(contractObj.fields.length, 2);
  });

  it('fetches GET /api/crm/config, strips content_sha256, preserves all resources on PUT, and aborts on GET failure', async () => {
    const calls = [];
    const mockFetch = async (url, init = {}) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : null });
      if ((init.method ?? 'GET') === 'GET') {
        return new Response(
          JSON.stringify({ ok: true, config: { revision: 'cfg_rev_1', pack: existingFullPack } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ ok: true, planHash: 'sha256:plan' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const listRes = await applyMergedConfigPack({
      mutate: (pack) =>
        mergeListIntoPack(pack, { slug: 'q2_targets', name: 'Q2 Targets', target_object: 'company' }),
      readFetch: mockFetch,
      writeFetch: mockFetch,
    });
    assert.equal(listRes.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[1].method, 'PUT');
    assert.equal(calls[1].body.expectedRevision, 'cfg_rev_1');
    assert.equal(calls[1].body.dryRun, false);
    assert.equal(calls[1].body.prune, false);
    const sentPack = calls[1].body.pack;
    assert.equal('content_sha256' in sentPack, false);
    assert.equal(crmConfigPackSchema.safeParse(sentPack).success, true);
    assert.equal(sentPack.resources.objects.length, 2);
    assert.equal(sentPack.resources.relations.length, 1);
    assert.equal(sentPack.resources.pipelines.length, 1);
    assert.equal(sentPack.resources.views.length, 1);
    assert.equal(sentPack.resources.teams.length, 1);
    assert.equal(sentPack.resources.mail_transports.length, 1);
    assert.deepEqual(
      sentPack.resources.lists.map((l) => l.slug),
      ['vip', 'q2_targets'],
    );

    const objMerged = mergeCustomObjectIntoPack(existingFullPack, {
      slug: 'asset',
      singular_name: 'Asset',
      plural_name: 'Assets',
      kind: 'custom',
      fields: [
        {
          slug: 'name',
          label: 'Name',
          field_type: 'text',
          is_required: true,
          is_unique: false,
          is_indexed: true,
          pii_class: 'none',
        },
      ],
      validation_rules: [],
    });
    assert.equal(objMerged.ok, true);
    assert.equal(objMerged.pack.resources.lists.length, 1);
    assert.equal(objMerged.pack.resources.pipelines.length, 1);
    assert.equal(objMerged.pack.resources.objects.length, 3);
    assert.equal(crmConfigPackSchema.safeParse(objMerged.pack).success, true);

    let putAttempted = false;
    const failingGet = async (_url, init = {}) => {
      if ((init.method ?? 'GET') === 'PUT') putAttempted = true;
      return new Response(JSON.stringify({ ok: false, error: { message: 'Upstream 503' } }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    };
    const failed = await applyMergedConfigPack({
      mutate: (pack) =>
        mergeListIntoPack(pack, { slug: 'never_written', name: 'Never', target_object: 'company' }),
      readFetch: failingGet,
      writeFetch: failingGet,
    });
    assert.equal(failed.ok, false);
    assert.equal(putAttempted, false, 'must never PUT when GET /api/crm/config fails');
  });

  it('omits custom_fields on unrelated edits and never echoes readonly attribution keys on custom-field edits', () => {
    const editableFields = [
      { slug: 'persona_tier', label: 'Persona Tier', field_type: 'select', options: ['Champion', 'Exec'] },
      { slug: 'target_budget', label: 'Target Budget', field_type: 'money' },
      { slug: 'renewal_date', label: 'Renewal Date', field_type: 'date' },
    ];
    const existingCustomFields = {
      origin_bucket: 'demo_or_early_access',
      origin_captured_at: '2026-01-10T12:00:00Z',
      first_seen_at: '2026-01-10T12:00:00Z',
      capture_history: [{ bucket: 'demo_or_early_access', captured_at: '2026-01-10T12:00:00Z' }],
      capture_event_count: 1,
      distinct_bucket_count: 1,
      last_seen_at: '2026-01-10T12:00:00Z',
      latest_capture_bucket: 'demo_or_early_access',
      secret_readonly: 'do_not_echo',
      persona_tier: 'Champion',
      target_budget: 75000,
      renewal_date: '2027-03-01T00:00:00Z',
      phone: '+1 415 555 0100',
    };
    const initialStrings = initCustomFieldStrings(editableFields, existingCustomFields);

    // 1. Unrelated edit (e.g. changing first_name; no editable custom field changed)
    const unchanged = buildStandardCustomFieldsPatch({
      existingCustomFields,
      editableFields,
      initialValues: initialStrings,
      currentValues: { ...initialStrings, target_budget: '750.00' },
      extraFields: [
        { key: 'phone', initial: '+1 415 555 0100', current: '+1 415 555 0100' },
        { key: 'linkedin_url', initial: '', current: '' },
      ],
    });
    assert.deepEqual(unchanged, { ok: true });
    assert.equal('customFields' in unchanged, false);

    // Verify the resulting PATCH passes RBAC when origin_bucket & secret_readonly are readonly
    const policy = resolveEffectiveRolePolicy(
      [
        {
          slug: 'restrict_origin',
          base_role: 'rep',
          assigned_actor_ids_json: ['rep_1'],
          rules_json: {
            person: {
              readonly_fields: ['origin_bucket', 'origin_captured_at', 'first_seen_at', 'capture_history', 'secret_readonly'],
            },
          },
        },
      ],
      'rep_1',
      'rep',
    );
    assert.throws(
      () => assertFieldWriteAllowed({ first_name: 'Ada', custom_fields: existingCustomFields }, policy, 'person'),
      (err) => err?.code === 'RBAC_FIELD_FORBIDDEN',
    );
    const unrelatedPatch = {
      first_name: 'Ada',
      ...(unchanged.customFields !== undefined ? { custom_fields: unchanged.customFields } : {}),
    };
    assert.equal(assertFieldWriteAllowed(unrelatedPatch, policy, 'person').allowed, true);

    // 2. Editing phone on a record with attribution + readonly sibling custom fields:
    // emits ONLY the changed key (never echoing untouched siblings, readonly_fields, or attribution keys)
    const phoneEdit = buildStandardCustomFieldsPatch({
      existingCustomFields,
      editableFields,
      initialValues: initialStrings,
      currentValues: initialStrings,
      extraFields: [
        { key: 'phone', initial: '+1 415 555 0100', current: '+1 415 555 0199' },
        { key: 'linkedin_url', initial: '', current: '' },
      ],
    });
    assert.equal(phoneEdit.ok, true);
    assert.deepEqual(phoneEdit.customFields, { phone: '+1 415 555 0199' });
    assert.equal('secret_readonly' in phoneEdit.customFields, false);
    assert.equal('persona_tier' in phoneEdit.customFields, false);
    assert.equal('target_budget' in phoneEdit.customFields, false);
    assert.equal('origin_bucket' in phoneEdit.customFields, false);
    assert.equal('origin_captured_at' in phoneEdit.customFields, false);
    assert.equal('first_seen_at' in phoneEdit.customFields, false);
    assert.equal('capture_history' in phoneEdit.customFields, false);
    assert.equal(
      assertFieldWriteAllowed({ first_name: 'Ada', custom_fields: phoneEdit.customFields }, policy, 'person').allowed,
      true,
    );

    // 2b. Clearing an editable field emits explicit null so the DB merge deletes only that key
    const clearTier = buildStandardCustomFieldsPatch({
      existingCustomFields,
      editableFields,
      initialValues: initialStrings,
      currentValues: { ...initialStrings, persona_tier: '' },
    });
    assert.equal(clearTier.ok, true);
    assert.deepEqual(clearTier.customFields, { persona_tier: null });
    assert.equal(
      assertFieldWriteAllowed({ custom_fields: clearTier.customFields }, policy, 'person').allowed,
      true,
    );

    // 3. Custom object values_json diff emits ONLY changed keys (since repository.ts merges values_json)
    const customObjFields = [
      { slug: 'contract_code', label: 'Contract Code', field_type: 'text', is_required: true },
      { slug: 'tier', label: 'Tier', field_type: 'text' },
    ];
    const customInitial = { contract_code: 'C-100', tier: 'Silver' };
    assert.deepEqual(
      buildCustomObjectValuesPatch({
        editableFields: customObjFields,
        initialValues: customInitial,
        currentValues: { ...customInitial },
      }),
      { ok: true },
    );
    assert.deepEqual(
      buildCustomObjectValuesPatch({
        editableFields: customObjFields,
        initialValues: customInitial,
        currentValues: { contract_code: 'C-100', tier: 'Gold' },
      }),
      { ok: true, values: { tier: 'Gold' } },
    );
  });
});
