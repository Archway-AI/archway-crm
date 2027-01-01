import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildFilterFromChips,
  parseCsvRecords,
  parseNaturalLanguageFilter,
} from '../dist/index.js';

test('parseNaturalLanguageFilter compiles enterprise deal query into FilterNode AST + chips', () => {
  const res = parseNaturalLanguageFilter('deal', 'open deals > $25k in proposal closing this quarter largest first', {
    now: new Date('2026-11-15T12:00:00Z'),
  });

  assert.equal(res.sort?.field, 'amount_cents');
  assert.equal(res.sort?.dir, 'desc');
  assert.ok(res.chips.length >= 4, `expected >= 4 chips, got ${res.chips.length}`);

  const fields = new Set(res.chips.map((c) => c.field));
  assert.ok(fields.has('amount_cents'));
  assert.ok(fields.has('close_date'));
  assert.ok(fields.has('status'));
  assert.ok(fields.has('stage_slug'));

  assert.equal(res.filter?.op, 'and');

  // Removing a chip rebuilds the AST cleanly
  const withoutStage = res.chips.filter((c) => c.field !== 'stage_slug');
  const rebuilt = buildFilterFromChips(withoutStage);
  assert.equal(rebuilt?.op, 'and');
  assert.equal(rebuilt.children.length, withoutStage.length);
});

test('parseNaturalLanguageFilter supports shorthand tokens and custom money fields', () => {
  const res = parseNaturalLanguageFilter('wholesale_contract', 'tier:enterprise annual_commitment>=50k sort:annual_commitment:desc', {
    customFields: [
      { slug: 'tier', label: 'Tier', field_type: 'select' },
      { slug: 'annual_commitment', label: 'Annual Commitment', field_type: 'money' },
    ],
  });

  assert.equal(res.chips.length, 2);
  assert.deepEqual(res.chips[0]?.node, { op: 'gte', field: 'annual_commitment', value: 5000000 });
  assert.deepEqual(res.chips[1]?.node, { op: 'eq', field: 'tier', value: 'enterprise' });
  assert.deepEqual(res.sort, { field: 'annual_commitment', dir: 'desc' });
});

test('parseNaturalLanguageFilter parses warm intros for people', () => {
  const res = parseNaturalLanguageFilter('person', 'warm intros warmest');
  assert.equal(res.chips.length, 1);
  assert.deepEqual(res.chips[0]?.node, { op: 'gte', field: 'relationship_score', value: 50 });
  assert.deepEqual(res.sort, { field: 'relationship_score', dir: 'desc' });
});

test('parseCsvRecords handles quoted commas, dollar parsing, revenue separation, consent, and header aliases', () => {
  const csv = [
    'Company Name,Website,Industry,Annual Revenue,Customer ARR',
    '"Acme, Inc.",https://www.acme.com,Beverage,"$1,250,000","$120,000"',
    'Northwind Coffee,northwind.co,Roasting,450000,',
  ].join('\n');

  const parsed = parseCsvRecords(csv, 'company');
  assert.equal(parsed.rawRowCount, 2);
  assert.deepEqual(parsed.rows[0], {
    name: 'Acme, Inc.',
    domain_norm: 'https://www.acme.com',
    industry: 'Beverage',
    arr_cents: 12_000_000,
    custom_fields: {
      annual_revenue_cents: 125_000_000,
    },
  });
  assert.deepEqual(parsed.rows[1], {
    name: 'Northwind Coffee',
    domain_norm: 'northwind.co',
    industry: 'Roasting',
    custom_fields: {
      annual_revenue_cents: 45_000_000,
    },
  });

  const moneyDeals = parseCsvRecords(
    'Deal Name,Amount,amount_cents\nFive Thousand,5000,\nFive Thousand One,5001,\nExact Cents,,12345',
    'deal',
  );
  assert.equal(moneyDeals.rows[0]?.amount_cents, 500_000);
  assert.equal(moneyDeals.rows[1]?.amount_cents, 500_100);
  assert.equal(moneyDeals.rows[2]?.amount_cents, 12_345);

  const consentPeople = parseCsvRecords(
    'Work Email,Unsubscribed,Do Not Contact,Opted out of email: Marketing Information\nalice@example.com,Yes,true,\nbob@example.com,No,false,TRUE',
    'person',
  );
  assert.equal(consentPeople.rows[0]?.primary_email_norm, 'alice@example.com');
  assert.equal(consentPeople.rows[0]?.consent_state, 'withdrawn');
  assert.equal(consentPeople.rows[0]?.custom_fields, undefined);
  assert.equal(consentPeople.rows[1]?.primary_email_norm, 'bob@example.com');
  assert.equal(consentPeople.rows[1]?.consent_state, 'withdrawn');
  assert.equal(consentPeople.rows[1]?.custom_fields, undefined);
});

