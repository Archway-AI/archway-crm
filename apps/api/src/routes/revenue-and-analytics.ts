import {
  applyReadFieldMask,
  assertObjectAccess,
  createAttributionTouchSchema,
  estateCommerceOrderSyncSchema,
  estateHelpdeskTicketSchema,
  estateSubscriptionRenewalSchema,
  filterAndMaskPipelineBoard,
  filterAndMaskRevenueReport,
  getObjectRule,
  pipelineWaterfallRequestSchema,
  RbacDeniedError,
  slugSchema,
  updateQuotasRequestSchema,
  upsertRepQuotaSchema,
} from '@archwayai/crm-contracts';
import {
  type ActorContext,
  CrmDomainError,
  currentFiscalQuarter,
  DEFAULT_SNAPSHOT_EXPORT_LIMIT,
  MAX_SNAPSHOT_EXPORT_LIMIT,
} from '@archwayai/crm-db';
import { computePipelineWaterfall } from '@archwayai/crm-semantic-layer';
import type { ApiApp, CrmAppContext } from '../app-context.js';
import { buildExecutivePipelineDigest } from '../executive-digest.js';
import { computeBuyingCommitteeThreadingGaps, synthesizeGtmDreamingProposal } from '../gtm-dreaming.js';
import { computeOriginBucketAnalytics } from '../gtm-router.js';
import { buildRenewalCheckinProposal } from '../renewal-radar.js';
import { computeClosedLostRevivalRadar } from '../revival-and-evidence.js';
import { loadOrgRenewalRadar, parsePipelineSort } from '../services/workspace-helpers.js';

export function registerRevenueAndAnalyticsRoutes(app: ApiApp, appCtx: CrmAppContext): void {
  const {
    buildDealRbacScope,
    cfg,
    estateEvals,
    events,
    phase2,
    phase4,
    resolveActorPolicy,
    revenue,
    v17,
    v23,
    wave6,
  } = appCtx;

  const snapshotReportPolicy = async (actor: ActorContext) => {
    const policy = await v17.getEffectivePolicyForActor(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', 'Role policy restricts access to org-wide pipeline snapshots');
    }
    return policy;
  };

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
    const renewalsRaw = await loadOrgRenewalRadar(appCtx, actor);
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
      loadOrgRenewalRadar(appCtx, actor),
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

  app.post('/v1/analytics/snapshots', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot capture snapshots');
    const body = (await c.req.json().catch(() => ({}))) as { snapshot_date?: string };
    const out = await phase4.capturePipelineSnapshot(actor, body.snapshot_date);
    return c.json({ ok: true, ...out }, 201);
  });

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

  app.get('/v1/estate/signals', async (c) => {
    const actor = c.get('actor');
    const objectSlug = c.req.query('object_slug') ?? 'deal';
    const recordId = c.req.query('record_id') ?? '';
    if (!recordId) throw new CrmDomainError(422, 'INVALID_REQUEST', 'record_id query parameter is required');
    const summary = await estateEvals.getEstateSignalsForRecord(actor, objectSlug, recordId);
    return c.json({ ok: true, ...summary });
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

    const [revRaw, boardRaw, forecastRaw, attrRaw, funnelRaw, renewals, originSource, threadingRows, existingDreamFile, fxRates] = await Promise.all([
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
      loadOrgRenewalRadar(appCtx, actor, { quarter, targetCurrency: currency }).catch(() => null),
      phase2.getGtmOriginBucketSourceData(actor).catch(() => null),
      phase2.getDealThreadingSourceData(actor).catch(() => null),
      v23.readFilesystemFile(actor, 'knowledge/workspace/gtm-learnings.md').catch(() => null),
      revenue.listFxRates(actor).catch(() => []),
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
    const threadingGaps = threadingRows
      ? computeBuyingCommitteeThreadingGaps(threadingRows, {
          targetCurrency: currency,
          fxRates: fxRates as Array<{ from_currency: string; to_currency: string; rate_micros: number }>,
        })
      : null;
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
    const [revRaw, boardRaw, forecastRaw, attrRaw, funnelRaw, renewals, originSource, threadingRows, widgets, metadata, fxRates] = await Promise.all([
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
      canViewOrgAnalytics ? loadOrgRenewalRadar(appCtx, actor, { quarter, targetCurrency: currency }).catch(() => null) : Promise.resolve(null),
      canViewOrgAnalytics ? phase2.getGtmOriginBucketSourceData(actor).catch(() => null) : Promise.resolve(null),
      canViewOrgAnalytics ? phase2.getDealThreadingSourceData(actor).catch(() => null) : Promise.resolve(null),
      v17.listReportWidgets(actor).catch(() => []),
      cfg.repo.getMetadata(actor.orgId).catch(() => null),
      canViewOrgAnalytics ? revenue.listFxRates(actor).catch(() => []) : Promise.resolve([]),
    ]);
    const originBuckets = originSource ? computeOriginBucketAnalytics(originSource) : null;
    const revivalRadar = originSource ? computeClosedLostRevivalRadar(originSource) : null;
    const threadingGaps = threadingRows
      ? computeBuyingCommitteeThreadingGaps(threadingRows, {
          targetCurrency: currency,
          fxRates: fxRates as Array<{ from_currency: string; to_currency: string; rate_micros: number }>,
        })
      : null;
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
}
