import type { Pool, PoolClient } from 'pg';
import type { StageGateConfig } from '@archwayai/crm-contracts';
import { canonicalDefaultPipelineOrderSql } from './default-pipeline.js';
import { withOrgReadQuery, withOrgTx } from './pool.js';
import { CrmDomainError, type ActorContext } from './repository.js';

export interface ResolveDealStageInput {
  orgId: string;
  pipelineSlug?: string | null;
  stageInput?: string | null;
  explicitStatus?: 'open' | 'won' | 'lost' | null;
  explicitProbabilityBps?: number | null;
  /** True when the caller intentionally supplied a probability_bps value (not omitted/null/undefined). */
  hasExplicitProbability?: boolean;
  /** When true and stageInput is omitted/blank, selects the pipeline's first open stage. */
  allowDefaultStageWhenOmitted?: boolean;
  /** Fallback stage slug used ONLY when the org has zero active configured pipelines. */
  fallbackStageWhenNoPipelines?: string;
}

export interface ResolvedDealStage {
  pipelineSlug: string;
  stageSlug: string;
  stageName: string;
  stageCategory: 'open' | 'won' | 'lost';
  status: 'open' | 'won' | 'lost';
  probabilityBps: number;
  probabilitySource: 'explicit_override' | 'stage_default' | 'terminal_category';
  stageDefaultProbabilityBps: number;
  stageGate: StageGateConfig | null;
  hasConfiguredPipelines: boolean;
}

interface LoadedStageRow {
  pipeline_slug: string;
  pipeline_name: string;
  pipeline_archived_at: string | null;
  stage_slug: string | null;
  stage_name: string | null;
  stage_category: 'open' | 'won' | 'lost' | null;
  position: number | null;
  probability_bps: number | null;
  stage_gate_json: StageGateConfig | null;
}

interface LoadedPipeline {
  slug: string;
  name: string;
  archivedAt: string | null;
  stages: Array<{
    slug: string;
    name: string;
    stageCategory: 'open' | 'won' | 'lost';
    position: number;
    probabilityBps: number;
    stageGate: StageGateConfig | null;
  }>;
}

function normalizeStageToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function clampProbabilityBps(value: number): number {
  return Math.max(0, Math.min(10000, Math.round(value)));
}

function parseExplicitProbability(raw: unknown): { hasExplicit: boolean; value: number | null } {
  if (raw === undefined || raw === null || raw === '') {
    return { hasExplicit: false, value: null };
  }
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new CrmDomainError(422, 'INVALID_PROBABILITY', `Invalid probability_bps value '${String(raw)}'`);
  }
  if (num < 0 || num > 10000) {
    throw new CrmDomainError(422, 'INVALID_PROBABILITY', `probability_bps '${String(raw)}' must be between 0 and 10000`);
  }
  return { hasExplicit: true, value: clampProbabilityBps(num) };
}

export function extractExplicitDealProbability(data: Record<string, unknown>): {
  hasExplicit: boolean;
  value: number | null;
} {
  return parseExplicitProbability(data.probability_bps);
}

/**
 * Canonical deal pipeline & stage resolver shared by REST creates/updates, generic CSV imports,
 * bulk upserts, and incumbent CRM migrations.
 *
 * Guarantees:
 * - Rejects unknown `(pipeline_slug, stage_slug)` combinations at the write boundary whenever the
 *   org has configured pipelines (`422 INVALID_PIPELINE_STAGE`, `409 PIPELINE_ARCHIVED`).
 * - Matches exact stage slug, normalized slug, or case-insensitive configured stage name.
 * - Derives omitted `probability_bps` from the resolved stage's `probability_bps` (never silently
 *   defaulting to 2500 when the stage defines a different probability).
 * - Preserves explicit caller `probability_bps` overrides cleanly.
 * - Derives omitted `status` (`open` / `won` / `lost`) from the resolved stage's `stage_category`.
 */
