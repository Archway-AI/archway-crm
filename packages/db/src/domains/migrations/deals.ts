import {
  deriveImportedDealProbabilityBps,
  isImportedDealStageMatched,
  isValidIsoCurrency,
  normalizeDomain,
  normalizeEmail,
  parseCanonicalMoney,
  resolveImportedDealStage,
} from '@archwayai/crm-contracts';
import { deriveCanonicalForecastCategory, type DealForecastCategory } from '../../deal-stage.js';
import {
  asStringList,
  assertNetNewQuota,
  collectExternalIds,
  hasAnyExternalId,
  listChangedJsonObjectKeys,
  mergeObj,
  mergePresentFields,
  mergeUniqueIds,
  normalizeMatchReason,
  pushJobItem,
  pushOrphanedAssociation,
  pushPlanDisposition,
  queueSecondaryLink,
  recordStageDistribution,
  recordWonRevenue,
  withExternalRefsInCustomFields,
} from './helpers.js';
import type {
  CrossChunkCompatibleDealGuard,
  DeferredMoneyError,
  ExistingDealRow,
  MigrationConflict,
  MigrationTxContext,
  PreparedDeal,
} from './types.js';

export type ReconciledKeyedDealGroup =
  | { kind: 'conflict'; conflict: MigrationConflict; warning: string }
  | {
      kind: 'merged';
      merged: PreparedDeal;
      foldedRows: PreparedDeal[];
      compatibleGuard: Omit<CrossChunkCompatibleDealGuard, 'ownerChunkIndex'>;
    };

/**
 * Pure, order-independent conflict & complementary-merge evaluator for a group of keyed
 * deal rows sharing the same external ID. Shared identically by `migrateDealsTx` AND
 * job-wide cross-chunk pre-commit guards so single-chunk commits can never diverge from
 * the reviewed full migration plan.
 */
export function evaluateKeyedDealGroup(
  extId: string,
  group: readonly PreparedDeal[],
  opts: {
    source: string;
    numberFormat?: 'auto' | 'us' | 'eu';
    resolveGlobalRowNumber?: (rowNum: number) => number;
  },
): ReconciledKeyedDealGroup {
  const canonicalDealStageKey = (d: PreparedDeal): string =>
    `${d.stage_slug ?? ''}::${d.status ?? ''}::${d.stage_warning_deferred ? (d.source_stage?.trim().toLowerCase() ?? '') : ''}`;

  const canonicalAmountKeyUnderCurrency = (d: PreparedDeal, agreedCurrency: string | undefined): string => {
    if (d.raw_amount_text !== null) {
      const parsed = parseCanonicalMoney({
        rawAmount: d.raw_amount_text,
        rawCurrency: agreedCurrency,
        numberFormat: opts.numberFormat,
        alreadyMinorUnits: d.amount_is_minor_units,
      });
      if (parsed.ok && parsed.minorUnits !== undefined) {
        return `minor:${parsed.minorUnits}`;
      }
      return `raw:${d.raw_amount_text.trim()}:${d.amount_is_minor_units ? 'minor' : 'major'}`;
    }
    return `minor:${d.amount_cents ?? 'null'}`;
  };

  const conflictingFields = new Set<string>();
  const currencyRows = group.filter((r) => r.has_currency && r.currency);
  const explicitCurrencies = new Set(currencyRows.map((r) => r.currency!));
  const agreedCurrency = explicitCurrencies.size === 1 ? [...explicitCurrencies][0] : undefined;
  const amountRows = group.filter((r) => r.has_amount);
  const distinctAmountKeys = new Set(
    amountRows.map((r) => canonicalAmountKeyUnderCurrency(r, agreedCurrency)),
  );
  if (explicitCurrencies.size > 1 || distinctAmountKeys.size > 1) {
    conflictingFields.add('commercial_value');
  }

  const distinctPipelines = new Set(
    group.filter((r) => r.has_pipeline && r.pipeline_slug).map((r) => r.pipeline_slug!),
  );
  const distinctStages = new Set(group.filter((r) => r.has_stage).map(canonicalDealStageKey));
  const distinctCloseDates = new Set(
    group.filter((r) => r.has_close_date && r.close_date).map((r) => r.close_date!),
  );
  const distinctProbs = new Set(
    group.filter((r) => r.has_probability && r.probability_bps !== null).map((r) => r.probability_bps!),
  );
  if (
    distinctPipelines.size > 1 ||
    distinctStages.size > 1 ||
    distinctCloseDates.size > 1 ||
    distinctProbs.size > 1
  ) {
    conflictingFields.add('lifecycle_state');
  }

  const distinctTitles = [
    ...new Set(
      group
        .map((r) => r.title.trim())
        .filter((t) => Boolean(t) && t !== 'Untitled Deal'),
    ),
  ].sort();
  if (distinctTitles.length > 1) {
    conflictingFields.add('title');
  }

  if (conflictingFields.size > 0) {
    const sortedConflictingFields = [...conflictingFields].sort();
    const sourceRowIndices = group.map((r) => r.source_row_index).sort((a, b) => a - b);
    const mapRowNum = (n: number) => (opts.resolveGlobalRowNumber ? opts.resolveGlobalRowNumber(n) : n);
    const sourceRowNumbers = group
      .map((r) => mapRowNum(r.source_row_number ?? r.source_row_index + 1))
      .sort((a, b) => a - b);
    const competingValues = group
      .map((r) => ({
        title: r.title,
        amount_cents: r.has_amount ? r.amount_cents : null,
        raw_amount: r.raw_amount_text,
        currency: r.has_currency ? r.currency : null,
        pipeline_slug: r.has_pipeline ? r.pipeline_slug : null,
        stage_slug: r.has_stage ? r.stage_slug : null,
        status: r.has_stage ? r.status : null,
        source_stage: r.source_stage ?? null,
        close_date: r.has_close_date ? r.close_date : null,
        probability_bps: r.has_probability ? r.probability_bps : null,
      }))
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const incomingTitle = distinctTitles.length > 0 ? distinctTitles.join(' | ') : group[0]!.title;
    const proposedResolution = `Resolve conflicting duplicate rows for deal Record ID "${extId}" so commercial value (amount, currency) and lifecycle state (pipeline, stage, status, close_date) agree before re-importing.`;
    const msg = `${opts.source}: quarantined duplicate deal Record ID "${extId}" due to contradictory ${sortedConflictingFields.join(', ')} across ${group.length} rows (DUPLICATE_DEAL_CONFLICT)`;
    return {
      kind: 'conflict',
      warning: msg,
      conflict: {
        object: 'deal',
        reason: 'duplicate_deal_conflict',
        code: 'DUPLICATE_DEAL_CONFLICT',
        incoming_title: incomingTitle,
        incoming_external_id: extId,
        source_row_numbers: sourceRowNumbers,
        source_row_indices: sourceRowIndices,
        competing_values: competingValues,
        conflicting_fields: sortedConflictingFields,
        proposed_resolution: proposedResolution,
        message: msg,
        matched_ids: [],
        existing_external_ids: [extId],
        action: 'skipped',
      },
    };
  }

  const orderedGroup = [...group].sort((a, b) => a.source_row_index - b.source_row_index);
  const amountSource =
    amountRows.find((r) => r.raw_amount_text !== null && r.amount_deferred_error === null) ??
    amountRows.find((r) => r.raw_amount_text !== null) ??
    amountRows[0];
  const currencySource = currencyRows[0];
  const pipelineSource = group.find((r) => r.has_pipeline && r.pipeline_slug);
  const stageSource = group.find((r) => r.has_stage);
  const closeDateSource = group.find((r) => r.has_close_date && r.close_date);
  const probSource = group.find((r) => r.has_probability && r.probability_bps !== null);
  const allCompanyIds = [
    ...new Set(
      group.flatMap((r) => [
        ...(r.company_id ? [r.company_id] : []),
        ...r.secondaryCompanyIds,
      ]),
    ),
  ].sort();
  const allDryCompanyKeys = [
    ...new Set(group.map((r) => r.dry_company_key).filter((v): v is string => Boolean(v))),
  ].sort();
  const allPersonIds = [
    ...new Set(
      group.flatMap((r) => [
        ...(r.person_id ? [r.person_id] : []),
        ...r.secondaryPersonIds,
      ]),
    ),
  ].sort();
  const mergedCustomFields: Record<string, unknown> = {};
  const mergedExternalRefs: Record<string, unknown> = {};
  const sortedForCustomFields = [...group].sort((a, b) =>
    JSON.stringify(a.custom_fields).localeCompare(JSON.stringify(b.custom_fields)),
  );
  for (const r of sortedForCustomFields) {
    for (const [k, v] of Object.entries(r.custom_fields)) {
      if (k === 'external_refs' && v && typeof v === 'object' && !Array.isArray(v)) {
        Object.assign(mergedExternalRefs, v as Record<string, unknown>);
      } else if (v !== undefined && !(k in mergedCustomFields)) {
        mergedCustomFields[k] = v;
      }
    }
  }
  if (Object.keys(mergedExternalRefs).length > 0) {
    mergedCustomFields.external_refs = mergedExternalRefs;
  }

  const merged: PreparedDeal = {
    source_row_index: Math.min(...group.map((r) => r.source_row_index)),
    source_row_number: orderedGroup.find((r) => r.source_row_number != null)?.source_row_number ?? null,
    title: distinctTitles[0] ?? group[0]!.title,
    pipeline_slug: pipelineSource?.pipeline_slug ?? group.find((r) => r.pipeline_slug)?.pipeline_slug ?? null,
    stage_slug: stageSource?.stage_slug ?? null,
    status: stageSource?.status ?? null,
    source_stage: stageSource?.source_stage,
    stage_warning_deferred: stageSource?.stage_warning_deferred ?? false,
    amount_cents: amountSource ? amountSource.amount_cents : null,
    currency: currencySource ? currencySource.currency : null,
    currency_explicit: Boolean(currencySource?.currency_explicit),
    raw_amount_text: amountSource ? amountSource.raw_amount_text : null,
    amount_is_minor_units: Boolean(amountSource?.amount_is_minor_units),
    amount_deferred_error: amountSource ? amountSource.amount_deferred_error : null,
    probability_bps: probSource?.probability_bps ?? null,
    close_date: closeDateSource?.close_date ?? null,
    company_id: allCompanyIds[0] ?? null,
    dry_company_key: allCompanyIds.length > 0 ? null : (allDryCompanyKeys[0] ?? null),
    secondaryCompanyIds: allCompanyIds.slice(1),
    person_id: allPersonIds[0] ?? null,
    secondaryPersonIds: allPersonIds.slice(1),
    owner_id: group.find((r) => r.owner_id)?.owner_id ?? null,
    ext_id: extId,
    has_pipeline: Boolean(pipelineSource),
    has_stage: Boolean(stageSource),
    has_amount: Boolean(amountSource),
    has_currency: Boolean(currencySource),
    has_probability: Boolean(probSource),
    has_close_date: Boolean(closeDateSource),
    custom_fields: mergedCustomFields,
  };

  return {
    kind: 'merged',
    merged,
    foldedRows: orderedGroup.slice(1),
    compatibleGuard: {
      title: merged.title,
      pipeline_slug: merged.pipeline_slug,
      stage_slug: merged.stage_slug,
      status: merged.status,
      source_stage: merged.source_stage ?? null,
      stage_warning_deferred: merged.stage_warning_deferred,
      amount_cents: merged.amount_cents,
      currency: merged.currency,
      currency_explicit: merged.currency_explicit,
      raw_amount_text: merged.raw_amount_text,
      amount_is_minor_units: merged.amount_is_minor_units,
      probability_bps: merged.probability_bps,
      close_date: merged.close_date,
      owner_id: merged.owner_id ?? null,
      has_pipeline: merged.has_pipeline,
      has_stage: merged.has_stage,
      has_amount: merged.has_amount,
      has_currency: merged.has_currency,
      has_probability: merged.has_probability,
      has_close_date: merged.has_close_date,
      custom_fields: merged.custom_fields,
    },
  };
}

