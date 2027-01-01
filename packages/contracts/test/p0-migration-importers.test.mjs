import assert from 'node:assert/strict';
import test from 'node:test';
import {
  migrationImportRequestSchema,
  parseIncumbentCrmExport,
  parseMoneyCents,
} from '../dist/index.js';

test('P0-1: partial deal and company re-imports preserve field presence without synthesizing destructive defaults', () => {
  const full = parseIncumbentCrmExport('hubspot', {
    dealsCsv: 'Record ID,Deal Name,Deal Stage,Amount,Currency\n42,Annual,Closed Won,12000,EUR',
  });
  assert.equal(full.deals.length, 1);
  assert.equal(full.deals[0].title, 'Annual');
  assert.equal(full.deals[0].stage_slug, 'closed_won');
  assert.equal(full.deals[0].status, 'won');
  assert.equal(full.deals[0].amount_cents, 1_200_000);
  assert.equal(full.deals[0].currency, 'EUR');
  assert.deepEqual(full.deals[0].external_refs, { hubspot_id: '42' });
  assert.equal(full.warnings.length, 0);

  const partialDeal = parseIncumbentCrmExport('hubspot', {
    dealsCsv: 'Record ID,Deal Name\n42,Renewal',
  });
  assert.equal(partialDeal.deals.length, 1);
  assert.equal(partialDeal.deals[0].title, 'Renewal');
  assert.equal(partialDeal.deals[0].stage_slug, undefined);
  assert.equal(partialDeal.deals[0].status, undefined);
  assert.equal(partialDeal.deals[0].amount_cents, undefined);
  assert.equal(partialDeal.deals[0].currency, undefined);
  assert.equal(partialDeal.deals[0].probability_bps, undefined);
  assert.equal(partialDeal.deals[0].close_date, undefined);
  assert.equal(partialDeal.deals[0].pipeline_slug, undefined);
  assert.deepEqual(partialDeal.deals[0].external_refs, { hubspot_id: '42' });
  assert.ok(Array.isArray(partialDeal.deals[0].present_fields));
  assert.ok(partialDeal.deals[0].present_fields.includes('title'));
  assert.ok(!partialDeal.deals[0].present_fields.includes('stage_slug'));
  assert.ok(!partialDeal.deals[0].present_fields.includes('amount_cents'));
  assert.ok(!partialDeal.deals[0].present_fields.includes('currency'));

  // Explicit zero amount must still be recorded as present with 0 cents
  const explicitZero = parseIncumbentCrmExport('hubspot', {
    dealsCsv: 'Record ID,Deal Name,Amount\n42,Renewal,0',
  });
  assert.equal(explicitZero.deals[0].amount_cents, 0);
  assert.ok(explicitZero.deals[0].present_fields.includes('amount_cents'));

  // Partial company re-import omits name, lifecycle_stage, arr_cents, currency
  const partialCompany = parseIncumbentCrmExport('hubspot', {
    companiesCsv: 'Domain,Industry\nacme.io,Enterprise SaaS',
  });
  assert.equal(partialCompany.companies.length, 1);
  assert.equal(partialCompany.companies[0].domain_norm, 'acme.io');
  assert.equal(partialCompany.companies[0].industry, 'Enterprise SaaS');
  assert.equal(partialCompany.companies[0].name, undefined);
  assert.equal(partialCompany.companies[0].lifecycle_stage, undefined);
  assert.equal(partialCompany.companies[0].arr_cents, undefined);
  assert.equal(partialCompany.companies[0].currency, undefined);
});

