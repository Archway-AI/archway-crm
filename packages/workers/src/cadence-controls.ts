import { publicCadenceRun } from './cadence-view.js';
import type { Pool } from 'pg';
import {
  checkRecipientComplianceHoldTx,
  CrmDomainError,
  findSuppressedPersonIdsTx,
  isLivePostgresPool,
  withOrgTx,
  type ActorContext,
} from '@archwayai/crm-db';

export type CadenceAction = 'pause' | 'resume' | 'cancel';
export type CadenceControlStatus = 'paused' | 'active' | 'cancelled';

const TRANSITIONS: Readonly<Record<CadenceAction, { from: readonly string[]; to: CadenceControlStatus }>> = {
  pause: { from: ['active'], to: 'paused' },
  resume: { from: ['paused'], to: 'active' },
  cancel: { from: ['active', 'paused'], to: 'cancelled' },
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Returns the status that `action` leads to, or throws 409 when the run cannot take it. */
export function assertCadenceTransition(currentStatus: string, action: CadenceAction): CadenceControlStatus {
  const { from, to } = TRANSITIONS[action];
  if (!from.includes(currentStatus)) {
    throw new CrmDomainError(
      409,
      'INVALID_CADENCE_TRANSITION',
      `Cannot ${action} a cadence run that is '${currentStatus}'`,
      { current_status: currentStatus, action },
    );
  }
  return to;
}

function cadenceNotFound(cadenceRunId: string): CrmDomainError {
  return new CrmDomainError(404, 'CADENCE_NOT_FOUND', `Cadence run '${cadenceRunId}' not found`);
}

/**
 * Locks the run before checking its status, so concurrent requests cannot both pass the check.
 *
 * Pause and cancel record `opts.reason` in `stopped_reason`, and resume clears it. A resumed run
 * that is overdue becomes due now, and one scheduled for later keeps its time.
 */
export async function transitionRepCadenceRun(
  pool: Pool,
  ctx: ActorContext,
  cadenceRunId: string,
  action: CadenceAction,
  opts: { reason?: string } = {},
): Promise<Record<string, unknown>> {
  if (ctx.role === 'read_only') {
    throw new CrmDomainError(403, 'FORBIDDEN', `Read-only role cannot ${action} cadences`);
  }
  if (!UUID_RE.test(cadenceRunId)) throw cadenceNotFound(cadenceRunId);

  return withOrgTx(pool, ctx.orgId, async (client) => {
    const current = await client.query<{ status: string; person_id?: string | null }>(
      `SELECT status, person_id FROM public.crm_cadence_runs WHERE id = $1 FOR UPDATE`,
      [cadenceRunId],
    );
    const run = current.rows[0];
    if (!run) throw cadenceNotFound(cadenceRunId);

    const status = assertCadenceTransition(run.status, action);
    if (action === 'resume') {
      if (isLivePostgresPool(pool) && run.person_id) {
        const personId = String(run.person_id);
        const suppressedIds = await findSuppressedPersonIdsTx(client, [personId]);
        if (suppressedIds.has(personId)) {
          throw new CrmDomainError(
            409,
            'CONSENT_WITHDRAWN',
            'Cannot resume cadence for a contact whose consent is withdrawn or whose email address is suppressed.',
            { person_id: personId },
          );
        }
        const complianceHold = await checkRecipientComplianceHoldTx(client, ctx.orgId, {
          personId,
        });
        if (complianceHold.held) {
          const leadHold = complianceHold.holds[0]!;
          throw new CrmDomainError(
            409,
            'COMPLIANCE_REVIEW_HOLD',
            `Cannot resume cadence while an unresolved compliance review hold (${leadHold.intent}) is pending.`,
            { proposal_id: leadHold.proposalId, intent: leadHold.intent },
          );
        }
      }
      const resumed = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_cadence_runs
         SET status = $2,
             stopped_reason = NULL,
             next_run_at = CASE WHEN next_run_at IS NULL OR next_run_at < now() THEN now() ELSE next_run_at END,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [cadenceRunId, status],
      );
      return publicCadenceRun(resumed.rows[0]!);
    }

    const verb = action === 'pause' ? 'Paused' : 'Cancelled';
    const stopped = await client.query<Record<string, unknown>>(
      `UPDATE public.crm_cadence_runs
       SET status = $2, stopped_reason = $3, updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [cadenceRunId, status, opts.reason?.trim() || `${verb} by ${ctx.actorId}`],
    );
    return publicCadenceRun(stopped.rows[0]!);
  });
}

export function pauseRepCadenceRun(
  pool: Pool,
  ctx: ActorContext,
  cadenceRunId: string,
  opts: { reason?: string } = {},
): Promise<Record<string, unknown>> {
  return transitionRepCadenceRun(pool, ctx, cadenceRunId, 'pause', opts);
}

export function resumeRepCadenceRun(
  pool: Pool,
  ctx: ActorContext,
  cadenceRunId: string,
): Promise<Record<string, unknown>> {
  return transitionRepCadenceRun(pool, ctx, cadenceRunId, 'resume');
}

export function cancelRepCadenceRun(
  pool: Pool,
  ctx: ActorContext,
  cadenceRunId: string,
  opts: { reason?: string } = {},
): Promise<Record<string, unknown>> {
  return transitionRepCadenceRun(pool, ctx, cadenceRunId, 'cancel', opts);
}
