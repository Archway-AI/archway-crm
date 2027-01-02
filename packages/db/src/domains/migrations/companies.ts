import {
  isValidIsoCurrency,
  normalizeDomain,
  normalizeEmail,
  parseCanonicalMoney,
} from '@archwayai/crm-contracts';
import {
  asStringList,
  assertNetNewQuota,
  collectExternalIds,
  hasAnyExternalId,
  listChangedJsonObjectKeys,
  mergeObj,
  mergePresentFields,
  normalizeMatchReason,
  pushJobItem,
  pushPlanDisposition,
} from './helpers.js';
import type {
  DeferredMoneyError,
  ExistingCompanyRow,
  MigrationTxContext,
  PreparedCompany,
} from './types.js';

function mergeCompany(prev: PreparedCompany, next: PreparedCompany): PreparedCompany {
  return {
    source_row_number: prev.source_row_number ?? next.source_row_number ?? null,
    name: next.name ?? prev.name,
    domain_norm: next.domain_norm ?? prev.domain_norm,
    industry: next.industry ?? prev.industry,
    arr_cents: next.has_arr ? next.arr_cents : prev.arr_cents,
    has_arr: prev.has_arr || next.has_arr,
    currency: next.currency ?? prev.currency,
    currency_explicit: prev.currency_explicit || next.currency_explicit,
    raw_arr_text: next.has_arr ? next.raw_arr_text : prev.raw_arr_text,
    arr_is_minor_units: next.has_arr ? next.arr_is_minor_units : prev.arr_is_minor_units,
    raw_annual_revenue_text: next.raw_annual_revenue_text ?? prev.raw_annual_revenue_text,
    raw_estimated_arr_text: next.raw_estimated_arr_text ?? prev.raw_estimated_arr_text,
    arr_deferred_error: next.has_arr ? next.arr_deferred_error : prev.arr_deferred_error,
    annual_revenue_deferred_error:
      next.raw_annual_revenue_text !== null ? next.annual_revenue_deferred_error : prev.annual_revenue_deferred_error,
    estimated_arr_deferred_error:
      next.raw_estimated_arr_text !== null ? next.estimated_arr_deferred_error : prev.estimated_arr_deferred_error,
    lifecycle_stage: next.lifecycle_stage ?? prev.lifecycle_stage,
    owner_id: next.owner_id ?? prev.owner_id,
    ext_id: next.ext_id ?? prev.ext_id,
    external_refs: mergeObj(prev.external_refs, next.external_refs),
    custom_fields: mergeObj(prev.custom_fields, next.custom_fields),
  };
}

function computeCompanyChangedFields(existing: ExistingCompanyRow, incoming: PreparedCompany): string[] {
  const changed: string[] = [];
  if (incoming.name && incoming.name !== existing.name) changed.push('name');
  if (incoming.domain_norm !== null && incoming.domain_norm !== existing.domain_norm) changed.push('domain_norm');
  if (incoming.industry !== null && incoming.industry !== existing.industry) changed.push('industry');
  const existingArr = existing.arr_cents !== null ? Number(existing.arr_cents) : null;
  if (incoming.arr_cents !== null && incoming.arr_cents !== existingArr) changed.push('arr_cents');
  if (incoming.currency !== null && incoming.currency !== existing.currency) changed.push('currency');
  if (incoming.owner_id !== null && incoming.owner_id !== (existing.owner_id ?? null)) changed.push('owner_id');
  if (incoming.lifecycle_stage !== null && incoming.lifecycle_stage !== existing.lifecycle_stage) {
    changed.push('lifecycle_stage');
  }
  if (listChangedJsonObjectKeys(existing.external_refs, incoming.external_refs).length > 0) {
    changed.push('external_refs');
  }
  for (const key of listChangedJsonObjectKeys(existing.custom_fields, incoming.custom_fields)) {
    changed.push(`custom_fields.${key}`);
  }
  return changed;
}

