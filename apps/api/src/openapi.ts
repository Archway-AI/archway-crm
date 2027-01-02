import { buildDomainComponentSchemas } from './openapi-domain-schemas.js';
import {
  acceptPublicQuoteSchema,
  agentProposalKindSchema,
  apolloProspectEnrichRequestSchema,
  apolloProspectSearchRequestSchema,
  applyFieldBackfillJobSchema,
  askPipelineProposalSchema,
  askRequestV24Schema,
  batchUpsertRequestSchema,
  cdpCohortSyncRequestSchema,
  chunkedCsvIngestRequestSchema,
  claimAgentLeaseSchema,
  classifyReplyRequestSchema,
  clipperUpsertRequestSchema,
  commercePaymentWebhookSchema,
  commitMigrationV2JobRequestSchema,
  composeRecordEmailSchema,
  compositeRequestSchema,
  createAbmRoomRequestSchema,
  createAccountMemorySchema,
  createActivityRequestSchema,
  createAgentPrincipalSchema,
  createAttributionTouchSchema,
  createBulkJobRequestSchema,
  createDealDocumentSchema,
  createFieldBackfillJobSchema,
  createLinkRequestSchema,
  createMailboxRequestSchema,
  createMigrationV2JobRequestSchema,
  createPipelineRequestSchema,
  createPipelineStageRequestSchema,
  createPortalTokenRequestSchema,
  createPriceBookSchema,
  createProductSchema,
  createQuoteRequestSchema,
  createSavedViewSchema,
  createSubscriptionRequestSchema,
  createSubscriptionRevisionRequestSchema,
  createTaskRequestSchema,
  createWebhookSubscriptionSchema,
  crmConfigPackSchema,
  csvBulkRequestSchema,
  customAnalyticsQuerySchema,
  customRolePolicySchema,
  dealOutcomeReturnStrokeSchema,
  decideAgentProposalRequestSchema,
  deletePipelineRequestSchema,
  deletePipelineStageRequestSchema,
  enrichBatchRequestSchema,
  enrichRecordRequestSchema,
  enrichmentPolicyUpsertSchema,
  enrollCadenceRequestSchema,
  estateCommerceOrderSyncSchema,
  estateHelpdeskTicketSchema,
  estateSubscriptionRenewalSchema,
  gtmCaptureRequestSchema,
  gtmConfigBundleSchema,
  gtmScoringPolicySchema,
  hybridSearchRequestSchema,
  inboundBccWebhookSchema,
  inboundLeadRouteRequestSchema,
  inboundReplyWebhookSchema,
  listEntryRequestSchema,
  logAgentRunSchema,
  mailboxLimitsUpdateSchema,
  mergeRecordsRequestSchema,
  migrationImportRequestSchema,
  nlFilterRequestSchema,
  patchListEntryValuesRequestSchema,
  pipelineWaterfallRequestSchema,
  planMigrationV2JobRequestSchema,
  portalBrandingSchema,
  priceQuotePreviewSchema,
  publicBookingSubmitSchema,
  publicLeadFormSubmitSchema,
  publicPricingEstimatorSubmitSchema,
  publicQuoteCheckoutSchema,
  publicQuoteDocumentSubmitSchema,
  publicTrackerIngestSchema,
  queueAgentProposalRequestSchema,
  recordLayoutUpsertSchema,
  reindexEmbeddingsRequestSchema,
  releaseAgentLeaseSchema,
  reorderReportWidgetsSchema,
  replacePipelineStagesRequestSchema,
  reportDashboardUpsertSchema,
  reportWidgetV24UpsertSchema,
  rollbackMigrationV2JobRequestSchema,
  runShadowEvalSchema,
  scimTokenCreateSchema,
  scimUserUpsertSchema,
  sendMailboxEmailRequestSchema,
  simulateActionRequestSchema,
  slackConnectionUpsertSchema,
  slackNotifyRequestSchema,
  ssoProviderUpsertSchema,
  stageMigrationV2ChunkRequestSchema,
  syncMailboxRequestSchema,
  teamUpsertSchema,
  territoryRuleUpsertSchema,
  transcriptIngestRequestSchema,
  transferDealPipelineRequestSchema,
  undoRecordMergeRequestSchema,
  updateAgentPrincipalSchema,
  updateListSchemaRequestSchema,
  updatePipelineRequestSchema,
  updatePipelineStageRequestSchema,
  updateQuotasRequestSchema,
  updateTaskRequestSchema,
  updateWebhookSubscriptionSchema,
  uploadDealDocumentSchema,
  upsertCalendarConnectionSchema,
  upsertEmailTemplateSchema,
  upsertFxRateSchema,
  upsertPlaybookRuleSchema,
  upsertRepQuotaSchema,
  viewColumnsConfigSchema,
} from '@archwayai/crm-contracts';

type OpenApiSchema = Record<string, unknown>;
type OpenApiParam = Record<string, unknown>;
type OpenApiOperation = Record<string, unknown>;
type OpenApiPathItem = Record<string, OpenApiOperation>;

function isZodOptionalOrDefault(schema: unknown): boolean {
  let cur = schema as { _def?: Record<string, unknown> } | null | undefined;
  let guard = 0;
  while (cur && typeof cur === 'object' && cur._def && guard < 12) {
    guard += 1;
    const typeName = cur._def.typeName;
    if (typeName === 'ZodOptional' || typeName === 'ZodDefault') return true;
    if (typeName === 'ZodNullable') {
      cur = cur._def.innerType as { _def?: Record<string, unknown> };
      continue;
    }
    if (typeName === 'ZodEffects' || typeName === 'ZodPreprocess') {
      cur = cur._def.schema as { _def?: Record<string, unknown> };
      continue;
    }
    if (typeName === 'ZodPipeline') {
      cur = cur._def.in as { _def?: Record<string, unknown> };
      continue;
    }
    break;
  }
  return false;
}

function zodToOpenApiSchema(schema: unknown, depth = 0): OpenApiSchema {
  if (depth > 12 || !schema || typeof schema !== 'object' || !('_def' in schema)) {
    return { type: 'object', additionalProperties: true };
  }
  const def = (schema as { _def: Record<string, unknown> })._def;
  const typeName = def.typeName as string | undefined;

  switch (typeName) {
    case 'ZodOptional':
      return zodToOpenApiSchema(def.innerType, depth + 1);
    case 'ZodDefault': {
      const inner = zodToOpenApiSchema(def.innerType, depth + 1);
      const defaultFn = def.defaultValue as (() => unknown) | undefined;
      if (typeof defaultFn === 'function') {
        const val = defaultFn();
        if (val !== undefined && typeof val !== 'function') {
          return { ...inner, default: val };
        }
      }
      return inner;
    }
    case 'ZodNullable': {
      const inner = zodToOpenApiSchema(def.innerType, depth + 1);
      if (typeof inner.type === 'string') {
        return { ...inner, type: [inner.type, 'null'] };
      }
      if (Array.isArray(inner.type)) {
        return inner.type.includes('null') ? inner : { ...inner, type: [...inner.type, 'null'] };
      }
      return { anyOf: [inner, { type: 'null' }] };
    }
    case 'ZodEffects':
    case 'ZodPreprocess':
      return zodToOpenApiSchema(def.schema, depth + 1);
    case 'ZodPipeline': {
      const inSchema = zodToOpenApiSchema(def.in, depth + 1);
      if (Object.keys(inSchema).length === 0 && def.out) {
        return zodToOpenApiSchema(def.out, depth + 1);
      }
      return inSchema;
    }
    case 'ZodString': {
      const out: OpenApiSchema = { type: 'string' };
      const checks = (def.checks as Array<Record<string, unknown>> | undefined) ?? [];
      for (const ch of checks) {
        if (ch.kind === 'min' && typeof ch.value === 'number') out.minLength = ch.value;
        else if (ch.kind === 'max' && typeof ch.value === 'number') out.maxLength = ch.value;
        else if (ch.kind === 'length' && typeof ch.value === 'number') {
          out.minLength = ch.value;
          out.maxLength = ch.value;
        } else if (ch.kind === 'email') out.format = 'email';
        else if (ch.kind === 'uuid') out.format = 'uuid';
        else if (ch.kind === 'url') out.format = 'uri';
        else if (ch.kind === 'datetime') out.format = 'date-time';
        else if (ch.kind === 'regex' && ch.regex instanceof RegExp) out.pattern = ch.regex.source;
      }
      return out;
    }
    case 'ZodNumber': {
      const out: OpenApiSchema = { type: 'number' };
      const checks = (def.checks as Array<Record<string, unknown>> | undefined) ?? [];
      for (const ch of checks) {
        if (ch.kind === 'int') out.type = 'integer';
        else if (ch.kind === 'min' && typeof ch.value === 'number') out.minimum = ch.value;
        else if (ch.kind === 'max' && typeof ch.value === 'number') out.maximum = ch.value;
      }
      return out;
    }
    case 'ZodBoolean':
      return { type: 'boolean' };
    case 'ZodEnum':
      return { type: 'string', enum: Array.isArray(def.values) ? [...def.values] : [] };
    case 'ZodLiteral': {
      const v = def.value;
      const t = typeof v;
      if (t === 'string' || t === 'number' || t === 'boolean') {
        return { type: t, const: v };
      }
      return { const: v };
    }
    case 'ZodArray': {
      const out: OpenApiSchema = {
        type: 'array',
        items: zodToOpenApiSchema(def.type, depth + 1),
      };
      const minLength = (def.minLength as { value?: number } | null)?.value;
      const maxLength = (def.maxLength as { value?: number } | null)?.value;
      if (typeof minLength === 'number') out.minItems = minLength;
      if (typeof maxLength === 'number') out.maxItems = maxLength;
      return out;
    }
    case 'ZodRecord':
      return {
        type: 'object',
        additionalProperties: zodToOpenApiSchema(def.valueType, depth + 1),
      };
    case 'ZodObject': {
      const shapeFn = def.shape as (() => Record<string, unknown>) | Record<string, unknown>;
      const shape = typeof shapeFn === 'function' ? shapeFn() : shapeFn;
      const properties: Record<string, OpenApiSchema> = {};
      const required: string[] = [];
      for (const [key, fieldSchema] of Object.entries(shape ?? {})) {
        properties[key] = zodToOpenApiSchema(fieldSchema, depth + 1);
        if (!isZodOptionalOrDefault(fieldSchema)) {
          required.push(key);
        }
      }
      const out: OpenApiSchema = { type: 'object', properties };
      if (required.length > 0) out.required = required;
      if (def.unknownKeys === 'passthrough') out.additionalProperties = true;
      return out;
    }
    case 'ZodUnion': {
      const options = Array.isArray(def.options) ? def.options : [];
      return { anyOf: options.map((opt) => zodToOpenApiSchema(opt, depth + 1)) };
    }
    case 'ZodDiscriminatedUnion': {
      const options = Array.isArray(def.options)
        ? def.options
        : def.options instanceof Map
          ? Array.from(def.options.values())
          : [];
      return { oneOf: options.map((opt) => zodToOpenApiSchema(opt, depth + 1)) };
    }
    case 'ZodUnknown':
      return {};
    default:
      return { type: 'object', additionalProperties: true };
  }
}

const UUID_PATH_PARAMS = new Set(['id', 'dealId', 'quoteId', 'milestoneId', 'docId', 'prepId', 'recordId']);

function extractPathParams(routePath: string, overrides?: OpenApiParam[]): OpenApiParam[] {
  const byName = new Map<string, OpenApiParam>();
  for (const match of routePath.matchAll(/\{([A-Za-z0-9_]+)\}/g)) {
    const name = match[1]!;
    const schema: OpenApiSchema = UUID_PATH_PARAMS.has(name)
      ? { type: 'string', format: 'uuid' }
      : { type: 'string' };
    byName.set(name, { name, in: 'path', required: true, schema });
  }
  const extra: OpenApiParam[] = [];
  for (const param of overrides ?? []) {
    if (param.in === 'path' && typeof param.name === 'string') {
      byName.set(param.name, param);
    } else {
      extra.push(param);
    }
  }
  return [...byName.values(), ...extra];
}

