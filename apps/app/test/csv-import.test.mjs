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
const { CsvImportWizardDialog } = require('../src/components/CsvImportWizardDialog.tsx');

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
    assert.equal(norm.previewRows[0]?.annual_revenue_cents, '12000000');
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

  it('R2 P0-3: uses column-name units without trailing-digit guessing and separates Annual Revenue from Customer ARR', () => {
    assert.equal(normalizeCellValue('amount_cents', '5000', 'Amount'), '500000');
    assert.equal(normalizeCellValue('amount_cents', '5001', 'Amount'), '500100');
    assert.equal(normalizeCellValue('amount_cents', '12345', 'amount_cents'), '12345');
    assert.equal(normalizeCellValue('amount_cents', '€1.234,56', 'Amount'), '123456');

    const dealParsed = parsePreviewCsv('Deal Name,Amount\nFive Thousand,5000\nFive Thousand One,5001');
    const dealMap = autoMapCsvHeaders(dealParsed.headers, 'deal');
    const dealNorm = buildNormalizedCsv(dealParsed, dealMap, 'none');
    assert.equal(dealNorm.previewRows[0]?.amount_cents, '500000');
    assert.equal(dealNorm.previewRows[1]?.amount_cents, '500100');

    const centsDealParsed = parsePreviewCsv('Deal Name,amount_cents\nExact Cents,12345');
    const centsDealMap = autoMapCsvHeaders(centsDealParsed.headers, 'deal');
    const centsDealNorm = buildNormalizedCsv(centsDealParsed, centsDealMap, 'none');
    assert.equal(centsDealNorm.previewRows[0]?.amount_cents, '12345');

    const prospectParsed = parsePreviewCsv('Company Name,Website,Annual Revenue\nAcme,acme.test,$5000000');
    const prospectMap = autoMapCsvHeaders(prospectParsed.headers, 'company');
    assert.equal(prospectMap['Annual Revenue'], 'annual_revenue_cents');
    const prospectNorm = buildNormalizedCsv(prospectParsed, prospectMap, 'domain_norm');
    assert.equal(prospectNorm.previewRows[0]?.annual_revenue_cents, '500000000');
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
    assert.equal(dupNorm.previewRows[0]?.amount_cents, '500000');
    assert.equal(dupNorm.previewRows[1]?.amount_cents, '750000');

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
});
