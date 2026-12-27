import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { describe, it } from 'node:test';
import {
  evaluateFormulaField,
  evaluateFormulaFieldsForRecord,
  evaluateValidationRules,
  FormulaError,
  parseFormulaExpression,
} from '../dist/v23-rules-formulas.js';

const NOW = Date.parse('2026-06-15T12:00:00Z');
const context = {
  nowMs: NOW,
  record: {
    title: 'Acme Expansion',
    // Postgres bigints can arrive as strings.
    amount_cents: '4800000',
    probability_bps: 2500,
    status: 'open',
    close_date: null,
    stage_entered_at: new Date('2026-06-01T00:00:00Z'),
    tags: ['a'],
    custom_fields: { seats: 40, region: 'EMEA', amount_cents: 1 },
    values_json: { discount: 0.1, nested: { deep: 7 } },
  },
  related: {
    deals: [
      { amount_cents: '10000', status: 'open', stage_slug: 'proposal' },
      { amount_cents: 30000, status: 'open', stage_slug: 'qualification' },
      { amount_cents: '900000', status: 'won', stage_slug: 'closed_won' },
      { amount_cents: null, status: 'lost' },
    ],
    people: [{ custom_fields: { vip: true } }, { custom_fields: { vip: false } }],
    activities: [
      { kind: 'call', occurred_at: '2026-06-10T10:00:00Z' },
      { kind: 'email', occurred_at: '2026-06-12T08:00:00Z' },
      { kind: 'email', occurred_at: '2026-06-12T09:00:00+05:00' },
    ],
    quotes: [],
    documents: [{ doc_kind: 'msa' }],
  },
};

const run = (expression, ctx = context) => evaluateFormulaField(expression, ctx);
const value = (expression, ctx = context) => {
  const out = run(expression, ctx);
  assert.equal(out.ok, true, `${expression}: ${out.error}`);
  return out.value;
};
const fails = (expression, pattern) => {
  const out = run(expression);
  assert.equal(out.ok, false, `${expression} should fail`);
  assert.equal(out.value, null);
  assert.match(out.error, pattern);
};
const table = (cases) => {
  for (const [expression, expected] of cases) assert.deepEqual(value(expression), expected, expression);
};

