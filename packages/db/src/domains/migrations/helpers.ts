import { toFiscalQuarter } from '@archwayai/crm-contracts';
import { CrmDomainError } from '../../repository.js';
import type { MigrationTxContext, PendingRecordLink } from './types.js';

export function recordWonRevenue(
  txCtx: MigrationTxContext,
  status: 'open' | 'won' | 'lost',
  effectiveDate: string | null,
  currency: string,
  amountCents: number,
): void {
  if (status !== 'won') return;
  const quarter = effectiveDate ? toFiscalQuarter(effectiveDate) : null;
  if (quarter) {
    txCtx.wonRevenueByQuarterRaw[quarter] ??= {};
    txCtx.wonRevenueByQuarterRaw[quarter]![currency] =
      (txCtx.wonRevenueByQuarterRaw[quarter]![currency] ?? 0) + amountCents;
  } else {
    txCtx.wonRevenueByQuarterRaw.unattributed ??= {};
    txCtx.wonRevenueByQuarterRaw.unattributed[currency] =
      (txCtx.wonRevenueByQuarterRaw.unattributed[currency] ?? 0) + amountCents;
    txCtx.unattributedWonCents += amountCents;
  }
}

export function recordStageDistribution(
  txCtx: MigrationTxContext,
  entry: {
    sourceStage?: string;
    pipelineSlug: string;
    stageSlug: string | null;
    status: 'open' | 'won' | 'lost' | 'unmapped';
    requiresMapping?: boolean;
    currency: string;
    amountCents: number;
  },
): void {
  const src = entry.sourceStage?.trim() || '(omitted)';
  const requiresMapping = Boolean(entry.requiresMapping || entry.stageSlug === null);
  const key = `${src}::${entry.pipelineSlug}::${entry.stageSlug ?? '__unmapped__'}::${entry.status}`;
  let bucket = txCtx.stageDistributionMap.get(key);
  if (!bucket) {
    bucket = {
      source_stage: src,
      destination_pipeline: entry.pipelineSlug,
      destination_stage: entry.stageSlug,
      destination_status: entry.status,
      status: entry.status,
      requires_mapping: requiresMapping,
      deal_count: 0,
      amount_by_currency: {},
    };
    txCtx.stageDistributionMap.set(key, bucket);
  }
  bucket.deal_count += 1;
  bucket.amount_by_currency[entry.currency] =
    (bucket.amount_by_currency[entry.currency] ?? 0) + entry.amountCents;
}

export function assertNetNewQuota(txCtx: MigrationTxContext, pendingNewInserts: number): void {
  if (txCtx.dryRun || !txCtx.quotaPolicy || pendingNewInserts <= 0) return;
  const current = txCtx.initialActiveRecords + txCtx.netInsertedRecords;
  if (current + pendingNewInserts > txCtx.quotaPolicy.max_records) {
    throw new CrmDomainError(
      429,
      'QUOTA_EXCEEDED',
      `Organization record quota exceeded (${current + pendingNewInserts}/${txCtx.quotaPolicy.max_records})`,
      { current, incoming: pendingNewInserts, limit: txCtx.quotaPolicy.max_records },
    );
  }
}

export function queueSecondaryLink(txCtx: MigrationTxContext, link: PendingRecordLink): void {
  const key = `${link.relationSlug}:${link.sourceRecordId}:${link.targetRecordId}`;
  if (!txCtx.pendingRecordLinks.has(key)) {
    txCtx.pendingRecordLinks.set(key, link);
  }
}

export function asStringList(val: unknown): string[] {
  return Array.isArray(val)
    ? val
        .map((v) => (typeof v === 'string' ? v.trim() : ''))
        .filter(Boolean)
    : [];
}

export function mergeObj(a: unknown, b: unknown): Record<string, unknown> {
  return {
    ...(a && typeof a === 'object' && !Array.isArray(a) ? (a as Record<string, unknown>) : {}),
    ...(b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {}),
  };
}

export function withExternalRefsInCustomFields(
  customFieldsRaw: unknown,
  externalRefsRaw: unknown,
): Record<string, unknown> {
  const cf = mergeObj(customFieldsRaw, undefined);
  const refs = mergeObj(externalRefsRaw, undefined);
  if (Object.keys(refs).length > 0) {
    cf.external_refs = mergeObj(cf.external_refs, refs);
  }
  return cf;
}

export function mergePresentFields(a: unknown, b: unknown): Set<string> {
  const out = new Set<string>();
  if (Array.isArray(a)) for (const k of a) if (typeof k === 'string') out.add(k);
  if (Array.isArray(b)) for (const k of b) if (typeof k === 'string') out.add(k);
  return out;
}

export function mergeUniqueIds(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])];
}

export function collectExternalIds(
  extRefKey: string,
  refs: Record<string, unknown> | null | undefined,
  primaryExtId: string | null,
): string[] {
  const ids: string[] = [];
  if (primaryExtId) ids.push(primaryExtId);
  if (refs && typeof refs === 'object' && !Array.isArray(refs)) {
    for (const [k, v] of Object.entries(refs)) {
      if (k === extRefKey) continue;
      if (typeof v === 'string' && v.trim()) ids.push(`${k}:${v.trim()}`);
      else if (typeof v === 'number' && Number.isFinite(v)) ids.push(`${k}:${String(v)}`);
    }
  }
  return ids;
}

export function hasAnyExternalId(
  extRefKey: string,
  refs: Record<string, unknown> | null | undefined,
  primaryExtId: string | null,
): boolean {
  return collectExternalIds(extRefKey, refs, primaryExtId).length > 0;
}
