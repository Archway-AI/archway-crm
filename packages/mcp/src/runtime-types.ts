import type { enrollCadenceRequestSchema } from '@archwayai/crm-contracts';
import type {
  ActorContext,
  CrmPhase2Repository,
  CrmRepository,
  HybridSearchObjectSlug,
  SimulationInput,
} from '@archwayai/crm-db';
import type { TransactionalMailTransport } from '@archwayai/crm-mail';
import type { ActionLedgerPort } from './ledger.js';
import type { McpToolDefinition } from './schema.js';
import type { CrmMcpWave12Runtime } from './tools/wave12-tools.js';
import type { CrmMcpV24Runtime } from './v24-tools.js';
import type { V25PipelineToolRuntime } from './v25-pipeline-tools.js';

export type { McpToolDefinition };

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
}

export interface McpPromptDefinition {
  name: string;
  description: string;
  arguments?: Array<{ name: string; description: string; required?: boolean }>;
}

export interface CrmMcpRuntime
  extends CrmMcpV24Runtime,
    V25PipelineToolRuntime,
    CrmMcpWave12Runtime {
  repo: CrmRepository;
  phase2?: CrmPhase2Repository;
  mail: TransactionalMailTransport;
  mailFrom: string;
  replyToDomain?: string | null;
  allowArchwayHostedReplyDomain?: boolean;
  replySigningSecret: string;
  portalSigningSecret?: string;
  portalsBaseUrl?: string;
  publicBaseUrl?: string;
  ensureQuoteRoomLinks?: (
    ctx: ActorContext,
    quote: Record<string, unknown>,
  ) => Promise<{ buyerRoomUrl: string; pdfUrl: string; token: string; reused: boolean }>;
  ledger?: ActionLedgerPort;
  assembleBrief?: (ctx: ActorContext, objectSlug: string, recordId: string) => Promise<unknown>;
  hybridSearch?: (
    ctx: ActorContext,
    input: { query: string; objectSlugs?: HybridSearchObjectSlug[]; limit?: number },
  ) => Promise<unknown>;
  simulateAction?: (ctx: ActorContext, input: SimulationInput) => Promise<unknown>;
  classifyReplyIntent?: (
    ctx: ActorContext,
    input: {
      fromEmail: string;
      subject: string;
      bodyText: string;
      dealId?: string;
      personId?: string;
      threadId?: string;
      externalMessageId?: string;
    },
  ) => Promise<unknown>;
  getForecast?: (ctx: ActorContext, opts?: { quarter?: string; currency?: string }) => Promise<unknown>;
  listMemories?: (
    ctx: ActorContext,
    opts?: { objectSlug?: string; recordId?: string; category?: string },
  ) => Promise<unknown>;
  addMemory?: (
    ctx: ActorContext,
    input: {
      object_slug: string;
      record_id: string;
      category: 'objection' | 'concession' | 'competitor' | 'commitment' | 'stakeholder_preference' | 'enrichment';
      summary: string;
      details: Record<string, unknown>;
      confidence_bps: number;
    },
  ) => Promise<unknown>;
  enrichRecord?: (
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
    input: { domain?: string; email?: string; apply_fields: boolean; overwrite?: boolean },
  ) => Promise<unknown>;
  listAgentPrincipals?: (ctx: ActorContext) => Promise<unknown>;
  priceQuotePreview?: (
    ctx: ActorContext,
    input: {
      price_book_slug?: string;
      target_currency?: string;
      items: Array<{ sku: string; quantity: number; extra_discount_bps?: number }>;
    },
  ) => Promise<unknown>;
  listPlaybooks?: (ctx: ActorContext, limit?: number) => Promise<unknown>;
  queueProposal?: (
    ctx: ActorContext,
    input: {
      kind:
        | 'reply_response'
        | 'quote_revision'
        | 'stage_move'
        | 'buying_committee_add'
        | 'opt_out_compliance'
        | 'portal_link_send'
        | 'cadence_send';
      intent: string;
      confidenceBps: number;
      risk: 'low' | 'standard' | 'high';
      objectSlug: string;
      recordId: string;
      dealId?: string;
      personId?: string;
      headline: string;
      rationale: string;
      draftReplySubject?: string;
      draftReplyText?: string;
      payload: Record<string, unknown>;
    },
  ) => Promise<Record<string, unknown>>;
  claimLease?: (
    ctx: ActorContext,
    input: { object_slug: string; record_id: string; purpose: string; ttl_seconds?: number; holder_agent_slug?: string },
  ) => Promise<unknown>;
  releaseLease?: (
    ctx: ActorContext,
    input: { object_slug: string; record_id: string; lease_token?: string },
  ) => Promise<{ released: boolean; object_slug: string; record_id: string }>;
  logAgentRun?: (
    ctx: ActorContext,
    input: {
      run_kind: 'tool_call' | 'workflow' | 'handoff' | 'proposal' | 'eval';
      status?: 'running' | 'completed' | 'handoff' | 'blocked' | 'failed';
      object_slug?: string | null;
      record_id?: string | null;
      handoff_to_agent?: string | null;
      summary: string;
      input?: Record<string, unknown>;
      output?: Record<string, unknown>;
      duration_ms?: number | null;
    },
  ) => Promise<{ id?: string }>;
  listAgentRuns?: (
    ctx: ActorContext,
    opts?: { agentSlug?: string; handoffToAgent?: string; objectSlug?: string; recordId?: string; limit?: number },
  ) => Promise<unknown>;
  enrollCadence?: (
    ctx: ActorContext,
    input: ReturnType<(typeof enrollCadenceRequestSchema)['parse']> & {
      origin_actor_type?: 'human' | 'agent' | 'system';
    },
  ) => Promise<unknown>;
  listDealDocuments?: (ctx: ActorContext, objectSlug: string, recordId: string) => Promise<unknown>;
  createDealDocument?: (
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
    input: {
      title: string;
      doc_kind: 'w9' | 'msa' | 'soc2' | 'proposal_pdf' | 'order_form' | 'other';
      storage_ref: string;
      content_type: string;
      byte_size: number;
      share_with_buyer_portal: boolean;
    },
  ) => Promise<unknown>;
  getCatalogAndCalendars?: (ctx: ActorContext) => Promise<unknown>;
  getIntegrationsStatus?: (ctx: ActorContext) => Promise<unknown>;
  syncMailbox?: (ctx: ActorContext, mailboxId: string) => Promise<unknown>;
  listViews?: (ctx: ActorContext, objectSlug?: string) => Promise<unknown>;
  scanDuplicates?: (
    ctx: ActorContext,
    objectSlug: string,
    opts?: { minScoreBps?: number; limit?: number },
  ) => Promise<unknown>;
  listInboxThreads?: (ctx: ActorContext, opts?: { limit?: number }) => Promise<Array<{ latest_direction?: string }>>;
  listEmailTemplates?: (ctx: ActorContext, category?: string) => Promise<Array<Record<string, unknown>>>;
  upsertEmailTemplate?: (
    ctx: ActorContext,
    input: {
      slug: string;
      name: string;
      category: string;
      subject_template: string;
      body_template: string;
      variables: string[];
    },
  ) => Promise<Record<string, unknown>>;
  deleteEmailTemplate?: (ctx: ActorContext, slug: string) => Promise<{ slug: string; deleted: boolean }>;
  getRevenueReport?: (
    ctx: ActorContext,
    opts?: { quarter?: string; currency?: string },
  ) => Promise<Record<string, unknown>>;
  runCustomAnalytics?: (ctx: ActorContext, input: Record<string, unknown>) => Promise<unknown>;
  listRbacPolicies?: (ctx: ActorContext) => Promise<unknown>;
  listPlaybookRulesAndWidgets?: (ctx: ActorContext) => Promise<unknown>;
  getEstateSignals?: (ctx: ActorContext, objectSlug: string, recordId: string) => Promise<unknown>;
  manageDealRoom?: (ctx: ActorContext, input: Record<string, unknown>) => Promise<unknown>;
  runDealDeskAutopilot?: (ctx: ActorContext, input: Record<string, unknown>) => Promise<unknown>;
  ingestProviderTranscript?: (ctx: ActorContext, input: Record<string, unknown>) => Promise<unknown>;
  listNotifications?: (ctx: ActorContext, opts?: { unreadOnly?: boolean; limit?: number }) => Promise<unknown>;
  manageSequenceTemplates?: (ctx: ActorContext, input: Record<string, unknown>) => Promise<unknown>;
  getTranscriptWebhookConfig?: (ctx: ActorContext) => Promise<unknown>;
  manageCadenceRun?: (
    ctx: ActorContext,
    input: { cadence_run_id: string; action: 'pause' | 'resume' | 'cancel'; reason?: string },
  ) => Promise<unknown>;
  getWorkerStatus?: (ctx: ActorContext) => Promise<unknown>;
  askRevenueAgent?: (
    ctx: ActorContext,
    input: { question: string; route_context?: string; record_object_slug?: string; record_id?: string },
  ) => Promise<unknown>;
  listCaptureSuggestions?: (
    ctx: ActorContext,
    opts?: { status?: 'pending' | 'accepted' | 'dismissed' | 'all'; limit?: number },
  ) => Promise<unknown>;
  scanAutoCapture?: (
    ctx: ActorContext,
    opts?: { lookback_days?: number; limit?: number },
  ) => Promise<unknown>;
  resolveCaptureSuggestion?: (
    ctx: ActorContext,
    input: { action: 'accept' | 'dismiss' | 'accept_batch'; suggestion_id?: string; ids?: string[]; min_confidence?: number },
  ) => Promise<unknown>;
  updateInboxThreadState?: (
    ctx: ActorContext,
    threadKey: string,
    input: { status?: 'open' | 'snoozed' | 'closed'; assignee_actor_id?: string | null; priority?: 'normal' | 'high' | 'urgent'; snoozed_until?: string | null; tags?: string[] },
  ) => Promise<unknown>;
  addInboxThreadNote?: (
    ctx: ActorContext,
    threadKey: string,
    input: { body_text: string; author_name?: string },
  ) => Promise<unknown>;
  draftInboxCopilotReply?: (
    ctx: ActorContext,
    threadKey: string,
    input: { tone?: 'concise' | 'warm' | 'executive' | 'objection_handle'; instruction?: string },
  ) => Promise<unknown>;
  listFilesystem?: (ctx: ActorContext, opts?: { root?: string; scope?: string; query?: string }) => Promise<unknown>;
  readFilesystem?: (ctx: ActorContext, path: string) => Promise<unknown>;
  putFilesystem?: (
    ctx: ActorContext,
    input: { path: string; title?: string; tldr?: string; content_markdown: string; decline_code?: string },
  ) => Promise<unknown>;
  manageUserMemory?: (
    ctx: ActorContext,
    input: { action: 'list' | 'add' | 'delete'; kind?: string; content?: string; memory_id?: string },
  ) => Promise<unknown>;
  getWorkspacePolicy?: (ctx: ActorContext) => Promise<unknown>;
  restoreDeletedRecord?: (
    ctx: ActorContext,
    input: { action: 'list' | 'restore'; object_slug?: string; record_id?: string; limit?: number },
  ) => Promise<unknown>;
  manageCapturePolicy?: (
    ctx: ActorContext,
    input: { action: 'get_policy' | 'list_exclusions' | 'restore_exclusion'; mailbox_key?: string; exclusion_id?: string },
  ) => Promise<unknown>;
  invokeMcpConnector?: (
    ctx: ActorContext,
    input: { action: 'list' | 'discover' | 'invoke'; connector_slug?: string; tool_name?: string; arguments?: Record<string, unknown>; warrant_token?: string },
  ) => Promise<unknown>;
  manageRulesAndFormulas?: (
    ctx: ActorContext,
    input: { action: 'list' | 'evaluate'; object_slug?: string; record_id?: string },
  ) => Promise<unknown>;
  generateMeetingPrep?: (
    ctx: ActorContext,
    input: { object_slug: string; record_id: string; booking_id?: string; title?: string },
  ) => Promise<unknown>;
  getOpenApiSpec?: () => Record<string, unknown>;
  onEvent?: (orgId: string, eventName: string, properties: Record<string, unknown>) => Promise<unknown>;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export type McpToolDispatchResult =
  | { handled: true; result: unknown }
  | { handled: false };

export async function emitMcpEvent(
  runtime: CrmMcpRuntime,
  orgId: string,
  eventName: string,
  properties: Record<string, unknown>,
): Promise<void> {
  if (runtime.onEvent) {
    await runtime.onEvent(orgId, eventName, { ...properties, source_channel: 'mcp' }).catch(() => {});
  }
}
