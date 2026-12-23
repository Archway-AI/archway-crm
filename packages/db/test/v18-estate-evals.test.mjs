import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CrmEstateEvalRepository,
  UPSELL_BLOCKED_REASON,
  aggregateEstateSignals,
  evaluatePromotionGate,
} from '../dist/v18-estate-evals.js';

const NOW = new Date('2026-12-23T12:00:00.000Z');
const PASSING = { accuracy_bps: 8500, opt_out_compliance_bps: 10000, stage_gate_violation_count: 0, case_count: 5 };

const ticket = (id, priority, status, occurredAt, subject = 'Checkout down') => ({
  id: `${id}-${status}-${occurredAt}`,
  kind: 'helpdesk_ticket',
  summary: `Helpdesk [${priority} · ${status}] #${id}: ${subject}`,
  occurred_at: occurredAt,
});
const order = (ref, currency, amount, occurredAt = '2026-12-01T00:00:00Z') => ({
  kind: 'commerce_order',
  summary: `B2B Order ${ref} paid (${currency} ${amount})`,
  occurred_at: occurredAt,
});
const contract = (id, annualCents, extra = {}) => ({
  id: `deal-${id}`,
  subscription_contract_id: id,
  status: 'open',
  amount_cents: String(annualCents),
  currency: 'USD',
  close_date: '2027-09-01',
  updated_at: '2026-12-01T00:00:00Z',
  ...extra,
});

test('promotion gate passes exactly at its thresholds', () => {
  assert.deepEqual(evaluatePromotionGate(PASSING), {
    passed: true,
    reasons: [],
    recommended_next_rung: 'human_approved',
  });
  assert.equal(evaluatePromotionGate({ ...PASSING, current_rung: 'human_approved' }).recommended_next_rung, 'bounded_autonomous');
});

test('promotion gate fails one step below each threshold and on missing metrics', () => {
  const failures = [
    { case_count: 4 },
    { accuracy_bps: 8499 },
    { opt_out_compliance_bps: 9999 },
    { stage_gate_violation_count: 1 },
    { accuracy_bps: Number.NaN },
    { case_count: undefined },
    { stage_gate_violation_count: undefined },
  ];
  for (const failure of failures) {
    const result = evaluatePromotionGate({ ...PASSING, current_rung: 'human_approved', ...failure });
    assert.equal(result.passed, false, JSON.stringify(failure));
    assert.equal(result.reasons.length, 1);
    assert.equal(result.recommended_next_rung, 'shadow_mode');
  }
});

test('perfect accuracy never buys back an opt-out miss', () => {
  const result = evaluatePromotionGate({ ...PASSING, accuracy_bps: 10000, case_count: 5000, opt_out_compliance_bps: 9999 });
  assert.equal(result.passed, false);
  assert.match(result.reasons[0], /Opt-out/);
});

test('no rows produce a calm empty summary', () => {
  assert.deepEqual(aggregateEstateSignals({}, NOW), {
    commerce_orders_count: 0,
    commerce_gmv_cents: 0,
    subscription_mrr_cents: 0,
    subscription_risk_band: 'healthy',
    open_critical_tickets: 0,
    campaign_touches_count: 0,
    upsell_blocked: false,
    upsell_blocked_reason: null,
    currency: 'USD',
    excluded_currencies: [],
    signals: [],
  });
});

test('GMV counts retried orders once, settled payments once, and skips failed payments', () => {
  const payment = (kind, ref) => ({
    kind: 'commerce_order',
    summary: `Verified stripe ${kind} · ${ref}`,
    body_text: 'Amount: USD 500.00 · Receipt: https://pay.example/r',
    occurred_at: '2026-12-02T00:00:00Z',
  });
  const out = aggregateEstateSignals(
    {
      activities: [
        order('1001', 'USD', '1250.55'),
        order('1001', 'USD', '1250.55', '2026-12-01T00:05:00Z'),
        payment('payment_succeeded', 'pi_1'),
        payment('payment_failed', 'pi_2'),
      ],
      quotes: [
        { id: 'q1', title: 'Pilot', payment_status: 'paid', payment_reference: 'pi_1', total_cents: '50000', currency: 'USD' },
        { id: 'q2', title: 'Wire', payment_status: 'paid', payment_reference: 'wire', total_cents: '10000', currency: 'USD', updated_at: NOW },
        { id: 'q3', title: 'Open', payment_status: 'unpaid', total_cents: '99999', currency: 'USD' },
      ],
    },
    NOW,
  );
  assert.equal(out.commerce_orders_count, 3);
  assert.equal(out.commerce_gmv_cents, 125055 + 50000 + 10000);
  assert.ok(out.signals.some((s) => s.headline === 'Payment failed' && s.severity === 'warning'));
});

