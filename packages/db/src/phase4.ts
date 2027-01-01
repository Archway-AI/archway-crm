import type { Pool, PoolClient } from 'pg';
import {
  normalizeDomain,
  normalizeEmail,
  parseIncumbentCrmExport,
  resolveImportedDealStage,
  type MigrationSource,
} from '@archwayai/crm-contracts';
import { withOrgReadQuery, withOrgTx } from './pool.js';
import { UPCOMING_BOOKINGS_SQL } from './upcoming-bookings.js';
import { CrmDomainError, type ActorContext, type CrmRepository } from './repository.js';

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
    input: {
      source: MigrationSource;
      defaultPipelineSlug?: string;
      companiesCsv?: string;
      peopleCsv?: string;
      dealsCsv?: string;
    },
  ): Promise<{
    source: MigrationSource;
    imported: { companies: number; people: number; deals: number; lists: number; listEntries: number };
    warnings: string[];
  }> {
    const explicitPipelineSlug = input.defaultPipelineSlug?.trim() || undefined;
    const bundle = parseIncumbentCrmExport(
      input.source,
      {
        companiesCsv: input.companiesCsv,
        peopleCsv: input.peopleCsv,
        dealsCsv: input.dealsCsv,
      },
      { defaultPipelineSlug: explicitPipelineSlug },
    );

    const migCtx: ActorContext = { ...ctx, sourceKind: 'bulk' };

    const out = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      await this.assertRecordQuotaTx(
        client,
        ctx.orgId,
        bundle.companies.length + bundle.people.length + bundle.deals.length,
      );

      const companyIdByDomain = new Map<string, string>();
      const companyIdByName = new Map<string, string>();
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

      const domainCoMap = new Map<string, Record<string, unknown>>();
      const noDomainCoMap = new Map<string, Record<string, unknown>>();
      for (const c of bundle.companies) {
        const normDom = normalizeDomain(c.domain_norm);
        if (normDom) {
          const prev = domainCoMap.get(normDom);
          domainCoMap.set(
            normDom,
            prev
              ? {
                  ...prev,
                  ...c,
                  domain_norm: normDom,
                  external_refs: mergeObj(prev.external_refs, c.external_refs),
                  custom_fields: mergeObj(prev.custom_fields, c.custom_fields),
                }
              : { ...c, domain_norm: normDom },
          );
        } else {
          const key = String(c.name ?? 'Untitled Company').trim().toLowerCase();
          const prev = noDomainCoMap.get(key);
          noDomainCoMap.set(
            key,
            prev
              ? {
                  ...prev,
                  ...c,
                  external_refs: mergeObj(prev.external_refs, c.external_refs),
                  custom_fields: mergeObj(prev.custom_fields, c.custom_fields),
                }
              : c,
          );
        }
      }

      const domainCos = [...domainCoMap.values()];
      if (domainCos.length > 0) {
        const res = await client.query<{ id: string; name: string; domain_norm: string; inserted: boolean }>(
          `INSERT INTO public.crm_companies
            (org_id, name, domain_norm, industry, arr_cents, currency, owner_id, visibility_scope, lifecycle_stage, external_refs, custom_fields)
           SELECT $1, u.name, u.domain_norm, u.industry, u.arr_cents, u.currency, u.owner_id, 'org', u.lifecycle_stage, u.external_refs, u.custom_fields
           FROM unnest(
             $2::text[], $3::text[], $4::text[], $5::bigint[], $6::text[], $7::text[], $8::text[], $9::jsonb[], $10::jsonb[]
           ) AS u(name, domain_norm, industry, arr_cents, currency, owner_id, lifecycle_stage, external_refs, custom_fields)
           ON CONFLICT (org_id, domain_norm) WHERE domain_norm IS NOT NULL AND archived_at IS NULL
           DO UPDATE SET
             name = COALESCE(NULLIF(EXCLUDED.name, ''), public.crm_companies.name),
             industry = COALESCE(EXCLUDED.industry, public.crm_companies.industry),
             arr_cents = COALESCE(EXCLUDED.arr_cents, public.crm_companies.arr_cents),
             lifecycle_stage = COALESCE(EXCLUDED.lifecycle_stage, public.crm_companies.lifecycle_stage),
             external_refs = public.crm_companies.external_refs || EXCLUDED.external_refs,
             custom_fields = public.crm_companies.custom_fields || EXCLUDED.custom_fields,
             updated_at = now()
           RETURNING id, name, domain_norm, (xmax = 0) AS inserted`,
          [
            ctx.orgId,
            domainCos.map((c) => String(c.name ?? 'Untitled Company')),
            domainCos.map((c) => String(c.domain_norm)),
            domainCos.map((c) => (c.industry ? String(c.industry) : null)),
            domainCos.map((c) => (c.arr_cents !== undefined && c.arr_cents !== null ? Number(c.arr_cents) : null)),
            domainCos.map((c) => String(c.currency ?? 'USD')),
            domainCos.map((c) => String(c.owner_id ?? migCtx.actorId)),
            domainCos.map((c) => String(c.lifecycle_stage ?? 'prospect')),
            domainCos.map((c) => JSON.stringify(mergeObj(c.external_refs, undefined))),
            domainCos.map((c) => JSON.stringify(mergeObj(c.custom_fields, undefined))),
          ],
        );
        for (const r of res.rows) {
          companyIdByDomain.set(r.domain_norm.toLowerCase(), r.id);
          companyIdByName.set(r.name.toLowerCase(), r.id);
          auditObjSlugs.push('company');
          auditRecIds.push(r.id);
          auditActions.push(r.inserted ? 'record.created' : 'record.updated');
          auditChanges.push(JSON.stringify({ domain_norm: r.domain_norm, migration_source: input.source }));
        }
      }

      const noDomainCompanies = [...noDomainCoMap.values()];
      let noDomainProcessed = 0;
      if (noDomainCompanies.length > 0) {
        const lookupNames = [...new Set(noDomainCompanies.map((c) => String(c.name ?? '').trim().toLowerCase()).filter(Boolean))];
        const lookupExtIds = [
          ...new Set(
            noDomainCompanies
              .map((c) => {
                const refs = mergeObj(c.external_refs, undefined);
                return typeof refs[extRefKey] === 'string' ? refs[extRefKey].trim() : '';
              })
              .filter(Boolean),
          ),
        ];
        const existingNoDom = await client.query<{ id: string; name: string; ext_id: string | null }>(
          `SELECT id, name, external_refs->>$1 AS ext_id
           FROM public.crm_companies
           WHERE archived_at IS NULL
             AND (
               (cardinality($2::text[]) > 0 AND lower(name) = ANY($2::text[]))
               OR (cardinality($3::text[]) > 0 AND external_refs->>$1 = ANY($3::text[]))
             )
           ORDER BY created_at ASC`,
          [extRefKey, lookupNames, lookupExtIds],
        );
        const existingByExtId = new Map<string, string>();
        const existingByLowerName = new Map<string, string>();
        for (const row of existingNoDom.rows) {
          if (row.ext_id && !existingByExtId.has(row.ext_id)) existingByExtId.set(row.ext_id, row.id);
          const lower = row.name.toLowerCase();
          if (!existingByLowerName.has(lower)) existingByLowerName.set(lower, row.id);
        }

        const noDomToUpdateById = new Map<string, { id: string; company: Record<string, unknown> }>();
        const noDomToInsert: Record<string, unknown>[] = [];
        for (const c of noDomainCompanies) {
          const refs = mergeObj(c.external_refs, undefined);
          const extId = typeof refs[extRefKey] === 'string' ? refs[extRefKey].trim() : '';
          const lower = String(c.name ?? 'Untitled Company').trim().toLowerCase();
          const matchedId = (extId ? existingByExtId.get(extId) : undefined) ?? existingByLowerName.get(lower);
          if (matchedId) {
            companyIdByName.set(lower, matchedId);
            const prev = noDomToUpdateById.get(matchedId);
            noDomToUpdateById.set(
              matchedId,
              prev
                ? {
                    id: matchedId,
                    company: {
                      ...prev.company,
                      ...c,
                      name: c.name || prev.company.name,
                      industry: c.industry ?? prev.company.industry,
                      arr_cents: c.arr_cents ?? prev.company.arr_cents,
                      lifecycle_stage: c.lifecycle_stage ?? prev.company.lifecycle_stage,
                      external_refs: mergeObj(prev.company.external_refs, c.external_refs),
                      custom_fields: mergeObj(prev.company.custom_fields, c.custom_fields),
                    },
                  }
                : { id: matchedId, company: c },
            );
          } else {
            noDomToInsert.push(c);
          }
        }
        const noDomToUpdate = [...noDomToUpdateById.values()];
        noDomainProcessed = noDomToUpdate.length + noDomToInsert.length;

        if (noDomToUpdate.length > 0) {
          const res = await client.query<{ id: string; name: string }>(
            `UPDATE public.crm_companies AS co
             SET name = COALESCE(NULLIF(u.name, ''), co.name),
                 industry = COALESCE(u.industry, co.industry),
                 arr_cents = COALESCE(u.arr_cents, co.arr_cents),
                 lifecycle_stage = COALESCE(u.lifecycle_stage, co.lifecycle_stage),
                 external_refs = co.external_refs || u.external_refs,
                 custom_fields = co.custom_fields || u.custom_fields,
                 updated_at = now()
             FROM unnest(
               $1::uuid[], $2::text[], $3::text[], $4::bigint[], $5::text[], $6::jsonb[], $7::jsonb[]
             ) AS u(id, name, industry, arr_cents, lifecycle_stage, external_refs, custom_fields)
             WHERE co.id = u.id
             RETURNING co.id, co.name`,
            [
              noDomToUpdate.map((x) => x.id),
              noDomToUpdate.map((x) => String(x.company.name ?? 'Untitled Company')),
              noDomToUpdate.map((x) => (x.company.industry ? String(x.company.industry) : null)),
              noDomToUpdate.map((x) =>
                x.company.arr_cents !== undefined && x.company.arr_cents !== null ? Number(x.company.arr_cents) : null,
              ),
              noDomToUpdate.map((x) => String(x.company.lifecycle_stage ?? 'prospect')),
              noDomToUpdate.map((x) => JSON.stringify(mergeObj(x.company.external_refs, undefined))),
              noDomToUpdate.map((x) => JSON.stringify(mergeObj(x.company.custom_fields, undefined))),
            ],
          );
          for (const r of res.rows) {
            companyIdByName.set(r.name.toLowerCase(), r.id);
            auditObjSlugs.push('company');
            auditRecIds.push(r.id);
            auditActions.push('record.updated');
            auditChanges.push(JSON.stringify({ name: r.name, migration_source: input.source }));
          }
        }

        if (noDomToInsert.length > 0) {
          const res = await client.query<{ id: string; name: string }>(
            `INSERT INTO public.crm_companies
              (org_id, name, domain_norm, industry, arr_cents, currency, owner_id, visibility_scope, lifecycle_stage, external_refs, custom_fields)
             SELECT $1, u.name, NULL, u.industry, u.arr_cents, u.currency, u.owner_id, 'org', u.lifecycle_stage, u.external_refs, u.custom_fields
             FROM unnest(
               $2::text[], $3::text[], $4::bigint[], $5::text[], $6::text[], $7::text[], $8::jsonb[], $9::jsonb[]
             ) AS u(name, industry, arr_cents, currency, owner_id, lifecycle_stage, external_refs, custom_fields)
             RETURNING id, name`,
            [
              ctx.orgId,
              noDomToInsert.map((c) => String(c.name ?? 'Untitled Company')),
              noDomToInsert.map((c) => (c.industry ? String(c.industry) : null)),
              noDomToInsert.map((c) => (c.arr_cents !== undefined && c.arr_cents !== null ? Number(c.arr_cents) : null)),
              noDomToInsert.map((c) => String(c.currency ?? 'USD')),
              noDomToInsert.map((c) => String(c.owner_id ?? migCtx.actorId)),
              noDomToInsert.map((c) => String(c.lifecycle_stage ?? 'prospect')),
              noDomToInsert.map((c) => JSON.stringify(mergeObj(c.external_refs, undefined))),
              noDomToInsert.map((c) => JSON.stringify(mergeObj(c.custom_fields, undefined))),
            ],
          );
          for (const r of res.rows) {
            companyIdByName.set(r.name.toLowerCase(), r.id);
            auditObjSlugs.push('company');
            auditRecIds.push(r.id);
            auditActions.push('record.created');
            auditChanges.push(JSON.stringify({ name: r.name, migration_source: input.source }));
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

      // 2. Bulk upsert people
      const peopleByEmail = new Map<string, Record<string, unknown> & { resolvedCompanyId: string | null }>();
      for (const p of bundle.people) {
        const email = normalizeEmail(p.primary_email_norm);
        if (!email) continue;
        const emailDom = normalizeDomain(email.split('@')[1]);
        const compDom = normalizeDomain(p.company_domain);
        const companyId =
          (compDom ? companyIdByDomain.get(compDom) : undefined) ??
          (typeof p.company_name === 'string' ? companyIdByName.get(p.company_name.trim().toLowerCase()) : undefined) ??
          (emailDom ? companyIdByDomain.get(emailDom) : undefined) ??
          null;
        const customFields = withExternalRefsInCustomFields(p.custom_fields, p.external_refs);
        const prev = peopleByEmail.get(email);
        peopleByEmail.set(
          email,
          prev
            ? {
                ...prev,
                ...p,
                primary_email_norm: email,
                resolvedCompanyId: companyId ?? prev.resolvedCompanyId,
                custom_fields: {
                  ...mergeObj(prev.custom_fields, customFields),
                  ...(prev.custom_fields && customFields.external_refs
                    ? { external_refs: mergeObj((prev.custom_fields as Record<string, unknown>).external_refs, customFields.external_refs) }
                    : {}),
                },
              }
            : { ...p, primary_email_norm: email, resolvedCompanyId: companyId, custom_fields: customFields },
        );
      }
      const peopleRows = [...peopleByEmail.values()];
      if (peopleRows.length > 0) {
        const res = await client.query<{ id: string; primary_email_norm: string; inserted: boolean }>(
          `INSERT INTO public.crm_people
            (org_id, first_name, last_name, primary_email_norm, title, company_id, owner_id, visibility_scope, custom_fields)
           SELECT $1, u.first_name, u.last_name, u.email, u.title, u.company_id, u.owner_id, 'org', u.custom_fields
           FROM unnest(
             $2::text[], $3::text[], $4::text[], $5::text[], $6::uuid[], $7::text[], $8::jsonb[]
           ) AS u(first_name, last_name, email, title, company_id, owner_id, custom_fields)
           ON CONFLICT (org_id, primary_email_norm) WHERE primary_email_norm IS NOT NULL AND archived_at IS NULL
           DO UPDATE SET
             first_name = COALESCE(EXCLUDED.first_name, public.crm_people.first_name),
             last_name = COALESCE(EXCLUDED.last_name, public.crm_people.last_name),
             title = COALESCE(EXCLUDED.title, public.crm_people.title),
             company_id = COALESCE(EXCLUDED.company_id, public.crm_people.company_id),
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
           RETURNING id, primary_email_norm, (xmax = 0) AS inserted`,
          [
            ctx.orgId,
            peopleRows.map((p) => (p.first_name ? String(p.first_name) : null)),
            peopleRows.map((p) => (p.last_name ? String(p.last_name) : null)),
            peopleRows.map((p) => String(p.primary_email_norm)),
            peopleRows.map((p) => (p.title ? String(p.title) : null)),
            peopleRows.map((p) => p.resolvedCompanyId),
            peopleRows.map((p) => String(p.owner_id ?? migCtx.actorId)),
            peopleRows.map((p) => JSON.stringify(mergeObj(p.custom_fields, undefined))),
          ],
        );
        for (const r of res.rows) {
          personIdByEmail.set(r.primary_email_norm.toLowerCase(), r.id);
          auditObjSlugs.push('person');
          auditRecIds.push(r.id);
          auditActions.push(r.inserted ? 'record.created' : 'record.updated');
          auditChanges.push(JSON.stringify({ primary_email_norm: r.primary_email_norm, migration_source: input.source }));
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

      let dealsProcessed = 0;
      if (bundle.deals.length > 0) {
        let resolvedPipelineSlug = explicitPipelineSlug;
        if (!resolvedPipelineSlug) {
          const defaultPipRes = await client.query<{ slug: string }>(
            `SELECT slug
             FROM public.crm_pipelines
             WHERE archived_at IS NULL
             ORDER BY is_default DESC, display_order ASC, slug ASC
             LIMIT 1`,
          );
          resolvedPipelineSlug = defaultPipRes.rows[0]?.slug ?? 'sales';
        }
        const pipelineStagesRes = await client.query<{
          slug: string;
          name: string;
          stage_category: 'open' | 'won' | 'lost';
          position: number;
        }>(
          `SELECT s.slug, s.name, s.stage_category, s.position
           FROM public.crm_pipeline_stages s
           JOIN public.crm_pipelines p ON p.org_id = s.org_id AND p.id = s.pipeline_id
           WHERE p.slug = $1 AND p.archived_at IS NULL
           ORDER BY s.position ASC, s.slug ASC`,
          [resolvedPipelineSlug],
        );
        const pipelineStages = pipelineStagesRes.rows;
        interface PreparedDeal {
          title: string;
          pipeline_slug: string;
          stage_slug: string;
          status: string;
          amount_cents: number;
          currency: string;
          close_date: string | null;
          company_id: string | null;
          person_id: string | null;
          ext_id: string | null;
          custom_fields: Record<string, unknown>;
        }
        const dedupedDeals = new Map<string, PreparedDeal>();
        for (const d of bundle.deals) {
          const title = String(d.title ?? 'Untitled Deal').trim() || 'Untitled Deal';
          const compDom = normalizeDomain(d.company_domain);
          const companyId =
            (compDom ? companyIdByDomain.get(compDom) : undefined) ??
            (typeof d.company_name === 'string' ? companyIdByName.get(d.company_name.trim().toLowerCase()) : undefined) ??
            null;
          const contactEmail = normalizeEmail(d.contact_email);
          const personId = contactEmail ? personIdByEmail.get(contactEmail) ?? null : null;
          const refs = mergeObj(d.external_refs, undefined);
          const extId = typeof refs[extRefKey] === 'string' && refs[extRefKey].trim() ? refs[extRefKey].trim() : null;
          const customFields = withExternalRefsInCustomFields(d.custom_fields, d.external_refs);
          const dedupeKey = extId ? `ext:${extId}` : `ct:${companyId ?? ''}:${title.toLowerCase()}`;
          const prev = dedupedDeals.get(dedupeKey);
          const currencyRaw = typeof d.currency === 'string' ? d.currency.trim().toUpperCase() : 'USD';
          const currency = /^[A-Z]{3}$/.test(currencyRaw) ? currencyRaw : 'USD';
          const rawStatus = String(d.status ?? 'open');
          const mappedStatus: 'open' | 'won' | 'lost' =
            rawStatus === 'won' || rawStatus === 'lost' ? rawStatus : 'open';
          const resolvedStage = resolveImportedDealStage(
            {
              stageSlug: String(d.stage_slug ?? 'qualification'),
              status: mappedStatus,
              rawStage: typeof d.source_stage === 'string' ? d.source_stage : undefined,
            },
            pipelineStages,
          );
          dedupedDeals.set(dedupeKey, {
            title,
            pipeline_slug: resolvedPipelineSlug,
            stage_slug: resolvedStage.stageSlug,
            status: resolvedStage.status,
            amount_cents: Number(d.amount_cents ?? 0),
            currency,
            close_date: d.close_date ? String(d.close_date) : prev?.close_date ?? null,
            company_id: companyId ?? prev?.company_id ?? null,
            person_id: personId ?? prev?.person_id ?? null,
            ext_id: extId ?? prev?.ext_id ?? null,
            custom_fields: prev
              ? {
                  ...mergeObj(prev.custom_fields, customFields),
                  ...(prev.custom_fields.external_refs || customFields.external_refs
                    ? { external_refs: mergeObj(prev.custom_fields.external_refs, customFields.external_refs) }
                    : {}),
                }
              : customFields,
          });
        }

        const preparedDeals = [...dedupedDeals.values()];
        const lookupDealExtIds = [...new Set(preparedDeals.map((d) => d.ext_id).filter((v): v is string => Boolean(v)))];
        const lookupDealTitles = [...new Set(preparedDeals.map((d) => d.title.toLowerCase()))];

        const existingDealsRes = await client.query<{
          id: string;
          title: string;
          company_id: string | null;
          ext_id: string | null;
        }>(
          `SELECT id, title, company_id, custom_fields->'external_refs'->>$1 AS ext_id
           FROM public.crm_deals
           WHERE archived_at IS NULL
             AND (
               (cardinality($2::text[]) > 0 AND custom_fields->'external_refs'->>$1 = ANY($2::text[]))
               OR (cardinality($3::text[]) > 0 AND lower(title) = ANY($3::text[]))
             )
           ORDER BY created_at ASC`,
          [extRefKey, lookupDealExtIds, lookupDealTitles],
        );

        const existingDealByExtId = new Map<string, string>();
        const existingDealByCompanyTitle = new Map<string, string>();
        for (const row of existingDealsRes.rows) {
          if (row.ext_id && !existingDealByExtId.has(row.ext_id)) {
            existingDealByExtId.set(row.ext_id, row.id);
          }
          const ctKey = `${row.company_id ?? ''}::${row.title.toLowerCase()}`;
          if (!existingDealByCompanyTitle.has(ctKey)) {
            existingDealByCompanyTitle.set(ctKey, row.id);
          }
        }

        const dealsToUpdateById = new Map<string, { id: string; deal: PreparedDeal }>();
        const dealsToInsert: PreparedDeal[] = [];
        for (const deal of preparedDeals) {
          const matchedId =
            (deal.ext_id ? existingDealByExtId.get(deal.ext_id) : undefined) ??
            existingDealByCompanyTitle.get(`${deal.company_id ?? ''}::${deal.title.toLowerCase()}`);
          if (matchedId) {
            const prev = dealsToUpdateById.get(matchedId);
            dealsToUpdateById.set(
              matchedId,
              prev
                ? {
                    id: matchedId,
                    deal: {
                      ...prev.deal,
                      ...deal,
                      close_date: deal.close_date ?? prev.deal.close_date,
                      company_id: deal.company_id ?? prev.deal.company_id,
                      person_id: deal.person_id ?? prev.deal.person_id,
                      ext_id: deal.ext_id ?? prev.deal.ext_id,
                      custom_fields: {
                        ...mergeObj(prev.deal.custom_fields, deal.custom_fields),
                        ...(prev.deal.custom_fields.external_refs || deal.custom_fields.external_refs
                          ? {
                              external_refs: mergeObj(
                                prev.deal.custom_fields.external_refs,
                                deal.custom_fields.external_refs,
                              ),
                            }
                          : {}),
                      },
                    },
                  }
                : { id: matchedId, deal },
            );
          } else {
            dealsToInsert.push(deal);
          }
        }
        const dealsToUpdate = [...dealsToUpdateById.values()];

        if (dealsToUpdate.length > 0) {
          const res = await client.query<{ id: string; title: string }>(
            `UPDATE public.crm_deals AS d
             SET title = u.title,
                 pipeline_slug = u.pipeline_slug,
                 stage_slug = u.stage_slug,
                 status = u.status,
                 amount_cents = u.amount_cents,
                 currency = u.currency,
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
               $1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::text[], $8::date[], $9::uuid[], $10::uuid[], $11::jsonb[]
             ) AS u(id, title, pipeline_slug, stage_slug, status, amount_cents, currency, close_date, company_id, person_id, custom_fields)
             WHERE d.id = u.id
             RETURNING d.id, d.title`,
            [
              dealsToUpdate.map((x) => x.id),
              dealsToUpdate.map((x) => x.deal.title),
              dealsToUpdate.map((x) => x.deal.pipeline_slug),
              dealsToUpdate.map((x) => x.deal.stage_slug),
              dealsToUpdate.map((x) => x.deal.status),
              dealsToUpdate.map((x) => x.deal.amount_cents),
              dealsToUpdate.map((x) => x.deal.currency),
              dealsToUpdate.map((x) => x.deal.close_date),
              dealsToUpdate.map((x) => x.deal.company_id),
              dealsToUpdate.map((x) => x.deal.person_id),
              dealsToUpdate.map((x) => JSON.stringify(x.deal.custom_fields)),
            ],
          );
          for (const r of res.rows) {
            auditObjSlugs.push('deal');
            auditRecIds.push(r.id);
            auditActions.push('record.updated');
            auditChanges.push(JSON.stringify({ title: r.title, migration_source: input.source }));
          }
        }

        if (dealsToInsert.length > 0) {
          const res = await client.query<{ id: string; title: string }>(
            `INSERT INTO public.crm_deals
              (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, close_date, company_id, primary_person_id, owner_id, visibility_scope, custom_fields)
             SELECT $1, u.title, u.pipeline_slug, u.stage_slug, u.status, u.amount_cents, u.currency, 2500, u.close_date, u.company_id, u.person_id, u.owner_id, 'org', u.custom_fields
             FROM unnest(
               $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::text[], $8::date[], $9::uuid[], $10::uuid[], $11::text[], $12::jsonb[]
             ) AS u(title, pipeline_slug, stage_slug, status, amount_cents, currency, close_date, company_id, person_id, owner_id, custom_fields)
             RETURNING id, title`,
            [
              ctx.orgId,
              dealsToInsert.map((d) => d.title),
              dealsToInsert.map((d) => d.pipeline_slug),
              dealsToInsert.map((d) => d.stage_slug),
              dealsToInsert.map((d) => d.status),
              dealsToInsert.map((d) => d.amount_cents),
              dealsToInsert.map((d) => d.currency),
              dealsToInsert.map((d) => d.close_date),
              dealsToInsert.map((d) => d.company_id),
              dealsToInsert.map((d) => d.person_id),
              dealsToInsert.map(() => migCtx.actorId),
              dealsToInsert.map((d) => JSON.stringify(d.custom_fields)),
            ],
          );
          for (const r of res.rows) {
            auditObjSlugs.push('deal');
            auditRecIds.push(r.id);
            auditActions.push('record.created');
            auditChanges.push(JSON.stringify({ title: r.title, migration_source: input.source }));
          }
        }
        dealsProcessed = dealsToUpdate.length + dealsToInsert.length;
      }

      // 4. Bulk upsert Folk CRM lists & entries
      const uniqueLists = new Map<string, string>();
      const validAssignments: Array<{ listSlug: string; personId: string }> = [];
      for (const assign of bundle.listAssignments) {
        const personId = personIdByEmail.get(assign.email.toLowerCase());
        if (!personId) continue;
        uniqueLists.set(assign.listSlug, assign.listName);
        validAssignments.push({ listSlug: assign.listSlug, personId });
      }

      let listEntries = 0;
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
              JSON.stringify({ migrated_from: input.source }),
              ctx.actorId,
            ],
          );
          listEntries = entries.length;
        }
      }

      // 5. Single bulk UNNEST audit log append for all imported records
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

      return {
        companies: domainCos.length + noDomainProcessed,
        people: peopleRows.length,
        deals: dealsProcessed,
        lists: uniqueLists.size,
        listEntries,
      };
    });

    if (out.lists > 0) {
      this.core.invalidateOrgCache(ctx.orgId);
    }

    return {
      source: input.source,
      imported: out,
      warnings: bundle.warnings,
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
