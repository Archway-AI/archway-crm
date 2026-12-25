import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  autoMapCsvHeaders,
  buildNormalizedCsv,
  parsePreviewCsv,
  SAMPLE_CSV_BY_OBJECT,
} from '../src/lib/csv-import.ts';

describe('Wave L CSV quick-import parser and auto-mapper', () => {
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
});
