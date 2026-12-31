import type { Pool, PoolClient } from 'pg';
import { initKernel, type CompiledQuery } from '@archwayai/crm-kernel-wasm';
import {
  assertObjectAccess,
  collectFilterFields,
  customAnalyticsQuerySchema,
  customRolePolicySchema,
  getObjectRule,
  RbacDeniedError,
  reorderReportWidgetsSchema,
  resolveEffectiveRolePolicy,
  upsertPlaybookRuleSchema,
  upsertReportWidgetSchema,
  type AnalyticsMetric,
  type AssignedRolePolicy,
  type CustomAnalyticsQueryInput,
  type CustomRolePolicy,
  type CustomRolePolicyInput,
  type EffectiveRolePolicy,
  type ReorderReportWidgetsInput,
  type UpsertPlaybookRule,
  type UpsertPlaybookRuleInput,
  type UpsertReportWidget,
  type UpsertReportWidgetInput,
} from '@archwayai/crm-contracts';
import { withOrgRead, withOrgReadQuery, withOrgTx } from './pool.js';
import { CrmDomainError, type ActorContext } from './repository.js';
import { getCachedObjectMeta, loadObjectMeta, type LoadedObjectMeta } from './schema-meta.js';

const RBAC_POLICY_CACHE_TTL_MS = 30_000;
const RBAC_POLICY_CACHE_MAX_ORGS = 2_000;
const rbacPolicyCacheByPool = new WeakMap<Pool, Map<string, { rows: AssignedRolePolicy[]; expiresAt: number }>>();
const playbookRulesCacheByPool = new WeakMap<Pool, Map<string, { rows: PlaybookRuleRow[]; expiresAt: number }>>();

function getRbacPoolCache(pool: Pool): Map<string, { rows: AssignedRolePolicy[]; expiresAt: number }> {
  let map = rbacPolicyCacheByPool.get(pool);
  if (!map) {
    map = new Map();
    rbacPolicyCacheByPool.set(pool, map);
  }
  return map;
}

function getPlaybookRulesPoolCache(pool: Pool): Map<string, { rows: PlaybookRuleRow[]; expiresAt: number }> {
  let map = playbookRulesCacheByPool.get(pool);
  if (!map) {
    map = new Map();
    playbookRulesCacheByPool.set(pool, map);
  }
  return map;
}

export function invalidateOrgRolePoliciesCache(pool: Pool, orgId: string): void {
  rbacPolicyCacheByPool.get(pool)?.delete(orgId);
}

export function invalidateOrgPlaybookRulesCache(pool: Pool, orgId: string): void {
  playbookRulesCacheByPool.get(pool)?.delete(orgId);
}

