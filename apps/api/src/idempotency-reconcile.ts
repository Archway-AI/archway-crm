import type { PoolClient } from 'pg';
import { composeRecordEmailSchema } from '@archwayai/crm-contracts';
import { sha256Hex } from '@archwayai/crm-contracts/server';
import type {
  ReconcileStaleIdempotencyClaimFn,
  StaleClaimReconciliationOutcome,
} from '@archwayai/crm-db';
import { normalizeRestIdempotencyPath } from '@archwayai/crm-db';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMPOSE_EMAIL_PATH_RE = /^\/v1\/objects\/([^/]+)\/records\/([^/]+)\/compose-email$/;
const QUOTE_ISSUE_PATH_RE = /^\/v1\/quotes\/([^/]+)\/issue$/;

export interface RestIdempotencyRequestContext {
  readonly idempotencyKey: string;
  readonly actorScope: string;
  readonly requestDigestSha256: string;
  readonly ttlMs: number;
  getClaimToken(): string;
  pauseHeartbeat(): Promise<string>;
  markCompletedInTx(): void;
  isCompletedInTx(): boolean;
}

export interface CriticalRouteReconcileContext {
  actorId: string;
  rawBody: string;
}

export function computeComposeEmailIntentDigest(
  objectSlug: string,
  recordId: string,
  input: {
    to_email: string;
    subject: string;
    text: string;
    mailbox_id?: string | null;
    thread_id?: string | null;
    in_reply_to_message_id?: string | null;
    references?: string[] | null;
  },
): string {
  return sha256Hex(
    JSON.stringify({
      object_slug: objectSlug,
      record_id: recordId,
      to_email: input.to_email.trim().toLowerCase(),
      subject: input.subject,
      text: input.text,
      mailbox_id: input.mailbox_id ?? null,
      thread_id: input.thread_id ?? null,
      in_reply_to_message_id: input.in_reply_to_message_id ?? null,
      references: input.references ?? null,
    }),
  );
}

function buildComposeIntentKey(idempotencyKey: string): string {
  return idempotencyKey.length <= 240
    ? `compose:${idempotencyKey}`
    : `compose:sha256:${sha256Hex(idempotencyKey)}`;
}

function buildComposeEmailStaleClaimReconciler(opts: {
  objectSlug: string;
  recordId: string;
  actorId: string;
  expectedComposeDigest: string | null;
}): ReconcileStaleIdempotencyClaimFn {
  return async (client, staleRow): Promise<StaleClaimReconciliationOutcome> => {
    if (!opts.expectedComposeDigest || !opts.actorId.trim()) {
      return { kind: 'allow_reclaim' };
    }
    const intentKey = buildComposeIntentKey(staleRow.idempotencyKey);
    const res = await client.query<{
      state: string;
      request_digest: string;
      provider_message_id: string | null;
      transport_provider: string | null;
      response_json: Record<string, unknown> | null;
    }>(
      `SELECT state, request_digest, provider_message_id, transport_provider, response_json
       FROM public.crm_outbound_mail_intents
       WHERE org_id = $1 AND intent_key = $2
       LIMIT 1`,
      [staleRow.orgId, intentKey],
    );
    const intent = res.rows[0];
    if (!intent || intent.state === 'failed') {
      return { kind: 'allow_reclaim' };
    }
    if (intent.request_digest !== opts.expectedComposeDigest) {
      return { kind: 'allow_reclaim' };
    }
    if (intent.state === 'completed' && intent.response_json) {
      const activity = (intent.response_json.activity ?? null) as Record<string, unknown> | null;
      const activitySlug = typeof activity?.object_slug === 'string' ? activity.object_slug : null;
      const activityRecordId = typeof activity?.record_id === 'string' ? activity.record_id : null;
      const activityActorId = typeof activity?.actor_id === 'string' ? activity.actor_id : null;
      if (
        activitySlug !== opts.objectSlug ||
        activityRecordId !== opts.recordId ||
        (activityActorId !== null && activityActorId !== opts.actorId)
      ) {
        return { kind: 'allow_reclaim' };
      }
      return {
        kind: 'completed',
        statusCode: 201,
        contentType: 'application/json; charset=utf-8',
        responseBody: JSON.stringify({
          ...intent.response_json,
          idempotency_reconciled: true,
        }),
      };
    }
    const meta = (intent.response_json ?? null) as Record<string, unknown> | null;
    if (meta) {
      if (typeof meta.object_slug === 'string' && meta.object_slug !== opts.objectSlug) {
        return { kind: 'allow_reclaim' };
      }
      if (typeof meta.record_id === 'string' && meta.record_id !== opts.recordId) {
        return { kind: 'allow_reclaim' };
      }
      if (typeof meta.actor_id === 'string' && meta.actor_id !== opts.actorId) {
        return { kind: 'allow_reclaim' };
      }
    }
    return {
      kind: 'receipt_uncertain',
      statusCode: null,
      details: {
        resource: 'outbound_mail_intent',
        intent_key: intentKey,
        intent_state: intent.state,
        transport_provider: intent.transport_provider,
        provider_message_id: intent.provider_message_id,
      },
    };
  };
}

