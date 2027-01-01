import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isCurrencyBearingColumn,
  parseIncumbentCrmExport,
} from '../dist/index.js';

function summarizeDealTotals(bundle) {
  const totals = {};
  for (const deal of bundle.deals) {
    const ccy = typeof deal.currency === 'string' && deal.currency.trim() ? deal.currency.trim().toUpperCase() : 'USD';
    const minor = typeof deal.amount_cents === 'number' && Number.isFinite(deal.amount_cents) ? deal.amount_cents : 0;
    totals[ccy] = (totals[ccy] ?? 0) + minor;
  }
  return totals;
}

test('R7 P0-6: HubSpot deal_currency_code=JPY yields JPY 25000 (never USD 2500000) and does not leak into custom_fields', () => {
  const bundle = parseIncumbentCrmExport('hubspot', {
    dealsCsv: [
      'Record ID,Deal Name,Deal Stage,Amount,deal_currency_code',
      '123,Renewal,Closed Won,25000,JPY',
    ].join('\n'),
  });

  assert.equal(bundle.conflicts.length, 0, JSON.stringify(bundle.conflicts));
  assert.equal(bundle.warnings.length, 0, JSON.stringify(bundle.warnings));
  assert.equal(bundle.deals.length, 1);
  assert.equal(bundle.deals[0]?.currency, 'JPY');
  assert.equal(bundle.deals[0]?.amount_cents, 25_000);
  assert.equal(bundle.deals[0]?.currency_explicit, true);
  assert.equal(bundle.deals[0]?.custom_fields?.deal_currency_code, undefined);
  assert.deepEqual(summarizeDealTotals(bundle), { JPY: 25_000 });
});

test('R7 P0-6: supports vendor internal and display currency columns across HubSpot, Salesforce, Attio, Folk, and Apollo', () => {
  const headers = [
    ['hubspot', 'hs_deal_currency_code', 'JPY', '25000', 25_000],
    ['hubspot', 'deal_currency_code', 'KWD', '12.500', 12_500],
    ['salesforce', 'CurrencyIsoCode', 'JPY', '40000', 40_000],
    ['attio', 'currency_code', 'KRW', '50000', 50_000],
    ['folk', 'iso_currency_code', 'BHD', '5.250', 5_250],
    ['apollo', 'amount_currency', 'EUR', '1200.50', 120_050],
    ['hubspot', 'deal_currency_iso', 'GBP', '950', 95_000],
    ['salesforce', 'currency_iso_code', 'USD', '3000', 300_000],
  ];

  for (const [source, header, ccy, rawAmount, expectedMinor] of headers) {
    const bundle = parseIncumbentCrmExport(source, {
      dealsCsv: [
        `Record ID,Deal Name,Deal Stage,Amount,${header}`,
        `id_1,Test ${header},Proposal,${rawAmount},${ccy}`,
      ].join('\n'),
    });
    assert.equal(bundle.conflicts.length, 0, `${source}/${header}: ${JSON.stringify(bundle.conflicts)}`);
    assert.equal(bundle.deals.length, 1, `${source}/${header} deal count`);
    assert.equal(bundle.deals[0]?.currency, ccy, `${source}/${header} currency`);
    assert.equal(bundle.deals[0]?.amount_cents, expectedMinor, `${source}/${header} amount_cents`);
    assert.deepEqual(summarizeDealTotals(bundle), { [ccy]: expectedMinor }, `${source}/${header} totals`);
  }
});

test('R7 P0-6: quarantines conflicting recognized currency columns (Currency=USD + Deal Currency=JPY) as CURRENCY_CONFLICT', () => {
  const bundle = parseIncumbentCrmExport('hubspot', {
    dealsCsv: [
      'Record ID,Deal Name,Deal Stage,Amount,Currency,Deal Currency',
      '123,Renewal,Closed Won,25000,USD,JPY',
      '124,Consistent JPY,Closed Won,10000,JPY,JPY',
      '125,Single Populated,Closed Won,15000,,JPY',
    ].join('\n'),
  });

  assert.equal(bundle.deals.length, 2, 'only non-conflicting deals should pass');
  assert.deepEqual(summarizeDealTotals(bundle), { JPY: 25_000 });
  assert.equal(bundle.conflicts.length, 1);
  assert.equal(bundle.conflicts[0]?.object, 'deal');
  assert.equal(bundle.conflicts[0]?.reason, 'currency_conflict');
  assert.equal(bundle.conflicts[0]?.code, 'CURRENCY_CONFLICT');
  assert.equal(bundle.conflicts[0]?.action, 'skipped');
  assert.deepEqual(bundle.conflicts[0]?.currency_columns, ['Currency', 'Deal Currency']);
  assert.match(bundle.conflicts[0]?.message ?? '', /Currency="USD"/);
  assert.match(bundle.conflicts[0]?.message ?? '', /Deal Currency="JPY"/);
});

