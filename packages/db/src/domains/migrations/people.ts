import {
  normalizeDomain,
  normalizeEmail,
  type MigrationConsentState,
} from '@archwayai/crm-contracts';
import {
  extractPersonEmailIdentities,
  findSuppressedEmailsTx,
  recordEmailSuppressionsTx,
  suppressAllPersonEmailsTx,
  syncContactEmailIdentitiesTx,
  type ContactEmailIdentitySyncEntry,
} from '../../suppressions.js';
import {
  asStringList,
  assertNetNewQuota,
  collectExternalIds,
  hasAnyExternalId,
  listChangedJsonObjectKeys,
  mergeObj,
  mergeUniqueIds,
  normalizeMatchReason,
  pushJobItem,
  pushOrphanedAssociation,
  pushPlanDisposition,
  queueSecondaryLink,
  withExternalRefsInCustomFields,
} from './helpers.js';
import type {
  ExistingPersonRow,
  MigrationJobItemRecordInput,
  MigrationTxContext,
  PreparedPerson,
} from './types.js';

function mergeConsentInBatch(
  a: MigrationConsentState | null,
  b: MigrationConsentState | null,
): MigrationConsentState | null {
  if (a === 'withdrawn' || b === 'withdrawn') return 'withdrawn';
  return b ?? a;
}

function mergeIdentitySourceColumns(
  a: Record<string, string> | undefined,
  b: Record<string, string> | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (a) {
    for (const [k, v] of Object.entries(a)) {
      if (k && v) out[k] = v;
    }
  }
  if (b) {
    for (const [k, v] of Object.entries(b)) {
      if (k && v && !(k in out)) out[k] = v;
    }
  }
  return out;
}

function personIdentityMeta(p: PreparedPerson): {
  identitySourceColumns?: Record<string, string>;
  sourceColumn: string | null;
} {
  const hasCols = Object.keys(p.identity_source_columns).length > 0;
  return {
    ...(hasCols ? { identitySourceColumns: p.identity_source_columns } : {}),
    sourceColumn: p.primary_email_norm ? (p.identity_source_columns[p.primary_email_norm] ?? null) : null,
  };
}

function extractIdentitySourceColumns(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' && v.trim()) out[k.toLowerCase()] = v.trim();
  }
  return out;
}

function mergePerson(prev: PreparedPerson, next: PreparedPerson): PreparedPerson {
  const mergedPrimary = next.primary_email_norm ?? prev.primary_email_norm;
  const mergedIdentities = extractPersonEmailIdentities({
    primary_email_norm: mergedPrimary,
    emails_json: [...prev.emails_json, ...next.emails_json],
    custom_fields: prev.custom_fields,
    extraEmails: [
      ...(prev.primary_email_norm ? [prev.primary_email_norm] : []),
      ...(next.primary_email_norm ? [next.primary_email_norm] : []),
      ...extractPersonEmailIdentities({ custom_fields: next.custom_fields }).allEmails,
    ],
  });
  const mergedCustomFields: Record<string, unknown> = {
    ...mergeObj(prev.custom_fields, next.custom_fields),
    ...(prev.custom_fields.external_refs || next.custom_fields.external_refs
      ? { external_refs: mergeObj(prev.custom_fields.external_refs, next.custom_fields.external_refs) }
      : {}),
  };
  if (mergedIdentities.secondaryEmails.length > 0) {
    mergedCustomFields.secondary_emails = mergedIdentities.secondaryEmails;
  }
  return {
    source_row_number: prev.source_row_number ?? next.source_row_number ?? null,
    first_name: next.first_name ?? prev.first_name,
    last_name: next.last_name ?? prev.last_name,
    primary_email_norm: mergedPrimary,
    emails_json: mergedIdentities.allEmails,
    identity_source_columns: mergeIdentitySourceColumns(
      prev.identity_source_columns,
      next.identity_source_columns,
    ),
    phones_json: mergeUniqueIds(prev.phones_json, next.phones_json),
    title: next.title ?? prev.title,
    explicitCompanyId: next.explicitCompanyId ?? prev.explicitCompanyId,
    fallbackCompanyId: next.fallbackCompanyId ?? prev.fallbackCompanyId,
    secondaryCompanyIds: mergeUniqueIds(prev.secondaryCompanyIds, next.secondaryCompanyIds),
    owner_id: next.owner_id ?? prev.owner_id,
    owner_ref: next.owner_ref ?? prev.owner_ref ?? null,
    ext_id: next.ext_id ?? prev.ext_id,
    consent_state: mergeConsentInBatch(prev.consent_state, next.consent_state),
    custom_fields: mergedCustomFields,
  };
}

function computePersonChangedFields(
  existing: ExistingPersonRow,
  incoming: PreparedPerson,
  nextCompanyId: string | null,
  nextConsentParam: MigrationConsentState | null,
): string[] {
  const changed: string[] = [];
  if (incoming.first_name !== null && incoming.first_name !== existing.first_name) changed.push('first_name');
  if (incoming.last_name !== null && incoming.last_name !== existing.last_name) changed.push('last_name');
  if (incoming.primary_email_norm !== null && incoming.primary_email_norm !== existing.primary_email_norm) {
    changed.push('primary_email_norm');
  }
  if (incoming.title !== null && incoming.title !== existing.title) changed.push('title');
  if (nextCompanyId !== null && nextCompanyId !== existing.company_id) changed.push('company_id');
  if (incoming.owner_id !== null && incoming.owner_id !== (existing.owner_id ?? null)) changed.push('owner_id');
  if (nextConsentParam !== null && nextConsentParam !== existing.consent_state) changed.push('consent_state');
  const existingEmails = new Set(
    (Array.isArray(existing.emails_json) ? existing.emails_json : [])
      .map((e) => (typeof e === 'string' ? e.trim().toLowerCase() : ''))
      .filter(Boolean),
  );
  if (existing.primary_email_norm) existingEmails.add(existing.primary_email_norm.toLowerCase());
  if (incoming.emails_json.some((em) => !existingEmails.has(em.toLowerCase()))) {
    changed.push('emails_json');
  }
  const existingPhones = new Set(
    (Array.isArray(existing.phones_json) ? existing.phones_json : [])
      .map((ph) => (typeof ph === 'string' ? ph.trim() : ''))
      .filter(Boolean),
  );
  if (incoming.phones_json.some((ph) => ph.trim() && !existingPhones.has(ph.trim()))) {
    changed.push('phones_json');
  }
  for (const key of listChangedJsonObjectKeys(existing.custom_fields, incoming.custom_fields)) {
    changed.push(`custom_fields.${key}`);
  }
  if (incoming.secondaryCompanyIds.some((cid) => cid !== (nextCompanyId ?? existing.company_id))) {
    changed.push('secondary_company_links');
  }
  return changed;
}

function resolvePersonConsentEffect(
  existingConsent: MigrationConsentState | null,
  effectiveConsent: MigrationConsentState,
  nextConsentParam: MigrationConsentState | null,
): string | null {
  if (existingConsent === 'withdrawn') {
    return 'preserved_withdrawn';
  }
  if (effectiveConsent === 'withdrawn') {
    return 'withdrawn_suppressed';
  }
  if (nextConsentParam === 'granted' || (existingConsent === null && effectiveConsent === 'granted')) {
    return 'granted';
  }
  return null;
}

