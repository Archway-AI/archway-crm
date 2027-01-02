'use client';

import { mixedCurrencies, renewalWindowAmount, snapshotNotice, windowAmount, windowTotal } from '@/lib/report-totals';
import { CreateRecordDialog } from './CreateRecordDialog';
import { Notice } from './Notice';
import { Initials } from './Initials';
import { Checkbox, Disclosure } from '@archwayai/ui/ui';
import { PageActions } from '@archwayai/ui/frame';
import { Button, DataTable, Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle, SidePanel, MetricStrip, Tabs, TabsList, TabsTrigger } from '@archwayai/ui/ui';
import { useDraftTabGuard } from '@/lib/draft-navigation';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Copy, Radar } from 'lucide-react';
import { CrmSelect, type CrmSelectOption } from '@/components/CrmSelect';
import { pipelineAmounts, targetShare, formatCurrencyCents, formatHumanLabel, formatRelativeTime, formatShortDate, quarterLabel, recordOwnerLabel, stageAge } from '@/lib/format';
import { ensureQuarterInOptions, getCurrentQuarter, getSurroundingQuarters } from '@/lib/quarters';
import { dispatchRevenueAgentAsk } from '@/lib/revenue-agent-events';
import { CustomWidgetsSection } from './CustomWidgetsSection';
import { SubscriptionsAndNdrPanel } from './SubscriptionsAndNdrPanel';

interface RevenueMeasures {
  open_pipeline_cents: number | null;
  weighted_pipeline_cents: number | null;
  closed_won_revenue_cents: number | null;
  deals_created: number;
  deals_won: number;
  deals_lost: number;
  win_rate_bps: number | null;
  quotes_issued: number;
  quotes_accepted: number;
  quote_acceptance_rate_bps: number | null;
  bookings_confirmed: number;
}

interface StageCurrencyTotalsEntry {
  dealCount: number;
  rawCents: number;
  weightedCents: number;
  rottingCount?: number;
}

interface BoardCurrencyTotals {
  totalsByCurrency?: Record<string, StageCurrencyTotalsEntry>;
  openTotalsByCurrency?: Record<string, StageCurrencyTotalsEntry>;
}

interface StageSummary {
  amounts?: string[];
  deals: {currency?: string | null; status?: string}[];
  stage_category?: string;
  totals_by_currency?: Record<string, StageCurrencyTotalsEntry>;
  slug: string;
  name: string;
  probability_bps: number;
  deal_count: number;
  raw_cents: number;
  weighted_cents: number;
}

interface ForecastData {
  quarter: string;
  currency: string;
  totals: {
    quota_cents: number;
    closed_won_cents: number;
    commit_cents: number;
    best_case_cents: number;
    pipeline_cents: number;
    weighted_pipeline_cents: number;
  };
  reps: Array<{
    owner_id: string;
    owner_name?: string | null;
    quota_cents: number;
    closed_won_cents: number;
    commit_cents: number;
    best_case_cents: number;
    weighted_pipeline_cents: number;
    deal_count: number;
    attainment_bps?: number | null;
  }>;
}

