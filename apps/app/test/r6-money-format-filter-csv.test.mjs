import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { describe, it } from 'node:test';
import { registerAppTsxLoader } from './_tsx-loader.mjs';

registerAppTsxLoader();
const COMPONENTS_URL = new URL('../src/components/', import.meta.url).href;
const STUB_NEXT_NAV = 'stub:r6-next/navigation';
const STATIC_PANEL = 'stub:r6-static-panel';
const uiUrl = import.meta.resolve('@archwayai/ui/ui');

registerHooks({
  resolve: (specifier, context, next) => {
    if (specifier === '@archwayai/ui/ui') return { url: STATIC_PANEL, format: 'module', shortCircuit: true };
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
    if (url === STUB_NEXT_NAV) {
      return {
        format: 'commonjs',
        source: `
          exports.useRouter = () => ({ push() {}, refresh() {}, replace() {}, back() {} });
          exports.usePathname = () => '/directory/deal';
          exports.useSearchParams = () => new URLSearchParams();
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
const { formatCurrencyCents } = require('../src/lib/format.ts');
const {
  buildFilterAstFromRules,
  getFilterFields,
  parseFilterAstToRules,
} = require('../src/lib/directory-filter-ast.ts');
const {
  buildFilteredDirectoryCsv,
  parseInlineFieldValue,
  parseMoneyToCents,
} = require('../src/lib/directory-inline-csv.ts');
const {
  buildCustomObjectValuesPatch,
  buildStandardCustomFieldsPatch,
  initCustomFieldStrings,
  parseCustomFieldValues,
} = require('../src/lib/record-custom-fields.ts');
const { formatCurrencyTotals } = require('../src/lib/csv-import.ts');
const { EditRecordDialog } = require('../src/components/EditRecordDialog.tsx');

describe('Astra R6 P0-1: apps/app canonical multi-currency formatting, filtering, and inline CSV', () => {
  it('formatCurrencyCents renders JPY (0 dec) and KWD (3 dec) without 100x distortion', () => {
    assert.equal(formatCurrencyCents(1_000_000, 'USD'), '$10,000');
    assert.equal(formatCurrencyCents(1_000_000, 'USD', true), '$10,000.00');
    assert.equal(formatCurrencyCents(10_000, 'JPY'), '¥10,000');
    assert.equal(formatCurrencyCents(10_000, 'JPY', true), '¥10,000');
    assert.equal(formatCurrencyCents(1_250, 'KWD'), 'KWD 1.250');
    assert.equal(formatCurrencyCents(1_250, 'KWD', true), 'KWD 1.250');
    assert.equal(formatCurrencyCents(120_050, 'EUR'), '€1,200.50');
    assert.equal(formatCurrencyCents(500_000, 'CHF'), 'CHF 5,000');
    assert.equal(formatCurrencyCents(500_000, 'CHF', true), 'CHF 5,000.00');
  });

  it('directory-filter-ast scales money filter values using currency minor-unit exponents', () => {
    const dealFields = getFilterFields('deal');
    const jpyAst = buildFilterAstFromRules(
      { combinator: 'and', rules: [{ kind: 'condition', id: 'r1', field: 'amount_cents', op: 'gte', values: ['10000'] }] },
      dealFields,
      'JPY',
    );
    assert.deepEqual(jpyAst, { op: 'and', children: [{ op: 'gte', field: 'amount_cents', value: 10_000 }] });
    assert.deepEqual(parseFilterAstToRules(jpyAst, dealFields, 'JPY').rules[0]?.values, ['10000']);

    const kwdAst = buildFilterAstFromRules(
      { combinator: 'and', rules: [{ kind: 'condition', id: 'r2', field: 'amount_cents', op: 'eq', values: ['1.250'] }] },
      dealFields,
      'KWD',
    );
    assert.deepEqual(kwdAst, { op: 'and', children: [{ op: 'eq', field: 'amount_cents', value: 1_250 }] });
    assert.deepEqual(parseFilterAstToRules(kwdAst, dealFields, 'KWD').rules[0]?.values, ['1.250']);

    // Embedded ISO currency works even without explicit currency argument
    const embeddedJpy = buildFilterAstFromRules(
      { combinator: 'and', rules: [{ kind: 'condition', id: 'r3', field: 'amount_cents', op: 'gte', values: ['JPY 10000'] }] },
      dealFields,
    );
    assert.deepEqual(embeddedJpy, { op: 'and', children: [{ op: 'gte', field: 'amount_cents', value: 10_000 }] });
  });

  it('directory-inline-csv exports and parses JPY/KWD/USD using canonical minor-unit exponents', () => {
    const csv = buildFilteredDirectoryCsv(
      'deal',
      [
        { title: 'Tokyo', currency: 'JPY', amount_cents: 10_000 },
        { title: 'Kuwait', currency: 'KWD', amount_cents: 1_250 },
        { title: 'US', currency: 'USD', amount_cents: 1_000_000 },
      ],
      [
        { key: 'title', label: 'Deal' },
        { key: 'currency', label: 'Currency' },
        { key: 'amount_cents', label: 'Amount' },
        { key: 'amount_cents', label: 'amount_cents', money: true },
      ],
    );
    assert.deepEqual(csv.split('\r\n'), [
      'Deal,Currency,Amount,amount_cents',
      'Tokyo,JPY,10000,10000',
      'Kuwait,KWD,1.250,1250',
      'US,USD,10000.00,1000000',
    ]);

    assert.deepEqual(parseMoneyToCents('10000', 'JPY'), { ok: true, cents: 10_000 });
    assert.equal(parseMoneyToCents('100.50', 'JPY').ok, false);
    assert.deepEqual(parseMoneyToCents('1.250', 'KWD'), { ok: true, cents: 1_250 });
    assert.deepEqual(parseInlineFieldValue('amount_cents', '10000', 'JPY'), { ok: true, patch: { amount_cents: 10_000 } });
    assert.deepEqual(parseInlineFieldValue('arr_cents', '1.250', 'KWD'), { ok: true, patch: { arr_cents: 1_250 } });
  });

  it('formatCurrencyTotals delegates to canonical formatter for all ISO-4217 exponents', () => {
    assert.deepEqual(formatCurrencyTotals({ JPY: 10_000, KWD: 1_250, USD: 1_000_000 }), [
      'JPY 10,000',
      'KWD 1.250',
      'USD 10,000.00',
    ]);
  });

  it('R6 regression #5: record-custom-fields and EditRecordDialog preserve JPY/KWD minor-unit exponents', () => {
    const moneyFields = [{ slug: 'budget', label: 'Budget', field_type: 'money' }];
    assert.deepEqual(initCustomFieldStrings(moneyFields, { budget: 10_000 }, 'JPY'), { budget: '10000' });
    assert.deepEqual(initCustomFieldStrings(moneyFields, { budget: 1_250 }, 'KWD'), { budget: '1.250' });
    assert.deepEqual(parseCustomFieldValues(moneyFields, { budget: '10000' }, { currency: 'JPY' }), {
      ok: true,
      values: { budget: 10_000 },
    });
    assert.deepEqual(parseCustomFieldValues(moneyFields, { budget: '1.250' }, { currency: 'KWD' }), {
      ok: true,
      values: { budget: 1_250 },
    });
    assert.deepEqual(
      buildStandardCustomFieldsPatch({
        editableFields: moneyFields,
        initialValues: { budget: '10000' },
        currentValues: { budget: '25000' },
        currency: 'JPY',
      }),
      { ok: true, customFields: { budget: 25_000 } },
    );
    assert.deepEqual(
      buildCustomObjectValuesPatch({
        editableFields: moneyFields,
        initialValues: { budget: '1.250' },
        currentValues: { budget: '2.750' },
        currency: 'KWD',
      }),
      { ok: true, values: { budget: 2_750 } },
    );

    const jpyDealHtml = renderToStaticMarkup(
      createElement(EditRecordDialog, {
        open: true,
        slug: 'deal',
        objectMeta: { slug: 'deal', singular_name: 'Deal', fields: [] },
        record: { id: 'd_jpy', title: 'Tokyo Deal', amount_cents: 10_000, currency: 'JPY', status: 'open' },
        onClose: () => {},
        onSaved: () => {},
      }),
    );
    assert.ok(jpyDealHtml.includes('value="¥10,000"'), `Expected ¥10,000 in JPY EditRecordDialog, got: ${jpyDealHtml}`);
    assert.ok(!jpyDealHtml.includes('¥1,000,000'));
    assert.ok(!jpyDealHtml.includes('¥100'));

    const kwdDealHtml = renderToStaticMarkup(
      createElement(EditRecordDialog, {
        open: true,
        slug: 'deal',
        objectMeta: { slug: 'deal', singular_name: 'Deal', fields: [] },
        record: { id: 'd_kwd', title: 'Kuwait Deal', amount_cents: 1_250, currency: 'KWD', status: 'open' },
        onClose: () => {},
        onSaved: () => {},
      }),
    );
    assert.ok(kwdDealHtml.includes('value="KWD 1.250"'), `Expected KWD 1.250 in KWD EditRecordDialog, got: ${kwdDealHtml}`);
    assert.ok(!kwdDealHtml.includes('KWD 0.125'));
    assert.ok(!kwdDealHtml.includes('KWD 12.50'));

    const jpyCoHtml = renderToStaticMarkup(
      createElement(EditRecordDialog, {
        open: true,
        slug: 'company',
        objectMeta: { slug: 'company', singular_name: 'Company', fields: [] },
        record: { id: 'c_jpy', name: 'Tokyo Co', arr_cents: 10_000, currency: 'JPY', lifecycle_stage: 'customer' },
        onClose: () => {},
        onSaved: () => {},
      }),
    );
    assert.ok(jpyCoHtml.includes('value="10000"'), `Expected value="10000" in JPY company dialog, got: ${jpyCoHtml}`);

    const kwdCoHtml = renderToStaticMarkup(
      createElement(EditRecordDialog, {
        open: true,
        slug: 'company',
        objectMeta: { slug: 'company', singular_name: 'Company', fields: [] },
        record: { id: 'c_kwd', name: 'Kuwait Co', arr_cents: 1_250, currency: 'KWD', lifecycle_stage: 'customer' },
        onClose: () => {},
        onSaved: () => {},
      }),
    );
    assert.ok(kwdCoHtml.includes('value="1.250"'), `Expected value="1.250" in KWD company dialog, got: ${kwdCoHtml}`);
  });
});
