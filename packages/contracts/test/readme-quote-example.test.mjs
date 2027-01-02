import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { calculateQuotePricing, createQuoteRequestSchema, parseCsvRecords } from '../dist/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('README.md Annual Platform $68,000 quickstart quote example', () => {
  it('parses as a recurring annual quote ($68,000 ARR, $0 one-time) and links company_id on the imported deal', () => {
    const readme = readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');

    // 1. Verify the quickstart creates Velocity Cloud and links company_id in the deal CSV
    assert.match(readme, /COMPANY_ID=.*\/v1\/objects\/company\/records/, 'README quickstart must create the company first');
    assert.match(
      readme,
      /'Record ID,Deal Name,Amount,Deal Stage,Close Date,Owner,company_id'/,
      'README deal CSV header must include company_id so quote acceptance materializes a canonical subscription',
    );
    const sampleCompanyId = '00000000-0000-4000-8000-000000000068';
    const csvSample = [
      'Record ID,Deal Name,Amount,Deal Stage,Close Date,Owner,company_id',
      `deal_velocity_1,Velocity Cloud Annual Platform,$68000,proposal,2027-02-15,alice,${sampleCompanyId}`,
    ].join('\n');
    const parsedCsv = parseCsvRecords(csvSample, 'deal');
    assert.equal(parsedCsv.errors.length, 0, `Unexpected CSV parse errors: ${JSON.stringify(parsedCsv.errors)}`);
    assert.equal(parsedCsv.rows[0]?.company_id, sampleCompanyId);
    assert.equal(parsedCsv.rows[0]?.amount_cents, 6800000);

    // 2. Extract the exact crm_create_quote JSON payload from README.md and validate via createQuoteRequestSchema + calculateQuotePricing
    const quoteCmdMatch = readme.match(/\\"name\\":\\"crm_create_quote\\",\\"arguments\\":(\{[^\n]+?\})\}\}"/);
    assert.ok(quoteCmdMatch, 'Could not locate crm_create_quote arguments JSON inside README.md');
    const rawArgsJson = quoteCmdMatch[1]
      .replace(/\\"/g, '"')
      .replace(/\$DEAL_ID/g, '00000000-0000-4000-8000-000000000001');
    const mcpArgs = JSON.parse(rawArgsJson);

    const { deal_id: _dealId, ...createQuoteInput } = mcpArgs;
    const validated = createQuoteRequestSchema.parse(createQuoteInput);
    assert.equal(validated.line_items.length, 1);
    assert.equal(validated.line_items[0].billing_interval, 'annual');

    const priced = calculateQuotePricing({
      targetCurrency: validated.currency,
      items: validated.line_items,
    });
    assert.equal(priced.total_cents, 6800000);
    assert.equal(priced.annual_recurring_cents, 6800000);
    assert.equal(priced.one_time_total_cents, 0);
    assert.equal(priced.monthly_recurring_cents, 0);
    assert.equal(priced.contract_term_months, 12);
    assert.equal(priced.line_items[0].billing_interval, 'annual');
    assert.equal(priced.line_items[0].billing_frequency, 'annual');
  });
});
