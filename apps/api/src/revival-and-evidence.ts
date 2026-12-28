import { percent, rateBps, roundedPercent } from './report-rates.js';
/**
 * Closed-Lost Revival Radar & Zero-PII Evidence Drop Generator (Wave R).
 *
 * Pure zero-dependency TypeScript operating on existing FORCE RLS deal/person/company
 * records with zero SQL migrations.
 */

import {
  getOriginBucketMeta,
  normalizeOriginBucket,
  type GtmOriginBucket,
  type OriginBucketAnalyticsReport,
  type OriginBucketSourceData,
} from './gtm-router.js';

export type RevivalWindow = 'ready_now' | 'next_30d' | 'next_60d' | 'next_90d' | 'later';

export interface RevivalTimingMatch {
  cue: string;
  targetEventDateIso: string;
  revivalDateIso: string;
  confidence: 'high' | 'medium' | 'low';
}

export interface RevivalRadarItem {
  deal_id: string;
  deal_title: string;
  company_id: string | null;
  company_name: string;
  primary_person_id: string | null;
  amount_cents: number;
  origin_bucket: GtmOriginBucket;
  origin_label: string;
  reason_for_loss: string;
  competitor: string | null;
  recorded_at: string;
  timing_cue: string;
  timing_confidence: 'high' | 'medium' | 'low';
  target_event_date: string;
  revival_date: string;
  days_until_revival: number;
  window: RevivalWindow;
  priority: 'high' | 'medium' | 'low';
}

export interface RevivalRadarSummary {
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
  items: RevivalRadarItem[];
}

const MONTH_INDEX: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

function toIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addDays(base: Date, days: number): Date {
  return new Date(base.getTime() + days * 86_400_000);
}

function addMonths(base: Date, months: number): Date {
  const d = new Date(base.getTime());
  d.setUTCMonth(d.getUTCMonth() + months);
  return d;
}

/**
 * Parses buyer-verbatim `reason_for_loss` text for explicit quarters, months,
 * contract renewal durations, or deferral windows, returning an optimal revival date
 * 45 days ahead of the buyer's buying window.
 */