function buildQuoteIssueStaleClaimReconciler(quoteId: string): ReconcileStaleIdempotencyClaimFn {
  return async (client, staleRow): Promise<StaleClaimReconciliationOutcome> => {
    if (!UUID_RE.test(quoteId)) {
      return { kind: 'allow_reclaim' };
    }
    const res = await client.query<Record<string, unknown>>(
      `SELECT *
       FROM public.crm_quotes
       WHERE org_id = $1
         AND id = $2::uuid
         AND rest_idempotency_key = $3
       LIMIT 1`,
      [staleRow.orgId, quoteId, staleRow.idempotencyKey],
    );
    const quote = res.rows[0];
    if (!quote) {
      return { kind: 'allow_reclaim' };
    }
    const status = String(quote.status ?? '');
    const deliveryStatus = String(quote.delivery_status ?? '');
    if (deliveryStatus === 'failed' && status !== 'sent') {
      return { kind: 'allow_reclaim' };
    }
    if (status === 'sent' || deliveryStatus === 'provider_accepted' || deliveryStatus === 'simulated') {
      const reconciled = {
        ok: true,
        idempotency_reconciled: true,
        status,
        delivery_status: deliveryStatus,
        simulated: deliveryStatus === 'simulated',
        quoteId: String(quote.id),
        quote,
        buyer_room_url: quote.buyer_room_url ?? null,
        providerMessageId: quote.provider_message_id ?? null,
        ledgerActionId: quote.ledger_action_id ?? null,
        ledgerReceiptId: quote.ledger_receipt_id ?? null,
      };
      return {
        kind: 'completed',
        statusCode: 200,
        contentType: 'application/json; charset=utf-8',
        responseBody: JSON.stringify(reconciled),
      };
    }
    return {
      kind: 'receipt_uncertain',
      statusCode: null,
      details: {
        resource: 'quote',
        quote_id: String(quote.id),
        quote_status: status,
        delivery_status: deliveryStatus,
      },
    };
  };
}

export function buildPublicBookingStaleClaimReconciler(
  tokenSha256: string,
): ReconcileStaleIdempotencyClaimFn {
  return async (client, staleRow): Promise<StaleClaimReconciliationOutcome> => {
    const res = await client.query<Record<string, unknown>>(
      `SELECT b.*, o.status AS outbox_status
       FROM public.crm_bookings b
       JOIN public.crm_portal_tokens pt
         ON pt.org_id = b.org_id
        AND pt.id = b.portal_token_id
        AND pt.token_sha256 = $3
       LEFT JOIN public.crm_buyer_effect_outbox o
         ON o.org_id = b.org_id
        AND o.effect_key = 'booking_create:' || b.id::text
       WHERE b.org_id = $1
         AND b.rest_idempotency_key = $2
       ORDER BY b.created_at DESC
       LIMIT 1`,
      [staleRow.orgId, staleRow.idempotencyKey, tokenSha256],
    );
    const row = res.rows[0];
    if (!row) {
      return { kind: 'allow_reclaim' };
    }
    const { outbox_status: outboxStatus, ...booking } = row;
    const deliveryPending = outboxStatus !== 'completed';
    return {
      kind: 'completed',
      statusCode: 201,
      contentType: 'application/json; charset=utf-8',
      responseBody: JSON.stringify({
        ok: true,
        idempotency_reconciled: true,
        booking,
        personId: booking.person_id ?? null,
        companyId: booking.company_id ?? null,
        delivery_pending: deliveryPending,
      }),
    };
  };
}

