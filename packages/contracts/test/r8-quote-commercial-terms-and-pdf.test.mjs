import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  calculateQuotePricing,
  createAbmRoomRequestSchema,
  formatBillingFrequencyLabel,
  normalizeBillingFrequency,
  QuotePricingError,
  summarizeQuoteCommercialTerms,
} from '../dist/index.js';
import { renderQuotePdfBuffer, renderQuotePdfWithMeta } from '../dist/server.js';

describe('Round 8 P0-2: Canonical SaaS billing intervals, commercial breakdown, and Quote PDF parity', () => {
  it('formats billing frequencies unmistakably across short, long, and title styles', () => {
    assert.equal(formatBillingFrequencyLabel('monthly'), '/mo');
    assert.equal(formatBillingFrequencyLabel('monthly', 'long'), '/month');
    assert.equal(formatBillingFrequencyLabel('monthly', 'title'), 'Monthly');

    assert.equal(formatBillingFrequencyLabel('annual'), '/yr');
    assert.equal(formatBillingFrequencyLabel('annual', 'long'), '/year');
    assert.equal(formatBillingFrequencyLabel('annual', 'title'), 'Annual');

    assert.equal(formatBillingFrequencyLabel('one_time'), 'one-time');
    assert.equal(formatBillingFrequencyLabel('one_time', 'long'), 'one-time');
    assert.equal(formatBillingFrequencyLabel('one_time', 'title'), 'One-time');

    assert.equal(normalizeBillingFrequency(undefined), 'one_time');
    assert.equal(normalizeBillingFrequency('yearly'), 'annual');
  });

  it('computes exact commercial breakdown for mixed SaaS quotes (setup + monthly seats + annual platform)', () => {
    const priced = calculateQuotePricing({
      targetCurrency: 'USD',
      items: [
        { name: 'Implementation Setup', quantity: 1, unit_price_cents: 250_000, billing_frequency: 'one_time' },
        { name: 'Seat License', quantity: 10, unit_price_cents: 5_000, billing_frequency: 'monthly' },
        { name: 'Platform Core', quantity: 1, unit_price_cents: 120_000, billing_frequency: 'annual' },
      ],
    });

    assert.equal(priced.one_time_total_cents, 250_000);
    assert.equal(priced.monthly_recurring_cents, 50_000);
    assert.equal(priced.annual_recurring_cents, 120_000);
    assert.equal(priced.initial_due_cents, 420_000);
    assert.equal(priced.total_cents, 420_000);
    assert.equal(priced.contract_term_months, 12);
    assert.equal(priced.total_contract_value_cents, 970_000);

    // Metadata carries identical commercial summary fields for DB persistence
    assert.equal(priced.metadata.one_time_total_cents, 250_000);
    assert.equal(priced.metadata.monthly_recurring_cents, 50_000);
    assert.equal(priced.metadata.annual_recurring_cents, 120_000);
    assert.equal(priced.metadata.initial_due_cents, 420_000);
    assert.equal(priced.metadata.contract_term_months, 12);
    assert.equal(priced.metadata.total_contract_value_cents, 970_000);

    // Every line item exposes both billing_frequency and billing_interval canonically
    assert.deepEqual(
      priced.line_items.map((li) => [li.billing_frequency, li.billing_interval]),
      [
        ['one_time', 'one_time'],
        ['monthly', 'monthly'],
        ['annual', 'annual'],
      ],
    );

    // Explicit multi-year contract term scales recurring items cleanly
    const twoYear = calculateQuotePricing({
      targetCurrency: 'USD',
      contractTermMonths: 24,
      items: [
        { name: 'Implementation Setup', quantity: 1, unit_price_cents: 250_000, billing_frequency: 'one_time' },
        { name: 'Seat License', quantity: 10, unit_price_cents: 5_000, billing_frequency: 'monthly' },
        { name: 'Platform Core', quantity: 1, unit_price_cents: 120_000, billing_frequency: 'annual' },
      ],
    });
    assert.equal(twoYear.contract_term_months, 24);
    // 250_000 + 24 * 50_000 (1_200_000) + 2 * 120_000 (240_000) = 1_690_000
    assert.equal(twoYear.total_contract_value_cents, 1_690_000);
  });

  it('distinguishes pure monthly, pure annual, and pure one-time quotes and rejects invalid/conflicting billing inputs', () => {
    const monthly = calculateQuotePricing({
      targetCurrency: 'USD',
      items: [{ name: 'License', quantity: 1, unit_price_cents: 120_000, billing_frequency: 'monthly' }],
    });
    assert.equal(monthly.monthly_recurring_cents, 120_000);
    assert.equal(monthly.annual_recurring_cents, 0);
    assert.equal(monthly.initial_due_cents, 120_000);
    assert.equal(monthly.contract_term_months, 1);
    assert.equal(monthly.total_contract_value_cents, 120_000);

    const annual = calculateQuotePricing({
      targetCurrency: 'USD',
      items: [{ name: 'License', quantity: 1, unit_price_cents: 120_000, billing_frequency: 'annual' }],
    });
    assert.equal(annual.monthly_recurring_cents, 0);
    assert.equal(annual.annual_recurring_cents, 120_000);
    assert.equal(annual.initial_due_cents, 120_000);
    assert.equal(annual.contract_term_months, 12);
    assert.equal(annual.total_contract_value_cents, 120_000);

    const oneTime = calculateQuotePricing({
      targetCurrency: 'JPY',
      items: [{ name: 'Audit', quantity: 1, unit_price_cents: 25_000, billing_frequency: 'one_time' }],
    });
    assert.equal(oneTime.one_time_total_cents, 25_000);
    assert.equal(oneTime.contract_term_months, null);
    assert.equal(oneTime.total_contract_value_cents, 25_000);

    assert.throws(
      () =>
        calculateQuotePricing({
          targetCurrency: 'USD',
          items: [
            {
              name: 'Conflict',
              quantity: 1,
              unit_price_cents: 1000,
              billing_frequency: 'monthly',
              billing_interval: 'annual',
            },
          ],
        }),
      (err) => err instanceof QuotePricingError && err.code === 'INVALID_BILLING_FREQUENCY',
    );

    assert.throws(
      () =>
        summarizeQuoteCommercialTerms(
          [{ line_total_cents: 120_000, billing_frequency: 'annual' }],
          { contractTermMonths: 6 },
        ),
      (err) => err instanceof QuotePricingError && err.code === 'INVALID_CONTRACT_TERM',
    );
  });

  it('produces distinct PDF bytes for identical $1,200 monthly vs annual quotes with unmistakable interval labels', () => {
    const baseInput = {
      brandName: 'Archway Cloud',
      supportEmail: 'billing@archway.example',
      quoteTitle: 'Core License Proposal',
      versionNum: 1,
      status: 'sent',
      companyName: 'Acme SaaS',
      currency: 'USD',
      totalCents: 120_000,
    };

    const monthlyPdf = renderQuotePdfWithMeta({
      ...baseInput,
      lineItems: [
        {
          name: 'License',
          quantity: 1,
          unit_price_cents: 120_000,
          line_total_cents: 120_000,
          billing_frequency: 'monthly',
        },
      ],
    });
    const annualPdf = renderQuotePdfWithMeta({
      ...baseInput,
      lineItems: [
        {
          name: 'License',
          quantity: 1,
          unit_price_cents: 120_000,
          line_total_cents: 120_000,
          billing_frequency: 'annual',
        },
      ],
    });

    assert.equal(Buffer.from(monthlyPdf.pdfBytes).equals(Buffer.from(annualPdf.pdfBytes)), false);
    assert.equal(monthlyPdf.unsupportedGlyphCount, 0);
    assert.equal(annualPdf.unsupportedGlyphCount, 0);

    const monthlyText = new TextDecoder().decode(monthlyPdf.pdfBytes);
    const annualText = new TextDecoder().decode(annualPdf.pdfBytes);

    assert.ok(monthlyText.includes('(Monthly \\(/mo\\)) Tj'), 'Monthly PDF must display Monthly (/mo)');
    assert.ok(monthlyText.includes('($1,200.00 /mo) Tj'), 'Monthly PDF must suffix line price with /mo');
    assert.ok(monthlyText.includes('(Monthly recurring) Tj'));
    assert.ok(monthlyText.includes('(Due initially) Tj'));
    assert.ok(monthlyText.includes('(Total contract value \\(1 mo\\)) Tj'));
    assert.ok(!monthlyText.includes('(Annual \\(/yr\\)) Tj'));

    assert.ok(annualText.includes('(Annual \\(/yr\\)) Tj'), 'Annual PDF must display Annual (/yr)');
    assert.ok(annualText.includes('($1,200.00 /yr) Tj'), 'Annual PDF must suffix line price with /yr');
    assert.ok(annualText.includes('(Annual recurring) Tj'));
    assert.ok(annualText.includes('(Due initially) Tj'));
    assert.ok(annualText.includes('(Total contract value \\(12 mo\\)) Tj'));
    assert.ok(!annualText.includes('(Monthly \\(/mo\\)) Tj'));
  });

  it('renders full mixed recurring + one-time commercial summary in Quote PDF', () => {
    const pdfBytes = renderQuotePdfBuffer({
      brandName: 'Archway Cloud',
      quoteTitle: 'Mixed SaaS Order Form',
      versionNum: 2,
      status: 'sent',
      companyName: 'Orbit Systems',
      currency: 'USD',
      totalCents: 420_000,
      lineItems: [
        { name: 'Setup Fee', quantity: 1, unit_price_cents: 250_000, line_total_cents: 250_000, billing_frequency: 'one_time' },
        { name: 'Team Seats', quantity: 10, unit_price_cents: 5_000, line_total_cents: 50_000, billing_frequency: 'monthly' },
        { name: 'Platform Core', quantity: 1, unit_price_cents: 120_000, line_total_cents: 120_000, billing_frequency: 'annual' },
      ],
    });
    const text = new TextDecoder().decode(pdfBytes);
    assert.ok(text.includes('(One-time) Tj'));
    assert.ok(text.includes('(Monthly recurring) Tj'));
    assert.ok(text.includes('($500.00 /mo) Tj'));
    assert.ok(text.includes('(Annual recurring) Tj'));
    assert.ok(text.includes('($1,200.00 /yr) Tj'));
    assert.ok(text.includes('(Due initially) Tj'));
    assert.ok(text.includes('($4,200.00) Tj'));
    assert.ok(text.includes('(Total contract value \\(12 mo\\)) Tj'));
    assert.ok(text.includes('($9,700.00) Tj'));
  });

  it('defaults createAbmRoomRequestSchema without canned USD preset and defaults sync_to_deal to false', () => {
    const parsed = createAbmRoomRequestSchema.parse({
      deal_id: '01944444-3000-7000-8000-000000000001',
    });
    assert.equal(parsed.package_preset, undefined);
    assert.equal(parsed.create_draft_quote, false);
    assert.equal(parsed.sync_to_deal, false);
    assert.equal(parsed.confirm_overwrite_deal_value, false);
    assert.equal(parsed.allow_closed_deal_revision, false);
  });
});
