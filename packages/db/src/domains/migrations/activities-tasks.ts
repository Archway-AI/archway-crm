import type {
  MigrationV2ItemEntityType,
  MigrationV2Source,
  ParsedIncumbentActivity,
} from '@archwayai/crm-contracts';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import { resolvePeopleByEmailIdentitiesTx } from '../../suppressions.js';
import {
  pushJobItem,
  pushOrphanedAssociation,
  pushPlanDisposition,
  queueSecondaryLink,
} from './helpers.js';
import {
  attachSourceIdentitySnapshotsToJobItems,
  lookupSourceIdentitiesTx,
  upsertSourceIdentitiesTx,
  type SourceIdentityEntry,
} from './source-identities.js';
import type { MigrationDedupeStrategy, MigrationJobItemRecordInput, MigrationTxContext } from './types.js';

export interface ResolvedAssociationTarget {
  objectSlug: 'deal' | 'person' | 'company';
  recordId: string | null;
  targetKey: string;
}

export interface ResolvedActivityTargetItem {
  activity: ParsedIncumbentActivity;
  objectSlug: 'deal' | 'person' | 'company';
  recordId: string | null;
  targetKey: string;
  secondaryTargets: ResolvedAssociationTarget[];
}

export interface TaskDispositionDecision {
  item: ResolvedActivityTargetItem;
  action: 'create' | 'skip' | 'fail';
  reasonCode: 'duplicate_in_batch' | 'duplicate_existing_task' | 'dedupe_conflict' | null;
  errorMessage: string | null;
  existingRecordId: string | null;
  existingUpdatedAt: string | null;
  matchReason: 'external_id' | 'fallback_signature' | 'new_record';
  matchKey: string | null;
}

export interface ActivityDispositionDecision {
  item: ResolvedActivityTargetItem;
  action: 'create' | 'skip' | 'fail';
  reasonCode: 'duplicate_in_batch' | 'duplicate_existing_activity' | 'dedupe_conflict' | null;
  errorMessage: string | null;
  existingRecordId: string | null;
  existingUpdatedAt: string | null;
  matchReason: 'external_id' | 'fallback_signature' | 'new_record';
  matchKey: string | null;
}

/**
 * Deterministic fallback signature for unkeyed historical activities lacking an authoritative
 * external source record ID:
 *   normalized (source, entity_type, target_object_slug, target_record_id, kind,
 *               occurred_at_iso, normalized_summary, sha256(normalized_body_text))
 * Re-importing identical unkeyed calls/emails/meetings/notes produces 0 duplicates in BOTH Plan and Commit.
 */
export function buildUnkeyedActivityFallbackSignature(input: {
  source: string;
  entityType?: 'activity';
  objectSlug: string;
  targetKey: string;
  kind: string;
  occurredAt: string | null;
  summary: string;
  bodyText: string | null;
}): string {
  const srcKey = input.source.trim().toLowerCase();
  const entityKey = input.entityType ?? 'activity';
  const occKey = input.occurredAt ? new Date(input.occurredAt).toISOString() : '';
  const summaryKey = input.summary.trim().toLowerCase();
  const bodyNorm = (input.bodyText ?? '').replace(/\r\n/g, '\n').trim();
  const bodyHash = sha256Hex(bodyNorm);
  return `${srcKey}::${entityKey}::${input.objectSlug}::${input.targetKey}::${input.kind}::occ=${occKey}::summary=${summaryKey}::body=${bodyHash}`;
}

/**
 * Deterministic fallback signature for unkeyed tasks (tasks lacking an authoritative
 * external source record ID). Strictly separates `due_at` from `occurred_at` so historical
 * timestamps (`hs_timestamp`) never collide with or masquerade as `due_at`.
 */
export function buildUnkeyedTaskFallbackSignature(input: {
  objectSlug: string;
  targetKey: string;
  title: string;
  dueAt: string | null;
  occurredAt: string | null;
  description: string | null;
}): string {
  const dueKey = input.dueAt ? new Date(input.dueAt).toISOString() : '';
  const occKey = input.occurredAt ? new Date(input.occurredAt).toISOString() : '';
  const descKey = (input.description ?? '').trim().toLowerCase();
  return `${input.objectSlug}::${input.targetKey}::${input.title.trim().toLowerCase()}::due=${dueKey}::occ=${occKey}::desc=${descKey}`;
}

/**
 * Pure unified matching & disposition engine shared identically by BOTH dry-run Plan
 * and live Commit so Plan and Commit can NEVER diverge on tasks or activities.
 *
 * Rules:
 * - Keyed tasks (`source_external_id` present): matched EXCLUSIVELY by
 *   `(source_provider, source_workspace, 'task', source_record_id)` + evolving in-batch
 *   `seenTaskSourceIds`. Two tasks with distinct source IDs and identical title/contact/time
 *   BOTH resolve to `'create'` in both Plan and Commit.
 * - Unkeyed tasks (`source_external_id` absent): matched by exact fallback signature
 *   separating `due_at`, `occurred_at`, and `description` + evolving in-batch
 *   `seenFallbackTaskSigs`. Re-importing the exact same CSV produces 0 duplicates.
 * - Keyed activities: matched by existing `crm_activities (source_vendor, source_external_id)`
 *   / `crm_migration_source_identities` + evolving in-batch `seenActivitySourceIds`.
 * - Unkeyed activities: matched by deterministic fallback signature
 *   `(source, 'activity', objectSlug, targetKey, kind, occurred_at_iso, summary, sha256(body_text))`
 *   across BOTH within-batch AND existing DB rows.
 * - Existing DB duplicates obey `dedupeStrategy` (`'skip' | 'update' | 'fail'`) consistently.
 */
