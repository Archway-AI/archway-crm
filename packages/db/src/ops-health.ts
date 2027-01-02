import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { isTerminalQuoteStatus } from '@archwayai/crm-contracts';
import type { BuyerEffectKind, BuyerEffectOutboxRow, BuyerEffectStatus, BuyerEffectStepReceipts } from './buyer-outbox.js';
import { withOrgTx } from './pool.js';
import { CrmDomainError, type ActorContext, type QuoteDeliveryAttempt } from './repository.js';

export const DEFAULT_STALE_CLAIM_MS = 5 * 60 * 1000;
export const CADENCE_DISPATCH_RELEASED_PREFIX = 'archway_released_for_retry:';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_AUDIT_ACTOR_KINDS = new Set(['person', 'agent', 'flow', 'sync']);
const VALID_AUDIT_SOURCE_KINDS = new Set(['ui', 'api', 'agent', 'flow', 'sync', 'bulk', 'cli']);

export interface MailboxSyncHealthAssessmentLike {
  healthy: boolean;
  code?: string;
  reason?: string;
  detail?: string;
  syncHealth: 'healthy' | 'degraded';
  pendingCount: number;
  reconciliationRequired: boolean;
  reconciliationPagesProcessed?: number;
  hasPendingPages: boolean;
  stale: boolean;
  lastSyncError: string | null;
  reconsentRequired?: boolean;
  missingScopes?: string[];
}

export type AssessMailboxSyncHealthFn = (
  cursor: unknown,
  opts?: {
    now?: Date | number;
    maxStaleMs?: number;
    requireFreshSync?: boolean;
    provider?: 'gmail' | 'm365' | 'imap_smtp' | 'bcc';
    grantedScopes?: readonly string[] | string | null;
  },
) => MailboxSyncHealthAssessmentLike;

export interface DeliveryHealthSummary {
  awaiting_receipt_count: number;
  unknown_outcome_count: number;
  acknowledged_unadvanced_count: number;
  pending_buyer_effects_count: number;
  dead_letter_buyer_effects_count: number;
  uncertain_quote_deliveries_count: number;
  uncertain_outbound_mail_intents_count: number;
  unhealthy_mailboxes_count: number;
  pending_approvals_count: number;
  consent_suppressed_people_count: number;
  consent_stopped_cadences_count: number;
  next_scheduled_cadence_at: string | null;
}

export interface UncertainQuoteDeliveryHealthItem {
  quote_id: string;
  deal_id: string;
  deal_title: string | null;
  version_num: number;
  title: string;
  status: string;
  delivery_status: 'delivery_uncertain' | 'queued';
  recipient_email: string | null;
  total_cents: number;
  currency: string;
  provider: string | null;
  last_error: string | null;
  last_attempt_at: string | null;
  ledger_action_id: string | null;
  rest_idempotency_key: string | null;
  updated_at: string;
  recommended_action: string;
}

export interface CadenceDispatchHealthItem {
  run_id: string;
  step_index: number;
  cadence_slug: string;
  run_status: string;
  current_step: number;
  person_id: string;
  person_name: string | null;
  person_email: string | null;
  mailbox_id: string;
  mailbox_email: string | null;
  transport: 'adapter' | 'sandbox' | 'shadow';
  status: 'awaiting_receipt' | 'unknown_outcome' | 'acknowledged_unadvanced';
  claimed_at: string;
  receipt_id: string | null;
  acknowledged_at: string | null;
  age_seconds: number;
  recommended_action: string;
}

export interface BuyerEffectHealthItem {
  effect_key: string;
  kind: BuyerEffectKind;
  status: Exclude<BuyerEffectStatus, 'completed'>;
  attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  delivery_uncertain: boolean;
  delivery_uncertain_provider: string | null;
  step_receipts_json: BuyerEffectStepReceipts;
  in_flight: boolean;
  created_at: string;
  updated_at: string;
  recommended_action: string;
}

export interface MailboxCursorSummary {
  sync_health: 'healthy' | 'degraded';
  last_synced_at: string | null;
  last_healthy_sync_at: string | null;
  pending_count: number;
  has_pending_pages: boolean;
  reconciliation_required: boolean;
  reconciliation_pages_processed: number;
  gmail_reconcile_pending: boolean;
  stale: boolean;
  last_sync_error: string | null;
  has_m365_continuation: boolean;
}

export interface MailboxHealthItem {
  id: string;
  owner_id: string;
  email_address: string;
  provider: string;
  status: string;
  binding_status: string | null;
  connect_binding_ref: string | null;
  healthy: boolean;
  code: string;
  reason: string | null;
  next_action: string | null;
  cursor_summary: MailboxCursorSummary;
  updated_at: string;
}

export interface PendingApprovalHealthItem {
  action_id: string;
  action: string;
  tool_name: string;
  target: string;
  requested_by: string;
  summary: string | null;
  created_at: string;
  expires_at: string;
  review_url: string;
}

export interface UpcomingCadenceItem {
  id: string;
  cadence_slug: string;
  current_step: number;
  total_steps: number;
  next_run_at: string;
  person_id: string;
  person_email: string | null;
  mailbox_email: string | null;
}

export interface UncertainOutboundMailIntentHealthItem {
  intent_key: string;
  state: 'delivery_uncertain' | 'dispatching';
  transport_provider: string | null;
  mailbox_id: string | null;
  recipient_email: string;
  provider_message_id: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  recommended_action: string;
}

export interface DeliveryHealthSnapshot {
  generated_at: string;
  stale_claim_ms: number;
  summary: DeliveryHealthSummary;
  cadence_dispatches: CadenceDispatchHealthItem[];
  buyer_effects: BuyerEffectHealthItem[];
  uncertain_quote_deliveries: UncertainQuoteDeliveryHealthItem[];
  uncertain_outbound_mail_intents: UncertainOutboundMailIntentHealthItem[];
  mailboxes: MailboxHealthItem[];
  pending_approvals: PendingApprovalHealthItem[];
  upcoming_cadences: UpcomingCadenceItem[];
}

export interface GetDeliveryHealthOptions {
  staleClaimMs?: number;
  limit?: number;
  now?: Date;
  maxMailboxSyncStaleMs?: number;
  assessMailboxSyncHealth?: AssessMailboxSyncHealthFn;
}

export interface ResolveCadenceDispatchInput {
  runId: string;
  stepIndex: number;
  action: 'confirm_sent' | 'release_for_retry' | 'advance_acknowledged';
  receiptId?: string;
  actorId: string;
  note?: string;
}

export interface ResolveCadenceDispatchResult {
  run_id: string;
  step_index: number;
  action: 'confirm_sent' | 'release_for_retry' | 'advance_acknowledged';
  receipt_id: string;
  acknowledged_at: string | null;
  already_resolved: boolean;
  released: boolean;
  run_status: string | null;
  current_step: number | null;
  next_run_at: string | null;
}

export interface RequeueBuyerEffectInput {
  effectKey: string;
  actorId: string;
}

export interface RequeueBuyerEffectResult {
  alreadyCompleted: boolean;
  item: BuyerEffectOutboxRow;
}

export interface ConfirmBuyerEffectMailSentInput {
  effectKey: string;
  actorId: string;
  providerMessageId?: string;
  note?: string;
}

export interface ConfirmBuyerEffectMailSentResult {
  alreadyCompleted: boolean;
  item: BuyerEffectOutboxRow;
}

export interface ConfirmQuoteDeliverySentInput {
  quoteId: string;
  providerMessageId?: string;
  reason: string;
  actorId: string;
}

export interface ReleaseQuoteDeliveryForRetryInput {
  quoteId: string;
  reason: string;
  actorId: string;
}

export interface QuoteDeliveryReconcileResult {
  already_resolved: boolean;
  quote: Record<string, unknown>;
}

export function isReleasedDispatchReceipt(receiptId: string | null | undefined): boolean {
  return typeof receiptId === 'string' && receiptId.startsWith(CADENCE_DISPATCH_RELEASED_PREFIX);
}

export function classifyCadenceDispatchStatus(
  claimedAtIso: string,
  nowMs: number,
  staleClaimMs: number = DEFAULT_STALE_CLAIM_MS,
): { status: 'awaiting_receipt' | 'unknown_outcome'; ageSeconds: number } {
  const claimedMs = Date.parse(claimedAtIso);
  const ageMs = Number.isFinite(claimedMs) ? Math.max(0, nowMs - claimedMs) : staleClaimMs;
  return {
    status: ageMs >= staleClaimMs ? 'unknown_outcome' : 'awaiting_receipt',
    ageSeconds: Math.floor(ageMs / 1000),
  };
}

function toIso(val: unknown): string {
  if (val instanceof Date) return val.toISOString();
  const parsed = new Date(String(val));
  return Number.isNaN(parsed.getTime()) ? String(val) : parsed.toISOString();
}

function toIsoOrNull(val: unknown): string | null {
  return val == null ? null : toIso(val);
}

function readNonEmptyString(val: unknown): string | null {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
}

function readNonNegativeInt(val: unknown): number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? Math.trunc(val) : 0;
}

function hasM365ContinuationCursor(cursor: unknown): boolean {
  if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) return false;
  const obj = cursor as Record<string, unknown>;
  if (
    readNonEmptyString(obj.m365NextLink) ||
    readNonEmptyString(obj.inboxNextLink) ||
    readNonEmptyString(obj.sentNextLink)
  ) {
    return true;
  }
  for (const key of ['deltaLink', 'inboxDeltaLink', 'sentDeltaLink'] as const) {
    const val = readNonEmptyString(obj[key]);
    if (val && /[?&](?:\$skiptoken|\$skip)=/i.test(val)) return true;
  }
  return false;
}

