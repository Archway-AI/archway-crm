import type { Pool } from 'pg';
import { formatCanonicalMoney } from '@archwayai/crm-contracts';
import {
  CrmDomainError,
  CrmEnterpriseRepository,
  CrmV17Repository,
  CrmWave6Repository,
  CrmWorkspaceRepository,
  withOrgReadQuery,
  withOrgTx,
  type ActorContext,
  type PlaybookRunRow,
} from '@archwayai/crm-db';
import { enrollRepCadence, type CrmWorkerDeps } from './index.js';
import {
  evaluateCustomPlaybookRules,
  type PlaybookActionHandlers,
  type PlaybookRulesOutcome,
} from './rule-evaluator.js';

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

  const uniqueSlugs = [...new Set(matching.map((pb) => pb.slug))];
  const claimedBySlug = await withOrgTx(deps.pool, event.org_id, async (client) => {
    const ins = await client.query<{ id: string; playbook_slug: string }>(
      `INSERT INTO public.crm_playbook_runs
        (org_id, playbook_slug, trigger_event_id, trigger_event_name, status)
       SELECT $1, u.slug, $2, $3, 'running'
       FROM unnest($4::text[]) AS u(slug)
       ON CONFLICT (org_id, playbook_slug, trigger_event_id) DO UPDATE
         SET status = 'running',
             error_message = NULL,
             started_at = now(),
             finished_at = NULL
       WHERE public.crm_playbook_runs.status = 'failed'
          OR (public.crm_playbook_runs.status = 'running' AND public.crm_playbook_runs.started_at < now() - interval '5 minutes')
       RETURNING id, playbook_slug`,
      [event.org_id, event.event_id, event.event_name, uniqueSlugs],
    );
    return new Map(ins.rows.map((r) => [r.playbook_slug, r.id]));
  });

  if (claimedBySlug.size === 0) {
    return matching.map((pb) => ({
      playbook_slug: pb.slug,
      status: 'skipped',
      actions_executed: ['already_executed'],
    }));
  }

  const actor: ActorContext = {
    orgId: event.org_id,
    actorId: 'crm-playbook-engine',
    actorKind: 'flow',
    sourceKind: 'flow',
    role: 'admin',
  };
  const workspace = new CrmWorkspaceRepository(deps.pool);
  const resultsBySlug = new Map<
    string,
    { runId: string; status: 'completed' | 'skipped' | 'failed'; actions: string[]; errorMessage: string | null }
  >();

  const runClaimed = async (
    slug: string,
    fn: (actions: string[]) => Promise<'completed' | 'skipped'>,
  ): Promise<void> => {
    const runId = claimedBySlug.get(slug);
    if (!runId) return;
    const actions: string[] = [];
    let status: 'completed' | 'skipped' | 'failed' = 'completed';
    let errorMessage: string | null = null;
    try {
      status = await fn(actions);
    } catch (err) {
      status = 'failed';
      errorMessage = err instanceof Error ? err.message : String(err);
    }
    resultsBySlug.set(slug, { runId, status, actions, errorMessage });
  };

  let outerErr: unknown = null;
  try {
    await runClaimed('helpdesk_vip_escalation', async (actions) => {
      const companyId = typeof event.properties.company_id === 'string' ? event.properties.company_id : null;
      const ticketId = String(event.properties.ticket_id ?? event.event_id);
      if (!companyId) {
        actions.push('no_company_id_in_event');
        return 'skipped';
      }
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
      return 'completed';
    });

    await runClaimed('deal_won_provision', async (actions) => {
      const dealId = typeof event.properties.deal_id === 'string' ? event.properties.deal_id : null;
      if (!dealId) {
        actions.push('no_deal_id_in_event');
        return 'skipped';
      }
      const amountCents = Number(event.properties.amount_cents ?? 0);
      const currency = String(event.properties.currency ?? 'USD');
      await deps.repo.createTask(actor, {
        object_slug: 'deal',
        record_id: dealId,
        title: `[Playbook] Kick off Archway Commerce / Subscriptions onboarding (${formatCanonicalMoney(amountCents, currency, { symbol: false, includeCode: true, trimTrailingZeroDecimals: true })})`,
        priority: 'high',
      });
      actions.push('created_onboarding_task');

      await workspace.createAccountMemory(actor, {
        object_slug: 'deal',
        record_id: dealId,
        category: 'commitment',
        summary: `Buyer commitment confirmed via ${event.event_name} (${formatCanonicalMoney(amountCents, currency, { symbol: false, includeCode: true })}).`,
        details: event.properties,
        confidence_bps: 10000,
      });
      actions.push('recorded_commitment_memory');
      return 'completed';
    });

    await runClaimed('rotting_high_value_deal', async (actions) => {
      const dealId = typeof event.properties.deal_id === 'string' ? event.properties.deal_id : null;
      const amountCents = Number(event.properties.amount_cents ?? 0);
      const currency = String(event.properties.currency ?? 'USD');
      if (!dealId || amountCents < 2_500_000) {
        actions.push('below_high_value_threshold');
        return 'skipped';
      }
      await workspace.createAccountMemory(actor, {
        object_slug: 'deal',
        record_id: dealId,
        category: 'objection',
        summary: `High-value deal (${formatCanonicalMoney(amountCents, currency, { trimTrailingZeroDecimals: true })}) breached stage rotting SLA (${String(event.properties.days_in_stage ?? '?')}d in ${String(event.properties.stage_slug ?? 'stage')}).`,
        details: event.properties,
        confidence_bps: 9000,
      });
      actions.push('recorded_rotting_risk_memory');
      return 'completed';
    });

    for (const [slug, runId] of claimedBySlug) {
      if (!resultsBySlug.has(slug)) {
        resultsBySlug.set(slug, { runId, status: 'completed', actions: [], errorMessage: null });
      }
    }
  } catch (err) {
    outerErr = err;
    throw err;
  } finally {
    const toFinalize = [...claimedBySlug.entries()].map(([slug, runId]) => {
      const r = resultsBySlug.get(slug);
      return r ?? { runId, status: 'failed' as const, actions: [], errorMessage: 'Aborted before playbook completion' };
    });
    if (toFinalize.length > 0) {
      try {
        await withOrgTx(deps.pool, event.org_id, async (client) => {
          await client.query(
            `UPDATE public.crm_playbook_runs r
             SET status = u.status,
                 actions_executed_json = u.actions_json,
                 error_message = u.error_message,
                 finished_at = now()
             FROM unnest($1::uuid[], $2::text[], $3::jsonb[], $4::text[])
               AS u(id, status, actions_json, error_message)
             WHERE r.id = u.id`,
            [
              toFinalize.map((u) => u.runId),
              toFinalize.map((u) => u.status),
              toFinalize.map((u) => JSON.stringify(u.actions)),
              toFinalize.map((u) => u.errorMessage),
            ],
          );
        });
      } catch (flushErr) {
        if (!outerErr) throw flushErr;
      }
    }
  }

  return matching.map((pb) => {
    const res = resultsBySlug.get(pb.slug);
    if (!res) {
      return { playbook_slug: pb.slug, status: 'skipped', actions_executed: ['already_executed'] };
    }
    return {
      playbook_slug: pb.slug,
      status: res.status,
      actions_executed: res.actions,
      ...(res.errorMessage ? { error_message: res.errorMessage } : {}),
    };
  });
}

