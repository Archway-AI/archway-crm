import type { Pool } from 'pg';
import { normalizeEmail } from '@archwayai/crm-contracts';
import {
  initKernel,
  type GateViolation,
  type StageGateSpec,
} from '@archwayai/crm-kernel-wasm';
import { withOrgRead, withOrgReadQuery } from './pool.js';
import { CrmDomainError, type ActorContext } from './repository.js';
import { getCachedObjectMeta, loadObjectMeta } from './schema-meta.js';
import { checkEmailSuppressionTx } from './suppressions.js';

export interface LedgerDryRunVerdict {
  verdict: 'auto_approve' | 'require_approval' | 'deny';
  reason?: string;
  policyId?: string;
  source: 'action_ledger' | 'local_policy';
}

export type LedgerDryRunFn = (input: {
  action: string;
  target: string;
  subject: string;
  input: Record<string, unknown>;
  risk: 'low' | 'standard' | 'high';
  amountCents?: number;
  currency?: string;
  idempotencyKey: string;
}) => Promise<LedgerDryRunVerdict>;

export type SimulationInput =
  | {
      kind: 'stage_move';
      deal_id: string;
      target_stage: string;
      patch?: Record<string, unknown>;
    }
  | {
      kind: 'quote_issue';
      quote_id: string;
      recipient_email?: string;
    }
  | {
      kind: 'merge';
      object_slug: string;
      winner_id: string;
      loser_id: string;
    };

export interface SimulationReport {
  dry_run: true;
  zero_writes: true;
  kind: SimulationInput['kind'];
  would_pass: boolean;
  requires_approval: boolean;
  violations: GateViolation[];
  warnings: string[];
  impact: Record<string, unknown>;
  downstream_flows: string[];
  ledger_verdict: LedgerDryRunVerdict;
  simulation_digest: string;
  simulated_at: string;
}

/**
 * Zero-mutation Agent Simulation & Dry-Run Sandbox.
 * Runs exclusively inside PostgreSQL `BEGIN READ ONLY` under FORCE RLS,
 * evaluates exact Rust/WASM `crm-kernel` Stage-Gate Blueprints & dedupe scoring,
 * optionally calls live Action Ledger `?dryRun=true`, and signs the result with
 * an RFC 8785 canonical digest so agents can prove pre-flight verification.
 */
