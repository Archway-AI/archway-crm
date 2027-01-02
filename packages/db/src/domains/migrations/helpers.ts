import {
  toFiscalQuarter,
  type MigrationV2ChunkEntityType,
  type MigrationV2ItemEntityType,
  type MigrationV2OrphanedAssociation,
} from '@archwayai/crm-contracts';
import { CrmDomainError } from '../../repository.js';
import type { MigrationJobItemRecordInput, MigrationTxContext, PendingRecordLink } from './types.js';

function resolveOriginEntity(entityType: MigrationV2ItemEntityType): MigrationV2ChunkEntityType | null {
  if (
    entityType === 'company' ||
    entityType === 'person' ||
    entityType === 'deal' ||
    entityType === 'activity'
  ) {
    return entityType;
  }
  if (entityType === 'task') return 'activity';
  if (entityType === 'list_entry' || entityType === 'list') return 'list';
  return null;
}

export function normalizeMatchReason(matchKey: string | null | undefined): string | null {
  if (!matchKey) return null;
  const trimmed = matchKey.trim();
  if (!trimmed) return null;
  const colonIdx = trimmed.indexOf(':');
  const prefix = (colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed).trim().toLowerCase();
  if (!prefix) return null;
  if (prefix === 'ext' || prefix === 'external_id' || prefix === 'source_external_id' || prefix === 'record_id') {
    return 'external_id';
  }
  if (prefix === 'email' || prefix === 'primary_email' || prefix === 'email_identity') return 'email';
  if (prefix === 'domain' || prefix === 'domain_norm') return 'domain';
  if (prefix === 'name') return 'name';
  if (prefix === 'title') return 'title';
  if (prefix === 'fallback_signature') return 'fallback_signature';
  if (prefix === 'list_membership') return 'list_membership';
  return prefix;
}

export function pushPlanDisposition(
  txCtx: MigrationTxContext,
  input: {
    entityType: MigrationV2ItemEntityType;
    action: MigrationJobItemRecordInput['action'];
    chunkIndex?: number | null;
    sourceRowNumber: number | null;
    sourceExternalId: string | null;
    targetRecordId: string | null;
    targetUpdatedAt: string | null;
    reasonCode?: string | null;
    errorMessage?: string | null;
    matchReason?: string | null;
    changedFields?: string[];
    warnings?: string[];
    consentEffect?: string | null;
    identitySourceColumns?: Record<string, string>;
    sourceColumn?: string | null;
    originalBodyLength?: number | null;
    storedBodyLength?: number | null;
    contentPreserved?: boolean | null;
  },
): void {
  if (!txCtx.planDispositions) return;
  const originEntity = resolveOriginEntity(input.entityType);
  let chunkIndex = input.chunkIndex ?? null;
  let sourceRowNumber = input.sourceRowNumber ?? null;
  if (originEntity && txCtx.resolveRowOrigin && sourceRowNumber !== null) {
    const resolved = txCtx.resolveRowOrigin(originEntity, sourceRowNumber);
    if (chunkIndex === null) chunkIndex = resolved.chunkIndex;
    if (resolved.sourceRowNumber !== null) sourceRowNumber = resolved.sourceRowNumber;
  }
  txCtx.planDispositions.push({
    entity_type: input.entityType,
    chunk_index: chunkIndex,
    source_row_number: sourceRowNumber,
    source_external_id: input.sourceExternalId ?? null,
    action: input.action,
    target_record_id: input.targetRecordId ?? null,
    target_updated_at: input.targetUpdatedAt ?? null,
    reason_code: input.reasonCode ?? null,
    error_message: input.errorMessage ?? null,
    match_reason:
      input.matchReason !== undefined
        ? input.matchReason
        : input.action === 'created'
          ? 'new_record'
          : null,
    changed_fields: input.changedFields ? [...input.changedFields] : [],
    warnings: input.warnings ? [...input.warnings] : [],
    consent_effect: input.consentEffect ?? null,
    ...(input.identitySourceColumns && Object.keys(input.identitySourceColumns).length > 0
      ? { identity_source_columns: { ...input.identitySourceColumns } }
      : {}),
    ...(input.sourceColumn !== undefined ? { source_column: input.sourceColumn } : {}),
    ...(input.originalBodyLength !== undefined ? { original_body_length: input.originalBodyLength } : {}),
    ...(input.storedBodyLength !== undefined ? { stored_body_length: input.storedBodyLength } : {}),
    ...(input.contentPreserved !== undefined ? { content_preserved: input.contentPreserved } : {}),
  });
}