function reportedInteger(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function readChannelCredit(report?: Record<string, unknown> | null) {
  const data = report?.attribution;
  if (report?.ok !== true || !data || typeof data !== 'object' ||
      !('by_channel' in data) || !Array.isArray(data.by_channel)) return null;

  const code = 'currency' in data && typeof data.currency === 'string' ? data.currency.trim().toUpperCase() : '';
  const currency = Intl.supportedValuesOf?.('currency').includes(code) &&
    new Intl.NumberFormat('en-US', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits === 2
    ? code : null;
  const rows = [];
  const channels = new Set<string>();
  for (const row of data.by_channel) {
    const channel: unknown = row?.channel;
    if (typeof channel !== 'string' || !channel.trim() || channels.has(channel)) return null;
    channels.add(channel);
    const won = reportedInteger(row.closed_won_credit_cents);
    const open = reportedInteger(row.open_pipeline_credit_cents);
    rows.push({
      channel, deals: reportedInteger(row.deal_count), touches: reportedInteger(row.touch_count),
      won, open, total: windowTotal([won, open], 2),
    });
  }
  // The server ranks channels before hiding amounts. Only show that order when every total is visible.
  if (!currency || rows.some(row => row.total === null)) {
    rows.sort((a, b) => a.channel.localeCompare(b.channel, 'en'));
  }
  return { currency, rows, sample: report.previewMode === true };
}

function creditAmount(cents: number | null, currency: string | null) {
  if (cents === null || !currency) return '—';
  // Preserve the last cent even at the largest safe integer.
  const value = BigInt(cents);
  return currency + ' ' + (value / 100n).toLocaleString('en-US') + '.' + String(value % 100n).padStart(2, '0');
}

interface WebsiteFunnelData {
  active_forms: number;
  active_trackers: number;
  active_booking_links: number;
  form_and_portal_views: number;
  bookings_confirmed: number;
  hot_intent_signals: number;
  qualified_web_leads: number;
  grade_a_leads: number;
  recent_signals: Array<{
    id: string;
    object_slug: string;
    record_id: string;
    summary: string;
    source: 'web_tracker' | 'web_form';
    grade: string | null;
    gtm_tier?: 'tier_1' | 'tier_2' | 'tier_3' | null;
    score: number | null;
    signals: string[];
    viewed_paths?: string[];
    skipped_paths?: string[];
    stuck_signal?: string | null;
    self_reported_source?: string | null;
    utm_source: string | null;
    created_at: string;
  }>;
  self_reported_sources?: Array<{
    bucket: string;
    count: number;
    tier_1_count: number;
  }>;
  top_forms: Array<{
    id: string;
    slug: string;
    title: string;
    mode: 'lead_form' | 'site_tracker' | 'booking_link';
    access_count: number;
    last_accessed_at: string | null;
  }>;
}

const renewalWindowDays = 60;
const renewalDraftLimit = 5;

interface RenewalRadarData {
  source_incomplete?: boolean;
  generated_at: string;
  active_arr_cents: number | null;
  active_arr_currency: string | null;
  implied_mrr_cents: number | null;
  implied_mrr_currency: string | null;
  expansion_pipeline_cents: number | null;
  expansion_pipeline_currency: string | null;
  renewal_pipeline_cents: number | null;
  renewal_pipeline_currency: string | null;
  at_risk_renewal_arr_cents: number | null;
  at_risk_renewal_arr_currency: string | null;
  retention_unavailable_reason?: string | null;
  net_dollar_retention_bps: number | null;
  customer_count: number;
  counts: {
    overdue: number;
    next_30d: number;
    next_60d: number;
    next_90d: number;
    total_upcoming: number;
  };
  upcoming_renewals: Array<{
    currency?: string | null;
    company_id: string | null;
    company_name: string;
    deal_id: string | null;
    deal_title: string | null;
    owner_id: string | null;
    owner_name?: string | null;
    arr_cents: number | null;
    renewal_date: string;
    days_until_renewal: number;
    window: 'overdue' | '30d' | '60d' | '90d';
    risk_level: 'high' | 'medium' | 'low';
    risk_reasons: string[];
    has_open_renewal_deal: boolean;
  }>;
}

interface OriginBucketsData {
  currency?: string;
  missing_fx_pairs?: string[];
  generated_at: string;
  motion_lanes: {
    high_count: number;
    high_share_pct: number | null;
    target_high_share_pct: number;
    mid_count: number;
    low_count: number;
    total_routed: number;
    promoted_count: number;
  };
  totals: {
    active_buckets: number;
    total_leads: number;
    total_won_deals: number;
    total_lost_deals: number;
    total_won_revenue_cents: number;
    overall_win_rate_bps: number | null;
  };
  buckets: Array<{
    bucket: string;
    label: string;
    category: string;
    leads_count: number;
    high_lane_count: number;
    mid_lane_count: number;
    low_lane_count: number;
    promoted_count: number;
    open_deals_count: number;
    open_pipeline_cents: number;
    won_deals_count: number;
    won_revenue_cents: number;
    lost_deals_count: number;
    win_rate_bps: number | null;
    revenue_per_lead_cents: number;
    avg_won_days_in_motion: number | null;
    avg_lost_days_in_motion: number | null;
  }>;
  calibration_alerts: Array<{
    severity: 'info' | 'warn';
    code: string;
    title: string;
    detail: string;
  }>;
  recent_loss_reasons: Array<{
    deal_id: string;
    deal_title: string;
    origin_bucket: string;
    origin_label: string;
    reason_for_loss: string;
    competitor: string | null;
    time_in_motion_days: number;
    amount_cents: number;
    recorded_at: string;
  }>;
}

interface RevivalRadarData {
  currency?: string;
  missing_fx_pairs?: string[];
  generated_at: string;
  total_revivable_deals: number;
  total_revivable_pipeline_cents: number;
  counts: {
    ready_now: number;
    next_30d: number;
    next_60d: number;
    next_90d: number;
    later: number;
  };
  items: Array<{
    currency?: string | null;
    deal_id: string;
    deal_title: string;
    company_id: string | null;
    company_name: string;
    primary_person_id: string | null;
    amount_cents: number;
    origin_bucket: string;
    origin_label: string;
    reason_for_loss: string;
    competitor: string | null;
    recorded_at: string;
    timing_cue: string;
    timing_confidence: 'high' | 'medium' | 'low';
    target_event_date: string;
    revival_date: string;
    days_until_revival: number;
    window: 'ready_now' | 'next_30d' | 'next_60d' | 'next_90d' | 'later';
    priority: 'high' | 'medium' | 'low';
  }>;
}

interface ThreadingGapsData {
  generated_at: string;
  min_amount_cents: number;
  open_deals_evaluated: number;
  avg_stakeholders_per_deal: number;
  single_threaded_count: number;
  missing_champion_count: number;
  at_risk_pipeline_cents: number;
  gaps: Array<{
    deal_id: string;
    deal_title: string;
    company_id: string | null;
    company_name: string;
    stage_slug: string;
    owner_id: string | null;
    owner_name?: string | null;
    primary_person_id: string | null;
    amount_cents: number;
    close_date: string | null;
    stakeholder_count: number;
    roles_present: string[];
    missing_roles: string[];
    severity: 'high' | 'medium';
    gap_codes: string[];
    summary: string;
  }>;
}

interface EvidenceDropData {
  generated_at: string;
  quarter: string;
  zero_pii_verified: boolean;
  headline: string;
  stats: {
    sample_leads: number;
    active_buckets: number;
    decided_deals: number;
    overall_win_rate_pct: number | null;
    quote_acceptance_pct: number | null;
    high_lane_share_pct: number | null;
    dynamic_promotions: number;
    revival_opportunities: number;
    top_bucket_label: string | null;
    top_bucket_win_rate_pct: number | null;
    top_bucket_avg_motion_days: number | null;
  };
  loss_themes: Array<{ theme: string; count: number; share_pct: number }>;
  linkedin_post: string;
  markdown: string;
}

interface ExecutiveDigestPayload {
  source_incomplete?: boolean;
  incomplete_reason?: string | null;
  quarter: string;
  currency: string | null;
  generated_at: string;
  headline: string;
  kpis?: Pick<RevenueMeasures, "open_pipeline_cents" | "weighted_pipeline_cents">;
  at_risk_deals: Array<{
    id: string;
    title: string;
    company_name: string | null;
    stage_name: string;
    amount_cents: number;
    days_in_stage: number;
    reason: string;
  }>;
  gtm_command_center?: {
    high_lane_share_pct: number | null;
    top_origin_bucket: string | null;
    revivable_pipeline_currency?: string | null;
    missing_fx_pairs?: string[];
    revivable_pipeline_cents: number | null;
    ready_revivals: number | null;
    single_threaded_deals: number;
    threading_at_risk_cents: number;
    dreaming_has_drift: boolean;
  };
  recommended_actions: string[];
  markdown: string;
  slack_summary: string;
}

function quarterDisplayLabel(q: string): string {
  return q.slice(-2) + ' ' + q.slice(0, 4);
}

function readOverdueDeals(board: Record<string, unknown> | null | undefined) {
  if (!Array.isArray(board?.columns)) return null;
  return board.columns.flatMap(column => Array.isArray(column.deals) ? column.deals
    .filter((deal: Record<string, unknown>) => deal.status === 'open' && deal.is_rotting === true)
    .map((deal: Record<string, unknown>) => ({
      id: String(deal.id),
      title: String(deal.title),
      company: deal.company_name ? String(deal.company_name) : undefined,
      stage: String(column.stage?.name ?? 'Stage unavailable'),
      age: stageAge(deal, String(column.stage?.name ?? 'stage'), column.stage?.rotting_days, 'limit'),
      owner: recordOwnerLabel(deal.owner_id, deal.owner_name),
      amount: deal.amount_cents == null ? 'No amount' : formatCurrencyCents(Number(deal.amount_cents), String(deal.currency ?? '')),
    })) : []);
}

function parseTotalsByCurrencyMap(raw: unknown): Record<string, StageCurrencyTotalsEntry> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, StageCurrencyTotalsEntry> = {};
  for (const [rawCode, rawEntry] of Object.entries(raw as Record<string, unknown>)) {
    const code = rawCode.trim().toUpperCase();
    if (!/^[A-Z]{3}$/.test(code) || !rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const dealCount = Number(entry.dealCount ?? 0);
    const rawCents = Number(entry.rawCents ?? NaN);
    const weightedCents = Number(entry.weightedCents ?? 0);
    if (!Number.isFinite(dealCount) || !Number.isFinite(rawCents)) continue;
    out[code] = {
      dealCount,
      rawCents,
      weightedCents: Number.isFinite(weightedCents) ? weightedCents : 0,
      ...(entry.rottingCount !== undefined && Number.isFinite(Number(entry.rottingCount))
        ? { rottingCount: Number(entry.rottingCount) }
        : {}),
    };
  }
  return out;
}

function stageAmounts(deals: unknown): string[] | undefined {
  if (!Array.isArray(deals) || !deals.length) return;
  return pipelineAmounts(deals, 'amount_cents', true);
}

function stageAmountsFromTotals(
  totalsByCurrency: Record<string, StageCurrencyTotalsEntry> | undefined,
  deals: unknown,
): string[] | undefined {
  if (totalsByCurrency) {
    const amountConcealed =
      Array.isArray(deals) &&
      deals.length > 0 &&
      deals.every((d) => d && typeof d === 'object' && !('amount_cents' in (d as Record<string, unknown>)));
    if (!amountConcealed) {
      const parts = Object.entries(totalsByCurrency)
        .filter(([code, entry]) => /^[A-Z]{3}$/.test(code) && entry.dealCount > 0 && Number.isFinite(entry.rawCents))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([code, entry]) => `${formatCurrencyCents(entry.rawCents, code)} ${code}`);
      if (parts.length > 0) return parts;
    }
  }
  return stageAmounts(deals);
}

export function parseBoardCurrencyTotals(
  boardObj: Record<string, unknown> | null | undefined,
): BoardCurrencyTotals | null {
  if (!boardObj || typeof boardObj.totals !== 'object' || boardObj.totals === null) return null;
  const totals = boardObj.totals as Record<string, unknown>;
  const totalsByCurrency = parseTotalsByCurrencyMap(totals.totalsByCurrency);
  const openTotalsByCurrency = parseTotalsByCurrencyMap(totals.openTotalsByCurrency);
  if (!totalsByCurrency && !openTotalsByCurrency) return null;
  return { totalsByCurrency, openTotalsByCurrency };
}

function activeCurrencyCodes(map: Record<string, StageCurrencyTotalsEntry> | undefined): string[] {
  if (!map) return [];
  return Object.entries(map)
    .filter(([code, entry]) => /^[A-Z]{3}$/.test(code) && entry.dealCount > 0)
    .map(([code]) => code);
}

export function detectMixedBoardCurrencies(
  stages: readonly StageSummary[],
  boardTotals: BoardCurrencyTotals | null | undefined,
): { mixedOpen: boolean; mixedWon: boolean } {
  const deals = stages.flatMap((stage) => stage.deals);
  const openCodes = new Set<string>();
  for (const deal of deals) {
    if (deal.status !== 'open') continue;
    const code = deal.currency?.trim().toUpperCase();
    if (code && /^[A-Z]{3}$/.test(code)) openCodes.add(code);
  }
  if (boardTotals?.openTotalsByCurrency) {
    for (const code of activeCurrencyCodes(boardTotals.openTotalsByCurrency)) openCodes.add(code);
  } else {
    for (const stage of stages) {
      if (
        stage.stage_category === 'won' ||
        stage.stage_category === 'lost' ||
        stage.slug === 'closed_won' ||
        stage.slug === 'closed_lost'
      ) {
        continue;
      }
      for (const code of activeCurrencyCodes(stage.totals_by_currency)) openCodes.add(code);
    }
  }

  const wonCodes = new Set<string>();
  for (const deal of deals) {
    if (deal.status !== 'won') continue;
    const code = deal.currency?.trim().toUpperCase();
    if (code && /^[A-Z]{3}$/.test(code)) wonCodes.add(code);
  }
  const lostStageCounts = new Map<string, number>();
  for (const stage of stages) {
    if (stage.stage_category === 'won' || stage.slug === 'closed_won') {
      for (const code of activeCurrencyCodes(stage.totals_by_currency)) wonCodes.add(code);
    } else if (stage.stage_category === 'lost' || stage.slug === 'closed_lost') {
      for (const [code, entry] of Object.entries(stage.totals_by_currency ?? {})) {
        if (/^[A-Z]{3}$/.test(code) && entry.dealCount > 0) {
          lostStageCounts.set(code, (lostStageCounts.get(code) ?? 0) + entry.dealCount);
        }
      }
    }
  }
  if (boardTotals?.totalsByCurrency && boardTotals.openTotalsByCurrency) {
    for (const [code, entry] of Object.entries(boardTotals.totalsByCurrency)) {
      if (!/^[A-Z]{3}$/.test(code)) continue;
      const openCount = boardTotals.openTotalsByCurrency[code]?.dealCount ?? 0;
      const lostCount = lostStageCounts.get(code) ?? 0;
      if (entry.dealCount - openCount - lostCount > 0) {
        wonCodes.add(code);
      }
    }
  }

  return { mixedOpen: openCodes.size > 1, mixedWon: wonCodes.size > 1 };
}

export function parseBoardStages(boardObj: Record<string, unknown> | null | undefined): StageSummary[] {
  if (!boardObj) return [];
  if (Array.isArray(boardObj.stages)) {
    return boardObj.stages.map((s: Record<string, unknown>) => {
      const totalsByCurrency = parseTotalsByCurrencyMap(s.totalsByCurrency ?? s.totals_by_currency);
      const deals = Array.isArray(s.deals) ? s.deals : [];
      return {
        slug: String(s.slug ?? ''),
        name: String(s.name ?? s.slug ?? ''),
        stage_category: typeof s.stage_category === 'string' ? s.stage_category : undefined,
        probability_bps: Number(s.probability_bps ?? 0),
        deal_count: Number(s.deal_count ?? deals.length),
        raw_cents: Number(s.raw_cents ?? NaN),
        deals,
        totals_by_currency: totalsByCurrency,
        amounts: stageAmountsFromTotals(totalsByCurrency, deals),
        weighted_cents: Number(s.weighted_cents ?? 0),
      };
    });
  }
  if (Array.isArray(boardObj.columns)) {
    return boardObj.columns.map((col: Record<string, unknown>) => {
      const st = (col.stage ?? {}) as Record<string, unknown>;
      const totalsByCurrency = parseTotalsByCurrencyMap(col.totalsByCurrency);
      const deals = Array.isArray(col.deals) ? col.deals : [];
      return {
        slug: String(st.slug ?? ''),
        name: String(st.name ?? st.slug ?? ''),
        stage_category: typeof st.stage_category === 'string' ? st.stage_category : undefined,
        probability_bps: Number(col.dealCount ?? deals.length) >= 0
          ? Number(st.probability_bps ?? 0)
          : 0,
        deal_count: Number(col.dealCount ?? deals.length),
        raw_cents: Number(col.rawCents ?? NaN),
        deals,
        totals_by_currency: totalsByCurrency,
        amounts: stageAmountsFromTotals(totalsByCurrency, deals),
        weighted_cents: Number(col.weightedCents ?? 0),
      };
    });
  }
  return [];
}

type BuyingGap = ThreadingGapsData['gaps'][number];

export function reportContact(gap: BuyingGap, person: Record<string, unknown> | null) {
  if (!gap.primary_person_id || gap.stakeholder_count !== 1 || person?.id !== gap.primary_person_id) return null;
  if (gap.company_id && person.company_id && person.company_id !== gap.company_id) return null;
  return [person.first_name, person.last_name].filter(value => typeof value === 'string').join(' ').trim() || null;
}

function useContactNames(report: ThreadingGapsData | null) {
  const [names, setNames] = useState(new Map<string, string>());
  useEffect(() => {
    setNames(new Map());
    if (!report) return;
    const controller = new AbortController();
    // Limit supplementary reads to the first 20 single-contact rows. Keep counts when names are unavailable.
    const pending = report.gaps.filter(gap => gap.stakeholder_count === 1 && gap.primary_person_id).slice(0, 20);
    const readNext = async () => {
      while (!controller.signal.aborted) {
        const gap = pending.shift();
        if (!gap?.primary_person_id) break;
        const data = await fetch('/api/crm/objects/person/records/' + encodeURIComponent(gap.primary_person_id) + '/context',
          {signal:controller.signal}).then(response => response.ok ? response.json() : null).catch(() => null);
        const name = data?.ok && reportContact(gap, data.record);
        if (name && !controller.signal.aborted) setNames(previous => new Map(previous).set(gap.deal_id, name));
      }
    };
    for (let worker = 0; worker < 2; worker++) void readNext();
    return () => controller.abort();
  }, [report]);
  return names;
}

export function DeliveryRefusal({pipelineReadable, loading, refresh, missingForecast}: {
  missingForecast?: boolean; pipelineReadable: boolean; loading: boolean; refresh: () => void;
}) {
  return <Notice error title="Report delivery refused." action={
    <Button variant="secondary" disabled={loading} onClick={refresh}>Refresh</Button>}>
    <div>{pipelineReadable ? 'Your role can read the pipeline.' : 'Your role cannot send this report.'} Report delivery needs more access. {missingForecast && 'Forecast unavailable.'}</div>
  </Notice>;
}

/**
 * Resolves the currency used for revivable pipeline amounts without inheriting the
 * quarterly forecast currency. Revival totals default to USD.
 */
export function resolveRevivalCurrency(
  source?: { revivable_pipeline_currency?: string | null; currency?: string | null } | null,
): string {
  const raw = source?.revivable_pipeline_currency ?? source?.currency ?? '';
  const normalized = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  return normalized || 'USD';
}

/**
 * Formats a concise, deduplicated missing-FX disclosure for Reports views.
 */
export function formatMissingFxNotice(
  missingPairs?: readonly string[] | null,
  scope: 'origin' | 'revival' | 'digest' = 'revival',
): string | null {
  if (!Array.isArray(missingPairs) || missingPairs.length === 0) return null;
  const cleaned = Array.from(
    new Set(
      missingPairs
        .map((pair) => (typeof pair === 'string' ? pair.trim() : ''))
        .filter((pair) => pair.length > 0),
    ),
  ).sort();
  if (cleaned.length === 0) return null;
  const list = cleaned.join(', ');
  if (scope === 'digest') return `Missing FX: ${list}`;
  if (scope === 'origin') {
    return `Won revenue totals exclude deals with missing exchange rates for ${list}. Add FX rates in Catalog & Settings for complete totals.`;
  }
  return `Revivable pipeline totals exclude closed-lost deals with missing exchange rates for ${list}. Add FX rates in Catalog & Settings to include them.`;
}

export function ExecutiveDigestCommandPills({
  digest,
}: {
  digest: Pick<ExecutiveDigestPayload, 'currency' | 'gtm_command_center' | 'source_incomplete' | 'incomplete_reason'>;
}) {
  const gtm = digest.gtm_command_center;
  if (!gtm) return null;
  const missingFx = formatMissingFxNotice(gtm.missing_fx_pairs, 'digest');
  return (
    <>
      {digest.source_incomplete && <p className="crm-subtle-banner" role="status">{digest.incomplete_reason}</p>}
      {missingFx && <p className="crm-subtle-banner" role="status">{missingFx}</p>}
      <dl className="crm-plain-facts">
        <dt>Top source</dt><dd>{!missingFx && gtm.top_origin_bucket ? formatHumanLabel(gtm.top_origin_bucket) : 'Not known'}</dd>
        <dt>Personal follow-up</dt><dd>{gtm.high_lane_share_pct == null ? 'Not known' : gtm.high_lane_share_pct + '%'}</dd>
        <dt>Ready for follow-up</dt><dd>{gtm.ready_revivals ?? 'Not known'} · {amount(gtm.revivable_pipeline_cents, resolveRevivalCurrency(gtm))}</dd>
        <dt>One contact</dt><dd>{gtm.single_threaded_deals ?? 'Not known'} · {amount(gtm.threading_at_risk_cents, digest.currency)}</dd>
        <dt>Dreaming</dt><dd>{gtm.dreaming_has_drift == null ? 'Not known' : gtm.dreaming_has_drift ? 'Update ready' : 'Synced'}</dd>
      </dl>
    </>
  );
}

export function ReportsDashboardView({ initialData = null }: { initialData?: Record<string, unknown> | null }) {
  const maySwitchTab = useDraftTabGuard();
  const tabs = new Map([
    ['sales', 'Sales'], ['attribution', 'Where leads come from'], ['renewals', 'Renewals'],
    ['subscriptions', 'Renewals'],
    ['groups', 'Buying groups'], ['lost', 'Lost deals'], ['charts', 'Your charts'],
  ]);
  const view = tabs.get(useSearchParams()?.get('tab') ?? '') ?? 'Sales';
  const requestId = useRef(0);
  const hasInitial = Boolean(initialData?.ok);

  const initialQuarter =
    (typeof (initialData?.forecast as { quarter?: unknown; fiscal_quarter?: unknown } | undefined)?.quarter === 'string'
      ? (initialData!.forecast as { quarter: string }).quarter
      : typeof (initialData?.forecast as { fiscal_quarter?: unknown } | undefined)?.fiscal_quarter === 'string'
        ? (initialData!.forecast as { fiscal_quarter: string }).fiscal_quarter
        : '') || getCurrentQuarter();
  const [quarter, setQuarter] = useState<string>(initialQuarter);
  const availableQuarters = useMemo(
    () => ensureQuarterInOptions(getSurroundingQuarters(getCurrentQuarter(), 4, 4), quarter),
    [quarter],
  );
  const QUARTER_OPTIONS = useMemo<CrmSelectOption[]>(
    () => availableQuarters.map((q) => ({ value: q, label: quarterDisplayLabel(q) })),
    [availableQuarters],
  );
  const [measures, setMeasures] = useState<RevenueMeasures | null>(
    hasInitial && initialData?.measures ? (initialData.measures as RevenueMeasures) : null,
  );
  const [stages, setStages] = useState<StageSummary[]>(
    hasInitial ? parseBoardStages(initialData?.board as Record<string, unknown> | null) : [],
  );
  const [boardTotals, setBoardTotals] = useState<BoardCurrencyTotals | null>(() =>
    hasInitial ? parseBoardCurrencyTotals(initialData?.board as Record<string, unknown> | null) : null,
  );
  const [overdueDeals, setOverdueDeals] = useState(() => readOverdueDeals(initialData?.board as Record<string, unknown> | null));
  const [forecast, setForecast] = useState<ForecastData | null>(
    hasInitial && initialData?.forecast ? (initialData.forecast as ForecastData) : null,
  );
  const [attribution, setAttribution] = useState(() => readChannelCredit(initialData));
  const [funnel, setFunnel] = useState<WebsiteFunnelData | null>(
    hasInitial && initialData?.funnel ? (initialData.funnel as WebsiteFunnelData) : null,
  );
  const [renewals, setRenewals] = useState<RenewalRadarData | null>(
    hasInitial && initialData?.renewals ? (initialData.renewals as RenewalRadarData) : null,
  );
  const [originBuckets, setOriginBuckets] = useState<OriginBucketsData | null>(
    hasInitial && initialData?.origin_buckets ? (initialData.origin_buckets as OriginBucketsData) : null,
  );
  const [revivalRadar, setRevivalRadar] = useState<RevivalRadarData | null>(
    hasInitial && initialData?.revival_radar ? (initialData.revival_radar as RevivalRadarData) : null,
  );
  const [threadingGaps, setThreadingGaps] = useState<ThreadingGapsData | null>(
    hasInitial && initialData?.threading_gaps ? (initialData.threading_gaps as ThreadingGapsData) : null,
  );
  const contacts = useContactNames(view === 'Buying groups' ? threadingGaps : null);
  const [reviewGap, setReviewGap] = useState<ThreadingGapsData['gaps'][number] | null>(null);
  const [queueingThreading, setQueueingThreading] = useState(false);
  const [reviewEligible, setReviewEligible] = useState(false);
  const [selectedRevivals, setSelectedRevivals] = useState<string[]>([]);
  const [reviewRevivals, setReviewRevivals] = useState<string[]>([]);
  const [queueingRevivals, setQueueingRevivals] = useState(false);
  const [generatingEvidence, setGeneratingEvidence] = useState(false);
  const [evidenceDrop, setEvidenceDrop] = useState<EvidenceDropData | null>(null);
  const [evidenceTab, setEvidenceTab] = useState<'social' | 'markdown'>('social');
  const [copiedEvidence, setCopiedEvidence] = useState(false);
  const [queueingRenewals, setQueueingRenewals] = useState(false);
  const [renewalRefused, setRenewalRefused] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [reviewRenewals, setReviewRenewals] = useState(false);
  const [reviewDelivery, setReviewDelivery] = useState(false);
  const [loading, setLoading] = useState(!hasInitial);
  const [capturing, setCapturing] = useState(false);
  const [generatingDigest, setGeneratingDigest] = useState(false);
  const [sendingDigest, setSendingDigest] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [digest, setDigest] = useState<ExecutiveDigestPayload | null>(null);
  const [copiedDigest, setCopiedDigest] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [widgetBoot, setWidgetBoot] = useState<{
    loaded: boolean;
    widgets?: NonNullable<Parameters<typeof CustomWidgetsSection>[0]>['initialWidgets'];
    results?: NonNullable<Parameters<typeof CustomWidgetsSection>[0]>['initialResults'];
    objects?: NonNullable<Parameters<typeof CustomWidgetsSection>[0]>['initialObjects'];
  }>(() =>
    hasInitial
      ? {
          loaded: true,
          widgets: Array.isArray(initialData?.widgets)
            ? (initialData!.widgets as NonNullable<Parameters<typeof CustomWidgetsSection>[0]>['initialWidgets'])
            : null,
          results:
            initialData?.widget_results && typeof initialData.widget_results === 'object'
              ? (initialData.widget_results as NonNullable<Parameters<typeof CustomWidgetsSection>[0]>['initialResults'])
              : null,
          objects: Array.isArray(initialData?.objects)
            ? (initialData!.objects as NonNullable<Parameters<typeof CustomWidgetsSection>[0]>['initialObjects'])
            : null,
        }
      : { loaded: false },
  );
  const skipInitialLoadRef = useRef(hasInitial);

  const loadAll = useCallback(async () => {
    const request = ++requestId.current;
    setLoading(true);
    try {
      const bootRes = await fetch(`/api/crm/reports/bootstrap?quarter=${encodeURIComponent(quarter)}`)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      if (request !== requestId.current) return;
      if (bootRes?.ok) {
        setMeasures(bootRes.measures ?? null);
        setStages(parseBoardStages(bootRes.board));
        setBoardTotals(parseBoardCurrencyTotals(bootRes.board));
        setOverdueDeals(readOverdueDeals(bootRes.board));
        setForecast(bootRes.forecast ?? null);
        setAttribution(readChannelCredit(bootRes));
        setFunnel(bootRes.funnel ?? null);
        setRenewals(bootRes.renewals ?? null);
        setOriginBuckets(bootRes.origin_buckets ?? null);
        setRevivalRadar(bootRes.revival_radar ?? null);
        setThreadingGaps(bootRes.threading_gaps ?? null);
        setWidgetBoot({
          loaded: true,
          widgets: Array.isArray(bootRes.widgets) ? bootRes.widgets : null,
          results: bootRes.widget_results && typeof bootRes.widget_results === 'object' ? bootRes.widget_results : null,
          objects: Array.isArray(bootRes.objects) ? bootRes.objects : null,
        });
        return;
      }
      setWidgetBoot({ loaded: true });

      const [revRes, boardRes, fcRes, attrRes, funnelRes, renewalRes, originRes, revivalRes, threadRes] = await Promise.all([
        fetch('/api/crm/analytics/revenue').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/pipelines/board').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`/api/crm/forecast?quarter=${encodeURIComponent(quarter)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/analytics/attribution').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/analytics/web-funnel').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/analytics/renewals').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/analytics/origin-buckets').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/analytics/revival-radar').then((r) => (r.ok ? r.json() : null)).catch(() => null),
        fetch('/api/crm/analytics/threading-gaps').then((r) => (r.ok ? r.json() : null)).catch(() => null),
      ]);

      if (request !== requestId.current) return;
      setMeasures(revRes?.measures ?? null);
      setStages(parseBoardStages(boardRes));
      setBoardTotals(parseBoardCurrencyTotals(boardRes));
      setOverdueDeals(readOverdueDeals(boardRes));
      setForecast(fcRes?.forecast ?? null);
      setAttribution(readChannelCredit(attrRes));
      setFunnel(funnelRes?.funnel ?? null);
      setRenewals(renewalRes?.renewals ?? null);
      setOriginBuckets(originRes?.origin_buckets ?? null);
      setRevivalRadar(revivalRes?.revival_radar ?? null);
      setThreadingGaps(threadRes?.threading_gaps ?? null);
    } finally {
      if (request === requestId.current) setLoading(false);
    }
  }, [quarter]);

  useEffect(() => {
    if (skipInitialLoadRef.current) {
      skipInitialLoadRef.current = false;
      return;
    }
    void loadAll();
  }, [loadAll]);

  const handleCaptureSnapshot = async () => {
    setCapturing(true);
    setNotice(null);
    try {
      const res = await fetch('/api/crm/analytics/snapshots', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      setNotice(snapshotNotice(res.ok ? await res.json() : null));
    } catch {
      setNotice(snapshotNotice(null));
    } finally {
      setCapturing(false);
    }
  };

  const handleGenerateDigest = async (dispatchWebhooks = false, period = quarter) => {
    if (dispatchWebhooks) setSendingDigest(true);
    else setGeneratingDigest(true);
    setNotice(null);
    try {
      const res = await fetch('/api/crm/reports/executive-digest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          quarter: period,
          currency: forecast?.currency ?? '',
          dispatch_webhooks: dispatchWebhooks,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        digest?: ExecutiveDigestPayload;
        previewMode?: boolean;
        webhook_status?: string;
      } | null;
      if (res.ok && json?.ok && json.digest) {
        setDigest(json.digest);
        setSummaryOpen(true);
        if (period !== quarter) {setQuarter(period); setEvidenceDrop(null);}
        if (dispatchWebhooks && json.previewMode) {
          setNotice('Sample data. No report was sent.');
        } else if (dispatchWebhooks && json.webhook_status === 'accepted') {
          setNotice('Connections accepted the report. Channel delivery is unconfirmed.');
        } else if (dispatchWebhooks && json.webhook_status === 'queued') {
          setNotice('Connections will retry delivery. No need to send again.');
        } else if (dispatchWebhooks && json.webhook_status === 'failed') {
          setNotice('Delivery to Connections failed. Check subscribed channels before sending again.');
        } else if (dispatchWebhooks && json.webhook_status === 'forbidden') {
          setNotice('Your role does not allow sending reports. Nothing was sent.');
        } else if (dispatchWebhooks) {
          setNotice('Delivery was not confirmed. Check the destination before sending again.');
        }
        return;
      }
      if (res.status === 403) return setNotice(dispatchWebhooks ? 'Your role does not allow sending reports. Nothing was sent.' : 'Your role cannot preview this report.');
      setNotice('Could not confirm the report. Check the destination before sending again.');
    } catch {
      setNotice('Report unavailable. Check the destination before sending again.');
    } finally {
      setGeneratingDigest(false);
      setSendingDigest(false);
    }
  };

  const handleQueueThreading = async (dealIds?: string[]) => {
    setQueueingThreading(true);
    setNotice(null);
    try {
      const res = await fetch('/api/crm/analytics/threading-gaps/queue-proposals', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          max_count: 5,
          ...(dealIds && dealIds.length > 0 ? { deal_ids: dealIds } : {}),
        }),
      });
      const json = (await res.json().catch(() => null)) as { ok?: boolean; queued?: number; skipped?: number } | null;
      if (res.ok && json?.ok && typeof json.queued === 'number') {
        setNotice(
          json.queued
            ? `Queued ${json.queued} outreach draft${json.queued === 1 ? '' : 's'} for review in Today.`
            : 'No outreach drafts were added to Today.',
        );
      } else {
        setNotice(res.status === 403 ? 'You don’t have access to queue outreach drafts.' : 'Could not confirm the outreach drafts. Check Today before retrying.');
      }
    } catch {
      setNotice('Could not confirm the outreach drafts. Check Today before retrying.');
    } finally {
      setQueueingThreading(false);
    }
  };

  const handleGenerateEvidenceDrop = async () => {
    setGeneratingEvidence(true);
    setNotice(null);
    try {
      const res = await fetch('/api/crm/reports/evidence-drop', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ quarter }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        evidence_drop?: EvidenceDropData;
        error?: { message?: string };
      } | null;
      if (res.ok && json?.ok && json.evidence_drop) {
        setEvidenceDrop(json.evidence_drop);
        return;
      }
      setNotice(json?.error?.message ?? 'Could not generate Draft social posts right now.');
    } catch {
      setNotice('Network error generating social posts.');
    } finally {
      setGeneratingEvidence(false);
    }
  };

  const handleQueueRevivals = async (dealIds?: string[]) => {
    setQueueingRevivals(true);
    setNotice(null);
    try {
      const res = await fetch('/api/crm/revivals/queue-proposals', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(dealIds ? { deal_ids: dealIds, max_count: dealIds.length } : { max_days: 60, max_count: 5 }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        queued?: number;
        error?: { message?: string };
      } | null;
      if (res.ok && json?.ok) {
        setNotice(
          typeof json.queued !== 'number' ? 'Draft count unavailable. Check Today before trying again.' :
          json.queued
            ? `Queued ${json.queued} follow-up draft${json.queued === 1 ? '' : 's'} for review in Today.`
            : 'No follow-up drafts were added to Today.',
        );
      } else {
        setNotice(res.status === 403 ? 'You don’t have access to queue follow-up drafts.'
          : json?.error?.message ?? 'Could not confirm the follow-up drafts. Check Today before retrying.');
      }
    } catch {
      setNotice('Could not confirm the follow-up drafts. Check Today before retrying.');
    } finally {
      setQueueingRevivals(false);
    }
  };

  const queueRenewalDrafts = async () => {
    setQueueingRenewals(true);
    setNotice(null);
    try {
      const res = await fetch('/api/crm/renewals/queue-proposals', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ max_days: renewalWindowDays, max_count: renewalDraftLimit }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        queued?: number;
        skipped?: number;
        error?: { message?: string };
      } | null;
      if (res.ok && json?.ok && typeof json.queued === 'number') {
        setReviewRenewals(false);
        setNotice(
          json.queued
            ? `Queued ${json.queued} renewal check-in draft${json.queued === 1 ? '' : 's'} for review in Today.`
            : 'No renewal drafts were added to Today.',
        );
      } else {
        setRenewalRefused(res.status === 403);
        setNotice(json?.error?.message ?? 'Could not queue renewal proposals right now.');
      }
    } catch {
      setNotice('Could not confirm the renewal drafts. Check Today before retrying.');
    } finally {
      setQueueingRenewals(false);
    }
  };

  const unavailable = (name: string) => <div className="crm-subtle-banner crm-sample-note">
    <span role="alert">{name} unavailable. Refresh to try again or check your access.</span>
    <Button size="sm" variant="secondary" onClick={() => void loadAll()}>Try again</Button>
  </div>;
  const openCount = measures && [measures.deals_created, measures.deals_won, measures.deals_lost].every(Number.isFinite)
    ? measures.deals_created - measures.deals_won - measures.deals_lost : null;
  const totals = forecast?.totals;
  const { mixedOpen, mixedWon } = detectMixedBoardCurrencies(stages, boardTotals);
  const upcomingCount = renewals && Number.isSafeInteger(renewals.counts.total_upcoming) && Number.isSafeInteger(renewals.counts.overdue)
    ? renewals.counts.total_upcoming - renewals.counts.overdue : NaN;
  const [renewalCompany, setRenewalCompany] = useState<{id:string; name:string} | null>(null);
  const revivalCurrency = resolveRevivalCurrency(revivalRadar);
  const revivalMissingFx = formatMissingFxNotice(revivalRadar?.missing_fx_pairs);
  const originMissingFx = formatMissingFxNotice(originBuckets?.missing_fx_pairs, 'origin');
  const revivalAmount = (count: number, ...windows: RevivalRadarData['items'][number]['window'][]) => {
    const rows = (revivalRadar?.items ?? []).filter(item => windows.includes(item.window));
    const values = rows.map(item => item.amount_cents);
    const mixed = mixedCurrencies(rows);
    const total = windowTotal(values, count);
    return mixed || total === null ? windowAmount(values, count, mixed) : amount(total, revivalCurrency);
  };
  const upcoming = renewals?.upcoming_renewals ?? [];
  const renewing = upcoming.filter(item => item.window !== 'overdue');
  const candidates = upcoming
    .filter(item => Number.isFinite(item.days_until_renewal) && item.days_until_renewal <= renewalWindowDays)
    .slice(0, renewalDraftLimit);
  const atRisk = upcoming.filter(item => item.risk_level === 'high');
  const reviewRows = candidates.length ? candidates : atRisk;
  const draftsBlocked = loading || queueingRenewals || renewalRefused || !candidates.length;
  const denied = notice === 'Your role does not allow sending reports. Nothing was sent.';
  return (
    <div className="crm-reports">
      {denied && !summaryOpen && <DeliveryRefusal missingForecast={!totals} pipelineReadable={stages.length > 0} loading={loading} refresh={() => void loadAll()}/>}
      <Tabs value={view} onValueChange={next => {
        const key = [...tabs].find(([, label]) => label === next)?.[0];
        if (!key || !maySwitchTab()) return;
        const url = new URL(window.location.href);
        url.searchParams.set('tab', key);
        window.history.pushState(null, '', url);
      }}>
        <TabsList variant="page" aria-label="Reports">
          {[...tabs.values()].map(name => <TabsTrigger key={name} value={name}>{name}</TabsTrigger>)}
        </TabsList>
      </Tabs>
      <PageActions titleBadge={
          <CrmSelect
            ariaLabel="Fiscal quarter" prefix="Time" className="crm-filter-select crm-report-time"
            size="sm"
            value={quarter}
            options={QUARTER_OPTIONS}
            style={{ minWidth: '7rem' }}
            onChange={value => { setQuarter(value); setSummaryOpen(false); setDigest(null); setEvidenceDrop(null); }}
          />}>
        <details className="crm-more"><summary className="crm-btn">Export</summary>
          <div className="crm-menu-popover" onClick={event => event.currentTarget.closest('details')?.removeAttribute('open')}>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            disabled={generatingDigest}
            onClick={() => void handleGenerateDigest(false)}
          >
             {generatingDigest ? 'Generating...' : 'Sales summary'}
          </button>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            disabled={generatingEvidence}
            onClick={() => void handleGenerateEvidenceDrop()}
          >
             {generatingEvidence ? 'Compiling...' : 'Draft social posts'}
          </button>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            disabled={capturing}
            onClick={() => void handleCaptureSnapshot()}
          >
             {capturing ? 'Capturing...' : 'Save current figures'}
          </button>
          <a href="/api/crm/analytics/snapshots/export.ndjson" className="crm-btn crm-btn-sm">
             Download saved figures
          </a>
          <button type="button" className="crm-btn crm-btn-sm" onClick={() => void loadAll()} disabled={loading}>
             {loading ? 'Loading...' : 'Refresh'}
          </button>
          </div>
        </details>
        {((view === 'Sales' && totals) || (view === 'Renewals' && renewals) || (view === 'Buying groups' && threadingGaps) || (view === 'Lost deals' && revivalRadar)) &&
          <Button variant="secondary" onClick={() => setMoreOpen(true)}>More</Button>}
      </PageActions>
      {moreOpen && <SidePanel title={view} onClose={() => setMoreOpen(false)}>
        {view === 'Sales' && <>
        {forecast && totals ? <section className="crm-card">
          <h2>Forecast · {quarterLabel(forecast.quarter ?? quarter)} · {forecast.currency}</h2>
          <MetricStrip label="Quarter forecast" items={[
            {label:'Won', value:formatCurrencyCents(totals.closed_won_cents, forecast.currency)},
            {label:'Commit', value:formatCurrencyCents(totals.commit_cents, forecast.currency)},
            {label:'Best case', value:formatCurrencyCents(totals.best_case_cents, forecast.currency)},
            {label:'Pipeline', value:formatCurrencyCents(totals.pipeline_cents, forecast.currency)}
          ]}/>
          <strong>Won plus commit against target</strong>
          {!forecast.reps.length && <p>No rep deals or quotas for this quarter.</p>}
          {forecast.reps.length > 0 && !forecast.reps.some(rep => rep.quota_cents > 0) && <p>No quota set for this quarter.</p>}
          {forecast.reps.map(rep => <div key={rep.owner_id} className="crm-section-head">
            <span>{recordOwnerLabel(rep.owner_id, rep.owner_name)}</span>
            <span>{formatCurrencyCents(rep.closed_won_cents + rep.commit_cents, forecast.currency)} / {rep.quota_cents > 0 ? formatCurrencyCents(rep.quota_cents, forecast.currency) : 'No quota'}{rep.quota_cents > 0 && ' · ' + targetShare(rep)}</span>
          </div>)}
        </section> : unavailable('Forecast')}
        {digest?.gtm_command_center && !denied && <section>
          <h3>Sales summary · {quarterLabel(digest.quarter)}</h3>
          <ExecutiveDigestCommandPills digest={digest} />
        </section>}
        </>}
        {view === 'Renewals' && renewals && <>
          <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
            <Button size="sm" variant="secondary" disabled={queueingRenewals} onClick={() => {setMoreOpen(false); setNotice(null); setRenewalRefused(false); setReviewRenewals(true);}}>
              Draft renewal reminders in Today
            </Button>
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              onClick={() => {setMoreOpen(false);
                dispatchRevenueAgentAsk({
                  question:
                    'Review our active annual recurring revenue, upcoming 30-60-90 day renewals, and expansion pipeline. Identify which accounts need executive QBR check-ins first.',
                  routeContext: '/reports',
                });}}
            >
              Ask Assistant
            </button>
          </div>
        <section>
          {renewals.upcoming_renewals.map(item => <p key={String(item.company_id) + item.renewal_date}>{item.company_name} · Per month (implied) {item.arr_cents == null ? 'Unavailable' : amount(Math.round(item.arr_cents / 12), item.currency)}</p>)}
          <dl className="crm-plain-facts">
            <dt>Expansion pipeline</dt><dd>{amount(renewals.expansion_pipeline_cents, renewals.expansion_pipeline_currency)}</dd>
            <dt>Open renewals</dt><dd>{amount(renewals.renewal_pipeline_cents, renewals.renewal_pipeline_currency)}</dd>
          </dl>
        </section>
        </>}
        {view === 'Buying groups' && threadingGaps &&
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <div style={{ minWidth: 0 }}>

            <p className="crm-dim" style={{ margin: '0.125rem 0 0' }}>
              Queue up to five outreach drafts for review in Today. No email will be sent.
            </p>
          </div>
          <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              disabled={queueingThreading}
              onClick={() => {setMoreOpen(false); void handleQueueThreading();}}
            >
               {queueingThreading ? 'Queueing...' : 'Draft outreach in Today'}
            </button>
          </div>
        </div>

        }
        {view === 'Lost deals' && revivalRadar && <div className="crm-record-form">
          <p>Select up to five deals.</p>
          {revivalRadar.items.map(item => <label key={item.deal_id} className="crm-checkbox-label crm-revival-choice">
            <Checkbox aria-label={'Select ' + (item.company_name || item.deal_title)}
              checked={selectedRevivals.includes(item.deal_id)}
              disabled={!selectedRevivals.includes(item.deal_id) && selectedRevivals.length >= 5}
              onCheckedChange={checked => setSelectedRevivals(checked === true ? [...selectedRevivals, item.deal_id] :
                selectedRevivals.filter(id => id !== item.deal_id))}/>
            {[item.company_name, item.deal_title].filter(Boolean).join(' · ')}
          </label>)}
          <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
            <Button variant="secondary" size="sm"
              disabled={queueingRevivals || !selectedRevivals.length}
              onClick={() => {setMoreOpen(false); setReviewRevivals(selectedRevivals);}}
            >
               {queueingRevivals ? 'Queueing...' : 'Draft follow-ups in Today'}
            </Button>
            <Button variant="secondary" size="sm" disabled={queueingRevivals} onClick={() => {setMoreOpen(false); setReviewEligible(true);}}>Review eligible deals</Button>
          </div>
        </div>}
      </SidePanel>}

      <small className="crm-help">
        {view === 'Your charts'
          ? 'Time sets the forecast and sales summary quarter. Charts use their own date filters.'
          : 'All time unless dated. Time sets the forecast and summary quarter. Open and won totals are unavailable across currencies. Other unlabelled amounts may combine currencies without conversion.'}
      </small>
      {notice && !denied && (
        <div
          className="crm-subtle-banner"
          role="status"
        >
          <span>{notice}</span>
        </div>
      )}

      {summaryOpen && digest && denied && <SidePanel title="Sales dashboard" onClose={() => setSummaryOpen(false)}>
        <p className="crm-help">{quarterLabel(digest.quarter)}</p>
        <Notice error title="Report delivery refused."/><p className="crm-help">Your role cannot send this report. Ask an administrator to check delivery access. Subscribed Slack or webhook destinations are not named in this report.</p>
        <Button variant="secondary" onClick={() => setSummaryOpen(false)}>Open reports</Button>
      </SidePanel>}
      {summaryOpen && digest && !denied && (
        <SidePanel title="Sales summary" onClose={() => setSummaryOpen(false)} footer={<div className="crm-panel-buttons">
          <Button variant="ink" disabled={sendingDigest || generatingDigest} onClick={() => setReviewDelivery(true)}>
            {sendingDigest ? 'Sending…' : 'Review delivery'}
          </Button>
          <Button variant="secondary" onClick={() => setSummaryOpen(false)}>Close</Button>
        </div>}>
          <div className="crm-record-form">
            <CrmSelect ariaLabel="Quarter" prefix="Quarter" size="sm" className="crm-filter-select crm-quarter" value={digest.quarter}
              disabled={sendingDigest || generatingDigest}
              options={availableQuarters.map((value) => ({ value, label: quarterLabel(value) }))}
              onChange={value => void handleGenerateDigest(false, value)}/>
            {digest.kpis ? <dl className="crm-plain-facts">
              <dt>Open value</dt><dd>{mixedOpen ? 'Multiple currencies' : amount(digest.kpis.open_pipeline_cents, digest.currency)}</dd>
              <dt>Expected</dt><dd>{mixedOpen ? 'Multiple currencies' : amount(digest.kpis.weighted_pipeline_cents, digest.currency)}</dd>
            </dl> : <p>{digest.headline}</p>}
            <ExecutiveDigestCommandPills digest={digest} />
            <div className="crm-framed"><table className="crm-table"><thead><tr><th>Priority</th><th>Deal</th></tr></thead>
              <tbody>{digest.recommended_actions.map((action, index) => {
                const matches = digest.at_risk_deals.filter(deal => deal.title && action.endsWith(' ' + deal.title));
                const deal = matches.length === 1 ? matches[0] : null;
                return <tr key={index}><td>{deal && action.endsWith(' with ' + deal.title) ? action.slice(0, -deal.title.length - 6) : action}</td><td>{deal ? <Link href={`/records/deal/${encodeURIComponent(deal.id)}`}>{deal.title}</Link> : '—'}</td></tr>;
              })}</tbody>
            </table></div>
            <div><span className="crm-report-lead">Risk</span><div className="crm-help">
              {!digest.at_risk_deals.length && <p>No overdue or single-threaded open deals flagged in this snapshot.</p>}
              {digest.at_risk_deals.map(deal => <p key={deal.id}>
                <Link href={`/records/deal/${encodeURIComponent(deal.id)}`}>{deal.title}</Link> · {amount(deal.amount_cents, digest.currency)} · {deal.reason}
              </p>)}
            </div></div>
            <Button variant="secondary" onClick={() => {
              void navigator.clipboard.writeText(digest.markdown).then(() => {
                setCopiedDigest(true);
                window.setTimeout(() => setCopiedDigest(false), 2000);
              }).catch(() => setNotice('Could not copy the summary.'));
            }}>{copiedDigest ? 'Copied' : 'Copy summary'}</Button>
            <Button variant="secondary" onClick={() => dispatchRevenueAgentAsk({
              question: `Deep-dive into this executive brief and give me a concrete action plan for the top risks: ${digest.headline}`,
              routeContext: '/reports',
            })}>Ask Assistant</Button>
            <a className="crm-btn" download="sales-summary.json" href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(digest, null, 2))}>Download evidence</a>
            <div><span className="crm-delivery-label">Send summary to</span><p className="crm-help">Subscribed Slack or webhook destinations. This report does not provide their names.</p></div>
            {notice && <p role="status">{notice}</p>}
          </div>
        <Dialog open={reviewDelivery} onOpenChange={open => {if (!sendingDigest) setReviewDelivery(open);}}>
          <DialogContent>
            <DialogTitle>Send the sales summary?</DialogTitle>
            <DialogDescription>CRM sends the report to subscribed Slack or webhook destinations. This report does not provide their names.</DialogDescription>
            <pre className="crm-preserve-lines crm-summary-preview">{digest.slack_summary || digest.headline}</pre>
            <DialogFooter>
              <Button variant="secondary" onClick={() => setReviewDelivery(false)}>Cancel</Button>
              <Button variant="ink" disabled={sendingDigest} onClick={() => {setReviewDelivery(false); void handleGenerateDigest(true);}}>Send summary</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        </SidePanel>
      )}

      {/* Zero-PII GTM Draft social posts Generator (Wave R) */}
      {evidenceDrop && (
        <div className="crm-card" style={{ gap: '0.75rem', borderColor: 'var(--ds-brand-border)' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
            <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>

              <strong style={{ fontSize: '0.9375rem' }}>{evidenceDrop.headline}</strong>
              {evidenceDrop.zero_pii_verified ? <span>Privacy check passed</span> : <span role="alert">Privacy check unconfirmed</span>}
            </div>
            <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                onClick={() => {
                  const text = evidenceTab === 'social' ? evidenceDrop.linkedin_post : evidenceDrop.markdown;
                  void navigator.clipboard?.writeText(text);
                  setCopiedEvidence(true);
                  window.setTimeout(() => setCopiedEvidence(false), 1800);
                }}
              >
                {copiedEvidence ? <Check size={12} /> : <Copy size={12} />}
                {copiedEvidence ? 'Copied' : evidenceTab === 'social' ? 'Copy Social Post' : 'Copy Markdown'}
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
            <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }} role="tablist" aria-label="Draft social posts formats">
              <button
                type="button"
                role="tab"
                aria-selected={evidenceTab === 'social'}
                className="crm-chip-toggle"
                data-active={evidenceTab === 'social' ? 'true' : undefined}
                onClick={() => setEvidenceTab('social')}
              >
                Social post
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={evidenceTab === 'markdown'}
                className="crm-chip-toggle"
                data-active={evidenceTab === 'markdown' ? 'true' : undefined}
                onClick={() => setEvidenceTab('markdown')}
              >
                Markdown Research Brief
              </button>
            </div>
            {evidenceDrop.loss_themes.length > 0 && (
              <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
                {evidenceDrop.loss_themes.slice(0, 3).map((t) => (
                  <span key={t.theme} className="crm-pill">
                    {t.theme}: {t.share_pct}%
                  </span>
                ))}
              </div>
            )}
          </div>

          <pre
            className="crm-mono"
            style={{
              margin: 0,
              padding: '0.75rem',
              borderRadius: '8px',
              border: '1px solid var(--ds-line)',
              backgroundColor: 'var(--ds-subtle)',
              fontSize: '0.75rem',
              lineHeight: 1.5,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              maxWidth: '100%',
            }}
          >
            {evidenceTab === 'social' ? evidenceDrop.linkedin_post : evidenceDrop.markdown}
          </pre>
        </div>
      )}

      {loading ? <>
        {view === 'Sales' && <MetricStrip label="Sales totals" items={['Open deals', 'Expected', 'Won', 'Quotes accepted'].map(label => ({label, value:'···'}))}/>}
        <DataTable<never> label={view === 'Sales' ? 'Deals by current stage' : view} rows={[]} columns={[]} rowId={() => ''} state="loading"/>
      </> : <>

      {view === 'Sales' && <>
        {measures ? <MetricStrip label="Sales across unarchived deals and all quotes" items={[
          {label:'Open deals', value:mixedOpen ? 'Multiple currencies' : amount(measures.open_pipeline_cents), caption:openCount == null ? 'Open count unavailable' : openCount + (openCount === 1 ? ' deal' : ' deals')},
          {label:'Expected', value:mixedOpen ? 'Multiple currencies' : amount(measures.weighted_pipeline_cents), caption:'By chance to win'},
          {label:'Won', value:mixedWon ? 'Multiple currencies' : amount(measures.closed_won_revenue_cents), caption:measures.win_rate_bps == null || measures.deals_won + measures.deals_lost === 0 || ![measures.deals_won, measures.deals_lost, measures.win_rate_bps].every(Number.isFinite) ? 'Win rate unavailable' : measures.deals_won + ' won · ' + measures.deals_lost + ' lost · ' + measures.win_rate_bps / 100 + '% of closed deals won'},
          {label:'Quotes accepted', value:![measures.quotes_accepted, measures.quotes_issued].every(Number.isFinite) ? 'Unavailable' : measures.quotes_accepted + ' of ' + measures.quotes_issued, caption:measures.quote_acceptance_rate_bps == null || !measures.quotes_issued || !Number.isFinite(measures.quote_acceptance_rate_bps) ? denied ? 'Access limited' : 'Quote totals unavailable' : Math.round(measures.quote_acceptance_rate_bps / 100) + '%'},
        ]}/> : unavailable('Sales totals')}
        {stages.length ? <section className="crm-card">
          <div className="crm-section-head"><h2>Deals by current stage</h2>
            <span>{stages.every(stage => Number.isFinite(stage.deal_count)) ? stages.reduce((sum,stage) => sum + stage.deal_count,0) + ' deals' : 'Total unavailable'}</span></div>
          <p className="crm-help">Sales totals use deal status across unarchived deals. These rows show current pipeline positions. A won deal can remain in an earlier stage.</p>
          {stages.map(stage => <div className="crm-stage-bar" key={stage.slug}>
            <span>{stage.name}</span>
            <div><div style={{width:((stage.deal_count || 0) / Math.max(1,...stages.map(s=>s.deal_count || 0)) * 100)+'%'}} /></div>
            <span>{Number.isFinite(stage.deal_count) ? stage.deal_count + (stage.deal_count === 1 ? ' deal' : ' deals') : '—'}</span>
            <strong>{(stage.amounts ?? [stage.deal_count === 0 ? '—' : salesAmount(stage.raw_cents)]).map(value=><span key={value}>{value}</span>)}</strong>
          </div>)}
        </section> : unavailable('Stages')}
        <section className="crm-card crm-risk-table" aria-label="At-risk deals">
          <div className="crm-section-head"><h2>Deals to look at</h2><Link href="/pipeline" className="crm-btn crm-btn-sm">Open pipeline</Link></div>
          {overdueDeals ? <DataTable label="At-risk deals" compactColumns={['deal','age','owner','amount']} rows={overdueDeals} rowId={deal => deal.id}
            rowHref={deal => `/records/deal/${encodeURIComponent(deal.id)}`} LinkComponent={Link}
            message="No open deals have reached their stage limit."
            columns={[
              {id:'deal', label:'Deal', width:'42%', phone:'primary', cell:deal => deal.company ?? deal.title, detail:deal => deal.company ? deal.title : undefined},
              {id:'age', label:'Why', width:'29%', phone:'state', cell:deal => <span className="crm-job-failed" title={deal.stage}>{deal.age}</span>},
              {id:'owner', label:'Owner', phone:'extra', cell:deal => <><Initials name={deal.owner}/>{deal.owner}</>},
              {id:'amount', label:'Amount', phone:'value', align:'right', cell:deal => deal.amount},
            ]}/> : <p className="crm-dim">Deal-level stage limits are unavailable.</p>}
        </section>
        {!totals && !denied && unavailable('Forecast')}
      </>}

      {view === 'Where leads come from' && <>
      {originBuckets ? (
      <>
        {originMissingFx && !originBuckets.calibration_alerts.some(alert => alert.code === 'MISSING_FX') && (
          <div className="crm-subtle-banner" role="status">{originMissingFx}</div>
        )}
        {originBuckets && originBuckets.calibration_alerts.some(alert => alert.severity === "warn") && (
          <div style={{ display: 'grid', gap: '0.375rem' }}>
            {originBuckets.calibration_alerts.filter(alert => alert.severity === "warn").map((alert) => (
              <div
                key={alert.code}
                className="crm-subtle-banner"
                style={{
                  backgroundColor: alert.severity === 'warn' ? 'var(--ds-warning-soft)' : 'var(--ds-brand-soft)',
                  color: alert.severity === 'warn' ? 'var(--ds-warning)' : 'var(--ds-brand)',
                }}
              >
                <div>
                  <strong>{alert.title}.</strong> {alert.detail}
                </div>
              </div>
            ))}
          </div>
        )}

        {!originBuckets || originBuckets.buckets.length === 0 ? (
          <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
            No sources recorded yet.
          </p>
        ) : (
          <div className="crm-table-wrap" style={{ overflowX: 'auto', maxWidth: '100%' }}>
            <table className="crm-table crm-sources" style={{ width: '100%', minWidth: '38rem' }}>
              <thead>
                <tr>
                  <th>Came from</th><th>Leads</th><th>Won</th><th>Lost</th><th>Win rate</th>
                  <th>Won amount</th><th>Per lead</th><th>Avg. days to close</th>
                </tr>
              </thead>
              <tbody>
                {originBuckets.buckets.map((row) => (
                  <tr key={row.bucket}>
                    <td data-label="Source">
                      {row.label}

                    </td>
                    <td data-label="Leads" className="crm-num" style={{ textAlign: 'right' }}>{row.leads_count}</td>
                    <td data-label="Won" className="crm-num">{row.won_deals_count}</td>
                    <td data-label="Lost" className="crm-num">{row.lost_deals_count}</td>
                    <td data-label="Win rate" className="crm-num" style={{ textAlign: 'right' }}>
                      {row.win_rate_bps != null && row.won_deals_count + row.lost_deals_count > 0 ? `${Math.round(row.win_rate_bps / 100)}%` : '—'}
                    </td>
                    <td data-label="Won amount" className="crm-num" style={{ textAlign: 'right' }}>
                      {amount(row.won_revenue_cents, originBuckets.currency ?? 'USD')}
                    </td>
                    <td data-label="Per lead" className="crm-num" style={{ textAlign: 'right' }}>
                      {row.leads_count > 0 ? amount(row.revenue_per_lead_cents, originBuckets.currency ?? 'USD') : '—'}
                    </td>
                    <td data-label="Avg. days to close" className="crm-num" style={{ textAlign: 'right' }}>
                      {row.avg_won_days_in_motion == null && row.avg_lost_days_in_motion == null ? '—' : (
                        <div>
                          {row.avg_won_days_in_motion != null && <div>Won {row.avg_won_days_in_motion}</div>}
                          {row.avg_lost_days_in_motion != null && <div>Lost {row.avg_lost_days_in_motion}</div>}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {originBuckets.buckets.length > 0 && (
          <p className="crm-help crm-report-note">
            All dates, excluding archived deals. We use recorded days to close when available.
            Otherwise we count from first contact or record creation to the closing date or last update.
            Invalid dates can count as zero days.
          </p>
        )}
      </>
      ) : unavailable('Sources')}
      {(originBuckets || funnel) && <div className="crm-source-tables">
        {funnel && <section className="crm-card">
          <div className="crm-section-head"><h2>How people say they heard of you</h2></div>
          {!Array.isArray(funnel.self_reported_sources) ? <p>Responses unavailable.</p>
            : !funnel.self_reported_sources.length ? <p>No responses recorded.</p>
            : <>
              <p className="crm-help crm-report-note">Up to 8 sources by response count, across all dates.</p>
              <table className="crm-table"><tbody>
                {funnel.self_reported_sources.map(src => <tr key={src.bucket}>
                  <td>{formatHumanLabel(src.bucket)}</td>
                  <td style={{ textAlign: 'right' }} title={src.tier_1_count == null ? undefined : src.tier_1_count + ' top priority'}>{src.count ?? '—'}</td>
                </tr>)}
              </tbody></table>
            </>}
        </section>}
        {originBuckets && <section className="crm-card">
          <div className="crm-section-head"><h2>Which leads go to a person</h2><Link href="/catalog?tab=forms" className="crm-btn crm-btn-sm">Change limits</Link></div>
          <table className="crm-table"><tbody>
            <tr><td>Top score, a person at once</td><td>{originBuckets.motion_lanes.high_count}</td></tr>
            <tr><td>Middle, a sequence</td><td>{originBuckets.motion_lanes.mid_count}</td></tr>
            <tr><td>Low, newsletter only</td><td>{originBuckets.motion_lanes.low_count}</td></tr>
          </tbody></table>
        </section>}
      </div>}
      {funnel ? <div className="crm-table-wrap">
        <table className="crm-table crm-link-access" aria-label="Page and link access">
          <thead><tr><th>Page or link</th><th>Type</th><th style={{textAlign:"right"}}>Access events</th><th>Last activity</th></tr></thead>
          <tbody>{funnel.top_forms.map(item => <tr key={item.id}>
            <td data-label="Page or link" title={item.slug}>{item.title}</td>
            <td data-label="Type">{item.mode === 'site_tracker' ? 'Tracker' : item.mode === 'booking_link' ? 'Booking' : 'Form'}</td>
            <td data-label="Access events" style={{textAlign:"right"}}>{item.access_count?.toLocaleString() ?? '—'}</td>
            <td data-label="Last activity">{item.last_accessed_at ? formatRelativeTime(item.last_accessed_at) : '—'}</td>
          </tr>)}</tbody>
        </table>
        <p className="crm-help crm-report-note">Up to 8 links by access count across all dates, excluding revoked links. Access events can include repeat visits.</p>
        {!funnel.top_forms.length && <p>No links to show.</p>}
      </div> : unavailable('Website activity and form responses')}
      <Disclosure id="web-signals" summary="More source details">
        {originBuckets && <>
          {originBuckets.calibration_alerts.filter(alert => alert.severity !== 'warn').map(alert =>
            <p key={alert.code}>{alert.title}. {alert.detail}</p>)}
          <p>Promoted · {originBuckets.motion_lanes.promoted_count}</p>
          <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>

            <button
              type="button"
              className="crm-btn crm-btn-sm"
              onClick={() =>
                dispatchRevenueAgentAsk({
                  question:
                    'Analyze our GTM Origin-Bucket ROI, HIGH/MID/LOW motion lane shares against the 5% manual target, and buyer-verbatim closed-lost reasons. Recommend scoring threshold and channel budget adjustments.',
                  routeContext: '/reports',
                })
              }
            >
               Review lead scores
            </button>
          </div>
        </>}
        <nav aria-label="Lead sources" className="crm-panel-buttons">
          <Link className="crm-btn crm-btn-sm" href="/catalog?tab=forms">Forms</Link>
          <Link className="crm-btn crm-btn-sm" href="/catalog?tab=calendars">Booking links</Link>
        </nav>
        {originBuckets && <>
        <Disclosure summary="Follow-up by source">
          <p>{originBuckets.motion_lanes.high_share_pct == null ? "Unavailable" : originBuckets.motion_lanes.high_share_pct + "%"} personal follow-up · target {originBuckets.motion_lanes.target_high_share_pct}% · {originBuckets.totals.active_buckets} active sources</p>
          {originBuckets.buckets.map(row=><p key={row.bucket}>{row.label} · {row.high_lane_count} personal · {row.mid_lane_count} assisted · {row.low_lane_count} nurture</p>)}
          <Disclosure summary="For developers">{originBuckets.buckets.map(row=><p key={row.bucket}>{row.label} · {row.bucket}</p>)}</Disclosure>
        </Disclosure>
        {originBuckets && originBuckets.recent_loss_reasons.length > 0 && (
          <div style={{ display: 'grid', gap: '0.4375rem', paddingTop: '0.25rem' }}>
            <div style={{ fontSize: '0.8125rem', fontWeight: 600 }}>Why buyers said no</div>
            {originBuckets.recent_loss_reasons.slice(0, 4).map((item) => (
              <Link
                key={`${item.deal_id}:${item.recorded_at}`}
                href={`/records/deal/${encodeURIComponent(item.deal_id)}`}
                style={{
                  display: 'grid',
                  gap: '0.25rem',
                  padding: '0.625rem 0.75rem',
                  borderTop: '1px solid var(--ds-line)',
                  textDecoration: 'none',
                  color: 'inherit',
                }}
              >
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.375rem' }}>
                  <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                    <strong style={{ fontSize: '0.8125rem' }}>{item.deal_title}</strong>
                    <span className="crm-pill">{item.origin_label}</span>
                    {item.competitor && <span className="crm-pill crm-pill-warn">vs. {item.competitor}</span>}
                  </div>
                  <span className="crm-dim crm-num" style={{ fontSize: '0.75rem' }}>
                    {amount(item.amount_cents, originBuckets.currency ?? 'USD')} · {item.time_in_motion_days}d in motion
                  </span>
                </div>
                <p style={{ margin: 0, fontSize: '0.8125rem', color: 'var(--ds-ink-2)' }}>
                  &ldquo;{item.reason_for_loss}&rdquo;
                </p>
              </Link>
            ))}
          </div>
        )}
        </>}
      {funnel && (
      <div className="crm-card" style={{ gap: '0.875rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
            <Radar size={15} /> Website visits, leads and bookings
          </h2>
          <Link href="/catalog?tab=forms" className="crm-btn crm-btn-sm">
            Manage Forms &amp; Tracker
          </Link>
        </div>

        <MetricStrip label="Website activity" items={[
          {label:'Active forms and trackers', value:funnel.active_forms + funnel.active_trackers, caption:funnel.active_forms + ' forms · ' + funnel.active_trackers + ' trackers'},
          {label:'Form and portal view events', value:funnel.form_and_portal_views, caption:funnel.active_booking_links + ' active booking links'},
          {label:'Qualified web leads', value:funnel.qualified_web_leads, caption:funnel.grade_a_leads + ' grade A leads'},
          {label:'Hot intent signals', value:funnel.hot_intent_signals, caption:funnel.bookings_confirmed + ' confirmed meetings'},
        ]}/>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 17rem), 1fr))', gap: '0.875rem' }}>
          <div style={{ display: 'grid', gap: '0.5rem', alignContent: 'start', minWidth: 0 }}>
            <div style={{ fontSize: '0.8125rem', fontWeight: 600 }}>Recent Hot Intent &amp; Qualified Leads</div>
            {!funnel || funnel.recent_signals.length === 0 ? (
              <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                No website lead scores or archway.js intent bursts recorded yet. Mint a form or install archway.js in Web Forms &amp; Embeds.
              </p>
            ) : (
              <div style={{ display: 'grid', gap: '0.4375rem' }}>
                {funnel.recent_signals.slice(0, 6).map((sig) => (
                  <Link
                    key={sig.id}
                    href={`/records/${encodeURIComponent(sig.object_slug)}/${encodeURIComponent(sig.record_id)}`}
                    style={{
                      display: 'grid',
                      gap: '0.25rem',
                      padding: '0.5625rem 0.6875rem',
                      borderTop: '1px solid var(--ds-line)',
                      textDecoration: 'none',
                      color: 'inherit',
                      minWidth: 0,
                    }}
                  >
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                      <span className={`crm-pill ${sig.source === 'web_tracker' ? 'crm-pill-agent' : 'crm-pill-ok'}`}>
                        {sig.source === 'web_tracker' ? 'Intent Signal' : sig.grade ? `Grade ${sig.grade}` : 'Web Lead'}
                      </span>
                      {sig.gtm_tier && (
                        <span className={`crm-pill ${sig.gtm_tier === 'tier_1' ? 'crm-pill-warn' : ''}`}>
                          {sig.gtm_tier === 'tier_1' ? 'Tier 1' : sig.gtm_tier === 'tier_2' ? 'Tier 2' : 'Tier 3'}
                        </span>
                      )}
                      {typeof sig.score === 'number' && (
                        <span className="crm-pill crm-mono">{sig.score}/100</span>
                      )}
                      {sig.self_reported_source && (
                        <span className="crm-pill">Heard: {sig.self_reported_source}</span>
                      )}
                      {sig.utm_source && <span className="crm-pill crm-mono">Source · {sig.utm_source}</span>}
                      <span className="crm-dim" style={{ marginLeft: 'auto', fontSize: '0.75rem' }}>
                        {formatRelativeTime(sig.created_at)}
                      </span>
                    </div>
                    <span style={{ fontSize: '0.8125rem', overflowWrap: 'anywhere' }}>
                      {sig.summary}
                    </span>
                    {((sig.viewed_paths && sig.viewed_paths.length > 0) ||
                      (sig.skipped_paths && sig.skipped_paths.length > 0) ||
                      sig.stuck_signal) && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem', fontSize: '0.75rem' }}>
                        {sig.viewed_paths && sig.viewed_paths.length > 0 && (
                          <span className="crm-dim crm-mono">Viewed: {sig.viewed_paths.slice(0, 3).join(', ')}</span>
                        )}
                        {sig.skipped_paths && sig.skipped_paths.length > 0 && (
                          <span className="crm-dim crm-mono">Skipped: {sig.skipped_paths.slice(0, 3).join(', ')}</span>
                        )}
                        {sig.stuck_signal && (
                          <span style={{ color: 'var(--ds-warn)', fontWeight: 600 }}>{sig.stuck_signal}</span>
                        )}
                      </div>
                    )}
                  </Link>
                ))}
              </div>
            )}
          </div>

        </div>
      </div>
      )}
      {attribution ? <section className="crm-card">
        <h2>Channel credit · All dates{attribution.sample && ' · Sample data'}</h2>
        <p className="crm-help">
          Credit splits deal value across touches. Lost deals count toward activity but add no credit.
          Archived deals and deals missing a required exchange rate are excluded.
        </p>
        <p className="crm-help">
          Missing prices count as zero. Missing deal currencies default to USD.
          A dash means the figure or reporting currency is unavailable.
        </p>
        {!attribution.rows.length && <p>No channel credit to show.</p>}
        {attribution.rows.map(row => <div key={row.channel} className="crm-section-head">
          <span style={{ overflowWrap: 'anywhere' }}>
            {formatHumanLabel(row.channel)} · {row.deals ?? '—'} {row.deals === 1 ? 'deal' : 'deals'} · {row.touches ?? '—'} {row.touches === 1 ? 'touch' : 'touches'}
          </span>
          <span style={{ overflowWrap: 'anywhere' }}>
            Won {creditAmount(row.won, attribution.currency)} · Open {creditAmount(row.open, attribution.currency)} · Total {creditAmount(row.total, attribution.currency)}
          </span>
        </div>)}
      </section> : unavailable('Channel attribution')}
      </Disclosure>
      </>}
      {view === 'Renewals' && <>
      {renewals ? (
      <div className="crm-runs" style={{ gap: '0.875rem' }}>
        {renewals.source_incomplete && <p role="status">Some companies or deals are missing. Counts and lists are partial. Revenue totals and retention are unavailable.</p>}
        {renewals.counts.overdue > 0 && <p role="alert">{renewals.counts.overdue} {renewals.counts.overdue === 1 ? 'renewal is' : 'renewals are'} overdue.</p>}
        <MetricStrip label="Recurring revenue" items={[
          {label:'Yearly supply, now', value:amount(renewals.active_arr_cents, renewals.active_arr_currency), caption:renewals.customer_count == null ? 'Account count unavailable' : renewals.customer_count === 1 ? '1 company' : renewals.customer_count + ' companies'},
          {label:'Per month', value:amount(renewals.implied_mrr_cents, renewals.implied_mrr_currency)},
          {label:'Kept and grown', value:renewals.net_dollar_retention_bps == null ? '—' : renewals.net_dollar_retention_bps / 100 + '%', caption:renewals.retention_unavailable_reason ?? 'Implied net retention'},
          {label:'Renewing in 90 days', value:renewals.source_incomplete ? 'Unavailable' : renewalWindowAmount(renewing, upcomingCount), caption:!Number.isFinite(upcomingCount) ? 'Not known' : upcomingCount === 1 ? '1 company' : upcomingCount + ' companies'},
        ]}/>

        <DataTable label="Upcoming renewals" compactColumns={['company','date','window','amount']} rows={renewals.upcoming_renewals}
          rowId={item => `${item.company_id ?? ''}:${item.deal_id ?? ''}:${item.renewal_date}`}
          rowHref={item => item.deal_id ? `/records/deal/${encodeURIComponent(item.deal_id)}`
            : item.company_id ? `/records/company/${encodeURIComponent(item.company_id)}` : '/directory/company'} LinkComponent={Link}
          message="No customer renewals fall inside the next 90 days."
          columns={[
            {id:'company', label:'Company', width:'39%', phone:'primary', cell:item => <><Initials name={item.company_name}/>{item.company_name}
              <span className="crm-renewal-owner crm-help">Owner · {recordOwnerLabel(item.owner_id, item.owner_name)}</span>
              {item.risk_reasons.length > 0 && <span className="crm-help block">{item.risk_reasons.join(' · ')}</span>}</>},
            {id:'date', label:'Renews', phone:'state', cell:item => formatShortDate(item.renewal_date)},
            {id:'window', label:'In', phone:'secondary', cell:item => item.days_until_renewal == null ? 'Unavailable' : item.days_until_renewal < 0
              ? <span className="crm-job-failed">{Math.abs(item.days_until_renewal)} days overdue</span> : `${item.days_until_renewal} days`},
            {id:'owner', label:'Owner', cell:item => <><Initials name={recordOwnerLabel(item.owner_id, item.owner_name)}/>{recordOwnerLabel(item.owner_id, item.owner_name)}</>},
            {id:'amount', label:'Per year', phone:'value', align:'right', cell:item => amount(item.arr_cents, item.currency)},
          ]}
          rowActions={item => item.company_id && <Button size="sm" variant="secondary"
            onClick={() => setRenewalCompany({id:item.company_id!, name:item.company_name})}>New deal</Button>}/>
        <SubscriptionsAndNdrPanel mode="org" />
        {renewalCompany && <CreateRecordDialog open initialObjectSlug="deal" initialCompany={renewalCompany}
          defaultOpenRecord onClose={() => setRenewalCompany(null)}/>}
        {reviewRenewals && <SidePanel title="Draft renewal follow-ups" onClose={() => {if (!queueingRenewals) setReviewRenewals(false);}}
          footer={<div className="crm-panel-buttons">
            <Button variant={draftsBlocked ? "secondary" : "ink"} disabled={draftsBlocked} onClick={() => void queueRenewalDrafts()}>
              {queueingRenewals ? 'Queueing…' : 'Queue drafts'}
            </Button>
            <Button variant="secondary" disabled={queueingRenewals} onClick={() => setReviewRenewals(false)}>Cancel</Button>
          </div>}>
          <div className="crm-record-form">
            {notice && <Notice error title={notice}/>}
            {renewalRefused && <p className="crm-help">Your role cannot queue these drafts. Ask a CRM administrator to check your renewal permissions.</p>}
            {atRisk.map(item => {
              let reason = 'Review before contacting the buyer';
              if (!Number.isFinite(item.days_until_renewal)) reason = 'Renewal date not known';
              else if (item.days_until_renewal > renewalWindowDays) reason = 'Outside the 60-day window';
              else if (!candidates.includes(item)) reason = 'Outside the first five';
              return <div key={String(item.company_id) + item.renewal_date}>
                <span className="crm-report-lead">Renewal at risk</span>
                <p className="crm-help">{item.company_name} · {reason}</p>
                {candidates.length > 0 && !candidates.includes(item) && <p className="crm-help">{item.risk_reasons.join(' · ')}</p>}
              </div>;
            })}
            {!reviewRows.length && <p role="status">No eligible renewals to draft for.</p>}
            {reviewRows.length > 0 && <div className="crm-framed"><table className="crm-table"><thead><tr><th>Customer</th><th>Owner</th></tr></thead>
              <tbody>{reviewRows.map(item =>
                <tr key={String(item.company_id) + item.renewal_date}><td><span className="crm-report-lead">{item.company_name}</span>
                  {item.days_until_renewal < 0 && <p className="crm-job-failed">{Math.abs(item.days_until_renewal)} days overdue</p>}
                  {item.deal_title && <p className="crm-help">{item.deal_title}</p>}
                  <p className="crm-help">{item.risk_reasons.join(' · ')}</p></td><td>{recordOwnerLabel(item.owner_id, item.owner_name)}</td></tr>)}</tbody>
            </table></div>}
            <label className="crm-form-field"><span className="crm-form-label">Next step</span>
              <CrmSelect ariaLabel="Next step" className="crm-renewal-action" disabled={loading || queueingRenewals || renewalRefused} value="draft" onChange={() => {}}
                options={[{value: 'draft', label: 'Draft an email for Today'}]} />
            </label>
            <p className="crm-help">CRM chooses up to five eligible accounts, overdue or renewing in the next 60 days. Drafts wait in Today for review. Nothing is sent or renewed.</p>
          </div>
        </SidePanel>}
      </div>
      ) : unavailable('Renewals')}
      </>}
      {view === 'Buying groups' && <>
      {threadingGaps ? (
      <div className="crm-runs" style={{ gap: '0.875rem' }}>
        <MetricStrip label="Contacts on open deals" items={[
          {label:threadingGaps.gaps.some(gap => gap.stakeholder_count === 0) ? 'Big open deals with one or no contacts' : 'Big open deals with one contact', value:threadingGaps.single_threaded_count},
          {label:'With no champion', value:threadingGaps.missing_champion_count},
          {label:'People per deal', value:threadingGaps.avg_stakeholders_per_deal, caption:threadingGaps.open_deals_evaluated == null ? undefined : 'Across ' + threadingGaps.open_deals_evaluated + ' deals'},
          {label:'Amount at risk', value:salesAmount(threadingGaps.at_risk_pipeline_cents)},
        ]}/>

        <p className="crm-help">
          Open deals with at most one contact or a missing champion or budget owner. Minimum amount {salesAmount(threadingGaps.min_amount_cents)}.
        </p>
        <DataTable label="Buying-group gaps" compactColumns={['deal','contacts','missing','amount']} rows={threadingGaps.gaps} rowId={gap => gap.deal_id}
          rowHref={gap => `/records/deal/${encodeURIComponent(gap.deal_id)}`} LinkComponent={Link}
          message="No high-value open deal in this report has a flagged buying-group gap."
          columns={[
            {id:'deal', label:'Deal', width:'30%', phone:'primary', cell:gap => gap.company_name || gap.deal_title,
              detail:gap => gap.company_name ? gap.deal_title : undefined},
            {id:'contacts', label:'Contacts', phone:'secondary', cell:gap => contacts.get(gap.deal_id) ?? gap.stakeholder_count ?? '—'},
            {id:'missing', label:'Missing', width:'27%', phone:'extra', cell:gap => gap.missing_roles.length
              ? gap.missing_roles.map(role => <span key={role} className="crm-result-warning">
                  {role === 'economic_buyer' ? 'A person who decides' : role === 'champion' ? 'A champion inside' : formatHumanLabel(role)}
                </span>)
              : 'More contacts'},
            {id:'amount', label:'Amount', width:'13%', phone:'extra', align:'right', cell:gap => salesAmount(gap.amount_cents)},
          ]}
          rowActions={gap => <Button variant="secondary" size="sm" disabled={queueingThreading}
            onClick={() => setReviewGap(gap)}>Suggest contact</Button>}/>
        {reviewGap && <SidePanel title="Buying groups" onClose={() => setReviewGap(null)}>
          <div><h3 className="crm-report-lead">{reviewGap.company_name}</h3>
            <p className="crm-help">{reviewGap.deal_title} · {salesAmount(reviewGap.amount_cents)}</p>
          </div>
          <dl className="crm-plain-facts">
            <dt>{reviewGap.stakeholder_count === 1 ? 'Known contact' : 'Known contacts'}</dt><dd>{contacts.get(reviewGap.deal_id) ?? reviewGap.stakeholder_count ?? 'Not known'}</dd>
            <dt>Missing role</dt><dd>{reviewGap.missing_roles.map(role => formatHumanLabel(role)).join(', ') || 'Not specified'}</dd>
          </dl>
          <p className="crm-help">Ask for a contact suggestion in Today. No email will be sent.</p>
          <Button variant="ink" disabled={queueingThreading} onClick={() => {
            void handleQueueThreading([reviewGap.deal_id]); setReviewGap(null);
          }}>Queue suggestion</Button>
        </SidePanel>}
      </div>
      ) : unavailable('Buying groups')}
      </>}
      {view === 'Lost deals' && <>
      {revivalRadar ? (
      <div className="crm-runs" style={{ gap: '0.875rem' }}>
        {revivalMissingFx && (
          <div className="crm-subtle-banner" role="status">
            <strong>Incomplete FX coverage.</strong> {revivalMissingFx}
          </div>
        )}
        <MetricStrip label="Follow-up windows" items={[
          {label:'Time to ask again', value:revivalRadar.counts.ready_now, caption:revivalAmount(revivalRadar.counts.ready_now, 'ready_now')},
          {label:'In the next 30 days', value:revivalRadar.counts.next_30d, caption:revivalAmount(revivalRadar.counts.next_30d, 'next_30d')},
          {label:'In 2 to 3 months', value:revivalRadar.counts.next_60d + revivalRadar.counts.next_90d, caption:revivalAmount(revivalRadar.counts.next_60d + revivalRadar.counts.next_90d, 'next_60d', 'next_90d')},
          {label:`Could come back (${revivalCurrency})`, value:mixedCurrencies(revivalRadar.items) ? 'Multiple currencies' : amount(revivalRadar.total_revivable_pipeline_cents, revivalCurrency), caption:revivalRadar.total_revivable_deals + ' lost deals'},
        ]}/>

        {reviewRevivals.length > 0 && <SidePanel title="Lost deals" onClose={() => setReviewRevivals([])}>
          {revivalRadar.items.filter(item => reviewRevivals.includes(item.deal_id)).map(item =>
            <section key={item.deal_id}><h3 className="crm-report-lead">{item.company_name}</h3><p className="crm-help">{amount(item.amount_cents, item.currency || revivalCurrency)}{item.days_until_revival <= 0 && ' · Ready to revisit'}</p>
              <dl className="crm-plain-facts"><dt>Next check</dt><dd>{item.days_until_revival <= 0 ? 'Now' : formatShortDate(item.revival_date)}</dd>
              <dt>Reason</dt><dd>{item.reason_for_loss || 'Not known'}</dd></dl>
              </section>)}
          <p className="crm-help">{reviewRevivals.length > 1 ? 'Drafts wait' : 'The draft waits'} in Today. No email will be sent.</p>
          <Button variant="ink" disabled={queueingRevivals} onClick={() => {
            void handleQueueRevivals(reviewRevivals); setReviewRevivals([]); setSelectedRevivals([]);
          }}>{reviewRevivals.length === 1 ? 'Queue follow-up' : 'Queue drafts'}</Button>
        </SidePanel>}
        <DataTable label="Lost deal follow-ups" compactColumns={['company','date','amount']} rows={revivalRadar.items} rowId={item => item.deal_id}
          rowHref={item => `/records/deal/${encodeURIComponent(item.deal_id)}`} LinkComponent={Link}
          message="No lost deals have a date to follow up."
          columns={[
            {id:'company', label:'Company', width:'23%', phone:'primary', cell:item => <><Initials name={item.company_name || item.deal_title}/>{item.company_name || item.deal_title}</>},
            {id:'reason', label:'In their words', width:'39%', phone:'extra', cell:item => item.reason_for_loss ? <q>{item.reason_for_loss}</q> : 'No reason recorded'},
            {id:'date', label:'Ask again', phone:'state', cell:item => item.days_until_revival <= 0 ? <span className="crm-result-warning">Now</span> : formatShortDate(item.revival_date)},
            {id:'amount', label:'Amount', width:'13%', phone:'value', align:'right', cell:item => amount(item.amount_cents, item.currency || revivalCurrency)},
          ]}
          rowActions={item => <Button variant="secondary" size="sm" disabled={queueingRevivals}
            onClick={() => setReviewRevivals([item.deal_id])}>Draft email</Button>}/>
            {reviewEligible && <SidePanel title="Review eligible deals" onClose={() => setReviewEligible(false)}>
              <p>Queue up to five eligible follow-ups within 60 days in Today. No email will be sent.</p>
              <Button variant="ink" disabled={queueingRevivals} onClick={() => {setReviewEligible(false); void handleQueueRevivals();}}>Queue drafts</Button>
            </SidePanel>}
        <p className="crm-help">The reasons come from what you write when you close a deal as lost.</p>
      </div>
      ) : unavailable('Lost deals')}
      </>}
      </>}
      <div hidden={view !== 'Your charts'}>
      <CustomWidgetsSection
        visible={view === 'Your charts'}
        initialWidgets={widgetBoot.widgets}
        initialResults={widgetBoot.results}
        initialObjects={widgetBoot.objects}
        deferLoad={!widgetBoot.loaded}
      />
      </div>
    </div>
  );
}

function salesAmount(cents: number | null) {
  if (cents == null || !Number.isFinite(Number(cents))) return '—';
  return amount(cents);
}

export function amount(cents: number | null, currency?: string | null) {
  return cents == null || !Number.isFinite(Number(cents)) ? "Unavailable" : currency ? formatCurrencyCents(cents, currency) : (cents / 100).toLocaleString('en-US', { maximumFractionDigits: 2 }) + ' · Currency unavailable';
}
