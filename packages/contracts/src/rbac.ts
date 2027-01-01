import { z } from 'zod';
import type { FilterNode } from './filter-types.js';

const slugRe = /^[a-z][a-z0-9_]{1,62}$/;
const fieldSlugRe = /^[a-z][a-z0-9_]{0,62}$/;
const eventNameRe = /^[a-z][a-z0-9_.]{1,127}$/;

// Mirrors the crm-kernel compiler limits so a stored filter can always be compiled.
export const MAX_FILTER_DEPTH = 10;
export const MAX_FILTER_NODES = 64;
export const MAX_FILTER_IN_VALUES = 100;

const RESERVED_KEYS = new Set(['constructor', 'prototype', '__proto__']);

const objectSlugSchema = z.string().regex(slugRe).refine((s) => !RESERVED_KEYS.has(s), 'Reserved identifier');
const fieldSlugSchema = z.string().regex(fieldSlugRe).refine((s) => !RESERVED_KEYS.has(s), 'Reserved identifier');

// =========================================================================
// FILTER AST (shared by playbook rules, report widgets & analytics queries)
// =========================================================================

const filterScalarSchema = z.union([z.string().max(4096), z.number().finite(), z.boolean()]);
const filterListSchema = z.array(filterScalarSchema).max(MAX_FILTER_IN_VALUES);

const filterNodeShapeSchema: z.ZodType<FilterNode, z.ZodTypeDef, unknown> = z.lazy(() =>
  z.union([
    z.object({ op: z.enum(['and', 'or']), children: z.array(filterNodeShapeSchema).max(MAX_FILTER_NODES) }).strict(),
    z.object({ op: z.literal('not'), child: filterNodeShapeSchema }).strict(),
    z.object({
      op: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte']),
      field: fieldSlugSchema,
      value: filterScalarSchema,
    }).strict(),
    z.object({ op: z.enum(['in', 'not_in']), field: fieldSlugSchema, values: filterListSchema }).strict(),
    z.object({
      op: z.enum(['contains', 'starts_with']),
      field: fieldSlugSchema,
      value: z.string().max(4096),
    }).strict(),
    z.object({ op: z.enum(['is_null', 'is_not_null']), field: fieldSlugSchema }).strict(),
  ]) as z.ZodType<FilterNode, z.ZodTypeDef, unknown>,
);

// Iterative, so hostile nesting is rejected before the recursive schema runs.
function filterLimitViolation(root: unknown): string | null {
  const stack: Array<{ node: unknown; depth: number }> = [{ node: root, depth: 1 }];
  let count = 0;
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > MAX_FILTER_DEPTH) return `Filter depth exceeds ${MAX_FILTER_DEPTH}`;
    if (++count > MAX_FILTER_NODES) return `Filter node count exceeds ${MAX_FILTER_NODES}`;
    if (typeof node !== 'object' || node === null) continue;
    const { children, child } = node as { children?: unknown; child?: unknown };
    if (Array.isArray(children)) {
      if (children.length > MAX_FILTER_NODES) return `Filter node count exceeds ${MAX_FILTER_NODES}`;
      for (const c of children) stack.push({ node: c, depth: depth + 1 });
    }
    if (child !== undefined) stack.push({ node: child, depth: depth + 1 });
  }
  return null;
}

export const boundedFilterNodeSchema = z
  .unknown()
  .superRefine((value, ctx) => {
    const violation = filterLimitViolation(value);
    if (violation) ctx.addIssue({ code: z.ZodIssueCode.custom, message: violation, fatal: true });
  })
  .pipe(filterNodeShapeSchema);

/** Every field referenced anywhere in a filter, used to keep hidden fields from being probed. */
export function collectFilterFields(filter: FilterNode | null | undefined): string[] {
  const fields = new Set<string>();
  const stack: FilterNode[] = filter ? [filter] : [];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.op === 'and' || node.op === 'or') stack.push(...node.children);
    else if (node.op === 'not') stack.push(node.child);
    else fields.add(node.field);
  }
  return [...fields];
}

// =========================================================================
// ROLE POLICIES
// =========================================================================

export const baseRoleSchema = z.enum(['admin', 'rep', 'read_only']);
export const rowScopeSchema = z.enum(['all', 'team', 'owned']);

export const objectPermissionRuleSchema = z.object({
  object_access: z.object({
    read: z.boolean().default(true),
    create: z.boolean().default(true),
    update: z.boolean().default(true),
    delete: z.boolean().default(true),
  }).strict().default({}),
  hidden_fields: z.array(fieldSlugSchema).max(200).default([]),
  readonly_fields: z.array(fieldSlugSchema).max(200).default([]),
  row_scope: rowScopeSchema.default('all'),
}).strict();