describe('formula evaluation', () => {
  it('applies operator precedence and associativity', () => {
    table([
      ['1 + 2 * 3', 7],
      ['(1 + 2) * 3', 9],
      ['10 - 3 - 2', 5],
      ['100 / 10 / 5', 2],
      ['-2 * -3', 6],
      ['2 - -2', 4],
      ['TRUE OR FALSE AND FALSE', true],
      ['NOT 1 = 2', true],
      ['NOT TRUE OR TRUE', true],
      ['not (true and false)', true],
      ['1 + 1 = 2 AND 3 > 2', true],
      ['1 + 1 == 2 && !(3 < 2) || FALSE', true],
      ['TRUE == !FALSE', true],
      // `!` negates only the 2, while NOT negates the whole comparison.
      ['!2 = 3', false],
      ['NOT 2 = 3', true],
    ]);
  });

  it('reads core columns, nested paths and flat custom fields', () => {
    table([
      ['amount_cents / 100', 48000],
      ['seats * 2', 80],
      ['values_json.discount', 0.1],
      ['discount', 0.1],
      ['nested.deep', 7],
      ['custom_fields.region', 'EMEA'],
      ['missing_field', null],
      ['stage_entered_at', '2026-06-01T00:00:00.000Z'],
    ]);
  });

  it('never reads inherited properties', () => {
    table([
      ['constructor', null],
      ['__proto__', null],
      ['title.length', null],
      ['constructor.constructor', null],
    ]);
  });

  it('keeps unknown amounts unknown', () => {
    table([
      ['missing_field + 1', null],
      ['-missing_field', null],
      ['missing_field > 1', false],
      ['close_date = NULL', true],
      ['title != null', true],
      ['COALESCE(missing_field, 0) + 1', 1],
    ]);
  });

  it('compares numbers, numeric strings and dates by value', () => {
    table([
      ['amount_cents > 900', true],
      ['amount_cents = 4800000', true],
      ['"900" < "4800000"', true],
      ['status = "open"', true],
      ["status = 'Open'", false],
      ['stage_entered_at > "2026-05-31"', true],
      ['"2026-06-12T09:00:00+05:00" < "2026-06-12T08:00:00Z"', true],
      ['1 = TRUE', false],
    ]);
  });

  it('supports every scalar function', () => {
    table([
      ['ROUND(2.5)', 3],
      ['ROUND(-2.5)', -3],
      ['ROUND(1.005, 2)', 1.01],
      ['ROUND(0.0000001, 2)', 0],
      ['FLOOR(-1.5)', -2],
      ['CEIL(1.2)', 2],
      ['ABS(-4)', 4],
      ['MIN(3, 1, 2)', 1],
      ['MAX(3, missing_field, amount_cents)', 4800000],
      ['IF(amount_cents > 1000, "big", "small")', 'big'],
      ['IF(missing_field, 1, 2)', 2],
      ['COALESCE(missing_field, close_date, region)', 'EMEA'],
      ['CONCAT(region, ": ", seats, missing_field)', 'EMEA: 40'],
      ['lower(region)', 'emea'],
      ['UPPER("abc")', 'ABC'],
      ['DAYS_SINCE(stage_entered_at)', 14],
      ['DAYS_SINCE("2026-06-20")', -5],
      ['DAYS_SINCE(close_date)', null],
      ['"it\\"s"', 'it"s'],
    ]);
  });

  it('evaluates only the branch it needs', () => {
    table([
      ['IF(TRUE, 1, 1 / 0)', 1],
      ['FALSE AND 1 / 0', false],
      ['TRUE OR 1 / 0', true],
      ['COALESCE(1, 1 / 0)', 1],
    ]);
  });

  it('rolls up related records', () => {
    table([
      ['COUNT(deals)', 4],
      ['COUNT(people)', 2],
      ['COUNT(activities)', 3],
      ['COUNT(quotes)', 0],
      ['COUNT(documents)', 1],
      ['SUM(deals.amount_cents)', 940000],
      ['AVG(deals.amount_cents, status = "open")', 20000],
      ['MIN(deals.amount_cents)', 10000],
      ['MAX(deals.amount_cents)', 900000],
      ['MAX(activities.occurred_at)', '2026-06-12T08:00:00Z'],
      ['DAYS_SINCE(MAX(activities.occurred_at))', 3],
      ['SUM(quotes.total_cents)', 0],
      ['AVG(quotes.total_cents)', null],
      ['MAX(quotes.total_cents)', null],
      // The only lost deal has a hidden amount, so its total is unknown rather than zero.
      ['SUM(deals.amount_cents, status="lost")', null],
    ]);
  });

  it('evaluates a rollup filter against each related row', () => {
    table([
      ['COUNT(deals, status="open")', 2],
      ['SUM(deals.amount_cents, status="open")', 40000],
      ['COUNT(deals, status="open" AND amount_cents > 20000)', 1],
      ['COUNT(people, vip = TRUE)', 1],
      ['COUNT(deals, NOT status="open")', 2],
      // The parent has a title but the deals do not.
      ['COUNT(deals, title = "Acme Expansion")', 0],
      ['SUM(deals.amount_cents, status="open") / COUNT(deals, status="open")', 20000],
    ]);
  });

  it('treats absent related data as no rows', () => {
    assert.equal(value('COUNT(deals)', { record: {} }), 0);
  });

  it('reports evaluation errors without throwing', () => {
    fails('1 / 0', /Division by zero/);
    fails('title * 2', /expects a number/);
    fails('title + 1', /expects a number/);
    fails('1e308 * 10', /out of range/);
    fails('tags', /single value/);
    fails('DAYS_SINCE("soon")', /ISO date/);
    fails('DAYS_SINCE("2026-02-30")', /ISO date/);
    fails('ROUND(1, 99)', /digits/);
    fails('TRUE > 1', /Cannot compare/);
    fails('MAX(1, "abc")', /cannot compare/);
    assert.equal(evaluateFormulaField(undefined, context).ok, false);
  });

  it('caps the length of text results', () => {
    const big = { record: { t: 'x'.repeat(6000) } };
    assert.equal(value('CONCAT(t)', big).length, 6000);
    assert.equal(run('CONCAT(t, t)', big).ok, false);
  });

  it('evaluates a set of fields and nulls only the broken one', () => {
    const out = evaluateFormulaFieldsForRecord(
      [
        { slug: 'weighted', expression: 'ROUND(amount_cents * probability_bps / 10000)' },
        { slug: 'broken', expression: '1 +' },
        { slug: 'disabled', expression: '1', enabled: false },
        { slug: 'age', expression: 'DAYS_SINCE(stage_entered_at)' },
      ],
      context,
    );
    assert.deepEqual(out, { weighted: 1200000, broken: null, age: 14 });
  });
});

