import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CsvMalformedError,
  gtmCaptureRequestSchema,
  LARGE_CSV_BODY_LIMIT_BYTES,
  MAX_MIGRATION_CSV_BYTES,
  migrationImportRequestSchema,
  parseCsvRecords,
  parseIncumbentCrmExport,
  parseMoneyCents,
  parseMoneyCentsDetailed,
  resolveImportedDealStage,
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
  // 3 fractional digits exceeds 2-decimal default USD precision (rejected instead of silently truncating!)
  assert.equal(parseMoneyCents('1.234', { numberFormat: 'us' }), undefined);
  assert.equal(parseMoneyCents('1.234', { numberFormat: 'us', currency: 'KWD' }), 1_234);
  assert.equal(parseMoneyCents('1,234', { numberFormat: 'us' }), 123_400);
  assert.equal(parseMoneyCents('1,234', { numberFormat: 'eu' }), undefined);
  assert.equal(parseMoneyCents('1,234', { numberFormat: 'eu', currency: 'KWD' }), 1_234);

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

test('embedded currency inference detects symbols and ISO codes and populates missing Currency cells without overriding bare $ defaults', () => {
  assert.deepEqual(parseMoneyCentsDetailed('€1.234,56'), {
    cents: 123_456,
    minorUnits: 123_456,
    currency: 'EUR',
    detectedCurrency: 'EUR',
  });
  assert.deepEqual(parseMoneyCentsDetailed('EUR 1.234,56'), {
    cents: 123_456,
    minorUnits: 123_456,
    currency: 'EUR',
    detectedCurrency: 'EUR',
  });
  assert.deepEqual(parseMoneyCentsDetailed('£2,500.00'), {
    cents: 250_000,
    minorUnits: 250_000,
    currency: 'GBP',
    detectedCurrency: 'GBP',
  });
  assert.deepEqual(parseMoneyCentsDetailed('GBP 2500'), {
    cents: 250_000,
    minorUnits: 250_000,
    currency: 'GBP',
    detectedCurrency: 'GBP',
  });
  assert.deepEqual(parseMoneyCentsDetailed("CHF 1'200.00"), {
    cents: 120_000,
    minorUnits: 120_000,
    currency: 'CHF',
    detectedCurrency: 'CHF',
  });
  assert.deepEqual(parseMoneyCentsDetailed('CAD 500'), {
    cents: 50_000,
    minorUnits: 50_000,
    currency: 'CAD',
    detectedCurrency: 'CAD',
  });
  assert.deepEqual(parseMoneyCentsDetailed('AUD 500'), {
    cents: 50_000,
    minorUnits: 50_000,
    currency: 'AUD',
    detectedCurrency: 'AUD',
  });
  // JPY is a 0-decimal ISO-4217 currency: JPY 10000 === 10000 minor units (NOT 1,000,000)
  assert.deepEqual(parseMoneyCentsDetailed('JPY 10000'), {
    cents: 10_000,
    minorUnits: 10_000,
    currency: 'JPY',
    detectedCurrency: 'JPY',
  });
  assert.deepEqual(parseMoneyCentsDetailed('KWD 1.250'), {
    cents: 1_250,
    minorUnits: 1_250,
    currency: 'KWD',
    detectedCurrency: 'KWD',
  });
  assert.deepEqual(parseMoneyCentsDetailed('$1,200.00'), {
    cents: 120_000,
    minorUnits: 120_000,
    detectedCurrency: 'USD',
  });
  assert.deepEqual(parseMoneyCentsDetailed('1200'), { cents: 120_000, minorUnits: 120_000 });

  const dealsBundle = parseIncumbentCrmExport('hubspot', {
    dealsCsv: [
      'Record ID,Deal Name,Deal Stage,Amount,Currency',
      'd1,Berlin Deal,Proposal,"EUR 1.234,56",',
      'd2,Paris Deal,Proposal,"€1.234,56",',
      'd3,London Deal,Proposal,"£2,500.00",',
      'd4,Zurich Deal,Proposal,"CHF 1\'200.00",',
      'd5,Toronto Deal,Proposal,"CAD 500",',
      'd6,Sydney Deal,Proposal,"AUD 500",',
      'd7,Tokyo Deal,Proposal,"JPY 10000",',
      'd8,US Bare Dollar,Proposal,"$1,200.00",',
      'd9,US Explicit ISO,Proposal,"USD 1,200.00",',
      'd10,Conflicting Currency,Proposal,"€1.234,56",CHF',
    ].join('\n'),
  });
  // d10 (€ vs CHF) must be quarantined as currency_conflict instead of silently accepting CHF
  assert.equal(dealsBundle.conflicts.length, 1, JSON.stringify(dealsBundle.conflicts));
  assert.equal(dealsBundle.conflicts[0]?.reason, 'currency_conflict');
  assert.equal(dealsBundle.conflicts[0]?.incoming_title, 'Conflicting Currency');
  const byTitle = new Map(dealsBundle.deals.map((d) => [d.title, d]));
  assert.equal(byTitle.get('Berlin Deal')?.currency, 'EUR');
  assert.equal(byTitle.get('Berlin Deal')?.amount_cents, 123_456);
  assert.ok(byTitle.get('Berlin Deal')?.present_fields.includes('currency'));
  assert.equal(byTitle.get('Paris Deal')?.currency, 'EUR');
  assert.equal(byTitle.get('London Deal')?.currency, 'GBP');
  assert.equal(byTitle.get('London Deal')?.amount_cents, 250_000);
  assert.equal(byTitle.get('Zurich Deal')?.currency, 'CHF');
  assert.equal(byTitle.get('Zurich Deal')?.amount_cents, 120_000);
  assert.equal(byTitle.get('Toronto Deal')?.currency, 'CAD');
  assert.equal(byTitle.get('Sydney Deal')?.currency, 'AUD');
  assert.equal(byTitle.get('Tokyo Deal')?.currency, 'JPY');
  assert.equal(byTitle.get('Tokyo Deal')?.amount_cents, 10_000);
  assert.equal(byTitle.get('US Bare Dollar')?.currency, undefined);
  assert.ok(!byTitle.get('US Bare Dollar')?.present_fields.includes('currency'));
  assert.equal(byTitle.get('US Explicit ISO')?.currency, 'USD');
  assert.equal(byTitle.get('Conflicting Currency'), undefined);

  const companiesBundle = parseIncumbentCrmExport('hubspot', {
    companiesCsv: [
      'Name,Domain,Annual Revenue,Customer ARR',
      'Berlin GmbH,berlin.de,"€5.000.000",',
      'London Ltd,london.uk,,"£120,000"',
    ].join('\n'),
  });
  const coByDom = new Map(companiesBundle.companies.map((c) => [c.domain_norm, c]));
  assert.equal(coByDom.get('berlin.de')?.currency, 'EUR');
  assert.equal(coByDom.get('berlin.de')?.custom_fields.annual_revenue_cents, 500_000_000);
  assert.equal(coByDom.get('london.uk')?.currency, 'GBP');
  assert.equal(coByDom.get('london.uk')?.arr_cents, 12_000_000);
});