function mergeDeal(prev: PreparedDeal, next: PreparedDeal): PreparedDeal {
  return {
    source_row_index: prev.source_row_index,
    source_row_number: prev.source_row_number ?? next.source_row_number ?? null,
    title: next.title || prev.title,
    pipeline_slug: next.has_pipeline
      ? next.pipeline_slug
      : prev.has_pipeline
        ? prev.pipeline_slug
        : (next.pipeline_slug ?? prev.pipeline_slug),
    stage_slug: next.has_stage ? next.stage_slug : prev.stage_slug,
    status: next.has_stage ? next.status : prev.status,
    source_stage: next.has_stage ? next.source_stage : prev.source_stage,
    stage_warning_deferred: next.has_stage ? next.stage_warning_deferred : prev.stage_warning_deferred,
    amount_cents: next.has_amount ? next.amount_cents : prev.amount_cents,
    currency: next.has_currency ? next.currency : prev.currency,
    currency_explicit: prev.currency_explicit || next.currency_explicit,
    raw_amount_text: next.has_amount ? next.raw_amount_text : prev.raw_amount_text,
    amount_is_minor_units: next.has_amount ? next.amount_is_minor_units : prev.amount_is_minor_units,
    amount_deferred_error: next.has_amount ? next.amount_deferred_error : prev.amount_deferred_error,
    probability_bps: next.has_probability ? next.probability_bps : prev.probability_bps,
    close_date: next.has_close_date ? next.close_date : prev.close_date,
    company_id: next.company_id ?? prev.company_id,
    dry_company_key: next.dry_company_key ?? prev.dry_company_key,
    secondaryCompanyIds: mergeUniqueIds(prev.secondaryCompanyIds, next.secondaryCompanyIds),
    person_id: next.person_id ?? prev.person_id,
    secondaryPersonIds: mergeUniqueIds(prev.secondaryPersonIds, next.secondaryPersonIds),
    owner_id: next.owner_id ?? prev.owner_id ?? null,
    ext_id: next.ext_id ?? prev.ext_id,
    has_pipeline: prev.has_pipeline || next.has_pipeline,
    has_stage: prev.has_stage || next.has_stage,
    has_amount: prev.has_amount || next.has_amount,
    has_currency: prev.has_currency || next.has_currency,
    has_probability: prev.has_probability || next.has_probability,
    has_close_date: prev.has_close_date || next.has_close_date,
    custom_fields: {
      ...mergeObj(prev.custom_fields, next.custom_fields),
      ...(prev.custom_fields.external_refs || next.custom_fields.external_refs
        ? { external_refs: mergeObj(prev.custom_fields.external_refs, next.custom_fields.external_refs) }
        : {}),
    },
  };
}

function computeDealChangedFields(
  existing: ExistingDealRow,
  candidate: {
    deal: PreparedDeal;
    nextPipelineSlug: string | null;
    nextStageSlug: string | null;
    nextStatus: 'open' | 'won' | 'lost' | null;
    nextForecastCategory: DealForecastCategory | null;
    nextAmountCents: number | null;
    nextCurrency: string | null;
    nextProbabilityBps: number | null;
    nextCloseDate: string | null;
  },
): string[] {
  const { deal } = candidate;
  const changed: string[] = [];
  if (deal.title && deal.title !== existing.title) changed.push('title');
  if (candidate.nextPipelineSlug !== null && candidate.nextPipelineSlug !== existing.pipeline_slug) {
    changed.push('pipeline_slug');
  }
  if (candidate.nextStageSlug !== null && candidate.nextStageSlug !== existing.stage_slug) {
    changed.push('stage_slug');
  }
  if (candidate.nextStatus !== null && candidate.nextStatus !== existing.status) changed.push('status');
  if (candidate.nextForecastCategory !== null && candidate.nextForecastCategory !== existing.forecast_category) {
    changed.push('forecast_category');
  }
  if (candidate.nextAmountCents !== null && candidate.nextAmountCents !== Number(existing.amount_cents)) {
    changed.push('amount_cents');
  }
  if (candidate.nextCurrency !== null && candidate.nextCurrency !== existing.currency) changed.push('currency');
  if (candidate.nextProbabilityBps !== null && candidate.nextProbabilityBps !== Number(existing.probability_bps)) {
    changed.push('probability_bps');
  }
  const existingClose = existing.close_date ? existing.close_date.slice(0, 10) : null;
  if (candidate.nextCloseDate !== null && candidate.nextCloseDate !== existingClose) changed.push('close_date');
  if (deal.company_id !== null && deal.company_id !== existing.company_id) changed.push('company_id');
  if (deal.person_id !== null && deal.person_id !== existing.primary_person_id) changed.push('primary_person_id');
  if (deal.owner_id !== null && deal.owner_id !== undefined && deal.owner_id !== (existing.owner_id ?? null)) {
    changed.push('owner_id');
  }
  const effStatus = candidate.nextStatus ?? existing.status;
  if (effStatus === 'won' && !existing.won_at && (candidate.nextCloseDate ?? existingClose)) {
    changed.push('won_at');
  }
  for (const key of listChangedJsonObjectKeys(existing.custom_fields, deal.custom_fields)) {
    changed.push(`custom_fields.${key}`);
  }
  if (deal.secondaryCompanyIds.some((cid) => cid !== (deal.company_id ?? existing.company_id))) {
    changed.push('secondary_company_links');
  }
  if (deal.secondaryPersonIds.some((pid) => pid !== (deal.person_id ?? existing.primary_person_id))) {
    changed.push('secondary_person_links');
  }
  return changed;
}

