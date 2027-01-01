import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  deriveImportedDealProbabilityBps,
  isImportedDealStageMatched,
  normalizeDomain,
  normalizeEmail,
  parseIncumbentCrmExport,
  resolveImportedDealStage,
  resolveImportedPipelineSlug,
  type MigrationConsentState,
  type MigrationNumberFormat,
  type MigrationSource,
  type PipelineRef,
  type PipelineStageRef,
} from '@archwayai/crm-contracts';
import { withOrgReadQuery, withOrgTx } from './pool.js';
import { UPCOMING_BOOKINGS_SQL } from './upcoming-bookings.js';
import { CrmDomainError, type ActorContext, type CrmRepository } from './repository.js';

export interface MigrationConflict {
  object: 'company' | 'deal';
  reason: 'multiple_title_matches' | 'existing_has_external_id' | 'multiple_external_id_matches' | 'multiple_name_matches';
  incoming_title?: string;
  incoming_name?: string;
  incoming_external_id?: string | null;
  company_id?: string | null;
  matched_ids: string[];
  existing_external_ids: string[];
  action: 'skipped' | 'updated_confirmed';
}

export interface ExecuteIncumbentMigrationInput {
  source: MigrationSource;
  defaultPipelineSlug?: string;
  companiesCsv?: string;
  peopleCsv?: string;
  dealsCsv?: string;
  dryRun?: boolean;
  numberFormat?: MigrationNumberFormat;
  confirmAmbiguousMatches?: boolean;
}

export interface ExecuteIncumbentMigrationResult {
  source: MigrationSource;
  dry_run: boolean;
  import_batch_id: string;
  imported: { companies: number; people: number; deals: number; lists: number; listEntries: number };
  would_create?: { companies: number; people: number; deals: number };
  would_update?: { companies: number; people: number; deals: number };
  created?: { companies: number; people: number; deals: number };
  updated?: { companies: number; people: number; deals: number };
  conflicts: MigrationConflict[];
  suppressed_contacts: number;
  total_deal_amount_by_currency: Record<string, number>;
  warnings: string[];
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

