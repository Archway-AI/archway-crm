import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createCrmClient } from '../dist/index.js';
import { buildCrmOpenApiSpec } from '../../../apps/api/dist/openapi.js';

const BASE_URL = 'https://api.crm.archwayai.com';

function compileOpenApiMatcher(spec) {
  const exact = new Map();
  const patterns = [];

  for (const [routePath, methods] of Object.entries(spec.paths ?? {})) {
    for (const method of Object.keys(methods ?? {})) {
      const upper = method.toUpperCase();
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(upper)) continue;
      const opKey = `${upper} ${routePath}`;
      if (!routePath.includes('{')) {
        exact.set(opKey, routePath);
        continue;
      }
      const regexBody = routePath
        .split('/')
        .map((segment) => {
          if (segment === '{path}' && routePath === '/v1/filesystem/{path}') {
            return '.+';
          }
          if (/^\{[^}]+\}$/.test(segment)) {
            return '[^/]+';
          }
          return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        })
        .join('/');
      patterns.push({
        method: upper,
        template: routePath,
        regex: new RegExp(`^${regexBody}$`),
      });
    }
  }

  return (method, pathname) => {
    const upper = method.toUpperCase();
    const direct = exact.get(`${upper} ${pathname}`);
    if (direct) return direct;
    const hit = patterns.find((p) => p.method === upper && p.regex.test(pathname));
    return hit ? hit.template : null;
  };
}

/**
 * Exhaustive runtime invocation map for every method on `createCrmClient`.
 * Exercising the real client against a recording `fetchImpl` proves every SDK
 * method's live HTTP verb, encoded URL path, and route template matches the
 * OpenAPI 3.1 specification (with zero source-file regex scraping).
 */
