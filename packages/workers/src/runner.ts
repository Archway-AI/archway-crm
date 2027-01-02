import { loadRootEnvIfPresent } from '@archwayai/crm-contracts/server';
import { selectCadenceBatch, type DueCadence } from './cadence-selection.js';
import {
  assertNonPrivilegedRuntimeRole,
  CADENCE_DISPATCH_RELEASED_PREFIX,
  createCrmPool,
  CrmEnterpriseRepository,
  CrmPhase2Repository,
  CrmRepository,
  CrmV21WorkerRepository,
  CrmV22Repository,
  reconcileDueSubscriptionsAndCompanyArr,
  withOrgReadQuery,
  withOrgWriteQuery,
  type ActorContext,
} from '@archwayai/crm-db';
import {
  CloudflareBccAdapter,
  GmailWorkspaceAdapter,
  Microsoft365GraphAdapter,
  readCrmShadowEnv,
  resolveOAuthProvidersFromEnv,
  wrapShadowRepMailboxAdapter,
  type CrmShadowConfig,
} from '@archwayai/crm-mail';
import { resolveCrmAiClientFromEnv } from './ai-gateway.js';
import { scanOrgAutoCaptureSuggestions } from './auto-capture.js';
import {
  DEFAULT_BACKFILL_MAX_TICK_DURATION_MS,
  runOrgMailboxBackfillTick,
} from './mailbox-backfill-worker.js';
import {
  advanceRepCadenceStep,
  runOrgMailboxSyncSweep,
  runRottingDealSweep,
  type CrmWorkerDeps,
} from './index.js';
import { OAuthTokenBroker } from './oauth-broker.js';
import {
  drainQueuedPlaybookRuns,
  evaluateAndRunPlaybooks,
  runCustomPlaybookRulesForEvent,
} from './playbooks.js';

export const DEFAULT_SUBSCRIPTION_RECONCILE_INTERVAL_MS = 15 * 60 * 1000;
const MAX_TRACKED_SUBSCRIPTION_RECONCILE_ORGS = 10_000;
const lastSubscriptionReconcileByOrg = new Map<string, { atMs: number; asOfDate: string }>();

export function shouldRunSubscriptionReconcile(
  lastRun: { atMs: number; asOfDate: string } | undefined,
  nowMs: number,
  asOfDate: string,
  intervalMs: number = DEFAULT_SUBSCRIPTION_RECONCILE_INTERVAL_MS,
): boolean {
  if (!lastRun) return true;
  if (lastRun.asOfDate !== asOfDate) return true;
  if (intervalMs <= 0) return true;
  return nowMs - lastRun.atMs >= intervalMs;
}

export function resetSubscriptionReconcileThrottle(): void {
  lastSubscriptionReconcileByOrg.clear();
}

export interface WorkerTickSummary {
  orgId: string;
  webhooksRetried: number;
  webhooksDelivered: number;
  rottingEscalated: number;
  mailboxesPolled: number;
  cadencesAdvanced: number;
  snoozedReopened: number;
  capturesFound: number;
  queuedPlaybooksDrained: number;
  subscriptionsReconciled?: number;
  subscriptionCompaniesSynced?: number;
  backfillPagesProcessed?: number;
  backfillTimeBudgetExceeded?: boolean;
  errors: string[];
}

