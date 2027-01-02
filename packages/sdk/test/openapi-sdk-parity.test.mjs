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

  // Wave 11-12 methods
  getPipelineStageDeals: (c) =>
    c.getPipelineStageDeals('new_business', 'discovery', { limit: 25, sort: 'amount_desc' }),
  listRecordMerges: (c) => c.listRecordMerges({ object_slug: 'company', status: 'applied', limit: 20 }),
  undoRecordMerge: (c) => c.undoRecordMerge('merge_1', { reason: 'incorrect match', force: false }),
  listLists: (c) => c.listLists(),
  getList: (c) => c.getList('vip_accounts'),
  updateListAttributes: (c) =>
    c.updateListAttributes('vip_accounts', {
      name: 'VIP Accounts',
      attributes_schema: [{ slug: 'tier', label: 'Tier', type: 'text' }],
    }),
  listListEntries: (c) => c.listListEntries('vip_accounts', { sort_by: 'score', sort_dir: 'desc' }),
  upsertListEntry: (c) => c.upsertListEntry('vip_accounts', { record_id: 'co_1', entry_values: { tier: 'gold' } }),
  patchListEntryValues: (c) =>
    c.patchListEntryValues('vip_accounts', 'co_1', { entry_values: { tier: 'platinum' }, mode: 'merge' }),
  deleteListEntry: (c) => c.deleteListEntry('vip_accounts', 'co_1'),
  listMigrationJobs: (c) => c.listMigrationJobs({ status: 'completed', limit: 10 }),
  createMigrationJob: (c) => c.createMigrationJob({ source: 'hubspot', options: { default_pipeline_slug: 'sales' } }),
  getMigrationJob: (c) => c.getMigrationJob('job_1'),
  uploadMigrationChunk: (c) =>
    c.uploadMigrationChunk('job_1', {
      entity_type: 'company',
      chunk_index: 0,
      file_sha256: 'a'.repeat(64),
      row_start: 1,
      row_count: 1,
      payload_csv: 'name,domain\nAcme,acme.test\n',
    }),
  planMigrationJob: (c) => c.planMigrationJob('job_1', { preserve_custom_schema: true }),
  commitMigrationJob: (c) =>
    c.commitMigrationJob('job_1', { chunk_limit: 50, expected_plan_sha256: 'b'.repeat(64) }),
  getMigrationReconciliation: (c) => c.getMigrationReconciliation('job_1', { format: 'json' }),
  rollbackMigrationJob: (c) => c.rollbackMigrationJob('job_1', { dry_run: true, reason: 'revert' }),
  purgeMigrationStagedPayloads: (c) => c.purgeMigrationStagedPayloads('job_1'),
  getSaasMetrics: (c) =>
    c.getSaasMetrics({ start_date: '2026-01-01', end_date: '2026-12-31', cohort_grain: 'quarter', currency: 'USD' }),
  listSubscriptions: (c) => c.listSubscriptions({ status: 'active', currency: 'USD', limit: 20 }),
  createSubscription: (c) =>
    c.createSubscription({
      company_id: 'co_1',
      plan_name: 'Enterprise Annual',
      currency: 'USD',
      billing_interval: 'annual',
      current_arr_cents: 1200000,
      current_mrr_cents: 100000,
      started_on: '2026-01-01',
      current_term_start: '2026-01-01',
      current_term_end: '2026-12-31',
    }),
  getSubscription: (c) => c.getSubscription('sub_1'),
  createSubscriptionRevision: (c) =>
    c.createSubscriptionRevision('sub_1', {
      event_type: 'expansion',
      effective_from: '2026-06-01',
      currency: 'USD',
      new_arr_cents: 1800000,
      new_mrr_cents: 150000,
    }),
  verifyMailboxReplyRouting: (c) => c.verifyMailboxReplyRouting('mb_1', { ttl_minutes: 15 }),
  getMailboxReplyRoutingStatus: (c) => c.getMailboxReplyRoutingStatus('mb_1'),
  startMailboxBackfill: (c) => c.startMailboxBackfill('mb_1', { window_days: 90, max_messages: 500 }),
  getMailboxBackfillStatus: (c) => c.getMailboxBackfillStatus('mb_1'),
  pauseMailboxBackfill: (c) => c.pauseMailboxBackfill('mb_1', 'bf_1'),
  resumeMailboxBackfill: (c) => c.resumeMailboxBackfill('mb_1', 'bf_1'),
  cancelMailboxBackfill: (c) => c.cancelMailboxBackfill('mb_1', 'bf_1'),

  // Extended core platform methods
  getAuthMe: (c) => c.getAuthMe(),
  listStandaloneUsers: (c) => c.listStandaloneUsers(),
  createStandaloneUser: (c) => c.createStandaloneUser({ email: 'rep@acme.test', name: 'Rep', role: 'rep' }),
  listPendingWarrants: (c) => c.listPendingWarrants({ status: 'pending', limit: 20 }),
  getWarrant: (c) => c.getWarrant('act_1'),
  approveWarrant: (c) => c.approveWarrant('act_1'),
  rejectWarrant: (c) => c.rejectWarrant('act_1', { reason: 'not ready' }),
  getConfig: (c) => c.getConfig(),
  putConfig: (c) => c.putConfig({ dryRun: true, pack: {} }),
  getTodayBriefing: (c) => c.getTodayBriefing(),
  getMetadata: (c) => c.getMetadata(),
  getPipelineBoard: (c) => c.getPipelineBoard({ stage_limit: 25, sort: 'amount_desc' }),
  getPipelineBoardBySlug: (c) => c.getPipelineBoardBySlug('new_business', { stage_limit: 25 }),
  requestDealStageApproval: (c) => c.requestDealStageApproval('deal_1', { target_stage_slug: 'closed_won' }),
  upsertRecord: (c) => c.upsertRecord('company', 'domain', 'acme.test', { name: 'Acme' }),
  batchUpsertRecords: (c) => c.batchUpsertRecords('company', { unique_field: 'domain', records: [{ name: 'Acme' }] }),
  getRecordHistory: (c) => c.getRecordHistory('deal', 'deal_1', { field: 'stage_slug' }),
  composeRecordEmail: (c) =>
    c.composeRecordEmail('deal', 'deal_1', { to: 'buyer@acme.test', subject: 'Hi', text: 'Follow up' }),
  listRecordDocuments: (c) => c.listRecordDocuments('deal', 'deal_1'),
  attachRecordDocument: (c) =>
    c.attachRecordDocument('deal', 'deal_1', { title: 'MSA', doc_kind: 'msa', storage_ref: 's3://doc' }),
  enrichRecord: (c) => c.enrichRecord('company', 'co_1', { domain: 'acme.test', apply_fields: false }),
  executeComposite: (c) => c.executeComposite({ operations: [] }),
  createRecordLink: (c) =>
    c.createRecordLink({ from_object: 'person', from_id: 'p1', to_object: 'deal', to_id: 'd1', role: 'champion' }),
  deleteRecordLink: (c) => c.deleteRecordLink('lnk_1'),
  createActivity: (c) => c.createActivity({ object_slug: 'deal', record_id: 'deal_1', kind: 'note', summary: 'Called' }),
  createTask: (c) => c.createTask({ title: 'Follow up', object_slug: 'deal', record_id: 'deal_1' }),
  updateTask: (c) => c.updateTask('task_1', { status: 'done' }),
  runBulkJob: (c) => c.runBulkJob({ object_slug: 'deal', operations: [] }),
  importCsv: (c) => c.importCsv({ object_slug: 'company', csv_text: 'name\nAcme\n', dry_run: true }),
  importCsvChunked: (c) =>
    c.importCsvChunked({ object_slug: 'company', chunk_index: 0, csv_text: 'name\nAcme\n', file_sha256: 'b'.repeat(64) }),
  listCsvImportManifests: (c) => c.listCsvImportManifests({ object_slug: 'company', limit: 10 }),
  rollbackCsvImportManifest: (c) => c.rollbackCsvImportManifest('man_1', { dry_run: true }),
  importMigrate: (c) => c.importMigrate({ source: 'hubspot', dry_run: true }),
  routeInboundLead: (c) => c.routeInboundLead({ email: 'lead@acme.test', company_name: 'Acme' }),
  createQuote: (c) => c.createQuote('deal_1', { title: 'Quote v1', currency: 'USD', line_items: [] }),
  decideQuote: (c) => c.decideQuote('quote_1', { decision: 'approve' }),
  issueQuote: (c) => c.issueQuote('quote_1', { recipient_email: 'buyer@acme.test' }),
  listQuoteSigners: (c) => c.listQuoteSigners('quote_1'),
  updateDealMilestone: (c) => c.updateDealMilestone('deal_1', 'ms_1', { status: 'completed' }),
  listProducts: (c) => c.listProducts(),
  createProduct: (c) => c.createProduct({ sku: 'PLAT-ANNUAL', name: 'Platform Annual', unit_price_cents: 100000 }),
  listPriceBooks: (c) => c.listPriceBooks(),
  createPriceBook: (c) => c.createPriceBook({ slug: 'std', name: 'Standard', currency: 'USD' }),
  previewQuotePrice: (c) => c.previewQuotePrice({ items: [{ sku: 'PLAT-ANNUAL', quantity: 1 }] }),
  listFxRates: (c) => c.listFxRates(),
  upsertFxRate: (c) => c.upsertFxRate({ from_currency: 'EUR', to_currency: 'USD', rate_micros: 1100000 }),
  upsertForecastQuota: (c) => c.upsertForecastQuota({ quarter: '2027-Q1', target_cents: 50000000 }),
  recordDealAttribution: (c) => c.recordDealAttribution('deal_1', { channel: 'organic', campaign: 'launch' }),
  getWebFunnelAnalytics: (c) => c.getWebFunnelAnalytics(),
  capturePipelineSnapshot: (c) => c.capturePipelineSnapshot({ snapshot_date: '2027-01-01' }),
  getPipelineWaterfall: (c) => c.getPipelineWaterfall({ from_date: '2026-12-01', to_date: '2027-01-01' }),
  reorderReportWidgets: (c) => c.reorderReportWidgets({ widget_slugs: ['w1'] }),
  previewDashboardDigest: (c) => c.previewDashboardDigest('exec'),
  listMailboxes: (c) => c.listMailboxes(),
  createMailbox: (c) => c.createMailbox({ provider: 'bcc', email_address: 'rep@acme.test' }),
  connectImapMailbox: (c) => c.connectImapMailbox({ email_address: 'rep@acme.test', imap_host: 'imap.acme.test' }),
  syncMailbox: (c) => c.syncMailbox('mb_1'),
  sendMailboxEmail: (c) => c.sendMailboxEmail('mb_1', { to: 'buyer@acme.test', subject: 'Hi', text: 'Hello' }),
  listCalendars: (c) => c.listCalendars(),
  upsertCalendar: (c) => c.upsertCalendar({ provider: 'google', timezone: 'UTC' }),
  listCadences: (c) => c.listCadences(),
  enrollCadence: (c) => c.enrollCadence({ sequence_slug: 'seq_1', person_id: 'p1' }),
  advanceCadence: (c) => c.advanceCadence('cad_1'),
  listStarterPacks: (c) => c.listStarterPacks(),
  applyStarterPack: (c) => c.applyStarterPack('b2b_saas'),
  listPortalTokens: (c) => c.listPortalTokens({ kind: 'lead_form' }),
  revokePortalToken: (c) => c.revokePortalToken('pt_1'),
  compileNlFilter: (c) => c.compileNlFilter({ object_slug: 'deal', query: 'open deals over 50k' }),
  listMemories: (c) => c.listMemories({ object_slug: 'deal', record_id: 'deal_1', limit: 10 }),
  createMemory: (c) =>
    c.createMemory({ object_slug: 'deal', record_id: 'deal_1', category: 'objection', summary: 'Needs SOC2' }),
  searchApolloProspects: (c) => c.searchApolloProspects({ q_organization_domains: ['acme.test'] }),
  enrichApolloProspects: (c) => c.enrichApolloProspects({ confirm_credits: false, people: [] }),
  listWebhooks: (c) => c.listWebhooks(),
  createWebhook: (c) => c.createWebhook({ url: 'https://hooks.acme.test/crm', events: ['crm_deal_won'] }),
  updateWebhook: (c) => c.updateWebhook('wh_1', { enabled: false }),
  deleteWebhook: (c) => c.deleteWebhook('wh_1'),
  listWebhookDeliveries: (c) => c.listWebhookDeliveries({ status: 'failed', limit: 10 }),
  replayWebhookDelivery: (c) => c.replayWebhookDelivery('del_1'),
  testWebhook: (c) => c.testWebhook('wh_1'),
  listSlackDeliveries: (c) => c.listSlackDeliveries({ limit: 10 }),
  listWorkerSpecs: (c) => c.listWorkerSpecs(),
  runRottingSweep: (c) => c.runRottingSweep({ dry_run: true }),
  getDeliveryHealth: (c) => c.getDeliveryHealth({ limit: 20 }),
  resolveCadenceDispatch: (c) => c.resolveCadenceDispatch('cad_1', 0, { action: 'release' }),
  retryBuyerOutboxItem: (c) => c.retryBuyerOutboxItem('eff_1'),
  confirmBuyerOutboxSent: (c) => c.confirmBuyerOutboxSent('eff_1', { provider_message_id: 'msg_1' }),
  confirmQuoteDeliverySent: (c) => c.confirmQuoteDeliverySent('quote_1', { provider_message_id: 'msg_2' }),
  releaseQuoteDeliveryForRetry: (c) => c.releaseQuoteDeliveryForRetry('quote_1', { reason: 'not sent' }),
  confirmOutboundMailDeliverySent: (c) =>
    c.confirmOutboundMailDeliverySent('compose:idem_1', { provider_message_id: 'ses_1', reason: 'verified in SES' }),
  releaseOutboundMailDeliveryForRetry: (c) =>
    c.releaseOutboundMailDeliveryForRetry('compose:idem_1', { reason: 'verified not sent in SES' }),
  listAgentPrincipals: (c) => c.listAgentPrincipals(),
  createAgentPrincipal: (c) => c.createAgentPrincipal({ slug: 'scout', display_name: 'Scout', allowed_tools: [] }),
  updateAgentPrincipal: (c) => c.updateAgentPrincipal('ag_1', { autonomy_rung: 'human_approved' }),
  triggerAgentKillSwitch: (c) => c.triggerAgentKillSwitch({ reason: 'audit' }),
  classifyReply: (c) => c.classifyReply({ from_email: 'buyer@acme.test', subject: 'Re: Quote', body_text: 'Yes' }),
  ingestTranscript: (c) => c.ingestTranscript({ deal_id: 'deal_1', transcript_text: 'We like the annual plan' }),
  getAgentBrief: (c) => c.getAgentBrief('deal', 'deal_1'),
  inferMagicFields: (c) => c.inferMagicFields('deal', 'deal_1'),
  listAgentProposals: (c) => c.listAgentProposals({ status: 'pending', limit: 20 }),
  decideAgentProposal: (c) => c.decideAgentProposal('prop_1', { decision: 'approve' }),
  runAgentEvalSuite: (c) => c.runAgentEvalSuite({ mode: 'deterministic' }),
  getBackfillJob: (c) => c.getBackfillJob('job_1'),
  renameFilesystemPath: (c) => c.renameFilesystemPath('knowledge/workspace/icp.md', { new_path: 'knowledge/workspace/icp-v2.md' }),
  listPlaybooks: (c) => c.listPlaybooks({ limit: 20 }),
  getAdminQuotas: (c) => c.getAdminQuotas(),
  updateAdminQuotas: (c) => c.updateAdminQuotas({ max_requests_per_minute: 600 }),
};

