import assert from 'node:assert/strict';
import test from 'node:test';
import {
  convertMinorUnitsWithFx,
  convertMinorUnitsWithFxMicros,
  extractAllEmails,
  extractContactEmailIdentitiesFromRow,
  formatCanonicalMoney,
  getCsvRowMoneyMeta,
  minorUnitsToMajorString,
  parseCsvRecords,
  parseIncumbentCrmExport,
} from '../dist/index.js';
import {
  detectUnsupportedPdfCharacters,
  renderQuotePdf,
  renderQuotePdfBuffer,
  renderQuotePdfWithMeta,
} from '../dist/server.js';

test('P0-1: minorUnitsToMajorString and formatCanonicalMoney respect ISO-4217 0/2/3 decimal exponents', () => {
  assert.equal(minorUnitsToMajorString(10_000, 'JPY'), '10000');
  assert.equal(minorUnitsToMajorString(0, 'JPY'), '0');
  assert.equal(minorUnitsToMajorString(-500, 'JPY'), '-500');
  assert.equal(minorUnitsToMajorString(50_000, 'KRW'), '50000');
  assert.equal(minorUnitsToMajorString(1_250, 'KWD'), '1.250');
  assert.equal(minorUnitsToMajorString(10_000_000, 'KWD'), '10000.000');
  assert.equal(minorUnitsToMajorString(-5, 'BHD'), '-0.005');
  assert.equal(minorUnitsToMajorString(1_000_000, 'USD'), '10000.00');
  assert.equal(minorUnitsToMajorString(9007199254740993n, 'USD'), '90071992547409.93');
  assert.equal(minorUnitsToMajorString(9007199254740993n, 'JPY'), '9007199254740993');
  assert.equal(minorUnitsToMajorString(9007199254740993n, 'KWD'), '9007199254740.993');

  // JPY 10,000 must NEVER render as ¥100 or JPY 100.00
  assert.equal(formatCanonicalMoney(10_000, 'JPY'), '¥10,000');
  assert.equal(formatCanonicalMoney(10_000, 'JPY', { symbol: false, includeCode: true }), 'JPY 10,000');
  assert.equal(formatCanonicalMoney(10_000, 'JPY', { trimTrailingZeroDecimals: true }), '¥10,000');
  assert.equal(formatCanonicalMoney(10_000, 'JPY', { compact: true }), '¥10K');

  // KWD 1.250 must NEVER render as KWD 12.50
  assert.equal(formatCanonicalMoney(1_250, 'KWD'), 'KWD 1.250');
  assert.equal(formatCanonicalMoney(1_250, 'KWD', { symbol: false, includeCode: true }), 'KWD 1.250');
  assert.equal(formatCanonicalMoney(1_250, 'KWD', { trimTrailingZeroDecimals: true }), 'KWD 1.250');
  assert.equal(formatCanonicalMoney(1_000, 'KWD', { trimTrailingZeroDecimals: true }), 'KWD 1');

  // Standard 2-decimal currencies
  assert.equal(formatCanonicalMoney(1_000_000, 'USD'), '$10,000.00');
  assert.equal(formatCanonicalMoney(1_000_000, 'USD', { trimTrailingZeroDecimals: true }), '$10,000');
  assert.equal(formatCanonicalMoney(1_000_000, 'USD', { compact: true }), '$10K');
  assert.equal(formatCanonicalMoney(123_456, 'EUR'), '€1,234.56');
  assert.equal(formatCanonicalMoney(250_000, 'GBP'), '£2,500.00');
  assert.equal(formatCanonicalMoney(120_000, 'CHF'), 'CHF 1,200.00');
  assert.equal(formatCanonicalMoney(120_000, 'CHF', { symbol: false, includeCode: true }), 'CHF 1,200.00');
});

