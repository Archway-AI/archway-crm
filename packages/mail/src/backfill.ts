import { MailPolicyError } from './index.js';
import {
  buildM365DeltaSelect,
  MAX_GMAIL_BODY_ATTACHMENT_BYTES,
  normalizeInboundText,
  resolveGmailMessageBody,
  type GmailMimePart,
  type MailboxPrivacyTier,
  type MailContentStatus,
  type SyncedEmailMessage,
} from './lane1.js';

const DEFAULT_GMAIL_BASE_URL = 'https://gmail.googleapis.com/gmail/v1';
const DEFAULT_M365_BASE_URL = 'https://graph.microsoft.com/v1.0';
const DEFAULT_RATE_LIMIT_RETRY_SEC = 60;
const MAX_RATE_LIMIT_RETRY_SEC = 3600;
export const DEFAULT_DETAIL_CONCURRENCY = 5;
export const MAX_DETAIL_CONCURRENCY = 10;
export const DEFAULT_BACKFILL_REQUEST_TIMEOUT_MS = 15_000;
const ARCHWAY_M365_RFC_MSG_ID_RE = /^<acrm\.m365\.[0-9a-f]{32}@[^>]+>$/i;

function readNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function normalizeAddressToken(raw: string): string {
  const m = raw.match(/<([^>]+)>/);
  return (m ? m[1]! : raw).trim().toLowerCase();
}

function normalizeHeaderToken(raw: string | null | undefined, maxLen = 512): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\r\n\0]+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, maxLen) : null;
}

function parseReferencesHeader(raw: string | null | undefined): string[] | undefined {
  const normalized = normalizeHeaderToken(raw, 2048);
  if (!normalized) return undefined;
  const seen = new Set<string>();
  const refs: string[] = [];
  for (const part of normalized.split(/\s+/)) {
    const token = part.trim();
    if (!token || seen.has(token)) continue;
    seen.add(token);
    refs.push(token);
  }
  return refs.length > 0 ? refs : undefined;
}

function normalizeM365InternetMessageId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0\s]/.test(trimmed)) return null;
  const wrapped =
    trimmed.startsWith('<') && trimmed.endsWith('>')
      ? trimmed
      : `<${trimmed.replace(/^<+|>+$/g, '')}>`;
  if (wrapped.length < 4 || !wrapped.includes('@')) return null;
  return ARCHWAY_M365_RFC_MSG_ID_RE.test(wrapped) ? wrapped.toLowerCase() : wrapped;
}

function stripHtmlBody(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function hasGmailLabel(labelIds: readonly string[] | undefined, target: string): boolean {
  if (!Array.isArray(labelIds)) return false;
  const upper = target.toUpperCase();
  return labelIds.some((label) => typeof label === 'string' && label.trim().toUpperCase() === upper);
}

/**
 * Parses an HTTP Retry-After header (delta-seconds or HTTP-date) into an ISO timestamp.
 * Falls back to `nowMs + defaultSeconds * 1000` when missing or invalid on a 429 response.
 */
export function parseRetryAfterHeader(
  retryAfterHeader: string | null | undefined,
  nowMs: number = Date.now(),
  defaultSeconds: number = DEFAULT_RATE_LIMIT_RETRY_SEC,
): string {
  const fallbackMs = nowMs + Math.max(1, defaultSeconds) * 1000;
  if (typeof retryAfterHeader !== 'string' || !retryAfterHeader.trim()) {
    return new Date(fallbackMs).toISOString();
  }
  const trimmed = retryAfterHeader.trim();
  const numericSec = Number(trimmed);
  if (Number.isFinite(numericSec) && numericSec >= 0) {
    const clampedSec = Math.min(MAX_RATE_LIMIT_RETRY_SEC, Math.max(1, Math.ceil(numericSec)));
    return new Date(nowMs + clampedSec * 1000).toISOString();
  }
  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    const deltaMs = parsedDateMs - nowMs;
    if (deltaMs <= 0) {
      return new Date(nowMs + 1000).toISOString();
    }
    const clampedMs = Math.min(MAX_RATE_LIMIT_RETRY_SEC * 1000, deltaMs);
    return new Date(nowMs + clampedMs).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

export interface GmailBackfillPageInput {
  accessToken: string;
  anchorAt: string;
  sinceAt: string;
  pageToken?: string | null;
  maxResults?: number;
  privacyTier?: MailboxPrivacyTier;
  /** Maximum concurrent Gmail message detail fetches (default: 5, clamped to 1..10). */
  detailConcurrency?: number;
  /** Per-request timeout in ms applied via AbortSignal.timeout (default: 15000). */
  requestTimeoutMs?: number;
  /** Optional absolute monotonic deadline in ms (same clock as `monotonicNowMs`). */
  deadlineMs?: number | null;
  /** Injectable monotonic clock in ms for deterministic deadline tests. */
  monotonicNowMs?: () => number;
  /** Remaining unprocessed message IDs from a previously partial page. */
  pendingMessageIds?: string[] | null;
  /** The provider nextPageToken to advance to once `pendingMessageIds` are drained. */
  pendingNextPageToken?: string | null;
  /** Maximum decoded size in bytes for Gmail body attachments (default: 524288). */
  maxAttachmentBytes?: number;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export interface GmailBackfillPageResult {
  messages: SyncedEmailMessage[];
  nextPageToken: string | null;
  rateLimitedUntil: string | null;
  scannedCount: number;
  skippedDraftCount: number;
  exhausted: boolean;
  budgetExceeded: boolean;
  pendingMessageIds: string[];
  pendingNextPageToken: string | null;
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name?: unknown }).name ?? '') : '';
  return name === 'AbortError' || name === 'TimeoutError';
}

