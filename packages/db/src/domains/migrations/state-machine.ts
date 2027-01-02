import type {
  MigrationV2ChunkEntityType,
  MigrationV2JobStatus,
  MigrationV2Options,
} from '@archwayai/crm-contracts';
import { CrmDomainError } from '../../repository.js';

/**
 * Strict Migration v2 job state machine (Model the Domain).
 * Once ANY chunk has been committed or ANY un-reverted committed journal item exists,
 * the job can NEVER regress back to 'staging' or 'planning'.
 */
const TERMINAL_STATUSES = new Set<MigrationV2JobStatus>([
  'completed',
  'rolled_back',
  'partially_rolled_back',
]);

const LEGAL_TRANSITIONS: Readonly<Record<MigrationV2JobStatus, ReadonlySet<MigrationV2JobStatus>>> = {
  staging: new Set(['staging', 'planning', 'running', 'partial', 'completed', 'failed']),
  planning: new Set(['staging', 'planning', 'running', 'partial', 'completed', 'failed']),
  running: new Set(['partial', 'completed', 'failed']),
  partial: new Set(['partial', 'running', 'completed', 'partially_rolled_back', 'rolled_back', 'failed']),
  completed: new Set(['completed', 'partially_rolled_back', 'rolled_back']),
  partially_rolled_back: new Set(['partially_rolled_back', 'rolled_back']),
  rolled_back: new Set(['rolled_back']),
  failed: new Set(['failed', 'partially_rolled_back', 'rolled_back']),
};

export function isTerminalMigrationStatus(status: MigrationV2JobStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

export function isLockedMigrationStatus(status: MigrationV2JobStatus): boolean {
  return isTerminalMigrationStatus(status) || status === 'failed' || status === 'running';
}

export function assertMigrationTransition(
  jobId: string,
  current: MigrationV2JobStatus,
  next: MigrationV2JobStatus,
  opts: { hasCommittedWork: boolean },
): void {
  if (opts.hasCommittedWork && (next === 'staging' || next === 'planning')) {
    throw new CrmDomainError(
      409,
      'INVALID_MIGRATION_STATE_TRANSITION',
      `Cannot regress migration job '${jobId}' with committed work from '${current}' to '${next}'`,
      { job_id: jobId, current_status: current, next_status: next },
    );
  }
  // Recovery rollback is always permitted whenever committed work exists, even if a legacy job
  // had an inconsistent status string prior to monotonic state-machine enforcement.
  if (opts.hasCommittedWork && (next === 'rolled_back' || next === 'partially_rolled_back')) {
    return;
  }
  const allowed = LEGAL_TRANSITIONS[current];
  if (!allowed?.has(next)) {
    throw new CrmDomainError(
      409,
      'INVALID_MIGRATION_STATE_TRANSITION',
      `Invalid migration job state transition for '${jobId}': '${current}' -> '${next}'`,
      { job_id: jobId, current_status: current, next_status: next },
    );
  }
}

export function resolvePostStageStatus(
  current: MigrationV2JobStatus,
  hasCommittedWork: boolean,
): MigrationV2JobStatus {
  if (hasCommittedWork || current === 'partial') return 'partial';
  return 'staging';
}

export function resolvePostPlanStatus(
  current: MigrationV2JobStatus,
  hasCommittedWork: boolean,
): MigrationV2JobStatus {
  if (hasCommittedWork || current === 'partial') return 'partial';
  return 'planning';
}

export function isMigrationRollbackEligible(input: {
  status: MigrationV2JobStatus;
  activeCommittedItemCount: number;
  totalCommittedItemCount: number;
  committedChunkCount: number;
}): boolean {
  if (input.activeCommittedItemCount > 0) return true;
  if (input.committedChunkCount > 0 || input.totalCommittedItemCount > 0) return true;
  return (
    input.status === 'completed' ||
    input.status === 'partial' ||
    input.status === 'partially_rolled_back'
  );
}

function canonicalizeForFreeze(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(canonicalizeForFreeze);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = canonicalizeForFreeze(v);
    }
    return out;
  }
  return value;
}

export function assertFrozenMigrationOptionsUnchanged(
  jobId: string,
  storedOptions: MigrationV2Options,
  nextOptions: MigrationV2Options,
): void {
  const beforeStr = JSON.stringify(canonicalizeForFreeze(storedOptions));
  const afterStr = JSON.stringify(canonicalizeForFreeze(nextOptions));
  if (beforeStr !== afterStr) {
    throw new CrmDomainError(
      409,
      'MIGRATION_OPTIONS_FROZEN',
      `Cannot modify migration options or mappings on job '${jobId}' after chunks have already been committed`,
      { job_id: jobId },
    );
  }
}

export function assertFrozenManifestEntryUnchanged(
  jobId: string,
  storedManifest: Record<string, Record<string, unknown>> | undefined,
  entityType: MigrationV2ChunkEntityType,
  incoming: { totalChunks?: number; expectedRows?: number },
): void {
  const existing = storedManifest?.[entityType];
  if (!existing) return;
  if (
    incoming.totalChunks !== undefined &&
    existing.total_chunks !== undefined &&
    Number(existing.total_chunks) !== incoming.totalChunks
  ) {
    throw new CrmDomainError(
      409,
      'MIGRATION_MANIFEST_FROZEN',
      `Cannot change manifest total_chunks for '${entityType}' on job '${jobId}' after chunks have already been committed (frozen=${existing.total_chunks}, incoming=${incoming.totalChunks})`,
      {
        job_id: jobId,
        entity_type: entityType,
        frozen_total_chunks: Number(existing.total_chunks),
        incoming_total_chunks: incoming.totalChunks,
      },
    );
  }
  if (
    incoming.expectedRows !== undefined &&
    existing.expected_rows !== undefined &&
    Number(existing.expected_rows) !== incoming.expectedRows
  ) {
    throw new CrmDomainError(
      409,
      'MIGRATION_MANIFEST_FROZEN',
      `Cannot change manifest expected_rows for '${entityType}' on job '${jobId}' after chunks have already been committed (frozen=${existing.expected_rows}, incoming=${incoming.expectedRows})`,
      {
        job_id: jobId,
        entity_type: entityType,
        frozen_expected_rows: Number(existing.expected_rows),
        incoming_expected_rows: incoming.expectedRows,
      },
    );
  }
}
