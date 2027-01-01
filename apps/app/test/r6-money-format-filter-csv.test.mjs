import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatCurrencyCents } from '../src/lib/format.ts';
import {
  buildFilterAstFromRules,
  getFilterFields,
  parseFilterAstToRules,
} from '../src/lib/directory-filter-ast.ts';
import {
  buildFilteredDirectoryCsv,
  parseInlineFieldValue,
  parseMoneyToCents,
} from '../src/lib/directory-inline-csv.ts';
import { formatCurrencyTotals } from '../src/lib/csv-import.ts';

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
});
