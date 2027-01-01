import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  getCsvRowMoneyMeta,
  parseCanonicalMoney,
  parseCsvRecords,
} from '@archwayai/crm-contracts';
import { registerAppTsxLoader } from './_tsx-loader.mjs';
import {
  autoMapCsvHeaders,
  buildNormalizedCsv,
  detectDroppedEmailIdentityColumns,
  parsePreviewCsv,
} from '../src/lib/csv-import.ts';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const { CsvImportWizardDialog } = require('../src/components/CsvImportWizardDialog.tsx');

/**
 * Mirrors server `reconcileCsvMoneyForRecord` scaling against an existing DB deal currency
 * using the exact `getCsvRowMoneyMeta` attached by `parseCsvRecords`.
 */
function reconcileParsedDealAmount(parsedRow, existingCurrency) {
  const meta = getCsvRowMoneyMeta(parsedRow);
  const incomingCurrency =
    typeof parsedRow.currency === 'string' && parsedRow.currency.trim()
      ? parsedRow.currency.trim().toUpperCase()
      : null;
  const targetCurrency = incomingCurrency ?? existingCurrency ?? undefined;
  const fieldMeta = meta?.fields?.['top:amount_cents'];
  if (!fieldMeta) {
    return {
      currency: targetCurrency ?? 'USD',
      amount_cents: parsedRow.amount_cents,
    };
  }
  const reparsed = parseCanonicalMoney({
    rawAmount: fieldMeta.rawText,
    rawCurrency: targetCurrency,
    alreadyMinorUnits: fieldMeta.alreadyMinorUnits,
  });
  assert.equal(reparsed.ok, true, `reconcile failed for ${fieldMeta.rawText} (${targetCurrency}): ${reparsed.error}`);
  return {
    currency: targetCurrency ?? reparsed.currency ?? 'USD',
    amount_cents: reparsed.minorUnits,
  };
}