export async function resolveCanonicalDealStageTx(
  client: PoolClient,
  input: ResolveDealStageInput,
): Promise<ResolvedDealStage> {
  const res = await client.query<LoadedStageRow>(
    `SELECT p.slug AS pipeline_slug,
            p.name AS pipeline_name,
            p.archived_at::text AS pipeline_archived_at,
            s.slug AS stage_slug,
            s.name AS stage_name,
            s.stage_category,
            s.position,
            s.probability_bps,
            s.stage_gate_json
     FROM public.crm_pipelines p
     LEFT JOIN public.crm_pipeline_stages s
       ON s.org_id = p.org_id AND s.pipeline_id = p.id
     ORDER BY ${canonicalDefaultPipelineOrderSql('p')}, s.position ASC, s.slug ASC`,
  );

  const bySlug = new Map<string, LoadedPipeline>();
  const activePipelines: LoadedPipeline[] = [];
  const allPipelines: LoadedPipeline[] = [];

  for (const row of res.rows) {
    let pip = bySlug.get(row.pipeline_slug);
    if (!pip) {
      pip = {
        slug: row.pipeline_slug,
        name: row.pipeline_name,
        archivedAt: row.pipeline_archived_at,
        stages: [],
      };
      bySlug.set(row.pipeline_slug, pip);
      allPipelines.push(pip);
      if (!row.pipeline_archived_at) {
        activePipelines.push(pip);
      }
    }
    if (row.stage_slug !== null) {
      const cat =
        row.stage_category === 'won' || row.stage_category === 'lost' ? row.stage_category : 'open';
      pip.stages.push({
        slug: row.stage_slug,
        name: row.stage_name ?? row.stage_slug,
        stageCategory: cat,
        position: row.position ?? pip.stages.length,
        probabilityBps:
          row.probability_bps !== null && row.probability_bps !== undefined
            ? clampProbabilityBps(Number(row.probability_bps))
            : cat === 'won'
              ? 10000
              : cat === 'lost'
                ? 0
                : 2500,
        stageGate: row.stage_gate_json ?? null,
      });
    }
  }

  const rawPipeline = typeof input.pipelineSlug === 'string' ? input.pipelineSlug.trim() : '';
  const rawStage = typeof input.stageInput === 'string' ? input.stageInput.trim() : '';

  // Check if caller explicitly targeted an archived pipeline (even if no active pipelines remain)
  if (rawPipeline) {
    const rawPipelineLower = rawPipeline.toLowerCase();
    const rawPipelineNorm = normalizeStageToken(rawPipeline);
    const archivedMatch = allPipelines.find(
      (p) =>
        p.archivedAt !== null &&
        (p.slug === rawPipeline ||
          p.slug.toLowerCase() === rawPipelineLower ||
          p.slug.toLowerCase() === rawPipelineNorm ||
          p.name.trim().toLowerCase() === rawPipelineLower),
    );
    if (archivedMatch) {
      throw new CrmDomainError(
        409,
        'PIPELINE_ARCHIVED',
        `Cannot place deal into archived pipeline '${archivedMatch.slug}'`,
      );
    }
  }

  // Orgs with zero configured active pipelines (minimal unit-test fixtures without config packs)
  if (activePipelines.length === 0) {
    const fallbackPipeline = rawPipeline ? normalizeStageToken(rawPipeline) || 'sales' : 'sales';
    const fallbackStage = rawStage
      ? normalizeStageToken(rawStage) || input.fallbackStageWhenNoPipelines || 'qualification'
      : input.fallbackStageWhenNoPipelines || 'qualification';
    const derivedCat: 'open' | 'won' | 'lost' =
      fallbackStage === 'closed_won' ? 'won' : fallbackStage === 'closed_lost' ? 'lost' : 'open';
    const status = input.explicitStatus ?? derivedCat;
    const defaultProb = status === 'won' ? 10000 : status === 'lost' ? 0 : 2500;
    const probabilityBps =
      input.hasExplicitProbability && typeof input.explicitProbabilityBps === 'number'
        ? clampProbabilityBps(input.explicitProbabilityBps)
        : defaultProb;
    return {
      pipelineSlug: fallbackPipeline,
      stageSlug: fallbackStage,
      stageName: fallbackStage,
      stageCategory: derivedCat,
      status,
      probabilityBps,
      probabilitySource: input.hasExplicitProbability
        ? 'explicit_override'
        : status === 'open'
          ? 'stage_default'
          : 'terminal_category',
      stageDefaultProbabilityBps: defaultProb,
      stageGate: null,
      hasConfiguredPipelines: false,
    };
  }

  // Resolve target active pipeline
  let chosenPipeline: LoadedPipeline | undefined;
  if (rawPipeline) {
    const rawPipelineLower = rawPipeline.toLowerCase();
    const rawPipelineNorm = normalizeStageToken(rawPipeline);
    chosenPipeline = activePipelines.find(
      (p) =>
        p.slug === rawPipeline ||
        p.slug.toLowerCase() === rawPipelineLower ||
        p.slug.toLowerCase() === rawPipelineNorm ||
        p.name.trim().toLowerCase() === rawPipelineLower,
    );
    if (!chosenPipeline) {
      throw new CrmDomainError(
        422,
        'INVALID_PIPELINE_STAGE',
        `Unknown active pipeline '${rawPipeline}'`,
        {
          pipeline_slug: rawPipeline,
          valid_pipelines: activePipelines.map((p) => p.slug),
        },
      );
    }
  } else {
    chosenPipeline = activePipelines[0]!;
  }

  if (chosenPipeline.stages.length === 0) {
    throw new CrmDomainError(
      422,
      'INVALID_PIPELINE_STAGE',
      `Pipeline '${chosenPipeline.slug}' has no configured stages`,
      { pipeline_slug: chosenPipeline.slug, valid_stages: [] },
    );
  }

  // Resolve stage within chosenPipeline
  let chosenStage: LoadedPipeline['stages'][number] | undefined;
  if (!rawStage) {
    if (input.allowDefaultStageWhenOmitted !== false) {
      chosenStage =
        chosenPipeline.stages.find((s) => s.stageCategory === 'open') ?? chosenPipeline.stages[0]!;
    } else {
      throw new CrmDomainError(
        422,
        'INVALID_PIPELINE_STAGE',
        `Deal stage is required for pipeline '${chosenPipeline.slug}'`,
        {
          pipeline_slug: chosenPipeline.slug,
          valid_stages: chosenPipeline.stages.map((s) => s.slug),
        },
      );
    }
  } else {
    const rawLower = rawStage.toLowerCase();
    const rawNorm = normalizeStageToken(rawStage);
    chosenStage = chosenPipeline.stages.find(
      (s) =>
        s.slug === rawStage ||
        s.slug.toLowerCase() === rawLower ||
        (rawNorm !== '' && s.slug.toLowerCase() === rawNorm) ||
        s.name.trim().toLowerCase() === rawLower,
    );
    if (!chosenStage) {
      throw new CrmDomainError(
        422,
        'INVALID_PIPELINE_STAGE',
        `Stage '${rawStage}' does not exist in pipeline '${chosenPipeline.slug}'`,
        {
          pipeline_slug: chosenPipeline.slug,
          stage_slug: rawStage,
          valid_stages: chosenPipeline.stages.map((s) => s.slug),
        },
      );
    }
  }

  const status: 'open' | 'won' | 'lost' = input.explicitStatus ?? chosenStage.stageCategory;
  let probabilityBps: number;
  let probabilitySource: ResolvedDealStage['probabilitySource'];

  if (input.hasExplicitProbability && typeof input.explicitProbabilityBps === 'number') {
    probabilityBps = clampProbabilityBps(input.explicitProbabilityBps);
    probabilitySource = 'explicit_override';
  } else if (status === 'won') {
    probabilityBps = 10000;
    probabilitySource = 'terminal_category';
  } else if (status === 'lost') {
    probabilityBps = 0;
    probabilitySource = 'terminal_category';
  } else {
    probabilityBps = chosenStage.probabilityBps;
    probabilitySource = 'stage_default';
  }

  return {
    pipelineSlug: chosenPipeline.slug,
    stageSlug: chosenStage.slug,
    stageName: chosenStage.name,
    stageCategory: chosenStage.stageCategory,
    status,
    probabilityBps,
    probabilitySource,
    stageDefaultProbabilityBps: chosenStage.probabilityBps,
    stageGate: chosenStage.stageGate,
    hasConfiguredPipelines: true,
  };
}

