import type { Pool, PoolClient } from 'pg';
import {
  planConfigApply,
  type ConfigPlan,
} from '@archwayai/crm-config';
import type {
  CdpCohortSyncRequest,
  CompositeRequest,
  CrmConfigPack,
  InboundLeadRouteRequest,
} from '@archwayai/crm-contracts';
import {
  initKernel,
  type CursorSpec,
  type FilterNode,
  type GateViolation,
  type SortSpec,
  type StageGateSpec,
  type VisibilityContext,
} from '@archwayai/crm-kernel-wasm';
import { withOrgTx } from './pool.js';
import { loadObjectMeta, type LoadedObjectMeta } from './schema-meta.js';

export interface ActorContext {
  orgId: string;
  actorId: string;
  actorKind: 'person' | 'agent' | 'flow' | 'sync';
  sourceKind: 'ui' | 'api' | 'agent' | 'flow' | 'sync' | 'bulk' | 'cli';
  role: 'admin' | 'rep' | 'read_only';
  teamIds?: string[];
  ledgerReceiptId?: string | null;
}

export class CrmDomainError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'CrmDomainError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function normalizeDomain(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let s = raw.trim().toLowerCase();
  s = s.replace(/^https?:\/\//, '');
  s = s.split(/[/?#]/)[0] ?? '';
  s = s.split(':')[0] ?? '';
  s = s.replace(/^www\./, '').replace(/^\.+|\.+$/g, '');
  return s.length >= 3 && s.includes('.') ? s : null;
}

function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  const at = s.indexOf('@');
  if (at <= 0 || !s.slice(at + 1).includes('.')) return null;
  return s;
}

function hydrateNumericCols(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...row };
  for (const key of ['amount_cents', 'arr_cents', 'total_cents', 'unit_price_cents', 'line_total_cents', 'probability_bps', 'discount_bps', 'relationship_score', 'version_num']) {
    const val = out[key];
    if (typeof val === 'string' && /^-?\d+$/.test(val)) {
      out[key] = Number(val);
    }
  }
  return out;
}

function computeFieldDiff(
  before: Record<string, unknown> | null,
  after: Record<string, unknown>,
): Record<string, { before: unknown; after: unknown }> {
  const diff: Record<string, { before: unknown; after: unknown }> = {};
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after)]);
  for (const k of keys) {
    if (k === 'updated_at' || k === 'created_at') continue;
    const bVal = before ? before[k] : undefined;
    const aVal = after[k];
    if (JSON.stringify(bVal) !== JSON.stringify(aVal)) {
      diff[k] = { before: bVal ?? null, after: aVal ?? null };
    }
  }
  return diff;
}

async function appendAuditEvent(
  client: PoolClient,
  ctx: ActorContext,
  objectSlug: string,
  recordId: string,
  action: string,
  fieldChanges: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `INSERT INTO public.crm_audit_events
      (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
    [
      ctx.orgId,
      objectSlug,
      recordId,
      action,
      ctx.sourceKind,
      ctx.actorKind,
      ctx.actorId,
      ctx.ledgerReceiptId ?? null,
      JSON.stringify(fieldChanges),
    ],
  );
}

async function syncCustomFieldIndexes(
  client: PoolClient,
  orgId: string,
  meta: LoadedObjectMeta,
  recordId: string,
  values: Record<string, unknown>,
): Promise<void> {
  if (meta.kind !== 'custom' || !meta.objectId) return;

  const fieldIds: string[] = [];
  const valTexts: (string | null)[] = [];
  const valNums: (number | null)[] = [];
  const valTs: (string | null)[] = [];
  const valBools: (boolean | null)[] = [];
  const valUuids: (string | null)[] = [];

  for (const field of meta.customFieldsBySlug.values()) {
    const raw = values[field.slug];
    if (field.isIndexed) {
      fieldIds.push(field.id);
      if (raw === undefined || raw === null || raw === '') {
        valTexts.push(null);
        valNums.push(null);
        valTs.push(null);
        valBools.push(null);
        valUuids.push(null);
      } else if (['text', 'select', 'email', 'phone', 'url'].includes(field.fieldType)) {
        valTexts.push(String(raw));
        valNums.push(null);
        valTs.push(null);
        valBools.push(null);
        valUuids.push(null);
      } else if (['number', 'money'].includes(field.fieldType)) {
        valTexts.push(null);
        valNums.push(Number(raw));
        valTs.push(null);
        valBools.push(null);
        valUuids.push(null);
      } else if (['date', 'timestamptz'].includes(field.fieldType)) {
        valTexts.push(null);
        valNums.push(null);
        valTs.push(String(raw));
        valBools.push(null);
        valUuids.push(null);
      } else if (field.fieldType === 'boolean') {
        valTexts.push(null);
        valNums.push(null);
        valTs.push(null);
        valBools.push(Boolean(raw));
        valUuids.push(null);
      } else if (field.fieldType === 'uuid') {
        valTexts.push(null);
        valNums.push(null);
        valTs.push(null);
        valBools.push(null);
        valUuids.push(String(raw));
      } else {
        valTexts.push(String(raw));
        valNums.push(null);
        valTs.push(null);
        valBools.push(null);
        valUuids.push(null);
      }
    }

    if (field.isUnique) {
      await client.query(
        `DELETE FROM public.crm_field_unique WHERE org_id = $1 AND object_id = $2 AND field_id = $3 AND record_id = $4`,
        [orgId, meta.objectId, field.id, recordId],
      );
      if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
        const norm = String(raw).trim().toLowerCase();
        await client.query(
          `INSERT INTO public.crm_field_unique (org_id, object_id, field_id, norm_value, record_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [orgId, meta.objectId, field.id, norm, recordId],
        );
      }
    }
  }

  if (fieldIds.length > 0) {
    await client.query(
      `INSERT INTO public.crm_field_index (org_id, object_id, field_id, record_id, val_text, val_num, val_ts, val_bool, val_uuid)
       SELECT $1, $2, u.field_id, $3, u.val_text, u.val_num, u.val_ts, u.val_bool, u.val_uuid
       FROM unnest($4::uuid[], $5::text[], $6::numeric[], $7::timestamptz[], $8::boolean[], $9::uuid[])
         AS u(field_id, val_text, val_num, val_ts, val_bool, val_uuid)
       ON CONFLICT (org_id, object_id, field_id, record_id)
       DO UPDATE SET
         val_text = EXCLUDED.val_text,
         val_num  = EXCLUDED.val_num,
         val_ts   = EXCLUDED.val_ts,
         val_bool = EXCLUDED.val_bool,
         val_uuid = EXCLUDED.val_uuid`,
      [orgId, meta.objectId, recordId, fieldIds, valTexts, valNums, valTs, valBools, valUuids],
    );
  }
}

async function enforceValidationAndStageGate(
  client: PoolClient,
  meta: LoadedObjectMeta,
  candidateRecord: Record<string, unknown>,
  opts: {
    recordId?: string | null;
    pipelineSlug?: string;
    targetStageSlug?: string;
    stageChanged?: boolean;
    hasApprovalWarrant?: boolean;
  } = {},
): Promise<{ requiresApproval: boolean }> {
  const kernel = await initKernel();
  const linkRoles: string[] = [];
  if (opts.recordId) {
    const lr = await client.query<{ role: string }>(
      `SELECT DISTINCT role FROM public.crm_record_links
       WHERE source_object_slug = $1 AND source_record_id = $2 AND role IS NOT NULL`,
      [meta.slug, opts.recordId],
    );
    for (const row of lr.rows) linkRoles.push(row.role);
  }

  const allViolations: GateViolation[] = [];
  let requiresApproval = false;

  // 1. Object-level required custom fields & validation rules
  const reqFields = [...meta.customFieldsBySlug.values()]
    .filter((f) => f.isRequired)
    .map((f) => f.slug);

  if (reqFields.length > 0 || meta.validationRules.length > 0) {
    const res = kernel.evaluateStageGate(
      {
        required_fields: reqFields,
        required_link_roles: [],
        rules: meta.validationRules,
        requires_approval: false,
      },
      candidateRecord,
      linkRoles,
    );
    allViolations.push(...res.violations);
  }

  // 2. Stage-Gate Blueprint check on deal stage transitions
  if (meta.slug === 'deal' && opts.stageChanged && opts.pipelineSlug && opts.targetStageSlug) {
    const stageRes = await client.query<{ stage_gate_json: StageGateSpec | null }>(
      `SELECT s.stage_gate_json
       FROM public.crm_pipeline_stages s
       JOIN public.crm_pipelines p ON p.org_id = s.org_id AND p.id = s.pipeline_id
       WHERE p.slug = $1 AND s.slug = $2`,
      [opts.pipelineSlug, opts.targetStageSlug],
    );
    const gate = stageRes.rows[0]?.stage_gate_json;
    if (gate && Object.keys(gate).length > 0) {
      const gateRes = kernel.evaluateStageGate(gate, candidateRecord, linkRoles);
      allViolations.push(...gateRes.violations);
      requiresApproval = gateRes.requires_approval;
    }
  }

  if (allViolations.length > 0) {
    throw new CrmDomainError(
      422,
      'VALIDATION_OR_STAGE_GATE_FAILED',
      allViolations.map((v) => v.message).join('; '),
      { violations: allViolations },
    );
  }

  if (requiresApproval && !opts.hasApprovalWarrant) {
    throw new CrmDomainError(
      403,
      'APPROVAL_REQUIRED',
      `Transition into stage '${opts.targetStageSlug}' requires a verified Action Ledger approval warrant`,
      { stage_slug: opts.targetStageSlug, requires_approval: true },
    );
  }

  return { requiresApproval };
}

export class CrmRepository {
  readonly pool: Pool;
  constructor(pool: Pool) {
    this.pool = pool;
  }

  async getLatestConfig(orgId: string): Promise<{ revision: string; content_sha256: string; pack: CrmConfigPack } | null> {
    return withOrgTx(this.pool, orgId, async (client) => {
      const res = await client.query<{
        revision: string;
        content_sha256: string;
        snapshot_json: CrmConfigPack;
      }>(
        `SELECT revision, content_sha256, snapshot_json
         FROM public.crm_config_revisions
         ORDER BY applied_at DESC, id DESC
         LIMIT 1`,
      );
      const row = res.rows[0];
      return row
        ? { revision: row.revision, content_sha256: row.content_sha256, pack: row.snapshot_json }
        : null;
    });
  }

