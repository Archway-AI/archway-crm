import type { Pool, PoolClient } from 'pg';
import {
  CsvMalformedError,
  combineCsvChunks,
  extractAllDomains,
  extractAllEmails,
  isValidIsoCurrency,
  migrationV2OptionsSchema,
  migrationV2PlanResponseSchema,
  migrationV2RollbackResponseSchema,
  normalizeDomain,
  normalizeEmail,
  parseCsvRecords,
  parseIncumbentActivitiesCsv,
  parseIncumbentCrmExport,
  resolveImportedPipelineSlug,
  slugify,
  sortWonRevenueByQuarter,
  type CombinedCsvRowOrigin,
  type InferredCustomFieldMetadata,
  type MigrationConsentState,
  type MigrationContentFidelitySummary,
  type MigrationImportSource,
  type MigrationV2ChunkEntityType,
  type MigrationV2EntityCounts,
  type MigrationV2ItemAction,
  type MigrationV2ItemEntityType,
  type MigrationV2Job,
  type MigrationV2JobChunk,
  type MigrationV2JobStatus,
  type MigrationV2Options,
  type MigrationV2OrphanedAssociation,
  type MigrationV2Source,
  type ParsedIncumbentActivity,
  type PipelineRef,
  type PipelineStageRef,
} from '@archwayai/crm-contracts';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import { canonicalDefaultPipelineOrderSql } from './default-pipeline.js';
import { withOrgRead, withOrgTx } from './pool.js';
import {
  CrmDomainError,
  type ActorContext,
  type CrmRepository,
  type ImportManifestRecord,
} from './repository.js';
import {
  countActiveRecordsTx,
  createOrgQuotaCache,
  getOrgQuotas,
  type OrgQuotaCache,
} from './domains/snapshots-quotas.js';
import { migrateActivitiesAndTasksTx } from './domains/migrations/activities-tasks.js';
import { migrateAssociationsAndAuditTx } from './domains/migrations/associations.js';
import { migrateCompaniesTx } from './domains/migrations/companies.js';
import { evaluateKeyedDealGroup, migrateDealsTx } from './domains/migrations/deals.js';
import {
  asStringList,
  listChangedJsonObjectKeys,
  mergeObj,
  mergePresentFields,
  mergeUniqueIds,
  normalizeOrphanedAssociation,
  pushJobItem,
  pushOrphanedAssociation,
  pushPlanDisposition,
  recordStageDistribution,
  truncateMigrationText,
  withExternalRefsInCustomFields,
} from './domains/migrations/helpers.js';
import { migratePeopleTx } from './domains/migrations/people.js';
import {
  attachSourceIdentitySnapshotsToJobItems,
  extractSourceIdentitySnapshotsFromBeforeJson,
  lookupSourceIdentitiesTx,
  revertSourceIdentitiesOnRollbackTx,
  upsertSourceIdentitiesTx,
  type RevertSourceIdentityTarget,
  type SourceIdentityEntry,
  type SourceIdentityObjectType,
  type SourceIdentitySnapshotEntry,
} from './domains/migrations/source-identities.js';
import {
  assertFrozenManifestEntryUnchanged,
  assertFrozenMigrationOptionsUnchanged,
  assertMigrationTransition,
  isLockedMigrationStatus,
  isMigrationRollbackEligible,
  resolvePostPlanStatus,
  resolvePostStageStatus,
} from './domains/migrations/state-machine.js';
import type {
  CrossChunkCompatibleDealGuard,
  CrossChunkCompatiblePersonGuard,
  DeferredMoneyError,
  MigrationConflict,
  MigrationDedupeConflict,
  MigrationDedupeStrategy,
  MigrationJobItemRecordInput,
  MigrationJobWideGuards,
  MigrationPlanDisposition,
  MigrationStageDistributionEntry,
  MigrationTxContext,
  PreparedDeal,
} from './domains/migrations/types.js';
import { extractPersonEmailIdentities, resolvePeopleByEmailIdentitiesTx } from './suppressions.js';

export interface OrgTotalsSnapshot {
  companies: number;
  people: number;
  deals: number;
  activities: number;
  tasks: number;
  lists: number;
  list_entries: number;
  withdrawn_suppressions: number;
  withdrawn_people: number;
  deal_totals_by_status_currency: {
    open: Record<string, number>;
    won: Record<string, number>;
    lost: Record<string, number>;
  };
}

export interface MigrationV2EntityReconciliationRow {
  source_rows: number;
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  rejected: number;
  orphaned: number;
  suppressed?: number;
  unaccounted: number;
  balanced: boolean;
}

export interface MigrationV2ReconciliationItemRow {
  entity_type: MigrationV2ItemEntityType;
  chunk_index: number | null;
  source_row_number: number | null;
  action: MigrationV2ItemAction;
  reason_code: string | null;
  source_external_id: string | null;
  record_id: string | null;
  error_message: string | null;
  commit_status?: 'pending' | 'committed';
  match_reason?: string | null;
  changed_fields?: string[];
  warnings?: string[];
  consent_effect?: string | null;
  identity_source_columns?: Record<string, string>;
  source_column?: string | null;
  original_body_length?: number | null;
  stored_body_length?: number | null;
  content_preserved?: boolean | null;
}

export interface MigrationV2ReconciliationReport {
  job_id: string;
  source: MigrationV2Source;
  status: MigrationV2JobStatus;
  committed_at: string | null;
  rolled_back_at: string | null;
  file_hashes: Record<string, unknown>;
  before_totals: OrgTotalsSnapshot;
  after_totals: OrgTotalsSnapshot;
  deltas: {
    companies: number;
    people: number;
    deals: number;
    activities: number;
    tasks: number;
    lists: number;
    list_entries: number;
    withdrawn_suppressions: number;
    withdrawn_people: number;
  };
  deal_pipeline_totals: {
    before: OrgTotalsSnapshot['deal_totals_by_status_currency'];
    after: OrgTotalsSnapshot['deal_totals_by_status_currency'];
    delta: OrgTotalsSnapshot['deal_totals_by_status_currency'];
  };
  totals_by_entity: Record<MigrationV2ItemEntityType, MigrationV2EntityReconciliationRow>;
  withdrawn_addresses: {
    before_suppressions: number;
    after_suppressions: number;
    newly_suppressed: number;
    suppressed_emails: string[];
  };
  orphaned_associations: MigrationV2OrphanedAssociation[];
  conflicts: MigrationConflict[];
  unmapped_owners: string[];
  stage_distribution: MigrationStageDistributionEntry[];
  custom_fields_registered: Array<{
    object_slug: string;
    slug: string;
    label: string;
    field_type: string;
  }>;
  unconfirmed_chunks: number;
  remaining_chunks?: number;
  balanced: boolean;
  clean: boolean;
  plan_sha256?: string | null;
  content_fidelity?: MigrationContentFidelitySummary;
  items?: MigrationV2ReconciliationItemRow[];
  skipped_conflicts?: MigrationV2RollbackConflict[];
  warnings: string[];
}

export interface MigrationV2PlanResult {
  job_id: string;
  status: MigrationV2JobStatus;
  plan_sha256: string;
  staged_chunks: number;
  dedupe_strategy: MigrationV2Options['dedupe_strategy'];
  would_create: Record<MigrationV2ItemEntityType, number>;
  would_update: Record<MigrationV2ItemEntityType, number>;
  estimated_counts: Record<MigrationV2ItemEntityType, MigrationV2EntityCounts>;
  totals_by_entity: Record<MigrationV2ItemEntityType, MigrationV2EntityReconciliationRow>;
  lists_to_create: number;
  list_entries_to_create: number;
  dedupe_conflicts: MigrationDedupeConflict[];
  has_blocking_conflicts: boolean;
  unmapped_owners: string[];
  unmapped_stages: string[];
  stage_distribution: MigrationStageDistributionEntry[];
  custom_fields_to_register: InferredCustomFieldMetadata[];
  orphaned_associations: MigrationV2OrphanedAssociation[];
  conflicts: MigrationConflict[];
  suppressed_contacts: number;
  suppressed_emails: string[];
  total_deal_amount_by_currency: Record<string, number>;
  won_revenue_by_quarter: Record<string, Record<string, number>>;
  ambiguous_matches: number;
  content_fidelity?: MigrationContentFidelitySummary;
  warnings: string[];
}

export interface MigrationV2RollbackConflict {
  item_id: string;
  entity_type: MigrationV2ItemEntityType;
  record_id: string;
  reason: string;
  dependent_table?: string;
  dependent_count?: number;
}

export interface MigrationV2RollbackResult {
  job_id: string;
  status: MigrationV2JobStatus;
  dry_run: boolean;
  reverted_created: number;
  reverted_updated: number;
  skipped_modified: number;
  preserved_suppressions_count: number;
  reverted_by_entity: Record<string, number>;
  conflicts: MigrationV2RollbackConflict[];
  skipped_conflicts: MigrationV2RollbackConflict[];
}

export interface MigrationV2PurgeStagedPayloadsResult {
  job_id: string;
  purged_chunks: number;
  total_chunks: number;
  purged_at: string;
  reconciliation_retained: true;
}

export interface ImportManifestRollbackResult {
  manifest_id: string;
  object_slug: string;
  status: 'running' | 'completed' | 'partial' | 'failed' | 'rolled_back';
  dry_run: boolean;
  reverted_created: number;
  reverted_updated: number;
  skipped_modified: number;
  preserved_suppressions_count: number;
  conflicts: Array<{
    source_row_number: number;
    record_id: string;
    reason: string;
  }>;
}

export interface CreateMigrationJobInput {
  source: MigrationV2Source;
  options?: Partial<MigrationV2Options>;
}

export interface StageMigrationChunkInput {
  entityType: MigrationV2ChunkEntityType;
  chunkIndex: number;
  fileSha256: string;
  csvText: string;
  rowStart?: number;
  rowCount?: number;
  totalChunks?: number;
  expectedRows?: number;
}

export interface PlanMigrationJobInput {
  defaultPipelineSlug?: string;
  numberFormat?: 'auto' | 'us' | 'eu';
  dateFormat?: 'auto' | 'iso' | 'mdy' | 'dmy';
  timezone?: string;
  confirmAmbiguousMatches?: boolean;
  preserveCustomSchema?: boolean;
  createMissingCustomFields?: boolean;
  dedupeStrategy?: MigrationDedupeStrategy;
  ownerMap?: Record<string, string>;
  pipelineMap?: Record<string, string>;
  stageMap?: Record<string, string>;
  columnMaps?: Partial<Record<MigrationV2ChunkEntityType, Record<string, string>>>;
  targetListName?: string;
  listName?: string;
  listFilename?: string;
  manifest?: MigrationV2Options['manifest'];
}

export interface CommitMigrationJobOptions {
  chunkLimit?: number;
  expectedPlanSha256?: string;
}

export interface CommitMigrationJobResult {
  job: MigrationV2Job;
  reconciliation: MigrationV2ReconciliationReport;
  committed_chunks: number;
  remaining_chunks: number;
}

export interface RollbackOptions {
  reason?: string;
  force?: boolean;
  skipModified?: boolean;
  forceSkipModified?: boolean;
  dryRun?: boolean;
}

const ALL_ITEM_ENTITY_TYPES: readonly MigrationV2ItemEntityType[] = [
  'company',
  'person',
  'deal',
  'activity',
  'task',
  'record_link',
  'list',
  'list_entry',
  'custom_field',
];

const CHUNK_ENTITY_ORDER: readonly MigrationV2ChunkEntityType[] = [
  'company',
  'person',
  'deal',
  'activity',
  'list',
];

const CHUNK_ENTITY_RANK: Readonly<Record<MigrationV2ChunkEntityType, number>> = {
  company: 0,
  person: 1,
  deal: 2,
  activity: 3,
  list: 4,
};

function emptyEntityCounts(): Record<MigrationV2ItemEntityType, MigrationV2EntityCounts> {
  return {
    company: { created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0 },
    person: { created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0 },
    deal: { created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0 },
    activity: { created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0 },
    task: { created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0 },
    record_link: { created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0 },
    list: { created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0 },
    list_entry: { created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0 },
    custom_field: { created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0 },
  };
}

function emptyNumberByEntity(): Record<MigrationV2ItemEntityType, number> {
  return {
    company: 0,
    person: 0,
    deal: 0,
    activity: 0,
    task: 0,
    record_link: 0,
    list: 0,
    list_entry: 0,
    custom_field: 0,
  };
}

function emptyOrgTotals(): OrgTotalsSnapshot {
  return {
    companies: 0,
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
}

function parseOrgTotals(raw: unknown): OrgTotalsSnapshot {
  const base = emptyOrgTotals();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const r = raw as Record<string, unknown>;
  const num = (k: string) => (typeof r[k] === 'number' && Number.isFinite(r[k]) ? Math.trunc(r[k]) : 0);
  const parseBucket = (b: unknown): Record<string, number> => {
    if (!b || typeof b !== 'object' || Array.isArray(b)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(b as Record<string, unknown>)) {
      const n = Number(v);
      if (Number.isFinite(n)) out[k] = Math.trunc(n);
    }
    return out;
  };
  const dt = (r.deal_totals_by_status_currency && typeof r.deal_totals_by_status_currency === 'object'
    ? r.deal_totals_by_status_currency
    : {}) as Record<string, unknown>;
  return {
    companies: num('companies'),
    people: num('people'),
    deals: num('deals'),
    activities: num('activities'),
    tasks: num('tasks'),
    lists: num('lists'),
    list_entries: num('list_entries'),
    withdrawn_suppressions: num('withdrawn_suppressions'),
    withdrawn_people: num('withdrawn_people'),
    deal_totals_by_status_currency: {
      open: parseBucket(dt.open),
      won: parseBucket(dt.won),
      lost: parseBucket(dt.lost),
    },
  };
}

function diffPipelineTotals(
  before: OrgTotalsSnapshot['deal_totals_by_status_currency'],
  after: OrgTotalsSnapshot['deal_totals_by_status_currency'],
): OrgTotalsSnapshot['deal_totals_by_status_currency'] {
  const diffStatus = (b: Record<string, number>, a: Record<string, number>): Record<string, number> => {
    const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])].sort();
    const out: Record<string, number> = {};
    for (const ccy of keys) {
      out[ccy] = (a[ccy] ?? 0) - (b[ccy] ?? 0);
    }
    return out;
  };
  return {
    open: diffStatus(before.open, after.open),
    won: diffStatus(before.won, after.won),
    lost: diffStatus(before.lost, after.lost),
  };
}

async function snapshotOrgTotalsTx(client: PoolClient): Promise<OrgTotalsSnapshot> {
  const res = await client.query<{
    payload: {
      companies: number;
      people: number;
      deals: number;
      activities: number;
      tasks: number;
      lists: number;
      list_entries: number;
      withdrawn_suppressions: number;
      withdrawn_people: number;
      deal_buckets: Array<{ status: 'open' | 'won' | 'lost'; currency: string; total_cents: string }>;
    };
  }>(
    `SELECT jsonb_build_object(
       'companies', (SELECT count(*)::int FROM public.crm_companies WHERE archived_at IS NULL),
       'people', (SELECT count(*)::int FROM public.crm_people WHERE archived_at IS NULL),
       'deals', (SELECT count(*)::int FROM public.crm_deals WHERE archived_at IS NULL),
       'activities', (SELECT count(*)::int FROM public.crm_activities),
       'tasks', (SELECT count(*)::int FROM public.crm_tasks),
       'lists', (SELECT count(*)::int FROM public.crm_lists),
       'list_entries', (SELECT count(*)::int FROM public.crm_list_entries),
       'withdrawn_suppressions', (SELECT count(*)::int FROM public.crm_email_suppressions WHERE status = 'suppressed'),
       'withdrawn_people', (SELECT count(*)::int FROM public.crm_people WHERE consent_state = 'withdrawn'),
       'deal_buckets', COALESCE((
         SELECT jsonb_agg(jsonb_build_object('status', status, 'currency', currency, 'total_cents', total_cents::text))
         FROM (
           SELECT status, currency, COALESCE(SUM(amount_cents), 0)::bigint AS total_cents
           FROM public.crm_deals
           WHERE archived_at IS NULL
           GROUP BY status, currency
           ORDER BY status ASC, currency ASC
         ) agg
       ), '[]'::jsonb)
     ) AS payload`,
  );
  const p = res.rows[0]?.payload;
  const out = emptyOrgTotals();
  if (!p) return out;
  out.companies = Number(p.companies ?? 0);
  out.people = Number(p.people ?? 0);
  out.deals = Number(p.deals ?? 0);
  out.activities = Number(p.activities ?? 0);
  out.tasks = Number(p.tasks ?? 0);
  out.lists = Number(p.lists ?? 0);
  out.list_entries = Number(p.list_entries ?? 0);
  out.withdrawn_suppressions = Number(p.withdrawn_suppressions ?? 0);
  out.withdrawn_people = Number(p.withdrawn_people ?? 0);
  for (const b of p.deal_buckets ?? []) {
    if (b.status === 'open' || b.status === 'won' || b.status === 'lost') {
      out.deal_totals_by_status_currency[b.status][b.currency] = Number(b.total_cents ?? 0);
    }
  }
  return out;
}

function normalizeJobRow(row: Record<string, unknown>): MigrationV2Job {
  const toIso = (v: unknown): string => {
    if (v instanceof Date) return v.toISOString();
    if (typeof v === 'string') return new Date(v).toISOString();
    return new Date().toISOString();
  };
  const toNullableIso = (v: unknown): string | null => {
    if (v === null || v === undefined) return null;
    return toIso(v);
  };
  return {
    id: String(row.id),
    org_id: String(row.org_id),
    source: row.source as MigrationV2Source,
    status: row.status as MigrationV2JobStatus,
    options_json:
      row.options_json && typeof row.options_json === 'object' && !Array.isArray(row.options_json)
        ? (row.options_json as Record<string, unknown>)
        : {},
    file_hashes_json:
      row.file_hashes_json && typeof row.file_hashes_json === 'object' && !Array.isArray(row.file_hashes_json)
        ? (row.file_hashes_json as Record<string, unknown>)
        : {},
    before_totals_json:
      row.before_totals_json && typeof row.before_totals_json === 'object' && !Array.isArray(row.before_totals_json)
        ? (row.before_totals_json as Record<string, unknown>)
        : {},
    after_totals_json:
      row.after_totals_json && typeof row.after_totals_json === 'object' && !Array.isArray(row.after_totals_json)
        ? (row.after_totals_json as Record<string, unknown>)
        : {},
    reconciliation_json:
      row.reconciliation_json && typeof row.reconciliation_json === 'object' && !Array.isArray(row.reconciliation_json)
        ? (row.reconciliation_json as Record<string, unknown>)
        : {},
    orphaned_associations_json: Array.isArray(row.orphaned_associations_json)
      ? (row.orphaned_associations_json as MigrationV2OrphanedAssociation[]).map(normalizeOrphanedAssociation)
      : [],
    created_by: String(row.created_by),
    committed_at: toNullableIso(row.committed_at),
    rolled_back_at: toNullableIso(row.rolled_back_at),
    rolled_back_by: row.rolled_back_by ? String(row.rolled_back_by) : null,
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

function normalizeChunkRow(row: Record<string, unknown>): MigrationV2JobChunk {
  const toIso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());
  return {
    org_id: String(row.org_id),
    job_id: String(row.job_id),
    entity_type: row.entity_type as MigrationV2ChunkEntityType,
    chunk_index: Number(row.chunk_index),
    file_sha256: String(row.file_sha256),
    row_start: Number(row.row_start),
    row_count: Number(row.row_count),
    status: row.status as MigrationV2JobChunk['status'],
    committed_at: row.committed_at ? toIso(row.committed_at) : null,
    ...(row.payload_purged_at !== undefined
      ? { payload_purged_at: row.payload_purged_at ? toIso(row.payload_purged_at) : null }
      : {}),
    created_at: toIso(row.created_at),
  };
}

interface RawChunkRow {
  org_id: string;
  job_id: string;
  entity_type: MigrationV2ChunkEntityType;
  chunk_index: number;
  file_sha256: string;
  row_start: number;
  row_count: number;
  payload_csv: string;
  status: 'staged' | 'committed' | 'rolled_back' | 'failed';
  committed_at: string | null;
  payload_purged_at?: string | null;
  created_at: string;
}

function validateChunkManifest(
  chunks: readonly RawChunkRow[],
  options: MigrationV2Options,
  opts: { requireNonPurgedFor?: readonly RawChunkRow[] } = {},
): void {
  const checkPurged = opts.requireNonPurgedFor ?? chunks;
  const purged = checkPurged.find((c) => Boolean(c.payload_purged_at));
  if (purged) {
    throw new CrmDomainError(
      409,
      'STAGED_PAYLOAD_PURGED',
      `Staged CSV payload for ${purged.entity_type}[${purged.chunk_index}] was purged at ${purged.payload_purged_at}; re-stage chunks or create a new job before planning or committing`,
      {
        entity_type: purged.entity_type,
        chunk_index: Number(purged.chunk_index),
        payload_purged_at: purged.payload_purged_at,
      },
    );
  }

  for (const entityType of CHUNK_ENTITY_ORDER) {
    const group = chunks
      .filter((c) => c.entity_type === entityType)
      .sort((a, b) => Number(a.chunk_index) - Number(b.chunk_index));
    const manifestEntry = options.manifest?.[entityType];
    if (group.length === 0) {
      if (manifestEntry?.total_chunks !== undefined && manifestEntry.total_chunks > 0) {
        throw new CrmDomainError(
          422,
          'CHUNK_SEQUENCE_GAP',
          `Missing chunks for ${entityType}: expected ${manifestEntry.total_chunks} chunk(s), found 0`,
          {
            entity_type: entityType,
            expected_total_chunks: manifestEntry.total_chunks,
            present_chunk_indices: [],
          },
        );
      }
      continue;
    }

    const presentIndices = group.map((c) => Number(c.chunk_index));
    for (let expected = 0; expected < presentIndices.length; expected += 1) {
      if (presentIndices[expected] !== expected) {
        throw new CrmDomainError(
          422,
          'CHUNK_SEQUENCE_GAP',
          `Chunk sequence gap for ${entityType}: expected contiguous chunk indices 0..${presentIndices.length - 1}, missing chunk ${expected} (received [${presentIndices.join(', ')}])`,
          {
            entity_type: entityType,
            missing_chunk_index: expected,
            present_chunk_indices: presentIndices,
          },
        );
      }
    }

    if (manifestEntry?.total_chunks !== undefined && group.length !== manifestEntry.total_chunks) {
      throw new CrmDomainError(
        422,
        'CHUNK_SEQUENCE_GAP',
        `Chunk manifest count mismatch for ${entityType}: expected ${manifestEntry.total_chunks} chunk(s), staged ${group.length}`,
        {
          entity_type: entityType,
          expected_total_chunks: manifestEntry.total_chunks,
          staged_chunks: group.length,
          present_chunk_indices: presentIndices,
        },
      );
    }

    const nonPurgedGroup = group.filter((c) => !c.payload_purged_at && c.payload_csv.length > 0);
    if (nonPurgedGroup.length > 1) {
      try {
        combineCsvChunks(
          nonPurgedGroup.map((c) => ({
            chunkIndex: Number(c.chunk_index),
            csvText: c.payload_csv,
            rowStart: Number(c.row_start),
          })),
          { requireMatchingHeaders: true },
        );
      } catch (err) {
        if (err instanceof CsvMalformedError) {
          const code =
            err.details && typeof err.details === 'object' && (err.details as Record<string, unknown>).code === 'INCOMPATIBLE_CHUNK_HEADERS'
              ? 'INCOMPATIBLE_CHUNK_HEADERS'
              : 'MALFORMED_CSV';
          throw new CrmDomainError(422, code, err.message, {
            ...(err.details ?? {}),
            entity_type: entityType,
          });
        }
        throw err;
      }
    }

    if (manifestEntry?.expected_rows !== undefined) {
      const actualRows = group.reduce((sum, c) => sum + Number(c.row_count), 0);
      if (actualRows !== manifestEntry.expected_rows) {
        throw new CrmDomainError(
          422,
          'CHUNK_MANIFEST_MISMATCH',
          `Chunk manifest row count mismatch for ${entityType}: expected ${manifestEntry.expected_rows} row(s), staged ${actualRows}`,
          {
            entity_type: entityType,
            expected_rows: manifestEntry.expected_rows,
            actual_rows: actualRows,
          },
        );
      }
    }
  }
}

function buildFileHashesSummary(chunks: readonly RawChunkRow[]): Record<string, unknown> {
  const byEntity: Record<
    string,
    {
      chunk_count: number;
      total_rows: number;
      combined_sha256: string;
      chunks: Array<{ chunk_index: number; sha256: string; row_start: number; row_count: number }>;
    }
  > = {};
  for (const entityType of CHUNK_ENTITY_ORDER) {
    const group = chunks
      .filter((c) => c.entity_type === entityType)
      .sort((a, b) => a.chunk_index - b.chunk_index);
    if (group.length === 0) continue;
    const chunkEntries = group.map((c) => ({
      chunk_index: Number(c.chunk_index),
      sha256: c.file_sha256,
      row_start: Number(c.row_start),
      row_count: Number(c.row_count),
    }));
    const combinedSha =
      chunkEntries.length === 1
        ? chunkEntries[0]!.sha256
        : sha256Hex(chunkEntries.map((e) => `${e.chunk_index}:${e.sha256}`).join('\n'));
    byEntity[entityType] = {
      chunk_count: chunkEntries.length,
      total_rows: chunkEntries.reduce((sum, e) => sum + e.row_count, 0),
      combined_sha256: combinedSha,
      chunks: chunkEntries,
    };
  }
  return byEntity;
}

function mergeMigrationOptions(
  stored: Record<string, unknown>,
  override?: PlanMigrationJobInput,
): MigrationV2Options {
  const mergedRaw: Record<string, unknown> = {
    ...stored,
  };
  if (override) {
    if (override.defaultPipelineSlug !== undefined) mergedRaw.default_pipeline_slug = override.defaultPipelineSlug;
    if (override.numberFormat !== undefined) mergedRaw.number_format = override.numberFormat;
    if (override.dateFormat !== undefined) mergedRaw.date_format = override.dateFormat;
    if (override.timezone !== undefined) mergedRaw.timezone = override.timezone;
    if (override.confirmAmbiguousMatches !== undefined) {
      mergedRaw.confirm_ambiguous_matches = override.confirmAmbiguousMatches;
    }
    if (override.preserveCustomSchema !== undefined) {
      mergedRaw.preserve_custom_schema = override.preserveCustomSchema;
    }
    if (override.createMissingCustomFields !== undefined) {
      mergedRaw.create_missing_custom_fields = override.createMissingCustomFields;
    }
    if (override.dedupeStrategy !== undefined) mergedRaw.dedupe_strategy = override.dedupeStrategy;
    if (override.ownerMap !== undefined) mergedRaw.owner_map = override.ownerMap;
    if (override.pipelineMap !== undefined) mergedRaw.pipeline_map = override.pipelineMap;
    if (override.stageMap !== undefined) mergedRaw.stage_map = override.stageMap;
    if (override.columnMaps !== undefined) mergedRaw.column_maps = override.columnMaps;
    if (override.targetListName !== undefined) mergedRaw.target_list_name = override.targetListName;
    if (override.listName !== undefined) mergedRaw.list_name = override.listName;
    if (override.listFilename !== undefined) mergedRaw.list_filename = override.listFilename;
    if (override.manifest !== undefined) mergedRaw.manifest = override.manifest;
  }
  const parsed = migrationV2OptionsSchema.safeParse(mergedRaw);
  if (parsed.success) return parsed.data;
  return migrationV2OptionsSchema.parse({});
}

interface StandaloneListRow {
  sourceRowNumber: number;
  listName: string;
  listSlug: string;
  targetObject: 'company' | 'person' | 'deal' | 'auto';
  email: string | null;
  emails: string[];
  domain: string | null;
  domains: string[];
  externalId: string | null;
  entryExternalId: string | null;
  entryValues: Record<string, unknown>;
}

interface SkippedStandaloneListRow {
  sourceRowNumber: number;
  reasonCode: string;
  message: string;
}

const STANDALONE_LIST_STRUCTURAL_KEYS = new Set([
  'list_name',
  'list',
  'group',
  'name',
  'list_slug',
  'slug',
  'target_object',
  'target_object_slug',
  'object_slug',
  'contact_email',
  'person_email',
  'email',
  'email_address',
  'email_addresses',
  'company_domain',
  'domain',
  'domain_norm',
  'domains',
  'primary_domain',
  'website',
  'entry_id',
  'list_entry_id',
  'entry_external_id',
  'record_id',
  'external_id',
  'record_external_id',
  'source_external_id',
]);

const LIST_ENTRY_INTERNAL_META_KEYS = new Set(['migrated_from', 'import_batch_id']);

function deriveListNameFromFilename(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
  const withoutExt = base.replace(/\.(?:csv|tsv|txt|json)$/i, '');
  const words = withoutExt
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!words) return null;
  return words
    .split(' ')
    .map((w) => (w.length > 0 ? `${w[0]!.toUpperCase()}${w.slice(1)}` : w))
    .join(' ')
    .slice(0, 128);
}

function parseStandaloneListsCsv(
  source: MigrationImportSource,
  csvText: string,
  columnMap?: Record<string, string>,
  opts?: { targetListName?: string; listFilename?: string },
): { rows: StandaloneListRow[]; skippedRows: SkippedStandaloneListRow[]; warnings: string[] } {
  const warnings: string[] = [];
  const skippedRows: SkippedStandaloneListRow[] = [];
  if (!csvText.trim()) return { rows: [], skippedRows, warnings };
  const parsed = parseCsvRecords(csvText, 'raw_import', columnMap);
  if (parsed.fatalError) {
    throw new CsvMalformedError(parsed.fatalError.message, parsed.fatalError.line, {
      ...(parsed.fatalError.details ?? {}),
      file: 'lists_csv',
      object: 'list',
      source,
    });
  }

  const normalizedHeadersSet = new Set(parsed.headers.map((h) => h.trim().toLowerCase()));
  const hasAttioListColumns = Boolean(
    normalizedHeadersSet.has('entry_id') ||
      normalizedHeadersSet.has('record_id') ||
      (source === 'attio' && (normalizedHeadersSet.has('email_addresses') || normalizedHeadersSet.has('domains'))),
  );
  const explicitOptionListName = opts?.targetListName?.trim() || null;
  const filenameDerivedListName = deriveListNameFromFilename(opts?.listFilename);
  let emittedDefaultListNameWarning = false;

  const rows: StandaloneListRow[] = [];
  for (let i = 0; i < parsed.rows.length; i += 1) {
    const r = parsed.rows[i]!;
    const sourceRowNumber = parsed.rowSourceNumbers[i] ?? i + 1;
    const explicitRowListName = String(r.list_name ?? r.list ?? r.group ?? '').trim();
    let listName = explicitRowListName;
    if (!listName) {
      if (hasAttioListColumns) {
        // In Attio native list exports (`Entry ID`, `Record ID`, `Name`, `Email addresses`, `Domains`),
        // `Name` is the target record's display name, NOT the destination list name.
        listName =
          explicitOptionListName ??
          filenameDerivedListName ??
          (source === 'attio' ? 'Attio List' : 'Imported List');
        if (!explicitOptionListName && !filenameDerivedListName && !emittedDefaultListNameWarning) {
          emittedDefaultListNameWarning = true;
          warnings.push(
            `${source}: native list export omitted list_name/target_list_name; defaulted destination list to "${listName}" (pass options.target_list_name or options.list_filename to customize)`,
          );
        }
      } else {
        listName = String(r.name ?? '').trim() || explicitOptionListName || filenameDerivedListName || '';
      }
    }
    if (!listName) {
      const msg = `${source}: skipped list row ${sourceRowNumber} without list_name`;
      warnings.push(msg);
      skippedRows.push({ sourceRowNumber, reasonCode: 'missing_list_name', message: msg });
      continue;
    }

    const rawSlug = String(r.list_slug ?? r.slug ?? '').trim();
    const listSlug =
      rawSlug && /^[a-z][a-z0-9_]{1,62}$/.test(rawSlug)
        ? rawSlug
        : slugify(listName, { prefix: 'l', maxLength: 62, fallback: 'imported_list', collapseUnderscores: true });
    const rawTarget = String(r.target_object ?? r.target_object_slug ?? r.object_slug ?? '').trim().toLowerCase();

    const emailsSet = new Set<string>();
    for (const rawEmailVal of [r.email_addresses, r.email_address, r.contact_email, r.person_email, r.email]) {
      for (const em of extractAllEmails(rawEmailVal)) {
        emailsSet.add(em);
      }
    }
    const emails = [...emailsSet];
    const email = emails[0] ?? null;

    const domainsSet = new Set<string>();
    for (const rawDomainVal of [r.domains, r.company_domain, r.domain, r.domain_norm, r.primary_domain, r.website]) {
      for (const dom of extractAllDomains(rawDomainVal)) {
        domainsSet.add(dom);
      }
    }
    const domains = [...domainsSet];
    const domain = domains[0] ?? null;

    const entryExternalId =
      String(r.entry_id ?? r.list_entry_id ?? r.entry_external_id ?? '').trim() || null;
    const externalId =
      String(r.record_id ?? r.external_id ?? r.record_external_id ?? r.source_external_id ?? '').trim() || null;

    const targetObject: 'company' | 'person' | 'deal' | 'auto' =
      rawTarget === 'company' || rawTarget === 'person' || rawTarget === 'deal'
        ? rawTarget
        : domains.length > 0 && emails.length === 0
          ? 'company'
          : emails.length > 0
            ? 'person'
            : externalId
              ? 'auto'
              : 'person';

    const entryValues: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(r)) {
      if (!STANDALONE_LIST_STRUCTURAL_KEYS.has(k) && v !== undefined && v !== '') {
        entryValues[k] = v;
      }
    }
    rows.push({
      sourceRowNumber,
      listName,
      listSlug: listSlug.length < 2 ? `l_${listSlug}` : listSlug,
      targetObject,
      email,
      emails,
      domain,
      domains,
      externalId,
      entryExternalId,
      entryValues,
    });
  }
  return { rows, skippedRows, warnings };
}

