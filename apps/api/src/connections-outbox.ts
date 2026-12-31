import { createHash } from 'node:crypto';
import { withOrgWriteQuery } from '@archwayai/crm-db';
import type { Pool, PoolClient } from 'pg';

const MAX_ATTEMPTS = 6;

export interface Delivery {
  org_id: string;
  event_id: string;
  payload: string;
  attempts: number;
  lease_id: string;
}

export function deliveryStatus(attempts: number, status: number | null) {
  if (status !== null && status >= 200 && status < 300) return 'delivered';
  const transient = status === null || status === 408 || status === 429 || status >= 500;
  return transient && attempts < MAX_ATTEMPTS ? 'retrying' : 'dead_letter';
}

export class ConnectionsOutbox {
  private readonly destination: string;

  constructor(private readonly pool: Pool, url: string) {
    this.destination = createHash('sha256').update(url).digest('hex');
  }

  // The initial send owns a lease too. A crash between commit and POST leaves a recoverable row.
  async enqueue(orgId: string, eventId: string, payload: string, client?: PoolClient): Promise<Delivery> {
    const sql = `INSERT INTO public.crm_connections_outbox (org_id,event_id,destination_sha256,payload,next_attempt_at)
       VALUES ($1,$2,$3,$4,clock_timestamp() + interval '60 seconds')
       RETURNING org_id,event_id,payload,attempts,lease_id`;
    const values = [orgId, eventId, this.destination, payload];
    const result = client
      ? await client.query<Delivery>(sql, values)
      : await withOrgWriteQuery<Delivery>(this.pool, orgId, sql, values);
    const delivery = result.rows[0];
    if (!delivery) throw new Error('Missing outbox receipt');
    return delivery;
  }

  async claimDue(): Promise<Delivery[]> {
    const orgs = await this.pool.query<{ org_id: string }>(
      'SELECT org_id FROM public.crm_connections_due_orgs($1)', [this.destination]);
    const deliveries = await Promise.all(orgs.rows.map(async ({org_id}) => {
      const result = await withOrgWriteQuery<Delivery>(this.pool, org_id,
        `WITH expired AS (
           SELECT event_id FROM public.crm_connections_outbox
           WHERE org_id = $1 AND next_attempt_at IS NULL AND updated_at < now() - interval '7 days'
           ORDER BY updated_at LIMIT 200 FOR UPDATE SKIP LOCKED
         ), retired AS (
           DELETE FROM public.crm_connections_outbox o USING expired
           WHERE o.org_id = $1 AND o.event_id = expired.event_id
         ), due AS (
           SELECT event_id FROM public.crm_connections_outbox
           WHERE org_id = $1 AND destination_sha256 = $2 AND next_attempt_at <= now()
           ORDER BY next_attempt_at, event_id LIMIT 4 FOR UPDATE SKIP LOCKED
         ), exhausted AS (
           UPDATE public.crm_connections_outbox o
           SET status = 'dead_letter', lease_id = NULL, next_attempt_at = NULL, updated_at = now()
           FROM due WHERE o.org_id = $1 AND o.event_id = due.event_id AND attempts >= $3
         )
         UPDATE public.crm_connections_outbox o
         SET lease_id = uuidv7(), attempts = attempts + 1, updated_at = now(),
             next_attempt_at = now() + interval '60 seconds'
         FROM due WHERE o.org_id = $1 AND o.event_id = due.event_id AND attempts < $3
         RETURNING o.org_id,o.event_id,o.payload,o.attempts,o.lease_id`, [org_id, this.destination, MAX_ATTEMPTS]);
      return result.rows;
    }));
    return deliveries.flat();
  }

  async settle(delivery: Delivery, httpStatus: number | null): Promise<void> {
    const status = deliveryStatus(delivery.attempts, httpStatus);
    const result = await withOrgWriteQuery(this.pool, delivery.org_id,
      `UPDATE public.crm_connections_outbox
       SET status = $4, http_status = $5, lease_id = NULL, updated_at = now(),
           payload = CASE WHEN $4 = 'delivered' THEN NULL ELSE payload END,
           next_attempt_at = CASE WHEN $4 = 'retrying' THEN now() + $6 * interval '1 second' END
       WHERE org_id = $1 AND event_id = $2 AND lease_id = $3`,
      [delivery.org_id, delivery.event_id, delivery.lease_id, status, httpStatus,
        Math.min(3600, 5 * 4 ** (delivery.attempts - 1))]);
    if (result.rowCount !== 1) throw new Error('Connections delivery lease expired');
  }
}
