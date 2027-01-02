import { NextResponse } from 'next/server';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import {
  CsvMalformedError,
  combineCsvChunks,
  parseCsvRecords,
  parseIncumbentActivitiesCsv,
  parseIncumbentCrmExport,
  parseNaturalLanguageFilter,
  type MigrationV2ChunkEntityType,
  type MigrationV2DedupeStrategy,
} from '@archwayai/crm-contracts';
import {
  DEMO_COMPANIES,
  DEMO_CUSTOM_CONTRACTS,
  DEMO_DEALS,
  DEMO_METADATA,
  DEMO_PEOPLE,
  getDemoRecordContext,
} from '@/lib/demo-data';
import { evaluateRecordAgainstAst } from '@/lib/directory-filter-ast';
import { buildFilteredDirectoryCsv, type DirectoryCsvColumn } from '@/lib/directory-inline-csv';
import { evalPreviewFilter, previewError, type PreviewRequestContext } from '@/lib/preview-simulator/types';

interface PreviewMigrationChunk {
  id: string;
  job_id: string;
  entity_type: MigrationV2ChunkEntityType;
  chunk_index: number;
  file_sha256: string;
  row_start: number;
  row_count: number;
  total_chunks: number | null;
  expected_rows: number | null;
  payload_csv: string;
  payload_purged_at: string | null;
  status: 'staged' | 'committed' | 'failed';
  created_at: string;
  committed_at: string | null;
}

interface PreviewMigrationItem {
  entity_type: string;
  chunk_index: number | null;
  source_row_number: number | null;
  action: 'created' | 'updated' | 'unchanged' | 'skipped' | 'rejected' | 'orphaned' | 'suppressed';
  reason_code: string | null;
  source_external_id: string | null;
  record_id: string | null;
  error_message: string | null;
}

interface PreviewMigrationJobRecord {
  id: string;
  org_id: string;
  source: string;
  status: string;
  options_json: Record<string, unknown>;
  plan_sha256: string | null;
  plan_json: Record<string, unknown> | null;
  reconciliation_json: Record<string, unknown> | null;
  created_by: string;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  rolled_back_at: string | null;
  chunks: PreviewMigrationChunk[];
  items: PreviewMigrationItem[];
  suppressed_emails: string[];
  committed_created: number;
  committed_updated: number;
}

const PREVIEW_MIGRATION_JOBS = new Map<string, PreviewMigrationJobRecord>();
const MAX_PREVIEW_MIGRATION_JOBS = 50;
const PREVIEW_MIGRATION_ENTITY_ORDER: readonly MigrationV2ChunkEntityType[] = [
  'company',
  'person',
  'deal',
  'activity',
  'list',
];
const PREVIEW_MIGRATION_SOURCES = new Set(['hubspot', 'salesforce', 'folk', 'attio', 'apollo', 'generic']);
const PREVIEW_MIGRATION_ENTITIES = new Set<string>(PREVIEW_MIGRATION_ENTITY_ORDER);

