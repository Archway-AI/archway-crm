import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  CsvMalformedError,
  deriveImportedDealProbabilityBps,
  disambiguateListSlug,
  isImportedDealStageMatched,
  isValidIsoCurrency,
  normalizeDomain,
  normalizeEmail,
  parseCanonicalMoney,
  parseIncumbentCrmExport,
  resolveImportedDealStage,
  resolveImportedPipelineSlug,
  sortWonRevenueByQuarter,
  toFiscalQuarter,
  type MigrationConsentState,
  type MigrationDateFormat,
  type MigrationNumberFormat,
  type MigrationSource,
  type PipelineRef,
  type PipelineStageRef,
} from '@archwayai/crm-contracts';
import { canonicalDefaultPipelineOrderSql } from './default-pipeline.js';
import { deriveCanonicalForecastCategory, type DealForecastCategory } from './deal-stage.js';
import { withOrgReadQuery, withOrgTx } from './pool.js';
import { UPCOMING_BOOKINGS_SQL } from './upcoming-bookings.js';
import { CrmDomainError, type ActorContext, type CrmRepository } from './repository.js';
import {
  extractPersonEmailIdentities,
  findSuppressedEmailsTx,
  recordEmailSuppressionsTx,
  suppressAllPersonEmailsTx,
  syncContactEmailIdentitiesTx,
  type ContactEmailIdentitySyncEntry,
} from './suppressions.js';

export interface MigrationConflict {
  object: 'company' | 'person' | 'deal';
  reason:
    | 'multiple_title_matches'
    | 'existing_has_external_id'
    | 'multiple_external_id_matches'
    | 'multiple_name_matches'
    | 'identity_conflict'
    | 'consent_conflict'
    | 'duplicate_deal_conflict'
    | 'invalid_currency'
    | 'currency_conflict'
    | 'CURRENCY_CHANGE_REQUIRES_AMOUNT'
    | 'invalid_amount'
    | 'ambiguous_date'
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
  source: MigrationSource;
  defaultPipelineSlug?: string;
  companiesCsv?: string;
  peopleCsv?: string;
  dealsCsv?: string;
  dryRun?: boolean;
  numberFormat?: MigrationNumberFormat;
  dateFormat?: MigrationDateFormat;
  confirmAmbiguousMatches?: boolean;
  stageMap?: Readonly<Record<string, string>>;
}

export interface ExecuteIncumbentMigrationResult {
  source: MigrationSource;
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
  warnings: string[];
}

export const DEFAULT_SNAPSHOT_EXPORT_LIMIT = 5_000;
export const MAX_SNAPSHOT_EXPORT_LIMIT = 50_000;

export interface SnapshotExportPage {
  rows: Record<string, unknown>[];
  truncated: boolean;
  limit: number;
  nextCursor: string | null;
}

const SNAPSHOT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function encodeSnapshotExportCursor(snapshotDate: string, dealId: string): string {
  return Buffer.from(JSON.stringify({ d: snapshotDate, id: dealId }), 'utf8').toString('base64url');
}

export function decodeSnapshotExportCursor(raw: string): { snapshotDate: string; dealId: string } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) {
    throw new CrmDomainError(422, 'INVALID_CURSOR', 'Invalid snapshot export cursor');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(trimmed, 'base64url').toString('utf8'));
  } catch {
    throw new CrmDomainError(422, 'INVALID_CURSOR', 'Malformed snapshot export cursor');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CrmDomainError(422, 'INVALID_CURSOR', 'Malformed snapshot export cursor');
  }
  const { d, id } = parsed as { d?: unknown; id?: unknown };
  if (typeof d !== 'string' || !SNAPSHOT_DATE_RE.test(d) || typeof id !== 'string' || !UUID_RE.test(id)) {
    throw new CrmDomainError(422, 'INVALID_CURSOR', 'Invalid snapshot export cursor payload');
  }
  const dt = new Date(`${d}T00:00:00Z`);
  if (Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== d) {
    throw new CrmDomainError(422, 'INVALID_CURSOR', 'Invalid snapshot export cursor date');
  }
  return { snapshotDate: d, dealId: id };
}

export interface OrgQuotaPolicy {
  org_id: string;
  max_records: number;
  max_mailboxes: number;
  max_bulk_rows_per_job: number;
  api_rpm_limit: number;
}

const QUOTA_CACHE_TTL_MS = 30_000;
const QUOTA_CACHE_MAX_ORGS = 1_000;
const RECORD_COUNT_CACHE_TTL_MS = 10_000;
const RECORD_COUNT_HEADROOM_GUARD = 10;

export class CrmPhase4Repository {
  private readonly quotaCache = new Map<string, { value: OrgQuotaPolicy; expiresAt: number }>();
  private readonly recordCountCache = new Map<string, { count: number; expiresAt: number }>();

  constructor(
    private readonly pool: Pool,
    private readonly core: CrmRepository,
  ) {}

  invalidateOrgQuotaCache(orgId: string): void {
    this.quotaCache.delete(orgId);
    this.recordCountCache.delete(orgId);
  }

  // =========================================================================
  // POINT-IN-TIME PIPELINE SNAPSHOTS & WATERFALL DATA
  // =========================================================================