test('P0-2: opt-out, unsubscribe, bounce, DNC, and consent columns normalize to operational consent_state across providers', () => {
  const hubspot = parseIncumbentCrmExport('hubspot', {
    peopleCsv: [
      'Email,Opted out of email,Consent State,hs_email_optout,Unsubscribed from all email,Email Opt Out',
      'buyer@co.example,TRUE,withdrawn,,,',
      'unsub@co.example,,,yes,,',
      'allunsub@co.example,,,,1,',
      'optout@co.example,,,,,y',
      'granted@co.example,FALSE,granted,,,',
      'failclosed@co.example,TRUE,granted,,,',
      'unknownflag@co.example,FALSE,,,,',
    ].join('\n'),
  });
  const hsByEmail = new Map(hubspot.people.map((p) => [p.primary_email_norm, p]));
  assert.equal(hsByEmail.get('buyer@co.example')?.consent_state, 'withdrawn');
  assert.equal(hsByEmail.get('buyer@co.example')?.custom_fields.opted_out_of_email, undefined);
  assert.equal(hsByEmail.get('buyer@co.example')?.custom_fields.consent_state, undefined);
  assert.equal(hsByEmail.get('unsub@co.example')?.consent_state, 'withdrawn');
  assert.equal(hsByEmail.get('allunsub@co.example')?.consent_state, 'withdrawn');
  assert.equal(hsByEmail.get('optout@co.example')?.consent_state, 'withdrawn');
  assert.equal(hsByEmail.get('granted@co.example')?.consent_state, 'granted');
  assert.equal(hsByEmail.get('failclosed@co.example')?.consent_state, 'withdrawn');
  assert.equal(hsByEmail.get('unknownflag@co.example')?.consent_state, undefined);

  const salesforce = parseIncumbentCrmExport('salesforce', {
    peopleCsv: [
      'Email,HasOptedOutOfEmail,Do Not Call,Email Opt Out',
      'sf1@co.example,true,,',
      'sf2@co.example,,YES,',
      'sf3@co.example,,,opted_out',
    ].join('\n'),
  });
  assert.deepEqual(
    salesforce.people.map((p) => p.consent_state),
    ['withdrawn', 'withdrawn', 'withdrawn'],
  );

  const multiProvider = parseIncumbentCrmExport('apollo', {
    peopleCsv: [
      'Email,Email Status,Do Not Contact,Unsubscribed,Suppressed,Bounced,Consent State',
      'a1@co.example,bounced,,,,,',
      'a2@co.example,,do_not_contact,,,,',
      'a3@co.example,,,unsubscribed,,,',
      'a4@co.example,,,,suppressed,,',
      'a5@co.example,,,,,1,',
      'a6@co.example,,,,,,subscribed',
      'a7@co.example,,,,,,opted_in',
      'a8@co.example,,,,,,maybe_later',
    ].join('\n'),
  });
  const apByEmail = new Map(multiProvider.people.map((p) => [p.primary_email_norm, p]));
  assert.equal(apByEmail.get('a1@co.example')?.consent_state, 'withdrawn');
  assert.equal(apByEmail.get('a2@co.example')?.consent_state, 'withdrawn');
  assert.equal(apByEmail.get('a3@co.example')?.consent_state, 'withdrawn');
  assert.equal(apByEmail.get('a4@co.example')?.consent_state, 'withdrawn');
  assert.equal(apByEmail.get('a5@co.example')?.consent_state, 'withdrawn');
  assert.equal(apByEmail.get('a6@co.example')?.consent_state, 'granted');
  assert.equal(apByEmail.get('a7@co.example')?.consent_state, 'granted');
  assert.equal(apByEmail.get('a8@co.example')?.consent_state, undefined);
  assert.ok(
    multiProvider.warnings.some((w) => /consent/i.test(w) && w.includes('maybe_later')),
    `Expected warning for unrecognized consent value, got: ${JSON.stringify(multiProvider.warnings)}`,
  );
});

test('P0-3.1: prospect Annual Revenue maps to custom_fields.annual_revenue_cents and never arr_cents', () => {
  const res = parseIncumbentCrmExport('hubspot', {
    companiesCsv: [
      'Name,Domain,Annual Revenue,Estimated Annual Revenue',
      'Big Prospect Co,bigprospect.example,"$5,000,000",',
      'Other Prospect,other.example,,2500000',
    ].join('\n'),
  });
  assert.equal(res.companies.length, 2);
  assert.equal(res.companies[0].arr_cents, undefined);
  assert.equal(res.companies[0].custom_fields.annual_revenue_cents, 500_000_000);
  assert.equal(res.companies[1].arr_cents, undefined);
  assert.equal(res.companies[1].custom_fields.annual_revenue_cents, 250_000_000);

  const quoted = parseIncumbentCrmExport('salesforce', {
    companiesCsv: [
      'Name,Website,AnnualRevenue,Customer ARR',
      'Prospect FiveM,prospect5m.example,"$5,000,000",',
      'Real Customer,customer.example,"$50,000,000","$120,000"',
    ].join('\n'),
  });
  const prospect = quoted.companies.find((c) => c.domain_norm === 'prospect5m.example');
  const customer = quoted.companies.find((c) => c.domain_norm === 'customer.example');
  assert.equal(prospect?.arr_cents, undefined);
  assert.equal(prospect?.custom_fields.annual_revenue_cents, 500_000_000);
  assert.equal(customer?.arr_cents, 12_000_000);
  assert.equal(customer?.custom_fields.annual_revenue_cents, 5_000_000_000);

  const contracted = parseIncumbentCrmExport('hubspot', {
    companiesCsv: 'Name,Domain,Contracted ARR,arr_cents\nAlpha,alpha.example,48000,\nBeta,beta.example,,3600000',
  });
  assert.equal(contracted.companies[0].arr_cents, 4_800_000);
  assert.equal(contracted.companies[1].arr_cents, 3_600_000);
});

