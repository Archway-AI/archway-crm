/**
 * Pure dynamic GTM Motion-Lane filtering and counting helpers for /directory (Wave R).
 * Zero external imports so Node direct-TS unit tests can import this file directly.
 */

export type DirectoryMotionLane = 'HIGH' | 'MID' | 'LOW';
export type DirectoryMotionLaneFilter = 'all' | 'HIGH' | 'MID' | 'LOW' | 'PROMOTED';

export interface MotionLaneCounts {
  all: number;
  HIGH: number;
  MID: number;
  LOW: number;
  PROMOTED: number;
}

export function resolveRecordMotionLane(record: Record<string, unknown>): DirectoryMotionLane {
  const cf =
    record.custom_fields && typeof record.custom_fields === 'object' && !Array.isArray(record.custom_fields)
      ? (record.custom_fields as Record<string, unknown>)
      : {};
  const explicit = typeof cf.gtm_motion_lane === 'string' ? cf.gtm_motion_lane.trim().toUpperCase() : '';
  if (explicit === 'HIGH' || explicit === 'MID' || explicit === 'LOW') {
    return explicit;
  }
  const tier = typeof cf.gtm_tier === 'string' ? cf.gtm_tier.trim().toLowerCase() : '';
  if (tier === 'tier_1') return 'HIGH';
  if (tier === 'tier_2') return 'MID';
  if (tier === 'tier_3') return 'LOW';

  const relScore = Number(record.relationship_score ?? NaN);
  if (Number.isFinite(relScore)) {
    if (relScore >= 80) return 'HIGH';
    if (relScore >= 55) return 'MID';
    return 'LOW';
  }
  const arrCents = Number(record.arr_cents ?? NaN);
  if (Number.isFinite(arrCents) && arrCents > 0) {
    if (arrCents >= 100_000_000) return 'HIGH';
    if (arrCents >= 50_000_000) return 'MID';
    return 'LOW';
  }
  return 'LOW';
}

export function isRecordPromoted(record: Record<string, unknown>): boolean {
  const cf =
    record.custom_fields && typeof record.custom_fields === 'object' && !Array.isArray(record.custom_fields)
      ? (record.custom_fields as Record<string, unknown>)
      : {};
  return cf.gtm_promoted === true;
}

export function resolveRecordOriginBucket(record: Record<string, unknown>): string | null {
  const cf =
    record.custom_fields && typeof record.custom_fields === 'object' && !Array.isArray(record.custom_fields)
      ? (record.custom_fields as Record<string, unknown>)
      : {};
  if (typeof cf.origin_bucket === 'string' && cf.origin_bucket.trim()) {
    return cf.origin_bucket.trim();
  }
  return null;
}

export function countMotionLaneBuckets(records: readonly Record<string, unknown>[]): MotionLaneCounts {
  const counts: MotionLaneCounts = {
    all: records.length,
    HIGH: 0,
    MID: 0,
    LOW: 0,
    PROMOTED: 0,
  };
  for (const r of records) {
    const lane = resolveRecordMotionLane(r);
    counts[lane] += 1;
    if (isRecordPromoted(r)) counts.PROMOTED += 1;
  }
  return counts;
}

export function filterRecordsByMotionLane(
  records: readonly Record<string, unknown>[],
  filter: DirectoryMotionLaneFilter,
): Array<Record<string, unknown>> {
  if (filter === 'all') return [...records];
  if (filter === 'PROMOTED') {
    return records.filter((r) => isRecordPromoted(r));
  }
  return records.filter((r) => resolveRecordMotionLane(r) === filter);
}
