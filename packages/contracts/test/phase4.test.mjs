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

  const attio = parseIncumbentCrmExport('attio', {
    companiesCsv: 'Record ID,Name,Domains,Categories,Estimated ARR,HQ City\natt_co_1,Nordic Grid,"nordicgrid.eu, nordicgrid.com",Energy,240000,Stockholm',
    peopleCsv: 'Record ID,Name,Email addresses,Job title,Company,Lists,LinkedIn\natt_pe_1,Astrid Lindqvist,"astrid@nordicgrid.eu; personal@gmail.com",VP Sales,Nordic Grid,"EMEA Targets, Founders",https://linkedin.com/in/astrid',
    dealsCsv: 'Record ID,Name,Stage,Value,Currency,Close Date,Associated company,Associated people,Deal Source\natt_de_1,Nordic Annual License,Negotiation,€85000,EUR,2027-03-15,Nordic Grid,Astrid Lindqvist <astrid@nordicgrid.eu>,Outbound',
  });
  assert.equal(attio.source, 'attio');
  assert.equal(attio.companies.length, 1);
  assert.equal(attio.companies[0].domain_norm, 'nordicgrid.eu');
  assert.equal(attio.companies[0].industry, 'Energy');
  assert.equal(attio.companies[0].arr_cents, 24_000_000);
  assert.deepEqual(attio.companies[0].external_refs, { attio_id: 'att_co_1' });
  assert.equal(attio.companies[0].custom_fields.hq_city, 'Stockholm');
  assert.equal(attio.people[0].primary_email_norm, 'astrid@nordicgrid.eu');
  assert.equal(attio.people[0].company_name, 'Nordic Grid');
  assert.deepEqual(attio.people[0].external_refs, { attio_id: 'att_pe_1' });
  assert.equal(attio.people[0].custom_fields.linkedin, 'https://linkedin.com/in/astrid');
  assert.deepEqual(attio.listAssignments.map((a) => a.listSlug), ['emea_targets', 'founders']);
  assert.equal(attio.deals[0].stage_slug, 'negotiation');
  assert.equal(attio.deals[0].amount_cents, 8_500_000);
  assert.equal(attio.deals[0].currency, 'EUR');
  assert.equal(attio.deals[0].contact_email, 'astrid@nordicgrid.eu');
  assert.deepEqual(attio.deals[0].external_refs, { attio_id: 'att_de_1' });
  assert.equal(attio.deals[0].custom_fields.deal_source, 'Outbound');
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

test('quote PDF keeps all items across pages, renders discounts/subtotal, wraps text, and encodes WinAnsi Unicode', () => {
  const bytes = renderQuotePdfBuffer({
    brandName: 'Müller & Söhne — Zürich',
    quoteTitle: 'Enterprise Deployment Proposal',
    versionNum: 3,
    status: 'sent',
    companyName: 'Café Łódź Procurement GmbH',
    currency: 'EUR',
    totalCents: 11_750,
    notes: 'Net-30 invoice terms apply to all regional warehouses in Zürich and Łódź without hidden surcharges.',
    lineItems: [
      {
        name: 'Enterprise Platform Subscription with Dedicated Cold-Chain Telemetry',
        quantity: 2,
        unit_price_cents: 5000,
        discount_bps: 1000,
        line_total_cents: 9000,
      },
      ...Array.from({ length: 54 }, (_, i) => ({
        name: 'Regional Sensor Kit ' + (i + 1),
        quantity: 1,
        unit_price_cents: 50,
        line_total_cents: 50,
      })),
    ],
  });
  const text = new TextDecoder().decode(bytes);
  assert.ok(text.startsWith('%PDF-1.4\n'));
  assert.ok(text.includes('/WinAnsiEncoding'));
  const countMatch = text.match(/\/Count (\d+)/);
  assert.ok(countMatch && Number(countMatch[1]) >= 2, `Expected multi-page /Count >= 2, got ${countMatch?.[0]}`);
  assert.match(text, /Regional Sensor Kit 1\b/);
  assert.match(text, /Regional Sensor Kit 54\b/);
  assert.doesNotMatch(text, /Valid through/i);
  assert.ok(text.includes('(10% discount) Tj'));
  assert.ok(text.includes('(Subtotal) Tj'));
  assert.ok(text.includes('(\\200127.00) Tj'));
  assert.ok(text.includes('(Total discounts) Tj'));
  assert.ok(text.includes('(-\\2009.50) Tj'));
  assert.ok(text.includes('(Total  \\200117.50) Tj'));
  assert.ok(text.includes('<80> <20AC>'));
  assert.ok(text.includes('<97> <2014>'));
  assert.ok(text.includes('<FC> <00FC>'));
  assert.ok(text.includes('Caf\\351 L\\363dz Procurement GmbH'));
  assert.ok(text.includes('(Notes) Tj'));
  assert.ok(text.includes('warehouses'));
  assert.ok(text.includes('surcharges.'));

  const gbpPdf = new TextDecoder().decode(renderQuotePdfBuffer({
    quoteTitle: 'UK Order', versionNum: 1, status: 'sent', companyName: 'London Tea',
    currency: 'GBP', totalCents: 250_000, lineItems: [{ name: 'Crate', quantity: 1, unit_price_cents: 250_000, line_total_cents: 250_000 }],
  }));
  assert.ok(gbpPdf.includes('(Total  \\2432,500.00) Tj'));
  assert.ok(gbpPdf.includes('<A3> <00A3>'));

  const jpyPdf = new TextDecoder().decode(renderQuotePdfBuffer({
    quoteTitle: 'JP Order', versionNum: 1, status: 'sent', companyName: 'Tokyo Coffee',
    currency: 'JPY', totalCents: 50_000, lineItems: [{ name: 'Box', quantity: 1, unit_price_cents: 50_000, line_total_cents: 50_000 }],
  }));
  assert.ok(jpyPdf.includes('(Total  \\245500.00) Tj'));
  assert.ok(jpyPdf.includes('<A5> <00A5>'));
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