  async capturePipelineSnapshot(
    ctx: ActorContext,
    snapshotDate?: string,
  ): Promise<{ snapshotDate: string; capturedDeals: number }> {
    const dateStr = snapshotDate ?? new Date().toISOString().slice(0, 10);
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      // Serialize saves for one organization and date. A separate statement lets the
      // subsequent READ COMMITTED query see a concurrent capture after waiting.
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtext('crm_pipeline_snapshots:' || public.archway_org_id()),
                                      $1::date - DATE '2000-01-01')`,
        [dateStr],
      );
      const res = await client.query<{ cnt: string }>(
        `WITH upserted AS (
           INSERT INTO public.crm_pipeline_snapshots
             (org_id, snapshot_date, pipeline_slug, deal_id, title, stage_slug, status, amount_cents, currency, probability_bps, captured_at)
           SELECT
             org_id, $1::date, pipeline_slug, id, title, stage_slug, status, amount_cents, currency, probability_bps, statement_timestamp()
           FROM public.crm_deals
           WHERE archived_at IS NULL
           ON CONFLICT (org_id, snapshot_date, deal_id) DO UPDATE SET
             title = EXCLUDED.title,
             pipeline_slug = EXCLUDED.pipeline_slug,
             currency = EXCLUDED.currency,
             stage_slug = EXCLUDED.stage_slug,
             status = EXCLUDED.status,
             amount_cents = EXCLUDED.amount_cents,
             probability_bps = EXCLUDED.probability_bps,
             captured_at = EXCLUDED.captured_at,
             superseded_at = NULL
           RETURNING deal_id
         ), superseded AS (
           UPDATE public.crm_pipeline_snapshots s
           SET superseded_at = statement_timestamp()
           WHERE s.snapshot_date = $1::date
             AND s.superseded_at IS NULL
             AND NOT EXISTS (SELECT 1 FROM upserted u WHERE u.deal_id = s.deal_id)
         )
         SELECT COUNT(*)::text AS cnt FROM upserted`,
        [dateStr],
      );
      return { snapshotDate: dateStr, capturedDeals: Number(res.rows[0]?.cnt ?? 0) };
    });
  }

  async getPipelineSnapshotRows(
    orgId: string,
    snapshotDate: string,
  ): Promise<
    Array<{
      deal_id: string;
      pipeline_slug: string;
      stage_slug: string;
      status: 'open' | 'won' | 'lost';
      amount_cents: number;
      probability_bps: number;
      title: string;
      currency: string;
    }>
  > {
    const res = await withOrgReadQuery<{
      deal_id: string;
      pipeline_slug: string;
      stage_slug: string;
      status: 'open' | 'won' | 'lost';
      amount_cents: string;
      probability_bps: number;
      title: string;
      currency: string;
    }>(
      this.pool,
      orgId,
      `SELECT deal_id, pipeline_slug, stage_slug, status, amount_cents::text, probability_bps, title, currency
       FROM public.crm_pipeline_snapshots
       WHERE snapshot_date = $1::date AND superseded_at IS NULL
       ORDER BY deal_id ASC`,
      [snapshotDate],
    );
    return res.rows.map((r) => ({ ...r, amount_cents: Number(r.amount_cents) }));
  }

  async listSnapshotExportPage(
    orgId: string,
    opts: { limit?: number; cursor?: string } = {},
  ): Promise<SnapshotExportPage> {
    const rawLimit = opts.limit ?? DEFAULT_SNAPSHOT_EXPORT_LIMIT;
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_SNAPSHOT_EXPORT_LIMIT) {
      throw new CrmDomainError(
        422,
        'INVALID_REQUEST',
        `limit must be an integer between 1 and ${MAX_SNAPSHOT_EXPORT_LIMIT}`,
      );
    }
    const decodedCursor = opts.cursor ? decodeSnapshotExportCursor(opts.cursor) : null;
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      orgId,
      `SELECT snapshot_date::text, pipeline_slug, deal_id, title, stage_slug, status,
              amount_cents::text, currency, probability_bps, captured_at
       FROM public.crm_pipeline_snapshots
       WHERE superseded_at IS NULL
         AND (
           $2::date IS NULL
           OR snapshot_date < $2::date
           OR (snapshot_date = $2::date AND deal_id > $3::uuid)
         )
       ORDER BY snapshot_date DESC, deal_id ASC
       LIMIT $1`,
      [rawLimit + 1, decodedCursor?.snapshotDate ?? null, decodedCursor?.dealId ?? null],
    );
    const truncated = res.rows.length > rawLimit;
    const slice = truncated ? res.rows.slice(0, rawLimit) : res.rows;
    const rows: Record<string, unknown>[] = slice.map((r) => ({ ...r, amount_cents: Number(r.amount_cents) }));
    const lastRow = truncated && rows.length > 0 ? rows[rows.length - 1]! : null;
    const nextCursor = lastRow
      ? encodeSnapshotExportCursor(String(lastRow['snapshot_date']), String(lastRow['deal_id']))
      : null;
    return { rows, truncated, limit: rawLimit, nextCursor };
  }

  async listSnapshotExportRows(orgId: string, limit = DEFAULT_SNAPSHOT_EXPORT_LIMIT): Promise<Record<string, unknown>[]> {
    const page = await this.listSnapshotExportPage(orgId, {
      limit: Math.max(1, Math.min(Math.trunc(limit), MAX_SNAPSHOT_EXPORT_LIMIT)),
    });
    return page.rows;
  }

  // =========================================================================
  // MULTI-TENANT QUOTAS & IMMUTABLE AUDIT JSONL EXPORT
  // =========================================================================

  async getOrgQuotas(orgId: string, opts: { bypassCache?: boolean } = {}): Promise<OrgQuotaPolicy> {
    if (!opts.bypassCache) {
      const cached = this.quotaCache.get(orgId);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.value;
      }
      if (cached) this.quotaCache.delete(orgId);
    }

    const res = await withOrgReadQuery<OrgQuotaPolicy>(
      this.pool,
      orgId,
      `SELECT org_id, max_records, max_mailboxes, max_bulk_rows_per_job, api_rpm_limit
       FROM public.crm_org_quotas WHERE org_id = $1`,
      [orgId],
    );
    const policy: OrgQuotaPolicy = res.rows[0] ?? {
      org_id: orgId,
      max_records: 100_000,
      max_mailboxes: 50,
      max_bulk_rows_per_job: 25_000,
      api_rpm_limit: 600,
    };

    if (this.quotaCache.size >= QUOTA_CACHE_MAX_ORGS) {
      const oldest = this.quotaCache.keys().next().value;
      if (oldest !== undefined) this.quotaCache.delete(oldest);
    }
    this.quotaCache.set(orgId, { value: policy, expiresAt: Date.now() + QUOTA_CACHE_TTL_MS });
    return policy;
  }

  async updateOrgQuotas(
    ctx: ActorContext,
    patch: Partial<Omit<OrgQuotaPolicy, 'org_id'>>,
  ): Promise<OrgQuotaPolicy> {
    const cur = await this.getOrgQuotas(ctx.orgId, { bypassCache: true });
    const next = {
      max_records: patch.max_records ?? cur.max_records,
      max_mailboxes: patch.max_mailboxes ?? cur.max_mailboxes,
      max_bulk_rows_per_job: patch.max_bulk_rows_per_job ?? cur.max_bulk_rows_per_job,
      api_rpm_limit: patch.api_rpm_limit ?? cur.api_rpm_limit,
    };
    const updated = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<OrgQuotaPolicy>(
        `INSERT INTO public.crm_org_quotas (org_id, max_records, max_mailboxes, max_bulk_rows_per_job, api_rpm_limit)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id) DO UPDATE SET
           max_records = EXCLUDED.max_records,
           max_mailboxes = EXCLUDED.max_mailboxes,
           max_bulk_rows_per_job = EXCLUDED.max_bulk_rows_per_job,
           api_rpm_limit = EXCLUDED.api_rpm_limit,
           updated_at = now()
         RETURNING org_id, max_records, max_mailboxes, max_bulk_rows_per_job, api_rpm_limit`,
        [ctx.orgId, next.max_records, next.max_mailboxes, next.max_bulk_rows_per_job, next.api_rpm_limit],
      );
      return res.rows[0]!;
    });
    this.quotaCache.set(ctx.orgId, { value: updated, expiresAt: Date.now() + QUOTA_CACHE_TTL_MS });
    this.recordCountCache.delete(ctx.orgId);
    return updated;
  }

  private async countActiveRecordsTx(client: PoolClient): Promise<number> {
    const r1 = await client.query<{ cnt: string }>(
      `SELECT (
         (SELECT COUNT(*) FROM public.crm_companies WHERE archived_at IS NULL) +
         (SELECT COUNT(*) FROM public.crm_people WHERE archived_at IS NULL) +
         (SELECT COUNT(*) FROM public.crm_deals WHERE archived_at IS NULL) +
         (SELECT COUNT(*) FROM public.crm_custom_records WHERE archived_at IS NULL)
       )::text AS cnt`,
    );
    return Number(r1.rows[0]?.cnt ?? 0);
  }

  private async assertRecordQuotaTx(client: PoolClient, orgId: string, incomingCount: number): Promise<void> {
    const quota = await this.getOrgQuotas(orgId);
    const total = await this.countActiveRecordsTx(client);
    if (total + incomingCount > quota.max_records) {
      throw new CrmDomainError(
        429,
        'QUOTA_EXCEEDED',
        `Organization record quota exceeded (${total + incomingCount}/${quota.max_records})`,
        { current: total, incoming: incomingCount, limit: quota.max_records },
      );
    }
  }

  async assertRecordQuotaAvailable(orgId: string, incomingCount = 1): Promise<void> {
    const quota = await this.getOrgQuotas(orgId);
    const now = Date.now();
    const cached = this.recordCountCache.get(orgId);
    if (
      cached &&
      cached.expiresAt > now &&
      cached.count + incomingCount <= quota.max_records - RECORD_COUNT_HEADROOM_GUARD
    ) {
      cached.count += incomingCount;
      return;
    }

    const r1 = await withOrgReadQuery<{ cnt: string }>(
      this.pool,
      orgId,
      `SELECT (
         (SELECT COUNT(*) FROM public.crm_companies WHERE archived_at IS NULL) +
         (SELECT COUNT(*) FROM public.crm_people WHERE archived_at IS NULL) +
         (SELECT COUNT(*) FROM public.crm_deals WHERE archived_at IS NULL) +
         (SELECT COUNT(*) FROM public.crm_custom_records WHERE archived_at IS NULL)
       )::text AS cnt`,
    );
    const total = Number(r1.rows[0]?.cnt ?? 0);
    if (total + incomingCount > quota.max_records) {
      this.recordCountCache.delete(orgId);
      throw new CrmDomainError(
        429,
        'QUOTA_EXCEEDED',
        `Organization record quota exceeded (${total + incomingCount}/${quota.max_records})`,
        { current: total, incoming: incomingCount, limit: quota.max_records },
      );
    }
    if (this.recordCountCache.size >= QUOTA_CACHE_MAX_ORGS) {
      const oldest = this.recordCountCache.keys().next().value;
      if (oldest !== undefined) this.recordCountCache.delete(oldest);
    }
    this.recordCountCache.set(orgId, {
      count: total + incomingCount,
      expiresAt: now + RECORD_COUNT_CACHE_TTL_MS,
    });
  }

  async assertMailboxQuotaAvailable(orgId: string): Promise<void> {
    const quota = await this.getOrgQuotas(orgId);
    const r = await withOrgReadQuery<{ cnt: string }>(
      this.pool,
      orgId,
      `SELECT COUNT(*)::text AS cnt FROM public.crm_mailboxes`,
    );
    const count = Number(r.rows[0]?.cnt ?? 0);
    if (count >= quota.max_mailboxes) {
      throw new CrmDomainError(
        429,
        'MAILBOX_QUOTA_EXCEEDED',
        `Organization mailbox quota exceeded (${count}/${quota.max_mailboxes})`,
      );
    }
  }

  async exportAuditJsonl(orgId: string, opts: { since?: string; limit?: number } = {}): Promise<string> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      orgId,
      `SELECT id, org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id,
              ledger_receipt_id, field_changes_json, occurred_at
       FROM public.crm_audit_events
       WHERE ($1::timestamptz IS NULL OR occurred_at >= $1::timestamptz)
       ORDER BY occurred_at DESC, id DESC
       LIMIT $2`,
      [opts.since ?? null, Math.min(opts.limit ?? 2000, 10000)],
    );
    return res.rows.map((r) => JSON.stringify(r)).join('\n');
  }

  // =========================================================================
  // ONE-CLICK SALESFORCE / HUBSPOT / FOLK CRM MIGRATION IMPORTER (BULK UNNEST)
  // =========================================================================

  async executeIncumbentMigration(
    ctx: ActorContext,
    input: ExecuteIncumbentMigrationInput,
  ): Promise<ExecuteIncumbentMigrationResult> {
    const explicitPipelineSlug = input.defaultPipelineSlug?.trim() || undefined;
    const dryRun = Boolean(input.dryRun);
    const confirmAmbiguous = Boolean(input.confirmAmbiguousMatches);
    const importBatchId = `mig_${randomUUID()}`;
    const migCtx: ActorContext = { ...ctx, sourceKind: 'bulk' };

    const out = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      let resolvedPipelineSlug = explicitPipelineSlug;
      const activePipelines: PipelineRef[] = [];
      const stagesByPipeline = new Map<string, PipelineStageRef[]>();
      const preParseWarnings: string[] = [];

      if (input.dealsCsv?.trim()) {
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
          const matchedDefault = resolveImportedPipelineSlug(
            resolvedPipelineSlug,
            activePipelines,
            stagesByPipeline,
          );
          if (matchedDefault.slug) {
            resolvedPipelineSlug = matchedDefault.slug;
          } else {
            preParseWarnings.push(
              `${input.source}: unknown default pipeline "${resolvedPipelineSlug}" (falling back to active default pipeline "${activeDefaultPipelineSlug}")`,
            );
            resolvedPipelineSlug = activeDefaultPipelineSlug;
          }
        }
      }

      const defaultStages = resolvedPipelineSlug ? (stagesByPipeline.get(resolvedPipelineSlug) ?? []) : [];
      let bundle: ReturnType<typeof parseIncumbentCrmExport>;
      try {
        bundle = parseIncumbentCrmExport(
          input.source,
          {
            companiesCsv: input.companiesCsv,
            peopleCsv: input.peopleCsv,
            dealsCsv: input.dealsCsv,
          },
          {
            defaultPipelineSlug: resolvedPipelineSlug,
            validPipelines: activePipelines,
            validStages: defaultStages,
            validStagesByPipeline: stagesByPipeline,
            numberFormat: input.numberFormat,
            dateFormat: input.dateFormat,
            stageMap: input.stageMap,
            confirmAmbiguousMatches: confirmAmbiguous,
            deferUnqualifiedMoneyPrecision: true,
          },
        );
      } catch (err) {
        if (err instanceof CsvMalformedError) {
          throw new CrmDomainError(422, 'MALFORMED_CSV', err.message, err.details);
        }
        throw err;
      }

      const warnings = [...preParseWarnings, ...bundle.warnings];
      const conflicts: MigrationConflict[] = [...bundle.conflicts];
      const totalDealAmountByCurrency: Record<string, number> = {};
      const wonRevenueByQuarterRaw: Record<string, Record<string, number>> = {};
      let unattributedWonCents = 0;
      const recordWonRevenue = (
        status: 'open' | 'won' | 'lost',
        effectiveDate: string | null,
        currency: string,
        amountCents: number,
      ) => {
        if (status !== 'won') return;
        const quarter = effectiveDate ? toFiscalQuarter(effectiveDate) : null;
        if (quarter) {
          wonRevenueByQuarterRaw[quarter] ??= {};
          wonRevenueByQuarterRaw[quarter]![currency] =
            (wonRevenueByQuarterRaw[quarter]![currency] ?? 0) + amountCents;
        } else {
          wonRevenueByQuarterRaw.unattributed ??= {};
          wonRevenueByQuarterRaw.unattributed[currency] =
            (wonRevenueByQuarterRaw.unattributed[currency] ?? 0) + amountCents;
          unattributedWonCents += amountCents;
        }
      };
      const stageDistributionMap = new Map<string, MigrationStageDistributionEntry>();
      const recordStageDistribution = (entry: {
        sourceStage?: string;
        pipelineSlug: string;
        stageSlug: string | null;
        status: 'open' | 'won' | 'lost' | 'unmapped';
        requiresMapping?: boolean;
        currency: string;
        amountCents: number;
      }) => {
        const src = entry.sourceStage?.trim() || '(omitted)';
        const requiresMapping = Boolean(entry.requiresMapping || entry.stageSlug === null);
        const key = `${src}::${entry.pipelineSlug}::${entry.stageSlug ?? '__unmapped__'}::${entry.status}`;
        let bucket = stageDistributionMap.get(key);
        if (!bucket) {
          bucket = {
            source_stage: src,
            destination_pipeline: entry.pipelineSlug,
            destination_stage: entry.stageSlug,
            destination_status: entry.status,
            status: entry.status,
            requires_mapping: requiresMapping,
            deal_count: 0,
            amount_by_currency: {},
          };
          stageDistributionMap.set(key, bucket);
        }
        bucket.deal_count += 1;
        bucket.amount_by_currency[entry.currency] =
          (bucket.amount_by_currency[entry.currency] ?? 0) + entry.amountCents;
      };

      for (const c of bundle.conflicts) {
        if (c.object === 'deal' && (c.reason === 'unmapped_stage' || c.reason === 'ambiguous_stage')) {
          recordStageDistribution({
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

      // Enforce apply-time record quota against net NEW inserts (never rejecting update-only batches).
      const quotaPolicy = !dryRun ? await this.getOrgQuotas(ctx.orgId) : null;
      const initialActiveRecords = !dryRun ? await this.countActiveRecordsTx(client) : 0;
      let netInsertedRecords = 0;
      const assertNetNewQuota = (pendingNewInserts: number): void => {
        if (dryRun || !quotaPolicy || pendingNewInserts <= 0) return;
        const current = initialActiveRecords + netInsertedRecords;
        if (current + pendingNewInserts > quotaPolicy.max_records) {
          throw new CrmDomainError(
            429,
            'QUOTA_EXCEEDED',
            `Organization record quota exceeded (${current + pendingNewInserts}/${quotaPolicy.max_records})`,
            { current, incoming: pendingNewInserts, limit: quotaPolicy.max_records },
          );
        }
      };

      const pendingRecordLinks = new Map<
        string,
        {
          relationSlug: string;
          sourceObjectSlug: 'person' | 'deal';
          sourceRecordId: string;
          targetObjectSlug: 'company' | 'person';
          targetRecordId: string;
          role: string;
          metadata: Record<string, unknown>;
        }
      >();
      const queueSecondaryLink = (link: {
        relationSlug: string;
        sourceObjectSlug: 'person' | 'deal';
        sourceRecordId: string;
        targetObjectSlug: 'company' | 'person';
        targetRecordId: string;
        role: string;
        metadata: Record<string, unknown>;
      }): void => {
        const key = `${link.relationSlug}:${link.sourceRecordId}:${link.targetRecordId}`;
        if (!pendingRecordLinks.has(key)) {
          pendingRecordLinks.set(key, link);
        }
      };

      const companyIdByDomain = new Map<string, string>();
      const companyIdByName = new Map<string, string>();
      const companyIdByExtId = new Map<string, string>();
      const dryCompanyKeyByDomain = new Map<string, string>();
      const dryCompanyKeyByName = new Map<string, string>();
      const dryCompanyKeyByExtId = new Map<string, string>();
      const personIdByEmail = new Map<string, string>();
      const personIdByExtId = new Map<string, string>();
      const dryPersonKeyByEmail = new Map<string, string>();
      const dryPersonKeyByExtId = new Map<string, string>();
      const auditObjSlugs: string[] = [];
      const auditRecIds: string[] = [];
      const auditActions: string[] = [];
      const auditChanges: string[] = [];
      const extRefKey = `${input.source}_id`;

      const asStringList = (val: unknown): string[] =>
        Array.isArray(val)
          ? val
              .map((v) => (typeof v === 'string' ? v.trim() : ''))
              .filter(Boolean)
          : [];

      const mergeObj = (a: unknown, b: unknown): Record<string, unknown> => ({
        ...(a && typeof a === 'object' && !Array.isArray(a) ? (a as Record<string, unknown>) : {}),
        ...(b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {}),
      });

      const withExternalRefsInCustomFields = (
        customFieldsRaw: unknown,
        externalRefsRaw: unknown,
      ): Record<string, unknown> => {
        const cf = mergeObj(customFieldsRaw, undefined);
        const refs = mergeObj(externalRefsRaw, undefined);
        if (Object.keys(refs).length > 0) {
          cf.external_refs = mergeObj(cf.external_refs, refs);
        }
        return cf;
      };

      const mergePresentFields = (a: unknown, b: unknown): Set<string> => {
        const out = new Set<string>();
        if (Array.isArray(a)) for (const k of a) if (typeof k === 'string') out.add(k);
        if (Array.isArray(b)) for (const k of b) if (typeof k === 'string') out.add(k);
        return out;
      };

      const collectExternalIds = (
        refs: Record<string, unknown> | null | undefined,
        primaryExtId: string | null,
      ): string[] => {
        const ids: string[] = [];
        if (primaryExtId) ids.push(primaryExtId);
        if (refs && typeof refs === 'object' && !Array.isArray(refs)) {
          for (const [k, v] of Object.entries(refs)) {
            if (k === extRefKey) continue;
            if (typeof v === 'string' && v.trim()) ids.push(`${k}:${v.trim()}`);
            else if (typeof v === 'number' && Number.isFinite(v)) ids.push(`${k}:${String(v)}`);
          }
        }
        return ids;
      };

      const hasAnyExternalId = (
        refs: Record<string, unknown> | null | undefined,
        primaryExtId: string | null,
      ): boolean => collectExternalIds(refs, primaryExtId).length > 0;

      // =====================================================================
      // 1. COMPANIES (Authoritative external IDs BEFORE domain/name matching)
      // =====================================================================
      interface DeferredMoneyError {
        reason: 'currency_conflict' | 'invalid_amount';
        message: string;
        amount?: string;
        rawAmount?: string;
      }

      interface PreparedCompany {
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

      const mergeCompany = (prev: PreparedCompany, next: PreparedCompany): PreparedCompany => ({
        name: next.name ?? prev.name,
        domain_norm: next.domain_norm ?? prev.domain_norm,
        industry: next.industry ?? prev.industry,
        arr_cents: next.has_arr ? next.arr_cents : prev.arr_cents,
        has_arr: prev.has_arr || next.has_arr,
        currency: next.currency ?? prev.currency,
        currency_explicit: prev.currency_explicit || next.currency_explicit,
        raw_arr_text: next.has_arr ? next.raw_arr_text : prev.raw_arr_text,
        arr_is_minor_units: next.has_arr ? next.arr_is_minor_units : prev.arr_is_minor_units,
        raw_annual_revenue_text: next.raw_annual_revenue_text ?? prev.raw_annual_revenue_text,
        raw_estimated_arr_text: next.raw_estimated_arr_text ?? prev.raw_estimated_arr_text,
        arr_deferred_error: next.has_arr ? next.arr_deferred_error : prev.arr_deferred_error,
        annual_revenue_deferred_error:
          next.raw_annual_revenue_text !== null ? next.annual_revenue_deferred_error : prev.annual_revenue_deferred_error,
        estimated_arr_deferred_error:
          next.raw_estimated_arr_text !== null ? next.estimated_arr_deferred_error : prev.estimated_arr_deferred_error,
        lifecycle_stage: next.lifecycle_stage ?? prev.lifecycle_stage,
        owner_id: next.owner_id ?? prev.owner_id,
        ext_id: next.ext_id ?? prev.ext_id,
        external_refs: mergeObj(prev.external_refs, next.external_refs),
        custom_fields: mergeObj(prev.custom_fields, next.custom_fields),
      });

      const dedupedCompanies = new Map<string, PreparedCompany>();
      for (const c of bundle.companies) {
        const normDom = normalizeDomain(c.domain_norm);
        const refs = mergeObj(c.external_refs, undefined);
        const extId = typeof refs[extRefKey] === 'string' && refs[extRefKey].trim() ? refs[extRefKey].trim() : null;
        const rawName = typeof c.name === 'string' && c.name.trim() ? c.name.trim() : null;
        const rawCurrencyStr = typeof c.currency === 'string' ? c.currency.trim().toUpperCase() : '';
        if (rawCurrencyStr && !isValidIsoCurrency(rawCurrencyStr)) {
          conflicts.push({
            object: 'company',
            reason: 'invalid_currency',
            incoming_name: rawName ?? undefined,
            incoming_domain: normDom ?? undefined,
            incoming_external_id: extId,
            incoming_currency: rawCurrencyStr,
            matched_ids: [],
            existing_external_ids: [],
            action: 'skipped',
          });
          warnings.push(
            `${input.source}: quarantined company "${rawName ?? normDom ?? extId ?? 'unknown'}" with invalid currency "${rawCurrencyStr}" (skipped; not coerced to USD)`,
          );
          continue;
        }
        const presentCo = mergePresentFields(c.present_fields, undefined);
        const arrDeferred =
          c.arr_deferred_error && typeof c.arr_deferred_error === 'object'
            ? (c.arr_deferred_error as DeferredMoneyError)
            : null;
        const annualDeferred =
          c.annual_revenue_deferred_error && typeof c.annual_revenue_deferred_error === 'object'
            ? (c.annual_revenue_deferred_error as DeferredMoneyError)
            : null;
        const estDeferred =
          c.estimated_arr_deferred_error && typeof c.estimated_arr_deferred_error === 'object'
            ? (c.estimated_arr_deferred_error as DeferredMoneyError)
            : null;
        const hasArr =
          presentCo.has('arr_cents') ||
          (c.arr_cents !== undefined && c.arr_cents !== null) ||
          arrDeferred !== null;
        const companyCustomFields = mergeObj(c.custom_fields, undefined);
        if (typeof c.employee_count === 'number' && Number.isFinite(c.employee_count)) {
          companyCustomFields.employee_count = c.employee_count;
        }
        if (typeof c.city === 'string' && c.city.trim()) {
          companyCustomFields.city = c.city.trim();
        }
        if (typeof c.state === 'string' && c.state.trim()) {
          companyCustomFields.state = c.state.trim();
        }
        if (typeof c.country === 'string' && c.country.trim()) {
          companyCustomFields.country = c.country.trim();
        }
        if (typeof c.source_owner_id === 'string' && c.source_owner_id.trim()) {
          companyCustomFields.source_owner_id = c.source_owner_id.trim();
        }
        const item: PreparedCompany = {
          name: rawName,
          domain_norm: normDom,
          industry: typeof c.industry === 'string' && c.industry.trim() ? c.industry.trim() : null,
          arr_cents: c.arr_cents !== undefined && c.arr_cents !== null ? Number(c.arr_cents) : null,
          has_arr: hasArr,
          currency: rawCurrencyStr || null,
          currency_explicit: typeof c.currency_explicit === 'boolean' ? c.currency_explicit : rawCurrencyStr !== '',
          raw_arr_text: typeof c.raw_arr_text === 'string' ? c.raw_arr_text : null,
          arr_is_minor_units: Boolean(c.arr_is_minor_units),
          raw_annual_revenue_text: typeof c.raw_annual_revenue_text === 'string' ? c.raw_annual_revenue_text : null,
          raw_estimated_arr_text: typeof c.raw_estimated_arr_text === 'string' ? c.raw_estimated_arr_text : null,
          arr_deferred_error: arrDeferred,
          annual_revenue_deferred_error: annualDeferred,
          estimated_arr_deferred_error: estDeferred,
          lifecycle_stage: typeof c.lifecycle_stage === 'string' && c.lifecycle_stage.trim() ? c.lifecycle_stage.trim() : null,
          owner_id: typeof c.owner_id === 'string' && c.owner_id.trim() ? c.owner_id.trim() : null,
          ext_id: extId,
          external_refs: refs,
          custom_fields: companyCustomFields,
        };
        // Key by authoritative ext_id FIRST so two distinct external IDs sharing a domain never silently collapse
        const dedupeKey = extId
          ? `ext:${extId}`
          : normDom
            ? `dom:${normDom}`
            : `name:${(rawName ?? '').toLowerCase()}`;
        const prev = dedupedCompanies.get(dedupeKey);
        dedupedCompanies.set(dedupeKey, prev ? mergeCompany(prev, item) : item);
      }

      const preparedCompanies = [...dedupedCompanies.values()];
      let companiesCreated = 0;
      let companiesUpdated = 0;

      if (preparedCompanies.length > 0) {
        const lookupDomains = [...new Set(preparedCompanies.map((c) => c.domain_norm).filter((v): v is string => Boolean(v)))];
        const lookupExtIds = [...new Set(preparedCompanies.map((c) => c.ext_id).filter((v): v is string => Boolean(v)))];
        const lookupNames = [...new Set(preparedCompanies.map((c) => c.name?.toLowerCase()).filter((v): v is string => Boolean(v)))];

        interface ExistingCompanyRow {
          id: string;
          name: string;
          domain_norm: string | null;
          industry: string | null;
          arr_cents: string | null;
          currency: string;
          lifecycle_stage: string;
          ext_id: string | null;
          external_refs: Record<string, unknown> | null;
        }
        const existingCosRes = await client.query<ExistingCompanyRow>(
          `SELECT id, name, domain_norm, industry, arr_cents::text, currency, lifecycle_stage,
                  external_refs->>$1 AS ext_id,
                  CASE
                    WHEN jsonb_typeof(external_refs) = 'object' AND external_refs <> '{}'::jsonb
                    THEN external_refs
                    ELSE NULL
                  END AS external_refs
           FROM public.crm_companies
           WHERE archived_at IS NULL
             AND (
               (cardinality($2::text[]) > 0 AND domain_norm = ANY($2::text[]))
               OR (cardinality($3::text[]) > 0 AND external_refs->>$1 = ANY($3::text[]))
               OR (cardinality($4::text[]) > 0 AND lower(name) = ANY($4::text[]))
             )
           ORDER BY created_at ASC`,
          [extRefKey, lookupDomains, lookupExtIds, lookupNames],
        );

        const existingByDomain = new Map<string, ExistingCompanyRow>();
        const existingByExtId = new Map<string, ExistingCompanyRow[]>();
        const existingByLowerName = new Map<string, ExistingCompanyRow[]>();
        for (const row of existingCosRes.rows) {
          if (row.domain_norm && !existingByDomain.has(row.domain_norm.toLowerCase())) {
            existingByDomain.set(row.domain_norm.toLowerCase(), row);
          }
          if (row.ext_id) {
            const list = existingByExtId.get(row.ext_id) ?? [];
            list.push(row);
            existingByExtId.set(row.ext_id, list);
            if (!companyIdByExtId.has(row.ext_id)) companyIdByExtId.set(row.ext_id, row.id);
          }
          const lower = row.name.toLowerCase();
          const nameList = existingByLowerName.get(lower) ?? [];
          nameList.push(row);
          existingByLowerName.set(lower, nameList);
        }

        // Detect intra-batch domain collisions across distinct external IDs BEFORE staging writes
        const batchDomainGroups = new Map<string, Array<{ idx: number; item: PreparedCompany }>>();
        preparedCompanies.forEach((item, idx) => {
          if (!item.domain_norm) return;
          const list = batchDomainGroups.get(item.domain_norm) ?? [];
          list.push({ idx, item });
          batchDomainGroups.set(item.domain_norm, list);
        });

        const skippedBatchCoIndices = new Set<number>();
        for (const [dom, group] of batchDomainGroups.entries()) {
          if (group.length <= 1) continue;
          const distinctExtIds = [...new Set(group.map((g) => g.item.ext_id).filter((v): v is string => Boolean(v)))];
          if (distinctExtIds.length > 1) {
            const existingDomOwner = existingByDomain.get(dom);
            const ownerEntry = existingDomOwner?.ext_id
              ? group.find((g) => g.item.ext_id === existingDomOwner.ext_id)
              : undefined;
            if (!ownerEntry) {
              for (const g of group) skippedBatchCoIndices.add(g.idx);
              conflicts.push({
                object: 'company',
                reason: 'identity_conflict',
                incoming_name: group.map((g) => g.item.name).filter(Boolean).join(' / ') || undefined,
                incoming_domain: dom,
                incoming_external_id: distinctExtIds.join(', '),
                matched_ids: existingDomOwner ? [existingDomOwner.id] : [],
                existing_external_ids: distinctExtIds,
                action: 'skipped',
              });
              warnings.push(
                `${input.source}: identity conflict — multiple distinct external IDs (${distinctExtIds.join(', ')}) share domain "${dom}" in the same import batch (skipped)`,
              );
            }
          } else if (distinctExtIds.length === 1 && group.length > 1) {
            // One keyed row + one unkeyed row sharing a domain in the same batch
            const keyed = group.find((g) => Boolean(g.item.ext_id))!;
            for (const g of group) {
              if (g.idx === keyed.idx) continue;
              if (confirmAmbiguous) {
                keyed.item = mergeCompany(g.item, keyed.item);
                preparedCompanies[keyed.idx] = keyed.item;
                skippedBatchCoIndices.add(g.idx);
              } else {
                skippedBatchCoIndices.add(g.idx);
                conflicts.push({
                  object: 'company',
                  reason: 'existing_has_external_id',
                  incoming_name: g.item.name ?? undefined,
                  incoming_domain: dom,
                  matched_ids: [],
                  existing_external_ids: [keyed.item.ext_id!],
                  action: 'skipped',
                });
                warnings.push(
                  `${input.source}: unkeyed company row "${g.item.name ?? dom}" shares domain "${dom}" with keyed row "${keyed.item.ext_id}" in the same batch (skipped)`,
                );
              }
            }
          }
        }

        const coUpdatesById = new Map<string, { existing: ExistingCompanyRow; company: PreparedCompany }>();
        const coInserts: PreparedCompany[] = [];
        const claimedDomainTargets = new Map<string, string>();

        const stageCoUpdate = (existing: ExistingCompanyRow, company: PreparedCompany) => {
          const prev = coUpdatesById.get(existing.id);
          const merged = !prev
            ? company
            : prev.company.ext_id && !company.ext_id
              ? mergeCompany(company, prev.company)
              : mergeCompany(prev.company, company);
          coUpdatesById.set(existing.id, {
            existing,
            company: merged,
          });
          const effectiveDomain = merged.domain_norm ?? existing.domain_norm;
          if (effectiveDomain) {
            claimedDomainTargets.set(effectiveDomain.toLowerCase(), existing.id);
            companyIdByDomain.set(effectiveDomain.toLowerCase(), existing.id);
          }
          companyIdByName.set(existing.name.toLowerCase(), existing.id);
          if (merged.name) companyIdByName.set(merged.name.toLowerCase(), existing.id);
          if (existing.ext_id) companyIdByExtId.set(existing.ext_id, existing.id);
          if (merged.ext_id) companyIdByExtId.set(merged.ext_id, existing.id);
        };

        const companyMovedOffDomain = (row: ExistingCompanyRow): boolean => {
          const staged = coUpdatesById.get(row.id);
          if (!staged) return false;
          const oldDom = row.domain_norm?.toLowerCase() ?? null;
          const nextDom = staged.company.domain_norm?.toLowerCase() ?? oldDom;
          return Boolean(oldDom && nextDom && nextDom !== oldDom);
        };

        const findCompanyDomainCollision = (target: ExistingCompanyRow, incomingDomain: string | null) => {
          if (!incomingDomain) return null;
          const domOwner = existingByDomain.get(incomingDomain);
          const claimedBy = claimedDomainTargets.get(incomingDomain);
          if ((domOwner && domOwner.id !== target.id) || (claimedBy && claimedBy !== target.id)) {
            return {
              domOwner: domOwner && domOwner.id !== target.id ? domOwner : undefined,
              claimedBy: claimedBy && claimedBy !== target.id ? claimedBy : undefined,
            };
          }
          return null;
        };

        // Process existing-keyed rows first, then new-keyed rows, then unkeyed rows so same-batch
        // domain moves via authoritative external ID are visible before resolving freed domains.
        const orderedCoIndices: number[] = [];
        for (let idx = 0; idx < preparedCompanies.length; idx++) {
          if (skippedBatchCoIndices.has(idx)) continue;
          const item = preparedCompanies[idx]!;
          if (item.ext_id && (existingByExtId.get(item.ext_id)?.length ?? 0) > 0) orderedCoIndices.push(idx);
        }
        for (let idx = 0; idx < preparedCompanies.length; idx++) {
          if (skippedBatchCoIndices.has(idx)) continue;
          const item = preparedCompanies[idx]!;
          if (item.ext_id && (existingByExtId.get(item.ext_id)?.length ?? 0) === 0) orderedCoIndices.push(idx);
        }
        for (let idx = 0; idx < preparedCompanies.length; idx++) {
          if (skippedBatchCoIndices.has(idx)) continue;
          const item = preparedCompanies[idx]!;
          if (!item.ext_id) orderedCoIndices.push(idx);
        }

        for (const idx of orderedCoIndices) {
          const c = preparedCompanies[idx]!;

          // 1. Authoritative external ID matching ALWAYS runs BEFORE domain/name matching
          if (c.ext_id) {
            const extMatches = existingByExtId.get(c.ext_id) ?? [];
            if (extMatches.length === 1) {
              const existing = extMatches[0]!;
              const collision = findCompanyDomainCollision(existing, c.domain_norm);
              if (collision) {
                conflicts.push({
                  object: 'company',
                  reason: 'identity_conflict',
                  incoming_name: c.name ?? undefined,
                  incoming_domain: c.domain_norm ?? undefined,
                  incoming_external_id: c.ext_id,
                  matched_ids: [existing.id, ...(collision.domOwner ? [collision.domOwner.id] : [])],
                  existing_external_ids: [
                    ...collectExternalIds(existing.external_refs, existing.ext_id),
                    ...(collision.domOwner ? collectExternalIds(collision.domOwner.external_refs, collision.domOwner.ext_id) : []),
                  ],
                  action: 'skipped',
                });
                warnings.push(
                  `${input.source}: identity conflict — company external ID "${c.ext_id}" cannot update domain to "${c.domain_norm}" because another company already owns that domain (skipped)`,
                );
                continue;
              }
              stageCoUpdate(existing, c);
              continue;
            }
            if (extMatches.length > 1) {
              if (!confirmAmbiguous) {
                conflicts.push({
                  object: 'company',
                  reason: 'multiple_external_id_matches',
                  incoming_name: c.name ?? undefined,
                  incoming_domain: c.domain_norm ?? undefined,
                  incoming_external_id: c.ext_id,
                  matched_ids: extMatches.map((r) => r.id),
                  existing_external_ids: extMatches.map((r) => r.ext_id).filter((v): v is string => Boolean(v)),
                  action: 'skipped',
                });
                warnings.push(
                  `${input.source}: company external ID "${c.ext_id}" matched ${extMatches.length} existing companies (skipped)`,
                );
                continue;
              }
              const target = extMatches[0]!;
              const collision = findCompanyDomainCollision(target, c.domain_norm);
              if (collision) {
                conflicts.push({
                  object: 'company',
                  reason: 'identity_conflict',
                  incoming_name: c.name ?? undefined,
                  incoming_domain: c.domain_norm ?? undefined,
                  incoming_external_id: c.ext_id,
                  matched_ids: [
                    ...new Set([
                      ...extMatches.map((r) => r.id),
                      ...(collision.domOwner ? [collision.domOwner.id] : []),
                    ]),
                  ],
                  existing_external_ids: [
                    ...new Set([
                      ...extMatches.flatMap((r) => collectExternalIds(r.external_refs, r.ext_id)),
                      ...(collision.domOwner
                        ? collectExternalIds(collision.domOwner.external_refs, collision.domOwner.ext_id)
                        : []),
                    ]),
                  ],
                  action: 'skipped',
                });
                warnings.push(
                  `${input.source}: identity conflict — company external ID "${c.ext_id}" matched ${extMatches.length} existing companies and cannot update target company to domain "${c.domain_norm}" because another company already owns or claimed that domain (skipped)`,
                );
                continue;
              }
              conflicts.push({
                object: 'company',
                reason: 'multiple_external_id_matches',
                incoming_name: c.name ?? undefined,
                incoming_domain: c.domain_norm ?? undefined,
                incoming_external_id: c.ext_id,
                matched_ids: extMatches.map((r) => r.id),
                existing_external_ids: extMatches.map((r) => r.ext_id).filter((v): v is string => Boolean(v)),
                action: 'updated_confirmed',
              });
              warnings.push(
                `${input.source}: company external ID "${c.ext_id}" matched ${extMatches.length} existing companies (updated_confirmed)`,
              );
              stageCoUpdate(target, c);
              continue;
            }

            // Incoming ext_id does NOT match any existing ext_id in PostgreSQL
            if (c.domain_norm) {
              const rawByDom = existingByDomain.get(c.domain_norm);
              const byDom = rawByDom && !companyMovedOffDomain(rawByDom) ? rawByDom : undefined;
              if (byDom) {
                if (byDom.ext_id && byDom.ext_id !== c.ext_id) {
                  // NEVER silently overwrite ID 1 with ID 2
                  conflicts.push({
                    object: 'company',
                    reason: 'identity_conflict',
                    incoming_name: c.name ?? undefined,
                    incoming_domain: c.domain_norm,
                    incoming_external_id: c.ext_id,
                    matched_ids: [byDom.id],
                    existing_external_ids: collectExternalIds(byDom.external_refs, byDom.ext_id),
                    action: 'skipped',
                  });
                  warnings.push(
                    `${input.source}: identity conflict — incoming company external ID "${c.ext_id}" collides with existing company "${byDom.name}" (external ID "${byDom.ext_id}") on domain "${c.domain_norm}" (skipped)`,
                  );
                  continue;
                }
                if (hasAnyExternalId(byDom.external_refs, byDom.ext_id)) {
                  const collision = confirmAmbiguous ? findCompanyDomainCollision(byDom, c.domain_norm) : null;
                  const action = confirmAmbiguous && !collision ? 'updated_confirmed' : 'skipped';
                  conflicts.push({
                    object: 'company',
                    reason: 'identity_conflict',
                    incoming_name: c.name ?? undefined,
                    incoming_domain: c.domain_norm,
                    incoming_external_id: c.ext_id,
                    matched_ids: [byDom.id],
                    existing_external_ids: collectExternalIds(byDom.external_refs, byDom.ext_id),
                    action,
                  });
                  warnings.push(
                    `${input.source}: identity conflict — incoming company external ID "${c.ext_id}" collides with existing externally-keyed company "${byDom.name}" on domain "${c.domain_norm}" (${action})`,
                  );
                  if (action === 'updated_confirmed') stageCoUpdate(byDom, c);
                  continue;
                }
                const collision = findCompanyDomainCollision(byDom, c.domain_norm);
                if (collision) {
                  conflicts.push({
                    object: 'company',
                    reason: 'identity_conflict',
                    incoming_name: c.name ?? undefined,
                    incoming_domain: c.domain_norm,
                    incoming_external_id: c.ext_id,
                    matched_ids: [byDom.id],
                    existing_external_ids: [c.ext_id],
                    action: 'skipped',
                  });
                  warnings.push(
                    `${input.source}: identity conflict — domain "${c.domain_norm}" already claimed in this batch for external ID "${c.ext_id}" (skipped)`,
                  );
                  continue;
                }
                // Existing company has no external_refs yet: adopt and attach ext_id
                stageCoUpdate(byDom, c);
                continue;
              }
              if (claimedDomainTargets.has(c.domain_norm)) {
                conflicts.push({
                  object: 'company',
                  reason: 'identity_conflict',
                  incoming_name: c.name ?? undefined,
                  incoming_domain: c.domain_norm,
                  incoming_external_id: c.ext_id,
                  matched_ids: [],
                  existing_external_ids: [c.ext_id],
                  action: 'skipped',
                });
                warnings.push(
                  `${input.source}: identity conflict — domain "${c.domain_norm}" already claimed in this batch for external ID "${c.ext_id}" (skipped)`,
                );
                continue;
              }
              claimedDomainTargets.set(c.domain_norm, `insert:${c.ext_id}`);
              coInserts.push(c);
              continue;
            }

            if (c.name) {
              coInserts.push(c);
            } else {
              warnings.push(`${input.source}: skipped company row with external ID "${c.ext_id}" (no existing match and no name/domain)`);
            }
            continue;
          }

          // 2. Unkeyed incoming company (no ext_id): match by domain, else by unkeyed lowercase name
          if (c.domain_norm) {
            const rawByDom = existingByDomain.get(c.domain_norm);
            const byDom = rawByDom && !companyMovedOffDomain(rawByDom) ? rawByDom : undefined;
            if (byDom) {
              const stagedByKey = coUpdatesById.get(byDom.id);
              if (stagedByKey?.company.ext_id) {
                const action = confirmAmbiguous ? 'updated_confirmed' : 'skipped';
                conflicts.push({
                  object: 'company',
                  reason: 'existing_has_external_id',
                  incoming_name: c.name ?? undefined,
                  incoming_domain: c.domain_norm,
                  matched_ids: [byDom.id],
                  existing_external_ids: collectExternalIds(byDom.external_refs, stagedByKey.company.ext_id),
                  action,
                });
                warnings.push(
                  `${input.source}: unkeyed company row "${c.name ?? c.domain_norm}" matched externally-keyed company "${stagedByKey.company.ext_id}" updated in the same batch (${action})`,
                );
                if (confirmAmbiguous) stageCoUpdate(byDom, c);
                continue;
              }
              stageCoUpdate(byDom, c);
              continue;
            }
            if (claimedDomainTargets.has(c.domain_norm)) {
              conflicts.push({
                object: 'company',
                reason: 'identity_conflict',
                incoming_name: c.name ?? undefined,
                incoming_domain: c.domain_norm,
                matched_ids: [],
                existing_external_ids: [],
                action: 'skipped',
              });
              warnings.push(
                `${input.source}: identity conflict — unkeyed company row "${c.name ?? c.domain_norm}" collides with domain "${c.domain_norm}" already claimed in this batch (skipped)`,
              );
              continue;
            }
            claimedDomainTargets.set(c.domain_norm, `insert:dom:${c.domain_norm}`);
            coInserts.push(c);
            continue;
          }

          const lowerName = (c.name ?? '').toLowerCase();
          const candidates = lowerName ? (existingByLowerName.get(lowerName) ?? []) : [];
          if (candidates.length === 0) {
            if (c.name) coInserts.push(c);
          } else if (candidates.length === 1 && !hasAnyExternalId(candidates[0]!.external_refs, candidates[0]!.ext_id)) {
            stageCoUpdate(candidates[0]!, c);
          } else {
            const reason = candidates.length > 1 ? 'multiple_name_matches' : 'existing_has_external_id';
            const action = confirmAmbiguous ? 'updated_confirmed' : 'skipped';
            conflicts.push({
              object: 'company',
              reason,
              incoming_name: c.name ?? undefined,
              matched_ids: candidates.map((r) => r.id),
              existing_external_ids: candidates.flatMap((r) => collectExternalIds(r.external_refs, r.ext_id)),
              action,
            });
            warnings.push(
              `${input.source}: ambiguous unkeyed company match for "${c.name ?? ''}" (${reason}; ${action})`,
            );
            if (confirmAmbiguous) stageCoUpdate(candidates[0]!, c);
          }
        }

        const coUpdates: Array<{ existing: ExistingCompanyRow; company: PreparedCompany }> = [];
        for (const { existing, company } of coUpdatesById.values()) {
          const companyLabel = company.name ?? existing.name;
          const existingArrNum = existing.arr_cents !== null ? Number(existing.arr_cents) : 0;
          // Reject currency-only update when persisted company has non-zero ARR to prevent silent minor-unit reinterpretation.
          if (
            !company.has_arr &&
            company.currency &&
            company.currency !== existing.currency &&
            existingArrNum > 0
          ) {
            const msg = `${input.source}: quarantined company "${companyLabel}" — changing currency from ${existing.currency} to ${company.currency} requires an explicit ARR amount (existing arr_cents=${existingArrNum})`;
            warnings.push(msg);
            conflicts.push({
              object: 'company',
              reason: 'CURRENCY_CHANGE_REQUIRES_AMOUNT',
              incoming_name: companyLabel,
              incoming_domain: company.domain_norm ?? existing.domain_norm ?? undefined,
              incoming_external_id: company.ext_id,
              incoming_currency: company.currency,
              message: msg,
              matched_ids: [existing.id],
              existing_external_ids: collectExternalIds(existing.external_refs, existing.ext_id),
              action: 'skipped',
            });
            continue;
          }

          let resolvedArrCents = company.arr_cents;
          let nextCustomFields = { ...company.custom_fields };
          let moneyError: { reason: 'currency_conflict' | 'invalid_amount'; message: string; amount?: string } | null = null;
          const targetCcy = company.currency ?? existing.currency;

          if (company.has_arr && company.raw_arr_text !== null) {
            const reparsed = parseCanonicalMoney({
              rawAmount: company.raw_arr_text,
              rawCurrency: targetCcy,
              numberFormat: input.numberFormat,
              alreadyMinorUnits: company.arr_is_minor_units,
            });
            if (!reparsed.ok || reparsed.minorUnits === undefined) {
              moneyError = {
                reason: reparsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
                message: `${input.source}: company "${companyLabel}" (arr): ${reparsed.error ?? reparsed.warning ?? 'invalid monetary value'}`,
                amount: company.raw_arr_text,
              };
            } else {
              resolvedArrCents = reparsed.minorUnits;
            }
          } else if (company.arr_deferred_error) {
            moneyError = {
              reason: company.arr_deferred_error.reason,
              message: company.arr_deferred_error.message,
              amount: company.arr_deferred_error.amount ?? company.arr_deferred_error.rawAmount,
            };
          }

          if (!moneyError && company.raw_annual_revenue_text !== null) {
            const reparsed = parseCanonicalMoney({
              rawAmount: company.raw_annual_revenue_text,
              rawCurrency: targetCcy,
              numberFormat: input.numberFormat,
            });
            if (!reparsed.ok || reparsed.minorUnits === undefined) {
              moneyError = {
                reason: reparsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
                message: `${input.source}: company "${companyLabel}" (annual_revenue): ${reparsed.error ?? reparsed.warning ?? 'invalid monetary value'}`,
                amount: company.raw_annual_revenue_text,
              };
            } else {
              nextCustomFields.annual_revenue_cents = reparsed.minorUnits;
            }
          } else if (!moneyError && company.annual_revenue_deferred_error) {
            moneyError = {
              reason: company.annual_revenue_deferred_error.reason,
              message: company.annual_revenue_deferred_error.message,
              amount: company.annual_revenue_deferred_error.amount ?? company.annual_revenue_deferred_error.rawAmount,
            };
          }

          if (!moneyError && company.raw_estimated_arr_text !== null) {
            const reparsed = parseCanonicalMoney({
              rawAmount: company.raw_estimated_arr_text,
              rawCurrency: targetCcy,
              numberFormat: input.numberFormat,
            });
            if (!reparsed.ok || reparsed.minorUnits === undefined) {
              moneyError = {
                reason: reparsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
                message: `${input.source}: company "${companyLabel}" (estimated_arr): ${reparsed.error ?? reparsed.warning ?? 'invalid monetary value'}`,
                amount: company.raw_estimated_arr_text,
              };
            } else {
              nextCustomFields.estimated_arr_cents = reparsed.minorUnits;
            }
          } else if (!moneyError && company.estimated_arr_deferred_error) {
            moneyError = {
              reason: company.estimated_arr_deferred_error.reason,
              message: company.estimated_arr_deferred_error.message,
              amount: company.estimated_arr_deferred_error.amount ?? company.estimated_arr_deferred_error.rawAmount,
            };
          }

          if (moneyError) {
            warnings.push(moneyError.message);
            conflicts.push({
              object: 'company',
              reason: moneyError.reason,
              incoming_name: companyLabel,
              incoming_domain: company.domain_norm ?? existing.domain_norm ?? undefined,
              incoming_external_id: company.ext_id,
              incoming_currency: targetCcy,
              incoming_amount: moneyError.amount,
              message: moneyError.message,
              matched_ids: [existing.id],
              existing_external_ids: collectExternalIds(existing.external_refs, existing.ext_id),
              action: 'skipped',
            });
            continue;
          }

          coUpdates.push({
            existing,
            company: {
              ...company,
              arr_cents: resolvedArrCents,
              custom_fields: nextCustomFields,
            },
          });
        }

        const validCoInserts: PreparedCompany[] = [];
        for (const c of coInserts) {
          const companyLabel = c.name ?? c.domain_norm ?? c.ext_id ?? 'unknown';
          const targetCcy = c.currency ?? undefined;
          let resolvedArrCents = c.arr_cents;
          const nextCustomFields = { ...c.custom_fields };
          let moneyError: { reason: 'currency_conflict' | 'invalid_amount'; message: string; amount?: string } | null = null;

          if (c.has_arr && c.raw_arr_text !== null) {
            const reparsed = parseCanonicalMoney({
              rawAmount: c.raw_arr_text,
              rawCurrency: targetCcy,
              numberFormat: input.numberFormat,
              alreadyMinorUnits: c.arr_is_minor_units,
            });
            if (!reparsed.ok || reparsed.minorUnits === undefined) {
              moneyError = {
                reason: reparsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
                message: `${input.source}: company "${companyLabel}" (arr): ${reparsed.error ?? reparsed.warning ?? 'invalid monetary value'}`,
                amount: c.raw_arr_text,
              };
            } else {
              resolvedArrCents = reparsed.minorUnits;
            }
          } else if (c.arr_deferred_error) {
            moneyError = {
              reason: c.arr_deferred_error.reason,
              message: c.arr_deferred_error.message,
              amount: c.arr_deferred_error.amount ?? c.arr_deferred_error.rawAmount,
            };
          }

          if (!moneyError && c.raw_annual_revenue_text !== null) {
            const reparsed = parseCanonicalMoney({
              rawAmount: c.raw_annual_revenue_text,
              rawCurrency: targetCcy,
              numberFormat: input.numberFormat,
            });
            if (!reparsed.ok || reparsed.minorUnits === undefined) {
              moneyError = {
                reason: reparsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
                message: `${input.source}: company "${companyLabel}" (annual_revenue): ${reparsed.error ?? reparsed.warning ?? 'invalid monetary value'}`,
                amount: c.raw_annual_revenue_text,
              };
            } else {
              nextCustomFields.annual_revenue_cents = reparsed.minorUnits;
            }
          } else if (!moneyError && c.annual_revenue_deferred_error) {
            moneyError = {
              reason: c.annual_revenue_deferred_error.reason,
              message: c.annual_revenue_deferred_error.message,
              amount: c.annual_revenue_deferred_error.amount ?? c.annual_revenue_deferred_error.rawAmount,
            };
          }

          if (!moneyError && c.raw_estimated_arr_text !== null) {
            const reparsed = parseCanonicalMoney({
              rawAmount: c.raw_estimated_arr_text,
              rawCurrency: targetCcy,
              numberFormat: input.numberFormat,
            });
            if (!reparsed.ok || reparsed.minorUnits === undefined) {
              moneyError = {
                reason: reparsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
                message: `${input.source}: company "${companyLabel}" (estimated_arr): ${reparsed.error ?? reparsed.warning ?? 'invalid monetary value'}`,
                amount: c.raw_estimated_arr_text,
              };
            } else {
              nextCustomFields.estimated_arr_cents = reparsed.minorUnits;
            }
          } else if (!moneyError && c.estimated_arr_deferred_error) {
            moneyError = {
              reason: c.estimated_arr_deferred_error.reason,
              message: c.estimated_arr_deferred_error.message,
              amount: c.estimated_arr_deferred_error.amount ?? c.estimated_arr_deferred_error.rawAmount,
            };
          }

          if (moneyError) {
            warnings.push(moneyError.message);
            conflicts.push({
              object: 'company',
              reason: moneyError.reason,
              incoming_name: c.name ?? undefined,
              incoming_domain: c.domain_norm ?? undefined,
              incoming_external_id: c.ext_id,
              incoming_currency: c.currency ?? 'USD',
              incoming_amount: moneyError.amount,
              message: moneyError.message,
              matched_ids: [],
              existing_external_ids: [],
              action: 'skipped',
            });
            continue;
          }
          validCoInserts.push({
            ...c,
            arr_cents: resolvedArrCents,
            custom_fields: nextCustomFields,
          });
        }

        companiesUpdated = coUpdates.length;
        companiesCreated = validCoInserts.length;

        if (dryRun) {
          validCoInserts.forEach((c, idx) => {
            const key = `dry_co:${idx}`;
            if (c.domain_norm) dryCompanyKeyByDomain.set(c.domain_norm.toLowerCase(), key);
            if (c.name) dryCompanyKeyByName.set(c.name.toLowerCase(), key);
            if (c.ext_id) dryCompanyKeyByExtId.set(c.ext_id, key);
          });
        } else {
          if (coUpdates.length > 0) {
            const res = await client.query<{
              id: string;
              name: string;
              domain_norm: string | null;
              industry: string | null;
              arr_cents: string | null;
              currency: string;
              lifecycle_stage: string;
              ext_id: string | null;
            }>(
              `UPDATE public.crm_companies AS co
               SET name = COALESCE(NULLIF(u.name, ''), co.name),
                   domain_norm = COALESCE(u.domain_norm, co.domain_norm),
                   industry = COALESCE(u.industry, co.industry),
                   arr_cents = COALESCE(u.arr_cents, co.arr_cents),
                   currency = COALESCE(u.currency, co.currency),
                   lifecycle_stage = COALESCE(u.lifecycle_stage, co.lifecycle_stage),
                   external_refs = co.external_refs || u.external_refs,
                   custom_fields = co.custom_fields || u.custom_fields,
                   updated_at = now()
               FROM unnest(
                 $1::uuid[], $2::text[], $3::text[], $4::text[], $5::bigint[], $6::text[], $7::text[], $8::jsonb[], $9::jsonb[]
               ) AS u(id, name, domain_norm, industry, arr_cents, currency, lifecycle_stage, external_refs, custom_fields)
               WHERE co.id = u.id
               RETURNING co.id, co.name, co.domain_norm, co.industry, co.arr_cents::text, co.currency, co.lifecycle_stage, co.external_refs->>$10 AS ext_id`,
              [
                coUpdates.map((x) => x.existing.id),
                coUpdates.map((x) => x.company.name),
                coUpdates.map((x) => x.company.domain_norm),
                coUpdates.map((x) => x.company.industry),
                coUpdates.map((x) => x.company.arr_cents),
                coUpdates.map((x) => x.company.currency),
                coUpdates.map((x) => x.company.lifecycle_stage),
                coUpdates.map((x) => JSON.stringify(x.company.external_refs)),
                coUpdates.map((x) => JSON.stringify(x.company.custom_fields)),
                extRefKey,
              ],
            );
            const afterById = new Map(res.rows.map((r) => [r.id, r]));
            for (const x of coUpdates) {
              const after = afterById.get(x.existing.id);
              if (!after) continue;
              if (after.domain_norm) companyIdByDomain.set(after.domain_norm.toLowerCase(), after.id);
              if (after.ext_id) companyIdByExtId.set(after.ext_id, after.id);
              companyIdByName.set(after.name.toLowerCase(), after.id);
              auditObjSlugs.push('company');
              auditRecIds.push(after.id);
              auditActions.push('record.updated');
              auditChanges.push(
                JSON.stringify({
                  import_batch_id: importBatchId,
                  migration_source: input.source,
                  before: {
                    name: x.existing.name,
                    domain_norm: x.existing.domain_norm,
                    industry: x.existing.industry,
                    arr_cents: x.existing.arr_cents !== null ? Number(x.existing.arr_cents) : null,
                    currency: x.existing.currency,
                    lifecycle_stage: x.existing.lifecycle_stage,
                  },
                  after: {
                    name: after.name,
                    domain_norm: after.domain_norm,
                    industry: after.industry,
                    arr_cents: after.arr_cents !== null ? Number(after.arr_cents) : null,
                    currency: after.currency,
                    lifecycle_stage: after.lifecycle_stage,
                  },
                }),
              );
            }
          }

          const domainInserts = validCoInserts.filter((c) => Boolean(c.domain_norm));
          const noDomainInserts = validCoInserts.filter((c) => !c.domain_norm);
          assertNetNewQuota(domainInserts.length + noDomainInserts.length);

          if (domainInserts.length > 0) {
            const res = await client.query<{
              id: string;
              name: string;
              domain_norm: string;
              industry: string | null;
              arr_cents: string | null;
              currency: string;
              lifecycle_stage: string;
              ext_id: string | null;
              inserted: boolean;
            }>(
              `INSERT INTO public.crm_companies
                (org_id, name, domain_norm, industry, arr_cents, currency, owner_id, visibility_scope, lifecycle_stage, external_refs, custom_fields)
               SELECT $1, u.name, u.domain_norm, u.industry, u.arr_cents, u.currency, u.owner_id, 'org', u.lifecycle_stage, u.external_refs, u.custom_fields
               FROM unnest(
                 $2::text[], $3::text[], $4::text[], $5::bigint[], $6::text[], $7::text[], $8::text[], $9::jsonb[], $10::jsonb[]
               ) AS u(name, domain_norm, industry, arr_cents, currency, owner_id, lifecycle_stage, external_refs, custom_fields)
               ON CONFLICT (org_id, domain_norm) WHERE domain_norm IS NOT NULL AND archived_at IS NULL
               DO UPDATE SET
                 industry = COALESCE(EXCLUDED.industry, public.crm_companies.industry),
                 arr_cents = COALESCE(EXCLUDED.arr_cents, public.crm_companies.arr_cents),
                 external_refs = public.crm_companies.external_refs || EXCLUDED.external_refs,
                 custom_fields = public.crm_companies.custom_fields || EXCLUDED.custom_fields,
                 updated_at = now()
               RETURNING id, name, domain_norm, industry, arr_cents::text, currency, lifecycle_stage, external_refs->>$11 AS ext_id, (xmax = 0) AS inserted`,
              [
                ctx.orgId,
                domainInserts.map((c) => c.name ?? c.domain_norm ?? 'Untitled Company'),
                domainInserts.map((c) => c.domain_norm!),
                domainInserts.map((c) => c.industry),
                domainInserts.map((c) => c.arr_cents),
                domainInserts.map((c) => c.currency ?? 'USD'),
                domainInserts.map((c) => c.owner_id ?? migCtx.actorId),
                domainInserts.map((c) => c.lifecycle_stage ?? 'prospect'),
                domainInserts.map((c) => JSON.stringify(c.external_refs)),
                domainInserts.map((c) => JSON.stringify(c.custom_fields)),
                extRefKey,
              ],
            );
            for (const r of res.rows) {
              if (r.inserted) netInsertedRecords += 1;
              companyIdByDomain.set(r.domain_norm.toLowerCase(), r.id);
              if (r.ext_id) companyIdByExtId.set(r.ext_id, r.id);
              companyIdByName.set(r.name.toLowerCase(), r.id);
              auditObjSlugs.push('company');
              auditRecIds.push(r.id);
              auditActions.push(r.inserted ? 'record.created' : 'record.updated');
              auditChanges.push(
                JSON.stringify({
                  import_batch_id: importBatchId,
                  migration_source: input.source,
                  before: null,
                  after: {
                    name: r.name,
                    domain_norm: r.domain_norm,
                    industry: r.industry,
                    arr_cents: r.arr_cents !== null ? Number(r.arr_cents) : null,
                    currency: r.currency,
                    lifecycle_stage: r.lifecycle_stage,
                  },
                }),
              );
            }
          }

          if (noDomainInserts.length > 0) {
            const res = await client.query<{
              id: string;
              name: string;
              industry: string | null;
              arr_cents: string | null;
              currency: string;
              lifecycle_stage: string;
              ext_id: string | null;
            }>(
              `INSERT INTO public.crm_companies
                (org_id, name, domain_norm, industry, arr_cents, currency, owner_id, visibility_scope, lifecycle_stage, external_refs, custom_fields)
               SELECT $1, u.name, NULL, u.industry, u.arr_cents, u.currency, u.owner_id, 'org', u.lifecycle_stage, u.external_refs, u.custom_fields
               FROM unnest(
                 $2::text[], $3::text[], $4::bigint[], $5::text[], $6::text[], $7::text[], $8::jsonb[], $9::jsonb[]
               ) AS u(name, industry, arr_cents, currency, owner_id, lifecycle_stage, external_refs, custom_fields)
               RETURNING id, name, industry, arr_cents::text, currency, lifecycle_stage, external_refs->>$10 AS ext_id`,
              [
                ctx.orgId,
                noDomainInserts.map((c) => c.name ?? 'Untitled Company'),
                noDomainInserts.map((c) => c.industry),
                noDomainInserts.map((c) => c.arr_cents),
                noDomainInserts.map((c) => c.currency ?? 'USD'),
                noDomainInserts.map((c) => c.owner_id ?? migCtx.actorId),
                noDomainInserts.map((c) => c.lifecycle_stage ?? 'prospect'),
                noDomainInserts.map((c) => JSON.stringify(c.external_refs)),
                noDomainInserts.map((c) => JSON.stringify(c.custom_fields)),
                extRefKey,
              ],
            );
            for (const r of res.rows) {
              netInsertedRecords += 1;
              companyIdByName.set(r.name.toLowerCase(), r.id);
              if (r.ext_id) companyIdByExtId.set(r.ext_id, r.id);
              auditObjSlugs.push('company');
              auditRecIds.push(r.id);
              auditActions.push('record.created');
              auditChanges.push(
                JSON.stringify({
                  import_batch_id: importBatchId,
                  migration_source: input.source,
                  before: null,
                  after: {
                    name: r.name,
                    domain_norm: null,
                    industry: r.industry,
                    arr_cents: r.arr_cents !== null ? Number(r.arr_cents) : null,
                    currency: r.currency,
                    lifecycle_stage: r.lifecycle_stage,
                  },
                }),
              );
            }
          }
        }
      }

      const missingCompanyDomains = new Set<string>();
      const missingCompanyNames = new Set<string>();
      const missingCompanyExtIds = new Set<string>();
      for (const p of bundle.people) {
        for (const cid of asStringList(p.associated_company_ids)) {
          if (!companyIdByExtId.has(cid)) missingCompanyExtIds.add(cid);
        }
        const dom = normalizeDomain(p.company_domain);
        if (dom && !companyIdByDomain.has(dom)) missingCompanyDomains.add(dom);
        const email = normalizeEmail(p.primary_email_norm);
        const emailDom = email ? normalizeDomain(email.split('@')[1]) : null;
        if (emailDom && !companyIdByDomain.has(emailDom)) missingCompanyDomains.add(emailDom);
        if (typeof p.company_name === 'string' && p.company_name.trim()) {
          const lower = p.company_name.trim().toLowerCase();
          if (!companyIdByName.has(lower)) missingCompanyNames.add(lower);
        }
      }
      for (const d of bundle.deals) {
        for (const cid of asStringList(d.associated_company_ids)) {
          if (!companyIdByExtId.has(cid)) missingCompanyExtIds.add(cid);
        }
        const dom = normalizeDomain(d.company_domain);
        if (dom && !companyIdByDomain.has(dom)) missingCompanyDomains.add(dom);
        if (typeof d.company_name === 'string' && d.company_name.trim()) {
          const lower = d.company_name.trim().toLowerCase();
          if (!companyIdByName.has(lower)) missingCompanyNames.add(lower);
        }
      }
      if (missingCompanyDomains.size > 0 || missingCompanyNames.size > 0 || missingCompanyExtIds.size > 0) {
        const existingCos = await client.query<{
          id: string;
          name: string;
          domain_norm: string | null;
          ext_id: string | null;
        }>(
          `SELECT id, name, domain_norm, external_refs->>$4 AS ext_id
           FROM public.crm_companies
           WHERE archived_at IS NULL
             AND (
               (cardinality($1::text[]) > 0 AND domain_norm = ANY($1::text[]))
               OR (cardinality($2::text[]) > 0 AND lower(name) = ANY($2::text[]))
               OR (cardinality($3::text[]) > 0 AND external_refs->>$4 = ANY($3::text[]))
             )
           ORDER BY created_at ASC`,
          [[...missingCompanyDomains], [...missingCompanyNames], [...missingCompanyExtIds], extRefKey],
        );
        for (const r of existingCos.rows) {
          if (r.domain_norm) {
            const dom = r.domain_norm.toLowerCase();
            if (!companyIdByDomain.has(dom)) companyIdByDomain.set(dom, r.id);
          }
          if (r.ext_id && !companyIdByExtId.has(r.ext_id)) {
            companyIdByExtId.set(r.ext_id, r.id);
          }
          const lower = r.name.toLowerCase();
          if (!companyIdByName.has(lower)) companyIdByName.set(lower, r.id);
        }
      }

      // =====================================================================
      // 2. PEOPLE (Authoritative external IDs BEFORE email + sticky withdrawn)
      // =====================================================================
      interface PreparedPerson {
        first_name: string | null;
        last_name: string | null;
        primary_email_norm: string | null;
        emails_json: string[];
        phones_json: string[];
        title: string | null;
        explicitCompanyId: string | null;
        fallbackCompanyId: string | null;
        secondaryCompanyIds: string[];
        owner_id: string | null;
        ext_id: string | null;
        consent_state: MigrationConsentState | null;
        custom_fields: Record<string, unknown>;
      }

      const mergeConsentInBatch = (
        a: MigrationConsentState | null,
        b: MigrationConsentState | null,
      ): MigrationConsentState | null => {
        if (a === 'withdrawn' || b === 'withdrawn') return 'withdrawn';
        return b ?? a;
      };

      const mergeUniqueIds = (a: readonly string[], b: readonly string[]): string[] => [
        ...new Set([...a, ...b]),
      ];

      const mergePerson = (prev: PreparedPerson, next: PreparedPerson): PreparedPerson => {
        const mergedPrimary = next.primary_email_norm ?? prev.primary_email_norm;
        const mergedIdentities = extractPersonEmailIdentities({
          primary_email_norm: mergedPrimary,
          emails_json: [...prev.emails_json, ...next.emails_json],
          custom_fields: prev.custom_fields,
          extraEmails: [
            ...(prev.primary_email_norm ? [prev.primary_email_norm] : []),
            ...(next.primary_email_norm ? [next.primary_email_norm] : []),
            ...extractPersonEmailIdentities({ custom_fields: next.custom_fields }).allEmails,
          ],
        });
        const mergedCustomFields: Record<string, unknown> = {
          ...mergeObj(prev.custom_fields, next.custom_fields),
          ...(prev.custom_fields.external_refs || next.custom_fields.external_refs
            ? { external_refs: mergeObj(prev.custom_fields.external_refs, next.custom_fields.external_refs) }
            : {}),
        };
        if (mergedIdentities.secondaryEmails.length > 0) {
          mergedCustomFields.secondary_emails = mergedIdentities.secondaryEmails;
        }
        return {
          first_name: next.first_name ?? prev.first_name,
          last_name: next.last_name ?? prev.last_name,
          primary_email_norm: mergedPrimary,
          emails_json: mergedIdentities.allEmails,
          phones_json: mergeUniqueIds(prev.phones_json, next.phones_json),
          title: next.title ?? prev.title,
          explicitCompanyId: next.explicitCompanyId ?? prev.explicitCompanyId,
          fallbackCompanyId: next.fallbackCompanyId ?? prev.fallbackCompanyId,
          secondaryCompanyIds: mergeUniqueIds(prev.secondaryCompanyIds, next.secondaryCompanyIds),
          owner_id: next.owner_id ?? prev.owner_id,
          ext_id: next.ext_id ?? prev.ext_id,
          consent_state: mergeConsentInBatch(prev.consent_state, next.consent_state),
          custom_fields: mergedCustomFields,
        };
      };

      // Consent-first pre-scan BEFORE duplicate/conflict resolution: collect all withdrawal
      // evidence across ALL incoming rows so duplicate/identity conflicts never drop opt-outs.
      const batchWithdrawnEmails = new Set<string>();
      const batchWithdrawnExtIds = new Set<string>();
      const batchNonWithdrawnEmails = new Set<string>();
      const batchExtIdsByEmail = new Map<string, Set<string>>();
      for (const p of bundle.people) {
        const preIdentities = extractPersonEmailIdentities({
          primary_email_norm: p.primary_email_norm,
          emails_json: p.emails_json,
          custom_fields: p.custom_fields,
        });
        const preRefs = mergeObj(p.external_refs, undefined);
        const preExtId =
          typeof preRefs[extRefKey] === 'string' && preRefs[extRefKey].trim()
            ? preRefs[extRefKey].trim()
            : null;
        for (const em of preIdentities.allEmails) {
          if (preExtId) {
            const set = batchExtIdsByEmail.get(em) ?? new Set<string>();
            set.add(preExtId);
            batchExtIdsByEmail.set(em, set);
          }
          if (p.consent_state === 'withdrawn') {
            batchWithdrawnEmails.add(em);
          } else if (p.consent_state === 'granted' || p.consent_not_opted_out === true) {
            batchNonWithdrawnEmails.add(em);
          }
        }
        if (p.consent_state === 'withdrawn' && preExtId) {
          batchWithdrawnExtIds.add(preExtId);
        }
      }

      const batchConflictWithdrawnEmails = new Set<string>();
      for (const email of [...batchWithdrawnEmails].sort()) {
        if (batchNonWithdrawnEmails.has(email)) {
          batchConflictWithdrawnEmails.add(email);
          const extIds = [...(batchExtIdsByEmail.get(email) ?? [])].sort();
          const msg = `${input.source}: consent conflict for "${email}" — withdrawal wins fail-closed over conflicting non-withdrawn row (CONSENT_WITHDRAWN_CONFLICT)`;
          conflicts.push({
            object: 'person',
            reason: 'consent_conflict',
            code: 'CONSENT_WITHDRAWN_CONFLICT',
            incoming_email: email,
            message: msg,
            proposed_resolution: `Honor opt-out withdrawal for "${email}" and remove contradictory non-withdrawn rows before re-importing.`,
            matched_ids: [],
            existing_external_ids: extIds,
            action: 'skipped',
          });
          warnings.push(msg);
        }
      }

      const dedupedPeople = new Map<string, PreparedPerson>();
      for (const p of bundle.people) {
        const identities = extractPersonEmailIdentities({
          primary_email_norm: p.primary_email_norm,
          emails_json: p.emails_json,
          custom_fields: p.custom_fields,
        });
        const email = identities.primaryEmail;
        const refs = mergeObj(p.external_refs, undefined);
        const extId = typeof refs[extRefKey] === 'string' && refs[extRefKey].trim() ? refs[extRefKey].trim() : null;
        if (!email && !extId) continue;

        const assocCompanyIds = asStringList(p.associated_company_ids);
        const resolvedAssocCompanyIds: string[] = [];
        const unresolvedAssocCompanyIds: string[] = [];
        for (const cid of assocCompanyIds) {
          const foundId = companyIdByExtId.get(cid);
          if (foundId) {
            if (!resolvedAssocCompanyIds.includes(foundId)) resolvedAssocCompanyIds.push(foundId);
          } else if (!dryCompanyKeyByExtId.has(cid)) {
            unresolvedAssocCompanyIds.push(cid);
          }
        }
        const assocCompanyId = resolvedAssocCompanyIds[0];
        const secondaryCompanyIds = resolvedAssocCompanyIds.slice(1);
        if (unresolvedAssocCompanyIds.length > 0) {
          warnings.push(
            `${input.source}: unresolved associated company ID(s) "${unresolvedAssocCompanyIds.join(', ')}" for contact "${email ?? extId}" (additional_associations_unlinked=${unresolvedAssocCompanyIds.length})`,
          );
        }

        const emailDom = email ? normalizeDomain(email.split('@')[1]) : null;
        const compDom = normalizeDomain(p.company_domain);
        const explicitCompanyId =
          assocCompanyId ??
          (compDom ? companyIdByDomain.get(compDom) : undefined) ??
          (typeof p.company_name === 'string' ? companyIdByName.get(p.company_name.trim().toLowerCase()) : undefined) ??
          null;
        const fallbackCompanyId = emailDom ? (companyIdByDomain.get(emailDom) ?? null) : null;
        const customFields = withExternalRefsInCustomFields(p.custom_fields, p.external_refs);
        if (identities.secondaryEmails.length > 0) {
          customFields.secondary_emails = identities.secondaryEmails;
        }
        if (typeof p.lifecycle_stage === 'string' && p.lifecycle_stage.trim()) {
          customFields.lifecycle_stage = p.lifecycle_stage.trim();
        }
        if (typeof p.lead_status === 'string' && p.lead_status.trim()) {
          customFields.lead_status = p.lead_status.trim();
        }
        if (typeof p.source_owner_id === 'string' && p.source_owner_id.trim()) {
          customFields.source_owner_id = p.source_owner_id.trim();
        }
        const phonesJson = mergeUniqueIds([], asStringList(p.phones_json));
        const consentVal: MigrationConsentState | null =
          p.consent_state === 'withdrawn' || p.consent_state === 'granted' || p.consent_state === 'unknown'
            ? p.consent_state
            : null;
        const item: PreparedPerson = {
          first_name: typeof p.first_name === 'string' && p.first_name.trim() ? p.first_name.trim() : null,
          last_name: typeof p.last_name === 'string' && p.last_name.trim() ? p.last_name.trim() : null,
          primary_email_norm: email ?? null,
          emails_json: identities.allEmails,
          phones_json: phonesJson,
          title: typeof p.title === 'string' && p.title.trim() ? p.title.trim() : null,
          explicitCompanyId,
          fallbackCompanyId,
          secondaryCompanyIds,
          owner_id: typeof p.owner_id === 'string' && p.owner_id.trim() ? p.owner_id.trim() : null,
          ext_id: extId,
          consent_state: consentVal,
          custom_fields: customFields,
        };
        const dedupeKey = extId ? `ext:${extId}` : `email:${email!}`;
        const prev = dedupedPeople.get(dedupeKey);
        dedupedPeople.set(dedupeKey, prev ? mergePerson(prev, item) : item);
      }

      const peopleRows = [...dedupedPeople.values()];
      let peopleCreated = 0;
      let peopleUpdated = 0;
      let suppressedContacts = 0;
      const suppressedEmailsSet = new Set<string>(batchWithdrawnEmails);

      if (peopleRows.length > 0) {
        const lookupPersonEmails = [
          ...new Set(peopleRows.map((p) => p.primary_email_norm).filter((v): v is string => Boolean(v))),
        ];
        const lookupPersonExtIds = [
          ...new Set(peopleRows.map((p) => p.ext_id).filter((v): v is string => Boolean(v))),
        ];

        const allIncomingPersonEmails = [
          ...new Set(
            peopleRows.flatMap((p) =>
              extractPersonEmailIdentities({
                primary_email_norm: p.primary_email_norm,
                emails_json: p.emails_json,
                custom_fields: p.custom_fields,
              }).allEmails,
            ),
          ),
        ];
        const durablySuppressedEmails = await findSuppressedEmailsTx(client, allIncomingPersonEmails);
        const isPersonEmailDurablySuppressed = (p: PreparedPerson, existingEmail?: string | null): boolean => {
          const all = extractPersonEmailIdentities({
            primary_email_norm: p.primary_email_norm,
            emails_json: p.emails_json,
            custom_fields: p.custom_fields,
            extraEmails: existingEmail ? [existingEmail] : [],
          }).allEmails;
          return all.some((em) => durablySuppressedEmails.has(em));
        };
        const isPersonBatchWithdrawn = (p: PreparedPerson, existingEmail?: string | null): boolean => {
          if (p.consent_state === 'withdrawn') return true;
          if (p.ext_id && batchWithdrawnExtIds.has(p.ext_id)) return true;
          const all = extractPersonEmailIdentities({
            primary_email_norm: p.primary_email_norm,
            emails_json: p.emails_json,
            custom_fields: p.custom_fields,
            extraEmails: existingEmail ? [existingEmail] : [],
          }).allEmails;
          return all.some((em) => batchWithdrawnEmails.has(em));
        };
        const recordSkippedWithdrawnPerson = (p: PreparedPerson): void => {
          if (!isPersonBatchWithdrawn(p)) return;
          const all = extractPersonEmailIdentities({
            primary_email_norm: p.primary_email_norm,
            emails_json: p.emails_json,
            custom_fields: p.custom_fields,
          }).allEmails;
          for (const em of all) {
            batchWithdrawnEmails.add(em);
            batchConflictWithdrawnEmails.add(em);
            suppressedEmailsSet.add(em);
          }
        };

        interface ExistingPersonRow {
          id: string;
          first_name: string | null;
          last_name: string | null;
          primary_email_norm: string | null;
          title: string | null;
          company_id: string | null;
          consent_state: MigrationConsentState;
          ext_id: string | null;
          external_refs: Record<string, unknown> | null;
        }
        const existingPeopleRes = await client.query<ExistingPersonRow>(
          `SELECT id, first_name, last_name, primary_email_norm, title, company_id, consent_state,
                  custom_fields->'external_refs'->>$1 AS ext_id,
                  CASE
                    WHEN jsonb_typeof(custom_fields->'external_refs') = 'object'
                      AND custom_fields->'external_refs' <> '{}'::jsonb
                    THEN custom_fields->'external_refs'
                    ELSE NULL
                  END AS external_refs
           FROM public.crm_people
           WHERE archived_at IS NULL
             AND (
               (cardinality($2::text[]) > 0 AND primary_email_norm = ANY($2::text[]))
               OR (cardinality($3::text[]) > 0 AND custom_fields->'external_refs'->>$1 = ANY($3::text[]))
             )
           ORDER BY created_at ASC`,
          [extRefKey, lookupPersonEmails, lookupPersonExtIds],
        );
        const existingPersonByEmail = new Map<string, ExistingPersonRow>();
        const existingPersonByExtId = new Map<string, ExistingPersonRow[]>();
        for (const r of existingPeopleRes.rows) {
          if (r.primary_email_norm && !existingPersonByEmail.has(r.primary_email_norm.toLowerCase())) {
            existingPersonByEmail.set(r.primary_email_norm.toLowerCase(), r);
          }
          if (r.ext_id) {
            const list = existingPersonByExtId.get(r.ext_id) ?? [];
            list.push(r);
            existingPersonByExtId.set(r.ext_id, list);
            if (!personIdByExtId.has(r.ext_id)) personIdByExtId.set(r.ext_id, r.id);
          }
        }

        // Detect intra-batch email collisions across distinct external IDs
        const batchEmailGroups = new Map<string, Array<{ idx: number; item: PreparedPerson }>>();
        peopleRows.forEach((item, idx) => {
          if (!item.primary_email_norm) return;
          const list = batchEmailGroups.get(item.primary_email_norm) ?? [];
          list.push({ idx, item });
          batchEmailGroups.set(item.primary_email_norm, list);
        });
        const skippedBatchPersonIndices = new Set<number>();
        for (const [email, group] of batchEmailGroups.entries()) {
          if (group.length <= 1) continue;
          const distinctExtIds = [...new Set(group.map((g) => g.item.ext_id).filter((v): v is string => Boolean(v)))];
          if (distinctExtIds.length > 1) {
            const existingEmailOwner = existingPersonByEmail.get(email);
            const ownerEntry = existingEmailOwner?.ext_id
              ? group.find((g) => g.item.ext_id === existingEmailOwner.ext_id)
              : undefined;
            if (!ownerEntry) {
              for (const g of group) {
                skippedBatchPersonIndices.add(g.idx);
                recordSkippedWithdrawnPerson(g.item);
              }
              conflicts.push({
                object: 'person',
                reason: 'identity_conflict',
                incoming_email: email,
                incoming_external_id: distinctExtIds.join(', '),
                matched_ids: existingEmailOwner ? [existingEmailOwner.id] : [],
                existing_external_ids: distinctExtIds,
                action: 'skipped',
              });
              warnings.push(
                `${input.source}: identity conflict — multiple distinct external IDs (${distinctExtIds.join(', ')}) share email "${email}" in the same import batch (skipped)`,
              );
            }
          } else if (distinctExtIds.length === 1 && group.length > 1) {
            const keyed = group.find((g) => Boolean(g.item.ext_id))!;
            for (const g of group) {
              if (g.idx === keyed.idx) continue;
              if (confirmAmbiguous) {
                keyed.item = mergePerson(g.item, keyed.item);
                peopleRows[keyed.idx] = keyed.item;
                skippedBatchPersonIndices.add(g.idx);
              } else {
                skippedBatchPersonIndices.add(g.idx);
                recordSkippedWithdrawnPerson(g.item);
                conflicts.push({
                  object: 'person',
                  reason: 'existing_has_external_id',
                  incoming_email: email,
                  matched_ids: [],
                  existing_external_ids: [keyed.item.ext_id!],
                  action: 'skipped',
                });
                warnings.push(
                  `${input.source}: unkeyed contact "${email}" shares email with keyed contact "${keyed.item.ext_id}" in the same batch (skipped)`,
                );
              }
            }
          }
        }

        const peopleUpdatesById = new Map<
          string,
          {
            existing: ExistingPersonRow;
            person: PreparedPerson;
            nextCompanyId: string | null;
            effectiveConsent: MigrationConsentState;
            nextConsentParam: MigrationConsentState | null;
          }
        >();
        const peopleToInsert: Array<{
          person: PreparedPerson;
          effectiveConsent: MigrationConsentState;
        }> = [];
        const claimedEmailTargets = new Map<string, string>();

        const stagePersonUpdate = (existing: ExistingPersonRow, p: PreparedPerson) => {
          const prevStaged = peopleUpdatesById.get(existing.id);
          const mergedP = !prevStaged
            ? p
            : prevStaged.person.ext_id && !p.ext_id
              ? mergePerson(p, prevStaged.person)
              : mergePerson(prevStaged.person, p);
          let effectiveConsent: MigrationConsentState = existing.consent_state;
          let nextConsentParam: MigrationConsentState | null = null;
          const durablySuppressed = isPersonEmailDurablySuppressed(mergedP, existing.primary_email_norm);
          const batchWithdrawn = isPersonBatchWithdrawn(mergedP, existing.primary_email_norm);
          if (existing.consent_state === 'withdrawn' || durablySuppressed || batchWithdrawn) {
            effectiveConsent = 'withdrawn';
            if (existing.consent_state !== 'withdrawn') {
              nextConsentParam = 'withdrawn';
            }
            if ((existing.consent_state === 'withdrawn' || durablySuppressed) && mergedP.consent_state === 'granted') {
              warnings.push(
                `${input.source}: preserved existing 'withdrawn' consent for ${mergedP.primary_email_norm ?? existing.primary_email_norm ?? existing.id} (re-import cannot downgrade withdrawn consent)`,
              );
            }
          } else if (mergedP.consent_state === 'granted') {
            effectiveConsent = 'granted';
            nextConsentParam = 'granted';
          }
          const nextCompanyId = mergedP.explicitCompanyId ?? (existing.company_id ? null : mergedP.fallbackCompanyId);
          const effectiveEmail = mergedP.primary_email_norm ?? existing.primary_email_norm;
          if (effectiveEmail) {
            claimedEmailTargets.set(effectiveEmail.toLowerCase(), existing.id);
            personIdByEmail.set(effectiveEmail.toLowerCase(), existing.id);
          }
          if (existing.ext_id) personIdByExtId.set(existing.ext_id, existing.id);
          if (mergedP.ext_id) personIdByExtId.set(mergedP.ext_id, existing.id);
          peopleUpdatesById.set(existing.id, {
            existing,
            person: mergedP,
            nextCompanyId,
            effectiveConsent,
            nextConsentParam,
          });
        };

        const personMovedOffEmail = (row: ExistingPersonRow): boolean => {
          const staged = peopleUpdatesById.get(row.id);
          if (!staged) return false;
          const oldEmail = row.primary_email_norm?.toLowerCase() ?? null;
          const nextEmail = staged.person.primary_email_norm?.toLowerCase() ?? oldEmail;
          return Boolean(oldEmail && nextEmail && nextEmail !== oldEmail);
        };

        const findPersonEmailCollision = (target: ExistingPersonRow, incomingEmail: string | null) => {
          if (!incomingEmail) return null;
          const emailOwner = existingPersonByEmail.get(incomingEmail);
          const claimedBy = claimedEmailTargets.get(incomingEmail);
          if ((emailOwner && emailOwner.id !== target.id) || (claimedBy && claimedBy !== target.id)) {
            return {
              emailOwner: emailOwner && emailOwner.id !== target.id ? emailOwner : undefined,
              claimedBy: claimedBy && claimedBy !== target.id ? claimedBy : undefined,
            };
          }
          return null;
        };

        // Process existing-keyed rows first, then new-keyed rows, then unkeyed rows so same-batch
        // email moves via authoritative external ID are visible before resolving freed emails.
        const orderedPersonIndices: number[] = [];
        for (let idx = 0; idx < peopleRows.length; idx++) {
          if (skippedBatchPersonIndices.has(idx)) continue;
          const item = peopleRows[idx]!;
          if (item.ext_id && (existingPersonByExtId.get(item.ext_id)?.length ?? 0) > 0) orderedPersonIndices.push(idx);
        }
        for (let idx = 0; idx < peopleRows.length; idx++) {
          if (skippedBatchPersonIndices.has(idx)) continue;
          const item = peopleRows[idx]!;
          if (item.ext_id && (existingPersonByExtId.get(item.ext_id)?.length ?? 0) === 0) orderedPersonIndices.push(idx);
        }
        for (let idx = 0; idx < peopleRows.length; idx++) {
          if (skippedBatchPersonIndices.has(idx)) continue;
          const item = peopleRows[idx]!;
          if (!item.ext_id) orderedPersonIndices.push(idx);
        }

        for (const idx of orderedPersonIndices) {
          const p = peopleRows[idx]!;

          // 1. Authoritative external ID match BEFORE email match
          if (p.ext_id) {
            const extMatches = existingPersonByExtId.get(p.ext_id) ?? [];
            if (extMatches.length === 1) {
              const existing = extMatches[0]!;
              const collision = findPersonEmailCollision(existing, p.primary_email_norm);
              if (collision) {
                recordSkippedWithdrawnPerson(p);
                conflicts.push({
                  object: 'person',
                  reason: 'identity_conflict',
                  incoming_email: p.primary_email_norm ?? undefined,
                  incoming_external_id: p.ext_id,
                  matched_ids: [existing.id, ...(collision.emailOwner ? [collision.emailOwner.id] : [])],
                  existing_external_ids: [
                    ...collectExternalIds(existing.external_refs, existing.ext_id),
                    ...(collision.emailOwner
                      ? collectExternalIds(collision.emailOwner.external_refs, collision.emailOwner.ext_id)
                      : []),
                  ],
                  action: 'skipped',
                });
                warnings.push(
                  `${input.source}: identity conflict — contact external ID "${p.ext_id}" cannot update email to "${p.primary_email_norm}" because another contact already owns that email (skipped)`,
                );
                continue;
              }
              stagePersonUpdate(existing, p);
              continue;
            }
            if (extMatches.length > 1) {
              if (!confirmAmbiguous) {
                recordSkippedWithdrawnPerson(p);
                conflicts.push({
                  object: 'person',
                  reason: 'multiple_external_id_matches',
                  incoming_email: p.primary_email_norm ?? undefined,
                  incoming_external_id: p.ext_id,
                  matched_ids: extMatches.map((r) => r.id),
                  existing_external_ids: extMatches.map((r) => r.ext_id).filter((v): v is string => Boolean(v)),
                  action: 'skipped',
                });
                warnings.push(
                  `${input.source}: contact external ID "${p.ext_id}" matched ${extMatches.length} existing contacts (skipped)`,
                );
                continue;
              }
              const target = extMatches[0]!;
              const collision = findPersonEmailCollision(target, p.primary_email_norm);
              if (collision) {
                recordSkippedWithdrawnPerson(p);
                conflicts.push({
                  object: 'person',
                  reason: 'identity_conflict',
                  incoming_email: p.primary_email_norm ?? undefined,
                  incoming_external_id: p.ext_id,
                  matched_ids: [
                    ...new Set([
                      ...extMatches.map((r) => r.id),
                      ...(collision.emailOwner ? [collision.emailOwner.id] : []),
                    ]),
                  ],
                  existing_external_ids: [
                    ...new Set([
                      ...extMatches.flatMap((r) => collectExternalIds(r.external_refs, r.ext_id)),
                      ...(collision.emailOwner
                        ? collectExternalIds(collision.emailOwner.external_refs, collision.emailOwner.ext_id)
                        : []),
                    ]),
                  ],
                  action: 'skipped',
                });
                warnings.push(
                  `${input.source}: identity conflict — contact external ID "${p.ext_id}" matched ${extMatches.length} existing contacts and cannot update target contact to email "${p.primary_email_norm}" because another contact already owns or claimed that email (skipped)`,
                );
                continue;
              }
              conflicts.push({
                object: 'person',
                reason: 'multiple_external_id_matches',
                incoming_email: p.primary_email_norm ?? undefined,
                incoming_external_id: p.ext_id,
                matched_ids: extMatches.map((r) => r.id),
                existing_external_ids: extMatches.map((r) => r.ext_id).filter((v): v is string => Boolean(v)),
                action: 'updated_confirmed',
              });
              warnings.push(
                `${input.source}: contact external ID "${p.ext_id}" matched ${extMatches.length} existing contacts (updated_confirmed)`,
              );
              stagePersonUpdate(target, p);
              continue;
            }

            // Incoming ext_id not found in DB yet: check email collision
            if (p.primary_email_norm) {
              const rawByEmail = existingPersonByEmail.get(p.primary_email_norm);
              const byEmail = rawByEmail && !personMovedOffEmail(rawByEmail) ? rawByEmail : undefined;
              if (byEmail) {
                if (byEmail.ext_id && byEmail.ext_id !== p.ext_id) {
                  // NEVER silently merge ID 2 into ID 1
                  recordSkippedWithdrawnPerson(p);
                  conflicts.push({
                    object: 'person',
                    reason: 'identity_conflict',
                    incoming_email: p.primary_email_norm,
                    incoming_external_id: p.ext_id,
                    matched_ids: [byEmail.id],
                    existing_external_ids: collectExternalIds(byEmail.external_refs, byEmail.ext_id),
                    action: 'skipped',
                  });
                  warnings.push(
                    `${input.source}: identity conflict — incoming contact external ID "${p.ext_id}" collides with existing contact "${p.primary_email_norm}" (external ID "${byEmail.ext_id}") (skipped)`,
                  );
                  continue;
                }
                if (hasAnyExternalId(byEmail.external_refs, byEmail.ext_id)) {
                  const collision = confirmAmbiguous ? findPersonEmailCollision(byEmail, p.primary_email_norm) : null;
                  const action = confirmAmbiguous && !collision ? 'updated_confirmed' : 'skipped';
                  if (action === 'skipped') recordSkippedWithdrawnPerson(p);
                  conflicts.push({
                    object: 'person',
                    reason: 'identity_conflict',
                    incoming_email: p.primary_email_norm,
                    incoming_external_id: p.ext_id,
                    matched_ids: [byEmail.id],
                    existing_external_ids: collectExternalIds(byEmail.external_refs, byEmail.ext_id),
                    action,
                  });
                  warnings.push(
                    `${input.source}: identity conflict — incoming contact external ID "${p.ext_id}" collides with existing externally-keyed contact "${p.primary_email_norm}" (${action})`,
                  );
                  if (action === 'updated_confirmed') stagePersonUpdate(byEmail, p);
                  continue;
                }
                const collision = findPersonEmailCollision(byEmail, p.primary_email_norm);
                if (collision) {
                  recordSkippedWithdrawnPerson(p);
                  conflicts.push({
                    object: 'person',
                    reason: 'identity_conflict',
                    incoming_email: p.primary_email_norm,
                    incoming_external_id: p.ext_id,
                    matched_ids: [byEmail.id],
                    existing_external_ids: [p.ext_id],
                    action: 'skipped',
                  });
                  warnings.push(
                    `${input.source}: identity conflict — email "${p.primary_email_norm}" already claimed in this batch for external ID "${p.ext_id}" (skipped)`,
                  );
                  continue;
                }
                stagePersonUpdate(byEmail, p);
                continue;
              }
              if (claimedEmailTargets.has(p.primary_email_norm)) {
                recordSkippedWithdrawnPerson(p);
                conflicts.push({
                  object: 'person',
                  reason: 'identity_conflict',
                  incoming_email: p.primary_email_norm,
                  incoming_external_id: p.ext_id,
                  matched_ids: [],
                  existing_external_ids: [p.ext_id],
                  action: 'skipped',
                });
                warnings.push(
                  `${input.source}: identity conflict — email "${p.primary_email_norm}" already claimed in this batch for external ID "${p.ext_id}" (skipped)`,
                );
                continue;
              }
              claimedEmailTargets.set(p.primary_email_norm, `insert:${p.ext_id}`);
              const durablySuppressed = isPersonEmailDurablySuppressed(p);
              const batchWithdrawn = isPersonBatchWithdrawn(p);
              const effectiveConsent: MigrationConsentState =
                durablySuppressed || batchWithdrawn ? 'withdrawn' : (p.consent_state ?? 'unknown');
              if (durablySuppressed && p.consent_state === 'granted') {
                warnings.push(
                  `${input.source}: preserved durable email suppression for ${p.primary_email_norm} (re-import cannot clear suppression)`,
                );
              }
              peopleToInsert.push({ person: p, effectiveConsent });
              continue;
            }

            warnings.push(
              `${input.source}: skipped contact row with external ID "${p.ext_id}" (no existing match and no email)`,
            );
            continue;
          }

          // 2. Unkeyed contact (no ext_id): match by primary_email_norm
          if (!p.primary_email_norm) continue;
          const rawExisting = existingPersonByEmail.get(p.primary_email_norm);
          const existing = rawExisting && !personMovedOffEmail(rawExisting) ? rawExisting : undefined;
          if (existing) {
            const stagedByKey = peopleUpdatesById.get(existing.id);
            if (stagedByKey?.person.ext_id) {
              const action = confirmAmbiguous ? 'updated_confirmed' : 'skipped';
              if (action === 'skipped') recordSkippedWithdrawnPerson(p);
              conflicts.push({
                object: 'person',
                reason: 'existing_has_external_id',
                incoming_email: p.primary_email_norm,
                matched_ids: [existing.id],
                existing_external_ids: collectExternalIds(existing.external_refs, stagedByKey.person.ext_id),
                action,
              });
              warnings.push(
                `${input.source}: unkeyed contact "${p.primary_email_norm}" matched externally-keyed contact "${stagedByKey.person.ext_id}" updated in the same batch (${action})`,
              );
              if (confirmAmbiguous) stagePersonUpdate(existing, p);
              continue;
            }
            stagePersonUpdate(existing, p);
          } else {
            if (claimedEmailTargets.has(p.primary_email_norm)) {
              recordSkippedWithdrawnPerson(p);
              conflicts.push({
                object: 'person',
                reason: 'identity_conflict',
                incoming_email: p.primary_email_norm,
                matched_ids: [],
                existing_external_ids: [],
                action: 'skipped',
              });
              warnings.push(
                `${input.source}: identity conflict — unkeyed contact "${p.primary_email_norm}" collides with email already claimed in this batch (skipped)`,
              );
              continue;
            }
            claimedEmailTargets.set(p.primary_email_norm, `insert:email:${p.primary_email_norm}`);
            const durablySuppressed = isPersonEmailDurablySuppressed(p);
            const batchWithdrawn = isPersonBatchWithdrawn(p);
            const effectiveConsent: MigrationConsentState =
              durablySuppressed || batchWithdrawn ? 'withdrawn' : (p.consent_state ?? 'unknown');
            if (durablySuppressed && p.consent_state === 'granted') {
              warnings.push(
                `${input.source}: preserved durable email suppression for ${p.primary_email_norm} (re-import cannot clear suppression)`,
              );
            }
            peopleToInsert.push({ person: p, effectiveConsent });
          }
        }

        const peopleToUpdate = [...peopleUpdatesById.values()];
        const countedWithdrawnEmails = new Set<string>();
        for (const x of peopleToUpdate) {
          if (x.effectiveConsent === 'withdrawn') {
            suppressedContacts += 1;
            const emails = extractPersonEmailIdentities({
              primary_email_norm: x.person.primary_email_norm ?? x.existing.primary_email_norm,
              emails_json: x.person.emails_json,
              custom_fields: x.person.custom_fields,
              extraEmails: x.existing.primary_email_norm ? [x.existing.primary_email_norm] : [],
            }).allEmails;
            for (const em of emails) {
              suppressedEmailsSet.add(em);
              countedWithdrawnEmails.add(em);
            }
          }
        }
        for (const x of peopleToInsert) {
          if (x.effectiveConsent === 'withdrawn') {
            suppressedContacts += 1;
            const emails = extractPersonEmailIdentities({
              primary_email_norm: x.person.primary_email_norm,
              emails_json: x.person.emails_json,
              custom_fields: x.person.custom_fields,
            }).allEmails;
            for (const em of emails) {
              suppressedEmailsSet.add(em);
              countedWithdrawnEmails.add(em);
            }
          }
        }
        for (const em of batchWithdrawnEmails) {
          suppressedEmailsSet.add(em);
          if (!countedWithdrawnEmails.has(em)) {
            suppressedContacts += 1;
          }
        }

        peopleUpdated = peopleToUpdate.length;
        peopleCreated = peopleToInsert.length;

        if (dryRun) {
          peopleToInsert.forEach((x, idx) => {
            const key = `dry_pe:${idx}`;
            if (x.person.primary_email_norm) dryPersonKeyByEmail.set(x.person.primary_email_norm, key);
            if (x.person.ext_id) dryPersonKeyByExtId.set(x.person.ext_id, key);
          });
        } else {
          const withdrawnTargets: Array<{
            id: string;
            email: string;
            prevConsent: MigrationConsentState | null;
            newlyWithdrawn: boolean;
            extraEmails: string[];
          }> = [];
          const identitySyncEntries: ContactEmailIdentitySyncEntry[] = [];

          if (peopleToUpdate.length > 0) {
            const updateEmailsJson = peopleToUpdate.map((x) =>
              JSON.stringify(
                extractPersonEmailIdentities({
                  primary_email_norm: x.person.primary_email_norm ?? x.existing.primary_email_norm,
                  emails_json: x.person.emails_json,
                  custom_fields: x.person.custom_fields,
                  extraEmails: x.existing.primary_email_norm ? [x.existing.primary_email_norm] : [],
                }).allEmails,
              ),
            );
            const res = await client.query<{
              id: string;
              first_name: string | null;
              last_name: string | null;
              primary_email_norm: string | null;
              title: string | null;
              company_id: string | null;
              consent_state: MigrationConsentState;
              ext_id: string | null;
            }>(
              `UPDATE public.crm_people AS p
               SET first_name = COALESCE(u.first_name, p.first_name),
                   last_name = COALESCE(u.last_name, p.last_name),
                   primary_email_norm = COALESCE(u.primary_email_norm, p.primary_email_norm),
                   emails_json = COALESCE((
                     SELECT jsonb_agg(DISTINCT v ORDER BY v)
                     FROM jsonb_array_elements_text(
                       COALESCE(p.emails_json, '[]'::jsonb) || COALESCE(u.emails_json, '[]'::jsonb)
                     ) AS t(v)
                   ), '[]'::jsonb),
                   phones_json = COALESCE((
                     SELECT jsonb_agg(v ORDER BY first_ord)
                     FROM (
                       SELECT v, min(ord) AS first_ord
                       FROM jsonb_array_elements_text(
                         (CASE WHEN jsonb_typeof(p.phones_json) = 'array' THEN p.phones_json ELSE '[]'::jsonb END) ||
                         (CASE WHEN jsonb_typeof(u.phones_json) = 'array' THEN u.phones_json ELSE '[]'::jsonb END)
                       ) WITH ORDINALITY AS t(v, ord)
                       WHERE btrim(v) <> ''
                       GROUP BY v
                     ) dedup
                   ), '[]'::jsonb),
                   title = COALESCE(u.title, p.title),
                   company_id = COALESCE(u.company_id, p.company_id),
                   consent_state = CASE
                     WHEN p.consent_state = 'withdrawn' THEN 'withdrawn'
                     ELSE COALESCE(u.consent_state, p.consent_state)
                   END,
                   custom_fields = CASE
                     WHEN u.custom_fields ? 'external_refs' THEN
                       (p.custom_fields || u.custom_fields) ||
                       jsonb_build_object(
                         'external_refs',
                         COALESCE(p.custom_fields->'external_refs', '{}'::jsonb) ||
                         COALESCE(u.custom_fields->'external_refs', '{}'::jsonb)
                       )
                     ELSE p.custom_fields || u.custom_fields
                   END,
                   updated_at = now()
               FROM unnest(
                 $1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[], $6::uuid[], $7::text[], $8::jsonb[], $10::jsonb[], $11::jsonb[]
               ) AS u(id, first_name, last_name, primary_email_norm, title, company_id, consent_state, custom_fields, emails_json, phones_json)
               WHERE p.id = u.id
               RETURNING p.id, p.first_name, p.last_name, p.primary_email_norm, p.title, p.company_id, p.consent_state,
                         p.custom_fields->'external_refs'->>$9 AS ext_id`,
              [
                peopleToUpdate.map((x) => x.existing.id),
                peopleToUpdate.map((x) => x.person.first_name),
                peopleToUpdate.map((x) => x.person.last_name),
                peopleToUpdate.map((x) => x.person.primary_email_norm),
                peopleToUpdate.map((x) => x.person.title),
                peopleToUpdate.map((x) => x.nextCompanyId),
                peopleToUpdate.map((x) => x.nextConsentParam),
                peopleToUpdate.map((x) => JSON.stringify(x.person.custom_fields)),
                extRefKey,
                updateEmailsJson,
                peopleToUpdate.map((x) => JSON.stringify(x.person.phones_json)),
              ],
            );
            const afterById = new Map(res.rows.map((r) => [r.id, r]));
            for (const x of peopleToUpdate) {
              const after = afterById.get(x.existing.id);
              if (!after) continue;
              if (after.primary_email_norm) personIdByEmail.set(after.primary_email_norm.toLowerCase(), after.id);
              if (after.ext_id) personIdByExtId.set(after.ext_id, after.id);
              const extracted = extractPersonEmailIdentities({
                primary_email_norm: after.primary_email_norm,
                emails_json: x.person.emails_json,
                custom_fields: x.person.custom_fields,
                extraEmails: x.existing.primary_email_norm ? [x.existing.primary_email_norm] : [],
              });
              identitySyncEntries.push({
                personId: after.id,
                primaryEmail: after.primary_email_norm,
                secondaryEmails: extracted.secondaryEmails,
                previousPrimaryEmail: x.existing.primary_email_norm,
                source: `migration:${input.source}`,
              });
              for (const secCompanyId of x.person.secondaryCompanyIds) {
                if (secCompanyId === after.company_id) continue;
                queueSecondaryLink({
                  relationSlug: 'associated_company',
                  sourceObjectSlug: 'person',
                  sourceRecordId: after.id,
                  targetObjectSlug: 'company',
                  targetRecordId: secCompanyId,
                  role: 'secondary',
                  metadata: { migrated_from: input.source, import_batch_id: importBatchId },
                });
              }
              if (after.consent_state === 'withdrawn') {
                withdrawnTargets.push({
                  id: after.id,
                  email: after.primary_email_norm ?? x.existing.primary_email_norm ?? after.id,
                  prevConsent: x.existing.consent_state,
                  newlyWithdrawn: x.existing.consent_state !== 'withdrawn',
                  extraEmails: extracted.allEmails,
                });
              }
              auditObjSlugs.push('person');
              auditRecIds.push(after.id);
              auditActions.push('record.updated');
              auditChanges.push(
                JSON.stringify({
                  import_batch_id: importBatchId,
                  migration_source: input.source,
                  before: {
                    first_name: x.existing.first_name,
                    last_name: x.existing.last_name,
                    primary_email_norm: x.existing.primary_email_norm,
                    title: x.existing.title,
                    company_id: x.existing.company_id,
                    consent_state: x.existing.consent_state,
                  },
                  after: {
                    first_name: after.first_name,
                    last_name: after.last_name,
                    primary_email_norm: after.primary_email_norm,
                    title: after.title,
                    company_id: after.company_id,
                    consent_state: after.consent_state,
                  },
                }),
              );
            }
          }

          if (peopleToInsert.length > 0) {
            assertNetNewQuota(peopleToInsert.length);
            const insertExtracted = peopleToInsert.map((x) =>
              extractPersonEmailIdentities({
                primary_email_norm: x.person.primary_email_norm,
                emails_json: x.person.emails_json,
                custom_fields: x.person.custom_fields,
              }),
            );
            const res = await client.query<{
              id: string;
              first_name: string | null;
              last_name: string | null;
              primary_email_norm: string;
              title: string | null;
              company_id: string | null;
              consent_state: MigrationConsentState;
              ext_id: string | null;
              inserted: boolean;
            }>(
              `INSERT INTO public.crm_people
                (org_id, first_name, last_name, primary_email_norm, emails_json, phones_json, title, company_id, owner_id, visibility_scope, consent_state, custom_fields)
               SELECT $1, u.first_name, u.last_name, u.email, u.emails_json, u.phones_json, u.title, u.company_id, u.owner_id, 'org', u.consent_state, u.custom_fields
               FROM unnest(
                 $2::text[], $3::text[], $4::text[], $5::text[], $6::uuid[], $7::text[], $8::text[], $9::jsonb[], $11::jsonb[], $12::jsonb[]
               ) AS u(first_name, last_name, email, title, company_id, owner_id, consent_state, custom_fields, emails_json, phones_json)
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
                 phones_json = COALESCE((
                   SELECT jsonb_agg(v ORDER BY first_ord)
                   FROM (
                     SELECT v, min(ord) AS first_ord
                     FROM jsonb_array_elements_text(
                       (CASE WHEN jsonb_typeof(public.crm_people.phones_json) = 'array' THEN public.crm_people.phones_json ELSE '[]'::jsonb END) ||
                       (CASE WHEN jsonb_typeof(EXCLUDED.phones_json) = 'array' THEN EXCLUDED.phones_json ELSE '[]'::jsonb END)
                     ) WITH ORDINALITY AS t(v, ord)
                     WHERE btrim(v) <> ''
                     GROUP BY v
                   ) dedup
                 ), '[]'::jsonb),
                 title = COALESCE(EXCLUDED.title, public.crm_people.title),
                 company_id = COALESCE(EXCLUDED.company_id, public.crm_people.company_id),
                 consent_state = CASE
                   WHEN public.crm_people.consent_state = 'withdrawn' THEN 'withdrawn'
                   WHEN EXCLUDED.consent_state = 'withdrawn' THEN 'withdrawn'
                   WHEN EXCLUDED.consent_state = 'granted' THEN 'granted'
                   ELSE public.crm_people.consent_state
                 END,
                 custom_fields = CASE
                   WHEN EXCLUDED.custom_fields ? 'external_refs' THEN
                     (public.crm_people.custom_fields || EXCLUDED.custom_fields) ||
                     jsonb_build_object(
                       'external_refs',
                       COALESCE(public.crm_people.custom_fields->'external_refs', '{}'::jsonb) ||
                       COALESCE(EXCLUDED.custom_fields->'external_refs', '{}'::jsonb)
                     )
                   ELSE public.crm_people.custom_fields || EXCLUDED.custom_fields
                 END,
                 updated_at = now()
               RETURNING id, first_name, last_name, primary_email_norm, title, company_id, consent_state,
                         custom_fields->'external_refs'->>$10 AS ext_id, (xmax = 0) AS inserted`,
              [
                ctx.orgId,
                peopleToInsert.map((x) => x.person.first_name),
                peopleToInsert.map((x) => x.person.last_name),
                peopleToInsert.map((x) => x.person.primary_email_norm!),
                peopleToInsert.map((x) => x.person.title),
                peopleToInsert.map((x) => x.person.explicitCompanyId ?? x.person.fallbackCompanyId),
                peopleToInsert.map((x) => x.person.owner_id ?? migCtx.actorId),
                peopleToInsert.map((x) => x.effectiveConsent),
                peopleToInsert.map((x) => JSON.stringify(x.person.custom_fields)),
                extRefKey,
                insertExtracted.map((ex) => JSON.stringify(ex.allEmails)),
                peopleToInsert.map((x) => JSON.stringify(x.person.phones_json)),
              ],
            );
            const extractedByPrimary = new Map<string, ReturnType<typeof extractPersonEmailIdentities>>();
            peopleToInsert.forEach((x, idx) => {
              if (x.person.primary_email_norm) {
                extractedByPrimary.set(x.person.primary_email_norm.toLowerCase(), insertExtracted[idx]!);
              }
            });
            for (const r of res.rows) {
              if (r.inserted) netInsertedRecords += 1;
              personIdByEmail.set(r.primary_email_norm.toLowerCase(), r.id);
              if (r.ext_id) personIdByExtId.set(r.ext_id, r.id);
              const extracted = extractedByPrimary.get(r.primary_email_norm.toLowerCase());
              identitySyncEntries.push({
                personId: r.id,
                primaryEmail: r.primary_email_norm,
                secondaryEmails: extracted?.secondaryEmails ?? [],
                source: `migration:${input.source}`,
              });
              if (r.consent_state === 'withdrawn') {
                withdrawnTargets.push({
                  id: r.id,
                  email: r.primary_email_norm,
                  prevConsent: null,
                  newlyWithdrawn: true,
                  extraEmails: extracted?.allEmails ?? [r.primary_email_norm],
                });
              }
              auditObjSlugs.push('person');
              auditRecIds.push(r.id);
              auditActions.push(r.inserted ? 'record.created' : 'record.updated');
              auditChanges.push(
                JSON.stringify({
                  import_batch_id: importBatchId,
                  migration_source: input.source,
                  before: null,
                  after: {
                    first_name: r.first_name,
                    last_name: r.last_name,
                    primary_email_norm: r.primary_email_norm,
                    title: r.title,
                    company_id: r.company_id,
                    consent_state: r.consent_state,
                  },
                }),
              );
            }
            for (const x of peopleToInsert) {
              if (x.person.secondaryCompanyIds.length === 0 || !x.person.primary_email_norm) continue;
              const insertedId = personIdByEmail.get(x.person.primary_email_norm.toLowerCase());
              if (!insertedId) continue;
              const primaryCoId = x.person.explicitCompanyId ?? x.person.fallbackCompanyId;
              for (const secCompanyId of x.person.secondaryCompanyIds) {
                if (secCompanyId === primaryCoId) continue;
                queueSecondaryLink({
                  relationSlug: 'associated_company',
                  sourceObjectSlug: 'person',
                  sourceRecordId: insertedId,
                  targetObjectSlug: 'company',
                  targetRecordId: secCompanyId,
                  role: 'secondary',
                  metadata: { migrated_from: input.source, import_batch_id: importBatchId },
                });
              }
            }
          }

          if (identitySyncEntries.length > 0) {
            await syncContactEmailIdentitiesTx(client, ctx.orgId, identitySyncEntries);
          }

          // Bulk operational opt-out side effects matching withdraw-consent.ts (zero N+1 queries)
          if (withdrawnTargets.length > 0) {
            const withdrawnIds = withdrawnTargets.map((w) => w.id);
            const reason = `migration_opt_out:${input.source}`;
            const extraEmailsByPersonId = new Map<string, string[]>();
            for (const w of withdrawnTargets) {
              const prev = extraEmailsByPersonId.get(w.id) ?? [];
              extraEmailsByPersonId.set(w.id, [...new Set([...prev, ...w.extraEmails])]);
            }
            await suppressAllPersonEmailsTx(client, ctx.orgId, withdrawnIds, {
              reason: 'consent_withdrawn',
              provenance: reason,
              extraEmailsByPersonId,
            });

            const expiredPropsRes = await client.query<{ id: string; person_id: string }>(
              `UPDATE public.crm_agent_proposals
               SET status = 'expired', updated_at = now()
               WHERE org_id = $1 AND person_id = ANY($2::uuid[]) AND status = 'pending'
                 AND (kind IN ('reply_response', 'cadence_send') OR payload_json ? 'from_email')
               RETURNING id, person_id`,
              [ctx.orgId, withdrawnIds],
            );
            const stoppedCadencesRes = await client.query<{ id: string; person_id: string }>(
              `UPDATE public.crm_cadence_runs
               SET status = 'stopped_consent',
                   stopped_reason = $2,
                   updated_at = now()
               WHERE person_id = ANY($1::uuid[]) AND status = 'active'
               RETURNING id, person_id`,
              [withdrawnIds, reason],
            );

            const expiredByPerson = new Map<string, string[]>();
            for (const row of expiredPropsRes.rows) {
              const list = expiredByPerson.get(row.person_id) ?? [];
              list.push(row.id);
              expiredByPerson.set(row.person_id, list);
            }
            const stoppedByPerson = new Map<string, string[]>();
            for (const row of stoppedCadencesRes.rows) {
              const list = stoppedByPerson.get(row.person_id) ?? [];
              list.push(row.id);
              stoppedByPerson.set(row.person_id, list);
            }

            const toLog = withdrawnTargets.filter(
              (w) =>
                w.newlyWithdrawn ||
                (stoppedByPerson.get(w.id)?.length ?? 0) > 0 ||
                (expiredByPerson.get(w.id)?.length ?? 0) > 0,
            );
            if (toLog.length > 0) {
              await client.query(
                `INSERT INTO public.crm_activities
                   (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id)
                 SELECT $1, 'person', u.person_id, 'note', u.summary, $4, $5
                 FROM unnest($2::uuid[], $3::text[]) AS u(person_id, summary)`,
                [
                  ctx.orgId,
                  toLog.map((w) => w.id),
                  toLog.map((w) => {
                    const stoppedCount = stoppedByPerson.get(w.id)?.length ?? 0;
                    return `Auto-enforced opt-out compliance (migration ${input.source}, batch ${importBatchId}): consent set to 'withdrawn' (${stoppedCount} active cadence(s) stopped)`;
                  }),
                  migCtx.actorKind,
                  migCtx.actorId,
                ],
              );
              for (const w of toLog) {
                auditObjSlugs.push('person');
                auditRecIds.push(w.id);
                auditActions.push('person.consent_withdrawn');
                auditChanges.push(
                  JSON.stringify({
                    import_batch_id: importBatchId,
                    migration_source: input.source,
                    consent_state: { before: w.prevConsent, after: 'withdrawn' },
                    stopped_cadence_ids: stoppedByPerson.get(w.id) ?? [],
                    expired_proposal_ids: expiredByPerson.get(w.id) ?? [],
                    reason,
                  }),
                );
              }
            }
          }
          // Persist address-level conflict suppressions unconditionally so withdrawn addresses
          // from skipped or consent-conflicting rows can NEVER escape suppression.
          const conflictSuppressedEmails = [...batchConflictWithdrawnEmails].sort();
          if (conflictSuppressedEmails.length > 0) {
            await recordEmailSuppressionsTx(
              client,
              ctx.orgId,
              conflictSuppressedEmails.map((em) => ({
                email: em,
                reason: 'unsubscribe',
                sourcePersonId: personIdByEmail.get(em) ?? existingPersonByEmail.get(em)?.id ?? null,
                provenance: 'incumbent_migration_conflict_suppression',
              })),
            );
            const forcedWithdrawnRes = await client.query<{ id: string }>(
              `UPDATE public.crm_people p
               SET consent_state = 'withdrawn', updated_at = now()
               WHERE p.archived_at IS NULL
                 AND p.consent_state <> 'withdrawn'
                 AND (
                   p.primary_email_norm = ANY($1::text[])
                   OR (
                     jsonb_typeof(p.emails_json) = 'array'
                     AND EXISTS (
                       SELECT 1 FROM jsonb_array_elements_text(p.emails_json) AS el(val)
                       WHERE lower(btrim(el.val)) = ANY($1::text[])
                     )
                   )
                   OR EXISTS (
                     SELECT 1 FROM public.crm_contact_email_identities i
                     WHERE i.person_id = p.id AND i.email_norm = ANY($1::text[])
                   )
                 )
               RETURNING p.id`,
              [conflictSuppressedEmails],
            );
            const forcedIds = forcedWithdrawnRes.rows.map((r) => r.id);
            if (forcedIds.length > 0) {
              await client.query(
                `UPDATE public.crm_cadence_runs
                 SET status = 'stopped_consent',
                     stopped_reason = 'incumbent_migration_conflict_suppression',
                     updated_at = now()
                 WHERE person_id = ANY($1::uuid[]) AND status = 'active'`,
                [forcedIds],
              );
            }
          }
        }
      }

      const missingPersonEmails = new Set<string>();
      const missingPersonExtIds = new Set<string>();
      for (const d of bundle.deals) {
        for (const pid of asStringList(d.associated_contact_ids)) {
          if (!personIdByExtId.has(pid)) missingPersonExtIds.add(pid);
        }
        const email = normalizeEmail(d.contact_email);
        if (email && !personIdByEmail.has(email)) missingPersonEmails.add(email);
      }
      if (missingPersonEmails.size > 0 || missingPersonExtIds.size > 0) {
        const existingPeople = await client.query<{
          id: string;
          primary_email_norm: string | null;
          ext_id: string | null;
        }>(
          `SELECT id, primary_email_norm, custom_fields->'external_refs'->>$1 AS ext_id
           FROM public.crm_people
           WHERE archived_at IS NULL
             AND (
               (cardinality($2::text[]) > 0 AND primary_email_norm = ANY($2::text[]))
               OR (cardinality($3::text[]) > 0 AND custom_fields->'external_refs'->>$1 = ANY($3::text[]))
             )
           ORDER BY created_at ASC`,
          [extRefKey, [...missingPersonEmails], [...missingPersonExtIds]],
        );
        for (const r of existingPeople.rows) {
          if (r.primary_email_norm) {
            const email = r.primary_email_norm.toLowerCase();
            if (!personIdByEmail.has(email)) personIdByEmail.set(email, r.id);
          }
          if (r.ext_id && !personIdByExtId.has(r.ext_id)) {
            personIdByExtId.set(r.ext_id, r.id);
          }
        }
      }

      // =====================================================================
      // 3. DEALS (Non-destructive updates, authoritative ext_id, conflicts, stage prob)
      // =====================================================================
      let dealsCreated = 0;
      let dealsUpdated = 0;

      if (bundle.deals.length > 0) {
        const defaultPipeline = resolvedPipelineSlug ?? 'sales';

        const resolveStageAndProb = (
          pipelineSlug: string,
          stageSlug: string,
          status: 'open' | 'won' | 'lost',
          sourceStage?: string,
        ): { stageSlug: string; status: 'open' | 'won' | 'lost'; probabilityBps: number } => {
          const pStages = stagesByPipeline.get(pipelineSlug) ?? [];
          const resolved = resolveImportedDealStage(
            { stageSlug, status, rawStage: sourceStage, pipelineSlug, stageMap: input.stageMap },
            pStages,
          );
          const stageMeta = pStages.find((s) => s.slug === resolved.stageSlug);
          return {
            stageSlug: resolved.stageSlug,
            status: resolved.status,
            probabilityBps: deriveImportedDealProbabilityBps(resolved.status, stageMeta?.probability_bps),
          };
        };

        interface PreparedDeal {
          source_row_index: number;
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
          ext_id: string | null;
          has_pipeline: boolean;
          has_stage: boolean;
          has_amount: boolean;
          has_currency: boolean;
          has_probability: boolean;
          has_close_date: boolean;
          custom_fields: Record<string, unknown>;
        }

        const mergeDeal = (prev: PreparedDeal, next: PreparedDeal): PreparedDeal => ({
          source_row_index: prev.source_row_index,
          title: next.title || prev.title,
          pipeline_slug: next.has_pipeline ? next.pipeline_slug : (prev.has_pipeline ? prev.pipeline_slug : next.pipeline_slug ?? prev.pipeline_slug),
          stage_slug: next.has_stage ? next.stage_slug : prev.stage_slug,
          status: next.has_stage ? next.status : prev.status,
          source_stage: next.has_stage ? next.source_stage : prev.source_stage,
          stage_warning_deferred: next.has_stage ? next.stage_warning_deferred : prev.stage_warning_deferred,
          amount_cents: next.has_amount ? next.amount_cents : prev.amount_cents,
          currency: next.has_currency ? next.currency : prev.currency,
          currency_explicit: prev.currency_explicit || next.currency_explicit,
          raw_amount_text: next.has_amount ? next.raw_amount_text : prev.raw_amount_text,
          amount_is_minor_units: next.has_amount ? next.amount_is_minor_units : prev.amount_is_minor_units,
          amount_deferred_error: next.has_amount ? next.amount_deferred_error : prev.amount_deferred_error,
          probability_bps: next.has_probability ? next.probability_bps : prev.probability_bps,
          close_date: next.has_close_date ? next.close_date : prev.close_date,
          company_id: next.company_id ?? prev.company_id,
          dry_company_key: next.dry_company_key ?? prev.dry_company_key,
          secondaryCompanyIds: mergeUniqueIds(prev.secondaryCompanyIds, next.secondaryCompanyIds),
          person_id: next.person_id ?? prev.person_id,
          secondaryPersonIds: mergeUniqueIds(prev.secondaryPersonIds, next.secondaryPersonIds),
          ext_id: next.ext_id ?? prev.ext_id,
          has_pipeline: prev.has_pipeline || next.has_pipeline,
          has_stage: prev.has_stage || next.has_stage,
          has_amount: prev.has_amount || next.has_amount,
          has_currency: prev.has_currency || next.has_currency,
          has_probability: prev.has_probability || next.has_probability,
          has_close_date: prev.has_close_date || next.has_close_date,
          custom_fields: {
            ...mergeObj(prev.custom_fields, next.custom_fields),
            ...(prev.custom_fields.external_refs || next.custom_fields.external_refs
              ? { external_refs: mergeObj(prev.custom_fields.external_refs, next.custom_fields.external_refs) }
              : {}),
          },
        });

        const dedupedDeals = new Map<string, PreparedDeal>();
        const keyedDealGroups = new Map<string, PreparedDeal[]>();
        const unkeyedBatchTitleGroups = new Map<string, { title: string; count: number }>();
        for (let rowIdx = 0; rowIdx < bundle.deals.length; rowIdx++) {
          const d = bundle.deals[rowIdx]!;
          const title = String(d.title ?? 'Untitled Deal').trim() || 'Untitled Deal';
          const assocCompanyIds = asStringList(d.associated_company_ids);
          const assocContactIds = asStringList(d.associated_contact_ids);
          const resolvedAssocCompanyIds: string[] = [];
          const unresolvedAssocCompanyIds: string[] = [];
          let assocDryCompanyKey: string | undefined;
          for (const cid of assocCompanyIds) {
            const foundId = companyIdByExtId.get(cid);
            if (foundId) {
              if (!resolvedAssocCompanyIds.includes(foundId)) resolvedAssocCompanyIds.push(foundId);
              continue;
            }
            const dryKey = dryCompanyKeyByExtId.get(cid);
            if (dryKey) {
              if (!assocDryCompanyKey) assocDryCompanyKey = dryKey;
              continue;
            }
            unresolvedAssocCompanyIds.push(cid);
          }
          const assocCompanyId = resolvedAssocCompanyIds[0];
          const secondaryCompanyIds = resolvedAssocCompanyIds.slice(1);
          if (unresolvedAssocCompanyIds.length > 0) {
            warnings.push(
              `${input.source}: unresolved associated company ID(s) "${unresolvedAssocCompanyIds.join(', ')}" for deal "${title}" (additional_associations_unlinked=${unresolvedAssocCompanyIds.length})`,
            );
          }

          const resolvedAssocPersonIds: string[] = [];
          const unresolvedAssocPersonIds: string[] = [];
          for (const pid of assocContactIds) {
            const foundId = personIdByExtId.get(pid);
            if (foundId) {
              if (!resolvedAssocPersonIds.includes(foundId)) resolvedAssocPersonIds.push(foundId);
              continue;
            }
            if (dryPersonKeyByExtId.has(pid)) {
              continue;
            }
            unresolvedAssocPersonIds.push(pid);
          }
          const assocPersonId = resolvedAssocPersonIds[0];
          const secondaryPersonIds = resolvedAssocPersonIds.slice(1);
          if (unresolvedAssocPersonIds.length > 0) {
            warnings.push(
              `${input.source}: unresolved associated contact ID(s) "${unresolvedAssocPersonIds.join(', ')}" for deal "${title}" (additional_associations_unlinked=${unresolvedAssocPersonIds.length})`,
            );
          }

          const compDom = normalizeDomain(d.company_domain);
          const lowerCompName = typeof d.company_name === 'string' ? d.company_name.trim().toLowerCase() : '';
          const companyId =
            assocCompanyId ??
            (compDom ? companyIdByDomain.get(compDom) : undefined) ??
            (lowerCompName ? companyIdByName.get(lowerCompName) : undefined) ??
            null;
          const dryCompanyKey = companyId
            ? null
            : assocDryCompanyKey ??
              (compDom ? dryCompanyKeyByDomain.get(compDom) : undefined) ??
              (lowerCompName ? dryCompanyKeyByName.get(lowerCompName) : undefined) ??
              null;
          const contactEmail = normalizeEmail(d.contact_email);
          const personId =
            assocPersonId ??
            (contactEmail ? (personIdByEmail.get(contactEmail) ?? null) : null);
          const refs = mergeObj(d.external_refs, undefined);
          const extId = typeof refs[extRefKey] === 'string' && refs[extRefKey].trim() ? refs[extRefKey].trim() : null;
          const customFields = withExternalRefsInCustomFields(d.custom_fields, d.external_refs);
          if (typeof d.deal_type === 'string' && d.deal_type.trim()) {
            customFields.deal_type = d.deal_type.trim();
          }
          if (typeof d.description === 'string' && d.description.trim()) {
            customFields.description = d.description.trim();
          }
          if (typeof d.source_owner_id === 'string' && d.source_owner_id.trim()) {
            customFields.source_owner_id = d.source_owner_id.trim();
          }
          const present = mergePresentFields(d.present_fields, undefined);

          const rawCurrencyStr = typeof d.currency === 'string' ? d.currency.trim().toUpperCase() : '';
          if (rawCurrencyStr && !isValidIsoCurrency(rawCurrencyStr)) {
            conflicts.push({
              object: 'deal',
              reason: 'invalid_currency',
              incoming_title: title,
              incoming_external_id: extId,
              incoming_currency: rawCurrencyStr,
              company_id: companyId,
              matched_ids: [],
              existing_external_ids: [],
              action: 'skipped',
            });
            warnings.push(
              `${input.source}: quarantined deal "${title}" with invalid currency "${rawCurrencyStr}" (skipped; not coerced to USD)`,
            );
            continue;
          }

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

          const rawStatus = d.status === 'won' || d.status === 'lost' ? d.status : (d.status === 'open' ? 'open' : null);
          const prepared: PreparedDeal = {
            source_row_index: rowIdx,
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
            company_id: companyId,
            dry_company_key: dryCompanyKey,
            secondaryCompanyIds,
            person_id: personId,
            secondaryPersonIds,
            ext_id: extId,
            has_pipeline: hasPipeline,
            has_stage: hasStage,
            has_amount: hasAmount,
            has_currency: hasCurrency,
            has_probability: hasProbability,
            has_close_date: hasCloseDate,
            custom_fields: customFields,
          };

          // Authoritative external IDs group by ext_id for order-independent conflict verification;
          // unkeyed deal rows each keep a unique source-row key so duplicate deal titles never silently collapse.
          if (extId) {
            const list = keyedDealGroups.get(extId) ?? [];
            list.push(prepared);
            keyedDealGroups.set(extId, list);
          } else {
            dedupedDeals.set(`row:${rowIdx}`, prepared);
            const titleGroupKey = `${companyId ?? dryCompanyKey ?? ''}::${title.toLowerCase()}`;
            const existingGroup = unkeyedBatchTitleGroups.get(titleGroupKey);
            if (existingGroup) {
              existingGroup.count += 1;
            } else {
              unkeyedBatchTitleGroups.set(titleGroupKey, { title, count: 1 });
            }
          }
        }

        // Order-independent reconciliation for duplicate keyed vendor deal rows:
        // (amount, currency) is ONE indivisible commercial value, and (pipeline, stage, status, close_date, probability)
        // is ONE coherent lifecycle state. Identical or strictly complementary rows (e.g. one row supplies
        // an unqualified amount and another supplies the sole currency or association with zero contradicting
        // values) merge cleanly in any order; ANY contradictory currency, amount, lifecycle state, or title
        // quarantines the deal with DUPLICATE_DEAL_CONFLICT and emits ZERO bogus deal.
        const canonicalDealStageKey = (d: PreparedDeal): string =>
          `${d.stage_slug ?? ''}::${d.status ?? ''}::${d.stage_warning_deferred ? (d.source_stage?.trim().toLowerCase() ?? '') : ''}`;

        const canonicalAmountKeyUnderCurrency = (d: PreparedDeal, agreedCurrency: string | undefined): string => {
          if (d.raw_amount_text !== null) {
            const parsed = parseCanonicalMoney({
              rawAmount: d.raw_amount_text,
              rawCurrency: agreedCurrency,
              numberFormat: input.numberFormat,
              alreadyMinorUnits: d.amount_is_minor_units,
            });
            if (parsed.ok && parsed.minorUnits !== undefined) {
              return `minor:${parsed.minorUnits}`;
            }
            return `raw:${d.raw_amount_text.trim()}:${d.amount_is_minor_units ? 'minor' : 'major'}`;
          }
          return `minor:${d.amount_cents ?? 'null'}`;
        };

        for (const [extId, group] of keyedDealGroups.entries()) {
          if (group.length === 1) {
            dedupedDeals.set(`ext:${extId}`, group[0]!);
            continue;
          }

          const conflictingFields = new Set<string>();

          // 1. Indivisible commercial value (amount, currency):
          //    - Any two distinct explicit currencies (e.g. USD vs JPY, even if one row omits Amount) -> CONFLICT
          //    - Any two amount-bearing rows that evaluate to different amounts under the agreed currency -> CONFLICT
          const currencyRows = group.filter((r) => r.has_currency && r.currency);
          const explicitCurrencies = new Set(currencyRows.map((r) => r.currency!));
          const agreedCurrency = explicitCurrencies.size === 1 ? [...explicitCurrencies][0] : undefined;
          const amountRows = group.filter((r) => r.has_amount);
          const distinctAmountKeys = new Set(
            amountRows.map((r) => canonicalAmountKeyUnderCurrency(r, agreedCurrency)),
          );
          if (explicitCurrencies.size > 1 || distinctAmountKeys.size > 1) {
            conflictingFields.add('commercial_value');
          }

          // 2. Coherent lifecycle state (pipeline, stage, status, close_date, probability_bps)
          const distinctPipelines = new Set(
            group.filter((r) => r.has_pipeline && r.pipeline_slug).map((r) => r.pipeline_slug!),
          );
          const distinctStages = new Set(group.filter((r) => r.has_stage).map(canonicalDealStageKey));
          const distinctCloseDates = new Set(
            group.filter((r) => r.has_close_date && r.close_date).map((r) => r.close_date!),
          );
          const distinctProbs = new Set(
            group.filter((r) => r.has_probability && r.probability_bps !== null).map((r) => r.probability_bps!),
          );
          if (
            distinctPipelines.size > 1 ||
            distinctStages.size > 1 ||
            distinctCloseDates.size > 1 ||
            distinctProbs.size > 1
          ) {
            conflictingFields.add('lifecycle_state');
          }

          // 3. Deal title consistency (excluding blank/placeholder titles)
          const distinctTitles = [
            ...new Set(
              group
                .map((r) => r.title.trim())
                .filter((t) => Boolean(t) && t !== 'Untitled Deal'),
            ),
          ].sort();
          if (distinctTitles.length > 1) {
            conflictingFields.add('title');
          }

          if (conflictingFields.size > 0) {
            const sortedConflictingFields = [...conflictingFields].sort();
            const sourceRowIndices = group.map((r) => r.source_row_index).sort((a, b) => a - b);
            const competingValues = group
              .map((r) => ({
                title: r.title,
                amount_cents: r.has_amount ? r.amount_cents : null,
                raw_amount: r.raw_amount_text,
                currency: r.has_currency ? r.currency : null,
                pipeline_slug: r.has_pipeline ? r.pipeline_slug : null,
                stage_slug: r.has_stage ? r.stage_slug : null,
                status: r.has_stage ? r.status : null,
                source_stage: r.source_stage ?? null,
                close_date: r.has_close_date ? r.close_date : null,
                probability_bps: r.has_probability ? r.probability_bps : null,
              }))
              .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
            const incomingTitle = distinctTitles.length > 0 ? distinctTitles.join(' | ') : group[0]!.title;
            const proposedResolution = `Resolve conflicting duplicate rows for deal Record ID "${extId}" so commercial value (amount, currency) and lifecycle state (pipeline, stage, status, close_date) agree before re-importing.`;
            const msg = `${input.source}: quarantined duplicate deal Record ID "${extId}" due to contradictory ${sortedConflictingFields.join(', ')} across ${group.length} rows (DUPLICATE_DEAL_CONFLICT)`;
            conflicts.push({
              object: 'deal',
              reason: 'duplicate_deal_conflict',
              code: 'DUPLICATE_DEAL_CONFLICT',
              incoming_title: incomingTitle,
              incoming_external_id: extId,
              source_row_indices: sourceRowIndices,
              competing_values: competingValues,
              conflicting_fields: sortedConflictingFields,
              proposed_resolution: proposedResolution,
              message: msg,
              matched_ids: [],
              existing_external_ids: [extId],
              action: 'skipped',
            });
            warnings.push(msg);
            continue;
          }

          // Compatible (identical or strictly complementary) duplicate rows: merge order-independently
          const amountSource =
            amountRows.find((r) => r.raw_amount_text !== null && r.amount_deferred_error === null) ??
            amountRows.find((r) => r.raw_amount_text !== null) ??
            amountRows[0];
          const currencySource = currencyRows[0];
          const pipelineSource = group.find((r) => r.has_pipeline && r.pipeline_slug);
          const stageSource = group.find((r) => r.has_stage);
          const closeDateSource = group.find((r) => r.has_close_date && r.close_date);
          const probSource = group.find((r) => r.has_probability && r.probability_bps !== null);
          const allCompanyIds = [
            ...new Set(
              group.flatMap((r) => [
                ...(r.company_id ? [r.company_id] : []),
                ...r.secondaryCompanyIds,
              ]),
            ),
          ].sort();
          const allDryCompanyKeys = [
            ...new Set(group.map((r) => r.dry_company_key).filter((v): v is string => Boolean(v))),
          ].sort();
          const allPersonIds = [
            ...new Set(
              group.flatMap((r) => [
                ...(r.person_id ? [r.person_id] : []),
                ...r.secondaryPersonIds,
              ]),
            ),
          ].sort();
          const mergedCustomFields: Record<string, unknown> = {};
          const mergedExternalRefs: Record<string, unknown> = {};
          const sortedForCustomFields = [...group].sort((a, b) =>
            JSON.stringify(a.custom_fields).localeCompare(JSON.stringify(b.custom_fields)),
          );
          for (const r of sortedForCustomFields) {
            for (const [k, v] of Object.entries(r.custom_fields)) {
              if (k === 'external_refs' && v && typeof v === 'object' && !Array.isArray(v)) {
                Object.assign(mergedExternalRefs, v as Record<string, unknown>);
              } else if (v !== undefined && !(k in mergedCustomFields)) {
                mergedCustomFields[k] = v;
              }
            }
          }
          if (Object.keys(mergedExternalRefs).length > 0) {
            mergedCustomFields.external_refs = mergedExternalRefs;
          }

          dedupedDeals.set(`ext:${extId}`, {
            source_row_index: Math.min(...group.map((r) => r.source_row_index)),
            title: distinctTitles[0] ?? group[0]!.title,
            pipeline_slug: pipelineSource?.pipeline_slug ?? group.find((r) => r.pipeline_slug)?.pipeline_slug ?? null,
            stage_slug: stageSource?.stage_slug ?? null,
            status: stageSource?.status ?? null,
            source_stage: stageSource?.source_stage,
            stage_warning_deferred: stageSource?.stage_warning_deferred ?? false,
            amount_cents: amountSource ? amountSource.amount_cents : null,
            currency: currencySource ? currencySource.currency : null,
            currency_explicit: Boolean(currencySource?.currency_explicit),
            raw_amount_text: amountSource ? amountSource.raw_amount_text : null,
            amount_is_minor_units: Boolean(amountSource?.amount_is_minor_units),
            amount_deferred_error: amountSource ? amountSource.amount_deferred_error : null,
            probability_bps: probSource?.probability_bps ?? null,
            close_date: closeDateSource?.close_date ?? null,
            company_id: allCompanyIds[0] ?? null,
            dry_company_key: allCompanyIds.length > 0 ? null : (allDryCompanyKeys[0] ?? null),
            secondaryCompanyIds: allCompanyIds.slice(1),
            person_id: allPersonIds[0] ?? null,
            secondaryPersonIds: allPersonIds.slice(1),
            ext_id: extId,
            has_pipeline: Boolean(pipelineSource),
            has_stage: Boolean(stageSource),
            has_amount: Boolean(amountSource),
            has_currency: Boolean(currencySource),
            has_probability: Boolean(probSource),
            has_close_date: Boolean(closeDateSource),
            custom_fields: mergedCustomFields,
          });
        }

        for (const group of unkeyedBatchTitleGroups.values()) {
          if (group.count > 1) {
            warnings.push(
              `${input.source}: preserved ${group.count} unkeyed deals with duplicate title "${group.title}" as distinct records (supply a Record ID / external_id to match or update existing deals)`,
            );
          }
        }

        const preparedDeals = [...dedupedDeals.values()].sort((a, b) => a.source_row_index - b.source_row_index);
        const lookupDealExtIds = [...new Set(preparedDeals.map((d) => d.ext_id).filter((v): v is string => Boolean(v)))];
        const lookupDealTitles = [...new Set(preparedDeals.filter((d) => !d.ext_id).map((d) => d.title.toLowerCase()))];

        interface ExistingDealRow {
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
          company_id: string | null;
          primary_person_id: string | null;
          ext_id: string | null;
          external_refs: Record<string, unknown> | null;
        }
        const existingDealsRes =
          lookupDealExtIds.length > 0 || lookupDealTitles.length > 0
            ? await client.query<ExistingDealRow>(
                `SELECT id, title, pipeline_slug, stage_slug, status, forecast_category, amount_cents::text, currency,
                        probability_bps, close_date::text,
                        CASE WHEN won_at IS NOT NULL THEN to_char(won_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') ELSE NULL END AS won_date,
                        company_id, primary_person_id,
                        custom_fields->'external_refs'->>$1 AS ext_id,
                        CASE
                          WHEN jsonb_typeof(custom_fields->'external_refs') = 'object'
                            AND custom_fields->'external_refs' <> '{}'::jsonb
                          THEN custom_fields->'external_refs'
                          ELSE NULL
                        END AS external_refs
                 FROM public.crm_deals
                 WHERE archived_at IS NULL
                   AND (
                     (cardinality($2::text[]) > 0 AND custom_fields->'external_refs'->>$1 = ANY($2::text[]))
                     OR (cardinality($3::text[]) > 0 AND lower(title) = ANY($3::text[]))
                   )
                 ORDER BY created_at ASC`,
                [extRefKey, lookupDealExtIds, lookupDealTitles],
              )
            : { rows: [] as ExistingDealRow[] };

        const existingDealByExtId = new Map<string, ExistingDealRow[]>();
        const existingDealsByCompanyTitle = new Map<string, ExistingDealRow[]>();
        for (const row of existingDealsRes.rows) {
          if (row.ext_id) {
            const list = existingDealByExtId.get(row.ext_id) ?? [];
            list.push(row);
            existingDealByExtId.set(row.ext_id, list);
          }
          const ctKey = `${row.company_id ?? ''}::${row.title.toLowerCase()}`;
          const ctList = existingDealsByCompanyTitle.get(ctKey) ?? [];
          ctList.push(row);
          existingDealsByCompanyTitle.set(ctKey, ctList);
        }

        const dealsToUpdateById = new Map<string, { existing: ExistingDealRow; deal: PreparedDeal }>();
        const dealsToInsert: PreparedDeal[] = [];

        const stageDealUpdate = (existing: ExistingDealRow, deal: PreparedDeal) => {
          const prev = dealsToUpdateById.get(existing.id);
          dealsToUpdateById.set(existing.id, {
            existing,
            deal: prev ? mergeDeal(prev.deal, deal) : deal,
          });
        };

        for (const deal of preparedDeals) {
          if (deal.ext_id) {
            // Authoritative external ID: NEVER fall back to (company_id, lower(title))
            const extMatches = existingDealByExtId.get(deal.ext_id) ?? [];
            if (extMatches.length === 1) {
              stageDealUpdate(extMatches[0]!, deal);
            } else if (extMatches.length > 1) {
              const action = confirmAmbiguous ? 'updated_confirmed' : 'skipped';
              conflicts.push({
                object: 'deal',
                reason: 'multiple_external_id_matches',
                incoming_title: deal.title,
                incoming_external_id: deal.ext_id,
                company_id: deal.company_id,
                matched_ids: extMatches.map((r) => r.id),
                existing_external_ids: extMatches.map((r) => r.ext_id).filter((v): v is string => Boolean(v)),
                action,
              });
              warnings.push(
                `${input.source}: deal external ID "${deal.ext_id}" matched ${extMatches.length} existing deals (${action})`,
              );
              if (confirmAmbiguous) stageDealUpdate(extMatches[0]!, deal);
            } else {
              dealsToInsert.push(deal);
            }
            continue;
          }

          // Incoming deal has NO external ID
          const ctGroupKey = `${deal.company_id ?? deal.dry_company_key ?? ''}::${deal.title.toLowerCase()}`;
          const batchUnkeyedCount = unkeyedBatchTitleGroups.get(ctGroupKey)?.count ?? 1;
          const candidates = deal.dry_company_key
            ? []
            : (existingDealsByCompanyTitle.get(`${deal.company_id ?? ''}::${deal.title.toLowerCase()}`) ?? []);
          if (candidates.length === 0) {
            dealsToInsert.push(deal);
          } else if (
            candidates.length === 1 &&
            batchUnkeyedCount === 1 &&
            !hasAnyExternalId(candidates[0]!.external_refs, candidates[0]!.ext_id)
          ) {
            stageDealUpdate(candidates[0]!, deal);
          } else {
            const reason =
              candidates.length > 1 || batchUnkeyedCount > 1
                ? 'multiple_title_matches'
                : 'existing_has_external_id';
            const action = confirmAmbiguous && batchUnkeyedCount === 1 ? 'updated_confirmed' : 'skipped';
            conflicts.push({
              object: 'deal',
              reason,
              incoming_title: deal.title,
              company_id: deal.company_id,
              matched_ids: candidates.map((r) => r.id),
              existing_external_ids: candidates.flatMap((r) => collectExternalIds(r.external_refs, r.ext_id)),
              action,
            });
            warnings.push(
              `${input.source}: ambiguous unkeyed deal match for "${deal.title}" (${reason}; ${action}). Supply a Record ID or set confirm_ambiguous_matches=true.`,
            );
            if (action === 'updated_confirmed') stageDealUpdate(candidates[0]!, deal);
          }
        }

        const resolvedUpdates: Array<{
          existing: ExistingDealRow;
          deal: PreparedDeal;
          nextPipelineSlug: string | null;
          nextStageSlug: string | null;
          nextStatus: 'open' | 'won' | 'lost' | null;
          nextForecastCategory: DealForecastCategory | null;
          stageChanged: boolean;
          nextAmountCents: number | null;
          nextCurrency: string | null;
          nextProbabilityBps: number | null;
          nextCloseDate: string | null;
        }> = [];
        for (const { existing, deal } of dealsToUpdateById.values()) {
          const nextPipelineSlug = deal.has_pipeline ? deal.pipeline_slug : null;
          const effectivePipeline = nextPipelineSlug ?? existing.pipeline_slug;
          let nextStageSlug: string | null = null;
          let nextStatus: 'open' | 'won' | 'lost' | null = null;
          let nextProbabilityBps: number | null = deal.has_probability ? deal.probability_bps : null;

          // Reject currency-only update when persisted deal has non-zero amount to prevent silent minor-unit reinterpretation.
          if (
            !deal.has_amount &&
            deal.has_currency &&
            deal.currency &&
            deal.currency !== existing.currency &&
            Number(existing.amount_cents) > 0
          ) {
            const msg = `${input.source}: quarantined deal "${deal.title}" — changing currency from ${existing.currency} to ${deal.currency} requires an explicit amount (existing amount_cents=${existing.amount_cents})`;
            warnings.push(msg);
            conflicts.push({
              object: 'deal',
              reason: 'CURRENCY_CHANGE_REQUIRES_AMOUNT',
              incoming_title: deal.title,
              incoming_external_id: deal.ext_id,
              incoming_currency: deal.currency,
              company_id: deal.company_id,
              message: msg,
              matched_ids: [existing.id],
              existing_external_ids: collectExternalIds(existing.external_refs, existing.ext_id),
              action: 'skipped',
            });
            continue;
          }

          let nextAmountCents = deal.has_amount ? deal.amount_cents : null;
          if (deal.has_amount && deal.raw_amount_text !== null) {
            const targetCcy = deal.has_currency && deal.currency ? deal.currency : existing.currency;
            const reparsed = parseCanonicalMoney({
              rawAmount: deal.raw_amount_text,
              rawCurrency: targetCcy,
              numberFormat: input.numberFormat,
              alreadyMinorUnits: deal.amount_is_minor_units,
            });
            if (!reparsed.ok || reparsed.minorUnits === undefined) {
              const msg = `${input.source}: deal "${deal.title}" (amount): ${reparsed.error ?? reparsed.warning ?? 'invalid monetary value'}`;
              warnings.push(msg);
              conflicts.push({
                object: 'deal',
                reason: reparsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
                incoming_title: deal.title,
                incoming_external_id: deal.ext_id,
                incoming_currency: targetCcy,
                incoming_amount: deal.raw_amount_text,
                company_id: deal.company_id,
                message: msg,
                matched_ids: [existing.id],
                existing_external_ids: collectExternalIds(existing.external_refs, existing.ext_id),
                action: 'skipped',
              });
              continue;
            }
            nextAmountCents = reparsed.minorUnits;
          } else if (deal.amount_deferred_error) {
            const err = deal.amount_deferred_error;
            warnings.push(err.message);
            conflicts.push({
              object: 'deal',
              reason: err.reason,
              incoming_title: deal.title,
              incoming_external_id: deal.ext_id,
              incoming_currency: deal.currency ?? existing.currency,
              incoming_amount: err.rawAmount ?? err.amount,
              company_id: deal.company_id,
              message: err.message,
              matched_ids: [existing.id],
              existing_external_ids: collectExternalIds(existing.external_refs, existing.ext_id),
              action: 'skipped',
            });
            continue;
          }

          if (deal.has_stage) {
            if (
              deal.stage_warning_deferred &&
              deal.source_stage &&
              !isImportedDealStageMatched(
                deal.source_stage,
                effectivePipeline,
                stagesByPipeline.get(effectivePipeline),
                input.stageMap,
              )
            ) {
              const msg = `${input.source}: quarantined deal "${deal.title}" with unmapped stage "${deal.source_stage}" for pipeline "${effectivePipeline}" (provide explicit stage_map)`;
              warnings.push(msg);
              conflicts.push({
                object: 'deal',
                reason: 'unmapped_stage',
                incoming_title: deal.title,
                incoming_external_id: deal.ext_id,
                incoming_stage: deal.source_stage,
                company_id: deal.company_id,
                message: msg,
                matched_ids: [existing.id],
                existing_external_ids: collectExternalIds(existing.external_refs, existing.ext_id),
                action: 'skipped',
              });
              continue;
            }
            const resolved = resolveStageAndProb(
              effectivePipeline,
              deal.stage_slug ?? 'qualification',
              deal.status ?? 'open',
              deal.source_stage,
            );
            nextStageSlug = resolved.stageSlug;
            nextStatus = resolved.status;
            const stageChanged =
              resolved.stageSlug !== existing.stage_slug || effectivePipeline !== existing.pipeline_slug;
            if (!deal.has_probability && stageChanged) {
              nextProbabilityBps = resolved.probabilityBps;
            }
          } else if (nextPipelineSlug !== null && nextPipelineSlug !== existing.pipeline_slug) {
            const targetStages = [...(stagesByPipeline.get(effectivePipeline) ?? [])].sort(
              (a, b) => (a.position ?? 0) - (b.position ?? 0),
            );
            const firstOpen =
              targetStages.find((st) => st.stage_category !== 'won' && st.stage_category !== 'lost') ??
              targetStages[0];
            if (firstOpen) {
              nextStageSlug = firstOpen.slug;
              nextStatus =
                firstOpen.stage_category === 'won' || firstOpen.stage_category === 'lost'
                  ? firstOpen.stage_category
                  : 'open';
              if (!deal.has_probability) {
                nextProbabilityBps = deriveImportedDealProbabilityBps(nextStatus, firstOpen.probability_bps);
              }
              warnings.push(
                `${input.source}: deal "${deal.title}" changed pipeline from "${existing.pipeline_slug}" to "${effectivePipeline}" without a stage; defaulted stage to "${firstOpen.slug}"`,
              );
            } else {
              warnings.push(
                `${input.source}: deal "${deal.title}" changed pipeline from "${existing.pipeline_slug}" to "${effectivePipeline}" without a stage, and target pipeline has no configured stages`,
              );
            }
          }

          const nextCurrency = deal.has_currency ? deal.currency : null;
          const nextCloseDate = deal.has_close_date ? deal.close_date : null;
          const stageChanged =
            (nextStageSlug !== null && nextStageSlug !== existing.stage_slug) ||
            (nextPipelineSlug !== null && nextPipelineSlug !== existing.pipeline_slug);
          const effStatus = nextStatus ?? existing.status;
          const effProb = nextProbabilityBps ?? Number(existing.probability_bps);
          const nextForecastCategory: DealForecastCategory | null =
            stageChanged || nextStatus !== null || (effStatus === 'open' && existing.forecast_category === 'closed')
              ? deriveCanonicalForecastCategory(effStatus, effProb)
              : null;

          const effCurrency = nextCurrency ?? existing.currency;
          const effAmount = nextAmountCents ?? Number(existing.amount_cents);
          const effWonDate = nextCloseDate ?? existing.won_date ?? existing.close_date ?? null;
          totalDealAmountByCurrency[effCurrency] = (totalDealAmountByCurrency[effCurrency] ?? 0) + effAmount;
          recordWonRevenue(effStatus, effWonDate, effCurrency, effAmount);
          recordStageDistribution({
            sourceStage: deal.source_stage ?? existing.stage_slug,
            pipelineSlug: effectivePipeline,
            stageSlug: nextStageSlug ?? existing.stage_slug,
            status: effStatus,
            currency: effCurrency,
            amountCents: effAmount,
          });

          resolvedUpdates.push({
            existing,
            deal,
            nextPipelineSlug,
            nextStageSlug,
            nextStatus,
            nextForecastCategory,
            stageChanged,
            nextAmountCents,
            nextCurrency,
            nextProbabilityBps,
            nextCloseDate,
          });
        }

        const resolvedInserts: Array<{
          deal: PreparedDeal;
          pipelineSlug: string;
          stageSlug: string;
          status: 'open' | 'won' | 'lost';
          forecastCategory: DealForecastCategory;
          amountCents: number;
          currency: string;
          probabilityBps: number;
        }> = [];
        for (const deal of dealsToInsert) {
          let reconciledAmountCents = deal.has_amount ? deal.amount_cents : 0;
          if (deal.has_amount && deal.raw_amount_text !== null) {
            const targetCcy = deal.has_currency && deal.currency ? deal.currency : undefined;
            const reparsed = parseCanonicalMoney({
              rawAmount: deal.raw_amount_text,
              rawCurrency: targetCcy,
              numberFormat: input.numberFormat,
              alreadyMinorUnits: deal.amount_is_minor_units,
            });
            if (!reparsed.ok || reparsed.minorUnits === undefined) {
              const msg = `${input.source}: deal "${deal.title}" (amount): ${reparsed.error ?? reparsed.warning ?? 'invalid monetary value'}`;
              warnings.push(msg);
              conflicts.push({
                object: 'deal',
                reason: reparsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
                incoming_title: deal.title,
                incoming_external_id: deal.ext_id,
                incoming_currency: targetCcy ?? 'USD',
                incoming_amount: deal.raw_amount_text,
                company_id: deal.company_id,
                message: msg,
                matched_ids: [],
                existing_external_ids: [],
                action: 'skipped',
              });
              continue;
            }
            reconciledAmountCents = reparsed.minorUnits;
          } else if (deal.amount_deferred_error) {
            const err = deal.amount_deferred_error;
            warnings.push(err.message);
            conflicts.push({
              object: 'deal',
              reason: err.reason,
              incoming_title: deal.title,
              incoming_external_id: deal.ext_id,
              incoming_currency: deal.currency ?? 'USD',
              incoming_amount: err.rawAmount ?? err.amount ?? deal.raw_amount_text ?? undefined,
              company_id: deal.company_id,
              message: err.message,
              matched_ids: [],
              existing_external_ids: [],
              action: 'skipped',
            });
            continue;
          }
          const insertPipeline = deal.pipeline_slug ?? defaultPipeline;
          if (
            deal.stage_warning_deferred &&
            deal.source_stage &&
            !isImportedDealStageMatched(
              deal.source_stage,
              insertPipeline,
              stagesByPipeline.get(insertPipeline),
              input.stageMap,
            )
          ) {
            const msg = `${input.source}: quarantined deal "${deal.title}" with unmapped stage "${deal.source_stage}" for pipeline "${insertPipeline}" (provide explicit stage_map)`;
            warnings.push(msg);
            conflicts.push({
              object: 'deal',
              reason: 'unmapped_stage',
              incoming_title: deal.title,
              incoming_external_id: deal.ext_id,
              incoming_stage: deal.source_stage,
              company_id: deal.company_id,
              message: msg,
              matched_ids: [],
              existing_external_ids: [],
              action: 'skipped',
            });
            continue;
          }
          const resolved = resolveStageAndProb(
            insertPipeline,
            deal.stage_slug ?? 'qualification',
            deal.status ?? 'open',
            deal.source_stage,
          );
          const insertProbabilityBps = deal.has_probability ? deal.probability_bps! : resolved.probabilityBps;
          const insertAmountCents = deal.has_amount ? (reconciledAmountCents ?? 0) : 0;
          const insertCurrency = deal.has_currency ? deal.currency! : 'USD';
          const insertForecastCategory = deriveCanonicalForecastCategory(resolved.status, insertProbabilityBps);

          totalDealAmountByCurrency[insertCurrency] =
            (totalDealAmountByCurrency[insertCurrency] ?? 0) + insertAmountCents;
          recordWonRevenue(resolved.status, deal.close_date, insertCurrency, insertAmountCents);
          recordStageDistribution({
            sourceStage: deal.source_stage,
            pipelineSlug: insertPipeline,
            stageSlug: resolved.stageSlug,
            status: resolved.status,
            currency: insertCurrency,
            amountCents: insertAmountCents,
          });

          resolvedInserts.push({
            deal,
            pipelineSlug: insertPipeline,
            stageSlug: resolved.stageSlug,
            status: resolved.status,
            forecastCategory: insertForecastCategory,
            amountCents: insertAmountCents,
            currency: insertCurrency,
            probabilityBps: insertProbabilityBps,
          });
        }

        dealsUpdated = resolvedUpdates.length;
        dealsCreated = resolvedInserts.length;

        if (!dryRun) {
          if (resolvedUpdates.length > 0) {
            const res = await client.query<{
              id: string;
              title: string;
              pipeline_slug: string;
              stage_slug: string;
              status: string;
              forecast_category: string;
              amount_cents: string;
              currency: string;
              probability_bps: number;
              close_date: string | null;
              company_id: string | null;
              primary_person_id: string | null;
            }>(
              `UPDATE public.crm_deals AS d
               SET title = COALESCE(NULLIF(u.title, ''), d.title),
                   pipeline_slug = COALESCE(u.pipeline_slug, d.pipeline_slug),
                   stage_slug = COALESCE(u.stage_slug, d.stage_slug),
                   status = COALESCE(u.status, d.status),
                   won_at = CASE
                     WHEN COALESCE(u.status, d.status) = 'won' THEN
                       CASE
                         WHEN u.close_date IS NOT NULL THEN (u.close_date::timestamp AT TIME ZONE 'UTC')
                         ELSE COALESCE(
                           d.won_at,
                           CASE WHEN d.close_date IS NOT NULL THEN (d.close_date::timestamp AT TIME ZONE 'UTC') ELSE NULL END
                         )
                       END
                     ELSE NULL
                   END,
                   forecast_category = COALESCE(u.forecast_category, d.forecast_category),
                   amount_cents = COALESCE(u.amount_cents, d.amount_cents),
                   currency = COALESCE(u.currency, d.currency),
                   probability_bps = COALESCE(u.probability_bps, d.probability_bps),
                   close_date = COALESCE(u.close_date, d.close_date),
                   company_id = COALESCE(u.company_id, d.company_id),
                   primary_person_id = COALESCE(u.person_id, d.primary_person_id),
                   stage_entered_at = CASE WHEN u.stage_changed THEN now() ELSE d.stage_entered_at END,
                   custom_fields = CASE
                     WHEN u.custom_fields ? 'external_refs' THEN
                       (d.custom_fields || u.custom_fields) ||
                       jsonb_build_object(
                         'external_refs',
                         COALESCE(d.custom_fields->'external_refs', '{}'::jsonb) ||
                         COALESCE(u.custom_fields->'external_refs', '{}'::jsonb)
                       )
                     ELSE d.custom_fields || u.custom_fields
                   END,
                   updated_at = now()
               FROM unnest(
                 $1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::text[], $8::smallint[], $9::date[], $10::uuid[], $11::uuid[], $12::jsonb[], $13::text[], $14::boolean[]
               ) AS u(id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, close_date, company_id, person_id, custom_fields, forecast_category, stage_changed)
               WHERE d.id = u.id
               RETURNING d.id, d.title, d.pipeline_slug, d.stage_slug, d.status, d.forecast_category, d.amount_cents::text, d.currency, d.probability_bps, d.close_date::text, d.company_id, d.primary_person_id`,
              [
                resolvedUpdates.map((x) => x.existing.id),
                resolvedUpdates.map((x) => x.deal.title),
                resolvedUpdates.map((x) => x.nextPipelineSlug),
                resolvedUpdates.map((x) => x.nextStageSlug),
                resolvedUpdates.map((x) => x.nextStatus),
                resolvedUpdates.map((x) => x.nextAmountCents),
                resolvedUpdates.map((x) => x.nextCurrency),
                resolvedUpdates.map((x) => x.nextProbabilityBps),
                resolvedUpdates.map((x) => x.nextCloseDate),
                resolvedUpdates.map((x) => x.deal.company_id),
                resolvedUpdates.map((x) => x.deal.person_id),
                resolvedUpdates.map((x) => JSON.stringify(x.deal.custom_fields)),
                resolvedUpdates.map((x) => x.nextForecastCategory),
                resolvedUpdates.map((x) => x.stageChanged),
              ],
            );
            const afterById = new Map(res.rows.map((r) => [r.id, r]));
            for (const x of resolvedUpdates) {
              const after = afterById.get(x.existing.id);
              if (!after) continue;
              for (const secCompanyId of x.deal.secondaryCompanyIds) {
                if (secCompanyId === after.company_id) continue;
                queueSecondaryLink({
                  relationSlug: 'associated_company',
                  sourceObjectSlug: 'deal',
                  sourceRecordId: after.id,
                  targetObjectSlug: 'company',
                  targetRecordId: secCompanyId,
                  role: 'secondary',
                  metadata: { migrated_from: input.source, import_batch_id: importBatchId },
                });
              }
              for (const secPersonId of x.deal.secondaryPersonIds) {
                if (secPersonId === after.primary_person_id) continue;
                queueSecondaryLink({
                  relationSlug: 'deal_buying_committee',
                  sourceObjectSlug: 'deal',
                  sourceRecordId: after.id,
                  targetObjectSlug: 'person',
                  targetRecordId: secPersonId,
                  role: 'stakeholder',
                  metadata: { migrated_from: input.source, import_batch_id: importBatchId },
                });
              }
              auditObjSlugs.push('deal');
              auditRecIds.push(after.id);
              auditActions.push('record.updated');
              auditChanges.push(
                JSON.stringify({
                  import_batch_id: importBatchId,
                  migration_source: input.source,
                  before: {
                    title: x.existing.title,
                    pipeline_slug: x.existing.pipeline_slug,
                    stage_slug: x.existing.stage_slug,
                    status: x.existing.status,
                    amount_cents: Number(x.existing.amount_cents),
                    currency: x.existing.currency,
                    probability_bps: Number(x.existing.probability_bps),
                    close_date: x.existing.close_date,
                    company_id: x.existing.company_id,
                    primary_person_id: x.existing.primary_person_id,
                  },
                  after: {
                    title: after.title,
                    pipeline_slug: after.pipeline_slug,
                    stage_slug: after.stage_slug,
                    status: after.status,
                    amount_cents: Number(after.amount_cents),
                    currency: after.currency,
                    probability_bps: Number(after.probability_bps),
                    close_date: after.close_date,
                    company_id: after.company_id,
                    primary_person_id: after.primary_person_id,
                  },
                }),
              );
            }
          }

          if (resolvedInserts.length > 0) {
            assertNetNewQuota(resolvedInserts.length);
            const res = await client.query<{
              id: string;
              title: string;
              pipeline_slug: string;
              stage_slug: string;
              status: string;
              forecast_category: string;
              amount_cents: string;
              currency: string;
              probability_bps: number;
              close_date: string | null;
              company_id: string | null;
              primary_person_id: string | null;
            }>(
              `INSERT INTO public.crm_deals
                (org_id, title, pipeline_slug, stage_slug, status, won_at, forecast_category, amount_cents, currency, probability_bps, close_date, company_id, primary_person_id, owner_id, visibility_scope, custom_fields)
               SELECT $1, u.title, u.pipeline_slug, u.stage_slug, u.status,
                      CASE WHEN u.status = 'won' AND u.close_date IS NOT NULL THEN (u.close_date::timestamp AT TIME ZONE 'UTC') ELSE NULL END,
                      u.forecast_category, u.amount_cents, u.currency, u.probability_bps, u.close_date, u.company_id, u.person_id, u.owner_id, 'org', u.custom_fields
               FROM unnest(
                 $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::text[], $8::smallint[], $9::date[], $10::uuid[], $11::uuid[], $12::text[], $13::jsonb[], $14::text[]
               ) AS u(title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, close_date, company_id, person_id, owner_id, custom_fields, forecast_category)
               RETURNING id, title, pipeline_slug, stage_slug, status, forecast_category, amount_cents::text, currency, probability_bps, close_date::text, company_id, primary_person_id`,
              [
                ctx.orgId,
                resolvedInserts.map((x) => x.deal.title),
                resolvedInserts.map((x) => x.pipelineSlug),
                resolvedInserts.map((x) => x.stageSlug),
                resolvedInserts.map((x) => x.status),
                resolvedInserts.map((x) => x.amountCents),
                resolvedInserts.map((x) => x.currency),
                resolvedInserts.map((x) => x.probabilityBps),
                resolvedInserts.map((x) => x.deal.close_date),
                resolvedInserts.map((x) => x.deal.company_id),
                resolvedInserts.map((x) => x.deal.person_id),
                resolvedInserts.map(() => migCtx.actorId),
                resolvedInserts.map((x) => JSON.stringify(x.deal.custom_fields)),
                resolvedInserts.map((x) => x.forecastCategory),
              ],
            );
            res.rows.forEach((r, idx) => {
              netInsertedRecords += 1;
              const srcDeal = resolvedInserts[idx]?.deal;
              if (srcDeal) {
                for (const secCompanyId of srcDeal.secondaryCompanyIds) {
                  if (secCompanyId === r.company_id) continue;
                  queueSecondaryLink({
                    relationSlug: 'associated_company',
                    sourceObjectSlug: 'deal',
                    sourceRecordId: r.id,
                    targetObjectSlug: 'company',
                    targetRecordId: secCompanyId,
                    role: 'secondary',
                    metadata: { migrated_from: input.source, import_batch_id: importBatchId },
                  });
                }
                for (const secPersonId of srcDeal.secondaryPersonIds) {
                  if (secPersonId === r.primary_person_id) continue;
                  queueSecondaryLink({
                    relationSlug: 'deal_buying_committee',
                    sourceObjectSlug: 'deal',
                    sourceRecordId: r.id,
                    targetObjectSlug: 'person',
                    targetRecordId: secPersonId,
                    role: 'stakeholder',
                    metadata: { migrated_from: input.source, import_batch_id: importBatchId },
                  });
                }
              }
              auditObjSlugs.push('deal');
              auditRecIds.push(r.id);
              auditActions.push('record.created');
              auditChanges.push(
                JSON.stringify({
                  import_batch_id: importBatchId,
                  migration_source: input.source,
                  before: null,
                  after: {
                    title: r.title,
                    pipeline_slug: r.pipeline_slug,
                    stage_slug: r.stage_slug,
                    status: r.status,
                    amount_cents: Number(r.amount_cents),
                    currency: r.currency,
                    probability_bps: Number(r.probability_bps),
                    close_date: r.close_date,
                    company_id: r.company_id,
                    primary_person_id: r.primary_person_id,
                  },
                }),
              );
            });
          }
        }
      }

      // =====================================================================
      // 4. SECONDARY ASSOCIATIONS, LISTS & AUDIT
      // =====================================================================
      let listsCount = 0;
      let listEntries = 0;
      let listsPlanned = 0;
      let listMembershipsPlanned = 0;

      // Resolve list slugs against existing org lists across ALL target objects
      // (public.crm_lists enforces UNIQUE (org_id, slug) org-wide) so distinct
      // display names or non-person lists never collide with or receive person entries.
      const resolvedListAssignments: Array<{ listSlug: string; listName: string; email: string }> = [];
      if (bundle.listAssignments.length > 0) {
        const existingListsRes = await client.query<{
          id: string;
          slug: string;
          name: string;
          target_object_slug: string;
        }>(`SELECT id, slug, name, target_object_slug FROM public.crm_lists`);
        const existingBySlug = new Map(existingListsRes.rows.map((r) => [r.slug, r]));
        const existingByCanonicalName = new Map<
          string,
          { id: string; slug: string; name: string; target_object_slug: string }
        >();
        for (const r of existingListsRes.rows) {
          if (r.target_object_slug !== 'person') continue;
          const canon = r.name.trim().toLowerCase();
          if (!existingByCanonicalName.has(canon)) existingByCanonicalName.set(canon, r);
        }
        const takenSlugs = new Set<string>(existingBySlug.keys());
        const resolvedSlugByCanonicalName = new Map<string, { slug: string; name: string }>();

        for (const assign of bundle.listAssignments) {
          const trimmedName = assign.listName.trim();
          const canon = trimmedName.toLowerCase();
          let resolved = resolvedSlugByCanonicalName.get(canon);
          if (!resolved) {
            const byName = existingByCanonicalName.get(canon);
            if (byName) {
              resolved = { slug: byName.slug, name: byName.name };
            } else {
              const ownerBySlug = existingBySlug.get(assign.listSlug);
              if (ownerBySlug && ownerBySlug.target_object_slug !== 'person') {
                const newSlug = disambiguateListSlug(trimmedName, takenSlugs, assign.listSlug);
                takenSlugs.add(newSlug);
                resolved = { slug: newSlug, name: trimmedName };
                warnings.push(
                  `${input.source}: List slug collision disambiguated against existing ${ownerBySlug.target_object_slug} list "${ownerBySlug.name}": "${trimmedName}" -> "${newSlug}" (slug "${assign.listSlug}" already belongs to ${ownerBySlug.target_object_slug})`,
                );
              } else if (ownerBySlug && ownerBySlug.name.trim().toLowerCase() !== canon) {
                const newSlug = disambiguateListSlug(trimmedName, takenSlugs, assign.listSlug);
                takenSlugs.add(newSlug);
                resolved = { slug: newSlug, name: trimmedName };
                warnings.push(
                  `${input.source}: List slug collision disambiguated: "${trimmedName}" -> "${newSlug}" (existing list "${ownerBySlug.name}" already uses slug "${assign.listSlug}")`,
                );
              } else if (takenSlugs.has(assign.listSlug) && !ownerBySlug) {
                const newSlug = disambiguateListSlug(trimmedName, takenSlugs, assign.listSlug);
                takenSlugs.add(newSlug);
                resolved = { slug: newSlug, name: trimmedName };
                warnings.push(
                  `${input.source}: List slug collision disambiguated: "${trimmedName}" -> "${newSlug}" (slug "${assign.listSlug}" already claimed)`,
                );
              } else {
                takenSlugs.add(assign.listSlug);
                resolved = { slug: assign.listSlug, name: trimmedName };
              }
            }
            resolvedSlugByCanonicalName.set(canon, resolved);
          }
          resolvedListAssignments.push({
            listSlug: resolved.slug,
            listName: resolved.name,
            email: assign.email,
          });
        }
      }

      if (dryRun) {
        const plannedLists = new Map<string, string>();
        const plannedMemberships = new Set<string>();
        for (const assign of resolvedListAssignments) {
          const lowerEmail = assign.email.toLowerCase();
          const personKey = personIdByEmail.get(lowerEmail) ?? dryPersonKeyByEmail.get(lowerEmail);
          if (!personKey) continue;
          plannedLists.set(assign.listSlug, assign.listName);
          plannedMemberships.add(`${assign.listSlug}:${personKey}`);
        }
        listsPlanned = plannedLists.size;
        listMembershipsPlanned = plannedMemberships.size;
      }

      if (!dryRun) {
        const secondaryLinks = [...pendingRecordLinks.values()];
        if (secondaryLinks.length > 0) {
          await client.query(
            `INSERT INTO public.crm_record_links
               (org_id, relation_slug, source_object_slug, source_record_id, target_object_slug, target_record_id, role, metadata_json)
             SELECT $1, u.relation_slug, u.source_object_slug, u.source_record_id, u.target_object_slug, u.target_record_id, u.role, u.metadata_json
             FROM unnest(
               $2::text[], $3::text[], $4::uuid[], $5::text[], $6::uuid[], $7::text[], $8::jsonb[]
             ) AS u(relation_slug, source_object_slug, source_record_id, target_object_slug, target_record_id, role, metadata_json)
             ON CONFLICT (org_id, relation_slug, source_record_id, target_record_id) DO NOTHING`,
            [
              ctx.orgId,
              secondaryLinks.map((l) => l.relationSlug),
              secondaryLinks.map((l) => l.sourceObjectSlug),
              secondaryLinks.map((l) => l.sourceRecordId),
              secondaryLinks.map((l) => l.targetObjectSlug),
              secondaryLinks.map((l) => l.targetRecordId),
              secondaryLinks.map((l) => l.role),
              secondaryLinks.map((l) => JSON.stringify(l.metadata)),
            ],
          );
        }

        const uniqueLists = new Map<string, string>();
        const validAssignments: Array<{ listSlug: string; personId: string }> = [];
        for (const assign of resolvedListAssignments) {
          const personId = personIdByEmail.get(assign.email.toLowerCase());
          if (!personId) continue;
          uniqueLists.set(assign.listSlug, assign.listName);
          validAssignments.push({ listSlug: assign.listSlug, personId });
        }

        if (uniqueLists.size > 0) {
          const listSlugs = [...uniqueLists.keys()];
          const listNames = listSlugs.map((s) => uniqueLists.get(s)!);
          const lRes = await client.query<{ id: string; slug: string; target_object_slug: string }>(
            `INSERT INTO public.crm_lists (org_id, slug, name, target_object_slug)
             SELECT $1, u.slug, u.name, 'person'
             FROM unnest($2::text[], $3::text[]) AS u(slug, name)
             ON CONFLICT (org_id, slug) DO UPDATE SET name = public.crm_lists.name
             RETURNING id, slug, target_object_slug`,
            [ctx.orgId, listSlugs, listNames],
          );
          const listIdBySlug = new Map<string, string>();
          for (const r of lRes.rows) {
            if (r.target_object_slug !== 'person') {
              warnings.push(
                `${input.source}: Skipped list "${r.slug}" because it belongs to ${r.target_object_slug}, not person`,
              );
              continue;
            }
            listIdBySlug.set(r.slug, r.id);
          }
          const dedupedEntries = new Map<string, { listId: string; personId: string }>();
          for (const a of validAssignments) {
            const listId = listIdBySlug.get(a.listSlug);
            if (!listId) continue;
            dedupedEntries.set(`${listId}:${a.personId}`, { listId, personId: a.personId });
          }
          const entries = [...dedupedEntries.values()];
          if (entries.length > 0) {
            await client.query(
              `INSERT INTO public.crm_list_entries (org_id, list_id, record_id, entry_values_json, added_by)
               SELECT $1, u.list_id, u.record_id, $4::jsonb, $5
               FROM unnest($2::uuid[], $3::uuid[]) AS u(list_id, record_id)
               ON CONFLICT (org_id, list_id, record_id) DO NOTHING`,
              [
                ctx.orgId,
                entries.map((e) => e.listId),
                entries.map((e) => e.personId),
                JSON.stringify({ migrated_from: input.source, import_batch_id: importBatchId }),
                ctx.actorId,
              ],
            );
            listEntries = entries.length;
          }
          listsCount = listIdBySlug.size;
        }

        if (auditRecIds.length > 0) {
          await client.query(
            `INSERT INTO public.crm_audit_events
              (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
             SELECT $1, u.obj_slug, u.rec_id, u.action, 'bulk', $6, $7, $8, u.changes
             FROM unnest($2::text[], $3::uuid[], $4::text[], $5::jsonb[]) AS u(obj_slug, rec_id, action, changes)`,
            [
              ctx.orgId,
              auditObjSlugs,
              auditRecIds,
              auditActions,
              auditChanges,
              migCtx.actorKind,
              migCtx.actorId,
              migCtx.ledgerReceiptId ?? null,
            ],
          );
        }
      }

      return {
        companiesCreated,
        companiesUpdated,
        peopleCreated,
        peopleUpdated,
        dealsCreated,
        dealsUpdated,
        netInsertedRecords,
        lists: listsCount,
        listEntries,
        listsPlanned,
        listMembershipsPlanned,
        conflicts,
        suppressedContacts,
        suppressedEmails: [...suppressedEmailsSet].sort(),
        totalDealAmountByCurrency,
        wonRevenueByQuarter: sortWonRevenueByQuarter(wonRevenueByQuarterRaw),
        unattributedWonCents,
        stageDistribution: [...stageDistributionMap.values()],
        warnings,
      };
    });

    if (!dryRun && out.netInsertedRecords > 0) {
      this.recordCountCache.delete(ctx.orgId);
    }
    if (!dryRun && out.lists > 0) {
      this.core.invalidateOrgCache(ctx.orgId);
    }

    if (dryRun) {
      return {
        source: input.source,
        dry_run: true,
        import_batch_id: importBatchId,
        imported: { companies: 0, people: 0, deals: 0, lists: 0, listEntries: 0 },
        would_create: {
          companies: out.companiesCreated,
          people: out.peopleCreated,
          deals: out.dealsCreated,
        },
        would_update: {
          companies: out.companiesUpdated,
          people: out.peopleUpdated,
          deals: out.dealsUpdated,
        },
        lists_planned: out.listsPlanned,
        list_memberships_planned: out.listMembershipsPlanned,
        conflicts: out.conflicts,
        suppressed_contacts: out.suppressedContacts,
        suppressed_emails: out.suppressedEmails,
        total_deal_amount_by_currency: out.totalDealAmountByCurrency,
        won_revenue_by_quarter: out.wonRevenueByQuarter,
        unattributed_won_cents: out.unattributedWonCents,
        stage_distribution: out.stageDistribution,
        warnings: out.warnings,
      };
    }

    return {
      source: input.source,
      dry_run: false,
      import_batch_id: importBatchId,
      imported: {
        companies: out.companiesCreated + out.companiesUpdated,
        people: out.peopleCreated + out.peopleUpdated,
        deals: out.dealsCreated + out.dealsUpdated,
        lists: out.lists,
        listEntries: out.listEntries,
      },
      created: {
        companies: out.companiesCreated,
        people: out.peopleCreated,
        deals: out.dealsCreated,
      },
      updated: {
        companies: out.companiesUpdated,
        people: out.peopleUpdated,
        deals: out.dealsUpdated,
      },
      conflicts: out.conflicts,
      suppressed_contacts: out.suppressedContacts,
      suppressed_emails: out.suppressedEmails,
      total_deal_amount_by_currency: out.totalDealAmountByCurrency,
      won_revenue_by_quarter: out.wonRevenueByQuarter,
      unattributed_won_cents: out.unattributedWonCents,
      stage_distribution: out.stageDistribution,
      warnings: out.warnings,
    };
  }

  async listUpcomingBookings(orgId: string): Promise<Array<Record<string, unknown>>> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      orgId,
      UPCOMING_BOOKINGS_SQL,
    );
    return res.rows;
  }
}
