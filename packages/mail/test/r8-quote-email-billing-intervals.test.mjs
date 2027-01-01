import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildQuoteProposalEmail } from '../dist/index.js';

describe('Round 8 P0-2: Quote proposal email billing interval distinction & commercial summary', () => {
  it('renders distinct text and HTML emails for identical $1,200 monthly vs annual quotes', () => {
    const baseQuote = {
      title: 'Core Platform License',
      version_num: 1,
      total_cents: 120_000,
      currency: 'USD',
    };

    const monthly = buildQuoteProposalEmail({
      quote: baseQuote,
      lineItems: [{ name: 'License', quantity: 1, line_total_cents: 120_000, billing_frequency: 'monthly' }],
      buyerRoomUrl: 'https://portals.archway.example/q/pt1.org.abc.sig',
    });
    const annual = buildQuoteProposalEmail({
      quote: baseQuote,
      lineItems: [{ name: 'License', quantity: 1, line_total_cents: 120_000, billing_frequency: 'annual' }],
      buyerRoomUrl: 'https://portals.archway.example/q/pt1.org.abc.sig',
    });

    assert.notEqual(monthly.text, annual.text);
    assert.notEqual(monthly.html, annual.html);

    assert.match(monthly.text, /Monthly billing/);
    assert.match(monthly.text, /License \(Qty 1\): USD 1,200\.00 \/mo \(Monthly\)/);
    assert.match(monthly.text, /Monthly recurring: USD 1,200\.00 \/mo/);
    assert.match(monthly.text, /Due initially: USD 1,200\.00/);
    assert.match(monthly.text, /Total contract value \(1 month\): USD 1,200\.00/);
    assert.match(monthly.html ?? '', /Monthly/);
    assert.match(monthly.html ?? '', /USD 1,200\.00 \/mo/);

    assert.match(annual.text, /Annual billing/);
    assert.match(annual.text, /License \(Qty 1\): USD 1,200\.00 \/yr \(Annual\)/);
    assert.match(annual.text, /Annual recurring: USD 1,200\.00 \/yr/);
    assert.match(annual.text, /Due initially: USD 1,200\.00/);
    assert.match(annual.text, /Total contract value \(12 months\): USD 1,200\.00/);
    assert.match(annual.html ?? '', /Annual/);
    assert.match(annual.html ?? '', /USD 1,200\.00 \/yr/);
  });

  it('renders full mixed SaaS commercial breakdown (one-time + monthly + annual + initial due + TCV)', () => {
    const mixed = buildQuoteProposalEmail({
      quote: {
        title: 'Enterprise SaaS Package',
        version_num: 2,
        total_cents: 420_000,
        currency: 'USD',
      },
      lineItems: [
        { name: 'Onboarding Setup', quantity: 1, line_total_cents: 250_000, billing_interval: 'one_time' },
        { name: 'Team Seats', quantity: 10, line_total_cents: 50_000, billing_interval: 'monthly' },
        { name: 'Platform Core', quantity: 1, line_total_cents: 120_000, billing_interval: 'annual' },
      ],
    });

    assert.match(mixed.text, /Onboarding Setup \(Qty 1\): USD 2,500\.00 \(One-time\)/);
    assert.match(mixed.text, /Team Seats \(Qty 10\): USD 500\.00 \/mo \(Monthly\)/);
    assert.match(mixed.text, /Platform Core \(Qty 1\): USD 1,200\.00 \/yr \(Annual\)/);
    assert.match(mixed.text, /One-time: USD 2,500\.00/);
    assert.match(mixed.text, /Monthly recurring: USD 500\.00 \/mo/);
    assert.match(mixed.text, /Annual recurring: USD 1,200\.00 \/yr/);
    assert.match(mixed.text, /Due initially: USD 4,200\.00/);
    assert.match(mixed.text, /Total contract value \(12 months\): USD 9,700\.00/);

    assert.ok(mixed.html);
    assert.match(mixed.html, /<th>Billing<\/th>|<th[^>]*>Billing<\/th>/);
    assert.match(mixed.html, /USD 2,500\.00 one-time/);
    assert.match(mixed.html, /USD 500\.00 \/mo/);
    assert.match(mixed.html, /USD 1,200\.00 \/yr/);
    assert.match(mixed.html, /Due initially/);
    assert.match(mixed.html, /Total contract value \(12 mo\)/);
    assert.match(mixed.html, /USD 9,700\.00/);
  });

  it('preserves JPY (0-decimal) and KWD (3-decimal) precision across recurring billing labels', () => {
    const jpyMonthly = buildQuoteProposalEmail({
      quote: { title: 'Tokyo Seats', version_num: 1, total_cents: 25_000, currency: 'JPY' },
      lineItems: [{ name: 'Seat Pack', quantity: 1, line_total_cents: 25_000, billing_frequency: 'monthly' }],
    });
    const jpyAnnual = buildQuoteProposalEmail({
      quote: { title: 'Tokyo Seats', version_num: 1, total_cents: 25_000, currency: 'JPY' },
      lineItems: [{ name: 'Seat Pack', quantity: 1, line_total_cents: 25_000, billing_frequency: 'annual' }],
    });
    assert.notEqual(jpyMonthly.text, jpyAnnual.text);
    assert.match(jpyMonthly.text, /JPY 25,000 \/mo/);
    assert.match(jpyAnnual.text, /JPY 25,000 \/yr/);

    const kwdAnnual = buildQuoteProposalEmail({
      quote: { title: 'Kuwait Core', version_num: 1, total_cents: 12_500, currency: 'KWD' },
      lineItems: [{ name: 'Core License', quantity: 1, line_total_cents: 12_500, billing_frequency: 'annual' }],
    });
    assert.match(kwdAnnual.text, /KWD 12\.500 \/yr/);
  });
});
