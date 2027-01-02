import { z } from 'zod';
import { MAX_MIGRATION_V2_CHUNK_CSV_BYTES } from './csv.js';
import { isValidIanaTimeZone } from './importers.js';
import { isValidIsoCurrency } from './money.js';

const slugSchema = z.string().regex(/^[a-z][a-z0-9_]{1,62}$/, 'Invalid slug');
const fieldSlugSchema = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/, 'Invalid field slug');
const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD date');
const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'Expected 64-character lowercase SHA-256 hex digest');
const isoCurrencySchema = z
  .string()
  .regex(/^[A-Z]{3}$/, 'Must be a 3-letter uppercase ISO-4217 currency code')
  .refine((code) => isValidIsoCurrency(code), 'Invalid ISO-4217 currency code');
const migrationV2TimezoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine((tz) => isValidIanaTimeZone(tz), 'Invalid IANA timezone identifier');

const MAX_WAVE12_CHUNK_CSV_BYTES = MAX_MIGRATION_V2_CHUNK_CSV_BYTES;

// =========================================================================
// 1. MIGRATION V2: MULTI-ENTITY STAGING, PLANNING, COMMIT & ROLLBACK
// =========================================================================

export const migrationV2SourceSchema = z.enum([
  'salesforce',
  'hubspot',
  'folk',
  'attio',
  'apollo',
  'generic',
]);
export type MigrationV2Source = z.infer<typeof migrationV2SourceSchema>;

export const migrationV2JobStatusSchema = z.enum([
  'staging',
  'planning',
  'running',
  'completed',
  'partial',
  'rolled_back',
  'partially_rolled_back',
  'failed',
]);
export type MigrationV2JobStatus = z.infer<typeof migrationV2JobStatusSchema>;

export const migrationV2ChunkEntityTypeSchema = z.enum([
  'company',
  'person',
  'deal',
  'activity',
  'list',
]);
export type MigrationV2ChunkEntityType = z.infer<typeof migrationV2ChunkEntityTypeSchema>;

export const migrationV2ChunkStatusSchema = z.enum([
  'staged',
  'committed',
  'rolled_back',
  'failed',
]);
export type MigrationV2ChunkStatus = z.infer<typeof migrationV2ChunkStatusSchema>;

export const migrationV2ItemEntityTypeSchema = z.enum([
  'company',
  'person',
  'deal',
  'activity',
  'task',
  'record_link',
  'list',
  'list_entry',
  'custom_field',
]);
export type MigrationV2ItemEntityType = z.infer<typeof migrationV2ItemEntityTypeSchema>;

export const migrationV2ItemActionSchema = z.enum([
  'created',
  'updated',
  'unchanged',
  'skipped',
  'rejected',
  'orphaned',
  'suppressed',
]);
export type MigrationV2ItemAction = z.infer<typeof migrationV2ItemActionSchema>;

export const migrationV2EntityManifestEntrySchema = z
  .object({
    total_chunks: z.number().int().min(1).optional(),
    expected_rows: z.number().int().min(0).optional(),
  })
  .strict();
export type MigrationV2EntityManifestEntry = z.infer<typeof migrationV2EntityManifestEntrySchema>;

export const migrationV2DedupeStrategySchema = z.enum(['skip', 'update', 'fail']);
export type MigrationV2DedupeStrategy = z.infer<typeof migrationV2DedupeStrategySchema>;

export const migrationV2OptionsSchema = z
  .object({
    default_pipeline_slug: slugSchema.optional(),
    number_format: z.enum(['auto', 'us', 'eu']).default('auto'),
    date_format: z.enum(['auto', 'iso', 'mdy', 'dmy']).default('auto'),
    timezone: migrationV2TimezoneSchema.optional(),
    confirm_ambiguous_matches: z.boolean().default(false),
    create_missing_custom_fields: z.boolean().default(false),
    preserve_custom_schema: z.boolean().default(false),
    dedupe_strategy: migrationV2DedupeStrategySchema.default('update'),
    owner_map: z.record(z.string().min(1).max(160), z.string().min(1).max(160)).default({}),
    pipeline_map: z.record(z.string().min(1).max(160), z.string().min(1).max(160)).default({}),
    stage_map: z.record(z.string().min(1).max(160), z.string().min(1).max(160)).default({}),
    column_maps: z
      .record(migrationV2ChunkEntityTypeSchema, z.record(z.string().min(1).max(160), z.string().min(1).max(160)))
      .default({}),
    target_list_name: z.string().trim().min(1).max(128).optional(),
    list_name: z.string().trim().min(1).max(128).optional(),
    list_filename: z.string().trim().min(1).max(256).optional(),
    manifest: z.record(migrationV2ChunkEntityTypeSchema, migrationV2EntityManifestEntrySchema).optional(),
  })
  .strict();
export type MigrationV2Options = z.infer<typeof migrationV2OptionsSchema>;

export const createMigrationV2JobRequestSchema = z
  .object({
    source: migrationV2SourceSchema,
    options: migrationV2OptionsSchema.partial().optional(),
  })
  .strict();
export type CreateMigrationV2JobRequest = z.infer<typeof createMigrationV2JobRequestSchema>;

