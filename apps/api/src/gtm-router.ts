/**
 * Middle-Out Agentic GTM Router, Immutable Origin-Bucket Attribution,
 * 3-Lane Dynamic Motion Scoring (HIGH / MID / LOW), and 4-Field Closed-Deal Return Stroke.
 *
 * Pure zero-dependency TypeScript so API routes, Postgres 18 tests, and unit tests
 * share deterministic scoring and calibration logic.
 */

export type GtmOriginBucket =
  | 'linkedin_profile_viewer'
  | 'linkedin_post_engager'
  | 'linkedin_connection'
  | 'linkedin_dm'
  | 'linkedin_company_page'
  | 'website_intent'
  | 'website_form'
  | 'pricing_estimator'
  | 'mcp_install'
  | 'cold_outbound'
  | 'gmail_thread'
  | 'referral'
  | 'other';

export type GtmMotionLane = 'HIGH' | 'MID' | 'LOW';

export type GtmBucketCategory =
  | 'linkedin_profile'
  | 'linkedin_company'
  | 'website'
  | 'product_other';

export interface GtmBucketMeta {
  bucket: GtmOriginBucket;
  label: string;
  category: GtmBucketCategory;
  baseIntentPoints: number;
}

export const GTM_ORIGIN_BUCKET_CATALOG: readonly GtmBucketMeta[] = [
  { bucket: 'linkedin_dm', label: 'LinkedIn Inbound DM', category: 'linkedin_profile', baseIntentPoints: 38 },
  { bucket: 'linkedin_post_engager', label: 'LinkedIn Post Engager', category: 'linkedin_profile', baseIntentPoints: 26 },
  { bucket: 'linkedin_profile_viewer', label: 'LinkedIn Profile Viewer', category: 'linkedin_profile', baseIntentPoints: 24 },
  { bucket: 'linkedin_connection', label: 'LinkedIn New Connection', category: 'linkedin_profile', baseIntentPoints: 20 },
  { bucket: 'linkedin_company_page', label: 'LinkedIn Company Page', category: 'linkedin_company', baseIntentPoints: 22 },
  { bucket: 'pricing_estimator', label: 'Interactive Pricing Estimator', category: 'website', baseIntentPoints: 40 },
  { bucket: 'website_form', label: 'Website Lead Form', category: 'website', baseIntentPoints: 34 },
  { bucket: 'website_intent', label: 'Website Intent (archway.js)', category: 'website', baseIntentPoints: 28 },
  { bucket: 'mcp_install', label: 'MCP / CLI Install', category: 'product_other', baseIntentPoints: 32 },
  { bucket: 'referral', label: 'Referral / Partner', category: 'product_other', baseIntentPoints: 36 },
  { bucket: 'gmail_thread', label: 'Gmail Thread', category: 'product_other', baseIntentPoints: 24 },
  { bucket: 'cold_outbound', label: 'Outbound Sequence', category: 'product_other', baseIntentPoints: 14 },
  { bucket: 'other', label: 'Other / Direct', category: 'product_other', baseIntentPoints: 12 },
] as const;

const BUCKET_META_MAP = new Map<GtmOriginBucket, GtmBucketMeta>(
  GTM_ORIGIN_BUCKET_CATALOG.map((item) => [item.bucket, item]),
);

const CONSUMER_EMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'yahoo.com',
  'hotmail.com',
  'outlook.com',
  'live.com',
  'icloud.com',
  'me.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'hey.com',
  'fastmail.com',
  'pm.me',
  'gmx.com',
]);

export function isConsumerEmailDomain(domain: string | null | undefined): boolean {
  if (!domain) return false;
  const cleaned = domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .split('/')[0] ?? '';
  return CONSUMER_EMAIL_DOMAINS.has(cleaned);
}

const SENIOR_TITLE_RE =
  /\b(founder|co-?founder|ceo|cto|cfo|coo|cro|cmo|vp|vice president|head of|director|chief|partner|managing|owner|principal)\b/i;

export function normalizeOriginBucket(
  raw: unknown,
  fallback: GtmOriginBucket = 'other',
): GtmOriginBucket {
  if (typeof raw === 'string') {
    const cleaned = raw.trim().toLowerCase() as GtmOriginBucket;
    if (BUCKET_META_MAP.has(cleaned)) return cleaned;
  }
  return fallback;
}