export function pushJobItem(
  txCtx: MigrationTxContext,
  item: MigrationJobItemRecordInput,
): MigrationJobItemRecordInput | null {
  const originEntity = resolveOriginEntity(item.entityType);
  let chunkIndex = item.chunkIndex ?? null;
  let sourceRowNumber = item.sourceRowNumber ?? null;
  if (originEntity && txCtx.resolveRowOrigin && sourceRowNumber !== null) {
    const resolved = txCtx.resolveRowOrigin(originEntity, sourceRowNumber);
    if (chunkIndex === null) chunkIndex = resolved.chunkIndex;
    if (resolved.sourceRowNumber !== null) sourceRowNumber = resolved.sourceRowNumber;
  }
  if (txCtx.dryRun && txCtx.planDispositions) {
    txCtx.planDispositions.push({
      entity_type: item.entityType,
      chunk_index: chunkIndex,
      source_row_number: sourceRowNumber,
      source_external_id: item.sourceExternalId ?? null,
      action: item.action,
      target_record_id: item.recordId ?? null,
      target_updated_at: item.targetUpdatedAt ?? null,
      reason_code: item.reasonCode ?? null,
      error_message: item.errorMessage ?? null,
      match_reason:
        item.matchReason !== undefined
          ? item.matchReason
          : item.action === 'created'
            ? 'new_record'
            : null,
      changed_fields: item.changedFields ? [...item.changedFields] : [],
      warnings: item.warnings ? [...item.warnings] : [],
      consent_effect: item.consentEffect ?? null,
      ...(item.identitySourceColumns && Object.keys(item.identitySourceColumns).length > 0
        ? { identity_source_columns: { ...item.identitySourceColumns } }
        : {}),
      ...(item.sourceColumn !== undefined ? { source_column: item.sourceColumn } : {}),
      ...(item.originalBodyLength !== undefined ? { original_body_length: item.originalBodyLength } : {}),
      ...(item.storedBodyLength !== undefined ? { stored_body_length: item.storedBodyLength } : {}),
      ...(item.contentPreserved !== undefined ? { content_preserved: item.contentPreserved } : {}),
    });
  }
  if (!txCtx.jobItems) return null;
  const recorded: MigrationJobItemRecordInput = {
    ...item,
    chunkIndex,
    sourceRowNumber,
    reasonCode: item.reasonCode ?? null,
    errorMessage: item.errorMessage ?? null,
  };
  txCtx.jobItems.push(recorded);
  return recorded;
}

export function truncateMigrationText(raw: string, maxLen: number): string {
  if (raw.length <= maxLen) return raw;
  if (maxLen <= 3) return raw.slice(0, maxLen);
  return `${raw.slice(0, maxLen - 3)}...`;
}

export function normalizeOrphanedAssociation(
  orphan: MigrationV2OrphanedAssociation,
): MigrationV2OrphanedAssociation {
  const rowNum =
    typeof orphan.source_row_number === 'number' &&
    Number.isInteger(orphan.source_row_number) &&
    orphan.source_row_number >= 1
      ? orphan.source_row_number
      : null;
  const sourceExternalId =
    typeof orphan.source_external_id === 'string'
      ? truncateMigrationText(orphan.source_external_id, 256)
      : (orphan.source_external_id ?? null);
  const targetRefRaw = typeof orphan.target_ref === 'string' ? orphan.target_ref.trim() : '';
  const targetRef = truncateMigrationText(targetRefRaw || '(missing ref)', 256);
  const reasonRaw = typeof orphan.reason === 'string' ? orphan.reason.trim() : '';
  const reason = truncateMigrationText(reasonRaw || 'Orphaned association', 500);
  return {
    ...orphan,
    source_row_number: rowNum,
    source_external_id: sourceExternalId,
    target_ref: targetRef,
    reason,
  };
}

export function pushOrphanedAssociation(
  txCtx: MigrationTxContext,
  orphan: MigrationV2OrphanedAssociation,
): void {
  if (!txCtx.orphanedAssociations) return;
  const originEntity = resolveOriginEntity(orphan.entity_type);
  let sourceRowNumber = orphan.source_row_number ?? null;
  if (originEntity && txCtx.resolveRowOrigin && sourceRowNumber !== null) {
    const resolved = txCtx.resolveRowOrigin(originEntity, sourceRowNumber);
    if (resolved.sourceRowNumber !== null) sourceRowNumber = resolved.sourceRowNumber;
  }
  txCtx.orphanedAssociations.push(
    normalizeOrphanedAssociation({
      ...orphan,
      source_row_number: sourceRowNumber,
    }),
  );
}

function stableJsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!stableJsonEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const aKeys = Object.keys(ao).filter((k) => ao[k] !== undefined);
    const bKeys = Object.keys(bo).filter((k) => bo[k] !== undefined);
    if (aKeys.length !== bKeys.length) return false;
    for (const k of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(bo, k)) return false;
      if (!stableJsonEqual(ao[k], bo[k])) return false;
    }
    return true;
  }
  return false;
}

/**
 * Returns the exact list of keys in `incomingRaw` whose values differ from `existingRaw`
 * (optionally ignoring specified internal metadata keys).
 */
export function listChangedJsonObjectKeys(
  existingRaw: Record<string, unknown> | null | undefined,
  incomingRaw: Record<string, unknown> | null | undefined,
  opts?: { ignoreKeys?: ReadonlySet<string> },
): string[] {
  if (!incomingRaw || typeof incomingRaw !== 'object' || Array.isArray(incomingRaw)) return [];
  const existing = existingRaw && typeof existingRaw === 'object' && !Array.isArray(existingRaw) ? existingRaw : {};
  const changed: string[] = [];
  for (const [k, v] of Object.entries(incomingRaw)) {
    if (v === undefined) continue;
    if (opts?.ignoreKeys?.has(k)) continue;
    if (k === 'external_refs' && v && typeof v === 'object' && !Array.isArray(v)) {
      const exRefs =
        existing.external_refs && typeof existing.external_refs === 'object' && !Array.isArray(existing.external_refs)
          ? (existing.external_refs as Record<string, unknown>)
          : {};
      if (jsonObjectMergeWouldChange(exRefs, v as Record<string, unknown>)) {
        changed.push(k);
      }
      continue;
    }
    if (!stableJsonEqual(existing[k], v)) {
      changed.push(k);
    }
  }
  return changed;
}

/**
 * Returns true if shallow-merging `incoming` (with nested `external_refs` merge)
 * into `existing` would modify at least one key/value.
 */
export function jsonObjectMergeWouldChange(
  existingRaw: Record<string, unknown> | null | undefined,
  incomingRaw: Record<string, unknown> | null | undefined,
): boolean {
  return listChangedJsonObjectKeys(existingRaw, incomingRaw).length > 0;
}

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
