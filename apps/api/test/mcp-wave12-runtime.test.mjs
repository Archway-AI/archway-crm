import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveEffectiveRolePolicy } from '@archwayai/crm-contracts';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import { buildWarrantBinding, handleCrmMcpRequest } from '@archwayai/crm-mcp';
import { createRbacEnforcedRepo } from '../dist/mcp-rbac.js';
import { buildWave12McpRuntime } from '../dist/mcp-wave12-runtime.js';

const MERGE_ID_1 = '11111111-1111-4111-8111-111111111111';
const MERGE_ID_2 = '22222222-2222-4222-8222-222222222222';
const WINNER_ID = '33333333-3333-4333-8333-333333333333';
const LOSER_ID = '44444444-4444-4444-8444-444444444444';
const COMPANY_ID = '55555555-5555-4555-8555-555555555555';

function makePolicy(actorId, baseRole, rules) {
  return resolveEffectiveRolePolicy(
    [
      {
        slug: 'test_policy',
        base_role: baseRole,
        assigned_actor_ids_json: [actorId],
        rules_json: rules,
      },
    ],
    actorId,
    baseRole,
  );
}

function makeSaasMetricsPayload() {
  const bucket = {
    currency: 'USD',
    active_subscriptions: 8,
    active_customers: 4,
    active_arr_cents: 48000000,
    active_mrr_cents: 4000000,
    arpa_cents: 12000000,
    bookings: {
      closed_won_deals_count: 3,
      closed_won_bookings_cents: 15000000,
      recurring_bookings_cents: 12000000,
      one_time_bookings_cents: 3000000,
      unclassified_bookings_cents: 500000,
    },
    waterfall: {
      beginning_arr_cents: 40000000,
      beginning_mrr_cents: 3333333,
      new_arr_cents: 10000000,
      expansion_arr_cents: 2000000,
      reactivation_arr_cents: 0,
      contraction_arr_cents: 1000000,
      churn_arr_cents: 3000000,
      net_new_arr_cents: 8000000,
      ending_arr_cents: 48000000,
      ending_mrr_cents: 4000000,
    },
    retention: {
      cohort_starting_arr_cents: 40000000,
      cohort_ending_arr_cents: 42000000,
      cohort_grr_retained_arr_cents: 36000000,
      cohort_starting_subscriptions: 6,
      cohort_retained_subscriptions: 5,
      cohort_starting_customers: 4,
      cohort_retained_customers: 4,
      ndr_bps: 10500,
      grr_bps: 9000,
      logo_retention_bps: 10000,
      unavailable_reason: null,
    },
    beginning_arr_cents: 40000000,
    new_arr_cents: 10000000,
    expansion_arr_cents: 2000000,
    reactivation_arr_cents: 0,
    contraction_arr_cents: 1000000,
    churn_arr_cents: 3000000,
    net_new_arr_cents: 8000000,
    ending_arr_cents: 48000000,
    cohort_starting_arr_cents: 40000000,
    cohort_ending_arr_cents: 42000000,
    ndr_bps: 10500,
    grr_bps: 9000,
    logo_retention_bps: 10000,
    unavailable_reason: null,
    recurring_bookings_cents: 12000000,
    one_time_bookings_cents: 3000000,
  };
  return {
    generated_at: '2026-12-31T00:00:00.000Z',
    start_date: '2026-01-01',
    end_date: '2026-12-31',
    cohort_grain: 'quarter',
    target_currency: 'USD',
    fx_conversion_complete: true,
    missing_fx_pairs: [],
    data_source: 'canonical_subscriptions',
    by_currency: [bucket],
    consolidated: bucket,
    cohorts: [],
    consolidated_cohorts: [],
    upcoming_renewals: {
      overdue: 0,
      next_30d: 1,
      next_60d: 0,
      next_90d: 0,
      total_upcoming: 1,
      by_currency: [
        {
          currency: 'USD',
          overdue_arr_cents: 0,
          next_30d_arr_cents: 12000000,
          next_60d_arr_cents: 0,
          next_90d_arr_cents: 0,
          total_upcoming_arr_cents: 12000000,
          at_risk_arr_cents: 0,
        },
      ],
      items: [],
    },
  };
}

function makeDeps({ policy, db = {}, mcpRepo = {} } = {}) {
  const pool = {
    connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
  };
  const repo = { pool, invalidateOrgCache: () => {} };
  return {
    repo,
    mcpRepo,
    phase2: {},
    mailboxBackfillRepo: {},
    events: { emit: async () => {} },
    resolveActorPolicy: async () => policy,
    configuredReplyToDomain: null,
    replySigningSecret: 'wave12_runtime_test_secret_32bytes',
    shadowEnabled: false,
    db,
  };
}

