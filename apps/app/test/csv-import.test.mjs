import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  autoMapCsvHeaders,
  buildNormalizedCsv,
  CSV_IMPORT_SOURCES,
  extractGtmRouterRows,
  getCsvImportSource,
  getSampleCsvForImport,
  normalizeCellValue,
  parsePreviewCsv,
  SAMPLE_CSV_BY_OBJECT,
  SAMPLE_LINKEDIN_AUDIENCE_CSV,
} from '../src/lib/csv-import.ts';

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

  it('auto-maps HubSpot/Salesforce company, person, and deal columns and normalizes values', () => {
    const parsed = parsePreviewCsv(SAMPLE_CSV_BY_OBJECT.company);
    const mapping = autoMapCsvHeaders(parsed.headers, 'company');
    assert.equal(mapping['Company Name'], 'name');
    assert.equal(mapping['Website URL'], 'domain_norm');
    assert.equal(mapping['Annual Revenue'], 'arr_cents');

    const norm = buildNormalizedCsv(parsed, mapping, 'domain_norm');
    assert.equal(norm.validRowCount, 3);
    assert.equal(norm.duplicateKeyCount, 0);
    assert.equal(norm.missingDedupCount, 0);
    assert.equal(norm.previewRows[0]?.domain_norm, 'velocitycloud.io');
    assert.equal(norm.previewRows[0]?.arr_cents, '12000000');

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
    assert.equal(companyMap['Estimated ARR'], 'arr_cents');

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
    assert.equal(companyMap['Annual Revenue'], 'arr_cents');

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
});
