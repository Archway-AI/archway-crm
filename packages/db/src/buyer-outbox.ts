import type { Pool, PoolClient } from 'pg';
import { withOrgReadQuery, withOrgWriteQuery } from './pool.js';

export type BuyerEffectKind = 'quote_accepted' | 'booking_created';
export type BuyerEffectStatus = 'pending' | 'retrying' | 'completed' | 'dead_letter';

export interface BuyerEffectStepReceipt {
  completed_at: string;
  [key: string]: unknown;
}

export type BuyerEffectStepReceipts = Record<string, BuyerEffectStepReceipt>;

export interface BuyerEffectOutboxRow {
  org_id: string;
  effect_key: string;
  kind: BuyerEffectKind;
  payload_json: Record<string, unknown>;
  step_receipts_json: BuyerEffectStepReceipts;
  status: BuyerEffectStatus;
  attempts: number;
  lease_id: string | null;
  next_attempt_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export const DEFAULT_BUYER_EFFECT_RETRY_DELAY_SECONDS = 15;
export const DEFAULT_BUYER_EFFECT_MAX_ATTEMPTS = 10;
export const DEFAULT_BUYER_EFFECT_LEASE_SECONDS = 60;

export async function listDueBuyerEffectOrgs(pool: Pool, limit = 100): Promise<string[]> {
  const bounded = Number.isFinite(limit) ? Math.max(1, Math.min(1000, Math.trunc(limit))) : 100;
  const res = await pool.query<{ org_id: string }>(
    `SELECT org_id FROM public.crm_buyer_effect_due_orgs($1)`,
    [bounded],
  );
  return res.rows.map((row) => row.org_id);
}

export async function enqueueBuyerEffectTx(
  client: PoolClient,
  input: {
    orgId: string;
    effectKey: string;
    kind: BuyerEffectKind;
    payload: Record<string, unknown>;
  },
): Promise<BuyerEffectOutboxRow> {
  const inserted = await client.query<BuyerEffectOutboxRow>(
    `INSERT INTO public.crm_buyer_effect_outbox
      (org_id, effect_key, kind, payload_json, step_receipts_json, status, attempts, lease_id, next_attempt_at)
     VALUES ($1, $2, $3, $4::jsonb, '{}'::jsonb, 'pending', 0, NULL, now())
     ON CONFLICT (org_id, effect_key) DO NOTHING
     RETURNING *`,
    [input.orgId, input.effectKey, input.kind, JSON.stringify(input.payload)],
  );
  if (inserted.rows[0]) {
    return inserted.rows[0];
  }
  const existing = await client.query<BuyerEffectOutboxRow>(
    `SELECT * FROM public.crm_buyer_effect_outbox
     WHERE org_id = $1 AND effect_key = $2
     LIMIT 1`,
    [input.orgId, input.effectKey],
  );
  const row = existing.rows[0];
  if (!row) {
    throw new Error(`Failed to enqueue or locate buyer effect '${input.effectKey}'`);
  }
  return row;
}

export class CrmBuyerEffectOutboxRepository {
  constructor(private readonly pool: Pool) {}

  async listDueOrgs(limit = 100): Promise<string[]> {
    return listDueBuyerEffectOrgs(this.pool, limit);
  }

  async enqueueTx(
    client: PoolClient,
    input: {
      orgId: string;
      effectKey: string;
      kind: BuyerEffectKind;
      payload: Record<string, unknown>;
    },
  ): Promise<BuyerEffectOutboxRow> {
    return enqueueBuyerEffectTx(client, input);
  }

  async getByKey(orgId: string, effectKey: string): Promise<BuyerEffectOutboxRow | null> {
    const res = await withOrgReadQuery<BuyerEffectOutboxRow>(
      this.pool,
      orgId,
      `SELECT * FROM public.crm_buyer_effect_outbox
       WHERE org_id = $1 AND effect_key = $2
       LIMIT 1`,
      [orgId, effectKey],
    );
    return res.rows[0] ?? null;
  }

