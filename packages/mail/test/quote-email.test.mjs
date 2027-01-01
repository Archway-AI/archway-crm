import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildQuoteAcceptedEmail, buildQuoteProposalEmail } from '../dist/index.js';

describe('@archwayai/crm-mail quote proposal email builder', () => {
  it('renders buyer room URL, PDF URL, and formatted line items in both text and HTML', () => {
    const rendered = buildQuoteProposalEmail({
      quote: {
        title: 'Northstar <Q2> Wholesale',
        version_num: 3,
        total_cents: 250000,
        currency: 'USD',
      },
      lineItems: [
        { name: 'Roaster Tier & Support', quantity: 2, line_total_cents: 200000 },
        { name: 'Onboarding Setup', quantity: 1, line_total_cents: 50000 },
      ],
      buyerRoomUrl: 'https://portals.archway.example/q/pt1.org_a.abc123.sig',
      pdfUrl: 'https://api.archway.example/v1/public/quotes/pt1.org_a.abc123.sig/pdf',
    });

    assert.equal(rendered.subject, 'Quote v3: Northstar <Q2> Wholesale');
    assert.match(rendered.text, /Quote v3 \(USD 2500\.00\)/);
    assert.match(rendered.text, /- Roaster Tier & Support \(Qty 2\): USD 2000\.00/);
    assert.match(rendered.text, /- Onboarding Setup \(Qty 1\): USD 500\.00/);
    assert.match(rendered.text, /Review & Accept Quote: https:\/\/portals\.archway\.example\/q\/pt1\.org_a\.abc123\.sig/);
    assert.match(rendered.text, /Download PDF: https:\/\/api\.archway\.example\/v1\/public\/quotes\/pt1\.org_a\.abc123\.sig\/pdf/);
    assert.ok(rendered.html);
    assert.match(rendered.html, /Northstar &lt;Q2&gt; Wholesale/);
    assert.match(rendered.html, /Roaster Tier &amp; Support/);
    assert.match(rendered.html, /href="https:\/\/portals\.archway\.example\/q\/pt1\.org_a\.abc123\.sig"/);
    assert.match(rendered.html, /href="https:\/\/api\.archway\.example\/v1\/public\/quotes\/pt1\.org_a\.abc123\.sig\/pdf"/);
    assert.match(rendered.html, /USD 2500\.00/);
  });

  it('caps line items at 15 and strips unsafe non-http(s) URLs', () => {
    const lineItems = Array.from({ length: 18 }, (_, i) => ({
      name: `Item ${i + 1}`,
      quantity: 1,
      line_total_cents: 1000,
    }));
    const rendered = buildQuoteProposalEmail({
      quote: { title: 'Bulk Order', version_num: 1, total_cents: 18000, currency: 'USD' },
      lineItems,
      buyerRoomUrl: 'javascript:alert(1)',
      pdfUrl: 'data:text/html,evil',
    });

    assert.match(rendered.text, /Item 15/);
    assert.doesNotMatch(rendered.text, /Item 16/);
    assert.match(rendered.text, /\.\.\.and 3 more item\(s\) in the buyer room/);
    assert.doesNotMatch(rendered.text, /javascript:|data:/i);
    assert.doesNotMatch(rendered.html ?? '', /javascript:|data:/i);
    assert.match(rendered.html ?? '', /And 3 more item\(s\) in the buyer room\./);
  });

  it('falls back to plain text when no links or line items are provided and formats acceptance receipts', () => {
    const minimal = buildQuoteProposalEmail({
      quote: { title: 'Minimal', version_num: 1, total_cents: null, currency: 'USD' },
    });
    assert.equal(minimal.html, undefined);
    assert.equal(minimal.text, 'Please review Quote v1. Reply directly to this email to discuss terms.');

    const accepted = buildQuoteAcceptedEmail(
      { title: 'Minimal', version_num: 1, total_cents: 1234, currency: 'USD' },
      'Maya Chen',
    );
    assert.equal(accepted.subject, 'Confirmation: Accepted Minimal');
    assert.match(accepted.text, /Thank you Maya Chen\. Your acceptance of Quote v1 \(USD 12\.34\) has been recorded\./);
  });
});