describe('Round 7 P0-1: Generic browser CSV wizard preserves all email identities and opt-out suppressions', () => {
  const FIVE_EMAIL_CSV = [
    'Email,Work Email,Personal Email,Additional email addresses,Email 2,Unsubscribed',
    'primary@example.test,work@example.test,personal@example.test,alias@example.test,other@example.test,Yes',
  ].join('\n');

  it('auto-maps all 5 email columns without deduplicating them away and preserves all 5 identities + withdrawn consent end-to-end', () => {
    const parsed = parsePreviewCsv(FIVE_EMAIL_CSV);
    const mapping = autoMapCsvHeaders(parsed.headers, 'person');

    assert.equal(mapping['Email'], 'primary_email_norm');
    assert.equal(mapping['Work Email'], 'emails_json');
    assert.equal(mapping['Personal Email'], 'emails_json');
    assert.equal(mapping['Additional email addresses'], 'emails_json');
    assert.equal(mapping['Email 2'], 'emails_json');
    assert.equal(mapping['Unsubscribed'], 'consent_state');
    assert.deepEqual(detectDroppedEmailIdentityColumns(parsed, mapping, 'person'), []);

    const norm = buildNormalizedCsv(parsed, mapping, 'primary_email_norm');
    assert.equal(norm.validRowCount, 1);
    assert.equal(norm.suppressedCount, 1);
    assert.equal(norm.primaryEmailIdentityCount, 1);
    assert.equal(norm.additionalEmailIdentityCount, 4);
    assert.equal(norm.totalEmailIdentityCount, 5);
    assert.equal(norm.suppressedEmailIdentityCount, 5);
    assert.deepEqual(norm.mappedColumns, ['primary_email_norm', 'emails_json', 'consent_state']);

    const expectedAllEmails = [
      'primary@example.test',
      'work@example.test',
      'personal@example.test',
      'alias@example.test',
      'other@example.test',
    ];
    assert.equal(norm.previewRows[0]?.primary_email_norm, 'primary@example.test');
    assert.deepEqual(JSON.parse(norm.previewRows[0]?.emails_json ?? '[]'), expectedAllEmails);
    assert.equal(norm.previewRows[0]?.consent_state, 'withdrawn');
    assert.deepEqual(norm.normalizedRowsBySourceRow[1], norm.previewRows[0]);

    // Feed normalized CSV straight into server parseCsvRecords (exact POST /v1/bulk/csv/chunked parser)
    const serverParsed = parseCsvRecords(norm.csvText, 'person');
    assert.equal(serverParsed.errors.length, 0, JSON.stringify(serverParsed.errors));
    assert.equal(serverParsed.rows.length, 1);
    assert.equal(serverParsed.rows[0]?.primary_email_norm, 'primary@example.test');
    assert.deepEqual(serverParsed.rows[0]?.emails_json, expectedAllEmails);
    assert.deepEqual(serverParsed.rows[0]?.custom_fields?.secondary_emails, expectedAllEmails.slice(1));
    assert.equal(serverParsed.rows[0]?.consent_state, 'withdrawn');
  });

  it('splits multi-value cells (pat@example.test;alias@example.test) into primary + emails_json and preserves consent', () => {
    const csv = [
      'Email,Unsubscribed',
      'pat@example.test;alias@example.test,Yes',
      '"lead@example.test, backup@example.test\nthird@example.test",TRUE',
    ].join('\n');
    const parsed = parsePreviewCsv(csv);
    const mapping = autoMapCsvHeaders(parsed.headers, 'person');
    assert.equal(mapping.Email, 'primary_email_norm');

    const norm = buildNormalizedCsv(parsed, mapping, 'primary_email_norm');
    assert.equal(norm.validRowCount, 2);
    assert.equal(norm.primaryEmailIdentityCount, 2);
    assert.equal(norm.additionalEmailIdentityCount, 3);
    assert.equal(norm.totalEmailIdentityCount, 5);
    assert.equal(norm.suppressedCount, 2);
    assert.equal(norm.suppressedEmailIdentityCount, 5);
    assert.ok(norm.mappedColumns.includes('emails_json'));

    const serverParsed = parseCsvRecords(norm.csvText, 'person');
    assert.equal(serverParsed.errors.length, 0);
    assert.equal(serverParsed.rows[0]?.primary_email_norm, 'pat@example.test');
    assert.deepEqual(serverParsed.rows[0]?.emails_json, ['pat@example.test', 'alias@example.test']);
    assert.deepEqual(serverParsed.rows[0]?.custom_fields?.secondary_emails, ['alias@example.test']);
    assert.equal(serverParsed.rows[0]?.consent_state, 'withdrawn');

    assert.equal(serverParsed.rows[1]?.primary_email_norm, 'lead@example.test');
    assert.deepEqual(serverParsed.rows[1]?.emails_json, [
      'lead@example.test',
      'backup@example.test',
      'third@example.test',
    ]);
    assert.equal(serverParsed.rows[1]?.consent_state, 'withdrawn');
  });

  it('UI Step 3 displays detected email identities & suppressions and blocks Import with warning + checkbox if an email column is skipped', () => {
    // 1. Default auto-mapping: all 5 identities preserved, zero warning, Import enabled
    const okHtml = renderToStaticMarkup(
      createElement(CsvImportWizardDialog, {
        open: true,
        objectSlug: 'person',
        initialCsvRaw: FIVE_EMAIL_CSV,
        initialStep: 3,
        onClose: () => {},
        onImported: () => {},
      }),
    );
    assert.match(okHtml, /Email identities<strong>5<\/strong>1 primary, 4 additional/);
    assert.match(okHtml, /Suppressed \(opt-out\)<strong>1<\/strong>5 identities blocked/);
    assert.match(okHtml, /primary@example\.test \(\+4 additional\)/);
    assert.doesNotMatch(okHtml, /Acknowledge skipped email identity columns/);

    // 2. User explicitly maps "Work Email" and "Email 2" to skip -> visible alert + checkbox + Import button disabled!
    const droppedHtml = renderToStaticMarkup(
      createElement(CsvImportWizardDialog, {
        open: true,
        objectSlug: 'person',
        initialCsvRaw: FIVE_EMAIL_CSV,
        initialStep: 3,
        initialCustomMapping: { 'Work Email': '', 'Email 2': '' },
        onClose: () => {},
        onImported: () => {},
      }),
    );
    assert.match(droppedHtml, /role="alert"[^>]*aria-label="Dropped email identities confirmation"/);
    assert.match(droppedHtml, /&quot;Work Email&quot;, &quot;Email 2&quot;/);
    assert.match(droppedHtml, /will discard 2 email addresses/);
    assert.match(droppedHtml, /aria-label="Acknowledge skipped email identity columns"/);
    assert.match(droppedHtml, /<button[^>]*disabled=""[^>]*>Import 1 row<\/button>/);
  });
});

