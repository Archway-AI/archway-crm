import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { initKernel, KernelError } from '../dist/index.js';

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
    assert.equal(compiled.params.at(-1), 50);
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
});