export const stageMigrationV2ChunkRequestSchema = z
  .object({
    entity_type: migrationV2ChunkEntityTypeSchema,
    chunk_index: z.number().int().min(0),
    file_sha256: sha256HexSchema,
    row_start: z.number().int().min(0).default(0),
    row_count: z.number().int().min(0).optional(),
    total_chunks: z.number().int().min(1).optional(),
    expected_rows: z.number().int().min(0).optional(),
    payload_csv: z.string().min(1).max(MAX_WAVE12_CHUNK_CSV_BYTES),
  })
  .strict()
  .superRefine((val, ctx) => {
    const bytes = new TextEncoder().encode(val.payload_csv).byteLength;
    if (bytes > MAX_WAVE12_CHUNK_CSV_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['payload_csv'],
        message: `payload_csv exceeds ${MAX_WAVE12_CHUNK_CSV_BYTES} UTF-8 bytes (${bytes} bytes)`,
      });
    }
  });
export type StageMigrationV2ChunkRequest = z.infer<typeof stageMigrationV2ChunkRequestSchema>;
export const migrationV2ChunkUploadSchema = stageMigrationV2ChunkRequestSchema;

export const planMigrationV2JobRequestSchema = z
  .object({
    default_pipeline_slug: slugSchema.optional(),
    number_format: z.enum(['auto', 'us', 'eu']).optional(),
    date_format: z.enum(['auto', 'iso', 'mdy', 'dmy']).optional(),
    timezone: migrationV2TimezoneSchema.optional(),
    confirm_ambiguous_matches: z.boolean().optional(),
    preserve_custom_schema: z.boolean().optional(),
    create_missing_custom_fields: z.boolean().optional(),
    dedupe_strategy: z.enum(['skip', 'update', 'fail']).optional(),
    owner_map: z.record(z.string().min(1).max(160), z.string().min(1).max(160)).optional(),
    pipeline_map: z.record(z.string().min(1).max(160), z.string().min(1).max(160)).optional(),
    stage_map: z.record(z.string().min(1).max(160), z.string().min(1).max(160)).optional(),
    column_maps: z
      .record(migrationV2ChunkEntityTypeSchema, z.record(z.string().min(1).max(160), z.string().min(1).max(160)))
      .optional(),
    target_list_name: z.string().trim().min(1).max(128).optional(),
    list_name: z.string().trim().min(1).max(128).optional(),
    list_filename: z.string().trim().min(1).max(256).optional(),
    manifest: z.record(migrationV2ChunkEntityTypeSchema, migrationV2EntityManifestEntrySchema).optional(),
  })
  .strict();
export type PlanMigrationV2JobRequest = z.infer<typeof planMigrationV2JobRequestSchema>;

export const commitMigrationV2JobRequestSchema = z
  .object({
    chunk_limit: z.number().int().min(1).max(500).optional(),
    expected_plan_sha256: sha256HexSchema.optional(),
    warrant_token: z.string().min(8).max(4096).optional(),
  })
  .strict();
export type CommitMigrationV2JobRequest = z.infer<typeof commitMigrationV2JobRequestSchema>;

export const rollbackMigrationV2JobRequestSchema = z
  .object({
    reason: z.string().trim().max(500).optional(),
    force: z.boolean().default(false),
    skip_modified: z.boolean().default(false),
    force_skip_modified: z.boolean().default(false),
    dry_run: z.boolean().default(false),
    warrant_token: z.string().min(8).max(4096).optional(),
  })
  .strict();
export type RollbackMigrationV2JobRequest = z.infer<typeof rollbackMigrationV2JobRequestSchema>;

export const migrationV2InferredFieldSchema = z
  .object({
    object_slug: z.enum(['company', 'person', 'deal']),
    slug: fieldSlugSchema,
    label: z.string().min(1).max(128),
    inferred_field_type: z.enum(['text', 'number', 'date', 'boolean', 'select']),
    sample_values: z.array(z.string()).max(10),
    non_null_count: z.number().int().min(0),
    options: z.array(z.string()).optional(),
  })
  .strict();
export type MigrationV2InferredField = z.infer<typeof migrationV2InferredFieldSchema>;

export const migrationV2OrphanedAssociationSchema = z
  .object({
    entity_type: migrationV2ItemEntityTypeSchema,
    source_row_number: z.number().int().min(1).nullable().optional(),
    source_external_id: z.string().max(256).nullable().optional(),
    target_entity_type: migrationV2ItemEntityTypeSchema,
    target_ref: z.string().min(1).max(256),
    reason: z.string().min(1).max(500),
  })
  .strict();
export type MigrationV2OrphanedAssociation = z.infer<typeof migrationV2OrphanedAssociationSchema>;

export const migrationV2EntityCountsSchema = z
  .object({
    created: z.number().int().min(0),
    updated: z.number().int().min(0),
    unchanged: z.number().int().min(0).default(0),
    skipped: z.number().int().min(0),
    rejected: z.number().int().min(0),
    orphaned: z.number().int().min(0),
    suppressed: z.number().int().min(0).default(0),
  })
  .strict();
export type MigrationV2EntityCounts = z.infer<typeof migrationV2EntityCountsSchema>;

export const migrationV2EntityReconciliationRowSchema = z
  .object({
    source_rows: z.number().int().min(0),
    created: z.number().int().min(0),
    updated: z.number().int().min(0),
    unchanged: z.number().int().min(0),
    skipped: z.number().int().min(0),
    rejected: z.number().int().min(0),
    orphaned: z.number().int().min(0),
    suppressed: z.number().int().min(0).optional(),
    unaccounted: z.number().int().min(0),
    balanced: z.boolean(),
  })
  .strict();
export type MigrationV2EntityReconciliationRowContract = z.infer<typeof migrationV2EntityReconciliationRowSchema>;