export interface OrphanedDealDiagnostic {
  deal_id: string;
  title: string;
  pipeline_slug: string;
  stage_slug: string;
  status: string;
  amount_cents: number;
  currency: string;
  probability_bps: number;
}

export interface DealProbabilityMismatchDiagnostic {
  deal_id: string;
  title: string;
  pipeline_slug: string;
  stage_slug: string;
  status: string;
  amount_cents: number;
  currency: string;
  current_probability_bps: number;
  expected_stage_probability_bps: number;
  is_legacy_default_2500: boolean;
}

export interface DealStatusMismatchDiagnostic {
  deal_id: string;
  title: string;
  pipeline_slug: string;
  stage_slug: string;
  current_status: string;
  expected_stage_category: 'open' | 'won' | 'lost';
}

export interface DealIntegrityReport {
  org_id: string;
  orphaned_deals: OrphanedDealDiagnostic[];
  probability_mismatches: DealProbabilityMismatchDiagnostic[];
  status_mismatches: DealStatusMismatchDiagnostic[];
  summary: {
    orphaned_count: number;
    probability_mismatch_count: number;
    legacy_default_2500_count: number;
    status_mismatch_count: number;
  };
}

export async function inspectDealIntegrityTx(
  client: PoolClient,
  orgId: string,
): Promise<DealIntegrityReport> {
  const res = await client.query<{
    id: string;
    title: string;
    pipeline_slug: string;
    stage_slug: string;
    status: string;
    amount_cents: string;
    currency: string;
    probability_bps: number;
    matched_stage_slug: string | null;
    expected_probability_bps: number | null;
    expected_stage_category: 'open' | 'won' | 'lost' | null;
  }>(
    `SELECT d.id,
            d.title,
            d.pipeline_slug,
            d.stage_slug,
            d.status,
            d.amount_cents::text,
            d.currency,
            d.probability_bps,
            s.slug AS matched_stage_slug,
            s.probability_bps AS expected_probability_bps,
            s.stage_category AS expected_stage_category
     FROM public.crm_deals d
     LEFT JOIN public.crm_pipelines p
       ON p.org_id = d.org_id
      AND p.slug = d.pipeline_slug
      AND p.archived_at IS NULL
     LEFT JOIN public.crm_pipeline_stages s
       ON s.org_id = p.org_id
      AND s.pipeline_id = p.id
      AND s.slug = d.stage_slug
     WHERE d.archived_at IS NULL
     ORDER BY d.created_at ASC, d.id ASC`,
  );

  const orphaned_deals: OrphanedDealDiagnostic[] = [];
  const probability_mismatches: DealProbabilityMismatchDiagnostic[] = [];
  const status_mismatches: DealStatusMismatchDiagnostic[] = [];

  for (const row of res.rows) {
    const amount = Number(row.amount_cents);
    const currentProb = Number(row.probability_bps);
    if (row.matched_stage_slug === null) {
      orphaned_deals.push({
        deal_id: row.id,
        title: row.title,
        pipeline_slug: row.pipeline_slug,
        stage_slug: row.stage_slug,
        status: row.status,
        amount_cents: amount,
        currency: row.currency,
        probability_bps: currentProb,
      });
      continue;
    }

    const expectedCat = row.expected_stage_category ?? 'open';
    const expectedProb =
      expectedCat === 'won'
        ? 10000
        : expectedCat === 'lost'
          ? 0
          : Number(row.expected_probability_bps ?? 0);

    if (row.status !== expectedCat) {
      status_mismatches.push({
        deal_id: row.id,
        title: row.title,
        pipeline_slug: row.pipeline_slug,
        stage_slug: row.stage_slug,
        current_status: row.status,
        expected_stage_category: expectedCat,
      });
    }

    if (currentProb !== expectedProb) {
      probability_mismatches.push({
        deal_id: row.id,
        title: row.title,
        pipeline_slug: row.pipeline_slug,
        stage_slug: row.stage_slug,
        status: row.status,
        amount_cents: amount,
        currency: row.currency,
        current_probability_bps: currentProb,
        expected_stage_probability_bps: expectedProb,
        is_legacy_default_2500: currentProb === 2500 && expectedProb !== 2500,
      });
    }
  }

  return {
    org_id: orgId,
    orphaned_deals,
    probability_mismatches,
    status_mismatches,
    summary: {
      orphaned_count: orphaned_deals.length,
      probability_mismatch_count: probability_mismatches.length,
      legacy_default_2500_count: probability_mismatches.filter((m) => m.is_legacy_default_2500).length,
      status_mismatch_count: status_mismatches.length,
    },
  };
}

