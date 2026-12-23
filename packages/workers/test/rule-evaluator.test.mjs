import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  evaluateCustomPlaybookRules,
  evaluateFilterNodeOnObject as matches,
  FilterEvaluationError,
} from '../dist/rule-evaluator.js';

const leaf = (op, field, value) => ({ op, field, value });
const DATA = { amount_cents: 5000, big: '900', stage: 'Negotiation', at: '2026-12-23T10:00:00Z', vip: true, empty: null };

describe('evaluateFilterNodeOnObject', () => {
  it('evaluates every leaf operator', () => {
    const cases = [
      [leaf('eq', 'amount_cents', 5000), true],
      [leaf('eq', 'vip', true), true],
      [leaf('neq', 'stage', 'Won'), true],
      [leaf('neq', 'amount_cents', 5000), false],
      [leaf('gt', 'amount_cents', 5000), false],
      [leaf('gte', 'amount_cents', 5000), true],
      [leaf('lt', 'amount_cents', 5001), true],
      [leaf('lte', 'amount_cents', 4999), false],
      [leaf('contains', 'stage', 'NEGO'), true],
      [leaf('starts_with', 'stage', 'got'), false],
      [{ op: 'in', field: 'amount_cents', values: [1, 5000] }, true],
      [{ op: 'in', field: 'stage', values: [] }, false],
      [{ op: 'not_in', field: 'stage', values: ['Won'] }, true],
      [{ op: 'is_null', field: 'empty' }, true],
      [{ op: 'is_not_null', field: 'missing' }, false],
    ];
    for (const [filter, expected] of cases) assert.equal(matches(filter, DATA), expected, JSON.stringify(filter));
  });

  it('compares numeric strings as numbers and ISO dates as instants', () => {
    assert.equal(matches(leaf('gt', 'big', 1000), DATA), false);
    assert.equal(matches(leaf('lt', 'big', 1000), DATA), true);
    assert.equal(matches(leaf('gt', 'at', '2026-12-23T10:30:00+01:00'), DATA), true);
    assert.equal(matches(leaf('gt', 'stage', 10), DATA), false);
  });

  it('recurses through and, or, and not', () => {
    const filter = {
      op: 'and',
      children: [
        { op: 'or', children: [leaf('eq', 'stage', 'Won'), leaf('gte', 'amount_cents', 1000)] },
        { op: 'not', child: leaf('eq', 'vip', false) },
      ],
    };
    assert.equal(matches(filter, DATA), true);
    assert.equal(matches({ op: 'and', children: [] }, DATA), true);
    assert.equal(matches({ op: 'or', children: [] }, DATA), false);
    assert.equal(matches(null, DATA), true);
  });

  it('treats a missing field as unknown, as SQL does, even under not', () => {
    for (const op of ['eq', 'neq', 'gt', 'contains']) {
      assert.equal(matches(leaf(op, 'missing', 'x'), DATA), false);
      assert.equal(matches({ op: 'not', child: leaf(op, 'missing', 'x') }, DATA), false);
    }
    assert.equal(matches(leaf('neq', 'toString', 'x'), DATA), false);
  });

  it('throws on unknown operators and excessive depth', () => {
    assert.throws(() => matches(leaf('regex', 'stage', '.*'), DATA), FilterEvaluationError);
    let deep = leaf('eq', 'vip', true);
    for (let i = 0; i < 10; i += 1) deep = { op: 'not', child: deep };
    assert.throws(() => matches(deep, DATA), FilterEvaluationError);
  });
});

describe('evaluateCustomPlaybookRules', () => {
  const event = {
    event_id: 'evt_1',
    org_id: 'org_a',
    event_name: 'crm_deal_won',
    occurred_at: '2026-12-23T00:00:00Z',
    properties: DATA,
  };
  const task = { type: 'create_task', title: 'Go', priority: 'normal' };
  const memory = { type: 'add_memory', category: 'commitment', summary: 'Won', confidence_bps: 8500 };
  const rule = (slug, extra = {}) => ({
    slug,
    trigger_event: 'crm_deal_won',
    object_slug: 'deal',
    enabled: true,
    filter_json: null,
    actions_json: [task],
    ...extra,
  });

  it('runs only enabled, same-org rules whose trigger and filter match', async () => {
    const calls = [];
    const out = await evaluateCustomPlaybookRules(
      [
        rule('hit', { org_id: 'org_a', filter_json: leaf('gte', 'amount_cents', 5000), actions_json: [task, memory] }),
        rule('disabled', { enabled: false }),
        rule('other_event', { trigger_event: 'crm_quote_paid' }),
        rule('other_org', { org_id: 'org_b' }),
        rule('filtered', { filter_json: leaf('gt', 'amount_cents', 5000) }),
      ],
      event,
      {
        create_task: (action, ctx) => calls.push([action.title, ctx.idempotencyKey]),
        add_memory: async (action, ctx) => calls.push([action.summary, ctx.idempotencyKey]),
      },
    );
    assert.deepEqual(out.matchedRules, ['hit']);
    assert.deepEqual(calls, [['Go', 'org_a:evt_1:hit:0'], ['Won', 'org_a:evt_1:hit:1']]);
    assert.deepEqual(out.executedActions.map((a) => a.action_type), ['create_task', 'add_memory']);
    assert.deepEqual(out.errors, []);
  });

  it('collects failures without stopping other actions or rules', async () => {
    const out = await evaluateCustomPlaybookRules(
      [
        rule('bad_filter', { filter_json: leaf('regex', 'stage', 'x') }),
        rule('partial', { actions_json: [task, { type: 'enroll_cadence', cadence_slug: 'intro' }, memory] }),
      ],
      event,
      { create_task: () => { throw new Error('boom'); }, add_memory: () => {} },
    );
    assert.deepEqual(out.matchedRules, ['partial']);
    assert.deepEqual(out.executedActions.map((a) => a.action_type), ['add_memory']);
    assert.deepEqual(out.errors.map((e) => [e.rule_slug, e.action_index]), [['bad_filter', null], ['partial', 0], ['partial', 1]]);
    assert.equal(out.errors[1].message, 'boom');
  });

  it('runs once across redelivery with claimAction, and retries an action that failed', async () => {
    const claimed = new Set();
    let runs = 0;
    const handlers = {
      claimAction: ({ idempotencyKey }) => !claimed.has(idempotencyKey) && Boolean(claimed.add(idempotencyKey)),
      releaseAction: ({ idempotencyKey }) => void claimed.delete(idempotencyKey),
      create_task: () => {
        runs += 1;
        if (runs === 1) throw new Error('transient');
      },
    };
    const rules = [rule('once'), rule('once')];
    const first = await evaluateCustomPlaybookRules(rules, event, handlers);
    assert.equal(first.errors.length, 1);
    const second = await evaluateCustomPlaybookRules(rules, event, handlers);
    assert.equal(second.executedActions.length, 1);
    const third = await evaluateCustomPlaybookRules(rules, event, handlers);
    assert.deepEqual([third.executedActions.length, third.errors.length, runs], [0, 0, 2]);
  });
});
