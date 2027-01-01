import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  migrationImportRequestSchema,
  parseCsvRecords,
  parseImportDate,
  parseIncumbentCrmExport,
} from '../dist/index.js';

describe('Round 8 P1-1: Historical won deal date parsing and quarter reconciliation', () => {
  it('parses unambiguous US and EU dates in auto mode and rejects ambiguous dates until dateFormat is chosen', () => {
    assert.deepEqual(parseImportDate('2024-12-31', 'auto'), { ok: true, date: '2024-12-31' });
    assert.deepEqual(parseImportDate('2024-12-31T18:45:00.000Z', 'auto'), { ok: true, date: '2024-12-31' });
    assert.deepEqual(parseImportDate('12/31/2024', 'auto'), { ok: true, date: '2024-12-31' });
    assert.deepEqual(parseImportDate('31/12/2024', 'auto'), { ok: true, date: '2024-12-31' });
    assert.deepEqual(parseImportDate('12-31-2024', 'auto'), { ok: true, date: '2024-12-31' });
    assert.deepEqual(parseImportDate('31-12-2024', 'auto'), { ok: true, date: '2024-12-31' });
    assert.deepEqual(parseImportDate('04/04/2024', 'auto'), { ok: true, date: '2024-04-04' });

    const ambiguous = parseImportDate('04/05/2024', 'auto');
    assert.equal(ambiguous.ok, false);
    assert.equal(ambiguous.code, 'AMBIGUOUS_DATE_FORMAT');
    assert.match(ambiguous.message ?? '', /mdy.*dmy/i);

    assert.deepEqual(parseImportDate('04/05/2024', 'mdy'), { ok: true, date: '2024-04-05' });
    assert.deepEqual(parseImportDate('04/05/2024', 'dmy'), { ok: true, date: '2024-05-04' });

    const nonIsoStrict = parseImportDate('12/31/2024', 'iso');
    assert.equal(nonIsoStrict.ok, false);
    assert.equal(nonIsoStrict.code, 'INVALID_DATE');
  });

  it('parses HubSpot 12/31/2024 won deal into 2024-Q4 and routes blank close date to unattributed_won_cents', () => {
    const datedCsv = [
      'Record ID,Deal Name,Amount,Deal Stage,Close Date',
      '8,Annual,50000,Closed Won,12/31/2024',
    ].join('\n');
    const dated = parseIncumbentCrmExport('hubspot', { dealsCsv: datedCsv });
    assert.equal(dated.conflicts.length, 0);
    assert.equal(dated.deals.length, 1);
    assert.equal(dated.deals[0]?.status, 'won');
    assert.equal(dated.deals[0]?.close_date, '2024-12-31');
    assert.equal(dated.deals[0]?.amount_cents, 5_000_000);
    assert.deepEqual(dated.won_revenue_by_quarter, { '2024-Q4': { USD: 5_000_000 } });
    assert.equal(dated.unattributed_won_cents, 0);

    const blankDateCsv = [
      'Record ID,Deal Name,Amount,Deal Stage,Close Date',
      '8,Annual,50000,Closed Won,',
    ].join('\n');
    const undated = parseIncumbentCrmExport('hubspot', { dealsCsv: blankDateCsv });
    assert.equal(undated.conflicts.length, 0);
    assert.equal(undated.deals.length, 1);
    assert.equal(undated.deals[0]?.status, 'won');
    assert.equal(undated.deals[0]?.close_date, undefined);
    assert.deepEqual(undated.won_revenue_by_quarter, { unattributed: { USD: 5_000_000 } });
    assert.equal(undated.unattributed_won_cents, 5_000_000);
  });

  it('quarantines ambiguous 04/05/2024 in auto mode with AMBIGUOUS_DATE_FORMAT and parses cleanly under mdy/dmy', () => {
    const csv = [
      'Record ID,Deal Name,Amount,Deal Stage,Close Date',
      '10,Spring Renewal,25000,Closed Won,04/05/2024',
    ].join('\n');

    const autoRes = parseIncumbentCrmExport('hubspot', { dealsCsv: csv });
    assert.equal(autoRes.deals.length, 0);
    assert.equal(autoRes.conflicts.length, 1);
    assert.equal(autoRes.conflicts[0]?.reason, 'ambiguous_date');
    assert.equal(autoRes.conflicts[0]?.code, 'AMBIGUOUS_DATE_FORMAT');
    assert.equal(autoRes.conflicts[0]?.incoming_close_date, '04/05/2024');
    assert.equal(autoRes.conflicts[0]?.action, 'skipped');
    assert.ok(autoRes.warnings.some((w) => w.includes('AMBIGUOUS_DATE_FORMAT')));

    const mdyRes = parseIncumbentCrmExport('hubspot', { dealsCsv: csv }, { dateFormat: 'mdy' });
    assert.equal(mdyRes.conflicts.length, 0);
    assert.equal(mdyRes.deals.length, 1);
    assert.equal(mdyRes.deals[0]?.close_date, '2024-04-05');
    assert.deepEqual(mdyRes.won_revenue_by_quarter, { '2024-Q2': { USD: 2_500_000 } });

    const dmyRes = parseIncumbentCrmExport('hubspot', { dealsCsv: csv }, { dateFormat: 'dmy' });
    assert.equal(dmyRes.conflicts.length, 0);
    assert.equal(dmyRes.deals.length, 1);
    assert.equal(dmyRes.deals[0]?.close_date, '2024-05-04');
    assert.deepEqual(dmyRes.won_revenue_by_quarter, { '2024-Q2': { USD: 2_500_000 } });
  });

  it('applies canonical date parsing in generic parseCsvRecords for deals and accepts date_format in migrationImportRequestSchema', () => {
    const okCsv = 'title,stage_slug,amount,close_date\nAnnual,closed_won,50000,12/31/2024';
    const parsedOk = parseCsvRecords(okCsv, 'deal');
    assert.equal(parsedOk.errors.length, 0);
    assert.equal(parsedOk.rows[0]?.close_date, '2024-12-31');

    const ambigCsv = 'title,stage_slug,amount,close_date\nSpring,closed_won,10000,04/05/2024';
    const parsedAmbig = parseCsvRecords(ambigCsv, 'deal');
    assert.equal(parsedAmbig.errors.length, 1);
    assert.equal(parsedAmbig.errors[0]?.code, 'AMBIGUOUS_DATE_FORMAT');

    const parsedDmy = parseCsvRecords(ambigCsv, 'deal', undefined, { dateFormat: 'dmy' });
    assert.equal(parsedDmy.errors.length, 0);
    assert.equal(parsedDmy.rows[0]?.close_date, '2024-05-04');

    const req = migrationImportRequestSchema.parse({
      source: 'hubspot',
      deals_csv: okCsv,
      dry_run: true,
      date_format: 'mdy',
    });
    assert.equal(req.date_format, 'mdy');
    assert.throws(() =>
      migrationImportRequestSchema.parse({ source: 'hubspot', date_format: 'ymd_invalid' }),
    );
  });
});

