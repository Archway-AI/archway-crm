import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildFilterAstFromRules,
  evaluateRecordAgainstAst,
  getFilterFields,
  joinListInput,
  nextRuleId,
  operatorsForType,
  parseFilterAstToRules,
  readRecordField,
  splitListInput,
} from '../src/lib/directory-filter-ast.ts';

const dealFields = getFilterFields('deal');
const contractFields = getFilterFields('wholesale_contract', [
  { slug: 'tier', label: 'Tier', field_type: 'select', config_json: { options: ['enterprise', 'growth'] } },
  { slug: 'annual_commitment', label: 'Annual Commitment', field_type: 'money' },
  { slug: 'renewal_date', label: 'Renewal Date', field_type: 'date' },
  { slug: 'auto_renew', label: 'Auto Renew', field_type: 'boolean' },
  { slug: 'seats', label: 'Seats', field_type: 'number' },
]);

let seq = 0;
const rule = (field, op, ...values) => ({ kind: 'condition', id: `rule_${(seq += 1)}`, field, op, values });
const build = (combinator, rules, fields = dealFields) => buildFilterAstFromRules({ combinator, rules }, fields);

describe('getFilterFields', () => {
  it('combines standard and custom fields, with core fields winning a slug clash', () => {
    const fields = getFilterFields('deal', [
      { slug: 'region', label: 'Region', field_type: 'text' },
      { slug: 'title', label: 'Shadow title', field_type: 'number' },
    ]);
    assert.deepEqual(fields.filter((f) => f.key === 'title').map((f) => f.type), ['text']);
    assert.ok(fields.some((f) => f.key === 'region'));
  });

  it('reads select options from config_json and treats unknown types as text', () => {
    assert.deepEqual(contractFields.find((f) => f.key === 'tier').options, ['enterprise', 'growth']);
    const [, formula] = getFilterFields('retainer', [{ slug: 'margin', label: 'Margin', field_type: 'formula' }]);
    assert.equal(formula.type, 'text');
  });

  it('does not offer person consent_state, which the kernel schema does not register', () => {
    assert.ok(!getFilterFields('person').some((f) => f.key === 'consent_state'));
  });
});

describe('buildFilterAstFromRules', () => {
  it('wraps typed leaves in the chosen combinator', () => {
    assert.deepEqual(
      build('and', [
        rule('stage_slug', 'eq', 'proposal'),
        rule('amount_cents', 'gte', '$25,000.50'),
        rule('close_date', 'lt', '2027-01-01'),
        rule('title', 'contains', 'wholesale'),
      ]),
      {
        op: 'and',
        children: [
          { op: 'eq', field: 'stage_slug', value: 'proposal' },
          { op: 'gte', field: 'amount_cents', value: 2_500_050 },
          { op: 'lt', field: 'close_date', value: '2027-01-01' },
          { op: 'contains', field: 'title', value: 'wholesale' },
        ],
      },
    );
    assert.equal(build('or', [rule('status', 'eq', 'open'), rule('status', 'eq', 'won')]).op, 'or');
  });

  it('emits the kernel `values` array for list operators', () => {
    assert.deepEqual(build('and', [rule('status', 'in', 'open', 'won')]).children[0], {
      op: 'in',
      field: 'status',
      values: ['open', 'won'],
    });
  });

  it('types number, boolean and null checks the way the kernel expects', () => {
    assert.deepEqual(
      build(
        'and',
        [rule('seats', 'gt', '12'), rule('auto_renew', 'eq', 'false'), rule('renewal_date', 'is_null')],
        contractFields,
      ).children,
      [
        { op: 'gt', field: 'seats', value: 12 },
        { op: 'eq', field: 'auto_renew', value: false },
        { op: 'is_null', field: 'renewal_date' },
      ],
    );
  });

  it('skips incomplete, mistyped, unknown and incompatible rules', () => {
    assert.equal(build('or', []), null);
    assert.equal(
      build('and', [
        rule('title', 'contains', '  '),
        rule('amount_cents', 'gte', '$'),
        rule('amount_cents', 'gte', 'lots'),
        rule('close_date', 'gte', 'tomorrow'),
        rule('status', 'in'),
        rule('title', 'gt', 'a'),
        rule('amount_cents', 'contains', '5'),
        rule('not_a_field', 'eq', 'x'),
      ]),
      null,
    );
  });
});

