import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { withOrgReadQuery, withOrgTx, withOrgWriteQuery } from './pool.js';
import { CrmDomainError } from './repository.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_AUDIT_ACTOR_KINDS = new Set(['person', 'agent', 'flow', 'sync']);
const VALID_AUDIT_SOURCE_KINDS = new Set(['ui', 'api', 'agent', 'flow', 'sync', 'bulk', 'cli']);
export const OUTBOUND_RESEND_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export interface OutboundMailAttemptMeta {
  provider: string;
  from_address?: string | null;
  operation_key?: string | null;
  request_digest?: string | null;
  first_dispatched_at?: string | null;
  idempotency_expires_at?: string | null;
  supports_provider_idempotency?: boolean;
  state?: 'dispatched_unresolved' | 'cleared_definite_pre_send_failure' | 'completed';
  had_ambiguous_failure?: boolean;
  cleared_definite_pre_send_failure?: boolean;
  started_at?: string;
  completed_at?: string;
}

export interface OutboundMailAttemptCurrentContext {
  provider: string;
  supportsProviderIdempotency?: boolean | null;
  fromAddress?: string | null;
  operationKey?: string | null;
  requestDigest?: string | null;
}

export type OutboundMailAttemptRetrySafety =
  | {
      allowRetry: true;
      reuseOriginalDispatchAt: string | null;
      priorIdempotencyExpiresAt: string | null;
    }
  | {
      allowRetry: false;
      reason:
        | 'prior_provider_non_idempotent'
        | 'current_provider_non_idempotent'
        | 'provider_changed'
        | 'from_address_changed'
        | 'operation_key_changed'
        | 'request_digest_changed'
        | 'idempotency_window_expired';
      priorProvider: string | null;
      message: string;
    };

export function outboundProviderSupportsIdempotency(
  provider: string | null | undefined,
  explicitFlag?: boolean | null,
): boolean {
  if (typeof explicitFlag === 'boolean') return explicitFlag;
  const normalized = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  return normalized === 'resend' || normalized === 'sandbox' || normalized === 'shadow_sink';
}

export function computeOutboundIdempotencyExpiresAt(
  provider: string | null | undefined,
  firstDispatchedAtIso: string,
  supportsProviderIdempotency: boolean,
): string | null {
  if (!supportsProviderIdempotency) return null;
  const normalized = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  if (normalized !== 'resend') return null;
  const firstMs = Date.parse(firstDispatchedAtIso);
  if (!Number.isFinite(firstMs)) return null;
  return new Date(firstMs + OUTBOUND_RESEND_IDEMPOTENCY_TTL_MS).toISOString();
}

