import type { PoolClient } from 'pg';
import type {
  InferredCustomFieldMetadata,
  MigrationConsentState,
  MigrationDateFormat,
  MigrationImportSource,
  MigrationNumberFormat,
  MigrationSource,
  MigrationV2ItemAction,
  MigrationV2ItemEntityType,
  MigrationV2OrphanedAssociation,
  PipelineStageRef,
  parseIncumbentCrmExport,
} from '@archwayai/crm-contracts';
import type { ActorContext } from '../../repository.js';
import type { OrgQuotaPolicy } from '../snapshots-quotas.js';

export type MigrationDedupeStrategy = 'skip' | 'update' | 'fail';

export interface MigrationDedupeConflict {
  entity_type: 'company' | 'person' | 'deal' | 'activity' | 'task' | 'list_entry';
  source_row_number: number | null;
  source_external_id: string | null;
  matched_record_id: string;
  match_key: string;
  reason: 'duplicate_record';
  message: string;
}

export interface MigrationJobItemRecordInput {
  entityType: MigrationV2ItemEntityType;
  action: MigrationV2ItemAction;
  recordId: string | null;
  chunkIndex?: number | null;
  sourceRowNumber: number | null;
  sourceExternalId: string | null;
  reasonCode?: string | null;
  errorMessage?: string | null;
  beforeSnapshot: Record<string, unknown> | null;
  recordUpdatedAtAfter: string | null;
  /** Optional target record updated_at observed during dry-run planning for plan_sha256 binding. */
  targetUpdatedAt?: string | null;
  /** Optional pre-commit / reconciliation enrichment fields. */
  matchReason?: string | null;
  changedFields?: string[];
  warnings?: string[];
  consentEffect?: string | null;
  identitySourceColumns?: Record<string, string>;
  sourceColumn?: string | null;
  originalBodyLength?: number | null;
  storedBodyLength?: number | null;
  contentPreserved?: boolean | null;
}