function fallbackAssessMailboxSyncHealth(
  cursor: unknown,
  opts: {
    now?: Date | number;
    maxStaleMs?: number;
    provider?: 'gmail' | 'm365' | 'imap_smtp' | 'bcc';
    grantedScopes?: readonly string[] | string | null;
  } = {},
): MailboxSyncHealthAssessmentLike {
  const obj =
    cursor && typeof cursor === 'object' && !Array.isArray(cursor)
      ? (cursor as Record<string, unknown>)
      : {};
  const syncHealth: 'healthy' | 'degraded' = obj.syncHealth === 'degraded' ? 'degraded' : 'healthy';
  const pendingIds = Array.isArray(obj.pendingMessageIds)
    ? obj.pendingMessageIds.filter((x) => typeof x === 'string' && x.trim().length > 0)
    : [];
  const imapPendingUids = Array.isArray(obj.imapPendingUids)
    ? obj.imapPendingUids.filter((x) => typeof x === 'string' && x.trim().length > 0)
    : [];
  const pendingCount = pendingIds.length + imapPendingUids.length;
  const gmailReconcileNextPageToken = readNonEmptyString(obj.gmailReconcileNextPageToken);
  const gmailReconcilePending =
    obj.gmailReconcilePending === true || Boolean(gmailReconcileNextPageToken);
  const reconciliationRequired = obj.reconciliationRequired === true || gmailReconcilePending;
  const reconciliationPagesProcessed = Math.max(
    readNonNegativeInt(obj.gmailReconcilePagesProcessed),
    readNonNegativeInt(obj.reconciliationPagesFetched),
  );
  const liveCatchUpPending = obj.liveCatchUpPending === true;
  const m365Pending = hasM365ContinuationCursor(obj);
  const gmailPending = Boolean(
    readNonEmptyString(obj.historyPageToken) ||
      readNonEmptyString(obj.reconciliationPageToken) ||
      gmailReconcileNextPageToken,
  );
  const hasPendingPages =
    m365Pending ||
    gmailPending ||
    obj.hasMore === true ||
    obj.hasPendingPages === true ||
    obj.pendingPages === true;
  const lastSyncError = readNonEmptyString(obj.lastSyncError);
  const missingDeltaCheckpoint =
    obj.missingDeltaCheckpoint === true || lastSyncError === 'm365_missing_delta_checkpoint';

  const rawMaxStale =
    typeof opts.maxStaleMs === 'number' && Number.isFinite(opts.maxStaleMs) && opts.maxStaleMs > 0
      ? opts.maxStaleMs
      : typeof obj.maxHealthyAgeMs === 'number' &&
          Number.isFinite(obj.maxHealthyAgeMs) &&
          obj.maxHealthyAgeMs > 0
        ? obj.maxHealthyAgeMs
        : null;
  const lastHealthyIso = readNonEmptyString(obj.lastHealthySyncAt) ?? readNonEmptyString(obj.lastSyncedAt);
  let stale = false;
  let staleDetail: string | null = null;
  if (rawMaxStale !== null && lastHealthyIso) {
    const lastMs = Date.parse(lastHealthyIso);
    const nowMs =
      opts.now instanceof Date
        ? opts.now.getTime()
        : typeof opts.now === 'number' && Number.isFinite(opts.now)
          ? opts.now
          : Date.now();
    if (!Number.isFinite(lastMs) || nowMs - lastMs > rawMaxStale) {
      stale = true;
      staleDetail = Number.isFinite(lastMs)
        ? `last healthy sync is stale (${Math.round((nowMs - lastMs) / 1000)}s > ${Math.round(rawMaxStale / 1000)}s)`
        : 'last healthy sync timestamp is invalid';
    }
  }

  const scopeList = Array.isArray(opts.grantedScopes)
    ? opts.grantedScopes.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : typeof opts.grantedScopes === 'string'
      ? opts.grantedScopes.split(/[\s,]+/).filter(Boolean)
      : [];
  const missingScopes: string[] = [];
  if (opts.grantedScopes !== undefined && opts.provider === 'm365') {
    const normalized = new Set(
      scopeList.map((s) => s.trim().replace(/^https:\/\/graph\.microsoft\.com\//i, '').toLowerCase()),
    );
    if (!normalized.has('mail.readwrite')) missingScopes.push('Mail.ReadWrite');
    if (!normalized.has('mail.send')) missingScopes.push('Mail.Send');
  } else if (opts.grantedScopes !== undefined && opts.provider === 'gmail') {
    const normalized = new Set(scopeList.map((s) => s.trim().toLowerCase()));
    if (
      !normalized.has('https://www.googleapis.com/auth/gmail.send') &&
      !normalized.has('https://mail.google.com/')
    ) {
      missingScopes.push('https://www.googleapis.com/auth/gmail.send');
    }
  }
  const reconsentRequired = obj.reconsentRequired === true || missingScopes.length > 0;

  const reasons: string[] = [];
  if (reconsentRequired) {
    reasons.push(
      missingScopes.length > 0
        ? `MAILBOX_INSUFFICIENT_SCOPE: re-consent required for missing scope(s): ${missingScopes.join(', ')}`
        : 'MAILBOX_INSUFFICIENT_SCOPE: mailbox re-consent required',
    );
  }
  if (syncHealth === 'degraded') {
    reasons.push(lastSyncError ? `syncHealth is degraded (${lastSyncError})` : 'syncHealth is degraded');
  } else if (missingDeltaCheckpoint) {
    reasons.push('m365_missing_delta_checkpoint');
  }
  if (pendingCount > 0) reasons.push(`${pendingCount} unresolved pending message(s)`);
  if (reconciliationRequired) {
    reasons.push(
      reconciliationPagesProcessed > 0
        ? `gmail_reconcile_incomplete (${reconciliationPagesProcessed} page(s) processed; continuation pending)`
        : 'gmail_reconcile_incomplete: history reconciliation incomplete',
    );
  }
  if (liveCatchUpPending) reasons.push('live history catch-up pending');
  if (m365Pending) reasons.push('Microsoft 365 delta continuation page pending');
  else if (hasPendingPages) reasons.push('paginated sync continuation pending');
  if (stale && staleDetail) reasons.push(staleDetail);

  if (reasons.length > 0) {
    return {
      healthy: false,
      code: reconsentRequired
        ? 'reconsent_required'
        : m365Pending
          ? 'm365_continuation_pending'
          : gmailReconcilePending || reconciliationRequired
            ? 'gmail_reconcile_incomplete'
            : stale
              ? 'sync_cursor_stale'
              : hasPendingPages
                ? 'sync_pages_pending'
                : pendingCount > 0
                  ? 'sync_messages_pending'
                  : 'mailbox_sync_unhealthy',
      reason: reconsentRequired ? 'reconsent_required' : 'mailbox_sync_unhealthy',
      detail: reasons.join('; '),
      syncHealth:
        reconsentRequired || syncHealth === 'degraded' || stale || reconciliationRequired || missingDeltaCheckpoint
          ? 'degraded'
          : syncHealth,
      pendingCount,
      reconciliationRequired,
      reconciliationPagesProcessed,
      hasPendingPages,
      stale,
      lastSyncError,
      ...(reconsentRequired ? { reconsentRequired: true, missingScopes } : {}),
    };
  }
  return {
    healthy: true,
    code: 'healthy',
    syncHealth: 'healthy',
    pendingCount: 0,
    reconciliationRequired: false,
    reconciliationPagesProcessed: 0,
    hasPendingPages: false,
    stale: false,
    lastSyncError: null,
  };
}

function buildMailboxHealthItem(
  row: {
    id: string;
    owner_id: string;
    email_address: string;
    provider: string;
    connect_binding_ref: string | null;
    status: string;
    cursor_json: unknown;
    updated_at: unknown;
    binding_status: string | null;
    binding_last_error: string | null;
    binding_scopes_json?: unknown;
  },
  assessSync: AssessMailboxSyncHealthFn,
  opts: { now: Date; maxStaleMs?: number },
): MailboxHealthItem {
  const cursorObj =
    row.cursor_json && typeof row.cursor_json === 'object' && !Array.isArray(row.cursor_json)
      ? (row.cursor_json as Record<string, unknown>)
      : {};
  const normalizedProvider =
    row.provider === 'gmail' ||
    row.provider === 'm365' ||
    row.provider === 'imap_smtp' ||
    row.provider === 'bcc'
      ? row.provider
      : undefined;
  const grantedScopes = Array.isArray(row.binding_scopes_json)
    ? row.binding_scopes_json.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : [];
  const sync = assessSync(cursorObj, {
    now: opts.now,
    maxStaleMs: opts.maxStaleMs,
    ...(normalizedProvider ? { provider: normalizedProvider } : {}),
    ...(grantedScopes.length > 0 ? { grantedScopes } : {}),
  });
  const hasM365Continuation = hasM365ContinuationCursor(cursorObj);
  const gmailReconcilePending =
    cursorObj.gmailReconcilePending === true ||
    Boolean(readNonEmptyString(cursorObj.gmailReconcileNextPageToken)) ||
    (row.provider === 'gmail' && sync.reconciliationRequired);
  const reconciliationPagesProcessed =
    typeof sync.reconciliationPagesProcessed === 'number' && sync.reconciliationPagesProcessed > 0
      ? sync.reconciliationPagesProcessed
      : Math.max(
          readNonNegativeInt(cursorObj.gmailReconcilePagesProcessed),
          readNonNegativeInt(cursorObj.reconciliationPagesFetched),
        );
  const cursorSummary: MailboxCursorSummary = {
    sync_health: sync.syncHealth,
    last_synced_at: readNonEmptyString(cursorObj.lastSyncedAt),
    last_healthy_sync_at: readNonEmptyString(cursorObj.lastHealthySyncAt),
    pending_count: sync.pendingCount,
    has_pending_pages: sync.hasPendingPages,
    reconciliation_required: sync.reconciliationRequired,
    reconciliation_pages_processed: reconciliationPagesProcessed,
    gmail_reconcile_pending: gmailReconcilePending,
    stale: sync.stale,
    last_sync_error: sync.lastSyncError,
    has_m365_continuation: hasM365Continuation,
  };

  let healthy = true;
  let code = 'healthy';
  let reason: string | null = null;
  let nextAction: string | null = null;

  if (row.status === 'revoked' || row.binding_status === 'revoked') {
    healthy = false;
    code = 'mailbox_revoked';
    reason = 'Mailbox authorization was revoked.';
    nextAction = 'Reconnect this mailbox in Mail and services to resume syncing and outbound delivery.';
  } else if (row.status === 'error' || row.binding_status === 'error') {
    healthy = false;
    code = 'mailbox_error';
    reason =
      readNonEmptyString(row.binding_last_error) ??
      sync.lastSyncError ??
      'Mailbox credential check or sync reported an error.';
    nextAction = 'Verify credentials and reconnect this mailbox in Mail and services.';
  } else if (row.status === 'paused') {
    healthy = false;
    code = 'mailbox_paused';
    reason = 'Mailbox is paused and will not send or sync automatically.';
    nextAction = 'Resume or reconnect this mailbox in Mail and services when ready.';
  } else if (row.provider !== 'bcc' && !readNonEmptyString(row.connect_binding_ref)) {
    healthy = false;
    code = 'missing_credentials';
    reason = 'Mailbox is missing its credential binding reference.';
    nextAction = 'Connect Gmail, Microsoft 365, or IMAP/SMTP credentials in Mail and services.';
  } else if (!sync.healthy) {
    healthy = false;
    if (sync.code === 'reconsent_required' || sync.reconsentRequired) {
      code = 'reconsent_required';
    } else if (hasM365Continuation) {
      code = 'm365_continuation_pending';
    } else if (gmailReconcilePending) {
      code = 'gmail_reconcile_incomplete';
    } else if (sync.stale) {
      code = 'sync_cursor_stale';
    } else if (sync.reconciliationRequired) {
      code = 'reconciliation_incomplete';
    } else if (sync.hasPendingPages) {
      code = 'sync_pages_pending';
    } else if (sync.pendingCount > 0) {
      code = 'sync_messages_pending';
    } else {
      code = 'mailbox_sync_unhealthy';
    }
    reason =
      code === 'gmail_reconcile_incomplete' && reconciliationPagesProcessed > 0
        ? `Gmail history reconciliation incomplete (${reconciliationPagesProcessed} page(s) processed; remaining recovery pages pending).`
        : sync.detail ?? sync.lastSyncError ?? 'Mailbox sync cursor is degraded.';
    nextAction =
      code === 'reconsent_required'
        ? 'Reconnect and re-consent this mailbox in Mail and services to grant required send permissions (Mail.ReadWrite and Mail.Send for Microsoft 365).'
        : code === 'm365_continuation_pending' ||
            code === 'gmail_reconcile_incomplete' ||
            code === 'sync_pages_pending' ||
            code === 'reconciliation_incomplete' ||
            code === 'sync_messages_pending'
          ? 'Run Sync on this mailbox in Mail and services (or wait for the next worker tick) until catch-up finishes.'
          : 'Check mailbox sync in Mail and services and reconnect if authorization expired.';
  }

  return {
    id: String(row.id),
    owner_id: String(row.owner_id),
    email_address: String(row.email_address),
    provider: String(row.provider),
    status: String(row.status),
    binding_status: row.binding_status ? String(row.binding_status) : null,
    connect_binding_ref: row.connect_binding_ref ? String(row.connect_binding_ref) : null,
    healthy,
    code,
    reason,
    next_action: nextAction,
    cursor_summary: cursorSummary,
    updated_at: toIso(row.updated_at),
  };
}

function buildCadenceRecommendedAction(
  status: 'awaiting_receipt' | 'unknown_outcome' | 'acknowledged_unadvanced',
): string {
  if (status === 'acknowledged_unadvanced') {
    return 'Provider already accepted this step; advance the cadence without re-sending.';
  }
  if (status === 'unknown_outcome') {
    return 'Outcome unknown: no provider receipt arrived before timeout. Check your Sent folder first, then choose Confirm sent (with message ID or note) if it went out, or Release & retry if it did not.';
  }
  return 'Awaiting provider receipt. Wait briefly, or check your Sent folder before choosing Confirm sent or Release & retry.';
}

function buildBuyerEffectRecommendedAction(
  status: Exclude<BuyerEffectStatus, 'completed'>,
  inFlight: boolean,
  deliveryUncertain = false,
): string {
  if (deliveryUncertain) {
    return 'Delivery outcome uncertain (provider does not support native retry idempotency). Check your provider/SES logs first: click Confirm sent if the customer already received the email, or Retry now if it did not go out.';
  }
  if (status === 'dead_letter') {
    return 'Automatic retries exhausted. Resolve the mail or calendar error shown, then click Retry now to replay remaining steps.';
  }
  if (inFlight) {
    return 'Currently leased by a worker attempt. Wait for this attempt to complete before triggering a manual retry.';
  }
  if (status === 'retrying') {
    return 'Scheduled for automatic retry. Click Retry now to run the remaining delivery steps immediately.';
  }
  return 'Queued for post-commit buyer delivery. Click Retry now to drain immediately.';
}

function sanitizeAuditActorKind(kind: unknown): string {
  const value = String(kind ?? 'person');
  return VALID_AUDIT_ACTOR_KINDS.has(value) ? value : 'person';
}

function sanitizeAuditSourceKind(kind: unknown): string {
  const value = String(kind ?? 'api');
  return VALID_AUDIT_SOURCE_KINDS.has(value) ? value : 'api';
}

function extractAuditRecordUuidFromBuyerEffect(row: {
  effect_key: string;
  payload_json: Record<string, unknown>;
}): string {
  const suffix = row.effect_key.includes(':') ? row.effect_key.slice(row.effect_key.indexOf(':') + 1) : '';
  if (UUID_RE.test(suffix)) return suffix;
  const payload = row.payload_json ?? {};
  const quoteObj =
    payload.quote && typeof payload.quote === 'object' && !Array.isArray(payload.quote)
      ? (payload.quote as Record<string, unknown>)
      : null;
  for (const candidate of [quoteObj?.id, payload.booking_id, payload.dealId]) {
    if (typeof candidate === 'string' && UUID_RE.test(candidate)) return candidate;
  }
  return randomUUID();
}

function normalizeBuyerEffectRow(raw: Record<string, unknown>): BuyerEffectOutboxRow {
  return {
    org_id: String(raw.org_id),
    effect_key: String(raw.effect_key),
    kind: String(raw.kind) as BuyerEffectKind,
    payload_json:
      raw.payload_json && typeof raw.payload_json === 'object' && !Array.isArray(raw.payload_json)
        ? (raw.payload_json as Record<string, unknown>)
        : {},
    step_receipts_json:
      raw.step_receipts_json &&
      typeof raw.step_receipts_json === 'object' &&
      !Array.isArray(raw.step_receipts_json)
        ? (raw.step_receipts_json as BuyerEffectStepReceipts)
        : {},
    status: String(raw.status) as BuyerEffectStatus,
    attempts: Number(raw.attempts ?? 0),
    lease_id: raw.lease_id == null ? null : String(raw.lease_id),
    next_attempt_at: toIsoOrNull(raw.next_attempt_at),
    last_error: raw.last_error == null ? null : String(raw.last_error),
    created_at: toIso(raw.created_at),
    updated_at: toIso(raw.updated_at),
  };
}

export async function getDeliveryHealthSnapshot(
  pool: Pool,
  ctx: ActorContext,
  opts: GetDeliveryHealthOptions = {},
): Promise<DeliveryHealthSnapshot> {
  const staleClaimMs =
    typeof opts.staleClaimMs === 'number' && Number.isFinite(opts.staleClaimMs) && opts.staleClaimMs >= 1_000
      ? Math.min(86_400_000, Math.trunc(opts.staleClaimMs))
      : DEFAULT_STALE_CLAIM_MS;
  const limit =
    typeof opts.limit === 'number' && Number.isFinite(opts.limit) && opts.limit >= 1
      ? Math.min(200, Math.trunc(opts.limit))
      : 50;
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const nowMs = now.getTime();
  const staleSeconds = staleClaimMs / 1000;
  const assessSync = opts.assessMailboxSyncHealth ?? fallbackAssessMailboxSyncHealth;

  return withOrgTx(
    pool,
    ctx.orgId,
    async (client) => {
      const summaryRes = await client.query<{
        awaiting_receipt_count: number;
        unknown_outcome_count: number;
        acknowledged_unadvanced_count: number;
        pending_buyer_effects_count: number;
        dead_letter_buyer_effects_count: number;
        uncertain_quote_deliveries_count: number;
        uncertain_outbound_mail_intents_count: number;
        pending_approvals_count: number;
        consent_suppressed_people_count: number;
        consent_stopped_cadences_count: number;
        next_scheduled_cadence_at: unknown;
      }>(
        `WITH unacked_claims AS (
           SELECT
             GREATEST(c.claimed_at, COALESCE(reclaim.latest_reclaimed_at, c.claimed_at)) AS effective_claimed_at
           FROM public.crm_cadence_dispatch_claims c
           LEFT JOIN LATERAL (
             SELECT e.occurred_at AS latest_reclaimed_at
             FROM public.crm_audit_events e
             WHERE e.org_id = c.org_id
               AND e.object_slug = 'cadence_run'
               AND e.record_id = c.run_id
               AND e.action = 'cadence_dispatch.reclaimed_for_retry'
               AND (e.field_changes_json ->> 'step_index') = c.step_index::text
             ORDER BY e.occurred_at DESC
             LIMIT 1
           ) reclaim ON true
           WHERE c.receipt_id IS NULL
         )
         SELECT
           (SELECT count(*)::int
            FROM unacked_claims
            WHERE effective_claimed_at > ($1::timestamptz - make_interval(secs => $2::double precision))
           ) AS awaiting_receipt_count,
           (SELECT count(*)::int
            FROM unacked_claims
            WHERE effective_claimed_at <= ($1::timestamptz - make_interval(secs => $2::double precision))
           ) AS unknown_outcome_count,
           (SELECT count(*)::int
            FROM public.crm_cadence_dispatch_claims c
            JOIN public.crm_cadence_runs r
              ON r.org_id = c.org_id AND r.id = c.run_id
            WHERE c.receipt_id IS NOT NULL
              AND NOT starts_with(c.receipt_id, $3)
              AND r.status = 'active'
              AND r.current_step = c.step_index
           ) AS acknowledged_unadvanced_count,
           (SELECT count(*)::int
            FROM public.crm_buyer_effect_outbox
            WHERE status IN ('pending', 'retrying')
           ) AS pending_buyer_effects_count,
           (SELECT count(*)::int
            FROM public.crm_buyer_effect_outbox
            WHERE status = 'dead_letter'
           ) AS dead_letter_buyer_effects_count,
           (SELECT count(*)::int
            FROM public.crm_quotes
            WHERE delivery_status = 'delivery_uncertain'
               OR (delivery_status = 'queued' AND updated_at <= ($1::timestamptz - make_interval(secs => $2::double precision)))
           ) AS uncertain_quote_deliveries_count,
           (SELECT count(*)::int
            FROM public.crm_outbound_mail_intents
            WHERE state = 'delivery_uncertain'
               OR (state = 'dispatching' AND updated_at <= ($1::timestamptz - make_interval(secs => $2::double precision)))
           ) AS uncertain_outbound_mail_intents_count,
           (SELECT count(*)::int
            FROM public.crm_local_warrants
            WHERE status = 'pending' AND expires_at > $1::timestamptz
           ) AS pending_approvals_count,
           (SELECT count(*)::int
            FROM public.crm_people
            WHERE archived_at IS NULL AND consent_state = 'withdrawn'
           ) AS consent_suppressed_people_count,
           (SELECT count(*)::int
            FROM public.crm_cadence_runs
            WHERE status = 'stopped_consent'
           ) AS consent_stopped_cadences_count,
           (SELECT min(next_run_at)
            FROM public.crm_cadence_runs
            WHERE status = 'active'
           ) AS next_scheduled_cadence_at`,
        [nowIso, staleSeconds, CADENCE_DISPATCH_RELEASED_PREFIX],
      );

      const dispatchesRes = await client.query<{
        run_id: string;
        step_index: number;
        transport: 'adapter' | 'sandbox' | 'shadow';
        receipt_id: string | null;
        acknowledged_at: unknown;
        claimed_at: unknown;
        cadence_slug: string;
        run_status: string;
        current_step: number;
        person_id: string;
        mailbox_id: string;
        person_name: string | null;
        person_email: string | null;
        mailbox_email: string | null;
      }>(
        `SELECT
           c.run_id,
           c.step_index,
           c.transport,
           c.receipt_id,
           c.acknowledged_at,
           GREATEST(c.claimed_at, COALESCE(reclaim.latest_reclaimed_at, c.claimed_at)) AS claimed_at,
           r.cadence_slug,
           r.status AS run_status,
           r.current_step,
           r.person_id,
           r.mailbox_id,
           NULLIF(btrim(concat_ws(' ', p.first_name, p.last_name)), '') AS person_name,
           p.primary_email_norm AS person_email,
           mb.email_address AS mailbox_email
         FROM public.crm_cadence_dispatch_claims c
         JOIN public.crm_cadence_runs r
           ON r.org_id = c.org_id AND r.id = c.run_id
         LEFT JOIN LATERAL (
           SELECT e.occurred_at AS latest_reclaimed_at
           FROM public.crm_audit_events e
           WHERE e.org_id = c.org_id
             AND e.object_slug = 'cadence_run'
             AND e.record_id = c.run_id
             AND e.action = 'cadence_dispatch.reclaimed_for_retry'
             AND (e.field_changes_json ->> 'step_index') = c.step_index::text
           ORDER BY e.occurred_at DESC
           LIMIT 1
         ) reclaim ON true
         LEFT JOIN public.crm_people p
           ON p.org_id = r.org_id AND p.id = r.person_id
         LEFT JOIN public.crm_mailboxes mb
           ON mb.org_id = r.org_id AND mb.id = r.mailbox_id
         WHERE c.receipt_id IS NULL
            OR (
              NOT starts_with(c.receipt_id, $2)
              AND r.status = 'active'
              AND r.current_step = c.step_index
            )
         ORDER BY GREATEST(c.claimed_at, COALESCE(reclaim.latest_reclaimed_at, c.claimed_at)) ASC, c.run_id ASC, c.step_index ASC
         LIMIT $1`,
        [limit, CADENCE_DISPATCH_RELEASED_PREFIX],
      );

      const buyerEffectsRes = await client.query<{
        effect_key: string;
        kind: BuyerEffectKind;
        status: Exclude<BuyerEffectStatus, 'completed'>;
        attempts: number;
        lease_id: string | null;
        next_attempt_at: unknown;
        last_error: string | null;
        payload_json: Record<string, unknown> | null;
        step_receipts_json: BuyerEffectStepReceipts | null;
        created_at: unknown;
        updated_at: unknown;
      }>(
        `SELECT
           effect_key,
           kind,
           status,
           attempts,
           lease_id,
           next_attempt_at,
           last_error,
           payload_json,
           step_receipts_json,
           created_at,
           updated_at
         FROM public.crm_buyer_effect_outbox
         WHERE status IN ('pending', 'retrying', 'dead_letter')
         ORDER BY (status = 'dead_letter') DESC, updated_at DESC, effect_key ASC
         LIMIT $1`,
        [limit],
      );

      const uncertainQuotesRes = await client.query<{
        id: string;
        deal_id: string;
        deal_title: string | null;
        version_num: number;
        title: string;
        status: string;
        delivery_status: 'delivery_uncertain' | 'queued';
        recipient_email: string | null;
        total_cents: string | number;
        currency: string;
        delivery_attempts_json: unknown;
        ledger_action_id: string | null;
        rest_idempotency_key: string | null;
        updated_at: unknown;
      }>(
        `SELECT
           q.id,
           q.deal_id,
           d.title AS deal_title,
           q.version_num,
           q.title,
           q.status,
           q.delivery_status,
           q.recipient_email,
           q.total_cents,
           q.currency,
           q.delivery_attempts_json,
           q.ledger_action_id,
           q.rest_idempotency_key,
           q.updated_at
         FROM public.crm_quotes q
         LEFT JOIN public.crm_deals d
           ON d.org_id = q.org_id AND d.id = q.deal_id
         WHERE q.delivery_status = 'delivery_uncertain'
            OR (q.delivery_status = 'queued' AND q.updated_at <= ($2::timestamptz - make_interval(secs => $3::double precision)))
         ORDER BY (q.delivery_status = 'delivery_uncertain') DESC, q.updated_at DESC, q.id ASC
         LIMIT $1`,
        [limit, nowIso, staleSeconds],
      );

      const uncertainOutboundIntentsRes = await client.query<{
        intent_key: string;
        state: 'delivery_uncertain' | 'dispatching';
        transport_provider: string | null;
        mailbox_id: string | null;
        recipient_email: string;
        provider_message_id: string | null;
        last_error: string | null;
        created_at: unknown;
        updated_at: unknown;
      }>(
        `SELECT
           intent_key,
           state,
           transport_provider,
           mailbox_id,
           recipient_email,
           provider_message_id,
           last_error,
           created_at,
           updated_at
         FROM public.crm_outbound_mail_intents
         WHERE state = 'delivery_uncertain'
            OR (state = 'dispatching' AND updated_at <= ($2::timestamptz - make_interval(secs => $3::double precision)))
         ORDER BY (state = 'delivery_uncertain') DESC, updated_at DESC, intent_key ASC
         LIMIT $1`,
        [limit, nowIso, staleSeconds],
      );

      const mailboxesRes = await client.query<{
        id: string;
        owner_id: string;
        email_address: string;
        provider: string;
        connect_binding_ref: string | null;
        status: string;
        cursor_json: unknown;
        updated_at: unknown;
        binding_status: string | null;
        binding_last_error: string | null;
        binding_scopes_json: unknown;
      }>(
        `SELECT
           m.id,
           m.owner_id,
           m.email_address,
           m.provider,
           m.connect_binding_ref,
           m.status,
           m.cursor_json,
           m.updated_at,
           b.status AS binding_status,
           b.last_error AS binding_last_error,
           b.scopes_json AS binding_scopes_json
         FROM public.crm_mailboxes m
         LEFT JOIN public.crm_oauth_sealed_bindings b
           ON b.org_id = m.org_id AND b.binding_ref = m.connect_binding_ref
         ORDER BY m.updated_at DESC, m.id DESC
         LIMIT 200`,
      );

      const approvalsRes = await client.query<{
        action_id: string;
        action: string;
        target: string;
        requested_by: string;
        summary: string | null;
        created_at: unknown;
        expires_at: unknown;
      }>(
        `SELECT
           action_id,
           action,
           target,
           requested_by,
           summary,
           created_at,
           expires_at
         FROM public.crm_local_warrants
         WHERE status = 'pending' AND expires_at > $1::timestamptz
         ORDER BY created_at DESC, id DESC
         LIMIT 50`,
        [nowIso],
      );

      const upcomingRes = await client.query<{
        id: string;
        cadence_slug: string;
        current_step: number;
        total_steps: number;
        next_run_at: unknown;
        person_id: string;
        person_email: string | null;
        mailbox_email: string | null;
      }>(
        `SELECT
           r.id,
           r.cadence_slug,
           r.current_step,
           CASE WHEN jsonb_typeof(r.steps_json) = 'array' THEN jsonb_array_length(r.steps_json) ELSE 0 END AS total_steps,
           r.next_run_at,
           r.person_id,
           p.primary_email_norm AS person_email,
           mb.email_address AS mailbox_email
         FROM public.crm_cadence_runs r
         LEFT JOIN public.crm_people p
           ON p.org_id = r.org_id AND p.id = r.person_id
         LEFT JOIN public.crm_mailboxes mb
           ON mb.org_id = r.org_id AND mb.id = r.mailbox_id
         WHERE r.status = 'active'
         ORDER BY r.next_run_at ASC, r.id ASC
         LIMIT 20`,
      );

      const cadenceDispatches: CadenceDispatchHealthItem[] = dispatchesRes.rows.map((row) => {
        const claimedAtIso = toIso(row.claimed_at);
        const receiptId = row.receipt_id == null ? null : String(row.receipt_id);
        const acknowledgedAtIso = toIsoOrNull(row.acknowledged_at);
        const isAcknowledgedUnadvanced = receiptId !== null && !isReleasedDispatchReceipt(receiptId);
        let status: CadenceDispatchHealthItem['status'];
        let ageSeconds: number;
        if (isAcknowledgedUnadvanced) {
          status = 'acknowledged_unadvanced';
          const refMs = Date.parse(acknowledgedAtIso ?? claimedAtIso);
          ageSeconds = Number.isFinite(refMs) ? Math.floor(Math.max(0, nowMs - refMs) / 1000) : 0;
        } else {
          const classified = classifyCadenceDispatchStatus(claimedAtIso, nowMs, staleClaimMs);
          status = classified.status;
          ageSeconds = classified.ageSeconds;
        }
        return {
          run_id: String(row.run_id),
          step_index: Number(row.step_index),
          cadence_slug: String(row.cadence_slug),
          run_status: String(row.run_status),
          current_step: Number(row.current_step),
          person_id: String(row.person_id),
          person_name: row.person_name ? String(row.person_name) : null,
          person_email: row.person_email ? String(row.person_email) : null,
          mailbox_id: String(row.mailbox_id),
          mailbox_email: row.mailbox_email ? String(row.mailbox_email) : null,
          transport: row.transport,
          status,
          claimed_at: claimedAtIso,
          receipt_id: isAcknowledgedUnadvanced ? receiptId : null,
          acknowledged_at: isAcknowledgedUnadvanced ? acknowledgedAtIso : null,
          age_seconds: ageSeconds,
          recommended_action: buildCadenceRecommendedAction(status),
        };
      });

      const buyerEffects: BuyerEffectHealthItem[] = buyerEffectsRes.rows.map((row) => {
        const nextAttemptAt = toIsoOrNull(row.next_attempt_at);
        const inFlight = Boolean(
          row.lease_id && nextAttemptAt && Number.isFinite(Date.parse(nextAttemptAt)) && Date.parse(nextAttemptAt) > nowMs,
        );
        const payloadObj =
          row.payload_json && typeof row.payload_json === 'object' && !Array.isArray(row.payload_json)
            ? row.payload_json
            : {};
        const lastErrorStr = row.last_error == null ? null : String(row.last_error);
        const deliveryUncertain = Boolean(
          payloadObj.delivery_uncertain === true ||
            (lastErrorStr !== null && lastErrorStr.startsWith('DELIVERY_UNCERTAIN:')),
        );
        const deliveryUncertainProvider =
          typeof payloadObj.delivery_uncertain_provider === 'string' && payloadObj.delivery_uncertain_provider.trim()
            ? payloadObj.delivery_uncertain_provider.trim()
            : null;
        return {
          effect_key: String(row.effect_key),
          kind: row.kind,
          status: row.status,
          attempts: Number(row.attempts ?? 0),
          next_attempt_at: nextAttemptAt,
          last_error: lastErrorStr,
          delivery_uncertain: deliveryUncertain,
          delivery_uncertain_provider: deliveryUncertainProvider,
          step_receipts_json:
            row.step_receipts_json && typeof row.step_receipts_json === 'object'
              ? row.step_receipts_json
              : {},
          in_flight: inFlight,
          created_at: toIso(row.created_at),
          updated_at: toIso(row.updated_at),
          recommended_action: buildBuyerEffectRecommendedAction(row.status, inFlight, deliveryUncertain),
        };
      });

      const uncertainQuoteDeliveries: UncertainQuoteDeliveryHealthItem[] = uncertainQuotesRes.rows.map((row) => {
        const attempts = Array.isArray(row.delivery_attempts_json)
          ? (row.delivery_attempts_json as Array<Record<string, unknown>>)
          : [];
        const lastAttempt = attempts.length > 0 ? attempts[attempts.length - 1] : null;
        const lastError =
          lastAttempt && typeof lastAttempt.error === 'string' && lastAttempt.error.trim()
            ? lastAttempt.error.trim()
            : null;
        const provider =
          lastAttempt && typeof lastAttempt.provider === 'string' && lastAttempt.provider.trim()
            ? lastAttempt.provider.trim()
            : null;
        const lastAttemptAt =
          lastAttempt && typeof lastAttempt.attempted_at === 'string' && lastAttempt.attempted_at.trim()
            ? lastAttempt.attempted_at.trim()
            : null;
        return {
          quote_id: String(row.id),
          deal_id: String(row.deal_id),
          deal_title: row.deal_title ? String(row.deal_title) : null,
          version_num: Number(row.version_num),
          title: String(row.title),
          status: String(row.status),
          delivery_status: row.delivery_status,
          recipient_email: row.recipient_email ? String(row.recipient_email) : null,
          total_cents: Number(row.total_cents),
          currency: String(row.currency),
          provider,
          last_error: lastError,
          last_attempt_at: lastAttemptAt,
          ledger_action_id: row.ledger_action_id ? String(row.ledger_action_id) : null,
          rest_idempotency_key: row.rest_idempotency_key ? String(row.rest_idempotency_key) : null,
          updated_at: toIso(row.updated_at),
          recommended_action:
            row.delivery_status === 'delivery_uncertain'
              ? 'Initial quote proposal outcome is uncertain (non-idempotent mail provider). Check provider/SES logs first: click Confirm sent if delivered, or Release for retry if verified not sent.'
              : 'Initial quote proposal stayed queued past timeout without a receipt. Verify provider/SES logs before confirming sent or releasing for retry.',
        };
      });

      const uncertainOutboundMailIntents: UncertainOutboundMailIntentHealthItem[] =
        uncertainOutboundIntentsRes.rows.map((row) => ({
          intent_key: String(row.intent_key),
          state: row.state,
          transport_provider: row.transport_provider ? String(row.transport_provider) : null,
          mailbox_id: row.mailbox_id ? String(row.mailbox_id) : null,
          recipient_email: String(row.recipient_email),
          provider_message_id: row.provider_message_id ? String(row.provider_message_id) : null,
          last_error: row.last_error ? String(row.last_error) : null,
          created_at: toIso(row.created_at),
          updated_at: toIso(row.updated_at),
          recommended_action:
            row.state === 'delivery_uncertain'
              ? 'Outbound email outcome is uncertain (non-idempotent provider). Check provider/SES logs first: confirm sent if delivered, or release for retry if verified not sent.'
              : 'Outbound email remained in dispatching state past timeout without a provider receipt. Verify provider logs before confirming sent or releasing for retry.',
        }));

      const mailboxes: MailboxHealthItem[] = mailboxesRes.rows
        .map((row) =>
          buildMailboxHealthItem(row, assessSync, {
            now,
            maxStaleMs: opts.maxMailboxSyncStaleMs,
          }),
        )
        .sort((a, b) => Number(a.healthy) - Number(b.healthy) || b.updated_at.localeCompare(a.updated_at));

      const unhealthyMailboxesCount = mailboxes.filter((m) => !m.healthy).length;

      const pendingApprovals: PendingApprovalHealthItem[] = approvalsRes.rows.map((row) => {
        const actionId = String(row.action_id);
        const action = String(row.action);
        return {
          action_id: actionId,
          action,
          tool_name: action,
          target: String(row.target),
          requested_by: String(row.requested_by),
          summary: row.summary == null ? null : String(row.summary),
          created_at: toIso(row.created_at),
          expires_at: toIso(row.expires_at),
          review_url: `/governance?warrant=${encodeURIComponent(actionId)}`,
        };
      });

      const upcomingCadences: UpcomingCadenceItem[] = upcomingRes.rows.map((row) => ({
        id: String(row.id),
        cadence_slug: String(row.cadence_slug),
        current_step: Number(row.current_step),
        total_steps: Number(row.total_steps ?? 0),
        next_run_at: toIso(row.next_run_at),
        person_id: String(row.person_id),
        person_email: row.person_email ? String(row.person_email) : null,
        mailbox_email: row.mailbox_email ? String(row.mailbox_email) : null,
      }));

      const rawSummary = summaryRes.rows[0];
      const summary: DeliveryHealthSummary = {
        awaiting_receipt_count: Number(rawSummary?.awaiting_receipt_count ?? 0),
        unknown_outcome_count: Number(rawSummary?.unknown_outcome_count ?? 0),
        acknowledged_unadvanced_count: Number(rawSummary?.acknowledged_unadvanced_count ?? 0),
        pending_buyer_effects_count: Number(rawSummary?.pending_buyer_effects_count ?? 0),
        dead_letter_buyer_effects_count: Number(rawSummary?.dead_letter_buyer_effects_count ?? 0),
        uncertain_quote_deliveries_count: Number(rawSummary?.uncertain_quote_deliveries_count ?? 0),
        uncertain_outbound_mail_intents_count: Number(rawSummary?.uncertain_outbound_mail_intents_count ?? 0),
        unhealthy_mailboxes_count: unhealthyMailboxesCount,
        pending_approvals_count: Number(rawSummary?.pending_approvals_count ?? 0),
        consent_suppressed_people_count: Number(rawSummary?.consent_suppressed_people_count ?? 0),
        consent_stopped_cadences_count: Number(rawSummary?.consent_stopped_cadences_count ?? 0),
        next_scheduled_cadence_at: toIsoOrNull(rawSummary?.next_scheduled_cadence_at),
      };

      return {
        generated_at: nowIso,
        stale_claim_ms: staleClaimMs,
        summary,
        cadence_dispatches: cadenceDispatches,
        buyer_effects: buyerEffects,
        uncertain_quote_deliveries: uncertainQuoteDeliveries,
        uncertain_outbound_mail_intents: uncertainOutboundMailIntents,
        mailboxes,
        pending_approvals: pendingApprovals,
        upcoming_cadences: upcomingCadences,
      };
    },
    { readOnly: true },
  );
}

export async function resolveCadenceDispatchClaim(
  pool: Pool,
  ctx: ActorContext,
  input: ResolveCadenceDispatchInput,
): Promise<ResolveCadenceDispatchResult> {
  if (!UUID_RE.test(input.runId)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'runId must be a valid UUID');
  }
  if (!Number.isInteger(input.stepIndex) || input.stepIndex < 0) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'stepIndex must be a non-negative integer');
  }
  if (
    input.action !== 'confirm_sent' &&
    input.action !== 'release_for_retry' &&
    input.action !== 'advance_acknowledged'
  ) {
    throw new CrmDomainError(
      422,
      'INVALID_REQUEST',
      "action must be 'confirm_sent', 'release_for_retry', or 'advance_acknowledged'",
    );
  }
  const trimmedReceiptId = typeof input.receiptId === 'string' ? input.receiptId.trim() : '';
  if (trimmedReceiptId.length > 255) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'receipt_id must be at most 255 characters');
  }
  if (trimmedReceiptId && isReleasedDispatchReceipt(trimmedReceiptId)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'receipt_id cannot use the internal release prefix');
  }
  const trimmedNote = typeof input.note === 'string' ? input.note.trim() : '';
  if (trimmedNote.length > 1000) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'note must be at most 1000 characters');
  }
  const actorToken = (input.actorId || ctx.actorId || 'operator')
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 64) || 'operator';

  return withOrgTx(pool, ctx.orgId, async (client) => {
    // Lock crm_cadence_runs before crm_cadence_dispatch_claims to match advanceRepCadenceStep
    // lock acquisition order and avoid AB-BA deadlocks under concurrent worker retries.
    const runRes = await client.query<{
      id: string;
      cadence_slug: string;
      mailbox_id: string;
      person_id: string;
      status: string;
      current_step: number;
      steps_json: unknown;
      next_run_at: unknown;
    }>(
      `SELECT id, cadence_slug, mailbox_id, person_id, status, current_step, steps_json, next_run_at
       FROM public.crm_cadence_runs
       WHERE org_id = $1 AND id = $2::uuid
       FOR UPDATE`,
      [ctx.orgId, input.runId],
    );
    let run = runRes.rows[0] ?? null;

    const claimRes = await client.query<{
      org_id: string;
      run_id: string;
      step_index: number;
      transport: string;
      claimed_at: unknown;
      receipt_id: string | null;
      acknowledged_at: unknown;
    }>(
      `SELECT org_id, run_id, step_index, transport, claimed_at, receipt_id, acknowledged_at
       FROM public.crm_cadence_dispatch_claims
       WHERE org_id = $1 AND run_id = $2::uuid AND step_index = $3
       FOR UPDATE`,
      [ctx.orgId, input.runId, input.stepIndex],
    );
    const claim = claimRes.rows[0];
    if (!claim) {
      throw new CrmDomainError(
        404,
        'CADENCE_DISPATCH_CLAIM_NOT_FOUND',
        `Cadence dispatch claim (${input.runId}, step ${input.stepIndex}) not found`,
      );
    }

    const alreadyReleased = isReleasedDispatchReceipt(claim.receipt_id);
    const alreadyAcknowledged = claim.receipt_id !== null && !alreadyReleased;

    const advanceRunIfOnClaimedStep = async () => {
      if (!run || run.status !== 'active' || Number(run.current_step) !== input.stepIndex) {
        return false;
      }
      const steps = Array.isArray(run.steps_json)
        ? (run.steps_json as Array<{ delay_hours?: unknown }>)
        : [];
      const nextIdx = input.stepIndex + 1;
      const isDone = nextIdx >= steps.length;
      const rawDelay = Number(steps[nextIdx]?.delay_hours ?? 0);
      const nextDelayHours = Number.isFinite(rawDelay) && rawDelay >= 0 ? Math.trunc(rawDelay) : 0;
      const upd = await client.query<{ status: string; current_step: number; next_run_at: unknown }>(
        `UPDATE public.crm_cadence_runs
         SET current_step = $3,
             scheduler_polled_at = NULL,
             status = $4,
             next_run_at = now() + make_interval(hours => $5),
             updated_at = now()
         WHERE org_id = $1 AND id = $2::uuid AND status = 'active' AND current_step = $6
         RETURNING status, current_step, next_run_at`,
        [ctx.orgId, input.runId, nextIdx, isDone ? 'completed' : 'active', nextDelayHours, input.stepIndex],
      );
      if (upd.rows[0]) {
        run = {
          ...run,
          status: upd.rows[0].status,
          current_step: Number(upd.rows[0].current_step),
          next_run_at: upd.rows[0].next_run_at,
        };
        return true;
      }
      return false;
    };

    if (input.action === 'advance_acknowledged') {
      if (!alreadyAcknowledged) {
        throw new CrmDomainError(
          409,
          'CADENCE_DISPATCH_NOT_ACKNOWLEDGED',
          'Cadence dispatch claim does not have a confirmed provider receipt; cannot advance without confirmation',
        );
      }

      const receiptId = String(claim.receipt_id);
      const needsAdvance = Boolean(run && run.status === 'active' && Number(run.current_step) === input.stepIndex);
      let recordedMissingActivity = false;

      if (needsAdvance && run) {
        const existingSyncRes = await client.query<{ id: string }>(
          `SELECT id
           FROM public.crm_mailbox_sync_events
           WHERE org_id = $1 AND mailbox_id = $2::uuid AND external_message_id = $3
           LIMIT 1`,
          [ctx.orgId, run.mailbox_id, receiptId],
        );
        if (existingSyncRes.rows.length === 0) {
          const metaRes = await client.query<{
            mailbox_email: string | null;
            privacy_tier: string | null;
            person_email: string | null;
            company_id: string | null;
          }>(
            `SELECT
               (SELECT email_address FROM public.crm_mailboxes WHERE org_id = $1 AND id = $2::uuid LIMIT 1) AS mailbox_email,
               (SELECT privacy_tier FROM public.crm_mailboxes WHERE org_id = $1 AND id = $2::uuid LIMIT 1) AS privacy_tier,
               (SELECT primary_email_norm FROM public.crm_people WHERE org_id = $1 AND id = $3::uuid LIMIT 1) AS person_email,
               (SELECT company_id FROM public.crm_people WHERE org_id = $1 AND id = $3::uuid LIMIT 1) AS company_id`,
            [ctx.orgId, run.mailbox_id, run.person_id],
          );
          const meta = metaRes.rows[0];
          const mailboxEmail = meta?.mailbox_email?.trim().toLowerCase() ?? null;
          const personEmail = meta?.person_email?.trim().toLowerCase() ?? null;
          if (mailboxEmail && personEmail) {
            const rawTier = String(meta?.privacy_tier ?? 'metadata_only');
            const privacyTier: 'metadata_only' | 'subject_and_metadata' | 'full_content' =
              rawTier === 'full_content' || rawTier === 'subject_and_metadata' ? rawTier : 'metadata_only';
            const visibilityLevel = privacyTier === 'subject_and_metadata' ? 'subject_only' : privacyTier;
            const steps = Array.isArray(run.steps_json)
              ? (run.steps_json as Array<{ subject?: unknown }>)
              : [];
            const rawSubject = readNonEmptyString(steps[input.stepIndex]?.subject);
            const summaryText =
              privacyTier === 'metadata_only'
                ? `Email to ${personEmail} [subject redacted · metadata_only]`
                : `Email to ${personEmail}: ${(rawSubject ?? `${run.cadence_slug} step ${input.stepIndex + 1}`).slice(0, 240)}`;
            const occurredAtIso = toIsoOrNull(claim.acknowledged_at) ?? toIso(claim.claimed_at);

            const actRes = await client.query<{ id: string }>(
              `INSERT INTO public.crm_activities
                 (org_id, object_slug, record_id, kind, summary, body_text, visibility_level, actor_kind, actor_id, occurred_at)
               VALUES ($1, 'person', $2::uuid, 'email', $3, NULL, $4, 'sync', $5, $6::timestamptz)
               RETURNING id`,
              [ctx.orgId, run.person_id, summaryText, visibilityLevel, mailboxEmail, occurredAtIso],
            );
            const activityId = actRes.rows[0]!.id;
            const syncIns = await client.query(
              `INSERT INTO public.crm_mailbox_sync_events
                 (org_id, mailbox_id, external_message_id, direction, counterparty_email_norm, person_id, company_id, activity_id, privacy_tier, occurred_at)
               VALUES ($1, $2::uuid, $3, 'outbound', $4, $5::uuid, $6::uuid, $7::uuid, $8, $9::timestamptz)
               ON CONFLICT (org_id, mailbox_id, external_message_id) DO NOTHING`,
              [
                ctx.orgId,
                run.mailbox_id,
                receiptId,
                personEmail,
                run.person_id,
                meta?.company_id ?? null,
                activityId,
                privacyTier,
                occurredAtIso,
              ],
            );
            if ((syncIns.rowCount ?? 0) === 0) {
              await client.query(`DELETE FROM public.crm_activities WHERE org_id = $1 AND id = $2::uuid`, [
                ctx.orgId,
                activityId,
              ]);
            } else {
              recordedMissingActivity = true;
            }
          }
        }
      }

      const advancedRun = await advanceRunIfOnClaimedStep();
      if (advancedRun) {
        await client.query(
          `INSERT INTO public.crm_audit_events
             (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
           VALUES ($1, 'cadence_run', $2::uuid, 'cadence_dispatch.advanced_acknowledged', $3, $4, $5, $6::jsonb)`,
          [
            ctx.orgId,
            input.runId,
            sanitizeAuditSourceKind(ctx.sourceKind),
            sanitizeAuditActorKind(ctx.actorKind),
            input.actorId || ctx.actorId,
            JSON.stringify({
              step_index: input.stepIndex,
              receipt_id: receiptId,
              note: trimmedNote || null,
              advanced_run: true,
              recorded_missing_activity: recordedMissingActivity,
              run_status: run?.status ?? null,
              current_step: run?.current_step ?? null,
            }),
          ],
        );
      }

      return {
        run_id: input.runId,
        step_index: input.stepIndex,
        action: 'advance_acknowledged',
        receipt_id: receiptId,
        acknowledged_at: toIsoOrNull(claim.acknowledged_at),
        already_resolved: !advancedRun,
        released: false,
        run_status: run ? String(run.status) : null,
        current_step: run ? Number(run.current_step) : null,
        next_run_at: run ? toIsoOrNull(run.next_run_at) : null,
      };
    }

    if (input.action === 'confirm_sent') {
      if (alreadyAcknowledged) {
        await advanceRunIfOnClaimedStep();
        return {
          run_id: input.runId,
          step_index: input.stepIndex,
          action: 'confirm_sent',
          receipt_id: String(claim.receipt_id),
          acknowledged_at: toIsoOrNull(claim.acknowledged_at),
          already_resolved: true,
          released: false,
          run_status: run ? String(run.status) : null,
          current_step: run ? Number(run.current_step) : null,
          next_run_at: run ? toIsoOrNull(run.next_run_at) : null,
        };
      }

      const effectiveReceiptId =
        trimmedReceiptId || `manual_confirmed:${actorToken}:${Date.now()}`.slice(0, 255);
      const ackRes = await client.query<{ receipt_id: string; acknowledged_at: unknown }>(
        `UPDATE public.crm_cadence_dispatch_claims
         SET receipt_id = $4, acknowledged_at = clock_timestamp()
         WHERE org_id = $1 AND run_id = $2::uuid AND step_index = $3
         RETURNING receipt_id, acknowledged_at`,
        [ctx.orgId, input.runId, input.stepIndex, effectiveReceiptId],
      );
      const ack = ackRes.rows[0]!;
      const advancedRun = await advanceRunIfOnClaimedStep();

      await client.query(
        `INSERT INTO public.crm_audit_events
           (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
         VALUES ($1, 'cadence_run', $2::uuid, 'cadence_dispatch.confirmed_sent', $3, $4, $5, $6::jsonb)`,
        [
          ctx.orgId,
          input.runId,
          sanitizeAuditSourceKind(ctx.sourceKind),
          sanitizeAuditActorKind(ctx.actorKind),
          input.actorId || ctx.actorId,
          JSON.stringify({
            step_index: input.stepIndex,
            receipt_id: ack.receipt_id,
            note: trimmedNote || null,
            advanced_run: advancedRun,
            run_status: run?.status ?? null,
            current_step: run?.current_step ?? null,
          }),
        ],
      );

      return {
        run_id: input.runId,
        step_index: input.stepIndex,
        action: 'confirm_sent',
        receipt_id: String(ack.receipt_id),
        acknowledged_at: toIsoOrNull(ack.acknowledged_at),
        already_resolved: false,
        released: false,
        run_status: run ? String(run.status) : null,
        current_step: run ? Number(run.current_step) : null,
        next_run_at: run ? toIsoOrNull(run.next_run_at) : null,
      };
    }

    // action === 'release_for_retry'
    if (alreadyAcknowledged) {
      throw new CrmDomainError(
        409,
        'CADENCE_DISPATCH_ALREADY_ACKNOWLEDGED',
        'Cadence dispatch claim already has a confirmed delivery receipt and cannot be released for retry',
      );
    }

    const scheduleRunDueNow = async () => {
      if (!run || run.status !== 'active') return;
      const upd = await client.query<{ status: string; current_step: number; next_run_at: unknown }>(
        `UPDATE public.crm_cadence_runs
         SET next_run_at = LEAST(next_run_at, now()),
             scheduler_polled_at = NULL,
             updated_at = now()
         WHERE org_id = $1 AND id = $2::uuid AND status = 'active'
         RETURNING status, current_step, next_run_at`,
        [ctx.orgId, input.runId],
      );
      if (upd.rows[0]) {
        run = {
          ...run,
          status: upd.rows[0].status,
          current_step: Number(upd.rows[0].current_step),
          next_run_at: upd.rows[0].next_run_at,
        };
      }
    };

    if (alreadyReleased) {
      await scheduleRunDueNow();
      return {
        run_id: input.runId,
        step_index: input.stepIndex,
        action: 'release_for_retry',
        receipt_id: String(claim.receipt_id),
        acknowledged_at: toIsoOrNull(claim.acknowledged_at),
        already_resolved: true,
        released: true,
        run_status: run ? String(run.status) : null,
        current_step: run ? Number(run.current_step) : null,
        next_run_at: run ? toIsoOrNull(run.next_run_at) : null,
      };
    }

    // crm_app has least-privilege column UPDATE on (receipt_id, acknowledged_at) and no DELETE
    // on crm_cadence_dispatch_claims. Marking the claim with the reserved release prefix lets
    // advanceRepCadenceStep atomically re-claim the same step on retry without weakening grants.
    const releaseMarker = `${CADENCE_DISPATCH_RELEASED_PREFIX}${actorToken}:${Date.now()}`.slice(0, 255);
    const relRes = await client.query<{ receipt_id: string; acknowledged_at: unknown }>(
      `UPDATE public.crm_cadence_dispatch_claims
       SET receipt_id = $4, acknowledged_at = clock_timestamp()
       WHERE org_id = $1 AND run_id = $2::uuid AND step_index = $3 AND receipt_id IS NULL
       RETURNING receipt_id, acknowledged_at`,
      [ctx.orgId, input.runId, input.stepIndex, releaseMarker],
    );
    const rel = relRes.rows[0];
    if (!rel) {
      throw new CrmDomainError(
        409,
        'CADENCE_DISPATCH_ALREADY_ACKNOWLEDGED',
        'Cadence dispatch claim was already resolved concurrently',
      );
    }

    await scheduleRunDueNow();

    await client.query(
      `INSERT INTO public.crm_audit_events
         (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
       VALUES ($1, 'cadence_run', $2::uuid, 'cadence_dispatch.released_for_retry', $3, $4, $5, $6::jsonb)`,
      [
        ctx.orgId,
        input.runId,
        sanitizeAuditSourceKind(ctx.sourceKind),
        sanitizeAuditActorKind(ctx.actorKind),
        input.actorId || ctx.actorId,
        JSON.stringify({
          step_index: input.stepIndex,
          release_marker: rel.receipt_id,
          note: trimmedNote || null,
          run_status: run?.status ?? null,
          current_step: run?.current_step ?? null,
        }),
      ],
    );

    return {
      run_id: input.runId,
      step_index: input.stepIndex,
      action: 'release_for_retry',
      receipt_id: String(rel.receipt_id),
      acknowledged_at: toIsoOrNull(rel.acknowledged_at),
      already_resolved: false,
      released: true,
      run_status: run ? String(run.status) : null,
      current_step: run ? Number(run.current_step) : null,
      next_run_at: run ? toIsoOrNull(run.next_run_at) : null,
    };
  });
}

