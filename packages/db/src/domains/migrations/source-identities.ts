import type { PoolClient } from 'pg';
import type { MigrationV2Source } from '@archwayai/crm-contracts';
import type { MigrationJobItemRecordInput } from './types.js';

export type SourceIdentityObjectType = 'company' | 'person' | 'deal' | 'activity' | 'task' | 'list';

export interface SourceIdentityEntry {
  sourceProvider: MigrationV2Source;
  sourceWorkspace?: string;
  sourceObjectType: SourceIdentityObjectType;
  sourceRecordId: string;
  targetEntityType: SourceIdentityObjectType;
  targetRecordId: string;
  lastJobId: string | null;
}

export interface ExistingSourceIdentityRow {
  source_record_id: string;
  target_entity_type: SourceIdentityObjectType;
  target_record_id: string;
  last_job_id: string | null;
}

export interface SourceIdentitySnapshotEntry {
  source_provider: MigrationV2Source;
  source_workspace: string;
  source_object_type: SourceIdentityObjectType;
  source_record_id: string;
  change_kind: 'inserted' | 'repointed' | 'unchanged';
  previous_target_entity_type: SourceIdentityObjectType | null;
  previous_target_record_id: string | null;
  previous_last_job_id: string | null;
  target_entity_type: SourceIdentityObjectType;
  target_record_id: string;
}

export interface UpsertSourceIdentitiesResult {
  upsertedCount: number;
  changes: SourceIdentitySnapshotEntry[];
}

export interface RevertSourceIdentityTarget {
  entityType: SourceIdentityObjectType;
  recordId: string;
  wasCreated: boolean;
  /**
   * Chronological snapshot entries captured during this job's upsert(s).
   * `null` indicates a legacy job item without tracked identity snapshots.
   */
  trackedSnapshots: readonly SourceIdentitySnapshotEntry[] | null;
}

function sourceIdentityKey(
  provider: string,
  workspace: string,
  objectType: string,
  sourceRecordId: string,
): string {
  return `${provider}\u0000${workspace}\u0000${objectType}\u0000${sourceRecordId}`;
}

/**
 * Batched lookup of durable external source-record-ID mappings in
 * `public.crm_migration_source_identities` (0 DB loops).
 */