export function computeActivityAndTaskDispositions(input: {
  source?: string;
  dedupeStrategy?: MigrationDedupeStrategy;
  resolvedActivities: readonly ResolvedActivityTargetItem[];
  resolvedTasks: readonly ResolvedActivityTargetItem[];
  existingActivitiesByExtId: ReadonlyMap<string, { id: string; updatedAt: string | null }>;
  existingActivitiesByFallbackSig?: ReadonlyMap<string, { id: string; updatedAt: string | null }>;
  existingTasksByExtId: ReadonlyMap<string, { id: string; updatedAt: string | null }>;
  existingTasksByFallbackSig: ReadonlyMap<string, { id: string; updatedAt: string | null }>;
}): {
  activityDecisions: ActivityDispositionDecision[];
  taskDecisions: TaskDispositionDecision[];
} {
  const source = (input.source ?? 'generic').trim().toLowerCase();
  const dedupeStrategy: MigrationDedupeStrategy = input.dedupeStrategy ?? 'update';
  const existingActivitiesByFallbackSig = input.existingActivitiesByFallbackSig ?? new Map();

  const activityDecisions: ActivityDispositionDecision[] = [];
  const seenActivitySourceIds = new Set<string>();
  const seenInBatchFallbackActivitySigs = new Set<string>();

  for (const item of input.resolvedActivities) {
    const ext = item.activity.source_external_id?.trim() || null;
    if (ext) {
      if (seenActivitySourceIds.has(ext)) {
        activityDecisions.push({
          item,
          action: 'skip',
          reasonCode: 'duplicate_in_batch',
          errorMessage: `Duplicate activity external ID "${ext}" within batch`,
          existingRecordId: null,
          existingUpdatedAt: null,
          matchReason: 'external_id',
          matchKey: `external_id:${ext}`,
        });
        continue;
      }
      seenActivitySourceIds.add(ext);
      const existing = input.existingActivitiesByExtId.get(ext);
      if (existing) {
        if (dedupeStrategy === 'fail') {
          activityDecisions.push({
            item,
            action: 'fail',
            reasonCode: 'dedupe_conflict',
            errorMessage: `Duplicate activity external ID "${ext}" matched existing activity ${existing.id} under dedupe_strategy=fail`,
            existingRecordId: existing.id,
            existingUpdatedAt: existing.updatedAt,
            matchReason: 'external_id',
            matchKey: `external_id:${ext}`,
          });
        } else {
          activityDecisions.push({
            item,
            action: 'skip',
            reasonCode: 'duplicate_existing_activity',
            errorMessage: `Activity external ID "${ext}" already exists`,
            existingRecordId: existing.id,
            existingUpdatedAt: existing.updatedAt,
            matchReason: 'external_id',
            matchKey: `external_id:${ext}`,
          });
        }
        continue;
      }
      activityDecisions.push({
        item,
        action: 'create',
        reasonCode: null,
        errorMessage: null,
        existingRecordId: null,
        existingUpdatedAt: null,
        matchReason: 'new_record',
        matchKey: null,
      });
      continue;
    }

    const sig = buildUnkeyedActivityFallbackSignature({
      source,
      entityType: 'activity',
      objectSlug: item.objectSlug,
      targetKey: item.targetKey,
      kind: item.activity.kind,
      occurredAt: item.activity.occurred_at,
      summary: item.activity.summary,
      bodyText: item.activity.body_text,
    });
    if (seenInBatchFallbackActivitySigs.has(sig)) {
      activityDecisions.push({
        item,
        action: 'skip',
        reasonCode: 'duplicate_in_batch',
        errorMessage: `Duplicate unkeyed ${item.activity.kind} "${item.activity.summary.slice(0, 120)}" within batch`,
        existingRecordId: null,
        existingUpdatedAt: null,
        matchReason: 'fallback_signature',
        matchKey: 'fallback_signature',
      });
      continue;
    }
    seenInBatchFallbackActivitySigs.add(sig);

    const existing = existingActivitiesByFallbackSig.get(sig);
    if (existing) {
      if (dedupeStrategy === 'fail') {
        activityDecisions.push({
          item,
          action: 'fail',
          reasonCode: 'dedupe_conflict',
          errorMessage: `Duplicate unkeyed ${item.activity.kind} "${item.activity.summary.slice(0, 120)}" matched existing activity ${existing.id} under dedupe_strategy=fail`,
          existingRecordId: existing.id,
          existingUpdatedAt: existing.updatedAt,
          matchReason: 'fallback_signature',
          matchKey: 'fallback_signature',
        });
      } else {
        activityDecisions.push({
          item,
          action: 'skip',
          reasonCode: 'duplicate_existing_activity',
          errorMessage: `Unkeyed ${item.activity.kind} "${item.activity.summary.slice(0, 120)}" already exists on target record`,
          existingRecordId: existing.id,
          existingUpdatedAt: existing.updatedAt,
          matchReason: 'fallback_signature',
          matchKey: 'fallback_signature',
        });
      }
      continue;
    }

    activityDecisions.push({
      item,
      action: 'create',
      reasonCode: null,
      errorMessage: null,
      existingRecordId: null,
      existingUpdatedAt: null,
      matchReason: 'new_record',
      matchKey: null,
    });
  }

  const taskDecisions: TaskDispositionDecision[] = [];
  const seenTaskSourceIds = new Set<string>();
  const seenInBatchFallbackTaskSigs = new Set<string>();

  for (const item of input.resolvedTasks) {
    const ext = item.activity.source_external_id?.trim() || null;
    if (ext) {
      if (seenTaskSourceIds.has(ext)) {
        taskDecisions.push({
          item,
          action: 'skip',
          reasonCode: 'duplicate_in_batch',
          errorMessage: `Duplicate task external ID "${ext}" within batch`,
          existingRecordId: null,
          existingUpdatedAt: null,
          matchReason: 'external_id',
          matchKey: `external_id:${ext}`,
        });
        continue;
      }
      seenTaskSourceIds.add(ext);
      const existing = input.existingTasksByExtId.get(ext);
      if (existing) {
        if (dedupeStrategy === 'fail') {
          taskDecisions.push({
            item,
            action: 'fail',
            reasonCode: 'dedupe_conflict',
            errorMessage: `Duplicate task external ID "${ext}" matched existing task ${existing.id} under dedupe_strategy=fail`,
            existingRecordId: existing.id,
            existingUpdatedAt: existing.updatedAt,
            matchReason: 'external_id',
            matchKey: `external_id:${ext}`,
          });
        } else {
          taskDecisions.push({
            item,
            action: 'skip',
            reasonCode: 'duplicate_existing_task',
            errorMessage: `Task external ID "${ext}" already exists`,
            existingRecordId: existing.id,
            existingUpdatedAt: existing.updatedAt,
            matchReason: 'external_id',
            matchKey: `external_id:${ext}`,
          });
        }
        continue;
      }
      taskDecisions.push({
        item,
        action: 'create',
        reasonCode: null,
        errorMessage: null,
        existingRecordId: null,
        existingUpdatedAt: null,
        matchReason: 'new_record',
        matchKey: null,
      });
      continue;
    }

    const sig = buildUnkeyedTaskFallbackSignature({
      objectSlug: item.objectSlug,
      targetKey: item.targetKey,
      title: item.activity.summary,
      dueAt: item.activity.due_at,
      occurredAt: item.activity.occurred_at,
      description: item.activity.body_text,
    });
    if (seenInBatchFallbackTaskSigs.has(sig)) {
      taskDecisions.push({
        item,
        action: 'skip',
        reasonCode: 'duplicate_in_batch',
        errorMessage: `Duplicate unkeyed task "${item.activity.summary.slice(0, 120)}" within batch`,
        existingRecordId: null,
        existingUpdatedAt: null,
        matchReason: 'fallback_signature',
        matchKey: 'fallback_signature',
      });
      continue;
    }
    seenInBatchFallbackTaskSigs.add(sig);

    const existing = input.existingTasksByFallbackSig.get(sig);
    if (existing) {
      if (dedupeStrategy === 'fail') {
        taskDecisions.push({
          item,
          action: 'fail',
          reasonCode: 'dedupe_conflict',
          errorMessage: `Duplicate unkeyed task "${item.activity.summary.slice(0, 120)}" matched existing task ${existing.id} under dedupe_strategy=fail`,
          existingRecordId: existing.id,
          existingUpdatedAt: existing.updatedAt,
          matchReason: 'fallback_signature',
          matchKey: 'fallback_signature',
        });
      } else {
        taskDecisions.push({
          item,
          action: 'skip',
          reasonCode: 'duplicate_existing_task',
          errorMessage: `Task "${item.activity.summary.slice(0, 120)}" already exists on target record`,
          existingRecordId: existing.id,
          existingUpdatedAt: existing.updatedAt,
          matchReason: 'fallback_signature',
          matchKey: 'fallback_signature',
        });
      }
      continue;
    }

    taskDecisions.push({
      item,
      action: 'create',
      reasonCode: null,
      errorMessage: null,
      existingRecordId: null,
      existingUpdatedAt: null,
      matchReason: 'new_record',
      matchKey: null,
    });
  }

  return { activityDecisions, taskDecisions };
}