describe('Round 7 P0-3: Generic browser CSV wizard preserves currency-omitted raw amounts across USD, JPY, KRW, KWD, and BHD', () => {
  it('Astra repro: Record ID,Deal Name,Amount -> d1,Example,25000 emits amount=25000 (NEVER amount_cents=2500000) and preserves JPY ¥25,000 on server reconcile', () => {
    const csv = ['Record ID,Deal Name,Amount', 'd1,Example,25000'].join('\n');
    const parsed = parsePreviewCsv(csv);
    const mapping = autoMapCsvHeaders(parsed.headers, 'deal');
    const norm = buildNormalizedCsv(parsed, mapping, 'external_id');

    assert.equal(norm.validRowCount, 1);
    assert.equal(norm.hasCurrencyOmittedMoneyRows, true);
    assert.deepEqual(norm.mappedColumns, ['external_id', 'title', 'amount']);
    assert.equal(norm.csvText, 'external_id,title,amount\nd1,Example,25000');
    assert.ok(!norm.csvText.includes('amount_cents'));
    assert.ok(!norm.csvText.includes('2500000'));

    const serverParsed = parseCsvRecords(norm.csvText, 'deal');
    assert.equal(serverParsed.errors.length, 0);
    const row = serverParsed.rows[0];
    const meta = getCsvRowMoneyMeta(row);
    assert.equal(meta?.fields['top:amount_cents']?.rawText, '25000');
    assert.equal(meta?.fields['top:amount_cents']?.alreadyMinorUnits, false);

    // Reconciling the exact same browser-normalized CSV against existing deals of every currency exponent:
    assert.deepEqual(reconcileParsedDealAmount(row, 'JPY'), { currency: 'JPY', amount_cents: 25_000 });
    assert.deepEqual(reconcileParsedDealAmount(row, 'KRW'), { currency: 'KRW', amount_cents: 25_000 });
    assert.deepEqual(reconcileParsedDealAmount(row, 'USD'), { currency: 'USD', amount_cents: 2_500_000 });
    assert.deepEqual(reconcileParsedDealAmount(row, 'KWD'), { currency: 'KWD', amount_cents: 25_000_000 });
    assert.deepEqual(reconcileParsedDealAmount(row, 'BHD'), { currency: 'BHD', amount_cents: 25_000_000 });
  });

  it('supports currency-omitted 3-decimal KWD/BHD partial re-imports (12.500) and explicit currencies for USD, JPY, KRW, KWD, BHD', () => {
    // 1. Omitted currency + 3-decimal amount in update mode (external_id) defers cleanly to existing KWD / BHD record
    const omittedThreeDec = parsePreviewCsv(['Record ID,Deal Name,Amount', 'd_kwd,Kuwait Update,12.500'].join('\n'));
    const omittedNorm = buildNormalizedCsv(omittedThreeDec, autoMapCsvHeaders(omittedThreeDec.headers, 'deal'), 'external_id');
    assert.equal(omittedNorm.validRowCount, 1);
    assert.equal(omittedNorm.csvText, 'external_id,title,amount\nd_kwd,Kuwait Update,12.500');

    const serverDeferred = parseCsvRecords(omittedNorm.csvText, 'deal');
    assert.equal(serverDeferred.errors.length, 0, JSON.stringify(serverDeferred.errors));
    assert.deepEqual(reconcileParsedDealAmount(serverDeferred.rows[0], 'KWD'), { currency: 'KWD', amount_cents: 12_500 });
    assert.deepEqual(reconcileParsedDealAmount(serverDeferred.rows[0], 'BHD'), { currency: 'BHD', amount_cents: 12_500 });

    // 2. Explicit currencies across all 5 ISO-4217 currencies (0, 2, 3 decimal exponents)
    const explicitCsv = [
      'Record ID,Deal Name,Amount,Currency',
      'd_usd,US Deal,25000,USD',
      'd_jpy,Tokyo Deal,25000,JPY',
      'd_krw,Seoul Deal,25000,KRW',
      'd_kwd,Kuwait Deal,12.500,KWD',
      'd_bhd,Bahrain Deal,12.500,BHD',
    ].join('\n');
    const explicitParsed = parsePreviewCsv(explicitCsv);
    const explicitNorm = buildNormalizedCsv(explicitParsed, autoMapCsvHeaders(explicitParsed.headers, 'deal'), 'external_id');
    assert.equal(explicitNorm.validRowCount, 5);
    assert.equal(explicitNorm.hasCurrencyOmittedMoneyRows, false);
    assert.deepEqual(explicitNorm.mappedColumns, ['external_id', 'title', 'amount', 'currency']);

    const serverExplicit = parseCsvRecords(explicitNorm.csvText, 'deal');
    assert.equal(serverExplicit.errors.length, 0, JSON.stringify(serverExplicit.errors));
    assert.deepEqual(
      serverExplicit.rows.map((r) => reconcileParsedDealAmount(r, null)),
      [
        { currency: 'USD', amount_cents: 2_500_000 },
        { currency: 'JPY', amount_cents: 25_000 },
        { currency: 'KRW', amount_cents: 25_000 },
        { currency: 'KWD', amount_cents: 12_500 },
        { currency: 'BHD', amount_cents: 12_500 },
      ],
    );
  });

  it('generic browser wizard also recognizes deal_currency_code and rejects conflicting or unrecognized currency columns', () => {
    const hsInternal = parsePreviewCsv('Record ID,Deal Name,Amount,deal_currency_code\nd1,Tokyo,25000,JPY');
    const hsNorm = buildNormalizedCsv(hsInternal, autoMapCsvHeaders(hsInternal.headers, 'deal'), 'external_id');
    assert.equal(hsNorm.validRowCount, 1);
    assert.equal(hsNorm.csvText, 'external_id,title,amount,currency\nd1,Tokyo,25000,JPY');

    const conflict = parsePreviewCsv('Record ID,Deal Name,Amount,Currency,Deal Currency\nd1,Conflict,25000,USD,JPY');
    const conflictNorm = buildNormalizedCsv(conflict, autoMapCsvHeaders(conflict.headers, 'deal'), 'external_id');
    assert.equal(conflictNorm.validRowCount, 0);
    assert.equal(conflictNorm.rejectedRows.length, 1);
    assert.match(conflictNorm.rejectedRows[0]?.reason ?? '', /Conflicting currency columns/i);

    const unrecognized = parsePreviewCsv('Record ID,Deal Name,Amount,billing_ccy\nd1,Mystery,25000,JPY');
    const unrecNorm = buildNormalizedCsv(unrecognized, autoMapCsvHeaders(unrecognized.headers, 'deal'), 'external_id');
    assert.equal(unrecNorm.validRowCount, 0);
    assert.equal(unrecNorm.rejectedRows.length, 1);
    assert.match(unrecNorm.rejectedRows[0]?.reason ?? '', /Unrecognized currency-bearing column/i);
  });

  it('UI Step 3 preview displays raw deal amount and currency preservation notice (never pre-scaled 2500000)', () => {
    const html = renderToStaticMarkup(
      createElement(CsvImportWizardDialog, {
        open: true,
        objectSlug: 'deal',
        initialCsvRaw: 'Record ID,Deal Name,Amount\nd1,Example,25000',
        initialDealImportMode: 'external_id',
        initialStep: 3,
        onClose: () => {},
        onImported: () => {},
      }),
    );
    assert.match(html, /aria-label="Currency preservation notice"/);
    assert.match(html, /existing records preserve their saved currency on update/i);
    assert.match(html, /25000 \(existing currency preserved\)/);
    assert.ok(!html.includes('2500000'), `Preview must never show pre-scaled 2500000: ${html}`);
  });
});