function buildComponentSchemas(): Record<string, OpenApiSchema> {
  const obj = (
    properties: Record<string, OpenApiSchema>,
    opts: { required?: string[]; additionalProperties?: boolean } = {},
  ): OpenApiSchema => ({
    type: 'object',
    ...(opts.required?.length ? { required: opts.required } : {}),
    properties,
    ...(opts.additionalProperties === false ? { additionalProperties: false } : {}),
  });
  const anyObj: OpenApiSchema = { type: 'object', additionalProperties: true };
  const anyArr: OpenApiSchema = { type: 'array', items: anyObj };
  const strArr: OpenApiSchema = { type: 'array', items: { type: 'string' } };
  const ref = (name: string): OpenApiSchema => ({ $ref: `#/components/schemas/${name}` });
  const arrRef = (name: string): OpenApiSchema => ({ type: 'array', items: ref(name) });
  const nullableRef = (name: string): OpenApiSchema => ({ anyOf: [ref(name), { type: 'null' }] });
  const intMap: OpenApiSchema = { type: 'object', additionalProperties: { type: 'integer' } };
  const envelope = (extraProps: Record<string, OpenApiSchema>, required: string[] = ['ok']): OpenApiSchema =>
    obj({ ok: { type: 'boolean' }, ...extraProps }, { required, additionalProperties: true });
  const reqEnv = (extraProps: Record<string, OpenApiSchema>, requiredKeys?: string[]): OpenApiSchema =>
    envelope(extraProps, ['ok', ...(requiredKeys ?? Object.keys(extraProps))]);

  return {
    // -----------------------------------------------------------------------
    // Reusable Domain Component Schemas
    // -----------------------------------------------------------------------
    ...buildDomainComponentSchemas(),

    // -----------------------------------------------------------------------
    // Response Envelopes
    // -----------------------------------------------------------------------
    OpenApiDocument: obj(
      {
        openapi: { type: 'string' },
        info: obj(
          {
            title: { type: 'string' },
            version: { type: 'string' },
            summary: { type: 'string' },
            description: { type: 'string' },
          },
          { required: ['title', 'version'], additionalProperties: true },
        ),
        paths: { type: 'object', additionalProperties: ref('OpenApiPathItemDoc') },
        components: ref('OpenApiComponentsDoc'),
        servers: arrRef('OpenApiServerDoc'),
        tags: arrRef('OpenApiTagDoc'),
      },
      { required: ['openapi', 'info', 'paths'], additionalProperties: true },
    ),
    AgentCardDocument: obj(
      {
        schema: { type: 'string' },
        protocol: { type: 'string' },
        name: { type: 'string' },
        version: { type: 'string' },
        license: { type: 'string' },
        description: { type: 'string' },
        endpoints: ref('AgentCardEndpoints'),
        authentication: ref('AgentCardAuth'),
        capabilities: ref('AgentCardCapabilities'),
        autonomy_rungs: ref('AgentCardAutonomyRungs'),
        client_profiles: { type: 'object', additionalProperties: ref('AgentCardClientProfile') },
        safety_invariants: strArr,
      },
      {
        required: ['schema', 'protocol', 'name', 'version', 'endpoints', 'authentication', 'capabilities'],
        additionalProperties: true,
      },
    ),
    ExtensionManifestDocument: obj(
      {
        schema: { type: 'string' },
        appSlug: { type: 'string' },
        version: { type: 'string' },
        title: { type: 'string' },
        description: { type: 'string' },
        triggers: arrRef('ExtensionCatalogItem'),
        queries: arrRef('ExtensionCatalogItem'),
        actions: arrRef('ExtensionCatalogItem'),
        pickers: arrRef('ExtensionCatalogItem'),
      },
      {
        required: ['schema', 'appSlug', 'version', 'title', 'triggers', 'queries', 'actions'],
        additionalProperties: true,
      },
    ),
    ExtensionTemplatesResponse: reqEnv({ templates: arrRef('ExtensionTemplateRecord') }),
    ErrorEnvelope: obj(
      {
        ok: { type: 'boolean', const: false },
        error: obj(
          {
            code: { type: 'string' },
            message: { type: 'string' },
            retryable: { type: 'boolean' },
            details: anyObj,
            remediation: obj(
              {
                action: { type: 'string' },
                suggested_tool: { type: 'string' },
                hint: { type: 'string' },
              },
              { required: ['action', 'hint'], additionalProperties: true },
            ),
          },
          { required: ['code', 'message'] },
        ),
      },
      { required: ['ok', 'error'] },
    ),
    HealthEnvelope: envelope(
      {
        service: { type: 'string' },
        version: { type: 'string' },
        ai: ref('AiMeta'),
        oauth: ref('IntegrationsOAuthConfig'),
        shadow_mode: { type: 'boolean' },
      },
      ['ok', 'service', 'version', 'ai', 'oauth'],
    ),
    MetadataEnvelope: envelope(
      {
        objects: arrRef('ObjectDefinitionRecord'),
        pipelines: arrRef('PipelineRecord'),
        relations: arrRef('RelationDefinitionRecord'),
        lists: arrRef('ListRecord'),
      },
      ['ok', 'objects', 'pipelines', 'relations', 'lists'],
    ),
    RecordEnvelope: envelope(
      {
        record: ref('RecordItem'),
        redirectedFrom: { type: ['string', 'null'] },
      },
      ['ok', 'record'],
    ),
    RecordArchiveResponse: envelope(
      {
        archived: ref('RecordItem'),
      },
      ['ok', 'archived'],
    ),
    RecordRestoreResponse: envelope(
      {
        restored: { type: 'boolean' },
        record: ref('RecordItem'),
      },
      ['ok', 'restored'],
    ),
    RecordMergeResponse: envelope(
      {
        merge_id: { type: 'string', format: 'uuid' },
        winnerId: { type: 'string', format: 'uuid' },
        loserId: { type: 'string', format: 'uuid' },
        redirectRecorded: { type: 'boolean' },
        appliedFields: strArr,
        undoable: { type: 'boolean' },
        merged_at: { type: 'string', format: 'date-time' },
        repointed: ref('MergeRepointCounts'),
      },
      ['ok', 'winnerId', 'loserId', 'redirectRecorded', 'appliedFields'],
    ),
    RecordMergeHistoryResponse: reqEnv({ merges: arrRef('MergeSnapshotItem') }),
    UndoRecordMergeResponse: reqEnv({
      snapshot_id: { type: 'string', format: 'uuid' },
      merge_id: { type: 'string', format: 'uuid' },
      status: { type: 'string', const: 'undone' },
      object_slug: { type: 'string' },
      winner_id: { type: 'string', format: 'uuid' },
      loser_id: { type: 'string', format: 'uuid' },
      restored_winner: { type: 'boolean' },
      restored_loser: { type: 'boolean' },
      restored_links_count: { type: 'integer' },
      restored_counts: ref('MergeRestoredCounts'),
      compliance_preserved: { type: 'boolean' },
      already_undone: { type: 'boolean' },
      conflicts: strArr,
    }),
    ClipperUpsertResponse: reqEnv({
      company: nullableRef('CompanyRecord'),
      person: nullableRef('PersonRecord'),
      enrichment: nullableRef('EnrichmentResultRecord'),
      origin_bucket: { type: 'string' },
      origin_locked: { type: 'boolean' },
    }),
    RecordQueryCursor: obj(
      {
        sort_value: { type: ['string', 'number', 'boolean', 'null'] },
        record_id: { type: 'string', format: 'uuid' },
      },
      { required: ['sort_value', 'record_id'], additionalProperties: false },
    ),
    ListEnvelope: envelope(
      {
        rows: arrRef('RecordItem'),
        nextCursor: { anyOf: [{ $ref: '#/components/schemas/RecordQueryCursor' }, { type: 'null' }] },
      },
      ['ok', 'rows', 'nextCursor'],
    ),
    Record360Envelope: envelope(
      {
        object: ref('ObjectDefinitionRecord'),
        record: ref('RecordItem'),
        links: arrRef('RecordLink'),
        related: ref('Record360Related'),
        quotes: arrRef('QuoteRecord'),
        activities: arrRef('ActivityRecord'),
        tasks: arrRef('TaskRecord'),
        history: arrRef('RecordHistoryEntry'),
        memories: arrRef('AccountMemoryRecord'),
        documents: arrRef('DocumentRecord'),
      },
      ['ok', 'record', 'links', 'activities', 'tasks', 'history'],
    ),
    HistoryEnvelope: envelope(
      {
        history: arrRef('RecordHistoryEntry'),
      },
      ['ok', 'history'],
    ),
    DuplicateCandidatesEnvelope: envelope(
      {
        object_slug: { type: 'string' },
        count: { type: 'integer' },
        candidates: arrRef('DuplicateCandidate'),
      },
      ['ok', 'object_slug', 'count', 'candidates'],
    ),
    BatchUpsertEnvelope: envelope(
      {
        coalescedInputCount: { type: 'integer', minimum: 0 },
        results: arrRef('BatchUpsertResultItem'),
        created: { type: 'integer' },
        updated: { type: 'integer' },
        records: arrRef('RecordItem'),
      },
      ['ok', 'coalescedInputCount', 'results'],
    ),
    CompositeEnvelope: reqEnv({
      results: { type: 'object', additionalProperties: ref('CompositeOpResult') },
    }),
    LinkCreateResponse: reqEnv({ link: ref('RecordLink') }),
    LinkDeleteResponse: reqEnv({ id: { type: 'string', format: 'uuid' }, deleted: { type: 'boolean' } }),
    DeletedFlagResponse: reqEnv({ deleted: { type: 'boolean' } }),
    RevokedFlagResponse: reqEnv({ revoked: { type: 'boolean' } }),
    RemovedFlagResponse: reqEnv({ removed: { type: 'boolean' } }),
    DeletedItemsResponse: reqEnv({ items: arrRef('DeletedRecordItem') }),
    ViewsListResponse: reqEnv({ views: arrRef('SavedViewRecord') }),
    ViewItemResponse: reqEnv({ view: ref('SavedViewRecord') }),
    ViewColumnsResponse: reqEnv({ slug: { type: 'string' }, columns_config: ref('ViewColumnsConfig') }),
    RecordLayoutResponse: reqEnv({ object_slug: { type: 'string' }, layout: nullableRef('RecordLayoutConfig') }),
    ListsResponse: reqEnv({ lists: arrRef('ListRecord') }),
    ListItemResponse: reqEnv({ list: ref('ListRecord') }),
    ListEntriesResponse: reqEnv({ list: ref('ListRecord'), entries: arrRef('ListEntry') }),
    ListEntryPatchResponse: reqEnv({ list: ref('ListRecord'), entry: ref('ListEntry') }),
    DocumentsListResponse: reqEnv({ documents: arrRef('DocumentRecord') }),
    DocumentItemResponse: reqEnv({ document: ref('DocumentRecord') }),
    RelationshipScoreResponse: reqEnv({ relationship: nullableRef('RelationshipScoreRecord') }),
    RelationshipScoresListResponse: reqEnv({ scores: arrRef('RelationshipScoreRecord') }),
    RelationshipRecomputeResponse: reqEnv({
      companies_scored: { type: 'integer' },
      people_scored: { type: 'integer' },
      deals_scored: { type: 'integer' },
      top_relationships: arrRef('RelationshipScoreRecord'),
    }),
    EnrichmentPolicyResponse: reqEnv({ policy: ref('EnrichmentPolicyRecord') }),
    RecordEnrichResponse: reqEnv({ enrichment: ref('EnrichmentResultRecord') }),
    EnrichBatchResponse: reqEnv({
      processed: { type: 'integer' },
      succeeded: { type: 'integer' },
      failed: { type: 'integer' },
      results: arrRef('EnrichmentResultRecord'),
    }),
    PipelineItemResponse: reqEnv({ pipeline: ref('PipelineRecord') }),
    PipelineStageUpdateResponse: reqEnv({ pipeline: ref('PipelineRecord'), weakening: ref('PipelineStageWeakening') }),
    PipelineDeleteResponse: reqEnv({ pipeline_slug: { type: 'string' } }),
    TransferDealPipelineResponse: reqEnv({
      deal: ref('DealRecord'),
      from_pipeline_slug: { type: 'string' },
      from_stage_slug: { type: 'string' },
      to_pipeline_slug: { type: 'string' },
      to_stage_slug: { type: 'string' },
    }),
    ApplyPipelineProposalResponse: reqEnv({ applied: { type: 'boolean' }, pipeline: ref('PipelineRecord') }),
    StageApprovalResponse: reqEnv({
      status: { type: 'string', enum: ['approved', 'pending_approval'] },
      actionId: { type: 'string' },
    }),
    MilestonesListResponse: reqEnv({ milestones: arrRef('MilestoneRecord') }),
    MilestoneItemResponse: reqEnv({ milestone: ref('MilestoneRecord') }),
    CommentsListResponse: reqEnv({ comments: arrRef('CommentRecord') }),
    CommentItemResponse: reqEnv({ comment: ref('CommentRecord') }),
    ProductsListResponse: reqEnv({ products: arrRef('ProductRecord') }),
    ProductItemResponse: reqEnv({ product: ref('ProductRecord') }),
    PriceBooksListResponse: reqEnv({ price_books: arrRef('PriceBookRecord') }),
    PriceBookItemResponse: reqEnv({ price_book: ref('PriceBookRecord') }),
    QuotePricePreviewResponse: reqEnv({ pricing: ref('QuotePricingPreview') }),
    FxRatesListResponse: reqEnv({ fx_rates: arrRef('FxRateRecord') }),
    FxRateItemResponse: reqEnv({ fx_rate: ref('FxRateRecord') }),
    CatalogBootstrapResponse: reqEnv({
      products: arrRef('ProductRecord'),
      price_books: arrRef('PriceBookRecord'),
      fx_rates: arrRef('FxRateRecord'),
      calendars: arrRef('CalendarRecord'),
    }),
    AttributionTouchResponse: reqEnv({ touch: ref('AttributionTouchRecord') }),
    AttributionReportResponse: reqEnv({ attribution: ref('AttributionReport') }),
    WebFunnelResponse: reqEnv({ funnel: nullableRef('WebFunnelReport') }),
    RenewalRadarResponse: reqEnv({ renewals: nullableRef('RenewalRadarReport') }),
    SubscriptionsListResponse: reqEnv({
      subscriptions: arrRef('SubscriptionRecord'),
      next_cursor: { type: ['string', 'null'] },
      total_count: { type: 'integer', minimum: 0 },
    }),
    SubscriptionDetailResponse: reqEnv({
      subscription: ref('SubscriptionRecord'),
      revisions: arrRef('SubscriptionRevision'),
    }),
    SubscriptionWriteResponse: reqEnv({
      subscription: ref('SubscriptionRecord'),
      revision: ref('SubscriptionRevision'),
    }),
    SaasMetricsResponse: reqEnv({
      metrics: ref('SaasMetricsReport'),
    }),
    CreateSubscriptionRequest: {
      ...zodToOpenApiSchema(createSubscriptionRequestSchema),
      properties: {
        ...((zodToOpenApiSchema(createSubscriptionRequestSchema).properties as Record<string, unknown>) ?? {}),
        warrant_token: {
          type: 'string',
          description: 'Pre-verified Action Ledger war_v1 warrant required for agent-triggered subscription creation.',
        },
      },
    },
    CreateSubscriptionRevisionRequest: {
      ...zodToOpenApiSchema(createSubscriptionRevisionRequestSchema),
      properties: {
        ...((zodToOpenApiSchema(createSubscriptionRevisionRequestSchema).properties as Record<string, unknown>) ?? {}),
        warrant_token: {
          type: 'string',
          description: 'Pre-verified Action Ledger war_v1 warrant required for agent-triggered subscription revisions.',
        },
      },
    },
    PipelineWaterfallResponse: reqEnv({ waterfall: ref('PipelineWaterfallReport') }),
    ExecutiveDigestResponse: reqEnv({
      digest: ref('ExecutiveDigestReport'),
      webhook_status: { type: 'string' },
      webhooks_dispatched: { type: 'boolean' },
    }),
    EvidenceDropResponse: reqEnv({ evidence_drop: ref('EvidenceDropReport') }),
    ReportWidgetsListResponse: reqEnv({ widgets: arrRef('ReportWidgetRecord') }),
    ReportWidgetItemResponse: reqEnv({ widget: ref('ReportWidgetRecord') }),
    CustomAnalyticsQueryResponse: reqEnv({ result: ref('CustomAnalyticsResult') }),
    DashboardsListResponse: reqEnv({ dashboards: arrRef('ReportDashboardRecord') }),
    DashboardItemResponse: reqEnv({ dashboard: ref('ReportDashboardRecord') }),
    OriginBucketsResponse: reqEnv({ origin_buckets: ref('OriginBucketReport'), catalog: arrRef('OriginBucketCatalogItem') }),
    RevivalRadarResponse: reqEnv({ revival_radar: ref('RevivalRadarReport') }),
    ThreadingGapsResponse: reqEnv({ threading_gaps: ref('ThreadingGapsReport') }),
    QueuedProposalsBatchResponse: reqEnv({
      queued: { type: 'integer', minimum: 0 },
      skipped: { type: 'integer', minimum: 0 },
      eligible_count: { type: 'integer', minimum: 0 },
    }),
    ImapMailboxConnectResponse: reqEnv({
      sealed: { type: 'boolean' },
      binding_ref: { type: 'string' },
      mailbox: ref('MailboxRecord'),
    }),
    MailboxItemResponse: reqEnv(
      {
        mailbox: ref('MailboxRecord'),
        bcc_address: { type: ['string', 'null'] },
      },
      ['mailbox'],
    ),
    MailboxQuotaResponse: reqEnv({ quota: ref('MailboxQuotaRecord') }),
    MailboxBackfillStartResponse: reqEnv({ created: { type: 'boolean' }, job: ref('BackfillJob') }),
    MailboxBackfillStatusResponse: reqEnv({
      mailbox_id: { type: 'string', format: 'uuid' },
      job: nullableRef('BackfillJob'),
      recent_jobs: arrRef('BackfillJob'),
    }),
    MailboxBackfillJobResponse: reqEnv({
      mailbox_id: { type: 'string', format: 'uuid' },
      job: ref('BackfillJob'),
    }),
    MailboxReplyRoutingResponse: reqEnv({
      mailbox_id: { type: 'string', format: 'uuid' },
      probe_id: { type: ['string', 'null'] },
      status: { type: 'string' },
      mode: { type: 'string', enum: ['signed_reply_domain', 'mailbox_sync_monitored'] },
      config_ok: { type: 'boolean' },
      signing_ok: { type: 'boolean' },
      outbound_ok: { type: 'boolean' },
      inbound_verified: { type: 'boolean' },
      remediation_steps: strArr,
      probe: nullableRef('MailboxReplyProbe'),
    }),
    EmailTrackingStatsResponse: reqEnv({ stats: arrRef('EmailTrackingStatItem') }),
    EmailTrackingEventResponse: reqEnv({ event: ref('EmailTrackingEventRecord') }),
    CalendarsListResponse: reqEnv({ calendars: arrRef('CalendarRecord') }),
    CalendarItemResponse: reqEnv({ calendar: ref('CalendarRecord') }),
    CadencesListResponse: reqEnv({ runs: arrRef('CadenceRunRecord'), health: ref('CadenceHealthSummary') }),
    CadenceBatchPreviewResponse: reqEnv({
      template_id: { type: 'string' },
      template_revision: { type: 'string' },
      assigned: strArr,
      skipped: arrRef('CadenceSkipItem'),
    }),
    CadenceBatchEnrollResponse: reqEnv({
      cadence_slug: { type: 'string' },
      enrolled_count: { type: 'integer' },
      skipped_count: { type: 'integer' },
      enrolled: arrRef('CadenceRunRecord'),
      skipped: arrRef('CadenceSkipItem'),
    }),
    CadenceRunItemResponse: reqEnv({ run: ref('CadenceRunRecord') }),
    SequenceTemplatesListResponse: reqEnv({
      templates: arrRef('EmailTemplateRecord'),
      automated_outbound_interlocked: { type: 'boolean' },
    }),
    TemplatesListResponse: reqEnv({ templates: arrRef('EmailTemplateRecord') }),
    TemplateItemResponse: reqEnv({ template: ref('EmailTemplateRecord') }),
    InboxNotesListResponse: reqEnv({ notes: arrRef('InboxNoteRecord') }),
    PortalTokensListResponse: reqEnv({
      portals: arrRef('PortalTokenRecord'),
      portals_base_url: { type: 'string' },
      api_base_url: { type: 'string' },
    }),
    AuthUsersListResponse: reqEnv({ users: arrRef('StandaloneUserRecord') }),
    AuthUserItemResponse: reqEnv({ user: ref('StandaloneUserRecord') }),
    AgentPrincipalsListResponse: reqEnv({ principals: arrRef('AgentPrincipal') }),
    AgentPrincipalCreateResponse: reqEnv({ principal: ref('AgentPrincipal'), api_key: { type: 'string' } }),
    AgentPrincipalItemResponse: reqEnv({ principal: ref('AgentPrincipal') }),
    AgentKillSwitchResponse: reqEnv({ killed_count: { type: 'integer' }, killed_slugs: strArr }),
    SimulationResponse: reqEnv({ simulation: ref('SimulationReport') }),
    AgentBriefResponse: reqEnv({ brief: ref('AgentBriefReport') }),
    AgentLeasesListResponse: reqEnv({ leases: arrRef('AgentLeaseRecord') }),
    AgentLeaseItemResponse: reqEnv({ lease: ref('AgentLeaseRecord') }),
    AgentLeaseReleaseResponse: reqEnv({ released: { type: 'boolean' } }),
    AgentRunsListResponse: reqEnv({ runs: arrRef('AgentRunRecord') }),
    AgentRunItemResponse: reqEnv({ run: ref('AgentRunRecord') }),
    AgentEvalRunsListResponse: reqEnv({ runs: arrRef('AgentEvalRunRecord') }),
    AgentEvalRunItemResponse: reqEnv({ run: ref('AgentEvalRunRecord') }),
    AgentEvalReportResponse: reqEnv({ report: ref('AgentEvalReport') }),
    AskHistoryResponse: reqEnv({ sessions: arrRef('AskTurnRecord') }),
    AskExecuteResponse: reqEnv({
      action_id: { type: 'string' },
      mode: { type: 'string' },
      status: { type: 'string' },
      summary: { type: 'string' },
      result: nullableRef('ExecutionReceipt'),
    }),
    AskBootstrapResponse: reqEnv({
      threads: arrRef('AskThreadRecord'),
      active_thread: nullableRef('AskThreadRecord'),
      backfill_jobs: arrRef('FieldBackfillJob'),
      embedding_stats: ref('EmbeddingStats'),
    }),
    AskThreadsListResponse: reqEnv({ threads: arrRef('AskThreadRecord') }),
    AskThreadDetailResponse: reqEnv({ thread: ref('AskThreadRecord'), turns: arrRef('AskTurnRecord') }),
    AskV2Response: reqEnv({
      session_id: { type: 'string' },
      thread: ref('AskThreadRecord'),
      turn: ref('AskTurnRecord'),
      answer_markdown: { type: 'string' },
    }),
    AskApplySchemaResponse: reqEnv({
      object_slug: { type: 'string' },
      field_slug: { type: 'string' },
      applied: ref('ObjectDefinitionRecord'),
      backfill_job: nullableRef('FieldBackfillJob'),
    }),
    BackfillJobsListResponse: reqEnv({ jobs: arrRef('FieldBackfillJob') }),
    BackfillJobItemResponse: reqEnv({ job: ref('FieldBackfillJob') }),
    EmbeddingStatsResponse: reqEnv({ stats: ref('EmbeddingStats') }),
    SemanticSearchResponse: reqEnv({
      query: { type: 'string' },
      embedding_model: { type: 'string' },
      dimensions: { type: 'integer' },
      used_api: { type: 'boolean' },
      hits: arrRef('SemanticChunkHit'),
    }),
    MemoriesListResponse: reqEnv({ memories: arrRef('AccountMemoryRecord') }),
    MemoryItemResponse: reqEnv({ memory: ref('AccountMemoryRecord') }),
    CaptureExclusionsListResponse: reqEnv({ exclusions: arrRef('CaptureExclusionRecord') }),
    MeetingPrepsListResponse: reqEnv({ preps: arrRef('MeetingPrepRecord') }),
    MeetingPrepItemResponse: reqEnv({ prep: ref('MeetingPrepRecord') }),
    NotificationsListResponse: reqEnv({ notifications: arrRef('NotificationRecord'), unread_count: { type: 'integer' } }),
    PlaybooksListResponse: reqEnv({ playbooks: arrRef('PlaybookRecord'), runs: arrRef('PlaybookRunRecord') }),
    RulesListResponse: reqEnv({ rules: arrRef('RuleRecord') }),
    RuleItemResponse: reqEnv({ rule: ref('RuleRecord') }),
    FormulaFieldsListResponse: reqEnv({ fields: arrRef('FormulaFieldRecord') }),
    FormulaFieldItemResponse: reqEnv({ field: ref('FormulaFieldRecord') }),
    GovernancePoliciesResponse: reqEnv({ policy: ref('WorkspacePolicy'), policies: arrRef('GovernancePolicyRecord') }),
    AgentSettingsResponse: reqEnv({ settings: ref('AgentSettingsRecord') }),
    RbacPoliciesListResponse: reqEnv({ policies: arrRef('RbacPolicyRecord') }),
    RbacPolicyItemResponse: reqEnv({ policy: ref('RbacPolicyRecord') }),
    QuotasResponse: reqEnv({ quotas: ref('QuotasRecord') }),
    TeamsListResponse: reqEnv({ teams: arrRef('TeamRecord') }),
    TeamItemResponse: reqEnv({ team: ref('TeamRecord') }),
    TerritoryEvaluationResponse: reqEnv({ evaluation: ref('TerritoryEvaluationReport') }),
    SsoProvidersListResponse: reqEnv({ providers: arrRef('SsoProviderRecord') }),
    SsoProviderItemResponse: reqEnv({ provider: ref('SsoProviderRecord') }),
    ScimTokensListResponse: reqEnv({ tokens: arrRef('ScimTokenRecord') }),
    WebhookSubscriptionsListResponse: reqEnv({ subscriptions: arrRef('WebhookSubscription') }),
    WebhookSubscriptionCreateResponse: reqEnv({ subscription: ref('WebhookSubscription'), signing_secret: { type: 'string' } }),
    WebhookSubscriptionItemResponse: reqEnv({ subscription: ref('WebhookSubscription') }),
    WebhookDeliveriesListResponse: reqEnv({ deliveries: arrRef('WebhookDeliveryRecord') }),
    WebhookDeliveryItemResponse: reqEnv({ delivery: ref('WebhookDeliveryRecord') }),
    SlackConfigResponse: reqEnv({
      connection: nullableRef('SlackConnectionRecord'),
      deliveries: arrRef('SlackDeliveryRecord'),
      interaction_webhook_url: { type: 'string', format: 'uri' },
    }),
    SlackConnectionUpsertResponse: reqEnv({
      connection: ref('SlackConnectionRecord'),
      interaction_webhook_url: { type: 'string', format: 'uri' },
    }),
    SlackDeliveriesListResponse: reqEnv({ deliveries: arrRef('SlackDeliveryRecord') }),
    SlackDeliveryItemResponse: reqEnv({ delivery: ref('SlackDeliveryRecord') }),
    ConnectorsListResponse: reqEnv({ connectors: arrRef('McpConnectorRecord') }),
    ConnectorItemResponse: reqEnv({ connector: ref('McpConnectorRecord') }),
    WorkerSpecsResponse: reqEnv({ workflows: { type: 'object', additionalProperties: ref('WorkerSpecRecord') } }),
    WorkerStatusResponse: reqEnv({
      heartbeat: nullableRef('WorkerHeartbeatRecord'),
      workflows: { type: 'object', additionalProperties: ref('WorkerSpecRecord') },
    }),
    FilesystemFileResponse: reqEnv({ file: ref('FilesystemFileRecord') }),
    GtmJourneyResponse: reqEnv({ journey: ref('GtmReportSummary') }),
    MigrationEntityCounts: obj(
      {
        companies: { type: 'integer', minimum: 0 },
        people: { type: 'integer', minimum: 0 },
        deals: { type: 'integer', minimum: 0 },
      },
      { required: ['companies', 'people', 'deals'], additionalProperties: false },
    ),
    MigrationImportedCounts: obj(
      {
        companies: { type: 'integer', minimum: 0 },
        people: { type: 'integer', minimum: 0 },
        deals: { type: 'integer', minimum: 0 },
        lists: { type: 'integer', minimum: 0 },
        listEntries: { type: 'integer', minimum: 0 },
      },
      { required: ['companies', 'people', 'deals', 'lists', 'listEntries'], additionalProperties: false },
    ),
    MigrationConflictItem: obj(
      {
        object: { type: 'string', enum: ['company', 'person', 'deal', 'activity', 'task', 'list_entry'] },
        reason: {
          type: 'string',
          enum: [
            'multiple_title_matches',
            'existing_has_external_id',
            'multiple_external_id_matches',
            'multiple_name_matches',
            'identity_conflict',
            'consent_conflict',
            'dedupe_conflict',
            'duplicate_deal_conflict',
            'repeated_list_membership_unsupported',
            'invalid_currency',
            'currency_conflict',
            'CURRENCY_CHANGE_REQUIRES_AMOUNT',
            'invalid_amount',
            'ambiguous_date',
            'invalid_timestamp',
            'content_exceeds_limit',
            'unmapped_stage',
            'ambiguous_stage',
            'malformed_csv_row',
          ],
        },
        code: { type: 'string' },
        incoming_title: { type: 'string' },
        incoming_name: { type: 'string' },
        incoming_email: { type: 'string' },
        incoming_domain: { type: 'string' },
        incoming_external_id: { type: ['string', 'null'] },
        incoming_currency: { type: 'string' },
        incoming_close_date: { type: 'string' },
        company_id: { type: ['string', 'null'] },
        line: { type: 'integer', minimum: 1 },
        message: { type: 'string' },
        matched_ids: strArr,
        existing_external_ids: strArr,
        action: { type: 'string', enum: ['skipped', 'updated_confirmed'] },
      },
      { required: ['object', 'reason', 'matched_ids', 'existing_external_ids', 'action'], additionalProperties: true },
    ),
    MigrationStageDistributionEntry: obj(
      {
        source_stage: { type: 'string' },
        destination_pipeline: { type: 'string' },
        destination_stage: { type: ['string', 'null'] },
        destination_status: { type: 'string', enum: ['open', 'won', 'lost', 'unmapped'] },
        status: { type: 'string', enum: ['open', 'won', 'lost', 'unmapped'] },
        requires_mapping: { type: 'boolean' },
        deal_count: { type: 'integer', minimum: 0 },
        amount_by_currency: { type: 'object', additionalProperties: { type: 'integer' } },
      },
      {
        required: [
          'source_stage',
          'destination_pipeline',
          'destination_stage',
          'destination_status',
          'status',
          'requires_mapping',
          'deal_count',
          'amount_by_currency',
        ],
        additionalProperties: false,
      },
    ),
    MigrationResult: obj(
      {
        ok: { type: 'boolean' },
        source: { type: 'string', enum: ['salesforce', 'hubspot', 'folk', 'attio', 'apollo'] },
        dry_run: { type: 'boolean' },
        import_batch_id: { type: 'string' },
        would_create: { $ref: '#/components/schemas/MigrationEntityCounts' },
        would_update: { $ref: '#/components/schemas/MigrationEntityCounts' },
        created: { $ref: '#/components/schemas/MigrationEntityCounts' },
        updated: { $ref: '#/components/schemas/MigrationEntityCounts' },
        imported: { $ref: '#/components/schemas/MigrationImportedCounts' },
        lists_planned: { type: 'integer', minimum: 0 },
        list_memberships_planned: { type: 'integer', minimum: 0 },
        suppressed_contacts: { type: 'integer', minimum: 0 },
        total_deal_amount_by_currency: { type: 'object', additionalProperties: { type: 'integer' } },
        won_revenue_by_quarter: {
          type: 'object',
          additionalProperties: { type: 'object', additionalProperties: { type: 'integer' } },
        },
        unattributed_won_cents: { type: 'integer', minimum: 0 },
        stage_distribution: {
          type: 'array',
          items: { $ref: '#/components/schemas/MigrationStageDistributionEntry' },
        },
        conflicts: { type: 'array', items: { $ref: '#/components/schemas/MigrationConflictItem' } },
        warnings: strArr,
        reconciliation: ref('BulkReconciliationSummary'),
      },
      {
        required: [
          'ok',
          'source',
          'dry_run',
          'import_batch_id',
          'imported',
          'suppressed_contacts',
          'total_deal_amount_by_currency',
          'conflicts',
          'warnings',
        ],
        additionalProperties: true,
      },
    ),
    CreateMigrationV2JobRequest: zodToOpenApiSchema(createMigrationV2JobRequestSchema),
    StageMigrationV2ChunkRequest: zodToOpenApiSchema(stageMigrationV2ChunkRequestSchema),
    PlanMigrationV2JobRequest: zodToOpenApiSchema(planMigrationV2JobRequestSchema),
    CommitMigrationV2JobRequest: zodToOpenApiSchema(commitMigrationV2JobRequestSchema),
    RollbackMigrationV2JobRequest: zodToOpenApiSchema(rollbackMigrationV2JobRequestSchema),
    MigrationV2JobItemResponse: reqEnv({ job: ref('MigrationV2Job') }),
    MigrationV2JobsListResponse: reqEnv({ jobs: arrRef('MigrationV2Job') }),
    MigrationV2JobDetailResponse: reqEnv({
      job: ref('MigrationV2Job'),
      chunks: arrRef('MigrationV2Chunk'),
      items_summary: ref('MigrationV2ItemsSummary'),
    }),
    MigrationV2ChunkStageResponse: reqEnv({
      chunk: ref('MigrationV2Chunk'),
      job: ref('MigrationV2Job'),
    }),
    MigrationV2PlanResponse: reqEnv({
      plan: {
        type: 'object',
        properties: {
          job_id: { type: 'string', format: 'uuid' },
          status: { type: 'string' },
          plan_sha256: { type: 'string' },
          staged_chunks: { type: 'integer', minimum: 0 },
          dedupe_strategy: { type: 'string', enum: ['skip', 'update', 'fail'] },
          would_create: intMap,
          would_update: intMap,
          estimated_counts: {
            type: 'object',
            additionalProperties: {
              type: 'object',
              properties: {
                created: { type: 'integer', minimum: 0 },
                updated: { type: 'integer', minimum: 0 },
                unchanged: { type: 'integer', minimum: 0 },
                skipped: { type: 'integer', minimum: 0 },
                rejected: { type: 'integer', minimum: 0 },
                orphaned: { type: 'integer', minimum: 0 },
                suppressed: { type: 'integer', minimum: 0 },
              },
              additionalProperties: true,
            },
          },
          totals_by_entity: {
            type: 'object',
            additionalProperties: ref('MigrationV2EntityReconciliationRow'),
          },
          lists_to_create: { type: 'integer', minimum: 0 },
          list_entries_to_create: { type: 'integer', minimum: 0 },
          dedupe_conflicts: arrRef('MigrationDedupeConflictItem'),
          has_blocking_conflicts: { type: 'boolean' },
          unmapped_owners: strArr,
          unmapped_stages: strArr,
          stage_distribution: arrRef('MigrationStageDistributionEntry'),
          custom_fields_to_register: arrRef('MigrationV2InferredField'),
          orphaned_associations: arrRef('MigrationV2OrphanedAssociation'),
          conflicts: arrRef('MigrationConflictItem'),
          suppressed_contacts: { type: 'integer', minimum: 0 },
          suppressed_emails: { type: 'array', items: { type: 'string' } },
          total_deal_amount_by_currency: intMap,
          won_revenue_by_quarter: {
            type: 'object',
            additionalProperties: intMap,
          },
          ambiguous_matches: { type: 'integer', minimum: 0 },
          content_fidelity: ref('MigrationV2ContentFidelitySummary'),
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: [
          'job_id',
          'status',
          'plan_sha256',
          'staged_chunks',
          'dedupe_strategy',
          'would_create',
          'would_update',
          'estimated_counts',
          'totals_by_entity',
          'unmapped_owners',
          'unmapped_stages',
          'stage_distribution',
          'custom_fields_to_register',
          'orphaned_associations',
          'conflicts',
          'won_revenue_by_quarter',
          'ambiguous_matches',
        ],
        additionalProperties: true,
      },
    }),
    MigrationV2CommitResponse: reqEnv({
      job: ref('MigrationV2Job'),
      reconciliation: ref('MigrationV2Reconciliation'),
      committed_chunks: { type: 'integer', minimum: 0 },
      remaining_chunks: { type: 'integer', minimum: 0 },
    }),
    MigrationV2ReconciliationResponse: reqEnv({
      reconciliation: ref('MigrationV2Reconciliation'),
    }),
    MigrationV2RollbackResponse: reqEnv({
      rollback: {
        type: 'object',
        properties: {
          job_id: { type: 'string', format: 'uuid' },
          status: { type: 'string' },
          dry_run: { type: 'boolean' },
          reverted_created: { type: 'integer', minimum: 0 },
          reverted_updated: { type: 'integer', minimum: 0 },
          skipped_modified: { type: 'integer', minimum: 0 },
          preserved_suppressions_count: { type: 'integer', minimum: 0 },
          conflicts: arrRef('MigrationRollbackConflictItem'),
          skipped_conflicts: arrRef('MigrationRollbackConflictItem'),
        },
        required: ['status', 'dry_run', 'reverted_created', 'reverted_updated', 'skipped_modified', 'preserved_suppressions_count', 'conflicts'],
        additionalProperties: true,
      },
    }),
    MigrationV2PurgeStagedPayloadsResponse: reqEnv({
      purge: {
        type: 'object',
        properties: {
          job_id: { type: 'string', format: 'uuid' },
          purged_chunks: { type: 'integer', minimum: 0 },
          total_chunks: { type: 'integer', minimum: 0 },
          purged_at: { type: 'string', format: 'date-time' },
          reconciliation_retained: { type: 'boolean', const: true },
        },
        required: ['job_id', 'purged_chunks', 'total_chunks', 'purged_at', 'reconciliation_retained'],
        additionalProperties: false,
      },
    }),
    // Group 1 — Admin, Warrants & Config-as-Code
    WarrantsListResponse: reqEnv({
      mode: { type: 'string', enum: ['local', 'external'] },
      warrants: arrRef('WarrantRecord'),
    }),
    WarrantDetailResponse: reqEnv({
      mode: { type: 'string', enum: ['local', 'external'] },
      warrant: nullableRef('WarrantRecord'),
    }),
    WarrantApproveResponse: reqEnv({
      actionId: { type: 'string' },
      status: { type: 'string', enum: ['pending', 'pending_approval', 'approved', 'rejected', 'consumed', 'expired'] },
      warrant_token: { type: 'string' },
      expires_at: { type: ['string', 'null'], format: 'date-time' },
      warrant: ref('WarrantRecord'),
    }),
    WarrantRejectResponse: reqEnv({
      actionId: { type: 'string' },
      status: { type: 'string', enum: ['pending', 'pending_approval', 'approved', 'rejected', 'consumed', 'expired'] },
      warrant: ref('WarrantRecord'),
    }),
    ConfigGetResponse: reqEnv({
      config: nullableRef('ConfigRevisionRecord'),
    }),
    ConfigApplyResponse: reqEnv({
      applied: { type: 'boolean' },
      plan: ref('ConfigPlanSummary'),
      revision: { type: ['string', 'null'] },
    }),
    ConfigExportResponse: reqEnv({
      config: nullableRef('ConfigRevisionRecord'),
      revision: { type: ['string', 'null'] },
      content_sha256: { type: ['string', 'null'] },
      pack: nullableRef('ConfigPackDocument'),
    }),
    ScimTokenCreateResponse: reqEnv({
      raw_token: { type: 'string' },
      token: ref('ScimTokenRecord'),
    }),
    // Group 2 — Workspace, Shell, Bootstrap & Portal Settings
    ShellSummaryResponse: reqEnv({
      pendingDecisionsCount: { type: 'integer', minimum: 0 },
      customObjects: arrRef('ObjectDefinitionRecord'),
      notifications: arrRef('NotificationRecord'),
      unreadNotificationsCount: { type: 'integer', minimum: 0 },
    }),
    TodayBriefingResponse: reqEnv(
      {
        generatedAt: { type: 'string', format: 'date-time' },
        sqlScopedSummary: { type: 'boolean' },
        summary: ref('TodaySummary'),
        pendingQuotes: arrRef('QuoteRecord'),
        agentProposals: arrRef('ApprovalProposal'),
        rottingDeals: arrRef('DealRecord'),
        openDeals: arrRef('DealRecord'),
        openTasks: arrRef('TaskRecord'),
        recentActivities: arrRef('ActivityRecord'),
        upcomingBookings: arrRef('BookingEvent'),
        onboardingCounts: ref('OnboardingCounts'),
        pendingCaptures: arrRef('CaptureSuggestionRecord'),
        pendingCaptureCount: { type: 'integer', minimum: 0 },
        meetingPreps: arrRef('MeetingPrepRecord'),
      },
      [
        'generatedAt',
        'summary',
        'pendingQuotes',
        'agentProposals',
        'rottingDeals',
        'openTasks',
        'recentActivities',
        'upcomingBookings',
        'onboardingCounts',
        'pendingCaptures',
        'pendingCaptureCount',
        'meetingPreps',
      ],
    ),
    GovernanceBootstrapResponse: reqEnv({
      principals: arrRef('AgentPrincipal'),
      subscriptions: arrRef('WebhookSubscription'),
      deliveries: arrRef('WebhookDeliveryRecord'),
      runs: arrRef('PlaybookRunRecord'),
      leases: arrRef('AgentLeaseRecord'),
      agent_runs: arrRef('AgentRunRecord'),
      integrations: nullableRef('IntegrationsStatusResponse'),
      worker_status: nullableRef('WorkerStatusResponse'),
      governance_policy: nullableRef('GovernancePoliciesResponse'),
      agent_settings: nullableRef('AgentSettingsResponse'),
      mcp_connectors: ref('ConnectorsListResponse'),
      deleted_items: ref('DeletedItemsResponse'),
      transcript_config: nullableRef('TranscriptWebhookConfigResponse'),
      eval_runs: arrRef('AgentEvalRunRecord'),
    }),
    ReportsBootstrapResponse: reqEnv({
      measures: nullableRef('RevenueMeasures'),
      board: nullableRef('PipelineBoardData'),
      forecast: nullableRef('ForecastReport'),
      attribution: nullableRef('AttributionReport'),
      funnel: nullableRef('WebFunnelReport'),
      renewals: nullableRef('RenewalRadarReport'),
      origin_buckets: nullableRef('OriginBucketReport'),
      revival_radar: nullableRef('RevivalRadarReport'),
      threading_gaps: nullableRef('ThreadingGapsReport'),
      widgets: arrRef('ReportWidgetRecord'),
      widget_results: { type: 'object', additionalProperties: arrRef('CustomAnalyticsRow') },
      objects: {
        type: 'array',
        items: obj({ slug: { type: 'string' }, plural_name: { type: 'string' } }, { required: ['slug', 'plural_name'] }),
      },
    }),
    StarterPacksListResponse: reqEnv({ packs: arrRef('StarterPackSummary') }),
    StarterPackApplyResponse: reqEnv({
      pack_id: { type: 'string' },
      pack_name: { type: 'string' },
      pipeline_slug: { type: 'string' },
      pipeline_created: { type: 'boolean' },
      knowledge_files_written: strArr,
      playbook_slug: { type: 'string' },
      playbook_applied: { type: 'boolean' },
      lead_form: ref('StarterPackPortalSummary'),
      booking_link: ref('StarterPackPortalSummary'),
    }),
    PortalBrandingResponse: reqEnv({
      branding: nullableRef('PortalBrandingRecord'),
    }),
    GtmScoringPolicyResponse: reqEnv({ policy: ref('GtmConfigSummary') }),
    SyncReadinessResponse: reqEnv({ readiness: ref('SyncReadinessReport') }),
    // Group 3 — Pipelines, Lists & Search
    PipelineStagesReplaceResponse: {
      anyOf: [
        reqEnv({
          dry_run: { type: 'boolean', const: true },
          pipeline_slug: { type: 'string' },
          removed_stages: arrRef('PipelineStage'),
          weakened_stages: arrRef('PipelineStageWeakening'),
          total_deals_to_migrate: { type: 'integer', minimum: 0 },
        }),
        reqEnv({
          pipeline: ref('PipelineRecord'),
          migrated_deals: { type: 'integer', minimum: 0 },
          removed_stages: strArr,
        }),
      ],
    },
    PipelineStageDeleteResponse: {
      anyOf: [
        reqEnv({
          dry_run: { type: 'boolean', const: true },
          pipeline_slug: { type: 'string' },
          stage_slug: { type: 'string' },
          affected_deals: { type: 'integer', minimum: 0 },
          open_deals: { type: 'integer', minimum: 0 },
          migrate_to_stage_slug: { type: ['string', 'null'] },
        }),
        reqEnv({
          pipeline: ref('PipelineRecord'),
          deleted_stage_slug: { type: 'string' },
          migrated_deals: { type: 'integer', minimum: 0 },
        }),
      ],
    },
    ListEntryCreateResponse: reqEnv({ entry: ref('ListEntry') }),
    ListEntrySkippedResponse: reqEnv({ skipped: { type: 'boolean' } }),
    NlFilterResponse: reqEnv({
      rawQuery: { type: 'string' },
      objectSlug: { type: 'string' },
      chips: arrRef('NlFilterChip'),
      filter: nullableRef('FilterAstNode'),
      sort: nullableRef('SortSpec'),
    }),
    ReindexEmbeddingsResponse: reqEnv({
      indexed_chunks: { type: 'integer', minimum: 0 },
      model: { type: 'string' },
      dimensions: { type: 'integer', minimum: 0 },
      used_api: { type: 'boolean' },
    }),
    // Group 4 — Forecasting, Analytics, Dashboards, Renewals & Estate Revenue
    AnalyticsSnapshotResponse: reqEnv({
      snapshotDate: { type: 'string' },
      capturedDeals: { type: 'integer', minimum: 0 },
    }),
    ReportWidgetsReorderResponse: reqEnv({
      dashboard_slug: { type: 'string' },
      updated: { type: 'integer', minimum: 0 },
      slugs: strArr,
    }),
    DashboardDigestPreviewResponse: reqEnv({
      previewOnly: { type: 'boolean', const: true },
      preview: obj(
        {
          headline: { type: 'string' },
          body: { type: 'string' },
        },
        { required: ['headline', 'body'], additionalProperties: true },
      ),
    }),
    DashboardDigestSendResponse: {
      anyOf: [
        { $ref: '#/components/schemas/DashboardDigestPreviewResponse' },
        reqEnv({
          dashboard_slug: { type: 'string' },
          widget_count: { type: 'integer', minimum: 0 },
          delivery: ref('SlackDeliveryRecord'),
        }),
      ],
    },
    EstateSignalsResponse: reqEnv({
      commerce_orders_count: { type: 'integer', minimum: 0 },
      commerce_gmv_cents: { type: 'integer' },
      subscription_mrr_cents: { type: 'integer' },
      subscription_risk_band: { type: 'string' },
      open_critical_tickets: { type: 'integer', minimum: 0 },
      campaign_touches_count: { type: 'integer', minimum: 0 },
      upsell_blocked: { type: 'boolean' },
      upsell_blocked_reason: { type: ['string', 'null'] },
      currency: { type: 'string' },
      excluded_currencies: strArr,
      signals: arrRef('ActivityRecord'),
    }),
    EstateCommerceOrderResponse: reqEnv({
      company: ref('CompanyRecord'),
      activity: ref('ActivityRecord'),
    }),
    EstateSubscriptionRenewalResponse: reqEnv({
      company: ref('CompanyRecord'),
      deal: ref('DealRecord'),
      task: nullableRef('TaskRecord'),
    }),
    EstateHelpdeskTicketResponse: reqEnv({
      personId: { type: ['string', 'null'] },
      companyId: { type: ['string', 'null'] },
      loggedActivities: { type: 'integer', minimum: 0 },
    }),
    // Group 5 — Public Portals, ABM Rooms, Estimator & Bookings
    AbmRoomResponse: reqEnv({
      reused: { type: 'boolean' },
      deal_id: { type: 'string' },
      company_id: { type: ['string', 'null'] },
      quote_id: { type: 'string' },
      token: { type: 'string' },
      portal_url: { type: 'string', format: 'uri' },
      embed_iframe_url: { type: 'string', format: 'uri' },
      portal: ref('PortalTokenRecord'),
    }),
    PortalTokenCreateResponse: reqEnv(
      {
        token: { type: 'string' },
        portal_path: { type: 'string' },
        portal_url: { type: 'string', format: 'uri' },
        portal: ref('PortalTokenRecord'),
        embed_iframe_url: { type: 'string', format: 'uri' },
        estimator_url: { type: 'string', format: 'uri' },
        estimator_embed_url: { type: 'string', format: 'uri' },
        submit_url: { type: 'string', format: 'uri' },
        tracker_script_url: { type: 'string', format: 'uri' },
        tracker_events_url: { type: 'string', format: 'uri' },
      },
      ['token', 'portal_path', 'portal_url', 'portal'],
    ),
    PublicFormConfigResponse: reqEnv({
      branding: nullableRef('PortalBrandingRecord'),
      form: ref('FormDefinition'),
    }),
    PublicFormSubmitResponse: {
      anyOf: [
        reqEnv(
          {
            spam_filtered: { type: 'boolean', const: true },
            redirect_url: { type: 'string', format: 'uri' },
          },
          ['spam_filtered'],
        ),
        reqEnv(
          {
            assigned_owner_id: { type: 'string' },
            routing_reason: { type: 'string' },
            deal_id: { type: ['string', 'null'] },
            person_id: { type: 'string' },
            company_id: { type: 'string' },
            qualification_queued: { type: 'boolean' },
            booking_handoff_url: { type: 'string', format: 'uri' },
            success_message: { type: 'string' },
            redirect_url: { type: 'string', format: 'uri' },
          },
          ['assigned_owner_id', 'routing_reason', 'deal_id', 'person_id', 'company_id', 'qualification_queued'],
        ),
      ],
    },
    PublicTrackerEventsResponse: reqEnv({
      accepted: { type: 'integer', minimum: 0 },
      high_intent_recorded: { type: 'boolean' },
    }),
    PublicEstimatorConfigResponse: reqEnv({
      branding: nullableRef('PortalBrandingRecord'),
      estimator: ref('FormDefinition'),
    }),
    PublicEstimatorSubmitResponse: {
      anyOf: [
        reqEnv({ spam_filtered: { type: 'boolean', const: true } }),
        reqEnv({
          assigned_owner_id: { type: 'string' },
          deal_id: { type: ['string', 'null'] },
          quote_id: { type: ['string', 'null'] },
          quote_room_url: { type: ['string', 'null'] },
          quote_room_embed_url: { type: ['string', 'null'] },
          booking_handoff_url: { type: ['string', 'null'] },
          currency: { type: 'string' },
          quote_total_cents: { type: 'integer' },
          monthly_recurring_cents: { type: 'integer' },
          annual_recurring_cents: { type: 'integer' },
          one_time_cents: { type: 'integer' },
          one_time_total_cents: { type: 'integer' },
          initial_due_cents: { type: 'integer' },
          contract_term_months: { type: ['integer', 'null'] },
          total_contract_value_cents: { type: 'integer' },
          gtm_tier: { type: 'string' },
          qualification_score: { type: 'number' },
        }),
      ],
    },
    PublicBookingPortalResponse: reqEnv({
      portal: obj(
        {
          id: { type: 'string' },
          slug: { type: 'string' },
          config: anyObj,
          expires_at: { type: ['string', 'null'] },
        },
        { required: ['id', 'slug'], additionalProperties: true },
      ),
    }),
    PublicBookingCreateResponse: reqEnv(
      {
        booking: ref('BookingEvent'),
        personId: { type: ['string', 'null'] },
        companyId: { type: ['string', 'null'] },
        availability_status: { type: 'string', enum: ['verified', 'local_only', 'unavailable'] },
        delivery_pending: { type: 'boolean' },
        cadences_paused: { type: 'integer', minimum: 0 },
        calendar_event: nullableRef('CalendarEventResult'),
        pending_effects: strArr,
      },
      ['booking', 'personId', 'companyId', 'availability_status', 'delivery_pending'],
    ),
    // Group 6 — Mailboxes, Inbound Mail, Webhooks & OAuth Integrations
    MailboxSyncResponse: reqEnv({
      privacy_tier: { type: 'string' },
      optOutBodyDetectionAvailable: { type: 'boolean' },
      opt_out_body_detection_available: { type: 'boolean' },
      sync_health: { type: 'string' },
      has_pending_pages: { type: 'boolean' },
      syncedCount: { type: 'integer', minimum: 0 },
      deduplicatedCount: { type: 'integer', minimum: 0 },
      updatedPeopleIds: strArr,
      inbound_classifications: arrRef('ReplyClassification'),
    }),
    MailboxSendResponse: reqEnv({
      provider: { type: 'string' },
      transport_provider: { type: 'string' },
      sender_email: { type: 'string' },
      mailbox_id: { type: 'string' },
      thread_id: { type: ['string', 'null'] },
      delivery_status: {
        type: 'string',
        enum: ['simulated', 'queued', 'provider_accepted', 'delivered', 'failed', 'unknown'],
      },
      simulated: { type: 'boolean' },
      external_message_id: { type: 'string' },
      daily_sent_count: { type: 'integer', minimum: 0 },
      daily_send_cap: { type: 'integer', minimum: 0 },
    }),
    InboundBccResponse: reqEnv({
      org_id: { type: 'string' },
      mailbox_id: { type: 'string' },
      privacy_tier: { type: 'string' },
      syncedCount: { type: 'integer', minimum: 0 },
      deduplicatedCount: { type: 'integer', minimum: 0 },
      updatedPeopleIds: strArr,
      reply_intent: nullableRef('ReplyClassification'),
    }),
    InboundReplyResponse: reqEnv(
      {
        org_id: { type: 'string' },
        target_kind: { type: 'string' },
        object_slug: { type: ['string', 'null'] },
        record_id: { type: 'string' },
        activity_id: { type: ['string', 'null'] },
        reply_intent: nullableRef('ReplyClassification'),
        probe_matched: { type: 'boolean' },
        reply_probe_verified: { type: 'boolean' },
        reply_probe_id: { type: ['string', 'null'] },
      },
      ['org_id', 'target_kind', 'object_slug', 'record_id', 'activity_id', 'reply_intent'],
    ),
    ResendWebhookResponse: reqEnv(
      {
        event_type: { type: 'string' },
        ignored: { type: 'boolean' },
        handled: { type: 'boolean' },
        reason: { type: 'string' },
        deduplicated: { type: 'boolean' },
        org_id: { type: 'string' },
        affected_emails: strArr,
        affected_person_ids: strArr,
        paused_cadence_ids: strArr,
      },
      ['event_type'],
    ),
    PublicUnsubscribeResponse: reqEnv({
      unsubscribed: { type: 'boolean' },
      email: { type: 'string' },
      person_id: { type: ['string', 'null'] },
      person_updated: { type: 'boolean' },
      stopped_cadence_ids: strArr,
    }),
    IntegrationsStatusResponse: reqEnv({
      oauth: ref('IntegrationsOAuthConfig'),
      mail_transport: ref('MailTransportInfo'),
      portals_base_url: { type: 'string' },
      bindings: arrRef('OAuthBindingRecord'),
      mailboxes: arrRef('MailboxRecord'),
      calendars: arrRef('CalendarRecord'),
    }),
    OAuthStartResponse: reqEnv({
      provider: { type: 'string', enum: ['google', 'microsoft'] },
      authorize_url: { type: 'string', format: 'uri' },
      state: { type: 'string' },
      expires_at: { type: 'string', format: 'date-time' },
      scopes: strArr,
      privacy_tier: { type: 'string' },
    }),
    OAuthCallbackResponse: reqEnv({
      orgId: { type: 'string' },
      ownerId: { type: 'string' },
      provider: { type: 'string', enum: ['google', 'microsoft'] },
      accountEmail: { type: 'string' },
      bindingRef: { type: 'string' },
      scopes: strArr,
      privacyTier: { type: 'string' },
      reconsentRequired: { type: 'boolean' },
      missingSendScopes: strArr,
      mailboxId: { type: ['string', 'null'] },
      calendarId: { type: ['string', 'null'] },
      returnTo: { type: 'string' },
    }),
    OAuthRevokeResponse: reqEnv({
      binding_ref: { type: 'string' },
      revoked: { type: 'boolean' },
      pausedMailboxes: { type: 'integer', minimum: 0 },
      pausedCalendars: { type: 'integer', minimum: 0 },
    }),
    // Group 7 — Cadences, Inbox Threads & Notifications
    CadenceAdvanceResponse: reqEnv(
      {
        cadenceRunId: { type: 'string', format: 'uuid' },
        outcome: { type: 'string' },
        stepExecuted: { type: 'integer' },
        stepIndex: { type: 'integer' },
        externalMessageId: { type: 'string' },
        variantKey: { type: 'string', enum: ['A', 'B'] },
        reason: { type: 'string' },
        proposalId: { type: 'string', format: 'uuid' },
        proposal_id: { type: 'string', format: 'uuid' },
        governanceUrl: { type: 'string' },
        governance_url: { type: 'string' },
        recipientEmail: { type: 'string', format: 'email' },
        mailboxEmail: { type: 'string' },
      },
      ['cadenceRunId', 'outcome'],
    ),
    InboxThreadStateResponse: reqEnv({ state: ref('InboxThreadStateRecord') }),
    InboxThreadNoteCreateResponse: reqEnv({ note: ref('InboxNoteRecord'), mentions: strArr }),
    InboxCopilotDraftResponse: reqEnv({ draft: ref('InboxCopilotDraft') }),
    NotificationsReadResponse: reqEnv({ updated: { type: 'integer', minimum: 0 } }),
    // Group 8 — Agents, Autopilot, Transcripts, Ask, Meeting Prep & Workers
    RottingSweepResponse: reqEnv({
      checkedCount: { type: 'integer', minimum: 0 },
      escalatedCount: { type: 'integer', minimum: 0 },
      skippedExistingCount: { type: 'integer', minimum: 0 },
      createdTaskIds: strArr,
    }),
    ClassifyReplyResponse: reqEnv(
      {
        classification: ref('ReplyClassification'),
        aiMeta: ref('AiMeta'),
        resolvedPersonId: { type: ['string', 'null'] },
        resolvedDealId: { type: ['string', 'null'] },
        proposal: nullableRef('ApprovalProposal'),
        createdTaskId: { type: ['string', 'null'] },
        identityResolution: { type: 'string' },
        ambiguousPersonIds: strArr,
        addressSuppressed: { type: 'boolean' },
        complianceEnforcement: ref('ExecutionReceipt'),
      },
      ['classification', 'aiMeta', 'resolvedPersonId', 'resolvedDealId', 'proposal', 'createdTaskId'],
    ),
    TranscriptIngestResponse: reqEnv({
      activity: ref('ActivityRecord'),
      createdTasks: arrRef('TaskRecord'),
      extraction: ref('TranscriptExtraction'),
      governedProposals: arrRef('ApprovalProposal'),
      aiMeta: ref('AiMeta'),
    }),
    MagicFieldsResponse: reqEnv({
      evaluatedFields: ref('ExecutionReceipt'),
      updatedRecord: ref('RecordItem'),
      aiMeta: ref('AiMeta'),
    }),
    AutopilotResultResponse: reqEnv({ result: ref('ExecutionReceipt') }),
    TranscriptWebhookDryRunResponse: reqEnv({
      dry_run: { type: 'boolean', const: true },
      normalized: ref('TranscriptNormalized'),
      meddpicc: ref('TranscriptExtraction'),
      stageGateDiffProposal: nullableRef('ApprovalProposal'),
      queued_proposal: nullableRef('ApprovalProposal'),
      activity_id: { type: ['string', 'null'] },
    }),
    TranscriptWebhookIngestResponse: reqEnv({
      normalized: ref('TranscriptNormalized'),
      meddpicc: ref('TranscriptExtraction'),
      memoriesToCreate: arrRef('AccountMemoryRecord'),
      stageGateDiffProposal: nullableRef('ApprovalProposal'),
      created_memories: arrRef('AccountMemoryRecord'),
      queued_proposal: nullableRef('ApprovalProposal'),
      activity_id: { type: ['string', 'null'] },
    }),
    TranscriptWebhookConfigResponse: reqEnv({
      org_id: { type: 'string' },
      providers: arrRef('TranscriptProviderConfig'),
    }),
    PublicTranscriptMatchedResponse: reqEnv({
      matched: { type: 'boolean', const: true },
      resolution: ref('ExecutionReceipt'),
      normalized: ref('TranscriptNormalized'),
      meddpicc: ref('TranscriptExtraction'),
      memoriesToCreate: arrRef('AccountMemoryRecord'),
      stageGateDiffProposal: nullableRef('ApprovalProposal'),
      created_memories: arrRef('AccountMemoryRecord'),
      queued_proposal: nullableRef('ApprovalProposal'),
      activity_id: { type: ['string', 'null'] },
    }),
    PublicTranscriptUnmatchedResponse: reqEnv({
      matched: { type: 'boolean', const: false },
      resolution: ref('ExecutionReceipt'),
      normalized: ref('TranscriptNormalized'),
      meddpicc: ref('TranscriptExtraction'),
      queued_proposal: nullableRef('ApprovalProposal'),
    }),
    AskLegacyResponse: reqEnv(
      {
        session_id: { type: 'string' },
        question: { type: 'string' },
        answer_markdown: { type: 'string' },
        citations: arrRef('AskCitation'),
        proposed_actions: arrRef('AskProposedAction'),
        ai_meta: ref('AiMeta'),
        kb_mode: { type: 'string' },
        kb_sources: arrRef('FilesystemFileRecord'),
        user_memories_applied: { type: 'integer', minimum: 0 },
        created_at: { type: 'string' },
        data_unavailable: { type: 'boolean' },
        pipeline_summary: ref('AskPipelineSummary'),
      },
      [
        'session_id',
        'question',
        'answer_markdown',
        'citations',
        'proposed_actions',
        'ai_meta',
        'kb_mode',
        'kb_sources',
        'user_memories_applied',
        'created_at',
      ],
    ),
    MeetingPrepCreateResponse: reqEnv({
      prep: ref('MeetingPrepRecord'),
      ai_meta: ref('AiMeta'),
    }),
    // Group 9 — Auto-Capture, Knowledge Filesystem, Slack & Outbound MCP Connectors
    CaptureSuggestionsListResponse: reqEnv({
      suggestions: arrRef('CaptureSuggestionRecord'),
      pending_count: { type: 'integer', minimum: 0 },
    }),
    CaptureScanResponse: reqEnv({
      scanned_activities: { type: 'integer', minimum: 0 },
      scanned_bookings: { type: 'integer', minimum: 0 },
      scanned_sync_events: { type: 'integer', minimum: 0 },
      suggestions_created: { type: 'integer', minimum: 0 },
      suggestions_updated: { type: 'integer', minimum: 0 },
      suggestions: arrRef('CaptureSuggestionRecord'),
    }),
    CaptureAcceptBatchResponse: reqEnv({
      accepted_count: { type: 'integer', minimum: 0 },
      accepted: arrRef('CaptureSuggestionRecord'),
      skipped_ids: strArr,
    }),
    CaptureAcceptResponse: reqEnv({
      suggestion: ref('CaptureSuggestionRecord'),
      created_company_id: { type: ['string', 'null'] },
      created_person_id: { type: ['string', 'null'] },
      merged_existing: { type: 'boolean' },
    }),
    CaptureSuggestionItemResponse: reqEnv({ suggestion: ref('CaptureSuggestionRecord') }),
    CapturePolicyResponse: reqEnv({
      mailbox_key: { type: 'string' },
      capture_mode: { type: 'string' },
      mode: { type: 'string' },
      source: { type: 'string' },
      exclusion_categories_json: arrRef('CaptureExclusionCategory'),
      exclusion_categories: arrRef('CaptureExclusionCategory'),
    }),
    CaptureExclusionRestoreResponse: reqEnv({
      restored: { type: 'boolean' },
      exclusion: ref('CaptureExclusionRecord'),
    }),
    FilesystemListResponse: {
      anyOf: [
        reqEnv({
          mode: { type: 'string' },
          kb_url: { type: ['string', 'null'] },
          files: arrRef('FilesystemFileRecord'),
        }),
        reqEnv({
          mode: { type: 'string' },
          kb_url: { type: ['string', 'null'] },
          hits: arrRef('FilesystemFileRecord'),
          availability: { type: 'string' },
        }),
      ],
    },
    FilesystemReadResponse: reqEnv({
      mode: { type: 'string' },
      file: ref('FilesystemFileRecord'),
    }),
    KbProposeResponse: reqEnv({
      mode: { type: 'string', enum: ['archway_kb', 'standalone'] },
      status: { type: 'string', enum: ['proposed', 'draft_saved'] },
      ref: { type: ['string', 'null'] },
      url: { type: ['string', 'null'] },
    }),
    SlackInteractionResponse: {
      anyOf: [
        reqEnv({
          replace_original: { type: 'boolean', const: false },
          text: { type: 'string' },
        }),
        reqEnv(
          {
            replace_original: { type: 'boolean' },
            text: { type: 'string' },
            decision: nullableRef('ExecutionReceipt'),
            response_url_update: ref('ExecutionReceipt'),
            outcome_state: { type: 'string' },
            blocks: arrRef('McpContentBlock'),
            error: ref('McpRpcError'),
          },
          ['replace_original', 'text', 'decision', 'response_url_update'],
        ),
      ],
    },
    McpConnectorDiscoverResponse: reqEnv({
      connector: ref('McpConnectorRecord'),
      tools: arrRef('McpToolSummary'),
      discovered_count: { type: 'integer', minimum: 0 },
    }),
    McpConnectorInvokeResponse: reqEnv({
      connector: { type: 'string' },
      tool: { type: 'string' },
      content: arrRef('McpContentBlock'),
      structuredContent: nullableRef('ExecutionReceipt'),
      isError: { type: 'boolean' },
      warrantActionId: { type: ['string', 'null'] },
    }),
    // Group 10 — GTM Router, Lead Capture, Cohort Sync, Revivals & Dreaming
    InboundLeadRouteResponse: reqEnv({
      assignedOwnerId: { type: 'string' },
      assignedTeamId: { type: ['string', 'null'] },
      routingReason: { type: 'string' },
      company: ref('CompanyRecord'),
      person: ref('PersonRecord'),
      deal: nullableRef('DealRecord'),
      task: ref('TaskRecord'),
      notification_status: { type: 'string', enum: ['dispatched', 'skipped', 'failed'] },
    }),
    CdpCohortSyncResponse: reqEnv({
      listSlug: { type: 'string' },
      upserted: { type: 'integer', minimum: 0 },
      removed: { type: 'integer', minimum: 0 },
      consentSuppressed: { type: 'integer', minimum: 0 },
    }),
    GtmConfigExportResponse: reqEnv({
      content_sha256: { type: 'string' },
      bundle: ref('GtmConfigSummary'),
    }),
    GtmConfigDiffResponse: reqEnv({ diff: ref('GtmConfigSummary') }),
    GtmConfigApplyResponse: reqEnv({
      content_sha256: { type: 'string' },
      applied: ref('GtmConfigSummary'),
      diff: ref('GtmConfigSummary'),
    }),
    DealOutcomeResponse: reqEnv({
      deal_id: { type: 'string' },
      return_stroke: ref('ExecutionReceipt'),
      deal: ref('DealRecord'),
    }),
    GtmCaptureResponse: reqEnv({
      deduplicated: { type: 'boolean' },
      submission_id: { type: ['string', 'null'] },
      person: nullableRef('PersonRecord'),
      company: nullableRef('CompanyRecord'),
      origin_bucket: { type: 'string' },
      origin_locked: { type: 'boolean' },
      origin_captured_at: { type: 'string', format: 'date-time' },
      capture_event_count: { type: 'integer', minimum: 0 },
      distinct_bucket_count: { type: 'integer', minimum: 0 },
      router: ref('TerritoryEvaluationReport'),
      consent_state: { type: ['string', 'null'], enum: ['unknown', 'granted', 'withdrawn', null] },
      suppressed_contacts: { type: 'integer', minimum: 0 },
      proposal_queued: { type: 'boolean' },
      notification_status: { type: 'string', enum: ['dispatched', 'skipped', 'failed'] },
    }),
    PromoteLaneResponse: reqEnv({
      object_slug: { type: 'string' },
      record_id: { type: 'string' },
      previous_lane: { type: 'string', enum: ['HIGH', 'MID', 'LOW'] },
      motion_lane: { type: 'string', enum: ['HIGH', 'MID', 'LOW'] },
      promoted: { type: 'boolean' },
      origin_bucket: { type: 'string' },
      proposal_queued: { type: 'boolean' },
      record: ref('RecordItem'),
    }),
    GtmDreamResponse: reqEnv({
      applied: { type: 'boolean' },
      file: nullableRef('FilesystemFileRecord'),
      proposal: ref('GtmDreamProposal'),
    }),
    GtmSimulateJourneyResponse: reqEnv({
      person_id: { type: 'string' },
      company_id: { type: 'string' },
      email: { type: 'string' },
      company_name: { type: 'string' },
      origin_bucket: { type: 'string' },
      origin_locked: { type: 'boolean' },
      initial_lane: { type: 'string' },
      motion_lane: { type: 'string' },
      promoted: { type: 'boolean' },
      score: { type: 'number' },
      proposal_queued: { type: 'boolean' },
      notification_status: { type: 'string', enum: ['dispatched', 'skipped', 'failed'] },
      webhook_emitted: { type: 'boolean' },
      record_url: { type: 'string' },
      steps: arrRef('GtmJourneyStep'),
    }),
    GtmCommandSweepResponse: reqEnv({ sweep: ref('GtmReportSummary') }),
    ApolloSearchResult: obj(
      {
        ok: { type: 'boolean' },
        prospects: arrRef('ApolloProspectResult'),
        pagination: ref('ApolloPagination'),
        imported: obj(
          {
            companies: { type: 'integer' },
            people: { type: 'integer' },
            updated: { type: 'integer' },
            enrichment_required: { type: 'integer' },
            duplicates: { type: 'integer' },
            suppressed: { type: 'integer' },
            person_ids: strArr,
          },
          { required: ['companies', 'people', 'updated', 'enrichment_required', 'duplicates', 'suppressed', 'person_ids'] },
        ),
        credits_estimated_to_enrich: { type: 'integer' },
      },
      { required: ['ok', 'prospects', 'pagination', 'credits_estimated_to_enrich'] },
    ),
    ApolloEnrichResult: obj(
      {
        ok: { type: 'boolean' },
        confirmation_required: { type: 'boolean' },
        estimated_credits: { type: 'integer' },
        credits_estimated: { type: 'integer' },
        credits_consumed: { type: 'integer' },
        enriched: { type: 'integer' },
        updated: { type: 'integer' },
        unresolved: { type: 'integer' },
        duplicates: { type: 'integer' },
        suppressed: { type: 'integer' },
        people: arrRef('ApolloProspectResult'),
      },
      { required: ['ok', 'confirmation_required'], additionalProperties: true },
    ),
    QuoteEnvelope: envelope(
      {
        quote: ref('QuoteRecord'),
        quoteId: { type: 'string', format: 'uuid' },
        line_items: arrRef('QuoteLineItem'),
        delivery_status: {
          type: 'string',
          enum: ['not_sent', 'simulated', 'queued', 'provider_accepted', 'delivered', 'failed', 'delivery_uncertain'],
        },
        simulated: { type: 'boolean' },
        provider: { type: ['string', 'null'] },
        providerMessageId: { type: ['string', 'null'] },
        replyTo: { type: ['string', 'null'] },
        pdf_url: { type: ['string', 'null'] },
        buyer_room_url: { type: ['string', 'null'] },
        ledgerActionId: { type: ['string', 'null'] },
        ledgerReceiptId: { type: ['string', 'null'] },
        allSigned: { type: 'boolean' },
        already_accepted: { type: 'boolean' },
        status: { type: 'string' },
      },
      ['ok', 'quote'],
    ),
    CommercePaymentWebhookResponse: {
      anyOf: [
        reqEnv({
          ignored: { type: 'boolean', const: true },
          reason: { type: 'string' },
          event_type: { type: 'string' },
        }),
        reqEnv({
          quote: ref('QuoteRecord'),
          dealId: { type: 'string' },
          paymentStatus: { type: 'string' },
          paymentReference: { type: ['string', 'null'] },
          alreadySettled: { type: 'boolean' },
        }),
      ],
    },
    QuoteSignersResponse: envelope(
      {
        signers: arrRef('QuoteSigner'),
      },
      ['ok', 'signers'],
    ),
    BookingSlotsResponse: envelope(
      {
        slots: arrRef('BookingSlotItem'),
        availability_status: { type: 'string', enum: ['verified', 'local_only', 'unavailable'] },
        external_calendar_synced: { type: 'boolean' },
        external_calendar_provider: { type: ['string', 'null'] },
        external_calendar_error: { type: ['string', 'null'] },
        branding: nullableRef('PortalBrandingRecord'),
        booking_meta: ref('BookingMetaInfo'),
      },
      ['ok', 'slots', 'availability_status', 'external_calendar_synced', 'booking_meta'],
    ),
    StandaloneAuthStatusResponse: envelope(
      {
        enabled: { type: 'boolean' },
        setup_required: { type: 'boolean' },
        org_id: { type: 'string' },
      },
      ['ok', 'enabled', 'setup_required', 'org_id'],
    ),
    AuthEnvelope: envelope(
      {
        enabled: { type: 'boolean' },
        setup_required: { type: 'boolean' },
        org_id: { type: 'string' },
        token: { type: 'string' },
        user: ref('StandaloneUserRecord'),
      },
      ['ok', 'user'],
    ),
    PipelinesListResponse: envelope(
      {
        pipelines: arrRef('PipelineRecord'),
        starter_templates: arrRef('PipelineTemplateRecord'),
      },
      ['ok', 'pipelines', 'starter_templates'],
    ),
    PipelineBoardEnvelope: envelope(
      {
        sqlScopedAggregates: { type: 'boolean' },
        paginated: { type: 'boolean' },
        stageLimit: { type: 'integer' },
        sort: { type: 'string', enum: ['amount_desc', 'updated_desc'] },
        availableOwners: strArr,
        pipeline: ref('PipelineRecord'),
        availablePipelines: arrRef('PipelineRecord'),
        columns: arrRef('PipelineBoardColumn'),
        totals: ref('PipelineBoardTotals'),
      },
      ['ok', 'pipeline', 'columns', 'totals'],
    ),
    PipelineStageDealsResponse: envelope(
      {
        pipeline_slug: { type: 'string' },
        stage_slug: { type: 'string' },
        deals: arrRef('DealRecord'),
        next_cursor: { type: ['string', 'null'] },
        has_more: { type: 'boolean' },
      },
      ['ok', 'pipeline_slug', 'stage_slug', 'deals', 'next_cursor', 'has_more'],
    ),
    MailboxListResponse: envelope(
      {
        mailboxes: arrRef('MailboxRecord'),
      },
      ['ok', 'mailboxes'],
    ),
    ComposeEmailResponse: envelope(
      {
        provider: { type: 'string' },
        transport_provider: { type: 'string' },
        sender_email: { type: ['string', 'null'] },
        mailbox_id: { type: ['string', 'null'] },
        thread_id: { type: ['string', 'null'] },
        providerMessageId: { type: 'string' },
        simulated: { type: 'boolean' },
        delivery_status: {
          type: 'string',
          enum: ['simulated', 'queued', 'provider_accepted', 'delivered', 'failed', 'unknown'],
        },
        replyTo: { type: ['string', 'null'] },
        activity: ref('ActivityRecord'),
      },
      ['ok', 'provider', 'transport_provider', 'providerMessageId', 'simulated', 'delivery_status', 'activity'],
    ),
    TaskEnvelope: envelope(
      {
        task: ref('TaskRecord'),
        tasks: arrRef('TaskRecord'),
      },
      ['ok', 'task'],
    ),
    ActivityEnvelope: envelope(
      {
        activity: ref('ActivityRecord'),
        mentions_notified: { type: 'integer' },
      },
      ['ok', 'activity', 'mentions_notified'],
    ),
    BulkJobCreateResponse: envelope(
      {
        job: ref('BulkJobRecord'),
      },
      ['ok', 'job'],
    ),
    BulkCsvDryRunResponse: envelope(
      {
        dryRun: { type: 'boolean' },
        headers: strArr,
        warnings: strArr,
        errors: arrRef('BulkErrorItem'),
      },
      ['ok', 'dryRun', 'headers', 'warnings'],
    ),
    BulkCsvCommitResponse: envelope(
      {
        dryRun: { type: 'boolean' },
        headers: strArr,
        warnings: strArr,
        job: ref('BulkJobRecord'),
      },
      ['ok', 'dryRun', 'headers', 'warnings', 'job'],
    ),
    BulkJobEnvelope: envelope(
      {
        manifestId: { type: ['string', 'null'] },
        fileSha256: { type: 'string' },
        resumed: { type: 'boolean' },
        resumedChunks: { type: 'integer', minimum: 0 },
        totalRows: { type: 'integer', minimum: 0 },
        totalChunks: { type: 'integer', minimum: 0 },
        chunksProcessed: { type: 'integer', minimum: 0 },
        processedRows: { type: 'integer', minimum: 0 },
        failedRows: { type: 'integer', minimum: 0 },
        reconciliation: ref('BulkReconciliationSummary'),
        errors: arrRef('BulkErrorItem'),
        errorCsv: { type: 'string' },
        jobIds: strArr,
        warnings: strArr,
        job: ref('BulkJobRecord'),
        dryRun: { type: 'boolean' },
        headers: strArr,
        chunks: { type: 'integer' },
      },
      ['ok', 'fileSha256', 'totalRows', 'totalChunks', 'processedRows', 'reconciliation'],
    ),
    ImportManifestSummary: obj(
      {
        id: { type: 'string', format: 'uuid' },
        object_slug: { type: 'string' },
        unique_field: { type: 'string' },
        file_sha256: { type: 'string' },
        mapping_json: anyObj,
        chunk_size: { type: 'integer', minimum: 1 },
        total_source_rows: { type: 'integer', minimum: 0 },
        total_chunks: { type: 'integer', minimum: 0 },
        committed_chunks_json: { type: 'array', items: { type: 'integer', minimum: 0 } },
        reconciliation_json: anyObj,
        status: { type: 'string', enum: ['running', 'partial'] },
        created_at: { type: 'string', format: 'date-time' },
        updated_at: { type: 'string', format: 'date-time' },
      },
      {
        required: [
          'id',
          'object_slug',
          'unique_field',
          'file_sha256',
          'chunk_size',
          'total_source_rows',
          'total_chunks',
          'committed_chunks_json',
          'status',
          'created_at',
          'updated_at',
        ],
        additionalProperties: true,
      },
    ),
    IncompleteImportManifestsResponse: reqEnv({
      manifests: { type: 'array', items: { $ref: '#/components/schemas/ImportManifestSummary' } },
    }),
    RevenueAnalyticsResponse: envelope(
      {
        group: { type: 'string' },
        grain: ref('AnalyticsGrain'),
        basis: { type: 'string' },
        period_scope: { type: 'string' },
        generatedAt: { type: 'string', format: 'date-time' },
        measures: ref('RevenueMeasures'),
      },
      ['ok', 'group', 'grain', 'basis', 'generatedAt', 'measures'],
    ),
    ForecastResponse: envelope(
      {
        forecast: ref('ForecastReport'),
      },
      ['ok', 'forecast'],
    ),
    ForecastQuotaResponse: envelope(
      {
        quota: ref('ForecastQuotaRecord'),
      },
      ['ok', 'quota'],
    ),
    HybridSearchResponse: envelope(
      {
        query: { type: 'string' },
        expandedTerms: strArr,
        totalCandidates: { type: 'integer', minimum: 0 },
        hits: arrRef('SearchResult'),
        semantic_chunks: arrRef('SemanticChunkHit'),
      },
      ['ok', 'query', 'hits', 'semantic_chunks'],
    ),
    AgentProposalsListResponse: envelope(
      {
        proposals: arrRef('ApprovalProposal'),
      },
      ['ok', 'proposals'],
    ),
    AgentProposalCreateResponse: envelope(
      {
        proposal: ref('ApprovalProposal'),
      },
      ['ok', 'proposal'],
    ),
    AgentProposalDecideResponse: envelope(
      {
        status: { type: 'string' },
        proposal: ref('ApprovalProposal'),
        actionId: { type: 'string' },
        approvalUrl: { type: 'string' },
        cadence_run_id: { type: ['string', 'null'] },
        cadence_status: { type: ['string', 'null'] },
        provider: { type: ['string', 'null'] },
        providerMessageId: { type: ['string', 'null'] },
        simulated: { type: 'boolean' },
        delivery_status: {
          type: ['string', 'null'],
          enum: ['simulated', 'queued', 'provider_accepted', 'delivered', 'failed', 'unknown', null],
        },
      },
      ['ok', 'status'],
    ),
    InboxThreadsResponse: envelope(
      {
        threads: arrRef('InboxThreadRecord'),
        next_cursor: { type: ['string', 'null'] },
      },
      ['ok', 'threads', 'next_cursor'],
    ),
    InboxBootstrapResponse: envelope(
      {
        threads: arrRef('InboxThreadRecord'),
        next_cursor: { type: ['string', 'null'] },
        templates: arrRef('EmailTemplateRecord'),
        cadences: arrRef('CadenceRunRecord'),
        mailboxes: arrRef('MailboxRecord'),
        integrations: nullableRef('IntegrationsStatusResponse'),
        people: arrRef('PersonRecord'),
        deals: arrRef('DealRecord'),
        sequence_templates: arrRef('EmailTemplateRecord'),
      },
      ['ok', 'threads', 'next_cursor', 'templates', 'cadences', 'mailboxes', 'people', 'deals'],
    ),
    ScimUserResource: obj(
      {
        schemas: strArr,
        id: { type: 'string' },
        userName: { type: 'string' },
        displayName: { type: 'string' },
        active: { type: 'boolean' },
        emails: arrRef('ScimEmailEntry'),
      },
      { required: ['schemas', 'id', 'userName'], additionalProperties: true },
    ),
    ScimListResponse: obj(
      {
        schemas: strArr,
        totalResults: { type: 'integer' },
        Resources: arrRef('ScimUserResource'),
      },
      { required: ['schemas', 'totalResults', 'Resources'], additionalProperties: true },
    ),
    DeliveryHealthEnvelope: envelope(
      {
        generated_at: { type: 'string', format: 'date-time' },
        stale_claim_ms: { type: 'integer' },
        summary: obj(
          {
            awaiting_receipt_count: { type: 'integer', minimum: 0 },
            unknown_outcome_count: { type: 'integer', minimum: 0 },
            acknowledged_unadvanced_count: { type: 'integer', minimum: 0 },
            pending_buyer_effects_count: { type: 'integer', minimum: 0 },
            dead_letter_buyer_effects_count: { type: 'integer', minimum: 0 },
            uncertain_quote_deliveries_count: { type: 'integer', minimum: 0 },
            uncertain_outbound_mail_intents_count: { type: 'integer', minimum: 0 },
            unhealthy_mailboxes_count: { type: 'integer', minimum: 0 },
            pending_approvals_count: { type: 'integer', minimum: 0 },
            consent_suppressed_people_count: { type: 'integer', minimum: 0 },
            consent_stopped_cadences_count: { type: 'integer', minimum: 0 },
            next_scheduled_cadence_at: { type: ['string', 'null'], format: 'date-time' },
          },
          {
            required: [
              'awaiting_receipt_count',
              'unknown_outcome_count',
              'acknowledged_unadvanced_count',
              'pending_buyer_effects_count',
              'dead_letter_buyer_effects_count',
              'uncertain_quote_deliveries_count',
              'uncertain_outbound_mail_intents_count',
              'unhealthy_mailboxes_count',
              'pending_approvals_count',
              'consent_suppressed_people_count',
              'consent_stopped_cadences_count',
              'next_scheduled_cadence_at',
            ],
          },
        ),
        cadence_dispatches: {
          type: 'array',
          items: obj(
            {
              run_id: { type: 'string', format: 'uuid' },
              step_index: { type: 'integer', minimum: 0 },
              cadence_slug: { type: 'string' },
              run_status: { type: 'string' },
              current_step: { type: 'integer', minimum: 0 },
              person_id: { type: 'string', format: 'uuid' },
              person_name: { type: ['string', 'null'] },
              person_email: { type: ['string', 'null'] },
              mailbox_id: { type: 'string', format: 'uuid' },
              mailbox_email: { type: ['string', 'null'] },
              transport: { type: 'string', enum: ['adapter', 'sandbox', 'shadow'] },
              status: {
                type: 'string',
                enum: ['awaiting_receipt', 'unknown_outcome', 'acknowledged_unadvanced'],
              },
              claimed_at: { type: 'string', format: 'date-time' },
              receipt_id: { type: ['string', 'null'] },
              acknowledged_at: { type: ['string', 'null'], format: 'date-time' },
              age_seconds: { type: 'integer', minimum: 0 },
              recommended_action: { type: 'string' },
            },
            {
              required: [
                'run_id',
                'step_index',
                'cadence_slug',
                'run_status',
                'current_step',
                'person_id',
                'mailbox_id',
                'transport',
                'status',
                'claimed_at',
                'age_seconds',
                'recommended_action',
              ],
            },
          ),
        },
        buyer_effects: arrRef('BuyerEffectHealthItem'),
        uncertain_quote_deliveries: arrRef('UncertainQuoteDelivery'),
        uncertain_outbound_mail_intents: arrRef('UncertainOutboundMailIntent'),
        mailboxes: arrRef('MailboxHealthItem'),
        pending_approvals: arrRef('PendingApprovalHealthItem'),
        upcoming_cadences: arrRef('UpcomingCadenceItem'),
      },
      [
        'ok',
        'generated_at',
        'stale_claim_ms',
        'summary',
        'cadence_dispatches',
        'buyer_effects',
        'uncertain_quote_deliveries',
        'uncertain_outbound_mail_intents',
        'mailboxes',
        'pending_approvals',
        'upcoming_cadences',
      ],
    ),
    CadenceDispatchResolveEnvelope: envelope(
      {
        run_id: { type: 'string', format: 'uuid' },
        step_index: { type: 'integer', minimum: 0 },
        action: { type: 'string', enum: ['confirm_sent', 'release_for_retry', 'advance_acknowledged'] },
        receipt_id: { type: 'string' },
        acknowledged_at: { type: ['string', 'null'], format: 'date-time' },
        already_resolved: { type: 'boolean' },
        released: { type: 'boolean' },
        run_status: { type: ['string', 'null'] },
        current_step: { type: ['integer', 'null'] },
        next_run_at: { type: ['string', 'null'], format: 'date-time' },
      },
      ['ok', 'run_id', 'step_index', 'action', 'receipt_id', 'already_resolved', 'released'],
    ),
    BuyerEffectConfirmSentRequest: obj(
      {
        provider_message_id: { type: ['string', 'null'], maxLength: 255 },
        note: { type: ['string', 'null'], maxLength: 1000 },
      },
      { additionalProperties: false },
    ),
    BuyerEffectRetryEnvelope: envelope(
      {
        already_completed: { type: 'boolean' },
        item: ref('BuyerEffectItem'),
        drained: nullableRef('BuyerEffectDrainResult'),
      },
      ['ok', 'already_completed', 'item', 'drained'],
    ),
    QuoteDeliveryConfirmSentRequest: obj(
      {
        provider_message_id: { type: ['string', 'null'], maxLength: 255 },
        reason: { type: 'string', minLength: 1, maxLength: 1000 },
      },
      { required: ['reason'], additionalProperties: false },
    ),
    QuoteDeliveryReleaseRequest: obj(
      {
        reason: { type: 'string', minLength: 1, maxLength: 1000 },
      },
      { required: ['reason'], additionalProperties: false },
    ),
    QuoteDeliveryReconcileEnvelope: envelope(
      {
        already_resolved: { type: 'boolean' },
        quote: ref('QuoteRecord'),
      },
      ['ok', 'already_resolved', 'quote'],
    ),
    OutboundMailDeliveryConfirmSentRequest: obj(
      {
        provider_message_id: { type: ['string', 'null'], maxLength: 512 },
        reason: { type: 'string', minLength: 1, maxLength: 1000 },
      },
      { required: ['reason'], additionalProperties: false },
    ),
    OutboundMailDeliveryReleaseRequest: obj(
      {
        reason: { type: 'string', minLength: 1, maxLength: 1000 },
      },
      { required: ['reason'], additionalProperties: false },
    ),
    OutboundMailDeliveryReconcileEnvelope: envelope(
      {
        already_resolved: { type: 'boolean' },
        intent: ref('OutboundMailIntent'),
      },
      ['ok', 'already_resolved', 'intent'],
    ),
    McpRpcResponse: obj(
      {
        jsonrpc: { type: 'string', const: '2.0' },
        id: { anyOf: [{ type: 'string' }, { type: 'integer' }, { type: 'null' }] },
        result: ref('McpRpcResult'),
        error: ref('McpRpcError'),
      },
      { required: ['jsonrpc', 'id'], additionalProperties: true },
    ),

    // -----------------------------------------------------------------------
    // Zod-Derived Contract Request Schemas (single source of truth)
    // -----------------------------------------------------------------------
    AcceptPublicQuoteRequest: zodToOpenApiSchema(acceptPublicQuoteSchema),
    ApolloEnrichRequest: zodToOpenApiSchema(apolloProspectEnrichRequestSchema),
    ApolloSearchRequest: zodToOpenApiSchema(apolloProspectSearchRequestSchema),
    ApplyFieldBackfillJobRequest: zodToOpenApiSchema(applyFieldBackfillJobSchema),
    AskPipelineProposalRequest: zodToOpenApiSchema(askPipelineProposalSchema),
    AskRequestV24: zodToOpenApiSchema(askRequestV24Schema),
    BatchUpsertRequest: zodToOpenApiSchema(batchUpsertRequestSchema),
    CdpCohortSyncRequest: zodToOpenApiSchema(cdpCohortSyncRequestSchema),
    ChunkedCsvIngestRequest: zodToOpenApiSchema(chunkedCsvIngestRequestSchema),
    ClaimAgentLeaseRequest: zodToOpenApiSchema(claimAgentLeaseSchema),
    ClassifyReplyRequest: zodToOpenApiSchema(classifyReplyRequestSchema),
    ClipperUpsertRequest: zodToOpenApiSchema(clipperUpsertRequestSchema),
    CommercePaymentWebhookRequest: zodToOpenApiSchema(commercePaymentWebhookSchema),
    ComposeRecordEmailRequest: zodToOpenApiSchema(composeRecordEmailSchema),
    CompositeRequest: zodToOpenApiSchema(compositeRequestSchema),
    CreateAbmRoomRequest: zodToOpenApiSchema(createAbmRoomRequestSchema),
    CreateAccountMemoryRequest: zodToOpenApiSchema(createAccountMemorySchema),
    CreateActivityRequest: zodToOpenApiSchema(createActivityRequestSchema),
    CreateAgentPrincipalRequest: zodToOpenApiSchema(createAgentPrincipalSchema),
    CreateAttributionTouchRequest: zodToOpenApiSchema(createAttributionTouchSchema),
    CreateBulkJobRequest: zodToOpenApiSchema(createBulkJobRequestSchema),
    CreateDealDocumentRequest: zodToOpenApiSchema(createDealDocumentSchema),
    CreateFieldBackfillJobRequest: zodToOpenApiSchema(createFieldBackfillJobSchema),
    CreateLinkRequest: zodToOpenApiSchema(createLinkRequestSchema),
    CreateMailboxRequest: zodToOpenApiSchema(createMailboxRequestSchema),
    CreatePipelineRequest: zodToOpenApiSchema(createPipelineRequestSchema),
    CreatePipelineStageRequest: zodToOpenApiSchema(createPipelineStageRequestSchema),
    CreatePortalTokenRequest: zodToOpenApiSchema(createPortalTokenRequestSchema),
    CreatePriceBookRequest: zodToOpenApiSchema(createPriceBookSchema),
    CreateProductRequest: zodToOpenApiSchema(createProductSchema),
    CreateQuoteRequest: zodToOpenApiSchema(createQuoteRequestSchema),
    CreateSavedViewRequest: zodToOpenApiSchema(createSavedViewSchema),
    CreateTaskRequest: zodToOpenApiSchema(createTaskRequestSchema),
    CreateWebhookSubscriptionRequest: zodToOpenApiSchema(createWebhookSubscriptionSchema),
    CrmConfigPack: zodToOpenApiSchema(crmConfigPackSchema),
    CsvBulkRequest: zodToOpenApiSchema(csvBulkRequestSchema),
    CustomAnalyticsQueryRequest: zodToOpenApiSchema(customAnalyticsQuerySchema),
    CustomRolePolicyRequest: zodToOpenApiSchema(customRolePolicySchema),
    DealOutcomeReturnStrokeRequest: zodToOpenApiSchema(dealOutcomeReturnStrokeSchema),
    DecideAgentProposalRequest: zodToOpenApiSchema(decideAgentProposalRequestSchema),
    DeletePipelineRequest: zodToOpenApiSchema(deletePipelineRequestSchema),
    DeletePipelineStageRequest: zodToOpenApiSchema(deletePipelineStageRequestSchema),
    EnrichBatchRequest: zodToOpenApiSchema(enrichBatchRequestSchema),
    EnrichRecordRequest: zodToOpenApiSchema(enrichRecordRequestSchema),
    EnrichmentPolicyUpsertRequest: zodToOpenApiSchema(enrichmentPolicyUpsertSchema),
    EnrollCadenceRequest: zodToOpenApiSchema(enrollCadenceRequestSchema),
    EstateCommerceOrderSyncRequest: zodToOpenApiSchema(estateCommerceOrderSyncSchema),
    EstateHelpdeskTicketRequest: zodToOpenApiSchema(estateHelpdeskTicketSchema),
    EstateSubscriptionRenewalRequest: zodToOpenApiSchema(estateSubscriptionRenewalSchema),
    GtmCaptureRequest: zodToOpenApiSchema(gtmCaptureRequestSchema),
    GtmConfigBundleRequest: zodToOpenApiSchema(gtmConfigBundleSchema),
    GtmScoringPolicyRequest: zodToOpenApiSchema(gtmScoringPolicySchema),
    HybridSearchRequest: zodToOpenApiSchema(hybridSearchRequestSchema),
    InboundBccWebhookRequest: zodToOpenApiSchema(inboundBccWebhookSchema),
    InboundLeadRouteRequest: zodToOpenApiSchema(inboundLeadRouteRequestSchema),
    InboundReplyWebhookRequest: zodToOpenApiSchema(inboundReplyWebhookSchema),
    ListEntryRequest: zodToOpenApiSchema(listEntryRequestSchema),
    PatchListEntryValuesRequest: zodToOpenApiSchema(patchListEntryValuesRequestSchema),
    UpdateListSchemaRequest: zodToOpenApiSchema(updateListSchemaRequestSchema),
    UndoRecordMergeRequest: zodToOpenApiSchema(undoRecordMergeRequestSchema),
    LogAgentRunRequest: zodToOpenApiSchema(logAgentRunSchema),
    MailboxLimitsUpdateRequest: zodToOpenApiSchema(mailboxLimitsUpdateSchema),
    StartMailboxBackfillRequest: {
      type: 'object',
      additionalProperties: false,
      properties: {
        window_days: { type: 'integer', enum: [30, 90, 180, 365, 730], default: 90 },
        anchor_at: { type: 'string', format: 'date-time' },
        max_messages: { type: 'integer', minimum: 1, maximum: 100000, default: 5000 },
      },
    },
    VerifyReplyRoutingRequest: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target_address: { type: 'string', format: 'email' },
        ttl_minutes: { type: 'integer', minimum: 5, maximum: 1440, default: 60 },
        warrant_token: { type: 'string', minLength: 8, maxLength: 4096 },
      },
    },
    MergeRecordsRequest: zodToOpenApiSchema(mergeRecordsRequestSchema),
    MigrationImportRequest: zodToOpenApiSchema(migrationImportRequestSchema),
    NlFilterRequest: zodToOpenApiSchema(nlFilterRequestSchema),
    PipelineWaterfallRequest: zodToOpenApiSchema(pipelineWaterfallRequestSchema),
    PortalBrandingRequest: zodToOpenApiSchema(portalBrandingSchema),
    PriceQuotePreviewRequest: zodToOpenApiSchema(priceQuotePreviewSchema),
    PublicBookingSubmitRequest: zodToOpenApiSchema(publicBookingSubmitSchema),
    PublicLeadFormSubmitRequest: zodToOpenApiSchema(publicLeadFormSubmitSchema),
    PublicPricingEstimatorSubmitRequest: zodToOpenApiSchema(publicPricingEstimatorSubmitSchema),
    PublicQuoteCheckoutRequest: zodToOpenApiSchema(publicQuoteCheckoutSchema),
    PublicQuoteDocumentSubmitRequest: zodToOpenApiSchema(publicQuoteDocumentSubmitSchema),
    PublicTrackerIngestRequest: zodToOpenApiSchema(publicTrackerIngestSchema),
    AgentProposalKind: zodToOpenApiSchema(agentProposalKindSchema),
    QueueAgentProposalRequest: zodToOpenApiSchema(queueAgentProposalRequestSchema),
    RecordLayoutUpsertRequest: zodToOpenApiSchema(recordLayoutUpsertSchema),
    ReindexEmbeddingsRequest: zodToOpenApiSchema(reindexEmbeddingsRequestSchema),
    ReleaseAgentLeaseRequest: zodToOpenApiSchema(releaseAgentLeaseSchema),
    ReorderReportWidgetsRequest: zodToOpenApiSchema(reorderReportWidgetsSchema),
    ReplacePipelineStagesRequest: zodToOpenApiSchema(replacePipelineStagesRequestSchema),
    ReportDashboardUpsertRequest: zodToOpenApiSchema(reportDashboardUpsertSchema),
    ReportWidgetUpsertRequest: zodToOpenApiSchema(reportWidgetV24UpsertSchema),
    RunShadowEvalRequest: zodToOpenApiSchema(runShadowEvalSchema),
    ScimTokenCreateRequest: zodToOpenApiSchema(scimTokenCreateSchema),
    ScimUserUpsertRequest: zodToOpenApiSchema(scimUserUpsertSchema),
    SendMailboxEmailRequest: zodToOpenApiSchema(sendMailboxEmailRequestSchema),
    SimulateActionRequest: zodToOpenApiSchema(simulateActionRequestSchema),
    SlackConnectionUpsertRequest: zodToOpenApiSchema(slackConnectionUpsertSchema),
    SlackNotifyRequest: zodToOpenApiSchema(slackNotifyRequestSchema),
    SsoProviderUpsertRequest: zodToOpenApiSchema(ssoProviderUpsertSchema),
    SyncMailboxRequest: zodToOpenApiSchema(syncMailboxRequestSchema),
    TeamUpsertRequest: zodToOpenApiSchema(teamUpsertSchema),
    TerritoryRuleUpsertRequest: zodToOpenApiSchema(territoryRuleUpsertSchema),
    TranscriptIngestRequest: zodToOpenApiSchema(transcriptIngestRequestSchema),
    TransferDealPipelineRequest: zodToOpenApiSchema(transferDealPipelineRequestSchema),
    UpdateAgentPrincipalRequest: zodToOpenApiSchema(updateAgentPrincipalSchema),
    UpdatePipelineRequest: zodToOpenApiSchema(updatePipelineRequestSchema),
    UpdatePipelineStageRequest: zodToOpenApiSchema(updatePipelineStageRequestSchema),
    UpdateQuotasRequest: zodToOpenApiSchema(updateQuotasRequestSchema),
    UpdateTaskRequest: zodToOpenApiSchema(updateTaskRequestSchema),
    UpdateWebhookSubscriptionRequest: zodToOpenApiSchema(updateWebhookSubscriptionSchema),
    UploadDealDocumentRequest: zodToOpenApiSchema(uploadDealDocumentSchema),
    UpsertCalendarConnectionRequest: zodToOpenApiSchema(upsertCalendarConnectionSchema),
    UpsertEmailTemplateRequest: zodToOpenApiSchema(upsertEmailTemplateSchema),
    UpsertFxRateRequest: zodToOpenApiSchema(upsertFxRateSchema),
    UpsertPlaybookRuleRequest: zodToOpenApiSchema(upsertPlaybookRuleSchema),
    UpsertRepQuotaRequest: zodToOpenApiSchema(upsertRepQuotaSchema),
    ViewColumnsConfigRequest: zodToOpenApiSchema(viewColumnsConfigSchema),

    // -----------------------------------------------------------------------
    // Typed Request Schemas for Inline-Parsed Endpoints
    // -----------------------------------------------------------------------
    ConfigPackEnvelopeRequest: obj(
      {
        pack: { $ref: '#/components/schemas/CrmConfigPack' },
        dryRun: { type: 'boolean', default: true },
        prune: { type: 'boolean', default: false },
        expectedRevision: { type: ['string', 'null'] },
        expectedPlanHash: { type: ['string', 'null'] },
      },
      { required: ['pack'] },
    ),
    RecordQueryRequest: obj({
      filter: { anyOf: [anyObj, { type: 'null' }] },
      sort: {
        anyOf: [
          obj(
            {
              field: { type: 'string' },
              dir: { type: 'string', enum: ['asc', 'desc'] },
            },
            { required: ['field', 'dir'], additionalProperties: false },
          ),
          { type: 'null' },
        ],
      },
      cursor: { anyOf: [{ $ref: '#/components/schemas/RecordQueryCursor' }, { type: 'null' }] },
      limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
      compact: { type: 'boolean', default: false },
      fields: strArr,
    }),
    RecordExportCsvRequest: obj(
      {
        filter: { anyOf: [anyObj, { type: 'null' }] },
        search: { type: ['string', 'null'], maxLength: 500 },
        sort: {
          anyOf: [
            obj(
              {
                field: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,62}$' },
                dir: { type: 'string', enum: ['asc', 'desc'], default: 'desc' },
              },
              { required: ['field'] },
            ),
            { type: 'null' },
          ],
        },
        columns: {
          anyOf: [
            {
              type: 'array',
              minItems: 1,
              maxItems: 100,
              items: {
                anyOf: [
                  { type: 'string' },
                  obj(
                    {
                      key: { type: 'string' },
                      label: { type: 'string', maxLength: 128 },
                      money: { type: 'boolean' },
                    },
                    { required: ['key'] },
                  ),
                ],
              },
            },
            { type: 'null' },
          ],
        },
        max_rows: { type: ['integer', 'null'], minimum: 1, maximum: 50_000, default: 10_000 },
        bom: { type: ['boolean', 'null'], default: false },
      },
      { additionalProperties: false },
    ),
    RecordMutationRequest: obj(
      {
        name: { type: 'string' },
        title: { type: 'string' },
        domain: { type: 'string' },
        email: { type: 'string', format: 'email' },
        first_name: { type: 'string' },
        last_name: { type: 'string' },
        owner_id: { type: ['string', 'null'] },
        team_id: { type: ['string', 'null'] },
        pipeline_slug: { type: 'string' },
        stage_slug: { type: 'string' },
        amount_cents: { type: 'integer' },
        currency: { type: 'string', pattern: '^[A-Z]{3}$' },
        custom_fields: anyObj,
      },
      { additionalProperties: true },
    ),
    StageApprovalRequest: obj(
      {
        target_stage: { type: 'string', minLength: 1 },
        patch: anyObj,
      },
      { required: ['target_stage'] },
    ),
    QuoteDecideRequest: obj(
      {
        decision: { type: 'string', enum: ['approve', 'decline'] },
        reason_code: { type: 'string' },
        note: { type: 'string' },
        recipient_email: { type: 'string', format: 'email' },
        warrant_token: { type: 'string' },
      },
      { required: ['decision'] },
    ),
    QuoteIssueRequest: obj({
      recipient_email: { type: 'string', format: 'email' },
      warrant_token: { type: 'string' },
    }),
    ImapMailboxConnectRequest: obj(
      {
        email_address: { type: 'string', format: 'email' },
        username: { type: 'string' },
        password: { type: 'string' },
        imap_host: { type: 'string' },
        imap_port: { type: 'integer', minimum: 1, maximum: 65535 },
        smtp_host: { type: 'string' },
        smtp_port: { type: 'integer', minimum: 1, maximum: 65535 },
        caldav_url: { type: 'string', format: 'uri' },
        timezone: { type: 'string', default: 'America/New_York' },
        privacy_tier: {
          type: 'string',
          enum: ['metadata_only', 'subject_and_metadata', 'full_content'],
          default: 'metadata_only',
        },
        daily_send_cap: { type: 'integer', minimum: 1, maximum: 500, default: 100 },
      },
      { required: ['email_address', 'password', 'imap_host', 'imap_port', 'smtp_host', 'smtp_port'] },
    ),
    StandaloneAuthSetupRequest: obj(
      {
        email: { type: 'string', format: 'email' },
        password: { type: 'string', minLength: 10, maxLength: 256 },
        display_name: { type: 'string', minLength: 1, maxLength: 160 },
        org_id: { type: 'string' },
      },
      { required: ['email', 'password', 'display_name'] },
    ),
    StandaloneAuthLoginRequest: obj(
      {
        email: { type: 'string', format: 'email' },
        password: { type: 'string', minLength: 1, maxLength: 256 },
        org_id: { type: 'string' },
      },
      { required: ['email', 'password'] },
    ),
    StandaloneUserCreateRequest: obj(
      {
        email: { type: 'string', format: 'email' },
        password: { type: 'string', minLength: 10, maxLength: 256 },
        display_name: { type: 'string', minLength: 1, maxLength: 160 },
        role: { type: 'string', enum: ['admin', 'manager', 'rep', 'read_only'], default: 'rep' },
      },
      { required: ['email', 'password', 'display_name'] },
    ),
    WarrantRejectRequest: obj({
      reason: { type: 'string', maxLength: 500 },
    }),
    DealMilestoneUpsertRequest: obj({
      id: { type: 'string', format: 'uuid' },
      title: { type: 'string', minLength: 1, maxLength: 240 },
      owner_side: { type: 'string', enum: ['buyer', 'seller', 'joint'], default: 'joint' },
      owner_name: { type: ['string', 'null'], maxLength: 160 },
      due_date: { type: ['string', 'null'], format: 'date' },
      status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'blocked'], default: 'pending' },
      position: { type: 'integer', minimum: 0 },
    }),
    DealMilestonePatchRequest: obj(
      {
        status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'blocked'] },
      },
      { required: ['status'] },
    ),
    DealCommentCreateRequest: obj(
      {
        body_text: { type: 'string', minLength: 1, maxLength: 5000 },
        author_name: { type: 'string', maxLength: 160 },
        author_email: { type: 'string', format: 'email' },
        quote_id: { type: 'string', format: 'uuid' },
      },
      { required: ['body_text'] },
    ),
    QuoteSignersPutRequest: obj(
      {
        signers: {
          type: 'array',
          maxItems: 20,
          items: obj(
            {
              signer_role: { type: 'string', enum: ['business', 'legal', 'finance', 'executive'], default: 'business' },
              signer_name: { type: 'string', minLength: 1, maxLength: 160 },
              signer_email: { type: 'string', format: 'email' },
              signing_order: { type: 'integer', minimum: 1 },
            },
            { required: ['signer_name', 'signer_email'] },
          ),
        },
      },
      { required: ['signers'] },
    ),
    PublicQuoteCommentRequest: obj(
      {
        author_name: { type: 'string', minLength: 1, maxLength: 160 },
        author_email: { type: 'string', format: 'email' },
        body_text: { type: 'string', minLength: 1, maxLength: 5000 },
      },
      { required: ['author_name', 'body_text'] },
    ),
    PublicMilestoneToggleRequest: obj(
      {
        status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'blocked'] },
      },
      { required: ['status'] },
    ),
    OAuthStartRequest: obj({
      scope_preset: {
        type: 'string',
        enum: ['mail_only', 'calendar_only', 'mail_and_calendar'],
        default: 'mail_and_calendar',
      },
      privacy_tier: {
        type: 'string',
        enum: ['metadata_only', 'subject_and_metadata', 'full_content'],
      },
      privacy_mode: {
        type: 'string',
        enum: ['metadata_only', 'subject_and_metadata', 'full_content'],
      },
      return_to: { type: 'string' },
      login_hint: { type: 'string', format: 'email' },
    }),
    OAuthRevokeRequest: obj(
      {
        binding_ref: { type: 'string', minLength: 1 },
      },
      { required: ['binding_ref'] },
    ),
    CadenceBatchRequest: obj(
      {
        sequence_slug: { type: 'string', minLength: 1 },
        person_ids: { type: 'array', items: { type: 'string', format: 'uuid' } },
        mailbox_ids: { type: 'array', items: { type: 'string', format: 'uuid' } },
        template_id: { type: 'string', format: 'uuid' },
        template_revision: { type: 'string', minLength: 1 },
        max_batch_size: { type: 'integer', minimum: 1 },
      },
      { required: ['sequence_slug', 'person_ids'] },
    ),
    CadenceReasonRequest: obj({
      reason: { type: 'string', maxLength: 500 },
    }),
    SequenceTemplateUpsertRequest: obj(
      {
        slug: { type: 'string', pattern: '^[a-z][a-z0-9_]{1,62}$' },
        name: { type: 'string', minLength: 1 },
        description: { type: ['string', 'null'] },
        status: { type: 'string', enum: ['active', 'paused', 'archived'], default: 'active' },
        stop_on_reply: { type: 'boolean', default: true },
        stop_on_deal_close: { type: 'boolean', default: true },
        ab_enabled: { type: 'boolean', default: false },
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: obj(
            {
              delay_days: { type: 'integer', minimum: 0, maximum: 90 },
              subject: { type: 'string', minLength: 1, maxLength: 200 },
              body_template: { type: 'string', minLength: 1, maxLength: 8000 },
              subject_b: { type: 'string', maxLength: 200 },
              body_template_b: { type: 'string', maxLength: 8000 },
            },
            { required: ['delay_days', 'subject', 'body_template'] },
          ),
        },
      },
      { required: ['slug', 'name', 'steps'] },
    ),
    InboxThreadStatePatchRequest: obj({
      status: { type: 'string', enum: ['open', 'snoozed', 'closed'] },
      assignee_actor_id: { type: ['string', 'null'] },
      priority: { type: 'string', enum: ['normal', 'high', 'urgent'] },
      snoozed_until: { type: ['string', 'null'], format: 'date-time' },
      tags: strArr,
    }),
    InboxThreadNoteCreateRequest: obj(
      {
        body_text: { type: 'string', minLength: 1 },
        author_name: { type: 'string' },
      },
      { required: ['body_text'] },
    ),
    InboxCopilotDraftRequest: obj({
      tone: { type: 'string', enum: ['concise', 'warm', 'executive', 'objection_handle'] },
      instruction: { type: 'string' },
    }),
    AskLegacyRequest: obj(
      {
        question: { type: 'string', minLength: 1 },
        route_context: { type: 'string' },
        record_object_slug: { type: 'string' },
        record_id: { type: 'string', format: 'uuid' },
      },
      { required: ['question'] },
    ),
    AskExecuteRequest: obj(
      {
        session_id: { type: 'string', minLength: 1 },
        action_id: { type: 'string', minLength: 1 },
        mode: { type: 'string', enum: ['execute', 'queue_autopilot'], default: 'execute' },
      },
      { required: ['session_id', 'action_id'] },
    ),
    AskApplySchemaRequest: obj(
      {
        object_slug: { type: 'string', pattern: '^[a-z][a-z0-9_]{1,62}$' },
        field_slug: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,62}$' },
        label: { type: 'string' },
        field_type: { type: 'string', default: 'text' },
        options: strArr,
        run_backfill: { type: 'boolean', default: false },
        backfill_prompt: { type: 'string' },
      },
      { required: ['object_slug', 'field_slug'] },
    ),
    CaptureScanRequest: obj({
      lookback_days: { type: 'integer', minimum: 1 },
      limit: { type: 'integer', minimum: 1, maximum: 500 },
    }),
    CaptureAcceptBatchRequest: obj({
      ids: { type: 'array', items: { type: 'string', format: 'uuid' } },
      min_confidence: { type: 'number', minimum: 0, maximum: 1 },
    }),
    CapturePolicyPutRequest: obj({
      capture_mode: { type: 'string', enum: ['off', 'on_reply', 'on_outbound', 'on_outreach', 'always'] },
      mode: { type: 'string', enum: ['off', 'on_reply', 'on_outbound', 'on_outreach', 'always'] },
      mailbox_key: { type: 'string' },
      exclusion_categories: {
        type: 'array',
        items: obj({
          slug: { type: 'string' },
          name: { type: 'string' },
          label: { type: 'string' },
          description: { type: 'string' },
          applies_to: {
            anyOf: [
              { type: 'string', enum: ['email', 'calendar', 'booking', 'transcript'] },
              { type: 'array', items: { type: 'string', enum: ['email', 'calendar', 'booking', 'transcript'] } },
            ],
          },
          enabled: { type: 'boolean', default: true },
          keywords: strArr,
        }),
      },
    }),
    FilesystemWriteRequest: obj(
      {
        title: { type: 'string' },
        tldr: { type: 'string' },
        content_markdown: { type: 'string' },
        frontmatter: anyObj,
      },
      { required: ['content_markdown'] },
    ),
    FilesystemMoveRequest: obj(
      {
        to_path: { type: 'string', minLength: 1 },
      },
      { required: ['to_path'] },
    ),
    KbProposeRequest: obj({
      target_ref: { type: 'string' },
      path: { type: 'string' },
      title: { type: 'string' },
      tldr: { type: 'string' },
      rationale: { type: 'string' },
      proposed_markdown: { type: 'string' },
      content_markdown: { type: 'string' },
      decline_code: {
        type: 'string',
        enum: ['missing_business_rule', 'wrong_judgment', 'wrong_tone_or_creative', 'bad_or_stale_data', 'timing_only'],
      },
    }),
    UserMemoryCreateRequest: obj(
      {
        content: { type: 'string', minLength: 1, maxLength: 1000 },
        kind: { type: 'string', enum: ['preference', 'follow_up', 'correction', 'context'] },
      },
      { required: ['content'] },
    ),
    GovernancePoliciesPutRequest: obj({
      policies: {
        type: 'array',
        items: obj(
          {
            channel: { type: 'string', enum: ['in_app', 'agents', 'api'] },
            domain: { type: 'string', enum: ['data_model', 'playbooks', 'connectors', 'deletion'] },
            level: { type: 'string', enum: ['owners_only', 'owners_and_admins', 'no_one'] },
          },
          { required: ['channel', 'domain', 'level'] },
        ),
      },
      policy: anyObj,
    }),
    AgentSettingsPutRequest: obj({
      record_writes: {
        type: 'string',
        enum: ['ask', 'ask_every_time', 'auto_run', 'auto_approve', 'always_allow', 'never'],
      },
      record_edits: {
        type: 'string',
        enum: ['ask', 'ask_every_time', 'auto_run', 'auto_approve', 'always_allow', 'never'],
      },
      external_http: {
        type: 'string',
        enum: ['ask', 'ask_every_time', 'auto_run', 'auto_approve', 'always_allow', 'never'],
      },
      external_calls: {
        type: 'string',
        enum: ['ask', 'ask_every_time', 'auto_run', 'auto_approve', 'always_allow', 'never'],
      },
    }),
    McpConnectorUpsertRequest: obj(
      {
        slug: { type: 'string', pattern: '^[a-z0-9_-]{2,64}$' },
        name: { type: 'string', minLength: 1, maxLength: 200 },
        endpoint_url: { type: 'string', format: 'uri' },
        transport: { type: 'string', enum: ['streamable_http', 'archway_estate'], default: 'streamable_http' },
        auth_mode: {
          type: 'string',
          enum: ['none', 'sealed_vault_ref', 'connect_binding_ref', 'estate_oidc'],
          default: 'none',
        },
        credential_ref: {
          type: ['string', 'null'],
          description: 'vault:... or connect:<profile>/<binding> matching auth_mode; disallowed when auth_mode is none',
        },
        allow_in_playbooks: { type: 'boolean', default: false },
        allow_writes: { type: 'boolean', default: false },
        status: { type: 'string', enum: ['active', 'paused', 'error'], default: 'active' },
      },
      { required: ['slug', 'name', 'endpoint_url'] },
    ),
    McpConnectorInvokeRequest: obj(
      {
        tool_name: { type: 'string', minLength: 1 },
        arguments: anyObj,
        warrant_token: { type: 'string' },
      },
      { required: ['tool_name'] },
    ),
    ValidationRuleUpsertRequest: obj(
      {
        slug: { type: 'string', pattern: '^[a-z0-9_-]{2,64}$' },
        name: { type: 'string', minLength: 1, maxLength: 200 },
        object_slug: { type: 'string', pattern: '^[a-z][a-z0-9_]{1,62}$', default: 'deal' },
        description: { type: ['string', 'null'], maxLength: 2000 },
        enabled: { type: 'boolean', default: true },
        conditions: anyObj,
        requirements: anyObj,
      },
      { required: ['slug', 'name', 'object_slug'] },
    ),
    FormulaFieldUpsertRequest: obj(
      {
        slug: { type: 'string', pattern: '^[a-z0-9_]{2,64}$' },
        object_slug: { type: 'string', pattern: '^[a-z][a-z0-9_]{1,62}$', default: 'deal' },
        label: { type: 'string', minLength: 1, maxLength: 200 },
        expression: { type: 'string', minLength: 1, maxLength: 1000 },
        output_type: { type: 'string', enum: ['number', 'currency', 'boolean', 'text'], default: 'number' },
        description: { type: ['string', 'null'], maxLength: 2000 },
        enabled: { type: 'boolean', default: true },
      },
      { required: ['slug', 'object_slug', 'label', 'expression'] },
    ),
    MeetingPrepCreateRequest: obj({
      object_slug: { type: 'string', default: 'deal' },
      record_id: { type: 'string', format: 'uuid' },
      booking_id: { type: 'string', format: 'uuid' },
      title: { type: 'string' },
    }),
    MeetingPrepCorrectionPatchRequest: obj(
      {
        correction: { type: 'string', minLength: 1 },
        section: { type: 'string' },
      },
      { required: ['correction'] },
    ),
    NotificationsReadRequest: obj({
      ids: { type: 'array', items: { type: 'string', format: 'uuid' } },
      all: { type: 'boolean' },
      recipient_actor_id: { type: 'string' },
    }),
    SemanticSearchRequest: obj(
      {
        query: { type: 'string', minLength: 1 },
        object_slug: { type: 'string' },
        source_kinds: strArr,
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 15 },
      },
      { required: ['query'] },
    ),
    EmailTrackingEventCreateRequest: obj(
      {
        message_ref: { type: 'string', minLength: 1 },
        event_type: { type: 'string', enum: ['sent', 'open', 'click', 'reply', 'bounce', 'unsubscribe'] },
        cadence_run_id: { type: 'string', format: 'uuid' },
        template_slug: { type: 'string' },
        variant_key: { type: 'string', enum: ['A', 'B'], default: 'A' },
        object_slug: { type: 'string' },
        record_id: { type: 'string', format: 'uuid' },
        recipient_email: { type: 'string', format: 'email' },
        target_url: { type: 'string', format: 'uri' },
      },
      { required: ['message_ref', 'event_type'] },
    ),
    TerritoryEvaluateRequest: obj({
      object_slug: { type: 'string', enum: ['company', 'person', 'deal'], default: 'company' },
      record: anyObj,
      commit_cursor: { type: 'boolean', default: false },
    }),
    ScimPatchRequest: obj(
      {
        schemas: strArr,
        Operations: {
          type: 'array',
          items: obj(
            {
              op: { type: 'string', enum: ['add', 'replace', 'remove'] },
              path: { type: 'string' },
              value: {},
            },
            { required: ['op'] },
          ),
        },
      },
      { required: ['Operations'] },
    ),
    PricingObjectionAutopilotRequest: obj(
      {
        deal_id: { type: 'string', format: 'uuid' },
        person_id: { type: 'string', format: 'uuid' },
        buyer_email: { type: 'string', format: 'email' },
        requested_discount_bps: { type: 'integer', minimum: 0, maximum: 10_000, default: 500 },
        requested_net_terms_days: { type: 'integer', minimum: 0 },
        max_auto_discount_bps: { type: 'integer', minimum: 0, maximum: 10_000, default: 1000 },
        objection_summary: { type: 'string' },
        target_currency: { type: 'string', pattern: '^[A-Z]{3}$' },
      },
      { required: ['deal_id', 'buyer_email'] },
    ),
    StaleDealRescueAutopilotRequest: obj(
      {
        deal_id: { type: 'string', format: 'uuid' },
        person_id: { type: 'string', format: 'uuid' },
        days_since_activity: { type: 'number', minimum: 0, default: 14 },
      },
      { required: ['deal_id'] },
    ),
    TranscriptWebhookRequest: obj(
      {
        deal_id: { type: 'string', format: 'uuid' },
        deal_title: { type: 'string' },
        missing_stage_gate_fields: strArr,
        target_stage: { type: 'string' },
        payload: anyObj,
        title: { type: 'string' },
        transcript_text: { type: 'string' },
        attendees: strArr,
        occurred_at: { type: 'string', format: 'date-time' },
      },
      { additionalProperties: true },
    ),
    QueueProposalsRequest: obj({
      max_count: { type: 'integer', minimum: 1, maximum: 10, default: 5 },
      max_days: { type: 'integer', minimum: 0, maximum: 365, default: 60 },
      min_amount_cents: { type: 'integer', minimum: 0, default: 2_500_000 },
      deal_ids: { type: 'array', items: { type: 'string', format: 'uuid' } },
    }),
    PromoteLaneRequest: obj({
      target_lane: { type: 'string', enum: ['HIGH', 'MID', 'LOW'], default: 'HIGH' },
      reason: { type: 'string', maxLength: 500 },
      queue_today_draft: { type: 'boolean', default: true },
    }),
    GtmDreamRequest: obj({
      apply: { type: 'boolean', default: false },
    }),
    GtmSimulateJourneyRequest: obj({
      company_name: { type: 'string' },
      domain: { type: 'string' },
      email: { type: 'string', format: 'email' },
      full_name: { type: 'string' },
      title: { type: 'string' },
    }),
    GtmCommandSweepRequest: obj({
      dry_run: { type: 'boolean', default: false },
      max_per_category: { type: 'integer', minimum: 1, maximum: 8, default: 3 },
    }),
    ExecutiveDigestRequest: obj({
      quarter: { type: 'string', example: '2026-Q4' },
      currency: { type: 'string', pattern: '^[A-Z]{3}$', default: 'USD' },
      dispatch_webhooks: { type: 'boolean', default: false },
    }),
    EvidenceDropRequest: obj({
      quarter: { type: 'string', example: '2026-Q4' },
    }),
    AnalyticsSnapshotRequest: obj({
      snapshot_date: { type: 'string', format: 'date' },
    }),
    RottingSweepRequest: obj({
      now: { type: 'string', format: 'date-time' },
    }),
    CadenceDispatchResolveRequest: obj(
      {
        action: { type: 'string', enum: ['confirm_sent', 'release_for_retry', 'advance_acknowledged'] },
        receipt_id: { type: ['string', 'null'], maxLength: 255 },
        note: { type: ['string', 'null'], maxLength: 1000 },
      },
      { required: ['action'], additionalProperties: false },
    ),
    AgentKillSwitchRequest: obj({
      reason: { type: 'string', maxLength: 500 },
    }),
    McpJsonRpcRequest: obj(
      {
        jsonrpc: { type: 'string', const: '2.0' },
        id: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
        method: { type: 'string' },
        params: anyObj,
      },
      { required: ['jsonrpc', 'method'] },
    ),
  };
}

