import type { Pool, PoolClient } from 'pg';
import {
  planConfigApply,
  type ConfigPlan,
} from '@archwayai/crm-config';
import {
  calculateQuotePricing,
  formatCanonicalMoney,
  getCsvRowMoneyMeta,
  gtmOriginBucketSchema,
  isTerminalQuoteStatus,
  mergeCsvRowMoneyMeta,
  normalizeDomain,
  normalizeEmail,
  normalizeIsoCurrency,
  parseCanonicalMoney,
  QuotePricingError,
  setCsvRowMoneyMeta,
  type CdpCohortSyncRequest,
  type CompositeRequest,
  type CrmConfigPack,
  type InboundLeadRouteRequest,
  type QuotePricingMetadata,
} from '@archwayai/crm-contracts';
import {
  initKernel,
  type CursorSpec,
  type FilterNode,
  type GateViolation,
  type SortSpec,
  type StageGateSpec,
  type VisibilityContext,
} from '@archwayai/crm-kernel-wasm';
import { canonicalDefaultPipelineOrderSql } from './default-pipeline.js';
import {
  deriveCanonicalForecastCategory,
  extractExplicitDealProbability,
  loadOrgPipelineCatalogTx,
  resolveCanonicalDealStageFromCatalog,
  resolveCanonicalDealStageTx,
  type OrgPipelineCatalog,
} from './deal-stage.js';
import {
  computeOutboundIdempotencyExpiresAt,
  evaluateOutboundMailAttemptRetrySafety,
  outboundProviderSupportsIdempotency,
  type OutboundMailAttemptMeta,
} from './outbound-intents.js';
import { withOrgRead, withOrgReadQuery, withOrgTx, withOrgWriteQuery } from './pool.js';
import { UPCOMING_BOOKINGS_SQL } from './upcoming-bookings.js';
import {
  buildLegacyCustomFieldsEmailMatchSql,
  extractPersonEmailIdentities,
  findSuppressedEmailsTx,
  LEGACY_CUSTOM_FIELD_EMAIL_KEYS,
  suppressAllPersonEmailsTx,
  syncContactEmailIdentitiesTx,
} from './suppressions.js';
import {
  activeListEntryExistsSql,
  getHydratedListEntries,
  mergeRecordsReversible,
  type ListEntriesQueryOptions,
  type MergeRecordsReversibleResult,
} from './lists-and-merges.js';
import {
  getCachedObjectMeta,
  invalidateOrgSchemaMeta,
  loadObjectMeta,
  type LoadedObjectMeta,
} from './schema-meta.js';

export type ImportRowDisposition =
  | 'created'
  | 'updated'
  | 'matched_unchanged'
  | 'consolidated_duplicate'
  | 'rejected'
  | 'skipped'
  | 'unconfirmed';

export interface ImportReconciliationSummary {
  total_source_rows: number;
  created: number;
  updated: number;
  matched_unchanged: number;
  consolidated_duplicate: number;
  rejected: number;
  skipped: number;
  unconfirmed: number;
  balanced: boolean;
}

export interface BulkIngestRowDisposition {
  rowIndex: number;
  disposition: 'created' | 'updated' | 'consolidated_duplicate' | 'rejected';
  recordId?: string;
  uniqueValue?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface ImportManifestRowInput {
  sourceRowNumber: number;
  chunkIndex?: number | null;
  disposition: ImportRowDisposition;
  recordId?: string | null;
  uniqueValue?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  beforeSnapshot?: Record<string, unknown> | null;
  recordUpdatedAtAfter?: string | null;
}

export interface ImportManifestRecord {
  id: string;
  org_id: string;
  object_slug: string;
  unique_field: string;
  file_sha256: string;
  mapping_json: Record<string, string>;
  chunk_size: number;
  total_source_rows: number;
  total_chunks: number;
  committed_chunks_json: number[];
  reconciliation_json: Partial<ImportReconciliationSummary>;
  status: 'running' | 'completed' | 'partial' | 'failed' | 'rolled_back';
  rest_idempotency_key?: string | null;
  rolled_back_at?: string | null;
  rolled_back_by?: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface ImportManifestRowRecord {
  org_id: string;
  manifest_id: string;
  source_row_number: number;
  chunk_index: number | null;
  disposition: ImportRowDisposition;
  record_id: string | null;
  unique_value: string | null;
  error_code: string | null;
  error_message: string | null;
  before_snapshot_json?: Record<string, unknown> | null;
  record_updated_at_after?: string | null;
  reverted_at?: string | null;
  created_at: string;
}

export interface ImportManifestChunkRecord {
  org_id: string;
  manifest_id: string;
  chunk_index: number;
  status: 'processing' | 'committed';
  row_start: number;
  row_count: number;
  created_count: number;
  updated_count: number;
  skipped_count: number;
  rejected_count: number;
  committed_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Honest import reconciliation summary:
 * `confirmed` counts ONLY rows with a confirmed terminal disposition (`created`, `updated`,
 * `matched_unchanged`, `consolidated_duplicate`, `rejected`, `skipped`).
 * `unconfirmed` counts any missing or explicitly `'unconfirmed'` rows.
 * `balanced` is true ONLY when `unconfirmed === 0 && confirmed === totalSourceRows`.
 */
export function summarizeImportReconciliation(
  totalSourceRows: number,
  rows: ReadonlyArray<{ disposition: string }>,
): ImportReconciliationSummary {
  const counts: ImportReconciliationSummary = {
    total_source_rows: totalSourceRows,
    created: 0,
    updated: 0,
    matched_unchanged: 0,
    consolidated_duplicate: 0,
    rejected: 0,
    skipped: 0,
    unconfirmed: 0,
    balanced: false,
  };
  for (const r of rows) {
    switch (r.disposition) {
      case 'created':
        counts.created += 1;
        break;
      case 'updated':
        counts.updated += 1;
        break;
      case 'matched_unchanged':
        counts.matched_unchanged += 1;
        break;
      case 'consolidated_duplicate':
        counts.consolidated_duplicate += 1;
        break;
      case 'rejected':
        counts.rejected += 1;
        break;
      case 'skipped':
        counts.skipped += 1;
        break;
      case 'unconfirmed':
        counts.unconfirmed += 1;
        break;
      default:
        counts.rejected += 1;
        break;
    }
  }
  const confirmed =
    counts.created +
    counts.updated +
    counts.matched_unchanged +
    counts.consolidated_duplicate +
    counts.rejected +
    counts.skipped;
  const accounted = confirmed + counts.unconfirmed;
  if (accounted < totalSourceRows) {
    counts.unconfirmed += totalSourceRows - accounted;
  }
  counts.balanced = counts.unconfirmed === 0 && confirmed === totalSourceRows;
  return counts;
}

function requireValidCurrency(raw: unknown, fallback = 'USD'): string {
  if (raw === undefined || raw === null) return fallback;
  const text = String(raw).trim();
  if (!text) return fallback;
  const checked = normalizeIsoCurrency(text);
  if (!checked.ok) {
    throw new CrmDomainError(422, 'INVALID_CURRENCY', checked.message, { currency: text });
  }
  return checked.currency ?? fallback;
}

export interface AgentPrincipalContext {
  id: string;
  slug: string;
  autonomyRung: 'shadow_mode' | 'human_approved' | 'bounded_autonomous';
  allowedTools: string[];
  maxMutationsPerHour: number;
  maxAutoDealCents: number;
}

export interface ActorContext {
  orgId: string;
  actorId: string;
  actorKind: 'person' | 'agent' | 'flow' | 'sync';
  sourceKind: 'ui' | 'api' | 'agent' | 'flow' | 'sync' | 'bulk' | 'cli';
  role: 'admin' | 'rep' | 'read_only';
  teamIds?: string[];
  ledgerReceiptId?: string | null;
  agentPrincipal?: AgentPrincipalContext;
}

export type PipelineBoardSort = 'amount_desc' | 'updated_desc';

export interface PipelineCurrencyTotalsEntry {
  dealCount: number;
  rawCents: number;
  weightedCents: number;
  rottingCount?: number;
}

export type PipelineTotalsByCurrency = Record<string, PipelineCurrencyTotalsEntry>;

export interface PipelineRbacScope {
  rowScope: 'all' | 'team' | 'owned';
  actorId?: string;
  teamMemberIds?: readonly string[];
  teamIds?: readonly string[];
  isAdmin?: boolean;
  canSearchCompanyName?: boolean;
  canSearchTitle?: boolean;
}

export interface PipelineBoardOptions {
  stageLimit?: number;
  sort?: PipelineBoardSort;
  ownerId?: string;
  q?: string;
  rottingOnly?: boolean;
  rbacScope?: PipelineRbacScope;
}

export interface PipelineStageDealsOptions {
  limit?: number;
  cursor?: string;
  sort?: PipelineBoardSort;
  ownerId?: string;
  q?: string;
  rottingOnly?: boolean;
  rbacScope?: PipelineRbacScope;
}

export interface TodayBriefingOptions {
  rbacScope?: PipelineRbacScope;
  dealsLimit?: number;
  concealAmount?: boolean;
}

export interface PipelineStageCursor {
  s: PipelineBoardSort;
  v: number | string;
  id: string;
}

const PIPELINE_CURSOR_B64_RE = /^[A-Za-z0-9_-]{1,512}$/;
const PIPELINE_CURSOR_ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(?:Z|([+-])(\d{2}):(\d{2}))$/;
const PIPELINE_CURSOR_BIGINT_RE = /^-?\d{1,19}$/;
const PG_BIGINT_MIN = -9223372036854775808n;
const PG_BIGINT_MAX = 9223372036854775807n;

export function encodePipelineStageCursor(cursor: PipelineStageCursor): string {
  return Buffer.from(JSON.stringify({ s: cursor.s, v: cursor.v, id: cursor.id }), 'utf8').toString('base64url');
}

export function decodePipelineStageCursor(
  raw: string,
  expectedSort: PipelineBoardSort,
): { sort: PipelineBoardSort; amountCents: string | null; updatedAt: string | null; id: string } {
  if (typeof raw !== 'string' || !PIPELINE_CURSOR_B64_RE.test(raw)) {
    throw new CrmDomainError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new CrmDomainError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CrmDomainError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
  }
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 3 || !('s' in obj) || !('v' in obj) || !('id' in obj)) {
    throw new CrmDomainError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
  }
  if (obj.s !== expectedSort) {
    throw new CrmDomainError(
      400,
      'INVALID_CURSOR',
      `Pagination cursor sort '${String(obj.s)}' does not match requested sort '${expectedSort}'`,
    );
  }
  if (typeof obj.id !== 'string' || !UUID_RE.test(obj.id)) {
    throw new CrmDomainError(400, 'INVALID_CURSOR', 'Invalid pagination cursor record identifier');
  }
  if (expectedSort === 'amount_desc') {
    const validNum = typeof obj.v === 'number' && Number.isSafeInteger(obj.v);
    const validStr = typeof obj.v === 'string' && PIPELINE_CURSOR_BIGINT_RE.test(obj.v);
    if (!validNum && !validStr) {
      throw new CrmDomainError(400, 'INVALID_CURSOR', 'Invalid amount_desc pagination cursor value');
    }
    let parsedBigInt: bigint;
    try {
      parsedBigInt = BigInt(obj.v as number | string);
    } catch {
      throw new CrmDomainError(400, 'INVALID_CURSOR', 'Invalid amount_desc pagination cursor value');
    }
    if (parsedBigInt < PG_BIGINT_MIN || parsedBigInt > PG_BIGINT_MAX) {
      throw new CrmDomainError(400, 'INVALID_CURSOR', 'Invalid amount_desc pagination cursor value');
    }
    return { sort: 'amount_desc', amountCents: parsedBigInt.toString(), updatedAt: null, id: obj.id };
  }
  if (typeof obj.v !== 'string') {
    throw new CrmDomainError(400, 'INVALID_CURSOR', 'Invalid updated_desc pagination cursor value');
  }
  const isoMatch = PIPELINE_CURSOR_ISO_RE.exec(obj.v);
  if (!isoMatch) {
    throw new CrmDomainError(400, 'INVALID_CURSOR', 'Invalid updated_desc pagination cursor value');
  }
  const year = Number(isoMatch[1]);
  const month = Number(isoMatch[2]);
  const day = Number(isoMatch[3]);
  const hour = Number(isoMatch[4]);
  const minute = Number(isoMatch[5]);
  const second = Number(isoMatch[6]);
  const tzHour = isoMatch[9] !== undefined ? Number(isoMatch[9]) : 0;
  const tzMinute = isoMatch[10] !== undefined ? Number(isoMatch[10]) : 0;
  if (
    year < 1 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59 ||
    tzHour > 14 ||
    tzMinute > 59 ||
    !Number.isFinite(Date.parse(obj.v))
  ) {
    throw new CrmDomainError(400, 'INVALID_CURSOR', 'Invalid updated_desc pagination cursor value');
  }
  const checkDate = new Date(0);
  checkDate.setUTCFullYear(year, month - 1, day);
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month - 1 ||
    checkDate.getUTCDate() !== day
  ) {
    throw new CrmDomainError(400, 'INVALID_CURSOR', 'Invalid updated_desc pagination cursor value');
  }
  return { sort: 'updated_desc', amountCents: null, updatedAt: obj.v, id: obj.id };
}

function resolvePipelineRbacParams(ctx: ActorContext, scope?: PipelineRbacScope) {
  const rowScope: 'all' | 'team' | 'owned' = scope?.rowScope ?? 'all';
  const isAdmin = scope?.isAdmin ?? ctx.role === 'admin';
  const actorId = (scope?.actorId ?? ctx.actorId ?? '').trim();
  const rawTeamIds = scope?.teamIds ?? ctx.teamIds ?? [];
  const uuidTeamIds = rawTeamIds.filter((id) => UUID_RE.test(id));
  const teamMemberIds = Array.from(
    new Set(
      [actorId, ...(scope?.teamMemberIds ?? rawTeamIds)].filter(
        (id) => typeof id === 'string' && id.trim().length > 0,
      ),
    ),
  );
  const canSearchCompanyName = scope?.canSearchCompanyName ?? true;
  const canSearchTitle = scope?.canSearchTitle ?? true;
  return { rowScope, isAdmin, actorId, uuidTeamIds, teamMemberIds, canSearchCompanyName, canSearchTitle };
}

function escapeSqlLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

interface RawCurrencyTotalRow {
  currency: string;
  deal_count: number | string;
  raw_cents: number | string;
  weighted_cents: number | string;
  rotting_count?: number | string;
}

function buildCurrencyTotalsSummary(rows: ReadonlyArray<RawCurrencyTotalRow>): {
  dealCount: number;
  rottingCount: number;
  rawCents: number | null;
  weightedCents: number | null;
  currency: string | null;
  totalsByCurrency: PipelineTotalsByCurrency;
} {
  const totalsByCurrency: PipelineTotalsByCurrency = {};
  let dealCount = 0;
  let rottingCount = 0;
  for (const row of rows) {
    const code = typeof row.currency === 'string' && row.currency.trim() ? row.currency.trim().toUpperCase() : 'USD';
    const count = Number(row.deal_count ?? 0);
    const raw = Number(row.raw_cents ?? 0);
    const weighted = Number(row.weighted_cents ?? 0);
    const rotting = Number(row.rotting_count ?? 0);
    dealCount += count;
    rottingCount += rotting;
    totalsByCurrency[code] = {
      dealCount: count,
      rawCents: raw,
      weightedCents: weighted,
      rottingCount: rotting,
    };
  }
  const codes = Object.keys(totalsByCurrency);
  if (codes.length === 0) {
    return { dealCount: 0, rottingCount: 0, rawCents: 0, weightedCents: 0, currency: 'USD', totalsByCurrency };
  }
  if (codes.length === 1) {
    const only = totalsByCurrency[codes[0]!]!;
    return {
      dealCount,
      rottingCount,
      rawCents: only.rawCents,
      weightedCents: only.weightedCents,
      currency: codes[0]!,
      totalsByCurrency,
    };
  }
  return { dealCount, rottingCount, rawCents: null, weightedCents: null, currency: null, totalsByCurrency };
}

function hydrateBoardDealRow(raw: Record<string, unknown>): {
  deal: Record<string, unknown>;
  cursorUpdatedAt: string;
} {
  const d = hydrateNumericCols(raw);
  if (typeof d.weighted_cents === 'string' && /^-?\d+$/.test(d.weighted_cents)) {
    d.weighted_cents = Number(d.weighted_cents);
  }
  const cursorUpdatedAt = typeof d._cursor_updated_at === 'string' ? d._cursor_updated_at : String(d.updated_at ?? '');
  delete d._cursor_updated_at;
  delete d._rn;
  return { deal: d, cursorUpdatedAt };
}

/** Turns an upsert's patch into the one to write, given the stored record. */
export type ReviseUpdate = (
  stored: Record<string, unknown>,
  patch: Record<string, unknown>,
) => Record<string, unknown>;

// Only database work belongs here. The owning transaction must finish before publication.
export type BeforeRecordCommit<T = Record<string, unknown>> = (
  client: PoolClient,
  record: T,
  previous?: Record<string, unknown>,
) => Promise<void>;

export type QuoteDeliveryStatus =
  | 'not_sent'
  | 'simulated'
  | 'queued'
  | 'provider_accepted'
  | 'delivered'
  | 'failed'
  | 'delivery_uncertain';

export interface QuoteDeliveryAttempt {
  attempted_at: string;
  provider: string;
  message_id: string | null;
  delivery_status: QuoteDeliveryStatus;
  recipient_email: string;
  buyer_room_url: string | null;
  pdf_url: string | null;
  error: string | null;
  ledger_action_id: string | null;
  ledger_receipt_id: string | null;
  event_kind?: string;
  mail_attempt_started?: boolean;
  mail_attempt_started_at?: string | null;
  from_address?: string | null;
  operation_key?: string | null;
  request_digest?: string | null;
  first_dispatched_at?: string | null;
  idempotency_expires_at?: string | null;
  supports_provider_idempotency?: boolean;
  attempt_state?: 'dispatched_unresolved' | 'cleared_definite_pre_send_failure' | 'completed';
  had_ambiguous_failure?: boolean;
  reason?: string | null;
  actor_id?: string | null;
}

function mergeFinalizedQuoteDeliveryAttempt(
  existingRaw: unknown,
  finalized: QuoteDeliveryAttempt,
): QuoteDeliveryAttempt[] {
  const existing: QuoteDeliveryAttempt[] = Array.isArray(existingRaw)
    ? (existingRaw.filter(
        (entry): entry is QuoteDeliveryAttempt => Boolean(entry && typeof entry === 'object'),
      ) as QuoteDeliveryAttempt[])
    : [];
  const last = existing.at(-1);
  const sameAction =
    !finalized.ledger_action_id ||
    !last?.ledger_action_id ||
    last.ledger_action_id === finalized.ledger_action_id;
  const isMatchingInFlight =
    Boolean(last) &&
    last!.delivery_status === 'queued' &&
    (last!.mail_attempt_started === true || last!.event_kind === 'mail_attempt_started') &&
    sameAction;

  if (isMatchingInFlight && last) {
    const hadEarlierAmbiguous = Boolean(last.had_ambiguous_failure);
    const mergedAttemptState =
      finalized.delivery_status === 'provider_accepted' ||
      finalized.delivery_status === 'delivered' ||
      finalized.delivery_status === 'simulated'
        ? 'completed'
        : hadEarlierAmbiguous
          ? 'dispatched_unresolved'
          : finalized.attempt_state === 'cleared_definite_pre_send_failure'
            ? 'cleared_definite_pre_send_failure'
            : finalized.attempt_state ?? 'dispatched_unresolved';
    const merged: QuoteDeliveryAttempt = {
      ...finalized,
      mail_attempt_started: true,
      mail_attempt_started_at: last.mail_attempt_started_at ?? last.attempted_at,
      from_address: finalized.from_address ?? last.from_address ?? null,
      operation_key: finalized.operation_key ?? last.operation_key ?? null,
      request_digest: finalized.request_digest ?? last.request_digest ?? null,
      first_dispatched_at: finalized.first_dispatched_at ?? last.first_dispatched_at ?? last.attempted_at,
      idempotency_expires_at:
        finalized.idempotency_expires_at !== undefined
          ? finalized.idempotency_expires_at
          : last.idempotency_expires_at ?? null,
      supports_provider_idempotency:
        finalized.supports_provider_idempotency !== undefined
          ? finalized.supports_provider_idempotency
          : last.supports_provider_idempotency,
      attempt_state: mergedAttemptState,
      ...(mergedAttemptState === 'dispatched_unresolved' || hadEarlierAmbiguous
        ? { had_ambiguous_failure: true }
        : {}),
    };
    return [...existing.slice(0, -1), merged];
  }
  return [...existing, finalized];
}

function parseCommittedChunkIndices(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<number>();
  for (const val of raw) {
    const idx =
      typeof val === 'number'
        ? val
        : typeof val === 'string' && /^\d+$/.test(val.trim())
          ? Number(val.trim())
          : NaN;
    if (Number.isInteger(idx) && idx >= 0) {
      out.add(idx);
    }
  }
  return [...out].sort((a, b) => a - b);
}

export interface QuoteLineItemRow {
  id: string;
  quote_id: string;
  name: string;
  sku: string | null;
  quantity: number;
  unit_price_cents: number;
  discount_bps: number;
  line_total_cents: number;
  billing_interval: string;
}

export async function resolvePipelineWonStageSlug(
  client: PoolClient,
  pipelineSlug: string | null | undefined,
): Promise<string> {
  const normalizedSlug = pipelineSlug?.trim() || null;
  const res = await client.query<{ slug: string }>(
    `SELECT s.slug
     FROM public.crm_pipeline_stages s
     JOIN public.crm_pipelines p
       ON p.org_id = s.org_id AND p.id = s.pipeline_id
     WHERE s.stage_category = 'won'
       AND (($1::text IS NOT NULL AND p.slug = $1) OR p.archived_at IS NULL)
     ORDER BY
       CASE WHEN $1::text IS NOT NULL AND p.slug = $1 THEN 0 ELSE 1 END ASC,
       ${canonicalDefaultPipelineOrderSql('p')},
       s.position ASC,
       s.id ASC
     LIMIT 1`,
    [normalizedSlug],
  );
  return res.rows[0]?.slug ?? 'closed_won';
}

export class CrmDomainError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'CrmDomainError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function personConsent(value: unknown, previous?: unknown): 'granted' | 'withdrawn' | 'unknown' {
  if (value === 'granted' || value === 'withdrawn') return value;
  if (value != null && value !== 'unknown') {
    throw new CrmDomainError(422, 'INVALID_CONSENT_STATE', 'Expected granted, withdrawn or unknown');
  }
  return previous === 'granted' || previous === 'withdrawn' ? previous : 'unknown';
}

function mergeImportFields(
  previous: Record<string, unknown> | undefined,
  row: Record<string, unknown>,
  isPersonEmail: boolean,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...previous, ...row };
  if (previous?.custom_fields !== undefined || row.custom_fields !== undefined) {
    merged.custom_fields = {
      ...asPlainJsonObject(previous?.custom_fields),
      ...asPlainJsonObject(row.custom_fields),
    };
  }
  if (isPersonEmail && previous) {
    if (previous.consent_state === 'withdrawn' || row.consent_state === 'withdrawn') {
      merged.consent_state = 'withdrawn';
    } else if (row.consent_state == null || row.consent_state === 'unknown') {
      merged.consent_state = previous.consent_state;
    }
    const prevIds = extractPersonEmailIdentities({
      primary_email_norm: previous.primary_email_norm ?? previous.email,
      emails_json: previous.emails_json,
      custom_fields: previous.custom_fields,
    });
    const nextIds = extractPersonEmailIdentities({
      primary_email_norm: row.primary_email_norm ?? row.email,
      emails_json: row.emails_json,
      custom_fields: row.custom_fields,
    });
    const primaryNorm = nextIds.primaryEmail ?? prevIds.primaryEmail;
    const unionAll: string[] = [];
    const seen = new Set<string>();
    const pushEmail = (e: string | null | undefined) => {
      if (e && !seen.has(e)) {
        seen.add(e);
        unionAll.push(e);
      }
    };
    pushEmail(primaryNorm);
    for (const e of prevIds.allEmails) pushEmail(e);
    for (const e of nextIds.allEmails) pushEmail(e);
    const unionSecondary = unionAll.filter((e) => e !== primaryNorm);
    if (unionSecondary.length > 0 || previous.emails_json !== undefined || row.emails_json !== undefined) {
      merged.emails_json = unionAll;
    }
    if (unionSecondary.length > 0) {
      merged.custom_fields = {
        ...asPlainJsonObject(merged.custom_fields),
        secondary_emails: unionSecondary,
      };
    }
  }
  const mergedMoneyMeta = mergeCsvRowMoneyMeta(getCsvRowMoneyMeta(previous), getCsvRowMoneyMeta(row));
  if (mergedMoneyMeta) {
    setCsvRowMoneyMeta(merged, mergedMoneyMeta);
  }
  return merged;
}

function reconcileCsvMoneyForRecord(
  objectSlug: 'company' | 'deal',
  data: Record<string, unknown>,
  existing: { currency: string; amount_cents?: unknown; arr_cents?: unknown } | null,
): Record<string, unknown> {
  const meta = getCsvRowMoneyMeta(data);
  const incomingCurrency =
    typeof data.currency === 'string' && data.currency.trim() ? requireValidCurrency(data.currency) : null;
  const amountField = objectSlug === 'deal' ? 'amount_cents' : 'arr_cents';
  const hasAmount =
    (data[amountField] !== undefined && data[amountField] !== null && data[amountField] !== '') ||
    Boolean(meta?.fields[`top:${amountField}`]);

  if (existing !== null) {
    const existingCurrency = String(existing.currency ?? 'USD').trim().toUpperCase();
    const existingMinorRaw = objectSlug === 'deal' ? existing.amount_cents : existing.arr_cents;
    const existingMinor =
      existingMinorRaw !== null && existingMinorRaw !== undefined && existingMinorRaw !== ''
        ? Number(existingMinorRaw)
        : 0;
    if (!hasAmount && incomingCurrency && incomingCurrency !== existingCurrency && Number.isFinite(existingMinor) && existingMinor > 0) {
      throw new CrmDomainError(
        422,
        'CURRENCY_CHANGE_REQUIRES_AMOUNT',
        `Changing ${objectSlug} currency from ${existingCurrency} to ${incomingCurrency} requires an explicit amount (existing ${amountField}=${existingMinor})`,
      );
    }
  }

  if (!meta || Object.keys(meta.fields).length === 0) {
    return data;
  }

  const targetCurrency =
    existing !== null
      ? (incomingCurrency ?? String(existing.currency ?? 'USD').trim().toUpperCase())
      : (incomingCurrency ?? undefined);
  const out: Record<string, unknown> = { ...data };
  let nextCustomFields: Record<string, unknown> | null = null;

  for (const fieldMeta of Object.values(meta.fields)) {
    const reparsed = parseCanonicalMoney({
      rawAmount: fieldMeta.rawText,
      rawCurrency: targetCurrency,
      alreadyMinorUnits: fieldMeta.alreadyMinorUnits,
    });
    if (!reparsed.ok || reparsed.minorUnits === undefined) {
      throw new CrmDomainError(
        422,
        reparsed.errorCode ?? fieldMeta.deferredError?.code ?? 'INVALID_AMOUNT',
        reparsed.error ?? reparsed.warning ?? fieldMeta.deferredError?.message ?? `Invalid monetary value "${fieldMeta.rawText}"`,
      );
    }
    if (fieldMeta.location === 'top') {
      out[fieldMeta.fieldKey] = reparsed.minorUnits;
    } else {
      if (!nextCustomFields) {
        nextCustomFields = asPlainJsonObject(out.custom_fields);
      }
      nextCustomFields[fieldMeta.fieldKey] = reparsed.minorUnits;
    }
    if (!incomingCurrency && existing === null && reparsed.currency && !out.currency) {
      out.currency = reparsed.currency;
    }
  }

  if (nextCustomFields) {
    out.custom_fields = nextCustomFields;
  }
  return out;
}

const RECOGNIZED_ORIGIN_BUCKETS = new Set<string>(gtmOriginBucketSchema.options);

const RECOGNIZED_ORIGIN_BUCKETS_SQL = `ARRAY[${[...RECOGNIZED_ORIGIN_BUCKETS].map((b) => `'${b}'`).join(', ')}]`;

const MAX_CAPTURE_HISTORY = 12;

interface CaptureHistoryEntry {
  bucket: string;
  event?: string;
  signal_score?: number;
  captured_at?: string;
  source_url?: string;
  [key: string]: unknown;
}

function asPlainJsonObject(val: unknown): Record<string, unknown> {
  return val && typeof val === 'object' && !Array.isArray(val) ? { ...(val as Record<string, unknown>) } : {};
}

function asCaptureHistoryEntries(raw: unknown): CaptureHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is CaptureHistoryEntry =>
      Boolean(item) &&
      typeof item === 'object' &&
      !Array.isArray(item) &&
      typeof (item as Record<string, unknown>).bucket === 'string',
  );
}

function captureEntrySignature(entry: CaptureHistoryEntry): string {
  const bucket = String(entry.bucket ?? '').trim().toLowerCase();
  const event = typeof entry.event === 'string' ? entry.event.trim() : '';
  const capturedAt = typeof entry.captured_at === 'string' ? entry.captured_at.trim() : '';
  const sourceUrl = typeof entry.source_url === 'string' ? entry.source_url.trim() : '';
  return JSON.stringify([bucket, event, capturedAt, sourceUrl]);
}

function parseIsoTimestampMs(raw: unknown): number | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : null;
}

function asNonNegativeInt(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : null;
}

/**
 * Monotonically merges `nextCfRaw` onto the locked current row's `lockedCfRaw`:
 * - Keeps recognized first-touch `origin_bucket`, `origin_captured_at`, and `first_seen_at` immutable.
 * - Unions `capture_history` entries without losing concurrently committed events or duplicating existing ones.
 * - Keeps `capture_event_count`, `distinct_bucket_count`, `last_seen_at`, and `latest_capture_bucket`
 *   monotonically non-regressing against stale writers.
 */
export function preserveImmutableOriginInCustomFields(
  lockedCfRaw: unknown,
  nextCfRaw: unknown,
): Record<string, unknown> {
  const lockedCf = asPlainJsonObject(lockedCfRaw);
  const nextCf = asPlainJsonObject(nextCfRaw);

  const lockedOriginRaw =
    typeof lockedCf.origin_bucket === 'string' ? lockedCf.origin_bucket.trim().toLowerCase() : '';
  const hasLockedOrigin = lockedOriginRaw.length > 0 && RECOGNIZED_ORIGIN_BUCKETS.has(lockedOriginRaw);

  const lockedHistory = asCaptureHistoryEntries(lockedCf.capture_history);
  const incomingHistory = asCaptureHistoryEntries(nextCf.capture_history);
  const lockedCount = asNonNegativeInt(lockedCf.capture_event_count);
  const incomingCount = asNonNegativeInt(nextCf.capture_event_count);
  const lockedDistinct = asNonNegativeInt(lockedCf.distinct_bucket_count);
  const incomingDistinct = asNonNegativeInt(nextCf.distinct_bucket_count);

  const hasAttributionState =
    hasLockedOrigin ||
    lockedHistory.length > 0 ||
    (lockedCount !== null && lockedCount > 0) ||
    (lockedDistinct !== null && lockedDistinct > 0);

  if (!hasAttributionState) {
    return nextCf;
  }

  const preserved: Record<string, unknown> = { ...nextCf };
  const effectiveOrigin = hasLockedOrigin
    ? lockedOriginRaw
    : typeof nextCf.origin_bucket === 'string' &&
        RECOGNIZED_ORIGIN_BUCKETS.has(nextCf.origin_bucket.trim().toLowerCase())
      ? nextCf.origin_bucket.trim().toLowerCase()
      : null;

  if (hasLockedOrigin) {
    preserved.origin_bucket = lockedOriginRaw;
    if (typeof lockedCf.origin_captured_at === 'string' && lockedCf.origin_captured_at.trim()) {
      preserved.origin_captured_at = lockedCf.origin_captured_at.trim();
    }
  }
  if (typeof lockedCf.first_seen_at === 'string' && lockedCf.first_seen_at.trim()) {
    preserved.first_seen_at = lockedCf.first_seen_at.trim();
  }

  const lockedSigCounts = new Map<string, number>();
  const tagged: Array<{ entry: CaptureHistoryEntry; tsMs: number; sourceOrder: number; idx: number }> = [];
  let minLockedTsMs: number | null = null;

  for (let i = 0; i < lockedHistory.length; i += 1) {
    const entry = lockedHistory[i]!;
    const sig = captureEntrySignature(entry);
    lockedSigCounts.set(sig, (lockedSigCounts.get(sig) ?? 0) + 1);
    const tsMs = parseIsoTimestampMs(entry.captured_at) ?? i;
    if (minLockedTsMs === null || tsMs < minLockedTsMs) minLockedTsMs = tsMs;
    tagged.push({ entry, tsMs, sourceOrder: 0, idx: i });
  }

  const incomingSigSeen = new Map<string, number>();
  let genuinelyNewEntries = 0;
  for (let i = 0; i < incomingHistory.length; i += 1) {
    const entry = incomingHistory[i]!;
    const sig = captureEntrySignature(entry);
    const occ = (incomingSigSeen.get(sig) ?? 0) + 1;
    incomingSigSeen.set(sig, occ);
    if (occ <= (lockedSigCounts.get(sig) ?? 0)) {
      continue;
    }
    const tsMs = parseIsoTimestampMs(entry.captured_at);
    if (
      lockedHistory.length >= MAX_CAPTURE_HISTORY &&
      minLockedTsMs !== null &&
      tsMs !== null &&
      tsMs < minLockedTsMs
    ) {
      continue;
    }
    genuinelyNewEntries += 1;
    tagged.push({
      entry,
      tsMs: tsMs ?? Number.MAX_SAFE_INTEGER - (incomingHistory.length - i),
      sourceOrder: 1,
      idx: i,
    });
  }

  if (tagged.length > 0) {
    tagged.sort((a, b) => a.tsMs - b.tsMs || a.sourceOrder - b.sourceOrder || a.idx - b.idx);
    const mergedHistory = tagged.slice(-MAX_CAPTURE_HISTORY).map((t) => t.entry);
    preserved.capture_history = mergedHistory;

    const baseLockedCount = Math.max(lockedCount ?? 0, lockedHistory.length);
    preserved.capture_event_count = Math.max(
      baseLockedCount + genuinelyNewEntries,
      incomingCount ?? 0,
      mergedHistory.length,
    );

    const distinctBuckets = new Set<string>();
    if (effectiveOrigin) distinctBuckets.add(effectiveOrigin);
    for (const h of mergedHistory) {
      const b = h.bucket.trim().toLowerCase();
      if (b) distinctBuckets.add(b);
    }
    preserved.distinct_bucket_count = Math.max(
      lockedDistinct ?? 0,
      incomingDistinct ?? 0,
      distinctBuckets.size,
    );

    const lockedLastSeenMs = parseIsoTimestampMs(lockedCf.last_seen_at);
    const incomingLastSeenMs = parseIsoTimestampMs(nextCf.last_seen_at);
    const lockedIsAhead =
      (lockedLastSeenMs !== null && (incomingLastSeenMs === null || lockedLastSeenMs > incomingLastSeenMs)) ||
      (genuinelyNewEntries === 0 &&
        (lockedHistory.length > incomingHistory.length ||
          (lockedCount !== null && (incomingCount === null || lockedCount > incomingCount))));

    if (lockedIsAhead) {
      if (typeof lockedCf.last_seen_at === 'string' && lockedCf.last_seen_at.trim()) {
        preserved.last_seen_at = lockedCf.last_seen_at.trim();
      }
      if (typeof lockedCf.latest_capture_bucket === 'string' && lockedCf.latest_capture_bucket.trim()) {
        preserved.latest_capture_bucket = lockedCf.latest_capture_bucket.trim();
      }
    } else if (!('latest_capture_bucket' in nextCf)) {
      const latestBucket = mergedHistory[mergedHistory.length - 1]?.bucket;
      if (latestBucket) preserved.latest_capture_bucket = latestBucket;
    }
    if (!('last_seen_at' in preserved) && typeof lockedCf.last_seen_at === 'string' && lockedCf.last_seen_at.trim()) {
      preserved.last_seen_at = lockedCf.last_seen_at.trim();
    }
  } else {
    if (lockedCount !== null || incomingCount !== null) {
      preserved.capture_event_count = Math.max(lockedCount ?? 0, incomingCount ?? 0);
    }
    if (lockedDistinct !== null || incomingDistinct !== null) {
      preserved.distinct_bucket_count = Math.max(lockedDistinct ?? 0, incomingDistinct ?? 0);
    }
    const lockedLastSeenMs = parseIsoTimestampMs(lockedCf.last_seen_at);
    const incomingLastSeenMs = parseIsoTimestampMs(nextCf.last_seen_at);
    if (lockedLastSeenMs !== null && (incomingLastSeenMs === null || lockedLastSeenMs > incomingLastSeenMs)) {
      preserved.last_seen_at = String(lockedCf.last_seen_at).trim();
      if (typeof lockedCf.latest_capture_bucket === 'string' && lockedCf.latest_capture_bucket.trim()) {
        preserved.latest_capture_bucket = lockedCf.latest_capture_bucket.trim();
      }
    }
  }

  return preserved;
}

/**
 * Merges incoming standard-object `custom_fields` patch keys into `existingCfRaw`
 * (deleting a key only when its incoming patch value is explicitly `null` or `undefined`),
 * while monotonically preserving immutable first-touch origin & capture attribution keys.
 */
function mergeCustomFieldsPatch(
  existingCfRaw: unknown,
  patchCfRaw: unknown,
): Record<string, unknown> {
  const existingCf = asPlainJsonObject(existingCfRaw);
  const patchCf = asPlainJsonObject(patchCfRaw);
  const merged: Record<string, unknown> = { ...existingCf };
  for (const [key, value] of Object.entries(patchCf)) {
    if (value === null || value === undefined) {
      delete merged[key];
    } else {
      merged[key] = value;
    }
  }
  return preserveImmutableOriginInCustomFields(existingCf, merged);
}

function buildImmutableOriginOverlaySql(existingColExpr: string, nextColExpr: string): string {
  const cur = `COALESCE(${existingColExpr}, '{}'::jsonb)`;
  return `CASE
           WHEN jsonb_typeof(${cur}->'origin_bucket') = 'string'
            AND lower(btrim(${cur}->>'origin_bucket')) = ANY (${RECOGNIZED_ORIGIN_BUCKETS_SQL})
           THEN jsonb_strip_nulls(jsonb_build_object(
             'origin_bucket', to_jsonb(lower(btrim(${cur}->>'origin_bucket'))),
             'origin_captured_at', CASE
               WHEN jsonb_typeof(${cur}->'origin_captured_at') = 'string'
                AND btrim(${cur}->>'origin_captured_at') <> ''
               THEN to_jsonb(btrim(${cur}->>'origin_captured_at'))
               ELSE NULL
             END,
             'first_seen_at', CASE
               WHEN jsonb_typeof(${cur}->'first_seen_at') = 'string'
                AND btrim(${cur}->>'first_seen_at') <> ''
               THEN to_jsonb(btrim(${cur}->>'first_seen_at'))
               ELSE NULL
             END,
             'capture_history', CASE
               WHEN jsonb_typeof(${cur}->'capture_history') = 'array'
                AND (
                  NOT (${nextColExpr} ? 'capture_history')
                  OR jsonb_typeof(${nextColExpr}->'capture_history') <> 'array'
                  OR jsonb_array_length(${nextColExpr}->'capture_history') < jsonb_array_length(${cur}->'capture_history')
                )
               THEN ${cur}->'capture_history'
               ELSE NULL
             END,
             'capture_event_count', CASE
               WHEN jsonb_typeof(${cur}->'capture_event_count') = 'number'
                AND (
                  NOT (${nextColExpr} ? 'capture_event_count')
                  OR jsonb_typeof(${nextColExpr}->'capture_event_count') <> 'number'
                  OR ((${nextColExpr}->>'capture_event_count')::numeric < (${cur}->>'capture_event_count')::numeric)
                )
               THEN ${cur}->'capture_event_count'
               ELSE NULL
             END,
             'distinct_bucket_count', CASE
               WHEN jsonb_typeof(${cur}->'distinct_bucket_count') = 'number'
                AND (
                  NOT (${nextColExpr} ? 'distinct_bucket_count')
                  OR jsonb_typeof(${nextColExpr}->'distinct_bucket_count') <> 'number'
                  OR ((${nextColExpr}->>'distinct_bucket_count')::numeric < (${cur}->>'distinct_bucket_count')::numeric)
                )
               THEN ${cur}->'distinct_bucket_count'
               ELSE NULL
             END,
             'last_seen_at', CASE
               WHEN jsonb_typeof(${cur}->'last_seen_at') = 'string'
                AND btrim(${cur}->>'last_seen_at') <> ''
                AND NOT (${nextColExpr} ? 'last_seen_at')
               THEN to_jsonb(btrim(${cur}->>'last_seen_at'))
               ELSE NULL
             END,
             'latest_capture_bucket', CASE
               WHEN jsonb_typeof(${cur}->'latest_capture_bucket') = 'string'
                AND btrim(${cur}->>'latest_capture_bucket') <> ''
                AND NOT (${nextColExpr} ? 'latest_capture_bucket')
               THEN to_jsonb(btrim(${cur}->>'latest_capture_bucket'))
               ELSE NULL
             END
           ))
           ELSE '{}'::jsonb
         END`;
}

function buildImmutableCustomFieldsUpdateSql(paramRef: string): string {
  return `CASE
    WHEN ${paramRef}::jsonb IS NULL THEN custom_fields
    ELSE (
      ${paramRef}::jsonb
      || ${buildImmutableOriginOverlaySql('custom_fields', `${paramRef}::jsonb`)}
    )
  END`;
}

function buildImmutableCustomFieldsMergeSql(tableName: string): string {
  const existingCol = `${tableName}.custom_fields`;
  const mergedExpr = `(COALESCE(${existingCol}, '{}'::jsonb) || COALESCE(EXCLUDED.custom_fields, '{}'::jsonb))`;
  return `(${mergedExpr} || ${buildImmutableOriginOverlaySql(existingCol, mergedExpr)})`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// PostgreSQL bigint cents need a decimal string when a JSON number would lose precision.
function exactCents(value: unknown): number | string {
  const cents = Number(value);
  if (typeof value === 'string' && !Number.isSafeInteger(cents) && /^[+-]?\d+$/.test(value.trim())) {
    return BigInt(value).toString();
  }
  return cents;
}

function hydrateNumericCols(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const key of ['amount_cents', 'arr_cents', 'total_cents', 'unit_price_cents', 'line_total_cents', 'probability_bps', 'discount_bps', 'relationship_score', 'version_num']) {
    const val = out[key];
    if (typeof val !== 'string') continue;
    if ((key === 'amount_cents' || key === 'arr_cents') && /^[+-]?\d+$/.test(val.trim())) {
      out[key] = exactCents(val);
    } else if (/^-?\d+$/.test(val)) {
      out[key] = Number(val);
    }
  }
  return out;
}

function computeFieldDiff(
  before: Record<string, unknown> | null,
  after: Record<string, unknown>,
): Record<string, { before: unknown; after: unknown }> {
  const diff: Record<string, { before: unknown; after: unknown }> = {};
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after)]);
  for (const k of keys) {
    if (k === 'updated_at' || k === 'created_at') continue;
    const bVal = before ? before[k] : undefined;
    const aVal = after[k];
    if (JSON.stringify(bVal) !== JSON.stringify(aVal)) {
      diff[k] = { before: bVal ?? null, after: aVal ?? null };
    }
  }
  return diff;
}

async function appendAuditEvent(
  client: PoolClient,
  ctx: ActorContext,
  objectSlug: string,
  recordId: string,
  action: string,
  fieldChanges: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `INSERT INTO public.crm_audit_events
      (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
    [
      ctx.orgId,
      objectSlug,
      recordId,
      action,
      ctx.sourceKind,
      ctx.actorKind,
      ctx.actorId,
      ctx.ledgerReceiptId ?? null,
      JSON.stringify(fieldChanges),
    ],
  );
}

export async function syncCustomFieldIndexes(
  client: PoolClient,
  orgId: string,
  meta: LoadedObjectMeta,
  recordId: string,
  values: Record<string, unknown>,
): Promise<void> {
  if (meta.kind !== 'custom' || !meta.objectId) return;

  const fieldIds: string[] = [];
  const valTexts: (string | null)[] = [];
  const valNums: (number | null)[] = [];
  const valTs: (string | null)[] = [];
  const valBools: (boolean | null)[] = [];
  const valUuids: (string | null)[] = [];
  const uniqueFieldIdsToDelete: string[] = [];
  const uniqueFieldIdsToInsert: string[] = [];
  const uniqueNormValuesToInsert: string[] = [];

  for (const field of meta.customFieldsBySlug.values()) {
    const raw = values[field.slug];
    if (field.isIndexed) {
      fieldIds.push(field.id);
      if (raw === undefined || raw === null || raw === '') {
        valTexts.push(null);
        valNums.push(null);
        valTs.push(null);
        valBools.push(null);
        valUuids.push(null);
      } else if (['text', 'select', 'email', 'phone', 'url'].includes(field.fieldType)) {
        valTexts.push(String(raw));
        valNums.push(null);
        valTs.push(null);
        valBools.push(null);
        valUuids.push(null);
      } else if (['number', 'money'].includes(field.fieldType)) {
        valTexts.push(null);
        valNums.push(Number(raw));
        valTs.push(null);
        valBools.push(null);
        valUuids.push(null);
      } else if (['date', 'timestamptz'].includes(field.fieldType)) {
        valTexts.push(null);
        valNums.push(null);
        valTs.push(String(raw));
        valBools.push(null);
        valUuids.push(null);
      } else if (field.fieldType === 'boolean') {
        valTexts.push(null);
        valNums.push(null);
        valTs.push(null);
        valBools.push(Boolean(raw));
        valUuids.push(null);
      } else if (field.fieldType === 'uuid') {
        valTexts.push(null);
        valNums.push(null);
        valTs.push(null);
        valBools.push(null);
        valUuids.push(String(raw));
      } else {
        valTexts.push(String(raw));
        valNums.push(null);
        valTs.push(null);
        valBools.push(null);
        valUuids.push(null);
      }
    }

    if (field.isUnique) {
      uniqueFieldIdsToDelete.push(field.id);
      if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
        uniqueFieldIdsToInsert.push(field.id);
        uniqueNormValuesToInsert.push(String(raw).trim().toLowerCase());
      }
    }
  }

  if (uniqueFieldIdsToDelete.length > 0) {
    await client.query(
      `DELETE FROM public.crm_field_unique
       WHERE org_id = $1 AND object_id = $2 AND record_id = $3 AND field_id = ANY($4::uuid[])`,
      [orgId, meta.objectId, recordId, uniqueFieldIdsToDelete],
    );
  }
  if (uniqueFieldIdsToInsert.length > 0) {
    await client.query(
      `INSERT INTO public.crm_field_unique (org_id, object_id, field_id, norm_value, record_id)
       SELECT $1, $2, u.field_id, u.norm_value, $3
       FROM unnest($4::uuid[], $5::text[]) AS u(field_id, norm_value)`,
      [orgId, meta.objectId, recordId, uniqueFieldIdsToInsert, uniqueNormValuesToInsert],
    );
  }

  if (fieldIds.length > 0) {
    await client.query(
      `INSERT INTO public.crm_field_index (org_id, object_id, field_id, record_id, val_text, val_num, val_ts, val_bool, val_uuid)
       SELECT $1, $2, u.field_id, $3, u.val_text, u.val_num, u.val_ts, u.val_bool, u.val_uuid
       FROM unnest($4::uuid[], $5::text[], $6::numeric[], $7::timestamptz[], $8::boolean[], $9::uuid[])
         AS u(field_id, val_text, val_num, val_ts, val_bool, val_uuid)
       ON CONFLICT (org_id, object_id, field_id, record_id)
       DO UPDATE SET
         val_text = EXCLUDED.val_text,
         val_num  = EXCLUDED.val_num,
         val_ts   = EXCLUDED.val_ts,
         val_bool = EXCLUDED.val_bool,
         val_uuid = EXCLUDED.val_uuid`,
      [orgId, meta.objectId, recordId, fieldIds, valTexts, valNums, valTs, valBools, valUuids],
    );
  }
}

async function enforceValidationAndStageGate(
  client: PoolClient,
  meta: LoadedObjectMeta,
  candidateRecord: Record<string, unknown>,
  opts: {
    recordId?: string | null;
    pipelineSlug?: string;
    targetStageSlug?: string;
    stageChanged?: boolean;
    creatingDeal?: boolean;
    statusBecomingWon?: boolean;
    hasApprovalWarrant?: boolean;
    isAgent?: boolean;
  } = {},
): Promise<{ requiresApproval: boolean }> {
  const reqFields = [...meta.customFieldsBySlug.values()]
    .filter((f) => f.isRequired)
    .map((f) => f.slug);
  const needsStageLookup = Boolean(
    meta.slug === 'deal' &&
      opts.pipelineSlug &&
      opts.targetStageSlug &&
      (opts.stageChanged || opts.creatingDeal || opts.statusBecomingWon),
  );
  const needsObjectValidation = reqFields.length > 0 || meta.validationRules.length > 0;

  if (!needsObjectValidation && !needsStageLookup) {
    return { requiresApproval: false };
  }

  const stageGates: StageGateSpec[] = [];
  let targetStageCategory: string | null = null;
  let effectiveWonTransition = Boolean(opts.statusBecomingWon);

  if (needsStageLookup) {
    const pipRes = await client.query<{
      archived_at: string | null;
      stage_slug: string | null;
      stage_gate_json: StageGateSpec | null;
      stage_category: string | null;
    }>(
      `SELECT p.archived_at, s.slug AS stage_slug, s.stage_gate_json, s.stage_category
       FROM public.crm_pipelines p
       LEFT JOIN public.crm_pipeline_stages s
         ON s.org_id = p.org_id
        AND s.pipeline_id = p.id
        AND (s.slug = $2 OR ($3::boolean AND s.stage_category = 'won'))
       WHERE p.slug = $1
       ORDER BY s.position ASC`,
      [opts.pipelineSlug, opts.targetStageSlug, Boolean(opts.statusBecomingWon)],
    );
    const firstRow = pipRes.rows[0];
    if (firstRow?.archived_at) {
      throw new CrmDomainError(
        409,
        'PIPELINE_ARCHIVED',
        `Cannot move deal into archived pipeline '${opts.pipelineSlug}'`,
      );
    }

    const targetRow = pipRes.rows.find((r) => r.stage_slug === opts.targetStageSlug);
    const wonRow = pipRes.rows.find((r) => r.stage_category === 'won');
    targetStageCategory = targetRow?.stage_category ?? null;
    if (targetStageCategory === 'won') effectiveWonTransition = true;

    const pushGate = (gate: StageGateSpec | null | undefined) => {
      if (gate && Object.keys(gate).length > 0) stageGates.push(gate);
    };

    if (opts.stageChanged) {
      pushGate(targetRow?.stage_gate_json);
      if (opts.statusBecomingWon && targetStageCategory !== 'won') {
        pushGate(wonRow?.stage_gate_json);
      }
    } else if (opts.creatingDeal) {
      const targetRequiresApproval = Boolean(targetRow?.stage_gate_json?.requires_approval);
      const isDirectGatedOrWon =
        targetRequiresApproval || targetStageCategory === 'won' || Boolean(opts.statusBecomingWon);
      if (isDirectGatedOrWon) {
        pushGate(targetRow?.stage_gate_json);
        if (opts.statusBecomingWon && targetStageCategory !== 'won') {
          pushGate(wonRow?.stage_gate_json);
        }
      }
    } else if (opts.statusBecomingWon) {
      const wonGateRow = targetStageCategory === 'won' ? targetRow : wonRow;
      pushGate(wonGateRow?.stage_gate_json);
    }
  }

  const agentWonRequiresApproval = Boolean(opts.isAgent && effectiveWonTransition);
  if (!needsObjectValidation && stageGates.length === 0 && !agentWonRequiresApproval) {
    return { requiresApproval: false };
  }

  const kernel = await initKernel();
  const linkRoles: string[] = [];
  const rulesNeedLinks =
    stageGates.some(
      (g) => (g.required_link_roles?.length ?? 0) > 0 || (g.rules ?? []).some((r) => r.expr.includes('link')),
    ) || meta.validationRules.some((r) => r.expr.includes('link'));

  if (opts.recordId && rulesNeedLinks) {
    const lr = await client.query<{ role: string }>(
      `SELECT DISTINCT role FROM public.crm_record_links
       WHERE source_object_slug = $1 AND source_record_id = $2 AND role IS NOT NULL`,
      [meta.slug, opts.recordId],
    );
    for (const row of lr.rows) linkRoles.push(row.role);
  }

  const evalRecord =
    candidateRecord.custom_fields &&
    typeof candidateRecord.custom_fields === 'object' &&
    !Array.isArray(candidateRecord.custom_fields)
      ? { ...(candidateRecord.custom_fields as Record<string, unknown>), ...candidateRecord }
      : candidateRecord;

  const allViolations: GateViolation[] = [];
  let requiresApproval = false;

  if (needsObjectValidation) {
    const res = kernel.evaluateStageGate(
      {
        required_fields: reqFields,
        required_link_roles: [],
        rules: meta.validationRules,
        requires_approval: false,
      },
      evalRecord,
      linkRoles,
    );
    allViolations.push(...res.violations);
  }

  for (const gate of stageGates) {
    const gateRes = kernel.evaluateStageGate(gate, evalRecord, linkRoles);
    allViolations.push(...gateRes.violations);
    if (gateRes.requires_approval) requiresApproval = true;
  }
  if (agentWonRequiresApproval) {
    requiresApproval = true;
  }

  if (allViolations.length > 0) {
    throw new CrmDomainError(
      422,
      'VALIDATION_OR_STAGE_GATE_FAILED',
      allViolations.map((v) => v.message).join('; '),
      { violations: allViolations },
    );
  }

  if (requiresApproval && !opts.hasApprovalWarrant) {
    throw new CrmDomainError(
      403,
      'APPROVAL_REQUIRED',
      `Transition into stage '${opts.targetStageSlug}' requires a verified Action Ledger approval warrant`,
      { stage_slug: opts.targetStageSlug, requires_approval: true },
    );
  }

  return { requiresApproval };
}

const METADATA_CACHE_TTL_MS = 15_000;
const METADATA_CACHE_MAX_ORGS = 500;

export class CrmRepository {
  readonly pool: Pool;
  private readonly metadataCache = new Map<
    string,
    {
      expiresAt: number;
      value: {
        objects: Array<Record<string, unknown>>;
        relations: Array<Record<string, unknown>>;
        pipelines: Array<Record<string, unknown>>;
        views: Array<Record<string, unknown>>;
        lists: Array<Record<string, unknown>>;
        teams: Array<Record<string, unknown>>;
      };
    }
  >();

  constructor(pool: Pool) {
    this.pool = pool;
  }

  private readonly shellSummaryCache = new Map<
    string,
    {
      value: {
        pendingDecisionsCount: number;
        customObjects: Array<{ slug: string; pluralName: string }>;
        notifications: Array<Record<string, unknown>>;
        unreadNotificationsCount: number;
      };
      expiresAt: number;
    }
  >();

  invalidateOrgCache(orgId: string): void {
    this.metadataCache.delete(orgId);
    const prefix = `${orgId}:`;
    for (const key of this.shellSummaryCache.keys()) {
      if (key.startsWith(prefix)) this.shellSummaryCache.delete(key);
    }
    invalidateOrgSchemaMeta(orgId);
  }

  async getLatestConfig(orgId: string): Promise<{ revision: string; content_sha256: string; pack: CrmConfigPack } | null> {
    const res = await withOrgReadQuery<{
      revision: string;
      content_sha256: string;
      snapshot_json: CrmConfigPack;
    }>(
      this.pool,
      orgId,
      `SELECT revision, content_sha256, snapshot_json
       FROM public.crm_config_revisions
       ORDER BY applied_at DESC, id DESC
       LIMIT 1`,
    );
    const row = res.rows[0];
    return row
      ? { revision: row.revision, content_sha256: row.content_sha256, pack: row.snapshot_json }
      : null;
  }

  async applyConfigPack(
    ctx: ActorContext,
    rawPack: unknown,
    opts: {
      dryRun?: boolean;
      prune?: boolean;
      expectedRevision?: string | null;
      expectedPlanHash?: string | null;
    } = {},
  ): Promise<{ applied: boolean; plan: ConfigPlan; revision: string | null }> {
    const dryRun = opts.dryRun ?? true;
    const prune = opts.prune ?? false;

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const curRes = await client.query<{
        revision: string;
        snapshot_json: CrmConfigPack;
      }>(
        `SELECT revision, snapshot_json FROM public.crm_config_revisions ORDER BY applied_at DESC, id DESC LIMIT 1`,
      );
      const current = curRes.rows[0] ?? null;

      if (opts.expectedRevision !== undefined && (current?.revision ?? null) !== opts.expectedRevision) {
        throw new CrmDomainError(
          409,
          'REVISION_CONFLICT',
          `Expected revision '${opts.expectedRevision}', but current revision is '${current?.revision ?? 'null'}'`,
        );
      }

      const planned = await planConfigApply(current?.snapshot_json ?? null, rawPack, {
        prune,
        dryRun,
        currentRevision: current?.revision ?? null,
      });
      if (!planned.ok) {
        throw new CrmDomainError(422, 'INVALID_CONFIG_PACK', 'Config pack validation failed', {
          errors: planned.errors,
        });
      }

      if (opts.expectedPlanHash && opts.expectedPlanHash !== planned.plan.plan_hash) {
        throw new CrmDomainError(
          409,
          'PLAN_HASH_MISMATCH',
          `Expected plan_hash '${opts.expectedPlanHash}', computed '${planned.plan.plan_hash}'`,
        );
      }

      if (dryRun) {
        return { applied: false, plan: planned.plan, revision: current?.revision ?? null };
      }

      const { resources } = planned.pack;
      const dedupeLastWriteWins = <T>(items: ReadonlyArray<T>, keyOf: (item: T) => string): T[] => {
        const byKey = new Map<string, T>();
        for (const item of items) byKey.set(keyOf(item), item);
        return [...byKey.values()];
      };

      // 1. Upsert objects & fields (deduped last-write-wins before UNNEST to prevent SQLSTATE 21000)
      const dedupedObjects = dedupeLastWriteWins(resources.objects, (o) => o.slug);
      const objectIdBySlug = new Map<string, string>();
      if (dedupedObjects.length > 0) {
        const objRes = await client.query<{ id: string; slug: string }>(
          `INSERT INTO public.crm_object_definitions
            (org_id, slug, singular_name, plural_name, kind, storage_table, validation_rules_json)
           SELECT $1, u.slug, u.singular_name, u.plural_name, u.kind, u.storage_table, u.validation_rules_json
           FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::jsonb[])
             AS u(slug, singular_name, plural_name, kind, storage_table, validation_rules_json)
           ON CONFLICT (org_id, slug) DO UPDATE SET
             singular_name = EXCLUDED.singular_name,
             plural_name = EXCLUDED.plural_name,
             validation_rules_json = EXCLUDED.validation_rules_json,
             version = public.crm_object_definitions.version + 1,
             updated_at = now()
           RETURNING id, slug`,
          [
            ctx.orgId,
            dedupedObjects.map((o) => o.slug),
            dedupedObjects.map((o) => o.singular_name),
            dedupedObjects.map((o) => o.plural_name),
            dedupedObjects.map((o) => o.kind),
            dedupedObjects.map((o) =>
              o.kind === 'custom'
                ? 'crm_custom_records'
                : o.slug === 'company'
                  ? 'crm_companies'
                  : o.slug === 'person'
                    ? 'crm_people'
                    : o.slug === 'deal'
                      ? 'crm_deals'
                      : 'crm_custom_records',
            ),
            dedupedObjects.map((o) => JSON.stringify(o.validation_rules ?? [])),
          ],
        );
        for (const r of objRes.rows) objectIdBySlug.set(r.slug, r.id);
      }

      const fieldRowsByKey = new Map<
        string,
        { objectId: string; field: (typeof resources.objects)[number]['fields'][number] }
      >();
      for (const obj of resources.objects) {
        const objectId = objectIdBySlug.get(obj.slug);
        if (!objectId) continue;
        for (const f of obj.fields) {
          fieldRowsByKey.set(`${objectId}\0${f.slug}`, { objectId, field: f });
        }
      }
      const dedupedFields = [...fieldRowsByKey.values()];
      if (dedupedFields.length > 0) {
        await client.query(
          `INSERT INTO public.crm_field_definitions
            (org_id, object_id, slug, label, field_type, is_required, is_unique, is_indexed, pii_class, formula_expr, config_json)
           SELECT $1, u.object_id, u.slug, u.label, u.field_type, u.is_required, u.is_unique, u.is_indexed, u.pii_class, u.formula_expr, u.config_json
           FROM unnest(
             $2::uuid[], $3::text[], $4::text[], $5::text[], $6::boolean[], $7::boolean[], $8::boolean[], $9::text[], $10::text[], $11::jsonb[]
           ) AS u(object_id, slug, label, field_type, is_required, is_unique, is_indexed, pii_class, formula_expr, config_json)
           ON CONFLICT (org_id, object_id, slug) DO UPDATE SET
             label = EXCLUDED.label,
             field_type = EXCLUDED.field_type,
             is_required = EXCLUDED.is_required,
             is_unique = EXCLUDED.is_unique,
             is_indexed = EXCLUDED.is_indexed,
             pii_class = EXCLUDED.pii_class,
             formula_expr = EXCLUDED.formula_expr,
             config_json = EXCLUDED.config_json,
             updated_at = now()`,
          [
            ctx.orgId,
            dedupedFields.map((x) => x.objectId),
            dedupedFields.map((x) => x.field.slug),
            dedupedFields.map((x) => x.field.label),
            dedupedFields.map((x) => x.field.field_type),
            dedupedFields.map((x) => x.field.is_required),
            dedupedFields.map((x) => x.field.is_unique),
            dedupedFields.map((x) => x.field.is_indexed),
            dedupedFields.map((x) => x.field.pii_class),
            dedupedFields.map((x) => x.field.formula_expr ?? null),
            dedupedFields.map((x) => JSON.stringify(x.field.options ? { options: x.field.options } : {})),
          ],
        );
      }

      // 2. Upsert relations
      const dedupedRelations = dedupeLastWriteWins(resources.relations, (r) => r.slug);
      if (dedupedRelations.length > 0) {
        await client.query(
          `INSERT INTO public.crm_relation_definitions
            (org_id, slug, source_object_slug, target_object_slug, cardinality, role_enum_json, inverse_slug)
           SELECT $1, u.slug, u.source_object_slug, u.target_object_slug, u.cardinality, u.role_enum_json, u.inverse_slug
           FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::jsonb[], $7::text[])
             AS u(slug, source_object_slug, target_object_slug, cardinality, role_enum_json, inverse_slug)
           ON CONFLICT (org_id, slug) DO UPDATE SET
             source_object_slug = EXCLUDED.source_object_slug,
             target_object_slug = EXCLUDED.target_object_slug,
             cardinality = EXCLUDED.cardinality,
             role_enum_json = EXCLUDED.role_enum_json,
             inverse_slug = EXCLUDED.inverse_slug`,
          [
            ctx.orgId,
            dedupedRelations.map((r) => r.slug),
            dedupedRelations.map((r) => r.source_object),
            dedupedRelations.map((r) => r.target_object),
            dedupedRelations.map((r) => r.cardinality),
            dedupedRelations.map((r) => JSON.stringify(r.roles)),
            dedupedRelations.map((r) => r.inverse_slug ?? null),
          ],
        );
      }

      // 3. Upsert pipelines & stages (with Stage-Gate Blueprints)
      const dedupedPipelines = dedupeLastWriteWins(resources.pipelines, (p) => p.slug);
      const pipelineIdBySlug = new Map<string, string>();
      if (dedupedPipelines.length > 0) {
        const pipRes = await client.query<{ id: string; slug: string }>(
          `INSERT INTO public.crm_pipelines (org_id, slug, name, description, currency, display_order, is_default, archived_at)
           SELECT $1, u.slug, u.name, u.description, u.currency, u.display_order, u.is_default, NULL
           FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::int[], $7::boolean[])
             AS u(slug, name, description, currency, display_order, is_default)
           ON CONFLICT (org_id, slug) DO UPDATE SET
             name = EXCLUDED.name,
             description = COALESCE(EXCLUDED.description, public.crm_pipelines.description),
             currency = COALESCE(EXCLUDED.currency, public.crm_pipelines.currency),
             display_order = COALESCE(EXCLUDED.display_order, public.crm_pipelines.display_order),
             is_default = EXCLUDED.is_default,
             archived_at = NULL,
             updated_at = now()
           RETURNING id, slug`,
          [
            ctx.orgId,
            dedupedPipelines.map((p) => p.slug),
            dedupedPipelines.map((p) => p.name),
            dedupedPipelines.map((p) => p.description ?? null),
            dedupedPipelines.map((p) => p.currency ?? 'USD'),
            dedupedPipelines.map((p) => p.display_order ?? 0),
            dedupedPipelines.map((p) => p.is_default),
          ],
        );
        for (const r of pipRes.rows) pipelineIdBySlug.set(r.slug, r.id);
      }

      const stageRowsByKey = new Map<
        string,
        { pipelineId: string; stage: (typeof resources.pipelines)[number]['stages'][number] }
      >();
      for (const pip of resources.pipelines) {
        const pipelineId = pipelineIdBySlug.get(pip.slug);
        if (!pipelineId) continue;
        for (const st of pip.stages) {
          stageRowsByKey.set(`${pipelineId}\0${st.slug}`, { pipelineId, stage: st });
        }
      }
      const dedupedStages = [...stageRowsByKey.values()];
      if (dedupedStages.length > 0) {
        await client.query(
          `INSERT INTO public.crm_pipeline_stages
            (org_id, pipeline_id, slug, name, position, probability_bps, stage_category, rotting_days, stage_gate_json)
           SELECT $1, u.pipeline_id, u.slug, u.name, u.position, u.probability_bps, u.stage_category, u.rotting_days, u.stage_gate_json
           FROM unnest(
             $2::uuid[], $3::text[], $4::text[], $5::int[], $6::smallint[], $7::text[], $8::int[], $9::jsonb[]
           ) AS u(pipeline_id, slug, name, position, probability_bps, stage_category, rotting_days, stage_gate_json)
           ON CONFLICT (org_id, pipeline_id, slug) DO UPDATE SET
             name = EXCLUDED.name,
             position = EXCLUDED.position,
             probability_bps = EXCLUDED.probability_bps,
             stage_category = EXCLUDED.stage_category,
             rotting_days = EXCLUDED.rotting_days,
             stage_gate_json = EXCLUDED.stage_gate_json`,
          [
            ctx.orgId,
            dedupedStages.map((x) => x.pipelineId),
            dedupedStages.map((x) => x.stage.slug),
            dedupedStages.map((x) => x.stage.name),
            dedupedStages.map((x) => x.stage.position),
            dedupedStages.map((x) => x.stage.probability_bps),
            dedupedStages.map((x) => x.stage.stage_category),
            dedupedStages.map((x) => x.stage.rotting_days ?? null),
            dedupedStages.map((x) => JSON.stringify(x.stage.stage_gate ?? {})),
          ],
        );
      }

      // 4. Upsert views, lists, teams
      const dedupedViews = dedupeLastWriteWins(resources.views, (v) => v.slug);
      if (dedupedViews.length > 0) {
        await client.query(
          `INSERT INTO public.crm_views (org_id, slug, name, object_slug, view_type, filter_ast_json, sort_json, visibility)
           SELECT $1, u.slug, u.name, u.object_slug, u.view_type, u.filter_ast_json, u.sort_json, u.visibility
           FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::jsonb[], $7::jsonb[], $8::text[])
             AS u(slug, name, object_slug, view_type, filter_ast_json, sort_json, visibility)
           ON CONFLICT (org_id, slug) DO UPDATE SET
             name = EXCLUDED.name,
             view_type = EXCLUDED.view_type,
             filter_ast_json = EXCLUDED.filter_ast_json,
             sort_json = EXCLUDED.sort_json,
             visibility = EXCLUDED.visibility,
             updated_at = now()`,
          [
            ctx.orgId,
            dedupedViews.map((v) => v.slug),
            dedupedViews.map((v) => v.name),
            dedupedViews.map((v) => v.object_slug),
            dedupedViews.map((v) => v.view_type),
            dedupedViews.map((v) => (v.filter_ast ? JSON.stringify(v.filter_ast) : null)),
            dedupedViews.map((v) => (v.sort ? JSON.stringify(v.sort) : null)),
            dedupedViews.map((v) => v.visibility),
          ],
        );
      }

      const dedupedLists = dedupeLastWriteWins(resources.lists, (l) => l.slug);
      if (dedupedLists.length > 0) {
        await client.query(
          `INSERT INTO public.crm_lists (org_id, slug, name, target_object_slug)
           SELECT $1, u.slug, u.name, u.target_object_slug
           FROM unnest($2::text[], $3::text[], $4::text[]) AS u(slug, name, target_object_slug)
           ON CONFLICT (org_id, slug) DO UPDATE SET name = EXCLUDED.name`,
          [
            ctx.orgId,
            dedupedLists.map((l) => l.slug),
            dedupedLists.map((l) => l.name),
            dedupedLists.map((l) => l.target_object),
          ],
        );
      }

      const dedupedTeams = dedupeLastWriteWins(resources.teams, (t) => t.slug);
      if (dedupedTeams.length > 0) {
        await client.query(
          `INSERT INTO public.crm_teams (org_id, slug, name, territory_filter_ast_json)
           SELECT $1, u.slug, u.name, u.territory_filter_ast_json
           FROM unnest($2::text[], $3::text[], $4::jsonb[]) AS u(slug, name, territory_filter_ast_json)
           ON CONFLICT (org_id, slug) DO UPDATE SET
             name = EXCLUDED.name,
             territory_filter_ast_json = EXCLUDED.territory_filter_ast_json`,
          [
            ctx.orgId,
            dedupedTeams.map((t) => t.slug),
            dedupedTeams.map((t) => t.name),
            dedupedTeams.map((t) => (t.territory_filter_ast ? JSON.stringify(t.territory_filter_ast) : null)),
          ],
        );
      }

      // 5. Append immutable config revision
      await client.query(
        `INSERT INTO public.crm_config_revisions (org_id, revision, plan_hash, content_sha256, snapshot_json, applied_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
        [
          ctx.orgId,
          planned.plan.to_revision,
          planned.plan.plan_hash,
          planned.plan.content_sha256,
          JSON.stringify(planned.pack),
          ctx.actorId,
        ],
      );

      this.invalidateOrgCache(ctx.orgId);
      return { applied: true, plan: planned.plan, revision: planned.plan.to_revision };
    });
  }

  async queryRecords(
    ctx: ActorContext,
    objectSlug: string,
    opts: {
      filter?: FilterNode | null;
      sort?: SortSpec | null;
      cursor?: CursorSpec | null;
      limit?: number;
    } = {},
  ): Promise<{ rows: Record<string, unknown>[]; nextCursor: CursorSpec | null; sql: string }> {
    const kernel = await initKernel();
    const limit = opts.limit ?? 50;
    const visibility: VisibilityContext = {
      actor_id: ctx.actorId,
      role: ctx.role,
      team_ids: ctx.teamIds ?? [],
    };
    const sortKey = opts.sort?.field ?? 'created_at';
    const normalizeCursorSortValue = (raw: unknown, sortFieldType: string | null): unknown => {
      if (raw === null || raw === undefined) return null;
      if (raw instanceof Date) return raw.toISOString();
      if ((sortFieldType === 'number' || sortFieldType === 'money') && typeof raw === 'string') {
        const trimmed = raw.trim();
        if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
          const num = Number(trimmed);
          if (
            Number.isFinite(num) &&
            ((!trimmed.includes('.') && Number.isSafeInteger(num)) ||
              (trimmed.includes('.') && trimmed.length <= 15 && Number(num.toString()) === num))
          ) {
            return num;
          }
        }
      }
      return raw;
    };
    const resolveSortFieldType = (meta: LoadedObjectMeta): string | null => {
      if (!opts.sort) return 'timestamptz';
      return meta.kernelSchema.fields.find((f) => f.slug === opts.sort!.field)?.field_type ?? null;
    };
    const buildOut = (
      rows: Record<string, unknown>[],
      sql: string,
      sortFieldType: string | null,
    ) => {
      const last = rows.at(-1);
      const nextCursor: CursorSpec | null =
        rows.length === limit && last
          ? {
              sort_value: normalizeCursorSortValue(
                '_sort_val' in last ? last._sort_val : last[sortKey],
                sortFieldType,
              ),
              record_id: String(last.id),
            }
          : null;
      const cleanRows = rows.map((row) => {
        if (!('_sort_val' in row)) return row;
        const copy = { ...row };
        delete copy._sort_val;
        return copy;
      });
      return { rows: cleanRows, nextCursor, sql };
    };

    // Fast 1-RTT pipelined path when object schema metadata is already cached
    const cachedMeta = getCachedObjectMeta(ctx.orgId, objectSlug);
    if (cachedMeta !== undefined) {
      if (!cachedMeta) {
        throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);
      }
      const compiled = kernel.compileViewQuery({
        schema: cachedMeta.kernelSchema,
        filter: opts.filter ?? null,
        sort: opts.sort ?? null,
        cursor: opts.cursor ?? null,
        visibility,
        limit,
      });
      const res = await withOrgReadQuery<Record<string, unknown>>(
        this.pool,
        ctx.orgId,
        compiled.sql,
        compiled.params,
      );
      return buildOut(res.rows, compiled.sql, resolveSortFieldType(cachedMeta));
    }

    return withOrgRead(this.pool, ctx.orgId, async (client) => {
      const meta = await loadObjectMeta(client, objectSlug, ctx.orgId);
      if (!meta) {
        throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);
      }
      const compiled = kernel.compileViewQuery({
        schema: meta.kernelSchema,
        filter: opts.filter ?? null,
        sort: opts.sort ?? null,
        cursor: opts.cursor ?? null,
        visibility,
        limit,
      });
      const res = await client.query<Record<string, unknown>>(compiled.sql, compiled.params);
      return buildOut(res.rows, compiled.sql, resolveSortFieldType(meta));
    });
  }

  async getRecord(
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
  ): Promise<{ record: Record<string, unknown>; redirectedFrom: string | null }> {
    const cachedMeta = getCachedObjectMeta(ctx.orgId, objectSlug);
    if (cachedMeta) {
      const directRes =
        cachedMeta.kind === 'custom'
          ? await withOrgReadQuery<Record<string, unknown>>(
              this.pool,
              ctx.orgId,
              `SELECT * FROM public.crm_custom_records WHERE object_id = $1 AND id = $2 AND archived_at IS NULL`,
              [cachedMeta.objectId, recordId],
            )
          : await withOrgReadQuery<Record<string, unknown>>(
              this.pool,
              ctx.orgId,
              `SELECT * FROM public.${cachedMeta.storageTable} WHERE id = $1`,
              [recordId],
            );
      const directRow = directRes.rows[0];
      if (directRow && !directRow.archived_at) {
        return { record: hydrateNumericCols(directRow), redirectedFrom: null };
      }
    }
    return withOrgRead(this.pool, ctx.orgId, async (client) => {
      return this.getRecordTx(client, ctx, objectSlug, recordId);
    });
  }

  async getRecordsByIds(
    ctx: ActorContext,
    objectSlug: string,
    ids: readonly string[],
  ): Promise<Record<string, unknown>[]> {
    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of ids) {
      if (typeof rawId !== 'string') continue;
      const trimmed = rawId.trim().toLowerCase();
      if (!UUID_RE.test(trimmed) || seen.has(trimmed)) continue;
      seen.add(trimmed);
      uniqueIds.push(trimmed);
    }
    if (uniqueIds.length === 0) return [];

    const standardTables: Record<string, { table: string; hasArchivedAt: boolean }> = {
      company: { table: 'crm_companies', hasArchivedAt: true },
      person: { table: 'crm_people', hasArchivedAt: true },
      deal: { table: 'crm_deals', hasArchivedAt: true },
      quote: { table: 'crm_quotes', hasArchivedAt: false },
    };
    const std = standardTables[objectSlug];
    if (std) {
      const archivedClause = std.hasArchivedAt ? ' AND archived_at IS NULL' : '';
      const res = await withOrgReadQuery<Record<string, unknown>>(
        this.pool,
        ctx.orgId,
        `SELECT * FROM public.${std.table} WHERE id = ANY($1::uuid[])${archivedClause}`,
        [uniqueIds],
      );
      const byId = new Map(res.rows.map((row) => [String(row.id), hydrateNumericCols(row)]));
      return uniqueIds.map((id) => byId.get(id)).filter((r): r is Record<string, unknown> => r !== undefined);
    }

    const cachedMeta = getCachedObjectMeta(ctx.orgId, objectSlug);
    if (cachedMeta) {
      if (cachedMeta.kind !== 'custom' || !cachedMeta.objectId) return [];
      const res = await withOrgReadQuery<Record<string, unknown>>(
        this.pool,
        ctx.orgId,
        `SELECT * FROM public.crm_custom_records WHERE object_id = $1 AND id = ANY($2::uuid[]) AND archived_at IS NULL`,
        [cachedMeta.objectId, uniqueIds],
      );
      const byId = new Map(res.rows.map((row) => [String(row.id), hydrateNumericCols(row)]));
      return uniqueIds.map((id) => byId.get(id)).filter((r): r is Record<string, unknown> => r !== undefined);
    }

    return withOrgRead(this.pool, ctx.orgId, async (client) => {
      const meta = await loadObjectMeta(client, objectSlug, ctx.orgId);
      if (!meta) throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);
      const res =
        meta.kind === 'custom'
          ? await client.query<Record<string, unknown>>(
              `SELECT * FROM public.crm_custom_records WHERE object_id = $1 AND id = ANY($2::uuid[]) AND archived_at IS NULL`,
              [meta.objectId, uniqueIds],
            )
          : await client.query<Record<string, unknown>>(
              `SELECT * FROM public.${meta.storageTable} WHERE id = ANY($1::uuid[]) AND archived_at IS NULL`,
              [uniqueIds],
            );
      const byId = new Map(res.rows.map((row) => [String(row.id), hydrateNumericCols(row)]));
      return uniqueIds.map((id) => byId.get(id)).filter((r): r is Record<string, unknown> => r !== undefined);
    });
  }

  private async getRecordTx(
    client: PoolClient,
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
    preloadedMeta?: LoadedObjectMeta,
    opts?: { forNoKeyUpdate?: boolean },
  ): Promise<{ record: Record<string, unknown>; redirectedFrom: string | null }> {
    const meta = preloadedMeta ?? (await loadObjectMeta(client, objectSlug, ctx.orgId));
    if (!meta) throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);

    const lockClause = opts?.forNoKeyUpdate ? ' FOR NO KEY UPDATE' : '';
    const fetchRow = (id: string) =>
      meta.kind === 'custom'
        ? client.query<Record<string, unknown>>(
            `SELECT * FROM public.crm_custom_records WHERE object_id = $1 AND id = $2 AND archived_at IS NULL${lockClause}`,
            [meta.objectId, id],
          )
        : client.query<Record<string, unknown>>(
            `SELECT * FROM public.${meta.storageTable} WHERE id = $1${lockClause}`,
            [id],
          );

    // Fast path: check primary record first (skips crm_record_redirects query on 99.9% of reads)
    const directRes = await fetchRow(recordId);
    const directRow = directRes.rows[0];
    if (directRow && !directRow.archived_at) {
      return { record: hydrateNumericCols(directRow), redirectedFrom: null };
    }

    // Fallback: follow up to 5 merge redirect hops in 1 recursive CTE
    const redRes = await client.query<{ merged_into_id: string }>(
      `WITH RECURSIVE hops(target_id, depth) AS (
         SELECT merged_into_id, 1
         FROM public.crm_record_redirects
         WHERE object_slug = $1 AND merged_from_id = $2
         UNION ALL
         SELECT r.merged_into_id, h.depth + 1
         FROM hops h
         JOIN public.crm_record_redirects r
           ON r.object_slug = $1 AND r.merged_from_id = h.target_id
         WHERE h.depth < 5
       )
       SELECT target_id AS merged_into_id FROM hops ORDER BY depth DESC LIMIT 1`,
      [objectSlug, recordId],
    );
    const targetId = redRes.rows[0]?.merged_into_id;
    if (!targetId) {
      throw new CrmDomainError(404, 'RECORD_NOT_FOUND', `${objectSlug} '${recordId}' not found`);
    }

    const finalRes = await fetchRow(targetId);
    const finalRow = finalRes.rows[0];
    if (!finalRow || finalRow.archived_at) {
      throw new CrmDomainError(404, 'RECORD_NOT_FOUND', `${objectSlug} '${recordId}' not found`);
    }
    return { record: hydrateNumericCols(finalRow), redirectedFrom: recordId };
  }

  async createRecord(
    ctx: ActorContext,
    objectSlug: string,
    data: Record<string, unknown>,
    opts: {
      hasApprovalWarrant?: boolean;
      resolveOwner?: (client: PoolClient) => Promise<string>;
      beforeCommit?: BeforeRecordCommit;
    } = {},
  ): Promise<Record<string, unknown>> {
    // Deals and people always run through createRecordTx so canonical deal-stage resolution
    // and durable email identity/suppression enforcement run atomically inside the transaction.
    const cachedMeta = getCachedObjectMeta(ctx.orgId, objectSlug);
    const canFastInsert =
      objectSlug === 'company' &&
      !opts.resolveOwner &&
      !opts.beforeCommit &&
      cachedMeta &&
      cachedMeta.kind === 'standard' &&
      cachedMeta.validationRules.length === 0 &&
      ![...cachedMeta.customFieldsBySlug.values()].some((f) => f.isRequired);

    if (canFastInsert) {
      const auditCte = `aud AS (
        INSERT INTO public.crm_audit_events
          (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
        SELECT $1, $2, ins.id, 'record.created', $3, $4, $5, $6,
               COALESCE((
                 SELECT jsonb_object_agg(k, jsonb_build_object('before', null, 'after',
                   CASE WHEN k IN ('arr_cents', 'amount_cents') AND v > '9007199254740991'::jsonb
                     THEN to_jsonb(v::text) ELSE v END))
                 FROM jsonb_each(to_jsonb(ins)) AS kv(k, v)
                 WHERE k NOT IN ('created_at', 'updated_at')
               ), '{}'::jsonb)
        FROM ins
      )`;

      const domainNorm = normalizeDomain(data.domain_norm ?? data.domain);
      const validCurrency = requireValidCurrency(data.currency);
      const res = await withOrgWriteQuery<Record<string, unknown>>(
        this.pool,
        ctx.orgId,
        `WITH ins AS (
           INSERT INTO public.crm_companies
             (org_id, name, domain_norm, parent_company_id, industry, arr_cents, currency, owner_id, team_id, visibility_scope, lifecycle_stage, commerce_company_id, cdp_account_id, custom_fields)
           VALUES ($1, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb)
           RETURNING *
         ),
         ${auditCte}
         SELECT * FROM ins`,
        [
          ctx.orgId,
          'company',
          ctx.sourceKind,
          ctx.actorKind,
          ctx.actorId,
          ctx.ledgerReceiptId ?? null,
          String(data.name ?? 'Untitled Company'),
          domainNorm,
          data.parent_company_id ?? null,
          data.industry ?? null,
          data.arr_cents ?? null,
          validCurrency,
          data.owner_id ?? ctx.actorId,
          data.team_id ?? null,
          String(data.visibility_scope ?? 'org'),
          String(data.lifecycle_stage ?? 'prospect'),
          data.commerce_company_id ?? null,
          data.cdp_account_id ?? null,
          JSON.stringify(data.custom_fields ?? {}),
        ],
      );
      return res.rows[0]!;
    }

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const fields = opts.resolveOwner ? { ...data, owner_id: await opts.resolveOwner(client) } : data;
      const record = await this.createRecordTx(client, ctx, objectSlug, fields, opts);
      await opts.beforeCommit?.(client, record);
      return record;
    });
  }

  private async createRecordTx(
    client: PoolClient,
    ctx: ActorContext,
    objectSlug: string,
    data: Record<string, unknown>,
    opts: { hasApprovalWarrant?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const meta = await loadObjectMeta(client, objectSlug, ctx.orgId);
    if (!meta) throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);

    if (objectSlug === 'company') {
      const domainNorm = normalizeDomain(data.domain_norm ?? data.domain);
      const validCurrency = requireValidCurrency(data.currency);
      await enforceValidationAndStageGate(client, meta, { ...data, domain_norm: domainNorm, currency: validCurrency });
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_companies
          (org_id, name, domain_norm, parent_company_id, industry, arr_cents, currency, owner_id, team_id, visibility_scope, lifecycle_stage, commerce_company_id, cdp_account_id, custom_fields)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)
         RETURNING *`,
        [
          ctx.orgId,
          String(data.name ?? 'Untitled Company'),
          domainNorm,
          data.parent_company_id ?? null,
          data.industry ?? null,
          data.arr_cents ?? null,
          validCurrency,
          data.owner_id ?? ctx.actorId,
          data.team_id ?? null,
          String(data.visibility_scope ?? 'org'),
          String(data.lifecycle_stage ?? 'prospect'),
          data.commerce_company_id ?? null,
          data.cdp_account_id ?? null,
          JSON.stringify(data.custom_fields ?? {}),
        ],
      );
      const row = res.rows[0]!;
      await appendAuditEvent(client, ctx, 'company', String(row.id), 'record.created', computeFieldDiff(null, row));
      return row;
    }

    if (objectSlug === 'person') {
      const extracted = extractPersonEmailIdentities(data);
      const emailNorm = extracted.primaryEmail;
      let effectiveConsent = personConsent(data.consent_state);
      if (effectiveConsent !== 'withdrawn' && extracted.allEmails.length > 0) {
        const suppressedSet = await findSuppressedEmailsTx(client, extracted.allEmails);
        if (suppressedSet.size > 0) {
          effectiveConsent = 'withdrawn';
        }
      }
      await enforceValidationAndStageGate(client, meta, {
        ...data,
        primary_email_norm: emailNorm,
        consent_state: effectiveConsent,
      });
      const sanitizePhones = (raw: unknown): unknown[] => {
        if (!Array.isArray(raw)) return [];
        const out: unknown[] = [];
        const seen = new Set<string>();
        for (const item of raw) {
          if (typeof item === 'string') {
            const val = item.trim();
            const key = val.replace(/\s+/g, ' ').toLowerCase();
            if (val && !seen.has(key)) {
              seen.add(key);
              out.push(val);
            }
          } else if (item && typeof item === 'object' && !Array.isArray(item)) {
            const rec = item as Record<string, unknown>;
            const val = typeof rec.value === 'string' ? rec.value.trim() : '';
            const label = typeof rec.label === 'string' ? rec.label.trim().slice(0, 64) : '';
            const key = val.replace(/\s+/g, ' ').toLowerCase();
            if (val && !seen.has(key)) {
              seen.add(key);
              out.push(label ? { label, value: val } : { value: val });
            }
          }
        }
        return out;
      };
      const phonesJson = sanitizePhones(data.phones_json);
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_people
          (org_id, first_name, last_name, primary_email_norm, emails_json, phones_json, title, company_id, owner_id, team_id, visibility_scope, relationship_score, cdp_profile_id, custom_fields, consent_state)
         VALUES ($1, $2, $3, $4, $5::jsonb, $15::jsonb, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14)
         RETURNING *`,
        [
          ctx.orgId,
          data.first_name ?? null,
          data.last_name ?? null,
          emailNorm,
          JSON.stringify(extracted.allEmails),
          data.title ?? null,
          data.company_id ?? null,
          data.owner_id ?? ctx.actorId,
          data.team_id ?? null,
          String(data.visibility_scope ?? 'org'),
          Number(data.relationship_score ?? 0),
          data.cdp_profile_id ?? null,
          JSON.stringify(data.custom_fields ?? {}),
          effectiveConsent,
          JSON.stringify(phonesJson),
        ],
      );
      const row = res.rows[0]!;
      const personId = String(row.id);
      if (extracted.allEmails.length > 0) {
        await syncContactEmailIdentitiesTx(client, ctx.orgId, [
          {
            personId,
            primaryEmail: emailNorm,
            secondaryEmails: extracted.secondaryEmails,
            source: ctx.sourceKind,
          },
        ]);
      }
      if (effectiveConsent === 'withdrawn') {
        await suppressAllPersonEmailsTx(client, ctx.orgId, [personId], {
          reason: 'consent_withdrawn',
          provenance: `person_create:${ctx.sourceKind}`,
        });
      }
      await appendAuditEvent(client, ctx, 'person', personId, 'record.created', computeFieldDiff(null, row));
      return row;
    }

    if (objectSlug === 'deal') {
      const validCurrency = requireValidCurrency(data.currency);
      const explicitProb = extractExplicitDealProbability(data);
      const explicitStatus =
        data.status === 'open' || data.status === 'won' || data.status === 'lost' ? data.status : null;
      const resolvedStage = await resolveCanonicalDealStageTx(client, {
        orgId: ctx.orgId,
        pipelineSlug: typeof data.pipeline_slug === 'string' ? data.pipeline_slug : null,
        stageInput: typeof data.stage_slug === 'string' ? data.stage_slug : null,
        explicitStatus,
        explicitProbabilityBps: explicitProb.value,
        explicitForecastCategory: typeof data.forecast_category === 'string' ? data.forecast_category : null,
        hasExplicitProbability: explicitProb.hasExplicit,
        allowDefaultStageWhenOmitted: true,
      });
      await enforceValidationAndStageGate(
        client,
        meta,
        {
          ...data,
          pipeline_slug: resolvedStage.pipelineSlug,
          stage_slug: resolvedStage.stageSlug,
          status: resolvedStage.status,
          probability_bps: resolvedStage.probabilityBps,
          forecast_category: resolvedStage.forecastCategory,
          currency: validCurrency,
        },
        {
          pipelineSlug: resolvedStage.pipelineSlug,
          targetStageSlug: resolvedStage.stageSlug,
          creatingDeal: true,
          statusBecomingWon: resolvedStage.status === 'won',
          hasApprovalWarrant: opts.hasApprovalWarrant,
          isAgent: ctx.actorKind === 'agent' || Boolean(ctx.agentPrincipal),
        },
      );
      const explicitWonAt =
        typeof data.won_at === 'string' && data.won_at.trim().length > 0 ? data.won_at.trim() : null;
      const isBulkImport = ctx.sourceKind === 'bulk';
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_deals
          (org_id, title, pipeline_slug, stage_slug, status, won_at, amount_cents, currency, probability_bps, forecast_category, close_date, company_id, primary_person_id, owner_id, team_id, visibility_scope, store_id, custom_fields)
         VALUES (
           $1, $2, $3, $4, $5,
           CASE
             WHEN $5 = 'won' THEN
               CASE
                 WHEN $19::boolean THEN COALESCE(
                   $18::timestamptz,
                   CASE WHEN $10::date IS NOT NULL THEN ($10::date::timestamp AT TIME ZONE 'UTC') ELSE NULL END
                 )
                 ELSE COALESCE($18::timestamptz, now())
               END
             ELSE NULL
           END,
           $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb
         )
         RETURNING *`,
        [
          ctx.orgId,
          String(data.title ?? 'Untitled Deal'),
          resolvedStage.pipelineSlug,
          resolvedStage.stageSlug,
          resolvedStage.status,
          exactCents(data.amount_cents ?? 0),
          validCurrency,
          resolvedStage.probabilityBps,
          resolvedStage.forecastCategory,
          data.close_date ?? null,
          data.company_id ?? null,
          data.primary_person_id ?? null,
          data.owner_id ?? ctx.actorId,
          data.team_id ?? null,
          String(data.visibility_scope ?? 'org'),
          data.store_id ?? null,
          JSON.stringify(data.custom_fields ?? {}),
          explicitWonAt,
          isBulkImport,
        ],
      );
      const row = res.rows[0]!;
      await appendAuditEvent(client, ctx, 'deal', String(row.id), 'record.created', computeFieldDiff(null, row));
      return row;
    }

    if (meta.kind === 'custom' && meta.objectId) {
      const values = (data.values_json && typeof data.values_json === 'object'
        ? (data.values_json as Record<string, unknown>)
        : Object.fromEntries(
            Object.entries(data).filter(
              ([k]) => !['display_name', 'owner_id', 'team_id', 'visibility_scope'].includes(k),
            ),
          ));
      await enforceValidationAndStageGate(client, meta, values);
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_custom_records
          (org_id, object_id, display_name, owner_id, team_id, visibility_scope, values_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
         RETURNING *`,
        [
          ctx.orgId,
          meta.objectId,
          String(data.display_name ?? values.name ?? values.contract_code ?? `${objectSlug} record`),
          data.owner_id ?? ctx.actorId,
          data.team_id ?? null,
          String(data.visibility_scope ?? 'org'),
          JSON.stringify(values),
        ],
      );
      const row = res.rows[0]!;
      await syncCustomFieldIndexes(client, ctx.orgId, meta, String(row.id), values);
      await appendAuditEvent(client, ctx, objectSlug, String(row.id), 'record.created', computeFieldDiff(null, values));
      return row;
    }

    throw new CrmDomainError(400, 'UNSUPPORTED_OBJECT', `Cannot create record for '${objectSlug}'`);
  }

  async updateRecord(
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
    patch: Record<string, unknown>,
    opts: { hasApprovalWarrant?: boolean; preloadedExisting?: Record<string, unknown>; beforeCommit?: BeforeRecordCommit } = {},
  ): Promise<Record<string, unknown>> {
    // Always acquire a FOR NO KEY UPDATE row lock inside withOrgTx so concurrent PATCHes
    // to disjoint fields merge against the committed row instead of clobbering each other.
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      return this.updateRecordTx(client, ctx, objectSlug, recordId, patch, {
        hasApprovalWarrant: opts.hasApprovalWarrant,
        beforeCommit: opts.beforeCommit,
      });
    });
  }

  /**
   * Acquires a row-level `FOR NO KEY UPDATE` lock on the target record inside an
   * org-scoped transaction, computes the patch from the locked current row, and
   * persists the update atomically. Used by GTM/attribution writers so concurrent
   * captures and generic updates never overwrite first-touch origin or history.
   */
  async updateRecordWithLock(
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
    revise: (stored: Record<string, unknown>) => Record<string, unknown>,
    opts: { hasApprovalWarrant?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const { record: stored } = await this.getRecordTx(client, ctx, objectSlug, recordId, undefined, {
        forNoKeyUpdate: true,
      });
      const patch = revise(stored);
      return this.updateRecordTx(client, ctx, objectSlug, String(stored.id), patch, {
        ...opts,
        lockedExisting: stored,
      });
    });
  }

  private async updateRecordTx(
    client: PoolClient,
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
    patch: Record<string, unknown>,
    opts: { hasApprovalWarrant?: boolean; lockedExisting?: Record<string, unknown>; beforeCommit?: BeforeRecordCommit } = {},
  ): Promise<Record<string, unknown>> {
    const meta = await loadObjectMeta(client, objectSlug, ctx.orgId);
    if (!meta) throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);

    const existing =
      opts.lockedExisting ??
      (await this.getRecordTx(client, ctx, objectSlug, recordId, meta, { forNoKeyUpdate: true })).record;
    const id = String(existing.id);
    const hasCustomFieldsPatch = patch.custom_fields !== undefined;

    if (objectSlug === 'deal') {
      const nextCustomFields = hasCustomFieldsPatch
        ? mergeCustomFieldsPatch(existing.custom_fields, patch.custom_fields)
        : existing.custom_fields;
      const validCurrency =
        patch.currency !== undefined
          ? requireValidCurrency(patch.currency, String(existing.currency ?? 'USD'))
          : String(existing.currency ?? 'USD');
      const merged: Record<string, unknown> = hydrateNumericCols({
        ...existing,
        ...patch,
        currency: validCurrency,
        custom_fields: nextCustomFields,
      });
      const stageChanged =
        (patch.stage_slug !== undefined && patch.stage_slug !== existing.stage_slug) ||
        (patch.pipeline_slug !== undefined && patch.pipeline_slug !== existing.pipeline_slug);
      const explicitPatchForecast =
        typeof patch.forecast_category === 'string' && patch.forecast_category.trim()
          ? patch.forecast_category.trim()
          : null;
      if (stageChanged) {
        const explicitProb = extractExplicitDealProbability(patch);
        const explicitStatus =
          patch.status === 'open' || patch.status === 'won' || patch.status === 'lost' ? patch.status : null;
        const resolvedStage = await resolveCanonicalDealStageTx(client, {
          orgId: ctx.orgId,
          pipelineSlug: String(merged.pipeline_slug),
          stageInput: String(merged.stage_slug),
          explicitStatus,
          explicitProbabilityBps: explicitProb.value,
          explicitForecastCategory: explicitPatchForecast,
          hasExplicitProbability: explicitProb.hasExplicit,
          allowDefaultStageWhenOmitted: false,
        });
        merged.pipeline_slug = resolvedStage.pipelineSlug;
        merged.stage_slug = resolvedStage.stageSlug;
        merged.status = resolvedStage.status;
        merged.probability_bps = resolvedStage.probabilityBps;
        merged.forecast_category = resolvedStage.forecastCategory;
      } else {
        if (patch.probability_bps !== undefined) {
          const explicitProb = extractExplicitDealProbability(patch);
          merged.probability_bps =
            explicitProb.hasExplicit && explicitProb.value !== null
              ? explicitProb.value
              : existing.probability_bps;
        }
        const effectiveStatus: 'open' | 'won' | 'lost' =
          merged.status === 'won' || merged.status === 'lost' ? merged.status : 'open';
        const statusChanged = String(merged.status ?? '') !== String(existing.status ?? '');
        const existingForecast =
          typeof existing.forecast_category === 'string' ? existing.forecast_category : null;
        merged.forecast_category = deriveCanonicalForecastCategory(
          effectiveStatus,
          Number(merged.probability_bps),
          statusChanged ? explicitPatchForecast : (explicitPatchForecast ?? existingForecast),
        );
      }
      const statusBecomingWon =
        String(merged.status ?? '') === 'won' && String(existing.status ?? '') !== 'won';
      await enforceValidationAndStageGate(client, meta, merged, {
        recordId: id,
        pipelineSlug: String(merged.pipeline_slug),
        targetStageSlug: String(merged.stage_slug),
        stageChanged,
        statusBecomingWon,
        hasApprovalWarrant: opts.hasApprovalWarrant,
        isAgent: ctx.actorKind === 'agent' || Boolean(ctx.agentPrincipal),
      });

      const explicitPatchWonAt =
        typeof patch.won_at === 'string' && patch.won_at.trim().length > 0 ? patch.won_at.trim() : null;
      const explicitPatchCloseDate =
        typeof patch.close_date === 'string' && patch.close_date.trim().length > 0 ? patch.close_date.trim() : null;
      const isBulkImport = ctx.sourceKind === 'bulk';
      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_deals SET
           title = $2,
           pipeline_slug = $3,
           stage_slug = $4,
           status = $5,
           won_at = CASE
             WHEN $5 = 'won' THEN
               CASE
                 WHEN $20::boolean THEN COALESCE(
                   $19::timestamptz,
                   CASE WHEN $21::date IS NOT NULL THEN ($21::date::timestamp AT TIME ZONE 'UTC') ELSE NULL END,
                   won_at,
                   CASE WHEN $9::date IS NOT NULL THEN ($9::date::timestamp AT TIME ZONE 'UTC') ELSE NULL END
                 )
                 WHEN $22::boolean THEN COALESCE($19::timestamptz, won_at, now())
                 ELSE COALESCE(
                   $19::timestamptz,
                   won_at,
                   CASE WHEN $21::date IS NOT NULL THEN ($21::date::timestamp AT TIME ZONE 'UTC') ELSE NULL END
                 )
               END
             ELSE NULL
           END,
           amount_cents = $6,
           currency = $7,
           probability_bps = $8,
           forecast_category = $18,
           close_date = $9,
           loss_reason_code = $10,
           company_id = $11,
           primary_person_id = $12,
           owner_id = $13,
           team_id = $14,
           visibility_scope = $15,
           stage_entered_at = CASE WHEN $16::boolean THEN now() ELSE stage_entered_at END,
           custom_fields = ${buildImmutableCustomFieldsUpdateSql('$17')},
           updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          id,
          String(merged.title),
          String(merged.pipeline_slug),
          String(merged.stage_slug),
          String(merged.status),
          exactCents(merged.amount_cents),
          String(merged.currency),
          Number(merged.probability_bps),
          merged.close_date ?? null,
          merged.loss_reason_code ?? null,
          merged.company_id ?? null,
          merged.primary_person_id ?? null,
          merged.owner_id ?? null,
          merged.team_id ?? null,
          String(merged.visibility_scope ?? 'org'),
          stageChanged,
          hasCustomFieldsPatch ? JSON.stringify(nextCustomFields) : null,
          String(merged.forecast_category),
          explicitPatchWonAt,
          isBulkImport,
          explicitPatchCloseDate,
          statusBecomingWon,
        ],
      );
      const updated = res.rows[0]!;
      await appendAuditEvent(
        client,
        ctx,
        'deal',
        id,
        stageChanged ? 'deal.stage_changed' : 'record.updated',
        computeFieldDiff(existing, hydrateNumericCols(updated)),
      );
      await opts.beforeCommit?.(client, updated, existing);
      return updated;
    }

    if (objectSlug === 'company') {
      const domainNorm =
        patch.domain_norm !== undefined || patch.domain !== undefined
          ? normalizeDomain(patch.domain_norm ?? patch.domain)
          : existing.domain_norm;
      const validCurrency =
        patch.currency !== undefined
          ? requireValidCurrency(patch.currency, String(existing.currency ?? 'USD'))
          : String(existing.currency ?? 'USD');
      const nextCustomFields = hasCustomFieldsPatch
        ? mergeCustomFieldsPatch(existing.custom_fields, patch.custom_fields)
        : existing.custom_fields;
      const merged: Record<string, unknown> = {
        ...existing,
        ...patch,
        domain_norm: domainNorm,
        currency: validCurrency,
        custom_fields: nextCustomFields,
      };
      await enforceValidationAndStageGate(client, meta, merged, { recordId: id });
      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_companies SET
           name = $2, domain_norm = $3, industry = $4, arr_cents = $5,
           owner_id = $6, team_id = $7, visibility_scope = $8, lifecycle_stage = $9,
           custom_fields = ${buildImmutableCustomFieldsUpdateSql('$10')}, currency = $11, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [
          id,
          String(merged.name),
          domainNorm ?? null,
          merged.industry ?? null,
          merged.arr_cents ?? null,
          merged.owner_id ?? null,
          merged.team_id ?? null,
          String(merged.visibility_scope ?? 'org'),
          String(merged.lifecycle_stage ?? 'prospect'),
          hasCustomFieldsPatch ? JSON.stringify(nextCustomFields) : null,
          validCurrency,
        ],
      );
      const updated = res.rows[0]!;
      await appendAuditEvent(client, ctx, 'company', id, 'record.updated', computeFieldDiff(existing, hydrateNumericCols(updated)));
      await opts.beforeCommit?.(client, updated, existing);
      return updated;
    }

    if (objectSlug === 'person') {
      const prevPrimaryEmail = normalizeEmail(existing.primary_email_norm);
      const emailNorm =
        patch.primary_email_norm !== undefined || patch.email !== undefined
          ? normalizeEmail(patch.primary_email_norm ?? patch.email)
          : prevPrimaryEmail;
      const nextCustomFields = hasCustomFieldsPatch
        ? mergeCustomFieldsPatch(existing.custom_fields, patch.custom_fields)
        : existing.custom_fields;
      const existingEmails = extractPersonEmailIdentities(existing);
      const nextEmails = extractPersonEmailIdentities({
        primary_email_norm: emailNorm,
        emails_json: patch.emails_json ?? existing.emails_json,
        custom_fields: nextCustomFields,
        extraEmails: prevPrimaryEmail && prevPrimaryEmail !== emailNorm ? [prevPrimaryEmail] : [],
      });
      let effectiveConsent = String(
        patch.consent_state !== undefined ? patch.consent_state : (existing.consent_state ?? 'unknown'),
      );
      const allCandidateEmails = [...new Set([...existingEmails.allEmails, ...nextEmails.allEmails])];
      if (effectiveConsent !== 'withdrawn') {
        const identityRes = await client.query<{ email_norm: string }>(
          `SELECT email_norm FROM public.crm_contact_email_identities WHERE person_id = $1`,
          [id],
        );
        const emailsToCheck = [
          ...new Set([
            ...allCandidateEmails,
            ...identityRes.rows.map((r) => r.email_norm),
          ]),
        ];
        if (emailsToCheck.length > 0) {
          const suppressedSet = await findSuppressedEmailsTx(client, emailsToCheck);
          if (suppressedSet.size > 0) {
            effectiveConsent = 'withdrawn';
          }
        }
      }
      const normalizePhonesJson = (raw: unknown): unknown[] => {
        if (!Array.isArray(raw)) return [];
        const out: unknown[] = [];
        const seen = new Set<string>();
        for (const item of raw) {
          if (typeof item === 'string') {
            const val = item.trim();
            const key = val.replace(/\s+/g, ' ').toLowerCase();
            if (val && !seen.has(key)) {
              seen.add(key);
              out.push(val);
            }
          } else if (item && typeof item === 'object' && !Array.isArray(item)) {
            const rec = item as Record<string, unknown>;
            const val = typeof rec.value === 'string' ? rec.value.trim() : '';
            const label = typeof rec.label === 'string' ? rec.label.trim().slice(0, 64) : '';
            const key = val.replace(/\s+/g, ' ').toLowerCase();
            if (val && !seen.has(key)) {
              seen.add(key);
              out.push(label ? { label, value: val } : { value: val });
            }
          }
        }
        return out;
      };
      const nextPhones =
        patch.phones_json !== undefined
          ? normalizePhonesJson(patch.phones_json)
          : Array.isArray(existing.phones_json)
            ? existing.phones_json
            : [];
      const merged: Record<string, unknown> = {
        ...existing,
        ...patch,
        primary_email_norm: emailNorm,
        emails_json: nextEmails.allEmails,
        phones_json: nextPhones,
        consent_state: effectiveConsent,
        custom_fields: nextCustomFields,
      };
      await enforceValidationAndStageGate(client, meta, merged, { recordId: id });
      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_people SET
           first_name = $2, last_name = $3, primary_email_norm = $4, emails_json = $13::jsonb, phones_json = $14::jsonb, title = $5,
           company_id = $6, owner_id = $7, team_id = $8, visibility_scope = $9,
           relationship_score = $10, custom_fields = ${buildImmutableCustomFieldsUpdateSql('$11')}, consent_state = $12, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [
          id,
          merged.first_name ?? null,
          merged.last_name ?? null,
          emailNorm ?? null,
          merged.title ?? null,
          merged.company_id ?? null,
          merged.owner_id ?? null,
          merged.team_id ?? null,
          String(merged.visibility_scope ?? 'org'),
          Number(merged.relationship_score ?? 0),
          hasCustomFieldsPatch ? JSON.stringify(nextCustomFields) : null,
          effectiveConsent,
          JSON.stringify(nextEmails.allEmails),
          JSON.stringify(nextPhones),
        ],
      );
      const updated = res.rows[0]!;
      if (nextEmails.allEmails.length > 0 || prevPrimaryEmail) {
        await syncContactEmailIdentitiesTx(client, ctx.orgId, [
          {
            personId: id,
            primaryEmail: emailNorm,
            secondaryEmails: nextEmails.secondaryEmails,
            previousPrimaryEmail: prevPrimaryEmail,
            source: ctx.sourceKind,
          },
        ]);
      }
      const wasWithdrawn = String(existing.consent_state ?? '') === 'withdrawn';
      const isNowWithdrawn = effectiveConsent === 'withdrawn';
      if (wasWithdrawn || isNowWithdrawn) {
        const allAssociatedEmails = [...new Set([...existingEmails.allEmails, ...nextEmails.allEmails])];
        await suppressAllPersonEmailsTx(client, ctx.orgId, [id], {
          reason: 'consent_withdrawn',
          provenance: wasWithdrawn && prevPrimaryEmail !== emailNorm ? `person_email_rename:${ctx.sourceKind}` : `person_update:${ctx.sourceKind}`,
          extraEmails: allAssociatedEmails,
        });
        if (isNowWithdrawn && !wasWithdrawn) {
          await this.enforceWithdrawnConsentSideEffectsTx(client, ctx.orgId, [id]);
        }
      }
      await appendAuditEvent(client, ctx, 'person', id, 'record.updated', computeFieldDiff(existing, updated));
      await opts.beforeCommit?.(client, updated, existing);
      return updated;
    }

    if (meta.kind === 'custom' && meta.objectId) {
      const curVals = (existing.values_json as Record<string, unknown>) ?? {};
      const patchVals =
        patch.values_json && typeof patch.values_json === 'object'
          ? (patch.values_json as Record<string, unknown>)
          : Object.fromEntries(
              Object.entries(patch).filter(
                ([k]) => !['display_name', 'owner_id', 'team_id', 'visibility_scope'].includes(k),
              ),
            );
      const nextVals = { ...curVals, ...patchVals };
      await enforceValidationAndStageGate(client, meta, nextVals, { recordId: id });
      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_custom_records SET
           display_name = $2, owner_id = $3, team_id = $4, visibility_scope = $5,
           values_json = $6::jsonb, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [
          id,
          String(patch.display_name ?? existing.display_name),
          patch.owner_id !== undefined ? patch.owner_id : existing.owner_id,
          patch.team_id !== undefined ? patch.team_id : existing.team_id,
          String(patch.visibility_scope ?? existing.visibility_scope ?? 'org'),
          JSON.stringify(nextVals),
        ],
      );
      const updated = res.rows[0]!;
      await syncCustomFieldIndexes(client, ctx.orgId, meta, id, nextVals);
      await appendAuditEvent(client, ctx, objectSlug, id, 'record.updated', computeFieldDiff(curVals, nextVals));
      await opts.beforeCommit?.(client, updated, existing);
      return updated;
    }

    throw new CrmDomainError(400, 'UNSUPPORTED_OBJECT', `Cannot update '${objectSlug}'`);
  }

  async archiveRecord(
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
    beforeCommit?: BeforeRecordCommit<{ id: string; object_slug: string; archived_at: string }>,
  ): Promise<{ id: string; object_slug: string; archived_at: string }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const meta = await loadObjectMeta(client, objectSlug, ctx.orgId);
      if (!meta) throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);
      const { record: existing } = await this.getRecordTx(client, ctx, objectSlug, recordId, meta);
      const id = String(existing.id);
      const sql =
        meta.kind === 'custom'
          ? `UPDATE public.crm_custom_records
             SET archived_at = now(), updated_at = now()
             WHERE id = $1 AND archived_at IS NULL
             RETURNING archived_at`
          : `UPDATE public.${meta.storageTable}
             SET archived_at = now(), updated_at = now()
             WHERE id = $1 AND archived_at IS NULL
             RETURNING archived_at`;
      const res = await client.query<{ archived_at: string }>(sql, [id]);
      const archivedAt = res.rows[0]?.archived_at;
      if (!archivedAt) {
        throw new CrmDomainError(404, 'RECORD_NOT_FOUND', `${objectSlug} '${recordId}' not found`);
      }
      if (objectSlug === 'person' && String(existing.consent_state ?? '') === 'withdrawn') {
        const existingEmails = extractPersonEmailIdentities(existing);
        await suppressAllPersonEmailsTx(client, ctx.orgId, [id], {
          reason: 'consent_withdrawn',
          provenance: `person_archived:${ctx.sourceKind}`,
          extraEmails: existingEmails.allEmails,
        });
      }
      await appendAuditEvent(client, ctx, objectSlug, id, 'record.archived', {
        archived_at: { before: null, after: archivedAt },
      });
      const archived = { id, object_slug: objectSlug, archived_at: String(archivedAt) };
      await beforeCommit?.(client, archived);
      return archived;
    });
  }

  async upsertByUniqueField(
    ctx: ActorContext,
    objectSlug: string,
    uniqueField: string,
    rawValue: string,
    data: Record<string, unknown>,
    revise?: ReviseUpdate,
    opts?: {
      beforeUpdateMatch?: (objectSlug: string, stored: Record<string, unknown>, patch: Record<string, unknown>) => void;
    },
  ): Promise<{ action: 'created' | 'updated'; record: Record<string, unknown> }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      return this.upsertByUniqueFieldTx(
        client,
        ctx,
        objectSlug,
        uniqueField,
        rawValue,
        data,
        revise,
        opts?.beforeUpdateMatch,
      );
    });
  }

  private async upsertByUniqueFieldTx(
    client: PoolClient,
    ctx: ActorContext,
    objectSlug: string,
    uniqueField: string,
    rawValue: string,
    data: Record<string, unknown>,
    revise?: ReviseUpdate,
    beforeUpdateMatch?: (objectSlug: string, stored: Record<string, unknown>, patch: Record<string, unknown>) => void,
  ): Promise<{ action: 'created' | 'updated'; record: Record<string, unknown> }> {
    const meta = await loadObjectMeta(client, objectSlug, ctx.orgId);
    if (!meta) throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);

    if (objectSlug === 'company' && (uniqueField === 'domain_norm' || uniqueField === 'domain')) {
      const norm = normalizeDomain(rawValue);
      if (!norm) throw new CrmDomainError(422, 'INVALID_UNIQUE_VALUE', `Invalid domain '${rawValue}'`);
      const found = await client.query<{ id: string; currency: string; arr_cents: string | null }>(
        `SELECT id, currency, arr_cents::text FROM public.crm_companies WHERE domain_norm = $1 AND archived_at IS NULL LIMIT 1${revise || beforeUpdateMatch ? ' FOR NO KEY UPDATE' : ''}`,
        [norm],
      );
      if (found.rows[0]) {
        const reconciled = reconcileCsvMoneyForRecord('company', data, found.rows[0]);
        const record = await this.updateMatchTx(
          client,
          ctx,
          'company',
          found.rows[0].id,
          { ...reconciled, domain_norm: norm },
          revise,
          beforeUpdateMatch,
        );
        return { action: 'updated', record };
      }
      const reconciled = reconcileCsvMoneyForRecord('company', data, null);
      const record = await this.createRecordTx(client, ctx, 'company', { ...reconciled, domain_norm: norm });
      return { action: 'created', record };
    }

    if (objectSlug === 'person' && (uniqueField === 'primary_email_norm' || uniqueField === 'email')) {
      const norm = normalizeEmail(rawValue);
      if (!norm) throw new CrmDomainError(422, 'INVALID_UNIQUE_VALUE', `Invalid email '${rawValue}'`);
      const found = await client.query<{ id: string }>(
        `SELECT id FROM public.crm_people WHERE primary_email_norm = $1 AND archived_at IS NULL LIMIT 1 FOR NO KEY UPDATE`,
        [norm],
      );
      if (found.rows[0]) {
        const stickyConsentRevise: ReviseUpdate = (stored, patch) => {
          const next = revise ? revise(stored, patch) : { ...patch };
          if (stored.consent_state === 'withdrawn') {
            next.consent_state = 'withdrawn';
          }
          return next;
        };
        const record = await this.updateMatchTx(
          client,
          ctx,
          'person',
          found.rows[0].id,
          { ...data, primary_email_norm: norm },
          stickyConsentRevise,
          beforeUpdateMatch,
        );
        if (record.consent_state === 'withdrawn') {
          await this.enforceWithdrawnConsentSideEffectsTx(client, ctx.orgId, [String(record.id)]);
        }
        return { action: 'updated', record };
      }
      const record = await this.createRecordTx(client, ctx, 'person', { ...data, primary_email_norm: norm });
      if (record.consent_state === 'withdrawn') {
        await this.enforceWithdrawnConsentSideEffectsTx(client, ctx.orgId, [String(record.id)]);
      }
      return { action: 'created', record };
    }

    if (objectSlug === 'deal' && (uniqueField === 'none' || uniqueField === 'external_id')) {
      const dealMoneyMeta = getCsvRowMoneyMeta(data);
      const { external_id: rawExtField, ...restDeal } = data;
      const dealPatch: Record<string, unknown> = { ...restDeal };
      if (dealMoneyMeta) setCsvRowMoneyMeta(dealPatch, dealMoneyMeta);
      if (typeof dealPatch.stage_slug === 'string') {
        const trimmedStage = dealPatch.stage_slug.trim();
        if (trimmedStage) {
          dealPatch.stage_slug = trimmedStage;
        } else {
          delete dealPatch.stage_slug;
        }
      }
      const extId = (rawValue.trim() || (typeof rawExtField === 'string' ? rawExtField.trim() : '')).trim();
      if (uniqueField === 'none') {
        const title = typeof dealPatch.title === 'string' ? dealPatch.title.trim() : '';
        if (!title) {
          throw new CrmDomainError(422, 'MISSING_DEAL_TITLE', 'Deal row requires a non-empty title');
        }
        dealPatch.title = title;
        if (extId) {
          const cf = asPlainJsonObject(dealPatch.custom_fields);
          const refs = asPlainJsonObject(cf.external_refs);
          dealPatch.custom_fields = {
            ...cf,
            external_id: extId,
            external_refs: { ...refs, generic_id: extId },
          };
        }
        const reconciled = reconcileCsvMoneyForRecord('deal', dealPatch, null);
        const record = await this.createRecordTx(client, ctx, 'deal', reconciled);
        return { action: 'created', record };
      }

      if (!extId) {
        throw new CrmDomainError(422, 'INVALID_UNIQUE_VALUE', `Deal upsert by 'external_id' requires a non-empty external_id`);
      }
      const cf = asPlainJsonObject(dealPatch.custom_fields);
      const refs = asPlainJsonObject(cf.external_refs);
      dealPatch.custom_fields = {
        ...cf,
        external_id: extId,
        external_refs: { ...refs, generic_id: extId },
      };
      const found = await client.query<{ id: string; currency: string; amount_cents: string | null }>(
        `SELECT id, currency, amount_cents::text FROM public.crm_deals
         WHERE archived_at IS NULL
           AND (custom_fields->'external_refs'->>'generic_id' = $1 OR custom_fields->>'external_id' = $1)
         ORDER BY created_at ASC
         LIMIT 1${revise || beforeUpdateMatch ? ' FOR NO KEY UPDATE' : ''}`,
        [extId],
      );
      if (found.rows[0]) {
        const reconciled = reconcileCsvMoneyForRecord('deal', dealPatch, found.rows[0]);
        const record = await this.updateMatchTx(
          client,
          ctx,
          'deal',
          found.rows[0].id,
          reconciled,
          revise,
          beforeUpdateMatch,
        );
        return { action: 'updated', record };
      }
      const title = typeof dealPatch.title === 'string' ? dealPatch.title.trim() : '';
      if (!title) {
        throw new CrmDomainError(422, 'MISSING_DEAL_TITLE', `Deal row for external_id '${extId}' requires a non-empty title`);
      }
      dealPatch.title = title;
      const reconciled = reconcileCsvMoneyForRecord('deal', dealPatch, null);
      const record = await this.createRecordTx(client, ctx, 'deal', reconciled);
      return { action: 'created', record };
    }

    if (meta.kind === 'custom' && meta.objectId) {
      const fieldMeta = meta.customFieldsBySlug.get(uniqueField);
      if (!fieldMeta || !fieldMeta.isUnique) {
        throw new CrmDomainError(422, 'FIELD_NOT_UNIQUE', `Field '${uniqueField}' is not a unique field on '${objectSlug}'`);
      }
      const norm = rawValue.trim().toLowerCase();
      const found = await client.query<{ record_id: string }>(
        `SELECT record_id FROM public.crm_field_unique WHERE object_id = $1 AND field_id = $2 AND norm_value = $3 LIMIT 1`,
        [meta.objectId, fieldMeta.id, norm],
      );
      const mergedData = { ...data, [uniqueField]: rawValue };
      if (found.rows[0]) {
        const record = await this.updateMatchTx(
          client,
          ctx,
          objectSlug,
          found.rows[0].record_id,
          mergedData,
          revise,
          beforeUpdateMatch,
        );
        return { action: 'updated', record };
      }
      const record = await this.createRecordTx(client, ctx, objectSlug, mergedData);
      return { action: 'created', record };
    }

    throw new CrmDomainError(422, 'UNSUPPORTED_UPSERT_FIELD', `Cannot upsert '${objectSlug}' by '${uniqueField}'`);
  }

  private async enforceWithdrawnConsentSideEffectsTx(
    client: PoolClient,
    orgId: string,
    withdrawnIds: string[],
    provenance = 'bulk_import_opt_out',
  ): Promise<void> {
    if (withdrawnIds.length === 0) return;
    await suppressAllPersonEmailsTx(client, orgId, withdrawnIds, {
      reason: 'consent_withdrawn',
      provenance,
    });
    await client.query(
      `UPDATE public.crm_agent_proposals
       SET status = 'expired', updated_at = now()
       WHERE org_id = $1 AND person_id = ANY($2::uuid[]) AND status = 'pending'
         AND (kind IN ('reply_response', 'cadence_send') OR payload_json ? 'from_email')`,
      [orgId, withdrawnIds],
    );
    await client.query(
      `UPDATE public.crm_cadence_runs
       SET status = 'stopped_consent',
           stopped_reason = 'bulk_import_opt_out',
           updated_at = now()
       WHERE person_id = ANY($1::uuid[]) AND status = 'active'`,
      [withdrawnIds],
    );
  }

  private async updateMatchTx(
    client: PoolClient,
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
    patch: Record<string, unknown>,
    revise?: ReviseUpdate,
    beforeUpdateMatch?: (objectSlug: string, stored: Record<string, unknown>, patch: Record<string, unknown>) => void,
  ): Promise<Record<string, unknown>> {
    if (!revise && !beforeUpdateMatch) return this.updateRecordTx(client, ctx, objectSlug, recordId, patch);
    const { record: stored } = await this.getRecordTx(client, ctx, objectSlug, recordId, undefined, {
      forNoKeyUpdate: true,
    });
    beforeUpdateMatch?.(objectSlug, stored, patch);
    return this.updateRecordTx(
      client,
      ctx,
      objectSlug,
      recordId,
      revise ? revise(stored, patch) : patch,
      { lockedExisting: stored },
    );
  }

  /**
   * High-throughput bulk UNNEST upsert for standard company/person tables.
   * Executes in 2 SQL statements (bulk UNNEST upsert + bulk UNNEST audit append) instead of 7*N.
   */
  private async batchUpsertStandardTx(
    client: PoolClient,
    ctx: ActorContext,
    objectSlug: 'company' | 'person',
    entries: Array<{ normKey: string; merged: Record<string, unknown> }>,
  ): Promise<Array<{ key: string; action: 'created' | 'updated'; id: string }>> {
    if (entries.length === 0) return [];
    const meta = await loadObjectMeta(client, objectSlug, ctx.orgId);
    if (!meta) throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);

    let workingEntries = entries;
    if (objectSlug === 'company') {
      const existingCosRes = await client.query<{ domain_norm: string; currency: string; arr_cents: string | null }>(
        `SELECT domain_norm, currency, arr_cents::text
         FROM public.crm_companies
         WHERE archived_at IS NULL AND domain_norm = ANY($1::text[])`,
        [entries.map((e) => e.normKey)],
      );
      const existingByDomain = new Map(existingCosRes.rows.map((r) => [r.domain_norm.toLowerCase(), r]));
      workingEntries = entries.map((e) => ({
        normKey: e.normKey,
        merged: reconcileCsvMoneyForRecord('company', e.merged, existingByDomain.get(e.normKey.toLowerCase()) ?? null),
      }));
    }

    const reqFields = [...meta.customFieldsBySlug.values()].filter((f) => f.isRequired).map((f) => f.slug);
    if (reqFields.length > 0 || meta.validationRules.length > 0) {
      const kernel = await initKernel();
      for (const e of workingEntries) {
        const cfObj = asPlainJsonObject(e.merged.custom_fields);
        const candidate =
          objectSlug === 'company'
            ? { ...cfObj, ...e.merged, domain_norm: e.normKey }
            : { ...cfObj, ...e.merged, primary_email_norm: e.normKey };
        const res = kernel.evaluateStageGate(
          { required_fields: reqFields, required_link_roles: [], rules: meta.validationRules, requires_approval: false },
          candidate,
          [],
        );
        if (res.violations.length > 0) {
          throw new CrmDomainError(
            422,
            'VALIDATION_OR_STAGE_GATE_FAILED',
            res.violations.map((v) => v.message).join('; '),
            { violations: res.violations },
          );
        }
      }
    }

    const hasNonEmptyString = (val: unknown): val is string =>
      typeof val === 'string' && val.trim().length > 0;
    const nullableNonEmptyString = (val: unknown): string | null =>
      hasNonEmptyString(val) ? val.trim() : null;

    if (objectSlug === 'company') {
      const validatedCurrencies = workingEntries.map((e) => requireValidCurrency(e.merged.currency));
      const res = await client.query<{ id: string; domain_norm: string; inserted: boolean }>(
        `INSERT INTO public.crm_companies
          (org_id, name, domain_norm, parent_company_id, industry, arr_cents, currency, owner_id, team_id, visibility_scope, lifecycle_stage, commerce_company_id, cdp_account_id, custom_fields)
         SELECT $1, u.name, u.domain_norm, u.parent_company_id, u.industry, u.arr_cents, u.currency, u.owner_id, u.team_id, u.visibility_scope, u.lifecycle_stage, u.commerce_company_id, u.cdp_account_id, u.custom_fields
         FROM unnest(
           $2::text[], $3::text[], $4::uuid[], $5::text[], $6::bigint[], $7::text[], $8::text[], $9::uuid[], $10::text[], $11::text[], $12::text[], $13::text[], $14::jsonb[]
         ) AS u(name, domain_norm, parent_company_id, industry, arr_cents, currency, owner_id, team_id, visibility_scope, lifecycle_stage, commerce_company_id, cdp_account_id, custom_fields)
         ON CONFLICT (org_id, domain_norm) WHERE domain_norm IS NOT NULL AND archived_at IS NULL
         DO UPDATE SET
           name = CASE WHEN EXCLUDED.domain_norm = ANY($15::text[])
             THEN EXCLUDED.name ELSE public.crm_companies.name END,
           parent_company_id = COALESCE(EXCLUDED.parent_company_id, public.crm_companies.parent_company_id),
           industry = COALESCE(EXCLUDED.industry, public.crm_companies.industry),
           arr_cents = COALESCE(EXCLUDED.arr_cents, public.crm_companies.arr_cents),
           currency = CASE WHEN EXCLUDED.domain_norm = ANY($16::text[])
             THEN EXCLUDED.currency ELSE public.crm_companies.currency END,
           owner_id = CASE WHEN EXCLUDED.domain_norm = ANY($17::text[])
             THEN EXCLUDED.owner_id ELSE public.crm_companies.owner_id END,
           team_id = COALESCE(EXCLUDED.team_id, public.crm_companies.team_id),
           visibility_scope = CASE WHEN EXCLUDED.domain_norm = ANY($18::text[])
             THEN EXCLUDED.visibility_scope ELSE public.crm_companies.visibility_scope END,
           lifecycle_stage = CASE WHEN EXCLUDED.domain_norm = ANY($19::text[])
             THEN EXCLUDED.lifecycle_stage ELSE public.crm_companies.lifecycle_stage END,
           commerce_company_id = COALESCE(EXCLUDED.commerce_company_id, public.crm_companies.commerce_company_id),
           cdp_account_id = COALESCE(EXCLUDED.cdp_account_id, public.crm_companies.cdp_account_id),
           custom_fields = ${buildImmutableCustomFieldsMergeSql('public.crm_companies')},
           updated_at = now()
         RETURNING id, domain_norm, (xmax = 0) AS inserted`,
        [
          ctx.orgId,
          workingEntries.map((e) => nullableNonEmptyString(e.merged.name) ?? 'Untitled Company'),
          workingEntries.map((e) => e.normKey),
          workingEntries.map((e) => (e.merged.parent_company_id ? String(e.merged.parent_company_id) : null)),
          workingEntries.map((e) => nullableNonEmptyString(e.merged.industry)),
          workingEntries.map((e) => (e.merged.arr_cents !== undefined && e.merged.arr_cents !== null && e.merged.arr_cents !== '' ? Number(e.merged.arr_cents) : null)),
          validatedCurrencies,
          workingEntries.map((e) => nullableNonEmptyString(e.merged.owner_id) ?? ctx.actorId),
          workingEntries.map((e) => (e.merged.team_id ? String(e.merged.team_id) : null)),
          workingEntries.map((e) => nullableNonEmptyString(e.merged.visibility_scope) ?? 'org'),
          workingEntries.map((e) => nullableNonEmptyString(e.merged.lifecycle_stage) ?? 'prospect'),
          workingEntries.map((e) => nullableNonEmptyString(e.merged.commerce_company_id)),
          workingEntries.map((e) => nullableNonEmptyString(e.merged.cdp_account_id)),
          workingEntries.map((e) => JSON.stringify(e.merged.custom_fields ?? {})),
          workingEntries.filter((e) => hasNonEmptyString(e.merged.name)).map((e) => e.normKey),
          workingEntries.filter((e) => hasNonEmptyString(e.merged.currency)).map((e) => e.normKey),
          workingEntries.filter((e) => hasNonEmptyString(e.merged.owner_id)).map((e) => e.normKey),
          workingEntries.filter((e) => hasNonEmptyString(e.merged.visibility_scope)).map((e) => e.normKey),
          workingEntries.filter((e) => hasNonEmptyString(e.merged.lifecycle_stage)).map((e) => e.normKey),
        ],
      );

      await client.query(
        `INSERT INTO public.crm_audit_events
          (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
         SELECT $1, 'company', u.id, u.action, $5, $6, $7, $8, u.changes
         FROM unnest($2::uuid[], $3::text[], $4::jsonb[]) AS u(id, action, changes)`,
        [
          ctx.orgId,
          res.rows.map((r) => r.id),
          res.rows.map((r) => (r.inserted ? 'record.created' : 'record.updated')),
          res.rows.map((r) => JSON.stringify({ domain_norm: r.domain_norm })),
          ctx.sourceKind,
          ctx.actorKind,
          ctx.actorId,
          ctx.ledgerReceiptId ?? null,
        ],
      );

      const byKey = new Map(res.rows.map((r) => [r.domain_norm.toLowerCase(), r]));
      return workingEntries.map((e) => {
        const r = byKey.get(e.normKey)!;
        return { key: e.normKey, action: r.inserted ? 'created' : 'updated', id: r.id };
      });
    }

    const extractedByEntry = entries.map((e) =>
      extractPersonEmailIdentities({
        primary_email_norm: e.normKey,
        emails_json: e.merged.emails_json,
        custom_fields: e.merged.custom_fields,
      }),
    );
    const allIncomingEmails = [...new Set(extractedByEntry.flatMap((x) => x.allEmails))];
    const suppressedEmails = await findSuppressedEmailsTx(client, allIncomingEmails);
    const resolvedConsents = entries.map((e, idx) => {
      const baseConsent = personConsent(e.merged.consent_state);
      if (baseConsent === 'withdrawn') return 'withdrawn';
      const entryEmails = extractedByEntry[idx]!.allEmails;
      if (entryEmails.some((em) => suppressedEmails.has(em))) return 'withdrawn';
      return baseConsent;
    });

    const res = await client.query<{ id: string; primary_email_norm: string; consent_state: string; inserted: boolean }>(
      `INSERT INTO public.crm_people
        (org_id, first_name, last_name, primary_email_norm, emails_json, title, company_id, owner_id, team_id, visibility_scope, relationship_score, cdp_profile_id, custom_fields, consent_state)
       SELECT $1, u.first_name, u.last_name, u.email, u.emails_json, u.title, u.company_id, u.owner_id, u.team_id, u.visibility_scope, u.relationship_score, u.cdp_profile_id, u.custom_fields, u.consent_state
       FROM unnest(
         $2::text[], $3::text[], $4::text[], $5::jsonb[], $6::text[], $7::uuid[], $8::text[], $9::uuid[], $10::text[], $11::smallint[], $12::text[], $13::jsonb[], $14::text[]
       ) AS u(first_name, last_name, email, emails_json, title, company_id, owner_id, team_id, visibility_scope, relationship_score, cdp_profile_id, custom_fields, consent_state)
       ON CONFLICT (org_id, primary_email_norm) WHERE primary_email_norm IS NOT NULL AND archived_at IS NULL
       DO UPDATE SET
         first_name = COALESCE(EXCLUDED.first_name, public.crm_people.first_name),
         last_name = COALESCE(EXCLUDED.last_name, public.crm_people.last_name),
         emails_json = COALESCE((
           SELECT jsonb_agg(DISTINCT v ORDER BY v)
           FROM jsonb_array_elements_text(
             COALESCE(public.crm_people.emails_json, '[]'::jsonb) || COALESCE(EXCLUDED.emails_json, '[]'::jsonb)
           ) AS t(v)
         ), '[]'::jsonb),
         title = COALESCE(EXCLUDED.title, public.crm_people.title),
         company_id = COALESCE(EXCLUDED.company_id, public.crm_people.company_id),
         owner_id = CASE WHEN EXCLUDED.primary_email_norm = ANY($15::text[])
           THEN EXCLUDED.owner_id ELSE public.crm_people.owner_id END,
         team_id = COALESCE(EXCLUDED.team_id, public.crm_people.team_id),
         visibility_scope = CASE WHEN EXCLUDED.primary_email_norm = ANY($16::text[])
           THEN EXCLUDED.visibility_scope ELSE public.crm_people.visibility_scope END,
         relationship_score = CASE WHEN EXCLUDED.relationship_score > 0 THEN EXCLUDED.relationship_score ELSE public.crm_people.relationship_score END,
         cdp_profile_id = COALESCE(EXCLUDED.cdp_profile_id, public.crm_people.cdp_profile_id),
         consent_state = CASE
           WHEN public.crm_people.consent_state = 'withdrawn' OR EXCLUDED.consent_state = 'withdrawn' THEN 'withdrawn'
           ELSE COALESCE(NULLIF(EXCLUDED.consent_state, 'unknown'), public.crm_people.consent_state)
         END,
         custom_fields = ${buildImmutableCustomFieldsMergeSql('public.crm_people')},
         updated_at = now()
       RETURNING id, primary_email_norm, consent_state, (xmax = 0) AS inserted`,
      [
        ctx.orgId,
        entries.map((e) => nullableNonEmptyString(e.merged.first_name)),
        entries.map((e) => nullableNonEmptyString(e.merged.last_name)),
        entries.map((e) => e.normKey),
        extractedByEntry.map((x) => JSON.stringify(x.allEmails)),
        entries.map((e) => nullableNonEmptyString(e.merged.title)),
        entries.map((e) => (e.merged.company_id ? String(e.merged.company_id) : null)),
        entries.map((e) => nullableNonEmptyString(e.merged.owner_id) ?? ctx.actorId),
        entries.map((e) => (e.merged.team_id ? String(e.merged.team_id) : null)),
        entries.map((e) => nullableNonEmptyString(e.merged.visibility_scope) ?? 'org'),
        entries.map((e) => Number(e.merged.relationship_score ?? 0)),
        entries.map((e) => nullableNonEmptyString(e.merged.cdp_profile_id)),
        entries.map((e) => JSON.stringify(e.merged.custom_fields ?? {})),
        resolvedConsents,
        entries.filter((e) => hasNonEmptyString(e.merged.owner_id)).map((e) => e.normKey),
        entries.filter((e) => hasNonEmptyString(e.merged.visibility_scope)).map((e) => e.normKey),
      ],
    );

    const byKey = new Map(res.rows.map((r) => [r.primary_email_norm.toLowerCase(), r]));
    await syncContactEmailIdentitiesTx(
      client,
      ctx.orgId,
      entries.map((e, idx) => ({
        personId: byKey.get(e.normKey)!.id,
        primaryEmail: e.normKey,
        secondaryEmails: extractedByEntry[idx]!.secondaryEmails,
        source: ctx.sourceKind,
      })),
    );

    const withdrawnIds = res.rows.filter((r) => r.consent_state === 'withdrawn').map((r) => r.id);
    if (withdrawnIds.length > 0) {
      await this.enforceWithdrawnConsentSideEffectsTx(client, ctx.orgId, withdrawnIds, `bulk_upsert:${ctx.sourceKind}`);
    }

    await client.query(
      `INSERT INTO public.crm_audit_events
        (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
       SELECT $1, 'person', u.id, u.action, $5, $6, $7, $8, u.changes
       FROM unnest($2::uuid[], $3::text[], $4::jsonb[]) AS u(id, action, changes)`,
      [
        ctx.orgId,
        res.rows.map((r) => r.id),
        res.rows.map((r) => (r.inserted ? 'record.created' : 'record.updated')),
        res.rows.map((r) => JSON.stringify({ primary_email_norm: r.primary_email_norm, consent_state: r.consent_state })),
        ctx.sourceKind,
        ctx.actorKind,
        ctx.actorId,
        ctx.ledgerReceiptId ?? null,
      ],
    );

    return entries.map((e) => {
      const r = byKey.get(e.normKey)!;
      return { key: e.normKey, action: r.inserted ? 'created' : 'updated', id: r.id };
    });
  }

  private async batchUpsertCustomTx(
    client: PoolClient,
    ctx: ActorContext,
    meta: LoadedObjectMeta,
    uniqueFieldId: string,
    uniqueField: string,
    entries: Array<{ normKey: string; rawKey: string; merged: Record<string, unknown> }>,
  ): Promise<Array<{ key: string; action: 'created' | 'updated'; id: string }>> {
    if (entries.length === 0 || !meta.objectId) return [];

    const reqFields = [...meta.customFieldsBySlug.values()].filter((f) => f.isRequired).map((f) => f.slug);
    if (reqFields.length > 0 || meta.validationRules.length > 0) {
      const kernel = await initKernel();
      for (const e of entries) {
        const candidate = { ...e.merged, [uniqueField]: e.rawKey };
        const res = kernel.evaluateStageGate(
          { required_fields: reqFields, required_link_roles: [], rules: meta.validationRules, requires_approval: false },
          candidate,
          [],
        );
        if (res.violations.length > 0) {
          throw new CrmDomainError(
            422,
            'VALIDATION_OR_STAGE_GATE_FAILED',
            res.violations.map((v) => v.message).join('; '),
            { violations: res.violations },
          );
        }
      }
    }

    const existingRes = await client.query<{ norm_value: string; record_id: string }>(
      `SELECT norm_value, record_id
       FROM public.crm_field_unique
       WHERE object_id = $1 AND field_id = $2 AND norm_value = ANY($3::text[])`,
      [meta.objectId, uniqueFieldId, entries.map((e) => e.normKey)],
    );
    const existingIdByNorm = new Map(existingRes.rows.map((r) => [r.norm_value, r.record_id]));

    const toUpdate: Array<{ id: string; normKey: string; displayName: string | null; values: Record<string, unknown> }> = [];
    const toInsert: Array<{ normKey: string; displayName: string; ownerId: string; visibility: string; values: Record<string, unknown> }> = [];

    for (const e of entries) {
      const { display_name, owner_id, team_id: _teamId, visibility_scope, ...rest } = e.merged;
      const values: Record<string, unknown> = { ...rest, [uniqueField]: e.rawKey };
      const existingId = existingIdByNorm.get(e.normKey);
      if (existingId) {
        toUpdate.push({
          id: existingId,
          normKey: e.normKey,
          displayName: typeof display_name === 'string' && display_name.trim() ? display_name.trim() : null,
          values,
        });
      } else {
        toInsert.push({
          normKey: e.normKey,
          displayName:
            typeof display_name === 'string' && display_name.trim()
              ? display_name.trim()
              : String(e.rawKey),
          ownerId: typeof owner_id === 'string' && owner_id.trim() ? owner_id.trim() : ctx.actorId,
          visibility: typeof visibility_scope === 'string' && visibility_scope.trim() ? visibility_scope.trim() : 'org',
          values,
        });
      }
    }

    const syncedRows: Array<{ id: string; action: 'created' | 'updated'; normKey: string; values: Record<string, unknown> }> = [];

    if (toUpdate.length > 0) {
      const updRes = await client.query<{ id: string; values_json: Record<string, unknown> }>(
        `UPDATE public.crm_custom_records AS r
         SET display_name = COALESCE(u.display_name, r.display_name),
             values_json = r.values_json || u.values_json,
             updated_at = now()
         FROM unnest($1::uuid[], $2::text[], $3::jsonb[]) AS u(id, display_name, values_json)
         WHERE r.id = u.id AND r.object_id = $4 AND r.archived_at IS NULL
         RETURNING r.id, r.values_json`,
        [
          toUpdate.map((u) => u.id),
          toUpdate.map((u) => u.displayName),
          toUpdate.map((u) => JSON.stringify(u.values)),
          meta.objectId,
        ],
      );
      const updById = new Map(updRes.rows.map((r) => [r.id, r.values_json]));
      for (const u of toUpdate) {
        const mergedVals = updById.get(u.id) ?? u.values;
        syncedRows.push({ id: u.id, action: 'updated', normKey: u.normKey, values: mergedVals });
      }
    }

    if (toInsert.length > 0) {
      const insRes = await client.query<{ id: string; ord: number }>(
        `WITH src AS (
           SELECT u.ord, u.display_name, u.owner_id, u.visibility, u.values_json
           FROM unnest($2::int[], $3::text[], $4::text[], $5::text[], $6::jsonb[])
             AS u(ord, display_name, owner_id, visibility, values_json)
         ),
         ins AS (
           INSERT INTO public.crm_custom_records (org_id, object_id, display_name, owner_id, visibility_scope, values_json)
           SELECT $1, $7, src.display_name, src.owner_id, src.visibility, src.values_json
           FROM src
           ORDER BY src.ord
           RETURNING id
         )
         SELECT id, row_number() OVER () - 1 AS ord FROM ins`,
        [
          ctx.orgId,
          toInsert.map((_, i) => i),
          toInsert.map((r) => r.displayName),
          toInsert.map((r) => r.ownerId),
          toInsert.map((r) => r.visibility),
          toInsert.map((r) => JSON.stringify(r.values)),
          meta.objectId,
        ],
      );
      const insertedUniqueRecIds: string[] = [];
      const insertedUniqueNorms: string[] = [];
      for (let i = 0; i < insRes.rows.length; i++) {
        const id = insRes.rows[i]!.id;
        const item = toInsert[i]!;
        insertedUniqueRecIds.push(id);
        insertedUniqueNorms.push(item.normKey);
        syncedRows.push({ id, action: 'created', normKey: item.normKey, values: item.values });
      }

      // Sync primary unique field for inserted rows in one UNNEST
      await client.query(
        `INSERT INTO public.crm_field_unique (org_id, object_id, field_id, norm_value, record_id)
         SELECT $1, $2, $3, u.norm_value, u.record_id
         FROM unnest($4::text[], $5::uuid[]) AS u(norm_value, record_id)`,
        [ctx.orgId, meta.objectId, uniqueFieldId, insertedUniqueNorms, insertedUniqueRecIds],
      );
    }

    // Sync any extra unique fields (when custom object has >1 unique field) in O(1) UNNEST queries
    const extraUniqueFields = [...meta.customFieldsBySlug.values()].filter(
      (f) => f.isUnique && f.id !== uniqueFieldId,
    );
    if (extraUniqueFields.length > 0 && syncedRows.length > 0) {
      if (toUpdate.length > 0) {
        await client.query(
          `DELETE FROM public.crm_field_unique
           WHERE org_id = $1 AND object_id = $2
             AND record_id = ANY($3::uuid[])
             AND field_id = ANY($4::uuid[])`,
          [
            ctx.orgId,
            meta.objectId,
            toUpdate.map((u) => u.id),
            extraUniqueFields.map((f) => f.id),
          ],
        );
      }
      const extraFieldIds: string[] = [];
      const extraNorms: string[] = [];
      const extraRecIds: string[] = [];
      for (const row of syncedRows) {
        for (const field of extraUniqueFields) {
          const raw = row.values[field.slug];
          if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
            extraFieldIds.push(field.id);
            extraNorms.push(String(raw).trim().toLowerCase());
            extraRecIds.push(row.id);
          }
        }
      }
      if (extraFieldIds.length > 0) {
        await client.query(
          `INSERT INTO public.crm_field_unique (org_id, object_id, field_id, norm_value, record_id)
           SELECT $1, $2, u.field_id, u.norm_value, u.record_id
           FROM unnest($3::uuid[], $4::text[], $5::uuid[]) AS u(field_id, norm_value, record_id)`,
          [ctx.orgId, meta.objectId, extraFieldIds, extraNorms, extraRecIds],
        );
      }
    }

    // Bulk sync indexed custom fields for all created/updated rows in 1 UNNEST statement
    const indexedFields = [...meta.customFieldsBySlug.values()].filter((f) => f.isIndexed);
    if (indexedFields.length > 0 && syncedRows.length > 0) {
      const fiFieldIds: string[] = [];
      const fiRecIds: string[] = [];
      const fiTexts: (string | null)[] = [];
      const fiNums: (number | null)[] = [];
      const fiTs: (string | null)[] = [];
      const fiBools: (boolean | null)[] = [];
      const fiUuids: (string | null)[] = [];
      for (const row of syncedRows) {
        for (const field of indexedFields) {
          const raw = row.values[field.slug];
          fiFieldIds.push(field.id);
          fiRecIds.push(row.id);
          if (raw === undefined || raw === null || raw === '') {
            fiTexts.push(null); fiNums.push(null); fiTs.push(null); fiBools.push(null); fiUuids.push(null);
          } else if (['number', 'money'].includes(field.fieldType)) {
            fiTexts.push(null); fiNums.push(Number(raw)); fiTs.push(null); fiBools.push(null); fiUuids.push(null);
          } else if (['date', 'timestamptz'].includes(field.fieldType)) {
            fiTexts.push(null); fiNums.push(null); fiTs.push(String(raw)); fiBools.push(null); fiUuids.push(null);
          } else if (field.fieldType === 'boolean') {
            fiTexts.push(null); fiNums.push(null); fiTs.push(null); fiBools.push(Boolean(raw)); fiUuids.push(null);
          } else if (field.fieldType === 'uuid') {
            fiTexts.push(null); fiNums.push(null); fiTs.push(null); fiBools.push(null); fiUuids.push(String(raw));
          } else {
            fiTexts.push(String(raw)); fiNums.push(null); fiTs.push(null); fiBools.push(null); fiUuids.push(null);
          }
        }
      }
      await client.query(
        `INSERT INTO public.crm_field_index (org_id, object_id, field_id, record_id, val_text, val_num, val_ts, val_bool, val_uuid)
         SELECT $1, $2, u.field_id, u.record_id, u.val_text, u.val_num, u.val_ts, u.val_bool, u.val_uuid
         FROM unnest($3::uuid[], $4::uuid[], $5::text[], $6::numeric[], $7::timestamptz[], $8::boolean[], $9::uuid[])
           AS u(field_id, record_id, val_text, val_num, val_ts, val_bool, val_uuid)
         ON CONFLICT (org_id, object_id, field_id, record_id)
         DO UPDATE SET
           val_text = EXCLUDED.val_text,
           val_num  = EXCLUDED.val_num,
           val_ts   = EXCLUDED.val_ts,
           val_bool = EXCLUDED.val_bool,
           val_uuid = EXCLUDED.val_uuid`,
        [ctx.orgId, meta.objectId, fiFieldIds, fiRecIds, fiTexts, fiNums, fiTs, fiBools, fiUuids],
      );
    }

    // Bulk audit append in 1 UNNEST statement
    if (syncedRows.length > 0) {
      await client.query(
        `INSERT INTO public.crm_audit_events
          (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
         SELECT $1, $2, u.id, u.action, $6, $7, $8, $9, u.changes
         FROM unnest($3::uuid[], $4::text[], $5::jsonb[]) AS u(id, action, changes)`,
        [
          ctx.orgId,
          meta.slug,
          syncedRows.map((r) => r.id),
          syncedRows.map((r) => (r.action === 'created' ? 'record.created' : 'record.updated')),
          syncedRows.map((r) => JSON.stringify({ [uniqueField]: r.normKey })),
          ctx.sourceKind,
          ctx.actorKind,
          ctx.actorId,
          ctx.ledgerReceiptId ?? null,
        ],
      );
    }

    const byKey = new Map(syncedRows.map((r) => [r.normKey, r]));
    return entries.map((e) => {
      const r = byKey.get(e.normKey)!;
      return { key: e.normKey, action: r.action, id: r.id };
    });
  }

  /**
   * Duplicate-safe Batch Upsert (fixes HubSpot's intra-batch DUPLICATE_ID 400 failure):
   * deterministically coalesces duplicate normalized keys in order within one transaction.
   */
  async batchUpsert(
    ctx: ActorContext,
    objectSlug: string,
    uniqueField: string,
    records: Record<string, unknown>[],
  ): Promise<{
    coalescedInputCount: number;
    results: Array<{ key: string; action: 'created' | 'updated'; id: string }>;
  }> {
    const isCompanyDomain = objectSlug === 'company' && (uniqueField === 'domain_norm' || uniqueField === 'domain');
    const isPersonEmail = objectSlug === 'person' && (uniqueField === 'primary_email_norm' || uniqueField === 'email');
    const isDealCreateOnly = objectSlug === 'deal' && uniqueField === 'none';
    const isDealExternalId = objectSlug === 'deal' && uniqueField === 'external_id';

    const coalesced = new Map<string, { raw: string; merged: Record<string, unknown> }>();
    for (let idx = 0; idx < records.length; idx++) {
      const rec = records[idx]!;
      if (isDealCreateOnly) {
        const copy: Record<string, unknown> = { ...rec };
        const recMoneyMeta = getCsvRowMoneyMeta(rec);
        if (recMoneyMeta) setCsvRowMoneyMeta(copy, recMoneyMeta);
        coalesced.set(`create:${idx}`, { raw: '', merged: copy });
        continue;
      }
      const rawVal = rec[uniqueField];
      if (typeof rawVal !== 'string' || !rawVal.trim()) {
        throw new CrmDomainError(422, 'MISSING_UNIQUE_FIELD', `Every batch record must provide string '${uniqueField}'`);
      }
      const normKey = isCompanyDomain
        ? normalizeDomain(rawVal)
        : isPersonEmail
          ? normalizeEmail(rawVal)
          : isDealExternalId
            ? rawVal.trim()
            : rawVal.trim().toLowerCase();
      if (!normKey) {
        throw new CrmDomainError(422, 'INVALID_UNIQUE_VALUE', `Invalid ${uniqueField} '${rawVal}'`);
      }
      const prev = coalesced.get(normKey);
      coalesced.set(normKey, {
        raw: rawVal,
        merged: mergeImportFields(prev?.merged, rec, isPersonEmail),
      });
    }

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      if (isCompanyDomain || isPersonEmail) {
        const entries = [...coalesced.entries()].map(([normKey, entry]) => ({ normKey, merged: entry.merged }));
        const results = await this.batchUpsertStandardTx(
          client,
          ctx,
          isCompanyDomain ? 'company' : 'person',
          entries,
        );
        return { coalescedInputCount: records.length - coalesced.size, results };
      }

      const customMeta = await loadObjectMeta(client, objectSlug, ctx.orgId);
      const uniqueFieldMeta =
        customMeta?.kind === 'custom' ? customMeta.customFieldsBySlug.get(uniqueField) : undefined;
      const extraUniqueFields =
        customMeta?.kind === 'custom'
          ? [...customMeta.customFieldsBySlug.values()].filter((f) => f.isUnique && f.slug !== uniqueField)
          : [];

      if (
        customMeta?.kind === 'custom' &&
        customMeta.objectId &&
        uniqueFieldMeta?.isUnique &&
        extraUniqueFields.length === 0
      ) {
        const entries = [...coalesced.entries()].map(([normKey, entry]) => ({
          normKey,
          rawKey: entry.raw,
          merged: entry.merged,
        }));
        const results = await this.batchUpsertCustomTx(
          client,
          ctx,
          customMeta,
          uniqueFieldMeta.id,
          uniqueField,
          entries,
        );
        return { coalescedInputCount: records.length - coalesced.size, results };
      }

      const results: Array<{ key: string; action: 'created' | 'updated'; id: string }> = [];
      for (const [key, entry] of coalesced) {
        const out = await this.upsertByUniqueFieldTx(
          client,
          ctx,
          objectSlug,
          uniqueField,
          entry.raw,
          entry.merged,
        );
        results.push({ key, action: out.action, id: String(out.record.id) });
      }
      return { coalescedInputCount: records.length - coalesced.size, results };
    });
  }

  /**
   * Atomic Composite Multi-Object Write (Salesforce Composite + Zoho rollback_on_fail):
   * executes up to 25 dependent operations with `@refId.field` substitution in ONE Postgres transaction.
   */
  async executeComposite(
    ctx: ActorContext,
    req: CompositeRequest,
    opts?: {
      beforeUpdateMatch?: (objectSlug: string, stored: Record<string, unknown>, patch: Record<string, unknown>) => void;
      maskIntermediateResult?: (objectSlug: string, row: Record<string, unknown>) => Record<string, unknown>;
      assertWriteAllowed?: (objectSlug: string, resolvedData: Record<string, unknown>) => void;
    },
  ): Promise<{ results: Record<string, Record<string, unknown>> }> {
    const resolveRefs = (
      val: unknown,
      results: Record<string, Record<string, unknown>>,
    ): unknown => {
      if (typeof val === 'string' && val.startsWith('@')) {
        const dot = val.indexOf('.');
        const refId = dot === -1 ? val.slice(1) : val.slice(1, dot);
        const field = dot === -1 ? 'id' : val.slice(dot + 1);
        const target = results[refId];
        if (!target || !(field in target)) {
          throw new CrmDomainError(422, 'UNRESOLVED_COMPOSITE_REF', `Composite reference '${val}' could not be resolved`);
        }
        return target[field];
      }
      if (Array.isArray(val)) return val.map((item) => resolveRefs(item, results));
      if (val && typeof val === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          out[k] = resolveRefs(v, results);
        }
        return out;
      }
      return val;
    };

    const maskResult = (objectSlug: string, row: Record<string, unknown>): Record<string, unknown> =>
      opts?.maskIntermediateResult ? opts.maskIntermediateResult(objectSlug, row) : row;

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const results: Record<string, Record<string, unknown>> = {};
      for (const op of req.operations) {
        const resolvedData = resolveRefs(op.data, results) as Record<string, unknown>;
        if (op.op === 'create') {
          if (!op.object) throw new CrmDomainError(422, 'MISSING_OBJECT', `Op '${op.refId}' requires object`);
          opts?.assertWriteAllowed?.(op.object, resolvedData);
          const created = await this.createRecordTx(client, ctx, op.object, resolvedData);
          results[op.refId] = maskResult(op.object, created);
        } else if (op.op === 'upsert') {
          if (!op.object || !op.uniqueField) {
            throw new CrmDomainError(422, 'MISSING_UPSERT_FIELDS', `Op '${op.refId}' requires object and uniqueField`);
          }
          opts?.assertWriteAllowed?.(op.object, resolvedData);
          const rawVal = String(resolvedData[op.uniqueField] ?? '');
          const upserted = await this.upsertByUniqueFieldTx(
            client,
            ctx,
            op.object,
            op.uniqueField,
            rawVal,
            resolvedData,
            undefined,
            opts?.beforeUpdateMatch,
          );
          results[op.refId] = maskResult(op.object, upserted.record);
        } else if (op.op === 'update') {
          if (!op.object || !op.recordId) {
            throw new CrmDomainError(422, 'MISSING_UPDATE_TARGET', `Op '${op.refId}' requires object and recordId`);
          }
          opts?.assertWriteAllowed?.(op.object, resolvedData);
          const resolvedId = String(resolveRefs(op.recordId, results));
          const updated = await this.updateMatchTx(
            client,
            ctx,
            op.object,
            resolvedId,
            resolvedData,
            undefined,
            opts?.beforeUpdateMatch,
          );
          results[op.refId] = maskResult(op.object, updated);
        } else if (op.op === 'link') {
          results[op.refId] = await this.createLinkTx(client, ctx, {
            relation_slug: String(resolvedData.relation_slug),
            source_object_slug: String(resolvedData.source_object_slug),
            source_record_id: String(resolvedData.source_record_id),
            target_object_slug: String(resolvedData.target_object_slug),
            target_record_id: String(resolvedData.target_record_id),
            role: resolvedData.role ? String(resolvedData.role) : undefined,
            metadata: (resolvedData.metadata as Record<string, unknown>) ?? {},
          });
        }
      }
      return { results };
    });
  }

  async createLink(
    ctx: ActorContext,
    input: {
      relation_slug: string;
      source_object_slug: string;
      source_record_id: string;
      target_object_slug: string;
      target_record_id: string;
      role?: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => this.createLinkTx(client, ctx, input));
  }

  private async createLinkTx(
    client: PoolClient,
    ctx: ActorContext,
    input: {
      relation_slug: string;
      source_object_slug: string;
      source_record_id: string;
      target_object_slug: string;
      target_record_id: string;
      role?: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<Record<string, unknown>> {
    const res = await client.query<Record<string, unknown>>(
      `INSERT INTO public.crm_record_links
        (org_id, relation_slug, source_object_slug, source_record_id, target_object_slug, target_record_id, role, metadata_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
       ON CONFLICT (org_id, relation_slug, source_record_id, target_record_id)
       DO UPDATE SET role = EXCLUDED.role, metadata_json = EXCLUDED.metadata_json
       RETURNING *`,
      [
        ctx.orgId,
        input.relation_slug,
        input.source_object_slug,
        input.source_record_id,
        input.target_object_slug,
        input.target_record_id,
        input.role ?? null,
        JSON.stringify(input.metadata ?? {}),
      ],
    );
    return res.rows[0]!;
  }

  async deleteLink(ctx: ActorContext, linkId: string): Promise<{ id: string; deleted: boolean }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<{ id: string }>(
        `DELETE FROM public.crm_record_links WHERE id = $1 RETURNING id`,
        [linkId],
      );
      if (res.rowCount === 0) {
        throw new CrmDomainError(404, 'LINK_NOT_FOUND', `Record link '${linkId}' not found`);
      }
      return { id: String(res.rows[0]!.id), deleted: true };
    });
  }

  /**
   * Reversible record merge: locks winner & loser in deterministic UUID order, snapshots pre-merge state,
   * repoints all links, activities, tasks, list entries, child FKs, and email identities, and records a redirect tombstone.
   */
  async mergeRecords(
    ctx: ActorContext,
    objectSlug: string,
    winnerId: string,
    loserId: string,
    reason?: string,
    winningFields?: Record<string, unknown>,
  ): Promise<MergeRecordsReversibleResult> {
    return mergeRecordsReversible(this.pool, ctx, {
      objectSlug,
      winnerId,
      loserId,
      reason,
      winningFields,
    });
  }

  async listViews(ctx: ActorContext, objectSlug?: string): Promise<Array<Record<string, unknown>>> {
    const res = objectSlug
      ? await withOrgReadQuery<Record<string, unknown>>(
          this.pool,
          ctx.orgId,
          `SELECT id, slug, name, object_slug, view_type, filter_ast_json, sort_json, columns_config_json, visibility, created_at, updated_at
           FROM public.crm_views
           WHERE object_slug = $1
           ORDER BY name ASC`,
          [objectSlug],
        )
      : await withOrgReadQuery<Record<string, unknown>>(
          this.pool,
          ctx.orgId,
          `SELECT id, slug, name, object_slug, view_type, filter_ast_json, sort_json, columns_config_json, visibility, created_at, updated_at
           FROM public.crm_views
           ORDER BY object_slug ASC, name ASC`,
        );
    return res.rows;
  }

  async upsertView(
    ctx: ActorContext,
    input: {
      slug: string;
      name: string;
      object_slug: string;
      view_type?: 'table' | 'kanban' | 'calendar';
      filter_ast_json?: unknown;
      sort_json?: unknown;
      columns_config_json?: unknown;
      visibility?: 'private' | 'team' | 'workspace';
    },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const hasColumnsConfig = input.columns_config_json !== undefined;
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_views (org_id, slug, name, object_slug, view_type, filter_ast_json, sort_json, columns_config_json, visibility)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9)
         ON CONFLICT (org_id, slug) DO UPDATE SET
           name = EXCLUDED.name,
           object_slug = EXCLUDED.object_slug,
           view_type = EXCLUDED.view_type,
           filter_ast_json = EXCLUDED.filter_ast_json,
           sort_json = EXCLUDED.sort_json,
           columns_config_json = CASE WHEN $10::boolean THEN EXCLUDED.columns_config_json ELSE public.crm_views.columns_config_json END,
           visibility = EXCLUDED.visibility,
           updated_at = now()
         RETURNING id, slug, name, object_slug, view_type, filter_ast_json, sort_json, columns_config_json, visibility, created_at, updated_at`,
        [
          ctx.orgId,
          input.slug,
          input.name,
          input.object_slug,
          input.view_type ?? 'table',
          input.filter_ast_json ? JSON.stringify(input.filter_ast_json) : null,
          input.sort_json ? JSON.stringify(input.sort_json) : null,
          input.columns_config_json ? JSON.stringify(input.columns_config_json) : null,
          input.visibility ?? 'workspace',
          hasColumnsConfig,
        ],
      );
      return res.rows[0]!;
    });
  }

  async deleteView(ctx: ActorContext, slug: string): Promise<{ slug: string; deleted: boolean }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(
        `DELETE FROM public.crm_views WHERE slug = $1 RETURNING slug`,
        [slug],
      );
      if (res.rowCount === 0) {
        throw new CrmDomainError(404, 'VIEW_NOT_FOUND', `Saved view '${slug}' not found`);
      }
      return { slug, deleted: true };
    });
  }

  async findDuplicateCandidates(
    ctx: ActorContext,
    objectSlug: string,
    opts: { minScoreBps?: number; limit?: number } = {},
  ): Promise<
    Array<{
      object_slug: string;
      score_bps: number;
      match_band: string;
      reason: string;
      winner: Record<string, unknown>;
      loser: Record<string, unknown>;
      differing_fields: string[];
    }>
  > {
    if (objectSlug !== 'company' && objectSlug !== 'person') {
      return [];
    }
    const minScoreBps = Math.max(4000, Math.min(10000, opts.minScoreBps ?? 6500));
    const limit = Math.max(1, Math.min(50, opts.limit ?? 25));

    const sql =
      objectSlug === 'company'
        ? `SELECT id, name, domain_norm, industry, arr_cents, currency, lifecycle_stage, owner_id, created_at, updated_at
           FROM public.crm_companies
           WHERE archived_at IS NULL
           ORDER BY updated_at DESC
           LIMIT 150`
        : `SELECT id, first_name, last_name, title, primary_email_norm, consent_state, relationship_score, owner_id, company_id, created_at, updated_at
           FROM public.crm_people
           WHERE archived_at IS NULL
           ORDER BY updated_at DESC
           LIMIT 150`;
    const rows = (await withOrgReadQuery<Record<string, unknown>>(this.pool, ctx.orgId, sql)).rows;

    const compareFields =
      objectSlug === 'company'
        ? ['name', 'domain_norm', 'industry', 'arr_cents', 'lifecycle_stage', 'owner_id']
        : ['first_name', 'last_name', 'title', 'primary_email_norm', 'consent_state', 'owner_id'];

    const candidates: Array<{
      object_slug: string;
      score_bps: number;
      match_band: string;
      reason: string;
      winner: Record<string, unknown>;
      loser: Record<string, unknown>;
      differing_fields: string[];
    }> = [];

    const kernel = await initKernel();
    for (let i = 0; i < rows.length; i += 1) {
      const a = rows[i]!;
      const aName =
        objectSlug === 'company'
          ? String(a.name ?? '')
          : `${String(a.first_name ?? '')} ${String(a.last_name ?? '')}`.trim();
      for (let j = i + 1; j < rows.length; j += 1) {
        const b = rows[j]!;
        const bName =
          objectSlug === 'company'
            ? String(b.name ?? '')
            : `${String(b.first_name ?? '')} ${String(b.last_name ?? '')}`.trim();
        const scored = kernel.scoreDedupe({
          a_name: aName,
          b_name: bName,
          a_domain: objectSlug === 'company' ? (a.domain_norm ? String(a.domain_norm) : null) : null,
          b_domain: objectSlug === 'company' ? (b.domain_norm ? String(b.domain_norm) : null) : null,
          a_email: objectSlug === 'person' ? (a.primary_email_norm ? String(a.primary_email_norm) : null) : null,
          b_email: objectSlug === 'person' ? (b.primary_email_norm ? String(b.primary_email_norm) : null) : null,
        });
        if (scored.score_bps < minScoreBps) continue;
        const aFilled = compareFields.filter((f) => a[f] !== null && a[f] !== undefined && String(a[f]).trim() !== '').length;
        const bFilled = compareFields.filter((f) => b[f] !== null && b[f] !== undefined && String(b[f]).trim() !== '').length;
        const [winner, loser] = aFilled >= bFilled ? [a, b] : [b, a];
        const differingFields = compareFields.filter((f) => String(winner[f] ?? '') !== String(loser[f] ?? ''));
        candidates.push({
          object_slug: objectSlug,
          score_bps: scored.score_bps,
          match_band: scored.match_band,
          reason: scored.reason,
          winner,
          loser,
          differing_fields: differingFields,
        });
      }
    }

    candidates.sort((x, y) => y.score_bps - x.score_bps);
    return candidates.slice(0, limit);
  }

  async getRecordHistory(
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
    fieldFilter?: string,
  ): Promise<Record<string, unknown>[]> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const { record } = await this.getRecordTx(client, ctx, objectSlug, recordId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json, occurred_at
         FROM public.crm_audit_events
         WHERE object_slug = $1 AND record_id = $2
         ORDER BY occurred_at DESC, id DESC
         LIMIT 200`,
        [objectSlug, record.id],
      );
      if (!fieldFilter) return res.rows;
      return res.rows.filter((r) => {
        const changes = r.field_changes_json as Record<string, unknown> | null;
        return Boolean(changes && fieldFilter in changes);
      });
    });
  }

  async createQuote(
    ctx: ActorContext,
    dealId: string,
    input: {
      title: string;
      currency: string;
      price_list_ref?: string;
      expires_at?: string;
      recipient_email?: string;
      sync_to_deal?: boolean;
      line_items: Array<{
        name: string;
        sku?: string;
        quantity: number;
        unit_price_cents: number;
        discount_bps?: number;
        billing_interval?: string;
        billing_frequency?: string;
        commerce_variant_id?: string;
        selling_plan_id?: string;
      }>;
    },
  ): Promise<{ quote: Record<string, unknown>; line_items: Record<string, unknown>[] }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => this.createQuoteTx(client, ctx, dealId, input));
  }

  private async createQuoteTx(
    client: PoolClient,
    ctx: ActorContext,
    dealId: string,
    input: {
      title: string;
      currency: string;
      price_list_ref?: string;
      expires_at?: string;
      recipient_email?: string;
      sync_to_deal?: boolean;
      line_items: Array<{
        name: string;
        sku?: string;
        quantity: number;
        unit_price_cents: number;
        discount_bps?: number;
        billing_interval?: string;
        billing_frequency?: string;
        commerce_variant_id?: string;
        selling_plan_id?: string;
      }>;
    },
  ): Promise<{ quote: Record<string, unknown>; line_items: Record<string, unknown>[] }> {
    const { record: deal } = await this.getRecordTx(client, ctx, 'deal', dealId);
    const verRes = await client.query<{ next_ver: number }>(
      `SELECT COALESCE(MAX(version_num), 0)::int + 1 AS next_ver FROM public.crm_quotes WHERE deal_id = $1`,
      [deal.id],
    );
    const versionNum = verRes.rows[0]!.next_ver;

    let priced;
    try {
      priced = calculateQuotePricing({
        targetCurrency: input.currency,
        items: input.line_items.map((item) => ({
          name: item.name,
          sku: item.sku,
          quantity: item.quantity,
          unit_price_cents: item.unit_price_cents,
          discount_bps: item.discount_bps ?? 0,
          billing_interval: item.billing_interval,
          billing_frequency: item.billing_frequency,
          commerce_variant_id: item.commerce_variant_id ?? null,
          selling_plan_id: item.selling_plan_id ?? null,
        })),
      });
    } catch (err) {
      if (err instanceof QuotePricingError) {
        throw new CrmDomainError(err.status, err.code, err.message, err.details);
      }
      throw err;
    }

    const totalCents = priced.total_cents;
    const pricingMetadata: QuotePricingMetadata = {
      ...priced.metadata,
      price_book_slug: input.price_list_ref ?? priced.metadata.price_book_slug,
    };
    const computedItems = priced.line_items.map((li, idx) => {
      const raw = input.line_items[idx]!;
      return {
        ...raw,
        unit_price_cents: li.unit_price_cents,
        discountBps: li.effective_discount_bps,
        lineTotal: li.line_total_cents,
        billing_interval: li.billing_frequency,
      };
    });

    const qRes = await client.query<Record<string, unknown>>(
      `INSERT INTO public.crm_quotes
        (org_id, deal_id, version_num, title, status, price_list_ref, total_cents, currency, recipient_email, expires_at, synced_to_deal, pricing_metadata_json)
       VALUES ($1, $2, $3, $4, 'draft', $5, $6, $7, $8, $9, $10, $11::jsonb)
       RETURNING *`,
      [
        ctx.orgId,
        deal.id,
        versionNum,
        input.title,
        input.price_list_ref ?? null,
        totalCents,
        priced.currency,
        input.recipient_email ?? null,
        input.expires_at ?? null,
        input.sync_to_deal === true,
        JSON.stringify(pricingMetadata),
      ],
    );
    const quote = qRes.rows[0]!;

    const savedItems: Record<string, unknown>[] =
      computedItems.length === 0
        ? []
        : (
            await client.query<Record<string, unknown>>(
              `WITH src AS (
                 SELECT u.name, u.sku, u.quantity, u.unit_price_cents, u.discount_bps, u.line_total_cents,
                        u.billing_interval, u.commerce_variant_id, u.selling_plan_id, u.ord
                 FROM unnest(
                   $3::text[], $4::text[], $5::int[], $6::bigint[], $7::smallint[], $8::bigint[],
                   $9::text[], $10::text[], $11::text[]
                 ) WITH ORDINALITY AS u(
                   name, sku, quantity, unit_price_cents, discount_bps, line_total_cents,
                   billing_interval, commerce_variant_id, selling_plan_id, ord
                 )
               )
               INSERT INTO public.crm_quote_line_items
                 (org_id, quote_id, name, sku, quantity, unit_price_cents, discount_bps, line_total_cents, billing_interval, commerce_variant_id, selling_plan_id)
               SELECT $1, $2, src.name, src.sku, src.quantity, src.unit_price_cents, src.discount_bps, src.line_total_cents,
                      src.billing_interval, src.commerce_variant_id, src.selling_plan_id
               FROM src
               ORDER BY src.ord
               RETURNING *`,
              [
                ctx.orgId,
                quote.id,
                computedItems.map((item) => item.name),
                computedItems.map((item) => item.sku ?? null),
                computedItems.map((item) => item.quantity),
                computedItems.map((item) => item.unit_price_cents),
                computedItems.map((item) => item.discountBps),
                computedItems.map((item) => item.lineTotal),
                computedItems.map((item) => item.billing_interval),
                computedItems.map((item) => item.commerce_variant_id ?? null),
                computedItems.map((item) => item.selling_plan_id ?? null),
              ],
            )
          ).rows;

    if (input.sync_to_deal === true) {
      await client.query(
        `UPDATE public.crm_deals SET amount_cents = $2, currency = $3, updated_at = now() WHERE id = $1`,
        [deal.id, totalCents, priced.currency],
      );
    }

    await appendAuditEvent(client, ctx, 'quote', String(quote.id), 'quote.created', {
      deal_id: deal.id,
      version_num: versionNum,
      total_cents: totalCents,
      currency: priced.currency,
      pricing_metadata: pricingMetadata,
    });

    return { quote, line_items: savedItems };
  }

  async issueBuyerRoomAtomic(
    ctx: ActorContext,
    input: {
      companyId?: string | null;
      dealId?: string | null;
      quoteId?: string | null;
      createDraftQuote?: boolean;
      quoteTitle?: string | null;
      packagePreset?: 'saas_growth' | 'agency_retainer' | 'custom_quote';
      currency?: string | null;
      lineItems?: Array<{
        name: string;
        sku?: string;
        quantity: number;
        unit_price_cents: number;
        discount_bps?: number;
        billing_interval?: string;
        billing_frequency?: string;
        commerce_variant_id?: string;
        selling_plan_id?: string;
      }>;
      syncToDeal?: boolean;
      confirmOverwriteDealValue?: boolean;
      allowClosedDealRevision?: boolean;
      headline?: string | null;
      welcomeNote?: string | null;
      bookingUrl?: string | null;
      expiresAt: string;
      portalsBaseUrl: string;
      mintToken: () => { rawToken: string; tokenSha256: string };
      verifyToken: (rawToken: string) => { ok: true; orgId: string; tokenSha256: string } | { ok: false };
    },
  ): Promise<{
    reused: boolean;
    quoteCreated: boolean;
    dealId: string;
    companyId: string | null;
    companyName: string;
    quoteId: string;
    token: string;
    portalUrl: string;
    portal: Record<string, unknown>;
  }> {
    const QUOTE_ROOM_URL_TOKEN_RE =
      /\/q\/(pt1\.[A-Za-z0-9_-]{1,128}\.[0-9a-f]{24}\.[0-9a-f]{16})(?:[?#]|$)/;
    const ELIGIBLE_OPEN_QUOTE_STATUSES = new Set(['draft', 'pending_approval', 'sent']);

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      let resolvedDealId: string | null = input.dealId ?? null;
      let resolvedCompanyId: string | null = input.companyId ?? null;
      let companyName = 'Your Team';

      // Canonical lock order: always lock crm_deals before crm_quotes.
      if (input.quoteId) {
        const qLookup = await client.query<{ deal_id: string }>(
          `SELECT deal_id FROM public.crm_quotes WHERE id = $1::uuid`,
          [input.quoteId],
        );
        const quoteLookupRow = qLookup.rows[0];
        if (!quoteLookupRow) {
          throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', `Quote '${input.quoteId}' not found`);
        }
        const quoteDealId = String(quoteLookupRow.deal_id);
        if (resolvedDealId && resolvedDealId !== quoteDealId) {
          throw new CrmDomainError(
            422,
            'QUOTE_DEAL_MISMATCH',
            `Quote '${input.quoteId}' does not belong to deal '${resolvedDealId}'`,
            { quote_id: input.quoteId, deal_id: resolvedDealId, quote_deal_id: quoteDealId },
          );
        }
        resolvedDealId = quoteDealId;
      }

      let dealRow: Record<string, unknown> | null = null;

      if (resolvedDealId) {
        const dRes = await client.query<Record<string, unknown>>(
          `SELECT d.*, c.name AS joined_company_name
           FROM public.crm_deals d
           LEFT JOIN public.crm_companies c
             ON c.org_id = d.org_id AND c.id = d.company_id AND c.archived_at IS NULL
           WHERE d.id = $1::uuid AND d.archived_at IS NULL
           FOR UPDATE OF d`,
          [resolvedDealId],
        );
        dealRow = dRes.rows[0] ? hydrateNumericCols(dRes.rows[0]) : null;
        if (!dealRow) {
          throw new CrmDomainError(404, 'DEAL_NOT_FOUND', `Deal '${resolvedDealId}' not found`);
        }
        if (dealRow.company_id) resolvedCompanyId = String(dealRow.company_id);
        if (typeof dealRow.joined_company_name === 'string' && dealRow.joined_company_name.trim()) {
          companyName = dealRow.joined_company_name.trim();
        } else {
          companyName = String(dealRow.title ?? 'Your Team');
        }
      } else if (resolvedCompanyId) {
        const cRes = await client.query<Record<string, unknown>>(
          `SELECT id, name FROM public.crm_companies WHERE id = $1::uuid AND archived_at IS NULL`,
          [resolvedCompanyId],
        );
        const comp = cRes.rows[0];
        if (!comp) {
          throw new CrmDomainError(404, 'COMPANY_NOT_FOUND', `Company '${resolvedCompanyId}' not found`);
        }
        companyName = String(comp.name ?? 'Prospect Account');

        const dealsRes = await client.query<Record<string, unknown>>(
          `SELECT d.*,
                  EXISTS (
                    SELECT 1 FROM public.crm_quotes q
                    WHERE q.org_id = d.org_id
                      AND q.deal_id = d.id
                      AND q.status IN ('draft', 'pending_approval', 'sent')
                  ) AS has_eligible_quote
           FROM public.crm_deals d
           WHERE d.company_id = $1::uuid
             AND d.archived_at IS NULL
           ORDER BY (d.status = 'open') DESC, has_eligible_quote DESC, d.amount_cents DESC, d.updated_at DESC`,
          [resolvedCompanyId],
        );
        const allDeals = dealsRes.rows.map((row) => hydrateNumericCols(row));
        const openDeals = allDeals.filter((d) => String(d.status ?? 'open').toLowerCase() === 'open');
        if (openDeals.length === 0) {
          if (allDeals.length > 0) {
            throw new CrmDomainError(
              409,
              'DEAL_ALREADY_CLOSED',
              'Company has no open deal; closed deals cannot be shared into a buyer room without an explicit revision workflow.',
              { company_id: resolvedCompanyId },
            );
          }
          throw new CrmDomainError(
            409,
            'QUOTE_REQUIRED_FOR_BUYER_ROOM',
            'Create a draft quote first before sharing a buyer room',
            { company_id: resolvedCompanyId },
          );
        }
        const selectedOpenDealId = String(openDeals[0]!.id);
        const lockRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM public.crm_deals WHERE id = $1::uuid AND archived_at IS NULL FOR UPDATE`,
          [selectedOpenDealId],
        );
        dealRow = lockRes.rows[0] ? hydrateNumericCols(lockRes.rows[0]) : null;
        if (!dealRow) {
          throw new CrmDomainError(404, 'DEAL_NOT_FOUND', `Deal '${selectedOpenDealId}' not found`);
        }
        resolvedDealId = selectedOpenDealId;
      } else {
        throw new CrmDomainError(
          422,
          'INVALID_REQUEST',
          'Provide quote_id, deal_id, or company_id to share a buyer room',
        );
      }

      const dealStatus = String(dealRow.status ?? 'open').toLowerCase();
      if ((dealStatus === 'won' || dealStatus === 'lost') && !input.allowClosedDealRevision) {
        throw new CrmDomainError(
          409,
          'DEAL_ALREADY_CLOSED',
          'Cannot share a buyer room for a closed deal without an explicit revision workflow.',
          { deal_id: resolvedDealId, status: dealStatus },
        );
      }

      const dealTitle = String(dealRow.title ?? 'Proposal');
      const dealCurrency =
        typeof dealRow.currency === 'string' && dealRow.currency.trim()
          ? dealRow.currency.trim().toUpperCase()
          : 'USD';
      const existingAmountCents = Number(dealRow.amount_cents ?? 0);

      let targetQuote: Record<string, unknown> | null = null;
      let quoteCreated = false;

      if (input.quoteId) {
        const qRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM public.crm_quotes WHERE id = $1::uuid FOR UPDATE`,
          [input.quoteId],
        );
        const explicitQuote = qRes.rows[0] ?? null;
        if (!explicitQuote) {
          throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', `Quote '${input.quoteId}' not found`);
        }
        const lockedQuoteDealId = String(explicitQuote.deal_id);
        if (lockedQuoteDealId !== resolvedDealId) {
          throw new CrmDomainError(
            422,
            'QUOTE_DEAL_MISMATCH',
            `Quote '${input.quoteId}' does not belong to deal '${resolvedDealId}'`,
            { quote_id: input.quoteId, deal_id: resolvedDealId, quote_deal_id: lockedQuoteDealId },
          );
        }
        const qStatus = String(explicitQuote.status ?? '');
        const allowedExplicit =
          ELIGIBLE_OPEN_QUOTE_STATUSES.has(qStatus) ||
          (input.allowClosedDealRevision === true && qStatus === 'accepted');
        if (!allowedExplicit) {
          throw new CrmDomainError(
            409,
            'QUOTE_NOT_ELIGIBLE',
            `Quote '${explicitQuote.id}' has status '${qStatus}' and cannot be shared in a buyer room`,
            { quote_id: explicitQuote.id, status: qStatus },
          );
        }
        targetQuote = explicitQuote;
      } else {
        const openQRes = await client.query<Record<string, unknown>>(
          `SELECT *
           FROM public.crm_quotes
           WHERE deal_id = $1::uuid
             AND status IN ('draft', 'pending_approval', 'sent')
           ORDER BY version_num DESC, created_at DESC
           LIMIT 1
           FOR UPDATE`,
          [resolvedDealId],
        );
        targetQuote = openQRes.rows[0] ?? null;
      }

      if (!targetQuote) {
        if (!input.createDraftQuote) {
          throw new CrmDomainError(
            409,
            'QUOTE_REQUIRED_FOR_BUYER_ROOM',
            'Create a draft quote first before sharing a buyer room',
            { deal_id: resolvedDealId, company_id: resolvedCompanyId, deal_currency: dealCurrency },
          );
        }

        const shouldSyncToDeal = input.syncToDeal === true;
        if (shouldSyncToDeal && input.confirmOverwriteDealValue !== true) {
          throw new CrmDomainError(
            409,
            'DEAL_OVERWRITE_CONFIRMATION_REQUIRED',
            'Explicit confirm_overwrite_deal_value: true is required when sync_to_deal is enabled for buyer room creation',
            { deal_id: resolvedDealId },
          );
        }

        let quoteCurrency = dealCurrency;
        let lineItemsToCreate: Array<{
          name: string;
          sku?: string;
          quantity: number;
          unit_price_cents: number;
          discount_bps?: number;
          billing_interval?: string;
          billing_frequency?: string;
          commerce_variant_id?: string;
          selling_plan_id?: string;
        }>;

        if (Array.isArray(input.lineItems) && input.lineItems.length > 0) {
          if (!input.currency || !input.currency.trim()) {
            throw new CrmDomainError(
              422,
              'CURRENCY_REQUIRED',
              `Explicit currency matching the deal currency (${dealCurrency}) is required when creating a draft quote`,
              { deal_currency: dealCurrency },
            );
          }
          const requestedCurrency = input.currency.trim().toUpperCase();
          if (requestedCurrency !== dealCurrency && !(shouldSyncToDeal && input.confirmOverwriteDealValue === true)) {
            throw new CrmDomainError(
              422,
              'QUOTE_CURRENCY_MISMATCH',
              `Draft quote currency '${requestedCurrency}' must match deal currency '${dealCurrency}'`,
              { deal_currency: dealCurrency, requested_currency: requestedCurrency },
            );
          }
          quoteCurrency = requestedCurrency;
          lineItemsToCreate = input.lineItems;
        } else if (input.packagePreset === 'custom_quote' && Number.isSafeInteger(existingAmountCents) && existingAmountCents > 0) {
          if (
            input.currency &&
            input.currency.trim().toUpperCase() !== dealCurrency &&
            !(shouldSyncToDeal && input.confirmOverwriteDealValue === true)
          ) {
            throw new CrmDomainError(
              422,
              'QUOTE_CURRENCY_MISMATCH',
              `Draft quote currency '${input.currency.trim().toUpperCase()}' must match deal currency '${dealCurrency}'`,
              { deal_currency: dealCurrency, requested_currency: input.currency.trim().toUpperCase() },
            );
          }
          quoteCurrency = dealCurrency;
          lineItemsToCreate = [
            {
              name: dealTitle || `${companyName} Tailored Scope`,
              sku: 'ABM-CUSTOM',
              quantity: 1,
              unit_price_cents: existingAmountCents,
              discount_bps: 0,
              billing_interval: 'one_time',
              billing_frequency: 'one_time',
            },
          ];
        } else {
          throw new CrmDomainError(
            422,
            'LINE_ITEMS_REQUIRED',
            `Explicit line_items and currency matching the deal (${dealCurrency}) are required when create_draft_quote is true`,
            { deal_currency: dealCurrency },
          );
        }

        const created = await this.createQuoteTx(client, ctx, resolvedDealId, {
          title: input.quoteTitle?.trim() || input.headline?.trim() || `Prepared exclusively for ${companyName}`,
          currency: quoteCurrency,
          sync_to_deal: shouldSyncToDeal && input.confirmOverwriteDealValue === true,
          line_items: lineItemsToCreate,
        });
        targetQuote = created.quote;
        quoteCreated = true;
      }

      const quoteId = String(targetQuote.id);
      const portalsBase = input.portalsBaseUrl.replace(/\/+$/, '');
      const existingUrl = typeof targetQuote.buyer_room_url === 'string' ? targetQuote.buyer_room_url.trim() : '';
      const existingMatch = QUOTE_ROOM_URL_TOKEN_RE.exec(existingUrl);
      if (existingMatch?.[1]) {
        const existingRawToken = existingMatch[1];
        const verified = input.verifyToken(existingRawToken);
        if (verified.ok && verified.orgId === ctx.orgId) {
          const activeTokenRes = await client.query<Record<string, unknown>>(
            `SELECT id, org_id, kind, slug, target_object_slug, target_record_id, config_json, expires_at, created_at
             FROM public.crm_portal_tokens
             WHERE kind = 'quote_room'
               AND target_record_id = $1::uuid
               AND token_sha256 = $2
               AND revoked_at IS NULL
               AND (expires_at IS NULL OR expires_at > now())
             LIMIT 1`,
            [quoteId, verified.tokenSha256],
          );
          if (activeTokenRes.rows[0]) {
            return {
              reused: true,
              quoteCreated: false,
              dealId: resolvedDealId,
              companyId: resolvedCompanyId,
              companyName,
              quoteId,
              token: existingRawToken,
              portalUrl: `${portalsBase}/q/${existingRawToken}`,
              portal: activeTokenRes.rows[0]!,
            };
          }
        }
      }

      const minted = input.mintToken();
      const abmHeadline = input.headline?.trim() || `Prepared exclusively for ${companyName}`;
      const abmWelcomeNote =
        input.welcomeNote?.trim() ||
        `We assembled this interactive proposal, Mutual Action Plan, and technical hub specifically for ${companyName}. Review scope, share security or procurement docs, or lock in a walkthrough below.`;
      const slugBase =
        companyName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_|_$/g, '')
          .slice(0, 42) || 'room';
      const portalConfig: Record<string, unknown> = {
        abm_microsite: true,
        abm_headline: abmHeadline,
        abm_welcome_note: abmWelcomeNote,
        ...(input.bookingUrl ? { booking_url: input.bookingUrl } : {}),
      };

      const tokenRes = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_portal_tokens
          (org_id, kind, slug, target_object_slug, target_record_id, token_sha256, config_json, expires_at, created_by)
         VALUES ($1, 'quote_room', $2, 'quote', $3::uuid, $4, $5::jsonb, $6::timestamptz, $7)
         RETURNING id, org_id, kind, slug, target_object_slug, target_record_id, config_json, expires_at, created_at`,
        [
          ctx.orgId,
          `abm_${slugBase}`,
          quoteId,
          minted.tokenSha256,
          JSON.stringify(portalConfig),
          input.expiresAt,
          ctx.actorId,
        ],
      );
      const portalRow = tokenRes.rows[0]!;
      const portalUrl = `${portalsBase}/q/${minted.rawToken}`;

      await client.query(
        `UPDATE public.crm_quotes SET buyer_room_url = $2, updated_at = now() WHERE id = $1::uuid`,
        [quoteId, portalUrl],
      );

      return {
        reused: false,
        quoteCreated,
        dealId: resolvedDealId,
        companyId: resolvedCompanyId,
        companyName,
        quoteId,
        token: minted.rawToken,
        portalUrl,
        portal: portalRow,
      };
    });
  }

  async reserveQuoteIssueDispatch(
    ctx: ActorContext,
    quoteId: string,
    opts: {
      ledgerActionId?: string | null;
      restIdempotencyKey?: string | null;
      provider?: string;
      fromAddress?: string | null;
      operationKey?: string | null;
      requestDigest?: string | null;
      supportsProviderIdempotency?: boolean | null;
      recipientEmail?: string;
      buyerRoomUrl?: string | null;
      pdfUrl?: string | null;
      attemptedAt?: string;
      now?: Date;
    } = {},
  ): Promise<Record<string, unknown>> {
    const outcome = await withOrgTx<
      | { ok: true; quote: Record<string, unknown> }
      | { ok: false; error: CrmDomainError }
    >(this.pool, ctx.orgId, async (client) => {
      // Lock linked deal FOR UPDATE first (matching merge & public accept lock order) so
      // concurrent deal merges cannot race with quote issuance.
      const dealLockRes = await client.query<{
        id: string;
        archived_at: Date | string | null;
        merged_into_id: string | null;
      }>(
        `SELECT d.id,
                d.archived_at,
                (
                  SELECT r.merged_into_id::text
                  FROM public.crm_record_redirects r
                  WHERE r.org_id = d.org_id
                    AND r.object_slug = 'deal'
                    AND r.merged_from_id = d.id
                  LIMIT 1
                ) AS merged_into_id
         FROM public.crm_deals d
         WHERE d.id = (SELECT q.deal_id FROM public.crm_quotes q WHERE q.id = $1)
         FOR UPDATE`,
        [quoteId],
      );
      const prevRes = await client.query<{
        deal_id: string;
        status: string;
        delivery_status: string;
        recipient_email: string | null;
        rest_idempotency_key: string | null;
        delivery_attempts_json: unknown;
      }>(
        `SELECT deal_id, status, delivery_status, recipient_email, rest_idempotency_key, delivery_attempts_json
         FROM public.crm_quotes
         WHERE id = $1
         FOR UPDATE`,
        [quoteId],
      );
      const prev = prevRes.rows[0];
      if (!prev) throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', `Quote '${quoteId}' not found`);
      const dealLock = dealLockRes.rows[0];
      if (!dealLock || dealLock.archived_at != null || dealLock.merged_into_id != null) {
        throw new CrmDomainError(
          409,
          'DEAL_ARCHIVED_OR_MERGED',
          `Quote '${quoteId}' cannot be issued because its linked deal has been archived or merged`,
          {
            quote_id: quoteId,
            deal_id: prev.deal_id,
            archived_at: dealLock?.archived_at ? new Date(String(dealLock.archived_at)).toISOString() : null,
            merged_into_id: dealLock?.merged_into_id ?? null,
          },
        );
      }
      if (isTerminalQuoteStatus(prev.status)) {
        throw new CrmDomainError(
          409,
          'QUOTE_TERMINAL_STATE',
          `Quote '${quoteId}' is already in terminal status '${prev.status}' and cannot be issued`,
        );
      }
      if (prev.delivery_status === 'queued' || prev.delivery_status === 'delivery_uncertain') {
        throw new CrmDomainError(
          409,
          'QUOTE_DELIVERY_UNCERTAIN',
          `Quote '${quoteId}' already has an in-flight or uncertain email dispatch (${prev.delivery_status}). Reconcile delivery status in Delivery Health before retrying.`,
          {
            quote_id: quoteId,
            delivery_status: prev.delivery_status,
            rest_idempotency_key: prev.rest_idempotency_key,
            reconciliation_required: true,
          },
        );
      }

      const nowDate = opts.now ?? new Date();
      const startedAt = opts.attemptedAt ?? nowDate.toISOString();
      const nowMs = nowDate.getTime();
      const provider = opts.provider ?? 'unknown';
      const currentSupportsIdem = outboundProviderSupportsIdempotency(
        provider,
        opts.supportsProviderIdempotency,
      );

      let firstDispatchedAt = startedAt;
      let idempotencyExpiresAt = computeOutboundIdempotencyExpiresAt(
        provider,
        startedAt,
        currentSupportsIdem,
      );
      let hadAmbiguousFailure = false;

      const priorAttempts: QuoteDeliveryAttempt[] = Array.isArray(prev.delivery_attempts_json)
        ? (prev.delivery_attempts_json.filter(
            (entry): entry is QuoteDeliveryAttempt => Boolean(entry && typeof entry === 'object'),
          ) as QuoteDeliveryAttempt[])
        : [];
      const latestAttempt = priorAttempts.at(-1);
      if (
        prev.delivery_status === 'failed' &&
        latestAttempt &&
        latestAttempt.event_kind !== 'operator_released_for_retry' &&
        latestAttempt.attempt_state !== 'cleared_definite_pre_send_failure' &&
        latestAttempt.attempt_state !== 'completed'
      ) {
        const priorMeta: OutboundMailAttemptMeta = {
          provider: latestAttempt.provider,
          from_address: latestAttempt.from_address ?? null,
          operation_key: latestAttempt.operation_key ?? null,
          request_digest: latestAttempt.request_digest ?? null,
          first_dispatched_at:
            latestAttempt.first_dispatched_at ??
            latestAttempt.mail_attempt_started_at ??
            latestAttempt.attempted_at,
          idempotency_expires_at: latestAttempt.idempotency_expires_at ?? null,
          supports_provider_idempotency: latestAttempt.supports_provider_idempotency,
          state: latestAttempt.attempt_state ?? 'dispatched_unresolved',
        };
        const retrySafety = evaluateOutboundMailAttemptRetrySafety(
          priorMeta,
          {
            provider,
            supportsProviderIdempotency: currentSupportsIdem,
            fromAddress: opts.fromAddress ?? null,
            operationKey: opts.operationKey ?? null,
            requestDigest: opts.requestDigest ?? null,
          },
          nowMs,
        );
        if (!retrySafety.allowRetry) {
          const uncertainAttempt: QuoteDeliveryAttempt = {
            event_kind: 'delivery_uncertain_retry_blocked',
            attempted_at: startedAt,
            provider,
            message_id: null,
            delivery_status: 'delivery_uncertain',
            recipient_email: opts.recipientEmail ?? prev.recipient_email ?? '',
            buyer_room_url: opts.buyerRoomUrl ?? null,
            pdf_url: opts.pdfUrl ?? null,
            error: `DELIVERY_UNCERTAIN: ${retrySafety.message}`,
            ledger_action_id: opts.ledgerActionId ?? null,
            ledger_receipt_id: null,
            from_address: opts.fromAddress ?? null,
            operation_key: opts.operationKey ?? null,
            request_digest: opts.requestDigest ?? null,
            first_dispatched_at: priorMeta.first_dispatched_at ?? null,
            idempotency_expires_at: priorMeta.idempotency_expires_at ?? null,
            supports_provider_idempotency: currentSupportsIdem,
            attempt_state: 'dispatched_unresolved',
          };
          await client.query(
            `UPDATE public.crm_quotes
             SET delivery_status = 'delivery_uncertain',
                 delivery_attempts_json = delivery_attempts_json || jsonb_build_array($2::jsonb),
                 updated_at = now()
             WHERE id = $1`,
            [quoteId, JSON.stringify(uncertainAttempt)],
          );
          return {
            ok: false,
            error: new CrmDomainError(
              409,
              'QUOTE_DELIVERY_UNCERTAIN',
              `DELIVERY_UNCERTAIN: ${retrySafety.message}`,
              {
                quote_id: quoteId,
                delivery_status: 'delivery_uncertain',
                prior_provider: retrySafety.priorProvider,
                current_provider: provider,
                reason: retrySafety.reason,
                rest_idempotency_key: prev.rest_idempotency_key,
                reconciliation_required: true,
              },
            ),
          };
        }
        if (retrySafety.reuseOriginalDispatchAt) {
          firstDispatchedAt = retrySafety.reuseOriginalDispatchAt;
          idempotencyExpiresAt =
            retrySafety.priorIdempotencyExpiresAt ??
            computeOutboundIdempotencyExpiresAt(provider, firstDispatchedAt, currentSupportsIdem);
        }
        hadAmbiguousFailure =
          Boolean(latestAttempt.had_ambiguous_failure) ||
          retrySafety.reuseOriginalDispatchAt !== null ||
          latestAttempt.attempt_state === 'dispatched_unresolved';
      }

      const startedAttempt: QuoteDeliveryAttempt = {
        event_kind: 'mail_attempt_started',
        mail_attempt_started: true,
        mail_attempt_started_at: startedAt,
        attempted_at: startedAt,
        provider,
        message_id: null,
        delivery_status: 'queued',
        recipient_email: opts.recipientEmail ?? prev.recipient_email ?? '',
        buyer_room_url: opts.buyerRoomUrl ?? null,
        pdf_url: opts.pdfUrl ?? null,
        error: null,
        ledger_action_id: opts.ledgerActionId ?? null,
        ledger_receipt_id: null,
        from_address: opts.fromAddress ?? null,
        operation_key: opts.operationKey ?? null,
        request_digest: opts.requestDigest ?? null,
        first_dispatched_at: firstDispatchedAt,
        idempotency_expires_at: idempotencyExpiresAt,
        supports_provider_idempotency: currentSupportsIdem,
        attempt_state: 'dispatched_unresolved',
        ...(hadAmbiguousFailure ? { had_ambiguous_failure: true } : {}),
      };
      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_quotes
         SET delivery_status = 'queued',
             delivery_attempts_json = delivery_attempts_json || jsonb_build_array($4::jsonb),
             ledger_action_id = COALESCE($2, ledger_action_id),
             rest_idempotency_key = $3,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [quoteId, opts.ledgerActionId ?? null, opts.restIdempotencyKey ?? null, JSON.stringify(startedAttempt)],
      );
      return { ok: true, quote: res.rows[0]! };
    });
    if (!outcome.ok) {
      throw outcome.error;
    }
    return outcome.quote;
  }

  async markQuoteIssued(
    ctx: ActorContext,
    quoteId: string,
    opts: {
      ledgerActionId: string;
      ledgerReceiptId: string;
      providerMessageId: string;
      deliveryStatus?: QuoteDeliveryStatus;
      provider?: string;
      recipientEmail?: string;
      buyerRoomUrl?: string | null;
      pdfUrl?: string | null;
      attemptedAt?: string;
      restIdempotencyKey?: string | null;
      onBeforeCommitTx?: (client: PoolClient, quote: Record<string, unknown>) => Promise<void>;
    },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const dealLockRes = await client.query<{
        id: string;
        archived_at: Date | string | null;
        merged_into_id: string | null;
      }>(
        `SELECT d.id,
                d.archived_at,
                (
                  SELECT r.merged_into_id::text
                  FROM public.crm_record_redirects r
                  WHERE r.org_id = d.org_id
                    AND r.object_slug = 'deal'
                    AND r.merged_from_id = d.id
                  LIMIT 1
                ) AS merged_into_id
         FROM public.crm_deals d
         WHERE d.id = (SELECT q.deal_id FROM public.crm_quotes q WHERE q.id = $1)
         FOR UPDATE`,
        [quoteId],
      );
      const prevRes = await client.query<{
        deal_id: string;
        status: string;
        recipient_email: string | null;
        delivery_attempts_json: unknown;
      }>(
        `SELECT deal_id, status, recipient_email, delivery_attempts_json FROM public.crm_quotes WHERE id = $1 FOR UPDATE`,
        [quoteId],
      );
      const prev = prevRes.rows[0];
      if (!prev) throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', `Quote '${quoteId}' not found`);
      const dealLock = dealLockRes.rows[0];
      if (!dealLock || dealLock.archived_at != null || dealLock.merged_into_id != null) {
        throw new CrmDomainError(
          409,
          'DEAL_ARCHIVED_OR_MERGED',
          `Quote '${quoteId}' cannot be issued because its linked deal has been archived or merged`,
          {
            quote_id: quoteId,
            deal_id: prev.deal_id,
            archived_at: dealLock?.archived_at ? new Date(String(dealLock.archived_at)).toISOString() : null,
            merged_into_id: dealLock?.merged_into_id ?? null,
          },
        );
      }
      if (prev.status === 'accepted' || prev.status === 'expired' || prev.status === 'superseded') {
        throw new CrmDomainError(
          409,
          'QUOTE_TERMINAL_STATE',
          `Quote '${quoteId}' is already in terminal status '${prev.status}' and cannot be marked 'sent'`,
        );
      }

      const deliveryStatus: QuoteDeliveryStatus = opts.deliveryStatus ?? 'provider_accepted';
      const attempt: QuoteDeliveryAttempt = {
        attempted_at: opts.attemptedAt ?? new Date().toISOString(),
        provider: opts.provider ?? 'unknown',
        message_id: opts.providerMessageId,
        delivery_status: deliveryStatus,
        recipient_email: opts.recipientEmail ?? prev.recipient_email ?? '',
        buyer_room_url: opts.buyerRoomUrl ?? null,
        pdf_url: opts.pdfUrl ?? null,
        error: null,
        ledger_action_id: opts.ledgerActionId,
        ledger_receipt_id: opts.ledgerReceiptId,
      };
      const mergedAttempts = mergeFinalizedQuoteDeliveryAttempt(prev.delivery_attempts_json, attempt);

      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_quotes SET
           status = 'sent',
           delivery_status = $2,
           delivery_attempts_json = $3::jsonb,
           buyer_room_url = COALESCE($4, buyer_room_url),
           ledger_action_id = $5,
           ledger_receipt_id = $6,
           provider_message_id = $7,
           rest_idempotency_key = COALESCE($8, rest_idempotency_key),
           updated_at = now()
         WHERE id = $1
           AND status NOT IN ('accepted', 'expired', 'superseded')
         RETURNING *`,
        [
          quoteId,
          deliveryStatus,
          JSON.stringify(mergedAttempts),
          opts.buyerRoomUrl ?? null,
          opts.ledgerActionId,
          opts.ledgerReceiptId,
          opts.providerMessageId,
          opts.restIdempotencyKey ?? null,
        ],
      );
      const quote = res.rows[0];
      if (!quote) {
        throw new CrmDomainError(
          409,
          'QUOTE_TERMINAL_STATE',
          `Quote '${quoteId}' is in a terminal status and cannot be marked 'sent'`,
        );
      }

      await client.query(
        `INSERT INTO public.crm_activities
          (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id, ledger_action_id, ledger_receipt_id)
         VALUES ($1, 'deal', $2, 'quote_sent', $3, $4, $5, $6, $7)`,
        [
          ctx.orgId,
          quote.deal_id,
          `Issued Quote v${quote.version_num}: ${quote.title} (${formatCanonicalMoney(Number(quote.total_cents), String(quote.currency), { symbol: false, includeCode: true })})`,
          ctx.actorKind,
          ctx.actorId,
          opts.ledgerActionId,
          opts.ledgerReceiptId,
        ],
      );

      await appendAuditEvent(client, ctx, 'quote', quoteId, 'quote.issued', {
        status: { before: prev.status, after: 'sent' },
        delivery_status: deliveryStatus,
        provider: attempt.provider,
        buyer_room_url: attempt.buyer_room_url,
        pdf_url: attempt.pdf_url,
        ledger_action_id: opts.ledgerActionId,
        ledger_receipt_id: opts.ledgerReceiptId,
        provider_message_id: opts.providerMessageId,
      });
      if (opts.onBeforeCommitTx) {
        await opts.onBeforeCommitTx(client, quote);
      }
      return quote;
    });
  }

  async recordQuoteDeliveryAttempt(
    ctx: ActorContext,
    quoteId: string,
    attempt: QuoteDeliveryAttempt,
    opts?: {
      restIdempotencyKey?: string | null;
      onBeforeCommitTx?: (client: PoolClient, quote: Record<string, unknown>) => Promise<void>;
    },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const prevRes = await client.query<{ delivery_attempts_json: unknown }>(
        `SELECT delivery_attempts_json FROM public.crm_quotes WHERE id = $1 FOR UPDATE`,
        [quoteId],
      );
      const prev = prevRes.rows[0];
      if (!prev) throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', `Quote '${quoteId}' not found`);
      const mergedAttempts = mergeFinalizedQuoteDeliveryAttempt(prev.delivery_attempts_json, attempt);

      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_quotes SET
           delivery_status = $2,
           delivery_attempts_json = $3::jsonb,
           buyer_room_url = COALESCE($4, buyer_room_url),
           ledger_action_id = COALESCE($5, ledger_action_id),
           ledger_receipt_id = COALESCE($6, ledger_receipt_id),
           provider_message_id = COALESCE($7, provider_message_id),
           rest_idempotency_key = COALESCE($8, rest_idempotency_key),
           updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          quoteId,
          attempt.delivery_status,
          JSON.stringify(mergedAttempts),
          attempt.buyer_room_url,
          attempt.ledger_action_id,
          attempt.ledger_receipt_id,
          attempt.message_id,
          opts?.restIdempotencyKey ?? null,
        ],
      );
      const quote = res.rows[0]!;

      if (attempt.delivery_status === 'simulated') {
        const providerLabel = attempt.provider === 'sandbox' ? 'sandbox' : attempt.provider;
        await client.query(
          `INSERT INTO public.crm_activities
            (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id, ledger_action_id, ledger_receipt_id)
           VALUES ($1, 'deal', $2, 'note', $3, $4, $5, $6, $7)`,
          [
            ctx.orgId,
            quote.deal_id,
            `Simulated ${providerLabel} delivery for Quote v${quote.version_num}: ${quote.title} (${formatCanonicalMoney(Number(quote.total_cents), String(quote.currency), { symbol: false, includeCode: true })}) - not sent via live mail provider`,
            ctx.actorKind,
            ctx.actorId,
            attempt.ledger_action_id,
            attempt.ledger_receipt_id,
          ],
        );
        await appendAuditEvent(client, ctx, 'quote', quoteId, 'quote.delivery_simulated', {
          status: quote.status,
          delivery_status: 'simulated',
          provider: attempt.provider,
          recipient_email: attempt.recipient_email,
          buyer_room_url: attempt.buyer_room_url,
          pdf_url: attempt.pdf_url,
          ledger_action_id: attempt.ledger_action_id,
          ledger_receipt_id: attempt.ledger_receipt_id,
          provider_message_id: attempt.message_id,
        });
      } else if (attempt.delivery_status === 'delivery_uncertain') {
        await appendAuditEvent(client, ctx, 'quote', quoteId, 'quote.delivery_uncertain', {
          status: quote.status,
          delivery_status: 'delivery_uncertain',
          provider: attempt.provider,
          recipient_email: attempt.recipient_email,
          buyer_room_url: attempt.buyer_room_url,
          pdf_url: attempt.pdf_url,
          error: attempt.error,
          ledger_action_id: attempt.ledger_action_id,
        });
      } else if (attempt.delivery_status === 'failed') {
        await appendAuditEvent(client, ctx, 'quote', quoteId, 'quote.delivery_failed', {
          status: quote.status,
          delivery_status: 'failed',
          provider: attempt.provider,
          recipient_email: attempt.recipient_email,
          buyer_room_url: attempt.buyer_room_url,
          pdf_url: attempt.pdf_url,
          error: attempt.error,
          ledger_action_id: attempt.ledger_action_id,
        });
      }

      if (opts?.onBeforeCommitTx) {
        await opts.onBeforeCommitTx(client, quote);
      }
      return quote;
    });
  }

  async listQuoteLineItems(ctx: ActorContext, quoteId: string): Promise<QuoteLineItemRow[]> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT id, quote_id, name, sku, quantity, unit_price_cents, discount_bps, line_total_cents, billing_interval
       FROM public.crm_quote_line_items
       WHERE quote_id = $1
       ORDER BY created_at ASC, id ASC`,
      [quoteId],
    );
    return res.rows.map((row) => ({
      id: String(row.id),
      quote_id: String(row.quote_id),
      name: String(row.name),
      sku: row.sku ? String(row.sku) : null,
      quantity: Number(row.quantity),
      unit_price_cents: Number(row.unit_price_cents),
      discount_bps: Number(row.discount_bps ?? 0),
      line_total_cents: Number(row.line_total_cents),
      billing_interval: String(row.billing_interval ?? 'one_time'),
    }));
  }

  async markQuotePendingApproval(
    ctx: ActorContext,
    quoteId: string,
    opts: { ledgerActionId: string; approvalUrl?: string },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const dealLockRes = await client.query<{
        id: string;
        archived_at: Date | string | null;
        merged_into_id: string | null;
      }>(
        `SELECT d.id,
                d.archived_at,
                (
                  SELECT r.merged_into_id::text
                  FROM public.crm_record_redirects r
                  WHERE r.org_id = d.org_id
                    AND r.object_slug = 'deal'
                    AND r.merged_from_id = d.id
                  LIMIT 1
                ) AS merged_into_id
         FROM public.crm_deals d
         WHERE d.id = (SELECT q.deal_id FROM public.crm_quotes q WHERE q.id = $1)
         FOR UPDATE`,
        [quoteId],
      );
      const prevRes = await client.query<{ deal_id: string; status: string }>(
        `SELECT deal_id, status FROM public.crm_quotes WHERE id = $1 FOR UPDATE`,
        [quoteId],
      );
      const prev = prevRes.rows[0];
      if (!prev) throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', `Quote '${quoteId}' not found`);
      const dealLock = dealLockRes.rows[0];
      if (!dealLock || dealLock.archived_at != null || dealLock.merged_into_id != null) {
        throw new CrmDomainError(
          409,
          'DEAL_ARCHIVED_OR_MERGED',
          `Quote '${quoteId}' cannot be submitted for approval because its linked deal has been archived or merged`,
          {
            quote_id: quoteId,
            deal_id: prev.deal_id,
            archived_at: dealLock?.archived_at ? new Date(String(dealLock.archived_at)).toISOString() : null,
            merged_into_id: dealLock?.merged_into_id ?? null,
          },
        );
      }
      if (prev.status === 'accepted' || prev.status === 'expired' || prev.status === 'superseded') {
        throw new CrmDomainError(
          409,
          'QUOTE_TERMINAL_STATE',
          `Quote '${quoteId}' is already in terminal status '${prev.status}' and cannot be marked 'pending_approval'`,
        );
      }

      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_quotes SET
           status = 'pending_approval',
           ledger_action_id = $2,
           updated_at = now()
         WHERE id = $1
           AND status NOT IN ('accepted', 'expired', 'superseded')
         RETURNING *`,
        [quoteId, opts.ledgerActionId],
      );
      const quote = res.rows[0];
      if (!quote) {
        throw new CrmDomainError(
          409,
          'QUOTE_TERMINAL_STATE',
          `Quote '${quoteId}' is in a terminal status and cannot be marked 'pending_approval'`,
        );
      }

      await client.query(
        `INSERT INTO public.crm_activities
          (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id, ledger_action_id)
         VALUES ($1, 'deal', $2, 'note', $3, $4, $5, $6)`,
        [
          ctx.orgId,
          quote.deal_id,
          `Requested Action Ledger approval for Quote v${quote.version_num}: ${quote.title} (${formatCanonicalMoney(Number(quote.total_cents), String(quote.currency), { symbol: false, includeCode: true })})`,
          ctx.actorKind,
          ctx.actorId,
          opts.ledgerActionId,
        ],
      );

      await appendAuditEvent(client, ctx, 'quote', quoteId, 'quote.pending_approval', {
        status: { before: prev.status, after: 'pending_approval' },
        ledger_action_id: opts.ledgerActionId,
        approval_url: opts.approvalUrl ?? null,
      });
      return quote;
    });
  }

  async markQuoteDeclined(
    ctx: ActorContext,
    quoteId: string,
    opts: { reasonCode: string; note?: string },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const prevRes = await client.query<{ status: string }>(
        `SELECT status FROM public.crm_quotes WHERE id = $1 FOR UPDATE`,
        [quoteId],
      );
      const prev = prevRes.rows[0];
      if (!prev) throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', `Quote '${quoteId}' not found`);
      if (isTerminalQuoteStatus(prev.status)) {
        throw new CrmDomainError(
          409,
          'QUOTE_ALREADY_TERMINAL',
          `Quote '${quoteId}' is already in terminal status '${prev.status}' and cannot be declined`,
          { quote_id: quoteId, current_status: prev.status },
        );
      }

      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_quotes SET
           status = 'superseded',
           updated_at = now()
         WHERE id = $1
           AND status IN ('draft', 'pending_approval', 'sent')
         RETURNING *`,
        [quoteId],
      );
      const quote = res.rows[0];
      if (!quote) {
        throw new CrmDomainError(
          409,
          'QUOTE_ALREADY_TERMINAL',
          `Quote '${quoteId}' is already in a terminal status and cannot be declined`,
          { quote_id: quoteId, current_status: prev.status },
        );
      }

      const summary = `Declined Quote v${quote.version_num} (${opts.reasonCode})${opts.note ? `: ${opts.note}` : ''}`;
      await client.query(
        `INSERT INTO public.crm_activities
          (org_id, object_slug, record_id, kind, summary, body_text, actor_kind, actor_id)
         VALUES ($1, 'deal', $2, 'note', $3, $4, $5, $6)`,
        [
          ctx.orgId,
          quote.deal_id,
          summary,
          opts.note ?? null,
          ctx.actorKind,
          ctx.actorId,
        ],
      );

      await appendAuditEvent(client, ctx, 'quote', quoteId, 'quote.declined', {
        status: { before: prev.status, after: 'superseded' },
        reason_code: opts.reasonCode,
        note: opts.note ?? null,
      });
      return quote;
    });
  }

  async getQuote(ctx: ActorContext, quoteId: string): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.crm_quotes WHERE id = $1`,
        [quoteId],
      );
      const row = res.rows[0];
      if (!row) throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', `Quote '${quoteId}' not found`);
      return row;
    });
  }

  async createBulkIngestJob(
    ctx: ActorContext,
    objectSlug: string,
    uniqueField: string,
    rows: Record<string, unknown>[],
  ): Promise<Record<string, unknown> & { rowDispositions: BulkIngestRowDisposition[] }> {
    return withOrgTx(this.pool, ctx.orgId, (client) =>
      this.runBulkIngestJobTx(client, ctx, objectSlug, uniqueField, rows),
    );
  }

  /**
   * Recursive binary-split bisection for chunked bulk upserts:
   * clean chunks commit in 1 SAVEPOINT; poisoned chunks split `[0..mid)` / `[mid..n)` to isolate
   * the exact failing row(s) in O(k log N) with zero row-by-row DB loops.
   */
  private async bisectChunkTx<TEntry, TResult>(
    client: PoolClient,
    savepointPrefix: string,
    entries: ReadonlyArray<TEntry>,
    runBatch: (slice: ReadonlyArray<TEntry>, isFallbackLeaf: boolean) => Promise<TResult>,
    onSuccess: (slice: ReadonlyArray<TEntry>, result: TResult) => void,
    onSingleFailure: (entry: TEntry, err: unknown) => void,
    counter: { next: number } = { next: 0 },
    depth = 0,
  ): Promise<void> {
    if (entries.length === 0) return;
    const sp = `${savepointPrefix}_${counter.next++}`;
    const isFallbackLeaf = depth > 0 && entries.length === 1;
    let result: TResult;
    try {
      await client.query(`SAVEPOINT ${sp}`);
      result = await runBatch(entries, isFallbackLeaf);
      await client.query(`RELEASE SAVEPOINT ${sp}`);
    } catch (err) {
      await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      await client.query(`RELEASE SAVEPOINT ${sp}`);
      if (entries.length === 1) {
        if (!isFallbackLeaf) {
          await this.bisectChunkTx(
            client,
            savepointPrefix,
            entries,
            runBatch,
            onSuccess,
            onSingleFailure,
            counter,
            depth + 1,
          );
          return;
        }
        onSingleFailure(entries[0]!, err);
        return;
      }
      const mid = Math.floor(entries.length / 2);
      await this.bisectChunkTx(
        client,
        savepointPrefix,
        entries.slice(0, mid),
        runBatch,
        onSuccess,
        onSingleFailure,
        counter,
        depth + 1,
      );
      await this.bisectChunkTx(
        client,
        savepointPrefix,
        entries.slice(mid),
        runBatch,
        onSuccess,
        onSingleFailure,
        counter,
        depth + 1,
      );
      return;
    }
    onSuccess(entries, result);
  }

  /**
   * High-throughput bulk UNNEST upsert for deal bulk ingest (`uniqueField === 'none' | 'external_id'`).
   * Loads pipeline catalog once per chunk, enforces canonical stage/currency/gate rules, and writes
   * deals + audit events in O(1) SQL statements.
   */
  private async batchUpsertDealsTx(
    client: PoolClient,
    ctx: ActorContext,
    uniqueField: 'none' | 'external_id',
    entries: ReadonlyArray<{ key: string; extId: string; merged: Record<string, unknown> }>,
  ): Promise<Array<{ key: string; action: 'created' | 'updated'; id: string }>> {
    if (entries.length === 0) return [];
    const meta = await loadObjectMeta(client, 'deal', ctx.orgId);
    if (!meta) throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object 'deal'`);

    const catalog: OrgPipelineCatalog = await loadOrgPipelineCatalogTx(client);
    const reqFields = [...meta.customFieldsBySlug.values()].filter((f) => f.isRequired).map((f) => f.slug);
    const needsObjectValidation = reqFields.length > 0 || meta.validationRules.length > 0;
    const isAgent = ctx.actorKind === 'agent' || Boolean(ctx.agentPrincipal);
    const isBulkImport = ctx.sourceKind === 'bulk';

    const existingByExtId = new Map<string, Record<string, unknown>>();
    if (uniqueField === 'external_id') {
      const existingRes = await client.query<Record<string, unknown> & { ext_key: string; close_date_text: string | null }>(
        `SELECT DISTINCT ON (k.ext_key) k.ext_key, d.*, d.close_date::text AS close_date_text
         FROM unnest($1::text[]) AS k(ext_key)
         JOIN public.crm_deals d
           ON d.archived_at IS NULL
          AND (d.custom_fields->'external_refs'->>'generic_id' = k.ext_key OR d.custom_fields->>'external_id' = k.ext_key)
         ORDER BY k.ext_key, d.created_at ASC`,
        [entries.map((e) => e.extId)],
      );
      for (const row of existingRes.rows) {
        const { ext_key, close_date_text, ...dealRow } = row;
        dealRow.close_date = close_date_text;
        existingByExtId.set(ext_key, hydrateNumericCols(dealRow));
      }
    }

    interface PreparedInsert {
      key: string;
      title: string;
      pipelineSlug: string;
      stageSlug: string;
      status: 'open' | 'won' | 'lost';
      explicitWonAt: string | null;
      amountCents: number | string;
      currency: string;
      probabilityBps: number;
      forecastCategory: string;
      closeDate: string | null;
      companyId: string | null;
      primaryPersonId: string | null;
      ownerId: string;
      teamId: string | null;
      visibilityScope: string;
      storeId: string | null;
      customFieldsJson: string;
      evalRecord: Record<string, unknown>;
      stageGates: StageGateSpec[];
      effectiveWonTransition: boolean;
    }

    interface PreparedUpdate {
      key: string;
      id: string;
      title: string;
      pipelineSlug: string;
      stageSlug: string;
      status: 'open' | 'won' | 'lost';
      amountCents: number | string;
      currency: string;
      probabilityBps: number;
      forecastCategory: string;
      closeDate: string | null;
      lossReasonCode: string | null;
      companyId: string | null;
      primaryPersonId: string | null;
      ownerId: string | null;
      teamId: string | null;
      visibilityScope: string;
      stageChanged: boolean;
      nextCustomFieldsJson: string | null;
      explicitWonAt: string | null;
      explicitCloseDate: string | null;
      statusBecomingWon: boolean;
      evalRecord: Record<string, unknown>;
      stageGates: StageGateSpec[];
      effectiveWonTransition: boolean;
      auditAction: 'deal.stage_changed' | 'record.updated';
      auditChanges: Record<string, unknown>;
    }

    const collectStageGates = (
      pipelineSlug: string,
      targetStageSlug: string,
      opts: { stageChanged?: boolean; creatingDeal?: boolean; statusBecomingWon?: boolean },
    ): { stageGates: StageGateSpec[]; effectiveWonTransition: boolean } => {
      const stageGates: StageGateSpec[] = [];
      let effectiveWonTransition = Boolean(opts.statusBecomingWon);
      const needsLookup = Boolean(opts.stageChanged || opts.creatingDeal || opts.statusBecomingWon);
      if (!needsLookup) return { stageGates, effectiveWonTransition };

      const pip = catalog.bySlug.get(pipelineSlug);
      if (pip?.archivedAt) {
        throw new CrmDomainError(409, 'PIPELINE_ARCHIVED', `Cannot move deal into archived pipeline '${pipelineSlug}'`);
      }
      const targetRow = pip?.stages.find((s) => s.slug === targetStageSlug);
      const wonRow = pip?.stages.find((s) => s.stageCategory === 'won');
      const targetCat = targetRow?.stageCategory ?? null;
      if (targetCat === 'won') effectiveWonTransition = true;

      const pushGate = (gate: StageGateSpec | null | undefined) => {
        if (gate && Object.keys(gate).length > 0) stageGates.push(gate);
      };
      if (opts.stageChanged) {
        pushGate(targetRow?.stageGate as StageGateSpec | null | undefined);
        if (opts.statusBecomingWon && targetCat !== 'won') {
          pushGate(wonRow?.stageGate as StageGateSpec | null | undefined);
        }
      } else if (opts.creatingDeal) {
        const targetRequiresApproval = Boolean(targetRow?.stageGate?.requires_approval);
        if (targetRequiresApproval || targetCat === 'won' || Boolean(opts.statusBecomingWon)) {
          pushGate(targetRow?.stageGate as StageGateSpec | null | undefined);
          if (opts.statusBecomingWon && targetCat !== 'won') {
            pushGate(wonRow?.stageGate as StageGateSpec | null | undefined);
          }
        }
      } else if (opts.statusBecomingWon) {
        pushGate((targetCat === 'won' ? targetRow : wonRow)?.stageGate as StageGateSpec | null | undefined);
      }
      return { stageGates, effectiveWonTransition };
    };

    const toInsert: PreparedInsert[] = [];
    const toUpdate: PreparedUpdate[] = [];

    for (const entry of entries) {
      const data = entry.merged;
      const dealMoneyMeta = getCsvRowMoneyMeta(data);
      const { external_id: rawExtField, ...restDeal } = data;
      const dealPatch: Record<string, unknown> = { ...restDeal };
      if (dealMoneyMeta) setCsvRowMoneyMeta(dealPatch, dealMoneyMeta);
      if (typeof dealPatch.stage_slug === 'string') {
        const trimmedStage = dealPatch.stage_slug.trim();
        if (trimmedStage) dealPatch.stage_slug = trimmedStage;
        else delete dealPatch.stage_slug;
      }

      const extId = (entry.extId.trim() || (typeof rawExtField === 'string' ? rawExtField.trim() : '')).trim();
      if (uniqueField === 'external_id' && !extId) {
        throw new CrmDomainError(422, 'INVALID_UNIQUE_VALUE', `Deal upsert by 'external_id' requires a non-empty external_id`);
      }
      if (extId) {
        const cf = asPlainJsonObject(dealPatch.custom_fields);
        const refs = asPlainJsonObject(cf.external_refs);
        dealPatch.custom_fields = {
          ...cf,
          external_id: extId,
          external_refs: { ...refs, generic_id: extId },
        };
      }

      const existing = uniqueField === 'external_id' ? existingByExtId.get(extId) : undefined;
      if (existing) {
        const reconciled = reconcileCsvMoneyForRecord('deal', dealPatch, {
          currency: String(existing.currency ?? 'USD'),
          amount_cents: existing.amount_cents,
        });
        const hasCustomFieldsPatch = reconciled.custom_fields !== undefined;
        const nextCustomFields = hasCustomFieldsPatch
          ? mergeCustomFieldsPatch(existing.custom_fields, reconciled.custom_fields)
          : existing.custom_fields;
        const validCurrency =
          reconciled.currency !== undefined
            ? requireValidCurrency(reconciled.currency, String(existing.currency ?? 'USD'))
            : String(existing.currency ?? 'USD');
        const merged: Record<string, unknown> = hydrateNumericCols({
          ...existing,
          ...reconciled,
          currency: validCurrency,
          custom_fields: nextCustomFields,
        });
        const stageChanged =
          (reconciled.stage_slug !== undefined && reconciled.stage_slug !== existing.stage_slug) ||
          (reconciled.pipeline_slug !== undefined && reconciled.pipeline_slug !== existing.pipeline_slug);
        const explicitPatchForecast =
          typeof reconciled.forecast_category === 'string' && reconciled.forecast_category.trim()
            ? reconciled.forecast_category.trim()
            : null;
        if (stageChanged) {
          const explicitProb = extractExplicitDealProbability(reconciled);
          const explicitStatus =
            reconciled.status === 'open' || reconciled.status === 'won' || reconciled.status === 'lost'
              ? reconciled.status
              : null;
          const resolvedStage = resolveCanonicalDealStageFromCatalog(catalog, {
            orgId: ctx.orgId,
            pipelineSlug: String(merged.pipeline_slug),
            stageInput: String(merged.stage_slug),
            explicitStatus,
            explicitProbabilityBps: explicitProb.value,
            explicitForecastCategory: explicitPatchForecast,
            hasExplicitProbability: explicitProb.hasExplicit,
            allowDefaultStageWhenOmitted: false,
          });
          merged.pipeline_slug = resolvedStage.pipelineSlug;
          merged.stage_slug = resolvedStage.stageSlug;
          merged.status = resolvedStage.status;
          merged.probability_bps = resolvedStage.probabilityBps;
          merged.forecast_category = resolvedStage.forecastCategory;
        } else {
          if (reconciled.probability_bps !== undefined) {
            const explicitProb = extractExplicitDealProbability(reconciled);
            merged.probability_bps =
              explicitProb.hasExplicit && explicitProb.value !== null
                ? explicitProb.value
                : existing.probability_bps;
          }
          const effectiveStatus: 'open' | 'won' | 'lost' =
            merged.status === 'won' || merged.status === 'lost' ? merged.status : 'open';
          const statusChanged = String(merged.status ?? '') !== String(existing.status ?? '');
          const existingForecast =
            typeof existing.forecast_category === 'string' ? existing.forecast_category : null;
          merged.forecast_category = deriveCanonicalForecastCategory(
            effectiveStatus,
            Number(merged.probability_bps),
            statusChanged ? explicitPatchForecast : (explicitPatchForecast ?? existingForecast),
          );
        }

        const statusBecomingWon =
          String(merged.status ?? '') === 'won' && String(existing.status ?? '') !== 'won';
        const { stageGates, effectiveWonTransition } = collectStageGates(
          String(merged.pipeline_slug),
          String(merged.stage_slug),
          { stageChanged, statusBecomingWon },
        );
        const evalRecord =
          merged.custom_fields && typeof merged.custom_fields === 'object' && !Array.isArray(merged.custom_fields)
            ? { ...(merged.custom_fields as Record<string, unknown>), ...merged }
            : merged;

        const explicitWonAt =
          typeof reconciled.won_at === 'string' && reconciled.won_at.trim().length > 0
            ? reconciled.won_at.trim()
            : null;
        const explicitCloseDate =
          typeof reconciled.close_date === 'string' && reconciled.close_date.trim().length > 0
            ? reconciled.close_date.trim()
            : null;
        const closeDateVal =
          merged.close_date !== undefined && merged.close_date !== null && String(merged.close_date).trim() !== ''
            ? String(merged.close_date).trim()
            : null;

        toUpdate.push({
          key: entry.key,
          id: String(existing.id),
          title: String(merged.title),
          pipelineSlug: String(merged.pipeline_slug),
          stageSlug: String(merged.stage_slug),
          status: (merged.status === 'won' || merged.status === 'lost' ? merged.status : 'open'),
          amountCents: exactCents(merged.amount_cents),
          currency: String(merged.currency),
          probabilityBps: Number(merged.probability_bps),
          forecastCategory: String(merged.forecast_category),
          closeDate: closeDateVal,
          lossReasonCode: merged.loss_reason_code ? String(merged.loss_reason_code) : null,
          companyId: merged.company_id ? String(merged.company_id) : null,
          primaryPersonId: merged.primary_person_id ? String(merged.primary_person_id) : null,
          ownerId: merged.owner_id ? String(merged.owner_id) : null,
          teamId: merged.team_id ? String(merged.team_id) : null,
          visibilityScope: String(merged.visibility_scope ?? 'org'),
          stageChanged,
          nextCustomFieldsJson: hasCustomFieldsPatch ? JSON.stringify(nextCustomFields) : null,
          explicitWonAt,
          explicitCloseDate,
          statusBecomingWon,
          evalRecord,
          stageGates,
          effectiveWonTransition,
          auditAction: stageChanged ? 'deal.stage_changed' : 'record.updated',
          auditChanges: { external_id: extId, stage_slug: String(merged.stage_slug) },
        });
      } else {
        const title = typeof dealPatch.title === 'string' ? dealPatch.title.trim() : '';
        if (!title) {
          throw new CrmDomainError(
            422,
            'MISSING_DEAL_TITLE',
            uniqueField === 'external_id'
              ? `Deal row for external_id '${extId}' requires a non-empty title`
              : 'Deal row requires a non-empty title',
          );
        }
        dealPatch.title = title;
        const reconciled = reconcileCsvMoneyForRecord('deal', dealPatch, null);
        const validCurrency = requireValidCurrency(reconciled.currency);
        const explicitProb = extractExplicitDealProbability(reconciled);
        const explicitStatus =
          reconciled.status === 'open' || reconciled.status === 'won' || reconciled.status === 'lost'
            ? reconciled.status
            : null;
        const resolvedStage = resolveCanonicalDealStageFromCatalog(catalog, {
          orgId: ctx.orgId,
          pipelineSlug: typeof reconciled.pipeline_slug === 'string' ? reconciled.pipeline_slug : null,
          stageInput: typeof reconciled.stage_slug === 'string' ? reconciled.stage_slug : null,
          explicitStatus,
          explicitProbabilityBps: explicitProb.value,
          explicitForecastCategory: typeof reconciled.forecast_category === 'string' ? reconciled.forecast_category : null,
          hasExplicitProbability: explicitProb.hasExplicit,
          allowDefaultStageWhenOmitted: true,
        });
        const candidate: Record<string, unknown> = {
          ...reconciled,
          pipeline_slug: resolvedStage.pipelineSlug,
          stage_slug: resolvedStage.stageSlug,
          status: resolvedStage.status,
          probability_bps: resolvedStage.probabilityBps,
          forecast_category: resolvedStage.forecastCategory,
          currency: validCurrency,
        };
        const { stageGates, effectiveWonTransition } = collectStageGates(
          resolvedStage.pipelineSlug,
          resolvedStage.stageSlug,
          { creatingDeal: true, statusBecomingWon: resolvedStage.status === 'won' },
        );
        const evalRecord =
          candidate.custom_fields && typeof candidate.custom_fields === 'object' && !Array.isArray(candidate.custom_fields)
            ? { ...(candidate.custom_fields as Record<string, unknown>), ...candidate }
            : candidate;

        const explicitWonAt =
          typeof reconciled.won_at === 'string' && reconciled.won_at.trim().length > 0
            ? reconciled.won_at.trim()
            : null;
        const closeDateVal =
          reconciled.close_date !== undefined && reconciled.close_date !== null && String(reconciled.close_date).trim() !== ''
            ? String(reconciled.close_date).trim()
            : null;

        toInsert.push({
          key: entry.key,
          title,
          pipelineSlug: resolvedStage.pipelineSlug,
          stageSlug: resolvedStage.stageSlug,
          status: resolvedStage.status,
          explicitWonAt,
          amountCents: exactCents(reconciled.amount_cents ?? 0),
          currency: validCurrency,
          probabilityBps: resolvedStage.probabilityBps,
          forecastCategory: resolvedStage.forecastCategory,
          closeDate: closeDateVal,
          companyId: reconciled.company_id ? String(reconciled.company_id) : null,
          primaryPersonId: reconciled.primary_person_id ? String(reconciled.primary_person_id) : null,
          ownerId: typeof reconciled.owner_id === 'string' && reconciled.owner_id.trim() ? reconciled.owner_id.trim() : ctx.actorId,
          teamId: reconciled.team_id ? String(reconciled.team_id) : null,
          visibilityScope: String(reconciled.visibility_scope ?? 'org'),
          storeId: reconciled.store_id ? String(reconciled.store_id) : null,
          customFieldsJson: JSON.stringify(reconciled.custom_fields ?? {}),
          evalRecord,
          stageGates,
          effectiveWonTransition,
        });
      }
    }

    // Enforce object validation & stage gates across all inserts and updates
    const anyGateCheck =
      needsObjectValidation ||
      toInsert.some((r) => r.stageGates.length > 0 || (isAgent && r.effectiveWonTransition)) ||
      toUpdate.some((r) => r.stageGates.length > 0 || (isAgent && r.effectiveWonTransition));

    if (anyGateCheck) {
      const kernel = await initKernel();
      const linkRolesById = new Map<string, string[]>();
      const updatesNeedingLinks = toUpdate.filter(
        (u) =>
          u.stageGates.some(
            (g) => (g.required_link_roles?.length ?? 0) > 0 || (g.rules ?? []).some((r) => r.expr.includes('link')),
          ) || meta.validationRules.some((r) => r.expr.includes('link')),
      );
      if (updatesNeedingLinks.length > 0) {
        const lr = await client.query<{ source_record_id: string; role: string }>(
          `SELECT DISTINCT source_record_id, role
           FROM public.crm_record_links
           WHERE source_object_slug = 'deal'
             AND source_record_id = ANY($1::uuid[])
             AND role IS NOT NULL`,
          [updatesNeedingLinks.map((u) => u.id)],
        );
        for (const row of lr.rows) {
          const arr = linkRolesById.get(row.source_record_id) ?? [];
          arr.push(row.role);
          linkRolesById.set(row.source_record_id, arr);
        }
      }

      const validateItem = (
        evalRecord: Record<string, unknown>,
        stageGates: StageGateSpec[],
        effectiveWonTransition: boolean,
        targetStageSlug: string,
        linkRoles: string[],
      ) => {
        const allViolations: GateViolation[] = [];
        let requiresApproval = false;
        if (needsObjectValidation) {
          const res = kernel.evaluateStageGate(
            { required_fields: reqFields, required_link_roles: [], rules: meta.validationRules, requires_approval: false },
            evalRecord,
            linkRoles,
          );
          allViolations.push(...res.violations);
        }
        for (const gate of stageGates) {
          const gateRes = kernel.evaluateStageGate(gate, evalRecord, linkRoles);
          allViolations.push(...gateRes.violations);
          if (gateRes.requires_approval) requiresApproval = true;
        }
        if (isAgent && effectiveWonTransition) requiresApproval = true;
        if (allViolations.length > 0) {
          throw new CrmDomainError(
            422,
            'VALIDATION_OR_STAGE_GATE_FAILED',
            allViolations.map((v) => v.message).join('; '),
            { violations: allViolations },
          );
        }
        if (requiresApproval) {
          throw new CrmDomainError(
            403,
            'APPROVAL_REQUIRED',
            `Transition into stage '${targetStageSlug}' requires a verified Action Ledger approval warrant`,
            { stage_slug: targetStageSlug, requires_approval: true },
          );
        }
      };

      for (const item of toInsert) {
        validateItem(item.evalRecord, item.stageGates, item.effectiveWonTransition, item.stageSlug, []);
      }
      for (const item of toUpdate) {
        validateItem(
          item.evalRecord,
          item.stageGates,
          item.effectiveWonTransition,
          item.stageSlug,
          linkRolesById.get(item.id) ?? [],
        );
      }
    }

    const resultByKey = new Map<string, { action: 'created' | 'updated'; id: string }>();
    const auditIds: string[] = [];
    const auditActions: string[] = [];
    const auditChanges: string[] = [];

    if (toUpdate.length > 0) {
      await client.query(
        `UPDATE public.crm_deals d
         SET title = u.title,
             pipeline_slug = u.pipeline_slug,
             stage_slug = u.stage_slug,
             status = u.status,
             won_at = CASE
               WHEN u.status = 'won' THEN
                 CASE
                   WHEN $20::boolean THEN COALESCE(
                     u.explicit_won_at,
                     CASE WHEN u.explicit_close_date IS NOT NULL THEN (u.explicit_close_date::timestamp AT TIME ZONE 'UTC') ELSE NULL END,
                     d.won_at,
                     CASE WHEN u.close_date IS NOT NULL THEN (u.close_date::timestamp AT TIME ZONE 'UTC') ELSE NULL END
                   )
                   WHEN u.status_becoming_won THEN COALESCE(u.explicit_won_at, d.won_at, now())
                   ELSE COALESCE(
                     u.explicit_won_at,
                     d.won_at,
                     CASE WHEN u.explicit_close_date IS NOT NULL THEN (u.explicit_close_date::timestamp AT TIME ZONE 'UTC') ELSE NULL END
                   )
                 END
               ELSE NULL
             END,
             amount_cents = u.amount_cents,
             currency = u.currency,
             probability_bps = u.probability_bps,
             forecast_category = u.forecast_category,
             close_date = u.close_date,
             loss_reason_code = u.loss_reason_code,
             company_id = u.company_id,
             primary_person_id = u.primary_person_id,
             owner_id = u.owner_id,
             team_id = u.team_id,
             visibility_scope = u.visibility_scope,
             stage_entered_at = CASE WHEN u.stage_changed THEN now() ELSE d.stage_entered_at END,
             custom_fields = ${buildImmutableCustomFieldsUpdateSql('u.next_custom_fields')},
             updated_at = now()
         FROM unnest(
           $1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::text[],
           $8::smallint[], $9::text[], $10::date[], $11::text[], $12::uuid[], $13::uuid[],
           $14::text[], $15::uuid[], $16::text[], $17::boolean[], $18::jsonb[],
           $19::timestamptz[], $21::date[], $22::boolean[]
         ) AS u(
           id, title, pipeline_slug, stage_slug, status, amount_cents, currency,
           probability_bps, forecast_category, close_date, loss_reason_code, company_id, primary_person_id,
           owner_id, team_id, visibility_scope, stage_changed, next_custom_fields,
           explicit_won_at, explicit_close_date, status_becoming_won
         )
         WHERE d.id = u.id`,
        [
          toUpdate.map((u) => u.id),
          toUpdate.map((u) => u.title),
          toUpdate.map((u) => u.pipelineSlug),
          toUpdate.map((u) => u.stageSlug),
          toUpdate.map((u) => u.status),
          toUpdate.map((u) => u.amountCents),
          toUpdate.map((u) => u.currency),
          toUpdate.map((u) => u.probabilityBps),
          toUpdate.map((u) => u.forecastCategory),
          toUpdate.map((u) => u.closeDate),
          toUpdate.map((u) => u.lossReasonCode),
          toUpdate.map((u) => u.companyId),
          toUpdate.map((u) => u.primaryPersonId),
          toUpdate.map((u) => u.ownerId),
          toUpdate.map((u) => u.teamId),
          toUpdate.map((u) => u.visibilityScope),
          toUpdate.map((u) => u.stageChanged),
          toUpdate.map((u) => u.nextCustomFieldsJson),
          toUpdate.map((u) => u.explicitWonAt),
          isBulkImport,
          toUpdate.map((u) => u.explicitCloseDate),
          toUpdate.map((u) => u.statusBecomingWon),
        ],
      );
      for (const u of toUpdate) {
        resultByKey.set(u.key, { action: 'updated', id: u.id });
        auditIds.push(u.id);
        auditActions.push(u.auditAction);
        auditChanges.push(JSON.stringify(u.auditChanges));
      }
    }

    if (toInsert.length > 0) {
      const insRes = await client.query<{ id: string }>(
        `WITH src AS (
           SELECT u.*
           FROM unnest(
             $2::text[], $3::text[], $4::text[], $5::text[], $6::timestamptz[], $7::bigint[],
             $8::text[], $9::smallint[], $10::text[], $11::date[], $12::uuid[], $13::uuid[],
             $14::text[], $15::uuid[], $16::text[], $17::text[], $18::jsonb[]
           ) WITH ORDINALITY AS u(
             title, pipeline_slug, stage_slug, status, explicit_won_at, amount_cents,
             currency, probability_bps, forecast_category, close_date, company_id, primary_person_id,
             owner_id, team_id, visibility_scope, store_id, custom_fields, ord
           )
         ),
         ins AS (
           INSERT INTO public.crm_deals
             (org_id, title, pipeline_slug, stage_slug, status, won_at, amount_cents, currency, probability_bps, forecast_category, close_date, company_id, primary_person_id, owner_id, team_id, visibility_scope, store_id, custom_fields)
           SELECT
             $1, src.title, src.pipeline_slug, src.stage_slug, src.status,
             CASE
               WHEN src.status = 'won' THEN
                 CASE
                   WHEN $19::boolean THEN COALESCE(
                     src.explicit_won_at,
                     CASE WHEN src.close_date IS NOT NULL THEN (src.close_date::timestamp AT TIME ZONE 'UTC') ELSE NULL END
                   )
                   ELSE COALESCE(src.explicit_won_at, now())
                 END
               ELSE NULL
             END,
             src.amount_cents, src.currency, src.probability_bps, src.forecast_category, src.close_date,
             src.company_id, src.primary_person_id, src.owner_id, src.team_id, src.visibility_scope, src.store_id, src.custom_fields
           FROM src
           ORDER BY src.ord
           RETURNING id
         )
         SELECT id FROM ins`,
        [
          ctx.orgId,
          toInsert.map((r) => r.title),
          toInsert.map((r) => r.pipelineSlug),
          toInsert.map((r) => r.stageSlug),
          toInsert.map((r) => r.status),
          toInsert.map((r) => r.explicitWonAt),
          toInsert.map((r) => r.amountCents),
          toInsert.map((r) => r.currency),
          toInsert.map((r) => r.probabilityBps),
          toInsert.map((r) => r.forecastCategory),
          toInsert.map((r) => r.closeDate),
          toInsert.map((r) => r.companyId),
          toInsert.map((r) => r.primaryPersonId),
          toInsert.map((r) => r.ownerId),
          toInsert.map((r) => r.teamId),
          toInsert.map((r) => r.visibilityScope),
          toInsert.map((r) => r.storeId),
          toInsert.map((r) => r.customFieldsJson),
          isBulkImport,
        ],
      );
      for (let i = 0; i < insRes.rows.length; i += 1) {
        const id = insRes.rows[i]!.id;
        const item = toInsert[i]!;
        resultByKey.set(item.key, { action: 'created', id });
        auditIds.push(id);
        auditActions.push('record.created');
        auditChanges.push(JSON.stringify({ title: item.title, pipeline_slug: item.pipelineSlug, stage_slug: item.stageSlug }));
      }
    }

    if (auditIds.length > 0) {
      await client.query(
        `INSERT INTO public.crm_audit_events
          (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
         SELECT $1, 'deal', u.id, u.action, $5, $6, $7, $8, u.changes
         FROM unnest($2::uuid[], $3::text[], $4::jsonb[]) AS u(id, action, changes)`,
        [
          ctx.orgId,
          auditIds,
          auditActions,
          auditChanges,
          ctx.sourceKind,
          ctx.actorKind,
          ctx.actorId,
          ctx.ledgerReceiptId ?? null,
        ],
      );
    }

    return entries.map((e) => {
      const r = resultByKey.get(e.key)!;
      return { key: e.key, action: r.action, id: r.id };
    });
  }

  private async runBulkIngestJobTx(
    client: PoolClient,
    ctx: ActorContext,
    objectSlug: string,
    uniqueField: string,
    rows: Record<string, unknown>[],
  ): Promise<Record<string, unknown> & { rowDispositions: BulkIngestRowDisposition[] }> {
      const jobRes = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_bulk_jobs (org_id, kind, object_slug, unique_field, status, created_by)
         VALUES ($1, 'ingest', $2, $3, 'running', $4)
         RETURNING *`,
        [ctx.orgId, objectSlug, uniqueField, ctx.actorId],
      );
      const job = jobRes.rows[0]!;
      let processed = 0;
      let failed = 0;
      const errors: Array<{ rowIndex: number; code?: string; message: string }> = [];
      const rowDispositions: BulkIngestRowDisposition[] = [];
      const bulkCtx: ActorContext = { ...ctx, sourceKind: 'bulk' };
      const CHUNK_SIZE = 500;
      const isCompanyDomain = objectSlug === 'company' && (uniqueField === 'domain_norm' || uniqueField === 'domain');
      const isPersonEmail = objectSlug === 'person' && (uniqueField === 'primary_email_norm' || uniqueField === 'email');
      const isDealBulk = objectSlug === 'deal' && (uniqueField === 'none' || uniqueField === 'external_id');

      if (isCompanyDomain || isPersonEmail) {
        // Fast path: pre-validate & coalesce keys, then bulk UNNEST in chunks of 500 with O(k log N) binary-split bisection
        const validMap = new Map<
          string,
          { merged: Record<string, unknown>; rowCount: number; sourceIndices: number[] }
        >();
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i]!;
          const rawKey = row[uniqueField];
          const normKey =
            typeof rawKey === 'string'
              ? isCompanyDomain
                ? normalizeDomain(rawKey)
                : normalizeEmail(rawKey)
              : null;
          if (!normKey) {
            const msg = `Invalid ${uniqueField} '${String(rawKey ?? '')}'`;
            failed++;
            errors.push({ rowIndex: i, code: 'INVALID_UNIQUE_VALUE', message: msg });
            rowDispositions.push({
              rowIndex: i,
              disposition: 'rejected',
              uniqueValue: String(rawKey ?? ''),
              errorCode: 'INVALID_UNIQUE_VALUE',
              errorMessage: msg,
            });
            continue;
          }
          const prev = validMap.get(normKey);
          validMap.set(normKey, {
            merged: mergeImportFields(prev?.merged, row, isPersonEmail),
            rowCount: (prev?.rowCount ?? 0) + 1,
            sourceIndices: prev ? [...prev.sourceIndices, i] : [i],
          });
        }

        const allEntries = [...validMap.entries()].map(([normKey, v]) => ({ normKey, ...v }));
        for (let off = 0; off < allEntries.length; off += CHUNK_SIZE) {
          const chunk = allEntries.slice(off, off + CHUNK_SIZE);
          await this.bisectChunkTx(
            client,
            `bulk_std_${off}`,
            chunk,
            async (slice, isFallbackLeaf) => {
              if (isFallbackLeaf && !isPersonEmail) {
                const entry = slice[0]!;
                const res = await this.upsertByUniqueFieldTx(
                  client,
                  bulkCtx,
                  objectSlug,
                  uniqueField,
                  entry.normKey,
                  entry.merged,
                );
                return [{ key: entry.normKey, action: res.action, id: String(res.record.id) }];
              }
              return this.batchUpsertStandardTx(
                client,
                bulkCtx,
                isCompanyDomain ? 'company' : 'person',
                slice.map((c) => ({ normKey: c.normKey, merged: c.merged })),
              );
            },
            (slice, results) => {
              const byKey = new Map(results.map((r) => [r.key, r]));
              for (const c of slice) {
                const outcome = byKey.get(c.normKey);
                processed += c.rowCount;
                c.sourceIndices.forEach((srcIdx, pos) => {
                  rowDispositions.push({
                    rowIndex: srcIdx,
                    disposition: pos === 0 ? (outcome?.action ?? 'created') : 'consolidated_duplicate',
                    recordId: outcome?.id,
                    uniqueValue: c.normKey,
                  });
                });
              }
            },
            (entry, err) => {
              const code = err instanceof CrmDomainError ? err.code : 'INGEST_ERROR';
              const message = err instanceof Error ? err.message : String(err);
              failed += entry.rowCount;
              for (const srcIdx of entry.sourceIndices) {
                errors.push({ rowIndex: srcIdx, code, message });
                rowDispositions.push({
                  rowIndex: srcIdx,
                  disposition: 'rejected',
                  uniqueValue: entry.normKey,
                  errorCode: code,
                  errorMessage: message,
                });
              }
            },
          );
        }
      } else if (isDealBulk) {
        const dealEntries: Array<{
          key: string;
          extId: string;
          uniqueValue: string;
          merged: Record<string, unknown>;
          rowCount: number;
          sourceIndices: number[];
        }> = [];

        if (uniqueField === 'none') {
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i]!;
            const rawExt = typeof row.external_id === 'string' ? row.external_id.trim() : '';
            dealEntries.push({
              key: `create:${i}`,
              extId: rawExt,
              uniqueValue: String(row[uniqueField] ?? ''),
              merged: row,
              rowCount: 1,
              sourceIndices: [i],
            });
          }
        } else {
          const validMap = new Map<
            string,
            { extId: string; merged: Record<string, unknown>; rowCount: number; sourceIndices: number[] }
          >();
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i]!;
            const rawKey = typeof row[uniqueField] === 'string' ? row[uniqueField].trim() : String(row[uniqueField] ?? '').trim();
            if (!rawKey) {
              const msg = `Deal upsert by 'external_id' requires a non-empty external_id`;
              failed++;
              errors.push({ rowIndex: i, code: 'INVALID_UNIQUE_VALUE', message: msg });
              rowDispositions.push({
                rowIndex: i,
                disposition: 'rejected',
                uniqueValue: '',
                errorCode: 'INVALID_UNIQUE_VALUE',
                errorMessage: msg,
              });
              continue;
            }
            const prev = validMap.get(rawKey);
            validMap.set(rawKey, {
              extId: rawKey,
              merged: mergeImportFields(prev?.merged, row, false),
              rowCount: (prev?.rowCount ?? 0) + 1,
              sourceIndices: prev ? [...prev.sourceIndices, i] : [i],
            });
          }
          for (const [extId, v] of validMap) {
            dealEntries.push({ key: extId, uniqueValue: extId, ...v });
          }
        }

        for (let off = 0; off < dealEntries.length; off += CHUNK_SIZE) {
          const chunk = dealEntries.slice(off, off + CHUNK_SIZE);
          await this.bisectChunkTx(
            client,
            `bulk_deal_${off}`,
            chunk,
            (slice) =>
              this.batchUpsertDealsTx(
                client,
                bulkCtx,
                uniqueField,
                slice.map((c) => ({ key: c.key, extId: c.extId, merged: c.merged })),
              ),
            (slice, results) => {
              const byKey = new Map(results.map((r) => [r.key, r]));
              for (const c of slice) {
                const outcome = byKey.get(c.key);
                processed += c.rowCount;
                c.sourceIndices.forEach((srcIdx, pos) => {
                  rowDispositions.push({
                    rowIndex: srcIdx,
                    disposition: pos === 0 ? (outcome?.action ?? 'created') : 'consolidated_duplicate',
                    recordId: outcome?.id,
                    uniqueValue: c.uniqueValue,
                  });
                });
              }
            },
            (entry, err) => {
              const code = err instanceof CrmDomainError ? err.code : 'INGEST_ERROR';
              const message = err instanceof Error ? err.message : String(err);
              failed += entry.rowCount;
              for (const srcIdx of entry.sourceIndices) {
                errors.push({ rowIndex: srcIdx, code, message });
                rowDispositions.push({
                  rowIndex: srcIdx,
                  disposition: 'rejected',
                  uniqueValue: entry.uniqueValue,
                  errorCode: code,
                  errorMessage: message,
                });
              }
            },
          );
        }
      } else {
        const customMeta = await loadObjectMeta(client, objectSlug, ctx.orgId);
        const uniqueFieldMeta =
          customMeta?.kind === 'custom' ? customMeta.customFieldsBySlug.get(uniqueField) : undefined;

        if (customMeta?.kind === 'custom' && customMeta.objectId && uniqueFieldMeta?.isUnique) {
          const validMap = new Map<
            string,
            { rawKey: string; merged: Record<string, unknown>; rowCount: number; sourceIndices: number[] }
          >();
          for (let i = 0; i < rows.length; i++) {
            const row = rows[i]!;
            const rawKey = typeof row[uniqueField] === 'string' ? row[uniqueField].trim() : String(row[uniqueField] ?? '').trim();
            if (!rawKey) {
              const msg = `Invalid ${uniqueField} ''`;
              failed++;
              errors.push({ rowIndex: i, code: 'INVALID_UNIQUE_VALUE', message: msg });
              rowDispositions.push({
                rowIndex: i,
                disposition: 'rejected',
                uniqueValue: '',
                errorCode: 'INVALID_UNIQUE_VALUE',
                errorMessage: msg,
              });
              continue;
            }
            const normKey = rawKey.toLowerCase();
            const prev = validMap.get(normKey);
            validMap.set(normKey, {
              rawKey,
              merged: prev ? { ...prev.merged, ...row } : { ...row },
              rowCount: (prev?.rowCount ?? 0) + 1,
              sourceIndices: prev ? [...prev.sourceIndices, i] : [i],
            });
          }

          const allEntries = [...validMap.entries()].map(([normKey, v]) => ({ normKey, ...v }));
          for (let off = 0; off < allEntries.length; off += CHUNK_SIZE) {
            const chunk = allEntries.slice(off, off + CHUNK_SIZE);
            await this.bisectChunkTx(
              client,
              `bulk_custom_${off}`,
              chunk,
              async (slice, isFallbackLeaf) => {
                if (isFallbackLeaf) {
                  const entry = slice[0]!;
                  const res = await this.upsertByUniqueFieldTx(
                    client,
                    bulkCtx,
                    objectSlug,
                    uniqueField,
                    entry.rawKey,
                    entry.merged,
                  );
                  return [{ key: entry.normKey, action: res.action, id: String(res.record.id) }];
                }
                return this.batchUpsertCustomTx(
                  client,
                  bulkCtx,
                  customMeta,
                  uniqueFieldMeta.id,
                  uniqueField,
                  slice.map((c) => ({ normKey: c.normKey, rawKey: c.rawKey, merged: c.merged })),
                );
              },
              (slice, results) => {
                const byKey = new Map(results.map((r) => [r.key, r]));
                for (const c of slice) {
                  const outcome = byKey.get(c.normKey);
                  processed += c.rowCount;
                  c.sourceIndices.forEach((srcIdx, pos) => {
                    rowDispositions.push({
                      rowIndex: srcIdx,
                      disposition: pos === 0 ? (outcome?.action ?? 'created') : 'consolidated_duplicate',
                      recordId: outcome?.id,
                      uniqueValue: c.rawKey,
                    });
                  });
                }
              },
              (entry, err) => {
                const code = err instanceof CrmDomainError ? err.code : 'INGEST_ERROR';
                const message = err instanceof Error ? err.message : String(err);
                failed += entry.rowCount;
                for (const srcIdx of entry.sourceIndices) {
                  errors.push({ rowIndex: srcIdx, code, message });
                  rowDispositions.push({
                    rowIndex: srcIdx,
                    disposition: 'rejected',
                    uniqueValue: entry.rawKey,
                    errorCode: code,
                    errorMessage: message,
                  });
                }
              },
            );
          }
        } else {
          // Unsupported object or non-unique field: reject every row deterministically without per-row DB loops
          const errCode = !customMeta
            ? 'OBJECT_NOT_FOUND'
            : customMeta.kind === 'custom'
              ? 'FIELD_NOT_UNIQUE'
              : 'UNSUPPORTED_UPSERT_FIELD';
          const errMsg = !customMeta
            ? `Unknown object '${objectSlug}'`
            : customMeta.kind === 'custom'
              ? `Field '${uniqueField}' is not a unique field on '${objectSlug}'`
              : `Cannot upsert '${objectSlug}' by '${uniqueField}'`;
          for (let i = 0; i < rows.length; i++) {
            failed++;
            errors.push({ rowIndex: i, code: errCode, message: errMsg });
            rowDispositions.push({
              rowIndex: i,
              disposition: 'rejected',
              uniqueValue: String(rows[i]![uniqueField] ?? ''),
              errorCode: errCode,
              errorMessage: errMsg,
            });
          }
        }
      }

      errors.sort((a, b) => a.rowIndex - b.rowIndex);
      rowDispositions.sort((a, b) => a.rowIndex - b.rowIndex);

      // Persist complete untruncated error summary (zero 100-error silent truncation cap).
      const done = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_bulk_jobs SET
           status = 'completed',
           processed_rows = $2,
           failed_rows = $3,
           error_summary_json = $4::jsonb,
           finished_at = now()
         WHERE id = $1
         RETURNING *`,
        [job.id, processed, failed, JSON.stringify(errors)],
      );
      return {
        ...done.rows[0]!,
        rowDispositions,
      };
  }

  /**
   * Executes one chunk of a resumable CSV import inside a SINGLE PostgreSQL transaction:
   * 1. Locks the parent manifest & claims/locks `(org_id, manifest_id, chunk_index)` in `crm_import_manifest_chunks`.
   * 2. Returns idempotently if already `status === 'committed'` (zero duplicates under concurrent retries).
   * 3. Runs the bulk upsert/create mutation, writes per-row outcomes to `crm_import_manifest_rows`,
   *    marks the chunk receipt `'committed'`, and updates `crm_import_manifests` progress atomically.
   * Any failure mid-chunk rolls back the ENTIRE transaction with zero phantom records.
   */
  async executeImportManifestChunk(
    ctx: ActorContext,
    input: {
      manifestId: string;
      chunkIndex: number;
      rowStart: number;
      totalSourceRows: number;
      totalChunks: number;
      objectSlug: string;
      uniqueField: string;
      indexedRows: ReadonlyArray<{ sourceRowNumber: number; row: Record<string, unknown> }>;
      onAfterRowRecordingTx?: (client: PoolClient) => Promise<void>;
    },
  ): Promise<{
    alreadyCommitted: boolean;
    jobId: string | null;
    chunk: ImportManifestChunkRecord;
    rows: ImportManifestRowInput[];
    committedChunks: number[];
    reconciliation: ImportReconciliationSummary;
    manifestStatus: 'running' | 'completed' | 'partial' | 'failed' | 'rolled_back';
  }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const manifestRes = await client.query<ImportManifestRecord>(
        `SELECT * FROM public.crm_import_manifests WHERE id = $1::uuid FOR UPDATE`,
        [input.manifestId],
      );
      const manifest = manifestRes.rows[0];
      if (!manifest) {
        throw new CrmDomainError(404, 'IMPORT_MANIFEST_NOT_FOUND', `Import manifest '${input.manifestId}' not found`);
      }

      const legacyCommitted = parseCommittedChunkIndices(manifest.committed_chunks_json);
      if (legacyCommitted.length > 0) {
        const chunkSize = Math.max(1, Number(manifest.chunk_size) || 250);
        const manifestTotalRows = Math.max(0, Number(manifest.total_source_rows) || input.totalSourceRows);
        const legacyCommittedAt = manifest.updated_at ?? manifest.created_at ?? null;
        await client.query(
          `INSERT INTO public.crm_import_manifest_chunks
             (org_id, manifest_id, chunk_index, status, row_start, row_count, committed_at)
           SELECT
             $1,
             $2::uuid,
             u.chunk_index,
             'committed',
             u.chunk_index * $3::integer,
             LEAST($3::integer, GREATEST(0, $4::integer - u.chunk_index * $3::integer)),
             COALESCE($5::timestamptz, now())
           FROM unnest($6::integer[]) AS u(chunk_index)
           ON CONFLICT (org_id, manifest_id, chunk_index) DO NOTHING`,
          [ctx.orgId, input.manifestId, chunkSize, manifestTotalRows, legacyCommittedAt, legacyCommitted],
        );
      }

      await client.query(
        `INSERT INTO public.crm_import_manifest_chunks
           (org_id, manifest_id, chunk_index, status, row_start, row_count)
         VALUES ($1, $2::uuid, $3, 'processing', $4, $5)
         ON CONFLICT (org_id, manifest_id, chunk_index) DO NOTHING`,
        [ctx.orgId, input.manifestId, input.chunkIndex, input.rowStart, input.indexedRows.length],
      );

      const chunkLockRes = await client.query<ImportManifestChunkRecord>(
        `SELECT *
         FROM public.crm_import_manifest_chunks
         WHERE org_id = $1 AND manifest_id = $2::uuid AND chunk_index = $3
         FOR UPDATE`,
        [ctx.orgId, input.manifestId, input.chunkIndex],
      );
      const lockedChunk = chunkLockRes.rows[0]!;

      if (lockedChunk.status === 'committed') {
        const committedChunksRes = await client.query<{ chunk_index: number }>(
          `SELECT chunk_index
           FROM public.crm_import_manifest_chunks
           WHERE manifest_id = $1::uuid AND status = 'committed'
           ORDER BY chunk_index ASC`,
          [input.manifestId],
        );
        const committedChunks = [
          ...new Set([...legacyCommitted, ...committedChunksRes.rows.map((r) => Number(r.chunk_index))]),
        ].sort((a, b) => a - b);
        const allRowsRes = await client.query<{ disposition: string }>(
          `SELECT disposition FROM public.crm_import_manifest_rows WHERE manifest_id = $1::uuid`,
          [input.manifestId],
        );
        const reconciliation = summarizeImportReconciliation(input.totalSourceRows, allRowsRes.rows);
        return {
          alreadyCommitted: true,
          jobId: null,
          chunk: lockedChunk,
          rows: [],
          committedChunks,
          reconciliation,
          manifestStatus: manifest.status,
        };
      }

      const slice = input.indexedRows.map((entry) => entry.row);
      const beforeSnapshotById = new Map<string, Record<string, unknown>>();
      if (input.objectSlug === 'company' && (input.uniqueField === 'domain_norm' || input.uniqueField === 'domain')) {
        const keys = [
          ...new Set(
            slice
              .map((row) => normalizeDomain(row[input.uniqueField]))
              .filter((v): v is string => Boolean(v)),
          ),
        ];
        if (keys.length > 0) {
          const snapRes = await client.query<{
            id: string;
            name: string;
            domain_norm: string | null;
            industry: string | null;
            arr_cents: string | null;
            currency: string;
            owner_id: string | null;
            lifecycle_stage: string;
            external_refs: Record<string, unknown>;
            custom_fields: Record<string, unknown>;
          }>(
            `SELECT id, name, domain_norm, industry, arr_cents::text, currency, owner_id, lifecycle_stage, external_refs, custom_fields
             FROM public.crm_companies
             WHERE archived_at IS NULL AND domain_norm = ANY($1::text[])`,
            [keys],
          );
          for (const row of snapRes.rows) {
            beforeSnapshotById.set(row.id, {
              name: row.name,
              domain_norm: row.domain_norm,
              industry: row.industry,
              arr_cents: row.arr_cents !== null ? Number(row.arr_cents) : null,
              currency: row.currency,
              owner_id: row.owner_id,
              lifecycle_stage: row.lifecycle_stage,
              external_refs: row.external_refs ?? {},
              custom_fields: row.custom_fields ?? {},
            });
          }
        }
      } else if (
        input.objectSlug === 'person' &&
        (input.uniqueField === 'primary_email_norm' || input.uniqueField === 'email')
      ) {
        const keys = [
          ...new Set(
            slice
              .map((row) => normalizeEmail(row[input.uniqueField]))
              .filter((v): v is string => Boolean(v)),
          ),
        ];
        if (keys.length > 0) {
          const snapRes = await client.query<{
            id: string;
            first_name: string | null;
            last_name: string | null;
            primary_email_norm: string | null;
            emails_json: unknown;
            phones_json: unknown;
            title: string | null;
            company_id: string | null;
            owner_id: string | null;
            consent_state: string;
            custom_fields: Record<string, unknown>;
          }>(
            `SELECT id, first_name, last_name, primary_email_norm, emails_json, phones_json, title, company_id, owner_id, consent_state, custom_fields
             FROM public.crm_people
             WHERE archived_at IS NULL AND primary_email_norm = ANY($1::text[])`,
            [keys],
          );
          for (const row of snapRes.rows) {
            beforeSnapshotById.set(row.id, {
              first_name: row.first_name,
              last_name: row.last_name,
              primary_email_norm: row.primary_email_norm,
              emails_json: Array.isArray(row.emails_json) ? row.emails_json : [],
              phones_json: Array.isArray(row.phones_json) ? row.phones_json : [],
              title: row.title,
              company_id: row.company_id,
              owner_id: row.owner_id,
              consent_state: row.consent_state,
              custom_fields: row.custom_fields ?? {},
            });
          }
        }
      } else if (input.objectSlug === 'deal' && input.uniqueField === 'external_id') {
        const keys = [
          ...new Set(
            slice
              .map((row) => String(row.external_id ?? '').trim())
              .filter(Boolean),
          ),
        ];
        if (keys.length > 0) {
          const snapRes = await client.query<{
            id: string;
            title: string;
            pipeline_slug: string;
            stage_slug: string;
            status: string;
            won_at: string | null;
            forecast_category: string;
            amount_cents: string;
            currency: string;
            probability_bps: number;
            close_date: string | null;
            company_id: string | null;
            primary_person_id: string | null;
            owner_id: string | null;
            custom_fields: Record<string, unknown>;
          }>(
            `SELECT id, title, pipeline_slug, stage_slug, status, won_at::text, forecast_category, amount_cents::text, currency,
                    probability_bps, close_date::text, company_id, primary_person_id, owner_id, custom_fields
             FROM public.crm_deals
             WHERE archived_at IS NULL AND custom_fields->>'external_id' = ANY($1::text[])`,
            [keys],
          );
          for (const row of snapRes.rows) {
            beforeSnapshotById.set(row.id, {
              title: row.title,
              pipeline_slug: row.pipeline_slug,
              stage_slug: row.stage_slug,
              status: row.status,
              won_at: row.won_at,
              forecast_category: row.forecast_category,
              amount_cents: Number(row.amount_cents),
              currency: row.currency,
              probability_bps: Number(row.probability_bps),
              close_date: row.close_date,
              company_id: row.company_id,
              primary_person_id: row.primary_person_id,
              owner_id: row.owner_id,
              custom_fields: row.custom_fields ?? {},
            });
          }
        }
      }

      const job = await this.runBulkIngestJobTx(client, ctx, input.objectSlug, input.uniqueField, slice);

      const touchedIds = [
        ...new Set(
          job.rowDispositions
            .filter((d) => (d.disposition === 'created' || d.disposition === 'updated') && d.recordId)
            .map((d) => d.recordId!),
        ),
      ];
      const updatedAtById = new Map<string, string>();
      if (touchedIds.length > 0) {
        const tbl =
          input.objectSlug === 'company'
            ? 'crm_companies'
            : input.objectSlug === 'person'
              ? 'crm_people'
              : input.objectSlug === 'deal'
                ? 'crm_deals'
                : 'crm_custom_records';
        const tsRes = await client.query<{ id: string; updated_at: string }>(
          `SELECT id, updated_at::text FROM public.${tbl} WHERE id = ANY($1::uuid[])`,
          [touchedIds],
        );
        for (const r of tsRes.rows) updatedAtById.set(r.id, r.updated_at);
      }

      const chunkRows: ImportManifestRowInput[] = job.rowDispositions.map((disp) => {
        const entry = input.indexedRows[disp.rowIndex];
        const sourceRowNumber = entry ? entry.sourceRowNumber : input.rowStart + disp.rowIndex + 1;
        const recordId = disp.recordId ?? null;
        return {
          sourceRowNumber,
          chunkIndex: input.chunkIndex,
          disposition: disp.disposition,
          recordId,
          uniqueValue: disp.uniqueValue ?? String(slice[disp.rowIndex]?.[input.uniqueField] ?? ''),
          errorCode: disp.errorCode ?? null,
          errorMessage: disp.errorMessage ?? null,
          beforeSnapshot: disp.disposition === 'updated' && recordId ? (beforeSnapshotById.get(recordId) ?? null) : null,
          recordUpdatedAtAfter: recordId ? (updatedAtById.get(recordId) ?? null) : null,
        };
      });

      if (chunkRows.length > 0) {
        await this.recordImportManifestRowsTx(client, ctx.orgId, input.manifestId, chunkRows);
      }

      if (input.onAfterRowRecordingTx) {
        await input.onAfterRowRecordingTx(client);
      }

      let createdCount = 0;
      let updatedCount = 0;
      let skippedCount = 0;
      let rejectedCount = 0;
      for (const r of chunkRows) {
        if (r.disposition === 'created') createdCount += 1;
        else if (r.disposition === 'updated') updatedCount += 1;
        else if (r.disposition === 'rejected') rejectedCount += 1;
        else if (
          r.disposition === 'skipped' ||
          r.disposition === 'matched_unchanged' ||
          r.disposition === 'consolidated_duplicate'
        ) {
          skippedCount += 1;
        }
      }

      const committedChunkRes = await client.query<ImportManifestChunkRecord>(
        `UPDATE public.crm_import_manifest_chunks
         SET status = 'committed',
             row_start = $4,
             row_count = $5,
             created_count = $6,
             updated_count = $7,
             skipped_count = $8,
             rejected_count = $9,
             committed_at = now(),
             updated_at = now()
         WHERE org_id = $1 AND manifest_id = $2::uuid AND chunk_index = $3
         RETURNING *`,
        [
          ctx.orgId,
          input.manifestId,
          input.chunkIndex,
          input.rowStart,
          input.indexedRows.length,
          createdCount,
          updatedCount,
          skippedCount,
          rejectedCount,
        ],
      );
      const committedChunk = committedChunkRes.rows[0]!;

      const committedChunksRes = await client.query<{ chunk_index: number }>(
        `SELECT chunk_index
         FROM public.crm_import_manifest_chunks
         WHERE manifest_id = $1::uuid AND status = 'committed'
         ORDER BY chunk_index ASC`,
        [input.manifestId],
      );
      const committedChunks = [
        ...new Set([...legacyCommitted, ...committedChunksRes.rows.map((r) => Number(r.chunk_index))]),
      ].sort((a, b) => a - b);

      const allRowsRes = await client.query<{ disposition: string }>(
        `SELECT disposition FROM public.crm_import_manifest_rows WHERE manifest_id = $1::uuid`,
        [input.manifestId],
      );
      const reconciliation = summarizeImportReconciliation(input.totalSourceRows, allRowsRes.rows);
      const allComplete =
        reconciliation.balanced &&
        reconciliation.unconfirmed === 0 &&
        (input.totalChunks === 0 || committedChunks.length >= input.totalChunks);
      const manifestStatus: 'running' | 'completed' | 'partial' | 'failed' = allComplete
        ? 'completed'
        : 'running';

      await client.query(
        `UPDATE public.crm_import_manifests
         SET committed_chunks_json = $2::jsonb,
             reconciliation_json = $3::jsonb,
             status = $4,
             updated_at = now()
         WHERE id = $1::uuid`,
        [input.manifestId, JSON.stringify(committedChunks), JSON.stringify(reconciliation), manifestStatus],
      );

      return {
        alreadyCommitted: false,
        jobId: String(job.id),
        chunk: committedChunk,
        rows: chunkRows,
        committedChunks,
        reconciliation,
        manifestStatus,
      };
    });
  }

  async getOrCreateImportManifest(
    ctx: ActorContext,
    input: {
      manifestId?: string;
      objectSlug: string;
      uniqueField: string;
      fileSha256: string;
      mapping?: Record<string, string>;
      chunkSize: number;
      totalSourceRows: number;
      totalChunks: number;
      resume?: boolean;
      restIdempotencyKey?: string | null;
    },
  ): Promise<{ manifest: ImportManifestRecord; resumed: boolean }> {
    const canonicalizeMapping = (mapping: unknown): string => {
      if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
        return '{}';
      }
      const entries = Object.entries(mapping as Record<string, unknown>)
        .filter(([, value]) => value !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return JSON.stringify(Object.fromEntries(entries));
    };
    const normalizedFileSha = input.fileSha256.trim().toLowerCase();
    const expectedMappingCanonical = canonicalizeMapping(input.mapping);

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      if (input.manifestId) {
        const existingRes = await client.query<ImportManifestRecord>(
          `SELECT * FROM public.crm_import_manifests WHERE id = $1::uuid FOR UPDATE`,
          [input.manifestId],
        );
        const existing = existingRes.rows[0];
        if (!existing) {
          throw new CrmDomainError(404, 'IMPORT_MANIFEST_NOT_FOUND', `Import manifest '${input.manifestId}' not found`);
        }
        const existingMappingCanonical = canonicalizeMapping(existing.mapping_json);
        if (
          existing.object_slug !== input.objectSlug ||
          existing.unique_field !== input.uniqueField ||
          existing.file_sha256.toLowerCase() !== normalizedFileSha ||
          Number(existing.chunk_size) !== input.chunkSize ||
          existingMappingCanonical !== expectedMappingCanonical
        ) {
          throw new CrmDomainError(
            409,
            'IMPORT_MANIFEST_MISMATCH',
            `Import manifest '${input.manifestId}' does not match object/unique_field/file_sha256/chunk_size/mapping`,
            {
              manifest_id: input.manifestId,
              expected_file_sha256: existing.file_sha256,
              actual_file_sha256: normalizedFileSha,
              expected_chunk_size: Number(existing.chunk_size),
              actual_chunk_size: input.chunkSize,
              mapping_mismatch: existingMappingCanonical !== expectedMappingCanonical,
            },
          );
        }
        return { manifest: existing, resumed: true };
      }

      if (input.resume) {
        const foundRes = await client.query<ImportManifestRecord>(
          `SELECT *
           FROM public.crm_import_manifests
           WHERE object_slug = $1
             AND unique_field = $2
             AND file_sha256 = $3
           ORDER BY created_at DESC
           LIMIT 1
           FOR UPDATE`,
          [input.objectSlug, input.uniqueField, normalizedFileSha],
        );
        const found = foundRes.rows[0];
        if (found) {
          const foundMappingCanonical = canonicalizeMapping(found.mapping_json);
          if (
            Number(found.chunk_size) !== input.chunkSize ||
            foundMappingCanonical !== expectedMappingCanonical
          ) {
            throw new CrmDomainError(
              409,
              'IMPORT_MANIFEST_MISMATCH',
              `Import manifest '${found.id}' does not match chunk_size or column mapping for resume`,
              {
                manifest_id: found.id,
                expected_chunk_size: Number(found.chunk_size),
                actual_chunk_size: input.chunkSize,
                mapping_mismatch: foundMappingCanonical !== expectedMappingCanonical,
              },
            );
          }
          return { manifest: found, resumed: true };
        }
      }

      const createdRes = await client.query<ImportManifestRecord>(
        `INSERT INTO public.crm_import_manifests
           (org_id, object_slug, unique_field, file_sha256, mapping_json, chunk_size, total_source_rows, total_chunks, committed_chunks_json, reconciliation_json, status, rest_idempotency_key, created_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, '[]'::jsonb, '{}'::jsonb, 'running', $9, $10)
         RETURNING *`,
        [
          ctx.orgId,
          input.objectSlug,
          input.uniqueField,
          normalizedFileSha,
          expectedMappingCanonical,
          input.chunkSize,
          input.totalSourceRows,
          input.totalChunks,
          input.restIdempotencyKey ?? null,
          ctx.actorId,
        ],
      );
      return { manifest: createdRes.rows[0]!, resumed: false };
    });
  }

  private async recordImportManifestRowsTx(
    client: PoolClient,
    orgId: string,
    manifestId: string,
    rows: readonly ImportManifestRowInput[],
  ): Promise<void> {
    if (rows.length === 0) return;
    await client.query(
      `INSERT INTO public.crm_import_manifest_rows
         (org_id, manifest_id, source_row_number, chunk_index, disposition, record_id, unique_value, error_code, error_message, before_snapshot_json, record_updated_at_after)
       SELECT $1, $2::uuid, u.source_row_number, u.chunk_index, u.disposition, u.record_id, u.unique_value, u.error_code, u.error_message, u.before_snapshot_json, u.record_updated_at_after
       FROM unnest(
         $3::integer[], $4::integer[], $5::text[], $6::uuid[], $7::text[], $8::text[], $9::text[], $10::jsonb[], $11::timestamptz[]
       ) AS u(source_row_number, chunk_index, disposition, record_id, unique_value, error_code, error_message, before_snapshot_json, record_updated_at_after)
       ON CONFLICT (org_id, manifest_id, source_row_number) DO UPDATE SET
         chunk_index = EXCLUDED.chunk_index,
         disposition = EXCLUDED.disposition,
         record_id = EXCLUDED.record_id,
         unique_value = EXCLUDED.unique_value,
         error_code = EXCLUDED.error_code,
         error_message = EXCLUDED.error_message,
         before_snapshot_json = COALESCE(EXCLUDED.before_snapshot_json, public.crm_import_manifest_rows.before_snapshot_json),
         record_updated_at_after = COALESCE(EXCLUDED.record_updated_at_after, public.crm_import_manifest_rows.record_updated_at_after)`,
      [
        orgId,
        manifestId,
        rows.map((r) => r.sourceRowNumber),
        rows.map((r) => (r.chunkIndex === undefined ? null : r.chunkIndex)),
        rows.map((r) => r.disposition),
        rows.map((r) => r.recordId ?? null),
        rows.map((r) => r.uniqueValue ?? null),
        rows.map((r) => (r.errorCode ? r.errorCode.slice(0, 80) : null)),
        rows.map((r) => (r.errorMessage ? r.errorMessage.slice(0, 1000) : null)),
        rows.map((r) => (r.beforeSnapshot ? JSON.stringify(r.beforeSnapshot) : null)),
        rows.map((r) => r.recordUpdatedAtAfter ?? null),
      ],
    );
  }

  async recordImportManifestRows(
    ctx: ActorContext,
    manifestId: string,
    rows: readonly ImportManifestRowInput[],
  ): Promise<void> {
    if (rows.length === 0) return;
    await withOrgTx(this.pool, ctx.orgId, (client) =>
      this.recordImportManifestRowsTx(client, ctx.orgId, manifestId, rows),
    );
  }

  async updateImportManifestProgress(
    ctx: ActorContext,
    manifestId: string,
    input: {
      committedChunks: readonly number[];
      reconciliation: ImportReconciliationSummary;
      status: 'running' | 'completed' | 'partial' | 'failed';
    },
  ): Promise<ImportManifestRecord> {
    if (input.status === 'completed' && (input.reconciliation.unconfirmed > 0 || !input.reconciliation.balanced)) {
      throw new CrmDomainError(
        409,
        'IMPORT_RECONCILIATION_UNBALANCED',
        `Cannot mark import manifest '${manifestId}' completed while ${input.reconciliation.unconfirmed} row(s) remain unconfirmed`,
        {
          manifest_id: manifestId,
          unconfirmed: input.reconciliation.unconfirmed,
          balanced: input.reconciliation.balanced,
        },
      );
    }
    const sortedChunks = [...new Set(input.committedChunks)].sort((a, b) => a - b);
    const res = await withOrgWriteQuery<ImportManifestRecord>(
      this.pool,
      ctx.orgId,
      `UPDATE public.crm_import_manifests
       SET committed_chunks_json = $2::jsonb,
           reconciliation_json = $3::jsonb,
           status = $4,
           updated_at = now()
       WHERE id = $1::uuid
       RETURNING *`,
      [manifestId, JSON.stringify(sortedChunks), JSON.stringify(input.reconciliation), input.status],
    );
    const row = res.rows[0];
    if (!row) {
      throw new CrmDomainError(404, 'IMPORT_MANIFEST_NOT_FOUND', `Import manifest '${manifestId}' not found`);
    }
    return row;
  }

  async getImportManifest(
    ctx: ActorContext,
    manifestId: string,
  ): Promise<{
    manifest: ImportManifestRecord;
    rows: ImportManifestRowRecord[];
    chunks: ImportManifestChunkRecord[];
  }> {
    const res = await withOrgReadQuery<{
      manifest: ImportManifestRecord | null;
      rows: ImportManifestRowRecord[];
      chunks: ImportManifestChunkRecord[];
    }>(
      this.pool,
      ctx.orgId,
      `SELECT
         (SELECT row_to_json(m) FROM public.crm_import_manifests m WHERE m.id = $1::uuid LIMIT 1) AS manifest,
         COALESCE((
           SELECT jsonb_agg(row_to_json(r) ORDER BY r.source_row_number ASC)
           FROM public.crm_import_manifest_rows r
           WHERE r.manifest_id = $1::uuid
         ), '[]'::jsonb) AS rows,
         COALESCE((
           SELECT jsonb_agg(row_to_json(ch) ORDER BY ch.chunk_index ASC)
           FROM public.crm_import_manifest_chunks ch
           WHERE ch.manifest_id = $1::uuid
         ), '[]'::jsonb) AS chunks`,
      [manifestId],
    );
    const payload = res.rows[0];
    if (!payload?.manifest) {
      throw new CrmDomainError(404, 'IMPORT_MANIFEST_NOT_FOUND', `Import manifest '${manifestId}' not found`);
    }
    return { manifest: payload.manifest, rows: payload.rows ?? [], chunks: payload.chunks ?? [] };
  }

  async listIncompleteImportManifests(
    ctx: ActorContext,
    opts: {
      objectSlug?: string;
      fileSha256?: string;
      uniqueField?: string;
      limit?: number;
    } = {},
  ): Promise<ImportManifestRecord[]> {
    const limit = Math.max(1, Math.min(Math.trunc(opts.limit ?? 20), 100));
    const objectSlug = opts.objectSlug?.trim() || null;
    const fileSha256 = opts.fileSha256?.trim().toLowerCase() || null;
    const uniqueField = opts.uniqueField?.trim() || null;
    const res = await withOrgReadQuery<ImportManifestRecord>(
      this.pool,
      ctx.orgId,
      `SELECT id, org_id, object_slug, unique_field, file_sha256, mapping_json, chunk_size,
              total_source_rows, total_chunks, committed_chunks_json, reconciliation_json,
              status, rest_idempotency_key, created_by, created_at, updated_at
       FROM public.crm_import_manifests
       WHERE status IN ('running', 'partial')
         AND ($1::text IS NULL OR object_slug = $1)
         AND ($2::text IS NULL OR file_sha256 = $2)
         AND ($3::text IS NULL OR unique_field = $3)
       ORDER BY updated_at DESC, created_at DESC
       LIMIT $4`,
      [objectSlug, fileSha256, uniqueField, limit],
    );
    return res.rows;
  }

  // =========================================================================
  // PHASE 1: METADATA, /TODAY BRIEFING, PIPELINE BOARD, UNIVERSAL 360 CONTEXT
  // =========================================================================

  async getMetadata(orgId: string, opts: { bypassCache?: boolean } = {}): Promise<{
    objects: Array<Record<string, unknown>>;
    relations: Array<Record<string, unknown>>;
    pipelines: Array<Record<string, unknown>>;
    views: Array<Record<string, unknown>>;
    lists: Array<Record<string, unknown>>;
    teams: Array<Record<string, unknown>>;
  }> {
    if (!opts.bypassCache) {
      const hit = this.metadataCache.get(orgId);
      if (hit && hit.expiresAt > Date.now()) {
        return hit.value;
      }
      if (hit) this.metadataCache.delete(orgId);
    }

    const metaRes = await withOrgReadQuery<{ payload: Record<string, unknown> }>(
      this.pool,
      orgId,
      `SELECT jsonb_build_object(
           'objects', COALESCE((
             SELECT jsonb_agg(
               jsonb_build_object(
                 'id', o.id,
                 'slug', o.slug,
                 'singular_name', o.singular_name,
                 'plural_name', o.plural_name,
                 'kind', o.kind,
                 'storage_table', o.storage_table,
                 'validation_rules_json', o.validation_rules_json,
                 'version', o.version,
                 'fields', COALESCE((
                   SELECT jsonb_agg(
                     jsonb_build_object(
                       'id', f.id, 'object_id', f.object_id, 'slug', f.slug, 'label', f.label,
                       'field_type', f.field_type, 'is_required', f.is_required, 'is_unique', f.is_unique,
                       'is_indexed', f.is_indexed, 'pii_class', f.pii_class, 'formula_expr', f.formula_expr,
                       'config_json', f.config_json
                     ) ORDER BY f.slug ASC
                   )
                   FROM public.crm_field_definitions f
                   WHERE f.org_id = o.org_id AND f.object_id = o.id
                 ), '[]'::jsonb)
               ) ORDER BY o.kind DESC, o.slug ASC
             )
             FROM public.crm_object_definitions o
             WHERE o.is_active = true
           ), '[]'::jsonb),
           'relations', COALESCE((
             SELECT jsonb_agg(
               jsonb_build_object(
                 'id', r.id, 'slug', r.slug, 'source_object_slug', r.source_object_slug,
                 'target_object_slug', r.target_object_slug, 'cardinality', r.cardinality,
                 'role_enum_json', r.role_enum_json, 'inverse_slug', r.inverse_slug
               ) ORDER BY r.slug ASC
             )
             FROM public.crm_relation_definitions r
           ), '[]'::jsonb),
           'pipelines', COALESCE((
             SELECT jsonb_agg(
               jsonb_build_object(
                 'id', p.id, 'slug', p.slug, 'name', p.name, 'description', p.description,
                 'currency', p.currency, 'display_order', p.display_order, 'is_default', p.is_default,
                 'stages', COALESCE((
                   SELECT jsonb_agg(
                     jsonb_build_object(
                       'id', s.id, 'pipeline_id', s.pipeline_id, 'slug', s.slug, 'name', s.name,
                       'position', s.position, 'probability_bps', s.probability_bps,
                       'stage_category', s.stage_category, 'rotting_days', s.rotting_days,
                       'stage_gate_json', s.stage_gate_json
                     ) ORDER BY s.position ASC, s.slug ASC
                   )
                   FROM public.crm_pipeline_stages s
                   WHERE s.org_id = p.org_id AND s.pipeline_id = p.id
                 ), '[]'::jsonb)
               ) ORDER BY p.display_order ASC, p.is_default DESC, p.slug ASC
             )
             FROM public.crm_pipelines p
             WHERE p.archived_at IS NULL
           ), '[]'::jsonb),
           'views', COALESCE((
             SELECT jsonb_agg(
               jsonb_build_object(
                 'id', v.id, 'slug', v.slug, 'name', v.name, 'object_slug', v.object_slug,
                 'view_type', v.view_type, 'filter_ast_json', v.filter_ast_json,
                 'sort_json', v.sort_json, 'columns_config_json', v.columns_config_json,
                 'visibility', v.visibility
               ) ORDER BY v.object_slug ASC, v.slug ASC
             )
             FROM public.crm_views v
           ), '[]'::jsonb),
           'lists', COALESCE((
             SELECT jsonb_agg(
               jsonb_build_object(
                 'id', l.id, 'slug', l.slug, 'name', l.name, 'description', l.description,
                 'target_object_slug', l.target_object_slug,
                 'attributes_schema', l.attributes_schema_json,
                 'attributes_schema_json', l.attributes_schema_json,
                 'updated_at', l.updated_at,
                 'entry_count', COALESCE(cnt.entry_count, 0)
               ) ORDER BY l.slug ASC
             )
             FROM public.crm_lists l
             LEFT JOIN (
               SELECT list_id, COUNT(*)::int AS entry_count
               FROM public.crm_list_entries
               GROUP BY list_id
             ) cnt ON cnt.list_id = l.id
           ), '[]'::jsonb),
           'teams', COALESCE((
             SELECT jsonb_agg(
               jsonb_build_object(
                 'id', t.id, 'slug', t.slug, 'name', t.name,
                 'territory_filter_ast_json', t.territory_filter_ast_json
               ) ORDER BY t.slug ASC
             )
             FROM public.crm_teams t
           ), '[]'::jsonb)
         ) AS payload`,
      );
      const p = metaRes.rows[0]!.payload as {
        objects: Array<Record<string, unknown>>;
        relations: Array<Record<string, unknown>>;
        pipelines: Array<Record<string, unknown>>;
        views: Array<Record<string, unknown>>;
        lists: Array<Record<string, unknown>>;
        teams: Array<Record<string, unknown>>;
      };
      const result = {
        objects: p.objects,
        relations: p.relations,
        pipelines: p.pipelines.map((pip) => ({
          ...pip,
          stages: Array.isArray(pip.stages)
            ? (pip.stages as Array<Record<string, unknown>>).map(hydrateNumericCols)
            : [],
        })),
        views: p.views,
        lists: p.lists,
        teams: p.teams,
      };

    if (this.metadataCache.size >= METADATA_CACHE_MAX_ORGS) {
      const oldest = this.metadataCache.keys().next().value;
      if (oldest !== undefined) this.metadataCache.delete(oldest);
    }
    this.metadataCache.set(orgId, { value: result, expiresAt: Date.now() + METADATA_CACHE_TTL_MS });
    return result;
  }

  /** Lightweight 1-RTT shell summary for AppFrame sidebar, badge counts & actor notifications (5s per-actor cache). */
  async getShellSummary(
    orgId: string,
    actorId?: string,
  ): Promise<{
    pendingDecisionsCount: number;
    customObjects: Array<{ slug: string; pluralName: string }>;
    notifications: Array<Record<string, unknown>>;
    unreadNotificationsCount: number;
  }> {
    const cacheKey = `${orgId}:${actorId ?? ''}`;
    const cached = this.shellSummaryCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    const notifKeys = actorId ? [actorId, actorId.toLowerCase()] : null;
    const res = await withOrgReadQuery<{
      pending_quotes: number;
      rotting_deals: number;
      pending_proposals: number;
      custom_objects: Array<{ slug: string; pluralName: string }>;
      notifications: Array<Record<string, unknown>>;
      unread_notifications: number;
    }>(
      this.pool,
      orgId,
      `SELECT
         (SELECT COUNT(*)::int FROM public.crm_quotes WHERE status IN ('draft', 'pending_approval')) AS pending_quotes,
         (SELECT COUNT(*)::int FROM public.crm_agent_proposals WHERE status = 'pending') AS pending_proposals,
         (SELECT COUNT(*)::int
          FROM public.crm_deals d
          LEFT JOIN public.crm_pipelines p ON p.org_id = d.org_id AND p.slug = d.pipeline_slug
          LEFT JOIN public.crm_pipeline_stages s ON s.org_id = d.org_id AND s.pipeline_id = p.id AND s.slug = d.stage_slug
          WHERE d.archived_at IS NULL AND d.status = 'open'
            AND FLOOR(EXTRACT(EPOCH FROM (now() - d.stage_entered_at)) / 86400.0) >= COALESCE(s.rotting_days, 14)
         ) AS rotting_deals,
         COALESCE((
           SELECT jsonb_agg(
             jsonb_build_object('slug', slug, 'pluralName', plural_name)
             ORDER BY slug ASC
           )
           FROM public.crm_object_definitions
           WHERE is_active = true AND kind = 'custom'
         ), '[]'::jsonb) AS custom_objects,
         COALESCE((
           SELECT jsonb_agg(row_to_json(n.*) ORDER BY (n.read_at IS NULL) DESC, n.created_at DESC, n.id DESC)
           FROM (
             SELECT * FROM public.crm_notifications
             WHERE $1::text[] IS NOT NULL AND recipient_actor_id = ANY($1::text[])
             ORDER BY (read_at IS NULL) DESC, created_at DESC, id DESC
             LIMIT 20
           ) n
         ), '[]'::jsonb) AS notifications,
         (
           SELECT COUNT(*)::int FROM public.crm_notifications
           WHERE $1::text[] IS NOT NULL AND recipient_actor_id = ANY($1::text[]) AND read_at IS NULL
         ) AS unread_notifications`,
      [notifKeys],
    );
    const row = res.rows[0]!;
    const out = {
      pendingDecisionsCount:
        Number(row.pending_quotes ?? 0) +
        Number(row.pending_proposals ?? 0) +
        Number(row.rotting_deals ?? 0),
      customObjects: row.custom_objects ?? [],
      notifications: row.notifications ?? [],
      unreadNotificationsCount: Number(row.unread_notifications ?? 0),
    };
    if (this.shellSummaryCache.size >= 2_000) {
      const oldest = this.shellSummaryCache.keys().next().value;
      if (oldest !== undefined) this.shellSummaryCache.delete(oldest);
    }
    this.shellSummaryCache.set(cacheKey, { value: out, expiresAt: Date.now() + 5_000 });
    return out;
  }

  async getTodayBriefing(
    ctx: ActorContext,
    opts: TodayBriefingOptions = {},
  ): Promise<{
    generatedAt: string;
    sqlScopedSummary: true;
    summary: {
      openDealsCount: number;
      openPipelineCents: number | null;
      weightedPipelineCents: number | null;
      rottingDealsCount: number;
      openTasksCount: number;
      pendingDecisionsCount: number;
      currency: string | null;
      openTotalsByCurrency: PipelineTotalsByCurrency;
    };
    pendingQuotes: Array<Record<string, unknown>>;
    agentProposals: Array<Record<string, unknown>>;
    rottingDeals: Array<Record<string, unknown>>;
    openDeals: Array<Record<string, unknown>>;
    openTasks: Array<Record<string, unknown>>;
    recentActivities: Array<Record<string, unknown>>;
    upcomingBookings: Array<Record<string, unknown>>;
    onboardingCounts: {
      mailboxCount: number;
      agentCount: number;
      evalRunCount: number;
      companyCount: number;
      personCount: number;
      dealCount: number;
      taskCount: number;
      proposalCount: number;
    };
    pendingCaptures: Array<Record<string, unknown>>;
    pendingCaptureCount: number;
    meetingPreps: Array<Record<string, unknown>>;
  }> {
    const rbac = resolvePipelineRbacParams(ctx, opts.rbacScope);
    const dealsLimit =
      opts.dealsLimit === undefined
        ? 50
        : Math.max(0, Math.min(200, Math.trunc(Number(opts.dealsLimit) || 0)));
    const dealsOrderBySql = opts.concealAmount
      ? 'sd.updated_at DESC, sd.id DESC'
      : 'sd.amount_cents DESC, sd.id DESC';

    const res = await withOrgReadQuery<{
      payload: {
        openCurrencyTotals: RawCurrencyTotalRow[];
        openDeals: Array<Record<string, unknown>>;
        rottingDeals: Array<Record<string, unknown>>;
        pendingQuotes: Array<Record<string, unknown>>;
        agentProposals: Array<Record<string, unknown>>;
        openTasks: Array<Record<string, unknown>>;
        recentActivities: Array<Record<string, unknown>>;
        upcomingBookings: Array<Record<string, unknown>>;
        onboardingCounts?: {
          mailboxCount: number;
          agentCount: number;
          evalRunCount: number;
          companyCount?: number;
          personCount?: number;
          dealCount?: number;
          taskCount?: number;
          proposalCount?: number;
        };
        pendingCaptures?: Array<Record<string, unknown>>;
        pendingCaptureCount?: number;
        meetingPreps?: Array<Record<string, unknown>>;
      };
    }>(
      this.pool,
      ctx.orgId,
      `WITH scoped_open_deals AS (
           SELECT
             d.id, d.title, d.pipeline_slug, d.stage_slug, d.status,
             d.amount_cents,
             UPPER(COALESCE(NULLIF(BTRIM(d.currency), ''), 'USD')) AS currency,
             d.probability_bps,
             d.close_date, d.owner_id, d.stage_entered_at, d.updated_at, d.company_id,
             c.name AS company_name,
             COALESCE(s.name, d.stage_slug) AS stage_name,
             COALESCE(s.rotting_days, 14) AS rotting_days,
             FLOOR(EXTRACT(EPOCH FROM (now() - d.stage_entered_at)) / 86400.0)::integer AS days_in_stage,
             (FLOOR(EXTRACT(EPOCH FROM (now() - d.stage_entered_at)) / 86400.0) >= COALESCE(s.rotting_days, 14)) AS is_rotting,
             ROUND((COALESCE(d.amount_cents, 0)::numeric * COALESCE(d.probability_bps, 0)::numeric) / 10000.0)::bigint AS weighted_cents
           FROM public.crm_deals d
           LEFT JOIN public.crm_companies c ON c.org_id = d.org_id AND c.id = d.company_id
           LEFT JOIN public.crm_pipelines p ON p.org_id = d.org_id AND p.slug = d.pipeline_slug
           LEFT JOIN public.crm_pipeline_stages s ON s.org_id = d.org_id AND s.pipeline_id = p.id AND s.slug = d.stage_slug
           WHERE d.archived_at IS NULL
             AND d.status = 'open'
             AND (
               $4::boolean
               OR d.visibility_scope = 'org'
               OR ($2::text <> '' AND d.owner_id = $2::text)
               OR (d.visibility_scope IN ('team', 'team_only') AND cardinality($5::uuid[]) > 0 AND d.team_id = ANY($5::uuid[]))
             )
             AND (
               $1::text = 'all'
               OR (
                 d.owner_id IS NOT NULL
                 AND d.owner_id <> ''
                 AND (
                   ($1::text = 'owned' AND d.owner_id = $2::text)
                   OR ($1::text = 'team' AND (d.owner_id = $2::text OR d.owner_id = ANY($3::text[])))
                 )
               )
             )
         ),
         open_currency_totals AS (
           SELECT
             currency,
             COUNT(*)::int AS deal_count,
             COALESCE(SUM(amount_cents), 0)::bigint::text AS raw_cents,
             COALESCE(SUM(weighted_cents), 0)::bigint::text AS weighted_cents,
             COUNT(*) FILTER (WHERE is_rotting)::int AS rotting_count
           FROM scoped_open_deals
           GROUP BY currency
         )
         SELECT jsonb_build_object(
           'openCurrencyTotals', COALESCE((SELECT jsonb_agg(row_to_json(open_currency_totals)) FROM open_currency_totals), '[]'::jsonb),
           'openDeals', COALESCE((
             SELECT jsonb_agg(row_to_json(t))
             FROM (
               SELECT sd.id, sd.title, sd.pipeline_slug, sd.stage_slug, sd.status,
                      sd.amount_cents::text AS amount_cents, sd.currency,
                      sd.probability_bps, sd.close_date, sd.owner_id, sd.stage_entered_at, sd.updated_at, sd.company_id,
                      sd.company_name, sd.stage_name, sd.rotting_days, sd.days_in_stage,
                      sd.weighted_cents::text AS weighted_cents
               FROM scoped_open_deals sd
               ORDER BY ${dealsOrderBySql}
               LIMIT $6::int
             ) t
           ), '[]'::jsonb),
           'rottingDeals', COALESCE((
             SELECT jsonb_agg(row_to_json(t))
             FROM (
               SELECT sd.id, sd.title, sd.pipeline_slug, sd.stage_slug, sd.status,
                      sd.amount_cents::text AS amount_cents, sd.currency,
                      sd.probability_bps, sd.close_date, sd.owner_id, sd.stage_entered_at, sd.updated_at, sd.company_id,
                      sd.company_name, sd.stage_name, sd.rotting_days, sd.days_in_stage,
                      sd.weighted_cents::text AS weighted_cents
               FROM scoped_open_deals sd
               WHERE sd.is_rotting
               ORDER BY ${dealsOrderBySql}
               LIMIT $6::int
             ) t
           ), '[]'::jsonb),
           'pendingQuotes', COALESCE((
             SELECT jsonb_agg(row_to_json(t))
             FROM (
               SELECT q.id, q.deal_id, q.version_num, q.title, q.status, q.total_cents, q.currency,
                      q.recipient_email, q.expires_at, q.created_at,
                      d.title AS deal_title, d.stage_slug, d.owner_id AS deal_owner_id,
                      c.name AS company_name
               FROM public.crm_quotes q
               JOIN public.crm_deals d ON d.org_id = q.org_id AND d.id = q.deal_id
               LEFT JOIN public.crm_companies c ON c.org_id = d.org_id AND c.id = d.company_id
               WHERE q.status IN ('draft', 'pending_approval')
               ORDER BY q.created_at DESC
               LIMIT 20
             ) t
           ), '[]'::jsonb),
           'openTasks', COALESCE((
             SELECT jsonb_agg(row_to_json(t))
             FROM (
               SELECT t.id, t.object_slug, t.record_id, t.title, t.description, t.status, t.priority, t.assignee_id, t.due_at, t.occurred_at, t.created_at,
                      d.owner_id AS deal_owner_id
               FROM public.crm_tasks t
               LEFT JOIN public.crm_deals d ON t.object_slug = 'deal' AND d.org_id = t.org_id AND d.id = t.record_id
               WHERE t.status = 'open'
               ORDER BY
                 CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END ASC,
                 t.due_at ASC NULLS LAST,
                 t.created_at DESC
               LIMIT 30
             ) t
           ), '[]'::jsonb),
           'recentActivities', COALESCE((
             SELECT jsonb_agg(row_to_json(t))
             FROM (
               SELECT a.id, a.object_slug, a.record_id, a.kind, a.summary, a.actor_kind, a.actor_id,
                      a.ledger_action_id, a.ledger_receipt_id, a.occurred_at,
                      d.owner_id AS deal_owner_id
               FROM public.crm_activities a
               LEFT JOIN public.crm_deals d ON a.object_slug = 'deal' AND d.org_id = a.org_id AND d.id = a.record_id
               ORDER BY a.occurred_at DESC, a.id DESC
               LIMIT 25
             ) t
           ), '[]'::jsonb),
           'upcomingBookings', COALESCE((
             SELECT jsonb_agg(row_to_json(t) ORDER BY t.slot_start_at, t.id)
             FROM (${UPCOMING_BOOKINGS_SQL}) t
           ), '[]'::jsonb),
           'agentProposals', COALESCE((
             SELECT jsonb_agg(row_to_json(t))
             FROM (
               SELECT ap.id, ap.kind, ap.intent, ap.confidence_bps, ap.risk, ap.status,
                      ap.object_slug, ap.record_id, ap.deal_id, ap.person_id,
                      ap.headline, ap.rationale, ap.draft_reply_subject, ap.draft_reply_text,
                      ap.payload_json, ap.ledger_action_id, ap.created_by, ap.created_at,
                      d.title AS deal_title, d.stage_slug AS deal_stage_slug,
                      d.owner_id AS deal_owner_id,
                      d.amount_cents AS deal_amount_cents, d.currency AS deal_currency,
                      c.name AS company_name,
                      pe.primary_email_norm AS person_email,
                      TRIM(COALESCE(pe.first_name, '') || ' ' || COALESCE(pe.last_name, '')) AS person_name
               FROM public.crm_agent_proposals ap
               LEFT JOIN public.crm_deals d ON d.org_id = ap.org_id AND d.id = ap.deal_id
               LEFT JOIN public.crm_companies c ON c.org_id = ap.org_id AND c.id = d.company_id
               LEFT JOIN public.crm_people pe ON pe.org_id = ap.org_id AND pe.id = ap.person_id
               WHERE ap.status = 'pending'
               ORDER BY ap.created_at DESC
               LIMIT 20
             ) t
           ), '[]'::jsonb),
           'onboardingCounts', jsonb_build_object(
             'mailboxCount', (SELECT COUNT(*)::int FROM public.crm_mailboxes),
             'agentCount', (SELECT COUNT(*)::int FROM public.crm_agent_principals),
             'evalRunCount', (SELECT COUNT(*)::int FROM public.crm_agent_eval_runs WHERE passed_promotion_gate = true),
             'companyCount', (SELECT COUNT(*)::int FROM public.crm_companies WHERE archived_at IS NULL),
             'personCount', (SELECT COUNT(*)::int FROM public.crm_people WHERE archived_at IS NULL),
             'dealCount', (SELECT COUNT(*)::int FROM public.crm_deals WHERE archived_at IS NULL),
             'taskCount', (SELECT COUNT(*)::int FROM public.crm_tasks WHERE status <> 'cancelled'),
             'proposalCount', (SELECT COUNT(*)::int FROM public.crm_agent_proposals)
           ),
           'pendingCaptureCount', (SELECT COUNT(*)::int FROM public.crm_capture_suggestions WHERE status = 'pending'),
           'pendingCaptures', COALESCE((
             SELECT jsonb_agg(row_to_json(t))
             FROM (
               SELECT *
               FROM public.crm_capture_suggestions
               WHERE status = 'pending'
               ORDER BY confidence DESC, created_at DESC, id
               LIMIT 25
             ) t
           ), '[]'::jsonb),
           'meetingPreps', COALESCE((
             SELECT jsonb_agg(row_to_json(t))
             FROM (
               SELECT mp.*, d.owner_id AS deal_owner_id
               FROM public.crm_meeting_preps mp
               LEFT JOIN public.crm_deals d ON mp.object_slug = 'deal' AND d.org_id = mp.org_id AND d.id = mp.record_id
               ORDER BY mp.updated_at DESC, mp.id DESC
               LIMIT 20
             ) t
           ), '[]'::jsonb)
         ) AS payload`,
      [rbac.rowScope, rbac.actorId, rbac.teamMemberIds, rbac.isAdmin, rbac.uuidTeamIds, dealsLimit],
    );

    const p = res.rows[0]!.payload;
    const openSummary = buildCurrencyTotalsSummary(p.openCurrencyTotals ?? []);
    const hydrateDeal = (raw: Record<string, unknown>) => hydrateBoardDealRow(raw).deal;
    const openDeals = (p.openDeals ?? []).map(hydrateDeal);
    const rottingDeals = (p.rottingDeals ?? []).map(hydrateDeal);
    const pendingQuotes = (p.pendingQuotes ?? []).map(hydrateNumericCols);
    const agentProposals = (p.agentProposals ?? []).map(hydrateNumericCols);

    return {
      generatedAt: new Date().toISOString(),
      sqlScopedSummary: true,
      summary: {
        openDealsCount: openSummary.dealCount,
        openPipelineCents: openSummary.rawCents,
        weightedPipelineCents: openSummary.weightedCents,
        rottingDealsCount: openSummary.rottingCount,
        openTasksCount: p.openTasks.length,
        pendingDecisionsCount: pendingQuotes.length + agentProposals.length + openSummary.rottingCount,
        currency: openSummary.currency,
        openTotalsByCurrency: openSummary.totalsByCurrency,
      },
      pendingQuotes,
      agentProposals,
      openDeals,
      rottingDeals,
      openTasks: p.openTasks,
      recentActivities: p.recentActivities,
      upcomingBookings: p.upcomingBookings,
      onboardingCounts: {
        mailboxCount: Number(p.onboardingCounts?.mailboxCount ?? 0),
        agentCount: Number(p.onboardingCounts?.agentCount ?? 0),
        evalRunCount: Number(p.onboardingCounts?.evalRunCount ?? 0),
        companyCount: Number(p.onboardingCounts?.companyCount ?? 0),
        personCount: Number(p.onboardingCounts?.personCount ?? 0),
        dealCount: Number(p.onboardingCounts?.dealCount ?? 0),
        taskCount: Number(p.onboardingCounts?.taskCount ?? 0),
        proposalCount: Number(p.onboardingCounts?.proposalCount ?? 0),
      },
      pendingCaptures: p.pendingCaptures ?? [],
      pendingCaptureCount: Number(p.pendingCaptureCount ?? (p.pendingCaptures?.length ?? 0)),
      meetingPreps: p.meetingPreps ?? [],
    };
  }

  async getPipelineBoard(
    ctx: ActorContext,
    pipelineSlug?: string,
    opts: PipelineBoardOptions = {},
  ): Promise<{
    sqlScopedAggregates: true;
    paginated: true;
    stageLimit: number;
    sort: PipelineBoardSort;
    availableOwners: string[];
    pipeline: Record<string, unknown>;
    availablePipelines: Array<{ slug: string; name: string; is_default: boolean }>;
    totals: {
      dealCount: number;
      openDealCount: number;
      rottingCount: number;
      rawCents: number | null;
      weightedCents: number | null;
      currency: string | null;
      totalsByCurrency: PipelineTotalsByCurrency;
      openTotalsByCurrency: PipelineTotalsByCurrency;
    };
    columns: Array<{
      stage: Record<string, unknown>;
      dealCount: number;
      rottingCount: number;
      rawCents: number | null;
      weightedCents: number | null;
      totalsByCurrency: PipelineTotalsByCurrency;
      nextCursor: string | null;
      hasMore: boolean;
      deals: Array<Record<string, unknown>>;
    }>;
  }> {
    const sort: PipelineBoardSort = opts.sort === 'updated_desc' ? 'updated_desc' : 'amount_desc';
    const stageLimit =
      opts.stageLimit === undefined
        ? 25
        : Math.max(0, Math.min(200, Math.trunc(Number(opts.stageLimit) || 0)));
    const rbac = resolvePipelineRbacParams(ctx, opts.rbacScope);
    const ownerId = opts.ownerId?.trim() || null;
    const rawQ = opts.q?.trim() || '';
    const qPattern = rawQ ? `%${escapeSqlLikePattern(rawQ)}%` : null;
    const rottingOnly = Boolean(opts.rottingOnly);
    const orderBySql =
      sort === 'updated_desc' ? 'sd.updated_at DESC, sd.id DESC' : 'sd.amount_cents DESC, sd.id DESC';

    const res = await withOrgReadQuery<{
      payload: {
        availablePipelines: Array<{ id: string; slug: string; name: string; is_default: boolean }>;
        chosen: { id: string; slug: string; name: string; is_default: boolean } | null;
        stages: Array<Record<string, unknown>>;
        availableOwners: string[];
        stageCurrencyTotals: Array<RawCurrencyTotalRow & { stage_slug: string }>;
        allCurrencyTotals: RawCurrencyTotalRow[];
        openCurrencyTotals: RawCurrencyTotalRow[];
        deals: Array<Record<string, unknown>>;
      };
    }>(
      this.pool,
      ctx.orgId,
      `WITH all_pips AS (
           SELECT id, slug, name, description, currency, display_order, is_default, created_at
           FROM public.crm_pipelines
           WHERE archived_at IS NULL
           ORDER BY display_order ASC, is_default DESC, created_at ASC, slug ASC
         ),
         chosen_pip AS (
           SELECT id, slug, name, description, currency, display_order, is_default
           FROM all_pips
           WHERE ($1::text IS NOT NULL AND slug = $1)
              OR ($1::text IS NULL)
           ORDER BY ${canonicalDefaultPipelineOrderSql()}
           LIMIT 1
         ),
         chosen_stages AS (
           SELECT s.id, s.slug, s.name, s.position, s.probability_bps, s.stage_category, s.rotting_days, s.stage_gate_json
           FROM public.crm_pipeline_stages s
           JOIN chosen_pip cp ON cp.id = s.pipeline_id
           ORDER BY s.position ASC, s.slug ASC
         ),
         rbac_deals AS (
           SELECT
             d.id, d.title, d.pipeline_slug, d.stage_slug, d.status,
             COALESCE(d.amount_cents, 0)::bigint AS amount_cents,
             UPPER(COALESCE(NULLIF(BTRIM(d.currency), ''), 'USD')) AS currency,
             CASE
               WHEN COALESCE(s.stage_category, 'open') = 'lost' THEN 0
               WHEN COALESCE(s.stage_category, 'open') = 'won' THEN 10000
               ELSE COALESCE(d.probability_bps, s.probability_bps, 0)
             END::integer AS probability_bps,
             d.close_date, d.owner_id, d.company_id, d.stage_entered_at, d.updated_at,
             to_char(d.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS _cursor_updated_at,
             d.custom_fields,
             c.name AS company_name,
             c.domain_norm AS company_domain,
             FLOOR(EXTRACT(EPOCH FROM (now() - d.stage_entered_at)) / 86400.0)::integer AS days_in_stage,
             (
               d.status = 'open'
               AND COALESCE(s.stage_category, 'open') = 'open'
               AND s.rotting_days IS NOT NULL
               AND FLOOR(EXTRACT(EPOCH FROM (now() - d.stage_entered_at)) / 86400.0) >= s.rotting_days
             ) AS is_rotting,
             ROUND(
               (
                 COALESCE(d.amount_cents, 0)::numeric *
                 (
                   CASE
                     WHEN COALESCE(s.stage_category, 'open') = 'lost' THEN 0
                     WHEN COALESCE(s.stage_category, 'open') = 'won' THEN 10000
                     ELSE COALESCE(d.probability_bps, s.probability_bps, 0)
                   END
                 )::numeric
               ) / 10000.0
             )::bigint AS weighted_cents
           FROM public.crm_deals d
           JOIN chosen_pip cp ON cp.slug = d.pipeline_slug
           LEFT JOIN chosen_stages s ON s.slug = d.stage_slug
           LEFT JOIN public.crm_companies c ON c.org_id = d.org_id AND c.id = d.company_id
           WHERE d.archived_at IS NULL
             AND (
               $5::boolean
               OR d.visibility_scope = 'org'
               OR ($3::text <> '' AND d.owner_id = $3::text)
               OR (d.visibility_scope IN ('team', 'team_only') AND cardinality($6::uuid[]) > 0 AND d.team_id = ANY($6::uuid[]))
             )
             AND (
               $2::text = 'all'
               OR (
                 d.owner_id IS NOT NULL
                 AND d.owner_id <> ''
                 AND (
                   ($2::text = 'owned' AND d.owner_id = $3::text)
                   OR ($2::text = 'team' AND (d.owner_id = $3::text OR d.owner_id = ANY($4::text[])))
                 )
               )
             )
         ),
         available_owners AS (
           SELECT DISTINCT owner_id
           FROM rbac_deals
           WHERE owner_id IS NOT NULL AND owner_id <> ''
           ORDER BY owner_id ASC
         ),
         scoped_deals AS (
           SELECT *
           FROM rbac_deals rd
           WHERE ($7::text IS NULL OR rd.owner_id = $7::text)
             AND (
               $8::text IS NULL
               OR ($11::boolean AND rd.title ILIKE $8::text ESCAPE '\\')
               OR ($12::boolean AND rd.company_name ILIKE $8::text ESCAPE '\\')
             )
             AND (NOT $9::boolean OR rd.is_rotting)
         ),
         stage_currency_totals AS (
           SELECT
             stage_slug,
             currency,
             COUNT(*)::int AS deal_count,
             COALESCE(SUM(amount_cents), 0)::bigint::text AS raw_cents,
             COALESCE(SUM(weighted_cents), 0)::bigint::text AS weighted_cents,
             COUNT(*) FILTER (WHERE is_rotting)::int AS rotting_count
           FROM scoped_deals
           GROUP BY stage_slug, currency
         ),
         all_currency_totals AS (
           SELECT
             currency,
             COUNT(*)::int AS deal_count,
             COALESCE(SUM(amount_cents), 0)::bigint::text AS raw_cents,
             COALESCE(SUM(weighted_cents), 0)::bigint::text AS weighted_cents,
             COUNT(*) FILTER (WHERE is_rotting)::int AS rotting_count
           FROM scoped_deals
           GROUP BY currency
         ),
         open_currency_totals AS (
           SELECT
             currency,
             COUNT(*)::int AS deal_count,
             COALESCE(SUM(amount_cents), 0)::bigint::text AS raw_cents,
             COALESCE(SUM(weighted_cents), 0)::bigint::text AS weighted_cents,
             COUNT(*) FILTER (WHERE is_rotting)::int AS rotting_count
           FROM scoped_deals
           WHERE status = 'open'
           GROUP BY currency
         ),
         page_deals AS (
           SELECT *
           FROM (
             SELECT
               sd.*,
               ROW_NUMBER() OVER (PARTITION BY sd.stage_slug ORDER BY ${orderBySql}) AS _rn
             FROM scoped_deals sd
           ) ranked
           WHERE $10::int > 0 AND ranked._rn <= ($10::int + 1)
         ),
         page_deal_links AS (
           SELECT l.source_record_id, COUNT(*)::int AS cnt
           FROM public.crm_record_links l
           WHERE l.source_object_slug = 'deal'
             AND l.source_record_id = ANY(ARRAY(SELECT id FROM page_deals))
           GROUP BY l.source_record_id
         ),
         page_deal_next_task AS (
           SELECT DISTINCT ON (t.record_id)
             t.record_id,
             t.title AS next_task_title,
             t.due_at AS next_task_due_at
           FROM public.crm_tasks t
           WHERE t.object_slug = 'deal'
             AND t.status = 'open'
             AND t.record_id = ANY(ARRAY(SELECT id FROM page_deals))
           ORDER BY t.record_id, t.due_at ASC NULLS LAST, t.created_at ASC
         ),
         page_deal_pending_quote AS (
           SELECT DISTINCT ON (q.deal_id)
             q.deal_id,
             q.title AS pending_quote_title,
             q.status AS pending_quote_status
           FROM public.crm_quotes q
           WHERE q.deal_id = ANY(ARRAY(SELECT id FROM page_deals))
             AND q.status IN ('draft', 'sent', 'pending_approval')
           ORDER BY q.deal_id, q.updated_at DESC, q.version_num DESC
         )
         SELECT jsonb_build_object(
           'availablePipelines', COALESCE((SELECT jsonb_agg(row_to_json(all_pips)) FROM all_pips), '[]'::jsonb),
           'chosen', (SELECT row_to_json(chosen_pip) FROM chosen_pip LIMIT 1),
           'stages', COALESCE((SELECT jsonb_agg(row_to_json(chosen_stages)) FROM chosen_stages), '[]'::jsonb),
           'availableOwners', COALESCE((SELECT jsonb_agg(owner_id ORDER BY owner_id ASC) FROM available_owners), '[]'::jsonb),
           'stageCurrencyTotals', COALESCE((SELECT jsonb_agg(row_to_json(stage_currency_totals)) FROM stage_currency_totals), '[]'::jsonb),
           'allCurrencyTotals', COALESCE((SELECT jsonb_agg(row_to_json(all_currency_totals)) FROM all_currency_totals), '[]'::jsonb),
           'openCurrencyTotals', COALESCE((SELECT jsonb_agg(row_to_json(open_currency_totals)) FROM open_currency_totals), '[]'::jsonb),
           'deals', COALESCE((
             SELECT jsonb_agg(row_to_json(t) ORDER BY t.stage_slug, t._rn)
             FROM (
               SELECT
                 pd.id, pd.title, pd.pipeline_slug, pd.stage_slug, pd.status,
                 pd.amount_cents::text AS amount_cents, pd.currency, pd.probability_bps,
                 pd.close_date, pd.owner_id, pd.company_id, pd.stage_entered_at, pd.updated_at,
                 pd._cursor_updated_at, pd.custom_fields, pd.company_name, pd.company_domain,
                 pd.days_in_stage, pd.is_rotting, pd.weighted_cents::text AS weighted_cents,
                 COALESCE(dl.cnt, 0) AS linked_count,
                 nt.next_task_title,
                 nt.next_task_due_at,
                 (pq.deal_id IS NOT NULL) AS pending_quote,
                 pq.pending_quote_title,
                 pq.pending_quote_status,
                 pd._rn
               FROM page_deals pd
               LEFT JOIN page_deal_links dl ON dl.source_record_id = pd.id
               LEFT JOIN page_deal_next_task nt ON nt.record_id = pd.id
               LEFT JOIN page_deal_pending_quote pq ON pq.deal_id = pd.id
             ) t
           ), '[]'::jsonb)
         ) AS payload`,
      [
        pipelineSlug ?? null,
        rbac.rowScope,
        rbac.actorId,
        rbac.teamMemberIds,
        rbac.isAdmin,
        rbac.uuidTeamIds,
        ownerId,
        qPattern,
        rottingOnly,
        stageLimit,
        rbac.canSearchTitle,
        rbac.canSearchCompanyName,
      ],
    );

    const {
      availablePipelines,
      chosen,
      stages,
      availableOwners,
      stageCurrencyTotals,
      allCurrencyTotals,
      openCurrencyTotals,
      deals: rawDeals,
    } = res.rows[0]!.payload;

    if (availablePipelines.length === 0) {
      throw new CrmDomainError(404, 'NO_PIPELINES', 'No pipelines configured. Apply a CRM config pack first.');
    }
    if (!chosen) {
      throw new CrmDomainError(404, 'PIPELINE_NOT_FOUND', `Pipeline '${pipelineSlug}' not found`);
    }

    const stageTotalsBySlug = new Map<string, RawCurrencyTotalRow[]>();
    for (const row of stageCurrencyTotals ?? []) {
      const slug = String(row.stage_slug);
      const list = stageTotalsBySlug.get(slug) ?? [];
      list.push(row);
      stageTotalsBySlug.set(slug, list);
    }

    const dealsByStage = new Map<string, Array<{ deal: Record<string, unknown>; cursorUpdatedAt: string }>>();
    for (const raw of rawDeals ?? []) {
      const hydrated = hydrateBoardDealRow(raw);
      const stSlug = String(hydrated.deal.stage_slug);
      const list = dealsByStage.get(stSlug) ?? [];
      list.push(hydrated);
      dealsByStage.set(stSlug, list);
    }

    const columns = stages.map((rawStage) => {
      const stage = hydrateNumericCols(rawStage);
      const stSlug = String(stage.slug);
      const colSummary = buildCurrencyTotalsSummary(stageTotalsBySlug.get(stSlug) ?? []);
      const stageRows = dealsByStage.get(stSlug) ?? [];
      const hasMore = stageLimit === 0 ? colSummary.dealCount > 0 : stageRows.length > stageLimit;
      const pageRows = stageLimit === 0 ? [] : stageRows.slice(0, stageLimit);
      let nextCursor: string | null = null;
      if (stageLimit > 0 && hasMore && pageRows.length > 0) {
        const last = pageRows[pageRows.length - 1]!;
        nextCursor = encodePipelineStageCursor({
          s: sort,
          v:
            sort === 'updated_desc'
              ? last.cursorUpdatedAt
              : typeof last.deal.amount_cents === 'string'
                ? last.deal.amount_cents
                : Number(last.deal.amount_cents ?? 0),
          id: String(last.deal.id),
        });
      }

      return {
        stage,
        dealCount: colSummary.dealCount,
        rottingCount: colSummary.rottingCount,
        rawCents: colSummary.rawCents,
        weightedCents: colSummary.weightedCents,
        totalsByCurrency: colSummary.totalsByCurrency,
        nextCursor,
        hasMore,
        deals: pageRows.map((r) => r.deal),
      };
    });

    const allSummary = buildCurrencyTotalsSummary(allCurrencyTotals ?? []);
    const openSummary = buildCurrencyTotalsSummary(openCurrencyTotals ?? []);

    return {
      sqlScopedAggregates: true,
      paginated: true,
      stageLimit,
      sort,
      availableOwners: Array.isArray(availableOwners) ? availableOwners.map(String) : [],
      pipeline: chosen,
      availablePipelines: availablePipelines.map(({ slug, name, is_default }) => ({ slug, name, is_default })),
      totals: {
        dealCount: allSummary.dealCount,
        openDealCount: openSummary.dealCount,
        rottingCount: allSummary.rottingCount,
        rawCents: allSummary.rawCents,
        weightedCents: allSummary.weightedCents,
        currency: allSummary.currency,
        totalsByCurrency: allSummary.totalsByCurrency,
        openTotalsByCurrency: openSummary.totalsByCurrency,
      },
      columns,
    };
  }

  async listPipelineStageDeals(
    ctx: ActorContext,
    pipelineSlug: string,
    stageSlug: string,
    opts: PipelineStageDealsOptions = {},
  ): Promise<{
    pipeline_slug: string;
    stage_slug: string;
    deals: Array<Record<string, unknown>>;
    next_cursor: string | null;
    has_more: boolean;
  }> {
    const sort: PipelineBoardSort = opts.sort === 'updated_desc' ? 'updated_desc' : 'amount_desc';
    const limit =
      opts.limit === undefined ? 25 : Math.max(1, Math.min(200, Math.trunc(Number(opts.limit) || 25)));
    const decodedCursor = opts.cursor?.trim() ? decodePipelineStageCursor(opts.cursor.trim(), sort) : null;
    const rbac = resolvePipelineRbacParams(ctx, opts.rbacScope);
    const ownerId = opts.ownerId?.trim() || null;
    const rawQ = opts.q?.trim() || '';
    const qPattern = rawQ ? `%${escapeSqlLikePattern(rawQ)}%` : null;
    const rottingOnly = Boolean(opts.rottingOnly);

    const keysetPredicateSql =
      sort === 'updated_desc'
        ? '($12::uuid IS NULL OR (d.updated_at, d.id) < ($13::timestamptz, $12::uuid))'
        : '($12::uuid IS NULL OR (d.amount_cents, d.id) < ($13::bigint, $12::uuid))';
    const cursorSortParam =
      sort === 'updated_desc' ? (decodedCursor?.updatedAt ?? null) : (decodedCursor?.amountCents ?? null);
    const orderBySql = sort === 'updated_desc' ? 'd.updated_at DESC, d.id DESC' : 'd.amount_cents DESC, d.id DESC';

    const res = await withOrgReadQuery<{
      payload: {
        pipelineFound: boolean;
        stageFound: boolean;
        deals: Array<Record<string, unknown>>;
      };
    }>(
      this.pool,
      ctx.orgId,
      `WITH chosen_pip AS (
           SELECT id, slug
           FROM public.crm_pipelines
           WHERE archived_at IS NULL AND slug = $1::text
           LIMIT 1
         ),
         chosen_stage AS (
           SELECT s.id, s.slug, s.name, s.position, s.probability_bps, s.stage_category, s.rotting_days
           FROM public.crm_pipeline_stages s
           JOIN chosen_pip cp ON cp.id = s.pipeline_id
           WHERE s.slug = $2::text
           LIMIT 1
         ),
         page_deals AS (
           SELECT
             d.id, d.title, d.pipeline_slug, d.stage_slug, d.status,
             COALESCE(d.amount_cents, 0)::bigint AS amount_cents,
             UPPER(COALESCE(NULLIF(BTRIM(d.currency), ''), 'USD')) AS currency,
             CASE
               WHEN COALESCE(cs.stage_category, 'open') = 'lost' THEN 0
               WHEN COALESCE(cs.stage_category, 'open') = 'won' THEN 10000
               ELSE COALESCE(d.probability_bps, cs.probability_bps, 0)
             END::integer AS probability_bps,
             d.close_date, d.owner_id, d.company_id, d.stage_entered_at, d.updated_at,
             to_char(d.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS _cursor_updated_at,
             d.custom_fields,
             c.name AS company_name,
             c.domain_norm AS company_domain,
             FLOOR(EXTRACT(EPOCH FROM (now() - d.stage_entered_at)) / 86400.0)::integer AS days_in_stage,
             (
               d.status = 'open'
               AND COALESCE(cs.stage_category, 'open') = 'open'
               AND cs.rotting_days IS NOT NULL
               AND FLOOR(EXTRACT(EPOCH FROM (now() - d.stage_entered_at)) / 86400.0) >= cs.rotting_days
             ) AS is_rotting,
             ROUND(
               (
                 COALESCE(d.amount_cents, 0)::numeric *
                 (
                   CASE
                     WHEN COALESCE(cs.stage_category, 'open') = 'lost' THEN 0
                     WHEN COALESCE(cs.stage_category, 'open') = 'won' THEN 10000
                     ELSE COALESCE(d.probability_bps, cs.probability_bps, 0)
                   END
                 )::numeric
               ) / 10000.0
             )::bigint AS weighted_cents,
             ROW_NUMBER() OVER (ORDER BY ${orderBySql}) AS _rn
           FROM public.crm_deals d
           JOIN chosen_pip cp ON cp.slug = d.pipeline_slug
           JOIN chosen_stage cs ON cs.slug = d.stage_slug
           LEFT JOIN public.crm_companies c ON c.org_id = d.org_id AND c.id = d.company_id
           WHERE d.archived_at IS NULL
             AND (
               $6::boolean
               OR d.visibility_scope = 'org'
               OR ($4::text <> '' AND d.owner_id = $4::text)
               OR (d.visibility_scope IN ('team', 'team_only') AND cardinality($7::uuid[]) > 0 AND d.team_id = ANY($7::uuid[]))
             )
             AND (
               $3::text = 'all'
               OR (
                 d.owner_id IS NOT NULL
                 AND d.owner_id <> ''
                 AND (
                   ($3::text = 'owned' AND d.owner_id = $4::text)
                   OR ($3::text = 'team' AND (d.owner_id = $4::text OR d.owner_id = ANY($5::text[])))
                 )
               )
             )
             AND ($8::text IS NULL OR d.owner_id = $8::text)
             AND (
               $9::text IS NULL
               OR ($14::boolean AND d.title ILIKE $9::text ESCAPE '\\')
               OR ($15::boolean AND c.name ILIKE $9::text ESCAPE '\\')
             )
             AND (
               NOT $10::boolean
               OR (
                 d.status = 'open'
                 AND COALESCE(cs.stage_category, 'open') = 'open'
                 AND cs.rotting_days IS NOT NULL
                 AND FLOOR(EXTRACT(EPOCH FROM (now() - d.stage_entered_at)) / 86400.0) >= cs.rotting_days
               )
             )
             AND ${keysetPredicateSql}
           ORDER BY ${orderBySql}
           LIMIT ($11::int + 1)
         ),
         page_deal_links AS (
           SELECT l.source_record_id, COUNT(*)::int AS cnt
           FROM public.crm_record_links l
           WHERE l.source_object_slug = 'deal'
             AND l.source_record_id = ANY(ARRAY(SELECT id FROM page_deals))
           GROUP BY l.source_record_id
         ),
         page_deal_next_task AS (
           SELECT DISTINCT ON (t.record_id)
             t.record_id,
             t.title AS next_task_title,
             t.due_at AS next_task_due_at
           FROM public.crm_tasks t
           WHERE t.object_slug = 'deal'
             AND t.status = 'open'
             AND t.record_id = ANY(ARRAY(SELECT id FROM page_deals))
           ORDER BY t.record_id, t.due_at ASC NULLS LAST, t.created_at ASC
         ),
         page_deal_pending_quote AS (
           SELECT DISTINCT ON (q.deal_id)
             q.deal_id,
             q.title AS pending_quote_title,
             q.status AS pending_quote_status
           FROM public.crm_quotes q
           WHERE q.deal_id = ANY(ARRAY(SELECT id FROM page_deals))
             AND q.status IN ('draft', 'sent', 'pending_approval')
           ORDER BY q.deal_id, q.updated_at DESC, q.version_num DESC
         )
         SELECT jsonb_build_object(
           'pipelineFound', EXISTS(SELECT 1 FROM chosen_pip),
           'stageFound', EXISTS(SELECT 1 FROM chosen_stage),
           'deals', COALESCE((
             SELECT jsonb_agg(row_to_json(t) ORDER BY t._rn)
             FROM (
               SELECT
                 pd.id, pd.title, pd.pipeline_slug, pd.stage_slug, pd.status,
                 pd.amount_cents::text AS amount_cents, pd.currency, pd.probability_bps,
                 pd.close_date, pd.owner_id, pd.company_id, pd.stage_entered_at, pd.updated_at,
                 pd._cursor_updated_at, pd.custom_fields, pd.company_name, pd.company_domain,
                 pd.days_in_stage, pd.is_rotting, pd.weighted_cents::text AS weighted_cents,
                 COALESCE(dl.cnt, 0) AS linked_count,
                 nt.next_task_title,
                 nt.next_task_due_at,
                 (pq.deal_id IS NOT NULL) AS pending_quote,
                 pq.pending_quote_title,
                 pq.pending_quote_status,
                 pd._rn
               FROM page_deals pd
               LEFT JOIN page_deal_links dl ON dl.source_record_id = pd.id
               LEFT JOIN page_deal_next_task nt ON nt.record_id = pd.id
               LEFT JOIN page_deal_pending_quote pq ON pq.deal_id = pd.id
             ) t
           ), '[]'::jsonb)
         ) AS payload`,
      [
        pipelineSlug,
        stageSlug,
        rbac.rowScope,
        rbac.actorId,
        rbac.teamMemberIds,
        rbac.isAdmin,
        rbac.uuidTeamIds,
        ownerId,
        qPattern,
        rottingOnly,
        limit,
        decodedCursor?.id ?? null,
        cursorSortParam,
        rbac.canSearchTitle,
        rbac.canSearchCompanyName,
      ],
    );

    const payload = res.rows[0]!.payload;
    if (!payload.pipelineFound) {
      throw new CrmDomainError(404, 'PIPELINE_NOT_FOUND', `Pipeline '${pipelineSlug}' not found`);
    }
    if (!payload.stageFound) {
      throw new CrmDomainError(404, 'STAGE_NOT_FOUND', `Stage '${stageSlug}' not found in pipeline '${pipelineSlug}'`);
    }

    const hydrated = (payload.deals ?? []).map(hydrateBoardDealRow);
    const hasMore = hydrated.length > limit;
    const pageRows = hasMore ? hydrated.slice(0, limit) : hydrated;
    let nextCursor: string | null = null;
    if (hasMore && pageRows.length > 0) {
      const last = pageRows[pageRows.length - 1]!;
      nextCursor = encodePipelineStageCursor({
        s: sort,
        v:
          sort === 'updated_desc'
            ? last.cursorUpdatedAt
            : typeof last.deal.amount_cents === 'string'
              ? last.deal.amount_cents
              : Number(last.deal.amount_cents ?? 0),
        id: String(last.deal.id),
      });
    }

    return {
      pipeline_slug: pipelineSlug,
      stage_slug: stageSlug,
      deals: pageRows.map((r) => r.deal),
      next_cursor: nextCursor,
      has_more: hasMore,
    };
  }

  async getRecordContext(
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
  ): Promise<{
    object: Record<string, unknown>;
    record: Record<string, unknown>;
    redirectedFrom: string | null;
    links: Array<Record<string, unknown>>;
    related: {
      company: Record<string, unknown> | null;
      people: Array<Record<string, unknown>>;
      deals: Array<Record<string, unknown>>;
      quotes: Array<Record<string, unknown>>;
    };
    activities: Array<Record<string, unknown>>;
    tasks: Array<Record<string, unknown>>;
    history: Array<Record<string, unknown>>;
    memories: Array<Record<string, unknown>>;
    documents: Array<Record<string, unknown>>;
    meetingPreps: Array<Record<string, unknown>>;
    relationshipBreakdown: { score: number; band: string } | null;
  }> {
    const kernel = await initKernel();
    type ContextPayload = {
      record: Record<string, unknown> | null;
      objDef: Record<string, unknown> | null;
      fields: Array<Record<string, unknown>>;
      links: Array<Record<string, unknown>>;
      activities: Array<Record<string, unknown>>;
      tasks: Array<Record<string, unknown>>;
      history: Array<Record<string, unknown>>;
      memories?: Array<Record<string, unknown>>;
      documents?: Array<Record<string, unknown>>;
      meetingPreps?: Array<Record<string, unknown>>;
      related: {
        company: Record<string, unknown> | null;
        people: Array<Record<string, unknown>>;
        deals: Array<Record<string, unknown>>;
        quotes: Array<Record<string, unknown>>;
      };
    };

    const buildContextSql = (meta: LoadedObjectMeta) => {
      const recordSql =
        meta.kind === 'custom'
          ? `SELECT * FROM public.crm_custom_records WHERE object_id = $3::uuid AND id = $2::uuid AND archived_at IS NULL`
          : `SELECT * FROM public.${meta.storageTable} WHERE id = $2::uuid AND archived_at IS NULL`;

      // Keep bigint cents exact through the driver's JSON parse. hydrateNumericCols restores safe numbers.
      const recordJson =
        meta.storageTable === 'crm_companies'
          ? "to_jsonb(target_rec) || jsonb_build_object('arr_cents', target_rec.arr_cents::text)"
          : meta.storageTable === 'crm_deals'
            ? "to_jsonb(target_rec) || jsonb_build_object('amount_cents', target_rec.amount_cents::text)"
            : 'row_to_json(target_rec)';

      const relatedSql =
        objectSlug === 'company'
          ? `'company', NULL,
             'people', COALESCE((
               SELECT jsonb_agg(row_to_json(t)) FROM (
                 SELECT id, first_name, last_name, primary_email_norm, title, owner_id, relationship_score, last_contacted_at
                 FROM public.crm_people WHERE company_id = $2::uuid AND archived_at IS NULL
                 ORDER BY relationship_score DESC, created_at DESC
               ) t
             ), '[]'::jsonb),
             'deals', COALESCE((
               SELECT jsonb_agg(row_to_json(t)) FROM (
                 SELECT id, title, pipeline_slug, stage_slug, status, amount_cents, currency, close_date, owner_id
                 FROM public.crm_deals WHERE company_id = $2::uuid AND archived_at IS NULL
                 ORDER BY amount_cents DESC
               ) t
             ), '[]'::jsonb),
             'quotes', '[]'::jsonb`
          : objectSlug === 'person'
            ? `'company', (
                 SELECT row_to_json(c) FROM (
                   SELECT id, name, domain_norm, industry, arr_cents, currency, lifecycle_stage, owner_id
                   FROM public.crm_companies
                   WHERE id = (SELECT company_id FROM target_rec LIMIT 1) AND archived_at IS NULL
                 ) c
               ),
               'people', '[]'::jsonb,
               'deals', COALESCE((
                 SELECT jsonb_agg(row_to_json(t)) FROM (
                   SELECT d.id, d.title, d.pipeline_slug, d.stage_slug, d.status, d.amount_cents, d.currency, d.owner_id
                   FROM public.crm_deals d
                   WHERE d.archived_at IS NULL AND (
                     d.primary_person_id = $2::uuid OR EXISTS (
                       SELECT 1 FROM public.crm_record_links l
                       WHERE l.org_id = d.org_id AND l.source_object_slug = 'deal' AND l.source_record_id = d.id
                         AND l.target_object_slug = 'person' AND l.target_record_id = $2::uuid
                     )
                   )
                   ORDER BY d.amount_cents DESC
                 ) t
               ), '[]'::jsonb),
               'quotes', '[]'::jsonb`
            : objectSlug === 'deal'
              ? `'company', (
                   SELECT row_to_json(c) FROM (
                     SELECT id, name, domain_norm, industry, arr_cents, currency, lifecycle_stage, owner_id
                     FROM public.crm_companies
                     WHERE id = (SELECT company_id FROM target_rec LIMIT 1) AND archived_at IS NULL
                   ) c
                 ),
                 'people', COALESCE((
                   SELECT jsonb_agg(row_to_json(t)) FROM (
                     SELECT p.id, p.first_name, p.last_name, p.primary_email_norm, p.title, p.owner_id, p.relationship_score, l.role AS committee_role, l.id AS link_id
                     FROM public.crm_record_links l
                     JOIN public.crm_people p ON p.org_id = l.org_id AND p.id = l.target_record_id
                     WHERE l.source_object_slug = 'deal' AND l.source_record_id = $2::uuid
                       AND l.target_object_slug = 'person' AND p.archived_at IS NULL
                     ORDER BY p.relationship_score DESC
                   ) t
                 ), '[]'::jsonb),
                 'deals', '[]'::jsonb,
                 'quotes', COALESCE((
                   SELECT jsonb_agg(row_to_json(t)) FROM (
                     SELECT q.*, COALESCE(
                       (SELECT jsonb_agg(li ORDER BY li.created_at ASC)
                        FROM public.crm_quote_line_items li WHERE li.org_id = q.org_id AND li.quote_id = q.id),
                       '[]'::jsonb
                     ) AS line_items
                     FROM public.crm_quotes q
                     WHERE q.deal_id = $2::uuid
                     ORDER BY q.version_num DESC
                   ) t
                 ), '[]'::jsonb)`
              : `'company', NULL, 'people', '[]'::jsonb, 'deals', '[]'::jsonb, 'quotes', '[]'::jsonb`;

      return `WITH target_rec AS (${recordSql})
         SELECT jsonb_build_object(
           'record', (SELECT ${recordJson} FROM target_rec LIMIT 1),
           'objDef', (
             SELECT row_to_json(o) FROM (
               SELECT id, slug, singular_name, plural_name, kind, storage_table, validation_rules_json
               FROM public.crm_object_definitions WHERE slug = $1
             ) o LIMIT 1
           ),
           'fields', COALESCE((
             SELECT jsonb_agg(row_to_json(f)) FROM (
               SELECT id, slug, label, field_type, is_required, is_unique, is_indexed, pii_class, formula_expr, config_json
               FROM public.crm_field_definitions WHERE object_id = $3::uuid ORDER BY slug ASC
             ) f
           ), '[]'::jsonb),
           'links', COALESCE((
             SELECT jsonb_agg(row_to_json(t)) FROM (
               SELECT id, relation_slug, source_object_slug, source_record_id, target_object_slug, target_record_id, role, metadata_json, created_at
               FROM public.crm_record_links
               WHERE (source_object_slug = $1 AND source_record_id = $2::uuid)
                  OR (target_object_slug = $1 AND target_record_id = $2::uuid)
               ORDER BY created_at DESC
             ) t
           ), '[]'::jsonb),
           'activities', COALESCE((
             SELECT jsonb_agg(row_to_json(t)) FROM (
               SELECT id, kind, summary, body_text, visibility_level, actor_kind, actor_id,
                      ledger_action_id, ledger_receipt_id, occurred_at
               FROM public.crm_activities
               WHERE object_slug = $1 AND record_id = $2::uuid
               ORDER BY occurred_at DESC, id DESC
               LIMIT 100
             ) t
           ), '[]'::jsonb),
           'tasks', COALESCE((
             SELECT jsonb_agg(row_to_json(t)) FROM (
               SELECT id, title, description, status, priority, assignee_id, due_at, occurred_at, created_at
               FROM public.crm_tasks
               WHERE object_slug = $1 AND record_id = $2::uuid
               ORDER BY status ASC, due_at ASC NULLS LAST
             ) t
           ), '[]'::jsonb),
           'history', COALESCE((
             SELECT jsonb_agg(row_to_json(t)) FROM (
               SELECT id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json, occurred_at
               FROM public.crm_audit_events
               WHERE object_slug = $1 AND record_id = $2::uuid
               ORDER BY occurred_at DESC, id DESC
               LIMIT 100
             ) t
           ), '[]'::jsonb),
           'memories', COALESCE((
             SELECT jsonb_agg(row_to_json(t)) FROM (
               SELECT *
               FROM public.crm_account_memories
               WHERE object_slug = $1 AND record_id = $2::uuid
               ORDER BY created_at DESC
               LIMIT 50
             ) t
           ), '[]'::jsonb),
           'documents', COALESCE((
             SELECT jsonb_agg(row_to_json(t)) FROM (
               SELECT *
               FROM public.crm_deal_documents
               WHERE object_slug = $1 AND record_id = $2::uuid
               ORDER BY created_at DESC
               LIMIT 50
             ) t
           ), '[]'::jsonb),
           'meetingPreps', COALESCE((
             SELECT jsonb_agg(row_to_json(t)) FROM (
               SELECT *
               FROM public.crm_meeting_preps
               WHERE object_slug = $1 AND record_id = $2::uuid
               ORDER BY updated_at DESC, id DESC
               LIMIT 10
             ) t
           ), '[]'::jsonb),
           'related', jsonb_build_object(${relatedSql})
         ) AS payload`;
    };

    let meta: LoadedObjectMeta | null = null;
    let payload: ContextPayload | null = null;
    let redirectedFrom: string | null = null;

    // Fast 1-RTT pipelined path when object schema metadata is cached (99.9% of calls)
    const cachedMeta = getCachedObjectMeta(ctx.orgId, objectSlug);
    if (cachedMeta !== undefined) {
      if (!cachedMeta) throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);
      meta = cachedMeta;
      const res = await withOrgReadQuery<{ payload: ContextPayload }>(
        this.pool,
        ctx.orgId,
        buildContextSql(meta),
        [objectSlug, recordId, meta.objectId],
      );
      payload = res.rows[0]!.payload;
    }

    // Fallback when schema cache is cold OR direct record was archived/merged (transparent redirect)
    if (!meta || !payload?.record) {
      await withOrgRead(this.pool, ctx.orgId, async (client) => {
        if (!meta) {
          meta = await loadObjectMeta(client, objectSlug, ctx.orgId);
          if (!meta) throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);
          const res = await client.query<{ payload: ContextPayload }>(
            buildContextSql(meta),
            [objectSlug, recordId, meta.objectId],
          );
          payload = res.rows[0]!.payload;
        }
        if (!payload?.record) {
          const resolved = await this.getRecordTx(client, ctx, objectSlug, recordId, meta);
          redirectedFrom = resolved.redirectedFrom;
          const res = await client.query<{ payload: ContextPayload }>(
            buildContextSql(meta),
            [objectSlug, String(resolved.record.id), meta.objectId],
          );
          payload = res.rows[0]!.payload;
        }
      });
    }

    if (!meta || !payload?.record) {
      throw new CrmDomainError(404, 'RECORD_NOT_FOUND', `${objectSlug} '${recordId}' not found`);
    }
    const finalMeta = meta as LoadedObjectMeta;
    const finalPayload = payload as ContextPayload;

    const record = hydrateNumericCols(finalPayload.record!);
    const related = {
      company: finalPayload.related.company ? hydrateNumericCols(finalPayload.related.company) : null,
      people: finalPayload.related.people.map(hydrateNumericCols),
      deals: finalPayload.related.deals.map(hydrateNumericCols),
      quotes: finalPayload.related.quotes.map(hydrateNumericCols),
    };

    // Compute deterministic relationship score breakdown via crm-kernel for person records
    let relationshipBreakdown: { score: number; band: string } | null = null;
    if (objectSlug === 'person') {
      const nowMs = Date.now();
      const events = finalPayload.activities
        .filter((a) => ['email', 'meeting', 'call'].includes(String(a.kind)))
        .map((a) => ({
          kind: a.kind === 'meeting' ? 'meeting_1on1' : a.kind === 'call' ? 'email_reply' : 'email_reply',
          days_ago: Math.max(0, Math.floor((nowMs - new Date(String(a.occurred_at)).getTime()) / 86_400_000)),
        }));
      if (events.length > 0) {
        relationshipBreakdown = kernel.scoreRelationship(events);
      } else {
        const score = Number(record.relationship_score ?? 0);
        relationshipBreakdown = {
          score,
          band: score >= 70 ? 'strong' : score >= 45 ? 'warm' : score >= 20 ? 'fading' : 'cold',
        };
      }
    }

    const defaultPlural: Record<string, string> = {
      company: 'Companies',
      person: 'People',
      deal: 'Deals',
    };
    const objInfo = finalPayload.objDef
      ? { ...finalPayload.objDef, fields: finalPayload.fields }
      : {
          slug: objectSlug,
          singular_name: objectSlug.charAt(0).toUpperCase() + objectSlug.slice(1),
          plural_name: defaultPlural[objectSlug] ?? `${objectSlug.charAt(0).toUpperCase() + objectSlug.slice(1)}s`,
          kind: finalMeta.kind,
          fields: finalPayload.fields,
        };

    return {
      object: objInfo,
      record,
      redirectedFrom,
      links: finalPayload.links,
      related,
      activities: finalPayload.activities,
      tasks: finalPayload.tasks,
      history: finalPayload.history,
      memories: finalPayload.memories ?? [],
      documents: finalPayload.documents ?? [],
      meetingPreps: finalPayload.meetingPreps ?? [],
      relationshipBreakdown,
    };
  }

  // =========================================================================
  // PHASE 1: ACTIVITIES, TASKS, FOLK-STYLE LISTS
  // =========================================================================

  async createActivity(
    ctx: ActorContext,
    input: {
      object_slug: string;
      record_id: string;
      kind: string;
      summary: string;
      body_text?: string;
      visibility_level?: string;
      occurred_at?: string;
      skip_contact_touch?: boolean;
    },
  ): Promise<Record<string, unknown>> {
    const BUILTIN_TABLES: Record<string, string> = {
      company: 'crm_companies',
      person: 'crm_people',
      deal: 'crm_deals',
    };
    const targetTable = BUILTIN_TABLES[input.object_slug];
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.record_id);

    // 1-RTT writable CTE fast path for active built-in records (verifies record exists,
    // inserts activity, and updates person.last_contacted_at in ONE Postgres round-trip).
    // Falls back to withOrgTx + getRecordTx on custom objects, merge redirects, or 404.
    if (targetTable && isUuid) {
      const fastRes = await withOrgWriteQuery<{ activity: Record<string, unknown> | null }>(
        this.pool,
        ctx.orgId,
        `WITH target AS (
           SELECT id FROM public.${targetTable} WHERE id = $3::uuid AND archived_at IS NULL LIMIT 1
         ),
         ins AS (
           INSERT INTO public.crm_activities
             (org_id, object_slug, record_id, kind, summary, body_text, visibility_level, actor_kind, actor_id, ledger_receipt_id, occurred_at)
           SELECT $1, $2, target.id, $4, $5, $6, $7, $8, $9, $10, COALESCE($11::timestamptz, now())
           FROM target
           RETURNING *
         ),
         touch AS (
           UPDATE public.crm_people
           SET last_contacted_at = GREATEST(
                 COALESCE(last_contacted_at, '-infinity'::timestamptz),
                 (SELECT occurred_at FROM ins LIMIT 1)
               ),
               updated_at = now()
           WHERE $2 = 'person'
             AND $4 IN ('email', 'meeting', 'call')
             AND NOT $12::boolean
             AND id = (SELECT id FROM target LIMIT 1)
           RETURNING 1
         )
         SELECT (SELECT row_to_json(ins) FROM ins LIMIT 1) AS activity`,
        [
          ctx.orgId,
          input.object_slug,
          input.record_id,
          input.kind,
          input.summary,
          input.body_text ?? null,
          input.visibility_level ?? 'workspace',
          ctx.actorKind,
          ctx.actorId,
          ctx.ledgerReceiptId ?? null,
          input.occurred_at ?? null,
          Boolean(input.skip_contact_touch),
        ],
      );
      if (fastRes.rows[0]?.activity) {
        return fastRes.rows[0].activity;
      }
    }

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const { record } = await this.getRecordTx(client, ctx, input.object_slug, input.record_id);
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_activities
          (org_id, object_slug, record_id, kind, summary, body_text, visibility_level, actor_kind, actor_id, ledger_receipt_id, occurred_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11::timestamptz, now()))
         RETURNING *`,
        [
          ctx.orgId,
          input.object_slug,
          record.id,
          input.kind,
          input.summary,
          input.body_text ?? null,
          input.visibility_level ?? 'workspace',
          ctx.actorKind,
          ctx.actorId,
          ctx.ledgerReceiptId ?? null,
          input.occurred_at ?? null,
        ],
      );
      if (!input.skip_contact_touch && input.object_slug === 'person' && ['email', 'meeting', 'call'].includes(input.kind)) {
        await client.query(
          `UPDATE public.crm_people
           SET last_contacted_at = GREATEST(COALESCE(last_contacted_at, '-infinity'::timestamptz), $2::timestamptz),
               updated_at = now()
           WHERE id = $1`,
          [record.id, res.rows[0]!.occurred_at],
        );
      }
      return res.rows[0]!;
    });
  }

  async createTask(
    ctx: ActorContext,
    input: {
      object_slug?: string;
      record_id?: string;
      title: string;
      description?: string | null;
      priority?: string;
      assignee_id?: string;
      due_at?: string;
      occurred_at?: string | null;
    },
  ): Promise<Record<string, unknown>> {
    // 1-RTT fast path for standalone tasks (no linked record lookup required).
    if (!input.object_slug || !input.record_id) {
      const res = await withOrgWriteQuery<Record<string, unknown>>(
        this.pool,
        ctx.orgId,
        `INSERT INTO public.crm_tasks (org_id, object_slug, record_id, title, description, priority, assignee_id, due_at, occurred_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING *`,
        [
          ctx.orgId,
          input.object_slug ?? null,
          input.record_id ?? null,
          input.title,
          input.description ?? null,
          input.priority ?? 'normal',
          input.assignee_id ?? ctx.actorId,
          input.due_at ?? null,
          input.occurred_at ?? null,
        ],
      );
      return res.rows[0]!;
    }

    const BUILTIN_TABLES: Record<string, string> = {
      company: 'crm_companies',
      person: 'crm_people',
      deal: 'crm_deals',
    };
    const targetTable = BUILTIN_TABLES[input.object_slug];
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.record_id);

    // 1-RTT writable CTE fast path for active built-in record tasks.
    if (targetTable && isUuid) {
      const fastRes = await withOrgWriteQuery<{ task: Record<string, unknown> | null }>(
        this.pool,
        ctx.orgId,
        `WITH target AS (
           SELECT id FROM public.${targetTable} WHERE id = $3::uuid AND archived_at IS NULL LIMIT 1
         ),
         ins AS (
           INSERT INTO public.crm_tasks (org_id, object_slug, record_id, title, description, priority, assignee_id, due_at, occurred_at)
           SELECT $1, $2, target.id, $4, $5, $6, $7, $8, $9
           FROM target
           RETURNING *
         )
         SELECT (SELECT row_to_json(ins) FROM ins LIMIT 1) AS task`,
        [
          ctx.orgId,
          input.object_slug,
          input.record_id,
          input.title,
          input.description ?? null,
          input.priority ?? 'normal',
          input.assignee_id ?? ctx.actorId,
          input.due_at ?? null,
          input.occurred_at ?? null,
        ],
      );
      if (fastRes.rows[0]?.task) {
        return fastRes.rows[0].task;
      }
    }

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      let resolvedId = input.record_id ?? null;
      if (input.object_slug && input.record_id) {
        const { record } = await this.getRecordTx(client, ctx, input.object_slug, input.record_id);
        resolvedId = String(record.id);
      }
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_tasks (org_id, object_slug, record_id, title, description, priority, assignee_id, due_at, occurred_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING *`,
        [
          ctx.orgId,
          input.object_slug ?? null,
          resolvedId,
          input.title,
          input.description ?? null,
          input.priority ?? 'normal',
          input.assignee_id ?? ctx.actorId,
          input.due_at ?? null,
          input.occurred_at ?? null,
        ],
      );
      return res.rows[0]!;
    });
  }

  async updateTask(
    ctx: ActorContext,
    taskId: string,
    patch: {
      status?: string;
      priority?: string;
      title?: string;
      description?: string | null;
      assignee_id?: string;
      due_at?: string | null;
      occurred_at?: string | null;
    },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const existingRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.crm_tasks WHERE id = $1`,
        [taskId],
      );
      const existing = existingRes.rows[0];
      if (!existing) throw new CrmDomainError(404, 'TASK_NOT_FOUND', `Task '${taskId}' not found`);

      const nextStatus = patch.status ?? String(existing.status);
      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_tasks SET
           status = $2,
           priority = $3,
           title = $4,
           description = $5,
           assignee_id = $6,
           due_at = $7,
           occurred_at = $8,
           updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          taskId,
          nextStatus,
          patch.priority ?? String(existing.priority),
          patch.title ?? String(existing.title),
          patch.description !== undefined ? patch.description : (existing.description ?? null),
          patch.assignee_id !== undefined ? patch.assignee_id : existing.assignee_id,
          patch.due_at !== undefined ? patch.due_at : existing.due_at,
          patch.occurred_at !== undefined ? patch.occurred_at : (existing.occurred_at ?? null),
        ],
      );
      const updated = res.rows[0]!;
      if (existing.status !== 'completed' && nextStatus === 'completed' && updated.object_slug && updated.record_id) {
        await client.query(
          `INSERT INTO public.crm_activities (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id)
           VALUES ($1, $2, $3, 'task_done', $4, $5, $6)`,
          [ctx.orgId, updated.object_slug, updated.record_id, `Completed task: ${updated.title}`, ctx.actorKind, ctx.actorId],
        );
      }
      return updated;
    });
  }

  async listLists(ctx: ActorContext): Promise<Array<Record<string, unknown>>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT l.id, l.slug, l.name, l.description, l.target_object_slug,
                l.attributes_schema_json, l.created_at, l.updated_at,
                COUNT(e.id) FILTER (WHERE ${activeListEntryExistsSql('l', 'e')})::int AS entry_count
         FROM public.crm_lists l
         LEFT JOIN public.crm_list_entries e ON e.org_id = l.org_id AND e.list_id = l.id
         GROUP BY l.id
         ORDER BY l.name ASC`,
      );
      return res.rows.map((r) => ({
        ...r,
        attributes_schema: Array.isArray(r.attributes_schema_json) ? r.attributes_schema_json : [],
      }));
    });
  }

  async getListEntries(
    ctx: ActorContext,
    listSlug: string,
    opts?: ListEntriesQueryOptions,
  ): Promise<{ list: Record<string, unknown>; entries: Array<Record<string, unknown>> }> {
    const out = await getHydratedListEntries(this.pool, ctx, listSlug, opts);
    return {
      list: out.list as unknown as Record<string, unknown>,
      entries: out.entries as unknown as Array<Record<string, unknown>>,
    };
  }

  async upsertListEntry(
    ctx: ActorContext,
    listSlug: string,
    recordId: string,
    entryValues: Record<string, unknown> = {},
    addOnly = false,
  ): Promise<Record<string, unknown> | null> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const lRes = await client.query<{ id: string; target_object_slug: string }>(
        `SELECT id, target_object_slug FROM public.crm_lists WHERE slug = $1`,
        [listSlug],
      );
      const list = lRes.rows[0];
      if (!list) throw new CrmDomainError(404, 'LIST_NOT_FOUND', `List '${listSlug}' not found`);
      const { record } = await this.getRecordTx(client, ctx, list.target_object_slug, recordId);

      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_list_entries (org_id, list_id, record_id, entry_values_json, added_by)
         VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (org_id, list_id, record_id)
         DO UPDATE SET entry_values_json = EXCLUDED.entry_values_json
         WHERE NOT $6::boolean
         RETURNING *`,
        [ctx.orgId, list.id, record.id, JSON.stringify(entryValues), ctx.actorId, addOnly],
      );
      this.metadataCache.delete(ctx.orgId);
      return res.rows[0] ?? null;
    });
  }

  async removeListEntry(ctx: ActorContext, listSlug: string, recordId: string): Promise<{ removed: boolean }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const lRes = await client.query<{ id: string }>(`SELECT id FROM public.crm_lists WHERE slug = $1`, [listSlug]);
      const list = lRes.rows[0];
      if (!list) throw new CrmDomainError(404, 'LIST_NOT_FOUND', `List '${listSlug}' not found`);
      const del = await client.query(
        `DELETE FROM public.crm_list_entries WHERE list_id = $1 AND record_id = $2`,
        [list.id, recordId],
      );
      this.metadataCache.delete(ctx.orgId);
      return { removed: (del.rowCount ?? 0) > 0 };
    });
  }

  // =========================================================================
  // PHASE 1: CSV DEDUPE PREVIEW, DETERMINISTIC ROUTING, CDP COHORT SYNC
  // =========================================================================

  async previewCsvDedupe(
    ctx: ActorContext,
    objectSlug: string,
    uniqueField: string,
    rows: Record<string, unknown>[],
  ): Promise<{
    totalRows: number;
    creates: number;
    exactUpdates: number;
    possibleDuplicates: number;
    invalid: number;
    preview: Array<{
      rowIndex: number;
      key: string | null;
      disposition: 'create' | 'update_exact' | 'possible_duplicate' | 'invalid';
      matchedRecordId?: string;
      matchedLabel?: string;
      dedupeScoreBps?: number;
      reason?: string;
    }>;
  }> {
    const kernel = await initKernel();
    // 1-RTT pipelined read releasing DB connection BEFORE CPU/WASM dedupe scoring
    const existing: Array<{ id: string; name: string; domain?: string | null; email?: string | null }> = [];
    if (objectSlug === 'company') {
      const res = await withOrgReadQuery<{ id: string; name: string; domain_norm: string | null }>(
        this.pool,
        ctx.orgId,
        `SELECT id, name, domain_norm FROM public.crm_companies WHERE archived_at IS NULL LIMIT 500`,
      );
      for (const r of res.rows) existing.push({ id: r.id, name: r.name, domain: r.domain_norm });
    } else if (objectSlug === 'person') {
      const res = await withOrgReadQuery<{
        id: string;
        first_name: string | null;
        last_name: string | null;
        primary_email_norm: string | null;
      }>(
        this.pool,
        ctx.orgId,
        `SELECT id, first_name, last_name, primary_email_norm FROM public.crm_people WHERE archived_at IS NULL LIMIT 500`,
      );
      for (const r of res.rows) {
        existing.push({
          id: r.id,
          name: `${r.first_name ?? ''} ${r.last_name ?? ''}`.trim() || r.primary_email_norm || 'Person',
          email: r.primary_email_norm,
        });
      }
    }

      // Build O(1) exact-key lookup + inverted token/prefix candidate index to avoid O(N*M) WASM calls
      const exactByKey = new Map<string, (typeof existing)[number]>();
      const tokenIndex = new Map<string, number[]>();
      const tokenize = (raw: string): string[] => {
        const clean = raw
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, ' ')
          .split(/\s+/)
          .filter((t) => t.length >= 2 && !['inc', 'llc', 'ltd', 'corp', 'co', 'the', 'and'].includes(t));
        const keys = new Set<string>();
        for (const tok of clean) {
          keys.add(`w:${tok}`);
          if (tok.length >= 3) keys.add(`p:${tok.slice(0, 3)}`);
        }
        return [...keys];
      };

      for (let idx = 0; idx < existing.length; idx++) {
        const ex = existing[idx]!;
        const exactKey = objectSlug === 'company' ? ex.domain?.toLowerCase() : ex.email?.toLowerCase();
        if (exactKey) exactByKey.set(exactKey, ex);
        for (const t of tokenize(ex.name)) {
          let list = tokenIndex.get(t);
          if (!list) {
            list = [];
            tokenIndex.set(t, list);
          }
          list.push(idx);
        }
      }

      let creates = 0;
      let exactUpdates = 0;
      let possibleDuplicates = 0;
      let invalid = 0;
      const preview: Array<{
        rowIndex: number;
        key: string | null;
        disposition: 'create' | 'update_exact' | 'possible_duplicate' | 'invalid';
        matchedRecordId?: string;
        matchedLabel?: string;
        dedupeScoreBps?: number;
        reason?: string;
      }> = [];

      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]!;
        if (objectSlug === 'deal' && uniqueField === 'none') {
          const title = typeof r.title === 'string' ? r.title.trim() : '';
          if (!title) {
            invalid += 1;
            preview.push({
              rowIndex: i,
              key: null,
              disposition: 'invalid',
              reason: 'Deal row requires a non-empty title',
            });
            continue;
          }
          creates += 1;
          preview.push({ rowIndex: i, key: title, disposition: 'create' });
          continue;
        }
        const rawKey = r[uniqueField];
        if (typeof rawKey !== 'string' || !rawKey.trim()) {
          invalid += 1;
          preview.push({
            rowIndex: i,
            key: null,
            disposition: 'invalid',
            reason: `Missing required unique field '${uniqueField}'`,
          });
          continue;
        }
        const keyNorm =
          uniqueField === 'domain_norm' || uniqueField === 'domain'
            ? normalizeDomain(rawKey)
            : uniqueField === 'primary_email_norm' || uniqueField === 'email'
              ? normalizeEmail(rawKey)
              : rawKey.trim().toLowerCase();

        if (!keyNorm) {
          invalid += 1;
          preview.push({
            rowIndex: i,
            key: rawKey,
            disposition: 'invalid',
            reason: `Invalid format for '${uniqueField}': ${rawKey}`,
          });
          continue;
        }

        // O(1) exact domain/email hit skips WASM boundary crossing completely
        const exactHit = exactByKey.get(keyNorm);
        if (exactHit) {
          exactUpdates += 1;
          preview.push({
            rowIndex: i,
            key: keyNorm,
            disposition: 'update_exact',
            matchedRecordId: exactHit.id,
            matchedLabel: exactHit.name,
            dedupeScoreBps: 10000,
            reason: objectSlug === 'company' ? 'exact_domain' : 'exact_email',
          });
          continue;
        }

        const candidateName =
          objectSlug === 'person'
            ? `${String(r.first_name ?? '')} ${String(r.last_name ?? '')}`.trim() || keyNorm
            : String(r.name ?? r.title ?? r.display_name ?? keyNorm);

        // Candidate blocking: score ONLY existing records sharing a name token/3-char prefix (top 15 by overlap)
        const candHits = new Map<number, number>();
        for (const t of tokenize(candidateName)) {
          const matches = tokenIndex.get(t);
          if (!matches) continue;
          // Skip overly broad tokens (>40% of catalog) unless they are exact word tokens
          if (t.startsWith('p:') && matches.length > Math.max(40, existing.length * 0.4)) continue;
          const weight = t.startsWith('w:') ? 3 : 1;
          for (const exIdx of matches) {
            candHits.set(exIdx, (candHits.get(exIdx) ?? 0) + weight);
          }
        }

        const candidateIndices = [...candHits.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 15)
          .map(([exIdx]) => exIdx);

        let bestMatch: { id: string; name: string; score_bps: number; match_band: string; reason: string } | null =
          null;
        for (const exIdx of candidateIndices) {
          const ex = existing[exIdx]!;
          const score = kernel.scoreDedupe({
            a_name: candidateName,
            b_name: ex.name,
            a_domain: objectSlug === 'company' ? keyNorm : null,
            b_domain: ex.domain ?? null,
            a_email: objectSlug === 'person' ? keyNorm : null,
            b_email: ex.email ?? null,
          });
          if (!bestMatch || score.score_bps > bestMatch.score_bps) {
            bestMatch = { id: ex.id, name: ex.name, ...score };
          }
          if (score.match_band === 'exact') break;
        }

        if (bestMatch && bestMatch.match_band === 'exact') {
          exactUpdates += 1;
          preview.push({
            rowIndex: i,
            key: keyNorm,
            disposition: 'update_exact',
            matchedRecordId: bestMatch.id,
            matchedLabel: bestMatch.name,
            dedupeScoreBps: bestMatch.score_bps,
            reason: bestMatch.reason,
          });
        } else if (bestMatch && (bestMatch.match_band === 'high' || bestMatch.match_band === 'possible')) {
          possibleDuplicates += 1;
          preview.push({
            rowIndex: i,
            key: keyNorm,
            disposition: 'possible_duplicate',
            matchedRecordId: bestMatch.id,
            matchedLabel: bestMatch.name,
            dedupeScoreBps: bestMatch.score_bps,
            reason: bestMatch.reason,
          });
        } else {
          creates += 1;
          preview.push({ rowIndex: i, key: keyNorm, disposition: 'create' });
        }
      }

      return {
        totalRows: rows.length,
        creates,
        exactUpdates,
        possibleDuplicates,
        invalid,
        preview: preview.slice(0, 200),
      };
  }

  /**
   * Wave 1.3 Deterministic Inbound Lead Routing Engine:
   * 1. Domain/email normalization + crm-kernel fuzzy dedupe & parent account hierarchy lookup
   * 2. Existing account owner stickiness (account owner -> parent account owner)
   * 3. Territory filter match (crm_teams)
   * 4. Deterministic hash round-robin fallback
   * 5. Atomic upsert of Company + Person (+ optional Deal) + routing activity + SLA task
   */
  async routeInboundLead(
    ctx: ActorContext,
    // Public volume estimates inform territory matching only. Persisting one as
    // company ARR would change customer status and commercial cadence eligibility.
    input: InboundLeadRouteRequest & { estimated_annual_cents?: number; deal_currency?: string },
  ): Promise<{
    assignedOwnerId: string;
    assignedTeamId: string | null;
    routingReason: string;
    company: Record<string, unknown>;
    person: Record<string, unknown>;
    deal: Record<string, unknown> | null;
    task: Record<string, unknown>;
  }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => this.routeInboundLeadTx(client, ctx, input));
  }

  async routeInboundLeadTx(
    client: PoolClient,
    ctx: ActorContext,
    input: InboundLeadRouteRequest & { estimated_annual_cents?: number; deal_currency?: string },
  ): Promise<{
    assignedOwnerId: string;
    assignedTeamId: string | null;
    routingReason: string;
    company: Record<string, unknown>;
    person: Record<string, unknown>;
    deal: Record<string, unknown> | null;
    task: Record<string, unknown>;
  }> {
    const kernel = await initKernel();
    const emailNorm = normalizeEmail(input.email);
    if (!emailNorm) throw new CrmDomainError(422, 'INVALID_EMAIL', `Invalid email '${input.email}'`);
    const emailDomain = emailNorm.split('@')[1] ?? '';
    const FREE_MAIL_DOMAINS = new Set(['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'icloud.com', 'proton.me']);
    const domainNorm =
      normalizeDomain(input.domain) ?? (emailDomain && !FREE_MAIL_DOMAINS.has(emailDomain) ? emailDomain : null);

    {
      // Lock only the selected company before routing so every write uses the same assignment.
      let matchedCompany: Record<string, unknown> | null = null;
      if (domainNorm) {
        const exact = await client.query<Record<string, unknown>>(
          `SELECT * FROM public.crm_companies WHERE domain_norm = $1 AND archived_at IS NULL LIMIT 1 FOR NO KEY UPDATE`,
          [domainNorm],
        );
        matchedCompany = exact.rows[0] ? hydrateNumericCols(exact.rows[0]) : null;
      }

      if (!matchedCompany && input.company_name) {
        const candidates = await client.query<Record<string, unknown>>(
          `SELECT id, name, domain_norm FROM public.crm_companies WHERE archived_at IS NULL LIMIT 300`,
        );
        for (const c of candidates.rows) {
          const score = kernel.scoreDedupe({
            a_name: input.company_name,
            b_name: String(c.name ?? ''),
            a_domain: domainNorm,
            b_domain: c.domain_norm ? String(c.domain_norm) : null,
          });
          if (score.score_bps >= 8800) {
            matchedCompany = (await this.getRecordTx(client, ctx, 'company', String(c.id), undefined, {
              forNoKeyUpdate: true,
            })).record;
            break;
          }
        }
      }

      // 2. Owner stickiness (existing account -> parent account)
      let assignedOwnerId: string | null = null;
      let assignedTeamId: string | null = null;
      let routingReason = 'default_operator';

      if (matchedCompany?.owner_id) {
        assignedOwnerId = String(matchedCompany.owner_id);
        assignedTeamId = matchedCompany.team_id ? String(matchedCompany.team_id) : null;
        routingReason = 'existing_account_owner';
      } else if (matchedCompany?.parent_company_id) {
        const parentRes = await client.query<{ owner_id: string | null; team_id: string | null }>(
          `SELECT owner_id, team_id FROM public.crm_companies WHERE id = $1 AND archived_at IS NULL`,
          [matchedCompany.parent_company_id],
        );
        if (parentRes.rows[0]?.owner_id) {
          assignedOwnerId = parentRes.rows[0].owner_id;
          assignedTeamId = parentRes.rows[0].team_id;
          routingReason = 'parent_account_owner';
        }
      }

      // 3. Territory match on crm_teams (matches industry / arr_cents / lifecycle_stage rules)
      if (!assignedOwnerId) {
        const teamsRes = await client.query<{
          id: string;
          slug: string;
          territory_filter_ast_json: Record<string, unknown> | null;
          member_ids: string[] | null;
        }>(
          `SELECT t.id, t.slug, t.territory_filter_ast_json,
                  ARRAY(
                    SELECT m.user_id
                    FROM public.crm_team_members m
                    WHERE m.org_id = t.org_id AND m.team_id = t.id
                    ORDER BY m.user_id ASC
                  ) AS member_ids
           FROM public.crm_teams t
           ORDER BY t.slug ASC`,
        );

        for (const team of teamsRes.rows) {
          const rule = team.territory_filter_ast_json;
          if (!rule) continue;
          const op = String(rule.op ?? '');
          const field = String(rule.field ?? '');
          const val = rule.value;
          const candidateVal =
            field === 'industry'
              ? input.industry
              : field === 'arr_cents'
                ? input.arr_cents ?? input.estimated_annual_cents
                : field === 'domain_norm'
                  ? domainNorm
                  : undefined;

          const matched =
            (op === 'eq' && candidateVal !== undefined && String(candidateVal).toLowerCase() === String(val).toLowerCase()) ||
            (op === 'gte' && typeof candidateVal === 'number' && typeof val === 'number' && candidateVal >= val);

          if (matched) {
            assignedTeamId = team.id;
            const memberIds = Array.isArray(team.member_ids) ? team.member_ids : [];
            if (memberIds.length > 0) {
              let hash = 0;
              for (const ch of emailNorm) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
              assignedOwnerId = memberIds[hash % memberIds.length]!;
              routingReason = `territory:${team.slug}`;
            }
            break;
          }
        }
      }

      // 4. Deterministic round-robin pool fallback
      if (!assignedOwnerId && input.round_robin_pool && input.round_robin_pool.length > 0) {
        let hash = 0;
        for (const ch of emailNorm) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
        assignedOwnerId = input.round_robin_pool[hash % input.round_robin_pool.length]!;
        routingReason = 'round_robin_pool';
      }

      if (!assignedOwnerId) {
        assignedOwnerId = ctx.actorId;
        routingReason = 'fallback_actor';
      }

      const routeCtx: ActorContext = { ...ctx, sourceKind: 'flow' };

      // 5. Atomic upsert of Company + Person (+ optional Deal)
      // Omit absent ARR so the locked merge keeps any renewal committed after matching.
      const reportedRevenue = input.arr_cents === undefined ? {} : { arr_cents: input.arr_cents };
      let company: Record<string, unknown>;
      if (matchedCompany) {
        company = await this.updateRecordTx(client, routeCtx, 'company', String(matchedCompany.id), {
          industry: input.industry ?? matchedCompany.industry,
          ...reportedRevenue,
          owner_id: matchedCompany.owner_id ?? assignedOwnerId,
          team_id: matchedCompany.team_id ?? assignedTeamId,
        }, { lockedExisting: matchedCompany });
      } else if (domainNorm) {
        const up = await this.upsertByUniqueFieldTx(client, routeCtx, 'company', 'domain_norm', domainNorm, {
          name: input.company_name ?? domainNorm.split('.')[0]!.replace(/^./, (c) => c.toUpperCase()),
          industry: input.industry ?? null,
          ...reportedRevenue,
          owner_id: assignedOwnerId,
          team_id: assignedTeamId,
        });
        company = up.record;
      } else {
        company = await this.createRecordTx(client, routeCtx, 'company', {
          name: input.company_name ?? `${input.first_name ?? 'Inbound'} Account`,
          industry: input.industry ?? null,
          ...reportedRevenue,
          owner_id: assignedOwnerId,
          team_id: assignedTeamId,
        });
      }

      const personUp = await this.upsertByUniqueFieldTx(client, routeCtx, 'person', 'primary_email_norm', emailNorm, {
        first_name: input.first_name ?? null,
        last_name: input.last_name ?? null,
        title: input.title ?? null,
        company_id: company.id,
        owner_id: assignedOwnerId,
        team_id: assignedTeamId,
      });
      const person = personUp.record;

      let deal: Record<string, unknown> | null = null;
      if (input.create_deal) {
        const pipRes = await client.query<{ slug: string; first_stage: string }>(
          `SELECT p.slug,
                  (SELECT s.slug FROM public.crm_pipeline_stages s
                   WHERE s.org_id = p.org_id AND s.pipeline_id = p.id
                   ORDER BY s.position ASC LIMIT 1) AS first_stage
           FROM public.crm_pipelines p
           WHERE p.archived_at IS NULL
             AND (($1::text IS NOT NULL AND p.slug = $1) OR $1::text IS NULL)
           ORDER BY ${canonicalDefaultPipelineOrderSql('p')}
           LIMIT 1`,
          [input.pipeline_slug ?? null],
        );
        const pip = pipRes.rows[0];
        deal = await this.createRecordTx(client, routeCtx, 'deal', {
          title: input.deal_title ?? `${String(company.name)} — Inbound Opportunity`,
          pipeline_slug: pip?.slug ?? input.pipeline_slug ?? 'sales',
          stage_slug: pip?.first_stage ?? 'qualification',
          amount_cents: input.deal_amount_cents ?? 0,
          ...(input.deal_currency ? { currency: input.deal_currency } : {}),
          company_id: company.id,
          primary_person_id: person.id,
          owner_id: assignedOwnerId,
          team_id: assignedTeamId,
        });
        await this.createLinkTx(client, routeCtx, {
          relation_slug: 'deal_buying_committee',
          source_object_slug: 'deal',
          source_record_id: String(deal.id),
          target_object_slug: 'person',
          target_record_id: String(person.id),
          role: 'champion',
        });
      }

      // Log deterministic routing activity & create SLA follow-up task
      await client.query(
        `INSERT INTO public.crm_activities (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id)
         VALUES ($1, 'person', $2, 'note', $3, 'flow', $4)`,
        [
          ctx.orgId,
          person.id,
          `Routed inbound lead (${input.source}) to ${assignedOwnerId} via ${routingReason}`,
          ctx.actorId,
        ],
      );

      const dueAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
      const taskRes = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_tasks (org_id, object_slug, record_id, title, priority, assignee_id, due_at)
         VALUES ($1, $2, $3, $4, 'high', $5, $6)
         RETURNING *`,
        [
          ctx.orgId,
          deal ? 'deal' : 'person',
          deal ? deal.id : person.id,
          `Follow up with ${input.first_name ?? emailNorm} (${String(company.name)}) — ${input.source}`,
          assignedOwnerId,
          dueAt,
        ],
      );

      return {
        assignedOwnerId,
        assignedTeamId,
        routingReason,
        company,
        person,
        deal,
        task: taskRes.rows[0]!,
      };
    }
  }

  /**
   * Wave 1.3 connections-cdp Cohort Destination (`crm_list` adapter):
   * Syncs CDP cohorts into a CRM List while strictly honoring consent withdrawals.
   */
  async syncCdpCohort(
    ctx: ActorContext,
    input: CdpCohortSyncRequest,
  ): Promise<{
    listSlug: string;
    upserted: number;
    removed: number;
    consentSuppressed: number;
  }> {
    const listSlug = input.list_slug ?? input.cohort_slug;
    const syncCtx: ActorContext = { ...ctx, actorKind: 'sync', sourceKind: 'sync' };

    const companyMap = new Map<string, { domainNorm: string; name: string; cdpAccountId: string | null }>();
    const personMap = new Map<
      string,
      {
        emailNorm: string;
        firstName: string | null;
        lastName: string | null;
        title: string | null;
        companyDomainNorm: string | null;
        cdpProfileId: string | null;
        consentState: 'unknown' | 'granted' | 'withdrawn';
      }
    >();
    const orderedMembers: Array<{
      emailNorm: string;
      consentState: 'unknown' | 'granted' | 'withdrawn';
      action: 'upsert' | 'remove';
      traits: Record<string, unknown>;
    }> = [];

    for (const m of input.members) {
      const emailNorm = normalizeEmail(m.email);
      if (!emailNorm) continue;

      const domainNorm = m.company_domain ? normalizeDomain(m.company_domain) : null;
      if (domainNorm) {
        const prevComp = companyMap.get(domainNorm);
        const hasName = typeof m.company_name === 'string' && m.company_name.trim().length > 0;
        companyMap.set(domainNorm, {
          domainNorm,
          name: hasName ? m.company_name! : (prevComp?.name ?? domainNorm),
          cdpAccountId: m.cdp_account_id ?? prevComp?.cdpAccountId ?? null,
        });
      }

      const action = m.action ?? 'upsert';
      const prevPerson = personMap.get(emailNorm);
      const parsedConsent = personConsent(m.consent_state, prevPerson?.consentState);
      const consentState = prevPerson?.consentState === 'withdrawn' ? 'withdrawn' : parsedConsent;
      personMap.set(emailNorm, {
        emailNorm,
        firstName: m.first_name ?? prevPerson?.firstName ?? null,
        lastName: m.last_name ?? prevPerson?.lastName ?? null,
        title: m.title ?? prevPerson?.title ?? null,
        companyDomainNorm: domainNorm ?? prevPerson?.companyDomainNorm ?? null,
        cdpProfileId: m.cdp_profile_id ?? prevPerson?.cdpProfileId ?? null,
        consentState,
      });

      orderedMembers.push({
        emailNorm,
        consentState,
        action,
        traits: m.traits ?? {},
      });
    }

    // Globally sort deduplicated entities before chunking so concurrent syncs acquire row locks in identical order.
    const companies = [...companyMap.values()].sort((a, b) =>
      a.domainNorm < b.domainNorm ? -1 : a.domainNorm > b.domainNorm ? 1 : 0,
    );
    const people = [...personMap.values()].sort((a, b) =>
      a.emailNorm < b.emailNorm ? -1 : a.emailNorm > b.emailNorm ? 1 : 0,
    );
    const BATCH_SIZE = 500;

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const listRes = await client.query<{ id: string }>(
        `INSERT INTO public.crm_lists (org_id, slug, name, target_object_slug)
         VALUES ($1, $2, $3, 'person')
         ON CONFLICT (org_id, slug) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [ctx.orgId, listSlug, input.cohort_name],
      );
      const listId = listRes.rows[0]!.id;

      if (people.length === 0) {
        return { listSlug, upserted: 0, removed: 0, consentSuppressed: 0 };
      }

      const companyIdByDom = new Map<string, string>();
      for (let off = 0; off < companies.length; off += BATCH_SIZE) {
        const batch = companies.slice(off, off + BATCH_SIZE);
        const compRes = await client.query<{ id: string; domain_norm: string; inserted: boolean }>(
          `INSERT INTO public.crm_companies
             (org_id, name, domain_norm, owner_id, cdp_account_id)
           SELECT $1, u.name, u.domain_norm, $5, u.cdp_account_id
           FROM unnest($2::text[], $3::text[], $4::text[]) AS u(name, domain_norm, cdp_account_id)
           ORDER BY u.domain_norm COLLATE "C"
           ON CONFLICT (org_id, domain_norm) WHERE domain_norm IS NOT NULL AND archived_at IS NULL
           DO UPDATE SET
             name = CASE
               WHEN NULLIF(EXCLUDED.name, '') IS NOT NULL AND EXCLUDED.name <> EXCLUDED.domain_norm
                 THEN EXCLUDED.name
               ELSE public.crm_companies.name
             END,
             cdp_account_id = COALESCE(EXCLUDED.cdp_account_id, public.crm_companies.cdp_account_id),
             owner_id = COALESCE(public.crm_companies.owner_id, EXCLUDED.owner_id),
             updated_at = now()
           RETURNING id, domain_norm, (xmax = 0) AS inserted`,
          [
            ctx.orgId,
            batch.map((c) => c.name),
            batch.map((c) => c.domainNorm),
            batch.map((c) => c.cdpAccountId),
            syncCtx.actorId,
          ],
        );

        for (const row of compRes.rows) {
          companyIdByDom.set(row.domain_norm.toLowerCase(), row.id);
        }

        await client.query(
          `INSERT INTO public.crm_audit_events
             (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
           SELECT $1, 'company', u.id, u.action, $5, $6, $7, $8, u.changes
           FROM unnest($2::uuid[], $3::text[], $4::jsonb[]) AS u(id, action, changes)`,
          [
            ctx.orgId,
            compRes.rows.map((r) => r.id),
            compRes.rows.map((r) => (r.inserted ? 'record.created' : 'record.updated')),
            compRes.rows.map((r) => JSON.stringify({ domain_norm: r.domain_norm })),
            syncCtx.sourceKind,
            syncCtx.actorKind,
            syncCtx.actorId,
            syncCtx.ledgerReceiptId ?? null,
          ],
        );
      }

      const peopleByEmail = new Map<
        string,
        { id: string; consent_state: string; previous_consent_state: string | null }
      >();
      for (let off = 0; off < people.length; off += BATCH_SIZE) {
        const batch = people.slice(off, off + BATCH_SIZE);
        const personRes = await client.query<{
          id: string;
          primary_email_norm: string;
          consent_state: string;
          previous_consent_state: string | null;
          inserted: boolean;
        }>(
          `WITH incoming AS (
             SELECT u.first_name, u.last_name, u.email, u.title, u.company_id, u.cdp_profile_id,
                    CASE
                      WHEN u.consent_state = 'withdrawn'
                        OR EXISTS (
                          SELECT 1 FROM public.crm_email_suppressions s
                          WHERE s.email_norm = u.email AND s.status = 'suppressed'
                        )
                        OR EXISTS (
                          SELECT 1 FROM public.crm_people wp
                          LEFT JOIN public.crm_email_suppressions rs
                            ON rs.org_id = wp.org_id AND rs.email_norm = u.email
                          WHERE wp.consent_state = 'withdrawn'
                            AND NOT (rs.status = 'reconsented' AND rs.reconsented_at IS NOT NULL AND rs.reconsented_at >= wp.updated_at)
                            AND (
                              wp.primary_email_norm = u.email
                              OR (jsonb_typeof(wp.emails_json) = 'array' AND wp.emails_json ? u.email)
                              OR (jsonb_typeof(wp.custom_fields->'secondary_emails') = 'array' AND (wp.custom_fields->'secondary_emails') ? u.email)
                              OR ${buildLegacyCustomFieldsEmailMatchSql('u.email', '$10', 'wp')}
                              OR EXISTS (
                                SELECT 1 FROM public.crm_contact_email_identities wi
                                WHERE wi.person_id = wp.id AND wi.email_norm = u.email
                              )
                            )
                        )
                      THEN 'withdrawn'
                      ELSE u.consent_state
                    END AS consent_state
             FROM unnest(
               $2::text[], $3::text[], $4::text[], $5::text[], $6::uuid[], $7::text[], $8::text[]
             ) AS u(first_name, last_name, email, title, company_id, cdp_profile_id, consent_state)
             ORDER BY u.email COLLATE "C"
           ),
           upserted AS (
             INSERT INTO public.crm_people
               (org_id, first_name, last_name, primary_email_norm, title, company_id, owner_id, cdp_profile_id, consent_state)
             SELECT $1, i.first_name, i.last_name, i.email, i.title, i.company_id, $9, i.cdp_profile_id, i.consent_state
             FROM incoming i
             ON CONFLICT (org_id, primary_email_norm) WHERE primary_email_norm IS NOT NULL AND archived_at IS NULL
             DO UPDATE SET
               first_name = COALESCE(EXCLUDED.first_name, public.crm_people.first_name),
               last_name = COALESCE(EXCLUDED.last_name, public.crm_people.last_name),
               title = COALESCE(EXCLUDED.title, public.crm_people.title),
               company_id = COALESCE(EXCLUDED.company_id, public.crm_people.company_id),
               owner_id = COALESCE(public.crm_people.owner_id, EXCLUDED.owner_id),
               cdp_profile_id = COALESCE(EXCLUDED.cdp_profile_id, public.crm_people.cdp_profile_id),
               consent_state = CASE
                 WHEN public.crm_people.consent_state = 'withdrawn' OR EXCLUDED.consent_state = 'withdrawn' THEN 'withdrawn'
                 ELSE COALESCE(NULLIF(EXCLUDED.consent_state, 'unknown'), public.crm_people.consent_state)
               END,
               updated_at = now()
             RETURNING id, primary_email_norm, consent_state, OLD.consent_state AS previous_consent_state,
                       (OLD.id IS NULL) AS inserted
           ),
           suppressed_upsert AS (
             INSERT INTO public.crm_email_suppressions
               (org_id, email_norm, status, reason, source_person_id, provenance, suppressed_at, reconsented_at, reconsented_by, reconsent_reason, updated_at)
             SELECT $1, up.primary_email_norm, 'suppressed', 'consent_withdrawn', up.id, 'cdp_cohort_sync', now(), NULL, NULL, NULL, now()
             FROM upserted up
             WHERE up.consent_state = 'withdrawn' AND up.primary_email_norm IS NOT NULL
             ON CONFLICT (org_id, email_norm) DO UPDATE SET
               status = 'suppressed',
               reason = 'consent_withdrawn',
               source_person_id = COALESCE(EXCLUDED.source_person_id, public.crm_email_suppressions.source_person_id),
               provenance = EXCLUDED.provenance,
               suppressed_at = now(),
               reconsented_at = NULL,
               reconsented_by = NULL,
               reconsent_reason = NULL,
               updated_at = now()
           )
           SELECT id, primary_email_norm, consent_state, previous_consent_state, inserted
           FROM upserted`,
          [
            ctx.orgId,
            batch.map((p) => p.firstName),
            batch.map((p) => p.lastName),
            batch.map((p) => p.emailNorm),
            batch.map((p) => p.title),
            batch.map((p) => (p.companyDomainNorm ? (companyIdByDom.get(p.companyDomainNorm) ?? null) : null)),
            batch.map((p) => p.cdpProfileId),
            batch.map((p) => p.consentState),
            syncCtx.actorId,
            LEGACY_CUSTOM_FIELD_EMAIL_KEYS,
          ],
        );

        for (const row of personRes.rows) {
          peopleByEmail.set(row.primary_email_norm.toLowerCase(), row);
        }

        await client.query(
          `INSERT INTO public.crm_audit_events
             (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
           SELECT $1, 'person', u.id, u.action, $5, $6, $7, $8, u.changes
           FROM unnest($2::uuid[], $3::text[], $4::jsonb[]) AS u(id, action, changes)`,
          [
            ctx.orgId,
            personRes.rows.map((r) => r.id),
            personRes.rows.map((r) => (r.inserted ? 'record.created' : 'record.updated')),
            personRes.rows.map((r) =>
              JSON.stringify({ primary_email_norm: r.primary_email_norm, consent_state: r.consent_state }),
            ),
            syncCtx.sourceKind,
            syncCtx.actorKind,
            syncCtx.actorId,
            syncCtx.ledgerReceiptId ?? null,
          ],
        );
      }

      // Batch-read existing list memberships once, then replay input.members sequentially in JS
      // to preserve exact transition counters and delete->reinsert semantics on duplicate emails.
      const allPersonIds = [...peopleByEmail.values()].map(p => p.id).sort();
      const present = new Set<string>();
      for (let off = 0; off < allPersonIds.length; off += BATCH_SIZE) {
        const batch = allPersonIds.slice(off, off + BATCH_SIZE);
        const curRes = await client.query<{ record_id: string }>(
          `SELECT record_id
           FROM public.crm_list_entries
           WHERE org_id = $1 AND list_id = $2 AND record_id = ANY($3::uuid[])`,
          [ctx.orgId, listId, batch],
        );
        for (const row of curRes.rows) present.add(row.record_id);
      }

      const crossedDelete = new Set<string>();
      const finalEntryValues = new Map<string, string>();
      const syncedAt = new Date().toISOString();
      let upserted = 0;
      let removed = 0;
      let consentSuppressed = 0;

      for (const m of orderedMembers) {
        const person = peopleByEmail.get(m.emailNorm);
        if (!person) continue;
        const personId = person.id;
        const consentState =
          person.consent_state === 'withdrawn'
            ? 'withdrawn'
            : m.consentState === 'unknown'
              ? person.previous_consent_state
              : m.consentState;

        if (consentState === 'withdrawn') {
          consentSuppressed += 1;
          present.delete(personId);
          crossedDelete.add(personId);
          finalEntryValues.delete(personId);
          continue;
        }
        if (m.action === 'remove') {
          if (present.delete(personId)) removed += 1;
          crossedDelete.add(personId);
          finalEntryValues.delete(personId);
        } else {
          upserted += 1;
          present.add(personId);
          finalEntryValues.set(
            personId,
            JSON.stringify({
              cohort_slug: input.cohort_slug,
              synced_at: syncedAt,
              traits: m.traits,
            }),
          );
        }
      }

      const sortedDeleteIds = [...crossedDelete].sort();
      for (let off = 0; off < sortedDeleteIds.length; off += BATCH_SIZE) {
        const batch = sortedDeleteIds.slice(off, off + BATCH_SIZE);
        await client.query(
          `DELETE FROM public.crm_list_entries
           WHERE org_id = $1 AND list_id = $2 AND record_id = ANY($3::uuid[])`,
          [ctx.orgId, listId, batch],
        );
      }

      const sortedUpsertEntries = [...finalEntryValues.entries()].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      for (let off = 0; off < sortedUpsertEntries.length; off += BATCH_SIZE) {
        const batch = sortedUpsertEntries.slice(off, off + BATCH_SIZE);
        await client.query(
          `INSERT INTO public.crm_list_entries (org_id, list_id, record_id, entry_values_json, added_by)
           SELECT $1, $2, u.record_id, u.entry_values_json, 'connections-cdp'
           FROM unnest($3::uuid[], $4::jsonb[]) AS u(record_id, entry_values_json)
           ORDER BY u.record_id
           ON CONFLICT (org_id, list_id, record_id)
           DO UPDATE SET entry_values_json = EXCLUDED.entry_values_json`,
          [
            ctx.orgId,
            listId,
            batch.map(([recordId]) => recordId),
            batch.map(([, entryValuesJson]) => entryValuesJson),
          ],
        );
      }

      return { listSlug, upserted, removed, consentSuppressed };
    });
  }
}
