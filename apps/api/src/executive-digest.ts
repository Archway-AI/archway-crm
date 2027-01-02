import { formatCanonicalMoney } from '@archwayai/crm-contracts';
import { percent, rateBps, roundedPercent } from './report-rates.js';
import {
  formatThreadingRiskAmount,
  type GtmDreamingProposal,
  type ThreadingGapsReport,
} from './gtm-dreaming.js';
import type { OriginBucketAnalyticsReport } from './gtm-router.js';
import {
  renewalSourceStatus,
  type RenewalDataSource,
  type RenewalRadarSummary,
  type RenewalSourceStatus,
} from './renewal-radar.js';
import type { RevivalRadarSummary } from './revival-and-evidence.js';

export interface ExecutiveDigestDealRisk {
  id: string;
  title: string;
  company_name: string | null;
  stage_name: string;
  amount_cents: number;
  currency?: string | null;
  days_in_stage: number;
  reason: string;
}

export interface ExecutiveDigestOutput extends RenewalSourceStatus {
  quarter: string;
  currency: string | null;
  data_source: RenewalDataSource;
  generated_at: string;
  headline: string;
  kpis: {
    open_pipeline_cents: number | null;
    weighted_pipeline_cents: number | null;
    closed_won_cents: number | null;
    closed_won_currency: string | null;
    lifetime_closed_won_cents: number | null;
    commit_cents: number;
    win_rate_bps: number | null;
    quote_acceptance_bps: number | null;
    qualified_web_leads: number;
    grade_a_leads: number;
    hot_intent_signals: number;
    bookings_confirmed: number;
    active_arr_cents: number | null;
    active_arr_currency: string | null;
    net_new_arr_cents: number | null;
    ndr_bps: number | null;
    grr_bps: number | null;
    data_source: RenewalDataSource;
    implied_mrr_cents: number | null;
    implied_mrr_currency: string | null;
    upcoming_renewals_90d: number;
    renewals_incomplete: boolean;
    at_risk_renewal_arr_cents: number | null;
    at_risk_renewal_arr_currency: string | null;
  };
  self_reported_sources: Array<{
    bucket: string;
    count: number;
    tier_1_count: number;
  }>;
  at_risk_deals: ExecutiveDigestDealRisk[];
  top_channels: Array<{
    channel: string;
    deal_count: number;
    closed_won_credit_cents: number;
    open_pipeline_credit_cents: number;
  }>;
  recent_intent_highlights: Array<{
    summary: string;
    source: string;
    score: number | null;
    grade: string | null;
  }>;
  gtm_command_center: {
    high_lane_share_pct: number | null;
    top_origin_bucket: string | null;
    revivable_pipeline_currency: string | null;
    missing_fx_pairs: string[];
    revivable_pipeline_cents: number | null;
    ready_revivals: number | null;
    single_threaded_deals: number;
    threading_at_risk_cents: number | null;
    threading_at_risk_currency: string | null;
    threading_at_risk_by_currency: Record<string, number>;
    dreaming_has_drift: boolean;
  };
  recommended_actions: string[];
  markdown: string;
  slack_summary: string;
}

function revenueCents(measure: unknown, forecast: unknown): number | null {
  return measure === null ? null : Number(measure ?? forecast ?? 0);
}

function formatAmount(
  cents: number | null,
  currency: string | null,
  opts: { includeCode?: boolean } = {},
): string {
  if (cents === null || !Number.isFinite(cents)) return 'Unavailable';
  if (!currency) return (cents / 100).toLocaleString('en-US') + ' · Currency unavailable';
  return formatCanonicalMoney(cents, currency, {
    trimTrailingZeroDecimals: true,
    ...(opts.includeCode ? { includeCode: true } : {}),
  });
}

