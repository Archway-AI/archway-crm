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
  next_attempt_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export const DEFAULT_BUYER_EFFECT_RETRY_DELAY_SECONDS = 15;
export const DEFAULT_BUYER_EFFECT_MAX_ATTEMPTS = 10;
export const DEFAULT_BUYER_EFFECT_LEASE_SECONDS = 60;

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
      (org_id, effect_key, kind, payload_json, step_receipts_json, status, attempts, next_attempt_at)
     VALUES ($1, $2, $3, $4::jsonb, '{}'::jsonb, 'pending', 0, now())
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
         FOR UPDATE SKIP LOCKED
       )
       UPDATE public.crm_buyer_effect_outbox o
       SET next_attempt_at = now() + ($3 * interval '1 second'),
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
           AND ($2::boolean = true OR next_attempt_at <= now())
         ORDER BY next_attempt_at ASC NULLS FIRST, created_at ASC, effect_key ASC
         LIMIT $3
         FOR UPDATE SKIP LOCKED
       )
       UPDATE public.crm_buyer_effect_outbox o
       SET next_attempt_at = now() + ($4 * interval '1 second'),
           updated_at = now()
       FROM due
       WHERE o.org_id = $1 AND o.effect_key = due.effect_key
       RETURNING o.*`,
      [orgId, forceDue, limit, leaseSeconds],
    );
    return res.rows;
  }

  async recordStepReceipts(
    orgId: string,
    effectKey: string,
    receiptsPatch: BuyerEffectStepReceipts,
  ): Promise<BuyerEffectOutboxRow | null> {
    const res = await withOrgWriteQuery<BuyerEffectOutboxRow>(
      this.pool,
      orgId,
      `UPDATE public.crm_buyer_effect_outbox
       SET step_receipts_json = step_receipts_json || $3::jsonb,
           updated_at = now()
       WHERE org_id = $1 AND effect_key = $2
       RETURNING *`,
      [orgId, effectKey, JSON.stringify(receiptsPatch)],
    );
    return res.rows[0] ?? null;
  }

  async markCompleted(
    orgId: string,
    effectKey: string,
    receiptsPatch: BuyerEffectStepReceipts = {},
  ): Promise<BuyerEffectOutboxRow | null> {
    const res = await withOrgWriteQuery<BuyerEffectOutboxRow>(
      this.pool,
      orgId,
      `UPDATE public.crm_buyer_effect_outbox
       SET status = 'completed',
           step_receipts_json = step_receipts_json || $3::jsonb,
           next_attempt_at = NULL,
           last_error = NULL,
           updated_at = now()
       WHERE org_id = $1 AND effect_key = $2
       RETURNING *`,
      [orgId, effectKey, JSON.stringify(receiptsPatch)],
    );
    return res.rows[0] ?? null;
  }

  async markFailedAttempt(
    orgId: string,
    effectKey: string,
    opts: {
      error: string;
      receiptsPatch?: BuyerEffectStepReceipts;
      retryDelaySeconds?: number;
      maxAttempts?: number;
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
    const res = await withOrgWriteQuery<BuyerEffectOutboxRow>(
      this.pool,
      orgId,
      `UPDATE public.crm_buyer_effect_outbox
       SET attempts = attempts + 1,
           status = CASE WHEN attempts + 1 >= $5 THEN 'dead_letter' ELSE 'retrying' END,
           next_attempt_at = CASE
             WHEN attempts + 1 >= $5 THEN NULL
             ELSE now() + ($4 * interval '1 second')
           END,
           step_receipts_json = step_receipts_json || $3::jsonb,
           last_error = left($6, 2000),
           updated_at = now()
       WHERE org_id = $1 AND effect_key = $2
       RETURNING *`,
      [
        orgId,
        effectKey,
        JSON.stringify(opts.receiptsPatch ?? {}),
        retryDelaySeconds,
        maxAttempts,
        opts.error,
      ],
    );
    return res.rows[0] ?? null;
  }
}