export function inferOriginBucketFromSourceKind(sourceKind: string | undefined): GtmOriginBucket {
  switch (sourceKind) {
    case 'linkedin_person':
      return 'linkedin_profile_viewer';
    case 'linkedin_company':
      return 'linkedin_company_page';
    case 'gmail_thread':
      return 'gmail_thread';
    default:
      return 'website_intent';
  }
}

export function getOriginBucketMeta(bucket: GtmOriginBucket): GtmBucketMeta {
  return BUCKET_META_MAP.get(bucket) ?? BUCKET_META_MAP.get('other')!;
}

export interface GtmCaptureHistoryEntry {
  bucket: GtmOriginBucket;
  event: string;
  signal_score: number;
  captured_at: string;
  source_url?: string;
  submission_id?: string;
}

export function findDuplicateCaptureSubmission(
  existingCustomFields: Record<string, unknown> | null | undefined,
  submissionId: string | null | undefined,
): boolean {
  const key = typeof submissionId === 'string' ? submissionId.trim() : '';
  if (!key || !existingCustomFields || typeof existingCustomFields !== 'object') return false;
  const history = existingCustomFields.capture_history;
  if (!Array.isArray(history)) return false;
  return history.some(
    (entry) =>
      entry &&
      typeof entry === 'object' &&
      typeof (entry as Record<string, unknown>).submission_id === 'string' &&
      String((entry as Record<string, unknown>).submission_id).trim() === key,
  );
}

export interface ImmutableOriginMergeResult {
  custom_fields: Record<string, unknown>;
  origin_bucket: GtmOriginBucket;
  origin_locked: boolean;
  origin_captured_at: string;
  capture_event_count: number;
  distinct_bucket_count: number;
  previous_motion_lane: GtmMotionLane | null;
}

/**
 * Merges a new capture signal into a record's `custom_fields` while strictly keeping
 * the first-touch `origin_bucket` and `origin_captured_at` immutable.
 */
export function mergeImmutableOriginBucket(
  existingCustomFields: Record<string, unknown> | null | undefined,
  incomingBucket: GtmOriginBucket,
  opts: {
    eventType?: string;
    signalScore?: number;
    sourceUrl?: string;
    submissionId?: string;
    nowIso?: string;
    extraFields?: Record<string, unknown>;
  } = {},
): ImmutableOriginMergeResult {
  const existing =
    existingCustomFields && typeof existingCustomFields === 'object' && !Array.isArray(existingCustomFields)
      ? { ...existingCustomFields }
      : {};
  const nowIso = opts.nowIso ?? new Date().toISOString();

  const existingRaw = typeof existing.origin_bucket === 'string' ? existing.origin_bucket.trim().toLowerCase() : '';
  const hasLockedOrigin = existingRaw.length > 0 && BUCKET_META_MAP.has(existingRaw as GtmOriginBucket);
  const lockedOrigin: GtmOriginBucket = hasLockedOrigin
    ? (existingRaw as GtmOriginBucket)
    : incomingBucket;
  const originCapturedAt =
    hasLockedOrigin && typeof existing.origin_captured_at === 'string' && existing.origin_captured_at.trim()
      ? existing.origin_captured_at.trim()
      : nowIso;
  const firstSeenAt =
    typeof existing.first_seen_at === 'string' && existing.first_seen_at.trim()
      ? existing.first_seen_at.trim()
      : originCapturedAt;

  const prevHistory = Array.isArray(existing.capture_history)
    ? (existing.capture_history as GtmCaptureHistoryEntry[]).filter(
        (h) => h && typeof h === 'object' && typeof h.bucket === 'string',
      )
    : [];

  const nextEntry: GtmCaptureHistoryEntry = {
    bucket: incomingBucket,
    event: (opts.eventType ?? 'signal_captured').slice(0, 80),
    signal_score: Math.max(0, Math.min(100, Math.round(opts.signalScore ?? 0))),
    captured_at: nowIso,
    ...(opts.sourceUrl ? { source_url: opts.sourceUrl.slice(0, 500) } : {}),
    ...(opts.submissionId ? { submission_id: opts.submissionId.slice(0, 128) } : {}),
  };

  const mergedHistory = [...prevHistory, nextEntry].slice(-12);
  const distinctBuckets = new Set<string>([lockedOrigin, ...mergedHistory.map((h) => h.bucket)]);
  const prevCount = typeof existing.capture_event_count === 'number' && Number.isFinite(existing.capture_event_count)
    ? Math.max(0, Math.floor(existing.capture_event_count))
    : prevHistory.length;
  const nextCount = prevCount + 1;

  const prevLaneRaw = typeof existing.gtm_motion_lane === 'string' ? existing.gtm_motion_lane.toUpperCase() : '';
  const previousMotionLane: GtmMotionLane | null =
    prevLaneRaw === 'HIGH' || prevLaneRaw === 'MID' || prevLaneRaw === 'LOW'
      ? (prevLaneRaw as GtmMotionLane)
      : null;

  const customFields: Record<string, unknown> = {
    ...existing,
    ...(opts.extraFields ?? {}),
    origin_bucket: lockedOrigin,
    origin_captured_at: originCapturedAt,
    first_seen_at: firstSeenAt,
    last_seen_at: nowIso,
    latest_capture_bucket: incomingBucket,
    capture_event_count: nextCount,
    distinct_bucket_count: distinctBuckets.size,
    capture_history: mergedHistory,
  };

  return {
    custom_fields: customFields,
    origin_bucket: lockedOrigin,
    origin_locked: hasLockedOrigin,
    origin_captured_at: originCapturedAt,
    capture_event_count: nextCount,
    distinct_bucket_count: distinctBuckets.size,
    previous_motion_lane: previousMotionLane,
  };
}