export async function simulateCrmAction(
  pool: Pool,
  ctx: ActorContext,
  input: SimulationInput,
  opts: { ledgerDryRun?: LedgerDryRunFn } = {},
): Promise<SimulationReport> {
  const kernel = await initKernel();
  const simulatedAt = new Date().toISOString();

  if (input.kind === 'stage_move') {
    const stageMoveRes = await withOrgReadQuery<{
      payload: {
        deal: Record<string, unknown> | null;
        stages: Array<Record<string, unknown>>;
        link_roles: string[];
      };
    }>(
      pool,
      ctx.orgId,
      `WITH d AS (
         SELECT * FROM public.crm_deals WHERE id = $1 AND archived_at IS NULL LIMIT 1
       )
       SELECT jsonb_build_object(
         'deal', (SELECT row_to_json(d) FROM d LIMIT 1),
         'stages', COALESCE((
           SELECT jsonb_agg(row_to_json(st))
           FROM (
             SELECT s.slug, s.name, s.probability_bps, s.stage_category, s.stage_gate_json
             FROM public.crm_pipeline_stages s
             JOIN public.crm_pipelines p ON p.org_id = s.org_id AND p.id = s.pipeline_id
             WHERE p.slug = (SELECT pipeline_slug FROM d LIMIT 1)
           ) st
         ), '[]'::jsonb),
         'link_roles', COALESCE((
           SELECT jsonb_agg(DISTINCT role)
           FROM public.crm_record_links
           WHERE source_object_slug = 'deal' AND source_record_id = $1 AND role IS NOT NULL
         ), '[]'::jsonb)
       ) AS payload`,
      [input.deal_id],
    );
    const sp = stageMoveRes.rows[0]?.payload;
    const deal = sp?.deal ?? null;
    if (!deal) {
      throw new CrmDomainError(404, 'RECORD_NOT_FOUND', `deal '${input.deal_id}' not found`);
    }
    const stages = sp?.stages ?? [];
    const currentStage = stages.find((s) => String(s.slug) === String(deal.stage_slug)) ?? null;
    const targetStage = stages.find((s) => String(s.slug) === input.target_stage) ?? null;
    if (!targetStage) {
      throw new CrmDomainError(
        422,
        'INVALID_STAGE',
        `Stage '${input.target_stage}' does not exist in pipeline '${String(deal.pipeline_slug)}'`,
      );
    }
    let meta = getCachedObjectMeta(ctx.orgId, 'deal');
    if (meta === undefined) {
      meta = await withOrgRead(pool, ctx.orgId, (client) => loadObjectMeta(client, 'deal', ctx.orgId));
    }
    const data = { deal, currentStage, targetStage, meta, linkRoles: sp?.link_roles ?? [] };

    const candidate: Record<string, unknown> = {
      ...data.deal,
      ...(input.patch ?? {}),
      stage_slug: input.target_stage,
    };
    const violations: GateViolation[] = [];
    const warnings: string[] = [];

    if (data.meta) {
      const reqFields = [...data.meta.customFieldsBySlug.values()]
        .filter((f) => f.isRequired)
        .map((f) => f.slug);
      if (reqFields.length > 0 || data.meta.validationRules.length > 0) {
        const objRes = kernel.evaluateStageGate(
          {
            required_fields: reqFields,
            required_link_roles: [],
            rules: data.meta.validationRules,
            requires_approval: false,
          },
          candidate,
          data.linkRoles,
        );
        violations.push(...objRes.violations);
      }
    }

    const stageGate = (data.targetStage.stage_gate_json ?? {}) as StageGateSpec;
    let requiresApproval = false;
    if (stageGate && Object.keys(stageGate).length > 0) {
      const gateRes = kernel.evaluateStageGate(
        {
          required_fields: stageGate.required_fields ?? [],
          required_link_roles: stageGate.required_link_roles ?? [],
          rules: stageGate.rules ?? [],
          requires_approval: Boolean(stageGate.requires_approval),
        },
        candidate,
        data.linkRoles,
      );
      violations.push(...gateRes.violations);
      requiresApproval = gateRes.requires_approval;
    }

    const amountBefore = Number(data.deal.amount_cents ?? 0);
    const amountAfter =
      input.patch?.amount_cents !== undefined ? Number(input.patch.amount_cents) : amountBefore;
    const probBefore = Number(data.deal.probability_bps ?? data.currentStage?.probability_bps ?? 0);
    const probAfter =
      input.patch?.probability_bps !== undefined
        ? Number(input.patch.probability_bps)
        : Number(data.targetStage.probability_bps ?? probBefore);
    const weightedBefore = Math.round((amountBefore * probBefore) / 10000);
    const weightedAfter = Math.round((amountAfter * probAfter) / 10000);

    const downstreamFlows = ['crm_deal_stage_changed'];
    if (String(data.targetStage.stage_category) === 'won') {
      downstreamFlows.push('crm_deal_won');
    }
    if (String(data.deal.stage_slug) === input.target_stage) {
      warnings.push('Deal is already in the target stage.');
    }

    let ledgerVerdict: LedgerDryRunVerdict = {
      verdict: requiresApproval ? 'require_approval' : 'auto_approve',
      reason: requiresApproval
        ? `Stage '${input.target_stage}' requires a verified Action Ledger warrant`
        : 'Stage transition does not require an approval warrant',
      source: 'local_policy',
    };

    if (requiresApproval && opts.ledgerDryRun) {
      ledgerVerdict = await opts.ledgerDryRun({
        action: 'crm.update.deal',
        target: `deal:${input.deal_id}`,
        subject: ctx.actorId,
        input: {
          deal_id: input.deal_id,
          from_stage: String(data.deal.stage_slug),
          to_stage: input.target_stage,
          patch: input.patch ?? {},
        },
        risk: 'high',
        amountCents: amountAfter,
        currency: String(data.deal.currency ?? 'USD'),
        idempotencyKey: `sim_stage_${ctx.orgId}_${input.deal_id}_${input.target_stage}`,
      });
    }

    const impact = {
      deal_id: input.deal_id,
      deal_title: String(data.deal.title ?? ''),
      from_stage: String(data.deal.stage_slug),
      to_stage: input.target_stage,
      target_stage_name: String(data.targetStage.name),
      amount_before_cents: amountBefore,
      amount_after_cents: amountAfter,
      weighted_before_cents: weightedBefore,
      weighted_after_cents: weightedAfter,
      weighted_delta_cents: weightedAfter - weightedBefore,
      currency: String(data.deal.currency ?? 'USD'),
    };
    const wouldPass = violations.length === 0 && ledgerVerdict.verdict !== 'deny';
    const digestPayload = { kind: input.kind, impact, violations, requiresApproval, ledgerVerdict };
    const simulationDigest = kernel.configDigest('archway.crm.simulation.v1', digestPayload);

    return {
      dry_run: true,
      zero_writes: true,
      kind: 'stage_move',
      would_pass: wouldPass,
      requires_approval: requiresApproval || ledgerVerdict.verdict === 'require_approval',
      violations,
      warnings,
      impact,
      downstream_flows: downstreamFlows,
      ledger_verdict: ledgerVerdict,
      simulation_digest: simulationDigest,
      simulated_at: simulatedAt,
    };
  }

  if (input.kind === 'quote_issue') {
    const overrideRecipient = (input.recipient_email ?? '').trim().toLowerCase() || null;
    const { payload: qp, suppression } = await withOrgRead(pool, ctx.orgId, async (client) => {
      const qSimRes = await client.query<{
        payload: {
          quote: Record<string, unknown> | null;
          deal: Record<string, unknown> | null;
          person: Record<string, unknown> | null;
        };
      }>(
        `WITH q AS (
           SELECT * FROM public.crm_quotes WHERE id = $1 LIMIT 1
         ),
         eff AS (
           SELECT NULLIF(lower(btrim(COALESCE($2::text, (SELECT recipient_email FROM q LIMIT 1), ''))), '') AS recipient
         )
         SELECT jsonb_build_object(
           'quote', (SELECT row_to_json(q) FROM q LIMIT 1),
           'deal', (
             SELECT row_to_json(d) FROM (
               SELECT * FROM public.crm_deals WHERE id = (SELECT deal_id FROM q LIMIT 1) LIMIT 1
             ) d
           ),
           'person', (
             SELECT row_to_json(p) FROM (
               SELECT id, primary_email_norm, consent_state
               FROM public.crm_people
               WHERE primary_email_norm = (SELECT recipient FROM eff LIMIT 1)
                 AND archived_at IS NULL
               LIMIT 1
             ) p
           )
         ) AS payload`,
        [input.quote_id, overrideRecipient],
      );
      const payload = qSimRes.rows[0]?.payload;
      const effRecipient = normalizeEmail(
        overrideRecipient ?? (payload?.quote?.recipient_email ? String(payload.quote.recipient_email) : null),
      );
      const sup = effRecipient ? await checkEmailSuppressionTx(client, effRecipient) : null;
      return { payload, suppression: sup };
    });
    const quote = qp?.quote ?? null;
    if (!quote) {
      throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', `Quote '${input.quote_id}' not found`);
    }
    const recipient = (
      input.recipient_email ??
      (quote.recipient_email ? String(quote.recipient_email) : '')
    )
      .trim()
      .toLowerCase();
    const data = { quote, deal: qp?.deal ?? null, recipient, person: qp?.person ?? null };

    const violations: GateViolation[] = [];
    const warnings: string[] = [];

    if (!data.recipient) {
      violations.push({
        code: 'missing_field',
        field: 'recipient_email',
        message: 'recipient_email is required to issue a quote via Lane 2 mail',
      });
    }
    if ((data.person && String(data.person.consent_state) === 'withdrawn') || suppression?.suppressed) {
      violations.push({
        code: 'consent_withdrawn',
        field: 'recipient_email',
        message: `Recipient '${data.recipient}' has withdrawn consent or is durably suppressed; outbound send is blocked`,
      });
    }
    const qStatus = String(data.quote.status ?? 'draft');
    if (qStatus === 'accepted' || qStatus === 'superseded') {
      violations.push({
        code: 'invalid_quote_status',
        field: 'status',
        message: `Quote is already '${qStatus}' and cannot be re-issued`,
      });
    }

    const totalCents = Number(data.quote.total_cents ?? 0);
    const dealAmountBefore = Number(data.deal?.amount_cents ?? 0);

    let ledgerVerdict: LedgerDryRunVerdict = {
      verdict: 'require_approval',
      reason: 'High-risk external quote issuance requires an Action Ledger warrant',
      source: 'local_policy',
    };
    if (opts.ledgerDryRun) {
      ledgerVerdict = await opts.ledgerDryRun({
        action: 'crm.issue_quote',
        target: `quote:${input.quote_id}`,
        subject: ctx.actorId,
        input: {
          quote_id: input.quote_id,
          deal_id: String(data.quote.deal_id),
          recipient_email: data.recipient,
          total_cents: totalCents,
          currency: String(data.quote.currency ?? 'USD'),
        },
        risk: 'high',
        amountCents: totalCents,
        currency: String(data.quote.currency ?? 'USD'),
        idempotencyKey: `sim_quote_${ctx.orgId}_${input.quote_id}`,
      });
    }

    const impact = {
      quote_id: input.quote_id,
      deal_id: String(data.quote.deal_id),
      version_num: Number(data.quote.version_num ?? 1),
      recipient_email: data.recipient || null,
      recipient_consent_state: data.person ? String(data.person.consent_state) : 'unknown',
      quote_total_cents: totalCents,
      deal_amount_before_cents: dealAmountBefore,
      deal_amount_delta_cents: totalCents - dealAmountBefore,
      currency: String(data.quote.currency ?? 'USD'),
      mail_lane: 'lane_2_transactional',
    };
    const wouldPass = violations.length === 0 && ledgerVerdict.verdict !== 'deny';
    const simulationDigest = kernel.configDigest('archway.crm.simulation.v1', {
      kind: input.kind,
      impact,
      violations,
      ledgerVerdict,
    });

    return {
      dry_run: true,
      zero_writes: true,
      kind: 'quote_issue',
      would_pass: wouldPass,
      requires_approval: ledgerVerdict.verdict === 'require_approval',
      violations,
      warnings,
      impact,
      downstream_flows: ['crm_quote_issued'],
      ledger_verdict: ledgerVerdict,
      simulation_digest: simulationDigest,
      simulated_at: simulatedAt,
    };
  }

  // kind === 'merge'
  if (input.winner_id === input.loser_id) {
    throw new CrmDomainError(422, 'INVALID_MERGE', 'winner_id and loser_id must be distinct records');
  }

  let mergeMeta = getCachedObjectMeta(ctx.orgId, input.object_slug);
  if (mergeMeta === undefined) {
    mergeMeta = await withOrgRead(pool, ctx.orgId, (client) => loadObjectMeta(client, input.object_slug, ctx.orgId));
  }
  if (!mergeMeta) {
    throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${input.object_slug}'`);
  }

  const mergeSql =
    mergeMeta.storageTable === 'crm_custom_records'
      ? `SELECT jsonb_build_object(
           'winner', (SELECT row_to_json(w) FROM (SELECT * FROM public.crm_custom_records WHERE object_id = $4 AND id = $2 AND archived_at IS NULL LIMIT 1) w),
           'loser', (SELECT row_to_json(l) FROM (SELECT * FROM public.crm_custom_records WHERE object_id = $4 AND id = $3 AND archived_at IS NULL LIMIT 1) l),
           'counts', jsonb_build_object(
             'links_count', (SELECT COUNT(*)::int FROM public.crm_record_links WHERE (source_object_slug = $1 AND source_record_id = $3) OR (target_object_slug = $1 AND target_record_id = $3)),
             'activities_count', (SELECT COUNT(*)::int FROM public.crm_activities WHERE object_slug = $1 AND record_id = $3),
             'tasks_count', (SELECT COUNT(*)::int FROM public.crm_tasks WHERE object_slug = $1 AND record_id = $3),
             'quotes_count', 0
           )
         ) AS payload`
      : `SELECT jsonb_build_object(
           'winner', (SELECT row_to_json(w) FROM (SELECT * FROM public.${mergeMeta.storageTable} WHERE id = $2 AND archived_at IS NULL LIMIT 1) w),
           'loser', (SELECT row_to_json(l) FROM (SELECT * FROM public.${mergeMeta.storageTable} WHERE id = $3 AND archived_at IS NULL LIMIT 1) l),
           'counts', jsonb_build_object(
             'links_count', (SELECT COUNT(*)::int FROM public.crm_record_links WHERE (source_object_slug = $1 AND source_record_id = $3) OR (target_object_slug = $1 AND target_record_id = $3)),
             'activities_count', (SELECT COUNT(*)::int FROM public.crm_activities WHERE object_slug = $1 AND record_id = $3),
             'tasks_count', (SELECT COUNT(*)::int FROM public.crm_tasks WHERE object_slug = $1 AND record_id = $3),
             'quotes_count', (SELECT COUNT(*)::int FROM public.crm_quotes WHERE $1 = 'deal' AND deal_id = $3)
           )
         ) AS payload`;

  const mergeRes = await withOrgReadQuery<{
    payload: {
      winner: Record<string, unknown> | null;
      loser: Record<string, unknown> | null;
      counts: { links_count: number; activities_count: number; tasks_count: number; quotes_count: number };
    };
  }>(
    pool,
    ctx.orgId,
    mergeSql,
    mergeMeta.storageTable === 'crm_custom_records'
      ? [input.object_slug, input.winner_id, input.loser_id, mergeMeta.objectId]
      : [input.object_slug, input.winner_id, input.loser_id],
  );
  const mp = mergeRes.rows[0]?.payload;
  const winner = mp?.winner ?? null;
  const loser = mp?.loser ?? null;
  if (!winner) throw new CrmDomainError(404, 'RECORD_NOT_FOUND', `winner '${input.winner_id}' not found`);
  if (!loser) throw new CrmDomainError(404, 'RECORD_NOT_FOUND', `loser '${input.loser_id}' not found`);
  const mergeData = {
    winner,
    loser,
    counts: mp?.counts ?? { links_count: 0, activities_count: 0, tasks_count: 0, quotes_count: 0 },
  };

  const labelOf = (r: Record<string, unknown>) =>
    String(
      r.name ??
        r.title ??
        (`${String(r.first_name ?? '')} ${String(r.last_name ?? '')}`.trim() || r.display_name || r.id),
    );
  const dedupeScore = kernel.scoreDedupe({
    a_name: labelOf(mergeData.winner),
    b_name: labelOf(mergeData.loser),
    a_domain: mergeData.winner.domain_norm ? String(mergeData.winner.domain_norm) : null,
    b_domain: mergeData.loser.domain_norm ? String(mergeData.loser.domain_norm) : null,
    a_email: mergeData.winner.primary_email_norm ? String(mergeData.winner.primary_email_norm) : null,
    b_email: mergeData.loser.primary_email_norm ? String(mergeData.loser.primary_email_norm) : null,
  });

  const warnings: string[] = [];
  if (dedupeScore.score_bps < 6500) {
    warnings.push(
      `Low dedupe similarity (${Math.round(dedupeScore.score_bps / 100)}%, band=${dedupeScore.match_band}). Verify these records represent the same entity before merging.`,
    );
  }

  let ledgerVerdict: LedgerDryRunVerdict = {
    verdict: 'require_approval',
    reason: 'Destructive record merge strictly requires an Action Ledger warrant',
    source: 'local_policy',
  };
  if (opts.ledgerDryRun) {
    ledgerVerdict = await opts.ledgerDryRun({
      action: 'crm.merge_records',
      target: `${input.object_slug}:${input.winner_id}`,
      subject: ctx.actorId,
      input: {
        object_slug: input.object_slug,
        winner_id: input.winner_id,
        loser_id: input.loser_id,
      },
      risk: 'high',
      idempotencyKey: `sim_merge_${ctx.orgId}_${input.winner_id}_${input.loser_id}`,
    });
  }

  const impact = {
    object_slug: input.object_slug,
    winner_id: input.winner_id,
    winner_label: labelOf(mergeData.winner),
    loser_id: input.loser_id,
    loser_label: labelOf(mergeData.loser),
    dedupe_score_bps: dedupeScore.score_bps,
    dedupe_match_band: dedupeScore.match_band,
    dedupe_reason: dedupeScore.reason,
    repointed_links: Number(mergeData.counts.links_count ?? 0),
    repointed_activities: Number(mergeData.counts.activities_count ?? 0),
    repointed_tasks: Number(mergeData.counts.tasks_count ?? 0),
    repointed_quotes: Number(mergeData.counts.quotes_count ?? 0),
    redirect_tombstone: `X-Merged-Into: ${input.winner_id}`,
  };
  const simulationDigest = kernel.configDigest('archway.crm.simulation.v1', {
    kind: input.kind,
    impact,
    ledgerVerdict,
  });

  return {
    dry_run: true,
    zero_writes: true,
    kind: 'merge',
    would_pass: ledgerVerdict.verdict !== 'deny',
    requires_approval: true,
    violations: [],
    warnings,
    impact,
    downstream_flows: ['crm_record_merged'],
    ledger_verdict: ledgerVerdict,
    simulation_digest: simulationDigest,
    simulated_at: simulatedAt,
  };
}