test('raw_import preserves raw numeric string cells without destructive coercion before importers parse locale numbers', () => {
  const raw = parseCsvRecords(
    'deal_name,amount_cents,arr_cents,probability_bps\nEU Deal,123.456,234.567,not_a_number',
    'raw_import',
  );
  assert.deepEqual(raw.rows[0], {
    deal_name: 'EU Deal',
    amount_cents: '123.456',
    arr_cents: '234.567',
    probability_bps: 'not_a_number',
  });

  const euBundle = parseIncumbentCrmExport(
    'hubspot',
    {
      companiesCsv: 'Name,Domain,arr_cents\nEuro Co,euro.de,234.567',
      dealsCsv: 'Deal Name,Deal Stage,amount_cents,probability_bps\nEU Deal,Discovery,123.456,bad_prob',
    },
    { numberFormat: 'eu' },
  );
  assert.equal(euBundle.companies[0].arr_cents, 234_567);
  assert.equal(euBundle.deals[0].amount_cents, 123_456);
  assert.equal(euBundle.deals[0].probability_bps, undefined);
  assert.ok(
    euBundle.warnings.some((w) => /invalid probability_bps "bad_prob"/.test(w)),
    JSON.stringify(euBundle.warnings),
  );

  const autoBundle = parseIncumbentCrmExport('hubspot', {
    dealsCsv: 'Deal Name,Deal Stage,amount_cents\nEU Auto,Discovery,123.456',
  });
  assert.ok(
    autoBundle.warnings.some((w) => /ambiguous monetary format "123\.456"/.test(w)),
    JSON.stringify(autoBundle.warnings),
  );
});