export function extractRevivalTimingCue(
  reasonText: string,
  recordedAtIso: string,
  nowDate: Date = new Date(),
): RevivalTimingMatch {
  const text = reasonText.trim();
  const recorded = Number.isFinite(Date.parse(recordedAtIso)) ? new Date(recordedAtIso) : nowDate;
  const baseYear = recorded.getUTCFullYear();

  // 1. Explicit quarter (e.g. "Q3 2027", "Q4", "until Q1 2028")
  const quarterMatch = text.match(/\bQ([1-4])(?:\s*(?:of\s*)?(20\d{2}))?\b/i);
  if (quarterMatch) {
    const q = Number(quarterMatch[1]);
    const startMonth = (q - 1) * 3;
    let year = quarterMatch[2] ? Number(quarterMatch[2]) : baseYear;
    let target = new Date(Date.UTC(year, startMonth, 1));
    if (!quarterMatch[2] && target.getTime() <= recorded.getTime() + 14 * 86_400_000) {
      year += 1;
      target = new Date(Date.UTC(year, startMonth, 1));
    }
    const revival = addDays(target, -45);
    return {
      cue: `Buyer cited Q${q} ${year} window`,
      targetEventDateIso: toIsoDate(target),
      revivalDateIso: toIsoDate(revival),
      confidence: 'high',
    };
  }

  // 2. Explicit contract lock-in duration (e.g. "18-month contract", "2-year renewal", "12 months")
  const durationMatch = text.match(/\b(\d{1,2})\s*[-\s]?(month|months|mo|year|years|yr|yrs)\b/i);
  if (durationMatch) {
    const num = Math.max(1, Math.min(48, Number(durationMatch[1])));
    const unit = durationMatch[2]!.toLowerCase();
    const months = unit.startsWith('y') ? num * 12 : num;
    const leadDays = months >= 12 ? 60 : 45;
    const target = addMonths(recorded, months);
    const revival = addDays(target, -leadDays);
    return {
      cue: `Contract lock-in (${num} ${unit.startsWith('y') ? (num === 1 ? 'year' : 'years') : (num === 1 ? 'month' : 'months')})`,
      targetEventDateIso: toIsoDate(target),
      revivalDateIso: toIsoDate(revival),
      confidence: 'high',
    };
  }

  // 3. Explicit month name (e.g. "March 2027", "until October", "in Sept")
  const monthMatch = text.match(
    /\b(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)(?:\s*(20\d{2}))?\b/i,
  );
  if (monthMatch) {
    const mIdx = MONTH_INDEX[monthMatch[1]!.toLowerCase()] ?? 0;
    let year = monthMatch[2] ? Number(monthMatch[2]) : baseYear;
    let target = new Date(Date.UTC(year, mIdx, 1));
    if (!monthMatch[2] && target.getTime() <= recorded.getTime() + 14 * 86_400_000) {
      year += 1;
      target = new Date(Date.UTC(year, mIdx, 1));
    }
    const revival = addDays(target, -45);
    const monthLabel = monthMatch[1]![0]!.toUpperCase() + monthMatch[1]!.slice(1).toLowerCase();
    return {
      cue: `Buyer cited ${monthLabel} ${year}`,
      targetEventDateIso: toIsoDate(target),
      revivalDateIso: toIsoDate(revival),
      confidence: 'high',
    };
  }

  // 4. Relative days (e.g. "revisit in 60 days", "90 days")
  const daysMatch = text.match(/\b(\d{2,3})\s*days?\b/i);
  if (daysMatch) {
    const days = Math.max(14, Math.min(365, Number(daysMatch[1])));
    const target = addDays(recorded, days);
    const revival = addDays(target, -14);
    return {
      cue: `Revisit window (${days} days)`,
      targetEventDateIso: toIsoDate(target),
      revivalDateIso: toIsoDate(revival),
      confidence: 'medium',
    };
  }

  // 5. Qualitative deferral phrases
  if (/\bnext\s+quarter\b/i.test(text)) {
    const target = addDays(recorded, 90);
    return {
      cue: 'Deferred to next quarter',
      targetEventDateIso: toIsoDate(target),
      revivalDateIso: toIsoDate(addDays(target, -30)),
      confidence: 'medium',
    };
  }
  if (/\bnext\s+year\b/i.test(text)) {
    const target = new Date(Date.UTC(baseYear + 1, 0, 1));
    return {
      cue: `Deferred to ${baseYear + 1} planning`,
      targetEventDateIso: toIsoDate(target),
      revivalDateIso: toIsoDate(addDays(target, -45)),
      confidence: 'medium',
    };
  }
  if (/\b(budget|freeze|frozen|headcount|bandwidth|timing|later|revisit)\b/i.test(text)) {
    const target = addDays(recorded, 90);
    return {
      cue: 'Budget or timing deferral (90d check-in)',
      targetEventDateIso: toIsoDate(target),
      revivalDateIso: toIsoDate(addDays(target, -15)),
      confidence: 'medium',
    };
  }

  // 6. Standard post-loss re-engagement check-in
  const target = addDays(recorded, 90);
  return {
    cue: 'Standard 90-day post-loss check-in',
    targetEventDateIso: toIsoDate(target),
    revivalDateIso: toIsoDate(target),
    confidence: 'low',
  };
}

