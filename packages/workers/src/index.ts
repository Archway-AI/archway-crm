import { prepareMailboxMessage, processInboundReplyIntent } from './reply-intent.js';
import type { Pool, PoolClient } from 'pg';
import { parseCsvRecords } from '@archwayai/crm-contracts';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import {
  buildLegacyCustomFieldsEmailExtractSql,
  buildLegacyCustomFieldsEmailMatchSql,
  CADENCE_DISPATCH_RELEASED_PREFIX,
  checkRecipientComplianceHoldTx,
  CrmDomainError,
  CrmMailboxBackfillRepository,
  CrmOAuthVaultRepository,
  CrmPhase2Repository,
  CrmRepository,
  CrmV24Repository,
  extractPersonEmailIdentities,
  findSuppressedEmailsTx,
  hasReplyProbeMarker,
  isLivePostgresPool,
  isReleasedDispatchReceipt,
  LEGACY_CUSTOM_FIELD_EMAIL_KEYS,
  openSequenceRuns,
  reserveMailboxDailySendSlotOnClient,
  summarizeImportReconciliation,
  withOrgReadQuery,
  withOrgTx,
  withOrgWriteQuery,
  type ActorContext,
  type BulkIngestRowDisposition,
  type ImportManifestRowInput,
  type ImportReconciliationSummary,
  type IngestedInbound,
} from '@archwayai/crm-db';
import {
  applyPrivacyTier,
  assessMailboxSyncHealth,
  isM365ExpiredDeltaError,
  DEFAULT_MAILBOX_MAX_SYNC_AGE_MS,
  dispatchCrmShadowWebhook,
  enforceRepSendPolicy,
  MailPolicyError,
  resolveMailboxMaxSyncAgeMs,
  type CrmShadowConfig,
  type ImapPrivacyTier,
  type MailboxOAuthOperation,
  type MailboxPrivacyTier,
  type RepMailboxAdapter,
  type RepMailboxProvider,
  type SyncedEmailMessage,
} from '@archwayai/crm-mail';
export { DEFAULT_MAILBOX_MAX_SYNC_AGE_MS, resolveMailboxMaxSyncAgeMs };
import { publicCadenceRun } from './cadence-view.js';
import type { CrmAiClient } from './ai-gateway.js';
import {
  buildUnsubscribeToken,
  chooseSequenceVariant,
  injectEmailTracking,
  renderCadenceHtmlBody,
  resolveSequenceStepVariant,
} from './email-tracking.js';
import { prepareSealedImapSmtpSend, syncSealedImapMailbox } from './imap-runtime.js';

export const CRM_TEMPORAL_TASK_QUEUE = 'archway-crm-workers' as const;

export interface CadenceStepSpec {
  delay_hours: number;
  subject: string;
  body_text: string;
  subject_b?: string;
  body_text_b?: string;
  body_template_b?: string;
  variant_b?: { subject?: string; body_text?: string; body_template?: string };
  variants?: { B?: { subject?: string; body_text?: string; body_template?: string } };
  requires_approval?: boolean;
}

export interface DurableWorkflowSpec {
  readonly workflowType: string;
  readonly taskQueue: typeof CRM_TEMPORAL_TASK_QUEUE;
  readonly defaultScheduleCron?: string;
  readonly retryPolicy: {
    readonly initialIntervalSec: number;
    readonly backoffCoefficient: number;
    readonly maximumAttempts: number;
  };
}

/**
 * Canonical Temporal workflow & schedule registry for Archway CRM.
 * All workflow transitions are pure & idempotent; side effects execute exclusively inside activities.
 */
export const CRM_WORKFLOW_SPECS: Record<string, DurableWorkflowSpec> = {
  mailboxSyncWorkflow: {
    workflowType: 'crm.mailboxSyncWorkflow',
    taskQueue: CRM_TEMPORAL_TASK_QUEUE,
    defaultScheduleCron: '*/2 * * * *',
    retryPolicy: { initialIntervalSec: 10, backoffCoefficient: 2, maximumAttempts: 5 },
  },
  rottingDealSweepWorkflow: {
    workflowType: 'crm.rottingDealSweepWorkflow',
    taskQueue: CRM_TEMPORAL_TASK_QUEUE,
    defaultScheduleCron: '0 */4 * * *',
    retryPolicy: { initialIntervalSec: 15, backoffCoefficient: 2, maximumAttempts: 3 },
  },
  repCadenceWorkflow: {
    workflowType: 'crm.repCadenceWorkflow',
    taskQueue: CRM_TEMPORAL_TASK_QUEUE,
    retryPolicy: { initialIntervalSec: 30, backoffCoefficient: 2, maximumAttempts: 5 },
  },
  bulkCsvIngestWorkflow: {
    workflowType: 'crm.bulkCsvIngestWorkflow',
    taskQueue: CRM_TEMPORAL_TASK_QUEUE,
    retryPolicy: { initialIntervalSec: 10, backoffCoefficient: 2, maximumAttempts: 3 },
  },
};

export interface CrmWorkerDeps {
  pool: Pool;
  repo: CrmRepository;
  phase2: CrmPhase2Repository;
  ai?: CrmAiClient;
  vaultMasterKey?: string;
  adapters?: Partial<Record<RepMailboxProvider, RepMailboxAdapter>>;
  shadow?: CrmShadowConfig;
  shadowFetch?: typeof fetch;
  backfillFetch?: typeof fetch;
  gmailBackfillBaseUrl?: string;
  m365BackfillBaseUrl?: string;
  trackingSecret?: string;
  publicBaseUrl?: string;
  allowSandboxFallback?: boolean;
  maxMailboxSyncStaleMs?: number;
  resolveConnectToken?: (
    bindingRef: string,
    orgId?: string,
    opts?: { requiredOperation?: MailboxOAuthOperation },
  ) => Promise<string | undefined>;
  onEvent?: (orgId: string, eventName: string, properties: Record<string, unknown>) => Promise<void>;
}

/**
 * 1. Durable Rotting-Deal Escalation Sweep Activity/Workflow:
 * Scans open deals exceeding their stage's `rotting_days` SLA and idempotently opens
 * a single high-priority /today intervention task per rotting deal (never duplicates).
 */
export async function runRottingDealSweep(
  deps: CrmWorkerDeps,
  orgId: string,
  opts: { now?: Date } = {},
): Promise<{ checkedCount: number; escalatedCount: number; skippedExistingCount: number; createdTaskIds: string[] }> {
  const actor: ActorContext = {
    orgId,
    actorId: 'crm-rotting-sweep-worker',
    actorKind: 'flow',
    sourceKind: 'flow',
    role: 'admin',
  };
  const nowIso = (opts.now ?? new Date()).toISOString();

  const { result, escalatedDeals } = await withOrgTx(deps.pool, orgId, async (client) => {
    const rotting = await client.query<{
      id: string;
      title: string;
      stage_slug: string;
      owner_id: string | null;
      amount_cents: string;
      currency: string;
      rotting_days: number;
      days_in_stage: number;
    }>(
      `SELECT d.id, d.title, d.stage_slug, d.owner_id, d.amount_cents::text, d.currency,
              COALESCE(s.rotting_days, 14)::int AS rotting_days,
              FLOOR(EXTRACT(EPOCH FROM ($1::timestamptz - d.stage_entered_at)) / 86400.0)::int AS days_in_stage
       FROM public.crm_deals d
       LEFT JOIN public.crm_pipelines p ON p.org_id = d.org_id AND p.slug = d.pipeline_slug
       LEFT JOIN public.crm_pipeline_stages s ON s.org_id = d.org_id AND s.pipeline_id = p.id AND s.slug = d.stage_slug
       WHERE d.archived_at IS NULL
         AND d.status = 'open'
         AND d.stage_entered_at <= ($1::timestamptz - make_interval(days => COALESCE(s.rotting_days, 14)))
       ORDER BY d.amount_cents DESC`,
      [nowIso],
    );

    if (rotting.rows.length === 0) {
      return {
        result: {
          checkedCount: 0,
          escalatedCount: 0,
          skippedExistingCount: 0,
          createdTaskIds: [] as string[],
        },
        escalatedDeals: [] as typeof rotting.rows,
      };
    }

    const existingRes = await client.query<{ record_id: string }>(
      `SELECT DISTINCT record_id
       FROM public.crm_tasks
       WHERE object_slug = 'deal'
         AND record_id = ANY($1::uuid[])
         AND status = 'open'
         AND title LIKE '[Rotting SLA]%'`,
      [rotting.rows.map((d) => d.id)],
    );
    const existingDealIds = new Set(existingRes.rows.map((r) => r.record_id));

    const toEscalate: typeof rotting.rows = [];
    let skippedExistingCount = 0;
    for (const deal of rotting.rows) {
      if (existingDealIds.has(deal.id)) {
        skippedExistingCount += 1;
      } else {
        toEscalate.push(deal);
      }
    }

    let createdTaskIds: string[] = [];
    if (toEscalate.length > 0) {
      const insRes = await client.query<{ id: string; record_id: string }>(
        `WITH src AS (
           SELECT u.record_id, u.title, u.assignee_id, u.ord
           FROM unnest($2::uuid[], $3::text[], $4::text[]) WITH ORDINALITY AS u(record_id, title, assignee_id, ord)
         )
         INSERT INTO public.crm_tasks (org_id, object_slug, record_id, title, priority, assignee_id, due_at)
         SELECT $1, 'deal', src.record_id, src.title, 'high', src.assignee_id, $5::timestamptz + interval '24 hours'
         FROM src
         ORDER BY src.ord
         RETURNING id, record_id`,
        [
          orgId,
          toEscalate.map((d) => d.id),
          toEscalate.map(
            (d) => `[Rotting SLA] Unblock "${d.title}" (${d.days_in_stage}d in ${d.stage_slug}, SLA ${d.rotting_days}d)`,
          ),
          toEscalate.map((d) => d.owner_id ?? actor.actorId),
          nowIso,
        ],
      );
      const taskIdByDealId = new Map(insRes.rows.map((r) => [r.record_id, r.id]));
      createdTaskIds = toEscalate.map((d) => taskIdByDealId.get(d.id)!);
    }

    return {
      result: {
        checkedCount: rotting.rows.length,
        escalatedCount: createdTaskIds.length,
        skippedExistingCount,
        createdTaskIds,
      },
      escalatedDeals: toEscalate,
    };
  });

  if (deps.onEvent && escalatedDeals.length > 0) {
    for (const deal of escalatedDeals) {
      await deps.onEvent(orgId, 'crm_deal_rotting', {
        deal_id: deal.id,
        stage_slug: deal.stage_slug,
        days_in_stage: deal.days_in_stage,
        rotting_days: deal.rotting_days,
        amount_cents: Number(deal.amount_cents),
        currency: deal.currency,
        occurred_at: nowIso,
      });
    }
  }

  return result;
}

/**
 * 2. Durable Lane 1 Mailbox Sync Sweep:
 * Polls every active non-BCC mailbox for an org via its configured RepMailboxAdapter,
 * applies privacy tier redaction, deduplicates, and updates Warmest Intro scores.
 */
export interface MailboxSyncErrorEntry {
  mailboxId: string;
  provider: string;
  error: string;
}