export async function migrateCompaniesTx(txCtx: MigrationTxContext): Promise<{
  companiesCreated: number;
  companiesUpdated: number;
  companiesUnchanged: number;
  companiesSkipped: number;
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
    bundle,
    warnings,
    conflicts,
    companyIdByDomain,
    companyIdByName,
    companyIdByExtId,
    dryCompanyKeyByDomain,
    dryCompanyKeyByName,
    dryCompanyKeyByExtId,
    auditObjSlugs,
    auditRecIds,
    auditActions,
    auditChanges,
  } = txCtx;
  const dedupeStrategy = txCtx.dedupeStrategy ?? input.dedupeStrategy ?? 'update';

  const dedupedCompanies = new Map<string, PreparedCompany>();
  for (const c of bundle.companies) {
    const normDom = normalizeDomain(c.domain_norm);
    const refs = mergeObj(c.external_refs, undefined);
    const extId = typeof refs[extRefKey] === 'string' && refs[extRefKey].trim() ? refs[extRefKey].trim() : null;
    const rawName = typeof c.name === 'string' && c.name.trim() ? c.name.trim() : null;
    const rawCurrencyStr = typeof c.currency === 'string' ? c.currency.trim().toUpperCase() : '';
    if (rawCurrencyStr && !isValidIsoCurrency(rawCurrencyStr)) {
      conflicts.push({
        object: 'company',
        reason: 'invalid_currency',
        incoming_name: rawName ?? undefined,
        incoming_domain: normDom ?? undefined,
        incoming_external_id: extId,
        incoming_currency: rawCurrencyStr,
        source_row_number: typeof c.source_row_number === 'number' ? c.source_row_number : undefined,
        matched_ids: [],
        existing_external_ids: [],
        action: 'skipped',
      });
      warnings.push(
        `${input.source}: quarantined company "${rawName ?? normDom ?? extId ?? 'unknown'}" with invalid currency "${rawCurrencyStr}" (skipped; not coerced to USD)`,
      );
      continue;
    }
    const presentCo = mergePresentFields(c.present_fields, undefined);
    const arrDeferred =
      c.arr_deferred_error && typeof c.arr_deferred_error === 'object'
        ? (c.arr_deferred_error as DeferredMoneyError)
        : null;
    const annualDeferred =
      c.annual_revenue_deferred_error && typeof c.annual_revenue_deferred_error === 'object'
        ? (c.annual_revenue_deferred_error as DeferredMoneyError)
        : null;
    const estDeferred =
      c.estimated_arr_deferred_error && typeof c.estimated_arr_deferred_error === 'object'
        ? (c.estimated_arr_deferred_error as DeferredMoneyError)
        : null;
    const hasArr =
      presentCo.has('arr_cents') ||
      (c.arr_cents !== undefined && c.arr_cents !== null) ||
      arrDeferred !== null;
    const companyCustomFields = mergeObj(c.custom_fields, undefined);
    if (typeof c.employee_count === 'number' && Number.isFinite(c.employee_count)) {
      companyCustomFields.employee_count = c.employee_count;
    }
    if (typeof c.city === 'string' && c.city.trim()) {
      companyCustomFields.city = c.city.trim();
    }
    if (typeof c.state === 'string' && c.state.trim()) {
      companyCustomFields.state = c.state.trim();
    }
    if (typeof c.country === 'string' && c.country.trim()) {
      companyCustomFields.country = c.country.trim();
    }
    if (typeof c.source_owner_id === 'string' && c.source_owner_id.trim()) {
      companyCustomFields.source_owner_id = c.source_owner_id.trim();
    }
    const item: PreparedCompany = {
      source_row_number: typeof c.source_row_number === 'number' ? c.source_row_number : null,
      name: rawName,
      domain_norm: normDom,
      industry: typeof c.industry === 'string' && c.industry.trim() ? c.industry.trim() : null,
      arr_cents: c.arr_cents !== undefined && c.arr_cents !== null ? Number(c.arr_cents) : null,
      has_arr: hasArr,
      currency: rawCurrencyStr || null,
      currency_explicit: typeof c.currency_explicit === 'boolean' ? c.currency_explicit : rawCurrencyStr !== '',
      raw_arr_text: typeof c.raw_arr_text === 'string' ? c.raw_arr_text : null,
      arr_is_minor_units: Boolean(c.arr_is_minor_units),
      raw_annual_revenue_text: typeof c.raw_annual_revenue_text === 'string' ? c.raw_annual_revenue_text : null,
      raw_estimated_arr_text: typeof c.raw_estimated_arr_text === 'string' ? c.raw_estimated_arr_text : null,
      arr_deferred_error: arrDeferred,
      annual_revenue_deferred_error: annualDeferred,
      estimated_arr_deferred_error: estDeferred,
      lifecycle_stage: typeof c.lifecycle_stage === 'string' && c.lifecycle_stage.trim() ? c.lifecycle_stage.trim() : null,
      owner_id: typeof c.owner_id === 'string' && c.owner_id.trim() ? c.owner_id.trim() : null,
      ext_id: extId,
      external_refs: refs,
      custom_fields: companyCustomFields,
    };
    // Key by authoritative ext_id FIRST so two distinct external IDs sharing a domain never silently collapse
    const dedupeKey = extId
      ? `ext:${extId}`
      : normDom
        ? `dom:${normDom}`
        : `name:${(rawName ?? '').toLowerCase()}`;
    const prev = dedupedCompanies.get(dedupeKey);
    if (prev) {
      pushJobItem(txCtx, {
        entityType: 'company',
        action: 'skipped',
        recordId: null,
        sourceRowNumber: item.source_row_number ?? null,
        sourceExternalId: item.ext_id,
        reasonCode: 'merged_duplicate_in_batch',
        errorMessage: `Merged duplicate company row sharing key "${dedupeKey}" in the same batch`,
        beforeSnapshot: null,
        recordUpdatedAtAfter: null,
      });
    }
    dedupedCompanies.set(dedupeKey, prev ? mergeCompany(prev, item) : item);
  }

  const preparedCompanies = [...dedupedCompanies.values()];
  let companiesCreated = 0;
  let companiesUpdated = 0;
  let companiesUnchanged = 0;
  let companiesSkipped = 0;

  if (preparedCompanies.length > 0) {
    const lookupDomains = [...new Set(preparedCompanies.map((c) => c.domain_norm).filter((v): v is string => Boolean(v)))];
    const lookupExtIds = [...new Set(preparedCompanies.map((c) => c.ext_id).filter((v): v is string => Boolean(v)))];
    const lookupNames = [...new Set(preparedCompanies.map((c) => c.name?.toLowerCase()).filter((v): v is string => Boolean(v)))];

    const existingCosRes = await client.query<ExistingCompanyRow>(
      `SELECT id, name, domain_norm, industry, arr_cents::text, currency, owner_id, lifecycle_stage,
              external_refs->>$1 AS ext_id,
              CASE
                WHEN jsonb_typeof(external_refs) = 'object' AND external_refs <> '{}'::jsonb
                THEN external_refs
                ELSE NULL
              END AS external_refs,
              custom_fields,
              updated_at::text
       FROM public.crm_companies
       WHERE archived_at IS NULL
         AND (
           (cardinality($2::text[]) > 0 AND domain_norm = ANY($2::text[]))
           OR (cardinality($3::text[]) > 0 AND external_refs->>$1 = ANY($3::text[]))
           OR (cardinality($4::text[]) > 0 AND lower(name) = ANY($4::text[]))
         )
       ORDER BY created_at ASC`,
      [extRefKey, lookupDomains, lookupExtIds, lookupNames],
    );

    const existingByDomain = new Map<string, ExistingCompanyRow>();
    const existingByExtId = new Map<string, ExistingCompanyRow[]>();
    const existingByLowerName = new Map<string, ExistingCompanyRow[]>();
    for (const row of existingCosRes.rows) {
      if (row.domain_norm && !existingByDomain.has(row.domain_norm.toLowerCase())) {
        existingByDomain.set(row.domain_norm.toLowerCase(), row);
      }
      if (row.ext_id) {
        const list = existingByExtId.get(row.ext_id) ?? [];
        list.push(row);
        existingByExtId.set(row.ext_id, list);
        if (!companyIdByExtId.has(row.ext_id)) companyIdByExtId.set(row.ext_id, row.id);
      }
      const lower = row.name.toLowerCase();
      const nameList = existingByLowerName.get(lower) ?? [];
      nameList.push(row);
      existingByLowerName.set(lower, nameList);
    }

    // Detect intra-batch domain collisions across distinct external IDs BEFORE staging writes
    const batchDomainGroups = new Map<string, Array<{ idx: number; item: PreparedCompany }>>();
    preparedCompanies.forEach((item, idx) => {
      if (!item.domain_norm) return;
      const list = batchDomainGroups.get(item.domain_norm) ?? [];
      list.push({ idx, item });
      batchDomainGroups.set(item.domain_norm, list);
    });

    const skippedBatchCoIndices = new Set<number>();
    for (const [dom, group] of batchDomainGroups.entries()) {
      if (group.length <= 1) continue;
      const distinctExtIds = [...new Set(group.map((g) => g.item.ext_id).filter((v): v is string => Boolean(v)))];
      if (distinctExtIds.length > 1) {
        const existingDomOwner = existingByDomain.get(dom);
        const ownerEntry = existingDomOwner?.ext_id
          ? group.find((g) => g.item.ext_id === existingDomOwner.ext_id)
          : undefined;
        if (!ownerEntry) {
          for (const g of group) skippedBatchCoIndices.add(g.idx);
          conflicts.push({
            object: 'company',
            reason: 'identity_conflict',
            incoming_name: group.map((g) => g.item.name).filter(Boolean).join(' / ') || undefined,
            incoming_domain: dom,
            incoming_external_id: distinctExtIds.join(', '),
            source_row_numbers: group
              .map((g) => g.item.source_row_number)
              .filter((n): n is number => typeof n === 'number'),
            matched_ids: existingDomOwner ? [existingDomOwner.id] : [],
            existing_external_ids: distinctExtIds,
            action: 'skipped',
          });
          warnings.push(
            `${input.source}: identity conflict — multiple distinct external IDs (${distinctExtIds.join(', ')}) share domain "${dom}" in the same import batch (skipped)`,
          );
        }
      } else if (distinctExtIds.length === 1 && group.length > 1) {
        // One keyed row + one unkeyed row sharing a domain in the same batch
        const keyed = group.find((g) => Boolean(g.item.ext_id))!;
        for (const g of group) {
          if (g.idx === keyed.idx) continue;
          if (confirmAmbiguous) {
            pushJobItem(txCtx, {
              entityType: 'company',
              action: 'skipped',
              recordId: null,
              sourceRowNumber: g.item.source_row_number ?? null,
              sourceExternalId: g.item.ext_id,
              reasonCode: 'merged_duplicate_in_batch',
              errorMessage: `Merged unkeyed company row sharing domain "${dom}" into keyed row "${keyed.item.ext_id}"`,
              beforeSnapshot: null,
              recordUpdatedAtAfter: null,
            });
            keyed.item = mergeCompany(g.item, keyed.item);
            preparedCompanies[keyed.idx] = keyed.item;
            skippedBatchCoIndices.add(g.idx);
          } else {
            skippedBatchCoIndices.add(g.idx);
            conflicts.push({
              object: 'company',
              reason: 'existing_has_external_id',
              incoming_name: g.item.name ?? undefined,
              incoming_domain: dom,
              source_row_number: g.item.source_row_number ?? undefined,
              matched_ids: [],
              existing_external_ids: [keyed.item.ext_id!],
              action: 'skipped',
            });
            warnings.push(
              `${input.source}: unkeyed company row "${g.item.name ?? dom}" shares domain "${dom}" with keyed row "${keyed.item.ext_id}" in the same batch (skipped)`,
            );
          }
        }
      }
    }

    const coUpdatesById = new Map<
      string,
      { existing: ExistingCompanyRow; company: PreparedCompany; matchReason: string | null }
    >();
    const coInserts: PreparedCompany[] = [];
    const claimedDomainTargets = new Map<string, string>();

    const stageCoUpdate = (existing: ExistingCompanyRow, company: PreparedCompany, matchKey: string) => {
      const matchReason = normalizeMatchReason(matchKey);
      if (existing.domain_norm) {
        companyIdByDomain.set(existing.domain_norm.toLowerCase(), existing.id);
      }
      companyIdByName.set(existing.name.toLowerCase(), existing.id);
      if (existing.ext_id) companyIdByExtId.set(existing.ext_id, existing.id);

      if (dedupeStrategy === 'skip') {
        if (company.ext_id) companyIdByExtId.set(company.ext_id, existing.id);
        if (company.domain_norm) companyIdByDomain.set(company.domain_norm.toLowerCase(), existing.id);
        if (company.name) companyIdByName.set(company.name.toLowerCase(), existing.id);
        companiesSkipped += 1;
        pushJobItem(txCtx, {
          entityType: 'company',
          action: 'skipped',
          recordId: existing.id,
          sourceRowNumber: company.source_row_number ?? null,
          sourceExternalId: company.ext_id ?? existing.ext_id ?? null,
          reasonCode: 'duplicate_skipped',
          errorMessage: `Skipped duplicate company "${company.name ?? company.domain_norm ?? existing.name}" matched existing company ${existing.id} (${matchKey})`,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
          targetUpdatedAt: existing.updated_at ?? null,
          matchReason,
        });
        return;
      }

      if (dedupeStrategy === 'fail') {
        const message = `${input.source}: duplicate company "${company.name ?? company.domain_norm ?? company.ext_id ?? existing.name}" matched existing company ${existing.id} (${matchKey}) under dedupe_strategy=fail`;
        txCtx.dedupeConflicts?.push({
          entity_type: 'company',
          source_row_number: company.source_row_number ?? null,
          source_external_id: company.ext_id ?? null,
          matched_record_id: existing.id,
          match_key: matchKey,
          reason: 'duplicate_record',
          message,
        });
        pushJobItem(txCtx, {
          entityType: 'company',
          action: 'rejected',
          recordId: existing.id,
          sourceRowNumber: company.source_row_number ?? null,
          sourceExternalId: company.ext_id ?? null,
          reasonCode: 'dedupe_conflict',
          errorMessage: message,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
          targetUpdatedAt: existing.updated_at ?? null,
          matchReason,
        });
        return;
      }

      const prev = coUpdatesById.get(existing.id);
      if (prev) {
        pushJobItem(txCtx, {
          entityType: 'company',
          action: 'skipped',
          recordId: existing.id,
          sourceRowNumber: company.source_row_number ?? null,
          sourceExternalId: company.ext_id ?? existing.ext_id ?? null,
          reasonCode: 'merged_duplicate_in_batch',
          errorMessage: `Merged duplicate company update targeting existing company ${existing.id}`,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
          matchReason,
        });
      }
      const merged = !prev
        ? company
        : prev.company.ext_id && !company.ext_id
          ? mergeCompany(company, prev.company)
          : mergeCompany(prev.company, company);
      coUpdatesById.set(existing.id, {
        existing,
        company: merged,
        matchReason: prev?.matchReason ?? matchReason,
      });
      const effectiveDomain = merged.domain_norm ?? existing.domain_norm;
      if (effectiveDomain) {
        claimedDomainTargets.set(effectiveDomain.toLowerCase(), existing.id);
        companyIdByDomain.set(effectiveDomain.toLowerCase(), existing.id);
      }
      companyIdByName.set(existing.name.toLowerCase(), existing.id);
      if (merged.name) companyIdByName.set(merged.name.toLowerCase(), existing.id);
      if (existing.ext_id) companyIdByExtId.set(existing.ext_id, existing.id);
      if (merged.ext_id) companyIdByExtId.set(merged.ext_id, existing.id);
    };

    const companyMovedOffDomain = (row: ExistingCompanyRow): boolean => {
      const staged = coUpdatesById.get(row.id);
      if (!staged) return false;
      const oldDom = row.domain_norm?.toLowerCase() ?? null;
      const nextDom = staged.company.domain_norm?.toLowerCase() ?? oldDom;
      return Boolean(oldDom && nextDom && nextDom !== oldDom);
    };

    const findCompanyDomainCollision = (target: ExistingCompanyRow, incomingDomain: string | null) => {
      if (!incomingDomain) return null;
      const domOwner = existingByDomain.get(incomingDomain);
      const claimedBy = claimedDomainTargets.get(incomingDomain);
      if ((domOwner && domOwner.id !== target.id) || (claimedBy && claimedBy !== target.id)) {
        return {
          domOwner: domOwner && domOwner.id !== target.id ? domOwner : undefined,
          claimedBy: claimedBy && claimedBy !== target.id ? claimedBy : undefined,
        };
      }
      return null;
    };

    // Process existing-keyed rows first, then new-keyed rows, then unkeyed rows so same-batch
    // domain moves via authoritative external ID are visible before resolving freed domains.
    const orderedCoIndices: number[] = [];
    for (let idx = 0; idx < preparedCompanies.length; idx++) {
      if (skippedBatchCoIndices.has(idx)) continue;
      const item = preparedCompanies[idx]!;
      if (item.ext_id && (existingByExtId.get(item.ext_id)?.length ?? 0) > 0) orderedCoIndices.push(idx);
    }
    for (let idx = 0; idx < preparedCompanies.length; idx++) {
      if (skippedBatchCoIndices.has(idx)) continue;
      const item = preparedCompanies[idx]!;
      if (item.ext_id && (existingByExtId.get(item.ext_id)?.length ?? 0) === 0) orderedCoIndices.push(idx);
    }
    for (let idx = 0; idx < preparedCompanies.length; idx++) {
      if (skippedBatchCoIndices.has(idx)) continue;
      const item = preparedCompanies[idx]!;
      if (!item.ext_id) orderedCoIndices.push(idx);
    }

    for (const idx of orderedCoIndices) {
      const c = preparedCompanies[idx]!;

      // 1. Authoritative external ID matching ALWAYS runs BEFORE domain/name matching
      if (c.ext_id) {
        const extMatches = existingByExtId.get(c.ext_id) ?? [];
        if (extMatches.length === 1) {
          const existing = extMatches[0]!;
          const collision = findCompanyDomainCollision(existing, c.domain_norm);
          if (collision) {
            conflicts.push({
              object: 'company',
              reason: 'identity_conflict',
              incoming_name: c.name ?? undefined,
              incoming_domain: c.domain_norm ?? undefined,
              incoming_external_id: c.ext_id,
              source_row_number: c.source_row_number ?? undefined,
              matched_ids: [existing.id, ...(collision.domOwner ? [collision.domOwner.id] : [])],
              existing_external_ids: [
                ...collectExternalIds(extRefKey, existing.external_refs, existing.ext_id),
                ...(collision.domOwner
                  ? collectExternalIds(extRefKey, collision.domOwner.external_refs, collision.domOwner.ext_id)
                  : []),
              ],
              action: 'skipped',
            });
            warnings.push(
              `${input.source}: identity conflict — company external ID "${c.ext_id}" cannot update domain to "${c.domain_norm}" because another company already owns that domain (skipped)`,
            );
            continue;
          }
          stageCoUpdate(existing, c, `external_id:${c.ext_id}`);
          continue;
        }
        if (extMatches.length > 1) {
          if (!confirmAmbiguous) {
            conflicts.push({
              object: 'company',
              reason: 'multiple_external_id_matches',
              incoming_name: c.name ?? undefined,
              incoming_domain: c.domain_norm ?? undefined,
              incoming_external_id: c.ext_id,
              source_row_number: c.source_row_number ?? undefined,
              matched_ids: extMatches.map((r) => r.id),
              existing_external_ids: extMatches.map((r) => r.ext_id).filter((v): v is string => Boolean(v)),
              action: 'skipped',
            });
            warnings.push(
              `${input.source}: company external ID "${c.ext_id}" matched ${extMatches.length} existing companies (skipped)`,
            );
            continue;
          }
          const target = extMatches[0]!;
          const collision = findCompanyDomainCollision(target, c.domain_norm);
          if (collision) {
            conflicts.push({
              object: 'company',
              reason: 'identity_conflict',
              incoming_name: c.name ?? undefined,
              incoming_domain: c.domain_norm ?? undefined,
              incoming_external_id: c.ext_id,
              source_row_number: c.source_row_number ?? undefined,
              matched_ids: [
                ...new Set([
                  ...extMatches.map((r) => r.id),
                  ...(collision.domOwner ? [collision.domOwner.id] : []),
                ]),
              ],
              existing_external_ids: [
                ...new Set([
                  ...extMatches.flatMap((r) => collectExternalIds(extRefKey, r.external_refs, r.ext_id)),
                  ...(collision.domOwner
                    ? collectExternalIds(extRefKey, collision.domOwner.external_refs, collision.domOwner.ext_id)
                    : []),
                ]),
              ],
              action: 'skipped',
            });
            warnings.push(
              `${input.source}: identity conflict — company external ID "${c.ext_id}" matched ${extMatches.length} existing companies and cannot update target company to domain "${c.domain_norm}" because another company already owns or claimed that domain (skipped)`,
            );
            continue;
          }
          conflicts.push({
            object: 'company',
            reason: 'multiple_external_id_matches',
            incoming_name: c.name ?? undefined,
            incoming_domain: c.domain_norm ?? undefined,
            incoming_external_id: c.ext_id,
            source_row_number: c.source_row_number ?? undefined,
            matched_ids: extMatches.map((r) => r.id),
            existing_external_ids: extMatches.map((r) => r.ext_id).filter((v): v is string => Boolean(v)),
            action: 'updated_confirmed',
          });
          warnings.push(
            `${input.source}: company external ID "${c.ext_id}" matched ${extMatches.length} existing companies (updated_confirmed)`,
          );
          stageCoUpdate(target, c, `external_id:${c.ext_id}`);
          continue;
        }

        // Incoming ext_id does NOT match any existing ext_id in PostgreSQL
        if (c.domain_norm) {
          const rawByDom = existingByDomain.get(c.domain_norm);
          const byDom = rawByDom && !companyMovedOffDomain(rawByDom) ? rawByDom : undefined;
          if (byDom) {
            if (byDom.ext_id && byDom.ext_id !== c.ext_id) {
              // NEVER silently overwrite ID 1 with ID 2
              conflicts.push({
                object: 'company',
                reason: 'identity_conflict',
                incoming_name: c.name ?? undefined,
                incoming_domain: c.domain_norm,
                incoming_external_id: c.ext_id,
                source_row_number: c.source_row_number ?? undefined,
                matched_ids: [byDom.id],
                existing_external_ids: collectExternalIds(extRefKey, byDom.external_refs, byDom.ext_id),
                action: 'skipped',
              });
              warnings.push(
                `${input.source}: identity conflict — incoming company external ID "${c.ext_id}" collides with existing company "${byDom.name}" (external ID "${byDom.ext_id}") on domain "${c.domain_norm}" (skipped)`,
              );
              continue;
            }
            if (hasAnyExternalId(extRefKey, byDom.external_refs, byDom.ext_id)) {
              const collision = confirmAmbiguous ? findCompanyDomainCollision(byDom, c.domain_norm) : null;
              const action = confirmAmbiguous && !collision ? 'updated_confirmed' : 'skipped';
              conflicts.push({
                object: 'company',
                reason: 'identity_conflict',
                incoming_name: c.name ?? undefined,
                incoming_domain: c.domain_norm,
                incoming_external_id: c.ext_id,
                source_row_number: c.source_row_number ?? undefined,
                matched_ids: [byDom.id],
                existing_external_ids: collectExternalIds(extRefKey, byDom.external_refs, byDom.ext_id),
                action,
              });
              warnings.push(
                `${input.source}: identity conflict — incoming company external ID "${c.ext_id}" collides with existing externally-keyed company "${byDom.name}" on domain "${c.domain_norm}" (${action})`,
              );
              if (action === 'updated_confirmed') stageCoUpdate(byDom, c, `domain:${c.domain_norm}`);
              continue;
            }
            const collision = findCompanyDomainCollision(byDom, c.domain_norm);
            if (collision) {
              conflicts.push({
                object: 'company',
                reason: 'identity_conflict',
                incoming_name: c.name ?? undefined,
                incoming_domain: c.domain_norm,
                incoming_external_id: c.ext_id,
                source_row_number: c.source_row_number ?? undefined,
                matched_ids: [byDom.id],
                existing_external_ids: [c.ext_id],
                action: 'skipped',
              });
              warnings.push(
                `${input.source}: identity conflict — domain "${c.domain_norm}" already claimed in this batch for external ID "${c.ext_id}" (skipped)`,
              );
              continue;
            }
            // Existing company has no external_refs yet: adopt and attach ext_id
            stageCoUpdate(byDom, c, `domain:${c.domain_norm}`);
            continue;
          }
          if (claimedDomainTargets.has(c.domain_norm)) {
            conflicts.push({
              object: 'company',
              reason: 'identity_conflict',
              incoming_name: c.name ?? undefined,
              incoming_domain: c.domain_norm,
              incoming_external_id: c.ext_id,
              source_row_number: c.source_row_number ?? undefined,
              matched_ids: [],
              existing_external_ids: [c.ext_id],
              action: 'skipped',
            });
            warnings.push(
              `${input.source}: identity conflict — domain "${c.domain_norm}" already claimed in this batch for external ID "${c.ext_id}" (skipped)`,
            );
            continue;
          }
          claimedDomainTargets.set(c.domain_norm, `insert:${c.ext_id}`);
          coInserts.push(c);
          continue;
        }

        if (c.name) {
          coInserts.push(c);
        } else {
          const msg = `${input.source}: skipped company row with external ID "${c.ext_id}" (no existing match and no name/domain)`;
          warnings.push(msg);
          companiesSkipped += 1;
          pushJobItem(txCtx, {
            entityType: 'company',
            action: 'skipped',
            recordId: null,
            sourceRowNumber: c.source_row_number ?? null,
            sourceExternalId: c.ext_id,
            reasonCode: 'missing_required_fields',
            errorMessage: msg,
            beforeSnapshot: null,
            recordUpdatedAtAfter: null,
          });
        }
        continue;
      }

      // 2. Unkeyed incoming company (no ext_id): match by domain, else by unkeyed lowercase name
      if (c.domain_norm) {
        const rawByDom = existingByDomain.get(c.domain_norm);
        const byDom = rawByDom && !companyMovedOffDomain(rawByDom) ? rawByDom : undefined;
        if (byDom) {
          const stagedByKey = coUpdatesById.get(byDom.id);
          if (stagedByKey?.company.ext_id) {
            const action = confirmAmbiguous ? 'updated_confirmed' : 'skipped';
            conflicts.push({
              object: 'company',
              reason: 'existing_has_external_id',
              incoming_name: c.name ?? undefined,
              incoming_domain: c.domain_norm,
              source_row_number: c.source_row_number ?? undefined,
              matched_ids: [byDom.id],
              existing_external_ids: collectExternalIds(extRefKey, byDom.external_refs, stagedByKey.company.ext_id),
              action,
            });
            warnings.push(
              `${input.source}: unkeyed company row "${c.name ?? c.domain_norm}" matched externally-keyed company "${stagedByKey.company.ext_id}" updated in the same batch (${action})`,
            );
            if (confirmAmbiguous) stageCoUpdate(byDom, c, `domain:${c.domain_norm}`);
            continue;
          }
          stageCoUpdate(byDom, c, `domain:${c.domain_norm}`);
          continue;
        }
        if (claimedDomainTargets.has(c.domain_norm)) {
          conflicts.push({
            object: 'company',
            reason: 'identity_conflict',
            incoming_name: c.name ?? undefined,
            incoming_domain: c.domain_norm,
            source_row_number: c.source_row_number ?? undefined,
            matched_ids: [],
            existing_external_ids: [],
            action: 'skipped',
          });
          warnings.push(
            `${input.source}: identity conflict — unkeyed company row "${c.name ?? c.domain_norm}" collides with domain "${c.domain_norm}" already claimed in this batch (skipped)`,
          );
          continue;
        }
        claimedDomainTargets.set(c.domain_norm, `insert:dom:${c.domain_norm}`);
        coInserts.push(c);
        continue;
      }

      const lowerName = (c.name ?? '').toLowerCase();
      const candidates = lowerName ? (existingByLowerName.get(lowerName) ?? []) : [];
      if (candidates.length === 0) {
        if (c.name) {
          coInserts.push(c);
        } else {
          companiesSkipped += 1;
          pushJobItem(txCtx, {
            entityType: 'company',
            action: 'skipped',
            recordId: null,
            sourceRowNumber: c.source_row_number ?? null,
            sourceExternalId: null,
            reasonCode: 'missing_required_fields',
            errorMessage: `${input.source}: skipped company row without name or domain`,
            beforeSnapshot: null,
            recordUpdatedAtAfter: null,
          });
        }
      } else if (candidates.length === 1 && !hasAnyExternalId(extRefKey, candidates[0]!.external_refs, candidates[0]!.ext_id)) {
        stageCoUpdate(candidates[0]!, c, `name:${lowerName}`);
      } else {
        const reason = candidates.length > 1 ? 'multiple_name_matches' : 'existing_has_external_id';
        const action = confirmAmbiguous ? 'updated_confirmed' : 'skipped';
        conflicts.push({
          object: 'company',
          reason,
          incoming_name: c.name ?? undefined,
          source_row_number: c.source_row_number ?? undefined,
          matched_ids: candidates.map((r) => r.id),
          existing_external_ids: candidates.flatMap((r) => collectExternalIds(extRefKey, r.external_refs, r.ext_id)),
          action,
        });
        warnings.push(
          `${input.source}: ambiguous unkeyed company match for "${c.name ?? ''}" (${reason}; ${action})`,
        );
        if (confirmAmbiguous) stageCoUpdate(candidates[0]!, c, `name:${lowerName}`);
      }
    }

    const coUpdates: Array<{
      existing: ExistingCompanyRow;
      company: PreparedCompany;
      matchReason: string | null;
      changedFields: string[];
    }> = [];
    for (const { existing, company, matchReason } of coUpdatesById.values()) {
      const companyLabel = company.name ?? existing.name;
      const existingArrNum = existing.arr_cents !== null ? Number(existing.arr_cents) : 0;
      // Reject currency-only update when persisted company has non-zero ARR to prevent silent minor-unit reinterpretation.
      if (
        !company.has_arr &&
        company.currency &&
        company.currency !== existing.currency &&
        existingArrNum > 0
      ) {
        const msg = `${input.source}: quarantined company "${companyLabel}" — changing currency from ${existing.currency} to ${company.currency} requires an explicit ARR amount (existing arr_cents=${existingArrNum})`;
        warnings.push(msg);
        conflicts.push({
          object: 'company',
          reason: 'CURRENCY_CHANGE_REQUIRES_AMOUNT',
          incoming_name: companyLabel,
          incoming_domain: company.domain_norm ?? existing.domain_norm ?? undefined,
          incoming_external_id: company.ext_id,
          incoming_currency: company.currency,
          message: msg,
          matched_ids: [existing.id],
          existing_external_ids: collectExternalIds(extRefKey, existing.external_refs, existing.ext_id),
          action: 'skipped',
        });
        continue;
      }

      let resolvedArrCents = company.arr_cents;
      const nextCustomFields = { ...company.custom_fields };
      let moneyError: { reason: 'currency_conflict' | 'invalid_amount'; message: string; amount?: string } | null = null;
      const targetCcy = company.currency ?? existing.currency;

      if (company.has_arr && company.raw_arr_text !== null) {
        const reparsed = parseCanonicalMoney({
          rawAmount: company.raw_arr_text,
          rawCurrency: targetCcy,
          numberFormat: input.numberFormat,
          alreadyMinorUnits: company.arr_is_minor_units,
        });
        if (!reparsed.ok || reparsed.minorUnits === undefined) {
          moneyError = {
            reason: reparsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
            message: `${input.source}: company "${companyLabel}" (arr): ${reparsed.error ?? reparsed.warning ?? 'invalid monetary value'}`,
            amount: company.raw_arr_text,
          };
        } else {
          resolvedArrCents = reparsed.minorUnits;
        }
      } else if (company.arr_deferred_error) {
        moneyError = {
          reason: company.arr_deferred_error.reason,
          message: company.arr_deferred_error.message,
          amount: company.arr_deferred_error.amount ?? company.arr_deferred_error.rawAmount,
        };
      }

      if (!moneyError && company.raw_annual_revenue_text !== null) {
        const reparsed = parseCanonicalMoney({
          rawAmount: company.raw_annual_revenue_text,
          rawCurrency: targetCcy,
          numberFormat: input.numberFormat,
        });
        if (!reparsed.ok || reparsed.minorUnits === undefined) {
          moneyError = {
            reason: reparsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
            message: `${input.source}: company "${companyLabel}" (annual_revenue): ${reparsed.error ?? reparsed.warning ?? 'invalid monetary value'}`,
            amount: company.raw_annual_revenue_text,
          };
        } else {
          nextCustomFields.annual_revenue_cents = reparsed.minorUnits;
        }
      } else if (!moneyError && company.annual_revenue_deferred_error) {
        moneyError = {
          reason: company.annual_revenue_deferred_error.reason,
          message: company.annual_revenue_deferred_error.message,
          amount: company.annual_revenue_deferred_error.amount ?? company.annual_revenue_deferred_error.rawAmount,
        };
      }

      if (!moneyError && company.raw_estimated_arr_text !== null) {
        const reparsed = parseCanonicalMoney({
          rawAmount: company.raw_estimated_arr_text,
          rawCurrency: targetCcy,
          numberFormat: input.numberFormat,
        });
        if (!reparsed.ok || reparsed.minorUnits === undefined) {
          moneyError = {
            reason: reparsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
            message: `${input.source}: company "${companyLabel}" (estimated_arr): ${reparsed.error ?? reparsed.warning ?? 'invalid monetary value'}`,
            amount: company.raw_estimated_arr_text,
          };
        } else {
          nextCustomFields.estimated_arr_cents = reparsed.minorUnits;
        }
      } else if (!moneyError && company.estimated_arr_deferred_error) {
        moneyError = {
          reason: company.estimated_arr_deferred_error.reason,
          message: company.estimated_arr_deferred_error.message,
          amount: company.estimated_arr_deferred_error.amount ?? company.estimated_arr_deferred_error.rawAmount,
        };
      }

      if (moneyError) {
        warnings.push(moneyError.message);
        conflicts.push({
          object: 'company',
          reason: moneyError.reason,
          incoming_name: companyLabel,
          incoming_domain: company.domain_norm ?? existing.domain_norm ?? undefined,
          incoming_external_id: company.ext_id,
          incoming_currency: targetCcy,
          incoming_amount: moneyError.amount,
          message: moneyError.message,
          matched_ids: [existing.id],
          existing_external_ids: collectExternalIds(extRefKey, existing.external_refs, existing.ext_id),
          action: 'skipped',
        });
        continue;
      }

      const resolvedCompany: PreparedCompany = {
        ...company,
        arr_cents: resolvedArrCents,
        custom_fields: nextCustomFields,
      };
      const changedFields = computeCompanyChangedFields(existing, resolvedCompany);
      if (changedFields.length === 0) {
        companiesUnchanged += 1;
        pushJobItem(txCtx, {
          entityType: 'company',
          action: 'unchanged',
          recordId: existing.id,
          sourceRowNumber: resolvedCompany.source_row_number ?? null,
          sourceExternalId: resolvedCompany.ext_id ?? existing.ext_id ?? null,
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
      coUpdates.push({
        existing,
        company: resolvedCompany,
        matchReason,
        changedFields,
      });
    }

    const validCoInserts: PreparedCompany[] = [];
    for (const c of coInserts) {
      const companyLabel = c.name ?? c.domain_norm ?? c.ext_id ?? 'unknown';
      const targetCcy = c.currency ?? undefined;
      let resolvedArrCents = c.arr_cents;
      const nextCustomFields = { ...c.custom_fields };
      let moneyError: { reason: 'currency_conflict' | 'invalid_amount'; message: string; amount?: string } | null = null;

      if (c.has_arr && c.raw_arr_text !== null) {
        const reparsed = parseCanonicalMoney({
          rawAmount: c.raw_arr_text,
          rawCurrency: targetCcy,
          numberFormat: input.numberFormat,
          alreadyMinorUnits: c.arr_is_minor_units,
        });
        if (!reparsed.ok || reparsed.minorUnits === undefined) {
          moneyError = {
            reason: reparsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
            message: `${input.source}: company "${companyLabel}" (arr): ${reparsed.error ?? reparsed.warning ?? 'invalid monetary value'}`,
            amount: c.raw_arr_text,
          };
        } else {
          resolvedArrCents = reparsed.minorUnits;
        }
      } else if (c.arr_deferred_error) {
        moneyError = {
          reason: c.arr_deferred_error.reason,
          message: c.arr_deferred_error.message,
          amount: c.arr_deferred_error.amount ?? c.arr_deferred_error.rawAmount,
        };
      }

      if (!moneyError && c.raw_annual_revenue_text !== null) {
        const reparsed = parseCanonicalMoney({
          rawAmount: c.raw_annual_revenue_text,
          rawCurrency: targetCcy,
          numberFormat: input.numberFormat,
        });
        if (!reparsed.ok || reparsed.minorUnits === undefined) {
          moneyError = {
            reason: reparsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
            message: `${input.source}: company "${companyLabel}" (annual_revenue): ${reparsed.error ?? reparsed.warning ?? 'invalid monetary value'}`,
            amount: c.raw_annual_revenue_text,
          };
        } else {
          nextCustomFields.annual_revenue_cents = reparsed.minorUnits;
        }
      } else if (!moneyError && c.annual_revenue_deferred_error) {
        moneyError = {
          reason: c.annual_revenue_deferred_error.reason,
          message: c.annual_revenue_deferred_error.message,
          amount: c.annual_revenue_deferred_error.amount ?? c.annual_revenue_deferred_error.rawAmount,
        };
      }

      if (!moneyError && c.raw_estimated_arr_text !== null) {
        const reparsed = parseCanonicalMoney({
          rawAmount: c.raw_estimated_arr_text,
          rawCurrency: targetCcy,
          numberFormat: input.numberFormat,
        });
        if (!reparsed.ok || reparsed.minorUnits === undefined) {
          moneyError = {
            reason: reparsed.errorCode === 'CURRENCY_CONFLICT' ? 'currency_conflict' : 'invalid_amount',
            message: `${input.source}: company "${companyLabel}" (estimated_arr): ${reparsed.error ?? reparsed.warning ?? 'invalid monetary value'}`,
            amount: c.raw_estimated_arr_text,
          };
        } else {
          nextCustomFields.estimated_arr_cents = reparsed.minorUnits;
        }
      } else if (!moneyError && c.estimated_arr_deferred_error) {
        moneyError = {
          reason: c.estimated_arr_deferred_error.reason,
          message: c.estimated_arr_deferred_error.message,
          amount: c.estimated_arr_deferred_error.amount ?? c.estimated_arr_deferred_error.rawAmount,
        };
      }

      if (moneyError) {
        warnings.push(moneyError.message);
        conflicts.push({
          object: 'company',
          reason: moneyError.reason,
          incoming_name: c.name ?? undefined,
          incoming_domain: c.domain_norm ?? undefined,
          incoming_external_id: c.ext_id,
          incoming_currency: c.currency ?? 'USD',
          incoming_amount: moneyError.amount,
          message: moneyError.message,
          matched_ids: [],
          existing_external_ids: [],
          action: 'skipped',
        });
        continue;
      }
      validCoInserts.push({
        ...c,
        arr_cents: resolvedArrCents,
        custom_fields: nextCustomFields,
      });
    }

    companiesUpdated = coUpdates.length;
    companiesCreated = validCoInserts.length;

    if (dryRun) {
      for (const x of coUpdates) {
        pushPlanDisposition(txCtx, {
          entityType: 'company',
          action: 'updated',
          sourceRowNumber: x.company.source_row_number ?? null,
          sourceExternalId: x.company.ext_id ?? x.existing.ext_id ?? null,
          targetRecordId: x.existing.id,
          targetUpdatedAt: x.existing.updated_at ?? null,
          reasonCode: null,
          matchReason: x.matchReason,
          changedFields: x.changedFields,
        });
      }
      validCoInserts.forEach((c, idx) => {
        const key = `dry_co:${idx}`;
        if (c.domain_norm) dryCompanyKeyByDomain.set(c.domain_norm.toLowerCase(), key);
        if (c.name) dryCompanyKeyByName.set(c.name.toLowerCase(), key);
        if (c.ext_id) dryCompanyKeyByExtId.set(c.ext_id, key);
        pushPlanDisposition(txCtx, {
          entityType: 'company',
          action: 'created',
          sourceRowNumber: c.source_row_number ?? null,
          sourceExternalId: c.ext_id ?? null,
          targetRecordId: null,
          targetUpdatedAt: null,
          reasonCode: null,
          matchReason: 'new_record',
        });
      });
    } else {
      if (coUpdates.length > 0) {
        const res = await client.query<{
          id: string;
          name: string;
          domain_norm: string | null;
          industry: string | null;
          arr_cents: string | null;
          currency: string;
          lifecycle_stage: string;
          ext_id: string | null;
          updated_at: string;
        }>(
          `UPDATE public.crm_companies AS co
           SET name = COALESCE(NULLIF(u.name, ''), co.name),
               domain_norm = COALESCE(u.domain_norm, co.domain_norm),
               industry = COALESCE(u.industry, co.industry),
               arr_cents = COALESCE(u.arr_cents, co.arr_cents),
               currency = COALESCE(u.currency, co.currency),
               owner_id = COALESCE(u.owner_id, co.owner_id),
               lifecycle_stage = COALESCE(u.lifecycle_stage, co.lifecycle_stage),
               external_refs = co.external_refs || u.external_refs,
               custom_fields = co.custom_fields || u.custom_fields,
               updated_at = now()
           FROM unnest(
             $1::uuid[], $2::text[], $3::text[], $4::text[], $5::bigint[], $6::text[], $7::text[], $8::jsonb[], $9::jsonb[], $11::text[]
           ) AS u(id, name, domain_norm, industry, arr_cents, currency, lifecycle_stage, external_refs, custom_fields, owner_id)
           WHERE co.id = u.id
           RETURNING co.id, co.name, co.domain_norm, co.industry, co.arr_cents::text, co.currency, co.lifecycle_stage, co.external_refs->>$10 AS ext_id, co.updated_at::text`,
          [
            coUpdates.map((x) => x.existing.id),
            coUpdates.map((x) => x.company.name),
            coUpdates.map((x) => x.company.domain_norm),
            coUpdates.map((x) => x.company.industry),
            coUpdates.map((x) => x.company.arr_cents),
            coUpdates.map((x) => x.company.currency),
            coUpdates.map((x) => x.company.lifecycle_stage),
            coUpdates.map((x) => JSON.stringify(x.company.external_refs)),
            coUpdates.map((x) => JSON.stringify(x.company.custom_fields)),
            extRefKey,
            coUpdates.map((x) => x.company.owner_id),
          ],
        );
        const afterById = new Map(res.rows.map((r) => [r.id, r]));
        for (const x of coUpdates) {
          const after = afterById.get(x.existing.id);
          if (!after) continue;
          if (after.domain_norm) companyIdByDomain.set(after.domain_norm.toLowerCase(), after.id);
          if (after.ext_id) companyIdByExtId.set(after.ext_id, after.id);
          companyIdByName.set(after.name.toLowerCase(), after.id);
          pushJobItem(txCtx, {
            entityType: 'company',
            action: 'updated',
            recordId: after.id,
            sourceRowNumber: x.company.source_row_number ?? null,
            sourceExternalId: x.company.ext_id ?? after.ext_id ?? null,
            reasonCode: null,
            errorMessage: null,
            beforeSnapshot: {
              name: x.existing.name,
              domain_norm: x.existing.domain_norm,
              industry: x.existing.industry,
              arr_cents: x.existing.arr_cents !== null ? Number(x.existing.arr_cents) : null,
              currency: x.existing.currency,
              owner_id: x.existing.owner_id ?? null,
              lifecycle_stage: x.existing.lifecycle_stage,
              external_refs: x.existing.external_refs ?? {},
              custom_fields: x.existing.custom_fields ?? {},
            },
            recordUpdatedAtAfter: after.updated_at,
          });
          auditObjSlugs.push('company');
          auditRecIds.push(after.id);
          auditActions.push('record.updated');
          auditChanges.push(
            JSON.stringify({
              import_batch_id: importBatchId,
              migration_source: input.source,
              before: {
                name: x.existing.name,
                domain_norm: x.existing.domain_norm,
                industry: x.existing.industry,
                arr_cents: x.existing.arr_cents !== null ? Number(x.existing.arr_cents) : null,
                currency: x.existing.currency,
                lifecycle_stage: x.existing.lifecycle_stage,
              },
              after: {
                name: after.name,
                domain_norm: after.domain_norm,
                industry: after.industry,
                arr_cents: after.arr_cents !== null ? Number(after.arr_cents) : null,
                currency: after.currency,
                lifecycle_stage: after.lifecycle_stage,
              },
            }),
          );
        }
      }

      const domainInserts = validCoInserts.filter((c) => Boolean(c.domain_norm));
      const noDomainInserts = validCoInserts.filter((c) => !c.domain_norm);
      assertNetNewQuota(txCtx, domainInserts.length + noDomainInserts.length);

      if (domainInserts.length > 0) {
        const res = await client.query<{
          id: string;
          name: string;
          domain_norm: string;
          industry: string | null;
          arr_cents: string | null;
          currency: string;
          lifecycle_stage: string;
          ext_id: string | null;
          inserted: boolean;
          updated_at: string;
        }>(
          `INSERT INTO public.crm_companies
            (org_id, name, domain_norm, industry, arr_cents, currency, owner_id, visibility_scope, lifecycle_stage, external_refs, custom_fields)
           SELECT $1, u.name, u.domain_norm, u.industry, u.arr_cents, u.currency, u.owner_id, 'org', u.lifecycle_stage, u.external_refs, u.custom_fields
           FROM unnest(
             $2::text[], $3::text[], $4::text[], $5::bigint[], $6::text[], $7::text[], $8::text[], $9::jsonb[], $10::jsonb[]
           ) AS u(name, domain_norm, industry, arr_cents, currency, owner_id, lifecycle_stage, external_refs, custom_fields)
           ON CONFLICT (org_id, domain_norm) WHERE domain_norm IS NOT NULL AND archived_at IS NULL
           DO UPDATE SET
             industry = COALESCE(EXCLUDED.industry, public.crm_companies.industry),
             arr_cents = COALESCE(EXCLUDED.arr_cents, public.crm_companies.arr_cents),
             external_refs = public.crm_companies.external_refs || EXCLUDED.external_refs,
             custom_fields = public.crm_companies.custom_fields || EXCLUDED.custom_fields,
             updated_at = now()
           RETURNING id, name, domain_norm, industry, arr_cents::text, currency, lifecycle_stage, external_refs->>$11 AS ext_id, (xmax = 0) AS inserted, updated_at::text`,
          [
            ctx.orgId,
            domainInserts.map((c) => c.name ?? c.domain_norm ?? 'Untitled Company'),
            domainInserts.map((c) => c.domain_norm!),
            domainInserts.map((c) => c.industry),
            domainInserts.map((c) => c.arr_cents),
            domainInserts.map((c) => c.currency ?? 'USD'),
            domainInserts.map((c) => c.owner_id ?? migCtx.actorId),
            domainInserts.map((c) => c.lifecycle_stage ?? 'prospect'),
            domainInserts.map((c) => JSON.stringify(c.external_refs)),
            domainInserts.map((c) => JSON.stringify(c.custom_fields)),
            extRefKey,
          ],
        );
        const domainInsertByDomain = new Map(
          domainInserts.map((c) => [c.domain_norm!.toLowerCase(), c]),
        );
        for (const r of res.rows) {
          if (r.inserted) txCtx.netInsertedRecords += 1;
          companyIdByDomain.set(r.domain_norm.toLowerCase(), r.id);
          if (r.ext_id) companyIdByExtId.set(r.ext_id, r.id);
          companyIdByName.set(r.name.toLowerCase(), r.id);
          const srcCo = domainInsertByDomain.get(r.domain_norm.toLowerCase());
          pushJobItem(txCtx, {
            entityType: 'company',
            action: r.inserted ? 'created' : 'updated',
            recordId: r.id,
            sourceRowNumber: srcCo?.source_row_number ?? null,
            sourceExternalId: r.ext_id ?? srcCo?.ext_id ?? null,
            reasonCode: null,
            errorMessage: null,
            beforeSnapshot: null,
            recordUpdatedAtAfter: r.updated_at,
          });
          auditObjSlugs.push('company');
          auditRecIds.push(r.id);
          auditActions.push(r.inserted ? 'record.created' : 'record.updated');
          auditChanges.push(
            JSON.stringify({
              import_batch_id: importBatchId,
              migration_source: input.source,
              before: null,
              after: {
                name: r.name,
                domain_norm: r.domain_norm,
                industry: r.industry,
                arr_cents: r.arr_cents !== null ? Number(r.arr_cents) : null,
                currency: r.currency,
                lifecycle_stage: r.lifecycle_stage,
              },
            }),
          );
        }
      }

      if (noDomainInserts.length > 0) {
        const res = await client.query<{
          id: string;
          name: string;
          industry: string | null;
          arr_cents: string | null;
          currency: string;
          lifecycle_stage: string;
          ext_id: string | null;
          updated_at: string;
        }>(
          `INSERT INTO public.crm_companies
            (org_id, name, domain_norm, industry, arr_cents, currency, owner_id, visibility_scope, lifecycle_stage, external_refs, custom_fields)
           SELECT $1, u.name, NULL, u.industry, u.arr_cents, u.currency, u.owner_id, 'org', u.lifecycle_stage, u.external_refs, u.custom_fields
           FROM unnest(
             $2::text[], $3::text[], $4::bigint[], $5::text[], $6::text[], $7::text[], $8::jsonb[], $9::jsonb[]
           ) AS u(name, industry, arr_cents, currency, owner_id, lifecycle_stage, external_refs, custom_fields)
           RETURNING id, name, industry, arr_cents::text, currency, lifecycle_stage, external_refs->>$10 AS ext_id, updated_at::text`,
          [
            ctx.orgId,
            noDomainInserts.map((c) => c.name ?? 'Untitled Company'),
            noDomainInserts.map((c) => c.industry),
            noDomainInserts.map((c) => c.arr_cents),
            noDomainInserts.map((c) => c.currency ?? 'USD'),
            noDomainInserts.map((c) => c.owner_id ?? migCtx.actorId),
            noDomainInserts.map((c) => c.lifecycle_stage ?? 'prospect'),
            noDomainInserts.map((c) => JSON.stringify(c.external_refs)),
            noDomainInserts.map((c) => JSON.stringify(c.custom_fields)),
            extRefKey,
          ],
        );
        res.rows.forEach((r, idx) => {
          txCtx.netInsertedRecords += 1;
          companyIdByName.set(r.name.toLowerCase(), r.id);
          if (r.ext_id) companyIdByExtId.set(r.ext_id, r.id);
          const srcCo = noDomainInserts[idx];
          pushJobItem(txCtx, {
            entityType: 'company',
            action: 'created',
            recordId: r.id,
            sourceRowNumber: srcCo?.source_row_number ?? null,
            sourceExternalId: r.ext_id ?? srcCo?.ext_id ?? null,
            reasonCode: null,
            errorMessage: null,
            beforeSnapshot: null,
            recordUpdatedAtAfter: r.updated_at,
          });
          auditObjSlugs.push('company');
          auditRecIds.push(r.id);
          auditActions.push('record.created');
          auditChanges.push(
            JSON.stringify({
              import_batch_id: importBatchId,
              migration_source: input.source,
              before: null,
              after: {
                name: r.name,
                domain_norm: null,
                industry: r.industry,
                arr_cents: r.arr_cents !== null ? Number(r.arr_cents) : null,
                currency: r.currency,
                lifecycle_stage: r.lifecycle_stage,
              },
            }),
          );
        });
      }
    }
  }

  const missingCompanyDomains = new Set<string>();
  const missingCompanyNames = new Set<string>();
  const missingCompanyExtIds = new Set<string>();
  for (const p of bundle.people) {
    for (const cid of asStringList(p.associated_company_ids)) {
      if (!companyIdByExtId.has(cid)) missingCompanyExtIds.add(cid);
    }
    const dom = normalizeDomain(p.company_domain);
    if (dom && !companyIdByDomain.has(dom)) missingCompanyDomains.add(dom);
    const email = normalizeEmail(p.primary_email_norm);
    const emailDom = email ? normalizeDomain(email.split('@')[1]) : null;
    if (emailDom && !companyIdByDomain.has(emailDom)) missingCompanyDomains.add(emailDom);
    if (typeof p.company_name === 'string' && p.company_name.trim()) {
      const lower = p.company_name.trim().toLowerCase();
      if (!companyIdByName.has(lower)) missingCompanyNames.add(lower);
    }
  }
  for (const d of bundle.deals) {
    for (const cid of asStringList(d.associated_company_ids)) {
      if (!companyIdByExtId.has(cid)) missingCompanyExtIds.add(cid);
    }
    const dom = normalizeDomain(d.company_domain);
    if (dom && !companyIdByDomain.has(dom)) missingCompanyDomains.add(dom);
    if (typeof d.company_name === 'string' && d.company_name.trim()) {
      const lower = d.company_name.trim().toLowerCase();
      if (!companyIdByName.has(lower)) missingCompanyNames.add(lower);
    }
  }
  const jobWideGuards = txCtx.jobWideGuards ?? null;
  if (jobWideGuards) {
    const collectCompanyRef = (ref: {
      associated_company_ids?: readonly string[];
      company_domain?: string | null;
      company_name?: string | null;
      primary_email_norm?: string | null;
    }) => {
      for (const cid of ref.associated_company_ids ?? []) {
        if (cid && !companyIdByExtId.has(cid)) missingCompanyExtIds.add(cid);
      }
      const dom = normalizeDomain(ref.company_domain);
      if (dom && !companyIdByDomain.has(dom)) missingCompanyDomains.add(dom);
      const email = normalizeEmail(ref.primary_email_norm);
      const emailDom = email ? normalizeDomain(email.split('@')[1]) : null;
      if (emailDom && !companyIdByDomain.has(emailDom)) missingCompanyDomains.add(emailDom);
      if (typeof ref.company_name === 'string' && ref.company_name.trim()) {
        const lower = ref.company_name.trim().toLowerCase();
        if (!companyIdByName.has(lower)) missingCompanyNames.add(lower);
      }
    };
    if (bundle.people.length > 0) {
      for (const guard of Object.values(jobWideGuards.crossChunkPersonKeys)) {
        collectCompanyRef(guard);
        for (const row of guard.company_assoc_rows ?? []) {
          collectCompanyRef(row);
        }
      }
    }
    if (bundle.deals.length > 0) {
      for (const guard of Object.values(jobWideGuards.crossChunkCompatibleDeals)) {
        collectCompanyRef(guard);
        for (const row of guard.assoc_rows ?? []) {
          collectCompanyRef(row);
        }
      }
    }
  }
  if (missingCompanyDomains.size > 0 || missingCompanyNames.size > 0 || missingCompanyExtIds.size > 0) {
    const existingCos = await client.query<{
      id: string;
      name: string;
      domain_norm: string | null;
      ext_id: string | null;
    }>(
      `SELECT id, name, domain_norm, external_refs->>$4 AS ext_id
       FROM public.crm_companies
       WHERE archived_at IS NULL
         AND (
           (cardinality($1::text[]) > 0 AND domain_norm = ANY($1::text[]))
           OR (cardinality($2::text[]) > 0 AND lower(name) = ANY($2::text[]))
           OR (cardinality($3::text[]) > 0 AND external_refs->>$4 = ANY($3::text[]))
         )
       ORDER BY created_at ASC`,
      [[...missingCompanyDomains], [...missingCompanyNames], [...missingCompanyExtIds], extRefKey],
    );
    for (const r of existingCos.rows) {
      if (r.domain_norm) {
        const dom = r.domain_norm.toLowerCase();
        if (!companyIdByDomain.has(dom)) companyIdByDomain.set(dom, r.id);
      }
      if (r.ext_id && !companyIdByExtId.has(r.ext_id)) {
        companyIdByExtId.set(r.ext_id, r.id);
      }
      const lower = r.name.toLowerCase();
      if (!companyIdByName.has(lower)) companyIdByName.set(lower, r.id);
    }
  }

  return { companiesCreated, companiesUpdated, companiesUnchanged, companiesSkipped };
}