export async function requeueBuyerEffectForImmediateRetry(
  pool: Pool,
  ctx: ActorContext,
  input: RequeueBuyerEffectInput,
): Promise<RequeueBuyerEffectResult> {
  const effectKey = typeof input.effectKey === 'string' ? input.effectKey.trim() : '';
  if (!effectKey || effectKey.length > 200) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'effectKey must be a non-empty string up to 200 characters');
  }

  return withOrgTx(pool, ctx.orgId, async (client) => {
    const lockRes = await client.query<Record<string, unknown>>(
      `SELECT *,
              (lease_id IS NOT NULL AND next_attempt_at IS NOT NULL AND next_attempt_at > now()) AS is_in_flight
       FROM public.crm_buyer_effect_outbox
       WHERE org_id = $1 AND effect_key = $2
       FOR UPDATE`,
      [ctx.orgId, effectKey],
    );
    const existing = lockRes.rows[0];
    if (!existing) {
      throw new CrmDomainError(404, 'BUYER_EFFECT_NOT_FOUND', `Buyer effect '${effectKey}' not found`);
    }

    const normalizedExisting = normalizeBuyerEffectRow(existing);
    if (normalizedExisting.status === 'completed') {
      return { alreadyCompleted: true, item: normalizedExisting };
    }
    if (existing.is_in_flight === true) {
      throw new CrmDomainError(
        409,
        'BUYER_EFFECT_IN_FLIGHT',
        `Buyer effect '${effectKey}' is currently leased by an active worker attempt`,
      );
    }

    const updRes = await client.query<Record<string, unknown>>(
      `UPDATE public.crm_buyer_effect_outbox
       SET status = 'retrying',
           lease_id = NULL,
           next_attempt_at = now(),
           step_receipts_json = step_receipts_json - 'mail_attempt_started',
           payload_json = payload_json - 'delivery_uncertain' - 'delivery_uncertain_step' - 'delivery_uncertain_provider' - 'delivery_uncertain_at',
           updated_at = now()
       WHERE org_id = $1 AND effect_key = $2
       RETURNING *`,
      [ctx.orgId, effectKey],
    );
    const updated = normalizeBuyerEffectRow(updRes.rows[0]!);

    await client.query(
      `INSERT INTO public.crm_audit_events
         (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
       VALUES ($1, 'buyer_effect_outbox', $2::uuid, 'buyer_effect.requeued_for_retry', $3, $4, $5, $6::jsonb)`,
      [
        ctx.orgId,
        extractAuditRecordUuidFromBuyerEffect(updated),
        sanitizeAuditSourceKind(ctx.sourceKind),
        sanitizeAuditActorKind(ctx.actorKind),
        input.actorId || ctx.actorId,
        JSON.stringify({
          effect_key: effectKey,
          kind: updated.kind,
          previous_status: normalizedExisting.status,
          attempts: updated.attempts,
        }),
      ],
    );

    return { alreadyCompleted: false, item: updated };
  });
}

