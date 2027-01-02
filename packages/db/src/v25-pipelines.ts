import type { Pool, PoolClient } from 'pg';
import {
  detectStageGateWeakening,
  stageGateSchema,
  type CreatePipelineRequest,
  type CreatePipelineStageRequest,
  type DeletePipelineRequest,
  type DeletePipelineStageRequest,
  type PipelineStageInput,
  type ReplacePipelineStagesRequest,
  type StageGateConfig,
  type StageGateWeakeningReport,
  type UpdatePipelineRequest,
  type UpdatePipelineStageRequest,
} from '@archwayai/crm-contracts';
import { initKernel, type GateViolation, type StageGateSpec } from '@archwayai/crm-kernel-wasm';
import { CANONICAL_DEFAULT_PIPELINE_ORDER_SQL } from './default-pipeline.js';
import { deriveCanonicalForecastCategory } from './deal-stage.js';
import { withOrgReadQuery, withOrgTx } from './pool.js';
import { CrmDomainError, type ActorContext, type BeforeRecordCommit, type CrmRepository } from './repository.js';

const ORG_LEVEL_AUDIT_ID = '00000000-0000-0000-0000-000000000000';

export type DealPipelineTransfer = {
  deal: Record<string, unknown>;
  from_pipeline_slug: string;
  from_stage_slug: string;
  to_pipeline_slug: string;
  to_stage_slug: string;
};

export interface PipelineStageRecord {
  id: string;
  pipeline_id: string;
  slug: string;
  name: string;
  position: number;
  probability_bps: number;
  stage_category: 'open' | 'won' | 'lost';
  rotting_days: number | null;
  stage_gate_json: StageGateConfig;
  deal_count: number;
  open_deal_count: number;
  created_at: string;
}

export interface PipelineRecord {
  id: string;
  org_id: string;
  slug: string;
  name: string;
  description: string | null;
  currency: string;
  display_order: number;
  is_default: boolean;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
  deal_count: number;
  open_deal_count: number;
  stages: PipelineStageRecord[];
}

export interface PipelineImpactPreview {
  dry_run: true;
  pipeline_slug: string;
  mode: 'archive' | 'delete';
  affected_deals: number;
  open_deals: number;
  active_pipelines_remaining: number;
  migrate_to_pipeline_slug: string | null;
  migrate_to_stage_slug: string | null;
}

export interface StageDeleteImpactPreview {
  dry_run: true;
  pipeline_slug: string;
  stage_slug: string;
  affected_deals: number;
  open_deals: number;
  migrate_to_stage_slug: string | null;
}

export interface ReplaceStagesImpactPreview {
  dry_run: true;
  pipeline_slug: string;
  removed_stages: Array<{ stage_slug: string; deal_count: number; migrate_to_stage_slug: string | null }>;
  weakened_stages: Array<{ stage_slug: string; reasons: string[] }>;
  total_deals_to_migrate: number;
}

function normalizeStageGate(raw: unknown): StageGateConfig {
  const parsed = stageGateSchema.safeParse(raw && typeof raw === 'object' ? raw : {});
  if (parsed.success) return parsed.data;
  return { required_fields: [], required_link_roles: [], rules: [], requires_approval: false };
}

function hydrateStage(raw: Record<string, unknown>): PipelineStageRecord {
  return {
    id: String(raw.id),
    pipeline_id: String(raw.pipeline_id),
    slug: String(raw.slug),
    name: String(raw.name),
    position: Number(raw.position ?? 0),
    probability_bps: Number(raw.probability_bps ?? 0),
    stage_category: (raw.stage_category === 'won' || raw.stage_category === 'lost' ? raw.stage_category : 'open'),
    rotting_days: raw.rotting_days == null ? null : Number(raw.rotting_days),
    stage_gate_json: normalizeStageGate(raw.stage_gate_json),
    deal_count: Number(raw.deal_count ?? 0),
    open_deal_count: Number(raw.open_deal_count ?? 0),
    created_at: String(raw.created_at ?? ''),
  };
}

function hydratePipeline(raw: Record<string, unknown>): PipelineRecord {
  const stagesRaw = Array.isArray(raw.stages) ? (raw.stages as Array<Record<string, unknown>>) : [];
  return {
    id: String(raw.id),
    org_id: String(raw.org_id ?? ''),
    slug: String(raw.slug),
    name: String(raw.name),
    description: raw.description == null ? null : String(raw.description),
    currency: String(raw.currency ?? 'USD'),
    display_order: Number(raw.display_order ?? 0),
    is_default: Boolean(raw.is_default),
    archived_at: raw.archived_at == null ? null : String(raw.archived_at),
    created_at: String(raw.created_at ?? ''),
    updated_at: String(raw.updated_at ?? ''),
    deal_count: Number(raw.deal_count ?? 0),
    open_deal_count: Number(raw.open_deal_count ?? 0),
    stages: stagesRaw.map(hydrateStage),
  };
}

async function writeAudit(
  client: PoolClient,
  ctx: ActorContext,
  action: string,
  recordId: string,
  diff: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `INSERT INTO public.crm_audit_events (org_id, source_kind, actor_kind, actor_id, action, object_slug, record_id, field_changes_json)
     VALUES ($1, $2, $3, $4, $5, 'pipeline', $6::uuid, $7::jsonb)`,
    [ctx.orgId, ctx.sourceKind ?? 'api', ctx.actorKind, ctx.actorId, action, recordId, JSON.stringify(diff)],
  );
}

async function loadPipelineTx(client: PoolClient, slug: string): Promise<PipelineRecord | null> {
  const res = await client.query<{ payload: Record<string, unknown> | null }>(
    `WITH target AS (
       SELECT * FROM public.crm_pipelines WHERE slug = $1 LIMIT 1
     ),
     stage_deals AS (
       SELECT stage_slug,
              COUNT(*)::int AS deal_count,
              COUNT(*) FILTER (WHERE status = 'open')::int AS open_deal_count
       FROM public.crm_deals
       WHERE pipeline_slug = $1 AND archived_at IS NULL
       GROUP BY stage_slug
     )
     SELECT CASE WHEN EXISTS (SELECT 1 FROM target) THEN (
       SELECT jsonb_build_object(
         'id', p.id, 'org_id', p.org_id, 'slug', p.slug, 'name', p.name,
         'description', p.description, 'currency', p.currency, 'display_order', p.display_order,
         'is_default', p.is_default, 'archived_at', p.archived_at,
         'created_at', p.created_at, 'updated_at', p.updated_at,
         'deal_count', COALESCE((SELECT SUM(deal_count)::int FROM stage_deals), 0),
         'open_deal_count', COALESCE((SELECT SUM(open_deal_count)::int FROM stage_deals), 0),
         'stages', COALESCE((
           SELECT jsonb_agg(
             jsonb_build_object(
               'id', s.id, 'pipeline_id', s.pipeline_id, 'slug', s.slug, 'name', s.name,
               'position', s.position, 'probability_bps', s.probability_bps,
               'stage_category', s.stage_category, 'rotting_days', s.rotting_days,
               'stage_gate_json', s.stage_gate_json, 'created_at', s.created_at,
               'deal_count', COALESCE(sd.deal_count, 0),
               'open_deal_count', COALESCE(sd.open_deal_count, 0)
             ) ORDER BY s.position ASC, s.slug ASC
           )
           FROM public.crm_pipeline_stages s
           LEFT JOIN stage_deals sd ON sd.stage_slug = s.slug
           WHERE s.org_id = p.org_id AND s.pipeline_id = p.id
         ), '[]'::jsonb)
       )
       FROM target p
     ) ELSE NULL END AS payload`,
    [slug],
  );
  const raw = res.rows[0]?.payload;
  return raw ? hydratePipeline(raw) : null;
}