test('R7 P0-6: quarantines duplicate colliding Currency headers with conflicting values as CURRENCY_CONFLICT', () => {
  const bundle = parseIncumbentCrmExport('hubspot', {
    dealsCsv: [
      'Record ID,Deal Name,Deal Stage,Amount,Currency,Currency',
      '201,Dup Header Conflict,Proposal,25000,USD,JPY',
    ].join('\n'),
  });

  assert.equal(bundle.deals.length, 0);
  assert.equal(bundle.conflicts.length, 1);
  assert.equal(bundle.conflicts[0]?.code, 'CURRENCY_CONFLICT');
  assert.equal(bundle.conflicts[0]?.reason, 'currency_conflict');
});

test('R7 P0-6: quarantines unrecognized currency-bearing column (billing_ccy=JPY) alongside monetary amount as UNRECOGNIZED_CURRENCY_COLUMN', () => {
  const bundle = parseIncumbentCrmExport('hubspot', {
    dealsCsv: [
      'Record ID,Deal Name,Deal Stage,Amount,billing_ccy',
      '301,Tokyo Renewal,Closed Won,25000,JPY',
    ].join('\n'),
  });

  assert.equal(bundle.deals.length, 0, 'unrecognized currency column must never default to USD');
  assert.deepEqual(summarizeDealTotals(bundle), {});
  assert.equal(bundle.conflicts.length, 1);
  assert.equal(bundle.conflicts[0]?.object, 'deal');
  assert.equal(bundle.conflicts[0]?.reason, 'invalid_currency');
  assert.equal(bundle.conflicts[0]?.code, 'UNRECOGNIZED_CURRENCY_COLUMN');
  assert.equal(bundle.conflicts[0]?.action, 'skipped');
  assert.deepEqual(bundle.conflicts[0]?.currency_columns, ['billing_ccy']);
  assert.match(bundle.conflicts[0]?.message ?? '', /billing_ccy="JPY"/);
  assert.match(bundle.conflicts[0]?.message ?? '', /never silently defaulted to USD/i);
});

test('R7 P0-6: quarantines unrecognized currency-bearing column conflicting with recognized Currency as UNRECOGNIZED_CURRENCY_COLUMN', () => {
  const bundle = parseIncumbentCrmExport('hubspot', {
    dealsCsv: [
      'Record ID,Deal Name,Deal Stage,Amount,Currency,billing_ccy',
      '302,Disagreement Deal,Proposal,25000,USD,JPY',
    ].join('\n'),
  });

  assert.equal(bundle.deals.length, 0);
  assert.equal(bundle.conflicts.length, 1);
  assert.equal(bundle.conflicts[0]?.reason, 'currency_conflict');
  assert.equal(bundle.conflicts[0]?.code, 'UNRECOGNIZED_CURRENCY_COLUMN');
  assert.match(bundle.conflicts[0]?.message ?? '', /Currency="USD"/);
  assert.match(bundle.conflicts[0]?.message ?? '', /billing_ccy="JPY"/);
});

test('R7 P0-6: quarantines invalid ISO-4217 code as INVALID_CURRENCY_CODE and handles company currency columns identically', () => {
  const bundle = parseIncumbentCrmExport('hubspot', {
    companiesCsv: [
      'Record ID,Company Name,Company Domain Name,Customer ARR,company_currency_code,Currency,billing_ccy',
      'c1,Tokyo Co,tokyo.example,25000,JPY,,',
      'c2,Conflict Co,conflict.example,25000,JPY,USD,',
      'c3,Mystery CCY Co,mystery.example,25000,,,JPY',
      'c4,Bogus ISO Co,bogus.example,25000,NOTISO,,',
    ].join('\n'),
  });

  assert.equal(bundle.companies.length, 1);
  assert.equal(bundle.companies[0]?.domain_norm, 'tokyo.example');
  assert.equal(bundle.companies[0]?.currency, 'JPY');
  assert.equal(bundle.companies[0]?.arr_cents, 25_000);
  assert.equal(bundle.companies[0]?.custom_fields?.company_currency_code, undefined);

  assert.equal(bundle.conflicts.length, 3);
  const byDomain = new Map(bundle.conflicts.map((c) => [c.incoming_domain, c]));
  assert.equal(byDomain.get('conflict.example')?.code, 'CURRENCY_CONFLICT');
  assert.equal(byDomain.get('mystery.example')?.code, 'UNRECOGNIZED_CURRENCY_COLUMN');
  assert.equal(byDomain.get('bogus.example')?.code, 'INVALID_CURRENCY_CODE');
});