export async function lookupSourceIdentitiesTx(
  client: PoolClient,
  input: {
    sourceProvider: MigrationV2Source;
    sourceWorkspace?: string;
    sourceObjectType: SourceIdentityObjectType;
    sourceRecordIds: readonly string[];
  },
): Promise<Map<string, ExistingSourceIdentityRow>> {
  const uniqueIds = [...new Set(input.sourceRecordIds.map((s) => s.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) return new Map();

  const res = await client.query<ExistingSourceIdentityRow>(
    `SELECT source_record_id, target_entity_type, target_record_id, last_job_id
     FROM public.crm_migration_source_identities
     WHERE source_provider = $1
       AND source_workspace = $2
       AND source_object_type = $3
       AND source_record_id = ANY($4::text[])`,
    [input.sourceProvider, input.sourceWorkspace ?? '', input.sourceObjectType, uniqueIds],
  );
  return new Map(res.rows.map((r) => [r.source_record_id, r]));
}

/**
 * Batched upsert of durable external source-record-ID mappings into
 * `public.crm_migration_source_identities` (0 DB loops).
 *
 * Pre-reads existing mappings so:
 * - Unchanged mappings targeting the exact same record preserve their original `last_job_id`
 *   (rolling back a later update job NEVER deletes an earlier job's identity row).
 * - Repointed mappings snapshot `(previous_target_entity_type, previous_target_record_id, previous_last_job_id)`
 *   so rollback restores the prior mapping cleanly.
 * - Newly inserted mappings are recorded as `change_kind: 'inserted'` so rollback deletes them.
 */
export async function upsertSourceIdentitiesTx(
  client: PoolClient,
  orgId: string,
  entries: readonly SourceIdentityEntry[],
): Promise<UpsertSourceIdentitiesResult> {
  if (entries.length === 0) return { upsertedCount: 0, changes: [] };

  const deduped = new Map<string, SourceIdentityEntry & { sourceWorkspace: string }>();
  for (const e of entries) {
    const srcId = e.sourceRecordId.trim();
    if (!srcId || srcId.length > 256) continue;
    const ws = (e.sourceWorkspace ?? '').slice(0, 160);
    const key = sourceIdentityKey(e.sourceProvider, ws, e.sourceObjectType, srcId);
    deduped.set(key, { ...e, sourceWorkspace: ws, sourceRecordId: srcId });
  }
  const rows = [...deduped.values()];
  if (rows.length === 0) return { upsertedCount: 0, changes: [] };

  const existingRes = await client.query<{
    source_provider: MigrationV2Source;
    source_workspace: string;
    source_object_type: SourceIdentityObjectType;
    source_record_id: string;
    target_entity_type: SourceIdentityObjectType;
    target_record_id: string;
    last_job_id: string | null;
  }>(
    `SELECT si.source_provider, si.source_workspace, si.source_object_type, si.source_record_id,
            si.target_entity_type, si.target_record_id, si.last_job_id
     FROM public.crm_migration_source_identities AS si
     JOIN unnest($2::text[], $3::text[], $4::text[], $5::text[])
       AS u(source_provider, source_workspace, source_object_type, source_record_id)
       ON si.source_provider = u.source_provider
      AND si.source_workspace = u.source_workspace
      AND si.source_object_type = u.source_object_type
      AND si.source_record_id = u.source_record_id
     WHERE si.org_id = $1`,
    [
      orgId,
      rows.map((r) => r.sourceProvider),
      rows.map((r) => r.sourceWorkspace),
      rows.map((r) => r.sourceObjectType),
      rows.map((r) => r.sourceRecordId),
    ],
  );
  const existingByKey = new Map(
    existingRes.rows.map((r) => [
      sourceIdentityKey(r.source_provider, r.source_workspace, r.source_object_type, r.source_record_id),
      r,
    ]),
  );

  const changes: SourceIdentitySnapshotEntry[] = [];
  const rowsToWrite: Array<SourceIdentityEntry & { sourceWorkspace: string }> = [];

  for (const r of rows) {
    const key = sourceIdentityKey(r.sourceProvider, r.sourceWorkspace, r.sourceObjectType, r.sourceRecordId);
    const prev = existingByKey.get(key);
    if (!prev) {
      changes.push({
        source_provider: r.sourceProvider,
        source_workspace: r.sourceWorkspace,
        source_object_type: r.sourceObjectType,
        source_record_id: r.sourceRecordId,
        change_kind: 'inserted',
        previous_target_entity_type: null,
        previous_target_record_id: null,
        previous_last_job_id: null,
        target_entity_type: r.targetEntityType,
        target_record_id: r.targetRecordId,
      });
      rowsToWrite.push(r);
    } else if (
      prev.target_entity_type === r.targetEntityType &&
      prev.target_record_id === r.targetRecordId
    ) {
      changes.push({
        source_provider: r.sourceProvider,
        source_workspace: r.sourceWorkspace,
        source_object_type: r.sourceObjectType,
        source_record_id: r.sourceRecordId,
        change_kind: 'unchanged',
        previous_target_entity_type: prev.target_entity_type,
        previous_target_record_id: prev.target_record_id,
        previous_last_job_id: prev.last_job_id,
        target_entity_type: r.targetEntityType,
        target_record_id: r.targetRecordId,
      });
    } else {
      changes.push({
        source_provider: r.sourceProvider,
        source_workspace: r.sourceWorkspace,
        source_object_type: r.sourceObjectType,
        source_record_id: r.sourceRecordId,
        change_kind: 'repointed',
        previous_target_entity_type: prev.target_entity_type,
        previous_target_record_id: prev.target_record_id,
        previous_last_job_id: prev.last_job_id,
        target_entity_type: r.targetEntityType,
        target_record_id: r.targetRecordId,
      });
      rowsToWrite.push(r);
    }
  }

  if (rowsToWrite.length === 0) {
    return { upsertedCount: 0, changes };
  }

  const res = await client.query<{ id: string }>(
    `INSERT INTO public.crm_migration_source_identities
       (org_id, source_provider, source_workspace, source_object_type, source_record_id, target_entity_type, target_record_id, last_job_id, updated_at)
     SELECT $1, u.source_provider, u.source_workspace, u.source_object_type, u.source_record_id, u.target_entity_type, u.target_record_id, u.last_job_id, now()
     FROM unnest(
       $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::uuid[], $8::uuid[]
     ) AS u(source_provider, source_workspace, source_object_type, source_record_id, target_entity_type, target_record_id, last_job_id)
     ON CONFLICT (org_id, source_provider, source_workspace, source_object_type, source_record_id)
     DO UPDATE SET
       target_entity_type = EXCLUDED.target_entity_type,
       target_record_id = EXCLUDED.target_record_id,
       last_job_id = CASE
         WHEN public.crm_migration_source_identities.target_entity_type = EXCLUDED.target_entity_type
          AND public.crm_migration_source_identities.target_record_id = EXCLUDED.target_record_id
         THEN public.crm_migration_source_identities.last_job_id
         ELSE EXCLUDED.last_job_id
       END,
       updated_at = CASE
         WHEN public.crm_migration_source_identities.target_entity_type = EXCLUDED.target_entity_type
          AND public.crm_migration_source_identities.target_record_id = EXCLUDED.target_record_id
         THEN public.crm_migration_source_identities.updated_at
         ELSE now()
       END
     RETURNING id`,
    [
      orgId,
      rowsToWrite.map((r) => r.sourceProvider),
      rowsToWrite.map((r) => r.sourceWorkspace),
      rowsToWrite.map((r) => r.sourceObjectType),
      rowsToWrite.map((r) => r.sourceRecordId),
      rowsToWrite.map((r) => r.targetEntityType),
      rowsToWrite.map((r) => r.targetRecordId),
      rowsToWrite.map((r) => r.lastJobId),
    ],
  );
  return { upsertedCount: res.rows.length, changes };
}

/**
 * Attaches snapshotted source-identity changes onto the corresponding job items'
 * `beforeSnapshot.__source_identity_changes` array before `crm_migration_job_items` insertion.
 */
export function attachSourceIdentitySnapshotsToJobItems(
  links: ReadonlyArray<{ entry: SourceIdentityEntry; item: MigrationJobItemRecordInput }>,
  changes: readonly SourceIdentitySnapshotEntry[],
): void {
  if (links.length === 0) return;
  const changeByKey = new Map<string, SourceIdentitySnapshotEntry>();
  for (const ch of changes) {
    changeByKey.set(
      sourceIdentityKey(ch.source_provider, ch.source_workspace, ch.source_object_type, ch.source_record_id),
      ch,
    );
  }
  const attachedKeys = new Set<string>();
  for (const { entry, item } of links) {
    const srcId = entry.sourceRecordId.trim();
    if (!srcId || srcId.length > 256) continue;
    const ws = (entry.sourceWorkspace ?? '').slice(0, 160);
    const key = sourceIdentityKey(entry.sourceProvider, ws, entry.sourceObjectType, srcId);
    const snap = item.beforeSnapshot ? { ...item.beforeSnapshot } : {};
    const existingList = Array.isArray(snap.__source_identity_changes)
      ? [...(snap.__source_identity_changes as SourceIdentitySnapshotEntry[])]
      : [];
    const change = changeByKey.get(key);
    if (change && change.change_kind !== 'unchanged' && !attachedKeys.has(key)) {
      existingList.push(change);
      attachedKeys.add(key);
    }
    snap.__source_identity_changes = existingList;
    item.beforeSnapshot = snap;
  }
}

export function extractSourceIdentitySnapshotsFromBeforeJson(
  beforeSnapshot: Record<string, unknown> | null | undefined,
): SourceIdentitySnapshotEntry[] | null {
  if (!beforeSnapshot || !Array.isArray(beforeSnapshot.__source_identity_changes)) {
    return null;
  }
  const out: SourceIdentitySnapshotEntry[] = [];
  for (const raw of beforeSnapshot.__source_identity_changes) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const r = raw as Record<string, unknown>;
    if (
      typeof r.source_provider !== 'string' ||
      typeof r.source_object_type !== 'string' ||
      typeof r.source_record_id !== 'string' ||
      typeof r.change_kind !== 'string' ||
      typeof r.target_entity_type !== 'string' ||
      typeof r.target_record_id !== 'string'
    ) {
      continue;
    }
    if (r.change_kind !== 'inserted' && r.change_kind !== 'repointed' && r.change_kind !== 'unchanged') {
      continue;
    }
    out.push({
      source_provider: r.source_provider as MigrationV2Source,
      source_workspace: typeof r.source_workspace === 'string' ? r.source_workspace : '',
      source_object_type: r.source_object_type as SourceIdentityObjectType,
      source_record_id: r.source_record_id,
      change_kind: r.change_kind,
      previous_target_entity_type:
        typeof r.previous_target_entity_type === 'string'
          ? (r.previous_target_entity_type as SourceIdentityObjectType)
          : null,
      previous_target_record_id:
        typeof r.previous_target_record_id === 'string' ? r.previous_target_record_id : null,
      previous_last_job_id:
        typeof r.previous_last_job_id === 'string' ? r.previous_last_job_id : null,
      target_entity_type: r.target_entity_type as SourceIdentityObjectType,
      target_record_id: r.target_record_id,
    });
  }
  return out;
}

/**
 * Reverts `public.crm_migration_source_identities` during rollback (0 DB loops):
 * 1. Restores any repointed mappings back to their prior `(target_entity_type, target_record_id, last_job_id)`.
 * 2. Deletes identity rows newly inserted by this job (leaving earlier jobs' rows untouched).
 * 3. Deletes any remaining pointers targeting deleted created records.
 * 4. For legacy untracked updated items, deletes only rows where `last_job_id = jobId`.
 */
export async function revertSourceIdentitiesOnRollbackTx(
  client: PoolClient,
  jobId: string,
  revertedTargets: readonly RevertSourceIdentityTarget[],
): Promise<number> {
  if (revertedTargets.length === 0) return 0;

  const netChangeByKey = new Map<
    string,
    {
      initial: SourceIdentitySnapshotEntry;
      latestTargetEntity: SourceIdentityObjectType;
      latestTargetId: string;
    }
  >();

  for (const target of revertedTargets) {
    if (!target.trackedSnapshots) continue;
    for (const snap of target.trackedSnapshots) {
      if (snap.change_kind === 'unchanged') continue;
      const key = sourceIdentityKey(
        snap.source_provider,
        snap.source_workspace,
        snap.source_object_type,
        snap.source_record_id,
      );
      const existing = netChangeByKey.get(key);
      if (!existing) {
        netChangeByKey.set(key, {
          initial: snap,
          latestTargetEntity: snap.target_entity_type,
          latestTargetId: snap.target_record_id,
        });
      } else {
        existing.latestTargetEntity = snap.target_entity_type;
        existing.latestTargetId = snap.target_record_id;
      }
    }
  }

  const toRestore: Array<{
    initial: SourceIdentitySnapshotEntry;
    latestTargetEntity: SourceIdentityObjectType;
    latestTargetId: string;
  }> = [];
  const toDeleteInserted: Array<{
    initial: SourceIdentitySnapshotEntry;
    latestTargetEntity: SourceIdentityObjectType;
    latestTargetId: string;
  }> = [];

  for (const entry of netChangeByKey.values()) {
    if (
      entry.initial.change_kind === 'repointed' &&
      entry.initial.previous_target_entity_type &&
      entry.initial.previous_target_record_id
    ) {
      toRestore.push(entry);
    } else if (entry.initial.change_kind === 'inserted') {
      toDeleteInserted.push(entry);
    }
  }

  let affected = 0;

  // 1. Restore repointed rows FIRST so step 3 never deletes a mapping restored to a prior target
  if (toRestore.length > 0) {
    const res = await client.query<{ id: string }>(
      `UPDATE public.crm_migration_source_identities AS si
       SET target_entity_type = u.prev_target_entity_type,
           target_record_id = u.prev_target_record_id,
           last_job_id = CASE
             WHEN u.prev_last_job_id IS NOT NULL
              AND EXISTS (SELECT 1 FROM public.crm_migration_jobs j WHERE j.id = u.prev_last_job_id)
             THEN u.prev_last_job_id
             ELSE NULL
           END,
           updated_at = now()
       FROM unnest(
         $2::text[], $3::text[], $4::text[], $5::text[],
         $6::text[], $7::uuid[], $8::uuid[],
         $9::text[], $10::uuid[]
       ) AS u(
         source_provider, source_workspace, source_object_type, source_record_id,
         prev_target_entity_type, prev_target_record_id, prev_last_job_id,
         curr_target_entity_type, curr_target_record_id
       )
       WHERE si.source_provider = u.source_provider
         AND si.source_workspace = u.source_workspace
         AND si.source_object_type = u.source_object_type
         AND si.source_record_id = u.source_record_id
         AND si.target_entity_type = u.curr_target_entity_type
         AND si.target_record_id = u.curr_target_record_id
         AND si.last_job_id = $1::uuid
       RETURNING si.id`,
      [
        jobId,
        toRestore.map((e) => e.initial.source_provider),
        toRestore.map((e) => e.initial.source_workspace),
        toRestore.map((e) => e.initial.source_object_type),
        toRestore.map((e) => e.initial.source_record_id),
        toRestore.map((e) => e.initial.previous_target_entity_type!),
        toRestore.map((e) => e.initial.previous_target_record_id!),
        toRestore.map((e) => e.initial.previous_last_job_id),
        toRestore.map((e) => e.latestTargetEntity),
        toRestore.map((e) => e.latestTargetId),
      ],
    );
    affected += res.rows.length;
  }

  // 2. Delete rows newly introduced by this job (guarded by last_job_id and target_record_id)
  if (toDeleteInserted.length > 0) {
    const res = await client.query<{ id: string }>(
      `DELETE FROM public.crm_migration_source_identities AS si
       USING unnest(
         $2::text[], $3::text[], $4::text[], $5::text[],
         $6::text[], $7::uuid[]
       ) AS u(
         source_provider, source_workspace, source_object_type, source_record_id,
         curr_target_entity_type, curr_target_record_id
       )
       WHERE si.source_provider = u.source_provider
         AND si.source_workspace = u.source_workspace
         AND si.source_object_type = u.source_object_type
         AND si.source_record_id = u.source_record_id
         AND si.target_entity_type = u.curr_target_entity_type
         AND si.target_record_id = u.curr_target_record_id
         AND si.last_job_id = $1::uuid
       RETURNING si.id`,
      [
        jobId,
        toDeleteInserted.map((e) => e.initial.source_provider),
        toDeleteInserted.map((e) => e.initial.source_workspace),
        toDeleteInserted.map((e) => e.initial.source_object_type),
        toDeleteInserted.map((e) => e.initial.source_record_id),
        toDeleteInserted.map((e) => e.latestTargetEntity),
        toDeleteInserted.map((e) => e.latestTargetId),
      ],
    );
    affected += res.rows.length;
  }

  // 3. Clean up any remaining pointers still targeting deleted created records
  const createdTargets = revertedTargets.filter((t) => t.wasCreated);
  if (createdTargets.length > 0) {
    const res = await client.query<{ id: string }>(
      `DELETE FROM public.crm_migration_source_identities AS si
       USING unnest($1::text[], $2::uuid[]) AS u(target_entity_type, target_record_id)
       WHERE si.target_entity_type = u.target_entity_type
         AND si.target_record_id = u.target_record_id
       RETURNING si.id`,
      [createdTargets.map((t) => t.entityType), createdTargets.map((t) => t.recordId)],
    );
    affected += res.rows.length;
  }

  // 4. Legacy fallback ONLY for pre-snapshot updated items lacking tracked snapshots
  const legacyUpdatedTargets = revertedTargets.filter((t) => !t.wasCreated && t.trackedSnapshots === null);
  if (legacyUpdatedTargets.length > 0) {
    const res = await client.query<{ id: string }>(
      `DELETE FROM public.crm_migration_source_identities AS si
       USING unnest($2::text[], $3::uuid[]) AS u(target_entity_type, target_record_id)
       WHERE si.last_job_id = $1::uuid
         AND si.target_entity_type = u.target_entity_type
         AND si.target_record_id = u.target_record_id
       RETURNING si.id`,
      [jobId, legacyUpdatedTargets.map((t) => t.entityType), legacyUpdatedTargets.map((t) => t.recordId)],
    );
    affected += res.rows.length;
  }

  return affected;
}