/**
 * Documented, justified allowlist of OpenAPI 3.1 `/v1/*` routes intentionally excluded from the
 * authenticated CRM SDK client surface. Every entry MUST remain non-empty with an explicit reason.
 * Adding any new authenticated `/v1/*` route without a matching TS + Python SDK method fails CI.
 */
export const NON_SDK_ROUTE_ALLOWLIST = {
  // Unauthenticated public buyer portal, form, estimator, tracker, booking, unsubscribe & webhook routes
  'GET /v1/public/unsubscribe/{token}': 'Public unauthenticated email unsubscribe landing route',
  'POST /v1/public/unsubscribe/{token}': 'Public RFC 8058 one-click unsubscribe callback',
  'GET /v1/public/track/open/{token}': 'Public HMAC-signed 1x1 open-tracking pixel',
  'GET /v1/public/track/click/{token}': 'Public HMAC-signed link click redirect',
  'GET /v1/public/forms/{token}': 'Public unauthenticated website lead form config',
  'POST /v1/public/forms/{token}/submit': 'Public unauthenticated website lead form submission',
  'GET /v1/public/tracker/{token}/archway.js': 'Public browser tracking script asset',
  'POST /v1/public/tracker/{token}/events': 'Public browser intent event ingestion',
  'GET /v1/public/estimator/{token}': 'Public interactive pricing estimator config',
  'POST /v1/public/estimator/{token}/submit': 'Public interactive pricing estimator submission',
  'GET /v1/public/bookings/{token}': 'Public booking portal metadata',
  'POST /v1/public/bookings/{token}': 'Public booking slot reservation',
  'GET /v1/public/bookings/{token}/slots': 'Public booking free-busy slot lookup',
  'GET /v1/public/quotes/{token}': 'Public Buyer Quote Room read payload',
  'GET /v1/public/quotes/{token}/pdf': 'Public Buyer Quote Room PDF download',
  'POST /v1/public/quotes/{token}/accept': 'Public Buyer Quote Room e-signature acceptance',
  'POST /v1/public/quotes/{token}/checkout': 'Public Buyer Quote Room settlement intent',
  'POST /v1/public/quotes/{token}/documents': 'Public Buyer Quote Room buyer document upload',
  'GET /v1/public/quotes/{token}/documents/{docId}/download': 'Public Buyer Quote Room document download',
  'POST /v1/public/quotes/{token}/comments': 'Public Buyer Quote Room comment submission',
  'POST /v1/public/quotes/{token}/milestones/{milestoneId}': 'Public Buyer Quote Room milestone toggle',
  'POST /v1/public/slack/interactions/{orgId}': 'Inbound HMAC-verified Slack interactive callback',
  'POST /v1/public/webhooks/transcripts/{orgId}/{provider}': 'Inbound HMAC-verified public transcript webhook',

  // Inbound third-party webhooks & OAuth browser redirect callback
  'POST /v1/commerce/payments/webhook': 'Inbound HMAC-verified Commerce/Stripe settlement webhook',
  'POST /v1/mail/inbound/bcc': 'Inbound Cloudflare Email Routing bcc+ webhook',
  'POST /v1/mail/inbound/reply': 'Inbound Cloudflare Email Routing reply+ webhook',
  'POST /v1/mail/webhooks/resend': 'Inbound Svix-signed Resend delivery webhook',
  'GET /v1/oauth/{provider}/callback': 'Browser OAuth 2.0 PKCE redirect callback',

  // Interactive HTML docs, full markdown dump & raw SSE streams
  'GET /v1/docs': 'Interactive HTML OpenAPI explorer UI',
  'GET /v1/llms-full.txt': 'Full plain-text LLM specification bundle (agent discovery alias)',
  'GET /v1/events/stream': 'Raw Server-Sent Events (SSE) persistent stream',
  'POST /v1/agent/ask/stream': 'Raw Server-Sent Events (SSE) Ask streaming endpoint',

  // Unauthenticated standalone browser login/setup flow
  'GET /v1/auth/standalone/status': 'Pre-login standalone setup status check',
  'POST /v1/auth/standalone/setup': 'Initial standalone browser admin bootstrap',
  'POST /v1/auth/standalone/login': 'Standalone browser email/password login',

  // First-party Next.js 1-RTT UI page bootstrap bundles
  'GET /v1/shell': 'First-party Next.js navigation shell badge bundle',
  'GET /v1/ask/bootstrap': 'First-party Next.js /ask 1-RTT page bootstrap',
  'GET /v1/governance/bootstrap': 'First-party Next.js /governance 1-RTT page bootstrap',
  'GET /v1/inbox/bootstrap': 'First-party Next.js /inbox 1-RTT page bootstrap',
  'GET /v1/catalog/bootstrap': 'First-party Next.js /catalog 1-RTT page bootstrap',
  'GET /v1/reports/bootstrap': 'First-party Next.js /reports 1-RTT page bootstrap',

  // RFC 7644 SCIM 2.0 IdP protocol endpoints (invoked by Okta/Entra, not CRM SDKs)
  'POST /v1/scim/v2/Users': 'SCIM 2.0 IdP user provisioning protocol endpoint',
  'PATCH /v1/scim/v2/Users/{id}': 'SCIM 2.0 IdP PatchOp protocol endpoint',
  'DELETE /v1/scim/v2/Users/{id}': 'SCIM 2.0 IdP deprovisioning protocol endpoint',
  'GET /v1/scim/v2/Groups': 'SCIM 2.0 IdP groups protocol endpoint',

  // Archway Estate & Flows internal service-to-service ingestion / catalog hooks
  'GET /v1/extensions/manifest': 'Archway Flows internal extension manifest',
  'GET /v1/extensions/templates': 'Archway Flows internal workflow template catalog',
  'POST /v1/estate/commerce/order': 'Archway Estate Commerce service-to-service ingestion hook',
  'POST /v1/estate/subscriptions/renewal': 'Archway Estate Subscriptions service-to-service ingestion hook',
  'POST /v1/estate/helpdesk/ticket': 'Archway Estate Helpdesk service-to-service ingestion hook',
  'POST /v1/cdp/cohort-sync': 'Archway Connections CDP service-to-service cohort sync hook',

  // Streaming raw flat-file exports & internal tracking ingestion
  'POST /v1/objects/{slug}/export.csv': 'Streaming RFC 4180 CSV file export download',
  'GET /v1/analytics/snapshots/export.ndjson': 'Streaming NDJSON pipeline snapshot export',
  'GET /v1/audit/export.jsonl': 'Streaming JSONL audit log export',
  'POST /v1/email-tracking/events': 'Internal email open/click tracking collector hook',

  // Exact REST aliases already covered by canonical SDK methods
  'GET /v1/objects/{slug}/records/{id}/context': 'Alias of GET /v1/objects/{slug}/records/{id}/360 (covered by getRecord360)',
  'DELETE /v1/agents/leases/{objectSlug}/{recordId}': 'Alias of POST /v1/agents/leases/release (covered by releaseLease)',
  'GET /v1/config/export': 'Estate alias of GET /v1/config (covered by getConfig)',
  'POST /v1/config/plan': 'Estate alias of PUT /v1/config?dryRun=true (covered by putConfig)',
  'POST /v1/config/apply': 'Estate alias of PUT /v1/config (covered by putConfig)',
  'POST /v1/cadences/enroll-reviewed': 'Alias of POST /v1/cadences/enroll-batch (covered by enrollCadenceBatch)',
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
    assert.equal(liveMethods.length, 342);

    // Bidirectional parity: every OpenAPI 3.1 /v1/* operation must be covered by an SDK method
    // OR explicitly justified in NON_SDK_ROUTE_ALLOWLIST.
    const allV1Ops = new Set();
    for (const [routePath, methods] of Object.entries(spec.paths ?? {})) {
      if (!routePath.startsWith('/v1/')) continue;
      for (const method of Object.keys(methods ?? {})) {
        const upper = method.toUpperCase();
        if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(upper)) continue;
        allV1Ops.add(`${upper} ${routePath}`);
      }
    }

    const uncoveredV1Ops = [...allV1Ops]
      .filter((op) => !verifiedTemplates.has(op) && !(op in NON_SDK_ROUTE_ALLOWLIST))
      .sort();
    assert.deepEqual(
      uncoveredV1Ops,
      [],
      `Found OpenAPI /v1/* operations missing from @archwayai/crm-sdk (add typed TS + Python SDK methods or justify in NON_SDK_ROUTE_ALLOWLIST):\n${uncoveredV1Ops.join('\n')}`,
    );

    const staleAllowlist = Object.keys(NON_SDK_ROUTE_ALLOWLIST)
      .filter((op) => !allV1Ops.has(op))
      .sort();
    assert.deepEqual(
      staleAllowlist,
      [],
      `Found stale NON_SDK_ROUTE_ALLOWLIST entries not in OpenAPI 3.1:\n${staleAllowlist.join('\n')}`,
    );

    const redundantAllowlist = Object.keys(NON_SDK_ROUTE_ALLOWLIST)
      .filter((op) => verifiedTemplates.has(op))
      .sort();
    assert.deepEqual(
      redundantAllowlist,
      [],
      `Found NON_SDK_ROUTE_ALLOWLIST entries already covered by SDK methods (remove from allowlist):\n${redundantAllowlist.join('\n')}`,
    );

    for (const [op, reason] of Object.entries(NON_SDK_ROUTE_ALLOWLIST)) {
      assert.ok(typeof reason === 'string' && reason.trim().length >= 10, `Allowlist entry ${op} needs a clear justification`);
    }

    assert.equal(
      verifiedTemplates.size + Object.keys(NON_SDK_ROUTE_ALLOWLIST).length - 1, // -1 for GET /healthz (non-/v1)
      allV1Ops.size,
      'Covered /v1/* operations + NON_SDK_ROUTE_ALLOWLIST must partition 100% of OpenAPI /v1/* operations',
    );
  });

  it('supports CSV reconciliation text download via getMigrationReconciliation({ format: "csv" })', async () => {
    const csvSample = 'entity_type,row_number,reason\ncompany,4,ambiguous_domain\n';
    const client = createCrmClient({
      baseUrl: BASE_URL,
      token: 'tok_parity_test',
      fetchImpl: async (url) => {
        const parsed = new URL(String(url));
        assert.equal(parsed.pathname, '/v1/migrations/jobs/job_1/reconciliation');
        assert.equal(parsed.searchParams.get('format'), 'csv');
        return new Response(csvSample, { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8' } });
      },
    });
    const out = await client.getMigrationReconciliation('job_1', { format: 'csv' });
    assert.equal(out, csvSample);
  });
});