describe('parseFilterAstToRules', () => {
  it('round-trips every offered operator for every field', () => {
    const sample = {
      number: '7',
      money: '1999.99',
      date: '2026-12-30',
      timestamptz: '2026-12-30',
      boolean: 'true',
      uuid: '01944444-1000-7000-8000-000000000001',
    };
    for (const fields of [dealFields, contractFields, getFilterFields('company'), getFilterFields('person')]) {
      for (const field of fields) {
        for (const op of operatorsForType(field.type)) {
          const values = op.startsWith('is_') ? [] : [sample[field.type] ?? 'alpha'];
          const ast = build('or', [rule(field.key, op, ...values)], fields);
          assert.ok(ast, `${field.key} ${op} did not compile`);
          const parsed = parseFilterAstToRules(ast, fields);
          assert.equal(parsed.rules[0].kind, 'condition', `${field.key} ${op} did not parse to a chip`);
          assert.deepEqual(parsed.rules[0].values, values);
          assert.deepEqual(buildFilterAstFromRules(parsed, fields), ast);
        }
      }
    }
  });

  it('accepts a bare leaf, as older saved views store it', () => {
    const { combinator, rules } = parseFilterAstToRules(
      { op: 'gte', field: 'amount_cents', value: 4_000_000 },
      dealFields,
    );
    assert.equal(combinator, 'and');
    assert.deepEqual(rules, [
      { kind: 'condition', id: 'rule_1', field: 'amount_cents', op: 'gte', values: ['40000'] },
    ]);
  });

  it('flattens nested groups that share the combinator', () => {
    const { rules } = parseFilterAstToRules(
      {
        op: 'and',
        children: [
          { op: 'eq', field: 'status', value: 'open' },
          {
            op: 'and',
            children: [
              { op: 'gte', field: 'close_date', value: '2026-10-01' },
              { op: 'lte', field: 'close_date', value: '2026-12-31' },
            ],
          },
        ],
      },
      dealFields,
    );
    assert.deepEqual(rules.map((r) => r.op), ['eq', 'gte', 'lte']);
  });

  it('keeps branches it cannot edit so nothing is silently dropped', () => {
    const ast = {
      op: 'and',
      children: [
        { op: 'eq', field: 'status', value: 'open' },
        { op: 'or', children: [{ op: 'eq', field: 'owner_id', value: 'alice' }, { op: 'is_null', field: 'owner_id' }] },
        { op: 'not', child: { op: 'eq', field: 'stage_slug', value: 'proposal' } },
        { op: 'eq', field: 'company_id', value: '01944444-1000-7000-8000-000000000001' },
        { op: 'eq', field: 'amount_cents', value: 'not money' },
      ],
    };
    const parsed = parseFilterAstToRules(ast, dealFields);
    assert.deepEqual(parsed.rules.map((r) => r.kind), ['condition', 'nested', 'nested', 'nested', 'nested']);
    assert.deepEqual(buildFilterAstFromRules(parsed, dealFields), ast);
  });

  it('does not turn a match-nothing filter into a match-everything one', () => {
    const parsed = parseFilterAstToRules({ op: 'or', children: [] }, dealFields);
    assert.equal(evaluateRecordAgainstAst({ id: '1' }, buildFilterAstFromRules(parsed, dealFields)), false);
  });

  it('issues ids that do not collide after a delete', () => {
    const { rules } = parseFilterAstToRules(
      { op: 'or', children: ['open', 'won', 'lost'].map((value) => ({ op: 'eq', field: 'status', value })) },
      dealFields,
    );
    assert.equal(nextRuleId(rules.slice(1)), 'rule_4');
    assert.equal(nextRuleId([]), 'rule_1');
  });
});

describe('evaluateRecordAgainstAst', () => {
  const deal = {
    title: 'Northstar Rollout',
    status: 'open',
    amount_cents: '4800000',
    close_date: '2026-12-30T00:00:00.000Z',
    owner_id: null,
  };
  const matches = (ast, record = deal) => evaluateRecordAgainstAst(record, ast);

  it('matches everything without a filter', () => {
    assert.equal(matches(null), true);
  });

  it('combines and, or and not', () => {
    const open = { op: 'eq', field: 'status', value: 'open' };
    const lost = { op: 'eq', field: 'status', value: 'lost' };
    assert.equal(matches({ op: 'and', children: [open, lost] }), false);
    assert.equal(matches({ op: 'or', children: [open, lost] }), true);
    assert.equal(matches({ op: 'not', child: lost }), true);
  });

  it('compares bigint strings numerically and calendar dates by day', () => {
    assert.equal(matches({ op: 'gt', field: 'amount_cents', value: 900_000 }), true);
    assert.equal(matches({ op: 'eq', field: 'close_date', value: '2026-12-30' }), true);
    assert.equal(matches({ op: 'gt', field: 'close_date', value: '2026-12-30' }), false);
    assert.equal(matches({ op: 'lt', field: 'close_date', value: '2027-01-01' }), true);
  });

  it('follows kernel text semantics: contains ignores case, equality does not', () => {
    assert.equal(matches({ op: 'contains', field: 'title', value: 'northSTAR' }), true);
    assert.equal(matches({ op: 'starts_with', field: 'title', value: 'north' }), true);
    assert.equal(matches({ op: 'eq', field: 'status', value: 'Open' }), false);
    assert.equal(matches({ op: 'in', field: 'status', values: ['won', 'open'] }), true);
    assert.equal(matches({ op: 'not_in', field: 'status', values: ['won', 'open'] }), false);
  });

  it('treats comparisons with NULL as unknown, as Postgres does', () => {
    const ownerIsAlice = { op: 'eq', field: 'owner_id', value: 'alice' };
    assert.equal(matches({ op: 'neq', field: 'owner_id', value: 'alice' }), false);
    assert.equal(matches({ op: 'not', child: ownerIsAlice }), false);
    assert.equal(matches({ op: 'or', children: [ownerIsAlice, { op: 'is_null', field: 'owner_id' }] }), true);
    assert.equal(matches({ op: 'is_not_null', field: 'owner_id' }), false);
  });

  it('reads custom values from values_json and custom_fields', () => {
    const ast = { op: 'gte', field: 'seats', value: 10 };
    assert.equal(matches(ast, { values_json: { seats: 12 } }), true);
    assert.equal(matches(ast, { custom_fields: { seats: 4 } }), false);
    assert.equal(readRecordField({ values_json: {} }, 'constructor'), undefined);
    assert.equal(readRecordField({ values_json: { tier: 'growth' } }, 'tier'), 'growth');
  });
});

describe('list input', () => {
  it('splits on commas and keeps quoted values whole', () => {
    assert.deepEqual(splitListInput('Retail,  Hospitality, ,"Smith, Jones"'), ['Retail', 'Hospitality', 'Smith, Jones']);
  });

  it('round-trips values that contain commas and quotes', () => {
    const values = ['Acme, Inc.', 'The "Best" Co', 'Plain'];
    assert.deepEqual(splitListInput(joinListInput(values)), values);
  });
});
