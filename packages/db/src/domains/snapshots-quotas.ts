import type { Pool, PoolClient } from 'pg';
import { withOrgReadQuery, withOrgTx } from '../pool.js';
import { CrmDomainError, type ActorContext } from '../repository.js';
import { UPCOMING_BOOKINGS_SQL } from '../upcoming-bookings.js';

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

export interface OrgQuotaCache {
  quotaCache: Map<string, { value: OrgQuotaPolicy; expiresAt: number }>;
  recordCountCache: Map<string, { count: number; expiresAt: number }>;
}

export function createOrgQuotaCache(): OrgQuotaCache {
  return {
    quotaCache: new Map(),
    recordCountCache: new Map(),
  };
}

const QUOTA_CACHE_TTL_MS = 30_000;
const QUOTA_CACHE_MAX_ORGS = 1_000;
const RECORD_COUNT_CACHE_TTL_MS = 10_000;
const RECORD_COUNT_HEADROOM_GUARD = 10;

export function invalidateOrgQuotaCache(cache: OrgQuotaCache, orgId: string): void {
  cache.quotaCache.delete(orgId);
  cache.recordCountCache.delete(orgId);
}

// =========================================================================
// POINT-IN-TIME PIPELINE SNAPSHOTS & WATERFALL DATA
// =========================================================================

export async function capturePipelineSnapshot(
  pool: Pool,
  ctx: ActorContext,
  snapshotDate?: string,
): Promise<{ snapshotDate: string; capturedDeals: number }> {
  const dateStr = snapshotDate ?? new Date().toISOString().slice(0, 10);
  return withOrgTx(pool, ctx.orgId, async (client) => {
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

export async function getPipelineSnapshotRows(
  pool: Pool,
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
    pool,
    orgId,
    `SELECT deal_id, pipeline_slug, stage_slug, status, amount_cents::text, probability_bps, title, currency
     FROM public.crm_pipeline_snapshots
     WHERE snapshot_date = $1::date AND superseded_at IS NULL
     ORDER BY deal_id ASC`,
    [snapshotDate],
  );
  return res.rows.map((r) => ({ ...r, amount_cents: Number(r.amount_cents) }));
}

export async function listSnapshotExportPage(
  pool: Pool,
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
    pool,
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

export async function listSnapshotExportRows(
  pool: Pool,
  orgId: string,
  limit = DEFAULT_SNAPSHOT_EXPORT_LIMIT,
): Promise<Record<string, unknown>[]> {
  const page = await listSnapshotExportPage(pool, orgId, {
    limit: Math.max(1, Math.min(Math.trunc(limit), MAX_SNAPSHOT_EXPORT_LIMIT)),
  });
  return page.rows;
}

// =========================================================================
// MULTI-TENANT QUOTAS & IMMUTABLE AUDIT JSONL EXPORT
// =========================================================================

export async function getOrgQuotas(
  pool: Pool,
  cache: OrgQuotaCache,
  orgId: string,
  opts: { bypassCache?: boolean } = {},
): Promise<OrgQuotaPolicy> {
  if (!opts.bypassCache) {
    const cached = cache.quotaCache.get(orgId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value;
    }
    if (cached) cache.quotaCache.delete(orgId);
  }

  const res = await withOrgReadQuery<OrgQuotaPolicy>(
    pool,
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

  if (cache.quotaCache.size >= QUOTA_CACHE_MAX_ORGS) {
    const oldest = cache.quotaCache.keys().next().value;
    if (oldest !== undefined) cache.quotaCache.delete(oldest);
  }
  cache.quotaCache.set(orgId, { value: policy, expiresAt: Date.now() + QUOTA_CACHE_TTL_MS });
  return policy;
}

export async function updateOrgQuotas(
  pool: Pool,
  cache: OrgQuotaCache,
  ctx: ActorContext,
  patch: Partial<Omit<OrgQuotaPolicy, 'org_id'>>,
): Promise<OrgQuotaPolicy> {
  const cur = await getOrgQuotas(pool, cache, ctx.orgId, { bypassCache: true });
  const next = {
    max_records: patch.max_records ?? cur.max_records,
    max_mailboxes: patch.max_mailboxes ?? cur.max_mailboxes,
    max_bulk_rows_per_job: patch.max_bulk_rows_per_job ?? cur.max_bulk_rows_per_job,
    api_rpm_limit: patch.api_rpm_limit ?? cur.api_rpm_limit,
  };
  const updated = await withOrgTx(pool, ctx.orgId, async (client) => {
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
  cache.quotaCache.set(ctx.orgId, { value: updated, expiresAt: Date.now() + QUOTA_CACHE_TTL_MS });
  cache.recordCountCache.delete(ctx.orgId);
  return updated;
}

export async function countActiveRecordsTx(client: PoolClient): Promise<number> {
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

export async function assertRecordQuotaTx(
  pool: Pool,
  cache: OrgQuotaCache,
  client: PoolClient,
  orgId: string,
  incomingCount: number,
): Promise<void> {
  const quota = await getOrgQuotas(pool, cache, orgId);
  const total = await countActiveRecordsTx(client);
  if (total + incomingCount > quota.max_records) {
    throw new CrmDomainError(
      429,
      'QUOTA_EXCEEDED',
      `Organization record quota exceeded (${total + incomingCount}/${quota.max_records})`,
      { current: total, incoming: incomingCount, limit: quota.max_records },
    );
  }
}

export async function assertRecordQuotaAvailable(
  pool: Pool,
  cache: OrgQuotaCache,
  orgId: string,
  incomingCount = 1,
): Promise<void> {
  const quota = await getOrgQuotas(pool, cache, orgId);
  const now = Date.now();
  const cached = cache.recordCountCache.get(orgId);
  if (
    cached &&
    cached.expiresAt > now &&
    cached.count + incomingCount <= quota.max_records - RECORD_COUNT_HEADROOM_GUARD
  ) {
    cached.count += incomingCount;
    return;
  }

  const r1 = await withOrgReadQuery<{ cnt: string }>(
    pool,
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
    cache.recordCountCache.delete(orgId);
    throw new CrmDomainError(
      429,
      'QUOTA_EXCEEDED',
      `Organization record quota exceeded (${total + incomingCount}/${quota.max_records})`,
      { current: total, incoming: incomingCount, limit: quota.max_records },
    );
  }
  if (cache.recordCountCache.size >= QUOTA_CACHE_MAX_ORGS) {
    const oldest = cache.recordCountCache.keys().next().value;
    if (oldest !== undefined) cache.recordCountCache.delete(oldest);
  }
  cache.recordCountCache.set(orgId, {
    count: total + incomingCount,
    expiresAt: now + RECORD_COUNT_CACHE_TTL_MS,
  });
}

export async function assertMailboxQuotaAvailable(
  pool: Pool,
  cache: OrgQuotaCache,
  orgId: string,
): Promise<void> {
  const quota = await getOrgQuotas(pool, cache, orgId);
  const r = await withOrgReadQuery<{ cnt: string }>(
    pool,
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

export async function exportAuditJsonl(
  pool: Pool,
  orgId: string,
  opts: { since?: string; limit?: number } = {},
): Promise<string> {
  const res = await withOrgReadQuery<Record<string, unknown>>(
    pool,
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

export async function listUpcomingBookings(pool: Pool, orgId: string): Promise<Array<Record<string, unknown>>> {
  const res = await withOrgReadQuery<Record<string, unknown>>(pool, orgId, UPCOMING_BOOKINGS_SQL);
  return res.rows;
}