test('CSV Pipeline validation matches active pipelines by slug or name and falls back to default pipeline with warning on unknown pipelines', () => {
  const salesStages = [
    { slug: 'qualification', name: 'Qualification', stage_category: 'open', position: 0 },
    { slug: 'discovery', name: 'Discovery', stage_category: 'open', position: 1 },
    { slug: 'proposal', name: 'Proposal', stage_category: 'open', position: 2 },
    { slug: 'closed_won', name: 'Closed Won', stage_category: 'won', position: 3 },
  ];
  const enterpriseStages = [
    { slug: 'ent_intake', name: 'Enterprise Intake', stage_category: 'open', position: 0 },
    { slug: 'security_poc', name: 'Security POC', stage_category: 'open', position: 1 },
    { slug: 'ent_commit', name: 'Enterprise Commit', stage_category: 'open', position: 2 },
    { slug: 'ent_won', name: 'Enterprise Won', stage_category: 'won', position: 3 },
  ];
  const validStagesByPipeline = new Map([
    ['sales_pipeline', salesStages],
    ['enterprise', enterpriseStages],
  ]);
  const validPipelines = [
    { slug: 'sales_pipeline', name: 'Sales Pipeline' },
    { slug: 'enterprise', name: 'Enterprise Sales' },
  ];

  const bundle = parseIncumbentCrmExport(
    'hubspot',
    {
      dealsCsv: [
        'Record ID,Deal Name,Pipeline,Deal Stage,Amount',
        'p1,By Slugified Name,Sales Pipeline,Discovery,10000',
        'p2,By Exact Slug,enterprise,Security POC,80000',
        'p3,By Display Name,Enterprise Sales,Negotiation,90000',
        'p4,Unknown Pipe,Ghost Pipeline,Proposal,25000',
      ].join('\n'),
    },
    {
      defaultPipelineSlug: 'sales_pipeline',
      validPipelines,
      validStages: salesStages,
      validStagesByPipeline,
    },
  );

  const byTitle = new Map(bundle.deals.map((d) => [d.title, d]));
  assert.equal(byTitle.get('By Slugified Name')?.pipeline_slug, 'sales_pipeline');
  assert.equal(byTitle.get('By Slugified Name')?.stage_slug, 'discovery');
  assert.equal(byTitle.get('By Exact Slug')?.pipeline_slug, 'enterprise');
  assert.equal(byTitle.get('By Exact Slug')?.stage_slug, 'security_poc');
  assert.equal(byTitle.get('By Display Name')?.pipeline_slug, 'enterprise');
  assert.equal(byTitle.get('By Display Name')?.stage_slug, 'ent_commit');
  assert.equal(byTitle.get('Unknown Pipe')?.pipeline_slug, 'sales_pipeline');
  assert.equal(byTitle.get('Unknown Pipe')?.stage_slug, 'proposal');
  assert.ok(!byTitle.get('Unknown Pipe')?.present_fields.includes('pipeline_slug'));
  assert.equal(bundle.warnings.length, 1, JSON.stringify(bundle.warnings));
  assert.match(bundle.warnings[0], /unknown pipeline "Ghost Pipeline".*default pipeline "sales_pipeline"/i);

  // Cross-pipeline fuzzy stage resolution recovers canonical bucket even when prior stageSlug came from a different pipeline
  assert.deepEqual(
    resolveImportedDealStage(
      { stageSlug: 'sow_deposit', status: 'open', rawStage: 'Negotiation', pipelineSlug: 'enterprise' },
      enterpriseStages,
    ),
    { stageSlug: 'ent_commit', status: 'open' },
  );
});