test('parseCsvRecords places non-standard columns into custom_fields for standard objects while keeping custom/raw objects flat', () => {
  const companyCsv = [
    'Company Name,Domain,Industry,HQ City,Account Tier,custom_fields',
    'Nordic Grid,nordicgrid.eu,Energy,Stockholm,Enterprise,"{""source_tag"":""csv_2026""}"',
  ].join('\n');
  const companies = parseCsvRecords(companyCsv, 'company');
  assert.deepEqual(companies.rows[0], {
    name: 'Nordic Grid',
    domain_norm: 'nordicgrid.eu',
    industry: 'Energy',
    custom_fields: {
      hq_city: 'Stockholm',
      account_tier: 'Enterprise',
      source_tag: 'csv_2026',
    },
  });

  const personCsv = [
    'First Name,Last Name,Email,Phone,LinkedIn URL,Region',
    'Astrid,Lind,astrid@nordicgrid.eu,+46 70 123 4567,https://linkedin.com/in/astrid,EMEA',
  ].join('\n');
  const people = parseCsvRecords(personCsv, 'person', { Region: 'custom_fields.sales_region' });
  assert.deepEqual(people.rows[0], {
    first_name: 'Astrid',
    last_name: 'Lind',
    primary_email_norm: 'astrid@nordicgrid.eu',
    custom_fields: {
      phone: '+46 70 123 4567',
      linkedin_url: 'https://linkedin.com/in/astrid',
      sales_region: 'EMEA',
    },
  });

  const dealCsv = [
    'Deal Name,Stage,Amount,Deal Source,Renewal Quarter',
    'Nordic Annual,proposal,95000,Outbound,2027-Q1',
  ].join('\n');
  const deals = parseCsvRecords(dealCsv, 'deal');
  assert.deepEqual(deals.rows[0], {
    title: 'Nordic Annual',
    stage_slug: 'proposal',
    amount_cents: 9_500_000,
    custom_fields: {
      deal_source: 'Outbound',
      renewal_quarter: '2027-Q1',
    },
  });

  // Non-standard / raw_import objects preserve top-level columns unchanged
  const raw = parseCsvRecords('Name,HQ City\nNordic Grid,Stockholm', 'raw_import');
  assert.deepEqual(raw.rows[0], { name: 'Nordic Grid', hq_city: 'Stockholm' });
  const customObj = parseCsvRecords('Contract Code,Tier\nC-100,Enterprise', 'wholesale_contract');
  assert.deepEqual(customObj.rows[0], { contract_code: 'C-100', tier: 'Enterprise' });
});

test('parseCsvRecords merges two custom headers mapped to consent_state fail-closed', () => {
  const csv = [
    'Email,Flag A,Flag B',
    'alice@example.com,withdrawn,granted',
    'bob@example.com,granted,withdrawn',
    'carol@example.com,unknown,granted',
    'dan@example.com,unknown,unknown',
  ].join('\n');
  const parsed = parseCsvRecords(csv, 'person', {
    'Flag A': 'consent_state',
    'Flag B': 'consent_state',
  });
  assert.deepEqual(
    parsed.rows.map((r) => [r.primary_email_norm, r.consent_state]),
    [
      ['alice@example.com', 'withdrawn'],
      ['bob@example.com', 'withdrawn'],
      ['carol@example.com', 'granted'],
      ['dan@example.com', 'unknown'],
    ],
  );
});