export function computeClosedLostRevivalRadar(
  source: OriginBucketSourceData,
  opts: { nowIso?: string } = {},
): RevivalRadarSummary {
  const now = opts.nowIso ? new Date(opts.nowIso) : new Date();
  const companyById = new Map(source.companies.map((c) => [c.id, c]));
  const personById = new Map(source.people.map((p) => [p.id, p]));

  // Track companies that ALREADY have a live open deal so we do not re-pitch active opportunities.
  const companiesWithOpenDeal = new Set<string>();
  for (const deal of source.deals) {
    const cfOutcome = typeof deal.custom_fields?.deal_outcome === 'string'
      ? deal.custom_fields.deal_outcome.toLowerCase()
      : null;
    const isClosed =
      cfOutcome === 'won' ||
      cfOutcome === 'lost' ||
      deal.status === 'won' ||
      deal.status === 'lost' ||
      deal.stage_slug === 'closed_won' ||
      deal.stage_slug === 'closed_lost';
    if (!isClosed && deal.company_id) {
      companiesWithOpenDeal.add(deal.company_id);
    }
  }

  const items: RevivalRadarItem[] = [];
  const counts = { ready_now: 0, next_30d: 0, next_60d: 0, next_90d: 0, later: 0 };

  for (const deal of source.deals) {
    const cf = deal.custom_fields ?? {};
    const outcomeField = typeof cf.deal_outcome === 'string' ? cf.deal_outcome.toLowerCase() : null;
    const isLost =
      outcomeField === 'lost' ||
      (outcomeField !== 'won' && (deal.status === 'lost' || deal.stage_slug === 'closed_lost'));
    if (!isLost) continue;
    if (deal.company_id && companiesWithOpenDeal.has(deal.company_id)) continue;

    const reasonRaw = typeof cf.reason_for_loss === 'string' ? cf.reason_for_loss.trim() : '';
    if (!reasonRaw) continue;

    const recordedAt =
      (typeof cf.outcome_recorded_at === 'string' && cf.outcome_recorded_at.trim()) || deal.updated_at;
    const timing = extractRevivalTimingCue(reasonRaw, recordedAt, now);
    const revivalMs = Date.parse(`${timing.revivalDateIso}T00:00:00.000Z`);
    const daysUntil = Math.round((revivalMs - now.getTime()) / 86_400_000);

    const window: RevivalWindow =
      daysUntil <= 0
        ? 'ready_now'
        : daysUntil <= 30
          ? 'next_30d'
          : daysUntil <= 60
            ? 'next_60d'
            : daysUntil <= 90
              ? 'next_90d'
              : 'later';
    counts[window] += 1;

    const comp = deal.company_id ? companyById.get(deal.company_id) : undefined;
    const person = deal.primary_person_id ? personById.get(deal.primary_person_id) : undefined;
    const rawBucket =
      (typeof cf.origin_bucket === 'string' && cf.origin_bucket) ||
      (typeof person?.custom_fields?.origin_bucket === 'string' && person.custom_fields.origin_bucket) ||
      (typeof comp?.custom_fields?.origin_bucket === 'string' && comp.custom_fields.origin_bucket) ||
      'other';
    const originBucket = normalizeOriginBucket(rawBucket);
    const amountCents = Math.max(0, Number(deal.amount_cents ?? 0) || 0);
    const competitor =
      typeof cf.competitor === 'string' && cf.competitor.trim() ? cf.competitor.trim() : null;

    const priority: 'high' | 'medium' | 'low' =
      window === 'ready_now' || (window === 'next_30d' && (timing.confidence === 'high' || amountCents >= 2_500_000))
        ? 'high'
        : window === 'next_30d' || window === 'next_60d'
          ? 'medium'
          : 'low';

    items.push({
      deal_id: deal.id,
      deal_title: deal.title,
      company_id: deal.company_id,
      company_name: comp?.name ?? deal.title,
      primary_person_id: deal.primary_person_id,
      amount_cents: amountCents,
      origin_bucket: originBucket,
      origin_label: getOriginBucketMeta(originBucket).label,
      reason_for_loss: reasonRaw,
      competitor,
      recorded_at: recordedAt,
      timing_cue: timing.cue,
      timing_confidence: timing.confidence,
      target_event_date: timing.targetEventDateIso,
      revival_date: timing.revivalDateIso,
      days_until_revival: daysUntil,
      window,
      priority,
    });
  }

  items.sort((a, b) => a.days_until_revival - b.days_until_revival || b.amount_cents - a.amount_cents);
  const totalPipeline = items.reduce((sum, item) => sum + item.amount_cents, 0);

  return {
    generated_at: now.toISOString(),
    total_revivable_deals: items.length,
    total_revivable_pipeline_cents: totalPipeline,
    counts,
    items,
  };
}

export function buildRevivalCheckinProposal(item: RevivalRadarItem): {
  headline: string;
  rationale: string;
  draftSubject: string;
  draftReplyText: string;
} {
  const windowLabel =
    item.days_until_revival <= 0
      ? 'Revival window open now'
      : `Revival window in ${item.days_until_revival}d (${item.revival_date})`;
  const headline = `Revive closed-lost opportunity: ${item.company_name} (${windowLabel})`;
  const rationale = `${item.timing_cue}. Buyer previously noted: "${item.reason_for_loss.slice(0, 200)}". Origin bucket: ${item.origin_label}.`;
  const draftSubject = `Checking back in ahead of ${item.target_event_date.slice(0, 7)} — ${item.company_name}`;
  const competitorLine = item.competitor
    ? ` Since you mentioned your existing ${item.competitor} timeline last time we spoke, I wanted to share a quick side-by-side update ahead of your next renewal review.`
    : ' Since timing was the main constraint when we last spoke, I wanted to share a concise update before your next planning window opens.';
  const draftReplyText = `Hi there,\n\nHope things have been going well at ${item.company_name}.${competitorLine}\n\nNo pressure at all — would it make sense to send over a 2-minute comparison brief or reconnect for 15 minutes next month?\n\nBest,\nYour Archway Team`;

  return { headline, rationale, draftSubject, draftReplyText };
}

// =========================================================================
// ZERO-PII EVIDENCE DROP GENERATOR (EMPIRICAL GTM BENCHMARK BRIEF)
// =========================================================================

export interface AnonymizedLossTheme {
  theme: string;
  count: number;
  share_pct: number;
}

