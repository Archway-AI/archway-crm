import type { Pool } from 'pg';
import {
  parseIncumbentCrmExport,
  type MigrationSource,
} from '@archwayai/crm-contracts';
import { withOrgTx } from './pool.js';
import { CrmDomainError, type ActorContext, type CrmRepository } from './repository.js';

export interface OrgQuotaPolicy {
  org_id: string;
  max_records: number;
  max_mailboxes: number;
  max_bulk_rows_per_job: number;
  api_rpm_limit: number;
}

export class CrmPhase4Repository {
  constructor(
    private readonly pool: Pool,
    private readonly core: CrmRepository,
  ) {}

  // =========================================================================
  // POINT-IN-TIME PIPELINE SNAPSHOTS & WATERFALL DATA
  // =========================================================================

  async capturePipelineSnapshot(
    ctx: ActorContext,
    snapshotDate?: string,
  ): Promise<{ snapshotDate: string; capturedDeals: number }> {
    const dateStr = snapshotDate ?? new Date().toISOString().slice(0, 10);
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<{ cnt: string }>(
        `WITH upserted AS (
           INSERT INTO public.crm_pipeline_snapshots
             (org_id, snapshot_date, pipeline_slug, deal_id, title, stage_slug, status, amount_cents, currency, probability_bps)
           SELECT
             org_id, $1::date, pipeline_slug, id, title, stage_slug, status, amount_cents, currency, probability_bps
           FROM public.crm_deals
           WHERE archived_at IS NULL
           ON CONFLICT (org_id, snapshot_date, deal_id) DO UPDATE SET
             title = EXCLUDED.title,
             stage_slug = EXCLUDED.stage_slug,
             status = EXCLUDED.status,
             amount_cents = EXCLUDED.amount_cents,
             probability_bps = EXCLUDED.probability_bps,
             captured_at = now()
           RETURNING id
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
    return withOrgTx(this.pool, orgId, async (client) => {
      const res = await client.query<{
        deal_id: string;
        pipeline_slug: string;
        stage_slug: string;
        status: 'open' | 'won' | 'lost';
        amount_cents: string;
        probability_bps: number;
        title: string;
        currency: string;
      }>(
        `SELECT deal_id, pipeline_slug, stage_slug, status, amount_cents::text, probability_bps, title, currency
         FROM public.crm_pipeline_snapshots
         WHERE snapshot_date = $1::date
         ORDER BY deal_id ASC`,
        [snapshotDate],
      );
      return res.rows.map((r) => ({ ...r, amount_cents: Number(r.amount_cents) }));
    });
  }

  async exportSnapshotsNdjson(orgId: string, limit = 5000): Promise<string> {
    return withOrgTx(this.pool, orgId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT snapshot_date::text, pipeline_slug, deal_id, title, stage_slug, status,
                amount_cents::text, currency, probability_bps, captured_at
         FROM public.crm_pipeline_snapshots
         ORDER BY snapshot_date DESC, deal_id ASC
         LIMIT $1`,
        [Math.min(limit, 25000)],
      );
      return res.rows
        .map((r) => JSON.stringify({ ...r, amount_cents: Number(r.amount_cents) }))
        .join('\n');
    });
  }

  // =========================================================================
  // MULTI-TENANT QUOTAS & IMMUTABLE AUDIT JSONL EXPORT
  // =========================================================================

  async getOrgQuotas(orgId: string): Promise<OrgQuotaPolicy> {
    return withOrgTx(this.pool, orgId, async (client) => {
      const res = await client.query<OrgQuotaPolicy>(
        `SELECT org_id, max_records, max_mailboxes, max_bulk_rows_per_job, api_rpm_limit
         FROM public.crm_org_quotas WHERE org_id = $1`,
        [orgId],
      );
      if (res.rows[0]) return res.rows[0];
      return {
        org_id: orgId,
        max_records: 100_000,
        max_mailboxes: 50,
        max_bulk_rows_per_job: 25_000,
        api_rpm_limit: 600,
      };
    });
  }

  async updateOrgQuotas(
    ctx: ActorContext,
    patch: Partial<Omit<OrgQuotaPolicy, 'org_id'>>,
  ): Promise<OrgQuotaPolicy> {
    const cur = await this.getOrgQuotas(ctx.orgId);
    const next = {
      max_records: patch.max_records ?? cur.max_records,
      max_mailboxes: patch.max_mailboxes ?? cur.max_mailboxes,
      max_bulk_rows_per_job: patch.max_bulk_rows_per_job ?? cur.max_bulk_rows_per_job,
      api_rpm_limit: patch.api_rpm_limit ?? cur.api_rpm_limit,
    };
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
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
  }

  async assertRecordQuotaAvailable(orgId: string, incomingCount = 1): Promise<void> {
    const quota = await this.getOrgQuotas(orgId);
    const total = await withOrgTx(this.pool, orgId, async (client) => {
      const r1 = await client.query<{ cnt: string }>(
        `SELECT (
           (SELECT COUNT(*) FROM public.crm_companies WHERE archived_at IS NULL) +
           (SELECT COUNT(*) FROM public.crm_people WHERE archived_at IS NULL) +
           (SELECT COUNT(*) FROM public.crm_deals WHERE archived_at IS NULL) +
           (SELECT COUNT(*) FROM public.crm_custom_records WHERE archived_at IS NULL)
         )::text AS cnt`,
      );
      return Number(r1.rows[0]?.cnt ?? 0);
    });
    if (total + incomingCount > quota.max_records) {
      throw new CrmDomainError(
        429,
        'QUOTA_EXCEEDED',
        `Organization record quota exceeded (${total + incomingCount}/${quota.max_records})`,
        { current: total, incoming: incomingCount, limit: quota.max_records },
      );
    }
  }

  async assertMailboxQuotaAvailable(orgId: string): Promise<void> {
    const quota = await this.getOrgQuotas(orgId);
    const count = await withOrgTx(this.pool, orgId, async (client) => {
      const r = await client.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM public.crm_mailboxes`);
      return Number(r.rows[0]?.cnt ?? 0);
    });
    if (count >= quota.max_mailboxes) {
      throw new CrmDomainError(
        429,
        'MAILBOX_QUOTA_EXCEEDED',
        `Organization mailbox quota exceeded (${count}/${quota.max_mailboxes})`,
      );
    }
  }

  async exportAuditJsonl(orgId: string, opts: { since?: string; limit?: number } = {}): Promise<string> {
    return withOrgTx(this.pool, orgId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT id, org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id,
                ledger_receipt_id, field_changes_json, occurred_at
         FROM public.crm_audit_events
         WHERE ($1::timestamptz IS NULL OR occurred_at >= $1::timestamptz)
         ORDER BY occurred_at DESC, id DESC
         LIMIT $2`,
        [opts.since ?? null, Math.min(opts.limit ?? 2000, 10000)],
      );
      return res.rows.map((r) => JSON.stringify(r)).join('\n');
    });
  }

  // =========================================================================
  // ONE-CLICK SALESFORCE / HUBSPOT / FOLK CRM MIGRATION IMPORTER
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

    await this.assertRecordQuotaAvailable(
      ctx.orgId,
      bundle.companies.length + bundle.people.length + bundle.deals.length,
    );

    const migCtx: ActorContext = { ...ctx, sourceKind: 'bulk' };
    const companyIdByDomain = new Map<string, string>();
    const companyIdByName = new Map<string, string>();
    const personIdByEmail = new Map<string, string>();

    let companiesCount = 0;
    for (const c of bundle.companies) {
      let rec: Record<string, unknown>;
      if (typeof c.domain_norm === 'string' && c.domain_norm.includes('.')) {
        const up = await this.core.upsertByUniqueField(migCtx, 'company', 'domain_norm', c.domain_norm, c);
        rec = up.record;
      } else {
        rec = await this.core.createRecord(migCtx, 'company', c);
      }
      companiesCount += 1;
      if (rec.domain_norm) companyIdByDomain.set(String(rec.domain_norm).toLowerCase(), String(rec.id));
      if (rec.name) companyIdByName.set(String(rec.name).toLowerCase(), String(rec.id));
    }

    let peopleCount = 0;
    for (const p of bundle.people) {
      const email = String(p.primary_email_norm);
      const emailDom = email.split('@')[1]?.toLowerCase() ?? '';
      const companyId =
        (typeof p.company_domain === 'string' ? companyIdByDomain.get(p.company_domain.toLowerCase()) : undefined) ??
        (typeof p.company_name === 'string' ? companyIdByName.get(p.company_name.toLowerCase()) : undefined) ??
        companyIdByDomain.get(emailDom) ??
        null;

      const up = await this.core.upsertByUniqueField(migCtx, 'person', 'primary_email_norm', email, {
        first_name: p.first_name,
        last_name: p.last_name,
        title: p.title,
        company_id: companyId,
        custom_fields: p.custom_fields ?? {},
      });
      peopleCount += 1;
      personIdByEmail.set(email.toLowerCase(), String(up.record.id));
    }

    let dealsCount = 0;
    for (const d of bundle.deals) {
      const companyId =
        (typeof d.company_domain === 'string' ? companyIdByDomain.get(d.company_domain.toLowerCase()) : undefined) ??
        (typeof d.company_name === 'string' ? companyIdByName.get(d.company_name.toLowerCase()) : undefined) ??
        null;
      const personId =
        typeof d.contact_email === 'string' ? personIdByEmail.get(d.contact_email.toLowerCase()) ?? null : null;

      await this.core.createRecord(migCtx, 'deal', {
        title: d.title,
        pipeline_slug: d.pipeline_slug,
        stage_slug: d.stage_slug,
        status: d.status,
        amount_cents: d.amount_cents,
        close_date: d.close_date,
        company_id: companyId,
        primary_person_id: personId,
      });
      dealsCount += 1;
    }

    // Create Folk CRM lists & entries
    const listsCreated = new Set<string>();
    let listEntries = 0;
    if (bundle.listAssignments.length > 0) {
      await withOrgTx(this.pool, ctx.orgId, async (client) => {
        for (const assign of bundle.listAssignments) {
          const personId = personIdByEmail.get(assign.email);
          if (!personId) continue;
          const lRes = await client.query<{ id: string }>(
            `INSERT INTO public.crm_lists (org_id, slug, name, target_object_slug)
             VALUES ($1, $2, $3, 'person')
             ON CONFLICT (org_id, slug) DO UPDATE SET name = EXCLUDED.name
             RETURNING id`,
            [ctx.orgId, assign.listSlug, assign.listName],
          );
          listsCreated.add(assign.listSlug);
          await client.query(
            `INSERT INTO public.crm_list_entries (org_id, list_id, record_id, entry_values_json, added_by)
             VALUES ($1, $2, $3, $4::jsonb, $5)
             ON CONFLICT (org_id, list_id, record_id) DO NOTHING`,
            [ctx.orgId, lRes.rows[0]!.id, personId, JSON.stringify({ migrated_from: input.source }), ctx.actorId],
          );
          listEntries += 1;
        }
      });
    }

    return {
      source: input.source,
      imported: {
        companies: companiesCount,
        people: peopleCount,
        deals: dealsCount,
        lists: listsCreated.size,
        listEntries,
      },
      warnings: bundle.warnings,
    };
  }

  async listUpcomingBookings(orgId: string): Promise<Array<Record<string, unknown>>> {
    return withOrgTx(this.pool, orgId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT id, host_owner_id, guest_email_norm, guest_name, company_name,
                person_id, company_id, deal_id, slot_start_at, slot_end_at, timezone, status, notes
         FROM public.crm_bookings
         WHERE status = 'confirmed'
         ORDER BY slot_start_at ASC
         LIMIT 20`,
      );
      return res.rows;
    });
  }
}
