import type { PoolClient } from 'pg';
import type { MigrationV2Source } from '@archwayai/crm-contracts';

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
 */
export async function upsertSourceIdentitiesTx(
  client: PoolClient,
  orgId: string,
  entries: readonly SourceIdentityEntry[],
): Promise<number> {
  if (entries.length === 0) return 0;

  const deduped = new Map<string, SourceIdentityEntry>();
  for (const e of entries) {
    const srcId = e.sourceRecordId.trim();
    if (!srcId || srcId.length > 256) continue;
    const ws = (e.sourceWorkspace ?? '').slice(0, 160);
    const key = `${e.sourceProvider}\u0000${ws}\u0000${e.sourceObjectType}\u0000${srcId}`;
    deduped.set(key, { ...e, sourceWorkspace: ws, sourceRecordId: srcId });
  }
  const rows = [...deduped.values()];
  if (rows.length === 0) return 0;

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
       last_job_id = EXCLUDED.last_job_id,
       updated_at = now()
     RETURNING id`,
    [
      orgId,
      rows.map((r) => r.sourceProvider),
      rows.map((r) => r.sourceWorkspace ?? ''),
      rows.map((r) => r.sourceObjectType),
      rows.map((r) => r.sourceRecordId),
      rows.map((r) => r.targetEntityType),
      rows.map((r) => r.targetRecordId),
      rows.map((r) => r.lastJobId),
    ],
  );
  return res.rows.length;
}

/**
 * Cleans up `public.crm_migration_source_identities` during rollback (0 DB loops):
 * deletes identity pointers for records deleted/reversed by rollback AND for any
 * newly-created identity mappings written by this job on reverted updated records.
 */
export async function revertSourceIdentitiesOnRollbackTx(
  client: PoolClient,
  jobId: string,
  revertedTargets: ReadonlyArray<{ entityType: SourceIdentityObjectType; recordId: string; wasCreated: boolean }>,
): Promise<number> {
  if (revertedTargets.length === 0) return 0;

  const createdTargets = revertedTargets.filter((t) => t.wasCreated);
  const updatedTargets = revertedTargets.filter((t) => !t.wasCreated);
  let deleted = 0;

  if (createdTargets.length > 0) {
    const res = await client.query<{ id: string }>(
      `DELETE FROM public.crm_migration_source_identities AS si
       USING unnest($1::text[], $2::uuid[]) AS u(target_entity_type, target_record_id)
       WHERE si.target_entity_type = u.target_entity_type
         AND si.target_record_id = u.target_record_id
       RETURNING si.id`,
      [createdTargets.map((t) => t.entityType), createdTargets.map((t) => t.recordId)],
    );
    deleted += res.rows.length;
  }

  if (updatedTargets.length > 0) {
    // Only remove identity pointers introduced by this job (leaving pre-existing mappings from earlier jobs intact).
    const res = await client.query<{ id: string }>(
      `DELETE FROM public.crm_migration_source_identities AS si
       USING unnest($2::text[], $3::uuid[]) AS u(target_entity_type, target_record_id)
       WHERE si.last_job_id = $1::uuid
         AND si.target_entity_type = u.target_entity_type
         AND si.target_record_id = u.target_record_id
       RETURNING si.id`,
      [jobId, updatedTargets.map((t) => t.entityType), updatedTargets.map((t) => t.recordId)],
    );
    deleted += res.rows.length;
  }

  return deleted;
}