  async claimByKey(
    orgId: string,
    effectKey: string,
    opts: { leaseSeconds?: number } = {},
  ): Promise<BuyerEffectOutboxRow | null> {
    const leaseSeconds = Math.max(5, Math.trunc(opts.leaseSeconds ?? DEFAULT_BUYER_EFFECT_LEASE_SECONDS));
    const res = await withOrgWriteQuery<BuyerEffectOutboxRow>(
      this.pool,
      orgId,
      `WITH target AS (
         SELECT effect_key
         FROM public.crm_buyer_effect_outbox
         WHERE org_id = $1
           AND effect_key = $2
           AND status IN ('pending', 'retrying')
           AND next_attempt_at <= now()
         FOR UPDATE SKIP LOCKED
       )
       UPDATE public.crm_buyer_effect_outbox o
       SET lease_id = gen_random_uuid(),
           next_attempt_at = now() + make_interval(secs => $3::integer),
           updated_at = now()
       FROM target
       WHERE o.org_id = $1 AND o.effect_key = target.effect_key
       RETURNING o.*`,
      [orgId, effectKey, leaseSeconds],
    );
    return res.rows[0] ?? null;
  }

  async claimDue(
    orgId: string,
    opts: { limit?: number; forceDue?: boolean; leaseSeconds?: number } = {},
  ): Promise<BuyerEffectOutboxRow[]> {
    const limit = Math.max(1, Math.min(100, Math.trunc(opts.limit ?? 20)));
    const forceDue = opts.forceDue === true;
    const leaseSeconds = Math.max(5, Math.trunc(opts.leaseSeconds ?? DEFAULT_BUYER_EFFECT_LEASE_SECONDS));
    const res = await withOrgWriteQuery<BuyerEffectOutboxRow>(
      this.pool,
      orgId,
      `WITH due AS (
         SELECT effect_key
         FROM public.crm_buyer_effect_outbox
         WHERE org_id = $1
           AND status IN ('pending', 'retrying')
           AND (next_attempt_at <= now() OR ($2::boolean = true AND lease_id IS NULL))
         ORDER BY next_attempt_at ASC NULLS FIRST, created_at ASC, effect_key ASC
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       UPDATE public.crm_buyer_effect_outbox o
       SET lease_id = gen_random_uuid(),
           next_attempt_at = now() + make_interval(secs => $4::integer),
           updated_at = now()
       FROM due
       WHERE o.org_id = $1 AND o.effect_key = due.effect_key
       RETURNING o.*`,
      [orgId, forceDue, limit, leaseSeconds],
    );
    return res.rows;
  }

  async renewLease(
    orgId: string,
    effectKey: string,
    leaseId: string,
    opts: { leaseSeconds?: number } = {},
  ): Promise<BuyerEffectOutboxRow | null> {
    const leaseSeconds = Math.max(5, Math.trunc(opts.leaseSeconds ?? DEFAULT_BUYER_EFFECT_LEASE_SECONDS));
    const res = await withOrgWriteQuery<BuyerEffectOutboxRow>(
      this.pool,
      orgId,
      `UPDATE public.crm_buyer_effect_outbox
       SET next_attempt_at = now() + make_interval(secs => $4::integer),
           updated_at = now()
       WHERE org_id = $1
         AND effect_key = $2
         AND lease_id = $3::uuid
         AND status IN ('pending', 'retrying')
       RETURNING *`,
      [orgId, effectKey, leaseId, leaseSeconds],
    );
    return res.rows[0] ?? null;
  }