export interface MigrationPlanDisposition {
  entity_type: MigrationV2ItemEntityType;
  chunk_index: number | null;
  source_row_number: number | null;
  source_external_id: string | null;
  action: MigrationV2ItemAction;
  target_record_id: string | null;
  target_updated_at: string | null;
  reason_code: string | null;
  error_message?: string | null;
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

export interface MigrationConflict {
  object: 'company' | 'person' | 'deal' | 'activity' | 'task' | 'list_entry';
  reason:
    | 'multiple_title_matches'
    | 'existing_has_external_id'
    | 'multiple_external_id_matches'
    | 'multiple_name_matches'
    | 'identity_conflict'
    | 'consent_conflict'
    | 'dedupe_conflict'
    | 'duplicate_deal_conflict'
    | 'repeated_list_membership_unsupported'
    | 'invalid_currency'
    | 'currency_conflict'
    | 'CURRENCY_CHANGE_REQUIRES_AMOUNT'
    | 'invalid_amount'
    | 'ambiguous_date'
    | 'invalid_timestamp'
    | 'content_exceeds_limit'
    | 'unmapped_stage'
    | 'ambiguous_stage'
    | 'malformed_csv_row';
  code?: string;
  incoming_title?: string;
  incoming_name?: string;
  incoming_email?: string;
  incoming_domain?: string;
  incoming_external_id?: string | null;
  incoming_currency?: string;
  incoming_amount?: string;
  incoming_amount_cents?: number;
  incoming_stage?: string;
  incoming_close_date?: string;
  source_row_number?: number;
  source_row_numbers?: number[];
  source_row_indices?: number[];
  competing_values?: Array<Record<string, unknown>>;
  conflicting_fields?: string[];
  proposed_resolution?: string;
  company_id?: string | null;
  line?: number;
  message?: string;
  matched_ids: string[];
  existing_external_ids: string[];
  action: 'skipped' | 'updated_confirmed';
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

export interface ExecuteIncumbentMigrationInput {
  source: MigrationImportSource;
  defaultPipelineSlug?: string;
  companiesCsv?: string;
  peopleCsv?: string;
  dealsCsv?: string;
  dryRun?: boolean;
  numberFormat?: MigrationNumberFormat;
  dateFormat?: MigrationDateFormat;
  timezone?: string;
  confirmAmbiguousMatches?: boolean;
  dedupeStrategy?: MigrationDedupeStrategy;
  stageMap?: Readonly<Record<string, string>>;
  ownerMap?: Readonly<Record<string, string>>;
  pipelineMap?: Readonly<Record<string, string>>;
  preserveCustomSchema?: boolean;
  columnMaps?: Readonly<
    Partial<Record<'company' | 'person' | 'deal' | 'activity' | 'list', Readonly<Record<string, string>>>>
  >;
}

export interface ExecuteIncumbentMigrationResult {
  source: MigrationImportSource;
  dry_run: boolean;
  import_batch_id: string;
  imported: { companies: number; people: number; deals: number; lists: number; listEntries: number };
  would_create?: { companies: number; people: number; deals: number };
  would_update?: { companies: number; people: number; deals: number };
  lists_planned?: number;
  list_memberships_planned?: number;
  created?: { companies: number; people: number; deals: number };
  updated?: { companies: number; people: number; deals: number };
  conflicts: MigrationConflict[];
  suppressed_contacts: number;
  suppressed_emails?: string[];
  total_deal_amount_by_currency: Record<string, number>;
  won_revenue_by_quarter: Record<string, Record<string, number>>;
  unattributed_won_cents: number;
  stage_distribution?: MigrationStageDistributionEntry[];
  unmapped_owners?: string[];
  inferred_custom_fields?: InferredCustomFieldMetadata[];
  warnings: string[];
}

export interface DeferredMoneyError {
  reason: 'currency_conflict' | 'invalid_amount';
  message: string;
  amount?: string;
  rawAmount?: string;
}

export interface PendingRecordLink {
  relationSlug: string;
  sourceObjectSlug: 'person' | 'deal' | 'activity' | 'task';
  sourceRecordId: string;
  targetObjectSlug: 'company' | 'person' | 'deal';
  targetRecordId: string;
  role: string;
  metadata: Record<string, unknown>;
}

export interface PreparedCompany {
  source_row_number?: number | null;
  name: string | null;
  domain_norm: string | null;
  industry: string | null;
  arr_cents: number | null;
  has_arr: boolean;
  currency: string | null;
  currency_explicit: boolean;
  raw_arr_text: string | null;
  arr_is_minor_units: boolean;
  raw_annual_revenue_text: string | null;
  raw_estimated_arr_text: string | null;
  arr_deferred_error: DeferredMoneyError | null;
  annual_revenue_deferred_error: DeferredMoneyError | null;
  estimated_arr_deferred_error: DeferredMoneyError | null;
  lifecycle_stage: string | null;
  owner_id: string | null;
  ext_id: string | null;
  external_refs: Record<string, unknown>;
  custom_fields: Record<string, unknown>;
}

export interface ExistingCompanyRow {
  id: string;
  name: string;
  domain_norm: string | null;
  industry: string | null;
  arr_cents: string | null;
  currency: string;
  owner_id?: string | null;
  lifecycle_stage: string;
  ext_id: string | null;
  external_refs: Record<string, unknown> | null;
  custom_fields?: Record<string, unknown> | null;
  updated_at?: string | null;
}

export interface PreparedPerson {
  source_row_number?: number | null;
  first_name: string | null;
  last_name: string | null;
  primary_email_norm: string | null;
  emails_json: string[];
  identity_source_columns: Record<string, string>;
  phones_json: string[];
  title: string | null;
  explicitCompanyId: string | null;
  fallbackCompanyId: string | null;
  secondaryCompanyIds: string[];
  owner_id: string | null;
  owner_ref?: string | null;
  ext_id: string | null;
  consent_state: MigrationConsentState | null;
  custom_fields: Record<string, unknown>;
}

export interface ExistingPersonRow {
  id: string;
  first_name: string | null;
  last_name: string | null;
  primary_email_norm: string | null;
  emails_json?: unknown;
  phones_json?: unknown;
  title: string | null;
  company_id: string | null;
  owner_id?: string | null;
  consent_state: MigrationConsentState;
  ext_id: string | null;
  external_refs: Record<string, unknown> | null;
  custom_fields?: Record<string, unknown> | null;
  updated_at?: string | null;
}

export interface PreparedDeal {
  source_row_index: number;
  source_row_number?: number | null;
  title: string;
  pipeline_slug: string | null;
  stage_slug: string | null;
  status: 'open' | 'won' | 'lost' | null;
  source_stage?: string;
  stage_warning_deferred: boolean;
  amount_cents: number | null;
  currency: string | null;
  currency_explicit: boolean;
  raw_amount_text: string | null;
  amount_is_minor_units: boolean;
  amount_deferred_error: DeferredMoneyError | null;
  probability_bps: number | null;
  close_date: string | null;
  company_id: string | null;
  dry_company_key: string | null;
  secondaryCompanyIds: string[];
  person_id: string | null;
  secondaryPersonIds: string[];
  owner_id?: string | null;
  ext_id: string | null;
  has_pipeline: boolean;
  has_stage: boolean;
  has_amount: boolean;
  has_currency: boolean;
  has_probability: boolean;
  has_close_date: boolean;
  custom_fields: Record<string, unknown>;
}

export interface ExistingDealRow {
  id: string;
  title: string;
  pipeline_slug: string;
  stage_slug: string;
  status: 'open' | 'won' | 'lost';
  forecast_category: string;
  amount_cents: string;
  currency: string;
  probability_bps: number;
  close_date: string | null;
  won_date: string | null;
  won_at?: string | null;
  stage_entered_at?: string | null;
  company_id: string | null;
  primary_person_id: string | null;
  owner_id?: string | null;
  ext_id: string | null;
  external_refs: Record<string, unknown> | null;
  custom_fields?: Record<string, unknown> | null;
  updated_at?: string | null;
}

export interface CrossChunkDealAssocRow {
  associated_company_ids: string[];
  company_domain: string | null;
  company_name: string | null;
  associated_contact_ids: string[];
  contact_email: string | null;
}

export interface CrossChunkCompatibleDealGuard {
  ownerChunkIndex: number;
  title: string;
  pipeline_slug: string | null;
  stage_slug: string | null;
  status: 'open' | 'won' | 'lost' | null;
  source_stage?: string | null;
  stage_warning_deferred: boolean;
  amount_cents: number | null;
  currency: string | null;
  currency_explicit: boolean;
  raw_amount_text: string | null;
  amount_is_minor_units: boolean;
  probability_bps: number | null;
  close_date: string | null;
  owner_id: string | null;
  company_domain?: string | null;
  company_name?: string | null;
  associated_company_ids?: string[];
  contact_email?: string | null;
  associated_contact_ids?: string[];
  assoc_rows?: CrossChunkDealAssocRow[];
  has_pipeline: boolean;
  has_stage: boolean;
  has_amount: boolean;
  has_currency: boolean;
  has_probability: boolean;
  has_close_date: boolean;
  custom_fields: Record<string, unknown>;
}

export interface CrossChunkPersonCompanyAssocRow {
  associated_company_ids: string[];
  company_domain: string | null;
  company_name: string | null;
  primary_email_norm: string | null;
}

export interface CrossChunkCompatiblePersonGuard {
  ownerChunkIndex: number;
  first_name: string | null;
  last_name: string | null;
  primary_email_norm: string | null;
  emails_json: string[];
  identity_source_columns: Record<string, string>;
  phones_json: string[];
  title: string | null;
  owner_id: string | null;
  owner_ref?: string | null;
  company_domain?: string | null;
  company_name?: string | null;
  associated_company_ids?: string[];
  company_assoc_rows?: CrossChunkPersonCompanyAssocRow[];
  consent_state: MigrationConsentState | null;
  custom_fields: Record<string, unknown>;
}

export interface MigrationJobWideGuards {
  quarantinedDealExtIds: Record<string, MigrationConflict>;
  crossChunkCompatibleDeals: Record<string, CrossChunkCompatibleDealGuard>;
  withdrawnEmails: string[];
  withdrawnPersonExtIds: string[];
  consentConflictEmails: Record<string, MigrationConflict>;
  quarantinedPersonIdentityEmails: Record<string, MigrationConflict>;
  quarantinedUnkeyedPersonEmails: Record<string, MigrationConflict>;
  crossChunkPersonKeys: Record<string, CrossChunkCompatiblePersonGuard>;
}

export type MigrationBundle = ReturnType<typeof parseIncumbentCrmExport<MigrationImportSource>>;

export interface MigrationTxContext {
  client: PoolClient;
  ctx: ActorContext;
  migCtx: ActorContext;
  input: ExecuteIncumbentMigrationInput;
  dryRun: boolean;
  confirmAmbiguous: boolean;
  dedupeStrategy?: MigrationDedupeStrategy;
  importBatchId: string;
  extRefKey: string;
  resolvedPipelineSlug: string | undefined;
  stagesByPipeline: Map<string, PipelineStageRef[]>;
  bundle: MigrationBundle;
  warnings: string[];
  conflicts: MigrationConflict[];
  totalDealAmountByCurrency: Record<string, number>;
  wonRevenueByQuarterRaw: Record<string, Record<string, number>>;
  unattributedWonCents: number;
  stageDistributionMap: Map<string, MigrationStageDistributionEntry>;
  quotaPolicy: OrgQuotaPolicy | null;
  initialActiveRecords: number;
  netInsertedRecords: number;
  pendingRecordLinks: Map<string, PendingRecordLink>;
  companyIdByDomain: Map<string, string>;
  companyIdByName: Map<string, string>;
  companyIdByExtId: Map<string, string>;
  dryCompanyKeyByDomain: Map<string, string>;
  dryCompanyKeyByName: Map<string, string>;
  dryCompanyKeyByExtId: Map<string, string>;
  personIdByEmail: Map<string, string>;
  personIdByExtId: Map<string, string>;
  dryPersonKeyByEmail: Map<string, string>;
  dryPersonKeyByExtId: Map<string, string>;
  dealIdByExtId?: Map<string, string>;
  dryDealKeyByExtId?: Map<string, string>;
  migrationJobId?: string | null;
  jobItems?: MigrationJobItemRecordInput[];
  planDispositions?: MigrationPlanDisposition[];
  dedupeConflicts?: MigrationDedupeConflict[];
  orphanedAssociations?: MigrationV2OrphanedAssociation[];
  resolveRowOrigin?: (
    entityType: 'company' | 'person' | 'deal' | 'activity' | 'list',
    combinedRowNumber: number | null | undefined,
  ) => { chunkIndex: number | null; sourceRowNumber: number | null };
  jobWideGuards?: MigrationJobWideGuards | null;
  preRecordedConflictJobItems?: WeakSet<MigrationConflict>;
  auditObjSlugs: string[];
  auditRecIds: string[];
  auditActions: string[];
  auditChanges: string[];
}
