import { Pool } from 'pg';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import { withOrgTx, withOrgWriteQuery } from './pool.js';

export const DEFAULT_REST_IDEMPOTENCY_TTL_MS = 15 * 60_000;
export const DEFAULT_REST_IDEMPOTENCY_STALE_IN_PROGRESS_MS = 60_000;
const MAX_ACTOR_SCOPE_LEN = 512;
const PRUNE_INTERVAL_CLAIMS = 64;

export interface RestIdempotencyKeyRef {
  actorScope: string;
  idempotencyKey: string;
  requestDigestSha256: string;
}

export interface ClaimRestIdempotencyInput extends RestIdempotencyKeyRef {
  ttlMs?: number;
  staleInProgressMs?: number;
  nowMs?: number;
}

export interface CompleteRestIdempotencyInput extends RestIdempotencyKeyRef {
  statusCode: number;
  contentType: string;
  responseBody: string;
  ttlMs?: number;
  nowMs?: number;
}

export type ClaimRestIdempotencyResult =
  | { kind: 'claimed' }
  | { kind: 'conflict' }
  | { kind: 'in_progress' }
  | { kind: 'replay'; statusCode: number; contentType: string; responseBody: string };

interface RestIdempotencyRow {
  request_digest_sha256: string;
  state: 'in_progress' | 'completed';
  status_code: number | null;
  content_type: string | null;
  response_body: string | null;
}

export function isLivePostgresPool(pool: unknown): pool is Pool {
  return pool instanceof Pool;
}

export function normalizeRestIdempotencyPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed === '/') return '/';
  return trimmed.replace(/\/+$/, '') || '/';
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

export function computeRestIdempotencyDigest(method: string, rawPath: string, rawBody: string): string {
  const normalizedMethod = method.trim().toUpperCase();
  const normalizedPath = normalizeRestIdempotencyPath(rawPath);
  return sha256Hex(`${normalizedMethod}\n${normalizedPath}\n${rawBody}`);
}

export class CrmRestIdempotencyRepository {
  private claimCounter = 0;

  constructor(private readonly pool: Pool) {}