async function resolveMissingCustomFieldsTx(
  client: PoolClient,
  orgId: string,
  inferredFields: readonly InferredCustomFieldMetadata[],
  opts: { apply: boolean; jobItems?: MigrationJobItemRecordInput[] },
): Promise<{
  toRegister: InferredCustomFieldMetadata[];
  registered: Array<{ object_slug: string; slug: string; label: string; field_type: string }>;
}> {
  if (inferredFields.length === 0) {
    return { toRegister: [], registered: [] };
  }
  const objectSlugs = [...new Set(inferredFields.map((f) => f.object_slug))];
  const objRes = await client.query<{ id: string; slug: string }>(
    `SELECT id, slug FROM public.crm_object_definitions WHERE slug = ANY($1::text[])`,
    [objectSlugs],
  );
  const objectIdBySlug = new Map(objRes.rows.map((r) => [r.slug, r.id]));

  if (opts.apply) {
    const missingObjSlugs = objectSlugs.filter((s) => !objectIdBySlug.has(s));
    if (missingObjSlugs.length > 0) {
      const singularBySlug: Record<string, string> = { company: 'Company', person: 'Person', deal: 'Deal' };
      const pluralBySlug: Record<string, string> = { company: 'Companies', person: 'People', deal: 'Deals' };
      const tableBySlug: Record<string, string> = {
        company: 'crm_companies',
        person: 'crm_people',
        deal: 'crm_deals',
      };
      const insObjRes = await client.query<{ id: string; slug: string }>(
        `INSERT INTO public.crm_object_definitions
           (org_id, slug, singular_name, plural_name, kind, storage_table)
         SELECT $1, u.slug, u.singular, u.plural, 'standard', u.storage_table
         FROM unnest($2::text[], $3::text[], $4::text[], $5::text[])
           AS u(slug, singular, plural, storage_table)
         ON CONFLICT (org_id, slug) DO UPDATE SET updated_at = public.crm_object_definitions.updated_at
         RETURNING id, slug`,
        [
          orgId,
          missingObjSlugs,
          missingObjSlugs.map((s) => singularBySlug[s] ?? s),
          missingObjSlugs.map((s) => pluralBySlug[s] ?? `${s}s`),
          missingObjSlugs.map((s) => tableBySlug[s] ?? 'crm_custom_records'),
        ],
      );
      for (const r of insObjRes.rows) objectIdBySlug.set(r.slug, r.id);
    }
  }

  const objIds = [...objectIdBySlug.values()];
  const existingKeys = new Set<string>();
  if (objIds.length > 0) {
    const fieldRes = await client.query<{ object_id: string; slug: string }>(
      `SELECT object_id, slug FROM public.crm_field_definitions WHERE object_id = ANY($1::uuid[])`,
      [objIds],
    );
    const slugByObjId = new Map([...objectIdBySlug.entries()].map(([s, id]) => [id, s]));
    for (const r of fieldRes.rows) {
      const oSlug = slugByObjId.get(r.object_id);
      if (oSlug) existingKeys.add(`${oSlug}:${r.slug}`);
    }
  }

  const toRegister = inferredFields.filter((f) => !existingKeys.has(`${f.object_slug}:${f.slug}`));
  if (!opts.apply || toRegister.length === 0) {
    return { toRegister, registered: [] };
  }

  const insertable = toRegister
    .map((f) => ({ field: f, objectId: objectIdBySlug.get(f.object_slug) }))
    .filter((x): x is { field: InferredCustomFieldMetadata; objectId: string } => Boolean(x.objectId));
  if (insertable.length === 0) {
    return { toRegister, registered: [] };
  }

  const insFields = await client.query<{
    id: string;
    object_id: string;
    slug: string;
    label: string;
    field_type: string;
    updated_at: string;
  }>(
    `INSERT INTO public.crm_field_definitions
       (org_id, object_id, slug, label, field_type, is_required, is_unique, is_indexed, pii_class, config_json)
     SELECT $1, u.object_id, u.slug, u.label, u.field_type, false, false, false, 'none', u.config_json
     FROM unnest($2::uuid[], $3::text[], $4::text[], $5::text[], $6::jsonb[])
       AS u(object_id, slug, label, field_type, config_json)
     ON CONFLICT (org_id, object_id, slug) DO NOTHING
     RETURNING id, object_id, slug, label, field_type, updated_at::text`,
    [
      orgId,
      insertable.map((x) => x.objectId),
      insertable.map((x) => x.field.slug),
      insertable.map((x) => x.field.label),
      insertable.map((x) => x.field.inferred_field_type),
      insertable.map((x) =>
        JSON.stringify({
          ...(x.field.options ? { options: x.field.options } : {}),
          migrated_inferred: true,
        }),
      ),
    ],
  );

  const slugByObjId = new Map([...objectIdBySlug.entries()].map(([s, id]) => [id, s]));
  const registered: Array<{ object_slug: string; slug: string; label: string; field_type: string }> = [];
  for (const r of insFields.rows) {
    const objectSlug = slugByObjId.get(r.object_id) ?? 'company';
    registered.push({
      object_slug: objectSlug,
      slug: r.slug,
      label: r.label,
      field_type: r.field_type,
    });
    opts.jobItems?.push({
      entityType: 'custom_field',
      action: 'created',
      recordId: r.id,
      sourceRowNumber: null,
      sourceExternalId: `${objectSlug}:${r.slug}`,
      beforeSnapshot: null,
      recordUpdatedAtAfter: r.updated_at,
    });
  }
  return { toRegister, registered };
}

async function migrateStandaloneListsTx(
  txCtx: MigrationTxContext,
  rows: readonly StandaloneListRow[],
): Promise<{
  listsCreated: number;
  listEntriesCreated: number;
  listEntriesUpdated: number;
  listEntriesUnchanged: number;
  listEntriesSkipped: number;
  listEntriesOrphaned: number;
}> {
  if (rows.length === 0) {
    return {
      listsCreated: 0,
      listEntriesCreated: 0,
      listEntriesUpdated: 0,
      listEntriesUnchanged: 0,
      listEntriesSkipped: 0,
      listEntriesOrphaned: 0,
    };
  }
  const {
    client,
    ctx,
    dryRun,
    extRefKey,
    importBatchId,
    input,
    companyIdByDomain,
    companyIdByExtId,
    dryCompanyKeyByDomain,
    dryCompanyKeyByExtId,
    personIdByEmail,
    personIdByExtId,
    dryPersonKeyByEmail,
    dryPersonKeyByExtId,
    dealIdByExtId,
    dryDealKeyByExtId,
  } = txCtx;

  const dedupeStrategy = txCtx.dedupeStrategy ?? input.dedupeStrategy ?? 'update';
  const sourceProvider = input.source as MigrationV2Source;
  const dealMap = dealIdByExtId ?? new Map<string, string>();
  const dryDealMap = dryDealKeyByExtId ?? new Map<string, string>();

  // Batch-resolve pre-existing workspace records referenced by standalone list rows (0 DB loops!)
  const missingPersonExtIds = new Set<string>();
  const missingPersonEmails = new Set<string>();
  const missingCompanyExtIds = new Set<string>();
  const missingCompanyDomains = new Set<string>();
  const missingDealExtIds = new Set<string>();

  for (const row of rows) {
    if (row.targetObject === 'person' || row.targetObject === 'auto') {
      if (row.externalId && !personIdByExtId.has(row.externalId) && !(dryRun && dryPersonKeyByExtId.has(row.externalId))) {
        missingPersonExtIds.add(row.externalId);
      }
      for (const em of row.emails) {
        if (!personIdByEmail.has(em) && !(dryRun && dryPersonKeyByEmail.has(em))) {
          missingPersonEmails.add(em);
        }
      }
    }
    if (row.targetObject === 'company' || row.targetObject === 'auto') {
      if (row.externalId && !companyIdByExtId.has(row.externalId) && !(dryRun && dryCompanyKeyByExtId.has(row.externalId))) {
        missingCompanyExtIds.add(row.externalId);
      }
      for (const dom of row.domains) {
        if (!companyIdByDomain.has(dom) && !(dryRun && dryCompanyKeyByDomain.has(dom))) {
          missingCompanyDomains.add(dom);
        }
      }
    }
    if (row.targetObject === 'deal' || row.targetObject === 'auto') {
      if (row.externalId && !dealMap.has(row.externalId) && !(dryRun && dryDealMap.has(row.externalId))) {
        missingDealExtIds.add(row.externalId);
      }
    }
  }

  if (missingPersonExtIds.size > 0) {
    const pIds = [...missingPersonExtIds];
    const pRes = await client.query<{ id: string; ext_id: string }>(
      `SELECT id, custom_fields->'external_refs'->>$1 AS ext_id
       FROM public.crm_people
       WHERE archived_at IS NULL
         AND custom_fields->'external_refs'->>$1 = ANY($2::text[])`,
      [extRefKey, pIds],
    );
    for (const r of pRes.rows) {
      if (r.ext_id && !personIdByExtId.has(r.ext_id)) personIdByExtId.set(r.ext_id, r.id);
    }
    const stillMissingP = pIds.filter((id) => !personIdByExtId.has(id));
    if (stillMissingP.length > 0) {
      const idMap = await lookupSourceIdentitiesTx(client, {
        sourceProvider,
        sourceObjectType: 'person',
        sourceRecordIds: stillMissingP,
      });
      const candidateIds = [...new Set([...idMap.values()].map((e) => e.target_record_id))];
      if (candidateIds.length > 0) {
        const liveRes = await client.query<{ id: string }>(
          `SELECT id FROM public.crm_people WHERE archived_at IS NULL AND id = ANY($1::uuid[])`,
          [candidateIds],
        );
        const liveIds = new Set(liveRes.rows.map((r) => r.id));
        for (const [srcId, entry] of idMap.entries()) {
          if (liveIds.has(entry.target_record_id) && !personIdByExtId.has(srcId)) {
            personIdByExtId.set(srcId, entry.target_record_id);
          }
        }
      }
    }
  }

  if (missingPersonEmails.size > 0) {
    const resolvedIdentities = await resolvePeopleByEmailIdentitiesTx(client, ctx.orgId, [...missingPersonEmails]);
    for (const [emailNorm, entry] of resolvedIdentities.entries()) {
      if (entry.status === 'resolved' && entry.personId && !personIdByEmail.has(emailNorm)) {
        personIdByEmail.set(emailNorm, entry.personId);
      }
    }
  }

  if (missingCompanyExtIds.size > 0 || missingCompanyDomains.size > 0) {
    const coIds = [...missingCompanyExtIds];
    const cRes = await client.query<{ id: string; domain_norm: string | null; ext_id: string | null }>(
      `SELECT id, domain_norm, external_refs->>$1 AS ext_id
       FROM public.crm_companies
       WHERE archived_at IS NULL
         AND (
           (cardinality($2::text[]) > 0 AND external_refs->>$1 = ANY($2::text[]))
           OR (cardinality($3::text[]) > 0 AND domain_norm = ANY($3::text[]))
         )`,
      [extRefKey, coIds, [...missingCompanyDomains]],
    );
    for (const r of cRes.rows) {
      if (r.ext_id && !companyIdByExtId.has(r.ext_id)) companyIdByExtId.set(r.ext_id, r.id);
      if (r.domain_norm && !companyIdByDomain.has(r.domain_norm.toLowerCase())) {
        companyIdByDomain.set(r.domain_norm.toLowerCase(), r.id);
      }
    }
    const stillMissingCo = coIds.filter((id) => !companyIdByExtId.has(id));
    if (stillMissingCo.length > 0) {
      const idMap = await lookupSourceIdentitiesTx(client, {
        sourceProvider,
        sourceObjectType: 'company',
        sourceRecordIds: stillMissingCo,
      });
      const candidateIds = [...new Set([...idMap.values()].map((e) => e.target_record_id))];
      if (candidateIds.length > 0) {
        const liveRes = await client.query<{ id: string }>(
          `SELECT id FROM public.crm_companies WHERE archived_at IS NULL AND id = ANY($1::uuid[])`,
          [candidateIds],
        );
        const liveIds = new Set(liveRes.rows.map((r) => r.id));
        for (const [srcId, entry] of idMap.entries()) {
          if (liveIds.has(entry.target_record_id) && !companyIdByExtId.has(srcId)) {
            companyIdByExtId.set(srcId, entry.target_record_id);
          }
        }
      }
    }
  }

  if (missingDealExtIds.size > 0) {
    const dIds = [...missingDealExtIds];
    const dRes = await client.query<{ id: string; ext_id: string }>(
      `SELECT id, custom_fields->'external_refs'->>$1 AS ext_id
       FROM public.crm_deals
       WHERE archived_at IS NULL
         AND custom_fields->'external_refs'->>$1 = ANY($2::text[])`,
      [extRefKey, dIds],
    );
    for (const r of dRes.rows) {
      if (r.ext_id && !dealMap.has(r.ext_id)) dealMap.set(r.ext_id, r.id);
    }
    const stillMissingD = dIds.filter((id) => !dealMap.has(id));
    if (stillMissingD.length > 0) {
      const idMap = await lookupSourceIdentitiesTx(client, {
        sourceProvider,
        sourceObjectType: 'deal',
        sourceRecordIds: stillMissingD,
      });
      const candidateIds = [...new Set([...idMap.values()].map((e) => e.target_record_id))];
      if (candidateIds.length > 0) {
        const liveRes = await client.query<{ id: string }>(
          `SELECT id FROM public.crm_deals WHERE archived_at IS NULL AND id = ANY($1::uuid[])`,
          [candidateIds],
        );
        const liveIds = new Set(liveRes.rows.map((r) => r.id));
        for (const [srcId, entry] of idMap.entries()) {
          if (liveIds.has(entry.target_record_id) && !dealMap.has(srcId)) {
            dealMap.set(srcId, entry.target_record_id);
          }
        }
      }
    }
  }

  const resolved: Array<{
    row: StandaloneListRow;
    resolvedTargetObject: 'company' | 'person' | 'deal';
    recordId: string | null;
    dryTargetKey: string | null;
    matchReason: string;
    sourceExternalId: string | null;
  }> = [];
  let listEntriesOrphaned = 0;

  for (const row of rows) {
    let resolvedTargetObject: 'company' | 'person' | 'deal' =
      row.targetObject === 'auto' ? 'person' : row.targetObject;
    let recordId: string | null = null;
    let dryTargetKey: string | null = null;
    let matchReason = 'external_id';

    const tryPerson = (): boolean => {
      if (row.externalId) {
        const id = personIdByExtId.get(row.externalId);
        if (id) {
          resolvedTargetObject = 'person';
          recordId = id;
          matchReason = 'external_id';
          return true;
        }
        if (dryRun && dryPersonKeyByExtId.has(row.externalId)) {
          resolvedTargetObject = 'person';
          dryTargetKey = dryPersonKeyByExtId.get(row.externalId)!;
          matchReason = 'external_id';
          return true;
        }
      }
      for (const em of row.emails) {
        const id = personIdByEmail.get(em);
        if (id) {
          resolvedTargetObject = 'person';
          recordId = id;
          matchReason = 'email';
          return true;
        }
        if (dryRun && dryPersonKeyByEmail.has(em)) {
          resolvedTargetObject = 'person';
          dryTargetKey = dryPersonKeyByEmail.get(em)!;
          matchReason = 'email';
          return true;
        }
      }
      return false;
    };

    const tryCompany = (): boolean => {
      if (row.externalId) {
        const id = companyIdByExtId.get(row.externalId);
        if (id) {
          resolvedTargetObject = 'company';
          recordId = id;
          matchReason = 'external_id';
          return true;
        }
        if (dryRun && dryCompanyKeyByExtId.has(row.externalId)) {
          resolvedTargetObject = 'company';
          dryTargetKey = dryCompanyKeyByExtId.get(row.externalId)!;
          matchReason = 'external_id';
          return true;
        }
      }
      for (const dom of row.domains) {
        const id = companyIdByDomain.get(dom);
        if (id) {
          resolvedTargetObject = 'company';
          recordId = id;
          matchReason = 'domain';
          return true;
        }
        if (dryRun && dryCompanyKeyByDomain.has(dom)) {
          resolvedTargetObject = 'company';
          dryTargetKey = dryCompanyKeyByDomain.get(dom)!;
          matchReason = 'domain';
          return true;
        }
      }
      return false;
    };

    const tryDeal = (): boolean => {
      if (row.externalId) {
        const id = dealMap.get(row.externalId);
        if (id) {
          resolvedTargetObject = 'deal';
          recordId = id;
          matchReason = 'external_id';
          return true;
        }
        if (dryRun && dryDealMap.has(row.externalId)) {
          resolvedTargetObject = 'deal';
          dryTargetKey = dryDealMap.get(row.externalId)!;
          matchReason = 'external_id';
          return true;
        }
      }
      return false;
    };

    let matched = false;
    if (row.targetObject === 'person') {
      matched = tryPerson();
    } else if (row.targetObject === 'company') {
      matched = tryCompany();
    } else if (row.targetObject === 'deal') {
      matched = tryDeal();
    } else {
      matched = tryPerson() || tryCompany() || tryDeal();
    }

    const itemExternalId = row.entryExternalId ?? row.externalId;
    if (!matched) {
      listEntriesOrphaned += 1;
      const targetRef = row.externalId ?? row.email ?? row.domain ?? '(missing ref)';
      const reason = `Unresolved ${resolvedTargetObject} "${targetRef}" for list "${row.listName}"`;
      pushOrphanedAssociation(txCtx, {
        entity_type: 'list_entry',
        source_row_number: row.sourceRowNumber,
        source_external_id: itemExternalId,
        target_entity_type: resolvedTargetObject,
        target_ref: targetRef,
        reason,
      });
      pushJobItem(txCtx, {
        entityType: 'list_entry',
        action: 'orphaned',
        recordId: null,
        sourceRowNumber: row.sourceRowNumber,
        sourceExternalId: itemExternalId,
        reasonCode: 'unresolved_list_target',
        errorMessage: reason,
        beforeSnapshot: null,
        recordUpdatedAtAfter: null,
        matchReason: null,
      });
      continue;
    }

    resolved.push({
      row,
      resolvedTargetObject,
      recordId,
      dryTargetKey,
      matchReason,
      sourceExternalId: itemExternalId,
    });
  }

  const uniqueLists = new Map<string, { slug: string; name: string; target: 'company' | 'person' | 'deal' }>();
  for (const item of resolved) {
    if (!uniqueLists.has(item.row.listSlug)) {
      uniqueLists.set(item.row.listSlug, {
        slug: item.row.listSlug,
        name: item.row.listName,
        target: item.resolvedTargetObject,
      });
    }
  }

  if (uniqueLists.size === 0) {
    return {
      listsCreated: 0,
      listEntriesCreated: 0,
      listEntriesUpdated: 0,
      listEntriesUnchanged: 0,
      listEntriesSkipped: 0,
      listEntriesOrphaned,
    };
  }

  // Batch-load existing lists AND existing list entries with entry_values_json + updated_at (0 DB loops!)
  const existingListsRes = await client.query<{ id: string; slug: string }>(
    `SELECT id, slug FROM public.crm_lists WHERE slug = ANY($1::text[])`,
    [[...uniqueLists.keys()]],
  );
  const existingListIdBySlug = new Map(existingListsRes.rows.map((r) => [r.slug, r.id]));
  const existingListIds = [...existingListIdBySlug.values()];
  const existingEntryByListRecord = new Map<
    string,
    { id: string; list_id: string; record_id: string; entry_values_json: Record<string, unknown>; updated_at: string }
  >();
  if (existingListIds.length > 0) {
    const existingEntriesRes = await client.query<{
      id: string;
      list_id: string;
      record_id: string;
      entry_values_json: Record<string, unknown> | null;
      updated_at: string;
    }>(
      `SELECT id, list_id, record_id, entry_values_json, updated_at::text
       FROM public.crm_list_entries
       WHERE list_id = ANY($1::uuid[])`,
      [existingListIds],
    );
    for (const r of existingEntriesRes.rows) {
      existingEntryByListRecord.set(`${r.list_id}:${r.record_id}`, {
        id: r.id,
        list_id: r.list_id,
        record_id: r.record_id,
        entry_values_json:
          r.entry_values_json && typeof r.entry_values_json === 'object' && !Array.isArray(r.entry_values_json)
            ? r.entry_values_json
            : {},
        updated_at: r.updated_at,
      });
    }
  }

  const buildSemanticIncomingValues = (row: StandaloneListRow): Record<string, unknown> => ({
    ...row.entryValues,
    ...(row.entryExternalId ? { source_entry_id: row.entryExternalId } : {}),
  });

  const emitRepeatedListMembershipConflict = (
    item: (typeof resolved)[number],
    existingEntryExternalId: string,
    existingRecordId: string | null,
  ): void => {
    const incomingEntryId = item.row.entryExternalId!;
    const message = `${input.source}: repeated list membership for list "${item.row.listName}" (entry "${incomingEntryId}" conflicts with entry "${existingEntryExternalId}" targeting the same record) is unsupported because Archway enforces UNIQUE (org_id, list_id, record_id) single-entry-per-record-per-list membership`;
    const conflict: MigrationConflict = {
      object: 'list_entry',
      reason: 'repeated_list_membership_unsupported',
      code: 'repeated_list_membership_unsupported',
      incoming_title: item.row.listName,
      incoming_external_id: incomingEntryId,
      source_row_number: item.row.sourceRowNumber,
      message,
      proposed_resolution:
        'Consolidate repeated list entries for the same record into one row per (list, record), or model multiple engagements per record as deals/custom records.',
      matched_ids: existingRecordId ? [existingRecordId] : item.recordId ? [item.recordId] : [],
      existing_external_ids: [existingEntryExternalId],
      action: 'skipped',
    };
    txCtx.preRecordedConflictJobItems?.add(conflict);
    txCtx.conflicts.push(conflict);
    txCtx.warnings.push(message);
    pushJobItem(txCtx, {
      entityType: 'list_entry',
      action: 'rejected',
      recordId: existingRecordId,
      sourceRowNumber: item.row.sourceRowNumber,
      sourceExternalId: incomingEntryId,
      reasonCode: 'repeated_list_membership_unsupported',
      errorMessage: message,
      beforeSnapshot: null,
      recordUpdatedAtAfter: null,
      matchReason: 'list_membership',
    });
  };

  if (dryRun) {
    const newListsCount = [...uniqueLists.keys()].filter((s) => !existingListIdBySlug.has(s)).length;
    const seenEntryByKey = new Map<string, { entryExternalId: string | null; sourceRowNumber: number }>();
    let listEntriesCreated = 0;
    let listEntriesUpdated = 0;
    let listEntriesUnchanged = 0;
    let listEntriesSkipped = 0;

    for (const item of resolved) {
      const targetKey =
        item.recordId ??
        item.dryTargetKey ??
        item.row.externalId ??
        item.row.email ??
        item.row.domain ??
        String(item.row.sourceRowNumber);
      const exListId = existingListIdBySlug.get(item.row.listSlug);
      const existingEntry =
        exListId && item.recordId ? existingEntryByListRecord.get(`${exListId}:${item.recordId}`) : undefined;
      if (existingEntry) {
        const existingSourceEntryId =
          typeof existingEntry.entry_values_json.source_entry_id === 'string' &&
          existingEntry.entry_values_json.source_entry_id.trim()
            ? existingEntry.entry_values_json.source_entry_id.trim()
            : null;
        if (
          existingSourceEntryId &&
          item.row.entryExternalId &&
          existingSourceEntryId !== item.row.entryExternalId
        ) {
          emitRepeatedListMembershipConflict(item, existingSourceEntryId, existingEntry.id);
          continue;
        }
      }

      const dedupeKey = `${item.row.listSlug}:${targetKey}`;
      const seenFirst = seenEntryByKey.get(dedupeKey);
      if (seenFirst) {
        if (
          seenFirst.entryExternalId &&
          item.row.entryExternalId &&
          seenFirst.entryExternalId !== item.row.entryExternalId
        ) {
          emitRepeatedListMembershipConflict(item, seenFirst.entryExternalId, existingEntry?.id ?? null);
          continue;
        }
        listEntriesSkipped += 1;
        pushJobItem(txCtx, {
          entityType: 'list_entry',
          action: 'skipped',
          recordId: null,
          sourceRowNumber: item.row.sourceRowNumber,
          sourceExternalId: item.sourceExternalId,
          reasonCode: 'duplicate_in_batch',
          errorMessage: `Duplicate membership for list "${item.row.listName}" within batch`,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
          matchReason: 'list_membership',
        });
        continue;
      }
      seenEntryByKey.set(dedupeKey, {
        entryExternalId: item.row.entryExternalId,
        sourceRowNumber: item.row.sourceRowNumber,
      });

      if (existingEntry) {
        const semanticIncoming = buildSemanticIncomingValues(item.row);
        const changedFields = listChangedJsonObjectKeys(existingEntry.entry_values_json, semanticIncoming, {
          ignoreKeys: LIST_ENTRY_INTERNAL_META_KEYS,
        });

        if (dedupeStrategy === 'fail') {
          const message = `${input.source}: duplicate list entry for list "${item.row.listName}" matched existing entry ${existingEntry.id} under dedupe_strategy=fail`;
          txCtx.dedupeConflicts?.push({
            entity_type: 'list_entry',
            source_row_number: item.row.sourceRowNumber,
            source_external_id: item.sourceExternalId,
            matched_record_id: existingEntry.id,
            match_key: `${item.row.listSlug}:${existingEntry.record_id}`,
            reason: 'duplicate_record',
            message,
          });
          pushJobItem(txCtx, {
            entityType: 'list_entry',
            action: 'rejected',
            recordId: existingEntry.id,
            sourceRowNumber: item.row.sourceRowNumber,
            sourceExternalId: item.sourceExternalId,
            reasonCode: 'dedupe_conflict',
            errorMessage: message,
            beforeSnapshot: null,
            recordUpdatedAtAfter: null,
            targetUpdatedAt: existingEntry.updated_at,
            matchReason: 'list_membership',
            changedFields,
          });
          continue;
        }

        if (dedupeStrategy === 'skip') {
          listEntriesSkipped += 1;
          pushJobItem(txCtx, {
            entityType: 'list_entry',
            action: 'skipped',
            recordId: existingEntry.id,
            sourceRowNumber: item.row.sourceRowNumber,
            sourceExternalId: item.sourceExternalId,
            reasonCode: 'duplicate_skipped',
            errorMessage: `Skipped duplicate list entry for list "${item.row.listName}" matched existing entry ${existingEntry.id}`,
            beforeSnapshot: null,
            recordUpdatedAtAfter: null,
            targetUpdatedAt: existingEntry.updated_at,
            matchReason: 'list_membership',
            changedFields,
          });
          continue;
        }

        if (changedFields.length === 0) {
          listEntriesUnchanged += 1;
          pushJobItem(txCtx, {
            entityType: 'list_entry',
            action: 'unchanged',
            recordId: existingEntry.id,
            sourceRowNumber: item.row.sourceRowNumber,
            sourceExternalId: item.sourceExternalId,
            reasonCode: 'already_member',
            errorMessage: null,
            beforeSnapshot: null,
            recordUpdatedAtAfter: null,
            targetUpdatedAt: existingEntry.updated_at,
            matchReason: 'list_membership',
            changedFields: [],
          });
          continue;
        }

        listEntriesUpdated += 1;
        pushPlanDisposition(txCtx, {
          entityType: 'list_entry',
          action: 'updated',
          sourceRowNumber: item.row.sourceRowNumber,
          sourceExternalId: item.sourceExternalId,
          targetRecordId: existingEntry.id,
          targetUpdatedAt: existingEntry.updated_at,
          reasonCode: null,
          matchReason: 'list_membership',
          changedFields,
        });
        continue;
      }

      listEntriesCreated += 1;
      pushPlanDisposition(txCtx, {
        entityType: 'list_entry',
        action: 'created',
        sourceRowNumber: item.row.sourceRowNumber,
        sourceExternalId: item.sourceExternalId,
        targetRecordId: item.recordId,
        targetUpdatedAt: null,
        reasonCode: null,
        matchReason: 'new_record',
      });
    }

    return {
      listsCreated: newListsCount,
      listEntriesCreated,
      listEntriesUpdated,
      listEntriesUnchanged,
      listEntriesSkipped,
      listEntriesOrphaned,
    };
  }

  const listArr = [...uniqueLists.values()];
  const lRes = await client.query<{ id: string; slug: string; inserted: boolean; updated_at: string }>(
    `INSERT INTO public.crm_lists (org_id, slug, name, target_object_slug)
     SELECT $1, u.slug, u.name, u.target
     FROM unnest($2::text[], $3::text[], $4::text[]) AS u(slug, name, target)
     ON CONFLICT (org_id, slug) DO UPDATE SET name = public.crm_lists.name
     RETURNING id, slug, (xmax = 0) AS inserted, updated_at::text`,
    [
      ctx.orgId,
      listArr.map((l) => l.slug),
      listArr.map((l) => l.name),
      listArr.map((l) => l.target),
    ],
  );
  const listIdBySlug = new Map(lRes.rows.map((r) => [r.slug, r.id]));
  let listsCreated = 0;
  for (const r of lRes.rows) {
    if (r.inserted) {
      listsCreated += 1;
      pushJobItem(txCtx, {
        entityType: 'list',
        action: 'created',
        recordId: r.id,
        sourceRowNumber: null,
        sourceExternalId: r.slug,
        reasonCode: null,
        errorMessage: null,
        beforeSnapshot: null,
        recordUpdatedAtAfter: r.updated_at,
      });
    }
  }

  const entriesToInsert = new Map<
    string,
    { listId: string; recordId: string; values: Record<string, unknown>; rowNum: number; extId: string | null }
  >();
  const entriesToUpdate: Array<{
    entryId: string;
    recordId: string;
    beforeValues: Record<string, unknown>;
    nextValues: Record<string, unknown>;
    rowNum: number;
    extId: string | null;
  }> = [];
  const seenCommitEntryByKey = new Map<string, { entryExternalId: string | null; sourceRowNumber: number }>();
  let listEntriesCreated = 0;
  let listEntriesUpdated = 0;
  let listEntriesUnchanged = 0;
  let listEntriesSkipped = 0;

  for (const item of resolved) {
    const listId = listIdBySlug.get(item.row.listSlug);
    if (!listId || !item.recordId) continue;
    const key = `${listId}:${item.recordId}`;
    const existingEntry = existingEntryByListRecord.get(key);
    if (existingEntry) {
      const existingSourceEntryId =
        typeof existingEntry.entry_values_json.source_entry_id === 'string' &&
        existingEntry.entry_values_json.source_entry_id.trim()
          ? existingEntry.entry_values_json.source_entry_id.trim()
          : null;
      if (
        existingSourceEntryId &&
        item.row.entryExternalId &&
        existingSourceEntryId !== item.row.entryExternalId
      ) {
        emitRepeatedListMembershipConflict(item, existingSourceEntryId, existingEntry.id);
        continue;
      }
    }

    const seenFirst = seenCommitEntryByKey.get(key);
    if (seenFirst) {
      if (
        seenFirst.entryExternalId &&
        item.row.entryExternalId &&
        seenFirst.entryExternalId !== item.row.entryExternalId
      ) {
        emitRepeatedListMembershipConflict(item, seenFirst.entryExternalId, existingEntry?.id ?? null);
        continue;
      }
      listEntriesSkipped += 1;
      pushJobItem(txCtx, {
        entityType: 'list_entry',
        action: 'skipped',
        recordId: null,
        sourceRowNumber: item.row.sourceRowNumber,
        sourceExternalId: item.sourceExternalId,
        reasonCode: 'duplicate_in_batch',
        errorMessage: `Duplicate membership for list "${item.row.listName}" within batch`,
        beforeSnapshot: null,
        recordUpdatedAtAfter: null,
      });
      continue;
    }
    seenCommitEntryByKey.set(key, {
      entryExternalId: item.row.entryExternalId,
      sourceRowNumber: item.row.sourceRowNumber,
    });

    const semanticIncoming = buildSemanticIncomingValues(item.row);
    if (existingEntry) {
      const changedFields = listChangedJsonObjectKeys(existingEntry.entry_values_json, semanticIncoming, {
        ignoreKeys: LIST_ENTRY_INTERNAL_META_KEYS,
      });

      if (dedupeStrategy === 'fail') {
        const message = `${input.source}: duplicate list entry for list "${item.row.listName}" matched existing entry ${existingEntry.id} under dedupe_strategy=fail`;
        txCtx.dedupeConflicts?.push({
          entity_type: 'list_entry',
          source_row_number: item.row.sourceRowNumber,
          source_external_id: item.sourceExternalId,
          matched_record_id: existingEntry.id,
          match_key: `${item.row.listSlug}:${existingEntry.record_id}`,
          reason: 'duplicate_record',
          message,
        });
        pushJobItem(txCtx, {
          entityType: 'list_entry',
          action: 'rejected',
          recordId: existingEntry.id,
          sourceRowNumber: item.row.sourceRowNumber,
          sourceExternalId: item.sourceExternalId,
          reasonCode: 'dedupe_conflict',
          errorMessage: message,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
        });
        continue;
      }

      if (dedupeStrategy === 'skip') {
        listEntriesSkipped += 1;
        pushJobItem(txCtx, {
          entityType: 'list_entry',
          action: 'skipped',
          recordId: existingEntry.id,
          sourceRowNumber: item.row.sourceRowNumber,
          sourceExternalId: item.sourceExternalId,
          reasonCode: 'duplicate_skipped',
          errorMessage: `Skipped duplicate list entry for list "${item.row.listName}" matched existing entry ${existingEntry.id}`,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
        });
        continue;
      }

      if (changedFields.length === 0) {
        listEntriesUnchanged += 1;
        pushJobItem(txCtx, {
          entityType: 'list_entry',
          action: 'unchanged',
          recordId: existingEntry.id,
          sourceRowNumber: item.row.sourceRowNumber,
          sourceExternalId: item.sourceExternalId,
          reasonCode: 'already_member',
          errorMessage: null,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
        });
        continue;
      }

      entriesToUpdate.push({
        entryId: existingEntry.id,
        recordId: existingEntry.record_id,
        beforeValues: existingEntry.entry_values_json,
        nextValues: {
          ...existingEntry.entry_values_json,
          ...semanticIncoming,
          migrated_from: input.source,
          import_batch_id: importBatchId,
        },
        rowNum: item.row.sourceRowNumber,
        extId: item.sourceExternalId,
      });
      continue;
    }

    entriesToInsert.set(key, {
      listId,
      recordId: item.recordId,
      values: { ...semanticIncoming, migrated_from: input.source, import_batch_id: importBatchId },
      rowNum: item.row.sourceRowNumber,
      extId: item.sourceExternalId,
    });
  }

  if (entriesToUpdate.length > 0) {
    const updRes = await client.query<{ id: string; updated_at: string }>(
      `UPDATE public.crm_list_entries AS e
       SET entry_values_json = u.vals,
           updated_at = now()
       FROM unnest($1::uuid[], $2::jsonb[]) AS u(id, vals)
       WHERE e.id = u.id
       RETURNING e.id, e.updated_at::text`,
      [entriesToUpdate.map((e) => e.entryId), entriesToUpdate.map((e) => JSON.stringify(e.nextValues))],
    );
    const updatedAtById = new Map(updRes.rows.map((r) => [r.id, r.updated_at]));
    for (const upd of entriesToUpdate) {
      const updatedAt = updatedAtById.get(upd.entryId);
      if (!updatedAt) continue;
      listEntriesUpdated += 1;
      pushJobItem(txCtx, {
        entityType: 'list_entry',
        action: 'updated',
        recordId: upd.entryId,
        sourceRowNumber: upd.rowNum,
        sourceExternalId: upd.extId,
        reasonCode: null,
        errorMessage: null,
        beforeSnapshot: { entry_values_json: upd.beforeValues },
        recordUpdatedAtAfter: updatedAt,
      });
    }
  }

  const entries = [...entriesToInsert.values()];
  if (entries.length > 0) {
    const eRes = await client.query<{ id: string; list_id: string; record_id: string; updated_at: string }>(
      `INSERT INTO public.crm_list_entries (org_id, list_id, record_id, entry_values_json, added_by)
       SELECT $1, u.list_id, u.record_id, u.vals, $5
       FROM unnest($2::uuid[], $3::uuid[], $4::jsonb[]) AS u(list_id, record_id, vals)
       ON CONFLICT (org_id, list_id, record_id) DO NOTHING
       RETURNING id, list_id, record_id, updated_at::text`,
      [
        ctx.orgId,
        entries.map((e) => e.listId),
        entries.map((e) => e.recordId),
        entries.map((e) => JSON.stringify(e.values)),
        ctx.actorId,
      ],
    );
    const insertedKeys = new Set<string>();
    for (const r of eRes.rows) {
      listEntriesCreated += 1;
      const key = `${r.list_id}:${r.record_id}`;
      insertedKeys.add(key);
      const src = entriesToInsert.get(key);
      pushJobItem(txCtx, {
        entityType: 'list_entry',
        action: 'created',
        recordId: r.id,
        sourceRowNumber: src?.rowNum ?? null,
        sourceExternalId: src?.extId ?? null,
        reasonCode: null,
        errorMessage: null,
        beforeSnapshot: null,
        recordUpdatedAtAfter: r.updated_at,
      });
    }
    for (const [key, src] of entriesToInsert.entries()) {
      if (!insertedKeys.has(key)) {
        listEntriesUnchanged += 1;
        pushJobItem(txCtx, {
          entityType: 'list_entry',
          action: 'unchanged',
          recordId: src.recordId,
          sourceRowNumber: src.rowNum,
          sourceExternalId: src.extId,
          reasonCode: 'already_member',
          errorMessage: null,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
        });
      }
    }
  }

  return {
    listsCreated,
    listEntriesCreated,
    listEntriesUpdated,
    listEntriesUnchanged,
    listEntriesSkipped,
    listEntriesOrphaned,
  };
}