export async function runOrgMailboxSyncSweep(
  deps: CrmWorkerDeps,
  orgId: string,
): Promise<{
  mailboxesPolled: number;
  messagesSynced: number;
  deduplicated: number;
  inboundClassified: number;
  errors: MailboxSyncErrorEntry[];
  failedMailboxIds: string[];
}> {
  const actor: ActorContext = {
    orgId,
    actorId: 'crm-mailbox-sync-worker',
    actorKind: 'sync',
    sourceKind: 'sync',
    role: 'admin',
  };
  const mailboxes = await deps.phase2.listMailboxes(actor);
  let mailboxesPolled = 0;
  let messagesSynced = 0;
  let deduplicated = 0;
  let inboundClassified = 0;
  const errors: MailboxSyncErrorEntry[] = [];
  const failedMailboxIdSet = new Set<string>();
  const degradedMailboxes: Array<{
    mailboxId: string;
    error: string;
    attemptedAt: string;
    reconsentRequired?: boolean;
    resetM365Delta?: boolean;
  }> = [];
  const replyDeps: CrmWorkerDeps = deps.repo ? deps : { ...deps, repo: new CrmRepository(deps.pool) };

  const normalizeSyncCursor = (
    provider: RepMailboxProvider,
    prevCursor: Record<string, unknown>,
    nextCursor: Record<string, unknown>,
  ): Record<string, unknown> => {
    const nowIso = new Date().toISOString();
    if (
      (provider !== 'gmail' || prevCursor.reconsentRequired === true) &&
      prevCursor.syncHealth === 'degraded' &&
      nextCursor.syncHealth === 'degraded' &&
      nextCursor.lastSyncError === prevCursor.lastSyncError &&
      assessMailboxSyncHealth({
        ...nextCursor,
        syncHealth: 'healthy',
        reconsentRequired: false,
        missingScopes: undefined,
      }).healthy
    ) {
      const recovered: Record<string, unknown> = { ...nextCursor };
      recovered.syncHealth = 'healthy';
      recovered.lastSyncAttemptAt = nowIso;
      recovered.lastSyncedAt = nowIso;
      recovered.lastHealthySyncAt = nowIso;
      delete recovered.lastSyncError;
      delete recovered.reconsentRequired;
      delete recovered.missingScopes;
      return recovered;
    }
    const withoutStaleReconsent: Record<string, unknown> = { ...nextCursor };
    delete withoutStaleReconsent.reconsentRequired;
    delete withoutStaleReconsent.missingScopes;
    if (assessMailboxSyncHealth(withoutStaleReconsent).healthy) {
      delete withoutStaleReconsent.lastSyncError;
      const hasNewHealthyTs =
        typeof withoutStaleReconsent.lastHealthySyncAt === 'string' &&
        withoutStaleReconsent.lastHealthySyncAt.trim().length > 0 &&
        withoutStaleReconsent.lastHealthySyncAt !== prevCursor.lastHealthySyncAt;
      const hasNewSyncedTs =
        typeof withoutStaleReconsent.lastSyncedAt === 'string' &&
        withoutStaleReconsent.lastSyncedAt.trim().length > 0 &&
        withoutStaleReconsent.lastSyncedAt !== prevCursor.lastSyncedAt;
      return {
        ...withoutStaleReconsent,
        syncHealth: 'healthy',
        lastSyncAttemptAt:
          typeof withoutStaleReconsent.lastSyncAttemptAt === 'string' &&
          withoutStaleReconsent.lastSyncAttemptAt.trim().length > 0 &&
          withoutStaleReconsent.lastSyncAttemptAt !== prevCursor.lastSyncAttemptAt
            ? withoutStaleReconsent.lastSyncAttemptAt
            : nowIso,
        lastSyncedAt: hasNewSyncedTs ? withoutStaleReconsent.lastSyncedAt : nowIso,
        lastHealthySyncAt: hasNewHealthyTs ? withoutStaleReconsent.lastHealthySyncAt : nowIso,
      };
    }
    return nextCursor;
  };

  const recordSyncFailure = (mailboxId: string, provider: RepMailboxProvider, err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    const reconsentRequired =
      (err instanceof CrmDomainError || err instanceof MailPolicyError) &&
      err.code === 'MAILBOX_INSUFFICIENT_SCOPE';
    const resetM365Delta = provider === 'm365' && isM365ExpiredDeltaError(0, message);
    failedMailboxIdSet.add(mailboxId);
    errors.push({ mailboxId, provider, error: message });
    degradedMailboxes.push({
      mailboxId,
      error: message,
      attemptedAt: new Date().toISOString(),
      reconsentRequired,
      resetM365Delta,
    });
  };

  const surfacePartialDegradation = (
    mailboxId: string,
    provider: RepMailboxProvider,
    nextCursor: Record<string, unknown>,
  ) => {
    const health = assessMailboxSyncHealth(nextCursor);
    if (!health.healthy) {
      failedMailboxIdSet.add(mailboxId);
      errors.push({
        mailboxId,
        provider,
        error: health.lastSyncError ?? health.detail ?? 'Mailbox sync degraded',
      });
    }
  };

  const classifySyncedInbound = async (
    mailboxId: string,
    provider: RepMailboxProvider,
    tier: MailboxPrivacyTier,
    rawMessages: SyncedEmailMessage[],
    inboundMap: Map<string, IngestedInbound> | undefined,
  ) => {
    if (!inboundMap || inboundMap.size === 0) return;
    let ordinary = 0;
    for (const msg of rawMessages) {
      const event = inboundMap.get(msg.externalMessageId);
      if (!event || msg.direction !== 'inbound' || (!(msg.bodyText || msg.subject) && !event.metadataReviewRequired)) continue;
      inboundMap.delete(msg.externalMessageId);
      const deterministicOnly = !event.withdrawal && !event.addressSuppressed && ++ordinary > 10;
      try {
        const classified = await processInboundReplyIntent(
          replyDeps,
          actor,
          {
            fromEmail: msg.fromEmail,
            subject: msg.subject,
            bodyText: msg.bodyText ?? '',
            threadId: msg.threadId ?? undefined,
            externalMessageId: msg.externalMessageId,
          },
          { mailboxEvent: { ...event, tier }, deterministicOnly },
        );
        if (classified) inboundClassified += 1;
      } catch (err) {
        errors.push({
          mailboxId,
          provider,
          error: `reply_intent(${msg.externalMessageId}): ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  };

  const matchSyncedReplyProbes = async (
    mailboxId: string,
    rawMessages: SyncedEmailMessage[],
  ) => {
    if (!isLivePostgresPool(deps.pool) || rawMessages.length === 0) return;
    const candidates = rawMessages.filter(
      (m) => m.direction === 'inbound' && (hasReplyProbeMarker(m.subject) || Boolean(m.inReplyTo)),
    );
    if (candidates.length === 0) return;
    const backfillRepo = new CrmMailboxBackfillRepository(deps.pool);
    await backfillRepo
      .matchInboundReplyProbesBatch(
        actor,
        mailboxId,
        candidates.map((m) => ({
          toAddresses: m.toEmails,
          inReplyTo: m.inReplyTo ?? null,
          references: m.references,
          subject: m.subject,
          receivedAt: m.occurredAt,
        })),
      )
      .catch(() => []);
  };

  const vault = new CrmOAuthVaultRepository(deps.pool);
  for (const mb of mailboxes) {
    if (mb.status !== 'active') continue;
    const mailboxId = String(mb.id);
    const provider = String(mb.provider) as RepMailboxProvider;
    if (provider === 'bcc') continue;
    const tier = String(mb.privacy_tier ?? 'metadata_only') as MailboxPrivacyTier;
    const prevCursor = (mb.cursor_json as Record<string, unknown>) ?? {};
    const adapter = deps.adapters?.[provider];

    if (provider === 'imap_smtp' && !adapter) {
      if (!mb.connect_binding_ref || !deps.vaultMasterKey) {
        recordSyncFailure(mailboxId, provider, new Error('Mailbox credentials unavailable or disconnected'));
        continue;
      }
      try {
        mailboxesPolled += 1;
        const imapTier: ImapPrivacyTier =
          tier === 'full_content' ? 'full_body' : tier === 'subject_and_metadata' ? 'snippet' : 'metadata_only';
        const syncOut = await syncSealedImapMailbox(
          { vault, vaultMasterKey: deps.vaultMasterKey },
          {
            orgId,
            bindingRef: String(mb.connect_binding_ref),
            cursor: prevCursor,
            privacyTier: imapTier,
            selfAddresses: [String(mb.email_address)],
          },
        );
        const nextCursor = normalizeSyncCursor(provider, prevCursor, syncOut.nextCursor);
        const redacted = syncOut.messages.map((m) => prepareMailboxMessage(m, tier));
        const ingested = await deps.phase2.ingestMailboxMessages(actor, mailboxId, redacted, nextCursor);
        messagesSynced += ingested.syncedCount;
        deduplicated += ingested.deduplicatedCount;
        surfacePartialDegradation(mailboxId, provider, nextCursor);
        await matchSyncedReplyProbes(mailboxId, syncOut.messages);
        await classifySyncedInbound(mailboxId, provider, tier, syncOut.messages, ingested.inbound);
      } catch (err) {
        recordSyncFailure(mailboxId, provider, err);
      }
      continue;
    }

    if (!adapter || typeof adapter.sync !== 'function') continue;
    if (provider === 'gmail' || provider === 'm365') {
      try {
        const accessToken =
          mb.connect_binding_ref && deps.resolveConnectToken
            ? await deps.resolveConnectToken(String(mb.connect_binding_ref), orgId, {
                requiredOperation: 'sync',
              })
            : undefined;
        if (!accessToken) {
          if (deps.resolveConnectToken && mb.connect_binding_ref) {
            recordSyncFailure(mailboxId, provider, new Error('Mailbox credentials unavailable or disconnected'));
          }
          continue;
        }
        mailboxesPolled += 1;
        const syncOut = await adapter.sync(prevCursor, {
          accessToken,
          privacyTier: tier,
        });
        const nextCursor = normalizeSyncCursor(provider, prevCursor, syncOut.nextCursor);
        const redacted = syncOut.messages.map((m) => prepareMailboxMessage(m, tier));
        const ingested = await deps.phase2.ingestMailboxMessages(actor, mailboxId, redacted, nextCursor);
        messagesSynced += ingested.syncedCount;
        deduplicated += ingested.deduplicatedCount;
        surfacePartialDegradation(mailboxId, provider, nextCursor);
        await matchSyncedReplyProbes(mailboxId, syncOut.messages);
        await classifySyncedInbound(mailboxId, provider, tier, syncOut.messages, ingested.inbound);
      } catch (err) {
        recordSyncFailure(mailboxId, provider, err);
      }
      continue;
    }

    try {
      const accessToken =
        mb.connect_binding_ref && deps.resolveConnectToken
          ? await deps.resolveConnectToken(String(mb.connect_binding_ref), orgId)
          : undefined;
      mailboxesPolled += 1;
      const syncOut = await adapter.sync(prevCursor, {
        accessToken,
        privacyTier: tier,
      });
      const nextCursor = normalizeSyncCursor(provider, prevCursor, syncOut.nextCursor);
      const redacted = syncOut.messages.map((m) => prepareMailboxMessage(m, tier));
      const ingested = await deps.phase2.ingestMailboxMessages(actor, mailboxId, redacted, nextCursor);
      messagesSynced += ingested.syncedCount;
      deduplicated += ingested.deduplicatedCount;
      surfacePartialDegradation(mailboxId, provider, nextCursor);
      await matchSyncedReplyProbes(mailboxId, syncOut.messages);
      await classifySyncedInbound(mailboxId, provider, tier, syncOut.messages, ingested.inbound);
    } catch (err) {
      recordSyncFailure(mailboxId, provider, err);
    }
  }

  if (degradedMailboxes.length > 0 && deps.pool) {
    await withOrgWriteQuery(
      deps.pool,
      orgId,
      `UPDATE public.crm_mailboxes m
       SET cursor_json = (
             CASE
               WHEN u.reset_m365_delta THEN
                 COALESCE(m.cursor_json, '{}'::jsonb)
                   - 'deltaLink'
                   - 'inboxDeltaLink'
                   - 'inboxNextLink'
                   - 'sentDeltaLink'
                   - 'sentNextLink'
                   - 'm365NextLink'
               ELSE COALESCE(m.cursor_json, '{}'::jsonb)
             END
           )
             || jsonb_build_object(
                  'syncHealth', 'degraded',
                  'lastSyncError', u.error_msg,
                  'lastSyncAttemptAt', u.attempted_at
                )
             || CASE WHEN u.reconsent_required THEN jsonb_build_object('reconsentRequired', true) ELSE '{}'::jsonb END
             || CASE WHEN u.reset_m365_delta THEN jsonb_build_object('deltaReset', true, 'reconciling', true, 'm365ReconcilePending', true, 'lastDeltaResetAt', u.attempted_at) ELSE '{}'::jsonb END,
           updated_at = now()
       FROM unnest($1::uuid[], $2::text[], $3::text[], $4::boolean[], $5::boolean[]) AS u(id, error_msg, attempted_at, reconsent_required, reset_m365_delta)
       WHERE m.id = u.id`,
      [
        degradedMailboxes.map((d) => d.mailboxId),
        degradedMailboxes.map((d) => d.error.slice(0, 1000)),
        degradedMailboxes.map((d) => d.attemptedAt),
        degradedMailboxes.map((d) => d.reconsentRequired === true),
        degradedMailboxes.map((d) => d.resetM365Delta === true),
      ],
    ).catch(() => null);
  }

  return {
    mailboxesPolled,
    messagesSynced,
    deduplicated,
    inboundClassified,
    errors,
    failedMailboxIds: [...failedMailboxIdSet],
  };
}

/**
 * Fail-closed workspace outbound interlock (Wave V).
 * When CRM_DISABLE_AUTOMATED_OUTBOUND=1|true, automated commercial cadence enrollment
 * and delivery are blocked while inbound capture, drafts, and internal Slack alerts stay active.
 */
export function isAutomatedOutboundInterlocked(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = (env.CRM_DISABLE_AUTOMATED_OUTBOUND ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

export type CadenceOriginActorType = 'human' | 'agent' | 'system';

export function resolveCadenceOriginActorType(
  ctx: ActorContext,
  explicitOrigin?: CadenceOriginActorType,
): CadenceOriginActorType {
  if (explicitOrigin === 'agent') return 'agent';
  const actorId = (ctx.actorId ?? '').trim();
  if (
    ctx.actorKind === 'agent' ||
    Boolean(ctx.agentPrincipal) ||
    ctx.sourceKind === 'agent' ||
    /^(?:agent|mcp):/i.test(actorId)
  ) {
    return 'agent';
  }
  if (explicitOrigin === 'system') return 'system';
  if (ctx.actorKind === 'flow' || ctx.actorKind === 'sync') return 'system';
  return 'human';
}

function renderCadenceStepContent(
  step: CadenceStepSpec,
  person: {
    first_name: string | null;
    last_name: string | null;
    company_name: string | null;
  },
  toEmail: string,
  variantKey: 'A' | 'B',
): { subject: string; body: string } {
  const renderVars = (tpl: string): string => {
    const first = person.first_name?.trim() || 'there';
    const last = person.last_name?.trim() || '';
    const full = `${person.first_name ?? ''} ${person.last_name ?? ''}`.trim() || first;
    const company = person.company_name?.trim() || 'your team';
    return tpl
      .replace(/\{\{\s*first_name\s*\}\}/gi, first)
      .replace(/\{\{\s*last_name\s*\}\}/gi, last)
      .replace(/\{\{\s*full_name\s*\}\}/gi, full)
      .replace(/\{\{\s*company_name\s*\}\}/gi, company)
      .replace(/\{\{\s*email\s*\}\}/gi, toEmail);
  };
  const resolvedStep = resolveSequenceStepVariant(step as unknown as Record<string, unknown>, variantKey);
  return {
    subject: renderVars(resolvedStep.subject),
    body: renderVars(resolvedStep.body_text),
  };
}

/**
 * 3. Durable 1:1 Rep Cadence Lifecycle (Enroll + Step Advance with Stop-on-Reply, Consent,
 *    Commercial Eligibility Revalidation, Outbound Interlock & Cap Guards)
 */
export async function enrollRepCadence(
  deps: CrmWorkerDeps,
  ctx: ActorContext,
  input: {
    cadence_slug: string;
    mailbox_id: string;
    person_id: string;
    deal_id?: string;
    steps: CadenceStepSpec[];
    temporal_workflow_id?: string;
    ab_enabled?: boolean;
    split_pct_b?: number;
    variant_key?: 'A' | 'B';
    origin_actor_type?: CadenceOriginActorType;
  },
): Promise<Record<string, unknown>> {
  if (isAutomatedOutboundInterlocked()) {
    throw new CrmDomainError(
      409,
      'OUTBOUND_INTERLOCK_ACTIVE',
      'Automated commercial outbound is locked by CRM_DISABLE_AUTOMATED_OUTBOUND',
    );
  }
  if (!input.steps.length) {
    throw new CrmDomainError(422, 'EMPTY_CADENCE', 'Cadence requires at least one step');
  }
  return withOrgTx(deps.pool, ctx.orgId, async (client) => {
    const personRes = await client.query<{
      id: string;
      primary_email_norm: string | null;
      emails_json: unknown;
      custom_fields: unknown;
      consent_state: string;
      archived_at: string | null;
      identity_emails: string[] | null;
    }>(
      `SELECT p.id, p.primary_email_norm, p.emails_json, p.custom_fields, p.consent_state, p.archived_at,
              ARRAY(
                SELECT i.email_norm
                FROM public.crm_contact_email_identities i
                WHERE i.person_id = p.id
              ) AS identity_emails
       FROM public.crm_people p
       WHERE p.id = $1
       LIMIT 1`,
      [input.person_id],
    );
    const personRow = personRes.rows[0];
    if (!personRow) {
      if (isLivePostgresPool(deps.pool)) {
        throw new CrmDomainError(404, 'PERSON_NOT_FOUND', `Person '${input.person_id}' not found`);
      }
    } else {
      if (personRow.archived_at) {
        throw new CrmDomainError(404, 'PERSON_NOT_FOUND', `Person '${input.person_id}' not found`);
      }
      if (personRow.consent_state === 'withdrawn') {
        throw new CrmDomainError(
          403,
          'CONSENT_WITHDRAWN',
          'Cannot enroll a contact whose consent is withdrawn.',
        );
      }
      const identities = extractPersonEmailIdentities({
        primary_email_norm: personRow.primary_email_norm,
        emails_json: personRow.emails_json,
        custom_fields: personRow.custom_fields,
        extraEmails: personRow.identity_emails ?? [],
      });
      if (identities.allEmails.length > 0) {
        const suppressedSet = await findSuppressedEmailsTx(client, identities.allEmails);
        if (suppressedSet.size > 0) {
          throw new CrmDomainError(
            403,
            'CONSENT_WITHDRAWN',
            'Cannot enroll a contact with a suppressed email address.',
          );
        }
      }
      if (isLivePostgresPool(deps.pool)) {
        const complianceHold = await checkRecipientComplianceHoldTx(client, ctx.orgId, {
          personId: input.person_id,
          email: personRow.primary_email_norm,
        });
        if (complianceHold.held) {
          const leadHold = complianceHold.holds[0]!;
          throw new CrmDomainError(
            409,
            'COMPLIANCE_REVIEW_HOLD',
            `Cannot enroll contact while an unresolved compliance review hold (${leadHold.intent}) is pending. Resolve proposal ${leadHold.proposalId} before enrolling.`,
            { proposal_id: leadHold.proposalId, intent: leadHold.intent },
          );
        }
      }
    }

    const open = await openSequenceRuns(client, ctx.orgId, [input.person_id], input.cadence_slug, 'enroll');
    if (open.some(row => row.legacy_alias_ambiguous)) {
      throw new CrmDomainError(409, 'CADENCE_LEGACY_ALIAS_AMBIGUOUS',
        'Multiple saved sequences match an open historical enrollment. Ask an administrator to reconcile it before retrying.');
    }
    if (open.length) {
      throw new CrmDomainError(409, 'ALREADY_ENROLLED', 'This person is already in the sequence.');
    }
    let variantKey: 'A' | 'B' = input.variant_key === 'B' ? 'B' : 'A';
    if (!input.variant_key) {
      const abRes = await client.query<{ person_email: string | null; template_ab_enabled: boolean }>(
        `SELECT
           (SELECT primary_email_norm FROM public.crm_people WHERE id = $1 LIMIT 1) AS person_email,
           COALESCE((SELECT ab_enabled FROM public.crm_sequence_templates WHERE slug = $2 LIMIT 1), false) AS template_ab_enabled`,
        [input.person_id, input.cadence_slug],
      );
      const abRow = abRes.rows[0];
      const abEnabled = input.ab_enabled ?? Boolean(abRow?.template_ab_enabled);
      if (abEnabled) {
        variantKey = chooseSequenceVariant({
          org_id: ctx.orgId,
          template_slug: input.cadence_slug,
          contact_key: abRow?.person_email?.trim() || personRow?.primary_email_norm?.trim() || input.person_id,
          ab_enabled: true,
          split_pct_b: input.split_pct_b,
        });
      }
    }
    const originActorType = resolveCadenceOriginActorType(ctx, input.origin_actor_type);
    const persistedSteps =
      originActorType === 'agent'
        ? input.steps.map((s) => ({ ...s, requires_approval: true }))
        : input.steps;
    const firstDelay = persistedSteps[0]?.delay_hours ?? 0;
    const res = await client.query<Record<string, unknown>>(
      `INSERT INTO public.crm_cadence_runs
        (org_id, cadence_slug, mailbox_id, person_id, deal_id, status, current_step, steps_json, next_run_at, temporal_workflow_id, started_by, variant_key, origin_actor_type)
       VALUES ($1, $2, $3, $4, $5, 'active', 0, $6::jsonb, now() + make_interval(hours => $7), $8, $9, $10, $11)
       RETURNING *`,
      [
        ctx.orgId,
        input.cadence_slug,
        input.mailbox_id,
        input.person_id,
        input.deal_id ?? null,
        JSON.stringify(persistedSteps),
        firstDelay,
        input.temporal_workflow_id ?? `wf_cadence_${input.cadence_slug}_${Date.now()}`,
        ctx.actorId,
        variantKey,
        originActorType,
      ],
    );
    return publicCadenceRun(res.rows[0]!);
  });
}

export async function listCadenceRuns(
  deps: CrmWorkerDeps,
  orgId: string,
): Promise<Array<Record<string, unknown>>> {
  const res = await withOrgReadQuery<Record<string, unknown>>(
    deps.pool,
    orgId,
    `SELECT r.*, p.primary_email_norm AS person_email, p.first_name, p.last_name
     FROM public.crm_cadence_runs r
     JOIN public.crm_people p ON p.org_id = r.org_id AND p.id = r.person_id
     ORDER BY r.started_at DESC
     LIMIT 100`,
  );
  return res.rows.map(publicCadenceRun);
}

export async function advanceRepCadenceStep(
  deps: CrmWorkerDeps,
  ctx: ActorContext,
  cadenceRunId: string,
  opts: {
    hasApprovalWarrant?: boolean;
    actionWarrant?: { actionId: string; warrantToken?: string; verified: true };
    expectedStepIndex?: number;
    expectedPersonId?: string;
    expectedRecipientEmail?: string;
    expectedMailboxId?: string;
    overrideSubject?: string;
    overrideBodyText?: string;
    now?: Date;
    env?: Record<string, string | undefined>;
    /** Recheck the worker's due list. Explicit manual advances may run early. */
    scheduled?: boolean;
    /** Stop checks only, even if a concurrent manual advance changed the selected step. */
    approvalCheckOnly?: boolean;
    /** Explicit opt-in ONLY for isolated unit tests without live mailbox adapters. */
    allowSandboxFallback?: boolean;
    /** Optional max acceptable age (ms) since last healthy mailbox sync before deferring sends (defaults to 15 min). */
    maxMailboxSyncStaleMs?: number;
    /** Mailboxes whose sync failed during the current worker tick; blocked fail-closed even if older cursor says healthy. */
    blockedMailboxIds?: ReadonlySet<string>;
  } = {},
): Promise<{
  cadenceRunId: string;
  outcome:
    | 'sent'
    | 'completed'
    | 'stopped_reply'
    | 'stopped_consent'
    | 'stopped_deal_closed'
    | 'paused_outbound_interlock'
    | 'paused_existing_customer'
    | 'paused_support_escalation'
    | 'paused_mailbox_error'
    | 'deferred_daily_cap'
    | 'deferred_mailbox_unhealthy'
    | 'awaiting_approval'
    | 'noop';
  stepExecuted?: number;
  externalMessageId?: string;
  variantKey?: 'A' | 'B';
  reason?: string;
  proposalId?: string;
  governanceUrl?: string;
  stepIndex?: number;
  recipientEmail?: string;
  mailboxEmail?: string;
}> {
  const now = opts.now ?? new Date();

  const commercialHold = async (personId: string) => {
    const flags = (await deps.phase2.getCommercialEligibilityFlags(ctx, [personId]))[personId];
    if (!flags) return 'noop' as const;
    if (flags.is_existing_customer) return 'paused_existing_customer' as const;
    if (flags.has_open_critical_support) return 'paused_support_escalation' as const;
    return null;
  };

  const snapshot = await withOrgTx(deps.pool, ctx.orgId, async (client) => {
    const runRes = await client.query<Record<string, unknown>>(
      `SELECT *, (next_run_at IS NULL OR next_run_at <= now()) AS is_due
       FROM public.crm_cadence_runs WHERE id = $1`,
      [cadenceRunId],
    );
    const run = runRes.rows[0];
    if (!run) throw new CrmDomainError(404, 'CADENCE_NOT_FOUND', `Cadence run '${cadenceRunId}' not found`);

    const personRes = await client.query<{
      id: string;
      first_name: string | null;
      last_name: string | null;
      primary_email_norm: string | null;
      consent_state: string;
      company_name: string | null;
      is_email_suppressed?: boolean;
    }>(
      `SELECT p.id, p.first_name, p.last_name, p.primary_email_norm, p.consent_state,
              c.name AS company_name,
              EXISTS (
                WITH person_emails(email_norm) AS (
                  SELECT p.primary_email_norm
                  UNION
                  SELECT i.email_norm FROM public.crm_contact_email_identities i WHERE i.person_id = p.id
                  UNION
                  SELECT lower(btrim(elem))
                  FROM jsonb_array_elements_text(
                    CASE WHEN jsonb_typeof(p.emails_json) = 'array' THEN p.emails_json ELSE '[]'::jsonb END
                  ) AS elem
                  UNION
                  SELECT lower(btrim(elem))
                  FROM jsonb_array_elements_text(
                    CASE WHEN jsonb_typeof(p.custom_fields->'secondary_emails') = 'array' THEN p.custom_fields->'secondary_emails' ELSE '[]'::jsonb END
                  ) AS elem
                  UNION
                  ${buildLegacyCustomFieldsEmailExtractSql('$2', 'p')}
                )
                SELECT 1
                FROM person_emails pe
                WHERE pe.email_norm IS NOT NULL AND pe.email_norm <> ''
                  AND (
                    EXISTS (
                      SELECT 1 FROM public.crm_email_suppressions s
                      WHERE s.email_norm = pe.email_norm AND s.status = 'suppressed'
                    )
                    OR EXISTS (
                      SELECT 1 FROM public.crm_people wp
                      LEFT JOIN public.crm_email_suppressions rs
                        ON rs.org_id = wp.org_id AND rs.email_norm = pe.email_norm
                      WHERE wp.consent_state = 'withdrawn'
                        AND NOT (rs.status = 'reconsented' AND rs.reconsented_at IS NOT NULL AND rs.reconsented_at >= wp.updated_at)
                        AND (
                          wp.primary_email_norm = pe.email_norm
                          OR (jsonb_typeof(wp.emails_json) = 'array' AND wp.emails_json ? pe.email_norm)
                          OR (jsonb_typeof(wp.custom_fields->'secondary_emails') = 'array' AND (wp.custom_fields->'secondary_emails') ? pe.email_norm)
                          OR ${buildLegacyCustomFieldsEmailMatchSql('pe.email_norm', '$2', 'wp')}
                          OR EXISTS (
                            SELECT 1 FROM public.crm_contact_email_identities wi
                            WHERE wi.person_id = wp.id AND wi.email_norm = pe.email_norm
                          )
                        )
                    )
                  )
              ) AS is_email_suppressed
       FROM public.crm_people p
       LEFT JOIN public.crm_companies c ON c.org_id = p.org_id AND c.id = p.company_id AND c.archived_at IS NULL
       WHERE p.id = $1`,
      [run.person_id, LEGACY_CUSTOM_FIELD_EMAIL_KEYS],
    );
    const person = personRes.rows[0];
    if (!person) throw new CrmDomainError(404, 'PERSON_NOT_FOUND', 'Cadence recipient no longer exists');
    const hold = await commercialHold(person.id);
    if (hold === 'noop') return null;

    // Stop Condition 1: Inbound reply received after cadence started
    const replyRes = await client.query<{ id: string }>(
      `SELECT id FROM public.crm_mailbox_sync_events
       WHERE person_id = $1 AND direction = 'inbound' AND occurred_at >= $2::timestamptz
       LIMIT 1`,
      [run.person_id, run.started_at],
    );

    // Stop Condition 1b: Authoritative compliance-review hold check across ALL unresolved
    // compliance review proposals (opt_out_review, metadata_only_reply_requires_review,
    // unsubscribe_optout_ambiguous) regardless of when this cadence was enrolled or started.
    let complianceHoldReason: string | null = null;
    if (isLivePostgresPool(deps.pool)) {
      const complianceHold = await checkRecipientComplianceHoldTx(client, ctx.orgId, {
        personId: String(run.person_id),
        email: person.primary_email_norm,
      });
      if (complianceHold.held) {
        complianceHoldReason = complianceHold.holds[0]!.intent;
      }
    }

    // Stop Condition 2: Linked deal closed (won or lost)
    let dealClosed = false;
    if (run.deal_id) {
      const dealRes = await client.query<{ status: string }>(
        `SELECT status FROM public.crm_deals WHERE id = $1`,
        [run.deal_id],
      );
      if (dealRes.rows[0] && dealRes.rows[0].status !== 'open') dealClosed = true;
    }

    return {
      run,
      person,
      hasInboundReply: Boolean(replyRes.rows[0]),
      complianceHoldReason,
      dealClosed,
      hold,
    };
  });

  if (!snapshot) return { cadenceRunId, outcome: 'noop' };
  const { run, person, hasInboundReply, complianceHoldReason, dealClosed, hold } = snapshot;
  if (run.status !== 'active' || (opts.scheduled && !run.is_due)) {
    return { cadenceRunId, outcome: 'noop' };
  }

  const stepIdx = Number(run.current_step ?? 0);
  if (opts.expectedStepIndex !== undefined && stepIdx !== opts.expectedStepIndex) {
    return { cadenceRunId, outcome: 'noop', reason: 'step_already_advanced' };
  }
  if (opts.expectedPersonId !== undefined && String(run.person_id) !== opts.expectedPersonId) {
    return { cadenceRunId, outcome: 'noop', reason: 'target_person_changed' };
  }
  if (opts.expectedMailboxId !== undefined && String(run.mailbox_id) !== opts.expectedMailboxId) {
    return { cadenceRunId, outcome: 'noop', reason: 'target_mailbox_changed' };
  }
  const normalizedExpectedRecipient = opts.expectedRecipientEmail?.trim().toLowerCase();
  if (
    normalizedExpectedRecipient !== undefined &&
    (person.primary_email_norm?.trim().toLowerCase() ?? '') !== normalizedExpectedRecipient
  ) {
    return { cadenceRunId, outcome: 'noop', reason: 'target_recipient_changed' };
  }
  const markStopped = async (
    status: 'stopped_reply' | 'stopped_consent' | 'stopped_deal_closed',
    reason: string,
  ) => {
    const result = await withOrgTx(deps.pool, ctx.orgId, async (client) => {
      const upd = await client.query(
        `UPDATE public.crm_cadence_runs SET status = $2, stopped_reason = $3, updated_at = now()
         WHERE id = $1 AND status = 'active' AND current_step = $4`,
        [cadenceRunId, status, reason, stepIdx],
      );
      if (upd.rowCount === 1) {
        const expirePromise = client.query(
          `UPDATE public.crm_agent_proposals
           SET status = 'expired', updated_at = now()
           WHERE org_id = $1
             AND kind = 'cadence_send'
             AND status = 'pending'
             AND (payload_json->>'cadence_run_id') = $2`,
          [ctx.orgId, cadenceRunId],
        );
        if (isLivePostgresPool(deps.pool)) {
          await expirePromise;
        } else {
          await expirePromise.catch(() => null);
        }
      }
      return upd;
    });
    return { cadenceRunId, outcome: result.rowCount ? status : 'noop' as const };
  };

  const pauseReasons = {
    paused_outbound_interlock: 'Commercial outbound interlock active (CRM_DISABLE_AUTOMATED_OUTBOUND)',
    paused_existing_customer: 'Commercial eligibility hold: existing customer account',
    paused_support_escalation: 'Commercial eligibility hold: open critical support escalation',
  };
  const markPausedForEligibility = async (outcome: keyof typeof pauseReasons) => {
    const result = await withOrgWriteQuery(deps.pool, ctx.orgId,
      `UPDATE public.crm_cadence_runs SET status = 'paused', stopped_reason = $2, updated_at = now()
       WHERE id = $1 AND status = 'active' AND current_step = $3`,
      [cadenceRunId, pauseReasons[outcome], stepIdx],
    );
    return { cadenceRunId, outcome: result.rowCount ? outcome : 'noop' as const };
  };

  // Enforce fail-closed outbound interlock + stop & commercial eligibility checks BEFORE sending anything
  if (isAutomatedOutboundInterlocked(opts.env)) {
    return markPausedForEligibility('paused_outbound_interlock');
  }
  if (person.consent_state === 'withdrawn' || person.is_email_suppressed === true) {
    return markStopped('stopped_consent', 'Recipient withdrew consent');
  }
  if (complianceHoldReason) {
    return markStopped('stopped_reply', complianceHoldReason);
  }
  if (hasInboundReply) {
    return markStopped('stopped_reply', 'Inbound reply detected on mailbox timeline');
  }
  if (dealClosed) {
    return markStopped('stopped_deal_closed', 'Associated deal is no longer open');
  }
  if (hold) return markPausedForEligibility(hold);

  const steps = (run.steps_json as CadenceStepSpec[]) ?? [];
  const step = steps[stepIdx];
  const runOriginActorType = String(run.origin_actor_type ?? 'human');
  const stepRequiresApproval = Boolean(step?.requires_approval) || runOriginActorType === 'agent';
  const hasVerifiedWarrant = opts.hasApprovalWarrant === true || opts.actionWarrant?.verified === true;

  if (!step) {
    if (opts.approvalCheckOnly) {
      return { cadenceRunId, outcome: 'noop' };
    }
    const result = await withOrgTx(deps.pool, ctx.orgId, client => client.query(
      `UPDATE public.crm_cadence_runs SET status = 'completed', updated_at = now()
       WHERE id = $1 AND status = 'active' AND current_step = $2`,
      [cadenceRunId, stepIdx],
    ));
    return { cadenceRunId, outcome: result.rowCount ? 'completed' : 'noop' };
  }

  if (opts.approvalCheckOnly && !stepRequiresApproval) {
    return { cadenceRunId, outcome: 'noop' };
  }

  const mailboxId = String(run.mailbox_id);
  const toEmail = person.primary_email_norm;
  if (!toEmail) throw new CrmDomainError(422, 'MISSING_EMAIL', 'Person has no normalized email address');
  const state = await deps.phase2.getRecipientConsentAndDailyCount(ctx, mailboxId, toEmail);
  if (state.recipientConsentState === 'withdrawn') {
    return markStopped('stopped_consent', 'Recipient withdrew consent');
  }
  if (opts.blockedMailboxIds?.has(mailboxId)) {
    return {
      cadenceRunId,
      outcome: 'deferred_mailbox_unhealthy',
      reason: 'mailbox_sync_sweep_failed',
    };
  }
  const maxStaleMs = resolveMailboxMaxSyncAgeMs({
    explicitMs: opts.maxMailboxSyncStaleMs,
    depsMs: deps.maxMailboxSyncStaleMs,
    env: opts.env ?? process.env,
  });
  const requireFreshSync = opts.scheduled === true && maxStaleMs !== undefined;
  const mailboxSyncHealth = assessMailboxSyncHealth(state.mailbox.cursor_json, {
    now,
    maxStaleMs,
    requireFreshSync,
  });
  if (!mailboxSyncHealth.healthy) {
    return {
      cadenceRunId,
      outcome: 'deferred_mailbox_unhealthy',
      reason: mailboxSyncHealth.reason ?? 'mailbox_sync_unhealthy',
    };
  }

  const variantKey: 'A' | 'B' = run.variant_key === 'B' ? 'B' : 'A';
  const renderedDefault = renderCadenceStepContent(step, person, toEmail, variantKey);
  const renderedSubject = opts.overrideSubject?.trim() ? opts.overrideSubject.trim() : renderedDefault.subject;
  const renderedBody = opts.overrideBodyText?.trim() ? opts.overrideBodyText.trim() : renderedDefault.body;

  if (stepRequiresApproval && !hasVerifiedWarrant) {
    if (String(state.mailbox.status ?? 'active') !== 'active') {
      return {
        cadenceRunId,
        outcome: 'deferred_mailbox_unhealthy',
        reason: `mailbox_status_${String(state.mailbox.status)}`,
      };
    }

    const mailboxEmail = String(state.mailbox.email_address ?? '');
    const cadenceSlug = String(run.cadence_slug ?? 'cadence');
    const headline = `Approve cadence step ${stepIdx + 1} email to ${toEmail}`.slice(0, 200);
    const rationale =
      runOriginActorType === 'agent'
        ? `Agent-originated cadence '${cadenceSlug}' step ${stepIdx + 1} of ${steps.length} requires human approval before sending from ${mailboxEmail || mailboxId} to ${toEmail}.`
        : `Approval-gated cadence '${cadenceSlug}' step ${stepIdx + 1} of ${steps.length} requires human approval before sending from ${mailboxEmail || mailboxId} to ${toEmail}.`;
    const proposalPayload = {
      cadence_run_id: cadenceRunId,
      cadence_slug: cadenceSlug,
      step_index: stepIdx,
      step_number: stepIdx + 1,
      total_steps: steps.length,
      mailbox_id: mailboxId,
      mailbox_email: mailboxEmail,
      mailbox_provider: String(state.mailbox.provider ?? ''),
      recipient_email: toEmail,
      subject: renderedSubject,
      body_text: renderedBody,
      variant_key: variantKey,
      origin_actor_type: runOriginActorType,
      started_by: String(run.started_by ?? ctx.actorId),
    };

    let proposalId: string | undefined;
    let proposalCreated = false;
    const persistProposal = async () =>
      withOrgTx(deps.pool, ctx.orgId, async (client) => {
        const ins = await client.query<{ id: string }>(
          `INSERT INTO public.crm_agent_proposals (
             org_id, kind, intent, confidence_bps, risk, status,
             object_slug, record_id, deal_id, person_id,
             headline, rationale, draft_reply_subject, draft_reply_text,
             payload_json, created_by
           ) VALUES (
             $1, 'cadence_send', 'cadence_step_send', 9500, 'high', 'pending',
             'person', $2, $3, $4,
             $5, $6, $7, $8,
             $9::jsonb, $10
           )
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [
            ctx.orgId,
            person.id,
            run.deal_id ?? null,
            person.id,
            headline,
            rationale,
            renderedSubject,
            renderedBody,
            JSON.stringify(proposalPayload),
            String(run.started_by ?? ctx.actorId),
          ],
        );
        if (ins.rows[0]?.id) {
          return { id: String(ins.rows[0].id), created: true };
        }
        const existing = await client.query<{ id: string }>(
          `SELECT id
           FROM public.crm_agent_proposals
           WHERE org_id = $1
             AND kind = 'cadence_send'
             AND status = 'pending'
             AND (payload_json->>'cadence_run_id') = $2
             AND ((payload_json->>'step_index')::integer) = $3
           LIMIT 1`,
          [ctx.orgId, cadenceRunId, stepIdx],
        );
        return existing.rows[0]?.id ? { id: String(existing.rows[0].id), created: false } : null;
      });

    const persisted = isLivePostgresPool(deps.pool)
      ? await persistProposal()
      : await persistProposal().catch(() => null);
    if (persisted?.id) {
      proposalId = persisted.id;
      proposalCreated = persisted.created;
    }

    if (proposalCreated && proposalId) {
      await deps.onEvent
        ?.(ctx.orgId, 'crm_agent_proposal_created', {
          proposal_id: proposalId,
          kind: 'cadence_send',
          risk: 'high',
          object_slug: 'person',
          record_id: person.id,
          cadence_run_id: cadenceRunId,
          step_index: stepIdx,
          headline,
          created_by: String(run.started_by ?? ctx.actorId),
        })
        .catch(() => null);
    }

    return {
      cadenceRunId,
      outcome: 'awaiting_approval',
      ...(proposalId
        ? {
            proposalId,
            governanceUrl: `/governance?proposal=${encodeURIComponent(proposalId)}`,
          }
        : {}),
      stepIndex: stepIdx,
      recipientEmail: toEmail,
      mailboxEmail,
      variantKey,
    };
  }

  try {
    enforceRepSendPolicy({
      dailySentCount: state.dailySentCount,
      dailySendCap: Number(state.mailbox.daily_send_cap ?? 100),
      recipientConsentState: state.recipientConsentState,
      mailboxStatus: String(state.mailbox.status ?? 'active'),
    });
  } catch (err) {
    if (err instanceof MailPolicyError && err.code === 'DAILY_SEND_CAP_REACHED') {
      // Defer cleanly by 12 hours instead of failing hard
      const result = await withOrgTx(deps.pool, ctx.orgId, client => client.query(
        `UPDATE public.crm_cadence_runs SET next_run_at = $2::timestamptz + interval '12 hours', updated_at = now()
         WHERE id = $1 AND status = 'active' AND current_step = $3`,
        [cadenceRunId, now.toISOString(), stepIdx],
      ));
      return { cadenceRunId, outcome: result.rowCount ? 'deferred_daily_cap' : 'noop' };
    }
    throw err;
  }

  const pauseMailboxError = async (reason: string) => {
    const result = await withOrgTx(deps.pool, ctx.orgId, async (client) => {
      const upd = await client.query(
        `UPDATE public.crm_cadence_runs SET status = 'paused', stopped_reason = $2, updated_at = now()
         WHERE id = $1 AND status = 'active' AND current_step = $3`,
        [cadenceRunId, reason, stepIdx],
      );
      if (upd.rowCount === 1) {
        await client
          .query(
            `INSERT INTO public.crm_audit_events
               (org_id, actor_kind, actor_id, source_kind, object_slug, record_id, action, field_changes_json)
             VALUES ($1, $2, $3, $4, 'cadence_run', $5, 'cadence_run.paused_mailbox_error', $6::jsonb)`,
            [
              ctx.orgId,
              ctx.actorKind,
              ctx.actorId,
              ctx.sourceKind,
              cadenceRunId,
              JSON.stringify({ mailbox_id: mailboxId, provider: state.mailbox.provider, step_index: stepIdx, reason }),
            ],
          )
          .catch(() => null);
      }
      return upd;
    });
    return {
      cadenceRunId,
      outcome: result.rowCount ? ('paused_mailbox_error' as const) : ('noop' as const),
      ...(result.rowCount ? { reason } : {}),
    };
  };

  const provider = String(state.mailbox.provider) as RepMailboxProvider;
  const allowSandboxFallback = opts.allowSandboxFallback === true || deps.allowSandboxFallback === true;

  if (provider === 'bcc') {
    return pauseMailboxError('Mailbox error: Cloudflare BCC mailbox is capture-only and cannot send outbound cadences');
  }

  let accessToken: string | undefined;
  let sealedSend: ((message: Parameters<RepMailboxAdapter['send']>[0]) => ReturnType<RepMailboxAdapter['send']>) | undefined;
  let adapter: RepMailboxAdapter | undefined;

  if (!deps.shadow?.enabled) {
    if (deps.adapters?.[provider] && state.mailbox.connect_binding_ref && deps.resolveConnectToken) {
      try {
        accessToken = await deps.resolveConnectToken(
          String(state.mailbox.connect_binding_ref),
          ctx.orgId,
          { requiredOperation: 'send' },
        );
      } catch (err) {
        if (
          (err instanceof CrmDomainError || err instanceof MailPolicyError) &&
          err.code === 'MAILBOX_INSUFFICIENT_SCOPE'
        ) {
          return pauseMailboxError(`Mailbox error: ${err.message}`);
        }
        throw err;
      }
    }

    if (provider === 'imap_smtp') {
      if (deps.adapters?.imap_smtp) {
        adapter = deps.adapters.imap_smtp;
      } else if (state.mailbox.connect_binding_ref && deps.vaultMasterKey) {
        try {
          sealedSend = await prepareSealedImapSmtpSend(
            { vault: new CrmOAuthVaultRepository(deps.pool), vaultMasterKey: deps.vaultMasterKey },
            { orgId: ctx.orgId, bindingRef: String(state.mailbox.connect_binding_ref) },
          );
        } catch (err) {
          if (err instanceof MailPolicyError) {
            return pauseMailboxError(`Mailbox error: ${err.message}`);
          }
          throw err;
        }
      }
    } else if (accessToken && deps.adapters?.[provider]) {
      adapter = deps.adapters[provider];
    }

    if (!sealedSend && !adapter && !allowSandboxFallback) {
      const missingDetail =
        provider === 'imap_smtp'
          ? 'missing sealed IMAP/SMTP credentials or CRM_VAULT_MASTER_KEY'
          : `missing OAuth access token or ${provider} adapter`;
      return pauseMailboxError(`Mailbox error: cannot send outbound cadence (${missingDetail})`);
    }
  }

  const transport = deps.shadow?.enabled ? 'shadow' : sealedSend || adapter ? 'adapter' : 'sandbox';
  const idempotencyKey = `cadence_${run.id}_step_${stepIdx}`;
  const dailySendCap = Number(state.mailbox.daily_send_cap ?? 100);

  class DailyCapExceededRollback extends Error {
    constructor() {
      super('DAILY_SEND_CAP_REACHED');
    }
  }

  // Commit the unique claim (and atomic daily send cap slot for live adapter sends)
  // before transport. A timeout or crash never releases it; cap exhaustion rolls back
  // the dispatch claim cleanly so the step defers without wedging.
  let decision:
    | 'claimed'
    | 'noop'
    | 'stopped_consent'
    | 'stopped_reply'
    | 'deferred_mailbox_unhealthy'
    | 'deferred_daily_cap'
    | 'paused_outbound_interlock'
    | 'paused_existing_customer'
    | 'paused_support_escalation';
  let claimStopReason: string | null = null;
  const requiredStepIdx = opts.expectedStepIndex ?? stepIdx;
  const requiredPersonId = opts.expectedPersonId ?? String(run.person_id);
  const requiredMailboxId = opts.expectedMailboxId ?? mailboxId;
  const requiredRecipientEmail = (opts.expectedRecipientEmail ?? toEmail).trim().toLowerCase();

  try {
    decision = await withOrgTx(deps.pool, ctx.orgId, async client => {
      const { rows: [current] } = await client.query<{
        status: string;
        current_step: number;
        person_id?: string;
        mailbox_id?: string;
        primary_email_norm?: string | null;
        consent_state: string;
        has_inbound_reply: boolean;
        is_email_suppressed?: boolean;
        mailbox_cursor_json?: Record<string, unknown> | null;
      }>(
        `SELECT r.status, r.current_step, r.person_id, r.mailbox_id,
                p.primary_email_norm, p.consent_state,
                mb.cursor_json AS mailbox_cursor_json,
                EXISTS (SELECT 1 FROM public.crm_mailbox_sync_events m
                        WHERE m.person_id = r.person_id AND m.direction = 'inbound'
                          AND m.occurred_at >= r.started_at) AS has_inbound_reply,
                EXISTS (
                  WITH person_emails(email_norm) AS (
                    SELECT $4::text
                    UNION
                    SELECT i.email_norm FROM public.crm_contact_email_identities i WHERE i.person_id = r.person_id
                    UNION
                    SELECT lower(btrim(elem))
                    FROM jsonb_array_elements_text(
                      CASE WHEN jsonb_typeof(p.emails_json) = 'array' THEN p.emails_json ELSE '[]'::jsonb END
                    ) AS elem
                    UNION
                    SELECT lower(btrim(elem))
                    FROM jsonb_array_elements_text(
                      CASE WHEN jsonb_typeof(p.custom_fields->'secondary_emails') = 'array' THEN p.custom_fields->'secondary_emails' ELSE '[]'::jsonb END
                    ) AS elem
                    UNION
                    ${buildLegacyCustomFieldsEmailExtractSql('$7', 'p')}
                  )
                  SELECT 1
                  FROM person_emails pe
                  WHERE pe.email_norm IS NOT NULL AND pe.email_norm <> ''
                    AND (
                      EXISTS (
                        SELECT 1 FROM public.crm_email_suppressions s
                        WHERE s.email_norm = pe.email_norm AND s.status = 'suppressed'
                      )
                      OR EXISTS (
                        SELECT 1 FROM public.crm_people wp
                        LEFT JOIN public.crm_email_suppressions rs
                          ON rs.org_id = wp.org_id AND rs.email_norm = pe.email_norm
                        WHERE wp.consent_state = 'withdrawn'
                          AND NOT (rs.status = 'reconsented' AND rs.reconsented_at IS NOT NULL AND rs.reconsented_at >= wp.updated_at)
                          AND (
                            wp.primary_email_norm = pe.email_norm
                            OR (jsonb_typeof(wp.emails_json) = 'array' AND wp.emails_json ? pe.email_norm)
                            OR (jsonb_typeof(wp.custom_fields->'secondary_emails') = 'array' AND (wp.custom_fields->'secondary_emails') ? pe.email_norm)
                            OR ${buildLegacyCustomFieldsEmailMatchSql('pe.email_norm', '$7', 'wp')}
                            OR EXISTS (
                              SELECT 1 FROM public.crm_contact_email_identities wi
                              WHERE wi.person_id = wp.id AND wi.email_norm = pe.email_norm
                            )
                          )
                      )
                    )
                ) AS is_email_suppressed
         FROM public.crm_cadence_runs r
         JOIN public.crm_people p ON p.org_id = r.org_id AND p.id = r.person_id
         JOIN public.crm_mailboxes mb ON mb.org_id = r.org_id AND mb.id = r.mailbox_id
         WHERE r.id = $1 AND r.person_id = $2 AND r.mailbox_id = $3
           AND lower(btrim(p.primary_email_norm)) = $4 AND p.archived_at IS NULL
           AND r.current_step = $6
           AND (NOT $5::boolean OR r.next_run_at IS NULL OR r.next_run_at <= now())
         FOR UPDATE OF r SKIP LOCKED`,
        [cadenceRunId, requiredPersonId, requiredMailboxId, requiredRecipientEmail, opts.scheduled === true, requiredStepIdx, LEGACY_CUSTOM_FIELD_EMAIL_KEYS],
      );
      if (
        !current ||
        current.status !== 'active' ||
        Number(current.current_step) !== requiredStepIdx ||
        (current.person_id !== undefined && String(current.person_id) !== requiredPersonId) ||
        (current.mailbox_id !== undefined && String(current.mailbox_id) !== requiredMailboxId) ||
        (current.primary_email_norm !== undefined &&
          String(current.primary_email_norm ?? '').trim().toLowerCase() !== requiredRecipientEmail)
      ) {
        return 'noop';
      }
      if (current.consent_state === 'withdrawn' || current.is_email_suppressed === true) return 'stopped_consent';
      if (isLivePostgresPool(deps.pool)) {
        const latestComplianceHold = await checkRecipientComplianceHoldTx(client, ctx.orgId, {
          personId: requiredPersonId,
          email: requiredRecipientEmail,
        });
        if (latestComplianceHold.held) {
          claimStopReason = latestComplianceHold.holds[0]!.intent;
          return 'stopped_reply';
        }
      }
      if (current.has_inbound_reply) return 'stopped_reply';
      if (!assessMailboxSyncHealth(current.mailbox_cursor_json, { now, maxStaleMs, requireFreshSync }).healthy) {
        return 'deferred_mailbox_unhealthy';
      }
      const latestHold = await commercialHold(person.id);
      if (latestHold === 'noop') return 'noop';
      if (latestHold) return (await markPausedForEligibility(latestHold)).outcome;
      const claim = await client.query<{ reclaimed?: boolean }>(
        `INSERT INTO public.crm_cadence_dispatch_claims (org_id, run_id, step_index, transport)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, run_id, step_index) DO UPDATE
           SET receipt_id = NULL, acknowledged_at = NULL
           WHERE starts_with(public.crm_cadence_dispatch_claims.receipt_id, $5)
         RETURNING (xmax <> 0) AS reclaimed`,
        [ctx.orgId, cadenceRunId, stepIdx, transport, CADENCE_DISPATCH_RELEASED_PREFIX],
      );
      if (claim.rowCount !== 1) return 'noop';
      if (transport === 'adapter' && isLivePostgresPool(deps.pool)) {
        const reserved = await reserveMailboxDailySendSlotOnClient(client, {
          mailboxId,
          dailyCap: dailySendCap,
          now,
        });
        if (!reserved.allowed) {
          throw new DailyCapExceededRollback();
        }
      }
      if (claim.rows[0]?.reclaimed === true) {
        const auditSourceKind =
          ctx.sourceKind === 'ui' ||
          ctx.sourceKind === 'api' ||
          ctx.sourceKind === 'agent' ||
          ctx.sourceKind === 'flow' ||
          ctx.sourceKind === 'sync' ||
          ctx.sourceKind === 'bulk' ||
          ctx.sourceKind === 'cli'
            ? ctx.sourceKind
            : 'flow';
        const auditActorKind =
          ctx.actorKind === 'person' ||
          ctx.actorKind === 'agent' ||
          ctx.actorKind === 'flow' ||
          ctx.actorKind === 'sync'
            ? ctx.actorKind
            : 'flow';
        await client.query(
          `INSERT INTO public.crm_audit_events
             (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json, occurred_at)
           VALUES ($1, 'cadence_run', $2::uuid, 'cadence_dispatch.reclaimed_for_retry', $3, $4, $5, $6::jsonb, clock_timestamp())`,
          [
            ctx.orgId,
            cadenceRunId,
            auditSourceKind,
            auditActorKind,
            ctx.actorId || 'crm-durable-worker',
            JSON.stringify({ run_id: cadenceRunId, step_index: stepIdx, transport }),
          ],
        );
      }
      return 'claimed';
    });
  } catch (err) {
    if (err instanceof DailyCapExceededRollback) {
      const result = await withOrgTx(deps.pool, ctx.orgId, client => client.query(
        `UPDATE public.crm_cadence_runs SET next_run_at = $2::timestamptz + interval '12 hours', updated_at = now()
         WHERE id = $1 AND status = 'active' AND current_step = $3`,
        [cadenceRunId, now.toISOString(), stepIdx],
      ));
      return { cadenceRunId, outcome: result.rowCount ? 'deferred_daily_cap' : 'noop' };
    }
    throw err;
  }
  if (decision === 'stopped_consent') return markStopped(decision, 'Recipient withdrew consent');
  if (decision === 'stopped_reply') {
    return markStopped(decision, claimStopReason ?? 'Inbound reply detected on mailbox timeline');
  }
  if (decision === 'deferred_mailbox_unhealthy') {
    return { cadenceRunId, outcome: 'deferred_mailbox_unhealthy', reason: 'mailbox_sync_unhealthy' };
  }
  if (decision !== 'claimed') return { cadenceRunId, outcome: decision };

  const trackingSecret = (deps.trackingSecret ?? opts.env?.CRM_TRACKING_SECRET ?? '').trim();
  const publicBaseUrl = (deps.publicBaseUrl ?? opts.env?.CRM_PUBLIC_BASE_URL ?? '').trim().replace(/\/+$/, '');
  const trackOpens = Boolean(state.mailbox.tracking_opens_enabled);
  const trackClicks = Boolean(state.mailbox.tracking_clicks_enabled);
  const templateSlug = typeof run.cadence_slug === 'string' && run.cadence_slug.trim() ? run.cadence_slug.trim() : null;

  let outboundText = renderedBody;
  let outboundHtml: string | undefined;
  let outboundHeaders: Record<string, string> | undefined;

  if (trackingSecret && publicBaseUrl) {
    const unsubToken = buildUnsubscribeToken(
      {
        org_id: ctx.orgId,
        person_id: person.id,
        email: toEmail,
        cadence_run_id: cadenceRunId,
        template_slug: templateSlug,
        variant_key: variantKey,
        message_ref: idempotencyKey,
      },
      trackingSecret,
    );
    const unsubUrl = `${publicBaseUrl}/v1/public/unsubscribe/${encodeURIComponent(unsubToken)}`;
    outboundHeaders = {
      'List-Unsubscribe': `<${unsubUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    };
    outboundText = `${renderedBody}\n\n---\nUnsubscribe: ${unsubUrl}`;

    if (trackOpens || trackClicks) {
      const baseHtml = renderCadenceHtmlBody(renderedBody, unsubUrl);
      const tracked = injectEmailTracking({
        html: baseHtml,
        apiPublicBaseUrl: publicBaseUrl,
        secret: trackingSecret,
        org_id: ctx.orgId,
        message_ref: idempotencyKey,
        cadence_run_id: cadenceRunId,
        template_slug: templateSlug,
        variant_key: variantKey,
        object_slug: run.deal_id ? 'deal' : 'person',
        record_id: run.deal_id ? String(run.deal_id) : person.id,
        recipient_email: toEmail,
        trackOpens,
        trackClicks,
      });
      outboundHtml = tracked.html;
    }
  }

  let externalMessageId: string;
  let sentThreadId: string | null = null;
  let sentRfcMessageId: string | null = null;
  if (deps.shadow?.enabled) {
    const sunk = await dispatchCrmShadowWebhook(
      deps.shadow,
      'cadence_send',
      {
        cadenceRunId,
        stepIndex: stepIdx,
        variantKey,
        mailboxId,
        provider,
        fromEmail: String(state.mailbox.email_address),
        toEmail,
        subject: renderedSubject,
        text: outboundText,
        ...(outboundHtml ? { html: outboundHtml } : {}),
        ...(outboundHeaders ? { headers: outboundHeaders } : {}),
        idempotencyKey,
      },
      {
        idempotencyKey,
        fetch: deps.shadowFetch,
      },
    );
    if (!sunk.ok) {
      throw new Error(sunk.error ?? 'CRM shadow cadence send failed');
    }
    externalMessageId = sunk.receiptId;
  } else if (sealedSend || adapter) {
    const message = {
      fromEmail: String(state.mailbox.email_address),
      toEmail,
      subject: renderedSubject,
      text: outboundText,
      ...(outboundHtml ? { html: outboundHtml } : {}),
      ...(outboundHeaders ? { headers: outboundHeaders } : {}),
      idempotencyKey,
    };
    const sent = sealedSend ? await sealedSend(message) : await adapter!.send(message, { accessToken });
    externalMessageId = sent.externalMessageId;
    sentThreadId = sent.threadId ?? null;
    sentRfcMessageId = sent.rfcMessageId ?? null;
  } else {
    externalMessageId = `cadence_sbx_${idempotencyKey}`;
  }

  // Save the acknowledgement independently of history ingestion and advancement.
  if (typeof externalMessageId !== 'string' || !externalMessageId.trim() || isReleasedDispatchReceipt(externalMessageId)) {
    throw new Error('Missing cadence dispatch receipt');
  }
  await withOrgTx(deps.pool, ctx.orgId, async client => {
    const receipt = await client.query(
      `UPDATE public.crm_cadence_dispatch_claims SET receipt_id = $3, acknowledged_at = clock_timestamp()
       WHERE run_id = $1 AND step_index = $2 AND receipt_id IS NULL`,
      [cadenceRunId, stepIdx, externalMessageId],
    );
    if (receipt.rowCount !== 1) throw new Error('Cadence dispatch receipt could not be recorded');
  });

  if (trackingSecret && publicBaseUrl && (trackOpens || trackClicks || deps.trackingSecret)) {
    await new CrmV24Repository(deps.pool)
      .recordEmailTrackingEvent(ctx, {
        message_ref: idempotencyKey,
        cadence_run_id: cadenceRunId,
        template_slug: templateSlug,
        variant_key: variantKey,
        object_slug: run.deal_id ? 'deal' : 'person',
        record_id: run.deal_id ? String(run.deal_id) : person.id,
        recipient_email: toEmail,
        event_type: 'sent',
      })
      .catch(() => null);
  }

  const tier = String(state.mailbox.privacy_tier ?? 'metadata_only') as MailboxPrivacyTier;
  const redacted = applyPrivacyTier(
    {
      externalMessageId,
      threadId: sentThreadId,
      rfcMessageId: sentRfcMessageId,
      direction: 'outbound',
      fromEmail: String(state.mailbox.email_address),
      toEmails: [toEmail],
      subject: renderedSubject,
      bodyText: outboundText,
      occurredAt: now.toISOString(),
    },
    tier,
  );
  await deps.phase2.ingestMailboxMessages(ctx, mailboxId, [redacted]);

  const nextIdx = stepIdx + 1;
  const isDone = nextIdx >= steps.length;
  const nextDelayHours = steps[nextIdx]?.delay_hours ?? 0;

  const progress = await withOrgTx(deps.pool, ctx.orgId, client => client.query(
    `UPDATE public.crm_cadence_runs
     SET current_step = $2,
         scheduler_polled_at = NULL,
         status = $3,
         next_run_at = $4::timestamptz + make_interval(hours => $5),
         updated_at = now()
     WHERE id = $1 AND status = 'active' AND current_step = $6`,
    [cadenceRunId, nextIdx, isDone ? 'completed' : 'active', now.toISOString(), nextDelayHours, stepIdx],
  ));

  return {
    cadenceRunId,
    outcome: isDone && progress.rowCount === 1 ? 'completed' : 'sent',
    stepExecuted: stepIdx,
    externalMessageId,
    variantKey,
  };
}

export interface ChunkedCsvIngestErrorEntry {
  rowIndex: number;
  sourceRowNumber: number;
  uniqueValue: string;
  code: string;
  message: string;
}

/**
 * 4. Chunked Durable CSV Bulk Ingest Workflow with Atomic Per-Chunk Receipts & Honest Reconciliation:
 * Processes large CSV imports in bounded transactional chunks (default 250 rows/chunk),
 * commits each chunk atomically with `crm_import_manifest_chunks` + `crm_import_manifest_rows`
 * + manifest progress so interrupted or concurrent imports never duplicate or leave phantom writes,
 * and never reports `status = 'completed'` or `balanced = true` while `unconfirmed > 0`.
 */
export async function runChunkedCsvIngest(
  deps: CrmWorkerDeps,
  ctx: ActorContext,
  input: {
    objectSlug: string;
    uniqueField: string;
    csvText: string;
    chunkSize?: number;
    chunkIndex?: number;
    manifestId?: string;
    fileSha256?: string;
    resume?: boolean;
    mapping?: Record<string, string>;
    restIdempotencyKey?: string | null;
    onChunkAfterRowRecordingTx?: (chunkIndex: number) => ((client: PoolClient) => Promise<void>) | undefined;
  },
): Promise<{
  manifestId: string | null;
  status: 'completed' | 'partial' | 'failed';
  fileSha256: string;
  resumed: boolean;
  resumedChunks: number;
  totalRows: number;
  totalChunks: number;
  chunksProcessed: number;
  processedRows: number;
  failedRows: number;
  reconciliation: ImportReconciliationSummary;
  errors: ChunkedCsvIngestErrorEntry[];
  errorCsv: string;
  jobIds: string[];
  warnings: string[];
}> {
  const actualSha = sha256Hex(input.csvText);
  if (input.fileSha256 !== undefined && input.fileSha256.trim().toLowerCase() !== actualSha) {
    throw new CrmDomainError(
      409,
      'IMPORT_MANIFEST_MISMATCH',
      'Supplied file_sha256 does not match the SHA-256 digest of csv_text',
      {
        expected_file_sha256: input.fileSha256.trim().toLowerCase(),
        actual_file_sha256: actualSha,
      },
    );
  }
  const parsed = parseCsvRecords(input.csvText, input.objectSlug, input.mapping);
  if (parsed.fatalError) {
    throw parsed.fatalError;
  }
  const fileSha256 = actualSha;
  const chunkSize = Math.max(1, Math.min(input.chunkSize ?? 250, 1000));
  const csvEscape = (v: string) =>
    /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;

  const parseRejectedRows: ImportManifestRowInput[] = [];
  const parseErrorsByRow = new Map<number, Array<{ code: string; message: string }>>();
  for (const err of parsed.errors) {
    if (err.code === 'INCONSISTENT_ROW_WIDTH') {
      parseRejectedRows.push({
        sourceRowNumber: err.sourceRowNumber ?? err.rowIndex + 1,
        chunkIndex: null,
        disposition: 'rejected',
        uniqueValue: '',
        errorCode: 'INCONSISTENT_ROW_WIDTH',
        errorMessage: err.message,
      });
      continue;
    }
    const list = parseErrorsByRow.get(err.rowIndex) ?? [];
    list.push({ code: err.code ?? 'INVALID_CSV_VALUE', message: err.message });
    parseErrorsByRow.set(err.rowIndex, list);
  }

  const validIndexedRows: Array<{ sourceRowNumber: number; row: Record<string, unknown> }> = [];
  for (let i = 0; i < parsed.rows.length; i++) {
    const row = parsed.rows[i]!;
    const sourceRowNumber = parsed.rowSourceNumbers[i] ?? i + 1;
    const rowParseErrors = parseErrorsByRow.get(i);
    if (rowParseErrors && rowParseErrors.length > 0) {
      const keyVal = String(row[input.uniqueField] ?? '');
      parseRejectedRows.push({
        sourceRowNumber,
        chunkIndex: null,
        disposition: 'rejected',
        uniqueValue: keyVal,
        errorCode: rowParseErrors[0]!.code,
        errorMessage: rowParseErrors.map((e) => e.message).join('; '),
      });
      continue;
    }
    validIndexedRows.push({ sourceRowNumber, row });
  }

  const totalSourceRows = validIndexedRows.length + parseRejectedRows.length;
  const totalChunks = Math.ceil(validIndexedRows.length / chunkSize);

  const canUseManifest =
    typeof deps.repo.getOrCreateImportManifest === 'function' &&
    typeof deps.repo.recordImportManifestRows === 'function' &&
    typeof deps.repo.updateImportManifestProgress === 'function' &&
    typeof deps.repo.getImportManifest === 'function' &&
    isLivePostgresPool(deps.pool);

  let manifestId: string | null = null;
  let resumed = false;
  const committedChunks = new Set<number>();

  const parseCommittedIndices = (raw: unknown): number[] => {
    if (!Array.isArray(raw)) return [];
    const out: number[] = [];
    for (const idx of raw) {
      const n =
        typeof idx === 'number'
          ? idx
          : typeof idx === 'string' && /^\d+$/.test(idx.trim())
            ? Number(idx.trim())
            : NaN;
      if (Number.isInteger(n) && n >= 0) out.push(n);
    }
    return out;
  };
  const collectCommittedFromSnapshot = (
    snapshot: { manifest?: { committed_chunks_json?: unknown }; chunks?: Array<{ status: string; chunk_index: number }> } | null,
  ): number[] => {
    if (!snapshot) return [...committedChunks].sort((a, b) => a - b);
    const merged = new Set<number>(parseCommittedIndices(snapshot.manifest?.committed_chunks_json));
    if (Array.isArray(snapshot.chunks)) {
      for (const ch of snapshot.chunks) {
        if (ch.status === 'committed' && Number.isInteger(Number(ch.chunk_index)) && Number(ch.chunk_index) >= 0) {
          merged.add(Number(ch.chunk_index));
        }
      }
    }
    return [...merged].sort((a, b) => a - b);
  };

  if (canUseManifest) {
    const created = await deps.repo.getOrCreateImportManifest(ctx, {
      manifestId: input.manifestId,
      objectSlug: input.objectSlug,
      uniqueField: input.uniqueField,
      fileSha256,
      mapping: input.mapping,
      chunkSize,
      totalSourceRows,
      totalChunks,
      resume: Boolean(input.resume || input.manifestId),
      restIdempotencyKey: input.restIdempotencyKey ?? null,
    });
    manifestId = created.manifest.id;
    resumed = created.resumed;
    for (const idx of parseCommittedIndices(created.manifest.committed_chunks_json)) {
      committedChunks.add(idx);
    }
    if (parseRejectedRows.length > 0) {
      await deps.repo.recordImportManifestRows(ctx, manifestId, parseRejectedRows);
    }
  }

  let chunksProcessed = 0;
  let resumedChunks = 0;
  const jobIds: string[] = [];
  const inMemoryRows = new Map<number, ImportManifestRowInput>();
  for (const r of parseRejectedRows) {
    inMemoryRows.set(r.sourceRowNumber, r);
  }

  for (let offset = 0; offset < validIndexedRows.length; offset += chunkSize) {
    const chunkIndex = Math.floor(offset / chunkSize);
    if (input.chunkIndex !== undefined && chunkIndex !== input.chunkIndex) {
      continue;
    }
    if (committedChunks.has(chunkIndex)) {
      resumedChunks += 1;
      continue;
    }

    const indexedSlice = validIndexedRows.slice(offset, offset + chunkSize);
    const slice = indexedSlice.map((entry) => entry.row);
    const canExecuteAtomically =
      canUseManifest &&
      Boolean(manifestId) &&
      typeof deps.repo.executeImportManifestChunk === 'function';

    try {
      if (canExecuteAtomically && manifestId) {
        const chunkOut = await deps.repo.executeImportManifestChunk(ctx, {
          manifestId,
          chunkIndex,
          rowStart: offset,
          totalSourceRows,
          totalChunks,
          objectSlug: input.objectSlug,
          uniqueField: input.uniqueField,
          indexedRows: indexedSlice,
          onAfterRowRecordingTx: input.onChunkAfterRowRecordingTx?.(chunkIndex),
        });
        for (const idx of chunkOut.committedChunks) {
          committedChunks.add(idx);
        }
        if (chunkOut.alreadyCommitted) {
          resumedChunks += 1;
        } else {
          chunksProcessed += 1;
          if (chunkOut.jobId) jobIds.push(chunkOut.jobId);
          for (const rowRec of chunkOut.rows) {
            inMemoryRows.set(rowRec.sourceRowNumber, rowRec);
          }
        }
      } else {
        const job = await deps.repo.createBulkIngestJob(ctx, input.objectSlug, input.uniqueField, slice);
        chunksProcessed += 1;
        jobIds.push(String(job.id));

        const chunkRows: ImportManifestRowInput[] = [];
        const rawDispositions = Array.isArray((job as { rowDispositions?: unknown }).rowDispositions)
          ? ((job as { rowDispositions: BulkIngestRowDisposition[] }).rowDispositions)
          : null;

        if (rawDispositions && rawDispositions.length > 0) {
          for (const disp of rawDispositions) {
            const entry = indexedSlice[disp.rowIndex];
            const sourceRowNumber = entry ? entry.sourceRowNumber : offset + disp.rowIndex + 1;
            const rowRec: ImportManifestRowInput = {
              sourceRowNumber,
              chunkIndex,
              disposition: disp.disposition,
              recordId: disp.recordId ?? null,
              uniqueValue: disp.uniqueValue ?? String(slice[disp.rowIndex]?.[input.uniqueField] ?? ''),
              errorCode: disp.errorCode ?? null,
              errorMessage: disp.errorMessage ?? null,
            };
            chunkRows.push(rowRec);
            inMemoryRows.set(sourceRowNumber, rowRec);
          }
        } else {
          // Fallback for unit-test mock repositories that omit `rowDispositions`
          const errs = (job.error_summary_json as Array<{ rowIndex: number; code?: string; message: string }>) ?? [];
          const errBySliceIdx = new Map<number, { code?: string; message: string }>();
          for (const e of errs) {
            errBySliceIdx.set(e.rowIndex, { code: e.code, message: e.message });
          }
          for (let j = 0; j < indexedSlice.length; j++) {
            const entry = indexedSlice[j]!;
            const err = errBySliceIdx.get(j);
            const uniqueValue = String(entry.row[input.uniqueField] ?? '');
            const rowRec: ImportManifestRowInput = err
              ? {
                  sourceRowNumber: entry.sourceRowNumber,
                  chunkIndex,
                  disposition: 'rejected',
                  uniqueValue,
                  errorCode: err.code ?? 'INGEST_ERROR',
                  errorMessage: err.message,
                }
              : {
                  sourceRowNumber: entry.sourceRowNumber,
                  chunkIndex,
                  disposition: 'created',
                  uniqueValue,
                };
            chunkRows.push(rowRec);
            inMemoryRows.set(entry.sourceRowNumber, rowRec);
          }
        }

        if (canUseManifest && manifestId) {
          await deps.repo.recordImportManifestRows(ctx, manifestId, chunkRows);
          committedChunks.add(chunkIndex);
          const partialReconciliation = summarizeImportReconciliation(totalSourceRows, [...inMemoryRows.values()]);
          const isComplete =
            partialReconciliation.balanced &&
            partialReconciliation.unconfirmed === 0 &&
            committedChunks.size >= totalChunks;
          await deps.repo.updateImportManifestProgress(ctx, manifestId, {
            committedChunks: [...committedChunks],
            reconciliation: partialReconciliation,
            status: isComplete ? 'completed' : 'running',
          });
        } else {
          committedChunks.add(chunkIndex);
        }
      }
    } catch (err) {
      if (canUseManifest && manifestId) {
        const snapshot = await deps.repo.getImportManifest(ctx, manifestId).catch(() => null);
        const committedFromDb = collectCommittedFromSnapshot(
          snapshot as { manifest?: { committed_chunks_json?: unknown }; chunks?: Array<{ status: string; chunk_index: number }> } | null,
        );
        const partialRec = summarizeImportReconciliation(
          totalSourceRows,
          snapshot ? snapshot.rows : [...inMemoryRows.values()],
        );
        await deps.repo
          .updateImportManifestProgress(ctx, manifestId, {
            committedChunks: committedFromDb,
            reconciliation: partialRec,
            status: committedFromDb.length > 0 ? 'partial' : 'failed',
          })
          .catch(() => {});
      }
      throw err;
    }
  }

  let finalRows: Array<{
    sourceRowNumber: number;
    disposition: string;
    uniqueValue: string;
    errorCode: string;
    errorMessage: string;
  }>;

  if (canUseManifest && manifestId) {
    const stored = await deps.repo.getImportManifest(ctx, manifestId);
    const dbCommitted = collectCommittedFromSnapshot(
      stored as { manifest?: { committed_chunks_json?: unknown }; chunks?: Array<{ status: string; chunk_index: number }> },
    );
    if (dbCommitted.length > 0 || committedChunks.size === 0) {
      committedChunks.clear();
      for (const idx of dbCommitted) committedChunks.add(idx);
    }
    finalRows = stored.rows.map((r) => ({
      sourceRowNumber: r.source_row_number,
      disposition: r.disposition,
      uniqueValue: r.unique_value ?? '',
      errorCode: r.error_code ?? '',
      errorMessage: r.error_message ?? '',
    }));
  } else {
    finalRows = [...inMemoryRows.values()]
      .sort((a, b) => a.sourceRowNumber - b.sourceRowNumber)
      .map((r) => ({
        sourceRowNumber: r.sourceRowNumber,
        disposition: r.disposition,
        uniqueValue: r.uniqueValue ?? '',
        errorCode: r.errorCode ?? '',
        errorMessage: r.errorMessage ?? '',
      }));
  }

  const reconciliation = summarizeImportReconciliation(totalSourceRows, finalRows);
  const allChunksCommitted = totalChunks === 0 || committedChunks.size >= totalChunks;
  const finalStatus: 'completed' | 'partial' | 'failed' =
    allChunksCommitted && reconciliation.balanced && reconciliation.unconfirmed === 0
      ? 'completed'
      : committedChunks.size > 0 || finalRows.length > 0
        ? 'partial'
        : 'failed';
  if (canUseManifest && manifestId) {
    await deps.repo.updateImportManifestProgress(ctx, manifestId, {
      committedChunks: [...committedChunks],
      reconciliation,
      status: finalStatus,
    });
  }

  const errors: ChunkedCsvIngestErrorEntry[] = [];
  const errorLines = ['row_index,unique_value,error'];
  for (const row of finalRows) {
    if (row.disposition === 'rejected') {
      errors.push({
        rowIndex: row.sourceRowNumber - 1,
        sourceRowNumber: row.sourceRowNumber,
        uniqueValue: row.uniqueValue,
        code: row.errorCode || 'INGEST_ERROR',
        message: row.errorMessage || 'Rejected',
      });
      errorLines.push(`${row.sourceRowNumber},${csvEscape(row.uniqueValue)},${csvEscape(row.errorMessage || 'Rejected')}`);
    }
  }

  const processedRows =
    reconciliation.created +
    reconciliation.updated +
    reconciliation.matched_unchanged +
    reconciliation.consolidated_duplicate;
  const failedRows = reconciliation.rejected;

  return {
    manifestId,
    status: finalStatus,
    fileSha256,
    resumed,
    resumedChunks,
    totalRows: totalSourceRows,
    totalChunks,
    chunksProcessed,
    processedRows,
    failedRows,
    reconciliation,
    errors,
    errorCsv: errorLines.join('\n'),
    jobIds,
    warnings: parsed.warnings,
  };
}

export * from './ai-gateway.js';
export * from './intelligence.js';
export * from './reply-intent.js';
export * from './enrichment.js';
export * from './playbooks.js';
export * from './rule-evaluator.js';
export * from './deal-desk-autopilot.js';
export * from './transcript-connectors.js';
export {
  createSealedImapMailboxAdapter, querySealedCalDavFreeBusy, resolveSealedImapSmtpCredentials,
  sendViaSealedImapSmtp, syncSealedImapMailbox,
  type ImapVaultStore, type SealedBindingInput, type SealedCalDavDeps, type SealedCredentialDeps,
  type SealedImapMailboxAdapterOptions, type SealedImapMailboxDeps,
} from './imap-runtime.js';
export * from './live-domain-enricher.js';
export * from './public-transcript-ingress.js';
export * from './cadence-controls.js';
export * from './auto-capture.js';
export * from './revenue-agent-ask.js';
export * from './inbox-copilot.js';
export * from './kb-and-connectors.js';
export * from './meeting-prep.js';
export * from './eval-harness.js';
export * from './oauth-broker.js';
export * from './runner.js';
export * from './embeddings.js';
export * from './ask-v24-engine.js';
export * from './field-backfill.js';
export * from './slack-connector.js';
export * from './email-tracking.js';
export * from './enrichment-providers.js';
export * from './relationship-intelligence.js';
export * from './mailbox-backfill-worker.js';
export * from './enterprise-admin.js';