function normLower(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

function normRaw(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function evaluateOutboundMailAttemptRetrySafety(
  prior: OutboundMailAttemptMeta | Record<string, unknown> | null | undefined,
  current: OutboundMailAttemptCurrentContext,
  nowMs: number = Date.now(),
): OutboundMailAttemptRetrySafety {
  if (!prior || typeof prior !== 'object') {
    return { allowRetry: true, reuseOriginalDispatchAt: null, priorIdempotencyExpiresAt: null };
  }
  const rec = prior as OutboundMailAttemptMeta;
  if (
    rec.cleared_definite_pre_send_failure === true ||
    rec.state === 'cleared_definite_pre_send_failure' ||
    rec.state === 'completed'
  ) {
    return { allowRetry: true, reuseOriginalDispatchAt: null, priorIdempotencyExpiresAt: null };
  }

  const priorProvider = normLower(rec.provider);
  const currentProvider = normLower(current.provider) ?? 'unknown';
  const priorSupportsIdem =
    typeof rec.supports_provider_idempotency === 'boolean'
      ? rec.supports_provider_idempotency
      : outboundProviderSupportsIdempotency(priorProvider);
  const currentSupportsIdem = outboundProviderSupportsIdempotency(
    currentProvider,
    current.supportsProviderIdempotency,
  );

  if (!priorSupportsIdem) {
    return {
      allowRetry: false,
      reason: 'prior_provider_non_idempotent',
      priorProvider,
      message: `prior non-idempotent mail dispatch via ${priorProvider ?? 'unknown'} exited before receipt was recorded (current provider: ${currentProvider}); reconcile provider logs before retrying`,
    };
  }
  if (!currentSupportsIdem) {
    return {
      allowRetry: false,
      reason: 'current_provider_non_idempotent',
      priorProvider,
      message: `cannot retry unresolved mail dispatch from ${priorProvider ?? 'unknown'} onto non-idempotent provider ${currentProvider}; reconcile provider logs before retrying`,
    };
  }
  if (!priorProvider || priorProvider !== currentProvider) {
    return {
      allowRetry: false,
      reason: 'provider_changed',
      priorProvider,
      message: `mail transport provider changed from ${priorProvider ?? 'unknown'} to ${currentProvider} while a prior dispatch was unresolved; reconcile provider logs before retrying`,
    };
  }

  const priorFrom = normLower(rec.from_address);
  const currentFrom = normLower(current.fromAddress);
  if (priorFrom && currentFrom && priorFrom !== currentFrom) {
    return {
      allowRetry: false,
      reason: 'from_address_changed',
      priorProvider,
      message: `mail sender address changed from ${priorFrom} to ${currentFrom} while a prior dispatch via ${priorProvider} was unresolved; reconcile provider logs before retrying`,
    };
  }

  const priorOpKey = normRaw(rec.operation_key);
  const currentOpKey = normRaw(current.operationKey);
  if (priorOpKey && currentOpKey && priorOpKey !== currentOpKey) {
    return {
      allowRetry: false,
      reason: 'operation_key_changed',
      priorProvider,
      message: `mail operation key changed while a prior dispatch via ${priorProvider} was unresolved; reconcile provider logs before retrying`,
    };
  }

  const priorDigest = normLower(rec.request_digest);
  const currentDigest = normLower(current.requestDigest);
  if (priorDigest && currentDigest && priorDigest !== currentDigest) {
    return {
      allowRetry: false,
      reason: 'request_digest_changed',
      priorProvider,
      message: `mail request payload changed while a prior dispatch via ${priorProvider} was unresolved; reconcile provider logs before retrying`,
    };
  }

  const firstDispatchedAt =
    normRaw(rec.first_dispatched_at) ?? normRaw(rec.started_at) ?? normRaw(rec.completed_at);
  const expiresAt =
    typeof rec.idempotency_expires_at === 'string' && rec.idempotency_expires_at.trim()
      ? rec.idempotency_expires_at.trim()
      : priorProvider === 'resend' && firstDispatchedAt
        ? computeOutboundIdempotencyExpiresAt(priorProvider, firstDispatchedAt, true)
        : null;

  if (priorProvider === 'resend' && expiresAt === null) {
    return {
      allowRetry: false,
      reason: 'idempotency_window_expired',
      priorProvider,
      message: `prior Resend dispatch is missing first_dispatched_at / idempotency_expires_at metadata; failing closed so expired 24h idempotency keys cannot duplicate mail`,
    };
  }

  if (expiresAt !== null) {
    const expiresMs = Date.parse(expiresAt);
    if (!Number.isFinite(expiresMs) || nowMs >= expiresMs) {
      return {
        allowRetry: false,
        reason: 'idempotency_window_expired',
        priorProvider,
        message: `provider idempotency window for ${priorProvider} expired at ${expiresAt}; reconcile provider logs before retrying`,
      };
    }
  }

  return {
    allowRetry: true,
    reuseOriginalDispatchAt: firstDispatchedAt,
    priorIdempotencyExpiresAt: expiresAt,
  };
}

export type OutboundMailIntentState =
  | 'prepared'
  | 'dispatching'
  | 'provider_accepted'
  | 'completed'
  | 'delivery_uncertain'
  | 'failed';

export interface OutboundMailIntentContext {
  pool: Pool;
  orgId: string;
}

export interface OutboundMailIntentRow {
  org_id: string;
  intent_key: string;
  request_digest: string;
  state: OutboundMailIntentState;
  transport_provider: string | null;
  mailbox_id: string | null;
  recipient_email: string;
  provider_message_id: string | null;
  activity_id: string | null;
  simulated: boolean;
  response_json: Record<string, unknown> | null;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface BeginOutboundMailIntentInput {
  intentKey: string;
  requestDigest: string;
  recipientEmail: string;
  mailboxId?: string | null;
  transportProvider?: string | null;
  fromAddress?: string | null;
  operationKey?: string | null;
  supportsProviderIdempotency?: boolean | null;
  now?: Date;
}

export type BeginOutboundMailIntentResult =
  | { kind: 'dispatch'; intent: OutboundMailIntentRow }
  | { kind: 'resume_after_accept'; intent: OutboundMailIntentRow }
  | { kind: 'completed'; intent: OutboundMailIntentRow }
  | { kind: 'delivery_uncertain'; intent: OutboundMailIntentRow }
  | { kind: 'conflict'; intent: OutboundMailIntentRow };

const DIGEST_RE = /^[0-9a-f]{64}$/;

function normalizeIntentKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) {
    throw new Error('Invalid outbound mail intentKey');
  }
  return trimmed;
}

function normalizeDigest(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!DIGEST_RE.test(trimmed)) {
    throw new Error('Invalid outbound mail requestDigest (expected 64-char sha256 hex)');
  }
  return trimmed;
}

