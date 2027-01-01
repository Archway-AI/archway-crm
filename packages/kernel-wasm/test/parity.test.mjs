import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { initKernel, KernelError, loadKernel, MAX_WASM_INPUT_BYTES } from '../dist/index.js';

function buildTrappingWasmBytes() {
  const encStr = (s) => {
    const b = Array.from(new TextEncoder().encode(s));
    return [b.length, ...b];
  };
  const section = (id, body) => [id, body.length, ...body];
  const types = section(1, [
    3,
    0x60, 1, 0x7f, 1, 0x7f,
    0x60, 2, 0x7f, 0x7f, 0,
    0x60, 2, 0x7f, 0x7f, 1, 0x7e,
  ]);
  const funcs = section(3, [3, 0, 1, 2]);
  const mem = section(5, [1, 0, 1]);
  const exports = section(7, [
    4,
    ...encStr('memory'), 0x02, 0,
    ...encStr('alloc'), 0x00, 0,
    ...encStr('dealloc'), 0x00, 1,
    ...encStr('eval_formula_json'), 0x00, 2,
  ]);
  const code = section(10, [
    3,
    4, 0, 0x41, 0x10, 0x0b,
    2, 0, 0x0b,
    3, 0, 0x00, 0x0b,
  ]);
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...types, ...funcs, ...mem, ...exports, ...code]);
}

const SAMPLE_SCHEMA = {
  slug: 'wholesale_contract',
  kind: { custom: { object_id: '01944444-1111-7222-8333-444444444444' } },
  fields: [
    { slug: 'tier', field_type: 'select', storage: { indexed_custom: { field_id: '01944444-aaaa-7bbb-8ccc-111111111111' } } },
    { slug: 'annual_contract_value', field_type: 'money', storage: { indexed_custom: { field_id: '01944444-aaaa-7bbb-8ccc-222222222222' } } },
    { slug: 'is_active', field_type: 'boolean', storage: { indexed_custom: { field_id: '01944444-aaaa-7bbb-8ccc-333333333333' } } },
    { slug: 'region', field_type: 'text', storage: 'jsonb_custom' },
  ],
};

