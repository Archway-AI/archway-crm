import {
  CrmMailboxBackfillRepository,
  CrmV24Repository,
  type ActorContext,
  type MailboxBackfillJobRow,
} from '@archwayai/crm-db';
import {
  fetchGmailBackfillPage,
  fetchM365BackfillPage,
  type MailboxPrivacyTier,
} from '@archwayai/crm-mail';
import type { CrmWorkerDeps } from './index.js';
import { prepareMailboxMessage } from './reply-intent.js';
import { recomputeRelationshipScoresForRecords } from './relationship-intelligence.js';

export const DEFAULT_BACKFILL_MAX_TICK_DURATION_MS = 2_000;

export interface RunOrgMailboxBackfillTickOptions {
  maxPagesPerTick?: number;
  maxMessagesPerTick?: number;
  /** Strict per-tick wall-clock time budget in milliseconds (default: 2000). */
  maxTickDurationMs?: number;
  mailboxId?: string;
  now?: () => Date;
  /** Injectable monotonic clock in ms for deterministic time-budget tests. */
  monotonicNowMs?: () => number;
  gmailBaseUrl?: string;
  m365BaseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface MailboxBackfillTickResult {
  jobsProcessed: number;
  pagesProcessed: number;
  messagesScanned: number;
  messagesImported: number;
  messagesDeduped: number;
  contactsMatched: number;
  rateLimited: boolean;
  retryAfterAt: string | null;
  timeBudgetExceeded: boolean;
  elapsedMs: number;
  relationshipsRecomputed: number;
  job: MailboxBackfillJobRow | null;
  errors: string[];
}

interface M365CheckpointState {
  provider: 'm365';
  folder: 'inbox' | 'sentitems';
  inboxNextLink: string | null;
  sentNextLink: string | null;
  inboxDone: boolean;
  sentDone: boolean;
}

function readM365Checkpoint(raw: Record<string, unknown>): M365CheckpointState {
  const inboxDone = raw.inboxDone === true;
  const sentDone = raw.sentDone === true;
  const folder: 'inbox' | 'sentitems' =
    raw.folder === 'sentitems' || inboxDone ? 'sentitems' : 'inbox';
  return {
    provider: 'm365',
    folder,
    inboxNextLink: typeof raw.inboxNextLink === 'string' && raw.inboxNextLink.trim() ? raw.inboxNextLink : null,
    sentNextLink: typeof raw.sentNextLink === 'string' && raw.sentNextLink.trim() ? raw.sentNextLink : null,
    inboxDone,
    sentDone,
  };
}

function readGmailPageToken(raw: Record<string, unknown>): string | null {
  return typeof raw.pageToken === 'string' && raw.pageToken.trim() ? raw.pageToken.trim() : null;
}

/**
 * Claims at most one active historical backfill job for an org and processes a bounded
 * page/message budget (default 5 pages / 250 messages per tick) through the existing
 * privacy-tier & idempotent ingestion pipeline without EVER touching live sync cursors
 * (`historyId`, `deltaLink`, `syncHealth`), then recomputes touched person/company/deal
 * relationship scores.
 */
export async function runOrgMailboxBackfillTick(
  deps: CrmWorkerDeps,
  orgId: string,
  opts: RunOrgMailboxBackfillTickOptions = {},
): Promise<MailboxBackfillTickResult> {
  const maxPagesPerTick = Math.max(1, Math.min(50, Math.trunc(opts.maxPagesPerTick ?? 5)));
  const maxMessagesPerTick = Math.max(1, Math.min(5000, Math.trunc(opts.maxMessagesPerTick ?? 250)));
  const maxTickDurationMs = Math.max(
    1,
    Math.min(60_000, Math.trunc(opts.maxTickDurationMs ?? DEFAULT_BACKFILL_MAX_TICK_DURATION_MS)),
  );
  const nowFn = opts.now ?? (() => new Date());
  const monotonicNowMs = opts.monotonicNowMs ?? (() => performance.now());
  const tickStartMs = monotonicNowMs();
  const elapsedMs = () => Math.max(0, Math.round(monotonicNowMs() - tickStartMs));
  const fetchImpl = opts.fetchImpl ?? deps.backfillFetch;
  const gmailBaseUrl = opts.gmailBaseUrl ?? deps.gmailBackfillBaseUrl;
  const m365BaseUrl = opts.m365BaseUrl ?? deps.m365BackfillBaseUrl;

  const actor: ActorContext = {
    orgId,
    actorId: 'crm-mailbox-backfill-worker',
    actorKind: 'sync',
    sourceKind: 'sync',
    role: 'admin',
  };

  const backfillRepo = new CrmMailboxBackfillRepository(deps.pool);
  const v24 = new CrmV24Repository(deps.pool);
  const claimed = await backfillRepo.claimNextBackfillJob(actor, {
    mailboxId: opts.mailboxId,
    nowIso: nowFn().toISOString(),
  });

  if (!claimed) {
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
      elapsedMs: elapsedMs(),
      relationshipsRecomputed: 0,
      job: null,
      errors: [],
    };
  }