interface StoredRow {
  id: string;
  org_id: string;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

export type RolePolicyRow = StoredRow & Omit<CustomRolePolicy, 'description'> & { description: string | null };
export type PlaybookRuleRow = StoredRow & UpsertPlaybookRule;
export type ReportWidgetRow = StoredRow & UpsertReportWidget;

export interface AnalyticsResultRow {
  /** Null for an ungrouped query, and for records with no value in the grouped field. */
  group_key: string | null;
  series_key?: string | null;
  value: number;
  record_count: number;
  /** Currencies behind a money value. More than one means the value mixes currencies. */
  currencies: string[];
}

export interface AnalyticsResult {
  object_slug: string;
  metric: AnalyticsMetric;
  group_by: string | null;
  time_bucket?: string | null;
  join_object?: string | null;
  join_field?: string | null;
  rows: AnalyticsResultRow[];
  truncated: boolean;
}

const ANALYTICS_TIMEOUT_MS = 5_000;

const ANALYTICS_TABLES: Record<string, { groupColumns: ReadonlySet<string>; moneyColumn: string | null }> = {
  crm_deals: {
    groupColumns: new Set(['pipeline_slug', 'stage_slug', 'status', 'currency', 'owner_id', 'team_id', 'company_id', 'close_date']),
    moneyColumn: 'amount_cents',
  },
  crm_companies: {
    groupColumns: new Set(['industry', 'lifecycle_stage', 'currency', 'owner_id', 'team_id', 'parent_company_id']),
    moneyColumn: 'arr_cents',
  },
  crm_people: {
    groupColumns: new Set(['title', 'company_id', 'owner_id', 'team_id']),
    moneyColumn: null,
  },
  crm_custom_records: {
    groupColumns: new Set(['owner_id', 'team_id']),
    moneyColumn: null,
  },
};

const METRICS: Record<AnalyticsMetric, { fn: 'COUNT' | 'SUM' | 'AVG' | 'WIN_RATE'; field: string | null }> = {
  count: { fn: 'COUNT', field: null },
  sum_amount_cents: { fn: 'SUM', field: 'amount_cents' },
  avg_amount_cents: { fn: 'AVG', field: 'amount_cents' },
  sum_arr_cents: { fn: 'SUM', field: 'arr_cents' },
  win_rate: { fn: 'WIN_RATE', field: null },
};

const TIME_BUCKET_FORMATS: Record<'day' | 'week' | 'month' | 'quarter', { trunc: string; fmt: string }> = {
  day: { trunc: 'day', fmt: 'YYYY-MM-DD' },
  week: { trunc: 'week', fmt: 'IYYY-"W"IW' },
  month: { trunc: 'month', fmt: 'YYYY-MM' },
  quarter: { trunc: 'quarter', fmt: 'YYYY-"Q"Q' },
};

const JOINABLE_COMPANY_FIELDS = new Set(['industry', 'lifecycle_stage', 'currency', 'owner_id', 'domain_norm']);

const CUSTOM_FIELD_SLUG_RE = /^[a-z][a-z0-9_]{0,62}$/;
const KERNEL_QUERY_RE = /^SELECT .+? (FROM public\.crm_[a-z_]+ r WHERE .+) ORDER BY r\.created_at DESC, r\.id DESC LIMIT \$(\d+)::integer$/s;

/**
 * The kernel compiles paged record queries only. This lifts its FROM/WHERE (tenant scope,
 * archive filter, visibility, user filter) so an aggregate can run over the whole match set.
 * Fails closed if the kernel's output shape ever changes.
 */
function liftKernelScope(compiled: CompiledQuery): { fromWhere: string; params: unknown[] } {
  const match = KERNEL_QUERY_RE.exec(compiled.sql);
  if (!match || Number(match[2]) !== compiled.params.length) {
    throw new CrmDomainError(500, 'ANALYTICS_COMPILE_FAILED', 'Unexpected crm-kernel query shape');
  }
  return { fromWhere: match[1]!, params: compiled.params.slice(0, -1) };
}

function customFieldContainer(meta: LoadedObjectMeta): 'values_json' | 'custom_fields' {
  return meta.kind === 'custom' ? 'values_json' : 'custom_fields';
}

function assertRuleAdmin(ctx: ActorContext, what: string): void {
  if (ctx.role !== 'admin' || ctx.agentPrincipal) {
    throw new CrmDomainError(403, 'FORBIDDEN', `Only human admins can manage ${what}`);
  }
}

function assertWidgetEditor(ctx: ActorContext): void {
  if (ctx.role === 'read_only') {
    throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot manage report widgets');
  }
}

async function loadEffectivePolicy(client: PoolClient, ctx: ActorContext): Promise<EffectiveRolePolicy> {
  const res = await client.query<AssignedRolePolicy>(
    `SELECT slug, base_role, rules_json, assigned_actor_ids_json
     FROM public.crm_role_policies
     WHERE assigned_actor_ids_json @> to_jsonb($1::text)
     ORDER BY slug`,
    [ctx.actorId],
  );
  return resolveEffectiveRolePolicy(res.rows, ctx.actorId, ctx.role);
}

function assertAnalyticsAllowed(policy: EffectiveRolePolicy, meta: LoadedObjectMeta, fields: string[]): void {
  try {
    assertObjectAccess(policy, meta.slug, 'read');
  } catch (err) {
    if (err instanceof RbacDeniedError) throw new CrmDomainError(403, err.code, err.message);
    throw err;
  }
  const hidden = new Set(getObjectRule(policy, meta.slug).hidden_fields);
  const container = customFieldContainer(meta);
  const offending = fields.filter((f) => hidden.has(f) || (meta.customFieldsBySlug.has(f) && hidden.has(container)));
  if (offending.length > 0) {
    throw new CrmDomainError(
      403,
      'RBAC_FIELD_FORBIDDEN',
      `Role policy hides ${offending.join(', ')} on '${meta.slug}'`,
      { fields: offending },
    );
  }
}

export class CrmV17Repository {
  constructor(private readonly pool: Pool) {}