async function runMigrationPipelineTx(
  pool: Pool,
  client: PoolClient,
  ctx: ActorContext,
  job: MigrationV2Job,
  chunks: readonly RawChunkRow[],
  options: MigrationV2Options,
  opts: { dryRun: boolean; quotaCache: OrgQuotaCache; jobWideGuards?: MigrationJobWideGuards | null },
): Promise<{
  companiesCreated: number;
  companiesUpdated: number;
  companiesUnchanged: number;
  companiesSkipped: number;
  peopleCreated: number;
  peopleUpdated: number;
  peopleUnchanged: number;
  peopleSkipped: number;
  dealsCreated: number;
  dealsUpdated: number;
  dealsUnchanged: number;
  dealsSkipped: number;
  activitiesCreated: number;
  activitiesSkipped: number;
  activitiesOrphaned: number;
  tasksCreated: number;
  tasksSkipped: number;
  tasksOrphaned: number;
  listsCreated: number;
  listEntriesCreated: number;
  listEntriesUpdated: number;
  listEntriesUnchanged: number;
  listEntriesSkipped: number;
  listEntriesOrphaned: number;
  inlineListEntriesCreated: number;
  sourceRowsByEntity: Record<MigrationV2ChunkEntityType, number>;
  customFieldsToRegister: InferredCustomFieldMetadata[];
  customFieldsRegistered: Array<{ object_slug: string; slug: string; label: string; field_type: string }>;
  unmappedOwners: string[];
  suppressedContacts: number;
  suppressedEmails: string[];
  totalDealAmountByCurrency: Record<string, number>;
  wonRevenueByQuarter: Record<string, Record<string, number>>;
  stageDistribution: MigrationStageDistributionEntry[];
  orphanedAssociations: MigrationV2OrphanedAssociation[];
  conflicts: MigrationConflict[];
  dedupeConflicts: MigrationDedupeConflict[];
  contentFidelity: MigrationContentFidelitySummary;
  warnings: string[];
  jobItems: MigrationJobItemRecordInput[];
  planDispositions: MigrationPlanDisposition[];
  netInsertedRecords: number;
}> {
  const combineByEntity = (entityType: MigrationV2ChunkEntityType) =>
    combineCsvChunks(
      chunks
        .filter((c) => c.entity_type === entityType)
        .map((c) => ({
          chunkIndex: Number(c.chunk_index),
          csvText: c.payload_csv,
          rowStart: Number(c.row_start),
        })),
      { requireMatchingHeaders: true },
    );

  let combinedCompany: { csvText: string; totalDataRows: number; rowOrigins: CombinedCsvRowOrigin[] };
  let combinedPerson: { csvText: string; totalDataRows: number; rowOrigins: CombinedCsvRowOrigin[] };
  let combinedDeal: { csvText: string; totalDataRows: number; rowOrigins: CombinedCsvRowOrigin[] };
  let combinedActivity: { csvText: string; totalDataRows: number; rowOrigins: CombinedCsvRowOrigin[] };
  let combinedList: { csvText: string; totalDataRows: number; rowOrigins: CombinedCsvRowOrigin[] };

  try {
    combinedCompany = combineByEntity('company');
    combinedPerson = combineByEntity('person');
    combinedDeal = combineByEntity('deal');
    combinedActivity = combineByEntity('activity');
    combinedList = combineByEntity('list');
  } catch (err) {
    if (err instanceof CsvMalformedError) {
      const code =
        err.details && typeof err.details === 'object' && (err.details as Record<string, unknown>).code === 'INCOMPATIBLE_CHUNK_HEADERS'
          ? 'INCOMPATIBLE_CHUNK_HEADERS'
          : 'MALFORMED_CSV';
      throw new CrmDomainError(422, code, err.message, err.details);
    }
    throw err;
  }

  const originsByEntity: Record<MigrationV2ChunkEntityType, readonly CombinedCsvRowOrigin[]> = {
    company: combinedCompany.rowOrigins,
    person: combinedPerson.rowOrigins,
    deal: combinedDeal.rowOrigins,
    activity: combinedActivity.rowOrigins,
    list: combinedList.rowOrigins,
  };
  const resolveRowOrigin = (
    entityType: MigrationV2ChunkEntityType,
    combinedRowNumber: number | null | undefined,
  ): { chunkIndex: number | null; sourceRowNumber: number | null } => {
    if (combinedRowNumber === null || combinedRowNumber === undefined || !Number.isInteger(combinedRowNumber)) {
      return { chunkIndex: null, sourceRowNumber: null };
    }
    const origin = originsByEntity[entityType]?.[combinedRowNumber - 1];
    if (!origin) return { chunkIndex: null, sourceRowNumber: combinedRowNumber };
    return { chunkIndex: origin.chunkIndex, sourceRowNumber: origin.globalRowNumber };
  };

  let resolvedPipelineSlug = options.default_pipeline_slug?.trim() || undefined;
  const activePipelines: PipelineRef[] = [];
  const stagesByPipeline = new Map<string, PipelineStageRef[]>();
  const preParseWarnings: string[] = [];

  if (combinedDeal.csvText.trim()) {
    const pipelineStagesRes = await client.query<{
      pipeline_slug: string;
      pipeline_name: string;
      slug: string | null;
      name: string | null;
      stage_category: 'open' | 'won' | 'lost' | null;
      position: number | null;
      probability_bps: number | null;
    }>(
      `SELECT p.slug AS pipeline_slug, p.name AS pipeline_name,
              s.slug, s.name, s.stage_category, s.position, s.probability_bps
       FROM public.crm_pipelines p
       LEFT JOIN public.crm_pipeline_stages s
         ON s.org_id = p.org_id AND s.pipeline_id = p.id
       WHERE p.archived_at IS NULL
       ORDER BY ${canonicalDefaultPipelineOrderSql('p')}, s.position ASC, s.slug ASC`,
    );
    const seenPipelines = new Set<string>();
    for (const row of pipelineStagesRes.rows) {
      if (!seenPipelines.has(row.pipeline_slug)) {
        seenPipelines.add(row.pipeline_slug);
        activePipelines.push({ slug: row.pipeline_slug, name: row.pipeline_name });
        stagesByPipeline.set(row.pipeline_slug, []);
      }
      if (row.slug !== null) {
        const list = stagesByPipeline.get(row.pipeline_slug)!;
        list.push({
          slug: row.slug,
          name: row.name ?? row.slug,
          stage_category: row.stage_category ?? 'open',
          position: row.position ?? list.length,
          probability_bps: row.probability_bps !== null ? Number(row.probability_bps) : null,
        });
      }
    }
    const activeDefaultPipelineSlug = activePipelines[0]?.slug ?? 'sales';
    if (!resolvedPipelineSlug) {
      resolvedPipelineSlug = activeDefaultPipelineSlug;
    } else if (activePipelines.length > 0) {
      const matchedDefault = resolveImportedPipelineSlug(resolvedPipelineSlug, activePipelines, stagesByPipeline);
      if (matchedDefault.slug) {
        resolvedPipelineSlug = matchedDefault.slug;
      } else {
        preParseWarnings.push(
          `${job.source}: unknown default pipeline "${resolvedPipelineSlug}" (falling back to active default pipeline "${activeDefaultPipelineSlug}")`,
        );
        resolvedPipelineSlug = activeDefaultPipelineSlug;
      }
    }
  }

  const defaultStages = resolvedPipelineSlug ? (stagesByPipeline.get(resolvedPipelineSlug) ?? []) : [];
  const preserveSchema = Boolean(options.preserve_custom_schema || options.create_missing_custom_fields);
  const parseOpts = {
    defaultPipelineSlug: resolvedPipelineSlug,
    validPipelines: activePipelines,
    validStages: defaultStages,
    validStagesByPipeline: stagesByPipeline,
    numberFormat: options.number_format,
    dateFormat: options.date_format,
    timezone: options.timezone,
    stageMap: options.stage_map,
    ownerMap: options.owner_map,
    pipelineMap: options.pipeline_map,
    preserveCustomSchema: preserveSchema,
    columnMaps: options.column_maps,
    confirmAmbiguousMatches: options.confirm_ambiguous_matches,
    deferUnqualifiedMoneyPrecision: true,
  };

  let bundle: ReturnType<typeof parseIncumbentCrmExport<MigrationImportSource>>;
  let parsedActivities: ReturnType<typeof parseIncumbentActivitiesCsv<MigrationImportSource>>;
  let parsedLists: ReturnType<typeof parseStandaloneListsCsv>;
  try {
    bundle = parseIncumbentCrmExport<MigrationImportSource>(
      job.source,
      {
        companiesCsv: combinedCompany.csvText || undefined,
        peopleCsv: combinedPerson.csvText || undefined,
        dealsCsv: combinedDeal.csvText || undefined,
      },
      parseOpts,
    );
    parsedActivities = parseIncumbentActivitiesCsv<MigrationImportSource>(
      job.source,
      combinedActivity.csvText,
      parseOpts,
    );
    parsedLists = parseStandaloneListsCsv(
      job.source,
      combinedList.csvText,
      options.column_maps?.list,
      {
        targetListName: options.target_list_name ?? options.list_name,
        listFilename: options.list_filename,
      },
    );
  } catch (err) {
    if (err instanceof CsvMalformedError) {
      throw new CrmDomainError(422, 'MALFORMED_CSV', err.message, err.details);
    }
    throw err;
  }

  const importBatchId = `migv2_${job.id}`;
  const migCtx: ActorContext = { ...ctx, sourceKind: 'bulk' };
  const quotaPolicy = !opts.dryRun ? await getOrgQuotas(pool, opts.quotaCache, ctx.orgId) : null;
  const initialActiveRecords = !opts.dryRun ? await countActiveRecordsTx(client) : 0;

  const jobItems: MigrationJobItemRecordInput[] = [];
  const planDispositions: MigrationPlanDisposition[] = [];
  const dedupeConflicts: MigrationDedupeConflict[] = [];
  const orphanedAssociations: MigrationV2OrphanedAssociation[] = [];

  const txCtx: MigrationTxContext = {
    client,
    ctx,
    migCtx,
    input: {
      source: job.source,
      defaultPipelineSlug: resolvedPipelineSlug,
      companiesCsv: combinedCompany.csvText || undefined,
      peopleCsv: combinedPerson.csvText || undefined,
      dealsCsv: combinedDeal.csvText || undefined,
      dryRun: opts.dryRun,
      numberFormat: options.number_format,
      dateFormat: options.date_format,
      timezone: options.timezone,
      confirmAmbiguousMatches: options.confirm_ambiguous_matches,
      dedupeStrategy: options.dedupe_strategy,
      stageMap: options.stage_map,
      ownerMap: options.owner_map,
      pipelineMap: options.pipeline_map,
      preserveCustomSchema: preserveSchema,
      columnMaps: options.column_maps,
    },
    dryRun: opts.dryRun,
    confirmAmbiguous: options.confirm_ambiguous_matches,
    dedupeStrategy: options.dedupe_strategy,
    importBatchId,
    extRefKey: `${job.source}_id`,
    resolvedPipelineSlug,
    stagesByPipeline,
    bundle,
    warnings: [...preParseWarnings, ...bundle.warnings, ...parsedActivities.warnings, ...parsedLists.warnings],
    conflicts: [
      ...(bundle.conflicts as MigrationConflict[]),
      ...(parsedActivities.conflicts as MigrationConflict[]),
    ],
    totalDealAmountByCurrency: {},
    wonRevenueByQuarterRaw: {},
    unattributedWonCents: 0,
    stageDistributionMap: new Map(),
    quotaPolicy,
    initialActiveRecords,
    netInsertedRecords: 0,
    pendingRecordLinks: new Map(),
    companyIdByDomain: new Map(),
    companyIdByName: new Map(),
    companyIdByExtId: new Map(),
    dryCompanyKeyByDomain: new Map(),
    dryCompanyKeyByName: new Map(),
    dryCompanyKeyByExtId: new Map(),
    personIdByEmail: new Map(),
    personIdByExtId: new Map(),
    dryPersonKeyByEmail: new Map(),
    dryPersonKeyByExtId: new Map(),
    dealIdByExtId: new Map(),
    dryDealKeyByExtId: new Map(),
    migrationJobId: job.id,
    jobItems,
    planDispositions,
    dedupeConflicts,
    orphanedAssociations,
    resolveRowOrigin,
    jobWideGuards: opts.jobWideGuards ?? null,
    preRecordedConflictJobItems: new WeakSet<MigrationConflict>(),
    auditObjSlugs: [],
    auditRecIds: [],
    auditActions: [],
    auditChanges: [],
  };

  for (const c of bundle.conflicts) {
    if (c.object === 'deal' && (c.reason === 'unmapped_stage' || c.reason === 'ambiguous_stage')) {
      recordStageDistribution(txCtx, {
        sourceStage: c.incoming_stage,
        pipelineSlug: resolvedPipelineSlug ?? 'sales',
        stageSlug: null,
        status: 'unmapped',
        requiresMapping: true,
        currency: c.incoming_currency ?? 'USD',
        amountCents: c.incoming_amount_cents ?? 0,
      });
    }
  }

  // Register custom fields first when preserve_custom_schema / create_missing_custom_fields is enabled
  const customFieldResult = preserveSchema
    ? await resolveMissingCustomFieldsTx(client, ctx.orgId, bundle.inferredCustomFields, {
        apply: !opts.dryRun,
        jobItems,
      })
    : { toRegister: [] as InferredCustomFieldMetadata[], registered: [] };

  // Record parser-skipped rows explicitly in jobItems (NEVER silently drop source rows!)
  for (const skipped of [...bundle.skippedRows, ...parsedActivities.skippedRows]) {
    pushJobItem(txCtx, {
      entityType: skipped.object,
      action: 'skipped',
      recordId: null,
      sourceRowNumber: skipped.source_row_number,
      sourceExternalId: skipped.source_external_id,
      reasonCode: skipped.reason_code,
      errorMessage: skipped.message,
      beforeSnapshot: null,
      recordUpdatedAtAfter: null,
    });
  }
  for (const skippedList of parsedLists.skippedRows) {
    pushJobItem(txCtx, {
      entityType: 'list_entry',
      action: 'skipped',
      recordId: null,
      sourceRowNumber: skippedList.sourceRowNumber,
      sourceExternalId: null,
      reasonCode: skippedList.reasonCode,
      errorMessage: skippedList.message,
      beforeSnapshot: null,
      recordUpdatedAtAfter: null,
    });
  }

  // Strict dependency order: company -> person -> deal -> activity/task -> list & associations
  const { companiesCreated, companiesUpdated, companiesUnchanged, companiesSkipped } = await migrateCompaniesTx(txCtx);
  const { peopleCreated, peopleUpdated, peopleUnchanged, peopleSkipped, suppressedContacts, suppressedEmails } =
    await migratePeopleTx(txCtx);
  const { dealsCreated, dealsUpdated, dealsUnchanged, dealsSkipped } = await migrateDealsTx(txCtx);
  const actRes = await migrateActivitiesAndTasksTx(txCtx, parsedActivities.activities);
  const assocRes = await migrateAssociationsAndAuditTx(txCtx);
  const listChunkRes = await migrateStandaloneListsTx(txCtx, parsedLists.rows);

  // Record conflict/skipped rows in jobItems for complete row-level reconciliation ledger
  for (const conflict of txCtx.conflicts) {
    if (conflict.action !== 'skipped') continue;
    // consent_conflict is a warning/compliance record emitted alongside rows that are still processed
    if (conflict.reason === 'consent_conflict') continue;
    if (txCtx.preRecordedConflictJobItems?.has(conflict)) continue;
    const rawObj = conflict.object as string;
    const entityType: MigrationV2ItemEntityType =
      rawObj === 'company' || rawObj === 'person' || rawObj === 'deal' || rawObj === 'task' || rawObj === 'list_entry'
        ? (rawObj as MigrationV2ItemEntityType)
        : 'activity';
    const rowNumbers =
      Array.isArray(conflict.source_row_numbers) && conflict.source_row_numbers.length > 0
        ? conflict.source_row_numbers
        : [conflict.source_row_number ?? null];
    for (const rowNum of rowNumbers) {
      pushJobItem(txCtx, {
        entityType,
        action: 'rejected',
        recordId: null,
        sourceRowNumber: rowNum,
        sourceExternalId: conflict.incoming_external_id ?? null,
        reasonCode: conflict.code ?? conflict.reason,
        errorMessage: conflict.message ?? conflict.reason,
        beforeSnapshot: null,
        recordUpdatedAtAfter: null,
      });
    }
  }

  const resolvedConflicts: MigrationConflict[] = txCtx.conflicts.map((conflict) => {
    const rawObj = conflict.object as string;
    // Job-wide guard conflicts already carry global source_row_numbers across all chunks
    if (
      txCtx.preRecordedConflictJobItems?.has(conflict) &&
      (conflict.reason === 'duplicate_deal_conflict' ||
        conflict.reason === 'identity_conflict' ||
        conflict.reason === 'existing_has_external_id' ||
        conflict.reason === 'consent_conflict')
    ) {
      return conflict;
    }
    const originEntity: MigrationV2ChunkEntityType =
      rawObj === 'company' || rawObj === 'person' || rawObj === 'deal'
        ? rawObj
        : rawObj === 'list_entry'
          ? 'list'
          : 'activity';
    const nextRowNum =
      typeof conflict.source_row_number === 'number'
        ? (resolveRowOrigin(originEntity, conflict.source_row_number).sourceRowNumber ?? conflict.source_row_number)
        : conflict.source_row_number;
    const nextRowNums = Array.isArray(conflict.source_row_numbers)
      ? conflict.source_row_numbers.map((n) => resolveRowOrigin(originEntity, n).sourceRowNumber ?? n)
      : conflict.source_row_numbers;
    return {
      ...conflict,
      ...(nextRowNum !== undefined ? { source_row_number: nextRowNum } : {}),
      ...(nextRowNums !== undefined ? { source_row_numbers: nextRowNums } : {}),
    };
  });

  const unmappedOwners = [
    ...new Set([...bundle.unmappedOwners, ...parsedActivities.unmappedOwners]),
  ].sort((a, b) => a.localeCompare(b));

  const parserSkippedByObj = {
    company: bundle.skippedRows.filter((s) => s.object === 'company').length,
    person: bundle.skippedRows.filter((s) => s.object === 'person').length,
    deal: bundle.skippedRows.filter((s) => s.object === 'deal').length,
    activity: parsedActivities.skippedRows.filter((s) => s.object === 'activity').length,
    task: parsedActivities.skippedRows.filter((s) => s.object === 'task').length,
  };

  return {
    companiesCreated,
    companiesUpdated,
    companiesUnchanged,
    companiesSkipped: companiesSkipped + parserSkippedByObj.company,
    peopleCreated,
    peopleUpdated,
    peopleUnchanged,
    peopleSkipped: peopleSkipped + parserSkippedByObj.person,
    dealsCreated,
    dealsUpdated,
    dealsUnchanged,
    dealsSkipped: dealsSkipped + parserSkippedByObj.deal,
    activitiesCreated: actRes.activitiesCreated,
    activitiesSkipped: actRes.activitiesSkipped + parserSkippedByObj.activity,
    activitiesOrphaned: actRes.activitiesOrphaned,
    tasksCreated: actRes.tasksCreated,
    tasksSkipped: actRes.tasksSkipped + parserSkippedByObj.task,
    tasksOrphaned: actRes.tasksOrphaned,
    listsCreated: (opts.dryRun ? assocRes.listsPlanned : assocRes.lists) + listChunkRes.listsCreated,
    listEntriesCreated:
      (opts.dryRun ? assocRes.listMembershipsPlanned : assocRes.listEntries) + listChunkRes.listEntriesCreated,
    listEntriesUpdated: listChunkRes.listEntriesUpdated,
    listEntriesUnchanged: listChunkRes.listEntriesUnchanged,
    listEntriesSkipped: listChunkRes.listEntriesSkipped,
    listEntriesOrphaned: listChunkRes.listEntriesOrphaned,
    inlineListEntriesCreated: opts.dryRun ? assocRes.listMembershipsPlanned : assocRes.listEntries,
    sourceRowsByEntity: {
      company: combinedCompany.totalDataRows,
      person: combinedPerson.totalDataRows,
      deal: combinedDeal.totalDataRows,
      activity: combinedActivity.totalDataRows,
      list: combinedList.totalDataRows,
    },
    customFieldsToRegister: customFieldResult.toRegister,
    customFieldsRegistered: customFieldResult.registered,
    unmappedOwners,
    suppressedContacts,
    suppressedEmails,
    totalDealAmountByCurrency: txCtx.totalDealAmountByCurrency,
    wonRevenueByQuarter: sortWonRevenueByQuarter(txCtx.wonRevenueByQuarterRaw),
    stageDistribution: [...txCtx.stageDistributionMap.values()],
    orphanedAssociations,
    conflicts: resolvedConflicts,
    dedupeConflicts,
    contentFidelity: parsedActivities.contentFidelity,
    warnings: txCtx.warnings,
    jobItems,
    planDispositions,
    netInsertedRecords: txCtx.netInsertedRecords,
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveChunkEntityForItem(entityType: MigrationV2ItemEntityType): MigrationV2ChunkEntityType | null {
  if (entityType === 'company' || entityType === 'person' || entityType === 'deal' || entityType === 'activity') {
    return entityType;
  }
  if (entityType === 'task') return 'activity';
  if (entityType === 'list' || entityType === 'list_entry') return 'list';
  return null;
}

function emptyContentFidelity(): MigrationContentFidelitySummary {
  return {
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
  };
}

function mergeContentFidelity(
  a: MigrationContentFidelitySummary | null | undefined,
  b: MigrationContentFidelitySummary | null | undefined,
): MigrationContentFidelitySummary {
  const left = a ?? emptyContentFidelity();
  const right = b ?? emptyContentFidelity();
  return {
    total_rows_with_body: left.total_rows_with_body + right.total_rows_with_body,
    preserved_rows: left.preserved_rows + right.preserved_rows,
    unchanged_rows: (left.unchanged_rows ?? left.preserved_rows) + (right.unchanged_rows ?? right.preserved_rows),
    normalized_rows: (left.normalized_rows ?? 0) + (right.normalized_rows ?? 0),
    truncated_rows: (left.truncated_rows ?? 0) + (right.truncated_rows ?? 0),
    rejected_over_limit_rows: left.rejected_over_limit_rows + right.rejected_over_limit_rows,
    original_body_length: left.original_body_length + right.original_body_length,
    stored_body_length: left.stored_body_length + right.stored_body_length,
    max_original_body_length: Math.max(left.max_original_body_length, right.max_original_body_length),
    max_stored_body_length: Math.max(left.max_stored_body_length, right.max_stored_body_length),
    content_preserved: left.content_preserved && right.content_preserved,
  };
}

interface StoredPreCommitPlanPayload {
  plan_sha256: string;
  planned_rows: MigrationV2ReconciliationItemRow[];
  pre_commit_summary: {
    totals_by_entity: Record<MigrationV2ItemEntityType, MigrationV2EntityReconciliationRow>;
    orphaned_associations: MigrationV2OrphanedAssociation[];
    conflicts: MigrationConflict[];
    unmapped_owners: string[];
    stage_distribution: MigrationStageDistributionEntry[];
    suppressed_emails: string[];
    warnings: string[];
    content_fidelity: MigrationContentFidelitySummary;
  };
}

function sortReconciliationItems(
  items: readonly MigrationV2ReconciliationItemRow[],
): MigrationV2ReconciliationItemRow[] {
  return [...items].sort((a, b) => {
    const entityCmp = a.entity_type.localeCompare(b.entity_type);
    if (entityCmp !== 0) return entityCmp;
    const chunkA = a.chunk_index ?? Number.MAX_SAFE_INTEGER;
    const chunkB = b.chunk_index ?? Number.MAX_SAFE_INTEGER;
    if (chunkA !== chunkB) return chunkA - chunkB;
    const rowA = a.source_row_number ?? Number.MAX_SAFE_INTEGER;
    const rowB = b.source_row_number ?? Number.MAX_SAFE_INTEGER;
    if (rowA !== rowB) return rowA - rowB;
    return (a.source_external_id ?? '').localeCompare(b.source_external_id ?? '');
  });
}

function buildPlannedReconciliationItems(
  dispositions: readonly MigrationPlanDisposition[],
): MigrationV2ReconciliationItemRow[] {
  const rows: MigrationV2ReconciliationItemRow[] = dispositions.map((d) => ({
    entity_type: d.entity_type,
    chunk_index: d.chunk_index,
    source_row_number: d.source_row_number,
    action: d.action,
    reason_code: d.reason_code,
    source_external_id: d.source_external_id,
    record_id:
      d.action !== 'created' && d.target_record_id && UUID_RE.test(d.target_record_id) ? d.target_record_id : null,
    error_message: d.error_message ?? null,
    commit_status: 'pending',
    match_reason: d.match_reason ?? (d.action === 'created' ? 'new_record' : null),
    changed_fields: d.changed_fields ?? [],
    warnings: d.warnings ?? [],
    consent_effect: d.consent_effect ?? null,
    ...(d.identity_source_columns && Object.keys(d.identity_source_columns).length > 0
      ? { identity_source_columns: d.identity_source_columns }
      : {}),
    ...(d.source_column !== undefined ? { source_column: d.source_column } : {}),
    ...(d.original_body_length !== undefined ? { original_body_length: d.original_body_length } : {}),
    ...(d.stored_body_length !== undefined ? { stored_body_length: d.stored_body_length } : {}),
    ...(d.content_preserved !== undefined ? { content_preserved: d.content_preserved } : {}),
  }));
  return sortReconciliationItems(rows);
}

function extractStoredPreCommitPlan(rawRec: unknown): StoredPreCommitPlanPayload | null {
  if (!rawRec || typeof rawRec !== 'object' || Array.isArray(rawRec)) return null;
  const candidate = (rawRec as Record<string, unknown>).pre_commit_plan;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  const rec = candidate as Record<string, unknown>;
  if (typeof rec.plan_sha256 !== 'string' || !Array.isArray(rec.planned_rows)) return null;
  if (!rec.pre_commit_summary || typeof rec.pre_commit_summary !== 'object') return null;
  return rec as unknown as StoredPreCommitPlanPayload;
}

function filterPlannedRowsByChunkKeys(
  rows: readonly MigrationV2ReconciliationItemRow[],
  allowedChunkKeys: ReadonlySet<string>,
): MigrationV2ReconciliationItemRow[] {
  const out: MigrationV2ReconciliationItemRow[] = [];
  for (const row of rows) {
    const chunkEntity = resolveChunkEntityForItem(row.entity_type);
    if (!chunkEntity || row.chunk_index === null || row.chunk_index === undefined) continue;
    if (allowedChunkKeys.has(`${chunkEntity}:${row.chunk_index}`)) {
      out.push({ ...row, commit_status: 'pending' });
    }
  }
  return sortReconciliationItems(out);
}

interface CommittedItemMetaEntry {
  match_reason?: string | null;
  changed_fields?: string[];
  warnings?: string[];
  consent_effect?: string | null;
  identity_source_columns?: Record<string, string>;
  source_column?: string | null;
  original_body_length?: number | null;
  stored_body_length?: number | null;
  content_preserved?: boolean | null;
}

function buildCommittedItemMetaKey(item: {
  entity_type: string;
  chunk_index: number | null;
  source_row_number: number | null;
  action: string;
  source_external_id: string | null;
}): string {
  return `${item.entity_type}|${item.chunk_index ?? ''}|${item.source_row_number ?? ''}|${item.action}|${item.source_external_id ?? ''}`;
}

function extractCommittedItemMeta(rawRec: unknown): Record<string, CommittedItemMetaEntry> {
  if (!rawRec || typeof rawRec !== 'object' || Array.isArray(rawRec)) return {};
  const candidate = (rawRec as Record<string, unknown>).committed_item_meta;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return {};
  return candidate as Record<string, CommittedItemMetaEntry>;
}

function extractStoredJobWideGuards(rawRec: unknown): MigrationJobWideGuards | null {
  if (!rawRec || typeof rawRec !== 'object' || Array.isArray(rawRec)) return null;
  const candidate = (rawRec as Record<string, unknown>).job_wide_guards;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  const rec = candidate as Record<string, unknown>;
  if (!rec.quarantinedDealExtIds || !rec.crossChunkCompatibleDeals || !Array.isArray(rec.withdrawnEmails)) {
    return null;
  }
  return rec as unknown as MigrationJobWideGuards;
}

function dedupeMigrationConflicts(conflicts: readonly MigrationConflict[]): MigrationConflict[] {
  const seen = new Set<string>();
  const out: MigrationConflict[] = [];
  for (const c of conflicts) {
    const key = [
      c.object,
      c.reason,
      c.code ?? '',
      c.incoming_external_id ?? '',
      c.incoming_email ?? '',
      c.source_row_number ?? '',
      Array.isArray(c.source_row_numbers) ? c.source_row_numbers.join(',') : '',
    ].join('::');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

function mergeStageDistributions(
  prior: readonly MigrationStageDistributionEntry[],
  next: readonly MigrationStageDistributionEntry[],
): MigrationStageDistributionEntry[] {
  const byKey = new Map<string, MigrationStageDistributionEntry>();
  for (const entry of [...prior, ...next]) {
    const key = `${entry.source_stage}::${entry.destination_pipeline}::${entry.destination_stage ?? '__unmapped__'}::${entry.status}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        ...entry,
        amount_by_currency: { ...entry.amount_by_currency },
      });
    } else {
      existing.deal_count += entry.deal_count;
      for (const [ccy, amt] of Object.entries(entry.amount_by_currency)) {
        existing.amount_by_currency[ccy] = (existing.amount_by_currency[ccy] ?? 0) + amt;
      }
    }
  }
  return [...byKey.values()];
}

/**
 * Evaluates job-wide cross-chunk identity, conflict, and sticky-consent invariants across ALL
 * chunks of a multi-chunk job BEFORE executing any partial `chunk_limit` commit writes.
 * Guarantees that partial chunk-by-chunk commits produce identical business records, identities,
 * consent states, conflicts, and reconciliation totals to a single complete commit.
 */
async function computeJobWideGuardsTx(
  client: PoolClient,
  job: MigrationV2Job,
  allChunks: readonly RawChunkRow[],
  options: MigrationV2Options,
): Promise<MigrationJobWideGuards | null> {
  const personChunks = allChunks
    .filter((c) => c.entity_type === 'person' && !c.payload_purged_at && c.payload_csv.trim().length > 0)
    .sort((a, b) => Number(a.chunk_index) - Number(b.chunk_index));
  const dealChunks = allChunks
    .filter((c) => c.entity_type === 'deal' && !c.payload_purged_at && c.payload_csv.trim().length > 0)
    .sort((a, b) => Number(a.chunk_index) - Number(b.chunk_index));

  if (personChunks.length < 2 && dealChunks.length < 2) {
    return null;
  }

  const extRefKey = `${job.source}_id`;
  const guards: MigrationJobWideGuards = {
    quarantinedDealExtIds: {},
    crossChunkCompatibleDeals: {},
    withdrawnEmails: [],
    withdrawnPersonExtIds: [],
    consentConflictEmails: {},
    quarantinedPersonIdentityEmails: {},
    quarantinedUnkeyedPersonEmails: {},
    crossChunkPersonKeys: {},
  };

  let resolvedPipelineSlug = options.default_pipeline_slug?.trim() || undefined;
  const activePipelines: PipelineRef[] = [];
  const stagesByPipeline = new Map<string, PipelineStageRef[]>();
  if (dealChunks.length >= 2) {
    const pipelineStagesRes = await client.query<{
      pipeline_slug: string;
      pipeline_name: string;
      slug: string | null;
      name: string | null;
      stage_category: 'open' | 'won' | 'lost' | null;
      position: number | null;
      probability_bps: number | null;
    }>(
      `SELECT p.slug AS pipeline_slug, p.name AS pipeline_name,
              s.slug, s.name, s.stage_category, s.position, s.probability_bps
       FROM public.crm_pipelines p
       LEFT JOIN public.crm_pipeline_stages s
         ON s.org_id = p.org_id AND s.pipeline_id = p.id
       WHERE p.archived_at IS NULL
       ORDER BY ${canonicalDefaultPipelineOrderSql('p')}, s.position ASC, s.slug ASC`,
    );
    const seenPipelines = new Set<string>();
    for (const row of pipelineStagesRes.rows) {
      if (!seenPipelines.has(row.pipeline_slug)) {
        seenPipelines.add(row.pipeline_slug);
        activePipelines.push({ slug: row.pipeline_slug, name: row.pipeline_name });
        stagesByPipeline.set(row.pipeline_slug, []);
      }
      if (row.slug !== null) {
        const list = stagesByPipeline.get(row.pipeline_slug)!;
        list.push({
          slug: row.slug,
          name: row.name ?? row.slug,
          stage_category: row.stage_category ?? 'open',
          position: row.position ?? list.length,
          probability_bps: row.probability_bps !== null ? Number(row.probability_bps) : null,
        });
      }
    }
    const activeDefaultPipelineSlug = activePipelines[0]?.slug ?? 'sales';
    if (!resolvedPipelineSlug) {
      resolvedPipelineSlug = activeDefaultPipelineSlug;
    } else if (activePipelines.length > 0) {
      const matchedDefault = resolveImportedPipelineSlug(resolvedPipelineSlug, activePipelines, stagesByPipeline);
      resolvedPipelineSlug = matchedDefault.slug ?? activeDefaultPipelineSlug;
    }
  }

  const defaultStages = resolvedPipelineSlug ? (stagesByPipeline.get(resolvedPipelineSlug) ?? []) : [];
  const parseOpts = {
    defaultPipelineSlug: resolvedPipelineSlug,
    validPipelines: activePipelines,
    validStages: defaultStages,
    validStagesByPipeline: stagesByPipeline,
    numberFormat: options.number_format,
    dateFormat: options.date_format,
    timezone: options.timezone,
    stageMap: options.stage_map,
    ownerMap: options.owner_map,
    pipelineMap: options.pipeline_map,
    preserveCustomSchema: Boolean(options.preserve_custom_schema || options.create_missing_custom_fields),
    columnMaps: options.column_maps,
    confirmAmbiguousMatches: options.confirm_ambiguous_matches,
    deferUnqualifiedMoneyPrecision: true,
  };

  // 1. Job-wide cross-chunk PEOPLE invariants (sticky consent, consent conflicts, identity conflicts, duplicate merges)
  if (personChunks.length >= 2) {
    const combinedPerson = combineCsvChunks(
      personChunks.map((c) => ({
        chunkIndex: Number(c.chunk_index),
        csvText: c.payload_csv,
        rowStart: Number(c.row_start),
      })),
      { requireMatchingHeaders: true },
    );
    const parsedPeople = parseIncumbentCrmExport<MigrationImportSource>(
      job.source,
      { peopleCsv: combinedPerson.csvText },
      parseOpts,
    );
    const withdrawnEmailsSet = new Set<string>();
    const withdrawnExtIdsSet = new Set<string>();
    const nonWithdrawnEmailsSet = new Set<string>();
    const extIdsByEmail = new Map<string, Set<string>>();

    interface GuardPersonEntry {
      chunkIndex: number;
      globalRowNumber: number;
      extId: string | null;
      primaryEmail: string | null;
      allEmails: string[];
      identitySourceColumns: Record<string, string>;
      phones: string[];
      firstName: string | null;
      lastName: string | null;
      title: string | null;
      ownerId: string | null;
      ownerRef: string | null;
      companyDomain: string | null;
      companyName: string | null;
      associatedCompanyIds: string[];
      consentState: MigrationConsentState | null;
      customFields: Record<string, unknown>;
      dedupeKey: string;
    }

    const entriesByDedupeKey = new Map<string, GuardPersonEntry[]>();
    const entriesByEmail = new Map<string, GuardPersonEntry[]>();

    for (const p of parsedPeople.people) {
      const rowNum = typeof p.source_row_number === 'number' ? p.source_row_number : 1;
      const origin = combinedPerson.rowOrigins[rowNum - 1];
      const chunkIndex = origin?.chunkIndex ?? 0;
      const globalRowNumber = origin?.globalRowNumber ?? rowNum;
      const identities = extractPersonEmailIdentities({
        primary_email_norm: p.primary_email_norm,
        emails_json: p.emails_json,
        custom_fields: p.custom_fields,
      });
      const refs = mergeObj(p.external_refs, undefined);
      const extId =
        typeof refs[extRefKey] === 'string' && refs[extRefKey].trim() ? refs[extRefKey].trim() : null;
      for (const em of identities.allEmails) {
        if (extId) {
          const s = extIdsByEmail.get(em) ?? new Set<string>();
          s.add(extId);
          extIdsByEmail.set(em, s);
        }
        if (p.consent_state === 'withdrawn') {
          withdrawnEmailsSet.add(em);
        } else if (p.consent_state === 'granted' || p.consent_not_opted_out === true) {
          nonWithdrawnEmailsSet.add(em);
        }
      }
      if (p.consent_state === 'withdrawn' && extId) {
        withdrawnExtIdsSet.add(extId);
      }
      if (!identities.primaryEmail && !extId) continue;

      const idCols: Record<string, string> = {};
      if (p.identity_source_columns && typeof p.identity_source_columns === 'object' && !Array.isArray(p.identity_source_columns)) {
        for (const [k, v] of Object.entries(p.identity_source_columns as Record<string, unknown>)) {
          if (typeof v === 'string' && v.trim()) idCols[k.toLowerCase()] = v.trim();
        }
      }
      const cf = withExternalRefsInCustomFields(p.custom_fields, p.external_refs);
      if (identities.secondaryEmails.length > 0) cf.secondary_emails = identities.secondaryEmails;
      if (typeof p.lifecycle_stage === 'string' && p.lifecycle_stage.trim()) cf.lifecycle_stage = p.lifecycle_stage.trim();
      if (typeof p.lead_status === 'string' && p.lead_status.trim()) cf.lead_status = p.lead_status.trim();
      if (typeof p.source_owner_id === 'string' && p.source_owner_id.trim()) cf.source_owner_id = p.source_owner_id.trim();
      const ownerRef =
        typeof p.owner_ref === 'string' && p.owner_ref.trim()
          ? p.owner_ref.trim()
          : typeof p.source_owner_id === 'string' && p.source_owner_id.trim()
            ? p.source_owner_id.trim()
            : null;
      if (ownerRef) cf.owner_ref = ownerRef;

      const dedupeKey = extId ? `ext:${extId}` : `email:${identities.primaryEmail!}`;
      const entry: GuardPersonEntry = {
        chunkIndex,
        globalRowNumber,
        extId,
        primaryEmail: identities.primaryEmail,
        allEmails: identities.allEmails,
        identitySourceColumns: idCols,
        phones: mergeUniqueIds([], asStringList(p.phones_json)),
        firstName: typeof p.first_name === 'string' && p.first_name.trim() ? p.first_name.trim() : null,
        lastName: typeof p.last_name === 'string' && p.last_name.trim() ? p.last_name.trim() : null,
        title: typeof p.title === 'string' && p.title.trim() ? p.title.trim() : null,
        ownerId: typeof p.owner_id === 'string' && p.owner_id.trim() ? p.owner_id.trim() : null,
        ownerRef,
        companyDomain: normalizeDomain(p.company_domain),
        companyName: typeof p.company_name === 'string' && p.company_name.trim() ? p.company_name.trim() : null,
        associatedCompanyIds: mergeUniqueIds([], asStringList(p.associated_company_ids)),
        consentState:
          p.consent_state === 'withdrawn' || p.consent_state === 'granted' || p.consent_state === 'unknown'
            ? p.consent_state
            : null,
        customFields: cf,
        dedupeKey,
      };
      const kList = entriesByDedupeKey.get(dedupeKey) ?? [];
      kList.push(entry);
      entriesByDedupeKey.set(dedupeKey, kList);
      if (identities.primaryEmail) {
        const eList = entriesByEmail.get(identities.primaryEmail) ?? [];
        eList.push(entry);
        entriesByEmail.set(identities.primaryEmail, eList);
      }
    }

    guards.withdrawnEmails = [...withdrawnEmailsSet].sort();
    guards.withdrawnPersonExtIds = [...withdrawnExtIdsSet].sort();
    for (const email of guards.withdrawnEmails) {
      if (nonWithdrawnEmailsSet.has(email)) {
        const extIds = [...(extIdsByEmail.get(email) ?? [])].sort();
        const msg = `${job.source}: consent conflict for "${email}" — withdrawal wins fail-closed over conflicting non-withdrawn row (CONSENT_WITHDRAWN_CONFLICT)`;
        guards.consentConflictEmails[email] = {
          object: 'person',
          reason: 'consent_conflict',
          code: 'CONSENT_WITHDRAWN_CONFLICT',
          incoming_email: email,
          message: msg,
          proposed_resolution: `Honor opt-out withdrawal for "${email}" and remove contradictory non-withdrawn rows before re-importing.`,
          matched_ids: [],
          existing_external_ids: extIds,
          action: 'skipped',
        };
      }
    }

    // Check cross-chunk email identity collisions against existing DB owners in ONE batched query
    const collidingEmails = [...entriesByEmail.entries()]
      .filter(([, group]) => {
        const distinctChunks = new Set(group.map((g) => g.chunkIndex));
        if (distinctChunks.size < 2) return false;
        const distinctExt = new Set(group.map((g) => g.extId).filter((v): v is string => Boolean(v)));
        return distinctExt.size > 1 || (distinctExt.size === 1 && group.some((g) => !g.extId));
      })
      .map(([email]) => email);

    const existingOwnerByEmail = new Map<string, { id: string; ext_id: string | null }>();
    if (collidingEmails.length > 0) {
      const exRes = await client.query<{ id: string; primary_email_norm: string; ext_id: string | null }>(
        `SELECT id, primary_email_norm, custom_fields->'external_refs'->>$1 AS ext_id
         FROM public.crm_people
         WHERE archived_at IS NULL AND primary_email_norm = ANY($2::text[])`,
        [extRefKey, collidingEmails],
      );
      for (const r of exRes.rows) {
        if (r.primary_email_norm && !existingOwnerByEmail.has(r.primary_email_norm.toLowerCase())) {
          existingOwnerByEmail.set(r.primary_email_norm.toLowerCase(), { id: r.id, ext_id: r.ext_id });
        }
      }
    }

    for (const email of collidingEmails) {
      const group = entriesByEmail.get(email)!;
      const distinctExtIds = [...new Set(group.map((g) => g.extId).filter((v): v is string => Boolean(v)))].sort();
      if (distinctExtIds.length > 1) {
        const existingEmailOwner = existingOwnerByEmail.get(email);
        const hasOwnerInBatch = Boolean(
          existingEmailOwner?.ext_id && distinctExtIds.includes(existingEmailOwner.ext_id),
        );
        if (!hasOwnerInBatch) {
          const msg = `${job.source}: identity conflict — multiple distinct external IDs (${distinctExtIds.join(', ')}) share email "${email}" in the same import batch (skipped)`;
          guards.quarantinedPersonIdentityEmails[email] = {
            object: 'person',
            reason: 'identity_conflict',
            incoming_email: email,
            incoming_external_id: distinctExtIds.join(', '),
            source_row_numbers: group.map((g) => g.globalRowNumber).sort((a, b) => a - b),
            matched_ids: existingEmailOwner ? [existingEmailOwner.id] : [],
            existing_external_ids: distinctExtIds,
            message: msg,
            action: 'skipped',
          };
        }
      } else if (distinctExtIds.length === 1 && !options.confirm_ambiguous_matches) {
        const unkeyedRows = group.filter((g) => !g.extId);
        if (unkeyedRows.length > 0) {
          const msg = `${job.source}: unkeyed contact "${email}" shares email with keyed contact "${distinctExtIds[0]}" in the same batch (skipped)`;
          guards.quarantinedUnkeyedPersonEmails[email] = {
            object: 'person',
            reason: 'existing_has_external_id',
            incoming_email: email,
            source_row_number: unkeyedRows[0]!.globalRowNumber,
            source_row_numbers: unkeyedRows.map((g) => g.globalRowNumber).sort((a, b) => a - b),
            matched_ids: [],
            existing_external_ids: distinctExtIds,
            message: msg,
            action: 'skipped',
          };
        }
      }
    }

    const lastNonNull = <T,>(items: readonly T[], pick: (item: T) => string | null): string | null => {
      for (let i = items.length - 1; i >= 0; i -= 1) {
        const val = pick(items[i]!);
        if (val !== null) return val;
      }
      return null;
    };

    // Cross-chunk compatible duplicate persons sharing the same dedupeKey
    for (const [dedupeKey, group] of entriesByDedupeKey.entries()) {
      const distinctChunks = [...new Set(group.map((g) => g.chunkIndex))].sort((a, b) => a - b);
      if (distinctChunks.length < 2) continue;
      // Skip if quarantined by identity_conflict
      if (group.some((g) => g.primaryEmail && g.primaryEmail in guards.quarantinedPersonIdentityEmails)) continue;
      const ordered = [...group].sort((a, b) => a.chunkIndex - b.chunkIndex || a.globalRowNumber - b.globalRowNumber);
      const primaryEmail = lastNonNull(ordered, (g) => g.primaryEmail);
      const mergedIdentities = extractPersonEmailIdentities({
        primary_email_norm: primaryEmail,
        emails_json: ordered.flatMap((g) => g.allEmails),
      });
      const mergedIdCols: Record<string, string> = {};
      for (const g of ordered) {
        for (const [k, v] of Object.entries(g.identitySourceColumns)) {
          if (!(k in mergedIdCols)) mergedIdCols[k] = v;
        }
      }
      const mergedPhones = mergeUniqueIds([], ordered.flatMap((g) => g.phones));
      let mergedConsent: MigrationConsentState | null = null;
      for (const g of ordered) {
        if (g.consentState === 'withdrawn') mergedConsent = 'withdrawn';
        else if (mergedConsent !== 'withdrawn' && g.consentState) mergedConsent = g.consentState;
      }
      const mergedCf: Record<string, unknown> = {};
      const mergedExtRefs: Record<string, unknown> = {};
      for (const g of ordered) {
        for (const [k, v] of Object.entries(g.customFields)) {
          if (k === 'external_refs' && v && typeof v === 'object' && !Array.isArray(v)) {
            Object.assign(mergedExtRefs, v as Record<string, unknown>);
          } else if (v !== undefined) {
            mergedCf[k] = v;
          }
        }
      }
      if (Object.keys(mergedExtRefs).length > 0) mergedCf.external_refs = mergedExtRefs;
      if (mergedIdentities.secondaryEmails.length > 0) {
        mergedCf.secondary_emails = mergedIdentities.secondaryEmails;
      }

      const guard: CrossChunkCompatiblePersonGuard = {
        ownerChunkIndex: distinctChunks[0]!,
        first_name: lastNonNull(ordered, (g) => g.firstName),
        last_name: lastNonNull(ordered, (g) => g.lastName),
        primary_email_norm: mergedIdentities.primaryEmail,
        emails_json: mergedIdentities.allEmails,
        identity_source_columns: mergedIdCols,
        phones_json: mergedPhones,
        title: lastNonNull(ordered, (g) => g.title),
        owner_id: lastNonNull(ordered, (g) => g.ownerId),
        owner_ref: lastNonNull(ordered, (g) => g.ownerRef),
        company_domain: lastNonNull(ordered, (g) => g.companyDomain),
        company_name: lastNonNull(ordered, (g) => g.companyName),
        associated_company_ids: mergeUniqueIds([], ordered.flatMap((g) => g.associatedCompanyIds)),
        company_assoc_rows: ordered.map((g) => ({
          associated_company_ids: g.associatedCompanyIds,
          company_domain: g.companyDomain,
          company_name: g.companyName,
          primary_email_norm: g.primaryEmail,
        })),
        consent_state: mergedConsent,
        custom_fields: mergedCf,
      };
      guards.crossChunkPersonKeys[dedupeKey] = guard;
    }
  }

  // 2. Job-wide cross-chunk DEAL invariants (DUPLICATE_DEAL_CONFLICT & compatible cross-chunk merges)
  if (dealChunks.length >= 2) {
    const combinedDeal = combineCsvChunks(
      dealChunks.map((c) => ({
        chunkIndex: Number(c.chunk_index),
        csvText: c.payload_csv,
        rowStart: Number(c.row_start),
      })),
      { requireMatchingHeaders: true },
    );
    const parsedDeals = parseIncumbentCrmExport<MigrationImportSource>(
      job.source,
      { dealsCsv: combinedDeal.csvText },
      parseOpts,
    );

    const keyedGroups = new Map<
      string,
      Array<{
        prepared: PreparedDeal;
        chunkIndex: number;
        assoc: {
          associated_company_ids: string[];
          company_domain: string | null;
          company_name: string | null;
          associated_contact_ids: string[];
          contact_email: string | null;
        };
      }>
    >();
    for (let rowIdx = 0; rowIdx < parsedDeals.deals.length; rowIdx += 1) {
      const d = parsedDeals.deals[rowIdx]!;
      const refs = mergeObj(d.external_refs, undefined);
      const extId =
        typeof refs[extRefKey] === 'string' && refs[extRefKey].trim() ? refs[extRefKey].trim() : null;
      if (!extId) continue;
      const rawCurrencyStr = typeof d.currency === 'string' ? d.currency.trim().toUpperCase() : '';
      if (rawCurrencyStr && !isValidIsoCurrency(rawCurrencyStr)) continue;

      const rowNum = typeof d.source_row_number === 'number' ? d.source_row_number : rowIdx + 1;
      const origin = combinedDeal.rowOrigins[rowNum - 1];
      const chunkIndex = origin?.chunkIndex ?? 0;

      const present = mergePresentFields(d.present_fields, undefined);
      const amountDeferred =
        d.amount_deferred_error && typeof d.amount_deferred_error === 'object'
          ? (d.amount_deferred_error as DeferredMoneyError)
          : null;
      const hasPipeline = present.has('pipeline_slug');
      const hasStage = present.has('stage_slug') || (d.stage_slug !== undefined && d.stage_slug !== null);
      const hasAmount =
        present.has('amount_cents') ||
        (d.amount_cents !== undefined && d.amount_cents !== null) ||
        amountDeferred !== null;
      const hasCurrency = present.has('currency') || (rawCurrencyStr !== '' && isValidIsoCurrency(rawCurrencyStr));
      const hasProbability = present.has('probability_bps') || (d.probability_bps !== undefined && d.probability_bps !== null);
      const hasCloseDate = present.has('close_date') || Boolean(d.close_date);
      const rawStatus = d.status === 'won' || d.status === 'lost' ? d.status : d.status === 'open' ? 'open' : null;
      const title = String(d.title ?? 'Untitled Deal').trim() || 'Untitled Deal';
      const customFields = withExternalRefsInCustomFields(d.custom_fields, d.external_refs);
      if (typeof d.deal_type === 'string' && d.deal_type.trim()) customFields.deal_type = d.deal_type.trim();
      if (typeof d.description === 'string' && d.description.trim()) customFields.description = d.description.trim();
      if (typeof d.source_owner_id === 'string' && d.source_owner_id.trim()) {
        customFields.source_owner_id = d.source_owner_id.trim();
      }

      const prepared: PreparedDeal = {
        source_row_index: rowIdx,
        source_row_number: rowNum,
        title,
        pipeline_slug: typeof d.pipeline_slug === 'string' && d.pipeline_slug.trim() ? d.pipeline_slug.trim() : null,
        stage_slug: hasStage && typeof d.stage_slug === 'string' ? d.stage_slug : null,
        status: hasStage ? (rawStatus ?? 'open') : null,
        source_stage: typeof d.source_stage === 'string' ? d.source_stage : undefined,
        stage_warning_deferred: Boolean(d.stage_warning_deferred),
        amount_cents: d.amount_cents !== undefined && d.amount_cents !== null ? Number(d.amount_cents) : null,
        currency: hasCurrency && typeof d.currency === 'string' ? d.currency.trim().toUpperCase() : null,
        currency_explicit: typeof d.currency_explicit === 'boolean' ? d.currency_explicit : hasCurrency,
        raw_amount_text: typeof d.raw_amount_text === 'string' ? d.raw_amount_text : null,
        amount_is_minor_units: Boolean(d.amount_is_minor_units),
        amount_deferred_error: amountDeferred,
        probability_bps: hasProbability ? Number(d.probability_bps) : null,
        close_date: hasCloseDate && d.close_date ? String(d.close_date) : null,
        company_id: null,
        dry_company_key: null,
        secondaryCompanyIds: [],
        person_id: null,
        secondaryPersonIds: [],
        owner_id: typeof d.owner_id === 'string' && d.owner_id.trim() ? d.owner_id.trim() : null,
        ext_id: extId,
        has_pipeline: hasPipeline,
        has_stage: hasStage,
        has_amount: hasAmount,
        has_currency: hasCurrency,
        has_probability: hasProbability,
        has_close_date: hasCloseDate,
        custom_fields: customFields,
      };
      const list = keyedGroups.get(extId) ?? [];
      list.push({
        prepared,
        chunkIndex,
        assoc: {
          associated_company_ids: mergeUniqueIds([], asStringList(d.associated_company_ids)),
          company_domain: normalizeDomain(d.company_domain),
          company_name: typeof d.company_name === 'string' && d.company_name.trim() ? d.company_name.trim() : null,
          associated_contact_ids: mergeUniqueIds([], asStringList(d.associated_contact_ids)),
          contact_email: normalizeEmail(d.contact_email),
        },
      });
      keyedGroups.set(extId, list);
    }

    const lastNonNullDealRef = <T,>(items: readonly T[], pick: (item: T) => string | null): string | null => {
      for (let i = items.length - 1; i >= 0; i -= 1) {
        const val = pick(items[i]!);
        if (val !== null) return val;
      }
      return null;
    };

    for (const [extId, entries] of keyedGroups.entries()) {
      const distinctChunks = [...new Set(entries.map((e) => e.chunkIndex))].sort((a, b) => a - b);
      if (distinctChunks.length < 2) continue;
      const evaluated = evaluateKeyedDealGroup(
        extId,
        entries.map((e) => e.prepared),
        {
          source: job.source,
          numberFormat: options.number_format,
          resolveGlobalRowNumber: (n) => combinedDeal.rowOrigins[n - 1]?.globalRowNumber ?? n,
        },
      );
      if (evaluated.kind === 'conflict') {
        guards.quarantinedDealExtIds[extId] = evaluated.conflict;
      } else {
        const orderedEntries = [...entries].sort((a, b) => a.prepared.source_row_index - b.prepared.source_row_index);
        const compatGuard: CrossChunkCompatibleDealGuard = {
          ownerChunkIndex: distinctChunks[0]!,
          ...evaluated.compatibleGuard,
          company_domain: lastNonNullDealRef(orderedEntries, (e) => e.assoc.company_domain),
          company_name: lastNonNullDealRef(orderedEntries, (e) => e.assoc.company_name),
          associated_company_ids: mergeUniqueIds([], orderedEntries.flatMap((e) => e.assoc.associated_company_ids)),
          contact_email: lastNonNullDealRef(orderedEntries, (e) => e.assoc.contact_email),
          associated_contact_ids: mergeUniqueIds([], orderedEntries.flatMap((e) => e.assoc.associated_contact_ids)),
          assoc_rows: orderedEntries.map((e) => e.assoc),
        };
        guards.crossChunkCompatibleDeals[extId] = compatGuard;
      }
    }
  }

  return guards;
}

function stripInternalReconciliationFields(raw: Record<string, unknown>): MigrationV2ReconciliationReport {
  const {
    inline_list_entries_created: _ignoredInline,
    pre_commit_plan: _ignoredPreCommit,
    job_wide_guards: _ignoredGuards,
    committed_item_meta: _ignoredItemMeta,
    ...rest
  } = raw;
  return rest as unknown as MigrationV2ReconciliationReport;
}

function buildPlanEstimatedCounts(
  exec: {
    jobItems: readonly MigrationJobItemRecordInput[];
    activitiesSkipped: number;
    activitiesOrphaned: number;
    tasksSkipped: number;
    tasksOrphaned: number;
    listEntriesOrphaned: number;
  },
  wouldCreate: Record<MigrationV2ItemEntityType, number>,
  wouldUpdate: Record<MigrationV2ItemEntityType, number>,
): Record<MigrationV2ItemEntityType, MigrationV2EntityCounts> {
  const estimatedCounts = emptyEntityCounts();
  for (const item of exec.jobItems) {
    if (
      item.action === 'unchanged' ||
      item.action === 'skipped' ||
      item.action === 'rejected' ||
      item.action === 'orphaned' ||
      item.action === 'suppressed'
    ) {
      estimatedCounts[item.entityType][item.action] += 1;
    }
  }
  for (const entity of ALL_ITEM_ENTITY_TYPES) {
    estimatedCounts[entity].created = wouldCreate[entity];
    estimatedCounts[entity].updated = wouldUpdate[entity];
  }
  estimatedCounts.activity.skipped = Math.max(estimatedCounts.activity.skipped, exec.activitiesSkipped);
  estimatedCounts.activity.orphaned = Math.max(estimatedCounts.activity.orphaned, exec.activitiesOrphaned);
  estimatedCounts.task.skipped = Math.max(estimatedCounts.task.skipped, exec.tasksSkipped);
  estimatedCounts.task.orphaned = Math.max(estimatedCounts.task.orphaned, exec.tasksOrphaned);
  estimatedCounts.list_entry.orphaned = Math.max(estimatedCounts.list_entry.orphaned, exec.listEntriesOrphaned);
  return estimatedCounts;
}

/**
 * Strengthened plan digest binding chunk hashes, normalized options, entity counts,
 * AND every resolved target record ID, target `updated_at` version, and per-row disposition
 * so any intervening edit to matched records invalidates `plan_sha256` before commit.
 */
function computeMigrationPlanHash(input: {
  jobId: string;
  source: MigrationV2Source;
  fileHashes: Record<string, unknown>;
  options: MigrationV2Options;
  wouldCreate: Record<MigrationV2ItemEntityType, number>;
  wouldUpdate: Record<MigrationV2ItemEntityType, number>;
  estimatedCounts: Record<MigrationV2ItemEntityType, MigrationV2EntityCounts>;
  dispositions: readonly MigrationPlanDisposition[];
}): string {
  const sortedDispositions = [...input.dispositions].sort((a, b) => {
    const cmp = (x: string | number | null, y: string | number | null): number => {
      if (x === y) return 0;
      if (x === null) return -1;
      if (y === null) return 1;
      return x < y ? -1 : 1;
    };
    return (
      cmp(a.entity_type, b.entity_type) ||
      cmp(a.chunk_index, b.chunk_index) ||
      cmp(a.source_row_number, b.source_row_number) ||
      cmp(a.source_external_id, b.source_external_id) ||
      cmp(a.action, b.action) ||
      cmp(a.target_record_id, b.target_record_id) ||
      cmp(a.target_updated_at, b.target_updated_at) ||
      cmp(a.reason_code, b.reason_code)
    );
  });
  return sha256Hex(
    JSON.stringify({
      version: 2,
      job_id: input.jobId,
      source: input.source,
      file_hashes: input.fileHashes,
      options: input.options,
      would_create: input.wouldCreate,
      would_update: input.wouldUpdate,
      estimated_counts: input.estimatedCounts,
      dispositions: sortedDispositions,
    }),
  );
}

function buildTotalsByEntityFromCounts(
  counts: Record<MigrationV2ItemEntityType, MigrationV2EntityCounts>,
  sourceRowsByEntity: Record<MigrationV2ChunkEntityType, number>,
  inlineListEntriesCreated: number,
): {
  totalsByEntity: Record<MigrationV2ItemEntityType, MigrationV2EntityReconciliationRow>;
  allBalanced: boolean;
  allClean: boolean;
} {
  const buildRow = (
    entity: MigrationV2ItemEntityType,
    sourceRows: number,
  ): MigrationV2EntityReconciliationRow => {
    const c = counts[entity];
    const unchanged = c.unchanged ?? 0;
    const suppressed = c.suppressed ?? 0;
    const accounted = c.created + c.updated + unchanged + c.skipped + c.rejected + c.orphaned + suppressed;
    const unaccounted = Math.max(0, sourceRows - accounted);
    const balanced = accounted === sourceRows;
    return {
      source_rows: sourceRows,
      created: c.created,
      updated: c.updated,
      unchanged,
      skipped: c.skipped,
      rejected: c.rejected,
      orphaned: c.orphaned,
      suppressed,
      unaccounted,
      balanced,
    };
  };

  const activityTotalSource = sourceRowsByEntity.activity;
  const taskAccounted =
    counts.task.created +
    counts.task.updated +
    (counts.task.unchanged ?? 0) +
    counts.task.skipped +
    counts.task.rejected +
    counts.task.orphaned +
    (counts.task.suppressed ?? 0);
  const activitySourceRows = Math.max(0, activityTotalSource - taskAccounted);

  const listEntrySourceRows = sourceRowsByEntity.list + inlineListEntriesCreated;

  const totalsByEntity: Record<MigrationV2ItemEntityType, MigrationV2EntityReconciliationRow> = {
    company: buildRow('company', sourceRowsByEntity.company),
    person: buildRow('person', sourceRowsByEntity.person),
    deal: buildRow('deal', sourceRowsByEntity.deal),
    activity: buildRow('activity', activitySourceRows),
    task: buildRow('task', taskAccounted),
    record_link: buildRow('record_link', counts.record_link.created),
    list: buildRow('list', counts.list.created),
    list_entry: buildRow('list_entry', listEntrySourceRows),
    custom_field: buildRow('custom_field', counts.custom_field.created),
  };

  const allBalanced = ALL_ITEM_ENTITY_TYPES.every((entity) => totalsByEntity[entity].balanced);
  const allClean =
    allBalanced &&
    ALL_ITEM_ENTITY_TYPES.every(
      (entity) =>
        totalsByEntity[entity].skipped === 0 &&
        totalsByEntity[entity].rejected === 0 &&
        totalsByEntity[entity].orphaned === 0,
    );

  return { totalsByEntity, allBalanced, allClean };
}

function buildReconciliationFromExecution(input: {
  job: MigrationV2Job;
  beforeTotals: OrgTotalsSnapshot;
  afterTotals: OrgTotalsSnapshot;
  fileHashes: Record<string, unknown>;
  unconfirmedChunks: number;
  counts: Record<MigrationV2ItemEntityType, MigrationV2EntityCounts>;
  sourceRowsByEntity: Record<MigrationV2ChunkEntityType, number>;
  inlineListEntriesCreated: number;
  suppressedEmails: string[];
  orphanedAssociations: MigrationV2OrphanedAssociation[];
  conflicts: MigrationConflict[];
  unmappedOwners: string[];
  stageDistribution: MigrationStageDistributionEntry[];
  customFieldsRegistered: Array<{ object_slug: string; slug: string; label: string; field_type: string }>;
  contentFidelity?: MigrationContentFidelitySummary;
  planSha256?: string | null;
  warnings: string[];
}): MigrationV2ReconciliationReport {
  const {
    job,
    beforeTotals,
    afterTotals,
    fileHashes,
    unconfirmedChunks,
    counts,
    sourceRowsByEntity,
    inlineListEntriesCreated,
  } = input;

  const { totalsByEntity, allBalanced, allClean } = buildTotalsByEntityFromCounts(
    counts,
    sourceRowsByEntity,
    inlineListEntriesCreated,
  );
  const contentPreserved = input.contentFidelity ? input.contentFidelity.content_preserved : true;
  const balanced = unconfirmedChunks === 0 && allBalanced;
  const clean = balanced && allClean && contentPreserved;

  return {
    job_id: job.id,
    source: job.source,
    status: job.status,
    committed_at: job.committed_at,
    rolled_back_at: job.rolled_back_at,
    file_hashes: fileHashes,
    before_totals: beforeTotals,
    after_totals: afterTotals,
    deltas: {
      companies: afterTotals.companies - beforeTotals.companies,
      people: afterTotals.people - beforeTotals.people,
      deals: afterTotals.deals - beforeTotals.deals,
      activities: afterTotals.activities - beforeTotals.activities,
      tasks: afterTotals.tasks - beforeTotals.tasks,
      lists: afterTotals.lists - beforeTotals.lists,
      list_entries: afterTotals.list_entries - beforeTotals.list_entries,
      withdrawn_suppressions: afterTotals.withdrawn_suppressions - beforeTotals.withdrawn_suppressions,
      withdrawn_people: afterTotals.withdrawn_people - beforeTotals.withdrawn_people,
    },
    deal_pipeline_totals: {
      before: beforeTotals.deal_totals_by_status_currency,
      after: afterTotals.deal_totals_by_status_currency,
      delta: diffPipelineTotals(
        beforeTotals.deal_totals_by_status_currency,
        afterTotals.deal_totals_by_status_currency,
      ),
    },
    totals_by_entity: totalsByEntity,
    withdrawn_addresses: {
      before_suppressions: beforeTotals.withdrawn_suppressions,
      after_suppressions: afterTotals.withdrawn_suppressions,
      newly_suppressed: Math.max(0, afterTotals.withdrawn_suppressions - beforeTotals.withdrawn_suppressions),
      suppressed_emails: input.suppressedEmails,
    },
    orphaned_associations: input.orphanedAssociations,
    conflicts: input.conflicts,
    unmapped_owners: input.unmappedOwners,
    stage_distribution: input.stageDistribution,
    custom_fields_registered: input.customFieldsRegistered,
    unconfirmed_chunks: unconfirmedChunks,
    remaining_chunks: unconfirmedChunks,
    balanced,
    clean,
    ...(input.planSha256 !== undefined ? { plan_sha256: input.planSha256 } : {}),
    ...(input.contentFidelity ? { content_fidelity: input.contentFidelity } : {}),
    warnings: input.warnings,
  };
}

function neutralizeCsvFormulaCell(raw: string): string {
  const cleaned = raw.replace(/^[\u0000-\u0008\u000B\u000C\u000E-\u001F]+/, '');
  if (/^[=+\-@\t\r]/.test(cleaned) || /^\s+[=+\-@]/.test(cleaned)) {
    return `'${cleaned}`;
  }
  return cleaned;
}

function csvEscapeCell(val: unknown): string {
  const s = neutralizeCsvFormulaCell(val === null || val === undefined ? '' : String(val));
  if (/[",\r\n]/.test(s)) return `"${s.replaceAll('"', '""')}"`;
  return s;
}

export function formatMigrationReconciliationCsv(report: MigrationV2ReconciliationReport): string {
  const header =
    'entity_type,chunk_index,source_row_number,action,reason_code,source_external_id,record_id,error_message,target_entity_type,target_ref';
  const lines = [header];
  const seenKeys = new Set<string>();
  const orphanQueues = new Map<string, MigrationV2OrphanedAssociation[]>();
  for (const orphan of report.orphaned_associations ?? []) {
    const key = `${orphan.entity_type}|${orphan.source_row_number ?? ''}|orphaned|${orphan.source_external_id ?? ''}`;
    const q = orphanQueues.get(key) ?? [];
    q.push(orphan);
    orphanQueues.set(key, q);
  }

  for (const item of report.items ?? []) {
    const key = `${item.entity_type}|${item.source_row_number ?? ''}|${item.action}|${item.source_external_id ?? ''}`;
    seenKeys.add(key);
    const matchedOrphan = item.action === 'orphaned' ? orphanQueues.get(key)?.shift() : undefined;
    lines.push(
      [
        item.entity_type,
        item.chunk_index ?? '',
        item.source_row_number ?? '',
        item.action,
        item.reason_code ?? '',
        item.source_external_id ?? '',
        item.record_id ?? '',
        item.error_message ?? '',
        matchedOrphan?.target_entity_type ?? '',
        matchedOrphan?.target_ref ?? '',
      ]
        .map(csvEscapeCell)
        .join(','),
    );
  }

  for (const orphan of report.orphaned_associations ?? []) {
    const key = `${orphan.entity_type}|${orphan.source_row_number ?? ''}|orphaned|${orphan.source_external_id ?? ''}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    lines.push(
      [
        orphan.entity_type,
        '',
        orphan.source_row_number ?? '',
        'orphaned',
        'orphaned_association',
        orphan.source_external_id ?? '',
        '',
        orphan.reason,
        orphan.target_entity_type,
        orphan.target_ref,
      ]
        .map(csvEscapeCell)
        .join(','),
    );
  }

  for (const conflict of report.conflicts ?? []) {
    if (conflict.action !== 'skipped' || conflict.reason === 'consent_conflict') continue;
    const rawObj = conflict.object as string;
    const entityType =
      rawObj === 'company' || rawObj === 'person' || rawObj === 'deal' || rawObj === 'task' || rawObj === 'list_entry'
        ? rawObj
        : 'activity';
    const rowNums =
      Array.isArray(conflict.source_row_numbers) && conflict.source_row_numbers.length > 0
        ? conflict.source_row_numbers
        : [conflict.source_row_number ?? conflict.line ?? ''];
    for (const rowNum of rowNums) {
      const key = `${entityType}|${rowNum}|rejected|${conflict.incoming_external_id ?? ''}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      lines.push(
        [
          entityType,
          '',
          rowNum,
          'rejected',
          conflict.code ?? conflict.reason,
          conflict.incoming_external_id ?? '',
          '',
          conflict.message ?? conflict.reason,
          '',
          '',
        ]
          .map(csvEscapeCell)
          .join(','),
      );
    }
  }

  return `${lines.join('\n')}\n`;
}

// =========================================================================
// PUBLIC ENGINE OPERATIONS (100% BATCHED SQL, ZERO DB LOOPS)
// =========================================================================

export async function createMigrationJob(
  pool: Pool,
  ctx: ActorContext,
  input: CreateMigrationJobInput,
): Promise<MigrationV2Job> {
  const options = migrationV2OptionsSchema.parse(input.options ?? {});
  return withOrgTx(pool, ctx.orgId, async (client) => {
    const beforeTotals = await snapshotOrgTotalsTx(client);
    const res = await client.query<Record<string, unknown>>(
      `INSERT INTO public.crm_migration_jobs
         (org_id, source, status, options_json, file_hashes_json, before_totals_json, created_by)
       VALUES ($1, $2, 'staging', $3::jsonb, '{}'::jsonb, $4::jsonb, $5)
       RETURNING *`,
      [ctx.orgId, input.source, JSON.stringify(options), JSON.stringify(beforeTotals), ctx.actorId],
    );
    return normalizeJobRow(res.rows[0]!);
  });
}

export async function listMigrationJobs(
  pool: Pool,
  ctx: ActorContext,
  opts: { status?: MigrationV2JobStatus; limit?: number } = {},
): Promise<MigrationV2Job[]> {
  const limit = Math.max(1, Math.min(Math.trunc(opts.limit ?? 25), 100));
  return withOrgRead(pool, ctx.orgId, async (client) => {
    const res = await client.query<Record<string, unknown>>(
      `SELECT *
       FROM public.crm_migration_jobs
       WHERE ($1::text IS NULL OR status = $1)
       ORDER BY created_at DESC
       LIMIT $2`,
      [opts.status ?? null, limit],
    );
    return res.rows.map(normalizeJobRow);
  });
}

export async function getMigrationJob(
  pool: Pool,
  ctx: ActorContext,
  jobId: string,
): Promise<{
  job: MigrationV2Job;
  chunks: MigrationV2JobChunk[];
  items_summary: Record<MigrationV2ItemEntityType, MigrationV2EntityCounts>;
}> {
  return withOrgRead(pool, ctx.orgId, async (client) => {
    const res = await client.query<{
      job: Record<string, unknown> | null;
      chunks: Record<string, unknown>[];
      item_counts: Array<{ entity_type: MigrationV2ItemEntityType; action: keyof MigrationV2EntityCounts; cnt: number }>;
    }>(
      `SELECT
         (SELECT row_to_json(j) FROM public.crm_migration_jobs j WHERE j.id = $1::uuid LIMIT 1) AS job,
         COALESCE((
           SELECT jsonb_agg(
             jsonb_build_object(
               'org_id', ch.org_id,
               'job_id', ch.job_id,
               'entity_type', ch.entity_type,
               'chunk_index', ch.chunk_index,
               'file_sha256', ch.file_sha256,
               'row_start', ch.row_start,
               'row_count', ch.row_count,
               'status', ch.status,
               'committed_at', ch.committed_at,
               'payload_purged_at', ch.payload_purged_at,
               'created_at', ch.created_at
             )
             ORDER BY ch.entity_type ASC, ch.chunk_index ASC
           )
           FROM public.crm_migration_job_chunks ch
           WHERE ch.job_id = $1::uuid
         ), '[]'::jsonb) AS chunks,
         COALESCE((
           SELECT jsonb_agg(jsonb_build_object('entity_type', entity_type, 'action', action, 'cnt', cnt))
           FROM (
             SELECT entity_type, action, count(*)::int AS cnt
             FROM public.crm_migration_job_items
             WHERE job_id = $1::uuid
             GROUP BY entity_type, action
           ) agg
         ), '[]'::jsonb) AS item_counts`,
      [jobId],
    );
    const payload = res.rows[0];
    if (!payload?.job) {
      throw new CrmDomainError(404, 'MIGRATION_JOB_NOT_FOUND', `Migration job '${jobId}' not found`);
    }
    const itemsSummary = emptyEntityCounts();
    for (const ic of payload.item_counts ?? []) {
      if (itemsSummary[ic.entity_type] && ic.action in itemsSummary[ic.entity_type]) {
        itemsSummary[ic.entity_type][ic.action] = Number(ic.cnt ?? 0);
      }
    }
    return {
      job: normalizeJobRow(payload.job),
      chunks: (payload.chunks ?? []).map(normalizeChunkRow),
      items_summary: itemsSummary,
    };
  });
}

export async function stageMigrationChunk(
  pool: Pool,
  ctx: ActorContext,
  jobId: string,
  input: StageMigrationChunkInput,
): Promise<{ chunk: MigrationV2JobChunk; job: MigrationV2Job }> {
  const expectedSha = input.fileSha256.trim().toLowerCase();
  const actualSha = sha256Hex(input.csvText);
  if (actualSha !== expectedSha) {
    throw new CrmDomainError(
      422,
      'CHECKSUM_MISMATCH',
      `Chunk SHA-256 mismatch for ${input.entityType}[${input.chunkIndex}]: expected ${expectedSha}, computed ${actualSha}`,
      {
        entity_type: input.entityType,
        chunk_index: input.chunkIndex,
        expected_sha256: expectedSha,
        actual_sha256: actualSha,
      },
    );
  }

  let computedRowCount: number;
  try {
    const combined = combineCsvChunks([{ chunkIndex: input.chunkIndex, csvText: input.csvText }]);
    computedRowCount = input.rowCount ?? combined.totalDataRows;
  } catch (err) {
    if (err instanceof CsvMalformedError) {
      throw new CrmDomainError(422, 'MALFORMED_CSV', err.message, err.details);
    }
    throw err;
  }

  const rowStart = Math.max(0, Math.trunc(input.rowStart ?? 0));
  const rowCount = Math.max(0, Math.trunc(computedRowCount));

  return withOrgTx(pool, ctx.orgId, async (client) => {
    const jobRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM public.crm_migration_jobs WHERE id = $1::uuid FOR UPDATE`,
      [jobId],
    );
    const jobRow = jobRes.rows[0];
    if (!jobRow) {
      throw new CrmDomainError(404, 'MIGRATION_JOB_NOT_FOUND', `Migration job '${jobId}' not found`);
    }
    const status = String(jobRow.status) as MigrationV2JobStatus;
    if (isLockedMigrationStatus(status)) {
      throw new CrmDomainError(
        409,
        'MIGRATION_JOB_LOCKED',
        `Cannot stage chunks on migration job '${jobId}' with status '${status}'`,
        { job_id: jobId, status },
      );
    }

    const existingOpts =
      jobRow.options_json && typeof jobRow.options_json === 'object' && !Array.isArray(jobRow.options_json)
        ? { ...(jobRow.options_json as Record<string, unknown>) }
        : {};
    const existingManifest =
      existingOpts.manifest && typeof existingOpts.manifest === 'object' && !Array.isArray(existingOpts.manifest)
        ? { ...(existingOpts.manifest as Record<string, Record<string, unknown>>) }
        : {};

    const stateCheckRes = await client.query<{
      existing_chunk: Record<string, unknown> | null;
      committed_chunks_count: number;
      active_committed_items_count: number;
    }>(
      `SELECT
         (SELECT row_to_json(ch)
          FROM public.crm_migration_job_chunks ch
          WHERE ch.job_id = $1::uuid AND ch.entity_type = $2 AND ch.chunk_index = $3
          LIMIT 1) AS existing_chunk,
         (SELECT count(*)::int
          FROM public.crm_migration_job_chunks ch
          WHERE ch.job_id = $1::uuid AND ch.status = 'committed') AS committed_chunks_count,
         (SELECT count(*)::int
          FROM public.crm_migration_job_items it
          WHERE it.job_id = $1::uuid
            AND it.action IN ('created', 'updated')
            AND it.reverted_at IS NULL) AS active_committed_items_count`,
      [jobId, input.entityType, input.chunkIndex],
    );
    const stateCheck = stateCheckRes.rows[0];
    const existingChunk = stateCheck?.existing_chunk ?? null;
    const hasCommittedWork =
      Number(stateCheck?.committed_chunks_count ?? 0) > 0 ||
      Number(stateCheck?.active_committed_items_count ?? 0) > 0;

    if (existingChunk && String(existingChunk.status) === 'committed') {
      const existingSha = String(existingChunk.file_sha256 ?? '').toLowerCase();
      if (existingSha === expectedSha) {
        if (input.totalChunks !== undefined || input.expectedRows !== undefined) {
          assertFrozenManifestEntryUnchanged(jobId, existingManifest, input.entityType, {
            totalChunks: input.totalChunks,
            expectedRows: input.expectedRows,
          });
        }
        return {
          chunk: normalizeChunkRow(existingChunk),
          job: normalizeJobRow(jobRow),
        };
      }
      throw new CrmDomainError(
        409,
        'COMMITTED_CHUNK_IMMUTABLE',
        `Chunk ${input.entityType}[${input.chunkIndex}] on migration job '${jobId}' is already committed and cannot be overwritten with a different payload`,
        {
          job_id: jobId,
          entity_type: input.entityType,
          chunk_index: input.chunkIndex,
          committed_sha256: existingSha,
          incoming_sha256: expectedSha,
        },
      );
    }

    if (hasCommittedWork && (input.totalChunks !== undefined || input.expectedRows !== undefined)) {
      assertFrozenManifestEntryUnchanged(jobId, existingManifest, input.entityType, {
        totalChunks: input.totalChunks,
        expectedRows: input.expectedRows,
      });
    }

    const chunkRes = await client.query<Record<string, unknown>>(
      `INSERT INTO public.crm_migration_job_chunks
         (org_id, job_id, entity_type, chunk_index, file_sha256, row_start, row_count, payload_csv, status, payload_purged_at)
       VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8, 'staged', NULL)
       ON CONFLICT (org_id, job_id, entity_type, chunk_index) DO UPDATE SET
         file_sha256 = EXCLUDED.file_sha256,
         row_start = EXCLUDED.row_start,
         row_count = EXCLUDED.row_count,
         payload_csv = EXCLUDED.payload_csv,
         status = 'staged',
         committed_at = NULL,
         payload_purged_at = NULL
       WHERE public.crm_migration_job_chunks.status <> 'committed'
       RETURNING org_id, job_id, entity_type, chunk_index, file_sha256, row_start, row_count, status, committed_at, payload_purged_at, created_at`,
      [ctx.orgId, jobId, input.entityType, input.chunkIndex, expectedSha, rowStart, rowCount, input.csvText],
    );
    if (!chunkRes.rows[0]) {
      throw new CrmDomainError(
        409,
        'COMMITTED_CHUNK_IMMUTABLE',
        `Chunk ${input.entityType}[${input.chunkIndex}] on migration job '${jobId}' is already committed and immutable`,
        { job_id: jobId, entity_type: input.entityType, chunk_index: input.chunkIndex },
      );
    }

    const allChunksRes = await client.query<RawChunkRow>(
      `SELECT org_id, job_id, entity_type, chunk_index, file_sha256, row_start, row_count, ''::text AS payload_csv, status, committed_at::text, payload_purged_at::text, created_at::text
       FROM public.crm_migration_job_chunks
       WHERE job_id = $1::uuid
       ORDER BY entity_type ASC, chunk_index ASC`,
      [jobId],
    );
    const existingFileHashes =
      jobRow.file_hashes_json && typeof jobRow.file_hashes_json === 'object' && !Array.isArray(jobRow.file_hashes_json)
        ? (jobRow.file_hashes_json as Record<string, unknown>)
        : {};
    const fileHashes = {
      ...buildFileHashesSummary(allChunksRes.rows),
      ...(typeof existingFileHashes.staged_payloads_purged_at === 'string' &&
      allChunksRes.rows.some((c) => Boolean(c.payload_purged_at))
        ? { staged_payloads_purged_at: existingFileHashes.staged_payloads_purged_at }
        : {}),
    };

    if (input.totalChunks !== undefined || input.expectedRows !== undefined) {
      existingManifest[input.entityType] = {
        ...(existingManifest[input.entityType] ?? {}),
        ...(input.totalChunks !== undefined ? { total_chunks: input.totalChunks } : {}),
        ...(input.expectedRows !== undefined ? { expected_rows: input.expectedRows } : {}),
      };
      existingOpts.manifest = existingManifest;
    }

    const nextStatus = resolvePostStageStatus(status, hasCommittedWork);
    assertMigrationTransition(jobId, status, nextStatus, { hasCommittedWork });
    const updatedJobRes = await client.query<Record<string, unknown>>(
      `UPDATE public.crm_migration_jobs
       SET file_hashes_json = $2::jsonb,
           options_json = $3::jsonb,
           reconciliation_json = COALESCE(reconciliation_json, '{}'::jsonb) - 'pre_commit_plan' - 'plan_sha256' - 'job_wide_guards',
           status = $4,
           updated_at = now()
       WHERE id = $1::uuid
       RETURNING *`,
      [jobId, JSON.stringify(fileHashes), JSON.stringify(existingOpts), nextStatus],
    );

    return {
      chunk: normalizeChunkRow(chunkRes.rows[0]),
      job: normalizeJobRow(updatedJobRes.rows[0]!),
    };
  });
}

export async function planMigrationJob(
  pool: Pool,
  ctx: ActorContext,
  jobId: string,
  override?: PlanMigrationJobInput,
  quotaCache: OrgQuotaCache = createOrgQuotaCache(),
): Promise<MigrationV2PlanResult> {
  return withOrgTx(pool, ctx.orgId, async (client) => {
    const jobRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM public.crm_migration_jobs WHERE id = $1::uuid FOR UPDATE`,
      [jobId],
    );
    const jobRow = jobRes.rows[0];
    if (!jobRow) {
      throw new CrmDomainError(404, 'MIGRATION_JOB_NOT_FOUND', `Migration job '${jobId}' not found`);
    }
    const job = normalizeJobRow(jobRow);
    if (isLockedMigrationStatus(job.status)) {
      throw new CrmDomainError(
        409,
        'MIGRATION_JOB_LOCKED',
        `Cannot plan migration job '${jobId}' with status '${job.status}'`,
        { job_id: jobId, status: job.status },
      );
    }
    const storedOptions = mergeMigrationOptions(job.options_json);
    const options = mergeMigrationOptions(job.options_json, override);

    const chunksRes = await client.query<RawChunkRow>(
      `SELECT org_id, job_id, entity_type, chunk_index, file_sha256, row_start, row_count, payload_csv, status, committed_at::text, payload_purged_at::text, created_at::text
       FROM public.crm_migration_job_chunks
       WHERE job_id = $1::uuid
       ORDER BY entity_type ASC, chunk_index ASC`,
      [jobId],
    );
    const activeItemsRes = await client.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt
       FROM public.crm_migration_job_items
       WHERE job_id = $1::uuid
         AND action IN ('created', 'updated')
         AND reverted_at IS NULL`,
      [jobId],
    );
    const chunks = chunksRes.rows;
    const alreadyCommittedChunks = chunks.filter((c) => c.status === 'committed');
    const pendingChunks = chunks
      .filter((c) => c.status === 'staged')
      .sort(
        (a, b) =>
          CHUNK_ENTITY_RANK[a.entity_type] - CHUNK_ENTITY_RANK[b.entity_type] ||
          Number(a.chunk_index) - Number(b.chunk_index),
      );
    const hasCommittedWork =
      alreadyCommittedChunks.length > 0 || Number(activeItemsRes.rows[0]?.cnt ?? 0) > 0;

    if (hasCommittedWork) {
      assertFrozenMigrationOptionsUnchanged(jobId, storedOptions, options);
    }

    const chunksToPlan = alreadyCommittedChunks.length > 0 ? pendingChunks : chunks;
    validateChunkManifest(chunks, options, { requireNonPurgedFor: chunksToPlan });
    const fileHashes = buildFileHashesSummary(chunks);
    const planFileHashes = buildFileHashesSummary(chunksToPlan);

    const existingJobWideGuards =
      alreadyCommittedChunks.length > 0
        ? (extractStoredJobWideGuards(job.reconciliation_json) ??
          (await computeJobWideGuardsTx(client, job, chunks, options)))
        : null;
    const exec = await runMigrationPipelineTx(pool, client, ctx, job, chunksToPlan, options, {
      dryRun: true,
      quotaCache,
      jobWideGuards: existingJobWideGuards,
    });

    const wouldCreate = emptyNumberByEntity();
    wouldCreate.company = exec.companiesCreated;
    wouldCreate.person = exec.peopleCreated;
    wouldCreate.deal = exec.dealsCreated;
    wouldCreate.activity = exec.activitiesCreated;
    wouldCreate.task = exec.tasksCreated;
    wouldCreate.list = exec.listsCreated;
    wouldCreate.list_entry = exec.listEntriesCreated;
    wouldCreate.custom_field = exec.customFieldsToRegister.length;

    const wouldUpdate = emptyNumberByEntity();
    wouldUpdate.company = exec.companiesUpdated;
    wouldUpdate.person = exec.peopleUpdated;
    wouldUpdate.deal = exec.dealsUpdated;
    wouldUpdate.list_entry = exec.listEntriesUpdated;

    const estimatedCounts = buildPlanEstimatedCounts(exec, wouldCreate, wouldUpdate);

    const unmappedStages = [
      ...new Set(
        exec.stageDistribution
          .filter((s) => s.requires_mapping || s.status === 'unmapped')
          .map((s) => s.source_stage),
      ),
    ].sort((a, b) => a.localeCompare(b));

    const ambiguousMatches = exec.conflicts.filter((c) =>
      ['multiple_title_matches', 'multiple_name_matches', 'existing_has_external_id', 'identity_conflict'].includes(
        c.reason,
      ),
    ).length;

    const planSha = computeMigrationPlanHash({
      jobId: job.id,
      source: job.source,
      fileHashes: planFileHashes,
      options,
      wouldCreate,
      wouldUpdate,
      estimatedCounts,
      dispositions: exec.planDispositions,
    });

    const storedFileHashes = {
      ...fileHashes,
      last_plan_sha256: planSha,
      ...(typeof job.file_hashes_json?.staged_payloads_purged_at === 'string'
        ? { staged_payloads_purged_at: job.file_hashes_json.staged_payloads_purged_at }
        : {}),
    };

    const committedOrphansRaw =
      alreadyCommittedChunks.length > 0 &&
      job.reconciliation_json &&
      typeof job.reconciliation_json === 'object' &&
      Array.isArray((job.reconciliation_json as Record<string, unknown>).orphaned_associations)
        ? ((job.reconciliation_json as Record<string, unknown>)
            .orphaned_associations as MigrationV2OrphanedAssociation[])
        : alreadyCommittedChunks.length > 0
          ? job.orphaned_associations_json
          : [];
    const persistedOrphans = [
      ...committedOrphansRaw.map(normalizeOrphanedAssociation),
      ...exec.orphanedAssociations,
    ];

    const planTotals = buildTotalsByEntityFromCounts(
      estimatedCounts,
      exec.sourceRowsByEntity,
      exec.inlineListEntriesCreated,
    );

    const plannedRows = buildPlannedReconciliationItems(exec.planDispositions);
    const preCommitPlan: StoredPreCommitPlanPayload = {
      plan_sha256: planSha,
      planned_rows: plannedRows,
      pre_commit_summary: {
        totals_by_entity: planTotals.totalsByEntity,
        orphaned_associations: exec.orphanedAssociations,
        conflicts: exec.conflicts,
        unmapped_owners: exec.unmappedOwners,
        stage_distribution: exec.stageDistribution,
        suppressed_emails: exec.suppressedEmails,
        warnings: exec.warnings,
        content_fidelity: exec.contentFidelity,
      },
    };
    const nextReconciliationJson: Record<string, unknown> =
      alreadyCommittedChunks.length > 0 &&
      job.reconciliation_json &&
      typeof job.reconciliation_json === 'object' &&
      !Array.isArray(job.reconciliation_json)
        ? {
            ...(job.reconciliation_json as Record<string, unknown>),
            plan_sha256: planSha,
            pre_commit_plan: preCommitPlan,
          }
        : { pre_commit_plan: preCommitPlan };

    const nextStatus = resolvePostPlanStatus(job.status, hasCommittedWork);
    assertMigrationTransition(jobId, job.status, nextStatus, { hasCommittedWork });

    await client.query(
      `UPDATE public.crm_migration_jobs
       SET options_json = $2::jsonb,
           file_hashes_json = $3::jsonb,
           orphaned_associations_json = $4::jsonb,
           reconciliation_json = $5::jsonb,
           status = $6,
           updated_at = now()
       WHERE id = $1::uuid`,
      [
        jobId,
        JSON.stringify(options),
        JSON.stringify(storedFileHashes),
        JSON.stringify(persistedOrphans),
        JSON.stringify(nextReconciliationJson),
        nextStatus,
      ],
    );

    const planResult: MigrationV2PlanResult = {
      job_id: job.id,
      status: nextStatus,
      plan_sha256: planSha,
      staged_chunks: chunksToPlan.length,
      dedupe_strategy: options.dedupe_strategy,
      would_create: wouldCreate,
      would_update: wouldUpdate,
      estimated_counts: estimatedCounts,
      totals_by_entity: planTotals.totalsByEntity,
      lists_to_create: exec.listsCreated,
      list_entries_to_create: exec.listEntriesCreated,
      dedupe_conflicts: exec.dedupeConflicts,
      has_blocking_conflicts:
        exec.dedupeConflicts.length > 0 ||
        exec.conflicts.some((c) => c.reason === 'repeated_list_membership_unsupported'),
      unmapped_owners: exec.unmappedOwners,
      unmapped_stages: unmappedStages,
      stage_distribution: exec.stageDistribution,
      custom_fields_to_register: exec.customFieldsToRegister,
      orphaned_associations: exec.orphanedAssociations,
      conflicts: exec.conflicts,
      suppressed_contacts: exec.suppressedContacts,
      suppressed_emails: exec.suppressedEmails,
      total_deal_amount_by_currency: exec.totalDealAmountByCurrency,
      won_revenue_by_quarter: exec.wonRevenueByQuarter,
      ambiguous_matches: ambiguousMatches,
      content_fidelity: exec.contentFidelity,
      warnings: exec.warnings,
    };
    migrationV2PlanResponseSchema.parse(planResult);
    return planResult;
  });
}

export async function commitMigrationJob(
  pool: Pool,
  ctx: ActorContext,
  jobId: string,
  opts: CommitMigrationJobOptions & { core?: CrmRepository; quotaCache?: OrgQuotaCache } = {},
): Promise<CommitMigrationJobResult> {
  const quotaCache = opts.quotaCache ?? createOrgQuotaCache();

  const out = await withOrgTx(pool, ctx.orgId, async (client) => {
    const jobRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM public.crm_migration_jobs WHERE id = $1::uuid FOR UPDATE`,
      [jobId],
    );
    const jobRow = jobRes.rows[0];
    if (!jobRow) {
      throw new CrmDomainError(404, 'MIGRATION_JOB_NOT_FOUND', `Migration job '${jobId}' not found`);
    }
    const job = normalizeJobRow(jobRow);

    if (job.status === 'completed') {
      const stored =
        job.reconciliation_json && typeof job.reconciliation_json === 'object'
          ? (job.reconciliation_json as Record<string, unknown>)
          : {};
      return {
        job,
        reconciliation: stripInternalReconciliationFields(stored),
        committedChunks: 0,
        remainingChunks: 0,
        netInsertedRecords: 0,
        invalidateMeta: false,
      };
    }
    if (job.status === 'rolled_back' || job.status === 'partially_rolled_back') {
      throw new CrmDomainError(
        409,
        'MIGRATION_ALREADY_ROLLED_BACK',
        `Migration job '${jobId}' was already rolled back and cannot be re-committed`,
      );
    }
    if (job.status === 'failed') {
      throw new CrmDomainError(
        409,
        'MIGRATION_JOB_FAILED',
        `Migration job '${jobId}' is in failed state and cannot be committed`,
      );
    }

    const chunksRes = await client.query<RawChunkRow>(
      `SELECT org_id, job_id, entity_type, chunk_index, file_sha256, row_start, row_count, payload_csv, status, committed_at::text, payload_purged_at::text, created_at::text
       FROM public.crm_migration_job_chunks
       WHERE job_id = $1::uuid
       ORDER BY entity_type ASC, chunk_index ASC`,
      [jobId],
    );
    const chunks = chunksRes.rows;
    if (chunks.length === 0) {
      throw new CrmDomainError(422, 'NO_STAGED_CHUNKS', `Migration job '${jobId}' has no staged chunks to commit`);
    }

    const options = mergeMigrationOptions(job.options_json);
    const pendingChunks = chunks
      .filter((c) => c.status === 'staged')
      .sort(
        (a, b) =>
          CHUNK_ENTITY_RANK[a.entity_type] - CHUNK_ENTITY_RANK[b.entity_type] ||
          Number(a.chunk_index) - Number(b.chunk_index),
      );

    // Validate full chunk manifest contiguity, expected counts, header compatibility, and non-purged pending payloads
    validateChunkManifest(chunks, options, { requireNonPurgedFor: pendingChunks });

    const fileHashes = buildFileHashesSummary(chunks);
    const beforeTotals = parseOrgTotals(job.before_totals_json);
    const alreadyCommittedChunks = chunks.filter((c) => c.status === 'committed');

    const chunkLimit =
      opts.chunkLimit !== undefined && Number.isInteger(opts.chunkLimit) && opts.chunkLimit >= 1
        ? opts.chunkLimit
        : pendingChunks.length;
    const selectedChunks = pendingChunks.slice(0, chunkLimit);
    const remainingChunks = Math.max(0, pendingChunks.length - selectedChunks.length);

    // Evaluate job-wide cross-chunk invariants BEFORE any partial chunk_limit commit writes
    // (or reload persisted job_wide_guards when resuming after prior partial chunk commits).
    const storedJobWideGuards =
      alreadyCommittedChunks.length > 0 ? extractStoredJobWideGuards(job.reconciliation_json) : null;
    const activeJobWideGuards =
      storedJobWideGuards ??
      (remainingChunks > 0 || alreadyCommittedChunks.length > 0
        ? await computeJobWideGuardsTx(client, job, chunks, options)
        : null);

    if (opts.expectedPlanSha256) {
      const planChunks = alreadyCommittedChunks.length > 0 ? pendingChunks : chunks;
      const planFileHashes = buildFileHashesSummary(planChunks);
      const dryExec = await runMigrationPipelineTx(pool, client, ctx, job, planChunks, options, {
        dryRun: true,
        quotaCache,
        jobWideGuards: alreadyCommittedChunks.length > 0 ? activeJobWideGuards : null,
      });
      const dryCreate = emptyNumberByEntity();
      dryCreate.company = dryExec.companiesCreated;
      dryCreate.person = dryExec.peopleCreated;
      dryCreate.deal = dryExec.dealsCreated;
      dryCreate.activity = dryExec.activitiesCreated;
      dryCreate.task = dryExec.tasksCreated;
      dryCreate.list = dryExec.listsCreated;
      dryCreate.list_entry = dryExec.listEntriesCreated;
      dryCreate.custom_field = dryExec.customFieldsToRegister.length;
      const dryUpdate = emptyNumberByEntity();
      dryUpdate.company = dryExec.companiesUpdated;
      dryUpdate.person = dryExec.peopleUpdated;
      dryUpdate.deal = dryExec.dealsUpdated;
      dryUpdate.list_entry = dryExec.listEntriesUpdated;
      const dryEstimatedCounts = buildPlanEstimatedCounts(dryExec, dryCreate, dryUpdate);
      const currentPlanSha = computeMigrationPlanHash({
        jobId: job.id,
        source: job.source,
        fileHashes: planFileHashes,
        options,
        wouldCreate: dryCreate,
        wouldUpdate: dryUpdate,
        estimatedCounts: dryEstimatedCounts,
        dispositions: dryExec.planDispositions,
      });
      if (currentPlanSha !== opts.expectedPlanSha256.toLowerCase()) {
        throw new CrmDomainError(
          409,
          'PLAN_HASH_MISMATCH',
          `Migration plan hash changed before commit (expected ${opts.expectedPlanSha256}, current ${currentPlanSha}); re-run /plan before committing`,
          { expected_plan_sha256: opts.expectedPlanSha256, current_plan_sha256: currentPlanSha },
        );
      }
    }

    // For dedupe_strategy='fail', preflight across ALL remaining pending chunks (not just
    // chunk_limit subset!) BEFORE issuing ANY business-record writes!
    if (options.dedupe_strategy === 'fail' && pendingChunks.length > 0) {
      const preflight = await runMigrationPipelineTx(pool, client, ctx, job, pendingChunks, options, {
        dryRun: true,
        quotaCache,
        jobWideGuards: alreadyCommittedChunks.length > 0 ? activeJobWideGuards : null,
      });
      if (preflight.dedupeConflicts.length > 0) {
        throw new CrmDomainError(
          409,
          'DEDUPE_CONFLICT',
          `Cannot commit migration job '${jobId}' under dedupe_strategy=fail: ${preflight.dedupeConflicts.length} incoming row(s) matched existing workspace record(s).`,
          {
            job_id: jobId,
            dedupe_strategy: 'fail',
            dedupe_conflicts: preflight.dedupeConflicts,
          },
        );
      }
    }

    const exec = await runMigrationPipelineTx(pool, client, ctx, job, selectedChunks, options, {
      dryRun: false,
      quotaCache,
      jobWideGuards: activeJobWideGuards,
    });

    if (options.dedupe_strategy === 'fail' && exec.dedupeConflicts.length > 0) {
      throw new CrmDomainError(
        409,
        'DEDUPE_CONFLICT',
        `Cannot commit migration job '${jobId}' under dedupe_strategy=fail: ${exec.dedupeConflicts.length} incoming row(s) matched existing workspace record(s).`,
        {
          job_id: jobId,
          dedupe_strategy: 'fail',
          dedupe_conflicts: exec.dedupeConflicts,
        },
      );
    }

    // Persist durable source-identity mappings FIRST so snapshotted prior mappings attach to
    // exec.jobItems before inserting ALL touched items in ONE batched unnest(...) INSERT (0 DB loops!)
    if (exec.jobItems.length > 0) {
      const identityLinks: Array<{ entry: SourceIdentityEntry; item: MigrationJobItemRecordInput }> = [];
      for (const item of exec.jobItems) {
        if (item.action !== 'created' && item.action !== 'updated') continue;
        if (!item.recordId || !item.sourceExternalId?.trim()) continue;
        if (
          item.entityType === 'company' ||
          item.entityType === 'person' ||
          item.entityType === 'deal' ||
          item.entityType === 'list'
        ) {
          identityLinks.push({
            entry: {
              sourceProvider: job.source,
              sourceObjectType: item.entityType,
              sourceRecordId: item.sourceExternalId.trim(),
              targetEntityType: item.entityType,
              targetRecordId: item.recordId,
              lastJobId: jobId,
            },
            item,
          });
        }
      }
      if (identityLinks.length > 0) {
        const upsertResult = await upsertSourceIdentitiesTx(
          client,
          ctx.orgId,
          identityLinks.map((x) => x.entry),
        );
        attachSourceIdentitySnapshotsToJobItems(identityLinks, upsertResult.changes);
      }

      await client.query(
        `INSERT INTO public.crm_migration_job_items
           (org_id, job_id, entity_type, action, record_id, chunk_index, source_row_number, source_external_id, reason_code, error_message, before_snapshot_json, record_updated_at_after)
         SELECT $1, $2::uuid, u.entity_type, u.action, u.record_id, u.chunk_index, u.source_row_number, u.source_external_id, u.reason_code, u.error_message, u.before_snapshot_json, u.record_updated_at_after
         FROM unnest(
           $3::text[], $4::text[], $5::uuid[], $6::integer[], $7::integer[], $8::text[], $9::text[], $10::text[], $11::jsonb[], $12::timestamptz[]
         ) AS u(entity_type, action, record_id, chunk_index, source_row_number, source_external_id, reason_code, error_message, before_snapshot_json, record_updated_at_after)`,
        [
          ctx.orgId,
          jobId,
          exec.jobItems.map((i) => i.entityType),
          exec.jobItems.map((i) => i.action),
          exec.jobItems.map((i) => i.recordId),
          exec.jobItems.map((i) => i.chunkIndex ?? null),
          exec.jobItems.map((i) => i.sourceRowNumber),
          exec.jobItems.map((i) => i.sourceExternalId),
          exec.jobItems.map((i) => i.reasonCode ?? null),
          exec.jobItems.map((i) => i.errorMessage ?? null),
          exec.jobItems.map((i) => (i.beforeSnapshot ? JSON.stringify(i.beforeSnapshot) : null)),
          exec.jobItems.map((i) => i.recordUpdatedAtAfter),
        ],
      );
    }

    // Mark ONLY the committed batch of chunks as 'committed'
    if (selectedChunks.length > 0) {
      await client.query(
        `UPDATE public.crm_migration_job_chunks AS ch
         SET status = 'committed', committed_at = now()
         FROM unnest($2::text[], $3::integer[]) AS u(entity_type, chunk_index)
         WHERE ch.job_id = $1::uuid
           AND ch.entity_type = u.entity_type
           AND ch.chunk_index = u.chunk_index`,
        [
          jobId,
          selectedChunks.map((c) => c.entity_type),
          selectedChunks.map((c) => Number(c.chunk_index)),
        ],
      );
    }

    // Aggregate ALL persisted item counts for this job so partial + resumed commits build exact cumulative reconciliation!
    const allItemCountsRes = await client.query<{
      entity_type: MigrationV2ItemEntityType;
      action: keyof MigrationV2EntityCounts;
      cnt: number;
    }>(
      `SELECT entity_type, action, count(*)::int AS cnt
       FROM public.crm_migration_job_items
       WHERE job_id = $1::uuid
       GROUP BY entity_type, action`,
      [jobId],
    );
    const cumulativeCounts = emptyEntityCounts();
    for (const row of allItemCountsRes.rows) {
      if (cumulativeCounts[row.entity_type] && row.action in cumulativeCounts[row.entity_type]) {
        cumulativeCounts[row.entity_type][row.action] = Number(row.cnt ?? 0);
      }
    }

    const totalSourceRowsByEntity: Record<MigrationV2ChunkEntityType, number> = {
      company: 0,
      person: 0,
      deal: 0,
      activity: 0,
      list: 0,
    };
    const committedSet = new Set(
      [...alreadyCommittedChunks, ...selectedChunks].map((c) => `${c.entity_type}:${c.chunk_index}`),
    );
    for (const ch of chunks) {
      if (committedSet.has(`${ch.entity_type}:${ch.chunk_index}`)) {
        totalSourceRowsByEntity[ch.entity_type] += Number(ch.row_count);
      }
    }

    const priorRec =
      alreadyCommittedChunks.length > 0 &&
      job.reconciliation_json &&
      typeof job.reconciliation_json === 'object' &&
      'totals_by_entity' in job.reconciliation_json
        ? (job.reconciliation_json as unknown as MigrationV2ReconciliationReport & {
            inline_list_entries_created?: number;
          })
        : null;

    const mergedOrphans = [
      ...(priorRec?.orphaned_associations ?? []),
      ...exec.orphanedAssociations,
    ];
    const mergedConflicts = dedupeMigrationConflicts([
      ...(priorRec?.conflicts ?? []),
      ...exec.conflicts,
    ]);
    const mergedWarnings = [...new Set([...(priorRec?.warnings ?? []), ...exec.warnings])];
    const mergedUnmappedOwners = [
      ...new Set([...(priorRec?.unmapped_owners ?? []), ...exec.unmappedOwners]),
    ].sort((a, b) => a.localeCompare(b));
    const mergedSuppressedEmails = [
      ...new Set([...(priorRec?.withdrawn_addresses?.suppressed_emails ?? []), ...exec.suppressedEmails]),
    ].sort();
    const mergedCustomFields = [
      ...(priorRec?.custom_fields_registered ?? []),
      ...exec.customFieldsRegistered,
    ];
    const mergedStageDistribution = mergeStageDistributions(
      priorRec?.stage_distribution ?? [],
      exec.stageDistribution,
    );
    const mergedContentFidelity = mergeContentFidelity(priorRec?.content_fidelity, exec.contentFidelity);
    const cumulativeInlineListEntries =
      (priorRec?.inline_list_entries_created ?? 0) + exec.inlineListEntriesCreated;
    const mergedCommittedItemMeta: Record<string, CommittedItemMetaEntry> = {
      ...extractCommittedItemMeta(job.reconciliation_json),
    };
    for (const ji of exec.jobItems) {
      const hasMeta =
        ji.matchReason !== undefined ||
        (ji.changedFields && ji.changedFields.length > 0) ||
        (ji.warnings && ji.warnings.length > 0) ||
        ji.consentEffect !== undefined ||
        (ji.identitySourceColumns && Object.keys(ji.identitySourceColumns).length > 0) ||
        ji.sourceColumn !== undefined ||
        ji.originalBodyLength !== undefined ||
        ji.storedBodyLength !== undefined ||
        ji.contentPreserved !== undefined;
      if (!hasMeta) continue;
      const metaKey = buildCommittedItemMetaKey({
        entity_type: ji.entityType,
        chunk_index: ji.chunkIndex ?? null,
        source_row_number: ji.sourceRowNumber,
        action: ji.action,
        source_external_id: ji.sourceExternalId,
      });
      mergedCommittedItemMeta[metaKey] = {
        ...(ji.matchReason !== undefined ? { match_reason: ji.matchReason } : {}),
        ...(ji.changedFields && ji.changedFields.length > 0 ? { changed_fields: ji.changedFields } : {}),
        ...(ji.warnings && ji.warnings.length > 0 ? { warnings: ji.warnings } : {}),
        ...(ji.consentEffect !== undefined ? { consent_effect: ji.consentEffect } : {}),
        ...(ji.identitySourceColumns && Object.keys(ji.identitySourceColumns).length > 0
          ? { identity_source_columns: ji.identitySourceColumns }
          : {}),
        ...(ji.sourceColumn !== undefined ? { source_column: ji.sourceColumn } : {}),
        ...(ji.originalBodyLength !== undefined ? { original_body_length: ji.originalBodyLength } : {}),
        ...(ji.storedBodyLength !== undefined ? { stored_body_length: ji.storedBodyLength } : {}),
        ...(ji.contentPreserved !== undefined ? { content_preserved: ji.contentPreserved } : {}),
      };
    }

    const afterTotals = await snapshotOrgTotalsTx(client);
    const nextStatus: MigrationV2JobStatus = remainingChunks > 0 ? 'partial' : 'completed';
    assertMigrationTransition(jobId, job.status, nextStatus, { hasCommittedWork: true });
    const committedAt = nextStatus === 'completed' ? new Date().toISOString() : job.committed_at;
    const jobStub: MigrationV2Job = {
      ...job,
      status: nextStatus,
      committed_at: committedAt,
    };

    const activePlanSha =
      typeof job.file_hashes_json?.last_plan_sha256 === 'string' &&
      /^[0-9a-f]{64}$/.test(job.file_hashes_json.last_plan_sha256)
        ? job.file_hashes_json.last_plan_sha256
        : null;

    const reconciliation = buildReconciliationFromExecution({
      job: jobStub,
      beforeTotals,
      afterTotals,
      fileHashes,
      unconfirmedChunks: remainingChunks,
      counts: cumulativeCounts,
      sourceRowsByEntity: totalSourceRowsByEntity,
      inlineListEntriesCreated: cumulativeInlineListEntries,
      suppressedEmails: mergedSuppressedEmails,
      orphanedAssociations: mergedOrphans,
      conflicts: mergedConflicts,
      unmappedOwners: mergedUnmappedOwners,
      stageDistribution: mergedStageDistribution,
      customFieldsRegistered: mergedCustomFields,
      contentFidelity: mergedContentFidelity,
      planSha256: activePlanSha,
      warnings: mergedWarnings,
    });

    let remainingPreCommitPlan: StoredPreCommitPlanPayload | null = null;
    if (remainingChunks > 0) {
      const remainingPendingChunks = pendingChunks.slice(chunkLimit);
      const remainingChunkKeySet = new Set(
        remainingPendingChunks.map((c) => `${c.entity_type}:${Number(c.chunk_index)}`),
      );
      const priorPreCommit = extractStoredPreCommitPlan(job.reconciliation_json);
      if (priorPreCommit) {
        remainingPreCommitPlan = {
          ...priorPreCommit,
          planned_rows: filterPlannedRowsByChunkKeys(priorPreCommit.planned_rows, remainingChunkKeySet),
        };
      } else {
        const remExec = await runMigrationPipelineTx(pool, client, ctx, job, remainingPendingChunks, options, {
          dryRun: true,
          quotaCache,
          jobWideGuards: activeJobWideGuards,
        });
        const remCreate = emptyNumberByEntity();
        remCreate.company = remExec.companiesCreated;
        remCreate.person = remExec.peopleCreated;
        remCreate.deal = remExec.dealsCreated;
        remCreate.activity = remExec.activitiesCreated;
        remCreate.task = remExec.tasksCreated;
        remCreate.list = remExec.listsCreated;
        remCreate.list_entry = remExec.listEntriesCreated;
        remCreate.custom_field = remExec.customFieldsToRegister.length;
        const remUpdate = emptyNumberByEntity();
        remUpdate.company = remExec.companiesUpdated;
        remUpdate.person = remExec.peopleUpdated;
        remUpdate.deal = remExec.dealsUpdated;
        remUpdate.list_entry = remExec.listEntriesUpdated;
        const remEst = buildPlanEstimatedCounts(remExec, remCreate, remUpdate);
        const remTotals = buildTotalsByEntityFromCounts(
          remEst,
          remExec.sourceRowsByEntity,
          remExec.inlineListEntriesCreated,
        );
        const remSha = computeMigrationPlanHash({
          jobId: job.id,
          source: job.source,
          fileHashes: buildFileHashesSummary(remainingPendingChunks),
          options,
          wouldCreate: remCreate,
          wouldUpdate: remUpdate,
          estimatedCounts: remEst,
          dispositions: remExec.planDispositions,
        });
        remainingPreCommitPlan = {
          plan_sha256: remSha,
          planned_rows: buildPlannedReconciliationItems(remExec.planDispositions),
          pre_commit_summary: {
            totals_by_entity: remTotals.totalsByEntity,
            orphaned_associations: remExec.orphanedAssociations,
            conflicts: remExec.conflicts,
            unmapped_owners: remExec.unmappedOwners,
            stage_distribution: remExec.stageDistribution,
            suppressed_emails: remExec.suppressedEmails,
            warnings: remExec.warnings,
            content_fidelity: remExec.contentFidelity,
          },
        };
      }
    }

    const persistedRecPayload = {
      ...reconciliation,
      inline_list_entries_created: cumulativeInlineListEntries,
      ...(remainingPreCommitPlan ? { pre_commit_plan: remainingPreCommitPlan } : {}),
      ...(activeJobWideGuards && remainingChunks > 0 ? { job_wide_guards: activeJobWideGuards } : {}),
      ...(Object.keys(mergedCommittedItemMeta).length > 0
        ? { committed_item_meta: mergedCommittedItemMeta }
        : {}),
    };
    const storedFileHashes = {
      ...fileHashes,
      ...(typeof job.file_hashes_json?.last_plan_sha256 === 'string'
        ? { last_plan_sha256: job.file_hashes_json.last_plan_sha256 }
        : {}),
      ...(typeof job.file_hashes_json?.staged_payloads_purged_at === 'string'
        ? { staged_payloads_purged_at: job.file_hashes_json.staged_payloads_purged_at }
        : {}),
    };

    const updatedRes = await client.query<Record<string, unknown>>(
      `UPDATE public.crm_migration_jobs
       SET status = $2,
           file_hashes_json = $3::jsonb,
           after_totals_json = $4::jsonb,
           reconciliation_json = $5::jsonb,
           orphaned_associations_json = $6::jsonb,
           committed_at = COALESCE($7::timestamptz, committed_at),
           updated_at = now()
       WHERE id = $1::uuid
       RETURNING *`,
      [
        jobId,
        nextStatus,
        JSON.stringify(storedFileHashes),
        JSON.stringify(afterTotals),
        JSON.stringify(persistedRecPayload),
        JSON.stringify(mergedOrphans),
        committedAt,
      ],
    );

    await client.query(
      `INSERT INTO public.crm_audit_events
         (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
       VALUES ($1, 'migration_job', $2::uuid, 'migration.committed', $3, $4, $5, $6, $7::jsonb)`,
      [
        ctx.orgId,
        jobId,
        ctx.sourceKind,
        ctx.actorKind,
        ctx.actorId,
        ctx.ledgerReceiptId ?? null,
        JSON.stringify({
          source: job.source,
          status: nextStatus,
          committed_chunks: selectedChunks.length,
          remaining_chunks: remainingChunks,
          balanced: reconciliation.balanced,
          clean: reconciliation.clean,
          deltas: reconciliation.deltas,
          orphaned_count: mergedOrphans.length,
        }),
      ],
    );

    return {
      job: normalizeJobRow(updatedRes.rows[0]!),
      reconciliation,
      committedChunks: selectedChunks.length,
      remainingChunks,
      netInsertedRecords: exec.netInsertedRecords,
      invalidateMeta: exec.customFieldsRegistered.length > 0 || exec.listsCreated > 0,
    };
  });

  if (out.netInsertedRecords > 0) {
    quotaCache.recordCountCache.delete(ctx.orgId);
  }
  if (out.invalidateMeta) {
    opts.core?.invalidateOrgCache(ctx.orgId);
  }
  return {
    job: out.job,
    reconciliation: out.reconciliation,
    committed_chunks: out.committedChunks,
    remaining_chunks: out.remainingChunks,
  };
}

export async function getMigrationReconciliation(
  pool: Pool,
  ctx: ActorContext,
  jobId: string,
  opts: { includeItems?: boolean } = {},
): Promise<MigrationV2ReconciliationReport> {
  const includeItems = opts.includeItems ?? true;
  return withOrgRead(pool, ctx.orgId, async (client) => {
    const res = await client.query<{
      job: Record<string, unknown> | null;
      unconfirmed_chunks: number;
      staged_chunk_keys: string[] | null;
    }>(
      `SELECT
         (SELECT row_to_json(j) FROM public.crm_migration_jobs j WHERE j.id = $1::uuid LIMIT 1) AS job,
         (SELECT count(*)::int FROM public.crm_migration_job_chunks ch WHERE ch.job_id = $1::uuid AND ch.status <> 'committed') AS unconfirmed_chunks,
         (SELECT array_agg(ch.entity_type || ':' || ch.chunk_index::text) FROM public.crm_migration_job_chunks ch WHERE ch.job_id = $1::uuid AND ch.status = 'staged') AS staged_chunk_keys`,
      [jobId],
    );
    const row = res.rows[0];
    if (!row?.job) {
      throw new CrmDomainError(404, 'MIGRATION_JOB_NOT_FOUND', `Migration job '${jobId}' not found`);
    }
    const job = normalizeJobRow(row.job);
    const unconfirmedChunks = Number(row.unconfirmed_chunks ?? 0);
    const stagedChunkKeySet = new Set(row.staged_chunk_keys ?? []);
    const activePlanSha =
      typeof job.file_hashes_json?.last_plan_sha256 === 'string' &&
      /^[0-9a-f]{64}$/.test(job.file_hashes_json.last_plan_sha256)
        ? job.file_hashes_json.last_plan_sha256
        : null;

    let committedItems: MigrationV2ReconciliationItemRow[] | undefined;
    if (includeItems) {
      const itemsRes = await client.query<{
        entity_type: MigrationV2ItemEntityType;
        chunk_index: number | null;
        source_row_number: number | null;
        action: MigrationV2ItemAction;
        reason_code: string | null;
        source_external_id: string | null;
        record_id: string | null;
        error_message: string | null;
      }>(
        `SELECT entity_type, chunk_index, source_row_number, action, reason_code, source_external_id, record_id, error_message
         FROM public.crm_migration_job_items
         WHERE job_id = $1::uuid
         ORDER BY entity_type ASC, chunk_index ASC NULLS LAST, source_row_number ASC NULLS LAST, created_at ASC`,
        [jobId],
      );
      const committedMetaMap = extractCommittedItemMeta(job.reconciliation_json);
      committedItems = itemsRes.rows.map((r) => {
        const base: MigrationV2ReconciliationItemRow = {
          entity_type: r.entity_type,
          chunk_index: r.chunk_index !== null ? Number(r.chunk_index) : null,
          source_row_number: r.source_row_number !== null ? Number(r.source_row_number) : null,
          action: r.action,
          reason_code: r.reason_code,
          source_external_id: r.source_external_id,
          record_id: r.record_id,
          error_message: r.error_message,
          commit_status: 'committed' as const,
        };
        const meta = committedMetaMap[buildCommittedItemMetaKey(base)];
        return meta ? { ...base, ...meta } : base;
      });
    }

    if (
      job.reconciliation_json &&
      typeof job.reconciliation_json === 'object' &&
      'totals_by_entity' in job.reconciliation_json
    ) {
      const stored = job.reconciliation_json as Record<string, unknown>;
      const storedPreCommit = extractStoredPreCommitPlan(stored);
      const pendingItems =
        includeItems && unconfirmedChunks > 0 && storedPreCommit
          ? filterPlannedRowsByChunkKeys(storedPreCommit.planned_rows, stagedChunkKeySet)
          : [];
      const combinedItems = includeItems
        ? sortReconciliationItems([...(committedItems ?? []), ...pendingItems])
        : undefined;
      const contentPreserved =
        stored.content_fidelity &&
        typeof stored.content_fidelity === 'object' &&
        typeof (stored.content_fidelity as Record<string, unknown>).content_preserved === 'boolean'
          ? Boolean((stored.content_fidelity as Record<string, unknown>).content_preserved)
          : true;
      const cleanRaw =
        typeof stored.clean === 'boolean'
          ? stored.clean && contentPreserved
          : Boolean(stored.balanced) &&
            contentPreserved &&
            ALL_ITEM_ENTITY_TYPES.every((et) => {
              const r = (stored.totals_by_entity as Record<string, MigrationV2EntityReconciliationRow>)?.[et];
              return !r || (r.skipped === 0 && r.rejected === 0 && r.orphaned === 0);
            });
      const stripped = stripInternalReconciliationFields(stored);
      return {
        ...stripped,
        status: job.status,
        rolled_back_at: job.rolled_back_at,
        unconfirmed_chunks: unconfirmedChunks,
        remaining_chunks: unconfirmedChunks,
        plan_sha256: activePlanSha ?? (unconfirmedChunks === 0 ? (stripped.plan_sha256 ?? null) : null),
        clean: cleanRaw,
        ...(combinedItems ? { items: combinedItems } : {}),
      };
    }

    // Job is not committed yet; serve persisted plan rows bound to plan_sha256 when planned,
    // or synthesize empty snapshot before /plan (or after chunk upload invalidation).
    const beforeTotals = parseOrgTotals(job.before_totals_json);
    const currentTotals = await snapshotOrgTotalsTx(client);
    const preCommitPlan = extractStoredPreCommitPlan(job.reconciliation_json);
    const preCommitValid =
      preCommitPlan !== null && activePlanSha !== null && preCommitPlan.plan_sha256 === activePlanSha;

    const emptyRows: Record<MigrationV2ItemEntityType, MigrationV2EntityReconciliationRow> = {
      company: { source_rows: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0, unaccounted: 0, balanced: false },
      person: { source_rows: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0, unaccounted: 0, balanced: false },
      deal: { source_rows: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0, unaccounted: 0, balanced: false },
      activity: { source_rows: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0, unaccounted: 0, balanced: false },
      task: { source_rows: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0, unaccounted: 0, balanced: false },
      record_link: { source_rows: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0, unaccounted: 0, balanced: false },
      list: { source_rows: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0, unaccounted: 0, balanced: false },
      list_entry: { source_rows: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0, unaccounted: 0, balanced: false },
      custom_field: { source_rows: 0, created: 0, updated: 0, unchanged: 0, skipped: 0, rejected: 0, orphaned: 0, suppressed: 0, unaccounted: 0, balanced: false },
    };

    const preSummary = preCommitValid ? preCommitPlan.pre_commit_summary : null;
    const preItems = includeItems
      ? preCommitValid
        ? preCommitPlan.planned_rows.map((r) => ({ ...r, commit_status: 'pending' as const }))
        : []
      : undefined;

    return {
      job_id: job.id,
      source: job.source,
      status: job.status,
      committed_at: job.committed_at,
      rolled_back_at: job.rolled_back_at,
      file_hashes: job.file_hashes_json,
      before_totals: beforeTotals,
      after_totals: currentTotals,
      deltas: {
        companies: currentTotals.companies - beforeTotals.companies,
        people: currentTotals.people - beforeTotals.people,
        deals: currentTotals.deals - beforeTotals.deals,
        activities: currentTotals.activities - beforeTotals.activities,
        tasks: currentTotals.tasks - beforeTotals.tasks,
        lists: currentTotals.lists - beforeTotals.lists,
        list_entries: currentTotals.list_entries - beforeTotals.list_entries,
        withdrawn_suppressions: currentTotals.withdrawn_suppressions - beforeTotals.withdrawn_suppressions,
        withdrawn_people: currentTotals.withdrawn_people - beforeTotals.withdrawn_people,
      },
      deal_pipeline_totals: {
        before: beforeTotals.deal_totals_by_status_currency,
        after: currentTotals.deal_totals_by_status_currency,
        delta: diffPipelineTotals(
          beforeTotals.deal_totals_by_status_currency,
          currentTotals.deal_totals_by_status_currency,
        ),
      },
      totals_by_entity: preSummary?.totals_by_entity ?? emptyRows,
      withdrawn_addresses: {
        before_suppressions: beforeTotals.withdrawn_suppressions,
        after_suppressions: currentTotals.withdrawn_suppressions,
        newly_suppressed: Math.max(0, currentTotals.withdrawn_suppressions - beforeTotals.withdrawn_suppressions),
        suppressed_emails: preSummary?.suppressed_emails ?? [],
      },
      orphaned_associations: preSummary?.orphaned_associations ?? job.orphaned_associations_json,
      conflicts: preSummary?.conflicts ?? [],
      unmapped_owners: preSummary?.unmapped_owners ?? [],
      stage_distribution: preSummary?.stage_distribution ?? [],
      custom_fields_registered: [],
      unconfirmed_chunks: unconfirmedChunks,
      remaining_chunks: unconfirmedChunks,
      balanced: false,
      clean: false,
      plan_sha256: preCommitValid ? preCommitPlan.plan_sha256 : null,
      ...(preSummary?.content_fidelity ? { content_fidelity: preSummary.content_fidelity } : {}),
      ...(preItems ? { items: preItems } : {}),
      warnings: preSummary?.warnings ?? [],
    };
  });
}

export async function purgeMigrationStagedPayloads(
  pool: Pool,
  ctx: ActorContext,
  jobId: string,
): Promise<MigrationV2PurgeStagedPayloadsResult> {
  return withOrgTx(pool, ctx.orgId, async (client) => {
    const jobRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM public.crm_migration_jobs WHERE id = $1::uuid FOR UPDATE`,
      [jobId],
    );
    const jobRow = jobRes.rows[0];
    if (!jobRow) {
      throw new CrmDomainError(404, 'MIGRATION_JOB_NOT_FOUND', `Migration job '${jobId}' not found`);
    }
    const status = String(jobRow.status);
    if (status === 'running') {
      throw new CrmDomainError(
        409,
        'MIGRATION_JOB_RUNNING',
        `Cannot purge staged payloads while migration job '${jobId}' is running`,
        { job_id: jobId, status },
      );
    }

    const totalRes = await client.query<{ total_chunks: number; first_purged_at: string | null }>(
      `SELECT count(*)::int AS total_chunks, MIN(payload_purged_at)::text AS first_purged_at
       FROM public.crm_migration_job_chunks
       WHERE job_id = $1::uuid`,
      [jobId],
    );
    const totalChunks = Number(totalRes.rows[0]?.total_chunks ?? 0);

    const purgedRes = await client.query<{ entity_type: string; chunk_index: number; purged_at: string }>(
      `UPDATE public.crm_migration_job_chunks
       SET payload_csv = '',
           payload_purged_at = COALESCE(payload_purged_at, now())
       WHERE job_id = $1::uuid
         AND (payload_csv <> '' OR payload_purged_at IS NULL)
       RETURNING entity_type, chunk_index, payload_purged_at::text AS purged_at`,
      [jobId],
    );

    const purgedAt = purgedRes.rows[0]?.purged_at
      ? new Date(purgedRes.rows[0].purged_at).toISOString()
      : totalRes.rows[0]?.first_purged_at
        ? new Date(totalRes.rows[0].first_purged_at).toISOString()
        : new Date().toISOString();

    await client.query(
      `UPDATE public.crm_migration_jobs
       SET file_hashes_json = jsonb_set(file_hashes_json, '{staged_payloads_purged_at}', to_jsonb($2::text), true),
           updated_at = now()
       WHERE id = $1::uuid`,
      [jobId, purgedAt],
    );

    await client.query(
      `INSERT INTO public.crm_audit_events
         (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
       VALUES ($1, 'migration_job', $2::uuid, 'migration.staged_payloads_purged', $3, $4, $5, $6, $7::jsonb)`,
      [
        ctx.orgId,
        jobId,
        ctx.sourceKind,
        ctx.actorKind,
        ctx.actorId,
        ctx.ledgerReceiptId ?? null,
        JSON.stringify({
          purged_chunks: purgedRes.rows.length,
          total_chunks: totalChunks,
          purged_at: purgedAt,
        }),
      ],
    );

    return {
      job_id: jobId,
      purged_chunks: purgedRes.rows.length,
      total_chunks: totalChunks,
      purged_at: purgedAt,
      reconciliation_retained: true as const,
    };
  });
}

// =========================================================================
// CONSENT-PRESERVING ATOMIC ROLLBACK (MIGRATION V2 JOBS & BULK MANIFESTS)
// =========================================================================

interface JobItemRow {
  id: string;
  entity_type: MigrationV2ItemEntityType;
  action: 'created' | 'updated';
  record_id: string;
  before_snapshot_json: Record<string, unknown> | null;
  record_updated_at_after: string | null;
}

interface RecordRollbackGroup {
  key: string;
  entityType: MigrationV2ItemEntityType;
  recordId: string;
  wasCreated: boolean;
  representativeItemId: string;
  allItemIds: string[];
  earliestBeforeSnapshot: Record<string, unknown> | null;
  latestExpectedUpdatedAt: string | null;
  latestPostImportEmailIdentities: unknown[] | null;
  trackedSourceIdentitySnapshots: SourceIdentitySnapshotEntry[] | null;
}

const PG_TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}(?::?\d{2})?)$/i;

function parsePgTimestampToEpochMicros(raw: string): bigint | null {
  const m = PG_TS_RE.exec(raw.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const fracStr = (m[7] ?? '').slice(0, 6).padEnd(6, '0');
  const tz = m[8]!;
  let offsetSeconds = 0;
  if (tz.toUpperCase() !== 'Z') {
    const sign = tz.startsWith('-') ? -1 : 1;
    const digits = tz.slice(1).replace(':', '');
    const tzH = Number(digits.slice(0, 2));
    const tzM = digits.length >= 4 ? Number(digits.slice(2, 4)) : 0;
    offsetSeconds = sign * (tzH * 3600 + tzM * 60);
  }
  const baseMs = Date.UTC(year, month - 1, day, hour, minute, second);
  if (!Number.isFinite(baseMs)) return null;
  return BigInt(baseMs) * 1000n - BigInt(offsetSeconds) * 1_000_000n + BigInt(fracStr);
}

function comparePgTimestampsMicros(a: string, b: string): number {
  const am = parsePgTimestampToEpochMicros(a);
  const bm = parsePgTimestampToEpochMicros(b);
  if (am !== null && bm !== null) {
    return am < bm ? -1 : am > bm ? 1 : 0;
  }
  const ad = new Date(a).getTime();
  const bd = new Date(b).getTime();
  if (Number.isFinite(ad) && Number.isFinite(bd)) {
    return ad < bd ? -1 : ad > bd ? 1 : 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function formatEmailConflictList(
  emails: readonly string[],
  maxBudgetChars: number,
  maxItems = 5,
): string {
  if (emails.length === 0) return '';
  const shown: string[] = [];
  let used = 0;
  for (let i = 0; i < emails.length && shown.length < maxItems; i += 1) {
    const em = emails[i]!;
    const sep = shown.length > 0 ? 2 : 0;
    const remainingAfter = emails.length - (shown.length + 1);
    const suffixReserve = remainingAfter > 0 ? ` (+${remainingAfter} more)`.length : 0;
    if (shown.length > 0 && used + sep + em.length + suffixReserve > maxBudgetChars) {
      break;
    }
    if (shown.length === 0 && em.length + suffixReserve > maxBudgetChars) {
      const avail = Math.max(12, maxBudgetChars - suffixReserve);
      shown.push(truncateMigrationText(em, avail));
      used += shown[0]!.length;
      break;
    }
    shown.push(em);
    used += sep + em.length;
  }
  const omitted = emails.length - shown.length;
  return omitted > 0 ? `${shown.join(', ')} (+${omitted} more)` : shown.join(', ');
}

function buildRecordRollbackGroups(chronologicalItems: readonly JobItemRow[]): RecordRollbackGroup[] {
  const byKey = new Map<string, RecordRollbackGroup>();
  for (const item of chronologicalItems) {
    const key = `${item.entity_type}:${item.record_id}`;
    const postEmails = Array.isArray(item.before_snapshot_json?.__post_import_email_identities)
      ? (item.before_snapshot_json.__post_import_email_identities as unknown[])
      : null;
    const idSnaps = extractSourceIdentitySnapshotsFromBeforeJson(item.before_snapshot_json);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        key,
        entityType: item.entity_type,
        recordId: item.record_id,
        wasCreated: item.action === 'created',
        representativeItemId: item.id,
        allItemIds: [item.id],
        earliestBeforeSnapshot:
          item.action === 'updated' && item.before_snapshot_json ? item.before_snapshot_json : null,
        latestExpectedUpdatedAt: item.record_updated_at_after,
        latestPostImportEmailIdentities: postEmails,
        trackedSourceIdentitySnapshots: idSnaps !== null ? [...idSnaps] : null,
      });
    } else {
      existing.allItemIds.push(item.id);
      existing.representativeItemId = item.id;
      if (item.action === 'created') existing.wasCreated = true;
      if (!existing.earliestBeforeSnapshot && item.action === 'updated' && item.before_snapshot_json) {
        existing.earliestBeforeSnapshot = item.before_snapshot_json;
      }
      if (
        item.record_updated_at_after &&
        (!existing.latestExpectedUpdatedAt ||
          comparePgTimestampsMicros(item.record_updated_at_after, existing.latestExpectedUpdatedAt) > 0)
      ) {
        existing.latestExpectedUpdatedAt = item.record_updated_at_after;
      }
      if (postEmails !== null) {
        existing.latestPostImportEmailIdentities = postEmails;
      }
      if (idSnaps !== null) {
        existing.trackedSourceIdentitySnapshots = existing.trackedSourceIdentitySnapshots
          ? [...existing.trackedSourceIdentitySnapshots, ...idSnaps]
          : [...idSnaps];
      }
    }
  }
  return [...byKey.values()];
}

async function detectModifiedRecordsTx(
  client: PoolClient,
  tableName: 'crm_companies' | 'crm_people' | 'crm_deals' | 'crm_tasks' | 'crm_lists' | 'crm_list_entries' | 'crm_field_definitions' | 'crm_custom_records',
  items: ReadonlyArray<{ itemId: string; entityType: MigrationV2ItemEntityType; recordId: string; expectedUpdatedAt: string | null }>,
): Promise<MigrationV2RollbackConflict[]> {
  const checkable = items.filter((i) => Boolean(i.expectedUpdatedAt));
  if (checkable.length === 0) return [];
  const res = await client.query<{ id: string; current_updated_at: string }>(
    `SELECT t.id, t.updated_at::text AS current_updated_at
     FROM public.${tableName} t
     JOIN unnest($1::uuid[], $2::timestamptz[]) AS u(id, expected_updated_at)
       ON t.id = u.id
     WHERE t.updated_at > u.expected_updated_at`,
    [checkable.map((i) => i.recordId), checkable.map((i) => i.expectedUpdatedAt)],
  );
  const modifiedById = new Map(res.rows.map((r) => [r.id, r.current_updated_at]));
  const conflicts: MigrationV2RollbackConflict[] = [];
  for (const item of checkable) {
    const currentTs = modifiedById.get(item.recordId);
    if (currentTs) {
      conflicts.push({
        item_id: item.itemId,
        entity_type: item.entityType,
        record_id: item.recordId,
        reason: truncateMigrationText(
          `Modified after import (current updated_at ${currentTs} > post-import ${item.expectedUpdatedAt})`,
          500,
        ),
      });
    }
  }
  return conflicts;
}

async function restoreUpdatedListEntriesTx(
  client: PoolClient,
  items: ReadonlyArray<{ recordId: string; snapshot: Record<string, unknown> }>,
): Promise<number> {
  if (items.length === 0) return 0;
  const res = await client.query<{ id: string }>(
    `UPDATE public.crm_list_entries AS e
     SET entry_values_json = COALESCE(u.entry_values_json, e.entry_values_json),
         updated_at = now()
     FROM unnest($1::uuid[], $2::jsonb[]) AS u(id, entry_values_json)
     WHERE e.id = u.id
     RETURNING e.id`,
    [
      items.map((x) => x.recordId),
      items.map((x) =>
        x.snapshot.entry_values_json && typeof x.snapshot.entry_values_json === 'object'
          ? JSON.stringify(x.snapshot.entry_values_json)
          : null,
      ),
    ],
  );
  return res.rows.length;
}

async function restoreUpdatedDealsTx(
  client: PoolClient,
  items: ReadonlyArray<{ recordId: string; snapshot: Record<string, unknown> }>,
): Promise<number> {
  if (items.length === 0) return 0;
  const res = await client.query<{ id: string }>(
    `UPDATE public.crm_deals AS d
     SET title = COALESCE(u.title, d.title),
         pipeline_slug = COALESCE(u.pipeline_slug, d.pipeline_slug),
         stage_slug = COALESCE(u.stage_slug, d.stage_slug),
         status = COALESCE(u.status, d.status),
         won_at = u.won_at,
         stage_entered_at = COALESCE(u.stage_entered_at, d.stage_entered_at),
         forecast_category = COALESCE(u.forecast_category, d.forecast_category),
         amount_cents = COALESCE(u.amount_cents, d.amount_cents),
         currency = COALESCE(u.currency, d.currency),
         probability_bps = COALESCE(u.probability_bps, d.probability_bps),
         close_date = u.close_date,
         company_id = u.company_id,
         primary_person_id = u.primary_person_id,
         owner_id = u.owner_id,
         custom_fields = COALESCE(u.custom_fields, d.custom_fields),
         updated_at = now()
     FROM unnest(
       $1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[], $6::timestamptz[],
       $7::text[], $8::bigint[], $9::text[], $10::smallint[], $11::date[],
       $12::uuid[], $13::uuid[], $14::text[], $15::jsonb[], $16::timestamptz[]
     ) AS u(
       id, title, pipeline_slug, stage_slug, status, won_at,
       forecast_category, amount_cents, currency, probability_bps, close_date,
       company_id, primary_person_id, owner_id, custom_fields, stage_entered_at
     )
     WHERE d.id = u.id
     RETURNING d.id`,
    [
      items.map((x) => x.recordId),
      items.map((x) => (typeof x.snapshot.title === 'string' ? x.snapshot.title : null)),
      items.map((x) => (typeof x.snapshot.pipeline_slug === 'string' ? x.snapshot.pipeline_slug : null)),
      items.map((x) => (typeof x.snapshot.stage_slug === 'string' ? x.snapshot.stage_slug : null)),
      items.map((x) => (typeof x.snapshot.status === 'string' ? x.snapshot.status : null)),
      items.map((x) => (typeof x.snapshot.won_at === 'string' ? x.snapshot.won_at : null)),
      items.map((x) => (typeof x.snapshot.forecast_category === 'string' ? x.snapshot.forecast_category : null)),
      items.map((x) => (x.snapshot.amount_cents !== undefined && x.snapshot.amount_cents !== null ? Number(x.snapshot.amount_cents) : null)),
      items.map((x) => (typeof x.snapshot.currency === 'string' ? x.snapshot.currency : null)),
      items.map((x) => (x.snapshot.probability_bps !== undefined && x.snapshot.probability_bps !== null ? Number(x.snapshot.probability_bps) : null)),
      items.map((x) => (typeof x.snapshot.close_date === 'string' ? x.snapshot.close_date : null)),
      items.map((x) => (typeof x.snapshot.company_id === 'string' ? x.snapshot.company_id : null)),
      items.map((x) => (typeof x.snapshot.primary_person_id === 'string' ? x.snapshot.primary_person_id : null)),
      items.map((x) => (typeof x.snapshot.owner_id === 'string' ? x.snapshot.owner_id : null)),
      items.map((x) =>
        x.snapshot.custom_fields && typeof x.snapshot.custom_fields === 'object'
          ? JSON.stringify(x.snapshot.custom_fields)
          : null,
      ),
      items.map((x) => (typeof x.snapshot.stage_entered_at === 'string' ? x.snapshot.stage_entered_at : null)),
    ],
  );
  return res.rows.length;
}

/**
 * Restores updated people from their pre-import snapshot while STRICTLY enforcing
 * the compliance invariant: NEVER revert `consent_state` from `'withdrawn'` back to `'unknown'`/`'granted'`.
 */
async function restoreUpdatedPeopleTx(
  client: PoolClient,
  items: ReadonlyArray<{ recordId: string; snapshot: Record<string, unknown> }>,
): Promise<number> {
  if (items.length === 0) return 0;
  const res = await client.query<{ id: string }>(
    `UPDATE public.crm_people AS p
     SET first_name = u.first_name,
         last_name = u.last_name,
         primary_email_norm = u.primary_email_norm,
         emails_json = COALESCE(u.emails_json, p.emails_json),
         phones_json = COALESCE(u.phones_json, p.phones_json),
         title = u.title,
         company_id = u.company_id,
         owner_id = u.owner_id,
         consent_state = CASE
           WHEN p.consent_state = 'withdrawn' THEN 'withdrawn'
           ELSE COALESCE(u.consent_state, p.consent_state)
         END,
         custom_fields = COALESCE(u.custom_fields, p.custom_fields),
         updated_at = now()
     FROM unnest(
       $1::uuid[], $2::text[], $3::text[], $4::text[], $5::jsonb[], $6::jsonb[],
       $7::text[], $8::uuid[], $9::text[], $10::text[], $11::jsonb[]
     ) AS u(
       id, first_name, last_name, primary_email_norm, emails_json, phones_json,
       title, company_id, owner_id, consent_state, custom_fields
     )
     WHERE p.id = u.id
     RETURNING p.id`,
    [
      items.map((x) => x.recordId),
      items.map((x) => (typeof x.snapshot.first_name === 'string' ? x.snapshot.first_name : null)),
      items.map((x) => (typeof x.snapshot.last_name === 'string' ? x.snapshot.last_name : null)),
      items.map((x) => (typeof x.snapshot.primary_email_norm === 'string' ? x.snapshot.primary_email_norm : null)),
      items.map((x) => (Array.isArray(x.snapshot.emails_json) ? JSON.stringify(x.snapshot.emails_json) : null)),
      items.map((x) => (Array.isArray(x.snapshot.phones_json) ? JSON.stringify(x.snapshot.phones_json) : null)),
      items.map((x) => (typeof x.snapshot.title === 'string' ? x.snapshot.title : null)),
      items.map((x) => (typeof x.snapshot.company_id === 'string' ? x.snapshot.company_id : null)),
      items.map((x) => (typeof x.snapshot.owner_id === 'string' ? x.snapshot.owner_id : null)),
      items.map((x) => (typeof x.snapshot.consent_state === 'string' ? x.snapshot.consent_state : null)),
      items.map((x) =>
        x.snapshot.custom_fields && typeof x.snapshot.custom_fields === 'object'
          ? JSON.stringify(x.snapshot.custom_fields)
          : null,
      ),
    ],
  );
  return res.rows.length;
}

interface SnapshottedEmailIdentity {
  email_norm: string;
  is_primary: boolean;
  source: string;
  updated_at?: string;
}

function extractPriorEmailIdentitiesFromSnapshot(
  snapshot: Record<string, unknown>,
): Array<{ email_norm: string; is_primary: boolean; source: string }> {
  if (Array.isArray(snapshot.email_identities)) {
    const out: Array<{ email_norm: string; is_primary: boolean; source: string }> = [];
    for (const raw of snapshot.email_identities) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const r = raw as Record<string, unknown>;
      const emailNorm = typeof r.email_norm === 'string' ? r.email_norm.trim().toLowerCase() : '';
      if (!emailNorm) continue;
      out.push({
        email_norm: emailNorm,
        is_primary: Boolean(r.is_primary),
        source: typeof r.source === 'string' && r.source.trim() ? r.source.trim().slice(0, 80) : 'crm',
      });
    }
    return out;
  }
  // Fallback for pre-0043 snapshots lacking explicit email_identities: reconstruct from primary + emails_json
  const primary =
    typeof snapshot.primary_email_norm === 'string' ? snapshot.primary_email_norm.trim().toLowerCase() : '';
  const all = new Set<string>();
  if (primary) all.add(primary);
  if (Array.isArray(snapshot.emails_json)) {
    for (const e of snapshot.emails_json) {
      if (typeof e === 'string' && e.trim()) all.add(e.trim().toLowerCase());
    }
  }
  return [...all]
    .sort()
    .map((email_norm) => ({ email_norm, is_primary: email_norm === primary, source: 'crm' }));
}

/**
 * Detects intervening manual edits to `public.crm_contact_email_identities` after migration commit
 * in ONE batched SQL query (0 DB loops): checks added aliases, removed aliases, primary changes,
 * source mutations, and exact microsecond post-import `updated_at` changes.
 */
async function detectModifiedEmailIdentitiesTx(
  client: PoolClient,
  personGroups: readonly RecordRollbackGroup[],
): Promise<MigrationV2RollbackConflict[]> {
  if (personGroups.length === 0) return [];
  const personIds = [...new Set(personGroups.map((g) => g.recordId))];
  const curRes = await client.query<{
    person_id: string;
    email_norm: string;
    is_primary: boolean;
    source: string;
    updated_at: string;
  }>(
    `SELECT person_id, email_norm, is_primary, source, updated_at::text
     FROM public.crm_contact_email_identities
     WHERE person_id = ANY($1::uuid[])
     ORDER BY person_id ASC, email_norm ASC`,
    [personIds],
  );
  const currentByPerson = new Map<
    string,
    Array<{ email_norm: string; is_primary: boolean; source: string; updated_at: string }>
  >();
  for (const row of curRes.rows) {
    const list = currentByPerson.get(row.person_id) ?? [];
    list.push({
      email_norm: row.email_norm.toLowerCase(),
      is_primary: Boolean(row.is_primary),
      source: row.source,
      updated_at: row.updated_at,
    });
    currentByPerson.set(row.person_id, list);
  }

  const conflicts: MigrationV2RollbackConflict[] = [];
  for (const group of personGroups) {
    const currentRows = currentByPerson.get(group.recordId) ?? [];
    const postSnapRaw = group.latestPostImportEmailIdentities;
    if (Array.isArray(postSnapRaw)) {
      const expectedByEmail = new Map<string, SnapshottedEmailIdentity>();
      for (const raw of postSnapRaw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const r = raw as Record<string, unknown>;
        const em = typeof r.email_norm === 'string' ? r.email_norm.trim().toLowerCase() : '';
        if (!em) continue;
        expectedByEmail.set(em, {
          email_norm: em,
          is_primary: Boolean(r.is_primary),
          source: typeof r.source === 'string' ? r.source : 'crm',
          updated_at: typeof r.updated_at === 'string' ? r.updated_at : undefined,
        });
      }
      const currentByEmail = new Map(currentRows.map((r) => [r.email_norm, r]));
      const added: string[] = [];
      const removed: string[] = [];
      const modified: string[] = [];

      for (const [em, cur] of currentByEmail.entries()) {
        const exp = expectedByEmail.get(em);
        if (!exp) {
          added.push(em);
        } else if (cur.is_primary !== exp.is_primary || cur.source !== exp.source) {
          modified.push(em);
        } else if (exp.updated_at && comparePgTimestampsMicros(cur.updated_at, exp.updated_at) !== 0) {
          modified.push(em);
        }
      }
      for (const em of expectedByEmail.keys()) {
        if (!currentByEmail.has(em)) removed.push(em);
      }

      const diffCount = added.length + removed.length + modified.length;
      if (diffCount > 0) {
        const activeBuckets = (added.length > 0 ? 1 : 0) + (removed.length > 0 ? 1 : 0) + (modified.length > 0 ? 1 : 0);
        const perBucketBudget = Math.max(80, Math.floor(380 / Math.max(1, activeBuckets)));
        const parts: string[] = [];
        if (added.length > 0) parts.push(`added [${formatEmailConflictList(added, perBucketBudget)}]`);
        if (removed.length > 0) parts.push(`removed [${formatEmailConflictList(removed, perBucketBudget)}]`);
        if (modified.length > 0) parts.push(`modified [${formatEmailConflictList(modified, perBucketBudget)}]`);
        conflicts.push({
          item_id: group.representativeItemId,
          entity_type: 'person',
          record_id: group.recordId,
          reason: truncateMigrationText(
            `Email identities in crm_contact_email_identities modified after import (${parts.join('; ')})`,
            500,
          ),
          dependent_table: 'crm_contact_email_identities',
          dependent_count: diffCount,
        });
      }
    } else if (group.latestExpectedUpdatedAt) {
      const newer = currentRows.filter(
        (r) => comparePgTimestampsMicros(r.updated_at, group.latestExpectedUpdatedAt!) > 0,
      );
      if (newer.length > 0) {
        const summary = formatEmailConflictList(
          newer.map((n) => n.email_norm),
          380,
        );
        conflicts.push({
          item_id: group.representativeItemId,
          entity_type: 'person',
          record_id: group.recordId,
          reason: truncateMigrationText(
            `Email identities in crm_contact_email_identities modified after import (${summary})`,
            500,
          ),
          dependent_table: 'crm_contact_email_identities',
          dependent_count: newer.length,
        });
      }
    }
  }
  return conflicts;
}

/**
 * Restores exact prior `public.crm_contact_email_identities` rows for updated people
 * during rollback (removing any mistakenly imported aliases so operational email routing
 * stops resolving them to the restored contact) while NEVER touching `crm_email_suppressions`.
 * Executes in at most 2 batched SQL statements (0 DB loops).
 */
async function restoreUpdatedPersonEmailIdentitiesTx(
  client: PoolClient,
  orgId: string,
  items: ReadonlyArray<{ recordId: string; snapshot: Record<string, unknown> }>,
): Promise<void> {
  if (items.length === 0) return;

  const personIds: string[] = [];
  const allowedEmailArraysJson: string[] = [];
  const priorRowsToRestore: Array<{
    personId: string;
    emailNorm: string;
    isPrimary: boolean;
    source: string;
  }> = [];

  for (const item of items) {
    const prior = extractPriorEmailIdentitiesFromSnapshot(item.snapshot);
    personIds.push(item.recordId);
    allowedEmailArraysJson.push(JSON.stringify(prior.map((p) => p.email_norm)));
    for (const p of prior) {
      priorRowsToRestore.push({
        personId: item.recordId,
        emailNorm: p.email_norm,
        isPrimary: p.is_primary,
        source: p.source,
      });
    }
  }

  // 1. Delete any email identities added by the migration that did not exist before import
  await client.query(
    `DELETE FROM public.crm_contact_email_identities AS i
     USING unnest($1::uuid[], $2::jsonb[]) AS u(person_id, allowed_emails)
     WHERE i.person_id = u.person_id
       AND NOT EXISTS (
         SELECT 1
         FROM jsonb_array_elements_text(u.allowed_emails) AS a(email_norm)
         WHERE a.email_norm = i.email_norm
       )`,
    [personIds, allowedEmailArraysJson],
  );

  // 2. Restore exact prior identity rows (including original is_primary flag and source)
  if (priorRowsToRestore.length > 0) {
    await client.query(
      `INSERT INTO public.crm_contact_email_identities
         (org_id, person_id, email_norm, is_primary, source, updated_at)
       SELECT $1, u.person_id, u.email_norm, u.is_primary, u.source, now()
       FROM unnest($2::uuid[], $3::text[], $4::boolean[], $5::text[])
         AS u(person_id, email_norm, is_primary, source)
       ON CONFLICT (org_id, person_id, email_norm) DO UPDATE SET
         is_primary = EXCLUDED.is_primary,
         source = EXCLUDED.source,
         updated_at = now()`,
      [
        orgId,
        priorRowsToRestore.map((r) => r.personId),
        priorRowsToRestore.map((r) => r.emailNorm),
        priorRowsToRestore.map((r) => r.isPrimary),
        priorRowsToRestore.map((r) => r.source),
      ],
    );
  }
}

async function restoreUpdatedCompaniesTx(
  client: PoolClient,
  items: ReadonlyArray<{ recordId: string; snapshot: Record<string, unknown> }>,
): Promise<number> {
  if (items.length === 0) return 0;
  const res = await client.query<{ id: string }>(
    `UPDATE public.crm_companies AS co
     SET name = COALESCE(u.name, co.name),
         domain_norm = u.domain_norm,
         industry = u.industry,
         arr_cents = u.arr_cents,
         currency = COALESCE(u.currency, co.currency),
         owner_id = u.owner_id,
         lifecycle_stage = COALESCE(u.lifecycle_stage, co.lifecycle_stage),
         external_refs = COALESCE(u.external_refs, co.external_refs),
         custom_fields = COALESCE(u.custom_fields, co.custom_fields),
         updated_at = now()
     FROM unnest(
       $1::uuid[], $2::text[], $3::text[], $4::text[], $5::bigint[], $6::text[],
       $7::text[], $8::text[], $9::jsonb[], $10::jsonb[]
     ) AS u(
       id, name, domain_norm, industry, arr_cents, currency,
       owner_id, lifecycle_stage, external_refs, custom_fields
     )
     WHERE co.id = u.id
     RETURNING co.id`,
    [
      items.map((x) => x.recordId),
      items.map((x) => (typeof x.snapshot.name === 'string' ? x.snapshot.name : null)),
      items.map((x) => (typeof x.snapshot.domain_norm === 'string' ? x.snapshot.domain_norm : null)),
      items.map((x) => (typeof x.snapshot.industry === 'string' ? x.snapshot.industry : null)),
      items.map((x) => (x.snapshot.arr_cents !== undefined && x.snapshot.arr_cents !== null ? Number(x.snapshot.arr_cents) : null)),
      items.map((x) => (typeof x.snapshot.currency === 'string' ? x.snapshot.currency : null)),
      items.map((x) => (typeof x.snapshot.owner_id === 'string' ? x.snapshot.owner_id : null)),
      items.map((x) => (typeof x.snapshot.lifecycle_stage === 'string' ? x.snapshot.lifecycle_stage : null)),
      items.map((x) =>
        x.snapshot.external_refs && typeof x.snapshot.external_refs === 'object'
          ? JSON.stringify(x.snapshot.external_refs)
          : null,
      ),
      items.map((x) =>
        x.snapshot.custom_fields && typeof x.snapshot.custom_fields === 'object'
          ? JSON.stringify(x.snapshot.custom_fields)
          : null,
      ),
    ],
  );
  return res.rows.length;
}

/**
 * Reverses created people while strictly preserving withdrawn consent records:
 * - Created people with `consent_state = 'withdrawn'` are archived (`archived_at = now(), company_id = NULL`)
 *   so their withdrawn consent survives intact while freeing created parent companies for deletion.
 * - Non-withdrawn created people are deleted when unreferenced (or archived if referenced by a kept child).
 */
async function reverseCreatedPeopleTx(client: PoolClient, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const uniqueIds = [...new Set(ids)];
  const archivedWithdrawnRes = await client.query<{ id: string }>(
    `UPDATE public.crm_people
     SET archived_at = COALESCE(archived_at, now()),
         company_id = NULL,
         updated_at = now()
     WHERE id = ANY($1::uuid[]) AND consent_state = 'withdrawn'
     RETURNING id`,
    [uniqueIds],
  );
  const deletedRes = await client.query<{ id: string }>(
    `DELETE FROM public.crm_people p
     WHERE p.id = ANY($1::uuid[])
       AND p.consent_state <> 'withdrawn'
       AND NOT EXISTS (SELECT 1 FROM public.crm_deals d WHERE d.primary_person_id = p.id)
     RETURNING p.id`,
    [uniqueIds],
  );
  const handled = new Set([...archivedWithdrawnRes.rows.map((r) => r.id), ...deletedRes.rows.map((r) => r.id)]);
  const remaining = uniqueIds.filter((id) => !handled.has(id));
  let archivedRemaining = 0;
  if (remaining.length > 0) {
    const remRes = await client.query<{ id: string }>(
      `UPDATE public.crm_people
       SET archived_at = COALESCE(archived_at, now()),
           company_id = NULL,
           updated_at = now()
       WHERE id = ANY($1::uuid[])
       RETURNING id`,
      [remaining],
    );
    archivedRemaining = remRes.rows.length;
  }
  return archivedWithdrawnRes.rows.length + deletedRes.rows.length + archivedRemaining;
}

async function reverseCreatedCompaniesTx(client: PoolClient, ids: readonly string[]): Promise<number> {
  if (ids.length === 0) return 0;
  const uniqueIds = [...new Set(ids)];
  const deletedRes = await client.query<{ id: string }>(
    `DELETE FROM public.crm_companies c
     WHERE c.id = ANY($1::uuid[])
       AND NOT EXISTS (SELECT 1 FROM public.crm_deals d WHERE d.company_id = c.id)
       AND NOT EXISTS (SELECT 1 FROM public.crm_people p WHERE p.company_id = c.id)
       AND NOT EXISTS (SELECT 1 FROM public.crm_subscriptions s WHERE s.company_id = c.id)
       AND NOT EXISTS (SELECT 1 FROM public.crm_companies child WHERE child.parent_company_id = c.id)
     RETURNING c.id`,
    [uniqueIds],
  );
  const deletedSet = new Set(deletedRes.rows.map((r) => r.id));
  const remaining = uniqueIds.filter((id) => !deletedSet.has(id));
  let archivedRemaining = 0;
  if (remaining.length > 0) {
    const archRes = await client.query<{ id: string }>(
      `UPDATE public.crm_companies
       SET archived_at = COALESCE(archived_at, now()),
           updated_at = now()
       WHERE id = ANY($1::uuid[])
       RETURNING id`,
      [remaining],
    );
    archivedRemaining = archRes.rows.length;
  }
  return deletedRes.rows.length + archivedRemaining;
}

/**
 * Detects ALL post-migration external dependent work across commercial, buyer-room,
 * activity, task, cadence, subscription, link, and list tables in 3 batched SQL queries (0 DB loops).
 * For created records, ANY external dependent row blocks deletion regardless of timestamp.
 * For updated records, ONLY external dependent rows created strictly after post-import timestamp flag a conflict.
 */
async function detectExternalDependentWorkTx(
  client: PoolClient,
  jobId: string,
  groups: readonly RecordRollbackGroup[],
): Promise<MigrationV2RollbackConflict[]> {
  const ownBatchNotePattern = `%(migration %, batch migv2_${jobId})%`;
  const createdIdsOf = (et: MigrationV2ItemEntityType) => [
    ...new Set(groups.filter((g) => g.entityType === et && g.wasCreated).map((g) => g.recordId)),
  ];
  const jobActivityIds = createdIdsOf('activity');
  const jobTaskIds = createdIdsOf('task');
  const jobLinkIds = createdIdsOf('record_link');
  const jobListEntryIds = createdIdsOf('list_entry');
  const jobCreatedDealIds = createdIdsOf('deal');
  const jobCreatedPersonIds = createdIdsOf('person');
  const jobCreatedCompanyIds = createdIdsOf('company');

  const conflicts: MigrationV2RollbackConflict[] = [];

  const dealGroups = groups.filter((g) => g.entityType === 'deal');
  if (dealGroups.length > 0) {
    const dealGroupByRecordId = new Map(dealGroups.map((g) => [g.recordId, g]));
    const dealIds = [...dealGroupByRecordId.keys()];
    const dealIsCreated = dealIds.map((id) => dealGroupByRecordId.get(id)!.wasCreated);
    const dealAfterTs = dealIds.map((id) => dealGroupByRecordId.get(id)!.latestExpectedUpdatedAt);

    const dealDepRes = await client.query<{ record_id: string; dependent_table: string; dependent_count: number }>(
      `WITH targets AS (
         SELECT id, is_created, after_ts
         FROM unnest($1::uuid[], $2::boolean[], $3::timestamptz[]) AS t(id, is_created, after_ts)
       )
       SELECT record_id, dependent_table, count(*)::int AS dependent_count
       FROM (
         SELECT t.id AS record_id, 'crm_quotes'::text AS dependent_table
         FROM targets t JOIN public.crm_quotes q ON q.deal_id = t.id
         WHERE t.is_created OR (t.after_ts IS NOT NULL AND q.created_at > t.after_ts)
         UNION ALL
         SELECT t.id, 'crm_deal_line_items'::text
         FROM targets t JOIN public.crm_deal_line_items li ON li.deal_id = t.id
         WHERE t.is_created OR (t.after_ts IS NOT NULL AND li.created_at > t.after_ts)
         UNION ALL
         SELECT t.id, 'crm_deal_room_milestones'::text
         FROM targets t JOIN public.crm_deal_room_milestones m ON m.deal_id = t.id
         WHERE t.is_created OR (t.after_ts IS NOT NULL AND m.created_at > t.after_ts)
         UNION ALL
         SELECT t.id, 'crm_deal_room_comments'::text
         FROM targets t JOIN public.crm_deal_room_comments c ON c.deal_id = t.id
         WHERE t.is_created OR (t.after_ts IS NOT NULL AND c.created_at > t.after_ts)
         UNION ALL
         SELECT t.id, 'crm_activities'::text
         FROM targets t JOIN public.crm_activities a ON a.object_slug = 'deal' AND a.record_id = t.id
         WHERE NOT (a.id = ANY($4::uuid[]))
           AND a.summary NOT LIKE $8
           AND (t.is_created OR (t.after_ts IS NOT NULL AND a.created_at > t.after_ts))
         UNION ALL
         SELECT t.id, 'crm_tasks'::text
         FROM targets t JOIN public.crm_tasks tk ON tk.object_slug = 'deal' AND tk.record_id = t.id
         WHERE NOT (tk.id = ANY($5::uuid[]))
           AND (t.is_created OR (t.after_ts IS NOT NULL AND tk.created_at > t.after_ts))
         UNION ALL
         SELECT t.id, 'crm_record_links'::text
         FROM targets t JOIN public.crm_record_links rl
           ON (rl.source_object_slug = 'deal' AND rl.source_record_id = t.id)
           OR (rl.target_object_slug = 'deal' AND rl.target_record_id = t.id)
         WHERE NOT (rl.id = ANY($6::uuid[]))
           AND (t.is_created OR (t.after_ts IS NOT NULL AND rl.created_at > t.after_ts))
         UNION ALL
         SELECT t.id, 'crm_subscriptions'::text
         FROM targets t JOIN public.crm_subscriptions s ON s.origin_deal_id = t.id
         WHERE t.is_created OR (t.after_ts IS NOT NULL AND s.created_at > t.after_ts)
         UNION ALL
         SELECT t.id, 'crm_list_entries'::text
         FROM targets t
         JOIN public.crm_list_entries le ON le.record_id = t.id
         JOIN public.crm_lists l ON l.id = le.list_id AND l.target_object_slug = 'deal'
         WHERE NOT (le.id = ANY($7::uuid[]))
           AND (t.is_created OR (t.after_ts IS NOT NULL AND le.created_at > t.after_ts))
       ) deps
       GROUP BY record_id, dependent_table
       ORDER BY record_id ASC, dependent_table ASC`,
      [dealIds, dealIsCreated, dealAfterTs, jobActivityIds, jobTaskIds, jobLinkIds, jobListEntryIds, ownBatchNotePattern],
    );

    for (const r of dealDepRes.rows) {
      const group = dealGroupByRecordId.get(r.record_id);
      if (!group) continue;
      conflicts.push({
        item_id: group.representativeItemId,
        entity_type: 'deal',
        record_id: r.record_id,
        reason: truncateMigrationText(
          `Dependent work exists in ${r.dependent_table} (${r.dependent_count} row(s) created outside this migration)`,
          500,
        ),
        dependent_table: r.dependent_table,
        dependent_count: Number(r.dependent_count),
      });
    }
  }

  const companyGroups = groups.filter((g) => g.entityType === 'company');
  if (companyGroups.length > 0) {
    const coGroupByRecordId = new Map(companyGroups.map((g) => [g.recordId, g]));
    const coIds = [...coGroupByRecordId.keys()];
    const coIsCreated = coIds.map((id) => coGroupByRecordId.get(id)!.wasCreated);
    const coAfterTs = coIds.map((id) => coGroupByRecordId.get(id)!.latestExpectedUpdatedAt);

    const coDepRes = await client.query<{ record_id: string; dependent_table: string; dependent_count: number }>(
      `WITH targets AS (
         SELECT id, is_created, after_ts
         FROM unnest($1::uuid[], $2::boolean[], $3::timestamptz[]) AS t(id, is_created, after_ts)
       )
       SELECT record_id, dependent_table, count(*)::int AS dependent_count
       FROM (
         SELECT t.id AS record_id, 'crm_deals'::text AS dependent_table
         FROM targets t JOIN public.crm_deals d ON d.company_id = t.id AND d.archived_at IS NULL
         WHERE NOT (d.id = ANY($4::uuid[]))
           AND (t.is_created OR (t.after_ts IS NOT NULL AND d.created_at > t.after_ts))
         UNION ALL
         SELECT t.id, 'crm_people'::text
         FROM targets t JOIN public.crm_people p ON p.company_id = t.id AND p.archived_at IS NULL
         WHERE NOT (p.id = ANY($5::uuid[]))
           AND (t.is_created OR (t.after_ts IS NOT NULL AND p.created_at > t.after_ts))
         UNION ALL
         SELECT t.id, 'crm_quotes'::text
         FROM targets t
         JOIN public.crm_deals d ON d.company_id = t.id
         JOIN public.crm_quotes q ON q.deal_id = d.id
         WHERE t.is_created OR (t.after_ts IS NOT NULL AND q.created_at > t.after_ts)
         UNION ALL
         SELECT t.id, 'crm_subscriptions'::text
         FROM targets t JOIN public.crm_subscriptions s ON s.company_id = t.id
         WHERE t.is_created OR (t.after_ts IS NOT NULL AND s.created_at > t.after_ts)
         UNION ALL
         SELECT t.id, 'crm_activities'::text
         FROM targets t JOIN public.crm_activities a ON a.object_slug = 'company' AND a.record_id = t.id
         WHERE NOT (a.id = ANY($6::uuid[]))
           AND a.summary NOT LIKE $11
           AND (t.is_created OR (t.after_ts IS NOT NULL AND a.created_at > t.after_ts))
         UNION ALL
         SELECT t.id, 'crm_tasks'::text
         FROM targets t JOIN public.crm_tasks tk ON tk.object_slug = 'company' AND tk.record_id = t.id
         WHERE NOT (tk.id = ANY($7::uuid[]))
           AND (t.is_created OR (t.after_ts IS NOT NULL AND tk.created_at > t.after_ts))
         UNION ALL
         SELECT t.id, 'crm_record_links'::text
         FROM targets t JOIN public.crm_record_links rl
           ON (rl.source_object_slug = 'company' AND rl.source_record_id = t.id)
           OR (rl.target_object_slug = 'company' AND rl.target_record_id = t.id)
         WHERE NOT (rl.id = ANY($8::uuid[]))
           AND (t.is_created OR (t.after_ts IS NOT NULL AND rl.created_at > t.after_ts))
         UNION ALL
         SELECT t.id, 'crm_companies'::text
         FROM targets t JOIN public.crm_companies child ON child.parent_company_id = t.id AND child.archived_at IS NULL
         WHERE NOT (child.id = ANY($9::uuid[]))
           AND (t.is_created OR (t.after_ts IS NOT NULL AND child.created_at > t.after_ts))
         UNION ALL
         SELECT t.id, 'crm_list_entries'::text
         FROM targets t
         JOIN public.crm_list_entries le ON le.record_id = t.id
         JOIN public.crm_lists l ON l.id = le.list_id AND l.target_object_slug = 'company'
         WHERE NOT (le.id = ANY($10::uuid[]))
           AND (t.is_created OR (t.after_ts IS NOT NULL AND le.created_at > t.after_ts))
       ) deps
       GROUP BY record_id, dependent_table
       ORDER BY record_id ASC, dependent_table ASC`,
      [
        coIds,
        coIsCreated,
        coAfterTs,
        jobCreatedDealIds,
        jobCreatedPersonIds,
        jobActivityIds,
        jobTaskIds,
        jobLinkIds,
        jobCreatedCompanyIds,
        jobListEntryIds,
        ownBatchNotePattern,
      ],
    );

    for (const r of coDepRes.rows) {
      const group = coGroupByRecordId.get(r.record_id);
      if (!group) continue;
      conflicts.push({
        item_id: group.representativeItemId,
        entity_type: 'company',
        record_id: r.record_id,
        reason: truncateMigrationText(
          `Dependent work exists in ${r.dependent_table} (${r.dependent_count} row(s) created outside this migration)`,
          500,
        ),
        dependent_table: r.dependent_table,
        dependent_count: Number(r.dependent_count),
      });
    }
  }

  const personGroups = groups.filter((g) => g.entityType === 'person');
  if (personGroups.length > 0) {
    const pGroupByRecordId = new Map(personGroups.map((g) => [g.recordId, g]));
    const pIds = [...pGroupByRecordId.keys()];
    const pIsCreated = pIds.map((id) => pGroupByRecordId.get(id)!.wasCreated);
    const pAfterTs = pIds.map((id) => pGroupByRecordId.get(id)!.latestExpectedUpdatedAt);

    const pDepRes = await client.query<{ record_id: string; dependent_table: string; dependent_count: number }>(
      `WITH targets AS (
         SELECT id, is_created, after_ts
         FROM unnest($1::uuid[], $2::boolean[], $3::timestamptz[]) AS t(id, is_created, after_ts)
       )
       SELECT record_id, dependent_table, count(*)::int AS dependent_count
       FROM (
         SELECT t.id AS record_id, 'crm_deals'::text AS dependent_table
         FROM targets t JOIN public.crm_deals d ON d.primary_person_id = t.id AND d.archived_at IS NULL
         WHERE NOT (d.id = ANY($4::uuid[]))
           AND (t.is_created OR (t.after_ts IS NOT NULL AND d.created_at > t.after_ts))
         UNION ALL
         SELECT t.id, 'crm_activities'::text
         FROM targets t JOIN public.crm_activities a ON a.object_slug = 'person' AND a.record_id = t.id
         WHERE NOT (a.id = ANY($5::uuid[]))
           AND a.summary NOT LIKE $9
           AND (t.is_created OR (t.after_ts IS NOT NULL AND a.created_at > t.after_ts))
         UNION ALL
         SELECT t.id, 'crm_tasks'::text
         FROM targets t JOIN public.crm_tasks tk ON tk.object_slug = 'person' AND tk.record_id = t.id
         WHERE NOT (tk.id = ANY($6::uuid[]))
           AND (t.is_created OR (t.after_ts IS NOT NULL AND tk.created_at > t.after_ts))
         UNION ALL
         SELECT t.id, 'crm_cadence_runs'::text
         FROM targets t JOIN public.crm_cadence_runs cr ON cr.person_id = t.id
         WHERE t.is_created OR (t.after_ts IS NOT NULL AND cr.started_at > t.after_ts)
         UNION ALL
         SELECT t.id, 'crm_record_links'::text
         FROM targets t JOIN public.crm_record_links rl
           ON (rl.source_object_slug = 'person' AND rl.source_record_id = t.id)
           OR (rl.target_object_slug = 'person' AND rl.target_record_id = t.id)
         WHERE NOT (rl.id = ANY($7::uuid[]))
           AND (t.is_created OR (t.after_ts IS NOT NULL AND rl.created_at > t.after_ts))
         UNION ALL
         SELECT t.id, 'crm_subscriptions'::text
         FROM targets t JOIN public.crm_subscriptions s ON s.primary_person_id = t.id
         WHERE t.is_created OR (t.after_ts IS NOT NULL AND s.created_at > t.after_ts)
         UNION ALL
         SELECT t.id, 'crm_list_entries'::text
         FROM targets t
         JOIN public.crm_list_entries le ON le.record_id = t.id
         JOIN public.crm_lists l ON l.id = le.list_id AND l.target_object_slug = 'person'
         WHERE NOT (le.id = ANY($8::uuid[]))
           AND (t.is_created OR (t.after_ts IS NOT NULL AND le.created_at > t.after_ts))
       ) deps
       GROUP BY record_id, dependent_table
       ORDER BY record_id ASC, dependent_table ASC`,
      [
        pIds,
        pIsCreated,
        pAfterTs,
        jobCreatedDealIds,
        jobActivityIds,
        jobTaskIds,
        jobLinkIds,
        jobListEntryIds,
        ownBatchNotePattern,
      ],
    );

    for (const r of pDepRes.rows) {
      const group = pGroupByRecordId.get(r.record_id);
      if (!group) continue;
      conflicts.push({
        item_id: group.representativeItemId,
        entity_type: 'person',
        record_id: r.record_id,
        reason: truncateMigrationText(
          `Dependent work exists in ${r.dependent_table} (${r.dependent_count} row(s) created outside this migration)`,
          500,
        ),
        dependent_table: r.dependent_table,
        dependent_count: Number(r.dependent_count),
      });
    }
  }

  return conflicts;
}

export async function rollbackMigrationJob(
  pool: Pool,
  ctx: ActorContext,
  jobId: string,
  opts: RollbackOptions & { core?: CrmRepository } = {},
): Promise<MigrationV2RollbackResult> {
  const force = Boolean(opts.force);
  const skipModified = Boolean(opts.skipModified || opts.forceSkipModified);
  const dryRun = Boolean(opts.dryRun);

  const out = await withOrgTx(pool, ctx.orgId, async (client) => {
    const jobRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM public.crm_migration_jobs WHERE id = $1::uuid FOR UPDATE`,
      [jobId],
    );
    const jobRow = jobRes.rows[0];
    if (!jobRow) {
      throw new CrmDomainError(404, 'MIGRATION_JOB_NOT_FOUND', `Migration job '${jobId}' not found`);
    }
    const job = normalizeJobRow(jobRow);

    const suppCountRes = await client.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM public.crm_email_suppressions WHERE status = 'suppressed'`,
    );
    const preservedSuppressionsCount = Number(suppCountRes.rows[0]?.cnt ?? 0);

    const itemsRes = await client.query<JobItemRow>(
      `SELECT id, entity_type, action, record_id, before_snapshot_json, record_updated_at_after::text
       FROM public.crm_migration_job_items
       WHERE job_id = $1::uuid
         AND reverted_at IS NULL
         AND action IN ('created', 'updated')
         AND record_id IS NOT NULL
       ORDER BY COALESCE(record_updated_at_after, created_at) ASC,
                created_at ASC,
                chunk_index ASC NULLS LAST,
                source_row_number ASC NULLS LAST,
                id ASC`,
      [jobId],
    );
    const statsRes = await client.query<{ total_committed_items: number; committed_chunks: number }>(
      `SELECT
         (SELECT count(*)::int
          FROM public.crm_migration_job_items
          WHERE job_id = $1::uuid AND action IN ('created', 'updated') AND record_id IS NOT NULL) AS total_committed_items,
         (SELECT count(*)::int
          FROM public.crm_migration_job_chunks
          WHERE job_id = $1::uuid AND status = 'committed') AS committed_chunks`,
      [jobId],
    );
    const items = itemsRes.rows;
    const groups = buildRecordRollbackGroups(items);
    const totalCommittedItemCount = Number(statsRes.rows[0]?.total_committed_items ?? 0);
    const committedChunkCount = Number(statsRes.rows[0]?.committed_chunks ?? 0);

    if (job.status === 'rolled_back' && items.length === 0) {
      const alreadyRolledBack: MigrationV2RollbackResult = {
        job_id: job.id,
        status: 'rolled_back',
        dry_run: dryRun,
        reverted_created: 0,
        reverted_updated: 0,
        skipped_modified: 0,
        preserved_suppressions_count: preservedSuppressionsCount,
        reverted_by_entity: {},
        conflicts: [],
        skipped_conflicts: [],
      };
      migrationV2RollbackResponseSchema.parse(alreadyRolledBack);
      return { result: alreadyRolledBack, invalidateMeta: false };
    }

    if (
      !isMigrationRollbackEligible({
        status: job.status,
        activeCommittedItemCount: items.length,
        totalCommittedItemCount,
        committedChunkCount,
      })
    ) {
      throw new CrmDomainError(
        409,
        'MIGRATION_NOT_COMMITTED',
        `Migration job '${jobId}' has status '${job.status}' with no committed journal items and cannot be rolled back`,
        { job_id: jobId, status: job.status },
      );
    }

    // Lock affected imported parent records FOR UPDATE in deterministic order so concurrent
    // post-migration quotes/edits cannot race rollback validation and deletion.
    const allDealIds = [...new Set(items.filter((i) => i.entity_type === 'deal').map((i) => i.record_id))].sort();
    const allPersonIds = [...new Set(items.filter((i) => i.entity_type === 'person').map((i) => i.record_id))].sort();
    const allCompanyIds = [...new Set(items.filter((i) => i.entity_type === 'company').map((i) => i.record_id))].sort();
    if (allCompanyIds.length > 0) {
      await client.query(`SELECT id FROM public.crm_companies WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`, [
        allCompanyIds,
      ]);
    }
    if (allPersonIds.length > 0) {
      await client.query(`SELECT id FROM public.crm_people WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`, [
        allPersonIds,
      ]);
    }
    if (allDealIds.length > 0) {
      await client.query(`SELECT id FROM public.crm_deals WHERE id = ANY($1::uuid[]) ORDER BY id ASC FOR UPDATE`, [
        allDealIds,
      ]);
    }

    // Detect BOTH post-import timestamp edits AND external dependent work across ALL dependent tables (0 DB loops!)
    // Aggregate per (entity_type, record_id) so multi-chunk updates use MAX(record_updated_at_after)
    // and earliest pre-job before_snapshot_json (consistent with rollbackImportManifest).
    const byEntity = (et: MigrationV2ItemEntityType) =>
      groups
        .filter((g) => g.entityType === et)
        .map((g) => ({
          itemId: g.representativeItemId,
          entityType: g.entityType,
          recordId: g.recordId,
          expectedUpdatedAt: g.latestExpectedUpdatedAt,
        }));

    const modifiedConflicts: MigrationV2RollbackConflict[] = [
      ...(await detectModifiedRecordsTx(client, 'crm_companies', byEntity('company'))),
      ...(await detectModifiedRecordsTx(client, 'crm_people', byEntity('person'))),
      ...(await detectModifiedEmailIdentitiesTx(
        client,
        groups.filter((g) => g.entityType === 'person'),
      )),
      ...(await detectModifiedRecordsTx(client, 'crm_deals', byEntity('deal'))),
      ...(await detectModifiedRecordsTx(client, 'crm_tasks', byEntity('task'))),
      ...(await detectModifiedRecordsTx(client, 'crm_lists', byEntity('list'))),
      ...(await detectModifiedRecordsTx(client, 'crm_list_entries', byEntity('list_entry'))),
      ...(await detectModifiedRecordsTx(client, 'crm_field_definitions', byEntity('custom_field'))),
    ];
    const dependentWorkConflicts = await detectExternalDependentWorkTx(client, jobId, groups);
    const conflicts: MigrationV2RollbackConflict[] = [...dependentWorkConflicts, ...modifiedConflicts];

    // NEVER allow hard deletion of records with external dependent work (even when force=true).
    // Only skip_modified=true / force_skip_modified=true can proceed by preserving affected records.
    const hasBlockingDependentWork = dependentWorkConflicts.length > 0 && !skipModified;
    const hasBlockingModification = modifiedConflicts.length > 0 && !force && !skipModified;
    if ((hasBlockingDependentWork || hasBlockingModification) && !dryRun) {
      const reasonSummary =
        dependentWorkConflicts.length > 0
          ? `${dependentWorkConflicts.length} dependent-work conflict(s) (e.g. ${dependentWorkConflicts[0]!.dependent_table})`
          : `${modifiedConflicts.length} post-import modification conflict(s)`;
      throw new CrmDomainError(
        409,
        'ROLLBACK_CONFLICT',
        `Cannot roll back migration job '${jobId}': detected ${reasonSummary}. Pass skip_modified=true (or force_skip_modified=true) to preserve affected records and roll back only safe unmodified records.`,
        {
          job_id: jobId,
          modified_record_ids: [...new Set(conflicts.map((c) => c.record_id))],
          conflicts,
          preserved_suppressions_count: preservedSuppressionsCount,
        },
      );
    }

    const conflictedRecordKeys = new Set<string>();
    const skippedConflicts: MigrationV2RollbackConflict[] = [];
    if (skipModified) {
      for (const c of conflicts) {
        conflictedRecordKeys.add(`${c.entity_type}:${c.record_id}`);
        skippedConflicts.push(c);
      }

      const createdDealGroupByRecordId = new Map(
        groups.filter((g) => g.entityType === 'deal' && g.wasCreated).map((g) => [g.recordId, g]),
      );
      const createdPersonGroupByRecordId = new Map(
        groups.filter((g) => g.entityType === 'person' && g.wasCreated).map((g) => [g.recordId, g]),
      );
      const createdCompanyGroupByRecordId = new Map(
        groups.filter((g) => g.entityType === 'company' && g.wasCreated).map((g) => [g.recordId, g]),
      );
      const createdLinkGroupByRecordId = new Map(
        groups.filter((g) => g.entityType === 'record_link' && g.wasCreated).map((g) => [g.recordId, g]),
      );

      const preserveGroup = (
        g: RecordRollbackGroup | undefined,
        reason: string,
        dependentTable: string,
      ) => {
        if (!g || conflictedRecordKeys.has(g.key)) return;
        conflictedRecordKeys.add(g.key);
        skippedConflicts.push({
          item_id: g.representativeItemId,
          entity_type: g.entityType,
          record_id: g.recordId,
          reason: truncateMigrationText(reason, 500),
          dependent_table: dependentTable,
          dependent_count: 1,
        });
      };

      const preserveParentByObjectSlug = (
        objectSlug: string | null,
        recordId: string | null,
        reason: string,
        dependentTable: string,
      ) => {
        if (!objectSlug || !recordId) return;
        if (objectSlug === 'deal') {
          preserveGroup(createdDealGroupByRecordId.get(recordId), reason, dependentTable);
        } else if (objectSlug === 'person') {
          preserveGroup(createdPersonGroupByRecordId.get(recordId), reason, dependentTable);
        } else if (objectSlug === 'company') {
          preserveGroup(createdCompanyGroupByRecordId.get(recordId), reason, dependentTable);
        }
      };

      // Step 1: Propagate transitive parent AND secondary link preservation from kept modified tasks/activities
      const keptTaskIds = [
        ...new Set(
          groups
            .filter((g) => g.entityType === 'task' && conflictedRecordKeys.has(g.key))
            .map((g) => g.recordId),
        ),
      ];
      const keptActivityIds = [
        ...new Set(
          groups
            .filter((g) => g.entityType === 'activity' && conflictedRecordKeys.has(g.key))
            .map((g) => g.recordId),
        ),
      ];
      if (keptTaskIds.length > 0) {
        const taskParentsRes = await client.query<{
          id: string;
          object_slug: string | null;
          record_id: string | null;
        }>(`SELECT id, object_slug, record_id FROM public.crm_tasks WHERE id = ANY($1::uuid[])`, [
          keptTaskIds,
        ]);
        for (const row of taskParentsRes.rows) {
          preserveParentByObjectSlug(
            row.object_slug,
            row.record_id,
            'Preserved because a protected task with post-migration work references this record',
            'crm_tasks',
          );
        }
      }
      if (keptActivityIds.length > 0) {
        const actParentsRes = await client.query<{
          id: string;
          object_slug: string | null;
          record_id: string | null;
        }>(`SELECT id, object_slug, record_id FROM public.crm_activities WHERE id = ANY($1::uuid[])`, [
          keptActivityIds,
        ]);
        for (const row of actParentsRes.rows) {
          preserveParentByObjectSlug(
            row.object_slug,
            row.record_id,
            'Preserved because a protected activity with post-migration work references this record',
            'crm_activities',
          );
        }
      }
      if ((keptTaskIds.length > 0 || keptActivityIds.length > 0) && createdLinkGroupByRecordId.size > 0) {
        const keptTaskIdSet = new Set(keptTaskIds);
        const keptActivityIdSet = new Set(keptActivityIds);
        const linkRes = await client.query<{
          id: string;
          source_object_slug: string;
          source_record_id: string;
          target_object_slug: string;
          target_record_id: string;
        }>(
          `SELECT id, source_object_slug, source_record_id, target_object_slug, target_record_id
           FROM public.crm_record_links
           WHERE id = ANY($1::uuid[])`,
          [[...createdLinkGroupByRecordId.keys()]],
        );
        for (const link of linkRes.rows) {
          const isKeptTaskLink = link.source_object_slug === 'task' && keptTaskIdSet.has(link.source_record_id);
          const isKeptActivityLink =
            link.source_object_slug === 'activity' && keptActivityIdSet.has(link.source_record_id);
          if (!isKeptTaskLink && !isKeptActivityLink) continue;
          const depTable = isKeptTaskLink ? 'crm_tasks' : 'crm_activities';
          preserveGroup(
            createdLinkGroupByRecordId.get(link.id),
            `Preserved because a protected ${link.source_object_slug} with post-migration work owns this association link`,
            depTable,
          );
          preserveParentByObjectSlug(
            link.target_object_slug,
            link.target_record_id,
            `Preserved because a protected ${link.source_object_slug} association link references this record`,
            'crm_record_links',
          );
        }
      }

      // Step 2: Propagate transitive parent protection when preserving a created deal (including deals preserved above)
      const keptCreatedDealIds = [
        ...new Set(
          groups
            .filter((g) => g.entityType === 'deal' && g.wasCreated && conflictedRecordKeys.has(g.key))
            .map((g) => g.recordId),
        ),
      ];
      if (keptCreatedDealIds.length > 0) {
        const parentsRes = await client.query<{ company_id: string | null; primary_person_id: string | null }>(
          `SELECT company_id, primary_person_id FROM public.crm_deals WHERE id = ANY($1::uuid[])`,
          [keptCreatedDealIds],
        );
        for (const pRow of parentsRes.rows) {
          if (pRow.primary_person_id) {
            preserveGroup(
              createdPersonGroupByRecordId.get(pRow.primary_person_id),
              'Preserved because a protected deal with post-migration work references this contact',
              'crm_deals',
            );
          }
          if (pRow.company_id) {
            preserveGroup(
              createdCompanyGroupByRecordId.get(pRow.company_id),
              'Preserved because a protected deal with post-migration work references this company',
              'crm_deals',
            );
          }
        }
      }

      // Step 3: Propagate transitive parent protection when preserving a created person (including people preserved above)
      const keptCreatedPersonIds = [
        ...new Set(
          groups
            .filter((g) => g.entityType === 'person' && g.wasCreated && conflictedRecordKeys.has(g.key))
            .map((g) => g.recordId),
        ),
      ];
      if (keptCreatedPersonIds.length > 0) {
        const pParentsRes = await client.query<{ company_id: string | null }>(
          `SELECT company_id FROM public.crm_people WHERE id = ANY($1::uuid[]) AND company_id IS NOT NULL`,
          [keptCreatedPersonIds],
        );
        for (const row of pParentsRes.rows) {
          if (!row.company_id) continue;
          preserveGroup(
            createdCompanyGroupByRecordId.get(row.company_id),
            'Preserved because a protected contact with post-migration work references this company',
            'crm_people',
          );
        }
      }
    }

    const actionableGroups = skipModified
      ? groups.filter((g) => !conflictedRecordKeys.has(g.key))
      : groups;
    const actionableItemIds = actionableGroups.flatMap((g) => g.allItemIds);
    const skippedModified = skipModified ? new Set(skippedConflicts.map((c) => c.item_id)).size : 0;

    if (dryRun) {
      const dryResult: MigrationV2RollbackResult = {
        job_id: job.id,
        status: job.status,
        dry_run: true,
        reverted_created: actionableGroups.filter((g) => g.wasCreated).length,
        reverted_updated: actionableGroups.filter((g) => !g.wasCreated && Boolean(g.earliestBeforeSnapshot)).length,
        skipped_modified: skippedModified,
        preserved_suppressions_count: preservedSuppressionsCount,
        reverted_by_entity: {},
        conflicts,
        skipped_conflicts: skippedConflicts,
      };
      migrationV2RollbackResponseSchema.parse(dryResult);
      return { result: dryResult, invalidateMeta: false };
    }

    const createdIdsOf = (et: MigrationV2ItemEntityType) => [
      ...new Set(actionableGroups.filter((g) => g.entityType === et && g.wasCreated).map((g) => g.recordId)),
    ];
    const updatedOf = (et: MigrationV2ItemEntityType) =>
      actionableGroups
        .filter((g) => g.entityType === et && !g.wasCreated && Boolean(g.earliestBeforeSnapshot))
        .map((g) => ({ recordId: g.recordId, snapshot: g.earliestBeforeSnapshot! }));

    const revertedByEntity: Record<string, number> = {};
    let revertedCreated = 0;
    let revertedUpdated = 0;

    // Reverse dependency order:
    // 1. list_entry -> 2. list -> 3. record_link -> 4. activity -> 5. task -> 6. deal -> 7. person -> 8. company -> 9. custom_field
    const listEntriesRestored = await restoreUpdatedListEntriesTx(client, updatedOf('list_entry'));
    revertedUpdated += listEntriesRestored;
    const listEntryIds = createdIdsOf('list_entry');
    let listEntriesDeleted = 0;
    if (listEntryIds.length > 0) {
      const r = await client.query<{ id: string }>(
        `DELETE FROM public.crm_list_entries WHERE id = ANY($1::uuid[]) RETURNING id`,
        [listEntryIds],
      );
      listEntriesDeleted = r.rows.length;
      revertedCreated += listEntriesDeleted;
    }
    if (listEntriesRestored + listEntriesDeleted > 0) {
      revertedByEntity.list_entry = listEntriesRestored + listEntriesDeleted;
    }

    const listIds = createdIdsOf('list');
    if (listIds.length > 0) {
      const r = await client.query<{ id: string }>(
        `DELETE FROM public.crm_lists l
         WHERE l.id = ANY($1::uuid[])
           AND NOT EXISTS (SELECT 1 FROM public.crm_list_entries e WHERE e.list_id = l.id)
         RETURNING l.id`,
        [listIds],
      );
      revertedByEntity.list = r.rows.length;
      revertedCreated += r.rows.length;
    }

    const linkIds = createdIdsOf('record_link');
    if (linkIds.length > 0) {
      const r = await client.query<{ id: string }>(
        `DELETE FROM public.crm_record_links WHERE id = ANY($1::uuid[]) RETURNING id`,
        [linkIds],
      );
      revertedByEntity.record_link = r.rows.length;
      revertedCreated += r.rows.length;
    }

    const activityIds = createdIdsOf('activity');
    if (activityIds.length > 0) {
      const r = await client.query<{ id: string }>(
        `DELETE FROM public.crm_activities WHERE id = ANY($1::uuid[]) RETURNING id`,
        [activityIds],
      );
      revertedByEntity.activity = r.rows.length;
      revertedCreated += r.rows.length;
    }

    const taskIds = createdIdsOf('task');
    if (taskIds.length > 0) {
      const r = await client.query<{ id: string }>(
        `DELETE FROM public.crm_tasks WHERE id = ANY($1::uuid[]) RETURNING id`,
        [taskIds],
      );
      revertedByEntity.task = r.rows.length;
      revertedCreated += r.rows.length;
    }

    // Deals: restore updated deals (including stage_entered_at!) BEFORE deleting created people/companies, then delete safe created deals
    const dealsRestored = await restoreUpdatedDealsTx(client, updatedOf('deal'));
    revertedUpdated += dealsRestored;
    const createdDealIds = createdIdsOf('deal');
    let dealsDeleted = 0;
    if (createdDealIds.length > 0) {
      const r = await client.query<{ id: string }>(
        `DELETE FROM public.crm_deals d
         WHERE d.id = ANY($1::uuid[])
           AND NOT EXISTS (SELECT 1 FROM public.crm_quotes q WHERE q.deal_id = d.id)
           AND NOT EXISTS (SELECT 1 FROM public.crm_deal_line_items li WHERE li.deal_id = d.id)
           AND NOT EXISTS (SELECT 1 FROM public.crm_deal_room_milestones m WHERE m.deal_id = d.id)
           AND NOT EXISTS (SELECT 1 FROM public.crm_deal_room_comments c WHERE c.deal_id = d.id)
           AND NOT EXISTS (SELECT 1 FROM public.crm_subscriptions s WHERE s.origin_deal_id = d.id)
         RETURNING d.id`,
        [createdDealIds],
      );
      dealsDeleted = r.rows.length;
      revertedCreated += dealsDeleted;
    }
    if (dealsRestored + dealsDeleted > 0) revertedByEntity.deal = dealsRestored + dealsDeleted;

    // People: restore updated people (NEVER weakening consent_state = 'withdrawn') AND
    // restore their exact prior crm_contact_email_identities rows, then reverse created people.
    const updatedPeopleItems = updatedOf('person');
    const peopleRestored = await restoreUpdatedPeopleTx(client, updatedPeopleItems);
    await restoreUpdatedPersonEmailIdentitiesTx(client, ctx.orgId, updatedPeopleItems);
    revertedUpdated += peopleRestored;
    const peopleReversed = await reverseCreatedPeopleTx(client, createdIdsOf('person'));
    revertedCreated += peopleReversed;
    if (peopleRestored + peopleReversed > 0) revertedByEntity.person = peopleRestored + peopleReversed;

    // Companies: restore updated companies, then delete/archive created companies
    const companiesRestored = await restoreUpdatedCompaniesTx(client, updatedOf('company'));
    revertedUpdated += companiesRestored;
    const companiesReversed = await reverseCreatedCompaniesTx(client, createdIdsOf('company'));
    revertedCreated += companiesReversed;
    if (companiesRestored + companiesReversed > 0) revertedByEntity.company = companiesRestored + companiesReversed;

    // Custom fields registered during migration
    const customFieldIds = createdIdsOf('custom_field');
    if (customFieldIds.length > 0) {
      const r = await client.query<{ id: string }>(
        `DELETE FROM public.crm_field_definitions WHERE id = ANY($1::uuid[]) RETURNING id`,
        [customFieldIds],
      );
      revertedByEntity.custom_field = r.rows.length;
      revertedCreated += r.rows.length;
    }

    // Clean up durable source-identity pointers for all reverted records (restoring repointed rows
    // first, deleting newly-inserted rows, and NEVER deleting pre-existing earlier-job rows!)
    const revertedSourceIdentityTargets: RevertSourceIdentityTarget[] = [];
    for (const group of actionableGroups) {
      if (
        group.entityType === 'company' ||
        group.entityType === 'person' ||
        group.entityType === 'deal' ||
        group.entityType === 'activity' ||
        group.entityType === 'task' ||
        group.entityType === 'list'
      ) {
        revertedSourceIdentityTargets.push({
          entityType: group.entityType,
          recordId: group.recordId,
          wasCreated: group.wasCreated,
          trackedSnapshots: group.trackedSourceIdentitySnapshots,
        });
      }
    }
    if (revertedSourceIdentityTargets.length > 0) {
      await revertSourceIdentitiesOnRollbackTx(client, jobId, revertedSourceIdentityTargets);
    }

    if (actionableItemIds.length > 0) {
      await client.query(
        `UPDATE public.crm_migration_job_items
         SET reverted_at = now()
         WHERE id = ANY($1::uuid[])`,
        [actionableItemIds],
      );
    }

    const nextRollbackStatus: MigrationV2JobStatus =
      skippedConflicts.length > 0 ? 'partially_rolled_back' : 'rolled_back';
    assertMigrationTransition(jobId, job.status, nextRollbackStatus, { hasCommittedWork: true });

    if (nextRollbackStatus === 'rolled_back') {
      await client.query(
        `UPDATE public.crm_migration_job_chunks
         SET status = 'rolled_back'
         WHERE job_id = $1::uuid`,
        [jobId],
      );
    }

    await client.query(
      `UPDATE public.crm_migration_jobs
       SET status = $2,
           rolled_back_at = now(),
           rolled_back_by = $3,
           reconciliation_json = jsonb_set(reconciliation_json, '{skipped_conflicts}', $4::jsonb, true),
           updated_at = now()
       WHERE id = $1::uuid`,
      [jobId, nextRollbackStatus, ctx.actorId, JSON.stringify(skippedConflicts)],
    );

    // Re-read suppressions count inside the same transaction to prove zero suppressions were touched
    const finalSuppRes = await client.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM public.crm_email_suppressions WHERE status = 'suppressed'`,
    );
    const finalPreservedSuppressions = Number(finalSuppRes.rows[0]?.cnt ?? 0);

    await client.query(
      `INSERT INTO public.crm_audit_events
         (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
       VALUES ($1, 'migration_job', $2::uuid, 'migration.rolled_back', $3, $4, $5, $6, $7::jsonb)`,
      [
        ctx.orgId,
        jobId,
        ctx.sourceKind,
        ctx.actorKind,
        ctx.actorId,
        ctx.ledgerReceiptId ?? null,
        JSON.stringify({
          reason: opts.reason ?? null,
          status: nextRollbackStatus,
          force,
          skip_modified: skipModified,
          force_skip_modified: skipModified,
          reverted_created: revertedCreated,
          reverted_updated: revertedUpdated,
          skipped_modified: skippedModified,
          skipped_conflicts_count: skippedConflicts.length,
          preserved_suppressions_count: finalPreservedSuppressions,
        }),
      ],
    );

    const finalResult: MigrationV2RollbackResult = {
      job_id: job.id,
      status: nextRollbackStatus,
      dry_run: false,
      reverted_created: revertedCreated,
      reverted_updated: revertedUpdated,
      skipped_modified: skippedModified,
      preserved_suppressions_count: finalPreservedSuppressions,
      reverted_by_entity: revertedByEntity,
      conflicts: force && !skipModified ? [] : conflicts,
      skipped_conflicts: skippedConflicts,
    };
    migrationV2RollbackResponseSchema.parse(finalResult);
    return {
      result: finalResult,
      invalidateMeta: customFieldIds.length > 0 || listIds.length > 0,
    };
  });

  if (out.invalidateMeta) {
    opts.core?.invalidateOrgCache(ctx.orgId);
  }
  return out.result;
}

export async function rollbackImportManifest(
  pool: Pool,
  ctx: ActorContext,
  manifestId: string,
  opts: RollbackOptions = {},
): Promise<ImportManifestRollbackResult> {
  const force = Boolean(opts.force);
  const forceSkipModified = Boolean(opts.skipModified || opts.forceSkipModified);
  const dryRun = Boolean(opts.dryRun);

  return withOrgTx(pool, ctx.orgId, async (client) => {
    const mRes = await client.query<ImportManifestRecord>(
      `SELECT * FROM public.crm_import_manifests WHERE id = $1::uuid FOR UPDATE`,
      [manifestId],
    );
    const manifest = mRes.rows[0];
    if (!manifest) {
      throw new CrmDomainError(404, 'IMPORT_MANIFEST_NOT_FOUND', `Import manifest '${manifestId}' not found`);
    }

    const suppRes = await client.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM public.crm_email_suppressions WHERE status = 'suppressed'`,
    );
    const preservedSuppressionsCount = Number(suppRes.rows[0]?.cnt ?? 0);

    if (manifest.status === 'rolled_back') {
      return {
        manifest_id: manifest.id,
        object_slug: manifest.object_slug,
        status: 'rolled_back',
        dry_run: dryRun,
        reverted_created: 0,
        reverted_updated: 0,
        skipped_modified: 0,
        preserved_suppressions_count: preservedSuppressionsCount,
        conflicts: [],
      };
    }

    interface AggregatedManifestRecord {
      record_id: string;
      was_created: boolean;
      latest_updated_at_after: string | null;
      latest_source_row_number: number;
      source_row_numbers: number[];
      earliest_before_snapshot_json: Record<string, unknown> | null;
    }

    const rowsRes = await client.query<AggregatedManifestRecord>(
      `SELECT
         record_id,
         bool_or(disposition = 'created') AS was_created,
         MAX(record_updated_at_after)::text AS latest_updated_at_after,
         MAX(source_row_number)::int AS latest_source_row_number,
         array_agg(source_row_number ORDER BY source_row_number ASC) AS source_row_numbers,
         (
           array_agg(
             before_snapshot_json
             ORDER BY COALESCE(record_updated_at_after, created_at) ASC, created_at ASC, source_row_number ASC
           ) FILTER (WHERE disposition = 'updated' AND before_snapshot_json IS NOT NULL)
         )[1] AS earliest_before_snapshot_json
       FROM public.crm_import_manifest_rows
       WHERE manifest_id = $1::uuid
         AND reverted_at IS NULL
         AND disposition IN ('created', 'updated')
         AND record_id IS NOT NULL
       GROUP BY record_id
       ORDER BY MAX(source_row_number) DESC`,
      [manifestId],
    );
    const records = rowsRes.rows;

    const tableName =
      manifest.object_slug === 'company'
        ? 'crm_companies'
        : manifest.object_slug === 'person'
          ? 'crm_people'
          : manifest.object_slug === 'deal'
            ? 'crm_deals'
            : 'crm_custom_records';

    const entityType: MigrationV2ItemEntityType =
      manifest.object_slug === 'company' || manifest.object_slug === 'person' || manifest.object_slug === 'deal'
        ? manifest.object_slug
        : 'company';

    const rawConflicts = await detectModifiedRecordsTx(
      client,
      tableName,
      records.map((r) => ({
        itemId: String(r.latest_source_row_number),
        entityType,
        recordId: r.record_id,
        expectedUpdatedAt: r.latest_updated_at_after ?? null,
      })),
    );
    const conflicts = rawConflicts.map((c) => ({
      source_row_number: Number(c.item_id),
      record_id: c.record_id,
      reason: c.reason,
    }));

    if (conflicts.length > 0 && !force && !forceSkipModified && !dryRun) {
      throw new CrmDomainError(
        409,
        'ROLLBACK_CONFLICT',
        `Cannot roll back import manifest '${manifestId}': ${conflicts.length} record(s) were modified after import.`,
        {
          manifest_id: manifestId,
          modified_record_ids: [...new Set(conflicts.map((c) => c.record_id))],
          conflicts,
          preserved_suppressions_count: preservedSuppressionsCount,
        },
      );
    }

    const conflictedRecordIds = new Set(conflicts.map((c) => c.record_id));
    const actionable =
      !force && forceSkipModified ? records.filter((r) => !conflictedRecordIds.has(r.record_id)) : records;
    const skippedModified = !force && forceSkipModified ? conflicts.length : 0;

    if (dryRun) {
      return {
        manifest_id: manifest.id,
        object_slug: manifest.object_slug,
        status: manifest.status,
        dry_run: true,
        reverted_created: actionable.filter((r) => r.was_created).length,
        reverted_updated: actionable.filter((r) => !r.was_created && Boolean(r.earliest_before_snapshot_json)).length,
        skipped_modified: skippedModified,
        preserved_suppressions_count: preservedSuppressionsCount,
        conflicts,
      };
    }

    const createdIds = actionable.filter((r) => r.was_created).map((r) => r.record_id);
    const updatedPairs = actionable
      .filter((r) => !r.was_created && Boolean(r.earliest_before_snapshot_json))
      .map((r) => ({ recordId: r.record_id, snapshot: r.earliest_before_snapshot_json! }));

    let revertedCreated = 0;
    let revertedUpdated = 0;

    if (manifest.object_slug === 'company') {
      revertedUpdated = await restoreUpdatedCompaniesTx(client, updatedPairs);
      revertedCreated = await reverseCreatedCompaniesTx(client, createdIds);
    } else if (manifest.object_slug === 'person') {
      revertedUpdated = await restoreUpdatedPeopleTx(client, updatedPairs);
      await restoreUpdatedPersonEmailIdentitiesTx(client, ctx.orgId, updatedPairs);
      revertedCreated = await reverseCreatedPeopleTx(client, createdIds);
    } else if (manifest.object_slug === 'deal') {
      revertedUpdated = await restoreUpdatedDealsTx(client, updatedPairs);
      if (createdIds.length > 0) {
        const dRes = await client.query<{ id: string }>(
          `DELETE FROM public.crm_deals WHERE id = ANY($1::uuid[]) RETURNING id`,
          [createdIds],
        );
        revertedCreated = dRes.rows.length;
      }
    } else if (createdIds.length > 0) {
      const cRes = await client.query<{ id: string }>(
        `UPDATE public.crm_custom_records
         SET archived_at = COALESCE(archived_at, now()), updated_at = now()
         WHERE id = ANY($1::uuid[])
         RETURNING id`,
        [createdIds],
      );
      revertedCreated = cRes.rows.length;
    }

    const actionableRowNumbers = actionable.flatMap((r) => r.source_row_numbers.map((n) => Number(n)));
    if (actionableRowNumbers.length > 0) {
      await client.query(
        `UPDATE public.crm_import_manifest_rows
         SET reverted_at = now()
         WHERE manifest_id = $1::uuid AND source_row_number = ANY($2::integer[])`,
        [manifestId, actionableRowNumbers],
      );
    }

    await client.query(
      `UPDATE public.crm_import_manifests
       SET status = 'rolled_back',
           rolled_back_at = now(),
           rolled_back_by = $2,
           updated_at = now()
       WHERE id = $1::uuid`,
      [manifestId, ctx.actorId],
    );

    const finalSuppRes = await client.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM public.crm_email_suppressions WHERE status = 'suppressed'`,
    );
    const finalPreserved = Number(finalSuppRes.rows[0]?.cnt ?? 0);

    await client.query(
      `INSERT INTO public.crm_audit_events
         (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
       VALUES ($1, $2, $3::uuid, 'import_manifest.rolled_back', $4, $5, $6, $7, $8::jsonb)`,
      [
        ctx.orgId,
        manifest.object_slug,
        manifestId,
        ctx.sourceKind,
        ctx.actorKind,
        ctx.actorId,
        ctx.ledgerReceiptId ?? null,
        JSON.stringify({
          reason: opts.reason ?? null,
          force,
          force_skip_modified: forceSkipModified,
          reverted_created: revertedCreated,
          reverted_updated: revertedUpdated,
          skipped_modified: skippedModified,
          preserved_suppressions_count: finalPreserved,
        }),
      ],
    );

    return {
      manifest_id: manifest.id,
      object_slug: manifest.object_slug,
      status: 'rolled_back',
      dry_run: false,
      reverted_created: revertedCreated,
      reverted_updated: revertedUpdated,
      skipped_modified: skippedModified,
      preserved_suppressions_count: finalPreserved,
      conflicts: force ? [] : conflicts,
    };
  });
}