export interface GtmRouterScoringInput {
  originBucket: GtmOriginBucket;
  latestBucket: GtmOriginBucket;
  email?: string | null;
  title?: string | null;
  industry?: string | null;
  companyName?: string | null;
  firstName?: string | null;
  estimatedBudgetCents?: number | null;
  distinctBucketCount: number;
  captureEventCount: number;
  previousMotionLane: GtmMotionLane | null;
  priorScore?: number | null;
  note?: string | null;
  scoringRules?: {
    tier1_min_score?: number;
    tier2_min_score?: number;
    work_email_bonus?: number;
    senior_title_bonus?: number;
    enterprise_budget_cents?: number;
    enterprise_budget_bonus?: number;
    target_industries?: readonly string[];
    target_industry_bonus?: number;
  } | null;
}

export interface GtmRouterDecision {
  fit_score: number;
  intent_score: number;
  recency_bonus: number;
  total_score: number;
  motion_lane: GtmMotionLane;
  previous_motion_lane: GtmMotionLane | null;
  promoted: boolean;
  reasons: string[];
  recommended_action: string;
  slack_alert_text: string;
  draft_subject: string;
  draft_reply_text: string;
}

const LANE_RANK: Record<GtmMotionLane, number> = {
  LOW: 1,
  MID: 2,
  HIGH: 3,
};

/**
 * Re-evaluates a person's fit, intent, and dynamic motion lane (`HIGH` / `MID` / `LOW`)
 * on every new capture touch. Keeps `HIGH` conservative (~top 5% manual sell-by-chat).
 */