interface GmailBackfillStub {
  id?: string;
  threadId?: string;
  rfcMessageId?: string;
  inReplyTo?: string;
  labelIds?: string[];
  direction?: 'inbound' | 'outbound';
  from?: string;
  to?: string[];
  subject?: string;
  snippet?: string;
  bodyText?: string;
  internalDate?: string;
}

interface GmailBackfillListResponse {
  messages?: GmailBackfillStub[];
  nextPageToken?: string;
}

/**
 * Fetches one resumable historical page from Gmail using bounded epoch queries
 * (`before:<anchorEpoch> after:<sinceEpoch>`), skipping DRAFT messages (R9 P1-1),
 * honoring HTTP 429 Retry-After, and NEVER reading or mutating live `historyId`.
 */
export async function fetchGmailBackfillPage(
  input: GmailBackfillPageInput,
): Promise<GmailBackfillPageResult> {
  if (!input.accessToken || !input.accessToken.trim()) {
    throw new MailPolicyError(
      'MISSING_CONNECT_TOKEN',
      'Gmail historical backfill requires a runtime OAuth access token',
    );
  }
  const anchorMs = Date.parse(input.anchorAt);
  const sinceMs = Date.parse(input.sinceAt);
  if (!Number.isFinite(anchorMs) || !Number.isFinite(sinceMs) || anchorMs < sinceMs) {
    throw new MailPolicyError(
      'INVALID_BACKFILL_WINDOW',
      'Historical backfill requires valid anchorAt >= sinceAt ISO timestamps',
    );
  }

  const fetchImpl = input.fetchImpl ?? fetch;
  const nowFn = input.now ?? (() => new Date());
  const monotonicNowMs = input.monotonicNowMs ?? (() => performance.now());
  const deadlineMs =
    typeof input.deadlineMs === 'number' && Number.isFinite(input.deadlineMs)
      ? input.deadlineMs
      : null;
  const remainingBudgetMs = (): number =>
    deadlineMs === null ? Number.POSITIVE_INFINITY : deadlineMs - monotonicNowMs();
  const baseUrl = (input.baseUrl ?? DEFAULT_GMAIL_BASE_URL).replace(/\/+$/, '');
  const maxResults = Math.max(1, Math.min(500, Math.trunc(input.maxResults ?? 100)));
  const detailConcurrency = Math.max(
    1,
    Math.min(MAX_DETAIL_CONCURRENCY, Math.trunc(input.detailConcurrency ?? DEFAULT_DETAIL_CONCURRENCY)),
  );
  const requestTimeoutMs = Math.max(
    100,
    Math.min(60_000, Math.trunc(input.requestTimeoutMs ?? DEFAULT_BACKFILL_REQUEST_TIMEOUT_MS)),
  );
  const fetchFull = input.privacyTier === 'full_content';
  const anchorEpoch = Math.max(0, Math.floor(anchorMs / 1000));
  const sinceEpoch = Math.max(0, Math.floor(sinceMs / 1000));
  const query = `before:${anchorEpoch} after:${sinceEpoch}`;
  const currentPageToken = readNonEmptyString(input.pageToken);

  const authHeaders = {
    authorization: `Bearer ${input.accessToken.trim()}`,
    accept: 'application/json',
  };

  interface SlotOutcome {
    message?: SyncedEmailMessage;
    skippedDraft?: boolean;
    scanned?: boolean;
  }

  interface DetailTask {
    slotIdx: number;
    stub: GmailBackfillStub;
    id: string;
    completed: boolean;
  }

  const incomingPendingIds = Array.isArray(input.pendingMessageIds)
    ? [...new Set(input.pendingMessageIds.map((id) => readNonEmptyString(id)).filter((id): id is string => Boolean(id)))]
    : [];
  const hasIncomingPending = incomingPendingIds.length > 0;
  const deferredPendingIds = hasIncomingPending ? incomingPendingIds.slice(maxResults) : [];
  const activePendingIds = hasIncomingPending ? incomingPendingIds.slice(0, maxResults) : [];

  let pageNextToken: string | null = readNonEmptyString(input.pendingNextPageToken);
  let outcomes: Array<SlotOutcome | undefined> = [];
  const detailTasks: DetailTask[] = [];

  if (hasIncomingPending) {
    outcomes = new Array(activePendingIds.length);
    for (let i = 0; i < activePendingIds.length; i += 1) {
      const id = activePendingIds[i]!;
      detailTasks.push({ slotIdx: i, stub: { id }, id, completed: false });
    }
  } else {
    if (remainingBudgetMs() <= 0) {
      return {
        messages: [],
        nextPageToken: currentPageToken,
        rateLimitedUntil: null,
        scannedCount: 0,
        skippedDraftCount: 0,
        exhausted: false,
        budgetExceeded: true,
        pendingMessageIds: [],
        pendingNextPageToken: null,
      };
    }

    let listUrl = `${baseUrl}/users/me/messages?q=${encodeURIComponent(query)}&maxResults=${maxResults}`;
    if (currentPageToken) {
      listUrl += `&pageToken=${encodeURIComponent(currentPageToken)}`;
    }

    const listTimeoutMs =
      deadlineMs !== null
        ? Math.min(requestTimeoutMs, Math.max(1, Math.floor(remainingBudgetMs())))
        : requestTimeoutMs;
    let listRes: Response;
    try {
      listRes = await fetchImpl(listUrl, {
        headers: authHeaders,
        signal: AbortSignal.timeout(listTimeoutMs),
      });
    } catch (err) {
      if (deadlineMs !== null && (remainingBudgetMs() <= 0 || isAbortOrTimeoutError(err))) {
        return {
          messages: [],
          nextPageToken: currentPageToken,
          rateLimitedUntil: null,
          scannedCount: 0,
          skippedDraftCount: 0,
          exhausted: false,
          budgetExceeded: true,
          pendingMessageIds: [],
          pendingNextPageToken: null,
        };
      }
      throw err;
    }

    if (listRes.status === 429) {
      const rateLimitedUntil = parseRetryAfterHeader(
        listRes.headers?.get?.('retry-after'),
        nowFn().getTime(),
      );
      return {
        messages: [],
        nextPageToken: currentPageToken,
        rateLimitedUntil,
        scannedCount: 0,
        skippedDraftCount: 0,
        exhausted: false,
        budgetExceeded: false,
        pendingMessageIds: [],
        pendingNextPageToken: null,
      };
    }
    if (!listRes.ok) {
      const errText = await listRes.text().catch(() => '');
      throw new Error(
        `Gmail historical backfill list failed (HTTP ${listRes.status}${errText ? `: ${errText.slice(0, 200)}` : ''})`,
      );
    }

    const listBody = (await listRes.json()) as GmailBackfillListResponse;
    const stubs = Array.isArray(listBody.messages) ? listBody.messages : [];
    pageNextToken = readNonEmptyString(listBody.nextPageToken);
    outcomes = new Array(stubs.length);

    for (let i = 0; i < stubs.length; i += 1) {
      const stub = stubs[i]!;
      const id = readNonEmptyString(stub?.id);
      if (!id) continue;

      if (hasGmailLabel(stub.labelIds, 'DRAFT')) {
        outcomes[i] = { scanned: true, skippedDraft: true };
        continue;
      }

      if (stub.from) {
        const parsedTs = stub.internalDate ? Number(stub.internalDate) : Number.NaN;
        const hasRealBody = typeof stub.bodyText === 'string' && stub.bodyText.trim().length > 0;
        const inlineRaw = hasRealBody ? stub.bodyText! : (stub.snippet ?? null);
        const inlineBodyText = inlineRaw !== null ? normalizeInboundText(inlineRaw) : null;
        const bodyAvailable = fetchFull && hasRealBody;
        const contentStatus: MailContentStatus = !fetchFull
          ? 'privacy_redacted'
          : hasRealBody
            ? 'complete'
            : 'snippet_only';
        outcomes[i] = {
          scanned: true,
          message: {
            externalMessageId: id,
            threadId: readNonEmptyString(stub.threadId),
            rfcMessageId: normalizeHeaderToken(stub.rfcMessageId, 512),
            inReplyTo: normalizeHeaderToken(stub.inReplyTo, 512),
            direction: stub.direction ?? (hasGmailLabel(stub.labelIds, 'SENT') ? 'outbound' : 'inbound'),
            fromEmail: normalizeAddressToken(stub.from),
            toEmails: (stub.to ?? []).map(normalizeAddressToken).filter((e) => e.includes('@')),
            subject: normalizeInboundText(stub.subject ?? '(no subject)'),
            bodyText: inlineBodyText,
            bodyAvailable,
            bodyOmittedByPrivacyTier: !fetchFull,
            contentStatus,
            occurredAt: Number.isFinite(parsedTs)
              ? new Date(parsedTs).toISOString()
              : nowFn().toISOString(),
          },
        };
        continue;
      }

      detailTasks.push({ slotIdx: i, stub, id, completed: false });
    }
  }

  // Fetch Gmail message details in bounded concurrent batches (default 5), checking the
  // absolute execution deadline BEFORE every batch so large ID-only pages yield on budget
  // and checkpoint remaining unprocessed message IDs without advancing pageToken.
  let rateLimitedUntil: string | null = null;
  let fatalError: Error | null = null;
  let budgetExceeded = false;

  const runDetailTask = async (task: DetailTask, timeoutMs: number): Promise<void> => {
    const { slotIdx, stub, id } = task;
    const detailUrl = fetchFull
      ? `${baseUrl}/users/me/messages/${encodeURIComponent(id)}?format=full`
      : `${baseUrl}/users/me/messages/${encodeURIComponent(id)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date&metadataHeaders=Message-ID&metadataHeaders=In-Reply-To&metadataHeaders=References&metadataHeaders=List-Unsubscribe`;

    let detailRes: Response;
    try {
      detailRes = await fetchImpl(detailUrl, {
        headers: authHeaders,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      if (deadlineMs !== null && (remainingBudgetMs() <= 0 || isAbortOrTimeoutError(err))) {
        budgetExceeded = true;
        return;
      }
      if (!fatalError) {
        fatalError = err instanceof Error ? err : new Error(String(err));
      }
      return;
    }

    if (detailRes.status === 429) {
      outcomes[slotIdx] = { scanned: true };
      const until = parseRetryAfterHeader(
        detailRes.headers?.get?.('retry-after'),
        nowFn().getTime(),
      );
      if (!rateLimitedUntil || Date.parse(until) > Date.parse(rateLimitedUntil)) {
        rateLimitedUntil = until;
      }
      return;
    }
    if (detailRes.status === 404) {
      outcomes[slotIdx] = { scanned: true };
      task.completed = true;
      return;
    }
    if (!detailRes.ok) {
      const errText = await detailRes.text().catch(() => '');
      if (!fatalError) {
        fatalError = new Error(
          `Gmail historical backfill detail ${id} failed (HTTP ${detailRes.status}${errText ? `: ${errText.slice(0, 200)}` : ''})`,
        );
      }
      return;
    }

    const detail = (await detailRes.json()) as {
      id?: string;
      threadId?: string;
      labelIds?: string[];
      snippet?: string;
      internalDate?: string;
      payload?: GmailMimePart & { headers?: Array<{ name?: string; value?: string }> };
    };

    if (hasGmailLabel(detail.labelIds, 'DRAFT')) {
      outcomes[slotIdx] = { scanned: true, skippedDraft: true };
      task.completed = true;
      return;
    }

    const hdr = (name: string) =>
      detail.payload?.headers?.find((h) => h.name?.toLowerCase() === name.toLowerCase())?.value ?? '';
    const fromVal = hdr('From');
    const toVal = hdr('To');
    const subjectVal = normalizeInboundText(hdr('Subject'));
    const rfcMessageId = normalizeHeaderToken(hdr('Message-ID'), 512);
    const inReplyTo = normalizeHeaderToken(hdr('In-Reply-To'), 512);
    const references = parseReferencesHeader(hdr('References'));
    const listUnsubscribe = normalizeHeaderToken(hdr('List-Unsubscribe'), 1024);
    const toEmails = toVal
      .split(',')
      .map(normalizeAddressToken)
      .filter((s) => s.includes('@'));
    const isSent = hasGmailLabel(detail.labelIds, 'SENT');
    const resolvedMessageId = detail.id || id;
    const maxAttachmentBytes = Math.max(
      1024,
      Math.trunc(input.maxAttachmentBytes ?? MAX_GMAIL_BODY_ATTACHMENT_BYTES),
    );
    const resolvedBody = await resolveGmailMessageBody({
      payload: detail.payload,
      snippet: detail.snippet ?? null,
      fetchFull,
      maxAttachmentBytes,
      fetchAttachment: async (attachmentId) => {
        const remMs = remainingBudgetMs();
        if (remMs <= 0) {
          return { kind: 'budget_exceeded' };
        }
        const attTimeoutMs =
          deadlineMs !== null ? Math.min(requestTimeoutMs, Math.max(1, Math.floor(remMs))) : requestTimeoutMs;
        const attUrl = `${baseUrl}/users/me/messages/${encodeURIComponent(resolvedMessageId)}/attachments/${encodeURIComponent(attachmentId)}`;
        let attRes: Response;
        try {
          attRes = await fetchImpl(attUrl, {
            headers: authHeaders,
            signal: AbortSignal.timeout(attTimeoutMs),
          });
        } catch (err) {
          if (deadlineMs !== null && (remainingBudgetMs() <= 0 || isAbortOrTimeoutError(err))) {
            return { kind: 'budget_exceeded' };
          }
          return { kind: 'failed', error: err instanceof Error ? err.message : String(err) };
        }
        if (attRes.status === 429) {
          return { kind: 'rate_limited', retryAfterHeader: attRes.headers?.get?.('retry-after') ?? null };
        }
        if (!attRes.ok) {
          const errText = await attRes.text().catch(() => '');
          return {
            kind: 'failed',
            error: `HTTP ${attRes.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`,
          };
        }
        try {
          const attBody = (await attRes.json()) as { data?: string; size?: number } | null;
          if (!attBody || typeof attBody.data !== 'string' || attBody.data.length === 0) {
            return { kind: 'failed', error: 'Gmail attachment response missing base64url data' };
          }
          return { kind: 'ok', data: attBody.data };
        } catch (err) {
          return { kind: 'failed', error: err instanceof Error ? err.message : String(err) };
        }
      },
    });
    if (resolvedBody.kind === 'rate_limited') {
      outcomes[slotIdx] = { scanned: true };
      const until = parseRetryAfterHeader(resolvedBody.retryAfterHeader, nowFn().getTime());
      if (!rateLimitedUntil || Date.parse(until) > Date.parse(rateLimitedUntil)) {
        rateLimitedUntil = until;
      }
      return;
    }
    if (resolvedBody.kind === 'budget_exceeded') {
      budgetExceeded = true;
      return;
    }
    const parsedTs = detail.internalDate ? Number(detail.internalDate) : Number.NaN;

    outcomes[slotIdx] = {
      scanned: true,
      message: {
        externalMessageId: resolvedMessageId,
        threadId: detail.threadId ?? readNonEmptyString(stub.threadId),
        rfcMessageId,
        inReplyTo,
        ...(references ? { references } : {}),
        ...(listUnsubscribe ? { listUnsubscribe } : {}),
        direction: isSent ? 'outbound' : 'inbound',
        fromEmail: fromVal ? normalizeAddressToken(fromVal) : 'unknown@example.com',
        toEmails,
        subject: subjectVal || '(no subject)',
        bodyText: resolvedBody.bodyText,
        bodyAvailable: resolvedBody.bodyAvailable,
        bodyOmittedByPrivacyTier: resolvedBody.bodyOmittedByPrivacyTier,
        contentStatus: resolvedBody.contentStatus,
        occurredAt: Number.isFinite(parsedTs)
          ? new Date(parsedTs).toISOString()
          : nowFn().toISOString(),
      },
    };
    task.completed = true;
  };

  for (let batchStart = 0; batchStart < detailTasks.length; batchStart += detailConcurrency) {
    if (rateLimitedUntil || fatalError) break;
    const remMs = remainingBudgetMs();
    if (remMs <= 0) {
      budgetExceeded = true;
      break;
    }
    const batch = detailTasks.slice(batchStart, batchStart + detailConcurrency);
    const batchTimeoutMs =
      deadlineMs !== null ? Math.min(requestTimeoutMs, Math.max(1, Math.floor(remMs))) : requestTimeoutMs;
    await Promise.all(batch.map((task) => runDetailTask(task, batchTimeoutMs)));
  }

  if (fatalError && !rateLimitedUntil) {
    throw fatalError;
  }

  const messages: SyncedEmailMessage[] = [];
  let scannedCount = 0;
  let skippedDraftCount = 0;
  for (const outcome of outcomes) {
    if (!outcome) continue;
    if (outcome.scanned) scannedCount += 1;
    if (outcome.skippedDraft) skippedDraftCount += 1;
    if (outcome.message) messages.push(outcome.message);
  }

  const remainingPendingIds = [
    ...detailTasks.filter((t) => !t.completed).map((t) => t.id),
    ...deferredPendingIds,
  ];

  if (rateLimitedUntil) {
    return {
      messages,
      nextPageToken: currentPageToken,
      rateLimitedUntil,
      scannedCount,
      skippedDraftCount,
      exhausted: false,
      budgetExceeded: false,
      pendingMessageIds: remainingPendingIds,
      pendingNextPageToken: remainingPendingIds.length > 0 ? pageNextToken : null,
    };
  }

  if (remainingPendingIds.length > 0) {
    return {
      messages,
      nextPageToken: currentPageToken,
      rateLimitedUntil: null,
      scannedCount,
      skippedDraftCount,
      exhausted: false,
      budgetExceeded: budgetExceeded || remainingBudgetMs() <= 0,
      pendingMessageIds: remainingPendingIds,
      pendingNextPageToken: pageNextToken,
    };
  }

  return {
    messages,
    nextPageToken: pageNextToken,
    rateLimitedUntil: null,
    scannedCount,
    skippedDraftCount,
    exhausted: !pageNextToken,
    budgetExceeded,
    pendingMessageIds: [],
    pendingNextPageToken: null,
  };
}

export interface M365BackfillPageInput {
  accessToken: string;
  folder: 'inbox' | 'sentitems';
  anchorAt: string;
  sinceAt: string;
  nextLink?: string | null;
  pageSize?: number;
  privacyTier?: MailboxPrivacyTier;
  requestTimeoutMs?: number;
  deadlineMs?: number | null;
  monotonicNowMs?: () => number;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export interface M365BackfillPageResult {
  messages: SyncedEmailMessage[];
  nextLink: string | null;
  rateLimitedUntil: string | null;
  scannedCount: number;
  skippedDraftCount: number;
  exhausted: boolean;
  budgetExceeded?: boolean;
}

/**
 * Fetches one resumable historical page from Microsoft 365 Graph (`inbox` or `sentitems`),
 * filtering by `receivedDateTime ge <sinceAt> and receivedDateTime lt <anchorAt>`,
 * skipping drafts (`isDraft === true`), honoring HTTP 429 Retry-After, and NEVER
 * touching live `@odata.deltaLink` or live `syncHealth`.
 */
export async function fetchM365BackfillPage(
  input: M365BackfillPageInput,
): Promise<M365BackfillPageResult> {
  if (!input.accessToken || !input.accessToken.trim()) {
    throw new MailPolicyError(
      'MISSING_CONNECT_TOKEN',
      'Microsoft 365 historical backfill requires a runtime OAuth access token',
    );
  }
  const anchorMs = Date.parse(input.anchorAt);
  const sinceMs = Date.parse(input.sinceAt);
  if (!Number.isFinite(anchorMs) || !Number.isFinite(sinceMs) || anchorMs < sinceMs) {
    throw new MailPolicyError(
      'INVALID_BACKFILL_WINDOW',
      'Historical backfill requires valid anchorAt >= sinceAt ISO timestamps',
    );
  }

  const fetchImpl = input.fetchImpl ?? fetch;
  const nowFn = input.now ?? (() => new Date());
  const baseUrl = (input.baseUrl ?? DEFAULT_M365_BASE_URL).replace(/\/+$/, '');
  const pageSize = Math.max(1, Math.min(50, Math.trunc(input.pageSize ?? 50)));
  const fullContent = input.privacyTier === 'full_content';
  const currentNextLink = readNonEmptyString(input.nextLink);
  const anchorIso = new Date(anchorMs).toISOString();
  const sinceIso = new Date(sinceMs).toISOString();
  const filterExpr = `receivedDateTime ge ${sinceIso} and receivedDateTime lt ${anchorIso}`;
  const selectParam = buildM365DeltaSelect(fullContent);

  const requestUrl =
    currentNextLink ??
    `${baseUrl}/me/mailFolders/${input.folder}/messages?$filter=${encodeURIComponent(filterExpr)}&$orderby=${encodeURIComponent('receivedDateTime desc')}&$top=${pageSize}&$select=${selectParam}`;

  const requestTimeoutMs = Math.max(
    100,
    Math.min(60_000, Math.trunc(input.requestTimeoutMs ?? DEFAULT_BACKFILL_REQUEST_TIMEOUT_MS)),
  );
  const monotonicNowMs = input.monotonicNowMs ?? (() => performance.now());
  const deadlineMs =
    typeof input.deadlineMs === 'number' && Number.isFinite(input.deadlineMs)
      ? input.deadlineMs
      : null;
  const remainingMs = deadlineMs === null ? Number.POSITIVE_INFINITY : deadlineMs - monotonicNowMs();
  if (remainingMs <= 0) {
    return {
      messages: [],
      nextLink: currentNextLink,
      rateLimitedUntil: null,
      scannedCount: 0,
      skippedDraftCount: 0,
      exhausted: false,
      budgetExceeded: true,
    };
  }
  const effectiveTimeoutMs =
    deadlineMs !== null ? Math.min(requestTimeoutMs, Math.max(1, Math.floor(remainingMs))) : requestTimeoutMs;
  let res: Response;
  try {
    res = await fetchImpl(requestUrl, {
      headers: {
        authorization: `Bearer ${input.accessToken.trim()}`,
        accept: 'application/json',
        prefer: `odata.maxpagesize=${pageSize}`,
      },
      signal: AbortSignal.timeout(effectiveTimeoutMs),
    });
  } catch (err) {
    if (
      deadlineMs !== null &&
      (deadlineMs - monotonicNowMs() <= 0 || isAbortOrTimeoutError(err))
    ) {
      return {
        messages: [],
        nextLink: currentNextLink,
        rateLimitedUntil: null,
        scannedCount: 0,
        skippedDraftCount: 0,
        exhausted: false,
        budgetExceeded: true,
      };
    }
    throw err;
  }

  if (res.status === 429) {
    const rateLimitedUntil = parseRetryAfterHeader(
      res.headers?.get?.('retry-after'),
      nowFn().getTime(),
    );
    return {
      messages: [],
      nextLink: currentNextLink,
      rateLimitedUntil,
      scannedCount: 0,
      skippedDraftCount: 0,
      exhausted: false,
    };
  }

  if (res.status === 404 && input.folder === 'sentitems') {
    return {
      messages: [],
      nextLink: null,
      rateLimitedUntil: null,
      scannedCount: 0,
      skippedDraftCount: 0,
      exhausted: true,
    };
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(
      `Microsoft Graph historical backfill failed (HTTP ${res.status}${errText ? `: ${errText.slice(0, 200)}` : ''})`,
    );
  }

  const body = (await res.json()) as {
    '@odata.nextLink'?: string;
    value?: Array<{
      id?: string;
      isDraft?: boolean;
      '@removed'?: unknown;
      conversationId?: string;
      internetMessageId?: string;
      internetMessageHeaders?: Array<{ name?: string; value?: string }>;
      subject?: string;
      bodyPreview?: string;
      body?: { contentType?: string; content?: string };
      receivedDateTime?: string;
      sentDateTime?: string;
      from?: { emailAddress?: { address?: string } };
      toRecipients?: Array<{ emailAddress?: { address?: string } }>;
    }>;
  };

  const rawItems = Array.isArray(body.value) ? body.value : [];
  const returnedNextLink = readNonEmptyString(body['@odata.nextLink']);
  const direction: 'inbound' | 'outbound' = input.folder === 'sentitems' ? 'outbound' : 'inbound';
  const messages: SyncedEmailMessage[] = [];
  let scannedCount = 0;
  let skippedDraftCount = 0;

  for (const m of rawItems) {
    if (!m || typeof m !== 'object') continue;
    scannedCount += 1;
    if (m['@removed'] !== undefined && m['@removed'] !== null) {
      continue;
    }
    if (m.isDraft === true) {
      skippedDraftCount += 1;
      continue;
    }
    const id = readNonEmptyString(m.id);
    const fromAddress = readNonEmptyString(m.from?.emailAddress?.address);
    if (!id || !fromAddress) {
      continue;
    }

    let rawBodyText: string | null = m.bodyPreview ?? null;
    if (fullContent && m.body?.content) {
      rawBodyText =
        m.body.contentType?.toLowerCase() === 'html'
          ? stripHtmlBody(m.body.content) || m.bodyPreview || null
          : m.body.content;
    }
    const bodyText = rawBodyText !== null ? normalizeInboundText(rawBodyText) : null;
    const bodyAvailable = fullContent && Boolean(bodyText && bodyText.trim().length > 0);
    const rawInternetMessageId = readNonEmptyString(m.internetMessageId);
    const rfcMessageId =
      (rawInternetMessageId ? normalizeM365InternetMessageId(rawInternetMessageId) : null) ??
      normalizeHeaderToken(m.internetMessageId, 512);
    const inReplyTo = normalizeHeaderToken(
      m.internetMessageHeaders?.find((h) => h.name?.toLowerCase() === 'in-reply-to')?.value,
      512,
    );
    const references = parseReferencesHeader(
      m.internetMessageHeaders?.find((h) => h.name?.toLowerCase() === 'references')?.value,
    );
    const listUnsubscribe = normalizeHeaderToken(
      m.internetMessageHeaders?.find((h) => h.name?.toLowerCase() === 'list-unsubscribe')?.value,
      1024,
    );
    const threadId = readNonEmptyString(m.conversationId);
    const externalMessageId = direction === 'outbound' && rfcMessageId ? rfcMessageId : id;

    messages.push({
      externalMessageId,
      rfcMessageId,
      threadId,
      inReplyTo,
      ...(references ? { references } : {}),
      ...(listUnsubscribe ? { listUnsubscribe } : {}),
      direction,
      fromEmail: normalizeAddressToken(fromAddress),
      toEmails: (m.toRecipients ?? [])
        .map((r) => normalizeAddressToken(r.emailAddress?.address ?? ''))
        .filter((e) => e.includes('@')),
      subject: normalizeInboundText(m.subject ?? '(no subject)'),
      bodyText,
      bodyAvailable,
      bodyOmittedByPrivacyTier: !fullContent,
      occurredAt:
        (direction === 'outbound'
          ? m.sentDateTime ?? m.receivedDateTime
          : m.receivedDateTime ?? m.sentDateTime) ?? nowFn().toISOString(),
    });
  }

  return {
    messages,
    nextLink: returnedNextLink,
    rateLimitedUntil: null,
    scannedCount,
    skippedDraftCount,
    exhausted: !returnedNextLink,
    budgetExceeded: false,
  };
}