export async function migrateDealsTx(txCtx: MigrationTxContext): Promise<{
  dealsCreated: number;
  dealsUpdated: number;
  dealsUnchanged: number;
  dealsSkipped: number;
}> {
  const {
    client,
    ctx,
    migCtx,
    input,
    dryRun,
    confirmAmbiguous,
    importBatchId,
    extRefKey,
    resolvedPipelineSlug,
    stagesByPipeline,
    bundle,
    warnings,
    conflicts,
    totalDealAmountByCurrency,
    companyIdByDomain,
    companyIdByName,
    companyIdByExtId,
    dryCompanyKeyByDomain,
    dryCompanyKeyByName,
    dryCompanyKeyByExtId,
    personIdByEmail,
    personIdByExtId,
    dryPersonKeyByExtId,
    auditObjSlugs,
    auditRecIds,
    auditActions,
    auditChanges,
  } = txCtx;
  const dedupeStrategy = txCtx.dedupeStrategy ?? input.dedupeStrategy ?? 'update';

  let dealsCreated = 0;
  let dealsUpdated = 0;
  let dealsUnchanged = 0;
  let dealsSkipped = 0;

  if (bundle.deals.length === 0) {
    return { dealsCreated, dealsUpdated, dealsUnchanged, dealsSkipped };
  }

  const defaultPipeline = resolvedPipelineSlug ?? 'sales';

  const resolveStageAndProb = (
    pipelineSlug: string,
    stageSlug: string,
    status: 'open' | 'won' | 'lost',
    sourceStage?: string,
  ): { stageSlug: string; status: 'open' | 'won' | 'lost'; probabilityBps: number } => {
    const pStages = stagesByPipeline.get(pipelineSlug) ?? [];
    const resolved = resolveImportedDealStage(
      { stageSlug, status, rawStage: sourceStage, pipelineSlug, stageMap: input.stageMap },
      pStages,
    );
    const stageMeta = pStages.find((s) => s.slug === resolved.stageSlug);
    return {
      stageSlug: resolved.stageSlug,
      status: resolved.status,
      probabilityBps: deriveImportedDealProbabilityBps(resolved.status, stageMeta?.probability_bps),
    };
  };

  const dedupedDeals = new Map<string, PreparedDeal>();
  const keyedDealGroups = new Map<string, PreparedDeal[]>();
  const unkeyedBatchTitleGroups = new Map<string, { title: string; count: number }>();
  for (let rowIdx = 0; rowIdx < bundle.deals.length; rowIdx++) {
    const d = bundle.deals[rowIdx]!;
    const title = String(d.title ?? 'Untitled Deal').trim() || 'Untitled Deal';
    const assocCompanyIds = asStringList(d.associated_company_ids);
    const assocContactIds = asStringList(d.associated_contact_ids);
    const resolvedAssocCompanyIds: string[] = [];
    const unresolvedAssocCompanyIds: string[] = [];
    let assocDryCompanyKey: string | undefined;
    for (const cid of assocCompanyIds) {
      const foundId = companyIdByExtId.get(cid);
      if (foundId) {
        if (!resolvedAssocCompanyIds.includes(foundId)) resolvedAssocCompanyIds.push(foundId);
        continue;
      }
      const dryKey = dryCompanyKeyByExtId.get(cid);
      if (dryKey) {
        if (!assocDryCompanyKey) assocDryCompanyKey = dryKey;
        continue;
      }
      unresolvedAssocCompanyIds.push(cid);
    }
    const assocCompanyId = resolvedAssocCompanyIds[0];
    const secondaryCompanyIds = resolvedAssocCompanyIds.slice(1);
    if (unresolvedAssocCompanyIds.length > 0) {
      warnings.push(
        `${input.source}: unresolved associated company ID(s) "${unresolvedAssocCompanyIds.join(', ')}" for deal "${title}" (additional_associations_unlinked=${unresolvedAssocCompanyIds.length})`,
      );
      const dealExtForOrphan = mergeObj(d.external_refs, undefined)[extRefKey];
      for (const unresolvedCid of unresolvedAssocCompanyIds) {
        pushOrphanedAssociation(txCtx, {
          entity_type: 'deal',
          source_row_number: typeof d.source_row_number === 'number' ? d.source_row_number : rowIdx + 1,
          source_external_id: typeof dealExtForOrphan === 'string' ? dealExtForOrphan : null,
          target_entity_type: 'company',
          target_ref: unresolvedCid,
          reason: `Unresolved associated company ID "${unresolvedCid}" on deal "${title}"`,
        });
      }
    }

    const resolvedAssocPersonIds: string[] = [];
    const unresolvedAssocPersonIds: string[] = [];
    for (const pid of assocContactIds) {
      const foundId = personIdByExtId.get(pid);
      if (foundId) {
        if (!resolvedAssocPersonIds.includes(foundId)) resolvedAssocPersonIds.push(foundId);
        continue;
      }
      if (dryPersonKeyByExtId.has(pid)) {
        continue;
      }
      unresolvedAssocPersonIds.push(pid);
    }
    const assocPersonId = resolvedAssocPersonIds[0];
    const secondaryPersonIds = resolvedAssocPersonIds.slice(1);
    if (unresolvedAssocPersonIds.length > 0) {
      warnings.push(
        `${input.source}: unresolved associated contact ID(s) "${unresolvedAssocPersonIds.join(', ')}" for deal "${title}" (additional_associations_unlinked=${unresolvedAssocPersonIds.length})`,
      );
      const dealExtForOrphan = mergeObj(d.external_refs, undefined)[extRefKey];
      for (const unresolvedPid of unresolvedAssocPersonIds) {
        pushOrphanedAssociation(txCtx, {
          entity_type: 'deal',
          source_row_number: typeof d.source_row_number === 'number' ? d.source_row_number : rowIdx + 1,
          source_external_id: typeof dealExtForOrphan === 'string' ? dealExtForOrphan : null,
          target_entity_type: 'person',
          target_ref: unresolvedPid,
          reason: `Unresolved associated contact ID "${unresolvedPid}" on deal "${title}"`,
        });
      }
    }

    const compDom = normalizeDomain(d.company_domain);
    const lowerCompName = typeof d.company_name === 'string' ? d.company_name.trim().toLowerCase() : '';
    const companyId =
      assocCompanyId ??
      (compDom ? companyIdByDomain.get(compDom) : undefined) ??
      (lowerCompName ? companyIdByName.get(lowerCompName) : undefined) ??
      null;
    const dryCompanyKey = companyId
      ? null
      : assocDryCompanyKey ??
        (compDom ? dryCompanyKeyByDomain.get(compDom) : undefined) ??
        (lowerCompName ? dryCompanyKeyByName.get(lowerCompName) : undefined) ??
        null;
    const contactEmail = normalizeEmail(d.contact_email);
    const personId =
      assocPersonId ??
      (contactEmail ? (personIdByEmail.get(contactEmail) ?? null) : null);
    const refs = mergeObj(d.external_refs, undefined);
    const extId = typeof refs[extRefKey] === 'string' && refs[extRefKey].trim() ? refs[extRefKey].trim() : null;
    const customFields = withExternalRefsInCustomFields(d.custom_fields, d.external_refs);
    if (typeof d.deal_type === 'string' && d.deal_type.trim()) {
      customFields.deal_type = d.deal_type.trim();
    }
    if (typeof d.description === 'string' && d.description.trim()) {
      customFields.description = d.description.trim();
    }
    if (typeof d.source_owner_id === 'string' && d.source_owner_id.trim()) {
      customFields.source_owner_id = d.source_owner_id.trim();
    }
    const present = mergePresentFields(d.present_fields, undefined);

    const rawCurrencyStr = typeof d.currency === 'string' ? d.currency.trim().toUpperCase() : '';
    if (rawCurrencyStr && !isValidIsoCurrency(rawCurrencyStr)) {
      conflicts.push({
        object: 'deal',
        reason: 'invalid_currency',
        incoming_title: title,
        incoming_external_id: extId,
        incoming_currency: rawCurrencyStr,
        source_row_number: typeof d.source_row_number === 'number' ? d.source_row_number : rowIdx + 1,
        company_id: companyId,
        matched_ids: [],
        existing_external_ids: [],
        action: 'skipped',
      });
      warnings.push(
        `${input.source}: quarantined deal "${title}" with invalid currency "${rawCurrencyStr}" (skipped; not coerced to USD)`,
      );
      continue;
    }

    const amountDeferred =
      d.amount_deferred_error && typeof d.amount_deferred_error === 'object'
        ? (d.amount_deferred_error as DeferredMoneyError)
        : null;
    const hasPipeline = present.has('pipeline_slug');
    const hasStage = present.has('stage_slug') || (d.stage_slug !== undefined && d.stage_slug !== null);
    const hasAmount =
      present.has('amount_cents') ||
      (d.amount_cents !== undefined && d.amount_cents !== null) ||
      amountDeferred !== null;
    const hasCurrency = present.has('currency') || (rawCurrencyStr !== '' && isValidIsoCurrency(rawCurrencyStr));
    const hasProbability = present.has('probability_bps') || (d.probability_bps !== undefined && d.probability_bps !== null);
    const hasCloseDate = present.has('close_date') || Boolean(d.close_date);

    const rawStatus = d.status === 'won' || d.status === 'lost' ? d.status : (d.status === 'open' ? 'open' : null);
    const prepared: PreparedDeal = {
      source_row_index: rowIdx,
      source_row_number: typeof d.source_row_number === 'number' ? d.source_row_number : rowIdx + 1,
      title,
      pipeline_slug: typeof d.pipeline_slug === 'string' && d.pipeline_slug.trim() ? d.pipeline_slug.trim() : null,
      stage_slug: hasStage && typeof d.stage_slug === 'string' ? d.stage_slug : null,
      status: hasStage ? (rawStatus ?? 'open') : null,
      source_stage: typeof d.source_stage === 'string' ? d.source_stage : undefined,
      stage_warning_deferred: Boolean(d.stage_warning_deferred),
      amount_cents: d.amount_cents !== undefined && d.amount_cents !== null ? Number(d.amount_cents) : null,
      currency: hasCurrency && typeof d.currency === 'string' ? d.currency.trim().toUpperCase() : null,
      currency_explicit: typeof d.currency_explicit === 'boolean' ? d.currency_explicit : hasCurrency,
      raw_amount_text: typeof d.raw_amount_text === 'string' ? d.raw_amount_text : null,
      amount_is_minor_units: Boolean(d.amount_is_minor_units),
      amount_deferred_error: amountDeferred,
      probability_bps: hasProbability ? Number(d.probability_bps) : null,
      close_date: hasCloseDate && d.close_date ? String(d.close_date) : null,
      company_id: companyId,
      dry_company_key: dryCompanyKey,
      secondaryCompanyIds,
      person_id: personId,
      secondaryPersonIds,
      owner_id: typeof d.owner_id === 'string' && d.owner_id.trim() ? d.owner_id.trim() : null,
      ext_id: extId,
      has_pipeline: hasPipeline,
      has_stage: hasStage,
      has_amount: hasAmount,
      has_currency: hasCurrency,
      has_probability: hasProbability,
      has_close_date: hasCloseDate,
      custom_fields: customFields,
    };

    // Authoritative external IDs group by ext_id for order-independent conflict verification;
    // unkeyed deal rows each keep a unique source-row key so duplicate deal titles never silently collapse.
    if (extId) {
      const list = keyedDealGroups.get(extId) ?? [];
      list.push(prepared);
      keyedDealGroups.set(extId, list);
    } else {
      dedupedDeals.set(`row:${rowIdx}`, prepared);
      const titleGroupKey = `${companyId ?? dryCompanyKey ?? ''}::${title.toLowerCase()}`;
      const existingGroup = unkeyedBatchTitleGroups.get(titleGroupKey);
      if (existingGroup) {
        existingGroup.count += 1;
      } else {
        unkeyedBatchTitleGroups.set(titleGroupKey, { title, count: 1 });
      }
    }
  }

  // Order-independent reconciliation for duplicate keyed vendor deal rows (both within this
  // batch AND across chunks via `txCtx.jobWideGuards` when executing partial `chunk_limit` commits).
  const jobWideGuards = txCtx.jobWideGuards ?? null;
  for (const [extId, group] of keyedDealGroups.entries()) {
    const quarantinedGuard = jobWideGuards?.quarantinedDealExtIds[extId];
    if (quarantinedGuard) {
      for (const r of group) {
        pushJobItem(txCtx, {
          entityType: 'deal',
          action: 'rejected',
          recordId: null,
          sourceRowNumber: r.source_row_number ?? r.source_row_index + 1,
          sourceExternalId: extId,
          reasonCode: quarantinedGuard.code ?? quarantinedGuard.reason,
          errorMessage: quarantinedGuard.message ?? quarantinedGuard.reason,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
        });
      }
      const clone: MigrationConflict = { ...quarantinedGuard };
      txCtx.preRecordedConflictJobItems?.add(clone);
      conflicts.push(clone);
      if (clone.message) warnings.push(clone.message);
      continue;
    }

    const compatGuard = jobWideGuards?.crossChunkCompatibleDeals[extId];
    if (compatGuard) {
      const groupChunks = group.map((r) =>
        txCtx.resolveRowOrigin
          ? txCtx.resolveRowOrigin('deal', r.source_row_number ?? r.source_row_index + 1).chunkIndex
          : null,
      );
      const isOwnerChunk = groupChunks.some((ci) => ci === compatGuard.ownerChunkIndex);
      if (!isOwnerChunk) {
        for (const r of group) {
          pushJobItem(txCtx, {
            entityType: 'deal',
            action: 'skipped',
            recordId: null,
            sourceRowNumber: r.source_row_number ?? r.source_row_index + 1,
            sourceExternalId: extId,
            reasonCode: 'merged_duplicate_in_batch',
            errorMessage: `Merged compatible duplicate deal row for external ID "${extId}" across job chunks`,
            beforeSnapshot: null,
            recordUpdatedAtAfter: null,
          });
        }
        continue;
      }
      const evaluated =
        group.length > 1
          ? evaluateKeyedDealGroup(extId, group, { source: input.source, numberFormat: input.numberFormat })
          : null;
      if (evaluated?.kind === 'conflict') {
        conflicts.push(evaluated.conflict);
        warnings.push(evaluated.warning);
        continue;
      }
      if (evaluated?.kind === 'merged') {
        for (const folded of evaluated.foldedRows) {
          pushJobItem(txCtx, {
            entityType: 'deal',
            action: 'skipped',
            recordId: null,
            sourceRowNumber: folded.source_row_number ?? folded.source_row_index + 1,
            sourceExternalId: extId,
            reasonCode: 'merged_duplicate_in_batch',
            errorMessage: `Merged compatible duplicate deal row for external ID "${extId}" in the same batch`,
            beforeSnapshot: null,
            recordUpdatedAtAfter: null,
          });
        }
      }
      const baseDeal = evaluated?.kind === 'merged' ? evaluated.merged : group[0]!;
      const guardAssocRows =
        compatGuard.assoc_rows && compatGuard.assoc_rows.length > 0
          ? compatGuard.assoc_rows
          : [
              {
                associated_company_ids: compatGuard.associated_company_ids ?? [],
                company_domain: compatGuard.company_domain ?? null,
                company_name: compatGuard.company_name ?? null,
                associated_contact_ids: compatGuard.associated_contact_ids ?? [],
                contact_email: compatGuard.contact_email ?? null,
              },
            ];
      const mergedCompanyIds = new Set<string>([
        ...(baseDeal.company_id ? [baseDeal.company_id] : []),
        ...baseDeal.secondaryCompanyIds,
      ]);
      const mergedDryCompanyKeys = new Set<string>(
        baseDeal.dry_company_key ? [baseDeal.dry_company_key] : [],
      );
      const mergedPersonIds = new Set<string>([
        ...(baseDeal.person_id ? [baseDeal.person_id] : []),
        ...baseDeal.secondaryPersonIds,
      ]);
      for (const assocRow of guardAssocRows) {
        const rowAssocCompanyIds: string[] = [];
        let rowAssocDryKey: string | undefined;
        for (const cid of assocRow.associated_company_ids) {
          const foundId = companyIdByExtId.get(cid);
          if (foundId) {
            if (!rowAssocCompanyIds.includes(foundId)) rowAssocCompanyIds.push(foundId);
            continue;
          }
          const dryKey = dryCompanyKeyByExtId.get(cid);
          if (dryKey && !rowAssocDryKey) rowAssocDryKey = dryKey;
        }
        const rowCompDom = normalizeDomain(assocRow.company_domain);
        const rowLowerCompName =
          typeof assocRow.company_name === 'string' ? assocRow.company_name.trim().toLowerCase() : '';
        const rowCompanyId =
          rowAssocCompanyIds[0] ??
          (rowCompDom ? companyIdByDomain.get(rowCompDom) : undefined) ??
          (rowLowerCompName ? companyIdByName.get(rowLowerCompName) : undefined) ??
          null;
        const rowDryCompanyKey = rowCompanyId
          ? null
          : rowAssocDryKey ??
            (rowCompDom ? dryCompanyKeyByDomain.get(rowCompDom) : undefined) ??
            (rowLowerCompName ? dryCompanyKeyByName.get(rowLowerCompName) : undefined) ??
            null;
        if (rowCompanyId) mergedCompanyIds.add(rowCompanyId);
        for (const secCid of rowAssocCompanyIds.slice(1)) mergedCompanyIds.add(secCid);
        if (rowDryCompanyKey) mergedDryCompanyKeys.add(rowDryCompanyKey);

        const rowAssocPersonIds: string[] = [];
        for (const pid of assocRow.associated_contact_ids) {
          const foundId = personIdByExtId.get(pid);
          if (foundId && !rowAssocPersonIds.includes(foundId)) rowAssocPersonIds.push(foundId);
        }
        const rowContactEmail = normalizeEmail(assocRow.contact_email);
        const rowPersonId =
          rowAssocPersonIds[0] ??
          (rowContactEmail ? (personIdByEmail.get(rowContactEmail) ?? null) : null);
        if (rowPersonId) mergedPersonIds.add(rowPersonId);
        for (const secPid of rowAssocPersonIds.slice(1)) mergedPersonIds.add(secPid);
      }
      const allCompanyIds = [...mergedCompanyIds].sort();
      const allDryCompanyKeys = [...mergedDryCompanyKeys].sort();
      const allPersonIds = [...mergedPersonIds].sort();

      dedupedDeals.set(`ext:${extId}`, {
        ...baseDeal,
        title: compatGuard.title || baseDeal.title,
        pipeline_slug: compatGuard.pipeline_slug ?? baseDeal.pipeline_slug,
        stage_slug: compatGuard.stage_slug ?? baseDeal.stage_slug,
        status: compatGuard.status ?? baseDeal.status,
        source_stage: compatGuard.source_stage ?? baseDeal.source_stage,
        stage_warning_deferred: compatGuard.stage_warning_deferred,
        amount_cents: compatGuard.has_amount ? compatGuard.amount_cents : baseDeal.amount_cents,
        currency: compatGuard.has_currency ? compatGuard.currency : baseDeal.currency,
        currency_explicit: compatGuard.currency_explicit || baseDeal.currency_explicit,
        raw_amount_text: compatGuard.has_amount ? compatGuard.raw_amount_text : baseDeal.raw_amount_text,
        amount_is_minor_units: compatGuard.has_amount ? compatGuard.amount_is_minor_units : baseDeal.amount_is_minor_units,
        amount_deferred_error: compatGuard.has_currency ? null : baseDeal.amount_deferred_error,
        probability_bps: compatGuard.has_probability ? compatGuard.probability_bps : baseDeal.probability_bps,
        close_date: compatGuard.has_close_date ? compatGuard.close_date : baseDeal.close_date,
        company_id: allCompanyIds[0] ?? null,
        dry_company_key: allCompanyIds.length > 0 ? null : (allDryCompanyKeys[0] ?? null),
        secondaryCompanyIds: allCompanyIds.slice(1),
        person_id: allPersonIds[0] ?? null,
        secondaryPersonIds: allPersonIds.slice(1),
        owner_id: compatGuard.owner_id ?? baseDeal.owner_id,
        has_pipeline: compatGuard.has_pipeline || baseDeal.has_pipeline,
        has_stage: compatGuard.has_stage || baseDeal.has_stage,
        has_amount: compatGuard.has_amount || baseDeal.has_amount,
        has_currency: compatGuard.has_currency || baseDeal.has_currency,
        has_probability: compatGuard.has_probability || baseDeal.has_probability,
        has_close_date: compatGuard.has_close_date || baseDeal.has_close_date,
        custom_fields: {
          ...mergeObj(baseDeal.custom_fields, compatGuard.custom_fields),
          ...(compatGuard.custom_fields.external_refs || baseDeal.custom_fields.external_refs
            ? { external_refs: mergeObj(baseDeal.custom_fields.external_refs, compatGuard.custom_fields.external_refs) }
            : {}),
        },
      });
      continue;
    }

    if (group.length === 1) {
      dedupedDeals.set(`ext:${extId}`, group[0]!);
      continue;
    }

    const evaluated = evaluateKeyedDealGroup(extId, group, {
      source: input.source,
      numberFormat: input.numberFormat,
    });
    if (evaluated.kind === 'conflict') {
      conflicts.push(evaluated.conflict);
      warnings.push(evaluated.warning);
      continue;
    }
    for (const folded of evaluated.foldedRows) {
      pushJobItem(txCtx, {
        entityType: 'deal',
        action: 'skipped',
        recordId: null,
        sourceRowNumber: folded.source_row_number ?? folded.source_row_index + 1,
        sourceExternalId: extId,
        reasonCode: 'merged_duplicate_in_batch',
        errorMessage: `Merged compatible duplicate deal row for external ID "${extId}" in the same batch`,
        beforeSnapshot: null,
        recordUpdatedAtAfter: null,
      });
    }
    dedupedDeals.set(`ext:${extId}`, evaluated.merged);
  }

  for (const group of unkeyedBatchTitleGroups.values()) {
    if (group.count > 1) {
      warnings.push(
        `${input.source}: preserved ${group.count} unkeyed deals with duplicate title "${group.title}" as distinct records (supply a Record ID / external_id to match or update existing deals)`,
      );
    }
  }

  const preparedDeals = [...dedupedDeals.values()].sort((a, b) => a.source_row_index - b.source_row_index);
  const lookupDealExtIds = [...new Set(preparedDeals.map((d) => d.ext_id).filter((v): v is string => Boolean(v)))];
  const lookupDealTitles = [...new Set(preparedDeals.filter((d) => !d.ext_id).map((d) => d.title.toLowerCase()))];

  const existingDealsRes =
    lookupDealExtIds.length > 0 || lookupDealTitles.length > 0
      ? await client.query<ExistingDealRow>(
          `SELECT id, title, pipeline_slug, stage_slug, status, forecast_category, amount_cents::text, currency,
                  probability_bps, close_date::text,
                  CASE WHEN won_at IS NOT NULL THEN to_char(won_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') ELSE NULL END AS won_date,
                  won_at::text,
                  stage_entered_at::text,
                  company_id, primary_person_id, owner_id,
                  custom_fields->'external_refs'->>$1 AS ext_id,
                  CASE
                    WHEN jsonb_typeof(custom_fields->'external_refs') = 'object'
                      AND custom_fields->'external_refs' <> '{}'::jsonb
                    THEN custom_fields->'external_refs'
                    ELSE NULL
                  END AS external_refs,
                  custom_fields,
                  updated_at::text
           FROM public.crm_deals
           WHERE archived_at IS NULL
             AND (
               (cardinality($2::text[]) > 0 AND custom_fields->'external_refs'->>$1 = ANY($2::text[]))
               OR (cardinality($3::text[]) > 0 AND lower(title) = ANY($3::text[]))
             )
           ORDER BY created_at ASC`,
          [extRefKey, lookupDealExtIds, lookupDealTitles],
        )
      : { rows: [] as ExistingDealRow[] };

  const existingDealByExtId = new Map<string, ExistingDealRow[]>();
  const existingDealsByCompanyTitle = new Map<string, ExistingDealRow[]>();
  for (const row of existingDealsRes.rows) {
    if (row.ext_id) {
      const list = existingDealByExtId.get(row.ext_id) ?? [];
      list.push(row);
      existingDealByExtId.set(row.ext_id, list);
      if (txCtx.dealIdByExtId && !txCtx.dealIdByExtId.has(row.ext_id)) {
        txCtx.dealIdByExtId.set(row.ext_id, row.id);
      }
    }
    const ctKey = `${row.company_id ?? ''}::${row.title.toLowerCase()}`;
    const ctList = existingDealsByCompanyTitle.get(ctKey) ?? [];
    ctList.push(row);
    existingDealsByCompanyTitle.set(ctKey, ctList);
  }

  const dealsToUpdateById = new Map<
    string,
    { existing: ExistingDealRow; deal: PreparedDeal; matchReason: string | null }
  >();
  const dealsToInsert: PreparedDeal[] = [];

  const stageDealUpdate = (existing: ExistingDealRow, deal: PreparedDeal, matchKey: string) => {
    const matchReason = normalizeMatchReason(matchKey);
    if (existing.ext_id && txCtx.dealIdByExtId) txCtx.dealIdByExtId.set(existing.ext_id, existing.id);
    if (deal.ext_id && txCtx.dealIdByExtId) txCtx.dealIdByExtId.set(deal.ext_id, existing.id);

    if (dedupeStrategy === 'skip') {
      dealsSkipped += 1;
      pushJobItem(txCtx, {
        entityType: 'deal',
        action: 'skipped',
        recordId: existing.id,
        sourceRowNumber: deal.source_row_number ?? deal.source_row_index + 1,
        sourceExternalId: deal.ext_id ?? existing.ext_id ?? null,
        reasonCode: 'duplicate_skipped',
        errorMessage: `Skipped duplicate deal "${deal.title}" matched existing deal ${existing.id} (${matchKey})`,
        beforeSnapshot: null,
        recordUpdatedAtAfter: null,
        targetUpdatedAt: existing.updated_at ?? null,
        matchReason,
      });
      return;
    }

    if (dedupeStrategy === 'fail') {
      const message = `${input.source}: duplicate deal "${deal.title}" matched existing deal ${existing.id} (${matchKey}) under dedupe_strategy=fail`;
      txCtx.dedupeConflicts?.push({
        entity_type: 'deal',
        source_row_number: deal.source_row_number ?? deal.source_row_index + 1,
        source_external_id: deal.ext_id ?? null,
        matched_record_id: existing.id,
        match_key: matchKey,
        reason: 'duplicate_record',
        message,
      });
      pushJobItem(txCtx, {
        entityType: 'deal',
        action: 'rejected',
        recordId: existing.id,
        sourceRowNumber: deal.source_row_number ?? deal.source_row_index + 1,
        sourceExternalId: deal.ext_id ?? null,
        reasonCode: 'dedupe_conflict',
        errorMessage: message,
        beforeSnapshot: null,
        recordUpdatedAtAfter: null,
        targetUpdatedAt: existing.updated_at ?? null,
        matchReason,
      });
      return;
    }

    const prev = dealsToUpdateById.get(existing.id);
    if (prev) {
      pushJobItem(txCtx, {
        entityType: 'deal',
        action: 'skipped',
        recordId: existing.id,
        sourceRowNumber: deal.source_row_number ?? deal.source_row_index + 1,
        sourceExternalId: deal.ext_id ?? existing.ext_id ?? null,
        reasonCode: 'merged_duplicate_in_batch',
        errorMessage: `Merged duplicate deal update targeting existing deal ${existing.id}`,
        beforeSnapshot: null,
        recordUpdatedAtAfter: null,
        matchReason,
      });
    }
    dealsToUpdateById.set(existing.id, {
      existing,
      deal: prev ? mergeDeal(prev.deal, deal) : deal,
      matchReason: prev?.matchReason ?? matchReason,
    });
  };

  for (const deal of preparedDeals) {
    if (deal.ext_id) {
      // Authoritative external ID: NEVER fall back to (company_id, lower(title))
      const extMatches = existingDealByExtId.get(deal.ext_id) ?? [];
      if (extMatches.length === 1) {
        stageDealUpdate(extMatches[0]!, deal, `external_id:${deal.ext_id}`);
      } else if (extMatches.length > 1) {
        const action = confirmAmbiguous ? 'updated_confirmed' : 'skipped';
        conflicts.push({
          object: 'deal',
          reason: 'multiple_external_id_matches',
          incoming_title: deal.title,
          incoming_external_id: deal.ext_id,
          source_row_number: deal.source_row_number ?? deal.source_row_index + 1,
          company_id: deal.company_id,
          matched_ids: extMatches.map((r) => r.id),
          existing_external_ids: extMatches.map((r) => r.ext_id).filter((v): v is string => Boolean(v)),
          action,
        });
        warnings.push(
          `${input.source}: deal external ID "${deal.ext_id}" matched ${extMatches.length} existing deals (${action})`,
        );
        if (confirmAmbiguous) stageDealUpdate(extMatches[0]!, deal, `external_id:${deal.ext_id}`);
      } else {
        dealsToInsert.push(deal);
      }
      continue;
    }

    // Incoming deal has NO external ID
    const ctGroupKey = `${deal.company_id ?? deal.dry_company_key ?? ''}::${deal.title.toLowerCase()}`;
    const batchUnkeyedCount = unkeyedBatchTitleGroups.get(ctGroupKey)?.count ?? 1;
    const candidates = deal.dry_company_key
      ? []
      : (existingDealsByCompanyTitle.get(`${deal.company_id ?? ''}::${deal.title.toLowerCase()}`) ?? []);
    if (candidates.length === 0) {
      dealsToInsert.push(deal);
    } else if (
      candidates.length === 1 &&
      batchUnkeyedCount === 1 &&
      !hasAnyExternalId(extRefKey, candidates[0]!.external_refs, candidates[0]!.ext_id)
    ) {
      stageDealUpdate(candidates[0]!, deal, `title:${deal.title.toLowerCase()}`);
    } else {
      const reason =
        candidates.length > 1 || batchUnkeyedCount > 1
          ? 'multiple_title_matches'
          : 'existing_has_external_id';
      const action = confirmAmbiguous && batchUnkeyedCount === 1 ? 'updated_confirmed' : 'skipped';
      conflicts.push({
        object: 'deal',
        reason,
        incoming_title: deal.title,
        source_row_number: deal.source_row_number ?? deal.source_row_index + 1,
        company_id: deal.company_id,
        matched_ids: candidates.map((r) => r.id),
        existing_external_ids: candidates.flatMap((r) => collectExternalIds(extRefKey, r.external_refs, r.ext_id)),
        action,
      });
      warnings.push(
        `${input.source}: ambiguous unkeyed deal match for "${deal.title}" (${reason}; ${action}). Supply a Record ID or set confirm_ambiguous_matches=true.`,
      );
      if (action === 'updated_confirmed') stageDealUpdate(candidates[0]!, deal, `title:${deal.title.toLowerCase()}`);
    }
  }

  const resolvedUpdates: Array<{
    existing: ExistingDealRow;
    deal: PreparedDeal;
    nextPipelineSlug: string | null;
    nextStageSlug: string | null;
    nextStatus: 'open' | 'won' | 'lost' | null;
    nextForecastCategory: DealForecastCategory | null;
    stageChanged: boolean;
    nextAmountCents: number | null;
    nextCurrency: string | null;
    nextProbabilityBps: number | null;
    nextCloseDate: string | null;
    matchReason: string | null;
    changedFields: string[];
  }> = [];
  for (const { existing, deal, matchReason } of dealsToUpdateById.values()) {
    const nextPipelineSlug = deal.has_pipeline ? deal.pipeline_slug : null;
    const effectivePipeline = nextPipelineSlug ?? existing.pipeline_slug;
    let nextStageSlug: string | null = null;
    let nextStatus: 'open' | 'won' | 'lost' | null = null;
    let nextProbabilityBps: number | null = deal.has_probability ? deal.probability_bps : null;

    // Reject currency-only update when persisted deal has non-zero amount to prevent silent minor-unit reinterpretation.
    if (
      !deal.has_amount &&
      deal.has_currency &&
      deal.currency &&
      deal.currency !== existing.currency &&
      Number(existing.amount_cents) > 0
    ) {
      const msg = `${input.source}: quarantined deal "${deal.title}" — changing currency from ${existing.currency} to ${deal.currency} requires an explicit amount (existing amount_cents=${existing.amount_cents})`;
      warnings.push(msg);
      conflicts.push({
        object: 'deal',
        reason: 'CURRENCY_CHANGE_REQUIRES_AMOUNT',
        incoming_title: deal.title,
        incoming_external_id: deal.ext_id,
        incoming_currency: deal.currency,
        company_id: deal.company_id,
        message: msg,
        matched_ids: [existing.id],
        existing_external_ids: collectExternalIds(extRefKey, existing.external_refs, existing.ext_id),
        action: 'skipped',
      });
      continue;
    }

    let nextAmountCents = deal.has_amount ? deal.amount_cents : null;
    if (deal.has_amount && deal.raw_amount_text !== null) {
      const targetCcy = deal.has_currency && deal.currency ? deal.currency : existing.currency;
      const reparsed = parseCanonicalMoney({
        rawAmount: deal.raw_amount_text,
        rawCurrency: targetCcy,
        numberFormat: input.numberFormat,
        alreadyMinorUnits: deal.amount_is_minor_units,
      });
      if (!reparsed.ok || reparsed.minorUnits === undefined) {
        const msg = `${input.source}: deal "${deal.title}" (amount): ${reparsed.error ?? reparsed.warning ?? 'invalid monetary value'}`;
        warnings.push(msg);
        conflicts.push({
          object: 'deal',
          reason: reparsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
          incoming_title: deal.title,
          incoming_external_id: deal.ext_id,
          incoming_currency: targetCcy,
          incoming_amount: deal.raw_amount_text,
          company_id: deal.company_id,
          message: msg,
          matched_ids: [existing.id],
          existing_external_ids: collectExternalIds(extRefKey, existing.external_refs, existing.ext_id),
          action: 'skipped',
        });
        continue;
      }
      nextAmountCents = reparsed.minorUnits;
    } else if (deal.amount_deferred_error) {
      const err = deal.amount_deferred_error;
      warnings.push(err.message);
      conflicts.push({
        object: 'deal',
        reason: err.reason,
        incoming_title: deal.title,
        incoming_external_id: deal.ext_id,
        incoming_currency: deal.currency ?? existing.currency,
        incoming_amount: err.rawAmount ?? err.amount,
        company_id: deal.company_id,
        message: err.message,
        matched_ids: [existing.id],
        existing_external_ids: collectExternalIds(extRefKey, existing.external_refs, existing.ext_id),
        action: 'skipped',
      });
      continue;
    }

    if (deal.has_stage) {
      if (
        deal.stage_warning_deferred &&
        deal.source_stage &&
        !isImportedDealStageMatched(
          deal.source_stage,
          effectivePipeline,
          stagesByPipeline.get(effectivePipeline),
          input.stageMap,
        )
      ) {
        const msg = `${input.source}: quarantined deal "${deal.title}" with unmapped stage "${deal.source_stage}" for pipeline "${effectivePipeline}" (provide explicit stage_map)`;
        warnings.push(msg);
        conflicts.push({
          object: 'deal',
          reason: 'unmapped_stage',
          incoming_title: deal.title,
          incoming_external_id: deal.ext_id,
          incoming_stage: deal.source_stage,
          company_id: deal.company_id,
          message: msg,
          matched_ids: [existing.id],
          existing_external_ids: collectExternalIds(extRefKey, existing.external_refs, existing.ext_id),
          action: 'skipped',
        });
        continue;
      }
      const resolved = resolveStageAndProb(
        effectivePipeline,
        deal.stage_slug ?? 'qualification',
        deal.status ?? 'open',
        deal.source_stage,
      );
      nextStageSlug = resolved.stageSlug;
      nextStatus = resolved.status;
      const stageChanged =
        resolved.stageSlug !== existing.stage_slug || effectivePipeline !== existing.pipeline_slug;
      if (!deal.has_probability && stageChanged) {
        nextProbabilityBps = resolved.probabilityBps;
      }
    } else if (nextPipelineSlug !== null && nextPipelineSlug !== existing.pipeline_slug) {
      const targetStages = [...(stagesByPipeline.get(effectivePipeline) ?? [])].sort(
        (a, b) => (a.position ?? 0) - (b.position ?? 0),
      );
      const firstOpen =
        targetStages.find((st) => st.stage_category !== 'won' && st.stage_category !== 'lost') ??
        targetStages[0];
      if (firstOpen) {
        nextStageSlug = firstOpen.slug;
        nextStatus =
          firstOpen.stage_category === 'won' || firstOpen.stage_category === 'lost'
            ? firstOpen.stage_category
            : 'open';
        if (!deal.has_probability) {
          nextProbabilityBps = deriveImportedDealProbabilityBps(nextStatus, firstOpen.probability_bps);
        }
        warnings.push(
          `${input.source}: deal "${deal.title}" changed pipeline from "${existing.pipeline_slug}" to "${effectivePipeline}" without a stage; defaulted stage to "${firstOpen.slug}"`,
        );
      } else {
        warnings.push(
          `${input.source}: deal "${deal.title}" changed pipeline from "${existing.pipeline_slug}" to "${effectivePipeline}" without a stage, and target pipeline has no configured stages`,
        );
      }
    }

    const nextCurrency = deal.has_currency ? deal.currency : null;
    const nextCloseDate = deal.has_close_date ? deal.close_date : null;
    const stageChanged =
      (nextStageSlug !== null && nextStageSlug !== existing.stage_slug) ||
      (nextPipelineSlug !== null && nextPipelineSlug !== existing.pipeline_slug);
    const effStatus = nextStatus ?? existing.status;
    const effProb = nextProbabilityBps ?? Number(existing.probability_bps);
    const nextForecastCategory: DealForecastCategory | null =
      stageChanged || nextStatus !== null || (effStatus === 'open' && existing.forecast_category === 'closed')
        ? deriveCanonicalForecastCategory(effStatus, effProb)
        : null;

    const effCurrency = nextCurrency ?? existing.currency;
    const effAmount = nextAmountCents ?? Number(existing.amount_cents);
    const effWonDate = nextCloseDate ?? existing.won_date ?? existing.close_date ?? null;
    totalDealAmountByCurrency[effCurrency] = (totalDealAmountByCurrency[effCurrency] ?? 0) + effAmount;
    recordWonRevenue(txCtx, effStatus, effWonDate, effCurrency, effAmount);
    recordStageDistribution(txCtx, {
      sourceStage: deal.source_stage ?? existing.stage_slug,
      pipelineSlug: effectivePipeline,
      stageSlug: nextStageSlug ?? existing.stage_slug,
      status: effStatus,
      currency: effCurrency,
      amountCents: effAmount,
    });

    const candidateUpdate = {
      existing,
      deal,
      nextPipelineSlug,
      nextStageSlug,
      nextStatus,
      nextForecastCategory,
      stageChanged,
      nextAmountCents,
      nextCurrency,
      nextProbabilityBps,
      nextCloseDate,
    };

    const changedFields = computeDealChangedFields(existing, candidateUpdate);
    if (changedFields.length === 0) {
      dealsUnchanged += 1;
      pushJobItem(txCtx, {
        entityType: 'deal',
        action: 'unchanged',
        recordId: existing.id,
        sourceRowNumber: deal.source_row_number ?? deal.source_row_index + 1,
        sourceExternalId: deal.ext_id ?? existing.ext_id ?? null,
        reasonCode: 'identical_existing_record',
        errorMessage: null,
        beforeSnapshot: null,
        recordUpdatedAtAfter: null,
        targetUpdatedAt: existing.updated_at ?? null,
        matchReason,
        changedFields: [],
      });
      continue;
    }

    resolvedUpdates.push({ ...candidateUpdate, matchReason, changedFields });
  }

  const resolvedInserts: Array<{
    deal: PreparedDeal;
    pipelineSlug: string;
    stageSlug: string;
    status: 'open' | 'won' | 'lost';
    forecastCategory: DealForecastCategory;
    amountCents: number;
    currency: string;
    probabilityBps: number;
  }> = [];
  for (const deal of dealsToInsert) {
    let reconciledAmountCents = deal.has_amount ? deal.amount_cents : 0;
    if (deal.has_amount && deal.raw_amount_text !== null) {
      const targetCcy = deal.has_currency && deal.currency ? deal.currency : undefined;
      const reparsed = parseCanonicalMoney({
        rawAmount: deal.raw_amount_text,
        rawCurrency: targetCcy,
        numberFormat: input.numberFormat,
        alreadyMinorUnits: deal.amount_is_minor_units,
      });
      if (!reparsed.ok || reparsed.minorUnits === undefined) {
        const msg = `${input.source}: deal "${deal.title}" (amount): ${reparsed.error ?? reparsed.warning ?? 'invalid monetary value'}`;
        warnings.push(msg);
        conflicts.push({
          object: 'deal',
          reason: reparsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
          incoming_title: deal.title,
          incoming_external_id: deal.ext_id,
          incoming_currency: targetCcy ?? 'USD',
          incoming_amount: deal.raw_amount_text,
          company_id: deal.company_id,
          message: msg,
          matched_ids: [],
          existing_external_ids: [],
          action: 'skipped',
        });
        continue;
      }
      reconciledAmountCents = reparsed.minorUnits;
    } else if (deal.amount_deferred_error) {
      const err = deal.amount_deferred_error;
      warnings.push(err.message);
      conflicts.push({
        object: 'deal',
        reason: err.reason,
        incoming_title: deal.title,
        incoming_external_id: deal.ext_id,
        incoming_currency: deal.currency ?? 'USD',
        incoming_amount: err.rawAmount ?? err.amount ?? deal.raw_amount_text ?? undefined,
        company_id: deal.company_id,
        message: err.message,
        matched_ids: [],
        existing_external_ids: [],
        action: 'skipped',
      });
      continue;
    }
    const insertPipeline = deal.pipeline_slug ?? defaultPipeline;
    if (
      deal.stage_warning_deferred &&
      deal.source_stage &&
      !isImportedDealStageMatched(
        deal.source_stage,
        insertPipeline,
        stagesByPipeline.get(insertPipeline),
        input.stageMap,
      )
    ) {
      const msg = `${input.source}: quarantined deal "${deal.title}" with unmapped stage "${deal.source_stage}" for pipeline "${insertPipeline}" (provide explicit stage_map)`;
      warnings.push(msg);
      conflicts.push({
        object: 'deal',
        reason: 'unmapped_stage',
        incoming_title: deal.title,
        incoming_external_id: deal.ext_id,
        incoming_stage: deal.source_stage,
        company_id: deal.company_id,
        message: msg,
        matched_ids: [],
        existing_external_ids: [],
        action: 'skipped',
      });
      continue;
    }
    const resolved = resolveStageAndProb(
      insertPipeline,
      deal.stage_slug ?? 'qualification',
      deal.status ?? 'open',
      deal.source_stage,
    );
    const insertProbabilityBps = deal.has_probability ? deal.probability_bps! : resolved.probabilityBps;
    const insertAmountCents = deal.has_amount ? (reconciledAmountCents ?? 0) : 0;
    const insertCurrency = deal.has_currency ? deal.currency! : 'USD';
    const insertForecastCategory = deriveCanonicalForecastCategory(resolved.status, insertProbabilityBps);

    totalDealAmountByCurrency[insertCurrency] =
      (totalDealAmountByCurrency[insertCurrency] ?? 0) + insertAmountCents;
    recordWonRevenue(txCtx, resolved.status, deal.close_date, insertCurrency, insertAmountCents);
    recordStageDistribution(txCtx, {
      sourceStage: deal.source_stage,
      pipelineSlug: insertPipeline,
      stageSlug: resolved.stageSlug,
      status: resolved.status,
      currency: insertCurrency,
      amountCents: insertAmountCents,
    });

    resolvedInserts.push({
      deal,
      pipelineSlug: insertPipeline,
      stageSlug: resolved.stageSlug,
      status: resolved.status,
      forecastCategory: insertForecastCategory,
      amountCents: insertAmountCents,
      currency: insertCurrency,
      probabilityBps: insertProbabilityBps,
    });
  }

  dealsUpdated = resolvedUpdates.length;
  dealsCreated = resolvedInserts.length;

  if (dryRun) {
    for (const x of resolvedUpdates) {
      pushPlanDisposition(txCtx, {
        entityType: 'deal',
        action: 'updated',
        sourceRowNumber: x.deal.source_row_number ?? x.deal.source_row_index + 1,
        sourceExternalId: x.deal.ext_id ?? x.existing.ext_id ?? null,
        targetRecordId: x.existing.id,
        targetUpdatedAt: x.existing.updated_at ?? null,
        reasonCode: null,
        matchReason: x.matchReason,
        changedFields: x.changedFields,
      });
    }
    resolvedInserts.forEach((x, idx) => {
      if (x.deal.ext_id && txCtx.dryDealKeyByExtId) {
        txCtx.dryDealKeyByExtId.set(x.deal.ext_id, `dry_deal:${idx}`);
      }
      pushPlanDisposition(txCtx, {
        entityType: 'deal',
        action: 'created',
        sourceRowNumber: x.deal.source_row_number ?? x.deal.source_row_index + 1,
        sourceExternalId: x.deal.ext_id ?? null,
        targetRecordId: null,
        targetUpdatedAt: null,
        reasonCode: null,
        matchReason: 'new_record',
      });
    });
  }

  if (!dryRun) {
    if (resolvedUpdates.length > 0) {
      const res = await client.query<{
        id: string;
        title: string;
        pipeline_slug: string;
        stage_slug: string;
        status: string;
        forecast_category: string;
        amount_cents: string;
        currency: string;
        probability_bps: number;
        close_date: string | null;
        company_id: string | null;
        primary_person_id: string | null;
        ext_id: string | null;
        updated_at: string;
      }>(
        `UPDATE public.crm_deals AS d
         SET title = COALESCE(NULLIF(u.title, ''), d.title),
             pipeline_slug = COALESCE(u.pipeline_slug, d.pipeline_slug),
             stage_slug = COALESCE(u.stage_slug, d.stage_slug),
             status = COALESCE(u.status, d.status),
             won_at = CASE
               WHEN COALESCE(u.status, d.status) = 'won' THEN
                 CASE
                   WHEN u.close_date IS NOT NULL THEN (u.close_date::timestamp AT TIME ZONE 'UTC')
                   ELSE COALESCE(
                     d.won_at,
                     CASE WHEN d.close_date IS NOT NULL THEN (d.close_date::timestamp AT TIME ZONE 'UTC') ELSE NULL END
                   )
                 END
               ELSE NULL
             END,
             forecast_category = COALESCE(u.forecast_category, d.forecast_category),
             amount_cents = COALESCE(u.amount_cents, d.amount_cents),
             currency = COALESCE(u.currency, d.currency),
             probability_bps = COALESCE(u.probability_bps, d.probability_bps),
             close_date = COALESCE(u.close_date, d.close_date),
             company_id = COALESCE(u.company_id, d.company_id),
             primary_person_id = COALESCE(u.person_id, d.primary_person_id),
             owner_id = COALESCE(u.owner_id, d.owner_id),
             stage_entered_at = CASE WHEN u.stage_changed THEN now() ELSE d.stage_entered_at END,
             custom_fields = CASE
               WHEN u.custom_fields ? 'external_refs' THEN
                 (d.custom_fields || u.custom_fields) ||
                 jsonb_build_object(
                   'external_refs',
                   COALESCE(d.custom_fields->'external_refs', '{}'::jsonb) ||
                   COALESCE(u.custom_fields->'external_refs', '{}'::jsonb)
                 )
               ELSE d.custom_fields || u.custom_fields
             END,
             updated_at = now()
         FROM unnest(
           $1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::text[], $8::smallint[], $9::date[], $10::uuid[], $11::uuid[], $12::jsonb[], $13::text[], $14::boolean[], $15::text[]
         ) AS u(id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, close_date, company_id, person_id, custom_fields, forecast_category, stage_changed, owner_id)
         WHERE d.id = u.id
         RETURNING d.id, d.title, d.pipeline_slug, d.stage_slug, d.status, d.forecast_category, d.amount_cents::text, d.currency, d.probability_bps, d.close_date::text, d.company_id, d.primary_person_id, d.custom_fields->'external_refs'->>$16 AS ext_id, d.updated_at::text`,
        [
          resolvedUpdates.map((x) => x.existing.id),
          resolvedUpdates.map((x) => x.deal.title),
          resolvedUpdates.map((x) => x.nextPipelineSlug),
          resolvedUpdates.map((x) => x.nextStageSlug),
          resolvedUpdates.map((x) => x.nextStatus),
          resolvedUpdates.map((x) => x.nextAmountCents),
          resolvedUpdates.map((x) => x.nextCurrency),
          resolvedUpdates.map((x) => x.nextProbabilityBps),
          resolvedUpdates.map((x) => x.nextCloseDate),
          resolvedUpdates.map((x) => x.deal.company_id),
          resolvedUpdates.map((x) => x.deal.person_id),
          resolvedUpdates.map((x) => JSON.stringify(x.deal.custom_fields)),
          resolvedUpdates.map((x) => x.nextForecastCategory),
          resolvedUpdates.map((x) => x.stageChanged),
          resolvedUpdates.map((x) => x.deal.owner_id ?? null),
          extRefKey,
        ],
      );
      const afterById = new Map(res.rows.map((r) => [r.id, r]));
      for (const x of resolvedUpdates) {
        const after = afterById.get(x.existing.id);
        if (!after) continue;
        if (after.ext_id && txCtx.dealIdByExtId) txCtx.dealIdByExtId.set(after.ext_id, after.id);
        if (x.deal.ext_id && txCtx.dealIdByExtId) txCtx.dealIdByExtId.set(x.deal.ext_id, after.id);
        pushJobItem(txCtx, {
          entityType: 'deal',
          action: 'updated',
          recordId: after.id,
          sourceRowNumber: x.deal.source_row_number ?? null,
          sourceExternalId: x.deal.ext_id ?? after.ext_id ?? null,
          reasonCode: null,
          errorMessage: null,
          beforeSnapshot: {
            title: x.existing.title,
            pipeline_slug: x.existing.pipeline_slug,
            stage_slug: x.existing.stage_slug,
            status: x.existing.status,
            won_at: x.existing.won_at ?? null,
            stage_entered_at: x.existing.stage_entered_at ?? null,
            forecast_category: x.existing.forecast_category,
            amount_cents: Number(x.existing.amount_cents),
            currency: x.existing.currency,
            probability_bps: Number(x.existing.probability_bps),
            close_date: x.existing.close_date,
            company_id: x.existing.company_id,
            primary_person_id: x.existing.primary_person_id,
            owner_id: x.existing.owner_id ?? null,
            custom_fields: x.existing.custom_fields ?? {},
          },
          recordUpdatedAtAfter: after.updated_at,
        });
        for (const secCompanyId of x.deal.secondaryCompanyIds) {
          if (secCompanyId === after.company_id) continue;
          queueSecondaryLink(txCtx, {
            relationSlug: 'associated_company',
            sourceObjectSlug: 'deal',
            sourceRecordId: after.id,
            targetObjectSlug: 'company',
            targetRecordId: secCompanyId,
            role: 'secondary',
            metadata: { migrated_from: input.source, import_batch_id: importBatchId },
          });
        }
        for (const secPersonId of x.deal.secondaryPersonIds) {
          if (secPersonId === after.primary_person_id) continue;
          queueSecondaryLink(txCtx, {
            relationSlug: 'deal_buying_committee',
            sourceObjectSlug: 'deal',
            sourceRecordId: after.id,
            targetObjectSlug: 'person',
            targetRecordId: secPersonId,
            role: 'stakeholder',
            metadata: { migrated_from: input.source, import_batch_id: importBatchId },
          });
        }
        auditObjSlugs.push('deal');
        auditRecIds.push(after.id);
        auditActions.push('record.updated');
        auditChanges.push(
          JSON.stringify({
            import_batch_id: importBatchId,
            migration_source: input.source,
            before: {
              title: x.existing.title,
              pipeline_slug: x.existing.pipeline_slug,
              stage_slug: x.existing.stage_slug,
              status: x.existing.status,
              amount_cents: Number(x.existing.amount_cents),
              currency: x.existing.currency,
              probability_bps: Number(x.existing.probability_bps),
              close_date: x.existing.close_date,
              company_id: x.existing.company_id,
              primary_person_id: x.existing.primary_person_id,
            },
            after: {
              title: after.title,
              pipeline_slug: after.pipeline_slug,
              stage_slug: after.stage_slug,
              status: after.status,
              amount_cents: Number(after.amount_cents),
              currency: after.currency,
              probability_bps: Number(after.probability_bps),
              close_date: after.close_date,
              company_id: after.company_id,
              primary_person_id: after.primary_person_id,
            },
          }),
        );
      }
    }

    if (resolvedInserts.length > 0) {
      assertNetNewQuota(txCtx, resolvedInserts.length);
      const res = await client.query<{
        id: string;
        title: string;
        pipeline_slug: string;
        stage_slug: string;
        status: string;
        forecast_category: string;
        amount_cents: string;
        currency: string;
        probability_bps: number;
        close_date: string | null;
        company_id: string | null;
        primary_person_id: string | null;
        updated_at: string;
      }>(
        `INSERT INTO public.crm_deals
          (org_id, title, pipeline_slug, stage_slug, status, won_at, forecast_category, amount_cents, currency, probability_bps, close_date, company_id, primary_person_id, owner_id, visibility_scope, custom_fields)
         SELECT $1, u.title, u.pipeline_slug, u.stage_slug, u.status,
                CASE WHEN u.status = 'won' AND u.close_date IS NOT NULL THEN (u.close_date::timestamp AT TIME ZONE 'UTC') ELSE NULL END,
                u.forecast_category, u.amount_cents, u.currency, u.probability_bps, u.close_date, u.company_id, u.person_id, u.owner_id, 'org', u.custom_fields
         FROM unnest(
           $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[], $7::text[], $8::smallint[], $9::date[], $10::uuid[], $11::uuid[], $12::text[], $13::jsonb[], $14::text[]
         ) AS u(title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, close_date, company_id, person_id, owner_id, custom_fields, forecast_category)
         RETURNING id, title, pipeline_slug, stage_slug, status, forecast_category, amount_cents::text, currency, probability_bps, close_date::text, company_id, primary_person_id, updated_at::text`,
        [
          ctx.orgId,
          resolvedInserts.map((x) => x.deal.title),
          resolvedInserts.map((x) => x.pipelineSlug),
          resolvedInserts.map((x) => x.stageSlug),
          resolvedInserts.map((x) => x.status),
          resolvedInserts.map((x) => x.amountCents),
          resolvedInserts.map((x) => x.currency),
          resolvedInserts.map((x) => x.probabilityBps),
          resolvedInserts.map((x) => x.deal.close_date),
          resolvedInserts.map((x) => x.deal.company_id),
          resolvedInserts.map((x) => x.deal.person_id),
          resolvedInserts.map((x) => x.deal.owner_id ?? migCtx.actorId),
          resolvedInserts.map((x) => JSON.stringify(x.deal.custom_fields)),
          resolvedInserts.map((x) => x.forecastCategory),
        ],
      );
      res.rows.forEach((r, idx) => {
        txCtx.netInsertedRecords += 1;
        const srcDeal = resolvedInserts[idx]?.deal;
        if (srcDeal?.ext_id && txCtx.dealIdByExtId) {
          txCtx.dealIdByExtId.set(srcDeal.ext_id, r.id);
        }
        pushJobItem(txCtx, {
          entityType: 'deal',
          action: 'created',
          recordId: r.id,
          sourceRowNumber: srcDeal?.source_row_number ?? null,
          sourceExternalId: srcDeal?.ext_id ?? null,
          reasonCode: null,
          errorMessage: null,
          beforeSnapshot: null,
          recordUpdatedAtAfter: r.updated_at,
        });
        if (srcDeal) {
          for (const secCompanyId of srcDeal.secondaryCompanyIds) {
            if (secCompanyId === r.company_id) continue;
            queueSecondaryLink(txCtx, {
              relationSlug: 'associated_company',
              sourceObjectSlug: 'deal',
              sourceRecordId: r.id,
              targetObjectSlug: 'company',
              targetRecordId: secCompanyId,
              role: 'secondary',
              metadata: { migrated_from: input.source, import_batch_id: importBatchId },
            });
          }
          for (const secPersonId of srcDeal.secondaryPersonIds) {
            if (secPersonId === r.primary_person_id) continue;
            queueSecondaryLink(txCtx, {
              relationSlug: 'deal_buying_committee',
              sourceObjectSlug: 'deal',
              sourceRecordId: r.id,
              targetObjectSlug: 'person',
              targetRecordId: secPersonId,
              role: 'stakeholder',
              metadata: { migrated_from: input.source, import_batch_id: importBatchId },
            });
          }
        }
        auditObjSlugs.push('deal');
        auditRecIds.push(r.id);
        auditActions.push('record.created');
        auditChanges.push(
          JSON.stringify({
            import_batch_id: importBatchId,
            migration_source: input.source,
            before: null,
            after: {
              title: r.title,
              pipeline_slug: r.pipeline_slug,
              stage_slug: r.stage_slug,
              status: r.status,
              amount_cents: Number(r.amount_cents),
              currency: r.currency,
              probability_bps: Number(r.probability_bps),
              close_date: r.close_date,
              company_id: r.company_id,
              primary_person_id: r.primary_person_id,
            },
          }),
        );
      });
    }
  }

  return { dealsCreated, dealsUpdated, dealsUnchanged, dealsSkipped };
}