export class CrmMigrationV2Repository {
  private readonly quotaCache = createOrgQuotaCache();

  constructor(
    private readonly pool: Pool,
    private readonly core?: CrmRepository,
  ) {}

  createMigrationJob(ctx: ActorContext, input: CreateMigrationJobInput): Promise<MigrationV2Job> {
    return createMigrationJob(this.pool, ctx, input);
  }

  listMigrationJobs(
    ctx: ActorContext,
    opts?: { status?: MigrationV2JobStatus; limit?: number },
  ): Promise<MigrationV2Job[]> {
    return listMigrationJobs(this.pool, ctx, opts);
  }

  getMigrationJob(ctx: ActorContext, jobId: string) {
    return getMigrationJob(this.pool, ctx, jobId);
  }

  stageMigrationChunk(
    ctx: ActorContext,
    jobId: string,
    input: StageMigrationChunkInput,
  ): Promise<{ chunk: MigrationV2JobChunk; job: MigrationV2Job }> {
    return stageMigrationChunk(this.pool, ctx, jobId, input);
  }

  planMigrationJob(
    ctx: ActorContext,
    jobId: string,
    override?: PlanMigrationJobInput,
  ): Promise<MigrationV2PlanResult> {
    return planMigrationJob(this.pool, ctx, jobId, override, this.quotaCache);
  }

