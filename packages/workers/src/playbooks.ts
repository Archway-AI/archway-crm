import type { Pool } from 'pg';
import { CrmWorkspaceRepository, withOrgRead, withOrgTx, type ActorContext } from '@archwayai/crm-db';
import type { CrmWorkerDeps } from './index.js';

export interface PlaybookTriggerEvent {
  event_id: string;
  org_id: string;
  event_name: string;
  occurred_at: string;
  properties: Record<string, unknown>;
}

export interface PlaybookDefinition {
  slug: string;
  name: string;
  description: string;
  event_names: string[];
}

export const CRM_BUILTIN_PLAYBOOKS: PlaybookDefinition[] = [
  {
    slug: 'helpdesk_vip_escalation',
    name: 'Helpdesk VIP Escalation Guard',
    description: 'Pauses outbound sales cadences when a high-priority Helpdesk ticket opens and queues an urgent /today intervention task.',
    event_names: ['crm_helpdesk_escalation'],
  },
  {
    slug: 'deal_won_provision',
    name: 'Deal Won / Paid Onboarding Handoff',
    description: 'Creates a fulfillment & onboarding task and logs an institutional commitment memory when a quote is accepted or paid.',
    event_names: ['crm_deal_won', 'crm_quote_paid'],
  },
  {
    slug: 'rotting_high_value_deal',
    name: 'High-Value Rotting Deal Alert',
    description: 'Logs an institutional risk memory whenever a deal >= $25,000 breaches its stage rotting SLA.',
    event_names: ['crm_deal_rotting'],
  },
];

export interface PlaybookExecutionOutcome {
  playbook_slug: string;
  status: 'completed' | 'skipped' | 'failed';
  actions_executed: string[];
  error_message?: string;
}