/** Keyed by object slug. `*` applies to every object the policy does not name. */
export const rolePolicyRulesSchema = z
  .record(z.union([z.literal('*'), objectSlugSchema]), objectPermissionRuleSchema)
  .refine((rules) => Object.keys(rules).length <= 200, 'At most 200 object rules per policy');

export const customRolePolicySchema = z.object({
  slug: z.string().regex(slugRe),
  name: z.string().min(1).max(160),
  description: z.string().max(1000).nullable().optional(),
  base_role: baseRoleSchema.default('rep'),
  rules_json: rolePolicyRulesSchema.default({}),
  assigned_actor_ids_json: z.array(z.string().min(1).max(128)).max(1000).default([]),
}).strict();

// =========================================================================
// PLAYBOOK RULES
// =========================================================================

/**
 * Actions carry no recipient address, URL, or credential. Webhooks are routed by event
 * type through existing subscriptions, and outbound email stays behind cadence approval.
 */
export const playbookRuleActionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('create_task'),
    title: z.string().min(1).max(300),
    priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
    assignee_id: z.string().min(1).max(128).optional(),
    due_in_hours: z.number().int().min(0).max(8760).optional(),
  }).strict(),
  z.object({
    type: z.literal('queue_proposal'),
    kind: z.enum([
      'reply_response',
      'quote_revision',
      'stage_move',
      'buying_committee_add',
      'opt_out_compliance',
      'portal_link_send',
      'cadence_send',
    ]),
    risk: z.enum(['low', 'standard', 'high']).default('standard'),
    headline: z.string().min(1).max(200),
    rationale: z.string().min(1).max(4000),
    payload: z.record(z.unknown()).default({}),
  }).strict(),
  z.object({
    type: z.literal('enroll_cadence'),
    cadence_slug: z.string().regex(slugRe),
  }).strict(),
  z.object({
    type: z.literal('emit_webhook'),
    event_type: z.string().regex(eventNameRe),
    payload: z.record(z.unknown()).default({}),
  }).strict(),
  z.object({
    type: z.literal('add_memory'),
    category: z.enum(['objection', 'concession', 'competitor', 'commitment', 'stakeholder_preference', 'enrichment']),
    summary: z.string().min(1).max(500),
    confidence_bps: z.number().int().min(0).max(10000).default(8500),
  }).strict(),
]);

export const upsertPlaybookRuleSchema = z.object({
  slug: z.string().regex(slugRe),
  name: z.string().min(1).max(160),
  trigger_event: z.string().regex(eventNameRe),
  object_slug: objectSlugSchema.default('deal'),
  enabled: z.boolean().default(true),
  filter_json: boundedFilterNodeSchema.nullable().default(null),
  actions_json: z.array(playbookRuleActionSchema).min(1).max(20),
}).strict();

// =========================================================================
// REPORT WIDGETS & CUSTOM ANALYTICS
// =========================================================================

export const analyticsMetricSchema = z.enum([
  'count',
  'sum_amount_cents',
  'avg_amount_cents',
  'sum_arr_cents',
  'win_rate',
]);

export const analyticsTimeBucketSchema = z.enum(['day', 'week', 'month', 'quarter']);
export const analyticsTimeFieldSchema = z.enum(['created_at', 'close_date', 'updated_at']);
export const analyticsJoinObjectSchema = z.enum(['company']);
export const analyticsJoinFieldSchema = z.enum(['industry', 'lifecycle_stage', 'currency', 'owner_id', 'domain_norm']);

export const upsertReportWidgetSchema = z.object({
  slug: z.string().regex(slugRe),
  title: z.string().min(1).max(160),
  dashboard_slug: z.string().regex(/^[a-z][a-z0-9_-]{1,62}$/).default('overview'),
  widget_type: z.enum(['kpi', 'bar', 'stacked_bar', 'line', 'area', 'funnel', 'table', 'pivot']),
  object_slug: objectSlugSchema,
  metric: analyticsMetricSchema,
  group_by: fieldSlugSchema.nullable().default(null),
  time_bucket: analyticsTimeBucketSchema.nullable().default(null),
  time_field: analyticsTimeFieldSchema.nullable().default(null),
  join_object: analyticsJoinObjectSchema.nullable().default(null),
  join_field: analyticsJoinFieldSchema.nullable().default(null),
  filter_json: boundedFilterNodeSchema.nullable().default(null),
  display_order: z.number().int().min(0).max(10_000).default(0),
}).strict();

