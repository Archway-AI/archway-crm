import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import {
  CsvMalformedError,
  parseIncumbentCrmExport,
  resolveImportedPipelineSlug,
  sortWonRevenueByQuarter,
  type PipelineRef,
  type PipelineStageRef,
} from '@archwayai/crm-contracts';
import { canonicalDefaultPipelineOrderSql } from '../../default-pipeline.js';
import { withOrgTx } from '../../pool.js';
import { CrmDomainError, type ActorContext, type CrmRepository } from '../../repository.js';
import {
  countActiveRecordsTx,
  getOrgQuotas,
  type OrgQuotaCache,
} from '../snapshots-quotas.js';
import { migrateAssociationsAndAuditTx } from './associations.js';
import { migrateCompaniesTx } from './companies.js';
import { migrateDealsTx } from './deals.js';
import { recordStageDistribution } from './helpers.js';
import { migratePeopleTx } from './people.js';
import type {
  ExecuteIncumbentMigrationInput,
  ExecuteIncumbentMigrationResult,
  MigrationConflict,
  MigrationTxContext,
} from './types.js';

export type {
  ExecuteIncumbentMigrationInput,
  ExecuteIncumbentMigrationResult,
  MigrationConflict,
  MigrationStageDistributionEntry,
} from './types.js';

// =========================================================================
// ONE-CLICK SALESFORCE / HUBSPOT / FOLK CRM MIGRATION IMPORTER (BULK UNNEST)
// =========================================================================