export function computeGtmRouterDecision(input: GtmRouterScoringInput): GtmRouterDecision {
  const rules = input.scoringRules ?? {};
  // Conservative top-5% HIGH threshold defaults to 80 unless workspace tightened/tuned Tier 1.
  const highMin = Math.max(60, Math.min(98, rules.tier1_min_score ?? 80));
  const midMin = Math.max(30, Math.min(highMin - 8, rules.tier2_min_score ?? 56));
  const workEmailBonus = rules.work_email_bonus ?? 15;
  const seniorTitleBonus = rules.senior_title_bonus ?? 16;
  const enterpriseBudgetCents = rules.enterprise_budget_cents ?? 5_000_000;
  const enterpriseBudgetBonus = rules.enterprise_budget_bonus ?? 18;
  const targetIndustries = (rules.target_industries ?? ['saas', 'ecommerce', 'agency', 'fintech']).map((s) =>
    s.trim().toLowerCase(),
  );
  const targetIndustryBonus = rules.target_industry_bonus ?? 10;

  let fitScore = 10;
  const reasons: string[] = [];

  const cleanEmail = input.email?.trim().toLowerCase() ?? '';
  const emailDomain = cleanEmail.includes('@') ? cleanEmail.split('@')[1] : '';
  if (emailDomain && !CONSUMER_EMAIL_DOMAINS.has(emailDomain)) {
    fitScore += workEmailBonus;
    reasons.push(`Work domain (${emailDomain})`);
  }

  const title = input.title?.trim() ?? '';
  if (title && SENIOR_TITLE_RE.test(title)) {
    fitScore += seniorTitleBonus;
    reasons.push(`Senior buyer role (${title})`);
  }

  const industry = input.industry?.trim().toLowerCase() ?? '';
  if (industry && targetIndustries.some((t) => industry.includes(t))) {
    fitScore += targetIndustryBonus;
    reasons.push(`Target ICP industry (${input.industry?.trim()})`);
  }

  const budget = typeof input.estimatedBudgetCents === 'number' && Number.isFinite(input.estimatedBudgetCents)
    ? input.estimatedBudgetCents
    : 0;
  if (budget >= enterpriseBudgetCents) {
    fitScore += enterpriseBudgetBonus;
    reasons.push(`Enterprise budget ($${Math.round(budget / 100).toLocaleString('en-US')})`);
  } else if (budget >= 1_200_000) {
    fitScore += Math.round(enterpriseBudgetBonus / 2);
    reasons.push(`Mid-market budget ($${Math.round(budget / 100).toLocaleString('en-US')})`);
  }

  const latestMeta = getOriginBucketMeta(input.latestBucket);
  const originMeta = getOriginBucketMeta(input.originBucket);
  let intentScore = latestMeta.baseIntentPoints;
  reasons.push(`Captured via ${latestMeta.label}`);

  // Multi-touch / cross-bucket momentum boosts dynamic promotion from LOW/MID -> HIGH.
  let recencyBonus = 0;
  if (input.distinctBucketCount >= 2) {
    recencyBonus += 14;
    reasons.push(`Cross-channel engagement (${input.distinctBucketCount} capture buckets)`);
  } else if (input.captureEventCount >= 2) {
    recencyBonus += 8;
    reasons.push(`Repeat touch (${input.captureEventCount} captured events)`);
  }

  const computedTotal = Math.max(10, Math.min(99, fitScore + intentScore + recencyBonus));
  const priorScore = typeof input.priorScore === 'number' && Number.isFinite(input.priorScore) ? input.priorScore : 0;
  // Never demote below a decayed floor on a fresh positive signal.
  const totalScore = Math.max(computedTotal, Math.min(99, Math.round(priorScore * 0.85) + 6));

  const motionLane: GtmMotionLane =
    totalScore >= highMin ? 'HIGH' : totalScore >= midMin ? 'MID' : 'LOW';

  const promoted =
    input.previousMotionLane !== null && LANE_RANK[motionLane] > LANE_RANK[input.previousMotionLane];

  const recommendedAction =
    motionLane === 'HIGH'
      ? 'Manual human sell-by-chat (personal email, DM, or 15-minute live walkthrough)'
      : motionLane === 'MID'
        ? 'Enroll in assisted multi-touch sequence with human review on replies'
        : 'Keep in marketing nurture and re-evaluate automatically on next pricing or social touch';

  const greeting = input.firstName?.trim() || 'there';
  const companyLabel = input.companyName?.trim() || (emailDomain ? emailDomain : 'your team');
  const laneTag = promoted
    ? `PROMOTED ${input.previousMotionLane} to ${motionLane}`
    : `${motionLane} Lane`;

  const slackAlertText = [
    `GTM Router (${laneTag}, ${totalScore}/100): ${input.firstName?.trim() || 'Lead'} at ${companyLabel}`,
    `Origin bucket (immutable): ${originMeta.label} | Latest touch: ${latestMeta.label}`,
    `Signals: ${reasons.slice(0, 4).join(' · ')}`,
    `Action: ${recommendedAction}. Draft queued on /today for human approval.`,
  ].join('\n');

  const draftSubject =
    input.latestBucket === 'linkedin_dm' || input.latestBucket === 'linkedin_post_engager'
      ? `Following up from LinkedIn — ${companyLabel}`
      : `Quick note for ${companyLabel}`;

  const noteSnippet = input.note?.trim()
    ? ` Noted context: "${input.note.trim().slice(0, 180)}".`
    : '';
  const draftReplyText = `Hi ${greeting},\n\nSaw your recent interaction (${latestMeta.label.toLowerCase()}) and wanted to reach out directly.${noteSnippet} Happy to share concrete numbers, a 1:1 buyer workspace, or jump on a quick 15-minute live walkthrough whenever timing works.\n\nBest,\nYour Archway Team`;

  return {
    fit_score: Math.min(60, fitScore),
    intent_score: intentScore,
    recency_bonus: recencyBonus,
    total_score: totalScore,
    motion_lane: motionLane,
    previous_motion_lane: input.previousMotionLane,
    promoted,
    reasons,
    recommended_action: recommendedAction,
    slack_alert_text: slackAlertText,
    draft_subject: draftSubject,
    draft_reply_text: draftReplyText,
  };
}