export const customAnalyticsQuerySchema = z.object({
  object_slug: objectSlugSchema,
  metric: analyticsMetricSchema,
  group_by: fieldSlugSchema.nullable().default(null),
  time_bucket: analyticsTimeBucketSchema.nullable().default(null),
  time_field: analyticsTimeFieldSchema.nullable().default(null),
  join_object: analyticsJoinObjectSchema.nullable().default(null),
  join_field: analyticsJoinFieldSchema.nullable().default(null),
  filter_json: boundedFilterNodeSchema.nullable().default(null),
  limit: z.number().int().min(1).max(200).default(50),
}).strict();

export type BaseRole = z.infer<typeof baseRoleSchema>;
export type RowScope = z.infer<typeof rowScopeSchema>;
export type ObjectPermissionRule = z.infer<typeof objectPermissionRuleSchema>;
export type CustomRolePolicy = z.infer<typeof customRolePolicySchema>;
export type CustomRolePolicyInput = z.input<typeof customRolePolicySchema>;
export type PlaybookRuleAction = z.infer<typeof playbookRuleActionSchema>;
export type UpsertPlaybookRule = z.infer<typeof upsertPlaybookRuleSchema>;
export type UpsertPlaybookRuleInput = z.input<typeof upsertPlaybookRuleSchema>;
export type AnalyticsMetric = z.infer<typeof analyticsMetricSchema>;
export type UpsertReportWidget = z.infer<typeof upsertReportWidgetSchema>;
export type UpsertReportWidgetInput = z.input<typeof upsertReportWidgetSchema>;
export type CustomAnalyticsQuery = z.infer<typeof customAnalyticsQuerySchema>;
export type CustomAnalyticsQueryInput = z.input<typeof customAnalyticsQuerySchema>;

// =========================================================================
// PURE POLICY EVALUATION
// =========================================================================

export type ObjectAction = 'read' | 'create' | 'update' | 'delete';

export interface AssignedRolePolicy {
  slug: string;
  base_role: BaseRole;
  rules_json: Record<string, z.input<typeof objectPermissionRuleSchema>>;
  assigned_actor_ids_json: readonly string[];
}

export interface EffectiveRolePolicy {
  /** Never more privileged than the actor's authenticated role. */
  base_role: BaseRole;
  policy_slugs: string[];
  rules: Record<string, ObjectPermissionRule>;
}

export type RbacDenialCode = 'RBAC_OBJECT_FORBIDDEN' | 'RBAC_FIELD_FORBIDDEN';

/** Thrown on denial. Carries the `{ allowed, code, message }` descriptor plus any offending fields. */
export class RbacDeniedError extends Error {
  readonly allowed = false as const;
  readonly code: RbacDenialCode;
  readonly fields: string[];

  constructor(code: RbacDenialCode, message: string, fields: string[] = []) {
    super(message);
    this.name = 'RbacDeniedError';
    this.code = code;
    this.fields = fields;
  }
}

export interface RbacAllowed {
  allowed: true;
  code: 'OK';
  message: string;
}

const ROLE_RANK: Record<BaseRole, number> = { read_only: 0, rep: 1, admin: 2 };
const SCOPE_RANK: Record<RowScope, number> = { owned: 0, team: 1, all: 2 };
const CUSTOM_FIELD_CONTAINERS = ['custom_fields', 'values_json'] as const;
const UNRESTRICTED_RULE: ObjectPermissionRule = objectPermissionRuleSchema.parse({});

function ownRule<T>(rules: Record<string, T>, objectSlug: string): T | undefined {
  if (Object.hasOwn(rules, objectSlug)) return rules[objectSlug];
  return Object.hasOwn(rules, '*') ? rules['*'] : undefined;
}

function mergeRules(a: ObjectPermissionRule, b: ObjectPermissionRule): ObjectPermissionRule {
  return {
    object_access: {
      read: a.object_access.read && b.object_access.read,
      create: a.object_access.create && b.object_access.create,
      update: a.object_access.update && b.object_access.update,
      delete: a.object_access.delete && b.object_access.delete,
    },
    hidden_fields: [...new Set([...a.hidden_fields, ...b.hidden_fields])],
    readonly_fields: [...new Set([...a.readonly_fields, ...b.readonly_fields])],
    row_scope: SCOPE_RANK[a.row_scope] <= SCOPE_RANK[b.row_scope] ? a.row_scope : b.row_scope,
  };
}

/**
 * Merges every policy assigned to the actor. The most restrictive value wins, and a policy
 * can lower the actor's role but never raise it. Admins bypass policies except those written
 * for admins (`base_role: 'admin'`) and assigned to them.
 */