export const migrationV2DedupeConflictSchema = z
  .object({
    entity_type: z.enum(['company', 'person', 'deal', 'activity', 'task', 'list_entry']),
    source_row_number: z.number().int().min(1).nullable(),
    source_external_id: z.string().nullable(),
    matched_record_id: z.string().uuid(),
    match_key: z.string().min(1),
    reason: z.literal('duplicate_record'),
    message: z.string().min(1),
  })
  .strict();
export type MigrationV2DedupeConflictContract = z.infer<typeof migrationV2DedupeConflictSchema>;

export const migrationV2StageDistributionEntrySchema = z
  .object({
    source_stage: z.string(),
    destination_pipeline: z.string(),
    destination_stage: z.string().nullable(),
    destination_status: z.enum(['open', 'won', 'lost', 'unmapped']),
    status: z.enum(['open', 'won', 'lost', 'unmapped']),
    requires_mapping: z.boolean(),
    deal_count: z.number().int().min(0),
    amount_by_currency: z.record(z.string(), z.number().int()),
  })
  .strict();
export type MigrationV2StageDistributionEntryContract = z.infer<typeof migrationV2StageDistributionEntrySchema>;

export const migrationV2ConflictSchema = z
  .object({
    object: z.enum(['company', 'person', 'deal', 'activity', 'task', 'list_entry']),
    reason: z.string().min(1),
    code: z.string().optional(),
    currency_columns: z.array(z.string()).optional(),
    incoming_title: z.string().optional(),
    incoming_name: z.string().optional(),
    incoming_email: z.string().optional(),
    incoming_domain: z.string().optional(),
    incoming_external_id: z.string().nullable().optional(),
    incoming_currency: z.string().optional(),
    incoming_amount: z.string().optional(),
    incoming_amount_cents: z.number().int().optional(),
    incoming_stage: z.string().optional(),
    incoming_close_date: z.string().optional(),
    source_row_number: z.number().int().min(1).optional(),
    source_row_numbers: z.array(z.number().int().min(1)).optional(),
    source_row_indices: z.array(z.number().int().min(0)).optional(),
    competing_values: z.array(z.record(z.unknown())).optional(),
    conflicting_fields: z.array(z.string()).optional(),
    proposed_resolution: z.string().optional(),
    company_id: z.string().uuid().nullable().optional(),
    line: z.number().int().min(1).optional(),
    message: z.string().optional(),
    matched_ids: z.array(z.string()),
    existing_external_ids: z.array(z.string()),
    action: z.enum(['skipped', 'updated_confirmed']),
  })
  .strict();
export type MigrationV2ConflictContract = z.infer<typeof migrationV2ConflictSchema>;

export const migrationV2DealTotalsByStatusCurrencySchema = z
  .object({
    open: z.record(z.string(), z.number().int()),
    won: z.record(z.string(), z.number().int()),
    lost: z.record(z.string(), z.number().int()),
  })
  .strict();

export const migrationV2OrgTotalsSnapshotSchema = z
  .object({
    companies: z.number().int().min(0),
    people: z.number().int().min(0),
    deals: z.number().int().min(0),
    activities: z.number().int().min(0),
    tasks: z.number().int().min(0),
    lists: z.number().int().min(0),
    list_entries: z.number().int().min(0),
    withdrawn_suppressions: z.number().int().min(0),
    withdrawn_people: z.number().int().min(0),
    deal_totals_by_status_currency: migrationV2DealTotalsByStatusCurrencySchema,
  })
  .strict();

export const migrationV2ContentFidelitySchema = z
  .object({
    total_rows_with_body: z.number().int().min(0),
    preserved_rows: z.number().int().min(0),
    unchanged_rows: z.number().int().min(0).optional(),
    normalized_rows: z.number().int().min(0).optional(),
    truncated_rows: z.number().int().min(0).optional(),
    rejected_over_limit_rows: z.number().int().min(0),
    original_body_length: z.number().int().min(0),
    stored_body_length: z.number().int().min(0),
    max_original_body_length: z.number().int().min(0),
    max_stored_body_length: z.number().int().min(0),
    content_preserved: z.boolean(),
  })
  .strict();
export type MigrationV2ContentFidelityContract = z.infer<typeof migrationV2ContentFidelitySchema>;

export const migrationV2ReconciliationItemRowSchema = z
  .object({
    entity_type: migrationV2ItemEntityTypeSchema,
    chunk_index: z.number().int().min(0).nullable(),
    source_row_number: z.number().int().min(1).nullable(),
    action: migrationV2ItemActionSchema,
    reason_code: z.string().nullable(),
    source_external_id: z.string().nullable(),
    record_id: z.string().uuid().nullable(),
    error_message: z.string().nullable(),
    commit_status: z.enum(['pending', 'committed']).optional(),
    match_reason: z.string().nullable().optional(),
    changed_fields: z.array(z.string()).optional(),
    warnings: z.array(z.string()).optional(),
    consent_effect: z.string().nullable().optional(),
    identity_source_columns: z.record(z.string(), z.string()).optional(),
    source_column: z.string().nullable().optional(),
    original_body_length: z.number().int().min(0).nullable().optional(),
    stored_body_length: z.number().int().min(0).nullable().optional(),
    content_preserved: z.boolean().nullable().optional(),
  })
  .strict();

export const migrationV2RollbackConflictSchema = z
  .object({
    item_id: z.string().uuid(),
    entity_type: migrationV2ItemEntityTypeSchema,
    record_id: z.string().uuid(),
    reason: z.string().min(1).max(500),
    dependent_table: z.string().min(1).max(128).optional(),
    dependent_count: z.number().int().min(1).optional(),
  })
  .strict();