  // =========================================================================
  // ROLE POLICIES
  // =========================================================================

  async listRolePolicies(ctx: ActorContext): Promise<RolePolicyRow[]> {
    const res = await withOrgReadQuery<RolePolicyRow>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_role_policies ORDER BY slug`,
    );
    return res.rows;
  }

  async upsertRolePolicy(ctx: ActorContext, input: CustomRolePolicyInput): Promise<RolePolicyRow> {
    assertRuleAdmin(ctx, 'role policies');
    const policy = customRolePolicySchema.parse(input);
    const saved = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<RolePolicyRow>(
        `INSERT INTO public.crm_role_policies
          (org_id, slug, name, description, base_role, rules_json, assigned_actor_ids_json, created_by)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
         ON CONFLICT (org_id, slug) DO UPDATE SET
           name = EXCLUDED.name,
           description = EXCLUDED.description,
           base_role = EXCLUDED.base_role,
           rules_json = EXCLUDED.rules_json,
           assigned_actor_ids_json = EXCLUDED.assigned_actor_ids_json,
           updated_at = now()
         RETURNING *`,
        [
          ctx.orgId,
          policy.slug,
          policy.name,
          policy.description ?? null,
          policy.base_role,
          JSON.stringify(policy.rules_json),
          JSON.stringify(policy.assigned_actor_ids_json),
          ctx.actorId,
        ],
      );
      return res.rows[0]!;
    });
    invalidateOrgRolePoliciesCache(this.pool, ctx.orgId);
    return saved;
  }

  async deleteRolePolicy(ctx: ActorContext, slug: string): Promise<{ slug: string; deleted: boolean }> {
    assertRuleAdmin(ctx, 'role policies');
    const out = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(`DELETE FROM public.crm_role_policies WHERE slug = $1`, [slug]);
      return { slug, deleted: (res.rowCount ?? 0) > 0 };
    });
    invalidateOrgRolePoliciesCache(this.pool, ctx.orgId);
    return out;
  }

  async getEffectivePolicyForActor(ctx: ActorContext): Promise<EffectiveRolePolicy> {
    const cache = getRbacPoolCache(this.pool);
    const hit = cache.get(ctx.orgId);
    let orgPolicies: AssignedRolePolicy[];
    if (hit && hit.expiresAt > Date.now()) {
      orgPolicies = hit.rows;
    } else {
      const res = await withOrgReadQuery<AssignedRolePolicy>(
        this.pool,
        ctx.orgId,
        `SELECT slug, base_role, rules_json, assigned_actor_ids_json
         FROM public.crm_role_policies
         ORDER BY slug`,
      );
      orgPolicies = res.rows;
      if (cache.size >= RBAC_POLICY_CACHE_MAX_ORGS) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(ctx.orgId, { rows: orgPolicies, expiresAt: Date.now() + RBAC_POLICY_CACHE_TTL_MS });
    }
    const assigned = orgPolicies.filter(
      (p) => Array.isArray(p.assigned_actor_ids_json) && p.assigned_actor_ids_json.includes(ctx.actorId),
    );
    return resolveEffectiveRolePolicy(assigned, ctx.actorId, ctx.role);
  }

  // =========================================================================
  // PLAYBOOK RULES
  // =========================================================================

  async listPlaybookRules(ctx: ActorContext): Promise<PlaybookRuleRow[]> {
    const cache = getPlaybookRulesPoolCache(this.pool);
    const hit = cache.get(ctx.orgId);
    if (hit && hit.expiresAt > Date.now()) {
      return hit.rows;
    }
    const res = await withOrgReadQuery<PlaybookRuleRow>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_playbook_rules ORDER BY slug`,
    );
    if (cache.size >= RBAC_POLICY_CACHE_MAX_ORGS) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(ctx.orgId, { rows: res.rows, expiresAt: Date.now() + RBAC_POLICY_CACHE_TTL_MS });
    return res.rows;
  }

