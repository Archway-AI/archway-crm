import { Pool, type PoolClient } from 'pg';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import { withOrgTx, withOrgWriteQuery } from './pool.js';

export const DEFAULT_REST_IDEMPOTENCY_TTL_MS = 15 * 60_000;
export const DEFAULT_REST_IDEMPOTENCY_STALE_IN_PROGRESS_MS = 60_000;
export const DEFAULT_REST_IDEMPOTENCY_HEARTBEAT_MS = 20_000;
export const IDEMPOTENCY_UNCACHED_CONTENT_TYPE = 'application/vnd.archway.uncached+json';
const MAX_ACTOR_SCOPE_LEN = 512;
const PRUNE_INTERVAL_CLAIMS = 64;

export interface RestIdempotencyKeyRef {
  actorScope: string;
  idempotencyKey: string;
  requestDigestSha256: string;
}

export interface OwnedRestIdempotencyRef extends RestIdempotencyKeyRef {
  claimToken: string;
}

export interface RestIdempotencyDigestOptions {
  searchParams?: URLSearchParams | string | null;
  warrantHeader?: string | null;
}

export type StaleClaimReconciliationOutcome =
  | { kind: 'allow_reclaim' }
  | { kind: 'completed'; statusCode: number; contentType: string | null; responseBody: string }
  | { kind: 'receipt_uncertain'; statusCode?: number | null; details?: Record<string, unknown> };

export type ReconcileStaleIdempotencyClaimFn = (
  client: PoolClient,
  staleRow: {
    orgId: string;
    actorScope: string;
    idempotencyKey: string;
    requestDigestSha256: string;
    createdAt: string;
    updatedAt: string;
  },
) => Promise<StaleClaimReconciliationOutcome>;

export interface ClaimRestIdempotencyInput extends RestIdempotencyKeyRef {
  ttlMs?: number;
  staleInProgressMs?: number;
  nowMs?: number;
  /**
   * Optional crash-interruption reconciler invoked BEFORE reclaiming a stale `in_progress` row.
   * When a durable business side effect already committed, returns `completed` or `receipt_uncertain`
   * so the handler is NEVER re-executed after an abrupt crash between commit and receipt persistence.
   */
  reconcileStaleClaim?: ReconcileStaleIdempotencyClaimFn;
}

export interface CompleteRestIdempotencyInput extends OwnedRestIdempotencyRef {
  statusCode: number;
  contentType: string | null;
  responseBody: string;
  ttlMs?: number;
  nowMs?: number;
}

export type ReleaseRestIdempotencyInput = OwnedRestIdempotencyRef;

export interface MarkRestIdempotencyUncertainInput extends OwnedRestIdempotencyRef {
  statusCode?: number | null;
  nowMs?: number;
}

export interface TouchRestIdempotencyLeaseInput extends OwnedRestIdempotencyRef {
  ttlMs?: number;
  nowMs?: number;
}

export type ClaimRestIdempotencyResult =
  | { kind: 'claimed'; claimToken: string }
  | { kind: 'conflict' }
  | { kind: 'in_progress' }
  | { kind: 'receipt_uncertain'; statusCode: number | null; details?: Record<string, unknown> }
  | { kind: 'replay'; statusCode: number; contentType: string | null; responseBody: string }
  | { kind: 'reconciled'; statusCode: number; contentType: string | null; responseBody: string };

interface LockedRestIdempotencyRow extends RestIdempotencyRow {
  created_at: string;
  updated_at: string;
  is_expired: boolean;
  is_stale_in_progress: boolean;
}

interface RestIdempotencyRow {
  request_digest_sha256: string;
  state: 'in_progress' | 'completed' | 'receipt_uncertain';
  status_code: number | null;
  content_type: string | null;
  response_body: string | null;
}

interface ClaimTokenRow {
  claim_token: string;
}

export function isLivePostgresPool(pool: unknown): pool is Pool {
  return pool instanceof Pool;
}

export function normalizeRestIdempotencyPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === '/') return '/';
  return trimmed.replace(/\/+$/, '') || '/';
}

export function canonicalizeRestIdempotencyQuery(
  searchParams?: URLSearchParams | string | null,
): string {
  if (!searchParams) return '';
  const params =
    typeof searchParams === 'string'
      ? new URLSearchParams(searchParams.startsWith('?') ? searchParams.slice(1) : searchParams)
      : searchParams;
  const entries = Array.from(params.entries());
  if (entries.length === 0) return '';
  entries.sort(([ka, va], [kb, vb]) => {
    if (ka < kb) return -1;
    if (ka > kb) return 1;
    if (va < vb) return -1;
    if (va > vb) return 1;
    return 0;
  });
  return entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
}