export function computeTimeInMotionDays(
  firstSeenIso: string | null | undefined,
  closedAtIso: string | null | undefined,
): number {
  const startMs = firstSeenIso ? Date.parse(firstSeenIso) : Number.NaN;
  const endMs = closedAtIso ? Date.parse(closedAtIso) : Date.now();
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return 0;
  return Math.max(0, Math.round((endMs - startMs) / (1000 * 60 * 60 * 24)));
}

export interface OriginBucketSourceData {
  people: Array<{
    id: string;
    primary_email_norm: string | null;
    first_name: string | null;
    last_name: string | null;
    company_id: string | null;
    custom_fields: Record<string, unknown>;
    created_at: string;
  }>;
  companies: Array<{
    id: string;
    name: string;
    domain_norm: string | null;
    custom_fields: Record<string, unknown>;
    created_at: string;
  }>;
  deals: Array<{
    id: string;
    title: string;
    stage_slug: string;
    status: 'open' | 'won' | 'lost';
    amount_cents: number;
    currency?: string | null;
    company_id: string | null;
    primary_person_id: string | null;
    custom_fields: Record<string, unknown>;
    created_at: string;
    updated_at: string;
  }>;
}

export interface OriginBucketMetricRow {
  bucket: GtmOriginBucket;
  label: string;
  category: GtmBucketCategory;
  leads_count: number;
  high_lane_count: number;
  mid_lane_count: number;
  low_lane_count: number;
  promoted_count: number;
  open_deals_count: number;
  open_pipeline_cents: number;
  won_deals_count: number;
  won_revenue_cents: number;
  won_amounts_by_currency: Array<{ currency: string; amount_cents: number }> | null;
  lost_deals_count: number;
  win_rate_bps: number | null;
  revenue_per_lead_cents: number;
  avg_won_days_in_motion: number | null;
  avg_lost_days_in_motion: number | null;
}

export interface CalibrationAlert {
  severity: 'info' | 'warn';
  code: string;
  title: string;
  detail: string;
}

export interface LossReasonEntry {
  deal_id: string;
  deal_title: string;
  origin_bucket: GtmOriginBucket;
  origin_label: string;
  reason_for_loss: string;
  competitor: string | null;
  time_in_motion_days: number;
  amount_cents: number;
  stored_currency: string | null;
  recorded_at: string;
}

export interface OriginBucketAnalyticsReport {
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
  buckets: OriginBucketMetricRow[];
  calibration_alerts: CalibrationAlert[];
  recent_loss_reasons: LossReasonEntry[];
}

function readBucketFromCustomFields(cf: Record<string, unknown> | null | undefined): GtmOriginBucket | null {
  if (!cf || typeof cf !== 'object') return null;
  const raw = typeof cf.origin_bucket === 'string' ? cf.origin_bucket.trim().toLowerCase() : '';
  if (raw && BUCKET_META_MAP.has(raw as GtmOriginBucket)) return raw as GtmOriginBucket;
  // Fall back to legacy source markers so existing records surface automatically.
  const sourceKind = typeof cf.source_kind === 'string' ? cf.source_kind.trim().toLowerCase() : '';
  if (sourceKind) return inferOriginBucketFromSourceKind(sourceKind);
  if (typeof cf.web_form_slug === 'string' && cf.web_form_slug) return 'website_form';
  if (typeof cf.estimator_slug === 'string' && cf.estimator_slug) return 'pricing_estimator';
  if (typeof cf.tracker_slug === 'string' && cf.tracker_slug) return 'website_intent';
  return null;
}

function readLaneFromCustomFields(cf: Record<string, unknown> | null | undefined): GtmMotionLane | null {
  if (!cf || typeof cf !== 'object') return null;
  const raw = typeof cf.gtm_motion_lane === 'string' ? cf.gtm_motion_lane.trim().toUpperCase() : '';
  if (raw === 'HIGH' || raw === 'MID' || raw === 'LOW') return raw;
  const tier = typeof cf.gtm_tier === 'string' ? cf.gtm_tier.trim().toLowerCase() : '';
  if (tier === 'tier_1') return 'HIGH';
  if (tier === 'tier_2') return 'MID';
  if (tier === 'tier_3') return 'LOW';
  return null;
}

