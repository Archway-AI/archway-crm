import type { Pool } from 'pg';
import { withOrgReadQuery, withOrgTx, withOrgWriteQuery } from './pool.js';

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

    // state is 'prepared' or 'failed' (definite pre-acceptance failure): transition to 'dispatching'
    const updatedRes = await client.query<OutboundMailIntentRow>(
      `UPDATE public.crm_outbound_mail_intents
       SET state = 'dispatching',
           transport_provider = COALESCE($3, transport_provider),
           mailbox_id = COALESCE($4::uuid, mailbox_id),
           last_error = NULL,
           updated_at = now()
       WHERE org_id = $1
         AND intent_key = $2
         AND state IN ('prepared', 'failed')
       RETURNING *`,
      [ctx.orgId, intentKey, transportProvider, mailboxId],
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
  },
): Promise<OutboundMailIntentRow | null> {
  const intentKey = normalizeIntentKey(input.intentKey);
  const lastError = trimNullable(input.error, 2000) ?? 'Outbound mail send failed before provider acceptance';
  const transportProvider = trimNullable(input.transportProvider, 64);

  const res = await withOrgWriteQuery<OutboundMailIntentRow>(
    ctx.pool,
    ctx.orgId,
    `UPDATE public.crm_outbound_mail_intents
     SET state = 'failed',
         transport_provider = COALESCE($3, transport_provider),
         last_error = $4,
         updated_at = now()
     WHERE org_id = $1
       AND intent_key = $2
       AND state IN ('prepared', 'dispatching')
     RETURNING *`,
    [ctx.orgId, intentKey, transportProvider, lastError],
  );
  return res.rows[0] ?? null;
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