export function buildRestIdempotencyActorScope(actorId: string, method: string, rawPath: string): string {
  const normalizedMethod = method.trim().toUpperCase();
  const normalizedPath = normalizeRestIdempotencyPath(rawPath);
  const rawScope = `${actorId}:${normalizedMethod}:${normalizedPath}`;
  if (rawScope.length <= MAX_ACTOR_SCOPE_LEN) {
    return rawScope;
  }
  const actorPrefix = actorId.slice(0, 128);
  return `${actorPrefix}:${normalizedMethod}:sha256:${sha256Hex(rawScope)}`;
}

export function computeRestIdempotencyDigest(
  method: string,
  rawPath: string,
  rawBody: string,
  options?: RestIdempotencyDigestOptions,
): string {
  const normalizedMethod = method.trim().toUpperCase();
  const qIndex = rawPath.indexOf('?');
  const pathPart = qIndex === -1 ? rawPath : rawPath.slice(0, qIndex);
  const querySource =
    options?.searchParams !== undefined
      ? options.searchParams
      : qIndex === -1
        ? null
        : rawPath.slice(qIndex + 1);
  const normalizedPath = normalizeRestIdempotencyPath(pathPart);
  const canonicalQuery = canonicalizeRestIdempotencyQuery(querySource);
  const normalizedWarrant = options?.warrantHeader?.trim() ?? '';
  return sha256Hex(
    JSON.stringify([normalizedMethod, normalizedPath, canonicalQuery, normalizedWarrant, rawBody]),
  );
}

const CLAIM_UPSERT_SQL = `
  WITH ts AS (
    SELECT COALESCE($7::timestamptz, clock_timestamp()) AS now_ts
  )
  INSERT INTO public.crm_rest_idempotency_keys (
    org_id,
    actor_scope,
    idempotency_key,
    request_digest_sha256,
    state,
    created_at,
    updated_at,
    expires_at
  )
  SELECT
    $1,
    $2,
    $3,
    $4,
    'in_progress',
    ts.now_ts,
    ts.now_ts,
    ts.now_ts + ($5::double precision * interval '1 millisecond')
  FROM ts
  ON CONFLICT (org_id, actor_scope, idempotency_key) DO UPDATE
  SET request_digest_sha256 = EXCLUDED.request_digest_sha256,
      state = 'in_progress',
      status_code = NULL,
      content_type = NULL,
      response_body = NULL,
      created_at = EXCLUDED.created_at,
      updated_at = CASE
        WHEN public.crm_rest_idempotency_keys.updated_at = EXCLUDED.updated_at
          THEN EXCLUDED.updated_at + interval '1 microsecond'
        ELSE EXCLUDED.updated_at
      END,
      expires_at = EXCLUDED.expires_at
  WHERE (
      public.crm_rest_idempotency_keys.state <> 'receipt_uncertain'
      AND public.crm_rest_idempotency_keys.expires_at <= EXCLUDED.created_at
    )
     OR (
       public.crm_rest_idempotency_keys.state = 'in_progress'
       AND public.crm_rest_idempotency_keys.updated_at <= EXCLUDED.created_at - ($6::double precision * interval '1 millisecond')
     )
  RETURNING updated_at::text AS claim_token
`;

export async function completeRestIdempotencyKeyOnClient(
  client: PoolClient,
  orgId: string,
  input: CompleteRestIdempotencyInput,
): Promise<boolean> {
  const nowIso = input.nowMs !== undefined ? new Date(input.nowMs).toISOString() : null;
  const ttlMs = Math.max(1_000, input.ttlMs ?? DEFAULT_REST_IDEMPOTENCY_TTL_MS);
  const res = await client.query(
    `UPDATE public.crm_rest_idempotency_keys
     SET state = 'completed',
         status_code = $5,
         content_type = $6,
         response_body = $7,
         updated_at = COALESCE($9::timestamptz, clock_timestamp()),
         expires_at = COALESCE($9::timestamptz, clock_timestamp()) + ($8::double precision * interval '1 millisecond')
     WHERE org_id = $1
       AND actor_scope = $2
       AND idempotency_key = $3
       AND request_digest_sha256 = $4
       AND state = 'in_progress'
       AND updated_at = $10::timestamptz`,
    [
      orgId,
      input.actorScope,
      input.idempotencyKey,
      input.requestDigestSha256,
      input.statusCode,
      input.contentType,
      input.responseBody,
      ttlMs,
      nowIso,
      input.claimToken,
    ],
  );
  return (res.rowCount ?? 0) === 1;
}

