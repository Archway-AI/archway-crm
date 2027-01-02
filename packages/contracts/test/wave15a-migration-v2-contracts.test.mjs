import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CsvChunkRowTooLargeError,
  DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES,
  MAX_MIGRATION_V2_CHUNK_CSV_BYTES,
  combineCsvChunks,
  migrationV2ChunkUploadSchema,
  migrationV2CommitResponseSchema,
  migrationV2PlanResponseSchema,
  migrationV2ReconciliationSchema,
  migrationV2RollbackResponseSchema,
  parseImportTimestamp,
  parseIncumbentActivitiesCsv,
  splitCsvIntoChunks,
  stageMigrationV2ChunkRequestSchema,
} from '../dist/index.js';
import { sha256Hex } from '../dist/server.js';

const UUID_A = '01950000-0000-7000-8000-0000000015a1';
const VALID_SHA = 'a'.repeat(64);

describe('Wave 15A Migration v2 contracts: timestamps, byte-aware chunking, and strict response schemas', () => {
  it('P0-3 Reproduction C: preserves time-of-day across slash/dash/ISO timestamps, honors IANA timezone, keeps AMBIGUOUS_DATE_FORMAT guardrails, and rejects garbage times', () => {
    // Exact Astra 6.3 reproductions: 06/16/2026 15:45 and 06/17/2026 10:30
    const ts1 = parseImportTimestamp('06/16/2026 15:45', 'auto');
    assert.equal(ts1.ok, true);
    assert.equal(ts1.iso, '2026-06-16T15:45:00.000Z');
    assert.equal(ts1.assumedUtc, true);
    assert.match(ts1.warning ?? '', /UTC/i);

    const ts2 = parseImportTimestamp('06/17/2026 10:30', 'auto');
    assert.equal(ts2.ok, true);
    assert.equal(ts2.iso, '2026-06-17T10:30:00.000Z');
    assert.equal(ts2.assumedUtc, true);

    // 12-hour AM/PM formats
    const pm = parseImportTimestamp('06/16/2026 3:45 PM', 'auto');
    assert.equal(pm.ok, true);
    assert.equal(pm.iso, '2026-06-16T15:45:00.000Z');

    const midnight12 = parseImportTimestamp('06/16/2026 12:05 AM', 'auto');
    assert.equal(midnight12.ok, true);
    assert.equal(midnight12.iso, '2026-06-16T00:05:00.000Z');

    // Explicit IANA timezone (DST-aware: EDT = UTC-4 in June, EST = UTC-5 in January)
    const nySummer = parseImportTimestamp('06/16/2026 15:45', 'mdy', { timezone: 'America/New_York' });
    assert.equal(nySummer.ok, true);
    assert.equal(nySummer.iso, '2026-06-16T19:45:00.000Z');
    assert.equal(nySummer.assumedUtc, undefined);
    assert.equal(nySummer.warning, undefined);

    const nyWinter = parseImportTimestamp('01/15/2026 10:30:15', 'mdy', { timezone: 'America/New_York' });
    assert.equal(nyWinter.ok, true);
    assert.equal(nyWinter.iso, '2026-01-15T15:30:15.000Z');

    // Explicit numeric offset
    const withOffset = parseImportTimestamp('06/16/2026 15:45 +02:00', 'auto');
    assert.equal(withOffset.ok, true);
    assert.equal(withOffset.iso, '2026-06-16T13:45:00.000Z');
    assert.equal(withOffset.warning, undefined);

    // Ambiguous date with time MUST still fail closed with AMBIGUOUS_DATE_FORMAT under auto
    const amb = parseImportTimestamp('06/07/2026 15:45', 'auto');
    assert.equal(amb.ok, false);
    assert.equal(amb.code, 'AMBIGUOUS_DATE_FORMAT');

    // Invalid time MUST NOT silently drop time and zero to midnight
    const badTime = parseImportTimestamp('06/16/2026 25:99', 'auto');
    assert.equal(badTime.ok, false);
    assert.equal(badTime.code, 'INVALID_DATE');

    const junkTime = parseImportTimestamp('06/16/2026 not-a-time', 'auto');
    assert.equal(junkTime.ok, false);
    assert.equal(junkTime.code, 'INVALID_DATE');

    // parseIncumbentActivitiesCsv recognizes hs_task_id, preserves time-of-day + description, maps HubSpot task hs_timestamp -> due_at and hs_createdate -> occurred_at, and warns on unmapped columns
    const csv = [
      'hs_task_id,hs_engagement_type,hs_task_subject,hs_task_body,hs_timestamp,hs_createdate,contact_email,custom_legacy_flag',
      'hs_t_1,TASK,Follow up proposal,Send revised pricing table,06/16/2026 15:45,06/15/2026 09:00,ada@acme.example,vip_tier',
      'hs_t_2,TASK,Follow up proposal,Confirm legal signoff,06/17/2026 10:30,,ada@acme.example,vip_tier',
    ].join('\n');
    const parsed = parseIncumbentActivitiesCsv('hubspot', csv);
    assert.equal(parsed.activities.length, 2);
    assert.equal(parsed.activities[0]?.source_external_id, 'hs_t_1');
    assert.equal(parsed.activities[0]?.kind, 'task');
    assert.equal(parsed.activities[0]?.body_text, 'Send revised pricing table');
    assert.equal(parsed.activities[0]?.due_at, '2026-06-16T15:45:00.000Z');
    assert.equal(parsed.activities[0]?.occurred_at, '2026-06-15T09:00:00.000Z');
    assert.equal(parsed.activities[1]?.source_external_id, 'hs_t_2');
    assert.equal(parsed.activities[1]?.due_at, '2026-06-17T10:30:00.000Z');
    assert.equal(parsed.activities[1]?.occurred_at, null);
    assert.ok(parsed.warnings.some((w) => /UTC/i.test(w)), `Expected UTC warning: ${JSON.stringify(parsed.warnings)}`);
    assert.ok(
      parsed.warnings.some((w) => w.includes('custom_legacy_flag')),
      `Expected unmapped column warning: ${JSON.stringify(parsed.warnings)}`,
    );
  });

  it('P1-5: splits 500 x 9,000-char notes CSV (~4.5 MB) and multibyte UTF-8 CSVs into byte-bounded chunks strictly below 4 MiB accepted by migrationV2ChunkUploadSchema, and rejects single oversized rows deterministically', () => {
    const encoder = new TextEncoder();
    const noteBody = 'A'.repeat(9_000);
    const lines = ['hs_object_id,hs_engagement_type,hs_timestamp,hs_note_body,contact_email'];
    for (let i = 1; i <= 500; i += 1) {
      lines.push(`note_${i},NOTE,2026-06-16T15:45:00Z,"${noteBody}",ada@acme.example`);
    }
    const bigCsv = `${lines.join('\n')}\n`;
    const totalBytes = encoder.encode(bigCsv).byteLength;
    assert.ok(totalBytes > MAX_MIGRATION_V2_CHUNK_CSV_BYTES, `Fixture must exceed 4 MiB (got ${totalBytes} bytes)`);

    const chunks = splitCsvIntoChunks(bigCsv, {
      maxRowsPerChunk: 500,
      maxBytesPerChunk: DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES,
    });
    assert.ok(chunks.length >= 2, `Expected >= 2 chunks for 4.5 MB CSV, got ${chunks.length}`);

    let expectedStart = 0;
    for (let idx = 0; idx < chunks.length; idx += 1) {
      const ch = chunks[idx];
      assert.equal(ch.chunkIndex, idx);
      assert.equal(ch.rowStart, expectedStart);
      expectedStart += ch.rowCount;
      const actualUtf8Bytes = encoder.encode(ch.csvText).byteLength;
      assert.equal(ch.byteLength, actualUtf8Bytes);
      assert.ok(actualUtf8Bytes <= DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES, `Chunk ${idx} exceeded default byte budget: ${actualUtf8Bytes}`);
      assert.ok(actualUtf8Bytes < MAX_MIGRATION_V2_CHUNK_CSV_BYTES, `Chunk ${idx} exceeded 4 MiB limit: ${actualUtf8Bytes}`);

      // Every chunk MUST pass the published chunk upload contract!
      const validated = migrationV2ChunkUploadSchema.parse({
        entity_type: 'activity',
        chunk_index: ch.chunkIndex,
        file_sha256: sha256Hex(ch.csvText),
        row_start: ch.rowStart,
        row_count: ch.rowCount,
        total_chunks: chunks.length,
        expected_rows: 500,
        payload_csv: ch.csvText,
      });
      assert.equal(validated.chunk_index, idx);
      assert.equal(stageMigrationV2ChunkRequestSchema, migrationV2ChunkUploadSchema);
    }
    assert.equal(expectedStart, 500);

    // Lossless reassembly of all 500 rows
    const recombined = combineCsvChunks(chunks, { requireMatchingHeaders: true });
    assert.equal(recombined.totalDataRows, 500);

    // Multibyte UTF-8 characters (4-byte emoji: 400k chars = 1.6 MB UTF-8 per row)
    const emojiRow = '🚀'.repeat(200_000); // 800,000 UTF-8 bytes
    const mbCsv = `id,body\n1,"${emojiRow}"\n2,"${emojiRow}"\n3,"${emojiRow}"\n4,"${emojiRow}"\n`;
    const mbChunks = splitCsvIntoChunks(mbCsv, { maxRowsPerChunk: 500, maxBytesPerChunk: 1_700_000 });
    assert.equal(mbChunks.length, 2);
    for (const ch of mbChunks) {
      assert.ok(encoder.encode(ch.csvText).byteLength <= 1_700_000);
    }

    // Single oversized row throws deterministic CsvChunkRowTooLargeError (never emits an invalid chunk)
    const hugeRow = `id,body\n1,"${'X'.repeat(2_600_000)}"\n`;
    assert.throws(
      () => splitCsvIntoChunks(hugeRow, { maxRowsPerChunk: 500, maxBytesPerChunk: DEFAULT_MIGRATION_V2_CHUNK_MAX_BYTES }),
      (err) => err instanceof CsvChunkRowTooLargeError && err.code === 'CSV_ROW_TOO_LARGE' && err.rowNumber === 1,
    );
  });

  it('P1-1: published migrationV2PlanResponseSchema, migrationV2RollbackResponseSchema, migrationV2ReconciliationSchema, and migrationV2CommitResponseSchema parse real full runtime shapes strictly', () => {
    const emptyCounts = {
      created: 0,
      updated: 0,
      unchanged: 0,
      skipped: 0,
      rejected: 0,
      orphaned: 0,
      suppressed: 0,
    };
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
    const byEntityNum = Object.fromEntries(entities.map((e) => [e, 0]));
    const byEntityCounts = Object.fromEntries(entities.map((e) => [e, { ...emptyCounts }]));
    const byEntityRows = Object.fromEntries(entities.map((e) => [e, { ...emptyRow }]));

    const plan = migrationV2PlanResponseSchema.parse({
      job_id: UUID_A,
      status: 'planning',
      plan_sha256: VALID_SHA,
      staged_chunks: 2,
      dedupe_strategy: 'update',
      would_create: { ...byEntityNum, task: 2 },
      would_update: { ...byEntityNum },
      estimated_counts: { ...byEntityCounts, task: { ...emptyCounts, created: 2 } },
      totals_by_entity: { ...byEntityRows, task: { ...emptyRow, source_rows: 2, created: 2 } },
      lists_to_create: 0,
      list_entries_to_create: 0,
      dedupe_conflicts: [],
      has_blocking_conflicts: false,
      unmapped_owners: [],
      unmapped_stages: [],
      stage_distribution: [],
      custom_fields_to_register: [],
      orphaned_associations: [],
      conflicts: [],
      suppressed_contacts: 0,
      suppressed_emails: [],
      total_deal_amount_by_currency: {},
      won_revenue_by_quarter: {},
      ambiguous_matches: 0,
      warnings: [],
    });
    assert.equal(plan.would_create.task, 2);

    const rollback = migrationV2RollbackResponseSchema.parse({
      job_id: UUID_A,
      status: 'rolled_back',
      dry_run: false,
      reverted_created: 2,
      reverted_updated: 1,
      skipped_modified: 0,
      preserved_suppressions_count: 1,
      reverted_by_entity: { task: 2, person: 1 },
      conflicts: [],
      skipped_conflicts: [],
    });
    assert.equal(rollback.reverted_by_entity.task, 2);

    const totals = {
      companies: 1,
      people: 1,
      deals: 0,
      activities: 0,
      tasks: 2,
      lists: 0,
      list_entries: 0,
      withdrawn_suppressions: 0,
      withdrawn_people: 0,
      deal_totals_by_status_currency: { open: {}, won: {}, lost: {} },
    };
    const reconciliation = migrationV2ReconciliationSchema.parse({
      job_id: UUID_A,
      source: 'hubspot',
      status: 'completed',
      committed_at: '2026-06-16T15:45:00.000Z',
      rolled_back_at: null,
      file_hashes: {},
      before_totals: totals,
      after_totals: totals,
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
      totals_by_entity: byEntityRows,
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
      unconfirmed_chunks: 0,
      remaining_chunks: 0,
      balanced: true,
      clean: true,
      warnings: [],
    });

    const commit = migrationV2CommitResponseSchema.parse({
      job: {
        id: UUID_A,
        org_id: 'org_test',
        source: 'hubspot',
        status: 'completed',
        options_json: {},
        file_hashes_json: {},
        before_totals_json: totals,
        after_totals_json: totals,
        reconciliation_json: reconciliation,
        orphaned_associations_json: [],
        created_by: 'admin',
        committed_at: '2026-06-16T15:45:00.000Z',
        rolled_back_at: null,
        rolled_back_by: null,
        created_at: '2026-06-16T15:44:00.000Z',
        updated_at: '2026-06-16T15:45:00.000Z',
      },
      reconciliation,
      committed_chunks: 1,
      remaining_chunks: 0,
    });
    assert.equal(commit.job.status, 'completed');
  });
});
