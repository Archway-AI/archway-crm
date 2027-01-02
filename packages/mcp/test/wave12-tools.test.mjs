import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RbacDeniedError } from '@archwayai/crm-contracts';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import {
  buildWarrantBinding,
  CRM_MCP_TOOLS,
  CRM_WAVE12_MCP_TOOLS,
  getMcpZodSchema,
  handleCrmMcpRequest,
  isZodDerivedMcpInputSchema,
} from '../dist/index.js';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';

const EXPECTED_WAVE12_TOOL_NAMES = [
  'crm_get_pipeline_stage_deals',
  'crm_get_saas_metrics',
  'crm_list_subscriptions',
  'crm_create_subscription',
  'crm_list_record_merges',
  'crm_undo_record_merge',
  'crm_update_list_attributes',
  'crm_list_migration_jobs',
  'crm_get_migration_reconciliation',
  'crm_get_mailbox_reply_routing_status',
];

function makeRuntime(overrides = {}) {
  const calls = [];
  const ledgerCalls = [];
  const runtime = {
    repo: {},
    mail: new SandboxMailTransport(),
    mailFrom: 'quotes@archway.example',
    replySigningSecret: 'wave12_mcp_reply_secret_32bytes_min',
    ledger: {
      propose: async (req) => {
        ledgerCalls.push({ op: 'propose', req });
        return {
          status: 'pending_approval',
          actionId: 'act_w12_1',
          approvalUrl: 'http://127.0.0.1:3020/governance?warrant=act_w12_1',
        };
      },
      verifyWarrant: async (token, action, opts) => {
        ledgerCalls.push({ op: 'verifyWarrant', token, action, opts });
        if (token === 'war_v1.valid_token' || token === 'war_local_v1.valid_token') {
          return { valid: true, actionId: 'act_w12_verified' };
        }
        return { valid: false, reason: 'Invalid or tampered warrant token' };
      },
      complete: async (actionId, token, outcome, ref) => {
        ledgerCalls.push({ op: 'complete', actionId, token, outcome, ref });
        return { receiptId: 'rcpt_w12_1' };
      },
    },
    getPipelineStageDeals: async (_ctx, input) => {
      calls.push({ tool: 'getPipelineStageDeals', input });
      return {
        pipeline_slug: input.pipeline_slug,
        stage_slug: input.stage_slug,
        deals: [{ id: UUID_1, title: 'Acme Expansion' }],
        next_cursor: null,
        has_more: false,
      };
    },
    getSaasMetrics: async (_ctx, input) => {
      calls.push({ tool: 'getSaasMetrics', input });
      return { metrics: { net_dollar_retention_bps: 11200, gross_retention_bps: 9600 } };
    },
    listSubscriptions: async (_ctx, input) => {
      calls.push({ tool: 'listSubscriptions', input });
      return { subscriptions: [{ id: UUID_1, plan_name: 'Enterprise' }], next_cursor: null };
    },
    prepareCreateSubscription: async (_ctx, input) => {
      calls.push({ tool: 'prepareCreateSubscription', input });
      return { effectiveOwnerId: input.owner_id ?? null };
    },
    createSubscription: async (_ctx, input, opts) => {
      calls.push({ tool: 'createSubscription', input, opts });
      return {
        subscription: { id: UUID_2, company_id: input.company_id, plan_name: input.plan_name },
        revision: { id: UUID_3, event_type: 'new' },
      };
    },
    listRecordMerges: async (_ctx, input) => {
      calls.push({ tool: 'listRecordMerges', input });
      return { merges: [{ id: UUID_1, status: 'applied' }] };
    },
    prepareUndoRecordMerge: async (_ctx, mergeId) => {
      calls.push({ tool: 'prepareUndoRecordMerge', mergeId });
      return {
        merge_id: mergeId,
        object_slug: 'company',
        winner_id: UUID_2,
        loser_id: UUID_3,
      };
    },
    undoRecordMerge: async (_ctx, mergeId, input) => {
      calls.push({ tool: 'undoRecordMerge', mergeId, input });
      return { snapshot_id: mergeId, status: 'undone', restored_winner: true, restored_loser: true };
    },
    updateListAttributes: async (_ctx, slug, input) => {
      calls.push({ tool: 'updateListAttributes', slug, input });
      return { list: { slug, attributes_schema: input.attributes_schema } };
    },
    listMigrationJobs: async (_ctx, input) => {
      calls.push({ tool: 'listMigrationJobs', input });
      return { jobs: [{ id: UUID_1, source: 'hubspot', status: 'completed' }] };
    },
    getMigrationReconciliation: async (_ctx, jobId) => {
      calls.push({ tool: 'getMigrationReconciliation', jobId });
      return { reconciliation: { job_id: jobId, unresolved_count: 0 } };
    },
    getMailboxReplyRoutingStatus: async (_ctx, mailboxId) => {
      calls.push({ tool: 'getMailboxReplyRoutingStatus', mailboxId });
      return { mailbox_id: mailboxId, status: 'verified_round_trip', mode: 'signed_reply_domain' };
    },
    ...overrides,
  };
  return { runtime, calls, ledgerCalls };
}