export class CrmRestIdempotencyRepository {
  private claimCounter = 0;

  constructor(private readonly pool: Pool) {}

  async claim(orgId: string, input: ClaimRestIdempotencyInput): Promise<ClaimRestIdempotencyResult> {
    const nowIso = input.nowMs !== undefined ? new Date(input.nowMs).toISOString() : null;
    const ttlMs = Math.max(1_000, input.ttlMs ?? DEFAULT_REST_IDEMPOTENCY_TTL_MS);
    const staleInProgressMs = Math.max(
      1_000,
      input.staleInProgressMs ?? DEFAULT_REST_IDEMPOTENCY_STALE_IN_PROGRESS_MS,
    );

    this.claimCounter += 1;
    const shouldPrune = this.claimCounter % PRUNE_INTERVAL_CLAIMS === 0;
    const claimParams = [
      orgId,
      input.actorScope,
      input.idempotencyKey,
      input.requestDigestSha256,
      ttlMs,
      staleInProgressMs,
      nowIso,
    ];

    return withOrgTx(this.pool, orgId, async (client) => {
      if (shouldPrune) {
        await client.query(
          `DELETE FROM public.crm_rest_idempotency_keys
           WHERE ctid IN (
             SELECT ctid
             FROM public.crm_rest_idempotency_keys
             WHERE org_id = $1
               AND state <> 'receipt_uncertain'
               AND expires_at <= COALESCE($2::timestamptz, clock_timestamp())
             LIMIT 100
           )`,
          [orgId, nowIso],
        );
      }

      if (input.reconcileStaleClaim) {
        const lockedRes = await client.query<LockedRestIdempotencyRow>(
          `SELECT request_digest_sha256,
                  state,
                  status_code,
                  content_type,
                  response_body,
                  created_at::text AS created_at,
                  updated_at::text AS updated_at,
                  (expires_at <= COALESCE($4::timestamptz, clock_timestamp())) AS is_expired,
                  (
                    state = 'in_progress'
                    AND updated_at <= COALESCE($4::timestamptz, clock_timestamp()) - ($5::double precision * interval '1 millisecond')
                  ) AS is_stale_in_progress
           FROM public.crm_rest_idempotency_keys
           WHERE org_id = $1
             AND actor_scope = $2
             AND idempotency_key = $3
           FOR UPDATE`,
          [orgId, input.actorScope, input.idempotencyKey, nowIso, staleInProgressMs],
        );
        const locked = lockedRes.rows[0];
        if (locked && locked.state === 'in_progress' && (locked.is_stale_in_progress || locked.is_expired)) {
          const outcome = await input.reconcileStaleClaim(client, {
            orgId,
            actorScope: input.actorScope,
            idempotencyKey: input.idempotencyKey,
            requestDigestSha256: locked.request_digest_sha256,
            createdAt: locked.created_at,
            updatedAt: locked.updated_at,
          });
          if (outcome.kind === 'completed') {
            await client.query(
              `UPDATE public.crm_rest_idempotency_keys
               SET state = 'completed',
                   status_code = $4,
                   content_type = $5,
                   response_body = $6,
                   updated_at = COALESCE($8::timestamptz, clock_timestamp()),
                   expires_at = COALESCE($8::timestamptz, clock_timestamp()) + ($7::double precision * interval '1 millisecond')
               WHERE org_id = $1
                 AND actor_scope = $2
                 AND idempotency_key = $3`,
              [
                orgId,
                input.actorScope,
                input.idempotencyKey,
                outcome.statusCode,
                outcome.contentType,
                outcome.responseBody,
                ttlMs,
                nowIso,
              ],
            );
            if (locked.request_digest_sha256 !== input.requestDigestSha256) {
              return { kind: 'conflict' };
            }
            return {
              kind: 'reconciled',
              statusCode: outcome.statusCode,
              contentType: outcome.contentType,
              responseBody: outcome.responseBody,
            };
          }
          if (outcome.kind === 'receipt_uncertain') {
            const uncertainStatus =
              typeof outcome.statusCode === 'number' && outcome.statusCode >= 100 && outcome.statusCode <= 599
                ? Math.trunc(outcome.statusCode)
                : null;
            await client.query(
              `UPDATE public.crm_rest_idempotency_keys
               SET state = 'receipt_uncertain',
                   status_code = $4,
                   content_type = NULL,
                   response_body = NULL,
                   updated_at = COALESCE($5::timestamptz, clock_timestamp())
               WHERE org_id = $1
                 AND actor_scope = $2
                 AND idempotency_key = $3`,
              [orgId, input.actorScope, input.idempotencyKey, uncertainStatus, nowIso],
            );
            if (locked.request_digest_sha256 !== input.requestDigestSha256) {
              return { kind: 'conflict' };
            }
            return {
              kind: 'receipt_uncertain',
              statusCode: uncertainStatus,
              ...(outcome.details ? { details: outcome.details } : {}),
            };
          }
        }
      }

      const insertRes = await client.query<ClaimTokenRow>(CLAIM_UPSERT_SQL, claimParams);
      if ((insertRes.rowCount ?? 0) === 1 && insertRes.rows[0]?.claim_token) {
        return { kind: 'claimed', claimToken: insertRes.rows[0].claim_token };
      }

      const existingRes = await client.query<RestIdempotencyRow>(
        `SELECT request_digest_sha256, state, status_code, content_type, response_body
         FROM public.crm_rest_idempotency_keys
         WHERE org_id = $1
           AND actor_scope = $2
           AND idempotency_key = $3
           AND (state = 'receipt_uncertain' OR expires_at > COALESCE($4::timestamptz, clock_timestamp()))
         LIMIT 1`,
        [orgId, input.actorScope, input.idempotencyKey, nowIso],
      );

      let row = existingRes.rows[0];
      if (!row) {
        const retryInsert = await client.query<ClaimTokenRow>(CLAIM_UPSERT_SQL, claimParams);
        if ((retryInsert.rowCount ?? 0) === 1 && retryInsert.rows[0]?.claim_token) {
          return { kind: 'claimed', claimToken: retryInsert.rows[0].claim_token };
        }
        const secondRead = await client.query<RestIdempotencyRow>(
          `SELECT request_digest_sha256, state, status_code, content_type, response_body
           FROM public.crm_rest_idempotency_keys
           WHERE org_id = $1
             AND actor_scope = $2
             AND idempotency_key = $3
           LIMIT 1`,
          [orgId, input.actorScope, input.idempotencyKey],
        );
        row = secondRead.rows[0];
        if (!row) {
          return { kind: 'in_progress' };
        }
      }

      if (row.request_digest_sha256 !== input.requestDigestSha256) {
        return { kind: 'conflict' };
      }
      if (row.state === 'receipt_uncertain') {
        return {
          kind: 'receipt_uncertain',
          statusCode: typeof row.status_code === 'number' ? row.status_code : null,
        };
      }
      if (row.state === 'completed' && typeof row.status_code === 'number') {
        return {
          kind: 'replay',
          statusCode: row.status_code,
          contentType: row.content_type,
          responseBody: row.response_body ?? '',
        };
      }
      return { kind: 'in_progress' };
    });
  }