export function buildExecutivePipelineDigest(input: {
  quarter: string;
  currency?: string;
  measures?: Record<string, unknown> | null;
  board?: Record<string, unknown> | null;
  forecast?: Record<string, unknown> | null;
  attribution?: Record<string, unknown> | null;
  funnel?: Record<string, unknown> | null;
  renewals?: RenewalRadarSummary | null;
  originBuckets?: OriginBucketAnalyticsReport | null;
  revivalRadar?: RevivalRadarSummary | null;
  threadingGaps?: ThreadingGapsReport | null;
  dreamingProposal?: GtmDreamingProposal | null;
  nowIso?: string;
}): ExecutiveDigestOutput {
  const explicitCurrency =
    input.currency && /^[A-Z]{3}$/.test(input.currency.trim().toUpperCase())
      ? input.currency.trim().toUpperCase()
      : null;
  const forecastCurrency =
    typeof input.forecast?.currency === 'string' && /^[A-Z]{3}$/.test(input.forecast.currency.trim().toUpperCase())
      ? input.forecast.currency.trim().toUpperCase()
      : null;
  const forecastMissingFx = Array.isArray(input.forecast?.missing_fx_pairs)
    ? (input.forecast!.missing_fx_pairs as unknown[]).map(String).filter(Boolean)
    : [];
  const m = input.measures ?? {};
  const measureClosedWonCurrency =
    typeof m.closed_won_currency === 'string' && /^[A-Z]{3}$/.test(m.closed_won_currency.trim().toUpperCase())
      ? m.closed_won_currency.trim().toUpperCase()
      : null;
  const measureOpenPipelineCurrency =
    typeof m.open_pipeline_currency === 'string' && /^[A-Z]{3}$/.test(m.open_pipeline_currency.trim().toUpperCase())
      ? m.open_pipeline_currency.trim().toUpperCase()
      : null;
  const measureCurrencies = new Set([measureClosedWonCurrency, measureOpenPipelineCurrency].filter((c): c is string => c !== null));
  const singleMeasureCurrency = measureCurrencies.size === 1 ? [...measureCurrencies][0]! : null;
  const currency = explicitCurrency ?? (forecastMissingFx.length === 0 ? forecastCurrency : singleMeasureCurrency);
  const generatedAt = input.nowIso ?? new Date().toISOString();
  const fcTotals = ((input.forecast?.totals ?? {}) as Record<string, unknown>) ?? {};
  const f = input.funnel ?? {};

  const openPipelineCents = revenueCents(m.open_pipeline_cents, fcTotals.pipeline_cents);
  const weightedPipelineCents = revenueCents(m.weighted_pipeline_cents, fcTotals.weighted_pipeline_cents);
  const hasForecastClosedWon =
    input.forecast != null &&
    fcTotals.closed_won_cents !== undefined &&
    fcTotals.closed_won_cents !== null &&
    Number.isFinite(Number(fcTotals.closed_won_cents));
  const forecastHasQuarterScope =
    hasForecastClosedWon &&
    (typeof input.forecast?.fiscal_quarter === 'string' || typeof input.forecast?.currency === 'string');
  const hasMatchingMeasureClosedWon =
    typeof m.closed_won_revenue_cents === 'number' &&
    Number.isFinite(m.closed_won_revenue_cents) &&
    currency !== null &&
    measureClosedWonCurrency === currency;
  const closedWonCents: number | null =
    forecastMissingFx.length > 0
      ? hasMatchingMeasureClosedWon
        ? (m.closed_won_revenue_cents as number)
        : null
      : m.closed_won_revenue_cents === null && !forecastHasQuarterScope
        ? null
        : hasForecastClosedWon
          ? Number(fcTotals.closed_won_cents)
          : revenueCents(m.closed_won_revenue_cents, fcTotals.closed_won_cents);
  const closedWonCurrency = closedWonCents === null ? null : currency;
  const lifetimeClosedWonCents: number | null =
    typeof m.lifetime_closed_won_revenue_cents === 'number' && Number.isFinite(m.lifetime_closed_won_revenue_cents)
      ? m.lifetime_closed_won_revenue_cents
      : typeof m.closed_won_revenue_cents === 'number' && Number.isFinite(m.closed_won_revenue_cents)
        ? m.closed_won_revenue_cents
        : null;
  const commitCents = Number(fcTotals.commit_cents ?? 0);
  const winRateBps = rateBps(m.win_rate_bps);
  const quoteAcceptanceBps = rateBps(m.quote_acceptance_rate_bps);
  const qualifiedWebLeads = Number(f.qualified_web_leads ?? 0);
  const gradeALeads = Number(f.grade_a_leads ?? 0);
  const hotIntentSignals = Number(f.hot_intent_signals ?? 0);
  const bookingsConfirmed = Number(f.bookings_confirmed ?? m.bookings_confirmed ?? 0);
  const activeArrCents = input.renewals?.active_arr_cents ?? null;
  const activeArrCurrency = input.renewals?.active_arr_currency ?? null;
  const netNewArrCents = input.renewals?.net_new_arr_cents ?? null;
  const ndrBps = input.renewals?.net_dollar_retention_bps ?? null;
  const grrBps = input.renewals?.grr_bps ?? null;
  const dataSource: RenewalDataSource = input.renewals?.data_source ?? 'legacy_deal_fallback';
  const impliedMrrCents = input.renewals?.implied_mrr_cents ?? null;
  const impliedMrrCurrency = input.renewals?.implied_mrr_currency ?? null;
  const renewalStatus = renewalSourceStatus(input.renewals);
  const upcomingRenewals90d = input.renewals?.counts.total_upcoming ?? 0;
  const atRiskRenewalArrCents = input.renewals?.at_risk_renewal_arr_cents ?? null;
  const atRiskRenewalArrCurrency = input.renewals?.at_risk_renewal_arr_currency ?? null;
  const renewalNoun = upcomingRenewals90d === 1 ? 'renewal' : 'renewals';
  const renewalRisk = `${formatAmount(atRiskRenewalArrCents, atRiskRenewalArrCurrency)} at risk`;
  const renewalSummary = renewalStatus.incomplete_reason ?? `${upcomingRenewals90d} upcoming ${renewalNoun} (${renewalRisk})`;
  const selfReportedSources = Array.isArray(f.self_reported_sources)
    ? (f.self_reported_sources as Array<Record<string, unknown>>).slice(0, 5).map((s) => ({
        bucket: String(s.bucket ?? 'Other'),
        count: Number(s.count ?? 0),
        tier_1_count: Number(s.tier_1_count ?? 0),
      }))
    : [];

  // Extract open deals from board columns or stages to identify top coaching risks
  const atRiskDeals: ExecutiveDigestDealRisk[] = [];
  const rawColumns = Array.isArray(input.board?.columns)
    ? (input.board!.columns as Array<Record<string, unknown>>)
    : Array.isArray(input.board?.stages)
      ? (input.board!.stages as Array<Record<string, unknown>>)
      : [];

  for (const col of rawColumns) {
    const stageObj = (col.stage ?? col) as Record<string, unknown>;
    const stageSlug = String(stageObj.slug ?? '');
    const stageName = String(stageObj.name ?? stageSlug);
    const stageCategory = String(stageObj.stage_category ?? '');
    if (stageSlug === 'closed_won' || stageSlug === 'closed_lost' || stageCategory === 'won' || stageCategory === 'lost') {
      continue;
    }
    const deals = Array.isArray(col.deals) ? (col.deals as Array<Record<string, unknown>>) : [];
    for (const d of deals) {
      const days = Number(d.days_in_stage ?? 0);
      const linked = Number(d.linked_count ?? 0);
      const amount = Number(d.amount_cents ?? 0);
      const isRotting = Boolean(d.is_rotting);
      const missingClose = !d.close_date;
      const reasons: string[] = [];
      if (isRotting) reasons.push(`rotting (${days}d in stage)`);
      if (linked <= 1) reasons.push(linked === 0 ? 'no contacts linked' : 'single-threaded');
      if (missingClose) reasons.push('missing close date');
      if (reasons.length > 0) {
        const dealCur =
          typeof d.currency === 'string' && /^[A-Z]{3}$/.test(d.currency.trim().toUpperCase())
            ? d.currency.trim().toUpperCase()
            : null;
        atRiskDeals.push({
          id: String(d.id ?? ''),
          title: String(d.title ?? 'Untitled deal'),
          company_name: d.company_name ? String(d.company_name) : null,
          stage_name: stageName,
          amount_cents: amount,
          currency: dealCur,
          days_in_stage: days,
          reason: reasons.join(', '),
        });
      }
    }
  }
  const atRiskCurrencies = new Set(atRiskDeals.map((d) => d.currency ?? currency ?? 'USD'));
  atRiskDeals.sort((a, b) => {
    if (atRiskCurrencies.size > 1) {
      if (a.days_in_stage !== b.days_in_stage) return b.days_in_stage - a.days_in_stage;
      const aCur = a.currency ?? '';
      const bCur = b.currency ?? '';
      if (aCur !== bCur) return aCur.localeCompare(bCur);
    }
    return b.amount_cents - a.amount_cents || b.days_in_stage - a.days_in_stage;
  });
  const topRisks = atRiskDeals.slice(0, 5);

  const byChannel = Array.isArray(input.attribution?.by_channel)
    ? (input.attribution!.by_channel as Array<Record<string, unknown>>)
    : [];
  const topChannels = byChannel
    .map((c) => ({
      channel: String(c.channel ?? 'direct'),
      deal_count: Number(c.deal_count ?? 0),
      closed_won_credit_cents: Number(c.closed_won_credit_cents ?? 0),
      open_pipeline_credit_cents: Number(c.open_pipeline_credit_cents ?? 0),
    }))
    .sort(
      (a, b) =>
        b.closed_won_credit_cents + b.open_pipeline_credit_cents - (a.closed_won_credit_cents + a.open_pipeline_credit_cents),
    )
    .slice(0, 3);

  const rawSignals = Array.isArray(f.recent_signals) ? (f.recent_signals as Array<Record<string, unknown>>) : [];
  const recentIntentHighlights = rawSignals.slice(0, 3).map((s) => ({
    summary: String(s.summary ?? ''),
    source: String(s.source ?? 'web_form'),
    score: typeof s.score === 'number' ? s.score : null,
    grade: typeof s.grade === 'string' ? s.grade : null,
  }));

  const highLaneSharePct = input.originBuckets?.motion_lanes.high_share_pct ?? null;
  const originMissingPairs = input.originBuckets?.missing_fx_pairs ?? [];
  const threadingMissingPairs = input.threadingGaps?.missing_fx_pairs ?? [];
  const missingPairs = Array.from(new Set([...originMissingPairs, ...threadingMissingPairs])).sort();
  const topOriginRow = originMissingPairs.length ? null :
    input.originBuckets?.buckets.find((b) => b.won_deals_count > 0) ??
    input.originBuckets?.buckets.find((b) => b.leads_count > 0) ??
    null;
  const revivalCurrency = input.revivalRadar?.currency ?? null;
  const revivablePipelineCents = input.revivalRadar?.total_revivable_pipeline_cents ?? null;
  const readyRevivals = input.revivalRadar?.counts.ready_now ?? null;
  const singleThreadedDeals = input.threadingGaps?.single_threaded_count ?? 0;
  const threadingAtRiskCents: number | null = input.threadingGaps
    ? input.threadingGaps.at_risk_pipeline_cents
    : 0;
  const threadingAtRiskCurrency: string | null = input.threadingGaps
    ? input.threadingGaps.currency ?? (threadingAtRiskCents !== null ? currency : null)
    : currency;
  const threadingAtRiskByCurrency: Record<string, number> = input.threadingGaps?.totals_by_currency ?? {};
  const threadingRiskDisplay = input.threadingGaps
    ? Object.keys(threadingAtRiskByCurrency).length > 0 || input.threadingGaps.currency !== undefined
      ? formatThreadingRiskAmount({
          at_risk_pipeline_cents: threadingAtRiskCents,
          currency: threadingAtRiskCurrency,
          totals_by_currency: threadingAtRiskByCurrency,
          missing_fx_pairs: threadingMissingPairs,
        })
      : formatAmount(threadingAtRiskCents, threadingAtRiskCurrency)
    : formatAmount(0, currency);
  const dreamingHasDrift = Boolean(input.dreamingProposal?.changed);

  const recommendedActions: string[] = [];
  if (topRisks.length > 0) {
    const leadRisk = topRisks[0]!;
    recommendedActions.push(
      `Unblock "${leadRisk.title}" (${formatAmount(leadRisk.amount_cents, leadRisk.currency ?? currency)}, ${leadRisk.reason}) with a direct Mutual Action Plan check-in.`,
    );
  }
  if (singleThreadedDeals > 0) {
    recommendedActions.push(
      `Multi-thread ${singleThreadedDeals} high-value single-threaded ${singleThreadedDeals === 1 ? 'deal' : 'deals'} (${threadingRiskDisplay} at risk) by queuing executive intros on /today.`,
    );
  }
  if (readyRevivals !== null && readyRevivals > 0) {
    recommendedActions.push(
      `Re-engage ${readyRevivals} closed-lost ${readyRevivals === 1 ? 'account' : 'accounts'} whose revival window opened (${formatAmount(revivablePipelineCents, revivalCurrency)} revivable pipeline).`,
    );
  }
  if (dreamingHasDrift) {
    recommendedActions.push(
      `Review and approve +${input.dreamingProposal?.lines_added ?? 0} synthesized GTM Knowledge Dreaming lines for knowledge/workspace/gtm-learnings.md.`,
    );
  }
  if (hotIntentSignals > 0 || gradeALeads > 0) {
    recommendedActions.push(
      `Approve pending /today outreach drafts for ${gradeALeads} Grade A web ${gradeALeads === 1 ? 'lead' : 'leads'} and ${hotIntentSignals} hot archway.js intent ${hotIntentSignals === 1 ? 'signal' : 'signals'}.`,
    );
  }
  if (upcomingRenewals90d > 0) {
    const scope = renewalStatus.source_incomplete ? 'in the partial sample' : `(${renewalRisk})`;
    recommendedActions.push(
      `Review ${upcomingRenewals90d} upcoming 90-day ${renewalNoun} ${scope} and approve renewal check-in drafts on /today.`,
    );
  }
  if (topChannels.length > 0) {
    const best = topChannels[0]!;
    recommendedActions.push(
      `Double down on top-performing channel "${best.channel}" (${best.deal_count} deals, ${formatAmount(best.closed_won_credit_cents + best.open_pipeline_credit_cents, currency)} influenced).`,
    );
  }
  if (recommendedActions.length === 0) {
    recommendedActions.push('Keep pipeline stages current, review open /today decisions, and publish a web lead form to accelerate inbound.');
  }

  const headline = `${input.quarter} GTM Review: ${formatAmount(closedWonCents, closedWonCurrency, { includeCode: true })} Closed Won · ${formatAmount(weightedPipelineCents, currency)} Weighted Pipeline · ${winRateBps == null ? 'Unavailable' : (winRateBps / 100).toFixed(1) + '%'} Win Rate`;

  const lines: string[] = [
    `# Executive GTM Pipeline Digest (${input.quarter})`,
    '',
    `**${headline}**`,
    '',
    '## Pipeline & Revenue KPIs',
    `- **Closed Won (${input.quarter}):** ${formatAmount(closedWonCents, closedWonCurrency, { includeCode: true })} (${winRateBps == null ? 'Unavailable' : (winRateBps / 100).toFixed(1) + '%'} win rate)`,
    `- **Open / Weighted Pipeline:** ${formatAmount(openPipelineCents, currency)} open · ${formatAmount(weightedPipelineCents, currency)} weighted · ${formatAmount(commitCents, currency)} commit`,
    `- **Quote Acceptance:** ${quoteAcceptanceBps == null ? 'Unavailable' : (quoteAcceptanceBps / 100).toFixed(1) + '%'}`,
    `- **Recurring Revenue & Renewals:** ${formatAmount(activeArrCents, activeArrCurrency)} ARR (${formatAmount(impliedMrrCents, impliedMrrCurrency)}/mo MRR)${dataSource === 'canonical_subscriptions' ? ` · Net New ARR ${formatAmount(netNewArrCents, activeArrCurrency)} · NDR ${ndrBps == null ? 'Unavailable' : (ndrBps / 100).toFixed(1) + '%'} · GRR ${grrBps == null ? 'Unavailable' : (grrBps / 100).toFixed(1) + '%'}` : ''} · ${renewalSummary}`,
    `- **Website & Intent Funnel:** ${qualifiedWebLeads} qualified leads (${gradeALeads} Grade A) · ${hotIntentSignals} hot archway.js signals · ${bookingsConfirmed} meetings booked`,
    ...(selfReportedSources.length > 0
      ? [
          `- **Self-Reported Attribution (Dark Social / AI Search):** ${selfReportedSources.map((s) => `${s.bucket} (${s.count})`).join(', ')}`,
        ]
      : []),
    '',
    '## GTM Command Center (Origin Buckets, Revivals & Multi-Threading)',
    `- **Top Origin Bucket:** ${topOriginRow ? `${topOriginRow.label} (${formatAmount(topOriginRow.revenue_per_lead_cents, input.originBuckets?.currency ?? null)}/lead · ${percent(roundedPercent(topOriginRow.win_rate_bps))} win rate)` : originMissingPairs.length ? `Missing exchange rates for ${originMissingPairs.join(', ')}` : 'Awaiting routed leads'} · HIGH lane share ${percent(highLaneSharePct)}`,
    readyRevivals === null
      ? '- **Closed-Lost Revival Radar:** Unavailable'
      : `- **Closed-Lost Revival Radar:** ${readyRevivals} ready now · ${formatAmount(revivablePipelineCents, revivalCurrency)} total revivable pipeline`,
    `- **Buying Committee Multi-Threading:** ${singleThreadedDeals} single-threaded high-value deals (${threadingRiskDisplay} at risk)`,
    `- **Knowledge Dreaming Status:** ${dreamingHasDrift ? `Unsynced learnings ready (+${input.dreamingProposal?.lines_added ?? 0} lines for gtm-learnings.md)` : 'Knowledge file aligned with live telemetry'}`,
    '',
    '## Deals Requiring Executive Coaching',
  ];
  if (topRisks.length === 0) {
    lines.push('- All open pipeline deals are inside SLA with clean close hygiene.');
  } else {
    for (const r of topRisks) {
      lines.push(`- **${r.title}** (${formatAmount(r.amount_cents, r.currency ?? currency)} · ${r.stage_name}) — ${r.reason}`);
    }
  }
  lines.push('', '## Priority Actions This Week');
  for (const act of recommendedActions) {
    lines.push(`- ${act}`);
  }

  const revivalSummary = readyRevivals === null ? 'Revival data unavailable' : `${readyRevivals} revivals ready`;
  const renewalWarning = renewalStatus.incomplete_reason ? ` ${renewalStatus.incomplete_reason}` : '';
  const slackSummary = `${headline} | ${singleThreadedDeals} single-threaded · ${revivalSummary} · ${gradeALeads} Grade A leads.${renewalWarning} Top priority: ${recommendedActions[0]}`;

  return {
    quarter: input.quarter,
    currency,
    data_source: dataSource,
    generated_at: generatedAt,
    ...renewalStatus,
    headline,
    kpis: {
      open_pipeline_cents: openPipelineCents,
      weighted_pipeline_cents: weightedPipelineCents,
      closed_won_cents: closedWonCents,
      closed_won_currency: closedWonCurrency,
      lifetime_closed_won_cents: lifetimeClosedWonCents,
      commit_cents: commitCents,
      win_rate_bps: winRateBps,
      quote_acceptance_bps: quoteAcceptanceBps,
      qualified_web_leads: qualifiedWebLeads,
      grade_a_leads: gradeALeads,
      hot_intent_signals: hotIntentSignals,
      bookings_confirmed: bookingsConfirmed,
      active_arr_cents: activeArrCents,
      active_arr_currency: activeArrCurrency,
      net_new_arr_cents: netNewArrCents,
      ndr_bps: ndrBps,
      grr_bps: grrBps,
      data_source: dataSource,
      implied_mrr_cents: impliedMrrCents,
      implied_mrr_currency: impliedMrrCurrency,
      upcoming_renewals_90d: upcomingRenewals90d,
      renewals_incomplete: renewalStatus.source_incomplete,
      at_risk_renewal_arr_cents: atRiskRenewalArrCents,
      at_risk_renewal_arr_currency: atRiskRenewalArrCurrency,
    },
    self_reported_sources: selfReportedSources,
    at_risk_deals: topRisks,
    top_channels: topChannels,
    recent_intent_highlights: recentIntentHighlights,
    gtm_command_center: {
      high_lane_share_pct: highLaneSharePct,
      top_origin_bucket: topOriginRow?.label ?? null,
      revivable_pipeline_cents: revivablePipelineCents,
      revivable_pipeline_currency: revivalCurrency,
      missing_fx_pairs: missingPairs,
      ready_revivals: readyRevivals,
      single_threaded_deals: singleThreadedDeals,
      threading_at_risk_cents: threadingAtRiskCents,
      threading_at_risk_currency: threadingAtRiskCurrency,
      threading_at_risk_by_currency: threadingAtRiskByCurrency,
      dreaming_has_drift: dreamingHasDrift,
    },
    recommended_actions: recommendedActions,
    markdown: lines.join('\n'),
    slack_summary: slackSummary,
  };
}