export async function evaluateAndRunPlaybooks(
  deps: CrmWorkerDeps,
  event: PlaybookTriggerEvent,
): Promise<PlaybookExecutionOutcome[]> {
  const matching = CRM_BUILTIN_PLAYBOOKS.filter((pb) => pb.event_names.includes(event.event_name));
  if (matching.length === 0) return [];

  const actor: ActorContext = {
    orgId: event.org_id,
    actorId: 'crm-playbook-engine',
    actorKind: 'flow',
    sourceKind: 'flow',
    role: 'admin',
  };
  const workspace = new CrmWorkspaceRepository(deps.pool);
  const outcomes: PlaybookExecutionOutcome[] = [];

  for (const pb of matching) {
    // Idempotency lock: claim (org_id, playbook_slug, trigger_event_id) once, reclaiming failed or stale (>5m) runs
    const runId = await withOrgTx(deps.pool, event.org_id, async (client) => {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO public.crm_playbook_runs
          (org_id, playbook_slug, trigger_event_id, trigger_event_name, status)
         VALUES ($1, $2, $3, $4, 'running')
         ON CONFLICT (org_id, playbook_slug, trigger_event_id) DO UPDATE
           SET status = 'running',
               error_message = NULL,
               started_at = now(),
               finished_at = NULL
         WHERE public.crm_playbook_runs.status = 'failed'
            OR (public.crm_playbook_runs.status = 'running' AND public.crm_playbook_runs.started_at < now() - interval '5 minutes')
         RETURNING id`,
        [event.org_id, pb.slug, event.event_id, event.event_name],
      );
      return ins.rows[0]?.id ?? null;
    });

    if (!runId) {
      outcomes.push({ playbook_slug: pb.slug, status: 'skipped', actions_executed: ['already_executed'] });
      continue;
    }

    const actions: string[] = [];
    let status: 'completed' | 'skipped' | 'failed' = 'completed';
    let errorMessage: string | null = null;

    try {
      if (pb.slug === 'helpdesk_vip_escalation') {
        const companyId = typeof event.properties.company_id === 'string' ? event.properties.company_id : null;
        const ticketId = String(event.properties.ticket_id ?? event.event_id);
        if (companyId) {
          const paused = await withOrgTx(deps.pool, event.org_id, async (client) => {
            const res = await client.query<{ id: string }>(
              `UPDATE public.crm_cadence_runs r
               SET status = 'paused', stopped_reason = $2, updated_at = now()
               FROM public.crm_people p
               WHERE p.id = r.person_id AND p.company_id = $1 AND r.status = 'active'
               RETURNING r.id`,
              [companyId, `Paused by Helpdesk VIP escalation (${ticketId})`],
            );
            return res.rowCount ?? 0;
          });
          if (paused > 0) actions.push(`paused_${paused}_active_cadences`);

          await deps.repo.createTask(actor, {
            object_slug: 'company',
            record_id: companyId,
            title: `[Playbook] Coordinate VIP Helpdesk escalation ${ticketId} before next sales touch`,
            priority: 'urgent',
          });
          actions.push('created_urgent_task');

          await workspace.createAccountMemory(actor, {
            object_slug: 'company',
            record_id: companyId,
            category: 'objection',
            summary: `Active VIP Helpdesk escalation (${ticketId}) triggered sales outreach pause.`,
            details: event.properties,
            confidence_bps: 9500,
          });
          actions.push('recorded_escalation_memory');
        } else {
          status = 'skipped';
          actions.push('no_company_id_in_event');
        }
      } else if (pb.slug === 'deal_won_provision') {
        const dealId = typeof event.properties.deal_id === 'string' ? event.properties.deal_id : null;
        if (dealId) {
          const amountCents = Number(event.properties.amount_cents ?? 0);
          const currency = String(event.properties.currency ?? 'USD');
          await deps.repo.createTask(actor, {
            object_slug: 'deal',
            record_id: dealId,
            title: `[Playbook] Kick off Archway Commerce / Subscriptions onboarding (${currency} ${(amountCents / 100).toFixed(0)})`,
            priority: 'high',
          });
          actions.push('created_onboarding_task');

          await workspace.createAccountMemory(actor, {
            object_slug: 'deal',
            record_id: dealId,
            category: 'commitment',
            summary: `Buyer commitment confirmed via ${event.event_name} (${currency} ${(amountCents / 100).toFixed(2)}).`,
            details: event.properties,
            confidence_bps: 10000,
          });
          actions.push('recorded_commitment_memory');
        } else {
          status = 'skipped';
          actions.push('no_deal_id_in_event');
        }
      } else if (pb.slug === 'rotting_high_value_deal') {
        const dealId = typeof event.properties.deal_id === 'string' ? event.properties.deal_id : null;
        const amountCents = Number(event.properties.amount_cents ?? 0);
        if (dealId && amountCents >= 2_500_000) {
          await workspace.createAccountMemory(actor, {
            object_slug: 'deal',
            record_id: dealId,
            category: 'objection',
            summary: `High-value deal ($${Math.round(amountCents / 100).toLocaleString()}) breached stage rotting SLA (${String(event.properties.days_in_stage ?? '?')}d in ${String(event.properties.stage_slug ?? 'stage')}).`,
            details: event.properties,
            confidence_bps: 9000,
          });
          actions.push('recorded_rotting_risk_memory');
        } else {
          status = 'skipped';
          actions.push('below_high_value_threshold');
        }
      }
    } catch (err) {
      status = 'failed';
      errorMessage = err instanceof Error ? err.message : String(err);
    }

    await withOrgTx(deps.pool, event.org_id, async (client) => {
      await client.query(
        `UPDATE public.crm_playbook_runs
         SET status = $2,
             actions_executed_json = $3::jsonb,
             error_message = $4,
             finished_at = now()
         WHERE id = $1`,
        [runId, status, JSON.stringify(actions), errorMessage],
      );
    });

    outcomes.push({
      playbook_slug: pb.slug,
      status,
      actions_executed: actions,
      ...(errorMessage ? { error_message: errorMessage } : {}),
    });
  }

  return outcomes;
}

export async function listPlaybookRuns(
  pool: Pool,
  orgId: string,
  limit = 40,
): Promise<Array<Record<string, unknown>>> {
  return withOrgRead(pool, orgId, async (client) => {
    const res = await client.query(
      `SELECT * FROM public.crm_playbook_runs ORDER BY started_at DESC LIMIT $1`,
      [Math.min(Math.max(limit, 1), 200)],
    );
    return res.rows;
  });
}
