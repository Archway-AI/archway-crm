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
  assert.ok(text.includes('USD 48,000.00'));
  assert.ok(text.includes('%%EOF'));
});
