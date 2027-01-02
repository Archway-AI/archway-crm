import {
  applyReadFieldMask,
  assertObjectAccess,
  getObjectRule,
  matchesRowScope,
  RbacDeniedError,
  type EffectiveRolePolicy,
} from '@archwayai/crm-contracts';
import {
  assertSubscriptionCreateTargetAccessible,
  createSubscription,
  CrmDomainError,
  CrmMailboxBackfillRepository,
  CrmMigrationV2Repository,
  currentFiscalQuarter,
  deriveRecordLabel,
  fiscalQuarterRange,
  getCanonicalSaasMetrics,
  getListWithSchema,
  getMergeSnapshotById,
  getMergeSurvivorRow,
  listMergeSnapshots,
  listSubscriptions,
  undoRecordMerge,
  updateListSchema,
  type ActorContext,
  type CrmPhase2Repository,
  type CrmRepository,
  type SubscriptionRbacScope,
} from '@archwayai/crm-db';
import type { CrmMcpWave12Runtime } from '@archwayai/crm-mcp';
import type { EventEmitterPort } from './events.js';
import { sanitizeRepointedJson } from './routes-lists-merges.js';
import {
  assertMailboxPermission,
  buildRoutingStatusPayload,
  evaluateReplyRoutingConfig,
} from './routes-mail-backfill.js';

export interface Wave12McpRuntimeDeps {
  repo: CrmRepository;
  mcpRepo: CrmRepository;
  phase2: CrmPhase2Repository;
  mailboxBackfillRepo: CrmMailboxBackfillRepository;
  events: EventEmitterPort;
  resolveActorPolicy: (ctx: ActorContext) => Promise<EffectiveRolePolicy>;
  configuredReplyToDomain: string | null;
  replySigningSecret: string;
  shadowEnabled: boolean;
}

function buildSubscriptionRbacScope(
  actor: ActorContext,
  policy: EffectiveRolePolicy,
): SubscriptionRbacScope {
  return {
    dealRowScope: getObjectRule(policy, 'deal').row_scope,
    companyRowScope: getObjectRule(policy, 'company').row_scope,
    actorId: actor.actorId,
    teamMemberIds: actor.teamIds ?? [],
  };
}

