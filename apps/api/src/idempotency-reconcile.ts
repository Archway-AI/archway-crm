import type { PoolClient } from 'pg';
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

async function reconcileComposeEmailStaleClaim(
  client: PoolClient,
  staleRow: { orgId: string; idempotencyKey: string },
): Promise<StaleClaimReconciliationOutcome> {
  const intentKey = `compose:${staleRow.idempotencyKey}`;
  const res = await client.query<{
    state: string;
    provider_message_id: string | null;
    transport_provider: string | null;
    response_json: Record<string, unknown> | null;
  }>(
    `SELECT state, provider_message_id, transport_provider, response_json
     FROM public.crm_outbound_mail_intents
     WHERE org_id = $1 AND intent_key = $2
     LIMIT 1`,
    [staleRow.orgId, intentKey],
  );
  const intent = res.rows[0];
  if (!intent || intent.state === 'failed') {
    return { kind: 'allow_reclaim' };
  }
  if (intent.state === 'completed' && intent.response_json) {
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

export const reconcilePublicBookingStaleClaim: ReconcileStaleIdempotencyClaimFn = async (
  client,
  staleRow,
): Promise<StaleClaimReconciliationOutcome> => {
  const res = await client.query<Record<string, unknown>>(
    `SELECT b.*, o.status AS outbox_status
     FROM public.crm_bookings b
     LEFT JOIN public.crm_buyer_effect_outbox o
       ON o.org_id = b.org_id
      AND o.effect_key = 'booking_create:' || b.id::text
     WHERE b.org_id = $1
       AND b.rest_idempotency_key = $2
     ORDER BY b.created_at DESC
     LIMIT 1`,
    [staleRow.orgId, staleRow.idempotencyKey],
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

async function reconcileChunkedCsvStaleClaim(
  client: PoolClient,
  staleRow: { orgId: string; idempotencyKey: string },
): Promise<StaleClaimReconciliationOutcome> {
  const res = await client.query<Record<string, unknown>>(
    `SELECT *
     FROM public.crm_import_manifests
     WHERE org_id = $1
       AND rest_idempotency_key = $2
     ORDER BY created_at DESC
     LIMIT 1`,
    [staleRow.orgId, staleRow.idempotencyKey],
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
}

/**
 * Returns a route-specific stale-claim reconciler for critical side-effect routes so an abrupt
 * crash between business commit and idempotency receipt persistence never replays a committed side effect.
 */
export function resolveCriticalRouteStaleClaimReconciler(
  method: string,
  rawPath: string,
): ReconcileStaleIdempotencyClaimFn | undefined {
  if (method.trim().toUpperCase() !== 'POST') return undefined;
  const path = normalizeRestIdempotencyPath(rawPath);
  if (COMPOSE_EMAIL_PATH_RE.test(path)) {
    return reconcileComposeEmailStaleClaim;
  }
  const quoteMatch = QUOTE_ISSUE_PATH_RE.exec(path);
  if (quoteMatch) {
    return buildQuoteIssueStaleClaimReconciler(decodeURIComponent(quoteMatch[1]!));
  }
  if (path === '/v1/bulk/csv/chunked') {
    return reconcileChunkedCsvStaleClaim;
  }
  return undefined;
}
