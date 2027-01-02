import { Hono } from 'hono';
import {
  getObjectRule,
  resolveEffectiveRolePolicy,
  type EffectiveRolePolicy,
} from '@archwayai/crm-contracts';
import {
  CrmBuyerEffectOutboxRepository,
  CrmCoordinationRepository,
  CrmDealRoomRepository,
  CrmEnterpriseRepository,
  CrmEstateEvalRepository,
  CrmMailboxBackfillRepository,
  CrmMigrationV2Repository,
  CrmOAuthVaultRepository,
  CrmPhase2Repository,
  CrmPhase4Repository,
  CrmPipelineAdminRepository,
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
  DEFAULT_REST_IDEMPOTENCY_HEARTBEAT_MS,
  DEFAULT_REST_IDEMPOTENCY_STALE_IN_PROGRESS_MS,
  isLivePostgresPool,
  type ActorContext,
  type LedgerDryRunFn,
  type PipelineRbacScope,
} from '@archwayai/crm-db';
import {
  CloudflareBccAdapter,
  GmailWorkspaceAdapter,
  isConfiguredReplyToDomain,
  Microsoft365GraphAdapter,
  ShadowSinkMailTransport,
  wrapShadowRepMailboxAdapter,
  type RepMailboxAdapter,
  type RepMailboxProvider,
  type TransactionalMailTransport,
} from '@archwayai/crm-mail';
import { PostgresLocalActionLedger, type ActionLedgerPort } from '@archwayai/crm-mcp';
import { ArchwayKbBridge, OAuthTokenBroker, type CrmWorkerDeps } from '@archwayai/crm-workers';
import type { ApiVariables, CrmApiConfig, CrmAppContext, CrmAppMcpRuntime } from './app-context.js';
import { createBuyerEffectDispatcher } from './buyer-effects.js';
import { ConnectionsEventEmitter, type EventEmitterPort } from './events.js';
import { registerMailWebhookRoutes } from './mail-webhooks.js';
import { createRbacEnforcedRepo } from './mcp-rbac.js';
import {
  registerAuthAndIdempotencyMiddleware,
  registerErrorHandler,
  registerGlobalMiddleware,
  registerPublicDiscoveryRoutes,
} from './middleware/auth-and-idempotency.js';
import { registerCsvExportRoutes } from './routes-export.js';
import { registerGtmCompatRoutes } from './routes-gtm-compat.js';
import { registerListsAndMergesRoutes } from './routes-lists-merges.js';
import { registerMailBackfillRoutes } from './routes-mail-backfill.js';
import { registerMigrationV2Routes } from './routes-migrations-v2.js';
import { registerOpsHealthRoutes } from './routes-ops-health.js';
import { registerSubscriptionRoutes } from './routes-subscriptions.js';
import { registerV24Routes } from './routes-v24.js';
import { registerV25PipelineRoutes } from './routes-v25-pipelines.js';
import {
  registerAgentAndGovernanceRoutes,
  registerMcpEndpointRoute,
} from './routes/agent-and-governance.js';
import { registerGtmRoutes } from './routes/gtm.js';
import { registerMailboxesAndInboxRoutes } from './routes/mailboxes-and-inbox.js';
import { registerPortalsAndWorkspaceRoutes } from './routes/portals-and-workspace.js';
import { registerQuotesAndDealRoomRoutes } from './routes/quotes-and-deal-room.js';
import { registerRecordsRoutes } from './routes/records.js';
import { registerRevenueAndAnalyticsRoutes } from './routes/revenue-and-analytics.js';
import { buildAskSnapshotForActor } from './services/grounded-ask.js';
import { executeMailboxSendForActor } from './services/mailbox-sync.js';
import { createCrmMcpRuntime } from './services/mcp-runtime.js';
import {
  createResolveOrigin,
  parseIdempotencyTimingMs,
  wireEventHooks,
} from './services/workspace-helpers.js';
import { registerStandaloneAuthAndWarrantRoutes } from './standalone-auth.js';

export type { CrmApiConfig };

export function createCrmApp(cfg: CrmApiConfig) {
  const app = new Hono<{ Variables: ApiVariables }>();
  registerGlobalMiddleware(app);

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
      [cfg.mailFrom?.split('@')[1]?.trim().toLowerCase(), configuredReplyToDomain].filter(
        (d): d is string => Boolean(d),
      ),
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
  const hasLivePostgresPool = isLivePostgresPool(cfg.repo.pool);
  const restIdempotency = hasLivePostgresPool
    ? new CrmRestIdempotencyRepository(cfg.repo.pool)
    : null;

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
  const resolveOrigin = createResolveOrigin(cfg.publicBaseUrl);

  let mcpRuntime!: CrmAppMcpRuntime;
  const appCtx: CrmAppContext = {
    cfg,
    phase2,
    phase4,
    wave6,
    shadow,
    mailTransport,
    enterprise,
    revenue,
    workspace,
    coordination,
    v17,
    v20,
    v21Worker,
    v22,
    v23,
    v24,
    pipelinesRepo,
    kbBridge,
    configuredReplyToDomain,
    captureInternalDomains,
    dealRoom,
    estateEvals,
    oauthVault,
    mailboxBackfillRepo,
    portalSecret,
    standaloneAuthSecret,
    webhookMasterSecret,
    commerceWebhookSecret,
    stripeWebhookSecret,
    portalsBaseUrl,
    publicBaseUrl,
    appBaseUrl,
    standaloneAuthRepo,
    localLedger,
    effectiveLedger,
    mailboxAdapters,
    oauthBroker,
    hasLivePostgresPool,
    restIdempotency,
    idempotencyStaleInProgressMs,
    idempotencyHeartbeatMs,
    publicRateLimitRpm,
    emitter,
    events,
    buyerEffectOutbox,
    buyerEffects,
    trackingSecret,
    workerDeps,
    ledgerDryRun,
    rbacDeps,
    mcpRepo,
    resolveActorPolicy,
    buildDealRbacScope,
    notifyAndBroadcast,
    resolveOrigin,
    get mcpRuntime() {
      return mcpRuntime;
    },
  };
  mcpRuntime = createCrmMcpRuntime(appCtx);

  wireEventHooks(appCtx);
  registerErrorHandler(app);
  registerPublicDiscoveryRoutes(app, appCtx);
  registerAuthAndIdempotencyMiddleware(app, appCtx);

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

  // Core domain route registrars (registration order preserves middleware & path precedence)
  registerRecordsRoutes(app, appCtx);
  registerQuotesAndDealRoomRoutes(app, appCtx);
  registerPortalsAndWorkspaceRoutes(app, appCtx);
  registerMailboxesAndInboxRoutes(app, appCtx);
  registerGtmRoutes(app, appCtx);
  registerRevenueAndAnalyticsRoutes(app, appCtx);
  registerAgentAndGovernanceRoutes(app, appCtx);

  // Wave 12 / v24 / v25 modular route registrars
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
    buildAskSnapshot: (ctx, input) => buildAskSnapshotForActor(appCtx, ctx, input),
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
      const sent = await executeMailboxSendForActor(appCtx, actor, mailboxId, {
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

  registerMcpEndpointRoute(app, appCtx);

  return { app, events: emitter, drainBuyerEffectOutbox: buyerEffects.drainBuyerEffectOutbox };
}