test('P0-1: convertMinorUnitsWithFx and convertMinorUnitsWithFxMicros account for exponent differences', () => {
  // JPY (0 dec) -> USD (2 dec): 10,000 JPY * 0.0067 = $67.00 = 6,700 cents (NOT 67 cents!)
  assert.equal(convertMinorUnitsWithFx(10_000, 'JPY', 'USD', 0.0067), 6_700);
  assert.equal(convertMinorUnitsWithFxMicros(10_000, 'JPY', 'USD', 6_700), 6_700);
  // Inverse rate USD->JPY = 150.0 (150_000_000 micros): 10,000 JPY / 150 = $66.67 = 6,667 cents
  assert.equal(convertMinorUnitsWithFxMicros(10_000, 'JPY', 'USD', 150_000_000, { inverse: true }), 6_667);

  // USD (2 dec) -> JPY (0 dec): $100.00 (10,000 cents) * 150 = ¥15,000
  assert.equal(convertMinorUnitsWithFx(10_000, 'USD', 'JPY', 150), 15_000);
  assert.equal(convertMinorUnitsWithFxMicros(10_000, 'USD', 'JPY', 150_000_000), 15_000);

  // KWD (3 dec) -> USD (2 dec): 1.250 KWD (1,250 fils) * 3.25 = $4.0625 -> 406 cents
  assert.equal(convertMinorUnitsWithFx(1_250, 'KWD', 'USD', 3.25), 406);
  assert.equal(convertMinorUnitsWithFxMicros(1_250, 'KWD', 'USD', 3_250_000), 406);

  // USD (2 dec) -> KWD (3 dec): $10.00 (1,000 cents) * 0.308 = 3.080 KWD = 3,080 fils
  assert.equal(convertMinorUnitsWithFx(1_000, 'USD', 'KWD', 0.308), 3_080);
  assert.equal(convertMinorUnitsWithFxMicros(1_000, 'USD', 'KWD', 308_000), 3_080);

  // JPY (0 dec) -> KWD (3 dec): 10,000 JPY * 0.00205 = 20.500 KWD = 20,500 fils
  assert.equal(convertMinorUnitsWithFx(10_000, 'JPY', 'KWD', 0.00205), 20_500);
});

test('P0-1: parseIncumbentCrmExport preserves raw_amount_text and currency_explicit for partial re-import safety', () => {
  const bundle = parseIncumbentCrmExport(
    'hubspot',
    {
      dealsCsv: [
        'Record ID,Deal Name,Amount,Currency',
        'd_omitted,Omitted Currency Deal,10000,',
        'd_explicit,Explicit Currency Deal,10000,JPY',
        'd_kwd_3dec,Deferred KWD Deal,1.250,',
      ].join('\n'),
      companiesCsv: [
        'Record ID,Name,Customer ARR,Currency',
        'c_omitted,Tokyo Co,10000,',
        'c_explicit,Kuwait Co,1.250,KWD',
      ].join('\n'),
    },
    { deferUnqualifiedMoneyPrecision: true },
  );

  assert.equal(bundle.conflicts.length, 0);
  const byTitle = new Map(bundle.deals.map((d) => [d.title, d]));
  assert.equal(byTitle.get('Omitted Currency Deal')?.raw_amount_text, '10000');
  assert.equal(byTitle.get('Omitted Currency Deal')?.currency_explicit, false);
  assert.equal(byTitle.get('Explicit Currency Deal')?.raw_amount_text, '10000');
  assert.equal(byTitle.get('Explicit Currency Deal')?.currency_explicit, true);
  assert.equal(byTitle.get('Explicit Currency Deal')?.amount_cents, 10_000);
  assert.equal(byTitle.get('Deferred KWD Deal')?.raw_amount_text, '1.250');
  assert.equal(byTitle.get('Deferred KWD Deal')?.currency_explicit, false);
  assert.ok(byTitle.get('Deferred KWD Deal')?.amount_deferred_error);

  const coByName = new Map(bundle.companies.map((c) => [c.name, c]));
  assert.equal(coByName.get('Tokyo Co')?.raw_arr_text, '10000');
  assert.equal(coByName.get('Tokyo Co')?.currency_explicit, false);
  assert.equal(coByName.get('Kuwait Co')?.arr_cents, 1_250);
  assert.equal(coByName.get('Kuwait Co')?.currency_explicit, true);
});

