import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyReadFieldMask,
  assertFieldWriteAllowed,
  assertObjectAccess,
  collectFilterFields,
  customAnalyticsQuerySchema,
  customRolePolicySchema,
  matchesRowScope,
  objectPermissionRuleSchema,
  RbacDeniedError,
  resolveEffectiveRolePolicy,
  upsertPlaybookRuleSchema,
  upsertReportWidgetSchema,
} from '../dist/rbac.js';

const policy = (slug, rules_json, extra = {}) =>
  customRolePolicySchema.parse({ slug, name: slug, rules_json, assigned_actor_ids_json: ['rep_1'], ...extra });
const resolveFor = (rules_json, extra) => resolveEffectiveRolePolicy([policy('p_one', rules_json, extra)], 'rep_1', 'rep');

describe('role policy schemas', () => {
  it('fills permissive defaults and rejects unknown keys', () => {
    assert.deepEqual(objectPermissionRuleSchema.parse({}), {
      object_access: { read: true, create: true, update: true, delete: true },
      hidden_fields: [],
      readonly_fields: [],
      row_scope: 'all',
    });
    assert.equal(objectPermissionRuleSchema.safeParse({ row_scope: 'everyone' }).success, false);
    assert.equal(objectPermissionRuleSchema.safeParse({ hidden: ['x'] }).success, false);
  });

  it('accepts the wildcard object and rejects malformed or reserved object slugs', () => {
    assert.ok(policy('ok_policy', { '*': {}, deal: {} }));
    for (const key of ['Deal', 'deal; drop', 'constructor']) {
      assert.throws(() => policy('bad_policy', { [key]: {} }), key);
    }
  });
});

describe('resolveEffectiveRolePolicy', () => {
  it('leaves an actor without an assigned policy unrestricted', () => {
    const eff = resolveEffectiveRolePolicy([policy('p_one', { deal: { row_scope: 'owned' } })], 'rep_2', 'rep');
    assert.deepEqual(eff, { base_role: 'rep', policy_slugs: [], rules: {} });
  });

  it('merges several policies with the most restrictive value winning', () => {
    const eff = resolveEffectiveRolePolicy(
      [
        policy('p_one', { deal: { hidden_fields: ['margin'], row_scope: 'team' } }),
        policy('p_two', {
          deal: { object_access: { delete: false }, hidden_fields: ['margin', 'cost'], readonly_fields: ['stage_slug'], row_scope: 'owned' },
        }),
      ],
      'rep_1',
      'rep',
    );
    assert.deepEqual(eff.policy_slugs, ['p_one', 'p_two']);
    assert.deepEqual(eff.rules.deal, {
      object_access: { read: true, create: true, update: true, delete: false },
      hidden_fields: ['margin', 'cost'],
      readonly_fields: ['stage_slug'],
      row_scope: 'owned',
    });
  });

  it('applies one policy wildcard to an object that another policy names', () => {
    const eff = resolveEffectiveRolePolicy(
      [policy('p_one', { '*': { object_access: { delete: false } } }), policy('p_two', { deal: { row_scope: 'team' } })],
      'rep_1',
      'rep',
    );
    assert.equal(eff.rules.deal.object_access.delete, false);
    assert.equal(eff.rules.deal.row_scope, 'team');
    assert.throws(() => assertObjectAccess(eff, 'company', 'delete'), RbacDeniedError);
  });

  it('lets a named object override the wildcard within one policy', () => {
    const eff = resolveFor({ '*': { object_access: { read: false } }, deal: {} });
    assert.equal(assertObjectAccess(eff, 'deal', 'read').allowed, true);
    assert.throws(() => assertObjectAccess(eff, 'company', 'read'), RbacDeniedError);
  });

  it('lowers but never raises the authenticated role', () => {
    assert.equal(resolveFor({}, { base_role: 'read_only' }).base_role, 'read_only');
    assert.equal(resolveFor({}, { base_role: 'admin' }).base_role, 'rep');
    assert.equal(resolveEffectiveRolePolicy([policy('p_one', {})], 'rep_1', 'read_only').base_role, 'read_only');
  });

  it('lets admins bypass policies unless one is written for admins and assigned to them', () => {
    const rules = { deal: { hidden_fields: ['margin'] } };
    const bypass = resolveEffectiveRolePolicy([policy('p_rep', rules)], 'rep_1', 'admin');
    assert.deepEqual(bypass, { base_role: 'admin', policy_slugs: [], rules: {} });
    const scoped = resolveEffectiveRolePolicy([policy('p_admin', rules, { base_role: 'admin' })], 'rep_1', 'admin');
    assert.deepEqual(scoped.rules.deal.hidden_fields, ['margin']);
  });

  it('fails closed when stored rules are malformed', () => {
    const stored = { slug: 'p_bad', base_role: 'rep', rules_json: { deal: { row_scope: 'bogus' } }, assigned_actor_ids_json: ['rep_1'] };
    assert.throws(() => resolveEffectiveRolePolicy([stored], 'rep_1', 'rep'));
  });
});