const SDK_METHOD_CALLS = {
  // Health & public discovery
  healthz: (c) => c.healthz(),
  getAgentCard: (c) => c.getAgentCard(),
  getLlmsTxt: (c) => c.getLlmsTxt(),
  getOpenApi: (c) => c.getOpenApi(),

  // Records CRUD & pagination
  queryRecords: (c) => c.queryRecords('deal', { limit: 5 }),
  iterateRecords: async (c) => {
    for await (const _row of c.iterateRecords('deal', { limit: 1, maxPages: 1 })) {
      break;
    }
  },
  createRecord: (c) => c.createRecord('deal', { title: 'Acme' }),
  getRecord: (c) => c.getRecord('deal', 'rec_1'),
  getRecord360: (c) => c.getRecord360('deal', 'rec_1', true),
  updateRecord: (c) => c.updateRecord('deal', 'rec_1', { title: 'Acme 2' }),
  archiveRecord: (c) => c.archiveRecord('deal', 'rec_1'),

  // Search, simulation & forecast
  hybridSearch: (c) => c.hybridSearch('acme', { object_slugs: ['deal'], limit: 5 }),
  simulate: (c) => c.simulate({ action: 'stage_move', deal_id: 'rec_1', stage_slug: 'closed_won' }),
  getForecast: (c) => c.getForecast({ quarter: '2027-Q1', currency: 'USD' }),

  // Multi-agent coordination & proposals
  listLeases: (c) => c.listLeases({ object_slug: 'deal' }),
  claimLease: (c) => c.claimLease({ object_slug: 'deal', record_id: 'rec_1', purpose: 'review' }),
  releaseLease: (c) => c.releaseLease({ object_slug: 'deal', record_id: 'rec_1' }),
  listRuns: (c) => c.listRuns({ agent_slug: 'eve', limit: 10 }),
  logHandoff: (c) => c.logHandoff({ summary: 'Handed off' }),
  queueProposal: (c) => c.queueProposal({ kind: 'stage_move', headline: 'Move deal' }),

  // Integrations, OAuth & Portals
  getIntegrationsStatus: (c) => c.getIntegrationsStatus(),
  startOAuthConnect: (c) => c.startOAuthConnect('google', { scope_preset: 'mail_and_calendar' }),
  revokeOAuthBinding: (c) => c.revokeOAuthBinding('connect:default/google'),
  mintPortalLink: (c) => c.mintPortalLink({ kind: 'lead_form', slug: 'demo' }),

  // Views & deduplication
  listViews: (c) => c.listViews('deal'),
  saveView: (c) => c.saveView({ slug: 'open_deals', name: 'Open Deals', object_slug: 'deal' }),
  deleteView: (c) => c.deleteView('open_deals'),
  scanDuplicates: (c) => c.scanDuplicates('company', { min_score_bps: 7000, limit: 10 }),
  mergeRecords: (c) => c.mergeRecords('company', { winner_id: 'co_1', loser_id: 'co_2' }),

  // Inbox & templates
  listInboxThreads: (c) => c.listInboxThreads({ limit: 20, status: 'open' }),
  listEmailTemplates: (c) => c.listEmailTemplates('follow_up'),
  saveEmailTemplate: (c) =>
    c.saveEmailTemplate({ slug: 'intro', name: 'Intro', subject_template: 'Hi', body_template: 'Hello' }),
  deleteEmailTemplate: (c) => c.deleteEmailTemplate('intro'),

  // Revenue analytics & documents
  getRevenueAnalytics: (c) => c.getRevenueAnalytics(),
  getAttribution: (c) => c.getAttribution('USD'),
  uploadDealDocument: (c) =>
    c.uploadDealDocument('deal', 'rec_1', {
      title: 'MSA',
      filename: 'msa.pdf',
      content_type: 'application/pdf',
      content_base64: 'JVBERi0=',
    }),
  downloadDealDocument: (c) => c.downloadDealDocument('doc_1'),

  // RBAC, playbook rules, widgets & custom analytics
  listRolePolicies: (c) => c.listRolePolicies(),
  saveRolePolicy: (c) => c.saveRolePolicy({ slug: 'ae', name: 'AE' }),
  deleteRolePolicy: (c) => c.deleteRolePolicy('ae'),
  getEffectiveRolePolicy: (c) => c.getEffectiveRolePolicy(),
  listPlaybookRules: (c) => c.listPlaybookRules(),
  savePlaybookRule: (c) => c.savePlaybookRule({ slug: 'rule_1', name: 'Rule 1' }),
  deletePlaybookRule: (c) => c.deletePlaybookRule('rule_1'),
  listReportWidgets: (c) => c.listReportWidgets(),
  saveReportWidget: (c) => c.saveReportWidget({ slug: 'w1', name: 'Widget 1' }),
  deleteReportWidget: (c) => c.deleteReportWidget('w1'),
  runCustomAnalyticsQuery: (c) => c.runCustomAnalyticsQuery({ object_slug: 'deal', metric: 'count' }),

  // Estate, evals, deal room 2.0, autopilot & transcripts
  getEstateSignals: (c) => c.getEstateSignals('deal', 'rec_1'),
  listEvalRuns: (c) => c.listEvalRuns({ agent_slug: 'eve', limit: 5 }),
  runAgentEval: (c) => c.runAgentEval({ agent_slug: 'eve' }),
  listDealMilestones: (c) => c.listDealMilestones('deal_1'),
  upsertDealMilestone: (c) => c.upsertDealMilestone('deal_1', { title: 'Security Review' }),
  listDealComments: (c) => c.listDealComments('deal_1'),
  postDealComment: (c) => c.postDealComment('deal_1', { body_text: 'Looks good' }),
  setQuoteSigners: (c) => c.setQuoteSigners('quote_1', [{ email: 'cfo@acme.test', name: 'CFO' }]),
  runPricingObjectionAutopilot: (c) => c.runPricingObjectionAutopilot({ deal_id: 'deal_1' }),
  runStaleDealRescue: (c) => c.runStaleDealRescue({ deal_id: 'deal_1' }),
  ingestProviderTranscript: (c) =>
    c.ingestProviderTranscript('granola', { deal_id: 'deal_1', payload: { text: 'hello' } }),
  getTranscriptWebhookConfig: (c) => c.getTranscriptWebhookConfig(),

  // Notifications, sequences, cadences & workers
  listNotifications: (c) => c.listNotifications({ unread_only: true, limit: 10 }),
  markNotificationsRead: (c) => c.markNotificationsRead({ all: true }),
  listSequenceTemplates: (c) => c.listSequenceTemplates(),
  saveSequenceTemplate: (c) =>
    c.saveSequenceTemplate({
      slug: 'seq_1',
      name: 'Seq 1',
      steps: [{ delay_days: 0, subject: 'Hi', body_template: 'Hello' }],
    }),
  deleteSequenceTemplate: (c) => c.deleteSequenceTemplate('seq_1'),
  pauseCadence: (c) => c.pauseCadence('cad_1', 'buyer asked to wait'),
  resumeCadence: (c) => c.resumeCadence('cad_1'),
  cancelCadence: (c) => c.cancelCadence('cad_1', 'closed'),
  getWorkerStatus: (c) => c.getWorkerStatus(),

  // Ask v1
  askRevenueAgent: (c) => c.askRevenueAgent({ question: 'Top deals?' }),
  executeAskAction: (c) => c.executeAskAction({ session_id: 's1', action_id: 'a1', mode: 'execute' }),
  listAskHistory: (c) => c.listAskHistory(10),

  // Auto-capture
  listCaptureSuggestions: (c) => c.listCaptureSuggestions({ status: 'pending', limit: 10 }),
  scanAutoCapture: (c) => c.scanAutoCapture({ lookback_days: 7 }),
  acceptCaptureSuggestion: (c) => c.acceptCaptureSuggestion('sug_1'),
  dismissCaptureSuggestion: (c) => c.dismissCaptureSuggestion('sug_1'),
  acceptCaptureSuggestionsBatch: (c) => c.acceptCaptureSuggestionsBatch({ ids: ['sug_1'] }),

  // Shared inbox collaboration
  updateInboxThreadState: (c) => c.updateInboxThreadState('deal:d1', { status: 'open' }),
  listInboxThreadNotes: (c) => c.listInboxThreadNotes('deal:d1'),
  addInboxThreadNote: (c) => c.addInboxThreadNote('deal:d1', { body_text: 'Internal note' }),
  draftInboxCopilotReply: (c) => c.draftInboxCopilotReply('deal:d1', { tone: 'concise' }),

  // Knowledge/Skills filesystem & KB
  listFilesystem: (c) => c.listFilesystem({ root: 'knowledge' }),
  readFilesystem: (c) => c.readFilesystem('knowledge/workspace/icp.md'),
  putFilesystem: (c) => c.putFilesystem('knowledge/workspace/icp.md', { content_markdown: '# ICP' }),
  deleteFilesystem: (c) => c.deleteFilesystem('knowledge/workspace/icp.md'),
  proposeKbUpdate: (c) => c.proposeKbUpdate({ path: 'knowledge/workspace/icp.md', content_markdown: '# ICP' }),

  // User memory, governance policies, agent settings & deleted items
  listUserMemories: (c) => c.listUserMemories(),
  addUserMemory: (c) => c.addUserMemory({ content: 'Prefers concise summaries' }),
  deleteUserMemory: (c) => c.deleteUserMemory('mem_1'),
  getWorkspacePolicy: (c) => c.getWorkspacePolicy(),
  updateWorkspacePolicy: (c) => c.updateWorkspacePolicy({ require_approval: true }),
  getAgentSettings: (c) => c.getAgentSettings(),
  updateAgentSettings: (c) => c.updateAgentSettings({ default_tone: 'concise' }),
  listDeletedItems: (c) => c.listDeletedItems({ object_slug: 'deal', limit: 10 }),
  restoreDeletedRecord: (c) => c.restoreDeletedRecord('deal', 'rec_1'),

  // Capture policy & exclusions
  getCapturePolicy: (c) => c.getCapturePolicy('mb_1'),
  updateCapturePolicy: (c) => c.updateCapturePolicy({ mode: 'on_reply' }),
  listExcludedActivities: (c) => c.listExcludedActivities('quarantined'),
  restoreExcludedActivity: (c) => c.restoreExcludedActivity('exc_1'),

  // Outbound MCP connectors
  listMcpConnectors: (c) => c.listMcpConnectors(),
  saveMcpConnector: (c) => c.saveMcpConnector({ slug: 'kb', endpoint_url: 'https://kb.example.test' }),
  discoverMcpConnector: (c) => c.discoverMcpConnector('kb'),
  invokeMcpConnector: (c) => c.invokeMcpConnector('kb', { tool_name: 'search' }),
  deleteMcpConnector: (c) => c.deleteMcpConnector('kb'),

  // Validation rules, formula fields, meeting prep & playbook run actions
  listValidationRules: (c) => c.listValidationRules('deal'),
  saveValidationRule: (c) => c.saveValidationRule({ object_slug: 'deal', name: 'Rule' }),
  deleteValidationRule: (c) => c.deleteValidationRule('vr_1'),
  listFormulaFields: (c) => c.listFormulaFields('deal'),
  saveFormulaField: (c) => c.saveFormulaField({ object_slug: 'deal', slug: 'arr' }),
  deleteFormulaField: (c) => c.deleteFormulaField('ff_1'),
  listMeetingPreps: (c) => c.listMeetingPreps({ object_slug: 'deal', record_id: 'rec_1' }),
  generateMeetingPrep: (c) => c.generateMeetingPrep({ object_slug: 'deal', record_id: 'rec_1' }),
  correctMeetingPrep: (c) => c.correctMeetingPrep('prep_1', 'Use ARR not MRR'),
  releasePlaybookRun: (c) => c.releasePlaybookRun('run_1'),
  dismissPlaybookRun: (c) => c.dismissPlaybookRun('run_1'),
  retryPlaybookRun: (c) => c.retryPlaybookRun('run_1'),

  // Workspace sync, branding, GTM scoring, GTM GitOps & revenue motions
  getWorkspaceSyncReadiness: (c) => c.getWorkspaceSyncReadiness(),
  getPortalBranding: (c) => c.getPortalBranding(),
  updatePortalBranding: (c) => c.updatePortalBranding({ accent_color: '#111111' }),
  getGtmScoringPolicy: (c) => c.getGtmScoringPolicy(),
  updateGtmScoringPolicy: (c) => c.updateGtmScoringPolicy({ tier1_min_score: 75 }),
  exportGtmConfig: (c) => c.exportGtmConfig(),
  diffGtmConfig: (c) => c.diffGtmConfig({ schema: 'archway.crm.gtm.v1' }),
  applyGtmConfig: (c) => c.applyGtmConfig({ schema: 'archway.crm.gtm.v1' }),
  captureGtmLead: (c) => c.captureGtmLead({ origin_bucket: 'pricing_estimator' }),
  recordDealOutcome: (c) => c.recordDealOutcome('deal_1', { deal_outcome: 'won' }),
  getOriginBucketAnalytics: (c) => c.getOriginBucketAnalytics(),
  getRevivalRadar: (c) => c.getRevivalRadar(),
  queueRevivalProposals: (c) => c.queueRevivalProposals({ max_count: 3 }),
  generateEvidenceDrop: (c) => c.generateEvidenceDrop({ quarter: '2027-Q1' }),
  getAccountGtmJourney: (c) => c.getAccountGtmJourney('deal', 'deal_1'),
  promoteRecordMotionLane: (c) => c.promoteRecordMotionLane('deal', 'deal_1', { target_lane: 'HIGH' }),
  runGtmDreaming: (c) => c.runGtmDreaming({ apply: false }),
  getThreadingGaps: (c) => c.getThreadingGaps({ min_amount_cents: 100000 }),
  queueThreadingProposals: (c) => c.queueThreadingProposals({ max_count: 2 }),
  simulateGtmJourney: (c) => c.simulateGtmJourney({ company_name: 'Acme' }),
  runGtmCommandSweep: (c) => c.runGtmCommandSweep({ dry_run: true }),
  previewCadenceBatch: (c) => c.previewCadenceBatch({ sequence_slug: 'seq_1', person_ids: ['p1'] }),
  enrollCadenceBatch: (c) =>
    c.enrollCadenceBatch({
      sequence_slug: 'seq_1',
      person_ids: ['p1'],
      template_id: 't1',
      template_revision: 'r1',
    }),
  getRenewalRadar: (c) => c.getRenewalRadar(),
  queueRenewalProposals: (c) => c.queueRenewalProposals({ max_count: 3 }),
  generateExecutiveDigest: (c) => c.generateExecutiveDigest({ quarter: '2027-Q1' }),
  createAbmRoom: (c) => c.createAbmRoom({ company_id: 'co_1', headline: 'Welcome Acme' }),

  // MCP JSON-RPC
  mcp: (c) => c.mcp('tools/list'),
  callTool: (c) => c.callTool('crm_get_today_briefing', {}),

  // v2.4 methods
  askV2: (c) => c.askV2({ question: 'Pipeline summary' }),
  listAskThreads: (c) => c.listAskThreads({ limit: 10 }),
  getAskThread: (c) => c.getAskThread('thr_1'),
  deleteAskThread: (c) => c.deleteAskThread('thr_1'),
  applySchemaField: (c) => c.applySchemaField({ object_slug: 'deal', field_slug: 'tier' }),
  listBackfillJobs: (c) => c.listBackfillJobs({ limit: 10 }),
  runFieldBackfill: (c) => c.runFieldBackfill({ object_slug: 'deal', field_slug: 'tier', prompt: 'Extract tier' }),
  applyFieldBackfill: (c) => c.applyFieldBackfill('job_1', { min_confidence: 0.8 }),
  getEmbeddingStats: (c) => c.getEmbeddingStats(),
  reindexEmbeddings: (c) => c.reindexEmbeddings({ limit: 10 }),
  searchSemantic: (c) => c.searchSemantic({ query: 'enterprise security' }),
  getSlackConfig: (c) => c.getSlackConfig(),
  upsertSlackConfig: (c) => c.upsertSlackConfig({ workspace_name: 'Archway', enabled: true }),
  deleteSlackConfig: (c) => c.deleteSlackConfig(),
  sendSlackNotification: (c) => c.sendSlackNotification({ headline: 'Alert', body_markdown: 'Deal won' }),
  sendMeetingPrepToSlack: (c) => c.sendMeetingPrepToSlack('prep_1'),
  getEnrichmentPolicy: (c) => c.getEnrichmentPolicy(),
  updateEnrichmentPolicy: (c) => c.updateEnrichmentPolicy({ auto_enrich_on_create: true }),
  enrichBatch: (c) => c.enrichBatch('company', { record_ids: ['co_1'] }),
  listRelationships: (c) => c.listRelationships({ object_slug: 'company', limit: 10 }),
  getRelationshipScore: (c) => c.getRelationshipScore('company', 'co_1'),
  recomputeRelationships: (c) => c.recomputeRelationships(),
  updateViewColumns: (c) => c.updateViewColumns('open_deals', { columns: [{ key: 'title', visible: true }] }),
  getRecordLayout: (c) => c.getRecordLayout('deal'),
  updateRecordLayout: (c) =>
    c.updateRecordLayout('deal', { sections: [{ id: 'summary', label: 'Summary', order: 0 }] }),
  listDashboards: (c) => c.listDashboards(),
  upsertDashboard: (c) => c.upsertDashboard({ slug: 'exec', name: 'Exec' }),
  deleteDashboard: (c) => c.deleteDashboard('exec'),
  sendDashboardDigest: (c) => c.sendDashboardDigest('exec'),
  updateMailboxLimits: (c) => c.updateMailboxLimits('mb_1', { daily_send_limit: 50 }),
  getMailboxQuota: (c) => c.getMailboxQuota('mb_1'),
  getEmailTrackingStats: (c) => c.getEmailTrackingStats({ template_slug: 'intro' }),
  clipUpsert: (c) => c.clipUpsert({ source_url: 'https://acme.test', company: { name: 'Acme' } }),
  listConnectorCatalog: (c) => c.listConnectorCatalog(),
  listTeams: (c) => c.listTeams(),
  upsertTeam: (c) => c.upsertTeam({ slug: 'west', name: 'West' }),
  deleteTeam: (c) => c.deleteTeam('west'),
  listTerritories: (c) => c.listTerritories({ object_slug: 'company' }),
  upsertTerritory: (c) => c.upsertTerritory({ slug: 'na', name: 'North America' }),
  deleteTerritory: (c) => c.deleteTerritory('na'),
  evaluateTerritories: (c) => c.evaluateTerritories({ object_slug: 'company', record: { name: 'Acme' } }),
  listSsoProviders: (c) => c.listSsoProviders(),
  upsertSsoProvider: (c) =>
    c.upsertSsoProvider({
      slug: 'okta',
      protocol: 'oidc',
      display_name: 'Okta',
      issuer_url: 'https://okta.example.test',
      sso_url: 'https://okta.example.test/sso',
    }),
  deleteSsoProvider: (c) => c.deleteSsoProvider('okta'),
  listScimTokens: (c) => c.listScimTokens(),
  createScimToken: (c) => c.createScimToken({ label: 'Okta SCIM' }),
  revokeScimToken: (c) => c.revokeScimToken('tok_1'),
  listScimUsers: (c) => c.listScimUsers(),

  // v2.5 multi-pipeline methods
  listPipelines: (c) => c.listPipelines({ includeArchived: true }),
  getPipeline: (c) => c.getPipeline('new_business'),
  createPipeline: (c) =>
    c.createPipeline({
      slug: 'enterprise',
      name: 'Enterprise',
      stages: [{ slug: 'discovery', name: 'Discovery' }],
    }),
  updatePipeline: (c) => c.updatePipeline('enterprise', { name: 'Enterprise Sales' }),
  setDefaultPipeline: (c) => c.setDefaultPipeline('enterprise'),
  deletePipeline: (c) => c.deletePipeline('enterprise', { dry_run: true }),
  createPipelineStage: (c) => c.createPipelineStage('enterprise', { slug: 'proposal', name: 'Proposal' }),
  replacePipelineStages: (c) =>
    c.replacePipelineStages('enterprise', { stages: [{ slug: 'discovery', name: 'Discovery' }] }),
  updatePipelineStage: (c) => c.updatePipelineStage('enterprise', 'discovery', { name: 'Discovery Call' }),
  deletePipelineStage: (c) => c.deletePipelineStage('enterprise', 'discovery', { dry_run: true }),
  transferDealPipeline: (c) =>
    c.transferDealPipeline('deal_1', { pipeline_slug: 'enterprise', stage_slug: 'discovery' }),
  applyAskPipelineProposal: (c) =>
    c.applyAskPipelineProposal({ action: 'create_pipeline', pipeline_slug: 'partners' }),
};

