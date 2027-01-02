import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES,
  MAX_MIGRATION_ACTIVITY_BODY_CHARS,
  MAX_MIGRATION_ACTIVITY_SUMMARY_CHARS,
  MAX_MIGRATION_V2_CHUNK_CSV_BYTES,
  migrationV2ChunkUploadSchema,
  migrationV2ReconciliationSchema,
  parseIncumbentActivitiesCsv,
  splitCsvIntoChunks,
} from '../dist/index.js';
import { sha256Hex } from '../dist/server.js';

function csvCell(value) {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

function makeRichBody(targetChars) {
  const prefix =
    '<div class="thread"><p>Multilingual: 日本語テスト / Überprüfung / Café résumé 🚀</p>\n<p>Quoted: "zero truncation, preserve commas & line breaks"</p>\n';
  const suffix = '\n<p>End of email thread.</p></div>';
  const block = '<p>Historical CRM email paragraph with exact line-break preservation and HTML markup.</p>\n';
  let out = prefix;
  while (out.length + block.length + suffix.length <= targetChars) {
    out += block;
  }
  const rem = targetChars - (out.length + suffix.length);
  if (rem > 0) {
    out += 'x'.repeat(rem);
  }
  out += suffix;
  assert.equal(out.length, targetChars, `Expected exact body length ${targetChars}, got ${out.length}`);
  return out;
}

function makeSubject(targetChars) {
  const base = 'Re: Enterprise Renewal & Architecture Review — Multi-Region Compliance Addendum ';
  const out = `${base}${'S'.repeat(Math.max(0, targetChars - base.length))}`.slice(0, targetChars);
  assert.equal(out.length, targetChars);
  return out;
}

describe('Wave 16A Migration v2 contracts: P0-1 content fidelity, P0-2 classification & timestamp quarantine, P0-5 reconciliation schema', () => {
  it('P0-1: preserves exact 17,000-char, 100,000-char, and 1,000,000-char bodies plus 360-char subjects across HubSpot, Attio, Folk, and Apollo presets without silent truncation and fits inside byte-aware chunker', () => {
    const body17k = makeRichBody(17_000);
    const body100k = makeRichBody(100_000);
    const body1m = makeRichBody(1_000_000);
    const subject360 = makeSubject(360);

    for (const preset of ['hubspot', 'attio', 'folk', 'apollo']) {
      const csv = [
        'external_id,type,subject,body_text,occurred_at,contact_email',
        ['act_17k', 'Email', subject360, body17k, '2026-04-01T10:00:00Z', 'ada@acme.example'].map(csvCell).join(','),
        ['act_100k', 'Email', subject360, body100k, '2026-04-02T10:00:00Z', 'ada@acme.example'].map(csvCell).join(','),
        ['act_1m', 'Email', subject360, body1m, '2026-04-03T10:00:00Z', 'ada@acme.example'].map(csvCell).join(','),
      ].join('\n');

      // Verify byte-aware chunking packs each body (including 1 MB row!) cleanly below 4 MiB API limit
      const chunks = splitCsvIntoChunks(csv, {
        maxRowsPerChunk: 500,
        maxBytesPerChunk: DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES,
      });
      assert.ok(chunks.length >= 1, `${preset}: expected at least 1 chunk`);
      for (const ch of chunks) {
        const bytes = new TextEncoder().encode(ch.csvText).byteLength;
        assert.ok(bytes <= DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES, `${preset}: chunk exceeded default byte budget (${bytes})`);
        assert.ok(bytes < MAX_MIGRATION_V2_CHUNK_CSV_BYTES, `${preset}: chunk exceeded 4 MiB limit (${bytes})`);
        migrationV2ChunkUploadSchema.parse({
          entity_type: 'activity',
          chunk_index: ch.chunkIndex,
          file_sha256: sha256Hex(ch.csvText),
          row_start: ch.rowStart,
          row_count: ch.rowCount,
          payload_csv: ch.csvText,
        });
      }

      const parsed = parseIncumbentActivitiesCsv(preset, csv);
      assert.equal(parsed.conflicts.length, 0, `${preset}: unexpected conflicts: ${JSON.stringify(parsed.conflicts)}`);
      assert.equal(parsed.activities.length, 3, `${preset}: expected 3 parsed activities`);

      assert.equal(parsed.activities[0]?.body_text, body17k, `${preset}: 17k body mismatch`);
      assert.equal(parsed.activities[0]?.summary, subject360, `${preset}: 360-char subject mismatch`);
      assert.equal(parsed.activities[0]?.original_body_length, 17_000);
      assert.equal(parsed.activities[0]?.stored_body_length, 17_000);
      assert.equal(parsed.activities[0]?.content_preserved, true);

      assert.equal(parsed.activities[1]?.body_text, body100k, `${preset}: 100k body mismatch`);
      assert.equal(parsed.activities[1]?.original_body_length, 100_000);
      assert.equal(parsed.activities[1]?.stored_body_length, 100_000);

      assert.equal(parsed.activities[2]?.body_text, body1m, `${preset}: 1m body mismatch`);
      assert.equal(parsed.activities[2]?.original_body_length, 1_000_000);
      assert.equal(parsed.activities[2]?.stored_body_length, 1_000_000);

      assert.equal(parsed.contentFidelity.total_rows_with_body, 3);
      assert.equal(parsed.contentFidelity.preserved_rows, 3);
      assert.equal(parsed.contentFidelity.rejected_over_limit_rows, 0);
      assert.equal(parsed.contentFidelity.max_original_body_length, 1_000_000);
      assert.equal(parsed.contentFidelity.max_stored_body_length, 1_000_000);
      assert.equal(parsed.contentFidelity.content_preserved, true);
    }

    // Over-limit body (> 1 MiB chars) AND over-limit subject (> 4,000 chars) MUST be explicitly quarantined (NEVER sliced!)
    const overBody = 'Z'.repeat(MAX_MIGRATION_ACTIVITY_BODY_CHARS + 1);
    const overSubject = 'S'.repeat(MAX_MIGRATION_ACTIVITY_SUMMARY_CHARS + 1);
    const overCsv = [
      'external_id,type,subject,body_text,occurred_at,contact_email',
      ['act_over_body', 'Email', 'Normal Subject', overBody, '2026-04-04T10:00:00Z', 'ada@acme.example'].map(csvCell).join(','),
      ['act_over_subj', 'Email', overSubject, 'Normal Body', '2026-04-05T10:00:00Z', 'ada@acme.example'].map(csvCell).join(','),
    ].join('\n');
    const overParsed = parseIncumbentActivitiesCsv('hubspot', overCsv);
    assert.equal(overParsed.activities.length, 0, 'Oversized rows MUST NOT be silently sliced and accepted');
    assert.equal(overParsed.conflicts.length, 2);
    assert.equal(overParsed.conflicts[0]?.reason, 'content_exceeds_limit');
    assert.equal(overParsed.conflicts[0]?.incoming_external_id, 'act_over_body');
    assert.equal(overParsed.conflicts[1]?.reason, 'content_exceeds_limit');
    assert.equal(overParsed.conflicts[1]?.incoming_external_id, 'act_over_subj');
    assert.equal(overParsed.contentFidelity.rejected_over_limit_rows, 2);
    assert.equal(overParsed.contentFidelity.content_preserved, false);
  });

  it('P0-2A: passes all 9 Astra 6.3 Round 12 classification cases, preserves COMPLETED tasks as tasks, and warns on unknown_activity_type', () => {
    const csv = [
      'hs_object_id,hs_timestamp,hs_email_text,hs_call_body,hs_call_duration,hs_meeting_body,hs_task_subject,hs_task_body,hs_task_status,Type,Channel,Summary,Body,contact_email',
      // 1. hs_email_text (no explicit type) -> email
      'case_1,2026-03-01T10:00:00Z,Hello from HubSpot email,,,,,,,,,,,ada@acme.example',
      // 2. hs_call_body (no explicit type) -> call
      'case_2,2026-03-01T11:00:00Z,,Spoke with buyer,900,,,,,,,,,ada@acme.example',
      // 3. hs_meeting_body (no explicit type) -> meeting
      'case_3,2026-03-01T12:00:00Z,,,,Reviewed deployment plan,,,,,,,,ada@acme.example',
      // 4. HubSpot task NOT_STARTED -> task (open)
      'case_4,2026-03-01T13:00:00Z,,,,,Send contract,Attach redlines,NOT_STARTED,,,,,ada@acme.example',
      // 5. HubSpot task COMPLETED -> task (completed), NEVER note!
      'case_5,2026-03-01T14:00:00Z,,,,,Verify billing,Confirmed VAT ID,COMPLETED,,,,,ada@acme.example',
      // 6. Type=Call, Channel=Sales -> call
      'case_6,2026-03-01T15:00:00Z,,,,,,,,Call,Sales,Discovery call,Notes,ada@acme.example',
      // 7. Type=Email, Channel=Sales -> email
      'case_7,2026-03-01T16:00:00Z,,,,,,,,Email,Sales,Pricing email,Notes,ada@acme.example',
      // 8. Type=Meeting, Channel=Sales -> meeting
      'case_8,2026-03-01T17:00:00Z,,,,,,,,Meeting,Sales,Demo meeting,Notes,ada@acme.example',
      // 9. Type=Task, Channel=Sales -> task
      'case_9,2026-03-01T18:00:00Z,,,,,,,,Task,Sales,Follow up task,Notes,ada@acme.example',
      // 10. Unrecognized explicit type -> defaults to note + structured unknown_activity_type warning
      'case_10,2026-03-01T19:00:00Z,,,,,,,,CarrierPigeon,Sales,Mystery touch,Notes,ada@acme.example',
    ].join('\n');

    const parsed = parseIncumbentActivitiesCsv('hubspot', csv);
    assert.equal(parsed.conflicts.length, 0);
    assert.equal(parsed.activities.length, 10);

    const byId = new Map(parsed.activities.map((a) => [a.source_external_id, a]));
    assert.equal(byId.get('case_1')?.kind, 'email');
    assert.equal(byId.get('case_2')?.kind, 'call');
    assert.equal(byId.get('case_3')?.kind, 'meeting');
    assert.equal(byId.get('case_4')?.kind, 'task');
    assert.equal(byId.get('case_4')?.task_status, 'open');
    assert.equal(byId.get('case_5')?.kind, 'task');
    assert.equal(byId.get('case_5')?.task_status, 'completed');
    assert.equal(byId.get('case_6')?.kind, 'call');
    assert.equal(byId.get('case_7')?.kind, 'email');
    assert.equal(byId.get('case_8')?.kind, 'meeting');
    assert.equal(byId.get('case_9')?.kind, 'task');
    assert.equal(byId.get('case_10')?.kind, 'note');
    assert.ok(
      parsed.warnings.some((w) => w.includes('unknown_activity_type') && w.includes('CarrierPigeon')),
      `Expected unknown_activity_type warning, got: ${JSON.stringify(parsed.warnings)}`,
    );
    assert.ok(
      byId.get('case_10')?.warnings?.some((w) => w.includes('unknown_activity_type')),
      'Row-level warnings must include unknown_activity_type',
    );
  });

  it('P0-2B: quarantines malformed historical timestamps with reason=invalid_timestamp while allowing genuinely blank timestamps', () => {
    const csv = [
      'external_id,type,summary,occurred_at,due_at,contact_email',
      'ts_blank,Note,Dateless note,,,ada@acme.example',
      'ts_bad_1,Call,Bad date 1,not-a-date,,ada@acme.example',
      'ts_bad_2,Email,Bad date 2,2026-99-99,,ada@acme.example',
      'ts_bad_3,Meeting,Bad date 3,yesterday-ish,,ada@acme.example',
      'ts_bad_due,Task,Bad due date,2026-03-01T10:00:00Z,not-a-due-date,ada@acme.example',
    ].join('\n');

    const parsed = parseIncumbentActivitiesCsv('hubspot', csv);
    assert.equal(parsed.activities.length, 1);
    assert.equal(parsed.activities[0]?.source_external_id, 'ts_blank');
    assert.equal(parsed.activities[0]?.occurred_at, null);

    assert.equal(parsed.conflicts.length, 4);
    for (const c of parsed.conflicts) {
      assert.equal(c.reason, 'invalid_timestamp', `Expected invalid_timestamp, got ${JSON.stringify(c)}`);
    }
    assert.deepEqual(
      parsed.conflicts.map((c) => c.incoming_external_id),
      ['ts_bad_1', 'ts_bad_2', 'ts_bad_3', 'ts_bad_due'],
    );
  });

  it('P0-5: migrationV2ReconciliationSchema strictly validates pre-commit rows, commit_status, match_reason, changed_fields, plan_sha256, and content_fidelity', () => {
    const UUID_JOB = '01950000-0000-7000-8000-0000000016a1';
    const UUID_REC = '01950000-0000-7000-8000-0000000016a2';
    const PLAN_SHA = 'b'.repeat(64);
    const emptyRow = {
      source_rows: 0,
      created: 0,
      updated: 0,
      unchanged: 0,
      skipped: 0,
      rejected: 0,
      orphaned: 0,
      suppressed: 0,
      unaccounted: 0,
      balanced: true,
    };
    const entities = ['company', 'person', 'deal', 'activity', 'task', 'record_link', 'list', 'list_entry', 'custom_field'];
    const totalsByEntity = Object.fromEntries(entities.map((e) => [e, { ...emptyRow }]));
    totalsByEntity.company = { ...emptyRow, source_rows: 1, updated: 1 };
    const snap = {
      companies: 1,
      people: 0,
      deals: 0,
      activities: 0,
      tasks: 0,
      lists: 0,
      list_entries: 0,
      withdrawn_suppressions: 0,
      withdrawn_people: 0,
      deal_totals_by_status_currency: { open: {}, won: {}, lost: {} },
    };

    const parsed = migrationV2ReconciliationSchema.parse({
      job_id: UUID_JOB,
      source: 'hubspot',
      status: 'planning',
      committed_at: null,
      rolled_back_at: null,
      file_hashes: {},
      before_totals: snap,
      after_totals: snap,
      deltas: {
        companies: 0,
        people: 0,
        deals: 0,
        activities: 0,
        tasks: 0,
        lists: 0,
        list_entries: 0,
        withdrawn_suppressions: 0,
        withdrawn_people: 0,
      },
      deal_pipeline_totals: {
        before: { open: {}, won: {}, lost: {} },
        after: { open: {}, won: {}, lost: {} },
        delta: { open: {}, won: {}, lost: {} },
      },
      totals_by_entity: totalsByEntity,
      withdrawn_addresses: {
        before_suppressions: 0,
        after_suppressions: 0,
        newly_suppressed: 0,
        suppressed_emails: [],
      },
      orphaned_associations: [],
      conflicts: [],
      unmapped_owners: [],
      stage_distribution: [],
      custom_fields_registered: [],
      unconfirmed_chunks: 1,
      remaining_chunks: 1,
      balanced: false,
      clean: false,
      plan_sha256: PLAN_SHA,
      content_fidelity: {
        total_rows_with_body: 1,
        preserved_rows: 1,
        rejected_over_limit_rows: 0,
        original_body_length: 17_000,
        stored_body_length: 17_000,
        max_original_body_length: 17_000,
        max_stored_body_length: 17_000,
        content_preserved: true,
      },
      items: [
        {
          entity_type: 'company',
          chunk_index: 0,
          source_row_number: 1,
          action: 'updated',
          reason_code: null,
          source_external_id: 'hs_co_1',
          record_id: UUID_REC,
          error_message: null,
          commit_status: 'pending',
          match_reason: 'domain',
          changed_fields: ['industry', 'arr_cents'],
          warnings: [],
          consent_effect: null,
        },
      ],
      warnings: [],
    });

    assert.equal(parsed.plan_sha256, PLAN_SHA);
    assert.equal(parsed.items?.[0]?.commit_status, 'pending');
    assert.equal(parsed.items?.[0]?.match_reason, 'domain');
    assert.deepEqual(parsed.items?.[0]?.changed_fields, ['industry', 'arr_cents']);
  });
});