const sampleSubscriptionArgs = {
  company_id: COMPANY_ID,
  plan_name: 'Enterprise Annual',
  currency: 'USD',
  billing_interval: 'annual',
  current_arr_cents: 4800000,
  current_mrr_cents: 400000,
  started_on: '2026-01-01',
  current_term_start: '2026-01-01',
  current_term_end: '2026-12-31',
};

describe('Wave 12 MCP runtime security, RBAC masking, warrant parity, and defense-in-depth', () => {
  it('masks ARR/MRR/ARPA and deal booking cents in crm_get_saas_metrics via filterAndMaskRevenueReport', async () => {
    const repCtx = {
      orgId: 'org_mask',
      actorId: 'rep_1',
      actorKind: 'person',
      sourceKind: 'mcp',
      role: 'rep',
    };

    // 1. company.hidden_fields: ['arr_cents'] -> nulls active_arr_cents AND arpa_cents (no numeric leak!)
    const arrHiddenPolicy = makePolicy('rep_1', 'rep', {
      company: { object_access: { read: true }, hidden_fields: ['arr_cents'], row_scope: 'all' },
      deal: { object_access: { read: true }, hidden_fields: [], row_scope: 'all' },
    });
    const arrRuntime = buildWave12McpRuntime(
      makeDeps({
        policy: arrHiddenPolicy,
        db: { getCanonicalSaasMetrics: async () => makeSaasMetricsPayload() },
      }),
    );

    const arrRes = await handleCrmMcpRequest(
      { repo: {}, mail: new SandboxMailTransport(), mailFrom: 'a@b.test', replySigningSecret: 'x'.repeat(32), ...arrRuntime },
      repCtx,
      {
        jsonrpc: '2.0',
        id: 'saas_arr_hidden',
        method: 'tools/call',
        params: { name: 'crm_get_saas_metrics', arguments: { currency: 'USD' } },
      },
    );
    assert.equal(arrRes.result.isError, undefined);
    const arrSc = arrRes.result.structuredContent;
    assert.equal(arrSc.metrics.consolidated.active_arr_cents, null);
    assert.equal(arrSc.metrics.consolidated.active_mrr_cents, null);
    assert.equal(arrSc.metrics.consolidated.arpa_cents, null);
    assert.equal(arrSc.metrics.by_currency[0].active_arr_cents, null);
    assert.equal(arrSc.metrics.by_currency[0].arpa_cents, null);
    assert.equal(arrSc.metrics.consolidated.waterfall.ending_arr_cents, null);
    assert.equal(arrSc.metrics.upcoming_renewals.by_currency[0].next_30d_arr_cents, null);
    assert.ok(Array.isArray(arrSc.redacted_fields));
    assert.ok(arrSc.redacted_fields.includes('active_arr_cents'));
    assert.ok(arrSc.redacted_fields.includes('arpa_cents'));
    // Deal bookings remain visible when only company.arr_cents is hidden
    assert.equal(arrSc.metrics.consolidated.bookings.closed_won_bookings_cents, 15000000);

    // 2. deal.hidden_fields: ['amount_cents'] -> conceals booking/deal money
    const dealHiddenPolicy = makePolicy('rep_1', 'rep', {
      company: { object_access: { read: true }, hidden_fields: [], row_scope: 'all' },
      deal: { object_access: { read: true }, hidden_fields: ['amount_cents'], row_scope: 'all' },
    });
    const dealRuntime = buildWave12McpRuntime(
      makeDeps({
        policy: dealHiddenPolicy,
        db: { getCanonicalSaasMetrics: async () => makeSaasMetricsPayload() },
      }),
    );

    const dealRes = await handleCrmMcpRequest(
      { repo: {}, mail: new SandboxMailTransport(), mailFrom: 'a@b.test', replySigningSecret: 'x'.repeat(32), ...dealRuntime },
      repCtx,
      {
        jsonrpc: '2.0',
        id: 'saas_deal_hidden',
        method: 'tools/call',
        params: { name: 'crm_get_saas_metrics', arguments: { currency: 'USD' } },
      },
    );
    assert.equal(dealRes.result.isError, undefined);
    const dealSc = dealRes.result.structuredContent;
    assert.equal(dealSc.metrics.consolidated.bookings.closed_won_bookings_cents, null);
    assert.equal(dealSc.metrics.consolidated.bookings.recurring_bookings_cents, null);
    assert.equal(dealSc.metrics.consolidated.bookings.one_time_bookings_cents, null);
    assert.equal(dealSc.metrics.consolidated.bookings.unclassified_bookings_cents, null);
    assert.equal(dealSc.metrics.consolidated.recurring_bookings_cents, null);
    assert.equal(dealSc.metrics.consolidated.one_time_bookings_cents, null);
    assert.ok(Array.isArray(dealSc.redacted_fields));
    assert.ok(dealSc.redacted_fields.includes('closed_won_bookings_cents'));
    assert.ok(dealSc.redacted_fields.includes('recurring_bookings_cents'));
  });

  it('enforces RBAC before ledger.propose, matches REST merge-undo warrant binding, replays consumed warrants idempotently, and fails closed on tampering', async () => {
    const repCtx = {
      orgId: 'org_w12_rt',
      actorId: 'rep_1',
      actorKind: 'person',
      sourceKind: 'mcp',
      role: 'rep',
    };

    const ledgerCalls = [];
    const baseSnapshot = {
      id: MERGE_ID_1,
      org_id: 'org_w12_rt',
      object_slug: 'company',
      winner_id: WINNER_ID,
      loser_id: LOSER_ID,
      status: 'applied',
      winner_before_json: { id: WINNER_ID, owner_id: 'rep_1' },
      loser_before_json: { id: LOSER_ID, owner_id: 'rep_1' },
      repointed_json: {},
    };

    // A. Unauthorized caller on crm_create_subscription & crm_undo_record_merge (live survivor outside row_scope)
    const restrictedPolicy = makePolicy('rep_1', 'rep', {
      deal: { object_access: { read: true, create: false, update: false, delete: false }, row_scope: 'owned' },
      company: { object_access: { read: true, create: true, update: true, delete: true }, row_scope: 'owned' },
    });
    const restrictedRuntime = buildWave12McpRuntime(
      makeDeps({
        policy: restrictedPolicy,
        db: {
          getMergeSnapshotById: async () => baseSnapshot,
          // Live survivor was reassigned to rep_other -> must fail closed BEFORE ledger.propose()
          getMergeSurvivorRow: async () => ({ id: WINNER_ID, owner_id: 'rep_other' }),
        },
      }),
    );
    const spyLedger = {
      propose: async (req) => {
        ledgerCalls.push({ op: 'propose', req });
        return { status: 'pending_approval', actionId: 'act_should_not_exist', approvalUrl: 'http://127.0.0.1/g' };
      },
      verifyWarrant: async (token, action, opts) => {
        ledgerCalls.push({ op: 'verifyWarrant', token, action, opts });
        return { valid: false, actionId: '', warrantToken: token, reason: 'unexpected' };
      },
      complete: async () => ({ receiptId: 'rcpt_unused' }),
    };
    const mcpRuntimeDenied = {
      repo: {},
      mail: new SandboxMailTransport(),
      mailFrom: 'a@b.test',
      replySigningSecret: 'x'.repeat(32),
      ledger: spyLedger,
      ...restrictedRuntime,
    };

    const deniedSub = await handleCrmMcpRequest(mcpRuntimeDenied, repCtx, {
      jsonrpc: '2.0',
      id: 'rt_denied_sub',
      method: 'tools/call',
      params: { name: 'crm_create_subscription', arguments: sampleSubscriptionArgs },
    });
    assert.equal(deniedSub.result.isError, true);
    assert.equal(JSON.parse(deniedSub.result.content[0].text).code, 'RBAC_OBJECT_FORBIDDEN');

    const deniedUndo = await handleCrmMcpRequest(mcpRuntimeDenied, repCtx, {
      jsonrpc: '2.0',
      id: 'rt_denied_undo',
      method: 'tools/call',
      params: { name: 'crm_undo_record_merge', arguments: { merge_id: MERGE_ID_1, reason: 'undo' } },
    });
    assert.equal(deniedUndo.result.isError, true);
    assert.equal(JSON.parse(deniedUndo.result.content[0].text).code, 'RBAC_OBJECT_FORBIDDEN');
    assert.equal(ledgerCalls.length, 0, 'RBAC denial must happen BEFORE any Action Ledger call');

    // B. Exact REST warrant binding parity + consumed-warrant replay + fail-closed tamper rejection
    const adminCtx = { ...repCtx, actorId: 'admin_1', role: 'admin' };
    const fullPolicy = makePolicy('admin_1', 'admin', {});
    const expectedBinding = buildWarrantBinding({
      action: 'crm.record.merge_undo',
      target: `merge:${MERGE_ID_1}`,
      subject: `org:${adminCtx.orgId}`,
      input: {
        merge_id: MERGE_ID_1,
        object_slug: 'company',
        winner_id: WINNER_ID,
        loser_id: LOSER_ID,
        force: false,
        reason: 'wrong merge',
      },
    });

    const snapshots = new Map([
      [
        MERGE_ID_1,
        {
          ...baseSnapshot,
          status: 'undone',
          repointed_json: {
            _undo_warrant_action_id: 'act_consumed_1',
            _undo_warrant_input_digest: expectedBinding.inputDigest,
            _undo_result: {
              snapshot_id: MERGE_ID_1,
              status: 'undone',
              object_slug: 'company',
              winner_id: WINNER_ID,
              loser_id: LOSER_ID,
              restored_winner: true,
              restored_loser: true,
              restored_links_count: 2,
              conflicts: [],
            },
          },
        },
      ],
      [
        MERGE_ID_2,
        {
          ...baseSnapshot,
          id: MERGE_ID_2,
          status: 'applied',
          repointed_json: {},
        },
      ],
    ]);

    const undoCalls = [];
    const replayRuntime = buildWave12McpRuntime(
      makeDeps({
        policy: fullPolicy,
        db: {
          getMergeSnapshotById: async (_pool, _ctx, id) => snapshots.get(id),
          undoRecordMerge: async (_pool, _ctx, mergeId, opts) => {
            undoCalls.push({ mergeId, opts });
            const snap = snapshots.get(mergeId);
            return { ...snap.repointed_json._undo_result, already_undone: true };
          },
        },
      }),
    );

    const verifySeen = [];
    const consumedLedger = {
      propose: async (req) => ({
        status: 'pending_approval',
        actionId: 'act_proposed',
        approvalUrl: `http://127.0.0.1/g?input=${encodeURIComponent(JSON.stringify(req.input))}`,
      }),
      verifyWarrant: async (token, action, binding) => {
        verifySeen.push({ token, action, binding });
        if (token === 'war_local_v1.act_consumed_1.valid_hmac') {
          return {
            valid: false,
            actionId: 'act_consumed_1',
            warrantToken: token,
            reason: 'Warrant already consumed',
          };
        }
        return { valid: false, actionId: '', warrantToken: token, reason: 'Invalid local warrant signature' };
      },
      complete: async () => ({ receiptId: 'rcpt_unused' }),
    };

    const mcpReplayRuntime = {
      repo: {},
      mail: new SandboxMailTransport(),
      mailFrom: 'a@b.test',
      replySigningSecret: 'x'.repeat(32),
      ledger: consumedLedger,
      ...replayRuntime,
    };

    // Exact replay succeeds idempotently and passes warrantActionId + warrantInputDigest to undoRecordMerge
    const okReplay = await handleCrmMcpRequest(mcpReplayRuntime, adminCtx, {
      jsonrpc: '2.0',
      id: 'rt_replay_ok',
      method: 'tools/call',
      params: {
        name: 'crm_undo_record_merge',
        arguments: {
          merge_id: MERGE_ID_1,
          reason: 'wrong merge',
          warrant_token: 'war_local_v1.act_consumed_1.valid_hmac',
        },
      },
    });
    assert.equal(okReplay.result.isError, undefined);
    assert.equal(okReplay.result.structuredContent.already_undone, true);
    assert.equal(okReplay.result.structuredContent.snapshot_id, MERGE_ID_1);
    assert.equal(okReplay.result.structuredContent.ledgerActionId, 'act_consumed_1');
    assert.equal(verifySeen[0].binding.inputDigest, expectedBinding.inputDigest);
    assert.equal(undoCalls.length, 1);
    assert.equal(undoCalls[0].opts.warrantActionId, 'act_consumed_1');
    assert.equal(undoCalls[0].opts.warrantInputDigest, expectedBinding.inputDigest);

    // Tampered payload (force: true) fails closed with INVALID_WARRANT and does NOT call undoRecordMerge
    const tamperedReplay = await handleCrmMcpRequest(mcpReplayRuntime, adminCtx, {
      jsonrpc: '2.0',
      id: 'rt_replay_tampered',
      method: 'tools/call',
      params: {
        name: 'crm_undo_record_merge',
        arguments: {
          merge_id: MERGE_ID_1,
          reason: 'wrong merge',
          force: true,
          warrant_token: 'war_local_v1.act_consumed_1.valid_hmac',
        },
      },
    });
    assert.equal(tamperedReplay.result.isError, true);
    assert.equal(JSON.parse(tamperedReplay.result.content[0].text).code, 'INVALID_WARRANT');
    assert.equal(undoCalls.length, 1);

    // Reusing consumed warrant on a DIFFERENT still-applied merge MUST fail closed and NEVER call undoRecordMerge
    const otherMergeReplay = await handleCrmMcpRequest(mcpReplayRuntime, adminCtx, {
      jsonrpc: '2.0',
      id: 'rt_replay_applied_merge',
      method: 'tools/call',
      params: {
        name: 'crm_undo_record_merge',
        arguments: {
          merge_id: MERGE_ID_2,
          reason: 'wrong merge',
          warrant_token: 'war_local_v1.act_consumed_1.valid_hmac',
        },
      },
    });
    assert.equal(otherMergeReplay.result.isError, true);
    assert.equal(JSON.parse(otherMergeReplay.result.content[0].text).code, 'INVALID_WARRANT');
    assert.equal(undoCalls.length, 1);
  });

  it('scrubs amount_desc next_cursor in createRbacEnforcedRepo.listPipelineStageDeals when deal.amount_cents is concealed', async () => {
    const amountCursor = Buffer.from(
      JSON.stringify({ s: 'amount_desc', v: 9900000, id: WINNER_ID }),
      'utf8',
    ).toString('base64url');
    const updatedCursor = Buffer.from(
      JSON.stringify({ s: 'updated_desc', v: '2026-01-01T00:00:00.000Z', id: WINNER_ID }),
      'utf8',
    ).toString('base64url');

    let returnedCursor = amountCursor;
    const baseRepo = {
      listPipelineStageDeals: async () => ({
        pipeline_slug: 'sales',
        stage_slug: 'proposal',
        deals: [{ id: WINNER_ID, title: 'Acme', owner_id: 'rep_1', amount_cents: 9900000 }],
        next_cursor: returnedCursor,
        has_more: true,
      }),
    };
    const amountHiddenPolicy = makePolicy('rep_1', 'rep', {
      deal: { object_access: { read: true }, hidden_fields: ['amount_cents'], row_scope: 'all' },
      company: { object_access: { read: true }, hidden_fields: [], row_scope: 'all' },
    });
    const rbacRepo = createRbacEnforcedRepo({
      repo: baseRepo,
      phase4: {},
      v23: {},
      workspace: {},
      resolveActorPolicy: async () => amountHiddenPolicy,
    });

    const ctx = { orgId: 'org_cur', actorId: 'rep_1', actorKind: 'person', sourceKind: 'mcp', role: 'rep' };
    const scrubbedPage = await rbacRepo.listPipelineStageDeals(ctx, 'sales', 'proposal', {});
    assert.equal(scrubbedPage.next_cursor, null);
    assert.equal(scrubbedPage.has_more, false);
    assert.equal('amount_cents' in scrubbedPage.deals[0], false);

    // Non-amount cursor (updated_desc) is preserved
    returnedCursor = updatedCursor;
    const safePage = await rbacRepo.listPipelineStageDeals(ctx, 'sales', 'proposal', {});
    assert.equal(safePage.next_cursor, updatedCursor);
    assert.equal(safePage.has_more, true);
  });

  it('enforces admin role directly inside runtime migration and list-attribute callbacks (defense-in-depth)', async () => {
    const repCtx = {
      orgId: 'org_mig_rbac',
      actorId: 'rep_1',
      actorKind: 'person',
      sourceKind: 'mcp',
      role: 'rep',
    };
    const runtime = buildWave12McpRuntime(
      makeDeps({ policy: makePolicy('rep_1', 'rep', {}) }),
    );

    await assert.rejects(
      () => runtime.listMigrationJobs(repCtx, {}),
      (err) => err.code === 'FORBIDDEN' && err.status === 403,
    );
    await assert.rejects(
      () => runtime.getMigrationReconciliation(repCtx, MERGE_ID_1),
      (err) => err.code === 'FORBIDDEN' && err.status === 403,
    );
    await assert.rejects(
      () =>
        runtime.updateListAttributes(repCtx, 'vip', {
          attributes_schema: [{ slug: 'tier', label: 'Tier', type: 'text' }],
        }),
      (err) => err.code === 'FORBIDDEN' && err.status === 403,
    );
  });
});
