/**
 * Living Account GTM Journey & Signal Brief builder (Wave S).
 *
 * Pure zero-dependency TypeScript uniting immutable origin_bucket, multi-touch
 * capture_history, Viewed vs. Skipped vs. Stuck website signals, dynamic
 * HIGH / MID / LOW motion lanes, and closed-deal return strokes for Record 360.
 */

import {
  getOriginBucketMeta,
  normalizeOriginBucket,
  type GtmMotionLane,
  type GtmOriginBucket,
} from './gtm-router.js';

export interface AccountJourneyTouch {
  bucket: GtmOriginBucket;
  bucket_label: string;
  event: string;
  signal_score: number | null;
  captured_at: string;
  source_url: string | null;
}

export interface AccountGtmJourneyBrief {
  object_slug: string;
  record_id: string;
  origin_bucket: GtmOriginBucket | null;
  origin_label: string | null;
  origin_captured_at: string | null;
  first_seen_at: string | null;
  last_seen_at: string | null;
  motion_lane: GtmMotionLane;
  previous_motion_lane: GtmMotionLane | null;
  promoted: boolean;
  gtm_score: number | null;
  fit_score: number | null;
  intent_score: number | null;
  capture_event_count: number;
  distinct_bucket_count: number;
  heard_about_us: string | null;
  viewed_paths: string[];
  skipped_paths: string[];
  stuck_signal: string | null;
  return_stroke: {
    deal_outcome: 'won' | 'lost';
    reason_for_loss: string | null;
    win_reason: string | null;
    competitor: string | null;
    time_in_motion_days: number | null;
    recorded_at: string | null;
  } | null;
  touches: AccountJourneyTouch[];
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function readLane(cf: Record<string, unknown>): GtmMotionLane | null {
  const raw = typeof cf.gtm_motion_lane === 'string' ? cf.gtm_motion_lane.trim().toUpperCase() : '';
  if (raw === 'HIGH' || raw === 'MID' || raw === 'LOW') return raw;
  const tier = typeof cf.gtm_tier === 'string' ? cf.gtm_tier.trim().toLowerCase() : '';
  if (tier === 'tier_1') return 'HIGH';
  if (tier === 'tier_2') return 'MID';
  if (tier === 'tier_3') return 'LOW';
  return null;
}

function readExplicitBucket(cf: Record<string, unknown>): GtmOriginBucket | null {
  if (typeof cf.origin_bucket === 'string' && cf.origin_bucket.trim()) {
    return normalizeOriginBucket(cf.origin_bucket);
  }
  return null;
}

export function buildAccountGtmJourney(input: {
  objectSlug: string;
  record: Record<string, unknown>;
  relatedCompany?: Record<string, unknown> | null;
  relatedPerson?: Record<string, unknown> | null;
  memories?: ReadonlyArray<Record<string, unknown>>;
}): AccountGtmJourneyBrief {
  const recCf = asObj(input.record.custom_fields);
  const personCf = asObj(input.relatedPerson?.custom_fields);
  const compCf = asObj(input.relatedCompany?.custom_fields);

  const originBucket =
    readExplicitBucket(recCf) ?? readExplicitBucket(personCf) ?? readExplicitBucket(compCf);
  const originLabel = originBucket ? getOriginBucketMeta(originBucket).label : null;
  const originCapturedAt =
    (typeof recCf.origin_captured_at === 'string' && recCf.origin_captured_at) ||
    (typeof personCf.origin_captured_at === 'string' && personCf.origin_captured_at) ||
    (typeof compCf.origin_captured_at === 'string' && compCf.origin_captured_at) ||
    null;

  const firstSeenAt =
    (typeof recCf.first_seen_at === 'string' && recCf.first_seen_at) ||
    (typeof personCf.first_seen_at === 'string' && personCf.first_seen_at) ||
    originCapturedAt ||
    (typeof input.record.created_at === 'string' ? input.record.created_at : null);

  const lastSeenAt =
    (typeof recCf.last_seen_at === 'string' && recCf.last_seen_at) ||
    (typeof personCf.last_seen_at === 'string' && personCf.last_seen_at) ||
    (typeof input.record.updated_at === 'string' ? input.record.updated_at : null);

  const relScore = Number(input.record.relationship_score ?? NaN);
  const derivedLane: GtmMotionLane = Number.isFinite(relScore)
    ? relScore >= 80
      ? 'HIGH'
      : relScore >= 55
        ? 'MID'
        : 'LOW'
    : 'LOW';

  const motionLane = readLane(recCf) ?? readLane(personCf) ?? readLane(compCf) ?? derivedLane;
  const prevLaneRaw =
    (typeof recCf.gtm_previous_motion_lane === 'string' && recCf.gtm_previous_motion_lane.toUpperCase()) ||
    (typeof personCf.gtm_previous_motion_lane === 'string' && personCf.gtm_previous_motion_lane.toUpperCase()) ||
    '';
  const previousMotionLane: GtmMotionLane | null =
    prevLaneRaw === 'HIGH' || prevLaneRaw === 'MID' || prevLaneRaw === 'LOW'
      ? (prevLaneRaw as GtmMotionLane)
      : null;

  const promoted = Boolean(recCf.gtm_promoted === true || personCf.gtm_promoted === true);
  const gtmScore =
    typeof recCf.gtm_score === 'number'
      ? recCf.gtm_score
      : typeof personCf.gtm_score === 'number'
        ? personCf.gtm_score
        : null;
  const fitScore = typeof recCf.gtm_fit_score === 'number' ? recCf.gtm_fit_score : null;
  const intentScore = typeof recCf.gtm_intent_score === 'number' ? recCf.gtm_intent_score : null;

  const heardAboutUs =
    (typeof recCf.heard_about_us === 'string' && recCf.heard_about_us.trim()) ||
    (typeof personCf.heard_about_us === 'string' && personCf.heard_about_us.trim()) ||
    null;

  // Merge Viewed / Skipped / Stuck website intelligence from account memories
  const viewedSet = new Set<string>();
  const skippedSet = new Set<string>();
  let stuckSignal: string | null = null;
  const memoryTouches: AccountJourneyTouch[] = [];

  for (const mem of input.memories ?? []) {
    const details = asObj(mem.details);
    const source = typeof details.source === 'string' ? details.source : '';
    if (source === 'web_tracker') {
      if (Array.isArray(details.paths)) {
        for (const p of details.paths) {
          if (typeof p === 'string' && p.trim()) viewedSet.add(p.trim());
        }
      }
      if (Array.isArray(details.skipped_paths)) {
        for (const p of details.skipped_paths) {
          if (typeof p === 'string' && p.trim()) skippedSet.add(p.trim());
        }
      }
      if (!stuckSignal && typeof details.stuck_signal === 'string' && details.stuck_signal.trim()) {
        stuckSignal = details.stuck_signal.trim();
      }
      memoryTouches.push({
        bucket: 'website_intent',
        bucket_label: getOriginBucketMeta('website_intent').label,
        event: 'archway_js_intent_burst',
        signal_score: typeof details.score === 'number' ? details.score : null,
        captured_at: typeof mem.created_at === 'string' ? mem.created_at : new Date().toISOString(),
        source_url: null,
      });
    }
  }
  for (const vp of viewedSet) skippedSet.delete(vp);

  // Merge capture_history from primary record + linked person
  const rawHistory: Array<Record<string, unknown>> = [
    ...(Array.isArray(recCf.capture_history) ? (recCf.capture_history as Array<Record<string, unknown>>) : []),
    ...(Array.isArray(personCf.capture_history) ? (personCf.capture_history as Array<Record<string, unknown>>) : []),
  ];

  const touchDedup = new Map<string, AccountJourneyTouch>();
  for (const h of rawHistory) {
    if (!h || typeof h !== 'object') continue;
    const bucket = normalizeOriginBucket(h.bucket);
    const capturedAt = typeof h.captured_at === 'string' ? h.captured_at : firstSeenAt ?? new Date().toISOString();
    const event = typeof h.event === 'string' && h.event.trim() ? h.event.trim() : 'signal_captured';
    const key = `${bucket}:${event}:${capturedAt.slice(0, 16)}`;
    if (!touchDedup.has(key)) {
      touchDedup.set(key, {
        bucket,
        bucket_label: getOriginBucketMeta(bucket).label,
        event,
        signal_score: typeof h.signal_score === 'number' ? h.signal_score : null,
        captured_at: capturedAt,
        source_url: typeof h.source_url === 'string' ? h.source_url : null,
      });
    }
  }
  for (const mt of memoryTouches) {
    const key = `${mt.bucket}:${mt.event}:${mt.captured_at.slice(0, 16)}`;
    if (!touchDedup.has(key)) touchDedup.set(key, mt);
  }

  const touches = Array.from(touchDedup.values())
    .sort((a, b) => a.captured_at.localeCompare(b.captured_at))
    .slice(-15);

  const distinctBuckets = new Set<string>(touches.map((t) => t.bucket));
  if (originBucket) distinctBuckets.add(originBucket);

  const captureEventCount = Math.max(
    touches.length,
    typeof recCf.capture_event_count === 'number' ? recCf.capture_event_count : 0,
    typeof personCf.capture_event_count === 'number' ? personCf.capture_event_count : 0,
  );

  const outcomeRaw = typeof recCf.deal_outcome === 'string' ? recCf.deal_outcome.toLowerCase() : '';
  const returnStroke =
    outcomeRaw === 'won' || outcomeRaw === 'lost'
      ? {
          deal_outcome: outcomeRaw as 'won' | 'lost',
          reason_for_loss: typeof recCf.reason_for_loss === 'string' ? recCf.reason_for_loss : null,
          win_reason: typeof recCf.win_reason === 'string' ? recCf.win_reason : null,
          competitor: typeof recCf.competitor === 'string' ? recCf.competitor : null,
          time_in_motion_days:
            typeof recCf.time_in_motion_days === 'number' ? recCf.time_in_motion_days : null,
          recorded_at: typeof recCf.outcome_recorded_at === 'string' ? recCf.outcome_recorded_at : null,
        }
      : null;

  return {
    object_slug: input.objectSlug,
    record_id: String(input.record.id ?? ''),
    origin_bucket: originBucket,
    origin_label: originLabel,
    origin_captured_at: originCapturedAt,
    first_seen_at: firstSeenAt,
    last_seen_at: lastSeenAt,
    motion_lane: motionLane,
    previous_motion_lane: previousMotionLane,
    promoted,
    gtm_score: gtmScore,
    fit_score: fitScore,
    intent_score: intentScore,
    capture_event_count: captureEventCount,
    distinct_bucket_count: distinctBuckets.size,
    heard_about_us: heardAboutUs,
    viewed_paths: Array.from(viewedSet).slice(0, 8),
    skipped_paths: Array.from(skippedSet).slice(0, 6),
    stuck_signal: stuckSignal,
    return_stroke: returnStroke,
    touches,
  };
}
