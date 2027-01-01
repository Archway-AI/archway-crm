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

  // Explicit probability column parsed cleanly (generic + HubSpot hs_deal_stage_probability)
  const probBundle = parseIncumbentCrmExport('salesforce', {
    dealsCsv: [
      'Name,StageName,Amount,Probability',
      'P1,Discovery,50000,65%',
      'P2,Discovery,50000,0.4',
      'P3,Discovery,50000,1',
      'P4,Closed Won,50000,1.0',
      'P5,Discovery,50000,25',
      'P6,Closed Won,50000,100',
    ].join('\n'),
  });
  assert.deepEqual(
    probBundle.deals.map((d) => d.probability_bps),
    [6500, 4000, 100, 10000, 2500, 10000],
  );
  assert.equal(probBundle.warnings.length, 0);

  // HubSpot hs_deal_stage_probability is a native 0..1 fraction (0, 0.2, 0.8, 1, 1.0) plus percent strings
  const hsProbBundle = parseIncumbentCrmExport('hubspot', {
    dealsCsv: [
      'Record ID,Deal Name,Deal Stage,Amount,hs_deal_stage_probability',
      'h1,Lost Deal,Closed Lost,10000,0',
      'h2,Qual Deal,Qualification,10000,0.2',
      'h3,Neg Deal,Negotiation,10000,0.8',
      'h4,Won Int Deal,Closed Won,10000,1',
      'h5,Won Dec Deal,Closed Won,10000,1.0',
      'h6,Pct Deal,Negotiation,10000,80%',
    ].join('\n'),
  });
  assert.deepEqual(
    hsProbBundle.deals.map((d) => d.probability_bps),
    [0, 2000, 8000, 10000, 10000, 8000],
  );
  assert.equal(hsProbBundle.warnings.length, 0);
});

test('P0-2 regression: hs_email_bounce integer counts >= 1 suppress repeat-bounced contacts and marketing_consent/email_consent interpret explicit booleans', () => {
  const bounceBundle = parseIncumbentCrmExport('hubspot', {
    peopleCsv: [
      'Email,hs_email_bounce',
      'zero@b.example,0',
      'one@b.example,1',
      'two@b.example,2',
      'three@b.example,3',
    ].join('\n'),
  });
  const byBounceEmail = new Map(bounceBundle.people.map((p) => [p.primary_email_norm, p]));
  assert.equal(byBounceEmail.get('zero@b.example')?.consent_state, undefined);
  assert.equal(byBounceEmail.get('one@b.example')?.consent_state, 'withdrawn');
  assert.equal(byBounceEmail.get('two@b.example')?.consent_state, 'withdrawn');
  assert.equal(byBounceEmail.get('three@b.example')?.consent_state, 'withdrawn');
  assert.equal(bounceBundle.warnings.length, 0, JSON.stringify(bounceBundle.warnings));

  const boolConsentBundle = parseIncumbentCrmExport('hubspot', {
    peopleCsv: [
      'Email,Marketing Consent,Email Consent',
      'mc_f@c.example,false,',
      'mc_no@c.example,no,',
      'mc_0@c.example,0,',
      'mc_n@c.example,n,',
      'mc_t@c.example,true,',
      'mc_yes@c.example,yes,',
      'mc_1@c.example,1,',
      'mc_y@c.example,y,',
      'mc_active@c.example,active,',
      'ec_f@c.example,,false',
      'ec_no@c.example,,no',
      'ec_0@c.example,,0',
      'ec_n@c.example,,n',
      'ec_t@c.example,,true',
      'ec_yes@c.example,,yes',
      'ec_1@c.example,,1',
      'ec_y@c.example,,y',
    ].join('\n'),
  });
  const byConsentEmail = new Map(boolConsentBundle.people.map((p) => [p.primary_email_norm, p]));
  for (const email of [
    'mc_f@c.example', 'mc_no@c.example', 'mc_0@c.example', 'mc_n@c.example',
    'ec_f@c.example', 'ec_no@c.example', 'ec_0@c.example', 'ec_n@c.example',
  ]) {
    assert.equal(byConsentEmail.get(email)?.consent_state, 'withdrawn', `Expected withdrawn for ${email}`);
  }
  for (const email of [
    'mc_t@c.example', 'mc_yes@c.example', 'mc_1@c.example', 'mc_y@c.example',
    'ec_t@c.example', 'ec_yes@c.example', 'ec_1@c.example', 'ec_y@c.example',
  ]) {
    assert.equal(byConsentEmail.get(email)?.consent_state, 'granted', `Expected granted for ${email}`);
  }
  assert.equal(byConsentEmail.get('mc_active@c.example')?.consent_state, undefined);
  assert.equal(boolConsentBundle.warnings.length, 0, JSON.stringify(boolConsentBundle.warnings));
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
