import {
  applyReadFieldMask,
  filterAndMaskRecordContext,
  filterAndMaskTodayBriefing,
  getObjectRule,
  matchesRowScope,
} from '@archwayai/crm-contracts';
import {
  type ActorContext,
  computePipelineSummaryFromDeals,
  CrmDomainError,
  extractUserPreferenceCandidates,
} from '@archwayai/crm-db';
import { askRevenueAgent, type AskRevenueContextSnapshot, listCadenceRuns } from '@archwayai/crm-workers';
import type { CrmAppContext } from '../app-context.js';

export async function buildAskSnapshotForActor(
  appCtx: CrmAppContext,
  ctx: ActorContext,
  input: { question: string; route_context?: string; record_object_slug?: string; record_id?: string },
): Promise<AskRevenueContextSnapshot> {
  const { buildDealRbacScope, cfg, resolveActorPolicy, revenue, workerDeps } = appCtx;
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
      appCtx.mcpRuntime.listInboxThreads(ctx, { limit: 30 }).catch(() => []),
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
}

export async function runGroundedAskForActor(
  appCtx: CrmAppContext,
  ctx: ActorContext,
  input: { question: string; route_context?: string; record_object_slug?: string; record_id?: string },
) {
  const { cfg, kbBridge, v22, v23 } = appCtx;
  const question = input.question.trim();
  if (!question) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'question is required');
  }
  const prefCandidates = extractUserPreferenceCandidates(question);

  const [snapshot, kbPacket, userMemories] = await Promise.all([
    buildAskSnapshotForActor(appCtx, ctx, input),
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
}