async function normalizeStagePositionsTx(client: PoolClient, pipelineId: string): Promise<void> {
  await client.query(
    `WITH ordered AS (
       SELECT id, (ROW_NUMBER() OVER (ORDER BY position ASC, created_at ASC, slug ASC) - 1)::int AS new_pos
       FROM public.crm_pipeline_stages
       WHERE pipeline_id = $1::uuid
     )
     UPDATE public.crm_pipeline_stages s
     SET position = o.new_pos
     FROM ordered o
     WHERE s.id = o.id AND s.position <> o.new_pos`,
    [pipelineId],
  );
}

export class CrmPipelineAdminRepository {
  readonly pool: Pool;
  private readonly core: CrmRepository;

  constructor(pool: Pool, core: CrmRepository) {
    this.pool = pool;
    this.core = core;
  }

  async listPipelines(
    ctx: ActorContext,
    opts: { includeArchived?: boolean } = {},
  ): Promise<PipelineRecord[]> {
    const res = await withOrgReadQuery<{ pipelines: Array<Record<string, unknown>> }>(
      this.pool,
      ctx.orgId,
      `WITH stage_deals AS (
         SELECT pipeline_slug, stage_slug,
                COUNT(*)::int AS deal_count,
                COUNT(*) FILTER (WHERE status = 'open')::int AS open_deal_count
         FROM public.crm_deals
         WHERE archived_at IS NULL
         GROUP BY pipeline_slug, stage_slug
       ),
       pip_deals AS (
         SELECT pipeline_slug,
                SUM(deal_count)::int AS deal_count,
                SUM(open_deal_count)::int AS open_deal_count
         FROM stage_deals
         GROUP BY pipeline_slug
       )
       SELECT COALESCE(jsonb_agg(
         jsonb_build_object(
           'id', p.id, 'org_id', p.org_id, 'slug', p.slug, 'name', p.name,
           'description', p.description, 'currency', p.currency, 'display_order', p.display_order,
           'is_default', p.is_default, 'archived_at', p.archived_at,
           'created_at', p.created_at, 'updated_at', p.updated_at,
           'deal_count', COALESCE(pd.deal_count, 0),
           'open_deal_count', COALESCE(pd.open_deal_count, 0),
           'stages', COALESCE((
             SELECT jsonb_agg(
               jsonb_build_object(
                 'id', s.id, 'pipeline_id', s.pipeline_id, 'slug', s.slug, 'name', s.name,
                 'position', s.position, 'probability_bps', s.probability_bps,
                 'stage_category', s.stage_category, 'rotting_days', s.rotting_days,
                 'stage_gate_json', s.stage_gate_json, 'created_at', s.created_at,
                 'deal_count', COALESCE(sd.deal_count, 0),
                 'open_deal_count', COALESCE(sd.open_deal_count, 0)
               ) ORDER BY s.position ASC, s.slug ASC
             )
             FROM public.crm_pipeline_stages s
             LEFT JOIN stage_deals sd ON sd.pipeline_slug = p.slug AND sd.stage_slug = s.slug
             WHERE s.org_id = p.org_id AND s.pipeline_id = p.id
           ), '[]'::jsonb)
         ) ORDER BY p.archived_at NULLS FIRST, p.display_order ASC, p.is_default DESC, p.slug ASC
       ), '[]'::jsonb) AS pipelines
       FROM public.crm_pipelines p
       LEFT JOIN pip_deals pd ON pd.pipeline_slug = p.slug
       WHERE ($1::boolean = true OR p.archived_at IS NULL)`,
      [Boolean(opts.includeArchived)],
    );
    return (res.rows[0]?.pipelines ?? []).map(hydratePipeline);
  }

  async getPipeline(ctx: ActorContext, slug: string): Promise<PipelineRecord> {
    const res = await withOrgReadQuery<{ payload: Record<string, unknown> | null }>(
      this.pool,
      ctx.orgId,
      `WITH target AS (
         SELECT * FROM public.crm_pipelines WHERE slug = $1 LIMIT 1
       ),
       stage_deals AS (
         SELECT stage_slug,
                COUNT(*)::int AS deal_count,
                COUNT(*) FILTER (WHERE status = 'open')::int AS open_deal_count
         FROM public.crm_deals
         WHERE pipeline_slug = $1 AND archived_at IS NULL
         GROUP BY stage_slug
       )
       SELECT CASE WHEN EXISTS (SELECT 1 FROM target) THEN (
         SELECT jsonb_build_object(
           'id', p.id, 'org_id', p.org_id, 'slug', p.slug, 'name', p.name,
           'description', p.description, 'currency', p.currency, 'display_order', p.display_order,
           'is_default', p.is_default, 'archived_at', p.archived_at,
           'created_at', p.created_at, 'updated_at', p.updated_at,
           'deal_count', COALESCE((SELECT SUM(deal_count)::int FROM stage_deals), 0),
           'open_deal_count', COALESCE((SELECT SUM(open_deal_count)::int FROM stage_deals), 0),
           'stages', COALESCE((
             SELECT jsonb_agg(
               jsonb_build_object(
                 'id', s.id, 'pipeline_id', s.pipeline_id, 'slug', s.slug, 'name', s.name,
                 'position', s.position, 'probability_bps', s.probability_bps,
                 'stage_category', s.stage_category, 'rotting_days', s.rotting_days,
                 'stage_gate_json', s.stage_gate_json, 'created_at', s.created_at,
                 'deal_count', COALESCE(sd.deal_count, 0),
                 'open_deal_count', COALESCE(sd.open_deal_count, 0)
               ) ORDER BY s.position ASC, s.slug ASC
             )
             FROM public.crm_pipeline_stages s
             LEFT JOIN stage_deals sd ON sd.stage_slug = s.slug
             WHERE s.org_id = p.org_id AND s.pipeline_id = p.id
           ), '[]'::jsonb)
         )
         FROM target p
       ) ELSE NULL END AS payload`,
      [slug],
    );
    const raw = res.rows[0]?.payload;
    if (!raw) {
      throw new CrmDomainError(404, 'PIPELINE_NOT_FOUND', `Pipeline '${slug}' not found`);
    }
    return hydratePipeline(raw);
  }

