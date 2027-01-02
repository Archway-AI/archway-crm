import type { Context, Hono } from 'hono';
import type { EffectiveRolePolicy } from '@archwayai/crm-contracts';
import type { CrmConsoleAuthConfig } from '@archwayai/crm-contracts/server';
import type {
  ActorContext,
  CrmBuyerEffectOutboxRepository,
  CrmCoordinationRepository,
  CrmDealRoomRepository,
  CrmEnterpriseRepository,
  CrmEstateEvalRepository,
  CrmMailboxBackfillRepository,
  CrmOAuthVaultRepository,
  CrmPhase2Repository,
  CrmPhase4Repository,
  CrmPipelineAdminRepository,
  CrmRepository,
  CrmRestIdempotencyRepository,
  CrmRevenueRepository,
  CrmStandaloneAuthRepository,
  CrmV17Repository,
  CrmV20Repository,
  CrmV21WorkerRepository,
  CrmV22Repository,
  CrmV23Repository,
  CrmV24Repository,
  CrmWave6Repository,
  CrmWorkspaceRepository,
  LedgerDryRunFn,
  PipelineRbacScope,
} from '@archwayai/crm-db';
import type {
  CrmShadowConfig,
  ExternalCalendarAdapter,
  ExternalCalendarProvider,
  OAuthProviderConfig,
  OAuthProviderSlug,
  RepMailboxAdapter,
  RepMailboxProvider,
  TransactionalMailTransport,
} from '@archwayai/crm-mail';
import type {
  ActionLedgerPort,
  CrmMcpRuntime,
  PostgresLocalActionLedger,
} from '@archwayai/crm-mcp';
import type {
  ArchwayKbBridge,
  CrmAiClient,
  CrmWorkerDeps,
  OAuthTokenBroker,
  processProviderTranscript,
} from '@archwayai/crm-workers';
import type { createBuyerEffectDispatcher } from './buyer-effects.js';
import type { EventEmitterPort } from './events.js';
import type { RestIdempotencyRequestContext } from './idempotency-reconcile.js';
import type { RbacEnforcementDeps } from './mcp-rbac.js';
import type { RequestAuthMeta } from './standalone-auth.js';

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

export type ApiVariables = {
  actor: ActorContext;
  scimScopes?: string[];
  authMeta?: RequestAuthMeta;
  restIdempotency?: RestIdempotencyRequestContext;
};

export type ApiApp = Hono<{ Variables: ApiVariables }>;
export type ApiContext = Context<{ Variables: ApiVariables }>;

export type MaskedInboxThreads = Awaited<ReturnType<CrmWorkspaceRepository['listInboxThreads']>>;

export interface CrmAppMcpRuntime extends CrmMcpRuntime {
  listInboxThreads: (
    ctx: ActorContext,
    opts?: { limit?: number; cursor?: string | null; status?: string; assignee?: string },
  ) => Promise<MaskedInboxThreads>;
  getWorkerStatus: (ctx: ActorContext) => Promise<object>;
  manageCadenceRun: (
    ctx: ActorContext,
    input: { cadence_run_id: string; action: 'pause' | 'resume' | 'cancel'; reason?: string },
  ) => Promise<object>;
  listCaptureSuggestions: (
    ctx: ActorContext,
    opts?: { status?: 'pending' | 'accepted' | 'dismissed' | 'all'; limit?: number },
  ) => Promise<object>;
  scanAutoCapture: (
    ctx: ActorContext,
    opts?: { lookback_days?: number; limit?: number },
  ) => Promise<object>;
  resolveCaptureSuggestion: (
    ctx: ActorContext,
    input: {
      action: 'accept' | 'dismiss' | 'accept_batch';
      suggestion_id?: string;
      ids?: string[];
      min_confidence?: number;
    },
  ) => Promise<object>;
  runDealDeskAutopilot: (ctx: ActorContext, input: Record<string, unknown>) => Promise<object>;
  ingestProviderTranscript: (
    ctx: ActorContext,
    input: Record<string, unknown>,
  ) => Promise<
    ReturnType<typeof processProviderTranscript> & {
      created_memories: unknown[];
      queued_proposal: Record<string, unknown> | null;
    }
  >;
  getTranscriptWebhookConfig: (ctx: ActorContext, baseUrl?: string) => Promise<object>;
  listFilesystem: (
    ctx: ActorContext,
    opts?: { root?: string; scope?: string; query?: string },
  ) => Promise<object>;
  readFilesystem: (ctx: ActorContext, path: string) => Promise<object>;
}

export interface CrmAppContext {
  cfg: CrmApiConfig;
  phase2: CrmPhase2Repository;
  phase4: CrmPhase4Repository;
  wave6: CrmWave6Repository;
  shadow: CrmShadowConfig | undefined;
  mailTransport: TransactionalMailTransport;
  enterprise: CrmEnterpriseRepository;
  revenue: CrmRevenueRepository;
  workspace: CrmWorkspaceRepository;
  coordination: CrmCoordinationRepository;
  v17: CrmV17Repository;
  v20: CrmV20Repository;
  v21Worker: CrmV21WorkerRepository;
  v22: CrmV22Repository;
  v23: CrmV23Repository;
  v24: CrmV24Repository;
  pipelinesRepo: CrmPipelineAdminRepository;
  kbBridge: ArchwayKbBridge;
  configuredReplyToDomain: string | null;
  captureInternalDomains: string[];
  dealRoom: CrmDealRoomRepository;
  estateEvals: CrmEstateEvalRepository;
  oauthVault: CrmOAuthVaultRepository;
  mailboxBackfillRepo: CrmMailboxBackfillRepository;
  portalSecret: string;
  standaloneAuthSecret: string;
  webhookMasterSecret: string;
  commerceWebhookSecret: string;
  stripeWebhookSecret: string;
  portalsBaseUrl: string;
  publicBaseUrl: string;
  appBaseUrl: string;
  standaloneAuthRepo: CrmStandaloneAuthRepository | null;
  localLedger: PostgresLocalActionLedger | null;
  effectiveLedger: ActionLedgerPort | undefined;
  mailboxAdapters: Partial<Record<RepMailboxProvider, RepMailboxAdapter>>;
  oauthBroker: OAuthTokenBroker;
  hasLivePostgresPool: boolean;
  restIdempotency: CrmRestIdempotencyRepository | null;
  idempotencyStaleInProgressMs: number;
  idempotencyHeartbeatMs: number;
  publicRateLimitRpm: number;
  emitter: EventEmitterPort;
  events: EventEmitterPort;
  buyerEffectOutbox: CrmBuyerEffectOutboxRepository;
  buyerEffects: ReturnType<typeof createBuyerEffectDispatcher>;
  trackingSecret: string;
  workerDeps: CrmWorkerDeps;
  ledgerDryRun: LedgerDryRunFn | undefined;
  rbacDeps: RbacEnforcementDeps;
  mcpRepo: CrmRepository;
  resolveActorPolicy: (actor: ActorContext) => Promise<EffectiveRolePolicy>;
  buildDealRbacScope: (actor: ActorContext, policy: EffectiveRolePolicy) => PipelineRbacScope;
  notifyAndBroadcast: (
    actor: ActorContext,
    input: Parameters<CrmV20Repository['createNotification']>[1],
  ) => Promise<Awaited<ReturnType<CrmV20Repository['createNotification']>> | null>;
  resolveOrigin: (rawUrl: string, headers: Headers) => string;
  readonly mcpRuntime: CrmAppMcpRuntime;
}