test('4.1: quote PDF exposes honest WinAnsi character diagnostics and renders exact ISO-4217 currency precision', () => {
  // 1. Japanese + JPY
  const jpInput = {
    brandName: 'Archway',
    quoteTitle: '東京 年間プラン Acme',
    versionNum: 1,
    status: 'sent',
    companyName: 'Acme Japan KK',
    currency: 'JPY',
    totalCents: 10_000,
    lineItems: [
      { name: '年間ライセンス Yearly license', quantity: 1, unit_price_cents: 10_000, line_total_cents: 10_000 },
    ],
  };
  const jpReport = detectUnsupportedPdfCharacters(jpInput);
  assert.equal(jpReport.hasUnsupported, true);
  assert.equal(jpReport.count, 14); // 7 in title ('東京年間プラン') + 7 in line item ('年間ライセンス')
  assert.ok(jpReport.samples.includes('東'));
  assert.ok(jpReport.samples.includes('京'));

  const jpRendered = renderQuotePdfWithMeta(jpInput);
  assert.equal(jpRendered.charset, 'winansi');
  assert.equal(jpRendered.unsupportedGlyphCount, 14);
  assert.deepEqual(jpRendered.headers, {
    'X-Quote-PDF-Charset': 'winansi',
    'X-Quote-PDF-Unsupported-Glyphs': '14',
  });
  assert.deepEqual(jpRendered.pdfBytes, renderQuotePdfBuffer(jpInput));
  assert.deepEqual(jpRendered.pdfBytes, renderQuotePdf(jpInput));
  const jpText = new TextDecoder().decode(jpRendered.pdfBytes);
  assert.ok(jpText.includes('(Total  \\24510,000) Tj'), 'JPY 10,000 must render as ¥10,000, never ¥100.00');
  assert.ok(!jpText.includes('100.00'));

  // 2. Arabic + KWD (3 decimals)
  const arInput = {
    brandName: 'Archway',
    quoteTitle: 'عرض سنوي',
    versionNum: 2,
    status: 'sent',
    companyName: 'شركة الأفق',
    currency: 'KWD',
    totalCents: 1_250,
    lineItems: [{ name: 'Enterprise Plan', quantity: 1, unit_price_cents: 1_250, line_total_cents: 1_250 }],
  };
  const arRendered = renderQuotePdfWithMeta(arInput);
  assert.equal(arRendered.unsupportedGlyphCount > 0, true);
  assert.equal(arRendered.headers['X-Quote-PDF-Charset'], 'winansi');
  assert.equal(Number(arRendered.headers['X-Quote-PDF-Unsupported-Glyphs']), arRendered.unsupportedGlyphCount);
  const arText = new TextDecoder().decode(arRendered.pdfBytes);
  assert.ok(arText.includes('(Total  KWD 1.250) Tj'), 'KWD 1250 fils must render as KWD 1.250, never KWD 12.50');
  assert.ok(!arText.includes('12.50'));

  // 3. Accented European (Müller & Söhne, Société Générale) + EUR / CHF / USD -> zero unsupported glyphs
  for (const [currency, totalCents, expectedTotal] of [
    ['EUR', 123_456, '\\2001,234.56'],
    ['CHF', 120_000, 'CHF 1,200.00'],
    ['USD', 1_000_000, '$10,000.00'],
  ]) {
    const euInput = {
      brandName: 'Société Générale',
      quoteTitle: 'Jahresvertrag — Müller & Söhne',
      versionNum: 1,
      status: 'sent',
      companyName: 'Müller & Söhne GmbH',
      currency,
      totalCents,
      notes: 'Prepared for Société Générale & Café Zürich.',
      lineItems: [{ name: 'Annual License', quantity: 1, unit_price_cents: totalCents, line_total_cents: totalCents }],
    };
    const euRendered = renderQuotePdfWithMeta(euInput);
    assert.equal(euRendered.unsupportedGlyphCount, 0, `${currency} European Latin text should have 0 unsupported glyphs`);
    assert.deepEqual(euRendered.unsupportedSamples, []);
    assert.equal(euRendered.headers['X-Quote-PDF-Unsupported-Glyphs'], '0');
    const pdfText = new TextDecoder().decode(euRendered.pdfBytes);
    assert.ok(pdfText.includes(`(Total  ${expectedTotal}) Tj`), `Expected ${expectedTotal} in ${currency} PDF`);
  }
});

