import {
  applyReadFieldMask,
  assertFieldWriteAllowed,
  assertObjectAccess,
  collectFilterFields,
  type EffectiveRolePolicy,
  evaluateFormulaFieldsForRecord,
  evaluateValidationRules,
  filterAndMaskHybridSearchHits,
  filterAndMaskInboxThreads,
  filterAndMaskRevenueReport,
  type FormulaFieldDefinition,
  getObjectRule,
  matchesRowScope,
  RbacDeniedError,
  type ValidationRuleDefinition,
} from '@archwayai/crm-contracts';
import {
  type ActorContext,
  assertChannelPolicyAllowed,
  CrmCoordinationRepository,
  CrmDealRoomRepository,
  CrmDomainError,
  CrmPipelineAdminRepository,
  CrmRevenueRepository,
  CrmV17Repository,
  CrmV24Repository,
  CrmWave6Repository,
  CrmWorkspaceRepository,
  simulateCrmAction,
  type UserMemoryKind,
} from '@archwayai/crm-db';
import {
  applyFieldBackfillProposals,
  assembleMeetingBrief,
  buildDealAlertSlackBlocks,
  buildMeetingPrepSlackBlocks,
  cancelRepCadenceRun,
  CRM_BUILTIN_PLAYBOOKS,
  CRM_WORKFLOW_SPECS,
  deriveOrgTranscriptWebhookSecret,
  dispatchSlackMessage,
  embedTexts,
  enrichRecordWithOrgPolicy,
  enrollRepCadence,
  evaluateTerritoryRules,
  type InboxCopilotTone,
  indexOrgSemanticCorpus,
  type KbDeclineCode,
  listPlaybookRuns,
  pauseRepCadenceRun,
  processInboundReplyIntent,
  processProviderTranscript,
  recomputeOrgRelationshipScores,
  resumeRepCadenceRun,
  runAskV24,
  runBatchEnrichment,
  runFieldBackfillJob,
  runPricingObjectionAutopilot,
  runStaleDealRescueAutopilot,
  scanOrgAutoCaptureSuggestions,
  TRANSCRIPT_PROVIDERS,
  type TranscriptProvider,
  validateSsoProviderUrls,
} from '@archwayai/crm-workers';
import type { CrmAppContext, CrmAppMcpRuntime } from '../app-context.js';
import { storeClip } from '../clipper.js';
import { buildWave12McpRuntime } from '../mcp-wave12-runtime.js';
import { buildCrmOpenApiSpec } from '../openapi.js';
import { approvalCard } from '../slack-decision.js';
import { buildAskSnapshotForActor, runGroundedAskForActor } from './grounded-ask.js';
import {
  addInboxThreadNoteForActor,
  draftInboxCopilotForActor,
  runMailboxSyncForActor,
  updateInboxThreadStateForActor,
} from './mailbox-sync.js';
import {
  buildIntegrationsSnapshot,
  discoverConnectorForActor,
  flattenWorkspacePolicy,
  formatAgentSettingsForUi,
  formatCapturePolicyForUi,
  generateMeetingPrepForActor,
  invokeConnectorForActor,
  restoreDeletedRecordForActor,
  restoreExcludedActivityForActor,
} from './workspace-helpers.js';

export function createCrmMcpRuntime(appCtx: CrmAppContext): CrmAppMcpRuntime {
  const {
    appBaseUrl,
    captureInternalDomains,
    cfg,
    configuredReplyToDomain,
    coordination,
    dealRoom,
    effectiveLedger,
    enterprise,
    estateEvals,
    events,
    kbBridge,
    ledgerDryRun,
    mailTransport,
    mailboxBackfillRepo,
    mcpRepo,
    phase2,
    pipelinesRepo,
    portalSecret,
    portalsBaseUrl,
    publicBaseUrl,
    resolveActorPolicy,
    revenue,
    shadow,
    v17,
    v20,
    v21Worker,
    v22,
    v23,
    v24,
    wave6,
    webhookMasterSecret,
    workerDeps,
    workspace,
  } = appCtx;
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
  const mcpRuntime: CrmAppMcpRuntime = {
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
    getIntegrationsStatus: (ctx: ActorContext) => buildIntegrationsSnapshot(appCtx, ctx),
    syncMailbox: (ctx: ActorContext, mailboxId: string) => runMailboxSyncForActor(appCtx, ctx, mailboxId),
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
    ) => runGroundedAskForActor(appCtx, ctx, input),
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
    ) => updateInboxThreadStateForActor(appCtx, ctx, threadKey, input),
    addInboxThreadNote: async (
      ctx: ActorContext,
      threadKey: string,
      input: { body_text: string; author_name?: string },
    ) => addInboxThreadNoteForActor(appCtx, ctx, threadKey, input),
    draftInboxCopilotReply: async (
      ctx: ActorContext,
      threadKey: string,
      input: { tone?: InboxCopilotTone; instruction?: string },
    ) => draftInboxCopilotForActor(appCtx, ctx, threadKey, input),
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
      return restoreDeletedRecordForActor(appCtx, ctx, input.object_slug, input.record_id);
    },
    manageCapturePolicy: async (
      ctx: ActorContext,
      input: { action: 'get_policy' | 'list_exclusions' | 'restore_exclusion'; mailbox_key?: string; exclusion_id?: string },
    ) => {
      if (input.action === 'get_policy') return formatCapturePolicyForUi(await v23.getCapturePolicy(ctx, input.mailbox_key));
      if (input.action === 'list_exclusions') return { exclusions: await v23.listExcludedActivities(ctx) };
      if (!input.exclusion_id) throw new CrmDomainError(422, 'INVALID_REQUEST', 'exclusion_id is required');
      return restoreExcludedActivityForActor(appCtx, ctx, input.exclusion_id);
    },
    invokeMcpConnector: async (
      ctx: ActorContext,
      input: { action: 'list' | 'discover' | 'invoke'; connector_slug?: string; tool_name?: string; arguments?: Record<string, unknown>; warrant_token?: string },
    ) => {
      if (input.action === 'list') return { connectors: await v23.listMcpConnectors(ctx) };
      if (!input.connector_slug) throw new CrmDomainError(422, 'INVALID_REQUEST', 'connector_slug is required');
      if (input.action === 'discover') return discoverConnectorForActor(appCtx, ctx, input.connector_slug);
      if (!input.tool_name) throw new CrmDomainError(422, 'INVALID_REQUEST', 'tool_name is required');
      return invokeConnectorForActor(appCtx, ctx, input.connector_slug, input.tool_name, input.arguments ?? {}, input.warrant_token);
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
    ) => generateMeetingPrepForActor(appCtx, ctx, input),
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
  
    askV2: async (ctx: ActorContext, input: Parameters<NonNullable<import('@archwayai/crm-mcp').CrmMcpV24Runtime['askV2']>>[1]) => {
      const startedAt = performance.now();
      const [snapshot, existing, policy] = await Promise.all([
        buildAskSnapshotForActor(appCtx, ctx, {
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
              appBaseUrl: appBaseUrl,
            })
          : buildDealAlertSlackBlocks({
              headline: input.headline,
              body_markdown: input.body_markdown,
              object_slug: input.related_object_slug,
              record_id: input.related_record_id,
              appBaseUrl: appBaseUrl,
            });
      const delivery = await dispatchSlackMessage({ v24, appBaseUrl: appBaseUrl }, ctx, {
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
      const delivery = await dispatchSlackMessage({ v24, appBaseUrl: appBaseUrl }, ctx, {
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
          appBaseUrl: appBaseUrl,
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
  
  };
  return mcpRuntime;
}