export async function confirmBuyerEffectMailSent(
  pool: Pool,
  ctx: ActorContext,
  input: ConfirmBuyerEffectMailSentInput,
): Promise<ConfirmBuyerEffectMailSentResult> {
  const effectKey = typeof input.effectKey === 'string' ? input.effectKey.trim() : '';
  if (!effectKey || effectKey.length > 200) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'effectKey must be a non-empty string up to 200 characters');
  }
  const trimmedMsgId = typeof input.providerMessageId === 'string' ? input.providerMessageId.trim() : '';
  if (trimmedMsgId.length > 255) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'provider_message_id must be at most 255 characters');
  }
  const trimmedNote = typeof input.note === 'string' ? input.note.trim() : '';
  if (trimmedNote.length > 1000) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'note must be at most 1000 characters');
  }
  const actorToken =
    (input.actorId || ctx.actorId || 'operator')
      .trim()
      .replace(/[^A-Za-z0-9._-]/g, '_')
      .slice(0, 64) || 'operator';

  return withOrgTx(pool, ctx.orgId, async (client) => {
    const lockRes = await client.query<Record<string, unknown>>(
      `SELECT *,
              (lease_id IS NOT NULL AND next_attempt_at IS NOT NULL AND next_attempt_at > now()) AS is_in_flight
       FROM public.crm_buyer_effect_outbox
       WHERE org_id = $1 AND effect_key = $2
       FOR UPDATE`,
      [ctx.orgId, effectKey],
    );
    const existing = lockRes.rows[0];
    if (!existing) {
      throw new CrmDomainError(404, 'BUYER_EFFECT_NOT_FOUND', `Buyer effect '${effectKey}' not found`);
    }

    const normalizedExisting = normalizeBuyerEffectRow(existing);
    if (normalizedExisting.status === 'completed') {
      return { alreadyCompleted: true, item: normalizedExisting };
    }
    if (existing.is_in_flight === true) {
      throw new CrmDomainError(
        409,
        'BUYER_EFFECT_IN_FLIGHT',
        `Buyer effect '${effectKey}' is currently leased by an active worker attempt`,
      );
    }

    const nowIso = new Date().toISOString();
    const effectiveMessageId = trimmedMsgId || `manual_confirmed:${actorToken}:${Date.now()}`.slice(0, 255);
    const receiptPatch: BuyerEffectStepReceipts = {
      mail_sent: {
        completed_at: nowIso,
        provider: 'manual_confirmed',
        message_id: effectiveMessageId,
        confirmed_by: input.actorId || ctx.actorId,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      },
    };

    const updRes = await client.query<Record<string, unknown>>(
      `UPDATE public.crm_buyer_effect_outbox
       SET status = 'retrying',
           lease_id = NULL,
           next_attempt_at = now(),
           last_error = NULL,
           step_receipts_json = (step_receipts_json - 'mail_attempt_started') || $3::jsonb,
           payload_json = payload_json - 'delivery_uncertain' - 'delivery_uncertain_step' - 'delivery_uncertain_provider' - 'delivery_uncertain_at',
           updated_at = now()
       WHERE org_id = $1 AND effect_key = $2
       RETURNING *`,
      [ctx.orgId, effectKey, JSON.stringify(receiptPatch)],
    );
    const updated = normalizeBuyerEffectRow(updRes.rows[0]!);

    await client.query(
      `INSERT INTO public.crm_audit_events
         (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
       VALUES ($1, 'buyer_effect_outbox', $2::uuid, 'buyer_effect.confirmed_sent', $3, $4, $5, $6::jsonb)`,
      [
        ctx.orgId,
        extractAuditRecordUuidFromBuyerEffect(updated),
        sanitizeAuditSourceKind(ctx.sourceKind),
        sanitizeAuditActorKind(ctx.actorKind),
        input.actorId || ctx.actorId,
        JSON.stringify({
          effect_key: effectKey,
          kind: updated.kind,
          previous_status: normalizedExisting.status,
          provider_message_id: effectiveMessageId,
          note: trimmedNote || null,
        }),
      ],
    );

    return { alreadyCompleted: false, item: updated };
  });
}

