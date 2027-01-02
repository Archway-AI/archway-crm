/** Sends one API request. Path and query are already encoded. */
export type PlatformExtendedRequest = <T>(
  method: string,
  path: string,
  body?: unknown,
  opts?: { idempotencyKey?: string },
) => Promise<T>;

export type IdempotencyKeyOption = string | { idempotencyKey?: string };

function resolveIdemOpts(idempotencyKeyOrOpts?: IdempotencyKeyOption): { idempotencyKey?: string } | undefined {
  if (typeof idempotencyKeyOrOpts === 'string') {
    const trimmed = idempotencyKeyOrOpts.trim();
    return trimmed ? { idempotencyKey: trimmed } : undefined;
  }
  const trimmed = idempotencyKeyOrOpts?.idempotencyKey?.trim();
  return trimmed ? { idempotencyKey: trimmed } : undefined;
}

export interface PipelineBoardOptions {
  pipeline?: string;
  stage_limit?: number;
  sort?: 'amount_desc' | 'updated_desc';
  owner_id?: string;
  q?: string;
  rotting_only?: boolean;
}

const seg = encodeURIComponent;

function withQuery(
  path: string,
  params: Record<string, string | number | boolean | null | undefined>,
): string {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) qs.set(key, String(value));
  }
  const q = qs.toString();
  return q ? `${path}?${q}` : path;
}