test('P0-2: multi-column email identity extraction covers HubSpot Additional email addresses and all recognized columns', () => {
  // Delimited strings including newline, semicolon, comma, pipe
  assert.deepEqual(
    extractAllEmails('A@Example.com; b@example.com, c@example.com|d@example.com\ne@example.com'),
    ['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com', 'e@example.com'],
  );

  // Precedence: Email / Primary Email / Email Address > Work Email > Personal / Secondary / Other / Additional / Email 2..3
  const rowIdentities = extractContactEmailIdentitiesFromRow({
    work_email: 'Work@Example.com',
    email: 'Primary@Example.com',
    personal_email: 'personal@example.com',
    additional_email_addresses: 'add1@example.com; add2@example.com\nadd3@example.com',
    email_2: 'two@example.com',
    email_3: 'three@example.com',
    other_email: 'primary@example.com', // duplicate of primary, must be deduplicated
  });
  assert.equal(rowIdentities.primaryEmail, 'primary@example.com');
  assert.deepEqual(rowIdentities.secondaryEmails, [
    'work@example.com',
    'personal@example.com',
    'add1@example.com',
    'add2@example.com',
    'add3@example.com',
    'two@example.com',
    'three@example.com',
  ]);
  assert.deepEqual(rowIdentities.allEmails, [rowIdentities.primaryEmail, ...rowIdentities.secondaryEmails]);

  // Exact HubSpot repro from Astra Round 6 P0-2
  const hs = parseIncumbentCrmExport('hubspot', {
    peopleCsv: [
      'Email,Additional email addresses,Opted out of email',
      'a@example.com,b@example.com,Yes',
      'p@example.com,"c@example.com; d@example.com",TRUE',
    ].join('\n'),
  });
  assert.equal(hs.people.length, 2);
  assert.equal(hs.people[0]?.primary_email_norm, 'a@example.com');
  assert.deepEqual(hs.people[0]?.emails_json, ['a@example.com', 'b@example.com']);
  assert.deepEqual(hs.people[0]?.custom_fields?.secondary_emails, ['b@example.com']);
  assert.equal(hs.people[0]?.custom_fields?.additional_email_addresses, undefined);
  assert.equal(hs.people[0]?.consent_state, 'withdrawn');

  assert.equal(hs.people[1]?.primary_email_norm, 'p@example.com');
  assert.deepEqual(hs.people[1]?.emails_json, ['p@example.com', 'c@example.com', 'd@example.com']);
  assert.deepEqual(hs.people[1]?.custom_fields?.secondary_emails, ['c@example.com', 'd@example.com']);

  // Email + Work Email and Email + Emails
  const multi = parseIncumbentCrmExport('salesforce', {
    peopleCsv: [
      'Work Email,Email,Emails,Secondary Email,Email 2,Opted out of email',
      'work@co.test,primary@co.test,"list1@co.test|list2@co.test",sec@co.test,e2@co.test,Yes',
    ].join('\n'),
  });
  assert.equal(multi.people[0]?.primary_email_norm, 'primary@co.test');
  assert.deepEqual(multi.people[0]?.emails_json, [
    'primary@co.test',
    'work@co.test',
    'sec@co.test',
    'list1@co.test',
    'list2@co.test',
    'e2@co.test',
  ]);
  assert.equal(multi.people[0]?.custom_fields?.work_email, undefined);
  assert.equal(multi.people[0]?.custom_fields?.emails, undefined);

  // Generic CSV parity for person multi-column emails
  const generic = parseCsvRecords(
    [
      'Email,Additional email addresses,Work Email,Opted out of email',
      'a@example.com,"b@example.com; c@example.com",w@example.com,Yes',
    ].join('\n'),
    'person',
  );
  assert.equal(generic.errors.length, 0);
  assert.equal(generic.rows[0]?.primary_email_norm, 'a@example.com');
  assert.deepEqual(generic.rows[0]?.emails_json, ['a@example.com', 'w@example.com', 'b@example.com', 'c@example.com']);
  assert.deepEqual(generic.rows[0]?.custom_fields?.secondary_emails, ['w@example.com', 'b@example.com', 'c@example.com']);
  assert.equal(generic.rows[0]?.custom_fields?.additional_email_addresses, undefined);
  assert.equal(generic.rows[0]?.consent_state, 'withdrawn');
});

test('R6 regression #1: compact money formatter cache is order-independent between USD (1 frac) and JPY (0 frac)', async () => {
  const usdFirst = await import('../dist/index.js?compact_order=usd_first');
  const jpyFirst = await import('../dist/index.js?compact_order=jpy_first');

  const usdA1 = usdFirst.formatCanonicalMoney(150_000, 'USD', { compact: true, symbol: false, includeCode: true });
  const jpyA1 = usdFirst.formatCanonicalMoney(1_500, 'JPY', { compact: true, symbol: false, includeCode: true });
  const jpyA2 = usdFirst.formatCanonicalMoney(1_500, 'JPY', { compact: true, winAnsiSafe: true });
  const usdA2 = usdFirst.formatCanonicalMoney(150_000, 'USD', { compact: true, winAnsiSafe: true });

  const jpyB1 = jpyFirst.formatCanonicalMoney(1_500, 'JPY', { compact: true, symbol: false, includeCode: true });
  const usdB1 = jpyFirst.formatCanonicalMoney(150_000, 'USD', { compact: true, symbol: false, includeCode: true });
  const jpyB2 = jpyFirst.formatCanonicalMoney(1_500, 'JPY', { compact: true, winAnsiSafe: true });
  const usdB2 = jpyFirst.formatCanonicalMoney(150_000, 'USD', { compact: true, winAnsiSafe: true });

  assert.equal(usdA1, 'USD 1.5K');
  assert.equal(usdB1, 'USD 1.5K');
  assert.equal(jpyA1, 'JPY 2K');
  assert.equal(jpyB1, 'JPY 2K');
  assert.equal(usdA2, '$1.5K');
  assert.equal(usdB2, '$1.5K');
  assert.equal(jpyA2, '¥2K');
  assert.equal(jpyB2, '¥2K');
});

