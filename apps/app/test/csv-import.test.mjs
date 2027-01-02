import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseCsvRecords, parseIncumbentCrmExport } from '@archwayai/crm-contracts';
import { registerAppTsxLoader } from './_tsx-loader.mjs';
import {
  autoMapCsvHeaders,
  buildMigrationRequestPayload,
  buildNormalizedCsv,
  CSV_IMPORT_SOURCES,
  extractGtmRouterRows,
  failureFile,
  formatCurrencyTotals,
  getCsvImportSource,
  getSampleCsvForImport,
  normalizeCellValue,
  parseMigrationDryRunPlan,
  parsePreviewCsv,
  resolveCsvUniqueField,
  SAMPLE_CSV_BY_OBJECT,
  SAMPLE_LINKEDIN_AUDIENCE_CSV,
} from '../src/lib/csv-import.ts';

registerAppTsxLoader();
const require = createRequire(import.meta.url);
const { NextRequest } = require('next/server');
const { CsvImportWizardDialog } = require('../src/components/CsvImportWizardDialog.tsx');
const crmProxy = require('../src/app/api/crm/[...path]/route.ts');

describe('Wave L CSV quick-import parser and auto-mapper', () => {
  it('exposes a unified source registry covering Generic, HubSpot, Salesforce, Folk, Attio, and Apollo', () => {
    assert.deepEqual(
      CSV_IMPORT_SOURCES.map((s) => s.id),
      ['generic', 'hubspot', 'salesforce', 'folk', 'attio', 'apollo'],
    );
    for (const src of CSV_IMPORT_SOURCES) {
      assert.ok(src.label.length > 0, `${src.id} label`);
      assert.ok(src.description.length > 0, `${src.id} description`);
      assert.ok(src.exportHint.length > 0, `${src.id} exportHint`);
      assert.equal(src.usesIncumbentMigrator, src.id !== 'generic');
    }
    assert.equal(getCsvImportSource('attio').label, 'Attio Export CSV');
    assert.equal(getCsvImportSource('apollo').label, 'Apollo.io Export CSV');
  });

  it('parses RFC-4180 CSV with quoted commas and escaped quotes', () => {
    const parsed = parsePreviewCsv(
      'Company Name,Website URL,Industry\r\n"Acme, ""Global"" Inc.",https://www.acme.io/pricing,"SaaS, B2B"\r\n',
    );
    assert.deepEqual(parsed.headers, ['Company Name', 'Website URL', 'Industry']);
    assert.equal(parsed.rows.length, 1);
    assert.equal(parsed.rows[0]?.[0], 'Acme, "Global" Inc.');
    assert.equal(parsed.rows[0]?.[2], 'SaaS, B2B');
  });

  it('auto-maps company, person, and deal columns while separating Annual Revenue from Customer ARR', () => {
    const parsed = parsePreviewCsv(SAMPLE_CSV_BY_OBJECT.company);
    const mapping = autoMapCsvHeaders(parsed.headers, 'company');
    assert.equal(mapping['Company Name'], 'name');
    assert.equal(mapping['Website URL'], 'domain_norm');
    assert.equal(mapping['Annual Revenue'], 'annual_revenue_cents');

    const norm = buildNormalizedCsv(parsed, mapping, 'domain_norm');
    assert.equal(norm.validRowCount, 3);
    assert.equal(norm.duplicateKeyCount, 0);
    assert.equal(norm.missingDedupCount, 0);
    assert.equal(norm.previewRows[0]?.domain_norm, 'velocitycloud.io');
    assert.equal(norm.previewRows[0]?.annual_revenue, '$120000');
    assert.equal(norm.previewRows[0]?.annual_revenue_cents, undefined);
    assert.equal(norm.previewRows[0]?.arr_cents, undefined);

    const personParsed = parsePreviewCsv(SAMPLE_CSV_BY_OBJECT.person);
    const personMap = autoMapCsvHeaders(personParsed.headers, 'person');
    assert.equal(personMap['Work Email'], 'primary_email_norm');
    assert.equal(personMap['Job Title'], 'title');
  });

  it('auto-maps Attio company, person, and deal CSV headers and normalizes multi-value domains/emails', () => {
    const companyParsed = parsePreviewCsv(getSampleCsvForImport('company', 'attio'));
    const companyMap = autoMapCsvHeaders(companyParsed.headers, 'company', undefined, 'attio');
    assert.equal(companyMap.Name, 'name');
    assert.equal(companyMap.Domains, 'domain_norm');
    assert.equal(companyMap.Categories, 'industry');
    assert.equal(companyMap['Estimated ARR'], 'estimated_arr_cents');

    const personParsed = parsePreviewCsv(getSampleCsvForImport('person', 'attio'));
    const personMap = autoMapCsvHeaders(personParsed.headers, 'person', undefined, 'attio');
    assert.equal(personMap['First Name'], 'first_name');
    assert.equal(personMap['Last Name'], 'last_name');
    assert.equal(personMap['Primary Email'], 'primary_email_norm');
    assert.equal(personMap['Job Title'], 'title');
    assert.equal(personMap['Associated Company'], 'company_name');
    assert.equal(personMap['Associated Company Domain'], 'domain_norm');

    const dealParsed = parsePreviewCsv(getSampleCsvForImport('deal', 'attio'));
    const dealMap = autoMapCsvHeaders(dealParsed.headers, 'deal', undefined, 'attio');
    assert.equal(dealMap.Name, 'title');
    assert.equal(dealMap['Deal Stage'], 'stage_slug');
    assert.equal(dealMap['Deal Value'], 'amount_cents');
    assert.equal(dealMap['Expected Close Date'], 'close_date');

    assert.equal(normalizeCellValue('domain_norm', 'https://www.acme.io/about; acme.com'), 'acme.io');
    assert.equal(normalizeCellValue('primary_email_norm', 'Ada Lovelace <ADA@ACME.IO>; other@acme.io'), 'ada@acme.io');
    assert.equal(normalizeCellValue('domain_norm', '["acme.io", "acme.com"]'), 'acme.io');
    assert.equal(normalizeCellValue('domain_norm', '["https://www.acme.io/pricing", "acme.com"]'), 'acme.io');
    assert.equal(normalizeCellValue('primary_email_norm', '["ada@acme.io", "bob@acme.io"]'), 'ada@acme.io');
    assert.equal(normalizeCellValue('primary_email_norm', '["Ada Lovelace <ADA@ACME.IO>", "bob@acme.io"]'), 'ada@acme.io');
    assert.equal(normalizeCellValue('domain_norm', '[]'), '');
    assert.equal(normalizeCellValue('primary_email_norm', '[]'), '');
  });

  it('auto-maps Apollo company and person CSV headers without confusing Company Linkedin Url for person linkedin_url', () => {
    const apolloCompanyCsv = getSampleCsvForImport('company', 'apollo');
    const companyParsed = parsePreviewCsv(apolloCompanyCsv);
    const companyMap = autoMapCsvHeaders(companyParsed.headers, 'company', undefined, 'apollo');
    assert.equal(companyMap.Company, 'name');
    assert.equal(companyMap.Website, 'domain_norm');
    assert.equal(companyMap.Industry, 'industry');
    assert.equal(companyMap['Annual Revenue'], 'annual_revenue_cents');

    const apolloPersonCsv = getSampleCsvForImport('person', 'apollo');
    const personParsed = parsePreviewCsv(apolloPersonCsv);
    const personMap = autoMapCsvHeaders(
      personParsed.headers,
      'person',
      [
        { slug: 'employees', label: 'Employees' },
        { slug: 'email_status', label: 'Email Status' },
        { slug: 'apollo_contact_id', label: 'Apollo Contact Id' },
        { slug: 'company_linkedin_url', label: 'Company Linkedin Url' },
      ],
      'apollo',
    );
    assert.equal(personMap['First Name'], 'first_name');
    assert.equal(personMap['Last Name'], 'last_name');
    assert.equal(personMap.Email, 'primary_email_norm');
    assert.equal(personMap.Title, 'title');
    assert.equal(personMap.Company, 'company_name');
    assert.equal(personMap.Website, 'domain_norm');
    assert.equal(personMap['Company Linkedin Url'], 'company_linkedin_url');
    assert.equal(personMap.Employees, 'employees');
    assert.equal(personMap['Email Status'], 'email_status');
    assert.equal(personMap['Apollo Contact Id'], 'apollo_contact_id');

    // Without custom fields, Company Linkedin Url must not hijack person linkedin_url
    const standardPersonMap = autoMapCsvHeaders(
      ['First Name', 'Email', 'Company Linkedin Url', 'Person Linkedin Url', 'Corporate Phone'],
      'person',
      undefined,
      'apollo',
    );
    assert.equal(standardPersonMap['Company Linkedin Url'], '');
    assert.equal(standardPersonMap['Person Linkedin Url'], 'linkedin_url');
    assert.equal(standardPersonMap['Corporate Phone'], 'phone');
  });

  it('detects duplicate dedup keys and skips rows missing the unique key', () => {
    const parsed = parsePreviewCsv(
      'Company Name,Website URL\nVelocity,https://velocity.io\nVelocity Dup,https://www.velocity.io/about\nNo Domain,\n',
    );
    const mapping = autoMapCsvHeaders(parsed.headers, 'company');
    const norm = buildNormalizedCsv(parsed, mapping, 'domain_norm');
    assert.equal(norm.validRowCount, 2);
    assert.equal(norm.duplicateKeyCount, 1);
    assert.equal(norm.missingDedupCount, 1);
  });

  it('extracts deduplicated GTM Router batch payloads with immutable origin_bucket (Wave S)', () => {
    const parsed = parsePreviewCsv(SAMPLE_LINKEDIN_AUDIENCE_CSV);
    const mapping = autoMapCsvHeaders(parsed.headers, 'person');
    assert.equal(mapping['LinkedIn URL'], 'linkedin_url');
    assert.equal(mapping['Company Name'], 'company_name');
    assert.equal(mapping.Website, 'domain_norm');

    const batch = extractGtmRouterRows(parsed, mapping, 'linkedin_post_engager');
    assert.equal(batch.rows.length, 3);
    assert.equal(batch.skippedMissingEmail, 0);
    assert.equal(batch.rows[0]?.origin_bucket, 'linkedin_post_engager');
    assert.equal(batch.rows[0]?.person.email, 'elena@velocitycloud.io');
    assert.equal(batch.rows[0]?.person.linkedin_url, 'https://www.linkedin.com/in/elena-park');
    assert.equal(batch.rows[0]?.company?.name, 'Velocity Cloud');
    assert.equal(batch.rows[0]?.company?.domain, 'velocitycloud.io');
  });

  it('R2 P0-3 & R7 P0-3: preserves major-unit decimal amounts without premature 100x scaling while keeping explicit *_cents lossless and separating Annual Revenue from Customer ARR', () => {
    assert.equal(normalizeCellValue('amount_cents', '5000', 'Amount'), '5000');
    assert.equal(normalizeCellValue('amount_cents', '5001', 'Amount'), '5001');
    assert.equal(normalizeCellValue('amount_cents', '12345', 'amount_cents'), '12345');
    assert.equal(normalizeCellValue('amount_cents', '€1.234,56', 'Amount'), '1234.56');

    const dealParsed = parsePreviewCsv('Deal Name,Amount\nFive Thousand,5000\nFive Thousand One,5001');
    const dealMap = autoMapCsvHeaders(dealParsed.headers, 'deal');
    const dealNorm = buildNormalizedCsv(dealParsed, dealMap, 'none');
    assert.equal(dealNorm.previewRows[0]?.amount, '5000');
    assert.equal(dealNorm.previewRows[1]?.amount, '5001');
    assert.equal(dealNorm.previewRows[0]?.amount_cents, undefined);
    const parsedDeals = parseCsvRecords(dealNorm.csvText, 'deal');
    assert.equal(parsedDeals.rows[0]?.amount_cents, 500_000);
    assert.equal(parsedDeals.rows[1]?.amount_cents, 500_100);

    const centsDealParsed = parsePreviewCsv('Deal Name,amount_cents\nExact Cents,12345');
    const centsDealMap = autoMapCsvHeaders(centsDealParsed.headers, 'deal');
    const centsDealNorm = buildNormalizedCsv(centsDealParsed, centsDealMap, 'none');
    assert.equal(centsDealNorm.previewRows[0]?.amount_cents, '12345');

    const prospectParsed = parsePreviewCsv('Company Name,Website,Annual Revenue\nAcme,acme.test,$5000000');
    const prospectMap = autoMapCsvHeaders(prospectParsed.headers, 'company');
    assert.equal(prospectMap['Annual Revenue'], 'annual_revenue_cents');
    const prospectNorm = buildNormalizedCsv(prospectParsed, prospectMap, 'domain_norm');
    assert.equal(prospectNorm.previewRows[0]?.annual_revenue, '$5000000');
    assert.equal(prospectNorm.previewRows[0]?.arr_cents, undefined);
    const parsedForApi = parseCsvRecords(prospectNorm.csvText, 'company');
    assert.equal(parsedForApi.rows[0]?.arr_cents, undefined);
    assert.equal(parsedForApi.rows[0]?.custom_fields?.annual_revenue_cents, 500_000_000);
  });

  it('R2 P0-4: normalizes generic UI Unsubscribed, Do Not Contact, and subscription opt-out columns into operational consent_state', () => {
    const parsed = parsePreviewCsv(
      [
        'Email,Unsubscribed,Do Not Contact,Opted out of email: Marketing Information',
        'alice@example.com,Yes,true,',
        'bob@example.com,No,true,',
        'carol@example.com,No,false,TRUE',
        'dan@example.com,No,false,FALSE',
      ].join('\n'),
    );
    const mapping = autoMapCsvHeaders(parsed.headers, 'person');
    assert.equal(mapping.Unsubscribed, 'consent_state');
    assert.equal(mapping['Do Not Contact'], 'consent_state');
    assert.equal(mapping['Opted out of email: Marketing Information'], 'consent_state');

    const norm = buildNormalizedCsv(parsed, mapping, 'primary_email_norm');
    assert.equal(norm.validRowCount, 4);
    assert.equal(norm.suppressedCount, 3);
    assert.deepEqual(
      norm.previewRows.map((r) => [r.primary_email_norm, r.consent_state]),
      [
        ['alice@example.com', 'withdrawn'],
        ['bob@example.com', 'withdrawn'],
        ['carol@example.com', 'withdrawn'],
        ['dan@example.com', ''],
      ],
    );
  });

  it('R2 P0-2: generic deals default to create-only mode (none), allow duplicate titles, and support external_id mode', () => {
    assert.equal(resolveCsvUniqueField('deal'), 'none');
    assert.equal(resolveCsvUniqueField('deal', undefined, 'external_id'), 'external_id');

    const dupTitles = parsePreviewCsv('Deal Name,Amount,Deal Stage\nAnnual Renewal,5000,proposal\nAnnual Renewal,7500,discovery');
    const dupMap = autoMapCsvHeaders(dupTitles.headers, 'deal');
    const dupNorm = buildNormalizedCsv(dupTitles, dupMap, 'none');
    assert.equal(dupNorm.validRowCount, 2);
    assert.equal(dupNorm.duplicateKeyCount, 0);
    assert.equal(dupNorm.previewRows[0]?.amount, '5000');
    assert.equal(dupNorm.previewRows[1]?.amount, '7500');

    const extDeals = parsePreviewCsv('Record ID,Deal Name,Amount\nd_1,Annual Renewal,5000\n,Missing ID,1000');
    const extMap = autoMapCsvHeaders(extDeals.headers, 'deal');
    assert.equal(extMap['Record ID'], 'external_id');
    const extNorm = buildNormalizedCsv(extDeals, extMap, 'external_id');
    assert.equal(extNorm.validRowCount, 1);
    assert.equal(extNorm.missingDedupCount, 1);
    assert.equal(extNorm.previewRows[0]?.external_id, 'd_1');

    const dealDialogHtml = renderToStaticMarkup(
      createElement(CsvImportWizardDialog, {
        open: true,
        objectSlug: 'deal',
        onClose: () => {},
        onImported: () => {},
      }),
    );
    assert.match(dealDialogHtml, /How to match deals/);
    assert.match(dealDialogHtml, /Create new deals \(allow duplicate names\)/);
  });

  it('R2 P0-2 & P0-5: all 6 bundled sample CSV sources across company, person, and deal parse cleanly with zero skips or warnings', () => {
    for (const src of CSV_IMPORT_SOURCES) {
      for (const obj of ['company', 'person', 'deal']) {
        const csv = getSampleCsvForImport(obj, src.id);
        const preview = parsePreviewCsv(csv);
        assert.ok(preview.rows.length > 0, `${src.id}/${obj} sample should have rows`);

        if (src.usesIncumbentMigrator) {
          const input =
            obj === 'company'
              ? { companiesCsv: csv }
              : obj === 'person'
                ? { peopleCsv: csv }
                : { dealsCsv: csv };
          const bundle = parseIncumbentCrmExport(src.id, input);
          assert.equal(bundle.warnings.length, 0, `${src.id}/${obj} warnings: ${JSON.stringify(bundle.warnings)}`);
          const parsedCount =
            obj === 'company'
              ? bundle.companies.length
              : obj === 'person'
                ? bundle.people.length
                : bundle.deals.length;
          assert.equal(parsedCount, preview.rows.length, `${src.id}/${obj} must not skip any sample rows`);
          if (src.id === 'apollo' && obj === 'person') {
            assert.deepEqual(bundle.people[0]?.external_refs, { apollo_id: 'apollo_ct_101' });
            assert.equal(bundle.people[0]?.custom_fields?.apollo_contact_id, undefined);
          }
        } else {
          const mapping = autoMapCsvHeaders(preview.headers, obj);
          const uniqueField = resolveCsvUniqueField(obj);
          const norm = buildNormalizedCsv(preview, mapping, uniqueField);
          assert.equal(norm.validRowCount, preview.rows.length, `${src.id}/${obj} generic valid rows`);
          assert.equal(norm.missingDedupCount, 0, `${src.id}/${obj} generic missing keys`);
          const serverRows = parseCsvRecords(norm.csvText, obj);
          assert.equal(serverRows.rows.length, preview.rows.length, `${src.id}/${obj} server parse count`);
        }
      }
    }
  });

  it('R2 P0-6: builds dry_run=true preview and dry_run=false apply payloads with number_format and parses server dry-run plans', () => {
    const dryPayload = buildMigrationRequestPayload({
      source: 'hubspot',
      objectSlug: 'deal',
      csvRaw: 'Record ID,Deal Name,Amount\n1,Alpha,1.234',
      dryRun: true,
      numberFormat: 'eu',
    });
    assert.deepEqual(dryPayload, {
      source: 'hubspot',
      deals_csv: 'Record ID,Deal Name,Amount\n1,Alpha,1.234',
      dry_run: true,
      number_format: 'eu',
    });

    const livePayload = buildMigrationRequestPayload({
      source: 'hubspot',
      objectSlug: 'deal',
      csvRaw: 'Record ID,Deal Name,Amount\n1,Alpha,1.234',
      dryRun: false,
      numberFormat: 'eu',
    });
    assert.equal(livePayload.dry_run, false);
    assert.equal(livePayload.number_format, 'eu');

    const plan = parseMigrationDryRunPlan(
      {
        ok: true,
        dry_run: true,
        import_batch_id: 'mig_1234',
        would_create: { companies: 0, people: 2, deals: 1 },
        would_update: { companies: 1, people: 0, deals: 1 },
        conflicts: [
          {
            object: 'company',
            reason: 'identity_conflict',
            incoming_name: 'Collision Co',
            incoming_domain: 'old.test',
            incoming_external_id: '2',
            matched_ids: ['co_1'],
            existing_external_ids: ['1'],
            action: 'skipped',
          },
        ],
        suppressed_contacts: 1,
        total_deal_amount_by_currency: { EUR: 123_456, USD: 500_000 },
        warnings: ['hubspot: identity conflict'],
      },
      'hubspot',
    );
    assert.ok(plan);
    assert.equal(plan.importBatchId, 'mig_1234');
    assert.deepEqual(plan.wouldCreate, { companies: 0, people: 2, deals: 1 });
    assert.deepEqual(plan.wouldUpdate, { companies: 1, people: 0, deals: 1 });
    assert.equal(plan.conflicts.length, 1);
    assert.equal(plan.conflicts[0]?.reason, 'identity_conflict');
    assert.equal(plan.suppressedContacts, 1);
    assert.deepEqual(formatCurrencyTotals(plan.totalDealAmountByCurrency), ['EUR 1,234.56', 'USD 5,000.00']);
    assert.deepEqual(plan.warnings, ['hubspot: identity conflict']);
  });

  it('merges two custom headers mapped to consent_state fail-closed in buildNormalizedCsv', () => {
    const parsed = parsePreviewCsv(
      [
        'Email,Flag A,Flag B',
        'alice@example.com,withdrawn,granted',
        'bob@example.com,granted,withdrawn',
        'carol@example.com,unknown,granted',
        'dan@example.com,opted_out,subscribed',
      ].join('\n'),
    );
    const mapping = {
      Email: 'primary_email_norm',
      'Flag A': 'consent_state',
      'Flag B': 'consent_state',
    };
    const norm = buildNormalizedCsv(parsed, mapping, 'primary_email_norm');
    assert.equal(norm.validRowCount, 4);
    assert.equal(norm.suppressedCount, 3);
    assert.deepEqual(
      norm.previewRows.map((r) => [r.primary_email_norm, r.consent_state]),
      [
        ['alice@example.com', 'withdrawn'],
        ['bob@example.com', 'withdrawn'],
        ['carol@example.com', 'granted'],
        ['dan@example.com', 'withdrawn'],
      ],
    );
  });

  it('preview-mode POST /api/crm/bulk/csv/chunked accepts Generic Deal unique_field=none and partial company CSV updates', async (t) => {
    const prevApiUrl = process.env.CRM_API_URL;
    const prevPreview = process.env.ARCHWAY_PREVIEW_MODE;
    t.after(() => {
      if (prevApiUrl === undefined) delete process.env.CRM_API_URL;
      else process.env.CRM_API_URL = prevApiUrl;
      if (prevPreview === undefined) delete process.env.ARCHWAY_PREVIEW_MODE;
      else process.env.ARCHWAY_PREVIEW_MODE = prevPreview;
    });
    delete process.env.CRM_API_URL;
    process.env.ARCHWAY_PREVIEW_MODE = '1';

    // (a) Bundled Generic Deal sample with unique_field='none'
    const dealSample = getSampleCsvForImport('deal', 'generic');
    const dealRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/bulk/csv/chunked', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          object_slug: 'deal',
          unique_field: 'none',
          csv_text: dealSample,
        }),
      }),
      { params: Promise.resolve({ path: ['bulk', 'csv', 'chunked'] }) },
    );
    assert.equal(dealRes.status, 200);
    const dealJson = await dealRes.json();
    assert.equal(dealJson.ok, true);
    assert.equal(dealJson.previewMode, true);
    assert.equal(dealJson.totalRows, 2);
    assert.equal(dealJson.processedRows, 2);
    assert.equal(dealJson.failedRows, 0);

    // Missing deal title under unique_field='none' must still be rejected cleanly
    const badDealRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/bulk/csv/chunked', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          object_slug: 'deal',
          unique_field: 'none',
          csv_text: 'Deal Name,Amount\n,$1000\nValid Deal,$2000',
        }),
      }),
      { params: Promise.resolve({ path: ['bulk', 'csv', 'chunked'] }) },
    );
    const badDealJson = await badDealRes.json();
    assert.equal(badDealJson.processedRows, 1);
    assert.equal(badDealJson.failedRows, 1);
    assert.match(badDealJson.errorCsv, /Missing deal title/);

    // (b) Partial company CSV (domain_norm present, name omitted) must NOT fail with Missing company name
    const partialCoRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/bulk/csv/chunked', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          object_slug: 'company',
          unique_field: 'domain_norm',
          csv_text: 'domain_norm,industry\nacme.test,SaaS',
        }),
      }),
      { params: Promise.resolve({ path: ['bulk', 'csv', 'chunked'] }) },
    );
    assert.equal(partialCoRes.status, 200);
    const partialCoJson = await partialCoRes.json();
    assert.equal(partialCoJson.ok, true);
    assert.equal(partialCoJson.totalRows, 1);
    assert.equal(partialCoJson.processedRows, 1);
    assert.equal(partialCoJson.failedRows, 0);
  });

  it('preview-mode POST /api/crm/import/migrate honors number_format=eu and returns full server-compatible dry_run plan', async (t) => {
    const prevApiUrl = process.env.CRM_API_URL;
    const prevPreview = process.env.ARCHWAY_PREVIEW_MODE;
    t.after(() => {
      if (prevApiUrl === undefined) delete process.env.CRM_API_URL;
      else process.env.CRM_API_URL = prevApiUrl;
      if (prevPreview === undefined) delete process.env.ARCHWAY_PREVIEW_MODE;
      else process.env.ARCHWAY_PREVIEW_MODE = prevPreview;
    });
    delete process.env.CRM_API_URL;
    process.env.ARCHWAY_PREVIEW_MODE = '1';

    // (a) number_format='eu' with 1.234 resolves as 123400 cents (EUR) with zero ambiguity warnings
    const euRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/import/migrate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          source: 'hubspot',
          dry_run: true,
          number_format: 'eu',
          deals_csv: 'Record ID,Deal Name,Deal Stage,Amount,Currency\nhs_eu_1,Berlin Rollout,Proposal,1.234,EUR',
        }),
      }),
      { params: Promise.resolve({ path: ['import', 'migrate'] }) },
    );
    assert.equal(euRes.status, 200);
    const euJson = await euRes.json();
    assert.equal(euJson.ok, true);
    assert.equal(euJson.previewMode, true);
    assert.equal(euJson.dry_run, true);
    assert.deepEqual(euJson.warnings, []);
    assert.equal(euJson.total_deal_amount_by_currency.EUR, 123_400);
    assert.deepEqual(euJson.would_create, { companies: 0, people: 0, deals: 1 });
    assert.deepEqual(euJson.would_update, { companies: 0, people: 0, deals: 0 });
    assert.deepEqual(euJson.conflicts, []);

    // (b) dry_run=true on an opted-out HubSpot contact + EUR deal parses cleanly through parseMigrationDryRunPlan
    const comboRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/import/migrate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          source: 'hubspot',
          dry_run: true,
          number_format: 'eu',
          people_csv:
            'Record ID,First Name,Last Name,Email,Opted out of email\nhs_opt_1,Lukas,Weber,lukas@berlin.test,TRUE',
          deals_csv:
            'Record ID,Deal Name,Deal Stage,Amount,Currency\nhs_eu_2,Munich Expansion,Proposal,€1.234,EUR',
        }),
      }),
      { params: Promise.resolve({ path: ['import', 'migrate'] }) },
    );
    assert.equal(comboRes.status, 200);
    const comboJson = await comboRes.json();
    assert.equal(comboJson.ok, true);
    assert.equal(comboJson.dry_run, true);
    assert.ok(comboJson.suppressed_contacts >= 1);
    assert.ok(comboJson.total_deal_amount_by_currency.EUR > 0);
    assert.equal(comboJson.total_deal_amount_by_currency.EUR, 123_400);
    assert.deepEqual(comboJson.would_create, { companies: 0, people: 1, deals: 1 });
    assert.deepEqual(comboJson.warnings, []);

    const parsedPlan = parseMigrationDryRunPlan(comboJson, 'hubspot');
    assert.ok(parsedPlan);
    assert.equal(parsedPlan.suppressedContacts, 1);
    assert.equal(parsedPlan.totalDealAmountByCurrency.EUR, 123_400);
    assert.deepEqual(parsedPlan.wouldCreate, { companies: 0, people: 1, deals: 1 });
    assert.deepEqual(parsedPlan.warnings, []);

    // Rejects invalid number_format cleanly
    const badFmtRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/import/migrate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          source: 'hubspot',
          dry_run: true,
          number_format: 'bogus',
          deals_csv: 'Deal Name,Amount\nTest,100',
        }),
      }),
      { params: Promise.resolve({ path: ['import', 'migrate'] }) },
    );
    assert.equal(badFmtRes.status, 400);
  });

  it('R3 P0-1: apps/app normalizer preserves lossless integer *_cents round-trips and rejects fractional values in *_cents columns', () => {
    assert.equal(normalizeCellValue('amount_cents', '1234567', 'amount_cents'), '1234567');
    assert.equal(normalizeCellValue('arr_cents', '1234567', 'arr_cents'), '1234567');
    assert.equal(normalizeCellValue('amount_cents', '12345.67', 'amount_cents'), '');
    assert.equal(normalizeCellValue('arr_cents', '100.00', 'arr_cents'), '');

    const badDeals = parsePreviewCsv('title,amount_cents\nCorrupt,12345.67\nGood,1234567');
    const badDealMap = autoMapCsvHeaders(badDeals.headers, 'deal');
    const badDealNorm = buildNormalizedCsv(badDeals, badDealMap, 'none');
    assert.equal(badDealNorm.validRowCount, 1);
    assert.equal(badDealNorm.invalidValueCount, 1);
    assert.equal(badDealNorm.previewRows[0]?.title, 'Good');
    assert.equal(badDealNorm.previewRows[0]?.amount_cents, '1234567');
    assert.ok(
      badDealNorm.warnings.some((w) => /Fractional value "12345\.67" is invalid for integer \*_cents column/.test(w)),
      JSON.stringify(badDealNorm.warnings),
    );

    // Canonical exported CSVs for company & deal round-trip losslessly through apps/app normalizer + contracts parser
    const exportedCo = parsePreviewCsv(
      'id,name,domain_norm,industry,arr_cents,currency,lifecycle_stage,owner_id\nco-1,Roundtrip Co,roundtrip.example,SaaS,1234567,USD,customer,alice',
    );
    const coNorm = buildNormalizedCsv(exportedCo, autoMapCsvHeaders(exportedCo.headers, 'company'), 'domain_norm');
    assert.equal(coNorm.warnings.length, 0, JSON.stringify(coNorm.warnings));
    assert.equal(coNorm.validRowCount, 1);
    assert.equal(coNorm.previewRows[0]?.arr_cents, '1234567');
    const coServer = parseCsvRecords(coNorm.csvText, 'company');
    assert.equal(coServer.rows[0]?.arr_cents, 1_234_567);

    const exportedDeal = parsePreviewCsv(
      'id,title,pipeline_slug,stage_slug,status,amount_cents,currency,close_date,owner_id\nd-1,Roundtrip Deal,sales,proposal,open,1234567,USD,2027-06-30,alice',
    );
    const dealNorm = buildNormalizedCsv(exportedDeal, autoMapCsvHeaders(exportedDeal.headers, 'deal'), 'none');
    assert.equal(dealNorm.warnings.length, 0, JSON.stringify(dealNorm.warnings));
    assert.equal(dealNorm.validRowCount, 1);
    assert.equal(dealNorm.previewRows[0]?.amount_cents, '1234567');
    const dealServer = parseCsvRecords(dealNorm.csvText, 'deal');
    assert.equal(dealServer.rows[0]?.amount_cents, 1_234_567);
  });

  it('R3 P0-2: apps/app normalizer keeps explicit opt-out withdrawn under header punctuation collisions in both column orders and emits collision warning', () => {
    const csvYesNo = [
      'Record ID,Email,Opted out of email: News US,Opted out of email: News-US,Email Opt In',
      '1,p@co.example,Yes,No,Yes',
    ].join('\n');
    const csvNoYes = [
      'Record ID,Email,Opted out of email: News US,Opted out of email: News-US,Email Opt In',
      '1,p@co.example,No,Yes,Yes',
    ].join('\n');

    for (const csv of [csvYesNo, csvNoYes]) {
      const parsed = parsePreviewCsv(csv);
      const mapping = autoMapCsvHeaders(parsed.headers, 'person');
      const norm = buildNormalizedCsv(parsed, mapping, 'primary_email_norm');
      assert.equal(norm.validRowCount, 1);
      assert.equal(norm.suppressedCount, 1);
      assert.equal(norm.previewRows[0]?.consent_state, 'withdrawn');
      assert.ok(
        norm.warnings.some((w) =>
          w.includes('Normalized header collision: "Opted out of email: News US" and "Opted out of email: News-US"'),
        ),
        JSON.stringify(norm.warnings),
      );
    }
  });

  it('R4 P0-2: extractGtmRouterRows preserves opt-outs across single-row, repeated-email rows (either order), and unmapped consent columns', async (t) => {
    // 1. Astra Case 1: single-row Unsubscribed=Yes
    const singleParsed = parsePreviewCsv('Email,Unsubscribed\nwithdrawn@example.org,Yes');
    const singleMap = autoMapCsvHeaders(singleParsed.headers, 'person');
    const singleBatch = extractGtmRouterRows(singleParsed, singleMap, 'linkedin_post_engager');
    assert.equal(singleBatch.rows.length, 1);
    assert.equal(singleBatch.rows[0]?.person.email, 'withdrawn@example.org');
    assert.equal(singleBatch.rows[0]?.person.consent_state, 'withdrawn');
    assert.equal(singleBatch.rows[0]?.auto_enrich, false);
    assert.equal(singleBatch.suppressedContacts, 1);

    // 2. Astra Case 2: repeated email where row 2 withdraws (No -> Yes) AND reverse order (Yes -> No) AND Granted -> Yes
    for (const csv of [
      'Email,Unsubscribed\ndup@example.org,No\ndup@example.org,Yes',
      'Email,Unsubscribed\ndup@example.org,Yes\ndup@example.org,No',
      'Email,Consent State,Unsubscribed\ndup@example.org,granted,No\ndup@example.org,granted,Yes',
    ]) {
      const parsed = parsePreviewCsv(csv);
      const mapping = autoMapCsvHeaders(parsed.headers, 'person');
      const batch = extractGtmRouterRows(parsed, mapping, 'linkedin_post_engager');
      assert.equal(batch.rows.length, 1);
      assert.equal(batch.duplicateEmails, 1);
      assert.equal(batch.suppressedContacts, 1);
      assert.equal(batch.rows[0]?.person.email, 'dup@example.org');
      assert.equal(batch.rows[0]?.person.consent_state, 'withdrawn');
    }

    // 3. Even if caller passes a minimal mapping omitting consent columns, fail-closed detection still protects opt-outs & hard bounces
    const minimalParsed = parsePreviewCsv(
      'Email,Unsubscribed,Email hard bounce reason\nbounce@example.org,No,UNKNOWN_USER\nactive@example.org,No,none',
    );
    const minimalBatch = extractGtmRouterRows(minimalParsed, { Email: 'primary_email_norm' }, 'website_form');
    assert.equal(minimalBatch.rows.length, 2);
    assert.equal(minimalBatch.suppressedContacts, 1);
    assert.equal(minimalBatch.rows[0]?.person.consent_state, 'withdrawn');
    assert.equal(minimalBatch.rows[1]?.person.consent_state, undefined);

    // 4. parsePreviewCsv rejects unterminated quotes & quarantines inconsistent row widths
    const malformed = parsePreviewCsv('Email,Name,Unsubscribed\na@example.org,"Hello,Yes\nb@example.org,B,Yes');
    assert.equal(malformed.rows.length, 0);
    assert.match(malformed.parseError ?? '', /unterminated quoted field starting on line 2/i);

    const uneven = parsePreviewCsv('Email,Name,Unsubscribed\na@example.org,Short\nb@example.org,Good,Yes');
    assert.equal(uneven.rows.length, 1);
    assert.equal(uneven.rowWidthErrors?.length, 1);
    assert.match(uneven.rowWidthErrors?.[0] ?? '', /Malformed CSV row 2: expected 3 columns, found 2/);

    // 5. Preview-mode /api/crm/gtm/capture & /api/crm/import/migrate honor consent_state & MALFORMED_CSV
    const prevApiUrl = process.env.CRM_API_URL;
    const prevPreview = process.env.ARCHWAY_PREVIEW_MODE;
    t.after(() => {
      if (prevApiUrl === undefined) delete process.env.CRM_API_URL;
      else process.env.CRM_API_URL = prevApiUrl;
      if (prevPreview === undefined) delete process.env.ARCHWAY_PREVIEW_MODE;
      else process.env.ARCHWAY_PREVIEW_MODE = prevPreview;
    });
    delete process.env.CRM_API_URL;
    process.env.ARCHWAY_PREVIEW_MODE = '1';

    const gtmPreviewRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/gtm/capture', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(singleBatch.rows[0]),
      }),
      { params: Promise.resolve({ path: ['gtm', 'capture'] }) },
    );
    assert.equal(gtmPreviewRes.status, 201);
    const gtmPreviewJson = await gtmPreviewRes.json();
    assert.equal(gtmPreviewJson.consent_state, 'withdrawn');
    assert.equal(gtmPreviewJson.suppressed_contacts, 1);
    assert.equal(gtmPreviewJson.proposal_queued, false);

    const badMigRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/import/migrate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          source: 'hubspot',
          dry_run: true,
          people_csv: 'Email,Name,Unsubscribed\na@example.org,"Hello,Yes\nb@example.org,B,Yes',
        }),
      }),
      { params: Promise.resolve({ path: ['import', 'migrate'] }) },
    );
    assert.equal(badMigRes.status, 422);
    const badMigJson = await badMigRes.json();
    assert.equal(badMigJson.error.code, 'MALFORMED_CSV');
    assert.match(badMigJson.error.message, /line 2/i);

    // 6. Preview-mode /api/crm/bulk/csv and /api/crm/bulk/csv/chunked fail closed on unterminated quotes & report inconsistent row widths
    const brokenQuoteCsv = 'Email,Name,Unsubscribed\na@example.org,"Hello,Yes\nb@example.org,B,Yes';
    for (const pathParts of [
      ['bulk', 'csv'],
      ['bulk', 'csv', 'chunked'],
    ]) {
      const res = await crmProxy.POST(
        new NextRequest(`http://127.0.0.1:3020/api/crm/${pathParts.join('/')}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            object_slug: 'person',
            unique_field: 'primary_email_norm',
            csv_text: brokenQuoteCsv,
          }),
        }),
        { params: Promise.resolve({ path: pathParts }) },
      );
      assert.equal(res.status, 422, `Expected 422 on /api/crm/${pathParts.join('/')}`);
      const json = await res.json();
      assert.equal(json.ok, false);
      assert.equal(json.error.code, 'MALFORMED_CSV');
      assert.match(json.error.message, /unterminated quoted field starting on line 2/i);
    }

    const unevenCsv = 'Email,Name,Unsubscribed\na@example.org,Short\nb@example.org,Good,Yes';
    const unevenChunkedRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/bulk/csv/chunked', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          object_slug: 'person',
          unique_field: 'primary_email_norm',
          csv_text: unevenCsv,
        }),
      }),
      { params: Promise.resolve({ path: ['bulk', 'csv', 'chunked'] }) },
    );
    assert.equal(unevenChunkedRes.status, 200);
    const unevenChunkedJson = await unevenChunkedRes.json();
    assert.equal(unevenChunkedJson.ok, true);
    assert.equal(unevenChunkedJson.totalRows, 2);
    assert.equal(unevenChunkedJson.processedRows, 1);
    assert.equal(unevenChunkedJson.failedRows, 1);
    assert.match(unevenChunkedJson.errorCsv, /Malformed CSV row 2: expected 3 columns, found 2/);

    const unevenDryRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/bulk/csv', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          object_slug: 'person',
          unique_field: 'primary_email_norm',
          dry_run: true,
          csv_text: unevenCsv,
        }),
      }),
      { params: Promise.resolve({ path: ['bulk', 'csv'] }) },
    );
    assert.equal(unevenDryRes.status, 200);
    const unevenDryJson = await unevenDryRes.json();
    assert.equal(unevenDryJson.ok, true);
    assert.equal(unevenDryJson.totalRows, 2);
    assert.equal(unevenDryJson.creates, 1);
    assert.equal(unevenDryJson.invalid, 1);
    assert.equal(unevenDryJson.errors.length, 1);
    assert.equal(unevenDryJson.errors[0].code, 'INCONSISTENT_ROW_WIDTH');
    assert.equal(unevenDryJson.errors[0].line, 2);
    assert.match(unevenDryJson.errors[0].message, /Malformed CSV row 2: expected 3 columns, found 2/);
    assert.ok(
      unevenDryJson.preview.some(
        (p) => p.disposition === 'invalid' && /Malformed CSV row 2: expected 3 columns, found 2/.test(p.reason ?? ''),
      ),
    );

    const unevenApplyRes = await crmProxy.POST(
      new NextRequest('http://127.0.0.1:3020/api/crm/bulk/csv', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          object_slug: 'person',
          unique_field: 'primary_email_norm',
          dry_run: false,
          csv_text: unevenCsv,
        }),
      }),
      { params: Promise.resolve({ path: ['bulk', 'csv'] }) },
    );
    assert.equal(unevenApplyRes.status, 422);
    const unevenApplyJson = await unevenApplyRes.json();
    assert.equal(unevenApplyJson.ok, false);
    assert.equal(unevenApplyJson.error.code, 'INVALID_CSV_VALUE');
    assert.match(unevenApplyJson.error.message, /Malformed CSV row 2: expected 3 columns, found 2/);

    // 7. CsvImportWizardDialog visibly surfaces rowWidthErrors and parseError in role="alert" banners
    const unevenDialogHtml = renderToStaticMarkup(
      createElement(CsvImportWizardDialog, {
        open: true,
        objectSlug: 'person',
        initialCsvRaw: unevenCsv,
        onClose: () => {},
        onImported: () => {},
      }),
    );
    assert.match(unevenDialogHtml, /role="alert"/);
    assert.match(unevenDialogHtml, /Malformed CSV row 2: expected 3 columns, found 2/);
    assert.match(unevenDialogHtml, /inconsistent column count/i);

    const brokenDialogHtml = renderToStaticMarkup(
      createElement(CsvImportWizardDialog, {
        open: true,
        objectSlug: 'person',
        initialCsvRaw: brokenQuoteCsv,
        onClose: () => {},
        onImported: () => {},
      }),
    );
    assert.match(brokenDialogHtml, /role="alert"/);
    assert.match(brokenDialogHtml, /unterminated quoted field starting on line 2/i);
  });

  it('R5 P0-3 & P0-4: unifies UI CSV row rejection, preserves physical row numbers and inferred currency, rejects "Quoted"junk, and formats ISO-4217 minor units', () => {
    // 1. Strict RFC-4180 rejects trailing characters after closing quote
    const trailingJunk = parsePreviewCsv('Deal Name,Amount\n"Quoted"junk,500');
    assert.equal(trailingJunk.rows.length, 0);
    assert.match(trailingJunk.parseError ?? '', /unexpected character "j" after closing quote/i);

    // 2. Unified pre-flight validation marks invalid amounts, invalid currencies, currency conflicts,
    //    and width errors as Rejected (never Ready), preserves exact physical row numbers, and
    //    preserves inferred currency (€500 -> EUR) in outgoing CSV!
    const mixedCsv = [
      'Deal Name,Amount,Currency,Deal Stage',
      'Width Error Row,100',
      'Bad Amount Row,abc,USD,proposal',
      'Bad Currency Row,500,ZZZ,proposal',
      'Conflict Row,EUR 500,USD,proposal',
      'Good Euro Row,€500,,proposal',
      'Good Yen Row,JPY 500,,proposal',
      'Good Dinar Row,KWD 1.250,,proposal',
    ].join('\n');
    const parsed = parsePreviewCsv(mixedCsv);
    assert.equal(parsed.totalSourceRows, 7);
    assert.deepEqual(parsed.rowSourceNumbers, [2, 3, 4, 5, 6, 7]);
    assert.equal(parsed.widthErrorEntries?.length, 1);
    assert.equal(parsed.widthErrorEntries?.[0]?.row, 1);

    const mapping = autoMapCsvHeaders(parsed.headers, 'deal');
    const norm = buildNormalizedCsv(parsed, mapping, 'none');
    assert.equal(norm.totalSourceRows, 7);
    assert.equal(norm.validRowCount, 3);
    assert.deepEqual(norm.submittedSourceRows, [5, 6, 7]);
    assert.equal(norm.rejectedRows.length, 4);
    assert.deepEqual(
      norm.rejectedRows.map((r) => r.row),
      [1, 2, 3, 4],
    );
    assert.equal(norm.rowStatusBySourceRow[1]?.status, 'rejected');
    assert.equal(norm.rowStatusBySourceRow[2]?.status, 'rejected');
    assert.equal(norm.rowStatusBySourceRow[3]?.status, 'rejected');
    assert.equal(norm.rowStatusBySourceRow[4]?.status, 'rejected');
    assert.equal(norm.rowStatusBySourceRow[5]?.status, 'ready');
    assert.equal(norm.previewRows[0]?.amount, '500.00');
    assert.equal(norm.previewRows[0]?.currency, 'EUR');
    assert.equal(norm.previewRows[1]?.amount, '500');
    assert.equal(norm.previewRows[1]?.currency, 'JPY');
    assert.equal(norm.previewRows[2]?.amount, '1.250');
    assert.equal(norm.previewRows[2]?.currency, 'KWD');

    // Without an explicit Currency column, €500 still auto-adds `currency` column with `EUR`!
    const euroNoCcyCol = parsePreviewCsv('Deal Name,Amount\nEuro Deal,€500');
    const euroNorm = buildNormalizedCsv(euroNoCcyCol, autoMapCsvHeaders(euroNoCcyCol.headers, 'deal'), 'none');
    assert.ok(euroNorm.mappedColumns.includes('currency'));
    assert.equal(euroNorm.previewRows[0]?.amount, '500.00');
    assert.equal(euroNorm.previewRows[0]?.currency, 'EUR');

    // failureFile includes ALL rejected rows with exact physical row numbers and original cells
    const failedCsv = failureFile(parsed, norm.rejectedRows);
    const failedParsed = parsePreviewCsv(failedCsv);
    assert.equal(failedParsed.rows.length, 4);
    assert.deepEqual(
      failedParsed.rows.map((r) => [r[0], r[2]]),
      [
        ['1', 'Width Error Row'],
        ['2', 'Bad Amount Row'],
        ['3', 'Bad Currency Row'],
        ['4', 'Conflict Row'],
      ],
    );

    // formatCurrencyTotals honors ISO-4217 minor-unit exponents (0 for JPY, 3 for KWD, 2 for USD)
    assert.deepEqual(formatCurrencyTotals({ JPY: 500, KWD: 1250, USD: 500_000 }), [
      'JPY 500',
      'KWD 1.250',
      'USD 5,000.00',
    ]);
  });
});