  async claim(orgId: string, input: ClaimRestIdempotencyInput): Promise<ClaimRestIdempotencyResult> {
    const nowMs = input.nowMs ?? Date.now();
    const ttlMs = Math.max(1_000, input.ttlMs ?? DEFAULT_REST_IDEMPOTENCY_TTL_MS);
    const staleInProgressMs = Math.max(
      1_000,
      input.staleInProgressMs ?? DEFAULT_REST_IDEMPOTENCY_STALE_IN_PROGRESS_MS,
    );
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtIso = new Date(nowMs + ttlMs).toISOString();
    const staleBeforeIso = new Date(nowMs - staleInProgressMs).toISOString();

    this.claimCounter += 1;
    const shouldPrune = this.claimCounter % PRUNE_INTERVAL_CLAIMS === 0;

    return withOrgTx(this.pool, orgId, async (client) => {
      await client.query(
        `DELETE FROM public.crm_rest_idempotency_keys
         WHERE org_id = $1
           AND actor_scope = $2
           AND idempotency_key = $3
           AND (
             expires_at <= $4::timestamptz
             OR (state = 'in_progress' AND updated_at <= $5::timestamptz)
           )`,
        [orgId, input.actorScope, input.idempotencyKey, nowIso, staleBeforeIso],
      );

      if (shouldPrune) {
        await client.query(
          `DELETE FROM public.crm_rest_idempotency_keys
           WHERE ctid IN (
             SELECT ctid
             FROM public.crm_rest_idempotency_keys
             WHERE org_id = $1
               AND expires_at <= $2::timestamptz
             LIMIT 100
           )`,
          [orgId, nowIso],
        );
      }

      const insertRes = await client.query(
        `INSERT INTO public.crm_rest_idempotency_keys (
           org_id,
           actor_scope,
           idempotency_key,
           request_digest_sha256,
           state,
           created_at,
           updated_at,
           expires_at
         )
         VALUES ($1, $2, $3, $4, 'in_progress', $5::timestamptz, $5::timestamptz, $6::timestamptz)
         ON CONFLICT (org_id, actor_scope, idempotency_key) DO NOTHING
         RETURNING created_at`,
        [orgId, input.actorScope, input.idempotencyKey, input.requestDigestSha256, nowIso, expiresAtIso],
      );

      if ((insertRes.rowCount ?? 0) === 1) {
        return { kind: 'claimed' };
      }

      const existingRes = await client.query<RestIdempotencyRow>(
        `SELECT request_digest_sha256, state, status_code, content_type, response_body
         FROM public.crm_rest_idempotency_keys
         WHERE org_id = $1
           AND actor_scope = $2
           AND idempotency_key = $3
           AND expires_at > $4::timestamptz
         LIMIT 1`,
        [orgId, input.actorScope, input.idempotencyKey, nowIso],
      );

      let row = existingRes.rows[0];
      if (!row) {
        const retryInsert = await client.query(
          `INSERT INTO public.crm_rest_idempotency_keys (
             org_id,
             actor_scope,
             idempotency_key,
             request_digest_sha256,
             state,
             created_at,
             updated_at,
             expires_at
           )
           VALUES ($1, $2, $3, $4, 'in_progress', $5::timestamptz, $5::timestamptz, $6::timestamptz)
           ON CONFLICT (org_id, actor_scope, idempotency_key) DO NOTHING
           RETURNING created_at`,
          [orgId, input.actorScope, input.idempotencyKey, input.requestDigestSha256, nowIso, expiresAtIso],
        );
        if ((retryInsert.rowCount ?? 0) === 1) {
          return { kind: 'claimed' };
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
      if (row.state === 'completed' && typeof row.status_code === 'number') {
        return {
          kind: 'replay',
          statusCode: row.status_code,
          contentType: row.content_type ?? 'application/json; charset=utf-8',
          responseBody: row.response_body ?? '',
        };
      }
      return { kind: 'in_progress' };
    });
  }

  async complete(orgId: string, input: CompleteRestIdempotencyInput): Promise<boolean> {
    const nowMs = input.nowMs ?? Date.now();
    const ttlMs = Math.max(1_000, input.ttlMs ?? DEFAULT_REST_IDEMPOTENCY_TTL_MS);
    const nowIso = new Date(nowMs).toISOString();
    const expiresAtIso = new Date(nowMs + ttlMs).toISOString();
    const res = await withOrgWriteQuery(
      this.pool,
      orgId,
      `UPDATE public.crm_rest_idempotency_keys
       SET state = 'completed',
           status_code = $5,
           content_type = $6,
           response_body = $7,
           updated_at = $8::timestamptz,
           expires_at = $9::timestamptz
       WHERE org_id = $1
         AND actor_scope = $2
         AND idempotency_key = $3
         AND request_digest_sha256 = $4
         AND state = 'in_progress'`,
      [
        orgId,
        input.actorScope,
        input.idempotencyKey,
        input.requestDigestSha256,
        input.statusCode,
        input.contentType,
        input.responseBody,
        nowIso,
        expiresAtIso,
      ],
    );
    return (res.rowCount ?? 0) === 1;
  }

  async release(orgId: string, input: RestIdempotencyKeyRef): Promise<boolean> {
    const res = await withOrgWriteQuery(
      this.pool,
      orgId,
      `DELETE FROM public.crm_rest_idempotency_keys
       WHERE org_id = $1
         AND actor_scope = $2
         AND idempotency_key = $3
         AND request_digest_sha256 = $4
         AND state = 'in_progress'`,
      [orgId, input.actorScope, input.idempotencyKey, input.requestDigestSha256],
    );
    return (res.rowCount ?? 0) === 1;
  }

  async pruneExpired(orgId: string, opts: { nowMs?: number; limit?: number } = {}): Promise<number> {
    const nowIso = new Date(opts.nowMs ?? Date.now()).toISOString();
    const limit = Math.max(1, Math.min(1000, Math.trunc(opts.limit ?? 200)));
    const res = await withOrgWriteQuery(
      this.pool,
      orgId,
      `DELETE FROM public.crm_rest_idempotency_keys
       WHERE ctid IN (
         SELECT ctid
         FROM public.crm_rest_idempotency_keys
         WHERE org_id = $1
           AND expires_at <= $2::timestamptz
         LIMIT $3
       )`,
      [orgId, nowIso, limit],
    );
    return res.rowCount ?? 0;
  }
}