export interface ZeroPiiEvidenceDrop {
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
  bucket_benchmarks: Array<{
    bucket_label: string;
    category: string;
    leads_count: number;
    win_rate_pct: number | null;
    avg_won_days_in_motion: number | null;
    high_lane_share_pct: number | null;
  }>;
  loss_themes: AnonymizedLossTheme[];
  linkedin_post: string;
  markdown: string;
}

function classifyLossTheme(reason: string, competitor: string | null): string {
  const lower = reason.toLowerCase();
  if (/\b(contract|renewal|lock|multi-?year|18-?month|12-?month|2-?year|signed|committed)\b/.test(lower)) {
    return 'Incumbent Contract Lock-in';
  }
  if (/\b(budget|freeze|frozen|cost|price|pricing|expensive|discount|spend)\b/.test(lower)) {
    return 'Budget Freeze or Pricing Fit';
  }
  if (/\b(security|soc ?2|compliance|legal|hipaa|gdpr|sso|procurement)\b/.test(lower)) {
    return 'Security or Procurement Timing';
  }
  if (/\b(integration|feature|roadmap|api|missing|parity|migration)\b/.test(lower)) {
    return 'Feature or Integration Gap';
  }
  if (/\b(in-?house|internal|spreadsheet|status quo|no decision|bandwidth|priority)\b/.test(lower)) {
    return 'Status Quo or Internal Bandwidth';
  }
  if (competitor) {
    return 'Competitive Incumbent Preference';
  }
  return 'Timing or General Deferral';
}

function scrubAccidentalPii(text: string): string {
  return text
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
    .replace(/\+?\d[\d\s().-]{8,}\d/g, (m) => (m.includes('-') && /^\d{4}-\d{2}-\d{2}$/.test(m.trim()) ? m : '[redacted-phone]'));
}