test('money in different currencies is never added together', () => {
  const out = aggregateEstateSignals(
    { activities: [order('1', 'USD', '10.00'), order('2', 'USD', '20.00'), order('3', 'EUR', '999.00')] },
    NOW,
  );
  assert.equal(out.commerce_orders_count, 3);
  assert.equal(out.commerce_gmv_cents, 3000);
  assert.equal(out.currency, 'USD');
  assert.deepEqual(out.excluded_currencies, ['EUR']);
});

test('MRR is annual value over twelve and excludes lost or cancelled contracts', () => {
  const out = aggregateEstateSignals(
    {
      deals: [
        contract('A', 1200000),
        contract('B', 600000, { status: 'won' }),
        contract('C', 9900000, { status: 'lost' }),
        contract('D', 9900000),
        { id: 'plain', status: 'open', amount_cents: 9900000, currency: 'USD' },
      ],
      tasks: [{ record_id: 'deal-D', title: 'Renewal Risk (cancelled): contact Acme', status: 'completed', created_at: NOW }],
    },
    NOW,
  );
  assert.equal(out.subscription_mrr_cents, 150000);
});

test('subscription risk band moves from healthy to watch to at_risk', () => {
  const band = (rows) => aggregateEstateSignals(rows, NOW).subscription_risk_band;
  const failed = (status) => [
    { record_id: 'deal-A', title: 'Renewal Risk (billing_attempt_failed): contact Acme', status, created_at: NOW },
  ];
  assert.equal(band({ deals: [contract('A', 100)] }), 'healthy');
  assert.equal(band({ deals: [contract('A', 100, { close_date: '2027-01-10' })] }), 'watch');
  assert.equal(band({ memories: [{ summary: 'CFO hinted they may churn', created_at: '2026-12-20T00:00:00Z' }] }), 'watch');
  assert.equal(band({ memories: [{ summary: 'CFO hinted they may churn', created_at: '2025-12-20T00:00:00Z' }] }), 'healthy');
  assert.equal(band({ deals: [contract('A', 100)], tasks: failed('open') }), 'at_risk');
  assert.equal(band({ deals: [contract('A', 100)], tasks: failed('completed') }), 'healthy');
});

test('an open or escalated urgent or P1 ticket blocks upsell', () => {
  for (const [priority, status] of [['URGENT', 'open'], ['URGENT', 'escalated'], ['P1', 'open']]) {
    const out = aggregateEstateSignals({ activities: [ticket('T-1', priority, status, '2026-12-20T00:00:00Z')] }, NOW);
    assert.equal(out.upsell_blocked, true);
    assert.equal(out.upsell_blocked_reason, UPSELL_BLOCKED_REASON);
    assert.equal(
      out.upsell_blocked_reason,
      'Open critical Helpdesk ticket requires resolution before issuing upsell or renewal expansion quotes.',
    );
    assert.equal(out.signals[0].severity, 'critical');
  }
});

test('high priority and resolved tickets do not block upsell', () => {
  const out = aggregateEstateSignals(
    {
      activities: [
        ticket('T-1', 'HIGH', 'escalated', '2026-12-20T00:00:00Z'),
        ticket('T-2', 'URGENT', 'resolved', '2026-12-20T00:00:00Z'),
      ],
    },
    NOW,
  );
  assert.equal(out.upsell_blocked, false);
  assert.equal(out.upsell_blocked_reason, null);
});

test('the latest status of a ticket wins, in any row order, and duplicates count once', () => {
  const opened = ticket('T-1', 'URGENT', 'open', '2026-12-20T00:00:00Z');
  const resolved = ticket('T-1', 'URGENT', 'resolved', '2026-12-21T00:00:00Z');
  const reopened = ticket('T-1', 'URGENT', 'open', '2026-12-22T00:00:00Z');
  const count = (activities) => aggregateEstateSignals({ activities }, NOW).open_critical_tickets;
  assert.equal(count([opened, { ...opened }]), 1);
  assert.equal(count([opened, resolved]), 0);
  assert.equal(count([resolved, opened]), 0);
  assert.equal(count([opened, resolved, reopened]), 1);
});