describe('Round 8 P1-2: HubSpot internal API property headers across deals, contacts, and companies', () => {
  it('parses HubSpot internal API deal CSV without dropping records or leaking stage/id into custom_fields', () => {
    const csv = [
      'hs_object_id,dealname,dealstage,amount,deal_currency_code,closedate',
      '9001,Enterprise Renewal,closedwon,25000,JPY,2024-12-31',
    ].join('\n');

    const out = parseIncumbentCrmExport('hubspot', { dealsCsv: csv });
    assert.equal(out.conflicts.length, 0);
    assert.equal(out.warnings.length, 0);
    assert.equal(out.deals.length, 1);

    const deal = out.deals[0];
    assert.equal(deal.external_id, '9001');
    assert.deepEqual(deal.external_refs, { hubspot_id: '9001' });
    assert.equal(deal.title, 'Enterprise Renewal');
    assert.equal(deal.stage_slug, 'closed_won');
    assert.equal(deal.status, 'won');
    assert.equal(deal.currency, 'JPY');
    assert.equal(deal.amount_cents, 25_000);
    assert.equal(deal.close_date, '2024-12-31');
    assert.deepEqual(deal.custom_fields, {});
    assert.deepEqual(out.won_revenue_by_quarter, { '2024-Q4': { JPY: 25_000 } });
  });

  it('recognizes extended HubSpot internal API deal headers (hs_deal_currency_code, pipeline, hubspot_owner_id, hs_deal_stage_probability, dealtype, description)', () => {
    const csv = [
      'hs_object_id,dealname,dealstage,amount,hs_deal_currency_code,closedate,pipeline,hubspot_owner_id,hs_deal_stage_probability,dealtype,description',
      '9002,Expansion FY25,proposal,12000,EUR,2025-03-15,sales,42001,0.6,existingbusiness,Multi-year seat expansion',
    ].join('\n');

    const out = parseIncumbentCrmExport('hubspot', { dealsCsv: csv });
    assert.equal(out.conflicts.length, 0);
    assert.equal(out.deals.length, 1);

    const deal = out.deals[0];
    assert.equal(deal.external_id, '9002');
    assert.equal(deal.title, 'Expansion FY25');
    assert.equal(deal.stage_slug, 'proposal');
    assert.equal(deal.status, 'open');
    assert.equal(deal.currency, 'EUR');
    assert.equal(deal.amount_cents, 1_200_000);
    assert.equal(deal.pipeline_slug, 'sales');
    assert.equal(deal.probability_bps, 6000);
    assert.equal(deal.source_owner_id, '42001');
    assert.equal(deal.deal_type, 'existingbusiness');
    assert.equal(deal.description, 'Multi-year seat expansion');
    assert.deepEqual(deal.custom_fields, {});
  });

  it('recognizes HubSpot internal API contact CSV headers including hs_additional_emails, hs_email_optout, jobtitle, phone, mobilephone, associatedcompanyid', () => {
    const csv = [
      'hs_object_id,firstname,lastname,email,hs_additional_emails,hs_email_optout,jobtitle,phone,mobilephone,company,associatedcompanyid,lifecyclestage,hs_lead_status,hubspot_owner_id',
      '3001,Mina,Sato,mina@acme.jp,"mina.alt@acme.jp;billing@acme.jp",true,VP Engineering,+81-3-5555-0100,+81-90-5555-0101,Acme Japan,5001,customer,CONNECTED,42001',
    ].join('\n');

    const out = parseIncumbentCrmExport('hubspot', { peopleCsv: csv });
    assert.equal(out.conflicts.length, 0);
    assert.equal(out.people.length, 1);

    const person = out.people[0];
    assert.equal(person.external_id, '3001');
    assert.deepEqual(person.external_refs, { hubspot_id: '3001' });
    assert.equal(person.first_name, 'Mina');
    assert.equal(person.last_name, 'Sato');
    assert.equal(person.primary_email_norm, 'mina@acme.jp');
    assert.deepEqual(person.emails_json, ['mina@acme.jp', 'mina.alt@acme.jp', 'billing@acme.jp']);
    assert.equal(person.consent_state, 'withdrawn');
    assert.equal(person.title, 'VP Engineering');
    assert.deepEqual(person.phones_json, ['+81-3-5555-0100', '+81-90-5555-0101']);
    assert.equal(person.company_name, 'Acme Japan');
    assert.deepEqual(person.associated_company_ids, ['5001']);
    assert.equal(person.lifecycle_stage, 'customer');
    assert.equal(person.lead_status, 'CONNECTED');
    assert.equal(person.source_owner_id, '42001');
    assert.deepEqual(person.custom_fields, { secondary_emails: ['mina.alt@acme.jp', 'billing@acme.jp'] });
  });

  it('recognizes HubSpot internal API company CSV headers without leaking them into custom_fields', () => {
    const csv = [
      'hs_object_id,name,domain,website,industry,numberofemployees,annualrevenue,city,state,country,hubspot_owner_id',
      '5001,Acme Japan,acme.jp,https://acme.jp,SaaS,240,8500000,Tokyo,Tokyo,JP,42001',
    ].join('\n');

    const out = parseIncumbentCrmExport('hubspot', { companiesCsv: csv });
    assert.equal(out.conflicts.length, 0);
    assert.equal(out.companies.length, 1);

    const company = out.companies[0];
    assert.equal(company.external_id, '5001');
    assert.deepEqual(company.external_refs, { hubspot_id: '5001' });
    assert.equal(company.name, 'Acme Japan');
    assert.equal(company.domain_norm, 'acme.jp');
    assert.equal(company.industry, 'SaaS');
    assert.equal(company.employee_count, 240);
    assert.equal(company.city, 'Tokyo');
    assert.equal(company.state, 'Tokyo');
    assert.equal(company.country, 'JP');
    assert.equal(company.source_owner_id, '42001');
    assert.deepEqual(company.custom_fields, { annual_revenue_cents: 850_000_000 });
  });
});