export async function inspectDealIntegrity(
  pool: Pool,
  orgId: string,
): Promise<DealIntegrityReport> {
  return withOrgReadQuery(pool, orgId, 'SELECT 1').then(() =>
    withOrgTx(pool, orgId, (client) => inspectDealIntegrityTx(client, orgId)),
  );
}

export interface RepairDealIntegrityOptions {
  dryRun?: boolean;
  /** Repair open deals whose probability_bps diverges from their configured stage probability. */
  repairProbabilityMismatches?: boolean;
  /** When true (default), only repairs legacy default probability_bps = 2500 mismatches to avoid overwriting intentional overrides. */
  onlyLegacyDefault2500?: boolean;
  /** Repair deals whose status disagrees with their configured stage_category. */
  repairStatusMismatches?: boolean;
  /** Explicitly chosen valid (pipelineSlug, stageSlug) to relocate orphaned deals onto the board. */
  orphanTarget?: { pipelineSlug: string; stageSlug: string };
}

export interface RepairDealIntegrityResult {
  dry_run: boolean;
  before: DealIntegrityReport;
  repaired_orphans: number;
  repaired_probabilities: number;
  repaired_statuses: number;
  after?: DealIntegrityReport;
}

export async function repairDealIntegrity(
  pool: Pool,
  ctx: ActorContext,
  opts: RepairDealIntegrityOptions = {},
): Promise<RepairDealIntegrityResult> {
  const dryRun = Boolean(opts.dryRun);
  const onlyLegacy2500 = opts.onlyLegacyDefault2500 !== false;

  return withOrgTx(pool, ctx.orgId, async (client) => {
    const before = await inspectDealIntegrityTx(client, ctx.orgId);

    const probTargets = opts.repairProbabilityMismatches
      ? before.probability_mismatches.filter((m) => (!onlyLegacy2500 ? true : m.is_legacy_default_2500))
      : [];
    const statusTargets = opts.repairStatusMismatches ? before.status_mismatches : [];
    const orphanTargets = opts.orphanTarget ? before.orphaned_deals : [];

    let resolvedOrphanTarget: ResolvedDealStage | null = null;
    if (opts.orphanTarget) {
      resolvedOrphanTarget = await resolveCanonicalDealStageTx(client, {
        orgId: ctx.orgId,
        pipelineSlug: opts.orphanTarget.pipelineSlug,
        stageInput: opts.orphanTarget.stageSlug,
        allowDefaultStageWhenOmitted: false,
      });
    }

    if (dryRun) {
      return {
        dry_run: true,
        before,
        repaired_orphans: orphanTargets.length,
        repaired_probabilities: probTargets.length,
        repaired_statuses: statusTargets.length,
      };
    }

    let repairedOrphans = 0;
    let repairedProbabilities = 0;
    let repairedStatuses = 0;

    if (orphanTargets.length > 0 && resolvedOrphanTarget) {
      const ids = orphanTargets.map((d) => d.deal_id);
      const upd = await client.query(
        `UPDATE public.crm_deals
         SET pipeline_slug = $2,
             stage_slug = $3,
             status = $4,
             probability_bps = $5,
             stage_entered_at = now(),
             updated_at = now()
         WHERE id = ANY($1::uuid[]) AND archived_at IS NULL`,
        [
          ids,
          resolvedOrphanTarget.pipelineSlug,
          resolvedOrphanTarget.stageSlug,
          resolvedOrphanTarget.status,
          resolvedOrphanTarget.probabilityBps,
        ],
      );
      repairedOrphans = upd.rowCount ?? 0;

      await client.query(
        `INSERT INTO public.crm_audit_events
           (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
         SELECT $1, 'deal', u.id, 'deal.integrity_repaired', $4, $5, $6, u.changes
         FROM unnest($2::uuid[], $3::jsonb[]) AS u(id, changes)`,
        [
          ctx.orgId,
          ids,
          orphanTargets.map((d) =>
            JSON.stringify({
              repair: 'orphan_relocated',
              pipeline_slug: { before: d.pipeline_slug, after: resolvedOrphanTarget!.pipelineSlug },
              stage_slug: { before: d.stage_slug, after: resolvedOrphanTarget!.stageSlug },
              probability_bps: { before: d.probability_bps, after: resolvedOrphanTarget!.probabilityBps },
            }),
          ),
          ctx.sourceKind,
          ctx.actorKind,
          ctx.actorId,
        ],
      );
    }

    if (probTargets.length > 0) {
      const ids = probTargets.map((m) => m.deal_id);
      const probs = probTargets.map((m) => m.expected_stage_probability_bps);
      const upd = await client.query(
        `UPDATE public.crm_deals d
         SET probability_bps = u.prob, updated_at = now()
         FROM unnest($1::uuid[], $2::smallint[]) AS u(id, prob)
         WHERE d.id = u.id AND d.archived_at IS NULL`,
        [ids, probs],
      );
      repairedProbabilities = upd.rowCount ?? 0;

      await client.query(
        `INSERT INTO public.crm_audit_events
           (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
         SELECT $1, 'deal', u.id, 'deal.integrity_repaired', $4, $5, $6, u.changes
         FROM unnest($2::uuid[], $3::jsonb[]) AS u(id, changes)`,
        [
          ctx.orgId,
          ids,
          probTargets.map((m) =>
            JSON.stringify({
              repair: 'stage_probability_sync',
              probability_bps: { before: m.current_probability_bps, after: m.expected_stage_probability_bps },
            }),
          ),
          ctx.sourceKind,
          ctx.actorKind,
          ctx.actorId,
        ],
      );
    }

    if (statusTargets.length > 0) {
      const ids = statusTargets.map((s) => s.deal_id);
      const statuses = statusTargets.map((s) => s.expected_stage_category);
      const upd = await client.query(
        `UPDATE public.crm_deals d
         SET status = u.status, updated_at = now()
         FROM unnest($1::uuid[], $2::text[]) AS u(id, status)
         WHERE d.id = u.id AND d.archived_at IS NULL`,
        [ids, statuses],
      );
      repairedStatuses = upd.rowCount ?? 0;

      await client.query(
        `INSERT INTO public.crm_audit_events
           (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
         SELECT $1, 'deal', u.id, 'deal.integrity_repaired', $4, $5, $6, u.changes
         FROM unnest($2::uuid[], $3::jsonb[]) AS u(id, changes)`,
        [
          ctx.orgId,
          ids,
          statusTargets.map((s) =>
            JSON.stringify({
              repair: 'stage_status_sync',
              status: { before: s.current_status, after: s.expected_stage_category },
            }),
          ),
          ctx.sourceKind,
          ctx.actorKind,
          ctx.actorId,
        ],
      );
    }

    const after = await inspectDealIntegrityTx(client, ctx.orgId);
    return {
      dry_run: false,
      before,
      repaired_orphans: repairedOrphans,
      repaired_probabilities: repairedProbabilities,
      repaired_statuses: repairedStatuses,
      after,
    };
  });
}
