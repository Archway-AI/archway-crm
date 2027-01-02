import type { Pool } from 'pg';
import type { ActorContext, CrmRepository } from './repository.js';
import {
  executeIncumbentMigration,
  type ExecuteIncumbentMigrationInput,
  type ExecuteIncumbentMigrationResult,
} from './domains/migrations/index.js';
import {
  DEFAULT_SNAPSHOT_EXPORT_LIMIT,
  assertMailboxQuotaAvailable,
  assertRecordQuotaAvailable,
  capturePipelineSnapshot,
  createOrgQuotaCache,
  exportAuditJsonl,
  getOrgQuotas,
  getPipelineSnapshotRows,
  invalidateOrgQuotaCache,
  listSnapshotExportPage,
  listSnapshotExportRows,
  listUpcomingBookings,
  updateOrgQuotas,
  type OrgQuotaPolicy,
  type SnapshotExportPage,
} from './domains/snapshots-quotas.js';

export type {
  ExecuteIncumbentMigrationInput,
  ExecuteIncumbentMigrationResult,
  MigrationConflict,
  MigrationStageDistributionEntry,
} from './domains/migrations/types.js';

export {
  DEFAULT_SNAPSHOT_EXPORT_LIMIT,
  MAX_SNAPSHOT_EXPORT_LIMIT,
  decodeSnapshotExportCursor,
  encodeSnapshotExportCursor,
  type OrgQuotaPolicy,
  type SnapshotExportPage,
} from './domains/snapshots-quotas.js';

export class CrmPhase4Repository {
  private readonly quotaCache = createOrgQuotaCache();

  constructor(
    private readonly pool: Pool,
    private readonly core: CrmRepository,
  ) {}

  invalidateOrgQuotaCache(orgId: string): void {
    invalidateOrgQuotaCache(this.quotaCache, orgId);
  }

  async capturePipelineSnapshot(
    ctx: ActorContext,
    snapshotDate?: string,
  ): Promise<{ snapshotDate: string; capturedDeals: number }> {
    return capturePipelineSnapshot(this.pool, ctx, snapshotDate);
  }

  async getPipelineSnapshotRows(
    orgId: string,
    snapshotDate: string,
  ): Promise<
    Array<{
      deal_id: string;
      pipeline_slug: string;
      stage_slug: string;
      status: 'open' | 'won' | 'lost';
      amount_cents: number;
      probability_bps: number;
      title: string;
      currency: string;
    }>
  > {
    return getPipelineSnapshotRows(this.pool, orgId, snapshotDate);
  }

  async listSnapshotExportPage(
    orgId: string,
    opts: { limit?: number; cursor?: string } = {},
  ): Promise<SnapshotExportPage> {
    return listSnapshotExportPage(this.pool, orgId, opts);
  }

  async listSnapshotExportRows(
    orgId: string,
    limit = DEFAULT_SNAPSHOT_EXPORT_LIMIT,
  ): Promise<Record<string, unknown>[]> {
    return listSnapshotExportRows(this.pool, orgId, limit);
  }

  async getOrgQuotas(orgId: string, opts: { bypassCache?: boolean } = {}): Promise<OrgQuotaPolicy> {
    return getOrgQuotas(this.pool, this.quotaCache, orgId, opts);
  }

  async updateOrgQuotas(
    ctx: ActorContext,
    patch: Partial<Omit<OrgQuotaPolicy, 'org_id'>>,
  ): Promise<OrgQuotaPolicy> {
    return updateOrgQuotas(this.pool, this.quotaCache, ctx, patch);
  }

  async assertRecordQuotaAvailable(orgId: string, incomingCount = 1): Promise<void> {
    return assertRecordQuotaAvailable(this.pool, this.quotaCache, orgId, incomingCount);
  }

  async assertMailboxQuotaAvailable(orgId: string): Promise<void> {
    return assertMailboxQuotaAvailable(this.pool, this.quotaCache, orgId);
  }

  async exportAuditJsonl(orgId: string, opts: { since?: string; limit?: number } = {}): Promise<string> {
    return exportAuditJsonl(this.pool, orgId, opts);
  }

  async executeIncumbentMigration(
    ctx: ActorContext,
    input: ExecuteIncumbentMigrationInput,
  ): Promise<ExecuteIncumbentMigrationResult> {
    return executeIncumbentMigration(this.pool, this.core, ctx, input, this.quotaCache);
  }

  async listUpcomingBookings(orgId: string): Promise<Array<Record<string, unknown>>> {
    return listUpcomingBookings(this.pool, orgId);
  }
}