  commitMigrationJob(
    ctx: ActorContext,
    jobId: string,
    opts?: CommitMigrationJobOptions,
  ): Promise<CommitMigrationJobResult> {
    return commitMigrationJob(this.pool, ctx, jobId, {
      ...opts,
      core: this.core,
      quotaCache: this.quotaCache,
    });
  }

  getMigrationReconciliation(
    ctx: ActorContext,
    jobId: string,
    opts?: { includeItems?: boolean },
  ): Promise<MigrationV2ReconciliationReport> {
    return getMigrationReconciliation(this.pool, ctx, jobId, opts);
  }

  purgeMigrationStagedPayloads(
    ctx: ActorContext,
    jobId: string,
  ): Promise<MigrationV2PurgeStagedPayloadsResult> {
    return purgeMigrationStagedPayloads(this.pool, ctx, jobId);
  }

  rollbackMigrationJob(
    ctx: ActorContext,
    jobId: string,
    opts?: RollbackOptions,
  ): Promise<MigrationV2RollbackResult> {
    return rollbackMigrationJob(this.pool, ctx, jobId, { ...opts, core: this.core });
  }

  rollbackImportManifest(
    ctx: ActorContext,
    manifestId: string,
    opts?: RollbackOptions,
  ): Promise<ImportManifestRollbackResult> {
    return rollbackImportManifest(this.pool, ctx, manifestId, opts);
  }
}