test('P0-3.3: parseMoneyCents handles US/EU monetary formats, detects ambiguous numbers, and warns on invalid dates/currencies/stages', () => {
  assert.equal(parseMoneyCents('$1,234.56'), 123_456);
  assert.equal(parseMoneyCents('1.234,56', { numberFormat: 'auto', currency: 'EUR' }), 123_456);
  assert.equal(parseMoneyCents('€1.234,56'), 123_456);
  assert.equal(parseMoneyCents('1 234,56'), 123_456);
  assert.equal(parseMoneyCents('1234,56'), 123_456);
  assert.equal(parseMoneyCents('1.234', { numberFormat: 'eu' }), 123_400);
  assert.equal(parseMoneyCents('1.234', { numberFormat: 'us' }), 123);
  assert.equal(parseMoneyCents('1,234', { numberFormat: 'us' }), 123_400);
  assert.equal(parseMoneyCents('1,234', { numberFormat: 'eu' }), 123);

  const euBundle = parseIncumbentCrmExport('hubspot', {
    dealsCsv: [
      'Record ID,Deal Name,Deal Stage,Amount,Currency,Close Date',
      'eu1,Berlin License,Negotiation,"1.234,56",EUR,2027-06-15',
      'eu2,Paris License,Negotiation,"€1.234,56",EUR,2027-06-16',
      'eu3,Lyon License,Negotiation,"1 234,56",EUR,2027-06-17',
      'eu4,Madrid License,Negotiation,"1234,56",EUR,2027-06-18',
    ].join('\n'),
  });
  assert.deepEqual(
    euBundle.deals.map((d) => d.amount_cents),
    [123_456, 123_456, 123_456, 123_456],
  );
  assert.equal(euBundle.warnings.length, 0);

  // Ambiguous monetary values under auto + invalid money + invalid date + unknown currency + unmapped stage emit explicit warnings
  const noisy = parseIncumbentCrmExport('hubspot', {
    dealsCsv: [
      'Record ID,Deal Name,Deal Stage,Amount,Currency,Close Date',
      'amb1,Ambiguous Dot,Discovery,1.234,EUR,2027-05-01',
      'amb2,Ambiguous Comma,Discovery,"1,234",USD,2027-05-01',
      'bad1,Bad Fields,Warp Speed,TBD,EURO,2027-02-31',
    ].join('\n'),
  });
  assert.ok(noisy.warnings.some((w) => /ambiguous/i.test(w) && w.includes('1.234')), JSON.stringify(noisy.warnings));
  assert.ok(noisy.warnings.some((w) => /ambiguous/i.test(w) && w.includes('1,234')), JSON.stringify(noisy.warnings));
  assert.ok(noisy.warnings.some((w) => /invalid.*amount|monetary/i.test(w) && w.includes('TBD')), JSON.stringify(noisy.warnings));
  assert.ok(noisy.warnings.some((w) => /currency/i.test(w) && w.includes('EURO')), JSON.stringify(noisy.warnings));
  assert.ok(noisy.warnings.some((w) => /date/i.test(w) && w.includes('2027-02-31')), JSON.stringify(noisy.warnings));
  assert.ok(noisy.warnings.some((w) => /stage/i.test(w) && w.includes('Warp Speed')), JSON.stringify(noisy.warnings));

  // Explicit numberFormat resolves 1.234 / 1,234 with zero ambiguity warnings
  const explicitEu = parseIncumbentCrmExport(
    'hubspot',
    { dealsCsv: 'Deal Name,Deal Stage,Amount,Currency\nD1,Discovery,1.234,EUR' },
    { numberFormat: 'eu' },
  );
  assert.equal(explicitEu.deals[0].amount_cents, 123_400);
  assert.equal(explicitEu.warnings.length, 0);

  // Explicit probability column parsed cleanly
  const probBundle = parseIncumbentCrmExport('salesforce', {
    dealsCsv: 'Name,StageName,Amount,Probability\nP1,Discovery,50000,65%\nP2,Discovery,50000,0.4',
  });
  assert.equal(probBundle.deals[0].probability_bps, 6500);
  assert.equal(probBundle.deals[1].probability_bps, 4000);
});

test('migrationImportRequestSchema accepts dry_run, number_format, and confirm_ambiguous_matches', () => {
  const parsed = migrationImportRequestSchema.parse({
    source: 'hubspot',
    deals_csv: 'Record ID,Deal Name\n42,Renewal',
    dry_run: true,
    number_format: 'eu',
    confirm_ambiguous_matches: true,
  });
  assert.equal(parsed.dry_run, true);
  assert.equal(parsed.number_format, 'eu');
  assert.equal(parsed.confirm_ambiguous_matches, true);
});