const adminCtx = {
  orgId: 'org_w12',
  actorId: 'admin_1',
  actorKind: 'person',
  sourceKind: 'mcp',
  role: 'admin',
};

const sampleSubscriptionArgs = {
  company_id: UUID_1,
  plan_name: 'Enterprise Annual',
  currency: 'USD',
  billing_interval: 'annual',
  current_arr_cents: 1200000,
  current_mrr_cents: 100000,
  started_on: '2026-01-01',
  current_term_start: '2026-01-01',
  current_term_end: '2026-12-31',
};

describe('Wave 12 MCP tools (104/104 Zod provenance, shadow_mode, warrants, RBAC, structuredContent)', () => {
  it('registers all 10 Wave 12 tools with Zod provenance and exact risk annotations', () => {
    assert.equal(CRM_WAVE12_MCP_TOOLS.length, 10);
    assert.equal(CRM_MCP_TOOLS.length, 104);
    assert.deepEqual(
      CRM_WAVE12_MCP_TOOLS.map((t) => t.name),
      EXPECTED_WAVE12_TOOL_NAMES,
    );

    const byName = new Map(CRM_WAVE12_MCP_TOOLS.map((t) => [t.name, t]));
    for (const tool of CRM_WAVE12_MCP_TOOLS) {
      assert.equal(isZodDerivedMcpInputSchema(tool.inputSchema), true, `${tool.name} must carry Zod provenance`);
      assert.ok(getMcpZodSchema(tool.inputSchema), `${tool.name} must resolve runtime Zod schema`);
      assert.equal(tool.inputSchema.type, 'object');
    }

    assert.equal(byName.get('crm_create_subscription').annotations.requiresActionLedgerWarrant, true);
    assert.equal(byName.get('crm_create_subscription').annotations.readOnlyHint, false);
    assert.equal(byName.get('crm_undo_record_merge').annotations.requiresActionLedgerWarrant, true);
    assert.equal(byName.get('crm_undo_record_merge').annotations.destructiveHint, true);
    assert.equal(byName.get('crm_update_list_attributes').annotations.readOnlyHint, false);

    for (const roName of [
      'crm_get_pipeline_stage_deals',
      'crm_get_saas_metrics',
      'crm_list_subscriptions',
      'crm_list_record_merges',
      'crm_list_migration_jobs',
      'crm_get_migration_reconciliation',
      'crm_get_mailbox_reply_routing_status',
    ]) {
      assert.equal(byName.get(roName).annotations.readOnlyHint, true, roName);
      assert.equal(byName.get(roName).annotations.destructiveHint, false, roName);
    }
  });

  it('blocks mutating Wave 12 tools in shadow_mode while allowing read-only tools', async () => {
    const { runtime, calls } = makeRuntime();
    const shadowAgentCtx = {
      ...adminCtx,
      actorKind: 'agent',
      agentPrincipal: {
        id: 'ag_shadow',
        slug: 'shadow_bot',
        autonomyRung: 'shadow_mode',
        allowedTools: EXPECTED_WAVE12_TOOL_NAMES,
      },
    };

    for (const [toolName, args] of [
      ['crm_create_subscription', sampleSubscriptionArgs],
      ['crm_undo_record_merge', { merge_id: UUID_1 }],
      [
        'crm_update_list_attributes',
        { slug: 'vip', attributes_schema: [{ slug: 'tier', label: 'Tier', type: 'text' }] },
      ],
    ]) {
      const res = await handleCrmMcpRequest(runtime, shadowAgentCtx, {
        jsonrpc: '2.0',
        id: toolName,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      });
      assert.equal(res.result.isError, true, `${toolName} must fail in shadow_mode`);
      const err = JSON.parse(res.result.content[0].text);
      assert.equal(err.code, 'SHADOW_MODE_ONLY');
    }
    assert.equal(calls.length, 0);

    // Read-only tool succeeds in shadow_mode and returns plain object structuredContent
    const roRes = await handleCrmMcpRequest(runtime, shadowAgentCtx, {
      jsonrpc: '2.0',
      id: 'ro_ok',
      method: 'tools/call',
      params: { name: 'crm_get_saas_metrics', arguments: { cohort_grain: 'quarter', currency: 'USD' } },
    });
    assert.equal(roRes.result.isError, undefined);
    assert.equal(typeof roRes.result.structuredContent, 'object');
    assert.equal(Array.isArray(roRes.result.structuredContent), false);
    assert.equal(roRes.result.structuredContent.metrics.net_dollar_retention_bps, 11200);
  });

  it('enforces Action Ledger warrants on crm_create_subscription and crm_undo_record_merge (fail-closed, propose, verify, complete)', async () => {
    // 1. Fail closed when Action Ledger is unconfigured
    const { runtime: noLedgerRuntime, calls: noLedgerCalls } = makeRuntime({ ledger: undefined });
    const noLedgerRes = await handleCrmMcpRequest(noLedgerRuntime, adminCtx, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'crm_create_subscription', arguments: sampleSubscriptionArgs },
    });
    assert.equal(noLedgerRes.result.isError, true);
    assert.equal(JSON.parse(noLedgerRes.result.content[0].text).code, 'LEDGER_REQUIRED');
    assert.equal(noLedgerCalls.filter((c) => c.tool === 'createSubscription').length, 0);

    // 2. Propose pending approval when warrant_token is omitted
    const { runtime, calls, ledgerCalls } = makeRuntime();
    const pendingSub = await handleCrmMcpRequest(runtime, adminCtx, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'crm_create_subscription', arguments: sampleSubscriptionArgs },
    });
    assert.equal(pendingSub.result.isError, undefined);
    assert.equal(pendingSub.result.structuredContent.governed, 'pending_approval');
    assert.equal(pendingSub.result.structuredContent.actionId, 'act_w12_1');
    assert.equal(calls.filter((c) => c.tool === 'createSubscription').length, 0);

    // 3. Reject invalid warrant token
    const badWarrant = await handleCrmMcpRequest(runtime, adminCtx, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'crm_create_subscription',
        arguments: { ...sampleSubscriptionArgs, warrant_token: 'war_v1.tampered_bad' },
      },
    });
    assert.equal(badWarrant.result.isError, true);
    assert.equal(JSON.parse(badWarrant.result.content[0].text).code, 'INVALID_WARRANT');
    assert.equal(calls.filter((c) => c.tool === 'createSubscription').length, 0);

    // 4. Execute with valid war_v1 token on crm_create_subscription
    const okSub = await handleCrmMcpRequest(runtime, adminCtx, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'crm_create_subscription',
        arguments: { ...sampleSubscriptionArgs, warrant_token: 'war_v1.valid_token' },
      },
    });
    assert.equal(okSub.result.isError, undefined);
    assert.equal(okSub.result.structuredContent.ledgerActionId, 'act_w12_verified');
    assert.equal(okSub.result.structuredContent.ledgerReceiptId, 'rcpt_w12_1');
    const createSubCall = calls.find((c) => c.tool === 'createSubscription');
    assert.ok(createSubCall);
    assert.equal(createSubCall.opts.warrantActionId, 'act_w12_verified');

    // 5. Execute with valid war_local_v1 token on crm_undo_record_merge
    const okUndo = await handleCrmMcpRequest(runtime, adminCtx, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'crm_undo_record_merge',
        arguments: { merge_id: UUID_1, reason: 'duplicate reversed', warrant_token: 'war_local_v1.valid_token' },
      },
    });
    assert.equal(okUndo.result.isError, undefined);
    assert.equal(okUndo.result.structuredContent.status, 'undone');
    assert.equal(okUndo.result.structuredContent.ledgerActionId, 'act_w12_verified');
    assert.equal(okUndo.result.structuredContent.ledgerReceiptId, 'rcpt_w12_1');
    assert.ok(ledgerCalls.some((c) => c.op === 'verifyWarrant' && c.action === 'crm.record.merge_undo'));
  });

  it('runs RBAC preflight before ledger.propose, matches REST merge-undo warrant digest, handles consumed-warrant replay, and rejects blank warrant_token', async () => {
    // 1. Unauthorized caller fails RBAC BEFORE ledger.propose() is ever invoked
    const { runtime: deniedRuntime, ledgerCalls: deniedLedgerCalls } = makeRuntime({
      prepareCreateSubscription: async () => {
        throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', "Role policy does not allow create on 'deal' records");
      },
      prepareUndoRecordMerge: async () => {
        throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', "Role policy does not allow delete on 'company' records");
      },
    });

    const deniedSub = await handleCrmMcpRequest(deniedRuntime, adminCtx, {
      jsonrpc: '2.0',
      id: 'rbac_sub',
      method: 'tools/call',
      params: { name: 'crm_create_subscription', arguments: sampleSubscriptionArgs },
    });
    assert.equal(deniedSub.result.isError, true);
    assert.equal(JSON.parse(deniedSub.result.content[0].text).code, 'RBAC_OBJECT_FORBIDDEN');

    const deniedUndo = await handleCrmMcpRequest(deniedRuntime, adminCtx, {
      jsonrpc: '2.0',
      id: 'rbac_undo',
      method: 'tools/call',
      params: { name: 'crm_undo_record_merge', arguments: { merge_id: UUID_1, reason: 'oops' } },
    });
    assert.equal(deniedUndo.result.isError, true);
    assert.equal(JSON.parse(deniedUndo.result.content[0].text).code, 'RBAC_OBJECT_FORBIDDEN');
    assert.equal(deniedLedgerCalls.length, 0, 'Unauthorized callers must never spam ledger.propose or verifyWarrant');

    // 2. crm_undo_record_merge warrant binding matches REST { merge_id, object_slug, winner_id, loser_id, force, reason }
    const expectedRestBinding = buildWarrantBinding({
      action: 'crm.record.merge_undo',
      target: `merge:${UUID_1}`,
      subject: `org:${adminCtx.orgId}`,
      input: {
        merge_id: UUID_1,
        object_slug: 'company',
        winner_id: UUID_2,
        loser_id: UUID_3,
        force: true,
        reason: 'accidental merge',
      },
    });

    const { runtime: proposeRuntime, ledgerCalls: proposeLedgerCalls } = makeRuntime();
    const proposedUndo = await handleCrmMcpRequest(proposeRuntime, adminCtx, {
      jsonrpc: '2.0',
      id: 'propose_undo',
      method: 'tools/call',
      params: {
        name: 'crm_undo_record_merge',
        arguments: { merge_id: UUID_1, force: true, reason: 'accidental merge' },
      },
    });
    assert.equal(proposedUndo.result.isError, undefined);
    assert.equal(proposedUndo.result.structuredContent.governed, 'pending_approval');
    const proposeCall = proposeLedgerCalls.find((c) => c.op === 'propose');
    assert.ok(proposeCall);
    assert.deepEqual(proposeCall.req.input, expectedRestBinding.input);

    // 3. Consumed-warrant replay succeeds idempotently on exact match and fails closed on tampered payload
    const storedUndo = {
      status: 'undone',
      actionId: 'act_undo_consumed',
      inputDigest: expectedRestBinding.inputDigest,
      result: {
        snapshot_id: UUID_1,
        status: 'undone',
        object_slug: 'company',
        winner_id: UUID_2,
        loser_id: UUID_3,
        restored_winner: true,
        restored_loser: true,
      },
    };
    let undoExecCount = 0;
    const { runtime: replayRuntime } = makeRuntime({
      ledger: {
        propose: async () => {
          throw new Error('propose must not be called when warrant_token is provided');
        },
        verifyWarrant: async (token) => {
          if (token === 'war_local_v1.consumed_valid') {
            return {
              valid: false,
              actionId: storedUndo.actionId,
              warrantToken: token,
              reason: 'Warrant already consumed',
            };
          }
          return { valid: false, actionId: '', warrantToken: token, reason: 'Invalid local warrant signature' };
        },
        complete: async () => ({ receiptId: 'rcpt_unused' }),
      },
      prepareUndoRecordMerge: async (_ctx, mergeId) => ({
        merge_id: mergeId,
        object_slug: 'company',
        winner_id: UUID_2,
        loser_id: UUID_3,
        replayConsumedWarrant: async (actionId, inputDigest) => {
          if (
            mergeId === UUID_1 &&
            storedUndo.status === 'undone' &&
            actionId === storedUndo.actionId &&
            inputDigest === storedUndo.inputDigest
          ) {
            return { ...storedUndo.result, already_undone: true };
          }
          return null;
        },
      }),
      undoRecordMerge: async () => {
        undoExecCount += 1;
        return storedUndo.result;
      },
    });

    const replayOk = await handleCrmMcpRequest(replayRuntime, adminCtx, {
      jsonrpc: '2.0',
      id: 'replay_ok',
      method: 'tools/call',
      params: {
        name: 'crm_undo_record_merge',
        arguments: {
          merge_id: UUID_1,
          force: true,
          reason: 'accidental merge',
          warrant_token: 'war_local_v1.consumed_valid',
        },
      },
    });
    assert.equal(replayOk.result.isError, undefined);
    assert.equal(replayOk.result.structuredContent.already_undone, true);
    assert.equal(replayOk.result.structuredContent.ledgerActionId, storedUndo.actionId);
    assert.equal(undoExecCount, 0);

    // Tampered payload (reason changed) must fail closed with INVALID_WARRANT
    const replayTampered = await handleCrmMcpRequest(replayRuntime, adminCtx, {
      jsonrpc: '2.0',
      id: 'replay_tampered',
      method: 'tools/call',
      params: {
        name: 'crm_undo_record_merge',
        arguments: {
          merge_id: UUID_1,
          force: true,
          reason: 'tampered reason',
          warrant_token: 'war_local_v1.consumed_valid',
        },
      },
    });
    assert.equal(replayTampered.result.isError, true);
    assert.equal(JSON.parse(replayTampered.result.content[0].text).code, 'INVALID_WARRANT');

    // Different merge_id must fail closed with INVALID_WARRANT
    const replayDifferentMerge = await handleCrmMcpRequest(replayRuntime, adminCtx, {
      jsonrpc: '2.0',
      id: 'replay_other_merge',
      method: 'tools/call',
      params: {
        name: 'crm_undo_record_merge',
        arguments: {
          merge_id: UUID_2,
          force: true,
          reason: 'accidental merge',
          warrant_token: 'war_local_v1.consumed_valid',
        },
      },
    });
    assert.equal(replayDifferentMerge.result.isError, true);
    assert.equal(JSON.parse(replayDifferentMerge.result.content[0].text).code, 'INVALID_WARRANT');

    // 4. Explicit blank / whitespace / non-string warrant_token is rejected instead of calling propose()
    const { runtime: blankRuntime, ledgerCalls: blankLedgerCalls } = makeRuntime();
    for (const badToken of ['', '   ', '        ', null, 12345]) {
      const blankSub = await handleCrmMcpRequest(blankRuntime, adminCtx, {
        jsonrpc: '2.0',
        id: `blank_sub_${String(badToken)}`,
        method: 'tools/call',
        params: {
          name: 'crm_create_subscription',
          arguments: { ...sampleSubscriptionArgs, warrant_token: badToken },
        },
      });
      assert.equal(blankSub.result.isError, true);
      assert.equal(JSON.parse(blankSub.result.content[0].text).code, 'INVALID_WARRANT');

      const blankUndo = await handleCrmMcpRequest(blankRuntime, adminCtx, {
        jsonrpc: '2.0',
        id: `blank_undo_${String(badToken)}`,
        method: 'tools/call',
        params: {
          name: 'crm_undo_record_merge',
          arguments: { merge_id: UUID_1, warrant_token: badToken },
        },
      });
      assert.equal(blankUndo.result.isError, true);
      assert.equal(JSON.parse(blankUndo.result.content[0].text).code, 'INVALID_WARRANT');
    }
    assert.equal(blankLedgerCalls.length, 0, 'Blank warrant_token must reject before propose() or verifyWarrant()');
  });

  it('enforces admin role on crm_update_list_attributes and migration tools and returns plain object structuredContent for all 10 tools', async () => {
    const { runtime } = makeRuntime();
    const repCtx = { ...adminCtx, role: 'rep' };

    for (const [toolName, args] of [
      [
        'crm_update_list_attributes',
        { slug: 'vip', attributes_schema: [{ slug: 'tier', label: 'Tier', type: 'text' }] },
      ],
      ['crm_list_migration_jobs', {}],
      ['crm_get_migration_reconciliation', { job_id: UUID_1 }],
    ]) {
      const denied = await handleCrmMcpRequest(runtime, repCtx, {
        jsonrpc: '2.0',
        id: `deny_${toolName}`,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      });
      assert.equal(denied.result.isError, true, `${toolName} must reject non-admin rep`);
      assert.equal(JSON.parse(denied.result.content[0].text).code, 'FORBIDDEN');
    }

    const invocations = [
      ['crm_get_pipeline_stage_deals', { pipeline_slug: 'sales', stage_slug: 'discovery', limit: 25 }],
      ['crm_get_saas_metrics', { start_date: '2026-01-01', end_date: '2026-12-31' }],
      ['crm_list_subscriptions', { status: 'active', limit: 10 }],
      ['crm_create_subscription', { ...sampleSubscriptionArgs, warrant_token: 'war_v1.valid_token' }],
      ['crm_list_record_merges', { object_slug: 'company', status: 'applied' }],
      ['crm_undo_record_merge', { merge_id: UUID_1, warrant_token: 'war_v1.valid_token' }],
      [
        'crm_update_list_attributes',
        { slug: 'vip', name: 'VIP', attributes_schema: [{ slug: 'tier', label: 'Tier', type: 'text' }] },
      ],
      ['crm_list_migration_jobs', { status: 'completed', limit: 10 }],
      ['crm_get_migration_reconciliation', { job_id: UUID_1 }],
      ['crm_get_mailbox_reply_routing_status', { mailbox_id: UUID_1 }],
    ];

    for (const [toolName, args] of invocations) {
      const res = await handleCrmMcpRequest(runtime, adminCtx, {
        jsonrpc: '2.0',
        id: `ok_${toolName}`,
        method: 'tools/call',
        params: { name: toolName, arguments: args },
      });
      assert.equal(res.result.isError, undefined, `${toolName} failed: ${res.result.content?.[0]?.text}`);
      const sc = res.result.structuredContent;
      assert.equal(typeof sc, 'object');
      assert.notEqual(sc, null);
      assert.equal(Array.isArray(sc), false);
      assert.deepEqual(JSON.parse(res.result.content[0].text), sc);
    }
  });
});