describe('policy enforcement', () => {
  it('throws the typed denial descriptor and returns it on success', () => {
    const eff = resolveFor({ deal: { object_access: { create: false } } });
    assert.throws(
      () => assertObjectAccess(eff, 'deal', 'create'),
      (err) => err instanceof RbacDeniedError && err.allowed === false && err.code === 'RBAC_OBJECT_FORBIDDEN' && /create/.test(err.message),
    );
    assert.equal(assertObjectAccess(eff, 'deal', 'update').code, 'OK');
  });

  it('denies every write to a read_only actor', () => {
    const eff = resolveEffectiveRolePolicy([], 'viewer', 'read_only');
    assert.equal(assertObjectAccess(eff, 'deal', 'read').allowed, true);
    for (const action of ['create', 'update', 'delete']) {
      assert.throws(() => assertObjectAccess(eff, 'deal', action), RbacDeniedError);
    }
  });

  it('masks core, nested custom, and sort-copy values without mutating the input', () => {
    const eff = resolveFor({ '*': { hidden_fields: ['amount_cents', 'margin'] } });
    const record = {
      id: '1',
      amount_cents: 5,
      _sort_val: 5,
      custom_fields: { margin: 9, region: 'west' },
      values_json: { margin: 9, tier: 'a' },
    };
    const before = structuredClone(record);
    assert.deepEqual(applyReadFieldMask(record, eff, 'deal'), {
      id: '1',
      custom_fields: { region: 'west' },
      values_json: { tier: 'a' },
    });
    assert.deepEqual(record, before);
  });

  it('rejects writes to hidden or readonly fields and lists each one', () => {
    const eff = resolveFor({ deal: { hidden_fields: ['margin'], readonly_fields: ['stage_slug'] } });
    assert.throws(
      () => assertFieldWriteAllowed({ title: 'x', stage_slug: 'won', custom_fields: { margin: 1 } }, eff, 'deal'),
      (err) => err.code === 'RBAC_FIELD_FORBIDDEN' && assert.deepEqual(err.fields, ['margin', 'stage_slug']) === undefined,
    );
    assert.equal(assertFieldWriteAllowed({ title: 'x' }, eff, 'deal').allowed, true);
  });

  it('enforces all, team, and owned row scopes', () => {
    const visible = (row_scope, owner_id) =>
      matchesRowScope({ owner_id }, resolveFor({ deal: { row_scope } }), 'deal', 'rep_1', ['rep_2']);
    const owners = ['rep_1', 'rep_2', 'rep_3', null];
    assert.deepEqual(owners.map((o) => visible('all', o)), [true, true, true, true]);
    assert.deepEqual(owners.map((o) => visible('team', o)), [true, true, false, false]);
    assert.deepEqual(owners.map((o) => visible('owned', o)), [true, false, false, false]);
  });
});