export async function migrateActivitiesAndTasksTx(
  txCtx: MigrationTxContext,
  activities: readonly ParsedIncumbentActivity[],
): Promise<{
  activitiesCreated: number;
  activitiesSkipped: number;
  activitiesOrphaned: number;
  tasksCreated: number;
  tasksSkipped: number;
  tasksOrphaned: number;
}> {
  if (activities.length === 0) {
    return {
      activitiesCreated: 0,
      activitiesSkipped: 0,
      activitiesOrphaned: 0,
      tasksCreated: 0,
      tasksSkipped: 0,
      tasksOrphaned: 0,
    };
  }

  const {
    client,
    ctx,
    migCtx,
    input,
    dryRun,
    extRefKey,
    importBatchId,
    warnings,
    companyIdByDomain,
    companyIdByExtId,
    dryCompanyKeyByDomain,
    dryCompanyKeyByExtId,
    personIdByEmail,
    personIdByExtId,
    dryPersonKeyByEmail,
    dryPersonKeyByExtId,
    dealIdByExtId,
    dryDealKeyByExtId,
  } = txCtx;

  const dealMap = dealIdByExtId ?? new Map<string, string>();
  const dryDealMap = dryDealKeyByExtId ?? new Map<string, string>();
  const sourceProvider = input.source as MigrationV2Source;
  const migrationJobId = txCtx.migrationJobId ?? null;

  // 1. Batch-lookup pre-existing referenced deals, people, and companies (0 DB loops!)
  const missingDealExtIds = new Set<string>();
  const missingContactExtIds = new Set<string>();
  const missingContactEmails = new Set<string>();
  const missingCompanyExtIds = new Set<string>();
  const missingCompanyDomains = new Set<string>();

  for (const a of activities) {
    for (const did of a.deal_external_ids) {
      if (!dealMap.has(did) && !dryDealMap.has(did)) missingDealExtIds.add(did);
    }
    for (const cid of a.contact_external_ids) {
      if (!personIdByExtId.has(cid) && !dryPersonKeyByExtId.has(cid)) missingContactExtIds.add(cid);
    }
    if (a.contact_email && !personIdByEmail.has(a.contact_email) && !dryPersonKeyByEmail.has(a.contact_email)) {
      missingContactEmails.add(a.contact_email);
    }
    for (const coid of a.company_external_ids) {
      if (!companyIdByExtId.has(coid) && !dryCompanyKeyByExtId.has(coid)) missingCompanyExtIds.add(coid);
    }
    if (a.company_domain && !companyIdByDomain.has(a.company_domain) && !dryCompanyKeyByDomain.has(a.company_domain)) {
      missingCompanyDomains.add(a.company_domain);
    }
  }

  if (missingDealExtIds.size > 0) {
    const dRes = await client.query<{ id: string; ext_id: string }>(
      `SELECT id, custom_fields->'external_refs'->>$1 AS ext_id
       FROM public.crm_deals
       WHERE archived_at IS NULL
         AND custom_fields->'external_refs'->>$1 = ANY($2::text[])`,
      [extRefKey, [...missingDealExtIds]],
    );
    for (const r of dRes.rows) {
      if (r.ext_id && !dealMap.has(r.ext_id)) dealMap.set(r.ext_id, r.id);
    }
  }

  if (missingContactExtIds.size > 0) {
    const pRes = await client.query<{ id: string; ext_id: string }>(
      `SELECT id, custom_fields->'external_refs'->>$1 AS ext_id
       FROM public.crm_people
       WHERE archived_at IS NULL
         AND custom_fields->'external_refs'->>$1 = ANY($2::text[])`,
      [extRefKey, [...missingContactExtIds]],
    );
    for (const r of pRes.rows) {
      if (r.ext_id && !personIdByExtId.has(r.ext_id)) personIdByExtId.set(r.ext_id, r.id);
    }
  }

  if (missingContactEmails.size > 0) {
    const resolvedIdentities = await resolvePeopleByEmailIdentitiesTx(client, ctx.orgId, [...missingContactEmails]);
    for (const [emailNorm, entry] of resolvedIdentities.entries()) {
      if (entry.status === 'resolved' && entry.personId && !personIdByEmail.has(emailNorm)) {
        personIdByEmail.set(emailNorm, entry.personId);
      }
    }
  }

  if (missingCompanyExtIds.size > 0 || missingCompanyDomains.size > 0) {
    const cRes = await client.query<{ id: string; domain_norm: string | null; ext_id: string | null }>(
      `SELECT id, domain_norm, external_refs->>$1 AS ext_id
       FROM public.crm_companies
       WHERE archived_at IS NULL
         AND (
           (cardinality($2::text[]) > 0 AND external_refs->>$1 = ANY($2::text[]))
           OR (cardinality($3::text[]) > 0 AND domain_norm = ANY($3::text[]))
         )`,
      [extRefKey, [...missingCompanyExtIds], [...missingCompanyDomains]],
    );
    for (const r of cRes.rows) {
      if (r.ext_id && !companyIdByExtId.has(r.ext_id)) companyIdByExtId.set(r.ext_id, r.id);
      if (r.domain_norm && !companyIdByDomain.has(r.domain_norm.toLowerCase())) {
        companyIdByDomain.set(r.domain_norm.toLowerCase(), r.id);
      }
    }
  }

  // 2. Resolve primary + secondary associations identically for Plan and Commit
  const resolvedActivities: ResolvedActivityTargetItem[] = [];
  const resolvedTasks: ResolvedActivityTargetItem[] = [];
  let activitiesOrphaned = 0;
  let tasksOrphaned = 0;

  for (const act of activities) {
    const matchedTargets: ResolvedAssociationTarget[] = [];
    const seenTargetKeys = new Set<string>();
    const unresolvedRefs: Array<{ kind: 'deal' | 'person' | 'company'; ref: string }> = [];

    const addTarget = (objectSlug: 'deal' | 'person' | 'company', recordId: string | null, targetKey: string) => {
      const k = `${objectSlug}:${targetKey}`;
      if (seenTargetKeys.has(k)) return;
      seenTargetKeys.add(k);
      matchedTargets.push({ objectSlug, recordId, targetKey });
    };

    for (const did of act.deal_external_ids) {
      const id = dealMap.get(did);
      if (id) {
        addTarget('deal', id, id);
      } else if (dryRun && dryDealMap.has(did)) {
        addTarget('deal', null, dryDealMap.get(did)!);
      } else {
        unresolvedRefs.push({ kind: 'deal', ref: did });
      }
    }

    for (const cid of act.contact_external_ids) {
      const id = personIdByExtId.get(cid);
      if (id) {
        addTarget('person', id, id);
      } else if (dryRun && dryPersonKeyByExtId.has(cid)) {
        addTarget('person', null, dryPersonKeyByExtId.get(cid)!);
      } else {
        unresolvedRefs.push({ kind: 'person', ref: cid });
      }
    }

    if (act.contact_email) {
      const id = personIdByEmail.get(act.contact_email);
      if (id) {
        addTarget('person', id, id);
      } else if (dryRun && dryPersonKeyByEmail.has(act.contact_email)) {
        addTarget('person', null, dryPersonKeyByEmail.get(act.contact_email)!);
      } else {
        unresolvedRefs.push({ kind: 'person', ref: act.contact_email });
      }
    }

    for (const coid of act.company_external_ids) {
      const id = companyIdByExtId.get(coid);
      if (id) {
        addTarget('company', id, id);
      } else if (dryRun && dryCompanyKeyByExtId.has(coid)) {
        addTarget('company', null, dryCompanyKeyByExtId.get(coid)!);
      } else {
        unresolvedRefs.push({ kind: 'company', ref: coid });
      }
    }

    if (act.company_domain) {
      const id = companyIdByDomain.get(act.company_domain);
      if (id) {
        addTarget('company', id, id);
      } else if (dryRun && dryCompanyKeyByDomain.has(act.company_domain)) {
        addTarget('company', null, dryCompanyKeyByDomain.get(act.company_domain)!);
      } else {
        unresolvedRefs.push({ kind: 'company', ref: act.company_domain });
      }
    }

    const primary = matchedTargets[0];
    if (!primary) {
      const entityType: 'task' | 'activity' = act.kind === 'task' ? 'task' : 'activity';
      if (entityType === 'task') tasksOrphaned += 1;
      else activitiesOrphaned += 1;

      const targetEntityType: MigrationV2ItemEntityType = act.deal_external_id
        ? 'deal'
        : act.contact_external_id || act.contact_email
          ? 'person'
          : 'company';
      const targetRef =
        act.deal_external_id ??
        act.contact_external_id ??
        act.contact_email ??
        act.company_external_id ??
        act.company_domain ??
        '(missing association key)';
      const reason = `No matching ${targetEntityType} found for reference "${targetRef}" on ${entityType} "${act.summary}"`;
      pushOrphanedAssociation(txCtx, {
        entity_type: entityType,
        source_row_number: act.source_row_number,
        source_external_id: act.source_external_id,
        target_entity_type: targetEntityType,
        target_ref: targetRef,
        reason,
      });
      pushJobItem(txCtx, {
        entityType,
        action: 'orphaned',
        recordId: null,
        sourceRowNumber: act.source_row_number,
        sourceExternalId: act.source_external_id,
        reasonCode: 'orphaned_association',
        errorMessage: reason,
        beforeSnapshot: null,
        recordUpdatedAtAfter: null,
      });
      continue;
    }

    if (unresolvedRefs.length > 0) {
      const entityType = act.kind === 'task' ? 'task' : 'activity';
      warnings.push(
        `${input.source}: unresolved secondary association(s) (${unresolvedRefs.map((u) => `${u.kind}:${u.ref}`).join(', ')}) on ${entityType} "${act.summary}" at row ${act.source_row_number}`,
      );
    }

    const resolvedItem: ResolvedActivityTargetItem = {
      activity: act,
      objectSlug: primary.objectSlug,
      recordId: primary.recordId,
      targetKey: primary.targetKey,
      secondaryTargets: matchedTargets.slice(1),
    };
    if (act.kind === 'task') {
      resolvedTasks.push(resolvedItem);
    } else {
      resolvedActivities.push(resolvedItem);
    }
  }

  // 3. Batch-load existing activity & task identity/fallback state (0 DB loops!)
  const keyedActIds = [
    ...new Set(
      resolvedActivities
        .map((x) => x.activity.source_external_id?.trim())
        .filter((v): v is string => Boolean(v)),
    ),
  ];
  const existingActivitiesByExtId = new Map<string, { id: string; updatedAt: string | null }>();
  if (keyedActIds.length > 0) {
    const exActRes = await client.query<{ id: string; source_external_id: string; created_at: string }>(
      `SELECT id, source_external_id, created_at::text
       FROM public.crm_activities
       WHERE source_vendor = $1 AND source_external_id = ANY($2::text[])`,
      [input.source, keyedActIds],
    );
    for (const r of exActRes.rows) {
      existingActivitiesByExtId.set(r.source_external_id, { id: r.id, updatedAt: r.created_at });
    }
    const idMap = await lookupSourceIdentitiesTx(client, {
      sourceProvider,
      sourceObjectType: 'activity',
      sourceRecordIds: keyedActIds,
    });
    const missingFromDirect = [...idMap.values()]
      .filter((r) => !existingActivitiesByExtId.has(r.source_record_id))
      .map((r) => r.target_record_id);
    if (missingFromDirect.length > 0) {
      const liveRes = await client.query<{ id: string; created_at: string }>(
        `SELECT id, created_at::text FROM public.crm_activities WHERE id = ANY($1::uuid[])`,
        [missingFromDirect],
      );
      const liveById = new Map(liveRes.rows.map((r) => [r.id, r.created_at]));
      for (const [srcId, entry] of idMap.entries()) {
        if (existingActivitiesByExtId.has(srcId)) continue;
        const createdAt = liveById.get(entry.target_record_id);
        if (createdAt !== undefined) {
          existingActivitiesByExtId.set(srcId, { id: entry.target_record_id, updatedAt: createdAt });
        }
      }
    }
  }

  const unkeyedActivitiesWithRecordId = resolvedActivities.filter(
    (a) => !(a.activity.source_external_id?.trim()) && Boolean(a.recordId),
  );
  const existingActivitiesByFallbackSig = new Map<string, { id: string; updatedAt: string | null }>();
  if (unkeyedActivitiesWithRecordId.length > 0) {
    const actRecordIds = [...new Set(unkeyedActivitiesWithRecordId.map((a) => a.recordId!))];
    const exActFallbackRes = await client.query<{
      id: string;
      object_slug: string;
      record_id: string;
      kind: string;
      summary: string;
      body_text: string | null;
      source_vendor: string | null;
      occurred_at: string;
      created_at: string;
    }>(
      `SELECT id, object_slug, record_id, kind, summary, body_text, source_vendor, occurred_at::text, created_at::text
       FROM public.crm_activities
       WHERE source_vendor = $1
         AND source_external_id IS NULL
         AND record_id = ANY($2::uuid[])`,
      [input.source, actRecordIds],
    );
    for (const r of exActFallbackRes.rows) {
      const sig = buildUnkeyedActivityFallbackSignature({
        source: r.source_vendor ?? input.source,
        entityType: 'activity',
        objectSlug: r.object_slug,
        targetKey: r.record_id,
        kind: r.kind,
        occurredAt: r.occurred_at,
        summary: r.summary,
        bodyText: r.body_text,
      });
      if (!existingActivitiesByFallbackSig.has(sig)) {
        existingActivitiesByFallbackSig.set(sig, { id: r.id, updatedAt: r.created_at });
      }
      if (r.occurred_at === r.created_at) {
        const datelessSig = buildUnkeyedActivityFallbackSignature({
          source: r.source_vendor ?? input.source,
          entityType: 'activity',
          objectSlug: r.object_slug,
          targetKey: r.record_id,
          kind: r.kind,
          occurredAt: null,
          summary: r.summary,
          bodyText: r.body_text,
        });
        if (!existingActivitiesByFallbackSig.has(datelessSig)) {
          existingActivitiesByFallbackSig.set(datelessSig, { id: r.id, updatedAt: r.created_at });
        }
      }
    }
  }

  const keyedTaskIds = [
    ...new Set(
      resolvedTasks
        .map((x) => x.activity.source_external_id?.trim())
        .filter((v): v is string => Boolean(v)),
    ),
  ];
  const existingTasksByExtId = new Map<string, { id: string; updatedAt: string | null }>();
  if (keyedTaskIds.length > 0) {
    const taskIdMap = await lookupSourceIdentitiesTx(client, {
      sourceProvider,
      sourceObjectType: 'task',
      sourceRecordIds: keyedTaskIds,
    });
    const mappedTaskIds = [...new Set([...taskIdMap.values()].map((r) => r.target_record_id))];
    if (mappedTaskIds.length > 0) {
      const liveTasksRes = await client.query<{ id: string; updated_at: string }>(
        `SELECT id, updated_at::text FROM public.crm_tasks WHERE id = ANY($1::uuid[])`,
        [mappedTaskIds],
      );
      const liveTaskUpdatedById = new Map(liveTasksRes.rows.map((r) => [r.id, r.updated_at]));
      for (const [srcId, entry] of taskIdMap.entries()) {
        const upd = liveTaskUpdatedById.get(entry.target_record_id);
        if (upd !== undefined) {
          existingTasksByExtId.set(srcId, { id: entry.target_record_id, updatedAt: upd });
        }
      }
    }
  }

  const unkeyedTasksWithRecordId = resolvedTasks.filter(
    (t) => !(t.activity.source_external_id?.trim()) && Boolean(t.recordId),
  );
  const existingTasksByFallbackSig = new Map<string, { id: string; updatedAt: string | null }>();
  if (unkeyedTasksWithRecordId.length > 0) {
    const recordIds = [...new Set(unkeyedTasksWithRecordId.map((t) => t.recordId!))];
    const exTaskRes = await client.query<{
      id: string;
      object_slug: string | null;
      record_id: string | null;
      title: string;
      description: string | null;
      due_at: string | null;
      occurred_at: string | null;
      updated_at: string;
    }>(
      `SELECT id, object_slug, record_id, title, description, due_at::text, occurred_at::text, updated_at::text
       FROM public.crm_tasks
       WHERE record_id = ANY($1::uuid[])`,
      [recordIds],
    );
    for (const r of exTaskRes.rows) {
      const sig = buildUnkeyedTaskFallbackSignature({
        objectSlug: r.object_slug ?? '',
        targetKey: r.record_id ?? '',
        title: r.title,
        dueAt: r.due_at,
        occurredAt: r.occurred_at,
        description: r.description,
      });
      if (!existingTasksByFallbackSig.has(sig)) {
        existingTasksByFallbackSig.set(sig, { id: r.id, updatedAt: r.updated_at });
      }
    }
  }

  // 4. Execute the EXACT SAME unified disposition engine for BOTH Plan and Commit!
  const dedupeStrategy = txCtx.dedupeStrategy ?? input.dedupeStrategy ?? 'update';
  const { activityDecisions, taskDecisions } = computeActivityAndTaskDispositions({
    source: input.source,
    dedupeStrategy,
    resolvedActivities,
    resolvedTasks,
    existingActivitiesByExtId,
    existingActivitiesByFallbackSig,
    existingTasksByExtId,
    existingTasksByFallbackSig,
  });

  let activitiesCreated = 0;
  let activitiesSkipped = 0;
  let tasksCreated = 0;
  let tasksSkipped = 0;

  if (dryRun) {
    for (const d of activityDecisions) {
      const act = d.item.activity;
      if (d.action === 'fail') {
        if (d.existingRecordId) {
          txCtx.dedupeConflicts?.push({
            entity_type: 'activity',
            source_row_number: act.source_row_number,
            source_external_id: act.source_external_id,
            matched_record_id: d.existingRecordId,
            match_key: d.matchKey ?? 'fallback_signature',
            reason: 'duplicate_record',
            message: d.errorMessage ?? 'Duplicate existing activity under dedupe_strategy=fail',
          });
        }
        pushJobItem(txCtx, {
          entityType: 'activity',
          action: 'rejected',
          recordId: d.existingRecordId,
          sourceRowNumber: act.source_row_number,
          sourceExternalId: act.source_external_id,
          reasonCode: 'dedupe_conflict',
          errorMessage: d.errorMessage,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
          targetUpdatedAt: d.existingUpdatedAt,
          matchReason: d.matchReason,
          warnings: act.warnings,
          originalBodyLength: act.original_body_length,
          storedBodyLength: act.stored_body_length,
          contentPreserved: act.content_preserved,
        });
      } else if (d.action === 'skip') {
        activitiesSkipped += 1;
        pushJobItem(txCtx, {
          entityType: 'activity',
          action: 'skipped',
          recordId: d.existingRecordId,
          sourceRowNumber: act.source_row_number,
          sourceExternalId: act.source_external_id,
          reasonCode: d.reasonCode,
          errorMessage: d.errorMessage,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
          targetUpdatedAt: d.existingUpdatedAt,
          matchReason: d.matchReason,
          warnings: act.warnings,
          originalBodyLength: act.original_body_length,
          storedBodyLength: act.stored_body_length,
          contentPreserved: act.content_preserved,
        });
      } else {
        activitiesCreated += 1;
        pushPlanDisposition(txCtx, {
          entityType: 'activity',
          action: 'created',
          sourceRowNumber: act.source_row_number,
          sourceExternalId: act.source_external_id,
          targetRecordId: d.item.recordId ?? null,
          targetUpdatedAt: null,
          reasonCode: null,
          matchReason: d.matchReason,
          warnings: act.warnings,
          originalBodyLength: act.original_body_length,
          storedBodyLength: act.stored_body_length,
          contentPreserved: act.content_preserved,
        });
      }
    }
    for (const d of taskDecisions) {
      const act = d.item.activity;
      if (d.action === 'fail') {
        if (d.existingRecordId) {
          txCtx.dedupeConflicts?.push({
            entity_type: 'task',
            source_row_number: act.source_row_number,
            source_external_id: act.source_external_id,
            matched_record_id: d.existingRecordId,
            match_key: d.matchKey ?? 'fallback_signature',
            reason: 'duplicate_record',
            message: d.errorMessage ?? 'Duplicate existing task under dedupe_strategy=fail',
          });
        }
        pushJobItem(txCtx, {
          entityType: 'task',
          action: 'rejected',
          recordId: d.existingRecordId,
          sourceRowNumber: act.source_row_number,
          sourceExternalId: act.source_external_id,
          reasonCode: 'dedupe_conflict',
          errorMessage: d.errorMessage,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
          targetUpdatedAt: d.existingUpdatedAt,
          matchReason: d.matchReason,
          warnings: act.warnings,
          originalBodyLength: act.original_body_length,
          storedBodyLength: act.stored_body_length,
          contentPreserved: act.content_preserved,
        });
      } else if (d.action === 'skip') {
        tasksSkipped += 1;
        pushJobItem(txCtx, {
          entityType: 'task',
          action: 'skipped',
          recordId: d.existingRecordId,
          sourceRowNumber: act.source_row_number,
          sourceExternalId: act.source_external_id,
          reasonCode: d.reasonCode,
          errorMessage: d.errorMessage,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
          targetUpdatedAt: d.existingUpdatedAt,
          matchReason: d.matchReason,
          warnings: act.warnings,
          originalBodyLength: act.original_body_length,
          storedBodyLength: act.stored_body_length,
          contentPreserved: act.content_preserved,
        });
      } else {
        tasksCreated += 1;
        pushPlanDisposition(txCtx, {
          entityType: 'task',
          action: 'created',
          sourceRowNumber: act.source_row_number,
          sourceExternalId: act.source_external_id,
          targetRecordId: d.item.recordId ?? null,
          targetUpdatedAt: null,
          reasonCode: null,
          matchReason: d.matchReason,
          warnings: act.warnings,
          originalBodyLength: act.original_body_length,
          storedBodyLength: act.stored_body_length,
          contentPreserved: act.content_preserved,
        });
      }
    }
    return {
      activitiesCreated,
      activitiesSkipped,
      activitiesOrphaned,
      tasksCreated,
      tasksSkipped,
      tasksOrphaned,
    };
  }

  // 5. Commit path: execute the exact decided creates + record skips/conflicts, source identities, & secondary links
  const sourceIdentitiesToUpsert: Array<{
    entry: SourceIdentityEntry;
    item: MigrationJobItemRecordInput | null;
  }> = [];
  const toCreateKeyedActivities: ResolvedActivityTargetItem[] = [];
  const toCreateUnkeyedActivities: ResolvedActivityTargetItem[] = [];

  for (const d of activityDecisions) {
    if (d.action === 'fail') {
      if (d.existingRecordId) {
        txCtx.dedupeConflicts?.push({
          entity_type: 'activity',
          source_row_number: d.item.activity.source_row_number,
          source_external_id: d.item.activity.source_external_id,
          matched_record_id: d.existingRecordId,
          match_key: d.matchKey ?? 'fallback_signature',
          reason: 'duplicate_record',
          message: d.errorMessage ?? 'Duplicate existing activity under dedupe_strategy=fail',
        });
      }
      pushJobItem(txCtx, {
        entityType: 'activity',
        action: 'rejected',
        recordId: d.existingRecordId,
        sourceRowNumber: d.item.activity.source_row_number,
        sourceExternalId: d.item.activity.source_external_id,
        reasonCode: 'dedupe_conflict',
        errorMessage: d.errorMessage,
        beforeSnapshot: null,
        recordUpdatedAtAfter: null,
      });
    } else if (d.action === 'skip') {
      activitiesSkipped += 1;
      pushJobItem(txCtx, {
        entityType: 'activity',
        action: 'skipped',
        recordId: d.existingRecordId,
        sourceRowNumber: d.item.activity.source_row_number,
        sourceExternalId: d.item.activity.source_external_id,
        reasonCode: d.reasonCode,
        errorMessage: d.errorMessage,
        beforeSnapshot: null,
        recordUpdatedAtAfter: null,
      });
    } else if (d.item.activity.source_external_id?.trim()) {
      toCreateKeyedActivities.push(d.item);
    } else {
      toCreateUnkeyedActivities.push(d.item);
    }
  }

  const queueSecondaryLinksForRecord = (
    sourceObjectSlug: 'activity' | 'task',
    sourceRecordId: string,
    secondaryTargets: readonly ResolvedAssociationTarget[],
  ) => {
    for (const sec of secondaryTargets) {
      if (!sec.recordId) continue;
      queueSecondaryLink(txCtx, {
        relationSlug: `associated_${sec.objectSlug}`,
        sourceObjectSlug,
        sourceRecordId,
        targetObjectSlug: sec.objectSlug,
        targetRecordId: sec.recordId,
        role: 'secondary',
        metadata: { migrated_from: input.source, import_batch_id: importBatchId },
      });
    }
  };

  if (toCreateKeyedActivities.length > 0) {
    const insRes = await client.query<{
      id: string;
      source_external_id: string;
      created_at: string;
    }>(
      `INSERT INTO public.crm_activities
         (org_id, object_slug, record_id, kind, summary, body_text, visibility_level, actor_kind, actor_id, occurred_at, source_vendor, source_external_id)
       SELECT $1, u.object_slug, u.record_id, u.kind, u.summary, u.body_text, 'workspace', $10, u.actor_id, COALESCE(u.occurred_at, now()), $11, u.source_external_id
       FROM unnest(
         $2::text[], $3::uuid[], $4::text[], $5::text[], $6::text[], $7::text[], $8::timestamptz[], $9::text[]
       ) AS u(object_slug, record_id, kind, summary, body_text, actor_id, occurred_at, source_external_id)
       ON CONFLICT (org_id, source_vendor, source_external_id)
         WHERE source_vendor IS NOT NULL AND source_external_id IS NOT NULL
       DO NOTHING
       RETURNING id, source_external_id, created_at::text`,
      [
        ctx.orgId,
        toCreateKeyedActivities.map((x) => x.objectSlug),
        toCreateKeyedActivities.map((x) => x.recordId!),
        toCreateKeyedActivities.map((x) => x.activity.kind),
        toCreateKeyedActivities.map((x) => x.activity.summary),
        toCreateKeyedActivities.map((x) => x.activity.body_text),
        toCreateKeyedActivities.map((x) => x.activity.owner_id ?? migCtx.actorId),
        toCreateKeyedActivities.map((x) => x.activity.occurred_at),
        toCreateKeyedActivities.map((x) => x.activity.source_external_id!.trim()),
        migCtx.actorKind,
        input.source,
      ],
    );
    const insertedByExtId = new Map(insRes.rows.map((r) => [r.source_external_id, r]));
    for (const item of toCreateKeyedActivities) {
      const ext = item.activity.source_external_id!.trim();
      const created = insertedByExtId.get(ext);
      if (created) {
        activitiesCreated += 1;
        const jobItem = pushJobItem(txCtx, {
          entityType: 'activity',
          action: 'created',
          recordId: created.id,
          sourceRowNumber: item.activity.source_row_number,
          sourceExternalId: ext,
          reasonCode: null,
          errorMessage: null,
          beforeSnapshot: null,
          recordUpdatedAtAfter: created.created_at,
        });
        sourceIdentitiesToUpsert.push({
          entry: {
            sourceProvider,
            sourceObjectType: 'activity',
            sourceRecordId: ext,
            targetEntityType: 'activity',
            targetRecordId: created.id,
            lastJobId: migrationJobId,
          },
          item: jobItem,
        });
        queueSecondaryLinksForRecord('activity', created.id, item.secondaryTargets);
      } else {
        activitiesSkipped += 1;
        pushJobItem(txCtx, {
          entityType: 'activity',
          action: 'skipped',
          recordId: null,
          sourceRowNumber: item.activity.source_row_number,
          sourceExternalId: ext,
          reasonCode: 'duplicate_existing_activity',
          errorMessage: `Activity external ID "${ext}" already exists`,
          beforeSnapshot: null,
          recordUpdatedAtAfter: null,
        });
      }
    }
  }

  if (toCreateUnkeyedActivities.length > 0) {
    const insRes = await client.query<{ id: string; created_at: string }>(
      `INSERT INTO public.crm_activities
         (org_id, object_slug, record_id, kind, summary, body_text, visibility_level, actor_kind, actor_id, occurred_at, source_vendor)
       SELECT $1, u.object_slug, u.record_id, u.kind, u.summary, u.body_text, 'workspace', $9, u.actor_id, COALESCE(u.occurred_at, now()), $10
       FROM unnest(
         $2::text[], $3::uuid[], $4::text[], $5::text[], $6::text[], $7::text[], $8::timestamptz[]
       ) AS u(object_slug, record_id, kind, summary, body_text, actor_id, occurred_at)
       RETURNING id, created_at::text`,
      [
        ctx.orgId,
        toCreateUnkeyedActivities.map((x) => x.objectSlug),
        toCreateUnkeyedActivities.map((x) => x.recordId!),
        toCreateUnkeyedActivities.map((x) => x.activity.kind),
        toCreateUnkeyedActivities.map((x) => x.activity.summary),
        toCreateUnkeyedActivities.map((x) => x.activity.body_text),
        toCreateUnkeyedActivities.map((x) => x.activity.owner_id ?? migCtx.actorId),
        toCreateUnkeyedActivities.map((x) => x.activity.occurred_at),
        migCtx.actorKind,
        input.source,
      ],
    );
    insRes.rows.forEach((r, idx) => {
      activitiesCreated += 1;
      const src = toCreateUnkeyedActivities[idx]!;
      pushJobItem(txCtx, {
        entityType: 'activity',
        action: 'created',
        recordId: r.id,
        sourceRowNumber: src.activity.source_row_number,
        sourceExternalId: null,
        reasonCode: null,
        errorMessage: null,
        beforeSnapshot: null,
        recordUpdatedAtAfter: r.created_at,
      });
      queueSecondaryLinksForRecord('activity', r.id, src.secondaryTargets);
    });
  }

  const toInsertTasks: ResolvedActivityTargetItem[] = [];
  for (const d of taskDecisions) {
    if (d.action === 'fail') {
      if (d.existingRecordId) {
        txCtx.dedupeConflicts?.push({
          entity_type: 'task',
          source_row_number: d.item.activity.source_row_number,
          source_external_id: d.item.activity.source_external_id,
          matched_record_id: d.existingRecordId,
          match_key: d.matchKey ?? 'fallback_signature',
          reason: 'duplicate_record',
          message: d.errorMessage ?? 'Duplicate existing task under dedupe_strategy=fail',
        });
      }
      pushJobItem(txCtx, {
        entityType: 'task',
        action: 'rejected',
        recordId: d.existingRecordId,
        sourceRowNumber: d.item.activity.source_row_number,
        sourceExternalId: d.item.activity.source_external_id,
        reasonCode: 'dedupe_conflict',
        errorMessage: d.errorMessage,
        beforeSnapshot: null,
        recordUpdatedAtAfter: null,
      });
    } else if (d.action === 'skip') {
      tasksSkipped += 1;
      pushJobItem(txCtx, {
        entityType: 'task',
        action: 'skipped',
        recordId: d.existingRecordId,
        sourceRowNumber: d.item.activity.source_row_number,
        sourceExternalId: d.item.activity.source_external_id,
        reasonCode: d.reasonCode,
        errorMessage: d.errorMessage,
        beforeSnapshot: null,
        recordUpdatedAtAfter: null,
      });
    } else {
      toInsertTasks.push(d.item);
    }
  }

  if (toInsertTasks.length > 0) {
    const tRes = await client.query<{ id: string; updated_at: string }>(
      `INSERT INTO public.crm_tasks
         (org_id, object_slug, record_id, title, description, status, priority, assignee_id, due_at, occurred_at)
       SELECT $1, u.object_slug, u.record_id, u.title, u.description, u.status, u.priority, u.assignee_id, u.due_at, u.occurred_at
       FROM unnest(
         $2::text[], $3::uuid[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::timestamptz[], $10::timestamptz[]
       ) AS u(object_slug, record_id, title, description, status, priority, assignee_id, due_at, occurred_at)
       RETURNING id, updated_at::text`,
      [
        ctx.orgId,
        toInsertTasks.map((x) => x.objectSlug),
        toInsertTasks.map((x) => x.recordId!),
        toInsertTasks.map((x) => x.activity.summary),
        toInsertTasks.map((x) => x.activity.body_text),
        toInsertTasks.map((x) => x.activity.task_status),
        toInsertTasks.map((x) => x.activity.task_priority),
        toInsertTasks.map((x) => x.activity.owner_id ?? migCtx.actorId),
        toInsertTasks.map((x) => x.activity.due_at),
        toInsertTasks.map((x) => x.activity.occurred_at),
      ],
    );
    tRes.rows.forEach((r, idx) => {
      tasksCreated += 1;
      const src = toInsertTasks[idx]!;
      const ext = src.activity.source_external_id?.trim() || null;
      const jobItem = pushJobItem(txCtx, {
        entityType: 'task',
        action: 'created',
        recordId: r.id,
        sourceRowNumber: src.activity.source_row_number,
        sourceExternalId: ext,
        reasonCode: null,
        errorMessage: null,
        beforeSnapshot: null,
        recordUpdatedAtAfter: r.updated_at,
      });
      if (ext) {
        sourceIdentitiesToUpsert.push({
          entry: {
            sourceProvider,
            sourceObjectType: 'task',
            sourceRecordId: ext,
            targetEntityType: 'task',
            targetRecordId: r.id,
            lastJobId: migrationJobId,
          },
          item: jobItem,
        });
      }
      queueSecondaryLinksForRecord('task', r.id, src.secondaryTargets);
    });
  }

  if (sourceIdentitiesToUpsert.length > 0) {
    const upsertResult = await upsertSourceIdentitiesTx(
      client,
      ctx.orgId,
      sourceIdentitiesToUpsert.map((x) => x.entry),
    );
    attachSourceIdentitySnapshotsToJobItems(
      sourceIdentitiesToUpsert.filter(
        (x): x is { entry: SourceIdentityEntry; item: MigrationJobItemRecordInput } => x.item !== null,
      ),
      upsertResult.changes,
    );
  }

  return {
    activitiesCreated,
    activitiesSkipped,
    activitiesOrphaned,
    tasksCreated,
    tasksSkipped,
    tasksOrphaned,
  };
}
