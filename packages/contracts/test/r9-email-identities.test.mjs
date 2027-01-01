import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  extractContactEmailIdentitiesFromRow,
  isAdditionalEmailIdentityColumn,
  isRecognizedEmailColumn,
  parseCsvRecords,
  parseIncumbentCrmExport,
} from '../dist/index.js';

describe('Round 9 P0-1 Part A: Canonical email-identity column discovery across vendor and generic importers', () => {
  it('recognizes additional email identity columns while rejecting consent and metadata headers', () => {
    const positiveHeaders = [
      'Email',
      'Work Email',
      'Personal Email',
      'Billing Email',
      'Backup Email',
      'Recovery Email',
      'Email (Personal)',
      'Alt Email',
      'E-mail 2',
      'Additional email addresses',
      'Secondary Email',
      'Finance Email',
      'hs_additional_emails',
    ];
    for (const h of positiveHeaders) {
      assert.equal(isRecognizedEmailColumn(h), true, `expected recognized email column: ${h}`);
    }

    const additionalHeaders = [
      'Billing Email',
      'Backup Email',
      'Recovery Email',
      'Email (Personal)',
      'Alt Email',
      'E-mail 2',
      'Work Email',
      'Personal Email',
      'Additional email addresses',
    ];
    for (const h of additionalHeaders) {
      assert.equal(isAdditionalEmailIdentityColumn(h), true, `expected additional email column: ${h}`);
    }

    const negativeHeaders = [
      'Email Status',
      'Email Count',
      'Email Verified',
      'Email Domain',
      'Last Email Opened',
      'Company Name for Emails',
      'Unsubscribed',
      'Opted out of email',
      'hs_email_optout',
      'hs_email_bounce',
      'Email Hard Bounce Reason',
      'Email Opt In',
      'Marketing Emails Sent',
      'Email Engagement Score',
    ];
    for (const h of negativeHeaders) {
      assert.equal(isAdditionalEmailIdentityColumn(h), false, `must NOT treat metadata/consent header as email identity: ${h}`);
      assert.equal(isRecognizedEmailColumn(h), false, `must NOT recognize metadata/consent header as email identity: ${h}`);
    }
  });

  it('Astra R9 P0-1 counterexample: HubSpot Email,Billing Email,Backup Email,Unsubscribed collects ALL 3 into emails_json and never strands them in custom_fields', () => {
    const csv = [
      'Email,Billing Email,Backup Email,Unsubscribed',
      'a@example.com,b@example.com,c@example.com,true',
    ].join('\n');

    const bundle = parseIncumbentCrmExport('hubspot', { peopleCsv: csv });
    assert.equal(bundle.conflicts.length, 0);
    assert.equal(bundle.people.length, 1);

    const person = bundle.people[0];
    assert.equal(person.primary_email_norm, 'a@example.com');
    assert.deepEqual(person.emails_json, ['a@example.com', 'b@example.com', 'c@example.com']);
    assert.equal(person.consent_state, 'withdrawn');
    assert.deepEqual(person.custom_fields?.secondary_emails, ['b@example.com', 'c@example.com']);
    assert.equal(person.custom_fields?.billing_email, undefined, 'Billing Email must not be stranded in custom_fields');
    assert.equal(person.custom_fields?.backup_email, undefined, 'Backup Email must not be stranded in custom_fields');
  });

  it('discovers Recovery Email, Email (Personal), Alt Email, E-mail 2 identically across vendor and generic parsers while ignoring metadata columns', () => {
    const csv = [
      'Email,Recovery Email,Email (Personal),Alt Email,E-mail 2,Email Status,Email Count,Email Verified,Email Domain,Last Email Opened,Company Name for Emails,Unsubscribed',
      'primary@example.com,recovery@example.com,personal@example.com,alt@example.com,e2@example.com,verified,5,true,example.com,2027-01-01,Acme Inc,true',
    ].join('\n');

    const expectedAll = [
      'primary@example.com',
      'recovery@example.com',
      'personal@example.com',
      'alt@example.com',
      'e2@example.com',
    ];

    const vendor = parseIncumbentCrmExport('hubspot', { peopleCsv: csv });
    assert.equal(vendor.people.length, 1);
    assert.deepEqual(vendor.people[0].emails_json, expectedAll);
    assert.equal(vendor.people[0].consent_state, 'withdrawn');
    assert.equal(vendor.people[0].custom_fields?.recovery_email, undefined);
    assert.equal(vendor.people[0].custom_fields?.email_personal, undefined);
    assert.equal(vendor.people[0].custom_fields?.alt_email, undefined);
    assert.equal(vendor.people[0].custom_fields?.e_mail_2, undefined);
    assert.equal(vendor.people[0].custom_fields?.email_count, '5');
    assert.equal(vendor.people[0].custom_fields?.company_name_for_emails, 'Acme Inc');

    const generic = parseCsvRecords(csv, 'person');
    assert.equal(generic.errors.length, 0);
    assert.equal(generic.rows.length, 1);
    assert.deepEqual(generic.rows[0].emails_json, expectedAll);
    assert.equal(generic.rows[0].consent_state, 'withdrawn');

    const extractedDirect = extractContactEmailIdentitiesFromRow({
      email: 'a@example.com',
      billing_email: 'b@example.com',
      backup_email: 'c@example.com',
      email_domain: 'ignored@example.com',
    });
    assert.deepEqual(extractedDirect.allEmails, ['a@example.com', 'b@example.com', 'c@example.com']);
  });

  it('tracks explicit non-withdrawn consent evidence (Unsubscribed=false) separately from withdrawal for conflict detection', () => {
    const csv = [
      'Record ID,Email,Unsubscribed',
      '1,a@example.com,false',
      ',a@example.com,true',
    ].join('\n');

    const bundle = parseIncumbentCrmExport('hubspot', { peopleCsv: csv });
    assert.equal(bundle.people.length, 2);
    assert.equal(bundle.people[0].consent_state, undefined);
    assert.equal(bundle.people[0].consent_not_opted_out, true);
    assert.equal(bundle.people[1].consent_state, 'withdrawn');
    assert.equal(bundle.people[1].consent_not_opted_out, undefined);
  });
});
