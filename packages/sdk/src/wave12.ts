/** Sends one API request. Path and query are already encoded. */
export type Wave12Request = <T>(
  method: string,
  path: string,
  opts?: { body?: unknown; expectText?: boolean },
) => Promise<T>;

export type PipelineStageDealsSort = 'amount_desc' | 'updated_desc';

export interface PipelineStageDealsOptions {
  limit?: number;
  cursor?: string | null;
  sort?: PipelineStageDealsSort;
  owner_id?: string;
  q?: string;
  rotting_only?: boolean;
}

export interface PipelineStageDealsResponse<T = Record<string, unknown>> {
  ok: true;
  pipeline_slug: string;
  stage_slug: string;
  deals: T[];
  next_cursor: string | null;
  has_more: boolean;
}

export type MergeSnapshotStatus = 'applied' | 'undone';

export interface ListRecordMergesOptions {
  object_slug?: string;
  record_id?: string;
  status?: MergeSnapshotStatus;
  limit?: number;
}

export interface UndoRecordMergeRequest {
  reason?: string;
  force?: boolean;
  force_overwrite_modified?: boolean;
  warrant_token?: string;
}

export type ListAttributeType =
  | 'text'
  | 'number'
  | 'currency'
  | 'money'
  | 'checkbox'
  | 'boolean'
  | 'date'
  | 'timestamptz'
  | 'select'
  | 'multi_select'
  | 'url'
  | 'email'
  | 'person_ref';

export interface ListAttributeDefinition {
  slug: string;
  label: string;
  type: ListAttributeType;
  required?: boolean;
  options?: string[];
  currency?: string;
  default_value?: unknown;
  description?: string;
}

export interface UpdateListAttributesRequest {
  name?: string;
  description?: string | null;
  attributes_schema: ListAttributeDefinition[];
}

export interface ListEntriesOptions {
  sort_by?: string;
  sort_dir?: 'asc' | 'desc';
  filter_attr?: string;
  filter_value?: string;
}

export interface UpsertListEntryRequest {
  record_id: string;
  entry_values?: Record<string, unknown>;
}

export interface PatchListEntryValuesRequest {
  entry_values: Record<string, unknown>;
  mode?: 'merge' | 'replace';
}

export type MigrationV2Source = 'salesforce' | 'hubspot' | 'folk' | 'attio' | 'apollo' | 'generic';

export type MigrationV2JobStatus =
  | 'staging'
  | 'planning'
  | 'running'
  | 'completed'
  | 'partial'
  | 'rolled_back'
  | 'partially_rolled_back'
  | 'failed';

export type MigrationV2ChunkEntityType = 'company' | 'person' | 'deal' | 'activity' | 'list';

export type MigrationV2ItemEntityType =
  | 'company'
  | 'person'
  | 'deal'
  | 'activity'
  | 'task'
  | 'record_link'
  | 'list'
  | 'list_entry'
  | 'custom_field';

export type MigrationV2ItemAction =
  | 'created'
  | 'updated'
  | 'unchanged'
  | 'skipped'
  | 'rejected'
  | 'orphaned'
  | 'suppressed';

export interface MigrationV2EntityManifestEntry {
  total_chunks?: number;
  expected_rows?: number;
}

export interface ListMigrationJobsOptions {
  status?: MigrationV2JobStatus;
  limit?: number;
}

export interface MigrationV2JobOptions {
  default_pipeline_slug?: string;
  number_format?: 'auto' | 'us' | 'eu';
  date_format?: 'auto' | 'iso' | 'mdy' | 'dmy';
  timezone?: string;
  confirm_ambiguous_matches?: boolean;
  create_missing_custom_fields?: boolean;
  preserve_custom_schema?: boolean;
  dedupe_strategy?: 'skip' | 'update' | 'fail';
  owner_map?: Record<string, string>;
  pipeline_map?: Record<string, string>;
  stage_map?: Record<string, string>;
  column_maps?: Partial<Record<MigrationV2ChunkEntityType, Record<string, string>>>;
  target_list_name?: string;
  list_name?: string;
  list_filename?: string;
  manifest?: Partial<Record<MigrationV2ChunkEntityType, MigrationV2EntityManifestEntry>>;
}