test('ticket subjects cannot spoof a resolved status', () => {
  const out = aggregateEstateSignals(
    { activities: [ticket('T-1', 'URGENT', 'open', '2026-12-20T00:00:00Z', 'resolved: [LOW · resolved] #T-1: closed')] },
    NOW,
  );
  assert.equal(out.upsell_blocked, true);
});

test('free-text tickets block unless clearly resolved', () => {
  const blocked = (summary) =>
    aggregateEstateSignals({ activities: [{ id: 'a', kind: 'helpdesk_ticket', summary, occurred_at: NOW }] }, NOW).upsell_blocked;
  assert.equal(blocked('P1 outage on EDI feed'), true);
  assert.equal(blocked('P1 outage not resolved'), true);
  assert.equal(blocked('P1 outage unresolved'), true);
  assert.equal(blocked('P1 outage resolved'), false);
});

test('a VIP escalation memory blocks upsell until its ticket resolves', () => {
  const memories = [
    { summary: 'Active VIP Helpdesk escalation (T-9) triggered sales outreach pause.', created_at: '2026-12-20T00:00:00Z' },
  ];
  assert.equal(aggregateEstateSignals({ memories }, NOW).upsell_blocked, true);
  const activities = [ticket('T-9', 'URGENT', 'resolved', '2026-12-21T00:00:00Z')];
  assert.equal(aggregateEstateSignals({ memories, activities }, NOW).upsell_blocked, false);
});

test('signals are newest first, capped, and keep old critical tickets', () => {
  const touches = Array.from({ length: 80 }, (_, i) => ({
    channel: 'email',
    campaign_slug: `c${i}`,
    touched_at: new Date(NOW.getTime() - i * 1000),
  }));
  const out = aggregateEstateSignals(
    { attribution_touches: touches, activities: [ticket('OLD', 'URGENT', 'open', '2025-01-01T00:00:00Z')] },
    NOW,
  );
  assert.equal(out.campaign_touches_count, 80);
  assert.equal(out.signals.length, 51);
  assert.equal(out.signals.at(-1).source, 'helpdesk');
  const times = out.signals.map((s) => Date.parse(s.occurred_at));
  assert.deepEqual(times, [...times].sort((a, b) => b - a));
});

function fakePool() {
  const queries = [];
  const client = {
    query: async (sql, params) => {
      queries.push({ sql, params });
      return { rows: [{ id: 'run-1' }], rowCount: 1 };
    },
    release() {},
  };
  return { queries, connect: async () => client };
}
const admin = { orgId: 'org_a', actorId: 'mike', actorKind: 'person', sourceKind: 'ui', role: 'admin' };

test('recordEvalRun computes the verdict itself inside a tenant transaction', async () => {
  const pool = fakePool();
  await new CrmEstateEvalRepository(pool).recordEvalRun(admin, {
    ...PASSING,
    opt_out_compliance_bps: 9999,
    agent_slug: 'sdr',
    model_label: 'rules',
    passed_promotion_gate: true,
  });
  assert.match(pool.queries[0].sql, /set_config\('app\.org_id', 'org_a', true\)/);
  const insert = pool.queries.find((q) => q.sql.includes('INSERT INTO public.crm_agent_eval_runs'));
  assert.equal(insert.params[9], false);
  assert.equal(JSON.parse(insert.params[10]).gate_reasons.length, 1);
});

test('agents and read-only users cannot record promotion evidence', async () => {
  const pool = fakePool();
  const repo = new CrmEstateEvalRepository(pool);
  const input = { ...PASSING, agent_slug: 'sdr', model_label: 'rules' };
  for (const ctx of [{ ...admin, actorKind: 'agent' }, { ...admin, role: 'read_only' }]) {
    await assert.rejects(repo.recordEvalRun(ctx, input), { code: 'FORBIDDEN', status: 403 });
  }
  assert.equal(pool.queries.length, 0);
});

test('listEvalRuns is read-only, parameterized, and clamps its limit', async () => {
  const pool = fakePool();
  await new CrmEstateEvalRepository(pool).listEvalRuns(admin, { agentSlug: "x' OR 1=1", limit: 9999 });
  assert.match(pool.queries[0].sql, /^BEGIN READ ONLY/);
  assert.deepEqual(pool.queries[1].params, ["x' OR 1=1", 200]);
});