  async applyConfigPack(
    ctx: ActorContext,
    rawPack: unknown,
    opts: {
      dryRun?: boolean;
      prune?: boolean;
      expectedRevision?: string | null;
      expectedPlanHash?: string | null;
    } = {},
  ): Promise<{ applied: boolean; plan: ConfigPlan; revision: string | null }> {
    const dryRun = opts.dryRun ?? true;
    const prune = opts.prune ?? false;

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const curRes = await client.query<{
        revision: string;
        snapshot_json: CrmConfigPack;
      }>(
        `SELECT revision, snapshot_json FROM public.crm_config_revisions ORDER BY applied_at DESC, id DESC LIMIT 1`,
      );
      const current = curRes.rows[0] ?? null;

      if (opts.expectedRevision !== undefined && (current?.revision ?? null) !== opts.expectedRevision) {
        throw new CrmDomainError(
          409,
          'REVISION_CONFLICT',
          `Expected revision '${opts.expectedRevision}', but current revision is '${current?.revision ?? 'null'}'`,
        );
      }

      const planned = await planConfigApply(current?.snapshot_json ?? null, rawPack, {
        prune,
        dryRun,
        currentRevision: current?.revision ?? null,
      });
      if (!planned.ok) {
        throw new CrmDomainError(422, 'INVALID_CONFIG_PACK', 'Config pack validation failed', {
          errors: planned.errors,
        });
      }

      if (opts.expectedPlanHash && opts.expectedPlanHash !== planned.plan.plan_hash) {
        throw new CrmDomainError(
          409,
          'PLAN_HASH_MISMATCH',
          `Expected plan_hash '${opts.expectedPlanHash}', computed '${planned.plan.plan_hash}'`,
        );
      }

      if (dryRun) {
        return { applied: false, plan: planned.plan, revision: current?.revision ?? null };
      }

      const { resources } = planned.pack;

      // 1. Upsert objects & fields
      for (const obj of resources.objects) {
        const storageTable =
          obj.kind === 'custom'
            ? 'crm_custom_records'
            : obj.slug === 'company'
              ? 'crm_companies'
              : obj.slug === 'person'
                ? 'crm_people'
                : obj.slug === 'deal'
                  ? 'crm_deals'
                  : 'crm_custom_records';

        const objRow = await client.query<{ id: string }>(
          `INSERT INTO public.crm_object_definitions
            (org_id, slug, singular_name, plural_name, kind, storage_table, validation_rules_json)
           VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
           ON CONFLICT (org_id, slug) DO UPDATE SET
             singular_name = EXCLUDED.singular_name,
             plural_name = EXCLUDED.plural_name,
             validation_rules_json = EXCLUDED.validation_rules_json,
             version = public.crm_object_definitions.version + 1,
             updated_at = now()
           RETURNING id`,
          [
            ctx.orgId,
            obj.slug,
            obj.singular_name,
            obj.plural_name,
            obj.kind,
            storageTable,
            JSON.stringify(obj.validation_rules ?? []),
          ],
        );
        const objectId = objRow.rows[0]!.id;

        for (const f of obj.fields) {
          await client.query(
            `INSERT INTO public.crm_field_definitions
              (org_id, object_id, slug, label, field_type, is_required, is_unique, is_indexed, pii_class, formula_expr, config_json)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
             ON CONFLICT (org_id, object_id, slug) DO UPDATE SET
               label = EXCLUDED.label,
               field_type = EXCLUDED.field_type,
               is_required = EXCLUDED.is_required,
               is_unique = EXCLUDED.is_unique,
               is_indexed = EXCLUDED.is_indexed,
               pii_class = EXCLUDED.pii_class,
               formula_expr = EXCLUDED.formula_expr,
               config_json = EXCLUDED.config_json,
               updated_at = now()`,
            [
              ctx.orgId,
              objectId,
              f.slug,
              f.label,
              f.field_type,
              f.is_required,
              f.is_unique,
              f.is_indexed,
              f.pii_class,
              f.formula_expr ?? null,
              JSON.stringify(f.options ? { options: f.options } : {}),
            ],
          );
        }
      }

      // 2. Upsert relations
      for (const rel of resources.relations) {
        await client.query(
          `INSERT INTO public.crm_relation_definitions
            (org_id, slug, source_object_slug, target_object_slug, cardinality, role_enum_json, inverse_slug)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
           ON CONFLICT (org_id, slug) DO UPDATE SET
             source_object_slug = EXCLUDED.source_object_slug,
             target_object_slug = EXCLUDED.target_object_slug,
             cardinality = EXCLUDED.cardinality,
             role_enum_json = EXCLUDED.role_enum_json,
             inverse_slug = EXCLUDED.inverse_slug`,
          [
            ctx.orgId,
            rel.slug,
            rel.source_object,
            rel.target_object,
            rel.cardinality,
            JSON.stringify(rel.roles),
            rel.inverse_slug ?? null,
          ],
        );
      }

      // 3. Upsert pipelines & stages (with Stage-Gate Blueprints)
      for (const pip of resources.pipelines) {
        const pipRow = await client.query<{ id: string }>(
          `INSERT INTO public.crm_pipelines (org_id, slug, name, is_default)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (org_id, slug) DO UPDATE SET
             name = EXCLUDED.name,
             is_default = EXCLUDED.is_default,
             updated_at = now()
           RETURNING id`,
          [ctx.orgId, pip.slug, pip.name, pip.is_default],
        );
        const pipelineId = pipRow.rows[0]!.id;
        for (const st of pip.stages) {
          await client.query(
            `INSERT INTO public.crm_pipeline_stages
              (org_id, pipeline_id, slug, name, position, probability_bps, stage_category, rotting_days, stage_gate_json)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
             ON CONFLICT (org_id, pipeline_id, slug) DO UPDATE SET
               name = EXCLUDED.name,
               position = EXCLUDED.position,
               probability_bps = EXCLUDED.probability_bps,
               stage_category = EXCLUDED.stage_category,
               rotting_days = EXCLUDED.rotting_days,
               stage_gate_json = EXCLUDED.stage_gate_json`,
            [
              ctx.orgId,
              pipelineId,
              st.slug,
              st.name,
              st.position,
              st.probability_bps,
              st.stage_category,
              st.rotting_days ?? null,
              JSON.stringify(st.stage_gate ?? {}),
            ],
          );
        }
      }

      // 4. Upsert views, lists, teams
      for (const v of resources.views) {
        await client.query(
          `INSERT INTO public.crm_views (org_id, slug, name, object_slug, view_type, filter_ast_json, sort_json, visibility)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
           ON CONFLICT (org_id, slug) DO UPDATE SET
             name = EXCLUDED.name,
             view_type = EXCLUDED.view_type,
             filter_ast_json = EXCLUDED.filter_ast_json,
             sort_json = EXCLUDED.sort_json,
             visibility = EXCLUDED.visibility,
             updated_at = now()`,
          [
            ctx.orgId,
            v.slug,
            v.name,
            v.object_slug,
            v.view_type,
            v.filter_ast ? JSON.stringify(v.filter_ast) : null,
            v.sort ? JSON.stringify(v.sort) : null,
            v.visibility,
          ],
        );
      }

      for (const l of resources.lists) {
        await client.query(
          `INSERT INTO public.crm_lists (org_id, slug, name, target_object_slug)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (org_id, slug) DO UPDATE SET name = EXCLUDED.name`,
          [ctx.orgId, l.slug, l.name, l.target_object],
        );
      }

      for (const t of resources.teams) {
        await client.query(
          `INSERT INTO public.crm_teams (org_id, slug, name, territory_filter_ast_json)
           VALUES ($1, $2, $3, $4::jsonb)
           ON CONFLICT (org_id, slug) DO UPDATE SET
             name = EXCLUDED.name,
             territory_filter_ast_json = EXCLUDED.territory_filter_ast_json`,
          [
            ctx.orgId,
            t.slug,
            t.name,
            t.territory_filter_ast ? JSON.stringify(t.territory_filter_ast) : null,
          ],
        );
      }

      // 5. Append immutable config revision
      await client.query(
        `INSERT INTO public.crm_config_revisions (org_id, revision, plan_hash, content_sha256, snapshot_json, applied_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
        [
          ctx.orgId,
          planned.plan.to_revision,
          planned.plan.plan_hash,
          planned.plan.content_sha256,
          JSON.stringify(planned.pack),
          ctx.actorId,
        ],
      );

      return { applied: true, plan: planned.plan, revision: planned.plan.to_revision };
    });
  }

  async queryRecords(
    ctx: ActorContext,
    objectSlug: string,
    opts: {
      filter?: FilterNode | null;
      sort?: SortSpec | null;
      cursor?: CursorSpec | null;
      limit?: number;
    } = {},
  ): Promise<{ rows: Record<string, unknown>[]; nextCursor: CursorSpec | null; sql: string }> {
    const kernel = await initKernel();
    const limit = opts.limit ?? 50;
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const meta = await loadObjectMeta(client, objectSlug);
      if (!meta) {
        throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);
      }
      const visibility: VisibilityContext = {
        actor_id: ctx.actorId,
        role: ctx.role,
        team_ids: ctx.teamIds ?? [],
      };
      const compiled = kernel.compileViewQuery({
        schema: meta.kernelSchema,
        filter: opts.filter ?? null,
        sort: opts.sort ?? null,
        cursor: opts.cursor ?? null,
        visibility,
        limit,
      });
      const res = await client.query<Record<string, unknown>>(compiled.sql, compiled.params);
      const last = res.rows.at(-1);
      const sortKey = opts.sort?.field ?? 'created_at';
      const nextCursor: CursorSpec | null =
        res.rows.length === limit && last
          ? {
              sort_value: '_sort_val' in last ? last._sort_val : last[sortKey],
              record_id: String(last.id),
            }
          : null;
      return { rows: res.rows, nextCursor, sql: compiled.sql };
    });
  }

  async getRecord(
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
  ): Promise<{ record: Record<string, unknown>; redirectedFrom: string | null }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      return this.getRecordTx(client, ctx, objectSlug, recordId);
    });
  }

  private async getRecordTx(
    client: PoolClient,
    _ctx: ActorContext,
    objectSlug: string,
    recordId: string,
  ): Promise<{ record: Record<string, unknown>; redirectedFrom: string | null }> {
    const meta = await loadObjectMeta(client, objectSlug);
    if (!meta) throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);

    let targetId = recordId;
    let redirectedFrom: string | null = null;

    // Follow merge redirects transparently (max 5 hops to prevent loops)
    for (let hop = 0; hop < 5; hop++) {
      const red = await client.query<{ merged_into_id: string }>(
        `SELECT merged_into_id FROM public.crm_record_redirects
         WHERE object_slug = $1 AND merged_from_id = $2`,
        [objectSlug, targetId],
      );
      if (red.rows[0]) {
        if (!redirectedFrom) redirectedFrom = recordId;
        targetId = red.rows[0].merged_into_id;
      } else {
        break;
      }
    }

    const res =
      meta.kind === 'custom'
        ? await client.query<Record<string, unknown>>(
            `SELECT * FROM public.crm_custom_records WHERE object_id = $1 AND id = $2 AND archived_at IS NULL`,
            [meta.objectId, targetId],
          )
        : await client.query<Record<string, unknown>>(
            `SELECT * FROM public.${meta.storageTable} WHERE id = $1`,
            [targetId],
          );

    const row = res.rows[0];
    if (!row || row.archived_at) {
      throw new CrmDomainError(404, 'RECORD_NOT_FOUND', `${objectSlug} '${recordId}' not found`);
    }
    return { record: hydrateNumericCols(row), redirectedFrom };
  }

  async createRecord(
    ctx: ActorContext,
    objectSlug: string,
    data: Record<string, unknown>,
    opts: { hasApprovalWarrant?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      return this.createRecordTx(client, ctx, objectSlug, data, opts);
    });
  }

  private async createRecordTx(
    client: PoolClient,
    ctx: ActorContext,
    objectSlug: string,
    data: Record<string, unknown>,
    opts: { hasApprovalWarrant?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const meta = await loadObjectMeta(client, objectSlug);
    if (!meta) throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);

    if (objectSlug === 'company') {
      const domainNorm = normalizeDomain(data.domain_norm ?? data.domain);
      await enforceValidationAndStageGate(client, meta, { ...data, domain_norm: domainNorm });
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_companies
          (org_id, name, domain_norm, parent_company_id, industry, arr_cents, currency, owner_id, team_id, visibility_scope, lifecycle_stage, commerce_company_id, cdp_account_id, custom_fields)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)
         RETURNING *`,
        [
          ctx.orgId,
          String(data.name ?? 'Untitled Company'),
          domainNorm,
          data.parent_company_id ?? null,
          data.industry ?? null,
          data.arr_cents ?? null,
          String(data.currency ?? 'USD'),
          data.owner_id ?? ctx.actorId,
          data.team_id ?? null,
          String(data.visibility_scope ?? 'org'),
          String(data.lifecycle_stage ?? 'prospect'),
          data.commerce_company_id ?? null,
          data.cdp_account_id ?? null,
          JSON.stringify(data.custom_fields ?? {}),
        ],
      );
      const row = res.rows[0]!;
      await appendAuditEvent(client, ctx, 'company', String(row.id), 'record.created', computeFieldDiff(null, row));
      return row;
    }