export function buildWave12McpRuntime(
  deps: Wave12McpRuntimeDeps,
): Omit<Required<CrmMcpWave12Runtime>, 'ledger'> {
  const {
    repo,
    mcpRepo,
    phase2,
    mailboxBackfillRepo,
    events,
    resolveActorPolicy,
    configuredReplyToDomain,
    replySigningSecret,
    shadowEnabled,
  } = deps;
  const migrationsV2 = new CrmMigrationV2Repository(repo.pool, repo);

  return {
    getPipelineStageDeals: async (ctx, input) => {
      const page = await mcpRepo.listPipelineStageDeals(ctx, input.pipeline_slug, input.stage_slug, {
        limit: input.limit,
        cursor: input.cursor,
        sort: input.sort,
        ownerId: input.owner_id,
        q: input.q,
        rottingOnly: input.rotting_only,
      });
      return {
        pipeline_slug: page.pipeline_slug,
        stage_slug: page.stage_slug,
        deals: page.deals,
        next_cursor: page.next_cursor,
        has_more: page.has_more,
      };
    },

    getSaasMetrics: async (ctx, input) => {
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, 'deal', 'read');
      assertObjectAccess(policy, 'company', 'read');
      if (
        getObjectRule(policy, 'deal').row_scope !== 'all' ||
        getObjectRule(policy, 'company').row_scope !== 'all'
      ) {
        throw new RbacDeniedError(
          'RBAC_OBJECT_FORBIDDEN',
          'Role policy restricts access to org-wide SaaS metrics analytics',
        );
      }
      const defaultRange = fiscalQuarterRange(currentFiscalQuarter());
      const todayUtc = new Date().toISOString().slice(0, 10);
      const metrics = await getCanonicalSaasMetrics(repo.pool, ctx, {
        startDate: input.start_date ?? defaultRange.start,
        endDate: input.end_date ?? todayUtc,
        cohortGrain: input.cohort_grain ?? 'quarter',
        targetCurrency: input.currency ?? null,
      });
      return { metrics };
    },

    listSubscriptions: async (ctx, input) => {
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, 'deal', 'read');
      assertObjectAccess(policy, 'company', 'read');
      const rbacScope = buildSubscriptionRbacScope(ctx, policy);
      const result = await listSubscriptions(repo.pool, ctx, {
        companyId: input.company_id,
        status: input.status,
        currency: input.currency,
        renewingWithinDays: input.renewing_within_days,
        limit: input.limit,
        cursor: input.cursor,
        rbacScope,
      });
      return { ...result };
    },

    createSubscription: async (ctx, input, opts) => {
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, 'deal', 'create');
      assertObjectAccess(policy, 'company', 'read');
      const rbacScope = buildSubscriptionRbacScope(ctx, policy);
      const { effectiveOwnerId } = await assertSubscriptionCreateTargetAccessible(
        repo.pool,
        ctx,
        input.company_id,
        input.origin_deal_id,
        input.owner_id,
        rbacScope,
      );
      const result = await createSubscription(
        repo.pool,
        ctx,
        { ...input, owner_id: effectiveOwnerId },
        { warrantActionId: opts.warrantActionId, rbacScope },
      );
      if (!result.alreadyExisted) {
        await events
          .emit(ctx.orgId, 'crm_subscription_created', {
            subscription_id: result.subscription.id,
            company_id: result.subscription.company_id,
            currency: result.subscription.currency,
            current_arr_cents: result.subscription.current_arr_cents,
            occurred_at: result.subscription.created_at,
          })
          .catch(() => {});
      }
      return {
        subscription: result.subscription,
        revision: result.revision,
        already_existed: result.alreadyExisted,
      };
    },

    listRecordMerges: async (ctx, input) => {
      const policy = await resolveActorPolicy(ctx);
      if (!input.object_slug && ctx.role !== 'admin') {
        throw new CrmDomainError(
          403,
          'FORBIDDEN',
          'Admin role is required to view org-wide merge history',
        );
      }
      if (input.object_slug) {
        assertObjectAccess(policy, input.object_slug, 'read');
      }
      const rawMerges = await listMergeSnapshots(repo.pool, ctx, {
        objectSlug: input.object_slug,
        recordId: input.record_id,
        status: input.status,
        limit: input.limit ?? 50,
      });
      const merges = rawMerges
        .filter((m) => {
          const rule = getObjectRule(policy, m.object_slug);
          if (!rule.object_access.read) return false;
          if (rule.row_scope === 'all') return true;
          return (
            matchesRowScope(m.winner_before_json, policy, m.object_slug, ctx.actorId, ctx.teamIds ?? []) &&
            matchesRowScope(m.loser_before_json, policy, m.object_slug, ctx.actorId, ctx.teamIds ?? [])
          );
        })
        .map((m) => {
          const maskedWinner = applyReadFieldMask(m.winner_before_json, policy, m.object_slug);
          const maskedLoser = applyReadFieldMask(m.loser_before_json, policy, m.object_slug);
          return {
            ...m,
            winner_label: deriveRecordLabel(m.object_slug, maskedWinner, m.winner_id),
            loser_label: deriveRecordLabel(m.object_slug, maskedLoser, m.loser_id),
            winner_before_json: maskedWinner,
            loser_before_json: maskedLoser,
            repointed_json: sanitizeRepointedJson(m.repointed_json, policy, m.object_slug),
          };
        });
      return { merges };
    },

    undoRecordMerge: async (ctx, mergeId, input) => {
      const snapshot = await getMergeSnapshotById(repo.pool, ctx, mergeId);
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, snapshot.object_slug, 'update');
      assertObjectAccess(policy, snapshot.object_slug, 'delete');

      const rule = getObjectRule(policy, snapshot.object_slug);
      const teamMemberIds = ctx.teamIds ?? [];
      if (rule.row_scope !== 'all') {
        const canWinner = matchesRowScope(
          snapshot.winner_before_json,
          policy,
          snapshot.object_slug,
          ctx.actorId,
          teamMemberIds,
        );
        const canLoser = matchesRowScope(
          snapshot.loser_before_json,
          policy,
          snapshot.object_slug,
          ctx.actorId,
          teamMemberIds,
        );
        if (!canWinner || !canLoser) {
          throw new CrmDomainError(
            403,
            'RBAC_ROW_FORBIDDEN',
            `Role policy restricts undoing merge '${mergeId}' on '${snapshot.object_slug}'`,
          );
        }
        const currentWinner = await getMergeSurvivorRow(
          repo.pool,
          ctx,
          snapshot.object_slug,
          snapshot.winner_id,
        );
        if (
          !currentWinner ||
          !matchesRowScope(currentWinner, policy, snapshot.object_slug, ctx.actorId, teamMemberIds)
        ) {
          throw new RbacDeniedError(
            'RBAC_OBJECT_FORBIDDEN',
            `Role policy restricts undoing merge '${mergeId}' because survivor '${snapshot.winner_id}' is outside your row scope`,
          );
        }
      }

      const effectiveActor: ActorContext = { ...ctx, ledgerReceiptId: input.warrantActionId };
      const result = await undoRecordMerge(repo.pool, effectiveActor, mergeId, {
        force: input.force,
        reason: input.reason,
        warrantActionId: input.warrantActionId,
        warrantInputDigest: input.warrantInputDigest,
        assertWinnerInScope:
          rule.row_scope !== 'all'
            ? (winnerNow) => {
                if (
                  !matchesRowScope(
                    winnerNow,
                    policy,
                    snapshot.object_slug,
                    ctx.actorId,
                    teamMemberIds,
                  )
                ) {
                  throw new RbacDeniedError(
                    'RBAC_OBJECT_FORBIDDEN',
                    `Role policy restricts undoing merge '${mergeId}' because survivor '${snapshot.winner_id}' is outside your row scope`,
                  );
                }
              }
            : undefined,
      });

      repo.invalidateOrgCache?.(ctx.orgId);

      if (!result.already_undone) {
        await events
          .emit(ctx.orgId, 'crm_record_merge_undone', {
            merge_id: mergeId,
            object_slug: result.object_slug,
            winner_id: result.winner_id,
            loser_id: result.loser_id,
            force: input.force,
            actor_id: ctx.actorId,
            warrant_action_id: input.warrantActionId,
            occurred_at: new Date().toISOString(),
          })
          .catch(() => {});
      }

      return { ...result };
    },

    updateListAttributes: async (ctx, slug, input) => {
      const existing = await getListWithSchema(repo.pool, ctx, slug);
      const policy = await resolveActorPolicy(ctx);
      assertObjectAccess(policy, existing.target_object_slug, 'update');
      const list = await updateListSchema(repo.pool, ctx, slug, input);
      repo.invalidateOrgCache?.(ctx.orgId);
      await events
        .emit(ctx.orgId, 'crm_list_schema_updated', {
          list_id: list.id,
          list_slug: list.slug,
          attribute_count: list.attributes_schema.length,
          actor_id: ctx.actorId,
          occurred_at: list.updated_at,
        })
        .catch(() => {});
      return { list };
    },

    listMigrationJobs: async (ctx, input) => {
      const jobs = await migrationsV2.listMigrationJobs(ctx, {
        status: input.status,
        limit: input.limit ?? 25,
      });
      return { jobs };
    },

    getMigrationReconciliation: async (ctx, jobId) => {
      const reconciliation = await migrationsV2.getMigrationReconciliation(ctx, jobId);
      return { reconciliation };
    },

    getMailboxReplyRoutingStatus: async (ctx, mailboxId) => {
      const mailbox = await phase2.getMailbox(ctx, mailboxId);
      assertMailboxPermission(ctx, mailbox, 'inspect reply-routing status', { write: false });
      const evalOut = evaluateReplyRoutingConfig(ctx, mailbox, {
        configuredReplyToDomain,
        replySigningSecret,
        shadowEnabled,
      });
      const latestProbe = await mailboxBackfillRepo.getLatestReplyProbe(ctx, mailboxId);
      return buildRoutingStatusPayload(mailboxId, evalOut, latestProbe, shadowEnabled);
    },
  };
}