describe('@archwayai/crm-kernel-wasm parity & security', () => {
  it('compiles hybrid Filter AST with team visibility scoping', async () => {
    const k = await initKernel();
    const compiled = k.compileViewQuery({
      schema: SAMPLE_SCHEMA,
      filter: {
        op: 'and',
        children: [
          { op: 'in', field: 'tier', values: ['enterprise', 'strategic'] },
          { op: 'gte', field: 'annual_contract_value', value: 150000 },
          { op: 'eq', field: 'region', value: 'NA' },
        ],
      },
      sort: { field: 'annual_contract_value', dir: 'desc' },
      visibility: {
        actor_id: 'rep_01',
        role: 'rep',
        team_ids: ['01944444-dddd-7eee-8fff-111111111111'],
      },
      limit: 50,
    });
    assert.ok(compiled.sql.includes("r.visibility_scope = 'org' OR r.owner_id ="));
    assert.ok(compiled.sql.includes('r.team_id = ANY('));
    assert.ok(compiled.sql.includes('r.values_json @>'));
    assert.ok(compiled.sql.includes('LEFT JOIN public.crm_field_index fi_sort'));
    assert.ok(compiled.sql.includes('ORDER BY fi_sort.val_num DESC NULLS LAST, r.id DESC'));
    assert.equal(compiled.params.at(-1), 50);
  });

  it('emits canonical _sort_val and supports NULLS LAST and null cursors across custom and standard queries', async () => {
    const k = await initKernel();
    const recId = '01944444-1111-7222-8333-555555555555';

    const customDefault = k.compileViewQuery({ schema: SAMPLE_SCHEMA, limit: 50 });
    assert.ok(customDefault.sql.includes('r.created_at, r.updated_at'));
    assert.ok(customDefault.sql.includes('AS _sort_val FROM public.crm_custom_records r'));
    assert.ok(customDefault.sql.includes('ORDER BY r.created_at DESC, r.id DESC'));

    const descCursor = k.compileViewQuery({
      schema: SAMPLE_SCHEMA,
      sort: { field: 'annual_contract_value', dir: 'desc' },
      cursor: { sort_value: 250000, record_id: recId },
      limit: 50,
    });
    assert.ok(
      descCursor.sql.includes(
        '((fi_sort.val_num < $3::numeric) OR (fi_sort.val_num = $3::numeric AND r.id < $4::uuid) OR (fi_sort.val_num IS NULL))',
      ),
    );

    const nullTailAsc = k.compileViewQuery({
      schema: SAMPLE_SCHEMA,
      sort: { field: 'annual_contract_value', dir: 'asc' },
      cursor: { sort_value: null, record_id: recId },
      limit: 50,
    });
    assert.ok(nullTailAsc.sql.includes('ORDER BY fi_sort.val_num ASC NULLS LAST, r.id ASC'));
    assert.ok(nullTailAsc.sql.includes('(fi_sort.val_num IS NULL AND r.id > $3::uuid)'));
  });

  it('blocks SQLi, prototype pollution, unindexed sorts, and AST DoS fail-closed', async () => {
    const k = await initKernel();
    let deep = { op: 'eq', field: 'tier', value: 'enterprise' };
    for (let i = 0; i < 12; i++) deep = { op: 'not', child: deep };

    const badCases = [
      { schema: SAMPLE_SCHEMA, filter: { op: 'eq', field: "tier'; DROP TABLE crm_deals--", value: 'x' }, limit: 10 },
      { schema: SAMPLE_SCHEMA, filter: { op: 'eq', field: '__proto__', value: 'x' }, limit: 10 },
      { schema: SAMPLE_SCHEMA, filter: { op: 'eq', field: 'constructor', value: 'x' }, limit: 10 },
      { schema: { ...SAMPLE_SCHEMA, kind: { standard: { table: 'crm_deals; DROP TABLE crm_people' } } }, limit: 10 },
      { schema: SAMPLE_SCHEMA, filter: { op: 'gte', field: 'is_active', value: true }, limit: 10 },
      { schema: SAMPLE_SCHEMA, sort: { field: 'region', dir: 'desc' }, limit: 10 },
      { schema: SAMPLE_SCHEMA, limit: 10000 },
      { schema: SAMPLE_SCHEMA, filter: deep, limit: 10 },
    ];
    for (const req of badCases) {
      assert.throws(() => k.compileViewQuery(req), KernelError);
    }
  });

  it('enforces Stage-Gate Blueprints, formulas, dedupe, relationship scoring, digest, and secret scan', async () => {
    const k = await initKernel();
    const gate = {
      required_fields: ['close_date', 'company_id'],
      required_link_roles: ['champion'],
      rules: [
        {
          id: 'min_deal_value',
          field: 'amount_cents',
          expr: "amount_cents >= 100000 && has_link_role('champion')",
          message: 'Proposal requires >= $1,000 and a champion',
        },
      ],
      requires_approval: true,
    };

    const fail = k.evaluateStageGate(gate, { amount_cents: 50000 }, []);
    assert.equal(fail.allowed, false);
    assert.equal(fail.violations.length, 4);

    const pass = k.evaluateStageGate(
      gate,
      { amount_cents: 4800000, close_date: '2027-01-31', company_id: '01944444-1111-7222-8333-444444444444' },
      ['champion'],
    );
    assert.equal(pass.allowed, true);
    assert.equal(pass.requires_approval, true);

    assert.equal(
      k.evalFormula('round(amount_cents * probability_bps / 10000)', { amount_cents: 4800000, probability_bps: 7500 }),
      3600000,
    );

    const dup = k.scoreDedupe({
      a_name: 'Jane Doe',
      b_name: 'J. Doe',
      a_email: 'Jane.Doe+vip@gmail.com',
      b_email: 'janedoe@googlemail.com',
    });
    assert.equal(dup.score_bps, 10000);
    assert.equal(dup.match_band, 'exact');

    const rel = k.scoreRelationship([
      { kind: 'meeting_1on1', days_ago: 3 },
      { kind: 'email_reply', days_ago: 1 },
    ]);
    assert.ok(rel.score >= 50);

    const d1 = k.configDigest('archway.crm.config.v1', { b: 2, a: 1 });
    const d2 = k.configDigest('archway.crm.config.v1', { a: 1, b: 2 });
    assert.equal(d1, d2);

    const findings = k.scanRawSecrets({
      safe: { $secretRef: 'connect:primary/resend' },
      leaked: 're_abcdef1234567890',
    });
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.pattern, 'resend_api_key');
  });

  it('evaluates UTF-8 string literals and short-circuit boolean/if formulas in WASM', async () => {
    const k = await initKernel();
    assert.equal(k.evalFormula('"café"', {}), 'café');
    assert.equal(k.evalFormula("city == 'café' && tag == '🚀'", { city: 'café', tag: '🚀' }), true);
    assert.equal(k.evalFormula('if(d != 0, n / d, 0)', { d: 0, n: 100 }), 0);
    assert.equal(k.evalFormula('amount != null && amount > 100', { amount: null }), false);
    assert.equal(k.evalFormula('amount == null || amount > 100', { amount: null }), true);
  });

  it('rejects multi-byte UTF-8 payloads exceeding MAX_WASM_INPUT_BYTES even when UTF-16 length is smaller', async () => {
    const k = await initKernel();
    // Each '€' is 1 UTF-16 code unit but 3 UTF-8 bytes: 6M chars => 18 MiB UTF-8 > 16 MiB
    const multiByteStr = '€'.repeat(Math.floor(MAX_WASM_INPUT_BYTES / 3) + 100_000);
    assert.ok(multiByteStr.length < MAX_WASM_INPUT_BYTES);
    assert.throws(
      () => k.evalFormula('x', { x: multiByteStr }),
      (err) => err instanceof KernelError && err.code === 'INPUT_TOO_LARGE',
    );
  });

  it('invokes onTrap and discards a poisoned singleton on WASM RuntimeError so initKernel re-instantiates cleanly', async () => {
    const trappingBytes = buildTrappingWasmBytes();
    let trappedCount = 0;
    const direct = await loadKernel(trappingBytes, () => {
      trappedCount += 1;
    });
    assert.throws(
      () => direct.evalFormula('1 + 1', {}),
      (err) => err instanceof KernelError && err.code === 'KERNEL_TRAPPED',
    );
    assert.equal(trappedCount, 1);

    // Fresh ESM instance to test initKernel singleton reset cleanly
    const mod = await import('../dist/index.js?trap_recovery=1');
    const badSingleton = await mod.initKernel(trappingBytes);
    assert.throws(
      () => badSingleton.evalFormula('1 + 1', {}),
      (err) => err instanceof mod.KernelError && err.code === 'KERNEL_TRAPPED',
    );
    const recovered = await mod.initKernel();
    assert.equal(recovered.evalFormula('2 + 3', {}), 5);
  });
});
