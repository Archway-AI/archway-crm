import {
  assertNonPrivilegedRuntimeRole,
  createCrmPool,
  CrmEnterpriseRepository,
  CrmPhase2Repository,
  CrmRepository,
  CrmV21WorkerRepository,
  CrmV22Repository,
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
  advanceRepCadenceStep,
  runOrgMailboxSyncSweep,
  runRottingDealSweep,
  type CrmWorkerDeps,
} from './index.js';
import { OAuthTokenBroker } from './oauth-broker.js';
import { evaluateAndRunPlaybooks } from './playbooks.js';

export interface WorkerTickSummary {
  orgId: string;
  webhooksRetried: number;
  webhooksDelivered: number;
  rottingEscalated: number;
  mailboxesPolled: number;
  cadencesAdvanced: number;
  snoozedReopened: number;
  capturesFound: number;
}

export async function runWorkerTickForOrg(
  deps: CrmWorkerDeps,
  enterprise: CrmEnterpriseRepository,
  orgId: string,
  webhookMasterSecret: string,
  opts: { shadow?: CrmShadowConfig; shadowFetch?: typeof fetch } = {},
): Promise<WorkerTickSummary> {
  const cadenceBatchSize = 20;
  const effectiveShadow = opts.shadow ?? deps.shadow;
  const v22 = new CrmV22Repository(deps.pool);
  const [wh, rot, mail, dueCadences, reopenedThreads] = await Promise.all([
    enterprise
      .sweepRetryableWebhookDeliveries(orgId, webhookMasterSecret, {
        ...(effectiveShadow ? { shadow: effectiveShadow } : {}),
        ...(opts.shadowFetch ? { fetchImpl: opts.shadowFetch } : {}),
      })
      .catch(() => ({
        attempted: 0,
        delivered: 0,
        failed: 0,
      })),
    runRottingDealSweep(deps, orgId).catch(() => ({
      checkedCount: 0,
      escalatedCount: 0,
      skippedExistingCount: 0,
      createdTaskIds: [],
    })),
    runOrgMailboxSyncSweep(deps, orgId).catch(() => ({
      mailboxesPolled: 0,
      messagesSynced: 0,
      deduplicated: 0,
    })),
    withOrgReadQuery<{ id: string; current_step: number; approval_check: boolean }>(
      deps.pool,
      orgId,
      `WITH due AS NOT MATERIALIZED (
         SELECT r.id, r.current_step, GREATEST(r.scheduler_polled_at, r.next_run_at) AS priority,
                COALESCE(r.steps_json -> r.current_step -> 'requires_approval' = 'true'::jsonb, false) AS approval_check
         FROM public.crm_cadence_runs r
         WHERE r.status = 'active' AND (r.next_run_at IS NULL OR r.next_run_at <= now())
           AND NOT EXISTS (
             SELECT 1 FROM public.crm_cadence_dispatch_claims c
             WHERE c.org_id = r.org_id AND c.run_id = r.id AND c.step_index = r.current_step
           )
       )
       (SELECT id, current_step, approval_check, priority
        FROM due WHERE NOT approval_check ORDER BY priority NULLS FIRST, id LIMIT $1)
       UNION ALL
       (SELECT id, current_step, approval_check, priority
        FROM due WHERE approval_check ORDER BY priority NULLS FIRST, id LIMIT $1)
       ORDER BY approval_check, priority NULLS FIRST, id`,
      [cadenceBatchSize + 1],
    )
      .then(res => res.rows)
      .catch(() => {
        console.error('CRM cadence selection failed', { orgId });
        return [];
      }),
    v22.reopenExpiredSnoozedThreads(orgId).catch(() => []),
  ]);

  const sysActor: ActorContext = {
    orgId,
    actorId: 'crm-durable-worker',
    actorKind: 'flow',
    sourceKind: 'flow',
    role: 'admin',
  };
  const ordinary = dueCadences.filter(row => !row.approval_check);
  const pending = dueCadences.filter(row => row.approval_check);
  const stalled: typeof ordinary = [];
  let cadencesAdvanced = 0;
  for (const row of [...ordinary.slice(0, cadenceBatchSize), ...pending.slice(0, cadenceBatchSize)]) {
    const res = await advanceRepCadenceStep(deps, sysActor, row.id, {
      scheduled: true, approvalCheckOnly: row.approval_check,
    }).catch(() => {
      console.error('CRM cadence advancement failed', { orgId, runId: row.id });
      return null;
    });
    if (res && res.outcome !== 'noop' && res.outcome !== 'awaiting_approval') {
      cadencesAdvanced += 1;
    } else if ((row.approval_check ? pending : ordinary).length > cadenceBatchSize) {
      stalled.push(row);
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
         )`,
      [stalled.map(row => row.id), stalled.map(row => row.current_step)],
    );
  }

  for (const reopened of reopenedThreads) {
    await deps.onEvent?.(orgId, 'crm_inbox_thread_unsnoozed', {
      thread_key: reopened.thread_key,
      object_slug: reopened.object_slug,
      record_id: reopened.record_id,
      assignee_actor_id: reopened.assignee_actor_id,
    }).catch(() => {});
  }

  const captureScan = await scanOrgAutoCaptureSuggestions(deps.pool, orgId, {
    lookbackDays: 30,
    limit: 50,
  }).catch(() => ({
    scannedActivities: 0,
    scannedBookings: 0,
    scannedSyncEvents: 0,
    suggestionsCreated: 0,
    suggestionsUpdated: 0,
    suggestions: [],
  }));

  return {
    orgId,
    webhooksRetried: wh.attempted,
    webhooksDelivered: wh.delivered,
    rottingEscalated: rot.escalatedCount,
    mailboxesPolled: mail.mailboxesPolled,
    cadencesAdvanced,
    snoozedReopened: reopenedThreads.length,
    capturesFound: captureScan.suggestionsCreated,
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

async function main() {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    console.error('[crm-worker] DATABASE_URL is required');
    process.exit(1);
  }
  const orgs = (process.env.ARCHWAY_CRM_WORKER_ORGS ?? process.env.ARCHWAY_CRM_ORG_ID ?? 'org_archwayai')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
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
  const WORKER_VERSION = '2.5.0';
  const ai = resolveCrmAiClientFromEnv();
  const publicBaseUrl =
    process.env.CRM_PUBLIC_BASE_URL ??
    process.env.ARCHWAY_CONSOLE_RESOURCE_URI ??
    'https://api.crm.archwayai.com';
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
    adapters: {
      gmail: wrapShadowRepMailboxAdapter(new GmailWorkspaceAdapter(), shadow, { topic: 'cadence_send' }),
      m365: wrapShadowRepMailboxAdapter(new Microsoft365GraphAdapter(), shadow, { topic: 'cadence_send' }),
      bcc: new CloudflareBccAdapter(),
    },
    resolveConnectToken: (bindingRef, targetOrgId) =>
      oauthBroker.resolveAccessToken(targetOrgId ?? orgs[0]!, bindingRef),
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
      ]);
    },
  };

  console.log(
    JSON.stringify({
      service: 'archway-crm-worker',
      version: WORKER_VERSION,
      pg_role: role,
      orgs,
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
    const activeOrgs = await workerHeartbeats.discoverActiveOrgs(orgs);
    for (const orgId of activeOrgs) {
      if (stopping) break;
      try {
        const summary = await runWorkerTickForOrg(deps, enterprise, orgId, webhookMasterSecret);
        await workerHeartbeats
          .recordHeartbeat(orgId, {
            status: 'ok',
            workerVersion: WORKER_VERSION,
            shadowMode: shadow.enabled,
            webhooksRetried: summary.webhooksRetried,
            webhooksDelivered: summary.webhooksDelivered,
            rottingEscalated: summary.rottingEscalated,
            mailboxesPolled: summary.mailboxesPolled,
            cadencesAdvanced: summary.cadencesAdvanced,
            snoozedReopened: summary.snoozedReopened,
            capturesFound: summary.capturesFound,
          })
          .catch(() => null);
        console.log(JSON.stringify({ tick: summary, at: new Date().toISOString() }));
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