export type MigrationV2RollbackConflictContract = z.infer<typeof migrationV2RollbackConflictSchema>;

export const migrationV2ReconciliationSchema = z
  .object({
    job_id: z.string().uuid(),
    source: migrationV2SourceSchema,
    status: migrationV2JobStatusSchema,
    committed_at: z.string().datetime().nullable(),
    rolled_back_at: z.string().datetime().nullable(),
    file_hashes: z.record(z.unknown()),
    before_totals: migrationV2OrgTotalsSnapshotSchema,
    after_totals: migrationV2OrgTotalsSnapshotSchema,
    deltas: z
      .object({
        companies: z.number().int(),
        people: z.number().int(),
        deals: z.number().int(),
        activities: z.number().int(),
        tasks: z.number().int(),
        lists: z.number().int(),
        list_entries: z.number().int(),
        withdrawn_suppressions: z.number().int(),
        withdrawn_people: z.number().int(),
      })
      .strict(),
    deal_pipeline_totals: z
      .object({
        before: migrationV2DealTotalsByStatusCurrencySchema,
        after: migrationV2DealTotalsByStatusCurrencySchema,
        delta: migrationV2DealTotalsByStatusCurrencySchema,
      })
      .strict(),
    totals_by_entity: z.record(migrationV2ItemEntityTypeSchema, migrationV2EntityReconciliationRowSchema),
    withdrawn_addresses: z
      .object({
        before_suppressions: z.number().int().min(0),
        after_suppressions: z.number().int().min(0),
        newly_suppressed: z.number().int().min(0),
        suppressed_emails: z.array(z.string()),
      })
      .strict(),
    orphaned_associations: z.array(migrationV2OrphanedAssociationSchema),
    conflicts: z.array(migrationV2ConflictSchema),
    unmapped_owners: z.array(z.string()),
    stage_distribution: z.array(migrationV2StageDistributionEntrySchema),
    custom_fields_registered: z.array(
      z
        .object({
          object_slug: z.string(),
          slug: z.string(),
          label: z.string(),
          field_type: z.string(),
        })
        .strict(),
    ),
    unconfirmed_chunks: z.number().int().min(0),
    remaining_chunks: z.number().int().min(0).optional(),
    balanced: z.boolean(),
    clean: z.boolean(),
    plan_sha256: sha256HexSchema.nullable().optional(),
    content_fidelity: migrationV2ContentFidelitySchema.optional(),
    items: z.array(migrationV2ReconciliationItemRowSchema).optional(),
    skipped_conflicts: z.array(migrationV2RollbackConflictSchema).optional(),
    warnings: z.array(z.string()),
  })
  .strict();
export type MigrationV2Reconciliation = z.infer<typeof migrationV2ReconciliationSchema>;

export const migrationV2JobSchema = z
  .object({
    id: z.string().uuid(),
    org_id: z.string().min(1).max(128),
    source: migrationV2SourceSchema,
    status: migrationV2JobStatusSchema,
    options_json: z.record(z.unknown()),
    file_hashes_json: z.record(z.unknown()),
    before_totals_json: z.record(z.unknown()),
    after_totals_json: z.record(z.unknown()),
    reconciliation_json: z.record(z.unknown()),
    orphaned_associations_json: z.array(migrationV2OrphanedAssociationSchema),
    created_by: z.string().min(1).max(160),
    committed_at: z.string().datetime().nullable(),
    rolled_back_at: z.string().datetime().nullable(),
    rolled_back_by: z.string().nullable(),
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
  })
  .strict();
export type MigrationV2Job = z.infer<typeof migrationV2JobSchema>;

export const migrationV2JobChunkSchema = z
  .object({
    org_id: z.string().min(1).max(128),
    job_id: z.string().uuid(),
    entity_type: migrationV2ChunkEntityTypeSchema,
    chunk_index: z.number().int().min(0),
    file_sha256: sha256HexSchema,
    row_start: z.number().int().min(0),
    row_count: z.number().int().min(0),
    status: migrationV2ChunkStatusSchema,
    committed_at: z.string().datetime().nullable(),
    payload_purged_at: z.string().datetime().nullable().optional(),
    created_at: z.string().datetime(),
  })
  .strict();
export type MigrationV2JobChunk = z.infer<typeof migrationV2JobChunkSchema>;

export const migrationV2JobItemSchema = z
  .object({
    id: z.string().uuid(),
    org_id: z.string().min(1).max(128),
    job_id: z.string().uuid(),
    entity_type: migrationV2ItemEntityTypeSchema,
    action: migrationV2ItemActionSchema,
    record_id: z.string().uuid().nullable(),
    chunk_index: z.number().int().min(0).nullable().optional(),
    source_row_number: z.number().int().min(1).nullable(),
    source_external_id: z.string().nullable(),
    reason_code: z.string().nullable().optional(),
    error_message: z.string().nullable().optional(),
    before_snapshot_json: z.record(z.unknown()).nullable(),
    record_updated_at_after: z.string().datetime().nullable(),
    reverted_at: z.string().datetime().nullable(),
    created_at: z.string().datetime(),
  })
  .strict();
export type MigrationV2JobItem = z.infer<typeof migrationV2JobItemSchema>;