export function resolveEffectiveRolePolicy(
  policies: readonly AssignedRolePolicy[],
  actorId: string,
  baseRole: BaseRole,
): EffectiveRolePolicy {
  const applicable = policies
    .filter((p) => p.assigned_actor_ids_json.includes(actorId))
    .filter((p) => baseRole !== 'admin' || p.base_role === 'admin')
    .map((p) => ({ slug: p.slug, base_role: p.base_role, rules: rolePolicyRulesSchema.parse(p.rules_json) }));

  const objectSlugs = new Set(applicable.flatMap((p) => Object.keys(p.rules)));
  const rules: Record<string, ObjectPermissionRule> = {};
  for (const objectSlug of objectSlugs) {
    rules[objectSlug] = applicable
      .map((p) => ownRule(p.rules, objectSlug) ?? UNRESTRICTED_RULE)
      .reduce(mergeRules, UNRESTRICTED_RULE);
  }

  return {
    base_role: applicable.reduce<BaseRole>(
      (role, p) => (ROLE_RANK[p.base_role] < ROLE_RANK[role] ? p.base_role : role),
      baseRole,
    ),
    policy_slugs: applicable.map((p) => p.slug),
    rules,
  };
}

export function getObjectRule(policy: EffectiveRolePolicy, objectSlug: string): ObjectPermissionRule {
  return ownRule(policy.rules, objectSlug) ?? UNRESTRICTED_RULE;
}

export function assertObjectAccess(
  policy: EffectiveRolePolicy,
  objectSlug: string,
  action: ObjectAction,
): RbacAllowed {
  if (policy.base_role === 'read_only' && action !== 'read') {
    throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', `Read-only role cannot ${action} '${objectSlug}' records`);
  }
  if (!getObjectRule(policy, objectSlug).object_access[action]) {
    throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', `Role policy does not allow ${action} on '${objectSlug}' records`);
  }
  return { allowed: true, code: 'OK', message: `${action} allowed on '${objectSlug}'` };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function omitKeys(source: Record<string, unknown>, keys: ReadonlySet<string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(source).filter(([key]) => !keys.has(key)));
}

/** Removes hidden fields, including custom fields nested in `custom_fields` / `values_json`. */
export function applyReadFieldMask(
  record: Record<string, unknown>,
  policy: EffectiveRolePolicy,
  objectSlug: string,
): Record<string, unknown> {
  const { hidden_fields } = getObjectRule(policy, objectSlug);
  if (hidden_fields.length === 0) return { ...record };
  // `_sort_val` is the kernel's copy of the sorted field, which may itself be hidden.
  const hidden = new Set([...hidden_fields, '_sort_val']);
  const out = omitKeys(record, hidden);
  for (const container of CUSTOM_FIELD_CONTAINERS) {
    const nested = out[container];
    if (isPlainRecord(nested)) out[container] = omitKeys(nested, hidden);
  }
  return out;
}

export function assertFieldWriteAllowed(
  patch: Record<string, unknown>,
  policy: EffectiveRolePolicy,
  objectSlug: string,
): RbacAllowed {
  const rule = getObjectRule(policy, objectSlug);
  const blocked = new Set([...rule.hidden_fields, ...rule.readonly_fields]);
  const written = new Set(Object.keys(patch));
  for (const container of CUSTOM_FIELD_CONTAINERS) {
    const nested = patch[container];
    if (isPlainRecord(nested)) for (const key of Object.keys(nested)) written.add(key);
  }
  const offending = [...written].filter((field) => blocked.has(field)).sort();
  if (offending.length > 0) {
    throw new RbacDeniedError(
      'RBAC_FIELD_FORBIDDEN',
      `Role policy does not allow writing ${offending.join(', ')} on '${objectSlug}'`,
      offending,
    );
  }
  return { allowed: true, code: 'OK', message: `Field writes allowed on '${objectSlug}'` };
}

/** Row scope is decided by `owner_id`. Unowned records match only the `all` scope. */
export function matchesRowScope(
  record: Record<string, unknown>,
  policy: EffectiveRolePolicy,
  objectSlug: string,
  actorId: string,
  teamMemberIds: readonly string[] = [],
): boolean {
  const { row_scope } = getObjectRule(policy, objectSlug);
  if (row_scope === 'all') return true;
  const ownerId = record.owner_id;
  if (typeof ownerId !== 'string' || ownerId === '') return false;
  if (ownerId === actorId) return true;
  return row_scope === 'team' && teamMemberIds.includes(ownerId);
}
