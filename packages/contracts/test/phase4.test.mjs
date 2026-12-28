import assert from 'node:assert/strict';
import test from 'node:test';
import { parseIncumbentCrmExport } from '../dist/index.js';
import { renderQuotePdfBuffer } from '../dist/server.js';

test('parseIncumbentCrmExport normalizes Salesforce, HubSpot, and Folk CRM exports preserving custom fields & Folk lists', () => {
  const sfdc = parseIncumbentCrmExport('salesforce', {
    companiesCsv: 'Id,Name,Website,Industry,AnnualRevenue,Custom_Region__c\n001A,Acme Corp,https://acme.io,Beverage,1500000,West',
    peopleCsv: 'Id,FirstName,LastName,Email,Title,Account Name\n003A,Maya,Chen,maya@acme.io,VP Buying,Acme Corp',
    dealsCsv: 'Name,StageName,Amount,CloseDate,Account Name\nAcme Q1 Deal,Proposal/Price Quote,48000,2027-01-31,Acme Corp',
  });
  assert.equal(sfdc.companies.length, 1);
  assert.equal(sfdc.companies[0].arr_cents, 150_000_000);
  assert.equal(sfdc.companies[0].custom_fields.custom_region__c, 'West');
  assert.equal(sfdc.deals[0].stage_slug, 'proposal');
  assert.equal(sfdc.deals[0].amount_cents, 4_800_000);

  const folk = parseIncumbentCrmExport('folk', {
    peopleCsv: 'Full Name,Email,Company,Groups,Job Title\nDevon Patel,devon@pacific.co,Pacific Craft,"Q1 Buyers;VIP Partners",Director',
  });
  assert.equal(folk.people.length, 1);
  assert.equal(folk.people[0].first_name, 'Devon');
  assert.equal(folk.people[0].last_name, 'Patel');
  assert.equal(folk.listAssignments.length, 2);
  assert.equal(folk.listAssignments[0].listSlug, 'q1_buyers');
});

test('renderQuotePdfBuffer generates a valid binary PDF 1.4 document with exact line items & totals', () => {
  const bytes = renderQuotePdfBuffer({
    brandName: 'Fieldwork Goods', supportEmail: 'help@example.test',
    quoteTitle: 'Northstar Wholesale Quote',
    versionNum: 2,
    status: 'sent',
    companyName: 'Northstar Roasters',
    currency: 'USD',
    totalCents: 4_800_000,
    expiresAt: '2027-01-15T00:00:00Z',
    lineItems: [
      { name: 'Single-Origin Pallet', sku: 'SKU-48', quantity: 20, unit_price_cents: 240_000, line_total_cents: 4_800_000 },
    ],
  });
  const text = new TextDecoder().decode(bytes);
  assert.ok(text.startsWith('%PDF-1.4\n'));
  assert.ok(text.includes('Northstar Roasters'));
  assert.equal(text.split('Fieldwork Goods').length, 3);
  assert.ok(text.includes('help@example.test'));
  assert.ok(!text.includes('SKU-48'));
  assert.ok(text.includes('Total  $48,000.00'));
  assert.ok(text.includes('15 Jan 2027'));
  assert.ok(text.includes('US dollars'));
  assert.ok(text.includes('%%EOF'));
});

test('quote PDF keeps all items across pages and omits an unspecified expiry', () => {
  const bytes = renderQuotePdfBuffer({
    quoteTitle: 'Delivery', versionNum: 1, status: 'sent', companyName: 'Example',
    currency: 'USD', totalCents: 5000,
    lineItems: Array.from({ length: 50 }, (_, i) => ({
      name: 'Item ' + i, quantity: 1, unit_price_cents: 100, line_total_cents: 100,
    })),
  });
  const text = new TextDecoder().decode(bytes);
  assert.match(text, /Item 49/);
  assert.doesNotMatch(text, /Valid through/i);
  assert.ok(text.match(/\/Type \/Page\b/g).length > 1);
});

test('quote headings use semibold Instrument Sans and the middle dot has its own character mapping', () => {
  const pdf = new TextDecoder().decode(renderQuotePdfBuffer({
    brandName: 'Fieldwork', quoteTitle: 'Spring', versionNum: 7, status: 'sent',
    companyName: 'Example', currency: 'USD', totalCents: 100, lineItems: [],
  }));
  assert.ok(pdf.includes('/InstrumentSans-Semibold'));
  assert.ok(pdf.includes('/FontWeight 600'));
  assert.ok(pdf.includes('<B7> <00B7>'));
  for (const text of ['Fieldwork', 'Spring', 'Total  $1.00']) {
    assert.ok(pdf.split('\n').some(line => line.includes('/F2 ') && line.includes('(' + text + ') Tj')));
  }
});