  async complete(orgId: string, input: CompleteRestIdempotencyInput): Promise<boolean> {
    const nowIso = input.nowMs !== undefined ? new Date(input.nowMs).toISOString() : null;
    const ttlMs = Math.max(1_000, input.ttlMs ?? DEFAULT_REST_IDEMPOTENCY_TTL_MS);
    const res = await withOrgWriteQuery(
      this.pool,
      orgId,
      `UPDATE public.crm_rest_idempotency_keys
       SET state = 'completed',
           status_code = $5,
           content_type = $6,
           response_body = $7,
           updated_at = COALESCE($9::timestamptz, clock_timestamp()),
           expires_at = COALESCE($9::timestamptz, clock_timestamp()) + ($8::double precision * interval '1 millisecond')
       WHERE org_id = $1
         AND actor_scope = $2
         AND idempotency_key = $3
         AND request_digest_sha256 = $4
         AND state = 'in_progress'
         AND updated_at = $10::timestamptz`,
      [
        orgId,
        input.actorScope,
        input.idempotencyKey,
        input.requestDigestSha256,
        input.statusCode,
        input.contentType,
        input.responseBody,
        ttlMs,
        nowIso,
        input.claimToken,
      ],
    );
    return (res.rowCount ?? 0) === 1;
  }

