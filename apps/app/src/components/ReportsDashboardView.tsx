'use client';

import { ownerDisplay } from '@/lib/owner-display';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { BarChart3, Camera, Check, Clock, Copy, Download, ExternalLink, FileSpreadsheet, GitBranch, Radar, RefreshCw, Repeat, Send, ShieldCheck, Target, TrendingUp, Users, FileText, SlidersHorizontal, ListPlus } from 'lucide-react';
import { CrmSelect, type CrmSelectOption } from '@/components/CrmSelect';
import { formatCurrencyCents, formatHumanLabel, formatRelativeTime } from '@/lib/format';
import { dispatchRevenueAgentAsk } from '@/lib/revenue-agent-events';
import { CustomWidgetsSection } from './CustomWidgetsSection';

interface RevenueMeasures {
  open_pipeline_cents: number;
  weighted_pipeline_cents: number;
  closed_won_revenue_cents: number;
  deals_created: number;
  deals_won: number;
  deals_lost: number;
  win_rate_bps: number;
  quotes_issued: number;
  quotes_accepted: number;
  quote_acceptance_rate_bps: number;
  bookings_confirmed: number;
}

interface StageSummary {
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
    quota_cents: number;
    closed_won_cents: number;
    commit_cents: number;
    best_case_cents: number;
    weighted_pipeline_cents: number;
    deal_count: number;
    attainment_bps?: number | null;
  }>;
}