export const migrationV2PlanResponseSchema = z
  .object({
    job_id: z.string().uuid(),
    status: migrationV2JobStatusSchema,
    plan_sha256: sha256HexSchema,
    staged_chunks: z.number().int().min(0),
    dedupe_strategy: migrationV2DedupeStrategySchema,
    would_create: z.record(migrationV2ItemEntityTypeSchema, z.number().int().min(0)),
    would_update: z.record(migrationV2ItemEntityTypeSchema, z.number().int().min(0)),
    estimated_counts: z.record(migrationV2ItemEntityTypeSchema, migrationV2EntityCountsSchema),
    totals_by_entity: z.record(migrationV2ItemEntityTypeSchema, migrationV2EntityReconciliationRowSchema),
    lists_to_create: z.number().int().min(0),
    list_entries_to_create: z.number().int().min(0),
    dedupe_conflicts: z.array(migrationV2DedupeConflictSchema),
    has_blocking_conflicts: z.boolean(),
    unmapped_owners: z.array(z.string()),
    unmapped_stages: z.array(z.string()),
    stage_distribution: z.array(migrationV2StageDistributionEntrySchema),
    custom_fields_to_register: z.array(migrationV2InferredFieldSchema),
    orphaned_associations: z.array(migrationV2OrphanedAssociationSchema),
    conflicts: z.array(migrationV2ConflictSchema),
    suppressed_contacts: z.number().int().min(0),
    suppressed_emails: z.array(z.string()),
    total_deal_amount_by_currency: z.record(z.string(), z.number().int()),
    won_revenue_by_quarter: z.record(z.string(), z.record(z.string(), z.number().int())),
    ambiguous_matches: z.number().int().min(0),
    content_fidelity: migrationV2ContentFidelitySchema.optional(),
    warnings: z.array(z.string()),
  })
  .strict();
export type MigrationV2PlanResponse = z.infer<typeof migrationV2PlanResponseSchema>;

export const migrationV2CommitResponseSchema = z
  .object({
    job: migrationV2JobSchema,
    reconciliation: migrationV2ReconciliationSchema,
    committed_chunks: z.number().int().min(0),
    remaining_chunks: z.number().int().min(0),
  })
  .strict();
export type MigrationV2CommitResponse = z.infer<typeof migrationV2CommitResponseSchema>;

export const migrationV2RollbackResponseSchema = z
  .object({
    job_id: z.string().uuid(),
    status: migrationV2JobStatusSchema,
    dry_run: z.boolean(),
    reverted_created: z.number().int().min(0),
    reverted_updated: z.number().int().min(0),
    skipped_modified: z.number().int().min(0),
    preserved_suppressions_count: z.number().int().min(0),
    reverted_by_entity: z.record(z.string(), z.number().int().min(0)),
    conflicts: z.array(migrationV2RollbackConflictSchema),
    skipped_conflicts: z.array(migrationV2RollbackConflictSchema),
  })
  .strict();
export type MigrationV2RollbackResponse = z.infer<typeof migrationV2RollbackResponseSchema>;

// =========================================================================
// 2. HISTORICAL MAILBOX BACKFILL, REPLY PROBES & DEAL RELATIONSHIP SCORES
// =========================================================================

export const mailboxBackfillProviderSchema = z.enum(['gmail', 'm365', 'imap_smtp']);
export type MailboxBackfillProvider = z.infer<typeof mailboxBackfillProviderSchema>;

export const mailboxBackfillStatusSchema = z.enum([
  'queued',
  'running',
  'paused',
  'completed',
  'failed',
  'cancelled',
]);
export type MailboxBackfillStatus = z.infer<typeof mailboxBackfillStatusSchema>;

export const startMailboxBackfillRequestSchema = z
  .object({
    window_days: z.number().int().min(1).max(3650).default(90),
    anchor_at: z.string().datetime().optional(),
    max_messages: z.number().int().min(1).max(100000).default(5000),
  })
  .strict();
export type StartMailboxBackfillRequest = z.infer<typeof startMailboxBackfillRequestSchema>;

export const updateMailboxBackfillRequestSchema = z
  .object({
    action: z.enum(['pause', 'resume', 'cancel']),
  })
  .strict();
export type UpdateMailboxBackfillRequest = z.infer<typeof updateMailboxBackfillRequestSchema>;

export const mailboxBackfillJobSchema = z
  .object({
    id: z.string().uuid(),
    org_id: z.string().min(1).max(128),
    mailbox_id: z.string().uuid(),
    provider: mailboxBackfillProviderSchema,
    status: mailboxBackfillStatusSchema,
    window_days: z.number().int().min(1).max(3650),
    anchor_at: z.string().datetime(),
    since_at: z.string().datetime(),
    max_messages: z.number().int().min(1).max(100000),
    checkpoint_json: z.record(z.unknown()),
    pages_processed: z.number().int().min(0),
    messages_scanned: z.number().int().min(0),
    messages_imported: z.number().int().min(0),
    messages_deduped: z.number().int().min(0),
    contacts_matched: z.number().int().min(0),
    retry_after_at: z.string().datetime().nullable(),
    last_error: z.string().nullable(),
    started_at: z.string().datetime().nullable(),
    completed_at: z.string().datetime().nullable(),
    created_by: z.string().min(1).max(160),
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
  })
  .strict();
export type MailboxBackfillJob = z.infer<typeof mailboxBackfillJobSchema>;

export const mailboxReplyProbeStatusSchema = z.enum([
  'pending_send',
  'sent_awaiting_reply',
  'verified_round_trip',
  'outbound_only_verified',
  'failed',
]);
export type MailboxReplyProbeStatus = z.infer<typeof mailboxReplyProbeStatusSchema>;

export const createMailboxReplyProbeRequestSchema = z
  .object({
    target_address: z.string().email().max(320).optional(),
    ttl_minutes: z.number().int().min(5).max(1440).default(60),
  })
  .strict();