export interface CreateMigrationJobRequest {
  source: MigrationV2Source;
  options?: MigrationV2JobOptions;
}

export interface UploadMigrationChunkRequest {
  entity_type: MigrationV2ChunkEntityType;
  chunk_index: number;
  file_sha256: string;
  row_start?: number;
  row_count?: number;
  total_chunks?: number;
  expected_rows?: number;
  payload_csv: string;
}

export interface PlanMigrationJobRequest {
  default_pipeline_slug?: string;
  number_format?: 'auto' | 'us' | 'eu';
  date_format?: 'auto' | 'iso' | 'mdy' | 'dmy';
  timezone?: string;
  confirm_ambiguous_matches?: boolean;
  preserve_custom_schema?: boolean;
  create_missing_custom_fields?: boolean;
  dedupe_strategy?: 'skip' | 'update' | 'fail';
  owner_map?: Record<string, string>;
  pipeline_map?: Record<string, string>;
  stage_map?: Record<string, string>;
  column_maps?: Partial<Record<MigrationV2ChunkEntityType, Record<string, string>>>;
  target_list_name?: string;
  list_name?: string;
  list_filename?: string;
  manifest?: Partial<Record<MigrationV2ChunkEntityType, MigrationV2EntityManifestEntry>>;
}

export interface CommitMigrationJobRequest {
  chunk_limit?: number;
  expected_plan_sha256?: string;
  warrant_token?: string;
}

export interface RollbackMigrationJobRequest {
  reason?: string;
  force?: boolean;
  skip_modified?: boolean;
  force_skip_modified?: boolean;
  dry_run?: boolean;
  warrant_token?: string;
}

export interface GetMigrationReconciliationOptions {
  format?: 'json' | 'csv';
}

export interface MigrationEntityCounts {
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  rejected: number;
  orphaned: number;
  suppressed?: number;
}

export interface MigrationDedupeConflict {
  entity_type: 'company' | 'person' | 'deal' | 'activity' | 'task' | 'list_entry';
  source_row_number: number | null;
  source_external_id: string | null;
  matched_record_id: string;
  match_key: string;
  reason: 'duplicate_record';
  message: string;
}

