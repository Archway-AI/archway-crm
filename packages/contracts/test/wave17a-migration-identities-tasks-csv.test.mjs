import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  combineCsvChunks,
  extractContactEmailIdentitiesFromRow,
  isAdditionalEmailIdentityColumn,
  isExcludedOrAmbiguousEmailColumn,
  isNonContactRoleEmailColumn,
  isOwnerAttributionEmailColumn,
  isRecognizedEmailColumn,
  parseCsvRecords,
  parseIncumbentActivitiesCsv,
  parseIncumbentCrmExport,
  parseStrictCsvMatrix,
  splitCsvIntoChunks,
} from '../dist/index.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

describe('Wave 17A Migration contracts: P0-1 owner/role email exclusion, P1-1 HubSpot task hs_timestamp, P1-2 quoted CSV whitespace fidelity', () => {
  it('P0-1: excludes all non-contact role email columns from customer identities while honoring explicit column_maps overrides', () => {
    const forbiddenRoleHeaders = [
      'Owner Email',
      'Contact owner email',
      'Manager Email',
      'Assistant Email',
      'Sales Rep Email',
      'AE Email',
      'Account Owner Email',
      'Assigned To Email',
      'Created By Email',
      'Modified By Email',
      'Updated By Email',
      'Partner Email',
      'Referrer Email',
      'Introducer Email',
      'Billing Contact Email',
      'Sender Email',
      'User Email',
      'Teammate Email',
      'Agent Email',
      'CSM Email',
      'SDR Email',
      'BDR Email',
      'Salesperson Email',
    ];
    for (const h of forbiddenRoleHeaders) {
      assert.equal(isRecognizedEmailColumn(h), false, `Must NOT recognize non-contact role header as customer email: ${h}`);
      assert.equal(isAdditionalEmailIdentityColumn(h), false, `Must NOT recognize as additional customer email: ${h}`);
      assert.equal(isNonContactRoleEmailColumn(h), true, `Must classify as non-contact role email header: ${h}`);
      assert.equal(isExcludedOrAmbiguousEmailColumn(h), true, `Must flag as excluded/ambiguous email header: ${h}`);
    }

    assert.equal(isOwnerAttributionEmailColumn('Owner Email'), true);
    assert.equal(isOwnerAttributionEmailColumn('Contact owner email'), true);
    assert.equal(isOwnerAttributionEmailColumn('Account Owner Email'), true);
    assert.equal(isOwnerAttributionEmailColumn('Manager Email'), false);

    // Reproduction 1: Record ID,First Name,Owner Email -> primary_email_norm MUST be null + warning + owner_ref!
    const csvNoCustomerEmail = ['Record ID,First Name,Owner Email', '2,Jack,owner@us.example'].join('\n');
    const parsed1 = parseIncumbentCrmExport('hubspot', { peopleCsv: csvNoCustomerEmail });
    assert.equal(parsed1.people.length, 1);
    assert.equal(parsed1.people[0]?.primary_email_norm, null);
    assert.equal(parsed1.people[0]?.emails_json, undefined);
    assert.equal(parsed1.people[0]?.owner_ref, 'owner@us.example');
    assert.equal(parsed1.people[0]?.source_owner_id, 'owner@us.example');
    assert.ok(parsed1.unmappedOwners.includes('owner@us.example'));
    assert.ok(
      parsed1.warnings.some((w) => w.includes('Owner Email') && /excluded from customer email identities/i.test(w)),
      `Expected explicit warning for Owner Email, got: ${JSON.stringify(parsed1.warnings)}`,
    );

    // Reproduction 2: Email + Contact owner email + Unsubscribed -> ONLY client@example.org in identities!
    const csvWithOptOut = [
      'Record ID,Email,Contact owner email,Manager Email,Assistant Email,Unsubscribed from all email',
      '1,client@example.org,owner@us.example,mgr@us.example,asst@us.example,true',
    ].join('\n');
    const parsed2 = parseIncumbentCrmExport('hubspot', { peopleCsv: csvWithOptOut });
    assert.equal(parsed2.people.length, 1);
    assert.equal(parsed2.people[0]?.primary_email_norm, 'client@example.org');
    assert.deepEqual(parsed2.people[0]?.emails_json, ['client@example.org']);
    assert.deepEqual(parsed2.people[0]?.identity_source_columns, { 'client@example.org': 'Email' });
    assert.equal(parsed2.people[0]?.owner_ref, 'owner@us.example');
    assert.equal(parsed2.people[0]?.consent_state, 'withdrawn');

    // Explicit user column_maps override STILL allows mapping a non-standard header intentionally
    const parsedOverride = parseIncumbentCrmExport(
      'hubspot',
      { peopleCsv: ['Record ID,Partner Email', '9,partner-customer@example.org'].join('\n') },
      { columnMaps: { person: { 'Partner Email': 'primary_email_norm' } } },
    );
    assert.equal(parsedOverride.people[0]?.primary_email_norm, 'partner-customer@example.org');
    assert.deepEqual(parsedOverride.people[0]?.emails_json, ['partner-customer@example.org']);
    assert.deepEqual(parsedOverride.people[0]?.identity_source_columns, {
      'partner-customer@example.org': 'Partner Email',
    });

    // Generic CSV parser follows the exact same allowlist + role blocklist
    const genericRes = parseCsvRecords(csvWithOptOut, 'person');
    assert.equal(genericRes.rows.length, 1);
    assert.equal(genericRes.rows[0]?.primary_email_norm, 'client@example.org');
    assert.equal(genericRes.rows[0]?.emails_json, undefined);
    assert.ok(genericRes.warnings.some((w) => w.includes('Contact owner email')));
    assert.ok(genericRes.warnings.some((w) => w.includes('Manager Email')));

    // 100-contact shared salesperson regression fixture
    const fixtureCsv = fs.readFileSync(
      path.join(REPO_ROOT, 'fixtures/hubspot/contacts-owner-emails.csv'),
      'utf8',
    );
    const fixtureBundle = parseIncumbentCrmExport('hubspot', { peopleCsv: fixtureCsv });
    assert.equal(fixtureBundle.people.length, 100);
    const forbiddenAddrs = new Set([
      'owner@us.example',
      'manager@us.example',
      'assistant@us.example',
      'partner@channel.example',
      'referrer@network.example',
    ]);
    let emailLessCount = 0;
    for (const p of fixtureBundle.people) {
      if (p.primary_email_norm === null) emailLessCount += 1;
      assert.equal(forbiddenAddrs.has(String(p.primary_email_norm ?? '')), false);
      const all = Array.isArray(p.emails_json) ? p.emails_json : [];
      for (const em of all) {
        assert.equal(forbiddenAddrs.has(em), false, `Forbidden non-contact email leaked: ${em}`);
      }
      assert.equal(p.owner_ref, 'owner@us.example');
    }
    assert.equal(emailLessCount, 10, 'Expected 10 contacts without customer email to keep primary_email_norm: null');

    const direct = extractContactEmailIdentitiesFromRow({
      email: 'buyer@acme.example',
      owner_email: 'owner@us.example',
      manager_email: 'mgr@us.example',
      secondary_email: 'buyer.alt@acme.example',
    });
    assert.deepEqual(direct.allEmails, ['buyer@acme.example', 'buyer.alt@acme.example']);
    assert.deepEqual(direct.identitySourceColumns, {
      'buyer@acme.example': 'email',
      'buyer.alt@acme.example': 'secondary_email',
    });
  });

  it('P1-1: maps HubSpot task hs_timestamp -> due_at and hs_createdate -> occurred_at while preserving non-task hs_timestamp -> occurred_at', () => {
    const csv = [
      'hs_object_id,hs_task_subject,hs_task_status,hs_timestamp,hs_createdate,contact_email',
      'hs_t_901,Send enterprise order form,NOT_STARTED,2026-04-20T16:00:00Z,2026-04-10T09:15:00Z,buyer@acme.example',
    ].join('\n');
    const parsed = parseIncumbentActivitiesCsv('hubspot', csv);
    assert.equal(parsed.conflicts.length, 0);
    assert.equal(parsed.activities.length, 1);
    assert.equal(parsed.activities[0]?.kind, 'task');
    assert.equal(parsed.activities[0]?.due_at, '2026-04-20T16:00:00.000Z');
    assert.equal(parsed.activities[0]?.occurred_at, '2026-04-10T09:15:00.000Z');

    // Non-task HubSpot engagement still maps hs_timestamp -> occurred_at and leaves due_at null
    const noteCsv = [
      'hs_object_id,hs_note_body,hs_timestamp,hs_createdate,contact_email',
      'hs_n_901,Kickoff call notes,2026-04-12T14:00:00Z,2026-04-12T14:05:00Z,buyer@acme.example',
    ].join('\n');
    const parsedNote = parseIncumbentActivitiesCsv('hubspot', noteCsv);
    assert.equal(parsedNote.activities[0]?.kind, 'note');
    assert.equal(parsedNote.activities[0]?.occurred_at, '2026-04-12T14:00:00.000Z');
    assert.equal(parsedNote.activities[0]?.due_at, null);

    // Real HubSpot tasks fixture uses hs_timestamp + hs_createdate without synthetic hs_task_due_date
    const fixtureTasksCsv = fs.readFileSync(path.join(REPO_ROOT, 'fixtures/hubspot/tasks.csv'), 'utf8');
    assert.equal(fixtureTasksCsv.includes('hs_task_due_date'), false);
    const parsedFixture = parseIncumbentActivitiesCsv('hubspot', fixtureTasksCsv);
    assert.equal(parsedFixture.activities.length, 2);
    assert.equal(parsedFixture.activities[0]?.due_at, '2026-03-08T17:00:00.000Z');
    assert.equal(parsedFixture.activities[0]?.occurred_at, '2026-03-01T14:00:00.000Z');
    assert.equal(parsedFixture.activities[1]?.due_at, '2026-03-05T12:00:00.000Z');
    assert.equal(parsedFixture.activities[1]?.occurred_at, '2026-03-02T09:30:00.000Z');
  });

  it('P1-2: preserves exact quoted CSV whitespace through matrix/chunking/activities and reports honest fidelity against raw parsed values', () => {
    const rawQuotedBody = '  leading, trailing   ';
    const rawNoCommaBody = '  padded without comma  ';
    const csv = [
      'hs_object_id,hs_note_body,hs_timestamp,contact_email',
      `n1,"${rawQuotedBody}",2026-04-01T10:00:00Z,buyer@acme.example`,
      `n2,"${rawNoCommaBody}",2026-04-02T10:00:00Z,buyer@acme.example`,
    ].join('\n');

    // Matrix parser preserves quoted whitespace (including at EOF!)
    const matrix = parseStrictCsvMatrix(`a,b\n1,"  tail spaces  "`);
    assert.equal(matrix.rows[1]?.cells[1], '  tail spaces  ');

    // Chunk splitting + recombining preserves quoted whitespace even when cell contains no comma
    // or uses Unicode whitespace like NBSP (\u00A0)
    const rawNbspBody = '\u00A0nbsp padded note\u00A0';
    const nbspCsv = `${csv}\nn3,"${rawNbspBody}",2026-04-02T11:00:00Z,buyer@acme.example`;
    const chunks = splitCsvIntoChunks(nbspCsv, { maxRowsPerChunk: 1 });
    assert.equal(chunks.length, 3);
    const recombined = combineCsvChunks(chunks, { requireMatchingHeaders: true });

    const parsed = parseIncumbentActivitiesCsv('hubspot', recombined.csvText);
    assert.equal(parsed.activities.length, 3);
    assert.equal(parsed.activities[0]?.body_text, rawQuotedBody);
    assert.equal(parsed.activities[0]?.original_body_length, rawQuotedBody.length);
    assert.equal(parsed.activities[0]?.stored_body_length, rawQuotedBody.length);
    assert.equal(parsed.activities[0]?.content_preserved, true);
    assert.equal(parsed.activities[1]?.body_text, rawNoCommaBody);
    assert.equal(parsed.activities[2]?.body_text, rawNbspBody);
    assert.equal(parsed.contentFidelity.unchanged_rows, 3);
    assert.equal(parsed.contentFidelity.normalized_rows, 0);
    assert.equal(parsed.contentFidelity.truncated_rows, 0);
    assert.equal(parsed.contentFidelity.content_preserved, true);

    // When a quoted summary is normalized (trimmed), fidelity measures against raw parsed value and reports normalized_rows=1
    const trimmedSubjectCsv = [
      'external_id,type,subject,body_text,occurred_at,contact_email',
      'n3,Note,"  padded subject  ","  verbatim body  ",2026-04-03T10:00:00Z,buyer@acme.example',
    ].join('\n');
    const parsedNorm = parseIncumbentActivitiesCsv('hubspot', trimmedSubjectCsv);
    assert.equal(parsedNorm.activities[0]?.body_text, '  verbatim body  ');
    assert.equal(parsedNorm.activities[0]?.summary, 'padded subject');
    assert.equal(parsedNorm.activities[0]?.content_preserved, false);
    assert.equal(parsedNorm.contentFidelity.normalized_rows, 1);
    assert.equal(parsedNorm.contentFidelity.unchanged_rows, 0);
    assert.equal(parsedNorm.contentFidelity.content_preserved, false);
  });
});