export type CreateMailboxReplyProbeRequest = z.infer<typeof createMailboxReplyProbeRequestSchema>;

export const mailboxReplyProbeSchema = z
  .object({
    id: z.string().uuid(),
    org_id: z.string().min(1).max(128),
    mailbox_id: z.string().uuid(),
    probe_token_hash: z.string().min(1),
    reply_to_address: z.string().min(3).max(320),
    target_address: z.string().min(3).max(320),
    outbound_message_id: z.string().nullable(),
    outbound_rfc_message_id: z.string().nullable(),
    status: mailboxReplyProbeStatusSchema,
    checks_json: z.record(z.unknown()),
    error_code: z.string().nullable(),
    error_detail: z.string().nullable(),
    sent_at: z.string().datetime().nullable(),
    verified_at: z.string().datetime().nullable(),
    expires_at: z.string().datetime(),
    created_by: z.string().min(1).max(160),
    created_at: z.string().datetime(),
  })
  .strict();
export type MailboxReplyProbe = z.infer<typeof mailboxReplyProbeSchema>;

export const relationshipScoreObjectSlugSchema = z.enum(['company', 'person', 'deal']);
export type RelationshipScoreObjectSlug = z.infer<typeof relationshipScoreObjectSlugSchema>;

export const relationshipScoreTierSchema = z.enum([
  'very_strong',
  'strong',
  'warm',
  'weak',
  'cold',
]);
export type RelationshipScoreTier = z.infer<typeof relationshipScoreTierSchema>;

export const relationshipScoreTrendSchema = z.enum(['rising', 'steady', 'cooling']);
export type RelationshipScoreTrend = z.infer<typeof relationshipScoreTrendSchema>;

export const relationshipScoreRecordSchema = z
  .object({
    id: z.string().uuid(),
    org_id: z.string().min(1).max(128),
    object_slug: relationshipScoreObjectSlugSchema,
    record_id: z.string().uuid(),
    score: z.number().int().min(0).max(100),
    tier: relationshipScoreTierSchema,
    emails_sent: z.number().int().min(0),
    emails_received: z.number().int().min(0),
    meetings_count: z.number().int().min(0),
    calls_count: z.number().int().min(0),
    touch_count: z.number().int().min(0),
    median_reply_hours: z.number().nullable(),
    response_rate_bps: z.number().int().min(0).max(10000).nullable(),
    last_interaction_at: z.string().datetime().nullable(),
    last_inbound_at: z.string().datetime().nullable(),
    last_outbound_at: z.string().datetime().nullable(),
    strongest_actor_id: z.string().nullable(),
    strongest_actor_score: z.number().int().min(0),
    trend: relationshipScoreTrendSchema,
    computed_at: z.string().datetime(),
    updated_at: z.string().datetime(),
  })
  .strict();
export type RelationshipScoreRecord = z.infer<typeof relationshipScoreRecordSchema>;

// =========================================================================
// 3. PER-LIST CUSTOM ATTRIBUTE SCHEMAS & REVERSIBLE RECORD MERGE SNAPSHOTS
// =========================================================================

export const listAttributeTypeSchema = z.enum([
  'text',
  'number',
  'currency',
  'money',
  'checkbox',
  'boolean',
  'date',
  'timestamptz',
  'select',
  'multi_select',
  'url',
  'email',
  'person_ref',
]);
export type ListAttributeType = z.infer<typeof listAttributeTypeSchema>;

export const listAttributeDefinitionSchema = z
  .object({
    slug: fieldSlugSchema,
    label: z.string().trim().min(1).max(128),
    type: listAttributeTypeSchema,
    required: z.boolean().default(false),
    options: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
    currency: isoCurrencySchema.optional(),
    default_value: z.unknown().optional(),
    description: z.string().trim().max(400).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.type === 'select' || val.type === 'multi_select') {
      if (!val.options || val.options.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['options'],
          message: `Attribute '${val.slug}' of type '${val.type}' requires at least one option`,
        });
      } else {
        const seen = new Set<string>();
        for (let i = 0; i < val.options.length; i += 1) {
          const opt = val.options[i]!;
          if (seen.has(opt)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ['options', i],
              message: `Duplicate option '${opt}' in attribute '${val.slug}'`,
            });
          }
          seen.add(opt);
        }
      }
    }
  });
export type ListAttributeDefinition = z.infer<typeof listAttributeDefinitionSchema>;

export const listAttributesSchemaSchema = z
  .array(listAttributeDefinitionSchema)
  .max(50)
  .superRefine((attrs, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < attrs.length; i += 1) {
      const slug = attrs[i]!.slug;
      if (seen.has(slug)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [i, 'slug'],
          message: `Duplicate list attribute slug '${slug}'`,
        });
      }
      seen.add(slug);
    }
  });
export type ListAttributesSchema = z.infer<typeof listAttributesSchemaSchema>;

export const updateListSchemaRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(128).optional(),
    description: z.string().trim().max(1000).nullable().optional(),
    attributes_schema: listAttributesSchemaSchema,
  })
  .strict();
export type UpdateListSchemaRequest = z.infer<typeof updateListSchemaRequestSchema>;

export const patchListEntryValuesRequestSchema = z
  .object({
    entry_values: z.record(z.unknown()),
    mode: z.enum(['merge', 'replace']).default('merge'),
  })
  .strict();
export type PatchListEntryValuesRequest = z.infer<typeof patchListEntryValuesRequestSchema>;