function normalizeRecipient(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 320) {
    throw new Error('Invalid outbound mail recipientEmail');
  }
  return trimmed;
}

function trimNullable(raw: string | null | undefined, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

/**
 * Atomically claims or inspects a durable outbound email intent under FOR UPDATE.
 *
 * State machine:
 *   prepared -> dispatching -> provider_accepted -> completed
 *                           -> delivery_uncertain
 *                           -> failed (retryable only before provider acceptance)
 */
export async function beginOutboundMailIntent(
  ctx: OutboundMailIntentContext,
  input: BeginOutboundMailIntentInput,
): Promise<BeginOutboundMailIntentResult> {
  const intentKey = normalizeIntentKey(input.intentKey);
  const requestDigest = normalizeDigest(input.requestDigest);
  const recipientEmail = normalizeRecipient(input.recipientEmail);
  const mailboxId = input.mailboxId?.trim() || null;
  const transportProvider = trimNullable(input.transportProvider, 64);
  const fromAddress = trimNullable(input.fromAddress, 320);
  const operationKey = trimNullable(input.operationKey, 256) ?? intentKey;
  const nowDate = input.now ?? new Date();
  const nowIso = nowDate.toISOString();
  const nowMs = nowDate.getTime();
  const currentSupportsIdem = outboundProviderSupportsIdempotency(
    transportProvider,
    input.supportsProviderIdempotency,
  );

  return withOrgTx(ctx.pool, ctx.orgId, async (client) => {
    await client.query(
      `INSERT INTO public.crm_outbound_mail_intents (
         org_id,
         intent_key,
         request_digest,
         state,
         transport_provider,
         mailbox_id,
         recipient_email
       )
       VALUES ($1, $2, $3, 'prepared', $4, $5::uuid, $6)
       ON CONFLICT (org_id, intent_key) DO NOTHING`,
      [ctx.orgId, intentKey, requestDigest, transportProvider, mailboxId, recipientEmail],
    );

    const lockedRes = await client.query<OutboundMailIntentRow>(
      `SELECT *
       FROM public.crm_outbound_mail_intents
       WHERE org_id = $1 AND intent_key = $2
       FOR UPDATE`,
      [ctx.orgId, intentKey],
    );
    const row = lockedRes.rows[0]!;

    if (row.request_digest !== requestDigest) {
      return { kind: 'conflict', intent: row };
    }
    if (row.state === 'completed') {
      return { kind: 'completed', intent: row };
    }
    if (row.state === 'provider_accepted') {
      return { kind: 'resume_after_accept', intent: row };
    }
    if (row.state === 'dispatching' || row.state === 'delivery_uncertain') {
      return { kind: 'delivery_uncertain', intent: row };
    }

    const existingResp =
      row.response_json && typeof row.response_json === 'object' && !Array.isArray(row.response_json)
        ? row.response_json
        : {};
    const existingAttempt =
      existingResp._mail_attempt && typeof existingResp._mail_attempt === 'object'
        ? (existingResp._mail_attempt as OutboundMailAttemptMeta)
        : null;

    let firstDispatchedAt = nowIso;
    let idempotencyExpiresAt = computeOutboundIdempotencyExpiresAt(
      transportProvider,
      nowIso,
      currentSupportsIdem,
    );
    let hadAmbiguousFailure = false;

    if (row.state === 'failed' && existingAttempt) {
      const retrySafety = evaluateOutboundMailAttemptRetrySafety(
        existingAttempt,
        {
          provider: transportProvider ?? row.transport_provider ?? 'unknown',
          supportsProviderIdempotency: currentSupportsIdem,
          fromAddress,
          operationKey,
          requestDigest,
        },
        nowMs,
      );
      if (!retrySafety.allowRetry) {
        const uncertainRes = await client.query<OutboundMailIntentRow>(
          `UPDATE public.crm_outbound_mail_intents
           SET state = 'delivery_uncertain',
               last_error = $3,
               updated_at = now()
           WHERE org_id = $1 AND intent_key = $2
           RETURNING *`,
          [ctx.orgId, intentKey, `DELIVERY_UNCERTAIN: ${retrySafety.message}`.slice(0, 2000)],
        );
        return { kind: 'delivery_uncertain', intent: uncertainRes.rows[0] ?? row };
      }
      if (retrySafety.reuseOriginalDispatchAt) {
        firstDispatchedAt = retrySafety.reuseOriginalDispatchAt;
        idempotencyExpiresAt =
          retrySafety.priorIdempotencyExpiresAt ??
          computeOutboundIdempotencyExpiresAt(transportProvider, firstDispatchedAt, currentSupportsIdem);
      }
      if (
        existingAttempt.had_ambiguous_failure ||
        retrySafety.reuseOriginalDispatchAt !== null ||
        (existingAttempt.state !== 'cleared_definite_pre_send_failure' &&
          existingAttempt.state !== 'completed' &&
          existingAttempt.cleared_definite_pre_send_failure !== true)
      ) {
        hadAmbiguousFailure = true;
      }
    }

    const nextAttempt: OutboundMailAttemptMeta = {
      provider: transportProvider ?? row.transport_provider ?? 'unknown',
      from_address: fromAddress,
      operation_key: operationKey,
      request_digest: requestDigest,
      first_dispatched_at: firstDispatchedAt,
      idempotency_expires_at: idempotencyExpiresAt,
      supports_provider_idempotency: currentSupportsIdem,
      state: 'dispatched_unresolved',
      ...(hadAmbiguousFailure ? { had_ambiguous_failure: true } : {}),
      started_at: nowIso,
    };
    const nextResponseJson = {
      ...existingResp,
      _mail_attempt: nextAttempt,
    };

    // state is 'prepared' or retry-safe 'failed': transition to 'dispatching' with attempt ledger
    const updatedRes = await client.query<OutboundMailIntentRow>(
      `UPDATE public.crm_outbound_mail_intents
       SET state = 'dispatching',
           transport_provider = COALESCE($3, transport_provider),
           mailbox_id = COALESCE($4::uuid, mailbox_id),
           response_json = $5::jsonb,
           last_error = NULL,
           updated_at = now()
       WHERE org_id = $1
         AND intent_key = $2
         AND state IN ('prepared', 'failed')
       RETURNING *`,
      [ctx.orgId, intentKey, transportProvider, mailboxId, JSON.stringify(nextResponseJson)],
    );
    return { kind: 'dispatch', intent: updatedRes.rows[0] ?? row };
  });
}

export async function markOutboundMailIntentAccepted(
  ctx: OutboundMailIntentContext,
  input: {
    intentKey: string;
    transportProvider: string;
    providerMessageId: string;
    simulated: boolean;
    mailboxId?: string | null;
    acceptedMetadata?: Record<string, unknown> | null;
  },
): Promise<OutboundMailIntentRow> {
  const intentKey = normalizeIntentKey(input.intentKey);
  const transportProvider = trimNullable(input.transportProvider, 64);
  const providerMessageId = trimNullable(input.providerMessageId, 512);
  const mailboxId = input.mailboxId?.trim() || null;

  const res = await withOrgWriteQuery<OutboundMailIntentRow>(
    ctx.pool,
    ctx.orgId,
    `UPDATE public.crm_outbound_mail_intents
     SET state = 'provider_accepted',
         transport_provider = COALESCE($3, transport_provider),
         mailbox_id = COALESCE($4::uuid, mailbox_id),
         provider_message_id = $5,
         simulated = $6,
         response_json = COALESCE($7::jsonb, response_json),
         last_error = NULL,
         updated_at = now()
     WHERE org_id = $1
       AND intent_key = $2
       AND state = 'dispatching'
     RETURNING *`,
    [
      ctx.orgId,
      intentKey,
      transportProvider,
      mailboxId,
      providerMessageId,
      Boolean(input.simulated),
      input.acceptedMetadata ? JSON.stringify(input.acceptedMetadata) : null,
    ],
  );
  const row = res.rows[0];
  if (!row) {
    throw new Error(`Outbound mail intent '${intentKey}' could not transition to provider_accepted`);
  }
  return row;
}

export async function completeOutboundMailIntent(
  ctx: OutboundMailIntentContext,
  input: {
    intentKey: string;
    activityId?: string | null;
    responseJson: Record<string, unknown>;
  },
): Promise<OutboundMailIntentRow> {
  const intentKey = normalizeIntentKey(input.intentKey);
  const activityId = input.activityId?.trim() || null;

  const res = await withOrgWriteQuery<OutboundMailIntentRow>(
    ctx.pool,
    ctx.orgId,
    `UPDATE public.crm_outbound_mail_intents
     SET state = 'completed',
         activity_id = COALESCE($3::uuid, activity_id),
         response_json = $4::jsonb,
         last_error = NULL,
         updated_at = now()
     WHERE org_id = $1
       AND intent_key = $2
       AND state IN ('provider_accepted', 'completed')
     RETURNING *`,
    [ctx.orgId, intentKey, activityId, JSON.stringify(input.responseJson)],
  );
  const row = res.rows[0];
  if (!row) {
    throw new Error(`Outbound mail intent '${intentKey}' could not transition to completed`);
  }
  return row;
}

export async function markOutboundMailIntentUncertain(
  ctx: OutboundMailIntentContext,
  input: {
    intentKey: string;
    error: string;
    transportProvider?: string | null;
    providerMessageId?: string | null;
  },
): Promise<OutboundMailIntentRow | null> {
  const intentKey = normalizeIntentKey(input.intentKey);
  const lastError = trimNullable(input.error, 2000) ?? 'Outbound mail delivery status is uncertain';
  const transportProvider = trimNullable(input.transportProvider, 64);
  const providerMessageId = trimNullable(input.providerMessageId, 512);

  const res = await withOrgWriteQuery<OutboundMailIntentRow>(
    ctx.pool,
    ctx.orgId,
    `UPDATE public.crm_outbound_mail_intents
     SET state = 'delivery_uncertain',
         transport_provider = COALESCE($3, transport_provider),
         provider_message_id = COALESCE($4, provider_message_id),
         last_error = $5,
         updated_at = now()
     WHERE org_id = $1
       AND intent_key = $2
       AND state IN ('prepared', 'dispatching', 'delivery_uncertain')
     RETURNING *`,
    [ctx.orgId, intentKey, transportProvider, providerMessageId, lastError],
  );
  return res.rows[0] ?? null;
}

export async function markOutboundMailIntentFailed(
  ctx: OutboundMailIntentContext,
  input: {
    intentKey: string;
    error: string;
    transportProvider?: string | null;
    definitePreSendFailure?: boolean;
  },
): Promise<OutboundMailIntentRow | null> {
  const intentKey = normalizeIntentKey(input.intentKey);
  const lastError = trimNullable(input.error, 2000) ?? 'Outbound mail send failed before provider acceptance';
  const transportProvider = trimNullable(input.transportProvider, 64);
  const definitePreSendFailure = input.definitePreSendFailure !== false;

  return withOrgTx(ctx.pool, ctx.orgId, async (client) => {
    const lockRes = await client.query<OutboundMailIntentRow>(
      `SELECT *
       FROM public.crm_outbound_mail_intents
       WHERE org_id = $1
         AND intent_key = $2
         AND state IN ('prepared', 'dispatching')
       FOR UPDATE`,
      [ctx.orgId, intentKey],
    );
    const existing = lockRes.rows[0];
    if (!existing) return null;

    const existingResp =
      existing.response_json &&
      typeof existing.response_json === 'object' &&
      !Array.isArray(existing.response_json)
        ? existing.response_json
        : {};
    const priorAttempt =
      existingResp._mail_attempt && typeof existingResp._mail_attempt === 'object'
        ? (existingResp._mail_attempt as OutboundMailAttemptMeta)
        : null;
    const hadEarlierAmbiguous = Boolean(priorAttempt?.had_ambiguous_failure);
    const updatedAttempt: OutboundMailAttemptMeta | null = priorAttempt
      ? definitePreSendFailure && !hadEarlierAmbiguous
        ? {
            ...priorAttempt,
            state: 'cleared_definite_pre_send_failure',
            cleared_definite_pre_send_failure: true,
            completed_at: new Date().toISOString(),
          }
        : {
            ...priorAttempt,
            state: 'dispatched_unresolved',
            had_ambiguous_failure: true,
          }
      : null;
    const nextResp = updatedAttempt ? { ...existingResp, _mail_attempt: updatedAttempt } : existingResp;

    const res = await client.query<OutboundMailIntentRow>(
      `UPDATE public.crm_outbound_mail_intents
       SET state = 'failed',
           transport_provider = COALESCE($3, transport_provider),
           response_json = $5::jsonb,
           last_error = $4,
           updated_at = now()
       WHERE org_id = $1
         AND intent_key = $2
         AND state IN ('prepared', 'dispatching')
       RETURNING *`,
      [ctx.orgId, intentKey, transportProvider, lastError, JSON.stringify(nextResp)],
    );
    return res.rows[0] ?? null;
  });
}

export async function getOutboundMailIntent(
  ctx: OutboundMailIntentContext,
  intentKey: string,
): Promise<OutboundMailIntentRow | null> {
  const normalized = normalizeIntentKey(intentKey);
  const res = await withOrgReadQuery<OutboundMailIntentRow>(
    ctx.pool,
    ctx.orgId,
    `SELECT *
     FROM public.crm_outbound_mail_intents
     WHERE org_id = $1 AND intent_key = $2
     LIMIT 1`,
    [ctx.orgId, normalized],
  );
  return res.rows[0] ?? null;
}

export interface ConfirmOutboundMailIntentDeliveredInput {
  intentKey: string;
  providerMessageId?: string | null;
  reason: string;
  actorId: string;
  sourceKind?: string;
  actorKind?: string;
}

export interface ReleaseOutboundMailIntentForRetryInput {
  intentKey: string;
  reason: string;
  actorId: string;
  sourceKind?: string;
  actorKind?: string;
}

export interface OutboundMailIntentReconcileResult {
  already_resolved: boolean;
  intent: OutboundMailIntentRow;
}

function extractRestIdempotencyKeyFromIntentKey(intentKey: string): string | null {
  if (intentKey.startsWith('compose:') && !intentKey.startsWith('compose:sha256:')) {
    const raw = intentKey.slice('compose:'.length).trim();
    return raw.length > 0 && raw.length <= 128 ? raw : null;
  }
  return null;
}

function extractAuditUuidFromIntent(row: OutboundMailIntentRow): string {
  const resp =
    row.response_json && typeof row.response_json === 'object' && !Array.isArray(row.response_json)
      ? row.response_json
      : null;
  for (const candidate of [row.activity_id, resp?.record_id, row.mailbox_id]) {
    if (typeof candidate === 'string' && UUID_RE.test(candidate)) {
      return candidate;
    }
  }
  return randomUUID();
}

function sanitizeSourceKind(raw?: string): string {
  return raw && VALID_AUDIT_SOURCE_KINDS.has(raw) ? raw : 'api';
}

function sanitizeActorKind(raw?: string): string {
  return raw && VALID_AUDIT_ACTOR_KINDS.has(raw) ? raw : 'person';
}

/**
 * Operator reconciliation: confirms that an uncertain outbound email intent was delivered
 * according to provider logs, transitioning the intent to `'completed'` so retries replay
 * cleanly without re-sending.
 */
export async function confirmOutboundMailIntentDelivered(
  ctx: OutboundMailIntentContext,
  input: ConfirmOutboundMailIntentDeliveredInput,
): Promise<OutboundMailIntentReconcileResult> {
  const intentKey = normalizeIntentKey(input.intentKey);
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason || reason.length > 1000) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'reason is required and must be at most 1000 characters');
  }
  const trimmedMsgId = typeof input.providerMessageId === 'string' ? input.providerMessageId.trim() : '';
  if (trimmedMsgId.length > 512) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'provider_message_id must be at most 512 characters');
  }
  const actorId = (input.actorId || 'operator').trim();
  const actorToken = actorId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'operator';

  return withOrgTx(ctx.pool, ctx.orgId, async (client) => {
    const lockRes = await client.query<OutboundMailIntentRow>(
      `SELECT *
       FROM public.crm_outbound_mail_intents
       WHERE org_id = $1 AND intent_key = $2
       FOR UPDATE`,
      [ctx.orgId, intentKey],
    );
    const existing = lockRes.rows[0];
    if (!existing) {
      throw new CrmDomainError(
        404,
        'OUTBOUND_MAIL_INTENT_NOT_FOUND',
        `Outbound mail intent '${intentKey}' not found`,
      );
    }
    if (existing.state === 'completed') {
      return { already_resolved: true, intent: existing };
    }
    if (
      existing.state !== 'delivery_uncertain' &&
      existing.state !== 'dispatching' &&
      existing.state !== 'provider_accepted'
    ) {
      throw new CrmDomainError(
        409,
        'OUTBOUND_MAIL_INTENT_NOT_UNCERTAIN',
        `Outbound mail intent '${intentKey}' is in state '${existing.state}' and does not require delivery confirmation`,
      );
    }

    const nowIso = new Date().toISOString();
    const effectiveMessageId =
      trimmedMsgId ||
      existing.provider_message_id ||
      `manual_confirmed:${actorToken}:${Date.now()}`.slice(0, 512);
    const existingResp =
      existing.response_json &&
      typeof existing.response_json === 'object' &&
      !Array.isArray(existing.response_json)
        ? existing.response_json
        : {};
    const mergedResponse: Record<string, unknown> = {
      ok: true,
      provider: existing.transport_provider ?? 'unknown',
      transport_provider: existing.transport_provider ?? 'unknown',
      mailbox_id: existing.mailbox_id,
      providerMessageId: effectiveMessageId,
      simulated: Boolean(existing.simulated),
      delivery_status: 'provider_accepted',
      reconciled: true,
      ...existingResp,
      operator_reconciliation: {
        action: 'confirm_sent',
        actor_id: actorId,
        reason,
        provider_message_id: effectiveMessageId,
        previous_state: existing.state,
        reconciled_at: nowIso,
      },
    };

    const updRes = await client.query<OutboundMailIntentRow>(
      `UPDATE public.crm_outbound_mail_intents
       SET state = 'completed',
           provider_message_id = $3,
           response_json = $4::jsonb,
           last_error = NULL,
           updated_at = now()
       WHERE org_id = $1 AND intent_key = $2
       RETURNING *`,
      [ctx.orgId, intentKey, effectiveMessageId, JSON.stringify(mergedResponse)],
    );
    const updated = updRes.rows[0]!;

    const restKey = extractRestIdempotencyKeyFromIntentKey(intentKey);
    if (restKey) {
      await client.query(
        `DELETE FROM public.crm_rest_idempotency_keys
         WHERE org_id = $1
           AND idempotency_key = $2
           AND actor_scope LIKE '%:POST:/v1/objects/%/compose-email'
           AND (state <> 'completed' OR status_code >= 400)`,
        [ctx.orgId, restKey],
      );
    }

    await client.query(
      `INSERT INTO public.crm_audit_events
         (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
       VALUES ($1, 'outbound_mail_intent', $2::uuid, 'outbound_mail_intent.confirmed_sent', $3, $4, $5, $6::jsonb)`,
      [
        ctx.orgId,
        extractAuditUuidFromIntent(updated),
        sanitizeSourceKind(input.sourceKind),
        sanitizeActorKind(input.actorKind),
        actorId,
        JSON.stringify({
          intent_key: intentKey,
          state: { before: existing.state, after: 'completed' },
          transport_provider: updated.transport_provider,
          provider_message_id: effectiveMessageId,
          recipient_email: updated.recipient_email,
          reason,
        }),
      ],
    );

    return { already_resolved: false, intent: updated };
  });
}