describe('playbook rule, widget, and analytics schemas', () => {
  const rule = (extra) => ({
    slug: 'big_deal',
    name: 'Big deal',
    trigger_event: 'crm_deal_won',
    actions_json: [{ type: 'create_task', title: 'Kick off' }],
    ...extra,
  });
  const nest = (depth) => {
    let node = { op: 'is_null', field: 'a' };
    for (let i = 1; i < depth; i += 1) node = { op: 'not', child: node };
    return node;
  };

  it('accepts all five actions and applies defaults', () => {
    const parsed = upsertPlaybookRuleSchema.parse(
      rule({
        filter_json: { op: 'and', children: [{ op: 'gte', field: 'amount_cents', value: 100 }] },
        actions_json: [
          { type: 'create_task', title: 'Kick off' },
          { type: 'queue_proposal', kind: 'stage_move', headline: 'Move', rationale: 'Signed' },
          { type: 'enroll_cadence', cadence_slug: 'onboarding' },
          { type: 'emit_webhook', event_type: 'crm.deal_big' },
          { type: 'add_memory', category: 'commitment', summary: 'Signed' },
        ],
      }),
    );
    assert.equal(parsed.enabled, true);
    assert.equal(parsed.object_slug, 'deal');
    assert.equal(parsed.actions_json[0].priority, 'normal');
  });

  it('rejects unknown actions, webhook URLs, and empty action lists', () => {
    for (const actions_json of [
      [{ type: 'send_email', to: 'a@b.co' }],
      [{ type: 'emit_webhook', event_type: 'x_event', target_url: 'https://evil.test' }],
      [],
    ]) {
      assert.equal(upsertPlaybookRuleSchema.safeParse(rule({ actions_json })).success, false);
    }
  });

  it('bounds filters to the kernel limits, including hostile nesting', () => {
    const ok = (filter_json) => upsertPlaybookRuleSchema.safeParse(rule({ filter_json })).success;
    const leaves = (n) => ({ op: 'or', children: Array.from({ length: n }, () => ({ op: 'is_null', field: 'a' })) });
    assert.equal(ok(nest(10)), true);
    assert.equal(ok(nest(11)), false);
    assert.equal(ok(nest(50_000)), false);
    assert.equal(ok(leaves(63)), true);
    assert.equal(ok(leaves(64)), false);
    assert.equal(ok({ op: 'in', field: 'a', values: Array(101).fill(1) }), false);
    assert.equal(ok({ op: 'raw', field: 'a', value: '1=1' }), false);
    assert.equal(ok({ op: 'eq', field: 'a; DROP TABLE x', value: 1 }), false);
  });

  it('allowlists widget types and metrics and rejects unsafe group_by', () => {
    const widget = { slug: 'by_stage', title: 'By stage', widget_type: 'bar', object_slug: 'deal', metric: 'count' };
    assert.equal(upsertReportWidgetSchema.parse(widget).group_by, null);
    assert.equal(upsertReportWidgetSchema.safeParse({ ...widget, widget_type: 'pie' }).success, false);
    assert.equal(customAnalyticsQuerySchema.parse({ object_slug: 'deal', metric: 'count' }).limit, 50);
    assert.equal(customAnalyticsQuerySchema.safeParse({ object_slug: 'deal', metric: 'max_id' }).success, false);
    assert.equal(customAnalyticsQuerySchema.safeParse({ object_slug: 'deal', metric: 'count', limit: 201 }).success, false);
    for (const group_by of ['1; DROP TABLE crm_deals', "a'b", '__proto__', 'constructor']) {
      assert.equal(customAnalyticsQuerySchema.safeParse({ object_slug: 'deal', metric: 'count', group_by }).success, false);
    }
  });

  it('collects every field a filter touches', () => {
    const filter = { op: 'or', children: [{ op: 'not', child: { op: 'eq', field: 'a', value: 1 } }, { op: 'is_null', field: 'b' }] };
    assert.deepEqual(collectFilterFields(filter).sort(), ['a', 'b']);
    assert.deepEqual(collectFilterFields(null), []);
  });
});