export async function migratePeopleTx(txCtx: MigrationTxContext): Promise<{
  peopleCreated: number;
  peopleUpdated: number;
  peopleUnchanged: number;
  peopleSkipped: number;
  suppressedContacts: number;
  suppressedEmails: string[];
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
    dryCompanyKeyByExtId,
    personIdByEmail,
    personIdByExtId,
    dryPersonKeyByEmail,
    dryPersonKeyByExtId,
    auditObjSlugs,
    auditRecIds,
    auditActions,
    auditChanges,
  } = txCtx;
  const dedupeStrategy = txCtx.dedupeStrategy ?? input.dedupeStrategy ?? 'update';

  // Consent-first pre-scan BEFORE duplicate/conflict resolution: collect all withdrawal
  // evidence across ALL incoming rows (plus job-wide cross-chunk guards when committing
  // partial chunks) so duplicate/identity conflicts or chunk boundaries never drop opt-outs.
  const jobWideGuards = txCtx.jobWideGuards ?? null;
  const batchWithdrawnEmails = new Set<string>(jobWideGuards?.withdrawnEmails ?? []);
  const batchWithdrawnExtIds = new Set<string>(jobWideGuards?.withdrawnPersonExtIds ?? []);
  const batchNonWithdrawnEmails = new Set<string>();
  const batchExtIdsByEmail = new Map<string, Set<string>>();
  const chunkEmailsSeen = new Set<string>();
  for (const p of bundle.people) {
    const preIdentities = extractPersonEmailIdentities({
      primary_email_norm: p.primary_email_norm,
      emails_json: p.emails_json,
      custom_fields: p.custom_fields,
    });
    const preRefs = mergeObj(p.external_refs, undefined);
    const preExtId =
      typeof preRefs[extRefKey] === 'string' && preRefs[extRefKey].trim()
        ? preRefs[extRefKey].trim()
        : null;
    for (const em of preIdentities.allEmails) {
      chunkEmailsSeen.add(em);
      if (preExtId) {
        const set = batchExtIdsByEmail.get(em) ?? new Set<string>();
        set.add(preExtId);
        batchExtIdsByEmail.set(em, set);
      }
      if (p.consent_state === 'withdrawn') {
        batchWithdrawnEmails.add(em);
      } else if (p.consent_state === 'granted' || p.consent_not_opted_out === true) {
        batchNonWithdrawnEmails.add(em);
      }
    }
    if (p.consent_state === 'withdrawn' && preExtId) {
      batchWithdrawnExtIds.add(preExtId);
    }
  }

  const batchConflictWithdrawnEmails = new Set<string>();
  const batchConflictWithdrawnExtIds = new Set<string>();
  const emittedGuardConflictKeys = new Set<string>();
  if (jobWideGuards) {
    for (const [email, guardConflict] of Object.entries(jobWideGuards.consentConflictEmails)) {
      if (!chunkEmailsSeen.has(email)) continue;
      batchConflictWithdrawnEmails.add(email);
      batchWithdrawnEmails.add(email);
      const cKey = `consent:${email}`;
      if (!emittedGuardConflictKeys.has(cKey)) {
        emittedGuardConflictKeys.add(cKey);
        const clone = { ...guardConflict };
        txCtx.preRecordedConflictJobItems?.add(clone);
        conflicts.push(clone);
        if (clone.message) warnings.push(clone.message);
      }
    }
  }
  for (const email of [...batchWithdrawnEmails].sort()) {
    if (batchNonWithdrawnEmails.has(email) && !batchConflictWithdrawnEmails.has(email)) {
      batchConflictWithdrawnEmails.add(email);
      const extIds = [...(batchExtIdsByEmail.get(email) ?? [])].sort();
      const msg = `${input.source}: consent conflict for "${email}" — withdrawal wins fail-closed over conflicting non-withdrawn row (CONSENT_WITHDRAWN_CONFLICT)`;
      conflicts.push({
        object: 'person',
        reason: 'consent_conflict',
        code: 'CONSENT_WITHDRAWN_CONFLICT',
        incoming_email: email,
        message: msg,
        proposed_resolution: `Honor opt-out withdrawal for "${email}" and remove contradictory non-withdrawn rows before re-importing.`,
        matched_ids: [],
        existing_external_ids: extIds,
        action: 'skipped',
      });
      warnings.push(msg);
    }
  }

  const dedupedPeople = new Map<string, PreparedPerson>();
  for (const p of bundle.people) {
    const identities = extractPersonEmailIdentities({
      primary_email_norm: p.primary_email_norm,
      emails_json: p.emails_json,
      custom_fields: p.custom_fields,
    });
    const email = identities.primaryEmail;
    const refs = mergeObj(p.external_refs, undefined);
    const extId = typeof refs[extRefKey] === 'string' && refs[extRefKey].trim() ? refs[extRefKey].trim() : null;
    if (!email && !extId) {
      pushJobItem(txCtx, {
        entityType: 'person',
        action: 'skipped',
        recordId: null,
        sourceRowNumber: typeof p.source_row_number === 'number' ? p.source_row_number : null,
        sourceExternalId: null,
        reasonCode: 'missing_identity_key',
        errorMessage: `${input.source}: skipped contact row without email or external ID`,
        beforeSnapshot: null,
        recordUpdatedAtAfter: null,
      });
      continue;
    }

    const assocCompanyIds = asStringList(p.associated_company_ids);
    const resolvedAssocCompanyIds: string[] = [];
    const unresolvedAssocCompanyIds: string[] = [];
    for (const cid of assocCompanyIds) {
      const foundId = companyIdByExtId.get(cid);
      if (foundId) {
        if (!resolvedAssocCompanyIds.includes(foundId)) resolvedAssocCompanyIds.push(foundId);
      } else if (!dryCompanyKeyByExtId.has(cid)) {
        unresolvedAssocCompanyIds.push(cid);
      }
    }
    const assocCompanyId = resolvedAssocCompanyIds[0];
    const secondaryCompanyIds = resolvedAssocCompanyIds.slice(1);
    if (unresolvedAssocCompanyIds.length > 0) {
      warnings.push(
        `${input.source}: unresolved associated company ID(s) "${unresolvedAssocCompanyIds.join(', ')}" for contact "${email ?? extId}" (additional_associations_unlinked=${unresolvedAssocCompanyIds.length})`,
      );
      for (const unresolvedCid of unresolvedAssocCompanyIds) {
        pushOrphanedAssociation(txCtx, {
          entity_type: 'person',
          source_row_number: typeof p.source_row_number === 'number' ? p.source_row_number : null,
          source_external_id: extId,
          target_entity_type: 'company',
          target_ref: unresolvedCid,
          reason: `Unresolved associated company ID "${unresolvedCid}" on contact "${email ?? extId ?? 'unknown'}"`,
        });
      }
    }

    const emailDom = email ? normalizeDomain(email.split('@')[1]) : null;
    const compDom = normalizeDomain(p.company_domain);
    const explicitCompanyId =
      assocCompanyId ??
      (compDom ? companyIdByDomain.get(compDom) : undefined) ??
      (typeof p.company_name === 'string' ? companyIdByName.get(p.company_name.trim().toLowerCase()) : undefined) ??
      null;
    const fallbackCompanyId = emailDom ? (companyIdByDomain.get(emailDom) ?? null) : null;
    const customFields = withExternalRefsInCustomFields(p.custom_fields, p.external_refs);
    if (identities.secondaryEmails.length > 0) {
      customFields.secondary_emails = identities.secondaryEmails;
    }
    if (typeof p.lifecycle_stage === 'string' && p.lifecycle_stage.trim()) {
      customFields.lifecycle_stage = p.lifecycle_stage.trim();
    }
    if (typeof p.lead_status === 'string' && p.lead_status.trim()) {
      customFields.lead_status = p.lead_status.trim();
    }
    if (typeof p.source_owner_id === 'string' && p.source_owner_id.trim()) {
      customFields.source_owner_id = p.source_owner_id.trim();
    }
    const ownerRef =
      typeof p.owner_ref === 'string' && p.owner_ref.trim()
        ? p.owner_ref.trim()
        : typeof p.source_owner_id === 'string' && p.source_owner_id.trim()
          ? p.source_owner_id.trim()
          : null;
    if (ownerRef) {
      customFields.owner_ref = ownerRef;
    }
    const phonesJson = mergeUniqueIds([], asStringList(p.phones_json));
    const consentVal: MigrationConsentState | null =
      p.consent_state === 'withdrawn' || p.consent_state === 'granted' || p.consent_state === 'unknown'
        ? p.consent_state
        : null;
    const item: PreparedPerson = {
      source_row_number: typeof p.source_row_number === 'number' ? p.source_row_number : null,
      first_name: typeof p.first_name === 'string' && p.first_name.trim() ? p.first_name.trim() : null,
      last_name: typeof p.last_name === 'string' && p.last_name.trim() ? p.last_name.trim() : null,
      primary_email_norm: email ?? null,
      emails_json: identities.allEmails,
      identity_source_columns: extractIdentitySourceColumns(p.identity_source_columns),
      phones_json: phonesJson,
      title: typeof p.title === 'string' && p.title.trim() ? p.title.trim() : null,
      explicitCompanyId,
      fallbackCompanyId,
      secondaryCompanyIds,
      owner_id: typeof p.owner_id === 'string' && p.owner_id.trim() ? p.owner_id.trim() : null,
      owner_ref: ownerRef,
      ext_id: extId,
      consent_state: consentVal,
      custom_fields: customFields,
    };

    const rowChunkIdx =
      item.source_row_number !== null && txCtx.resolveRowOrigin
        ? txCtx.resolveRowOrigin('person', item.source_row_number).chunkIndex
        : null;

    // Enforce job-wide cross-chunk identity conflicts before any partial commit writes
    if (jobWideGuards && email) {
      const idConflict = jobWideGuards.quarantinedPersonIdentityEmails[email];
      if (idConflict && extId) {
        if (
          item.consent_state === 'withdrawn' ||
          Boolean(item.ext_id && batchWithdrawnExtIds.has(item.ext_id)) ||
          item.emails_json.some((em) => batchWithdrawnEmails.has(em))
        ) {
          for (const em of item.emails_json) {
            batchWithdrawnEmails.add(em);
            batchConflictWithdrawnEmails.add(em);
          }
          if (item.ext_id && (item.consent_state === 'withdrawn' || batchWithdrawnExtIds.has(item.ext_id))) {
            batchConflictWithdrawnExtIds.add(item.ext_id);
          }
        }
        pushJobItem(txCtx, {
          entityType: 'person',
          action: 'rejected',
          recordId: null,
          sourceRowNumber: item.source_row_number ?? null,
          sourceExternalId: item.ext_id,
          reasonCode: idConflict.code ?? idConflict.reason,
          errorMessage: idConflict.message ?? idConflict.reason,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
          ...personIdentityMeta(item),
        });
        const cKey = `id:${email}`;
        if (!emittedGuardConflictKeys.has(cKey)) {
          emittedGuardConflictKeys.add(cKey);
          const clone = { ...idConflict };
          txCtx.preRecordedConflictJobItems?.add(clone);
          conflicts.push(clone);
          if (clone.message) warnings.push(clone.message);
        }
        continue;
      }
      const unkeyedConflict = !extId && !confirmAmbiguous ? jobWideGuards.quarantinedUnkeyedPersonEmails[email] : undefined;
      if (unkeyedConflict) {
        if (item.consent_state === 'withdrawn' || item.emails_json.some((em) => batchWithdrawnEmails.has(em))) {
          for (const em of item.emails_json) {
            batchWithdrawnEmails.add(em);
            batchConflictWithdrawnEmails.add(em);
          }
        }
        pushJobItem(txCtx, {
          entityType: 'person',
          action: 'rejected',
          recordId: null,
          sourceRowNumber: item.source_row_number ?? null,
          sourceExternalId: null,
          reasonCode: unkeyedConflict.code ?? unkeyedConflict.reason,
          errorMessage: unkeyedConflict.message ?? unkeyedConflict.reason,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
          ...personIdentityMeta(item),
        });
        const cKey = `unkeyed:${email}`;
        if (!emittedGuardConflictKeys.has(cKey)) {
          emittedGuardConflictKeys.add(cKey);
          const clone = { ...unkeyedConflict };
          txCtx.preRecordedConflictJobItems?.add(clone);
          conflicts.push(clone);
          if (clone.message) warnings.push(clone.message);
        }
        continue;
      }
    }

    const dedupeKey = extId ? `ext:${extId}` : `email:${email!}`;
    const crossChunkPerson = jobWideGuards?.crossChunkPersonKeys[dedupeKey];
    if (crossChunkPerson && rowChunkIdx !== null && rowChunkIdx !== crossChunkPerson.ownerChunkIndex) {
      if (
        item.consent_state === 'withdrawn' ||
        crossChunkPerson.consent_state === 'withdrawn' ||
        Boolean(item.ext_id && batchWithdrawnExtIds.has(item.ext_id)) ||
        item.emails_json.some((em) => batchWithdrawnEmails.has(em)) ||
        crossChunkPerson.emails_json.some((em) => batchWithdrawnEmails.has(em))
      ) {
        for (const em of [...item.emails_json, ...crossChunkPerson.emails_json]) {
          batchWithdrawnEmails.add(em);
          batchConflictWithdrawnEmails.add(em);
        }
        if (item.ext_id) {
          batchConflictWithdrawnExtIds.add(item.ext_id);
        }
      }
      pushJobItem(txCtx, {
        entityType: 'person',
        action: 'skipped',
        recordId: null,
        sourceRowNumber: item.source_row_number ?? null,
        sourceExternalId: item.ext_id,
        reasonCode: 'merged_duplicate_in_batch',
        errorMessage: `Merged duplicate contact row sharing key "${dedupeKey}" across job chunks`,
        beforeSnapshot: null,
        recordUpdatedAtAfter: null,
        ...personIdentityMeta(item),
      });
      continue;
    }

    let effectiveItem = item;
    if (crossChunkPerson && rowChunkIdx === crossChunkPerson.ownerChunkIndex) {
      const mergedPrimary = crossChunkPerson.primary_email_norm ?? item.primary_email_norm;
      const mergedIdentities = extractPersonEmailIdentities({
        primary_email_norm: mergedPrimary,
        emails_json: crossChunkPerson.emails_json,
        extraEmails: item.emails_json,
      });
      const mergedCf: Record<string, unknown> = {
        ...mergeObj(item.custom_fields, crossChunkPerson.custom_fields),
        ...(crossChunkPerson.custom_fields.external_refs || item.custom_fields.external_refs
          ? { external_refs: mergeObj(item.custom_fields.external_refs, crossChunkPerson.custom_fields.external_refs) }
          : {}),
      };
      if (mergedIdentities.secondaryEmails.length > 0) {
        mergedCf.secondary_emails = mergedIdentities.secondaryEmails;
      }

      const assocRows =
        crossChunkPerson.company_assoc_rows && crossChunkPerson.company_assoc_rows.length > 0
          ? crossChunkPerson.company_assoc_rows
          : [
              {
                associated_company_ids: crossChunkPerson.associated_company_ids ?? [],
                company_domain: crossChunkPerson.company_domain ?? null,
                company_name: crossChunkPerson.company_name ?? null,
                primary_email_norm: mergedPrimary,
              },
            ];
      let resolvedExplicit: string | null = item.explicitCompanyId;
      let resolvedFallback: string | null = item.fallbackCompanyId;
      let resolvedSecondary: string[] = item.secondaryCompanyIds;
      if (crossChunkPerson.company_assoc_rows && crossChunkPerson.company_assoc_rows.length > 0) {
        resolvedExplicit = null;
        resolvedFallback = null;
        resolvedSecondary = [];
      }
      for (const assocRow of assocRows) {
        const rowAssocIds: string[] = [];
        for (const cid of assocRow.associated_company_ids) {
          const foundId = companyIdByExtId.get(cid);
          if (foundId && !rowAssocIds.includes(foundId)) rowAssocIds.push(foundId);
        }
        const rowCompDom = normalizeDomain(assocRow.company_domain);
        const rowExplicit =
          rowAssocIds[0] ??
          (rowCompDom ? companyIdByDomain.get(rowCompDom) : undefined) ??
          (typeof assocRow.company_name === 'string' && assocRow.company_name.trim()
            ? companyIdByName.get(assocRow.company_name.trim().toLowerCase())
            : undefined) ??
          null;
        const rowEmailDom = assocRow.primary_email_norm
          ? normalizeDomain(assocRow.primary_email_norm.split('@')[1])
          : null;
        const rowFallback = rowEmailDom ? (companyIdByDomain.get(rowEmailDom) ?? null) : null;
        resolvedExplicit = rowExplicit ?? resolvedExplicit;
        resolvedFallback = rowFallback ?? resolvedFallback;
        resolvedSecondary = mergeUniqueIds(resolvedSecondary, rowAssocIds.slice(1));
      }

      effectiveItem = {
        ...item,
        first_name: crossChunkPerson.first_name ?? item.first_name,
        last_name: crossChunkPerson.last_name ?? item.last_name,
        primary_email_norm: mergedPrimary,
        emails_json: mergedIdentities.allEmails,
        identity_source_columns: mergeIdentitySourceColumns(
          item.identity_source_columns,
          crossChunkPerson.identity_source_columns,
        ),
        phones_json: mergeUniqueIds(crossChunkPerson.phones_json, item.phones_json),
        title: crossChunkPerson.title ?? item.title,
        explicitCompanyId: resolvedExplicit,
        fallbackCompanyId: resolvedFallback,
        secondaryCompanyIds: resolvedSecondary,
        owner_id: crossChunkPerson.owner_id ?? item.owner_id,
        owner_ref: crossChunkPerson.owner_ref ?? item.owner_ref ?? null,
        consent_state: mergeConsentInBatch(item.consent_state, crossChunkPerson.consent_state),
        custom_fields: mergedCf,
      };
    }

    const prev = dedupedPeople.get(dedupeKey);
    if (prev) {
      pushJobItem(txCtx, {
        entityType: 'person',
        action: 'skipped',
        recordId: null,
        sourceRowNumber: effectiveItem.source_row_number ?? null,
        sourceExternalId: effectiveItem.ext_id,
        reasonCode: 'merged_duplicate_in_batch',
        errorMessage: `Merged duplicate contact row sharing key "${dedupeKey}" in the same batch`,
        beforeSnapshot: null,
        recordUpdatedAtAfter: null,
        ...personIdentityMeta(effectiveItem),
      });
    }
    dedupedPeople.set(dedupeKey, prev ? mergePerson(prev, effectiveItem) : effectiveItem);
  }

  const peopleRows = [...dedupedPeople.values()];
  let peopleCreated = 0;
  let peopleUpdated = 0;
  let peopleUnchanged = 0;
  let peopleSkipped = 0;
  let suppressedContacts = 0;
  const suppressedEmailsSet = new Set<string>(
    [...batchWithdrawnEmails].filter((em) => chunkEmailsSeen.has(em)),
  );
  const countedWithdrawnEmails = new Set<string>();
  const existingPersonByEmail = new Map<string, ExistingPersonRow>();

  if (peopleRows.length > 0) {
    const lookupPersonEmails = [
      ...new Set(peopleRows.map((p) => p.primary_email_norm).filter((v): v is string => Boolean(v))),
    ];
    const lookupPersonExtIds = [
      ...new Set(peopleRows.map((p) => p.ext_id).filter((v): v is string => Boolean(v))),
    ];

    const allIncomingPersonEmails = [
      ...new Set(
        peopleRows.flatMap((p) =>
          extractPersonEmailIdentities({
            primary_email_norm: p.primary_email_norm,
            emails_json: p.emails_json,
            custom_fields: p.custom_fields,
          }).allEmails,
        ),
      ),
    ];
    const durablySuppressedEmails = await findSuppressedEmailsTx(client, allIncomingPersonEmails);
    const isPersonEmailDurablySuppressed = (p: PreparedPerson, existingEmail?: string | null): boolean => {
      const all = extractPersonEmailIdentities({
        primary_email_norm: p.primary_email_norm,
        emails_json: p.emails_json,
        custom_fields: p.custom_fields,
        extraEmails: existingEmail ? [existingEmail] : [],
      }).allEmails;
      return all.some((em) => durablySuppressedEmails.has(em));
    };
    const isPersonBatchWithdrawn = (p: PreparedPerson, existingEmail?: string | null): boolean => {
      if (p.consent_state === 'withdrawn') return true;
      if (p.ext_id && batchWithdrawnExtIds.has(p.ext_id)) return true;
      const all = extractPersonEmailIdentities({
        primary_email_norm: p.primary_email_norm,
        emails_json: p.emails_json,
        custom_fields: p.custom_fields,
        extraEmails: existingEmail ? [existingEmail] : [],
      }).allEmails;
      return all.some((em) => batchWithdrawnEmails.has(em));
    };
    const recordSkippedWithdrawnPerson = (p: PreparedPerson): void => {
      if (!isPersonBatchWithdrawn(p)) return;
      const all = extractPersonEmailIdentities({
        primary_email_norm: p.primary_email_norm,
        emails_json: p.emails_json,
        custom_fields: p.custom_fields,
      }).allEmails;
      for (const em of all) {
        batchWithdrawnEmails.add(em);
        batchConflictWithdrawnEmails.add(em);
        suppressedEmailsSet.add(em);
      }
      if (p.ext_id && (p.consent_state === 'withdrawn' || batchWithdrawnExtIds.has(p.ext_id))) {
        batchConflictWithdrawnExtIds.add(p.ext_id);
      }
    };

    const existingPeopleRes = await client.query<ExistingPersonRow>(
      `SELECT id, first_name, last_name, primary_email_norm, emails_json, phones_json, title, company_id, owner_id, consent_state,
              custom_fields->'external_refs'->>$1 AS ext_id,
              CASE
                WHEN jsonb_typeof(custom_fields->'external_refs') = 'object'
                  AND custom_fields->'external_refs' <> '{}'::jsonb
                THEN custom_fields->'external_refs'
                ELSE NULL
              END AS external_refs,
              custom_fields,
              updated_at::text
       FROM public.crm_people
       WHERE archived_at IS NULL
         AND (
           (cardinality($2::text[]) > 0 AND primary_email_norm = ANY($2::text[]))
           OR (cardinality($3::text[]) > 0 AND custom_fields->'external_refs'->>$1 = ANY($3::text[]))
         )
       ORDER BY created_at ASC`,
      [extRefKey, lookupPersonEmails, lookupPersonExtIds],
    );
    const existingPersonByExtId = new Map<string, ExistingPersonRow[]>();
    for (const r of existingPeopleRes.rows) {
      if (r.primary_email_norm && !existingPersonByEmail.has(r.primary_email_norm.toLowerCase())) {
        existingPersonByEmail.set(r.primary_email_norm.toLowerCase(), r);
      }
      if (r.ext_id) {
        const list = existingPersonByExtId.get(r.ext_id) ?? [];
        list.push(r);
        existingPersonByExtId.set(r.ext_id, list);
        if (!personIdByExtId.has(r.ext_id)) personIdByExtId.set(r.ext_id, r.id);
      }
    }

    // Detect intra-batch email collisions across distinct external IDs
    const batchEmailGroups = new Map<string, Array<{ idx: number; item: PreparedPerson }>>();
    peopleRows.forEach((item, idx) => {
      if (!item.primary_email_norm) return;
      const list = batchEmailGroups.get(item.primary_email_norm) ?? [];
      list.push({ idx, item });
      batchEmailGroups.set(item.primary_email_norm, list);
    });
    const skippedBatchPersonIndices = new Set<number>();
    for (const [email, group] of batchEmailGroups.entries()) {
      if (group.length <= 1) continue;
      const distinctExtIds = [...new Set(group.map((g) => g.item.ext_id).filter((v): v is string => Boolean(v)))];
      if (distinctExtIds.length > 1) {
        const existingEmailOwner = existingPersonByEmail.get(email);
        const ownerEntry = existingEmailOwner?.ext_id
          ? group.find((g) => g.item.ext_id === existingEmailOwner.ext_id)
          : undefined;
        if (!ownerEntry) {
          for (const g of group) {
            skippedBatchPersonIndices.add(g.idx);
            recordSkippedWithdrawnPerson(g.item);
          }
          conflicts.push({
            object: 'person',
            reason: 'identity_conflict',
            incoming_email: email,
            incoming_external_id: distinctExtIds.join(', '),
            source_row_numbers: group
              .map((g) => g.item.source_row_number)
              .filter((n): n is number => typeof n === 'number'),
            matched_ids: existingEmailOwner ? [existingEmailOwner.id] : [],
            existing_external_ids: distinctExtIds,
            action: 'skipped',
          });
          warnings.push(
            `${input.source}: identity conflict — multiple distinct external IDs (${distinctExtIds.join(', ')}) share email "${email}" in the same import batch (skipped)`,
          );
        }
      } else if (distinctExtIds.length === 1 && group.length > 1) {
        const keyed = group.find((g) => Boolean(g.item.ext_id))!;
        for (const g of group) {
          if (g.idx === keyed.idx) continue;
          if (confirmAmbiguous) {
            pushJobItem(txCtx, {
              entityType: 'person',
              action: 'skipped',
              recordId: null,
              sourceRowNumber: g.item.source_row_number ?? null,
              sourceExternalId: g.item.ext_id,
              reasonCode: 'merged_duplicate_in_batch',
              errorMessage: `Merged unkeyed contact "${email}" into keyed contact "${keyed.item.ext_id}"`,
              beforeSnapshot: null,
              recordUpdatedAtAfter: null,
            });
            keyed.item = mergePerson(g.item, keyed.item);
            peopleRows[keyed.idx] = keyed.item;
            skippedBatchPersonIndices.add(g.idx);
          } else {
            skippedBatchPersonIndices.add(g.idx);
            recordSkippedWithdrawnPerson(g.item);
            conflicts.push({
              object: 'person',
              reason: 'existing_has_external_id',
              incoming_email: email,
              source_row_number: g.item.source_row_number ?? undefined,
              matched_ids: [],
              existing_external_ids: [keyed.item.ext_id!],
              action: 'skipped',
            });
            warnings.push(
              `${input.source}: unkeyed contact "${email}" shares email with keyed contact "${keyed.item.ext_id}" in the same batch (skipped)`,
            );
          }
        }
      }
    }

    const peopleUpdatesById = new Map<
      string,
      {
        existing: ExistingPersonRow;
        person: PreparedPerson;
        nextCompanyId: string | null;
        effectiveConsent: MigrationConsentState;
        nextConsentParam: MigrationConsentState | null;
        matchReason: string | null;
      }
    >();
    const peopleToInsert: Array<{
      person: PreparedPerson;
      effectiveConsent: MigrationConsentState;
    }> = [];
    const skippedWithdrawnEnforcements: Array<{
      existing: ExistingPersonRow;
      person: PreparedPerson;
      extraEmails: string[];
    }> = [];
    const claimedEmailTargets = new Map<string, string>();

    const stagePersonUpdate = (existing: ExistingPersonRow, p: PreparedPerson, matchKey: string) => {
      const matchReason = normalizeMatchReason(matchKey);
      if (existing.primary_email_norm) {
        personIdByEmail.set(existing.primary_email_norm.toLowerCase(), existing.id);
      }
      if (existing.ext_id) personIdByExtId.set(existing.ext_id, existing.id);

      if (dedupeStrategy === 'skip') {
        if (p.primary_email_norm) personIdByEmail.set(p.primary_email_norm.toLowerCase(), existing.id);
        if (p.ext_id) personIdByExtId.set(p.ext_id, existing.id);
        const durablySuppressed = isPersonEmailDurablySuppressed(p, existing.primary_email_norm);
        const batchWithdrawn = isPersonBatchWithdrawn(p, existing.primary_email_norm);
        const mustWithdraw = existing.consent_state === 'withdrawn' || durablySuppressed || batchWithdrawn;
        peopleSkipped += 1;
        if (mustWithdraw) {
          const allEmails = extractPersonEmailIdentities({
            primary_email_norm: existing.primary_email_norm ?? p.primary_email_norm,
            emails_json: p.emails_json,
            custom_fields: p.custom_fields,
            extraEmails: [
              ...(p.primary_email_norm ? [p.primary_email_norm] : []),
              ...(existing.primary_email_norm ? [existing.primary_email_norm] : []),
            ],
          }).allEmails;
          skippedWithdrawnEnforcements.push({ existing, person: p, extraEmails: allEmails });
        }
        pushJobItem(txCtx, {
          entityType: 'person',
          action: 'skipped',
          recordId: existing.id,
          sourceRowNumber: p.source_row_number ?? null,
          sourceExternalId: p.ext_id ?? existing.ext_id ?? null,
          reasonCode: mustWithdraw ? 'duplicate_skipped_consent_enforced' : 'duplicate_skipped',
          errorMessage: mustWithdraw
            ? `Skipped duplicate contact profile update (${matchKey}) while enforcing sticky withdrawn consent`
            : `Skipped duplicate contact "${p.primary_email_norm ?? p.ext_id ?? existing.id}" matched existing person ${existing.id} (${matchKey})`,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
          targetUpdatedAt: existing.updated_at ?? null,
          matchReason,
          consentEffect: mustWithdraw
            ? existing.consent_state === 'withdrawn'
              ? 'preserved_withdrawn'
              : 'withdrawn_suppressed'
            : null,
        });
        return;
      }

      if (dedupeStrategy === 'fail') {
        const message = `${input.source}: duplicate contact "${p.primary_email_norm ?? p.ext_id ?? existing.id}" matched existing person ${existing.id} (${matchKey}) under dedupe_strategy=fail`;
        txCtx.dedupeConflicts?.push({
          entity_type: 'person',
          source_row_number: p.source_row_number ?? null,
          source_external_id: p.ext_id ?? null,
          matched_record_id: existing.id,
          match_key: matchKey,
          reason: 'duplicate_record',
          message,
        });
        pushJobItem(txCtx, {
          entityType: 'person',
          action: 'rejected',
          recordId: existing.id,
          sourceRowNumber: p.source_row_number ?? null,
          sourceExternalId: p.ext_id ?? null,
          reasonCode: 'dedupe_conflict',
          errorMessage: message,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
          targetUpdatedAt: existing.updated_at ?? null,
          matchReason,
        });
        return;
      }

      const prevStaged = peopleUpdatesById.get(existing.id);
      if (prevStaged) {
        pushJobItem(txCtx, {
          entityType: 'person',
          action: 'skipped',
          recordId: existing.id,
          sourceRowNumber: p.source_row_number ?? null,
          sourceExternalId: p.ext_id ?? existing.ext_id ?? null,
          reasonCode: 'merged_duplicate_in_batch',
          errorMessage: `Merged duplicate contact update targeting existing person ${existing.id}`,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
          matchReason,
        });
      }
      const mergedP = !prevStaged
        ? p
        : prevStaged.person.ext_id && !p.ext_id
          ? mergePerson(p, prevStaged.person)
          : mergePerson(prevStaged.person, p);
      let effectiveConsent: MigrationConsentState = existing.consent_state;
      let nextConsentParam: MigrationConsentState | null = null;
      const durablySuppressed = isPersonEmailDurablySuppressed(mergedP, existing.primary_email_norm);
      const batchWithdrawn = isPersonBatchWithdrawn(mergedP, existing.primary_email_norm);
      if (existing.consent_state === 'withdrawn' || durablySuppressed || batchWithdrawn) {
        effectiveConsent = 'withdrawn';
        if (existing.consent_state !== 'withdrawn') {
          nextConsentParam = 'withdrawn';
        }
        if ((existing.consent_state === 'withdrawn' || durablySuppressed) && mergedP.consent_state === 'granted') {
          warnings.push(
            `${input.source}: preserved existing 'withdrawn' consent for ${mergedP.primary_email_norm ?? existing.primary_email_norm ?? existing.id} (re-import cannot downgrade withdrawn consent)`,
          );
        }
      } else if (mergedP.consent_state === 'granted') {
        effectiveConsent = 'granted';
        nextConsentParam = 'granted';
      }
      const nextCompanyId = mergedP.explicitCompanyId ?? (existing.company_id ? null : mergedP.fallbackCompanyId);
      const effectiveEmail = mergedP.primary_email_norm ?? existing.primary_email_norm;
      if (effectiveEmail) {
        claimedEmailTargets.set(effectiveEmail.toLowerCase(), existing.id);
        personIdByEmail.set(effectiveEmail.toLowerCase(), existing.id);
      }
      if (existing.ext_id) personIdByExtId.set(existing.ext_id, existing.id);
      if (mergedP.ext_id) personIdByExtId.set(mergedP.ext_id, existing.id);
      peopleUpdatesById.set(existing.id, {
        existing,
        person: mergedP,
        nextCompanyId,
        effectiveConsent,
        nextConsentParam,
        matchReason: prevStaged?.matchReason ?? matchReason,
      });
    };

    const personMovedOffEmail = (row: ExistingPersonRow): boolean => {
      const staged = peopleUpdatesById.get(row.id);
      if (!staged) return false;
      const oldEmail = row.primary_email_norm?.toLowerCase() ?? null;
      const nextEmail = staged.person.primary_email_norm?.toLowerCase() ?? oldEmail;
      return Boolean(oldEmail && nextEmail && nextEmail !== oldEmail);
    };

    const findPersonEmailCollision = (target: ExistingPersonRow, incomingEmail: string | null) => {
      if (!incomingEmail) return null;
      const emailOwner = existingPersonByEmail.get(incomingEmail);
      const claimedBy = claimedEmailTargets.get(incomingEmail);
      if ((emailOwner && emailOwner.id !== target.id) || (claimedBy && claimedBy !== target.id)) {
        return {
          emailOwner: emailOwner && emailOwner.id !== target.id ? emailOwner : undefined,
          claimedBy: claimedBy && claimedBy !== target.id ? claimedBy : undefined,
        };
      }
      return null;
    };

    // Process existing-keyed rows first, then new-keyed rows, then unkeyed rows so same-batch
    // email moves via authoritative external ID are visible before resolving freed emails.
    const orderedPersonIndices: number[] = [];
    for (let idx = 0; idx < peopleRows.length; idx++) {
      if (skippedBatchPersonIndices.has(idx)) continue;
      const item = peopleRows[idx]!;
      if (item.ext_id && (existingPersonByExtId.get(item.ext_id)?.length ?? 0) > 0) orderedPersonIndices.push(idx);
    }
    for (let idx = 0; idx < peopleRows.length; idx++) {
      if (skippedBatchPersonIndices.has(idx)) continue;
      const item = peopleRows[idx]!;
      if (item.ext_id && (existingPersonByExtId.get(item.ext_id)?.length ?? 0) === 0) orderedPersonIndices.push(idx);
    }
    for (let idx = 0; idx < peopleRows.length; idx++) {
      if (skippedBatchPersonIndices.has(idx)) continue;
      const item = peopleRows[idx]!;
      if (!item.ext_id) orderedPersonIndices.push(idx);
    }

    for (const idx of orderedPersonIndices) {
      const p = peopleRows[idx]!;

      // 1. Authoritative external ID match BEFORE email match
      if (p.ext_id) {
        const extMatches = existingPersonByExtId.get(p.ext_id) ?? [];
        if (extMatches.length === 1) {
          const existing = extMatches[0]!;
          const collision = findPersonEmailCollision(existing, p.primary_email_norm);
          if (collision) {
            recordSkippedWithdrawnPerson(p);
            conflicts.push({
              object: 'person',
              reason: 'identity_conflict',
              incoming_email: p.primary_email_norm ?? undefined,
              incoming_external_id: p.ext_id,
              source_row_number: p.source_row_number ?? undefined,
              matched_ids: [existing.id, ...(collision.emailOwner ? [collision.emailOwner.id] : [])],
              existing_external_ids: [
                ...collectExternalIds(extRefKey, existing.external_refs, existing.ext_id),
                ...(collision.emailOwner
                  ? collectExternalIds(extRefKey, collision.emailOwner.external_refs, collision.emailOwner.ext_id)
                  : []),
              ],
              action: 'skipped',
            });
            warnings.push(
              `${input.source}: identity conflict — contact external ID "${p.ext_id}" cannot update email to "${p.primary_email_norm}" because another contact already owns that email (skipped)`,
            );
            continue;
          }
          stagePersonUpdate(existing, p, `external_id:${p.ext_id}`);
          continue;
        }
        if (extMatches.length > 1) {
          if (!confirmAmbiguous) {
            recordSkippedWithdrawnPerson(p);
            conflicts.push({
              object: 'person',
              reason: 'multiple_external_id_matches',
              incoming_email: p.primary_email_norm ?? undefined,
              incoming_external_id: p.ext_id,
              source_row_number: p.source_row_number ?? undefined,
              matched_ids: extMatches.map((r) => r.id),
              existing_external_ids: extMatches.map((r) => r.ext_id).filter((v): v is string => Boolean(v)),
              action: 'skipped',
            });
            warnings.push(
              `${input.source}: contact external ID "${p.ext_id}" matched ${extMatches.length} existing contacts (skipped)`,
            );
            continue;
          }
          const target = extMatches[0]!;
          const collision = findPersonEmailCollision(target, p.primary_email_norm);
          if (collision) {
            recordSkippedWithdrawnPerson(p);
            conflicts.push({
              object: 'person',
              reason: 'identity_conflict',
              incoming_email: p.primary_email_norm ?? undefined,
              incoming_external_id: p.ext_id,
              source_row_number: p.source_row_number ?? undefined,
              matched_ids: [
                ...new Set([
                  ...extMatches.map((r) => r.id),
                  ...(collision.emailOwner ? [collision.emailOwner.id] : []),
                ]),
              ],
              existing_external_ids: [
                ...new Set([
                  ...extMatches.flatMap((r) => collectExternalIds(extRefKey, r.external_refs, r.ext_id)),
                  ...(collision.emailOwner
                    ? collectExternalIds(extRefKey, collision.emailOwner.external_refs, collision.emailOwner.ext_id)
                    : []),
                ]),
              ],
              action: 'skipped',
            });
            warnings.push(
              `${input.source}: identity conflict — contact external ID "${p.ext_id}" matched ${extMatches.length} existing contacts and cannot update target contact to email "${p.primary_email_norm}" because another contact already owns or claimed that email (skipped)`,
            );
            continue;
          }
          conflicts.push({
            object: 'person',
            reason: 'multiple_external_id_matches',
            incoming_email: p.primary_email_norm ?? undefined,
            incoming_external_id: p.ext_id,
            source_row_number: p.source_row_number ?? undefined,
            matched_ids: extMatches.map((r) => r.id),
            existing_external_ids: extMatches.map((r) => r.ext_id).filter((v): v is string => Boolean(v)),
            action: 'updated_confirmed',
          });
          warnings.push(
            `${input.source}: contact external ID "${p.ext_id}" matched ${extMatches.length} existing contacts (updated_confirmed)`,
          );
          stagePersonUpdate(target, p, `external_id:${p.ext_id}`);
          continue;
        }

        // Incoming ext_id not found in DB yet: check email collision
        if (p.primary_email_norm) {
          const rawByEmail = existingPersonByEmail.get(p.primary_email_norm);
          const byEmail = rawByEmail && !personMovedOffEmail(rawByEmail) ? rawByEmail : undefined;
          if (byEmail) {
            if (byEmail.ext_id && byEmail.ext_id !== p.ext_id) {
              // NEVER silently merge ID 2 into ID 1
              recordSkippedWithdrawnPerson(p);
              conflicts.push({
                object: 'person',
                reason: 'identity_conflict',
                incoming_email: p.primary_email_norm,
                incoming_external_id: p.ext_id,
                source_row_number: p.source_row_number ?? undefined,
                matched_ids: [byEmail.id],
                existing_external_ids: collectExternalIds(extRefKey, byEmail.external_refs, byEmail.ext_id),
                action: 'skipped',
              });
              warnings.push(
                `${input.source}: identity conflict — incoming contact external ID "${p.ext_id}" collides with existing contact "${p.primary_email_norm}" (external ID "${byEmail.ext_id}") (skipped)`,
              );
              continue;
            }
            if (hasAnyExternalId(extRefKey, byEmail.external_refs, byEmail.ext_id)) {
              const collision = confirmAmbiguous ? findPersonEmailCollision(byEmail, p.primary_email_norm) : null;
              const action = confirmAmbiguous && !collision ? 'updated_confirmed' : 'skipped';
              if (action === 'skipped') recordSkippedWithdrawnPerson(p);
              conflicts.push({
                object: 'person',
                reason: 'identity_conflict',
                incoming_email: p.primary_email_norm,
                incoming_external_id: p.ext_id,
                source_row_number: p.source_row_number ?? undefined,
                matched_ids: [byEmail.id],
                existing_external_ids: collectExternalIds(extRefKey, byEmail.external_refs, byEmail.ext_id),
                action,
              });
              warnings.push(
                `${input.source}: identity conflict — incoming contact external ID "${p.ext_id}" collides with existing externally-keyed contact "${p.primary_email_norm}" (${action})`,
              );
              if (action === 'updated_confirmed') stagePersonUpdate(byEmail, p, `email:${p.primary_email_norm}`);
              continue;
            }
            const collision = findPersonEmailCollision(byEmail, p.primary_email_norm);
            if (collision) {
              recordSkippedWithdrawnPerson(p);
              conflicts.push({
                object: 'person',
                reason: 'identity_conflict',
                incoming_email: p.primary_email_norm,
                incoming_external_id: p.ext_id,
                source_row_number: p.source_row_number ?? undefined,
                matched_ids: [byEmail.id],
                existing_external_ids: [p.ext_id],
                action: 'skipped',
              });
              warnings.push(
                `${input.source}: identity conflict — email "${p.primary_email_norm}" already claimed in this batch for external ID "${p.ext_id}" (skipped)`,
              );
              continue;
            }
            stagePersonUpdate(byEmail, p, `email:${p.primary_email_norm}`);
            continue;
          }
          if (claimedEmailTargets.has(p.primary_email_norm)) {
            recordSkippedWithdrawnPerson(p);
            conflicts.push({
              object: 'person',
              reason: 'identity_conflict',
              incoming_email: p.primary_email_norm,
              incoming_external_id: p.ext_id,
              source_row_number: p.source_row_number ?? undefined,
              matched_ids: [],
              existing_external_ids: [p.ext_id],
              action: 'skipped',
            });
            warnings.push(
              `${input.source}: identity conflict — email "${p.primary_email_norm}" already claimed in this batch for external ID "${p.ext_id}" (skipped)`,
            );
            continue;
          }
          claimedEmailTargets.set(p.primary_email_norm, `insert:${p.ext_id}`);
          const durablySuppressed = isPersonEmailDurablySuppressed(p);
          const batchWithdrawn = isPersonBatchWithdrawn(p);
          const effectiveConsent: MigrationConsentState =
            durablySuppressed || batchWithdrawn ? 'withdrawn' : (p.consent_state ?? 'unknown');
          if (durablySuppressed && p.consent_state === 'granted') {
            warnings.push(
              `${input.source}: preserved durable email suppression for ${p.primary_email_norm} (re-import cannot clear suppression)`,
            );
          }
          peopleToInsert.push({ person: p, effectiveConsent });
          continue;
        }

        // Keyed contact without customer email (e.g. Record ID + First Name + Owner Email):
        // persist cleanly with primary_email_norm = null and ZERO email identities rather than
        // dropping the contact or hijacking a salesperson/owner address.
        const batchWithdrawn = isPersonBatchWithdrawn(p);
        const effectiveConsent: MigrationConsentState = batchWithdrawn ? 'withdrawn' : (p.consent_state ?? 'unknown');
        peopleToInsert.push({ person: p, effectiveConsent });
        continue;
      }

      // 2. Unkeyed contact (no ext_id): match by primary_email_norm
      if (!p.primary_email_norm) {
        peopleSkipped += 1;
        pushJobItem(txCtx, {
          entityType: 'person',
          action: 'skipped',
          recordId: null,
          sourceRowNumber: p.source_row_number ?? null,
          sourceExternalId: null,
          reasonCode: 'missing_identity_key',
          errorMessage: `${input.source}: skipped contact row without email`,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
        });
        continue;
      }
      const rawExisting = existingPersonByEmail.get(p.primary_email_norm);
      const existing = rawExisting && !personMovedOffEmail(rawExisting) ? rawExisting : undefined;
      if (existing) {
        const stagedByKey = peopleUpdatesById.get(existing.id);
        if (stagedByKey?.person.ext_id) {
          const action = confirmAmbiguous ? 'updated_confirmed' : 'skipped';
          if (action === 'skipped') recordSkippedWithdrawnPerson(p);
          conflicts.push({
            object: 'person',
            reason: 'existing_has_external_id',
            incoming_email: p.primary_email_norm,
            source_row_number: p.source_row_number ?? undefined,
            matched_ids: [existing.id],
            existing_external_ids: collectExternalIds(extRefKey, existing.external_refs, stagedByKey.person.ext_id),
            action,
          });
          warnings.push(
            `${input.source}: unkeyed contact "${p.primary_email_norm}" matched externally-keyed contact "${stagedByKey.person.ext_id}" updated in the same batch (${action})`,
          );
          if (confirmAmbiguous) stagePersonUpdate(existing, p, `email:${p.primary_email_norm}`);
          continue;
        }
        stagePersonUpdate(existing, p, `email:${p.primary_email_norm}`);
      } else {
        if (claimedEmailTargets.has(p.primary_email_norm)) {
          recordSkippedWithdrawnPerson(p);
          conflicts.push({
            object: 'person',
            reason: 'identity_conflict',
            incoming_email: p.primary_email_norm,
            source_row_number: p.source_row_number ?? undefined,
            matched_ids: [],
            existing_external_ids: [],
            action: 'skipped',
          });
          warnings.push(
            `${input.source}: identity conflict — unkeyed contact "${p.primary_email_norm}" collides with email already claimed in this batch (skipped)`,
          );
          continue;
        }
        claimedEmailTargets.set(p.primary_email_norm, `insert:email:${p.primary_email_norm}`);
        const durablySuppressed = isPersonEmailDurablySuppressed(p);
        const batchWithdrawn = isPersonBatchWithdrawn(p);
        const effectiveConsent: MigrationConsentState =
          durablySuppressed || batchWithdrawn ? 'withdrawn' : (p.consent_state ?? 'unknown');
        if (durablySuppressed && p.consent_state === 'granted') {
          warnings.push(
            `${input.source}: preserved durable email suppression for ${p.primary_email_norm} (re-import cannot clear suppression)`,
          );
        }
        peopleToInsert.push({ person: p, effectiveConsent });
      }
    }

    const stagedPeopleUpdates = [...peopleUpdatesById.values()];
    const peopleToUpdate: Array<(typeof stagedPeopleUpdates)[number] & { changedFields: string[] }> = [];
    const peopleUnchangedList: typeof stagedPeopleUpdates = [];
    for (const x of stagedPeopleUpdates) {
      const changedFields = computePersonChangedFields(x.existing, x.person, x.nextCompanyId, x.nextConsentParam);
      if (changedFields.length > 0) {
        peopleToUpdate.push({ ...x, changedFields });
      } else {
        peopleUnchangedList.push(x);
        peopleUnchanged += 1;
        pushJobItem(txCtx, {
          entityType: 'person',
          action: 'unchanged',
          recordId: x.existing.id,
          sourceRowNumber: x.person.source_row_number ?? null,
          sourceExternalId: x.person.ext_id ?? x.existing.ext_id ?? null,
          reasonCode: 'identical_existing_record',
          errorMessage: null,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
          targetUpdatedAt: x.existing.updated_at ?? null,
          matchReason: x.matchReason,
          changedFields: [],
          consentEffect: resolvePersonConsentEffect(x.existing.consent_state, x.effectiveConsent, x.nextConsentParam),
          ...personIdentityMeta(x.person),
        });
      }
    }

    for (const x of stagedPeopleUpdates) {
      if (x.effectiveConsent === 'withdrawn') {
        suppressedContacts += 1;
        const emails = extractPersonEmailIdentities({
          primary_email_norm: x.person.primary_email_norm ?? x.existing.primary_email_norm,
          emails_json: x.person.emails_json,
          custom_fields: x.person.custom_fields,
          extraEmails: x.existing.primary_email_norm ? [x.existing.primary_email_norm] : [],
        }).allEmails;
        for (const em of emails) {
          suppressedEmailsSet.add(em);
          countedWithdrawnEmails.add(em);
        }
      }
    }
    for (const x of skippedWithdrawnEnforcements) {
      suppressedContacts += 1;
      for (const em of x.extraEmails) {
        suppressedEmailsSet.add(em);
        countedWithdrawnEmails.add(em);
      }
    }
    for (const x of peopleToInsert) {
      if (x.effectiveConsent === 'withdrawn') {
        suppressedContacts += 1;
        const emails = extractPersonEmailIdentities({
          primary_email_norm: x.person.primary_email_norm,
          emails_json: x.person.emails_json,
          custom_fields: x.person.custom_fields,
        }).allEmails;
        for (const em of emails) {
          suppressedEmailsSet.add(em);
          countedWithdrawnEmails.add(em);
        }
      }
    }

    peopleUpdated = peopleToUpdate.length;
    peopleCreated = peopleToInsert.length;

    if (dryRun) {
      for (const x of peopleToUpdate) {
        pushPlanDisposition(txCtx, {
          entityType: 'person',
          action: 'updated',
          sourceRowNumber: x.person.source_row_number ?? null,
          sourceExternalId: x.person.ext_id ?? x.existing.ext_id ?? null,
          targetRecordId: x.existing.id,
          targetUpdatedAt: x.existing.updated_at ?? null,
          reasonCode: null,
          matchReason: x.matchReason,
          changedFields: x.changedFields,
          consentEffect: resolvePersonConsentEffect(x.existing.consent_state, x.effectiveConsent, x.nextConsentParam),
          ...personIdentityMeta(x.person),
        });
      }
      peopleToInsert.forEach((x, idx) => {
        const key = `dry_pe:${idx}`;
        if (x.person.primary_email_norm) dryPersonKeyByEmail.set(x.person.primary_email_norm, key);
        if (x.person.ext_id) dryPersonKeyByExtId.set(x.person.ext_id, key);
        pushPlanDisposition(txCtx, {
          entityType: 'person',
          action: 'created',
          sourceRowNumber: x.person.source_row_number ?? null,
          sourceExternalId: x.person.ext_id ?? null,
          targetRecordId: null,
          targetUpdatedAt: null,
          reasonCode: null,
          matchReason: 'new_record',
          consentEffect: resolvePersonConsentEffect(null, x.effectiveConsent, null),
          ...personIdentityMeta(x.person),
        });
      });
    } else {
      const withdrawnTargets: Array<{
        id: string;
        email: string;
        prevConsent: MigrationConsentState | null;
        newlyWithdrawn: boolean;
        extraEmails: string[];
      }> = [];
      const identitySyncEntries: ContactEmailIdentitySyncEntry[] = [];
      const updatedPersonJobItemById = new Map<string, MigrationJobItemRecordInput>();
      const touchedPersonJobItemById = new Map<string, MigrationJobItemRecordInput>();

      if (peopleToUpdate.length > 0) {
        const updateEmailsJson = peopleToUpdate.map((x) =>
          JSON.stringify(
            extractPersonEmailIdentities({
              primary_email_norm: x.person.primary_email_norm ?? x.existing.primary_email_norm,
              emails_json: x.person.emails_json,
              custom_fields: x.person.custom_fields,
              extraEmails: x.existing.primary_email_norm ? [x.existing.primary_email_norm] : [],
            }).allEmails,
          ),
        );
        const res = await client.query<{
          id: string;
          first_name: string | null;
          last_name: string | null;
          primary_email_norm: string | null;
          title: string | null;
          company_id: string | null;
          consent_state: MigrationConsentState;
          ext_id: string | null;
          updated_at: string;
        }>(
          `UPDATE public.crm_people AS p
           SET first_name = COALESCE(u.first_name, p.first_name),
               last_name = COALESCE(u.last_name, p.last_name),
               primary_email_norm = COALESCE(u.primary_email_norm, p.primary_email_norm),
               emails_json = COALESCE((
                 SELECT jsonb_agg(DISTINCT v ORDER BY v)
                 FROM jsonb_array_elements_text(
                   COALESCE(p.emails_json, '[]'::jsonb) || COALESCE(u.emails_json, '[]'::jsonb)
                 ) AS t(v)
               ), '[]'::jsonb),
               phones_json = COALESCE((
                 SELECT jsonb_agg(v ORDER BY first_ord)
                 FROM (
                   SELECT v, min(ord) AS first_ord
                   FROM jsonb_array_elements_text(
                     (CASE WHEN jsonb_typeof(p.phones_json) = 'array' THEN p.phones_json ELSE '[]'::jsonb END) ||
                     (CASE WHEN jsonb_typeof(u.phones_json) = 'array' THEN u.phones_json ELSE '[]'::jsonb END)
                   ) WITH ORDINALITY AS t(v, ord)
                   WHERE btrim(v) <> ''
                   GROUP BY v
                 ) dedup
               ), '[]'::jsonb),
               title = COALESCE(u.title, p.title),
               company_id = COALESCE(u.company_id, p.company_id),
               owner_id = COALESCE(u.owner_id, p.owner_id),
               consent_state = CASE
                 WHEN p.consent_state = 'withdrawn' THEN 'withdrawn'
                 ELSE COALESCE(u.consent_state, p.consent_state)
               END,
               custom_fields = CASE
                 WHEN u.custom_fields ? 'external_refs' THEN
                   (p.custom_fields || u.custom_fields) ||
                   jsonb_build_object(
                     'external_refs',
                     COALESCE(p.custom_fields->'external_refs', '{}'::jsonb) ||
                     COALESCE(u.custom_fields->'external_refs', '{}'::jsonb)
                   )
                 ELSE p.custom_fields || u.custom_fields
               END,
               updated_at = now()
           FROM unnest(
             $1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[], $6::uuid[], $7::text[], $8::jsonb[], $10::jsonb[], $11::jsonb[], $12::text[]
           ) AS u(id, first_name, last_name, primary_email_norm, title, company_id, consent_state, custom_fields, emails_json, phones_json, owner_id)
           WHERE p.id = u.id
           RETURNING p.id, p.first_name, p.last_name, p.primary_email_norm, p.title, p.company_id, p.consent_state,
                     p.custom_fields->'external_refs'->>$9 AS ext_id, p.updated_at::text`,
          [
            peopleToUpdate.map((x) => x.existing.id),
            peopleToUpdate.map((x) => x.person.first_name),
            peopleToUpdate.map((x) => x.person.last_name),
            peopleToUpdate.map((x) => x.person.primary_email_norm),
            peopleToUpdate.map((x) => x.person.title),
            peopleToUpdate.map((x) => x.nextCompanyId),
            peopleToUpdate.map((x) => x.nextConsentParam),
            peopleToUpdate.map((x) => JSON.stringify(x.person.custom_fields)),
            extRefKey,
            updateEmailsJson,
            peopleToUpdate.map((x) => JSON.stringify(x.person.phones_json)),
            peopleToUpdate.map((x) => x.person.owner_id),
          ],
        );
        const afterById = new Map(res.rows.map((r) => [r.id, r]));
        for (const x of peopleToUpdate) {
          const after = afterById.get(x.existing.id);
          if (!after) continue;
          if (after.primary_email_norm) personIdByEmail.set(after.primary_email_norm.toLowerCase(), after.id);
          if (after.ext_id) personIdByExtId.set(after.ext_id, after.id);
          const recordedUpdateItem = pushJobItem(txCtx, {
            entityType: 'person',
            action: 'updated',
            recordId: after.id,
            sourceRowNumber: x.person.source_row_number ?? null,
            sourceExternalId: x.person.ext_id ?? after.ext_id ?? null,
            reasonCode: null,
            errorMessage: null,
            beforeSnapshot: {
              first_name: x.existing.first_name,
              last_name: x.existing.last_name,
              primary_email_norm: x.existing.primary_email_norm,
              emails_json: Array.isArray(x.existing.emails_json) ? x.existing.emails_json : [],
              phones_json: Array.isArray(x.existing.phones_json) ? x.existing.phones_json : [],
              title: x.existing.title,
              company_id: x.existing.company_id,
              owner_id: x.existing.owner_id ?? null,
              consent_state: x.existing.consent_state,
              custom_fields: x.existing.custom_fields ?? {},
            },
            recordUpdatedAtAfter: after.updated_at,
            matchReason: x.matchReason,
            changedFields: x.changedFields,
            consentEffect: resolvePersonConsentEffect(x.existing.consent_state, x.effectiveConsent, x.nextConsentParam),
            ...personIdentityMeta(x.person),
          });
          if (recordedUpdateItem) {
            updatedPersonJobItemById.set(after.id, recordedUpdateItem);
            touchedPersonJobItemById.set(after.id, recordedUpdateItem);
          }
          const extracted = extractPersonEmailIdentities({
            primary_email_norm: after.primary_email_norm,
            emails_json: x.person.emails_json,
            custom_fields: x.person.custom_fields,
            extraEmails: x.existing.primary_email_norm ? [x.existing.primary_email_norm] : [],
          });
          identitySyncEntries.push({
            personId: after.id,
            primaryEmail: after.primary_email_norm,
            secondaryEmails: extracted.secondaryEmails,
            previousPrimaryEmail: x.existing.primary_email_norm,
            source: `migration:${input.source}`,
          });
          for (const secCompanyId of x.person.secondaryCompanyIds) {
            if (secCompanyId === after.company_id) continue;
            queueSecondaryLink(txCtx, {
              relationSlug: 'associated_company',
              sourceObjectSlug: 'person',
              sourceRecordId: after.id,
              targetObjectSlug: 'company',
              targetRecordId: secCompanyId,
              role: 'secondary',
              metadata: { migrated_from: input.source, import_batch_id: importBatchId },
            });
          }
          if (after.consent_state === 'withdrawn') {
            withdrawnTargets.push({
              id: after.id,
              email: after.primary_email_norm ?? x.existing.primary_email_norm ?? after.id,
              prevConsent: x.existing.consent_state,
              newlyWithdrawn: x.existing.consent_state !== 'withdrawn',
              extraEmails: extracted.allEmails,
            });
          }
          auditObjSlugs.push('person');
          auditRecIds.push(after.id);
          auditActions.push('record.updated');
          auditChanges.push(
            JSON.stringify({
              import_batch_id: importBatchId,
              migration_source: input.source,
              before: {
                first_name: x.existing.first_name,
                last_name: x.existing.last_name,
                primary_email_norm: x.existing.primary_email_norm,
                title: x.existing.title,
                company_id: x.existing.company_id,
                consent_state: x.existing.consent_state,
              },
              after: {
                first_name: after.first_name,
                last_name: after.last_name,
                primary_email_norm: after.primary_email_norm,
                title: after.title,
                company_id: after.company_id,
                consent_state: after.consent_state,
              },
            }),
          );
        }
      }

      if (peopleToInsert.length > 0) {
        assertNetNewQuota(txCtx, peopleToInsert.length);
        const insertExtracted = peopleToInsert.map((x) =>
          extractPersonEmailIdentities({
            primary_email_norm: x.person.primary_email_norm,
            emails_json: x.person.emails_json,
            custom_fields: x.person.custom_fields,
          }),
        );
        const res = await client.query<{
          id: string;
          first_name: string | null;
          last_name: string | null;
          primary_email_norm: string | null;
          title: string | null;
          company_id: string | null;
          consent_state: MigrationConsentState;
          ext_id: string | null;
          inserted: boolean;
          updated_at: string;
        }>(
          `INSERT INTO public.crm_people
            (org_id, first_name, last_name, primary_email_norm, emails_json, phones_json, title, company_id, owner_id, visibility_scope, consent_state, custom_fields)
           SELECT $1, u.first_name, u.last_name, u.email, u.emails_json, u.phones_json, u.title, u.company_id, u.owner_id, 'org', u.consent_state, u.custom_fields
           FROM unnest(
             $2::text[], $3::text[], $4::text[], $5::text[], $6::uuid[], $7::text[], $8::text[], $9::jsonb[], $11::jsonb[], $12::jsonb[]
           ) AS u(first_name, last_name, email, title, company_id, owner_id, consent_state, custom_fields, emails_json, phones_json)
           ON CONFLICT (org_id, primary_email_norm) WHERE primary_email_norm IS NOT NULL AND archived_at IS NULL
           DO UPDATE SET
             first_name = COALESCE(EXCLUDED.first_name, public.crm_people.first_name),
             last_name = COALESCE(EXCLUDED.last_name, public.crm_people.last_name),
             emails_json = COALESCE((
               SELECT jsonb_agg(DISTINCT v ORDER BY v)
               FROM jsonb_array_elements_text(
                 COALESCE(public.crm_people.emails_json, '[]'::jsonb) || COALESCE(EXCLUDED.emails_json, '[]'::jsonb)
               ) AS t(v)
             ), '[]'::jsonb),
             phones_json = COALESCE((
               SELECT jsonb_agg(v ORDER BY first_ord)
               FROM (
                 SELECT v, min(ord) AS first_ord
                 FROM jsonb_array_elements_text(
                   (CASE WHEN jsonb_typeof(public.crm_people.phones_json) = 'array' THEN public.crm_people.phones_json ELSE '[]'::jsonb END) ||
                   (CASE WHEN jsonb_typeof(EXCLUDED.phones_json) = 'array' THEN EXCLUDED.phones_json ELSE '[]'::jsonb END)
                 ) WITH ORDINALITY AS t(v, ord)
                 WHERE btrim(v) <> ''
                 GROUP BY v
               ) dedup
             ), '[]'::jsonb),
             title = COALESCE(EXCLUDED.title, public.crm_people.title),
             company_id = COALESCE(EXCLUDED.company_id, public.crm_people.company_id),
             consent_state = CASE
               WHEN public.crm_people.consent_state = 'withdrawn' THEN 'withdrawn'
               WHEN EXCLUDED.consent_state = 'withdrawn' THEN 'withdrawn'
               WHEN EXCLUDED.consent_state = 'granted' THEN 'granted'
               ELSE public.crm_people.consent_state
             END,
             custom_fields = CASE
               WHEN EXCLUDED.custom_fields ? 'external_refs' THEN
                 (public.crm_people.custom_fields || EXCLUDED.custom_fields) ||
                 jsonb_build_object(
                   'external_refs',
                   COALESCE(public.crm_people.custom_fields->'external_refs', '{}'::jsonb) ||
                   COALESCE(EXCLUDED.custom_fields->'external_refs', '{}'::jsonb)
                 )
               ELSE public.crm_people.custom_fields || EXCLUDED.custom_fields
             END,
             updated_at = now()
           RETURNING id, first_name, last_name, primary_email_norm, title, company_id, consent_state,
                     custom_fields->'external_refs'->>$10 AS ext_id, (xmax = 0) AS inserted, updated_at::text`,
          [
            ctx.orgId,
            peopleToInsert.map((x) => x.person.first_name),
            peopleToInsert.map((x) => x.person.last_name),
            peopleToInsert.map((x) => x.person.primary_email_norm),
            peopleToInsert.map((x) => x.person.title),
            peopleToInsert.map((x) => x.person.explicitCompanyId ?? x.person.fallbackCompanyId),
            peopleToInsert.map((x) => x.person.owner_id ?? migCtx.actorId),
            peopleToInsert.map((x) => x.effectiveConsent),
            peopleToInsert.map((x) => JSON.stringify(x.person.custom_fields)),
            extRefKey,
            insertExtracted.map((ex) => JSON.stringify(ex.allEmails)),
            peopleToInsert.map((x) => JSON.stringify(x.person.phones_json)),
          ],
        );
        const extractedByPrimary = new Map<string, ReturnType<typeof extractPersonEmailIdentities>>();
        const insertSourceByPrimary = new Map<string, PreparedPerson>();
        const extractedByExtId = new Map<string, ReturnType<typeof extractPersonEmailIdentities>>();
        const insertSourceByExtId = new Map<string, PreparedPerson>();
        peopleToInsert.forEach((x, idx) => {
          if (x.person.primary_email_norm) {
            extractedByPrimary.set(x.person.primary_email_norm.toLowerCase(), insertExtracted[idx]!);
            insertSourceByPrimary.set(x.person.primary_email_norm.toLowerCase(), x.person);
          }
          if (x.person.ext_id) {
            extractedByExtId.set(x.person.ext_id, insertExtracted[idx]!);
            insertSourceByExtId.set(x.person.ext_id, x.person);
          }
        });
        for (const r of res.rows) {
          if (r.inserted) txCtx.netInsertedRecords += 1;
          const normPrimary = r.primary_email_norm ? r.primary_email_norm.toLowerCase() : null;
          if (normPrimary) personIdByEmail.set(normPrimary, r.id);
          if (r.ext_id) personIdByExtId.set(r.ext_id, r.id);
          const srcPerson =
            (normPrimary ? insertSourceByPrimary.get(normPrimary) : undefined) ??
            (r.ext_id ? insertSourceByExtId.get(r.ext_id) : undefined);
          const recordedInsertItem = pushJobItem(txCtx, {
            entityType: 'person',
            action: r.inserted ? 'created' : 'updated',
            recordId: r.id,
            sourceRowNumber: srcPerson?.source_row_number ?? null,
            sourceExternalId: r.ext_id ?? srcPerson?.ext_id ?? null,
            reasonCode: null,
            errorMessage: null,
            beforeSnapshot: null,
            recordUpdatedAtAfter: r.updated_at,
            matchReason: r.inserted ? 'new_record' : 'email',
            consentEffect: resolvePersonConsentEffect(null, r.consent_state, null),
            ...(srcPerson ? personIdentityMeta(srcPerson) : {}),
          });
          if (recordedInsertItem) {
            touchedPersonJobItemById.set(r.id, recordedInsertItem);
            if (!r.inserted) updatedPersonJobItemById.set(r.id, recordedInsertItem);
          }
          const extracted =
            (normPrimary ? extractedByPrimary.get(normPrimary) : undefined) ??
            (r.ext_id ? extractedByExtId.get(r.ext_id) : undefined);
          if (r.primary_email_norm || (extracted?.allEmails.length ?? 0) > 0) {
            identitySyncEntries.push({
              personId: r.id,
              primaryEmail: r.primary_email_norm,
              secondaryEmails: extracted?.secondaryEmails ?? [],
              source: `migration:${input.source}`,
            });
          }
          if (r.consent_state === 'withdrawn') {
            withdrawnTargets.push({
              id: r.id,
              email: r.primary_email_norm ?? r.id,
              prevConsent: null,
              newlyWithdrawn: true,
              extraEmails: extracted?.allEmails ?? (r.primary_email_norm ? [r.primary_email_norm] : []),
            });
          }
          auditObjSlugs.push('person');
          auditRecIds.push(r.id);
          auditActions.push(r.inserted ? 'record.created' : 'record.updated');
          auditChanges.push(
            JSON.stringify({
              import_batch_id: importBatchId,
              migration_source: input.source,
              before: null,
              after: {
                first_name: r.first_name,
                last_name: r.last_name,
                primary_email_norm: r.primary_email_norm,
                title: r.title,
                company_id: r.company_id,
                consent_state: r.consent_state,
              },
            }),
          );
        }
        for (const x of peopleToInsert) {
          if (x.person.secondaryCompanyIds.length === 0) continue;
          const insertedId =
            (x.person.primary_email_norm ? personIdByEmail.get(x.person.primary_email_norm.toLowerCase()) : undefined) ??
            (x.person.ext_id ? personIdByExtId.get(x.person.ext_id) : undefined);
          if (!insertedId) continue;
          const primaryCoId = x.person.explicitCompanyId ?? x.person.fallbackCompanyId;
          for (const secCompanyId of x.person.secondaryCompanyIds) {
            if (secCompanyId === primaryCoId) continue;
            queueSecondaryLink(txCtx, {
              relationSlug: 'associated_company',
              sourceObjectSlug: 'person',
              sourceRecordId: insertedId,
              targetObjectSlug: 'company',
              targetRecordId: secCompanyId,
              role: 'secondary',
              metadata: { migrated_from: input.source, import_batch_id: importBatchId },
            });
          }
        }
      }

      // Enforce sticky withdrawn consent even for unchanged or dedupe_strategy=skip matched people
      for (const x of peopleUnchangedList) {
        if (x.effectiveConsent === 'withdrawn') {
          const extracted = extractPersonEmailIdentities({
            primary_email_norm: x.existing.primary_email_norm,
            emails_json: x.person.emails_json,
            custom_fields: x.person.custom_fields,
          });
          withdrawnTargets.push({
            id: x.existing.id,
            email: x.existing.primary_email_norm ?? x.existing.id,
            prevConsent: x.existing.consent_state,
            newlyWithdrawn: x.existing.consent_state !== 'withdrawn',
            extraEmails: extracted.allEmails,
          });
        }
      }
      if (skippedWithdrawnEnforcements.length > 0) {
        const toWithdrawIds = [
          ...new Set(
            skippedWithdrawnEnforcements
              .filter((x) => x.existing.consent_state !== 'withdrawn')
              .map((x) => x.existing.id),
          ),
        ];
        if (toWithdrawIds.length > 0) {
          await client.query(
            `UPDATE public.crm_people
             SET consent_state = 'withdrawn', updated_at = now()
             WHERE id = ANY($1::uuid[]) AND consent_state <> 'withdrawn'`,
            [toWithdrawIds],
          );
        }
        for (const x of skippedWithdrawnEnforcements) {
          withdrawnTargets.push({
            id: x.existing.id,
            email: x.existing.primary_email_norm ?? x.person.primary_email_norm ?? x.existing.id,
            prevConsent: x.existing.consent_state,
            newlyWithdrawn: x.existing.consent_state !== 'withdrawn',
            extraEmails: x.extraEmails,
          });
        }
      }

      if (identitySyncEntries.length > 0) {
        // Snapshot exact prior crm_contact_email_identities BEFORE mutating them so rollback
        // can restore prior identities losslessly (and never leave imported aliases behind).
        const priorSnapshotPersonIds = [...updatedPersonJobItemById.keys()];
        if (priorSnapshotPersonIds.length > 0) {
          const priorIdRes = await client.query<{
            person_id: string;
            email_norm: string;
            is_primary: boolean;
            source: string;
          }>(
            `SELECT person_id, email_norm, is_primary, source
             FROM public.crm_contact_email_identities
             WHERE person_id = ANY($1::uuid[])
             ORDER BY person_id ASC, email_norm ASC`,
            [priorSnapshotPersonIds],
          );
          const priorByPerson = new Map<
            string,
            Array<{ email_norm: string; is_primary: boolean; source: string }>
          >();
          for (const row of priorIdRes.rows) {
            const list = priorByPerson.get(row.person_id) ?? [];
            list.push({
              email_norm: row.email_norm,
              is_primary: Boolean(row.is_primary),
              source: row.source,
            });
            priorByPerson.set(row.person_id, list);
          }
          for (const [personId, item] of updatedPersonJobItemById.entries()) {
            const snap = item.beforeSnapshot ? { ...item.beforeSnapshot } : {};
            snap.email_identities = priorByPerson.get(personId) ?? [];
            item.beforeSnapshot = snap;
          }
        }

        await syncContactEmailIdentitiesTx(client, ctx.orgId, identitySyncEntries);

        // Snapshot exact post-import crm_contact_email_identities for ALL created & updated
        // people so rollback detects any intervening manual identity edits as an explicit conflict.
        const touchedIds = [...touchedPersonJobItemById.keys()];
        if (touchedIds.length > 0) {
          const afterIdRes = await client.query<{
            person_id: string;
            email_norm: string;
            is_primary: boolean;
            source: string;
            updated_at: string;
          }>(
            `SELECT person_id, email_norm, is_primary, source, updated_at::text
             FROM public.crm_contact_email_identities
             WHERE person_id = ANY($1::uuid[])
             ORDER BY person_id ASC, email_norm ASC`,
            [touchedIds],
          );
          const afterByPerson = new Map<
            string,
            Array<{ email_norm: string; is_primary: boolean; source: string; updated_at: string }>
          >();
          for (const row of afterIdRes.rows) {
            const list = afterByPerson.get(row.person_id) ?? [];
            list.push({
              email_norm: row.email_norm,
              is_primary: Boolean(row.is_primary),
              source: row.source,
              updated_at: row.updated_at,
            });
            afterByPerson.set(row.person_id, list);
          }
          for (const [personId, item] of touchedPersonJobItemById.entries()) {
            const snap = item.beforeSnapshot ? { ...item.beforeSnapshot } : {};
            snap.__post_import_email_identities = afterByPerson.get(personId) ?? [];
            item.beforeSnapshot = snap;
          }
        }
      }

      // Bulk operational opt-out side effects matching withdraw-consent.ts (zero N+1 queries)
      if (withdrawnTargets.length > 0) {
        const withdrawnIds = withdrawnTargets.map((w) => w.id);
        const reason = `migration_opt_out:${input.source}`;
        const extraEmailsByPersonId = new Map<string, string[]>();
        for (const w of withdrawnTargets) {
          const prev = extraEmailsByPersonId.get(w.id) ?? [];
          extraEmailsByPersonId.set(w.id, [...new Set([...prev, ...w.extraEmails])]);
        }
        await suppressAllPersonEmailsTx(client, ctx.orgId, withdrawnIds, {
          reason: 'consent_withdrawn',
          provenance: reason,
          extraEmailsByPersonId,
        });

        const expiredPropsRes = await client.query<{ id: string; person_id: string }>(
          `UPDATE public.crm_agent_proposals
           SET status = 'expired', updated_at = now()
           WHERE org_id = $1 AND person_id = ANY($2::uuid[]) AND status = 'pending'
             AND (kind IN ('reply_response', 'cadence_send') OR payload_json ? 'from_email')
           RETURNING id, person_id`,
          [ctx.orgId, withdrawnIds],
        );
        const stoppedCadencesRes = await client.query<{ id: string; person_id: string }>(
          `UPDATE public.crm_cadence_runs
           SET status = 'stopped_consent',
               stopped_reason = $2,
               updated_at = now()
           WHERE person_id = ANY($1::uuid[]) AND status IN ('active', 'paused')
           RETURNING id, person_id`,
          [withdrawnIds, reason],
        );

        const expiredByPerson = new Map<string, string[]>();
        for (const row of expiredPropsRes.rows) {
          const list = expiredByPerson.get(row.person_id) ?? [];
          list.push(row.id);
          expiredByPerson.set(row.person_id, list);
        }
        const stoppedByPerson = new Map<string, string[]>();
        for (const row of stoppedCadencesRes.rows) {
          const list = stoppedByPerson.get(row.person_id) ?? [];
          list.push(row.id);
          stoppedByPerson.set(row.person_id, list);
        }

        const toLog = withdrawnTargets.filter(
          (w) =>
            w.newlyWithdrawn ||
            (stoppedByPerson.get(w.id)?.length ?? 0) > 0 ||
            (expiredByPerson.get(w.id)?.length ?? 0) > 0,
        );
        if (toLog.length > 0) {
          await client.query(
            `INSERT INTO public.crm_activities
               (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id)
             SELECT $1, 'person', u.person_id, 'note', u.summary, $4, $5
             FROM unnest($2::uuid[], $3::text[]) AS u(person_id, summary)`,
            [
              ctx.orgId,
              toLog.map((w) => w.id),
              toLog.map((w) => {
                const stoppedCount = stoppedByPerson.get(w.id)?.length ?? 0;
                return `Auto-enforced opt-out compliance (migration ${input.source}, batch ${importBatchId}): consent set to 'withdrawn' (${stoppedCount} active cadence(s) stopped)`;
              }),
              migCtx.actorKind,
              migCtx.actorId,
            ],
          );
          for (const w of toLog) {
            auditObjSlugs.push('person');
            auditRecIds.push(w.id);
            auditActions.push('person.consent_withdrawn');
            auditChanges.push(
              JSON.stringify({
                import_batch_id: importBatchId,
                migration_source: input.source,
                consent_state: { before: w.prevConsent, after: 'withdrawn' },
                stopped_cadence_ids: stoppedByPerson.get(w.id) ?? [],
                expired_proposal_ids: expiredByPerson.get(w.id) ?? [],
                reason,
              }),
            );
          }
        }
      }
    }
  }

  for (const em of batchWithdrawnEmails) {
    if (!chunkEmailsSeen.has(em) && !batchConflictWithdrawnEmails.has(em)) continue;
    suppressedEmailsSet.add(em);
    if (!countedWithdrawnEmails.has(em)) {
      suppressedContacts += 1;
      countedWithdrawnEmails.add(em);
    }
  }
  for (const em of batchConflictWithdrawnEmails) {
    suppressedEmailsSet.add(em);
    if (!countedWithdrawnEmails.has(em)) {
      suppressedContacts += 1;
      countedWithdrawnEmails.add(em);
    }
  }

  if (!dryRun && (batchConflictWithdrawnEmails.size > 0 || batchConflictWithdrawnExtIds.size > 0)) {
    // Persist address-level conflict suppressions unconditionally so withdrawn addresses
    // from skipped, folded, or consent-conflicting rows can NEVER escape suppression.
    const conflictSuppressedEmails = [...batchConflictWithdrawnEmails].sort();
    const conflictWithdrawnExtIds = [...batchConflictWithdrawnExtIds].sort();
    if (conflictSuppressedEmails.length > 0) {
      await recordEmailSuppressionsTx(
        client,
        ctx.orgId,
        conflictSuppressedEmails.map((em) => ({
          email: em,
          reason: 'unsubscribe',
          sourcePersonId: personIdByEmail.get(em) ?? existingPersonByEmail.get(em)?.id ?? null,
          provenance: 'incumbent_migration_conflict_suppression',
        })),
      );
    }
    const forcedWithdrawnRes = await client.query<{ id: string }>(
      `WITH matched AS (
         SELECT p.id, p.consent_state
         FROM public.crm_people p
         WHERE p.archived_at IS NULL
           AND (
             (cardinality($1::text[]) > 0 AND (
               p.primary_email_norm = ANY($1::text[])
               OR (
                 jsonb_typeof(p.emails_json) = 'array'
                 AND EXISTS (
                   SELECT 1 FROM jsonb_array_elements_text(p.emails_json) AS el(val)
                   WHERE lower(btrim(el.val)) = ANY($1::text[])
                 )
               )
               OR EXISTS (
                 SELECT 1 FROM public.crm_contact_email_identities i
                 WHERE i.person_id = p.id AND i.email_norm = ANY($1::text[])
               )
             ))
             OR (
               cardinality($3::text[]) > 0
               AND p.custom_fields->'external_refs'->>$2 = ANY($3::text[])
             )
           )
       ),
       updated AS (
         UPDATE public.crm_people p
         SET consent_state = 'withdrawn', updated_at = now()
         FROM matched m
         WHERE p.id = m.id AND m.consent_state <> 'withdrawn'
         RETURNING p.id
       )
       SELECT m.id
       FROM matched m
       LEFT JOIN updated u ON u.id = m.id`,
      [conflictSuppressedEmails, extRefKey, conflictWithdrawnExtIds],
    );
    const forcedIds = forcedWithdrawnRes.rows.map((r) => r.id);
    if (forcedIds.length > 0) {
      await suppressAllPersonEmailsTx(client, ctx.orgId, forcedIds, {
        reason: 'unsubscribe',
        provenance: 'incumbent_migration_conflict_suppression',
      });
      await client.query(
        `UPDATE public.crm_agent_proposals
         SET status = 'expired', updated_at = now()
         WHERE org_id = $1 AND person_id = ANY($2::uuid[]) AND status = 'pending'
           AND (kind IN ('reply_response', 'cadence_send') OR payload_json ? 'from_email')`,
        [ctx.orgId, forcedIds],
      );
      await client.query(
        `UPDATE public.crm_cadence_runs
         SET status = 'stopped_consent',
             stopped_reason = 'incumbent_migration_conflict_suppression',
             updated_at = now()
         WHERE person_id = ANY($1::uuid[]) AND status IN ('active', 'paused')`,
        [forcedIds],
      );
    }
  }

  const missingPersonEmails = new Set<string>();
  const missingPersonExtIds = new Set<string>();
  for (const d of bundle.deals) {
    for (const pid of asStringList(d.associated_contact_ids)) {
      if (!personIdByExtId.has(pid)) missingPersonExtIds.add(pid);
    }
    const email = normalizeEmail(d.contact_email);
    if (email && !personIdByEmail.has(email)) missingPersonEmails.add(email);
  }
  if (jobWideGuards && bundle.deals.length > 0) {
    const collectDealPersonRef = (ref: {
      associated_contact_ids?: readonly string[];
      contact_email?: string | null;
    }) => {
      for (const pid of ref.associated_contact_ids ?? []) {
        if (pid && !personIdByExtId.has(pid)) missingPersonExtIds.add(pid);
      }
      const email = normalizeEmail(ref.contact_email);
      if (email && !personIdByEmail.has(email)) missingPersonEmails.add(email);
    };
    for (const guard of Object.values(jobWideGuards.crossChunkCompatibleDeals)) {
      collectDealPersonRef(guard);
      for (const row of guard.assoc_rows ?? []) {
        collectDealPersonRef(row);
      }
    }
  }
  if (missingPersonEmails.size > 0 || missingPersonExtIds.size > 0) {
    const existingPeople = await client.query<{
      id: string;
      primary_email_norm: string | null;
      ext_id: string | null;
    }>(
      `SELECT id, primary_email_norm, custom_fields->'external_refs'->>$1 AS ext_id
       FROM public.crm_people
       WHERE archived_at IS NULL
         AND (
           (cardinality($2::text[]) > 0 AND primary_email_norm = ANY($2::text[]))
           OR (cardinality($3::text[]) > 0 AND custom_fields->'external_refs'->>$1 = ANY($3::text[]))
         )
       ORDER BY created_at ASC`,
      [extRefKey, [...missingPersonEmails], [...missingPersonExtIds]],
    );
    for (const r of existingPeople.rows) {
      if (r.primary_email_norm) {
        const email = r.primary_email_norm.toLowerCase();
        if (!personIdByEmail.has(email)) personIdByEmail.set(email, r.id);
      }
      if (r.ext_id && !personIdByExtId.has(r.ext_id)) {
        personIdByExtId.set(r.ext_id, r.id);
      }
    }
  }

  return {
    peopleCreated,
    peopleUpdated,
    peopleUnchanged,
    peopleSkipped,
    suppressedContacts,
    suppressedEmails: [...suppressedEmailsSet].sort(),
  };
}