  async listSnapshotExportRows(orgId: string, limit = 5000): Promise<Record<string, unknown>[]> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      orgId,
      `SELECT snapshot_date::text, pipeline_slug, deal_id, title, stage_slug, status,
              amount_cents::text, currency, probability_bps, captured_at
       FROM public.crm_pipeline_snapshots
       WHERE superseded_at IS NULL
       ORDER BY snapshot_date DESC, deal_id ASC
       LIMIT $1`,
      [Math.min(limit, 25000)],
    );
    return res.rows.map((r) => ({ ...r, amount_cents: Number(r.amount_cents) }));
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

  private async assertRecordQuotaTx(client: PoolClient, orgId: string, incomingCount: number): Promise<void> {
    const quota = await this.getOrgQuotas(orgId);
    const r1 = await client.query<{ cnt: string }>(
      `SELECT (
         (SELECT COUNT(*) FROM public.crm_companies WHERE archived_at IS NULL) +
         (SELECT COUNT(*) FROM public.crm_people WHERE archived_at IS NULL) +
         (SELECT COUNT(*) FROM public.crm_deals WHERE archived_at IS NULL) +
         (SELECT COUNT(*) FROM public.crm_custom_records WHERE archived_at IS NULL)
       )::text AS cnt`,
    );
    const total = Number(r1.rows[0]?.cnt ?? 0);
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
           ORDER BY p.is_default DESC, p.display_order ASC, p.slug ASC, s.position ASC, s.slug ASC`,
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
      const bundle = parseIncumbentCrmExport(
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
        },
      );

      const warnings = [...preParseWarnings, ...bundle.warnings];
      const conflicts: MigrationConflict[] = [];
      const totalDealAmountByCurrency: Record<string, number> = {};

      if (!dryRun) {
        await this.assertRecordQuotaTx(
          client,
          ctx.orgId,
          bundle.companies.length + bundle.people.length + bundle.deals.length,
        );
      }

      const companyIdByDomain = new Map<string, string>();
      const companyIdByName = new Map<string, string>();
      const dryCompanyKeyByDomain = new Map<string, string>();
      const dryCompanyKeyByName = new Map<string, string>();
      const personIdByEmail = new Map<string, string>();
      const auditObjSlugs: string[] = [];
      const auditRecIds: string[] = [];
      const auditActions: string[] = [];
      const auditChanges: string[] = [];
      const extRefKey = `${input.source}_id`;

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
      // 1. COMPANIES (Non-destructive partial re-imports + authoritative ext_id)
      // =====================================================================
      interface PreparedCompany {
        name: string | null;
        domain_norm: string | null;
        industry: string | null;
        arr_cents: number | null;
        currency: string | null;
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
        arr_cents: next.arr_cents !== null ? next.arr_cents : prev.arr_cents,
        currency: next.currency ?? prev.currency,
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
        const item: PreparedCompany = {
          name: rawName,
          domain_norm: normDom,
          industry: typeof c.industry === 'string' && c.industry.trim() ? c.industry.trim() : null,
          arr_cents: c.arr_cents !== undefined && c.arr_cents !== null ? Number(c.arr_cents) : null,
          currency: typeof c.currency === 'string' && c.currency.trim() ? c.currency.trim().toUpperCase() : null,
          lifecycle_stage: typeof c.lifecycle_stage === 'string' && c.lifecycle_stage.trim() ? c.lifecycle_stage.trim() : null,
          owner_id: typeof c.owner_id === 'string' && c.owner_id.trim() ? c.owner_id.trim() : null,
          ext_id: extId,
          external_refs: refs,
          custom_fields: mergeObj(c.custom_fields, undefined),
        };
        const dedupeKey = normDom
          ? `dom:${normDom}`
          : extId
            ? `ext:${extId}`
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
          }
          const lower = row.name.toLowerCase();
          const nameList = existingByLowerName.get(lower) ?? [];
          nameList.push(row);
          existingByLowerName.set(lower, nameList);
        }

        const coUpdatesById = new Map<string, { existing: ExistingCompanyRow; company: PreparedCompany }>();
        const coInserts: PreparedCompany[] = [];

        const stageCoUpdate = (existing: ExistingCompanyRow, company: PreparedCompany) => {
          const prev = coUpdatesById.get(existing.id);
          coUpdatesById.set(existing.id, {
            existing,
            company: prev ? mergeCompany(prev.company, company) : company,
          });
          if (existing.domain_norm) companyIdByDomain.set(existing.domain_norm.toLowerCase(), existing.id);
          if (company.domain_norm) companyIdByDomain.set(company.domain_norm.toLowerCase(), existing.id);
          companyIdByName.set(existing.name.toLowerCase(), existing.id);
          if (company.name) companyIdByName.set(company.name.toLowerCase(), existing.id);
        };

        for (const c of preparedCompanies) {
          if (c.domain_norm) {
            const byDom = existingByDomain.get(c.domain_norm);
            if (byDom) {
              stageCoUpdate(byDom, c);
              continue;
            }
            if (c.ext_id) {
              const extMatches = (existingByExtId.get(c.ext_id) ?? []).filter((r) => r.domain_norm === null);
              if (extMatches.length === 1) {
                stageCoUpdate(extMatches[0]!, c);
                continue;
              }
            }
            coInserts.push(c);
            continue;
          }

          if (c.ext_id) {
            const extMatches = existingByExtId.get(c.ext_id) ?? [];
            if (extMatches.length === 1) {
              stageCoUpdate(extMatches[0]!, c);
            } else if (extMatches.length > 1) {
              const action = confirmAmbiguous ? 'updated_confirmed' : 'skipped';
              conflicts.push({
                object: 'company',
                reason: 'multiple_external_id_matches',
                incoming_name: c.name ?? undefined,
                incoming_external_id: c.ext_id,
                matched_ids: extMatches.map((r) => r.id),
                existing_external_ids: extMatches.map((r) => r.ext_id).filter((v): v is string => Boolean(v)),
                action,
              });
              warnings.push(
                `${input.source}: company external ID "${c.ext_id}" matched ${extMatches.length} existing companies (${action})`,
              );
              if (confirmAmbiguous) stageCoUpdate(extMatches[0]!, c);
            } else if (c.name) {
              coInserts.push(c);
            } else {
              warnings.push(`${input.source}: skipped company row with external ID "${c.ext_id}" (no existing match and no name/domain)`);
            }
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

        const coUpdates = [...coUpdatesById.values()];
        companiesUpdated = coUpdates.length;
        companiesCreated = coInserts.length;

        if (dryRun) {
          coInserts.forEach((c, idx) => {
            const key = `dry_co:${idx}`;
            if (c.domain_norm) dryCompanyKeyByDomain.set(c.domain_norm.toLowerCase(), key);
            if (c.name) dryCompanyKeyByName.set(c.name.toLowerCase(), key);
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
            }>(
              `UPDATE public.crm_companies AS co
               SET name = COALESCE(NULLIF(u.name, ''), co.name),
                   domain_norm = COALESCE(co.domain_norm, u.domain_norm),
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
               RETURNING co.id, co.name, co.domain_norm, co.industry, co.arr_cents::text, co.currency, co.lifecycle_stage`,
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
              ],
            );
            const afterById = new Map(res.rows.map((r) => [r.id, r]));
            for (const x of coUpdates) {
              const after = afterById.get(x.existing.id);
              if (!after) continue;
              if (after.domain_norm) companyIdByDomain.set(after.domain_norm.toLowerCase(), after.id);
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

          const domainInserts = coInserts.filter((c) => Boolean(c.domain_norm));
          const noDomainInserts = coInserts.filter((c) => !c.domain_norm);

          if (domainInserts.length > 0) {
            const res = await client.query<{
              id: string;
              name: string;
              domain_norm: string;
              industry: string | null;
              arr_cents: string | null;
              currency: string;
              lifecycle_stage: string;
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
               RETURNING id, name, domain_norm, industry, arr_cents::text, currency, lifecycle_stage, (xmax = 0) AS inserted`,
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
              ],
            );
            for (const r of res.rows) {
              companyIdByDomain.set(r.domain_norm.toLowerCase(), r.id);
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
            }>(
              `INSERT INTO public.crm_companies
                (org_id, name, domain_norm, industry, arr_cents, currency, owner_id, visibility_scope, lifecycle_stage, external_refs, custom_fields)
               SELECT $1, u.name, NULL, u.industry, u.arr_cents, u.currency, u.owner_id, 'org', u.lifecycle_stage, u.external_refs, u.custom_fields
               FROM unnest(
                 $2::text[], $3::text[], $4::bigint[], $5::text[], $6::text[], $7::text[], $8::jsonb[], $9::jsonb[]
               ) AS u(name, industry, arr_cents, currency, owner_id, lifecycle_stage, external_refs, custom_fields)
               RETURNING id, name, industry, arr_cents::text, currency, lifecycle_stage`,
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
              ],
            );
            for (const r of res.rows) {
              companyIdByName.set(r.name.toLowerCase(), r.id);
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
      for (const p of bundle.people) {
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
        const dom = normalizeDomain(d.company_domain);
        if (dom && !companyIdByDomain.has(dom)) missingCompanyDomains.add(dom);
        if (typeof d.company_name === 'string' && d.company_name.trim()) {
          const lower = d.company_name.trim().toLowerCase();
          if (!companyIdByName.has(lower)) missingCompanyNames.add(lower);
        }
      }
      if (missingCompanyDomains.size > 0 || missingCompanyNames.size > 0) {
        const existingCos = await client.query<{ id: string; name: string; domain_norm: string | null }>(
          `SELECT id, name, domain_norm
           FROM public.crm_companies
           WHERE archived_at IS NULL
             AND (
               (cardinality($1::text[]) > 0 AND domain_norm = ANY($1::text[]))
               OR (cardinality($2::text[]) > 0 AND lower(name) = ANY($2::text[]))
             )
           ORDER BY created_at ASC`,
          [[...missingCompanyDomains], [...missingCompanyNames]],
        );
        for (const r of existingCos.rows) {
          if (r.domain_norm) {
            const dom = r.domain_norm.toLowerCase();
            if (!companyIdByDomain.has(dom)) companyIdByDomain.set(dom, r.id);
          }
          const lower = r.name.toLowerCase();
          if (!companyIdByName.has(lower)) companyIdByName.set(lower, r.id);
        }
      }

      // =====================================================================
      // 2. PEOPLE (Non-destructive + operational consent + sticky withdrawn)
      // =====================================================================
      interface PreparedPerson {
        first_name: string | null;
        last_name: string | null;
        primary_email_norm: string;
        title: string | null;
        explicitCompanyId: string | null;
        fallbackCompanyId: string | null;
        owner_id: string | null;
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

      const peopleByEmail = new Map<string, PreparedPerson>();
      for (const p of bundle.people) {
        const email = normalizeEmail(p.primary_email_norm);
        if (!email) continue;
        const emailDom = normalizeDomain(email.split('@')[1]);
        const compDom = normalizeDomain(p.company_domain);
        const explicitCompanyId =
          (compDom ? companyIdByDomain.get(compDom) : undefined) ??
          (typeof p.company_name === 'string' ? companyIdByName.get(p.company_name.trim().toLowerCase()) : undefined) ??
          null;
        const fallbackCompanyId = emailDom ? (companyIdByDomain.get(emailDom) ?? null) : null;
        const customFields = withExternalRefsInCustomFields(p.custom_fields, p.external_refs);
        const consentVal: MigrationConsentState | null =
          p.consent_state === 'withdrawn' || p.consent_state === 'granted' || p.consent_state === 'unknown'
            ? p.consent_state
            : null;
        const item: PreparedPerson = {
          first_name: typeof p.first_name === 'string' && p.first_name.trim() ? p.first_name.trim() : null,
          last_name: typeof p.last_name === 'string' && p.last_name.trim() ? p.last_name.trim() : null,
          primary_email_norm: email,
          title: typeof p.title === 'string' && p.title.trim() ? p.title.trim() : null,
          explicitCompanyId,
          fallbackCompanyId,
          owner_id: typeof p.owner_id === 'string' && p.owner_id.trim() ? p.owner_id.trim() : null,
          consent_state: consentVal,
          custom_fields: customFields,
        };
        const prev = peopleByEmail.get(email);
        peopleByEmail.set(
          email,
          prev
            ? {
                first_name: item.first_name ?? prev.first_name,
                last_name: item.last_name ?? prev.last_name,
                primary_email_norm: email,
                title: item.title ?? prev.title,
                explicitCompanyId: item.explicitCompanyId ?? prev.explicitCompanyId,
                fallbackCompanyId: item.fallbackCompanyId ?? prev.fallbackCompanyId,
                owner_id: item.owner_id ?? prev.owner_id,
                consent_state: mergeConsentInBatch(prev.consent_state, item.consent_state),
                custom_fields: {
                  ...mergeObj(prev.custom_fields, item.custom_fields),
                  ...(prev.custom_fields.external_refs || item.custom_fields.external_refs
                    ? { external_refs: mergeObj(prev.custom_fields.external_refs, item.custom_fields.external_refs) }
                    : {}),
                },
              }
            : item,
        );
      }

      const peopleRows = [...peopleByEmail.values()];
      let peopleCreated = 0;
      let peopleUpdated = 0;
      let suppressedContacts = 0;

      if (peopleRows.length > 0) {
        interface ExistingPersonRow {
          id: string;
          first_name: string | null;
          last_name: string | null;
          primary_email_norm: string;
          title: string | null;
          company_id: string | null;
          consent_state: MigrationConsentState;
        }
        const existingPeopleRes = await client.query<ExistingPersonRow>(
          `SELECT id, first_name, last_name, primary_email_norm, title, company_id, consent_state
           FROM public.crm_people
           WHERE archived_at IS NULL
             AND primary_email_norm = ANY($1::text[])`,
          [peopleRows.map((p) => p.primary_email_norm)],
        );
        const existingPersonByEmail = new Map<string, ExistingPersonRow>();
        for (const r of existingPeopleRes.rows) {
          existingPersonByEmail.set(r.primary_email_norm.toLowerCase(), r);
        }

        const peopleToUpdate: Array<{
          existing: ExistingPersonRow;
          person: PreparedPerson;
          nextCompanyId: string | null;
          effectiveConsent: MigrationConsentState;
          nextConsentParam: MigrationConsentState | null;
        }> = [];
        const peopleToInsert: Array<{
          person: PreparedPerson;
          effectiveConsent: MigrationConsentState;
        }> = [];

        for (const p of peopleRows) {
          const existing = existingPersonByEmail.get(p.primary_email_norm);
          if (existing) {
            let effectiveConsent: MigrationConsentState = existing.consent_state;
            let nextConsentParam: MigrationConsentState | null = null;
            if (existing.consent_state === 'withdrawn') {
              effectiveConsent = 'withdrawn';
              if (p.consent_state === 'granted') {
                warnings.push(
                  `${input.source}: preserved existing 'withdrawn' consent for ${p.primary_email_norm} (re-import cannot downgrade withdrawn consent)`,
                );
              }
            } else if (p.consent_state === 'withdrawn') {
              effectiveConsent = 'withdrawn';
              nextConsentParam = 'withdrawn';
            } else if (p.consent_state === 'granted') {
              effectiveConsent = 'granted';
              nextConsentParam = 'granted';
            }
            if (effectiveConsent === 'withdrawn') suppressedContacts += 1;
            const nextCompanyId = p.explicitCompanyId ?? (existing.company_id ? null : p.fallbackCompanyId);
            personIdByEmail.set(p.primary_email_norm, existing.id);
            peopleToUpdate.push({ existing, person: p, nextCompanyId, effectiveConsent, nextConsentParam });
          } else {
            const effectiveConsent: MigrationConsentState = p.consent_state ?? 'unknown';
            if (effectiveConsent === 'withdrawn') suppressedContacts += 1;
            peopleToInsert.push({ person: p, effectiveConsent });
          }
        }

        peopleUpdated = peopleToUpdate.length;
        peopleCreated = peopleToInsert.length;

        if (!dryRun) {
          const withdrawnTargets: Array<{
            id: string;
            email: string;
            prevConsent: MigrationConsentState | null;
            newlyWithdrawn: boolean;
          }> = [];

          if (peopleToUpdate.length > 0) {
            const res = await client.query<{
              id: string;
              first_name: string | null;
              last_name: string | null;
              primary_email_norm: string;
              title: string | null;
              company_id: string | null;
              consent_state: MigrationConsentState;
            }>(
              `UPDATE public.crm_people AS p
               SET first_name = COALESCE(u.first_name, p.first_name),
                   last_name = COALESCE(u.last_name, p.last_name),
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
                 $1::uuid[], $2::text[], $3::text[], $4::text[], $5::uuid[], $6::text[], $7::jsonb[]
               ) AS u(id, first_name, last_name, title, company_id, consent_state, custom_fields)
               WHERE p.id = u.id
               RETURNING p.id, p.first_name, p.last_name, p.primary_email_norm, p.title, p.company_id, p.consent_state`,
              [
                peopleToUpdate.map((x) => x.existing.id),
                peopleToUpdate.map((x) => x.person.first_name),
                peopleToUpdate.map((x) => x.person.last_name),
                peopleToUpdate.map((x) => x.person.title),
                peopleToUpdate.map((x) => x.nextCompanyId),
                peopleToUpdate.map((x) => x.nextConsentParam),
                peopleToUpdate.map((x) => JSON.stringify(x.person.custom_fields)),
              ],
            );
            const afterById = new Map(res.rows.map((r) => [r.id, r]));
            for (const x of peopleToUpdate) {
              const after = afterById.get(x.existing.id);
              if (!after) continue;
              personIdByEmail.set(after.primary_email_norm.toLowerCase(), after.id);
              if (after.consent_state === 'withdrawn') {
                withdrawnTargets.push({
                  id: after.id,
                  email: after.primary_email_norm,
                  prevConsent: x.existing.consent_state,
                  newlyWithdrawn: x.existing.consent_state !== 'withdrawn',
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
            const res = await client.query<{
              id: string;
              first_name: string | null;
              last_name: string | null;
              primary_email_norm: string;
              title: string | null;
              company_id: string | null;
              consent_state: MigrationConsentState;
              inserted: boolean;
            }>(
              `INSERT INTO public.crm_people
                (org_id, first_name, last_name, primary_email_norm, title, company_id, owner_id, visibility_scope, consent_state, custom_fields)
               SELECT $1, u.first_name, u.last_name, u.email, u.title, u.company_id, u.owner_id, 'org', u.consent_state, u.custom_fields
               FROM unnest(
                 $2::text[], $3::text[], $4::text[], $5::text[], $6::uuid[], $7::text[], $8::text[], $9::jsonb[]
               ) AS u(first_name, last_name, email, title, company_id, owner_id, consent_state, custom_fields)
               ON CONFLICT (org_id, primary_email_norm) WHERE primary_email_norm IS NOT NULL AND archived_at IS NULL
               DO UPDATE SET
                 first_name = COALESCE(EXCLUDED.first_name, public.crm_people.first_name),
                 last_name = COALESCE(EXCLUDED.last_name, public.crm_people.last_name),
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
               RETURNING id, first_name, last_name, primary_email_norm, title, company_id, consent_state, (xmax = 0) AS inserted`,
              [
                ctx.orgId,
                peopleToInsert.map((x) => x.person.first_name),
                peopleToInsert.map((x) => x.person.last_name),
                peopleToInsert.map((x) => x.person.primary_email_norm),
                peopleToInsert.map((x) => x.person.title),
                peopleToInsert.map((x) => x.person.explicitCompanyId ?? x.person.fallbackCompanyId),
                peopleToInsert.map((x) => x.person.owner_id ?? migCtx.actorId),
                peopleToInsert.map((x) => x.effectiveConsent),
                peopleToInsert.map((x) => JSON.stringify(x.person.custom_fields)),
              ],
            );
            for (const r of res.rows) {
              personIdByEmail.set(r.primary_email_norm.toLowerCase(), r.id);
              if (r.consent_state === 'withdrawn') {
                withdrawnTargets.push({
                  id: r.id,
                  email: r.primary_email_norm,
                  prevConsent: null,
                  newlyWithdrawn: true,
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
          }

          // Bulk operational opt-out side effects matching withdraw-consent.ts (zero N+1 queries)
          if (withdrawnTargets.length > 0) {
            const withdrawnIds = withdrawnTargets.map((w) => w.id);
            const reason = `migration_opt_out:${input.source}`;

            const expiredPropsRes = await client.query<{ id: string; person_id: string }>(
              `UPDATE public.crm_agent_proposals
               SET status = 'expired', updated_at = now()
               WHERE org_id = $1 AND person_id = ANY($2::uuid[]) AND status = 'pending'
                 AND (kind = 'reply_response' OR payload_json ? 'from_email')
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
        }
      }

      const missingPersonEmails = new Set<string>();
      for (const d of bundle.deals) {
        const email = normalizeEmail(d.contact_email);
        if (email && !personIdByEmail.has(email)) missingPersonEmails.add(email);
      }
      if (missingPersonEmails.size > 0) {
        const existingPeople = await client.query<{ id: string; primary_email_norm: string }>(
          `SELECT id, primary_email_norm
           FROM public.crm_people
           WHERE archived_at IS NULL
             AND primary_email_norm = ANY($1::text[])`,
          [[...missingPersonEmails]],
        );
        for (const r of existingPeople.rows) {
          const email = r.primary_email_norm.toLowerCase();
          if (!personIdByEmail.has(email)) personIdByEmail.set(email, r.id);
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
            { stageSlug, status, rawStage: sourceStage, pipelineSlug },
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
          title: string;
          pipeline_slug: string | null;
          stage_slug: string | null;
          status: 'open' | 'won' | 'lost' | null;
          source_stage?: string;
          stage_warning_deferred: boolean;
          amount_cents: number | null;
          currency: string | null;
          probability_bps: number | null;
          close_date: string | null;
          company_id: string | null;
          dry_company_key: string | null;
          person_id: string | null;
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
          title: next.title || prev.title,
          pipeline_slug: next.has_pipeline ? next.pipeline_slug : (prev.has_pipeline ? prev.pipeline_slug : next.pipeline_slug ?? prev.pipeline_slug),
          stage_slug: next.has_stage ? next.stage_slug : prev.stage_slug,
          status: next.has_stage ? next.status : prev.status,
          source_stage: next.has_stage ? next.source_stage : prev.source_stage,
          stage_warning_deferred: next.has_stage ? next.stage_warning_deferred : prev.stage_warning_deferred,
          amount_cents: next.has_amount ? next.amount_cents : prev.amount_cents,
          currency: next.has_currency ? next.currency : prev.currency,
          probability_bps: next.has_probability ? next.probability_bps : prev.probability_bps,
          close_date: next.has_close_date ? next.close_date : prev.close_date,
          company_id: next.company_id ?? prev.company_id,
          dry_company_key: next.dry_company_key ?? prev.dry_company_key,
          person_id: next.person_id ?? prev.person_id,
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
        for (const d of bundle.deals) {
          const title = String(d.title ?? 'Untitled Deal').trim() || 'Untitled Deal';
          const compDom = normalizeDomain(d.company_domain);
          const lowerCompName = typeof d.company_name === 'string' ? d.company_name.trim().toLowerCase() : '';
          const companyId =
            (compDom ? companyIdByDomain.get(compDom) : undefined) ??
            (lowerCompName ? companyIdByName.get(lowerCompName) : undefined) ??
            null;
          const dryCompanyKey = companyId
            ? null
            : (compDom ? dryCompanyKeyByDomain.get(compDom) : undefined) ??
              (lowerCompName ? dryCompanyKeyByName.get(lowerCompName) : undefined) ??
              null;
          const contactEmail = normalizeEmail(d.contact_email);
          const personId = contactEmail ? (personIdByEmail.get(contactEmail) ?? null) : null;
          const refs = mergeObj(d.external_refs, undefined);
          const extId = typeof refs[extRefKey] === 'string' && refs[extRefKey].trim() ? refs[extRefKey].trim() : null;
          const customFields = withExternalRefsInCustomFields(d.custom_fields, d.external_refs);
          const present = mergePresentFields(d.present_fields, undefined);

          const hasPipeline = present.has('pipeline_slug');
          const hasStage = present.has('stage_slug') || (d.stage_slug !== undefined && d.stage_slug !== null);
          const hasAmount = present.has('amount_cents') || (d.amount_cents !== undefined && d.amount_cents !== null);
          const hasCurrency = present.has('currency') || (typeof d.currency === 'string' && /^[A-Z]{3}$/.test(d.currency.trim().toUpperCase()));
          const hasProbability = present.has('probability_bps') || (d.probability_bps !== undefined && d.probability_bps !== null);
          const hasCloseDate = present.has('close_date') || Boolean(d.close_date);

          const rawStatus = d.status === 'won' || d.status === 'lost' ? d.status : (d.status === 'open' ? 'open' : null);
          const prepared: PreparedDeal = {
            title,
            pipeline_slug: typeof d.pipeline_slug === 'string' && d.pipeline_slug.trim() ? d.pipeline_slug.trim() : null,
            stage_slug: hasStage && typeof d.stage_slug === 'string' ? d.stage_slug : null,
            status: hasStage ? (rawStatus ?? 'open') : null,
            source_stage: typeof d.source_stage === 'string' ? d.source_stage : undefined,
            stage_warning_deferred: Boolean(d.stage_warning_deferred),
            amount_cents: hasAmount ? Number(d.amount_cents) : null,
            currency: hasCurrency && typeof d.currency === 'string' ? d.currency.trim().toUpperCase() : null,
            probability_bps: hasProbability ? Number(d.probability_bps) : null,
            close_date: hasCloseDate && d.close_date ? String(d.close_date) : null,
            company_id: companyId,
            dry_company_key: dryCompanyKey,
            person_id: personId,
            ext_id: extId,
            has_pipeline: hasPipeline,
            has_stage: hasStage,
            has_amount: hasAmount,
            has_currency: hasCurrency,
            has_probability: hasProbability,
            has_close_date: hasCloseDate,
            custom_fields: customFields,
          };

          const dedupeKey = extId
            ? `ext:${extId}`
            : `ct:${companyId ?? dryCompanyKey ?? ''}:${title.toLowerCase()}`;
          const prev = dedupedDeals.get(dedupeKey);
          dedupedDeals.set(dedupeKey, prev ? mergeDeal(prev, prepared) : prepared);
        }

        const preparedDeals = [...dedupedDeals.values()];
        const lookupDealExtIds = [...new Set(preparedDeals.map((d) => d.ext_id).filter((v): v is string => Boolean(v)))];
        const lookupDealTitles = [...new Set(preparedDeals.filter((d) => !d.ext_id).map((d) => d.title.toLowerCase()))];

        interface ExistingDealRow {
          id: string;
          title: string;
          pipeline_slug: string;
          stage_slug: string;
          status: 'open' | 'won' | 'lost';
          amount_cents: string;
          currency: string;
          probability_bps: number;
          close_date: string | null;
          company_id: string | null;
          primary_person_id: string | null;
          ext_id: string | null;
          external_refs: Record<string, unknown> | null;
        }
        const existingDealsRes =
          lookupDealExtIds.length > 0 || lookupDealTitles.length > 0
            ? await client.query<ExistingDealRow>(
                `SELECT id, title, pipeline_slug, stage_slug, status, amount_cents::text, currency,
                        probability_bps, close_date::text, company_id, primary_person_id,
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
          const candidates = deal.dry_company_key
            ? []
            : (existingDealsByCompanyTitle.get(`${deal.company_id ?? ''}::${deal.title.toLowerCase()}`) ?? []);
          if (candidates.length === 0) {
            dealsToInsert.push(deal);
          } else if (candidates.length === 1 && !hasAnyExternalId(candidates[0]!.external_refs, candidates[0]!.ext_id)) {
            stageDealUpdate(candidates[0]!, deal);
          } else {
            const reason = candidates.length > 1 ? 'multiple_title_matches' : 'existing_has_external_id';
            const action = confirmAmbiguous ? 'updated_confirmed' : 'skipped';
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
            if (confirmAmbiguous) stageDealUpdate(candidates[0]!, deal);
          }
        }

        const resolvedUpdates = [...dealsToUpdateById.values()].map(({ existing, deal }) => {
          const nextPipelineSlug = deal.has_pipeline ? deal.pipeline_slug : null;
          const effectivePipeline = nextPipelineSlug ?? existing.pipeline_slug;
          let nextStageSlug: string | null = null;
          let nextStatus: 'open' | 'won' | 'lost' | null = null;
          let nextProbabilityBps: number | null = deal.has_probability ? deal.probability_bps : null;

          if (deal.has_stage) {
            const resolved = resolveStageAndProb(
              effectivePipeline,
              deal.stage_slug ?? 'qualification',
              deal.status ?? 'open',
              deal.source_stage,
            );
            if (
              deal.stage_warning_deferred &&
              deal.source_stage &&
              !isImportedDealStageMatched(
                deal.source_stage,
                effectivePipeline,
                stagesByPipeline.get(effectivePipeline),
              )
            ) {
              warnings.push(
                `${input.source}: unmapped deal stage "${deal.source_stage}" for deal "${deal.title}" (defaulted to "${resolved.stageSlug}")`,
              );
            }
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

          const nextAmountCents = deal.has_amount ? deal.amount_cents : null;
          const nextCurrency = deal.has_currency ? deal.currency : null;
          const nextCloseDate = deal.has_close_date ? deal.close_date : null;

          const effCurrency = nextCurrency ?? existing.currency;
          const effAmount = nextAmountCents ?? Number(existing.amount_cents);
          totalDealAmountByCurrency[effCurrency] = (totalDealAmountByCurrency[effCurrency] ?? 0) + effAmount;

          return {
            existing,
            deal,
            nextPipelineSlug,
            nextStageSlug,
            nextStatus,
            nextAmountCents,
            nextCurrency,
            nextProbabilityBps,
            nextCloseDate,
          };
        });

        const resolvedInserts = dealsToInsert.map((deal) => {
          const insertPipeline = deal.pipeline_slug ?? defaultPipeline;
          const resolved = resolveStageAndProb(
            insertPipeline,
            deal.stage_slug ?? 'qualification',
            deal.status ?? 'open',
            deal.source_stage,
          );
          if (
            deal.stage_warning_deferred &&
            deal.source_stage &&
            !isImportedDealStageMatched(
              deal.source_stage,
              insertPipeline,
              stagesByPipeline.get(insertPipeline),
            )
          ) {
            warnings.push(
              `${input.source}: unmapped deal stage "${deal.source_stage}" for deal "${deal.title}" (defaulted to "${resolved.stageSlug}")`,
            );
          }
          const insertProbabilityBps = deal.has_probability ? deal.probability_bps! : resolved.probabilityBps;
          const insertAmountCents = deal.has_amount ? deal.amount_cents! : 0;
          const insertCurrency = deal.has_currency ? deal.currency! : 'USD';

          totalDealAmountByCurrency[insertCurrency] =
            (totalDealAmountByCurrency[insertCurrency] ?? 0) + insertAmountCents;

          return {
            deal,
            pipelineSlug: insertPipeline,
            stageSlug: resolved.stageSlug,
            status: resolved.status,
            amountCents: insertAmountCents,
            currency: insertCurrency,
            probabilityBps: insertProbabilityBps,
          };
        });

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
                   amount_cents = COALESCE(u.amount_cents, d.amount_cents),
                   currency = COALESCE(u.currency, d.currency),
                   probability_bps = COALESCE(u.probability_bps, d.probability_bps),
                   close_date = COALESCE(u.close_date, d.close_date),
                   company_id = COALESCE(u.company_id, d.company_id),
                   primary_person_id = COALESCE(u.person_id, d.primary_person_id),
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
                 $1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::text[], $8::smallint[], $9::date[], $10::uuid[], $11::uuid[], $12::jsonb[]
               ) AS u(id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, close_date, company_id, person_id, custom_fields)
               WHERE d.id = u.id
               RETURNING d.id, d.title, d.pipeline_slug, d.stage_slug, d.status, d.amount_cents::text, d.currency, d.probability_bps, d.close_date::text, d.company_id, d.primary_person_id`,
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
              ],
            );
            const afterById = new Map(res.rows.map((r) => [r.id, r]));
            for (const x of resolvedUpdates) {
              const after = afterById.get(x.existing.id);
              if (!after) continue;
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
            const res = await client.query<{
              id: string;
              title: string;
              pipeline_slug: string;
              stage_slug: string;
              status: string;
              amount_cents: string;
              currency: string;
              probability_bps: number;
              close_date: string | null;
              company_id: string | null;
              primary_person_id: string | null;
            }>(
              `INSERT INTO public.crm_deals
                (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, close_date, company_id, primary_person_id, owner_id, visibility_scope, custom_fields)
               SELECT $1, u.title, u.pipeline_slug, u.stage_slug, u.status, u.amount_cents, u.currency, u.probability_bps, u.close_date, u.company_id, u.person_id, u.owner_id, 'org', u.custom_fields
               FROM unnest(
                 $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::text[], $8::smallint[], $9::date[], $10::uuid[], $11::uuid[], $12::text[], $13::jsonb[]
               ) AS u(title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, close_date, company_id, person_id, owner_id, custom_fields)
               RETURNING id, title, pipeline_slug, stage_slug, status, amount_cents::text, currency, probability_bps, close_date::text, company_id, primary_person_id`,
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
              ],
            );
            for (const r of res.rows) {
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
            }
          }
        }
      }

      // =====================================================================
      // 4. LISTS & AUDIT (skipped completely on dry_run)
      // =====================================================================
      let listsCount = 0;
      let listEntries = 0;

      if (!dryRun) {
        const uniqueLists = new Map<string, string>();
        const validAssignments: Array<{ listSlug: string; personId: string }> = [];
        for (const assign of bundle.listAssignments) {
          const personId = personIdByEmail.get(assign.email.toLowerCase());
          if (!personId) continue;
          uniqueLists.set(assign.listSlug, assign.listName);
          validAssignments.push({ listSlug: assign.listSlug, personId });
        }

        if (uniqueLists.size > 0) {
          const listSlugs = [...uniqueLists.keys()];
          const listNames = listSlugs.map((s) => uniqueLists.get(s)!);
          const lRes = await client.query<{ id: string; slug: string }>(
            `INSERT INTO public.crm_lists (org_id, slug, name, target_object_slug)
             SELECT $1, u.slug, u.name, 'person'
             FROM unnest($2::text[], $3::text[]) AS u(slug, name)
             ON CONFLICT (org_id, slug) DO UPDATE SET name = EXCLUDED.name
             RETURNING id, slug`,
            [ctx.orgId, listSlugs, listNames],
          );
          const listIdBySlug = new Map(lRes.rows.map((r) => [r.slug, r.id]));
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
          listsCount = uniqueLists.size;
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
        lists: listsCount,
        listEntries,
        conflicts,
        suppressedContacts,
        totalDealAmountByCurrency,
        warnings,
      };
    });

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
        conflicts: out.conflicts,
        suppressed_contacts: out.suppressedContacts,
        total_deal_amount_by_currency: out.totalDealAmountByCurrency,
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
      total_deal_amount_by_currency: out.totalDealAmountByCurrency,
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
