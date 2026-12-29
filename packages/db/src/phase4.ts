import type { Pool, PoolClient } from 'pg';
import {
  parseIncumbentCrmExport,
  type MigrationSource,
} from '@archwayai/crm-contracts';
import { withOrgReadQuery, withOrgTx } from './pool.js';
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

  async exportSnapshotsNdjson(orgId: string, limit = 5000): Promise<string> {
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
    return res.rows
      .map((r) => JSON.stringify({ ...r, amount_cents: Number(r.amount_cents) }))
      .join('\n');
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
    const bundle = parseIncumbentCrmExport(
      input.source,
      {
        companiesCsv: input.companiesCsv,
        peopleCsv: input.peopleCsv,
        dealsCsv: input.dealsCsv,
      },
      { defaultPipelineSlug: input.defaultPipelineSlug },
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

      // 1. Bulk upsert companies with domains + bulk insert companies without domains
      const domainCoMap = new Map<string, Record<string, unknown>>();
      const noDomainCompanies: Record<string, unknown>[] = [];
      for (const c of bundle.companies) {
        if (typeof c.domain_norm === 'string' && c.domain_norm.includes('.')) {
          const dom = c.domain_norm.trim().toLowerCase();
          const prev = domainCoMap.get(dom);
          domainCoMap.set(dom, prev ? { ...prev, ...c, domain_norm: dom } : { ...c, domain_norm: dom });
        } else {
          noDomainCompanies.push(c);
        }
      }

      const domainCos = [...domainCoMap.values()];
      if (domainCos.length > 0) {
        const res = await client.query<{ id: string; name: string; domain_norm: string; inserted: boolean }>(
          `INSERT INTO public.crm_companies
            (org_id, name, domain_norm, industry, arr_cents, currency, owner_id, visibility_scope, lifecycle_stage, custom_fields)
           SELECT $1, u.name, u.domain_norm, u.industry, u.arr_cents, u.currency, u.owner_id, 'org', u.lifecycle_stage, u.custom_fields
           FROM unnest(
             $2::text[], $3::text[], $4::text[], $5::bigint[], $6::text[], $7::text[], $8::text[], $9::jsonb[]
           ) AS u(name, domain_norm, industry, arr_cents, currency, owner_id, lifecycle_stage, custom_fields)
           ON CONFLICT (org_id, domain_norm) WHERE domain_norm IS NOT NULL AND archived_at IS NULL
           DO UPDATE SET
             name = COALESCE(NULLIF(EXCLUDED.name, ''), public.crm_companies.name),
             industry = COALESCE(EXCLUDED.industry, public.crm_companies.industry),
             arr_cents = COALESCE(EXCLUDED.arr_cents, public.crm_companies.arr_cents),
             lifecycle_stage = COALESCE(EXCLUDED.lifecycle_stage, public.crm_companies.lifecycle_stage),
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
            domainCos.map((c) => JSON.stringify(c.custom_fields ?? {})),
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

      if (noDomainCompanies.length > 0) {
        const res = await client.query<{ id: string; name: string }>(
          `INSERT INTO public.crm_companies
            (org_id, name, domain_norm, industry, arr_cents, currency, owner_id, visibility_scope, lifecycle_stage, custom_fields)
           SELECT $1, u.name, NULL, u.industry, u.arr_cents, u.currency, u.owner_id, 'org', u.lifecycle_stage, u.custom_fields
           FROM unnest(
             $2::text[], $3::text[], $4::bigint[], $5::text[], $6::text[], $7::text[], $8::jsonb[]
           ) AS u(name, industry, arr_cents, currency, owner_id, lifecycle_stage, custom_fields)
           RETURNING id, name`,
          [
            ctx.orgId,
            noDomainCompanies.map((c) => String(c.name ?? 'Untitled Company')),
            noDomainCompanies.map((c) => (c.industry ? String(c.industry) : null)),
            noDomainCompanies.map((c) => (c.arr_cents !== undefined && c.arr_cents !== null ? Number(c.arr_cents) : null)),
            noDomainCompanies.map((c) => String(c.currency ?? 'USD')),
            noDomainCompanies.map((c) => String(c.owner_id ?? migCtx.actorId)),
            noDomainCompanies.map((c) => String(c.lifecycle_stage ?? 'prospect')),
            noDomainCompanies.map((c) => JSON.stringify(c.custom_fields ?? {})),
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

      // 2. Bulk upsert people
      const peopleByEmail = new Map<string, Record<string, unknown> & { resolvedCompanyId: string | null }>();
      for (const p of bundle.people) {
        const email = String(p.primary_email_norm).trim().toLowerCase();
        const emailDom = email.split('@')[1] ?? '';
        const companyId =
          (typeof p.company_domain === 'string' ? companyIdByDomain.get(p.company_domain.toLowerCase()) : undefined) ??
          (typeof p.company_name === 'string' ? companyIdByName.get(p.company_name.toLowerCase()) : undefined) ??
          companyIdByDomain.get(emailDom) ??
          null;
        const prev = peopleByEmail.get(email);
        peopleByEmail.set(email, prev ? { ...prev, ...p, primary_email_norm: email, resolvedCompanyId: companyId ?? prev.resolvedCompanyId } : { ...p, primary_email_norm: email, resolvedCompanyId: companyId });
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
             custom_fields = public.crm_people.custom_fields || EXCLUDED.custom_fields,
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
            peopleRows.map((p) => JSON.stringify(p.custom_fields ?? {})),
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

      // 3. Bulk insert deals
      if (bundle.deals.length > 0) {
        const res = await client.query<{ id: string; title: string }>(
          `INSERT INTO public.crm_deals
            (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, close_date, company_id, primary_person_id, owner_id, visibility_scope, custom_fields)
           SELECT $1, u.title, u.pipeline_slug, u.stage_slug, u.status, u.amount_cents, 'USD', 2500, u.close_date, u.company_id, u.person_id, u.owner_id, 'org', '{}'::jsonb
           FROM unnest(
             $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::date[], $8::uuid[], $9::uuid[], $10::text[]
           ) AS u(title, pipeline_slug, stage_slug, status, amount_cents, close_date, company_id, person_id, owner_id)
           RETURNING id, title`,
          [
            ctx.orgId,
            bundle.deals.map((d) => String(d.title ?? 'Untitled Deal')),
            bundle.deals.map((d) => String(d.pipeline_slug ?? 'sales')),
            bundle.deals.map((d) => String(d.stage_slug ?? 'qualification')),
            bundle.deals.map((d) => String(d.status ?? 'open')),
            bundle.deals.map((d) => Number(d.amount_cents ?? 0)),
            bundle.deals.map((d) => (d.close_date ? String(d.close_date) : null)),
            bundle.deals.map((d) =>
              (typeof d.company_domain === 'string' ? companyIdByDomain.get(d.company_domain.toLowerCase()) : undefined) ??
              (typeof d.company_name === 'string' ? companyIdByName.get(d.company_name.toLowerCase()) : undefined) ??
              null,
            ),
            bundle.deals.map((d) =>
              typeof d.contact_email === 'string' ? personIdByEmail.get(d.contact_email.toLowerCase()) ?? null : null,
            ),
            bundle.deals.map(() => migCtx.actorId),
          ],
        );
        for (const r of res.rows) {
          auditObjSlugs.push('deal');
          auditRecIds.push(r.id);
          auditActions.push('record.created');
          auditChanges.push(JSON.stringify({ title: r.title, migration_source: input.source }));
        }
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
        companies: domainCos.length + noDomainCompanies.length,
        people: peopleRows.length,
        deals: bundle.deals.length,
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
      `SELECT id, host_owner_id, guest_email_norm, guest_name, company_name,
              person_id, company_id, deal_id, slot_start_at, slot_end_at, timezone, status, notes
       FROM public.crm_bookings
       WHERE status = 'confirmed'
       ORDER BY slot_start_at ASC
       LIMIT 20`,
    );
    return res.rows;
  }
}