export async function executeIncumbentMigration(
  pool: Pool,
  core: CrmRepository,
  ctx: ActorContext,
  input: ExecuteIncumbentMigrationInput,
  quotaCache: OrgQuotaCache,
): Promise<ExecuteIncumbentMigrationResult> {
  const explicitPipelineSlug = input.defaultPipelineSlug?.trim() || undefined;
  const dryRun = Boolean(input.dryRun);
  const confirmAmbiguous = Boolean(input.confirmAmbiguousMatches);
  const importBatchId = `mig_${randomUUID()}`;
  const migCtx: ActorContext = { ...ctx, sourceKind: 'bulk' };

  const out = await withOrgTx(pool, ctx.orgId, async (client) => {
    let resolvedPipelineSlug = explicitPipelineSlug;
    const activePipelines: PipelineRef[] = [];
    const stagesByPipeline = new Map<string, PipelineStageRef[]>();
    const preParseWarnings: string[] = [];

    if (input.dealsCsv?.trim()) {
      const pipelineStagesRes = await client.query<{
        pipeline_slug: string;
        pipeline_name: string;
        slug: string | null;
        name: string | null;
        stage_category: 'open' | 'won' | 'lost' | null;
        position: number | null;
        probability_bps: number | null;
      }>(
        `SELECT p.slug AS pipeline_slug, p.name AS pipeline_name,
                s.slug, s.name, s.stage_category, s.position, s.probability_bps
         FROM public.crm_pipelines p
         LEFT JOIN public.crm_pipeline_stages s
           ON s.org_id = p.org_id AND s.pipeline_id = p.id
         WHERE p.archived_at IS NULL
         ORDER BY ${canonicalDefaultPipelineOrderSql('p')}, s.position ASC, s.slug ASC`,
      );
      const seenPipelines = new Set<string>();
      for (const row of pipelineStagesRes.rows) {
        if (!seenPipelines.has(row.pipeline_slug)) {
          seenPipelines.add(row.pipeline_slug);
          activePipelines.push({ slug: row.pipeline_slug, name: row.pipeline_name });
          stagesByPipeline.set(row.pipeline_slug, []);
        }
        if (row.slug !== null) {
          const list = stagesByPipeline.get(row.pipeline_slug)!;
          list.push({
            slug: row.slug,
            name: row.name ?? row.slug,
            stage_category: row.stage_category ?? 'open',
            position: row.position ?? list.length,
            probability_bps: row.probability_bps !== null ? Number(row.probability_bps) : null,
          });
        }
      }

      const activeDefaultPipelineSlug = activePipelines[0]?.slug ?? 'sales';
      if (!resolvedPipelineSlug) {
        resolvedPipelineSlug = activeDefaultPipelineSlug;
      } else if (activePipelines.length > 0) {
        const matchedDefault = resolveImportedPipelineSlug(
          resolvedPipelineSlug,
          activePipelines,
          stagesByPipeline,
        );
        if (matchedDefault.slug) {
          resolvedPipelineSlug = matchedDefault.slug;
        } else {
          preParseWarnings.push(
            `${input.source}: unknown default pipeline "${resolvedPipelineSlug}" (falling back to active default pipeline "${activeDefaultPipelineSlug}")`,
          );
          resolvedPipelineSlug = activeDefaultPipelineSlug;
        }
      }
    }

    const defaultStages = resolvedPipelineSlug ? (stagesByPipeline.get(resolvedPipelineSlug) ?? []) : [];
    let bundle: ReturnType<typeof parseIncumbentCrmExport>;
    try {
      bundle = parseIncumbentCrmExport(
        input.source,
        {
          companiesCsv: input.companiesCsv,
          peopleCsv: input.peopleCsv,
          dealsCsv: input.dealsCsv,
        },
        {
          defaultPipelineSlug: resolvedPipelineSlug,
          validPipelines: activePipelines,
          validStages: defaultStages,
          validStagesByPipeline: stagesByPipeline,
          numberFormat: input.numberFormat,
          dateFormat: input.dateFormat,
          stageMap: input.stageMap,
          ownerMap: input.ownerMap,
          pipelineMap: input.pipelineMap,
          preserveCustomSchema: input.preserveCustomSchema,
          columnMaps: input.columnMaps,
          confirmAmbiguousMatches: confirmAmbiguous,
          deferUnqualifiedMoneyPrecision: true,
        },
      );
    } catch (err) {
      if (err instanceof CsvMalformedError) {
        throw new CrmDomainError(422, 'MALFORMED_CSV', err.message, err.details);
      }
      throw err;
    }

    // Enforce apply-time record quota against net NEW inserts (never rejecting update-only batches).
    const quotaPolicy = !dryRun ? await getOrgQuotas(pool, quotaCache, ctx.orgId) : null;
    const initialActiveRecords = !dryRun ? await countActiveRecordsTx(client) : 0;

    const txCtx: MigrationTxContext = {
      client,
      ctx,
      migCtx,
      input,
      dryRun,
      confirmAmbiguous,
      importBatchId,
      extRefKey: `${input.source}_id`,
      resolvedPipelineSlug,
      stagesByPipeline,
      bundle,
      warnings: [...preParseWarnings, ...bundle.warnings],
      conflicts: [...bundle.conflicts] as MigrationConflict[],
      totalDealAmountByCurrency: {},
      wonRevenueByQuarterRaw: {},
      unattributedWonCents: 0,
      stageDistributionMap: new Map(),
      quotaPolicy,
      initialActiveRecords,
      netInsertedRecords: 0,
      pendingRecordLinks: new Map(),
      companyIdByDomain: new Map(),
      companyIdByName: new Map(),
      companyIdByExtId: new Map(),
      dryCompanyKeyByDomain: new Map(),
      dryCompanyKeyByName: new Map(),
      dryCompanyKeyByExtId: new Map(),
      personIdByEmail: new Map(),
      personIdByExtId: new Map(),
      dryPersonKeyByEmail: new Map(),
      dryPersonKeyByExtId: new Map(),
      auditObjSlugs: [],
      auditRecIds: [],
      auditActions: [],
      auditChanges: [],
    };

    for (const c of bundle.conflicts) {
      if (c.object === 'deal' && (c.reason === 'unmapped_stage' || c.reason === 'ambiguous_stage')) {
        recordStageDistribution(txCtx, {
          sourceStage: c.incoming_stage,
          pipelineSlug: resolvedPipelineSlug ?? 'sales',
          stageSlug: null,
          status: 'unmapped',
          requiresMapping: true,
          currency: c.incoming_currency ?? 'USD',
          amountCents: c.incoming_amount_cents ?? 0,
        });
      }
    }

    // 1. Companies -> 2. People -> 3. Deals -> 4. Secondary Associations, Lists & Audit
    const { companiesCreated, companiesUpdated } = await migrateCompaniesTx(txCtx);
    const { peopleCreated, peopleUpdated, suppressedContacts, suppressedEmails } = await migratePeopleTx(txCtx);
    const { dealsCreated, dealsUpdated } = await migrateDealsTx(txCtx);
    const { lists, listEntries, listsPlanned, listMembershipsPlanned } = await migrateAssociationsAndAuditTx(txCtx);

    return {
      companiesCreated,
      companiesUpdated,
      peopleCreated,
      peopleUpdated,
      dealsCreated,
      dealsUpdated,
      netInsertedRecords: txCtx.netInsertedRecords,
      lists,
      listEntries,
      listsPlanned,
      listMembershipsPlanned,
      conflicts: txCtx.conflicts,
      suppressedContacts,
      suppressedEmails,
      totalDealAmountByCurrency: txCtx.totalDealAmountByCurrency,
      wonRevenueByQuarter: sortWonRevenueByQuarter(txCtx.wonRevenueByQuarterRaw),
      unattributedWonCents: txCtx.unattributedWonCents,
      stageDistribution: [...txCtx.stageDistributionMap.values()],
      unmappedOwners: bundle.unmappedOwners,
      inferredCustomFields: bundle.inferredCustomFields,
      warnings: txCtx.warnings,
    };
  });

  if (!dryRun && out.netInsertedRecords > 0) {
    quotaCache.recordCountCache.delete(ctx.orgId);
  }
  if (!dryRun && out.lists > 0) {
    core.invalidateOrgCache(ctx.orgId);
  }

  if (dryRun) {
    return {
      source: input.source,
      dry_run: true,
      import_batch_id: importBatchId,
      imported: { companies: 0, people: 0, deals: 0, lists: 0, listEntries: 0 },
      would_create: {
        companies: out.companiesCreated,
        people: out.peopleCreated,
        deals: out.dealsCreated,
      },
      would_update: {
        companies: out.companiesUpdated,
        people: out.peopleUpdated,
        deals: out.dealsUpdated,
      },
      lists_planned: out.listsPlanned,
      list_memberships_planned: out.listMembershipsPlanned,
      conflicts: out.conflicts,
      suppressed_contacts: out.suppressedContacts,
      suppressed_emails: out.suppressedEmails,
      total_deal_amount_by_currency: out.totalDealAmountByCurrency,
      won_revenue_by_quarter: out.wonRevenueByQuarter,
      unattributed_won_cents: out.unattributedWonCents,
      stage_distribution: out.stageDistribution,
      unmapped_owners: out.unmappedOwners,
      inferred_custom_fields: out.inferredCustomFields,
      warnings: out.warnings,
    };
  }

  return {
    source: input.source,
    dry_run: false,
    import_batch_id: importBatchId,
    imported: {
      companies: out.companiesCreated + out.companiesUpdated,
      people: out.peopleCreated + out.peopleUpdated,
      deals: out.dealsCreated + out.dealsUpdated,
      lists: out.lists,
      listEntries: out.listEntries,
    },
    created: {
      companies: out.companiesCreated,
      people: out.peopleCreated,
      deals: out.dealsCreated,
    },
    updated: {
      companies: out.companiesUpdated,
      people: out.peopleUpdated,
      deals: out.dealsUpdated,
    },
    conflicts: out.conflicts,
    suppressed_contacts: out.suppressedContacts,
    suppressed_emails: out.suppressedEmails,
    total_deal_amount_by_currency: out.totalDealAmountByCurrency,
    won_revenue_by_quarter: out.wonRevenueByQuarter,
    unattributed_won_cents: out.unattributedWonCents,
    stage_distribution: out.stageDistribution,
    unmapped_owners: out.unmappedOwners,
    inferred_custom_fields: out.inferredCustomFields,
    warnings: out.warnings,
  };
}