/**
 * Operator reconciliation: after verifying in provider logs that an uncertain outbound email
 * was NOT sent, explicitly releases the intent to `'failed'` so a subsequent retry with the
 * same Idempotency-Key can safely dispatch.
 */
export async function releaseOutboundMailIntentForRetry(
  ctx: OutboundMailIntentContext,
  input: ReleaseOutboundMailIntentForRetryInput,
): Promise<OutboundMailIntentReconcileResult> {
  const intentKey = normalizeIntentKey(input.intentKey);
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  if (!reason || reason.length > 1000) {
    throw new CrmDomainError(422, 'INVALID_REQUEST', 'reason is required and must be at most 1000 characters');
  }
  const actorId = (input.actorId || 'operator').trim();

  return withOrgTx(ctx.pool, ctx.orgId, async (client) => {
    const lockRes = await client.query<OutboundMailIntentRow>(
      `SELECT *
       FROM public.crm_outbound_mail_intents
       WHERE org_id = $1 AND intent_key = $2
       FOR UPDATE`,
      [ctx.orgId, intentKey],
    );
    const existing = lockRes.rows[0];
    if (!existing) {
      throw new CrmDomainError(
        404,
        'OUTBOUND_MAIL_INTENT_NOT_FOUND',
        `Outbound mail intent '${intentKey}' not found`,
      );
    }
    if (existing.state === 'completed' || existing.state === 'provider_accepted') {
      throw new CrmDomainError(
        409,
        'OUTBOUND_MAIL_INTENT_ALREADY_DELIVERED',
        `Outbound mail intent '${intentKey}' is already '${existing.state}' and cannot be released for retry`,
      );
    }
    if (existing.state === 'failed') {
      return { already_resolved: true, intent: existing };
    }
    if (existing.state !== 'delivery_uncertain' && existing.state !== 'dispatching') {
      throw new CrmDomainError(
        409,
        'OUTBOUND_MAIL_INTENT_NOT_UNCERTAIN',
        `Outbound mail intent '${intentKey}' is in state '${existing.state}' and cannot be released for retry`,
      );
    }

    const nowIso = new Date().toISOString();
    const existingResp =
      existing.response_json &&
      typeof existing.response_json === 'object' &&
      !Array.isArray(existing.response_json)
        ? existing.response_json
        : {};
    const existingAttempt =
      existingResp._mail_attempt && typeof existingResp._mail_attempt === 'object'
        ? (existingResp._mail_attempt as OutboundMailAttemptMeta)
        : null;
    const mergedResponse: Record<string, unknown> = {
      ...existingResp,
      ...(existingAttempt
        ? {
            _mail_attempt: {
              ...existingAttempt,
              state: 'cleared_definite_pre_send_failure',
              cleared_definite_pre_send_failure: true,
              had_ambiguous_failure: false,
              completed_at: nowIso,
            },
          }
        : {}),
      operator_reconciliation: {
        action: 'release_for_retry',
        actor_id: actorId,
        reason,
        previous_state: existing.state,
        reconciled_at: nowIso,
      },
    };

    const updRes = await client.query<OutboundMailIntentRow>(
      `UPDATE public.crm_outbound_mail_intents
       SET state = 'failed',
           response_json = $3::jsonb,
           last_error = $4,
           updated_at = now()
       WHERE org_id = $1 AND intent_key = $2
       RETURNING *`,
      [
        ctx.orgId,
        intentKey,
        JSON.stringify(mergedResponse),
        `Operator verified non-delivery and released for retry: ${reason}`.slice(0, 2000),
      ],
    );
    const updated = updRes.rows[0]!;

    const restKey = extractRestIdempotencyKeyFromIntentKey(intentKey);
    if (restKey) {
      await client.query(
        `DELETE FROM public.crm_rest_idempotency_keys
         WHERE org_id = $1
           AND idempotency_key = $2
           AND actor_scope LIKE '%:POST:/v1/objects/%/compose-email'
           AND (state <> 'completed' OR status_code >= 400)`,
        [ctx.orgId, restKey],
      );
    }

    await client.query(
      `INSERT INTO public.crm_audit_events
         (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
       VALUES ($1, 'outbound_mail_intent', $2::uuid, 'outbound_mail_intent.released_for_retry', $3, $4, $5, $6::jsonb)`,
      [
        ctx.orgId,
        extractAuditUuidFromIntent(updated),
        sanitizeSourceKind(input.sourceKind),
        sanitizeActorKind(input.actorKind),
        actorId,
        JSON.stringify({
          intent_key: intentKey,
          state: { before: existing.state, after: 'failed' },
          transport_provider: updated.transport_provider,
          recipient_email: updated.recipient_email,
          reason,
        }),
      ],
    );

    return { already_resolved: false, intent: updated };
  });
}
