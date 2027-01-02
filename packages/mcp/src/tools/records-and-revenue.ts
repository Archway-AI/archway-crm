import {
  compositeRequestSchema,
  createAccountMemorySchema,
  createActivityRequestSchema,
  createDealDocumentSchema,
  createLinkRequestSchema,
  createPortalTokenRequestSchema,
  createQuoteRequestSchema,
  createTaskRequestSchema,
  customAnalyticsQuerySchema,
  enrichRecordRequestSchema,
  hybridSearchRequestSchema,
  parseNaturalLanguageFilter,
  priceQuotePreviewSchema,
} from '@archwayai/crm-contracts';
import { mintSignedPortalToken } from '@archwayai/crm-contracts/server';
import { CrmDomainError, type ActorContext } from '@archwayai/crm-db';
import { initKernel, type CursorSpec, type FilterNode, type SortSpec } from '@archwayai/crm-kernel-wasm';
import {
  emitMcpEvent,
  type CrmMcpRuntime,
  type McpToolDispatchResult,
} from '../runtime-types.js';

export async function dispatchRecordsAndRevenueTool(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  name: string,
  args: Record<string, unknown>,
): Promise<McpToolDispatchResult> {
  if (name === 'crm_query_records') {
    const slug = String(args.object);
    let cursor: CursorSpec | null = null;
    if (args.cursor !== undefined && args.cursor !== null) {
      if (typeof args.cursor !== 'object' || Array.isArray(args.cursor)) {
        throw new CrmDomainError(422, 'INVALID_CURSOR', 'cursor must be an object with sort_value and record_id');
      }
      const rawCursor = args.cursor as Record<string, unknown>;
      if (
        !Object.prototype.hasOwnProperty.call(rawCursor, 'sort_value') ||
        typeof rawCursor.record_id !== 'string' ||
        !rawCursor.record_id.trim()
      ) {
        throw new CrmDomainError(422, 'INVALID_CURSOR', 'cursor must include sort_value and non-empty string record_id');
      }
      cursor = {
        sort_value: rawCursor.sort_value,
        record_id: rawCursor.record_id,
      };
    }
    const out = await runtime.repo.queryRecords(ctx, slug, {
      filter: (args.filter as FilterNode | undefined) ?? null,
      sort: (args.sort as SortSpec | undefined) ?? null,
      cursor,
      limit: args.limit !== undefined ? Number(args.limit) : 50,
    });
    const requested = Array.isArray(args.fields)
      ? (args.fields as unknown[]).filter((f): f is string => typeof f === 'string' && f.length > 0)
      : null;
    if (requested && requested.length > 0) {
      const keep = new Set(['id', ...requested]);
      return {
        handled: true,
        result: {
          ...out,
          rows: out.rows.map((r) => {
            const obj: Record<string, unknown> = {};
            for (const k of keep) if (k in r) obj[k] = r[k];
            return obj;
          }),
        },
      };
    }
    if (args.compact === true) {
      const keepBySlug: Record<string, string[]> = {
        deal: ['id', 'title', 'pipeline_slug', 'stage_slug', 'status', 'amount_cents', 'currency', 'close_date', 'company_id', 'owner_id'],
        company: ['id', 'name', 'domain_norm', 'industry', 'arr_cents', 'currency', 'lifecycle_stage', 'owner_id'],
        person: ['id', 'first_name', 'last_name', 'primary_email_norm', 'title', 'company_id', 'relationship_score', 'consent_state'],
      };
      const keys = keepBySlug[slug];
      if (keys) {
        return {
          handled: true,
          result: {
            ...out,
            rows: out.rows.map((r) => {
              const obj: Record<string, unknown> = {};
              for (const k of keys) if (k in r) obj[k] = r[k];
              return obj;
            }),
          },
        };
      }
    }
    return { handled: true, result: out };
  }

  if (name === 'crm_get_record') {
    return {
      handled: true,
      result: await runtime.repo.getRecord(ctx, String(args.object), String(args.id)),
    };
  }

  if (name === 'crm_get_record_history') {
    const history = await runtime.repo.getRecordHistory(
      ctx,
      String(args.object),
      String(args.id),
      args.field ? String(args.field) : undefined,
    );
    if (Array.isArray(history)) {
      return { handled: true, result: { history, count: history.length } };
    }
    if (history && typeof history === 'object' && Array.isArray((history as { history?: unknown }).history)) {
      const rows = (history as { history: unknown[] }).history;
      return {
        handled: true,
        result: { ...(history as Record<string, unknown>), history: rows, count: rows.length },
      };
    }
    return { handled: true, result: { history: [], count: 0 } };
  }

  if (name === 'crm_create_record') {
    const objectSlug = String(args.object ?? '');
    const data = (args.data && typeof args.data === 'object' ? args.data : {}) as Record<string, unknown>;
    const record = await runtime.repo.createRecord(ctx, objectSlug, data);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_record_created', {
      object_slug: objectSlug,
      record_id: String(record.id),
      title: String(record.title ?? record.name ?? record.primary_email_norm ?? record.id),
    });
    return { handled: true, result: { record } };
  }

  if (name === 'crm_update_record') {
    const objectSlug = String(args.object ?? '');
    const recordId = String(args.id ?? '');
    const patch = (args.patch && typeof args.patch === 'object' ? args.patch : {}) as Record<string, unknown>;
    const record = await runtime.repo.updateRecord(ctx, objectSlug, recordId, patch);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_record_updated', {
      object_slug: objectSlug,
      record_id: String(record.id),
    });
    return { handled: true, result: { record } };
  }

  if (name === 'crm_get_360_context') {
    return {
      handled: true,
      result: await runtime.repo.getRecordContext(ctx, String(args.object), String(args.id)),
    };
  }

  if (name === 'crm_composite') {
    const parsed = compositeRequestSchema.parse(args);
    const out = await runtime.repo.executeComposite(ctx, parsed);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_composite_executed', {
      operation_count: parsed.operations.length,
    });
    return { handled: true, result: out };
  }

  if (name === 'crm_create_task') {
    const parsed = createTaskRequestSchema.parse(args);
    const task = await runtime.repo.createTask(ctx, parsed);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_task_created', {
      task_id: String(task.id),
      object_slug: task.object_slug ?? null,
      record_id: task.record_id ?? null,
      title: String(task.title),
    });
    return { handled: true, result: { task } };
  }

  if (name === 'crm_log_activity') {
    const parsed = createActivityRequestSchema.parse(args);
    const activity = await runtime.repo.createActivity(ctx, parsed);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_activity_created', {
      activity_id: String(activity.id),
      object_slug: String(activity.object_slug),
      record_id: String(activity.record_id),
      kind: String(activity.kind),
    });
    return { handled: true, result: { activity } };
  }

  if (name === 'crm_create_link') {
    const parsed = createLinkRequestSchema.parse(args);
    const link = await runtime.repo.createLink(ctx, parsed);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_link_created', {
      relation_slug: parsed.relation_slug,
      source_record_id: parsed.source_record_id,
      target_record_id: parsed.target_record_id,
      role: parsed.role ?? null,
    });
    return { handled: true, result: { link } };
  }

  if (name === 'crm_score_dedupe') {
    const k = await initKernel();
    return {
      handled: true,
      result: k.scoreDedupe({
        a_name: String(args.a_name ?? ''),
        b_name: String(args.b_name ?? ''),
        a_domain: args.a_domain ? String(args.a_domain) : null,
        b_domain: args.b_domain ? String(args.b_domain) : null,
        a_email: args.a_email ? String(args.a_email) : null,
        b_email: args.b_email ? String(args.b_email) : null,
      }),
    };
  }

  if (name === 'crm_scan_duplicates') {
    const objectSlug = String(args.object ?? 'company');
    const minScoreBps = typeof args.min_score_bps === 'number' ? args.min_score_bps : 6500;
    const limit = typeof args.limit === 'number' ? args.limit : 25;
    const candidates = runtime.scanDuplicates
      ? await runtime.scanDuplicates(ctx, objectSlug, { minScoreBps, limit })
      : await runtime.repo.findDuplicateCandidates(ctx, objectSlug, { minScoreBps, limit });
    return { handled: true, result: { object_slug: objectSlug, candidates } };
  }

  if (name === 'crm_get_today_briefing') {
    return { handled: true, result: await runtime.repo.getTodayBriefing(ctx) };
  }

  if (name === 'crm_get_pipeline_board') {
    const sort =
      args.sort === 'amount_desc' || args.sort === 'updated_desc'
        ? (args.sort as 'amount_desc' | 'updated_desc')
        : undefined;
    const opts = {
      ...(typeof args.stage_limit === 'number' ? { stageLimit: args.stage_limit } : {}),
      ...(sort ? { sort } : {}),
      ...(typeof args.owner_id === 'string' && args.owner_id.trim() ? { ownerId: args.owner_id.trim() } : {}),
      ...(typeof args.q === 'string' && args.q.trim() ? { q: args.q.trim() } : {}),
      ...(typeof args.rotting_only === 'boolean' ? { rottingOnly: args.rotting_only } : {}),
    };
    return {
      handled: true,
      result: await runtime.repo.getPipelineBoard(
        ctx,
        args.pipeline_slug ? String(args.pipeline_slug) : undefined,
        Object.keys(opts).length > 0 ? opts : undefined,
      ),
    };
  }

  if (name === 'crm_compile_nl_filter') {
    const slug = String(args.object ?? 'deal');
    const meta = await runtime.repo.getMetadata(ctx.orgId);
    const obj = meta.objects.find((o) => o.slug === slug);
    const customFields = Array.isArray(obj?.fields)
      ? (obj.fields as Array<{ slug: string; label: string; field_type: string }>)
      : [];
    return {
      handled: true,
      result: parseNaturalLanguageFilter(slug, String(args.query ?? ''), { customFields }),
    };
  }

  if (name === 'crm_get_meeting_brief') {
    const objectSlug = String(args.object ?? 'deal');
    const recordId = String(args.id ?? '');
    if (runtime.assembleBrief) {
      return { handled: true, result: await runtime.assembleBrief(ctx, objectSlug, recordId) };
    }
    const ctx360 = await runtime.repo.getRecordContext(ctx, objectSlug, recordId);
    return {
      handled: true,
      result: {
        object: objectSlug,
        record: ctx360.record,
        openTasksCount: ctx360.tasks.filter((t) => t.status === 'open').length,
        recentActivitiesCount: ctx360.activities.length,
        related: ctx360.related,
      },
    };
  }

  if (name === 'crm_hybrid_search') {
    if (!runtime.hybridSearch) {
      throw new CrmDomainError(503, 'SEARCH_UNAVAILABLE', 'Hybrid search not attached to MCP runtime');
    }
    const parsed = hybridSearchRequestSchema.parse(args);
    return {
      handled: true,
      result: await runtime.hybridSearch(ctx, {
        query: parsed.query,
        objectSlugs: parsed.object_slugs,
        limit: parsed.limit,
      }),
    };
  }

  if (name === 'crm_list_saved_views') {
    const objectSlug =
      typeof args.object_slug === 'string' && args.object_slug.trim() ? args.object_slug.trim() : undefined;
    const views = runtime.listViews
      ? await runtime.listViews(ctx, objectSlug)
      : await runtime.repo.listViews(ctx, objectSlug);
    return { handled: true, result: { views } };
  }

  if (name === 'crm_manage_list_entry') {
    const listSlug = String(args.list_slug ?? '');
    const recordId = String(args.record_id ?? '');
    const action = String(args.action ?? 'upsert');
    if (action === 'remove') {
      return { handled: true, result: await runtime.repo.removeListEntry(ctx, listSlug, recordId) };
    }
    const entryValues = (args.entry_values && typeof args.entry_values === 'object'
      ? args.entry_values
      : {}) as Record<string, unknown>;
    const entry = await runtime.repo.upsertListEntry(ctx, listSlug, recordId, entryValues);
    return { handled: true, result: { entry } };
  }

  if (name === 'crm_create_quote') {
    const dealId = String(args.deal_id ?? '');
    const parsed = createQuoteRequestSchema.parse({
      title: args.title,
      currency: args.currency ?? 'USD',
      price_list_ref: args.price_list_ref,
      recipient_email: args.recipient_email,
      expires_at: args.expires_at,
      line_items: args.line_items,
      sync_to_deal: args.sync_to_deal,
    });
    const out = await runtime.repo.createQuote(ctx, dealId, parsed);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_quote_created', {
      quote_id: String(out.quote.id),
      deal_id: dealId,
      version_num: Number(out.quote.version_num),
      total_cents: Number(out.quote.total_cents),
      currency: String(out.quote.currency),
    });
    return { handled: true, result: out };
  }

  if (name === 'crm_price_quote_preview') {
    if (!runtime.priceQuotePreview) {
      throw new CrmDomainError(501, 'CPQ_NOT_CONFIGURED', 'CPQ quote pricing preview is not enabled on this server');
    }
    const parsed = priceQuotePreviewSchema.parse(args);
    const pricing = await runtime.priceQuotePreview(ctx, parsed);
    return { handled: true, result: { pricing } };
  }

  if (name === 'crm_mint_portal_link') {
    if (!runtime.phase2) {
      throw new CrmDomainError(503, 'PORTALS_UNAVAILABLE', 'Portal repository not attached to MCP runtime');
    }
    const action = typeof args.action === 'string' ? args.action : 'mint';
    if (action === 'list') {
      const rawKind = typeof args.kind === 'string' ? args.kind : undefined;
      const kind =
        rawKind === 'quote_room' || rawKind === 'lead_form' || rawKind === 'booking_link' ? rawKind : undefined;
      const portals = await runtime.phase2.listPortalTokens(ctx, kind);
      return { handled: true, result: { portals } };
    }
    if (action === 'revoke') {
      const portalId = String(args.portal_id ?? '').trim();
      if (!portalId) {
        throw new CrmDomainError(400, 'INVALID_INPUT', 'portal_id is required when action=revoke');
      }
      const portal = await runtime.phase2.revokePortalToken(ctx, portalId);
      return { handled: true, result: { revoked: true, portal } };
    }
    const { action: _action, portal_id: _pid, ...mintPayload } = args;
    const parsed = createPortalTokenRequestSchema.parse(mintPayload);
    const secret = runtime.portalSigningSecret ?? runtime.replySigningSecret;
    const minted = mintSignedPortalToken(ctx.orgId, secret);
    const expiresAt = new Date(Date.now() + parsed.expires_in_hours * 3_600_000).toISOString();
    const portal = await runtime.phase2.createPortalToken(ctx, {
      kind: parsed.kind,
      slug: parsed.slug,
      target_object_slug: parsed.target_object_slug,
      target_record_id: parsed.target_record_id,
      tokenSha256: minted.tokenSha256,
      expiresAt,
      config: parsed.config,
    });
    const prefix = parsed.kind === 'quote_room' ? '/q/' : parsed.kind === 'lead_form' ? '/apply/' : '/book/';
    const portalPath = `${prefix}${minted.rawToken}`;
    const portalBase = runtime.portalsBaseUrl?.replace(/\/+$/, '');
    const portalUrl = portalBase ? `${portalBase}${portalPath}` : undefined;
    return {
      handled: true,
      result: {
        token: minted.rawToken,
        portal_path: portalPath,
        ...(portalUrl ? { portal_url: portalUrl } : {}),
        ...(portalUrl && parsed.kind === 'lead_form' ? { embed_iframe_url: `${portalUrl}?embed=1` } : {}),
        portal,
      },
    };
  }

  if (name === 'crm_manage_documents') {
    const action = String(args.action ?? 'list');
    const objectSlug = String(args.object_slug ?? '');
    const recordId = String(args.record_id ?? '');
    if (action === 'list') {
      if (!runtime.listDealDocuments) {
        throw new CrmDomainError(501, 'DOCUMENTS_NOT_CONFIGURED', 'Document vault is not enabled on this server');
      }
      const documents = await runtime.listDealDocuments(ctx, objectSlug, recordId);
      return { handled: true, result: { documents } };
    }
    if (!runtime.createDealDocument) {
      throw new CrmDomainError(501, 'DOCUMENTS_NOT_CONFIGURED', 'Document vault is not enabled on this server');
    }
    const parsed = createDealDocumentSchema.parse({
      title: args.title,
      doc_kind: args.doc_kind,
      storage_ref: args.storage_ref,
      content_type: args.content_type,
      byte_size: args.byte_size,
      share_with_buyer_portal: args.share_with_buyer_portal,
    });
    const document = await runtime.createDealDocument(ctx, objectSlug, recordId, parsed);
    return { handled: true, result: { document } };
  }

  if (name === 'crm_manage_deal_room') {
    if (!runtime.manageDealRoom) {
      throw new CrmDomainError(501, 'DEAL_ROOM_NOT_CONFIGURED', 'Deal room 2.0 is not enabled on this server');
    }
    return { handled: true, result: await runtime.manageDealRoom(ctx, args) };
  }

  if (name === 'crm_get_forecast') {
    if (!runtime.getForecast) {
      throw new CrmDomainError(503, 'FORECAST_UNAVAILABLE', 'Forecast repository not attached to MCP runtime');
    }
    return {
      handled: true,
      result: await runtime.getForecast(ctx, {
        quarter: args.quarter ? String(args.quarter) : undefined,
        currency: args.currency ? String(args.currency) : undefined,
      }),
    };
  }

  if (name === 'crm_get_revenue_report') {
    if (!runtime.getRevenueReport) {
      throw new CrmDomainError(501, 'REVENUE_REPORT_NOT_CONFIGURED', 'Revenue report bundle is not enabled on this server');
    }
    const quarter = typeof args.quarter === 'string' && args.quarter.trim() ? args.quarter.trim() : undefined;
    const currency = typeof args.currency === 'string' && args.currency.trim() ? args.currency.trim() : undefined;
    return { handled: true, result: await runtime.getRevenueReport(ctx, { quarter, currency }) };
  }

  if (name === 'crm_run_custom_analytics') {
    if (!runtime.runCustomAnalytics) {
      throw new CrmDomainError(501, 'ANALYTICS_NOT_CONFIGURED', 'Custom analytics engine is not enabled on this server');
    }
    const parsed = customAnalyticsQuerySchema.parse(args);
    const result = await runtime.runCustomAnalytics(ctx, parsed);
    return { handled: true, result: { result } };
  }

  if (name === 'crm_get_estate_signals') {
    if (!runtime.getEstateSignals) {
      throw new CrmDomainError(501, 'ESTATE_SIGNALS_NOT_CONFIGURED', 'Estate signals are not enabled on this server');
    }
    return {
      handled: true,
      result: await runtime.getEstateSignals(ctx, String(args.object_slug ?? 'deal'), String(args.record_id ?? '')),
    };
  }

  if (name === 'crm_list_catalog_and_calendars') {
    if (!runtime.getCatalogAndCalendars) {
      throw new CrmDomainError(501, 'CATALOG_NOT_CONFIGURED', 'Catalog and calendars lookup is not enabled on this server');
    }
    return { handled: true, result: await runtime.getCatalogAndCalendars(ctx) };
  }

  if (name === 'crm_list_deal_memories') {
    if (!runtime.listMemories) {
      throw new CrmDomainError(503, 'MEMORY_UNAVAILABLE', 'Institutional memory repository not attached to MCP runtime');
    }
    const memories = await runtime.listMemories(ctx, {
      objectSlug: args.object_slug ? String(args.object_slug) : undefined,
      recordId: args.record_id ? String(args.record_id) : undefined,
      category: args.category ? String(args.category) : undefined,
    });
    if (Array.isArray(memories)) {
      return { handled: true, result: { memories, count: memories.length } };
    }
    if (memories && typeof memories === 'object' && Array.isArray((memories as { memories?: unknown }).memories)) {
      const rows = (memories as { memories: unknown[] }).memories;
      return {
        handled: true,
        result: { ...(memories as Record<string, unknown>), memories: rows, count: rows.length },
      };
    }
    return { handled: true, result: memories };
  }

  if (name === 'crm_add_deal_memory') {
    if (!runtime.addMemory) {
      throw new CrmDomainError(503, 'MEMORY_UNAVAILABLE', 'Institutional memory repository not attached to MCP runtime');
    }
    const parsed = createAccountMemorySchema.parse(args);
    const memory = await runtime.addMemory(ctx, parsed);
    await emitMcpEvent(runtime, ctx.orgId, 'crm_memory_recorded', {
      object_slug: parsed.object_slug,
      record_id: parsed.record_id,
      category: parsed.category,
    });
    return { handled: true, result: { memory } };
  }

  if (name === 'crm_enrich_record') {
    if (!runtime.enrichRecord) {
      throw new CrmDomainError(503, 'ENRICHMENT_UNAVAILABLE', 'Enrichment worker not attached to MCP runtime');
    }
    const objectSlug = String(args.object_slug ?? 'company');
    const recordId = String(args.record_id ?? '');
    const parsed = enrichRecordRequestSchema.parse({
      domain: args.domain,
      email: args.email,
      apply_fields: args.apply_fields,
      overwrite: args.overwrite,
    });
    return { handled: true, result: await runtime.enrichRecord(ctx, objectSlug, recordId, parsed) };
  }

  if (name === 'crm_list_playbooks') {
    if (!runtime.listPlaybooks) {
      throw new CrmDomainError(501, 'PLAYBOOKS_NOT_CONFIGURED', 'Playbooks listing is not enabled on this server');
    }
    const limit = args.limit ? Math.min(Math.max(Number(args.limit), 1), 100) : 25;
    return { handled: true, result: await runtime.listPlaybooks(ctx, limit) };
  }

  if (name === 'crm_list_playbook_rules') {
    if (!runtime.listPlaybookRulesAndWidgets) {
      throw new CrmDomainError(501, 'RULES_NOT_CONFIGURED', 'Playbook rules are not enabled on this server');
    }
    return { handled: true, result: await runtime.listPlaybookRulesAndWidgets(ctx) };
  }

  if (name === 'crm_run_deal_desk_autopilot') {
    if (!runtime.runDealDeskAutopilot) {
      throw new CrmDomainError(501, 'AUTOPILOT_NOT_CONFIGURED', 'Deal desk autopilot is not enabled on this server');
    }
    return { handled: true, result: await runtime.runDealDeskAutopilot(ctx, args) };
  }

  if (name === 'crm_ingest_provider_transcript') {
    if (!runtime.ingestProviderTranscript) {
      throw new CrmDomainError(501, 'TRANSCRIPTS_NOT_CONFIGURED', 'Provider transcript ingestion is not enabled on this server');
    }
    return { handled: true, result: await runtime.ingestProviderTranscript(ctx, args) };
  }

  if (name === 'crm_get_transcript_webhook_config') {
    if (!runtime.getTranscriptWebhookConfig) {
      throw new CrmDomainError(501, 'TRANSCRIPTS_NOT_CONFIGURED', 'Transcript webhook configuration is not enabled on this server');
    }
    return { handled: true, result: await runtime.getTranscriptWebhookConfig(ctx) };
  }

  return { handled: false };
}
