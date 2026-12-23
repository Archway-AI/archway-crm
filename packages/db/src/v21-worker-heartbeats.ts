import type { Pool } from 'pg';
import { withOrgRead, withOrgTx } from './pool.js';
import type { ActorContext } from './repository.js';

export type WorkerHeartbeatStatus = 'ok' | 'degraded' | 'error';

/** The latest worker tick for one org. Counters cover that tick only. */
export interface WorkerHeartbeatRow {
  org_id: string;
  status: WorkerHeartbeatStatus;
  worker_version: string;
  shadow_mode: boolean;
  last_tick_at: Date;
  webhooks_retried: number;
  webhooks_delivered: number;
  rotting_escalated: number;
  mailboxes_polled: number;
  cadences_advanced: number;
  snoozed_reopened?: number;
  captures_found?: number;
  last_error: string | null;
  updated_at: Date;
}

export interface WorkerHeartbeatSummary {
  status?: WorkerHeartbeatStatus;
  workerVersion: string;
  shadowMode?: boolean;
  webhooksRetried: number;
  webhooksDelivered: number;
  rottingEscalated: number;
  mailboxesPolled: number;
  cadencesAdvanced: number;
  snoozedReopened?: number;
  capturesFound?: number;
  lastError?: string | null;
}

const ORG_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const DEFAULT_MAX_ORGS = 500;
const MAX_ORGS = 1000;
const MAX_ERROR = 2000;

function uniqueValidOrgIds(orgIds: string[]): string[] {
  return [...new Set(orgIds.filter((id) => ORG_ID_RE.test(id)))];
}

export class CrmV21WorkerRepository {
  constructor(private readonly pool: Pool) {}

  /** Replaces the org's previous heartbeat. Omitting `lastError` clears any stored error. */
  async recordHeartbeat(orgId: string, summary: WorkerHeartbeatSummary): Promise<WorkerHeartbeatRow> {
    return withOrgTx(this.pool, orgId, async (client) => {
      const res = await client.query<WorkerHeartbeatRow>(
        `INSERT INTO public.crm_worker_heartbeats
          (org_id, status, worker_version, shadow_mode, webhooks_retried, webhooks_delivered,
           rotting_escalated, mailboxes_polled, cadences_advanced, snoozed_reopened, captures_found, last_error)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (org_id) DO UPDATE SET
           status = EXCLUDED.status,
           worker_version = EXCLUDED.worker_version,
           shadow_mode = EXCLUDED.shadow_mode,
           last_tick_at = now(),
           webhooks_retried = EXCLUDED.webhooks_retried,
           webhooks_delivered = EXCLUDED.webhooks_delivered,
           rotting_escalated = EXCLUDED.rotting_escalated,
           mailboxes_polled = EXCLUDED.mailboxes_polled,
           cadences_advanced = EXCLUDED.cadences_advanced,
           snoozed_reopened = EXCLUDED.snoozed_reopened,
           captures_found = EXCLUDED.captures_found,
           last_error = EXCLUDED.last_error,
           updated_at = now()
         RETURNING *`,
        [
          orgId,
          summary.status ?? 'ok',
          summary.workerVersion,
          summary.shadowMode ?? false,
          summary.webhooksRetried,
          summary.webhooksDelivered,
          summary.rottingEscalated,
          summary.mailboxesPolled,
          summary.cadencesAdvanced,
          summary.snoozedReopened ?? 0,
          summary.capturesFound ?? 0,
          summary.lastError?.slice(0, MAX_ERROR) || null,
        ],
      );
      return res.rows[0]!;
    });
  }

  async getHeartbeat(ctx: ActorContext): Promise<WorkerHeartbeatRow | null> {
    return withOrgRead(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<WorkerHeartbeatRow>(
        `SELECT * FROM public.crm_worker_heartbeats WHERE org_id = $1`,
        [ctx.orgId],
      );
      return res.rows[0] ?? null;
    });
  }

  /**
   * Fallback orgs first, then discovered ones. `maxOrgs` limits discovery only, so a configured org is
   * never dropped. Any discovery failure (function missing, no EXECUTE grant) leaves just the fallback.
   */
  async discoverActiveOrgs(fallbackOrgs: string[], maxOrgs: number = DEFAULT_MAX_ORGS): Promise<string[]> {
    const limit = Number.isFinite(maxOrgs) ? Math.min(MAX_ORGS, Math.max(1, Math.trunc(maxOrgs))) : DEFAULT_MAX_ORGS;
    let discovered: string[] = [];
    try {
      const res = await this.pool.query<{ org_id: string }>(
        `SELECT org_id FROM public.crm_discover_active_orgs($1)`,
        [limit],
      );
      discovered = res.rows.map((row) => row.org_id);
    } catch {
      // The worker must keep serving its configured orgs.
    }
    return uniqueValidOrgIds([...fallbackOrgs, ...discovered]);
  }
}
