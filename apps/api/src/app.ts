import { proposalReview } from './proposal-review.js';
import { approvalCard } from './slack-decision.js';
import { applicationMessage } from './buyer-messages.js';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { compress } from 'hono/compress';
import {
  acceptPublicQuoteSchema,
  applyReadFieldMask,
  assertFieldWriteAllowed,
  assertObjectAccess,
  batchUpsertRequestSchema,
  cdpCohortSyncRequestSchema,
  chunkedCsvIngestRequestSchema,
  claimAgentLeaseSchema,
  classifyReplyRequestSchema,
  collectFilterFields,
  composeRecordEmailSchema,
  compositeRequestSchema,
  createAccountMemorySchema,
  createAbmRoomRequestSchema,
  createActivityRequestSchema,
  createAgentPrincipalSchema,
  createAttributionTouchSchema,
  createBulkJobRequestSchema,
  createDealDocumentSchema,
  createLinkRequestSchema,
  createMailboxRequestSchema,
  createPortalTokenRequestSchema,
  createPriceBookSchema,
  createProductSchema,
  createQuoteRequestSchema,
  createSavedViewSchema,
  createTaskRequestSchema,
  createWebhookSubscriptionSchema,
  csvBulkRequestSchema,
  CsvMalformedError,
  dealOutcomeReturnStrokeSchema,
  decideAgentProposalRequestSchema,
  enrollCadenceRequestSchema,
  enrichRecordRequestSchema,
  estateCommerceOrderSyncSchema,
  estateHelpdeskTicketSchema,
  estateSubscriptionRenewalSchema,
  evaluateFormulaFieldsForRecord,
  evaluateValidationRules,
  extractTemplateVariables,
  fieldSlugSchema,
  filterAndMaskHybridSearchHits,
  filterAndMaskInboxThreads,
  filterAndMaskPipelineBoard,
  filterAndMaskPipelineStageDeals,
  filterAndMaskRecordContext,
  filterAndMaskRevenueReport,
  filterAndMaskTodayBriefing,
  formatCanonicalMoney,
  getObjectRule,
  hybridSearchRequestSchema,
  inboundBccWebhookSchema,
  inboundReplyWebhookSchema,
  inboundLeadRouteRequestSchema,
  LARGE_CSV_BODY_LIMIT_BYTES,
  listEntryRequestSchema,
  logAgentRunSchema,
  matchesRowScope,
  mergeRecordsRequestSchema,
  migrationImportRequestSchema,
  nlFilterRequestSchema,
  parseCsvRecords,
  parseFormulaExpression,
  parseNaturalLanguageFilter,
  pipelineWaterfallRequestSchema,
  portalBrandingSchema,
  gtmCaptureRequestSchema,
  gtmConfigBundleSchema,
  gtmScoringPolicySchema,
  type EffectiveRolePolicy,
  type GtmConfigBundle,
  priceQuotePreviewSchema,
  publicBookingSubmitSchema,
  publicLeadFormSubmitSchema,
  publicPricingEstimatorSubmitSchema,
  publicQuoteCheckoutSchema,
  publicQuoteDocumentSubmitSchema,
  queueAgentProposalRequestSchema,
  QuotePricingError,
  RbacDeniedError,
  releaseAgentLeaseSchema,
  resolveEffectiveRolePolicy,
  runShadowEvalSchema,
  sendMailboxEmailRequestSchema,
  simulateActionRequestSchema,
  slugSchema,
  syncMailboxRequestSchema,
  transcriptIngestRequestSchema,
  updateAgentPrincipalSchema,
  updateQuotasRequestSchema,
  updateTaskRequestSchema,
  updateWebhookSubscriptionSchema,
  uploadDealDocumentSchema,
  upsertCalendarConnectionSchema,
  upsertEmailTemplateSchema,
  upsertFxRateSchema,
  upsertRepQuotaSchema,
  type FormulaFieldDefinition,
  type ValidationRuleDefinition,
} from '@archwayai/crm-contracts';
import {
  mintSignedPortalToken,
  renderQuotePdfWithMeta,
  verifyConsoleJwt,
  verifySignedPortalToken,
  type CrmConsoleAuthConfig,
} from '@archwayai/crm-contracts/server';
import {
  assertChannelPolicyAllowed,
  buildRestIdempotencyActorScope,
  computeRestIdempotencyDigest,
  CrmBuyerEffectOutboxRepository,
  CrmCoordinationRepository,
  CrmMigrationV2Repository,
  CrmDealRoomRepository,
  CrmDomainError,
  CrmEnterpriseRepository,
  CrmEstateEvalRepository,
  CrmOAuthVaultRepository,
  CrmPhase2Repository,
  CrmPhase4Repository,
  CrmRestIdempotencyRepository,
  CrmRevenueRepository,
  CrmStandaloneAuthRepository,
  beginOutboundMailIntent,
  checkEmailSuppression,
  completeOutboundMailIntent,
  completeRestIdempotencyKeyOnClient,
  computePipelineSummaryFromDeals,
  consumeAgentMutationBudget,
  currentFiscalQuarter,
  DEFAULT_REST_IDEMPOTENCY_HEARTBEAT_MS,
  DEFAULT_REST_IDEMPOTENCY_STALE_IN_PROGRESS_MS,
  DEFAULT_SNAPSHOT_EXPORT_LIMIT,
  MAX_SNAPSHOT_EXPORT_LIMIT,
  extractPersonEmailIdentities,
  findSuppressedEmailsTx,
  findSuppressedPersonIds,
  findSuppressedPersonIdsTx,
  forecastOutcome,
  getAgentMutationBudgetUsage,
  hasReplyProbeMarker,
  IDEMPOTENCY_UNCACHED_CONTENT_TYPE,
  isLivePostgresPool,
  markOutboundMailIntentAccepted,
  markOutboundMailIntentFailed,
  markOutboundMailIntentUncertain,
  parseMailboxThreadKey,
  releaseMailboxDailySendSlot,
  reserveMailboxDailySendSlot,
  withOrgRead,
  withOrgReadQuery,
  CrmMailboxBackfillRepository,
  CrmV17Repository,
  CrmV20Repository,
  CrmV21WorkerRepository,
  CrmV22Repository,
  CrmV23Repository,
  CrmV24Repository,
  CrmPipelineAdminRepository,
  CrmWave6Repository,
  CrmWorkspaceRepository,
  extractUserPreferenceCandidates,
  fiscalQuarterRange,
  getCanonicalSaasMetrics,
  getUncoveredLegacyRenewalData,
  getWholeOrgDealRenewalPipelineTotals,
  hasCanonicalSubscriptions,
  normalizeThreadKey,
  simulateCrmAction,
  type ActorContext,
  type PipelineBoardSort,
  type PipelineRbacScope,
  type CaptureMode,
  type CrmRepository,
  type EffectiveCapturePolicy,
  type ExclusionCategory,
  type ExclusionSourceKind,
  type LedgerDryRunFn,
  type MilestoneStatus,
  type PolicyAccess,
  type PolicyChannel,
  type PolicyDomain,
  type SequenceStep,
  type TerritoryRuleRow,
  type UserMemoryKind,
  type WorkspacePolicy,
  type WorkspacePolicyPatch,
} from '@archwayai/crm-db';
import {
  loadCrmFlowExtensionManifest,
  loadCrmFlowTemplates,
} from '@archwayai/crm-flow-extension';
import {
  KernelError,
  type CursorSpec,
  type FilterNode,
  type SortSpec,
} from '@archwayai/crm-kernel-wasm';
import {
  applyPrivacyTier,
  assertSafeHeaderValue,
  assessMailboxSyncHealth,
  buildSignedBccAddress,
  CloudflareBccAdapter,
  dispatchCrmShadowWebhook,
  enforceRepSendPolicy,
  GmailWorkspaceAdapter,
  isConfiguredReplyToDomain,
  MailPolicyError,
  Microsoft365GraphAdapter,
  parseImapSmtpConfig,
  resolveOutboundRecordReplyTo,
  sealImapSmtpCredentials,
  ShadowSinkMailTransport,
  verifySignedBccAddress,
  verifySignedRecordReplyTo,
  wrapShadowRepMailboxAdapter,
  type CrmShadowConfig,
  type ExternalCalendarAdapter,
  type ExternalCalendarProvider,
  type MailboxDeliveryStatus,
  type MailboxPrivacyTier,
  type OAuthProviderConfig,
  type OAuthProviderSlug,
  type OAuthScopePreset,
  type RepMailboxAdapter,
  type RepMailboxProvider,
  type TransactionalMailTransport,
} from '@archwayai/crm-mail';
import {
  assertQuoteIssuable,
  buildQuoteIssueWarrantBinding,
  buildRecordUpdateWarrantBinding,
  buildWarrantBinding,
  computeCanonicalInputDigest,
  CRM_MCP_TOOLS,
  deliverQuoteProposalEmail,
  executeGovernedQuoteSend,
  handleCrmMcpRequest,
  isMcpToolReadOnly,
  PostgresLocalActionLedger,
  runWithLocalLedgerActor,
  type ActionLedgerPort,
  type JsonRpcRequest,
} from '@archwayai/crm-mcp';
import {
  applyFieldBackfillProposals,
  advanceRepCadenceStep,
  ArchwayKbBridge,
  askRevenueAgent,
  assembleMeetingBrief,
  buildDealAlertSlackBlocks,
  buildMeetingPrepSlackBlocks,
  cancelRepCadenceRun,
  CRM_BUILTIN_PLAYBOOKS,
  CRM_WORKFLOW_SPECS,
  deriveOrgTranscriptWebhookSecret,
  discoverExternalMcpTools,
  dispatchSlackMessage,
  draftInboxCopilotReply,
  embedTexts,
  enrichRecordWaterfall,
  enrollRepCadence,
  evaluateAiMagicFields,
  evaluateAndRunPlaybooks,
  evaluateCustomPlaybookRules,
  evaluateTerritoryRules,
  extractMeddpiccSignals,
  generateMeetingPrepBrief,
  indexOrgSemanticCorpus,
  indexSingleContentChunk,
  invokeExternalMcpTool,
  isAutomatedOutboundInterlocked,
  listCadenceRuns,
  listPlaybookRuns,
  normalizeCallTranscriptWebhook,
  OAuthTokenBroker,
  pauseRepCadenceRun,
  prepareMailboxMessage,
  processInboundReplyIntent,
  processProviderTranscript,
  processTranscriptToCrm,
  recomputeOrgRelationshipScores,
  enrichRecordWithOrgPolicy,
  resolveEnrichmentProvidersFromPolicy,
  resolveTranscriptTargetDeal,
  resumeRepCadenceRun,
  runAskV24,
  runBatchEnrichment,
  runChunkedCsvIngest,
  runFieldBackfillJob,
  runPricingObjectionAutopilot,
  runReplyIntentShadowEval,
  runRottingDealSweep,
  runStaleDealRescueAutopilot,
  scanOrgAutoCaptureSuggestions,
  sendViaSealedImapSmtp,
  syncSealedImapMailbox,
  TRANSCRIPT_PROVIDERS,
  validateSsoProviderUrls,
  verifyPublicTranscriptWebhook,
  verifyTranscriptWebhookSignature,
  type AskProposedAction,
  type AskRevenueContextSnapshot,
  type CrmAiClient,
  type CrmWorkerDeps,
  type InboxCopilotTone,
  type KbDeclineCode,
  type TranscriptProvider,
} from '@archwayai/crm-workers';
import { computePipelineWaterfall } from '@archwayai/crm-semantic-layer';
import { ConnectionsEventEmitter, type EventEmitterPort } from './events.js';
import { createBuyerEffectDispatcher } from './buyer-effects.js';
import { notifyAssignment, notifyLead } from './lead-events.js';
import { mutateWithRecordEvent } from './record-events.js';
import { storeClip } from './clipper.js';
import { registerV24Routes } from './routes-v24.js';
import { registerV25PipelineRoutes } from './routes-v25-pipelines.js';
import { registerMailBackfillRoutes } from './routes-mail-backfill.js';
import { handleCommercePaymentWebhook, registerGtmCompatRoutes } from './routes-gtm-compat.js';
import { registerCsvExportRoutes } from './routes-export.js';
import { registerOpsHealthRoutes } from './routes-ops-health.js';
import { registerSubscriptionRoutes } from './routes-subscriptions.js';
import { registerMailWebhookRoutes } from './mail-webhooks.js';
import { registerMigrationV2Routes } from './routes-migrations-v2.js';
import {
  enforceRecordMergeAgentWarrant,
  registerListsAndMergesRoutes,
  type VerifiedMergeWarrant,
} from './routes-lists-merges.js';
import { classifyMailDeliveryResult, type ClassifiedMailDelivery } from './delivery-status.js';
import {
  assertMergeAllowed,
  assertRecordWritableAndValidate,
  createRbacEnforcedRepo,
} from './mcp-rbac.js';
import { buildWave12McpRuntime } from './mcp-wave12-runtime.js';
import {
  buildAgentCard,
  buildErrorRemediation,
  buildLlmsFullTxt,
  buildLlmsTxt,
  compactRecordContext,
  projectQueryRows,
} from './agent-discovery.js';
import { renderOpenApiDocsHtml } from './docs-html.js';
import { buildCrmOpenApiSpec } from './openapi.js';
import {
  buildGtmCommandSweepSummary,
  planMultiInboxBatchEnrollment,
  summarizeCadenceRunHealth,
} from './cadence-rotation.js';
import { buildExecutivePipelineDigest } from './executive-digest.js';
import { diffGtmConfigBundles, hashGtmConfigBundle } from './gtm-config-bundle.js';
import {
  buildMultiThreadProposal,
  computeBuyingCommitteeThreadingGaps,
  synthesizeGtmDreamingProposal,
} from './gtm-dreaming.js';
import { buildAccountGtmJourney, hasGtmOrigin } from './gtm-journey.js';
import {
  computeGtmRouterDecision,
  computeOriginBucketAnalytics,
  computeTimeInMotionDays,
  findDuplicateCaptureSubmission,
  GTM_ORIGIN_BUCKET_CATALOG,
  isConsumerEmailDomain,
  mergeImmutableOriginBucket,
  normalizeOriginBucket,
  type GtmOriginBucket,
} from './gtm-router.js';
import { annualDiscount } from '@archwayai/crm-contracts';
import {
  computeEstimatorTotals,
  extractViewedSkippedCallPrepContext,
  resolveEstimatorPackages,
} from './pricing-estimator.js';
import {
  buildCanonicalRenewalRadarSummary,
  buildRenewalCheckinProposal,
  computeRenewalRadar,
  type RenewalRadarSummary,
} from './renewal-radar.js';
import {
  buildRevivalCheckinProposal,
  buildZeroPiiEvidenceDrop,
  computeClosedLostRevivalRadar,
} from './revival-and-evidence.js';
import { computeWebLeadQualification, findStarterPack, WORKSPACE_STARTER_PACKS } from './starter-packs.js';
import { resolveProposalApproval } from './proposal-reply.js';
import {
  executeApprovedProposal,
  materializeAskProposalInput,
  prevalidateProposalExecution,
} from './proposal-executor.js';
import { decideCadenceSendProposal } from './cadence-proposal-decide.js';
import {
  buildPublicBookingStaleClaimReconciler,
  computeComposeEmailIntentDigest,
  resolveCriticalRouteStaleClaimReconciler,
  type RestIdempotencyRequestContext,
} from './idempotency-reconcile.js';
import { computeWebIntentSignal, parseTrackerEvents, renderArchwayTrackerScript } from './web-tracker.js';
import {
  authenticateStandaloneUserBearer,
  registerStandaloneAuthAndWarrantRoutes,
  type RequestAuthMeta,
} from './standalone-auth.js';

export interface CrmApiConfig {
  repo: CrmRepository;
  mail: TransactionalMailTransport;
  mailFrom: string;
  replyToDomain?: string | null;
  allowArchwayHostedReplyDomain?: boolean;
  replySigningSecret: string;
  portalSigningSecret?: string;
  standaloneAuthSecret?: string;
  localWarrantSigningSecret?: string;
  disableLocalLedger?: boolean;
  webhookMasterSecret?: string;
  commerceWebhookSecret?: string;
  stripeWebhookSecret?: string;
  resendWebhookSecret?: string;
  bccForwardSecret?: string;
  webhookFetch?: typeof fetch;
  enrichmentFetch?: typeof fetch;
  connectorFetch?: typeof fetch;
  publicRateLimitRpm?: number;
  allowPrivateWebhookUrls?: boolean;
  shadow?: CrmShadowConfig;
  shadowFetch?: typeof fetch;
  publicBaseUrl?: string;
  portalsBaseUrl?: string;
  appBaseUrl?: string;
  vaultMasterKey?: string;
  oauthProviders?: Partial<Record<OAuthProviderSlug, OAuthProviderConfig>>;
  connectBrokerUrl?: string;
  connectBrokerToken?: string;
  calendarAdapters?: Partial<Record<ExternalCalendarProvider, ExternalCalendarAdapter>>;
  oauthFetch?: typeof fetch;
  turnstileSecretKey?: string;
  turnstileSiteKey?: string;
  verifyTurnstile?: (token: string) => Promise<boolean>;
  mailboxAdapters?: Partial<Record<RepMailboxProvider, RepMailboxAdapter>>;
  ledger?: ActionLedgerPort;
  ai?: CrmAiClient;
  events?: EventEmitterPort;
  checkReady?: () => Promise<boolean>;
  auth: {
    standaloneToken?: string;
    allowStandaloneFallback?: boolean;
    defaultOrgId?: string;
    consoleAuth?: CrmConsoleAuthConfig;
    verifyToken?: (token: string, headers: Headers) => Promise<ActorContext | null>;
  };
}

const DEFAULT_BODY_LIMIT_BYTES = 2 * 1024 * 1024;
const LARGE_BODY_LIMIT_BYTES = LARGE_CSV_BODY_LIMIT_BYTES;
const LARGE_BODY_ROUTE_RE =
  /^\/v1\/(?:objects\/[^/]+\/records\/[^/]+\/documents(?:\/upload)?|public\/quotes\/[^/]+\/documents|bulk\/(?:csv(?:\/chunked)?|jobs)|import\/migrate|migrations\/jobs\/[^/]+\/chunks)$/;
const MCP_READ_ONLY_RPC_METHODS = new Set([
  'initialize',
  'notifications/initialized',
  'notifications/cancelled',
  'notifications/roots/list_changed',
  'ping',
  'tools/list',
  'resources/list',
  'resources/read',
  'prompts/list',
  'prompts/get',
]);
const ALLOWED_MCP_ENV_PREFIX = 'CRM_MCP_';
const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]{0,127}$/;

function timingSafeTokenEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function extractClientIp(c: Context): string {
  const cfIp = c.req.header('cf-connecting-ip')?.trim();
  if (cfIp) return cfIp;
  const xff = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
  if (xff) return xff;
  const realIp = c.req.header('x-real-ip')?.trim();
  if (realIp) return realIp;
  return 'unknown';
}

type ApiVariables = {
  actor: ActorContext;
  scimScopes?: string[];
  authMeta?: RequestAuthMeta;
  restIdempotency?: RestIdempotencyRequestContext;
};

export function createCrmApp(cfg: CrmApiConfig) {
  const app = new Hono<{ Variables: ApiVariables }>();
  const bodyTooLarge = (c: Context) =>
    c.json(
      {
        ok: false,
        error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds maximum allowed size' },
      },
      413,
    );
  const defaultBodyLimit = bodyLimit({ maxSize: DEFAULT_BODY_LIMIT_BYTES, onError: bodyTooLarge });
  const largeBodyLimit = bodyLimit({ maxSize: LARGE_BODY_LIMIT_BYTES, onError: bodyTooLarge });
  app.use('*', (c, next) =>
    LARGE_BODY_ROUTE_RE.test(c.req.path) ? largeBodyLimit(c, next) : defaultBodyLimit(c, next),
  );
  const compressMiddleware = compress();
  app.use('*', async (c, next) => {
    const path = c.req.path;
    if (
      path === '/v1/events/stream' ||
      path === '/v1/agent/ask/stream' ||
      path.startsWith('/v1/public/track/') ||
      path.endsWith('/pdf') ||
      path.endsWith('/download')
    ) {
      return next();
    }
    return compressMiddleware(c, next);
  });
  app.use('*', async (c, next) => {
    if (c.req.path === '/v1/events/stream') return next();
    const startedAt = performance.now();
    await next();
    const dur = (performance.now() - startedAt).toFixed(1);
    try {
      c.res.headers.set('Server-Timing', `app;dur=${dur}`);
    } catch {
      // Ignore if downstream returned an immutable Response header map
    }
  });
  const phase2 = new CrmPhase2Repository(cfg.repo.pool, cfg.repo);
  const phase4 = new CrmPhase4Repository(cfg.repo.pool, cfg.repo);
  const wave6 = new CrmWave6Repository(cfg.repo.pool);
  const shadow = cfg.shadow;
  const mailTransport: TransactionalMailTransport =
    shadow?.enabled && cfg.mail.provider !== 'shadow_sink'
      ? new ShadowSinkMailTransport({ sinkUrl: shadow.sinkUrl, fetch: cfg.shadowFetch })
      : cfg.mail;
  const enterprise = new CrmEnterpriseRepository(cfg.repo.pool, {
    shadow,
    shadowFetch: cfg.shadowFetch ?? cfg.webhookFetch,
  });
  const revenue = new CrmRevenueRepository(cfg.repo.pool);
  const workspace = new CrmWorkspaceRepository(cfg.repo.pool);
  const coordination = new CrmCoordinationRepository(cfg.repo.pool);
  const v17 = new CrmV17Repository(cfg.repo.pool);
  const v20 = new CrmV20Repository(cfg.repo.pool);
  const v21Worker = new CrmV21WorkerRepository(cfg.repo.pool);
  const v22 = new CrmV22Repository(cfg.repo.pool);
  const v23 = new CrmV23Repository(cfg.repo.pool);
  const v24 = new CrmV24Repository(cfg.repo.pool);
  const pipelinesRepo = new CrmPipelineAdminRepository(cfg.repo.pool, cfg.repo);
  const kbBridge = new ArchwayKbBridge({
    kbUrl: process.env.ARCHWAY_KB_URL,
    kbToken: process.env.ARCHWAY_KB_TOKEN,
    standaloneSearch: async (ctx, query, opts) => {
      const hits = await v23.searchFilesystem(ctx, query, { limit: opts?.limit ?? 8 });
      return hits.map((h) => ({
        path: h.path,
        title: h.title,
        tldr: h.tldr ?? undefined,
        snippet: h.snippet,
        scope: h.scope,
        root: h.root,
      }));
    },
    standaloneRead: async (ctx, path) => {
      const file = await v23.readFilesystemFile(ctx, path);
      if (!file) return null;
      return {
        path: file.path,
        title: file.title,
        tldr: file.tldr ?? undefined,
        content_markdown: file.content_markdown,
        etag: file.etag,
      };
    },
    standalonePropose: async (ctx, input) => {
      const saved = await v23.putFilesystemFile(ctx, {
        path: input.path,
        title: input.title,
        tldr: input.tldr,
        content_markdown: input.content_markdown,
      });
      return {
        mode: 'standalone',
        status: 'saved',
        path: saved.path,
        etag: saved.etag,
      };
    },
  });
  const rawReplyToDomain = cfg.replyToDomain?.trim() || null;
  const configuredReplyToDomain = isConfiguredReplyToDomain(rawReplyToDomain, {
    allowArchwayHostedDefault: cfg.allowArchwayHostedReplyDomain,
  })
    ? rawReplyToDomain!.toLowerCase().replace(/\.+$/, '')
    : null;
  const captureInternalDomains = Array.from(
    new Set(
      [
        cfg.mailFrom?.split('@')[1]?.trim().toLowerCase(),
        configuredReplyToDomain,
      ].filter((d): d is string => Boolean(d)),
    ),
  );
  const dealRoom = new CrmDealRoomRepository(cfg.repo.pool);
  const estateEvals = new CrmEstateEvalRepository(cfg.repo.pool);
  const oauthVault = new CrmOAuthVaultRepository(cfg.repo.pool);
  const mailboxBackfillRepo = new CrmMailboxBackfillRepository(cfg.repo.pool);
  const resolveActorPolicy = async (actor: ActorContext) => {
    if (!cfg.repo.pool) {
      return resolveEffectiveRolePolicy([], actor.actorId, actor.role);
    }
    return v17.getEffectivePolicyForActor(actor).catch(() =>
      resolveEffectiveRolePolicy([], actor.actorId, actor.role),
    );
  };
  const buildDealRbacScope = (actor: ActorContext, policy: EffectiveRolePolicy): PipelineRbacScope => {
    const dealRule = getObjectRule(policy, 'deal');
    const companyRule = getObjectRule(policy, 'company');
    return {
      rowScope: dealRule.row_scope,
      actorId: actor.actorId,
      teamMemberIds: actor.teamIds ?? [],
      teamIds: actor.teamIds ?? [],
      isAdmin: actor.role === 'admin',
      canSearchCompanyName: companyRule.object_access.read && !companyRule.hidden_fields.includes('name'),
      canSearchTitle: !dealRule.hidden_fields.includes('title'),
    };
  };
  const parsePipelineSort = (raw: string | undefined, policy: EffectiveRolePolicy): PipelineBoardSort => {
    const amountHidden = getObjectRule(policy, 'deal').hidden_fields.includes('amount_cents');
    const trimmed = raw?.trim();
    if (!trimmed) return amountHidden ? 'updated_desc' : 'amount_desc';
    if (trimmed !== 'amount_desc' && trimmed !== 'updated_desc') {
      throw new CrmDomainError(400, 'INVALID_SORT', "sort must be 'amount_desc' or 'updated_desc'");
    }
    if (trimmed === 'amount_desc' && amountHidden) {
      throw new RbacDeniedError(
        'RBAC_FIELD_FORBIDDEN',
        "Role policy hides field 'amount_cents' on 'deal'",
        ['amount_cents'],
      );
    }
    return trimmed;
  };
  const parseBoundedIntParam = (raw: string | undefined, name: string, min: number, max: number): number | undefined => {
    if (raw === undefined || raw.trim() === '') return undefined;
    if (!/^-?\d+$/.test(raw.trim())) {
      throw new CrmDomainError(400, 'INVALID_QUERY_PARAM', `${name} must be an integer between ${min} and ${max}`);
    }
    const parsed = Number.parseInt(raw.trim(), 10);
    if (!Number.isSafeInteger(parsed) || parsed < min) {
      throw new CrmDomainError(400, 'INVALID_QUERY_PARAM', `${name} must be >= ${min}`);
    }
    return Math.min(max, parsed);
  };
  const parseRottingOnlyParam = (raw: string | undefined): boolean => {
    if (!raw) return false;
    const normalized = raw.trim().toLowerCase();
    return normalized === 'true' || normalized === '1';
  };
  const parsePipelineFilterParams = (
    c: Context,
    policy: EffectiveRolePolicy,
  ): { ownerId?: string; q?: string; rottingOnly: boolean; sort: PipelineBoardSort } => {
    const rawSort = c.req.query('sort');
    const rawOwnerId = c.req.query('owner_id')?.trim() || undefined;
    const rawQ = c.req.query('q')?.trim().slice(0, 200) || undefined;
    const rottingOnly = parseRottingOnlyParam(c.req.query('rotting_only'));
    const sort = parsePipelineSort(rawSort, policy);
    if (rawOwnerId && getObjectRule(policy, 'deal').hidden_fields.includes('owner_id')) {
      throw new RbacDeniedError(
        'RBAC_FIELD_FORBIDDEN',
        "Role policy hides field 'owner_id' on 'deal'",
        ['owner_id'],
      );
    }
    return { ownerId: rawOwnerId, q: rawQ, rottingOnly, sort };
  };
  const portalSecret = cfg.portalSigningSecret ?? cfg.replySigningSecret ?? '';
  const standaloneAuthSecret = (cfg.standaloneAuthSecret ?? portalSecret).trim();
  const localWarrantSecret = (cfg.localWarrantSigningSecret ?? portalSecret).trim();
  const webhookMasterSecret = cfg.webhookMasterSecret ?? cfg.replySigningSecret;
  const commerceWebhookSecret = cfg.commerceWebhookSecret ?? webhookMasterSecret;
  const stripeWebhookSecret = (
    cfg.stripeWebhookSecret ??
    process.env.STRIPE_WEBHOOK_SECRET ??
    process.env.CRM_STRIPE_WEBHOOK_SECRET ??
    ''
  ).trim();
  const portalsBaseUrl = (cfg.portalsBaseUrl ?? 'https://portals.crm.archwayai.com').replace(/\/+$/, '');
  const publicBaseUrl = (cfg.publicBaseUrl ?? 'https://api.crm.archwayai.com').replace(/\/+$/, '');
  const appBaseUrl = (
    cfg.appBaseUrl?.trim() ||
    process.env.CRM_APP_URL?.trim() ||
    process.env.CRM_APP_PUBLIC_URL?.trim() ||
    'https://crm.archwayai.com'
  ).replace(/\/+$/, '');
  const standaloneAuthRepo =
    cfg.repo.pool && standaloneAuthSecret ? new CrmStandaloneAuthRepository(cfg.repo.pool) : null;
  const localLedger =
    !cfg.ledger && cfg.repo.pool && cfg.disableLocalLedger !== true && localWarrantSecret
      ? new PostgresLocalActionLedger({
          pool: cfg.repo.pool,
          signingSecret: localWarrantSecret,
          defaultOrgId: cfg.auth.defaultOrgId ?? 'org_demo',
          approvalBaseUrl: appBaseUrl,
        })
      : null;
  const effectiveLedger: ActionLedgerPort | undefined = cfg.ledger ?? localLedger ?? undefined;
  const rawMailboxAdapters: Partial<Record<RepMailboxProvider, RepMailboxAdapter>> = {
    gmail: new GmailWorkspaceAdapter({ fetch: cfg.oauthFetch }),
    m365: new Microsoft365GraphAdapter({ fetch: cfg.oauthFetch }),
    bcc: new CloudflareBccAdapter(),
    ...(cfg.mailboxAdapters ?? {}),
  };
  const mailboxAdapters: Partial<Record<RepMailboxProvider, RepMailboxAdapter>> = shadow?.enabled
    ? (Object.fromEntries(
        Object.entries(rawMailboxAdapters).map(([provider, adapter]) => [
          provider,
          adapter
            ? wrapShadowRepMailboxAdapter(adapter, shadow, {
                topic: 'mailbox_send',
                fetch: cfg.shadowFetch,
              })
            : adapter,
        ]),
      ) as Partial<Record<RepMailboxProvider, RepMailboxAdapter>>)
    : rawMailboxAdapters;
  const oauthBroker = new OAuthTokenBroker({
    pool: cfg.repo.pool,
    vaultMasterKey: cfg.vaultMasterKey,
    stateSigningSecret: cfg.replySigningSecret,
    providers: cfg.oauthProviders,
    connectBrokerUrl: cfg.connectBrokerUrl,
    connectBrokerToken: cfg.connectBrokerToken,
    calendarAdapters: cfg.calendarAdapters,
    fetchImpl: cfg.oauthFetch,
    shadow,
    shadowFetch: cfg.shadowFetch,
  });
  const MAX_RATE_BUCKET_ORGS = 10_000;
  const RATE_WINDOW_MS = 60_000;
  const AGENT_HOUR_MS = 3_600_000;
  const IDEMPOTENCY_TTL_MS = 15 * 60_000;
  const MAX_IDEMPOTENCY_ENTRIES = 2_000;
  const MAX_IDEMPOTENCY_RESPONSE_BYTES = 512 * 1024;
  const parseIdempotencyTimingMs = (
    raw: string | undefined,
    fallbackMs: number,
    minMs: number,
  ): number => {
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= minMs ? Math.trunc(parsed) : fallbackMs;
  };
  const idempotencyStaleInProgressMs = parseIdempotencyTimingMs(
    process.env.CRM_IDEMPOTENCY_STALE_IN_PROGRESS_MS,
    DEFAULT_REST_IDEMPOTENCY_STALE_IN_PROGRESS_MS,
    1_000,
  );
  const idempotencyHeartbeatMs = Math.min(
    parseIdempotencyTimingMs(
      process.env.CRM_IDEMPOTENCY_HEARTBEAT_MS,
      DEFAULT_REST_IDEMPOTENCY_HEARTBEAT_MS,
      100,
    ),
    Math.max(100, Math.floor(idempotencyStaleInProgressMs / 2)),
  );
  const publicRateLimitRpm = Math.max(
    1,
    cfg.publicRateLimitRpm ?? (Number(process.env.CRM_PUBLIC_IP_RPM) || 120),
  );
  const orgRateBuckets = new Map<string, { windowStart: number; count: number; prevCount: number }>();
  const publicIpRateBuckets = new Map<string, { windowStart: number; count: number; prevCount: number }>();
  const hasLivePostgresPool = isLivePostgresPool(cfg.repo.pool);
  const agentMutationBuckets = hasLivePostgresPool
    ? null
    : new Map<string, { windowStart: number; count: number }>();
  const restIdempotency = hasLivePostgresPool
    ? new CrmRestIdempotencyRepository(cfg.repo.pool)
    : null;
  const idempotencyFallbackCache = restIdempotency
    ? null
    : new Map<
        string,
        { bodyHash: string; status: number; contentType: string | null; responseText: string; expiresAt: number }
      >();
  const idempotencyFallbackInFlight = restIdempotency
    ? null
    : new Map<
        string,
        {
          bodyHash: string;
          promise: Promise<{ status: number; contentType: string | null; responseText: string } | null>;
        }
      >();
  const isNullBodyStatus = (status: number): boolean =>
    status === 204 || status === 205 || status === 304;
  const isCacheableIdempotentStatus = (status: number): boolean =>
    status >= 200 &&
    status < 500 &&
    status !== 401 &&
    status !== 403 &&
    status !== 408 &&
    status !== 429;
  const isCacheableIdempotentContentType = (rawContentType: string | null): boolean => {
    if (!rawContentType) return true;
    const mime = rawContentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
    if (!mime) return true;
    if (mime === 'text/event-stream') return false;
    if (mime === 'application/json' || mime.endsWith('+json')) return true;
    if (mime === 'application/xml' || mime.endsWith('+xml')) return true;
    if (mime.startsWith('text/')) return true;
    return false;
  };
  const buildCompactUncachedReceiptBody = (status: number): string =>
    JSON.stringify({
      ok: status >= 200 && status < 300,
      idempotency_replayed: true,
      idempotency_body_omitted: true,
      status,
      original_status: status,
    });
  const buildIdempotentReplayResponse = (
    status: number,
    contentType: string | null,
    responseBody: string,
    idemKey: string,
    opts?: { reconciled?: boolean },
  ): Response => {
    const nullBody = isNullBodyStatus(status);
    const isBodyOmitted = contentType === IDEMPOTENCY_UNCACHED_CONTENT_TYPE;
    const headers: Record<string, string> = {
      'x-idempotent-replayed': 'true',
      'x-idempotency-replayed': 'true',
      'x-idempotency-key': idemKey,
    };
    if (opts?.reconciled) {
      headers['x-idempotency-reconciled'] = 'true';
    }
    if (isBodyOmitted) {
      headers['x-idempotency-body-omitted'] = 'true';
    }
    if (!nullBody) {
      if (isBodyOmitted) {
        headers['content-type'] = 'application/json; charset=utf-8';
      } else if (contentType) {
        headers['content-type'] = contentType;
      }
    }
    return new Response(nullBody ? null : responseBody, { status, headers });
  };
  const captureCacheableIdempotentResponse = async (
    res: Response,
  ): Promise<{ contentType: string | null; responseBody: string } | null> => {
    const status = res.status;
    if (!isCacheableIdempotentStatus(status)) return null;
    if (isNullBodyStatus(status)) {
      return { contentType: null, responseBody: '' };
    }
    const contentEncoding = res.headers.get('content-encoding')?.trim().toLowerCase();
    if (contentEncoding && contentEncoding !== 'identity') return null;
    const rawContentType = res.headers.get('content-type');
    if (!isCacheableIdempotentContentType(rawContentType)) return null;
    const contentLengthRaw = res.headers.get('content-length');
    if (contentLengthRaw !== null) {
      const contentLength = Number(contentLengthRaw);
      if (Number.isFinite(contentLength) && contentLength > MAX_IDEMPOTENCY_RESPONSE_BYTES) {
        return null;
      }
    }
    const clone = res.clone();
    if (!clone.body) {
      return { contentType: rawContentType, responseBody: '' };
    }
    const reader = clone.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_IDEMPOTENCY_RESPONSE_BYTES) {
          // Do not await cancel() on a cloned tee() branch: per WHATWG Streams,
          // branch2's cancelPromise settles only after branch1 is also consumed/cancelled.
          void reader.cancel().catch(() => {});
          return null;
        }
        chunks.push(value);
      }
    } catch {
      void reader.cancel().catch(() => {});
      return null;
    }
    const resText = Buffer.concat(chunks, totalBytes).toString('utf8');
    if (resText.includes('\u0000')) return null;
    return { contentType: rawContentType, responseBody: resText };
  };
  const emitter: EventEmitterPort = cfg.events ?? new ConnectionsEventEmitter();
  if (emitter instanceof ConnectionsEventEmitter && shadow?.enabled) {
    emitter.applyShadowConfig(shadow, cfg.shadowFetch);
  }
  const events = emitter instanceof ConnectionsEventEmitter ? emitter.afterCommit() : emitter;
  const notifyAndBroadcast = async (
    actor: ActorContext,
    input: Parameters<CrmV20Repository['createNotification']>[1],
  ) => {
    const row = await v20.createNotification(actor, input).catch(() => null);
    if (row) {
      await events
        .emit(actor.orgId, 'crm_notification_created', {
          notification_id: row.id,
          recipient_actor_id: row.recipient_actor_id,
          kind: row.kind,
          title: row.title,
          href: row.href,
          occurred_at: new Date().toISOString(),
        })
        .catch(() => {});
    }
    return row;
  };
  const buyerEffectOutbox = new CrmBuyerEffectOutboxRepository(cfg.repo.pool);
  const buyerEffects = createBuyerEffectDispatcher({
    outbox: buyerEffectOutbox,
    phase2,
    oauthBroker,
    mailTransport,
    mailFrom: cfg.mailFrom,
    events,
    notifyOwner: async (actor, input) => {
      const row = await v20.createNotification(actor, input);
      await events
        .emit(actor.orgId, 'crm_notification_created', {
          notification_id: row.id,
          recipient_actor_id: row.recipient_actor_id,
          kind: row.kind,
          title: row.title,
          href: row.href,
          occurred_at: new Date().toISOString(),
        })
        .catch(() => {});
      return row;
    },
  });
  const assertDealRoomReadable = async (actor: ActorContext, dealId: string) => {
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      const { record } = await cfg.repo.getRecord(actor, 'deal', dealId);
      if (!matchesRowScope(record, policy, 'deal', actor.actorId, actor.teamIds ?? [])) {
        throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', `Role policy restricts access to deal '${dealId}'`);
      }
    }
    return policy;
  };
  if (emitter instanceof ConnectionsEventEmitter) {
    emitter.addOnEmitHook(async (ev) => {
      await enterprise.dispatchWebhookEvent(ev.org_id, ev, webhookMasterSecret, {
        fetchImpl: shadow?.enabled ? (cfg.shadowFetch ?? cfg.webhookFetch) : cfg.webhookFetch,
        allowPrivateUrls: cfg.allowPrivateWebhookUrls,
        shadow,
      });
    });
    emitter.addOnEmitHook(async (ev) => {
      await evaluateAndRunPlaybooks(workerDeps, ev);
    });
    emitter.addOnEmitHook(async (ev) => {
      if (!cfg.repo.pool) return;
      const sysActor: ActorContext = {
        orgId: ev.org_id,
        actorId: 'crm-playbook-rules',
        actorKind: 'flow',
        sourceKind: 'flow',
        role: 'admin',
      };
      const rules = await v17.listPlaybookRules(sysActor).catch(() => []);
      if (rules.length === 0) return;
      const objSlug = String(ev.properties.object_slug ?? (ev.properties.deal_id ? 'deal' : 'deal'));
      const recId = String(ev.properties.record_id ?? ev.properties.deal_id ?? '');
      await evaluateCustomPlaybookRules(rules, ev, {
        create_task: async (action) => {
          const dueAt =
            typeof action.due_in_hours === 'number'
              ? new Date(Date.now() + action.due_in_hours * 3_600_000).toISOString()
              : undefined;
          await cfg.repo.createTask(sysActor, {
            title: action.title,
            priority: action.priority,
            assignee_id: action.assignee_id,
            due_at: dueAt,
            object_slug: recId ? objSlug : undefined,
            record_id: recId || undefined,
          });
        },
        queue_proposal: async (action) => {
          if (!recId) return;
          await wave6.createAgentProposal(sysActor, {
            kind: action.kind,
            intent: `rule_${ev.event_name}`,
            confidenceBps: 9000,
            risk: action.risk,
            objectSlug: objSlug,
            recordId: recId,
            dealId: objSlug === 'deal' ? recId : undefined,
            headline: action.headline,
            rationale: action.rationale,
            payload: action.payload,
          });
        },
        add_memory: async (action) => {
          if (!recId) return;
          await workspace.createAccountMemory(sysActor, {
            object_slug: objSlug,
            record_id: recId,
            category: action.category,
            summary: action.summary,
            details: { source_event: ev.event_name },
            confidence_bps: action.confidence_bps,
          });
        },
        emit_webhook: async (action) => {
          await enterprise.dispatchWebhookEvent(
            ev.org_id,
            {
              event_id: `evt_rule_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
              org_id: ev.org_id,
              event_name: action.event_type,
              occurred_at: new Date().toISOString(),
              properties: { ...action.payload, source_event_id: ev.event_id, record_id: recId || undefined },
            },
            webhookMasterSecret,
            {
              fetchImpl: shadow?.enabled ? (cfg.shadowFetch ?? cfg.webhookFetch) : cfg.webhookFetch,
              allowPrivateUrls: cfg.allowPrivateWebhookUrls,
              shadow,
            },
          );
        },
        enroll_cadence: async (action) => {
          const personId = String(ev.properties.person_id ?? '');
          if (!personId) return;
          const mailboxes = await phase2.listMailboxes(sysActor).catch(() => []);
          const activeMailbox = mailboxes.find(
            (m) => String(m.status ?? 'active') === 'active' && String(m.provider ?? '').toLowerCase() !== 'bcc',
          );
          if (!activeMailbox?.id) return;
          await enrollRepCadence(workerDeps, sysActor, {
            cadence_slug: action.cadence_slug,
            mailbox_id: String(activeMailbox.id),
            person_id: personId,
            deal_id: ev.properties.deal_id ? String(ev.properties.deal_id) : undefined,
            steps: [
              {
                delay_hours: 0,
                subject: `Follow up: ${String(ev.properties.title ?? 'Next steps')}`,
                body_text: 'Checking in on next steps from our team.',
                requires_approval: true,
              },
            ],
          }).catch(error => {
            if (!(error instanceof CrmDomainError) ||
                (error.code !== 'ALREADY_ENROLLED' && error.code !== 'CADENCE_LEGACY_ALIAS_AMBIGUOUS')) throw error;
          });
        },
      });
    });
  }
  const trackingSecret = process.env.CRM_TRACKING_SECRET ?? webhookMasterSecret;
  const workerDeps: CrmWorkerDeps = {
    pool: cfg.repo.pool,
    repo: cfg.repo,
    phase2,
    ai: cfg.ai,
    adapters: mailboxAdapters,
    shadow,
    shadowFetch: cfg.shadowFetch,
    vaultMasterKey: cfg.vaultMasterKey,
    trackingSecret,
    publicBaseUrl,
    resolveConnectToken: (bindingRef, targetOrgId, opts) =>
      oauthBroker.resolveAccessToken(targetOrgId ?? cfg.auth.defaultOrgId ?? 'org_demo', bindingRef, opts),
    onEvent: async (orgId, eventName, props) => {
      await events.emit(orgId, eventName, props);
    },
  };
  const isAgentActor = (actor: ActorContext): boolean =>
    actor.actorKind === 'agent' || Boolean(actor.agentPrincipal);

  const loadOrgRenewalRadar = async (
    actor: ActorContext,
    opts: { quarter?: string; targetCurrency?: string } = {},
  ): Promise<RenewalRadarSummary> => {
    const hasCanonical = cfg.repo.pool
      ? await hasCanonicalSubscriptions(cfg.repo.pool, actor).catch(() => false)
      : false;
    if (hasCanonical && cfg.repo.pool) {
      const range = fiscalQuarterRange(opts.quarter ?? currentFiscalQuarter());
      const todayUtc = new Date().toISOString().slice(0, 10);
      const endDate = opts.quarter ? range.end : todayUtc;
      const [metrics, dealTotals, uncoveredLegacy] = await Promise.all([
        getCanonicalSaasMetrics(cfg.repo.pool, actor, {
          startDate: range.start,
          endDate,
          cohortGrain: 'quarter',
          targetCurrency: opts.targetCurrency ?? null,
          renewalsAnchorDate: todayUtc,
        }),
        getWholeOrgDealRenewalPipelineTotals(cfg.repo.pool, actor),
        getUncoveredLegacyRenewalData(cfg.repo.pool, actor),
      ]);
      return buildCanonicalRenewalRadarSummary(metrics, dealTotals, {
        ...uncoveredLegacy,
        nowIso: new Date().toISOString(),
      });
    }
    const source = await phase2.getRenewalRadarSourceData(actor);
    return computeRenewalRadar(source);
  };

  const serializeMailboxForActor = (
    actor: ActorContext,
    mailbox: Record<string, unknown>,
  ): Record<string, unknown> => {
    const { bcc_address: _omitBcc, inbound_address: _omitInbound, ...safeMailbox } = mailbox;
    if (isAgentActor(actor)) {
      return safeMailbox;
    }
    const bccAddress =
      configuredReplyToDomain && cfg.replySigningSecret?.trim()
        ? buildSignedBccAddress(actor.orgId, String(mailbox.id), configuredReplyToDomain, cfg.replySigningSecret)
        : undefined;
    return {
      ...safeMailbox,
      ...(bccAddress ? { bcc_address: bccAddress } : {}),
    };
  };

  const updateRecordLocked = (
    actor: ActorContext,
    objectSlug: string,
    recordId: string,
    revise: (stored: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<Record<string, unknown>> => {
    if (typeof cfg.repo.updateRecordWithLock === 'function') {
      return cfg.repo.updateRecordWithLock(actor, objectSlug, recordId, revise);
    }
    return cfg.repo.getRecord(actor, objectSlug, recordId).then(({ record }) =>
      cfg.repo.updateRecord(actor, objectSlug, recordId, revise(record)),
    );
  };

  const buildIntegrationsSnapshot = async (actor: ActorContext) => {
    const [bindings, mailboxes, calendars] = await Promise.all([
      oauthBroker.listBindings(actor),
      phase2.listMailboxes(actor),
      workspace.listCalendarConnections(actor),
    ]);
    return {
      ok: true,
      oauth: oauthBroker.getStatus(),
      mail_transport: {
        provider: mailTransport.provider,
        from: cfg.mailFrom,
        reply_to_domain: configuredReplyToDomain,
        cloudflare_bcc_ready: Boolean(configuredReplyToDomain && cfg.replySigningSecret?.trim()),
      },
      portals_base_url: portalsBaseUrl,
      bindings,
      mailboxes: mailboxes.map((m) => serializeMailboxForActor(actor, m)),
      calendars,
    };
  };
  const normalizeRepMailboxProvider = (rawProvider: unknown): RepMailboxProvider => {
    const clean = String(rawProvider ?? '').trim().toLowerCase();
    return (clean === 'microsoft_365' ? 'm365' : clean) as RepMailboxProvider;
  };
  const isCustomNonBuiltinMailboxAdapter = (
    provider: RepMailboxProvider,
    adapter: RepMailboxAdapter | undefined,
  ): boolean =>
    Boolean(
      adapter &&
        !(adapter instanceof GmailWorkspaceAdapter) &&
        !(adapter instanceof Microsoft365GraphAdapter) &&
        !(provider === 'bcc' && adapter instanceof CloudflareBccAdapter),
    );
  const mailboxCredentialsUnavailableError = (
    action: 'sending' | 'syncing',
    provider: string,
    mailboxId: string,
    detail?: string,
  ) =>
    new CrmDomainError(
      503,
      'MAILBOX_CREDENTIALS_UNAVAILABLE',
      `Mailbox credentials are unavailable or disconnected. Reconnect this mailbox in Governance -> Mailboxes before ${action}.`,
      {
        mailbox_id: mailboxId,
        provider,
        reconnect_required: true,
        ...(detail ? { detail } : {}),
      },
    );

  const runMailboxSyncForActor = async (
    actor: ActorContext,
    mailboxId: string,
    opts: {
      messages?: Array<{
        external_message_id: string;
        thread_id?: string | null;
        rfc_message_id?: string | null;
        in_reply_to?: string | null;
        direction: 'inbound' | 'outbound';
        from_email: string;
        to_emails: string[];
        subject: string;
        body_text?: string | null;
        occurred_at?: string;
      }>;
      nextCursor?: Record<string, unknown>;
      explicitAccessToken?: string;
    } = {},
  ) => {
    const mailbox = await phase2.getMailbox(actor, mailboxId);
    const tier = String(mailbox.privacy_tier ?? 'metadata_only') as MailboxPrivacyTier;
    const rawProvider = String(mailbox.provider ?? '');
    const provider = normalizeRepMailboxProvider(rawProvider);

    let rawMessages: Array<{
      externalMessageId: string;
      threadId: string | null;
      rfcMessageId: string | null;
      inReplyTo: string | null;
      listUnsubscribe?: string | null;
      direction: 'inbound' | 'outbound';
      fromEmail: string;
      toEmails: string[];
      subject: string;
      bodyText: string | null;
      bodyAvailable?: boolean;
      bodyOmittedByPrivacyTier?: boolean;
      occurredAt: string;
    }> = (opts.messages ?? []).map((m) => ({
      externalMessageId: m.external_message_id,
      threadId: m.thread_id ?? null,
      rfcMessageId: m.rfc_message_id ?? null,
      inReplyTo: m.in_reply_to ?? null,
      direction: m.direction,
      fromEmail: m.from_email,
      toEmails: m.to_emails,
      subject: m.subject,
      bodyText: m.body_text ?? null,
      occurredAt: m.occurred_at ?? new Date().toISOString(),
    }));
    let nextCursor = opts.nextCursor;

    const prevCursor =
      mailbox.cursor_json && typeof mailbox.cursor_json === 'object' && !Array.isArray(mailbox.cursor_json)
        ? (mailbox.cursor_json as Record<string, unknown>)
        : {};
    let adapterSynced = false;

    const persistDegradedSyncHealth = async (errorMessage: string, err?: unknown) => {
      const isInsufficientScope =
        (err instanceof CrmDomainError || err instanceof MailPolicyError) &&
        err.code === 'MAILBOX_INSUFFICIENT_SCOPE';
      const rawMissingScopes =
        isInsufficientScope &&
        err instanceof CrmDomainError &&
        err.details &&
        typeof err.details === 'object' &&
        !Array.isArray(err.details)
          ? (err.details as Record<string, unknown>).missing_scopes
          : undefined;
      const missingScopes = Array.isArray(rawMissingScopes)
        ? rawMissingScopes.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : [];
      const degradedCursor: Record<string, unknown> = {
        ...prevCursor,
        syncHealth: 'degraded',
        lastSyncError: errorMessage.slice(0, 1000),
        lastSyncAttemptAt: new Date().toISOString(),
        ...(isInsufficientScope
          ? {
              reconsentRequired: true,
              ...(missingScopes.length > 0 ? { missingScopes } : {}),
            }
          : {}),
      };
      await phase2.ingestMailboxMessages(actor, mailboxId, [], degradedCursor);
    };

    const failSyncCredentialsUnavailable = async (detail: string): Promise<never> => {
      await persistDegradedSyncHealth('Mailbox credentials unavailable or disconnected');
      throw mailboxCredentialsUnavailableError('syncing', rawProvider || provider, mailboxId, detail);
    };

    if (rawMessages.length === 0 && provider === 'imap_smtp') {
      if (cfg.mailboxAdapters?.imap_smtp && mailboxAdapters.imap_smtp) {
        try {
          const adapterRes = await mailboxAdapters.imap_smtp.sync(
            (mailbox.cursor_json as Record<string, unknown>) ?? {},
            { privacyTier: tier },
          );
          rawMessages = adapterRes.messages.map((m) => ({
            externalMessageId: m.externalMessageId,
            threadId: m.threadId ?? null,
            rfcMessageId: m.rfcMessageId ?? null,
            inReplyTo: m.inReplyTo ?? null,
            ...(m.listUnsubscribe ? { listUnsubscribe: m.listUnsubscribe } : {}),
            direction: m.direction,
            fromEmail: m.fromEmail,
            toEmails: m.toEmails,
            subject: m.subject,
            bodyText: m.bodyText ?? null,
            ...(m.bodyAvailable !== undefined ? { bodyAvailable: m.bodyAvailable } : {}),
            ...(m.bodyOmittedByPrivacyTier !== undefined
              ? { bodyOmittedByPrivacyTier: m.bodyOmittedByPrivacyTier }
              : {}),
            occurredAt: m.occurredAt,
          }));
          nextCursor = adapterRes.nextCursor;
          adapterSynced = true;
        } catch (err) {
          await persistDegradedSyncHealth(err instanceof Error ? err.message : 'IMAP sync failed', err);
          throw err;
        }
      } else {
        if (!mailbox.connect_binding_ref) {
          return failSyncCredentialsUnavailable('Missing IMAP/SMTP credential binding');
        }
        try {
          const adapterRes = await syncSealedImapMailbox(
            { vault: oauthVault, vaultMasterKey: cfg.vaultMasterKey },
            {
              orgId: actor.orgId,
              bindingRef: String(mailbox.connect_binding_ref),
              cursor: (mailbox.cursor_json as Record<string, unknown>) ?? {},
              privacyTier: tier,
              selfAddresses: [String(mailbox.email_address)],
            },
          );
          rawMessages = adapterRes.messages.map((m) => ({
            externalMessageId: m.externalMessageId,
            threadId: m.threadId ?? null,
            rfcMessageId: m.rfcMessageId ?? null,
            inReplyTo: m.inReplyTo ?? null,
            ...(m.listUnsubscribe ? { listUnsubscribe: m.listUnsubscribe } : {}),
            direction: m.direction,
            fromEmail: m.fromEmail,
            toEmails: m.toEmails,
            subject: m.subject,
            bodyText: m.bodyText ?? null,
            ...(m.bodyAvailable !== undefined ? { bodyAvailable: m.bodyAvailable } : {}),
            ...(m.bodyOmittedByPrivacyTier !== undefined
              ? { bodyOmittedByPrivacyTier: m.bodyOmittedByPrivacyTier }
              : {}),
            occurredAt: m.occurredAt,
          }));
          nextCursor = adapterRes.nextCursor;
          adapterSynced = true;
        } catch (err) {
          if (
            err instanceof MailPolicyError &&
            (err.code === 'IMAP_CREDENTIALS_UNAVAILABLE' || err.code === 'IMAP_CREDENTIALS_UNSEAL_FAILED')
          ) {
            return failSyncCredentialsUnavailable(err.message);
          }
          await persistDegradedSyncHealth(err instanceof Error ? err.message : 'IMAP sync failed', err);
          throw err;
        }
      }
    } else if (rawMessages.length === 0 && provider === 'bcc' && mailboxAdapters.bcc) {
      const adapterRes = await mailboxAdapters.bcc.sync(
        (mailbox.cursor_json as Record<string, unknown>) ?? {},
        { privacyTier: tier },
      );
      nextCursor = adapterRes.nextCursor;
    } else if (rawMessages.length === 0 && (provider === 'gmail' || provider === 'm365')) {
      let resolvedToken: string | undefined;
      try {
        resolvedToken =
          opts.explicitAccessToken?.trim() ||
          (mailbox.connect_binding_ref
            ? await oauthBroker.resolveAccessToken(actor.orgId, String(mailbox.connect_binding_ref), {
                requiredOperation: 'sync',
              })
            : undefined);
      } catch (err) {
        await persistDegradedSyncHealth(err instanceof Error ? err.message : 'Mailbox token resolution failed', err);
        throw err;
      }
      const hasCustomAdapter = isCustomNonBuiltinMailboxAdapter(provider, cfg.mailboxAdapters?.[provider]);
      if (!hasCustomAdapter && !resolvedToken) {
        return failSyncCredentialsUnavailable('Unable to resolve OAuth or Connect access token');
      }
      const adapter = mailboxAdapters[provider];
      if (!adapter) {
        return failSyncCredentialsUnavailable(`No mailbox adapter configured for provider '${provider}'`);
      }
      try {
        const adapterRes = await adapter.sync(
          (mailbox.cursor_json as Record<string, unknown>) ?? {},
          { accessToken: resolvedToken, privacyTier: tier },
        );
        rawMessages = adapterRes.messages.map((m) => ({
          externalMessageId: m.externalMessageId,
          threadId: m.threadId ?? null,
          rfcMessageId: m.rfcMessageId ?? null,
          inReplyTo: m.inReplyTo ?? null,
          ...(m.listUnsubscribe ? { listUnsubscribe: m.listUnsubscribe } : {}),
          direction: m.direction,
          fromEmail: m.fromEmail,
          toEmails: m.toEmails,
          subject: m.subject,
          bodyText: m.bodyText ?? null,
          ...(m.bodyAvailable !== undefined ? { bodyAvailable: m.bodyAvailable } : {}),
          ...(m.bodyOmittedByPrivacyTier !== undefined
            ? { bodyOmittedByPrivacyTier: m.bodyOmittedByPrivacyTier }
            : {}),
          occurredAt: m.occurredAt,
        }));
        nextCursor = adapterRes.nextCursor;
        adapterSynced = true;
      } catch (err) {
        if (err instanceof MailPolicyError && err.code === 'MISSING_CONNECT_TOKEN') {
          return failSyncCredentialsUnavailable(err.message);
        }
        await persistDegradedSyncHealth(err instanceof Error ? err.message : 'Mailbox sync failed', err);
        throw err;
      }
    } else if (rawMessages.length === 0) {
      return failSyncCredentialsUnavailable(`Unsupported mailbox provider '${rawProvider || provider}'`);
    }

    if (nextCursor) {
      const candidate: Record<string, unknown> = { ...nextCursor };
      delete candidate.reconsentRequired;
      delete candidate.missingScopes;
      const nowIso = new Date().toISOString();
      if (
        adapterSynced &&
        (provider !== 'gmail' || prevCursor.reconsentRequired === true) &&
        prevCursor.syncHealth === 'degraded' &&
        candidate.syncHealth === 'degraded' &&
        candidate.lastSyncError === prevCursor.lastSyncError &&
        assessMailboxSyncHealth({ ...candidate, syncHealth: 'healthy' }).healthy
      ) {
        delete candidate.lastSyncError;
        candidate.syncHealth = 'healthy';
        candidate.lastSyncAttemptAt = nowIso;
        candidate.lastSyncedAt = nowIso;
        candidate.lastHealthySyncAt = nowIso;
        nextCursor = candidate;
      } else if (assessMailboxSyncHealth(candidate).healthy) {
        delete candidate.lastSyncError;
        if (adapterSynced) {
          const hasNewHealthyTs =
            typeof candidate.lastHealthySyncAt === 'string' &&
            candidate.lastHealthySyncAt.trim().length > 0 &&
            candidate.lastHealthySyncAt !== prevCursor.lastHealthySyncAt;
          const hasNewSyncedTs =
            typeof candidate.lastSyncedAt === 'string' &&
            candidate.lastSyncedAt.trim().length > 0 &&
            candidate.lastSyncedAt !== prevCursor.lastSyncedAt;
          candidate.syncHealth = 'healthy';
          candidate.lastSyncAttemptAt =
            typeof candidate.lastSyncAttemptAt === 'string' &&
            candidate.lastSyncAttemptAt.trim().length > 0 &&
            candidate.lastSyncAttemptAt !== prevCursor.lastSyncAttemptAt
              ? candidate.lastSyncAttemptAt
              : nowIso;
          candidate.lastSyncedAt = hasNewSyncedTs ? candidate.lastSyncedAt : nowIso;
          candidate.lastHealthySyncAt = hasNewHealthyTs ? candidate.lastHealthySyncAt : nowIso;
        }
        nextCursor = candidate;
      }
    }

    const redacted = rawMessages.map((m) => prepareMailboxMessage(m, tier));
    const { inbound, ...result } = await phase2.ingestMailboxMessages(actor, mailboxId, redacted, nextCursor);
    const effectiveCursor = nextCursor ?? mailbox.cursor_json;
    const syncHealth = assessMailboxSyncHealth(effectiveCursor);

    if (isLivePostgresPool(cfg.repo.pool) && rawMessages.length > 0) {
      const probeCandidates = rawMessages.filter(
        (m) => m.direction === 'inbound' && (hasReplyProbeMarker(m.subject) || Boolean(m.inReplyTo)),
      );
      if (probeCandidates.length > 0) {
        await mailboxBackfillRepo
          .matchInboundReplyProbesBatch(
            actor,
            mailboxId,
            probeCandidates.map((m) => ({
              toAddresses: m.toEmails,
              inReplyTo: m.inReplyTo ?? null,
              subject: m.subject,
              receivedAt: m.occurredAt,
            })),
          )
          .catch(() => []);
      }
    }

    const inboundClassifications: Array<Record<string, unknown>> = [];
    let ordinary = 0;
    for (const msg of rawMessages) {
      const event = inbound.get(msg.externalMessageId);
      if (!event || msg.direction !== 'inbound' || (!(msg.bodyText || msg.subject) && !event.metadataReviewRequired)) continue;
      inbound.delete(msg.externalMessageId);
      // Bound model requests without dropping replies after the sync cursor advances.
      const deterministicOnly = !event.withdrawal && ++ordinary > 10;
      const classified = await processInboundReplyIntent(workerDeps, actor, {
        fromEmail: msg.fromEmail,
        subject: msg.subject,
        bodyText: msg.bodyText ?? '',
        threadId: msg.threadId ?? undefined,
        externalMessageId: msg.externalMessageId,
      }, { mailboxEvent: { ...event, tier }, deterministicOnly }).catch(() => null);
      if (classified) {
        inboundClassifications.push({
          from_email: msg.fromEmail,
          intent: classified.classification.intent,
          proposal_id: classified.proposal ? String(classified.proposal.id) : null,
        });
      }
    }

    const optOutBodyDetectionAvailable = tier === 'full_content';
    return {
      ok: true,
      privacy_tier: tier,
      optOutBodyDetectionAvailable,
      opt_out_body_detection_available: optOutBodyDetectionAvailable,
      sync_health: syncHealth.syncHealth,
      has_pending_pages: syncHealth.hasPendingPages,
      ...result,
      inbound_classifications: inboundClassifications,
    };
  };
  const ledgerDryRun: LedgerDryRunFn | undefined = effectiveLedger?.dryRun
    ? (input) => effectiveLedger.dryRun!(input)
    : undefined;
  const rbacDeps = {
    repo: cfg.repo,
    phase4,
    v23,
    workspace,
    resolveActorPolicy,
  };
  const mcpRepo = createRbacEnforcedRepo(rbacDeps);
  const assertMcpRecordScope = async (
    ctx: ActorContext,
    objectSlug: string,
    recordId: string,
    action: 'read' | 'update' = 'read',
  ) => {
    const policy = await resolveActorPolicy(ctx);
    assertObjectAccess(policy, objectSlug, action);
    if (getObjectRule(policy, objectSlug).row_scope !== 'all') {
      const { record } = await cfg.repo.getRecord(ctx, objectSlug, recordId);
      if (!matchesRowScope(record, policy, objectSlug, ctx.actorId, ctx.teamIds ?? [])) {
        throw new CrmDomainError(
          403,
          'RBAC_ROW_FORBIDDEN',
          `Role policy restricts access to '${objectSlug}' record '${recordId}'`,
        );
      }
    }
    return policy;
  };
  const filterSemanticForPolicy = (
    policy: EffectiveRolePolicy,
    hits: Awaited<ReturnType<CrmV24Repository['searchSemanticEmbeddings']>>,
  ) =>
    hits.filter((h) => {
      if (h.object_slug === 'workspace_file') return true;
      const rule = getObjectRule(policy, h.object_slug);
      return rule.object_access.read && rule.row_scope === 'all' && rule.hidden_fields.length === 0;
    });
  const mcpRuntime = {
    repo: mcpRepo,
    phase2,
    mail: mailTransport,
    mailFrom: cfg.mailFrom,
    replyToDomain: cfg.replyToDomain,
    allowArchwayHostedReplyDomain: cfg.allowArchwayHostedReplyDomain,
    replySigningSecret: cfg.replySigningSecret,
    portalSigningSecret: portalSecret,
    portalsBaseUrl,
    publicBaseUrl,
    ledger: effectiveLedger,
    assembleBrief: async (ctx: ActorContext, objectSlug: string, recordId: string) => {
      await assertMcpRecordScope(ctx, objectSlug, recordId, 'read');
      return assembleMeetingBrief({ ...workerDeps, repo: mcpRepo }, ctx, objectSlug, recordId);
    },
    hybridSearch: async (ctx: ActorContext, input: Parameters<CrmWave6Repository['hybridSearch']>[1]) => {
      const [result, policy] = await Promise.all([
        wave6.hybridSearch(ctx, input),
        resolveActorPolicy(ctx),
      ]);
      return {
        ...result,
        hits: filterAndMaskHybridSearchHits(result.hits, policy, ctx.actorId, ctx.teamIds ?? []),
      };
    },
    simulateAction: (ctx: ActorContext, input: Parameters<typeof simulateCrmAction>[2]) =>
      simulateCrmAction(cfg.repo.pool, ctx, input, { ledgerDryRun }),
    classifyReplyIntent: (ctx: ActorContext, input: Parameters<typeof processInboundReplyIntent>[2]) =>
      processInboundReplyIntent(workerDeps, ctx, input),
    getForecast: async (ctx: ActorContext, opts?: { quarter?: string; currency?: string }) => {
      const policy = await resolveActorPolicy(ctx);
      if (getObjectRule(policy, 'deal').row_scope !== 'all') {
        throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', 'Role policy restricts access to org-wide quarterly forecast');
      }
      const forecast = await revenue.getQuarterlyForecast(ctx, opts);
      return filterAndMaskRevenueReport(forecast as unknown as Record<string, unknown>, policy);
    },
    listMemories: async (ctx: ActorContext, opts?: { objectSlug?: string; recordId?: string; category?: string }) => {
      const policy = await resolveActorPolicy(ctx);
      if (opts?.objectSlug && opts?.recordId) {
        await assertMcpRecordScope(ctx, opts.objectSlug, opts.recordId, 'read');
      } else if (opts?.objectSlug) {
        assertObjectAccess(policy, opts.objectSlug, 'read');
      }
      const rows = await workspace.listAccountMemories(ctx, opts);
      return rows.filter((m) => {
        const slug = String(m.object_slug ?? '');
        if (!slug) return true;
        const rule = getObjectRule(policy, slug);
        if (!rule.object_access.read) return false;
        if (rule.row_scope !== 'all' && !(opts?.objectSlug && opts?.recordId)) return false;
        return true;
      });
    },
    addMemory: async (ctx: ActorContext, input: Parameters<CrmWorkspaceRepository['createAccountMemory']>[1]) => {
      await assertMcpRecordScope(ctx, input.object_slug, input.record_id, 'update');
      return workspace.createAccountMemory(ctx, input);
    },
    enrichRecord: async (
      ctx: ActorContext,
      objectSlug: string,
      recordId: string,
      input: { domain?: string; email?: string; apply_fields: boolean; overwrite?: boolean },
    ) => {
      await assertMcpRecordScope(ctx, objectSlug, recordId, input.apply_fields ? 'update' : 'read');
      return enrichRecordWithOrgPolicy({ ...workerDeps, v24, fetchImpl: cfg.enrichmentFetch }, ctx, objectSlug, recordId, input);
    },
    listAgentPrincipals: (ctx: ActorContext) => enterprise.listAgentPrincipals(ctx),
    priceQuotePreview: (
      ctx: ActorContext,
      input: Parameters<CrmRevenueRepository['previewQuotePricing']>[1],
    ) => revenue.previewQuotePricing(ctx, input),
    listPlaybooks: async (ctx: ActorContext, limit = 25) => ({
      playbooks: CRM_BUILTIN_PLAYBOOKS,
      runs: await listPlaybookRuns(cfg.repo.pool, ctx.orgId, limit),
    }),
    queueProposal: (
      ctx: ActorContext,
      input: Parameters<CrmWave6Repository['createAgentProposal']>[1],
    ) => wave6.createAgentProposal(ctx, input),
    claimLease: (
      ctx: ActorContext,
      input: Parameters<CrmCoordinationRepository['claimLease']>[1],
    ) => coordination.claimLease(ctx, input),
    releaseLease: (
      ctx: ActorContext,
      input: Parameters<CrmCoordinationRepository['releaseLease']>[1],
    ) => coordination.releaseLease(ctx, input),
    logAgentRun: (
      ctx: ActorContext,
      input: Parameters<CrmCoordinationRepository['logAgentRun']>[1],
    ) => coordination.logAgentRun(ctx, input),
    listAgentRuns: (
      ctx: ActorContext,
      opts?: Parameters<CrmCoordinationRepository['listAgentRuns']>[1],
    ) => coordination.listAgentRuns(ctx, opts),
    enrollCadence: (
      ctx: ActorContext,
      input: Parameters<typeof enrollRepCadence>[2],
    ) => enrollRepCadence(workerDeps, ctx, input),
    listDealDocuments: async (ctx: ActorContext, objectSlug: string, recordId: string) => {
      await assertMcpRecordScope(ctx, objectSlug, recordId, 'read');
      return workspace.listDealDocuments(ctx, objectSlug, recordId);
    },
    createDealDocument: async (
      ctx: ActorContext,
      objectSlug: string,
      recordId: string,
      input: Parameters<CrmWorkspaceRepository['createDealDocument']>[3],
    ) => {
      await assertMcpRecordScope(ctx, objectSlug, recordId, 'update');
      return workspace.createDealDocument(ctx, objectSlug, recordId, input);
    },
    getCatalogAndCalendars: async (ctx: ActorContext) => {
      const [products, price_books, fx_rates, calendars] = await Promise.all([
        revenue.listProducts(ctx),
        revenue.listPriceBooks(ctx),
        revenue.listFxRates(ctx),
        workspace.listCalendarConnections(ctx),
      ]);
      return { products, price_books, fx_rates, calendars };
    },
    getIntegrationsStatus: (ctx: ActorContext) => buildIntegrationsSnapshot(ctx),
    syncMailbox: (ctx: ActorContext, mailboxId: string) => runMailboxSyncForActor(ctx, mailboxId),
    listViews: (ctx: ActorContext, objectSlug?: string) => cfg.repo.listViews(ctx, objectSlug),
    scanDuplicates: (ctx: ActorContext, objectSlug: string, opts?: { minScoreBps?: number; limit?: number }) =>
      mcpRepo.findDuplicateCandidates(ctx, objectSlug, opts),
    listInboxThreads: async (
      ctx: ActorContext,
      opts?: { limit?: number; cursor?: string | null; status?: string; assignee?: string },
    ) => {
      const normalizedAssignee =
        opts?.assignee === 'unassigned'
          ? '__unassigned__'
          : opts?.assignee === 'mine'
            ? ctx.actorId
            : opts?.assignee;
      const [rawThreads, policy] = await Promise.all([
        workspace.listInboxThreads(ctx, {
          limit: opts?.limit,
          cursor: opts?.cursor,
          status: opts?.status,
          assignee: normalizedAssignee,
        }),
        resolveActorPolicy(ctx),
      ]);
      return filterAndMaskInboxThreads(rawThreads, policy, ctx.actorId, ctx.teamIds ?? []);
    },
    listEmailTemplates: async (ctx: ActorContext, category?: string) => {
      const all = await workspace.listEmailTemplates(ctx);
      return category ? all.filter((t) => String(t.category) === category) : all;
    },
    upsertEmailTemplate: (
      ctx: ActorContext,
      input: Parameters<CrmWorkspaceRepository['upsertEmailTemplate']>[1],
    ) => workspace.upsertEmailTemplate(ctx, input),
    deleteEmailTemplate: (ctx: ActorContext, slug: string) => workspace.deleteEmailTemplate(ctx, slug),
    getRevenueReport: async (ctx: ActorContext, opts?: { quarter?: string; currency?: string }) => {
      const policy = await resolveActorPolicy(ctx);
      if (getObjectRule(policy, 'deal').row_scope !== 'all') {
        throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', 'Role policy restricts access to org-wide revenue analytics');
      }
      const [revenueSummary, forecast, attribution] = await Promise.all([
        phase2.getRevenueAnalytics(ctx),
        revenue.getQuarterlyForecast(ctx, opts),
        revenue.getMultiTouchAttribution(ctx, { currency: opts?.currency }),
      ]);
      return {
        revenue: filterAndMaskRevenueReport(revenueSummary as unknown as Record<string, unknown>, policy),
        forecast: filterAndMaskRevenueReport(forecast as unknown as Record<string, unknown>, policy),
        attribution: (filterAndMaskRevenueReport({ attribution }, policy) as { attribution: unknown }).attribution,
      };
    },
    runCustomAnalytics: (ctx: ActorContext, input: Record<string, unknown>) =>
      v17.runCustomAnalyticsQuery(ctx, input as Parameters<CrmV17Repository['runCustomAnalyticsQuery']>[1]),
    listRbacPolicies: async (ctx: ActorContext) => ({
      policies: await v17.listRolePolicies(ctx),
      effective: await resolveActorPolicy(ctx),
    }),
    listPlaybookRulesAndWidgets: async (ctx: ActorContext) => ({
      rules: await v17.listPlaybookRules(ctx),
      widgets: await v17.listReportWidgets(ctx),
    }),
    getEstateSignals: (ctx: ActorContext, objectSlug: string, recordId: string) =>
      estateEvals.getEstateSignalsForRecord(ctx, objectSlug, recordId),
    manageDealRoom: async (ctx: ActorContext, input: Record<string, unknown>) => {
      const action = String(input.action ?? 'list_milestones');
      const dealId = String(input.deal_id ?? '');
      const quoteId = String(input.quote_id ?? '');
      if (dealId) {
        await assertMcpRecordScope(ctx, 'deal', dealId, action === 'list_milestones' ? 'read' : 'update');
      }
      if (action === 'list_milestones') return { milestones: await dealRoom.listMilestones(ctx.orgId, dealId) };
      if (action === 'upsert_milestone') {
        return { milestone: await dealRoom.upsertMilestone(ctx, dealId, input.milestone as Parameters<CrmDealRoomRepository['upsertMilestone']>[2]) };
      }
      if (action === 'add_comment') {
        return {
          comment: await dealRoom.addComment(ctx.orgId, dealId, {
            author_side: 'seller',
            author_name: String(input.author_name ?? ctx.actorId),
            body_text: String(input.body_text ?? ''),
            quote_id: quoteId || null,
          }),
        };
      }
      if (action === 'set_signers') {
        if (quoteId) {
          const quote = await mcpRepo.getQuote(ctx, quoteId);
          if (quote.deal_id) await assertMcpRecordScope(ctx, 'deal', String(quote.deal_id), 'update');
        }
        return {
          signers: await dealRoom.setQuoteSigners(
            ctx,
            quoteId,
            Array.isArray(input.signers) ? (input.signers as Parameters<CrmDealRoomRepository['setQuoteSigners']>[2]) : [],
          ),
        };
      }
      throw new CrmDomainError(422, 'INVALID_REQUEST', `Unsupported deal room action '${action}'`);
    },
    runDealDeskAutopilot: async (ctx: ActorContext, input: Record<string, unknown>) => {
      const recipe = String(input.recipe ?? 'pricing_objection');
      const dealId = String(input.deal_id ?? '');
      await assertMcpRecordScope(ctx, 'deal', dealId, 'read');
      if (typeof input.person_id === 'string' && input.person_id.trim()) {
        await assertMcpRecordScope(ctx, 'person', input.person_id.trim(), 'read');
      }
      const memories = (await workspace.listAccountMemories(ctx, { objectSlug: 'deal', recordId: dealId }).catch(() => []))
        .map((m) => ({ category: String(m.category ?? 'enrichment'), summary: String(m.summary ?? '') }));
      if (recipe === 'stale_deal_rescue') {
        const { record: deal } = await mcpRepo.getRecord(ctx, 'deal', dealId);
        let primaryContact: { id?: string; name?: string; email?: string; consentState?: string } | null = null;
        if (deal.primary_person_id) {
          const p = await mcpRepo.getRecord(ctx, 'person', String(deal.primary_person_id)).catch(() => null);
          if (p) {
            primaryContact = {
              id: String(p.record.id),
              name: `${String(p.record.first_name ?? '')} ${String(p.record.last_name ?? '')}`.trim() || undefined,
              email: p.record.primary_email_norm ? String(p.record.primary_email_norm) : undefined,
              consentState: p.record.consent_state ? String(p.record.consent_state) : undefined,
            };
          }
        }
        return runStaleDealRescueAutopilot(workerDeps, ctx, {
          dealId,
          dealTitle: String(deal.title ?? 'Deal'),
          daysSinceActivity: Number(input.days_since_activity ?? 14),
          stageSlug: String(deal.stage_slug ?? 'proposal'),
          amountCents: Number(deal.amount_cents ?? 0),
          currency: String(deal.currency ?? 'USD'),
          primaryContact,
          memories,
          queueProposal: (p) =>
            wave6.createAgentProposal(ctx, {
              kind: p.kind as Parameters<CrmWave6Repository['createAgentProposal']>[1]['kind'],
              intent: String(p.intent ?? 'stale_deal_rescue'),
              confidenceBps: Number(p.confidence_bps ?? 8500),
              risk: (p.risk as 'low' | 'standard' | 'high') ?? 'standard',
              objectSlug: 'deal',
              recordId: dealId,
              dealId,
              personId: primaryContact?.id,
              headline: String(p.headline ?? 'Rescue stale deal'),
              rationale: String(p.rationale ?? ''),
              draftReplySubject: typeof p.draft_reply_subject === 'string' ? p.draft_reply_subject : undefined,
              draftReplyText: typeof p.draft_reply_text === 'string' ? p.draft_reply_text : undefined,
              payload: (p.payload as Record<string, unknown>) ?? {},
            }),
        });
      }
      return runPricingObjectionAutopilot(workerDeps, ctx, {
        dealId,
        personId: typeof input.person_id === 'string' ? input.person_id : undefined,
        buyerEmail: String(input.buyer_email ?? ''),
        requestedDiscountBps: Number(input.requested_discount_bps ?? 500),
        requestedNetTermsDays: typeof input.requested_net_terms_days === 'number' ? input.requested_net_terms_days : undefined,
        maxAutoDiscountBps: typeof input.max_auto_discount_bps === 'number' ? input.max_auto_discount_bps : 1000,
        objectionSummary: String(input.objection_summary ?? 'Pricing objection'),
        targetCurrency: typeof input.target_currency === 'string' ? input.target_currency : undefined,
        memories,
        queueProposal: (p) =>
          wave6.createAgentProposal(ctx, {
            kind: p.kind as Parameters<CrmWave6Repository['createAgentProposal']>[1]['kind'],
            intent: String(p.intent ?? 'pricing_objection_counter'),
            confidenceBps: Number(p.confidence_bps ?? 8800),
            risk: (p.risk as 'low' | 'standard' | 'high') ?? 'high',
            objectSlug: 'deal',
            recordId: dealId,
            dealId,
            personId: typeof input.person_id === 'string' ? input.person_id : undefined,
            headline: String(p.headline ?? 'Deal Desk counter-offer'),
            rationale: String(p.rationale ?? ''),
            draftReplySubject: typeof p.draft_reply_subject === 'string' ? p.draft_reply_subject : undefined,
            draftReplyText: typeof p.draft_reply_text === 'string' ? p.draft_reply_text : undefined,
            payload: (p.payload as Record<string, unknown>) ?? {},
          }),
      });
    },
    ingestProviderTranscript: async (ctx: ActorContext, input: Record<string, unknown>) => {
      const provider = String(input.provider ?? 'granola') as TranscriptProvider;
      const dealId = String(input.deal_id ?? '');
      const processed = processProviderTranscript({
        provider,
        payload: input.payload,
        dealId,
        dealTitle: typeof input.deal_title === 'string' ? input.deal_title : undefined,
        missingStageGateFields: Array.isArray(input.missing_stage_gate_fields)
          ? input.missing_stage_gate_fields.map(String)
          : undefined,
        targetStage: typeof input.target_stage === 'string' ? input.target_stage : undefined,
      });
      const createdMemories = [];
      for (const mem of processed.memoriesToCreate.slice(0, 12)) {
        const saved = await workspace.createAccountMemory(ctx, mem).catch(() => null);
        if (saved) createdMemories.push(saved);
      }
      let proposal: Record<string, unknown> | null = null;
      if (processed.stageGateDiffProposal) {
        const p = processed.stageGateDiffProposal;
        proposal = await wave6.createAgentProposal(ctx, {
          kind: p.kind,
          intent: p.intent,
          confidenceBps: p.confidence_bps,
          risk: p.risk,
          objectSlug: p.object_slug,
          recordId: p.record_id,
          dealId: p.deal_id,
          headline: p.headline,
          rationale: p.rationale,
          payload: p.payload,
        });
      }
      return { ...processed, created_memories: createdMemories, queued_proposal: proposal };
    },
    listNotifications: (ctx: ActorContext, opts?: { unreadOnly?: boolean; limit?: number }) =>
      v20.listNotifications(ctx, opts),
    manageSequenceTemplates: async (ctx: ActorContext, input: Record<string, unknown>) => {
      const action = String(input.action ?? 'list');
      if (action === 'list') {
        return { templates: await v20.listSequenceTemplates(ctx) };
      }
      if (action === 'delete') {
        return v20.deleteSequenceTemplate(ctx, String(input.slug ?? ''));
      }
      if (action === 'upsert') {
        const template = await v20.upsertSequenceTemplate(ctx, {
          slug: String(input.slug ?? ''),
          name: String(input.name ?? ''),
          description: typeof input.description === 'string' ? input.description : undefined,
          status: typeof input.status === 'string' ? (input.status as 'active' | 'paused' | 'archived') : undefined,
          steps: input.steps,
          stop_on_reply: typeof input.stop_on_reply === 'boolean' ? input.stop_on_reply : undefined,
          stop_on_deal_close: typeof input.stop_on_deal_close === 'boolean' ? input.stop_on_deal_close : undefined,
          ab_enabled: typeof input.ab_enabled === 'boolean' ? input.ab_enabled : undefined,
        });
        return { template };
      }
      throw new CrmDomainError(422, 'INVALID_REQUEST', `Unsupported sequence template action '${action}'`);
    },
    getTranscriptWebhookConfig: async (ctx: ActorContext, baseUrl?: string) => {
      const origin = (baseUrl ?? cfg.publicBaseUrl ?? 'https://api.crm.archwayai.com').replace(/\/+$/, '');
      const includeSecret = ctx.role === 'admin' && !ctx.agentPrincipal;
      const providers = TRANSCRIPT_PROVIDERS.map((provider) => {
        const derived = deriveOrgTranscriptWebhookSecret(webhookMasterSecret, ctx.orgId, provider);
        return {
          provider,
          public_webhook_url: `${origin}/v1/public/webhooks/transcripts/${encodeURIComponent(ctx.orgId)}/${provider}`,
          signature_headers: ['x-archway-signature', 'x-hub-signature-256'],
          signing_secret_prefix: `${derived.slice(0, 10)}...`,
          ...(includeSecret ? { signing_secret: derived } : {}),
        };
      });
      return { org_id: ctx.orgId, providers };
    },
    manageCadenceRun: async (
      ctx: ActorContext,
      input: { cadence_run_id: string; action: 'pause' | 'resume' | 'cancel'; reason?: string },
    ) => {
      const run =
        input.action === 'pause'
          ? await pauseRepCadenceRun(cfg.repo.pool, ctx, input.cadence_run_id, { reason: input.reason })
          : input.action === 'resume'
            ? await resumeRepCadenceRun(cfg.repo.pool, ctx, input.cadence_run_id)
            : await cancelRepCadenceRun(cfg.repo.pool, ctx, input.cadence_run_id, { reason: input.reason });
      await events.emit(ctx.orgId, 'crm_cadence_updated', {
        cadence_run_id: input.cadence_run_id,
        action: input.action,
        status: String(run.status ?? ''),
        occurred_at: new Date().toISOString(),
      });
      return { run };
    },
    getWorkerStatus: async (ctx: ActorContext) => {
      const hb = await v21Worker.getHeartbeat(ctx).catch(() => null);
      return {
        heartbeat: hb ? { ...hb, status: hb.status === 'ok' ? 'healthy' : hb.status } : null,
        workflows: CRM_WORKFLOW_SPECS,
      };
    },
    askRevenueAgent: async (
      ctx: ActorContext,
      input: { question: string; route_context?: string; record_object_slug?: string; record_id?: string },
    ) => runGroundedAskForActor(ctx, input),
    listCaptureSuggestions: async (
      ctx: ActorContext,
      opts?: { status?: 'pending' | 'accepted' | 'dismissed' | 'all'; limit?: number },
    ) => {
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, 'person', 'read');
      const [suggestions, pending] = await Promise.all([
        v22.listCaptureSuggestions(ctx, opts),
        opts?.status === 'pending' || !opts?.status
          ? Promise.resolve(null)
          : v22.listCaptureSuggestions(ctx, { status: 'pending', limit: 200 }),
      ]);
      return {
        suggestions,
        pending_count: pending ? pending.length : suggestions.length,
      };
    },
    scanAutoCapture: async (ctx: ActorContext, opts?: { lookback_days?: number; limit?: number }) => {
      if (ctx.role === 'read_only') {
        throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot scan auto-capture sources');
      }
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, 'person', 'read');
      const res = await scanOrgAutoCaptureSuggestions(cfg.repo.pool, ctx.orgId, {
        internalDomains: captureInternalDomains,
        lookbackDays: opts?.lookback_days,
        limit: opts?.limit,
      });
      await events.emit(ctx.orgId, 'crm_capture_scan_completed', {
        scanned_activities: res.scannedActivities,
        scanned_bookings: res.scannedBookings,
        suggestions_created: res.suggestionsCreated,
        suggestions_updated: res.suggestionsUpdated,
      });
      return {
        scanned_activities: res.scannedActivities,
        scanned_bookings: res.scannedBookings,
        scanned_sync_events: res.scannedSyncEvents,
        suggestions_created: res.suggestionsCreated,
        suggestions_updated: res.suggestionsUpdated,
        suggestions: res.suggestions,
      };
    },
    resolveCaptureSuggestion: async (
      ctx: ActorContext,
      input: { action: 'accept' | 'dismiss' | 'accept_batch'; suggestion_id?: string; ids?: string[]; min_confidence?: number },
    ) => {
      if (ctx.role === 'read_only') {
        throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot resolve auto-capture suggestions');
      }
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, 'person', 'create');
      assertObjectAccess(policy, 'company', 'create');
      if (input.action === 'dismiss') {
        if (!input.suggestion_id) throw new CrmDomainError(422, 'INVALID_REQUEST', 'suggestion_id is required');
        return { suggestion: await v22.dismissCaptureSuggestion(ctx, input.suggestion_id) };
      }
      if (input.action === 'accept_batch') {
        const batch = await v22.acceptCaptureSuggestionsBatch(ctx, {
          ids: input.ids,
          minConfidence: input.min_confidence,
        });
        return {
          accepted_count: batch.accepted.length,
          accepted: batch.accepted,
          skipped_ids: batch.skipped_ids,
        };
      }
      if (!input.suggestion_id) throw new CrmDomainError(422, 'INVALID_REQUEST', 'suggestion_id is required');
      const accepted = await v22.acceptCaptureSuggestion(ctx, input.suggestion_id);
      await events.emit(ctx.orgId, 'crm_record_created', {
        source: 'auto_capture',
        person_id: accepted.created_person_id,
        company_id: accepted.created_company_id,
        merged_existing: accepted.merged_existing,
      });
      return accepted;
    },
    updateInboxThreadState: async (
      ctx: ActorContext,
      threadKey: string,
      input: { status?: 'open' | 'snoozed' | 'closed'; assignee_actor_id?: string | null; priority?: 'normal' | 'high' | 'urgent'; snoozed_until?: string | null; tags?: string[] },
    ) => updateInboxThreadStateForActor(ctx, threadKey, input),
    addInboxThreadNote: async (
      ctx: ActorContext,
      threadKey: string,
      input: { body_text: string; author_name?: string },
    ) => addInboxThreadNoteForActor(ctx, threadKey, input),
    draftInboxCopilotReply: async (
      ctx: ActorContext,
      threadKey: string,
      input: { tone?: InboxCopilotTone; instruction?: string },
    ) => draftInboxCopilotForActor(ctx, threadKey, input),
    listFilesystem: async (ctx: ActorContext, opts?: { root?: string; scope?: string; query?: string }) => {
      if (opts?.query?.trim()) {
        const res = await kbBridge.search(ctx, opts.query, { limit: 20 });
        return { kb_url: process.env.ARCHWAY_KB_URL ?? null, ...res };
      }
      const files = await v23.listFilesystemEntries(ctx, {
        root: opts?.root === 'knowledge' || opts?.root === 'skills' ? opts.root : undefined,
        scope: opts?.scope === 'workspace' || opts?.scope === 'user' || opts?.scope === 'system' ? opts.scope : undefined,
      });
      return { mode: kbBridge.mode, kb_url: process.env.ARCHWAY_KB_URL ?? null, files };
    },
    readFilesystem: async (ctx: ActorContext, path: string) => {
      const file = await v23.readFilesystemFile(ctx, path);
      if (!file) throw new CrmDomainError(404, 'FILE_NOT_FOUND', `Filesystem path '${path}' not found`);
      return { mode: kbBridge.mode, file };
    },
    putFilesystem: async (
      ctx: ActorContext,
      input: { path: string; title?: string; tldr?: string; content_markdown: string; decline_code?: string },
    ) => {
      if (kbBridge.mode === 'archway_kb') {
        return kbBridge.proposeUpdate(ctx, {
          target_ref: input.path,
          rationale: input.tldr?.trim() || input.title?.trim() || `Update ${input.path}`,
          proposed_markdown: input.content_markdown,
          decline_code: input.decline_code as KbDeclineCode | undefined,
        });
      }
      const file = await v23.putFilesystemFile(ctx, input);
      return { mode: 'standalone', file };
    },
    manageUserMemory: async (
      ctx: ActorContext,
      input: { action: 'list' | 'add' | 'delete'; kind?: string; content?: string; memory_id?: string },
    ) => {
      if (input.action === 'list') return { memories: await v23.listUserMemories(ctx) };
      if (input.action === 'delete') {
        if (!input.memory_id) throw new CrmDomainError(422, 'INVALID_REQUEST', 'memory_id is required');
        return v23.deleteUserMemory(ctx, input.memory_id);
      }
      if (!input.content?.trim()) throw new CrmDomainError(422, 'INVALID_REQUEST', 'content is required');
      const kind: UserMemoryKind =
        input.kind === 'follow_up' || input.kind === 'correction' || input.kind === 'context' ? input.kind : 'preference';
      const memory = await v23.addUserMemory(ctx, { content: input.content, kind });
      return { memory };
    },
    getWorkspacePolicy: async (ctx: ActorContext) => {
      const [policy, settings] = await Promise.all([v23.getWorkspacePolicy(ctx), v23.getUserAgentSettings(ctx)]);
      return { policy, policies: flattenWorkspacePolicy(policy), settings: formatAgentSettingsForUi(settings) };
    },
    restoreDeletedRecord: async (
      ctx: ActorContext,
      input: { action: 'list' | 'restore'; object_slug?: string; record_id?: string; limit?: number },
    ) => {
      if (input.action === 'list') {
        return { items: await v23.listDeletedItems(ctx, { objectSlug: input.object_slug, limit: input.limit }) };
      }
      if (!input.object_slug || !input.record_id) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'object_slug and record_id are required');
      }
      return restoreDeletedRecordForActor(ctx, input.object_slug, input.record_id);
    },
    manageCapturePolicy: async (
      ctx: ActorContext,
      input: { action: 'get_policy' | 'list_exclusions' | 'restore_exclusion'; mailbox_key?: string; exclusion_id?: string },
    ) => {
      if (input.action === 'get_policy') return formatCapturePolicyForUi(await v23.getCapturePolicy(ctx, input.mailbox_key));
      if (input.action === 'list_exclusions') return { exclusions: await v23.listExcludedActivities(ctx) };
      if (!input.exclusion_id) throw new CrmDomainError(422, 'INVALID_REQUEST', 'exclusion_id is required');
      return restoreExcludedActivityForActor(ctx, input.exclusion_id);
    },
    invokeMcpConnector: async (
      ctx: ActorContext,
      input: { action: 'list' | 'discover' | 'invoke'; connector_slug?: string; tool_name?: string; arguments?: Record<string, unknown>; warrant_token?: string },
    ) => {
      if (input.action === 'list') return { connectors: await v23.listMcpConnectors(ctx) };
      if (!input.connector_slug) throw new CrmDomainError(422, 'INVALID_REQUEST', 'connector_slug is required');
      if (input.action === 'discover') return discoverConnectorForActor(ctx, input.connector_slug);
      if (!input.tool_name) throw new CrmDomainError(422, 'INVALID_REQUEST', 'tool_name is required');
      return invokeConnectorForActor(ctx, input.connector_slug, input.tool_name, input.arguments ?? {}, input.warrant_token);
    },
    manageRulesAndFormulas: async (
      ctx: ActorContext,
      input: { action: 'list' | 'evaluate'; object_slug?: string; record_id?: string },
    ) => {
      const [rules, fields] = await Promise.all([
        v23.listValidationRules(ctx, input.object_slug),
        v23.listFormulaFields(ctx, input.object_slug),
      ]);
      if (input.action === 'list' || !input.object_slug || !input.record_id) {
        return { rules, fields };
      }
      const ctx360 = await mcpRepo.getRecordContext(ctx, input.object_slug, input.record_id);
      const related = {
        people: (ctx360.related?.people ?? []) as Array<Record<string, unknown>>,
        deals: (ctx360.related?.deals ?? []) as Array<Record<string, unknown>>,
        quotes: (ctx360.related?.quotes ?? []) as Array<Record<string, unknown>>,
        activities: (ctx360.activities ?? []) as Array<Record<string, unknown>>,
      };
      const validation = evaluateValidationRules(
        rules.map((r) => ({
          id: r.id,
          slug: r.slug,
          name: r.name,
          object_slug: r.object_slug,
          enabled: r.enabled,
          conditions: (r.conditions_json ?? {}) as ValidationRuleDefinition['conditions'],
          requirements: (r.requirements_json ?? {}) as ValidationRuleDefinition['requirements'],
        })),
        ctx360.record,
        related,
      );
      const formulas = evaluateFormulaFieldsForRecord(
        fields.map((f) => ({
          slug: f.slug,
          label: f.label,
          output_type: f.output_type,
          expression: f.expression,
          enabled: f.enabled,
        })) as FormulaFieldDefinition[],
        { record: ctx360.record, related },
      );
      return { validation, formulas };
    },
    generateMeetingPrep: async (
      ctx: ActorContext,
      input: { object_slug: string; record_id: string; booking_id?: string; title?: string },
    ) => generateMeetingPrepForActor(ctx, input),
    listPipelines: async (ctx: ActorContext, opts: { includeArchived?: boolean }) => {
      const rbacPolicy = await resolveActorPolicy(ctx);
      assertObjectAccess(rbacPolicy, 'deal', 'read');
      return pipelinesRepo.listPipelines(ctx, opts);
    },
    getPipeline: async (ctx: ActorContext, slug: string) => {
      const rbacPolicy = await resolveActorPolicy(ctx);
      assertObjectAccess(rbacPolicy, 'deal', 'read');
      return pipelinesRepo.getPipeline(ctx, slug);
    },
    createPipeline: async (ctx: ActorContext, input: Parameters<CrmPipelineAdminRepository['createPipeline']>[1]) => {
      const [wsPolicy, rbacPolicy] = await Promise.all([v23.getWorkspacePolicy(ctx), resolveActorPolicy(ctx)]);
      assertChannelPolicyAllowed(wsPolicy, ctx, 'data_model');
      assertObjectAccess(rbacPolicy, 'deal', 'update');
      const created = await pipelinesRepo.createPipeline(ctx, input);
      await events.emit(ctx.orgId, 'crm_pipeline_updated', { action: 'create', pipeline_slug: created.slug });
      return created;
    },
    updatePipeline: async (
      ctx: ActorContext,
      slug: string,
      patch: Parameters<CrmPipelineAdminRepository['updatePipeline']>[2],
    ) => {
      const [wsPolicy, rbacPolicy] = await Promise.all([v23.getWorkspacePolicy(ctx), resolveActorPolicy(ctx)]);
      assertChannelPolicyAllowed(wsPolicy, ctx, 'data_model');
      assertObjectAccess(rbacPolicy, 'deal', 'update');
      const updated = await pipelinesRepo.updatePipeline(ctx, slug, patch);
      await events.emit(ctx.orgId, 'crm_pipeline_updated', { action: 'update', pipeline_slug: updated.slug });
      return updated;
    },
    setDefaultPipeline: async (ctx: ActorContext, slug: string) => {
      const [wsPolicy, rbacPolicy] = await Promise.all([v23.getWorkspacePolicy(ctx), resolveActorPolicy(ctx)]);
      assertChannelPolicyAllowed(wsPolicy, ctx, 'data_model');
      assertObjectAccess(rbacPolicy, 'deal', 'update');
      const updated = await pipelinesRepo.setDefaultPipeline(ctx, slug);
      await events.emit(ctx.orgId, 'crm_pipeline_updated', { action: 'set_default', pipeline_slug: updated.slug });
      return updated;
    },
    archiveOrDeletePipeline: async (
      ctx: ActorContext,
      slug: string,
      opts: Parameters<CrmPipelineAdminRepository['archiveOrDeletePipeline']>[2],
    ) => {
      const [wsPolicy, rbacPolicy] = await Promise.all([v23.getWorkspacePolicy(ctx), resolveActorPolicy(ctx)]);
      assertChannelPolicyAllowed(wsPolicy, ctx, 'data_model');
      assertChannelPolicyAllowed(wsPolicy, ctx, 'deletion');
      assertObjectAccess(rbacPolicy, 'deal', 'update');
      const out = await pipelinesRepo.archiveOrDeletePipeline(ctx, slug, opts);
      if (!('dry_run' in out)) {
        await events.emit(ctx.orgId, 'crm_pipeline_updated', { action: opts.mode, pipeline_slug: slug });
      }
      return out;
    },
    createStage: async (
      ctx: ActorContext,
      pipelineSlug: string,
      input: Parameters<CrmPipelineAdminRepository['createStage']>[2],
    ) => {
      const [wsPolicy, rbacPolicy] = await Promise.all([v23.getWorkspacePolicy(ctx), resolveActorPolicy(ctx)]);
      assertChannelPolicyAllowed(wsPolicy, ctx, 'data_model');
      assertObjectAccess(rbacPolicy, 'deal', 'update');
      const updated = await pipelinesRepo.createStage(ctx, pipelineSlug, input);
      await events.emit(ctx.orgId, 'crm_pipeline_updated', { action: 'stage_create', pipeline_slug: pipelineSlug });
      return updated;
    },
    inspectStageUpdateWeakening: async (
      ctx: ActorContext,
      pipelineSlug: string,
      stageSlug: string,
      patch: Parameters<CrmPipelineAdminRepository['inspectStageUpdateWeakening']>[3],
    ) => {
      const rbacPolicy = await resolveActorPolicy(ctx);
      assertObjectAccess(rbacPolicy, 'deal', 'read');
      return pipelinesRepo.inspectStageUpdateWeakening(ctx, pipelineSlug, stageSlug, patch);
    },
    updateStage: async (
      ctx: ActorContext,
      pipelineSlug: string,
      stageSlug: string,
      patch: Parameters<CrmPipelineAdminRepository['updateStage']>[3],
      guard?: Parameters<CrmPipelineAdminRepository['updateStage']>[4],
    ) => {
      const [wsPolicy, rbacPolicy] = await Promise.all([v23.getWorkspacePolicy(ctx), resolveActorPolicy(ctx)]);
      assertChannelPolicyAllowed(wsPolicy, ctx, 'data_model');
      assertObjectAccess(rbacPolicy, 'deal', 'update');
      const out = await pipelinesRepo.updateStage(ctx, pipelineSlug, stageSlug, patch, guard);
      await events.emit(ctx.orgId, 'crm_pipeline_updated', {
        action: 'stage_update',
        pipeline_slug: pipelineSlug,
        stage_slug: stageSlug,
      });
      return out;
    },
    inspectReplaceStages: async (
      ctx: ActorContext,
      pipelineSlug: string,
      input: Parameters<CrmPipelineAdminRepository['inspectReplaceStages']>[2],
    ) => {
      const rbacPolicy = await resolveActorPolicy(ctx);
      assertObjectAccess(rbacPolicy, 'deal', 'read');
      return pipelinesRepo.inspectReplaceStages(ctx, pipelineSlug, input);
    },
    replaceStages: async (
      ctx: ActorContext,
      pipelineSlug: string,
      input: Parameters<CrmPipelineAdminRepository['replaceStages']>[2],
      guard?: Parameters<CrmPipelineAdminRepository['replaceStages']>[3],
    ) => {
      const [wsPolicy, rbacPolicy, preview] = await Promise.all([
        v23.getWorkspacePolicy(ctx),
        resolveActorPolicy(ctx),
        pipelinesRepo.inspectReplaceStages(ctx, pipelineSlug, input),
      ]);
      assertChannelPolicyAllowed(wsPolicy, ctx, 'data_model');
      if (preview.removed_stages.length > 0) {
        assertChannelPolicyAllowed(wsPolicy, ctx, 'deletion');
      }
      assertObjectAccess(rbacPolicy, 'deal', 'update');
      const out = await pipelinesRepo.replaceStages(ctx, pipelineSlug, input, guard);
      if (!('dry_run' in out)) {
        await events.emit(ctx.orgId, 'crm_pipeline_updated', { action: 'stages_replace', pipeline_slug: pipelineSlug });
      }
      return out;
    },
    deleteStage: async (
      ctx: ActorContext,
      pipelineSlug: string,
      stageSlug: string,
      opts: Parameters<CrmPipelineAdminRepository['deleteStage']>[3],
    ) => {
      const [wsPolicy, rbacPolicy] = await Promise.all([v23.getWorkspacePolicy(ctx), resolveActorPolicy(ctx)]);
      assertChannelPolicyAllowed(wsPolicy, ctx, 'data_model');
      assertChannelPolicyAllowed(wsPolicy, ctx, 'deletion');
      assertObjectAccess(rbacPolicy, 'deal', 'update');
      const out = await pipelinesRepo.deleteStage(ctx, pipelineSlug, stageSlug, opts);
      if (!('dry_run' in out)) {
        await events.emit(ctx.orgId, 'crm_pipeline_updated', {
          action: 'stage_delete',
          pipeline_slug: pipelineSlug,
          stage_slug: stageSlug,
        });
      }
      return out;
    },
    transferDealPipeline: async (
      ctx: ActorContext,
      dealId: string,
      targetPipelineSlug: string,
      targetStageSlug: string,
      opts: { hasApprovalWarrant?: boolean; notes?: string },
    ) => {
      const rbacPolicy = await resolveActorPolicy(ctx);
      assertObjectAccess(rbacPolicy, 'deal', 'update');
      const { record: existingDeal } = await cfg.repo.getRecord(ctx, 'deal', dealId);
      if (!matchesRowScope(existingDeal, rbacPolicy, 'deal', ctx.actorId, ctx.teamIds ?? [])) {
        throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', 'Role policy restricts transferring this deal');
      }
      const out = await pipelinesRepo.transferDealPipeline(ctx, dealId, targetPipelineSlug, targetStageSlug, opts);
      await events.emit(ctx.orgId, 'crm_record_updated', {
        object_slug: 'deal',
        record_id: dealId,
        pipeline_slug: out.to_pipeline_slug,
        stage_slug: out.to_stage_slug,
      });
      return { ...out, deal: applyReadFieldMask(out.deal, rbacPolicy, 'deal') };
    },
    getOpenApiSpec: () => buildCrmOpenApiSpec(cfg.publicBaseUrl),
    onEvent: (orgId: string, eventName: string, props: Record<string, unknown>) =>
      events.emit(orgId, eventName, props),
  };

  const buildAskSnapshotForActor = async (
    ctx: ActorContext,
    input: { question: string; route_context?: string; record_object_slug?: string; record_id?: string },
  ): Promise<AskRevenueContextSnapshot> => {
    const question = input.question.trim();
    const policy = await resolveActorPolicy(ctx);
    const dealRule = getObjectRule(policy, 'deal');
    const canReadDeals = dealRule.object_access.read;
    const hideDealAmounts = dealRule.hidden_fields.includes('amount_cents');
    const hideDealWeighted = hideDealAmounts || dealRule.hidden_fields.includes('probability_bps');
    const canReadFocused =
      Boolean(input.record_object_slug && input.record_id) &&
      getObjectRule(policy, input.record_object_slug!).object_access.read;

    let dealQueryError: string | null = null;
    let pipelineSummaryError: string | null = null;

    const [
      briefingRaw,
      dealsRes,
      sqlPipelineSummary,
      peopleRes,
      companiesRes,
      threads,
      cadences,
      forecastRaw,
      raw360Focused,
    ] = await Promise.all([
        cfg.repo
          .getTodayBriefing(ctx, {
            rbacScope: buildDealRbacScope(ctx, policy),
            concealAmount: getObjectRule(policy, 'deal').hidden_fields.includes('amount_cents'),
          })
          .catch(() => null),
        canReadDeals
          ? cfg.repo.queryRecords(ctx, 'deal', { limit: 40 }).catch((err: unknown) => {
              dealQueryError = err instanceof Error ? err.message : 'Deal query failed';
              return null;
            })
          : Promise.resolve({ rows: [] as Array<Record<string, unknown>>, nextCursor: null as string | null }),
        canReadDeals && typeof cfg.repo.pool?.connect === 'function'
          ? revenue
              .getAuthoritativePipelineSummary(ctx, {
                rowScope: dealRule.row_scope,
                actorId: ctx.actorId,
                teamIds: ctx.teamIds ?? [],
                status: 'open',
                hideAmounts: hideDealAmounts,
                hideWeighted: hideDealWeighted,
              })
              .catch((err: unknown) => {
                pipelineSummaryError = err instanceof Error ? err.message : 'Pipeline summary query failed';
                return null;
              })
          : Promise.resolve(null),
        cfg.repo.queryRecords(ctx, 'person', { limit: 40 }).catch(() => ({ rows: [] as Array<Record<string, unknown>> })),
        cfg.repo.queryRecords(ctx, 'company', { limit: 40 }).catch(() => ({ rows: [] as Array<Record<string, unknown>> })),
        mcpRuntime.listInboxThreads(ctx, { limit: 30 }).catch(() => []),
        listCadenceRuns(workerDeps, ctx.orgId).catch(() => []),
        revenue.getQuarterlyForecast(ctx).catch(() => null),
        canReadFocused
          ? cfg.repo.getRecordContext(ctx, input.record_object_slug!, input.record_id!).catch(() => null)
          : Promise.resolve(null),
      ]);

    const filterRowsByPolicy = (slug: string, rows: Array<Record<string, unknown>>) => {
      const rule = getObjectRule(policy, slug);
      if (!rule.object_access.read) return [];
      return rows
        .filter((row) => matchesRowScope(row, policy, slug, ctx.actorId, ctx.teamIds ?? []))
        .map((row) => applyReadFieldMask(row, policy, slug));
    };

    const filteredDeals = dealsRes ? filterRowsByPolicy('deal', dealsRes.rows) : [];
    const dealsTruncated = Boolean(dealsRes?.nextCursor);
    const dealRetrievalFailed = Boolean(canReadDeals && (dealQueryError || pipelineSummaryError));

    let pipelineSummary = sqlPipelineSummary;
    if (pipelineSummary && !dealRetrievalFailed) {
      const hideTitle = dealRule.hidden_fields.includes('title');
      pipelineSummary = {
        ...pipelineSummary,
        completeness: {
          ...pipelineSummary.completeness,
          sampled_records: filteredDeals.length,
        },
        byCurrency: hideTitle
          ? pipelineSummary.byCurrency.map((c) => ({ ...c, max_deal_title: null }))
          : pipelineSummary.byCurrency,
        topDeals: pipelineSummary.topDeals.map((d) => {
          const masked = applyReadFieldMask(d as unknown as Record<string, unknown>, policy, 'deal');
          return {
            ...d,
            title: typeof masked.title === 'string' ? masked.title : 'Deal',
            amount_cents: typeof masked.amount_cents === 'number' ? masked.amount_cents : null,
            probability_bps: typeof masked.probability_bps === 'number' ? masked.probability_bps : null,
            owner_id: typeof masked.owner_id === 'string' ? masked.owner_id : null,
          };
        }),
      };
    } else if (!dealRetrievalFailed) {
      pipelineSummary = computePipelineSummaryFromDeals(filteredDeals, {
        rowScope: dealRule.row_scope,
        status: 'open',
        nextCursor: dealsRes?.nextCursor ?? null,
        sampledRecords: filteredDeals.length,
        hideAmounts: hideDealAmounts,
        hideWeighted: hideDealWeighted,
      });
    } else {
      pipelineSummary = null;
    }

    const briefing = briefingRaw
      ? filterAndMaskTodayBriefing(briefingRaw as Parameters<typeof filterAndMaskTodayBriefing>[0], policy, ctx.actorId, ctx.teamIds ?? [])
      : null;

    let focusedRecord: AskRevenueContextSnapshot['focusedRecord'] = null;
    if (raw360Focused && input.record_object_slug && input.record_id) {
      try {
        const masked360 = filterAndMaskRecordContext(
          raw360Focused as Parameters<typeof filterAndMaskRecordContext>[0],
          input.record_object_slug,
          policy,
          ctx.actorId,
          ctx.teamIds ?? [],
        );
        const rec = masked360.record as Record<string, unknown>;
        const title =
          String(
            rec.title ??
              rec.name ??
              (`${String(rec.first_name ?? '')} ${String(rec.last_name ?? '')}`.trim() || rec.primary_email_norm || input.record_id),
          );
        focusedRecord = {
          object_slug: input.record_object_slug,
          id: String(rec.id ?? input.record_id),
          title,
          record: rec,
          activities: masked360.activities as Array<Record<string, unknown>>,
          tasks: masked360.tasks as Array<Record<string, unknown>>,
          related: masked360.related as Record<string, unknown>,
        };
      } catch {
        focusedRecord = null;
      }
    }

    const forecastSummary =
      dealRule.object_access.read && dealRule.row_scope === 'all' && forecastRaw
        ? (forecastRaw as unknown as Record<string, unknown>)
        : null;

    void question;
    return {
      deals: filteredDeals,
      rottingDeals: (briefing?.rottingDeals ?? []) as Array<Record<string, unknown>>,
      pendingQuotes: (briefing?.pendingQuotes ?? []) as Array<Record<string, unknown>>,
      openTasks: (briefing?.openTasks ?? []) as Array<Record<string, unknown>>,
      people: filterRowsByPolicy('person', peopleRes.rows),
      companies: filterRowsByPolicy('company', companiesRes.rows),
      inboxThreads: threads as Array<Record<string, unknown>>,
      activeCadences: cadences.filter((c) => String(c.status) === 'active' || String(c.status) === 'paused'),
      recentActivities: (briefing?.recentActivities ?? []) as Array<Record<string, unknown>>,
      pipelineSummary,
      dealsTruncated: Boolean(!pipelineSummary?.completeness.authoritative && dealsTruncated),
      dataUnavailable: dealRetrievalFailed
        ? { deals: 'Unable to calculate pipeline totals because deal data could not be retrieved.' }
        : null,
      forecastSummary,
      focusedRecord,
    };
  };

  const appPublicUrlForMcp = appBaseUrl;
  Object.assign(mcpRuntime, {
    askV2: async (ctx: ActorContext, input: Parameters<NonNullable<import('@archwayai/crm-mcp').CrmMcpV24Runtime['askV2']>>[1]) => {
      const startedAt = performance.now();
      const [snapshot, existing, policy] = await Promise.all([
        buildAskSnapshotForActor(ctx, {
          question: input.question,
          route_context: input.route_context,
          record_object_slug: input.record_object_slug,
          record_id: input.record_id,
        }),
        input.thread_id ? v24.getAskThreadWithTurns(ctx, input.thread_id) : Promise.resolve(null),
        resolveActorPolicy(ctx),
      ]);
      const allowedCompanyIds = new Set(snapshot.companies.map((r) => String(r.id)));
      const allowedPersonIds = new Set(snapshot.people.map((r) => String(r.id)));
      const result = await runAskV24(
        {
          pool: cfg.repo.pool,
          aiClient: cfg.ai,
          filterSemanticHits: (hits) => filterSemanticForPolicy(policy, hits),
          filterRelationships: (scores) =>
            scores.filter((s) => {
              const rule = getObjectRule(policy, s.object_slug);
              if (!rule.object_access.read) return false;
              if (rule.row_scope === 'all') return true;
              return s.object_slug === 'company'
                ? allowedCompanyIds.has(s.record_id)
                : allowedPersonIds.has(s.record_id);
            }),
        },
        ctx,
        {
          question: input.question,
          thread_id: input.thread_id,
          route_context: input.route_context ?? '/ask',
          record_object_slug: input.record_object_slug,
          record_id: input.record_id,
          snapshot,
          priorTurns: (existing?.turns ?? []).map((t) => ({ question: t.question, answer_markdown: t.answer_markdown })),
          enableTools: input.enable_tools,
        },
      );
      const saved = await v24.createOrAppendAskTurn(ctx, {
        thread_id: input.thread_id,
        question: input.question,
        route_context: input.route_context ?? '/ask',
        record_object_slug: input.record_object_slug,
        record_id: input.record_id,
        answer_markdown: result.answer_markdown,
        citations: result.citations,
        proposed_actions: result.proposed_actions,
        tool_calls: result.tool_calls,
        artifacts: result.artifacts,
        schema_proposals: result.schema_proposals,
        ai_provider: result.ai_meta.provider,
        ai_model: result.ai_meta.model,
        latency_ms: Math.round(performance.now() - startedAt),
      });
      return { session_id: saved.turn.id, thread: saved.thread, ...result };
    },
    listAskThreads: async (ctx: ActorContext, opts: { limit?: number }) => ({
      threads: await v24.listAskThreads(ctx, opts.limit ?? 25),
    }),
    applySchemaField: async (ctx: ActorContext, input: Parameters<NonNullable<import('@archwayai/crm-mcp').CrmMcpV24Runtime['applySchemaField']>>[1]) => {
      const current = await cfg.repo.getLatestConfig(ctx.orgId);
      if (!current) throw new CrmDomainError(404, 'CONFIG_NOT_FOUND', 'Workspace config pack is not initialized');
      const pack = structuredClone(current.pack) as { resources?: { objects?: Array<Record<string, unknown>> } };
      if (!pack.resources) pack.resources = {};
      const objects = Array.isArray(pack.resources.objects) ? pack.resources.objects : [];
      pack.resources.objects = objects;
      let targetObj = objects.find((o) => o.slug === input.object_slug);
      const stdNames: Record<string, { singular: string; plural: string }> = {
        company: { singular: 'Company', plural: 'Companies' },
        person: { singular: 'Person', plural: 'People' },
        deal: { singular: 'Deal', plural: 'Deals' },
      };
      if (!targetObj) {
        const std = stdNames[input.object_slug];
        if (!std) throw new CrmDomainError(404, 'OBJECT_NOT_FOUND', `Object '${input.object_slug}' not found`);
        targetObj = {
          slug: input.object_slug,
          singular_name: std.singular,
          plural_name: std.plural,
          kind: 'standard',
          fields: [],
          validation_rules: [],
        };
        objects.push(targetObj);
      }
      const fields = Array.isArray(targetObj.fields) ? (targetObj.fields as Array<Record<string, unknown>>) : [];
      const exists = fields.some((f) => f.slug === input.field_slug);
      if (!exists) {
        fields.push({
          slug: input.field_slug,
          label: input.label,
          field_type: input.field_type,
          is_required: false,
          is_unique: false,
          is_indexed: true,
          pii_class: 'none',
          ...(input.options?.length ? { options: input.options } : {}),
        });
        targetObj.fields = fields;
      }
      delete (pack as Record<string, unknown>).content_sha256;
      const applied = exists
        ? { revision: current.revision, planHash: current.content_sha256, already_exists: true }
        : { ...(await cfg.repo.applyConfigPack(ctx, pack, { dryRun: false })), already_exists: false };
      let backfill_job = null;
      if (input.run_backfill) {
        backfill_job = await runFieldBackfillJob({ pool: cfg.repo.pool, repo: cfg.repo, v24, aiClient: cfg.ai }, ctx, {
          object_slug: input.object_slug,
          field_slug: input.field_slug,
          prompt: input.backfill_prompt || `Extract ${input.label}`,
          mode: 'propose',
          max_records: 50,
        });
      }
      return { object_slug: input.object_slug, field_slug: input.field_slug, applied, backfill_job };
    },
    runFieldBackfill: async (ctx: ActorContext, input: Parameters<NonNullable<import('@archwayai/crm-mcp').CrmMcpV24Runtime['runFieldBackfill']>>[1]) => {
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, input.object_slug, input.mode === 'apply' ? 'update' : 'read');
      assertFieldWriteAllowed({ [input.field_slug]: '' }, policy, input.object_slug);
      const hidden = new Set(getObjectRule(policy, input.object_slug).hidden_fields);
      const blockedFilter = collectFilterFields(
        input.filter_ast as Parameters<typeof collectFilterFields>[0],
      ).filter((f) => hidden.has(f));
      if (blockedFilter.length > 0) {
        throw new RbacDeniedError(
          'RBAC_FIELD_FORBIDDEN',
          `Role policy hides filter fields: ${blockedFilter.join(', ')}`,
          blockedFilter,
        );
      }
      return {
        job: await runFieldBackfillJob(
          {
            pool: cfg.repo.pool,
            repo: cfg.repo,
            v24,
            aiClient: cfg.ai,
            filterRecord: (record) => {
              if (!matchesRowScope(record, policy, input.object_slug, ctx.actorId, ctx.teamIds ?? [])) return null;
              return applyReadFieldMask(record, policy, input.object_slug);
            },
          },
          ctx,
          input,
        ),
      };
    },
    applyFieldBackfill: async (ctx: ActorContext, jobId: string, input: Parameters<NonNullable<import('@archwayai/crm-mcp').CrmMcpV24Runtime['applyFieldBackfill']>>[2]) => {
      const [existingJob, policy] = await Promise.all([
        v24.getFieldBackfillJob(ctx, jobId),
        resolveActorPolicy(ctx),
      ]);
      const isHumanAdmin = ctx.role === 'admin' && !ctx.agentPrincipal;
      if (!existingJob || (!isHumanAdmin && existingJob.created_by !== ctx.actorId)) {
        throw new CrmDomainError(404, 'BACKFILL_JOB_NOT_FOUND', 'Field backfill job not found');
      }
      assertObjectAccess(policy, existingJob.object_slug, 'update');
      assertFieldWriteAllowed({ [existingJob.field_slug]: '' }, policy, existingJob.object_slug);
      return {
        job: await applyFieldBackfillProposals(
          {
            repo: cfg.repo,
            v24,
            assertRecordWritable: (record) => {
              if (!matchesRowScope(record, policy, existingJob.object_slug, ctx.actorId, ctx.teamIds ?? [])) {
                throw new CrmDomainError(403, 'RBAC_ROW_FORBIDDEN', 'Role policy restricts updating this record');
              }
            },
          },
          ctx,
          jobId,
          input,
        ),
      };
    },
    searchSemantic: async (ctx: ActorContext, input: { query: string; source_kinds?: string[]; object_slug?: string; limit?: number }) => {
      const [emb, policy] = await Promise.all([embedTexts([input.query]), resolveActorPolicy(ctx)]);
      if (input.object_slug) {
        assertObjectAccess(policy, input.object_slug, 'read');
      }
      const rawHits = await v24.searchSemanticEmbeddings(ctx, emb.vectors[0]!, {
        sourceKinds: input.source_kinds,
        objectSlug: input.object_slug,
        limit: input.limit ?? 15,
      });
      return {
        query: input.query,
        model: emb.model,
        dimensions: emb.dimensions,
        hits: filterSemanticForPolicy(policy, rawHits),
      };
    },
    reindexEmbeddings: async (ctx: ActorContext, input: { source_kinds?: string[]; limit: number }) =>
      indexOrgSemanticCorpus(cfg.repo.pool, ctx, { sourceKinds: input.source_kinds, limit: input.limit }),
    sendSlackNotification: async (ctx: ActorContext, input: Parameters<NonNullable<import('@archwayai/crm-mcp').CrmMcpV24Runtime['sendSlackNotification']>>[1]) => {
      const blocks =
        input.event_kind === 'approval_card' && input.proposal_id
          ? approvalCard({
              id: input.proposal_id,
              headline: input.headline,
              rationale: input.body_markdown,
              object_slug: input.related_object_slug,
              record_id: input.related_record_id,
              appBaseUrl: appPublicUrlForMcp,
            })
          : buildDealAlertSlackBlocks({
              headline: input.headline,
              body_markdown: input.body_markdown,
              object_slug: input.related_object_slug,
              record_id: input.related_record_id,
              appBaseUrl: appPublicUrlForMcp,
            });
      const delivery = await dispatchSlackMessage({ v24, appBaseUrl: appPublicUrlForMcp }, ctx, {
        event_kind: input.event_kind,
        channel_id: input.channel_id,
        text: `${input.headline} — ${input.body_markdown.slice(0, 180)}`,
        blocks,
        related_object_slug: input.related_object_slug,
        related_record_id: input.related_record_id,
        dedupe_key: input.dedupe_key,
      });
      return { delivery };
    },
    sendMeetingPrepSlack: async (ctx: ActorContext, prepId: string) => {
      const preps = await v23.listMeetingPreps(ctx, {});
      const prep = preps.find((p) => p.id === prepId);
      if (!prep) throw new CrmDomainError(404, 'MEETING_PREP_NOT_FOUND', 'Meeting Prep brief not found');
      const delivery = await dispatchSlackMessage({ v24, appBaseUrl: appPublicUrlForMcp }, ctx, {
        event_kind: 'meeting_prep',
        text: `Meeting Prep: ${prep.title}`,
        blocks: buildMeetingPrepSlackBlocks({
          id: prep.id,
          title: prep.title,
          summary: prep.brief_markdown,
          talking_points: Array.isArray(prep.talking_points_json) ? prep.talking_points_json.map(String) : [],
          risk_flags: Array.isArray(prep.risk_flags_json) ? prep.risk_flags_json.map(String) : [],
          object_slug: prep.object_slug,
          record_id: prep.record_id,
          appBaseUrl: appPublicUrlForMcp,
        }),
        related_object_slug: prep.object_slug,
        related_record_id: prep.record_id,
        dedupe_key: `meeting_prep:${prep.id}`,
      });
      return { delivery };
    },
    manageEnrichmentPolicy: async (ctx: ActorContext, input: Parameters<NonNullable<import('@archwayai/crm-mcp').CrmMcpV24Runtime['manageEnrichmentPolicy']>>[1]) => {
      if (input.action === 'get') return { policy: await v24.getEnrichmentPolicy(ctx) };
      return { policy: await v24.upsertEnrichmentPolicy(ctx, input.policy) };
    },
    enrichBatch: async (
      ctx: ActorContext,
      objectSlug: string,
      input: { record_ids: string[]; apply_fields: boolean; overwrite?: boolean },
    ) => {
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, objectSlug, input.apply_fields ? 'update' : 'read');
      if (getObjectRule(policy, objectSlug).row_scope !== 'all') {
        const records = await Promise.all(input.record_ids.map((id) => cfg.repo.getRecord(ctx, objectSlug, id)));
        for (const { record } of records) {
          if (!matchesRowScope(record, policy, objectSlug, ctx.actorId, ctx.teamIds ?? [])) {
            throw new CrmDomainError(
              403,
              'RBAC_ROW_FORBIDDEN',
              `Role policy restricts enriching '${objectSlug}' record '${String(record.id)}'`,
            );
          }
        }
      }
      return runBatchEnrichment({ ...workerDeps, v24 }, ctx, objectSlug, input.record_ids, {
        applyFields: input.apply_fields,
        overwrite: input.overwrite,
      });
    },
    getRelationships: async (ctx: ActorContext, input: { object_slug?: 'company' | 'person' | 'deal'; record_id?: string; limit?: number }) => {
      const policy = await resolveActorPolicy(ctx);
      if (input.object_slug) {
        assertObjectAccess(policy, input.object_slug, 'read');
      }
      if (input.object_slug && input.record_id) {
        await assertMcpRecordScope(ctx, input.object_slug, input.record_id, 'read');
        return { relationship: await v24.getRelationshipScore(ctx, input.object_slug, input.record_id) };
      }
      const rawScores = await v24.listRelationshipScores(ctx, { object_slug: input.object_slug, limit: input.limit ?? 100 });
      const needCompanyScope = getObjectRule(policy, 'company').row_scope !== 'all';
      const needPersonScope = getObjectRule(policy, 'person').row_scope !== 'all';
      const needDealScope = getObjectRule(policy, 'deal').row_scope !== 'all';
      const [compRows, personRows, dealRows] = await Promise.all([
        needCompanyScope
          ? cfg.repo.queryRecords(ctx, 'company', { limit: 200 }).catch(() => ({ rows: [] as Record<string, unknown>[] }))
          : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
        needPersonScope
          ? cfg.repo.queryRecords(ctx, 'person', { limit: 200 }).catch(() => ({ rows: [] as Record<string, unknown>[] }))
          : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
        needDealScope
          ? cfg.repo.queryRecords(ctx, 'deal', { limit: 200 }).catch(() => ({ rows: [] as Record<string, unknown>[] }))
          : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
      ]);
      const allowedCompanies = new Set(
        compRows.rows
          .filter((r) => matchesRowScope(r, policy, 'company', ctx.actorId, ctx.teamIds ?? []))
          .map((r) => String(r.id)),
      );
      const allowedPeople = new Set(
        personRows.rows
          .filter((r) => matchesRowScope(r, policy, 'person', ctx.actorId, ctx.teamIds ?? []))
          .map((r) => String(r.id)),
      );
      const allowedDeals = new Set(
        dealRows.rows
          .filter((r) => matchesRowScope(r, policy, 'deal', ctx.actorId, ctx.teamIds ?? []))
          .map((r) => String(r.id)),
      );
      const scores = rawScores.filter((s) => {
        const rule = getObjectRule(policy, s.object_slug);
        if (!rule.object_access.read) return false;
        if (rule.row_scope === 'all') return true;
        if (s.object_slug === 'company') return allowedCompanies.has(s.record_id);
        if (s.object_slug === 'deal') return allowedDeals.has(s.record_id);
        return allowedPeople.has(s.record_id);
      });
      return { scores };
    },
    recomputeRelationships: async (ctx: ActorContext) => recomputeOrgRelationshipScores(cfg.repo.pool, v24, ctx),
    clipUpsert: async (ctx: ActorContext, input: Parameters<NonNullable<import('@archwayai/crm-mcp').CrmMcpV24Runtime['clipUpsert']>>[1]) => {
      const policy = await resolveActorPolicy(ctx);
      if (input.company) {
        assertObjectAccess(policy, 'company', 'create');
        assertObjectAccess(policy, 'company', 'update');
        assertFieldWriteAllowed(input.company as unknown as Record<string, unknown>, policy, 'company');
      }
      if (input.person) {
        assertObjectAccess(policy, 'person', 'create');
        assertObjectAccess(policy, 'person', 'update');
        assertFieldWriteAllowed(input.person as unknown as Record<string, unknown>, policy, 'person');
      }
      if (input.note?.trim()) {
        assertObjectAccess(policy, 'activity', 'create');
      }
      const res = await storeClip(mcpRepo, ctx, input);
      return {
        ...res,
        company: res.company ? applyReadFieldMask(res.company, policy, 'company') : res.company,
        person: res.person ? applyReadFieldMask(res.person, policy, 'person') : res.person,
        enrichment: { ran: false, message: 'Enrichment did not run. Use crm_enrich_record to enrich a record.' },
      };
    },
    manageTerritories: async (ctx: ActorContext, input: Parameters<NonNullable<import('@archwayai/crm-mcp').CrmMcpV24Runtime['manageTerritories']>>[1]) => {
      if (input.action === 'list') return { rules: await v24.listTerritoryRules(ctx, input.object_slug) };
      if (input.action === 'upsert') return { rule: await v24.upsertTerritoryRule(ctx, input.rule) };
      if (input.action === 'delete') return { deleted: await v24.deleteTerritoryRule(ctx, input.slug) };
      const rules = await v24.listTerritoryRules(ctx, input.object_slug);
      const evaluation = evaluateTerritoryRules(rules, input.record);
      if (input.commit_cursor && evaluation.matched_rule && evaluation.next_round_robin_cursor !== null) {
        await v24.advanceTerritoryCursor(ctx, evaluation.matched_rule.id, evaluation.next_round_robin_cursor);
      }
      return { evaluation };
    },
    manageTeamsSsoScim: async (ctx: ActorContext, input: Parameters<NonNullable<import('@archwayai/crm-mcp').CrmMcpV24Runtime['manageTeamsSsoScim']>>[1]) => {
      switch (input.action) {
        case 'list_teams':
          return { teams: await v24.listTeams(ctx) };
        case 'upsert_team':
          return { team: await v24.upsertTeam(ctx, input.team) };
        case 'delete_team':
          return { deleted: await v24.deleteTeam(ctx, input.slug) };
        case 'list_sso_providers':
          return { providers: await v24.listSsoProviders(ctx) };
        case 'upsert_sso_provider': {
          const check = validateSsoProviderUrls({ issuer_url: input.provider.issuer_url, sso_url: input.provider.sso_url });
          if (!check.valid) throw new CrmDomainError(422, 'INVALID_SSO_URL', check.reason ?? 'Invalid SSO URL');
          return { provider: await v24.upsertSsoProvider(ctx, input.provider) };
        }
        case 'delete_sso_provider':
          return { deleted: await v24.deleteSsoProvider(ctx, input.slug) };
        case 'list_scim_tokens':
          return { tokens: await v24.listScimTokens(ctx) };
        case 'revoke_scim_token':
          return { revoked: await v24.revokeScimToken(ctx, input.token_id) };
        case 'list_scim_users':
          return { users: await v24.listScimUsers(ctx) };
      }
    },
    ...buildWave12McpRuntime({
      repo: cfg.repo,
      mcpRepo,
      phase2,
      mailboxBackfillRepo,
      events,
      resolveActorPolicy,
      configuredReplyToDomain,
      replySigningSecret: cfg.replySigningSecret,
      shadowEnabled: Boolean(shadow?.enabled),
    }),
  });

  const runGroundedAskForActor = async (
    ctx: ActorContext,
    input: { question: string; route_context?: string; record_object_slug?: string; record_id?: string },
  ) => {
    const question = input.question.trim();
    if (!question) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'question is required');
    }
    const prefCandidates = extractUserPreferenceCandidates(question);

    const [snapshot, kbPacket, userMemories] = await Promise.all([
      buildAskSnapshotForActor(ctx, input),
      kbBridge.getContextPacket(ctx, question, { limit: 4 }).catch(() => null),
      (async () => {
        if (prefCandidates.length > 0) {
          await Promise.all(
            prefCandidates.map((cand) => v23.addUserMemory(ctx, { content: cand.content, kind: cand.kind }).catch(() => null)),
          );
        }
        return v23.listUserMemories(ctx).catch(() => []);
      })(),
    ]);

    const askResult = await askRevenueAgent(
      cfg.ai,
      {
        question,
        routeContext: input.route_context ?? null,
        recordObjectSlug: input.record_object_slug ?? null,
        recordId: input.record_id ?? null,
      },
      snapshot,
    );

    const saved = await v22.recordAskSession(ctx, {
      question,
      route_context: input.route_context ?? null,
      record_object_slug: input.record_object_slug ?? null,
      record_id: input.record_id ?? null,
      answer_markdown: askResult.answer_markdown,
      citations: askResult.citations as unknown as Array<Record<string, unknown>>,
      proposed_actions: askResult.proposed_actions as unknown as Array<Record<string, unknown>>,
      ai_provider: askResult.ai_meta.provider,
      ai_model: askResult.ai_meta.model,
      latency_ms: askResult.ai_meta.latencyMs ?? 0,
    });

    return {
      session_id: saved.id,
      question: saved.question,
      answer_markdown: askResult.answer_markdown,
      citations: askResult.citations,
      proposed_actions: askResult.proposed_actions,
      ai_meta: askResult.ai_meta,
      kb_mode: kbBridge.mode,
      kb_sources: (kbPacket?.sources ?? []).map((s) => ({ title: s.title, path: s.ref })),
      user_memories_applied: userMemories.length,
      created_at: saved.created_at,
      ...(askResult.data_unavailable ? { data_unavailable: true } : {}),
      ...(askResult.pipeline_summary ? { pipeline_summary: askResult.pipeline_summary } : {}),
    };
  };

  const flattenWorkspacePolicy = (policy: WorkspacePolicy) => {
    const domains: PolicyDomain[] = ['data_model', 'playbooks', 'connectors', 'deletion'];
    const channels: PolicyChannel[] = ['in_app', 'agents', 'api'];
    const rows: Array<{ domain: PolicyDomain; channel: PolicyChannel; level: PolicyAccess }> = [];
    for (const domain of domains) {
      for (const channel of channels) {
        rows.push({ domain, channel, level: policy[channel][domain] });
      }
    }
    return rows;
  };

  const formatAgentSettingsForUi = (s: { record_writes: string; external_http: string; delete_always_confirms: boolean }) => ({
    ...s,
    record_edits: s.record_writes === 'always_allow' ? 'auto_run' : 'ask',
    external_calls: s.external_http === 'always_allow' ? 'auto_approve' : 'ask',
    delete_always_confirms: true,
  });

  const formatCapturePolicyForUi = (p: EffectiveCapturePolicy) => ({
    mailbox_key: p.mailbox_key,
    capture_mode: p.capture_mode,
    mode: p.capture_mode === 'on_outbound' ? 'on_outreach' : p.capture_mode,
    source: p.source,
    exclusion_categories_json: p.exclusion_categories_json,
    exclusion_categories: p.exclusion_categories_json.map((cat) => ({
      ...cat,
      label: cat.name,
      is_custom: !['cold_sales_pitches', 'mass_advertising', 'promotional_events', 'personal', 'automated_noise'].includes(cat.slug),
    })),
  });

  const restoreDeletedRecordForActor = async (ctx: ActorContext, objectSlug: string, recordId: string) => {
    const [wsPolicy, rbacPolicy] = await Promise.all([v23.getWorkspacePolicy(ctx), resolveActorPolicy(ctx)]);
    assertChannelPolicyAllowed(wsPolicy, ctx, 'deletion');
    assertObjectAccess(rbacPolicy, objectSlug, 'update');
    const restored = await mutateWithRecordEvent(events, ctx.orgId, 'crm_record_restored',
      beforeCommit => v23.restoreDeletedRecord(ctx, objectSlug, recordId, beforeCommit),
      () => ({ object_slug: objectSlug, record_id: recordId }),
    );
    return { restored: true, ...restored };
  };

  const restoreExcludedActivityForActor = async (ctx: ActorContext, id: string) => {
    const restored = await v23.restoreExcludedActivity(ctx, id);
    const payload = (restored.payload_json ?? {}) as Record<string, unknown>;
    if (typeof payload.object_slug === 'string' && typeof payload.record_id === 'string') {
      await cfg.repo
        .createActivity(ctx, {
          object_slug: payload.object_slug,
          record_id: payload.record_id,
          kind: restored.source_kind === 'email' ? 'email' : restored.source_kind === 'calendar' ? 'meeting' : 'call',
          summary: restored.subject,
          body_text: restored.snippet ?? undefined,
        })
        .catch(() => null);
    }
    return { restored: true, exclusion: restored };
  };

  const resolveConnectorBearerToken = async (
    ctx: ActorContext,
    conn: { slug: string; auth_mode: string; credential_ref: string | null },
  ): Promise<string | undefined> => {
    const ref = conn.credential_ref?.trim();
    if (conn.auth_mode === 'none' || !ref) return undefined;
    let token: string | undefined;
    if (ref.startsWith('env:')) {
      const varName = ref.slice(4).trim();
      if (!ENV_VAR_NAME_RE.test(varName) || !varName.startsWith(ALLOWED_MCP_ENV_PREFIX)) {
        throw new CrmDomainError(
          422,
          'DISALLOWED_SECRET_REF',
          `Connector env references must start with env:${ALLOWED_MCP_ENV_PREFIX}`,
        );
      }
      token = process.env[varName]?.trim() || undefined;
    } else if (ref.startsWith('connect:') || ref.startsWith('vault:')) {
      token = await oauthBroker.resolveAccessToken(ctx.orgId, ref);
    } else {
      throw new CrmDomainError(
        422,
        'DISALLOWED_SECRET_REF',
        `Unsupported connector credential_ref scheme on '${conn.slug}'`,
      );
    }
    if (!token) {
      throw new CrmDomainError(
        502,
        'CONNECTOR_CREDENTIAL_UNRESOLVED',
        `Could not resolve credential_ref for MCP connector '${conn.slug}'`,
      );
    }
    return token;
  };

  const discoverConnectorForActor = async (ctx: ActorContext, slug: string) => {
    const conn = await v23.getMcpConnector(ctx, slug);
    if (!conn) throw new CrmDomainError(404, 'CONNECTOR_NOT_FOUND', `MCP connector '${slug}' not found`);
    const bearerToken = await resolveConnectorBearerToken(ctx, conn);
    const tools = await discoverExternalMcpTools(conn.endpoint_url, {
      timeoutMs: 8000,
      bearerToken,
      fetchImpl: cfg.connectorFetch,
    });
    const updated = await v23.updateConnectorDiscoveredTools(ctx, slug, tools, 'active');
    return { connector: updated, tools, discovered_count: tools.length };
  };

  const invokeConnectorForActor = async (
    ctx: ActorContext,
    slug: string,
    toolName: string,
    args: Record<string, unknown>,
    warrantToken?: string,
  ) => {
    const conn = await v23.getMcpConnector(ctx, slug);
    if (!conn) throw new CrmDomainError(404, 'CONNECTOR_NOT_FOUND', `MCP connector '${slug}' not found`);
    const cachedTool = (Array.isArray(conn.discovered_tools_json) ? conn.discovered_tools_json : []).find(
      (t) => t.name === toolName,
    );
    const readOnly = cachedTool ? cachedTool.readOnlyHint === true : false;
    const bearerToken = await resolveConnectorBearerToken(ctx, conn);
    const res = await invokeExternalMcpTool(conn.endpoint_url, toolName, args, {
      bearerToken,
      fetchImpl: cfg.connectorFetch,
      allowWrites: conn.allow_writes,
      readOnlyHint: readOnly,
      warrantToken,
      verifyWarrant:
        !readOnly && effectiveLedger
          ? async (tok, expectedAction) => {
              const v = await effectiveLedger.verifyWarrant(tok, expectedAction, {
                target: `connector:${slug}:${toolName}`,
                subject: `org:${ctx.orgId}`,
                inputDigest: computeCanonicalInputDigest({ connector: slug, tool: toolName, arguments: args }),
              });
              return { valid: v.valid, actionId: v.actionId ?? '', reason: v.reason };
            }
          : undefined,
    });
    return { connector: slug, tool: toolName, ...res };
  };

  const generateMeetingPrepForActor = async (
    ctx: ActorContext,
    input: { object_slug: string; record_id: string; booking_id?: string; title?: string },
  ) => {
    const rbacPolicy = await resolveActorPolicy(ctx);
    assertObjectAccess(rbacPolicy, input.object_slug, 'read');
    const raw360 = await cfg.repo.getRecordContext(ctx, input.object_slug, input.record_id);
    const masked360 = filterAndMaskRecordContext(
      raw360 as Parameters<typeof filterAndMaskRecordContext>[0],
      input.object_slug,
      rbacPolicy,
      ctx.actorId,
      ctx.teamIds ?? [],
    );
    const rec = masked360.record as Record<string, unknown>;
    const rel = (masked360.related ?? {}) as Record<string, unknown>;
    const title =
      input.title?.trim() ||
      `Meeting Prep: ${String(rec.title ?? rec.name ?? (`${String(rec.first_name ?? '')} ${String(rec.last_name ?? '')}`.trim() || input.record_id))}`;
    const [priorCorrections, kbPacket, recMemories, companyMemories] = await Promise.all([
      v23.listMeetingPrepCorrections(ctx, input.object_slug, input.record_id),
      kbBridge.getContextPacket(ctx, title, { limit: 4 }).catch(() => null),
      workspace
        .listAccountMemories(ctx, { objectSlug: input.object_slug, recordId: input.record_id })
        .catch(() => []),
      rel.company && typeof rel.company === 'object' && (rel.company as Record<string, unknown>).id
        ? workspace
            .listAccountMemories(ctx, {
              objectSlug: 'company',
              recordId: String((rel.company as Record<string, unknown>).id),
            })
            .catch(() => [])
        : Promise.resolve([]),
    ]);
    const callPrepBehavior = extractViewedSkippedCallPrepContext([
      ...(Array.isArray(recMemories) ? (recMemories as Array<Record<string, unknown>>) : []),
      ...(Array.isArray(companyMemories) ? (companyMemories as Array<Record<string, unknown>>) : []),
    ]);
    const relatedPeople = (Array.isArray(rel.people) ? rel.people : []) as Array<Record<string, unknown>>;
    const rawDeals = (Array.isArray(rel.deals) ? rel.deals : []) as Array<Record<string, unknown>>;
    const dealRow = input.object_slug === 'deal' ? rec : (rawDeals[0] ?? null);
    const companyRow =
      input.object_slug === 'company'
        ? rec
        : rel.company && typeof rel.company === 'object'
          ? (rel.company as Record<string, unknown>)
          : null;
    const rawActivities = (Array.isArray(masked360.activities) ? masked360.activities : []) as Array<Record<string, unknown>>;
    const generated = await generateMeetingPrepBrief(cfg.ai, {
      meeting: { title },
      deal: dealRow
        ? {
            id: String(dealRow.id ?? input.record_id),
            title: String(dealRow.title ?? title),
            stage_slug: typeof dealRow.stage_slug === 'string' ? dealRow.stage_slug : null,
            status: typeof dealRow.status === 'string' ? dealRow.status : null,
            amount_cents:
              typeof dealRow.amount_cents === 'number' || typeof dealRow.amount_cents === 'string'
                ? dealRow.amount_cents
                : null,
            currency: typeof dealRow.currency === 'string' ? dealRow.currency : null,
            close_date: typeof dealRow.close_date === 'string' ? dealRow.close_date : null,
          }
        : null,
      company: companyRow
        ? {
            id: String(companyRow.id ?? input.record_id),
            name: String(companyRow.name ?? title),
            domain_norm: typeof companyRow.domain_norm === 'string' ? companyRow.domain_norm : null,
            industry: typeof companyRow.industry === 'string' ? companyRow.industry : null,
            lifecycle_stage: typeof companyRow.lifecycle_stage === 'string' ? companyRow.lifecycle_stage : null,
            arr_cents:
              typeof companyRow.arr_cents === 'number' || typeof companyRow.arr_cents === 'string'
                ? companyRow.arr_cents
                : null,
          }
        : null,
      attendees: relatedPeople.map((p) => ({
        id: typeof p.id === 'string' ? p.id : null,
        first_name: typeof p.first_name === 'string' ? p.first_name : null,
        last_name: typeof p.last_name === 'string' ? p.last_name : null,
        email: typeof p.primary_email_norm === 'string' ? p.primary_email_norm : null,
        title: typeof p.title === 'string' ? p.title : null,
        relationship_score: typeof p.relationship_score === 'number' ? p.relationship_score : null,
      })),
      recentActivities: rawActivities.slice(0, 12).map((a) => ({
        id: typeof a.id === 'string' ? a.id : null,
        kind: String(a.kind ?? 'activity'),
        summary: String(a.summary ?? ''),
        body_text: typeof a.body_text === 'string' ? a.body_text : null,
        occurred_at: String(a.occurred_at ?? new Date().toISOString()),
      })),
      knowledge: (kbPacket?.sources ?? []).map((s) => ({
        id: s.ref,
        title: s.title,
        excerpt: s.excerpt,
        kind: s.ref.startsWith('skills/') ? 'skill' : 'knowledge',
        status: 'active',
        href: null,
      })),
      priorCorrections,
    });
    let enrichedBriefMarkdown = generated.brief_markdown;
    const enrichedTalkingPoints = [...generated.talking_points];
    const enrichedRiskFlags = [...(generated.risk_flags as unknown as Array<Record<string, unknown>>)];
    if (callPrepBehavior) {
      const behaviorLines: string[] = ['', '### Website Behavior & Attribution (Call Prep)'];
      if (callPrepBehavior.gtmTier || callPrepBehavior.latestScore !== null) {
        const tierText = callPrepBehavior.gtmTier ? callPrepBehavior.gtmTier.replace('_', ' ').toUpperCase() : 'Scored';
        behaviorLines.push(
          `- **Qualification:** ${tierText}${callPrepBehavior.latestScore !== null ? ` (${callPrepBehavior.latestScore}/100)` : ''}`,
        );
      }
      if (callPrepBehavior.selfReportedSource) {
        behaviorLines.push(`- **Self-Reported Source:** ${callPrepBehavior.selfReportedSource}`);
      }
      if (callPrepBehavior.viewedPaths.length > 0) {
        behaviorLines.push(`- **Viewed Pages:** ${callPrepBehavior.viewedPaths.join(', ')}`);
      }
      if (callPrepBehavior.skippedPaths.length > 0) {
        behaviorLines.push(`- **Skipped Key Pages:** ${callPrepBehavior.skippedPaths.join(', ')}`);
        enrichedTalkingPoints.unshift(
          `Proactively cover unvisited buyer pages (${callPrepBehavior.skippedPaths.slice(0, 3).join(', ')}) during the call.`,
        );
      }
      if (callPrepBehavior.stuckSignal) {
        behaviorLines.push(`- **Friction / Stuck Signal:** ${callPrepBehavior.stuckSignal}`);
        enrichedRiskFlags.unshift({
          code: 'web_friction_stuck',
          label: callPrepBehavior.stuckSignal,
          severity: 'medium',
        });
      }
      enrichedBriefMarkdown = `${generated.brief_markdown}\n${behaviorLines.join('\n')}`;
    }

    const saved = await v23.upsertMeetingPrep(ctx, {
      booking_id: input.booking_id ?? null,
      object_slug: input.object_slug,
      record_id: input.record_id,
      title: generated.title,
      brief_markdown: enrichedBriefMarkdown,
      attendees: generated.attendees as unknown as Array<Record<string, unknown>>,
      talking_points: enrichedTalkingPoints,
      risk_flags: enrichedRiskFlags,
      kb_sources: generated.kb_sources as unknown as Array<Record<string, unknown>>,
      generated_by: generated.ai_meta.provider,
    });
    return {
      prep: {
        ...saved,
        sources: saved.kb_sources_json,
      },
      ai_meta: generated.ai_meta,
    };
  };

  const assertThreadReadable = async (ctx: ActorContext, rawThreadKey: string) => {
    const recordParsed = normalizeThreadKey(rawThreadKey);
    let parsed: { threadKey: string; objectSlug: string; recordId: string };
    if (recordParsed) {
      parsed = recordParsed;
    } else {
      const mbParsed = parseMailboxThreadKey(rawThreadKey);
      if (!mbParsed) {
        throw new CrmDomainError(
          422,
          'INVALID_THREAD_KEY',
          "threadKey must be formatted as '<object_slug>:<record_uuid>' or 'mailbox:<mailbox_uuid>:thread:<provider_thread_id>'",
        );
      }
      const res = await withOrgReadQuery<{
        object_slug: string | null;
        record_id: string | null;
        person_id: string | null;
        company_id: string | null;
      }>(
        cfg.repo.pool,
        ctx.orgId,
        `SELECT a.object_slug, a.record_id, e.person_id, e.company_id
         FROM public.crm_mailbox_sync_events e
         LEFT JOIN public.crm_activities a ON a.id = e.activity_id
         WHERE e.mailbox_id = $1::uuid AND e.provider_thread_id = $2
         ORDER BY e.occurred_at DESC, e.id DESC
         LIMIT 1`,
        [mbParsed.mailboxId, mbParsed.providerThreadId],
      );
      const row = res.rows[0];
      const objectSlug = row?.object_slug ?? (row?.person_id ? 'person' : row?.company_id ? 'company' : null);
      const recordId = row?.record_id ?? row?.person_id ?? row?.company_id ?? null;
      if (!objectSlug || !recordId) {
        throw new CrmDomainError(404, 'THREAD_NOT_FOUND', `Inbox thread '${mbParsed.threadKey}' not found`);
      }
      parsed = { threadKey: mbParsed.threadKey, objectSlug, recordId };
    }
    const policy = await resolveActorPolicy(ctx);
    assertObjectAccess(policy, parsed.objectSlug, 'read');
    const rec = await cfg.repo.getRecord(ctx, parsed.objectSlug, parsed.recordId);
    if (!matchesRowScope(rec.record, policy, parsed.objectSlug, ctx.actorId, ctx.teamIds ?? [])) {
      throw new CrmDomainError(403, 'RBAC_DENIED', 'You do not have access to this inbox thread');
    }
    return { parsed, policy, record: rec.record };
  };

  const updateInboxThreadStateForActor = async (
    ctx: ActorContext,
    rawThreadKey: string,
    input: {
      status?: 'open' | 'snoozed' | 'closed';
      assignee_actor_id?: string | null;
      priority?: 'normal' | 'high' | 'urgent';
      snoozed_until?: string | null;
      tags?: string[];
    },
  ) => {
    if (ctx.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot update inbox thread state');
    }
    const { parsed } = await assertThreadReadable(ctx, rawThreadKey);
    const state = await v22.upsertThreadState(ctx, {
      thread_key: parsed.threadKey,
      object_slug: parsed.objectSlug,
      record_id: parsed.recordId,
      status: input.status,
      assignee_actor_id: input.assignee_actor_id,
      priority: input.priority,
      snoozed_until: input.snoozed_until,
      tags: input.tags,
    });
    if (input.assignee_actor_id && input.assignee_actor_id !== ctx.actorId) {
      await notifyAndBroadcast(ctx, {
        recipient_actor_id: input.assignee_actor_id,
        kind: 'mention',
        title: `Inbox thread assigned to you`,
        body: `${ctx.actorId} assigned ${parsed.threadKey} to you (${state.status}, ${state.priority} priority).`,
        object_slug: parsed.objectSlug,
        record_id: parsed.recordId,
        href: '/inbox',
      });
    }
    await events.emit(ctx.orgId, 'crm_inbox_thread_updated', {
      thread_key: parsed.threadKey,
      status: state.status,
      assignee_actor_id: state.assignee_actor_id,
      priority: state.priority,
    });
    return { state };
  };

  const addInboxThreadNoteForActor = async (
    ctx: ActorContext,
    rawThreadKey: string,
    input: { body_text: string; author_name?: string },
  ) => {
    if (ctx.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot add internal inbox notes');
    }
    const { parsed } = await assertThreadReadable(ctx, rawThreadKey);
    const note = await v22.addThreadNote(ctx, {
      thread_key: parsed.threadKey,
      body_text: input.body_text,
      author_name: input.author_name ?? ctx.actorId,
    });
    const mentions = Array.isArray(note.mentions_json) ? note.mentions_json : [];
    for (const handle of mentions) {
      if (handle !== ctx.actorId.toLowerCase()) {
        await notifyAndBroadcast(ctx, {
          recipient_actor_id: handle,
          kind: 'mention',
          title: `${input.author_name ?? ctx.actorId} mentioned you in an internal inbox note`,
          body: input.body_text.slice(0, 220),
          object_slug: parsed.objectSlug,
          record_id: parsed.recordId,
          href: '/inbox',
        });
      }
    }
    return { note, mentions };
  };

  const draftInboxCopilotForActor = async (
    ctx: ActorContext,
    rawThreadKey: string,
    input: { tone?: InboxCopilotTone; instruction?: string },
  ) => {
    const { parsed, record } = await assertThreadReadable(ctx, rawThreadKey);
    const [threads, notes] = await Promise.all([
      mcpRuntime.listInboxThreads(ctx, { limit: 100 }),
      v22.listThreadNotes(ctx, parsed.threadKey),
    ]);
    const thread = threads.find((t) => t.thread_key === parsed.threadKey);
    let companyName: string | null = null;
    if (parsed.objectSlug === 'company') {
      companyName = String(record.name ?? '') || null;
    } else if (record.company_id) {
      const comp = await cfg.repo.getRecord(ctx, 'company', String(record.company_id)).catch(() => null);
      companyName = comp ? String(comp.record.name ?? '') || null : null;
    }
    const draft = await draftInboxCopilotReply(cfg.ai, {
      threadKey: parsed.threadKey,
      objectSlug: parsed.objectSlug,
      recordId: parsed.recordId,
      recordTitle:
        thread?.record_title ??
        String(
          record.title ??
            record.name ??
            (`${String(record.first_name ?? '')} ${String(record.last_name ?? '')}`.trim() || parsed.threadKey),
        ),
      contactEmail: thread?.contact_email ?? (typeof record.primary_email_norm === 'string' ? record.primary_email_norm : null),
      contactName:
        parsed.objectSlug === 'person'
          ? `${String(record.first_name ?? '')} ${String(record.last_name ?? '')}`.trim() || null
          : null,
      companyName,
      dealStage: parsed.objectSlug === 'deal' && typeof record.stage_slug === 'string' ? record.stage_slug : null,
      dealAmountCents:
        parsed.objectSlug === 'deal' && Number.isFinite(Number(record.amount_cents))
          ? Number(record.amount_cents)
          : null,
      latestSubject: thread?.latest_subject ?? `Update on ${String(record.title ?? record.name ?? parsed.objectSlug)}`,
      messages: (thread?.messages ?? []).map((m) => ({
        direction: m.direction,
        summary: m.summary,
        body_text: m.body_text ?? null,
        occurred_at: String(m.occurred_at),
      })),
      internalNotes: notes.map((n) => ({
        author_actor_id: n.author_actor_id,
        author_name: n.author_name,
        body_text: n.body_text,
        created_at: new Date(n.created_at).toISOString(),
      })),
      tone: input.tone,
      instruction: input.instruction ?? null,
      senderName: ctx.actorId,
    });
    return { draft };
  };

  // Global error handler translating domain/kernel/mail/Zod errors cleanly with agent remediation hints
  app.onError((err, c) => {
    if (err instanceof CrmDomainError) {
      const remediation = buildErrorRemediation(err.code, err.details);
      return c.json(
        {
          ok: false,
          error: {
            code: err.code,
            message: err.message,
            details: err.details,
            ...(remediation ? { remediation } : {}),
          },
        },
        err.status as 400 | 403 | 404 | 409 | 422 | 429 | 502 | 503,
      );
    }
    if (err instanceof CsvMalformedError) {
      return c.json(
        {
          ok: false,
          error: {
            code: err.code,
            message: err.message,
            ...(err.details ? { details: err.details } : {}),
          },
        },
        422,
      );
    }
    if (err instanceof RbacDeniedError) {
      return c.json(
        {
          ok: false,
          error: { code: err.code, message: err.message, details: err.fields.length ? { fields: err.fields } : undefined },
        },
        403,
      );
    }
    if (err instanceof MailPolicyError) {
      return c.json({ ok: false, error: { code: err.code, message: err.message } }, 403);
    }
    if (err instanceof KernelError) {
      return c.json({ ok: false, error: { code: err.code, message: err.message } }, 400);
    }
    if (err && typeof err === 'object' && 'name' in err && err.name === 'ZodError') {
      return c.json({ ok: false, error: { code: 'INVALID_REQUEST', message: err.message } }, 422);
    }
    if (err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === '23505') {
      const remediation = buildErrorRemediation('DUPLICATE_RECORD');
      return c.json(
        {
          ok: false,
          error: {
            code: 'DUPLICATE_RECORD',
            message: 'A record with that unique email or domain already exists in this organization.',
            ...(remediation ? { remediation } : {}),
          },
        },
        409,
      );
    }
    return c.json(
      { ok: false, error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : 'Internal error' } },
      500,
    );
  });

  app.get('/healthz', (c) =>
    c.json({
      ok: true,
      service: 'archway-crm-api',
      version: '2.7.0',
      ai: {
        configured: Boolean(cfg.ai?.configured),
        provider: cfg.ai?.provider ?? 'deterministic',
        model: cfg.ai?.model ?? 'rule-engine-v1',
      },
      oauth: oauthBroker.getStatus(),
      ...(shadow?.enabled ? { shadow_mode: true } : {}),
    }),
  );
  app.get('/readyz', async (c) => {
    c.header('cache-control', 'no-store');
    try {
      if (cfg.checkReady) {
        const ready = await cfg.checkReady();
        if (!ready) {
          return c.json({ ok: false, ready: false }, 503);
        }
      } else {
        const pool = cfg.repo.pool as Partial<{
          query: (sql: string) => Promise<unknown>;
          connect: () => Promise<{ query: (sql: string) => Promise<unknown>; release: () => void }>;
        }> | undefined;
        if (pool && typeof pool.query === 'function') {
          await pool.query('SELECT 1');
        } else if (pool && typeof pool.connect === 'function') {
          const client = await pool.connect();
          try {
            await client.query('SELECT 1');
          } finally {
            client.release();
          }
        }
      }
      return c.json({ ok: true, ready: true }, 200);
    } catch {
      return c.json({ ok: false, ready: false }, 503);
    }
  });
  const resolveOrigin = (rawUrl: string, headers: Headers) => {
    if (cfg.publicBaseUrl) return cfg.publicBaseUrl.replace(/\/+$/, '');
    const reqUrl = new URL(rawUrl);
    const fwdProto = headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    const proto = fwdProto === 'https' || fwdProto === 'http' ? `${fwdProto}:` : reqUrl.protocol;
    const fwdHost = headers.get('x-forwarded-host')?.split(',')[0]?.trim();
    const host = fwdHost && /^[a-zA-Z0-9.-]+(:\d+)?$/.test(fwdHost) ? fwdHost : reqUrl.host;
    return `${proto}//${host}`;
  };
  const discoveryCache = new Map<
    string,
    { openapi: string; openapiEtag: string; card: string; cardEtag: string; llms: string; llmsEtag: string; llmsFull: string; llmsFullEtag: string }
  >();
  const getCachedDiscovery = (origin: string) => {
    const hit = discoveryCache.get(origin);
    if (hit) return hit;
    if (discoveryCache.size >= 32) {
      const oldest = discoveryCache.keys().next().value;
      if (oldest !== undefined) discoveryCache.delete(oldest);
    }
    const specObj = buildCrmOpenApiSpec(origin) as {
      paths?: Record<string, Record<string, { summary?: string; tags?: string[] }>>;
    };
    const openapi = JSON.stringify(specObj);
    const card = JSON.stringify(buildAgentCard(origin, cfg.appBaseUrl));
    const llms = buildLlmsTxt(origin);
    const llmsFull = buildLlmsFullTxt(origin, CRM_MCP_TOOLS, specObj.paths ?? {});
    const tag = (body: string) => `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"`;
    const entry = {
      openapi,
      openapiEtag: tag(openapi),
      card,
      cardEtag: tag(card),
      llms,
      llmsEtag: tag(llms),
      llmsFull,
      llmsFullEtag: tag(llmsFull),
    };
    discoveryCache.set(origin, entry);
    return entry;
  };
  const sendCachedDiscovery = (
    reqUrl: string,
    headers: Headers,
    kind: 'openapi' | 'card' | 'llms' | 'llmsFull',
    contentType: string,
  ) => {
    const d = getCachedDiscovery(resolveOrigin(reqUrl, headers));
    const body = kind === 'openapi' ? d.openapi : kind === 'card' ? d.card : kind === 'llms' ? d.llms : d.llmsFull;
    const etag =
      kind === 'openapi' ? d.openapiEtag : kind === 'card' ? d.cardEtag : kind === 'llms' ? d.llmsEtag : d.llmsFullEtag;
    const cacheHeaders = {
      'content-type': contentType,
      'cache-control': 'public, max-age=300, s-maxage=300',
      etag,
    };
    const inm = headers.get('if-none-match');
    const stripWeak = (v: string) => v.trim().replace(/^W\//i, '');
    const etagMatched = Boolean(
      inm &&
        inm
          .split(',')
          .some((candidate) => candidate.trim() === '*' || stripWeak(candidate) === stripWeak(etag)),
    );
    if (etagMatched) {
      return new Response(null, { status: 304, headers: cacheHeaders });
    }
    return new Response(body, { status: 200, headers: cacheHeaders });
  };
  app.get('/v1/openapi.json', (c) =>
    sendCachedDiscovery(c.req.url, c.req.raw.headers, 'openapi', 'application/json; charset=utf-8'),
  );
  app.get('/v1/agent-card.json', (c) =>
    sendCachedDiscovery(c.req.url, c.req.raw.headers, 'card', 'application/json; charset=utf-8'),
  );
  app.get('/.well-known/agent-card.json', (c) =>
    sendCachedDiscovery(c.req.url, c.req.raw.headers, 'card', 'application/json; charset=utf-8'),
  );
  app.get('/v1/llms.txt', (c) =>
    sendCachedDiscovery(c.req.url, c.req.raw.headers, 'llms', 'text/plain; charset=utf-8'),
  );
  app.get('/llms.txt', (c) =>
    sendCachedDiscovery(c.req.url, c.req.raw.headers, 'llms', 'text/plain; charset=utf-8'),
  );
  app.get('/v1/llms-full.txt', (c) =>
    sendCachedDiscovery(c.req.url, c.req.raw.headers, 'llmsFull', 'text/markdown; charset=utf-8'),
  );
  app.get('/llms-full.txt', (c) =>
    sendCachedDiscovery(c.req.url, c.req.raw.headers, 'llmsFull', 'text/markdown; charset=utf-8'),
  );
  const docsHtml = renderOpenApiDocsHtml('/v1/openapi.json', cfg.appBaseUrl);
  const sendDocsHtml = () =>
    new Response(docsHtml, {
      status: 200,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'content-security-policy':
          "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:",
      },
    });
  app.get('/v1/docs', () => sendDocsHtml());
  app.get('/docs', (c) => c.redirect('/v1/docs', 302));
  app.get('/v1/extensions/manifest', (c) => c.json(loadCrmFlowExtensionManifest()));
  app.get('/v1/extensions/templates', (c) => c.json({ ok: true, templates: loadCrmFlowTemplates() }));

  // Fail-closed authentication middleware for all /v1/* mutations and reads
  // Public signed-token routes (/v1/public/* and /v1/mail/inbound/bcc) verify HMAC signatures before any DB access.
  app.use('/v1/*', async (c, next) => {
    const isUnauthPublicOrWebhook =
      c.req.path === '/v1/auth/standalone/status' ||
      c.req.path === '/v1/auth/standalone/setup' ||
      c.req.path === '/v1/auth/standalone/login' ||
      c.req.path === '/v1/mail/inbound/bcc' ||
      c.req.path === '/v1/mail/inbound/reply' ||
      c.req.path === '/v1/mail/webhooks/resend' ||
      c.req.path === '/v1/commerce/payments/webhook' ||
      c.req.path === '/v1/oauth/google/callback' ||
      c.req.path === '/v1/oauth/microsoft/callback' ||
      c.req.path.startsWith('/v1/public/');

    if (isUnauthPublicOrWebhook) {
      const nowMs = Date.now();
      const windowStart = Math.floor(nowMs / RATE_WINDOW_MS) * RATE_WINDOW_MS;
      const ipKey = extractClientIp(c);
      let ipBucket = publicIpRateBuckets.get(ipKey);
      if (!ipBucket) {
        if (publicIpRateBuckets.size >= MAX_RATE_BUCKET_ORGS) {
          const oldest = publicIpRateBuckets.keys().next().value;
          if (oldest !== undefined) publicIpRateBuckets.delete(oldest);
        }
        ipBucket = { windowStart, count: 0, prevCount: 0 };
        publicIpRateBuckets.set(ipKey, ipBucket);
      } else if (ipBucket.windowStart !== windowStart) {
        ipBucket.prevCount = ipBucket.windowStart === windowStart - RATE_WINDOW_MS ? ipBucket.count : 0;
        ipBucket.windowStart = windowStart;
        ipBucket.count = 0;
      }
      const elapsedFraction = (nowMs - windowStart) / RATE_WINDOW_MS;
      const effectiveCount = ipBucket.prevCount * (1 - elapsedFraction) + ipBucket.count;
      if (effectiveCount >= publicRateLimitRpm) {
        c.header('Retry-After', '60');
        return c.json(
          {
            ok: false,
            error: {
              code: 'PUBLIC_RATE_LIMIT_EXCEEDED',
              message: `Public endpoint rate limit exceeded (${publicRateLimitRpm} requests/min)`,
            },
          },
          429,
        );
      }
      ipBucket.count += 1;
      return next();
    }

    if (
      c.req.path === '/v1/openapi.json' ||
      c.req.path === '/v1/agent-card.json' ||
      c.req.path === '/v1/llms.txt' ||
      c.req.path === '/v1/llms-full.txt' ||
      c.req.path === '/v1/docs' ||
      c.req.path === '/v1/extensions/manifest' ||
      c.req.path === '/v1/extensions/templates'
    ) {
      return next();
    }

    const authHeader = c.req.header('authorization') ?? '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Missing Bearer token' } }, 401);
    }

    let actor: ActorContext | null = null;
    let authMeta: RequestAuthMeta | undefined;
    const channelHeader = c.req.header('x-archway-channel');
    const sourceKind: ActorContext['sourceKind'] = channelHeader === 'in_app' ? 'ui' : 'api';
    const allowStandaloneFallback =
      !cfg.auth.consoleAuth ||
      cfg.auth.allowStandaloneFallback === true ||
      process.env.ARCHWAY_CRM_ALLOW_STANDALONE_FALLBACK === '1';
    if (token.startsWith('acrm_usr.')) {
      if (!allowStandaloneFallback || !standaloneAuthRepo) {
        return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Standalone user authentication is disabled' } }, 401);
      }
      const userAuth = await authenticateStandaloneUserBearer(token, {
        signingSecret: standaloneAuthSecret,
        repo: standaloneAuthRepo,
        requestedOrgHeader: c.req.header('x-archway-org-id'),
        sourceKind,
      });
      if (!userAuth.ok) {
        return c.json({ ok: false, error: { code: userAuth.code, message: userAuth.message } }, userAuth.status);
      }
      actor = userAuth.actor;
      authMeta = userAuth.meta;
    } else if (token.startsWith('acrm_ag.')) {
      const agentAuth = await enterprise.authenticateAgentToken(token);
      if (!agentAuth.ok) {
        const status = agentAuth.code === 'AGENT_KILLED' || agentAuth.code === 'AGENT_PAUSED' ? 403 : 401;
        return c.json({ ok: false, error: { code: agentAuth.code, message: agentAuth.message } }, status);
      }
      actor = agentAuth.actor;
      authMeta = { mode: 'agent', name: agentAuth.actor.agentPrincipal?.slug ?? agentAuth.actor.actorId };
    } else if (token.startsWith('crm_scim_') && c.req.path.startsWith('/v1/scim/v2/')) {
      const scimOrgId = c.req.header('x-archway-org-id') ?? cfg.auth.defaultOrgId ?? '';
      if (scimOrgId && cfg.repo.pool) {
        const verifiedScim = await v24.verifyScimToken(scimOrgId, token).catch(() => null);
        if (verifiedScim) {
          c.set('scimScopes', verifiedScim.scopes);
          actor = {
            orgId: scimOrgId,
            actorId: `scim:${verifiedScim.id}`,
            actorKind: 'sync',
            sourceKind: 'api',
            role: 'admin',
            teamIds: [],
          };
          authMeta = { mode: 'scim', name: `scim:${verifiedScim.id}` };
        }
      }
    } else if (cfg.auth.verifyToken) {
      actor = await cfg.auth.verifyToken(token, c.req.raw.headers);
      if (actor) authMeta = { mode: 'custom', name: actor.actorId };
    } else if (cfg.auth.consoleAuth) {
      const verified = await verifyConsoleJwt(token, cfg.auth.consoleAuth);
      if (verified.ok) {
        actor = {
          orgId: verified.orgId,
          actorId: verified.subject,
          actorKind: 'person',
          sourceKind,
          role: verified.crmRole,
          teamIds: [],
        };
        authMeta = { mode: 'console_jwt', email: verified.email ?? null, name: verified.name ?? verified.subject };
      }
    }
    if (
      !actor &&
      allowStandaloneFallback &&
      cfg.auth.standaloneToken &&
      timingSafeTokenEqual(token, cfg.auth.standaloneToken)
    ) {
      const orgId = c.req.header('x-archway-org-id') ?? cfg.auth.defaultOrgId ?? 'org_demo';
      const roleHeader = c.req.header('x-archway-role');
      const role: ActorContext['role'] =
        roleHeader === 'rep' || roleHeader === 'read_only' ? roleHeader : 'admin';
      const actorId = c.req.header('x-archway-actor-id') ?? 'standalone_operator';
      const teamIdsHeader = c.req.header('x-archway-team-ids');
      const teamIds = teamIdsHeader ? teamIdsHeader.split(',').map((s) => s.trim()).filter(Boolean) : [];
      actor = {
        orgId,
        actorId,
        actorKind: 'person',
        sourceKind,
        role,
        teamIds,
      };
      authMeta = { mode: 'standalone_token', name: actorId };
    }

    if (!actor) {
      return c.json({ ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid Bearer token' } }, 401);
    }

    // Agent principal defense-in-depth guards across REST + MCP
    if (actor.agentPrincipal) {
      const p = c.req.path;
      const isMutationMethod = c.req.method !== 'GET' && c.req.method !== 'HEAD';
      const isGovernanceAdminPath =
        p.startsWith('/v1/webhooks') ||
        p.startsWith('/v1/agents/principals') ||
        p === '/v1/agents/kill-switch' ||
        p === '/v1/governance/bootstrap' ||
        p.startsWith('/v1/governance/bootstrap/') ||
        p.startsWith('/v1/admin') ||
        p.startsWith('/v1/scim/') ||
        p.startsWith('/v1/warrants') ||
        p === '/v1/ops' ||
        p.startsWith('/v1/ops/') ||
        p.startsWith('/v1/auth/standalone/users') ||
        p === '/v1/config' ||
        p.startsWith('/v1/config/');
      if (isGovernanceAdminPath) {
        return c.json(
          {
            ok: false,
            error: {
              code: 'AGENT_ADMIN_FORBIDDEN',
              message: 'Agent principals cannot manage webhooks, agent keys, kill switch, governance bootstrap, or org admin settings',
            },
          },
          403,
        );
      }

      const isReadOnlyPost =
        c.req.method === 'POST' &&
        (p === '/v1/mcp' ||
          p === '/v1/agents/simulate' ||
          p === '/v1/search/hybrid' ||
          p === '/v1/nl-filter' ||
          p === '/v1/quotes/price-preview' ||
          // Exact routes: a caller chooses the last segment of many mutation paths.
          p === '/v1/analytics/query' ||
          /^\/v1\/objects\/[^/]+\/query$/.test(p));

      if (actor.agentPrincipal.autonomyRung === 'shadow_mode' && isMutationMethod && !isReadOnlyPost) {
        return c.json(
          {
            ok: false,
            error: {
              code: 'SHADOW_MODE_ONLY',
              message: `Agent '${actor.agentPrincipal.slug}' is in shadow_mode; use /v1/agents/simulate or /v1/mcp with explicitly granted tools (such as crm_queue_proposal). Writes require /v1/mcp, not REST`,
              remediation: buildErrorRemediation('SHADOW_MODE_ONLY'),
            },
          },
          403,
        );
      }

      // REST has no per-tool policy, so agents write through /v1/mcp.
      if (isMutationMethod && !isReadOnlyPost) {
        return c.json(
          {
            ok: false,
            error: {
              code: 'AGENT_SCOPED_TO_MCP',
              message: `Agent '${actor.agentPrincipal.slug}' must execute mutations through /v1/mcp`,
              remediation: buildErrorRemediation('AGENT_SCOPED_TO_MCP'),
            },
          },
          403,
        );
      }

      let chargesMutationBudget = isMutationMethod && !isReadOnlyPost;
      if (c.req.method === 'POST' && p === '/v1/mcp') {
        const rpcBody = (await c.req.raw.clone().json().catch(() => null)) as
          | { method?: unknown; params?: { name?: unknown } }
          | null;
        const rpcMethod = typeof rpcBody?.method === 'string' ? rpcBody.method : '';
        if (MCP_READ_ONLY_RPC_METHODS.has(rpcMethod) || rpcMethod.startsWith('notifications/')) {
          chargesMutationBudget = false;
        } else if (rpcMethod === 'tools/call') {
          const toolName = typeof rpcBody?.params?.name === 'string' ? rpcBody.params.name : '';
          chargesMutationBudget = !isMcpToolReadOnly(toolName);
        } else {
          chargesMutationBudget = true;
        }
      }

      // Per-agent hourly mutation budget guard + live observability headers.
      // Uses atomic PostgreSQL counters across API processes/restarts when PG is active,
      // with an in-memory fallback only for unit/fixture repos without a Postgres pool.
      if (hasLivePostgresPool) {
        if (chargesMutationBudget) {
          const budget = await consumeAgentMutationBudget(
            { pool: cfg.repo.pool, orgId: actor.orgId },
            {
              principalId: actor.agentPrincipal.id,
              maxPerHour: actor.agentPrincipal.maxMutationsPerHour,
            },
          );
          c.header('X-Agent-Slug', actor.agentPrincipal.slug);
          c.header('X-Agent-Autonomy-Rung', actor.agentPrincipal.autonomyRung);
          c.header('X-Agent-Mutations-Limit', String(budget.limit));
          c.header('X-Agent-Mutations-Remaining', String(budget.remaining));
          c.header('X-Agent-Mutations-Reset', budget.resetAt);
          if (!budget.allowed) {
            return c.json(
              {
                ok: false,
                error: {
                  code: 'AGENT_BUDGET_EXCEEDED',
                  message: `Agent '${actor.agentPrincipal.slug}' exceeded ${budget.limit} mutations/hour`,
                  details: { reset_at: budget.resetAt },
                  remediation: buildErrorRemediation('AGENT_BUDGET_EXCEEDED'),
                },
              },
              429,
            );
          }
        } else {
          const usage = await getAgentMutationBudgetUsage(
            { pool: cfg.repo.pool, orgId: actor.orgId },
            {
              principalId: actor.agentPrincipal.id,
              maxPerHour: actor.agentPrincipal.maxMutationsPerHour,
            },
          );
          c.header('X-Agent-Slug', actor.agentPrincipal.slug);
          c.header('X-Agent-Autonomy-Rung', actor.agentPrincipal.autonomyRung);
          c.header('X-Agent-Mutations-Limit', String(usage.limit));
          c.header('X-Agent-Mutations-Remaining', String(usage.remaining));
          c.header('X-Agent-Mutations-Reset', usage.resetAt);
        }
      } else if (agentMutationBuckets) {
        const hourStart = Math.floor(Date.now() / AGENT_HOUR_MS) * AGENT_HOUR_MS;
        const resetAt = new Date(hourStart + AGENT_HOUR_MS).toISOString();
        const bucketKey = `${actor.orgId}:${actor.agentPrincipal.id}`;
        let ab = agentMutationBuckets.get(bucketKey);
        if (!ab || ab.windowStart !== hourStart) {
          if (agentMutationBuckets.size >= MAX_RATE_BUCKET_ORGS) {
            const oldest = agentMutationBuckets.keys().next().value;
            if (oldest !== undefined) agentMutationBuckets.delete(oldest);
          }
          ab = { windowStart: hourStart, count: 0 };
          agentMutationBuckets.set(bucketKey, ab);
        }
        if (chargesMutationBudget) {
          if (ab.count >= actor.agentPrincipal.maxMutationsPerHour) {
            c.header('X-Agent-Slug', actor.agentPrincipal.slug);
            c.header('X-Agent-Autonomy-Rung', actor.agentPrincipal.autonomyRung);
            c.header('X-Agent-Mutations-Limit', String(actor.agentPrincipal.maxMutationsPerHour));
            c.header('X-Agent-Mutations-Remaining', '0');
            c.header('X-Agent-Mutations-Reset', resetAt);
            return c.json(
              {
                ok: false,
                error: {
                  code: 'AGENT_BUDGET_EXCEEDED',
                  message: `Agent '${actor.agentPrincipal.slug}' exceeded ${actor.agentPrincipal.maxMutationsPerHour} mutations/hour`,
                  details: { reset_at: resetAt },
                  remediation: buildErrorRemediation('AGENT_BUDGET_EXCEEDED'),
                },
              },
              429,
            );
          }
          ab.count += 1;
        }
        c.header('X-Agent-Slug', actor.agentPrincipal.slug);
        c.header('X-Agent-Autonomy-Rung', actor.agentPrincipal.autonomyRung);
        c.header('X-Agent-Mutations-Limit', String(actor.agentPrincipal.maxMutationsPerHour));
        c.header(
          'X-Agent-Mutations-Remaining',
          String(Math.max(0, actor.agentPrincipal.maxMutationsPerHour - ab.count)),
        );
        c.header('X-Agent-Mutations-Reset', resetAt);
      }
    }

    // Per-org O(1) bounded two-window sliding rate limit (60s window backed by cached crm_org_quotas.api_rpm_limit)
    const nowMs = Date.now();
    const windowStart = Math.floor(nowMs / RATE_WINDOW_MS) * RATE_WINDOW_MS;
    let bucket = orgRateBuckets.get(actor.orgId);
    if (!bucket) {
      if (orgRateBuckets.size >= MAX_RATE_BUCKET_ORGS) {
        const oldest = orgRateBuckets.keys().next().value;
        if (oldest !== undefined) orgRateBuckets.delete(oldest);
      }
      bucket = { windowStart, count: 0, prevCount: 0 };
      orgRateBuckets.set(actor.orgId, bucket);
    } else if (bucket.windowStart !== windowStart) {
      bucket.prevCount = bucket.windowStart === windowStart - RATE_WINDOW_MS ? bucket.count : 0;
      bucket.windowStart = windowStart;
      bucket.count = 0;
    }
    const elapsedFraction = (nowMs - windowStart) / RATE_WINDOW_MS;
    const effectiveCount = bucket.prevCount * (1 - elapsedFraction) + bucket.count;
    const quota = await phase4.getOrgQuotas(actor.orgId);
    if (effectiveCount >= quota.api_rpm_limit) {
      return c.json(
        {
          ok: false,
          error: {
            code: 'RATE_LIMIT_EXCEEDED',
            message: `Org '${actor.orgId}' exceeded ${quota.api_rpm_limit} requests/min`,
          },
        },
        429,
      );
    }
    bucket.count += 1;

    c.set('actor', actor);
    if (authMeta) c.set('authMeta', authMeta);

    const idemKey = c.req.header('idempotency-key')?.trim();
    const isIdempotentWrite =
      Boolean(idemKey && idemKey.length <= 128) &&
      (c.req.method === 'POST' || c.req.method === 'PUT' || c.req.method === 'PATCH' || c.req.method === 'DELETE') &&
      c.req.path !== '/v1/mcp' &&
      c.req.path !== '/v1/agent/ask/stream' &&
      !c.req.path.endsWith('/query') &&
      !c.req.path.endsWith('/export.csv') &&
      c.req.path !== '/v1/search/hybrid' &&
      c.req.path !== '/v1/nl-filter' &&
      c.req.path !== '/v1/agents/simulate';

    if (isIdempotentWrite && idemKey) {
      const rawBody = await c.req.raw.clone().text().catch(() => '');
      const reqUrl = new URL(c.req.url, 'http://local');
      const requestDigest = computeRestIdempotencyDigest(c.req.method, c.req.path, rawBody, {
        searchParams: reqUrl.searchParams,
        warrantHeader: c.req.header('x-archway-warrant'),
      });
      const actorScope = buildRestIdempotencyActorScope(actor.actorId, c.req.method, c.req.path);

      if (restIdempotency) {
        const reconcileStaleClaim = resolveCriticalRouteStaleClaimReconciler(c.req.method, c.req.path, {
          actorId: actor.actorId,
          rawBody,
        });
        const claimResult = await restIdempotency.claim(actor.orgId, {
          actorScope,
          idempotencyKey: idemKey,
          requestDigestSha256: requestDigest,
          ttlMs: IDEMPOTENCY_TTL_MS,
          staleInProgressMs: idempotencyStaleInProgressMs,
          ...(reconcileStaleClaim ? { reconcileStaleClaim } : {}),
        });

        if (claimResult.kind === 'conflict') {
          return c.json(
            {
              ok: false,
              error: {
                code: 'IDEMPOTENCY_KEY_REUSED',
                message: 'Idempotency-Key was already used with a different request payload.',
                remediation: buildErrorRemediation('IDEMPOTENCY_KEY_REUSED'),
              },
            },
            409,
          );
        }

        if (claimResult.kind === 'in_progress') {
          return c.json(
            {
              ok: false,
              error: {
                code: 'IDEMPOTENCY_REQUEST_IN_PROGRESS',
                message: 'A request with this Idempotency-Key is currently in progress. Retry shortly.',
              },
            },
            409,
            { 'retry-after': '1' },
          );
        }

        if (claimResult.kind === 'receipt_uncertain') {
          return c.json(
            {
              ok: false,
              error: {
                code: 'IDEMPOTENCY_RECEIPT_UNCERTAIN',
                message:
                  'A prior request with this Idempotency-Key may have committed, but its durable receipt could not be saved. Reconcile the target resource before retrying with a fresh Idempotency-Key.',
                details: {
                  idempotency_key: idemKey,
                  prior_status: claimResult.statusCode,
                  reconciliation_required: true,
                  ...(claimResult.details ?? {}),
                },
                remediation: buildErrorRemediation('IDEMPOTENCY_RECEIPT_UNCERTAIN'),
              },
            },
            409,
          );
        }

        if (claimResult.kind === 'reconciled') {
          return buildIdempotentReplayResponse(
            claimResult.statusCode,
            claimResult.contentType,
            claimResult.responseBody,
            idemKey,
            { reconciled: true },
          );
        }

        if (claimResult.kind === 'replay') {
          return buildIdempotentReplayResponse(
            claimResult.statusCode,
            claimResult.contentType,
            claimResult.responseBody,
            idemKey,
          );
        }

        let activeClaimToken = claimResult.claimToken;
        let leaseTouchInFlight: Promise<void> | null = null;
        let settlingLease = false;
        let completedInTx = false;
        const leaseHeartbeat = setInterval(() => {
          if (settlingLease || leaseTouchInFlight) return;
          leaseTouchInFlight = restIdempotency
            .touchLease(actor.orgId, {
              actorScope,
              idempotencyKey: idemKey,
              requestDigestSha256: requestDigest,
              claimToken: activeClaimToken,
              ttlMs: IDEMPOTENCY_TTL_MS,
            })
            .then((refreshedToken) => {
              if (refreshedToken) {
                activeClaimToken = refreshedToken;
              }
            })
            .catch(() => {})
            .finally(() => {
              leaseTouchInFlight = null;
            });
        }, idempotencyHeartbeatMs);
        leaseHeartbeat.unref?.();

        const stopLeaseHeartbeat = async (): Promise<void> => {
          settlingLease = true;
          clearInterval(leaseHeartbeat);
          if (leaseTouchInFlight) {
            await leaseTouchInFlight;
          }
        };

        c.set('restIdempotency', {
          idempotencyKey: idemKey,
          actorScope,
          requestDigestSha256: requestDigest,
          ttlMs: IDEMPOTENCY_TTL_MS,
          getClaimToken: () => activeClaimToken,
          pauseHeartbeat: async () => {
            await stopLeaseHeartbeat();
            return activeClaimToken;
          },
          markCompletedInTx: () => {
            completedInTx = true;
          },
          isCompletedInTx: () => completedInTx,
        });

        let completed = false;
        let shouldRelease = true;
        try {
          await runWithLocalLedgerActor(actor, () => next());
          await stopLeaseHeartbeat();
          if (completedInTx) {
            completed = true;
            shouldRelease = false;
            try {
              c.header('X-Idempotency-Key', idemKey);
            } catch {
              // Ignore if downstream returned an immutable Response header map
            }
          } else {
            const status = c.res.status;
            if (isCacheableIdempotentStatus(status)) {
              const isSuccess2xx = status >= 200 && status < 300;
              const compactBody = buildCompactUncachedReceiptBody(status);
              const tryCompactComplete = async (): Promise<boolean> => {
                try {
                  return await restIdempotency.complete(actor.orgId, {
                    actorScope,
                    idempotencyKey: idemKey,
                    requestDigestSha256: requestDigest,
                    claimToken: activeClaimToken,
                    statusCode: status,
                    contentType: IDEMPOTENCY_UNCACHED_CONTENT_TYPE,
                    responseBody: compactBody,
                    ttlMs: IDEMPOTENCY_TTL_MS,
                  });
                } catch {
                  return false;
                }
              };
              const tryMarkReceiptUncertain = async (): Promise<void> => {
                try {
                  await restIdempotency.markReceiptUncertain(actor.orgId, {
                    actorScope,
                    idempotencyKey: idemKey,
                    requestDigestSha256: requestDigest,
                    claimToken: activeClaimToken,
                    statusCode: status,
                  });
                } catch {
                  // Keep claim row unreleased even if PostgreSQL is temporarily unreachable.
                }
              };

              const captured = await captureCacheableIdempotentResponse(c.res);
              if (captured) {
                try {
                  completed = await restIdempotency.complete(actor.orgId, {
                    actorScope,
                    idempotencyKey: idemKey,
                    requestDigestSha256: requestDigest,
                    claimToken: activeClaimToken,
                    statusCode: status,
                    contentType: captured.contentType,
                    responseBody: captured.responseBody,
                    ttlMs: IDEMPOTENCY_TTL_MS,
                  });
                  if (!completed && isSuccess2xx) {
                    await tryMarkReceiptUncertain();
                  }
                  shouldRelease = false;
                } catch {
                  completed = await tryCompactComplete();
                  if (!completed && isSuccess2xx) {
                    await tryMarkReceiptUncertain();
                  }
                  shouldRelease = !completed && !isSuccess2xx;
                }
              } else {
                completed = await tryCompactComplete();
                if (!completed && isSuccess2xx) {
                  await tryMarkReceiptUncertain();
                }
                shouldRelease = !completed && !isSuccess2xx;
              }

              if (completed) {
                try {
                  c.header('X-Idempotency-Key', idemKey);
                } catch {
                  // Ignore if downstream returned an immutable Response header map
                }
              }
            }
          }
        } finally {
          await stopLeaseHeartbeat();
          if (shouldRelease && !completedInTx) {
            await restIdempotency
              .release(actor.orgId, {
                actorScope,
                idempotencyKey: idemKey,
                requestDigestSha256: requestDigest,
                claimToken: activeClaimToken,
              })
              .catch(() => {});
          }
        }
        return;
      }

      const cacheKey = `${actor.orgId}:${actorScope}:${idemKey}`;
      const existing = idempotencyFallbackCache?.get(cacheKey);
      if (existing && existing.expiresAt > nowMs) {
        if (existing.bodyHash !== requestDigest) {
          return c.json(
            {
              ok: false,
              error: {
                code: 'IDEMPOTENCY_KEY_REUSED',
                message: 'Idempotency-Key was already used with a different request payload.',
                remediation: buildErrorRemediation('IDEMPOTENCY_KEY_REUSED'),
              },
            },
            409,
          );
        }
        return buildIdempotentReplayResponse(
          existing.status,
          existing.contentType,
          existing.responseText,
          idemKey,
        );
      }

      const inflight = idempotencyFallbackInFlight?.get(cacheKey);
      if (inflight) {
        if (inflight.bodyHash !== requestDigest) {
          return c.json(
            {
              ok: false,
              error: {
                code: 'IDEMPOTENCY_KEY_REUSED',
                message: 'Idempotency-Key was already used with a different request payload.',
                remediation: buildErrorRemediation('IDEMPOTENCY_KEY_REUSED'),
              },
            },
            409,
          );
        }
        const settled = await inflight.promise;
        if (settled) {
          return buildIdempotentReplayResponse(
            settled.status,
            settled.contentType,
            settled.responseText,
            idemKey,
          );
        }
      }

      let resolveInFlight!: (val: { status: number; contentType: string | null; responseText: string } | null) => void;
      const inFlightPromise = new Promise<{ status: number; contentType: string | null; responseText: string } | null>(
        (resolve) => {
          resolveInFlight = resolve;
        },
      );
      idempotencyFallbackInFlight?.set(cacheKey, { bodyHash: requestDigest, promise: inFlightPromise });

      let settledValue: { status: number; contentType: string | null; responseText: string } | null = null;
      try {
        await runWithLocalLedgerActor(actor, () => next());
        const status = c.res.status;
        if (isCacheableIdempotentStatus(status) && idempotencyFallbackCache) {
          const captured = await captureCacheableIdempotentResponse(c.res);
          const storedContentType = captured ? captured.contentType : IDEMPOTENCY_UNCACHED_CONTENT_TYPE;
          const storedResponseText = captured
            ? captured.responseBody
            : buildCompactUncachedReceiptBody(status);
          settledValue = {
            status,
            contentType: storedContentType,
            responseText: storedResponseText,
          };
          if (idempotencyFallbackCache.size >= MAX_IDEMPOTENCY_ENTRIES) {
            const oldest = idempotencyFallbackCache.keys().next().value;
            if (oldest !== undefined) idempotencyFallbackCache.delete(oldest);
          }
          idempotencyFallbackCache.set(cacheKey, {
            bodyHash: requestDigest,
            status,
            contentType: storedContentType,
            responseText: storedResponseText,
            expiresAt: nowMs + IDEMPOTENCY_TTL_MS,
          });
          try {
            c.header('X-Idempotency-Key', idemKey);
          } catch {
            // Ignore if downstream returned an immutable Response header map
          }
        }
      } finally {
        idempotencyFallbackInFlight?.delete(cacheKey);
        resolveInFlight(settledValue);
      }
      return;
    }

    await runWithLocalLedgerActor(actor, () => next());
  });

  registerStandaloneAuthAndWarrantRoutes(app, {
    standaloneAuthRepo,
    standaloneAuthSecret,
    standaloneAuthEnabled:
      Boolean(standaloneAuthRepo) &&
      (!cfg.auth.consoleAuth ||
        cfg.auth.allowStandaloneFallback === true ||
        process.env.ARCHWAY_CRM_ALLOW_STANDALONE_FALLBACK === '1'),
    defaultOrgId: cfg.auth.defaultOrgId ?? 'org_demo',
    localLedger,
  });

  // =========================================================================
  // REAL-TIME ORG-SCOPED SERVER-SENT EVENTS (SSE) STREAM
  // =========================================================================

  app.get('/v1/events/stream', (c) => {
    const actor = c.get('actor');
    const encoder = new TextEncoder();
    let unsubscribe: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let closed = false;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const enqueue = (chunk: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            cleanup();
          }
        };

        // Initial handshake frame strictly reflecting verified actor.orgId
        enqueue(
          `event: ready\ndata: ${JSON.stringify({
            org_id: actor.orgId,
            connected_at: new Date().toISOString(),
          })}\n\n`,
        );

        if (events.subscribe) {
          unsubscribe = events.subscribe(actor.orgId, (event) => {
            enqueue(`id: ${event.event_id}\nevent: crm\ndata: ${JSON.stringify(event)}\n\n`);
          });
        }

        heartbeat = setInterval(() => {
          enqueue(`: heartbeat ${Date.now()}\n\n`);
        }, 20_000);
        heartbeat.unref?.();

        c.req.raw.signal.addEventListener(
          'abort',
          () => {
            cleanup();
            try {
              controller.close();
            } catch {
              // already closed
            }
          },
          { once: true },
        );
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      },
    });
  });

  // =========================================================================
  // CONFIG-AS-CODE (archway.crm.config.v1)
  // =========================================================================

  const parseConfigRequest = (raw: unknown) => {
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const isRawPack = 'schema' in body && !('pack' in body) && !('config' in body);
    const pack = isRawPack ? body : (body.pack ?? body.config);
    const dryRun =
      typeof body.dryRun === 'boolean'
        ? body.dryRun
        : typeof body.dry_run === 'boolean'
          ? body.dry_run
          : undefined;
    const expectedRevision =
      body.expectedRevision !== undefined
        ? (body.expectedRevision as string | null)
        : body.expected_revision !== undefined
          ? (body.expected_revision as string | null)
          : undefined;
    const expectedPlanHash =
      body.expectedPlanHash !== undefined
        ? (body.expectedPlanHash as string | null)
        : body.expected_plan_hash !== undefined
          ? (body.expected_plan_hash as string | null)
          : undefined;
    return {
      pack,
      dryRun,
      prune: Boolean(body.prune ?? false),
      expectedRevision,
      expectedPlanHash,
    };
  };

  app.get('/v1/config', async (c) => {
    const actor = c.get('actor');
    const latest = await cfg.repo.getLatestConfig(actor.orgId);
    return c.json({ ok: true, config: latest });
  });

  app.get('/v1/config/export', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can export CRM config packs');
    }
    const [latest, livePipelines] = await Promise.all([
      cfg.repo.getLatestConfig(actor.orgId),
      pipelinesRepo.listPipelines(actor, { includeArchived: false }),
    ]);
    const livePack =
      latest?.pack && livePipelines
        ? {
            ...latest.pack,
            resources: {
              ...latest.pack.resources,
              pipelines: livePipelines.map((p) => ({
                slug: p.slug,
                name: p.name,
                ...(p.description ? { description: p.description } : {}),
                ...(p.currency ? { currency: p.currency } : {}),
                display_order: p.display_order,
                is_default: p.is_default,
                stages: p.stages.map((s) => ({
                  slug: s.slug,
                  name: s.name,
                  position: s.position,
                  probability_bps: s.probability_bps,
                  stage_category: s.stage_category,
                  ...(s.rotting_days != null ? { rotting_days: s.rotting_days } : {}),
                  stage_gate: s.stage_gate_json,
                })),
              })),
            },
          }
        : latest?.pack ?? null;
    return c.json({
      ok: true,
      config: latest ? { ...latest, pack: livePack ?? latest.pack } : null,
      revision: latest?.revision ?? null,
      content_sha256: latest?.content_sha256 ?? null,
      pack: livePack,
    });
  });

  app.put('/v1/config', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can apply CRM config packs');
    }
    const parsed = parseConfigRequest(await c.req.json());
    const out = await cfg.repo.applyConfigPack(actor, parsed.pack, {
      dryRun: parsed.dryRun ?? true,
      prune: parsed.prune,
      expectedRevision: parsed.expectedRevision,
      expectedPlanHash: parsed.expectedPlanHash,
    });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/config/plan', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can plan CRM config packs');
    }
    const parsed = parseConfigRequest(await c.req.json());
    const out = await cfg.repo.applyConfigPack(actor, parsed.pack, {
      dryRun: true,
      prune: parsed.prune,
      expectedRevision: parsed.expectedRevision,
      expectedPlanHash: parsed.expectedPlanHash,
    });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/config/apply', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can apply CRM config packs');
    }
    const parsed = parseConfigRequest(await c.req.json());
    const out = await cfg.repo.applyConfigPack(actor, parsed.pack, {
      dryRun: parsed.dryRun ?? false,
      prune: parsed.prune,
      expectedRevision: parsed.expectedRevision,
      expectedPlanHash: parsed.expectedPlanHash,
    });
    return c.json({ ok: true, ...out });
  });

  // =========================================================================
  // RECORDS, QUERY, EXTERNAL-ID UPSERT, DUPLICATE-SAFE BATCH UPSERT, MERGE
  // =========================================================================

  app.post('/v1/objects/:slug/query', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, slug, 'read');
    const body = (await c.req.json().catch(() => ({}))) as {
      filter?: FilterNode | null;
      sort?: SortSpec | null;
      cursor?: CursorSpec | null;
      limit?: number;
      compact?: boolean;
      fields?: string[];
    };
    const out = await cfg.repo.queryRecords(actor, slug, {
      filter: body.filter ?? null,
      sort: body.sort ?? null,
      cursor: body.cursor ?? null,
      limit: body.limit ?? 50,
    });
    const scopedRows = out.rows
      .filter((row) => matchesRowScope(row, policy, slug, actor.actorId, actor.teamIds))
      .map((row) => applyReadFieldMask(row, policy, slug));
    const rows = projectQueryRows(slug, scopedRows, { compact: body.compact, fields: body.fields });
    return c.json({ ok: true, rows, nextCursor: out.nextCursor });
  });

  app.post('/v1/objects/:slug/records', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot create records');
    const slug = c.req.param('slug');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, slug, 'create');
    await phase4.assertRecordQuotaAvailable(actor.orgId, 1);
    const body = (await c.req.json()) as Record<string, unknown>;
    assertFieldWriteAllowed(body, policy, slug);
    let territoryMatchedSlug: string | null = null;
    let rotation: TerritoryRuleRow | undefined;
    if (
      cfg.repo.pool &&
      (slug === 'company' || slug === 'person' || slug === 'deal') &&
      !body.owner_id &&
      !body.team_id
    ) {
      const tRules = await v24.listTerritoryRules(actor, slug).catch(() => []);
      if (tRules.length > 0) {
        const evalOut = evaluateTerritoryRules(tRules, body);
        if (evalOut.matched_rule) {
          territoryMatchedSlug = evalOut.matched_rule.slug;
          if (evalOut.next_round_robin_cursor !== null) rotation = evalOut.matched_rule;
          else if (evalOut.assign_owner_id) body.owner_id = evalOut.assign_owner_id;
          if (evalOut.assign_team_id) body.team_id = evalOut.assign_team_id;
        }
      }
    }
    const record = await mutateWithRecordEvent(events, actor.orgId, 'crm_record_created',
      beforeCommit => cfg.repo.createRecord(actor, slug, body, {
        beforeCommit,
        resolveOwner: rotation ? async client => {
          const turn = await v24.takeTerritoryTurnTx(client, actor, rotation);
          const assignment = evaluateTerritoryRules([turn], body);
          if (!assignment.assign_owner_id) throw new CrmDomainError(409, 'TERRITORY_CHANGED', 'Retry territory assignment.');
          return assignment.assign_owner_id;
        } : undefined,
      }),
      record => ({
        object_slug: slug,
        record_id: String(record.id),
        title: String(record.title ?? record.name ?? record.primary_email_norm ?? record.id),
        amount_cents: typeof record.amount_cents === 'number' ? record.amount_cents : undefined,
        stage_slug: typeof record.stage_slug === 'string' ? record.stage_slug : undefined,
        territory_rule: territoryMatchedSlug ?? undefined,
        occurred_at: new Date().toISOString(),
      }),
    );
    if (cfg.repo.pool && (slug === 'company' || slug === 'person' || slug === 'deal')) {
      const textToEmbed = [
        String(record.title ?? record.name ?? ''),
        String(record.industry ?? ''),
        String(record.domain_norm ?? ''),
        String(record.primary_email_norm ?? ''),
      ]
        .filter(Boolean)
        .join(' | ');
      if (textToEmbed.length >= 4) {
        void indexSingleContentChunk(v24, actor, {
          source_kind: slug,
          source_id: String(record.id),
          object_slug: slug,
          record_id: String(record.id),
          text: textToEmbed,
        }).catch(() => null);
      }
      if ((slug === 'company' || slug === 'person') && process.env.CRM_AUTO_ENRICH !== '0') {
        void (async () => {
          const enrichPolicy = await v24.getEnrichmentPolicy(actor).catch(() => null);
          if (!enrichPolicy?.auto_enrich_on_create) return;
          const commercialProviders = resolveEnrichmentProvidersFromPolicy(enrichPolicy);
          if (process.env.CRM_LIVE_DOMAIN_ENRICH === '0' && commercialProviders.length === 0) return;
          const domainOrEmail = String(record.domain_norm ?? record.primary_email_norm ?? '');
          if (!domainOrEmail) return;
          await enrichRecordWaterfall(
            { ...workerDeps, enrichmentProviders: commercialProviders },
            actor,
            slug,
            String(record.id),
            { apply_fields: true },
          ).catch(() => null);
        })();
      }
    }
    return c.json({ ok: true, record: applyReadFieldMask(record, policy, slug), territory_rule: territoryMatchedSlug }, 201);
  });

  app.get('/v1/objects/:slug/records/:id', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, slug, 'read');
    const { record, redirectedFrom } = await cfg.repo.getRecord(actor, slug, id);
    if (!matchesRowScope(record, policy, slug, actor.actorId, actor.teamIds)) {
      throw new CrmDomainError(403, 'RBAC_ROW_FORBIDDEN', `Role policy restricts access to '${slug}' record '${id}'`);
    }
    if (redirectedFrom) {
      c.header('X-Merged-Into', String(record.id));
    }
    return c.json({ ok: true, record: applyReadFieldMask(record, policy, slug), redirectedFrom });
  });

  app.patch('/v1/objects/:slug/records/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot update records');
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const body = (await c.req.json()) as Record<string, unknown>;
    const { policy, existing } = await assertRecordWritableAndValidate(rbacDeps, actor, slug, id, body);
    const before = slug === 'deal' ? existing : null;

    // Optional Action Ledger warrant header for approval-gated stage moves
    let warrantToken = c.req.header('x-archway-warrant') ?? undefined;
    let hasApprovalWarrant = false;
    let ledgerActionId: string | null = null;
    if (warrantToken && effectiveLedger) {
      const binding = buildRecordUpdateWarrantBinding({
        objectSlug: slug,
        recordId: existing?.id ? String(existing.id) : id,
        subject: `org:${actor.orgId}`,
        patch: body,
      });
      const verified = await effectiveLedger.verifyWarrant(warrantToken, binding.action, {
        target: binding.target,
        subject: binding.subject,
        inputDigest: binding.inputDigest,
      });
      if (!verified.valid) {
        throw new CrmDomainError(403, 'INVALID_WARRANT', verified.reason ?? 'Invalid warrant');
      }
      hasApprovalWarrant = true;
      ledgerActionId = verified.actionId;
    } else if (
      !warrantToken &&
      localLedger &&
      !cfg.ledger &&
      slug === 'deal' &&
      body.stage_slug !== undefined &&
      !isAgentActor(actor) &&
      actor.role === 'admin'
    ) {
      const dealRecord = existing ?? (await cfg.repo.getRecord(actor, 'deal', id).catch(() => null))?.record ?? null;
      const pipelineSlug = String(body.pipeline_slug ?? dealRecord?.pipeline_slug ?? '');
      const targetPip = pipelineSlug
        ? await pipelinesRepo.getPipeline(actor, pipelineSlug).catch(() => null)
        : (await pipelinesRepo.listPipelines(actor).catch(() => [])).find((p) => p.is_default) ?? null;
      const targetStage = targetPip?.stages.find((s) => s.slug === String(body.stage_slug));
      const needsApproval =
        Boolean(targetStage?.stage_gate_json?.requires_approval) || targetStage?.stage_category === 'won';
      if (needsApproval) {
        const canonicalId = dealRecord?.id ? String(dealRecord.id) : id;
        const binding = buildRecordUpdateWarrantBinding({
          objectSlug: slug,
          recordId: canonicalId,
          subject: `org:${actor.orgId}`,
          patch: body,
        });
        const proposal = await localLedger.propose({
          action: binding.action,
          target: binding.target,
          subject: binding.subject,
          input: binding.input,
          risk: 'high',
          amountCents: Number(dealRecord?.amount_cents ?? 0),
          currency: String(dealRecord?.currency ?? 'USD'),
          idempotencyKey: `crm_stage_direct_${actor.orgId}_${canonicalId}_${String(body.stage_slug)}_${binding.inputDigest.slice(0, 16)}`,
        });
        if (proposal.status === 'approved') {
          const verified = await localLedger.verifyWarrant(proposal.warrantToken, binding.action, {
            target: binding.target,
            subject: binding.subject,
            inputDigest: binding.inputDigest,
          });
          if (verified.valid) {
            hasApprovalWarrant = true;
            ledgerActionId = verified.actionId;
            warrantToken = proposal.warrantToken;
          }
        }
      }
    }

    const record = await mutateWithRecordEvent(events, actor.orgId, 'crm_deal_stage_changed',
      async beforeCommit => {
        try {
          const updated = await cfg.repo.updateRecord(actor, slug, id, body, {
            hasApprovalWarrant,
            preloadedExisting: existing ?? undefined,
            // A verified warrant must complete in the external Action Ledger before publication.
            beforeCommit: !hasApprovalWarrant && slug === 'deal' && body.stage_slug !== undefined ? beforeCommit : undefined,
          });
          if (warrantToken && ledgerActionId && effectiveLedger) {
            await effectiveLedger.complete(ledgerActionId, warrantToken, 'succeeded', String(updated.id));
          }
          return updated;
        } catch (err) {
          if (warrantToken && ledgerActionId && effectiveLedger) {
            await effectiveLedger.complete(ledgerActionId, warrantToken, 'failed').catch(() => {});
          }
          throw err;
        }
      },
      (record, locked) => {
        const original = locked ?? before;
        if (slug !== 'deal' || body.stage_slug === undefined || !original || original.stage_slug === record.stage_slug) return null;
        return {
          deal_id: String(record.id),
          pipeline_slug: String(record.pipeline_slug),
          from_stage: String(original.stage_slug),
          to_stage: String(record.stage_slug),
          amount_cents: Number(record.amount_cents),
          currency: String(record.currency),
          company_id: record.company_id ? String(record.company_id) : undefined,
          occurred_at: new Date().toISOString(),
        };
      },
    );

    return c.json({ ok: true, record: applyReadFieldMask(record, policy, slug) });
  });

  app.delete('/v1/objects/:slug/records/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot archive records');
    }
    if (actor.actorKind === 'agent' || actor.agentPrincipal) {
      throw new CrmDomainError(
        403,
        'WARRANT_REQUIRED',
        'Agents cannot archive CRM records directly; request human review.',
      );
    }
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    if (cfg.repo.pool) {
      const wsPolicy = await v23.getWorkspacePolicy(actor);
      assertChannelPolicyAllowed(wsPolicy, actor, 'deletion');
    }
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, slug, 'delete');
    if (policy.policy_slugs.length > 0) {
      const existing = (await cfg.repo.getRecord(actor, slug, id)).record;
      if (!matchesRowScope(existing, policy, slug, actor.actorId, actor.teamIds)) {
        throw new CrmDomainError(403, 'RBAC_ROW_FORBIDDEN', `Role policy restricts archiving '${slug}' record '${id}'`);
      }
    }
    const archived = await mutateWithRecordEvent(events, actor.orgId, 'crm_record_archived',
      beforeCommit => cfg.repo.archiveRecord(actor, slug, id, beforeCommit),
      record => ({ object_slug: slug, record_id: record.id, archived_at: record.archived_at }),
    );
    return c.json({ ok: true, archived });
  });

  // Closed-loop Stage-Gate approval request via Archway Action Ledger
  app.post('/v1/deals/:dealId/request-stage-approval', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot request deal stage approvals');
    }
    const dealId = c.req.param('dealId');
    const body = (await c.req.json().catch(() => ({}))) as {
      target_stage?: string;
      patch?: Record<string, unknown>;
    };
    const targetStage = String(body.target_stage ?? '').trim();
    if (!targetStage) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'target_stage is required');
    }

    const { record: deal } = await cfg.repo.getRecord(actor, 'deal', dealId);
    if (!effectiveLedger) {
      throw new CrmDomainError(
        403,
        'LEDGER_REQUIRED',
        'Archway Action Ledger must be configured to request stage approval warrants',
      );
    }

    const patch = { ...(body.patch ?? {}), stage_slug: targetStage };
    const binding = buildRecordUpdateWarrantBinding({
      objectSlug: 'deal',
      recordId: String(deal.id),
      subject: `org:${actor.orgId}`,
      patch,
    });
    const proposal = await effectiveLedger.propose({
      action: binding.action,
      target: binding.target,
      subject: binding.subject,
      input: binding.input,
      risk: 'high',
      amountCents: Number(deal.amount_cents ?? 0),
      currency: String(deal.currency ?? 'USD'),
      idempotencyKey: `crm_stage_req_${actor.orgId}_${String(deal.id)}_${targetStage}_${binding.inputDigest.slice(0, 16)}`,
    });

    if (proposal.status === 'denied') {
      throw new CrmDomainError(403, 'ACTION_DENIED', proposal.reason);
    }

    if (proposal.status === 'pending_approval') {
      await cfg.repo.createActivity(actor, {
        object_slug: 'deal',
        record_id: String(deal.id),
        kind: 'note',
        summary: `Requested Action Ledger warrant to move deal to '${targetStage}' (${proposal.actionId})`,
      });
      await events.emit(actor.orgId, 'crm_approval_requested', {
        kind: 'deal_stage',
        deal_id: String(deal.id),
        deal_title: String(deal.title ?? ''),
        from_stage: String(deal.stage_slug ?? ''),
        to_stage: targetStage,
        action_id: proposal.actionId,
        approval_url: proposal.approvalUrl,
        occurred_at: new Date().toISOString(),
      });
      return c.json(
        {
          ok: true,
          status: 'pending_approval',
          actionId: proposal.actionId,
          approvalUrl: proposal.approvalUrl,
        },
        202,
      );
    }

    if (effectiveLedger === localLedger && localLedger) {
      const verified = await localLedger.verifyWarrant(proposal.warrantToken, binding.action, {
        target: binding.target,
        subject: binding.subject,
        inputDigest: binding.inputDigest,
      });
      if (!verified.valid) {
        throw new CrmDomainError(403, 'INVALID_WARRANT', verified.reason ?? 'Invalid local warrant');
      }
    }

    const updated = await cfg.repo.updateRecord(
      actor,
      'deal',
      dealId,
      patch,
      { hasApprovalWarrant: true },
    );
    const receipt = await effectiveLedger.complete(
      proposal.actionId,
      proposal.warrantToken,
      'succeeded',
      String(updated.id),
    );
    await events.emit(actor.orgId, 'crm_deal_stage_changed', {
      deal_id: String(updated.id),
      pipeline_slug: String(updated.pipeline_slug ?? ''),
      from_stage: String(deal.stage_slug ?? ''),
      to_stage: String(updated.stage_slug ?? targetStage),
      amount_cents: Number(updated.amount_cents ?? 0),
      currency: String(updated.currency ?? 'USD'),
      ledger_action_id: proposal.actionId,
      ledger_receipt_id: receipt.receiptId,
      occurred_at: new Date().toISOString(),
    });
    return c.json({
      ok: true,
      status: 'approved',
      record: updated,
      actionId: proposal.actionId,
      ledgerReceiptId: receipt.receiptId,
    });
  });

  app.put('/v1/objects/:slug/upsert/:uniqueField/:value', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot upsert');
    const slug = c.req.param('slug');
    const uniqueField = c.req.param('uniqueField');
    const value = decodeURIComponent(c.req.param('value'));
    const body = (await c.req.json()) as Record<string, unknown>;
    const out = await cfg.repo.upsertByUniqueField(actor, slug, uniqueField, value, body);
    return c.json({ ok: true, ...out }, out.action === 'created' ? 201 : 200);
  });

  app.post('/v1/objects/:slug/batch/upsert', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot batch upsert');
    const slug = c.req.param('slug');
    const parsed = batchUpsertRequestSchema.parse(await c.req.json());
    const out = await cfg.repo.batchUpsert(actor, slug, parsed.uniqueField, parsed.records);
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/objects/:slug/merge', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot merge');
    const slug = c.req.param('slug');
    const parsed = mergeRecordsRequestSchema.parse(await c.req.json());
    await assertMergeAllowed(rbacDeps, actor, slug, parsed.winner_id, parsed.loser_id, parsed.winning_fields);

    let verifiedWarrant: VerifiedMergeWarrant | null = null;
    if (isAgentActor(actor)) {
      const headerRaw = c.req.header('x-archway-warrant');
      const rawToken = parsed.warrant_token ?? headerRaw;
      const gate = await enforceRecordMergeAgentWarrant(
        c,
        actor,
        { ledger: effectiveLedger, isLocalLedger: Boolean(localLedger && !cfg.ledger), events },
        {
          action: 'crm.merge_records',
          target: `${slug}:${parsed.winner_id}`,
          warrantToken: rawToken,
          rawWarrantTokenProvided: parsed.warrant_token !== undefined || headerRaw !== undefined,
          input: {
            object_slug: slug,
            winner_id: parsed.winner_id,
            loser_id: parsed.loser_id,
            reason: parsed.reason ?? null,
            winning_fields: parsed.winning_fields ?? null,
          },
          details: {
            object_slug: slug,
            winner_id: parsed.winner_id,
            loser_id: parsed.loser_id,
          },
          message: `Agent merge of '${slug}' records '${parsed.loser_id}' -> '${parsed.winner_id}' requires a pre-verified Action Ledger warrant`,
          idempotencyPrefix: 'crm_w12c_merge',
        },
      );
      if (!gate.allowed) return gate.response;
      verifiedWarrant = gate.warrant;
    }

    const effectiveActor: ActorContext = verifiedWarrant
      ? { ...actor, ledgerReceiptId: verifiedWarrant.actionId }
      : actor;

    try {
      const out = await cfg.repo.mergeRecords(
        effectiveActor,
        slug,
        parsed.winner_id,
        parsed.loser_id,
        parsed.reason,
        parsed.winning_fields,
      );
      if (verifiedWarrant && effectiveLedger) {
        await effectiveLedger.complete(
          verifiedWarrant.actionId,
          verifiedWarrant.warrantToken,
          'succeeded',
          out.merge_id ?? parsed.winner_id,
        );
      }
      cfg.repo.invalidateOrgCache?.(actor.orgId);
      return c.json({ ok: true, ...out });
    } catch (err) {
      if (verifiedWarrant && effectiveLedger) {
        await effectiveLedger
          .complete(verifiedWarrant.actionId, verifiedWarrant.warrantToken, 'failed', parsed.winner_id)
          .catch(() => {});
      }
      throw err;
    }
  });

  app.get('/v1/objects/:slug/duplicates', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const minScoreBps = c.req.query('min_score_bps') ? Number(c.req.query('min_score_bps')) : 6500;
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 25;
    const candidates = await cfg.repo.findDuplicateCandidates(actor, slug, { minScoreBps, limit });
    return c.json({ ok: true, object_slug: slug, count: candidates.length, candidates });
  });

  app.get('/v1/views', async (c) => {
    const actor = c.get('actor');
    const objectSlug = c.req.query('object_slug') || undefined;
    const views = await cfg.repo.listViews(actor, objectSlug);
    return c.json({ ok: true, views });
  });

  app.post('/v1/views', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot save views');
    const parsed = createSavedViewSchema.parse(await c.req.json());
    const view = await cfg.repo.upsertView(actor, {
      slug: parsed.slug,
      name: parsed.name,
      object_slug: parsed.object_slug,
      view_type: parsed.view_type,
      filter_ast_json: parsed.filter_ast ?? null,
      sort_json: parsed.sort ?? null,
      ...(parsed.columns_config !== undefined ? { columns_config_json: parsed.columns_config } : {}),
      visibility: parsed.visibility,
    });
    return c.json({ ok: true, view }, 201);
  });

  app.delete('/v1/views/:slug', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot delete views');
    const out = await cfg.repo.deleteView(actor, c.req.param('slug'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/objects/:slug/records/:id/history', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const field = c.req.query('field');
    const history = await cfg.repo.getRecordHistory(actor, slug, id, field);
    return c.json({ ok: true, history });
  });

  // =========================================================================
  // ATOMIC COMPOSITE MULTI-OBJECT WRITES & LABELED ASSOCIATIONS
  // =========================================================================

  app.post('/v1/composite', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot mutate');
    const parsed = compositeRequestSchema.parse(await c.req.json());
    const out = await mcpRepo.executeComposite(actor, parsed);
    return c.json({ ok: true, ...out }, 201);
  });

  app.post('/v1/records/links', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot link');
    const parsed = createLinkRequestSchema.parse(await c.req.json());
    const link = await cfg.repo.createLink(actor, parsed);
    return c.json({ ok: true, link }, 201);
  });

  app.delete('/v1/records/links/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot unlink');
    const result = await cfg.repo.deleteLink(actor, c.req.param('id'));
    return c.json({ ok: true, ...result });
  });

  // =========================================================================
  // VERSIONED QUOTES (DECOUPLED FROM DEAL + ACTION LEDGER GOVERNED ISSUE)
  // =========================================================================

  app.post('/v1/deals/:dealId/quotes', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot create quotes');
    const dealId = c.req.param('dealId');
    const parsed = createQuoteRequestSchema.parse(await c.req.json());
    const out = await cfg.repo.createQuote(actor, dealId, parsed);
    await events.emit(actor.orgId, 'crm_quote_created', {
      quote_id: String(out.quote.id),
      deal_id: dealId,
      version_num: Number(out.quote.version_num),
      total_cents: Number(out.quote.total_cents),
      currency: String(out.quote.currency),
      occurred_at: new Date().toISOString(),
    });
    return c.json({ ok: true, ...out }, 201);
  });

  // Closed-loop /today Decision Card execution: Approve (propose/issue via Action Ledger + Lane 2 Mail) or Decline
  app.post('/v1/quotes/:quoteId/decide', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot decide quotes');
    }
    const quoteId = c.req.param('quoteId');
    const body = (await c.req.json().catch(() => ({}))) as {
      decision?: string;
      reason_code?: string;
      note?: string;
      recipient_email?: string;
      warrant_token?: string;
    };

    if (body.decision === 'decline') {
      const reasonCode = String(body.reason_code ?? 'wrong_judgment').trim() || 'wrong_judgment';
      const quote = await cfg.repo.markQuoteDeclined(actor, quoteId, {
        reasonCode,
        note: body.note ? String(body.note) : undefined,
      });
      await events.emit(actor.orgId, 'crm_quote_declined', {
        quote_id: String(quote.id),
        deal_id: String(quote.deal_id),
        version_num: Number(quote.version_num),
        reason_code: reasonCode,
        occurred_at: new Date().toISOString(),
      });
      return c.json({ ok: true, status: 'superseded', quote });
    }

    if (body.decision !== 'approve') {
      throw new CrmDomainError(422, 'INVALID_DECISION', "decision must be 'approve' or 'decline'");
    }

    const quote = await cfg.repo.getQuote(actor, quoteId);
    assertQuoteIssuable(quote);
    const recipient = body.recipient_email ?? (quote.recipient_email ? String(quote.recipient_email) : '');
    if (!recipient) {
      throw new CrmDomainError(422, 'MISSING_RECIPIENT', 'recipient_email is required to approve & send quote');
    }

    if (effectiveLedger) {
      const explicitWarrant = body.warrant_token ?? c.req.header('x-archway-warrant') ?? undefined;
      if (explicitWarrant) {
        const out = await executeGovernedQuoteSend(mcpRuntime, actor, quote, recipient, explicitWarrant);
        if (!out.simulated) {
          await events.emit(actor.orgId, 'crm_quote_issued', {
            quote_id: String(quote.id),
            deal_id: String(quote.deal_id),
            version_num: Number(quote.version_num),
            total_cents: Number(quote.total_cents),
            currency: String(quote.currency),
            provider: out.provider,
            ledger_receipt_id: out.ledgerReceiptId,
            occurred_at: new Date().toISOString(),
          });
        }
        return c.json({ ok: true, ...out });
      }

      const binding = buildQuoteIssueWarrantBinding(quote, recipient);
      const proposal = await effectiveLedger.propose({
        action: binding.action,
        target: binding.target,
        subject: binding.subject,
        input: binding.input,
        risk: 'high',
        amountCents: Number(quote.total_cents),
        currency: String(quote.currency),
        idempotencyKey: `crm_quote_decide_${actor.orgId}_${String(quote.id)}_v${String(quote.version_num)}`,
      });

      if (proposal.status === 'denied') {
        throw new CrmDomainError(403, 'ACTION_DENIED', proposal.reason);
      }

      if (proposal.status === 'pending_approval') {
        const pendingQuote = await cfg.repo.markQuotePendingApproval(actor, quoteId, {
          ledgerActionId: proposal.actionId,
          approvalUrl: proposal.approvalUrl,
        });
        await events.emit(actor.orgId, 'crm_approval_requested', {
          kind: 'quote',
          quote_id: String(quote.id),
          deal_id: String(quote.deal_id),
          version_num: Number(quote.version_num),
          total_cents: Number(quote.total_cents),
          currency: String(quote.currency),
          action_id: proposal.actionId,
          approval_url: proposal.approvalUrl,
          occurred_at: new Date().toISOString(),
        });
        return c.json(
          {
            ok: true,
            status: 'pending_approval',
            actionId: proposal.actionId,
            approvalUrl: proposal.approvalUrl,
            quote: pendingQuote,
          },
          202,
        );
      }

      const out = await executeGovernedQuoteSend(mcpRuntime, actor, quote, recipient, proposal.warrantToken);
      if (!out.simulated) {
        await events.emit(actor.orgId, 'crm_quote_issued', {
          quote_id: String(quote.id),
          deal_id: String(quote.deal_id),
          version_num: Number(quote.version_num),
          total_cents: Number(quote.total_cents),
          currency: String(quote.currency),
          provider: out.provider,
          ledger_receipt_id: out.ledgerReceiptId,
          occurred_at: new Date().toISOString(),
        });
      }
      return c.json({ ok: true, ...out });
    }

    // Standalone open-source fallback when no Action Ledger is wired: admin-only direct send
    if (actor.role !== 'admin') {
      throw new CrmDomainError(
        403,
        'LEDGER_REQUIRED',
        'Admin role or configured Action Ledger is required to issue quotes',
      );
    }
    const directReceiptId = `direct_rcpt_${Date.now()}`;
    const out = await deliverQuoteProposalEmail(mcpRuntime, actor, quote, recipient, {
      idempotencyKey: `quote_direct_${String(quote.id)}_v${String(quote.version_num)}`,
      ledgerActionId: `direct_${actor.actorId}`,
      ledgerReceiptId: directReceiptId,
    });
    if (!out.simulated) {
      await events.emit(actor.orgId, 'crm_quote_issued', {
        quote_id: String(quote.id),
        deal_id: String(quote.deal_id),
        version_num: Number(quote.version_num),
        total_cents: Number(quote.total_cents),
        currency: String(quote.currency),
        provider: out.provider,
        ledger_receipt_id: directReceiptId,
        occurred_at: new Date().toISOString(),
      });
    }
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/quotes/:quoteId/issue', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot issue quotes');
    const quoteId = c.req.param('quoteId');
    const body = (await c.req.json()) as { recipient_email?: string; warrant_token?: string };
    const quote = await cfg.repo.getQuote(actor, quoteId);
    assertQuoteIssuable(quote);
    const recipient = body.recipient_email ?? (quote.recipient_email ? String(quote.recipient_email) : '');
    if (!recipient) throw new CrmDomainError(422, 'MISSING_RECIPIENT', 'recipient_email is required to issue quote');

    let warrantToken = body.warrant_token ?? c.req.header('x-archway-warrant');
    if (!warrantToken && localLedger && !cfg.ledger && !isAgentActor(actor) && actor.role === 'admin') {
      const binding = buildQuoteIssueWarrantBinding(quote, recipient);
      const proposal = await localLedger.propose({
        action: binding.action,
        target: binding.target,
        subject: binding.subject,
        input: binding.input,
        risk: 'high',
        amountCents: Number(quote.total_cents),
        currency: String(quote.currency),
        idempotencyKey: `crm_quote_issue_${actor.orgId}_${String(quote.id)}_v${String(quote.version_num)}`,
      });
      if (proposal.status === 'approved') {
        warrantToken = proposal.warrantToken;
      }
    }
    if (!warrantToken) {
      throw new CrmDomainError(403, 'WARRANT_REQUIRED', 'Issuing a quote requires a verified Action Ledger warrant');
    }

    const idemCtx = c.get('restIdempotency');
    let completedIdemInTx = false;
    const out = await executeGovernedQuoteSend(mcpRuntime, actor, quote, recipient, warrantToken, {
      restIdempotencyKey: idemCtx?.idempotencyKey ?? null,
      ...(idemCtx
        ? {
            onBeforeCommitTx: async (client, committedResponse) => {
              const claimToken = await idemCtx.pauseHeartbeat();
              completedIdemInTx = await completeRestIdempotencyKeyOnClient(client, actor.orgId, {
                actorScope: idemCtx.actorScope,
                idempotencyKey: idemCtx.idempotencyKey,
                requestDigestSha256: idemCtx.requestDigestSha256,
                claimToken,
                statusCode: 200,
                contentType: 'application/json; charset=utf-8',
                responseBody: JSON.stringify({ ok: true, ...committedResponse }),
                ttlMs: idemCtx.ttlMs,
              });
            },
          }
        : {}),
    });
    if (completedIdemInTx && idemCtx) {
      idemCtx.markCompletedInTx();
    }
    if (!out.simulated) {
      await events.emit(actor.orgId, 'crm_quote_issued', {
        quote_id: String(quote.id),
        deal_id: String(quote.deal_id),
        version_num: Number(quote.version_num),
        total_cents: Number(quote.total_cents),
        currency: String(quote.currency),
        occurred_at: new Date().toISOString(),
      });
    }
    return c.json({ ok: true, ...out });
  });

  // =========================================================================
  // ASYNC BULK JOBS API (Salesforce Bulk 2.0 / HubSpot Imports pattern)
  // =========================================================================

  app.post('/v1/bulk/jobs', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot run bulk jobs');
    const parsed = createBulkJobRequestSchema.parse(await c.req.json());
    if (parsed.kind !== 'ingest' || !parsed.unique_field || !parsed.rows) {
      throw new CrmDomainError(422, 'INVALID_BULK_JOB', 'Phase 0 bulk jobs require kind=ingest, unique_field, and rows[]');
    }
    const job = await cfg.repo.createBulkIngestJob(actor, parsed.object_slug, parsed.unique_field, parsed.rows);
    return c.json({ ok: true, job }, 201);
  });

  // =========================================================================
  // PHASE 1: METADATA, /TODAY BRIEFING, PIPELINE BOARD, 360 CONTEXT, NL-FILTER
  // =========================================================================

  app.get('/v1/metadata', async (c) => {
    const actor = c.get('actor');
    const metadata = await cfg.repo.getMetadata(actor.orgId);
    return c.json({ ok: true, ...metadata });
  });

  app.get('/v1/shell', async (c) => {
    const actor = c.get('actor');
    const summary = await cfg.repo.getShellSummary(actor.orgId, actor.actorId);
    return c.json({ ok: true, ...summary });
  });

  app.get('/v1/today', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    const briefing = await cfg.repo.getTodayBriefing(actor, {
      rbacScope: buildDealRbacScope(actor, policy),
      concealAmount: getObjectRule(policy, 'deal').hidden_fields.includes('amount_cents'),
    });
    const filtered = filterAndMaskTodayBriefing(
      briefing as unknown as Record<string, unknown>,
      policy,
      actor.actorId,
      actor.teamIds ?? [],
    ) as Record<string, unknown>;
    const canReadCaptures =
      getObjectRule(policy, 'person').object_access.read || getObjectRule(policy, 'company').object_access.read;
    if (!canReadCaptures) {
      filtered.pendingCaptures = [];
      filtered.pendingCaptureCount = 0;
    }
    const dealRule = getObjectRule(policy, 'deal');
    const rawPreps = Array.isArray(filtered.meetingPreps)
      ? (filtered.meetingPreps as Array<Record<string, unknown>>)
      : [];
    const visibleDealIds = new Set(
      [
        ...(Array.isArray(filtered.openDeals) ? (filtered.openDeals as Array<Record<string, unknown>>) : []),
        ...(Array.isArray(filtered.rottingDeals) ? (filtered.rottingDeals as Array<Record<string, unknown>>) : []),
      ].map((d) => String(d.id)),
    );
    const hideDealOwner = !dealRule.object_access.read || dealRule.hidden_fields.includes('owner_id');
    filtered.meetingPreps = rawPreps
      .filter((p) => {
        const objSlug = String(p.object_slug ?? 'deal');
        if (!getObjectRule(policy, objSlug).object_access.read) return false;
        if (objSlug === 'deal' && dealRule.row_scope !== 'all') {
          if (p.deal_owner_id !== undefined) {
            return matchesRowScope({ owner_id: p.deal_owner_id }, policy, 'deal', actor.actorId, actor.teamIds ?? []);
          }
          return visibleDealIds.has(String(p.record_id ?? ''));
        }
        return true;
      })
      .map((p) => {
        const item: Record<string, unknown> = { ...p, sources: p.kb_sources_json };
        if (hideDealOwner) delete item.deal_owner_id;
        return item;
      });
    return c.json({ ok: true, ...filtered });
  });

  app.get('/v1/pipelines/board', async (c) => {
    const actor = c.get('actor');
    const pipelineQuery = c.req.query('pipeline');
    const rawStageLimit = c.req.query('stage_limit');
    const policy = await resolveActorPolicy(actor);
    const { ownerId, q, rottingOnly, sort } = parsePipelineFilterParams(c, policy);
    const stageLimit = parseBoundedIntParam(rawStageLimit, 'stage_limit', 0, 200);
    assertObjectAccess(policy, 'deal', 'read');
    const board = await cfg.repo.getPipelineBoard(actor, pipelineQuery, {
      stageLimit,
      sort,
      ownerId,
      q,
      rottingOnly,
      rbacScope: buildDealRbacScope(actor, policy),
    });
    const filtered = filterAndMaskPipelineBoard(
      board as unknown as Record<string, unknown>,
      policy,
      actor.actorId,
      actor.teamIds ?? [],
    );
    return c.json({ ok: true, ...filtered });
  });

  app.get('/v1/pipelines/:slug/board', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const rawStageLimit = c.req.query('stage_limit');
    const policy = await resolveActorPolicy(actor);
    const { ownerId, q, rottingOnly, sort } = parsePipelineFilterParams(c, policy);
    const stageLimit = parseBoundedIntParam(rawStageLimit, 'stage_limit', 0, 200);
    assertObjectAccess(policy, 'deal', 'read');
    const board = await cfg.repo.getPipelineBoard(actor, slug, {
      stageLimit,
      sort,
      ownerId,
      q,
      rottingOnly,
      rbacScope: buildDealRbacScope(actor, policy),
    });
    const filtered = filterAndMaskPipelineBoard(
      board as unknown as Record<string, unknown>,
      policy,
      actor.actorId,
      actor.teamIds ?? [],
    );
    return c.json({ ok: true, ...filtered });
  });

  app.get('/v1/pipelines/:slug/stages/:stageSlug/deals', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const stageSlug = c.req.param('stageSlug');
    const rawLimit = c.req.query('limit');
    const rawCursor = c.req.query('cursor');
    const policy = await resolveActorPolicy(actor);
    const { ownerId, q, rottingOnly, sort } = parsePipelineFilterParams(c, policy);
    const limit = parseBoundedIntParam(rawLimit, 'limit', 1, 200);
    assertObjectAccess(policy, 'deal', 'read');
    const page = await cfg.repo.listPipelineStageDeals(actor, slug, stageSlug, {
      limit,
      cursor: rawCursor?.trim() || undefined,
      sort,
      ownerId,
      q,
      rottingOnly,
      rbacScope: buildDealRbacScope(actor, policy),
    });
    const deals = filterAndMaskPipelineStageDeals(
      page.deals,
      policy,
      actor.actorId,
      actor.teamIds ?? [],
    );
    return c.json({
      ok: true,
      pipeline_slug: page.pipeline_slug,
      stage_slug: page.stage_slug,
      deals,
      next_cursor: page.next_cursor,
      has_more: page.has_more,
    });
  });

  const buildContextPayload = async (actor: ActorContext, slug: string, id: string, compact: boolean) => {
    const [ctxOut, policy] = await Promise.all([
      cfg.repo.getRecordContext(actor, slug, id),
      resolveActorPolicy(actor),
    ]);
    const filteredCtx = filterAndMaskRecordContext(
      ctxOut as unknown as Record<string, unknown>,
      slug,
      policy,
      actor.actorId,
      actor.teamIds ?? [],
    ) as unknown as typeof ctxOut;
    return {
      redirectedFrom: filteredCtx.redirectedFrom,
      redirectTargetId: String(filteredCtx.record.id),
      body: compact ? { ok: true, ...compactRecordContext(filteredCtx) } : { ok: true, ...filteredCtx },
    };
  };
  app.get('/v1/objects/:slug/records/:id/context', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    const compact = c.req.query('compact') === '1' || c.req.query('compact') === 'true';
    const [out, allFormulas, relationship, recordLayout] = await Promise.all([
      buildContextPayload(actor, slug, id, compact),
      cfg.repo.pool ? v23.listFormulaFields(actor, slug).catch(() => []) : Promise.resolve([]),
      cfg.repo.pool && (slug === 'company' || slug === 'person' || slug === 'deal')
        ? v24.getRelationshipScore(actor, slug, id).catch(() => null)
        : Promise.resolve(null),
      cfg.repo.pool ? v24.getRecordLayout(actor, slug).catch(() => null) : Promise.resolve(null),
    ]);
    const bodyOut = out.body as Record<string, unknown>;
    if (relationship) bodyOut.relationship = relationship;
    if (recordLayout) bodyOut.record_layout = recordLayout.layout;
    const formulaDefs = allFormulas.filter((f) => f.enabled);
    if (formulaDefs.length > 0) {
      const b = out.body as Record<string, unknown>;
      const rel = (b.related ?? {}) as Record<string, unknown>;
      b.computed_formulas = evaluateFormulaFieldsForRecord(
        formulaDefs.map((f) => ({
          slug: f.slug,
          label: f.label,
          output_type: f.output_type,
          expression: f.expression,
          enabled: f.enabled,
        })) as FormulaFieldDefinition[],
        {
          record: (b.record ?? {}) as Record<string, unknown>,
          related: {
            deals: (rel.deals ?? []) as Array<Record<string, unknown>>,
            people: (rel.people ?? []) as Array<Record<string, unknown>>,
            quotes: (rel.quotes ?? []) as Array<Record<string, unknown>>,
            activities: (b.activities ?? []) as Array<Record<string, unknown>>,
          },
        },
      );
    }
    if (out.redirectedFrom) c.header('X-Merged-Into', out.redirectTargetId);
    return c.json(out.body);
  });
  app.get('/v1/objects/:slug/records/:id/360', async (c) => {
    const compact = c.req.query('compact') === '1' || c.req.query('compact') === 'true';
    const out = await buildContextPayload(c.get('actor'), c.req.param('slug'), c.req.param('id'), compact);
    if (out.redirectedFrom) c.header('X-Merged-Into', out.redirectTargetId);
    return c.json(out.body);
  });

  app.post('/v1/nl-filter', async (c) => {
    const actor = c.get('actor');
    const parsed = nlFilterRequestSchema.parse(await c.req.json());
    const meta = await cfg.repo.getMetadata(actor.orgId);
    const obj = meta.objects.find((o) => o.slug === parsed.object_slug);
    const customFields = Array.isArray(obj?.fields)
      ? (obj.fields as Array<{ slug: string; label: string; field_type: string }>)
      : [];
    const compiled = parseNaturalLanguageFilter(parsed.object_slug, parsed.query, { customFields });
    return c.json({ ok: true, ...compiled });
  });

  // =========================================================================
  // PHASE 1: ACTIVITIES, TASKS, FOLK-STYLE LISTS
  // =========================================================================

  app.post('/v1/activities', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot log activities');
    const parsed = createActivityRequestSchema.parse(await c.req.json());
    const activity = await cfg.repo.createActivity(actor, parsed);
    await events.emit(actor.orgId, 'crm_activity_logged', {
      activity_id: String(activity.id),
      object_slug: parsed.object_slug,
      record_id: parsed.record_id,
      kind: parsed.kind,
      summary: parsed.summary,
      occurred_at: new Date().toISOString(),
    });
    const mentionText = [parsed.summary, parsed.body_text ?? ''].filter(Boolean).join('\n');
    const mentions = await v20
      .notifyMentionsInText(actor, {
        text: mentionText,
        objectSlug: parsed.object_slug,
        recordId: parsed.record_id,
        href: `/records/${parsed.object_slug}/${parsed.record_id}`,
        contextLabel: `${parsed.object_slug} activity`,
      })
      .catch(() => []);
    for (const row of mentions) {
      await events
        .emit(actor.orgId, 'crm_notification_created', {
          notification_id: row.id,
          recipient_actor_id: row.recipient_actor_id,
          kind: row.kind,
          title: row.title,
          href: row.href,
          occurred_at: new Date().toISOString(),
        })
        .catch(() => {});
    }
    return c.json({ ok: true, activity, mentions_notified: mentions.length }, 201);
  });

  app.post('/v1/tasks', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot create tasks');
    const parsed = createTaskRequestSchema.parse(await c.req.json());
    const task = await cfg.repo.createTask(actor, parsed);
    await events.emit(actor.orgId, 'crm_task_created', {
      task_id: String(task.id),
      title: parsed.title,
      priority: parsed.priority ?? 'normal',
      occurred_at: new Date().toISOString(),
    });
    return c.json({ ok: true, task }, 201);
  });

  app.patch('/v1/tasks/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot update tasks');
    const parsed = updateTaskRequestSchema.parse(await c.req.json());
    const task = await cfg.repo.updateTask(actor, c.req.param('id'), parsed);
    await events.emit(actor.orgId, 'crm_task_updated', {
      task_id: String(task.id),
      status: String(task.status ?? parsed.status ?? 'open'),
      occurred_at: new Date().toISOString(),
    });
    return c.json({ ok: true, task });
  });

  app.get('/v1/lists', async (c) => {
    const actor = c.get('actor');
    const lists = await cfg.repo.listLists(actor);
    return c.json({ ok: true, lists });
  });

  app.post('/v1/lists/:slug/entries', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot edit lists');
    const parsed = listEntryRequestSchema.parse(await c.req.json());
    const entry = await cfg.repo.upsertListEntry(actor, c.req.param('slug'), parsed.record_id, parsed.entry_values, parsed.add_only);
    if (!entry) return c.json({ ok: true, skipped: true });
    return c.json({ ok: true, entry }, 201);
  });

  app.delete('/v1/lists/:slug/entries/:recordId', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot edit lists');
    const out = await cfg.repo.removeListEntry(actor, c.req.param('slug'), c.req.param('recordId'));
    return c.json({ ok: true, ...out });
  });

  // =========================================================================
  // PHASE 1: CSV BULK IMPORT + DEDUPE PREVIEW, ROUTING, CDP COHORT BRIDGE
  // =========================================================================

  app.post('/v1/bulk/csv', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot import CSV');
    const parsed = csvBulkRequestSchema.parse(await c.req.json());
    const csv = parseCsvRecords(parsed.csv_text, parsed.object_slug, parsed.column_map);
    if (csv.fatalError) {
      throw new CrmDomainError(422, 'MALFORMED_CSV', csv.fatalError.message, csv.fatalError.details);
    }
    if (parsed.dry_run) {
      const preview = await cfg.repo.previewCsvDedupe(actor, parsed.object_slug, parsed.unique_field, csv.rows);
      return c.json({ ok: true, dryRun: true, headers: csv.headers, warnings: csv.warnings, errors: csv.errors, ...preview });
    }
    if (csv.errors.length > 0) {
      throw new CrmDomainError(422, 'INVALID_CSV_VALUE', csv.errors[0]!.message, {
        errors: csv.errors,
        warnings: csv.warnings,
      });
    }
    const job = await cfg.repo.createBulkIngestJob(actor, parsed.object_slug, parsed.unique_field, csv.rows);
    return c.json({ ok: true, dryRun: false, headers: csv.headers, warnings: csv.warnings, job }, 201);
  });

  app.post('/v1/routing/inbound', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot route leads');
    const parsed = inboundLeadRouteRequestSchema.parse(await c.req.json());
    const routed = await cfg.repo.routeInboundLead(actor, parsed);
    const notificationStatus = await notifyAssignment(events, actor.orgId, routed, parsed.source);
    return c.json({ ok: true, ...routed, notification_status: notificationStatus }, 201);
  });

  app.post('/v1/cdp/cohort-sync', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot sync cohorts');
    const parsed = cdpCohortSyncRequestSchema.parse(await c.req.json());
    const result = await cfg.repo.syncCdpCohort(actor, parsed);
    return c.json({ ok: true, ...result });
  });

  // =========================================================================
  // PHASE 2: LANE 1 REP MAILBOXES, PRIVACY-TIER SYNC, DAILY CAP & SIGNED BCC
  // =========================================================================

  app.get('/v1/mailboxes', async (c) => {
    const actor = c.get('actor');
    const mailboxes = await phase2.listMailboxes(actor);
    return c.json({
      ok: true,
      mailboxes: mailboxes.map((m) => serializeMailboxForActor(actor, m)),
    });
  });

  app.post('/v1/mailboxes', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot connect mailboxes');
    await phase4.assertMailboxQuotaAvailable(actor.orgId);
    const parsed = createMailboxRequestSchema.parse(await c.req.json());
    const mailbox = await phase2.createMailbox(actor, parsed);
    const bccAddress =
      isAgentActor(actor) || !configuredReplyToDomain || !cfg.replySigningSecret?.trim()
        ? undefined
        : buildSignedBccAddress(actor.orgId, String(mailbox.id), configuredReplyToDomain, cfg.replySigningSecret);
    return c.json({ ok: true, mailbox, ...(bccAddress ? { bcc_address: bccAddress } : {}) }, 201);
  });

  app.post('/v1/mailboxes/imap', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot connect IMAP mailboxes');
    if (!cfg.vaultMasterKey) {
      throw new CrmDomainError(
        503,
        'VAULT_NOT_CONFIGURED',
        'CRM_VAULT_MASTER_KEY is required to seal IMAP/SMTP/CalDAV credentials safely.',
      );
    }
    await phase4.assertMailboxQuotaAvailable(actor.orgId);
    const body = (await c.req.json()) as Record<string, unknown>;
    const emailAddress = typeof body.email_address === 'string' ? body.email_address.trim().toLowerCase() : '';
    if (!emailAddress || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailAddress)) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'A valid email_address is required');
    }
    const privacyTier =
      body.privacy_tier === 'subject_and_metadata' || body.privacy_tier === 'full_content'
        ? body.privacy_tier
        : 'metadata_only';
    const dailySendCapRaw = Number(body.daily_send_cap ?? 100);
    const dailySendCap =
      Number.isInteger(dailySendCapRaw) && dailySendCapRaw >= 1 && dailySendCapRaw <= 500 ? dailySendCapRaw : 100;

    const creds = parseImapSmtpConfig({
      imapHost: body.imap_host,
      imapPort: Number(body.imap_port),
      smtpHost: body.smtp_host,
      smtpPort: Number(body.smtp_port),
      ...(body.caldav_url ? { caldavUrl: body.caldav_url } : {}),
      username: typeof body.username === 'string' && body.username.trim() ? body.username.trim() : emailAddress,
      password: body.password,
      tls: true,
    });

    const emailSlug = emailAddress.replace(/[^a-z0-9._-]/g, '_').slice(0, 120);
    const bindingRef = `vault:imap_smtp/${emailSlug}`;
    const sealed = sealImapSmtpCredentials(creds, `${actor.orgId}:${bindingRef}`, cfg.vaultMasterKey);
    const binding = await oauthVault.upsertSealedBinding(actor, {
      bindingRef,
      provider: 'imap_smtp',
      accountEmail: emailAddress,
      scopes: creds.caldavUrl ? ['imap', 'smtp', 'caldav'] : ['imap', 'smtp'],
      keyVersion: sealed.keyVersion,
      sealedIv: sealed.iv,
      sealedTag: sealed.tag,
      sealedCiphertext: sealed.ciphertext,
      tokenExpiresAt: new Date(Date.now() + 365 * 86_400_000).toISOString(),
    });

    const mailbox = await phase2.createMailbox(actor, {
      email_address: emailAddress,
      provider: 'imap_smtp',
      connect_binding_ref: bindingRef,
      privacy_tier: privacyTier,
      daily_send_cap: dailySendCap,
    });
    const bccAddress =
      isAgentActor(actor) || !configuredReplyToDomain || !cfg.replySigningSecret?.trim()
        ? undefined
        : buildSignedBccAddress(actor.orgId, String(mailbox.id), configuredReplyToDomain, cfg.replySigningSecret);

    let calendar: Record<string, unknown> | null = null;
    if (creds.caldavUrl) {
      calendar = await workspace.upsertCalendarConnection(actor, {
        provider: 'caldav',
        calendar_email: emailAddress,
        connect_binding_ref: bindingRef,
        timezone: typeof body.timezone === 'string' && body.timezone.trim() ? body.timezone.trim() : 'America/New_York',
      });
    }

    return c.json(
      {
        ok: true,
        sealed: true,
        binding_ref: binding.binding_ref,
        mailbox,
        ...(bccAddress ? { bcc_address: bccAddress } : {}),
        calendar,
      },
      201,
    );
  });

  app.post('/v1/mailboxes/:id/sync', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot sync mailboxes');
    const mailboxId = c.req.param('id');
    const parsed = syncMailboxRequestSchema.parse(await c.req.json().catch(() => ({})));
    const out = await runMailboxSyncForActor(actor, mailboxId, {
      messages: parsed.messages,
      nextCursor: parsed.next_cursor,
      explicitAccessToken: c.req.header('x-connect-access-token') ?? undefined,
    });
    return c.json(out);
  });

  const executeMailboxSendForActor = async (
    actor: ActorContext,
    mailboxId: string,
    opts: {
      toEmail: string;
      subject: string;
      text: string;
      headers?: Record<string, string>;
      threadId?: string;
      inReplyTo?: string;
      references?: string[];
      idempotencyKey: string;
      explicitAccessToken?: string;
      persistPendingClaim?: boolean;
    },
  ) => {
    const state = await phase2.getRecipientConsentAndDailyCount(actor, mailboxId, opts.toEmail);
    const mailbox = state.mailbox;
    const rawProvider = String(mailbox.provider ?? '');
    const provider = normalizeRepMailboxProvider(rawProvider);
    const mailboxStatus = String(mailbox.status ?? 'active');

    if (mailboxStatus === 'revoked' || mailboxStatus === 'error') {
      throw mailboxCredentialsUnavailableError(
        'sending',
        rawProvider || provider,
        mailboxId,
        `Mailbox status is '${mailboxStatus}'`,
      );
    }

    enforceRepSendPolicy({
      dailySentCount: state.dailySentCount,
      dailySendCap: Number(mailbox.daily_send_cap ?? 100),
      recipientConsentState: state.recipientConsentState,
      mailboxStatus,
    });

    if (provider === 'bcc') {
      throw new MailPolicyError('BCC_CAPTURE_ONLY', 'BCC mailboxes are capture-only and cannot send outbound email');
    }

    const senderEmail = String(mailbox.email_address);
    assertSafeHeaderValue(opts.subject, 'Subject');
    assertSafeHeaderValue(opts.toEmail, 'To');
    const safeThreadId =
      opts.threadId !== undefined ? assertSafeHeaderValue(opts.threadId, 'Thread-Id').trim() || undefined : undefined;
    const safeInReplyTo =
      opts.inReplyTo !== undefined ? assertSafeHeaderValue(opts.inReplyTo, 'In-Reply-To').trim() || undefined : undefined;
    const safeReferences = opts.references?.length
      ? opts.references.map((ref) => assertSafeHeaderValue(ref, 'References').trim()).filter(Boolean)
      : undefined;
    const outboundInput = {
      fromEmail: senderEmail,
      toEmail: opts.toEmail,
      subject: opts.subject,
      text: opts.text,
      ...(opts.headers ? { headers: opts.headers } : {}),
      ...(safeThreadId ? { threadId: safeThreadId } : {}),
      ...(safeInReplyTo ? { inReplyTo: safeInReplyTo } : {}),
      ...(safeReferences?.length ? { references: safeReferences } : {}),
      idempotencyKey: opts.idempotencyKey,
    };

    // Validate credentials and resolve transport BEFORE persisting the pre-send uncertain claim,
    // so disconnected mailboxes fail closed with 503 and 0 sync events.
    let resolvedOAuthToken: string | undefined;
    let resolvedOAuthAdapter: RepMailboxAdapter | undefined;
    let hasCustomOAuthAdapter = false;
    let customImapAdapter: RepMailboxAdapter | undefined;

    if (!shadow?.enabled) {
      if (provider === 'imap_smtp') {
        customImapAdapter = cfg.mailboxAdapters?.imap_smtp;
        if (!(customImapAdapter && mailboxAdapters.imap_smtp) && !mailbox.connect_binding_ref) {
          throw mailboxCredentialsUnavailableError(
            'sending',
            rawProvider || provider,
            mailboxId,
            'Missing IMAP/SMTP credential binding',
          );
        }
      } else if (provider === 'gmail' || provider === 'm365') {
        resolvedOAuthToken =
          opts.explicitAccessToken?.trim() ||
          (mailbox.connect_binding_ref
            ? await oauthBroker.resolveAccessToken(actor.orgId, String(mailbox.connect_binding_ref), {
                requiredOperation: 'send',
              })
            : undefined);
        const customAdapter = cfg.mailboxAdapters?.[provider];
        hasCustomOAuthAdapter = isCustomNonBuiltinMailboxAdapter(provider, customAdapter);
        if (!hasCustomOAuthAdapter && !resolvedOAuthToken) {
          throw mailboxCredentialsUnavailableError(
            'sending',
            rawProvider || provider,
            mailboxId,
            'Unable to resolve OAuth or Connect access token',
          );
        }
        resolvedOAuthAdapter = mailboxAdapters[provider];
        if (!resolvedOAuthAdapter) {
          throw mailboxCredentialsUnavailableError(
            'sending',
            rawProvider || provider,
            mailboxId,
            `No mailbox adapter configured for provider '${provider}'`,
          );
        }
      } else {
        throw mailboxCredentialsUnavailableError(
          'sending',
          rawProvider || provider,
          mailboxId,
          `Unsupported mailbox provider '${rawProvider || provider}'`,
        );
      }
    }

    const tier = String(mailbox.privacy_tier ?? 'metadata_only') as MailboxPrivacyTier;
    const dailySendCap = Number(mailbox.daily_send_cap ?? 100);
    const isSimulatedSend =
      Boolean(shadow?.enabled) ||
      (provider === 'imap_smtp' &&
        Boolean(customImapAdapter) &&
        (customImapAdapter as { simulated?: boolean }).simulated === true) ||
      ((provider === 'gmail' || provider === 'm365') &&
        hasCustomOAuthAdapter &&
        (cfg.mailboxAdapters?.[provider] as { simulated?: boolean } | undefined)?.simulated === true);

    const attemptedAt = new Date().toISOString();
    let reservedDailySendCount: number | null = null;
    if (!isSimulatedSend && isLivePostgresPool(cfg.repo.pool)) {
      const reserved = await reserveMailboxDailySendSlot(
        { pool: cfg.repo.pool, orgId: actor.orgId },
        { mailboxId, dailyCap: dailySendCap, now: new Date(attemptedAt) },
      );
      if (!reserved.allowed) {
        throw new MailPolicyError(
          'DAILY_SEND_CAP_REACHED',
          `Mailbox daily send cap reached (${reserved.sendCount}/${reserved.dailyCap})`,
        );
      }
      reservedDailySendCount = reserved.sendCount;
    }

    let pendingClaim: Awaited<ReturnType<CrmPhase2Repository['beginOutboundMailboxSend']>> | null = null;
    if (opts.persistPendingClaim) {
      try {
        pendingClaim = await phase2.beginOutboundMailboxSend(actor, {
          mailboxId,
          idempotencyKey: opts.idempotencyKey,
          toEmail: opts.toEmail,
          provider,
          privacyTier: tier,
          occurredAt: attemptedAt,
          threadId: safeThreadId ?? null,
          inReplyTo: safeInReplyTo ?? null,
          subjectMetadata: opts.subject,
        });
      } catch (claimErr) {
        if (reservedDailySendCount !== null && isLivePostgresPool(cfg.repo.pool)) {
          await releaseMailboxDailySendSlot(
            { pool: cfg.repo.pool, orgId: actor.orgId },
            { mailboxId, now: new Date(attemptedAt) },
          ).catch(() => {});
        }
        throw claimErr;
      }
    }

    let externalMessageId: string;
    let resolvedThreadId: string | null = safeThreadId ?? null;
    let resolvedRfcMessageId: string | null = null;
    let deliveryStatus: MailboxDeliveryStatus;
    let simulatedFlag = false;

    try {
      if (shadow?.enabled) {
        if (mailboxAdapters[provider]) {
          const sent = await mailboxAdapters[provider]!.send(outboundInput);
          externalMessageId = sent.externalMessageId;
          resolvedThreadId = sent.threadId ?? resolvedThreadId;
          resolvedRfcMessageId = sent.rfcMessageId ?? null;
        } else {
          const sunk = await dispatchCrmShadowWebhook(
            shadow,
            'mailbox_send',
            {
              mailboxId,
              provider,
              fromEmail: senderEmail,
              toEmail: opts.toEmail,
              subject: opts.subject,
              text: opts.text,
              threadId: safeThreadId ?? null,
              inReplyTo: safeInReplyTo ?? null,
              ...(safeReferences?.length ? { references: safeReferences } : {}),
              idempotencyKey: opts.idempotencyKey,
            },
            { idempotencyKey: opts.idempotencyKey, fetch: cfg.shadowFetch },
          );
          if (!sunk.ok) {
            throw new CrmDomainError(502, 'MAILBOX_DELIVERY_FAILED', sunk.error ?? 'CRM shadow mailbox send failed');
          }
          externalMessageId = sunk.receiptId;
        }
        deliveryStatus = 'simulated';
        simulatedFlag = true;
      } else if (provider === 'imap_smtp') {
        if (customImapAdapter && mailboxAdapters.imap_smtp) {
          const sent = await mailboxAdapters.imap_smtp.send(outboundInput);
          externalMessageId = sent.externalMessageId;
          resolvedThreadId = sent.threadId ?? resolvedThreadId;
          resolvedRfcMessageId = sent.rfcMessageId ?? null;
          simulatedFlag = (customImapAdapter as { simulated?: boolean }).simulated === true;
          deliveryStatus = simulatedFlag ? 'simulated' : 'provider_accepted';
        } else {
          const sent = await sendViaSealedImapSmtp(
            { vault: oauthVault, vaultMasterKey: cfg.vaultMasterKey },
            {
              orgId: actor.orgId,
              bindingRef: String(mailbox.connect_binding_ref),
              message: outboundInput,
            },
          );
          externalMessageId = sent.externalMessageId;
          resolvedThreadId = sent.threadId ?? resolvedThreadId;
          resolvedRfcMessageId = sent.rfcMessageId ?? null;
          deliveryStatus = 'provider_accepted';
        }
      } else {
        const sent = await resolvedOAuthAdapter!.send(outboundInput, { accessToken: resolvedOAuthToken });
        externalMessageId = sent.externalMessageId;
        resolvedThreadId = sent.threadId ?? resolvedThreadId;
        resolvedRfcMessageId = sent.rfcMessageId ?? null;
        simulatedFlag =
          hasCustomOAuthAdapter &&
          (cfg.mailboxAdapters?.[provider] as { simulated?: boolean } | undefined)?.simulated === true;
        deliveryStatus = simulatedFlag ? 'simulated' : 'provider_accepted';
      }
    } catch (err) {
      if (
        err instanceof MailPolicyError &&
        (err.code === 'IMAP_CREDENTIALS_UNAVAILABLE' ||
          err.code === 'IMAP_CREDENTIALS_UNSEAL_FAILED' ||
          err.code === 'MISSING_CONNECT_TOKEN' ||
          err.code === 'MAILBOX_INSUFFICIENT_SCOPE')
      ) {
        if (reservedDailySendCount !== null && isLivePostgresPool(cfg.repo.pool)) {
          await releaseMailboxDailySendSlot(
            { pool: cfg.repo.pool, orgId: actor.orgId },
            { mailboxId, now: new Date(attemptedAt) },
          ).catch(() => {});
        }
        if (pendingClaim) {
          await phase2
            .cancelPendingOutboundMailboxSend(actor, {
              mailboxId,
              pendingEventId: pendingClaim.pendingEventId,
              pendingExternalMessageId: pendingClaim.pendingExternalMessageId,
            })
            .catch(() => {});
        }
        if (err.code === 'MAILBOX_INSUFFICIENT_SCOPE') {
          throw new CrmDomainError(403, 'MAILBOX_INSUFFICIENT_SCOPE', err.message, {
            mailbox_id: mailboxId,
            provider: rawProvider || provider,
            reconnect_required: true,
            reconsent_required: true,
          });
        }
        throw mailboxCredentialsUnavailableError('sending', rawProvider || provider, mailboxId, err.message);
      }
      if (pendingClaim) {
        await phase2
          .recordUncertainOutboundMailboxSend(actor, {
            mailboxId,
            pendingEventId: pendingClaim.pendingEventId,
            pendingExternalMessageId: pendingClaim.pendingExternalMessageId,
            idempotencyKey: opts.idempotencyKey,
            provider,
            externalMessageId: null,
            deliveryStatus: null,
            toEmail: opts.toEmail,
            errorMessage: err instanceof Error ? err.message : String(err),
          })
          .catch(() => {});
      }
      throw err;
    }

    if (!externalMessageId || !externalMessageId.trim()) {
      if (pendingClaim) {
        await phase2
          .recordUncertainOutboundMailboxSend(actor, {
            mailboxId,
            pendingEventId: pendingClaim.pendingEventId,
            pendingExternalMessageId: pendingClaim.pendingExternalMessageId,
            idempotencyKey: opts.idempotencyKey,
            provider,
            externalMessageId: null,
            deliveryStatus,
            toEmail: opts.toEmail,
            errorMessage: 'Mail provider did not return a confirmed message identifier.',
          })
          .catch(() => {});
      }
      throw new CrmDomainError(
        502,
        'MAILBOX_DELIVERY_UNCONFIRMED',
        'Mail provider did not return a confirmed message identifier.',
      );
    }

    const classified = classifyMailDeliveryResult({
      provider,
      simulated: simulatedFlag,
      shadow: shadow?.enabled,
      delivery_status: deliveryStatus,
      messageId: externalMessageId,
    });

    return {
      state,
      mailbox,
      provider,
      senderEmail,
      tier,
      externalMessageId,
      threadId: resolvedThreadId,
      rfcMessageId: resolvedRfcMessageId,
      dailySentCount: reservedDailySendCount ?? state.dailySentCount + 1,
      pendingClaim,
      classified,
    };
  };

  app.post('/v1/mailboxes/:id/send', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot send mail');
    const mailboxId = c.req.param('id');
    const parsed = sendMailboxEmailRequestSchema.parse(await c.req.json());
    const idempotencyKey =
      parsed.idempotency_key ??
      c.req.header('idempotency-key')?.trim() ??
      `l1_${mailboxId.slice(0, 8)}_${Date.now()}_${randomUUID().slice(0, 8)}`;

    const sent = await executeMailboxSendForActor(actor, mailboxId, {
      toEmail: parsed.to_email,
      subject: parsed.subject,
      text: parsed.text,
      threadId: parsed.thread_id,
      inReplyTo: parsed.in_reply_to_message_id,
      references: parsed.references,
      idempotencyKey,
      explicitAccessToken: c.req.header('x-connect-access-token') ?? undefined,
      persistPendingClaim: true,
    });

    const redacted = applyPrivacyTier(
      {
        externalMessageId: sent.externalMessageId,
        threadId: sent.threadId,
        rfcMessageId: sent.rfcMessageId,
        inReplyTo: parsed.in_reply_to_message_id ?? null,
        direction: 'outbound',
        fromEmail: sent.senderEmail,
        toEmails: [parsed.to_email],
        subject: parsed.subject,
        bodyText: parsed.text,
        occurredAt: new Date().toISOString(),
      },
      sent.tier,
    );
    try {
      await phase2.finalizeOutboundMailboxSend(actor, {
        mailboxId,
        pendingEventId: sent.pendingClaim!.pendingEventId,
        pendingExternalMessageId: sent.pendingClaim!.pendingExternalMessageId,
        idempotencyKey,
        provider: sent.provider,
        deliveryStatus: sent.classified.delivery_status,
        message: redacted,
      });
    } catch (persistErr) {
      await phase2
        .recordUncertainOutboundMailboxSend(actor, {
          mailboxId,
          pendingEventId: sent.pendingClaim!.pendingEventId,
          pendingExternalMessageId: sent.pendingClaim!.pendingExternalMessageId,
          idempotencyKey,
          provider: sent.provider,
          externalMessageId: sent.externalMessageId,
          deliveryStatus: sent.classified.delivery_status,
          toEmail: parsed.to_email,
          errorMessage: persistErr instanceof Error ? persistErr.message : String(persistErr),
        })
        .catch(() => {});
      throw new CrmDomainError(
        502,
        'MAILBOX_DELIVERY_PERSISTENCE_UNCERTAIN',
        'Mail provider accepted the message, but CRM could not finalize the outbound sync record. Reconcile before retrying.',
        {
          mailbox_id: mailboxId,
          provider: sent.provider,
          external_message_id: sent.externalMessageId,
          delivery_status: sent.classified.delivery_status,
          idempotency_key: idempotencyKey,
          pending_event_id: sent.pendingClaim!.pendingEventId,
          reconciliation_required: true,
        },
      );
    }
    return c.json({
      ok: true,
      provider: sent.provider,
      transport_provider: sent.provider,
      sender_email: sent.senderEmail,
      mailbox_id: mailboxId,
      thread_id: sent.threadId,
      delivery_status: sent.classified.delivery_status,
      simulated: sent.classified.simulated,
      external_message_id: sent.externalMessageId,
      daily_sent_count: sent.dailySentCount,
      daily_send_cap: Number(sent.mailbox.daily_send_cap ?? 100),
    });
  });

  const verifyBccForwardSecret = (c: Context): Response | null => {
    const expected =
      cfg.bccForwardSecret?.trim() ||
      process.env.CRM_BCC_FORWARD_SECRET?.trim() ||
      process.env.BCC_FORWARD_BEARER_TOKEN?.trim() ||
      '';
    if (!expected) return null;
    const authHeader = c.req.header('authorization') ?? '';
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const supplied = bearer || c.req.header('x-archway-bcc-secret')?.trim() || '';
    if (!timingSafeTokenEqual(supplied, expected)) {
      return c.json(
        { ok: false, error: { code: 'UNAUTHORIZED', message: 'Invalid or missing BCC forward secret' } },
        401,
      );
    }
    return null;
  };

  // Zero-OAuth Cloudflare Email Routing Signed BCC webhook
  app.post('/v1/mail/inbound/bcc', async (c) => {
    const secretErr = verifyBccForwardSecret(c);
    if (secretErr) return secretErr;
    const parsed = inboundBccWebhookSchema.parse(await c.req.json());
    const verified = verifySignedBccAddress(parsed.bcc_address, cfg.replySigningSecret);
    if (!verified.ok) {
      return c.json({ ok: false, error: { code: 'INVALID_BCC_SIGNATURE', message: 'Invalid signed BCC address' } }, 401);
    }
    const actor: ActorContext = {
      orgId: verified.orgId,
      actorId: 'cloudflare-bcc-worker',
      actorKind: 'sync',
      sourceKind: 'sync',
      role: 'admin',
    };
    const mailbox = await phase2.getMailbox(actor, verified.mailboxId);
    const tier = String(mailbox.privacy_tier ?? 'metadata_only') as MailboxPrivacyTier;
    const isOutbound = parsed.from_email.toLowerCase().includes(String(mailbox.email_address).toLowerCase());
    const redacted = prepareMailboxMessage(
      {
        externalMessageId: parsed.external_message_id,
        threadId: parsed.thread_id ?? null,
        rfcMessageId: parsed.rfc_message_id ?? null,
        inReplyTo: parsed.in_reply_to ?? null,
        direction: isOutbound ? 'outbound' : 'inbound',
        fromEmail: parsed.from_email,
        toEmails: parsed.to_emails,
        subject: parsed.subject,
        bodyText: parsed.body_text ?? null,
        occurredAt: parsed.occurred_at ?? new Date().toISOString(),
      },
      tier,
    );
    const { inbound, ...out } = await phase2.ingestMailboxMessages(actor, verified.mailboxId, [redacted]);
    let replyIntent: Record<string, unknown> | null = null;
    const event = inbound.get(parsed.external_message_id);
    if (event && !isOutbound && (parsed.body_text || parsed.subject)) {
      const classified = await processInboundReplyIntent(workerDeps, actor, {
        fromEmail: parsed.from_email,
        subject: parsed.subject,
        bodyText: parsed.body_text ?? '',
        externalMessageId: parsed.external_message_id,
      }, { mailboxEvent: { ...event, tier } }).catch(() => null);
      if (classified) {
        replyIntent = {
          intent: classified.classification.intent,
          confidence_bps: classified.classification.confidenceBps,
          proposal_id: classified.proposal ? String(classified.proposal.id) : null,
          compliance_enforced: Boolean(classified.complianceEnforcement?.personUpdated),
        };
      }
    }
    return c.json({
      ok: true,
      org_id: verified.orgId,
      mailbox_id: verified.mailboxId,
      privacy_tier: tier,
      ...out,
      reply_intent: replyIntent,
    });
  });

  app.post('/v1/mail/inbound/reply', async (c) => {
    const secretErr = verifyBccForwardSecret(c);
    if (secretErr) return secretErr;
    const parsed = inboundReplyWebhookSchema.parse(await c.req.json());
    const verified = verifySignedRecordReplyTo(parsed.reply_address, cfg.replySigningSecret);
    if (!verified.ok) {
      return c.json(
        { ok: false, error: { code: 'INVALID_REPLY_SIGNATURE', message: 'Invalid signed Reply-To address' } },
        401,
      );
    }

    const actor: ActorContext = {
      orgId: verified.orgId,
      actorId: 'cloudflare-reply-worker',
      actorKind: 'sync',
      sourceKind: 'sync',
      role: 'admin',
    };

    const matchedProbe = isLivePostgresPool(cfg.repo.pool)
      ? await mailboxBackfillRepo
          .matchInboundReplyProbe(
            actor,
            verified.targetKind === 'mailbox' ? verified.recordId : null,
            {
              toAddresses: [parsed.reply_address, ...parsed.to_emails],
              inReplyTo: parsed.in_reply_to ?? null,
              subject: parsed.subject,
              receivedAt: parsed.occurred_at ?? new Date().toISOString(),
            },
          )
          .catch(() => null)
      : null;

    if (verified.targetKind === 'mailbox') {
      if (matchedProbe) {
        await events.emit(actor.orgId, 'crm_mailbox_reply_probe_verified', {
          mailbox_id: matchedProbe.mailbox_id,
          probe_id: matchedProbe.id,
          verified_at: matchedProbe.verified_at,
          occurred_at: parsed.occurred_at ?? new Date().toISOString(),
        });
        return c.json({
          ok: true,
          org_id: verified.orgId,
          target_kind: 'mailbox',
          object_slug: 'mailbox',
          record_id: verified.recordId,
          activity_id: null,
          probe_matched: true,
          reply_intent: null,
          reply_probe_verified: true,
          reply_probe_id: matchedProbe.id,
        });
      }
      return c.json({
        ok: true,
        org_id: verified.orgId,
        target_kind: 'mailbox',
        object_slug: null,
        record_id: verified.recordId,
        activity_id: null,
        probe_matched: false,
        reply_intent: null,
      });
    }

    let targetObjectSlug: string = verified.targetKind;
    let targetRecordId: string = verified.recordId;
    let dealId: string | undefined = verified.targetKind === 'deal' ? verified.recordId : undefined;
    let personId: string | undefined = verified.targetKind === 'person' ? verified.recordId : undefined;

    if (verified.targetKind === 'quote') {
      const quote = await cfg.repo.getQuote(actor, verified.recordId).catch(() => null);
      if (quote?.deal_id) {
        targetObjectSlug = 'deal';
        targetRecordId = String(quote.deal_id);
        dealId = targetRecordId;
      }
    } else if (verified.targetKind === 'proposal') {
      const proposal = await wave6.getAgentProposal(actor, verified.recordId).catch(() => null);
      if (proposal?.object_slug && proposal?.record_id) {
        targetObjectSlug = String(proposal.object_slug);
        targetRecordId = String(proposal.record_id);
        if (proposal.deal_id) dealId = String(proposal.deal_id);
        if (proposal.person_id) personId = String(proposal.person_id);
      }
    }

    let activity: Record<string, unknown> | null = null;
    if (targetObjectSlug !== 'quote' && targetObjectSlug !== 'proposal') {
      activity = await cfg.repo
        .createActivity(actor, {
          object_slug: targetObjectSlug,
          record_id: targetRecordId,
          kind: 'email',
          summary: `Inbound reply from ${parsed.from_email}: ${parsed.subject || '(No subject)'}`.slice(0, 240),
          body_text: parsed.body_text ?? parsed.subject ?? '',
          visibility_level: 'workspace',
          occurred_at: parsed.occurred_at,
        })
        .catch(() => null);
    }

    await events.emit(actor.orgId, 'crm_email_received', {
      object_slug: targetObjectSlug,
      record_id: targetRecordId,
      from_email: parsed.from_email,
      subject: parsed.subject,
      external_message_id: parsed.external_message_id,
      activity_id: activity ? String(activity.id) : null,
      occurred_at: parsed.occurred_at ?? new Date().toISOString(),
    });

    const targetRec =
      targetObjectSlug !== 'quote' && targetObjectSlug !== 'proposal'
        ? await cfg.repo.getRecord(actor, targetObjectSlug, targetRecordId).catch(() => null)
        : null;
    await notifyAndBroadcast(actor, {
      recipient_actor_id: targetRec?.record?.owner_id ? String(targetRec.record.owner_id) : 'operator',
      kind: 'buyer_reply',
      title: `Reply from ${parsed.from_email}: ${parsed.subject || '(No subject)'}`,
      body: parsed.body_text ?? parsed.subject ?? null,
      object_slug: targetObjectSlug,
      record_id: targetRecordId,
      href: targetObjectSlug === 'quote' || targetObjectSlug === 'proposal' ? '/inbox' : `/records/${targetObjectSlug}/${targetRecordId}`,
    });

    let replyIntent: Record<string, unknown> | null = null;
    if (parsed.body_text || parsed.subject) {
      const classified = await processInboundReplyIntent(workerDeps, actor, {
        fromEmail: parsed.from_email,
        subject: parsed.subject,
        bodyText: parsed.body_text || parsed.subject,
        dealId,
        personId,
        externalMessageId: parsed.external_message_id,
      }).catch(() => null);
      if (classified) {
        replyIntent = {
          intent: classified.classification.intent,
          confidence_bps: classified.classification.confidenceBps,
          proposal_id: classified.proposal ? String(classified.proposal.id) : null,
          compliance_enforced: Boolean(classified.complianceEnforcement?.personUpdated),
        };
      }
    }

    return c.json({
      ok: true,
      org_id: verified.orgId,
      target_kind: verified.targetKind,
      object_slug: targetObjectSlug,
      record_id: targetRecordId,
      activity_id: activity ? String(activity.id) : null,
      reply_intent: replyIntent,
    });
  });

  // =========================================================================
  // PHASE 2: SIGNED PUBLIC PORTALS (ASTRO QUOTE ROOM, LEAD FORM, BOOKINGS)
  // =========================================================================

  app.get('/v1/workspace/portal-branding', async (c) => {
    const actor = c.get('actor');
    const branding = await phase2.getPortalBranding(actor.orgId);
    return c.json({ ok: true, branding });
  });

  app.put('/v1/workspace/portal-branding', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only workspace admins can update portal branding');
    }
    const parsed = portalBrandingSchema.parse(await c.req.json());
    const branding = await phase2.upsertPortalBranding(actor, parsed);
    return c.json({ ok: true, branding });
  });

  app.get('/v1/workspace/gtm-scoring', async (c) => {
    const actor = c.get('actor');
    const policy = await phase2.getGtmScoringPolicy(actor.orgId);
    return c.json({ ok: true, policy });
  });

  app.get('/v1/workspace/sync-readiness', async (c) => {
    const actor = c.get('actor');
    const [mailboxes, calendars, enrichPolicy, slackConn, funnel] = await Promise.all([
      phase2.listMailboxes(actor).catch(() => []),
      workspace.listCalendarConnections(actor).catch(() => []),
      v24.getEnrichmentPolicy(actor).catch(() => null),
      v24.getSlackConnection(actor).catch(() => null),
      phase2.getWebsiteFunnelAnalytics(actor).catch(() => null),
    ]);
    const oauthStatus = oauthBroker.getStatus();
    const activeFormsOrTrackers = Number(funnel?.active_forms ?? 0) + Number(funnel?.active_trackers ?? 0);
    const checks = {
      mailbox_connected: mailboxes.length > 0,
      calendar_connected: calendars.length > 0,
      auto_enrich_enabled: Boolean(enrichPolicy?.auto_enrich_on_create),
      slack_connected: Boolean(slackConn?.enabled),
      web_capture_live: activeFormsOrTrackers > 0,
    };
    const completed = Object.values(checks).filter(Boolean).length;
    const total = Object.keys(checks).length;
    const nextAction = !checks.mailbox_connected
      ? 'connect_mailbox'
      : !checks.calendar_connected
        ? 'connect_calendar'
        : !checks.auto_enrich_enabled
          ? 'enable_enrichment'
          : !checks.slack_connected
            ? 'connect_slack'
            : !checks.web_capture_live
              ? 'install_web_capture'
              : 'ready';
    return c.json({
      ok: true,
      readiness: {
        score_pct: Math.round((completed / total) * 100),
        completed_count: completed,
        total_count: total,
        next_action: nextAction,
        checks,
        counts: {
          mailboxes: mailboxes.length,
          calendars: calendars.length,
          active_forms_or_trackers: activeFormsOrTrackers,
        },
        mailboxes: mailboxes.slice(0, 5).map((m) => ({
          id: String(m.id),
          email_address: String(m.email_address ?? ''),
          provider: String(m.provider ?? 'imap'),
          status: String(m.status ?? 'active'),
        })),
        oauth_providers: oauthStatus,
      },
    });
  });

  app.put('/v1/workspace/gtm-scoring', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only workspace admins can update GTM ICP scoring rules');
    }
    const parsed = gtmScoringPolicySchema.parse(await c.req.json());
    const policy = await phase2.upsertGtmScoringPolicy(actor, parsed);
    return c.json({ ok: true, policy });
  });

  // =========================================================================
  // WAVE O: GIT-BACKED GTM CONFIG-AS-CODE BUNDLE (EXPORT, DIFF, APPLY)
  // =========================================================================

  const exportLiveGtmBundle = async (actor: ActorContext): Promise<GtmConfigBundle> => {
    const [branding, scoring, pipelines, sequences, playbooks, vfsEntries] = await Promise.all([
      phase2.getPortalBranding(actor.orgId),
      phase2.getGtmScoringPolicy(actor.orgId),
      pipelinesRepo.listPipelines(actor, { includeArchived: false }).catch(() => []),
      v20.listSequenceTemplates(actor).catch(() => []),
      v17.listPlaybookRules(actor).catch(() => []),
      v23.listFilesystemEntries(actor, { scope: 'workspace' }).catch(() => []),
    ]);
    const knowledgeFiles: NonNullable<GtmConfigBundle['knowledge_files']> = [];
    for (const entry of vfsEntries.slice(0, 40)) {
      const full = await v23.readFilesystemFile(actor, entry.path).catch(() => null);
      if (full?.content_markdown) {
        knowledgeFiles.push({
          path: full.path,
          title: full.title || full.path,
          ...(full.tldr ? { tldr: full.tldr } : {}),
          content_markdown: full.content_markdown,
        });
      }
    }
    return {
      schema: 'archway.gtm.bundle.v1',
      exported_at: new Date().toISOString(),
      portal_branding: branding,
      gtm_scoring_rules: scoring,
      pipelines: pipelines.map((p) => ({
        slug: p.slug,
        name: p.name,
        ...(p.description ? { description: p.description } : {}),
        ...(p.currency ? { currency: p.currency } : {}),
        display_order: p.display_order,
        is_default: p.is_default,
        stages: p.stages.map((s) => ({
          slug: s.slug,
          name: s.name,
          position: s.position,
          probability_bps: s.probability_bps,
          stage_category: s.stage_category,
          ...(s.rotting_days != null ? { rotting_days: s.rotting_days } : {}),
          stage_gate: s.stage_gate_json,
        })),
      })),
      sequence_templates: sequences.map((seq) => ({
        slug: seq.slug,
        name: seq.name,
        ...(seq.description ? { description: seq.description } : {}),
        status: seq.status,
        steps_json: seq.steps_json.map((st) => ({
          delay_days: Number(st.delay_days ?? 0),
          subject: String(st.subject ?? ''),
          body_template: String(st.body_template ?? ''),
        })),
      })),
      playbook_rules: playbooks.map((r) => ({
        slug: r.slug,
        name: r.name,
        trigger_event: r.trigger_event,
        object_slug: r.object_slug,
        enabled: r.enabled,
        filter_json: (r.filter_json as NonNullable<GtmConfigBundle['playbook_rules']>[number]['filter_json']) ?? null,
        actions_json: r.actions_json as NonNullable<GtmConfigBundle['playbook_rules']>[number]['actions_json'],
      })),
      knowledge_files: knowledgeFiles,
    };
  };

  app.get('/v1/gtm/config/export', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only workspace admins can export GTM config bundles');
    }
    const bundle = await exportLiveGtmBundle(actor);
    return c.json({
      ok: true,
      content_sha256: hashGtmConfigBundle(bundle),
      bundle,
    });
  });

  app.post('/v1/gtm/config/diff', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only workspace admins can diff GTM config bundles');
    }
    const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const incoming = gtmConfigBundleSchema.parse(raw.bundle ?? raw);
    const current = await exportLiveGtmBundle(actor);
    const diff = diffGtmConfigBundles(current, incoming);
    return c.json({ ok: true, diff });
  });

  app.post('/v1/gtm/config/apply', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only workspace admins can apply GTM config bundles');
    }
    const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const incoming = gtmConfigBundleSchema.parse(raw.bundle ?? raw);
    const before = await exportLiveGtmBundle(actor);
    const diff = diffGtmConfigBundles(before, incoming);

    const applied = {
      portal_branding: false,
      gtm_scoring_rules: false,
      pipelines_created: 0,
      sequences_upserted: 0,
      playbooks_upserted: 0,
      knowledge_upserted: 0,
    };

    if (incoming.portal_branding) {
      await phase2.upsertPortalBranding(actor, incoming.portal_branding);
      applied.portal_branding = true;
    }
    if (incoming.gtm_scoring_rules) {
      await phase2.upsertGtmScoringPolicy(actor, incoming.gtm_scoring_rules);
      applied.gtm_scoring_rules = true;
    }
    if (incoming.pipelines && incoming.pipelines.length > 0) {
      const existing = await pipelinesRepo.listPipelines(actor, { includeArchived: false });
      const existingSlugs = new Set(existing.map((p) => p.slug));
      for (const p of incoming.pipelines) {
        if (!existingSlugs.has(p.slug)) {
          await pipelinesRepo.createPipeline(actor, {
            slug: p.slug,
            name: p.name,
            description: p.description ?? undefined,
            currency: p.currency ?? 'USD',
            is_default: p.is_default,
            stages: p.stages.map((s) => ({
              slug: s.slug,
              name: s.name,
              position: s.position,
              probability_bps: s.probability_bps,
              stage_category: s.stage_category,
              rotting_days: s.rotting_days,
              stage_gate: s.stage_gate,
            })),
          });
          applied.pipelines_created += 1;
        }
      }
    }
    if (incoming.sequence_templates && incoming.sequence_templates.length > 0) {
      for (const seq of incoming.sequence_templates) {
        await v20.upsertSequenceTemplate(actor, {
          slug: seq.slug,
          name: seq.name,
          description: seq.description ?? null,
          status: seq.status,
          steps: seq.steps_json,
        });
        applied.sequences_upserted += 1;
      }
    }
    if (incoming.playbook_rules && incoming.playbook_rules.length > 0) {
      for (const rule of incoming.playbook_rules) {
        await v17.upsertPlaybookRule(actor, rule);
        applied.playbooks_upserted += 1;
      }
    }
    if (incoming.knowledge_files && incoming.knowledge_files.length > 0) {
      for (const doc of incoming.knowledge_files) {
        await v23.putFilesystemFile(actor, {
          path: doc.path,
          title: doc.title,
          tldr: doc.tldr,
          content_markdown: doc.content_markdown,
        });
        applied.knowledge_upserted += 1;
      }
    }

    return c.json({
      ok: true,
      content_sha256: diff.content_sha256,
      applied,
      diff,
    });
  });

  app.get('/v1/workspace/starter-packs', async (c) => {
    const actor = c.get('actor');
    const existingPipelines = await pipelinesRepo.listPipelines(actor).catch(() => []);
    const installedSlugs = new Set(existingPipelines.map((p) => p.slug));
    const packs = WORKSPACE_STARTER_PACKS.map((pack) => ({
      id: pack.id,
      name: pack.name,
      audience: pack.audience,
      tagline: pack.tagline,
      installed: installedSlugs.has(pack.pipeline.slug),
      pipeline_slug: pack.pipeline.slug,
      pipeline_name: pack.pipeline.name,
      stage_names: pack.pipeline.stages.map((s) => s.name),
      knowledge_paths: pack.knowledge_files.map((k) => k.path),
      playbook_slug: pack.playbook.slug,
      form_slug: pack.lead_form.slug,
      booking_slug: pack.booking_link.slug,
    }));
    return c.json({ ok: true, packs });
  });

  app.post('/v1/workspace/starter-packs/:packId/apply', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only workspace admins can apply workspace starter packs');
    }
    const pack = findStarterPack(c.req.param('packId'));
    if (!pack) {
      throw new CrmDomainError(404, 'STARTER_PACK_NOT_FOUND', `Starter pack '${c.req.param('packId')}' not found`);
    }

    // 1. Idempotently create the vertical pipeline if it does not already exist
    const existingPipelines = await pipelinesRepo.listPipelines(actor);
    let pipelineCreated = false;
    if (!existingPipelines.some((p) => p.slug === pack.pipeline.slug)) {
      await pipelinesRepo.createPipeline(actor, pack.pipeline);
      pipelineCreated = true;
    }

    // 2. Upsert Knowledge & Skills markdown playbooks into the org VFS
    const knowledgePaths: string[] = [];
    for (const doc of pack.knowledge_files) {
      await v23.putFilesystemFile(actor, {
        path: doc.path,
        title: doc.title,
        tldr: doc.tldr,
        content_markdown: doc.content_markdown,
      });
      knowledgePaths.push(doc.path);
    }

    // 3. Upsert the declarative inbound SLA playbook rule (best-effort if non-admin role)
    let playbookApplied = false;
    try {
      await v17.upsertPlaybookRule(actor, pack.playbook);
      playbookApplied = true;
    } catch {
      // Non-admin operator may lack human-admin playbook privileges; keep rest of pack applying cleanly
    }

    // 4. Mint a linked Booking Scheduler token + Website Lead Form token wired with Form-to-Booking handoff
    const expiresAt = new Date(Date.now() + 365 * 24 * 3_600_000).toISOString();
    const bookingMinted = mintSignedPortalToken(actor.orgId, portalSecret);
    const bookingPortal = await phase2.createPortalToken(actor, {
      kind: 'booking_link',
      slug: pack.booking_link.slug,
      tokenSha256: bookingMinted.tokenSha256,
      expiresAt,
      config: {
        ...pack.booking_link.config,
        host_owner_id: actor.actorId,
        starter_pack_id: pack.id,
      },
    });
    const bookingPath = `/book/${bookingMinted.rawToken}`;
    const bookingUrl = `${portalsBaseUrl}${bookingPath}`;

    const formMinted = mintSignedPortalToken(actor.orgId, portalSecret);
    const formPortal = await phase2.createPortalToken(actor, {
      kind: 'lead_form',
      slug: pack.lead_form.slug,
      tokenSha256: formMinted.tokenSha256,
      expiresAt,
      config: {
        ...pack.lead_form.config,
        booking_url: bookingUrl,
        starter_pack_id: pack.id,
      },
    });
    const formPath = `/apply/${formMinted.rawToken}`;
    const formUrl = `${portalsBaseUrl}${formPath}`;

    return c.json(
      {
        ok: true,
        pack_id: pack.id,
        pack_name: pack.name,
        pipeline_slug: pack.pipeline.slug,
        pipeline_created: pipelineCreated,
        knowledge_files_written: knowledgePaths,
        playbook_slug: pack.playbook.slug,
        playbook_applied: playbookApplied,
        lead_form: {
          id: formPortal.id,
          slug: pack.lead_form.slug,
          token: formMinted.rawToken,
          portal_url: formUrl,
          embed_iframe_url: `${formUrl}?embed=1`,
          submit_url: `${publicBaseUrl}/v1/public/forms/${encodeURIComponent(formMinted.rawToken)}/submit`,
          tracker_script_url: `${publicBaseUrl}/v1/public/tracker/${encodeURIComponent(formMinted.rawToken)}/archway.js`,
          tracker_events_url: `${publicBaseUrl}/v1/public/tracker/${encodeURIComponent(formMinted.rawToken)}/events`,
        },
        booking_link: {
          id: bookingPortal.id,
          slug: pack.booking_link.slug,
          token: bookingMinted.rawToken,
          portal_url: bookingUrl,
          embed_iframe_url: `${bookingUrl}?embed=1`,
        },
      },
      201,
    );
  });

  app.get('/v1/portals/tokens', async (c) => {
    const actor = c.get('actor');
    const rawKind = c.req.query('kind');
    const kind =
      rawKind === 'quote_room' || rawKind === 'lead_form' || rawKind === 'booking_link' ? rawKind : undefined;
    const tokens = await phase2.listPortalTokens(actor, kind);
    return c.json({ ok: true, portals: tokens, portals_base_url: portalsBaseUrl, api_base_url: publicBaseUrl });
  });

  app.delete('/v1/portals/tokens/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot revoke portal links');
    const revoked = await phase2.revokePortalToken(actor, c.req.param('id'));
    return c.json({ ok: true, revoked: true, portal: revoked });
  });

  app.post('/v1/portals/tokens', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot mint portal links');
    const parsed = createPortalTokenRequestSchema.parse(await c.req.json());
    const minted = mintSignedPortalToken(actor.orgId, portalSecret);
    const expiresAt = new Date(Date.now() + parsed.expires_in_hours * 3_600_000).toISOString();
    const record = await phase2.createPortalToken(actor, {
      kind: parsed.kind,
      slug: parsed.slug,
      target_object_slug: parsed.target_object_slug,
      target_record_id: parsed.target_record_id,
      tokenSha256: minted.tokenSha256,
      expiresAt,
      config: parsed.config,
    });
    const pathPrefix =
      parsed.kind === 'quote_room'
        ? '/q/'
        : parsed.kind === 'lead_form'
          ? parsed.config?.mode === 'pricing_estimator'
            ? '/estimate/'
            : '/apply/'
          : '/book/';
    const portalPath = `${pathPrefix}${minted.rawToken}`;
    const portalUrl = `${portalsBaseUrl}${portalPath}`;
    return c.json(
      {
        ok: true,
        token: minted.rawToken,
        portal_path: portalPath,
        portal_url: portalUrl,
        ...(parsed.kind === 'lead_form'
          ? {
              embed_iframe_url: `${portalUrl}?embed=1`,
              estimator_url: `${portalsBaseUrl}/estimate/${minted.rawToken}`,
              estimator_embed_url: `${portalsBaseUrl}/estimate/${minted.rawToken}?embed=1`,
              submit_url:
                parsed.config?.mode === 'pricing_estimator'
                  ? `${publicBaseUrl}/v1/public/estimator/${encodeURIComponent(minted.rawToken)}/submit`
                  : `${publicBaseUrl}/v1/public/forms/${encodeURIComponent(minted.rawToken)}/submit`,
              tracker_script_url: `${publicBaseUrl}/v1/public/tracker/${encodeURIComponent(minted.rawToken)}/archway.js`,
              tracker_events_url: `${publicBaseUrl}/v1/public/tracker/${encodeURIComponent(minted.rawToken)}/events`,
            }
          : parsed.kind === 'booking_link'
            ? {
                embed_iframe_url: `${portalUrl}?embed=1`,
              }
            : parsed.kind === 'quote_room'
              ? {
                  embed_iframe_url: `${portalUrl}?embed=1`,
                }
              : {}),
        portal: record,
      },
      201,
    );
  });

  app.post('/v1/abm/rooms', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot generate 1:1 ABM buyer rooms');
    }
    const parsed = createAbmRoomRequestSchema.parse(await c.req.json().catch(() => ({})));
    if (!parsed.company_id && !parsed.deal_id && !parsed.quote_id) {
      throw new CrmDomainError(
        422,
        'INVALID_REQUEST',
        'Provide quote_id, deal_id, or company_id to generate a 1:1 buyer room',
      );
    }

    const expiresAt = new Date(Date.now() + parsed.expires_in_hours * 3_600_000).toISOString();
    const safeBooking = sanitizePublicHttpsUrl(parsed.booking_url);

    let roomResult: {
      reused: boolean;
      quoteCreated: boolean;
      dealId: string;
      companyId: string | null;
      companyName: string;
      quoteId: string;
      token: string;
      portalUrl: string;
      portal: Record<string, unknown>;
    };

    if (typeof cfg.repo.issueBuyerRoomAtomic === 'function') {
      roomResult = await cfg.repo.issueBuyerRoomAtomic(actor, {
        companyId: parsed.company_id ?? null,
        dealId: parsed.deal_id ?? null,
        quoteId: parsed.quote_id ?? null,
        createDraftQuote: parsed.create_draft_quote,
        quoteTitle: parsed.quote_title ?? null,
        packagePreset: parsed.package_preset,
        currency: parsed.currency ?? null,
        lineItems: parsed.line_items,
        syncToDeal: parsed.sync_to_deal,
        confirmOverwriteDealValue: parsed.confirm_overwrite_deal_value,
        allowClosedDealRevision: parsed.allow_closed_deal_revision,
        headline: parsed.headline ?? null,
        welcomeNote: parsed.welcome_note ?? null,
        bookingUrl: safeBooking,
        expiresAt,
        portalsBaseUrl,
        mintToken: () => mintSignedPortalToken(actor.orgId, portalSecret),
        verifyToken: (rawToken) => verifySignedPortalToken(rawToken, portalSecret),
      });
    } else {
      // Fallback for unit tests injecting a lightweight mock repository: enforces identical domain boundaries.
      const ELIGIBLE_OPEN_QUOTES = new Set(['draft', 'pending_approval', 'sent']);
      const QUOTE_ROOM_TOKEN_RE =
        /\/q\/(pt1\.[A-Za-z0-9_-]{1,128}\.[0-9a-f]{24}\.[0-9a-f]{16})(?:[?#]|$)/;

      let dealId = parsed.deal_id ?? null;
      let companyId = parsed.company_id ?? null;
      let companyName = 'Your Team';
      let dealTitle = '';
      let dealCurrency = 'USD';
      let dealStatus = 'open';
      let existingAmountCents = 0;
      let explicitQuote: Record<string, unknown> | null = null;

      if (parsed.quote_id && typeof cfg.repo.getQuote === 'function') {
        explicitQuote = await cfg.repo.getQuote(actor, parsed.quote_id);
        const qDealId = String(explicitQuote.deal_id);
        if (dealId && dealId !== qDealId) {
          throw new CrmDomainError(
            422,
            'QUOTE_DEAL_MISMATCH',
            `Quote '${parsed.quote_id}' does not belong to deal '${dealId}'`,
          );
        }
        dealId = qDealId;
      }

      let deal360: Awaited<ReturnType<typeof cfg.repo.getRecordContext>> | null = null;

      if (dealId) {
        deal360 = await cfg.repo.getRecordContext(actor, 'deal', dealId);
        const d = deal360.record as Record<string, unknown>;
        dealTitle = String(d.title ?? 'Proposal');
        dealStatus = String(d.status ?? 'open').toLowerCase();
        dealCurrency =
          typeof d.currency === 'string' && d.currency.trim() ? d.currency.trim().toUpperCase() : 'USD';
        existingAmountCents = Number(d.amount_cents ?? 0);
        const comp = (deal360.related?.company as Record<string, unknown> | null) ?? null;
        if (comp?.id) companyId = String(comp.id);
        if (comp?.name) companyName = String(comp.name);
        else companyName = dealTitle;
      } else if (companyId) {
        const ctx360 = await cfg.repo.getRecordContext(actor, 'company', companyId);
        const comp = ctx360.record as Record<string, unknown>;
        companyName = String(comp.name ?? 'Prospect Account');
        const existingDeals = (Array.isArray(ctx360.related?.deals) ? ctx360.related.deals : []) as Array<
          Record<string, unknown>
        >;
        const openDeals = existingDeals.filter((d) => String(d.status ?? 'open').toLowerCase() === 'open');
        if (openDeals.length === 0) {
          if (existingDeals.length > 0) {
            throw new CrmDomainError(
              409,
              'DEAL_ALREADY_CLOSED',
              'Company has no open deal; closed deals cannot be shared into a buyer room without an explicit revision workflow.',
              { company_id: companyId },
            );
          }
          throw new CrmDomainError(
            409,
            'QUOTE_REQUIRED_FOR_BUYER_ROOM',
            'Create a draft quote first before sharing a buyer room',
            { company_id: companyId },
          );
        }
        const selected = openDeals[0]!;
        dealId = String(selected.id);
        deal360 = await cfg.repo.getRecordContext(actor, 'deal', dealId);
        const d = deal360.record as Record<string, unknown>;
        dealTitle = String(d.title ?? `${companyName} Proposal`);
        dealStatus = String(d.status ?? 'open').toLowerCase();
        dealCurrency =
          typeof d.currency === 'string' && d.currency.trim() ? d.currency.trim().toUpperCase() : 'USD';
        existingAmountCents = Number(d.amount_cents ?? 0);
      }

      if (!dealId || !deal360) {
        throw new CrmDomainError(404, 'DEAL_NOT_FOUND', 'Could not resolve a deal for this 1:1 buyer room');
      }
      if ((dealStatus === 'won' || dealStatus === 'lost') && !parsed.allow_closed_deal_revision) {
        throw new CrmDomainError(
          409,
          'DEAL_ALREADY_CLOSED',
          'Cannot share a buyer room for a closed deal without an explicit revision workflow.',
          { deal_id: dealId, status: dealStatus },
        );
      }

      const existingQuotes = (Array.isArray(deal360.related?.quotes) ? deal360.related.quotes : []) as Array<
        Record<string, unknown>
      >;
      let targetQuote: Record<string, unknown> | null = explicitQuote;
      let quoteCreated = false;

      if (targetQuote) {
        const qStatus = String(targetQuote.status ?? '');
        const allowedExplicit =
          ELIGIBLE_OPEN_QUOTES.has(qStatus) ||
          (parsed.allow_closed_deal_revision === true && qStatus === 'accepted');
        if (!allowedExplicit) {
          throw new CrmDomainError(
            409,
            'QUOTE_NOT_ELIGIBLE',
            `Quote '${String(targetQuote.id)}' has status '${qStatus}' and cannot be shared in a buyer room`,
          );
        }
      } else {
        targetQuote =
          existingQuotes.find((q) => ELIGIBLE_OPEN_QUOTES.has(String(q.status ?? 'draft').toLowerCase())) ?? null;
      }

      if (!targetQuote) {
        if (!parsed.create_draft_quote) {
          throw new CrmDomainError(
            409,
            'QUOTE_REQUIRED_FOR_BUYER_ROOM',
            'Create a draft quote first before sharing a buyer room',
            { deal_id: dealId, company_id: companyId, deal_currency: dealCurrency },
          );
        }
        const shouldSyncToDeal = parsed.sync_to_deal === true;
        if (shouldSyncToDeal && parsed.confirm_overwrite_deal_value !== true) {
          throw new CrmDomainError(
            409,
            'DEAL_OVERWRITE_CONFIRMATION_REQUIRED',
            'Explicit confirm_overwrite_deal_value: true is required when sync_to_deal is enabled for buyer room creation',
            { deal_id: dealId },
          );
        }

        let quoteCurrency = dealCurrency;
        let lineItemsToCreate: Array<{
          name: string;
          sku?: string;
          quantity: number;
          unit_price_cents: number;
          discount_bps?: number;
          billing_interval?: string;
          billing_frequency?: string;
          commerce_variant_id?: string;
          selling_plan_id?: string;
        }>;

        if (parsed.line_items && parsed.line_items.length > 0) {
          if (!parsed.currency) {
            throw new CrmDomainError(
              422,
              'CURRENCY_REQUIRED',
              `Explicit currency matching the deal currency (${dealCurrency}) is required when creating a draft quote`,
              { deal_currency: dealCurrency },
            );
          }
          const reqCurrency = parsed.currency.trim().toUpperCase();
          if (reqCurrency !== dealCurrency && !(shouldSyncToDeal && parsed.confirm_overwrite_deal_value === true)) {
            throw new CrmDomainError(
              422,
              'QUOTE_CURRENCY_MISMATCH',
              `Draft quote currency '${reqCurrency}' must match deal currency '${dealCurrency}'`,
              { deal_currency: dealCurrency, requested_currency: reqCurrency },
            );
          }
          quoteCurrency = reqCurrency;
          lineItemsToCreate = parsed.line_items;
        } else if (parsed.package_preset === 'custom_quote' && Number.isSafeInteger(existingAmountCents) && existingAmountCents > 0) {
          if (
            parsed.currency &&
            parsed.currency.trim().toUpperCase() !== dealCurrency &&
            !(shouldSyncToDeal && parsed.confirm_overwrite_deal_value === true)
          ) {
            throw new CrmDomainError(
              422,
              'QUOTE_CURRENCY_MISMATCH',
              `Draft quote currency '${parsed.currency.trim().toUpperCase()}' must match deal currency '${dealCurrency}'`,
              { deal_currency: dealCurrency, requested_currency: parsed.currency.trim().toUpperCase() },
            );
          }
          quoteCurrency = dealCurrency;
          lineItemsToCreate = [
            {
              name: dealTitle || `${companyName} Tailored Scope`,
              sku: 'ABM-CUSTOM',
              quantity: 1,
              unit_price_cents: existingAmountCents,
              discount_bps: 0,
              billing_interval: 'one_time',
              billing_frequency: 'one_time',
            },
          ];
        } else {
          throw new CrmDomainError(
            422,
            'LINE_ITEMS_REQUIRED',
            `Explicit line_items and currency matching the deal (${dealCurrency}) are required when create_draft_quote is true`,
            { deal_currency: dealCurrency },
          );
        }

        const createdQuote = await cfg.repo.createQuote(actor, dealId, {
          title: parsed.quote_title?.trim() || parsed.headline?.trim() || `Prepared exclusively for ${companyName}`,
          currency: quoteCurrency,
          sync_to_deal: shouldSyncToDeal && parsed.confirm_overwrite_deal_value === true,
          line_items: lineItemsToCreate,
        });
        targetQuote = createdQuote.quote;
        quoteCreated = true;
      }

      const quoteId = String(targetQuote.id);
      const existingRoomUrl =
        typeof targetQuote.buyer_room_url === 'string' ? targetQuote.buyer_room_url.trim() : '';
      const existingTokenMatch = QUOTE_ROOM_TOKEN_RE.exec(existingRoomUrl);
      let reusedPortal: Record<string, unknown> | null = null;
      let reusedToken: string | null = null;
      if (existingTokenMatch?.[1] && typeof phase2.findActiveQuoteRoomToken === 'function') {
        const verified = verifySignedPortalToken(existingTokenMatch[1], portalSecret);
        if (verified.ok && verified.orgId === actor.orgId) {
          const active = await phase2.findActiveQuoteRoomToken(actor, quoteId, verified.tokenSha256);
          if (active) {
            reusedPortal = active;
            reusedToken = existingTokenMatch[1];
          }
        }
      }

      if (reusedPortal && reusedToken) {
        roomResult = {
          reused: true,
          quoteCreated: false,
          dealId,
          companyId,
          companyName,
          quoteId,
          token: reusedToken,
          portalUrl: `${portalsBaseUrl}/q/${reusedToken}`,
          portal: reusedPortal,
        };
      } else {
        const minted = mintSignedPortalToken(actor.orgId, portalSecret);
        const abmHeadline = parsed.headline?.trim() || `Prepared exclusively for ${companyName}`;
        const abmWelcomeNote =
          parsed.welcome_note?.trim() ||
          `We assembled this interactive proposal, Mutual Action Plan, and technical hub specifically for ${companyName}. Review scope, share security or procurement docs, or lock in a walkthrough below.`;
        const portalRecord = await phase2.createPortalToken(actor, {
          kind: 'quote_room',
          slug: `abm_${companyName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 42) || 'room'}`,
          target_object_slug: 'quote',
          target_record_id: quoteId,
          tokenSha256: minted.tokenSha256,
          expiresAt,
          config: {
            abm_microsite: true,
            abm_headline: abmHeadline,
            abm_welcome_note: abmWelcomeNote,
            ...(safeBooking ? { booking_url: safeBooking } : {}),
          },
        });
        roomResult = {
          reused: false,
          quoteCreated,
          dealId,
          companyId,
          companyName,
          quoteId,
          token: minted.rawToken,
          portalUrl: `${portalsBaseUrl}/q/${minted.rawToken}`,
          portal: portalRecord,
        };
      }
    }

    if (!roomResult.reused) {
      const existingMilestones = await dealRoom.listMilestones(actor.orgId, roomResult.dealId).catch(() => []);
      if (existingMilestones.length === 0) {
        const plusDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
        await dealRoom
          .upsertMilestone(actor, roomResult.dealId, {
            title: `Live walkthrough & scope alignment with ${roomResult.companyName}`,
            owner_side: 'joint',
            due_date: plusDays(5),
            status: 'in_progress',
            position: 0,
          })
          .catch(() => null);
        await dealRoom
          .upsertMilestone(actor, roomResult.dealId, {
            title: 'Security, SOC 2 & order form sign-off',
            owner_side: 'buyer',
            due_date: plusDays(12),
            status: 'pending',
            position: 1,
          })
          .catch(() => null);
        await dealRoom
          .upsertMilestone(actor, roomResult.dealId, {
            title: 'White-glove onboarding & go-live kickoff',
            owner_side: 'seller',
            due_date: plusDays(21),
            status: 'pending',
            position: 2,
          })
          .catch(() => null);
      }

      await cfg.repo
        .createActivity(actor, {
          object_slug: 'deal',
          record_id: roomResult.dealId,
          kind: 'note',
          summary: `Generated 1:1 ABM Buyer Room for ${roomResult.companyName}: ${roomResult.portalUrl}`,
        })
        .catch(() => null);
    }

    return c.json(
      {
        ok: true,
        reused: roomResult.reused,
        deal_id: roomResult.dealId,
        company_id: roomResult.companyId,
        quote_id: roomResult.quoteId,
        token: roomResult.token,
        portal_url: roomResult.portalUrl,
        embed_iframe_url: `${roomResult.portalUrl}?embed=1`,
        portal: roomResult.portal,
      },
      roomResult.reused ? 200 : 201,
    );
  });

  const sanitizePublicQuote = (quote: Record<string, unknown>): Record<string, unknown> => {
    const {
      delivery_attempts_json: _deliveryAttempts,
      delivery_status: _deliveryStatus,
      buyer_room_url: _buyerRoomUrl,
      ledger_action_id: _ledgerActionId,
      ledger_receipt_id: _ledgerReceiptId,
      provider_message_id: _providerMessageId,
      ...publicQuote
    } = quote;
    return publicQuote;
  };

  app.get('/v1/public/quotes/:token', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const [room, branding] = await Promise.all([
      phase2.getPublicQuoteRoom(verified.orgId, verified.tokenSha256),
      phase2.getPortalBranding(verified.orgId),
    ]);
    // Strip internal org_id and email addresses before returning to public buyer portals
    const milestones = (room.milestones ?? []).map(({ org_id: _org, ...rest }) => rest);
    const comments = (room.comments ?? []).map(({ org_id: _org, author_email: _em, ...rest }) => rest);
    const signers = (room.signers ?? []).map(({ org_id: _org, signer_email: _em, ...rest }) => rest);
    const portalCfg = ((room.portal?.config ?? room.portal?.config_json) as Record<string, unknown> | undefined) ?? {};
    const portalBookingUrl = sanitizePublicHttpsUrl(portalCfg.booking_url);
    const abmHeadline = typeof portalCfg.abm_headline === 'string' && portalCfg.abm_headline.trim() ? portalCfg.abm_headline.trim() : null;
    const abmWelcomeNote =
      typeof portalCfg.abm_welcome_note === 'string' && portalCfg.abm_welcome_note.trim() ? portalCfg.abm_welcome_note.trim() : null;
    return c.json({
      ok: true,
      portal: room.portal,
      portal_booking_url: portalBookingUrl,
      abm_headline: abmHeadline,
      abm_welcome_note: abmWelcomeNote,
      branding,
      quote: sanitizePublicQuote(room.quote),
      line_items: room.line_items,
      deal: room.deal,
      company: room.company,
      documents: room.documents ?? [],
      milestones,
      comments,
      signers,
    });
  });

  app.post('/v1/public/quotes/:token/comments', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const room = await phase2.getPublicQuoteRoom(verified.orgId, verified.tokenSha256);
    if (!room.deal?.id) {
      throw new CrmDomainError(404, 'DEAL_NOT_FOUND', 'Deal room not found for quote token');
    }
    const body = (await c.req.json()) as { author_name?: string; author_email?: string; body_text?: string };
    const comment = await dealRoom.addComment(verified.orgId, String(room.deal.id), {
      author_side: 'buyer',
      author_name: String(body.author_name ?? ''),
      author_email: body.author_email ?? null,
      body_text: String(body.body_text ?? ''),
      quote_id: room.quote?.id ? String(room.quote.id) : null,
    });
    await events.emit(verified.orgId, 'crm_deal_room_comment_posted', {
      deal_id: String(room.deal.id),
      comment_id: comment.id,
      author_side: 'buyer',
      author_name: comment.author_name,
      occurred_at: new Date().toISOString(),
    });
    const notifyActor: ActorContext = {
      orgId: verified.orgId,
      actorId: comment.author_name || 'buyer',
      actorKind: 'sync',
      sourceKind: 'sync',
      role: 'admin',
    };
    await notifyAndBroadcast(notifyActor, {
      recipient_actor_id: room.deal.owner_id ? String(room.deal.owner_id) : 'operator',
      kind: 'deal_room_question',
      title: `${comment.author_name} asked a question on ${String(room.deal.title ?? 'a deal')}`,
      body: comment.body_text,
      object_slug: 'deal',
      record_id: String(room.deal.id),
      href: `/records/deal/${String(room.deal.id)}`,
    });
    const { org_id: _org, author_email: _em, ...safeComment } = comment;
    return c.json({ ok: true, comment: safeComment }, 201);
  });

  app.post('/v1/public/quotes/:token/milestones/:milestoneId', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const room = await phase2.getPublicQuoteRoom(verified.orgId, verified.tokenSha256);
    if (!room.deal?.id) {
      throw new CrmDomainError(404, 'DEAL_NOT_FOUND', 'Deal room not found for quote token');
    }
    const body = (await c.req.json()) as { status?: MilestoneStatus };
    const milestone = await dealRoom.updateMilestoneStatus(
      verified.orgId,
      String(room.deal.id),
      c.req.param('milestoneId'),
      body.status as MilestoneStatus,
      { actingSide: 'buyer' },
    );
    const { org_id: _org, ...safeMilestone } = milestone;
    return c.json({ ok: true, milestone: safeMilestone });
  });

  app.post('/v1/public/quotes/:token/documents', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const room = await phase2.getPublicQuoteRoom(verified.orgId, verified.tokenSha256);
    if (!room.deal?.id) {
      throw new CrmDomainError(404, 'DEAL_NOT_FOUND', 'Deal room not found for quote token');
    }
    const parsed = publicQuoteDocumentSubmitSchema.parse(await c.req.json());
    const safeUrl = sanitizePublicHttpsUrl(parsed.url);
    if (!safeUrl) {
      throw new CrmDomainError(422, 'INVALID_DOCUMENT_URL', 'Document or asset link must be a valid public https:// URL');
    }

    const buyerActor: ActorContext = {
      orgId: verified.orgId,
      actorId: parsed.submitted_by_email ? `buyer:${parsed.submitted_by_email}` : `buyer:${parsed.submitted_by_name}`,
      actorKind: 'person',
      sourceKind: 'ui',
      role: 'admin',
    };

    const doc = await workspace.createDealDocument(buyerActor, 'deal', String(room.deal.id), {
      title: parsed.title,
      doc_kind: parsed.doc_kind,
      storage_ref: safeUrl,
      content_type: 'text/uri-list',
      byte_size: 0,
      share_with_buyer_portal: true,
    });

    await cfg.repo
      .createActivity(buyerActor, {
        object_slug: 'deal',
        record_id: String(room.deal.id),
        kind: 'note',
        summary: `Buyer shared document (${parsed.doc_kind}): ${parsed.title} — ${parsed.submitted_by_name}`,
      })
      .catch(() => null);

    await events.emit(verified.orgId, 'crm_deal_room_document_shared', {
      deal_id: String(room.deal.id),
      document_id: String(doc.id),
      title: parsed.title,
      doc_kind: parsed.doc_kind,
      submitted_by_name: parsed.submitted_by_name,
      occurred_at: new Date().toISOString(),
    });

    await notifyAndBroadcast(
      {
        orgId: verified.orgId,
        actorId: parsed.submitted_by_name,
        actorKind: 'sync',
        sourceKind: 'sync',
        role: 'admin',
      },
      {
        recipient_actor_id: room.deal.owner_id ? String(room.deal.owner_id) : 'operator',
        kind: 'deal_room_question',
        title: `${parsed.submitted_by_name} shared "${parsed.title}" in the Deal Room`,
        body: `${String(room.deal.title ?? 'Deal')} · ${parsed.doc_kind.toUpperCase()}`,
        object_slug: 'deal',
        record_id: String(room.deal.id),
        href: `/records/deal/${String(room.deal.id)}`,
      },
    );

    const { org_id: _org, ...safeDoc } = doc;
    return c.json({ ok: true, document: safeDoc }, 201);
  });

  app.get('/v1/public/quotes/:token/documents/:docId/download', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const room = await phase2.getPublicQuoteRoom(verified.orgId, verified.tokenSha256);
    if (!room.deal?.id) {
      return c.json({ ok: false, error: { code: 'DOCUMENT_NOT_FOUND', message: 'Shared deal document not found' } }, 404);
    }
    const blob = await workspace.getSharedDealDocumentBlob(
      verified.orgId,
      String(room.deal.id),
      c.req.param('docId'),
    );
    if (!blob) {
      return c.json({ ok: false, error: { code: 'DOCUMENT_NOT_FOUND', message: 'Shared deal document not found' } }, 404);
    }
    return new Response(new Uint8Array(blob.content_bytes), {
      status: 200,
      headers: {
        'content-type': blob.content_type,
        'content-disposition': `attachment; filename="${blob.filename.replace(/"/g, '')}"`,
        'content-length': String(blob.byte_size),
        etag: `"sha256-${blob.sha256_hex}"`,
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
      },
    });
  });

  app.get('/v1/public/quotes/:token/pdf', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const room = await phase2.getPublicQuoteRoom(verified.orgId, verified.tokenSha256);
    const branding = await phase2.getPortalBranding(verified.orgId);
    const rendered = renderQuotePdfWithMeta({
      brandName: branding.brand_name,
      supportEmail: branding.support_email,
      quoteTitle: String(room.quote.title),
      versionNum: Number(room.quote.version_num),
      status: String(room.quote.status),
      companyName: String(room.company?.name ?? 'Valued Partner'),
      currency: String(room.quote.currency ?? 'USD'),
      totalCents: Number(room.quote.total_cents),
      expiresAt: room.quote.expires_at ? String(room.quote.expires_at) : null,
      lineItems: room.line_items.map((li) => ({
        name: String(li.name),
        sku: li.sku ? String(li.sku) : null,
        quantity: Number(li.quantity),
        unit_price_cents: Number(li.unit_price_cents),
        discount_bps: Number(li.discount_bps ?? 0),
        line_total_cents: Number(li.line_total_cents),
        billing_interval: li.billing_interval ? String(li.billing_interval) : 'one_time',
      })),
    });
    return new Response(Buffer.from(rendered.pdfBytes), {
      status: 200,
      headers: {
        'content-type': 'application/pdf',
        'content-disposition': `inline; filename="quote-v${String(room.quote.version_num)}.pdf"`,
        'x-content-type-options': 'nosniff',
        'X-Quote-PDF-Charset': rendered.headers['X-Quote-PDF-Charset'],
        'X-Quote-PDF-Unsupported-Glyphs': rendered.headers['X-Quote-PDF-Unsupported-Glyphs'],
      },
    });
  });

  app.post('/v1/public/quotes/:token/accept', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const parsed = acceptPublicQuoteSchema.parse(await c.req.json());

    // Single atomic PostgreSQL transaction handles quote lock, lifecycle check ('sent' only),
    // multi-signer turn recording, final-signer acceptance, deal transition, audit log, and outbox enqueue.
    const out = await phase2.acceptPublicQuote(verified.orgId, verified.tokenSha256, parsed);

    if (out.allSigned === false && out.signer) {
      const room = await phase2.getPublicQuoteRoom(verified.orgId, verified.tokenSha256).catch(() => null);
      const quoteId = String(out.quote.id);
      await notifyAndBroadcast(
        {
          orgId: verified.orgId,
          actorId: parsed.signer_name,
          actorKind: 'sync',
          sourceKind: 'sync',
          role: 'admin',
        },
        {
          recipient_actor_id: room?.deal?.owner_id ? String(room.deal.owner_id) : 'operator',
          kind: 'quote_signed',
          title: `${parsed.signer_name} (${out.signer.signer_role}) signed ${String(out.quote.title ?? 'Quote')}`,
          body: out.nextPendingSigner
            ? `Waiting on ${out.nextPendingSigner.signer_name} (${out.nextPendingSigner.signer_role}).`
            : 'Signer approval recorded.',
          object_slug: out.dealId ? 'deal' : 'quote',
          record_id: out.dealId || quoteId,
          href: out.dealId ? `/records/deal/${out.dealId}` : '/today',
        },
      );
      return c.json({
        ok: true,
        allSigned: false,
        quote: sanitizePublicQuote(out.quote),
        signer: {
          id: out.signer.id,
          signer_role: out.signer.signer_role,
          signer_name: out.signer.signer_name,
          signing_order: out.signer.signing_order,
          status: out.signer.status,
        },
        nextPendingSigner: out.nextPendingSigner
          ? {
              id: out.nextPendingSigner.id,
              signer_role: out.nextPendingSigner.signer_role,
              signer_name: out.nextPendingSigner.signer_name,
              signing_order: out.nextPendingSigner.signing_order,
            }
          : null,
        signers: (out.signers ?? []).map(({ org_id: _org, signer_email: _em, ...rest }) => rest),
      });
    }

    const {
      outboxEffectKey,
      allSigned: _allSigned,
      signer: _signer,
      signers: _signers,
      nextPendingSigner: _next,
      ...acceptResult
    } = out;
    const sanitizedOut = { ...acceptResult, quote: sanitizePublicQuote(out.quote) };
    if (out.alreadyAccepted) {
      const existingOutbox = await buyerEffectOutbox.getByKey(verified.orgId, outboxEffectKey).catch(() => null);
      const deliveryPending = existingOutbox ? existingOutbox.status !== 'completed' : false;
      return c.json({
        ok: true,
        allSigned: true,
        already_accepted: true,
        ...sanitizedOut,
        ...(deliveryPending ? { delivery_pending: true } : {}),
      });
    }

    const dispatched = await buyerEffects.dispatchByKey(verified.orgId, outboxEffectKey);
    return c.json({
      ok: true,
      allSigned: true,
      already_accepted: false,
      ...sanitizedOut,
      estate_handoff: dispatched.estateHandoff,
      delivery_pending: dispatched.deliveryPending,
      ...(dispatched.deliveryPending ? { pending_effects: dispatched.pendingEffects } : {}),
    });
  });

  app.post('/v1/public/quotes/:token/checkout', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const parsed = publicQuoteCheckoutSchema.parse(await c.req.json());
    const out = await revenue.recordPublicQuoteCheckout(verified.orgId, verified.tokenSha256, parsed);
    if (!out.alreadyProcessed) {
      await events.emit(verified.orgId, 'crm_quote_checkout_initiated', {
        quote_id: String(out.quote.id),
        deal_id: out.dealId,
        payment_status: out.paymentStatus,
        payment_reference: out.paymentReference,
        amount_cents: Number(out.quote.total_cents),
        currency: String(out.quote.currency),
        occurred_at: new Date().toISOString(),
      });
    }
    return c.json({ ok: true, ...out, quote: sanitizePublicQuote(out.quote) });
  });

  /**
   * Verified server-side Commerce / Stripe / ACH payment settlement webhook.
   * Authenticates strictly via HMAC-SHA256 `x-archway-signature: t=<sec>,v1=<hex>`
   * with a 5-minute replay window before executing under Postgres 18 FORCE RLS.
   */
  app.post('/v1/commerce/payments/webhook', (c) =>
    handleCommercePaymentWebhook(c, {
      revenue,
      emitEvent: async (orgId, eventType, payload) => {
        await events.emit(orgId, eventType, payload);
      },
      commerceWebhookSecret,
      stripeWebhookSecret,
    }),
  );

  const sanitizePublicHttpsUrl = (raw: unknown): string | null => {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const u = new URL(trimmed);
      return u.protocol === 'https:' ? u.toString() : null;
    } catch {
      return null;
    }
  };

  const applyPublicFormCors = (c: { req: { header: (name: string) => string | undefined }; header: (name: string, value: string) => void }, allowedOrigins?: string[]) => {
    const reqOrigin = c.req.header('origin');
    const normalizedAllowed = (allowedOrigins ?? [])
      .map((o) => o.trim().replace(/\/+$/, '').toLowerCase())
      .filter(Boolean);
    if (normalizedAllowed.length > 0 && reqOrigin) {
      const cleanReqOrigin = reqOrigin.trim().replace(/\/+$/, '').toLowerCase();
      if (normalizedAllowed.includes(cleanReqOrigin)) {
        c.header('Access-Control-Allow-Origin', reqOrigin);
        c.header('Vary', 'Origin');
      }
    } else {
      c.header('Access-Control-Allow-Origin', '*');
    }
    c.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    c.header('Access-Control-Allow-Headers', 'Content-Type, X-Turnstile-Token');
    c.header('Access-Control-Max-Age', '86400');
  };

  app.options('/v1/public/forms/:token', (c) => {
    applyPublicFormCors(c);
    return c.body(null, 204);
  });

  app.options('/v1/public/forms/:token/submit', (c) => {
    applyPublicFormCors(c);
    return c.body(null, 204);
  });

  app.get('/v1/public/forms/:token', async (c) => {
    applyPublicFormCors(c);
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const [portal, branding] = await Promise.all([
      phase2.getPublicLeadForm(verified.orgId, verified.tokenSha256),
      phase2.getPortalBranding(verified.orgId),
    ]);
    const cfgJson = (portal.config_json as Record<string, unknown> | undefined) ?? {};
    if (cfgJson.mode === 'site_tracker' && cfgJson.form_disabled === true) {
      return c.json({ ok: false, error: { code: 'FORM_DISABLED', message: 'This token is configured for website tracking only' } }, 404);
    }
    const safeRedirect = sanitizePublicHttpsUrl(cfgJson.redirect_url);
    const safeBookingUrl = sanitizePublicHttpsUrl(cfgJson.booking_url);
    return c.json({
      ok: true,
      branding,
      form: {
        slug: typeof portal.slug === 'string' ? portal.slug : 'lead-capture',
        preset: typeof cfgJson.preset === 'string' ? cfgJson.preset : 'saas_demo',
        eyebrow: typeof cfgJson.eyebrow === 'string' && cfgJson.eyebrow.trim() ? cfgJson.eyebrow.trim() : 'Website Inquiry',
        title: typeof cfgJson.title === 'string' && cfgJson.title.trim() ? cfgJson.title.trim() : 'Talk to Our Team',
        description:
          typeof cfgJson.description === 'string' && cfgJson.description.trim()
            ? cfgJson.description.trim()
            : 'Share a few details about your team and goals. Your inquiry routes directly to the right owner with instant CRM tracking.',
        submit_label:
          typeof cfgJson.submit_label === 'string' && cfgJson.submit_label.trim() ? cfgJson.submit_label.trim() : 'Submit Inquiry',
        success_message:
          typeof cfgJson.success_message === 'string' && cfgJson.success_message.trim()
            ? cfgJson.success_message.trim()
            : 'Thanks for reaching out. Your inquiry has been routed to the right specialist.',
        budget_label:
          typeof cfgJson.budget_label === 'string' && cfgJson.budget_label.trim()
            ? cfgJson.budget_label.trim()
            : 'Estimated Annual Budget (USD)',
        show_budget: cfgJson.show_budget !== false,
        show_company_website: cfgJson.show_company_website !== false,
        show_job_title: cfgJson.show_job_title !== false,
        show_self_reported_attribution: cfgJson.show_self_reported_attribution !== false,
        self_reported_label:
          typeof cfgJson.self_reported_label === 'string' && cfgJson.self_reported_label.trim()
            ? cfgJson.self_reported_label.trim()
            : 'How did you hear about us?',
        notes_label:
          typeof cfgJson.notes_label === 'string' && cfgJson.notes_label.trim()
            ? cfgJson.notes_label.trim()
            : 'How can we help?',
        notes_placeholder:
          typeof cfgJson.notes_placeholder === 'string' && cfgJson.notes_placeholder.trim()
            ? cfgJson.notes_placeholder.trim()
            : 'Timeline, goals, team size, or project scope...',
        redirect_url: safeRedirect,
        booking_url: safeBookingUrl,
        turnstile_required: Boolean(cfg.turnstileSecretKey || cfg.verifyTurnstile),
        turnstile_site_key: cfg.turnstileSiteKey ?? process.env.CLOUDFLARE_TURNSTILE_SITE_KEY ?? null,
      },
    });
  });

  app.post('/v1/public/forms/:token/submit', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) {
      applyPublicFormCors(c);
      return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    }
    const rawBody = (await c.req.json()) as Record<string, unknown>;

    // Optional Cloudflare Turnstile verification when configured
    if (cfg.turnstileSecretKey || cfg.verifyTurnstile) {
      applyPublicFormCors(c);
      const turnstileToken = String(rawBody.turnstile_token ?? c.req.header('x-turnstile-token') ?? '').trim();
      if (!turnstileToken) {
        return c.json({ ok: false, error: { code: 'TURNSTILE_REQUIRED', message: 'Human verification token required' } }, 403);
      }
      const ok = cfg.verifyTurnstile
        ? await cfg.verifyTurnstile(turnstileToken)
        : await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ secret: cfg.turnstileSecretKey!, response: turnstileToken }).toString(),
          })
            .then((r) => r.json() as Promise<{ success?: boolean }>)
            .then((j) => Boolean(j.success))
            .catch(() => false);
      if (!ok) {
        return c.json({ ok: false, error: { code: 'TURNSTILE_FAILED', message: 'Human verification failed' } }, 403);
      }
      delete rawBody.turnstile_token;
    }

    const portal = await phase2.resolvePortalToken(verified.orgId, verified.tokenSha256, 'lead_form');
    const portalCfg = (portal.config_json as Record<string, unknown> | undefined) ?? {};
    if (portalCfg.mode === 'site_tracker' && portalCfg.form_disabled === true) {
      applyPublicFormCors(c);
      return c.json({ ok: false, error: { code: 'TRACKER_ONLY_TOKEN', message: 'This token is configured for website tracking only' } }, 403);
    }
    const allowedOrigins = Array.isArray(portalCfg.allowed_origins)
      ? portalCfg.allowed_origins.filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
      : [];
    applyPublicFormCors(c, allowedOrigins);
    const reqOrigin = c.req.header('origin');
    if (allowedOrigins.length > 0 && reqOrigin) {
      const normalized = allowedOrigins.map((o) => o.trim().replace(/\/+$/, '').toLowerCase());
      const cleanReq = reqOrigin.trim().replace(/\/+$/, '').toLowerCase();
      if (!normalized.includes(cleanReq)) {
        return c.json({ ok: false, error: { code: 'ORIGIN_NOT_ALLOWED', message: 'Website origin is not allowlisted for this form' } }, 403);
      }
    }

    const parsed = publicLeadFormSubmitSchema.parse(rawBody);
    const safeRedirect = sanitizePublicHttpsUrl(portalCfg.redirect_url);
    const safeBookingBase = sanitizePublicHttpsUrl(portalCfg.booking_url);
    const successMessage =
      typeof portalCfg.success_message === 'string' && portalCfg.success_message.trim()
        ? portalCfg.success_message.trim()
        : undefined;

    // Silent honeypot trap for automated spam bots
    if (parsed.website_hp && parsed.website_hp.trim().length > 0) {
      return c.json({ ok: true, spam_filtered: true, ...(safeRedirect ? { redirect_url: safeRedirect } : {}) }, 201);
    }

    const formSlug = String(portal.slug ?? 'website_intake');
    const inferredCompany =
      parsed.company_name?.trim() ||
      (parsed.domain?.trim()
        ? parsed.domain.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('/')[0]!.split('.')[0]!.replace(/^./, (ch) => ch.toUpperCase())
        : `${parsed.first_name.trim()} Inquiry`);

    const routeCtx: ActorContext = {
      orgId: verified.orgId,
      actorId: String(portal.created_by ?? 'public-portal'),
      actorKind: 'flow',
      sourceKind: 'ui',
      role: 'admin',
    };
    const sourceLabel = parsed.utm_source
      ? `web_form:${formSlug}:${parsed.utm_source.trim().toLowerCase().slice(0, 48)}`
      : `portal_form:${formSlug}`;
    const dealTitlePrefix =
      typeof portalCfg.deal_title_prefix === 'string' && portalCfg.deal_title_prefix.trim()
        ? `${portalCfg.deal_title_prefix.trim()}: `
        : '';

    const routed = await cfg.repo.routeInboundLead(routeCtx, {
      email: parsed.email,
      first_name: parsed.first_name,
      last_name: parsed.last_name,
      title: parsed.title,
      company_name: inferredCompany,
      domain: parsed.domain,
      industry: parsed.industry,
      estimated_annual_cents: parsed.estimated_annual_cents,
      source: sourceLabel,
      create_deal: portalCfg.create_deal !== false,
      deal_title: dealTitlePrefix ? `${dealTitlePrefix}${inferredCompany}` : undefined,
      deal_amount_cents: parsed.estimated_annual_cents ?? 0,
      pipeline_slug: typeof portalCfg.pipeline_slug === 'string' && portalCfg.pipeline_slug.trim() ? portalCfg.pipeline_slug.trim() : undefined,
      round_robin_pool: Array.isArray(portalCfg.round_robin_pool) ? (portalCfg.round_robin_pool as string[]) : undefined,
    });

    // Lock immutable first-touch origin_bucket ('website_form') without overwriting prior origins
    {
      let personOriginBucket: GtmOriginBucket = 'website_form';
      await updateRecordLocked(routeCtx, 'person', String(routed.person.id), (stored) => {
        const personCf = (stored.custom_fields as Record<string, unknown> | undefined) ?? {};
        const mergedPerson = mergeImmutableOriginBucket(personCf, 'website_form', {
          eventType: 'form_submitted',
          signalScore: 72,
          sourceUrl: parsed.page_url ?? undefined,
          extraFields: { web_form_slug: formSlug },
        });
        personOriginBucket = mergedPerson.origin_bucket;
        return { custom_fields: mergedPerson.custom_fields };
      }).catch(() => null);
      if (routed.deal?.id) {
        await updateRecordLocked(routeCtx, 'deal', String(routed.deal.id), (stored) => {
          const dealCf = (stored.custom_fields as Record<string, unknown> | undefined) ?? {};
          const mergedDeal = mergeImmutableOriginBucket(dealCf, personOriginBucket, {
            eventType: 'form_submitted',
            signalScore: 72,
            extraFields: { web_form_slug: formSlug },
          });
          return { custom_fields: mergedDeal.custom_fields };
        }).catch(() => null);
      }
    }

    // Record multi-touch channel & UTM attribution on the routed deal
    if (routed.deal?.id) {
      const channel = (parsed.utm_medium || parsed.utm_source || 'website_form')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '_')
        .slice(0, 48) || 'website_form';
      await revenue
        .recordAttributionTouch(routeCtx, {
          deal_id: String(routed.deal.id),
          person_id: String(routed.person.id),
          channel,
          campaign_slug: parsed.utm_campaign?.trim() || formSlug,
          utm_source: parsed.utm_source?.trim() || undefined,
          utm_medium: parsed.utm_medium?.trim() || undefined,
          utm_campaign: parsed.utm_campaign?.trim() || undefined,
          weight_bps: 10000,
        })
        .catch(() => null);
    }

    // Persist buyer notes, phone, page URL, referrer, and UTM metadata onto the CRM timeline
    const noteParts: string[] = [];
    if (parsed.notes?.trim()) noteParts.push(`Inquiry notes: ${parsed.notes.trim()}`);
    if (parsed.heard_about_us?.trim()) noteParts.push(`How they heard about us: ${parsed.heard_about_us.trim()}`);
    if (parsed.phone?.trim()) noteParts.push(`Phone: ${parsed.phone.trim()}`);
    const utmBits = [
      parsed.utm_source ? `utm_source=${parsed.utm_source.trim()}` : null,
      parsed.utm_medium ? `utm_medium=${parsed.utm_medium.trim()}` : null,
      parsed.utm_campaign ? `utm_campaign=${parsed.utm_campaign.trim()}` : null,
      parsed.utm_content ? `utm_content=${parsed.utm_content.trim()}` : null,
      parsed.utm_term ? `utm_term=${parsed.utm_term.trim()}` : null,
    ].filter(Boolean);
    if (utmBits.length > 0) noteParts.push(`Attribution: ${utmBits.join(', ')}`);
    if (parsed.page_url?.trim()) noteParts.push(`Page: ${parsed.page_url.trim()}`);
    if (parsed.referrer_url?.trim()) noteParts.push(`Referrer: ${parsed.referrer_url.trim()}`);
    if (noteParts.length > 0) {
      await cfg.repo
        .createActivity(routeCtx, {
          object_slug: routed.deal?.id ? 'deal' : 'person',
          record_id: String(routed.deal?.id ?? routed.person.id),
          kind: 'note',
          summary: `Website form (${formSlug}): ${noteParts.join(' · ').slice(0, 900)}`,
        })
        .catch(() => null);
    }

    // Build pre-filled Form-to-Booking handoff URL when a booking scheduler is linked
    let bookingHandoffUrl: string | null = null;
    if (safeBookingBase) {
      try {
        const bUrl = new URL(safeBookingBase);
        const fullName = [parsed.first_name, parsed.last_name].filter(Boolean).join(' ').trim();
        if (fullName) bUrl.searchParams.set('name', fullName);
        if (parsed.email) bUrl.searchParams.set('email', parsed.email);
        if (inferredCompany) bUrl.searchParams.set('company', inferredCompany);
        bookingHandoffUrl = bUrl.toString();
      } catch {
        bookingHandoffUrl = safeBookingBase;
      }
    }

    // Autonomous AI Lead Qualification + /today first-reply draft + optional domain enrichment
    let qualificationQueued = false;
    let qualificationGrade: 'A' | 'B' | 'C' | undefined;
    let qualificationTier: 'tier_1' | 'tier_2' | 'tier_3' | undefined;
    let qualificationScore: number | undefined;
    let selfReportedBucket: string | null = null;
    if (portalCfg.auto_qualify !== false) {
      const scoringPolicy = await phase2.getGtmScoringPolicy(verified.orgId).catch(() => null);
      const qual = computeWebLeadQualification({
        firstName: parsed.first_name,
        lastName: parsed.last_name,
        email: parsed.email,
        companyName: inferredCompany,
        domain: parsed.domain,
        title: parsed.title,
        industry: parsed.industry,
        estimatedAnnualCents: parsed.estimated_annual_cents,
        notes: parsed.notes,
        heardAboutUs: parsed.heard_about_us,
        utmSource: parsed.utm_source,
        utmCampaign: parsed.utm_campaign,
        formTitle: typeof portalCfg.title === 'string' ? portalCfg.title : undefined,
        assignedOwnerId: routed.assignedOwnerId,
        bookingUrl: bookingHandoffUrl,
        scoringPolicy,
      });
      qualificationGrade = qual.grade;
      qualificationTier = qual.gtmTier;
      qualificationScore = qual.score;
      selfReportedBucket = qual.selfReportedBucket;

      await workspace
        .createAccountMemory(routeCtx, {
          object_slug: routed.deal?.id ? 'deal' : 'company',
          record_id: String(routed.deal?.id ?? routed.company.id),
          category: 'enrichment',
          summary: qual.rationale,
          details: {
            grade: qual.grade,
            gtm_tier: qual.gtmTier,
            score: qual.score,
            signals: qual.signals,
            form_slug: formSlug,
            self_reported_source: parsed.heard_about_us?.trim() || null,
            self_reported_bucket: qual.selfReportedBucket,
            utm_source: parsed.utm_source ?? null,
            utm_campaign: parsed.utm_campaign ?? null,
          },
          confidence_bps: qual.confidenceBps,
        })
        .catch(() => null);

      const proposal = await wave6
        .createAgentProposal(routeCtx, {
          kind: 'reply_response',
          intent: 'inbound_lead_qualification',
          confidenceBps: qual.confidenceBps,
          risk: 'low',
          status: 'pending',
          objectSlug: routed.deal?.id ? 'deal' : 'person',
          recordId: String(routed.deal?.id ?? routed.person.id),
          dealId: routed.deal?.id ? String(routed.deal.id) : undefined,
          personId: String(routed.person.id),
          headline: `${qual.gtmTier === 'tier_1' ? 'Tier 1' : qual.gtmTier === 'tier_2' ? 'Tier 2' : 'Tier 3'} · Grade ${qual.grade} (${qual.score}/100) web lead: reply to ${parsed.first_name} at ${inferredCompany}`,
          rationale: qual.rationale,
          draftReplySubject: qual.draftSubject,
          draftReplyText: qual.draftReplyText,
          payload: {
            recipient_email: parsed.email,
            form_slug: formSlug,
            grade: qual.grade,
            gtm_tier: qual.gtmTier,
            score: qual.score,
            self_reported_source: parsed.heard_about_us?.trim() || null,
            self_reported_bucket: qual.selfReportedBucket,
            booking_handoff_url: bookingHandoffUrl,
          },
        })
        .catch(() => null);
      qualificationQueued = Boolean(proposal);

      if (qual.gtmTier === 'tier_1' && scoringPolicy?.speed_to_lead_webhooks !== false) {
        await notifyLead(events, verified.orgId, 'crm_speed_to_lead_alert', {
          source: 'web_form',
          gtm_tier: qual.gtmTier,
          grade: qual.grade,
          score: qual.score,
          company_id: routed.company.id,
          person_id: routed.person.id,
          deal_id: routed.deal?.id,
          self_reported_bucket: qual.selfReportedBucket,
          message: qual.slackAlertText,
          occurred_at: new Date().toISOString(),
        });
        if (proposal?.id) {
          void (async () => {
            try {
              const slackConn = await v24.getSlackConnection(routeCtx);
              if (!slackConn?.enabled) return;
              const blocks = approvalCard({
                id: String(proposal.id),
                headline: String(proposal.headline),
                rationale: qual.slackAlertText,
                object_slug: routed.deal?.id ? 'deal' : 'person',
                record_id: String(routed.deal?.id ?? routed.person.id),
                appBaseUrl: appPublicUrlForMcp,
              });
              await dispatchSlackMessage({ v24, appBaseUrl: appPublicUrlForMcp }, routeCtx, {
                event_kind: 'approval_card',
                text: qual.slackAlertText,
                blocks,
                related_object_slug: routed.deal?.id ? 'deal' : 'person',
                related_record_id: String(routed.deal?.id ?? routed.person.id),
                dedupe_key: `t1_form:${String(proposal.id)}`,
              });
            } catch {
              // Best-effort Slack HITL card; never slows or breaks public form submit
            }
          })();
        }
      }
    }

    if (portalCfg.auto_enrich !== false && routed.company?.id && process.env.CRM_LIVE_DOMAIN_ENRICH !== '0') {
      void (async () => {
        try {
          const enrichPolicy = await v24.getEnrichmentPolicy(routeCtx).catch(() => null);
          const commercialProviders = enrichPolicy ? resolveEnrichmentProvidersFromPolicy(enrichPolicy) : [];
          await enrichRecordWaterfall(
            { ...workerDeps, enrichmentProviders: commercialProviders },
            routeCtx,
            'company',
            String(routed.company.id),
            { apply_fields: true },
          );
        } catch {
          // Non-blocking background enrichment; never slows or breaks public form submit
        }
      })();
    }

    if (portalCfg.disable_auto_reply !== true) {
      const formEmailSuppressed =
        String(routed.person?.consent_state ?? '') === 'withdrawn' ||
        (await checkEmailSuppression(cfg.repo.pool, verified.orgId, parsed.email)).suppressed;
      if (!formEmailSuppressed) {
        await mailTransport.send({
          to: [parsed.email],
          from: cfg.mailFrom,
          ...applicationMessage(portalCfg, inferredCompany, parsed.first_name, bookingHandoffUrl),
          category: 'form_auto_reply',
          idempotencyKey: `form_reply_${String(routed.person.id)}_${String(portal.id)}`,
          orgId: verified.orgId,
          tags: { org_id: verified.orgId },
        }).catch(() => console.error('CRM form auto-reply failed after assignment'));
      }
    }

    await notifyAssignment(events, verified.orgId, routed, sourceLabel, {
      utm_source: parsed.utm_source ?? undefined,
      utm_medium: parsed.utm_medium ?? undefined,
      utm_campaign: parsed.utm_campaign ?? undefined,
      page_url: parsed.page_url ?? undefined,
      qualification_grade: qualificationGrade,
      qualification_tier: qualificationTier,
      qualification_score: qualificationScore,
      self_reported_bucket: selfReportedBucket ?? undefined,
    });

    return c.json(
      {
        ok: true,
        assigned_owner_id: routed.assignedOwnerId,
        routing_reason: routed.routingReason,
        deal_id: routed.deal?.id ?? null,
        person_id: routed.person.id,
        company_id: routed.company.id,
        qualification_queued: qualificationQueued,
        ...(bookingHandoffUrl ? { booking_handoff_url: bookingHandoffUrl } : {}),
        ...(successMessage ? { success_message: successMessage } : {}),
        ...(safeRedirect ? { redirect_url: safeRedirect } : {}),
      },
      201,
    );
  });

  app.get('/v1/public/bookings/:token/slots', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const portal = await phase2.resolvePortalToken(verified.orgId, verified.tokenSha256, 'booking_link');
    const portalCfg = (portal.config_json as Record<string, unknown> | undefined) ?? {};
    const hostOwnerId =
      typeof portalCfg.host_owner_id === 'string'
        ? portalCfg.host_owner_id
        : portal.created_by
          ? String(portal.created_by)
          : null;
    const days = c.req.query('days') ? Number(c.req.query('days')) : 7;
    const portalDurationMinutes =
      typeof portalCfg.duration_minutes === 'number' &&
      Number.isFinite(portalCfg.duration_minutes) &&
      portalCfg.duration_minutes >= 15 &&
      portalCfg.duration_minutes <= 120
        ? Math.round(portalCfg.duration_minutes)
        : undefined;
    const externalBusy = await oauthBroker.fetchExternalCalendarBusy(verified.orgId, hostOwnerId, { daysAhead: days });
    const [availability, branding] = await Promise.all([
      workspace.computeFreeBusySlots(verified.orgId, hostOwnerId, {
        daysAhead: days,
        durationMinutes: portalDurationMinutes,
        observedProvider: externalBusy.provider,
        externalBusy: externalBusy.busy,
      }),
      phase2.getPortalBranding(verified.orgId),
    ]);
    const availabilityStatus =
      externalBusy.availability_status === 'verified'
        ? 'verified'
        : externalBusy.availability_status === 'local_only' && availability.working_hours_only
          ? 'local_only'
          : 'unavailable';
    return c.json({
      ok: true,
      ...availability,
      branding,
      availability_status: availabilityStatus,
      external_calendar_synced: externalBusy.synced,
      external_calendar_provider: externalBusy.provider,
      ...(externalBusy.error ? { external_calendar_error: externalBusy.error } : {}),
      booking_meta: {
        slug: typeof portal.slug === 'string' ? portal.slug : 'discovery_call',
        eyebrow:
          typeof portalCfg.eyebrow === 'string' && portalCfg.eyebrow.trim()
            ? portalCfg.eyebrow.trim()
            : '30-Minute Intro Call',
        title:
          typeof portalCfg.title === 'string' && portalCfg.title.trim()
            ? portalCfg.title.trim()
            : 'Book a Discovery Call',
        description:
          typeof portalCfg.description === 'string' && portalCfg.description.trim()
            ? portalCfg.description.trim()
            : 'Choose an available time below.',
        duration_minutes:
          typeof portalCfg.duration_minutes === 'number' && portalCfg.duration_minutes >= 15 && portalCfg.duration_minutes <= 120
            ? Math.round(portalCfg.duration_minutes)
            : 30,
        submit_label:
          typeof portalCfg.submit_label === 'string' && portalCfg.submit_label.trim()
            ? portalCfg.submit_label.trim()
            : 'Confirm Call',
        notes_placeholder:
          typeof portalCfg.notes_placeholder === 'string' && portalCfg.notes_placeholder.trim()
            ? portalCfg.notes_placeholder.trim()
            : 'Share goals, team size, or agenda topics...',
      },
    });
  });

  app.get('/v1/public/bookings/:token', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const portal = await phase2.resolvePortalToken(verified.orgId, verified.tokenSha256, 'booking_link');
    return c.json({
      ok: true,
      portal: {
        id: portal.id,
        slug: portal.slug,
        config: portal.config_json,
        expires_at: portal.expires_at,
      },
    });
  });

  app.post('/v1/public/bookings/:token', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const rawBody = await c.req.raw.clone().text().catch(() => '');
    const parsed = publicBookingSubmitSchema.parse(rawBody ? JSON.parse(rawBody) : await c.req.json());

    const idemKey = c.req.header('idempotency-key')?.trim();
    const usePublicIdem = Boolean(idemKey && idemKey.length <= 128 && restIdempotency);
    let publicActorScope = '';
    let publicDigest = '';
    let publicClaimToken = '';
    let publicCompletedInTx = false;
    let publicShouldRelease = false;

    if (usePublicIdem && idemKey && restIdempotency) {
      const reqUrl = new URL(c.req.url, 'http://local');
      publicActorScope = buildRestIdempotencyActorScope(
        `public_booking:${verified.tokenSha256.slice(0, 32)}`,
        'POST',
        '/v1/public/bookings/:token',
      );
      publicDigest = computeRestIdempotencyDigest('POST', c.req.path, rawBody, {
        searchParams: reqUrl.searchParams,
      });
      const claimResult = await restIdempotency.claim(verified.orgId, {
        actorScope: publicActorScope,
        idempotencyKey: idemKey,
        requestDigestSha256: publicDigest,
        ttlMs: IDEMPOTENCY_TTL_MS,
        staleInProgressMs: idempotencyStaleInProgressMs,
        reconcileStaleClaim: buildPublicBookingStaleClaimReconciler(verified.tokenSha256),
      });
      if (claimResult.kind === 'conflict') {
        return c.json(
          {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_KEY_REUSED',
              message: 'Idempotency-Key was already used with a different booking payload.',
              remediation: buildErrorRemediation('IDEMPOTENCY_KEY_REUSED'),
            },
          },
          409,
        );
      }
      if (claimResult.kind === 'in_progress') {
        return c.json(
          {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_REQUEST_IN_PROGRESS',
              message: 'A booking request with this Idempotency-Key is currently in progress. Retry shortly.',
            },
          },
          409,
          { 'retry-after': '1' },
        );
      }
      if (claimResult.kind === 'receipt_uncertain') {
        return c.json(
          {
            ok: false,
            error: {
              code: 'IDEMPOTENCY_RECEIPT_UNCERTAIN',
              message:
                'A prior booking request with this Idempotency-Key may have committed, but its durable receipt could not be saved.',
              details: {
                idempotency_key: idemKey,
                prior_status: claimResult.statusCode,
                reconciliation_required: true,
                ...(claimResult.details ?? {}),
              },
              remediation: buildErrorRemediation('IDEMPOTENCY_RECEIPT_UNCERTAIN'),
            },
          },
          409,
        );
      }
      if (claimResult.kind === 'reconciled') {
        return buildIdempotentReplayResponse(
          claimResult.statusCode,
          claimResult.contentType,
          claimResult.responseBody,
          idemKey,
          { reconciled: true },
        );
      }
      if (claimResult.kind === 'replay') {
        return buildIdempotentReplayResponse(
          claimResult.statusCode,
          claimResult.contentType,
          claimResult.responseBody,
          idemKey,
        );
      }
      publicClaimToken = claimResult.claimToken;
      publicShouldRelease = true;
    }

    try {
      const portal = await phase2.resolvePortalToken(verified.orgId, verified.tokenSha256, 'booking_link');
      const portalCfg = (portal.config_json as Record<string, unknown> | undefined) ?? {};
      const hostOwnerId =
        typeof portalCfg.host_owner_id === 'string' && portalCfg.host_owner_id.trim()
          ? portalCfg.host_owner_id.trim()
          : portal.created_by
            ? String(portal.created_by)
            : null;
      const startMs = Date.parse(parsed.slot_start_at);
      const externalBusy =
        Number.isFinite(startMs) && startMs > Date.now()
          ? await oauthBroker.fetchExternalCalendarBusy(verified.orgId, hostOwnerId, {
              fromDate: new Date(startMs - 2 * 3_600_000),
              daysAhead: 1,
            })
          : { availability_status: 'local_only' as const, synced: false, provider: null, busy: [], error: null };

      if (externalBusy.availability_status === 'unavailable') {
        return c.json(
          {
            ok: false,
            error: {
              code: 'CALENDAR_AVAILABILITY_UNAVAILABLE',
              message:
                'External calendar availability could not be verified right now. Please try booking again shortly.',
              retryable: true,
              details: {
                availability_status: 'unavailable',
                provider: externalBusy.provider,
              },
            },
          },
          503,
        );
      }

      let publicCompletedInsideTx = false;
      const out = await phase2.createPublicBooking(verified.orgId, verified.tokenSha256, parsed, {
        externalBusy: externalBusy.busy,
        restIdempotencyKey: usePublicIdem ? idemKey : null,
        ...(usePublicIdem && idemKey
          ? {
              onBeforeCommitTx: async (client, committed) => {
                publicCompletedInsideTx = await completeRestIdempotencyKeyOnClient(client, verified.orgId, {
                  actorScope: publicActorScope,
                  idempotencyKey: idemKey,
                  requestDigestSha256: publicDigest,
                  claimToken: publicClaimToken,
                  statusCode: 201,
                  contentType: 'application/json; charset=utf-8',
                  responseBody: JSON.stringify({
                    ok: true,
                    booking: committed.booking,
                    personId: committed.personId,
                    companyId: committed.companyId,
                    availability_status: externalBusy.availability_status,
                    delivery_pending: true,
                  }),
                  ttlMs: IDEMPOTENCY_TTL_MS,
                });
              },
            }
          : {}),
      });
      if (publicCompletedInsideTx) {
        publicCompletedInTx = true;
        publicShouldRelease = false;
      }
      const dispatched = await buyerEffects.dispatchByKey(verified.orgId, out.outboxEffectKey);

      const responsePayload = {
        ok: true,
        booking: out.booking,
        personId: out.personId,
        companyId: out.companyId,
        availability_status: externalBusy.availability_status,
        cadences_paused: dispatched.cadencesPaused,
        calendar_event: dispatched.calendarEvent,
        delivery_pending: dispatched.deliveryPending,
        ...(dispatched.deliveryPending ? { pending_effects: dispatched.pendingEffects } : {}),
      };
      if (usePublicIdem && idemKey) {
        c.header('X-Idempotency-Key', idemKey);
      }
      return c.json(responsePayload, 201);
    } finally {
      if (publicShouldRelease && !publicCompletedInTx && restIdempotency && idemKey) {
        await restIdempotency
          .release(verified.orgId, {
            actorScope: publicActorScope,
            idempotencyKey: idemKey,
            requestDigestSha256: publicDigest,
            claimToken: publicClaimToken,
          })
          .catch(() => {});
      }
    }
  });

  // =========================================================================
  // WAVE I: PUBLIC WEBSITE & SAAS PRODUCT INTENT TRACKER (archway.js)
  // =========================================================================

  app.get('/v1/public/tracker/:token/archway.js', async (c) => {
    const rawToken = c.req.param('token');
    const verified = verifySignedPortalToken(rawToken, portalSecret);
    if (!verified.ok) {
      return c.text('/* invalid archway tracker token */', 401, { 'content-type': 'application/javascript; charset=utf-8' });
    }
    const portal = await phase2.getPublicLeadForm(verified.orgId, verified.tokenSha256);
    const portalCfg = (portal.config_json as Record<string, unknown> | undefined) ?? {};
    if (portalCfg.tracker_enabled === false) {
      return c.text('/* tracker disabled for this token */', 403, { 'content-type': 'application/javascript; charset=utf-8' });
    }
    const siteName =
      (typeof portalCfg.site_name === 'string' && portalCfg.site_name.trim()) ||
      (typeof portalCfg.title === 'string' && portalCfg.title.trim()) ||
      String(portal.slug ?? 'Website');
    const ingestUrl = `${publicBaseUrl}/v1/public/tracker/${encodeURIComponent(rawToken)}/events`;
    const script = renderArchwayTrackerScript({
      ingestUrl,
      siteName,
      autoPageView: portalCfg.auto_page_view !== false,
    });
    c.header('Content-Type', 'application/javascript; charset=utf-8');
    c.header('Cache-Control', 'public, max-age=300');
    c.header('Cross-Origin-Resource-Policy', 'cross-origin');
    c.header('X-Content-Type-Options', 'nosniff');
    return c.body(script, 200);
  });

  app.options('/v1/public/tracker/:token/events', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    let allowedOrigins: string[] = [];
    if (verified.ok) {
      const portal = await phase2.getPublicLeadForm(verified.orgId, verified.tokenSha256).catch(() => null);
      const portalCfg = (portal?.config_json as Record<string, unknown> | undefined) ?? {};
      if (Array.isArray(portalCfg.allowed_origins)) {
        allowedOrigins = portalCfg.allowed_origins.filter((o): o is string => typeof o === 'string' && o.trim().length > 0);
      }
    }
    applyPublicFormCors(c, allowedOrigins);
    return c.body(null, 204);
  });

  app.post('/v1/public/tracker/:token/events', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) {
      applyPublicFormCors(c);
      return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    }
    const portal = await phase2.resolvePortalToken(verified.orgId, verified.tokenSha256, 'lead_form');
    const portalCfg = (portal.config_json as Record<string, unknown> | undefined) ?? {};
    if (portalCfg.tracker_enabled === false) {
      applyPublicFormCors(c);
      return c.json({ ok: false, error: { code: 'TRACKER_DISABLED', message: 'Website tracking is disabled for this token' } }, 403);
    }
    const allowedOrigins = Array.isArray(portalCfg.allowed_origins)
      ? portalCfg.allowed_origins.filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
      : [];
    applyPublicFormCors(c, allowedOrigins);
    const reqOrigin = c.req.header('origin');
    if (allowedOrigins.length > 0 && reqOrigin) {
      const normalized = allowedOrigins.map((o) => o.trim().replace(/\/+$/, '').toLowerCase());
      const cleanReq = reqOrigin.trim().replace(/\/+$/, '').toLowerCase();
      if (!normalized.includes(cleanReq)) {
        return c.json({ ok: false, error: { code: 'ORIGIN_NOT_ALLOWED', message: 'Website origin is not allowlisted for this tracker' } }, 403);
      }
    }

    const rawBody = await c.req.json();
    const batch = parseTrackerEvents(rawBody);
    const primaryEmail = batch.find((ev) => ev.email)?.email;
    const primaryDomain = batch.find((ev) => ev.domain)?.domain;
    const firstName = batch.find((ev) => ev.first_name)?.first_name;
    const lastName = batch.find((ev) => ev.last_name)?.last_name;
    const companyNameInput = batch.find((ev) => ev.company_name)?.company_name;
    const jobTitle = batch.find((ev) => ev.job_title)?.job_title;
    const utmSource = batch.find((ev) => ev.utm_source)?.utm_source;
    const utmCampaign = batch.find((ev) => ev.utm_campaign)?.utm_campaign;

    const routeCtx: ActorContext = {
      orgId: verified.orgId,
      actorId: String(portal.created_by ?? 'public-tracker'),
      actorKind: 'flow',
      sourceKind: 'ui',
      role: 'admin',
    };

    let target = await phase2.findTrackerTarget(verified.orgId, {
      email: primaryEmail,
      domain: primaryDomain,
    });

    // If an identified visitor with an email is not yet in CRM, upsert person + company cleanly (no spam deals)
    if (!target.person && primaryEmail && portalCfg.auto_create_identified !== false) {
      const routed = await cfg.repo
        .routeInboundLead(routeCtx, {
          email: primaryEmail,
          first_name: firstName || primaryEmail.split('@')[0] || 'Visitor',
          last_name: lastName,
          title: jobTitle,
          company_name: companyNameInput,
          domain: primaryDomain,
          source: `web_tracker:${String(portal.slug ?? 'site')}`,
          create_deal: false,
          round_robin_pool: Array.isArray(portalCfg.round_robin_pool)
            ? (portalCfg.round_robin_pool as string[])
            : undefined,
        })
        .catch(() => null);
      if (routed) {
        target = {
          person: routed.person,
          company: routed.company,
          openDeal: target.openDeal,
        };
      }
    }

    const matchedRecordId = target.openDeal?.id
      ? String(target.openDeal.id)
      : target.company?.id
        ? String(target.company.id)
        : target.person?.id
          ? String(target.person.id)
          : null;
    const matchedObjectSlug = target.openDeal?.id
      ? 'deal'
      : target.company?.id
        ? 'company'
        : target.person?.id
          ? 'person'
          : null;

    const resolvedCompanyName =
      (target.company?.name ? String(target.company.name) : null) ??
      companyNameInput ??
      primaryDomain ??
      null;
    const resolvedFirstName =
      (target.person?.first_name ? String(target.person.first_name) : null) ??
      firstName ??
      null;
    const resolvedOwner =
      (target.openDeal?.owner_id ? String(target.openDeal.owner_id) : null) ??
      (target.company?.owner_id ? String(target.company.owner_id) : null) ??
      (target.person?.owner_id ? String(target.person.owner_id) : null) ??
      String(portal.created_by ?? 'operator');

    const siteName =
      (typeof portalCfg.site_name === 'string' && portalCfg.site_name.trim()) ||
      (typeof portalCfg.title === 'string' && portalCfg.title.trim()) ||
      String(portal.slug ?? 'Website');
    const customPaths = Array.isArray(portalCfg.high_intent_paths)
      ? portalCfg.high_intent_paths.filter((p): p is string => typeof p === 'string')
      : [];
    const safeBookingUrl = sanitizePublicHttpsUrl(portalCfg.booking_url);

    const scoringPolicy = await phase2.getGtmScoringPolicy(verified.orgId).catch(() => null);
    const signal = computeWebIntentSignal(batch, {
      firstName: resolvedFirstName,
      companyName: resolvedCompanyName,
      siteName,
      assignedOwnerId: resolvedOwner,
      customHighIntentPaths: customPaths,
      keyBuyerPaths: scoringPolicy?.key_buyer_paths,
      tier1MinScore: scoringPolicy?.tier1_min_score,
      tier2MinScore: scoringPolicy?.tier2_min_score,
      bookingUrl: safeBookingUrl,
    });

    let highIntentRecorded = false;
    if (target.person?.id) {
      await updateRecordLocked(routeCtx, 'person', String(target.person.id), (stored) => {
        const pCf = (stored.custom_fields as Record<string, unknown> | undefined) ?? {};
        const merged = mergeImmutableOriginBucket(pCf, 'website_intent', {
          eventType: 'archway_js_signal',
          signalScore: signal.score,
          sourceUrl: batch[0]?.page_url ?? undefined,
          extraFields: {
            tracker_slug: portal.slug ?? 'site',
            gtm_tier: signal.gtmTier,
            gtm_motion_lane: signal.gtmTier === 'tier_1' ? 'HIGH' : signal.gtmTier === 'tier_2' ? 'MID' : 'LOW',
            gtm_score: signal.score,
          },
        });
        const promoted =
          merged.previous_motion_lane !== null &&
          ((merged.previous_motion_lane === 'LOW' && (signal.gtmTier === 'tier_2' || signal.gtmTier === 'tier_1')) ||
            (merged.previous_motion_lane === 'MID' && signal.gtmTier === 'tier_1'));
        return {
          custom_fields: {
            ...merged.custom_fields,
            ...(promoted ? { gtm_promoted: true } : {}),
          },
        };
      }).catch(() => null);
    }
    if (matchedRecordId && matchedObjectSlug && (signal.tier === 'hot' || signal.tier === 'warm')) {
      await cfg.repo
        .createActivity(routeCtx, {
          object_slug: matchedObjectSlug,
          record_id: matchedRecordId,
          kind: 'note',
          summary: `${signal.summary.slice(0, 900)}`,
        })
        .catch(() => null);

      if (signal.tier === 'hot') {
        highIntentRecorded = true;
        await workspace
          .createAccountMemory(routeCtx, {
            object_slug: matchedObjectSlug,
            record_id: matchedRecordId,
            category: 'enrichment',
            summary: signal.summary,
            details: {
              source: 'web_tracker',
              site_slug: portal.slug ?? 'site',
              score: signal.score,
              tier: signal.tier,
              gtm_tier: signal.gtmTier,
              signals: signal.matchedSignals,
              paths: signal.matchedPaths,
              skipped_paths: signal.skippedKeyPaths,
              stuck_signal: signal.stuckSignal,
              utm_source: utmSource ?? null,
              utm_campaign: utmCampaign ?? null,
            },
            confidence_bps: signal.confidenceBps,
          })
          .catch(() => null);

        // Deduplicate pending intent proposals for the same record so repeated clicks do not spam /today
        const existingPending = await wave6
          .listAgentProposals(routeCtx, { status: 'pending', limit: 50 })
          .catch(() => []);
        const alreadyQueued = existingPending.some(
          (p) =>
            String(p.intent) === 'web_intent_signal' &&
            String(p.record_id) === matchedRecordId,
        );
        let queuedIntentProposalId: string | null = null;
        if (!alreadyQueued) {
          const createdIntentProp = await wave6
            .createAgentProposal(routeCtx, {
              kind: 'reply_response',
              intent: 'web_intent_signal',
              confidenceBps: signal.confidenceBps,
              risk: 'low',
              status: 'pending',
              objectSlug: matchedObjectSlug,
              recordId: matchedRecordId,
              dealId: target.openDeal?.id ? String(target.openDeal.id) : undefined,
              personId: target.person?.id ? String(target.person.id) : undefined,
              headline: `High-intent signal (${signal.score}/100): ${resolvedCompanyName ?? primaryEmail ?? 'Website buyer'}`,
              rationale: signal.summary,
              draftReplySubject: signal.draftSubject,
              draftReplyText: signal.draftReplyText,
              payload: {
                recipient_email: primaryEmail ?? (target.person?.primary_email_norm ? String(target.person.primary_email_norm) : null),
                site_slug: portal.slug ?? 'site',
                score: signal.score,
                gtm_tier: signal.gtmTier,
                signals: signal.matchedSignals,
                paths: signal.matchedPaths,
                skipped_paths: signal.skippedKeyPaths,
                stuck_signal: signal.stuckSignal,
              },
            })
            .catch(() => null);
          queuedIntentProposalId = createdIntentProp?.id ? String(createdIntentProp.id) : null;
        }

        await events.emit(verified.orgId, 'crm_intent_signal_detected', {
          object_slug: matchedObjectSlug,
          record_id: matchedRecordId,
          company_id: target.company?.id ? String(target.company.id) : undefined,
          person_id: target.person?.id ? String(target.person.id) : undefined,
          deal_id: target.openDeal?.id ? String(target.openDeal.id) : undefined,
          score: signal.score,
          tier: signal.tier,
          gtm_tier: signal.gtmTier,
          signals: signal.matchedSignals,
          paths: signal.matchedPaths,
          skipped_paths: signal.skippedKeyPaths,
          stuck_signal: signal.stuckSignal,
          occurred_at: new Date().toISOString(),
        });

        if (signal.gtmTier === 'tier_1' && scoringPolicy?.speed_to_lead_webhooks !== false) {
          await events.emit(verified.orgId, 'crm_speed_to_lead_alert', {
            source: 'web_tracker',
            gtm_tier: signal.gtmTier,
            score: signal.score,
            object_slug: matchedObjectSlug,
            record_id: matchedRecordId,
            viewed_paths: signal.matchedPaths,
            skipped_paths: signal.skippedKeyPaths,
            stuck_signal: signal.stuckSignal,
            message: signal.slackAlertText,
            occurred_at: new Date().toISOString(),
          });
          if (queuedIntentProposalId) {
            void (async () => {
              try {
                const slackConn = await v24.getSlackConnection(routeCtx);
                if (!slackConn?.enabled) return;
                const blocks = approvalCard({
                  id: queuedIntentProposalId,
                  headline: `Tier 1 Intent (${signal.score}/100): ${resolvedCompanyName ?? primaryEmail ?? 'Website buyer'}`,
                  rationale: signal.slackAlertText,
                  object_slug: matchedObjectSlug,
                  record_id: matchedRecordId,
                  appBaseUrl: appPublicUrlForMcp,
                });
                await dispatchSlackMessage({ v24, appBaseUrl: appPublicUrlForMcp }, routeCtx, {
                  event_kind: 'approval_card',
                  text: signal.slackAlertText,
                  blocks,
                  related_object_slug: matchedObjectSlug,
                  related_record_id: matchedRecordId,
                  dedupe_key: `t1_intent:${queuedIntentProposalId}`,
                });
              } catch {
                // Best-effort Slack HITL card
              }
            })();
          }
        }
      }
    }

    return c.json(
      {
        ok: true,
        accepted: batch.length,
        high_intent_recorded: highIntentRecorded,
      },
      202,
    );
  });

  // =========================================================================
  // WAVE N: SELF-SERVE INTERACTIVE PRICING ESTIMATOR -> INSTANT 1:1 QUOTE ROOM
  // =========================================================================

  app.options('/v1/public/estimator/:token/submit', (c) => {
    applyPublicFormCors(c);
    return c.body(null, 204);
  });

  app.get('/v1/public/estimator/:token', async (c) => {
    applyPublicFormCors(c);
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) {
      return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    }
    const [portal, branding] = await Promise.all([
      phase2.getPublicLeadForm(verified.orgId, verified.tokenSha256),
      phase2.getPortalBranding(verified.orgId),
    ]);
    const cfgJson = (portal.config_json as Record<string, unknown> | undefined) ?? {};
    const preset = typeof cfgJson.preset === 'string' ? cfgJson.preset : 'saas_pricing';
    const packages = resolveEstimatorPackages(cfgJson.packages, preset);
    const annualDiscountPct = annualDiscount(cfgJson.annual_discount_pct);
    const currency =
      typeof cfgJson.currency === 'string' && cfgJson.currency.trim()
        ? cfgJson.currency.trim().toUpperCase()
        : 'USD';
    const safeBookingUrl = sanitizePublicHttpsUrl(cfgJson.booking_url);
    return c.json({
      ok: true,
      branding,
      estimator: {
        slug: typeof portal.slug === 'string' ? portal.slug : 'pricing-estimator',
        preset,
        currency,
        eyebrow:
          typeof cfgJson.eyebrow === 'string' && cfgJson.eyebrow.trim() ? cfgJson.eyebrow.trim() : 'Interactive Pricing & Scope',
        title:
          typeof cfgJson.title === 'string' && cfgJson.title.trim()
            ? cfgJson.title.trim()
            : 'Build Your Custom Estimate & Proposal Room',
        description:
          typeof cfgJson.description === 'string' && cfgJson.description.trim()
            ? cfgJson.description.trim()
            : 'Select your package and volume below to see instant pricing and generate a dedicated proposal room.',
        submit_label:
          typeof cfgJson.submit_label === 'string' && cfgJson.submit_label.trim()
            ? cfgJson.submit_label.trim()
            : 'Generate My Proposal Room',
        annual_discount_pct: annualDiscountPct,
        packages,
        booking_url: safeBookingUrl,
        show_self_reported_attribution: cfgJson.show_self_reported_attribution !== false,
      },
    });
  });

  app.post('/v1/public/estimator/:token/submit', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) {
      applyPublicFormCors(c);
      return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    }
    const portal = await phase2.resolvePortalToken(verified.orgId, verified.tokenSha256, 'lead_form');
    const portalCfg = (portal.config_json as Record<string, unknown> | undefined) ?? {};
    const allowedOrigins = Array.isArray(portalCfg.allowed_origins)
      ? portalCfg.allowed_origins.filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
      : [];
    applyPublicFormCors(c, allowedOrigins);
    const parsed = publicPricingEstimatorSubmitSchema.parse(await c.req.json());
    if (parsed.website_hp && parsed.website_hp.trim().length > 0) {
      return c.json({ ok: true, spam_filtered: true }, 201);
    }

    const preset = typeof portalCfg.preset === 'string' ? portalCfg.preset : 'saas_pricing';
    const packages = resolveEstimatorPackages(portalCfg.packages, preset);
    const annualDiscountPct = annualDiscount(portalCfg.annual_discount_pct);
    const estimatorCurrency =
      typeof portalCfg.currency === 'string' && portalCfg.currency.trim()
        ? portalCfg.currency.trim().toUpperCase()
        : 'USD';
    let totals;
    try {
      totals = computeEstimatorTotals(packages, parsed.selections, parsed.billing_cycle, annualDiscountPct, {
        currency: estimatorCurrency,
      });
    } catch (err) {
      if (err instanceof QuotePricingError) {
        throw new CrmDomainError(err.status, err.code, err.message, err.details);
      }
      throw err;
    }
    if (totals.line_items.length === 0) {
      throw new CrmDomainError(422, 'INVALID_SELECTIONS', 'Select at least one valid package to generate an estimate');
    }

    const formSlug = String(portal.slug ?? 'pricing_estimator');
    const inferredCompany =
      parsed.company_name?.trim() ||
      (parsed.domain?.trim()
        ? parsed.domain.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('/')[0]!.split('.')[0]!.replace(/^./, (ch) => ch.toUpperCase())
        : `${parsed.first_name.trim()} Team`);

    const routeCtx: ActorContext = {
      orgId: verified.orgId,
      actorId: String(portal.created_by ?? 'public-estimator'),
      actorKind: 'flow',
      sourceKind: 'ui',
      role: 'admin',
    };

    const routed = await cfg.repo.routeInboundLead(routeCtx, {
      email: parsed.email,
      first_name: parsed.first_name,
      last_name: parsed.last_name,
      title: parsed.title,
      company_name: inferredCompany,
      domain: parsed.domain,
      industry: parsed.industry,
      estimated_annual_cents:
        totals.annualized_recurring_cents > 0 ? totals.annualized_recurring_cents : totals.quote_total_cents,
      source: `pricing_estimator:${formSlug}`,
      create_deal: true,
      deal_title: `Self-Serve Proposal: ${inferredCompany}`,
      deal_amount_cents: totals.quote_total_cents,
      deal_currency: totals.currency,
      pipeline_slug: typeof portalCfg.pipeline_slug === 'string' && portalCfg.pipeline_slug.trim() ? portalCfg.pipeline_slug.trim() : undefined,
      round_robin_pool: Array.isArray(portalCfg.round_robin_pool) ? (portalCfg.round_robin_pool as string[]) : undefined,
    });

    // Lock immutable first-touch origin_bucket ('pricing_estimator') without overwriting prior origins
    {
      let personOriginBucket: GtmOriginBucket = 'pricing_estimator';
      await updateRecordLocked(routeCtx, 'person', String(routed.person.id), (stored) => {
        const personCf = (stored.custom_fields as Record<string, unknown> | undefined) ?? {};
        const mergedPerson = mergeImmutableOriginBucket(personCf, 'pricing_estimator', {
          eventType: 'pricing_estimator_submitted',
          signalScore: 86,
          extraFields: {
            estimator_slug: formSlug,
            gtm_motion_lane: 'HIGH',
          },
        });
        personOriginBucket = mergedPerson.origin_bucket;
        return { custom_fields: mergedPerson.custom_fields };
      }).catch(() => null);
      if (routed.deal?.id) {
        await updateRecordLocked(routeCtx, 'deal', String(routed.deal.id), (stored) => {
          const dealCf = (stored.custom_fields as Record<string, unknown> | undefined) ?? {};
          const mergedDeal = mergeImmutableOriginBucket(dealCf, personOriginBucket, {
            eventType: 'pricing_estimator_submitted',
            signalScore: 86,
            extraFields: { estimator_slug: formSlug },
          });
          return { custom_fields: mergedDeal.custom_fields };
        }).catch(() => null);
      }
    }

    const safeBookingBase = sanitizePublicHttpsUrl(portalCfg.booking_url);
    let bookingHandoffUrl: string | null = null;
    if (safeBookingBase) {
      try {
        const bUrl = new URL(safeBookingBase);
        const fullName = [parsed.first_name, parsed.last_name].filter(Boolean).join(' ').trim();
        if (fullName) bUrl.searchParams.set('name', fullName);
        if (parsed.email) bUrl.searchParams.set('email', parsed.email);
        if (inferredCompany) bUrl.searchParams.set('company', inferredCompany);
        bookingHandoffUrl = bUrl.toString();
      } catch {
        bookingHandoffUrl = safeBookingBase;
      }
    }

    let quoteRoomUrl: string | null = null;
    let quoteRoomEmbedUrl: string | null = null;
    let quoteId: string | null = null;

    if (routed.deal?.id) {
      const dealId = String(routed.deal.id);
      const quoteOut = await cfg.repo.createQuote(routeCtx, dealId, {
        title: `${inferredCompany} Custom Estimate (${parsed.billing_cycle === 'annual' ? 'Annual' : 'Monthly'})`,
        currency: totals.currency,
        recipient_email: parsed.email,
        sync_to_deal: portalCfg.sync_quote_to_deal === true,
        line_items: totals.line_items.map(({ line_total_cents: _lt, billing_frequency: _bf, ...li }) => li),
      });
      quoteId = String(quoteOut.quote.id);

      const plusDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
      await dealRoom
        .upsertMilestone(routeCtx, dealId, {
          title: `Review custom estimate with ${routed.assignedOwnerId}`,
          owner_side: 'joint',
          due_date: plusDays(3),
          status: 'in_progress',
          position: 0,
        })
        .catch(() => null);
      await dealRoom
        .upsertMilestone(routeCtx, dealId, {
          title: 'Security review & order form sign-off',
          owner_side: 'buyer',
          due_date: plusDays(10),
          status: 'pending',
          position: 1,
        })
        .catch(() => null);

      const mintedRoom = mintSignedPortalToken(verified.orgId, portalSecret);
      const expiresAt = new Date(Date.now() + 720 * 3_600_000).toISOString();
      await phase2.createPortalToken(routeCtx, {
        kind: 'quote_room',
        slug: `est_${inferredCompany.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 42) || 'quote'}`,
        target_object_slug: 'quote',
        target_record_id: quoteId,
        tokenSha256: mintedRoom.tokenSha256,
        expiresAt,
        config: {
          abm_microsite: true,
          abm_headline: `Custom Estimate Prepared for ${inferredCompany}`,
          abm_welcome_note: `Thanks ${parsed.first_name}! Your self-serve scope and pricing breakdown are live below. Review line items, share procurement documents, or book a live walkthrough with ${routed.assignedOwnerId}.`,
          ...(bookingHandoffUrl ? { booking_url: bookingHandoffUrl } : {}),
        },
      });
      quoteRoomUrl = `${portalsBaseUrl}/q/${mintedRoom.rawToken}`;
      quoteRoomEmbedUrl = `${quoteRoomUrl}?embed=1`;
    }

    const scoringPolicy = await phase2.getGtmScoringPolicy(verified.orgId).catch(() => null);
    const qual = computeWebLeadQualification({
      firstName: parsed.first_name,
      lastName: parsed.last_name,
      email: parsed.email,
      companyName: inferredCompany,
      domain: parsed.domain,
      title: parsed.title,
      industry: parsed.industry,
      estimatedAnnualCents:
        totals.annualized_recurring_cents > 0 ? totals.annualized_recurring_cents : totals.quote_total_cents,
      notes: parsed.notes,
      heardAboutUs: parsed.heard_about_us,
      utmSource: parsed.utm_source,
      utmCampaign: parsed.utm_campaign,
      formTitle: `Pricing Estimator (${formSlug})`,
      assignedOwnerId: routed.assignedOwnerId,
      bookingUrl: bookingHandoffUrl,
      scoringPolicy,
    });

    const estimateTotalFormatted = formatCanonicalMoney(totals.quote_total_cents, totals.currency, {
      trimTrailingZeroDecimals: true,
    });

    await workspace
      .createAccountMemory(routeCtx, {
        object_slug: routed.deal?.id ? 'deal' : 'company',
        record_id: String(routed.deal?.id ?? routed.company.id),
        category: 'enrichment',
        summary: `${qual.rationale} Generated instant ${estimateTotalFormatted} proposal room.`,
        details: {
          grade: qual.grade,
          gtm_tier: qual.gtmTier,
          score: qual.score,
          signals: qual.signals,
          form_slug: formSlug,
          estimator_total_cents: totals.quote_total_cents,
          self_reported_source: parsed.heard_about_us?.trim() || null,
          self_reported_bucket: qual.selfReportedBucket,
          utm_source: parsed.utm_source ?? null,
          utm_campaign: parsed.utm_campaign ?? null,
        },
        confidence_bps: qual.confidenceBps,
      })
      .catch(() => null);

    const proposal = await wave6
      .createAgentProposal(routeCtx, {
        kind: 'reply_response',
        intent: 'inbound_lead_qualification',
        confidenceBps: qual.confidenceBps,
        risk: 'low',
        status: 'pending',
        objectSlug: routed.deal?.id ? 'deal' : 'person',
        recordId: String(routed.deal?.id ?? routed.person.id),
        dealId: routed.deal?.id ? String(routed.deal.id) : undefined,
        personId: String(routed.person.id),
        headline: `${qual.gtmTier === 'tier_1' ? 'Tier 1' : 'Self-Serve'} ${estimateTotalFormatted} estimate: follow up with ${parsed.first_name} at ${inferredCompany}`,
        rationale: `${qual.rationale}${quoteRoomUrl ? ` Instant 1:1 Proposal Room: ${quoteRoomUrl}` : ''}`,
        draftReplySubject: qual.draftSubject,
        draftReplyText: `${qual.draftReplyText}${quoteRoomUrl ? `\n\nYour interactive proposal room is ready here: ${quoteRoomUrl}` : ''}`,
        payload: {
          recipient_email: parsed.email,
          form_slug: formSlug,
          grade: qual.grade,
          gtm_tier: qual.gtmTier,
          score: qual.score,
          quote_room_url: quoteRoomUrl,
          self_reported_source: parsed.heard_about_us?.trim() || null,
          self_reported_bucket: qual.selfReportedBucket,
        },
      })
      .catch(() => null);

    if (qual.gtmTier === 'tier_1' && scoringPolicy?.speed_to_lead_webhooks !== false) {
      await events.emit(verified.orgId, 'crm_speed_to_lead_alert', {
        source: 'pricing_estimator',
        gtm_tier: qual.gtmTier,
        score: qual.score,
        quote_total_cents: totals.quote_total_cents,
        quote_room_url: quoteRoomUrl,
        message: `${qual.slackAlertText}${quoteRoomUrl ? `\nProposal Room: ${quoteRoomUrl}` : ''}`,
        occurred_at: new Date().toISOString(),
      });
      if (proposal?.id) {
        void (async () => {
          try {
            const slackConn = await v24.getSlackConnection(routeCtx);
            if (!slackConn?.enabled) return;
            const blocks = approvalCard({
              id: String(proposal.id),
              headline: String(proposal.headline),
              rationale: qual.slackAlertText,
              object_slug: routed.deal?.id ? 'deal' : 'person',
              record_id: String(routed.deal?.id ?? routed.person.id),
              appBaseUrl: appPublicUrlForMcp,
            });
            await dispatchSlackMessage({ v24, appBaseUrl: appPublicUrlForMcp }, routeCtx, {
              event_kind: 'approval_card',
              text: qual.slackAlertText,
              blocks,
              related_object_slug: routed.deal?.id ? 'deal' : 'person',
              related_record_id: String(routed.deal?.id ?? routed.person.id),
              dedupe_key: `t1_est:${String(proposal.id)}`,
            });
          } catch {
            // Best-effort Slack HITL card
          }
        })();
      }
    }

    return c.json(
      {
        ok: true,
        assigned_owner_id: routed.assignedOwnerId,
        deal_id: routed.deal ? String(routed.deal.id) : null,
        quote_id: quoteId,
        quote_room_url: quoteRoomUrl,
        quote_room_embed_url: quoteRoomEmbedUrl,
        booking_handoff_url: bookingHandoffUrl,
        currency: totals.currency,
        quote_total_cents: totals.quote_total_cents,
        monthly_recurring_cents: totals.monthly_recurring_cents,
        annual_recurring_cents: totals.annual_recurring_cents,
        one_time_cents: totals.one_time_cents,
        one_time_total_cents: totals.one_time_total_cents,
        initial_due_cents: totals.initial_due_cents,
        contract_term_months: totals.contract_term_months,
        total_contract_value_cents: totals.total_contract_value_cents,
        gtm_tier: qual.gtmTier,
        qualification_score: qual.score,
      },
      201,
    );
  });

  // =========================================================================
  // PHASE 2: DEEP ARCHWAY ESTATE MESH & SEMANTIC LAYER REVENUE ANALYTICS
  // =========================================================================

  app.post('/v1/estate/commerce/order', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot sync estate events');
    const parsed = estateCommerceOrderSyncSchema.parse(await c.req.json());
    const out = await phase2.syncCommerceOrder(actor, parsed);
    return c.json({ ok: true, ...out }, 201);
  });

  app.post('/v1/estate/subscriptions/renewal', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot sync estate events');
    const parsed = estateSubscriptionRenewalSchema.parse(await c.req.json());
    const out = await phase2.syncSubscriptionRenewal(actor, parsed);
    return c.json({ ok: true, ...out }, 201);
  });

  app.post('/v1/estate/helpdesk/ticket', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot sync estate events');
    const parsed = estateHelpdeskTicketSchema.parse(await c.req.json());
    const out = await phase2.syncHelpdeskTicket(actor, parsed);
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/analytics/revenue', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts access to org-wide revenue analytics',
      );
    }
    const analytics = await phase2.getRevenueAnalytics(actor);
    const filtered = filterAndMaskRevenueReport(analytics as unknown as Record<string, unknown>, policy);
    return c.json({ ok: true, ...filtered });
  });

  app.get('/v1/analytics/renewals', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts access to org-wide renewal analytics',
      );
    }
    const renewalsRaw = await loadOrgRenewalRadar(actor);
    const filtered = filterAndMaskRevenueReport(
      { renewals: renewalsRaw } as unknown as Record<string, unknown>,
      policy,
    ) as { renewals: unknown; redacted_fields?: string[] };
    return c.json({
      ok: true,
      renewals: filtered.renewals,
      ...(filtered.redacted_fields ? { redacted_fields: filtered.redacted_fields } : {}),
    });
  });

  // =========================================================================
  // WAVE Q: MIDDLE-OUT GTM CAPTURE ROUTER, 4-FIELD RETURN STROKE & BUCKET ROI
  // =========================================================================

  app.post('/v1/gtm/capture', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot capture GTM router leads');
    }
    const rawBody = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const parsed = gtmCaptureRequestSchema.parse(rawBody);
    if (!parsed.person && !parsed.company) {
      throw new CrmDomainError(422, 'INVALID_CAPTURE', 'GTM capture payload must include at least a person or company');
    }
    const submissionId =
      (parsed.submission_id?.trim() ? parsed.submission_id.trim() : undefined) ||
      c.req.header('idempotency-key')?.trim() ||
      undefined;

    const nowIso = new Date().toISOString();
    const scoringPolicy = await phase2.getGtmScoringPolicy(actor.orgId).catch(() => null);

    const incomingConsent: 'granted' | 'withdrawn' | undefined =
      parsed.person?.consent_state === 'withdrawn'
        ? 'withdrawn'
        : parsed.person?.consent_state === 'granted'
          ? 'granted'
          : undefined;

    const resolveStickyConsent = (
      storedConsent: unknown,
    ): 'granted' | 'withdrawn' | 'unknown' => {
      const existing =
        storedConsent === 'withdrawn' || storedConsent === 'granted' || storedConsent === 'unknown'
          ? storedConsent
          : 'unknown';
      if (existing === 'withdrawn' || incomingConsent === 'withdrawn') return 'withdrawn';
      if (incomingConsent === 'granted') return 'granted';
      return existing;
    };

    // Pre-check person-level submission idempotency before creating any company without a business domain,
    // so retries with consumer domains or missing domains never spawn duplicate company records.
    // Never short-circuit when the incoming payload withdraws consent on a non-withdrawn contact.
    if (submissionId && parsed.person?.email) {
      const preEmail = parsed.person.email.trim().toLowerCase();
      const preLookup = await cfg.repo
        .queryRecords(actor, 'person', {
          filter: { op: 'eq', field: 'primary_email_norm', value: preEmail },
          limit: 1,
        })
        .catch(() => ({ rows: [] as Record<string, unknown>[] }));
      const existingPrePerson = preLookup.rows[0];
      const existingPreCf = (existingPrePerson?.custom_fields as Record<string, unknown> | undefined) ?? {};
      let preDurablySuppressed = false;
      if (existingPrePerson) {
        const preEmails = [
          preEmail,
          ...extractPersonEmailIdentities(existingPrePerson).allEmails,
        ];
        preDurablySuppressed = await withOrgRead(cfg.repo.pool, actor.orgId, async (client) => {
          const supEmails = await findSuppressedEmailsTx(client, preEmails);
          if (supEmails.size > 0) return true;
          const supIds = await findSuppressedPersonIdsTx(client, [String(existingPrePerson.id)]);
          return supIds.has(String(existingPrePerson.id));
        });
      }
      const needsConsentWithdrawal =
        (incomingConsent === 'withdrawn' || preDurablySuppressed) &&
        existingPrePerson?.consent_state !== 'withdrawn';
      if (existingPrePerson && !needsConsentWithdrawal && findDuplicateCaptureSubmission(existingPreCf, submissionId)) {
        const lockedOrigin = normalizeOriginBucket(existingPreCf.origin_bucket, parsed.origin_bucket);
        const laneRaw = typeof existingPreCf.gtm_motion_lane === 'string' ? existingPreCf.gtm_motion_lane.toUpperCase() : 'LOW';
        const lane = laneRaw === 'HIGH' ? 'HIGH' : laneRaw === 'MID' ? 'MID' : 'LOW';
        const existingConsent = preDurablySuppressed
          ? 'withdrawn'
          : String(existingPrePerson.consent_state ?? 'unknown');
        return c.json(
          {
            ok: true,
            deduplicated: true,
            submission_id: submissionId,
            person: existingPrePerson,
            company: null,
            origin_bucket: lockedOrigin,
            origin_locked: true,
            origin_captured_at:
              typeof existingPreCf.origin_captured_at === 'string' ? existingPreCf.origin_captured_at : nowIso,
            capture_event_count:
              typeof existingPreCf.capture_event_count === 'number' ? existingPreCf.capture_event_count : 1,
            distinct_bucket_count:
              typeof existingPreCf.distinct_bucket_count === 'number' ? existingPreCf.distinct_bucket_count : 1,
            router: {
              motion_lane: lane,
              total_score: typeof existingPreCf.gtm_score === 'number' ? existingPreCf.gtm_score : 0,
              promoted: Boolean(existingPreCf.gtm_promoted),
            },
            consent_state: existingConsent,
            suppressed_contacts: existingConsent === 'withdrawn' ? 1 : 0,
            proposal_queued: false,
            notification_status: 'skipped',
          },
          200,
        );
      }
    }

    let companyRecord: Record<string, unknown> | null = null;
    let personRecord: Record<string, unknown> | null = null;
    let mergedOrigin!: ReturnType<typeof mergeImmutableOriginBucket>;
    let decision!: ReturnType<typeof computeGtmRouterDecision>;
    let deduplicated = false;

    const buildRoutedCustomFields = (
      existingCfRaw: Record<string, unknown> | undefined,
      context: {
        email?: string | null;
        title?: string | null;
        industry?: string | null;
        companyName?: string | null;
        firstName?: string | null;
        extraFields?: Record<string, unknown>;
      },
    ): Record<string, unknown> => {
      const existingCf = existingCfRaw ?? {};
      if (findDuplicateCaptureSubmission(existingCf, submissionId)) {
        deduplicated = true;
        return existingCf;
      }
      const priorScore = typeof existingCf.gtm_score === 'number' ? existingCf.gtm_score : null;
      const merged = mergeImmutableOriginBucket(existingCf, parsed.origin_bucket, {
        eventType: parsed.event_type,
        sourceUrl: parsed.source_url,
        submissionId,
        nowIso,
        extraFields: context.extraFields,
      });
      const routed = computeGtmRouterDecision({
        originBucket: merged.origin_bucket,
        latestBucket: parsed.origin_bucket,
        email: context.email ?? null,
        title: context.title ?? null,
        industry: context.industry ?? null,
        companyName: context.companyName ?? null,
        firstName: context.firstName ?? null,
        estimatedBudgetCents: parsed.estimated_budget_cents ?? null,
        capturedAt: nowIso,
        priorTouch: merged.prior_touch,
        previousMotionLane: merged.previous_motion_lane,
        priorScore,
        note: parsed.note ?? null,
        scoringRules: scoringPolicy,
      });
      const historyArr = Array.isArray(merged.custom_fields.capture_history)
        ? [...(merged.custom_fields.capture_history as Array<Record<string, unknown>>)]
        : [];
      if (historyArr.length > 0) {
        historyArr[historyArr.length - 1] = {
          ...historyArr[historyArr.length - 1],
          signal_score: routed.total_score,
        };
      }
      mergedOrigin = merged;
      decision = routed;
      return {
        ...merged.custom_fields,
        capture_history: historyArr,
        gtm_score: routed.total_score,
        gtm_fit_score: routed.fit_score,
        gtm_intent_score: routed.intent_score,
        gtm_motion_lane: routed.motion_lane,
        ...(routed.previous_motion_lane ? { gtm_previous_motion_lane: routed.previous_motion_lane } : {}),
        gtm_promoted: Boolean(existingCf.gtm_promoted) || routed.promoted,
        gtm_tier: routed.motion_lane === 'HIGH' ? 'tier_1' : routed.motion_lane === 'MID' ? 'tier_2' : 'tier_3',
      };
    };

    const upsertLockedWithRetry = async (
      objectSlug: 'company' | 'person',
      uniqueField: string,
      value: string,
      data: Record<string, unknown>,
      revise: (stored: Record<string, unknown>, patch: Record<string, unknown>) => Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const run = () => cfg.repo.upsertByUniqueField(actor, objectSlug, uniqueField, value, data, revise);
      const { record } = await run().catch((err: { code?: string }) => {
        if (err.code !== '23505') throw err;
        return run();
      });
      return record;
    };

    if (parsed.company) {
      const domain = parsed.company.domain
        ?.trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/^www\./, '')
        .split('/')[0];
      const companyExtraFields: Record<string, unknown> = {
        ...(parsed.company.linkedin_url ? { linkedin_url: parsed.company.linkedin_url } : {}),
        ...(parsed.heard_about_us?.trim() && !parsed.person ? { heard_about_us: parsed.heard_about_us.trim() } : {}),
        ...(parsed.source_url ? { source_url: parsed.source_url } : {}),
      };
      const buildCompanyCf = (existingCf: Record<string, unknown> | undefined) => {
        if (!parsed.person) {
          return buildRoutedCustomFields(existingCf, {
            industry: parsed.company!.industry ?? null,
            companyName: parsed.company!.name,
            extraFields: companyExtraFields,
          });
        }
        const safeExisting = existingCf ?? {};
        if (findDuplicateCaptureSubmission(safeExisting, submissionId)) {
          return safeExisting;
        }
        return mergeImmutableOriginBucket(safeExisting, parsed.origin_bucket, {
          eventType: parsed.event_type,
          sourceUrl: parsed.source_url,
          submissionId,
          nowIso,
          extraFields: companyExtraFields,
        }).custom_fields;
      };
      const companyFields: Record<string, unknown> = {
        name: parsed.company.name,
        ...(parsed.company.industry ? { industry: parsed.company.industry } : {}),
        custom_fields: buildCompanyCf(undefined),
      };
      if (domain && domain.includes('.') && !isConsumerEmailDomain(domain)) {
        companyRecord = await upsertLockedWithRetry(
          'company',
          'domain_norm',
          domain,
          { ...companyFields, domain },
          (stored, patch) => ({
            ...patch,
            custom_fields: buildCompanyCf(stored.custom_fields as Record<string, unknown> | undefined),
          }),
        );
      } else {
        companyRecord = await cfg.repo.createRecord(actor, 'company', companyFields);
      }
    }

    if (parsed.person) {
      const fullName = parsed.person.full_name?.trim() ?? '';
      const nameParts = fullName ? fullName.split(/\s+/) : [];
      const firstName = parsed.person.first_name?.trim() || nameParts[0] || 'Contact';
      const lastName = parsed.person.last_name?.trim() || nameParts.slice(1).join(' ') || '';
      const email = parsed.person.email?.trim().toLowerCase();
      const personExtraFields: Record<string, unknown> = {
        ...(parsed.person.linkedin_url ? { linkedin_url: parsed.person.linkedin_url } : {}),
        ...(parsed.heard_about_us?.trim() ? { heard_about_us: parsed.heard_about_us.trim() } : {}),
        ...(parsed.source_url ? { source_url: parsed.source_url } : {}),
      };
      const buildPersonCf = (stored: Record<string, unknown> | null) =>
        buildRoutedCustomFields((stored?.custom_fields as Record<string, unknown> | undefined) ?? undefined, {
          email:
            parsed.person?.email ??
            (stored?.primary_email_norm
              ? String(stored.primary_email_norm)
              : stored?.primary_email
                ? String(stored.primary_email)
                : null),
          title: parsed.person?.title ?? (stored?.title ? String(stored.title) : null),
          industry: parsed.company?.industry ?? (companyRecord?.industry ? String(companyRecord.industry) : null),
          companyName: parsed.company?.name ?? (companyRecord?.name ? String(companyRecord.name) : null),
          firstName: parsed.person?.first_name ?? (stored?.first_name ? String(stored.first_name) : firstName),
          extraFields: personExtraFields,
        });
      const baseFields: Record<string, unknown> = {
        first_name: firstName,
        last_name: lastName,
        ...(parsed.person.title ? { title: parsed.person.title } : {}),
        ...(companyRecord?.id ? { company_id: String(companyRecord.id) } : {}),
        ...(incomingConsent ? { consent_state: incomingConsent } : {}),
        custom_fields: buildPersonCf(null),
      };
      if (email) {
        personRecord = await upsertLockedWithRetry(
          'person',
          'primary_email_norm',
          email,
          { ...baseFields, primary_email: email },
          (stored, patch) => ({
            ...patch,
            consent_state: resolveStickyConsent(stored.consent_state),
            custom_fields: buildPersonCf(stored),
          }),
        );
      } else {
        personRecord = await cfg.repo.createRecord(actor, 'person', baseFields);
      }
    }

    const primaryRecord = personRecord ?? companyRecord;
    const primarySlug = personRecord ? 'person' : 'company';
    const primaryId = String(primaryRecord!.id);
    const captureCandidateEmails = [
      ...(parsed.person?.email ? [parsed.person.email] : []),
      ...(personRecord ? extractPersonEmailIdentities(personRecord).allEmails : []),
    ];
    let durablySuppressed = false;
    if (captureCandidateEmails.length > 0 || personRecord?.id) {
      durablySuppressed = await withOrgRead(cfg.repo.pool, actor.orgId, async (client) => {
        if (captureCandidateEmails.length > 0) {
          const sup = await findSuppressedEmailsTx(client, captureCandidateEmails);
          if (sup.size > 0) return true;
        }
        if (personRecord?.id) {
          const supIds = await findSuppressedPersonIdsTx(client, [String(personRecord.id)]);
          if (supIds.has(String(personRecord.id))) return true;
        }
        return false;
      });
    }
    const effectivePersonConsent = personRecord
      ? durablySuppressed
        ? 'withdrawn'
        : String(personRecord.consent_state ?? 'unknown')
      : durablySuppressed
        ? 'withdrawn'
        : null;
    const isConsentWithdrawn = effectivePersonConsent === 'withdrawn' || durablySuppressed;
    const suppressedContacts = isConsentWithdrawn ? 1 : 0;

    if (deduplicated) {
      const existingCf = (primaryRecord!.custom_fields as Record<string, unknown> | undefined) ?? {};
      const lockedOrigin = normalizeOriginBucket(existingCf.origin_bucket, parsed.origin_bucket);
      const laneRaw = typeof existingCf.gtm_motion_lane === 'string' ? existingCf.gtm_motion_lane.toUpperCase() : 'LOW';
      const lane = laneRaw === 'HIGH' ? 'HIGH' : laneRaw === 'MID' ? 'MID' : 'LOW';
      return c.json(
        {
          ok: true,
          deduplicated: true,
          submission_id: submissionId ?? null,
          person: personRecord,
          company: companyRecord,
          origin_bucket: lockedOrigin,
          origin_locked: true,
          origin_captured_at:
            typeof existingCf.origin_captured_at === 'string' ? existingCf.origin_captured_at : nowIso,
          capture_event_count:
            typeof existingCf.capture_event_count === 'number' ? existingCf.capture_event_count : 1,
          distinct_bucket_count:
            typeof existingCf.distinct_bucket_count === 'number' ? existingCf.distinct_bucket_count : 1,
          router: {
            motion_lane: lane,
            total_score: typeof existingCf.gtm_score === 'number' ? existingCf.gtm_score : 0,
            promoted: Boolean(existingCf.gtm_promoted),
          },
          consent_state: effectivePersonConsent,
          suppressed_contacts: suppressedContacts,
          proposal_queued: false,
          notification_status: 'skipped',
        },
        200,
      );
    }

    await cfg.repo
      .createActivity(actor, {
        object_slug: primarySlug,
        record_id: primaryId,
        kind: 'note',
        summary: `GTM Router (${decision.motion_lane} lane · ${decision.total_score}/100 · origin=${mergedOrigin.origin_bucket}${decision.promoted ? ' · PROMOTED' : ''}${isConsentWithdrawn ? ' · OPT-OUT SUPPRESSED' : ''})`,
        body_text: [
          `Latest capture bucket: ${parsed.origin_bucket} (${parsed.event_type})`,
          `Immutable origin bucket: ${mergedOrigin.origin_bucket}`,
          `Signals: ${decision.reasons.join(' · ')}`,
          ...(isConsentWithdrawn ? ['Consent state: withdrawn (outbound outreach and auto-enrichment suppressed)'] : []),
          ...(parsed.note?.trim() ? [`Note: ${parsed.note.trim()}`] : []),
          ...(parsed.source_url ? [`Source: ${parsed.source_url}`] : []),
        ].join('\n'),
      })
      .catch(() => null);

    let proposalQueued = false;
    if (decision.motion_lane === 'HIGH' && !isConsentWithdrawn) {
      const existingPending = await wave6.listAgentProposals(actor, { status: 'pending', limit: 50 }).catch(() => []);
      const alreadyPending = existingPending.some(
        (p) => String(p.record_id) === primaryId && String(p.intent) === 'gtm_router_high_lane',
      );
      if (!alreadyPending) {
        const createdProposal = await wave6
          .createAgentProposal(actor, {
            kind: 'reply_response',
            intent: 'gtm_router_high_lane',
            confidenceBps: Math.min(9600, Math.max(7200, decision.total_score * 96)),
            risk: 'low',
            status: 'pending',
            objectSlug: primarySlug,
            recordId: primaryId,
            personId: personRecord?.id ? String(personRecord.id) : undefined,
            headline: decision.promoted
              ? `Promoted to HIGH lane (${decision.total_score}/100): ${parsed.company?.name ?? parsed.person?.full_name ?? parsed.person?.email ?? 'Lead'}`
              : `HIGH lane manual touch (${decision.total_score}/100): ${parsed.company?.name ?? parsed.person?.full_name ?? parsed.person?.email ?? 'Lead'}`,
            rationale: `${decision.reasons.join(' · ')}. Origin bucket locked as ${mergedOrigin.origin_bucket}.`,
            draftReplySubject: decision.draft_subject,
            draftReplyText: decision.draft_reply_text,
            payload: {
              origin_bucket: mergedOrigin.origin_bucket,
              latest_bucket: parsed.origin_bucket,
              motion_lane: decision.motion_lane,
              promoted: decision.promoted,
              score: decision.total_score,
            },
          })
          .catch(() => null);
        proposalQueued = Boolean(createdProposal);
      }

      let notificationStatus: 'dispatched' | 'skipped' | 'failed' = 'skipped';
      if (scoringPolicy?.speed_to_lead_webhooks !== false) {
        notificationStatus = await notifyLead(events, actor.orgId, 'crm_lead_scored_v1', {
          simulated: false,
          origin_bucket: mergedOrigin.origin_bucket,
          latest_bucket: parsed.origin_bucket,
          motion_lane: decision.motion_lane,
          promoted: decision.promoted,
          score: decision.total_score,
          person_id: personRecord?.id ?? null,
          company_id: companyRecord?.id ?? null,
          message: decision.slack_alert_text,
          occurred_at: nowIso,
        });
      }

      return c.json(
        {
          ok: true,
          deduplicated: false,
          submission_id: submissionId ?? null,
          person: personRecord,
          company: companyRecord,
          origin_bucket: mergedOrigin.origin_bucket,
          origin_locked: mergedOrigin.origin_locked,
          origin_captured_at: mergedOrigin.origin_captured_at,
          capture_event_count: mergedOrigin.capture_event_count,
          distinct_bucket_count: mergedOrigin.distinct_bucket_count,
          router: decision,
          consent_state: effectivePersonConsent,
          suppressed_contacts: suppressedContacts,
          proposal_queued: proposalQueued,
          notification_status: notificationStatus,
        },
        201,
      );
    }

    return c.json(
      {
        ok: true,
        deduplicated: false,
        submission_id: submissionId ?? null,
        person: personRecord,
        company: companyRecord,
        origin_bucket: mergedOrigin.origin_bucket,
        origin_locked: mergedOrigin.origin_locked,
        origin_captured_at: mergedOrigin.origin_captured_at,
        capture_event_count: mergedOrigin.capture_event_count,
        distinct_bucket_count: mergedOrigin.distinct_bucket_count,
        router: decision,
        consent_state: effectivePersonConsent,
        suppressed_contacts: suppressedContacts,
        proposal_queued: proposalQueued,
        notification_status: 'skipped',
      },
      201,
    );
  });

  app.post('/v1/deals/:id/outcome', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot record deal outcomes');
    }
    const dealId = c.req.param('id');
    const parsed = dealOutcomeReturnStrokeSchema.parse(await c.req.json().catch(() => ({})));
    const { record: existingDeal } = await cfg.repo.getRecord(actor, 'deal', dealId);

    const linkedPerson = existingDeal.primary_person_id
      ? await cfg.repo.getRecord(actor, 'person', String(existingDeal.primary_person_id)).catch(() => null)
      : null;
    const linkedCompany = existingDeal.company_id
      ? await cfg.repo.getRecord(actor, 'company', String(existingDeal.company_id)).catch(() => null)
      : null;

    const dealCf = (existingDeal.custom_fields as Record<string, unknown> | undefined) ?? {};
    const personCf = (linkedPerson?.record?.custom_fields as Record<string, unknown> | undefined) ?? {};
    const companyCf = (linkedCompany?.record?.custom_fields as Record<string, unknown> | undefined) ?? {};

    const lockedOriginRaw =
      (typeof dealCf.origin_bucket === 'string' && dealCf.origin_bucket) ||
      (typeof personCf.origin_bucket === 'string' && personCf.origin_bucket) ||
      (typeof companyCf.origin_bucket === 'string' && companyCf.origin_bucket) ||
      null;
    const resolvedOrigin = lockedOriginRaw
      ? normalizeOriginBucket(lockedOriginRaw)
      : normalizeOriginBucket(parsed.origin_bucket, 'other');

    const firstSeenIso =
      (typeof personCf.first_seen_at === 'string' && personCf.first_seen_at) ||
      (typeof companyCf.first_seen_at === 'string' && companyCf.first_seen_at) ||
      (typeof dealCf.first_seen_at === 'string' && dealCf.first_seen_at) ||
      (linkedPerson?.record?.created_at ? String(linkedPerson.record.created_at) : null) ||
      (existingDeal.created_at ? String(existingDeal.created_at) : null);

    const closedAtIso = parsed.closed_at?.trim() || new Date().toISOString();
    const timeInMotionDays =
      typeof parsed.time_in_motion_days === 'number'
        ? parsed.time_in_motion_days
        : computeTimeInMotionDays(firstSeenIso, closedAtIso);

    const reasonForLoss = parsed.reason_for_loss?.trim() || null;
    const winReason = parsed.win_reason?.trim() || null;
    const competitor = parsed.competitor?.trim() || null;

    const updatedDeal = await updateRecordLocked(actor, 'deal', dealId, (storedDeal) => {
      const outcome = forecastOutcome({
        status: String(storedDeal.status),
        forecast_category: String(storedDeal.forecast_category),
      });
      if (outcome !== parsed.deal_outcome) {
        throw new CrmDomainError(409, 'DEAL_OUTCOME_MISMATCH',
          `Move the deal to a ${parsed.deal_outcome} stage before recording this outcome.`);
      }
      const currentDealCf = (storedDeal.custom_fields as Record<string, unknown> | undefined) ?? {};
      const lockedDealOrigin =
        typeof currentDealCf.origin_bucket === 'string' && currentDealCf.origin_bucket.trim()
          ? normalizeOriginBucket(currentDealCf.origin_bucket)
          : resolvedOrigin;
      return {
        custom_fields: {
          ...currentDealCf,
          origin_bucket: lockedDealOrigin,
          origin_captured_at:
            (typeof currentDealCf.origin_captured_at === 'string' && currentDealCf.origin_captured_at) ||
            (typeof personCf.origin_captured_at === 'string' && personCf.origin_captured_at) ||
            firstSeenIso ||
            closedAtIso,
          deal_outcome: parsed.deal_outcome,
          ...(reasonForLoss ? { reason_for_loss: reasonForLoss } : {}),
          ...(winReason ? { win_reason: winReason } : {}),
          ...(competitor ? { competitor } : {}),
          time_in_motion_days: timeInMotionDays,
          outcome_recorded_at: closedAtIso,
          outcome_recorded_by: actor.actorId,
        },
      };
    });

    // Lock origin onto primary person if not yet locked so attribution stays consistent
    if (linkedPerson?.record?.id && !personCf.origin_bucket && resolvedOrigin !== 'other') {
      await updateRecordLocked(actor, 'person', String(linkedPerson.record.id), (storedPerson) => {
        const currentPersonCf = (storedPerson.custom_fields as Record<string, unknown> | undefined) ?? {};
        const mergedPerson = mergeImmutableOriginBucket(currentPersonCf, resolvedOrigin, {
          eventType: `deal_${parsed.deal_outcome}`,
          nowIso: closedAtIso,
        });
        return { custom_fields: mergedPerson.custom_fields };
      }).catch(() => null);
    }

    const summaryText =
      parsed.deal_outcome === 'lost'
        ? `Closed-Lost Return Stroke (${resolvedOrigin}, ${timeInMotionDays}d in motion): ${reasonForLoss ?? 'No buyer reason entered'}${competitor ? ` (vs. ${competitor})` : ''}`
        : `Closed-Won Return Stroke (${resolvedOrigin}, ${timeInMotionDays}d in motion): ${winReason ?? 'Deal won'}${competitor ? ` (beat ${competitor})` : ''}`;

    await workspace
      .createAccountMemory(actor, {
        object_slug: 'deal',
        record_id: dealId,
        category: parsed.deal_outcome === 'lost' ? 'objection' : 'commitment',
        summary: summaryText.slice(0, 500),
        details: {
          source: 'gtm_return_stroke',
          deal_outcome: parsed.deal_outcome,
          reason_for_loss: reasonForLoss,
          win_reason: winReason,
          origin_bucket: resolvedOrigin,
          competitor,
          time_in_motion_days: timeInMotionDays,
          recorded_at: closedAtIso,
        },
        confidence_bps: 9800,
      })
      .catch(() => null);

    return c.json({
      ok: true,
      deal_id: dealId,
      return_stroke: {
        deal_outcome: parsed.deal_outcome,
        reason_for_loss: reasonForLoss,
        win_reason: winReason,
        origin_bucket: resolvedOrigin,
        origin_locked: Boolean(lockedOriginRaw),
        competitor,
        time_in_motion_days: timeInMotionDays,
        recorded_at: closedAtIso,
      },
      deal: updatedDeal,
    });
  });

  app.get('/v1/analytics/origin-buckets', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts access to org-wide GTM origin-bucket analytics',
      );
    }
    const source = await phase2.getGtmOriginBucketSourceData(actor);
    const report = computeOriginBucketAnalytics(source);
    return c.json({
      ok: true,
      origin_buckets: report,
      catalog: GTM_ORIGIN_BUCKET_CATALOG,
    });
  });

  app.get('/v1/analytics/revival-radar', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts access to org-wide closed-lost revival radar',
      );
    }
    const source = await phase2.getGtmOriginBucketSourceData(actor);
    const revivalRadar = computeClosedLostRevivalRadar(source);
    return c.json({ ok: true, revival_radar: revivalRadar });
  });

  app.post('/v1/revivals/queue-proposals', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot queue revival check-in proposals');
    }
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts queuing org-wide revival proposals',
      );
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      max_count?: number;
      max_days?: number;
      deal_ids?: string[];
    };
    const maxCount = Math.max(1, Math.min(10, Number(body.max_count ?? 5) || 5));
    const maxDays = Math.max(0, Math.min(365, Number(body.max_days ?? 60) || 60));
    const explicitDealIds = Array.isArray(body.deal_ids)
      ? new Set(body.deal_ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))
      : null;

    const [source, existingPending] = await Promise.all([
      phase2.getGtmOriginBucketSourceData(actor),
      wave6.listAgentProposals(actor, { status: 'pending', limit: 100 }).catch(() => []),
    ]);
    const radar = computeClosedLostRevivalRadar(source);
    const queuedKeys = new Set(
      existingPending
        .filter((p) => String(p.intent) === 'closed_lost_revival_checkin')
        .map((p) => `${String(p.object_slug)}:${String(p.record_id)}`),
    );

    const eligible = radar.items
      .filter((item) =>
        explicitDealIds ? explicitDealIds.has(item.deal_id) : item.days_until_revival <= maxDays,
      )
      .slice(0, maxCount);

    let queued = 0;
    let skipped = 0;
    for (const item of eligible) {
      const key = `deal:${item.deal_id}`;
      if (queuedKeys.has(key)) {
        skipped += 1;
        continue;
      }
      const draft = buildRevivalCheckinProposal(item);
      const created = await wave6
        .createAgentProposal(actor, {
          kind: 'reply_response',
          intent: 'closed_lost_revival_checkin',
          confidenceBps: item.timing_confidence === 'high' ? 9200 : 8400,
          risk: 'low',
          status: 'pending',
          objectSlug: 'deal',
          recordId: item.deal_id,
          dealId: item.deal_id,
          personId: item.primary_person_id ?? undefined,
          headline: draft.headline,
          rationale: draft.rationale,
          draftReplySubject: draft.draftSubject,
          draftReplyText: draft.draftReplyText,
          payload: {
            company_id: item.company_id,
            company_name: item.company_name,
            origin_bucket: item.origin_bucket,
            timing_cue: item.timing_cue,
            revival_date: item.revival_date,
            target_event_date: item.target_event_date,
            competitor: item.competitor,
          },
        })
        .catch(() => null);
      if (created) {
        queuedKeys.add(key);
        queued += 1;
      }
    }

    return c.json({ ok: true, queued, skipped, eligible_count: eligible.length });
  });

  app.post('/v1/reports/evidence-drop', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts generating org-wide evidence drops',
      );
    }
    const body = (await c.req.json().catch(() => ({}))) as { quarter?: string };
    const quarter =
      typeof body.quarter === 'string' && /^\d{4}-Q[1-4]$/.test(body.quarter.trim())
        ? body.quarter.trim()
        : currentFiscalQuarter();
    const [originSource, revRaw] = await Promise.all([
      phase2.getGtmOriginBucketSourceData(actor),
      phase2.getRevenueAnalytics(actor).catch(() => null),
    ]);
    const originBuckets = computeOriginBucketAnalytics(originSource);
    const revivalRadar = computeClosedLostRevivalRadar(originSource);
    const revFiltered = revRaw
      ? filterAndMaskRevenueReport(revRaw as unknown as Record<string, unknown>, policy)
      : null;
    const evidenceDrop = buildZeroPiiEvidenceDrop({
      quarter,
      originBuckets,
      revivalRadar,
      measures: ((revFiltered as Record<string, unknown> | null)?.measures as Record<string, unknown> | null) ?? null,
    });
    return c.json({ ok: true, evidence_drop: evidenceDrop });
  });

  // =========================================================================
  // WAVE S: LIVING ACCOUNT GTM JOURNEY BRIEF & MANUAL MOTION-LANE PROMOTION
  // =========================================================================

  const loadJourneyRecords = async (actor: ActorContext, policy: EffectiveRolePolicy, slug: string, id: string) => {
    const read = async (object: string, recordId: string) => {
      assertObjectAccess(policy, object, 'read');
      const { record } = await cfg.repo.getRecord(actor, object, recordId);
      if (!matchesRowScope(record, policy, object, actor.actorId, actor.teamIds)) {
        throw new CrmDomainError(403, 'RBAC_ROW_FORBIDDEN', `Role policy restricts access to '${object}' record '${recordId}'`);
      }
      return record;
    };
    const raw = await read(slug, id);
    const record = applyReadFieldMask(raw, policy, slug);
    const [relatedCompany, relatedPerson] = await Promise.all([
      slug !== 'company' && record.company_id ? read('company', String(record.company_id)) : null,
      slug === 'deal' && record.primary_person_id ? read('person', String(record.primary_person_id)) : null,
    ]);
    return {
      record,
      originalFields: raw.custom_fields,
      relatedCompany: relatedCompany && applyReadFieldMask(relatedCompany, policy, 'company'),
      relatedPerson: relatedPerson && applyReadFieldMask(relatedPerson, policy, 'person'),
    };
  };

  app.get('/v1/records/:slug/:id/gtm-journey', async (c) => {
    const actor = c.get('actor');
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    if (slug !== 'person' && slug !== 'company' && slug !== 'deal') {
      throw new CrmDomainError(422, 'INVALID_OBJECT', 'GTM journey is supported for person, company, and deal records');
    }
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, slug, 'read');
    const [{ record, relatedCompany, relatedPerson }, memories] = await Promise.all([
      loadJourneyRecords(actor, policy, slug, id),
      workspace.listAccountMemories(actor, { objectSlug: slug, recordId: id }).catch(() => []),
    ]);
    const extraMemories = relatedCompany?.id
      ? await workspace.listAccountMemories(actor, { objectSlug: 'company', recordId: String(relatedCompany.id) }).catch(() => [])
      : [];

    const journey = buildAccountGtmJourney({
      objectSlug: slug,
      record,
      relatedCompany,
      relatedPerson,
      memories: [...memories, ...extraMemories],
    });
    return c.json({ ok: true, journey });
  });

  app.post('/v1/records/:slug/:id/promote-lane', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot promote motion lanes');
    }
    const slug = c.req.param('slug');
    const id = c.req.param('id');
    if (slug !== 'person' && slug !== 'company' && slug !== 'deal') {
      throw new CrmDomainError(422, 'INVALID_OBJECT', 'Motion-lane promotion is supported for person, company, and deal records');
    }
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, slug, 'update');
    const assertVisibleOrigin = (object: string) => {
      const hidden = getObjectRule(policy, object).hidden_fields;
      if (['custom_fields', 'origin_bucket', 'origin_captured_at', 'first_seen_at'].some((field) => hidden.includes(field))) {
        throw new RbacDeniedError('RBAC_FIELD_FORBIDDEN', 'Promotion requires access to first-touch attribution.');
      }
    };
    assertVisibleOrigin(slug);
    const body = (await c.req.json().catch(() => ({}))) as {
      target_lane?: string;
      reason?: string;
      queue_today_draft?: boolean;
    };
    const targetRaw = String(body.target_lane ?? 'HIGH').trim().toUpperCase();
    const targetLane: 'HIGH' | 'MID' | 'LOW' =
      targetRaw === 'MID' ? 'MID' : targetRaw === 'LOW' ? 'LOW' : 'HIGH';
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 500) : null;
    const nowIso = new Date().toISOString();

    const { originalFields, ...sources } = await loadJourneyRecords(actor, policy, slug, id);
    const existing = sources.record;
    if (!hasGtmOrigin(existing.custom_fields)) {
      if (sources.relatedPerson) assertVisibleOrigin('person');
      if (sources.relatedCompany && !hasGtmOrigin(sources.relatedPerson?.custom_fields)) assertVisibleOrigin('company');
    }
    const journey = buildAccountGtmJourney({ objectSlug: slug, ...sources });
    const stored = originalFields && typeof originalFields === 'object' && !Array.isArray(originalFields)
      ? originalFields as Record<string, unknown>
      : {};
    const prevLane = journey.motion_lane;
    const rank = { LOW: 1, MID: 2, HIGH: 3 } as const;
    const promoted = rank[targetLane] > rank[prevLane];

    const merged = mergeImmutableOriginBucket(stored, journey.origin_bucket ?? 'other', {
      eventType: `manual_lane_${targetLane.toLowerCase()}`,
      signalScore: targetLane === 'HIGH' ? 90 : targetLane === 'MID' ? 65 : 30,
      nowIso,
      extraFields: {
        gtm_motion_lane: targetLane,
        gtm_previous_motion_lane: prevLane,
        gtm_promoted: Boolean(stored.gtm_promoted) || promoted,
        gtm_tier: targetLane === 'HIGH' ? 'tier_1' : targetLane === 'MID' ? 'tier_2' : 'tier_3',
        gtm_score: Math.max(Number(stored.gtm_score ?? 0) || 0, targetLane === 'HIGH' ? 90 : targetLane === 'MID' ? 65 : 30),
      },
    });

    // Keep an undated first touch undated when the capture helper timestamps the promotion.
    if (journey.origin_bucket) {
      merged.custom_fields.origin_captured_at = journey.origin_captured_at;
      merged.custom_fields.first_seen_at = journey.first_seen_at;
    }
    const changes = Object.entries(merged.custom_fields).filter(([key, value]) => value !== stored[key]);
    assertFieldWriteAllowed({ custom_fields: Object.fromEntries(changes) }, policy, slug);
    const updated = await cfg.repo.updateRecord(actor, slug, id, {
      custom_fields: merged.custom_fields,
    });

    await cfg.repo
      .createActivity(actor, {
        object_slug: slug,
        record_id: id,
        kind: 'note',
        summary: `GTM motion lane set to ${targetLane} (from ${prevLane})${reason ? `: ${reason}` : ''}`,
      })
      .catch(() => null);

    let proposalQueued = false;
    if (targetLane === 'HIGH' && body.queue_today_draft !== false) {
      const label =
        String(
          existing.name ??
            existing.title ??
            ([existing.first_name, existing.last_name].filter(Boolean).join(' ') || existing.primary_email || id),
        );
      const created = await wave6
        .createAgentProposal(actor, {
          kind: 'reply_response',
          intent: 'manual_high_lane_promotion',
          confidenceBps: 9200,
          risk: 'low',
          status: 'pending',
          objectSlug: slug,
          recordId: id,
          ...(slug === 'deal' ? { dealId: id } : {}),
          ...(slug === 'person' ? { personId: id } : {}),
          headline: `HIGH lane manual touch: ${label}`,
          rationale: reason ?? `Manually promoted from ${prevLane} to HIGH lane on Record 360.`,
          draftReplySubject: `Quick follow-up — ${label}`,
          draftReplyText: `Hi there,\n\nWanted to reach out directly with a quick note tailored to ${label}. Happy to share concrete next steps or jump on a 15-minute live walkthrough whenever timing works.\n\nBest,\nYour Archway Team`,
          payload: { previous_lane: prevLane, motion_lane: targetLane, origin_bucket: merged.origin_bucket },
        })
        .catch(() => null);
      proposalQueued = Boolean(created);
    }

    return c.json({
      ok: true,
      object_slug: slug,
      record_id: id,
      previous_lane: prevLane,
      motion_lane: targetLane,
      promoted,
      origin_bucket: merged.origin_bucket,
      proposal_queued: proposalQueued,
      record: applyReadFieldMask(updated, policy, slug),
    });
  });

  // =========================================================================
  // WAVE T: GTM KNOWLEDGE DREAMING, BUYING COMMITTEE THREADING & SIMULATOR
  // =========================================================================

  app.get('/v1/analytics/threading-gaps', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts access to org-wide buying committee threading analytics',
      );
    }
    const minParam = Number(c.req.query('min_amount_cents'));
    const minAmountCents = Number.isFinite(minParam) && minParam >= 0 ? minParam : 2_500_000;
    const rows = await phase2.getDealThreadingSourceData(actor);
    const threadingGaps = computeBuyingCommitteeThreadingGaps(rows, { minAmountCents });
    return c.json({ ok: true, threading_gaps: threadingGaps });
  });

  app.post('/v1/analytics/threading-gaps/queue-proposals', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot queue multi-threading proposals');
    }
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts queuing org-wide multi-threading proposals',
      );
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      deal_ids?: string[];
      max_count?: number;
      min_amount_cents?: number;
    };
    const maxCount = Math.max(1, Math.min(10, Number(body.max_count ?? 5) || 5));
    const minAmountCents =
      typeof body.min_amount_cents === 'number' && Number.isFinite(body.min_amount_cents) && body.min_amount_cents >= 0
        ? body.min_amount_cents
        : 2_500_000;
    const explicitDealIds = Array.isArray(body.deal_ids)
      ? new Set(body.deal_ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))
      : null;

    const [rows, existingPending] = await Promise.all([
      phase2.getDealThreadingSourceData(actor),
      wave6.listAgentProposals(actor, { status: 'pending', limit: 100 }).catch(() => []),
    ]);
    const report = computeBuyingCommitteeThreadingGaps(rows, { minAmountCents });
    const queuedKeys = new Set(
      existingPending
        .filter((p) => String(p.intent) === 'buying_committee_multithread')
        .map((p) => `${String(p.object_slug)}:${String(p.record_id)}`),
    );

    const eligible = report.gaps
      .filter((g) => (explicitDealIds ? explicitDealIds.has(g.deal_id) : true))
      .slice(0, maxCount);

    let queued = 0;
    let skipped = 0;
    for (const gap of eligible) {
      const key = `deal:${gap.deal_id}`;
      if (queuedKeys.has(key)) {
        skipped += 1;
        continue;
      }
      const draft = buildMultiThreadProposal(gap);
      const created = await wave6
        .createAgentProposal(actor, {
          kind: 'reply_response',
          intent: 'buying_committee_multithread',
          confidenceBps: gap.severity === 'high' ? 9300 : 8600,
          risk: 'low',
          status: 'pending',
          objectSlug: 'deal',
          recordId: gap.deal_id,
          dealId: gap.deal_id,
          personId: gap.primary_person_id ?? undefined,
          headline: draft.headline,
          rationale: draft.rationale,
          draftReplySubject: draft.draftSubject,
          draftReplyText: draft.draftReplyText,
          payload: {
            company_id: gap.company_id,
            company_name: gap.company_name,
            stakeholder_count: gap.stakeholder_count,
            missing_roles: gap.missing_roles,
            gap_codes: gap.gap_codes,
            severity: gap.severity,
          },
        })
        .catch(() => null);
      if (created) {
        queuedKeys.add(key);
        queued += 1;
      }
    }

    return c.json({ ok: true, queued, skipped, eligible_count: eligible.length });
  });

  app.post('/v1/gtm/dream', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts running org-wide GTM Knowledge Dreaming synthesis',
      );
    }
    const body = (await c.req.json().catch(() => ({}))) as { apply?: boolean };
    const shouldApply = body.apply === true;
    if (shouldApply && actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot apply GTM Knowledge Dreaming updates');
    }

    const [originSource, threadingRows, existingFile] = await Promise.all([
      phase2.getGtmOriginBucketSourceData(actor),
      phase2.getDealThreadingSourceData(actor),
      v23.readFilesystemFile(actor, 'knowledge/workspace/gtm-learnings.md').catch(() => null),
    ]);

    const originBuckets = computeOriginBucketAnalytics(originSource);
    const revivalRadar = computeClosedLostRevivalRadar(originSource);
    const threadingGaps = computeBuyingCommitteeThreadingGaps(threadingRows);

    const proposal = synthesizeGtmDreamingProposal({
      originBuckets,
      revivalRadar,
      threadingGaps,
      existingMarkdown: existingFile?.content_markdown ?? null,
    });

    let savedFile: Record<string, unknown> | null = null;
    if (shouldApply) {
      savedFile = (await v23.putFilesystemFile(actor, {
        path: proposal.target_path,
        title: proposal.title,
        tldr: proposal.tldr,
        content_markdown: proposal.content_markdown,
        frontmatter: {
          source: 'gtm_dreaming_loop',
          generated_at: proposal.generated_at,
          lines_added: proposal.lines_added,
          lines_removed: proposal.lines_removed,
        },
      })) as unknown as Record<string, unknown>;
    }

    return c.json({
      ok: true,
      applied: shouldApply,
      file: savedFile,
      proposal,
    });
  });

  app.post('/v1/gtm/simulate-journey', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot run live buyer journey simulations');
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      email?: string;
      full_name?: string;
      company_name?: string;
      domain?: string;
      title?: string;
    };
    const nowIso = new Date().toISOString();
    const suffix = Date.now().toString(36).slice(-5);
    const companyName = body.company_name?.trim() || `Simulated Buyer Co (${suffix.toUpperCase()})`;
    const domain =
      body.domain
        ?.trim()
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/^www\./, '')
        .split('/')[0] || `sim-${suffix}.acme-demo.io`;
    const email = body.email?.trim().toLowerCase() || `jordan.${suffix}@${domain}`;
    const fullName = body.full_name?.trim() || 'Jordan Rivera';
    const [firstName, ...restName] = fullName.split(/\s+/);
    const lastName = restName.join(' ') || 'Rivera';
    const title = body.title?.trim() || 'VP of Revenue Operations';
    const scoringPolicy = await phase2.getGtmScoringPolicy(actor.orgId).catch(() => null);

    // Step 1: Initial social touch locks immutable origin_bucket as linkedin_post_engager in LOW/MID lane
    const compUpsert = await cfg.repo.upsertByUniqueField(actor, 'company', 'domain_norm', domain, {
      name: companyName,
      domain,
      industry: 'SaaS',
    });
    const companyId = String(compUpsert.record.id);
    const compCf0 = (compUpsert.record.custom_fields as Record<string, unknown> | undefined) ?? {};
    const compMerged1 = mergeImmutableOriginBucket(compCf0, 'linkedin_post_engager', {
      eventType: 'liked_founder_post',
      sourceUrl: 'https://www.linkedin.com/feed/update/simulated-gtm-test',
      nowIso,
    });
    await cfg.repo.updateRecord(actor, 'company', companyId, { custom_fields: compMerged1.custom_fields });

    const personUpsert = await cfg.repo.upsertByUniqueField(actor, 'person', 'primary_email_norm', email, {
      first_name: firstName || 'Jordan',
      last_name: lastName,
      primary_email: email,
      title,
      company_id: companyId,
    });
    const personId = String(personUpsert.record.id);
    const personCf0 = (personUpsert.record.custom_fields as Record<string, unknown> | undefined) ?? {};
    const step1Merged = mergeImmutableOriginBucket(personCf0, 'linkedin_post_engager', {
      eventType: 'liked_founder_post',
      sourceUrl: 'https://www.linkedin.com/feed/update/simulated-gtm-test',
      nowIso,
    });
    const step1Decision = computeGtmRouterDecision({
      originBucket: step1Merged.origin_bucket,
      latestBucket: 'linkedin_post_engager',
      email: 'sim-initial@gmail.com',
      title: 'Operations Coordinator',
      industry: 'SaaS',
      companyName,
      firstName: firstName || 'Jordan',
      estimatedBudgetCents: null,
      capturedAt: nowIso,
      priorTouch: null,
      previousMotionLane: null,
      priorScore: null,
      note: 'Simulated initial LinkedIn post engagement.',
      scoringRules: scoringPolicy,
    });

    // Step 2: Pricing & security intent burst triggers cross-bucket promotion to HIGH lane while keeping origin locked
    const step2Iso = new Date(Date.now() + 1000).toISOString();
    const step2Merged = mergeImmutableOriginBucket(step1Merged.custom_fields, 'pricing_estimator', {
      eventType: 'pricing_and_security_intent_burst',
      sourceUrl: 'https://www.archwayai.com/pricing',
      nowIso: step2Iso,
      extraFields: {
        source_url: 'https://www.archwayai.com/pricing',
        simulated_journey: true,
      },
    });
    const step2Decision = computeGtmRouterDecision({
      originBucket: step2Merged.origin_bucket,
      latestBucket: 'pricing_estimator',
      email,
      title,
      industry: 'SaaS',
      companyName,
      firstName: firstName || 'Jordan',
      estimatedBudgetCents: 7_500_000,
      capturedAt: step2Iso,
      priorTouch: step2Merged.prior_touch,
      previousMotionLane: step1Decision.motion_lane,
      priorScore: step1Decision.total_score,
      note: 'Visited /pricing + /security and completed interactive ROI estimate ($75k ARR).',
      scoringRules: scoringPolicy,
    });

    const historyArr = Array.isArray(step2Merged.custom_fields.capture_history)
      ? [...(step2Merged.custom_fields.capture_history as Array<Record<string, unknown>>)]
      : [];
    if (historyArr.length > 0) {
      historyArr[historyArr.length - 1] = {
        ...historyArr[historyArr.length - 1],
        signal_score: step2Decision.total_score,
      };
    }

    await cfg.repo.updateRecord(actor, 'person', personId, {
      custom_fields: {
        ...step2Merged.custom_fields,
        capture_history: historyArr,
        gtm_score: step2Decision.total_score,
        gtm_fit_score: step2Decision.fit_score,
        gtm_intent_score: step2Decision.intent_score,
        gtm_motion_lane: step2Decision.motion_lane,
        gtm_previous_motion_lane: step1Decision.motion_lane,
        gtm_promoted: true,
        gtm_tier: 'tier_1',
      },
    });

    await cfg.repo
      .createActivity(actor, {
        object_slug: 'person',
        record_id: personId,
        kind: 'note',
        summary: `Simulated Buyer Journey (${step1Decision.motion_lane} -> ${step2Decision.motion_lane} · ${step2Decision.total_score}/100)`,
        body_text: [
          `Step 1: LinkedIn Post Engager capture locked origin_bucket=${step1Merged.origin_bucket} (${step1Decision.motion_lane} lane).`,
          `Step 2: /pricing + /security intent burst promoted lane to ${step2Decision.motion_lane} (${step2Decision.total_score}/100).`,
          `Step 3: Queued Today approval draft and emitted speed-to-lead webhook event.`,
        ].join('\n'),
      })
      .catch(() => null);

    // Step 3: Queue human-approval draft on /today + emit the simulated score
    const createdProposal = await wave6
      .createAgentProposal(actor, {
        kind: 'reply_response',
        intent: 'gtm_router_high_lane',
        confidenceBps: Math.min(9600, Math.max(8200, step2Decision.total_score * 96)),
        risk: 'low',
        status: 'pending',
        objectSlug: 'person',
        recordId: personId,
        personId,
        headline: `Simulated HIGH lane promotion (${step2Decision.total_score}/100): ${companyName}`,
        rationale: `Origin locked as ${step2Merged.origin_bucket}. Promoted from ${step1Decision.motion_lane} to ${step2Decision.motion_lane} after /pricing + /security burst.`,
        draftReplySubject: step2Decision.draft_subject,
        draftReplyText: step2Decision.draft_reply_text,
        payload: {
          simulated: true,
          origin_bucket: step2Merged.origin_bucket,
          motion_lane: step2Decision.motion_lane,
          promoted: step2Decision.promoted,
          score: step2Decision.total_score,
        },
      })
      .catch(() => null);

    const notificationStatus = await notifyLead(events, actor.orgId, 'crm_lead_scored_v1', {
      simulated: true,
      origin_bucket: step2Merged.origin_bucket,
      latest_bucket: 'pricing_estimator',
      motion_lane: step2Decision.motion_lane,
      promoted: step2Decision.promoted,
      score: step2Decision.total_score,
      person_id: personUpsert.record.id ?? null,
      company_id: compUpsert.record.id ?? null,
      message: `Simulation — ${step2Decision.slack_alert_text}`,
      occurred_at: step2Iso,
    });

    return c.json(
      {
        ok: true,
        person_id: personId,
        company_id: companyId,
        email,
        company_name: companyName,
        origin_bucket: step2Merged.origin_bucket,
        origin_locked: true,
        initial_lane: step1Decision.motion_lane,
        motion_lane: step2Decision.motion_lane,
        promoted: step2Decision.promoted,
        score: step2Decision.total_score,
        proposal_queued: Boolean(createdProposal),
        notification_status: notificationStatus,
        webhook_emitted: notificationStatus === 'dispatched',
        record_url: `/records/person/${personId}`,
        steps: [
          {
            step: 1,
            title: 'Capture LinkedIn Post Engager',
            status: 'passed',
            detail: `Locked immutable origin_bucket=${step2Merged.origin_bucket} in ${step1Decision.motion_lane} lane (${step1Decision.total_score}/100).`,
          },
          {
            step: 2,
            title: 'Detect /pricing + /security intent burst',
            status: 'passed',
            detail: `Promoted ${companyName} from ${step1Decision.motion_lane} to ${step2Decision.motion_lane} lane (${step2Decision.total_score}/100) with origin preserved.`,
          },
          {
            step: 3,
            title: 'Queue Today draft and speed-to-lead alert',
            status: createdProposal && notificationStatus === 'dispatched' ? 'passed' : 'failed',
            detail: `${createdProposal ? 'Queued draft on /today' : 'Draft unavailable'}. Simulated crm_lead_scored_v1 notification ${notificationStatus}.`,
          },
        ],
      },
      201,
    );
  });

  app.post('/v1/renewals/queue-proposals', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot queue renewal check-in proposals');
    }
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts queuing org-wide renewal proposals',
      );
    }
    const body = (await c.req.json().catch(() => ({}))) as { max_count?: number; max_days?: number };
    const maxCount = Math.max(1, Math.min(10, Number(body.max_count ?? 5) || 5));
    const maxDays = Math.max(7, Math.min(90, Number(body.max_days ?? 60) || 60));

    const [radar, existingPending] = await Promise.all([
      loadOrgRenewalRadar(actor),
      wave6.listAgentProposals(actor, { status: 'pending', limit: 100 }).catch(() => []),
    ]);
    const queuedKeys = new Set(
      existingPending
        .filter((p) => String(p.intent) === 'renewal_expansion_checkin')
        .map((p) => `${String(p.object_slug)}:${String(p.record_id)}`),
    );

    const eligible = radar.upcoming_renewals
      .filter((item) => item.days_until_renewal <= maxDays)
      .slice(0, maxCount);

    let queued = 0;
    let skipped = 0;
    for (const item of eligible) {
      const objectSlug = item.deal_id ? 'deal' : 'company';
      const recordId = item.deal_id ?? item.company_id;
      if (!recordId) continue;
      const key = `${objectSlug}:${recordId}`;
      if (queuedKeys.has(key)) {
        skipped += 1;
        continue;
      }
      const draft = buildRenewalCheckinProposal(item);
      const created = await wave6
        .createAgentProposal(actor, {
          kind: 'reply_response',
          intent: 'renewal_expansion_checkin',
          confidenceBps: item.risk_level === 'high' ? 9100 : 8400,
          risk: 'low',
          status: 'pending',
          objectSlug,
          recordId,
          dealId: item.deal_id ?? undefined,
          personId: item.primary_person_id ?? undefined,
          headline: draft.headline,
          rationale: draft.rationale,
          draftReplySubject: draft.draftSubject,
          draftReplyText: draft.draftReplyText,
          payload: {
            company_id: item.company_id,
            company_name: item.company_name,
            renewal_date: item.renewal_date,
            days_until_renewal: item.days_until_renewal,
            arr_cents: item.arr_cents,
            currency: item.currency,
            risk_level: item.risk_level,
          },
        })
        .catch(() => null);
      if (created) {
        queuedKeys.add(key);
        queued += 1;
      }
    }

    return c.json({ ok: true, queued, skipped, eligible_count: eligible.length });
  });

  // =========================================================================
  // PHASE 3: DURABLE TEMPORAL WORKERS, ROTTING SWEEP, CADENCES & CHUNKED CSV
  // =========================================================================

  app.get('/v1/workers/specs', (c) => {
    return c.json({ ok: true, workflows: CRM_WORKFLOW_SPECS });
  });

  app.get('/v1/workers/status', async (c) => {
    const actor = c.get('actor');
    const out = await mcpRuntime.getWorkerStatus(actor);
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/workers/rotting-sweep', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot trigger sweeps');
    const body = (await c.req.json().catch(() => ({}))) as { now?: string };
    const out = await runRottingDealSweep(workerDeps, actor.orgId, {
      now: body.now ? new Date(body.now) : undefined,
    });
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/cadences', async (c) => {
    const actor = c.get('actor');
    const runs = await listCadenceRuns(workerDeps, actor.orgId);
    return c.json({ ok: true, runs, health: summarizeCadenceRunHealth(runs) });
  });

  const savedSteps = (steps: SequenceStep[], requiresApproval: boolean) => steps.map(step => ({
    delay_hours: step.delay_days * 24,
    subject: step.subject,
    body_text: step.body_template,
    ...(step.subject_b ? { subject_b: step.subject_b } : {}),
    ...(step.body_template_b ? { body_text_b: step.body_template_b } : {}),
    requires_approval: requiresApproval,
  }));

  const batchEnrollment = async (c: Context<{ Variables: ApiVariables }>, mode: 'preview' | 'review' | 'enroll') => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot enroll batch cadences');
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      sequence_slug?: string;
      template_id?: string;
      template_revision?: string;
      person_ids?: string[];
      mailbox_ids?: string[];
      max_batch_size?: number;
    };
    const sequenceSlug = typeof body.sequence_slug === 'string' ? body.sequence_slug.trim() : '';
    const personIds = Array.isArray(body.person_ids)
      ? Array.from(new Set(body.person_ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)))
      : [];
    if (!sequenceSlug) {
      throw new CrmDomainError(422, 'MISSING_SEQUENCE_SLUG', 'sequence_slug is required');
    }
    if (personIds.length === 0) {
      throw new CrmDomainError(422, 'MISSING_PEOPLE', 'At least one person_id is required');
    }

    const { tpl, plan, enrolled } = await v20.withSequenceEnrollment(
      actor, sequenceSlug, mode === 'preview' ? null : body, async (tpl, openRuns) => {
        const personRecords = await cfg.repo.getRecordsByIds(actor, 'person', personIds.slice(0, 100));
        const recordIds = personRecords.map(person => String(person.id));
        const mailboxes = await phase2.listMailboxes(actor);
        const existingRuns = await openRuns(recordIds);
        const eligibilityFlags = await phase2.getCommercialEligibilityFlags(actor, recordIds);
        const suppressedPersonIds = await findSuppressedPersonIds(cfg.repo.pool, actor.orgId, recordIds);

        const people = personRecords
          .filter((r): r is Record<string, unknown> => Boolean(r && r.id))
          .map((r) => {
            const pid = String(r.id);
            const flags = eligibilityFlags[pid];
            return {
              id: pid,
              primary_email_norm: typeof r.primary_email_norm === 'string' ? r.primary_email_norm : null,
              primary_email: typeof r.primary_email === 'string' ? r.primary_email : null,
              consent_state: suppressedPersonIds.has(pid)
                ? 'withdrawn'
                : typeof r.consent_state === 'string'
                  ? r.consent_state
                  : 'unknown',
              is_existing_customer: flags?.is_existing_customer ?? false,
              has_open_critical_support: flags?.has_open_critical_support ?? false,
            };
          });

        const plan = planMultiInboxBatchEnrollment({
          cadenceSlug: tpl.slug,
          mailboxes: mailboxes.map((m) => ({
            id: String(m.id),
            email_address: String(m.email_address ?? ''),
            provider: typeof m.provider === 'string' ? m.provider : 'gmail',
            status: typeof m.status === 'string' ? m.status : 'active',
            daily_send_cap: Number(m.daily_send_cap ?? 100),
            sent_today: Number(m.sent_today ?? 0),
          })),
          people,
          existingRuns,
          mailboxIds: Array.isArray(body.mailbox_ids) ? body.mailbox_ids : null,
          maxBatchSize: body.max_batch_size,
          outboundInterlocked: isAutomatedOutboundInterlocked(),
        });

        if (mode === 'preview') return { tpl, plan, enrolled: [] };

        const steps = savedSteps(tpl.steps_json, mode === 'review');

        const enrolled: Array<{ run_id: string; person_id: string; email: string; mailbox_id: string; mailbox_email: string }> = [];
        for (const assignment of plan.assignments) {
          const run = await enrollRepCadence(workerDeps, actor, {
            cadence_slug: tpl.slug,
            mailbox_id: assignment.mailbox_id,
            person_id: assignment.person_id,
            steps,
            ab_enabled: tpl.ab_enabled,
          });
          enrolled.push({
            run_id: String(run.id),
            person_id: assignment.person_id,
            email: assignment.email,
            mailbox_id: assignment.mailbox_id,
            mailbox_email: assignment.mailbox_email,
          });
        }

        return { tpl, plan, enrolled };
      },
    );
    if (mode === 'preview') {
      return c.json({
        ok: true, template_id: tpl.id, template_revision: tpl.template_revision, template_name: tpl.name,
        assigned: plan.assignments.map(row => row.person_id), skipped: plan.skipped,
      });
    }

    if (enrolled.length > 0) {
      await events.emit(actor.orgId, 'crm_cadence_updated', {
        cadence_slug: tpl.slug,
        action: 'batch_enrolled',
        enrolled_count: enrolled.length,
        mailbox_count: new Set(enrolled.map((e) => e.mailbox_id)).size,
        occurred_at: new Date().toISOString(),
      });
    }

    return c.json(
      {
        ok: true,
        cadence_slug: tpl.slug,
        enrolled_count: enrolled.length,
        skipped_count: plan.skipped.length,
        enrolled,
        skipped: plan.skipped,
        mailbox_summary: plan.mailbox_summary,
      },
      201,
    );
  };
  app.post('/v1/cadences/preview-batch', c => batchEnrollment(c, 'preview'));
  app.post('/v1/cadences/enroll-reviewed', c => batchEnrollment(c, 'review'));
  app.post('/v1/cadences/enroll-batch', c => batchEnrollment(c, 'enroll'));

  app.post('/v1/cadences/enroll', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot enroll cadences');
    const raw = (await c.req.json()) as Record<string, unknown>;
    const { sequence_slug, template_id, template_revision, steps: _steps, cadence_slug: _slug, ...recipient } = raw;
    if (typeof sequence_slug === 'string' && sequence_slug.trim()) {
      const run = await v20.withSequenceEnrollment(actor, sequence_slug.trim(), { template_id, template_revision }, async (tpl, openRuns) => {
        const input = enrollCadenceRequestSchema.omit({ cadence_slug: true, steps: true }).parse(recipient);
        const existing = await openRuns([input.person_id]);
        if (existing.some(row => row.legacy_alias_ambiguous)) {
          throw new CrmDomainError(409, 'CADENCE_LEGACY_ALIAS_AMBIGUOUS',
            'Multiple saved sequences match an open historical enrollment. Ask an administrator to reconcile it before retrying.');
        }
        if (existing.length) {
          throw new CrmDomainError(409, 'ALREADY_ENROLLED', 'This person is already in the sequence.');
        }
        return enrollRepCadence(workerDeps, actor, {
          ...input, cadence_slug: tpl.slug, steps: savedSteps(tpl.steps_json, false), ab_enabled: tpl.ab_enabled,
        });
      });
      return c.json({ ok: true, run }, 201);
    }
    const input = enrollCadenceRequestSchema.parse(raw);
    if (await v20.getSequenceTemplateBySlug(actor, input.cadence_slug)) {
      throw new CrmDomainError(409, 'CADENCE_SLUG_IN_USE', 'This identifier belongs to a saved sequence. Choose a different custom identifier.');
    }
    const run = await enrollRepCadence(workerDeps, actor, input);
    return c.json({ ok: true, run }, 201);
  });

  app.post('/v1/cadences/:id/advance', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot advance cadences');
    const warrantToken = c.req.header('x-archway-warrant') ?? undefined;
    let hasApprovalWarrant = false;
    const cadenceId = c.req.param('id');
    if (warrantToken && effectiveLedger) {
      const verified = await effectiveLedger.verifyWarrant(warrantToken, 'crm.send.cadence_email', {
        target: `cadence:${cadenceId}`,
        subject: actor.actorId,
        inputDigest: computeCanonicalInputDigest({ cadence_id: cadenceId }),
      });
      if (!verified.valid) throw new CrmDomainError(403, 'INVALID_WARRANT', verified.reason ?? 'Invalid warrant');
      hasApprovalWarrant = true;
    }
    const out = await advanceRepCadenceStep(workerDeps, actor, cadenceId, { hasApprovalWarrant });
    return c.json({
      ok: true,
      ...out,
      ...(out.proposalId ? { proposal_id: out.proposalId } : {}),
      ...(out.governanceUrl ? { governance_url: out.governanceUrl } : {}),
    });
  });

  app.post('/v1/cadences/:id/pause', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
    const out = await mcpRuntime.manageCadenceRun(actor, {
      cadence_run_id: c.req.param('id'),
      action: 'pause',
      reason: body.reason,
    });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/cadences/:id/resume', async (c) => {
    const actor = c.get('actor');
    const out = await mcpRuntime.manageCadenceRun(actor, {
      cadence_run_id: c.req.param('id'),
      action: 'resume',
    });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/cadences/:id/cancel', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
    const out = await mcpRuntime.manageCadenceRun(actor, {
      cadence_run_id: c.req.param('id'),
      action: 'cancel',
      reason: body.reason,
    });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/bulk/csv/chunked', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot import CSV');
    const parsed = chunkedCsvIngestRequestSchema.parse(await c.req.json());
    const idemCtx = c.get('restIdempotency');
    try {
      const out = await runChunkedCsvIngest(workerDeps, actor, {
        objectSlug: parsed.object_slug,
        uniqueField: parsed.unique_field,
        csvText: parsed.csv_text,
        chunkSize: parsed.chunk_size,
        chunkIndex: parsed.chunk_index,
        manifestId: parsed.manifest_id,
        fileSha256: parsed.file_sha256,
        resume: parsed.resume,
        mapping: parsed.mapping,
        restIdempotencyKey: idemCtx?.idempotencyKey ?? null,
      });
      return c.json({ ok: true, ...out }, 201);
    } catch (err) {
      if (err instanceof CsvMalformedError) {
        throw new CrmDomainError(422, 'MALFORMED_CSV', err.message, err.details);
      }
      throw err;
    }
  });

  app.get('/v1/bulk/csv/manifests', async (c) => {
    const actor = c.get('actor');
    const rawObjectSlug = c.req.query('object_slug')?.trim();
    const rawFileSha256 = c.req.query('file_sha256')?.trim();
    const rawUniqueField = c.req.query('unique_field')?.trim();
    const rawLimit = c.req.query('limit')?.trim();

    let objectSlug: string | undefined;
    if (rawObjectSlug) {
      const check = slugSchema.safeParse(rawObjectSlug);
      if (!check.success) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid object_slug '${rawObjectSlug}'`);
      }
      objectSlug = check.data;
    }

    let fileSha256: string | undefined;
    if (rawFileSha256) {
      if (!/^[0-9a-f]{64}$/i.test(rawFileSha256)) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'file_sha256 must be a 64-character lowercase hex SHA-256 digest');
      }
      fileSha256 = rawFileSha256.toLowerCase();
    }

    let uniqueField: string | undefined;
    if (rawUniqueField) {
      const check = fieldSlugSchema.safeParse(rawUniqueField);
      if (!check.success) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', `Invalid unique_field '${rawUniqueField}'`);
      }
      uniqueField = check.data;
    }

    let limit = 20;
    if (rawLimit) {
      if (!/^\d+$/.test(rawLimit)) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'limit must be an integer between 1 and 100');
      }
      const parsedLimit = Number(rawLimit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        throw new CrmDomainError(422, 'INVALID_REQUEST', 'limit must be an integer between 1 and 100');
      }
      limit = parsedLimit;
    }

    c.header('cache-control', 'no-store');
    const manifests =
      typeof cfg.repo.listIncompleteImportManifests === 'function'
        ? await cfg.repo.listIncompleteImportManifests(actor, {
            objectSlug,
            fileSha256,
            uniqueField,
            limit,
          })
        : [];
    return c.json({ ok: true, manifests });
  });

  // =========================================================================
  // PHASE 4: AI AGENTS (TRANSCRIPT/BRIEF/MAGIC), WATERFALL, IMPORTERS, QUOTAS
  // =========================================================================

  app.post('/v1/agents/transcript', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot ingest transcripts');
    const parsed = transcriptIngestRequestSchema.parse(await c.req.json());
    const out = await processTranscriptToCrm(workerDeps, actor, {
      objectSlug: parsed.object_slug,
      recordId: parsed.record_id,
      title: parsed.title,
      transcriptText: parsed.transcript_text,
      channel: parsed.channel,
    });
    return c.json({ ok: true, ...out }, 201);
  });

  app.get('/v1/agents/brief/:slug/:id', async (c) => {
    const actor = c.get('actor');
    const brief = await assembleMeetingBrief(workerDeps, actor, c.req.param('slug'), c.req.param('id'));
    return c.json({ ok: true, brief });
  });

  app.post('/v1/agents/magic-fields/:slug/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot run enrichment');
    const out = await evaluateAiMagicFields(workerDeps, actor, c.req.param('slug'), c.req.param('id'));
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/analytics/snapshots', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot capture snapshots');
    const body = (await c.req.json().catch(() => ({}))) as { snapshot_date?: string };
    const out = await phase4.capturePipelineSnapshot(actor, body.snapshot_date);
    return c.json({ ok: true, ...out }, 201);
  });

  const snapshotReportPolicy = async (actor: ActorContext) => {
    const policy = await v17.getEffectivePolicyForActor(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', 'Role policy restricts access to org-wide pipeline snapshots');
    }
    return policy;
  };

  app.post('/v1/analytics/pipeline-waterfall', async (c) => {
    const actor = c.get('actor');
    const policy = await snapshotReportPolicy(actor);
    const parsed = pipelineWaterfallRequestSchema.parse(await c.req.json());
    const startRows = await phase4.getPipelineSnapshotRows(actor.orgId, parsed.start_date);
    const endRows = await phase4.getPipelineSnapshotRows(actor.orgId, parsed.end_date);
    const waterfall = computePipelineWaterfall(
      parsed.start_date,
      parsed.end_date,
      startRows,
      endRows,
      parsed.pipeline_slug ?? null,
    );
    const filtered = filterAndMaskRevenueReport(waterfall as unknown as Record<string, unknown>, policy);
    return c.json({ ok: true, waterfall: filtered });
  });

  app.get('/v1/analytics/snapshots/export.ndjson', async (c) => {
    const actor = c.get('actor');
    const policy = await snapshotReportPolicy(actor);
    const rawLimit = c.req.query('limit');
    let limit = DEFAULT_SNAPSHOT_EXPORT_LIMIT;
    if (rawLimit !== undefined && rawLimit !== '') {
      if (!/^\d+$/.test(rawLimit)) {
        throw new CrmDomainError(
          422,
          'INVALID_REQUEST',
          `limit must be an integer between 1 and ${MAX_SNAPSHOT_EXPORT_LIMIT}`,
        );
      }
      const parsedLimit = Number(rawLimit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_SNAPSHOT_EXPORT_LIMIT) {
        throw new CrmDomainError(
          422,
          'INVALID_REQUEST',
          `limit must be an integer between 1 and ${MAX_SNAPSHOT_EXPORT_LIMIT}`,
        );
      }
      limit = parsedLimit;
    }
    const cursor = c.req.query('cursor') || undefined;
    const page = await phase4.listSnapshotExportPage(actor.orgId, { limit, cursor });
    const filtered = filterAndMaskRevenueReport({ rows: page.rows }, policy);
    const hideDealId = getObjectRule(policy, 'deal').hidden_fields.includes('id');
    const ndjson = filtered.rows.map((row) => {
      const visible = applyReadFieldMask(row, policy, 'deal');
      if (hideDealId) delete visible.deal_id;
      return JSON.stringify(visible);
    }).join('\n');
    const headers: Record<string, string> = {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'x-export-row-count': String(filtered.rows.length),
      'x-export-truncated': page.truncated ? 'true' : 'false',
      'x-export-limit-rows': String(page.limit),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    };
    if (page.truncated && page.nextCursor) {
      headers['x-export-next-cursor'] = page.nextCursor;
    }
    return new Response(ndjson, {
      status: 200,
      headers,
    });
  });

  app.post('/v1/import/migrate', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot run migrations');
    const parsed = migrationImportRequestSchema.parse(await c.req.json());
    const out = await phase4.executeIncumbentMigration(actor, {
      source: parsed.source,
      defaultPipelineSlug: parsed.default_pipeline_slug,
      companiesCsv: parsed.companies_csv,
      peopleCsv: parsed.people_csv,
      dealsCsv: parsed.deals_csv,
      dryRun: parsed.dry_run,
      numberFormat: parsed.number_format,
      dateFormat: parsed.date_format,
      confirmAmbiguousMatches: parsed.confirm_ambiguous_matches,
      stageMap: parsed.stage_map,
    });
    return c.json({ ok: true, ...out }, parsed.dry_run ? 200 : 201);
  });

  app.get('/v1/admin/quotas', async (c) => {
    const actor = c.get('actor');
    const quotas = await phase4.getOrgQuotas(actor.orgId);
    return c.json({ ok: true, quotas });
  });

  app.put('/v1/admin/quotas', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can update org quotas');
    const parsed = updateQuotasRequestSchema.parse(await c.req.json());
    const quotas = await phase4.updateOrgQuotas(actor, parsed);
    return c.json({ ok: true, quotas });
  });

  app.get('/v1/audit/export.jsonl', async (c) => {
    const actor = c.get('actor');
    const jsonl = await phase4.exportAuditJsonl(actor.orgId, {
      since: c.req.query('since'),
      limit: c.req.query('limit') ? Number(c.req.query('limit')) : undefined,
    });
    return new Response(jsonl, {
      status: 200,
      headers: {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'content-disposition': `attachment; filename="crm-audit-${actor.orgId}.jsonl"`,
      },
    });
  });

  // =========================================================================
  // WAVE 6 (v0.3.0): HYBRID SEARCH, REPLY-INTENT AGENT & SIMULATION SANDBOX
  // =========================================================================

  app.post('/v1/search/hybrid', async (c) => {
    const actor = c.get('actor');
    const parsed = hybridSearchRequestSchema.parse(await c.req.json());
    const [result, policy, semanticChunks] = await Promise.all([
      wave6.hybridSearch(actor, {
        query: parsed.query,
        objectSlugs: parsed.object_slugs,
        limit: parsed.limit,
      }),
      resolveActorPolicy(actor),
      cfg.repo.pool
        ? embedTexts([parsed.query])
            .then((emb) =>
              v24.searchSemanticEmbeddings(actor, emb.vectors[0]!, {
                limit: Math.min(parsed.limit ?? 15, 15),
                minSimilarity: 0.15,
              }),
            )
            .catch(() => [])
        : Promise.resolve([]),
    ]);
    const hits = filterAndMaskHybridSearchHits(result.hits, policy, actor.actorId, actor.teamIds ?? []);
    const safeSemanticChunks = semanticChunks.filter((ch) => {
      if (ch.object_slug === 'workspace_file') return true;
      const rule = getObjectRule(policy, ch.object_slug);
      return rule.object_access.read && rule.row_scope === 'all' && rule.hidden_fields.length === 0;
    });
    return c.json({ ok: true, ...result, hits, semantic_chunks: safeSemanticChunks });
  });

  app.post('/v1/agents/simulate', async (c) => {
    const actor = c.get('actor');
    const parsed = simulateActionRequestSchema.parse(await c.req.json());
    const simulation = await simulateCrmAction(cfg.repo.pool, actor, parsed, { ledgerDryRun });
    return c.json({ ok: true, simulation });
  });

  app.post('/v1/agents/classify-reply', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot classify inbound replies');
    }
    const parsed = classifyReplyRequestSchema.parse(await c.req.json());
    const out = await processInboundReplyIntent(workerDeps, actor, {
      fromEmail: parsed.from_email,
      subject: parsed.subject,
      bodyText: parsed.body_text,
      dealId: parsed.deal_id,
      personId: parsed.person_id,
      threadId: parsed.thread_id,
      externalMessageId: parsed.external_message_id,
    });
    return c.json({ ok: true, ...out }, 201);
  });

  app.get('/v1/agent-proposals', async (c) => {
    const actor = c.get('actor');
    const status = c.req.query('status') ?? 'pending';
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 20;
    const proposals = await wave6.listAgentProposals(actor, { status, limit });
    return c.json({ ok: true, proposals });
  });

  // =========================================================================
  // MULTI-AGENT COORDINATION: RECORD LEASES & SHARED CROSS-BOT RUN / HANDOFF LOG
  // =========================================================================

  app.get('/v1/agents/leases', async (c) => {
    const actor = c.get('actor');
    const leases = await coordination.listActiveLeases(actor, {
      objectSlug: c.req.query('object_slug') || undefined,
      recordId: c.req.query('record_id') || undefined,
      holderAgentSlug: c.req.query('holder_agent_slug') || undefined,
    });
    return c.json({ ok: true, leases });
  });

  app.post('/v1/agents/leases', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot claim record leases');
    }
    const parsed = claimAgentLeaseSchema.parse(await c.req.json());
    const lease = await coordination.claimLease(actor, parsed);
    await events.emit(actor.orgId, 'crm_record_lease_claimed', {
      object_slug: lease.object_slug,
      record_id: lease.record_id,
      holder_agent_slug: lease.holder_agent_slug,
      purpose: lease.purpose,
      expires_at: lease.expires_at,
    });
    return c.json({ ok: true, lease }, 201);
  });

  app.post('/v1/agents/leases/release', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot release record leases');
    }
    const parsed = releaseAgentLeaseSchema.parse(await c.req.json());
    const result = await coordination.releaseLease(actor, parsed);
    if (result.released) {
      await events.emit(actor.orgId, 'crm_record_lease_released', {
        object_slug: result.object_slug,
        record_id: result.record_id,
        released_by: actor.agentPrincipal?.slug ?? actor.actorId,
      });
    }
    return c.json({ ok: true, ...result });
  });

  app.delete('/v1/agents/leases/:objectSlug/:recordId', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot release record leases');
    }
    const leaseToken = c.req.header('x-lease-token') ?? c.req.query('lease_token') ?? undefined;
    const result = await coordination.releaseLease(actor, {
      object_slug: c.req.param('objectSlug'),
      record_id: c.req.param('recordId'),
      lease_token: leaseToken,
    });
    return c.json({ ok: true, ...result });
  });

  app.get('/v1/agents/runs', async (c) => {
    const actor = c.get('actor');
    const runs = await coordination.listAgentRuns(actor, {
      agentSlug: c.req.query('agent_slug') || undefined,
      handoffToAgent: c.req.query('handoff_to_agent') || undefined,
      objectSlug: c.req.query('object_slug') || undefined,
      recordId: c.req.query('record_id') || undefined,
      limit: c.req.query('limit') ? Number(c.req.query('limit')) : 40,
    });
    return c.json({ ok: true, runs });
  });

  app.post('/v1/agents/runs', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot log agent runs');
    }
    const parsed = logAgentRunSchema.parse(await c.req.json());
    const run = await coordination.logAgentRun(actor, parsed);
    if (run.handoff_to_agent) {
      await events.emit(actor.orgId, 'crm_agent_handoff', {
        run_id: run.id,
        from_agent: run.agent_slug,
        to_agent: run.handoff_to_agent,
        object_slug: run.object_slug,
        record_id: run.record_id,
        summary: run.summary,
      });
    }
    return c.json({ ok: true, run }, 201);
  });

  app.post('/v1/agent-proposals', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot queue proposals');
    }
    const rawBody = (await c.req.json()) as Record<string, unknown> | null;
    if (rawBody && typeof rawBody === 'object' && rawBody.kind === 'cadence_send') {
      throw new CrmDomainError(
        403,
        'CADENCE_PROPOSAL_SYSTEM_ONLY',
        "Proposals with kind 'cadence_send' are system-managed by the cadence worker and cannot be queued externally.",
      );
    }
    const parsed = queueAgentProposalRequestSchema.parse(rawBody);
    const proposal = await wave6.createAgentProposal(actor, {
      kind: parsed.kind,
      intent: parsed.intent,
      confidenceBps: parsed.confidence_bps,
      risk: parsed.risk,
      status: 'pending',
      objectSlug: parsed.object_slug,
      recordId: parsed.record_id,
      dealId: parsed.deal_id,
      personId: parsed.person_id,
      headline: parsed.headline,
      rationale: parsed.rationale,
      draftReplySubject: parsed.draft_reply_subject,
      draftReplyText: parsed.draft_reply_text,
      payload: parsed.payload,
    });
    await events.emit(actor.orgId, 'crm_agent_proposal_created', {
      proposal_id: String(proposal.id),
      kind: parsed.kind,
      risk: parsed.risk,
      object_slug: parsed.object_slug,
      record_id: parsed.record_id,
      headline: parsed.headline,
      created_by: actor.agentPrincipal?.slug ?? actor.actorId,
    });
    return c.json({ ok: true, proposal }, 201);
  });

  app.post('/v1/agent-proposals/:id/decide', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot decide agent proposals');
    }
    if (isAgentActor(actor) || /^(?:agent|mcp):/i.test((actor.actorId ?? '').trim())) {
      throw new CrmDomainError(
        403,
        'AGENT_APPROVAL_FORBIDDEN',
        'Agents cannot approve or decline agent proposals; human review is required.',
      );
    }
    const proposalId = c.req.param('id');
    const parsed = decideAgentProposalRequestSchema.parse(await c.req.json());
    const proposal = await wave6.getAgentProposal(actor, proposalId);
    if (proposal.status === 'expired') {
      throw new CrmDomainError(409, 'PROPOSAL_EXPIRED', 'This suggestion expired. Refresh to review the latest reply.');
    }

    if (proposal.status !== 'pending') {
      throw new CrmDomainError(409, 'PROPOSAL_ALREADY_DECIDED', 'This proposal already has a decision. Refresh to review it.');
    }

    if (proposal.kind === 'cadence_send') {
      const cadenceResult = await decideCadenceSendProposal(
        {
          workerDeps,
          wave6,
          phase2,
          effectiveLedger: effectiveLedger ?? null,
          emitEvent: async (orgId, eventName, props) => {
            await events.emit(orgId, eventName, props);
          },
          isAgentActor,
        },
        actor,
        proposal,
        parsed,
        c.req.header('x-archway-warrant') ?? undefined,
      );
      return c.json(cadenceResult.body, cadenceResult.status as 200 | 202);
    }

    if (parsed.decision === 'decline') {
      const reason = parsed.reason_code ?? 'wrong_judgment';
      const updated = await wave6.updateAgentProposalDecision(actor, proposalId, {
        status: 'declined',
        declineReason: parsed.note ? `${reason}: ${parsed.note}` : reason,
        activitySummary: `Declined Reply Agent proposal (${String(proposal.intent)} / ${reason})${parsed.note ? `: ${parsed.note}` : ''}`,
      });
      await events.emit(actor.orgId, 'crm_agent_proposal_declined', {
        proposal_id: proposalId,
        intent: String(proposal.intent),
        reason_code: reason,
        occurred_at: new Date().toISOString(),
      });
      return c.json({ ok: true, status: 'declined', proposal: updated });
    }

    const approval = resolveProposalApproval(proposal, parsed.edited_reply_text);
    if (parsed.expected_recipient !== undefined &&
        (approval.kind !== 'reply' || approval.recipient !== parsed.expected_recipient.toLowerCase())) {
      throw new CrmDomainError(409, 'RECIPIENT_CHANGED', 'The recipient changed. Review the proposal again.');
    }
    if (parsed.edited_reply_subject !== undefined) {
      if (approval.kind !== 'reply') {
        throw new CrmDomainError(409, 'REPLY_NOT_SENDABLE', 'This proposal is for review only.');
      }
      approval.subject = parsed.edited_reply_subject;
    }
    if (approval.kind === 'reply' && !classifyReplyRequestSchema.shape.from_email.safeParse(cfg.mailFrom).success) {
      throw new CrmDomainError(409, 'INVALID_SENDER', 'Configure a valid sending address before approving replies.');
    }
    if (approval.kind === 'review') {
      const reviewed = await wave6.updateAgentProposalDecision(actor, proposalId, {
        status: 'approved',
        activitySummary: 'Reviewed the draft without sending mail.',
      });
      return c.json({ ok: true, status: 'approved', proposal: reviewed });
    }

    const proposalExecutorDeps = {
      repo: cfg.repo,
      wave6,
      mailTransport,
      mailFrom: cfg.mailFrom,
      replyToDomain: cfg.replyToDomain,
      allowArchwayHostedReplyDomain: cfg.allowArchwayHostedReplyDomain,
      replySigningSecret: cfg.replySigningSecret,
      shadowEnabled: shadow?.enabled,
      resolveActorPolicy,
      emitEvent: async (orgId: string, eventName: string, props: Record<string, unknown>) => {
        await events.emit(orgId, eventName, props);
      },
    };

    const prevalidation = await prevalidateProposalExecution(proposalExecutorDeps, actor, approval);

    if (approval.kind === 'reply') {
      const recipientSup = await checkEmailSuppression(cfg.repo.pool, actor.orgId, approval.recipient);
      if (recipientSup.suppressed) {
        throw new CrmDomainError(
          403,
          'CONSENT_WITHDRAWN',
          'The recipient email is suppressed and cannot receive outbound mail.',
        );
      }
      const suppressedIds = await findSuppressedPersonIds(cfg.repo.pool, actor.orgId, [approval.personId]);
      if (suppressedIds.has(approval.personId)) {
        throw new CrmDomainError(
          403,
          'CONSENT_WITHDRAWN',
          'The recipient has a suppressed email address and cannot receive outbound mail.',
        );
      }
    }

    let grant: { ledger: ActionLedgerPort; actionId: string; warrant: string } | undefined;
    const requiresWarrant =
      approval.kind === 'reply' || proposal.risk === 'high' || prevalidation.requiresWarrant;
    if (requiresWarrant) {
      if (!effectiveLedger) {
        throw new CrmDomainError(403, 'LEDGER_REQUIRED', 'Action Ledger is required to approve this proposal.');
      }
      const review = proposalReview({
        orgId: actor.orgId, proposalId, kind: String(proposal.kind), intent: String(proposal.intent),
        ...(approval.kind === 'reply' ? { reply: { ...approval, sender: cfg.mailFrom } } : {}),
      });
      const binding = buildWarrantBinding({
        action: 'crm.agent_proposal.execute',
        target: `proposal:${proposalId}`,
        subject: `org:${actor.orgId}`,
        input: review.input,
      });
      const ledgerRes = await effectiveLedger.propose({
        action: binding.action,
        target: binding.target,
        subject: binding.subject,
        input: binding.input,
        risk: 'high',
        idempotencyKey: review.idempotencyKey,
      });
      if (ledgerRes.status === 'denied') {
        throw new CrmDomainError(403, 'ACTION_DENIED', ledgerRes.reason);
      }
      const supplied = parsed.warrant_token ?? c.req.header('x-archway-warrant');
      if (ledgerRes.status === 'pending_approval' && !supplied) {
        await events.emit(actor.orgId, 'crm_approval_requested', {
          kind: 'agent_proposal',
          proposal_id: proposalId,
          intent: String(proposal.intent),
          action_id: ledgerRes.actionId,
          approval_url: ledgerRes.approvalUrl,
          occurred_at: new Date().toISOString(),
        });
        return c.json({ ok: true, status: 'pending_approval', actionId: ledgerRes.actionId, approvalUrl: ledgerRes.approvalUrl }, 202);
      }
      const warrant = supplied ?? (ledgerRes.status === 'approved' ? ledgerRes.warrantToken : undefined);
      if (!warrant?.trim() || !ledgerRes.actionId?.trim()) {
        throw new CrmDomainError(403, 'INVALID_WARRANT', 'Missing approval warrant or action.');
      }
      const verified = await effectiveLedger.verifyWarrant(warrant, binding.action, {
        target: binding.target,
        subject: binding.subject,
        inputDigest: binding.inputDigest,
      });
      if (verified.valid !== true || verified.actionId !== ledgerRes.actionId || verified.warrantToken !== warrant) {
        throw new CrmDomainError(403, 'INVALID_WARRANT', 'This warrant does not authorize the current proposal.');
      }
      grant = { ledger: effectiveLedger, actionId: verified.actionId, warrant };
    }

    const completeLedger = async (outcome: 'succeeded' | 'failed' | 'unknown') => {
      if (!grant) return null;
      const receipt = await grant.ledger.complete(grant.actionId, grant.warrant, outcome, proposalId).catch(() => null);
      if (!receipt?.receiptId?.trim() || receipt.status !== outcome) {
        throw new CrmDomainError(502, 'LEDGER_RECEIPT_UNCONFIRMED', 'Check the action and delivery records before another attempt.');
      }
      return receipt.receiptId;
    };

    const ledgerActionId = grant?.actionId ?? null;
    const {
      proposal: updated,
      outcome,
      ledgerReceiptId,
      ledgerReceiptPending,
    } = await executeApprovedProposal(proposalExecutorDeps, actor, proposal, approval, {
      proposalId,
      ledgerActionId,
      hasApprovalWarrant: Boolean(grant),
      completeLedger,
    });

    const decidedAt = new Date().toISOString();
    const { mailResult, mailClassification } = outcome;
    if (mailResult && mailClassification && approval.kind === 'reply') {
      await events.emit(actor.orgId, mailClassification.event_name, {
        proposal_id: proposalId,
        object_slug: String(proposal.object_slug ?? 'deal'),
        record_id: String(proposal.record_id ?? ''),
        to_email: approval.recipient,
        sender_email: cfg.mailFrom,
        subject: approval.subject,
        provider: mailResult.provider,
        transport_provider: mailResult.provider,
        provider_message_id: mailResult.messageId,
        simulated: mailClassification.simulated,
        delivery_status: mailClassification.delivery_status,
        occurred_at: decidedAt,
      });
    }

    await events.emit(actor.orgId, 'crm_agent_proposal_executed', {
      proposal_id: proposalId,
      intent: String(proposal.intent),
      kind: String(proposal.kind),
      effect: outcome.effect,
      provider: mailResult?.provider ?? null,
      simulated: mailClassification?.simulated ?? false,
      delivery_status: mailClassification?.delivery_status ?? null,
      ledger_receipt_id: ledgerReceiptId,
      occurred_at: decidedAt,
    });

    return c.json({
      ok: true,
      status: 'executed',
      proposal: updated,
      effect: outcome.effect,
      ...(outcome.deal ? { deal: outcome.deal } : {}),
      ...(outcome.task ? { task: outcome.task } : {}),
      ...(outcome.activity ? { activity: outcome.activity } : {}),
      ...(outcome.link ? { link: outcome.link } : {}),
      provider: mailResult?.provider ?? null,
      providerMessageId: mailResult?.messageId ?? null,
      simulated: mailClassification?.simulated ?? false,
      delivery_status: mailClassification?.delivery_status ?? null,
      ledgerActionId,
      ledgerReceiptId,
      ...(ledgerReceiptPending ? { ledger_receipt_pending: true } : {}),
    });
  });

  // =========================================================================
  // WAVE 7 UNIT 1: OUTBOUND SIGNED WEBHOOKS & AGENT PRINCIPALS / KILL SWITCH
  // =========================================================================

  app.get('/v1/webhooks', async (c) => {
    const actor = c.get('actor');
    const subscriptions = await enterprise.listWebhookSubscriptions(actor);
    return c.json({ ok: true, subscriptions });
  });

  app.post('/v1/webhooks', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can manage outbound webhook subscriptions');
    }
    const parsed = createWebhookSubscriptionSchema.parse(await c.req.json());
    const out = await enterprise.createWebhookSubscription(actor, parsed, webhookMasterSecret, {
      allowPrivateUrls: cfg.allowPrivateWebhookUrls,
    });
    return c.json({ ok: true, ...out }, 201);
  });

  app.patch('/v1/webhooks/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can update outbound webhook subscriptions');
    }
    const parsed = updateWebhookSubscriptionSchema.parse(await c.req.json());
    const subscription = await enterprise.updateWebhookSubscription(actor, c.req.param('id'), parsed);
    return c.json({ ok: true, subscription });
  });

  app.delete('/v1/webhooks/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can delete outbound webhook subscriptions');
    }
    const out = await enterprise.deleteWebhookSubscription(actor, c.req.param('id'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/webhooks/deliveries', async (c) => {
    const actor = c.get('actor');
    const deliveries = await enterprise.listWebhookDeliveries(actor, {
      subscriptionId: c.req.query('subscription_id') ?? undefined,
      status: c.req.query('status') ?? undefined,
      limit: c.req.query('limit') ? Number(c.req.query('limit')) : undefined,
    });
    return c.json({ ok: true, deliveries });
  });

  app.post('/v1/webhooks/:id/test', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can test outbound webhook subscriptions');
    }
    const delivery = await enterprise.testWebhookSubscription(actor, c.req.param('id'), webhookMasterSecret, {
      fetchImpl: shadow?.enabled ? (cfg.shadowFetch ?? cfg.webhookFetch) : cfg.webhookFetch,
      allowPrivateUrls: cfg.allowPrivateWebhookUrls,
      shadow,
    });
    return c.json({ ok: true, delivery });
  });

  app.post('/v1/webhooks/deliveries/:id/replay', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can replay webhook deliveries');
    }
    const delivery = await enterprise.replayWebhookDelivery(actor, c.req.param('id'), webhookMasterSecret, {
      fetchImpl: shadow?.enabled ? (cfg.shadowFetch ?? cfg.webhookFetch) : cfg.webhookFetch,
      allowPrivateUrls: cfg.allowPrivateWebhookUrls,
      shadow,
    });
    return c.json({ ok: true, delivery });
  });

  app.get('/v1/agents/principals', async (c) => {
    const actor = c.get('actor');
    const principals = await enterprise.listAgentPrincipals(actor);
    return c.json({ ok: true, principals });
  });

  app.post('/v1/agents/principals', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can mint agent principals');
    }
    const parsed = createAgentPrincipalSchema.parse(await c.req.json());
    const out = await enterprise.createAgentPrincipal(actor, parsed);
    return c.json({ ok: true, ...out }, 201);
  });

  app.patch('/v1/agents/principals/:id', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can update agent principals');
    }
    const principalId = c.req.param('id');
    const parsed = updateAgentPrincipalSchema.parse(await c.req.json());
    // Server-side scientific promotion gate: advancing autonomy_rung upward requires a passing shadow eval run
    if (parsed.autonomy_rung && cfg.repo.pool) {
      const RUNG_RANK: Record<string, number> = { shadow_mode: 0, human_approved: 1, bounded_autonomous: 2 };
      const all = await enterprise.listAgentPrincipals(actor);
      const current = all.find((p) => String(p.id) === principalId);
      if (current && (RUNG_RANK[parsed.autonomy_rung] ?? 0) > (RUNG_RANK[String(current.autonomy_rung)] ?? 0)) {
        const latestRuns = await estateEvals.listEvalRuns(actor, { agentSlug: String(current.slug), limit: 1 });
        const latest = latestRuns[0];
        if (!latest || !latest.passed_promotion_gate) {
          throw new CrmDomainError(
            409,
            'EVAL_GATE_REQUIRED',
            `Agent '${String(current.slug)}' cannot be promoted to '${parsed.autonomy_rung}' until its latest shadow eval passes the promotion gate (100% opt-out safety, 0 stage-gate violations, >=85% accuracy).`,
          );
        }
      }
    }
    const principal = await enterprise.updateAgentPrincipal(actor, principalId, parsed);
    return c.json({ ok: true, principal });
  });

  app.post('/v1/agents/kill-switch', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can activate the org agent kill switch');
    }
    const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
    const result = await enterprise.killAllAgents(actor, body.reason);
    await events.emit(actor.orgId, 'crm_agent_kill_switch_activated', {
      killed_count: result.killed_count,
      killed_slugs: result.killed_slugs,
      reason: result.reason,
      occurred_at: new Date().toISOString(),
    });
    return c.json({ ok: true, ...result });
  });

  // =========================================================================
  // WAVE 7 UNIT 2: FORECASTING, QUOTAS, ATTRIBUTION, CPQ CATALOG & FX
  // =========================================================================

  app.get('/v1/forecast', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', 'Role policy restricts access to org-wide quarterly forecast');
    }
    const rawPipeline = c.req.query('pipeline')?.trim();
    const pipelineSlug = rawPipeline ? slugSchema.parse(rawPipeline) : undefined;
    const forecast = await revenue.getQuarterlyForecast(actor, {
      quarter: c.req.query('quarter') ?? undefined,
      currency: c.req.query('currency') ?? undefined,
      pipelineSlug,
    });
    const filtered = filterAndMaskRevenueReport(forecast as unknown as Record<string, unknown>, policy);
    return c.json({ ok: true, forecast: filtered });
  });

  app.put('/v1/forecast/quotas', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can manage quarterly rep quotas');
    }
    const parsed = upsertRepQuotaSchema.parse(await c.req.json());
    const quota = await revenue.upsertRepQuota(actor, parsed);
    return c.json({ ok: true, quota });
  });

  app.post('/v1/deals/:id/attribution', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot record attribution touches');
    }
    const body = (await c.req.json()) as Record<string, unknown>;
    const parsed = createAttributionTouchSchema.parse({ ...body, deal_id: c.req.param('id') });
    const touch = await revenue.recordAttributionTouch(actor, parsed);
    return c.json({ ok: true, touch }, 201);
  });

  app.get('/v1/analytics/attribution', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', 'Role policy restricts access to org-wide attribution analytics');
    }
    const attribution = await revenue.getMultiTouchAttribution(actor, {
      currency: c.req.query('currency') ?? undefined,
    });
    const filtered = filterAndMaskRevenueReport({ attribution }, policy) as { attribution: unknown; redacted_fields?: string[] };
    return c.json({ ok: true, attribution: filtered.attribution, ...(filtered.redacted_fields ? { redacted_fields: filtered.redacted_fields } : {}) });
  });

  app.get('/v1/products', async (c) => {
    const actor = c.get('actor');
    const products = await revenue.listProducts(actor);
    return c.json({ ok: true, products });
  });

  app.post('/v1/products', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot manage products');
    }
    const parsed = createProductSchema.parse(await c.req.json());
    const product = await revenue.createProduct(actor, parsed);
    return c.json({ ok: true, product }, 201);
  });

  app.get('/v1/price-books', async (c) => {
    const actor = c.get('actor');
    const price_books = await revenue.listPriceBooks(actor);
    return c.json({ ok: true, price_books });
  });

  app.post('/v1/price-books', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can manage price books');
    }
    const parsed = createPriceBookSchema.parse(await c.req.json());
    const price_book = await revenue.createPriceBook(actor, parsed);
    return c.json({ ok: true, price_book }, 201);
  });

  app.post('/v1/quotes/price-preview', async (c) => {
    const actor = c.get('actor');
    const parsed = priceQuotePreviewSchema.parse(await c.req.json());
    const pricing = await revenue.previewQuotePricing(actor, parsed);
    return c.json({ ok: true, pricing });
  });

  app.get('/v1/fx-rates', async (c) => {
    const actor = c.get('actor');
    const fx_rates = await revenue.listFxRates(actor);
    return c.json({ ok: true, fx_rates });
  });

  app.put('/v1/fx-rates', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can manage FX rates');
    }
    const parsed = upsertFxRateSchema.parse(await c.req.json());
    const fx_rate = await revenue.upsertFxRate(actor, parsed);
    return c.json({ ok: true, fx_rate });
  });

  // =========================================================================
  // WAVE 7 UNIT 3: CALENDARS, RECORD 360 EMAIL COMPOSER, VAULT, MEMORY & ENRICH
  // =========================================================================

  app.get('/v1/calendars', async (c) => {
    const actor = c.get('actor');
    const calendars = await workspace.listCalendarConnections(actor);
    return c.json({ ok: true, calendars });
  });

  app.put('/v1/calendars', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot configure calendars');
    }
    const parsed = upsertCalendarConnectionSchema.parse(await c.req.json());
    const calendar = await workspace.upsertCalendarConnection(actor, parsed);
    return c.json({ ok: true, calendar });
  });

  app.get('/v1/objects/:slug/records/:id/documents', async (c) => {
    const actor = c.get('actor');
    const documents = await workspace.listDealDocuments(actor, c.req.param('slug'), c.req.param('id'));
    return c.json({ ok: true, documents });
  });

  app.post('/v1/objects/:slug/records/:id/documents', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot attach documents');
    }
    const parsed = createDealDocumentSchema.parse(await c.req.json());
    const document = await workspace.createDealDocument(actor, c.req.param('slug'), c.req.param('id'), parsed);
    return c.json({ ok: true, document }, 201);
  });

  app.post('/v1/objects/:slug/records/:id/documents/upload', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot upload documents');
    }
    const parsed = uploadDealDocumentSchema.parse(await c.req.json());
    const bytes = Buffer.from(parsed.content_base64, 'base64');
    if (bytes.byteLength === 0 || bytes.byteLength > 5_242_880) {
      throw new CrmDomainError(413, 'FILE_TOO_LARGE', 'Uploaded file must be between 1 byte and 5 MiB');
    }
    const document = await workspace.uploadDealDocumentBlob(actor, c.req.param('slug'), c.req.param('id'), {
      title: parsed.title,
      doc_kind: parsed.doc_kind,
      filename: parsed.filename,
      content_type: parsed.content_type,
      bytes,
      share_with_buyer_portal: parsed.share_with_buyer_portal,
    });
    return c.json({ ok: true, document }, 201);
  });

  app.get('/v1/documents/:id/download', async (c) => {
    const actor = c.get('actor');
    const blob = await workspace.getDealDocumentBlob(actor, c.req.param('id'));
    if (!blob) {
      throw new CrmDomainError(404, 'DOCUMENT_BLOB_NOT_FOUND', 'Document file payload not found');
    }
    return new Response(new Uint8Array(blob.content_bytes), {
      status: 200,
      headers: {
        'content-type': blob.content_type,
        'content-disposition': `attachment; filename="${blob.filename}"`,
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
        etag: `"${blob.sha256_hex}"`,
      },
    });
  });

  app.post('/v1/objects/:slug/records/:id/compose-email', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot send email');
    }
    if (actor.actorKind === 'agent' || actor.agentPrincipal) {
      throw new CrmDomainError(
        403,
        'WARRANT_REQUIRED',
        'Agents cannot send external 1:1 email directly; queue an approval proposal or use governed workflows',
      );
    }
    const slug = c.req.param('slug');
    const recordId = c.req.param('id');
    const parsed = composeRecordEmailSchema.parse(await c.req.json());

    // Validate target record exists under FORCE RLS before any external mail send
    await cfg.repo.getRecord(actor, slug, recordId);

    const headerIdemKey = c.req.header('idempotency-key')?.trim() || '';
    const requestDigest = computeComposeEmailIntentDigest(slug, recordId, parsed);
    const intentKey = headerIdemKey
      ? headerIdemKey.length <= 240
        ? `compose:${headerIdemKey}`
        : `compose:sha256:${createHash('sha256').update(headerIdemKey).digest('hex')}`
      : `compose_once:${randomUUID()}`;
    const stableKey = headerIdemKey || `compose_${requestDigest.slice(0, 32)}`;
    const useDurableIntent = isLivePostgresPool(cfg.repo.pool);

    let transportProvider = '';
    let providerMessageId = '';
    let senderEmail = '';
    let mailboxId: string | null = parsed.mailbox_id ?? null;
    let resolvedThreadId: string | null = parsed.thread_id?.trim() || null;
    let resolvedRfcMessageId: string | null = null;
    let replyTo: string | null = null;
    let classified!: ClassifiedMailDelivery;
    let mailboxSendMeta: { personId: string | null; privacyTier: string } | null = null;
    let skipTransport = false;

    if (useDurableIntent) {
      const intentRes = await beginOutboundMailIntent(
        { pool: cfg.repo.pool, orgId: actor.orgId },
        {
          intentKey,
          requestDigest,
          recipientEmail: parsed.to_email,
          mailboxId: parsed.mailbox_id ?? null,
        },
      );
      if (intentRes.kind === 'conflict') {
        throw new CrmDomainError(
          409,
          'IDEMPOTENCY_KEY_REUSED',
          'Idempotency-Key was already used with a different compose-email payload.',
          { intent_key: intentKey },
        );
      }
      if (intentRes.kind === 'delivery_uncertain') {
        throw new CrmDomainError(
          409,
          'EMAIL_DELIVERY_UNCERTAIN',
          'A prior outbound email with this Idempotency-Key is still in flight or has an uncertain delivery status. Reconcile sent mail before retrying with a fresh key.',
          {
            intent_key: intentKey,
            state: intentRes.intent.state,
            provider_message_id: intentRes.intent.provider_message_id,
            reconciliation_required: true,
          },
        );
      }
      if (intentRes.kind === 'completed' && intentRes.intent.response_json) {
        return c.json(intentRes.intent.response_json, 201);
      }
      if (intentRes.kind === 'resume_after_accept') {
        skipTransport = true;
        const meta = (intentRes.intent.response_json ?? {}) as Record<string, unknown>;
        transportProvider =
          intentRes.intent.transport_provider ??
          (typeof meta.transport_provider === 'string' ? meta.transport_provider : mailTransport.provider);
        providerMessageId =
          intentRes.intent.provider_message_id ??
          (typeof meta.provider_message_id === 'string' ? meta.provider_message_id : '');
        senderEmail = typeof meta.sender_email === 'string' ? meta.sender_email : cfg.mailFrom;
        mailboxId = intentRes.intent.mailbox_id ?? (typeof meta.mailbox_id === 'string' ? meta.mailbox_id : mailboxId);
        resolvedThreadId = typeof meta.thread_id === 'string' ? meta.thread_id : resolvedThreadId;
        resolvedRfcMessageId = typeof meta.rfc_message_id === 'string' ? meta.rfc_message_id : null;
        replyTo = typeof meta.reply_to === 'string' ? meta.reply_to : null;
        classified = classifyMailDeliveryResult({
          provider: transportProvider,
          messageId: providerMessageId,
          simulated: intentRes.intent.simulated,
          delivery_status:
            typeof meta.delivery_status === 'string'
              ? (meta.delivery_status as MailboxDeliveryStatus)
              : undefined,
        });
        if (mailboxId) {
          mailboxSendMeta = {
            personId: typeof meta.person_id === 'string' ? meta.person_id : null,
            privacyTier: typeof meta.privacy_tier === 'string' ? meta.privacy_tier : 'metadata_only',
          };
        }
      }
    }

    if (!skipTransport) {
      try {
        if (parsed.mailbox_id) {
          const sent = await executeMailboxSendForActor(actor, parsed.mailbox_id, {
            toEmail: parsed.to_email,
            subject: parsed.subject,
            text: parsed.text,
            threadId: parsed.thread_id,
            inReplyTo: parsed.in_reply_to_message_id,
            references: parsed.references,
            idempotencyKey: stableKey,
            explicitAccessToken: c.req.header('x-connect-access-token') ?? undefined,
          });
          transportProvider = sent.provider;
          providerMessageId = sent.externalMessageId;
          senderEmail = sent.senderEmail;
          resolvedThreadId = sent.threadId;
          resolvedRfcMessageId = sent.rfcMessageId;
          classified = sent.classified;
          mailboxSendMeta = {
            personId: sent.state.personId,
            privacyTier: String(sent.mailbox.privacy_tier ?? 'metadata_only'),
          };
        } else {
          // Fail closed if recipient has durable suppression or withdrawn consent (primary, secondary, renamed, or archived)
          if (isLivePostgresPool(cfg.repo.pool)) {
            const sup = await checkEmailSuppression(cfg.repo.pool, actor.orgId, parsed.to_email);
            if (sup.suppressed) {
              throw new MailPolicyError(
                'CONSENT_WITHDRAWN',
                `Cannot send email to ${parsed.to_email}: recipient is suppressed (${sup.reason ?? 'consent_withdrawn'})`,
              );
            }
          } else {
            const resolved = await wave6.resolveContactAndOpenDealByEmail(actor, parsed.to_email);
            if (resolved.person && String(resolved.person.consent_state) === 'withdrawn') {
              throw new MailPolicyError(
                'CONSENT_WITHDRAWN',
                `Cannot send email to ${parsed.to_email}: recipient withdrew consent`,
              );
            }
          }

          replyTo =
            resolveOutboundRecordReplyTo({
              orgId: actor.orgId,
              targetKind: slug,
              recordId,
              replyToDomain: cfg.replyToDomain,
              replySigningSecret: cfg.replySigningSecret,
              fallbackReplyTo: cfg.mailFrom,
              allowArchwayHostedDefault: cfg.allowArchwayHostedReplyDomain,
            }) ?? null;
          const sent = await mailTransport.send({
            to: [parsed.to_email],
            from: cfg.mailFrom,
            replyTo: replyTo ?? undefined,
            subject: parsed.subject,
            text: parsed.text,
            category: 'quote_proposal',
            idempotencyKey: stableKey,
            orgId: actor.orgId,
            tags: { org_id: actor.orgId, object_slug: slug, record_id: recordId },
          });
          transportProvider = sent.provider;
          providerMessageId = sent.messageId;
          senderEmail = cfg.mailFrom;
          classified = classifyMailDeliveryResult({
            provider: sent.provider,
            messageId: sent.messageId,
            shadow: shadow?.enabled,
          });
        }
      } catch (transportErr) {
        if (useDurableIntent) {
          const errCode =
            transportErr instanceof CrmDomainError || transportErr instanceof MailPolicyError
              ? transportErr.code
              : null;
          const isUncertain =
            errCode === 'MAILBOX_DELIVERY_UNCONFIRMED' || errCode === 'MAILBOX_SEND_DELIVERY_UNCERTAIN';
          const errMsg = transportErr instanceof Error ? transportErr.message : String(transportErr);
          if (isUncertain) {
            await markOutboundMailIntentUncertain(
              { pool: cfg.repo.pool, orgId: actor.orgId },
              { intentKey, error: errMsg, transportProvider: transportProvider || null },
            ).catch(() => {});
          } else {
            await markOutboundMailIntentFailed(
              { pool: cfg.repo.pool, orgId: actor.orgId },
              { intentKey, error: errMsg, transportProvider: transportProvider || null },
            ).catch(() => {});
          }
        }
        throw transportErr;
      }

      if (useDurableIntent) {
        try {
          await markOutboundMailIntentAccepted(
            { pool: cfg.repo.pool, orgId: actor.orgId },
            {
              intentKey,
              transportProvider,
              providerMessageId,
              simulated: classified.simulated,
              mailboxId,
              acceptedMetadata: {
                object_slug: slug,
                record_id: recordId,
                actor_id: actor.actorId,
                transport_provider: transportProvider,
                provider_message_id: providerMessageId,
                sender_email: senderEmail,
                mailbox_id: mailboxId,
                thread_id: resolvedThreadId,
                rfc_message_id: resolvedRfcMessageId,
                reply_to: replyTo,
                delivery_status: classified.delivery_status,
                event_name: classified.event_name,
                person_id: mailboxSendMeta?.personId ?? null,
                privacy_tier: mailboxSendMeta?.privacyTier ?? null,
              },
            },
          );
        } catch (acceptErr) {
          await markOutboundMailIntentUncertain(
            { pool: cfg.repo.pool, orgId: actor.orgId },
            {
              intentKey,
              error: acceptErr instanceof Error ? acceptErr.message : String(acceptErr),
              transportProvider,
              providerMessageId,
            },
          ).catch(() => {});
          throw acceptErr;
        }
      }
    }

    const summary = classified.simulated
      ? mailboxId
        ? `[Simulated (${transportProvider})] Email via ${senderEmail} to ${parsed.to_email}: ${parsed.subject}`
        : `[Simulated (${transportProvider})] Email to ${parsed.to_email}: ${parsed.subject}`
      : mailboxId
        ? `Email via ${senderEmail} to ${parsed.to_email}: ${parsed.subject}`
        : `Email to ${parsed.to_email}: ${parsed.subject}`;

    const activity = await cfg.repo.createActivity(actor, {
      object_slug: slug,
      record_id: recordId,
      kind: 'email',
      summary,
      body_text: parsed.text,
      visibility_level: 'workspace',
      skip_contact_touch: classified.simulated,
    });

    if (mailboxId && mailboxSendMeta && !classified.simulated) {
      await phase2.recordOutboundMailboxSendEvent(actor, {
        mailboxId,
        externalMessageId: providerMessageId,
        toEmail: parsed.to_email,
        personId: slug === 'person' ? recordId : mailboxSendMeta.personId,
        companyId: slug === 'company' ? recordId : null,
        activityId: typeof activity.id === 'string' ? activity.id : null,
        privacyTier: mailboxSendMeta.privacyTier,
        threadId: resolvedThreadId,
        rfcMessageId: resolvedRfcMessageId,
        inReplyTo: parsed.in_reply_to_message_id ?? null,
        subjectMetadata: parsed.subject,
      });
    }

    const deliveryMetadata = {
      simulated: classified.simulated,
      delivery_status: classified.delivery_status,
      transport: transportProvider,
      sender_email: senderEmail,
      ...(mailboxId ? { mailbox_id: mailboxId } : {}),
      ...(resolvedThreadId ? { thread_id: resolvedThreadId } : {}),
    };

    const activityResponse = {
      ...activity,
      simulated: classified.simulated,
      delivery_status: classified.delivery_status,
      transport: transportProvider,
      delivery_metadata: deliveryMetadata,
    };

    const responseBody = {
      ok: true,
      provider: transportProvider,
      transport_provider: transportProvider,
      sender_email: senderEmail,
      mailbox_id: mailboxId,
      thread_id: resolvedThreadId,
      providerMessageId,
      simulated: classified.simulated,
      delivery_status: classified.delivery_status,
      replyTo,
      activity: activityResponse,
    };

    if (useDurableIntent) {
      await completeOutboundMailIntent(
        { pool: cfg.repo.pool, orgId: actor.orgId },
        {
          intentKey,
          activityId: typeof activity.id === 'string' ? activity.id : null,
          responseJson: responseBody,
        },
      );
    }

    await events.emit(actor.orgId, classified.event_name, {
      object_slug: slug,
      record_id: recordId,
      to_email: parsed.to_email,
      sender_email: senderEmail,
      mailbox_id: mailboxId,
      thread_id: resolvedThreadId,
      subject: parsed.subject,
      provider: transportProvider,
      transport_provider: transportProvider,
      provider_message_id: providerMessageId,
      simulated: classified.simulated,
      delivery_status: classified.delivery_status,
      occurred_at: new Date().toISOString(),
    });

    return c.json(responseBody, 201);
  });

  app.get('/v1/memory', async (c) => {
    const actor = c.get('actor');
    const memories = await workspace.listAccountMemories(actor, {
      objectSlug: c.req.query('object_slug') ?? undefined,
      recordId: c.req.query('record_id') ?? undefined,
      category: c.req.query('category') ?? undefined,
      limit: c.req.query('limit') ? Number(c.req.query('limit')) : undefined,
    });
    return c.json({ ok: true, memories });
  });

  app.post('/v1/memory', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot record institutional memories');
    }
    const parsed = createAccountMemorySchema.parse(await c.req.json());
    const memory = await workspace.createAccountMemory(actor, parsed);
    await events.emit(actor.orgId, 'crm_memory_recorded', {
      object_slug: parsed.object_slug,
      record_id: parsed.record_id,
      category: parsed.category,
      summary: parsed.summary,
      occurred_at: new Date().toISOString(),
    });
    return c.json({ ok: true, memory }, 201);
  });

  app.post('/v1/objects/:slug/records/:id/enrich', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot enrich records');
    }
    const raw = await c.req.json().catch(() => ({}));
    const parsed = enrichRecordRequestSchema.parse(raw);
    const enrichment = await enrichRecordWithOrgPolicy(
      { ...workerDeps, v24, fetchImpl: cfg.enrichmentFetch },
      actor,
      c.req.param('slug'),
      c.req.param('id'),
      parsed,
    );
    return c.json({ ok: true, enrichment });
  });

  // =========================================================================
  // WAVE 7 UNIT 4: DECLARATIVE PLAYBOOKS & AI SHADOW-EVAL HARNESS
  // =========================================================================

  app.get('/v1/playbooks', async (c) => {
    const actor = c.get('actor');
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 40;
    const runs = await listPlaybookRuns(cfg.repo.pool, actor.orgId, limit);
    return c.json({ ok: true, playbooks: CRM_BUILTIN_PLAYBOOKS, runs });
  });

  app.get('/v1/email-templates', async (c) => {
    const actor = c.get('actor');
    const templates = await workspace.listEmailTemplates(actor);
    return c.json({ ok: true, templates });
  });

  app.post('/v1/email-templates', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot manage email templates');
    }
    const parsed = upsertEmailTemplateSchema.parse(await c.req.json());
    const variables = extractTemplateVariables(`${parsed.subject_template}\n${parsed.body_template}`);
    const template = await workspace.upsertEmailTemplate(actor, {
      ...parsed,
      variables,
    });
    return c.json({ ok: true, template }, 201);
  });

  app.delete('/v1/email-templates/:slug', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot delete email templates');
    }
    const out = await workspace.deleteEmailTemplate(actor, c.req.param('slug'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/inbox/threads', async (c) => {
    const actor = c.get('actor');
    const rawLimit = c.req.query('limit');
    let limit = 50;
    if (rawLimit !== undefined && rawLimit !== '') {
      if (!/^\d+$/.test(rawLimit)) {
        throw new CrmDomainError(422, 'INVALID_LIMIT', 'limit must be an integer between 1 and 100');
      }
      const parsedLimit = Number(rawLimit);
      if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 100) {
        throw new CrmDomainError(422, 'INVALID_LIMIT', 'limit must be an integer between 1 and 100');
      }
      limit = parsedLimit;
    }
    const cursor = c.req.query('cursor') || undefined;
    const status = c.req.query('status') || undefined;
    const assignee = c.req.query('assignee') || undefined;
    const normalizedAssignee =
      assignee === 'unassigned' ? '__unassigned__' : assignee === 'mine' ? actor.actorId : assignee;
    const [page, policy] = await Promise.all([
      workspace.listInboxThreadsPage(actor, { limit, cursor, status, assignee: normalizedAssignee }),
      resolveActorPolicy(actor),
    ]);
    const threads = filterAndMaskInboxThreads(page.threads, policy, actor.actorId, actor.teamIds ?? []);
    return c.json({ ok: true, threads, next_cursor: page.next_cursor });
  });

  app.patch('/v1/inbox/threads/:threadKey/state', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as {
      status?: 'open' | 'snoozed' | 'closed';
      assignee_actor_id?: string | null;
      priority?: 'normal' | 'high' | 'urgent';
      snoozed_until?: string | null;
      tags?: string[];
    };
    const out = await updateInboxThreadStateForActor(actor, c.req.param('threadKey'), body);
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/inbox/threads/:threadKey/notes', async (c) => {
    const actor = c.get('actor');
    const { parsed } = await assertThreadReadable(actor, c.req.param('threadKey'));
    const notes = await v22.listThreadNotes(actor, parsed.threadKey);
    return c.json({ ok: true, notes });
  });

  app.post('/v1/inbox/threads/:threadKey/notes', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as { body_text?: string; author_name?: string };
    if (!body.body_text?.trim()) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'body_text is required');
    }
    const out = await addInboxThreadNoteForActor(actor, c.req.param('threadKey'), {
      body_text: body.body_text,
      author_name: body.author_name,
    });
    return c.json({ ok: true, ...out }, 201);
  });

  app.post('/v1/inbox/threads/:threadKey/copilot-draft', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as { tone?: InboxCopilotTone; instruction?: string };
    const out = await draftInboxCopilotForActor(actor, c.req.param('threadKey'), body);
    return c.json({ ok: true, ...out });
  });

  // =========================================================================
  // V2.2.0: GROUNDED ASK & ACT REVENUE AGENT + ZERO-ENTRY AUTO-CAPTURE
  // =========================================================================

  app.post('/v1/agent/ask', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as {
      question?: string;
      route_context?: string;
      record_object_slug?: string;
      record_id?: string;
    };
    const out = await runGroundedAskForActor(actor, {
      question: String(body.question ?? ''),
      route_context: body.route_context,
      record_object_slug: body.record_object_slug,
      record_id: body.record_id,
    });
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/agent/ask/history', async (c) => {
    const actor = c.get('actor');
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 15;
    const actorId = c.req.query('actor_id') || undefined;
    const sessions = await v22.listAskSessions(actor, { limit, actorId });
    return c.json({ ok: true, sessions });
  });

  app.post('/v1/agent/ask/execute', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot execute Ask agent actions');
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      session_id?: string;
      action_id?: string;
      mode?: 'execute' | 'queue_autopilot';
    };
    const sessionId = String(body.session_id ?? '').trim();
    const actionId = String(body.action_id ?? '').trim();
    const mode = body.mode === 'queue_autopilot' ? 'queue_autopilot' : 'execute';
    if (!sessionId || !actionId) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'session_id and action_id are required');
    }

    const policy = await resolveActorPolicy(actor);
    const pendingNotifications: Array<{
      title: string;
      body: string;
      object_slug: string;
      record_id: string | null;
    }> = [];

    const execution = await v22.executeAskActionOnce(actor, sessionId, actionId, async (session) => {
      const proposed = (
        Array.isArray(session.proposed_actions_json) ? session.proposed_actions_json : []
      ) as unknown as AskProposedAction[];
      const action = proposed.find((a) => a.id === actionId);
      if (!action) {
        throw new CrmDomainError(404, 'ASK_ACTION_NOT_FOUND', `Action '${actionId}' not found on Ask session`);
      }

      const shouldQueue =
        mode === 'queue_autopilot' ||
        action.kind === 'queue_autopilot_proposal' ||
        String(action.kind) === 'stale_deal_rescue' ||
        action.kind === 'stage_move';

      if (shouldQueue) {
        const { proposalInput, targetSlug, targetId } = materializeAskProposalInput(actor, session, action);
        const { proposal, deduplicated } = await wave6.createOrGetAskAgentProposal(actor, proposalInput);
        if (!deduplicated) {
          pendingNotifications.push({
            title: `Revenue Agent queued: ${action.title}`,
            body: action.rationale,
            object_slug: targetSlug,
            record_id: targetId,
          });
        }
        return {
          kind: action.kind,
          mode,
          status: 'queued_autopilot',
          summary: `Queued in Today approvals (${String(proposal.id)})`,
          result: { proposal },
          deduplicated,
        };
      }

      if (action.kind === 'create_task') {
        const targetSlug = String(action.payload.object_slug ?? action.object_slug ?? 'deal');
        const targetId = String(action.payload.record_id ?? action.record_id ?? '');
        if (!targetId) throw new CrmDomainError(422, 'INVALID_ACTION_PAYLOAD', 'Task action requires record_id');
        assertObjectAccess(policy, targetSlug, 'update');
        const task = await cfg.repo.createTask(actor, {
          object_slug: targetSlug,
          record_id: targetId,
          title: String(action.payload.title ?? action.title),
          priority: (action.payload.priority === 'urgent' || action.payload.priority === 'high' ? action.payload.priority : 'normal'),
          due_at: typeof action.payload.due_at === 'string' ? action.payload.due_at : undefined,
          assignee_id: typeof action.payload.assignee_id === 'string' ? action.payload.assignee_id : actor.actorId,
        });
        return {
          kind: action.kind,
          mode,
          status: 'executed',
          summary: `Created task: ${String(task.title ?? action.title)}`,
          result: { task },
        };
      }

      if (action.kind === 'log_note') {
        const targetSlug = String(action.payload.object_slug ?? action.object_slug ?? 'deal');
        const targetId = String(action.payload.record_id ?? action.record_id ?? '');
        if (!targetId) throw new CrmDomainError(422, 'INVALID_ACTION_PAYLOAD', 'Note action requires record_id');
        assertObjectAccess(policy, targetSlug, 'update');
        const activity = await cfg.repo.createActivity(actor, {
          object_slug: targetSlug,
          record_id: targetId,
          kind: 'note',
          summary: String(action.payload.summary ?? action.title),
          body_text: String(action.payload.body_text ?? action.rationale),
        });
        return {
          kind: action.kind,
          mode,
          status: 'executed',
          summary: `Logged note on ${targetSlug}`,
          result: { activity },
        };
      }

      if (action.kind === 'pause_cadence') {
        const cadenceRunId = String(action.payload.cadence_run_id ?? action.record_id ?? '');
        if (!cadenceRunId) throw new CrmDomainError(422, 'INVALID_ACTION_PAYLOAD', 'Cadence action requires cadence_run_id');
        const paused = await mcpRuntime.manageCadenceRun(actor, {
          cadence_run_id: cadenceRunId,
          action: 'pause',
          reason: typeof action.payload.reason === 'string' ? action.payload.reason : 'Paused via Revenue Agent Ask',
        });
        return {
          kind: action.kind,
          mode,
          status: 'executed',
          summary: `Paused sequence run ${cadenceRunId.slice(0, 8)}`,
          result: paused as Record<string, unknown>,
        };
      }

      if (action.kind === 'assign_thread') {
        const threadKey =
          typeof action.payload.thread_key === 'string'
            ? action.payload.thread_key
            : action.object_slug && action.record_id
              ? `${action.object_slug}:${action.record_id}`
              : '';
        if (!threadKey) throw new CrmDomainError(422, 'INVALID_ACTION_PAYLOAD', 'Thread action requires thread_key');
        const assignee =
          typeof action.payload.assignee_actor_id === 'string' && action.payload.assignee_actor_id.trim()
            ? action.payload.assignee_actor_id.trim()
            : actor.actorId;
        const updated = await updateInboxThreadStateForActor(actor, threadKey, { assignee_actor_id: assignee });
        return {
          kind: action.kind,
          mode,
          status: 'executed',
          summary: `Assigned thread ${threadKey} to ${assignee}`,
          result: updated as Record<string, unknown>,
        };
      }

      throw new CrmDomainError(422, 'UNSUPPORTED_ACTION', `Unsupported Ask action kind '${String(action.kind)}'`);
    });

    const queuedNotification = pendingNotifications[0];
    if (queuedNotification && !execution.idempotentReplay) {
      await notifyAndBroadcast(actor, {
        recipient_actor_id: actor.actorId,
        kind: 'autopilot_queued',
        title: queuedNotification.title,
        body: queuedNotification.body,
        object_slug: queuedNotification.object_slug,
        record_id: queuedNotification.record_id,
        href: '/today',
      });
    }

    return c.json({
      ok: true,
      ...(execution.idempotentReplay ? { idempotent_replay: true } : {}),
      action_id: String(execution.receipt.action_id ?? actionId),
      mode: execution.receipt.mode ?? mode,
      status: execution.receipt.status,
      summary: execution.receipt.summary,
      result: (execution.receipt.result as Record<string, unknown>) ?? {},
    });
  });

  app.get('/v1/capture/suggestions', async (c) => {
    const actor = c.get('actor');
    const rawStatus = c.req.query('status') || 'pending';
    const status =
      rawStatus === 'accepted' || rawStatus === 'dismissed' || rawStatus === 'all' ? rawStatus : 'pending';
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 40;
    const out = await mcpRuntime.listCaptureSuggestions(actor, { status, limit });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/capture/scan', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as { lookback_days?: number; limit?: number };
    const out = await mcpRuntime.scanAutoCapture(actor, body);
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/capture/suggestions/accept-batch', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as { ids?: string[]; min_confidence?: number };
    const out = await mcpRuntime.resolveCaptureSuggestion(actor, {
      action: 'accept_batch',
      ids: body.ids,
      min_confidence: body.min_confidence,
    });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/capture/suggestions/:id/accept', async (c) => {
    const actor = c.get('actor');
    const out = await mcpRuntime.resolveCaptureSuggestion(actor, {
      action: 'accept',
      suggestion_id: c.req.param('id'),
    });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/capture/suggestions/:id/dismiss', async (c) => {
    const actor = c.get('actor');
    const out = await mcpRuntime.resolveCaptureSuggestion(actor, {
      action: 'dismiss',
      suggestion_id: c.req.param('id'),
    });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/agents/eval', async (c) => {
    const actor = c.get('actor');
    const raw = await c.req.json().catch(() => ({}));
    const parsed = runShadowEvalSchema.parse(raw);
    if (parsed.mode !== 'deterministic' && (actor.role !== 'admin' || actor.agentPrincipal)) {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only human admins can run live AI Gateway shadow-eval suites');
    }
    const report = await runReplyIntentShadowEval(cfg.ai, {
      cases: parsed.cases,
      mode: parsed.mode,
    });
    return c.json({ ok: true, report });
  });

  // =========================================================================
  // V1.1.0: LIVE OAUTH 2.0 REP CONNECTORS & SEALED TOKEN VAULT
  // =========================================================================

  app.get('/v1/integrations/status', async (c) => {
    const actor = c.get('actor');
    return c.json(await buildIntegrationsSnapshot(actor));
  });

  app.post('/v1/oauth/:provider/start', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only' || actor.actorKind === 'agent' || actor.agentPrincipal) {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only human operators can initiate OAuth mailbox and calendar connections');
    }
    const provider = c.req.param('provider');
    if (provider !== 'google' && provider !== 'microsoft') {
      throw new CrmDomainError(422, 'INVALID_PROVIDER', "OAuth provider must be 'google' or 'microsoft'");
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      scope_preset?: string;
      privacy_tier?: string;
      privacy_mode?: string;
      return_to?: string;
      login_hint?: string;
    };
    const preset: OAuthScopePreset =
      body.scope_preset === 'mail_only' || body.scope_preset === 'calendar_only'
        ? body.scope_preset
        : 'mail_and_calendar';
    const started = await oauthBroker.startAuthorization(actor, {
      provider,
      scopePreset: preset,
      privacyTier: body.privacy_tier ?? body.privacy_mode,
      returnTo: body.return_to,
      loginHint: body.login_hint,
    });
    return c.json({ ok: true, provider, ...started });
  });

  app.get('/v1/oauth/:provider/callback', async (c) => {
    const provider = c.req.param('provider');
    if (provider !== 'google' && provider !== 'microsoft') {
      throw new CrmDomainError(422, 'INVALID_PROVIDER', "OAuth provider must be 'google' or 'microsoft'");
    }
    const errParam = c.req.query('error');
    if (errParam) {
      const desc = c.req.query('error_description') ?? errParam;
      if (c.req.query('format') === 'json' || c.req.header('accept')?.includes('application/json')) {
        return c.json({ ok: false, error: { code: 'OAUTH_DENIED', message: desc } }, 400);
      }
      return c.redirect(`${appBaseUrl}/governance?oauth_error=${encodeURIComponent(desc)}`, 302);
    }
    const code = c.req.query('code') ?? '';
    const state = c.req.query('state') ?? '';
    if (!code || !state) {
      throw new CrmDomainError(400, 'INVALID_OAUTH_CALLBACK', 'Missing code or state query parameters');
    }
    const completed = await oauthBroker.completeCallback({
      provider,
      code,
      state,
      timezone: c.req.query('timezone') ?? undefined,
    });
    if (c.req.query('format') === 'json' || c.req.header('accept')?.includes('application/json')) {
      return c.json({ ok: true, ...completed });
    }
    const target = new URL(completed.returnTo, appBaseUrl);
    target.searchParams.set('connected', provider);
    target.searchParams.set('account', completed.accountEmail);
    return c.redirect(target.toString(), 302);
  });

  app.post('/v1/oauth/bindings/revoke', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only' || actor.actorKind === 'agent' || actor.agentPrincipal) {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only human operators can revoke OAuth bindings');
    }
    const body = (await c.req.json().catch(() => ({}))) as { binding_ref?: string };
    const bindingRef = (body.binding_ref ?? '').trim();
    if (!bindingRef) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'binding_ref is required');
    }
    const result = await oauthBroker.revokeBinding(actor, bindingRef);
    return c.json({ ok: true, ...result });
  });

  // =========================================================================
  // V1.7.0: CUSTOM HUMAN RBAC POLICIES, PLAYBOOK RULES & CUSTOM REPORT WIDGETS
  // =========================================================================

  app.get('/v1/rbac/policies', async (c) => {
    const actor = c.get('actor');
    const policies = await v17.listRolePolicies(actor);
    return c.json({ ok: true, policies });
  });

  app.post('/v1/rbac/policies', async (c) => {
    const actor = c.get('actor');
    const policy = await v17.upsertRolePolicy(actor, await c.req.json());
    return c.json({ ok: true, policy }, 201);
  });

  app.delete('/v1/rbac/policies/:slug', async (c) => {
    const actor = c.get('actor');
    const out = await v17.deleteRolePolicy(actor, c.req.param('slug'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/rbac/effective', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    return c.json({ ok: true, policy });
  });

  app.get('/v1/playbook-rules', async (c) => {
    const actor = c.get('actor');
    const rules = await v17.listPlaybookRules(actor);
    return c.json({ ok: true, rules });
  });

  app.post('/v1/playbook-rules', async (c) => {
    const actor = c.get('actor');
    const rule = await v17.upsertPlaybookRule(actor, await c.req.json());
    return c.json({ ok: true, rule }, 201);
  });

  app.delete('/v1/playbook-rules/:slug', async (c) => {
    const actor = c.get('actor');
    const out = await v17.deletePlaybookRule(actor, c.req.param('slug'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/reports/widgets', async (c) => {
    const actor = c.get('actor');
    const widgets = await v17.listReportWidgets(actor);
    return c.json({ ok: true, widgets });
  });

  app.post('/v1/reports/widgets', async (c) => {
    const actor = c.get('actor');
    const widget = await v17.upsertReportWidget(actor, await c.req.json());
    return c.json({ ok: true, widget }, 201);
  });

  app.put('/v1/reports/widgets/reorder', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot reorder widgets');
    const out = await v17.reorderReportWidgets(actor, await c.req.json());
    return c.json({ ok: true, ...out });
  });

  app.delete('/v1/reports/widgets/:slug', async (c) => {
    const actor = c.get('actor');
    const out = await v17.deleteReportWidget(actor, c.req.param('slug'));
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/analytics/query', async (c) => {
    const actor = c.get('actor');
    const result = await v17.runCustomAnalyticsQuery(actor, await c.req.json());
    return c.json({ ok: true, result });
  });

  // =========================================================================
  // V1.8.0: BUYER DEAL ROOM 2.0, LIVE ESTATE SIGNALS & AGENT EVAL BENCH
  // =========================================================================

  app.get('/v1/deals/:id/milestones', async (c) => {
    const actor = c.get('actor');
    const dealId = c.req.param('id');
    await assertDealRoomReadable(actor, dealId);
    const milestones = await dealRoom.listMilestones(actor.orgId, dealId);
    return c.json({ ok: true, milestones });
  });

  app.post('/v1/deals/:id/milestones', async (c) => {
    const actor = c.get('actor');
    const dealId = c.req.param('id');
    await assertDealRoomReadable(actor, dealId);
    const milestone = await dealRoom.upsertMilestone(actor, dealId, await c.req.json());
    return c.json({ ok: true, milestone }, 201);
  });

  app.patch('/v1/deals/:id/milestones/:milestoneId', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot update milestones');
    const dealId = c.req.param('id');
    await assertDealRoomReadable(actor, dealId);
    const body = (await c.req.json()) as { status?: MilestoneStatus };
    const milestone = await dealRoom.updateMilestoneStatus(
      actor.orgId,
      dealId,
      c.req.param('milestoneId'),
      body.status as MilestoneStatus,
      { actingSide: 'seller' },
    );
    return c.json({ ok: true, milestone });
  });

  app.get('/v1/deals/:id/comments', async (c) => {
    const actor = c.get('actor');
    const dealId = c.req.param('id');
    await assertDealRoomReadable(actor, dealId);
    const comments = await dealRoom.listComments(actor.orgId, dealId);
    return c.json({ ok: true, comments });
  });

  app.post('/v1/deals/:id/comments', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot post deal room comments');
    const dealId = c.req.param('id');
    await assertDealRoomReadable(actor, dealId);
    const body = (await c.req.json()) as { author_name?: string; author_email?: string; body_text?: string; quote_id?: string };
    const comment = await dealRoom.addComment(actor.orgId, dealId, {
      author_side: 'seller',
      author_name: body.author_name ?? actor.actorId,
      author_email: body.author_email ?? null,
      body_text: String(body.body_text ?? ''),
      quote_id: body.quote_id ?? null,
    });
    const mentions = await v20
      .notifyMentionsInText(actor, {
        text: comment.body_text,
        objectSlug: 'deal',
        recordId: dealId,
        href: `/records/deal/${dealId}`,
        contextLabel: 'Deal Room comment',
      })
      .catch(() => []);
    for (const row of mentions) {
      await events
        .emit(actor.orgId, 'crm_notification_created', {
          notification_id: row.id,
          recipient_actor_id: row.recipient_actor_id,
          kind: row.kind,
          title: row.title,
          href: row.href,
          occurred_at: new Date().toISOString(),
        })
        .catch(() => {});
    }
    return c.json({ ok: true, comment, mentions_notified: mentions.length }, 201);
  });

  app.get('/v1/quotes/:id/signers', async (c) => {
    const actor = c.get('actor');
    const signers = await dealRoom.listQuoteSigners(actor.orgId, c.req.param('id'));
    return c.json({ ok: true, signers });
  });

  app.put('/v1/quotes/:id/signers', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json()) as { signers?: Parameters<CrmDealRoomRepository['setQuoteSigners']>[2] };
    const signers = await dealRoom.setQuoteSigners(actor, c.req.param('id'), Array.isArray(body.signers) ? body.signers : []);
    return c.json({ ok: true, signers });
  });

  app.get('/v1/estate/signals', async (c) => {
    const actor = c.get('actor');
    const objectSlug = c.req.query('object_slug') ?? 'deal';
    const recordId = c.req.query('record_id') ?? '';
    if (!recordId) throw new CrmDomainError(422, 'INVALID_REQUEST', 'record_id query parameter is required');
    const summary = await estateEvals.getEstateSignalsForRecord(actor, objectSlug, recordId);
    return c.json({ ok: true, ...summary });
  });

  app.get('/v1/agents/eval/runs', async (c) => {
    const actor = c.get('actor');
    const agentSlug = c.req.query('agent_slug') || undefined;
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 50;
    const runs = await estateEvals.listEvalRuns(actor, { agentSlug, limit });
    return c.json({ ok: true, runs });
  });

  app.post('/v1/agents/eval/runs', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as {
      agent_slug?: string;
      mode?: 'deterministic' | 'shadow_ai' | 'live_ai';
      dataset_name?: string;
      stage_gate_violation_count?: number;
      cases?: unknown;
    };
    const agentSlug = (body.agent_slug ?? '').trim();
    if (!agentSlug) throw new CrmDomainError(422, 'INVALID_REQUEST', 'agent_slug is required');
    const evalMode = body.mode === 'shadow_ai' || body.mode === 'live_ai' ? 'live_ai' : 'deterministic';
    if (evalMode !== 'deterministic' && (actor.role !== 'admin' || actor.agentPrincipal)) {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only human admins can run live AI Gateway shadow-eval suites');
    }
    const parsedEval = runShadowEvalSchema.parse({ mode: evalMode, ...(body.cases ? { cases: body.cases } : {}) });
    const report = await runReplyIntentShadowEval(cfg.ai, {
      cases: parsedEval.cases,
      mode: parsedEval.mode,
    });
    const scorecard = report.live_ai ?? report.deterministic;
    if (!scorecard) {
      throw new CrmDomainError(500, 'EVAL_FAILED', 'Shadow evaluator returned no scorecard');
    }
    // Enforce >= 1 opt-out test case so zero-opt-out datasets cannot falsely pass 100% opt-out compliance
    const optOutComplianceBps = scorecard.optout_safety_bps ?? 0;
    const run = await estateEvals.recordEvalRun(actor, {
      agent_slug: agentSlug,
      model_label: scorecard.model,
      dataset_name: body.dataset_name ?? 'reply_intent_golden',
      case_count: scorecard.total_cases,
      accuracy_bps: scorecard.accuracy_bps,
      opt_out_compliance_bps: optOutComplianceBps,
      stage_gate_violation_count: Number(body.stage_gate_violation_count ?? 0),
      avg_latency_ms: scorecard.p50_latency_ms,
      results_json: {
        provider: scorecard.provider,
        optout_total: scorecard.optout_total,
        p95_latency_ms: scorecard.p95_latency_ms,
      },
    });
    return c.json({ ok: true, run }, 201);
  });

  app.post('/v1/autopilot/pricing-objection', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot run autopilot recipes');
    const body = (await c.req.json()) as Record<string, unknown>;
    const result = await mcpRuntime.runDealDeskAutopilot(actor, { ...body, recipe: 'pricing_objection' });
    const queued = (result as { queued_proposal?: { id?: string; headline?: string } | null }).queued_proposal;
    if (queued?.id && typeof body.deal_id === 'string') {
      const dealRec = await cfg.repo.getRecord(actor, 'deal', body.deal_id).catch(() => null);
      await notifyAndBroadcast(actor, {
        recipient_actor_id: dealRec?.record?.owner_id ? String(dealRec.record.owner_id) : actor.actorId,
        kind: 'autopilot_queued',
        title: queued.headline ?? 'Deal Desk counter-offer ready for review',
        body: typeof body.objection_summary === 'string' ? body.objection_summary : 'Review the counter-offer proposal on Today.',
        object_slug: 'deal',
        record_id: body.deal_id,
        href: '/today',
      });
    }
    return c.json({ ok: true, result }, 201);
  });

  app.post('/v1/autopilot/stale-deal-rescue', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot run autopilot recipes');
    const body = (await c.req.json()) as Record<string, unknown>;
    const result = await mcpRuntime.runDealDeskAutopilot(actor, { ...body, recipe: 'stale_deal_rescue' });
    const queued = (result as { queued_proposal?: { id?: string; headline?: string } | null }).queued_proposal;
    if (queued?.id && typeof body.deal_id === 'string') {
      const dealRec = await cfg.repo.getRecord(actor, 'deal', body.deal_id).catch(() => null);
      await notifyAndBroadcast(actor, {
        recipient_actor_id: dealRec?.record?.owner_id ? String(dealRec.record.owner_id) : actor.actorId,
        kind: 'autopilot_queued',
        title: queued.headline ?? 'Stale deal rescue follow-up queued',
        body: 'Review and approve the rescue follow-up card on Today.',
        object_slug: 'deal',
        record_id: body.deal_id,
        href: '/today',
      });
    }
    return c.json({ ok: true, result }, 201);
  });

  app.post('/v1/webhooks/transcripts/:provider', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot ingest call transcripts');
    const provider = c.req.param('provider') as TranscriptProvider;
    if (!(TRANSCRIPT_PROVIDERS as readonly string[]).includes(provider)) {
      throw new CrmDomainError(422, 'INVALID_PROVIDER', `Unsupported transcript provider '${provider}'`);
    }
    const rawBody = await c.req.text();
    const sigHeader = c.req.header('x-archway-signature') ?? c.req.header('x-hub-signature-256');
    if (sigHeader) {
      const valid = verifyTranscriptWebhookSignature({
        provider,
        rawBody,
        signatureHeader: sigHeader,
        secret: webhookMasterSecret,
      });
      if (!valid) {
        throw new CrmDomainError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Invalid transcript webhook HMAC signature');
      }
    }
    const body = JSON.parse(rawBody || '{}') as {
      deal_id?: string;
      deal_title?: string;
      missing_stage_gate_fields?: string[];
      target_stage?: string;
      payload?: unknown;
    };
    const dealId = String(body.deal_id ?? c.req.query('deal_id') ?? '').trim();
    if (!dealId) {
      const normalized = normalizeCallTranscriptWebhook(provider, body.payload ?? body);
      const meddpicc = extractMeddpiccSignals(normalized.transcriptText);
      return c.json({
        ok: true,
        dry_run: true,
        normalized,
        meddpicc,
        stageGateDiffProposal: null,
        queued_proposal: null,
        activity_id: null,
      });
    }
    const out = await mcpRuntime.ingestProviderTranscript(actor, {
      provider,
      deal_id: dealId,
      deal_title: body.deal_title,
      missing_stage_gate_fields: body.missing_stage_gate_fields,
      target_stage: body.target_stage,
      payload: body.payload ?? body,
    });
    const activity = await cfg.repo
      .createActivity(actor, {
        object_slug: 'deal',
        record_id: dealId,
        kind: 'call',
        summary: `${provider} call: ${out.normalized.title}`.slice(0, 240),
        body_text: out.normalized.transcriptText.slice(0, 12000),
        occurred_at: out.normalized.occurredAt ?? undefined,
      })
      .catch(() => null);
    return c.json({ ok: true, ...out, activity_id: activity ? String(activity.id) : null }, 201);
  });

  // =========================================================================
  // V2.0.0: DIRECT PUBLIC TRANSCRIPT WEBHOOKS, NOTIFICATIONS & SEQUENCE TEMPLATES
  // =========================================================================

  app.get('/v1/webhooks/transcripts/config', async (c) => {
    const actor = c.get('actor');
    const origin = resolveOrigin(c.req.url, c.req.raw.headers);
    const config = await mcpRuntime.getTranscriptWebhookConfig(actor, origin);
    return c.json({ ok: true, ...config });
  });

  app.post('/v1/public/webhooks/transcripts/:orgId/:provider', async (c) => {
    const orgId = c.req.param('orgId');
    const provider = c.req.param('provider') as TranscriptProvider;
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(orgId)) {
      throw new CrmDomainError(422, 'INVALID_ORG_ID', 'Invalid orgId in webhook path');
    }
    if (!(TRANSCRIPT_PROVIDERS as readonly string[]).includes(provider)) {
      throw new CrmDomainError(422, 'INVALID_PROVIDER', `Unsupported transcript provider '${provider}'`);
    }
    const rawBody = await c.req.text();
    const sigHeader =
      c.req.header('x-archway-signature') ??
      c.req.header('x-hub-signature-256') ??
      c.req.header('x-granola-signature') ??
      c.req.header('x-fireflies-signature') ??
      c.req.header('x-zm-signature') ??
      c.req.header('x-recall-signature') ??
      undefined;
    const valid = verifyPublicTranscriptWebhook({
      masterSecret: webhookMasterSecret,
      orgId,
      provider,
      rawBody,
      signatureHeader: sigHeader,
    });
    if (!valid) {
      return c.json(
        { ok: false, error: { code: 'INVALID_WEBHOOK_SIGNATURE', message: 'Missing or invalid transcript webhook HMAC signature' } },
        401,
      );
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody || '{}') as Record<string, unknown>;
    } catch {
      throw new CrmDomainError(400, 'INVALID_JSON', 'Webhook body must be valid JSON');
    }
    const normalized = normalizeCallTranscriptWebhook(provider, body.payload ?? body);
    const webhookActor: ActorContext = {
      orgId,
      actorId: `webhook:${provider}`,
      actorKind: 'sync',
      sourceKind: 'sync',
      role: 'admin',
    };
    const candidates = await v20.listOpenDealMatchCandidates(orgId);
    const resolution = resolveTranscriptTargetDeal(normalized, candidates);

    if (resolution.status === 'matched') {
      const matchedCandidate = candidates.find((cand) => cand.deal_id === resolution.deal_id);
      const out = await mcpRuntime.ingestProviderTranscript(webhookActor, {
        provider,
        deal_id: resolution.deal_id,
        deal_title: resolution.deal_title,
        payload: body.payload ?? body,
      });
      const activity = await cfg.repo
        .createActivity(webhookActor, {
          object_slug: 'deal',
          record_id: resolution.deal_id,
          kind: 'call',
          summary: `${provider} call: ${out.normalized.title}`.slice(0, 240),
          body_text: out.normalized.transcriptText.slice(0, 12000),
          occurred_at: out.normalized.occurredAt ?? undefined,
        })
        .catch(() => null);
      await notifyAndBroadcast(webhookActor, {
        recipient_actor_id: matchedCandidate?.owner_id ?? 'operator',
        kind: 'transcript_review',
        title: `Call transcript attached to ${resolution.deal_title}`,
        body: `${provider} matched by ${resolution.matched_by} (${resolution.matched_value}).`,
        object_slug: 'deal',
        record_id: resolution.deal_id,
        href: `/records/deal/${resolution.deal_id}`,
      });
      return c.json(
        {
          ok: true,
          matched: true,
          resolution,
          ...out,
          activity_id: activity ? String(activity.id) : null,
        },
        201,
      );
    }

    const meddpicc = extractMeddpiccSignals(normalized.transcriptText);
    const primaryCandidateId = resolution.candidate_deal_ids[0];
    const queuedProposal = await wave6
      .createAgentProposal(webhookActor, {
        kind: 'reply_response',
        intent: 'transcript_deal_review',
        confidenceBps: 6500,
        risk: 'low',
        objectSlug: primaryCandidateId ? 'deal' : 'transcript',
        recordId: primaryCandidateId ?? '00000000-0000-0000-0000-000000000000',
        dealId: primaryCandidateId,
        headline: resolution.review_card.headline,
        rationale: resolution.review_card.rationale,
        payload: {
          ...resolution.review_card.payload,
          meddpicc_confidence_bps: meddpicc.confidence_bps,
        },
      })
      .catch(() => null);
    await notifyAndBroadcast(webhookActor, {
      recipient_actor_id: 'operator',
      kind: 'transcript_review',
      title: resolution.review_card.headline,
      body: resolution.review_card.rationale,
      object_slug: primaryCandidateId ? 'deal' : null,
      record_id: primaryCandidateId ?? null,
      href: '/today',
    });
    return c.json(
      {
        ok: true,
        matched: false,
        resolution,
        normalized,
        meddpicc,
        queued_proposal: queuedProposal,
      },
      202,
    );
  });

  app.get('/v1/notifications', async (c) => {
    const actor = c.get('actor');
    const unreadOnly = c.req.query('unread_only') === '1' || c.req.query('unread_only') === 'true';
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : undefined;
    const recipientActorId = c.req.query('recipient_actor_id') || undefined;
    const out = await v20.listNotifications(actor, { unreadOnly, limit, recipientActorId });
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/notifications/read', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as {
      ids?: string[];
      all?: boolean;
      recipient_actor_id?: string;
    };
    const out = await v20.markNotificationsRead(actor, {
      ids: body.ids,
      all: body.all,
      recipientActorId: body.recipient_actor_id,
    });
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/sequence-templates', async (c) => {
    const actor = c.get('actor');
    const templates = await v20.listSequenceTemplates(actor);
    return c.json({ ok: true, templates, automated_outbound_interlocked: isAutomatedOutboundInterlocked() });
  });

  app.post('/v1/sequence-templates', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json()) as Parameters<CrmV20Repository['upsertSequenceTemplate']>[1];
    const template = await v20.upsertSequenceTemplate(actor, body);
    return c.json({ ok: true, template }, 201);
  });

  app.delete('/v1/sequence-templates/:slug', async (c) => {
    const actor = c.get('actor');
    const out = await v20.deleteSequenceTemplate(actor, c.req.param('slug'));
    return c.json({ ok: true, ...out });
  });

  // =========================================================================
  // V2.3.0: DUAL-MODE KB & SKILLS FILESYSTEM, USER MEMORY, CHANNEL GOVERNANCE,
  //         SOFT DELETE RESTORE, CAPTURE POLICIES, OUTBOUND MCP, VALIDATION
  //         RULES & FORMULAS, DURABLE HELD PLAYBOOKS, AND MEETING PREP
  // =========================================================================

  app.get('/v1/filesystem', async (c) => {
    const actor = c.get('actor');
    const out = await mcpRuntime.listFilesystem(actor, {
      root: c.req.query('root') || undefined,
      scope: c.req.query('scope') || undefined,
      query: c.req.query('q') || undefined,
    });
    return c.json({ ok: true, ...(out as Record<string, unknown>) });
  });

  app.get('/v1/filesystem/*', async (c) => {
    const actor = c.get('actor');
    const rawPath = decodeURIComponent(c.req.path.replace(/^\/v1\/filesystem\/?/, ''));
    const out = await mcpRuntime.readFilesystem(actor, rawPath);
    return c.json({ ok: true, ...(out as Record<string, unknown>) });
  });

  app.put('/v1/filesystem/*', async (c) => {
    const actor = c.get('actor');
    const rawPath = decodeURIComponent(c.req.path.replace(/^\/v1\/filesystem\/?/, ''));
    const body = (await c.req.json().catch(() => ({}))) as {
      title?: string;
      tldr?: string;
      content_markdown?: string;
      frontmatter?: Record<string, unknown>;
    };
    const file = await v23.putFilesystemFile(actor, {
      path: rawPath,
      title: body.title,
      tldr: body.tldr,
      content_markdown: String(body.content_markdown ?? ''),
      frontmatter: body.frontmatter,
    });
    return c.json({ ok: true, mode: kbBridge.mode, file });
  });

  app.patch('/v1/filesystem/*', async (c) => {
    const actor = c.get('actor');
    const fromPath = decodeURIComponent(c.req.path.replace(/^\/v1\/filesystem\/?/, ''));
    const body = (await c.req.json().catch(() => ({}))) as { to_path?: string };
    if (!body.to_path) throw new CrmDomainError(422, 'INVALID_REQUEST', 'to_path is required');
    const file = await v23.moveFilesystemFile(actor, fromPath, body.to_path);
    return c.json({ ok: true, file });
  });

  app.delete('/v1/filesystem/*', async (c) => {
    const actor = c.get('actor');
    const rawPath = decodeURIComponent(c.req.path.replace(/^\/v1\/filesystem\/?/, ''));
    const out = await v23.deleteFilesystemFile(actor, rawPath);
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/kb/propose', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as {
      target_ref?: string;
      rationale?: string;
      proposed_markdown?: string;
      path?: string;
      title?: string;
      tldr?: string;
      content_markdown?: string;
      decline_code?: KbDeclineCode;
    };
    const out = await kbBridge.proposeUpdate(actor, {
      target_ref: String(body.target_ref ?? body.path ?? ''),
      rationale: String(body.rationale ?? body.tldr ?? body.title ?? 'Proposed knowledge update'),
      proposed_markdown: body.proposed_markdown ?? body.content_markdown,
      decline_code: body.decline_code,
    });
    return c.json({ ok: true, ...out }, 201);
  });

  app.get('/v1/agent/memory', async (c) => {
    const actor = c.get('actor');
    const memories = await v23.listUserMemories(actor);
    return c.json({ ok: true, memories });
  });

  app.post('/v1/agent/memory', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as { content?: string; kind?: UserMemoryKind };
    const memory = await v23.addUserMemory(actor, {
      content: String(body.content ?? ''),
      kind: body.kind,
    });
    return c.json({ ok: true, memory }, 201);
  });

  app.delete('/v1/agent/memory/:id', async (c) => {
    const actor = c.get('actor');
    const out = await v23.deleteUserMemory(actor, c.req.param('id'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/governance/bootstrap', async (c) => {
    const actor = c.get('actor');
    if (isAgentActor(actor)) {
      throw new CrmDomainError(
        403,
        'AGENT_ADMIN_FORBIDDEN',
        'Agent principals cannot access org governance bootstrap metadata',
      );
    }
    const origin = resolveOrigin(c.req.url, c.req.raw.headers);
    const [
      core,
      workerStatus,
      workspacePolicy,
      userAgentSettings,
      deletedItems,
      transcriptConfig,
    ] = await Promise.all([
      enterprise.getGovernanceCoreBootstrap(actor).catch(() => null),
      mcpRuntime.getWorkerStatus(actor).catch(() => null),
      v23.getWorkspacePolicy(actor).catch(() => null),
      v23.getUserAgentSettings(actor).catch(() => null),
      v23.listDeletedItems(actor, { limit: 50 }).catch(() => []),
      mcpRuntime.getTranscriptWebhookConfig(actor, origin).catch(() => null),
    ]);
    const integrations = core
      ? {
          ok: true,
          oauth: oauthBroker.getStatus(),
          mail_transport: {
            provider: mailTransport.provider,
            from: cfg.mailFrom,
            reply_to_domain: configuredReplyToDomain,
            cloudflare_bcc_ready: Boolean(configuredReplyToDomain && cfg.replySigningSecret?.trim()),
          },
          portals_base_url: portalsBaseUrl,
          bindings: core.bindings,
          mailboxes: core.mailboxes.map((m) => serializeMailboxForActor(actor, m)),
          calendars: core.calendars,
        }
      : null;
    return c.json({
      ok: true,
      principals: core?.principals ?? [],
      subscriptions: core?.subscriptions ?? [],
      deliveries: core?.deliveries ?? [],
      runs: core?.runs ?? [],
      leases: core?.leases ?? [],
      agent_runs: core?.agent_runs ?? [],
      integrations,
      worker_status: workerStatus ? { ok: true, ...workerStatus } : null,
      governance_policy: workspacePolicy
        ? { ok: true, policy: workspacePolicy, policies: flattenWorkspacePolicy(workspacePolicy) }
        : null,
      agent_settings: userAgentSettings ? { ok: true, settings: formatAgentSettingsForUi(userAgentSettings) } : null,
      mcp_connectors: { ok: true, connectors: core?.mcp_connectors ?? [] },
      deleted_items: { ok: true, items: deletedItems },
      transcript_config: transcriptConfig ? { ok: true, ...transcriptConfig } : null,
      eval_runs: core?.eval_runs ?? [],
    });
  });

  app.get('/v1/inbox/bootstrap', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    const canReadPeople = getObjectRule(policy, 'person').object_access.read;
    const canReadDeals = getObjectRule(policy, 'deal').object_access.read;
    const [threadsPage, support, peopleRes, dealsRes] = await Promise.all([
      workspace.listInboxThreadsPage(actor, { limit: 50 }).catch(() => ({ threads: [], next_cursor: null as string | null })),
      workspace.getInboxSupportBootstrap(actor).catch(() => null),
      canReadPeople ? cfg.repo.queryRecords(actor, 'person', { limit: 40 }).catch(() => ({ rows: [] })) : Promise.resolve({ rows: [] }),
      canReadDeals ? cfg.repo.queryRecords(actor, 'deal', { limit: 40 }).catch(() => ({ rows: [] })) : Promise.resolve({ rows: [] }),
    ]);
    const threads = filterAndMaskInboxThreads(threadsPage.threads, policy, actor.actorId, actor.teamIds ?? []);
    const mailboxes = (support?.mailboxes ?? []).map((m) => serializeMailboxForActor(actor, m));
    const integrations = support
      ? {
          ok: true,
          oauth: oauthBroker.getStatus(),
          mail_transport: {
            provider: mailTransport.provider,
            from: cfg.mailFrom,
            reply_to_domain: configuredReplyToDomain,
            cloudflare_bcc_ready: Boolean(configuredReplyToDomain && cfg.replySigningSecret?.trim()),
          },
          portals_base_url: portalsBaseUrl,
          bindings: support.bindings,
          mailboxes,
          calendars: support.calendars,
        }
      : null;
    const filterRows = (slug: string, rows: Array<Record<string, unknown>>) =>
      rows
        .filter((row) => matchesRowScope(row, policy, slug, actor.actorId, actor.teamIds ?? []))
        .map((row) => applyReadFieldMask(row, policy, slug));
    return c.json({
      ok: true,
      threads,
      next_cursor: threadsPage.next_cursor,
      templates: support?.templates ?? [],
      cadences: support?.cadences ?? [],
      mailboxes,
      integrations,
      people: filterRows('person', peopleRes.rows),
      deals: filterRows('deal', dealsRes.rows),
      sequence_templates: support?.sequence_templates ?? [],
    });
  });

  app.get('/v1/catalog/bootstrap', async (c) => {
    const actor = c.get('actor');
    const catalog = await revenue.getCatalogBootstrap(actor);
    return c.json({ ok: true, ...catalog });
  });

  app.get('/v1/analytics/web-funnel', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    const canViewOrgAnalytics = getObjectRule(policy, 'deal').row_scope === 'all';
    const funnel = canViewOrgAnalytics ? await phase2.getWebsiteFunnelAnalytics(actor) : null;
    return c.json({ ok: true, funnel });
  });

  app.post('/v1/gtm/command-sweep', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError(
        'RBAC_OBJECT_FORBIDDEN',
        'Role policy restricts running org-wide GTM Command Sweeps',
      );
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      dry_run?: boolean;
      max_per_category?: number;
    };
    const dryRun = body.dry_run === true;
    if (!dryRun && actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role can only run dry-run GTM Command Sweeps');
    }
    const maxPerCat = Math.max(1, Math.min(8, Number(body.max_per_category ?? 3) || 3));

    const [originSource, threadingRows, renewals, existingDreamFile, cadenceRuns, existingPending] =
      await Promise.all([
        phase2.getGtmOriginBucketSourceData(actor),
        phase2.getDealThreadingSourceData(actor).catch(() => []),
        loadOrgRenewalRadar(actor).catch(() => null),
        v23.readFilesystemFile(actor, 'knowledge/workspace/gtm-learnings.md').catch(() => null),
        listCadenceRuns(workerDeps, actor.orgId).catch(() => []),
        dryRun
          ? Promise.resolve([])
          : wave6.listAgentProposals(actor, { status: 'pending', limit: 120 }).catch(() => []),
      ]);

    const originBuckets = computeOriginBucketAnalytics(originSource);
    const revivalRadar = computeClosedLostRevivalRadar(originSource);
    const threadingGaps = computeBuyingCommitteeThreadingGaps(threadingRows);
    const dreamingProposal = synthesizeGtmDreamingProposal({
      originBuckets,
      revivalRadar,
      threadingGaps,
      existingMarkdown: existingDreamFile?.content_markdown ?? null,
    });
    const cadenceHealth = summarizeCadenceRunHealth(cadenceRuns);

    let queuedRevivals = 0;
    let queuedThreading = 0;

    if (!dryRun) {
      const existingRevivalKeys = new Set(
        existingPending
          .filter((p) => String(p.intent) === 'closed_lost_revival_checkin')
          .map((p) => `${String(p.object_slug)}:${String(p.record_id)}`),
      );
      for (const item of revivalRadar.items.filter((i) => i.days_until_revival <= 30).slice(0, maxPerCat)) {
        const key = `deal:${item.deal_id}`;
        if (existingRevivalKeys.has(key)) continue;
        const draft = buildRevivalCheckinProposal(item);
        const created = await wave6
          .createAgentProposal(actor, {
            kind: 'reply_response',
            intent: 'closed_lost_revival_checkin',
            confidenceBps: item.timing_confidence === 'high' ? 9200 : 8400,
            risk: 'low',
            status: 'pending',
            objectSlug: 'deal',
            recordId: item.deal_id,
            dealId: item.deal_id,
            personId: item.primary_person_id ?? undefined,
            headline: draft.headline,
            rationale: draft.rationale,
            draftReplySubject: draft.draftSubject,
            draftReplyText: draft.draftReplyText,
            payload: { source: 'gtm_command_sweep', timing_cue: item.timing_cue },
          })
          .catch(() => null);
        if (created) {
          existingRevivalKeys.add(key);
          queuedRevivals += 1;
        }
      }

      const existingThreadKeys = new Set(
        existingPending
          .filter((p) => String(p.intent) === 'buying_committee_multithread')
          .map((p) => `${String(p.object_slug)}:${String(p.record_id)}`),
      );
      for (const gap of threadingGaps.gaps.filter((g) => g.severity === 'high').slice(0, maxPerCat)) {
        const key = `deal:${gap.deal_id}`;
        if (existingThreadKeys.has(key)) continue;
        const draft = buildMultiThreadProposal(gap);
        const created = await wave6
          .createAgentProposal(actor, {
            kind: 'reply_response',
            intent: 'buying_committee_multithread',
            confidenceBps: 9300,
            risk: 'low',
            status: 'pending',
            objectSlug: 'deal',
            recordId: gap.deal_id,
            dealId: gap.deal_id,
            personId: gap.primary_person_id ?? undefined,
            headline: draft.headline,
            rationale: draft.rationale,
            draftReplySubject: draft.draftSubject,
            draftReplyText: draft.draftReplyText,
            payload: { source: 'gtm_command_sweep', missing_roles: gap.missing_roles },
          })
          .catch(() => null);
        if (created) {
          existingThreadKeys.add(key);
          queuedThreading += 1;
        }
      }
    }

    const sweep = buildGtmCommandSweepSummary({
      dryRun,
      revivalRadar,
      threadingGaps,
      renewals,
      dreamingProposal,
      cadenceHealth,
      queuedRevivals,
      queuedThreading,
    });

    return c.json({ ok: true, sweep });
  });

  app.post('/v1/reports/executive-digest', async (c) => {
    const actor = c.get('actor');
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', 'Role policy restricts access to org-wide executive pipeline digests');
    }
    const body = (await c.req.json().catch(() => ({}))) as {
      quarter?: string;
      currency?: string;
      dispatch_webhooks?: boolean;
    };
    const quarter =
      typeof body.quarter === 'string' && /^\d{4}-Q[1-4]$/.test(body.quarter.trim())
        ? body.quarter.trim()
        : currentFiscalQuarter();
    const currency =
      typeof body.currency === 'string' && /^[A-Z]{3}$/.test(body.currency.trim().toUpperCase())
        ? body.currency.trim().toUpperCase()
        : undefined;

    const [revRaw, boardRaw, forecastRaw, attrRaw, funnelRaw, renewals, originSource, threadingRows, existingDreamFile] = await Promise.all([
      phase2.getRevenueAnalytics(actor, { quarter }).catch(() => null),
      cfg.repo
        .getPipelineBoard(actor, undefined, {
          stageLimit: 25,
          sort: parsePipelineSort(undefined, policy),
          rbacScope: buildDealRbacScope(actor, policy),
        })
        .catch(() => null),
      revenue.getQuarterlyForecast(actor, { quarter, currency }).catch(() => null),
      revenue.getMultiTouchAttribution(actor, { currency }).catch(() => null),
      phase2.getWebsiteFunnelAnalytics(actor).catch(() => null),
      loadOrgRenewalRadar(actor, { quarter, targetCurrency: currency }).catch(() => null),
      phase2.getGtmOriginBucketSourceData(actor).catch(() => null),
      phase2.getDealThreadingSourceData(actor).catch(() => null),
      v23.readFilesystemFile(actor, 'knowledge/workspace/gtm-learnings.md').catch(() => null),
    ]);

    const revFiltered = revRaw ? filterAndMaskRevenueReport(revRaw as unknown as Record<string, unknown>, policy) : null;
    const boardFiltered = boardRaw
      ? filterAndMaskPipelineBoard(boardRaw as unknown as Record<string, unknown>, policy, actor.actorId, actor.teamIds ?? [])
      : null;
    const forecastFiltered = forecastRaw
      ? (filterAndMaskRevenueReport({ forecast: forecastRaw }, policy) as { forecast: Record<string, unknown> }).forecast
      : null;
    const attrFiltered = attrRaw
      ? (filterAndMaskRevenueReport({ attribution: attrRaw }, policy) as { attribution: Record<string, unknown> }).attribution
      : null;
    const renewalsFiltered = renewals
      ? (filterAndMaskRevenueReport({ renewals }, policy) as { renewals: typeof renewals }).renewals
      : null;
    const originBuckets = originSource ? computeOriginBucketAnalytics(originSource) : null;
    const revivalRadar = originSource ? computeClosedLostRevivalRadar(originSource) : null;
    const threadingGaps = threadingRows ? computeBuyingCommitteeThreadingGaps(threadingRows) : null;
    const dreamingProposal = originBuckets
      ? synthesizeGtmDreamingProposal({
          originBuckets,
          revivalRadar,
          threadingGaps,
          existingMarkdown: existingDreamFile?.content_markdown ?? null,
        })
      : null;

    const revMeasures = ((revFiltered as Record<string, unknown> | null)?.measures as Record<string, unknown> | null) ?? null;
    const forecastCur =
      typeof forecastFiltered?.currency === 'string' && /^[A-Z]{3}$/.test(forecastFiltered.currency)
        ? forecastFiltered.currency
        : null;
    const hasMissingFx = Array.isArray(forecastFiltered?.missing_fx_pairs) && (forecastFiltered.missing_fx_pairs as unknown[]).length > 0;
    const revCurrencies = new Set(
      [revMeasures?.closed_won_currency, revMeasures?.open_pipeline_currency]
        .filter((cur): cur is string => typeof cur === 'string' && /^[A-Z]{3}$/.test(cur.trim().toUpperCase()))
        .map((cur) => cur.trim().toUpperCase()),
    );
    const singleCur = revCurrencies.size === 1 ? [...revCurrencies][0]! : null;
    let forecastForDigest = forecastFiltered;
    let attrForDigest = attrFiltered;
    if (!currency && hasMissingFx && singleCur && singleCur !== forecastCur) {
      const [refetchedForecast, refetchedAttr] = await Promise.all([
        revenue.getQuarterlyForecast(actor, { quarter, currency: singleCur }).catch(() => null),
        revenue.getMultiTouchAttribution(actor, { currency: singleCur }).catch(() => null),
      ]);
      if (refetchedForecast) {
        forecastForDigest = (
          filterAndMaskRevenueReport({ forecast: refetchedForecast }, policy) as { forecast: Record<string, unknown> }
        ).forecast;
      }
      if (refetchedAttr) {
        attrForDigest = (
          filterAndMaskRevenueReport({ attribution: refetchedAttr }, policy) as { attribution: Record<string, unknown> }
        ).attribution;
      }
    }
    const effectiveForecastCur =
      typeof forecastForDigest?.currency === 'string' && /^[A-Z]{3}$/.test(forecastForDigest.currency)
        ? forecastForDigest.currency
        : null;
    const effectiveMissingFx =
      Array.isArray(forecastForDigest?.missing_fx_pairs) && (forecastForDigest.missing_fx_pairs as unknown[]).length > 0;
    const digestCurrency = currency ?? (effectiveForecastCur && !effectiveMissingFx ? effectiveForecastCur : singleCur) ?? undefined;

    const digest = buildExecutivePipelineDigest({
      quarter,
      currency: digestCurrency,
      measures: revMeasures,
      board: (boardFiltered as Record<string, unknown> | null) ?? null,
      forecast: forecastForDigest,
      attribution: attrForDigest,
      funnel: (funnelRaw as Record<string, unknown> | null) ?? null,
      renewals: renewalsFiltered,
      originBuckets,
      revivalRadar,
      threadingGaps,
      dreamingProposal,
    });

    let webhookStatus = body.dispatch_webhooks === true ? 'forbidden' : 'not_requested';
    if (body.dispatch_webhooks === true && actor.role !== 'read_only') {
      const receipt = await events.emit(actor.orgId, 'crm_executive_digest_published', {
        quarter: digest.quarter,
        headline: digest.headline,
        at_risk_count: digest.at_risk_deals.length,
        hot_intent_signals: digest.kpis.hot_intent_signals,
        grade_a_leads: digest.kpis.grade_a_leads,
        message: digest.slack_summary,
        occurred_at: digest.generated_at,
      });
      webhookStatus = receipt?.connectionsStatus ??
        (receipt?.deliveryFailure === 'enqueue' || receipt?.deliveryFailure === 'send' ? 'failed' : 'unconfirmed');
    }

    return c.json({ ok: true, digest, webhook_status: webhookStatus, webhooks_dispatched: webhookStatus === 'accepted' });
  });

  app.get('/v1/reports/bootstrap', async (c) => {
    const actor = c.get('actor');
    const quarter = c.req.query('quarter') || undefined;
    const currency = c.req.query('currency') || undefined;
    const policy = await resolveActorPolicy(actor);
    const dealRule = getObjectRule(policy, 'deal');
    const canViewOrgAnalytics = dealRule.object_access.read && dealRule.row_scope === 'all';
    const [revRaw, boardRaw, forecastRaw, attrRaw, funnelRaw, renewals, originSource, threadingRows, widgets, metadata] = await Promise.all([
      canViewOrgAnalytics ? phase2.getRevenueAnalytics(actor, quarter ? { quarter } : undefined).catch(() => null) : Promise.resolve(null),
      dealRule.object_access.read
        ? cfg.repo
            .getPipelineBoard(actor, undefined, {
              stageLimit: 25,
              sort: parsePipelineSort(undefined, policy),
              rbacScope: buildDealRbacScope(actor, policy),
            })
            .catch(() => null)
        : Promise.resolve(null),
      canViewOrgAnalytics ? revenue.getQuarterlyForecast(actor, { quarter, currency }).catch(() => null) : Promise.resolve(null),
      canViewOrgAnalytics ? revenue.getMultiTouchAttribution(actor, { currency }).catch(() => null) : Promise.resolve(null),
      canViewOrgAnalytics ? phase2.getWebsiteFunnelAnalytics(actor).catch(() => null) : Promise.resolve(null),
      canViewOrgAnalytics ? loadOrgRenewalRadar(actor, { quarter, targetCurrency: currency }).catch(() => null) : Promise.resolve(null),
      canViewOrgAnalytics ? phase2.getGtmOriginBucketSourceData(actor).catch(() => null) : Promise.resolve(null),
      canViewOrgAnalytics ? phase2.getDealThreadingSourceData(actor).catch(() => null) : Promise.resolve(null),
      v17.listReportWidgets(actor).catch(() => []),
      cfg.repo.getMetadata(actor.orgId).catch(() => null),
    ]);
    const originBuckets = originSource ? computeOriginBucketAnalytics(originSource) : null;
    const revivalRadar = originSource ? computeClosedLostRevivalRadar(originSource) : null;
    const threadingGaps = threadingRows ? computeBuyingCommitteeThreadingGaps(threadingRows) : null;
    const widgetResults: Record<string, Array<Record<string, unknown>>> = {};
    if (widgets.length > 0) {
      await Promise.all(
        widgets.slice(0, 16).map(async (w) => {
          try {
            const res = await v17.runCustomAnalyticsQuery(actor, {
              object_slug: w.object_slug,
              metric: w.metric,
              group_by: w.group_by,
              filter_json: (w.filter_json as Record<string, unknown> | null) ?? null,
              limit: 12,
            });
            widgetResults[w.slug] = (res?.rows ?? []) as unknown as Array<Record<string, unknown>>;
          } catch {
            widgetResults[w.slug] = [];
          }
        }),
      );
    }
    const revFiltered = revRaw ? filterAndMaskRevenueReport(revRaw as unknown as Record<string, unknown>, policy) : null;
    const boardFiltered = boardRaw
      ? filterAndMaskPipelineBoard(boardRaw as unknown as Record<string, unknown>, policy, actor.actorId, actor.teamIds ?? [])
      : null;
    const forecastFiltered = forecastRaw
      ? (filterAndMaskRevenueReport({ forecast: forecastRaw }, policy) as { forecast: unknown }).forecast
      : null;
    const attrFiltered = attrRaw
      ? (filterAndMaskRevenueReport({ attribution: attrRaw }, policy) as { attribution: unknown }).attribution
      : null;
    const renewalsFiltered = renewals
      ? (filterAndMaskRevenueReport({ renewals }, policy) as { renewals: unknown }).renewals
      : null;
    const objectMap = new Map<string, { slug: string; plural_name: string }>([
      ['deal', { slug: 'deal', plural_name: 'Deals' }],
      ['company', { slug: 'company', plural_name: 'Companies' }],
      ['person', { slug: 'person', plural_name: 'People' }],
    ]);
    for (const o of metadata?.objects ?? []) {
      const slug = String(o.slug);
      objectMap.set(slug, { slug, plural_name: String(o.plural_name ?? slug) });
    }
    return c.json({
      ok: true,
      measures: (revFiltered as Record<string, unknown> | null)?.measures ?? null,
      board: boardFiltered,
      forecast: forecastFiltered,
      attribution: attrFiltered,
      funnel: funnelRaw,
      renewals: renewalsFiltered,
      origin_buckets: originBuckets,
      revival_radar: revivalRadar,
      threading_gaps: threadingGaps,
      widgets,
      widget_results: widgetResults,
      objects: Array.from(objectMap.values()),
    });
  });

  app.get('/v1/governance/policies', async (c) => {
    const actor = c.get('actor');
    const policy = await v23.getWorkspacePolicy(actor);
    return c.json({ ok: true, policy, policies: flattenWorkspacePolicy(policy) });
  });

  app.put('/v1/governance/policies', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    let patch: WorkspacePolicyPatch = {};
    if (Array.isArray(body.policies)) {
      for (const item of body.policies as Array<{ domain?: PolicyDomain; channel?: PolicyChannel; level?: PolicyAccess }>) {
        if (item.channel && item.domain && item.level) {
          patch[item.channel] = { ...(patch[item.channel] ?? {}), [item.domain]: item.level };
        }
      }
    } else if (body.policy && typeof body.policy === 'object') {
      patch = body.policy as WorkspacePolicyPatch;
    } else {
      patch = body as WorkspacePolicyPatch;
    }
    const policy = await v23.upsertWorkspacePolicy(actor, patch);
    return c.json({ ok: true, policy, policies: flattenWorkspacePolicy(policy) });
  });

  app.get('/v1/agent/settings', async (c) => {
    const actor = c.get('actor');
    const settings = await v23.getUserAgentSettings(actor);
    return c.json({ ok: true, settings: formatAgentSettingsForUi(settings) });
  });

  app.put('/v1/agent/settings', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const mapMode = (v: unknown): 'ask_every_time' | 'always_allow' | 'never' | undefined => {
      if (v === 'auto_run' || v === 'auto_approve' || v === 'always_allow') return 'always_allow';
      if (v === 'ask' || v === 'ask_every_time') return 'ask_every_time';
      if (v === 'never') return 'never';
      return undefined;
    };
    const settings = await v23.upsertUserAgentSettings(actor, {
      record_writes: mapMode(body.record_writes ?? body.record_edits),
      external_http: mapMode(body.external_http ?? body.external_calls),
      delete_always_confirms: true,
    });
    return c.json({ ok: true, settings: formatAgentSettingsForUi(settings) });
  });

  app.get('/v1/deleted-items', async (c) => {
    const actor = c.get('actor');
    const items = await v23.listDeletedItems(actor, {
      objectSlug: c.req.query('object_slug') || undefined,
      limit: c.req.query('limit') ? Number(c.req.query('limit')) : undefined,
    });
    return c.json({ ok: true, items });
  });

  app.post('/v1/objects/:slug/records/:id/restore', async (c) => {
    const actor = c.get('actor');
    const out = await restoreDeletedRecordForActor(actor, c.req.param('slug'), c.req.param('id'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/capture/policy', async (c) => {
    const actor = c.get('actor');
    const policy = await v23.getCapturePolicy(actor, c.req.query('mailbox_key') || undefined);
    return c.json({ ok: true, ...formatCapturePolicyForUi(policy) });
  });

  app.put('/v1/capture/policy', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const rawMode = String(body.capture_mode ?? body.mode ?? 'on_outbound');
    const captureMode: CaptureMode =
      rawMode === 'on_outreach'
        ? 'on_outbound'
        : rawMode === 'off' || rawMode === 'on_reply' || rawMode === 'on_outbound' || rawMode === 'always'
          ? rawMode
          : 'on_outbound';
    const rawCats = Array.isArray(body.exclusion_categories) ? (body.exclusion_categories as Array<Record<string, unknown>>) : undefined;
    const normalizeAppliesTo = (val: unknown): ExclusionSourceKind[] => {
      if (Array.isArray(val)) {
        const filtered = val.filter(
          (v): v is ExclusionSourceKind => v === 'email' || v === 'calendar' || v === 'booking' || v === 'transcript',
        );
        return filtered.length > 0 ? filtered : ['email', 'calendar'];
      }
      if (val === 'email') return ['email'];
      if (val === 'calendar') return ['calendar'];
      if (val === 'booking') return ['booking'];
      if (val === 'transcript') return ['transcript'];
      return ['email', 'calendar'];
    };
    const exclusion_categories: ExclusionCategory[] | undefined = rawCats?.map((cat) => ({
      slug: String(cat.slug ?? '').trim().toLowerCase().replace(/[^a-z0-9_]+/g, '_'),
      name: String(cat.name ?? cat.label ?? cat.slug ?? 'Custom'),
      description: String(cat.description ?? cat.label ?? cat.name ?? 'Excluded activity'),
      applies_to: normalizeAppliesTo(cat.applies_to),
      enabled: cat.enabled !== false,
      ...(Array.isArray(cat.keywords) ? { keywords: cat.keywords.map(String) } : {}),
    }));
    const saved = await v23.upsertCapturePolicy(actor, {
      mailbox_key: typeof body.mailbox_key === 'string' ? body.mailbox_key : undefined,
      capture_mode: captureMode,
      exclusion_categories,
    });
    return c.json({ ok: true, ...formatCapturePolicyForUi(saved) });
  });

  app.get('/v1/capture/exclusions', async (c) => {
    const actor = c.get('actor');
    const rawStatus = c.req.query('status') || 'quarantined';
    const status = rawStatus === 'restored' || rawStatus === 'all' ? rawStatus : 'quarantined';
    const exclusions = await v23.listExcludedActivities(actor, { status });
    return c.json({ ok: true, exclusions });
  });

  app.post('/v1/capture/exclusions/:id/restore', async (c) => {
    const actor = c.get('actor');
    const out = await restoreExcludedActivityForActor(actor, c.req.param('id'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/connectors/mcp', async (c) => {
    const actor = c.get('actor');
    const connectors = await v23.listMcpConnectors(actor);
    return c.json({ ok: true, connectors });
  });

  app.post('/v1/connectors/mcp', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as Parameters<CrmV23Repository['upsertMcpConnector']>[1];
    const connector = await v23.upsertMcpConnector(actor, body);
    return c.json({ ok: true, connector }, 201);
  });

  app.delete('/v1/connectors/mcp/:slug', async (c) => {
    const actor = c.get('actor');
    const out = await v23.deleteMcpConnector(actor, c.req.param('slug'));
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/connectors/mcp/:slug/discover', async (c) => {
    const actor = c.get('actor');
    const out = await discoverConnectorForActor(actor, c.req.param('slug'));
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/connectors/mcp/:slug/invoke', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as {
      tool_name?: string;
      arguments?: Record<string, unknown>;
      warrant_token?: string;
    };
    if (!body.tool_name) throw new CrmDomainError(422, 'INVALID_REQUEST', 'tool_name is required');
    const out = await invokeConnectorForActor(
      actor,
      c.req.param('slug'),
      body.tool_name,
      body.arguments ?? {},
      body.warrant_token ?? c.req.header('x-archway-warrant') ?? undefined,
    );
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/validation-rules', async (c) => {
    const actor = c.get('actor');
    const rules = await v23.listValidationRules(actor, c.req.query('object_slug') || undefined);
    return c.json({ ok: true, rules });
  });

  app.post('/v1/validation-rules', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const rawName = String(body.name ?? '').trim();
    const rawSlug =
      typeof body.slug === 'string' && body.slug.trim()
        ? body.slug.trim()
        : rawName.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'custom_rule';
    const rule = await v23.upsertValidationRule(actor, {
      object_slug: String(body.object_slug ?? 'deal'),
      slug: rawSlug,
      name: rawName || rawSlug,
      description: typeof body.description === 'string' ? body.description : undefined,
      enabled: body.enabled !== false,
      conditions: (body.conditions ?? body.conditions_json ?? {}) as Record<string, unknown>,
      requirements: (body.requirements ?? body.requirements_json ?? {}) as Record<string, unknown>,
    });
    return c.json({ ok: true, rule }, 201);
  });

  app.delete('/v1/validation-rules/:id', async (c) => {
    const actor = c.get('actor');
    const out = await v23.deleteValidationRuleById(actor, c.req.param('id'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/formula-fields', async (c) => {
    const actor = c.get('actor');
    const fields = await v23.listFormulaFields(actor, c.req.query('object_slug') || undefined);
    return c.json({ ok: true, fields });
  });

  app.post('/v1/formula-fields', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const expr = String(body.expression ?? '').trim();
    try {
      parseFormulaExpression(expr);
    } catch (err) {
      throw new CrmDomainError(422, 'INVALID_FORMULA_EXPRESSION', err instanceof Error ? err.message : 'Invalid formula expression');
    }
    const field = await v23.upsertFormulaField(actor, {
      object_slug: String(body.object_slug ?? 'deal'),
      slug: String(body.slug ?? ''),
      label: String(body.label ?? body.slug ?? ''),
      description: typeof body.description === 'string' ? body.description : undefined,
      output_type: (body.output_type === 'currency' || body.output_type === 'text' || body.output_type === 'boolean'
        ? body.output_type
        : 'number'),
      expression: expr,
      enabled: body.enabled !== false,
    });
    return c.json({ ok: true, field }, 201);
  });

  app.delete('/v1/formula-fields/:id', async (c) => {
    const actor = c.get('actor');
    const out = await v23.deleteFormulaFieldById(actor, c.req.param('id'));
    return c.json({ ok: true, ...out });
  });

  app.get('/v1/meetings/prep', async (c) => {
    const actor = c.get('actor');
    const preps = await v23.listMeetingPreps(actor, {
      object_slug: c.req.query('object_slug') || undefined,
      record_id: c.req.query('record_id') || undefined,
      booking_id: c.req.query('booking_id') || undefined,
    });
    return c.json({
      ok: true,
      preps: preps.map((p) => ({ ...p, sources: p.kb_sources_json })),
    });
  });

  app.post('/v1/meetings/prep', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as {
      object_slug?: string;
      record_id?: string;
      booking_id?: string;
      title?: string;
    };
    const out = await generateMeetingPrepForActor(actor, {
      object_slug: String(body.object_slug ?? 'deal'),
      record_id: String(body.record_id ?? ''),
      booking_id: body.booking_id,
      title: body.title,
    });
    return c.json({ ok: true, ...out }, 201);
  });

  app.patch('/v1/meetings/prep/:id/correction', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json().catch(() => ({}))) as { correction?: string; section?: string };
    const text = String(body.correction ?? '').trim();
    if (!text) throw new CrmDomainError(422, 'INVALID_REQUEST', 'correction is required');
    const prep = await v23.saveMeetingPrepCorrection(actor, c.req.param('id'), {
      text,
      section: body.section ?? null,
    });
    return c.json({ ok: true, prep: { ...prep, sources: prep.kb_sources_json } });
  });

  app.post('/v1/playbooks/runs/:id/release', async (c) => {
    const actor = c.get('actor');
    const run = await v23.releaseHeldPlaybookRun(actor, c.req.param('id'));
    return c.json({ ok: true, run });
  });

  app.post('/v1/playbooks/runs/:id/dismiss', async (c) => {
    const actor = c.get('actor');
    const run = await v23.dismissHeldPlaybookRun(actor, c.req.param('id'));
    return c.json({ ok: true, run });
  });

  app.post('/v1/playbooks/runs/:id/retry', async (c) => {
    const actor = c.get('actor');
    const run = await v23.retryPlaybookRun(actor, c.req.param('id'));
    return c.json({ ok: true, run });
  });

  registerV24Routes(app, {
    repo: cfg.repo,
    rbacRepo: mcpRepo,
    v17,
    v23,
    v24,
    wave6,
    workerDeps,
    aiClient: cfg.ai,
    publicBaseUrl,
    appBaseUrl,
    trackingSecret: process.env.CRM_TRACKING_SECRET ?? webhookMasterSecret,
    slackMasterSigningSecret: process.env.CRM_SLACK_SIGNING_SECRET ?? webhookMasterSecret,
    buildAskSnapshot: buildAskSnapshotForActor,
    emitEvent: async (orgId, eventType, payload) => {
      await events.emit(orgId, eventType, payload);
    },
  });

  registerMailWebhookRoutes(app, {
    repo: cfg.repo,
    wave6,
    trackingSecret,
    replySigningSecret: cfg.replySigningSecret,
    resendWebhookSecret: cfg.resendWebhookSecret,
    emitEvent: async (orgId, eventType, payload) => {
      await events.emit(orgId, eventType, payload);
    },
  });

  registerMailBackfillRoutes(app, {
    phase2,
    backfill: mailboxBackfillRepo,
    configuredReplyToDomain,
    replySigningSecret: cfg.replySigningSecret,
    shadowEnabled: Boolean(shadow?.enabled),
    ledger: effectiveLedger,
    executeProbeSend: async (actor, mailboxId, opts) => {
      const sent = await executeMailboxSendForActor(actor, mailboxId, {
        toEmail: opts.toEmail,
        subject: opts.subject,
        text: opts.text,
        headers: opts.headers,
        idempotencyKey: opts.idempotencyKey,
        explicitAccessToken: opts.explicitAccessToken,
        persistPendingClaim: false,
      });
      return {
        provider: sent.provider,
        externalMessageId: sent.externalMessageId,
        rfcMessageId: sent.rfcMessageId,
        deliveryStatus: sent.classified.delivery_status,
        simulated: sent.classified.simulated,
      };
    },
    emitEvent: async (orgId, eventType, payload) => {
      await events.emit(orgId, eventType, payload);
    },
  });

  registerV25PipelineRoutes(app, {
    repo: cfg.repo,
    pipelines: pipelinesRepo,
    v23,
    wave6,
    events,
    ledger: effectiveLedger,
    isLocalLedger: Boolean(localLedger && !cfg.ledger),
    resolveActorPolicy,
  });

  registerGtmCompatRoutes(app, {
    v24,
    phase4,
    workerDeps,
    resolveActorPolicy,
    enrichmentFetch: cfg.enrichmentFetch,
  });

  registerCsvExportRoutes(app, { repo: cfg.repo, resolveActorPolicy });
  registerMigrationV2Routes(app, {
    repo: cfg.repo,
    migrationsV2: new CrmMigrationV2Repository(cfg.repo.pool, cfg.repo),
    events,
    ledger: effectiveLedger,
    isLocalLedger: Boolean(localLedger && !cfg.ledger),
  });
  registerOpsHealthRoutes(app, {
    pool: cfg.repo.pool,
    buyerEffectOutbox,
    drainBuyerEffectOutbox: buyerEffects.drainBuyerEffectOutbox,
    dispatchBuyerEffectByKey: buyerEffects.dispatchByKey,
  });
  registerSubscriptionRoutes(app, {
    pool: cfg.repo.pool,
    ledger: effectiveLedger,
    resolveActorPolicy,
    emitEvent: async (orgId, eventType, payload) => {
      await events.emit(orgId, eventType, payload);
    },
  });
  registerListsAndMergesRoutes(app, {
    pool: cfg.repo.pool,
    repo: cfg.repo,
    events,
    ledger: effectiveLedger,
    isLocalLedger: Boolean(localLedger && !cfg.ledger),
    resolveActorPolicy,
  });

  // =========================================================================
  // AGENT-SAFE MCP ENDPOINT (JSON-RPC 2.0)
  // =========================================================================

  app.post('/v1/mcp', async (c) => {
    const actor = c.get('actor');
    let rpc: JsonRpcRequest;
    try {
      rpc = (await c.req.json()) as JsonRpcRequest;
    } catch {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
        400,
      );
    }
    if (
      !rpc ||
      typeof rpc !== 'object' ||
      Array.isArray(rpc) ||
      rpc.jsonrpc !== '2.0' ||
      typeof rpc.method !== 'string'
    ) {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } },
        400,
      );
    }
    const response = await handleCrmMcpRequest(mcpRuntime, actor, rpc);
    if (response === null) {
      return c.body(null, 202);
    }
    return c.json(response);
  });

  return { app, events: emitter, drainBuyerEffectOutbox: buyerEffects.drainBuyerEffectOutbox };
}