test('R6 regression #2: formatCanonicalMoney keeps exact BigInt precision without IEEE-754 float drift', () => {
  assert.equal(formatCanonicalMoney(9007199254740991n, 'KWD'), 'KWD 9,007,199,254,740.991');
  assert.equal(formatCanonicalMoney(-9007199254740991n, 'KWD'), '-KWD 9,007,199,254,740.991');
  assert.equal(formatCanonicalMoney(9007199254740993n, 'KWD'), 'KWD 9,007,199,254,740.993');
  assert.equal(formatCanonicalMoney(9007199254740991n, 'CAD'), 'CA$90,071,992,547,409.91');
  assert.equal(formatCanonicalMoney(9007199254740991n, 'CAD', { includeCode: true }), 'CA$90,071,992,547,409.91 CAD');
  assert.equal(formatCanonicalMoney(-9007199254740991n, 'CAD'), '-CA$90,071,992,547,409.91');
  assert.equal(formatCanonicalMoney(9007199254740993n, 'CHF'), 'CHF 90,071,992,547,409.93');
});

test('R6 regression #4: parseCsvRecords attaches non-enumerable raw money metadata and defers unqualified 3-decimal precision', () => {
  const dealCsv = parseCsvRecords(
    'external_id,title,amount\nd_jpy,Tokyo Deal,10000\nd_kwd,Kuwait Deal,1.250',
    'deal',
  );
  assert.equal(dealCsv.errors.length, 0);
  assert.deepEqual(Object.keys(dealCsv.rows[0] ?? {}), ['external_id', 'title', 'amount_cents']);
  assert.equal(JSON.stringify(dealCsv.rows[0]), '{"external_id":"d_jpy","title":"Tokyo Deal","amount_cents":1000000}');
  const jpyMeta = getCsvRowMoneyMeta(dealCsv.rows[0]);
  assert.equal(jpyMeta?.currencyExplicit, false);
  assert.equal(jpyMeta?.fields['top:amount_cents']?.rawText, '10000');

  const kwdMeta = getCsvRowMoneyMeta(dealCsv.rows[1]);
  assert.equal(kwdMeta?.currencyExplicit, false);
  assert.equal(kwdMeta?.fields['top:amount_cents']?.rawText, '1.250');
  assert.equal(kwdMeta?.fields['top:amount_cents']?.deferredError?.code, 'AMBIGUOUS_NUMBER_FORMAT');
});

test('R6 regression #8: parseCsvRecords respects explicit columnMap overrides on recognized email columns', () => {
  // 1. Explicit columnMap promoting Work Email (or Personal Email) to primary_email_norm takes precedence over Email
  const promotedWork = parseCsvRecords(
    'Email,Work Email,Additional email addresses\ndefault@example.com,work@example.com,extra@example.com',
    'person',
    { 'Work Email': 'primary_email_norm' },
  );
  assert.equal(promotedWork.errors.length, 0);
  assert.equal(promotedWork.rows[0]?.primary_email_norm, 'work@example.com');
  assert.deepEqual(promotedWork.rows[0]?.emails_json, ['work@example.com', 'default@example.com', 'extra@example.com']);
  assert.deepEqual(promotedWork.rows[0]?.custom_fields?.secondary_emails, ['default@example.com', 'extra@example.com']);

  const promotedPersonal = parseCsvRecords(
    'Email,Personal Email\ndefault@example.com,personal@example.com',
    'person',
    { 'Personal Email': 'primary_email_norm' },
  );
  assert.equal(promotedPersonal.rows[0]?.primary_email_norm, 'personal@example.com');
  assert.deepEqual(promotedPersonal.rows[0]?.emails_json, ['personal@example.com', 'default@example.com']);

  // 2. Explicit columnMap targeting custom_fields.legacy_email writes there while still collecting default email columns
  const customMapped = parseCsvRecords(
    'Email,Work Email,Additional email addresses\na@example.com,legacy@example.com,b@example.com',
    'person',
    { 'Work Email': 'custom_fields.legacy_email' },
  );
  assert.equal(customMapped.errors.length, 0);
  assert.equal(customMapped.rows[0]?.primary_email_norm, 'a@example.com');
  assert.equal(customMapped.rows[0]?.custom_fields?.legacy_email, 'legacy@example.com');
  assert.deepEqual(customMapped.rows[0]?.emails_json, ['a@example.com', 'b@example.com']);
  assert.deepEqual(customMapped.rows[0]?.custom_fields?.secondary_emails, ['b@example.com']);
});