test('R2 P0-4 & P0-5: Work Email, Apollo Contact Id, HubSpot subscription opt-out columns, and Associated Company/Contact IDs normalize cleanly', () => {
  const hsSubOptOut = parseIncumbentCrmExport('hubspot', {
    peopleCsv: [
      'Record ID,First Name,Last Name,Work Email,Associated Company IDs,Opted out of email: Marketing Information,hs_email_optout_newsletter,Unsubscribed from: Product Updates',
      'hs_ct_1,Elena,Park,elena@velocitycloud.io,"hs_co_1; hs_co_2",TRUE,,',
      'hs_ct_2,Devon,Brooks,devon@northstarstudio.co,hs_co_2,FALSE,yes,',
      'hs_ct_3,Sam,Lee,sam@harborline.com,hs_co_3,FALSE,FALSE,1',
      'hs_ct_4,Priya,Nair,priya@harborline.com,hs_co_3,FALSE,FALSE,FALSE',
    ].join('\n'),
    dealsCsv: [
      'Record ID,Deal Name,Deal Stage,Amount,Associated Company IDs,Associated Contact IDs',
      'hs_d_1,Velocity Annual,Proposal,68000,hs_co_1,"hs_ct_1; hs_ct_2"',
    ].join('\n'),
  });
  assert.equal(hsSubOptOut.warnings.length, 0, JSON.stringify(hsSubOptOut.warnings));
  assert.equal(hsSubOptOut.people.length, 4);
  const byEmail = new Map(hsSubOptOut.people.map((p) => [p.primary_email_norm, p]));
  assert.equal(byEmail.get('elena@velocitycloud.io')?.consent_state, 'withdrawn');
  assert.deepEqual(byEmail.get('elena@velocitycloud.io')?.associated_company_ids, ['hs_co_1', 'hs_co_2']);
  assert.equal(byEmail.get('elena@velocitycloud.io')?.custom_fields.opted_out_of_email_marketing_information, undefined);
  assert.equal(byEmail.get('elena@velocitycloud.io')?.custom_fields.associated_company_ids, undefined);
  assert.equal(byEmail.get('devon@northstarstudio.co')?.consent_state, 'withdrawn');
  assert.equal(byEmail.get('sam@harborline.com')?.consent_state, 'withdrawn');
  assert.equal(byEmail.get('priya@harborline.com')?.consent_state, undefined);

  assert.equal(hsSubOptOut.deals.length, 1);
  assert.deepEqual(hsSubOptOut.deals[0]?.associated_company_ids, ['hs_co_1']);
  assert.deepEqual(hsSubOptOut.deals[0]?.associated_contact_ids, ['hs_ct_1', 'hs_ct_2']);
  assert.equal(hsSubOptOut.deals[0]?.custom_fields.associated_company_ids, undefined);
  assert.equal(hsSubOptOut.deals[0]?.custom_fields.associated_contact_ids, undefined);

  const apollo = parseIncumbentCrmExport('apollo', {
    peopleCsv: [
      'First Name,Last Name,Email,Title,Company,Website,Apollo Contact Id',
      'Elena,Park,elena@velocitycloud.io,VP RevOps,Velocity Cloud,https://velocitycloud.io,apollo_ct_101',
    ].join('\n'),
  });
  assert.equal(apollo.warnings.length, 0);
  assert.equal(apollo.people.length, 1);
  assert.deepEqual(apollo.people[0]?.external_refs, { apollo_id: 'apollo_ct_101' });
  assert.equal(apollo.people[0]?.custom_fields.apollo_contact_id, undefined);
});