export async function listPlaybookRuns(
  pool: Pool,
  orgId: string,
  limit = 40,
): Promise<Array<Record<string, unknown>>> {
  const res = await withOrgReadQuery(
    pool,
    orgId,
    `SELECT * FROM public.crm_playbook_runs ORDER BY started_at DESC LIMIT $1`,
    [Math.min(Math.max(limit, 1), 200)],
  );
  return res.rows;
}

function buildCustomRuleActionHandlers(
  deps: CrmWorkerDeps,
  sysActor: ActorContext,
  ev: PlaybookTriggerEvent,
  opts: { webhookMasterSecret?: string; allowPrivateWebhookUrls?: boolean } = {},
): PlaybookActionHandlers {
  const wave6 = new CrmWave6Repository(deps.pool);
  const workspace = new CrmWorkspaceRepository(deps.pool);
  const enterprise = new CrmEnterpriseRepository(deps.pool, {
    shadow: deps.shadow,
    shadowFetch: deps.shadowFetch,
  });
  const objSlug = String(ev.properties.object_slug ?? (ev.properties.deal_id ? 'deal' : 'deal'));
  const recId = String(ev.properties.record_id ?? ev.properties.deal_id ?? '');

  return {
    create_task: async (action) => {
      const dueAt =
        typeof action.due_in_hours === 'number'
          ? new Date(Date.now() + action.due_in_hours * 3_600_000).toISOString()
          : undefined;
      await deps.repo.createTask(sysActor, {
        title: action.title,
        priority: action.priority,
        assignee_id: action.assignee_id,
        due_at: dueAt,
        object_slug: recId ? objSlug : undefined,
        record_id: recId || undefined,
      });
    },
    queue_proposal: async (action) => {
      if (!recId) return;
      await wave6.createAgentProposal(sysActor, {
        kind: action.kind,
        intent: `rule_${ev.event_name}`,
        confidenceBps: 9000,
        risk: action.risk,
        objectSlug: objSlug,
        recordId: recId,
        dealId: objSlug === 'deal' ? recId : undefined,
        headline: action.headline,
        rationale: action.rationale,
        payload: action.payload,
      });
    },
    add_memory: async (action) => {
      if (!recId) return;
      await workspace.createAccountMemory(sysActor, {
        object_slug: objSlug,
        record_id: recId,
        category: action.category,
        summary: action.summary,
        details: { source_event: ev.event_name },
        confidence_bps: action.confidence_bps,
      });
    },
    emit_webhook: async (action) => {
      if (!opts.webhookMasterSecret) return;
      await enterprise.dispatchWebhookEvent(
        ev.org_id,
        {
          event_id: `evt_rule_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
          org_id: ev.org_id,
          event_name: action.event_type,
          occurred_at: new Date().toISOString(),
          properties: { ...action.payload, source_event_id: ev.event_id, record_id: recId || undefined },
        },
        opts.webhookMasterSecret,
        {
          fetchImpl: deps.shadowFetch,
          allowPrivateUrls: opts.allowPrivateWebhookUrls,
          shadow: deps.shadow,
        },
      );
    },
    enroll_cadence: async (action) => {
      const personId = String(ev.properties.person_id ?? '');
      if (!personId) return;
      const mailboxes = await deps.phase2.listMailboxes(sysActor).catch(() => []);
      const activeMailbox = mailboxes.find(
        (m) => String(m.status ?? 'active') === 'active' && String(m.provider ?? '').toLowerCase() !== 'bcc',
      );
      if (!activeMailbox?.id) return;
      await enrollRepCadence(deps, sysActor, {
        cadence_slug: action.cadence_slug,
        mailbox_id: String(activeMailbox.id),
        person_id: personId,
        deal_id: ev.properties.deal_id ? String(ev.properties.deal_id) : undefined,
        steps: [
          {
            delay_hours: 0,
            subject: `Follow up: ${String(ev.properties.title ?? 'Next steps')}`,
            body_text: 'Checking in on next steps from our team.',
            requires_approval: true,
          },
        ],
      }).catch((error) => {
        if (
          !(error instanceof CrmDomainError) ||
          (error.code !== 'ALREADY_ENROLLED' && error.code !== 'CADENCE_LEGACY_ALIAS_AMBIGUOUS')
        ) {
          throw error;
        }
      });
    },
  };
}

export async function runCustomPlaybookRulesForEvent(
  deps: CrmWorkerDeps,
  event: PlaybookTriggerEvent,
  opts: { webhookMasterSecret?: string; allowPrivateWebhookUrls?: boolean } = {},
): Promise<PlaybookRulesOutcome> {
  const sysActor: ActorContext = {
    orgId: event.org_id,
    actorId: 'crm-playbook-rules',
    actorKind: 'flow',
    sourceKind: 'flow',
    role: 'admin',
  };
  const v17 = new CrmV17Repository(deps.pool);
  const rules = await v17.listPlaybookRules(sysActor);
  if (rules.length === 0) {
    return { matchedRules: [], executedActions: [], errors: [] };
  }
  const handlers = buildCustomRuleActionHandlers(deps, sysActor, event, opts);
  return evaluateCustomPlaybookRules(rules, event, handlers);
}

export interface DrainedPlaybookRunsSummary {
  claimed: number;
  completed: number;
  skipped: number;
  failed: number;
  errors: string[];
}

const PAYLOAD_DEPENDENT_PLAYBOOK_ACTIONS = new Set(['queue_proposal', 'add_memory', 'enroll_cadence']);

export async function drainQueuedPlaybookRuns(
  deps: CrmWorkerDeps,
  orgId: string,
  opts: { limit?: number; webhookMasterSecret?: string; allowPrivateWebhookUrls?: boolean } = {},
): Promise<DrainedPlaybookRunsSummary> {
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 100));
  const claimed = await withOrgTx(deps.pool, orgId, async (client) => {
    const res = await client.query<PlaybookRunRow>(
      `UPDATE public.crm_playbook_runs r
       SET status = 'running',
           error_message = NULL,
           finished_at = NULL
       FROM (
         SELECT id FROM public.crm_playbook_runs
         WHERE status = 'queued'
         ORDER BY started_at ASC, id ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       ) q
       WHERE r.id = q.id
       RETURNING r.*`,
      [limit],
    );
    return res.rows;
  });

  if (claimed.length === 0) {
    return { claimed: 0, completed: 0, skipped: 0, failed: 0, errors: [] };
  }

  const sysActor: ActorContext = {
    orgId,
    actorId: 'crm-playbook-engine',
    actorKind: 'flow',
    sourceKind: 'flow',
    role: 'admin',
  };
  const customRules = await new CrmV17Repository(deps.pool).listPlaybookRules(sysActor);
  const rulesBySlug = new Map(customRules.map((r) => [r.slug, r]));
  const builtinSlugs = new Set(CRM_BUILTIN_PLAYBOOKS.map((pb) => pb.slug));

  const updates: Array<{
    id: string;
    status: 'completed' | 'skipped' | 'failed';
    actions: string[];
    errorMessage: string | null;
  }> = [];
  const errors: string[] = [];
  let completed = 0;
  let skipped = 0;
  let failed = 0;

  for (const run of claimed) {
    const existingActions = Array.isArray(run.actions_executed_json)
      ? run.actions_executed_json.map((a) => String(a))
      : [];
    const resumeFrom = Math.max(0, Number(run.resume_from_step ?? 0));
    const customRule = rulesBySlug.get(run.playbook_slug);

    if (customRule && customRule.enabled) {
      const remainingActions = customRule.actions_json.slice(resumeFrom);
      if (remainingActions.length === 0) {
        completed += 1;
        updates.push({
          id: run.id,
          status: 'completed',
          actions: [...existingActions, 'resumed_no_remaining_steps'],
          errorMessage: null,
        });
        continue;
      }

      const runnableEntries: Array<{ stepIndex: number; action: (typeof remainingActions)[number] }> = [];
      const skippedStepLabels: string[] = [];
      const missingPayloadTypes: string[] = [];
      let skippedMissingWebhookSecret = false;

      for (let i = 0; i < remainingActions.length; i += 1) {
        const action = remainingActions[i]!;
        const stepIndex = resumeFrom + i;
        if (PAYLOAD_DEPENDENT_PLAYBOOK_ACTIONS.has(action.type)) {
          skippedStepLabels.push(`step_${stepIndex}:${action.type}:skipped_missing_trigger_payload`);
          missingPayloadTypes.push(action.type);
        } else if (action.type === 'emit_webhook' && !opts.webhookMasterSecret) {
          skippedStepLabels.push(`step_${stepIndex}:emit_webhook:skipped_missing_webhook_secret`);
          skippedMissingWebhookSecret = true;
        } else {
          runnableEntries.push({ stepIndex, action });
        }
      }

      const skipReasonParts: string[] = [];
      if (missingPayloadTypes.length > 0) {
        skipReasonParts.push(
          `no stored trigger payload available for ${Array.from(new Set(missingPayloadTypes)).join(', ')}`,
        );
      }
      if (skippedMissingWebhookSecret) {
        skipReasonParts.push('webhook master secret not configured for emit_webhook');
      }
      const skipReason = skipReasonParts.length > 0 ? `Skipped queued replay: ${skipReasonParts.join('; ')}` : null;

      if (runnableEntries.length === 0) {
        skipped += 1;
        updates.push({
          id: run.id,
          status: 'skipped',
          actions: [...existingActions, ...skippedStepLabels],
          errorMessage: skipReason ?? 'Skipped queued replay: no executable actions without trigger payload',
        });
        continue;
      }

      const replayEvent: PlaybookTriggerEvent = {
        event_id: run.trigger_event_id,
        org_id: orgId,
        event_name: run.trigger_event_name,
        occurred_at: new Date().toISOString(),
        properties: {},
      };
      const handlers = buildCustomRuleActionHandlers(deps, sysActor, replayEvent, opts);
      const outcome = await evaluateCustomPlaybookRules(
        [{ ...customRule, filter_json: null, actions_json: runnableEntries.map((e) => e.action) }],
        replayEvent,
        handlers,
      );
      const executedNames = outcome.executedActions.map((a) => {
        const stepIdx = runnableEntries[a.action_index]?.stepIndex ?? resumeFrom + a.action_index;
        return `step_${stepIdx}:${a.action_type}`;
      });
      if (outcome.errors.length > 0) {
        const msg = outcome.errors.map((e) => e.message).join('; ');
        failed += 1;
        errors.push(`playbook(${run.playbook_slug}/${run.id}): ${msg}`);
        updates.push({
          id: run.id,
          status: 'failed',
          actions: [...existingActions, ...executedNames, ...skippedStepLabels],
          errorMessage: skipReason ? `${msg}; ${skipReason}` : msg,
        });
      } else {
        completed += 1;
        updates.push({
          id: run.id,
          status: 'completed',
          actions: [...existingActions, ...executedNames, ...skippedStepLabels],
          errorMessage: skipReason,
        });
      }
      continue;
    }

    if (builtinSlugs.has(run.playbook_slug)) {
      skipped += 1;
      updates.push({
        id: run.id,
        status: 'skipped',
        actions: [...existingActions, 'resumed_without_trigger_payload'],
        errorMessage: 'Skipped queued replay: no stored trigger payload available for built-in playbook',
      });
      continue;
    }

    skipped += 1;
    updates.push({
      id: run.id,
      status: 'skipped',
      actions: [...existingActions, 'unknown_playbook_slug'],
      errorMessage: `Skipped queued replay: unknown or disabled playbook '${run.playbook_slug}'`,
    });
  }

  await withOrgTx(deps.pool, orgId, async (client) => {
    await client.query(
      `UPDATE public.crm_playbook_runs r
       SET status = u.status,
           actions_executed_json = u.actions_json,
           error_message = u.error_message,
           finished_at = now()
       FROM unnest($1::uuid[], $2::text[], $3::jsonb[], $4::text[])
         AS u(id, status, actions_json, error_message)
       WHERE r.id = u.id`,
      [
        updates.map((u) => u.id),
        updates.map((u) => u.status),
        updates.map((u) => JSON.stringify(u.actions)),
        updates.map((u) => u.errorMessage),
      ],
    );
  });

  return { claimed: claimed.length, completed, skipped, failed, errors };
}