  async createPipeline(ctx: ActorContext, input: CreatePipelineRequest): Promise<PipelineRecord> {
    // Serialize per-org pipeline writes so concurrent requests cannot violate default or active-pipeline invariants
    const created = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      await client.query(`SELECT id FROM public.crm_pipelines FOR UPDATE`);
      const existing = await client.query<{ id: string }>(
        `SELECT id FROM public.crm_pipelines WHERE slug = $1 LIMIT 1`,
        [input.slug],
      );
      if (existing.rows.length > 0) {
        throw new CrmDomainError(409, 'PIPELINE_ALREADY_EXISTS', `Pipeline '${input.slug}' already exists`);
      }

      const activeCountRes = await client.query<{ cnt: number; max_order: number }>(
        `SELECT COUNT(*) FILTER (WHERE archived_at IS NULL)::int AS cnt,
                COALESCE(MAX(display_order), -1)::int AS max_order
         FROM public.crm_pipelines`,
      );
      const isFirstActive = (activeCountRes.rows[0]?.cnt ?? 0) === 0;
      const makeDefault = input.is_default || isFirstActive;
      const displayOrder = input.display_order ?? (activeCountRes.rows[0]?.max_order ?? -1) + 1;

      if (makeDefault) {
        await client.query(`UPDATE public.crm_pipelines SET is_default = false WHERE is_default = true`);
      }

      const pipRes = await client.query<{ id: string }>(
        `INSERT INTO public.crm_pipelines (org_id, slug, name, description, currency, display_order, is_default)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id`,
        [
          ctx.orgId,
          input.slug,
          input.name,
          input.description ?? null,
          input.currency ?? 'USD',
          displayOrder,
          makeDefault,
        ],
      );
      const pipelineId = pipRes.rows[0]!.id;

      if (input.stages.length > 0) {
        await client.query(
          `INSERT INTO public.crm_pipeline_stages
            (org_id, pipeline_id, slug, name, position, probability_bps, stage_category, rotting_days, stage_gate_json)
           SELECT $1, $2::uuid, u.slug, u.name, u.position, u.probability_bps, u.stage_category, u.rotting_days, u.stage_gate_json
           FROM unnest(
             $3::text[], $4::text[], $5::int[], $6::smallint[], $7::text[], $8::int[], $9::jsonb[]
           ) AS u(slug, name, position, probability_bps, stage_category, rotting_days, stage_gate_json)`,
          [
            ctx.orgId,
            pipelineId,
            input.stages.map((st) => st.slug),
            input.stages.map((st) => st.name),
            input.stages.map((st, i) => st.position ?? i),
            input.stages.map((st) => st.probability_bps),
            input.stages.map((st) => st.stage_category),
            input.stages.map((st) => st.rotting_days ?? null),
            input.stages.map((st) => JSON.stringify(st.stage_gate ?? {})),
          ],
        );
      }
      await normalizeStagePositionsTx(client, pipelineId);
      await writeAudit(client, ctx, 'pipeline.create', pipelineId, {
        slug: input.slug,
        name: input.name,
        currency: input.currency ?? 'USD',
        is_default: makeDefault,
        stage_count: input.stages.length,
      });

      return (await loadPipelineTx(client, input.slug))!;
    });

    this.core.invalidateOrgCache(ctx.orgId);
    return created;
  }

  async updatePipeline(
    ctx: ActorContext,
    slug: string,
    patch: UpdatePipelineRequest,
  ): Promise<PipelineRecord> {
    const updated = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      await client.query(`SELECT id FROM public.crm_pipelines FOR UPDATE`);
      const before = await loadPipelineTx(client, slug);
      if (!before) {
        throw new CrmDomainError(404, 'PIPELINE_NOT_FOUND', `Pipeline '${slug}' not found`);
      }

      if (patch.is_default === true) {
        if (before.archived_at && !patch.unarchive) {
          throw new CrmDomainError(409, 'PIPELINE_ARCHIVED', `Cannot set archived pipeline '${slug}' as default without unarchiving`);
        }
        await client.query(`UPDATE public.crm_pipelines SET is_default = false WHERE is_default = true AND id <> $1::uuid`, [before.id]);
      }

      await client.query(
        `UPDATE public.crm_pipelines
         SET name = COALESCE($2, name),
             description = CASE WHEN $3::boolean THEN $4 ELSE description END,
             currency = COALESCE($5, currency),
             display_order = COALESCE($6, display_order),
             is_default = CASE WHEN $7::boolean THEN true ELSE is_default END,
             archived_at = CASE WHEN $8::boolean THEN NULL ELSE archived_at END,
             updated_at = now()
         WHERE id = $1::uuid`,
        [
          before.id,
          patch.name ?? null,
          patch.description !== undefined,
          patch.description ?? null,
          patch.currency ?? null,
          patch.display_order ?? null,
          patch.is_default === true,
          patch.unarchive === true,
        ],
      );

      await writeAudit(client, ctx, 'pipeline.update', before.id, {
        slug,
        patch,
      });

      return (await loadPipelineTx(client, slug))!;
    });

    this.core.invalidateOrgCache(ctx.orgId);
    return updated;
  }

  async setDefaultPipeline(ctx: ActorContext, slug: string): Promise<PipelineRecord> {
    return this.updatePipeline(ctx, slug, { is_default: true });
  }

  async archiveOrDeletePipeline(
    ctx: ActorContext,
    slug: string,
    opts: DeletePipelineRequest,
  ): Promise<
    | PipelineImpactPreview
    | {
        deleted: boolean;
        archived: boolean;
        pipeline_slug: string;
        migrated_deals: number;
        promoted_default_slug: string | null;
      }
  > {
    const result = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      await client.query(`SELECT id FROM public.crm_pipelines FOR UPDATE`);
      const target = await loadPipelineTx(client, slug);
      if (!target) {
        throw new CrmDomainError(404, 'PIPELINE_NOT_FOUND', `Pipeline '${slug}' not found`);
      }

      const otherActiveRes = await client.query<{ id: string; slug: string }>(
        `SELECT id, slug FROM public.crm_pipelines
         WHERE archived_at IS NULL AND slug <> $1
         ORDER BY ${CANONICAL_DEFAULT_PIPELINE_ORDER_SQL}`,
        [slug],
      );
      const activeRemaining = otherActiveRes.rows.length;
      if (activeRemaining === 0 && (!target.archived_at || opts.mode === 'delete')) {
        throw new CrmDomainError(
          409,
          'CANNOT_REMOVE_LAST_PIPELINE',
          'At least one active pipeline must remain configured in the workspace',
        );
      }

      const dealsRes = await client.query<{ total: number; open_cnt: number; archived_cnt: number }>(
        `SELECT COUNT(*) FILTER (WHERE archived_at IS NULL)::int AS total,
                COUNT(*) FILTER (WHERE archived_at IS NULL AND status = 'open')::int AS open_cnt,
                COUNT(*) FILTER (WHERE archived_at IS NOT NULL)::int AS archived_cnt
         FROM public.crm_deals
         WHERE pipeline_slug = $1`,
        [slug],
      );
      const activeDeals = dealsRes.rows[0]?.total ?? 0;
      const archivedDeals = dealsRes.rows[0]?.archived_cnt ?? 0;
      const affectedDeals = opts.mode === 'delete' ? activeDeals + archivedDeals : activeDeals;
      const openDeals = dealsRes.rows[0]?.open_cnt ?? 0;

      if (opts.dry_run) {
        return {
          dry_run: true as const,
          pipeline_slug: slug,
          mode: opts.mode,
          affected_deals: affectedDeals,
          open_deals: openDeals,
          active_pipelines_remaining: activeRemaining,
          migrate_to_pipeline_slug: opts.migrate_to_pipeline_slug ?? null,
          migrate_to_stage_slug: opts.migrate_to_stage_slug ?? null,
        };
      }

      let migratedDeals = 0;
      if (affectedDeals > 0) {
        if (!opts.migrate_to_pipeline_slug || !opts.migrate_to_stage_slug) {
          throw new CrmDomainError(
            409,
            'PIPELINE_HAS_ACTIVE_DEALS',
            `Pipeline '${slug}' has ${affectedDeals} active deal(s). Provide migrate_to_pipeline_slug and migrate_to_stage_slug to migrate them safely.`,
            { affected_deals: affectedDeals, open_deals: openDeals },
          );
        }
        if (opts.migrate_to_pipeline_slug === slug) {
          throw new CrmDomainError(422, 'INVALID_MIGRATION_TARGET', 'Migration target pipeline must differ from the pipeline being removed');
        }
        const destStageRes = await client.query<{ stage_category: 'open' | 'won' | 'lost'; probability_bps: number }>(
          `SELECT s.stage_category, s.probability_bps
           FROM public.crm_pipeline_stages s
           JOIN public.crm_pipelines p ON p.org_id = s.org_id AND p.id = s.pipeline_id
           WHERE p.slug = $1 AND p.archived_at IS NULL AND s.slug = $2
           LIMIT 1`,
          [opts.migrate_to_pipeline_slug, opts.migrate_to_stage_slug],
        );
        const destStage = destStageRes.rows[0];
        if (!destStage) {
          throw new CrmDomainError(
            404,
            'MIGRATION_TARGET_NOT_FOUND',
            `Target pipeline '${opts.migrate_to_pipeline_slug}' / stage '${opts.migrate_to_stage_slug}' not found or archived`,
          );
        }
        const destForecast = deriveCanonicalForecastCategory(destStage.stage_category, destStage.probability_bps);
        const migRes = await client.query(
          `UPDATE public.crm_deals
           SET pipeline_slug = $2,
               stage_slug = $3,
               status = CASE WHEN status = 'open' THEN $4 ELSE status END,
               won_at = CASE
                 WHEN status = 'open' AND $4 = 'won' THEN COALESCE(won_at, now())
                 WHEN status = 'open' THEN NULL
                 ELSE won_at
               END,
               probability_bps = CASE WHEN status = 'open' THEN $5 ELSE probability_bps END,
               forecast_category = CASE WHEN status = 'open' THEN $7 ELSE forecast_category END,
               stage_entered_at = CASE WHEN status = 'open' THEN now() ELSE stage_entered_at END,
               updated_at = now()
           WHERE pipeline_slug = $1 AND ($6::boolean = true OR archived_at IS NULL)`,
          [
            slug,
            opts.migrate_to_pipeline_slug,
            opts.migrate_to_stage_slug,
            destStage.stage_category,
            destStage.probability_bps,
            opts.mode === 'delete',
            destForecast,
          ],
        );
        migratedDeals = migRes.rowCount ?? 0;
      }

      let promotedDefaultSlug: string | null = null;
      if (opts.mode === 'delete') {
        await client.query(`DELETE FROM public.crm_pipelines WHERE id = $1::uuid`, [target.id]);
      } else {
        await client.query(
          `UPDATE public.crm_pipelines SET archived_at = now(), is_default = false, updated_at = now() WHERE id = $1::uuid`,
          [target.id],
        );
      }
      if (target.is_default && otherActiveRes.rows.length > 0) {
        const nextDefault = otherActiveRes.rows[0]!;
        await client.query(`UPDATE public.crm_pipelines SET is_default = true, updated_at = now() WHERE id = $1::uuid`, [nextDefault.id]);
        promotedDefaultSlug = nextDefault.slug;
      }

      await writeAudit(client, ctx, opts.mode === 'delete' ? 'pipeline.delete' : 'pipeline.archive', target.id, {
        pipeline_slug: slug,
        mode: opts.mode,
        migrated_deals: migratedDeals,
        migrate_to_pipeline_slug: opts.migrate_to_pipeline_slug ?? null,
        migrate_to_stage_slug: opts.migrate_to_stage_slug ?? null,
        promoted_default_slug: promotedDefaultSlug,
      });

      return {
        deleted: opts.mode === 'delete',
        archived: opts.mode === 'archive',
        pipeline_slug: slug,
        migrated_deals: migratedDeals,
        promoted_default_slug: promotedDefaultSlug,
      };
    });

    if (!('dry_run' in result)) {
      this.core.invalidateOrgCache(ctx.orgId);
    }
    return result;
  }

  async createStage(
    ctx: ActorContext,
    pipelineSlug: string,
    input: CreatePipelineStageRequest,
  ): Promise<PipelineRecord> {
    const updated = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      await client.query(`SELECT id FROM public.crm_pipelines WHERE slug = $1 FOR UPDATE`, [pipelineSlug]);
      const pip = await loadPipelineTx(client, pipelineSlug);
      if (!pip) {
        throw new CrmDomainError(404, 'PIPELINE_NOT_FOUND', `Pipeline '${pipelineSlug}' not found`);
      }
      if (pip.archived_at) {
        throw new CrmDomainError(409, 'PIPELINE_ARCHIVED', `Cannot mutate stages on archived pipeline '${pipelineSlug}'`);
      }
      if (pip.stages.some((s) => s.slug === input.slug)) {
        throw new CrmDomainError(409, 'STAGE_ALREADY_EXISTS', `Stage '${input.slug}' already exists in pipeline '${pipelineSlug}'`);
      }

      const targetPos = input.position !== undefined ? Math.min(input.position, pip.stages.length) : pip.stages.length;
      if (targetPos < pip.stages.length) {
        await client.query(
          `UPDATE public.crm_pipeline_stages SET position = position + 1
           WHERE pipeline_id = $1::uuid AND position >= $2`,
          [pip.id, targetPos],
        );
      }

      await client.query(
        `INSERT INTO public.crm_pipeline_stages
          (org_id, pipeline_id, slug, name, position, probability_bps, stage_category, rotting_days, stage_gate_json)
         VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
        [
          ctx.orgId,
          pip.id,
          input.slug,
          input.name,
          targetPos,
          input.probability_bps,
          input.stage_category,
          input.rotting_days ?? null,
          JSON.stringify(input.stage_gate ?? {}),
        ],
      );
      await normalizeStagePositionsTx(client, pip.id);
      await writeAudit(client, ctx, 'pipeline.stage.create', pip.id, {
        pipeline_slug: pipelineSlug,
        stage_slug: input.slug,
        position: targetPos,
      });

      return (await loadPipelineTx(client, pipelineSlug))!;
    });

    this.core.invalidateOrgCache(ctx.orgId);
    return updated;
  }

  async inspectStageUpdateWeakening(
    ctx: ActorContext,
    pipelineSlug: string,
    stageSlug: string,
    patch: UpdatePipelineStageRequest,
  ): Promise<{ stage: PipelineStageRecord; weakening: StageGateWeakeningReport }> {
    const pip = await this.getPipeline(ctx, pipelineSlug);
    const stage = pip.stages.find((s) => s.slug === stageSlug);
    if (!stage) {
      throw new CrmDomainError(404, 'STAGE_NOT_FOUND', `Stage '${stageSlug}' not found in pipeline '${pipelineSlug}'`);
    }
    const weakening = detectStageGateWeakening(
      stage.stage_gate_json,
      patch.stage_gate !== undefined ? patch.stage_gate : stage.stage_gate_json,
      {
        beforeCategory: stage.stage_category,
        afterCategory: patch.stage_category ?? stage.stage_category,
      },
    );
    return { stage, weakening };
  }

  async updateStage(
    ctx: ActorContext,
    pipelineSlug: string,
    stageSlug: string,
    patch: UpdatePipelineStageRequest,
    guard: { requireNoWeakening?: boolean } = {},
  ): Promise<{ pipeline: PipelineRecord; weakening: StageGateWeakeningReport }> {
    const out = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      await client.query(`SELECT id FROM public.crm_pipelines WHERE slug = $1 FOR UPDATE`, [pipelineSlug]);
      const pip = await loadPipelineTx(client, pipelineSlug);
      if (!pip) {
        throw new CrmDomainError(404, 'PIPELINE_NOT_FOUND', `Pipeline '${pipelineSlug}' not found`);
      }
      if (pip.archived_at) {
        throw new CrmDomainError(409, 'PIPELINE_ARCHIVED', `Cannot mutate stages on archived pipeline '${pipelineSlug}'`);
      }
      const existing = pip.stages.find((s) => s.slug === stageSlug);
      if (!existing) {
        throw new CrmDomainError(404, 'STAGE_NOT_FOUND', `Stage '${stageSlug}' not found in pipeline '${pipelineSlug}'`);
      }

      // Ensure at least one open stage remains
      if (patch.stage_category && patch.stage_category !== 'open' && existing.stage_category === 'open') {
        const remainingOpen = pip.stages.filter((s) => s.slug !== stageSlug && s.stage_category === 'open').length;
        if (remainingOpen === 0) {
          throw new CrmDomainError(409, 'CANNOT_REMOVE_LAST_OPEN_STAGE', 'Pipeline must keep at least one open stage');
        }
      }

      const weakening = detectStageGateWeakening(
        existing.stage_gate_json,
        patch.stage_gate !== undefined ? patch.stage_gate : existing.stage_gate_json,
        {
          beforeCategory: existing.stage_category,
          afterCategory: patch.stage_category ?? existing.stage_category,
        },
      );
      if (guard.requireNoWeakening && weakening.weakened) {
        throw new CrmDomainError(
          403,
          'STAGE_GATE_WEAKENING_APPROVAL_REQUIRED',
          `Stage gate weakening requires a verified Action Ledger warrant: ${weakening.reasons.join('; ')}`,
          { reasons: weakening.reasons },
        );
      }

      if (patch.position !== undefined && patch.position !== existing.position) {
        const clamped = Math.max(0, Math.min(patch.position, pip.stages.length - 1));
        const ordered = pip.stages.filter((s) => s.slug !== stageSlug);
        ordered.splice(clamped, 0, existing);
        if (ordered.length > 0) {
          await client.query(
            `UPDATE public.crm_pipeline_stages s
             SET position = u.pos
             FROM unnest($1::uuid[], $2::int[]) AS u(id, pos)
             WHERE s.id = u.id`,
            [ordered.map((s) => s.id), ordered.map((_, i) => i)],
          );
        }
      }

      await client.query(
        `UPDATE public.crm_pipeline_stages
         SET name = COALESCE($2, name),
             probability_bps = COALESCE($3, probability_bps),
             stage_category = COALESCE($4, stage_category),
             rotting_days = CASE WHEN $5::boolean THEN $6 ELSE rotting_days END,
             stage_gate_json = CASE WHEN $7::boolean THEN $8::jsonb ELSE stage_gate_json END
         WHERE id = $1::uuid`,
        [
          existing.id,
          patch.name ?? null,
          patch.probability_bps ?? null,
          patch.stage_category ?? null,
          patch.rotting_days !== undefined,
          patch.rotting_days ?? null,
          patch.stage_gate !== undefined,
          JSON.stringify(patch.stage_gate ?? {}),
        ],
      );

      await normalizeStagePositionsTx(client, pip.id);
      await writeAudit(client, ctx, 'pipeline.stage.update', pip.id, {
        pipeline_slug: pipelineSlug,
        stage_slug: stageSlug,
        weakened: weakening.weakened,
        weakening_reasons: weakening.reasons,
      });

      return { pipeline: (await loadPipelineTx(client, pipelineSlug))!, weakening };
    });

    this.core.invalidateOrgCache(ctx.orgId);
    return out;
  }

  async inspectReplaceStages(
    ctx: ActorContext,
    pipelineSlug: string,
    input: ReplacePipelineStagesRequest,
  ): Promise<ReplaceStagesImpactPreview> {
    const pip = await this.getPipeline(ctx, pipelineSlug);
    const nextBySlug = new Map<string, PipelineStageInput>(input.stages.map((s) => [s.slug, s]));
    const removed: Array<{ stage_slug: string; deal_count: number; migrate_to_stage_slug: string | null }> = [];
    const weakened: Array<{ stage_slug: string; reasons: string[] }> = [];
    let totalDeals = 0;

    for (const existing of pip.stages) {
      const next = nextBySlug.get(existing.slug);
      if (!next) {
        const target = input.migrate_removed_to?.[existing.slug] ?? null;
        removed.push({ stage_slug: existing.slug, deal_count: existing.deal_count, migrate_to_stage_slug: target });
        totalDeals += existing.deal_count;
      } else {
        const effectiveNextGate = next.stage_gate !== undefined ? next.stage_gate : existing.stage_gate_json;
        const rep = detectStageGateWeakening(existing.stage_gate_json, effectiveNextGate, {
          beforeCategory: existing.stage_category,
          afterCategory: next.stage_category,
        });
        if (rep.weakened) {
          weakened.push({ stage_slug: existing.slug, reasons: rep.reasons });
        }
      }
    }

    return {
      dry_run: true,
      pipeline_slug: pipelineSlug,
      removed_stages: removed,
      weakened_stages: weakened,
      total_deals_to_migrate: totalDeals,
    };
  }

  async replaceStages(
    ctx: ActorContext,
    pipelineSlug: string,
    input: ReplacePipelineStagesRequest,
    guard: { requireNoWeakening?: boolean; requireNoRemovals?: boolean; requireNoDealMigration?: boolean } = {},
  ): Promise<ReplaceStagesImpactPreview | { pipeline: PipelineRecord; migrated_deals: number; removed_stages: string[] }> {
    if (input.dry_run) return this.inspectReplaceStages(ctx, pipelineSlug, input);

    const out = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      await client.query(`SELECT id FROM public.crm_pipelines WHERE slug = $1 FOR UPDATE`, [pipelineSlug]);
      const pip = await loadPipelineTx(client, pipelineSlug);
      if (!pip) {
        throw new CrmDomainError(404, 'PIPELINE_NOT_FOUND', `Pipeline '${pipelineSlug}' not found`);
      }
      if (pip.archived_at) {
        throw new CrmDomainError(409, 'PIPELINE_ARCHIVED', `Cannot mutate stages on archived pipeline '${pipelineSlug}'`);
      }

      const nextStageBySlug = new Map(input.stages.map((s) => [s.slug, s]));
      const existingBySlug = new Map(pip.stages.map((s) => [s.slug, s]));
      const removedStages: Array<{ stage_slug: string; deal_count: number; migrate_to_stage_slug: string | null }> = [];
      const weakenedStages: Array<{ stage_slug: string; reasons: string[] }> = [];
      let totalDealsToMigrate = 0;

      for (const existing of pip.stages) {
        const next = nextStageBySlug.get(existing.slug);
        if (!next) {
          const target = input.migrate_removed_to?.[existing.slug] ?? null;
          removedStages.push({ stage_slug: existing.slug, deal_count: existing.deal_count, migrate_to_stage_slug: target });
          totalDealsToMigrate += existing.deal_count;
        } else {
          const effectiveNextGate = next.stage_gate !== undefined ? next.stage_gate : existing.stage_gate_json;
          const rep = detectStageGateWeakening(existing.stage_gate_json, effectiveNextGate, {
            beforeCategory: existing.stage_category,
            afterCategory: next.stage_category,
          });
          if (rep.weakened) {
            weakenedStages.push({ stage_slug: existing.slug, reasons: rep.reasons });
          }
        }
      }

      if (guard.requireNoRemovals && removedStages.length > 0) {
        throw new CrmDomainError(
          403,
          'APPROVAL_REQUIRED',
          'Stage removal requires a verified Action Ledger warrant and deletion policy permission',
          { removed_stages: removedStages },
        );
      }
      if (guard.requireNoDealMigration && totalDealsToMigrate > 0) {
        throw new CrmDomainError(
          403,
          'APPROVAL_REQUIRED',
          'Migrating deals across stages requires a verified Action Ledger warrant',
          { total_deals_to_migrate: totalDealsToMigrate },
        );
      }
      if (guard.requireNoWeakening && weakenedStages.length > 0) {
        throw new CrmDomainError(
          403,
          'STAGE_GATE_WEAKENING_APPROVAL_REQUIRED',
          'Weakening stage gates requires a verified Action Ledger warrant',
          { weakened_stages: weakenedStages },
        );
      }

      for (const rem of removedStages) {
        if (rem.deal_count > 0) {
          if (!rem.migrate_to_stage_slug || !nextStageBySlug.has(rem.migrate_to_stage_slug)) {
            throw new CrmDomainError(
              409,
              'STAGE_HAS_ACTIVE_DEALS',
              `Stage '${rem.stage_slug}' has ${rem.deal_count} deal(s). Map it in migrate_removed_to to a retained stage slug.`,
              { stage_slug: rem.stage_slug, deal_count: rem.deal_count },
            );
          }
        }
      }

      let migratedDeals = 0;
      const migrations = removedStages
        .filter((rem) => rem.deal_count > 0 && rem.migrate_to_stage_slug)
        .map((rem) => {
          const dest = nextStageBySlug.get(rem.migrate_to_stage_slug!)!;
          return {
            fromSlug: rem.stage_slug,
            toSlug: dest.slug,
            toCategory: dest.stage_category,
            toProb: dest.probability_bps,
            toForecast: deriveCanonicalForecastCategory(dest.stage_category, dest.probability_bps),
          };
        });

      if (migrations.length > 0) {
        const m = await client.query(
          `UPDATE public.crm_deals d
           SET stage_slug = m.to_slug,
               status = CASE WHEN d.status = 'open' THEN m.to_category ELSE d.status END,
               won_at = CASE
                 WHEN d.status = 'open' AND m.to_category = 'won' THEN COALESCE(d.won_at, now())
                 WHEN d.status = 'open' THEN NULL
                 ELSE d.won_at
               END,
               probability_bps = CASE WHEN d.status = 'open' THEN m.to_prob ELSE d.probability_bps END,
               forecast_category = CASE WHEN d.status = 'open' THEN m.to_forecast ELSE d.forecast_category END,
               stage_entered_at = CASE WHEN d.status = 'open' THEN now() ELSE d.stage_entered_at END,
               updated_at = now()
           FROM unnest($2::text[], $3::text[], $4::text[], $5::smallint[], $6::text[])
             AS m(from_slug, to_slug, to_category, to_prob, to_forecast)
           WHERE d.pipeline_slug = $1
             AND d.stage_slug = m.from_slug
             AND d.archived_at IS NULL`,
          [
            pipelineSlug,
            migrations.map((x) => x.fromSlug),
            migrations.map((x) => x.toSlug),
            migrations.map((x) => x.toCategory),
            migrations.map((x) => x.toProb),
            migrations.map((x) => x.toForecast),
          ],
        );
        migratedDeals = m.rowCount ?? 0;
      }

      if (removedStages.length > 0) {
        await client.query(
          `DELETE FROM public.crm_pipeline_stages
           WHERE pipeline_id = $1::uuid AND slug = ANY($2::text[])`,
          [pip.id, removedStages.map((r) => r.stage_slug)],
        );
      }

      const stageUpsertsBySlug = new Map<
        string,
        {
          slug: string;
          name: string;
          position: number;
          probability_bps: number;
          stage_category: string;
          rotting_days: number | null;
          stage_gate_json: string;
        }
      >();
      for (let i = 0; i < input.stages.length; i += 1) {
        const st = input.stages[i]!;
        const prior = existingBySlug.get(st.slug);
        const gateToStore = st.stage_gate !== undefined ? st.stage_gate : (prior?.stage_gate_json ?? {});
        stageUpsertsBySlug.set(st.slug, {
          slug: st.slug,
          name: st.name,
          position: i,
          probability_bps: st.probability_bps,
          stage_category: st.stage_category,
          rotting_days: st.rotting_days ?? null,
          stage_gate_json: JSON.stringify(gateToStore),
        });
      }
      const stageUpserts = [...stageUpsertsBySlug.values()];
      if (stageUpserts.length > 0) {
        await client.query(
          `INSERT INTO public.crm_pipeline_stages
            (org_id, pipeline_id, slug, name, position, probability_bps, stage_category, rotting_days, stage_gate_json)
           SELECT $1, $2::uuid, u.slug, u.name, u.position, u.probability_bps, u.stage_category, u.rotting_days, u.stage_gate_json
           FROM unnest(
             $3::text[], $4::text[], $5::int[], $6::smallint[], $7::text[], $8::int[], $9::jsonb[]
           ) AS u(slug, name, position, probability_bps, stage_category, rotting_days, stage_gate_json)
           ON CONFLICT (org_id, pipeline_id, slug) DO UPDATE SET
             name = EXCLUDED.name,
             position = EXCLUDED.position,
             probability_bps = EXCLUDED.probability_bps,
             stage_category = EXCLUDED.stage_category,
             rotting_days = EXCLUDED.rotting_days,
             stage_gate_json = EXCLUDED.stage_gate_json`,
          [
            ctx.orgId,
            pip.id,
            stageUpserts.map((s) => s.slug),
            stageUpserts.map((s) => s.name),
            stageUpserts.map((s) => s.position),
            stageUpserts.map((s) => s.probability_bps),
            stageUpserts.map((s) => s.stage_category),
            stageUpserts.map((s) => s.rotting_days),
            stageUpserts.map((s) => s.stage_gate_json),
          ],
        );
      }

      await normalizeStagePositionsTx(client, pip.id);
      await writeAudit(client, ctx, 'pipeline.stages.replace', pip.id, {
        pipeline_slug: pipelineSlug,
        stage_count: input.stages.length,
        removed_stages: removedStages.map((r) => r.stage_slug),
        migrated_deals: migratedDeals,
      });

      return {
        pipeline: (await loadPipelineTx(client, pipelineSlug))!,
        migrated_deals: migratedDeals,
        removed_stages: removedStages.map((r) => r.stage_slug),
      };
    });

    this.core.invalidateOrgCache(ctx.orgId);
    return out;
  }

  async deleteStage(
    ctx: ActorContext,
    pipelineSlug: string,
    stageSlug: string,
    opts: DeletePipelineStageRequest,
  ): Promise<StageDeleteImpactPreview | { pipeline: PipelineRecord; deleted_stage_slug: string; migrated_deals: number }> {
    const out = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      await client.query(`SELECT id FROM public.crm_pipelines WHERE slug = $1 FOR UPDATE`, [pipelineSlug]);
      const pip = await loadPipelineTx(client, pipelineSlug);
      if (!pip) {
        throw new CrmDomainError(404, 'PIPELINE_NOT_FOUND', `Pipeline '${pipelineSlug}' not found`);
      }
      if (pip.archived_at) {
        throw new CrmDomainError(409, 'PIPELINE_ARCHIVED', `Cannot mutate stages on archived pipeline '${pipelineSlug}'`);
      }
      const target = pip.stages.find((s) => s.slug === stageSlug);
      if (!target) {
        throw new CrmDomainError(404, 'STAGE_NOT_FOUND', `Stage '${stageSlug}' not found in pipeline '${pipelineSlug}'`);
      }
      if (pip.stages.length <= 1) {
        throw new CrmDomainError(409, 'CANNOT_REMOVE_LAST_STAGE', 'Pipeline must retain at least one stage');
      }
      if (target.stage_category === 'open') {
        const remainingOpen = pip.stages.filter((s) => s.slug !== stageSlug && s.stage_category === 'open').length;
        if (remainingOpen === 0) {
          throw new CrmDomainError(409, 'CANNOT_REMOVE_LAST_OPEN_STAGE', 'Pipeline must retain at least one open stage');
        }
      }

      if (opts.dry_run) {
        return {
          dry_run: true as const,
          pipeline_slug: pipelineSlug,
          stage_slug: stageSlug,
          affected_deals: target.deal_count,
          open_deals: target.open_deal_count,
          migrate_to_stage_slug: opts.migrate_to_stage_slug ?? null,
        };
      }

      let migratedDeals = 0;
      if (target.deal_count > 0) {
        if (!opts.migrate_to_stage_slug || opts.migrate_to_stage_slug === stageSlug) {
          throw new CrmDomainError(
            409,
            'STAGE_HAS_ACTIVE_DEALS',
            `Stage '${stageSlug}' has ${target.deal_count} deal(s). Provide a different migrate_to_stage_slug in pipeline '${pipelineSlug}'.`,
            { affected_deals: target.deal_count, open_deals: target.open_deal_count },
          );
        }
        const dest = pip.stages.find((s) => s.slug === opts.migrate_to_stage_slug);
        if (!dest) {
          throw new CrmDomainError(
            404,
            'MIGRATION_TARGET_NOT_FOUND',
            `Target stage '${opts.migrate_to_stage_slug}' not found in pipeline '${pipelineSlug}'`,
          );
        }
        const destForecast = deriveCanonicalForecastCategory(dest.stage_category, dest.probability_bps);
        const m = await client.query(
          `UPDATE public.crm_deals
           SET stage_slug = $3,
               status = CASE WHEN status = 'open' THEN $4 ELSE status END,
               won_at = CASE
                 WHEN status = 'open' AND $4 = 'won' THEN COALESCE(won_at, now())
                 WHEN status = 'open' THEN NULL
                 ELSE won_at
               END,
               probability_bps = CASE WHEN status = 'open' THEN $5 ELSE probability_bps END,
               forecast_category = CASE WHEN status = 'open' THEN $6 ELSE forecast_category END,
               stage_entered_at = CASE WHEN status = 'open' THEN now() ELSE stage_entered_at END,
               updated_at = now()
           WHERE pipeline_slug = $1 AND stage_slug = $2 AND archived_at IS NULL`,
          [pipelineSlug, stageSlug, dest.slug, dest.stage_category, dest.probability_bps, destForecast],
        );
        migratedDeals = m.rowCount ?? 0;
      }

      await client.query(`DELETE FROM public.crm_pipeline_stages WHERE id = $1::uuid`, [target.id]);
      await normalizeStagePositionsTx(client, pip.id);
      await writeAudit(client, ctx, 'pipeline.stage.delete', pip.id, {
        pipeline_slug: pipelineSlug,
        deleted_stage_slug: stageSlug,
        migrated_deals: migratedDeals,
        migrate_to_stage_slug: opts.migrate_to_stage_slug ?? null,
      });

      return {
        pipeline: (await loadPipelineTx(client, pipelineSlug))!,
        deleted_stage_slug: stageSlug,
        migrated_deals: migratedDeals,
      };
    });

    if (!('dry_run' in out)) {
      this.core.invalidateOrgCache(ctx.orgId);
    }
    return out;
  }

  async transferDealPipeline(
    ctx: ActorContext,
    dealId: string,
    targetPipelineSlug: string,
    targetStageSlug: string,
    opts: { hasApprovalWarrant?: boolean; notes?: string; beforeCommit?: BeforeRecordCommit<DealPipelineTransfer> } = {},
  ): Promise<DealPipelineTransfer> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const dealRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.crm_deals WHERE id = $1::uuid AND archived_at IS NULL LIMIT 1 FOR NO KEY UPDATE`,
        [dealId],
      );
      const existingDeal = dealRes.rows[0];
      if (!existingDeal) {
        throw new CrmDomainError(404, 'DEAL_NOT_FOUND', `Deal '${dealId}' not found`);
      }

      const stageRes = await client.query<{
        pipeline_slug: string;
        stage_slug: string;
        stage_category: 'open' | 'won' | 'lost';
        probability_bps: number;
        stage_gate_json: StageGateSpec | null;
      }>(
        `SELECT p.slug AS pipeline_slug, s.slug AS stage_slug, s.stage_category, s.probability_bps, s.stage_gate_json
         FROM public.crm_pipeline_stages s
         JOIN public.crm_pipelines p ON p.org_id = s.org_id AND p.id = s.pipeline_id
         WHERE p.slug = $1 AND p.archived_at IS NULL AND s.slug = $2
         LIMIT 1`,
        [targetPipelineSlug, targetStageSlug],
      );
      const targetStage = stageRes.rows[0];
      if (!targetStage) {
        throw new CrmDomainError(
          404,
          'TARGET_STAGE_NOT_FOUND',
          `Active pipeline '${targetPipelineSlug}' / stage '${targetStageSlug}' not found`,
        );
      }

      const gate = targetStage.stage_gate_json;
      const isAgent = ctx.actorKind === 'agent' || Boolean(ctx.agentPrincipal);
      const needsApprovalByCategory = isAgent && targetStage.stage_category === 'won';
      if (gate && Object.keys(gate).length > 0) {
        const kernel = await initKernel();
        const linkRoles: string[] = [];
        if (
          (gate.required_link_roles?.length ?? 0) > 0 ||
          (gate.rules ?? []).some((r) => r.expr.includes('link'))
        ) {
          const lr = await client.query<{ role: string }>(
            `SELECT DISTINCT role FROM public.crm_record_links
             WHERE source_object_slug = 'deal' AND source_record_id = $1::uuid AND role IS NOT NULL`,
            [dealId],
          );
          for (const row of lr.rows) linkRoles.push(row.role);
        }
        const candidate = {
          ...existingDeal,
          pipeline_slug: targetPipelineSlug,
          stage_slug: targetStageSlug,
          status: targetStage.stage_category,
        };
        const gateRes = kernel.evaluateStageGate(gate, candidate, linkRoles);
        if (gateRes.violations.length > 0) {
          throw new CrmDomainError(
            422,
            'VALIDATION_OR_STAGE_GATE_FAILED',
            gateRes.violations.map((v: GateViolation) => v.message).join('; '),
            { violations: gateRes.violations },
          );
        }
        if ((gateRes.requires_approval || needsApprovalByCategory) && !opts.hasApprovalWarrant) {
          throw new CrmDomainError(
            403,
            'APPROVAL_REQUIRED',
            `Transferring deal into '${targetPipelineSlug}/${targetStageSlug}' requires a verified Action Ledger approval warrant`,
            { pipeline_slug: targetPipelineSlug, stage_slug: targetStageSlug, requires_approval: true },
          );
        }
      } else if (needsApprovalByCategory && !opts.hasApprovalWarrant) {
        throw new CrmDomainError(
          403,
          'APPROVAL_REQUIRED',
          `Transferring deal into closed-won stage '${targetPipelineSlug}/${targetStageSlug}' requires a verified Action Ledger approval warrant`,
          { pipeline_slug: targetPipelineSlug, stage_slug: targetStageSlug, requires_approval: true },
        );
      }

      const fromPipeline = String(existingDeal.pipeline_slug);
      const fromStage = String(existingDeal.stage_slug);
      const nextForecastCategory = deriveCanonicalForecastCategory(
        targetStage.stage_category,
        targetStage.probability_bps,
      );
      const updatedRes = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_deals
         SET pipeline_slug = $2,
             stage_slug = $3,
             status = $4,
             won_at = CASE WHEN $4 = 'won' THEN COALESCE(won_at, now()) ELSE NULL END,
             probability_bps = $5,
             forecast_category = $6,
             stage_entered_at = now(),
             updated_at = now()
         WHERE id = $1::uuid
         RETURNING *`,
        [
          dealId,
          targetPipelineSlug,
          targetStageSlug,
          targetStage.stage_category,
          targetStage.probability_bps,
          nextForecastCategory,
        ],
      );
      const updatedDeal = updatedRes.rows[0]!;

      await client.query(
        `INSERT INTO public.crm_audit_events (org_id, source_kind, actor_kind, actor_id, action, object_slug, record_id, field_changes_json)
         VALUES ($1, $2, $3, $4, 'deal.transfer_pipeline', 'deal', $5::uuid, $6::jsonb)`,
        [
          ctx.orgId,
          ctx.sourceKind ?? 'api',
          ctx.actorKind,
          ctx.actorId,
          dealId,
          JSON.stringify({
            from_pipeline_slug: fromPipeline,
            from_stage_slug: fromStage,
            to_pipeline_slug: targetPipelineSlug,
            to_stage_slug: targetStageSlug,
            notes: opts.notes ?? null,
          }),
        ],
      );

      const summary = opts.notes
        ? `Transferred pipeline: ${fromPipeline}/${fromStage} to ${targetPipelineSlug}/${targetStageSlug} (${opts.notes})`
        : `Transferred pipeline: ${fromPipeline}/${fromStage} to ${targetPipelineSlug}/${targetStageSlug}`;
      await client.query(
        `INSERT INTO public.crm_activities (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id)
         VALUES ($1, 'deal', $2::uuid, 'note', $3, $4, $5)`,
        [ctx.orgId, dealId, summary, ctx.actorKind, ctx.actorId],
      );

      const transfer = {
        deal: updatedDeal,
        from_pipeline_slug: fromPipeline,
        from_stage_slug: fromStage,
        to_pipeline_slug: targetPipelineSlug,
        to_stage_slug: targetStageSlug,
      };
      await opts.beforeCommit?.(client, transfer);
      return transfer;
    });
  }
}

export { ORG_LEVEL_AUDIT_ID };