export function createPlatformExtendedSdkMethods(req: PlatformExtendedRequest) {
  return {
    // -- Auth, standalone users & Action Ledger warrants ------------------
    getAuthMe: () => req<Record<string, unknown>>('GET', '/v1/auth/me'),
    listStandaloneUsers: () =>
      req<Record<string, unknown>>('GET', '/v1/auth/standalone/users'),
    createStandaloneUser: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/auth/standalone/users', input),
    listPendingWarrants: (opts: { status?: string; limit?: number } = {}) =>
      req<Record<string, unknown>>(
        'GET',
        withQuery('/v1/warrants/pending', { status: opts.status, limit: opts.limit }),
      ),
    getWarrant: (actionId: string) =>
      req<Record<string, unknown>>('GET', `/v1/warrants/${seg(actionId)}`),
    approveWarrant: (actionId: string) =>
      req<Record<string, unknown>>('POST', `/v1/warrants/${seg(actionId)}/approve`, {}),
    rejectWarrant: (actionId: string, input: { reason?: string } = {}) =>
      req<Record<string, unknown>>('POST', `/v1/warrants/${seg(actionId)}/reject`, input),

    // -- Config, briefing, metadata & pipeline boards ---------------------
    getConfig: () => req<Record<string, unknown>>('GET', '/v1/config'),
    putConfig: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('PUT', '/v1/config', input),
    getTodayBriefing: () => req<Record<string, unknown>>('GET', '/v1/today'),
    getMetadata: () => req<Record<string, unknown>>('GET', '/v1/metadata'),
    getPipelineBoard: (opts: PipelineBoardOptions = {}) =>
      req<Record<string, unknown>>(
        'GET',
        withQuery('/v1/pipelines/board', {
          pipeline: opts.pipeline,
          stage_limit: opts.stage_limit,
          sort: opts.sort,
          owner_id: opts.owner_id,
          q: opts.q,
          rotting_only: opts.rotting_only,
        }),
      ),
    getPipelineBoardBySlug: (slug: string, opts: Omit<PipelineBoardOptions, 'pipeline'> = {}) =>
      req<Record<string, unknown>>(
        'GET',
        withQuery(`/v1/pipelines/${seg(slug)}/board`, {
          stage_limit: opts.stage_limit,
          sort: opts.sort,
          owner_id: opts.owner_id,
          q: opts.q,
          rotting_only: opts.rotting_only,
        }),
      ),
    requestDealStageApproval: (dealId: string, input: Record<string, unknown>) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/deals/${seg(dealId)}/request-stage-approval`,
        input,
      ),

    // -- Records upsert, history, email, docs, enrichment & links ---------
    upsertRecord: (
      objectSlug: string,
      uniqueField: string,
      value: string,
      input: Record<string, unknown>,
    ) =>
      req<Record<string, unknown>>(
        'PUT',
        `/v1/objects/${seg(objectSlug)}/upsert/${seg(uniqueField)}/${seg(value)}`,
        input,
      ),
    batchUpsertRecords: (objectSlug: string, input: Record<string, unknown>) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/objects/${seg(objectSlug)}/batch/upsert`,
        input,
      ),
    getRecordHistory: (
      objectSlug: string,
      recordId: string,
      opts: { field?: string } = {},
    ) =>
      req<Record<string, unknown>>(
        'GET',
        withQuery(`/v1/objects/${seg(objectSlug)}/records/${seg(recordId)}/history`, {
          field: opts.field,
        }),
      ),
    composeRecordEmail: (
      objectSlug: string,
      recordId: string,
      input: Record<string, unknown>,
      idempotencyKeyOrOpts?: IdempotencyKeyOption,
    ) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/objects/${seg(objectSlug)}/records/${seg(recordId)}/compose-email`,
        input,
        resolveIdemOpts(idempotencyKeyOrOpts),
      ),
    listRecordDocuments: (objectSlug: string, recordId: string) =>
      req<Record<string, unknown>>(
        'GET',
        `/v1/objects/${seg(objectSlug)}/records/${seg(recordId)}/documents`,
      ),
    attachRecordDocument: (
      objectSlug: string,
      recordId: string,
      input: Record<string, unknown>,
    ) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/objects/${seg(objectSlug)}/records/${seg(recordId)}/documents`,
        input,
      ),
    enrichRecord: (
      objectSlug: string,
      recordId: string,
      input: Record<string, unknown> = {},
    ) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/objects/${seg(objectSlug)}/records/${seg(recordId)}/enrich`,
        input,
      ),
    executeComposite: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/composite', input),
    createRecordLink: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/records/links', input),
    deleteRecordLink: (linkId: string) =>
      req<Record<string, unknown>>('DELETE', `/v1/records/links/${seg(linkId)}`),
    createActivity: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/activities', input),
    createTask: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/tasks', input),
    updateTask: (taskId: string, patch: Record<string, unknown>) =>
      req<Record<string, unknown>>('PATCH', `/v1/tasks/${seg(taskId)}`, patch),

    // -- Bulk imports & lead routing --------------------------------------
    runBulkJob: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/bulk/jobs', input),
    importCsv: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/bulk/csv', input),
    importCsvChunked: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/bulk/csv/chunked', input),
    listCsvImportManifests: (
      opts: {
        object_slug?: string;
        file_sha256?: string;
        unique_field?: string;
        limit?: number;
      } = {},
    ) =>
      req<Record<string, unknown>>(
        'GET',
        withQuery('/v1/bulk/csv/manifests', {
          object_slug: opts.object_slug,
          file_sha256: opts.file_sha256,
          unique_field: opts.unique_field,
          limit: opts.limit,
        }),
      ),
    rollbackCsvImportManifest: (manifestId: string, input: Record<string, unknown> = {}) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/bulk/csv/manifests/${seg(manifestId)}/rollback`,
        input,
      ),
    importMigrate: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/import/migrate', input),
    routeInboundLead: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/routing/inbound', input),

    // -- Quotes, CPQ catalog, FX rates, quotas & analytics ----------------
    createQuote: (dealId: string, input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', `/v1/deals/${seg(dealId)}/quotes`, input),
    decideQuote: (quoteId: string, input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', `/v1/quotes/${seg(quoteId)}/decide`, input),
    issueQuote: (
      quoteId: string,
      input: Record<string, unknown> = {},
      idempotencyKeyOrOpts?: IdempotencyKeyOption,
    ) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/quotes/${seg(quoteId)}/issue`,
        input,
        resolveIdemOpts(idempotencyKeyOrOpts),
      ),
    listQuoteSigners: (quoteId: string) =>
      req<Record<string, unknown>>('GET', `/v1/quotes/${seg(quoteId)}/signers`),
    updateDealMilestone: (
      dealId: string,
      milestoneId: string,
      patch: Record<string, unknown>,
    ) =>
      req<Record<string, unknown>>(
        'PATCH',
        `/v1/deals/${seg(dealId)}/milestones/${seg(milestoneId)}`,
        patch,
      ),
    listProducts: () => req<Record<string, unknown>>('GET', '/v1/products'),
    createProduct: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/products', input),
    listPriceBooks: () => req<Record<string, unknown>>('GET', '/v1/price-books'),
    createPriceBook: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/price-books', input),
    previewQuotePrice: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/quotes/price-preview', input),
    listFxRates: () => req<Record<string, unknown>>('GET', '/v1/fx-rates'),
    upsertFxRate: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('PUT', '/v1/fx-rates', input),
    upsertForecastQuota: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('PUT', '/v1/forecast/quotas', input),
    recordDealAttribution: (dealId: string, input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', `/v1/deals/${seg(dealId)}/attribution`, input),
    getWebFunnelAnalytics: () =>
      req<Record<string, unknown>>('GET', '/v1/analytics/web-funnel'),
    capturePipelineSnapshot: (input: Record<string, unknown> = {}) =>
      req<Record<string, unknown>>('POST', '/v1/analytics/snapshots', input),
    getPipelineWaterfall: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/analytics/pipeline-waterfall', input),
    reorderReportWidgets: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('PUT', '/v1/reports/widgets/reorder', input),
    previewDashboardDigest: (slug: string) =>
      req<Record<string, unknown>>(
        'GET',
        `/v1/reports/dashboards/${seg(slug)}/preview-digest`,
      ),

    // -- Mailboxes, calendars, cadences, starter packs & portal tokens ----
    listMailboxes: () => req<Record<string, unknown>>('GET', '/v1/mailboxes'),
    createMailbox: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/mailboxes', input),
    connectImapMailbox: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/mailboxes/imap', input),
    syncMailbox: (mailboxId: string, input: Record<string, unknown> = {}) =>
      req<Record<string, unknown>>('POST', `/v1/mailboxes/${seg(mailboxId)}/sync`, input),
    sendMailboxEmail: (mailboxId: string, input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', `/v1/mailboxes/${seg(mailboxId)}/send`, input),
    listCalendars: () => req<Record<string, unknown>>('GET', '/v1/calendars'),
    upsertCalendar: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('PUT', '/v1/calendars', input),
    listCadences: () => req<Record<string, unknown>>('GET', '/v1/cadences'),
    enrollCadence: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/cadences/enroll', input),
    advanceCadence: (cadenceId: string) =>
      req<Record<string, unknown>>('POST', `/v1/cadences/${seg(cadenceId)}/advance`, {}),
    listStarterPacks: () =>
      req<Record<string, unknown>>('GET', '/v1/workspace/starter-packs'),
    applyStarterPack: (packId: string) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/workspace/starter-packs/${seg(packId)}/apply`,
        {},
      ),
    listPortalTokens: (opts: { kind?: string } = {}) =>
      req<Record<string, unknown>>(
        'GET',
        withQuery('/v1/portals/tokens', { kind: opts.kind }),
      ),
    revokePortalToken: (tokenId: string) =>
      req<Record<string, unknown>>('DELETE', `/v1/portals/tokens/${seg(tokenId)}`),

    // -- NL filter, memories, Apollo, webhooks, workers & ops health ------
    compileNlFilter: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/nl-filter', input),
    listMemories: (
      opts: {
        object_slug?: string;
        record_id?: string;
        category?: string;
        limit?: number;
      } = {},
    ) =>
      req<Record<string, unknown>>(
        'GET',
        withQuery('/v1/memory', {
          object_slug: opts.object_slug,
          record_id: opts.record_id,
          category: opts.category,
          limit: opts.limit,
        }),
      ),
    createMemory: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/memory', input),
    searchApolloProspects: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/enrichment/apollo/search', input),
    enrichApolloProspects: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/enrichment/apollo/enrich', input),
    listWebhooks: () => req<Record<string, unknown>>('GET', '/v1/webhooks'),
    createWebhook: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/webhooks', input),
    updateWebhook: (webhookId: string, patch: Record<string, unknown>) =>
      req<Record<string, unknown>>('PATCH', `/v1/webhooks/${seg(webhookId)}`, patch),
    deleteWebhook: (webhookId: string) =>
      req<Record<string, unknown>>('DELETE', `/v1/webhooks/${seg(webhookId)}`),
    listWebhookDeliveries: (
      opts: { subscription_id?: string; status?: string; limit?: number } = {},
    ) =>
      req<Record<string, unknown>>(
        'GET',
        withQuery('/v1/webhooks/deliveries', {
          subscription_id: opts.subscription_id,
          status: opts.status,
          limit: opts.limit,
        }),
      ),
    replayWebhookDelivery: (deliveryId: string) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/webhooks/deliveries/${seg(deliveryId)}/replay`,
        {},
      ),
    testWebhook: (webhookId: string) =>
      req<Record<string, unknown>>('POST', `/v1/webhooks/${seg(webhookId)}/test`, {}),
    listSlackDeliveries: (opts: { limit?: number } = {}) =>
      req<Record<string, unknown>>(
        'GET',
        withQuery('/v1/integrations/slack/deliveries', { limit: opts.limit }),
      ),
    listWorkerSpecs: () => req<Record<string, unknown>>('GET', '/v1/workers/specs'),
    runRottingSweep: (input: Record<string, unknown> = {}) =>
      req<Record<string, unknown>>('POST', '/v1/workers/rotting-sweep', input),
    getDeliveryHealth: (opts: { stale_claim_ms?: number; limit?: number } = {}) =>
      req<Record<string, unknown>>(
        'GET',
        withQuery('/v1/ops/delivery-health', {
          stale_claim_ms: opts.stale_claim_ms,
          limit: opts.limit,
        }),
      ),
    resolveCadenceDispatch: (
      runId: string,
      stepIndex: number | string,
      input: Record<string, unknown>,
    ) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/ops/delivery-health/cadence-dispatches/${seg(runId)}/${seg(String(stepIndex))}/resolve`,
        input,
      ),
    retryBuyerOutboxItem: (effectKey: string) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/ops/delivery-health/buyer-outbox/${seg(effectKey)}/retry`,
        {},
      ),
    confirmBuyerOutboxSent: (effectKey: string, input: Record<string, unknown>) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/ops/delivery-health/buyer-outbox/${seg(effectKey)}/confirm-sent`,
        input,
      ),
    confirmQuoteDeliverySent: (quoteId: string, input: Record<string, unknown>) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/ops/delivery-health/quotes/${seg(quoteId)}/confirm-sent`,
        input,
      ),
    releaseQuoteDeliveryForRetry: (quoteId: string, input: Record<string, unknown> = {}) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/ops/delivery-health/quotes/${seg(quoteId)}/release-for-retry`,
        input,
      ),
    confirmOutboundMailDeliverySent: (
      intentKey: string,
      input: Record<string, unknown>,
      idempotencyKeyOrOpts?: IdempotencyKeyOption,
    ) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/ops/delivery-health/outbound-mail/${seg(intentKey)}/confirm-sent`,
        input,
        resolveIdemOpts(idempotencyKeyOrOpts),
      ),
    releaseOutboundMailDeliveryForRetry: (
      intentKey: string,
      input: Record<string, unknown>,
      idempotencyKeyOrOpts?: IdempotencyKeyOption,
    ) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/ops/delivery-health/outbound-mail/${seg(intentKey)}/release-for-retry`,
        input,
        resolveIdemOpts(idempotencyKeyOrOpts),
      ),

    // -- Agent principals, proposals, evals, filesystem, playbooks & quotas
    listAgentPrincipals: () =>
      req<Record<string, unknown>>('GET', '/v1/agents/principals'),
    createAgentPrincipal: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/agents/principals', input),
    updateAgentPrincipal: (principalId: string, patch: Record<string, unknown>) =>
      req<Record<string, unknown>>(
        'PATCH',
        `/v1/agents/principals/${seg(principalId)}`,
        patch,
      ),
    triggerAgentKillSwitch: (input: Record<string, unknown> = {}) =>
      req<Record<string, unknown>>('POST', '/v1/agents/kill-switch', input),
    classifyReply: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/agents/classify-reply', input),
    ingestTranscript: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('POST', '/v1/agents/transcript', input),
    getAgentBrief: (objectSlug: string, recordId: string) =>
      req<Record<string, unknown>>(
        'GET',
        `/v1/agents/brief/${seg(objectSlug)}/${seg(recordId)}`,
      ),
    inferMagicFields: (objectSlug: string, recordId: string) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/agents/magic-fields/${seg(objectSlug)}/${seg(recordId)}`,
        {},
      ),
    listAgentProposals: (opts: { status?: string; limit?: number } = {}) =>
      req<Record<string, unknown>>(
        'GET',
        withQuery('/v1/agent-proposals', { status: opts.status, limit: opts.limit }),
      ),
    decideAgentProposal: (proposalId: string, input: Record<string, unknown>) =>
      req<Record<string, unknown>>(
        'POST',
        `/v1/agent-proposals/${seg(proposalId)}/decide`,
        input,
      ),
    runAgentEvalSuite: (input: Record<string, unknown> = {}) =>
      req<Record<string, unknown>>('POST', '/v1/agents/eval', input),
    getBackfillJob: (jobId: string) =>
      req<Record<string, unknown>>('GET', `/v1/agents/backfill-jobs/${seg(jobId)}`),
    renameFilesystemPath: (path: string, input: Record<string, unknown>) => {
      const clean = path.replace(/^\/+/, '');
      if (!clean) {
        throw new Error('Invalid filesystem path');
      }
      const segments = clean.split('/');
      if (segments.some((part) => !part || part === '.' || part === '..')) {
        throw new Error(`Invalid filesystem path: ${path}`);
      }
      const encoded = segments.map((part) => seg(part)).join('/');
      return req<Record<string, unknown>>('PATCH', `/v1/filesystem/${encoded}`, input);
    },
    listPlaybooks: (opts: { limit?: number } = {}) =>
      req<Record<string, unknown>>('GET', withQuery('/v1/playbooks', { limit: opts.limit })),
    getAdminQuotas: () => req<Record<string, unknown>>('GET', '/v1/admin/quotas'),
    updateAdminQuotas: (input: Record<string, unknown>) =>
      req<Record<string, unknown>>('PUT', '/v1/admin/quotas', input),
  };
}