export function buildCrmOpenApiSpec(serverUrl = 'http://127.0.0.1:4201'): Record<string, unknown> {
  const bearerSecurity = [{ bearerAuth: [] }];
  const schemaRef = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const errRef = (status: string) => ({ [status]: { $ref: '#/components/responses/Error' } });
  const jsonResponse = (status: string, description: string, schema: string) => ({
    [status]: {
      description,
      content: { 'application/json': { schema: schemaRef(schema) } },
    },
  });
  const mediaResponse = (status: string, description: string, contentType: string, schema: OpenApiSchema = { type: 'string' }) => ({
    [status]: {
      description,
      content: { [contentType]: { schema } },
    },
  });

  type OpDef = {
    tags: string[];
    summary: string;
    auth?: boolean;
    params?: OpenApiParam[];
    body?: string;
    bodyRequired?: boolean;
    bodyMediaType?: string;
    bodySchema?: OpenApiSchema;
    response?: string;
    status?: string;
    responses?: Record<string, unknown>;
    errors?: string[];
  };

  const paths: Record<string, OpenApiPathItem> = {};

  const route = (
    method: 'get' | 'post' | 'put' | 'patch' | 'delete',
    routePath: string,
    def: OpDef,
  ): void => {
    const parameters = extractPathParams(routePath, def.params);
    const op: OpenApiOperation = {
      tags: def.tags,
      summary: def.summary,
    };
    if (def.auth !== false) {
      op.security = bearerSecurity;
    }
    if (parameters.length > 0) {
      op.parameters = parameters;
    }
    if (def.body) {
      op.requestBody = {
        required: def.bodyRequired !== false,
        content: { [def.bodyMediaType ?? 'application/json']: { schema: schemaRef(def.body) } },
      };
    } else if (def.bodySchema) {
      op.requestBody = {
        required: def.bodyRequired !== false,
        content: { [def.bodyMediaType ?? 'application/json']: { schema: def.bodySchema } },
      };
    }
    if (!def.responses && !def.response) {
      throw new Error(`OpenAPI route ${method.toUpperCase()} ${routePath} must declare an explicit strict response schema`);
    }
    const responses: Record<string, unknown> = def.responses
      ? { ...def.responses }
      : jsonResponse(def.status ?? '200', def.status === '201' ? 'Created' : def.status === '202' ? 'Accepted' : 'OK', def.response!);
    if (def.auth !== false && routePath.startsWith('/v1/')) {
      Object.assign(responses, errRef('401'));
    }
    for (const errStatus of def.errors ?? []) {
      Object.assign(responses, errRef(errStatus));
    }
    op.responses = responses;
    if (!paths[routePath]) paths[routePath] = {};
    paths[routePath]![method] = op;
  };

  const qParam = (name: string, schema: OpenApiSchema = { type: 'string' }, required = false): OpenApiParam => ({
    name,
    in: 'query',
    ...(required ? { required: true } : {}),
    schema,
  });

  // =========================================================================
  // System & Agent Discovery (Root + /v1)
  // =========================================================================
  route('get', '/healthz', {
    tags: ['System'],
    auth: false,
    summary: 'Health and AI readiness probe',
    response: 'HealthEnvelope',
  });
  route('get', '/readyz', {
    tags: ['System'],
    auth: false,
    summary: 'Database readiness probe',
    responses: { ...jsonResponse('200', 'OK', 'HealthEnvelope'), ...errRef('503') },
  });
  route('get', '/docs', {
    tags: ['System'],
    auth: false,
    summary: 'Redirect to API explorer',
    responses: { '302': { description: 'Redirect to /v1/docs' } },
  });
  route('get', '/llms.txt', {
    tags: ['Agent Discovery'],
    auth: false,
    summary: 'Root llms.txt quick-connect',
    responses: mediaResponse('200', 'Plain-text llms.txt specification', 'text/plain'),
  });
  route('get', '/llms-full.txt', {
    tags: ['Agent Discovery'],
    auth: false,
    summary: 'Root llms-full.txt reference',
    responses: mediaResponse('200', 'Full LLMs Markdown reference', 'text/markdown'),
  });
  route('get', '/.well-known/agent-card.json', {
    tags: ['Agent Discovery'],
    auth: false,
    summary: 'Well-known A2A Agent Card',
    response: 'AgentCardDocument',
  });
  route('get', '/v1/openapi.json', {
    tags: ['System'],
    auth: false,
    summary: 'OpenAPI 3.1 specification',
    response: 'OpenApiDocument',
  });
  route('get', '/v1/docs', {
    tags: ['System'],
    auth: false,
    summary: 'Interactive OpenAPI explorer',
    responses: mediaResponse('200', 'Interactive HTML API explorer', 'text/html'),
  });
  route('get', '/v1/agent-card.json', {
    tags: ['Agent Discovery'],
    auth: false,
    summary: 'A2A Agent Card',
    response: 'AgentCardDocument',
  });
  route('get', '/v1/llms.txt', {
    tags: ['Agent Discovery'],
    auth: false,
    summary: 'Agent quick-connect spec',
    responses: mediaResponse('200', 'Plain-text llms.txt specification', 'text/plain'),
  });
  route('get', '/v1/llms-full.txt', {
    tags: ['Agent Discovery'],
    auth: false,
    summary: 'Full Markdown API reference',
    responses: mediaResponse('200', 'Full LLMs text reference', 'text/markdown'),
  });
  route('get', '/v1/extensions/manifest', {
    tags: ['System'],
    auth: false,
    summary: 'Fetch Flows extension manifest',
    response: 'ExtensionManifestDocument',
  });
  route('get', '/v1/extensions/templates', {
    tags: ['System'],
    auth: false,
    summary: 'Fetch Flows workflow templates',
    response: 'ExtensionTemplatesResponse',
  });
  route('get', '/v1/events/stream', {
    tags: ['System'],
    summary: 'Org SSE event stream',
    responses: mediaResponse('200', 'SSE event stream', 'text/event-stream'),
  });

  // =========================================================================
  // Standalone Auth & Local Warrants
  // =========================================================================
  route('get', '/v1/auth/standalone/status', {
    tags: ['Auth'],
    auth: false,
    summary: 'Standalone auth status',
    params: [qParam('org_id')],
    response: 'StandaloneAuthStatusResponse',
  });
  route('post', '/v1/auth/standalone/setup', {
    tags: ['Auth'],
    auth: false,
    summary: 'Create standalone admin account',
    params: [qParam('org_id')],
    body: 'StandaloneAuthSetupRequest',
    status: '201',
    response: 'AuthEnvelope',
    errors: ['403', '409', '422'],
  });
  route('post', '/v1/auth/standalone/login', {
    tags: ['Auth'],
    auth: false,
    summary: 'Authenticate standalone user',
    params: [qParam('org_id')],
    body: 'StandaloneAuthLoginRequest',
    response: 'AuthEnvelope',
    errors: ['401', '403', '422'],
  });
  route('get', '/v1/auth/me', {
    tags: ['Auth'],
    summary: 'Get current authenticated operator',
    response: 'AuthEnvelope',
    errors: ['401'],
  });
  route('get', '/v1/auth/standalone/users', {
    tags: ['Auth'],
    summary: 'List standalone users',
    response: 'AuthUsersListResponse',
    errors: ['403'],
  });
  route('post', '/v1/auth/standalone/users', {
    tags: ['Auth'],
    summary: 'Create standalone user',
    body: 'StandaloneUserCreateRequest',
    status: '201',
    response: 'AuthUserItemResponse',
    errors: ['400', '403', '409', '422'],
  });
  route('get', '/v1/warrants/pending', {
    tags: ['Agent Governance'],
    summary: 'List local warrants',
    params: [
      qParam('status', { type: 'string', enum: ['pending', 'approved', 'rejected', 'consumed', 'expired', 'all'], default: 'pending' }),
      qParam('limit', { type: 'integer', minimum: 1, maximum: 200, default: 50 }),
    ],
    response: 'WarrantsListResponse',
    errors: ['400', '403'],
  });
  route('get', '/v1/warrants/{actionId}', {
    tags: ['Agent Governance'],
    summary: 'Get local warrant',
    response: 'WarrantDetailResponse',
    errors: ['403', '404'],
  });
  route('post', '/v1/warrants/{actionId}/approve', {
    tags: ['Agent Governance'],
    summary: 'Approve pending warrant',
    response: 'WarrantApproveResponse',
    errors: ['403', '404', '409'],
  });
  route('post', '/v1/warrants/{actionId}/reject', {
    tags: ['Agent Governance'],
    summary: 'Reject pending warrant',
    body: 'WarrantRejectRequest',
    bodyRequired: false,
    response: 'WarrantRejectResponse',
    errors: ['403', '404', '409'],
  });

  // =========================================================================
  // Config, Metadata, Shell, Workspace & Pipelines
  // =========================================================================
  route('get', '/v1/config', {
    tags: ['Config'],
    summary: 'Get latest config revision',
    response: 'ConfigGetResponse',
  });
  route('put', '/v1/config', {
    tags: ['Config'],
    summary: 'Plan or apply config pack',
    body: 'ConfigPackEnvelopeRequest',
    response: 'ConfigApplyResponse',
    errors: ['403', '409', '422'],
  });
  route('get', '/v1/config/export', {
    tags: ['Config'],
    summary: 'Export config pack',
    response: 'ConfigExportResponse',
  });
  route('post', '/v1/config/plan', {
    tags: ['Config'],
    summary: 'Dry-run config pack plan',
    body: 'ConfigPackEnvelopeRequest',
    response: 'ConfigApplyResponse',
    errors: ['403', '422'],
  });
  route('post', '/v1/config/apply', {
    tags: ['Config'],
    summary: 'Apply config pack',
    body: 'ConfigPackEnvelopeRequest',
    response: 'ConfigApplyResponse',
    errors: ['403', '409', '422'],
  });
  route('get', '/v1/today', {
    tags: ['Workspace'],
    summary: 'Get Today action briefing',
    response: 'TodayBriefingResponse',
  });
  route('get', '/v1/shell', {
    tags: ['Workspace'],
    summary: 'Get workspace shell summary',
    response: 'ShellSummaryResponse',
  });
  route('get', '/v1/metadata', {
    tags: ['Metadata'],
    summary: 'Get workspace metadata',
    response: 'MetadataEnvelope',
  });
  route('get', '/v1/pipelines/board', {
    tags: ['Pipelines'],
    summary: 'Get default pipeline board',
    params: [
      qParam('pipeline'),
      qParam('stage_limit', { type: 'integer', minimum: 0, maximum: 200 }),
      qParam('sort', { type: 'string', enum: ['amount_desc', 'updated_desc'] }),
      qParam('owner_id'),
      qParam('q'),
      qParam('rotting_only', { type: 'boolean' }),
    ],
    response: 'PipelineBoardEnvelope',
    errors: ['400', '403', '404'],
  });
  route('get', '/v1/pipelines/{slug}/board', {
    tags: ['Pipelines'],
    summary: 'Get pipeline board',
    params: [
      qParam('stage_limit', { type: 'integer', minimum: 0, maximum: 200 }),
      qParam('sort', { type: 'string', enum: ['amount_desc', 'updated_desc'] }),
      qParam('owner_id'),
      qParam('q'),
      qParam('rotting_only', { type: 'boolean' }),
    ],
    response: 'PipelineBoardEnvelope',
    errors: ['400', '403', '404'],
  });
  route('get', '/v1/pipelines/{slug}/stages/{stageSlug}/deals', {
    tags: ['Pipelines'],
    summary: 'Paginate pipeline stage deals',
    params: [
      qParam('limit', { type: 'integer', minimum: 1, maximum: 200 }),
      qParam('cursor'),
      qParam('sort', { type: 'string', enum: ['amount_desc', 'updated_desc'] }),
      qParam('owner_id'),
      qParam('q'),
      qParam('rotting_only', { type: 'boolean' }),
    ],
    response: 'PipelineStageDealsResponse',
    errors: ['400', '403', '404'],
  });
  route('get', '/v1/pipelines', {
    tags: ['Pipelines'],
    summary: 'List deal pipelines',
    params: [qParam('include_archived', { type: 'boolean' })],
    response: 'PipelinesListResponse',
    errors: ['403'],
  });
  route('post', '/v1/pipelines', {
    tags: ['Pipelines'],
    summary: 'Create deal pipeline',
    body: 'CreatePipelineRequest',
    status: '201',
    response: 'PipelineItemResponse',
    errors: ['400', '403', '409', '422'],
  });
  route('get', '/v1/pipelines/{slug}', {
    tags: ['Pipelines'],
    summary: 'Get deal pipeline',
    response: 'PipelineItemResponse',
    errors: ['403', '404'],
  });
  route('patch', '/v1/pipelines/{slug}', {
    tags: ['Pipelines'],
    summary: 'Update pipeline settings',
    body: 'UpdatePipelineRequest',
    response: 'PipelineItemResponse',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('delete', '/v1/pipelines/{slug}', {
    tags: ['Pipelines'],
    summary: 'Archive or delete pipeline',
    params: [
      qParam('dry_run', { type: 'boolean' }),
      qParam('mode', { type: 'string', enum: ['archive', 'delete'] }),
      qParam('migrate_to_pipeline_slug'),
      qParam('migrate_to_stage_slug'),
    ],
    body: 'DeletePipelineRequest',
    bodyRequired: false,
    response: 'PipelineDeleteResponse',
    errors: ['403', '404', '409'],
  });
  route('post', '/v1/pipelines/{slug}/set-default', {
    tags: ['Pipelines'],
    summary: 'Set default pipeline',
    response: 'PipelineItemResponse',
    errors: ['403', '404', '409'],
  });
  route('post', '/v1/pipelines/{slug}/stages', {
    tags: ['Pipelines'],
    summary: 'Add pipeline stage',
    body: 'CreatePipelineStageRequest',
    status: '201',
    response: 'PipelineItemResponse',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('put', '/v1/pipelines/{slug}/stages', {
    tags: ['Pipelines'],
    summary: 'Replace pipeline stages',
    body: 'ReplacePipelineStagesRequest',
    response: 'PipelineStagesReplaceResponse',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('patch', '/v1/pipelines/{slug}/stages/{stageSlug}', {
    tags: ['Pipelines'],
    summary: 'Update pipeline stage',
    body: 'UpdatePipelineStageRequest',
    response: 'PipelineStageUpdateResponse',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('delete', '/v1/pipelines/{slug}/stages/{stageSlug}', {
    tags: ['Pipelines'],
    summary: 'Delete pipeline stage',
    params: [qParam('migrate_to_stage_slug'), qParam('dry_run', { type: 'boolean' })],
    body: 'DeletePipelineStageRequest',
    bodyRequired: false,
    response: 'PipelineStageDeleteResponse',
    errors: ['403', '404', '409'],
  });
  route('post', '/v1/deals/{id}/transfer-pipeline', {
    tags: ['Pipelines'],
    summary: 'Transfer deal pipeline',
    body: 'TransferDealPipelineRequest',
    response: 'TransferDealPipelineResponse',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('post', '/v1/deals/{dealId}/request-stage-approval', {
    tags: ['Pipelines'],
    summary: 'Request stage approval warrant',
    body: 'StageApprovalRequest',
    responses: {
      ...jsonResponse('200', 'OK', 'StageApprovalResponse'),
      ...jsonResponse('202', 'Accepted', 'StageApprovalResponse'),
    },
    errors: ['400', '403', '404', '409', '422'],
  });

  // =========================================================================
  // Records, Upserts, Links, History, Context, Activities, Tasks, Lists, Bulk
  // =========================================================================
  route('post', '/v1/objects/{slug}/records', {
    tags: ['Records'],
    summary: 'Create record',
    body: 'RecordMutationRequest',
    status: '201',
    response: 'RecordEnvelope',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('get', '/v1/objects/{slug}/records/{id}', {
    tags: ['Records'],
    summary: 'Get record by ID',
    response: 'RecordEnvelope',
    errors: ['403', '404'],
  });
  route('patch', '/v1/objects/{slug}/records/{id}', {
    tags: ['Records'],
    summary: 'Update record fields',
    body: 'RecordMutationRequest',
    response: 'RecordEnvelope',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('delete', '/v1/objects/{slug}/records/{id}', {
    tags: ['Records'],
    summary: 'Soft-archive record',
    response: 'RecordArchiveResponse',
    errors: ['403', '404', '409'],
  });
  route('post', '/v1/objects/{slug}/records/{id}/restore', {
    tags: ['Records'],
    summary: 'Restore soft-deleted record',
    response: 'RecordRestoreResponse',
    errors: ['403', '404', '409'],
  });
  route('get', '/v1/deleted-items', {
    tags: ['Records'],
    summary: 'List soft-deleted items',
    params: [
      qParam('object_slug'),
      qParam('limit', { type: 'integer', minimum: 1, maximum: 200 }),
    ],
    response: 'DeletedItemsResponse',
    errors: ['403'],
  });
  route('put', '/v1/objects/{slug}/upsert/{uniqueField}/{value}', {
    tags: ['Records'],
    summary: 'Upsert record by key',
    body: 'RecordMutationRequest',
    responses: {
      ...jsonResponse('200', 'OK', 'RecordEnvelope'),
      ...jsonResponse('201', 'Created', 'RecordEnvelope'),
    },
    errors: ['400', '403', '409', '422'],
  });
  route('post', '/v1/objects/{slug}/batch/upsert', {
    tags: ['Records'],
    summary: 'Batch upsert records',
    body: 'BatchUpsertRequest',
    response: 'BatchUpsertEnvelope',
    errors: ['400', '403', '409', '422'],
  });
  route('post', '/v1/objects/{slug}/merge', {
    tags: ['Records'],
    summary: 'Merge duplicate records',
    body: 'MergeRecordsRequest',
    response: 'RecordMergeResponse',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('get', '/v1/records/merges', {
    tags: ['Records'],
    summary: 'List record merge snapshots',
    params: [
      qParam('object_slug'),
      qParam('record_id', { type: 'string', format: 'uuid' }),
      qParam('status', { type: 'string', enum: ['applied', 'undone'] }),
      qParam('limit', { type: 'integer', minimum: 1, maximum: 100, default: 50 }),
    ],
    response: 'RecordMergeHistoryResponse',
    errors: ['403', '422'],
  });
  route('post', '/v1/records/merges/{id}/undo', {
    tags: ['Records'],
    summary: 'Undo record merge',
    body: 'UndoRecordMergeRequest',
    response: 'UndoRecordMergeResponse',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('get', '/v1/objects/{slug}/duplicates', {
    tags: ['Records'],
    summary: 'Find duplicate candidates',
    params: [
      { name: 'slug', in: 'path', required: true, schema: { type: 'string', enum: ['company', 'person'] } },
      qParam('min_score_bps', { type: 'integer', minimum: 0, maximum: 10_000 }),
      qParam('limit', { type: 'integer', minimum: 1, maximum: 200 }),
    ],
    response: 'DuplicateCandidatesEnvelope',
    errors: ['400', '403'],
  });
  route('post', '/v1/objects/{slug}/query', {
    tags: ['Records'],
    summary: 'Query records',
    body: 'RecordQueryRequest',
    bodyRequired: false,
    response: 'ListEnvelope',
    errors: ['400', '403', '404', '422'],
  });
  route('post', '/v1/objects/{slug}/export.csv', {
    tags: ['Records'],
    summary: 'Export matching records CSV',
    body: 'RecordExportCsvRequest',
    bodyRequired: false,
    responses: {
      '200': {
        description: 'RFC 4180 CSV attachment with export completeness metadata headers',
        headers: {
          'X-Export-Row-Count': {
            description: 'Exact number of exported CSV data rows (excluding the header row)',
            schema: { type: 'integer', minimum: 0 },
          },
          'X-Export-Truncated': {
            description: 'true when export stopped at the row, byte, or scan-page ceiling',
            schema: { type: 'string', enum: ['true', 'false'] },
          },
          'X-Export-Limit-Rows': {
            description: 'Effective maximum row cap enforced for this export request',
            schema: { type: 'integer', minimum: 1 },
          },
          'X-Export-Limit-Bytes': {
            description: 'Effective maximum UTF-8 byte ceiling enforced for this export response',
            schema: { type: 'integer', minimum: 1 },
          },
        },
        content: { 'text/csv': { schema: { type: 'string' } } },
      },
    },
    errors: ['422'],
  });
  route('get', '/v1/objects/{slug}/records/{id}/360', {
    tags: ['Records'],
    summary: 'Get Record 360 context',
    params: [qParam('compact', { type: 'boolean' })],
    response: 'Record360Envelope',
    errors: ['403', '404'],
  });
  route('get', '/v1/objects/{slug}/records/{id}/context', {
    tags: ['Records'],
    summary: 'Get record context',
    params: [qParam('compact', { type: 'boolean' })],
    response: 'Record360Envelope',
    errors: ['403', '404'],
  });
  route('get', '/v1/objects/{slug}/records/{id}/history', {
    tags: ['Records'],
    summary: 'Get record audit history',
    params: [qParam('field')],
    response: 'HistoryEnvelope',
    errors: ['403', '404'],
  });
  route('get', '/v1/objects/{slug}/records/{id}/relationship', {
    tags: ['Intelligence'],
    summary: 'Get relationship score',
    response: 'RelationshipScoreResponse',
    errors: ['403', '404'],
  });
  route('post', '/v1/objects/{slug}/records/{id}/compose-email', {
    tags: ['Records'],
    summary: 'Send 1:1 record email',
    body: 'ComposeRecordEmailRequest',
    status: '201',
    response: 'ComposeEmailResponse',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('get', '/v1/objects/{slug}/records/{id}/documents', {
    tags: ['Documents'],
    summary: 'List record documents',
    response: 'DocumentsListResponse',
    errors: ['403', '404'],
  });
  route('post', '/v1/objects/{slug}/records/{id}/documents', {
    tags: ['Documents'],
    summary: 'Attach document reference',
    body: 'CreateDealDocumentRequest',
    status: '201',
    response: 'DocumentItemResponse',
    errors: ['400', '403', '404', '422'],
  });
  route('post', '/v1/objects/{slug}/records/{id}/documents/upload', {
    tags: ['Documents'],
    summary: 'Upload deal document',
    body: 'UploadDealDocumentRequest',
    status: '201',
    response: 'DocumentItemResponse',
    errors: ['400', '403', '404', '422'],
  });
  route('get', '/v1/documents/{id}/download', {
    tags: ['Documents'],
    summary: 'Download deal document',
    responses: mediaResponse('200', 'Binary file download', 'application/octet-stream', { type: 'string', format: 'binary' }),
    errors: ['403', '404'],
  });
  route('post', '/v1/objects/{slug}/records/{id}/enrich', {
    tags: ['Enrichment'],
    summary: 'Enrich record',
    body: 'EnrichRecordRequest',
    bodyRequired: false,
    response: 'RecordEnrichResponse',
    errors: ['403', '404', '422'],
  });
  route('post', '/v1/composite', {
    tags: ['Records'],
    summary: 'Execute composite batch',
    body: 'CompositeRequest',
    status: '201',
    response: 'CompositeEnvelope',
    errors: ['400', '403', '409', '422'],
  });
  route('post', '/v1/records/links', {
    tags: ['Records'],
    summary: 'Create record link',
    body: 'CreateLinkRequest',
    status: '201',
    response: 'LinkCreateResponse',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('delete', '/v1/records/links/{id}', {
    tags: ['Records'],
    summary: 'Delete record link',
    response: 'LinkDeleteResponse',
    errors: ['403', '404'],
  });
  route('post', '/v1/activities', {
    tags: ['Records'],
    summary: 'Log activity',
    body: 'CreateActivityRequest',
    status: '201',
    response: 'ActivityEnvelope',
    errors: ['400', '403', '422'],
  });
  route('post', '/v1/tasks', {
    tags: ['Tasks'],
    summary: 'Create task',
    body: 'CreateTaskRequest',
    status: '201',
    response: 'TaskEnvelope',
    errors: ['400', '403', '422'],
  });
  route('patch', '/v1/tasks/{id}', {
    tags: ['Tasks'],
    summary: 'Update task',
    body: 'UpdateTaskRequest',
    response: 'TaskEnvelope',
    errors: ['400', '403', '404', '422'],
  });
  route('get', '/v1/lists', {
    tags: ['Lists'],
    summary: 'List curated collections',
    response: 'ListsResponse',
  });
  route('get', '/v1/lists/{slug}', {
    tags: ['Lists'],
    summary: 'Get curated list',
    response: 'ListItemResponse',
    errors: ['403', '404'],
  });
  route('patch', '/v1/lists/{slug}/attributes', {
    tags: ['Lists'],
    summary: 'Update list attributes schema',
    body: 'UpdateListSchemaRequest',
    response: 'ListItemResponse',
    errors: ['400', '403', '404', '422'],
  });
  route('get', '/v1/lists/{slug}/entries', {
    tags: ['Lists'],
    summary: 'List collection entries',
    params: [
      qParam('sort_by'),
      qParam('sort_dir', { type: 'string', enum: ['asc', 'desc'] }),
      qParam('filter_attr'),
      qParam('filter_value'),
    ],
    response: 'ListEntriesResponse',
    errors: ['403', '404', '422'],
  });
  route('patch', '/v1/lists/{slug}/entries/{recordId}', {
    tags: ['Lists'],
    summary: 'Patch list entry values',
    body: 'PatchListEntryValuesRequest',
    response: 'ListEntryPatchResponse',
    errors: ['400', '403', '404', '422'],
  });
  route('post', '/v1/lists/{slug}/entries', {
    tags: ['Lists'],
    summary: 'Upsert list entry',
    body: 'ListEntryRequest',
    responses: {
      ...jsonResponse('200', 'OK', 'ListEntrySkippedResponse'),
      ...jsonResponse('201', 'Created', 'ListEntryCreateResponse'),
    },
    errors: ['403', '404', '422'],
  });
  route('delete', '/v1/lists/{slug}/entries/{recordId}', {
    tags: ['Lists'],
    summary: 'Remove list entry',
    response: 'RemovedFlagResponse',
    errors: ['403', '404'],
  });
  route('post', '/v1/bulk/jobs', {
    tags: ['Migration'],
    summary: 'Execute bulk record job',
    body: 'CreateBulkJobRequest',
    status: '201',
    response: 'BulkJobCreateResponse',
    errors: ['400', '403', '409', '422'],
  });
  route('post', '/v1/bulk/csv', {
    tags: ['Migration'],
    summary: 'Import or preview CSV',
    body: 'CsvBulkRequest',
    responses: {
      ...jsonResponse('200', 'OK', 'BulkCsvDryRunResponse'),
      ...jsonResponse('201', 'Created', 'BulkCsvCommitResponse'),
    },
    errors: ['400', '403', '409', '422'],
  });
  route('post', '/v1/bulk/csv/chunked', {
    tags: ['Migration'],
    summary: 'Chunked CSV import',
    body: 'ChunkedCsvIngestRequest',
    status: '201',
    response: 'BulkJobEnvelope',
    errors: ['400', '403', '409', '422'],
  });
  route('get', '/v1/bulk/csv/manifests', {
    tags: ['Migration'],
    summary: 'List incomplete CSV manifests',
    params: [
      qParam('object_slug'),
      qParam('file_sha256'),
      qParam('unique_field'),
      qParam('limit', { type: 'integer', minimum: 1, maximum: 100, default: 20 }),
    ],
    response: 'IncompleteImportManifestsResponse',
    errors: ['400', '422'],
  });
  route('post', '/v1/bulk/csv/manifests/{id}/rollback', {
    tags: ['Migration'],
    summary: 'Roll back CSV manifest',
    body: 'RollbackMigrationV2JobRequest',
    bodyRequired: false,
    response: 'MigrationV2RollbackResponse',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('post', '/v1/migrations/jobs', {
    tags: ['Migration'],
    summary: 'Create Migration v2 job',
    body: 'CreateMigrationV2JobRequest',
    status: '201',
    response: 'MigrationV2JobItemResponse',
    errors: ['400', '403', '422'],
  });
  route('get', '/v1/migrations/jobs', {
    tags: ['Migration'],
    summary: 'List Migration v2 jobs',
    params: [
      qParam('status', {
        type: 'string',
        enum: ['staging', 'planning', 'running', 'completed', 'partial', 'rolled_back', 'partially_rolled_back', 'failed'],
      }),
      qParam('limit', { type: 'integer', minimum: 1, maximum: 100, default: 25 }),
    ],
    response: 'MigrationV2JobsListResponse',
    errors: ['400', '403', '422'],
  });
  route('get', '/v1/migrations/jobs/{id}', {
    tags: ['Migration'],
    summary: 'Get Migration v2 job',
    response: 'MigrationV2JobDetailResponse',
    errors: ['403', '404', '422'],
  });
  route('post', '/v1/migrations/jobs/{id}/chunks', {
    tags: ['Migration'],
    summary: 'Stage Migration v2 CSV chunk',
    body: 'StageMigrationV2ChunkRequest',
    status: '201',
    response: 'MigrationV2ChunkStageResponse',
    errors: ['400', '403', '404', '409', '413', '422'],
  });
  route('post', '/v1/migrations/jobs/{id}/plan', {
    tags: ['Migration'],
    summary: 'Plan Migration v2 job',
    body: 'PlanMigrationV2JobRequest',
    bodyRequired: false,
    response: 'MigrationV2PlanResponse',
    errors: ['400', '403', '404', '422'],
  });
  route('post', '/v1/migrations/jobs/{id}/commit', {
    tags: ['Migration'],
    summary: 'Commit Migration v2 chunks',
    body: 'CommitMigrationV2JobRequest',
    bodyRequired: false,
    response: 'MigrationV2CommitResponse',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('get', '/v1/migrations/jobs/{id}/reconciliation', {
    tags: ['Migration'],
    summary: 'Get migration reconciliation',
    params: [qParam('format', { type: 'string', enum: ['json', 'csv'], default: 'json' })],
    responses: {
      '200': {
        description: 'Migration v2 reconciliation report (JSON) or unresolved/orphaned CSV export',
        content: {
          'application/json': { schema: schemaRef('MigrationV2ReconciliationResponse') },
          'text/csv': { schema: { type: 'string' } },
        },
      },
    },
    errors: ['400', '403', '404', '422'],
  });
  route('post', '/v1/migrations/jobs/{id}/rollback', {
    tags: ['Migration'],
    summary: 'Roll back Migration v2 job',
    body: 'RollbackMigrationV2JobRequest',
    bodyRequired: false,
    response: 'MigrationV2RollbackResponse',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('delete', '/v1/migrations/jobs/{id}/staged-payloads', {
    tags: ['Migration'],
    summary: 'Purge staged migration CSVs',
    response: 'MigrationV2PurgeStagedPayloadsResponse',
    errors: ['403', '404', '409', '422'],
  });
  route('post', '/v1/import/migrate', {
    tags: ['Migration'],
    summary: 'Run incumbent CRM migration',
    body: 'MigrationImportRequest',
    responses: {
      ...jsonResponse('200', 'OK', 'MigrationResult'),
      ...jsonResponse('201', 'Created', 'MigrationResult'),
    },
    errors: ['400', '403', '409', '413', '422'],
  });
  route('post', '/v1/routing/inbound', {
    tags: ['GTM Router'],
    summary: 'Route inbound lead',
    body: 'InboundLeadRouteRequest',
    status: '201',
    response: 'InboundLeadRouteResponse',
    errors: ['422'],
  });
  route('post', '/v1/cdp/cohort-sync', {
    tags: ['Estate & Analytics'],
    summary: 'Sync CDP cohort',
    body: 'CdpCohortSyncRequest',
    response: 'CdpCohortSyncResponse',
    errors: ['422'],
  });

  // =========================================================================
  // Quotes, CPQ, Buyer Deal Rooms, Forecast & Revenue
  // =========================================================================
  route('post', '/v1/deals/{dealId}/quotes', {
    tags: ['Revenue & CPQ'],
    summary: 'Create CPQ quote',
    body: 'CreateQuoteRequest',
    status: '201',
    response: 'QuoteEnvelope',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('post', '/v1/quotes/{quoteId}/decide', {
    tags: ['Revenue & CPQ'],
    summary: 'Approve or decline quote',
    body: 'QuoteDecideRequest',
    responses: {
      ...jsonResponse('200', 'OK', 'QuoteEnvelope'),
      ...jsonResponse('202', 'Accepted', 'QuoteEnvelope'),
    },
    errors: ['400', '403', '404', '409', '422'],
  });
  route('post', '/v1/quotes/{quoteId}/issue', {
    tags: ['Revenue & CPQ'],
    summary: 'Issue and send quote',
    body: 'QuoteIssueRequest',
    bodyRequired: false,
    response: 'QuoteEnvelope',
    errors: ['400', '403', '404', '409'],
  });
  route('get', '/v1/quotes/{id}/signers', {
    tags: ['Buyer Portals'],
    summary: 'List quote signers',
    response: 'QuoteSignersResponse',
    errors: ['403', '404'],
  });
  route('put', '/v1/quotes/{id}/signers', {
    tags: ['Buyer Portals'],
    summary: 'Configure quote signers',
    body: 'QuoteSignersPutRequest',
    response: 'QuoteSignersResponse',
    errors: ['400', '403', '404', '422'],
  });
  route('get', '/v1/deals/{id}/milestones', {
    tags: ['Buyer Portals'],
    summary: 'List deal milestones',
    response: 'MilestonesListResponse',
  });
  route('post', '/v1/deals/{id}/milestones', {
    tags: ['Buyer Portals'],
    summary: 'Upsert deal milestone',
    body: 'DealMilestoneUpsertRequest',
    status: '201',
    response: 'MilestoneItemResponse',
    errors: ['403', '422'],
  });
  route('patch', '/v1/deals/{id}/milestones/{milestoneId}', {
    tags: ['Buyer Portals'],
    summary: 'Update milestone status',
    body: 'DealMilestonePatchRequest',
    response: 'MilestoneItemResponse',
    errors: ['403', '404', '422'],
  });
  route('get', '/v1/deals/{id}/comments', {
    tags: ['Buyer Portals'],
    summary: 'List deal room comments',
    response: 'CommentsListResponse',
  });
  route('post', '/v1/deals/{id}/comments', {
    tags: ['Buyer Portals'],
    summary: 'Post seller deal comment',
    body: 'DealCommentCreateRequest',
    status: '201',
    response: 'CommentItemResponse',
    errors: ['403', '422'],
  });
  route('get', '/v1/products', {
    tags: ['Revenue & CPQ'],
    summary: 'List product catalog',
    response: 'ProductsListResponse',
  });
  route('post', '/v1/products', {
    tags: ['Revenue & CPQ'],
    summary: 'Create product SKU',
    body: 'CreateProductRequest',
    status: '201',
    response: 'ProductItemResponse',
    errors: ['403', '422'],
  });
  route('get', '/v1/price-books', {
    tags: ['Revenue & CPQ'],
    summary: 'List price books',
    response: 'PriceBooksListResponse',
  });
  route('post', '/v1/price-books', {
    tags: ['Revenue & CPQ'],
    summary: 'Create price book',
    body: 'CreatePriceBookRequest',
    status: '201',
    response: 'PriceBookItemResponse',
    errors: ['403', '422'],
  });
  route('post', '/v1/quotes/price-preview', {
    tags: ['Revenue & CPQ'],
    summary: 'Preview CPQ quote pricing',
    body: 'PriceQuotePreviewRequest',
    response: 'QuotePricePreviewResponse',
    errors: ['400', '422'],
  });
  route('get', '/v1/fx-rates', {
    tags: ['Revenue & CPQ'],
    summary: 'List FX rates',
    response: 'FxRatesListResponse',
  });
  route('put', '/v1/fx-rates', {
    tags: ['Revenue & CPQ'],
    summary: 'Upsert FX rate',
    body: 'UpsertFxRateRequest',
    response: 'FxRateItemResponse',
    errors: ['403', '422'],
  });
  route('get', '/v1/forecast', {
    tags: ['Revenue & CPQ'],
    summary: 'Get quarterly forecast',
    params: [
      qParam('quarter', { type: 'string', example: '2026-Q4' }),
      qParam('currency', { type: 'string', default: 'USD' }),
      qParam('pipeline'),
    ],
    response: 'ForecastResponse',
    errors: ['400', '403'],
  });
  route('put', '/v1/forecast/quotas', {
    tags: ['Revenue & CPQ'],
    summary: 'Upsert forecast quota',
    body: 'UpsertRepQuotaRequest',
    response: 'ForecastQuotaResponse',
    errors: ['400', '403', '422'],
  });
  route('post', '/v1/deals/{id}/attribution', {
    tags: ['Revenue & CPQ'],
    summary: 'Record attribution touch',
    body: 'CreateAttributionTouchRequest',
    status: '201',
    response: 'AttributionTouchResponse',
    errors: ['422'],
  });
  route('get', '/v1/analytics/revenue', {
    tags: ['Analytics'],
    summary: 'Get revenue analytics',
    response: 'RevenueAnalyticsResponse',
    errors: ['403'],
  });
  route('get', '/v1/analytics/attribution', {
    tags: ['Analytics'],
    summary: 'Get multi-touch attribution',
    params: [qParam('currency', { type: 'string' })],
    response: 'AttributionReportResponse',
  });
  route('get', '/v1/analytics/web-funnel', {
    tags: ['Analytics'],
    summary: 'Get website funnel analytics',
    response: 'WebFunnelResponse',
  });
  route('get', '/v1/analytics/renewals', {
    tags: ['Analytics'],
    summary: 'Get renewal radar',
    response: 'RenewalRadarResponse',
  });
  route('get', '/v1/analytics/saas-metrics', {
    tags: ['Analytics'],
    summary: 'Get SaaS cohort metrics',
    params: [
      qParam('start_date', { type: 'string', format: 'date' }),
      qParam('end_date', { type: 'string', format: 'date' }),
      qParam('cohort_grain', { type: 'string', enum: ['month', 'quarter'], default: 'quarter' }),
      qParam('currency', { type: 'string', pattern: '^[A-Z]{3}$' }),
    ],
    response: 'SaasMetricsResponse',
    errors: ['403', '422'],
  });
  route('get', '/v1/subscriptions', {
    tags: ['Analytics'],
    summary: 'List subscriptions',
    params: [
      qParam('company_id', { type: 'string', format: 'uuid' }),
      qParam('status', { type: 'string', enum: ['active', 'paused', 'churned', 'pending'] }),
      qParam('currency', { type: 'string', pattern: '^[A-Z]{3}$' }),
      qParam('renewing_within_days', { type: 'integer', minimum: 0, maximum: 3650 }),
      qParam('limit', { type: 'integer', minimum: 1, maximum: 200, default: 50 }),
      qParam('cursor', { type: 'string' }),
    ],
    response: 'SubscriptionsListResponse',
    errors: ['403', '422'],
  });
  route('get', '/v1/subscriptions/{id}', {
    tags: ['Analytics'],
    summary: 'Get subscription detail',
    params: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
    response: 'SubscriptionDetailResponse',
    errors: ['403', '404', '422'],
  });
  route('post', '/v1/subscriptions', {
    tags: ['Analytics'],
    summary: 'Create subscription',
    body: 'CreateSubscriptionRequest',
    status: '201',
    response: 'SubscriptionWriteResponse',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('post', '/v1/subscriptions/{id}/revisions', {
    tags: ['Analytics'],
    summary: 'Record subscription revision',
    params: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
    body: 'CreateSubscriptionRevisionRequest',
    status: '201',
    response: 'SubscriptionWriteResponse',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('post', '/v1/analytics/snapshots', {
    tags: ['Analytics'],
    summary: 'Capture pipeline snapshot',
    body: 'AnalyticsSnapshotRequest',
    bodyRequired: false,
    status: '201',
    response: 'AnalyticsSnapshotResponse',
  });
  route('post', '/v1/analytics/pipeline-waterfall', {
    tags: ['Analytics'],
    summary: 'Get pipeline waterfall',
    body: 'PipelineWaterfallRequest',
    response: 'PipelineWaterfallResponse',
    errors: ['422'],
  });
  route('get', '/v1/analytics/snapshots/export.ndjson', {
    tags: ['Analytics'],
    summary: 'Export pipeline snapshots NDJSON',
    params: [
      qParam('limit', { type: 'integer', minimum: 1, maximum: 50_000, default: 5000 }),
      qParam('cursor', { type: 'string' }),
    ],
    responses: {
      '200': {
        description: 'NDJSON snapshot stream with pagination and completeness metadata headers',
        headers: {
          'X-Export-Row-Count': {
            description: 'Exact number of NDJSON snapshot rows returned in this page',
            schema: { type: 'integer', minimum: 0 },
          },
          'X-Export-Truncated': {
            description: 'true when additional snapshot rows exist beyond this page',
            schema: { type: 'string', enum: ['true', 'false'] },
          },
          'X-Export-Limit-Rows': {
            description: 'Effective maximum row limit applied to this page (default 5000, max 50000)',
            schema: { type: 'integer', minimum: 1, maximum: 50_000 },
          },
          'X-Export-Next-Cursor': {
            description: 'Opaque pagination cursor to fetch the next page when X-Export-Truncated is true',
            schema: { type: 'string' },
          },
        },
        content: { 'application/x-ndjson': { schema: { type: 'string' } } },
      },
    },
    errors: ['422'],
  });
  route('get', '/v1/audit/export.jsonl', {
    tags: ['Governance & RBAC'],
    summary: 'Export audit log JSONL',
    params: [
      qParam('since', { type: 'string', format: 'date-time' }),
      qParam('limit', { type: 'integer', minimum: 1, maximum: 5000 }),
    ],
    responses: mediaResponse('200', 'JSONL audit log export', 'application/x-ndjson'),
  });
  route('post', '/v1/renewals/queue-proposals', {
    tags: ['Revenue & CPQ'],
    summary: 'Queue renewal proposals',
    body: 'QueueProposalsRequest',
    bodyRequired: false,
    response: 'QueuedProposalsBatchResponse',
  });
  route('post', '/v1/reports/executive-digest', {
    tags: ['Analytics'],
    summary: 'Generate executive digest',
    body: 'ExecutiveDigestRequest',
    bodyRequired: false,
    response: 'ExecutiveDigestResponse',
  });
  route('post', '/v1/reports/evidence-drop', {
    tags: ['Analytics'],
    summary: 'Generate GTM evidence drop',
    body: 'EvidenceDropRequest',
    bodyRequired: false,
    response: 'EvidenceDropResponse',
  });
  route('get', '/v1/reports/widgets', {
    tags: ['Analytics'],
    summary: 'List report widgets',
    response: 'ReportWidgetsListResponse',
  });
  route('post', '/v1/reports/widgets', {
    tags: ['Analytics'],
    summary: 'Upsert report widget',
    body: 'ReportWidgetUpsertRequest',
    status: '201',
    response: 'ReportWidgetItemResponse',
    errors: ['422'],
  });
  route('put', '/v1/reports/widgets/reorder', {
    tags: ['Analytics'],
    summary: 'Reorder report widgets',
    body: 'ReorderReportWidgetsRequest',
    response: 'ReportWidgetsReorderResponse',
    errors: ['422'],
  });
  route('delete', '/v1/reports/widgets/{slug}', {
    tags: ['Analytics'],
    summary: 'Delete report widget',
    response: 'DeletedFlagResponse',
    errors: ['404'],
  });
  route('post', '/v1/analytics/query', {
    tags: ['Analytics'],
    summary: 'Run custom analytics query',
    body: 'CustomAnalyticsQueryRequest',
    response: 'CustomAnalyticsQueryResponse',
    errors: ['400', '403', '422'],
  });
  route('get', '/v1/reports/dashboards', {
    tags: ['Analytics'],
    summary: 'List report dashboards',
    response: 'DashboardsListResponse',
  });
  route('post', '/v1/reports/dashboards', {
    tags: ['Analytics'],
    summary: 'Upsert report dashboard',
    body: 'ReportDashboardUpsertRequest',
    status: '201',
    response: 'DashboardItemResponse',
    errors: ['422'],
  });
  route('delete', '/v1/reports/dashboards/{slug}', {
    tags: ['Analytics'],
    summary: 'Delete report dashboard',
    response: 'DeletedFlagResponse',
    errors: ['404'],
  });
  route('get', '/v1/reports/dashboards/{slug}/preview-digest', {
    tags: ['Analytics'],
    summary: 'Preview dashboard digest',
    response: 'DashboardDigestPreviewResponse',
  });
  route('post', '/v1/reports/dashboards/{slug}/send-digest', {
    tags: ['Analytics'],
    summary: 'Send dashboard digest',
    params: [qParam('preview', { type: 'string', enum: ['1'] })],
    response: 'DashboardDigestSendResponse',
  });
  route('post', '/v1/commerce/payments/webhook', {
    tags: ['Revenue & CPQ'],
    auth: false,
    summary: 'Commerce payment webhook',
    body: 'CommercePaymentWebhookRequest',
    response: 'CommercePaymentWebhookResponse',
    errors: ['401'],
  });
  route('get', '/v1/estate/signals', {
    tags: ['Estate & Analytics'],
    summary: 'Get Estate revenue signals',
    params: [qParam('object_slug', { type: 'string', default: 'deal' }), qParam('record_id', { type: 'string', format: 'uuid' }, true)],
    response: 'EstateSignalsResponse',
  });
  route('post', '/v1/estate/commerce/order', {
    tags: ['Estate & Analytics'],
    summary: 'Ingest Commerce order',
    body: 'EstateCommerceOrderSyncRequest',
    status: '201',
    response: 'EstateCommerceOrderResponse',
    errors: ['422'],
  });
  route('post', '/v1/estate/subscriptions/renewal', {
    tags: ['Estate & Analytics'],
    summary: 'Ingest subscription renewal',
    body: 'EstateSubscriptionRenewalRequest',
    status: '201',
    response: 'EstateSubscriptionRenewalResponse',
    errors: ['422'],
  });
  route('post', '/v1/estate/helpdesk/ticket', {
    tags: ['Estate & Analytics'],
    summary: 'Ingest Helpdesk ticket',
    body: 'EstateHelpdeskTicketRequest',
    response: 'EstateHelpdeskTicketResponse',
    errors: ['422'],
  });

  // =========================================================================
  // Mailboxes, OAuth, Inbound Mail, Sequences & Inbox
  // =========================================================================
  route('get', '/v1/mailboxes', {
    tags: ['Mail'],
    summary: 'List mailboxes',
    response: 'MailboxListResponse',
    errors: ['403'],
  });
  route('post', '/v1/mailboxes', {
    tags: ['Mail'],
    summary: 'Connect mailbox',
    body: 'CreateMailboxRequest',
    status: '201',
    response: 'MailboxItemResponse',
    errors: ['400', '403', '409', '422'],
  });
  route('post', '/v1/mailboxes/imap', {
    tags: ['Integrations & OAuth'],
    summary: 'Connect IMAP/SMTP mailbox',
    body: 'ImapMailboxConnectRequest',
    status: '201',
    response: 'ImapMailboxConnectResponse',
    errors: ['400', '403', '422'],
  });
  route('post', '/v1/mailboxes/{id}/sync', {
    tags: ['Mail'],
    summary: 'Sync mailbox messages',
    body: 'SyncMailboxRequest',
    response: 'MailboxSyncResponse',
    errors: ['400', '403', '404', '422'],
  });
  route('post', '/v1/mailboxes/{id}/send', {
    tags: ['Mail'],
    summary: 'Send mailbox email',
    body: 'SendMailboxEmailRequest',
    response: 'MailboxSendResponse',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('patch', '/v1/mailboxes/{id}/limits', {
    tags: ['Mail'],
    summary: 'Update mailbox send limits',
    body: 'MailboxLimitsUpdateRequest',
    response: 'MailboxItemResponse',
    errors: ['400', '403', '404', '422'],
  });
  route('get', '/v1/mailboxes/{id}/quota', {
    tags: ['Mail'],
    summary: 'Get mailbox send quota',
    response: 'MailboxQuotaResponse',
    errors: ['403', '404'],
  });
  route('post', '/v1/mailboxes/{id}/backfill', {
    tags: ['Mail'],
    summary: 'Start mailbox backfill',
    body: 'StartMailboxBackfillRequest',
    status: '202',
    response: 'MailboxBackfillStartResponse',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('get', '/v1/mailboxes/{id}/backfill', {
    tags: ['Mail'],
    summary: 'Get mailbox backfill status',
    response: 'MailboxBackfillStatusResponse',
    errors: ['403', '404'],
  });
  route('post', '/v1/mailboxes/{id}/backfill/{jobId}/pause', {
    tags: ['Mail'],
    summary: 'Pause mailbox backfill',
    response: 'MailboxBackfillJobResponse',
    errors: ['403', '404', '409'],
  });
  route('post', '/v1/mailboxes/{id}/backfill/{jobId}/resume', {
    tags: ['Mail'],
    summary: 'Resume mailbox backfill',
    response: 'MailboxBackfillJobResponse',
    errors: ['403', '404', '409'],
  });
  route('post', '/v1/mailboxes/{id}/backfill/{jobId}/cancel', {
    tags: ['Mail'],
    summary: 'Cancel mailbox backfill',
    response: 'MailboxBackfillJobResponse',
    errors: ['403', '404', '409'],
  });
  route('post', '/v1/mailboxes/{id}/verify-reply-routing', {
    tags: ['Mail'],
    summary: 'Start reply-routing self-test',
    body: 'VerifyReplyRoutingRequest',
    response: 'MailboxReplyRoutingResponse',
    errors: ['400', '403', '404', '422'],
  });
  route('get', '/v1/mailboxes/{id}/reply-routing-status', {
    tags: ['Mail'],
    summary: 'Get reply-routing status',
    response: 'MailboxReplyRoutingResponse',
    errors: ['403', '404'],
  });
  route('post', '/v1/mail/inbound/bcc', {
    tags: ['Integrations & OAuth'],
    auth: false,
    summary: 'Inbound BCC mail webhook',
    body: 'InboundBccWebhookRequest',
    response: 'InboundBccResponse',
    errors: ['401', '422'],
  });
  route('post', '/v1/mail/inbound/reply', {
    tags: ['Integrations & OAuth'],
    auth: false,
    summary: 'Inbound reply mail webhook',
    body: 'InboundReplyWebhookRequest',
    response: 'InboundReplyResponse',
    errors: ['401', '422'],
  });
  route('post', '/v1/mail/webhooks/resend', {
    tags: ['Mail'],
    auth: false,
    summary: 'Resend delivery webhook',
    bodySchema: {
      type: 'object',
      required: ['type', 'data'],
      properties: {
        type: { type: 'string' },
        created_at: { type: 'string', format: 'date-time' },
        data: { type: 'object', additionalProperties: true },
      },
      additionalProperties: true,
    },
    response: 'ResendWebhookResponse',
    errors: ['401', '503'],
  });
  route('get', '/v1/public/unsubscribe/{token}', {
    tags: ['Mail'],
    auth: false,
    summary: 'Public unsubscribe landing',
    responses: mediaResponse('200', 'Unsubscribe confirmation HTML', 'text/html'),
    errors: ['401'],
  });
  route('post', '/v1/public/unsubscribe/{token}', {
    tags: ['Mail'],
    auth: false,
    summary: 'One-click unsubscribe webhook',
    response: 'PublicUnsubscribeResponse',
    errors: ['401'],
  });
  route('get', '/v1/email-tracking/stats', {
    tags: ['Mail'],
    summary: 'Get email tracking stats',
    params: [qParam('template_slug')],
    response: 'EmailTrackingStatsResponse',
  });
  route('post', '/v1/email-tracking/events', {
    tags: ['Mail'],
    summary: 'Record email tracking event',
    body: 'EmailTrackingEventCreateRequest',
    status: '201',
    response: 'EmailTrackingEventResponse',
    errors: ['422'],
  });
  route('get', '/v1/public/track/open/{token}', {
    tags: ['Mail'],
    auth: false,
    summary: 'Track email open pixel',
    responses: mediaResponse('200', '1x1 transparent GIF', 'image/gif', { type: 'string', format: 'binary' }),
  });
  route('get', '/v1/public/track/click/{token}', {
    tags: ['Mail'],
    auth: false,
    summary: 'Track email link click',
    responses: { '302': { description: 'Redirect to validated destination URL' } },
  });
  route('get', '/v1/calendars', {
    tags: ['Scheduling'],
    summary: 'List calendar connections',
    response: 'CalendarsListResponse',
  });
  route('put', '/v1/calendars', {
    tags: ['Scheduling'],
    summary: 'Upsert calendar connection',
    body: 'UpsertCalendarConnectionRequest',
    response: 'CalendarItemResponse',
    errors: ['422'],
  });
  route('get', '/v1/integrations/status', {
    tags: ['Integrations & OAuth'],
    summary: 'Get integrations status',
    response: 'IntegrationsStatusResponse',
  });
  route('post', '/v1/oauth/{provider}/start', {
    tags: ['Integrations & OAuth'],
    summary: 'Start OAuth PKCE flow',
    params: [{ name: 'provider', in: 'path', required: true, schema: { type: 'string', enum: ['google', 'microsoft'] } }],
    body: 'OAuthStartRequest',
    bodyRequired: false,
    response: 'OAuthStartResponse',
  });
  route('get', '/v1/oauth/{provider}/callback', {
    tags: ['Integrations & OAuth'],
    auth: false,
    summary: 'Handle OAuth callback',
    params: [
      { name: 'provider', in: 'path', required: true, schema: { type: 'string', enum: ['google', 'microsoft'] } },
      qParam('code', { type: 'string' }, true),
      qParam('state', { type: 'string' }, true),
      qParam('error'),
      qParam('error_description'),
      qParam('format', { type: 'string', enum: ['json', 'html'] }),
      qParam('timezone'),
    ],
    response: 'OAuthCallbackResponse',
  });
  route('post', '/v1/oauth/bindings/revoke', {
    tags: ['Integrations & OAuth'],
    summary: 'Revoke OAuth binding',
    body: 'OAuthRevokeRequest',
    response: 'OAuthRevokeResponse',
    errors: ['422'],
  });
  route('get', '/v1/cadences', {
    tags: ['Inbox & Sequences'],
    summary: 'List cadence runs',
    response: 'CadencesListResponse',
    errors: ['403'],
  });
  route('post', '/v1/cadences/enroll', {
    tags: ['Inbox & Sequences'],
    summary: 'Enroll contact in cadence',
    body: 'EnrollCadenceRequest',
    status: '201',
    response: 'CadenceRunItemResponse',
    errors: ['400', '403', '409', '422'],
  });
  route('post', '/v1/cadences/preview-batch', {
    tags: ['Inbox & Sequences'],
    summary: 'Preview cadence batch',
    body: 'CadenceBatchRequest',
    response: 'CadenceBatchPreviewResponse',
    errors: ['400', '403', '409', '422'],
  });
  route('post', '/v1/cadences/enroll-batch', {
    tags: ['Inbox & Sequences'],
    summary: 'Enroll cadence batch',
    body: 'CadenceBatchRequest',
    status: '201',
    response: 'CadenceBatchEnrollResponse',
    errors: ['400', '403', '409', '422'],
  });
  route('post', '/v1/cadences/enroll-reviewed', {
    tags: ['Inbox & Sequences'],
    summary: 'Enroll reviewed cadence',
    body: 'CadenceBatchRequest',
    status: '201',
    response: 'CadenceBatchEnrollResponse',
    errors: ['400', '403', '409', '422'],
  });
  route('post', '/v1/cadences/{id}/advance', {
    tags: ['Inbox & Sequences'],
    summary: 'Advance cadence run',
    response: 'CadenceAdvanceResponse',
    errors: ['403', '404', '409'],
  });
  route('post', '/v1/cadences/{id}/pause', {
    tags: ['Inbox & Sequences'],
    summary: 'Pause cadence run',
    body: 'CadenceReasonRequest',
    bodyRequired: false,
    response: 'CadenceRunItemResponse',
    errors: ['403', '404', '409'],
  });
  route('post', '/v1/cadences/{id}/resume', {
    tags: ['Inbox & Sequences'],
    summary: 'Resume cadence run',
    response: 'CadenceRunItemResponse',
    errors: ['403', '404', '409'],
  });
  route('post', '/v1/cadences/{id}/cancel', {
    tags: ['Inbox & Sequences'],
    summary: 'Cancel cadence run',
    body: 'CadenceReasonRequest',
    bodyRequired: false,
    response: 'CadenceRunItemResponse',
    errors: ['403', '404', '409'],
  });
  route('get', '/v1/sequence-templates', {
    tags: ['Inbox & Sequences'],
    summary: 'List sequence templates',
    response: 'SequenceTemplatesListResponse',
  });
  route('post', '/v1/sequence-templates', {
    tags: ['Inbox & Sequences'],
    summary: 'Upsert sequence template',
    body: 'SequenceTemplateUpsertRequest',
    status: '201',
    response: 'TemplateItemResponse',
    errors: ['403', '422'],
  });
  route('delete', '/v1/sequence-templates/{slug}', {
    tags: ['Inbox & Sequences'],
    summary: 'Delete sequence template',
    response: 'DeletedFlagResponse',
    errors: ['403', '404'],
  });
  route('get', '/v1/email-templates', {
    tags: ['Inbox & Sequences'],
    summary: 'List email templates',
    response: 'TemplatesListResponse',
  });
  route('post', '/v1/email-templates', {
    tags: ['Inbox & Sequences'],
    summary: 'Upsert email template',
    body: 'UpsertEmailTemplateRequest',
    status: '201',
    response: 'TemplateItemResponse',
    errors: ['403', '422'],
  });
  route('delete', '/v1/email-templates/{slug}', {
    tags: ['Inbox & Sequences'],
    summary: 'Delete email template',
    response: 'DeletedFlagResponse',
    errors: ['403', '404'],
  });
  route('get', '/v1/inbox/threads', {
    tags: ['Inbox & Sequences'],
    summary: 'List inbox threads',
    params: [
      qParam('limit', { type: 'integer', minimum: 1, maximum: 100 }),
      qParam('cursor'),
      qParam('status'),
      qParam('assignee'),
    ],
    response: 'InboxThreadsResponse',
    errors: ['400', '403', '422'],
  });
  route('patch', '/v1/inbox/threads/{threadKey}/state', {
    tags: ['Inbox & Sequences'],
    summary: 'Update inbox thread state',
    body: 'InboxThreadStatePatchRequest',
    response: 'InboxThreadStateResponse',
    errors: ['400', '403', '404', '422'],
  });
  route('get', '/v1/inbox/threads/{threadKey}/notes', {
    tags: ['Inbox & Sequences'],
    summary: 'List inbox thread notes',
    response: 'InboxNotesListResponse',
    errors: ['403', '404'],
  });
  route('post', '/v1/inbox/threads/{threadKey}/notes', {
    tags: ['Inbox & Sequences'],
    summary: 'Create inbox thread note',
    body: 'InboxThreadNoteCreateRequest',
    status: '201',
    response: 'InboxThreadNoteCreateResponse',
    errors: ['422'],
  });
  route('post', '/v1/inbox/threads/{threadKey}/copilot-draft', {
    tags: ['Inbox & Sequences'],
    summary: 'Draft Copilot reply',
    body: 'InboxCopilotDraftRequest',
    bodyRequired: false,
    response: 'InboxCopilotDraftResponse',
  });

  // =========================================================================
  // Public Portals, Booking, Lead Forms, Tracker, Pricing Estimator, ABM
  // =========================================================================
  route('get', '/v1/workspace/starter-packs', {
    tags: ['Workspace'],
    summary: 'List starter packs',
    response: 'StarterPacksListResponse',
  });
  route('post', '/v1/workspace/starter-packs/{packId}/apply', {
    tags: ['Workspace'],
    summary: 'Apply starter pack',
    status: '201',
    response: 'StarterPackApplyResponse',
  });
  route('get', '/v1/workspace/portal-branding', {
    tags: ['Workspace'],
    summary: 'Get portal branding',
    response: 'PortalBrandingResponse',
  });
  route('put', '/v1/workspace/portal-branding', {
    tags: ['Workspace'],
    summary: 'Update portal branding',
    body: 'PortalBrandingRequest',
    response: 'PortalBrandingResponse',
    errors: ['422'],
  });
  route('get', '/v1/workspace/gtm-scoring', {
    tags: ['Portals & Capture'],
    summary: 'Get GTM scoring policy',
    response: 'GtmScoringPolicyResponse',
  });
  route('put', '/v1/workspace/gtm-scoring', {
    tags: ['Portals & Capture'],
    summary: 'Update GTM scoring policy',
    body: 'GtmScoringPolicyRequest',
    response: 'GtmScoringPolicyResponse',
    errors: ['403', '422'],
  });
  route('get', '/v1/workspace/sync-readiness', {
    tags: ['Portals & Capture'],
    summary: 'Get sync readiness',
    response: 'SyncReadinessResponse',
  });
  route('post', '/v1/abm/rooms', {
    tags: ['Portals & Capture'],
    summary: 'Create ABM deal room',
    body: 'CreateAbmRoomRequest',
    responses: {
      ...jsonResponse('200', 'OK', 'AbmRoomResponse'),
      ...jsonResponse('201', 'Created', 'AbmRoomResponse'),
    },
    errors: ['422'],
  });
  route('get', '/v1/portals/tokens', {
    tags: ['Public Portals'],
    summary: 'List portal tokens',
    params: [qParam('kind', { type: 'string', enum: ['quote_room', 'lead_form', 'booking_link'] })],
    response: 'PortalTokensListResponse',
  });
  route('post', '/v1/portals/tokens', {
    tags: ['Public Portals'],
    summary: 'Mint signed portal token',
    body: 'CreatePortalTokenRequest',
    status: '201',
    response: 'PortalTokenCreateResponse',
    errors: ['422'],
  });
  route('delete', '/v1/portals/tokens/{id}', {
    tags: ['Public Portals'],
    summary: 'Revoke portal token',
    response: 'RevokedFlagResponse',
    errors: ['404'],
  });
  route('get', '/v1/public/forms/{token}', {
    tags: ['Public Portals'],
    auth: false,
    summary: 'Get public form config',
    response: 'PublicFormConfigResponse',
    errors: ['401'],
  });
  route('post', '/v1/public/forms/{token}/submit', {
    tags: ['Public Portals'],
    auth: false,
    summary: 'Submit public lead form',
    body: 'PublicLeadFormSubmitRequest',
    status: '201',
    response: 'PublicFormSubmitResponse',
    errors: ['401', '422'],
  });
  route('get', '/v1/public/tracker/{token}/archway.js', {
    tags: ['Public Portals'],
    auth: false,
    summary: 'Serve website tracker script',
    responses: mediaResponse('200', 'JavaScript tracker SDK', 'application/javascript'),
  });
  route('post', '/v1/public/tracker/{token}/events', {
    tags: ['Public Portals'],
    auth: false,
    summary: 'Ingest website tracker events',
    body: 'PublicTrackerIngestRequest',
    status: '202',
    response: 'PublicTrackerEventsResponse',
    errors: ['401', '422'],
  });
  route('get', '/v1/public/estimator/{token}', {
    tags: ['Public Portals'],
    auth: false,
    summary: 'Get public pricing estimator',
    response: 'PublicEstimatorConfigResponse',
    errors: ['401'],
  });
  route('post', '/v1/public/estimator/{token}/submit', {
    tags: ['Public Portals'],
    auth: false,
    summary: 'Submit pricing estimator',
    body: 'PublicPricingEstimatorSubmitRequest',
    status: '201',
    response: 'PublicEstimatorSubmitResponse',
    errors: ['401', '422'],
  });
  route('get', '/v1/public/bookings/{token}', {
    tags: ['Public Portals'],
    auth: false,
    summary: 'Get public booking portal',
    response: 'PublicBookingPortalResponse',
    errors: ['401'],
  });
  route('post', '/v1/public/bookings/{token}', {
    tags: ['Public Portals'],
    auth: false,
    summary: 'Create public booking',
    body: 'PublicBookingSubmitRequest',
    status: '201',
    response: 'PublicBookingCreateResponse',
    errors: ['401', '409', '422', '503'],
  });
  route('get', '/v1/public/bookings/{token}/slots', {
    tags: ['Public Portals'],
    auth: false,
    summary: 'Get booking availability slots',
    params: [qParam('days', { type: 'integer', minimum: 1, maximum: 60, default: 7 })],
    response: 'BookingSlotsResponse',
    errors: ['401'],
  });
  route('get', '/v1/public/quotes/{token}', {
    tags: ['Public Portals'],
    auth: false,
    summary: 'Get public quote room',
    response: 'QuoteEnvelope',
    errors: ['401'],
  });
  route('get', '/v1/public/quotes/{token}/pdf', {
    tags: ['Public Portals'],
    auth: false,
    summary: 'Download quote PDF',
    responses: mediaResponse('200', 'Quote PDF document', 'application/pdf', { type: 'string', format: 'binary' }),
    errors: ['401'],
  });
  route('post', '/v1/public/quotes/{token}/accept', {
    tags: ['Public Portals'],
    auth: false,
    summary: 'Accept and sign quote',
    body: 'AcceptPublicQuoteRequest',
    response: 'QuoteEnvelope',
    errors: ['401', '409', '422'],
  });
  route('post', '/v1/public/quotes/{token}/checkout', {
    tags: ['Public Portals'],
    auth: false,
    summary: 'Start quote checkout',
    body: 'PublicQuoteCheckoutRequest',
    bodyRequired: false,
    response: 'QuoteEnvelope',
    errors: ['401', '409'],
  });
  route('post', '/v1/public/quotes/{token}/documents', {
    tags: ['Public Portals'],
    auth: false,
    summary: 'Upload buyer quote document',
    body: 'PublicQuoteDocumentSubmitRequest',
    status: '201',
    response: 'DocumentItemResponse',
    errors: ['401', '422'],
  });
  route('get', '/v1/public/quotes/{token}/documents/{docId}/download', {
    tags: ['Public Portals'],
    auth: false,
    summary: 'Download quote room document',
    responses: mediaResponse('200', 'Shared binary deal-room file download', 'application/octet-stream', { type: 'string', format: 'binary' }),
    errors: ['401', '404'],
  });
  route('post', '/v1/public/quotes/{token}/comments', {
    tags: ['Public Portals'],
    auth: false,
    summary: 'Post buyer quote comment',
    body: 'PublicQuoteCommentRequest',
    status: '201',
    response: 'CommentItemResponse',
    errors: ['401', '422'],
  });
  route('post', '/v1/public/quotes/{token}/milestones/{milestoneId}', {
    tags: ['Public Portals'],
    auth: false,
    summary: 'Toggle buyer milestone',
    body: 'PublicMilestoneToggleRequest',
    response: 'MilestoneItemResponse',
    errors: ['401', '403', '422'],
  });

  // =========================================================================
  // Search, Semantic Embeddings, Institutional Memory & Enrichment
  // =========================================================================
  route('post', '/v1/search/hybrid', {
    tags: ['Search'],
    summary: 'Run hybrid CRM search',
    body: 'HybridSearchRequest',
    response: 'HybridSearchResponse',
    errors: ['400', '403', '422'],
  });
  route('post', '/v1/nl-filter', {
    tags: ['Search'],
    summary: 'Compile NL record filter',
    body: 'NlFilterRequest',
    response: 'NlFilterResponse',
    errors: ['422'],
  });
  route('get', '/v1/search/embeddings/stats', {
    tags: ['Search'],
    summary: 'Get embedding index stats',
    response: 'EmbeddingStatsResponse',
  });
  route('post', '/v1/search/embeddings/reindex', {
    tags: ['Search'],
    summary: 'Reindex semantic embeddings',
    body: 'ReindexEmbeddingsRequest',
    bodyRequired: false,
    response: 'ReindexEmbeddingsResponse',
  });
  route('post', '/v1/search/semantic', {
    tags: ['Search'],
    summary: 'Run semantic search',
    body: 'SemanticSearchRequest',
    response: 'SemanticSearchResponse',
    errors: ['400', '422'],
  });
  route('get', '/v1/memory', {
    tags: ['Institutional Memory'],
    summary: 'List account memories',
    params: [
      qParam('object_slug'),
      qParam('record_id', { type: 'string', format: 'uuid' }),
      qParam('category', {
        type: 'string',
        enum: ['objection', 'concession', 'competitor', 'commitment', 'stakeholder_preference', 'enrichment'],
      }),
      qParam('limit', { type: 'integer', minimum: 1, maximum: 200 }),
    ],
    response: 'MemoriesListResponse',
  });
  route('post', '/v1/memory', {
    tags: ['Institutional Memory'],
    summary: 'Create account memory',
    body: 'CreateAccountMemoryRequest',
    status: '201',
    response: 'MemoryItemResponse',
    errors: ['422'],
  });
  route('get', '/v1/enrichment/policy', {
    tags: ['Enrichment'],
    summary: 'Get enrichment policy',
    response: 'EnrichmentPolicyResponse',
  });
  route('put', '/v1/enrichment/policy', {
    tags: ['Enrichment'],
    summary: 'Update enrichment policy',
    body: 'EnrichmentPolicyUpsertRequest',
    response: 'EnrichmentPolicyResponse',
    errors: ['403', '422'],
  });
  route('post', '/v1/enrichment/apollo/search', {
    tags: ['Enrichment'],
    summary: 'Search Apollo prospects',
    body: 'ApolloSearchRequest',
    response: 'ApolloSearchResult',
    errors: ['400', '403', '422'],
  });
  route('post', '/v1/enrichment/apollo/enrich', {
    tags: ['Enrichment'],
    summary: 'Enrich Apollo prospects',
    body: 'ApolloEnrichRequest',
    response: 'ApolloEnrichResult',
    errors: ['400', '403', '422'],
  });
  route('post', '/v1/objects/{slug}/enrich-batch', {
    tags: ['Enrichment'],
    summary: 'Batch enrich records',
    body: 'EnrichBatchRequest',
    response: 'EnrichBatchResponse',
    errors: ['403', '422'],
  });
  route('get', '/v1/intelligence/relationships', {
    tags: ['Intelligence'],
    summary: 'List relationship scores',
    params: [
      qParam('object_slug', { type: 'string', enum: ['company', 'person', 'deal'] }),
      qParam('limit', { type: 'integer', minimum: 1, maximum: 500, default: 100 }),
    ],
    response: 'RelationshipScoresListResponse',
  });
  route('post', '/v1/intelligence/relationships/recompute', {
    tags: ['Intelligence'],
    summary: 'Recompute relationship scores',
    response: 'RelationshipRecomputeResponse',
  });

  // =========================================================================
  // Webhooks, Slack, Connectors & Workers
  // =========================================================================
  route('get', '/v1/webhooks', {
    tags: ['Webhooks'],
    summary: 'List webhook subscriptions',
    response: 'WebhookSubscriptionsListResponse',
  });
  route('post', '/v1/webhooks', {
    tags: ['Webhooks'],
    summary: 'Create webhook subscription',
    body: 'CreateWebhookSubscriptionRequest',
    status: '201',
    response: 'WebhookSubscriptionCreateResponse',
    errors: ['403', '422'],
  });
  route('patch', '/v1/webhooks/{id}', {
    tags: ['Webhooks'],
    summary: 'Update webhook subscription',
    body: 'UpdateWebhookSubscriptionRequest',
    response: 'WebhookSubscriptionItemResponse',
    errors: ['403', '404', '422'],
  });
  route('delete', '/v1/webhooks/{id}', {
    tags: ['Webhooks'],
    summary: 'Delete webhook subscription',
    response: 'DeletedFlagResponse',
    errors: ['403', '404'],
  });
  route('get', '/v1/webhooks/deliveries', {
    tags: ['Webhooks'],
    summary: 'List webhook deliveries',
    params: [
      qParam('subscription_id', { type: 'string', format: 'uuid' }),
      qParam('status'),
      qParam('limit', { type: 'integer', minimum: 1, maximum: 200 }),
    ],
    response: 'WebhookDeliveriesListResponse',
  });
  route('post', '/v1/webhooks/deliveries/{id}/replay', {
    tags: ['Webhooks'],
    summary: 'Replay webhook delivery',
    response: 'WebhookDeliveryItemResponse',
    errors: ['404'],
  });
  route('post', '/v1/webhooks/{id}/test', {
    tags: ['Webhooks'],
    summary: 'Test webhook subscription',
    response: 'WebhookDeliveryItemResponse',
    errors: ['403', '404'],
  });
  route('get', '/v1/integrations/slack', {
    tags: ['Integrations'],
    summary: 'Get Slack config',
    response: 'SlackConfigResponse',
  });
  route('put', '/v1/integrations/slack', {
    tags: ['Integrations'],
    summary: 'Upsert Slack config',
    body: 'SlackConnectionUpsertRequest',
    response: 'SlackConnectionUpsertResponse',
    errors: ['403', '422'],
  });
  route('delete', '/v1/integrations/slack', {
    tags: ['Integrations'],
    summary: 'Disconnect Slack integration',
    response: 'DeletedFlagResponse',
    errors: ['403'],
  });
  route('get', '/v1/integrations/slack/deliveries', {
    tags: ['Integrations'],
    summary: 'List Slack deliveries',
    params: [qParam('limit', { type: 'integer', minimum: 1, maximum: 200, default: 30 })],
    response: 'SlackDeliveriesListResponse',
  });
  route('post', '/v1/integrations/slack/notify', {
    tags: ['Integrations'],
    summary: 'Send Slack deal alert',
    body: 'SlackNotifyRequest',
    status: '201',
    response: 'SlackDeliveryItemResponse',
    errors: ['422'],
  });
  route('post', '/v1/integrations/slack/meeting-prep/{prepId}/send', {
    tags: ['Integrations'],
    summary: 'Send meeting prep to Slack',
    status: '201',
    response: 'SlackDeliveryItemResponse',
    errors: ['404'],
  });
  route('post', '/v1/public/slack/interactions/{orgId}', {
    tags: ['Integrations'],
    auth: false,
    summary: 'Handle Slack interaction webhook',
    bodyMediaType: 'application/x-www-form-urlencoded',
    bodySchema: {
      type: 'object',
      required: ['payload'],
      properties: { payload: { type: 'string', description: 'URL-encoded Slack interactive JSON payload' } },
    },
    response: 'SlackInteractionResponse',
    errors: ['401', '403', '503'],
  });
  route('get', '/v1/connectors/mcp', {
    tags: ['Connectors'],
    summary: 'List MCP connectors',
    response: 'ConnectorsListResponse',
  });
  route('post', '/v1/connectors/mcp', {
    tags: ['Connectors'],
    summary: 'Upsert MCP connector',
    body: 'McpConnectorUpsertRequest',
    status: '201',
    response: 'ConnectorItemResponse',
    errors: ['422'],
  });
  route('delete', '/v1/connectors/mcp/{slug}', {
    tags: ['Connectors'],
    summary: 'Delete MCP connector',
    response: 'DeletedFlagResponse',
  });
  route('post', '/v1/connectors/mcp/{slug}/discover', {
    tags: ['Connectors'],
    summary: 'Discover MCP connector tools',
    response: 'McpConnectorDiscoverResponse',
  });
  route('post', '/v1/connectors/mcp/{slug}/invoke', {
    tags: ['Connectors'],
    summary: 'Invoke MCP connector tool',
    body: 'McpConnectorInvokeRequest',
    response: 'McpConnectorInvokeResponse',
    errors: ['403', '422'],
  });
  route('get', '/v1/connectors/catalog', {
    tags: ['Connectors'],
    summary: 'List connector catalog',
    response: 'ConnectorsListResponse',
  });
  route('get', '/v1/workers/status', {
    tags: ['System'],
    summary: 'Get worker heartbeat status',
    response: 'WorkerStatusResponse',
  });
  route('get', '/v1/workers/specs', {
    tags: ['System'],
    summary: 'List worker workflow specs',
    response: 'WorkerSpecsResponse',
  });
  route('post', '/v1/workers/rotting-sweep', {
    tags: ['System'],
    summary: 'Run rotting deal sweep',
    body: 'RottingSweepRequest',
    bodyRequired: false,
    response: 'RottingSweepResponse',
  });
  route('get', '/v1/ops/delivery-health', {
    tags: ['System'],
    summary: 'Get delivery health snapshot',
    params: [
      qParam('stale_claim_ms', { type: 'integer', minimum: 1_000, maximum: 86_400_000 }),
      qParam('limit', { type: 'integer', minimum: 1, maximum: 200 }),
    ],
    response: 'DeliveryHealthEnvelope',
    errors: ['403', '422'],
  });
  route('post', '/v1/ops/delivery-health/cadence-dispatches/{runId}/{stepIndex}/resolve', {
    tags: ['System'],
    summary: 'Resolve cadence dispatch',
    params: [
      { name: 'runId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
      { name: 'stepIndex', in: 'path', required: true, schema: { type: 'integer', minimum: 0 } },
    ],
    body: 'CadenceDispatchResolveRequest',
    response: 'CadenceDispatchResolveEnvelope',
    errors: ['403', '404', '409', '422'],
  });
  route('post', '/v1/ops/delivery-health/buyer-outbox/{effectKey}/retry', {
    tags: ['System'],
    summary: 'Retry buyer outbox effect',
    params: [{ name: 'effectKey', in: 'path', required: true, schema: { type: 'string', minLength: 1, maxLength: 200 } }],
    response: 'BuyerEffectRetryEnvelope',
    errors: ['403', '404', '409', '422'],
  });
  route('post', '/v1/ops/delivery-health/buyer-outbox/{effectKey}/confirm-sent', {
    tags: ['System'],
    summary: 'Confirm buyer effect email sent',
    params: [{ name: 'effectKey', in: 'path', required: true, schema: { type: 'string', minLength: 1, maxLength: 200 } }],
    body: 'BuyerEffectConfirmSentRequest',
    bodyRequired: false,
    response: 'BuyerEffectRetryEnvelope',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('post', '/v1/ops/delivery-health/quotes/{quoteId}/confirm-sent', {
    tags: ['System'],
    summary: 'Confirm quote delivery sent',
    params: [{ name: 'quoteId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
    body: 'QuoteDeliveryConfirmSentRequest',
    response: 'QuoteDeliveryReconcileEnvelope',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('post', '/v1/ops/delivery-health/quotes/{quoteId}/release-for-retry', {
    tags: ['System'],
    summary: 'Release quote delivery retry',
    params: [{ name: 'quoteId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
    body: 'QuoteDeliveryReleaseRequest',
    response: 'QuoteDeliveryReconcileEnvelope',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('post', '/v1/ops/delivery-health/outbound-mail/{intentKey}/confirm-sent', {
    tags: ['System'],
    summary: 'Confirm outbound mail sent',
    params: [{ name: 'intentKey', in: 'path', required: true, schema: { type: 'string', minLength: 1, maxLength: 256 } }],
    body: 'OutboundMailDeliveryConfirmSentRequest',
    response: 'OutboundMailDeliveryReconcileEnvelope',
    errors: ['400', '403', '404', '409', '422'],
  });
  route('post', '/v1/ops/delivery-health/outbound-mail/{intentKey}/release-for-retry', {
    tags: ['System'],
    summary: 'Release outbound mail retry',
    params: [{ name: 'intentKey', in: 'path', required: true, schema: { type: 'string', minLength: 1, maxLength: 256 } }],
    body: 'OutboundMailDeliveryReleaseRequest',
    response: 'OutboundMailDeliveryReconcileEnvelope',
    errors: ['400', '403', '404', '409', '422'],
  });

  // =========================================================================
  // Agents, Governance, Multi-Agent Coordination, Ask & Act, Autopilot
  // =========================================================================
  route('get', '/v1/agents/principals', {
    tags: ['Agent Governance'],
    summary: 'List agent principals',
    response: 'AgentPrincipalsListResponse',
    errors: ['403'],
  });
  route('post', '/v1/agents/principals', {
    tags: ['Agent Governance'],
    summary: 'Create agent principal',
    body: 'CreateAgentPrincipalRequest',
    status: '201',
    response: 'AgentPrincipalCreateResponse',
    errors: ['400', '403', '409', '422'],
  });
  route('patch', '/v1/agents/principals/{id}', {
    tags: ['Agent Governance'],
    summary: 'Update agent principal',
    body: 'UpdateAgentPrincipalRequest',
    response: 'AgentPrincipalItemResponse',
    errors: ['400', '403', '404', '422'],
  });
  route('post', '/v1/agents/kill-switch', {
    tags: ['Agent Governance'],
    summary: 'Trigger agent kill switch',
    body: 'AgentKillSwitchRequest',
    bodyRequired: false,
    response: 'AgentKillSwitchResponse',
    errors: ['403'],
  });
  route('post', '/v1/agents/simulate', {
    tags: ['Agent Governance'],
    summary: 'Simulate agent action',
    body: 'SimulateActionRequest',
    response: 'SimulationResponse',
    errors: ['400', '403', '422'],
  });
  route('post', '/v1/agents/classify-reply', {
    tags: ['AI & Agents'],
    summary: 'Classify buyer email reply',
    body: 'ClassifyReplyRequest',
    status: '201',
    response: 'ClassifyReplyResponse',
    errors: ['422'],
  });
  route('post', '/v1/agents/transcript', {
    tags: ['AI & Agents'],
    summary: 'Ingest call transcript',
    body: 'TranscriptIngestRequest',
    status: '201',
    response: 'TranscriptIngestResponse',
    errors: ['422'],
  });
  route('get', '/v1/agents/brief/{slug}/{id}', {
    tags: ['AI & Agents'],
    summary: 'Generate record brief',
    response: 'AgentBriefResponse',
    errors: ['404'],
  });
  route('post', '/v1/agents/magic-fields/{slug}/{id}', {
    tags: ['AI & Agents'],
    summary: 'Infer record magic fields',
    response: 'MagicFieldsResponse',
    errors: ['404'],
  });
  route('get', '/v1/agent-proposals', {
    tags: ['Agent Governance'],
    summary: 'List agent proposals',
    params: [qParam('status'), qParam('limit', { type: 'integer' })],
    response: 'AgentProposalsListResponse',
    errors: ['403'],
  });
  route('post', '/v1/agent-proposals', {
    tags: ['Agent Governance'],
    summary: 'Create agent proposal',
    body: 'QueueAgentProposalRequest',
    status: '201',
    response: 'AgentProposalCreateResponse',
    errors: ['400', '403', '422'],
  });
  route('post', '/v1/agent-proposals/{id}/decide', {
    tags: ['Agent Governance'],
    summary: 'Decide agent proposal',
    body: 'DecideAgentProposalRequest',
    responses: {
      ...jsonResponse('200', 'OK', 'AgentProposalDecideResponse'),
      ...jsonResponse('202', 'Accepted', 'AgentProposalDecideResponse'),
    },
    errors: ['400', '403', '404', '409', '422'],
  });
  route('get', '/v1/agents/leases', {
    tags: ['Multi-Agent Coordination'],
    summary: 'List agent record leases',
    params: [
      qParam('object_slug'),
      qParam('record_id', { type: 'string', format: 'uuid' }),
      qParam('holder_agent_slug'),
    ],
    response: 'AgentLeasesListResponse',
  });
  route('post', '/v1/agents/leases', {
    tags: ['Multi-Agent Coordination'],
    summary: 'Claim agent record lease',
    body: 'ClaimAgentLeaseRequest',
    status: '201',
    response: 'AgentLeaseItemResponse',
    errors: ['403', '409', '422'],
  });
  route('post', '/v1/agents/leases/release', {
    tags: ['Multi-Agent Coordination'],
    summary: 'Release agent record lease',
    body: 'ReleaseAgentLeaseRequest',
    response: 'AgentLeaseReleaseResponse',
    errors: ['403', '422'],
  });
  route('delete', '/v1/agents/leases/{objectSlug}/{recordId}', {
    tags: ['Multi-Agent Coordination'],
    summary: 'Delete agent record lease',
    params: [qParam('lease_token')],
    response: 'AgentLeaseReleaseResponse',
    errors: ['403'],
  });
  route('get', '/v1/agents/runs', {
    tags: ['Multi-Agent Coordination'],
    summary: 'List agent runs',
    params: [
      qParam('agent_slug'),
      qParam('handoff_to_agent'),
      qParam('object_slug'),
      qParam('record_id', { type: 'string', format: 'uuid' }),
      qParam('limit', { type: 'integer', minimum: 1, maximum: 200, default: 40 }),
    ],
    response: 'AgentRunsListResponse',
  });
  route('post', '/v1/agents/runs', {
    tags: ['Multi-Agent Coordination'],
    summary: 'Log agent run',
    body: 'LogAgentRunRequest',
    status: '201',
    response: 'AgentRunItemResponse',
    errors: ['403', '422'],
  });
  route('post', '/v1/agents/eval', {
    tags: ['Agent Governance'],
    summary: 'Run agent eval',
    body: 'RunShadowEvalRequest',
    bodyRequired: false,
    response: 'AgentEvalReportResponse',
  });
  route('get', '/v1/agents/eval/runs', {
    tags: ['Agent Governance'],
    summary: 'List agent eval runs',
    params: [
      qParam('agent_slug'),
      qParam('limit', { type: 'integer', minimum: 1, maximum: 200, default: 50 }),
    ],
    response: 'AgentEvalRunsListResponse',
  });
  route('post', '/v1/agents/eval/runs', {
    tags: ['Agent Governance'],
    summary: 'Execute agent eval run',
    body: 'RunShadowEvalRequest',
    status: '201',
    response: 'AgentEvalRunItemResponse',
    errors: ['422'],
  });
  route('post', '/v1/autopilot/pricing-objection', {
    tags: ['Autopilot & AI'],
    summary: 'Run pricing objection autopilot',
    body: 'PricingObjectionAutopilotRequest',
    status: '201',
    response: 'AutopilotResultResponse',
    errors: ['422'],
  });
  route('post', '/v1/autopilot/stale-deal-rescue', {
    tags: ['Autopilot & AI'],
    summary: 'Run stale deal rescue',
    body: 'StaleDealRescueAutopilotRequest',
    status: '201',
    response: 'AutopilotResultResponse',
    errors: ['422'],
  });
  route('post', '/v1/webhooks/transcripts/{provider}', {
    tags: ['Autopilot & AI'],
    summary: 'Ingest transcript webhook',
    params: [
      { name: 'provider', in: 'path', required: true, schema: { type: 'string', enum: ['granola', 'fireflies', 'zoom', 'google_meet', 'recall_ai'] } },
      qParam('deal_id', { type: 'string', format: 'uuid' }),
    ],
    body: 'TranscriptWebhookRequest',
    responses: {
      ...jsonResponse('200', 'OK', 'TranscriptWebhookDryRunResponse'),
      ...jsonResponse('201', 'Created', 'TranscriptWebhookIngestResponse'),
    },
  });
  route('get', '/v1/webhooks/transcripts/config', {
    tags: ['Autopilot & AI'],
    summary: 'Get transcript webhook config',
    response: 'TranscriptWebhookConfigResponse',
  });
  route('post', '/v1/public/webhooks/transcripts/{orgId}/{provider}', {
    tags: ['Autopilot & AI'],
    auth: false,
    summary: 'Public transcript webhook',
    params: [{ name: 'provider', in: 'path', required: true, schema: { type: 'string', enum: ['granola', 'fireflies', 'zoom', 'google_meet', 'recall_ai'] } }],
    body: 'TranscriptWebhookRequest',
    responses: {
      ...jsonResponse('201', 'Created', 'PublicTranscriptMatchedResponse'),
      ...jsonResponse('202', 'Accepted', 'PublicTranscriptUnmatchedResponse'),
    },
    errors: ['401'],
  });
  route('post', '/v1/agent/ask', {
    tags: ['AI & Agents'],
    summary: 'Run Ask and Act query',
    body: 'AskLegacyRequest',
    response: 'AskLegacyResponse',
    errors: ['422'],
  });
  route('post', '/v1/agent/ask/execute', {
    tags: ['AI & Agents'],
    summary: 'Execute Ask proposal',
    body: 'AskExecuteRequest',
    response: 'AskExecuteResponse',
    errors: ['403', '422'],
  });
  route('get', '/v1/agent/ask/history', {
    tags: ['AI & Agents'],
    summary: 'List Ask history',
    params: [
      qParam('limit', { type: 'integer', minimum: 1, maximum: 100, default: 15 }),
      qParam('actor_id'),
    ],
    response: 'AskHistoryResponse',
  });
  route('get', '/v1/ask/bootstrap', {
    tags: ['AI & Agents'],
    summary: 'Get Ask workspace bootstrap',
    params: [qParam('thread_id', { type: 'string', format: 'uuid' })],
    response: 'AskBootstrapResponse',
  });
  route('get', '/v1/agent/ask/threads', {
    tags: ['AI & Agents'],
    summary: 'List Ask threads',
    params: [qParam('limit', { type: 'integer', minimum: 1, maximum: 100, default: 25 })],
    response: 'AskThreadsListResponse',
  });
  route('get', '/v1/agent/ask/threads/{threadId}', {
    tags: ['AI & Agents'],
    summary: 'Get Ask thread',
    response: 'AskThreadDetailResponse',
    errors: ['404'],
  });
  route('delete', '/v1/agent/ask/threads/{threadId}', {
    tags: ['AI & Agents'],
    summary: 'Delete Ask thread',
    response: 'DeletedFlagResponse',
  });
  route('post', '/v1/agent/ask/v2', {
    tags: ['AI & Agents'],
    summary: 'Run multi-turn Ask v2',
    body: 'AskRequestV24',
    response: 'AskV2Response',
    errors: ['422'],
  });
  route('post', '/v1/agent/ask/stream', {
    tags: ['AI & Agents'],
    summary: 'Stream Ask response',
    body: 'AskRequestV24',
    responses: mediaResponse('200', 'SSE stream of Ask & Act events', 'text/event-stream'),
    errors: ['422'],
  });
  route('post', '/v1/agent/ask/apply-schema', {
    tags: ['AI & Agents'],
    summary: 'Apply Ask custom field',
    body: 'AskApplySchemaRequest',
    status: '201',
    response: 'AskApplySchemaResponse',
    errors: ['403', '422'],
  });
  route('post', '/v1/agent/ask/apply-pipeline', {
    tags: ['AI & Agents'],
    summary: 'Apply Ask pipeline proposal',
    body: 'AskPipelineProposalRequest',
    response: 'ApplyPipelineProposalResponse',
    errors: ['403', '422'],
  });
  route('get', '/v1/agents/backfill-jobs', {
    tags: ['AI & Agents'],
    summary: 'List AI field backfill jobs',
    params: [qParam('limit', { type: 'integer', minimum: 1, maximum: 100, default: 25 })],
    response: 'BackfillJobsListResponse',
  });
  route('get', '/v1/agents/backfill-jobs/{id}', {
    tags: ['AI & Agents'],
    summary: 'Get AI field backfill job',
    response: 'BackfillJobItemResponse',
    errors: ['404'],
  });
  route('post', '/v1/agents/backfill-field', {
    tags: ['AI & Agents'],
    summary: 'Start AI field backfill',
    body: 'CreateFieldBackfillJobRequest',
    status: '201',
    response: 'BackfillJobItemResponse',
    errors: ['422'],
  });
  route('post', '/v1/agents/backfill-jobs/{id}/apply', {
    tags: ['AI & Agents'],
    summary: 'Apply AI field backfill',
    body: 'ApplyFieldBackfillJobRequest',
    bodyRequired: false,
    response: 'BackfillJobItemResponse',
    errors: ['404', '422'],
  });
  route('get', '/v1/capture/suggestions', {
    tags: ['AI & Agents'],
    summary: 'List auto-capture suggestions',
    params: [
      qParam('status', { type: 'string', enum: ['pending', 'accepted', 'dismissed', 'all'], default: 'pending' }),
      qParam('limit', { type: 'integer', minimum: 1, maximum: 200, default: 40 }),
    ],
    response: 'CaptureSuggestionsListResponse',
  });
  route('post', '/v1/capture/scan', {
    tags: ['AI & Agents'],
    summary: 'Scan auto-capture sources',
    body: 'CaptureScanRequest',
    bodyRequired: false,
    response: 'CaptureScanResponse',
  });
  route('post', '/v1/capture/suggestions/accept-batch', {
    tags: ['AI & Agents'],
    summary: 'Accept capture batch',
    body: 'CaptureAcceptBatchRequest',
    bodyRequired: false,
    response: 'CaptureAcceptBatchResponse',
  });
  route('post', '/v1/capture/suggestions/{id}/accept', {
    tags: ['AI & Agents'],
    summary: 'Accept capture suggestion',
    response: 'CaptureAcceptResponse',
    errors: ['404'],
  });
  route('post', '/v1/capture/suggestions/{id}/dismiss', {
    tags: ['AI & Agents'],
    summary: 'Dismiss capture suggestion',
    response: 'CaptureSuggestionItemResponse',
    errors: ['404'],
  });
  route('get', '/v1/capture/policy', {
    tags: ['AI & Agents'],
    summary: 'Get capture policy',
    params: [qParam('mailbox_key')],
    response: 'CapturePolicyResponse',
  });
  route('put', '/v1/capture/policy', {
    tags: ['AI & Agents'],
    summary: 'Update capture policy',
    body: 'CapturePolicyPutRequest',
    response: 'CapturePolicyResponse',
  });
  route('get', '/v1/capture/exclusions', {
    tags: ['AI & Agents'],
    summary: 'List capture exclusions',
    params: [qParam('status', { type: 'string', enum: ['quarantined', 'restored', 'all'], default: 'quarantined' })],
    response: 'CaptureExclusionsListResponse',
  });
  route('post', '/v1/capture/exclusions/{id}/restore', {
    tags: ['AI & Agents'],
    summary: 'Restore capture exclusion',
    response: 'CaptureExclusionRestoreResponse',
  });
  route('get', '/v1/agent/memory', {
    tags: ['AI & Agents'],
    summary: 'List user agent memories',
    response: 'MemoriesListResponse',
  });
  route('post', '/v1/agent/memory', {
    tags: ['AI & Agents'],
    summary: 'Create user agent memory',
    body: 'UserMemoryCreateRequest',
    status: '201',
    response: 'MemoryItemResponse',
    errors: ['422'],
  });
  route('delete', '/v1/agent/memory/{id}', {
    tags: ['AI & Agents'],
    summary: 'Delete user agent memory',
    response: 'DeletedFlagResponse',
  });
  route('get', '/v1/meetings/prep', {
    tags: ['AI & Agents'],
    summary: 'List meeting preps',
    params: [
      qParam('object_slug'),
      qParam('record_id', { type: 'string', format: 'uuid' }),
      qParam('booking_id', { type: 'string', format: 'uuid' }),
    ],
    response: 'MeetingPrepsListResponse',
  });
  route('post', '/v1/meetings/prep', {
    tags: ['AI & Agents'],
    summary: 'Generate meeting prep',
    body: 'MeetingPrepCreateRequest',
    bodyRequired: false,
    status: '201',
    response: 'MeetingPrepCreateResponse',
  });
  route('patch', '/v1/meetings/prep/{id}/correction', {
    tags: ['AI & Agents'],
    summary: 'Save meeting prep correction',
    body: 'MeetingPrepCorrectionPatchRequest',
    response: 'MeetingPrepItemResponse',
    errors: ['404', '422'],
  });

  // =========================================================================
  // Knowledge Filesystem, Views, Layouts, Playbooks, Notifications, Bootstraps
  // =========================================================================
  route('get', '/v1/filesystem', {
    tags: ['Knowledge & Skills'],
    summary: 'List or search workspace files',
    params: [qParam('root'), qParam('scope'), qParam('q')],
    response: 'FilesystemListResponse',
  });
  route('get', '/v1/filesystem/{path}', {
    tags: ['Knowledge & Skills'],
    summary: 'Read workspace file',
    response: 'FilesystemReadResponse',
    errors: ['404'],
  });
  route('put', '/v1/filesystem/{path}', {
    tags: ['Knowledge & Skills'],
    summary: 'Upsert workspace file',
    body: 'FilesystemWriteRequest',
    response: 'FilesystemFileResponse',
    errors: ['422'],
  });
  route('patch', '/v1/filesystem/{path}', {
    tags: ['Knowledge & Skills'],
    summary: 'Move workspace file',
    body: 'FilesystemMoveRequest',
    response: 'FilesystemFileResponse',
    errors: ['404', '422'],
  });
  route('delete', '/v1/filesystem/{path}', {
    tags: ['Knowledge & Skills'],
    summary: 'Delete workspace file',
    response: 'DeletedFlagResponse',
  });
  route('post', '/v1/kb/propose', {
    tags: ['Knowledge & Skills'],
    summary: 'Propose KB update',
    body: 'KbProposeRequest',
    status: '201',
    response: 'KbProposeResponse',
    errors: ['422'],
  });
  route('get', '/v1/views', {
    tags: ['Directory & Views'],
    summary: 'List saved views',
    params: [qParam('object_slug')],
    response: 'ViewsListResponse',
  });
  route('post', '/v1/views', {
    tags: ['Directory & Views'],
    summary: 'Upsert saved view',
    body: 'CreateSavedViewRequest',
    status: '201',
    response: 'ViewItemResponse',
    errors: ['422'],
  });
  route('delete', '/v1/views/{slug}', {
    tags: ['Directory & Views'],
    summary: 'Delete saved view',
    response: 'DeletedFlagResponse',
  });
  route('put', '/v1/views/{slug}/columns', {
    tags: ['Directory & Views'],
    summary: 'Save view columns',
    body: 'ViewColumnsConfigRequest',
    response: 'ViewColumnsResponse',
    errors: ['422'],
  });
  route('get', '/v1/layouts/{objectSlug}', {
    tags: ['Workspace'],
    summary: 'Get record layout',
    response: 'RecordLayoutResponse',
  });
  route('put', '/v1/layouts/{objectSlug}', {
    tags: ['Workspace'],
    summary: 'Save record layout',
    body: 'RecordLayoutUpsertRequest',
    response: 'RecordLayoutResponse',
    errors: ['422'],
  });
  route('get', '/v1/notifications', {
    tags: ['Collaboration'],
    summary: 'List notifications',
    params: [
      qParam('unread_only', { type: 'boolean' }),
      qParam('limit', { type: 'integer', minimum: 1, maximum: 100 }),
      qParam('recipient_actor_id'),
    ],
    response: 'NotificationsListResponse',
  });
  route('post', '/v1/notifications/read', {
    tags: ['Collaboration'],
    summary: 'Mark notifications read',
    body: 'NotificationsReadRequest',
    bodyRequired: false,
    response: 'NotificationsReadResponse',
  });
  route('get', '/v1/playbooks', {
    tags: ['Playbooks'],
    summary: 'List built-in playbooks',
    params: [qParam('limit', { type: 'integer', minimum: 1, maximum: 200 })],
    response: 'PlaybooksListResponse',
  });
  route('get', '/v1/playbook-rules', {
    tags: ['Playbooks'],
    summary: 'List playbook rules',
    response: 'RulesListResponse',
  });
  route('post', '/v1/playbook-rules', {
    tags: ['Playbooks'],
    summary: 'Upsert playbook rule',
    body: 'UpsertPlaybookRuleRequest',
    status: '201',
    response: 'RuleItemResponse',
    errors: ['403', '422'],
  });
  route('delete', '/v1/playbook-rules/{slug}', {
    tags: ['Playbooks'],
    summary: 'Delete playbook rule',
    response: 'DeletedFlagResponse',
    errors: ['403'],
  });
  route('post', '/v1/playbooks/runs/{id}/release', {
    tags: ['Playbooks'],
    summary: 'Release held playbook run',
    response: 'AgentRunItemResponse',
  });
  route('post', '/v1/playbooks/runs/{id}/dismiss', {
    tags: ['Playbooks'],
    summary: 'Dismiss held playbook run',
    response: 'AgentRunItemResponse',
  });
  route('post', '/v1/playbooks/runs/{id}/retry', {
    tags: ['Playbooks'],
    summary: 'Retry failed playbook run',
    response: 'AgentRunItemResponse',
  });
  route('get', '/v1/validation-rules', {
    tags: ['Data Model'],
    summary: 'List validation rules',
    params: [qParam('object_slug')],
    response: 'RulesListResponse',
  });
  route('post', '/v1/validation-rules', {
    tags: ['Data Model'],
    summary: 'Upsert validation rule',
    body: 'ValidationRuleUpsertRequest',
    status: '201',
    response: 'RuleItemResponse',
    errors: ['422'],
  });
  route('delete', '/v1/validation-rules/{id}', {
    tags: ['Data Model'],
    summary: 'Delete validation rule',
    response: 'DeletedFlagResponse',
  });
  route('get', '/v1/formula-fields', {
    tags: ['Data Model'],
    summary: 'List formula fields',
    params: [qParam('object_slug')],
    response: 'FormulaFieldsListResponse',
  });
  route('post', '/v1/formula-fields', {
    tags: ['Data Model'],
    summary: 'Upsert formula field',
    body: 'FormulaFieldUpsertRequest',
    status: '201',
    response: 'FormulaFieldItemResponse',
    errors: ['422'],
  });
  route('delete', '/v1/formula-fields/{id}', {
    tags: ['Data Model'],
    summary: 'Delete formula field',
    response: 'DeletedFlagResponse',
  });
  route('get', '/v1/governance/policies', {
    tags: ['Governance & RBAC'],
    summary: 'Get governance policies',
    response: 'GovernancePoliciesResponse',
  });
  route('put', '/v1/governance/policies', {
    tags: ['Governance & RBAC'],
    summary: 'Update governance policies',
    body: 'GovernancePoliciesPutRequest',
    response: 'GovernancePoliciesResponse',
  });
  route('get', '/v1/agent/settings', {
    tags: ['Governance & RBAC'],
    summary: 'Get user agent settings',
    response: 'AgentSettingsResponse',
  });
  route('put', '/v1/agent/settings', {
    tags: ['Governance & RBAC'],
    summary: 'Update user agent settings',
    body: 'AgentSettingsPutRequest',
    response: 'AgentSettingsResponse',
  });
  route('get', '/v1/governance/bootstrap', {
    tags: ['Governance & RBAC'],
    summary: 'Get governance bootstrap',
    response: 'GovernanceBootstrapResponse',
  });
  route('get', '/v1/inbox/bootstrap', {
    tags: ['Inbox & Sequences'],
    summary: 'Get inbox bootstrap',
    response: 'InboxBootstrapResponse',
  });
  route('get', '/v1/catalog/bootstrap', {
    tags: ['Revenue & CPQ'],
    summary: 'Get catalog bootstrap',
    response: 'CatalogBootstrapResponse',
  });
  route('get', '/v1/reports/bootstrap', {
    tags: ['Analytics'],
    summary: 'Get reports bootstrap',
    params: [
      qParam('quarter'),
      qParam('currency'),
    ],
    response: 'ReportsBootstrapResponse',
  });

  // =========================================================================
  // GTM Router, GitOps Bundle, Revival, Threading, Clipper
  // =========================================================================
  route('get', '/v1/gtm/config/export', {
    tags: ['GTM Router'],
    summary: 'Export GTM config bundle',
    response: 'GtmConfigExportResponse',
  });
  route('post', '/v1/gtm/config/diff', {
    tags: ['GTM Router'],
    summary: 'Diff GTM config bundle',
    body: 'GtmConfigBundleRequest',
    response: 'GtmConfigDiffResponse',
    errors: ['422'],
  });
  route('post', '/v1/gtm/config/apply', {
    tags: ['GTM Router'],
    summary: 'Apply GTM config bundle',
    body: 'GtmConfigBundleRequest',
    response: 'GtmConfigApplyResponse',
    errors: ['422'],
  });
  route('post', '/v1/deals/{id}/outcome', {
    tags: ['GTM Router'],
    summary: 'Record deal outcome',
    body: 'DealOutcomeReturnStrokeRequest',
    response: 'DealOutcomeResponse',
    errors: ['409', '422'],
  });
  route('post', '/v1/gtm/capture', {
    tags: ['GTM Router'],
    summary: 'Capture GTM lead',
    body: 'GtmCaptureRequest',
    responses: {
      ...jsonResponse('200', 'OK', 'GtmCaptureResponse'),
      ...jsonResponse('201', 'Created', 'GtmCaptureResponse'),
    },
    errors: ['422'],
  });
  route('get', '/v1/analytics/origin-buckets', {
    tags: ['Analytics'],
    summary: 'Get origin-bucket analytics',
    response: 'OriginBucketsResponse',
  });
  route('get', '/v1/analytics/revival-radar', {
    tags: ['Analytics'],
    summary: 'Get revival radar',
    response: 'RevivalRadarResponse',
  });
  route('post', '/v1/revivals/queue-proposals', {
    tags: ['GTM Router'],
    summary: 'Queue revival proposals',
    body: 'QueueProposalsRequest',
    bodyRequired: false,
    response: 'QueuedProposalsBatchResponse',
  });
  route('get', '/v1/records/{slug}/{id}/gtm-journey', {
    tags: ['GTM Router'],
    summary: 'Get GTM journey',
    response: 'GtmJourneyResponse',
  });
  route('post', '/v1/records/{slug}/{id}/promote-lane', {
    tags: ['GTM Router'],
    summary: 'Promote motion lane',
    body: 'PromoteLaneRequest',
    response: 'PromoteLaneResponse',
    errors: ['422'],
  });
  route('post', '/v1/gtm/dream', {
    tags: ['GTM Router'],
    summary: 'Generate or apply GTM dream',
    body: 'GtmDreamRequest',
    bodyRequired: false,
    response: 'GtmDreamResponse',
  });
  route('get', '/v1/analytics/threading-gaps', {
    tags: ['Analytics'],
    summary: 'Get threading gaps',
    params: [
      qParam('min_amount_cents', { type: 'integer', minimum: 0, default: 2500000 }),
      qParam('currency', { type: 'string' }),
    ],
    response: 'ThreadingGapsResponse',
  });
  route('post', '/v1/analytics/threading-gaps/queue-proposals', {
    tags: ['GTM Router'],
    summary: 'Queue threading proposals',
    body: 'QueueProposalsRequest',
    bodyRequired: false,
    response: 'QueuedProposalsBatchResponse',
  });
  route('post', '/v1/gtm/simulate-journey', {
    tags: ['GTM Router'],
    summary: 'Simulate GTM journey',
    body: 'GtmSimulateJourneyRequest',
    bodyRequired: false,
    status: '201',
    response: 'GtmSimulateJourneyResponse',
  });
  route('post', '/v1/gtm/command-sweep', {
    tags: ['GTM Router'],
    summary: 'Run GTM command sweep',
    body: 'GtmCommandSweepRequest',
    bodyRequired: false,
    response: 'GtmCommandSweepResponse',
  });
  route('post', '/v1/clipper/upsert', {
    tags: ['Extension'],
    summary: 'Upsert clipper record',
    body: 'ClipperUpsertRequest',
    status: '201',
    response: 'ClipperUpsertResponse',
    errors: ['422'],
  });

  // =========================================================================
  // RBAC, Admin, Teams, Territories, SSO, SCIM 2.0 & MCP
  // =========================================================================
  route('get', '/v1/rbac/policies', {
    tags: ['Governance & RBAC'],
    summary: 'List RBAC policies',
    response: 'RbacPoliciesListResponse',
  });
  route('post', '/v1/rbac/policies', {
    tags: ['Governance & RBAC'],
    summary: 'Upsert RBAC policy',
    body: 'CustomRolePolicyRequest',
    status: '201',
    response: 'RbacPolicyItemResponse',
    errors: ['403', '422'],
  });
  route('delete', '/v1/rbac/policies/{slug}', {
    tags: ['Governance & RBAC'],
    summary: 'Delete RBAC policy',
    response: 'DeletedFlagResponse',
    errors: ['403'],
  });
  route('get', '/v1/rbac/effective', {
    tags: ['Governance & RBAC'],
    summary: 'Get effective RBAC policy',
    response: 'RbacPolicyItemResponse',
  });
  route('get', '/v1/admin/quotas', {
    tags: ['Admin'],
    summary: 'Get workspace quotas',
    response: 'QuotasResponse',
  });
  route('put', '/v1/admin/quotas', {
    tags: ['Admin'],
    summary: 'Update workspace quotas',
    body: 'UpdateQuotasRequest',
    response: 'QuotasResponse',
    errors: ['403', '422'],
  });
  route('get', '/v1/admin/teams', {
    tags: ['Admin'],
    summary: 'List teams',
    response: 'TeamsListResponse',
  });
  route('post', '/v1/admin/teams', {
    tags: ['Admin'],
    summary: 'Upsert team',
    body: 'TeamUpsertRequest',
    status: '201',
    response: 'TeamItemResponse',
    errors: ['422'],
  });
  route('delete', '/v1/admin/teams/{slug}', {
    tags: ['Admin'],
    summary: 'Delete team',
    response: 'DeletedFlagResponse',
  });
  route('get', '/v1/admin/territories', {
    tags: ['Admin'],
    summary: 'List territory rules',
    params: [qParam('object_slug', { type: 'string', enum: ['company', 'person', 'deal'] })],
    response: 'RulesListResponse',
  });
  route('post', '/v1/admin/territories', {
    tags: ['Admin'],
    summary: 'Upsert territory rule',
    params: [qParam('create_only', { type: 'boolean' })],
    body: 'TerritoryRuleUpsertRequest',
    status: '201',
    response: 'RuleItemResponse',
    errors: ['422'],
  });
  route('delete', '/v1/admin/territories/{slug}', {
    tags: ['Admin'],
    summary: 'Delete territory rule',
    response: 'DeletedFlagResponse',
  });
  route('post', '/v1/admin/territories/evaluate', {
    tags: ['Admin'],
    summary: 'Evaluate territory routing',
    body: 'TerritoryEvaluateRequest',
    response: 'TerritoryEvaluationResponse',
    errors: ['422'],
  });
  route('get', '/v1/admin/sso', {
    tags: ['Admin'],
    summary: 'List SSO providers',
    response: 'SsoProvidersListResponse',
  });
  route('post', '/v1/admin/sso', {
    tags: ['Admin'],
    summary: 'Upsert SSO provider',
    body: 'SsoProviderUpsertRequest',
    status: '201',
    response: 'SsoProviderItemResponse',
    errors: ['422'],
  });
  route('delete', '/v1/admin/sso/{slug}', {
    tags: ['Admin'],
    summary: 'Delete SSO provider',
    response: 'DeletedFlagResponse',
  });
  route('get', '/v1/admin/scim/tokens', {
    tags: ['Admin'],
    summary: 'List SCIM tokens',
    response: 'ScimTokensListResponse',
  });
  route('post', '/v1/admin/scim/tokens', {
    tags: ['Admin'],
    summary: 'Create SCIM token',
    body: 'ScimTokenCreateRequest',
    status: '201',
    response: 'ScimTokenCreateResponse',
    errors: ['422'],
  });
  route('delete', '/v1/admin/scim/tokens/{id}', {
    tags: ['Admin'],
    summary: 'Revoke SCIM token',
    response: 'RevokedFlagResponse',
  });
  route('get', '/v1/scim/v2/Users', {
    tags: ['SCIM'],
    summary: 'List SCIM users',
    response: 'ScimListResponse',
  });
  route('post', '/v1/scim/v2/Users', {
    tags: ['SCIM'],
    summary: 'Upsert SCIM user',
    body: 'ScimUserUpsertRequest',
    status: '201',
    response: 'ScimUserResource',
    errors: ['422'],
  });
  route('patch', '/v1/scim/v2/Users/{id}', {
    tags: ['SCIM'],
    summary: 'Patch SCIM user',
    body: 'ScimPatchRequest',
    response: 'ScimUserResource',
    errors: ['404', '422'],
  });
  route('delete', '/v1/scim/v2/Users/{id}', {
    tags: ['SCIM'],
    summary: 'Delete SCIM user',
    responses: { '204': { description: 'User deprovisioned' } },
    errors: ['404'],
  });
  route('get', '/v1/scim/v2/Groups', {
    tags: ['SCIM'],
    summary: 'List SCIM groups',
    response: 'ScimListResponse',
  });
  route('post', '/v1/mcp', {
    tags: ['MCP'],
    summary: 'MCP JSON-RPC 2.0 endpoint',
    body: 'McpJsonRpcRequest',
    responses: {
      ...jsonResponse('200', 'OK', 'McpRpcResponse'),
      '202': { description: 'Accepted JSON-RPC 2.0 notification (empty body)' },
    },
    errors: ['400', '401', '403', '429'],
  });

  return {
    openapi: '3.1.0',
    info: {
      title: 'Archway CRM API',
      version: '2.7.0',
      summary:
        'Apache-2.0 B2B CRM API for records, pipelines, quotes, buyer rooms, messaging, analytics, and 104-tool MCP, enforced by PostgreSQL 18 FORCE RLS (112 tables across 43 migrations) and Action Ledger approvals.',
      license: { name: 'Apache-2.0', identifier: 'Apache-2.0' },
    },
    servers:
      serverUrl === 'http://127.0.0.1:4201'
        ? [{ url: 'http://127.0.0.1:4201', description: 'Local standalone development' }]
        : [
            { url: serverUrl, description: 'Archway CRM API' },
            { url: 'http://127.0.0.1:4201', description: 'Local standalone development' },
          ],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'Console OIDC JWT, Standalone User/Operator Token, or Scoped Agent Key (acrm_ag.<org>.<hex>)',
        },
      },
      responses: {
        Error: {
          description: 'Error',
          content: { 'application/json': { schema: schemaRef('ErrorEnvelope') } },
        },
      },
      schemas: buildComponentSchemas(),
    },
    paths,
  };
}