  async recordStepReceipts(
    orgId: string,
    effectKey: string,
    leaseId: string,
    receiptsPatch: BuyerEffectStepReceipts,
    opts: { leaseSeconds?: number } = {},
  ): Promise<BuyerEffectOutboxRow | null> {
    const leaseSeconds = Math.max(5, Math.trunc(opts.leaseSeconds ?? DEFAULT_BUYER_EFFECT_LEASE_SECONDS));
    const res = await withOrgWriteQuery<BuyerEffectOutboxRow>(
      this.pool,
      orgId,
      `UPDATE public.crm_buyer_effect_outbox
       SET step_receipts_json = step_receipts_json || $4::jsonb,
           next_attempt_at = now() + make_interval(secs => $5::integer),
           updated_at = now()
       WHERE org_id = $1
         AND effect_key = $2
         AND lease_id = $3::uuid
       RETURNING *`,
      [orgId, effectKey, leaseId, JSON.stringify(receiptsPatch), leaseSeconds],
    );
    return res.rows[0] ?? null;
  }

  async markCompleted(
    orgId: string,
    effectKey: string,
    leaseId: string,
    receiptsPatch: BuyerEffectStepReceipts = {},
  ): Promise<BuyerEffectOutboxRow | null> {
    const res = await withOrgWriteQuery<BuyerEffectOutboxRow>(
      this.pool,
      orgId,
      `UPDATE public.crm_buyer_effect_outbox
       SET status = 'completed',
           step_receipts_json = step_receipts_json || $4::jsonb,
           lease_id = NULL,
           next_attempt_at = NULL,
           last_error = NULL,
           updated_at = now()
       WHERE org_id = $1
         AND effect_key = $2
         AND lease_id = $3::uuid
       RETURNING *`,
      [orgId, effectKey, leaseId, JSON.stringify(receiptsPatch)],
    );
    return res.rows[0] ?? null;
  }

  async markFailedAttempt(
    orgId: string,
    effectKey: string,
    leaseId: string,
    opts: {
      error: string;
      receiptsPatch?: BuyerEffectStepReceipts;
      retryDelaySeconds?: number;
      maxAttempts?: number;
      forceDeadLetter?: boolean;
      payloadPatch?: Record<string, unknown>;
    },
  ): Promise<BuyerEffectOutboxRow | null> {
    const retryDelaySeconds = Math.max(
      1,
      Math.trunc(opts.retryDelaySeconds ?? DEFAULT_BUYER_EFFECT_RETRY_DELAY_SECONDS),
    );
    const maxAttempts = Math.max(
      1,
      Math.trunc(opts.maxAttempts ?? DEFAULT_BUYER_EFFECT_MAX_ATTEMPTS),
    );
    const forceDeadLetter = opts.forceDeadLetter === true;
    const payloadPatch = opts.payloadPatch && Object.keys(opts.payloadPatch).length > 0 ? opts.payloadPatch : null;
    const res = await withOrgWriteQuery<BuyerEffectOutboxRow>(
      this.pool,
      orgId,
      `UPDATE public.crm_buyer_effect_outbox
       SET attempts = attempts + 1,
           status = CASE WHEN $8::boolean OR attempts + 1 >= $6 THEN 'dead_letter' ELSE 'retrying' END,
           lease_id = NULL,
           next_attempt_at = CASE
             WHEN $8::boolean OR attempts + 1 >= $6 THEN NULL
             ELSE now() + make_interval(secs => $5::integer)
           END,
           step_receipts_json = step_receipts_json || $4::jsonb,
           payload_json = CASE
             WHEN $9::jsonb IS NULL THEN payload_json
             ELSE payload_json || $9::jsonb
           END,
           last_error = left($7, 2000),
           updated_at = now()
       WHERE org_id = $1
         AND effect_key = $2
         AND lease_id = $3::uuid
       RETURNING *`,
      [
        orgId,
        effectKey,
        leaseId,
        JSON.stringify(opts.receiptsPatch ?? {}),
        retryDelaySeconds,
        maxAttempts,
        opts.error,
        forceDeadLetter,
        payloadPatch ? JSON.stringify(payloadPatch) : null,
      ],
    );
    return res.rows[0] ?? null;
  }
}