  let currentJob: MailboxBackfillJobRow = claimed;
  const errors: string[] = [];

  let mailbox: Record<string, unknown>;
  try {
    mailbox = await deps.phase2.getMailbox(actor, currentJob.mailbox_id);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const failed = await backfillRepo.checkpointBackfillPage(actor, currentJob.id, {
      pagesDelta: 0,
      messagesScannedDelta: 0,
      messagesImportedDelta: 0,
      messagesDedupedDelta: 0,
      contactsMatchedDelta: 0,
      checkpointJson: currentJob.checkpoint_json,
      nextStatus: 'failed',
      lastError: `Mailbox lookup failed: ${msg}`,
    });
    return {
      jobsProcessed: 1,
      pagesProcessed: 0,
      messagesScanned: 0,
      messagesImported: 0,
      messagesDeduped: 0,
      contactsMatched: 0,
      rateLimited: false,
      retryAfterAt: null,
      timeBudgetExceeded: false,
      elapsedMs: elapsedMs(),
      relationshipsRecomputed: 0,
      job: failed ?? currentJob,
      errors: [msg],
    };
  }

  if (String(mailbox.status ?? '') !== 'active') {
    const failed = await backfillRepo.checkpointBackfillPage(actor, currentJob.id, {
      pagesDelta: 0,
      messagesScannedDelta: 0,
      messagesImportedDelta: 0,
      messagesDedupedDelta: 0,
      contactsMatchedDelta: 0,
      checkpointJson: currentJob.checkpoint_json,
      nextStatus: 'failed',
      lastError: `Mailbox status is '${String(mailbox.status ?? 'unknown')}'`,
    });
    return {
      jobsProcessed: 1,
      pagesProcessed: 0,
      messagesScanned: 0,
      messagesImported: 0,
      messagesDeduped: 0,
      contactsMatched: 0,
      rateLimited: false,
      retryAfterAt: null,
      timeBudgetExceeded: false,
      elapsedMs: elapsedMs(),
      relationshipsRecomputed: 0,
      job: failed ?? currentJob,
      errors: [`Mailbox '${currentJob.mailbox_id}' is not active`],
    };
  }

  const tier = String(mailbox.privacy_tier ?? 'metadata_only') as MailboxPrivacyTier;
  let accessToken: string | undefined;
  if (currentJob.provider === 'gmail' || currentJob.provider === 'm365') {
    try {
      accessToken =
        mailbox.connect_binding_ref && deps.resolveConnectToken
          ? await deps.resolveConnectToken(String(mailbox.connect_binding_ref), orgId, {
              requiredOperation: 'sync',
            })
          : undefined;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const failed = await backfillRepo.checkpointBackfillPage(actor, currentJob.id, {
        pagesDelta: 0,
        messagesScannedDelta: 0,
        messagesImportedDelta: 0,
        messagesDedupedDelta: 0,
        contactsMatchedDelta: 0,
        checkpointJson: currentJob.checkpoint_json,
        nextStatus: 'failed',
        lastError: `Token resolution failed: ${msg}`,
      });
      return {
        jobsProcessed: 1,
        pagesProcessed: 0,
        messagesScanned: 0,
        messagesImported: 0,
        messagesDeduped: 0,
        contactsMatched: 0,
        rateLimited: false,
        retryAfterAt: null,
        timeBudgetExceeded: false,
        elapsedMs: elapsedMs(),
        relationshipsRecomputed: 0,
        job: failed ?? currentJob,
        errors: [msg],
      };
    }

    if (!accessToken) {
      const failed = await backfillRepo.checkpointBackfillPage(actor, currentJob.id, {
        pagesDelta: 0,
        messagesScannedDelta: 0,
        messagesImportedDelta: 0,
        messagesDedupedDelta: 0,
        contactsMatchedDelta: 0,
        checkpointJson: currentJob.checkpoint_json,
        nextStatus: 'failed',
        lastError: 'Mailbox OAuth credentials unavailable or disconnected',
      });
      return {
        jobsProcessed: 1,
        pagesProcessed: 0,
        messagesScanned: 0,
        messagesImported: 0,
        messagesDeduped: 0,
        contactsMatched: 0,
        rateLimited: false,
        retryAfterAt: null,
        timeBudgetExceeded: false,
        elapsedMs: elapsedMs(),
        relationshipsRecomputed: 0,
        job: failed ?? currentJob,
        errors: ['Mailbox OAuth credentials unavailable or disconnected'],
      };
    }
  }