export const mergeSnapshotStatusSchema = z.enum(['applied', 'undone']);
export type MergeSnapshotStatus = z.infer<typeof mergeSnapshotStatusSchema>;

export const recordMergeSnapshotSchema = z
  .object({
    id: z.string().uuid(),
    org_id: z.string().min(1).max(128),
    object_slug: slugSchema,
    winner_id: z.string().uuid(),
    loser_id: z.string().uuid(),
    status: mergeSnapshotStatusSchema,
    reason: z.string().nullable(),
    winner_before_json: z.record(z.unknown()),
    loser_before_json: z.record(z.unknown()),
    winner_updated_at_after: z.string().datetime(),
    applied_fields_json: z.array(z.string()),
    repointed_json: z.record(z.unknown()),
    merged_by: z.string().min(1).max(160),
    merged_at: z.string().datetime(),
    undone_by: z.string().nullable(),
    undone_at: z.string().datetime().nullable(),
  })
  .strict();
export type RecordMergeSnapshot = z.infer<typeof recordMergeSnapshotSchema>;

export const undoRecordMergeRequestSchema = z
  .object({
    reason: z.string().trim().max(500).optional(),
    force: z.boolean().default(false),
    force_overwrite_modified: z.boolean().default(false),
    warrant_token: z.string().min(8).max(4096).optional(),
  })
  .strict();
export type UndoRecordMergeRequest = z.infer<typeof undoRecordMergeRequestSchema>;

export const undoRecordMergeResponseSchema = z
  .object({
    snapshot_id: z.string().uuid(),
    status: z.literal('undone'),
    object_slug: slugSchema,
    winner_id: z.string().uuid(),
    loser_id: z.string().uuid(),
    restored_winner: z.boolean(),
    restored_loser: z.boolean(),
    restored_links_count: z.number().int().min(0),
    conflicts: z.array(z.string()),
  })
  .strict();
export type UndoRecordMergeResponse = z.infer<typeof undoRecordMergeResponseSchema>;

// =========================================================================
// 4. CANONICAL EFFECTIVE-DATED SUBSCRIPTIONS, REVISIONS & SAAS METRICS
// =========================================================================

export const subscriptionBillingIntervalSchema = z.enum([
  'monthly',
  'quarterly',
  'annual',
  'multi_year',
]);
export type SubscriptionBillingInterval = z.infer<typeof subscriptionBillingIntervalSchema>;

export const subscriptionStatusSchema = z.enum(['active', 'paused', 'churned', 'pending']);
export type SubscriptionStatus = z.infer<typeof subscriptionStatusSchema>;

export const subscriptionRevisionEventTypeSchema = z.enum([
  'new',
  'renewal',
  'expansion',
  'contraction',
  'churn',
  'reactivation',
]);
export type SubscriptionRevisionEventType = z.infer<typeof subscriptionRevisionEventTypeSchema>;

export const createSubscriptionRequestSchema = z
  .object({
    company_id: z.string().uuid(),
    primary_person_id: z.string().uuid().nullable().optional(),
    origin_deal_id: z.string().uuid().nullable().optional(),
    latest_quote_id: z.string().uuid().nullable().optional(),
    external_contract_key: z.string().trim().min(1).max(160).nullable().optional(),
    plan_name: z.string().trim().min(1).max(256),
    currency: isoCurrencySchema.default('USD'),
    billing_interval: subscriptionBillingIntervalSchema,
    status: subscriptionStatusSchema.default('active'),
    current_arr_cents: z.number().int().min(0),
    current_mrr_cents: z.number().int().min(0),
    seat_count: z.number().int().min(0).nullable().optional(),
    started_on: isoDateSchema,
    current_term_start: isoDateSchema,
    current_term_end: isoDateSchema,
    auto_renew: z.boolean().default(true),
    churned_on: isoDateSchema.nullable().optional(),
    churn_reason_code: z.string().trim().max(128).nullable().optional(),
    owner_id: z.string().trim().min(1).max(160).nullable().optional(),
    custom_fields: z.record(z.unknown()).default({}),
    line_items_snapshot: z.array(z.record(z.unknown())).default([]),
    notes: z.string().trim().max(2000).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.current_term_end < val.current_term_start) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['current_term_end'],
        message: 'current_term_end must be on or after current_term_start',
      });
    }
    if (val.status === 'churned' && !val.churned_on) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['churned_on'],
        message: 'churned_on is required when status is churned',
      });
    }
  });
export type CreateSubscriptionRequest = z.infer<typeof createSubscriptionRequestSchema>;

export const createSubscriptionRevisionRequestSchema = z
  .object({
    event_type: subscriptionRevisionEventTypeSchema,
    effective_from: isoDateSchema,
    effective_to: isoDateSchema.nullable().optional(),
    currency: isoCurrencySchema,
    new_arr_cents: z.number().int().min(0),
    new_mrr_cents: z.number().int().min(0),
    one_time_cents: z.number().int().min(0).default(0),
    seat_count: z.number().int().min(0).nullable().optional(),
    source_deal_id: z.string().uuid().nullable().optional(),
    source_quote_id: z.string().uuid().nullable().optional(),
    line_items_snapshot: z.array(z.record(z.unknown())).default([]),
    notes: z.string().trim().max(2000).nullable().optional(),
    new_term_start: isoDateSchema.optional(),
    new_term_end: isoDateSchema.optional(),
    churn_reason_code: z.string().trim().max(128).nullable().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.effective_to && val.effective_to < val.effective_from) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['effective_to'],
        message: 'effective_to must be on or after effective_from',
      });
    }
    if (val.new_term_start && val.new_term_end && val.new_term_end < val.new_term_start) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['new_term_end'],
        message: 'new_term_end must be on or after new_term_start',
      });
    }
    if (val.event_type === 'churn' && (val.new_arr_cents !== 0 || val.new_mrr_cents !== 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['new_arr_cents'],
        message: 'churn revision must set new_arr_cents and new_mrr_cents to 0',
      });
    }
  });