export interface MigrationContentFidelitySummary {
  total_rows_with_body: number;
  preserved_rows: number;
  unchanged_rows?: number;
  normalized_rows?: number;
  truncated_rows?: number;
  rejected_over_limit_rows: number;
  original_body_length: number;
  stored_body_length: number;
  max_original_body_length: number;
  max_stored_body_length: number;
  content_preserved: boolean;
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

export interface MigrationOrphanedAssociation {
  entity_type: MigrationV2ItemEntityType;
  source_row_number?: number | null;
  source_external_id?: string | null;
  target_entity_type: MigrationV2ItemEntityType;
  target_ref: string;
  reason: string;
}

export interface MigrationStageDistributionEntry {
  source_stage: string;
  destination_pipeline: string;
  destination_stage: string | null;
  destination_status: 'open' | 'won' | 'lost' | 'unmapped';
  status: 'open' | 'won' | 'lost' | 'unmapped';
  requires_mapping: boolean;
  deal_count: number;
  amount_by_currency: Record<string, number>;
}

export interface MigrationJobPlan {
  job_id: string;
  status: MigrationV2JobStatus;
  plan_sha256: string;
  staged_chunks: number;
  dedupe_strategy?: 'skip' | 'update' | 'fail';
  would_create: Record<MigrationV2ItemEntityType, number>;
  would_update: Record<MigrationV2ItemEntityType, number>;
  estimated_counts: Record<MigrationV2ItemEntityType, MigrationEntityCounts>;
  totals_by_entity?: Record<MigrationV2ItemEntityType, MigrationEntityReconciliationRow>;
  lists_to_create: number;
  list_entries_to_create: number;
  dedupe_conflicts: MigrationDedupeConflict[];
  has_blocking_conflicts: boolean;
  unmapped_owners: string[];
  unmapped_stages: string[];
  stage_distribution: MigrationStageDistributionEntry[];
  custom_fields_to_register: Array<{
    object_slug: 'company' | 'person' | 'deal';
    slug: string;
    label: string;
    inferred_field_type: 'text' | 'number' | 'date' | 'boolean' | 'select';
    sample_values: string[];
    non_null_count: number;
    options?: string[];
  }>;
  orphaned_associations: MigrationOrphanedAssociation[];
  conflicts: Array<Record<string, unknown>>;
  suppressed_contacts: number;
  suppressed_emails: string[];
  total_deal_amount_by_currency: Record<string, number>;
  won_revenue_by_quarter: Record<string, Record<string, number>>;
  ambiguous_matches: number;
  content_fidelity?: MigrationContentFidelitySummary;
  warnings: string[];
}

export interface MigrationJobPlanResponse {
  ok: true;
  plan: MigrationJobPlan;
}

export interface MigrationEntityReconciliationRow {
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

export interface MigrationRollbackConflict {
  item_id: string;
  entity_type: MigrationV2ItemEntityType;
  record_id: string;
  reason: string;
  dependent_table?: string;
  dependent_count?: number;
}

export interface MigrationReconciliationReport {
  job_id: string;
  source: MigrationV2Source;
  status: MigrationV2JobStatus;
  committed_at: string | null;
  rolled_back_at: string | null;
  file_hashes: Record<string, unknown>;
  before_totals: Record<string, unknown>;
  after_totals: Record<string, unknown>;
  deltas: Record<string, number>;
  deal_pipeline_totals: {
    before: Record<'open' | 'won' | 'lost', Record<string, number>>;
    after: Record<'open' | 'won' | 'lost', Record<string, number>>;
    delta: Record<'open' | 'won' | 'lost', Record<string, number>>;
  };
  totals_by_entity: Record<MigrationV2ItemEntityType, MigrationEntityReconciliationRow>;
  withdrawn_addresses: {
    before_suppressions: number;
    after_suppressions: number;
    newly_suppressed: number;
    suppressed_emails: string[];
  };
  orphaned_associations: MigrationOrphanedAssociation[];
  conflicts: Array<Record<string, unknown>>;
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
  skipped_conflicts?: MigrationRollbackConflict[];
  warnings: string[];
}

export interface MigrationCommitResponse {
  ok: true;
  job: Record<string, unknown>;
  reconciliation: MigrationReconciliationReport;
  committed_chunks: number;
  remaining_chunks: number;
}

export interface MigrationReconciliationResponse {
  ok: true;
  reconciliation: MigrationReconciliationReport;
}

export interface MigrationRollbackResult {
  job_id: string;
  status: MigrationV2JobStatus;
  dry_run: boolean;
  reverted_created: number;
  reverted_updated: number;
  skipped_modified: number;
  preserved_suppressions_count: number;
  reverted_by_entity: Record<string, number>;
  conflicts: MigrationRollbackConflict[];
  skipped_conflicts: MigrationRollbackConflict[];
}

export interface MigrationRollbackResponse {
  ok: true;
  rollback: MigrationRollbackResult;
}

export interface MigrationPurgeStagedPayloadsResponse {
  ok: true;
  purge: {
    job_id: string;
    purged_chunks: number;
    total_chunks: number;
    purged_at: string;
    reconciliation_retained: true;
  };
}

export interface GetSaasMetricsOptions {
  start_date?: string;
  end_date?: string;
  cohort_grain?: 'month' | 'quarter';
  currency?: string;
}

export type SubscriptionStatus = 'active' | 'paused' | 'churned' | 'pending';
export type SubscriptionBillingInterval = 'monthly' | 'quarterly' | 'annual' | 'multi_year';
export type SubscriptionRevisionEventType =
  | 'new'
  | 'renewal'
  | 'expansion'
  | 'contraction'
  | 'churn'
  | 'reactivation';

export interface ListSubscriptionsOptions {
  company_id?: string;
  status?: SubscriptionStatus;
  currency?: string;
  renewing_within_days?: number;
  limit?: number;
  cursor?: string | null;
}

export interface CreateSubscriptionRequest {
  company_id: string;
  primary_person_id?: string | null;
  origin_deal_id?: string | null;
  latest_quote_id?: string | null;
  external_contract_key?: string | null;
  plan_name: string;
  currency?: string;
  billing_interval: SubscriptionBillingInterval;
  status?: SubscriptionStatus;
  current_arr_cents: number;
  current_mrr_cents: number;
  seat_count?: number | null;
  started_on: string;
  current_term_start: string;
  current_term_end: string;
  auto_renew?: boolean;
  churned_on?: string | null;
  churn_reason_code?: string | null;
  owner_id?: string | null;
  custom_fields?: Record<string, unknown>;
  line_items_snapshot?: Array<Record<string, unknown>>;
  notes?: string;
  warrant_token?: string;
}

export interface CreateSubscriptionRevisionRequest {
  event_type: SubscriptionRevisionEventType;
  effective_from: string;
  effective_to?: string | null;
  currency: string;
  new_arr_cents: number;
  new_mrr_cents: number;
  one_time_cents?: number;
  seat_count?: number | null;
  source_deal_id?: string | null;
  source_quote_id?: string | null;
  line_items_snapshot?: Array<Record<string, unknown>>;
  notes?: string | null;
  new_term_start?: string;
  new_term_end?: string;
  churn_reason_code?: string | null;
  warrant_token?: string;
}

export interface VerifyMailboxReplyRoutingRequest {
  target_address?: string;
  ttl_minutes?: number;
  warrant_token?: string;
}

export interface StartMailboxBackfillRequest {
  window_days: 30 | 90 | 180 | 365 | 730;
  anchor_at?: string;
  max_messages?: number;
}

const seg = encodeURIComponent;

function withQuery(
  path: string,
  params: Record<string, string | number | boolean | null | undefined>,
): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) qs.set(key, String(value));
  }
  const q = qs.toString();
  return q ? `${path}?${q}` : path;
}

