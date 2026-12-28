import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeCompanyImpliedMrrCents,
  computeCompanyRenewalBadge,
  computeDealWeightedCents,
  computeDirectorySummary,
  summariesByCurrency,
  nextInlineEditableField,
} from '../src/lib/directory-rollups.ts';

describe('Wave O Directory computed rollups and Tab cell navigation', () => {
  it('computes deal weighted value and company implied MRR accurately', () => {
    assert.equal(computeDealWeightedCents({ status: 'open', amount_cents: 10_000_000, probability_bps: 6000 }), 6_000_000);
    assert.equal(computeDealWeightedCents({ status: 'won', amount_cents: 5_000_000, probability_bps: 5000 }), 5_000_000);
    assert.equal(computeDealWeightedCents({ status: 'lost', amount_cents: 5_000_000, probability_bps: 8000 }), 0);
    assert.equal(computeCompanyImpliedMrrCents({ arr_cents: 12_000_000 }), 1_000_000);
  });

  it('computes overdue, near-term, and 90-day company renewal badges', () => {
    const overdue = computeCompanyRenewalBadge(
      { custom_fields: { renewal_date: '2026-12-10' } },
      '2026-12-25T00:00:00Z',
    );
    assert.ok(overdue);
    assert.equal(overdue.tone, 'rose');
    assert.equal(overdue.label, 'Overdue 15d');

    const soon = computeCompanyRenewalBadge(
      { custom_fields: { renewal_date: '2027-01-10' } },
      '2026-12-25T00:00:00Z',
    );
    assert.ok(soon);
    assert.equal(soon.tone, 'amber');
    assert.equal(soon.label, 'In 16d');

    assert.equal(computeCompanyRenewalBadge({ custom_fields: {} }, '2026-12-25T00:00:00Z'), null);
  });

  it('aggregates live directory footer summary rollups across filtered deals and companies', () => {
    const dealSum = computeDirectorySummary('deal', [
      { status: 'open', amount_cents: 10_000_000, probability_bps: 5000 },
      { status: 'won', amount_cents: 6_000_000, probability_bps: 10000 },
    ]);
    assert.equal(dealSum.count, 2);
    assert.equal(dealSum.totalAmountCents, 16_000_000);
    assert.equal(dealSum.avgAmountCents, 8_000_000);
    assert.equal(dealSum.weightedPipelineCents, 11_000_000);

    const coSum = computeDirectorySummary('company', [
      { arr_cents: 12_000_000, lifecycle_stage: 'customer' },
      { arr_cents: 24_000_000, lifecycle_stage: 'prospect' },
    ]);
    assert.equal(coSum.totalArrCents, 36_000_000);
    assert.equal(coSum.totalImpliedMrrCents, 3_000_000);
    assert.equal(coSum.customerCount, 1);
  });

  it('steps forward and backward through inline-editable spreadsheet fields with Tab', () => {
    assert.equal(nextInlineEditableField('company', 'domain_norm', 1), 'industry');
    assert.equal(nextInlineEditableField('company', 'industry', 1), 'arr_cents');
    assert.equal(nextInlineEditableField('company', 'industry', -1), 'domain_norm');
    assert.equal(nextInlineEditableField('company', 'domain_norm', -1), null);
    assert.equal(nextInlineEditableField('deal', 'amount_cents', 1), 'close_date');
  });
});

it('keeps totals, averages and weighted amounts in their original currencies', () => {
  const totals = summariesByCurrency('deal', [
    {currency:'EUR', amount_cents:100, status:'won'},
    {currency:'USD', amount_cents:300, status:'lost'},
    {currency:'EUR', amount_cents:500, status:'open', probability_bps:5000},
  ]);
  assert.deepEqual(totals.map(t => [t.currency, t.totalAmountCents, t.avgAmountCents, t.weightedPipelineCents]),
    [['EUR', 600, 300, 350], ['USD', 300, 300, 0]]);
});
