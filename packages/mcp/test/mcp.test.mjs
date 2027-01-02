import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CrmDomainError } from '@archwayai/crm-db';
import { SandboxMailTransport } from '@archwayai/crm-mail';
import {
  computeCanonicalInputDigest,
  CRM_MCP_PROMPTS,
  CRM_MCP_RESOURCES,
  CRM_MCP_TOOLS,
  handleCrmMcpRequest,
  HttpActionLedgerClient,
  isMcpToolReadOnly,
} from '../dist/index.js';

describe('@archwayai/crm-mcp', () => {
  const baseCtx = {
    orgId: 'org_test',
    actorId: 'agent_1',
    actorKind: 'agent',
    sourceKind: 'agent',
    role: 'rep',
  };

  it('advertises all 104 risk-tiered tools, 6 resources, and 4 workflow prompts with accurate Action Ledger annotations', async () => {
    const runtime = {
      repo: {
        getTodayBriefing: async () => ({ openDeals: 3 }),
        createRecord: async (_ctx, slug, data) => ({ id: 'rec_new_1', object_slug: slug, ...data }),
        updateRecord: async (_ctx, slug, id, patch) => ({ id, object_slug: slug, ...patch }),
        upsertListEntry: async (_ctx, listSlug, recordId) => ({ list_slug: listSlug, record_id: recordId }),
        removeListEntry: async (_ctx, listSlug, recordId) => ({ removed: true, list_slug: listSlug, record_id: recordId }),
      },
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archway.example',
      replyToDomain: 'inbound.archway.example',
      replySigningSecret: 'secret_1234567890',
      hybridSearch: async (_ctx, input) => ({ query: input.query, hits: [{ object_slug: 'deal', record_id: 'd_1' }] }),
      simulateAction: async (_ctx, input) => ({ dry_run: true, zero_writes: true, kind: input.kind, would_pass: true }),
      classifyReplyIntent: async (_ctx, input) => ({ classification: { intent: 'ready_to_sign' }, fromEmail: input.fromEmail }),
      getForecast: async (_ctx, opts) => ({ quarter: opts?.quarter ?? '2026-Q4', commit_cents: 12000000 }),
      listMemories: async () => [{ category: 'objection', summary: 'Buyer needs Net-30 terms' }],
      listAgentPrincipals: async () => [{ slug: 'sdr-bot', status: 'active' }],
      priceQuotePreview: async (_ctx, input) => ({ currency: input.target_currency ?? 'USD', total_cents: 4400000 }),
      listPlaybooks: async () => ({ playbooks: [{ slug: 'deal_won_onboarding' }], runs: [] }),
      queueProposal: async (_ctx, input) => ({ id: 'prop_1', status: 'pending', headline: input.headline }),
      claimLease: async (_ctx, input) => ({ id: 'ls_1', lease_token: 'acl_test', ...input }),
      releaseLease: async (_ctx, input) => ({ released: true, ...input }),
      logAgentRun: async (_ctx, input) => ({ id: 'run_1', status: 'handoff', ...input }),
      listAgentRuns: async () => [{ id: 'run_1', agent_slug: 'hermes', handoff_to_agent: 'eve' }],
      listDealDocuments: async () => [{ id: 'doc_1', title: 'W-9' }],
      createDealDocument: async (_ctx, _s, _id, input) => ({ id: 'doc_2', ...input }),
      getCatalogAndCalendars: async () => ({ products: [], price_books: [], fx_rates: [], calendars: [] }),
      getIntegrationsStatus: async () => ({ ok: true, oauth: { vault_configured: true }, bindings: [], mailboxes: [], calendars: [] }),
      syncMailbox: async (_ctx, id) => ({ ok: true, mailbox_id: id, syncedCount: 2 }),
      listViews: async (_ctx, objectSlug) => [{ slug: 'enterprise_accounts', name: 'Enterprise', object_slug: objectSlug ?? 'company' }],
      scanDuplicates: async () => [{ score_bps: 8900, primary: { id: 'c_1' }, duplicate: { id: 'c_2' } }],
      listInboxThreads: async () => [
        { thread_key: 'deal:d_1', latest_direction: 'inbound', latest_subject: 'Re: Quote v1' },
        { thread_key: 'deal:d_2', latest_direction: 'outbound', latest_subject: 'Intro' },
      ],
      listEmailTemplates: async () => [
        { slug: 'quote_followup', name: 'Quote Follow-up', subject_template: 'Re: {{deal_title}}', body_template: 'Hi {{contact_name}}, ready for {{company_name}}?' },
      ],
      upsertEmailTemplate: async (_ctx, input) => ({ id: 'tpl_1', ...input }),
      deleteEmailTemplate: async (_ctx, slug) => ({ slug, deleted: true }),
      getRevenueReport: async (_ctx, opts) => ({
        revenue: { open_pipeline_cents: 24000000 },
        forecast: { quarter: opts?.quarter ?? '2026-Q4', commit_cents: 12000000 },
        attribution: [{ channel: 'inbound_portal', attributed_cents: 4800000 }],
      }),
      runCustomAnalytics: async () => ({ object_slug: 'deal', metric: 'sum_amount_cents', rows: [{ group_key: 'proposal', value: 4800000, record_count: 1, currencies: ['USD'] }], truncated: false }),
      listRbacPolicies: async () => ({ policies: [], effective: { base_role: 'rep', policy_slugs: [], rules: {} } }),
      listPlaybookRulesAndWidgets: async () => ({ rules: [], widgets: [] }),
      getEstateSignals: async () => ({ commerce_gmv_cents: 14200000, upsell_blocked: false }),
      manageDealRoom: async () => ({ milestones: [] }),
      runDealDeskAutopilot: async () => ({ outcome: 'counter_offer' }),
      ingestProviderTranscript: async () => ({ meddpicc: { confidence_bps: 8800 } }),
      listNotifications: async () => ({ notifications: [{ id: 'ntf_1', kind: 'mention', title: 'Mentioned on Northstar' }], unread_count: 1 }),
      manageSequenceTemplates: async (_ctx, input) => ({ action: input.action, templates: [{ slug: 'post_demo_followup', name: 'Post-Demo Follow-up' }] }),
      getTranscriptWebhookConfig: async () => ({ org_id: 'org_test', providers: [{ provider: 'granola', public_webhook_url: 'https://api.crm.archwayai.com/v1/public/webhooks/transcripts/org_test/granola' }] }),
      manageCadenceRun: async (_ctx, input) => ({ run: { id: input.cadence_run_id, status: input.action === 'pause' ? 'paused' : input.action === 'resume' ? 'active' : 'cancelled' } }),
      getWorkerStatus: async () => ({ heartbeat: { status: 'healthy', worker_version: '2.1.0', cadences_advanced: 2 }, workflows: {} }),
      getOpenApiSpec: () => ({ openapi: '3.1.0', info: { title: 'Archway CRM API' } }),
    };

    const initRes = await handleCrmMcpRequest(runtime, baseCtx, { jsonrpc: '2.0', id: 1, method: 'initialize' });
    assert.equal(initRes.result.protocolVersion, '2025-06-18');
    assert.equal(initRes.result.serverInfo.name, 'archway-crm');
    assert.equal(initRes.result.serverInfo.version, '2.7.0');
    assert.ok(initRes.result.capabilities.resources);
    assert.ok(initRes.result.capabilities.prompts);

    const listRes = await handleCrmMcpRequest(runtime, baseCtx, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(listRes.result.tools.length, 104);
    assert.equal(listRes.result.tools.length, CRM_MCP_TOOLS.length);

    const cadenceCtrlCall = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 2013,
      method: 'tools/call',
      params: { name: 'crm_manage_cadence_run', arguments: { cadence_run_id: 'run_1', action: 'pause' } },
    });
    assert.equal(cadenceCtrlCall.result.structuredContent.run.status, 'paused');

    const workerStatusCall = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 2014,
      method: 'tools/call',
      params: { name: 'crm_get_worker_status', arguments: {} },
    });
    assert.equal(workerStatusCall.result.structuredContent.heartbeat.status, 'healthy');

    const notifCall = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 2010,
      method: 'tools/call',
      params: { name: 'crm_list_notifications', arguments: { unread_only: true } },
    });
    assert.equal(notifCall.result.structuredContent.unread_count, 1);

    const seqTplCall = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 2011,
      method: 'tools/call',
      params: { name: 'crm_manage_sequence_templates', arguments: { action: 'list' } },
    });
    assert.equal(seqTplCall.result.structuredContent.templates[0].slug, 'post_demo_followup');

    const trCfgCall = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 2012,
      method: 'tools/call',
      params: { name: 'crm_get_transcript_webhook_config', arguments: {} },
    });
    assert.equal(trCfgCall.result.structuredContent.providers[0].provider, 'granola');

    const viewsCall = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 2003,
      method: 'tools/call',
      params: { name: 'crm_list_saved_views', arguments: { object_slug: 'company' } },
    });
    assert.equal(viewsCall.result.structuredContent.views.length, 1);

    const dupCall = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 2004,
      method: 'tools/call',
      params: { name: 'crm_scan_duplicates', arguments: { object: 'company', min_score_bps: 7000 } },
    });
    assert.equal(dupCall.result.structuredContent.candidates[0].score_bps, 8900);

    const inboxCall = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 2005,
      method: 'tools/call',
      params: { name: 'crm_list_inbox_threads', arguments: { direction: 'inbound' } },
    });
    assert.equal(inboxCall.result.structuredContent.threads.length, 1);

    const tplRenderCall = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 2006,
      method: 'tools/call',
      params: {
        name: 'crm_manage_email_templates',
        arguments: {
          action: 'render',
          slug: 'quote_followup',
          variables: { deal_title: 'Northstar Q1', contact_name: 'Maya', company_name: 'Northstar' },
        },
      },
    });
    assert.equal(tplRenderCall.result.structuredContent.subject, 'Re: Northstar Q1');
    assert.ok(tplRenderCall.result.structuredContent.body.includes('Hi Maya'));

    const revCall = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 2007,
      method: 'tools/call',
      params: { name: 'crm_get_revenue_report', arguments: { quarter: '2026-Q4' } },
    });
    assert.equal(revCall.result.structuredContent.forecast.commit_cents, 12000000);

    const intCall = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 2001,
      method: 'tools/call',
      params: { name: 'crm_list_integrations', arguments: {} },
    });
    assert.equal(intCall.result.structuredContent.oauth.vault_configured, true);

    const syncCall = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 2002,
      method: 'tools/call',
      params: { name: 'crm_sync_mailbox', arguments: { mailbox_id: 'mb_1' } },
    });
    assert.equal(syncCall.result.structuredContent.syncedCount, 2);

    const resList = await handleCrmMcpRequest(runtime, baseCtx, { jsonrpc: '2.0', id: 201, method: 'resources/list' });
    assert.equal(resList.result.resources.length, CRM_MCP_RESOURCES.length);
    const resRead = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 202,
      method: 'resources/read',
      params: { uri: 'crm://forecast/current' },
    });
    assert.ok(resRead.result.contents[0].text.includes('12000000'));

    const promptList = await handleCrmMcpRequest(runtime, baseCtx, { jsonrpc: '2.0', id: 203, method: 'prompts/list' });
    assert.equal(promptList.result.prompts.length, CRM_MCP_PROMPTS.length);
    const promptGet = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 204,
      method: 'prompts/get',
      params: { name: 'prepare_call_brief', arguments: { object: 'deal', id: 'd_1' } },
    });
    assert.ok(promptGet.result.messages[0].content.text.includes('crm_list_deal_memories'));

    const shadowCtx = {
      ...baseCtx,
      agentPrincipal: {
        id: 'ag_1',
        slug: 'shadow-sdr',
        autonomyRung: 'shadow_mode',
        allowedTools: ['crm_get_forecast', 'crm_create_task', 'crm_queue_proposal'],
        maxMutationsPerHour: 10,
        maxAutoDealCents: 0,
      },
    };
    const scopedList = await handleCrmMcpRequest(runtime, shadowCtx, { jsonrpc: '2.0', id: 205, method: 'tools/list' });
    assert.equal(scopedList.result.tools.length, 3);
    const blockedDisallowed = await handleCrmMcpRequest(runtime, shadowCtx, {
      jsonrpc: '2.0',
      id: 206,
      method: 'tools/call',
      params: { name: 'crm_hybrid_search', arguments: { query: 'test' } },
    });
    assert.equal(blockedDisallowed.result.isError, true);
    assert.ok(blockedDisallowed.result.content[0].text.includes('TOOL_NOT_ALLOWED'));
    const blockedShadowWrite = await handleCrmMcpRequest(runtime, shadowCtx, {
      jsonrpc: '2.0',
      id: 207,
      method: 'tools/call',
      params: { name: 'crm_create_task', arguments: { title: 'Follow up' } },
    });
    assert.equal(blockedShadowWrite.result.isError, true);
    assert.ok(blockedShadowWrite.result.content[0].text.includes('SHADOW_MODE_ONLY'));

    // shadow_mode agents CAN queue structured proposals directly to the /today human inbox
    const queuedProposal = await handleCrmMcpRequest(runtime, shadowCtx, {
      jsonrpc: '2.0',
      id: 208,
      method: 'tools/call',
      params: {
        name: 'crm_queue_proposal',
        arguments: {
          kind: 'quote_revision',
          object_slug: 'deal',
          record_id: '00000000-0000-0000-0000-000000000001',
          headline: 'Offer 5% multi-year discount to close Q4',
          rationale: 'Buyer requested Net-30 plus volume discount.',
        },
      },
    });
    assert.equal(queuedProposal.result.structuredContent.proposal.id, 'prop_1');
    assert.equal(queuedProposal.result.structuredContent.inbox_url, '/today');

    // P0-8: crm_queue_proposal schema excludes 'cadence_send' and rejects forged cadence_send calls fail-closed
    const queueToolSpec = scopedList.result.tools.find((t) => t.name === 'crm_queue_proposal');
    assert.ok(queueToolSpec, 'Expected crm_queue_proposal in tools/list');
    assert.ok(
      !queueToolSpec.inputSchema.properties.kind.enum.includes('cadence_send'),
      'crm_queue_proposal inputSchema must exclude system-only cadence_send kind',
    );
    const forgedCadenceProposal = await handleCrmMcpRequest(runtime, shadowCtx, {
      jsonrpc: '2.0',
      id: 2081,
      method: 'tools/call',
      params: {
        name: 'crm_queue_proposal',
        arguments: {
          kind: 'cadence_send',
          object_slug: 'person',
          record_id: '00000000-0000-0000-0000-000000000001',
          headline: 'Forged cadence approval',
          rationale: 'Attempt to forge cadence_send externally',
        },
      },
    });
    assert.equal(forgedCadenceProposal.result.isError, true);
    assert.ok(
      forgedCadenceProposal.result.content[0].text.includes('CADENCE_PROPOSAL_SYSTEM_ONLY'),
      `Expected CADENCE_PROPOSAL_SYSTEM_ONLY, got: ${forgedCadenceProposal.result.content[0].text}`,
    );

    const createdRec = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 209,
      method: 'tools/call',
      params: { name: 'crm_create_record', arguments: { object: 'company', data: { name: 'Acme Co' } } },
    });
    assert.equal(createdRec.result.structuredContent.record.id, 'rec_new_1');

    const pricePrev = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 210,
      method: 'tools/call',
      params: { name: 'crm_price_quote_preview', arguments: { items: [{ sku: 'SKU-1', quantity: 10 }] } },
    });
    assert.equal(pricePrev.result.structuredContent.pricing.total_cents, 4400000);

    const leaseClaim = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 211,
      method: 'tools/call',
      params: {
        name: 'crm_claim_record',
        arguments: {
          object_slug: 'deal',
          record_id: '00000000-0000-0000-0000-000000000001',
          purpose: 'quote_revision',
        },
      },
    });
    assert.equal(leaseClaim.result.structuredContent.lease.lease_token, 'acl_test');

    const handoffRes = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 212,
      method: 'tools/call',
      params: {
        name: 'crm_log_handoff',
        arguments: {
          handoff_to_agent: 'eve',
          summary: 'Enriched account and verified Net-30 objection; ready for quote draft.',
        },
      },
    });
    assert.equal(handoffRes.result.structuredContent.run.id, 'run_1');

    const runsResource = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 213,
      method: 'resources/read',
      params: { uri: 'crm://agents/runs' },
    });
    assert.ok(runsResource.result.contents[0].text.includes('hermes'));

    const gated = listRes.result.tools.filter((t) => t.annotations.requiresActionLedgerWarrant).map((t) => t.name);
    assert.deepEqual(gated, [
      'crm_issue_quote',
      'crm_advance_deal_stage',
      'crm_propose_merge',
      'crm_run_field_backfill',
      'crm_apply_field_backfill',
      'crm_enrich_batch',
      'crm_manage_pipeline',
      'crm_manage_pipeline_stages',
      'crm_transfer_deal_pipeline',
      'crm_create_subscription',
      'crm_undo_record_merge',
    ]);

    const searchRes = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'crm_hybrid_search', arguments: { query: 'cold chain rollout', limit: 5 } },
    });
    assert.equal(searchRes.result.structuredContent.hits.length, 1);

    const simRes = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 22,
      method: 'tools/call',
      params: {
        name: 'crm_simulate_action',
        arguments: {
          kind: 'stage_move',
          deal_id: '00000000-0000-0000-0000-000000000001',
          target_stage: 'negotiation',
        },
      },
    });
    assert.equal(simRes.result.structuredContent.zero_writes, true);

    const replyRes = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 23,
      method: 'tools/call',
      params: {
        name: 'crm_classify_reply_intent',
        arguments: {
          from_email: 'maya@northstar.io',
          subject: 'Ready to sign',
          body_text: 'Please send the quote link!',
        },
      },
    });
    assert.equal(replyRes.result.structuredContent.classification.intent, 'ready_to_sign');

    const dedupeRes = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'crm_score_dedupe',
        arguments: {
          a_name: 'Acme Retail',
          b_name: 'Acme Retail LLC',
          a_domain: 'https://www.acmeretail.com/',
          b_domain: 'acmeretail.com',
        },
      },
    });
    assert.equal(dedupeRes.result.structuredContent.match_band, 'exact');
    assert.equal(dedupeRes.result.structuredContent.score_bps, 9800);
  });

  it('fails closed on destructive merge and quote issue when Action Ledger is absent', async () => {
    const runtime = {
      repo: {
        getQuote: async () => ({ id: 'q_1', deal_id: 'd_1', total_cents: 4800000, currency: 'USD', version_num: 1, title: 'Q1' }),
      },
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archway.example',
      replyToDomain: 'inbound.archway.example',
      replySigningSecret: 'secret_1234567890',
    };

    const mergeRes = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'crm_propose_merge', arguments: { object: 'company', winner_id: 'w_1', loser_id: 'l_1' } },
    });
    assert.equal(mergeRes.result.isError, true);
    assert.ok(mergeRes.result.content[0].text.includes('LEDGER_REQUIRED'));

    const quoteRes = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'crm_issue_quote', arguments: { quote_id: 'q_1', recipient_email: 'maya@northstar.io' } },
    });
    assert.equal(quoteRes.result.isError, true);
    assert.ok(quoteRes.result.content[0].text.includes('LEDGER_REQUIRED'));
  });

  it('handles pending_approval and approved Action Ledger round-trips for quotes, stage moves, and merges', async () => {
    const events = [];
    let pendingMarked = null;
    const runtime = {
      repo: {
        getQuote: async () => ({ id: 'q_1', deal_id: 'd_1', total_cents: 4800000, currency: 'USD', version_num: 1, title: 'Q1' }),
        markQuotePendingApproval: async (_ctx, qid, opts) => {
          pendingMarked = { qid, ...opts };
          return { id: qid, status: 'pending_approval' };
        },
        getRecord: async () => ({ record: { id: 'd_1', stage_slug: 'proposal', amount_cents: 4800000, currency: 'USD' } }),
        updateRecord: async (_ctx, _slug, id, patch, opts) => {
          if (!opts?.hasApprovalWarrant && patch.stage_slug === 'negotiation') {
            throw new CrmDomainError(403, 'APPROVAL_REQUIRED', 'Approval needed');
          }
          return { id, ...patch, amount_cents: 4800000, currency: 'USD' };
        },
        mergeRecords: async (_ctx, _slug, winnerId, loserId) => ({ winnerId, loserId, redirectRecorded: true }),
      },
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archway.example',
      replyToDomain: 'inbound.archway.example',
      replySigningSecret: 'secret_1234567890',
      ledger: {
        propose: async (input) => {
          if (input.action === 'crm.issue_quote') {
            return { status: 'pending_approval', actionId: 'act_q1', approvalUrl: 'https://ledger.archwayai.com/requests?action=act_q1' };
          }
          return { status: 'approved', actionId: 'act_auto', warrantToken: 'war_v1.valid' };
        },
        verifyWarrant: async () => ({ valid: true, actionId: 'act_auto', warrantToken: 'war_v1.valid' }),
        complete: async () => ({ receiptId: 'rcpt_123', status: 'succeeded' }),
      },
      onEvent: async (orgId, eventName, props) => {
        events.push({ orgId, eventName, props });
      },
    };

    // 1. Quote issue returns pending_approval + marks quote pending + emits SSE event
    const qRes = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'crm_issue_quote', arguments: { quote_id: 'q_1', recipient_email: 'maya@northstar.io' } },
    });
    assert.equal(qRes.result.structuredContent.governed, 'pending_approval');
    assert.equal(qRes.result.structuredContent.approvalUrl, 'https://ledger.archwayai.com/requests?action=act_q1');
    assert.equal(pendingMarked.ledgerActionId, 'act_q1');

    // 2. Approval-gated deal stage move auto-proposes to ledger and completes with receipt
    const dRes = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'crm_advance_deal_stage', arguments: { deal_id: 'd_1', stage_slug: 'negotiation' } },
    });
    assert.equal(dRes.result.structuredContent.record.stage_slug, 'negotiation');
    assert.equal(dRes.result.structuredContent.ledgerReceiptId, 'rcpt_123');

    // 3. Merge completes with Action Ledger receipt and emits crm_record_merged
    const mRes = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'crm_propose_merge', arguments: { object: 'company', winner_id: 'w_1', loser_id: 'l_1' } },
    });
    assert.equal(mRes.result.structuredContent.redirectRecorded, true);
    assert.equal(mRes.result.structuredContent.ledgerReceiptId, 'rcpt_123');
    assert.ok(events.some((e) => e.eventName === 'crm_approval_requested'));
    assert.ok(events.some((e) => e.eventName === 'crm_deal_stage_changed'));
    assert.ok(events.some((e) => e.eventName === 'crm_record_merged'));
  });

  it('enforces declarative read_only gating from annotations.readOnlyHint across all tools including crm_sync_mailbox and v24/v25 reads', async () => {
    const readOnlyCtx = { ...baseCtx, role: 'read_only' };
    let syncedMailbox = false;
    const runtime = {
      repo: {},
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archway.example',
      replyToDomain: 'inbound.archway.example',
      replySigningSecret: 'secret_1234567890',
      syncMailbox: async () => {
        syncedMailbox = true;
        return { synced: 1 };
      },
      getRevenueReport: async () => ({ revenue: { openDealsCount: 2 }, forecast: {}, attribution: [] }),
      askV2: async (_ctx, input) => ({ answer_markdown: `Answered: ${input.question}` }),
      searchSemantic: async (_ctx, input) => ({ query: input.query, hits: [] }),
      listPipelines: async () => [{ slug: 'sales', name: 'Sales', stages: [] }],
    };

    assert.equal(isMcpToolReadOnly('crm_sync_mailbox'), false);
    assert.equal(isMcpToolReadOnly('crm_ask_v2'), true);
    assert.equal(isMcpToolReadOnly('crm_search_semantic'), true);
    assert.equal(isMcpToolReadOnly('crm_list_pipelines'), true);
    assert.equal(isMcpToolReadOnly('crm_get_revenue_report'), true);

    // Mutating crm_sync_mailbox must be blocked for read_only
    const syncBlocked = await handleCrmMcpRequest(runtime, readOnlyCtx, {
      jsonrpc: '2.0',
      id: 3001,
      method: 'tools/call',
      params: { name: 'crm_sync_mailbox', arguments: { mailbox_id: 'mb_1' } },
    });
    assert.equal(syncBlocked.result.isError, true);
    assert.equal(JSON.parse(syncBlocked.result.content[0].text).code, 'FORBIDDEN');
    assert.equal(syncedMailbox, false);

    // Strictly read-only tools positioned later in the dispatcher & v24/v25 must succeed for read_only
    const revRes = await handleCrmMcpRequest(runtime, readOnlyCtx, {
      jsonrpc: '2.0',
      id: 3002,
      method: 'tools/call',
      params: { name: 'crm_get_revenue_report', arguments: {} },
    });
    assert.equal(revRes.result.isError, undefined);
    assert.equal(revRes.result.structuredContent.revenue.openDealsCount, 2);

    const askRes = await handleCrmMcpRequest(runtime, readOnlyCtx, {
      jsonrpc: '2.0',
      id: 3003,
      method: 'tools/call',
      params: { name: 'crm_ask_v2', arguments: { question: 'Pipeline status?' } },
    });
    assert.equal(askRes.result.isError, undefined);
    assert.equal(askRes.result.structuredContent.answer_markdown, 'Answered: Pipeline status?');

    const semRes = await handleCrmMcpRequest(runtime, readOnlyCtx, {
      jsonrpc: '2.0',
      id: 3004,
      method: 'tools/call',
      params: { name: 'crm_search_semantic', arguments: { query: 'discount' } },
    });
    assert.equal(semRes.result.isError, undefined);
    assert.deepEqual(semRes.result.structuredContent.hits, []);

    const pipeRes = await handleCrmMcpRequest(runtime, readOnlyCtx, {
      jsonrpc: '2.0',
      id: 3005,
      method: 'tools/call',
      params: { name: 'crm_list_pipelines', arguments: {} },
    });
    assert.equal(pipeRes.result.isError, undefined);
    assert.equal(pipeRes.result.structuredContent.pipelines[0].slug, 'sales');
  });

  it('binds Action Ledger warrant verification to target, subject, and canonical SHA-256 inputDigest', async () => {
    const digestA = computeCanonicalInputDigest({ b: 2, a: 1 });
    const digestB = computeCanonicalInputDigest({ a: 1, b: 2 });
    assert.equal(digestA, digestB);
    assert.match(digestA, /^[0-9a-f]{64}$/);

    const sentPayloads = [];
    let ledgerResponse = {};
    const client = new HttpActionLedgerClient({
      url: 'https://ledger.example',
      apiKey: 'key_test',
      fetch: async (_url, init) => {
        sentPayloads.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify(ledgerResponse), { status: 200 });
      },
    });

    // Matching target + digest succeeds and sends expected_* fields
    ledgerResponse = {
      valid: true,
      actionId: 'act_1',
      action: 'crm.issue_quote',
      target: 'quote:q_1',
      subject: 'deal:d_1',
      inputDigest: digestA,
    };
    const ok = await client.verifyWarrant('war_v1.ok', 'crm.issue_quote', {
      target: 'quote:q_1',
      subject: 'deal:d_1',
      inputDigest: digestA,
    });
    assert.equal(ok.valid, true);
    assert.equal(sentPayloads[0].expected_target, 'quote:q_1');
    assert.equal(sentPayloads[0].expected_subject, 'deal:d_1');
    assert.equal(sentPayloads[0].expected_input_digest, digestA);

    // Replaying Target A's warrant against Target B fails closed
    const wrongTarget = await client.verifyWarrant('war_v1.ok', 'crm.issue_quote', {
      target: 'quote:q_2',
      subject: 'deal:d_1',
      inputDigest: digestA,
    });
    assert.equal(wrongTarget.valid, false);
    assert.match(wrongTarget.reason ?? '', /target mismatch/i);

    // Replaying with altered input digest fails closed
    const wrongDigest = await client.verifyWarrant('war_v1.ok', 'crm.issue_quote', {
      target: 'quote:q_1',
      subject: 'deal:d_1',
      inputDigest: computeCanonicalInputDigest({ a: 999 }),
    });
    assert.equal(wrongDigest.valid, false);
    assert.match(wrongDigest.reason ?? '', /input digest mismatch/i);

    // Backward-compatible ledger response omitting target/digest still verifies
    ledgerResponse = { valid: true, actionId: 'act_legacy', action: 'crm.issue_quote' };
    const legacyOk = await client.verifyWarrant('war_v1.legacy', 'crm.issue_quote', {
      target: 'quote:q_1',
      inputDigest: digestA,
    });
    assert.equal(legacyOk.valid, true);
    assert.equal(legacyOk.actionId, 'act_legacy');
  });

  it('round-trips crm_issue_quote, crm_advance_deal_stage, and crm_propose_merge through a strict binding ledger', async () => {
    let seq = 0;
    const warrants = new Map();
    const tokenByAction = new Map();
    const strictLedger = {
      async propose(req) {
        seq += 1;
        const actionId = `act_mcp_${seq}`;
        const warrantToken = `war_v1.mcp_${seq}`;
        warrants.set(warrantToken, {
          actionId,
          action: req.action,
          target: req.target,
          subject: req.subject,
          inputDigest: computeCanonicalInputDigest(req.input),
        });
        tokenByAction.set(actionId, warrantToken);
        return { status: 'pending_approval', actionId, approvalUrl: `https://ledger.example/${actionId}` };
      },
      async verifyWarrant(token, expectedAction, binding) {
        const entry = warrants.get(token);
        if (
          !entry ||
          entry.action !== expectedAction ||
          entry.target !== binding?.target ||
          entry.subject !== binding?.subject ||
          entry.inputDigest !== binding?.inputDigest
        ) {
          return { valid: false, actionId: entry?.actionId ?? '', warrantToken: token, reason: 'binding mismatch' };
        }
        return { valid: true, actionId: entry.actionId, warrantToken: token };
      },
      async complete(actionId, _token, outcome) {
        return { receiptId: `rcpt_${actionId}`, status: outcome };
      },
    };
    const sentEmails = [];
    const createdTokens = [];
    const runtime = {
      repo: {
        getQuote: async (_ctx, id) => ({
          id,
          deal_id: 'd_1',
          version_num: 2,
          title: 'Q2',
          total_cents: 120000,
          currency: 'USD',
        }),
        listQuoteLineItems: async () => [
          { id: 'li_1', quote_id: 'q_1', name: 'Enterprise Seats', sku: 'ENT-1', quantity: 2, unit_price_cents: 60000, discount_bps: 0, line_total_cents: 120000, billing_interval: 'annual' },
        ],
        markQuotePendingApproval: async (_ctx, id) => ({ id, status: 'pending_approval' }),
        markQuoteIssued: async (_ctx, id, opts) => ({
          id,
          status: 'sent',
          delivery_status: opts.deliveryStatus ?? 'provider_accepted',
          buyer_room_url: opts.buyerRoomUrl ?? null,
        }),
        getRecord: async (_ctx, _slug, id) => ({
          record: { id, stage_slug: 'proposal', amount_cents: 120000, currency: 'USD' },
        }),
        updateRecord: async (_ctx, _slug, id, patch, opts) => {
          if (!opts?.hasApprovalWarrant && patch.stage_slug === 'closed_won') {
            throw new CrmDomainError(403, 'APPROVAL_REQUIRED', 'Approval needed');
          }
          return { id, ...patch, amount_cents: 120000, currency: 'USD' };
        },
        mergeRecords: async (_ctx, _slug, winnerId, loserId) => ({ winnerId, loserId, redirectRecorded: true }),
      },
      phase2: {
        findActiveQuoteRoomToken: async () => null,
        createPortalToken: async (_ctx, input) => {
          createdTokens.push(input);
          return { id: 'pt_1', ...input };
        },
      },
      mail: {
        provider: 'resend',
        send: async (msg) => {
          sentEmails.push(msg);
          return { provider: 'resend', messageId: 're_strict_1', replyTo: msg.replyTo ?? null };
        },
      },
      mailFrom: 'quotes@archway.example',
      replyToDomain: 'inbound.archway.example',
      replySigningSecret: 'secret_1234567890_secret_1234567890',
      portalSigningSecret: 'portal_secret_1234567890_secret_1234567890',
      portalsBaseUrl: 'https://portals.archway.example',
      publicBaseUrl: 'https://api.archway.example',
      ledger: strictLedger,
    };

    // Quote round-trip + tampered recipient rejection
    const qPending = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 4001,
      method: 'tools/call',
      params: { name: 'crm_issue_quote', arguments: { quote_id: 'q_1', recipient_email: 'buyer@northstar.io' } },
    });
    const qWarrant = tokenByAction.get(qPending.result.structuredContent.actionId);
    const qTampered = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 4002,
      method: 'tools/call',
      params: {
        name: 'crm_issue_quote',
        arguments: { quote_id: 'q_1', recipient_email: 'attacker@evil.io', warrant_token: qWarrant },
      },
    });
    assert.equal(qTampered.result.isError, true);
    const qOk = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 4003,
      method: 'tools/call',
      params: {
        name: 'crm_issue_quote',
        arguments: { quote_id: 'q_1', recipient_email: 'buyer@northstar.io', warrant_token: qWarrant },
      },
    });
    assert.equal(qOk.result.isError, undefined);
    assert.equal(qOk.result.structuredContent.status, 'sent');
    assert.equal(qOk.result.structuredContent.delivery_status, 'provider_accepted');
    assert.equal(qOk.result.structuredContent.simulated, false);
    assert.equal(createdTokens.length, 1);
    assert.equal(sentEmails.length, 1);
    assert.ok(sentEmails[0].text.includes(qOk.result.structuredContent.buyer_room_url));
    assert.ok(sentEmails[0].text.includes(qOk.result.structuredContent.pdf_url));
    assert.ok(sentEmails[0].text.includes('Enterprise Seats'));
    assert.ok(sentEmails[0].html.includes(qOk.result.structuredContent.buyer_room_url));
    assert.ok(sentEmails[0].html.includes(qOk.result.structuredContent.pdf_url));

    // Deal stage advance round-trip + tampered deal rejection
    const dPending = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 4004,
      method: 'tools/call',
      params: { name: 'crm_advance_deal_stage', arguments: { deal_id: 'd_1', stage_slug: 'closed_won' } },
    });
    const dWarrant = tokenByAction.get(dPending.result.structuredContent.actionId);
    const dWrongTarget = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 4005,
      method: 'tools/call',
      params: {
        name: 'crm_advance_deal_stage',
        arguments: { deal_id: 'd_2', stage_slug: 'closed_won', warrant_token: dWarrant },
      },
    });
    assert.equal(dWrongTarget.result.isError, true);
    const dOk = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 4006,
      method: 'tools/call',
      params: {
        name: 'crm_advance_deal_stage',
        arguments: { deal_id: 'd_1', stage_slug: 'closed_won', warrant_token: dWarrant },
      },
    });
    assert.equal(dOk.result.isError, undefined);
    assert.equal(dOk.result.structuredContent.record.stage_slug, 'closed_won');

    // Merge round-trip + cross-target rejection
    const mPending = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 4007,
      method: 'tools/call',
      params: { name: 'crm_propose_merge', arguments: { object: 'company', winner_id: 'w_1', loser_id: 'l_1' } },
    });
    const mWarrant = tokenByAction.get(mPending.result.structuredContent.actionId);
    const mWrongTarget = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 4008,
      method: 'tools/call',
      params: {
        name: 'crm_propose_merge',
        arguments: { object: 'company', winner_id: 'w_1', loser_id: 'l_2', warrant_token: mWarrant },
      },
    });
    assert.equal(mWrongTarget.result.isError, true);
    const mOk = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 4009,
      method: 'tools/call',
      params: {
        name: 'crm_propose_merge',
        arguments: { object: 'company', winner_id: 'w_1', loser_id: 'l_1', warrant_token: mWarrant },
      },
    });
    assert.equal(mOk.result.isError, undefined);
    assert.equal(mOk.result.structuredContent.redirectRecorded, true);
  });

  it('keeps sandbox quote deliveries simulated without transitioning status to sent or emitting crm_quote_issued', async () => {
    const events = [];
    const attempts = [];
    let markIssuedCalls = 0;
    const runtime = {
      repo: {
        getQuote: async (_ctx, id) => ({
          id,
          deal_id: 'd_1',
          version_num: 1,
          title: 'Sandbox Proposal',
          status: 'draft',
          total_cents: 99000,
          currency: 'USD',
        }),
        listQuoteLineItems: async () => [
          { id: 'li_1', quote_id: 'q_sbx', name: 'Starter Plan', sku: 'STR-1', quantity: 1, unit_price_cents: 99000, discount_bps: 0, line_total_cents: 99000, billing_interval: 'monthly' },
        ],
        markQuoteIssued: async () => {
          markIssuedCalls += 1;
          throw new Error('markQuoteIssued must not be called for sandbox delivery');
        },
        recordQuoteDeliveryAttempt: async (_ctx, id, attempt) => {
          attempts.push({ id, attempt });
          return {
            id,
            status: 'draft',
            delivery_status: attempt.delivery_status,
            buyer_room_url: attempt.buyer_room_url,
          };
        },
      },
      phase2: {
        findActiveQuoteRoomToken: async () => null,
        createPortalToken: async (_ctx, input) => ({ id: 'pt_sbx', ...input }),
      },
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archway.example',
      replyToDomain: 'inbound.archway.example',
      replySigningSecret: 'secret_1234567890_secret_1234567890',
      portalSigningSecret: 'portal_secret_1234567890_secret_1234567890',
      portalsBaseUrl: 'https://portals.archway.example',
      publicBaseUrl: 'https://api.archway.example',
      ledger: {
        propose: async () => ({ status: 'approved', actionId: 'act_sbx', warrantToken: 'war_v1.sbx' }),
        verifyWarrant: async (token) => ({ valid: true, actionId: 'act_sbx', warrantToken: token }),
        complete: async (actionId, _t, outcome) => ({ receiptId: `rcpt_${actionId}`, status: outcome }),
      },
      onEvent: async (orgId, eventName, props) => {
        events.push({ orgId, eventName, props });
      },
    };

    const res = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 4100,
      method: 'tools/call',
      params: { name: 'crm_issue_quote', arguments: { quote_id: 'q_sbx', recipient_email: 'buyer@northstar.io' } },
    });
    assert.equal(res.result.isError, undefined);
    assert.equal(res.result.structuredContent.simulated, true);
    assert.equal(res.result.structuredContent.delivery_status, 'simulated');
    assert.equal(res.result.structuredContent.status, 'draft');
    assert.equal(markIssuedCalls, 0);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].attempt.delivery_status, 'simulated');
    assert.equal(events.filter((e) => e.eventName === 'crm_quote_issued').length, 0);
  });

  it('handles MCP 2025-06-18 ping requests and notifications/* without -32601 errors', async () => {
    const runtime = {
      repo: {},
      mail: new SandboxMailTransport(),
      mailFrom: 'quotes@archway.example',
      replyToDomain: 'inbound.archway.example',
      replySigningSecret: 'secret_1234567890',
    };

    const pingRes = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 'ping-1',
      method: 'ping',
    });
    assert.deepEqual(pingRes, { jsonrpc: '2.0', id: 'ping-1', result: {} });

    const initNotif = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    assert.equal(initNotif, null);

    const cancelNotif = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      method: 'notifications/cancelled',
      params: { requestId: 'req-1', reason: 'timeout' },
    });
    assert.equal(cancelNotif, null);

    const rootsNotif = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      method: 'notifications/roots/list_changed',
    });
    assert.equal(rootsNotif, null);

    const initNotifWithId = await handleCrmMcpRequest(runtime, baseCtx, {
      jsonrpc: '2.0',
      id: 77,
      method: 'notifications/initialized',
    });
    assert.deepEqual(initNotifWithId, { jsonrpc: '2.0', id: 77, result: {} });
  });
});