test('R7 P0-6: isCurrencyBearingColumn avoids false positives on non-currency headers like currency_exchange_rate and recurring_revenue', () => {
  assert.equal(isCurrencyBearingColumn('billing_ccy'), true);
  assert.equal(isCurrencyBearingColumn('invoice_currency'), true);
  assert.equal(isCurrencyBearingColumn('custom_iso_currency'), true);
  assert.equal(isCurrencyBearingColumn('deal_ccy'), true);
  assert.equal(isCurrencyBearingColumn('currency_exchange_rate'), false);
  assert.equal(isCurrencyBearingColumn('fx_rate'), false);
  assert.equal(isCurrencyBearingColumn('recurring_revenue'), false);
  assert.equal(isCurrencyBearingColumn('current_stage'), false);
  assert.equal(isCurrencyBearingColumn('concurrent_users'), false);
  assert.equal(isCurrencyBearingColumn('accuracy'), false);

  // Deals carrying currency_exchange_rate alongside USD must NOT be false-positive quarantined
  const bundle = parseIncumbentCrmExport('hubspot', {
    dealsCsv: [
      'Record ID,Deal Name,Deal Stage,Amount,Currency,currency_exchange_rate,current_stage',
      '401,FX Deal,Proposal,1000,USD,1.08,Active',
    ].join('\n'),
  });
  assert.equal(bundle.conflicts.length, 0, JSON.stringify(bundle.conflicts));
  assert.equal(bundle.deals.length, 1);
  assert.equal(bundle.deals[0]?.currency, 'USD');
  assert.equal(bundle.deals[0]?.amount_cents, 100_000);
});

test('R7 P0-6 regression: HubSpot converted-amount-in-currency columns and Currency Symbol never cause false quarantines', () => {
  for (const header of [
    'amount_in_company_currency',
    'closed_amount_in_company_currency',
    'weighted_amount_in_company_currency',
    'forecast_amount_in_company_currency',
    'annual_contract_value_in_company_currency',
    'hs_amount_in_home_currency',
    'amount_in_base_currency',
    'amount_in_reporting_currency',
    'amount_in_local_currency',
    'amount_in_workspace_currency',
    'amount_in_account_currency',
    'amount_in_usd_currency',
    'currency_symbol',
    'deal_currency_symbol',
  ]) {
    assert.equal(isCurrencyBearingColumn(header), false, `${header} must not be classified as a currency-code column`);
  }
  assert.equal(isCurrencyBearingColumn('billing_ccy'), true);
  assert.equal(isCurrencyBearingColumn('reporting_currency'), true);

  // 1. Standard HubSpot multi-currency deal export with "Amount in company currency"
  const multiCurrency = parseIncumbentCrmExport('hubspot', {
    dealsCsv: [
      'Record ID,Deal Name,Deal Stage,Amount,Currency,Amount in company currency',
      'hs_1,Tokyo Renewal,Closed Won,25000,JPY,167.50',
    ].join('\n'),
  });
  assert.equal(multiCurrency.conflicts.length, 0, JSON.stringify(multiCurrency.conflicts));
  assert.equal(multiCurrency.deals.length, 1);
  assert.equal(multiCurrency.deals[0]?.currency, 'JPY');
  assert.equal(multiCurrency.deals[0]?.amount_cents, 25_000);
  assert.equal(multiCurrency.deals[0]?.custom_fields?.amount_in_company_currency, '167.50');
  assert.deepEqual(summarizeDealTotals(multiCurrency), { JPY: 25_000 });

  // 2. "Amount in company currency" & "hs_amount_in_home_currency" with NO Currency column
  const noCcy = parseIncumbentCrmExport('hubspot', {
    dealsCsv: [
      'Record ID,Deal Name,Deal Stage,Amount,Amount in company currency,Closed amount in company currency,Weighted amount in company currency,Forecast amount in company currency,Annual contract value in company currency,hs_amount_in_home_currency',
      'hs_2,US Renewal,Closed Won,25000,25000,25000,25000,25000,25000,25000',
    ].join('\n'),
  });
  assert.equal(noCcy.conflicts.length, 0, JSON.stringify(noCcy.conflicts));
  assert.equal(noCcy.deals.length, 1);
  assert.equal(noCcy.deals[0]?.amount_cents, 2_500_000);

  // 3. Currency Symbol="¥" alongside Currency="JPY"
  const withSymbol = parseIncumbentCrmExport('hubspot', {
    dealsCsv: [
      'Record ID,Deal Name,Deal Stage,Amount,Currency,Currency Symbol,hs_amount_in_home_currency',
      'hs_3,Osaka Expansion,Proposal,25000,JPY,¥,167.50',
    ].join('\n'),
  });
  assert.equal(withSymbol.conflicts.length, 0, JSON.stringify(withSymbol.conflicts));
  assert.equal(withSymbol.deals.length, 1);
  assert.equal(withSymbol.deals[0]?.currency, 'JPY');
  assert.equal(withSymbol.deals[0]?.amount_cents, 25_000);
});