  async upsertPlaybookRule(ctx: ActorContext, input: UpsertPlaybookRuleInput): Promise<PlaybookRuleRow> {
    assertRuleAdmin(ctx, 'playbook rules');
    const rule = upsertPlaybookRuleSchema.parse(input);
    const saved = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<PlaybookRuleRow>(
        `INSERT INTO public.crm_playbook_rules
          (org_id, slug, name, trigger_event, object_slug, enabled, filter_json, actions_json, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9)
         ON CONFLICT (org_id, slug) DO UPDATE SET
           name = EXCLUDED.name,
           trigger_event = EXCLUDED.trigger_event,
           object_slug = EXCLUDED.object_slug,
           enabled = EXCLUDED.enabled,
           filter_json = EXCLUDED.filter_json,
           actions_json = EXCLUDED.actions_json,
           updated_at = now()
         RETURNING *`,
        [
          ctx.orgId,
          rule.slug,
          rule.name,
          rule.trigger_event,
          rule.object_slug,
          rule.enabled,
          rule.filter_json ? JSON.stringify(rule.filter_json) : null,
          JSON.stringify(rule.actions_json),
          ctx.actorId,
        ],
      );
      return res.rows[0]!;
    });
    invalidateOrgPlaybookRulesCache(this.pool, ctx.orgId);
    return saved;
  }

  async deletePlaybookRule(ctx: ActorContext, slug: string): Promise<{ slug: string; deleted: boolean }> {
    assertRuleAdmin(ctx, 'playbook rules');
    const out = await withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(`DELETE FROM public.crm_playbook_rules WHERE slug = $1`, [slug]);
      return { slug, deleted: (res.rowCount ?? 0) > 0 };
    });
    invalidateOrgPlaybookRulesCache(this.pool, ctx.orgId);
    return out;
  }

  // =========================================================================
  // REPORT WIDGETS & CUSTOM ANALYTICS
  // =========================================================================

  async listReportWidgets(ctx: ActorContext): Promise<ReportWidgetRow[]> {
    const res = await withOrgReadQuery<ReportWidgetRow>(
      this.pool,
      ctx.orgId,
      `SELECT * FROM public.crm_report_widgets ORDER BY display_order, slug`,
    );
    return res.rows;
  }

  async upsertReportWidget(ctx: ActorContext, input: UpsertReportWidgetInput): Promise<ReportWidgetRow> {
    assertWidgetEditor(ctx);
    const widget = upsertReportWidgetSchema.parse(input);
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<ReportWidgetRow>(
        `INSERT INTO public.crm_report_widgets
          (org_id, slug, title, dashboard_slug, widget_type, object_slug, metric, group_by,
           time_bucket, time_field, join_object, join_field, filter_json, display_order, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, $14, $15)
         ON CONFLICT (org_id, slug) DO UPDATE SET
           title = EXCLUDED.title,
           dashboard_slug = EXCLUDED.dashboard_slug,
           widget_type = EXCLUDED.widget_type,
           object_slug = EXCLUDED.object_slug,
           metric = EXCLUDED.metric,
           group_by = EXCLUDED.group_by,
           time_bucket = EXCLUDED.time_bucket,
           time_field = EXCLUDED.time_field,
           join_object = EXCLUDED.join_object,
           join_field = EXCLUDED.join_field,
           filter_json = EXCLUDED.filter_json,
           display_order = EXCLUDED.display_order,
           updated_at = now()
         RETURNING *`,
        [
          ctx.orgId,
          widget.slug,
          widget.title,
          widget.dashboard_slug ?? 'overview',
          widget.widget_type,
          widget.object_slug,
          widget.metric,
          widget.group_by,
          widget.time_bucket ?? null,
          widget.time_field ?? null,
          widget.join_object ?? null,
          widget.join_field ?? null,
          widget.filter_json ? JSON.stringify(widget.filter_json) : null,
          widget.display_order,
          ctx.actorId,
        ],
      );
      return res.rows[0]!;
    });
  }

  async deleteReportWidget(ctx: ActorContext, slug: string): Promise<{ slug: string; deleted: boolean }> {
    assertWidgetEditor(ctx);
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query(`DELETE FROM public.crm_report_widgets WHERE slug = $1`, [slug]);
      return { slug, deleted: (res.rowCount ?? 0) > 0 };
    });
  }

  async reorderReportWidgets(
    ctx: ActorContext,
    input: ReorderReportWidgetsInput,
  ): Promise<{ dashboard_slug: string; updated: number; slugs: string[] }> {
    assertWidgetEditor(ctx);
    const parsed = reorderReportWidgetsSchema.parse(input);
    const uniqueSlugs = Array.from(new Set(parsed.slugs));
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      if (uniqueSlugs.length === 0) {
        const res = await client.query(
          `UPDATE public.crm_report_widgets
           SET display_order = 0, updated_at = now()
           WHERE org_id = $1 AND COALESCE(dashboard_slug, 'overview') = $2`,
          [ctx.orgId, parsed.dashboard_slug],
        );
        return { dashboard_slug: parsed.dashboard_slug, updated: res.rowCount ?? 0, slugs: [] };
      }

      const res = await client.query(
        `UPDATE public.crm_report_widgets AS w
         SET display_order = v.ord::int, updated_at = now()
         FROM unnest($3::text[]) WITH ORDINALITY AS v(slug, ord)
         WHERE w.org_id = $1
           AND COALESCE(w.dashboard_slug, 'overview') = $2
           AND w.slug = v.slug`,
        [ctx.orgId, parsed.dashboard_slug, uniqueSlugs],
      );
      await client.query(
        `UPDATE public.crm_report_widgets
         SET display_order = $4, updated_at = now()
         WHERE org_id = $1
           AND COALESCE(dashboard_slug, 'overview') = $2
           AND NOT (slug = ANY($3::text[]))`,
        [ctx.orgId, parsed.dashboard_slug, uniqueSlugs, uniqueSlugs.length + 1],
      );
      return { dashboard_slug: parsed.dashboard_slug, updated: res.rowCount ?? 0, slugs: uniqueSlugs };
    });
  }

  /**
   * Bounded aggregate over one allowlisted table. SQL text is assembled only from constants in
   * this file and crm-kernel output; every caller-supplied value travels as a bind parameter.
   */
  async runCustomAnalyticsQuery(ctx: ActorContext, input: CustomAnalyticsQueryInput): Promise<AnalyticsResult> {
    const query = customAnalyticsQuerySchema.parse(input);
    const metric = METRICS[query.metric];
    const kernel = await initKernel();

    const buildAnalyticsSql = (meta: LoadedObjectMeta, policy: EffectiveRolePolicy) => {
      const table = ANALYTICS_TABLES[meta.storageTable];
      if (!table) {
        throw new CrmDomainError(422, 'ANALYTICS_OBJECT_UNSUPPORTED', `Analytics is not available for '${meta.slug}'`);
      }

      assertAnalyticsAllowed(policy, meta, [
        ...(query.group_by ? [query.group_by] : []),
        ...(query.time_field ? [query.time_field] : []),
        ...(query.join_object === 'company' ? ['company_id'] : []),
        ...(metric.field ? [metric.field] : []),
        ...collectFilterFields(query.filter_json),
      ]);

      const { fromWhere, params } = liftKernelScope(
        kernel.compileViewQuery({
          schema: meta.kernelSchema,
          filter: query.filter_json,
          visibility: { actor_id: ctx.actorId, role: ctx.role, team_ids: ctx.teamIds ?? [] },
          limit: 1,
        }),
      );
      const bind = (value: unknown): string => `$${params.push(value)}`;
      const customColumn = `r.${customFieldContainer(meta)}`;

      let joinSql = '';
      let joinExpr: string | null = null;
      if (query.join_object === 'company' && query.join_field) {
        if (meta.storageTable !== 'crm_deals' && meta.storageTable !== 'crm_people') {
          throw new CrmDomainError(422, 'ANALYTICS_JOIN_UNSUPPORTED', `Cross-object company join is only supported on deals and people`);
        }
        if (!JOINABLE_COMPANY_FIELDS.has(query.join_field)) {
          throw new CrmDomainError(422, 'ANALYTICS_JOIN_FIELD_UNSUPPORTED', `Cannot join company field '${query.join_field}'`);
        }
        try {
          assertObjectAccess(policy, 'company', 'read');
        } catch (err) {
          if (err instanceof RbacDeniedError) throw new CrmDomainError(403, err.code, err.message);
          throw err;
        }
        if (getObjectRule(policy, 'company').hidden_fields.includes(query.join_field)) {
          throw new CrmDomainError(403, 'RBAC_FIELD_FORBIDDEN', `Role policy hides '${query.join_field}' on 'company'`);
        }
        const companyScope = getObjectRule(policy, 'company').row_scope;
        let joinScopeSql = '';
        if (companyScope === 'owned') {
          joinScopeSql = ` AND j.owner_id = ${bind(ctx.actorId)}::text`;
        } else if (companyScope === 'team') {
          const actor = `${bind(ctx.actorId)}::text`;
          joinScopeSql = ` AND (j.owner_id = ${actor} OR j.owner_id IN (
            SELECT peer.user_id
            FROM public.crm_team_members me
            JOIN public.crm_team_members peer ON peer.org_id = me.org_id AND peer.team_id = me.team_id
            WHERE me.user_id = ${actor}))`;
        }
        joinSql = ` LEFT JOIN public.crm_companies j ON j.org_id = r.org_id AND j.id = r.company_id AND j.archived_at IS NULL${joinScopeSql}`;
        joinExpr = `COALESCE(j.${query.join_field}::text, 'Unassigned')`;
      }

      const fromWhereWithJoin = joinSql ? fromWhere.replace(' WHERE ', `${joinSql} WHERE `) : fromWhere;

      let timeExpr: string | null = null;
      if (query.time_bucket) {
        const spec = TIME_BUCKET_FORMATS[query.time_bucket];
        const col = query.time_field === 'close_date' && meta.storageTable === 'crm_deals'
          ? 'r.close_date'
          : query.time_field === 'updated_at'
            ? 'r.updated_at'
            : 'r.created_at';
        timeExpr = `to_char(date_trunc('${spec.trunc}', ${col}), '${spec.fmt}')`;
      }

      let dimExpr: string | null = joinExpr;
      if (!dimExpr && query.group_by) {
        if (table.groupColumns.has(query.group_by)) {
          dimExpr = `r.${query.group_by}::text`;
        } else if (CUSTOM_FIELD_SLUG_RE.test(query.group_by) && meta.customFieldsBySlug.has(query.group_by)) {
          dimExpr = `${customColumn} ->> ${bind(query.group_by)}::text`;
        } else {
          throw new CrmDomainError(422, 'ANALYTICS_GROUP_BY_UNSUPPORTED', `Cannot group '${meta.slug}' by '${query.group_by}'`);
        }
      }

      const groupExpr = timeExpr ?? dimExpr ?? 'NULL::text';
      const seriesExpr = timeExpr && dimExpr ? dimExpr : 'NULL::text';
      const hasGrouping = Boolean(timeExpr || dimExpr);
      const groupByClause = timeExpr && dimExpr ? 'GROUP BY 1, 2' : hasGrouping ? 'GROUP BY 1' : '';

      const recordCount = metric.fn === 'WIN_RATE'
        ? "COUNT(*) FILTER (WHERE r.status IN ('won','lost'))" : 'COUNT(*)';
      let valueExpr = 'COUNT(*)';
      let currencyExpr = `'{}'::text[]`;
      if (metric.fn === 'WIN_RATE') {
        if (meta.storageTable !== 'crm_deals') {
          throw new CrmDomainError(422, 'ANALYTICS_METRIC_UNSUPPORTED', `Metric 'win_rate' is only available for 'deal'`);
        }
        valueExpr = `(COUNT(*) FILTER (WHERE r.status = 'won'))::numeric * 100 / NULLIF(${recordCount}, 0)`;
      } else if (metric.field) {
        const customType = meta.customFieldsBySlug.get(metric.field)?.fieldType;
        if (table.moneyColumn === metric.field) {
          valueExpr = `${metric.fn}(r.${table.moneyColumn})`;
          currencyExpr = `COALESCE(array_agg(DISTINCT r.currency) FILTER (WHERE r.${table.moneyColumn} IS NOT NULL), '{}')`;
        } else if (customType === 'money' || customType === 'number') {
          const key = `${bind(metric.field)}::text`;
          valueExpr = `${metric.fn}(CASE WHEN jsonb_typeof(${customColumn} -> ${key}) = 'number' THEN (${customColumn} ->> ${key})::numeric END)`;
        } else {
          throw new CrmDomainError(422, 'ANALYTICS_METRIC_UNSUPPORTED', `Metric '${query.metric}' is not available for '${meta.slug}'`);
        }
      }

      let rowScopeSql = '';
      const { row_scope } = getObjectRule(policy, meta.slug);
      if (row_scope === 'owned') {
        rowScopeSql = ` AND r.owner_id = ${bind(ctx.actorId)}::text`;
      } else if (row_scope === 'team') {
        const actor = `${bind(ctx.actorId)}::text`;
        rowScopeSql = ` AND (r.owner_id = ${actor} OR r.owner_id IN (
          SELECT peer.user_id
          FROM public.crm_team_members me
          JOIN public.crm_team_members peer ON peer.org_id = me.org_id AND peer.team_id = me.team_id
          WHERE me.user_id = ${actor}))`;
      }

      const orderClause = timeExpr ? 'ORDER BY 1 ASC NULLS LAST, 3 DESC' : 'ORDER BY 3 DESC, 1 ASC NULLS LAST';

      const sql = `SELECT ${groupExpr} AS group_key,
                ${seriesExpr} AS series_key,
                ROUND(COALESCE(${valueExpr}, 0)) AS value,
                ${recordCount} AS record_count,
                ${currencyExpr} AS currencies
         ${fromWhereWithJoin}${rowScopeSql}
         ${groupByClause}
         ${metric.fn === 'WIN_RATE' ? 'HAVING ' + recordCount + ' > 0' : ''}
         ${orderClause}
         LIMIT ${bind(query.limit + 1)}::integer`;

      return { sql, params };
    };

    const formatRows = (
      meta: LoadedObjectMeta,
      rows: Array<{ group_key: string | null; series_key?: string | null; value: string | null; record_count: string; currencies: string[] }>,
    ): AnalyticsResult => ({
      object_slug: meta.slug,
      metric: query.metric,
      group_by: query.group_by,
      time_bucket: query.time_bucket ?? null,
      join_object: query.join_object ?? null,
      join_field: query.join_field ?? null,
      rows: rows.slice(0, query.limit).map((row) => ({
        group_key: row.group_key,
        ...(row.series_key != null ? { series_key: row.series_key } : {}),
        value: Number(row.value),
        record_count: Number(row.record_count),
        currencies: row.currencies,
      })),
      truncated: rows.length > query.limit,
    });

    // 1-RTT fast path when object metadata is cached: resolves policy from pool TTL cache
    // and executes BEGIN READ ONLY + set_config + SET LOCAL statement_timeout + SELECT + COMMIT in 1 RTT.
    const cachedMeta = getCachedObjectMeta(ctx.orgId, query.object_slug);
    if (cachedMeta) {
      const policy = await this.getEffectivePolicyForActor(ctx);
      const { sql, params } = buildAnalyticsSql(cachedMeta, policy);
      const res = await withOrgReadQuery<{
        group_key: string | null;
        value: string | null;
        record_count: string;
        currencies: string[];
      }>(this.pool, ctx.orgId, sql, params, { statementTimeoutMs: ANALYTICS_TIMEOUT_MS });
      return formatRows(cachedMeta, res.rows);
    }

    return withOrgRead(this.pool, ctx.orgId, async (client) => {
      await client.query(`SET LOCAL statement_timeout = ${ANALYTICS_TIMEOUT_MS}`);
      const meta = await loadObjectMeta(client, query.object_slug, ctx.orgId);
      if (!meta) {
        throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Unknown object '${query.object_slug}'`);
      }
      const policy = await loadEffectivePolicy(client, ctx);
      const { sql, params } = buildAnalyticsSql(meta, policy);
      const res = await client.query<{
        group_key: string | null;
        value: string | null;
        record_count: string;
        currencies: string[];
      }>(sql, params);
      return formatRows(meta, res.rows);
    });
  }
}