export type CreateSubscriptionRevisionRequest = z.infer<typeof createSubscriptionRevisionRequestSchema>;

export const subscriptionRecordSchema = z
  .object({
    id: z.string().uuid(),
    org_id: z.string().min(1).max(128),
    company_id: z.string().uuid(),
    primary_person_id: z.string().uuid().nullable(),
    origin_deal_id: z.string().uuid().nullable(),
    latest_quote_id: z.string().uuid().nullable(),
    external_contract_key: z.string().nullable(),
    plan_name: z.string().min(1).max(256),
    currency: isoCurrencySchema,
    billing_interval: subscriptionBillingIntervalSchema,
    status: subscriptionStatusSchema,
    current_arr_cents: z.number().int().min(0),
    current_mrr_cents: z.number().int().min(0),
    seat_count: z.number().int().min(0).nullable(),
    started_on: isoDateSchema,
    current_term_start: isoDateSchema,
    current_term_end: isoDateSchema,
    auto_renew: z.boolean(),
    churned_on: isoDateSchema.nullable(),
    churn_reason_code: z.string().nullable(),
    owner_id: z.string().nullable(),
    custom_fields: z.record(z.unknown()),
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
  })
  .strict();
export type SubscriptionRecord = z.infer<typeof subscriptionRecordSchema>;

export const subscriptionRevisionRecordSchema = z
  .object({
    id: z.string().uuid(),
    org_id: z.string().min(1).max(128),
    subscription_id: z.string().uuid(),
    revision_num: z.number().int().min(1),
    event_type: subscriptionRevisionEventTypeSchema,
    effective_from: isoDateSchema,
    effective_to: isoDateSchema.nullable(),
    currency: isoCurrencySchema,
    previous_arr_cents: z.number().int().min(0),
    new_arr_cents: z.number().int().min(0),
    delta_arr_cents: z.number().int(),
    previous_mrr_cents: z.number().int().min(0),
    new_mrr_cents: z.number().int().min(0),
    one_time_cents: z.number().int().min(0),
    seat_count: z.number().int().min(0).nullable(),
    source_deal_id: z.string().uuid().nullable(),
    source_quote_id: z.string().uuid().nullable(),
    line_items_snapshot_json: z.array(z.record(z.unknown())),
    notes: z.string().nullable(),
    created_by: z.string().min(1).max(160),
    created_at: z.string().datetime(),
  })
  .strict();
export type SubscriptionRevisionRecord = z.infer<typeof subscriptionRevisionRecordSchema>;

export const saasMetricsQuerySchema = z
  .object({
    as_of_date: isoDateSchema.optional(),
    period_start: isoDateSchema.optional(),
    period_end: isoDateSchema.optional(),
    currency: isoCurrencySchema.optional(),
    cohort_granularity: z.enum(['month', 'quarter']).default('month'),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.period_start && val.period_end && val.period_end < val.period_start) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['period_end'],
        message: 'period_end must be on or after period_start',
      });
    }
  });
export type SaasMetricsQuery = z.infer<typeof saasMetricsQuerySchema>;

export const saasCurrencyMetricsBucketSchema = z
  .object({
    currency: isoCurrencySchema,
    active_subscriptions: z.number().int().min(0),
    total_arr_cents: z.number().int().min(0),
    total_mrr_cents: z.number().int().min(0),
    new_arr_cents: z.number().int().min(0),
    expansion_arr_cents: z.number().int().min(0),
    contraction_arr_cents: z.number().int().min(0),
    churned_arr_cents: z.number().int().min(0),
    reactivation_arr_cents: z.number().int().min(0),
    net_new_arr_cents: z.number().int(),
    grr_bps: z.number().int().min(0).max(10000).nullable(),
    nrr_bps: z.number().int().min(0).nullable(),
    logo_retention_bps: z.number().int().min(0).max(10000).nullable(),
    arpa_cents: z.number().int().min(0),
  })
  .strict();
export type SaasCurrencyMetricsBucket = z.infer<typeof saasCurrencyMetricsBucketSchema>;

export const saasCohortRetentionRowSchema = z
  .object({
    cohort_period: z.string().min(4).max(16),
    currency: isoCurrencySchema,
    starting_customers: z.number().int().min(0),
    starting_arr_cents: z.number().int().min(0),
    retained_customers: z.number().int().min(0),
    current_arr_cents: z.number().int().min(0),
    logo_retention_bps: z.number().int().min(0).max(10000).nullable(),
    grr_bps: z.number().int().min(0).max(10000).nullable(),
    nrr_bps: z.number().int().min(0).nullable(),
  })
  .strict();
export type SaasCohortRetentionRow = z.infer<typeof saasCohortRetentionRowSchema>;

export const saasMetricsResponseSchema = z
  .object({
    as_of_date: isoDateSchema,
    period_start: isoDateSchema,
    period_end: isoDateSchema,
    by_currency: z.array(saasCurrencyMetricsBucketSchema),
    cohorts: z.array(saasCohortRetentionRowSchema),
  })
  .strict();
export type SaasMetricsResponse = z.infer<typeof saasMetricsResponseSchema>;