const currencies = new Set(Intl.supportedValuesOf('currency'));

function storedCurrency(deal: OriginBucketSourceData['deals'][number]) {
  // An empty price is persisted as zero. The two cases cannot be distinguished here.
  if (!Number.isSafeInteger(deal.amount_cents) || deal.amount_cents <= 0) return null;
  const code = typeof deal.currency === 'string' ? deal.currency.trim().toUpperCase() : '';
  if (!currencies.has(code)) return null;
  const digits = new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions().maximumFractionDigits;
  return digits === 2 ? code : null;
}

export function computeOriginBucketAnalytics(
  source: OriginBucketSourceData,
  dealRule?: { object_access: { read: boolean }; row_scope: string; hidden_fields: string[] },
): OriginBucketAnalyticsReport {
  const showStoredAmounts = dealRule?.object_access.read && dealRule.row_scope === 'all' &&
    !dealRule.hidden_fields.includes('amount_cents') && !dealRule.hidden_fields.includes('currency');
  const personById = new Map(source.people.map((p) => [p.id, p]));
  const companyById = new Map(source.companies.map((c) => [c.id, c]));

  type BucketAcc = {
    leads_count: number;
    high_lane_count: number;
    mid_lane_count: number;
    low_lane_count: number;
    promoted_count: number;
    open_deals_count: number;
    open_pipeline_cents: number;
    won_deals_count: number;
    won_revenue_cents: number;
    winsByCurrency: Map<string, number> | null;
    lost_deals_count: number;
    won_days_sum: number;
    won_days_n: number;
    lost_days_sum: number;
    lost_days_n: number;
  };

  const accMap = new Map<GtmOriginBucket, BucketAcc>();
  const ensure = (bucket: GtmOriginBucket): BucketAcc => {
    let cur = accMap.get(bucket);
    if (!cur) {
      cur = {
        leads_count: 0,
        high_lane_count: 0,
        mid_lane_count: 0,
        low_lane_count: 0,
        promoted_count: 0,
        open_deals_count: 0,
        open_pipeline_cents: 0,
        won_deals_count: 0,
        won_revenue_cents: 0,
        winsByCurrency: showStoredAmounts ? new Map() : null,
        lost_deals_count: 0,
        won_days_sum: 0,
        won_days_n: 0,
        lost_days_sum: 0,
        lost_days_n: 0,
      };
      accMap.set(bucket, cur);
    }
    return cur;
  };

  let highCount = 0;
  let midCount = 0;
  let lowCount = 0;
  let promotedCount = 0;

  for (const person of source.people) {
    const comp = person.company_id ? companyById.get(person.company_id) : undefined;
    const bucket =
      readBucketFromCustomFields(person.custom_fields) ??
      readBucketFromCustomFields(comp?.custom_fields) ??
      'other';
    const lane =
      readLaneFromCustomFields(person.custom_fields) ??
      readLaneFromCustomFields(comp?.custom_fields) ??
      'LOW';
    const acc = ensure(bucket);
    acc.leads_count += 1;
    if (lane === 'HIGH') {
      acc.high_lane_count += 1;
      highCount += 1;
    } else if (lane === 'MID') {
      acc.mid_lane_count += 1;
      midCount += 1;
    } else {
      acc.low_lane_count += 1;
      lowCount += 1;
    }
    if (person.custom_fields?.gtm_promoted === true) {
      acc.promoted_count += 1;
      promotedCount += 1;
    }
  }

  const lossReasons: LossReasonEntry[] = [];
  let totalWonDeals = 0;
  let totalLostDeals = 0;
  let totalWonRevenueCents = 0;

  for (const deal of source.deals) {
    const person = deal.primary_person_id ? personById.get(deal.primary_person_id) : undefined;
    const comp = deal.company_id ? companyById.get(deal.company_id) : undefined;
    const bucket =
      readBucketFromCustomFields(deal.custom_fields) ??
      readBucketFromCustomFields(person?.custom_fields) ??
      readBucketFromCustomFields(comp?.custom_fields) ??
      'other';
    const acc = ensure(bucket);
    const amountCents = Math.max(0, Number(deal.amount_cents ?? 0) || 0);

    const outcomeField = typeof deal.custom_fields?.deal_outcome === 'string'
      ? deal.custom_fields.deal_outcome.toLowerCase()
      : null;
    const isWon =
      outcomeField === 'won'
        ? true
        : outcomeField === 'lost'
          ? false
          : deal.status === 'won' || deal.stage_slug === 'closed_won';
    const isLost =
      outcomeField === 'lost'
        ? true
        : !isWon && (deal.status === 'lost' || deal.stage_slug === 'closed_lost');

    const firstSeenIso =
      (typeof person?.custom_fields?.first_seen_at === 'string' && person.custom_fields.first_seen_at) ||
      (typeof comp?.custom_fields?.first_seen_at === 'string' && comp.custom_fields.first_seen_at) ||
      person?.created_at ||
      deal.created_at;
    const explicitDays =
      typeof deal.custom_fields?.time_in_motion_days === 'number' &&
      Number.isFinite(deal.custom_fields.time_in_motion_days)
        ? Math.max(0, Math.round(deal.custom_fields.time_in_motion_days))
        : null;
    const closedAtIso =
      (typeof deal.custom_fields?.outcome_recorded_at === 'string' && deal.custom_fields.outcome_recorded_at) ||
      deal.updated_at;
    const daysInMotion = explicitDays ?? computeTimeInMotionDays(firstSeenIso, closedAtIso);

    if (isWon) {
      acc.won_deals_count += 1;
      acc.won_revenue_cents += amountCents;
      // A partial sum must never stand in for all wins in this source.
      if (acc.winsByCurrency) {
        const currency = storedCurrency(deal);
        const sum = currency ? (acc.winsByCurrency.get(currency) ?? 0) + deal.amount_cents : null;
        if (currency && sum !== null && Number.isSafeInteger(sum)) acc.winsByCurrency.set(currency, sum);
        else acc.winsByCurrency = null;
      }
      acc.won_days_sum += daysInMotion;
      acc.won_days_n += 1;
      totalWonDeals += 1;
      totalWonRevenueCents += amountCents;
    } else if (isLost) {
      acc.lost_deals_count += 1;
      acc.lost_days_sum += daysInMotion;
      acc.lost_days_n += 1;
      totalLostDeals += 1;
      const reasonRaw =
        typeof deal.custom_fields?.reason_for_loss === 'string'
          ? deal.custom_fields.reason_for_loss.trim()
          : '';
      if (reasonRaw) {
        lossReasons.push({
          deal_id: deal.id,
          deal_title: deal.title,
          origin_bucket: bucket,
          origin_label: getOriginBucketMeta(bucket).label,
          reason_for_loss: reasonRaw,
          competitor:
            typeof deal.custom_fields?.competitor === 'string' && deal.custom_fields.competitor.trim()
              ? deal.custom_fields.competitor.trim()
              : null,
          time_in_motion_days: daysInMotion,
          amount_cents: amountCents,
          stored_currency: showStoredAmounts ? storedCurrency(deal) : null,
          recorded_at: closedAtIso,
        });
      }
    } else {
      acc.open_deals_count += 1;
      acc.open_pipeline_cents += amountCents;
    }
  }

  const buckets: OriginBucketMetricRow[] = Array.from(accMap.entries())
    .map(([bucket, acc]) => {
      const meta = getOriginBucketMeta(bucket);
      const decided = acc.won_deals_count + acc.lost_deals_count;
      const winRateBps = decided > 0 ? Math.round((acc.won_deals_count / decided) * 10000) : null;
      const revPerLead = acc.leads_count > 0 ? Math.round(acc.won_revenue_cents / acc.leads_count) : 0;
      return {
        bucket,
        label: meta.label,
        category: meta.category,
        leads_count: acc.leads_count,
        high_lane_count: acc.high_lane_count,
        mid_lane_count: acc.mid_lane_count,
        low_lane_count: acc.low_lane_count,
        promoted_count: acc.promoted_count,
        open_deals_count: acc.open_deals_count,
        open_pipeline_cents: acc.open_pipeline_cents,
        won_deals_count: acc.won_deals_count,
        won_revenue_cents: acc.won_revenue_cents,
        won_amounts_by_currency: acc.winsByCurrency
          ? Array.from(acc.winsByCurrency, ([currency, amount_cents]) => ({ currency, amount_cents }))
          : null,
        lost_deals_count: acc.lost_deals_count,
        win_rate_bps: winRateBps,
        revenue_per_lead_cents: revPerLead,
        avg_won_days_in_motion: acc.won_days_n > 0 ? Math.round(acc.won_days_sum / acc.won_days_n) : null,
        avg_lost_days_in_motion: acc.lost_days_n > 0 ? Math.round(acc.lost_days_sum / acc.lost_days_n) : null,
      };
    })
    .sort((a, b) => {
      if (b.won_revenue_cents !== a.won_revenue_cents) return b.won_revenue_cents - a.won_revenue_cents;
      if (b.open_pipeline_cents !== a.open_pipeline_cents) return b.open_pipeline_cents - a.open_pipeline_cents;
      return b.leads_count - a.leads_count;
    });

  const totalRouted = highCount + midCount + lowCount;
  const highSharePct = totalRouted > 0 ? Math.round((highCount / totalRouted) * 100) : null;
  const decidedTotal = totalWonDeals + totalLostDeals;
  const overallWinRateBps = decidedTotal > 0 ? Math.round((totalWonDeals / decidedTotal) * 10000) : null;

  const calibrationAlerts: CalibrationAlert[] = [];
  if (totalRouted >= 5 && highSharePct != null && highSharePct > 15) {
    calibrationAlerts.push({
      severity: 'warn',
      code: 'HIGH_LANE_OVERLOADED',
      title: `HIGH manual lane holds ${highSharePct}% of leads (target ~5%)`,
      detail: 'Raise your Tier 1 cutoff in Capture & Rules so human sell-by-chat capacity stays focused on top-fit buyers.',
    });
  } else if (totalRouted >= 5 && highCount === 0) {
    calibrationAlerts.push({
      severity: 'info',
      code: 'HIGH_LANE_EMPTY',
      title: 'Zero leads currently qualify for the HIGH manual lane',
      detail: 'Lower Tier 1 cutoff slightly or connect LinkedIn 4-audience clipping and archway.js pricing triggers.',
    });
  }

  const slowWinningBucket = buckets.find(
    (b) => b.won_deals_count >= 1 && b.avg_won_days_in_motion !== null && b.avg_won_days_in_motion >= 60 && b.high_lane_count === 0,
  );
  if (slowWinningBucket) {
    calibrationAlerts.push({
      severity: 'warn',
      code: 'SLOW_MID_LANE_CONVERSION',
      title: `${slowWinningBucket.label} wins deals after ${slowWinningBucket.avg_won_days_in_motion}d without HIGH routing`,
      detail: 'Promote qualified accounts from this origin bucket into the HIGH manual lane earlier to shorten sales cycles.',
    });
  }

  const topEfficiencyBucket = buckets
    .filter((b) => b.won_deals_count > 0 && b.leads_count > 0)
    .sort((a, b) => b.revenue_per_lead_cents - a.revenue_per_lead_cents)[0];
  if (topEfficiencyBucket) {
    calibrationAlerts.push({
      severity: 'info',
      code: 'TOP_EFFICIENCY_BUCKET',
      title: `${topEfficiencyBucket.label} leads conversion efficiency`,
      detail: `${topEfficiencyBucket.leads_count} leads produced ${topEfficiencyBucket.won_deals_count} won deal${topEfficiencyBucket.won_deals_count === 1 ? '' : 's'} ($${Math.round(topEfficiencyBucket.revenue_per_lead_cents / 100).toLocaleString('en-US')}/lead).`,
    });
  }

  lossReasons.sort((a, b) => b.recorded_at.localeCompare(a.recorded_at));

  return {
    generated_at: new Date().toISOString(),
    motion_lanes: {
      high_count: highCount,
      high_share_pct: highSharePct,
      target_high_share_pct: 5,
      mid_count: midCount,
      low_count: lowCount,
      total_routed: totalRouted,
      promoted_count: promotedCount,
    },
    totals: {
      active_buckets: buckets.filter((b) => b.leads_count > 0 || b.won_deals_count > 0 || b.open_deals_count > 0).length,
      total_leads: totalRouted,
      total_won_deals: totalWonDeals,
      total_lost_deals: totalLostDeals,
      total_won_revenue_cents: totalWonRevenueCents,
      overall_win_rate_bps: overallWinRateBps,
    },
    buckets,
    calibration_alerts: calibrationAlerts,
    recent_loss_reasons: lossReasons.slice(0, 8),
  };
}