export interface RunWorkerTickOptions {
  shadow?: CrmShadowConfig;
  shadowFetch?: typeof fetch;
  /** Minimum interval between per-org effective-date subscription reconciliations (default: 15 min; always runs immediately on UTC day rollover). */
  subscriptionReconcileIntervalMs?: number;
  /** Optional YYYY-MM-DD override for deterministic subscription rollover testing. */
  subscriptionReconcileAsOfDate?: string;
  /** Injectable wall-clock ms provider for deterministic interval tests. */
  subscriptionReconcileNowMs?: () => number;
  /** Strict per-tick wall-clock budget for historical mailbox backfill (default: 2000 ms). */
  backfillMaxTickDurationMs?: number;
  /** Bounded backfill pages per worker tick (default: 2) so backfill never starves realtime work. */
  backfillMaxPagesPerTick?: number;
  /** Bounded backfill messages per worker tick (default: 100). */
  backfillMaxMessagesPerTick?: number;
  /** Injectable monotonic clock in ms for deterministic backfill budget tests. */
  backfillMonotonicNowMs?: () => number;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runWorkerTickForOrg(
  deps: CrmWorkerDeps,
  enterprise: CrmEnterpriseRepository,
  orgId: string,
  webhookMasterSecret: string,
  opts: RunWorkerTickOptions = {},
): Promise<WorkerTickSummary> {
  const cadenceBatchSize = 20;
  const effectiveShadow = opts.shadow ?? deps.shadow;
  const v22 = new CrmV22Repository(deps.pool);
  const errors: string[] = [];
  const recordSubsystemError = (subsystem: string, err: unknown) => {
    const message = errMsg(err);
    errors.push(`${subsystem}: ${message}`);
    console.error(JSON.stringify({ worker_subsystem_error: subsystem, orgId, error: message }));
  };

  const subNowMs = opts.subscriptionReconcileNowMs ? opts.subscriptionReconcileNowMs() : Date.now();
  const subAsOfDate =
    opts.subscriptionReconcileAsOfDate ?? new Date(subNowMs).toISOString().slice(0, 10);
  const subIntervalMs =
    opts.subscriptionReconcileIntervalMs ?? DEFAULT_SUBSCRIPTION_RECONCILE_INTERVAL_MS;
  const runSubReconcile = shouldRunSubscriptionReconcile(
    lastSubscriptionReconcileByOrg.get(orgId),
    subNowMs,
    subAsOfDate,
    subIntervalMs,
  );

  let mailboxSweepFailed = false;
  const [wh, rot, mail, dueCadences, reopenedThreads, drainedPlaybooks, subReconcile] = await Promise.all([
    enterprise
      .sweepRetryableWebhookDeliveries(orgId, webhookMasterSecret, {
        ...(effectiveShadow ? { shadow: effectiveShadow } : {}),
        ...(opts.shadowFetch ? { fetchImpl: opts.shadowFetch } : {}),
      })
      .catch((err) => {
        recordSubsystemError('webhook_retry_sweep', err);
        return { attempted: 0, delivered: 0, failed: 0 };
      }),
    runRottingDealSweep(deps, orgId).catch((err) => {
      recordSubsystemError('rotting_deal_sweep', err);
      return {
        checkedCount: 0,
        escalatedCount: 0,
        skippedExistingCount: 0,
        createdTaskIds: [],
      };
    }),
    runOrgMailboxSyncSweep(deps, orgId).catch((err) => {
      mailboxSweepFailed = true;
      recordSubsystemError('mailbox_sync_sweep', err);
      return {
        mailboxesPolled: 0,
        messagesSynced: 0,
        deduplicated: 0,
        inboundClassified: 0,
        errors: [],
        failedMailboxIds: [],
      };
    }),
    withOrgReadQuery<DueCadence>(
      deps.pool,
      orgId,
      `WITH due AS NOT MATERIALIZED (
         SELECT r.id, r.current_step, GREATEST(r.scheduler_polled_at, r.next_run_at) AS priority,
                COALESCE(
                  r.steps_json -> r.current_step -> 'requires_approval' = 'true'::jsonb
                  OR r.origin_actor_type = 'agent',
                  false
                ) AS approval_check
         FROM public.crm_cadence_runs r
         WHERE r.status = 'active' AND (r.next_run_at IS NULL OR r.next_run_at <= now())
           AND NOT EXISTS (
             SELECT 1 FROM public.crm_cadence_dispatch_claims c
             WHERE c.org_id = r.org_id AND c.run_id = r.id AND c.step_index = r.current_step
               AND (c.receipt_id IS NULL OR NOT starts_with(c.receipt_id, $2))
           )
       )
       (SELECT id, current_step, approval_check, priority
        FROM due WHERE NOT approval_check ORDER BY priority NULLS FIRST, id LIMIT $1)
       UNION ALL
       (SELECT id, current_step, approval_check, priority
        FROM due WHERE approval_check ORDER BY priority NULLS FIRST, id LIMIT $1)
       ORDER BY approval_check, priority NULLS FIRST, id`,
      [cadenceBatchSize + 1, CADENCE_DISPATCH_RELEASED_PREFIX],
    )
      .then(res => res.rows)
      .catch((err) => {
        recordSubsystemError('cadence_selection', err);
        return [];
      }),
    v22.reopenExpiredSnoozedThreads(orgId).catch((err) => {
      recordSubsystemError('reopen_snoozed_threads', err);
      return [];
    }),
    drainQueuedPlaybookRuns(deps, orgId, { webhookMasterSecret }).catch((err) => {
      recordSubsystemError('drain_queued_playbooks', err);
      return { claimed: 0, completed: 0, skipped: 0, failed: 0, errors: [] };
    }),
    runSubReconcile
      ? reconcileDueSubscriptionsAndCompanyArr(deps.pool, orgId, subAsOfDate)
          .then((res) => {
            if (lastSubscriptionReconcileByOrg.size >= MAX_TRACKED_SUBSCRIPTION_RECONCILE_ORGS) {
              const oldestKey = lastSubscriptionReconcileByOrg.keys().next().value;
              if (oldestKey !== undefined) lastSubscriptionReconcileByOrg.delete(oldestKey);
            }
            lastSubscriptionReconcileByOrg.set(orgId, { atMs: subNowMs, asOfDate: subAsOfDate });
            return res;
          })
          .catch((err) => {
            recordSubsystemError('subscription_reconciliation', err);
            return null;
          })
      : Promise.resolve(null),
  ]);

  const failedMailboxIds = new Set<string>(mail.failedMailboxIds ?? []);
  for (const mbErr of mail.errors ?? []) {
    if (mbErr.mailboxId) failedMailboxIds.add(mbErr.mailboxId);
    errors.push(`mailbox_sync(${mbErr.provider}/${mbErr.mailboxId}): ${mbErr.error}`);
  }
  for (const pbErr of drainedPlaybooks.errors ?? []) {
    errors.push(pbErr);
  }

  const sysActor: ActorContext = {
    orgId,
    actorId: 'crm-durable-worker',
    actorKind: 'flow',
    sourceKind: 'flow',
    role: 'admin',
  };
  const { batch, hasBacklog } = selectCadenceBatch(dueCadences, cadenceBatchSize);
  const stalled: DueCadence[] = [];
  let cadencesAdvanced = 0;
  if (mailboxSweepFailed) {
    // Fail-closed: never advance automated outreach when the org's mailbox sweep could not run.
    if (batch.length > 0) {
      errors.push(`cadence_advance_skipped: deferred ${batch.length} due cadence(s) because mailbox_sync_sweep failed`);
    }
  } else {
    for (const row of batch) {
      const res = await advanceRepCadenceStep(deps, sysActor, row.id, {
        scheduled: true,
        approvalCheckOnly: row.approval_check,
        ...(failedMailboxIds.size > 0 ? { blockedMailboxIds: failedMailboxIds } : {}),
      }).catch((err) => {
        errors.push(`cadence_advance(${row.id}): ${errMsg(err)}`);
        console.error('CRM cadence advancement failed', { orgId, runId: row.id, error: errMsg(err) });
        return null;
      });
      if (
        res &&
        res.outcome !== 'noop' &&
        res.outcome !== 'awaiting_approval' &&
        res.outcome !== 'deferred_mailbox_unhealthy'
      ) {
        cadencesAdvanced += 1;
      } else if (hasBacklog(row)) {
        stalled.push(row);
      }
    }
  }

  // A failed call may already have dispatched. Never rotate a committed claim.
  if (stalled.length) {
    await withOrgWriteQuery(deps.pool, orgId,
      `UPDATE public.crm_cadence_runs r SET scheduler_polled_at = statement_timestamp()
       FROM unnest($1::uuid[], $2::int[]) AS polled(id, step)
       WHERE r.id = polled.id AND r.current_step = polled.step AND r.status = 'active'
         AND r.next_run_at <= now()
         AND NOT EXISTS (
           SELECT 1 FROM public.crm_cadence_dispatch_claims c
           WHERE c.org_id = r.org_id AND c.run_id = r.id AND c.step_index = r.current_step
             AND (c.receipt_id IS NULL OR NOT starts_with(c.receipt_id, $3))
         )`,
      [stalled.map(row => row.id), stalled.map(row => row.current_step), CADENCE_DISPATCH_RELEASED_PREFIX],
    );
  }

  for (const reopened of reopenedThreads) {
    await deps.onEvent?.(orgId, 'crm_inbox_thread_unsnoozed', {
      thread_key: reopened.thread_key,
      object_slug: reopened.object_slug,
      record_id: reopened.record_id,
      assignee_actor_id: reopened.assignee_actor_id,
    }).catch((err) => {
      recordSubsystemError('unsnooze_event', err);
    });
  }

  const captureScan = await scanOrgAutoCaptureSuggestions(deps.pool, orgId, {
    lookbackDays: 30,
    limit: 50,
  }).catch((err) => {
    recordSubsystemError('auto_capture_scan', err);
    return {
      scannedActivities: 0,
      scannedBookings: 0,
      scannedSyncEvents: 0,
      suggestionsCreated: 0,
      suggestionsUpdated: 0,
      suggestions: [],
    };
  });

  // Historical mailbox backfill runs AFTER all high-priority realtime ticks (reply sync,
  // cadence suppression/dispatch, rotting deals, webhooks, playbooks) under a strict per-tick
  // wall-clock time budget and bounded page count so large imports never starve realtime CRM work.
  const backfillTick = await runOrgMailboxBackfillTick(deps, orgId, {
    maxPagesPerTick: opts.backfillMaxPagesPerTick ?? 2,
    maxMessagesPerTick: opts.backfillMaxMessagesPerTick ?? 100,
    maxTickDurationMs: opts.backfillMaxTickDurationMs ?? DEFAULT_BACKFILL_MAX_TICK_DURATION_MS,
    ...(opts.backfillMonotonicNowMs ? { monotonicNowMs: opts.backfillMonotonicNowMs } : {}),
  }).catch((err) => {
    recordSubsystemError('mailbox_backfill_tick', err);
    return {
      jobsProcessed: 0,
      pagesProcessed: 0,
      messagesScanned: 0,
      messagesImported: 0,
      messagesDeduped: 0,
      contactsMatched: 0,
      rateLimited: false,
      retryAfterAt: null,
      timeBudgetExceeded: false,
      budget_exceeded: false,
      elapsedMs: 0,
      relationshipsRecomputed: 0,
      job: null,
      errors: [],
    };
  });
  for (const bfErr of backfillTick.errors ?? []) {
    errors.push(`mailbox_backfill: ${bfErr}`);
  }

  return {
    orgId,
    webhooksRetried: wh.attempted,
    webhooksDelivered: wh.delivered,
    rottingEscalated: rot.escalatedCount,
    mailboxesPolled: mail.mailboxesPolled,
    cadencesAdvanced,
    snoozedReopened: reopenedThreads.length,
    capturesFound: captureScan.suggestionsCreated,
    queuedPlaybooksDrained: drainedPlaybooks.completed + drainedPlaybooks.skipped,
    subscriptionsReconciled: subReconcile?.subscriptions_reconciled ?? 0,
    subscriptionCompaniesSynced: subReconcile?.companies_synced ?? 0,
    backfillPagesProcessed: backfillTick.pagesProcessed,
    backfillTimeBudgetExceeded: backfillTick.timeBudgetExceeded,
    errors,
  };
}

export function buildWorkerHeartbeatFromTick(
  summary: WorkerTickSummary,
  opts: { workerVersion: string; shadowMode: boolean },
) {
  const status: 'ok' | 'degraded' = summary.errors.length > 0 ? 'degraded' : 'ok';
  const lastError = summary.errors.length > 0 ? summary.errors.join(' | ') : null;
  return {
    status,
    workerVersion: opts.workerVersion,
    shadowMode: opts.shadowMode,
    webhooksRetried: summary.webhooksRetried,
    webhooksDelivered: summary.webhooksDelivered,
    rottingEscalated: summary.rottingEscalated,
    mailboxesPolled: summary.mailboxesPolled,
    cadencesAdvanced: summary.cadencesAdvanced,
    snoozedReopened: summary.snoozedReopened,
    capturesFound: summary.capturesFound,
    lastError,
  };
}

export const DEV_WORKER_WEBHOOK_SECRET_FALLBACK = 'dev_worker_webhook_secret_32_bytes';
export const MIN_WORKER_PRODUCTION_SECRET_BYTES = 32;

export function resolveWorkerWebhookMasterSecret(env: NodeJS.ProcessEnv = process.env): string {
  const isProduction = env.NODE_ENV === 'production';
  const configured =
    env.CRM_WEBHOOK_MASTER_SECRET?.trim() ||
    env.ARCHWAY_CRM_REPLY_SECRET?.trim() ||
    env.CRM_REPLY_SIGNING_SECRET?.trim() ||
    '';

  if (isProduction) {
    if (
      !configured ||
      configured === DEV_WORKER_WEBHOOK_SECRET_FALLBACK ||
      Buffer.byteLength(configured, 'utf8') < MIN_WORKER_PRODUCTION_SECRET_BYTES
    ) {
      throw new Error(
        `CRM_WEBHOOK_MASTER_SECRET (or ARCHWAY_CRM_REPLY_SECRET / CRM_REPLY_SIGNING_SECRET) is required and must be at least ${MIN_WORKER_PRODUCTION_SECRET_BYTES} bytes in production`,
      );
    }
    return configured;
  }

  return configured || DEV_WORKER_WEBHOOK_SECRET_FALLBACK;
}

export function shouldDiscoverWorkerOrgs(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
): boolean {
  if (argv.includes('--no-discover')) return false;
  const raw = env.ARCHWAY_CRM_WORKER_DISCOVER_ORGS?.trim().toLowerCase();
  if (raw === 'false' || raw === '0' || raw === 'no') return false;
  return true;
}

async function main() {
  loadRootEnvIfPresent();
  const dbUrl = process.env.DATABASE_URL?.trim();
  if (!dbUrl) {
    console.error('[crm-worker] DATABASE_URL is required');
    process.exit(1);
  }
  const orgs = (process.env.ARCHWAY_CRM_WORKER_ORGS ?? process.env.ARCHWAY_CRM_ORG_ID ?? 'org_demo')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const discoverOrgs = shouldDiscoverWorkerOrgs(process.env, process.argv);
  const webhookMasterSecret = resolveWorkerWebhookMasterSecret(process.env);
  const shadow = readCrmShadowEnv(process.env);
  const intervalMs = Math.max(10_000, Number(process.env.ARCHWAY_CRM_WORKER_INTERVAL_MS ?? 120_000));
  const runOnce = process.argv.includes('--once');

  const pool = createCrmPool(dbUrl, { max: 8 });
  const { role } = await assertNonPrivilegedRuntimeRole(pool);
  const repo = new CrmRepository(pool);
  const phase2 = new CrmPhase2Repository(pool, repo);
  const enterprise = new CrmEnterpriseRepository(pool, { shadow });
  const workerHeartbeats = new CrmV21WorkerRepository(pool);
  const WORKER_VERSION = '2.7.0';
  const ai = resolveCrmAiClientFromEnv();
  const publicBaseUrl =
    process.env.CRM_PUBLIC_BASE_URL ??
    process.env.ARCHWAY_CONSOLE_RESOURCE_URI ??
    'http://127.0.0.1:4201';
  const oauthBroker = new OAuthTokenBroker({
    pool,
    vaultMasterKey: process.env.CRM_VAULT_MASTER_KEY,
    stateSigningSecret: webhookMasterSecret,
    providers: resolveOAuthProvidersFromEnv(process.env, publicBaseUrl),
    connectBrokerUrl: process.env.ARCHWAY_CONNECT_URL,
    connectBrokerToken: process.env.ARCHWAY_CONNECT_TOKEN,
    shadow,
  });

  const deps: CrmWorkerDeps = {
    pool,
    repo,
    phase2,
    ai,
    shadow,
    vaultMasterKey: process.env.CRM_VAULT_MASTER_KEY,
    trackingSecret: process.env.CRM_TRACKING_SECRET ?? webhookMasterSecret,
    publicBaseUrl,
    adapters: {
      gmail: wrapShadowRepMailboxAdapter(new GmailWorkspaceAdapter(), shadow, { topic: 'cadence_send' }),
      m365: wrapShadowRepMailboxAdapter(new Microsoft365GraphAdapter(), shadow, { topic: 'cadence_send' }),
      bcc: new CloudflareBccAdapter(),
    },
    resolveConnectToken: (bindingRef, targetOrgId, opts) =>
      oauthBroker.resolveAccessToken(targetOrgId ?? orgs[0]!, bindingRef, opts),
    onEvent: async (orgId, eventName, properties) => {
      const event = {
        event_id: `evt_wrk_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
        org_id: orgId,
        event_name: eventName,
        occurred_at: new Date().toISOString(),
        properties,
      };
      await Promise.allSettled([
        enterprise.dispatchWebhookEvent(orgId, event, webhookMasterSecret, { shadow }),
        evaluateAndRunPlaybooks(deps, event),
        runCustomPlaybookRulesForEvent(deps, event, { webhookMasterSecret }),
      ]);
    },
  };

  console.log(
    JSON.stringify({
      service: 'archway-crm-worker',
      version: WORKER_VERSION,
      pg_role: role,
      orgs,
      discover_orgs: discoverOrgs,
      ai_provider: ai?.provider ?? 'deterministic',
      oauth_vault: oauthBroker.getStatus().vault_configured,
      shadow_mode: shadow.enabled,
      mode: runOnce ? 'once' : `interval_${intervalMs}ms`,
    }),
  );

  let stopping = false;
  const shutdown = async () => {
    stopping = true;
    await pool.end().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  do {
    const activeOrgs = discoverOrgs
      ? await workerHeartbeats.discoverActiveOrgs(orgs)
      : Array.from(new Set(orgs));
    for (const orgId of activeOrgs) {
      if (stopping) break;
      try {
        const summary = await runWorkerTickForOrg(deps, enterprise, orgId, webhookMasterSecret);
        const heartbeat = buildWorkerHeartbeatFromTick(summary, {
          workerVersion: WORKER_VERSION,
          shadowMode: shadow.enabled,
        });
        await workerHeartbeats.recordHeartbeat(orgId, heartbeat).catch(() => null);
        console.log(JSON.stringify({ tick: summary, status: heartbeat.status, at: new Date().toISOString() }));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await workerHeartbeats
          .recordHeartbeat(orgId, {
            status: 'error',
            workerVersion: WORKER_VERSION,
            shadowMode: shadow.enabled,
            webhooksRetried: 0,
            webhooksDelivered: 0,
            rottingEscalated: 0,
            mailboxesPolled: 0,
            cadencesAdvanced: 0,
            snoozedReopened: 0,
            capturesFound: 0,
            lastError: message,
          })
          .catch(() => null);
        console.error(JSON.stringify({ tick_error: message, orgId, at: new Date().toISOString() }));
      }
    }
    if (runOnce || stopping) break;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  } while (!stopping);

  await pool.end();
}

const isEntrypoint = process.argv[1]?.endsWith('runner.js') || process.argv[1]?.endsWith('runner.ts');
if (isEntrypoint) {
  main().catch((err) => {
    console.error('[crm-worker] fatal:', err);
    process.exit(1);
  });
}