export async function confirmQuoteDeliverySent(
  pool: Pool,
  ctx: ActorContext,
  input: ConfirmQuoteDeliverySentInput,
): Promise<QuoteDeliveryReconcileResult> {
  if (!UUID_RE.test(input.quoteId)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'quoteId must be a valid UUID');
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason || reason.length > 1000) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'reason is required and must be at most 1000 characters');
  }
  const trimmedMsgId = typeof input.providerMessageId === 'string' ? input.providerMessageId.trim() : '';
  if (trimmedMsgId.length > 255) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'provider_message_id must be at most 255 characters');
  }
  const actorId = (input.actorId || ctx.actorId || 'operator').trim();
  const actorToken = actorId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'operator';

  return withOrgTx(pool, ctx.orgId, async (client) => {
    const lockRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM public.crm_quotes WHERE org_id = $1 AND id = $2::uuid FOR UPDATE`,
      [ctx.orgId, input.quoteId],
    );
    const existing = lockRes.rows[0];
    if (!existing) {
      throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', `Quote '${input.quoteId}' not found`);
    }
    const deliveryStatus = String(existing.delivery_status ?? '');
    if (deliveryStatus === 'provider_accepted' || deliveryStatus === 'delivered') {
      return {
        already_resolved: true,
        quote: { ...existing, total_cents: Number(existing.total_cents) },
      };
    }
    if (deliveryStatus !== 'delivery_uncertain' && deliveryStatus !== 'queued') {
      throw new CrmDomainError(
        409,
        'QUOTE_DELIVERY_NOT_UNCERTAIN',
        `Quote '${input.quoteId}' delivery status is '${deliveryStatus}' and does not require uncertain-delivery confirmation`,
      );
    }

    const nowIso = new Date().toISOString();
    const effectiveMessageId =
      trimmedMsgId ||
      (typeof existing.provider_message_id === 'string' && existing.provider_message_id.trim()) ||
      `manual_confirmed:${actorToken}:${Date.now()}`.slice(0, 255);
    const currentStatus = String(existing.status ?? 'draft');
    const nextQuoteStatus = isTerminalQuoteStatus(currentStatus) ? currentStatus : 'sent';
    const attempt: QuoteDeliveryAttempt = {
      event_kind: 'operator_confirmed_sent',
      attempted_at: nowIso,
      provider: 'manual_confirmed',
      message_id: effectiveMessageId,
      delivery_status: 'provider_accepted',
      recipient_email: existing.recipient_email ? String(existing.recipient_email) : '',
      buyer_room_url: existing.buyer_room_url ? String(existing.buyer_room_url) : null,
      pdf_url: null,
      error: null,
      ledger_action_id: existing.ledger_action_id ? String(existing.ledger_action_id) : null,
      ledger_receipt_id: existing.ledger_receipt_id ? String(existing.ledger_receipt_id) : null,
      reason,
      actor_id: actorId,
    };

    const updRes = await client.query<Record<string, unknown>>(
      `UPDATE public.crm_quotes
       SET status = $3,
           delivery_status = 'provider_accepted',
           provider_message_id = COALESCE($4, provider_message_id),
           delivery_attempts_json = delivery_attempts_json || jsonb_build_array($5::jsonb),
           updated_at = now()
       WHERE org_id = $1 AND id = $2::uuid
       RETURNING *`,
      [ctx.orgId, input.quoteId, nextQuoteStatus, effectiveMessageId, JSON.stringify(attempt)],
    );
    const updated = { ...updRes.rows[0]!, total_cents: Number(updRes.rows[0]!.total_cents) };

    await client.query(
      `INSERT INTO public.crm_audit_events
         (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
       VALUES ($1, 'quote', $2::uuid, 'quote.delivery_confirmed_sent', $3, $4, $5, $6::jsonb)`,
      [
        ctx.orgId,
        input.quoteId,
        sanitizeAuditSourceKind(ctx.sourceKind),
        sanitizeAuditActorKind(ctx.actorKind),
        actorId,
        JSON.stringify({
          delivery_status: { before: deliveryStatus, after: 'provider_accepted' },
          status: { before: currentStatus, after: nextQuoteStatus },
          provider_message_id: effectiveMessageId,
          reason,
        }),
      ],
    );

    return { already_resolved: false, quote: updated };
  });
}

export async function releaseQuoteDeliveryForRetry(
  pool: Pool,
  ctx: ActorContext,
  input: ReleaseQuoteDeliveryForRetryInput,
): Promise<QuoteDeliveryReconcileResult> {
  if (!UUID_RE.test(input.quoteId)) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'quoteId must be a valid UUID');
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason || reason.length > 1000) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'reason is required and must be at most 1000 characters');
  }
  const actorId = (input.actorId || ctx.actorId || 'operator').trim();

  return withOrgTx(pool, ctx.orgId, async (client) => {
    const lockRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM public.crm_quotes WHERE org_id = $1 AND id = $2::uuid FOR UPDATE`,
      [ctx.orgId, input.quoteId],
    );
    const existing = lockRes.rows[0];
    if (!existing) {
      throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', `Quote '${input.quoteId}' not found`);
    }
    const deliveryStatus = String(existing.delivery_status ?? '');
    if (deliveryStatus === 'provider_accepted' || deliveryStatus === 'delivered') {
      throw new CrmDomainError(
        409,
        'QUOTE_ALREADY_DELIVERED',
        `Quote '${input.quoteId}' is already confirmed delivered ('${deliveryStatus}') and cannot be released for retry`,
      );
    }
    if (deliveryStatus === 'failed') {
      return {
        already_resolved: true,
        quote: { ...existing, total_cents: Number(existing.total_cents) },
      };
    }
    if (deliveryStatus !== 'delivery_uncertain' && deliveryStatus !== 'queued') {
      throw new CrmDomainError(
        409,
        'QUOTE_DELIVERY_NOT_UNCERTAIN',
        `Quote '${input.quoteId}' delivery status is '${deliveryStatus}' and cannot be released for retry`,
      );
    }

    const nowIso = new Date().toISOString();
    const attempt: QuoteDeliveryAttempt = {
      event_kind: 'operator_released_for_retry',
      attempted_at: nowIso,
      provider: 'operator_release',
      message_id: null,
      delivery_status: 'failed',
      recipient_email: existing.recipient_email ? String(existing.recipient_email) : '',
      buyer_room_url: existing.buyer_room_url ? String(existing.buyer_room_url) : null,
      pdf_url: null,
      error: `Operator verified non-delivery and released for retry: ${reason}`,
      ledger_action_id: existing.ledger_action_id ? String(existing.ledger_action_id) : null,
      ledger_receipt_id: null,
      reason,
      actor_id: actorId,
    };

    const updRes = await client.query<Record<string, unknown>>(
      `UPDATE public.crm_quotes
       SET delivery_status = 'failed',
           delivery_attempts_json = delivery_attempts_json || jsonb_build_array($3::jsonb),
           updated_at = now()
       WHERE org_id = $1 AND id = $2::uuid
       RETURNING *`,
      [ctx.orgId, input.quoteId, JSON.stringify(attempt)],
    );
    const updated = { ...updRes.rows[0]!, total_cents: Number(updRes.rows[0]!.total_cents) };

    await client.query(
      `INSERT INTO public.crm_audit_events
         (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
       VALUES ($1, 'quote', $2::uuid, 'quote.delivery_released_for_retry', $3, $4, $5, $6::jsonb)`,
      [
        ctx.orgId,
        input.quoteId,
        sanitizeAuditSourceKind(ctx.sourceKind),
        sanitizeAuditActorKind(ctx.actorKind),
        actorId,
        JSON.stringify({
          delivery_status: { before: deliveryStatus, after: 'failed' },
          reason,
        }),
      ],
    );

    return { already_resolved: false, quote: updated };
  });
}