test('R3 P0-1: rejects fractional decimals in integer *_cents columns across generic CSV and incumbent importers while preserving lossless integer cents', () => {
  for (const bad of ['100.00', '12345.00', '12345.67', '12,345.67', '12.345,67', '100,00', '12345.5']) {
    const res = parseMoneyCentsDetailed(bad, { alreadyCents: true });
    assert.equal(res.cents, undefined, `Expected rejection for ${bad}`);
    assert.equal(res.invalid, true, `Expected invalid=true for ${bad}`);
    assert.match(res.warning ?? '', /Fractional value .* invalid for integer \*_cents column/i);
  }
  assert.deepEqual(parseMoneyCentsDetailed('1234567', { alreadyCents: true }), {
    cents: 1_234_567,
    minorUnits: 1_234_567,
  });
  assert.deepEqual(parseMoneyCentsDetailed('0', { alreadyCents: true }), { cents: 0, minorUnits: 0 });
  assert.equal(parseMoneyCentsDetailed(12345.67, { alreadyCents: true }).invalid, true);

  // Generic CSV parser rejects fractional values in arr_cents, amount_cents, total_cents with structured errors + warnings
  const badDealCsv = parseCsvRecords('title,amount_cents\nCorrupt Deal,12345.67\nValid Deal,1234567', 'deal');
  assert.equal(badDealCsv.rows[0].amount_cents, undefined);
  assert.equal(badDealCsv.rows[1].amount_cents, 1_234_567);
  assert.equal(badDealCsv.errors.length, 1);
  assert.equal(badDealCsv.errors[0].rowIndex, 0);
  assert.match(badDealCsv.errors[0].message, /Fractional value "12345\.67" is invalid for integer \*_cents column/);
  assert.ok(badDealCsv.warnings.some((w) => w.includes('Fractional value "12345.67"')));

  const badCompanyCsv = parseCsvRecords('name,domain_norm,arr_cents\nAcme,acme.io,100.00\nBeta,beta.io,1234567', 'company');
  assert.equal(badCompanyCsv.rows[0].arr_cents, undefined);
  assert.equal(badCompanyCsv.rows[1].arr_cents, 1_234_567);
  assert.equal(badCompanyCsv.errors.length, 1);

  const quoteCsv = parseCsvRecords('title,total_cents,currency\nQ1,1234567,USD\nQ2,12345.67,USD', 'quote');
  assert.equal(quoteCsv.rows[0].total_cents, 1_234_567);
  assert.equal(quoteCsv.rows[1].total_cents, undefined);
  assert.equal(quoteCsv.errors.length, 1);

  // Incumbent importer quarantines fractional *_cents rows with warning + conflict (never imports silently with $0 / undefined)
  const hsFractional = parseIncumbentCrmExport('hubspot', {
    companiesCsv: 'name,domain_norm,arr_cents\nAcme,acme.io,12345.67',
    dealsCsv: 'title,amount_cents\nAnnual,100.00',
  });
  assert.equal(hsFractional.companies.length, 0);
  assert.equal(hsFractional.deals.length, 0);
  assert.equal(hsFractional.conflicts.length, 2);
  assert.ok(hsFractional.conflicts.every((c) => c.reason === 'invalid_amount'));
  assert.ok(hsFractional.warnings.some((w) => w.includes('Fractional value "12345.67"')));
  assert.ok(hsFractional.warnings.some((w) => w.includes('Fractional value "100.00"')));

  // Canonical integer cents export re-imports cleanly with zero warnings
  const hsExact = parseIncumbentCrmExport('hubspot', {
    companiesCsv: 'name,domain_norm,arr_cents\nAcme,acme.io,1234567',
    dealsCsv: 'title,amount_cents\nAnnual,1234567',
  });
  assert.equal(hsExact.warnings.length, 0, JSON.stringify(hsExact.warnings));
  assert.equal(hsExact.companies[0].arr_cents, 1_234_567);
  assert.equal(hsExact.deals[0].amount_cents, 1_234_567);
});

test('R3 P0-2: header punctuation/space collisions never reverse explicit opt-out across Generic and all 5 incumbent importers in both column orders', () => {
  const csvYesNo = [
    'Record ID,Email,Opted out of email: News US,Opted out of email: News-US,Email Opt In',
    '1,p@co.example,Yes,No,Yes',
  ].join('\n');
  const csvNoYes = [
    'Record ID,Email,Opted out of email: News US,Opted out of email: News-US,Email Opt In',
    '1,p@co.example,No,Yes,Yes',
  ].join('\n');
  const csvDuplicateHeader = [
    'Record ID,Email,Opted out of email,Opted out of email,Email Opt In',
    '1,p@co.example,Yes,No,Yes',
  ].join('\n');

  for (const [label, csv] of [
    ['Yes,No', csvYesNo],
    ['No,Yes', csvNoYes],
    ['duplicate header', csvDuplicateHeader],
  ]) {
    const generic = parseCsvRecords(csv, 'person');
    assert.equal(generic.rows.length, 1, `generic (${label})`);
    assert.equal(generic.rows[0].consent_state, 'withdrawn', `generic (${label}) must stay withdrawn`);
    assert.ok(generic.headerCollisions.length >= 1, `generic (${label}) must detect header collision`);
    assert.ok(
      generic.warnings.some((w) => /Normalized header collision:/i.test(w)),
      `generic (${label}) expected collision warning, got ${JSON.stringify(generic.warnings)}`,
    );

    for (const source of ['hubspot', 'salesforce', 'folk', 'attio', 'apollo']) {
      const bundle = parseIncumbentCrmExport(source, { peopleCsv: csv });
      assert.equal(bundle.people.length, 1, `${source} (${label})`);
      assert.equal(
        bundle.people[0].consent_state,
        'withdrawn',
        `${source} (${label}) must NEVER flip explicit opt-out to granted`,
      );
      assert.ok(
        bundle.warnings.some((w) => /Normalized header collision:/i.test(w)),
        `${source} (${label}) expected collision warning, got ${JSON.stringify(bundle.warnings)}`,
      );
    }
  }
});