describe('formula parsing', () => {
  it('distinguishes scalar MIN and MAX from rollups', () => {
    assert.equal(parseFormulaExpression('MAX(1, 2)').type, 'call');
    assert.deepEqual(parseFormulaExpression('MAX(deals.amount_cents)'), {
      type: 'rollup',
      fn: 'MAX',
      collection: 'deals',
      field: 'amount_cents',
      filter: null,
    });
  });

  it('rejects malformed formulas with a FormulaError', () => {
    const bad = [
      '', '   ', '1 +', '(1', '1)', '1 2', 'a b', '"open', '"\\x"', '1 < 2 < 3', '1..2', '12abc', 'a.', '@', 'a; b',
      'a === b', 'a & b', '`x`', 'a[0]', 'NOPE(1)', 'eval("1")', 'ABS()', 'ABS(1, 2)', 'IF(1, 2)', 'MIN()', 'ABS(1,)',
      'COUNT()', 'COUNT(title)', 'COUNT(deals.id)', 'SUM(deals)', 'SUM(1, 2)', 'deals.amount_cents + 1', 'deals',
      'MAX(deals.amount_cents, 100)', 'COUNT(deals, COUNT(people) > 1)', 'COUNT(deals, status="open", 1=1)', 'AND', '1 + OR',
    ];
    for (const expression of bad) {
      assert.throws(() => parseFormulaExpression(expression), FormulaError, JSON.stringify(expression));
    }
  });

  it('points at the offending character', () => {
    assert.throws(() => parseFormulaExpression('1 + @'), (err) => err.position === 4);
  });

  it('allows depth 16 and rejects depth 17', () => {
    const minus = (n) => `${'-'.repeat(n)}1`;
    assert.equal(value(minus(15)), -1);
    assert.throws(() => parseFormulaExpression(minus(16)), /max depth 16/);
    const parens = (n) => `${'('.repeat(n)}1${')'.repeat(n)}`;
    assert.equal(value(parens(16)), 1);
    assert.throws(() => parseFormulaExpression(parens(17)), /max depth 16/);
    assert.throws(() => parseFormulaExpression(parens(1900)), /max depth 16/);
  });

  it('counts each operator in a flat chain as one level', () => {
    const sum = (n) => Array(n).fill('1').join(' + ');
    assert.equal(value(sum(16)), 16);
    assert.throws(() => parseFormulaExpression(sum(17)), /max depth 16/);
  });

  it('allows 128 nodes and rejects 129', () => {
    const max = (n) => `MAX(${Array.from({ length: n }, (_, i) => i).join(',')})`;
    assert.equal(value(max(127)), 126);
    assert.throws(() => parseFormulaExpression(max(128)), /max 128 nodes/);
  });

  it('rejects oversized text before tokenizing it', () => {
    assert.throws(() => parseFormulaExpression(' '.repeat(5000)), /too long/);
  });

  it('executes parser, formulas, and validation rules under V8 --disallow-code-generation-from-strings', () => {
    const moduleUrl = new URL('../dist/v23-rules-formulas.js', import.meta.url).href;
    const probeScript = [
      "import assert from 'node:assert/strict';",
      `const mod = await import(${JSON.stringify(moduleUrl)});`,
      "assert.throws(() => new Function('return 1')(), EvalError);",
      "assert.throws(() => (0, eval)('1 + 1'), EvalError);",
      'const ctx = {',
      `  nowMs: ${NOW},`,
      "  record: { amount_cents: '4800000', probability_bps: 2500, status: 'open', custom_fields: { region: 'EMEA' } },",
      "  related: { deals: [{ amount_cents: '10000', status: 'open' }, { amount_cents: 30000, status: 'open' }] },",
      '};',
      "const ast = mod.parseFormulaExpression('ROUND(amount_cents * probability_bps / 10000) + SUM(deals.amount_cents, status=\"open\")');",
      "const evaluated = mod.evaluateFormulaField('ROUND(amount_cents * probability_bps / 10000) + SUM(deals.amount_cents, status=\"open\")', ctx);",
      "const batch = mod.evaluateFormulaFieldsForRecord([{ slug: 'region_tag', expression: 'CONCAT(lower(region), \":\", COUNT(deals))' }], ctx);",
      "const adv = mod.evaluateFormulaField('eval(\"1+1\")', ctx);",
      "const rules = mod.evaluateValidationRules([{ slug: 'r1', requirements: { min_amount_cents: 100000 } }], ctx.record, ctx.related);",
      'process.stdout.write(JSON.stringify({ astType: ast.type, evaluated, batch, advOk: adv.ok, rulesValid: rules.valid }));',
    ].join('\n');

    const raw = execFileSync(
      process.execPath,
      ['--disallow-code-generation-from-strings', '--input-type=module', '-e', probeScript],
      { encoding: 'utf8' },
    );
    assert.deepEqual(JSON.parse(raw), {
      astType: 'binary',
      evaluated: { ok: true, value: 1240000 },
      batch: { region_tag: 'emea:2' },
      advOk: false,
      rulesValid: true,
    });
  });
});