function noStoreJson(payload: unknown, status = 200): NextResponse {
  return NextResponse.json(payload, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}

function noStoreError(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): NextResponse {
  return NextResponse.json(
    {
      ok: false,
      previewMode: true,
      error: details ? { code, message, details } : { code, message },
    },
    { status, headers: { 'Cache-Control': 'no-store' } },
  );
}

function neutralizePreviewCsvCell(value: string): string {
  const safe = /^[\s]*[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function serializePreviewJob(job: PreviewMigrationJobRecord): Record<string, unknown> {
  return {
    id: job.id,
    org_id: job.org_id,
    source: job.source,
    status: job.status,
    options_json: job.options_json,
    plan_sha256: job.plan_sha256,
    created_by: job.created_by,
    created_at: job.created_at,
    updated_at: job.updated_at,
    completed_at: job.completed_at,
    rolled_back_at: job.rolled_back_at,
  };
}

function extractExternalId(record: Record<string, unknown>, source: string): string | null {
  if (typeof record.external_id === 'string' && record.external_id.trim()) return record.external_id.trim();
  const refs = record.external_refs;
  if (refs && typeof refs === 'object' && !Array.isArray(refs)) {
    const val = (refs as Record<string, unknown>)[`${source}_id`];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return null;
}

function evaluatePreviewMigrationChunks(
  job: PreviewMigrationJobRecord,
  chunks: readonly PreviewMigrationChunk[],
  dedupeStrategy: MigrationV2DedupeStrategy,
  evalOpts: { validateFullManifest?: boolean } = {},
):
  | { error: NextResponse }
  | {
      plan: Record<string, unknown>;
      items: PreviewMigrationItem[];
      reconciliation: Record<string, unknown>;
      suppressedEmails: string[];
      createdTotal: number;
      updatedTotal: number;
    } {
  for (const chunk of chunks) {
    if (chunk.payload_purged_at) {
      return {
        error: noStoreError(
          409,
          'STAGED_PAYLOAD_PURGED',
          `Staged CSV payload for ${chunk.entity_type} chunk ${chunk.chunk_index} was already purged.`,
        ),
      };
    }
  }

  const manifestChunks = evalOpts.validateFullManifest !== false ? job.chunks : chunks;
  for (const entityType of PREVIEW_MIGRATION_ENTITY_ORDER) {
    const entityChunks = manifestChunks
      .filter((c) => c.entity_type === entityType)
      .sort((a, b) => a.chunk_index - b.chunk_index);
    if (entityChunks.length === 0) continue;
    for (let i = 0; i < entityChunks.length; i += 1) {
      if (entityChunks[i]!.chunk_index !== i) {
        return {
          error: noStoreError(
            422,
            'CHUNK_SEQUENCE_GAP',
            `Missing ${entityType} chunk index ${i}; staged chunks must be numbered contiguously from 0.`,
            { entity_type: entityType, expected_chunk_index: i },
          ),
        };
      }
    }
    const declaredTotal = entityChunks.find((c) => c.total_chunks !== null)?.total_chunks ?? null;
    if (declaredTotal !== null && entityChunks.length !== declaredTotal) {
      return {
        error: noStoreError(
          422,
          'CHUNK_MANIFEST_MISMATCH',
          `Expected ${declaredTotal} ${entityType} chunk(s) per manifest, found ${entityChunks.length}.`,
        ),
      };
    }
  }

  const combineFor = (entityType: MigrationV2ChunkEntityType) =>
    combineCsvChunks(
      chunks
        .filter((c) => c.entity_type === entityType)
        .map((c) => ({ chunkIndex: c.chunk_index, csvText: c.payload_csv, rowStart: c.row_start })),
      { requireMatchingHeaders: true },
    );

  let combinedCompany: ReturnType<typeof combineCsvChunks>;
  let combinedPerson: ReturnType<typeof combineCsvChunks>;
  let combinedDeal: ReturnType<typeof combineCsvChunks>;
  let combinedActivity: ReturnType<typeof combineCsvChunks>;
  let combinedList: ReturnType<typeof combineCsvChunks>;
  try {
    combinedCompany = combineFor('company');
    combinedPerson = combineFor('person');
    combinedDeal = combineFor('deal');
    combinedActivity = combineFor('activity');
    combinedList = combineFor('list');
  } catch (err) {
    if (err instanceof CsvMalformedError) {
      const details = (err as { details?: { code?: string } }).details;
      const code = details?.code === 'INCOMPATIBLE_CHUNK_HEADERS' ? 'INCOMPATIBLE_CHUNK_HEADERS' : 'MALFORMED_CSV';
      return { error: noStoreError(422, code, err.message) };
    }
    throw err;
  }

  const parserSource = (job.source === 'generic' ? 'hubspot' : job.source) as Parameters<
    typeof parseIncumbentCrmExport
  >[0];
  const opts = job.options_json;
  const numberFormat = (opts.number_format === 'us' || opts.number_format === 'eu' ? opts.number_format : 'auto') as
    | 'auto'
    | 'us'
    | 'eu';
  const dateFormat = (
    opts.date_format === 'iso' || opts.date_format === 'mdy' || opts.date_format === 'dmy' ? opts.date_format : 'auto'
  ) as 'auto' | 'iso' | 'mdy' | 'dmy';
  const timezone = typeof opts.timezone === 'string' && opts.timezone.trim() ? opts.timezone.trim() : undefined;

  let parsed: ReturnType<typeof parseIncumbentCrmExport>;
  let parsedActivities: ReturnType<typeof parseIncumbentActivitiesCsv>;
  try {
    parsed = parseIncumbentCrmExport(
      parserSource,
      {
        companiesCsv: combinedCompany.csvText,
        peopleCsv: combinedPerson.csvText,
        dealsCsv: combinedDeal.csvText,
      },
      { numberFormat, dateFormat, timezone },
    );
    parsedActivities = combinedActivity.csvText.trim()
      ? parseIncumbentActivitiesCsv(parserSource, combinedActivity.csvText, { dateFormat, timezone })
      : {
          source: parserSource,
          activities: [],
          unmappedOwners: [],
          skippedRows: [],
          conflicts: [],
          warnings: [],
          contentFidelity: {
            total_rows_with_body: 0,
            preserved_rows: 0,
            unchanged_rows: 0,
            normalized_rows: 0,
            truncated_rows: 0,
            rejected_over_limit_rows: 0,
            original_body_length: 0,
            stored_body_length: 0,
            max_original_body_length: 0,
            max_stored_body_length: 0,
            content_preserved: true,
          },
        };
  } catch (err) {
    if (err instanceof CsvMalformedError) {
      return { error: noStoreError(422, 'MALFORMED_CSV', err.message) };
    }
    throw err;
  }

  const existingCompanyDomains = new Set(
    DEMO_COMPANIES.map((c) => String(c.domain_norm ?? '').trim().toLowerCase()).filter(Boolean),
  );
  const existingCompanyNames = new Set(
    DEMO_COMPANIES.map((c) => String(c.name ?? '').trim().toLowerCase()).filter(Boolean),
  );
  const existingPersonEmails = new Set(
    DEMO_PEOPLE.map((p) => String(p.primary_email_norm ?? '').trim().toLowerCase()).filter(Boolean),
  );
  const existingDealTitles = new Set(
    DEMO_DEALS.map((d) => String(d.title ?? '').trim().toLowerCase()).filter(Boolean),
  );

  const items: PreviewMigrationItem[] = [];
  const dedupeConflicts: Array<Record<string, unknown>> = [];
  const suppressedEmails: string[] = [];

  const counts = {
    company: { source_rows: combinedCompany.totalDataRows, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0 },
    person: { source_rows: combinedPerson.totalDataRows, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0 },
    deal: { source_rows: combinedDeal.totalDataRows, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0 },
    activity: { source_rows: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0 },
    task: { source_rows: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0 },
    list: { source_rows: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0 },
    list_entry: { source_rows: combinedList.totalDataRows, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0 },
    record_link: { source_rows: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0 },
    custom_field: { source_rows: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0 },
  };

  for (const skipped of parsed.skippedRows) {
    const entity = skipped.object;
    if (entity !== 'company' && entity !== 'person' && entity !== 'deal') continue;
    const origin =
      entity === 'company'
        ? combinedCompany.rowOrigins[skipped.source_row_number - 1]
        : entity === 'person'
          ? combinedPerson.rowOrigins[skipped.source_row_number - 1]
          : combinedDeal.rowOrigins[skipped.source_row_number - 1];
    counts[entity].skipped += 1;
    items.push({
      entity_type: entity,
      chunk_index: origin?.chunkIndex ?? 0,
      source_row_number: origin?.globalRowNumber ?? skipped.source_row_number,
      action: 'skipped',
      reason_code: skipped.reason_code,
      source_external_id: skipped.source_external_id ?? null,
      record_id: null,
      error_message: skipped.message,
    });
  }

  for (const [idx, c] of parsed.companies.entries()) {
    const dom = String(c.domain_norm ?? '').trim().toLowerCase();
    const name = String(c.name ?? '').trim().toLowerCase();
    const extId = extractExternalId(c, parserSource);
    const matched = (dom && existingCompanyDomains.has(dom)) || (!dom && name && existingCompanyNames.has(name));
    const parsedRowNum = typeof c.source_row_number === 'number' ? c.source_row_number : idx + 1;
    const origin = combinedCompany.rowOrigins[parsedRowNum - 1];
    const rowNum = origin?.globalRowNumber ?? parsedRowNum;
    if (matched) {
      if (dedupeStrategy === 'skip') {
        counts.company.skipped += 1;
        items.push({
          entity_type: 'company',
          chunk_index: origin?.chunkIndex ?? 0,
          source_row_number: rowNum,
          action: 'skipped',
          reason_code: 'duplicate_skipped',
          source_external_id: extId,
          record_id: null,
          error_message: 'Skipped existing company under dedupe_strategy=skip',
        });
      } else if (dedupeStrategy === 'fail') {
        counts.company.rejected += 1;
        dedupeConflicts.push({
          entity_type: 'company',
          source_row_number: rowNum,
          source_external_id: extId,
          match_key: dom || name,
          reason: 'duplicate_conflict',
          message: `Existing company matched "${dom || name}" under dedupe_strategy=fail`,
        });
        items.push({
          entity_type: 'company',
          chunk_index: origin?.chunkIndex ?? 0,
          source_row_number: rowNum,
          action: 'rejected',
          reason_code: 'duplicate_conflict',
          source_external_id: extId,
          record_id: null,
          error_message: `Existing company matched "${dom || name}"`,
        });
      } else {
        counts.company.updated += 1;
        items.push({
          entity_type: 'company',
          chunk_index: origin?.chunkIndex ?? 0,
          source_row_number: rowNum,
          action: 'updated',
          reason_code: null,
          source_external_id: extId,
          record_id: `preview-company-${idx + 1}`,
          error_message: null,
        });
      }
    } else {
      counts.company.created += 1;
      items.push({
        entity_type: 'company',
        chunk_index: origin?.chunkIndex ?? 0,
        source_row_number: rowNum,
        action: 'created',
        reason_code: null,
        source_external_id: extId,
        record_id: `preview-company-new-${idx + 1}`,
        error_message: null,
      });
    }
  }

  for (const [idx, p] of parsed.people.entries()) {
    const email = String(p.primary_email_norm ?? '').trim().toLowerCase();
    const extId = extractExternalId(p, parserSource);
    const matched = Boolean(email && existingPersonEmails.has(email));
    const parsedRowNum = typeof p.source_row_number === 'number' ? p.source_row_number : idx + 1;
    const origin = combinedPerson.rowOrigins[parsedRowNum - 1];
    const rowNum = origin?.globalRowNumber ?? parsedRowNum;
    if (p.consent_state === 'withdrawn' && email) {
      suppressedEmails.push(email);
    }
    if (matched) {
      if (dedupeStrategy === 'skip') {
        counts.person.skipped += 1;
        items.push({
          entity_type: 'person',
          chunk_index: origin?.chunkIndex ?? 0,
          source_row_number: rowNum,
          action: 'skipped',
          reason_code: 'duplicate_skipped',
          source_external_id: extId,
          record_id: null,
          error_message: 'Skipped existing person under dedupe_strategy=skip',
        });
      } else if (dedupeStrategy === 'fail') {
        counts.person.rejected += 1;
        dedupeConflicts.push({
          entity_type: 'person',
          source_row_number: rowNum,
          source_external_id: extId,
          match_key: email,
          reason: 'duplicate_conflict',
          message: `Existing person matched "${email}" under dedupe_strategy=fail`,
        });
        items.push({
          entity_type: 'person',
          chunk_index: origin?.chunkIndex ?? 0,
          source_row_number: rowNum,
          action: 'rejected',
          reason_code: 'duplicate_conflict',
          source_external_id: extId,
          record_id: null,
          error_message: `Existing person matched "${email}"`,
        });
      } else {
        counts.person.updated += 1;
        items.push({
          entity_type: 'person',
          chunk_index: origin?.chunkIndex ?? 0,
          source_row_number: rowNum,
          action: 'updated',
          reason_code: null,
          source_external_id: extId,
          record_id: `preview-person-${idx + 1}`,
          error_message: null,
        });
      }
    } else {
      counts.person.created += 1;
      items.push({
        entity_type: 'person',
        chunk_index: origin?.chunkIndex ?? 0,
        source_row_number: rowNum,
        action: 'created',
        reason_code: null,
        source_external_id: extId,
        record_id: `preview-person-new-${idx + 1}`,
        error_message: null,
      });
    }
  }

  const totalDealAmountByCurrency: Record<string, number> = {};
  for (const [idx, d] of parsed.deals.entries()) {
    const title = String(d.title ?? '').trim().toLowerCase();
    const extId = extractExternalId(d, parserSource);
    const matched = Boolean(title && existingDealTitles.has(title));
    const parsedRowNum = typeof d.source_row_number === 'number' ? d.source_row_number : idx + 1;
    const origin = combinedDeal.rowOrigins[parsedRowNum - 1];
    const rowNum = origin?.globalRowNumber ?? parsedRowNum;
    const ccy = typeof d.currency === 'string' && d.currency.trim() ? d.currency.trim().toUpperCase() : 'USD';
    const cents = typeof d.amount_cents === 'number' && Number.isFinite(d.amount_cents) ? Math.round(d.amount_cents) : 0;
    totalDealAmountByCurrency[ccy] = (totalDealAmountByCurrency[ccy] ?? 0) + cents;
    if (matched) {
      if (dedupeStrategy === 'skip') {
        counts.deal.skipped += 1;
        items.push({
          entity_type: 'deal',
          chunk_index: origin?.chunkIndex ?? 0,
          source_row_number: rowNum,
          action: 'skipped',
          reason_code: 'duplicate_skipped',
          source_external_id: extId,
          record_id: null,
          error_message: 'Skipped existing deal under dedupe_strategy=skip',
        });
      } else if (dedupeStrategy === 'fail') {
        counts.deal.rejected += 1;
        dedupeConflicts.push({
          entity_type: 'deal',
          source_row_number: rowNum,
          source_external_id: extId,
          match_key: title,
          reason: 'duplicate_conflict',
          message: `Existing deal matched "${title}" under dedupe_strategy=fail`,
        });
        items.push({
          entity_type: 'deal',
          chunk_index: origin?.chunkIndex ?? 0,
          source_row_number: rowNum,
          action: 'rejected',
          reason_code: 'duplicate_conflict',
          source_external_id: extId,
          record_id: null,
          error_message: `Existing deal matched "${title}"`,
        });
      } else {
        counts.deal.updated += 1;
        items.push({
          entity_type: 'deal',
          chunk_index: origin?.chunkIndex ?? 0,
          source_row_number: rowNum,
          action: 'updated',
          reason_code: null,
          source_external_id: extId,
          record_id: `preview-deal-${idx + 1}`,
          error_message: null,
        });
      }
    } else {
      counts.deal.created += 1;
      items.push({
        entity_type: 'deal',
        chunk_index: origin?.chunkIndex ?? 0,
        source_row_number: rowNum,
        action: 'created',
        reason_code: null,
        source_external_id: extId,
        record_id: `preview-deal-new-${idx + 1}`,
        error_message: null,
      });
    }
  }

  for (const skippedAct of parsedActivities.skippedRows) {
    counts.activity.skipped += 1;
    items.push({
      entity_type: 'activity',
      chunk_index: 0,
      source_row_number: skippedAct.source_row_number,
      action: 'skipped',
      reason_code: skippedAct.reason_code,
      source_external_id: skippedAct.source_external_id ?? null,
      record_id: null,
      error_message: skippedAct.message,
    });
  }
  for (const [idx, act] of parsedActivities.activities.entries()) {
    const isTask = act.kind === 'task' || act.kind === 'task_done';
    const bucket = isTask ? counts.task : counts.activity;
    bucket.created += 1;
    items.push({
      entity_type: isTask ? 'task' : 'activity',
      chunk_index: 0,
      source_row_number: act.source_row_number ?? idx + 1,
      action: 'created',
      reason_code: null,
      source_external_id: act.source_external_id ?? null,
      record_id: `preview-${isTask ? 'task' : 'activity'}-${idx + 1}`,
      error_message: null,
    });
  }
  counts.task.source_rows = counts.task.created + counts.task.skipped;
  counts.activity.source_rows = Math.max(0, combinedActivity.totalDataRows - counts.task.source_rows);

  const plannedLists = new Set<string>();
  const plannedMemberships = new Set<string>();
  for (const assign of parsed.listAssignments) {
    plannedLists.add(assign.listSlug);
    plannedMemberships.add(`${assign.listSlug}:${assign.email.toLowerCase()}`);
  }
  counts.list.created = plannedLists.size;
  counts.list.source_rows = plannedLists.size;
  counts.list_entry.created = plannedMemberships.size + combinedList.totalDataRows;
  counts.list_entry.source_rows = plannedMemberships.size + combinedList.totalDataRows;

  const totalsByEntity: Record<string, Record<string, unknown>> = {};
  let allBalanced = true;
  let allClean = true;
  for (const [entity, c] of Object.entries(counts)) {
    const accounted = c.created + c.updated + c.unchanged + c.skipped + c.rejected + c.orphaned + c.suppressed;
    const unaccounted = Math.max(0, c.source_rows - accounted);
    const balanced = accounted === c.source_rows;
    if (!balanced) allBalanced = false;
    if (!balanced || c.skipped > 0 || c.rejected > 0 || c.orphaned > 0) allClean = false;
    totalsByEntity[entity] = { ...c, unaccounted, balanced };
  }

  const fileHashes: Record<string, { chunk_count: number; total_rows: number; combined_sha256: string }> = {};
  for (const entityType of PREVIEW_MIGRATION_ENTITY_ORDER) {
    const ec = chunks.filter((c) => c.entity_type === entityType);
    if (ec.length === 0) continue;
    fileHashes[entityType] = {
      chunk_count: ec.length,
      total_rows: ec.reduce((sum, c) => sum + c.row_count, 0),
      combined_sha256: sha256Hex(ec.map((c) => c.file_sha256).join(':')),
    };
  }

  const uniqueSuppressed = [...new Set(suppressedEmails)].sort();
  const warnings = [...parsed.warnings, ...parsedActivities.warnings];
  const hasBlockingConflicts = dedupeStrategy === 'fail' && dedupeConflicts.length > 0;
  const planBody = {
    job_id: job.id,
    status: 'planned',
    staged_chunks: chunks.length,
    dedupe_strategy: dedupeStrategy,
    has_blocking_conflicts: hasBlockingConflicts,
    would_create: {
      company: counts.company.created,
      person: counts.person.created,
      deal: counts.deal.created,
      activity: counts.activity.created,
      task: counts.task.created,
      list: counts.list.created,
      list_entry: counts.list_entry.created,
      custom_field: 0,
    },
    would_update: {
      company: counts.company.updated,
      person: counts.person.updated,
      deal: counts.deal.updated,
      activity: 0,
      task: 0,
      list: 0,
      list_entry: 0,
      custom_field: 0,
    },
    would_unchanged: {
      company: counts.company.unchanged,
      person: counts.person.unchanged,
      deal: counts.deal.unchanged,
    },
    would_skip: {
      company: counts.company.skipped,
      person: counts.person.skipped,
      deal: counts.deal.skipped,
      activity: counts.activity.skipped,
    },
    would_reject: {
      company: counts.company.rejected,
      person: counts.person.rejected,
      deal: counts.deal.rejected,
    },
    totals_by_entity: totalsByEntity,
    lists_to_create: counts.list.created,
    list_entries_to_create: counts.list_entry.created,
    total_deal_amount_by_currency: totalDealAmountByCurrency,
    unmapped_owners: [] as string[],
    unmapped_stages: [] as string[],
    stage_distribution: [] as Array<Record<string, unknown>>,
    custom_fields_to_register: [] as Array<Record<string, unknown>>,
    orphaned_associations: [] as Array<Record<string, unknown>>,
    conflicts: parsed.conflicts,
    dedupe_conflicts: dedupeConflicts,
    suppressed_contacts: uniqueSuppressed.length,
    suppressed_emails: uniqueSuppressed,
    warnings,
  };
  const planSha256 = sha256Hex(JSON.stringify(planBody));
  const plan = { ...planBody, plan_sha256: planSha256 };

  const reconciliation = {
    job_id: job.id,
    source: job.source,
    status: job.status,
    balanced: allBalanced,
    clean: allClean,
    file_hashes: fileHashes,
    before_totals: {
      companies: DEMO_COMPANIES.length,
      people: DEMO_PEOPLE.length,
      deals: DEMO_DEALS.length,
      activities: 0,
      tasks: 0,
    },
    after_totals: {
      companies: DEMO_COMPANIES.length + counts.company.created,
      people: DEMO_PEOPLE.length + counts.person.created,
      deals: DEMO_DEALS.length + counts.deal.created,
      activities: counts.activity.created,
      tasks: counts.task.created,
    },
    deltas: {
      companies: counts.company.created,
      people: counts.person.created,
      deals: counts.deal.created,
      activities: counts.activity.created,
      tasks: counts.task.created,
      lists: counts.list.created,
      list_entries: counts.list_entry.created,
    },
    totals_by_entity: totalsByEntity,
    withdrawn_addresses: {
      before_suppressions: 0,
      after_suppressions: uniqueSuppressed.length,
      newly_suppressed: uniqueSuppressed.length,
      suppressed_emails: uniqueSuppressed,
    },
    orphaned_associations: [] as Array<Record<string, unknown>>,
    custom_fields_registered: [] as Array<Record<string, unknown>>,
    warnings,
  };

  return {
    plan,
    items,
    reconciliation,
    suppressedEmails: uniqueSuppressed,
    createdTotal:
      counts.company.created +
      counts.person.created +
      counts.deal.created +
      counts.activity.created +
      counts.task.created,
    updatedTotal: counts.company.updated + counts.person.updated + counts.deal.updated,
  };
}

function handleMigrationV2Preview(ctx: PreviewRequestContext): Response | null {
  const { req, joined, parsedBody, orgId, actorId } = ctx;

  if (joined === 'migrations/jobs' && req.method === 'GET') {
    const rawLimit = Number(req.nextUrl.searchParams.get('limit') ?? 20);
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 20;
    const jobs = [...PREVIEW_MIGRATION_JOBS.values()]
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit)
      .map(serializePreviewJob);
    return noStoreJson({ ok: true, previewMode: true, jobs });
  }

  if (joined === 'migrations/jobs' && req.method === 'POST') {
    const source = String(parsedBody.source ?? '').trim().toLowerCase();
    if (!PREVIEW_MIGRATION_SOURCES.has(source)) {
      return noStoreError(400, 'INVALID_SOURCE', `Unsupported migration source "${source}".`);
    }
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const options =
      parsedBody.options && typeof parsedBody.options === 'object' && !Array.isArray(parsedBody.options)
        ? (parsedBody.options as Record<string, unknown>)
        : {};
    const job: PreviewMigrationJobRecord = {
      id,
      org_id: orgId,
      source,
      status: 'staged',
      options_json: options,
      plan_sha256: null,
      plan_json: null,
      reconciliation_json: null,
      created_by: actorId,
      created_at: now,
      updated_at: now,
      completed_at: null,
      rolled_back_at: null,
      chunks: [],
      items: [],
      suppressed_emails: [],
      committed_created: 0,
      committed_updated: 0,
    };
    if (PREVIEW_MIGRATION_JOBS.size >= MAX_PREVIEW_MIGRATION_JOBS) {
      const oldestKey = PREVIEW_MIGRATION_JOBS.keys().next().value;
      if (oldestKey) PREVIEW_MIGRATION_JOBS.delete(oldestKey);
    }
    PREVIEW_MIGRATION_JOBS.set(id, job);
    return noStoreJson({ ok: true, previewMode: true, job: serializePreviewJob(job) }, 201);
  }

  const jobMatch = joined.match(/^migrations\/jobs\/([^/]+)(?:\/([a-z-]+))?$/);
  if (!jobMatch) return null;

  const jobId = decodeURIComponent(jobMatch[1]!);
  const sub = jobMatch[2] ?? '';
  const job = PREVIEW_MIGRATION_JOBS.get(jobId);
  if (!job) {
    return noStoreError(404, 'NOT_FOUND', `Migration job "${jobId}" was not found.`);
  }

  if (sub === '' && req.method === 'GET') {
    return noStoreJson({
      ok: true,
      previewMode: true,
      job: serializePreviewJob(job),
      chunks: job.chunks.map((c) => ({
        id: c.id,
        entity_type: c.entity_type,
        chunk_index: c.chunk_index,
        file_sha256: c.file_sha256,
        row_start: c.row_start,
        row_count: c.row_count,
        status: c.status,
        payload_purged_at: c.payload_purged_at,
        created_at: c.created_at,
        committed_at: c.committed_at,
      })),
    });
  }

  if (sub === 'chunks' && req.method === 'POST') {
    const entityType = String(parsedBody.entity_type ?? '').trim();
    if (!PREVIEW_MIGRATION_ENTITIES.has(entityType)) {
      return noStoreError(400, 'INVALID_ENTITY_TYPE', `Unsupported entity_type "${entityType}".`);
    }
    const chunkIndex = Number(parsedBody.chunk_index);
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
      return noStoreError(400, 'INVALID_CHUNK_INDEX', 'chunk_index must be a non-negative integer.');
    }
    const payloadCsv = String(parsedBody.payload_csv ?? '');
    const fileSha256 = String(parsedBody.file_sha256 ?? '').trim().toLowerCase();
    const computedSha = sha256Hex(payloadCsv);
    if (fileSha256 !== computedSha) {
      return noStoreError(422, 'CHECKSUM_MISMATCH', 'Uploaded chunk SHA-256 does not match payload_csv.');
    }
    const existing = job.chunks.find((c) => c.entity_type === entityType && c.chunk_index === chunkIndex);
    if (existing) {
      if (existing.file_sha256 !== fileSha256) {
        return noStoreError(
          409,
          'CHUNK_CONFLICT',
          `Chunk ${entityType}[${chunkIndex}] was already staged with a different SHA-256 digest.`,
        );
      }
      return noStoreJson({ ok: true, previewMode: true, chunk: existing }, 200);
    }
    const now = new Date().toISOString();
    const chunk: PreviewMigrationChunk = {
      id: crypto.randomUUID(),
      job_id: job.id,
      entity_type: entityType as MigrationV2ChunkEntityType,
      chunk_index: chunkIndex,
      file_sha256: fileSha256,
      row_start:
        typeof parsedBody.row_start === 'number' && Number.isInteger(parsedBody.row_start) && parsedBody.row_start >= 0
          ? parsedBody.row_start
          : 0,
      row_count:
        typeof parsedBody.row_count === 'number' && Number.isInteger(parsedBody.row_count) && parsedBody.row_count >= 0
          ? parsedBody.row_count
          : 0,
      total_chunks:
        typeof parsedBody.total_chunks === 'number' && Number.isInteger(parsedBody.total_chunks)
          ? parsedBody.total_chunks
          : null,
      expected_rows:
        typeof parsedBody.expected_rows === 'number' && Number.isInteger(parsedBody.expected_rows)
          ? parsedBody.expected_rows
          : null,
      payload_csv: payloadCsv,
      payload_purged_at: null,
      status: 'staged',
      created_at: now,
      committed_at: null,
    };
    job.chunks.push(chunk);
    job.updated_at = now;
    return noStoreJson({ ok: true, previewMode: true, chunk }, 201);
  }

  if (sub === 'plan' && req.method === 'POST') {
    const rawDedupe = parsedBody.dedupe_strategy ?? job.options_json.dedupe_strategy ?? 'update';
    const dedupeStrategy = (
      rawDedupe === 'skip' || rawDedupe === 'fail' ? rawDedupe : 'update'
    ) as MigrationV2DedupeStrategy;
    const evaluated = evaluatePreviewMigrationChunks(job, job.chunks, dedupeStrategy);
    if ('error' in evaluated) return evaluated.error;
    job.options_json = { ...job.options_json, dedupe_strategy: dedupeStrategy };
    job.status = 'planned';
    job.plan_sha256 = String(evaluated.plan.plan_sha256);
    job.plan_json = evaluated.plan;
    job.reconciliation_json = { ...evaluated.reconciliation, status: 'planned' };
    job.items = evaluated.items;
    job.suppressed_emails = evaluated.suppressedEmails;
    job.updated_at = new Date().toISOString();
    return noStoreJson({ ok: true, previewMode: true, plan: evaluated.plan });
  }

  if (sub === 'commit' && req.method === 'POST') {
    if (job.status === 'completed' && job.reconciliation_json) {
      return noStoreJson({
        ok: true,
        previewMode: true,
        job: serializePreviewJob(job),
        reconciliation: job.reconciliation_json,
        committed_chunks: 0,
        remaining_chunks: 0,
      });
    }
    if (
      typeof parsedBody.expected_plan_sha256 === 'string' &&
      job.plan_sha256 &&
      parsedBody.expected_plan_sha256 !== job.plan_sha256
    ) {
      return noStoreError(409, 'PLAN_HASH_MISMATCH', 'expected_plan_sha256 does not match the latest plan.');
    }
    const rawDedupe = job.options_json.dedupe_strategy ?? 'update';
    const dedupeStrategy = (
      rawDedupe === 'skip' || rawDedupe === 'fail' ? rawDedupe : 'update'
    ) as MigrationV2DedupeStrategy;
    const alreadyCommittedChunks = job.chunks.filter((c) => c.status === 'committed');
    const pendingChunks = [...job.chunks]
      .filter((c) => c.status !== 'committed')
      .sort((a, b) => {
        const orderDiff =
          PREVIEW_MIGRATION_ENTITY_ORDER.indexOf(a.entity_type) -
          PREVIEW_MIGRATION_ENTITY_ORDER.indexOf(b.entity_type);
        return orderDiff !== 0 ? orderDiff : a.chunk_index - b.chunk_index;
      });
    const chunkLimit =
      typeof parsedBody.chunk_limit === 'number' && Number.isInteger(parsedBody.chunk_limit) && parsedBody.chunk_limit > 0
        ? parsedBody.chunk_limit
        : pendingChunks.length;
    const selectedChunks = pendingChunks.slice(0, chunkLimit);
    const evaluated = evaluatePreviewMigrationChunks(
      job,
      selectedChunks.length > 0 ? selectedChunks : job.chunks,
      dedupeStrategy,
    );
    if ('error' in evaluated) return evaluated.error;
    if (evaluated.plan.has_blocking_conflicts === true) {
      return noStoreError(
        409,
        'DEDUPE_CONFLICT',
        'Commit aborted because dedupe_strategy is set to fail and duplicate records were found.',
        { dedupe_conflicts: evaluated.plan.dedupe_conflicts },
      );
    }

    const now = new Date().toISOString();
    for (const chunk of selectedChunks) {
      chunk.status = 'committed';
      chunk.committed_at = now;
    }
    const remainingChunks = job.chunks.filter((c) => c.status !== 'committed').length;
    job.status = remainingChunks > 0 ? 'partial' : 'completed';
    if (remainingChunks === 0) job.completed_at = now;
    job.updated_at = now;

    const itemKey = (it: PreviewMigrationItem) =>
      `${it.entity_type}|${it.chunk_index ?? ''}|${it.source_row_number ?? ''}|${it.action}|${it.source_external_id ?? ''}`;
    const mergedItems: PreviewMigrationItem[] = alreadyCommittedChunks.length > 0 ? [...job.items] : [];
    const seenItemKeys = new Set(mergedItems.map(itemKey));
    for (const item of evaluated.items) {
      const k = itemKey(item);
      if (seenItemKeys.has(k)) continue;
      seenItemKeys.add(k);
      mergedItems.push(item);
    }
    job.items = mergedItems;

    const allCommittedChunks = job.chunks.filter((c) => c.status === 'committed');
    const cumulativeEval =
      alreadyCommittedChunks.length > 0 && allCommittedChunks.length > 0
        ? evaluatePreviewMigrationChunks(job, allCommittedChunks, dedupeStrategy)
        : evaluated;
    const finalEval = 'error' in cumulativeEval ? evaluated : cumulativeEval;
    job.suppressed_emails = [
      ...new Set([...(alreadyCommittedChunks.length > 0 ? job.suppressed_emails : []), ...finalEval.suppressedEmails]),
    ].sort();
    job.committed_created = finalEval.createdTotal;
    job.committed_updated = finalEval.updatedTotal;
    const reconciliation = { ...finalEval.reconciliation, status: job.status };
    job.reconciliation_json = reconciliation;

    return noStoreJson({
      ok: true,
      previewMode: true,
      job: serializePreviewJob(job),
      reconciliation,
      committed_chunks: selectedChunks.length,
      remaining_chunks: remainingChunks,
    });
  }

  if (sub === 'reconciliation' && req.method === 'GET') {
    const format = req.nextUrl.searchParams.get('format') ?? 'json';
    if (format === 'csv') {
      const header =
        'entity_type,chunk_index,source_row_number,action,reason_code,source_external_id,record_id,error_message,target_entity_type,target_ref';
      const lines = [header];
      for (const item of job.items) {
        lines.push(
          [
            item.entity_type,
            item.chunk_index === null ? '' : String(item.chunk_index),
            item.source_row_number === null ? '' : String(item.source_row_number),
            item.action,
            item.reason_code ?? '',
            item.source_external_id ?? '',
            item.record_id ?? '',
            item.error_message ?? '',
            '',
            '',
          ]
            .map(neutralizePreviewCsvCell)
            .join(','),
        );
      }
      return new Response(`${lines.join('\n')}\n`, {
        status: 200,
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': `attachment; filename="migration-${job.id}-reconciliation.csv"`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      });
    }
    if (!job.reconciliation_json) {
      return noStoreError(409, 'NOT_PLANNED', 'Run plan or commit before requesting reconciliation.');
    }
    return noStoreJson({
      ok: true,
      previewMode: true,
      reconciliation: { ...job.reconciliation_json, status: job.status },
    });
  }

  if (sub === 'rollback' && req.method === 'POST') {
    const dryRun = Boolean(parsedBody.dry_run);
    const skipModified = Boolean(parsedBody.skip_modified || parsedBody.force_skip_modified);
    const now = new Date().toISOString();
    const nextStatus = skipModified && job.status === 'partial' ? 'partially_rolled_back' : 'rolled_back';
    if (!dryRun) {
      job.status = nextStatus;
      job.rolled_back_at = now;
      job.updated_at = now;
    }
    return noStoreJson({
      ok: true,
      previewMode: true,
      rollback: {
        job_id: job.id,
        status: dryRun ? job.status : nextStatus,
        dry_run: dryRun,
        reverted_created: job.committed_created,
        reverted_updated: job.committed_updated,
        skipped_modified: 0,
        preserved_suppressions_count: job.suppressed_emails.length,
        conflicts: [],
        skipped_conflicts: [],
      },
    });
  }

  if (sub === 'staged-payloads' && req.method === 'DELETE') {
    const now = new Date().toISOString();
    let purgedChunks = 0;
    for (const chunk of job.chunks) {
      if (!chunk.payload_purged_at) {
        chunk.payload_csv = '';
        chunk.payload_purged_at = now;
        purgedChunks += 1;
      }
    }
    job.updated_at = now;
    return noStoreJson({
      ok: true,
      previewMode: true,
      purge: {
        job_id: job.id,
        purged_chunks: purgedChunks,
        total_chunks: job.chunks.length,
        purged_at: now,
        reconciliation_retained: true,
      },
    });
  }

  return null;
}

export function handleRecordsAndImportsPreview(ctx: PreviewRequestContext): Response | null {
  const { req, path, joined, parsedBody, actorId } = ctx;

  if (joined === 'migrations/jobs' || joined.startsWith('migrations/jobs/')) {
    return handleMigrationV2Preview(ctx);
  }

  if (joined === 'metadata' && req.method === 'GET') {
    return NextResponse.json({ ok: true, previewMode: true, ...DEMO_METADATA });
  }

  if (joined === 'tasks' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, task: { ...parsedBody, id: crypto.randomUUID(), status: 'open' } }, { status: 201 });
  }

  if (/^tasks\/[^/]+$/.test(joined) && req.method === 'PATCH') {
    return NextResponse.json({ ok: true, previewMode: true, task: { ...parsedBody, id: path[1] } });
  }

  if (joined === 'activities' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, activity: {
      ...parsedBody, id: crypto.randomUUID(), actor_kind: 'person', actor_id: actorId, occurred_at: new Date().toISOString(),
    } }, { status: 201 });
  }

  const createRecordMatch = joined.match(/^objects\/([a-z0-9_]+)\/records$/);

  if (createRecordMatch && req.method === 'POST') {
    const slug = createRecordMatch[1]!;
    const now = new Date().toISOString();
    const record: Record<string, unknown> = {
      id: `preview-${slug}-${Date.now()}`,
      created_at: now,
      updated_at: now,
      owner_id: 'operator',
      ...parsedBody,
    };
    return NextResponse.json({ ok: true, previewMode: true, record }, { status: 201 });
  }

  if (joined === 'nl-filter' && req.method === 'POST') {
    const slug = String(parsedBody.object_slug ?? 'deal');
    const obj = DEMO_METADATA.objects.find((o) => o.slug === slug);
    const compiled = parseNaturalLanguageFilter(slug, String(parsedBody.query ?? ''), {
      customFields: (obj?.fields as Array<{ slug: string; label: string; field_type: string }>) ?? [],
    });
    return NextResponse.json({ ok: true, previewMode: true, ...compiled });
  }

  const queryMatch = joined.match(/^objects\/([a-z0-9_]+)\/query$/);

  if (queryMatch && req.method === 'POST') {
    const slug = queryMatch[1]!;
    const base =
      slug === 'company'
        ? DEMO_COMPANIES
        : slug === 'person'
          ? DEMO_PEOPLE
          : slug === 'deal'
            ? DEMO_DEALS
            : DEMO_CUSTOM_CONTRACTS;
    const rows = evalPreviewFilter(base, (parsedBody.filter as Record<string, unknown> | null) ?? null);
    return NextResponse.json({ ok: true, previewMode: true, rows, nextCursor: null });
  }

  const exportCsvMatch = joined.match(/^objects\/([a-z0-9_]+)\/export\.csv$/);

  if (exportCsvMatch && req.method === 'POST') {
    const slug = exportCsvMatch[1]!;
    const base: Array<Record<string, unknown>> =
      slug === 'company'
        ? DEMO_COMPANIES
        : slug === 'person'
          ? DEMO_PEOPLE
          : slug === 'deal'
            ? DEMO_DEALS
            : DEMO_CUSTOM_CONTRACTS;
    const objMeta = DEMO_METADATA.objects.find((o) => o.slug === slug);
    const customFields = (objMeta?.fields as Array<{ slug: string; label: string; field_type: string }> | undefined) ?? [];

    const filterParts: Array<Record<string, unknown>> = [];
    if (parsedBody.filter && typeof parsedBody.filter === 'object') {
      filterParts.push(parsedBody.filter as Record<string, unknown>);
    }
    const rawSearch = typeof parsedBody.search === 'string' ? parsedBody.search.trim() : '';
    let sortSpec =
      parsedBody.sort && typeof parsedBody.sort === 'object'
        ? (parsedBody.sort as { field?: string; dir?: 'asc' | 'desc' })
        : null;
    if (rawSearch) {
      const compiled = parseNaturalLanguageFilter(slug, rawSearch, { customFields });
      if (compiled.filter) filterParts.push(compiled.filter as unknown as Record<string, unknown>);
      if (!sortSpec && compiled.sort) sortSpec = compiled.sort;
    }
    const effectiveFilter =
      filterParts.length === 0
        ? null
        : filterParts.length === 1
          ? filterParts[0]!
          : { op: 'and', children: filterParts };

    let matched = effectiveFilter
      ? base.filter((row) => evaluateRecordAgainstAst(row, effectiveFilter as Parameters<typeof evaluateRecordAgainstAst>[1]))
      : [...base];

    if (sortSpec?.field) {
      const field = sortSpec.field;
      const dir = sortSpec.dir === 'asc' ? 1 : -1;
      matched = [...matched].sort((a, b) => {
        const av = a[field] ?? (a.values_json as Record<string, unknown> | undefined)?.[field];
        const bv = b[field] ?? (b.values_json as Record<string, unknown> | undefined)?.[field];
        if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
        return String(av ?? '').localeCompare(String(bv ?? '')) * dir;
      });
    }

    const rawMaxRows = Number(parsedBody.max_rows ?? 10_000);
    const maxRows = Number.isInteger(rawMaxRows) && rawMaxRows >= 1 ? Math.min(rawMaxRows, 50_000) : 10_000;
    const truncated = matched.length > maxRows;
    const exportedRows = matched.slice(0, maxRows);

    const defaultCols: DirectoryCsvColumn[] =
      slug === 'company'
        ? [
            { key: 'id', label: 'id' },
            { key: 'name', label: 'name' },
            { key: 'domain_norm', label: 'domain_norm' },
            { key: 'industry', label: 'industry' },
            { key: 'arr_cents', label: 'arr_cents', money: true },
            { key: 'lifecycle_stage', label: 'lifecycle_stage' },
            { key: 'owner_id', label: 'owner_id' },
          ]
        : slug === 'person'
          ? [
              { key: 'id', label: 'id' },
              { key: 'first_name', label: 'first_name' },
              { key: 'last_name', label: 'last_name' },
              { key: 'primary_email_norm', label: 'primary_email_norm' },
              { key: 'title', label: 'title' },
              { key: 'owner_id', label: 'owner_id' },
            ]
          : slug === 'deal'
            ? [
                { key: 'id', label: 'id' },
                { key: 'title', label: 'title' },
                { key: 'stage_slug', label: 'stage_slug' },
                { key: 'status', label: 'status' },
                { key: 'amount_cents', label: 'amount_cents', money: true },
                { key: 'close_date', label: 'close_date' },
                { key: 'owner_id', label: 'owner_id' },
              ]
            : [
                { key: 'id', label: 'id' },
                { key: 'display_name', label: 'display_name' },
                ...customFields.map((f) => ({
                  key: `custom:${f.slug}`,
                  label: f.slug,
                  money: f.field_type === 'money',
                })),
                { key: 'owner_id', label: 'owner_id' },
              ];

    const cols: DirectoryCsvColumn[] = Array.isArray(parsedBody.columns) && parsedBody.columns.length > 0
      ? (parsedBody.columns as Array<string | { key: string; label?: string; money?: boolean }>).map((item) =>
          typeof item === 'string'
            ? { key: item, label: item, money: item.endsWith('_cents') }
            : { key: item.key, label: item.label ?? item.key, money: item.money ?? item.key.endsWith('_cents') },
        )
      : defaultCols;

    const csvText = buildFilteredDirectoryCsv(slug, exportedRows, cols, {
      bom: parsedBody.bom === true,
    });
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(csvText));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${slug}-export.csv"`,
        'x-export-truncated': truncated ? 'true' : 'false',
        'x-export-row-count': String(exportedRows.length),
        'x-export-limit-rows': String(maxRows),
        'x-export-limit-bytes': String(25 * 1024 * 1024),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  if (joined === 'import/migrate' && req.method === 'POST') {
    const allowedSources = new Set(['salesforce', 'hubspot', 'folk', 'attio', 'apollo']);
    const rawSource = String(parsedBody.source ?? '');
    if (!allowedSources.has(rawSource)) {
      return previewError(400, 'INVALID_SOURCE', `Unsupported migration source "${rawSource}"`);
    }
    const rawNumberFormat =
      parsedBody.number_format === undefined || parsedBody.number_format === null || parsedBody.number_format === ''
        ? 'auto'
        : String(parsedBody.number_format);
    if (rawNumberFormat !== 'auto' && rawNumberFormat !== 'us' && rawNumberFormat !== 'eu') {
      return previewError(400, 'INVALID_NUMBER_FORMAT', `Unsupported number_format "${rawNumberFormat}"`);
    }
    const rawDateFormat =
      parsedBody.date_format === undefined || parsedBody.date_format === null || parsedBody.date_format === ''
        ? 'auto'
        : String(parsedBody.date_format);
    if (rawDateFormat !== 'auto' && rawDateFormat !== 'iso' && rawDateFormat !== 'mdy' && rawDateFormat !== 'dmy') {
      return previewError(400, 'INVALID_DATE_FORMAT', `Unsupported date_format "${rawDateFormat}"`);
    }
    const source = rawSource as Parameters<typeof parseIncumbentCrmExport>[0];
    const numberFormat = rawNumberFormat as 'auto' | 'us' | 'eu';
    const dateFormat = rawDateFormat as 'auto' | 'iso' | 'mdy' | 'dmy';
    const defaultPipelineSlug =
      typeof parsedBody.default_pipeline_slug === 'string' && parsedBody.default_pipeline_slug.trim()
        ? parsedBody.default_pipeline_slug.trim()
        : undefined;
    let parsedMigration: ReturnType<typeof parseIncumbentCrmExport>;
    try {
      parsedMigration = parseIncumbentCrmExport(
        source,
        {
          companiesCsv: String(parsedBody.companies_csv ?? ''),
          peopleCsv: String(parsedBody.people_csv ?? ''),
          dealsCsv: String(parsedBody.deals_csv ?? ''),
        },
        { numberFormat, dateFormat, defaultPipelineSlug },
      );
    } catch (err) {
      if (err instanceof CsvMalformedError) {
        return previewError(422, 'MALFORMED_CSV', err.message);
      }
      throw err;
    }
    const {
      companies,
      people,
      deals,
      listAssignments,
      won_revenue_by_quarter,
      unattributed_won_cents,
      conflicts,
      warnings,
    } = parsedMigration;

    const existingCompanyDomains = new Set(
      DEMO_COMPANIES.map((c) => String(c.domain_norm ?? '').trim().toLowerCase()).filter(Boolean),
    );
    const existingCompanyNames = new Set(
      DEMO_COMPANIES.map((c) => String(c.name ?? '').trim().toLowerCase()).filter(Boolean),
    );
    const existingPersonEmails = new Set(
      DEMO_PEOPLE.map((p) => String(p.primary_email_norm ?? '').trim().toLowerCase()).filter(Boolean),
    );
    const existingDealTitles = new Set(
      DEMO_DEALS.map((d) => String(d.title ?? '').trim().toLowerCase()).filter(Boolean),
    );

    let companiesCreate = 0;
    let companiesUpdate = 0;
    for (const c of companies) {
      const dom = String(c.domain_norm ?? '').trim().toLowerCase();
      const name = String(c.name ?? '').trim().toLowerCase();
      if ((dom && existingCompanyDomains.has(dom)) || (!dom && name && existingCompanyNames.has(name))) {
        companiesUpdate += 1;
      } else {
        companiesCreate += 1;
      }
    }

    let peopleCreate = 0;
    let peopleUpdate = 0;
    let suppressedContacts = 0;
    for (const p of people) {
      const email = String(p.primary_email_norm ?? '').trim().toLowerCase();
      if (email && existingPersonEmails.has(email)) {
        peopleUpdate += 1;
      } else {
        peopleCreate += 1;
      }
      if (p.consent_state === 'withdrawn') {
        suppressedContacts += 1;
      }
    }

    let dealsCreate = 0;
    let dealsUpdate = 0;
    const totalDealAmountByCurrency: Record<string, number> = {};
    for (const d of deals) {
      const title = String(d.title ?? '').trim().toLowerCase();
      if (title && existingDealTitles.has(title)) {
        dealsUpdate += 1;
      } else {
        dealsCreate += 1;
      }
      const ccy = typeof d.currency === 'string' && d.currency.trim() ? d.currency.trim().toUpperCase() : 'USD';
      const cents =
        typeof d.amount_cents === 'number' && Number.isFinite(d.amount_cents) ? Math.round(d.amount_cents) : 0;
      totalDealAmountByCurrency[ccy] = (totalDealAmountByCurrency[ccy] ?? 0) + cents;
    }

    const plannedListSlugs = new Set<string>();
    const plannedMemberships = new Set<string>();
    for (const assign of listAssignments) {
      plannedListSlugs.add(assign.listSlug);
      plannedMemberships.add(`${assign.listSlug}:${assign.email.toLowerCase()}`);
    }

    const dryRun = Boolean(parsedBody.dry_run);
    const wouldCreate = { companies: companiesCreate, people: peopleCreate, deals: dealsCreate };
    const wouldUpdate = { companies: companiesUpdate, people: peopleUpdate, deals: dealsUpdate };
    const importBatchId = `mig_preview_${crypto.randomUUID().slice(0, 8)}`;

    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        source,
        dry_run: dryRun,
        import_batch_id: importBatchId,
        imported: dryRun
          ? { companies: 0, people: 0, deals: 0, lists: 0, listEntries: 0 }
          : {
              companies: companies.length,
              people: people.length,
              deals: deals.length,
              lists: plannedListSlugs.size,
              listEntries: plannedMemberships.size,
            },
        would_create: wouldCreate,
        would_update: wouldUpdate,
        ...(dryRun
          ? {
              lists_planned: plannedListSlugs.size,
              list_memberships_planned: plannedMemberships.size,
            }
          : { created: wouldCreate, updated: wouldUpdate }),
        conflicts,
        suppressed_contacts: suppressedContacts,
        total_deal_amount_by_currency: totalDealAmountByCurrency,
        won_revenue_by_quarter,
        unattributed_won_cents,
        warnings,
      },
      { status: dryRun ? 200 : 201 },
    );
  }

  if (joined === 'bulk/csv/manifests' && req.method === 'GET') {
    return NextResponse.json({ ok: true, previewMode: true, manifests: [] });
  }

  if ((joined === 'bulk/csv' || joined === 'bulk/csv/chunked') && req.method === 'POST') {
    const slug = String(parsedBody.object_slug ?? 'company');
    const uniqueField = String(parsedBody.unique_field ?? (slug === 'deal' ? 'none' : 'domain_norm'));
    const csv = parseCsvRecords(String(parsedBody.csv_text ?? ''), slug);
    if (csv.fatalError) {
      return previewError(422, 'MALFORMED_CSV', csv.fatalError.message);
    }
    const csvEscape = (v: string) =>
      /[",\r\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v;
    const widthErrors = csv.errors.filter((err) => err.code === 'INCONSISTENT_ROW_WIDTH');
    const parseErrorsByRow = new Map<number, string[]>();
    for (const err of csv.errors) {
      if (err.code === 'INCONSISTENT_ROW_WIDTH') continue;
      const list = parseErrorsByRow.get(err.rowIndex) ?? [];
      list.push(err.message);
      parseErrorsByRow.set(err.rowIndex, list);
    }
    const totalRows = csv.rawRowCount + widthErrors.length;
    const resolveKey = (row: Record<string, unknown>): string => {
      const cf =
        row.custom_fields && typeof row.custom_fields === 'object' && !Array.isArray(row.custom_fields)
          ? (row.custom_fields as Record<string, unknown>)
          : undefined;
      if (uniqueField === 'none') {
        return slug === 'deal' ? String(row.title ?? '').trim() : String(row.name ?? row.title ?? '').trim();
      }
      if (uniqueField === 'domain') return String(row.domain_norm ?? row.domain ?? '').trim();
      if (uniqueField === 'email') return String(row.primary_email_norm ?? row.email ?? '').trim();
      if (uniqueField === 'external_id') return String(row.external_id ?? cf?.external_id ?? '').trim();
      return String(row[uniqueField] ?? cf?.[uniqueField] ?? '').trim();
    };
    const validateRow = (row: Record<string, unknown>): { key: string; reason: string } => {
      const cf =
        row.custom_fields && typeof row.custom_fields === 'object' && !Array.isArray(row.custom_fields)
          ? (row.custom_fields as Record<string, unknown>)
          : undefined;
      const key = resolveKey(row);
      if (uniqueField === 'none') {
        if (slug === 'deal') {
          return { key, reason: !String(row.title ?? '').trim() ? 'Missing deal title' : '' };
        }
        if (slug === 'company') {
          const hasIdentity = Boolean(
            String(row.name ?? '').trim() ||
              String(row.domain_norm ?? row.domain ?? '').trim() ||
              String(row.external_id ?? cf?.external_id ?? '').trim(),
          );
          return { key, reason: hasIdentity ? '' : 'Missing company name' };
        }
        return { key, reason: '' };
      }
      if (!key) return { key, reason: 'Missing key' };
      if (slug === 'company') {
        const hasIdentity = Boolean(
          String(row.name ?? '').trim() ||
            String(row.domain_norm ?? row.domain ?? '').trim() ||
            String(row.external_id ?? cf?.external_id ?? '').trim(),
        );
        return { key, reason: hasIdentity ? '' : 'Missing company name' };
      }
      if (slug === 'person' && (uniqueField === 'primary_email_norm' || uniqueField === 'email') && !key.includes('@')) {
        return { key, reason: 'Invalid email' };
      }
      return { key, reason: '' };
    };

    if (joined === 'bulk/csv/chunked') {
      const errorLines = ['row_index,unique_value,error'];
      for (const err of widthErrors) {
        errorLines.push(`${err.line ?? err.rowIndex + 1},,${csvEscape(err.message)}`);
      }
      let validRowFailures = 0;
      csv.rows.forEach((row, index) => {
        const parseErrs = parseErrorsByRow.get(index);
        if (parseErrs && parseErrs.length > 0) {
          validRowFailures += 1;
          errorLines.push(`${index + 1},${csvEscape(resolveKey(row))},${csvEscape(parseErrs.join('; '))}`);
          return;
        }
        const { key, reason } = validateRow(row);
        if (reason) {
          validRowFailures += 1;
          errorLines.push(`${index + 1},${csvEscape(key)},${csvEscape(reason)}`);
        }
      });
      const failedRows = widthErrors.length + validRowFailures;
      return NextResponse.json({
        ok: true,
        previewMode: true,
        totalRows,
        processedRows: csv.rows.length - validRowFailures,
        failedRows,
        errorCsv: errorLines.join('\n'),
        warnings: csv.warnings,
      });
    }
    const dryRun = Boolean(parsedBody.dry_run ?? true);
    if (!dryRun && csv.errors.length > 0) {
      return previewError(422, 'INVALID_CSV_VALUE', csv.errors[0]!.message);
    }
    const widthPreview = widthErrors.map((err) => ({
      rowIndex: err.rowIndex,
      line: err.line,
      key: null,
      disposition: 'invalid' as const,
      reason: err.message,
    }));
    const rowPreview = csv.rows.map((r, i) => {
      const parseErrs = parseErrorsByRow.get(i);
      if (parseErrs && parseErrs.length > 0) {
        return {
          rowIndex: i,
          key: resolveKey(r) || null,
          disposition: 'invalid' as const,
          reason: parseErrs.join('; '),
        };
      }
      const { key, reason } = validateRow(r);
      return {
        rowIndex: i,
        key: key || null,
        disposition: reason ? ('invalid' as const) : ('create' as const),
        reason: reason || undefined,
      };
    });
    const preview = [...widthPreview, ...rowPreview];
    const creates = preview.filter((p) => p.disposition === 'create').length;
    const invalid = preview.filter((p) => p.disposition === 'invalid').length;
    return NextResponse.json({
      ok: true,
      previewMode: true,
      dryRun,
      headers: csv.headers,
      warnings: csv.warnings,
      errors: csv.errors,
      totalRows,
      creates,
      exactUpdates: 0,
      possibleDuplicates: 0,
      invalid,
      preview,
      job: !dryRun ? { id: 'preview-job', status: 'completed', processed_rows: creates, failed_rows: invalid } : undefined,
    });
  }

  if (joined === 'search/hybrid' && req.method === 'POST') {
    const q = String(parsedBody.query ?? '').trim().toLowerCase();
    const limit = Math.min(Number(parsedBody.limit ?? 8), 20);
    const hits: Array<Record<string, unknown>> = [];
    for (const d of DEMO_DEALS) {
      const hay = `${String(d.title)} ${String(d.stage_slug)} ${String(d.company_name ?? '')}`.toLowerCase();
      if (!q || hay.includes(q)) {
        hits.push({
          object_slug: 'deal',
          record_id: String(d.id),
          href: `/records/deal/${String(d.id)}`,
          title: String(d.title),
          subtitle: `${String(d.company_name ?? 'Deal')} · ${String(d.stage_slug)}`,
          snippet: String(d.title),
          rrf_score: 0.032,
          match_signals: ['fts', 'semantic'],
        });
      }
    }
    for (const c of DEMO_COMPANIES) {
      const hay = `${String(c.name)} ${String(c.domain_norm ?? '')} ${String(c.industry ?? '')}`.toLowerCase();
      if (!q || hay.includes(q)) {
        hits.push({
          object_slug: 'company',
          record_id: String(c.id),
          href: `/records/company/${String(c.id)}`,
          title: String(c.name),
          subtitle: `${String(c.domain_norm ?? '')} · ${String(c.industry ?? '')}`,
          snippet: String(c.name),
          rrf_score: 0.028,
          match_signals: ['trigram', 'semantic'],
        });
      }
    }
    for (const p of DEMO_PEOPLE) {
      const name = `${String(p.first_name ?? '')} ${String(p.last_name ?? '')}`.trim();
      const email = String(p.primary_email_norm ?? '');
      const hay = `${name} ${email} ${String(p.title ?? '')}`.toLowerCase();
      if (!q || hay.includes(q)) {
        hits.push({
          object_slug: 'person',
          record_id: String(p.id),
          href: `/records/person/${String(p.id)}`,
          title: name || email,
          subtitle: `${String(p.title ?? 'Contact')} · ${email}`,
          snippet: name,
          rrf_score: 0.024,
          match_signals: ['trigram'],
        });
      }
    }
    return NextResponse.json({
      ok: true,
      previewMode: true,
      query: q,
      expandedTerms: q ? q.split(/\s+/).slice(0, 5) : [],
      totalCandidates: hits.length,
      hits: hits.slice(0, limit),
    });
  }

  const patchRecordMatch = joined.match(/^objects\/([a-z0-9_]+)\/records\/([^/]+)$/);

  if (patchRecordMatch && req.method === 'PATCH') {
    const slug = patchRecordMatch[1]!;
    const recId = patchRecordMatch[2]!;
    if (slug === 'deal' && String(parsedBody.stage_slug ?? '') === 'negotiation') {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: 'APPROVAL_REQUIRED',
            message: "Transition into stage 'negotiation' requires a verified approval",
            details: { stage_slug: 'negotiation', requires_approval: true },
          },
        },
        { status: 403 },
      );
    }
    const pool =
      slug === 'deal'
        ? DEMO_DEALS
        : slug === 'company'
          ? DEMO_COMPANIES
          : slug === 'person'
            ? DEMO_PEOPLE
            : DEMO_CUSTOM_CONTRACTS;
    const existing = pool.find((r) => String(r.id) === recId);
    if (!existing) return NextResponse.json({ ok: false, error: { message: 'Record unavailable.' } }, { status: 404 });
    return NextResponse.json({ ok: true, previewMode: true, record: { ...existing, ...parsedBody } });
  }

  if (patchRecordMatch && req.method === 'DELETE') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      archived: {
        id: patchRecordMatch[2]!,
        object_slug: patchRecordMatch[1]!,
        archived_at: new Date().toISOString(),
      },
    });
  }

  if (joined === 'records/links' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        link: {
          id: `preview-link-${Date.now()}`,
          ...parsedBody,
          created_at: new Date().toISOString(),
        },
      },
      { status: 201 },
    );
  }

  const deleteLinkMatch = joined.match(/^records\/links\/([^/]+)$/);

  if (deleteLinkMatch && req.method === 'DELETE') {
    return NextResponse.json({ ok: true, previewMode: true, id: deleteLinkMatch[1]!, deleted: true });
  }

  const demoContextMatch = joined.match(/^objects\/([^/]+)\/records\/([^/]+)\/context$/);

  if (req.method === 'GET' && demoContextMatch) {
    const result = getDemoRecordContext(demoContextMatch[1]!, demoContextMatch[2]!);
    if (result) return NextResponse.json({ok:true, previewMode:true, ...result});
    return NextResponse.json({ok:false, error:{code:'NOT_FOUND',message:'Could not find this record.'}},{status:404});
  }

  if (joined === 'views' && req.method === 'GET') {
    const objSlug = req.nextUrl.searchParams.get('object_slug');
    const views = (DEMO_METADATA.views ?? []).filter((v) => !objSlug || v.object_slug === objSlug);
    return NextResponse.json({ ok: true, previewMode: true, views });
  }

  if (joined === 'views' && req.method === 'POST') {
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        view: {
          id: `preview-view-${Date.now()}`,
          slug: String(parsedBody.slug ?? 'saved_view'),
          name: String(parsedBody.name ?? 'Saved View'),
          object_slug: String(parsedBody.object_slug ?? 'deal'),
          view_type: String(parsedBody.view_type ?? 'table'),
          filter_ast_json: parsedBody.filter_ast ?? null,
          sort_json: parsedBody.sort ?? null,
          visibility: String(parsedBody.visibility ?? 'workspace'),
        },
      },
      { status: 201 },
    );
  }

  if (/^views\/[^/]+\/columns$/.test(joined) && req.method === 'PUT') {
    return NextResponse.json({ ok: true, previewMode: true, slug: path[1], columns_config: parsedBody });
  }

  const deleteViewMatch = joined.match(/^views\/([^/]+)$/);

  if (deleteViewMatch && req.method === 'DELETE') {
    return NextResponse.json({ ok: true, previewMode: true, slug: deleteViewMatch[1], deleted: true });
  }

  const enrichMatch = joined.match(/^objects\/([a-z0-9_]+)\/records\/([^/]+)\/enrich$/);

  if (enrichMatch && req.method === 'POST') {
    const slug = enrichMatch[1]!;
    return NextResponse.json({
      ok: true,
      previewMode: true,
      enrichment: {
        industry: slug === 'company' ? 'Specialty Food & Beverage' : undefined,
        title: slug === 'person' ? 'VP of Commercial Operations' : undefined,
      },
      applied: true,
    });
  }

  if (
    (joined === 'enrichment/apollo/search' || joined === 'enrichment/apollo/enrich') &&
    req.method === 'POST'
  ) {
    const PREVIEW_APOLLO_PROSPECTS = [
    {
      person_id: '01944444-2000-7000-8000-000000000901',
      apollo_id: 'ap_preview_soren',
      first_name: 'Soren',
      last_name: null,
      last_name_obfuscated: 'Kj***',
      resolved_last_name: 'Kjeldsen',
      full_name: 'Soren Kj***',
      title: 'VP of Operations',
      email: null,
      resolved_email: 'soren@fjordcold.example',
      email_status: 'verified',
      has_email: true,
      has_phone: true,
      enrichment_required: true,
      linkedin_url: 'https://www.linkedin.com/in/soren-kjeldsen',
      hq_region: 'Seattle, WA, United States',
      phone: null,
      seniority: 'vp',
      suppressed: false,
      duplicate: false,
      unresolved: false,
      company: {
        name: 'Fjord Cold Chain',
        domain: 'fjordcold.example',
        industry: 'Logistics & Cold Chain',
        employee_count: 140,
        employee_band: '51,200',
        linkedin_url: null,
        logo_url: null,
      },
    },
    {
      person_id: '01944444-2000-7000-8000-000000000902',
      apollo_id: 'ap_preview_priya',
      first_name: 'Priya',
      last_name: null,
      last_name_obfuscated: 'Na***',
      resolved_last_name: 'Nair',
      full_name: 'Priya Na***',
      title: 'Head of Wholesale',
      email: null,
      resolved_email: 'priya@example.com',
      email_status: 'verified',
      has_email: true,
      has_phone: false,
      enrichment_required: true,
      linkedin_url: 'https://www.linkedin.com/in/priya-nair',
      hq_region: 'Portland, OR, United States',
      phone: null,
      seniority: 'head',
      suppressed: false,
      duplicate: false,
      unresolved: false,
      company: {
        name: 'Northstar Roasters',
        domain: 'example.com',
        industry: 'Specialty Beverage',
        employee_count: 85,
        employee_band: '51,200',
        linkedin_url: null,
        logo_url: null,
      },
    },
    {
      person_id: '01944444-2000-7000-8000-000000000903',
      apollo_id: 'ap_preview_withdrawn',
      first_name: 'Morgan',
      last_name: null,
      last_name_obfuscated: 'Re***',
      resolved_last_name: 'Reed',
      full_name: 'Morgan Re***',
      title: 'Director of Supply Chain',
      email: null,
      resolved_email: 'morgan@harborline.io',
      email_status: 'verified',
      has_email: true,
      has_phone: false,
      enrichment_required: true,
      linkedin_url: null,
      hq_region: 'San Francisco, CA, United States',
      phone: null,
      seniority: 'director',
      suppressed: true,
      duplicate: false,
      unresolved: false,
      company: {
        name: 'Harborline Hospitality',
        domain: 'harborline.io',
        industry: 'Hospitality',
        employee_count: 320,
        employee_band: '201,500',
        linkedin_url: null,
        logo_url: null,
      },
    },
    {
      person_id: '01944444-2000-7000-8000-000000000904',
      apollo_id: 'ap_preview_already',
      first_name: 'Devon',
      last_name: 'Patel',
      last_name_obfuscated: null,
      resolved_last_name: 'Patel',
      full_name: 'Devon Patel',
      title: 'Director of Merchandising',
      email: 'devon@pacificcraft.co',
      resolved_email: 'devon@pacificcraft.co',
      email_status: 'verified',
      has_email: true,
      has_phone: false,
      enrichment_required: false,
      linkedin_url: null,
      hq_region: 'Seattle, WA, United States',
      phone: null,
      seniority: 'director',
      suppressed: false,
      duplicate: false,
      unresolved: false,
      company: {
        name: 'Pacific Craft Grocers',
        domain: 'pacificcraft.co',
        industry: 'Regional Retail',
        employee_count: 420,
        employee_band: '201,500',
        linkedin_url: null,
        logo_url: null,
      },
    },
  ] as const;

  if (joined === 'enrichment/apollo/search' && req.method === 'POST') {
    const keywords = typeof parsedBody.q_keywords === 'string' ? parsedBody.q_keywords.trim().toLowerCase() : '';
    const titles = Array.isArray(parsedBody.person_titles)
      ? parsedBody.person_titles.map((v) => String(v).trim().toLowerCase()).filter(Boolean)
      : [];
    const domains = Array.isArray(parsedBody.q_organization_domains)
      ? parsedBody.q_organization_domains.map((v) => String(v).trim().toLowerCase()).filter(Boolean)
      : [];
    const locations = Array.isArray(parsedBody.person_locations)
      ? parsedBody.person_locations.map((v) => String(v).trim().toLowerCase()).filter(Boolean)
      : [];
    const seniorities = Array.isArray(parsedBody.person_seniorities)
      ? parsedBody.person_seniorities.map((v) => String(v).trim().toLowerCase()).filter(Boolean)
      : [];
    const empRanges = Array.isArray(parsedBody.organization_num_employees_ranges)
      ? parsedBody.organization_num_employees_ranges.map((v) => String(v).trim().toLowerCase()).filter(Boolean)
      : [];

    const matchesPreviewLocation = (hqRegion: string, loc: string): boolean => {
      const regionSegments = hqRegion
        .toLowerCase()
        .split(',')
        .map((segment) => segment.trim())
        .filter(Boolean);
      const locSegments = loc
        .split(',')
        .map((segment) => segment.trim())
        .filter(Boolean);
      if (locSegments.length === 0) return false;
      return locSegments.every((part) =>
        regionSegments.some(
          (segment) =>
            segment === part ||
            segment.startsWith(part) ||
            (part.length >= 3 && segment.includes(part)),
        ),
      );
    };

    const matched = PREVIEW_APOLLO_PROSPECTS.filter((p) => {
      const hay = `${p.first_name} ${p.title} ${p.hq_region} ${p.company.name} ${p.company.domain} ${p.company.industry}`.toLowerCase();
      if (keywords && !hay.includes(keywords)) return false;
      if (titles.length > 0 && !titles.some((t) => p.title.toLowerCase().includes(t))) return false;
      if (domains.length > 0 && !domains.some((d) => p.company.domain.toLowerCase().includes(d))) return false;
      if (locations.length > 0 && !locations.some((loc) => matchesPreviewLocation(p.hq_region, loc))) return false;
      if (seniorities.length > 0 && !seniorities.includes(p.seniority)) return false;
      if (empRanges.length > 0 && !empRanges.includes(p.company.employee_band)) return false;
      return true;
    });

    const page = Math.max(1, Math.min(100, Math.round(Number(parsedBody.page ?? 1) || 1)));
    const perPage = Math.max(1, Math.min(50, Math.round(Number(parsedBody.per_page ?? 20) || 20)));
    const offset = (page - 1) * perPage;
    const pageRows = matched.slice(offset, offset + perPage);
    const prospects = pageRows.map((p) => ({
      apollo_id: p.apollo_id,
      first_name: p.first_name,
      last_name: p.last_name,
      last_name_obfuscated: p.last_name_obfuscated,
      full_name: p.full_name,
      title: p.title,
      email: p.email,
      email_status: p.email_status,
      has_email: p.has_email,
      has_phone: p.has_phone,
      enrichment_required: p.enrichment_required,
      linkedin_url: p.linkedin_url,
      hq_region: p.hq_region,
      phone: p.phone,
      company: p.company,
    }));

    const selectedSet = Array.isArray(parsedBody.selected_apollo_ids)
      ? new Set(parsedBody.selected_apollo_ids.map((id) => String(id).trim()).filter(Boolean))
      : null;
    const selectedRows = selectedSet
      ? pageRows.filter((p) => selectedSet.has(p.apollo_id))
      : pageRows;

    const imported =
      parsedBody.import_to_crm === true
        ? {
            companies: new Set(selectedRows.map((p) => p.company.domain)).size,
            people: selectedRows.filter((p) => !p.suppressed).length,
            updated: 0,
            enrichment_required: selectedRows.filter((p) => !p.suppressed && p.enrichment_required).length,
            duplicates: 0,
            suppressed: selectedRows.filter((p) => p.suppressed).length,
            person_ids: selectedRows.filter((p) => !p.suppressed).map((p) => p.person_id),
          }
        : undefined;

    return NextResponse.json({
      ok: true,
      previewMode: true,
      prospects,
      pagination: {
        page,
        per_page: perPage,
        total_entries: matched.length,
        total_pages: matched.length > 0 ? Math.ceil(matched.length / perPage) : 0,
      },
      ...(imported ? { imported } : {}),
      credits_estimated_to_enrich: imported
        ? imported.enrichment_required
        : selectedRows.filter((p) => p.enrichment_required).length,
    });
  }

  if (joined === 'enrichment/apollo/enrich' && req.method === 'POST') {
    if (parsedBody.reveal_phone_number === true) {
      return previewError(
        422,
        'APOLLO_PHONE_REVEAL_UNSUPPORTED',
        'Apollo phone number reveals require an asynchronous HTTPS webhook receiver (webhook_url), which is not yet configured for this endpoint. Retry with reveal_phone_number: false.',
      );
    }

    const personIds = Array.isArray(parsedBody.person_ids)
      ? [...new Set(parsedBody.person_ids.map((v) => String(v).trim()).filter(Boolean))]
      : [];
    const apolloIds = Array.isArray(parsedBody.apollo_ids)
      ? [...new Set(parsedBody.apollo_ids.map((v) => String(v).trim()).filter(Boolean))]
      : [];
    const totalRequested = personIds.length + apolloIds.length;
    if (totalRequested === 0) {
      return previewError(422, 'INVALID_REQUEST', 'Provide at least one person_id or apollo_id to enrich');
    }
    if (totalRequested > 50) {
      return previewError(422, 'INVALID_REQUEST', 'At most 50 targets (person_ids + apollo_ids) may be enriched per request');
    }

    const matched = PREVIEW_APOLLO_PROSPECTS.filter(
      (p) => personIds.includes(p.person_id) || apolloIds.includes(p.apollo_id),
    );
    const matchedPersonIds = new Set<string>(matched.map((p) => p.person_id));
    const matchedApolloIds = new Set<string>(matched.map((p) => p.apollo_id));
    const unmatchedCount =
      personIds.filter((id) => !matchedPersonIds.has(id)).length +
      apolloIds.filter((id) => !matchedApolloIds.has(id)).length;

    const suppressedRows = matched.filter((p) => p.suppressed);
    const alreadyEnrichedRows = matched.filter((p) => !p.suppressed && !p.enrichment_required);
    const eligibleRows = matched.filter((p) => !p.suppressed && p.enrichment_required);
    const estimatedCredits = eligibleRows.length;

    if (parsedBody.confirm_credit_spend !== true) {
      return NextResponse.json({
        ok: true,
        previewMode: true,
        confirmation_required: true,
        estimated_credits: estimatedCredits,
        target_count: eligibleRows.length,
        skipped_suppressed: suppressedRows.length,
        skipped_already_enriched: alreadyEnrichedRows.length,
        unresolved_targets: unmatchedCount,
        targets: eligibleRows.map((row) => ({
          person_id: row.person_id,
          apollo_id: row.apollo_id,
          first_name: row.first_name,
          last_name: row.last_name,
          last_name_obfuscated: row.last_name_obfuscated,
          title: row.title,
          company_name: row.company.name,
          company_domain: row.company.domain,
          has_email: row.has_email,
          has_phone: row.has_phone,
          needs_email: true,
          needs_phone: false,
          estimated_credits: 1,
        })),
      });
    }

    const people = [
      ...suppressedRows.map((row) => ({
        person_id: row.person_id,
        apollo_id: row.apollo_id,
        status: 'suppressed',
        email: row.email,
        phone: null,
      })),
      ...eligibleRows.map((row) => ({
        person_id: row.person_id,
        apollo_id: row.apollo_id,
        status: 'enriched',
        email: row.resolved_email,
        phone: null,
      })),
    ];

    return NextResponse.json({
      ok: true,
      previewMode: true,
      confirmation_required: false,
      credits_estimated: estimatedCredits,
      credits_consumed: eligibleRows.length,
      enriched: eligibleRows.length,
      updated: eligibleRows.length,
      unresolved: unmatchedCount,
      duplicates: 0,
      suppressed: suppressedRows.length,
      duplicate_conflicts: [],
      people,
    });
  }
  }

  const uploadDocMatch = joined.match(/^objects\/([a-z0-9_]+)\/records\/([^/]+)\/documents\/upload$/);

  if (uploadDocMatch && req.method === 'POST') {
    const id = `doc-prev-${Date.now()}`;
    return NextResponse.json(
      {
        ok: true,
        previewMode: true,
        document: {
          id,
          title: String(parsedBody.title ?? 'Uploaded Document'),
          doc_kind: String(parsedBody.doc_kind ?? 'other'),
          storage_ref: `blob:${id}`,
          filename: String(parsedBody.filename ?? 'document.pdf'),
          content_type: String(parsedBody.content_type ?? 'application/pdf'),
          byte_size: Math.round((String(parsedBody.content_base64 ?? '').length * 3) / 4),
          share_with_buyer_portal: Boolean(parsedBody.share_with_buyer_portal),
        },
      },
      { status: 201 },
    );
  }

  if (joined === 'capture/suggestions' && req.method === 'GET') {
    const suggestions = [
      {
        id: '01890000-0000-7000-8000-000000000801',
        entity_kind: 'person_and_company',
        action_kind: 'create',
        source_kind: 'email',
        source_snippet: 'From: Elena Vance <elena@cascadefoods.co> — "Looping in our regional ops lead for the Q1 cold-chain rollout."',
        email_norm: 'elena@cascadefoods.co',
        full_name: 'Elena Vance',
        job_title: 'Director of Regional Ops',
        company_name: 'Cascade Foods',
        company_domain: 'cascadefoods.co',
        confidence: 0.94,
        status: 'pending',
      },
      {
        id: '01890000-0000-7000-8000-000000000802',
        entity_kind: 'person_and_company',
        action_kind: 'create',
        source_kind: 'calendar',
        source_snippet: 'Attendee on "Wholesale Pricing Walkthrough": Marcus Lin <mlin@pacificroast.io>',
        email_norm: 'mlin@pacificroast.io',
        full_name: 'Marcus Lin',
        job_title: 'Head of Procurement',
        company_name: 'Pacific Roast',
        company_domain: 'pacificroast.io',
        confidence: 0.87,
        status: 'pending',
      },
    ];
    return NextResponse.json({ ok: true, previewMode: true, suggestions, pending_count: suggestions.length });
  }

  if (joined === 'capture/scan' && req.method === 'POST') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      scanned_activities: 18,
      scanned_bookings: 4,
      scanned_sync_events: 9,
      suggestions_created: 2,
      suggestions_updated: 0,
      suggestions: [],
    });
  }

  if (joined === 'capture/suggestions/accept-batch' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, accepted_count: 2, accepted: [], skipped_ids: [] });
  }

  const captureActionMatch = joined.match(/^capture\/suggestions\/([^/]+)\/(accept|dismiss)$/);

  if (captureActionMatch && req.method === 'POST') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      suggestion: { id: captureActionMatch[1]!, status: captureActionMatch[2] === 'accept' ? 'accepted' : 'dismissed' },
      created_company_id: captureActionMatch[2] === 'accept' ? '01890000-0000-7000-8000-000000000811' : null,
      created_person_id: captureActionMatch[2] === 'accept' ? '01890000-0000-7000-8000-000000000812' : null,
      merged_existing: false,
    });
  }

  if (joined === 'deleted-items' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      items: [
        {
          id: '01890000-0000-7000-8000-000000001301',
          object_slug: 'company',
          title: 'Legacy Test Distributor LLC',
          archived_at: new Date(Date.now() - 86_400_000).toISOString(),
        },
      ],
    });
  }

  if (/^objects\/[^/]+\/records\/[^/]+\/restore$/.test(joined) && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, restored: true });
  }

  if (joined === 'capture/policy' && (req.method === 'GET' || req.method === 'PUT')) {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      mode: String(parsedBody.mode ?? 'on_outreach'),
      capture_mode: String(parsedBody.capture_mode ?? 'on_outbound'),
      exclusion_categories: Array.isArray(parsedBody.exclusion_categories)
        ? parsedBody.exclusion_categories
        : [
            { slug: 'cold_sales_pitches', label: 'Cold sales pitches', enabled: true, is_custom: false },
            { slug: 'mass_advertising', label: 'Mass advertising', enabled: true, is_custom: false },
            { slug: 'promotional_events', label: 'Promotional events', enabled: true, is_custom: false },
            { slug: 'personal', label: 'Personal', enabled: true, is_custom: false },
            { slug: 'automated_noise', label: 'Automated noise', enabled: true, is_custom: false },
          ],
    });
  }

  if (joined === 'capture/exclusions' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      exclusions: [
        {
          id: '01890000-0000-7000-8000-000000001401',
          source_kind: 'email',
          category_slug: 'cold_sales_pitches',
          category_name: 'Cold sales pitches',
          subject: 'Quick question about boosting your outbound SEO rankings',
          sender_email: 'sdr@growthblast.example',
          snippet: 'Quarantined automatically under Cold sales pitches.',
          status: 'quarantined',
          created_at: new Date(Date.now() - 7200_000).toISOString(),
        },
      ],
    });
  }

  if (/^capture\/exclusions\/[^/]+\/restore$/.test(joined) && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, restored: true });
  }

  if (joined === 'validation-rules' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      rules: [
        {
          id: '01890000-0000-7000-8000-000000001501',
          object_slug: 'deal',
          slug: 'proposal_requires_stakeholder',
          name: 'Proposal requires stakeholder & close date',
          enabled: true,
          conditions_json: { stage_slug: 'proposal' },
          requirements_json: { required_fields: ['close_date'], min_linked_people: 1 },
        },
      ],
    });
  }

  if (joined === 'validation-rules' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, rule: { id: `rule-${Date.now()}`, ...parsedBody } }, { status: 201 });
  }

  if (joined.startsWith('validation-rules/') && req.method === 'DELETE') {
    return NextResponse.json({ ok: true, previewMode: true, deleted: true });
  }

  if (joined === 'formula-fields' && req.method === 'GET') {
    return NextResponse.json({
      ok: true,
      previewMode: true,
      fields: [
        {
          id: '01890000-0000-7000-8000-000000001601',
          object_slug: 'deal',
          slug: 'deal_value_usd',
          label: 'Deal Value (USD)',
          output_type: 'currency',
          expression: 'ROUND(amount_cents / 100, 2)',
          enabled: true,
        },
        {
          id: '01890000-0000-7000-8000-000000001602',
          object_slug: 'company',
          slug: 'open_pipeline_rollup',
          label: 'Open Pipeline Rollup',
          output_type: 'currency',
          expression: 'SUM(deals.amount_cents, status="open")',
          enabled: true,
        },
      ],
    });
  }

  if (joined === 'formula-fields' && req.method === 'POST') {
    return NextResponse.json({ ok: true, previewMode: true, field: { id: `ff-${Date.now()}`, ...parsedBody } }, { status: 201 });
  }

  if (joined.startsWith('formula-fields/') && req.method === 'DELETE') {
    return NextResponse.json({ ok: true, previewMode: true, deleted: true });
  }

  return null;
}