test('R4 P0-3 Case A: rejects unterminated quoted fields with line numbers, quarantines inconsistent row widths, and keeps valid multiline cells working', () => {
  const brokenQuoteCsv = 'Email,Name,Unsubscribed\na@example.org,"Hello,Yes\nb@example.org,B,Yes';
  const parsedBroken = parseCsvRecords(brokenQuoteCsv, 'person');
  assert.equal(parsedBroken.rows.length, 0, 'unterminated quote must NEVER swallow row 2 into row 1');
  assert.ok(parsedBroken.fatalError instanceof CsvMalformedError);
  assert.equal(parsedBroken.fatalError.code, 'MALFORMED_CSV');
  assert.equal(parsedBroken.fatalError.line, 2);
  assert.match(parsedBroken.fatalError.message, /unterminated quoted field starting on line 2/i);

  assert.throws(
    () => parseIncumbentCrmExport('hubspot', { peopleCsv: brokenQuoteCsv }),
    (err) => err instanceof CsvMalformedError && err.code === 'MALFORMED_CSV' && err.line === 2,
  );

  // Valid multiline quoted cell (properly closed with ") continues to work 100%
  const validMultilineCsv = 'Email,Name,Unsubscribed\na@example.org,"Hello\nWorld",Yes\nb@example.org,Bob,No';
  const validParsed = parseCsvRecords(validMultilineCsv, 'person');
  assert.equal(validParsed.fatalError, undefined);
  assert.equal(validParsed.errors.length, 0);
  assert.equal(validParsed.rows.length, 2);
  assert.equal(validParsed.rows[0].primary_email_norm, 'a@example.org');
  assert.equal(validParsed.rows[0].consent_state, 'withdrawn');
  assert.equal(validParsed.rows[1].primary_email_norm, 'b@example.org');

  // Inconsistent row widths are quarantined with exact physical line numbers
  const unevenCsv = [
    'Email,Name,Unsubscribed',
    'short@example.org,Short',
    'wide@example.org,Wide,No,ExtraCell',
    'good@example.org,Good,Yes',
  ].join('\n');
  const unevenParsed = parseCsvRecords(unevenCsv, 'person');
  assert.equal(unevenParsed.rows.length, 1);
  assert.equal(unevenParsed.rows[0].primary_email_norm, 'good@example.org');
  assert.equal(unevenParsed.errors.length, 2);
  assert.match(unevenParsed.errors[0].message, /Malformed CSV row 2: expected 3 columns, found 2/);
  assert.match(unevenParsed.errors[1].message, /Malformed CSV row 3: expected 3 columns, found 4/);

  const unevenBundle = parseIncumbentCrmExport('hubspot', { peopleCsv: unevenCsv });
  assert.equal(unevenBundle.people.length, 1);
  assert.equal(unevenBundle.people[0].primary_email_norm, 'good@example.org');
  assert.equal(unevenBundle.conflicts.length, 2);
  assert.equal(unevenBundle.conflicts[0].reason, 'malformed_csv_row');
  assert.equal(unevenBundle.conflicts[0].line, 2);
  assert.equal(unevenBundle.conflicts[1].reason, 'malformed_csv_row');
  assert.equal(unevenBundle.conflicts[1].line, 3);
});

test('R4 P0-3 Case B: disambiguates colliding Folk group/list slugs (VIP! vs VIP+) with deterministic collision-free slugs and warning', () => {
  const bundle = parseIncumbentCrmExport('folk', {
    peopleCsv: 'Email,Groups\na@example.org,VIP!\nb@example.org,VIP+\nc@example.org,vip!',
  });
  assert.equal(bundle.people.length, 3);
  assert.equal(bundle.listAssignments.length, 3);
  const byEmail = new Map(bundle.listAssignments.map((a) => [a.email, a]));
  assert.equal(byEmail.get('a@example.org')?.listSlug, 'vip');
  assert.equal(byEmail.get('a@example.org')?.listName, 'VIP!');
  assert.equal(byEmail.get('c@example.org')?.listSlug, 'vip', 'case-insensitive identical name reuses slug');
  const vipPlus = byEmail.get('b@example.org');
  assert.ok(vipPlus);
  assert.equal(vipPlus.listName, 'VIP+');
  assert.notEqual(vipPlus.listSlug, 'vip');
  assert.match(vipPlus.listSlug, /^vip_[0-9a-f]{4,}$/);
  assert.ok(
    bundle.warnings.some((w) => /List slug collision disambiguated: "VIP\+" -> "vip_[0-9a-f]+"/.test(w)),
    JSON.stringify(bundle.warnings),
  );
});