describe('validation rules', () => {
  const rule = (requirements, conditions) => ({ slug: 'r1', name: 'Rule one', conditions, requirements });
  const codes = (r, record, related) => evaluateValidationRules([r].flat(), record, related).violations.map((v) => v.code);

  it('applies a rule only when every condition matches', () => {
    const record = { stage_slug: 'proposal', status: 'open', amount_cents: '500000', custom_fields: { region: 'EMEA' } };
    const applies = (conditions) => !evaluateValidationRules([rule({ required_fields: ['nope'] }, conditions)], record).valid;
    for (const conditions of [
      undefined,
      null,
      {},
      { stage_slug: 'proposal' },
      { stage_slug: ['proposal', 'closed_won'], status: 'open' },
      { stage_slug: [] },
      { field_equals: { region: 'EMEA', amount_cents: 500000 } },
      { min_amount_cents: 500000 },
    ]) {
      assert.equal(applies(conditions), true, JSON.stringify(conditions));
    }
    for (const conditions of [
      { stage_slug: 'closed_won' },
      { stage_slug: 'proposal', status: 'won' },
      { field_equals: { region: 'APAC' } },
      { min_amount_cents: 500001 },
    ]) {
      assert.equal(applies(conditions), false, JSON.stringify(conditions));
    }
  });

  it('skips a disabled rule', () => {
    assert.equal(evaluateValidationRules([{ ...rule({ required_fields: ['x'] }), enabled: false }], {}).valid, true);
  });

  it('treats blanks as missing but accepts zero and false', () => {
    const required = (field, record) => codes(rule({ required_fields: [field] }), record);
    for (const empty of [undefined, null, '', '  ', [], {}]) assert.deepEqual(required('a', { a: empty }), ['required_field']);
    for (const filled of [0, false, 'x', ['x'], new Date(NOW)]) assert.deepEqual(required('a', { a: filled }), []);
    assert.deepEqual(required('po_number', { custom_fields: { po_number: 'PO-1' } }), []);
  });

  it('requires booleans to be checked', () => {
    const checked = rule({ checked_booleans: ['legal_ok'] });
    assert.deepEqual(codes(checked, { legal_ok: true }), []);
    for (const v of [false, null, 'yes', 1]) assert.deepEqual(codes(checked, { legal_ok: v }), ['unchecked_boolean']);
  });

  it('enforces amount and linked record minimums at the boundary', () => {
    const minimums = rule({ min_amount_cents: 1000, min_linked_people: 2, min_linked_deals: 1, min_documents: 1 });
    assert.deepEqual(codes(minimums, { amount_cents: '1000' }, { people: [{}, {}], deals: [{}], documents: [{}] }), []);
    assert.deepEqual(codes(minimums, { amount_cents: 999 }, { people: [{}] }), [
      'min_amount_cents',
      'min_linked_people',
      'min_linked_deals',
      'min_documents',
    ]);
    assert.deepEqual(codes(rule({ min_amount_cents: 0 }), { amount_cents: null }), ['min_amount_cents']);
  });

  it('applies quantifiers and operators to linked fields', () => {
    const people = [
      { committee_role: 'champion', relationship_score: 80, primary_email_norm: 'a@x.test' },
      { committee_role: 'economic_buyer', relationship_score: 30, primary_email_norm: '' },
    ];
    const passes = (check, rows = people) =>
      evaluateValidationRules([rule({ linked_field_checks: [{ collection: 'people', ...check }] })], {}, { people: rows }).valid;
    const buyer = { field: 'committee_role', op: 'eq', value: 'economic_buyer' };
    assert.equal(passes({ quantifier: 'any', ...buyer }), true);
    assert.equal(passes({ quantifier: 'all', ...buyer }), false);
    assert.equal(passes({ quantifier: 'none', ...buyer }), false);
    assert.equal(passes({ quantifier: 'none', field: 'committee_role', op: 'eq', value: 'blocker' }), true);
    assert.equal(passes({ quantifier: 'all', field: 'committee_role', op: 'neq', value: 'blocker' }), true);
    assert.equal(passes({ quantifier: 'all', field: 'primary_email_norm', op: 'not_empty' }), false);
    assert.equal(passes({ quantifier: 'all', field: 'relationship_score', op: 'gte', value: 30 }), true);
    assert.equal(passes({ quantifier: 'all', field: 'relationship_score', op: 'gte', value: 31 }), false);
    // Nobody linked: a claim about all or none holds, a claim that someone exists does not.
    assert.equal(passes({ quantifier: 'all', ...buyer }, []), true);
    assert.equal(passes({ quantifier: 'none', ...buyer }, []), true);
    assert.equal(passes({ quantifier: 'any', ...buyer }, []), false);
  });

  it('blocks on a check it cannot evaluate', () => {
    for (const bad of [{ op: 'matches' }, { quantifier: 'most' }, { collection: 'activities' }, { op: 'constructor' }]) {
      const check = { collection: 'people', quantifier: 'all', field: 'title', op: 'not_empty', ...bad };
      assert.deepEqual(codes(rule({ linked_field_checks: [check] }), {}), ['invalid_check']);
    }
  });

  it('reports every violation across rules with the rule and custom message', () => {
    const out = evaluateValidationRules(
      [
        rule({ required_fields: ['close_date'] }),
        {
          slug: 'signed',
          requirements: {
            linked_field_checks: [
              { collection: 'quotes', quantifier: 'any', field: 'status', op: 'eq', value: 'accepted', message: 'Get a signed quote' },
            ],
          },
        },
      ],
      {},
      { quotes: [{ status: 'sent' }] },
    );
    assert.deepEqual(out, {
      valid: false,
      violations: [
        { rule_slug: 'r1', rule_name: 'Rule one', code: 'required_field', field: 'close_date', message: 'close date is required' },
        {
          rule_slug: 'signed',
          rule_name: 'signed',
          code: 'linked_field_check',
          field: 'status',
          collection: 'quotes',
          message: 'Get a signed quote',
        },
      ],
    });
  });
});