export function createWave12SdkMethods(req: Wave12Request) {
  return {
    // -- Pipeline stage pagination ----------------------------------------
    getPipelineStageDeals: <T = Record<string, unknown>>(
      pipelineSlug: string,
      stageSlug: string,
      opts: PipelineStageDealsOptions = {},
    ) =>
      req<PipelineStageDealsResponse<T>>(
        'GET',
        withQuery(`/v1/pipelines/${seg(pipelineSlug)}/stages/${seg(stageSlug)}/deals`, {
          limit: opts.limit,
          cursor: opts.cursor,
          sort: opts.sort,
          owner_id: opts.owner_id,
          q: opts.q,
          rotting_only: opts.rotting_only,
        }),
      ),

    // -- Reversible record merges -----------------------------------------
    listRecordMerges: (opts: ListRecordMergesOptions = {}) =>
      req<{ ok: true; merges: Array<Record<string, unknown>> }>(
        'GET',
        withQuery('/v1/records/merges', {
          object_slug: opts.object_slug,
          record_id: opts.record_id,
          status: opts.status,
          limit: opts.limit,
        }),
      ),

    undoRecordMerge: (mergeId: string, input: UndoRecordMergeRequest = {}) =>
      req<Record<string, unknown>>('POST', `/v1/records/merges/${seg(mergeId)}/undo`, {
        body: input,
      }),

    // -- Curated lists & typed per-list attributes ------------------------
    listLists: () =>
      req<{ ok: true; lists: Array<Record<string, unknown>> }>('GET', '/v1/lists'),

    getList: (slug: string) =>
      req<{ ok: true; list: Record<string, unknown> }>('GET', `/v1/lists/${seg(slug)}`),

    updateListAttributes: (slug: string, input: UpdateListAttributesRequest) =>
      req<{ ok: true; list: Record<string, unknown> }>(
        'PATCH',
        `/v1/lists/${seg(slug)}/attributes`,
        { body: input },
      ),

    listListEntries: (slug: string, opts: ListEntriesOptions = {}) =>
      req<{ ok: true; list: Record<string, unknown>; entries: Array<Record<string, unknown>> }>(
        'GET',
        withQuery(`/v1/lists/${seg(slug)}/entries`, {
          sort_by: opts.sort_by,
          sort_dir: opts.sort_dir,
          filter_attr: opts.filter_attr,
          filter_value: opts.filter_value,
        }),
      ),

    upsertListEntry: (slug: string, input: UpsertListEntryRequest) =>
      req<Record<string, unknown>>('POST', `/v1/lists/${seg(slug)}/entries`, { body: input }),

    patchListEntryValues: (slug: string, recordId: string, input: PatchListEntryValuesRequest) =>
      req<{ ok: true; list: Record<string, unknown>; entry: Record<string, unknown> }>(
        'PATCH',
        `/v1/lists/${seg(slug)}/entries/${seg(recordId)}`,
        { body: input },
      ),

    deleteListEntry: (slug: string, recordId: string) =>
      req<Record<string, unknown>>(
        'DELETE',
        `/v1/lists/${seg(slug)}/entries/${seg(recordId)}`,
      ),

    // -- Migration v2 resumable multi-entity import -----------------------
    listMigrationJobs: (opts: ListMigrationJobsOptions = {}) =>
      req<{ ok: true; jobs: Array<Record<string, unknown>> }>(
        'GET',
        withQuery('/v1/migrations/jobs', {
          status: opts.status,
          limit: opts.limit,
        }),
      ),

    createMigrationJob: (input: CreateMigrationJobRequest) =>
      req<{ ok: true; job: Record<string, unknown> }>('POST', '/v1/migrations/jobs', {
        body: input,
      }),

    getMigrationJob: (jobId: string) =>
      req<Record<string, unknown>>('GET', `/v1/migrations/jobs/${seg(jobId)}`),

    uploadMigrationChunk: (jobId: string, input: UploadMigrationChunkRequest) =>
      req<{ ok: true; chunk: Record<string, unknown>; job: Record<string, unknown> }>(
        'POST',
        `/v1/migrations/jobs/${seg(jobId)}/chunks`,
        { body: input },
      ),

    planMigrationJob: (jobId: string, input: PlanMigrationJobRequest = {}) =>
      req<MigrationJobPlanResponse>('POST', `/v1/migrations/jobs/${seg(jobId)}/plan`, {
        body: input,
      }),

    commitMigrationJob: (jobId: string, input: CommitMigrationJobRequest = {}) =>
      req<MigrationCommitResponse>('POST', `/v1/migrations/jobs/${seg(jobId)}/commit`, {
        body: input,
      }),

    getMigrationReconciliation: (
      jobId: string,
      opts: GetMigrationReconciliationOptions = {},
    ) => {
      const format = opts.format;
      const path = withQuery(`/v1/migrations/jobs/${seg(jobId)}/reconciliation`, { format });
      if (format === 'csv') {
        return req<string>('GET', path, { expectText: true });
      }
      return req<MigrationReconciliationResponse>('GET', path);
    },

    rollbackMigrationJob: (jobId: string, input: RollbackMigrationJobRequest = {}) =>
      req<MigrationRollbackResponse>('POST', `/v1/migrations/jobs/${seg(jobId)}/rollback`, {
        body: input,
      }),

    purgeMigrationStagedPayloads: (jobId: string) =>
      req<MigrationPurgeStagedPayloadsResponse>(
        'DELETE',
        `/v1/migrations/jobs/${seg(jobId)}/staged-payloads`,
      ),

    // -- Canonical SaaS metrics & subscriptions ---------------------------
    getSaasMetrics: (opts: GetSaasMetricsOptions = {}) =>
      req<{ ok: true; metrics: Record<string, unknown> }>(
        'GET',
        withQuery('/v1/analytics/saas-metrics', {
          start_date: opts.start_date,
          end_date: opts.end_date,
          cohort_grain: opts.cohort_grain,
          currency: opts.currency,
        }),
      ),

    listSubscriptions: (opts: ListSubscriptionsOptions = {}) =>
      req<{
        ok: true;
        subscriptions: Array<Record<string, unknown>>;
        next_cursor: string | null;
      }>(
        'GET',
        withQuery('/v1/subscriptions', {
          company_id: opts.company_id,
          status: opts.status,
          currency: opts.currency,
          renewing_within_days: opts.renewing_within_days,
          limit: opts.limit,
          cursor: opts.cursor,
        }),
      ),

    createSubscription: (input: CreateSubscriptionRequest) =>
      req<{
        ok: true;
        subscription: Record<string, unknown>;
        revision: Record<string, unknown>;
      }>('POST', '/v1/subscriptions', { body: input }),

    getSubscription: (subscriptionId: string) =>
      req<{
        ok: true;
        subscription: Record<string, unknown>;
        revisions: Array<Record<string, unknown>>;
      }>('GET', `/v1/subscriptions/${seg(subscriptionId)}`),

    createSubscriptionRevision: (
      subscriptionId: string,
      input: CreateSubscriptionRevisionRequest,
    ) =>
      req<{
        ok: true;
        subscription: Record<string, unknown>;
        revision: Record<string, unknown>;
      }>('POST', `/v1/subscriptions/${seg(subscriptionId)}/revisions`, { body: input }),

    // -- Mailbox reply-routing self-test & historical backfill ------------
    verifyMailboxReplyRouting: (
      mailboxId: string,
      input: VerifyMailboxReplyRoutingRequest = {},
    ) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/mailboxes/${seg(mailboxId)}/verify-reply-routing`,
        { body: input },
      ),

    getMailboxReplyRoutingStatus: (mailboxId: string) =>
      req<Record<string, unknown>>(
        'GET',
        `/v1/mailboxes/${seg(mailboxId)}/reply-routing-status`,
      ),

    startMailboxBackfill: (mailboxId: string, input: StartMailboxBackfillRequest) =>
      req<{ ok: true; created: boolean; job: Record<string, unknown> }>(
        'POST',
        `/v1/mailboxes/${seg(mailboxId)}/backfill`,
        { body: input },
      ),

    getMailboxBackfillStatus: (mailboxId: string) =>
      req<{
        ok: true;
        mailbox_id: string;
        job: Record<string, unknown> | null;
        recent_jobs: Array<Record<string, unknown>>;
      }>('GET', `/v1/mailboxes/${seg(mailboxId)}/backfill`),

    pauseMailboxBackfill: (mailboxId: string, jobId: string) =>
      req<{ ok: true; mailbox_id: string; job: Record<string, unknown> }>(
        'POST',
        `/v1/mailboxes/${seg(mailboxId)}/backfill/${seg(jobId)}/pause`,
        { body: {} },
      ),

    resumeMailboxBackfill: (mailboxId: string, jobId: string) =>
      req<{ ok: true; mailbox_id: string; job: Record<string, unknown> }>(
        'POST',
        `/v1/mailboxes/${seg(mailboxId)}/backfill/${seg(jobId)}/resume`,
        { body: {} },
      ),

    cancelMailboxBackfill: (mailboxId: string, jobId: string) =>
      req<{ ok: true; mailbox_id: string; job: Record<string, unknown> }>(
        'POST',
        `/v1/mailboxes/${seg(mailboxId)}/backfill/${seg(jobId)}/cancel`,
        { body: {} },
      ),
  };
}