  async markReceiptUncertain(
    orgId: string,
    input: MarkRestIdempotencyUncertainInput,
  ): Promise<boolean> {
    const nowIso = input.nowMs !== undefined ? new Date(input.nowMs).toISOString() : null;
    const statusCode =
      typeof input.statusCode === 'number' && input.statusCode >= 100 && input.statusCode <= 599
        ? Math.trunc(input.statusCode)
        : null;
    const res = await withOrgWriteQuery(
      this.pool,
      orgId,
      `UPDATE public.crm_rest_idempotency_keys
       SET state = 'receipt_uncertain',
           status_code = $5,
           content_type = NULL,
           response_body = NULL,
           updated_at = COALESCE($6::timestamptz, clock_timestamp())
       WHERE org_id = $1
         AND actor_scope = $2
         AND idempotency_key = $3
         AND request_digest_sha256 = $4
         AND state = 'in_progress'
         AND updated_at = $7::timestamptz`,
      [
        orgId,
        input.actorScope,
        input.idempotencyKey,
        input.requestDigestSha256,
        statusCode,
        nowIso,
        input.claimToken,
      ],
    );
    return (res.rowCount ?? 0) === 1;
  }

  async touchLease(orgId: string, input: TouchRestIdempotencyLeaseInput): Promise<string | null> {
    const nowIso = input.nowMs !== undefined ? new Date(input.nowMs).toISOString() : null;
    const ttlMs = Math.max(1_000, input.ttlMs ?? DEFAULT_REST_IDEMPOTENCY_TTL_MS);
    const res = await withOrgWriteQuery<ClaimTokenRow>(
      this.pool,
      orgId,
      `WITH ts AS (
         SELECT COALESCE($7::timestamptz, clock_timestamp()) AS now_ts
       )
       UPDATE public.crm_rest_idempotency_keys AS k
       SET updated_at = CASE
             WHEN k.updated_at = ts.now_ts THEN ts.now_ts + interval '1 microsecond'
             ELSE ts.now_ts
           END,
           expires_at = GREATEST(
             k.expires_at,
             ts.now_ts + ($6::double precision * interval '1 millisecond')
           )
       FROM ts
       WHERE k.org_id = $1
         AND k.actor_scope = $2
         AND k.idempotency_key = $3
         AND k.request_digest_sha256 = $4
         AND k.state = 'in_progress'
         AND k.updated_at = $5::timestamptz
       RETURNING k.updated_at::text AS claim_token`,
      [
        orgId,
        input.actorScope,
        input.idempotencyKey,
        input.requestDigestSha256,
        input.claimToken,
        ttlMs,
        nowIso,
      ],
    );
    if ((res.rowCount ?? 0) !== 1 || !res.rows[0]?.claim_token) {
      return null;
    }
    return res.rows[0].claim_token;
  }

  async release(orgId: string, input: ReleaseRestIdempotencyInput): Promise<boolean> {
    const res = await withOrgWriteQuery(
      this.pool,
      orgId,
      `DELETE FROM public.crm_rest_idempotency_keys
       WHERE org_id = $1
         AND actor_scope = $2
         AND idempotency_key = $3
         AND request_digest_sha256 = $4
         AND state = 'in_progress'
         AND updated_at = $5::timestamptz`,
      [
        orgId,
        input.actorScope,
        input.idempotencyKey,
        input.requestDigestSha256,
        input.claimToken,
      ],
    );
    return (res.rowCount ?? 0) === 1;
  }

  async pruneExpired(orgId: string, opts: { nowMs?: number; limit?: number } = {}): Promise<number> {
    const nowIso = opts.nowMs !== undefined ? new Date(opts.nowMs).toISOString() : null;
    const limit = Math.max(1, Math.min(1000, Math.trunc(opts.limit ?? 200)));
    const res = await withOrgWriteQuery(
      this.pool,
      orgId,
      `DELETE FROM public.crm_rest_idempotency_keys
       WHERE ctid IN (
         SELECT ctid
         FROM public.crm_rest_idempotency_keys
         WHERE org_id = $1
           AND state <> 'receipt_uncertain'
           AND expires_at <= COALESCE($2::timestamptz, clock_timestamp())
         LIMIT $3
       )`,
      [orgId, nowIso, limit],
    );
    return res.rowCount ?? 0;
  }
}