test('R4 P0-3 Case C: recognizes HubSpot multi-object Record ID headers and Email hard bounce reason suppression', () => {
  const bundle = parseIncumbentCrmExport('hubspot', {
    companiesCsv: 'Record ID - Companies,Company Name,Company Domain Name\n456,Acme Corp,acme.example',
    peopleCsv: [
      'Record ID - Contacts,Email,Record ID - Companies,Email hard bounce reason',
      '123,alex@example.org,456,UNKNOWN_USER',
      '124,active1@example.org,456,none',
      '125,active2@example.org,456,false',
      '126,active3@example.org,456,0',
      '127,active4@example.org,456,N/A',
      '128,active5@example.org,456,n/a',
      '129,active6@example.org,456,NA',
      '130,active7@example.org,456,',
      '131,fullbox@example.org,456,MAILBOX_FULL',
      '132,hardb@example.org,456,hard_bounce',
    ].join('\n'),
    dealsCsv: 'Record ID - Deals,Deal Name,Record ID - Companies,Record ID - Contacts,Amount\n789,Acme Annual,456,123,50000',
  });
  assert.equal(bundle.warnings.length, 0, JSON.stringify(bundle.warnings));
  assert.deepEqual(bundle.companies[0].external_refs, { hubspot_id: '456' });
  assert.equal(bundle.companies[0].custom_fields.record_id_companies, undefined);

  const byEmail = new Map(bundle.people.map((p) => [p.primary_email_norm, p]));
  const alex = byEmail.get('alex@example.org');
  assert.deepEqual(alex?.external_refs, { hubspot_id: '123' });
  assert.deepEqual(alex?.associated_company_ids, ['456']);
  assert.equal(alex?.consent_state, 'withdrawn');
  assert.equal(alex?.custom_fields.record_id_contacts, undefined);
  assert.equal(alex?.custom_fields.record_id_companies, undefined);
  assert.equal(alex?.custom_fields.email_hard_bounce_reason, undefined);

  assert.equal(byEmail.get('active1@example.org')?.consent_state, undefined);
  assert.equal(byEmail.get('active2@example.org')?.consent_state, undefined);
  assert.equal(byEmail.get('active3@example.org')?.consent_state, undefined);
  assert.equal(byEmail.get('active4@example.org')?.consent_state, undefined, 'N/A must not suppress');
  assert.equal(byEmail.get('active5@example.org')?.consent_state, undefined, 'n/a must not suppress');
  assert.equal(byEmail.get('active6@example.org')?.consent_state, undefined, 'NA must not suppress');
  assert.equal(byEmail.get('active7@example.org')?.consent_state, undefined, 'empty must not suppress');
  assert.equal(byEmail.get('fullbox@example.org')?.consent_state, 'withdrawn');
  assert.equal(byEmail.get('hardb@example.org')?.consent_state, 'withdrawn');

  // Verify generic CSV person parser applies identical N/A exemption & real hard-bounce suppression
  const genericBounce = parseCsvRecords(
    [
      'Email,Email hard bounce reason',
      'na_upper@example.org,N/A',
      'na_lower@example.org,n/a',
      'na_spaced@example.org,N / A',
      'na_plain@example.org,NA',
      'real_bounce@example.org,MAILBOX_FULL',
      'hard_bounce@example.org,hard_bounce',
    ].join('\n'),
    'person',
  );
  const genericByEmail = new Map(genericBounce.rows.map((r) => [r.primary_email_norm, r]));
  assert.equal(genericByEmail.get('na_upper@example.org')?.consent_state, undefined);
  assert.equal(genericByEmail.get('na_lower@example.org')?.consent_state, undefined);
  assert.equal(genericByEmail.get('na_spaced@example.org')?.consent_state, undefined);
  assert.equal(genericByEmail.get('na_plain@example.org')?.consent_state, undefined);
  assert.equal(genericByEmail.get('real_bounce@example.org')?.consent_state, 'withdrawn');
  assert.equal(genericByEmail.get('hard_bounce@example.org')?.consent_state, 'withdrawn');

  assert.deepEqual(bundle.deals[0].external_refs, { hubspot_id: '789' });
  assert.deepEqual(bundle.deals[0].associated_company_ids, ['456']);
  assert.deepEqual(bundle.deals[0].associated_contact_ids, ['123']);
  assert.equal(bundle.deals[0].custom_fields.record_id_deals, undefined);
});