  let pagesProcessed = 0;
  let messagesScanned = 0;
  let messagesImported = 0;
  let messagesDeduped = 0;
  let contactsMatched = 0;
  let rateLimited = false;
  let retryAfterAt: string | null = null;
  let timeBudgetExceeded = false;
  const touchedPersonIds = new Set<string>();
  let finishedOrStopped = false;

  while (
    pagesProcessed < maxPagesPerTick &&
    messagesScanned < maxMessagesPerTick &&
    currentJob.messages_imported < currentJob.max_messages &&
    !finishedOrStopped
  ) {
    if (pagesProcessed > 0 && monotonicNowMs() - tickStartMs >= maxTickDurationMs) {
      timeBudgetExceeded = true;
      finishedOrStopped = true;
      break;
    }
    const remainingTickBudget = Math.max(1, maxMessagesPerTick - messagesScanned);
    const remainingJobBudget = Math.max(1, currentJob.max_messages - currentJob.messages_imported);
    const pageBudget = Math.min(remainingTickBudget, remainingJobBudget);

    try {
      if (currentJob.provider === 'gmail') {
        const pageToken = readGmailPageToken(currentJob.checkpoint_json);
        const page = await fetchGmailBackfillPage({
          accessToken: accessToken!,
          anchorAt: currentJob.anchor_at,
          sinceAt: currentJob.since_at,
          pageToken,
          maxResults: Math.min(100, pageBudget),
          privacyTier: tier,
          baseUrl: gmailBaseUrl,
          fetchImpl,
          now: nowFn,
        });

        let syncedCount = 0;
        let dedupCount = 0;
        let matchedCount = 0;
        if (page.messages.length > 0) {
          const redacted = page.messages.map((m) => prepareMailboxMessage(m, tier));
          // CRITICAL: Omit nextCursor so live historyId & syncHealth are NEVER mutated by backfill.
          const ingested = await deps.phase2.ingestMailboxMessages(
            actor,
            currentJob.mailbox_id,
            redacted,
          );
          syncedCount = ingested.syncedCount;
          dedupCount = ingested.deduplicatedCount;
          matchedCount = ingested.updatedPeopleIds.length;
          for (const pid of ingested.updatedPeopleIds) touchedPersonIds.add(pid);
        }

        const nextCheckpoint: Record<string, unknown> = {
          provider: 'gmail',
          pageToken: page.nextPageToken,
        };

        if (page.rateLimitedUntil) {
          rateLimited = true;
          retryAfterAt = page.rateLimitedUntil;
          const updated = await backfillRepo.checkpointBackfillPage(actor, currentJob.id, {
            pagesDelta: page.scannedCount > 0 ? 1 : 0,
            messagesScannedDelta: page.scannedCount,
            messagesImportedDelta: syncedCount,
            messagesDedupedDelta: dedupCount,
            contactsMatchedDelta: matchedCount,
            checkpointJson: nextCheckpoint,
            nextStatus: 'queued',
            retryAfterAt: page.rateLimitedUntil,
            lastError: 'Gmail rate limit (HTTP 429); paused until Retry-After',
          });
          if (updated) currentJob = updated;
          messagesScanned += page.scannedCount;
          messagesImported += syncedCount;
          messagesDeduped += dedupCount;
          contactsMatched += matchedCount;
          finishedOrStopped = true;
          break;
        }

        pagesProcessed += 1;
        messagesScanned += page.scannedCount;
        messagesImported += syncedCount;
        messagesDeduped += dedupCount;
        contactsMatched += matchedCount;

        const reachedCap = currentJob.messages_imported + syncedCount >= currentJob.max_messages;
        const budgetHit = monotonicNowMs() - tickStartMs >= maxTickDurationMs;
        if (budgetHit && !page.exhausted && !reachedCap) {
          timeBudgetExceeded = true;
        }
        const reachedTickLimit =
          pagesProcessed >= maxPagesPerTick || messagesScanned >= maxMessagesPerTick || budgetHit;
        const isDone = page.exhausted || reachedCap;
        const nextStatus: 'queued' | 'running' | 'completed' = isDone
          ? 'completed'
          : reachedTickLimit
            ? 'queued'
            : 'running';

        const updated = await backfillRepo.checkpointBackfillPage(actor, currentJob.id, {
          pagesDelta: 1,
          messagesScannedDelta: page.scannedCount,
          messagesImportedDelta: syncedCount,
          messagesDedupedDelta: dedupCount,
          contactsMatchedDelta: matchedCount,
          checkpointJson: nextCheckpoint,
          nextStatus,
          retryAfterAt: null,
          lastError: null,
        });
        if (updated) currentJob = updated;
        if (
          isDone ||
          reachedTickLimit ||
          currentJob.status === 'paused' ||
          currentJob.status === 'cancelled'
        ) {
          finishedOrStopped = true;
        }
      } else if (currentJob.provider === 'm365') {
        const cp = readM365Checkpoint(currentJob.checkpoint_json);
        if (cp.inboxDone && cp.sentDone) {
          const completed = await backfillRepo.checkpointBackfillPage(actor, currentJob.id, {
            pagesDelta: 0,
            messagesScannedDelta: 0,
            messagesImportedDelta: 0,
            messagesDedupedDelta: 0,
            contactsMatchedDelta: 0,
            checkpointJson: cp as unknown as Record<string, unknown>,
            nextStatus: 'completed',
            retryAfterAt: null,
            lastError: null,
          });
          if (completed) currentJob = completed;
          finishedOrStopped = true;
          break;
        }

        const activeFolder: 'inbox' | 'sentitems' = cp.inboxDone ? 'sentitems' : 'inbox';
        const activeNextLink = activeFolder === 'inbox' ? cp.inboxNextLink : cp.sentNextLink;
        const page = await fetchM365BackfillPage({
          accessToken: accessToken!,
          folder: activeFolder,
          anchorAt: currentJob.anchor_at,
          sinceAt: currentJob.since_at,
          nextLink: activeNextLink,
          pageSize: Math.min(50, pageBudget),
          privacyTier: tier,
          baseUrl: m365BaseUrl,
          fetchImpl,
          now: nowFn,
        });

        let syncedCount = 0;
        let dedupCount = 0;
        let matchedCount = 0;
        if (page.messages.length > 0) {
          const redacted = page.messages.map((m) => prepareMailboxMessage(m, tier));
          // CRITICAL: Omit nextCursor so live deltaLink & syncHealth are NEVER mutated by backfill.
          const ingested = await deps.phase2.ingestMailboxMessages(
            actor,
            currentJob.mailbox_id,
            redacted,
          );
          syncedCount = ingested.syncedCount;
          dedupCount = ingested.deduplicatedCount;
          matchedCount = ingested.updatedPeopleIds.length;
          for (const pid of ingested.updatedPeopleIds) touchedPersonIds.add(pid);
        }

        if (page.rateLimitedUntil) {
          rateLimited = true;
          retryAfterAt = page.rateLimitedUntil;
          const nextCp: M365CheckpointState = {
            ...cp,
            folder: activeFolder,
            ...(activeFolder === 'inbox'
              ? { inboxNextLink: page.nextLink }
              : { sentNextLink: page.nextLink }),
          };
          const updated = await backfillRepo.checkpointBackfillPage(actor, currentJob.id, {
            pagesDelta: page.scannedCount > 0 ? 1 : 0,
            messagesScannedDelta: page.scannedCount,
            messagesImportedDelta: syncedCount,
            messagesDedupedDelta: dedupCount,
            contactsMatchedDelta: matchedCount,
            checkpointJson: nextCp as unknown as Record<string, unknown>,
            nextStatus: 'queued',
            retryAfterAt: page.rateLimitedUntil,
            lastError: 'Microsoft 365 rate limit (HTTP 429); paused until Retry-After',
          });
          if (updated) currentJob = updated;
          messagesScanned += page.scannedCount;
          messagesImported += syncedCount;
          messagesDeduped += dedupCount;
          contactsMatched += matchedCount;
          finishedOrStopped = true;
          break;
        }

        const nextInboxDone = activeFolder === 'inbox' ? page.exhausted : cp.inboxDone;
        const nextSentDone = activeFolder === 'sentitems' ? page.exhausted : cp.sentDone;
        const nextCp: M365CheckpointState = {
          provider: 'm365',
          folder: nextInboxDone ? 'sentitems' : 'inbox',
          inboxNextLink: activeFolder === 'inbox' ? page.nextLink : cp.inboxNextLink,
          sentNextLink: activeFolder === 'sentitems' ? page.nextLink : cp.sentNextLink,
          inboxDone: nextInboxDone,
          sentDone: nextSentDone,
        };

        pagesProcessed += 1;
        messagesScanned += page.scannedCount;
        messagesImported += syncedCount;
        messagesDeduped += dedupCount;
        contactsMatched += matchedCount;

        const reachedCap = currentJob.messages_imported + syncedCount >= currentJob.max_messages;
        const budgetHit = monotonicNowMs() - tickStartMs >= maxTickDurationMs;
        if (budgetHit && !(nextInboxDone && nextSentDone) && !reachedCap) {
          timeBudgetExceeded = true;
        }
        const reachedTickLimit =
          pagesProcessed >= maxPagesPerTick || messagesScanned >= maxMessagesPerTick || budgetHit;
        const isDone = (nextInboxDone && nextSentDone) || reachedCap;
        const nextStatus: 'queued' | 'running' | 'completed' = isDone
          ? 'completed'
          : reachedTickLimit
            ? 'queued'
            : 'running';

        const updated = await backfillRepo.checkpointBackfillPage(actor, currentJob.id, {
          pagesDelta: 1,
          messagesScannedDelta: page.scannedCount,
          messagesImportedDelta: syncedCount,
          messagesDedupedDelta: dedupCount,
          contactsMatchedDelta: matchedCount,
          checkpointJson: nextCp as unknown as Record<string, unknown>,
          nextStatus,
          retryAfterAt: null,
          lastError: null,
        });
        if (updated) currentJob = updated;
        if (
          isDone ||
          reachedTickLimit ||
          currentJob.status === 'paused' ||
          currentJob.status === 'cancelled'
        ) {
          finishedOrStopped = true;
        }
      } else {
        const unsupportedMsg =
          'Historical range backfill is currently supported for Gmail and Microsoft 365 mailboxes.';
        errors.push(unsupportedMsg);
        const updated = await backfillRepo.checkpointBackfillPage(actor, currentJob.id, {
          pagesDelta: 0,
          messagesScannedDelta: 0,
          messagesImportedDelta: 0,
          messagesDedupedDelta: 0,
          contactsMatchedDelta: 0,
          checkpointJson: currentJob.checkpoint_json,
          nextStatus: 'failed',
          retryAfterAt: null,
          lastError: unsupportedMsg,
        });
        if (updated) currentJob = updated;
        finishedOrStopped = true;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(msg);
      const failed = await backfillRepo.checkpointBackfillPage(actor, currentJob.id, {
        pagesDelta: 0,
        messagesScannedDelta: 0,
        messagesImportedDelta: 0,
        messagesDedupedDelta: 0,
        contactsMatchedDelta: 0,
        checkpointJson: currentJob.checkpoint_json,
        nextStatus: 'failed',
        retryAfterAt: null,
        lastError: msg,
      });
      if (failed) currentJob = failed;
      finishedOrStopped = true;
      break;
    }
  }

  // Ensure a job that hit tick limits without completing is yielded back to 'queued'
  if (currentJob.status === 'running') {
    const yielded = await backfillRepo.checkpointBackfillPage(actor, currentJob.id, {
      pagesDelta: 0,
      messagesScannedDelta: 0,
      messagesImportedDelta: 0,
      messagesDedupedDelta: 0,
      contactsMatchedDelta: 0,
      checkpointJson: currentJob.checkpoint_json,
      nextStatus: 'queued',
      retryAfterAt: null,
      lastError: null,
    });
    if (yielded) currentJob = yielded;
  }

  let relationshipsRecomputed = 0;
  if (touchedPersonIds.size > 0) {
    try {
      const scored = await recomputeRelationshipScoresForRecords(
        deps.pool,
        v24,
        actor,
        { personIds: [...touchedPersonIds] },
        { nowMs: nowFn().getTime() },
      );
      relationshipsRecomputed = scored.upserted;
    } catch (err) {
      errors.push(
        `relationship_recompute: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return {
    jobsProcessed: 1,
    pagesProcessed,
    messagesScanned,
    messagesImported,
    messagesDeduped,
    contactsMatched,
    rateLimited,
    retryAfterAt,
    timeBudgetExceeded,
    elapsedMs: elapsedMs(),
    relationshipsRecomputed,
    job: currentJob,
    errors,
  };
}