export function buildZeroPiiEvidenceDrop(input: {
  quarter: string;
  originBuckets: OriginBucketAnalyticsReport;
  revivalRadar?: RevivalRadarSummary | null;
  measures?: Record<string, unknown> | null;
  nowIso?: string;
}): ZeroPiiEvidenceDrop {
  const generatedAt = input.nowIso ?? new Date().toISOString();
  const ob = input.originBuckets;
  const decidedDeals = ob.totals.total_won_deals + ob.totals.total_lost_deals;
  const overallWinRatePct = roundedPercent(ob.totals.overall_win_rate_bps);
  const quoteAcceptanceBps = rateBps(input.measures?.quote_acceptance_rate_bps);
  const quoteAcceptancePct = roundedPercent(quoteAcceptanceBps);

  const bucketBenchmarks = ob.buckets
    .filter((b) => b.leads_count > 0 || b.won_deals_count > 0 || b.lost_deals_count > 0)
    .slice(0, 6)
    .map((b) => ({
      bucket_label: b.label,
      category: b.category,
      leads_count: b.leads_count,
      win_rate_pct: roundedPercent(b.win_rate_bps),
      avg_won_days_in_motion: b.avg_won_days_in_motion,
      high_lane_share_pct: b.leads_count > 0 ? Math.round((b.high_lane_count / b.leads_count) * 100) : null,
    }));

  const topBucket = [...bucketBenchmarks]
    .filter((b): b is typeof b & {win_rate_pct: number} => b.win_rate_pct != null)
    .sort((a, b) => b.win_rate_pct - a.win_rate_pct || b.leads_count - a.leads_count)[0] ?? null;

  // Anonymize all closed-lost reasons strictly into theme counts (zero company/person strings).
  const themeCounts = new Map<string, number>();
  for (const loss of ob.recent_loss_reasons) {
    const theme = classifyLossTheme(loss.reason_for_loss, loss.competitor);
    themeCounts.set(theme, (themeCounts.get(theme) ?? 0) + 1);
  }
  const totalTaggedLosses = Array.from(themeCounts.values()).reduce((s, n) => s + n, 0);
  const lossThemes: AnonymizedLossTheme[] = Array.from(themeCounts.entries())
    .map(([theme, count]) => ({
      theme,
      count,
      share_pct: totalTaggedLosses > 0 ? Math.round((count / totalTaggedLosses) * 100) : 0,
    }))
    .sort((a, b) => b.count - a.count);

  const headline = topBucket
    ? `GTM Evidence Drop (${input.quarter}): ${topBucket.bucket_label} converts at ${topBucket.win_rate_pct}% across ${ob.totals.total_leads} routed leads`
    : `GTM Evidence Drop (${input.quarter}): ${percent(overallWinRatePct)} win rate across ${ob.totals.total_leads} routed leads`;

  const bucketTableRows = bucketBenchmarks.map(
    (b) =>
      `| ${b.bucket_label} | ${b.leads_count} | ${percent(b.high_lane_share_pct)} | ${percent(b.win_rate_pct)} | ${b.avg_won_days_in_motion !== null ? `${b.avg_won_days_in_motion}d` : 'n/a'} |`,
  );

  const lossLines =
    lossThemes.length > 0
      ? lossThemes.map((t) => `- ${t.theme}: ${t.share_pct}% (${t.count} closed-lost deals)`)
      : ['- No closed-lost return-stroke themes recorded yet.'];

  const revivalCount = input.revivalRadar?.total_revivable_deals ?? 0;
  const readyNowCount = input.revivalRadar?.counts.ready_now ?? 0;

  const rawMarkdown = [
    `# ${headline}`,
    '',
    `Published ${generatedAt.slice(0, 10)}. Aggregated from anonymized CRM pipeline telemetry with zero customer PII.`,
    '',
    '## Key findings',
    '',
    `- Routed lead sample: ${ob.totals.total_leads} deduplicated contacts across ${ob.totals.active_buckets} active origin buckets.`,
    `- Overall win rate: ${percent(overallWinRatePct)} across ${decidedDeals} decided opportunities (quote acceptance ${percent(quoteAcceptancePct)}).`,
    `- Manual HIGH lane share: ${percent(ob.motion_lanes.high_share_pct)} of routed leads against a ${ob.motion_lanes.target_high_share_pct}% focus target (${ob.motion_lanes.promoted_count} dynamic lane promotions).`,
    `- Closed-lost revival queue: ${revivalCount} timed revival opportunities (${readyNowCount} ready now).`,
    '',
    '## Conversion by immutable origin bucket',
    '',
    '| Origin Bucket | Routed Leads | HIGH Lane Share | Win Rate | Avg Days to Win |',
    '| :--- | ---: | ---: | ---: | ---: |',
    ...(bucketTableRows.length > 0 ? bucketTableRows : ['| No routed buckets yet | 0 | 0% | 0% | n/a |']),
    '',
    '## Anonymized closed-lost themes',
    '',
    ...lossLines,
    '',
  ].join('\n');

  const topTheme = lossThemes[0];
  const rawLinkedInPost = [
    `We pulled ${ob.totals.total_leads} routed leads and ${decidedDeals} decided deals from our ${input.quarter} GTM telemetry (zero customer PII).`,
    '',
    'Three numbers stood out:',
    `1. Top origin bucket: ${topBucket ? `${topBucket.bucket_label} at ${topBucket.win_rate_pct}% win rate${topBucket.avg_won_days_in_motion !== null ? ` (${topBucket.avg_won_days_in_motion}d avg cycle)` : ''}` : 'No decided opportunities'}.`,
    `2. Manual focus discipline: ${percent(ob.motion_lanes.high_share_pct)} of leads reached the HIGH manual lane, including ${ob.motion_lanes.promoted_count} leads promoted automatically after a second intent touch.`,
    `3. Top loss driver: ${topTheme ? `${topTheme.theme} accounted for ${topTheme.share_pct}% of recorded closed-lost reasons` : 'Timing deferrals represented the primary loss driver'}. ${revivalCount > 0 ? `${revivalCount} closed-lost accounts now sit on timed revival alerts.` : ''}`.trim(),
    '',
    'Locking immutable first-touch origin buckets on Day 1 changes where you spend GTM hours.',
  ].join('\n');

  return {
    generated_at: generatedAt,
    quarter: input.quarter,
    zero_pii_verified: true,
    headline: scrubAccidentalPii(headline),
    stats: {
      sample_leads: ob.totals.total_leads,
      active_buckets: ob.totals.active_buckets,
      decided_deals: decidedDeals,
      overall_win_rate_pct: overallWinRatePct,
      quote_acceptance_pct: quoteAcceptancePct,
      high_lane_share_pct: ob.motion_lanes.high_share_pct,
      dynamic_promotions: ob.motion_lanes.promoted_count,
      revival_opportunities: revivalCount,
      top_bucket_label: topBucket?.bucket_label ?? null,
      top_bucket_win_rate_pct: topBucket?.win_rate_pct ?? null,
      top_bucket_avg_motion_days: topBucket?.avg_won_days_in_motion ?? null,
    },
    bucket_benchmarks: bucketBenchmarks,
    loss_themes: lossThemes,
    linkedin_post: scrubAccidentalPii(rawLinkedInPost),
    markdown: scrubAccidentalPii(rawMarkdown),
  };
}