test('R4 P0-3 Case D: preserves Attio secondary emails and domains on custom_fields with explicit warnings', () => {
  const bundle = parseIncumbentCrmExport('attio', {
    companiesCsv: 'Record ID,Name,Domains\nco_1,Acme,"acme.io;acme.com;https://www.acme.io/about"',
    peopleCsv: 'Record ID,Email Addresses\np_1,"x@example.org;y@example.org;X@EXAMPLE.ORG"',
  });
  assert.equal(bundle.companies[0].domain_norm, 'acme.io');
  assert.deepEqual(bundle.companies[0].custom_fields.secondary_domains, ['acme.com']);
  assert.ok(
    bundle.warnings.some((w) => /Preserved 1 secondary domain\(s\) on custom_fields\.secondary_domains for acme\.io/.test(w)),
    JSON.stringify(bundle.warnings),
  );

  assert.equal(bundle.people[0].primary_email_norm, 'x@example.org');
  assert.deepEqual(bundle.people[0].custom_fields.secondary_emails, ['y@example.org']);
  assert.ok(
    bundle.warnings.some((w) => /Preserved 1 secondary email\(s\) on custom_fields\.secondary_emails for x@example\.org/.test(w)),
    JSON.stringify(bundle.warnings),
  );
});

test('R4 P0-3 Case E: quarantines deals with invalid currency codes instead of silently falling back to USD', () => {
  const bundle = parseIncumbentCrmExport('hubspot', {
    dealsCsv: [
      'Record ID,Deal Name,Deal Stage,Amount,Currency',
      'd_bad,Mystery Currency Deal,Proposal,10000,XYZ123',
      'd_ok,Valid USD Deal,Proposal,5000,USD',
      'd_empty,Omitted Currency Deal,Proposal,2500,',
    ].join('\n'),
  });
  assert.equal(bundle.deals.length, 2, 'invalid currency deal must be quarantined out of bundle.deals');
  assert.deepEqual(
    bundle.deals.map((d) => d.title),
    ['Valid USD Deal', 'Omitted Currency Deal'],
  );
  assert.equal(bundle.conflicts.length, 1);
  assert.deepEqual(bundle.conflicts[0], {
    object: 'deal',
    reason: 'invalid_currency',
    code: 'INVALID_CURRENCY_CODE',
    currency_columns: ['Currency'],
    incoming_title: 'Mystery Currency Deal',
    incoming_external_id: 'd_bad',
    incoming_currency: 'XYZ123',
    incoming_amount: '10000',
    source_row_number: 1,
    line: 2,
    message:
      'hubspot: quarantined deal "Mystery Currency Deal" with invalid currency "XYZ123" in column "Currency" (skipped; not coerced to USD)',
    matched_ids: [],
    existing_external_ids: [],
    action: 'skipped',
  });
  assert.ok(
    bundle.warnings.some((w) => /invalid currency "XYZ123"/i.test(w)),
    JSON.stringify(bundle.warnings),
  );
});

test('R4 S5.5 & P0-2 contracts: aligns combined migration CSV byte limit with 5 MiB HTTP body and accepts consent_state on gtmCaptureRequestSchema', () => {
  assert.equal(LARGE_CSV_BODY_LIMIT_BYTES, 5 * 1024 * 1024);
  assert.equal(MAX_MIGRATION_CSV_BYTES, 4 * 1024 * 1024);

  const halfOver = 'a'.repeat(2 * 1024 * 1024 + 1024);
  const combinedOver = migrationImportRequestSchema.safeParse({
    source: 'hubspot',
    companies_csv: halfOver,
    people_csv: halfOver,
  });
  assert.equal(combinedOver.success, false, 'combined CSV payload > 4 MiB must be rejected at schema boundary');

  for (const consent_state of ['granted', 'withdrawn', 'pending', 'unknown']) {
    const ok = gtmCaptureRequestSchema.safeParse({
      origin_bucket: 'linkedin_post_engager',
      person: { email: 'lead@example.org', consent_state },
    });
    assert.equal(ok.success, true, `expected consent_state=${consent_state} to validate`);
  }
  assert.equal(
    gtmCaptureRequestSchema.safeParse({
      origin_bucket: 'linkedin_post_engager',
      person: { email: 'lead@example.org', consent_state: 'bogus' },
    }).success,
    false,
  );
});