describe('@archwayai/crm-sdk OpenAPI 3.1 route parity', () => {
  it('covers 100% of createCrmClient methods and verifies every HTTP (method, path) exists in OpenAPI 3.1', async () => {
    const spec = buildCrmOpenApiSpec(BASE_URL);
    const matchRoute = compileOpenApiMatcher(spec);

    const recorded = [];
    const client = createCrmClient({
      baseUrl: BASE_URL,
      token: 'tok_parity_test',
      orgId: 'org_parity',
      fetchImpl: async (url, init) => {
        const parsed = new URL(String(url));
        const method = (init?.method ?? 'GET').toUpperCase();
        recorded.push({ method, pathname: parsed.pathname, search: parsed.search });
        if (parsed.pathname === '/v1/llms.txt') {
          return new Response('# Archway CRM\n', { status: 200, headers: { 'content-type': 'text/plain' } });
        }
        if (parsed.pathname.endsWith('/download')) {
          return new Response(new Uint8Array([37, 80, 68, 70]), {
            status: 200,
            headers: {
              'content-type': 'application/pdf',
              'content-disposition': 'attachment; filename="test.pdf"',
            },
          });
        }
        return Response.json({ ok: true, rows: [], nextCursor: null });
      },
    });

    const liveMethods = Object.keys(client)
      .filter((k) => typeof client[k] === 'function')
      .sort();
    const mappedMethods = Object.keys(SDK_METHOD_CALLS).sort();

    assert.deepEqual(
      mappedMethods,
      liveMethods,
      'Every callable method on createCrmClient must be covered in SDK_METHOD_CALLS (no unmapped or stale entries)',
    );

    const unmatched = [];
    const verifiedTemplates = new Set();

    for (const methodName of liveMethods) {
      const beforeCount = recorded.length;
      await SDK_METHOD_CALLS[methodName](client);
      const emitted = recorded.slice(beforeCount);
      assert.ok(emitted.length >= 1, `SDK method ${methodName} did not emit an HTTP request`);
      for (const req of emitted) {
        const matchedTemplate = matchRoute(req.method, req.pathname);
        if (!matchedTemplate) {
          unmatched.push(`${methodName}: ${req.method} ${req.pathname}`);
        } else {
          verifiedTemplates.add(`${req.method} ${matchedTemplate}`);
        }
      }
    }

    assert.deepEqual(
      unmatched,
      [],
      `Found SDK endpoints not present in OpenAPI 3.1 spec:\n${unmatched.join('\n')}`,
    );
    assert.equal(liveMethods.length, 205);
    assert.ok(verifiedTemplates.size >= 195, `Expected >=195 unique OpenAPI operations covered, got ${verifiedTemplates.size}`);
  });
});