    if (objectSlug === 'person') {
      const emailNorm = normalizeEmail(data.primary_email_norm ?? data.email);
      await enforceValidationAndStageGate(client, meta, { ...data, primary_email_norm: emailNorm });
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_people
          (org_id, first_name, last_name, primary_email_norm, title, company_id, owner_id, team_id, visibility_scope, relationship_score, cdp_profile_id, custom_fields)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb)
         RETURNING *`,
        [
          ctx.orgId,
          data.first_name ?? null,
          data.last_name ?? null,
          emailNorm,
          data.title ?? null,
          data.company_id ?? null,
          data.owner_id ?? ctx.actorId,
          data.team_id ?? null,
          String(data.visibility_scope ?? 'org'),
          Number(data.relationship_score ?? 0),
          data.cdp_profile_id ?? null,
          JSON.stringify(data.custom_fields ?? {}),
        ],
      );
      const row = res.rows[0]!;
      await appendAuditEvent(client, ctx, 'person', String(row.id), 'record.created', computeFieldDiff(null, row));
      return row;
    }

    if (objectSlug === 'deal') {
      const pipelineSlug = String(data.pipeline_slug ?? 'sales');
      const stageSlug = String(data.stage_slug ?? 'qualification');
      await enforceValidationAndStageGate(client, meta, data, {
        pipelineSlug,
        targetStageSlug: stageSlug,
        stageChanged: false,
        hasApprovalWarrant: opts.hasApprovalWarrant,
      });
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_deals
          (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, close_date, company_id, primary_person_id, owner_id, team_id, visibility_scope, store_id, custom_fields)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb)
         RETURNING *`,
        [
          ctx.orgId,
          String(data.title ?? 'Untitled Deal'),
          pipelineSlug,
          stageSlug,
          String(data.status ?? 'open'),
          Number(data.amount_cents ?? 0),
          String(data.currency ?? 'USD'),
          Number(data.probability_bps ?? 2500),
          data.close_date ?? null,
          data.company_id ?? null,
          data.primary_person_id ?? null,
          data.owner_id ?? ctx.actorId,
          data.team_id ?? null,
          String(data.visibility_scope ?? 'org'),
          data.store_id ?? null,
          JSON.stringify(data.custom_fields ?? {}),
        ],
      );
      const row = res.rows[0]!;
      await appendAuditEvent(client, ctx, 'deal', String(row.id), 'record.created', computeFieldDiff(null, row));
      return row;
    }

    if (meta.kind === 'custom' && meta.objectId) {
      const values = (data.values_json && typeof data.values_json === 'object'
        ? (data.values_json as Record<string, unknown>)
        : Object.fromEntries(
            Object.entries(data).filter(
              ([k]) => !['display_name', 'owner_id', 'team_id', 'visibility_scope'].includes(k),
            ),
          ));
      await enforceValidationAndStageGate(client, meta, values);
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_custom_records
          (org_id, object_id, display_name, owner_id, team_id, visibility_scope, values_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
         RETURNING *`,
        [
          ctx.orgId,
          meta.objectId,
          String(data.display_name ?? values.name ?? values.contract_code ?? `${objectSlug} record`),
          data.owner_id ?? ctx.actorId,
          data.team_id ?? null,
          String(data.visibility_scope ?? 'org'),
          JSON.stringify(values),
        ],
      );
      const row = res.rows[0]!;
      await syncCustomFieldIndexes(client, ctx.orgId, meta, String(row.id), values);
      await appendAuditEvent(client, ctx, objectSlug, String(row.id), 'record.created', computeFieldDiff(null, values));
      return row;
    }

    throw new CrmDomainError(400, 'UNSUPPORTED_OBJECT', `Cannot create record for '${objectSlug}'`);
  }

  async updateRecord(
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
    patch: Record<string, unknown>,
    opts: { hasApprovalWarrant?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      return this.updateRecordTx(client, ctx, objectSlug, recordId, patch, opts);
    });
  }

  private async updateRecordTx(
    client: PoolClient,
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
    patch: Record<string, unknown>,
    opts: { hasApprovalWarrant?: boolean } = {},
  ): Promise<Record<string, unknown>> {
    const meta = await loadObjectMeta(client, objectSlug);
    if (!meta) throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);

    const { record: existing } = await this.getRecordTx(client, ctx, objectSlug, recordId);
    const id = String(existing.id);

    if (objectSlug === 'deal') {
      const merged: Record<string, unknown> = hydrateNumericCols({ ...existing, ...patch });
      const stageChanged = patch.stage_slug !== undefined && patch.stage_slug !== existing.stage_slug;
      await enforceValidationAndStageGate(client, meta, merged, {
        recordId: id,
        pipelineSlug: String(merged.pipeline_slug),
        targetStageSlug: String(merged.stage_slug),
        stageChanged,
        hasApprovalWarrant: opts.hasApprovalWarrant,
      });

      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_deals SET
           title = $2,
           pipeline_slug = $3,
           stage_slug = $4,
           status = $5,
           amount_cents = $6,
           currency = $7,
           probability_bps = $8,
           close_date = $9,
           loss_reason_code = $10,
           company_id = $11,
           primary_person_id = $12,
           owner_id = $13,
           team_id = $14,
           visibility_scope = $15,
           stage_entered_at = CASE WHEN $16::boolean THEN now() ELSE stage_entered_at END,
           custom_fields = $17::jsonb,
           updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          id,
          String(merged.title),
          String(merged.pipeline_slug),
          String(merged.stage_slug),
          String(merged.status),
          Number(merged.amount_cents),
          String(merged.currency),
          Number(merged.probability_bps),
          merged.close_date ?? null,
          merged.loss_reason_code ?? null,
          merged.company_id ?? null,
          merged.primary_person_id ?? null,
          merged.owner_id ?? null,
          merged.team_id ?? null,
          String(merged.visibility_scope ?? 'org'),
          stageChanged,
          JSON.stringify(merged.custom_fields ?? {}),
        ],
      );
      const updated = res.rows[0]!;
      await appendAuditEvent(
        client,
        ctx,
        'deal',
        id,
        stageChanged ? 'deal.stage_changed' : 'record.updated',
        computeFieldDiff(existing, updated),
      );
      return updated;
    }

    if (objectSlug === 'company') {
      const domainNorm =
        patch.domain_norm !== undefined || patch.domain !== undefined
          ? normalizeDomain(patch.domain_norm ?? patch.domain)
          : existing.domain_norm;
      const merged: Record<string, unknown> = { ...existing, ...patch, domain_norm: domainNorm };
      await enforceValidationAndStageGate(client, meta, merged, { recordId: id });
      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_companies SET
           name = $2, domain_norm = $3, industry = $4, arr_cents = $5,
           owner_id = $6, team_id = $7, visibility_scope = $8, lifecycle_stage = $9,
           custom_fields = $10::jsonb, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [
          id,
          String(merged.name),
          domainNorm ?? null,
          merged.industry ?? null,
          merged.arr_cents ?? null,
          merged.owner_id ?? null,
          merged.team_id ?? null,
          String(merged.visibility_scope ?? 'org'),
          String(merged.lifecycle_stage ?? 'prospect'),
          JSON.stringify(merged.custom_fields ?? {}),
        ],
      );
      const updated = res.rows[0]!;
      await appendAuditEvent(client, ctx, 'company', id, 'record.updated', computeFieldDiff(existing, updated));
      return updated;
    }

    if (objectSlug === 'person') {
      const emailNorm =
        patch.primary_email_norm !== undefined || patch.email !== undefined
          ? normalizeEmail(patch.primary_email_norm ?? patch.email)
          : existing.primary_email_norm;
      const merged: Record<string, unknown> = { ...existing, ...patch, primary_email_norm: emailNorm };
      await enforceValidationAndStageGate(client, meta, merged, { recordId: id });
      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_people SET
           first_name = $2, last_name = $3, primary_email_norm = $4, title = $5,
           company_id = $6, owner_id = $7, team_id = $8, visibility_scope = $9,
           relationship_score = $10, custom_fields = $11::jsonb, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [
          id,
          merged.first_name ?? null,
          merged.last_name ?? null,
          emailNorm ?? null,
          merged.title ?? null,
          merged.company_id ?? null,
          merged.owner_id ?? null,
          merged.team_id ?? null,
          String(merged.visibility_scope ?? 'org'),
          Number(merged.relationship_score ?? 0),
          JSON.stringify(merged.custom_fields ?? {}),
        ],
      );
      const updated = res.rows[0]!;
      await appendAuditEvent(client, ctx, 'person', id, 'record.updated', computeFieldDiff(existing, updated));
      return updated;
    }

    if (meta.kind === 'custom' && meta.objectId) {
      const curVals = (existing.values_json as Record<string, unknown>) ?? {};
      const patchVals =
        patch.values_json && typeof patch.values_json === 'object'
          ? (patch.values_json as Record<string, unknown>)
          : Object.fromEntries(
              Object.entries(patch).filter(
                ([k]) => !['display_name', 'owner_id', 'team_id', 'visibility_scope'].includes(k),
              ),
            );
      const nextVals = { ...curVals, ...patchVals };
      await enforceValidationAndStageGate(client, meta, nextVals, { recordId: id });
      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_custom_records SET
           display_name = $2, owner_id = $3, team_id = $4, visibility_scope = $5,
           values_json = $6::jsonb, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [
          id,
          String(patch.display_name ?? existing.display_name),
          patch.owner_id !== undefined ? patch.owner_id : existing.owner_id,
          patch.team_id !== undefined ? patch.team_id : existing.team_id,
          String(patch.visibility_scope ?? existing.visibility_scope ?? 'org'),
          JSON.stringify(nextVals),
        ],
      );
      const updated = res.rows[0]!;
      await syncCustomFieldIndexes(client, ctx.orgId, meta, id, nextVals);
      await appendAuditEvent(client, ctx, objectSlug, id, 'record.updated', computeFieldDiff(curVals, nextVals));
      return updated;
    }

    throw new CrmDomainError(400, 'UNSUPPORTED_OBJECT', `Cannot update '${objectSlug}'`);
  }

  async upsertByUniqueField(
    ctx: ActorContext,
    objectSlug: string,
    uniqueField: string,
    rawValue: string,
    data: Record<string, unknown>,
  ): Promise<{ action: 'created' | 'updated'; record: Record<string, unknown> }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      return this.upsertByUniqueFieldTx(client, ctx, objectSlug, uniqueField, rawValue, data);
    });
  }

  private async upsertByUniqueFieldTx(
    client: PoolClient,
    ctx: ActorContext,
    objectSlug: string,
    uniqueField: string,
    rawValue: string,
    data: Record<string, unknown>,
  ): Promise<{ action: 'created' | 'updated'; record: Record<string, unknown> }> {
    const meta = await loadObjectMeta(client, objectSlug);
    if (!meta) throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);

    if (objectSlug === 'company' && (uniqueField === 'domain_norm' || uniqueField === 'domain')) {
      const norm = normalizeDomain(rawValue);
      if (!norm) throw new CrmDomainError(422, 'INVALID_UNIQUE_VALUE', `Invalid domain '${rawValue}'`);
      const found = await client.query<{ id: string }>(
        `SELECT id FROM public.crm_companies WHERE domain_norm = $1 AND archived_at IS NULL LIMIT 1`,
        [norm],
      );
      if (found.rows[0]) {
        const record = await this.updateRecordTx(client, ctx, 'company', found.rows[0].id, { ...data, domain_norm: norm });
        return { action: 'updated', record };
      }
      const record = await this.createRecordTx(client, ctx, 'company', { ...data, domain_norm: norm });
      return { action: 'created', record };
    }

    if (objectSlug === 'person' && (uniqueField === 'primary_email_norm' || uniqueField === 'email')) {
      const norm = normalizeEmail(rawValue);
      if (!norm) throw new CrmDomainError(422, 'INVALID_UNIQUE_VALUE', `Invalid email '${rawValue}'`);
      const found = await client.query<{ id: string }>(
        `SELECT id FROM public.crm_people WHERE primary_email_norm = $1 AND archived_at IS NULL LIMIT 1`,
        [norm],
      );
      if (found.rows[0]) {
        const record = await this.updateRecordTx(client, ctx, 'person', found.rows[0].id, { ...data, primary_email_norm: norm });
        return { action: 'updated', record };
      }
      const record = await this.createRecordTx(client, ctx, 'person', { ...data, primary_email_norm: norm });
      return { action: 'created', record };
    }

    if (meta.kind === 'custom' && meta.objectId) {
      const fieldMeta = meta.customFieldsBySlug.get(uniqueField);
      if (!fieldMeta || !fieldMeta.isUnique) {
        throw new CrmDomainError(422, 'FIELD_NOT_UNIQUE', `Field '${uniqueField}' is not a unique field on '${objectSlug}'`);
      }
      const norm = rawValue.trim().toLowerCase();
      const found = await client.query<{ record_id: string }>(
        `SELECT record_id FROM public.crm_field_unique WHERE object_id = $1 AND field_id = $2 AND norm_value = $3 LIMIT 1`,
        [meta.objectId, fieldMeta.id, norm],
      );
      const mergedData = { ...data, [uniqueField]: rawValue };
      if (found.rows[0]) {
        const record = await this.updateRecordTx(client, ctx, objectSlug, found.rows[0].record_id, mergedData);
        return { action: 'updated', record };
      }
      const record = await this.createRecordTx(client, ctx, objectSlug, mergedData);
      return { action: 'created', record };
    }

    throw new CrmDomainError(422, 'UNSUPPORTED_UPSERT_FIELD', `Cannot upsert '${objectSlug}' by '${uniqueField}'`);
  }

  /**
   * Duplicate-safe Batch Upsert (fixes HubSpot's intra-batch DUPLICATE_ID 400 failure):
   * deterministically coalesces duplicate normalized keys in order within one transaction.
   */
  async batchUpsert(
    ctx: ActorContext,
    objectSlug: string,
    uniqueField: string,
    records: Record<string, unknown>[],
  ): Promise<{
    coalescedInputCount: number;
    results: Array<{ key: string; action: 'created' | 'updated'; id: string }>;
  }> {
    const coalesced = new Map<string, { raw: string; merged: Record<string, unknown> }>();
    for (const rec of records) {
      const rawVal = rec[uniqueField];
      if (typeof rawVal !== 'string' || !rawVal.trim()) {
        throw new CrmDomainError(422, 'MISSING_UNIQUE_FIELD', `Every batch record must provide string '${uniqueField}'`);
      }
      const normKey =
        uniqueField === 'domain_norm' || uniqueField === 'domain'
          ? (normalizeDomain(rawVal) ?? rawVal.trim().toLowerCase())
          : rawVal.trim().toLowerCase();
      const prev = coalesced.get(normKey);
      coalesced.set(normKey, {
        raw: rawVal,
        merged: prev ? { ...prev.merged, ...rec } : { ...rec },
      });
    }

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const results: Array<{ key: string; action: 'created' | 'updated'; id: string }> = [];
      for (const [key, entry] of coalesced) {
        const out = await this.upsertByUniqueFieldTx(
          client,
          ctx,
          objectSlug,
          uniqueField,
          entry.raw,
          entry.merged,
        );
        results.push({ key, action: out.action, id: String(out.record.id) });
      }
      return { coalescedInputCount: records.length - coalesced.size, results };
    });
  }

  /**
   * Atomic Composite Multi-Object Write (Salesforce Composite + Zoho rollback_on_fail):
   * executes up to 25 dependent operations with `@refId.field` substitution in ONE Postgres transaction.
   */
  async executeComposite(
    ctx: ActorContext,
    req: CompositeRequest,
  ): Promise<{ results: Record<string, Record<string, unknown>> }> {
    const resolveRefs = (
      val: unknown,
      results: Record<string, Record<string, unknown>>,
    ): unknown => {
      if (typeof val === 'string' && val.startsWith('@')) {
        const dot = val.indexOf('.');
        const refId = dot === -1 ? val.slice(1) : val.slice(1, dot);
        const field = dot === -1 ? 'id' : val.slice(dot + 1);
        const target = results[refId];
        if (!target || !(field in target)) {
          throw new CrmDomainError(422, 'UNRESOLVED_COMPOSITE_REF', `Composite reference '${val}' could not be resolved`);
        }
        return target[field];
      }
      if (Array.isArray(val)) return val.map((item) => resolveRefs(item, results));
      if (val && typeof val === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          out[k] = resolveRefs(v, results);
        }
        return out;
      }
      return val;
    };

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const results: Record<string, Record<string, unknown>> = {};
      for (const op of req.operations) {
        const resolvedData = resolveRefs(op.data, results) as Record<string, unknown>;
        if (op.op === 'create') {
          if (!op.object) throw new CrmDomainError(422, 'MISSING_OBJECT', `Op '${op.refId}' requires object`);
          results[op.refId] = await this.createRecordTx(client, ctx, op.object, resolvedData);
        } else if (op.op === 'upsert') {
          if (!op.object || !op.uniqueField) {
            throw new CrmDomainError(422, 'MISSING_UPSERT_FIELDS', `Op '${op.refId}' requires object and uniqueField`);
          }
          const rawVal = String(resolvedData[op.uniqueField] ?? '');
          const upserted = await this.upsertByUniqueFieldTx(
            client,
            ctx,
            op.object,
            op.uniqueField,
            rawVal,
            resolvedData,
          );
          results[op.refId] = upserted.record;
        } else if (op.op === 'update') {
          if (!op.object || !op.recordId) {
            throw new CrmDomainError(422, 'MISSING_UPDATE_TARGET', `Op '${op.refId}' requires object and recordId`);
          }
          const resolvedId = String(resolveRefs(op.recordId, results));
          results[op.refId] = await this.updateRecordTx(client, ctx, op.object, resolvedId, resolvedData);
        } else if (op.op === 'link') {
          results[op.refId] = await this.createLinkTx(client, ctx, {
            relation_slug: String(resolvedData.relation_slug),
            source_object_slug: String(resolvedData.source_object_slug),
            source_record_id: String(resolvedData.source_record_id),
            target_object_slug: String(resolvedData.target_object_slug),
            target_record_id: String(resolvedData.target_record_id),
            role: resolvedData.role ? String(resolvedData.role) : undefined,
            metadata: (resolvedData.metadata as Record<string, unknown>) ?? {},
          });
        }
      }
      return { results };
    });
  }

  async createLink(
    ctx: ActorContext,
    input: {
      relation_slug: string;
      source_object_slug: string;
      source_record_id: string;
      target_object_slug: string;
      target_record_id: string;
      role?: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => this.createLinkTx(client, ctx, input));
  }

  private async createLinkTx(
    client: PoolClient,
    ctx: ActorContext,
    input: {
      relation_slug: string;
      source_object_slug: string;
      source_record_id: string;
      target_object_slug: string;
      target_record_id: string;
      role?: string;
      metadata?: Record<string, unknown>;
    },
  ): Promise<Record<string, unknown>> {
    const res = await client.query<Record<string, unknown>>(
      `INSERT INTO public.crm_record_links
        (org_id, relation_slug, source_object_slug, source_record_id, target_object_slug, target_record_id, role, metadata_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
       ON CONFLICT (org_id, relation_slug, source_record_id, target_record_id)
       DO UPDATE SET role = EXCLUDED.role, metadata_json = EXCLUDED.metadata_json
       RETURNING *`,
      [
        ctx.orgId,
        input.relation_slug,
        input.source_object_slug,
        input.source_record_id,
        input.target_object_slug,
        input.target_record_id,
        input.role ?? null,
        JSON.stringify(input.metadata ?? {}),
      ],
    );
    return res.rows[0]!;
  }

  /**
   * Merge loser record into winner record, repoint links & activities, and persist redirect tombstone.
   */
  async mergeRecords(
    ctx: ActorContext,
    objectSlug: string,
    winnerId: string,
    loserId: string,
    reason?: string,
  ): Promise<{ winnerId: string; loserId: string; redirectRecorded: boolean }> {
    if (winnerId === loserId) {
      throw new CrmDomainError(422, 'SAME_RECORD_MERGE', 'Cannot merge a record into itself');
    }
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const meta = await loadObjectMeta(client, objectSlug);
      if (!meta) throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);

      await this.getRecordTx(client, ctx, objectSlug, winnerId);
      await this.getRecordTx(client, ctx, objectSlug, loserId);

      // Re-point outgoing/incoming record links (skipping duplicate edges)
      await client.query(
        `DELETE FROM public.crm_record_links l
         WHERE l.source_object_slug = $1 AND l.source_record_id = $2
           AND EXISTS (
             SELECT 1 FROM public.crm_record_links w
             WHERE w.org_id = l.org_id AND w.relation_slug = l.relation_slug
               AND w.source_record_id = $3 AND w.target_record_id = l.target_record_id
           )`,
        [objectSlug, loserId, winnerId],
      );
      await client.query(
        `UPDATE public.crm_record_links SET source_record_id = $3
         WHERE source_object_slug = $1 AND source_record_id = $2`,
        [objectSlug, loserId, winnerId],
      );
      await client.query(
        `UPDATE public.crm_record_links SET target_record_id = $3
         WHERE target_object_slug = $1 AND target_record_id = $2
           AND NOT EXISTS (
             SELECT 1 FROM public.crm_record_links w
             WHERE w.org_id = public.crm_record_links.org_id
               AND w.relation_slug = public.crm_record_links.relation_slug
               AND w.source_record_id = public.crm_record_links.source_record_id
               AND w.target_record_id = $3
           )`,
        [objectSlug, loserId, winnerId],
      );

      // Re-point timeline activities
      await client.query(
        `UPDATE public.crm_activities SET record_id = $3
         WHERE object_slug = $1 AND record_id = $2`,
        [objectSlug, loserId, winnerId],
      );

      // Archive loser
      if (meta.kind === 'custom') {
        await client.query(
          `UPDATE public.crm_custom_records SET archived_at = now(), updated_at = now() WHERE id = $1`,
          [loserId],
        );
        await client.query(`DELETE FROM public.crm_field_unique WHERE record_id = $1`, [loserId]);
      } else {
        await client.query(
          `UPDATE public.${meta.storageTable} SET archived_at = now(), updated_at = now() WHERE id = $1`,
          [loserId],
        );
      }

      // Record redirect tombstone
      await client.query(
        `INSERT INTO public.crm_record_redirects (org_id, object_slug, merged_from_id, merged_into_id, reason, merged_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, object_slug, merged_from_id) DO UPDATE SET merged_into_id = EXCLUDED.merged_into_id`,
        [ctx.orgId, objectSlug, loserId, winnerId, reason ?? null, ctx.actorId],
      );

      await appendAuditEvent(client, ctx, objectSlug, winnerId, 'record.merged', {
        merged_from_id: loserId,
        reason: reason ?? null,
      });

      return { winnerId, loserId, redirectRecorded: true };
    });
  }

  async getRecordHistory(
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
    fieldFilter?: string,
  ): Promise<Record<string, unknown>[]> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const { record } = await this.getRecordTx(client, ctx, objectSlug, recordId);
      const res = await client.query<Record<string, unknown>>(
        `SELECT id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json, occurred_at
         FROM public.crm_audit_events
         WHERE object_slug = $1 AND record_id = $2
         ORDER BY occurred_at DESC, id DESC
         LIMIT 200`,
        [objectSlug, record.id],
      );
      if (!fieldFilter) return res.rows;
      return res.rows.filter((r) => {
        const changes = r.field_changes_json as Record<string, unknown> | null;
        return Boolean(changes && fieldFilter in changes);
      });
    });
  }

  async createQuote(
    ctx: ActorContext,
    dealId: string,
    input: {
      title: string;
      currency: string;
      price_list_ref?: string;
      expires_at?: string;
      recipient_email?: string;
      sync_to_deal?: boolean;
      line_items: Array<{
        name: string;
        sku?: string;
        quantity: number;
        unit_price_cents: number;
        discount_bps?: number;
        billing_interval?: string;
        commerce_variant_id?: string;
        selling_plan_id?: string;
      }>;
    },
  ): Promise<{ quote: Record<string, unknown>; line_items: Record<string, unknown>[] }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const { record: deal } = await this.getRecordTx(client, ctx, 'deal', dealId);
      const verRes = await client.query<{ next_ver: number }>(
        `SELECT COALESCE(MAX(version_num), 0)::int + 1 AS next_ver FROM public.crm_quotes WHERE deal_id = $1`,
        [deal.id],
      );
      const versionNum = verRes.rows[0]!.next_ver;

      let totalCents = 0;
      const computedItems = input.line_items.map((item) => {
        const discountBps = item.discount_bps ?? 0;
        const gross = item.quantity * item.unit_price_cents;
        const lineTotal = Math.round((gross * (10000 - discountBps)) / 10000);
        totalCents += lineTotal;
        return { ...item, discountBps, lineTotal };
      });

      const qRes = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_quotes
          (org_id, deal_id, version_num, title, status, price_list_ref, total_cents, currency, recipient_email, expires_at, synced_to_deal)
         VALUES ($1, $2, $3, $4, 'draft', $5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          ctx.orgId,
          deal.id,
          versionNum,
          input.title,
          input.price_list_ref ?? null,
          totalCents,
          input.currency,
          input.recipient_email ?? null,
          input.expires_at ?? null,
          input.sync_to_deal ?? true,
        ],
      );
      const quote = qRes.rows[0]!;

      const savedItems: Record<string, unknown>[] = [];
      for (const item of computedItems) {
        const li = await client.query<Record<string, unknown>>(
          `INSERT INTO public.crm_quote_line_items
            (org_id, quote_id, name, sku, quantity, unit_price_cents, discount_bps, line_total_cents, billing_interval, commerce_variant_id, selling_plan_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           RETURNING *`,
          [
            ctx.orgId,
            quote.id,
            item.name,
            item.sku ?? null,
            item.quantity,
            item.unit_price_cents,
            item.discountBps,
            item.lineTotal,
            item.billing_interval ?? 'one_time',
            item.commerce_variant_id ?? null,
            item.selling_plan_id ?? null,
          ],
        );
        savedItems.push(li.rows[0]!);
      }

      if (input.sync_to_deal ?? true) {
        await client.query(
          `UPDATE public.crm_deals SET amount_cents = $2, currency = $3, updated_at = now() WHERE id = $1`,
          [deal.id, totalCents, input.currency],
        );
      }

      await appendAuditEvent(client, ctx, 'quote', String(quote.id), 'quote.created', {
        deal_id: deal.id,
        version_num: versionNum,
        total_cents: totalCents,
        currency: input.currency,
      });

      return { quote, line_items: savedItems };
    });
  }

  async markQuoteIssued(
    ctx: ActorContext,
    quoteId: string,
    opts: {
      ledgerActionId: string;
      ledgerReceiptId: string;
      providerMessageId: string;
    },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_quotes SET
           status = 'sent',
           ledger_action_id = $2,
           ledger_receipt_id = $3,
           provider_message_id = $4,
           updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [quoteId, opts.ledgerActionId, opts.ledgerReceiptId, opts.providerMessageId],
      );
      const quote = res.rows[0];
      if (!quote) throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', `Quote '${quoteId}' not found`);

      await client.query(
        `INSERT INTO public.crm_activities
          (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id, ledger_action_id, ledger_receipt_id)
         VALUES ($1, 'deal', $2, 'quote_sent', $3, $4, $5, $6, $7)`,
        [
          ctx.orgId,
          quote.deal_id,
          `Issued Quote v${quote.version_num}: ${quote.title} (${quote.currency} ${(Number(quote.total_cents) / 100).toFixed(2)})`,
          ctx.actorKind,
          ctx.actorId,
          opts.ledgerActionId,
          opts.ledgerReceiptId,
        ],
      );

      await appendAuditEvent(client, ctx, 'quote', quoteId, 'quote.issued', {
        status: { before: 'draft', after: 'sent' },
        ledger_action_id: opts.ledgerActionId,
        ledger_receipt_id: opts.ledgerReceiptId,
        provider_message_id: opts.providerMessageId,
      });
      return quote;
    });
  }

  async getQuote(ctx: ActorContext, quoteId: string): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.crm_quotes WHERE id = $1`,
        [quoteId],
      );
      const row = res.rows[0];
      if (!row) throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', `Quote '${quoteId}' not found`);
      return row;
    });
  }

  async createBulkIngestJob(
    ctx: ActorContext,
    objectSlug: string,
    uniqueField: string,
    rows: Record<string, unknown>[],
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const jobRes = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_bulk_jobs (org_id, kind, object_slug, unique_field, status, created_by)
         VALUES ($1, 'ingest', $2, $3, 'running', $4)
         RETURNING *`,
        [ctx.orgId, objectSlug, uniqueField, ctx.actorId],
      );
      const job = jobRes.rows[0]!;
      let processed = 0;
      let failed = 0;
      const errors: Array<{ rowIndex: number; message: string }> = [];

      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        const sp = `bulk_row_${i}`;
        try {
          await client.query(`SAVEPOINT ${sp}`);
          const key = String(row[uniqueField] ?? '');
          await this.upsertByUniqueFieldTx(client, { ...ctx, sourceKind: 'bulk' }, objectSlug, uniqueField, key, row);
          await client.query(`RELEASE SAVEPOINT ${sp}`);
          processed++;
        } catch (err) {
          await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          failed++;
          errors.push({ rowIndex: i, message: err instanceof Error ? err.message : String(err) });
        }
      }

      const done = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_bulk_jobs SET
           status = 'completed',
           processed_rows = $2,
           failed_rows = $3,
           error_summary_json = $4::jsonb,
           finished_at = now()
         WHERE id = $1
         RETURNING *`,
        [job.id, processed, failed, JSON.stringify(errors.slice(0, 100))],
      );
      return done.rows[0]!;
    });
  }

  // =========================================================================
  // PHASE 1: METADATA, /TODAY BRIEFING, PIPELINE BOARD, UNIVERSAL 360 CONTEXT
  // =========================================================================

  async getMetadata(orgId: string): Promise<{
    objects: Array<Record<string, unknown>>;
    relations: Array<Record<string, unknown>>;
    pipelines: Array<Record<string, unknown>>;
    views: Array<Record<string, unknown>>;
    lists: Array<Record<string, unknown>>;
    teams: Array<Record<string, unknown>>;
  }> {
    return withOrgTx(this.pool, orgId, async (client) => {
      const objs = await client.query<Record<string, unknown>>(
        `SELECT id, slug, singular_name, plural_name, kind, storage_table, validation_rules_json, version
         FROM public.crm_object_definitions WHERE is_active = true ORDER BY kind DESC, slug ASC`,
      );
      const fields = await client.query<Record<string, unknown>>(
        `SELECT id, object_id, slug, label, field_type, is_required, is_unique, is_indexed, pii_class, formula_expr, config_json
         FROM public.crm_field_definitions ORDER BY slug ASC`,
      );
      const rels = await client.query<Record<string, unknown>>(
        `SELECT id, slug, source_object_slug, target_object_slug, cardinality, role_enum_json, inverse_slug
         FROM public.crm_relation_definitions ORDER BY slug ASC`,
      );
      const pips = await client.query<Record<string, unknown>>(
        `SELECT id, slug, name, is_default FROM public.crm_pipelines ORDER BY is_default DESC, slug ASC`,
      );
      const stages = await client.query<Record<string, unknown>>(
        `SELECT id, pipeline_id, slug, name, position, probability_bps, stage_category, rotting_days, stage_gate_json
         FROM public.crm_pipeline_stages ORDER BY position ASC, slug ASC`,
      );
      const views = await client.query<Record<string, unknown>>(
        `SELECT id, slug, name, object_slug, view_type, filter_ast_json, sort_json, visibility
         FROM public.crm_views ORDER BY object_slug ASC, slug ASC`,
      );
      const lists = await client.query<Record<string, unknown>>(
        `SELECT l.id, l.slug, l.name, l.target_object_slug,
                COUNT(e.id)::int AS entry_count
         FROM public.crm_lists l
         LEFT JOIN public.crm_list_entries e ON e.org_id = l.org_id AND e.list_id = l.id
         GROUP BY l.id ORDER BY l.slug ASC`,
      );
      const teams = await client.query<Record<string, unknown>>(
        `SELECT id, slug, name, territory_filter_ast_json FROM public.crm_teams ORDER BY slug ASC`,
      );

      const fieldsByObject = new Map<string, Record<string, unknown>[]>();
      for (const f of fields.rows) {
        const oid = String(f.object_id);
        const list = fieldsByObject.get(oid) ?? [];
        list.push(f);
        fieldsByObject.set(oid, list);
      }

      const stagesByPipeline = new Map<string, Record<string, unknown>[]>();
      for (const s of stages.rows) {
        const pid = String(s.pipeline_id);
        const list = stagesByPipeline.get(pid) ?? [];
        list.push(hydrateNumericCols(s));
        stagesByPipeline.set(pid, list);
      }

      return {
        objects: objs.rows.map((o) => ({
          ...o,
          fields: fieldsByObject.get(String(o.id)) ?? [],
        })),
        relations: rels.rows,
        pipelines: pips.rows.map((p) => ({
          ...p,
          stages: stagesByPipeline.get(String(p.id)) ?? [],
        })),
        views: views.rows,
        lists: lists.rows,
        teams: teams.rows,
      };
    });
  }

  async getTodayBriefing(ctx: ActorContext): Promise<{
    generatedAt: string;
    summary: {
      openDealsCount: number;
      openPipelineCents: number;
      weightedPipelineCents: number;
      rottingDealsCount: number;
      openTasksCount: number;
      pendingDecisionsCount: number;
      currency: string;
    };
    pendingQuotes: Array<Record<string, unknown>>;
    rottingDeals: Array<Record<string, unknown>>;
    openTasks: Array<Record<string, unknown>>;
    recentActivities: Array<Record<string, unknown>>;
  }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const dealsRes = await client.query<Record<string, unknown>>(
        `SELECT d.id, d.title, d.pipeline_slug, d.stage_slug, d.status, d.amount_cents, d.currency,
                d.probability_bps, d.close_date, d.owner_id, d.stage_entered_at, d.company_id,
                c.name AS company_name,
                COALESCE(s.name, d.stage_slug) AS stage_name,
                COALESCE(s.rotting_days, 14) AS rotting_days,
                EXTRACT(EPOCH FROM (now() - d.stage_entered_at)) / 86400.0 AS days_in_stage
         FROM public.crm_deals d
         LEFT JOIN public.crm_companies c ON c.org_id = d.org_id AND c.id = d.company_id
         LEFT JOIN public.crm_pipelines p ON p.org_id = d.org_id AND p.slug = d.pipeline_slug
         LEFT JOIN public.crm_pipeline_stages s ON s.org_id = d.org_id AND s.pipeline_id = p.id AND s.slug = d.stage_slug
         WHERE d.archived_at IS NULL AND d.status = 'open'
         ORDER BY d.amount_cents DESC, d.id DESC`,
      );
      const pendingQuotesRes = await client.query<Record<string, unknown>>(
        `SELECT q.id, q.deal_id, q.version_num, q.title, q.status, q.total_cents, q.currency,
                q.recipient_email, q.expires_at, q.created_at,
                d.title AS deal_title, d.stage_slug,
                c.name AS company_name
         FROM public.crm_quotes q
         JOIN public.crm_deals d ON d.org_id = q.org_id AND d.id = q.deal_id
         LEFT JOIN public.crm_companies c ON c.org_id = d.org_id AND c.id = d.company_id
         WHERE q.status IN ('draft', 'pending_approval')
         ORDER BY q.created_at DESC
         LIMIT 20`,
      );
      const tasksRes = await client.query<Record<string, unknown>>(
        `SELECT id, object_slug, record_id, title, status, priority, assignee_id, due_at, created_at
         FROM public.crm_tasks
         WHERE status = 'open'
         ORDER BY
           CASE priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END ASC,
           due_at ASC NULLS LAST,
           created_at DESC
         LIMIT 30`,
      );
      const activitiesRes = await client.query<Record<string, unknown>>(
        `SELECT id, object_slug, record_id, kind, summary, actor_kind, actor_id,
                ledger_action_id, ledger_receipt_id, occurred_at
         FROM public.crm_activities
         ORDER BY occurred_at DESC, id DESC
         LIMIT 25`,
      );

      let openPipelineCents = 0;
      let weightedPipelineCents = 0;
      let currency = 'USD';
      const rottingDeals: Array<Record<string, unknown>> = [];

      for (const raw of dealsRes.rows) {
        const d = hydrateNumericCols(raw);
        const amount = Number(d.amount_cents ?? 0);
        const prob = Number(d.probability_bps ?? 0);
        openPipelineCents += amount;
        weightedPipelineCents += Math.round((amount * prob) / 10000);
        if (typeof d.currency === 'string') currency = d.currency;
        const daysInStage = Math.floor(Number(d.days_in_stage ?? 0));
        const rottingDays = Number(d.rotting_days ?? 14);
        if (daysInStage >= rottingDays) {
          rottingDeals.push({ ...d, days_in_stage: daysInStage, rotting_days: rottingDays });
        }
      }

      const pendingQuotes = pendingQuotesRes.rows.map(hydrateNumericCols);

      return {
        generatedAt: new Date().toISOString(),
        summary: {
          openDealsCount: dealsRes.rows.length,
          openPipelineCents,
          weightedPipelineCents,
          rottingDealsCount: rottingDeals.length,
          openTasksCount: tasksRes.rows.length,
          pendingDecisionsCount: pendingQuotes.length + rottingDeals.length,
          currency,
        },
        pendingQuotes,
        rottingDeals,
        openTasks: tasksRes.rows,
        recentActivities: activitiesRes.rows,
      };
    });
  }

  async getPipelineBoard(
    ctx: ActorContext,
    pipelineSlug?: string,
  ): Promise<{
    pipeline: Record<string, unknown>;
    availablePipelines: Array<{ slug: string; name: string; is_default: boolean }>;
    totals: { dealCount: number; rawCents: number; weightedCents: number; currency: string };
    columns: Array<{
      stage: Record<string, unknown>;
      dealCount: number;
      rawCents: number;
      weightedCents: number;
      deals: Array<Record<string, unknown>>;
    }>;
  }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const pipsRes = await client.query<{ id: string; slug: string; name: string; is_default: boolean }>(
        `SELECT id, slug, name, is_default FROM public.crm_pipelines ORDER BY is_default DESC, slug ASC`,
      );
      if (pipsRes.rows.length === 0) {
        throw new CrmDomainError(404, 'NO_PIPELINES', 'No pipelines configured. Apply a CRM config pack first.');
      }
      const chosen =
        (pipelineSlug ? pipsRes.rows.find((p) => p.slug === pipelineSlug) : pipsRes.rows[0]) ?? null;
      if (!chosen) {
        throw new CrmDomainError(404, 'PIPELINE_NOT_FOUND', `Pipeline '${pipelineSlug}' not found`);
      }

      const stagesRes = await client.query<Record<string, unknown>>(
        `SELECT id, slug, name, position, probability_bps, stage_category, rotting_days, stage_gate_json
         FROM public.crm_pipeline_stages
         WHERE pipeline_id = $1
         ORDER BY position ASC, slug ASC`,
        [chosen.id],
      );
      const dealsRes = await client.query<Record<string, unknown>>(
        `SELECT d.id, d.title, d.pipeline_slug, d.stage_slug, d.status, d.amount_cents, d.currency,
                d.probability_bps, d.close_date, d.owner_id, d.company_id, d.stage_entered_at,
                d.custom_fields,
                c.name AS company_name,
                c.domain_norm AS company_domain,
                EXTRACT(EPOCH FROM (now() - d.stage_entered_at)) / 86400.0 AS days_in_stage,
                (SELECT COUNT(*)::int FROM public.crm_record_links l
                 WHERE l.org_id = d.org_id AND l.source_object_slug = 'deal' AND l.source_record_id = d.id) AS linked_count
         FROM public.crm_deals d
         LEFT JOIN public.crm_companies c ON c.org_id = d.org_id AND c.id = d.company_id
         WHERE d.archived_at IS NULL AND d.pipeline_slug = $1
         ORDER BY d.amount_cents DESC, d.id DESC`,
        [chosen.slug],
      );

      const dealsByStage = new Map<string, Array<Record<string, unknown>>>();
      let totalRaw = 0;
      let totalWeighted = 0;
      let currency = 'USD';

      for (const raw of dealsRes.rows) {
        const d = hydrateNumericCols(raw);
        const stSlug = String(d.stage_slug);
        const list = dealsByStage.get(stSlug) ?? [];
        list.push(d);
        dealsByStage.set(stSlug, list);
      }

      const columns = stagesRes.rows.map((rawStage) => {
        const stage = hydrateNumericCols(rawStage);
        const stSlug = String(stage.slug);
        const stageProb = Number(stage.probability_bps ?? 0);
        const rottingDays = stage.rotting_days ? Number(stage.rotting_days) : null;
        const deals: Array<Record<string, unknown>> = (dealsByStage.get(stSlug) ?? []).map((d) => {
          const daysInStage = Math.floor(Number(d.days_in_stage ?? 0));
          const isRotting =
            d.status === 'open' && rottingDays !== null && daysInStage >= rottingDays;
          const amount = Number(d.amount_cents ?? 0);
          const prob = Number(d.probability_bps ?? stageProb);
          const weighted = Math.round((amount * prob) / 10000);
          if (typeof d.currency === 'string') currency = d.currency;
          return {
            ...d,
            days_in_stage: daysInStage,
            is_rotting: isRotting,
            weighted_cents: weighted,
          };
        });

        const rawCents = deals.reduce((acc, d) => acc + Number(d.amount_cents ?? 0), 0);
        const weightedCents = deals.reduce((acc, d) => acc + Number(d.weighted_cents ?? 0), 0);
        totalRaw += rawCents;
        totalWeighted += weightedCents;

        return {
          stage,
          dealCount: deals.length,
          rawCents,
          weightedCents,
          deals,
        };
      });

      return {
        pipeline: chosen,
        availablePipelines: pipsRes.rows.map(({ slug, name, is_default }) => ({ slug, name, is_default })),
        totals: {
          dealCount: dealsRes.rows.length,
          rawCents: totalRaw,
          weightedCents: totalWeighted,
          currency,
        },
        columns,
      };
    });
  }

  async getRecordContext(
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
  ): Promise<{
    object: Record<string, unknown>;
    record: Record<string, unknown>;
    redirectedFrom: string | null;
    links: Array<Record<string, unknown>>;
    related: {
      company: Record<string, unknown> | null;
      people: Array<Record<string, unknown>>;
      deals: Array<Record<string, unknown>>;
      quotes: Array<Record<string, unknown>>;
    };
    activities: Array<Record<string, unknown>>;
    tasks: Array<Record<string, unknown>>;
    history: Array<Record<string, unknown>>;
    relationshipBreakdown: { score: number; band: string } | null;
  }> {
    const kernel = await initKernel();
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const meta = await loadObjectMeta(client, objectSlug);
      if (!meta) throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${objectSlug}'`);

      const { record, redirectedFrom } = await this.getRecordTx(client, ctx, objectSlug, recordId);
      const id = String(record.id);

      const objDefRes = await client.query<Record<string, unknown>>(
        `SELECT id, slug, singular_name, plural_name, kind, storage_table, validation_rules_json
         FROM public.crm_object_definitions WHERE slug = $1`,
        [objectSlug],
      );
      const fieldsRes = meta.objectId
        ? await client.query<Record<string, unknown>>(
            `SELECT id, slug, label, field_type, is_required, is_unique, is_indexed, pii_class, formula_expr, config_json
             FROM public.crm_field_definitions WHERE object_id = $1 ORDER BY slug ASC`,
            [meta.objectId],
          )
        : { rows: [] as Record<string, unknown>[] };
      const linksRes = await client.query<Record<string, unknown>>(
        `SELECT id, relation_slug, source_object_slug, source_record_id, target_object_slug, target_record_id, role, metadata_json, created_at
         FROM public.crm_record_links
         WHERE (source_object_slug = $1 AND source_record_id = $2)
            OR (target_object_slug = $1 AND target_record_id = $2)
         ORDER BY created_at DESC`,
        [objectSlug, id],
      );
      const activitiesRes = await client.query<Record<string, unknown>>(
        `SELECT id, kind, summary, body_text, visibility_level, actor_kind, actor_id,
                ledger_action_id, ledger_receipt_id, occurred_at
         FROM public.crm_activities
         WHERE object_slug = $1 AND record_id = $2
         ORDER BY occurred_at DESC, id DESC
         LIMIT 100`,
        [objectSlug, id],
      );
      const tasksRes = await client.query<Record<string, unknown>>(
        `SELECT id, title, status, priority, assignee_id, due_at, created_at
         FROM public.crm_tasks
         WHERE object_slug = $1 AND record_id = $2
         ORDER BY status ASC, due_at ASC NULLS LAST`,
        [objectSlug, id],
      );
      const historyRes = await client.query<Record<string, unknown>>(
        `SELECT id, action, source_kind, actor_kind, actor_id, ledger_receipt_id, field_changes_json, occurred_at
         FROM public.crm_audit_events
         WHERE object_slug = $1 AND record_id = $2
         ORDER BY occurred_at DESC, id DESC
         LIMIT 100`,
        [objectSlug, id],
      );

      // Hydrate related standard entities cleanly
      let company: Record<string, unknown> | null = null;
      let people: Array<Record<string, unknown>> = [];
      let deals: Array<Record<string, unknown>> = [];
      let quotes: Array<Record<string, unknown>> = [];

      if (objectSlug === 'company') {
        const pRes = await client.query<Record<string, unknown>>(
          `SELECT id, first_name, last_name, primary_email_norm, title, relationship_score, last_contacted_at
           FROM public.crm_people WHERE company_id = $1 AND archived_at IS NULL
           ORDER BY relationship_score DESC, created_at DESC`,
          [id],
        );
        const dRes = await client.query<Record<string, unknown>>(
          `SELECT id, title, pipeline_slug, stage_slug, status, amount_cents, currency, close_date
           FROM public.crm_deals WHERE company_id = $1 AND archived_at IS NULL
           ORDER BY amount_cents DESC`,
          [id],
        );
        people = pRes.rows.map(hydrateNumericCols);
        deals = dRes.rows.map(hydrateNumericCols);
      } else if (objectSlug === 'person') {
        if (record.company_id) {
          const cRes = await client.query<Record<string, unknown>>(
            `SELECT id, name, domain_norm, industry, arr_cents, currency, lifecycle_stage
             FROM public.crm_companies WHERE id = $1 AND archived_at IS NULL`,
            [record.company_id],
          );
          company = cRes.rows[0] ? hydrateNumericCols(cRes.rows[0]) : null;
        }
        const dRes = await client.query<Record<string, unknown>>(
          `SELECT d.id, d.title, d.pipeline_slug, d.stage_slug, d.status, d.amount_cents, d.currency
           FROM public.crm_deals d
           WHERE d.archived_at IS NULL AND (
             d.primary_person_id = $1 OR EXISTS (
               SELECT 1 FROM public.crm_record_links l
               WHERE l.org_id = d.org_id AND l.source_object_slug = 'deal' AND l.source_record_id = d.id
                 AND l.target_object_slug = 'person' AND l.target_record_id = $1
             )
           )
           ORDER BY d.amount_cents DESC`,
          [id],
        );
        deals = dRes.rows.map(hydrateNumericCols);
      } else if (objectSlug === 'deal') {
        if (record.company_id) {
          const cRes = await client.query<Record<string, unknown>>(
            `SELECT id, name, domain_norm, industry, arr_cents, currency, lifecycle_stage
             FROM public.crm_companies WHERE id = $1 AND archived_at IS NULL`,
            [record.company_id],
          );
          company = cRes.rows[0] ? hydrateNumericCols(cRes.rows[0]) : null;
        }
        const pRes = await client.query<Record<string, unknown>>(
          `SELECT p.id, p.first_name, p.last_name, p.primary_email_norm, p.title, p.relationship_score, l.role AS committee_role
           FROM public.crm_record_links l
           JOIN public.crm_people p ON p.org_id = l.org_id AND p.id = l.target_record_id
           WHERE l.source_object_slug = 'deal' AND l.source_record_id = $1
             AND l.target_object_slug = 'person' AND p.archived_at IS NULL
           ORDER BY p.relationship_score DESC`,
          [id],
        );
        const qRes = await client.query<Record<string, unknown>>(
          `SELECT q.*, COALESCE(
             (SELECT jsonb_agg(li ORDER BY li.created_at ASC)
              FROM public.crm_quote_line_items li WHERE li.org_id = q.org_id AND li.quote_id = q.id),
             '[]'::jsonb
           ) AS line_items
           FROM public.crm_quotes q
           WHERE q.deal_id = $1
           ORDER BY q.version_num DESC`,
          [id],
        );
        people = pRes.rows.map(hydrateNumericCols);
        quotes = qRes.rows.map(hydrateNumericCols);
      }

      // Compute deterministic relationship score breakdown via crm-kernel for person records
      let relationshipBreakdown: { score: number; band: string } | null = null;
      if (objectSlug === 'person') {
        const nowMs = Date.now();
        const events = activitiesRes.rows
          .filter((a) => ['email', 'meeting', 'call'].includes(String(a.kind)))
          .map((a) => ({
            kind: a.kind === 'meeting' ? 'meeting_1on1' : a.kind === 'call' ? 'email_reply' : 'email_reply',
            days_ago: Math.max(0, Math.floor((nowMs - new Date(String(a.occurred_at)).getTime()) / 86_400_000)),
          }));
        if (events.length > 0) {
          relationshipBreakdown = kernel.scoreRelationship(events);
        } else {
          const score = Number(record.relationship_score ?? 0);
          relationshipBreakdown = {
            score,
            band: score >= 70 ? 'strong' : score >= 45 ? 'warm' : score >= 20 ? 'fading' : 'cold',
          };
        }
      }

      const defaultPlural: Record<string, string> = {
        company: 'Companies',
        person: 'People',
        deal: 'Deals',
      };
      const objInfo = objDefRes.rows[0]
        ? { ...objDefRes.rows[0], fields: fieldsRes.rows }
        : {
            slug: objectSlug,
            singular_name: objectSlug.charAt(0).toUpperCase() + objectSlug.slice(1),
            plural_name: defaultPlural[objectSlug] ?? `${objectSlug.charAt(0).toUpperCase() + objectSlug.slice(1)}s`,
            kind: meta.kind,
            fields: fieldsRes.rows,
          };

      return {
        object: objInfo,
        record,
        redirectedFrom,
        links: linksRes.rows,
        related: { company, people, deals, quotes },
        activities: activitiesRes.rows,
        tasks: tasksRes.rows,
        history: historyRes.rows,
        relationshipBreakdown,
      };
    });
  }

  // =========================================================================
  // PHASE 1: ACTIVITIES, TASKS, FOLK-STYLE LISTS
  // =========================================================================

  async createActivity(
    ctx: ActorContext,
    input: {
      object_slug: string;
      record_id: string;
      kind: string;
      summary: string;
      body_text?: string;
      visibility_level?: string;
      occurred_at?: string;
    },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const { record } = await this.getRecordTx(client, ctx, input.object_slug, input.record_id);
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_activities
          (org_id, object_slug, record_id, kind, summary, body_text, visibility_level, actor_kind, actor_id, ledger_receipt_id, occurred_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11::timestamptz, now()))
         RETURNING *`,
        [
          ctx.orgId,
          input.object_slug,
          record.id,
          input.kind,
          input.summary,
          input.body_text ?? null,
          input.visibility_level ?? 'workspace',
          ctx.actorKind,
          ctx.actorId,
          ctx.ledgerReceiptId ?? null,
          input.occurred_at ?? null,
        ],
      );
      if (input.object_slug === 'person' && ['email', 'meeting', 'call'].includes(input.kind)) {
        await client.query(
          `UPDATE public.crm_people SET last_contacted_at = now(), updated_at = now() WHERE id = $1`,
          [record.id],
        );
      }
      return res.rows[0]!;
    });
  }

  async createTask(
    ctx: ActorContext,
    input: {
      object_slug?: string;
      record_id?: string;
      title: string;
      priority?: string;
      assignee_id?: string;
      due_at?: string;
    },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      let resolvedId = input.record_id ?? null;
      if (input.object_slug && input.record_id) {
        const { record } = await this.getRecordTx(client, ctx, input.object_slug, input.record_id);
        resolvedId = String(record.id);
      }
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_tasks (org_id, object_slug, record_id, title, priority, assignee_id, due_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [
          ctx.orgId,
          input.object_slug ?? null,
          resolvedId,
          input.title,
          input.priority ?? 'normal',
          input.assignee_id ?? ctx.actorId,
          input.due_at ?? null,
        ],
      );
      return res.rows[0]!;
    });
  }

  async updateTask(
    ctx: ActorContext,
    taskId: string,
    patch: {
      status?: string;
      priority?: string;
      title?: string;
      assignee_id?: string;
      due_at?: string | null;
    },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const existingRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.crm_tasks WHERE id = $1`,
        [taskId],
      );
      const existing = existingRes.rows[0];
      if (!existing) throw new CrmDomainError(404, 'TASK_NOT_FOUND', `Task '${taskId}' not found`);

      const nextStatus = patch.status ?? String(existing.status);
      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_tasks SET
           status = $2,
           priority = $3,
           title = $4,
           assignee_id = $5,
           due_at = $6,
           updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [
          taskId,
          nextStatus,
          patch.priority ?? String(existing.priority),
          patch.title ?? String(existing.title),
          patch.assignee_id !== undefined ? patch.assignee_id : existing.assignee_id,
          patch.due_at !== undefined ? patch.due_at : existing.due_at,
        ],
      );
      const updated = res.rows[0]!;
      if (existing.status !== 'completed' && nextStatus === 'completed' && updated.object_slug && updated.record_id) {
        await client.query(
          `INSERT INTO public.crm_activities (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id)
           VALUES ($1, $2, $3, 'task_done', $4, $5, $6)`,
          [ctx.orgId, updated.object_slug, updated.record_id, `Completed task: ${updated.title}`, ctx.actorKind, ctx.actorId],
        );
      }
      return updated;
    });
  }

  async listLists(ctx: ActorContext): Promise<Array<Record<string, unknown>>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `SELECT l.id, l.slug, l.name, l.target_object_slug, l.created_at,
                COUNT(e.id)::int AS entry_count
         FROM public.crm_lists l
         LEFT JOIN public.crm_list_entries e ON e.org_id = l.org_id AND e.list_id = l.id
         GROUP BY l.id
         ORDER BY l.name ASC`,
      );
      return res.rows;
    });
  }

  async getListEntries(
    ctx: ActorContext,
    listSlug: string,
  ): Promise<{ list: Record<string, unknown>; entries: Array<Record<string, unknown>> }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const lRes = await client.query<Record<string, unknown>>(
        `SELECT id, slug, name, target_object_slug, created_at FROM public.crm_lists WHERE slug = $1`,
        [listSlug],
      );
      const list = lRes.rows[0];
      if (!list) throw new CrmDomainError(404, 'LIST_NOT_FOUND', `List '${listSlug}' not found`);

      const targetSlug = String(list.target_object_slug);
      let entries: Array<Record<string, unknown>> = [];
      if (targetSlug === 'person') {
        const res = await client.query<Record<string, unknown>>(
          `SELECT e.id AS entry_id, e.record_id, e.entry_values_json, e.added_by, e.created_at AS added_at,
                  p.first_name, p.last_name, p.primary_email_norm, p.title, p.relationship_score, p.consent_state,
                  c.name AS company_name
           FROM public.crm_list_entries e
           JOIN public.crm_people p ON p.org_id = e.org_id AND p.id = e.record_id AND p.archived_at IS NULL
           LEFT JOIN public.crm_companies c ON c.org_id = p.org_id AND c.id = p.company_id
           WHERE e.list_id = $1
           ORDER BY e.created_at DESC`,
          [list.id],
        );
        entries = res.rows.map(hydrateNumericCols);
      } else if (targetSlug === 'company') {
        const res = await client.query<Record<string, unknown>>(
          `SELECT e.id AS entry_id, e.record_id, e.entry_values_json, e.added_by, e.created_at AS added_at,
                  c.name, c.domain_norm, c.industry, c.arr_cents, c.currency, c.lifecycle_stage
           FROM public.crm_list_entries e
           JOIN public.crm_companies c ON c.org_id = e.org_id AND c.id = e.record_id AND c.archived_at IS NULL
           WHERE e.list_id = $1
           ORDER BY e.created_at DESC`,
          [list.id],
        );
        entries = res.rows.map(hydrateNumericCols);
      } else {
        const res = await client.query<Record<string, unknown>>(
          `SELECT id AS entry_id, record_id, entry_values_json, added_by, created_at AS added_at
           FROM public.crm_list_entries WHERE list_id = $1 ORDER BY created_at DESC`,
          [list.id],
        );
        entries = res.rows;
      }

      return { list, entries };
    });
  }

  async upsertListEntry(
    ctx: ActorContext,
    listSlug: string,
    recordId: string,
    entryValues: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const lRes = await client.query<{ id: string; target_object_slug: string }>(
        `SELECT id, target_object_slug FROM public.crm_lists WHERE slug = $1`,
        [listSlug],
      );
      const list = lRes.rows[0];
      if (!list) throw new CrmDomainError(404, 'LIST_NOT_FOUND', `List '${listSlug}' not found`);
      const { record } = await this.getRecordTx(client, ctx, list.target_object_slug, recordId);

      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_list_entries (org_id, list_id, record_id, entry_values_json, added_by)
         VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (org_id, list_id, record_id)
         DO UPDATE SET entry_values_json = EXCLUDED.entry_values_json
         RETURNING *`,
        [ctx.orgId, list.id, record.id, JSON.stringify(entryValues), ctx.actorId],
      );
      return res.rows[0]!;
    });
  }

  async removeListEntry(ctx: ActorContext, listSlug: string, recordId: string): Promise<{ removed: boolean }> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const lRes = await client.query<{ id: string }>(`SELECT id FROM public.crm_lists WHERE slug = $1`, [listSlug]);
      const list = lRes.rows[0];
      if (!list) throw new CrmDomainError(404, 'LIST_NOT_FOUND', `List '${listSlug}' not found`);
      const del = await client.query(
        `DELETE FROM public.crm_list_entries WHERE list_id = $1 AND record_id = $2`,
        [list.id, recordId],
      );
      return { removed: (del.rowCount ?? 0) > 0 };
    });
  }

  // =========================================================================
  // PHASE 1: CSV DEDUPE PREVIEW, DETERMINISTIC ROUTING, CDP COHORT SYNC
  // =========================================================================

  async previewCsvDedupe(
    ctx: ActorContext,
    objectSlug: string,
    uniqueField: string,
    rows: Record<string, unknown>[],
  ): Promise<{
    totalRows: number;
    creates: number;
    exactUpdates: number;
    possibleDuplicates: number;
    invalid: number;
    preview: Array<{
      rowIndex: number;
      key: string | null;
      disposition: 'create' | 'update_exact' | 'possible_duplicate' | 'invalid';
      matchedRecordId?: string;
      matchedLabel?: string;
      dedupeScoreBps?: number;
      reason?: string;
    }>;
  }> {
    const kernel = await initKernel();
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const existing: Array<{ id: string; name: string; domain?: string | null; email?: string | null }> = [];
      if (objectSlug === 'company') {
        const res = await client.query<{ id: string; name: string; domain_norm: string | null }>(
          `SELECT id, name, domain_norm FROM public.crm_companies WHERE archived_at IS NULL LIMIT 500`,
        );
        for (const r of res.rows) existing.push({ id: r.id, name: r.name, domain: r.domain_norm });
      } else if (objectSlug === 'person') {
        const res = await client.query<{
          id: string;
          first_name: string | null;
          last_name: string | null;
          primary_email_norm: string | null;
        }>(
          `SELECT id, first_name, last_name, primary_email_norm FROM public.crm_people WHERE archived_at IS NULL LIMIT 500`,
        );
        for (const r of res.rows) {
          existing.push({
            id: r.id,
            name: `${r.first_name ?? ''} ${r.last_name ?? ''}`.trim() || r.primary_email_norm || 'Person',
            email: r.primary_email_norm,
          });
        }
      }

      let creates = 0;
      let exactUpdates = 0;
      let possibleDuplicates = 0;
      let invalid = 0;
      const preview: Array<{
        rowIndex: number;
        key: string | null;
        disposition: 'create' | 'update_exact' | 'possible_duplicate' | 'invalid';
        matchedRecordId?: string;
        matchedLabel?: string;
        dedupeScoreBps?: number;
        reason?: string;
      }> = [];

      for (let i = 0; i < rows.length; i++) {
        const r = rows[i]!;
        const rawKey = r[uniqueField];
        if (typeof rawKey !== 'string' || !rawKey.trim()) {
          invalid += 1;
          preview.push({
            rowIndex: i,
            key: null,
            disposition: 'invalid',
            reason: `Missing required unique field '${uniqueField}'`,
          });
          continue;
        }
        const keyNorm =
          uniqueField === 'domain_norm' || uniqueField === 'domain'
            ? normalizeDomain(rawKey)
            : uniqueField === 'primary_email_norm' || uniqueField === 'email'
              ? normalizeEmail(rawKey)
              : rawKey.trim().toLowerCase();

        if (!keyNorm) {
          invalid += 1;
          preview.push({
            rowIndex: i,
            key: rawKey,
            disposition: 'invalid',
            reason: `Invalid format for '${uniqueField}': ${rawKey}`,
          });
          continue;
        }

        const candidateName =
          objectSlug === 'person'
            ? `${String(r.first_name ?? '')} ${String(r.last_name ?? '')}`.trim() || keyNorm
            : String(r.name ?? r.title ?? r.display_name ?? keyNorm);

        let bestMatch: { id: string; name: string; score_bps: number; match_band: string; reason: string } | null =
          null;
        for (const ex of existing) {
          const score = kernel.scoreDedupe({
            a_name: candidateName,
            b_name: ex.name,
            a_domain: objectSlug === 'company' ? keyNorm : null,
            b_domain: ex.domain ?? null,
            a_email: objectSlug === 'person' ? keyNorm : null,
            b_email: ex.email ?? null,
          });
          if (!bestMatch || score.score_bps > bestMatch.score_bps) {
            bestMatch = { id: ex.id, name: ex.name, ...score };
          }
          if (score.match_band === 'exact') break;
        }

        if (bestMatch && bestMatch.match_band === 'exact') {
          exactUpdates += 1;
          preview.push({
            rowIndex: i,
            key: keyNorm,
            disposition: 'update_exact',
            matchedRecordId: bestMatch.id,
            matchedLabel: bestMatch.name,
            dedupeScoreBps: bestMatch.score_bps,
            reason: bestMatch.reason,
          });
        } else if (bestMatch && (bestMatch.match_band === 'high' || bestMatch.match_band === 'possible')) {
          possibleDuplicates += 1;
          preview.push({
            rowIndex: i,
            key: keyNorm,
            disposition: 'possible_duplicate',
            matchedRecordId: bestMatch.id,
            matchedLabel: bestMatch.name,
            dedupeScoreBps: bestMatch.score_bps,
            reason: bestMatch.reason,
          });
        } else {
          creates += 1;
          preview.push({ rowIndex: i, key: keyNorm, disposition: 'create' });
        }
      }

      return {
        totalRows: rows.length,
        creates,
        exactUpdates,
        possibleDuplicates,
        invalid,
        preview: preview.slice(0, 200),
      };
    });
  }

  /**
   * Wave 1.3 Deterministic Inbound Lead Routing Engine:
   * 1. Domain/email normalization + crm-kernel fuzzy dedupe & parent account hierarchy lookup
   * 2. Existing account owner stickiness (account owner -> parent account owner)
   * 3. Territory filter match (crm_teams)
   * 4. Deterministic hash round-robin fallback
   * 5. Atomic upsert of Company + Person (+ optional Deal) + routing activity + SLA task
   */
  async routeInboundLead(
    ctx: ActorContext,
    input: InboundLeadRouteRequest,
  ): Promise<{
    assignedOwnerId: string;
    assignedTeamId: string | null;
    routingReason: string;
    company: Record<string, unknown>;
    person: Record<string, unknown>;
    deal: Record<string, unknown> | null;
    task: Record<string, unknown>;
  }> {
    const kernel = await initKernel();
    const emailNorm = normalizeEmail(input.email);
    if (!emailNorm) throw new CrmDomainError(422, 'INVALID_EMAIL', `Invalid email '${input.email}'`);
    const emailDomain = emailNorm.split('@')[1] ?? '';
    const FREE_MAIL_DOMAINS = new Set(['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'icloud.com', 'proton.me']);
    const domainNorm =
      normalizeDomain(input.domain) ?? (emailDomain && !FREE_MAIL_DOMAINS.has(emailDomain) ? emailDomain : null);

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      // 1. Find exact or high-confidence fuzzy company match
      let matchedCompany: Record<string, unknown> | null = null;
      if (domainNorm) {
        const exact = await client.query<Record<string, unknown>>(
          `SELECT * FROM public.crm_companies WHERE domain_norm = $1 AND archived_at IS NULL LIMIT 1`,
          [domainNorm],
        );
        matchedCompany = exact.rows[0] ?? null;
      }

      if (!matchedCompany && input.company_name) {
        const candidates = await client.query<Record<string, unknown>>(
          `SELECT * FROM public.crm_companies WHERE archived_at IS NULL LIMIT 300`,
        );
        for (const c of candidates.rows) {
          const score = kernel.scoreDedupe({
            a_name: input.company_name,
            b_name: String(c.name ?? ''),
            a_domain: domainNorm,
            b_domain: c.domain_norm ? String(c.domain_norm) : null,
          });
          if (score.score_bps >= 8800) {
            matchedCompany = c;
            break;
          }
        }
      }

      // 2. Owner stickiness (existing account -> parent account)
      let assignedOwnerId: string | null = null;
      let assignedTeamId: string | null = null;
      let routingReason = 'default_operator';

      if (matchedCompany?.owner_id) {
        assignedOwnerId = String(matchedCompany.owner_id);
        assignedTeamId = matchedCompany.team_id ? String(matchedCompany.team_id) : null;
        routingReason = 'existing_account_owner';
      } else if (matchedCompany?.parent_company_id) {
        const parentRes = await client.query<{ owner_id: string | null; team_id: string | null }>(
          `SELECT owner_id, team_id FROM public.crm_companies WHERE id = $1 AND archived_at IS NULL`,
          [matchedCompany.parent_company_id],
        );
        if (parentRes.rows[0]?.owner_id) {
          assignedOwnerId = parentRes.rows[0].owner_id;
          assignedTeamId = parentRes.rows[0].team_id;
          routingReason = 'parent_account_owner';
        }
      }

      // 3. Territory match on crm_teams (matches industry / arr_cents / lifecycle_stage rules)
      if (!assignedOwnerId) {
        const teamsRes = await client.query<{
          id: string;
          slug: string;
          territory_filter_ast_json: Record<string, unknown> | null;
        }>(`SELECT id, slug, territory_filter_ast_json FROM public.crm_teams ORDER BY slug ASC`);

        for (const team of teamsRes.rows) {
          const rule = team.territory_filter_ast_json;
          if (!rule) continue;
          const op = String(rule.op ?? '');
          const field = String(rule.field ?? '');
          const val = rule.value;
          const candidateVal =
            field === 'industry'
              ? input.industry
              : field === 'arr_cents'
                ? input.arr_cents
                : field === 'domain_norm'
                  ? domainNorm
                  : undefined;

          const matched =
            (op === 'eq' && candidateVal !== undefined && String(candidateVal).toLowerCase() === String(val).toLowerCase()) ||
            (op === 'gte' && typeof candidateVal === 'number' && typeof val === 'number' && candidateVal >= val);

          if (matched) {
            assignedTeamId = team.id;
            const membersRes = await client.query<{ user_id: string }>(
              `SELECT user_id FROM public.crm_team_members WHERE team_id = $1 ORDER BY user_id ASC`,
              [team.id],
            );
            if (membersRes.rows.length > 0) {
              let hash = 0;
              for (const ch of emailNorm) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
              assignedOwnerId = membersRes.rows[hash % membersRes.rows.length]!.user_id;
              routingReason = `territory:${team.slug}`;
            }
            break;
          }
        }
      }

      // 4. Deterministic round-robin pool fallback
      if (!assignedOwnerId && input.round_robin_pool && input.round_robin_pool.length > 0) {
        let hash = 0;
        for (const ch of emailNorm) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
        assignedOwnerId = input.round_robin_pool[hash % input.round_robin_pool.length]!;
        routingReason = 'round_robin_pool';
      }

      if (!assignedOwnerId) {
        assignedOwnerId = ctx.actorId;
        routingReason = 'fallback_actor';
      }

      const routeCtx: ActorContext = { ...ctx, sourceKind: 'flow' };

      // 5. Atomic upsert of Company + Person (+ optional Deal)
      let company: Record<string, unknown>;
      if (matchedCompany) {
        company = await this.updateRecordTx(client, routeCtx, 'company', String(matchedCompany.id), {
          industry: input.industry ?? matchedCompany.industry,
          arr_cents: input.arr_cents ?? matchedCompany.arr_cents,
          owner_id: matchedCompany.owner_id ?? assignedOwnerId,
          team_id: matchedCompany.team_id ?? assignedTeamId,
        });
      } else if (domainNorm) {
        const up = await this.upsertByUniqueFieldTx(client, routeCtx, 'company', 'domain_norm', domainNorm, {
          name: input.company_name ?? domainNorm.split('.')[0]!.replace(/^./, (c) => c.toUpperCase()),
          industry: input.industry ?? null,
          arr_cents: input.arr_cents ?? null,
          owner_id: assignedOwnerId,
          team_id: assignedTeamId,
        });
        company = up.record;
      } else {
        company = await this.createRecordTx(client, routeCtx, 'company', {
          name: input.company_name ?? `${input.first_name ?? 'Inbound'} Account`,
          industry: input.industry ?? null,
          arr_cents: input.arr_cents ?? null,
          owner_id: assignedOwnerId,
          team_id: assignedTeamId,
        });
      }

      const personUp = await this.upsertByUniqueFieldTx(client, routeCtx, 'person', 'primary_email_norm', emailNorm, {
        first_name: input.first_name ?? null,
        last_name: input.last_name ?? null,
        title: input.title ?? null,
        company_id: company.id,
        owner_id: assignedOwnerId,
        team_id: assignedTeamId,
      });
      const person = personUp.record;

      let deal: Record<string, unknown> | null = null;
      if (input.create_deal) {
        const pipRes = await client.query<{ slug: string; first_stage: string }>(
          `SELECT p.slug,
                  (SELECT s.slug FROM public.crm_pipeline_stages s
                   WHERE s.org_id = p.org_id AND s.pipeline_id = p.id
                   ORDER BY s.position ASC LIMIT 1) AS first_stage
           FROM public.crm_pipelines p
           WHERE ($1::text IS NULL AND p.is_default = true) OR p.slug = $1
           ORDER BY p.is_default DESC LIMIT 1`,
          [input.pipeline_slug ?? null],
        );
        const pip = pipRes.rows[0];
        deal = await this.createRecordTx(client, routeCtx, 'deal', {
          title: input.deal_title ?? `${String(company.name)} — Inbound Opportunity`,
          pipeline_slug: pip?.slug ?? input.pipeline_slug ?? 'sales',
          stage_slug: pip?.first_stage ?? 'qualification',
          amount_cents: input.deal_amount_cents ?? 0,
          company_id: company.id,
          primary_person_id: person.id,
          owner_id: assignedOwnerId,
          team_id: assignedTeamId,
        });
        await this.createLinkTx(client, routeCtx, {
          relation_slug: 'deal_buying_committee',
          source_object_slug: 'deal',
          source_record_id: String(deal.id),
          target_object_slug: 'person',
          target_record_id: String(person.id),
          role: 'champion',
        });
      }

      // Log deterministic routing activity & create SLA follow-up task
      await client.query(
        `INSERT INTO public.crm_activities (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id)
         VALUES ($1, 'person', $2, 'note', $3, 'flow', $4)`,
        [
          ctx.orgId,
          person.id,
          `Routed inbound lead (${input.source}) to ${assignedOwnerId} via ${routingReason}`,
          ctx.actorId,
        ],
      );

      const dueAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
      const taskRes = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_tasks (org_id, object_slug, record_id, title, priority, assignee_id, due_at)
         VALUES ($1, $2, $3, $4, 'high', $5, $6)
         RETURNING *`,
        [
          ctx.orgId,
          deal ? 'deal' : 'person',
          deal ? deal.id : person.id,
          `Follow up with ${input.first_name ?? emailNorm} (${String(company.name)}) — ${input.source}`,
          assignedOwnerId,
          dueAt,
        ],
      );

      return {
        assignedOwnerId,
        assignedTeamId,
        routingReason,
        company,
        person,
        deal,
        task: taskRes.rows[0]!,
      };
    });
  }

  /**
   * Wave 1.3 connections-cdp Cohort Destination (`crm_list` adapter):
   * Syncs CDP cohorts into a CRM List while strictly honoring consent withdrawals.
   */
  async syncCdpCohort(
    ctx: ActorContext,
    input: CdpCohortSyncRequest,
  ): Promise<{
    listSlug: string;
    upserted: number;
    removed: number;
    consentSuppressed: number;
  }> {
    const listSlug = input.list_slug ?? input.cohort_slug;
    const syncCtx: ActorContext = { ...ctx, actorKind: 'sync', sourceKind: 'sync' };

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const listRes = await client.query<{ id: string }>(
        `INSERT INTO public.crm_lists (org_id, slug, name, target_object_slug)
         VALUES ($1, $2, $3, 'person')
         ON CONFLICT (org_id, slug) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [ctx.orgId, listSlug, input.cohort_name],
      );
      const listId = listRes.rows[0]!.id;

      let upserted = 0;
      let removed = 0;
      let consentSuppressed = 0;

      for (const m of input.members) {
        const emailNorm = normalizeEmail(m.email);
        if (!emailNorm) continue;

        let companyId: string | null = null;
        if (m.company_domain) {
          const dom = normalizeDomain(m.company_domain);
          if (dom) {
            const comp = await this.upsertByUniqueFieldTx(client, syncCtx, 'company', 'domain_norm', dom, {
              name: m.company_name ?? dom,
              cdp_account_id: m.cdp_account_id ?? null,
            });
            companyId = String(comp.record.id);
          }
        }

        const personUp = await this.upsertByUniqueFieldTx(client, syncCtx, 'person', 'primary_email_norm', emailNorm, {
          first_name: m.first_name ?? undefined,
          last_name: m.last_name ?? undefined,
          title: m.title ?? undefined,
          company_id: companyId ?? undefined,
          cdp_profile_id: m.cdp_profile_id ?? undefined,
        });
        const personId = String(personUp.record.id);

        // Always persist consent state explicitly on crm_people
        await client.query(
          `UPDATE public.crm_people SET consent_state = $2, updated_at = now() WHERE id = $1`,
          [personId, m.consent_state],
        );

        if (m.consent_state === 'withdrawn') {
          consentSuppressed += 1;
          await client.query(`DELETE FROM public.crm_list_entries WHERE list_id = $1 AND record_id = $2`, [
            listId,
            personId,
          ]);
          continue;
        }

        if (m.action === 'remove') {
          const del = await client.query(
            `DELETE FROM public.crm_list_entries WHERE list_id = $1 AND record_id = $2`,
            [listId, personId],
          );
          if ((del.rowCount ?? 0) > 0) removed += 1;
        } else {
          await client.query(
            `INSERT INTO public.crm_list_entries (org_id, list_id, record_id, entry_values_json, added_by)
             VALUES ($1, $2, $3, $4::jsonb, 'connections-cdp')
             ON CONFLICT (org_id, list_id, record_id)
             DO UPDATE SET entry_values_json = EXCLUDED.entry_values_json`,
            [
              ctx.orgId,
              listId,
              personId,
              JSON.stringify({
                cohort_slug: input.cohort_slug,
                synced_at: new Date().toISOString(),
                traits: m.traits,
              }),
            ],
          );
          upserted += 1;
        }
      }

      return { listSlug, upserted, removed, consentSuppressed };
    });
  }
}