function buildChunkedCsvStaleClaimReconciler(opts: {
  actorId: string;
  objectSlug: string | null;
}): ReconcileStaleIdempotencyClaimFn {
  return async (client, staleRow): Promise<StaleClaimReconciliationOutcome> => {
    if (!opts.actorId.trim() || !opts.objectSlug?.trim()) {
      return { kind: 'allow_reclaim' };
    }
    const res = await client.query<Record<string, unknown>>(
      `SELECT *
       FROM public.crm_import_manifests
       WHERE org_id = $1
         AND rest_idempotency_key = $2
         AND created_by = $3
         AND object_slug = $4
       ORDER BY created_at DESC
       LIMIT 1`,
      [staleRow.orgId, staleRow.idempotencyKey, opts.actorId, opts.objectSlug],
    );
    const manifest = res.rows[0];
    if (!manifest) {
      return { kind: 'allow_reclaim' };
    }
    const status = String(manifest.status ?? '');
    const committedChunks = Array.isArray(manifest.committed_chunks_json)
      ? manifest.committed_chunks_json
      : [];
    if (status === 'failed' && committedChunks.length === 0) {
      return { kind: 'allow_reclaim' };
    }
    if (status === 'completed') {
      const rec = (manifest.reconciliation_json ?? {}) as Record<string, unknown>;
      const processedRows =
        Number(rec.created ?? 0) +
        Number(rec.updated ?? 0) +
        Number(rec.matched_unchanged ?? 0) +
        Number(rec.consolidated_duplicate ?? 0);
      const failedRows = Number(rec.rejected ?? 0);
      return {
        kind: 'completed',
        statusCode: 201,
        contentType: 'application/json; charset=utf-8',
        responseBody: JSON.stringify({
          ok: true,
          idempotency_reconciled: true,
          manifestId: String(manifest.id),
          fileSha256: String(manifest.file_sha256),
          resumed: false,
          resumedChunks: 0,
          totalRows: Number(manifest.total_source_rows ?? 0),
          totalChunks: Number(manifest.total_chunks ?? 0),
          chunksProcessed: committedChunks.length,
          processedRows,
          failedRows,
          reconciliation: rec,
        }),
      };
    }
    return {
      kind: 'receipt_uncertain',
      statusCode: null,
      details: {
        resource: 'import_manifest',
        manifest_id: String(manifest.id),
        manifest_status: status,
        file_sha256: String(manifest.file_sha256),
        committed_chunks: committedChunks,
        reconciliation: manifest.reconciliation_json ?? {},
      },
    };
  };
}

function tryParseJsonObject(rawBody: string | undefined): Record<string, unknown> | null {
  if (!rawBody) return null;
  try {
    const parsed: unknown = JSON.parse(rawBody);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/**
 * Returns a route-specific stale-claim reconciler for critical side-effect routes so an abrupt
 * crash between business commit and idempotency receipt persistence never replays a committed side effect.
 */
export function resolveCriticalRouteStaleClaimReconciler(
  method: string,
  rawPath: string,
  context?: CriticalRouteReconcileContext,
): ReconcileStaleIdempotencyClaimFn | undefined {
  if (method.trim().toUpperCase() !== 'POST') return undefined;
  const path = normalizeRestIdempotencyPath(rawPath);
  const composeMatch = COMPOSE_EMAIL_PATH_RE.exec(path);
  if (composeMatch) {
    const objectSlug = decodeURIComponent(composeMatch[1]!);
    const recordId = decodeURIComponent(composeMatch[2]!);
    const parsedBody = tryParseJsonObject(context?.rawBody);
    const validated = parsedBody ? composeRecordEmailSchema.safeParse(parsedBody) : null;
    const expectedComposeDigest = validated?.success
      ? computeComposeEmailIntentDigest(objectSlug, recordId, validated.data)
      : null;
    return buildComposeEmailStaleClaimReconciler({
      objectSlug,
      recordId,
      actorId: context?.actorId ?? '',
      expectedComposeDigest,
    });
  }
  const quoteMatch = QUOTE_ISSUE_PATH_RE.exec(path);
  if (quoteMatch) {
    return buildQuoteIssueStaleClaimReconciler(decodeURIComponent(quoteMatch[1]!));
  }
  if (path === '/v1/bulk/csv/chunked') {
    const parsedBody = tryParseJsonObject(context?.rawBody);
    const objectSlug =
      typeof parsedBody?.object_slug === 'string' && parsedBody.object_slug.trim()
        ? parsedBody.object_slug.trim()
        : null;
    return buildChunkedCsvStaleClaimReconciler({
      actorId: context?.actorId ?? '',
      objectSlug,
    });
  }
  return undefined;
}