interface AttributionRow {
  channel: string;
  touch_count: number;
  deal_count: number;
  closed_won_credit_cents: number;
  open_pipeline_credit_cents: number;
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

interface RenewalRadarData {
  generated_at: string;
  active_arr_cents: number;
  implied_mrr_cents: number;
  expansion_pipeline_cents: number;
  renewal_pipeline_cents: number;
  at_risk_renewal_arr_cents: number;
  net_dollar_retention_bps: number;
  customer_count: number;
  counts: {
    overdue: number;
    next_30d: number;
    next_60d: number;
    next_90d: number;
    total_upcoming: number;
  };
  upcoming_renewals: Array<{
    company_id: string | null;
    company_name: string;
    deal_id: string | null;
    deal_title: string | null;
    owner_id: string | null;
    arr_cents: number;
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
    high_share_pct: number;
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
    overall_win_rate_bps: number;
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
    win_rate_bps: number;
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
    overall_win_rate_pct: number;
    quote_acceptance_pct: number;
    high_lane_share_pct: number;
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
  quarter: string;
  currency: string;
  generated_at: string;
  headline: string;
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
    high_lane_share_pct: number;
    top_origin_bucket: string | null;
    revivable_pipeline_currency?: string;
    missing_fx_pairs?: string[];
    revivable_pipeline_cents: number;
    ready_revivals: number;
    single_threaded_deals: number;
    threading_at_risk_cents: number;
    dreaming_has_drift: boolean;
  };
  recommended_actions: string[];
  markdown: string;
  slack_summary: string;
}

const QUARTERS = ['2026-Q4', '2027-Q1', '2027-Q2', '2027-Q3', '2027-Q4'] as const;
const QUARTER_OPTIONS: readonly CrmSelectOption[] = QUARTERS.map((q) => ({ value: q, label: q }));

/**
 * Resolves the currency used for revivable pipeline amounts without inheriting the
 * quarterly forecast currency, because attribution and revival totals convert to USD.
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
  digest: Pick<ExecutiveDigestPayload, 'currency' | 'gtm_command_center'>;
}) {
  const gtm = digest.gtm_command_center;
  if (!gtm) return null;
  const digestRevivalCurrency = resolveRevivalCurrency(gtm);
  const digestMissingFx = formatMissingFxNotice(gtm.missing_fx_pairs, 'digest');
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
      <span className="crm-pill crm-pill-agent">GTM Command Center</span>
      {gtm.top_origin_bucket && (
        <span className="crm-pill">Top Origin: {gtm.top_origin_bucket}</span>
      )}
      {digestMissingFx && (
        <span className="crm-pill crm-pill-warn">{digestMissingFx}</span>
      )}
      <span className="crm-pill">HIGH Lane: {gtm.high_lane_share_pct}%</span>
      <span className="crm-pill crm-pill-ok">
        Revivals Ready: {gtm.ready_revivals} ({formatCurrencyCents(gtm.revivable_pipeline_cents, digestRevivalCurrency)})
      </span>
      <span className={`crm-pill ${gtm.single_threaded_deals > 0 ? 'crm-pill-warn' : ''}`}>
        Single-Threaded: {gtm.single_threaded_deals} ({formatCurrencyCents(gtm.threading_at_risk_cents, digest.currency)})
      </span>
      <span className="crm-pill">
        Dreaming: {gtm.dreaming_has_drift ? 'Update ready' : 'Synced'}
      </span>
    </div>
  );
}

function parseBoardStages(boardObj: Record<string, unknown> | null | undefined): StageSummary[] {
  if (!boardObj) return [];
  if (Array.isArray(boardObj.stages)) {
    return boardObj.stages.map((s: Record<string, unknown>) => ({
      slug: String(s.slug ?? ''),
      name: String(s.name ?? s.slug ?? ''),
      probability_bps: Number(s.probability_bps ?? 0),
      deal_count: Array.isArray(s.deals) ? s.deals.length : Number(s.deal_count ?? 0),
      raw_cents: Number(s.raw_cents ?? 0),
      weighted_cents: Number(s.weighted_cents ?? 0),
    }));
  }
  if (Array.isArray(boardObj.columns)) {
    return boardObj.columns.map((col: Record<string, unknown>) => {
      const st = (col.stage ?? {}) as Record<string, unknown>;
      return {
        slug: String(st.slug ?? ''),
        name: String(st.name ?? st.slug ?? ''),
        probability_bps: Number(col.dealCount ?? (Array.isArray(col.deals) ? col.deals.length : 0)) >= 0
          ? Number(st.probability_bps ?? 0)
          : 0,
        deal_count: Number(col.dealCount ?? (Array.isArray(col.deals) ? col.deals.length : 0)),
        raw_cents: Number(col.rawCents ?? 0),
        weighted_cents: Number(col.weightedCents ?? 0),
      };
    });
  }
  return [];
}

export function ReportsDashboardView({ initialData = null }: { initialData?: Record<string, unknown> | null }) {
  const hasInitial = Boolean(initialData?.ok);
  const initAttr = (initialData?.attribution as { by_channel?: AttributionRow[] } | null | undefined)?.by_channel;

  const [quarter, setQuarter] = useState<string>('2026-Q4');
  const [measures, setMeasures] = useState<RevenueMeasures | null>(
    hasInitial && initialData?.measures ? (initialData.measures as RevenueMeasures) : null,
  );
  const [stages, setStages] = useState<StageSummary[]>(
    hasInitial ? parseBoardStages(initialData?.board as Record<string, unknown> | null) : [],
  );
  const [forecast, setForecast] = useState<ForecastData | null>(
    hasInitial && initialData?.forecast ? (initialData.forecast as ForecastData) : null,
  );
  const [attribution, setAttribution] = useState<AttributionRow[]>(
    hasInitial && Array.isArray(initAttr) ? initAttr : [],
  );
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
  const [queueingThreading, setQueueingThreading] = useState(false);
  const [queueingRevivals, setQueueingRevivals] = useState(false);
  const [generatingEvidence, setGeneratingEvidence] = useState(false);
  const [evidenceDrop, setEvidenceDrop] = useState<EvidenceDropData | null>(null);
  const [evidenceTab, setEvidenceTab] = useState<'linkedin' | 'markdown'>('linkedin');
  const [copiedEvidence, setCopiedEvidence] = useState(false);
  const [queueingRenewals, setQueueingRenewals] = useState(false);
  const [loading, setLoading] = useState(!hasInitial);
  const [capturing, setCapturing] = useState(false);
  const [generatingDigest, setGeneratingDigest] = useState(false);
  const [sendingDigest, setSendingDigest] = useState(false);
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
    setLoading(true);
    try {
      const bootRes = await fetch(`/api/crm/reports/bootstrap?quarter=${encodeURIComponent(quarter)}`)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      if (bootRes?.ok) {
        if (bootRes.measures) setMeasures(bootRes.measures);
        const parsedStages = parseBoardStages(bootRes.board as Record<string, unknown> | null);
        if (parsedStages.length > 0) setStages(parsedStages);
        if (bootRes.forecast) setForecast(bootRes.forecast);
        if (Array.isArray(bootRes.attribution?.by_channel)) {
          setAttribution(bootRes.attribution.by_channel);
        }
        if (bootRes.funnel) {
          setFunnel(bootRes.funnel as WebsiteFunnelData);
        }
        if (bootRes.renewals) {
          setRenewals(bootRes.renewals as RenewalRadarData);
        }
        if (bootRes.origin_buckets) {
          setOriginBuckets(bootRes.origin_buckets as OriginBucketsData);
        }
        if (bootRes.revival_radar) {
          setRevivalRadar(bootRes.revival_radar as RevivalRadarData);
        }
        if (bootRes.threading_gaps) {
          setThreadingGaps(bootRes.threading_gaps as ThreadingGapsData);
        }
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

      if (revRes?.measures) setMeasures(revRes.measures);
      const parsedStages = parseBoardStages(boardRes as Record<string, unknown> | null);
      if (parsedStages.length > 0) setStages(parsedStages);
      if (fcRes?.forecast) setForecast(fcRes.forecast);
      if (Array.isArray(attrRes?.attribution?.by_channel)) {
        setAttribution(attrRes.attribution.by_channel);
      }
      if (funnelRes?.funnel) {
        setFunnel(funnelRes.funnel as WebsiteFunnelData);
      }
      if (renewalRes?.renewals) {
        setRenewals(renewalRes.renewals as RenewalRadarData);
      }
      if (originRes?.origin_buckets) {
        setOriginBuckets(originRes.origin_buckets as OriginBucketsData);
      }
      if (revivalRes?.revival_radar) {
        setRevivalRadar(revivalRes.revival_radar as RevivalRadarData);
      }
      if (threadRes?.threading_gaps) {
        setThreadingGaps(threadRes.threading_gaps as ThreadingGapsData);
      }
    } finally {
      setLoading(false);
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
      const json = (await res.json().catch(() => null)) as { ok?: boolean; snapshot_date?: string; deal_count?: number } | null;
      if (res.ok && json?.ok) {
        setNotice(`Captured pipeline snapshot for ${json.snapshot_date ?? 'today'} (${json.deal_count ?? 0} deals).`);
      }
    } finally {
      setCapturing(false);
    }
  };

  const handleGenerateDigest = async (dispatchWebhooks = false) => {
    if (dispatchWebhooks) setSendingDigest(true);
    else setGeneratingDigest(true);
    setNotice(null);
    try {
      const res = await fetch('/api/crm/reports/executive-digest', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          quarter,
          currency: forecast?.currency ?? 'USD',
          dispatch_webhooks: dispatchWebhooks,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        ok?: boolean;
        digest?: ExecutiveDigestPayload;
        webhooks_dispatched?: boolean;
      } | null;
      if (res.ok && json?.ok && json.digest) {
        setDigest(json.digest);
        if (dispatchWebhooks && json.webhooks_dispatched) {
          setNotice('Dispatched Executive GTM Digest to subscribed Slack, Discord, and webhook channels.');
        }
        return;
      }
      // Graceful preview synthesis when running without live CRM credentials
      const wonStr = formatCurrencyCents(measures?.closed_won_revenue_cents ?? 0);
      const wtStr = formatCurrencyCents(measures?.weighted_pipeline_cents ?? 0);
      const winPct = ((measures?.win_rate_bps ?? 0) / 100).toFixed(1);
      const headline = `${quarter} GTM Review: ${wonStr} Closed Won · ${wtStr} Weighted Pipeline · ${winPct}% Win Rate`;
      const fallbackActions = [
        `Review open deals across ${stages.length} active pipeline stages and unblock any aging opportunities.`,
        `Follow up on ${funnel?.grade_a_leads ?? 0} Grade A web leads and ${funnel?.hot_intent_signals ?? 0} hot archway.js intent signals.`,
        attribution[0]
          ? `Double down on top channel "${formatHumanLabel(attribution[0].channel)}" (${attribution[0].deal_count} deals influenced).`
          : 'Enable website form UTM attribution to measure top-performing channels.',
      ];
      setDigest({
        quarter,
        currency: forecast?.currency ?? 'USD',
        generated_at: new Date().toISOString(),
        headline,
        at_risk_deals: [],
        gtm_command_center: {
          high_lane_share_pct: originBuckets?.motion_lanes.high_share_pct ?? 0,
          top_origin_bucket:
            (originBuckets?.missing_fx_pairs?.length ?? 0) > 0
              ? null
              : originBuckets?.buckets[0]?.label ?? null,
          revivable_pipeline_currency: resolveRevivalCurrency(revivalRadar),
          missing_fx_pairs: originBuckets?.missing_fx_pairs ?? revivalRadar?.missing_fx_pairs ?? [],
          revivable_pipeline_cents: revivalRadar?.total_revivable_pipeline_cents ?? 0,
          ready_revivals: revivalRadar?.counts.ready_now ?? 0,
          single_threaded_deals: threadingGaps?.single_threaded_count ?? 0,
          threading_at_risk_cents: threadingGaps?.at_risk_pipeline_cents ?? 0,
          dreaming_has_drift: true,
        },
        recommended_actions: fallbackActions,
        markdown: `# Executive GTM Pipeline Digest (${quarter})\n\n**${headline}**\n\n## Priority Actions This Week\n${fallbackActions.map((a) => `- ${a}`).join('\n')}`,
        slack_summary: headline,
      });
      if (dispatchWebhooks) {
        setNotice('Preview digest generated. Connect live CRM credentials to dispatch to Slack or webhook channels.');
      }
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
      if (res.ok && json?.ok) {
        setNotice(
          json.queued
            ? `Queued ${json.queued} multi-threading outreach draft${json.queued === 1 ? '' : 's'} onto /today for review.`
            : 'All flagged single-threaded deals already have pending multi-threading drafts on /today.',
        );
      }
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
      setNotice(json?.error?.message ?? 'Could not generate Evidence Drop right now.');
    } catch {
      setNotice('Network error generating Zero-PII Evidence Drop.');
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
          json.queued
            ? `Queued ${json.queued} closed-lost revival check-in draft${json.queued === 1 ? '' : 's'} onto /today for human approval.`
            : 'All eligible revival accounts are already queued on /today.',
        );
      } else {
        setNotice(json?.error?.message ?? 'Could not queue revival drafts right now.');
      }
    } finally {
      setQueueingRevivals(false);
    }
  };

  const maxStageRaw = Math.max(1, ...stages.map((s) => s.raw_cents));
  const maxAttrCredit = Math.max(
    1,
    ...attribution.map((a) => a.closed_won_credit_cents + a.open_pipeline_credit_cents),
  );
  const fcTotals = forecast?.totals;
  const fcStackTotal = Math.max(
    1,
    (fcTotals?.closed_won_cents ?? 0) +
      (fcTotals?.commit_cents ?? 0) +
      (fcTotals?.best_case_cents ?? 0) +
      (fcTotals?.pipeline_cents ?? 0),
  );

  return (
    <div style={{ display: 'grid', gap: '1.125rem' }}>
      <div className="crm-section-head">
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
          <CrmSelect
            ariaLabel="Fiscal quarter"
            size="sm"
            mono
            value={quarter}
            options={QUARTER_OPTIONS}
            style={{ minWidth: '7rem' }}
            onChange={setQuarter}
          />
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
          <button
            type="button"
            className="crm-btn crm-btn-primary crm-btn-sm"
            disabled={generatingDigest}
            onClick={() => void handleGenerateDigest(false)}
          >
            <FileText size={13} /> {generatingDigest ? 'Generating...' : 'Executive Brief'}
          </button>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            disabled={generatingEvidence}
            onClick={() => void handleGenerateEvidenceDrop()}
          >
            <FileSpreadsheet size={13} /> {generatingEvidence ? 'Compiling...' : 'Evidence Drop'}
          </button>
          <button
            type="button"
            className="crm-btn crm-btn-sm"
            disabled={capturing}
            onClick={() => void handleCaptureSnapshot()}
          >
            <Camera size={13} /> {capturing ? 'Capturing...' : 'Capture Snapshot'}
          </button>
          <a href="/api/crm/analytics/snapshots/export.ndjson" className="crm-btn crm-btn-sm">
            <Download size={13} /> Export NDJSON
          </a>
          <button type="button" className="crm-btn crm-btn-sm" onClick={() => void loadAll()} disabled={loading}>
            <RefreshCw size={13} /> {loading ? 'Loading...' : 'Refresh'}
          </button>
        </div>
      </div>

      {notice && (
        <div
          className="crm-subtle-banner"
          role="status"
          style={{ backgroundColor: 'var(--ds-success-soft)', color: 'var(--ds-success)' }}
        >
          <span>{notice}</span>
        </div>
      )}

      {digest && (
        <section className="crm-card" aria-label="Executive GTM Pipeline Brief" style={{ gap: '0.75rem' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: '0.75rem' }}>
            <div style={{ display: 'grid', gap: '0.1875rem', flex: '1 1 18rem', minWidth: 0 }}>
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                <strong style={{ fontSize: '0.9375rem', display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
                  Executive GTM Review &amp; Weekly Digest ({digest.quarter})
                </strong>
                <span className="crm-pill crm-pill-agent">Board &amp; Slack Ready</span>
              </div>
              <span style={{ fontSize: '0.875rem', fontWeight: 600 }}>{digest.headline.replaceAll(' · ', ', ')}</span>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem', flexShrink: 0 }}>
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                onClick={() => {
                  void navigator.clipboard?.writeText(digest.markdown);
                  setCopiedDigest(true);
                  window.setTimeout(() => setCopiedDigest(false), 2000);
                }}
              >
                {copiedDigest ? <Check size={12} /> : <Copy size={12} />} {copiedDigest ? 'Copied' : 'Copy Markdown'}
              </button>
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                disabled={sendingDigest}
                onClick={() => void handleGenerateDigest(true)}
              >
                <Send size={12} /> {sendingDigest ? 'Sending...' : 'Send to Slack / Webhooks'}
              </button>
              <button
                type="button"
                className="crm-btn crm-btn-ghost crm-btn-sm"
                onClick={() =>
                  dispatchRevenueAgentAsk({
                    question: `Deep-dive into this executive brief and give me a concrete action plan for the top risks: ${digest.headline}`,
                    routeContext: '/reports',
                  })
                }
              >
                Ask Agent
              </button>
            </div>
          </div>

          <ExecutiveDigestCommandPills digest={digest} />

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 16rem), 1fr))', gap: '0.75rem' }}>
            <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.4375rem', alignContent: 'start' }}>
              <strong style={{ fontSize: '0.8125rem' }}>Priority Actions This Week</strong>
              <ul style={{ margin: 0, paddingLeft: '1.125rem', display: 'grid', gap: '0.3125rem', fontSize: '0.8125rem' }}>
                {digest.recommended_actions.map((act, idx) => (
                  <li key={idx}>{act}</li>
                ))}
              </ul>
            </div>

            <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.4375rem', alignContent: 'start' }}>
              <strong style={{ fontSize: '0.8125rem' }}>
                At-Risk Deals to Coach ({digest.at_risk_deals.length})
              </strong>
              {digest.at_risk_deals.length === 0 ? (
                <span className="crm-muted" style={{ fontSize: '0.8125rem' }}>
                  No overdue or single-threaded open deals flagged in this snapshot.
                </span>
              ) : (
                <div style={{ display: 'grid', gap: '0.3125rem' }}>
                  {digest.at_risk_deals.slice(0, 4).map((d) => (
                    <Link
                      key={d.id}
                      href={`/records/deal/${encodeURIComponent(d.id)}`}
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        justifyContent: 'space-between',
                        gap: '0.375rem',
                        fontSize: '0.8125rem',
                        textDecoration: 'none',
                        color: 'inherit',
                        padding: '0.375rem 0.5rem',
                        borderRadius: '6px',
                        backgroundColor: 'var(--ds-card)',
                        border: '1px solid var(--ds-line)',
                      }}
                    >
                      <span style={{ fontWeight: 600 }}>{d.title}</span>
                      <span className="crm-dim crm-num" style={{ fontSize: '0.75rem' }}>
                        {formatCurrencyCents(d.amount_cents, digest.currency)}, {d.reason}
                      </span>
                    </Link>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 12.5rem), 1fr))', gap: '0.875rem' }}>
        <div className="crm-card" style={{ gap: '0.25rem' }}>
          <span className="crm-dim">Open Pipeline</span>
          <strong className="crm-num" style={{ fontSize: '1.375rem', letterSpacing: '-0.02em' }}>
            {formatCurrencyCents(measures?.open_pipeline_cents ?? 0)}
          </strong>
          <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
            {measures?.deals_created ?? 0} total deals tracked
          </span>
        </div>

        <div className="crm-card" style={{ gap: '0.25rem' }}>
          <span className="crm-dim">Weighted Pipeline</span>
          <strong className="crm-num" style={{ fontSize: '1.375rem', letterSpacing: '-0.02em', color: 'var(--ds-brand)' }}>
            {formatCurrencyCents(measures?.weighted_pipeline_cents ?? 0)}
          </strong>
          <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
            Probability-weighted forecast
          </span>
        </div>

        <div className="crm-card" style={{ gap: '0.25rem' }}>
          <span className="crm-dim">Closed Won Revenue</span>
          <strong className="crm-num" style={{ fontSize: '1.375rem', letterSpacing: '-0.02em', color: 'var(--ds-success)' }}>
            {formatCurrencyCents(measures?.closed_won_revenue_cents ?? 0)}
          </strong>
          <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
            {measures?.deals_won ?? 0} won, {measures?.deals_lost ?? 0} lost
          </span>
        </div>

        <div className="crm-card" style={{ gap: '0.25rem' }}>
          <span className="crm-dim">Win &amp; Quote Acceptance</span>
          <strong className="crm-num" style={{ fontSize: '1.375rem', letterSpacing: '-0.02em' }}>
            {((measures?.win_rate_bps ?? 0) / 100).toFixed(1)}%
          </strong>
          <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
            Quotes accepted: {((measures?.quote_acceptance_rate_bps ?? 0) / 100).toFixed(1)}% ({measures?.quotes_accepted ?? 0}/{measures?.quotes_issued ?? 0})
          </span>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 18rem), 1fr))', gap: '1rem' }}>
        <div className="crm-card" style={{ gap: '0.875rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              <BarChart3 size={15} /> Stage Conversion Funnel
            </h2>
            <span className="crm-dim crm-num">{stages.length} stages</span>
          </div>

          <div style={{ display: 'grid', gap: '0.625rem' }}>
            {stages.map((st) => {
              const pct = Math.max(4, Math.round((st.raw_cents / maxStageRaw) * 100));
              return (
                <div key={st.slug} style={{ display: 'grid', gap: '0.25rem' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', fontSize: '0.8125rem' }}>
                    <span style={{ fontWeight: 500 }}>
                      {st.name}{' '}
                      <span className="crm-dim crm-num" style={{ fontSize: '0.75rem' }}>
                        ({st.deal_count}, {Math.round(st.probability_bps / 100)}%)
                      </span>
                    </span>
                    <span className="crm-num" style={{ fontWeight: 600 }}>
                      {formatCurrencyCents(st.raw_cents)}
                    </span>
                  </div>
                  <div
                    style={{
                      height: '0.5rem',
                      borderRadius: '999px',
                      backgroundColor: 'var(--ds-subtle)',
                      overflow: 'hidden',
                    }}
                  >
                    <div
                      style={{
                        width: `${pct}%`,
                        height: '100%',
                        borderRadius: '999px',
                        backgroundColor: st.slug === 'closed_won' ? 'var(--ds-success)' : 'var(--ds-brand)',
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="crm-card" style={{ gap: '0.875rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              <Target size={15} /> Forecast Mix &amp; Quota Attainment ({quarter})
            </h2>
            <span className="crm-dim crm-mono">{forecast?.currency ?? 'USD'}</span>
          </div>

          <div style={{ display: 'grid', gap: '0.375rem' }}>
            <div
              style={{
                display: 'flex',
                height: '0.75rem',
                borderRadius: '999px',
                overflow: 'hidden',
                backgroundColor: 'var(--ds-subtle)',
              }}
            >
              {[
                { val: fcTotals?.closed_won_cents ?? 0, color: 'var(--ds-success)', label: 'Closed Won' },
                { val: fcTotals?.commit_cents ?? 0, color: 'var(--ds-brand)', label: 'Commit' },
                { val: fcTotals?.best_case_cents ?? 0, color: 'var(--ds-info)', label: 'Best Case' },
                { val: fcTotals?.pipeline_cents ?? 0, color: 'var(--ds-line-strong)', label: 'Pipeline' },
              ].map((seg) => (
                <div
                  key={seg.label}
                  title={`${seg.label}: ${formatCurrencyCents(seg.val)}`}
                  style={{
                    width: `${(seg.val / fcStackTotal) * 100}%`,
                    backgroundColor: seg.color,
                  }}
                />
              ))}
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.75rem', fontSize: '0.75rem' }}>
              <span className="crm-num">Won: {formatCurrencyCents(fcTotals?.closed_won_cents ?? 0)}</span>
              <span className="crm-num">Commit: {formatCurrencyCents(fcTotals?.commit_cents ?? 0)}</span>
              <span className="crm-num">Best Case: {formatCurrencyCents(fcTotals?.best_case_cents ?? 0)}</span>
              <span className="crm-num">Pipeline: {formatCurrencyCents(fcTotals?.pipeline_cents ?? 0)}</span>
            </div>
          </div>

          <div style={{ display: 'grid', gap: '0.5rem' }}>
            {(forecast?.reps ?? []).length === 0 ? (
              <span className="crm-muted" style={{ fontSize: '0.8125rem' }}>
                No rep deals or quotas recorded for {quarter}.
              </span>
            ) : (
              (forecast?.reps ?? []).map((rep) => {
                const quota = Math.max(1, rep.quota_cents);
                const commitTotal = rep.closed_won_cents + rep.commit_cents;
                const pct = rep.quota_cents > 0 ? Math.min(100, Math.round((commitTotal / quota) * 100)) : 0;
                return (
                  <div key={rep.owner_id} style={{ display: 'grid', gap: '0.1875rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8125rem' }}>
                      <strong className="crm-mono">{ownerDisplay(rep).label}</strong>
                      <span className="crm-num">
                        {formatCurrencyCents(commitTotal)} / {rep.quota_cents > 0 ? formatCurrencyCents(rep.quota_cents) : 'No quota'} ({pct}%)
                      </span>
                    </div>
                    <div style={{ height: '0.375rem', borderRadius: '999px', backgroundColor: 'var(--ds-subtle)', overflow: 'hidden' }}>
                      <div style={{ width: `${pct}%`, height: '100%', backgroundColor: 'var(--ds-success)' }} />
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      <div className="crm-card" style={{ gap: '0.875rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
            <Radar size={15} /> Website Capture, Intent &amp; Booking Funnel
          </h2>
          <Link href="/catalog?tab=forms" className="crm-btn crm-btn-sm">
            Manage Forms &amp; Tracker <ExternalLink size={12} />
          </Link>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))', gap: '0.625rem' }}>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">Active Forms &amp; Trackers</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem' }}>
              {(funnel?.active_forms ?? 0) + (funnel?.active_trackers ?? 0)}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
              {funnel?.active_forms ?? 0} forms, {funnel?.active_trackers ?? 0} archway.js tags
            </span>
          </div>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">Form &amp; Portal Views</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem' }}>
              {(funnel?.form_and_portal_views ?? 0).toLocaleString()}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
              {funnel?.active_booking_links ?? 0} booking schedulers live
            </span>
          </div>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">AI Qualified Web Leads</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem', color: 'var(--ds-brand)' }}>
              {funnel?.qualified_web_leads ?? 0}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
              {funnel?.grade_a_leads ?? 0} Grade A high-fit leads
            </span>
          </div>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">Hot Intent &amp; Bookings</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem', color: 'var(--ds-success)' }}>
              {funnel?.hot_intent_signals ?? 0}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
              {funnel?.bookings_confirmed ?? measures?.bookings_confirmed ?? 0} confirmed meetings
            </span>
          </div>
        </div>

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
                      borderRadius: '8px',
                      border: '1px solid var(--ds-line)',
                      backgroundColor: 'var(--ds-card)',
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
                        <span className="crm-pill crm-num">{sig.score}/100</span>
                      )}
                      {sig.self_reported_source && (
                        <span className="crm-pill">Heard: {sig.self_reported_source.slice(0, 32)}</span>
                      )}
                      {sig.utm_source && <span className="crm-pill crm-mono">utm:{sig.utm_source}</span>}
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

          <div style={{ display: 'grid', gap: '0.5rem', alignContent: 'start', minWidth: 0 }}>
            <div style={{ fontSize: '0.8125rem', fontWeight: 600 }}>Top Forms, Trackers &amp; Schedulers</div>
            {!funnel || funnel.top_forms.length === 0 ? (
              <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
                No active capture links yet. Install a Workspace Starter Pack to launch a SaaS or Agency funnel in one click.
              </p>
            ) : (
              <div style={{ display: 'grid', gap: '0.375rem' }}>
                {funnel.top_forms.slice(0, 6).map((item) => (
                  <div
                    key={item.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '0.5rem',
                      padding: '0.5rem 0.6875rem',
                      borderRadius: '8px',
                      border: '1px solid var(--ds-line)',
                      backgroundColor: 'var(--ds-card)',
                      minWidth: 0,
                    }}
                  >
                    <div style={{ display: 'grid', gap: '0.125rem', minWidth: 0 }}>
                      <span style={{ fontSize: '0.8125rem', fontWeight: 600, overflowWrap: 'anywhere' }}>{item.title}</span>
                      <span className="crm-dim crm-mono" style={{ fontSize: '0.75rem' }}>
                        {item.slug}
                      </span>
                    </div>
                    <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.375rem', flexShrink: 0 }}>
                      <span className="crm-pill">
                        {item.mode === 'site_tracker' ? 'Tracker' : item.mode === 'booking_link' ? 'Booking' : 'Form'}
                      </span>
                      <strong className="crm-num" style={{ fontSize: '0.8125rem' }}>
                        {item.access_count.toLocaleString()}
                      </strong>
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div style={{ marginTop: '0.5rem', display: 'grid', gap: '0.375rem' }}>
              <div style={{ fontSize: '0.8125rem', fontWeight: 600 }}>Self-Reported Attribution (Dark Social &amp; AI Search)</div>
              {!funnel?.self_reported_sources || funnel.self_reported_sources.length === 0 ? (
                <p className="crm-muted" style={{ margin: 0, fontSize: '0.75rem' }}>
                  Enabled on public lead forms. Responses like YouTube, X, ChatGPT / Claude, and founder referrals group here automatically.
                </p>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.375rem' }}>
                  {funnel.self_reported_sources.map((src) => (
                    <span key={src.bucket} className="crm-pill">
                      {src.bucket}: {src.count}
                      {src.tier_1_count > 0 ? ` (${src.tier_1_count} Tier 1)` : ''}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* GTM Router, Motion Lanes & Immutable Origin-Bucket ROI (Wave Q) */}
      <div className="crm-card" style={{ gap: '0.875rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <div style={{ minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              <GitBranch size={15} />
              <span>GTM Router, Motion Lanes &amp; Origin-Bucket ROI</span>
            </h2>
          </div>
          <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
            <Link href="/catalog?tab=forms" className="crm-btn crm-btn-sm">
              Tune Tier 1 Cutoff
            </Link>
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
              <SlidersHorizontal size={12} /> Calibrate Scoring
            </button>
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 10.5rem), 1fr))', gap: '0.625rem' }}>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">HIGH Manual Lane</span>
            <strong
              className="crm-num"
              style={{
                fontSize: '1.125rem',
                color: (originBuckets?.motion_lanes.high_share_pct ?? 0) > 15 ? 'var(--ds-warning)' : 'var(--ds-brand)',
              }}
            >
              {originBuckets?.motion_lanes.high_count ?? 0}{' '}
              <span style={{ fontSize: '0.8125rem', fontWeight: 500 }}>
                ({originBuckets?.motion_lanes.high_share_pct ?? 0}%)
              </span>
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
              Target ~{originBuckets?.motion_lanes.target_high_share_pct ?? 5}% top-fit manual
            </span>
          </div>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">MID Assisted Lane</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem' }}>
              {originBuckets?.motion_lanes.mid_count ?? 0}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
              Assisted sequences + review
            </span>
          </div>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">LOW Nurture Lane</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem' }}>
              {originBuckets?.motion_lanes.low_count ?? 0}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
              Auto-re-evaluated on touch
            </span>
          </div>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">Dynamic Promotions</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem', color: 'var(--ds-success)' }}>
              {originBuckets?.motion_lanes.promoted_count ?? 0}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
              {originBuckets?.totals.active_buckets ?? 0} active capture buckets
            </span>
          </div>
        </div>

        {originBuckets && originBuckets.calibration_alerts.length > 0 && (
          <div style={{ display: 'grid', gap: '0.375rem' }}>
            {originBuckets.calibration_alerts.map((alert) => (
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
            No routed capture buckets recorded yet. Clip LinkedIn audiences from the Chrome extension, embed website forms, or send events to the GTM capture endpoint to populate revenue-per-bucket metrics.
          </p>
        ) : (
          <div style={{ overflowX: 'auto', maxWidth: '100%' }}>
            <table className="crm-table" style={{ width: '100%', minWidth: '38rem' }}>
              <thead>
                <tr>
                  <th>Immutable Origin Bucket</th>
                  <th style={{ textAlign: 'right' }}>Leads</th>
                  <th style={{ textAlign: 'right' }}>H / M / L</th>
                  <th style={{ textAlign: 'right' }}>Won / Lost</th>
                  <th style={{ textAlign: 'right' }}>Win Rate</th>
                  <th style={{ textAlign: 'right' }}>Won Rev</th>
                  <th style={{ textAlign: 'right' }}>Rev / Lead</th>
                  <th style={{ textAlign: 'right' }}>Avg Motion</th>
                </tr>
              </thead>
              <tbody>
                {originBuckets.buckets.map((row) => (
                  <tr key={row.bucket}>
                    <td>
                      <div style={{ fontWeight: 600 }}>{row.label}</div>
                      <span className="crm-dim crm-mono" style={{ fontSize: '0.75rem' }}>{row.bucket}</span>
                    </td>
                    <td className="crm-num" style={{ textAlign: 'right' }}>{row.leads_count}</td>
                    <td className="crm-num crm-dim" style={{ textAlign: 'right' }}>
                      {row.high_lane_count} / {row.mid_lane_count} / {row.low_lane_count}
                    </td>
                    <td className="crm-num" style={{ textAlign: 'right' }}>
                      <span style={{ color: 'var(--ds-success)' }}>{row.won_deals_count}W</span>
                      {', '}
                      <span className="crm-dim">{row.lost_deals_count}L</span>
                    </td>
                    <td className="crm-num" style={{ textAlign: 'right' }}>
                      {row.won_deals_count + row.lost_deals_count > 0 ? `${Math.round(row.win_rate_bps / 100)}%` : '—'}
                    </td>
                    <td className="crm-num" style={{ textAlign: 'right', fontWeight: 600 }}>
                      {formatCurrencyCents(row.won_revenue_cents, originBuckets.currency ?? 'USD')}
                    </td>
                    <td className="crm-num" style={{ textAlign: 'right', color: 'var(--ds-brand)' }}>
                      {row.leads_count > 0 ? formatCurrencyCents(row.revenue_per_lead_cents, originBuckets.currency ?? 'USD') : '—'}
                    </td>
                    <td className="crm-num crm-dim" style={{ textAlign: 'right' }}>
                      {row.avg_won_days_in_motion !== null
                        ? `${row.avg_won_days_in_motion}d won`
                        : row.avg_lost_days_in_motion !== null
                          ? `${row.avg_lost_days_in_motion}d lost`
                          : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {originBuckets && originBuckets.recent_loss_reasons.length > 0 && (
          <div style={{ display: 'grid', gap: '0.4375rem', paddingTop: '0.25rem' }}>
            <div style={{ fontSize: '0.8125rem', fontWeight: 600 }}>Closed-Lost Return Stroke (Buyer Verbatim Reasons)</div>
            {originBuckets.recent_loss_reasons.slice(0, 4).map((item) => (
              <Link
                key={`${item.deal_id}:${item.recorded_at}`}
                href={`/records/deal/${encodeURIComponent(item.deal_id)}`}
                style={{
                  display: 'grid',
                  gap: '0.25rem',
                  padding: '0.625rem 0.75rem',
                  borderRadius: '8px',
                  border: '1px solid var(--ds-line)',
                  backgroundColor: 'var(--ds-subtle)',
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
                    {formatCurrencyCents(item.amount_cents, originBuckets.currency ?? 'USD')}, {item.time_in_motion_days}d in motion
                  </span>
                </div>
                <p style={{ margin: 0, fontSize: '0.8125rem', color: 'var(--ds-ink-2)' }}>
                  &ldquo;{item.reason_for_loss}&rdquo;
                </p>
              </Link>
            ))}
          </div>
        )}
      </div>

      {/* Zero-PII GTM Evidence Drop Generator (Wave R) */}
      {evidenceDrop && (
        <div className="crm-card" style={{ gap: '0.75rem', borderColor: 'var(--ds-brand-border)' }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
            <div style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
              <ShieldCheck size={15} style={{ color: 'var(--ds-success)' }} />
              <strong style={{ fontSize: '0.9375rem' }}>{evidenceDrop.headline}</strong>
              <span className="crm-pill crm-pill-ok">Zero-PII Verified</span>
            </div>
            <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
              <button
                type="button"
                className="crm-btn crm-btn-sm"
                onClick={() => {
                  const text = evidenceTab === 'linkedin' ? evidenceDrop.linkedin_post : evidenceDrop.markdown;
                  void navigator.clipboard?.writeText(text);
                  setCopiedEvidence(true);
                  window.setTimeout(() => setCopiedEvidence(false), 1800);
                }}
              >
                {copiedEvidence ? <Check size={12} /> : <Copy size={12} />}
                {copiedEvidence ? 'Copied' : evidenceTab === 'linkedin' ? 'Copy Social Post' : 'Copy Markdown'}
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
            <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }} role="tablist" aria-label="Evidence Drop formats">
              <button
                type="button"
                role="tab"
                aria-selected={evidenceTab === 'linkedin'}
                className="crm-chip-toggle"
                data-active={evidenceTab === 'linkedin' ? 'true' : undefined}
                onClick={() => setEvidenceTab('linkedin')}
              >
                LinkedIn / X Post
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
            {evidenceTab === 'linkedin' ? evidenceDrop.linkedin_post : evidenceDrop.markdown}
          </pre>
        </div>
      )}

      {/* Closed-Lost Revival Radar (Wave R) */}
      <div className="crm-card" style={{ gap: '0.875rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <div style={{ minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              <Clock size={15} />
              <span>Closed-Lost Revival Radar</span>
            </h2>
          </div>
          <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              disabled={queueingRevivals}
              onClick={() => void handleQueueRevivals()}
            >
              <ListPlus size={12} /> {queueingRevivals ? 'Queueing...' : 'Queue Revival Drafts to Today'}
            </button>
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 10.5rem), 1fr))', gap: '0.625rem' }}>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">Ready Now</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem', color: (revivalRadar?.counts.ready_now ?? 0) > 0 ? 'var(--ds-brand)' : undefined }}>
              {revivalRadar?.counts.ready_now ?? 0}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>Window open today</span>
          </div>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">Next 30 Days</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem' }}>
              {revivalRadar?.counts.next_30d ?? 0}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>45d ahead of renewal</span>
          </div>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">Next 60–90 Days</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem' }}>
              {(revivalRadar?.counts.next_60d ?? 0) + (revivalRadar?.counts.next_90d ?? 0)}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>Upcoming quarters</span>
          </div>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">Revivable Pipeline ({resolveRevivalCurrency(revivalRadar)})</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem', color: 'var(--ds-success)' }}>
              {formatCurrencyCents(revivalRadar?.total_revivable_pipeline_cents ?? 0, resolveRevivalCurrency(revivalRadar))}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
              {revivalRadar?.total_revivable_deals ?? 0} closed-lost accounts
            </span>
          </div>
        </div>

        {(() => {
          const revivalMissingFx = formatMissingFxNotice(revivalRadar?.missing_fx_pairs, 'revival');
          if (!revivalMissingFx) return null;
          return (
            <div
              className="crm-subtle-banner"
              role="status"
              style={{ backgroundColor: 'var(--ds-warning-soft)', color: 'var(--ds-warning)' }}
            >
              <div>
                <strong>Incomplete FX coverage.</strong> {revivalMissingFx}
              </div>
            </div>
          );
        })()}

        {!revivalRadar || revivalRadar.items.length === 0 ? (
          <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
            No timed closed-lost revivals queued yet. Capture buyer-verbatim reasons in the Close Outcome dialog on Pipeline or Deal 360 to schedule automatic revival reminders.
          </p>
        ) : (
          <div style={{ display: 'grid', gap: '0.4375rem' }}>
            {revivalRadar.items.slice(0, 6).map((item) => {
              const badgeText =
                item.days_until_revival <= 0
                  ? 'Ready now'
                  : `In ${item.days_until_revival}d (${item.revival_date})`;
              return (
                <div
                  key={item.deal_id}
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '0.5rem',
                    padding: '0.625rem 0.75rem',
                    borderRadius: '8px',
                    border: '1px solid var(--ds-line)',
                    backgroundColor: 'var(--ds-card)',
                  }}
                >
                  <div style={{ display: 'grid', gap: '0.1875rem', minWidth: 0, flex: '1 1 18rem' }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                      <Link href={`/records/deal/${encodeURIComponent(item.deal_id)}`} style={{ fontWeight: 600, fontSize: '0.8125rem', color: 'inherit', textDecoration: 'none' }}>
                        {item.company_name}
                      </Link>
                      <span className={`crm-pill ${item.window === 'ready_now' ? 'crm-pill-ok' : 'crm-pill-agent'}`}>
                        {badgeText}
                      </span>
                      <span className="crm-pill">{item.origin_label}</span>
                      {item.competitor && <span className="crm-pill crm-pill-warn">vs. {item.competitor}</span>}
                    </div>
                    <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
                      {item.timing_cue}, &ldquo;{item.reason_for_loss}&rdquo;
                    </span>
                  </div>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', flexShrink: 0 }}>
                    <strong className="crm-num" style={{ fontSize: '0.875rem' }}>
                      {formatCurrencyCents(item.amount_cents, resolveRevivalCurrency(revivalRadar))}
                    </strong>
                    <button
                      type="button"
                      className="crm-btn crm-btn-sm"
                      disabled={queueingRevivals}
                      onClick={() => void handleQueueRevivals([item.deal_id])}
                    >
                      Queue Draft
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Buying Committee Multi-Threading Gaps (Wave T) */}
      <div className="crm-card" style={{ gap: '0.875rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <div style={{ minWidth: 0 }}>
            <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
              <Users size={15} />
              <span>Buying Committee Multi-Threading Gaps</span>
            </h2>
            <p className="crm-dim" style={{ margin: '0.125rem 0 0' }}>
              Flags high-value open deals ({formatCurrencyCents(threadingGaps?.min_amount_cents ?? 2_500_000)}+) with single-threaded contacts or missing Champion and Economic Buyer roles.
            </p>
          </div>
          <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              disabled={queueingThreading}
              onClick={() => void handleQueueThreading()}
            >
              <ListPlus size={12} /> {queueingThreading ? 'Queueing...' : 'Queue Multi-Thread Drafts to Today'}
            </button>
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 10.5rem), 1fr))', gap: '0.625rem' }}>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">Single-Threaded Deals</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem', color: (threadingGaps?.single_threaded_count ?? 0) > 0 ? 'var(--ds-warning)' : 'var(--ds-success)' }}>
              {threadingGaps?.single_threaded_count ?? 0}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>1 or fewer contacts linked</span>
          </div>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">Missing Champion</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem' }}>
              {threadingGaps?.missing_champion_count ?? 0}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>Needs internal sponsor role</span>
          </div>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">Avg Stakeholders</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem' }}>
              {threadingGaps?.avg_stakeholders_per_deal ?? 0}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
              Across {threadingGaps?.open_deals_evaluated ?? 0} open deals
            </span>
          </div>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">At-Risk Pipeline</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem', color: 'var(--ds-warning)' }}>
              {formatCurrencyCents(threadingGaps?.at_risk_pipeline_cents ?? 0)}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>Exposure without full committee</span>
          </div>
        </div>

        {!threadingGaps || threadingGaps.gaps.length === 0 ? (
          <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
            Every high-value open deal has multi-threaded stakeholder coverage.
          </p>
        ) : (
          <div style={{ display: 'grid', gap: '0.4375rem' }}>
            {threadingGaps.gaps.slice(0, 6).map((gap) => (
              <div
                key={gap.deal_id}
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.5rem',
                  padding: '0.625rem 0.75rem',
                  borderRadius: '8px',
                  border: '1px solid var(--ds-line)',
                  backgroundColor: 'var(--ds-card)',
                }}
              >
                <div style={{ display: 'grid', gap: '0.1875rem', minWidth: 0, flex: '1 1 18rem' }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                    <Link href={`/records/deal/${encodeURIComponent(gap.deal_id)}`} style={{ fontWeight: 600, fontSize: '0.8125rem', color: 'inherit', textDecoration: 'none' }}>
                      {gap.company_name}
                    </Link>
                    <span className={`crm-pill ${gap.severity === 'high' ? 'crm-pill-warn' : 'crm-pill-agent'}`}>
                      {gap.stakeholder_count} linked, {gap.severity}
                    </span>
                    <span className="crm-pill">{formatHumanLabel(gap.stage_slug)}</span>
                    {gap.missing_roles.map((r) => (
                      <span key={r} className="crm-pill">
                        Missing {formatHumanLabel(r)}
                      </span>
                    ))}
                  </div>
                  <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
                    {gap.deal_title}
                  </span>
                </div>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', flexShrink: 0 }}>
                  <strong className="crm-num" style={{ fontSize: '0.875rem' }}>
                    {formatCurrencyCents(gap.amount_cents)}
                  </strong>
                  <button
                    type="button"
                    className="crm-btn crm-btn-sm"
                    disabled={queueingThreading}
                    onClick={() => void handleQueueThreading([gap.deal_id])}
                  >
                    Queue Draft
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* SaaS Recurring Revenue & 30/60/90-Day Renewal / Expansion Radar */}
      <div className="crm-card" style={{ gap: '0.875rem' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '0.5rem' }}>
          <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
            <Repeat size={15} />
            <span>Recurring Revenue &amp; Renewal Radar (30 / 60 / 90d)</span>
          </h2>
          <div style={{ display: 'inline-flex', flexWrap: 'wrap', gap: '0.375rem' }}>
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              disabled={queueingRenewals}
              onClick={async () => {
                setQueueingRenewals(true);
                setNotice(null);
                try {
                  const res = await fetch('/api/crm/renewals/queue-proposals', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ max_days: 60, max_count: 5 }),
                  });
                  const json = (await res.json().catch(() => null)) as {
                    ok?: boolean;
                    queued?: number;
                    skipped?: number;
                    error?: { message?: string };
                  } | null;
                  if (res.ok && json?.ok) {
                    setNotice(
                      json.queued
                        ? `Queued ${json.queued} renewal check-in draft${json.queued === 1 ? '' : 's'} onto /today for human approval.`
                        : 'All upcoming 60-day renewals are either already queued on /today or have no accounts in window.',
                    );
                  } else {
                    setNotice(json?.error?.message ?? 'Could not queue renewal proposals right now.');
                  }
                } finally {
                  setQueueingRenewals(false);
                }
              }}
            >
              <ListPlus size={12} /> {queueingRenewals ? 'Queueing...' : 'Queue Renewal Check-ins to Today'}
            </button>
            <button
              type="button"
              className="crm-btn crm-btn-sm"
              onClick={() =>
                dispatchRevenueAgentAsk({
                  question:
                    'Review our active ARR, upcoming 30-60-90 day renewals, and expansion pipeline. Identify which accounts need executive QBR check-ins first.',
                  routeContext: '/reports',
                })
              }
            >
              Ask Agent
            </button>
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))', gap: '0.625rem' }}>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">Active Tracked ARR</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem' }}>
              {formatCurrencyCents(renewals?.active_arr_cents ?? 0)}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
              {renewals?.customer_count ?? 0} active accounts
            </span>
          </div>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">Implied MRR</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem', color: 'var(--ds-brand)' }}>
              {formatCurrencyCents(renewals?.implied_mrr_cents ?? 0)}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
              NDR {((renewals?.net_dollar_retention_bps ?? 10000) / 100).toFixed(0)}% implied
            </span>
          </div>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">Expansion Pipeline</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem', color: 'var(--ds-success)' }}>
              {formatCurrencyCents(renewals?.expansion_pipeline_cents ?? 0)}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
              {formatCurrencyCents(renewals?.renewal_pipeline_cents ?? 0)} open renewals
            </span>
          </div>
          <div style={{ padding: '0.75rem', borderRadius: '8px', border: '1px solid var(--ds-line)', backgroundColor: 'var(--ds-subtle)', display: 'grid', gap: '0.1875rem' }}>
            <span className="crm-dim">Renewals (Next 90d)</span>
            <strong className="crm-num" style={{ fontSize: '1.125rem', color: (renewals?.counts.overdue ?? 0) > 0 ? 'var(--ds-danger)' : undefined }}>
              {renewals?.counts.total_upcoming ?? 0}
            </strong>
            <span className="crm-muted" style={{ fontSize: '0.75rem' }}>
              {formatCurrencyCents(renewals?.at_risk_renewal_arr_cents ?? 0)} at risk
            </span>
          </div>
        </div>

        {!renewals || renewals.upcoming_renewals.length === 0 ? (
          <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
            No customer renewals fall inside the next 90 days yet. Track renewal dates on company records, recurring quote line items, or renewal deals to populate the radar automatically.
          </p>
        ) : (
          <div style={{ display: 'grid', gap: '0.4375rem' }}>
            {renewals.upcoming_renewals.slice(0, 6).map((item) => {
              const targetHref = item.deal_id
                ? `/records/deal/${encodeURIComponent(item.deal_id)}`
                : item.company_id
                  ? `/records/company/${encodeURIComponent(item.company_id)}`
                  : '/directory/company';
              const windowLabel =
                item.window === 'overdue'
                  ? `Overdue (${Math.abs(item.days_until_renewal)}d)`
                  : `In ${item.days_until_renewal}d`;
              return (
                <Link
                  key={`${item.company_id ?? ''}:${item.deal_id ?? ''}:${item.renewal_date}`}
                  href={targetHref}
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '0.5rem',
                    padding: '0.5625rem 0.75rem',
                    borderRadius: '8px',
                    border: '1px solid var(--ds-line)',
                    backgroundColor: 'var(--ds-card)',
                    textDecoration: 'none',
                    color: 'inherit',
                  }}
                >
                  <div style={{ display: 'grid', gap: '0.1875rem', minWidth: 0 }}>
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.375rem' }}>
                      <strong style={{ fontSize: '0.8125rem' }}>{item.company_name}</strong>
                      <span className={`crm-pill ${item.risk_level === 'high' ? 'crm-pill-warn' : item.risk_level === 'medium' ? 'crm-pill-agent' : 'crm-pill-ok'}`}>
                        {windowLabel}
                      </span>
                      <span className="crm-dim crm-num" style={{ fontSize: '0.75rem' }}>
                        {item.renewal_date}
                      </span>
                    </div>
                    <span className="crm-dim" style={{ fontSize: '0.75rem' }}>
                      {item.risk_reasons.join(', ')}
                    </span>
                  </div>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', flexShrink: 0 }}>
                    {item.owner_id && <span className="crm-dim crm-mono" style={{ fontSize: '0.75rem' }}>{ownerDisplay(item).label}</span>}
                    <strong className="crm-num" style={{ fontSize: '0.875rem' }}>
                      {formatCurrencyCents(item.arr_cents)}
                    </strong>
                  </div>
                </Link>
              );
            })}
          </div>
        )}
      </div>

      <div className="crm-card" style={{ gap: '0.875rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <h2 style={{ margin: 0, fontSize: '0.9375rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '0.375rem' }}>
            <TrendingUp size={15} /> Multi-Touch Revenue Attribution by Channel
          </h2>
          <span className="crm-dim">BigInt remainder-distributed across deal touches</span>
        </div>

        {attribution.length === 0 ? (
          <p className="crm-muted" style={{ margin: 0, fontSize: '0.8125rem' }}>
            No attribution touches logged yet. Record channel touches via `POST /v1/attribution/touches` or Campaigns sync.
          </p>
        ) : (
          <div style={{ display: 'grid', gap: '0.625rem' }}>
            {attribution.map((row) => {
              const total = row.closed_won_credit_cents + row.open_pipeline_credit_cents;
              const wonPct = Math.round((row.closed_won_credit_cents / maxAttrCredit) * 100);
              const openPct = Math.max(3, Math.round((row.open_pipeline_credit_cents / maxAttrCredit) * 100));
              return (
                <div key={row.channel} style={{ display: 'grid', gap: '0.25rem' }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', gap: '0.5rem', fontSize: '0.8125rem' }}>
                    <span style={{ fontWeight: 600 }}>
                      {formatHumanLabel(row.channel)}{' '}
                      <span className="crm-dim crm-num" style={{ fontWeight: 400, fontSize: '0.75rem' }}>
                        {row.deal_count} deals, {row.touch_count} touches
                      </span>
                    </span>
                    <span className="crm-num">
                      Won {formatCurrencyCents(row.closed_won_credit_cents)}, open {formatCurrencyCents(row.open_pipeline_credit_cents)} ({formatCurrencyCents(total)})
                    </span>
                  </div>
                  <div style={{ display: 'flex', height: '0.5rem', borderRadius: '999px', backgroundColor: 'var(--ds-subtle)', overflow: 'hidden' }}>
                    <div style={{ width: `${wonPct}%`, backgroundColor: 'var(--ds-success)' }} />
                    <div style={{ width: `${openPct}%`, backgroundColor: 'var(--ds-brand)' }} />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <CustomWidgetsSection
        initialWidgets={widgetBoot.widgets}
        initialResults={widgetBoot.results}
        initialObjects={widgetBoot.objects}
        deferLoad={!widgetBoot.loaded}
      />
    </div>
  );
}
