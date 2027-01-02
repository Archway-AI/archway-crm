import { mintSignedPortalToken, verifySignedPortalToken } from '@archwayai/crm-contracts/server';
import { CrmDomainError, type ActorContext, type CrmRepository } from '@archwayai/crm-db';
import {
  buildQuoteProposalEmail,
  classifyMailSendError,
  computeMailAttemptRequestDigest,
  resolveOutboundRecordReplyTo,
  transportSupportsProviderIdempotency,
  type QuoteEmailLineItem,
} from '@archwayai/crm-mail';
import { buildQuoteIssueWarrantBinding } from './ledger.js';
import type { CrmMcpRuntime } from './runtime-types.js';

const QUOTE_ROOM_TOKEN_RE = /\/q\/(pt1\.[A-Za-z0-9_-]{1,128}\.[0-9a-f]{24}\.[0-9a-f]{16})(?:[?#]|$)/;

export function assertQuoteIssuable(quote: Record<string, unknown>, nowMs = Date.now()): number | null {
  const status = typeof quote.status === 'string' ? quote.status : '';
  if (status === 'expired') {
    throw new CrmDomainError(409, 'QUOTE_EXPIRED', 'Cannot issue an expired quote');
  }
  if (status === 'accepted' || status === 'superseded') {
    throw new CrmDomainError(
      409,
      'QUOTE_NOT_ISSUABLE',
      `Quote cannot be issued in terminal status '${status}'`,
    );
  }
  if (status && status !== 'draft' && status !== 'pending_approval' && status !== 'sent') {
    throw new CrmDomainError(
      409,
      'QUOTE_NOT_ISSUABLE',
      `Quote cannot be issued in status '${status}'`,
    );
  }
  const quoteExpMs = quote.expires_at ? Date.parse(String(quote.expires_at)) : NaN;
  if (Number.isFinite(quoteExpMs)) {
    if (quoteExpMs <= nowMs) {
      throw new CrmDomainError(409, 'QUOTE_EXPIRED', 'Cannot issue an expired quote');
    }
    return quoteExpMs;
  }
  return null;
}

function isSimulatedMailResult(sent: {
  provider?: string;
  simulated?: boolean;
  shadow?: boolean;
}): boolean {
  return (
    sent.provider === 'sandbox' ||
    sent.provider === 'shadow_sink' ||
    sent.provider === 'shadow' ||
    sent.simulated === true ||
    sent.shadow === true
  );
}

async function resolveQuoteRoomLinks(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  quote: Record<string, unknown>,
): Promise<{ buyerRoomUrl: string | null; pdfUrl: string | null; token: string | null; reused: boolean }> {
  const nowMs = Date.now();
  const quoteExpMs = assertQuoteIssuable(quote, nowMs);
  if (runtime.ensureQuoteRoomLinks) {
    return runtime.ensureQuoteRoomLinks(ctx, quote);
  }
  if (!runtime.phase2) {
    return { buyerRoomUrl: null, pdfUrl: null, token: null, reused: false };
  }
  const secret = runtime.portalSigningSecret ?? runtime.replySigningSecret;
  if (!secret) {
    return { buyerRoomUrl: null, pdfUrl: null, token: null, reused: false };
  }
  const portalsBase = (runtime.portalsBaseUrl ?? 'https://portals.crm.archwayai.com').replace(/\/+$/, '');
  const apiBase = (runtime.publicBaseUrl ?? 'https://api.crm.archwayai.com').replace(/\/+$/, '');
  const quoteId = String(quote.id);

  const existingUrl = typeof quote.buyer_room_url === 'string' ? quote.buyer_room_url.trim() : '';
  const match = QUOTE_ROOM_TOKEN_RE.exec(existingUrl);
  if (match?.[1]) {
    const existingRawToken = match[1];
    const verified = verifySignedPortalToken(existingRawToken, secret);
    if (verified.ok && verified.orgId === ctx.orgId) {
      const active =
        typeof runtime.phase2.findActiveQuoteRoomToken === 'function'
          ? await runtime.phase2.findActiveQuoteRoomToken(ctx, quoteId, verified.tokenSha256)
          : null;
      const activeExpMs = active?.expires_at ? Date.parse(String(active.expires_at)) : NaN;
      const withinQuoteExpiry =
        quoteExpMs === null || (Number.isFinite(activeExpMs) && activeExpMs <= quoteExpMs);
      if (active && withinQuoteExpiry) {
        return {
          buyerRoomUrl: `${portalsBase}/q/${existingRawToken}`,
          pdfUrl: `${apiBase}/v1/public/quotes/${encodeURIComponent(existingRawToken)}/pdf`,
          token: existingRawToken,
          reused: true,
        };
      }
    }
  }

  const minted = mintSignedPortalToken(ctx.orgId, secret);
  const defaultExpMs = nowMs + 24 * 14 * 3_600_000;
  const expiresAt = new Date(quoteExpMs !== null ? quoteExpMs : defaultExpMs).toISOString();

  await runtime.phase2.createPortalToken(ctx, {
    kind: 'quote_room',
    slug: `quote_v${String(quote.version_num ?? 1)}_${quoteId.slice(0, 8)}`,
    target_object_slug: 'quote',
    target_record_id: quoteId,
    tokenSha256: minted.tokenSha256,
    expiresAt,
    config: { auto_created_on_issue: true },
  });

  return {
    buyerRoomUrl: `${portalsBase}/q/${minted.rawToken}`,
    pdfUrl: `${apiBase}/v1/public/quotes/${encodeURIComponent(minted.rawToken)}/pdf`,
    token: minted.rawToken,
    reused: false,
  };
}

async function loadQuoteLineItemsForEmail(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  quote: Record<string, unknown>,
): Promise<QuoteEmailLineItem[]> {
  if (typeof runtime.repo.listQuoteLineItems === 'function') {
    return runtime.repo.listQuoteLineItems(ctx, String(quote.id));
  }
  if (Array.isArray(quote.line_items)) {
    return quote.line_items as QuoteEmailLineItem[];
  }
  return [];
}

export async function deliverQuoteProposalEmail(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  quote: Record<string, unknown>,
  recipientEmail: string,
  opts: {
    idempotencyKey: string;
    ledgerActionId: string;
    ledgerReceiptId?: string;
    restIdempotencyKey?: string | null;
    onBeforeCommitTx?: (
      client: Parameters<NonNullable<Parameters<CrmRepository['markQuoteIssued']>[2]['onBeforeCommitTx']>>[0],
      committedResponse: Record<string, unknown>,
    ) => Promise<void>;
    onMailSent?: (sent: { provider: string; messageId: string; replyTo: string | null }) => Promise<{
      ledgerReceiptId: string;
    }>;
  },
): Promise<Record<string, unknown>> {
  const quoteId = String(quote.id);
  assertQuoteIssuable(quote);
  const replyTo = resolveOutboundRecordReplyTo({
    orgId: ctx.orgId,
    targetKind: 'quote',
    recordId: quoteId,
    replyToDomain: runtime.replyToDomain,
    replySigningSecret: runtime.replySigningSecret,
    fallbackReplyTo: runtime.mailFrom,
    allowArchwayHostedDefault: runtime.allowArchwayHostedReplyDomain,
  });

  const [links, lineItems] = await Promise.all([
    resolveQuoteRoomLinks(runtime, ctx, quote),
    loadQuoteLineItemsForEmail(runtime, ctx, quote),
  ]);

  const rendered = buildQuoteProposalEmail({
    quote: {
      title: String(quote.title ?? ''),
      version_num: (quote.version_num as number | string) ?? 1,
      total_cents: quote.total_cents as number | string | null | undefined,
      currency: typeof quote.currency === 'string' ? quote.currency : null,
      expires_at: quote.expires_at as string | Date | null | undefined,
    },
    lineItems,
    buyerRoomUrl: links.buyerRoomUrl,
    pdfUrl: links.pdfUrl,
  });

  const attemptedAt = new Date().toISOString();
  const priorDeliveryStatus = String(quote.delivery_status ?? '');
  if (priorDeliveryStatus === 'delivery_uncertain' || priorDeliveryStatus === 'queued') {
    throw new CrmDomainError(
      409,
      'QUOTE_DELIVERY_UNCERTAIN',
      `Quote '${quoteId}' already has an in-flight or uncertain email dispatch (${priorDeliveryStatus}). Reconcile delivery status in Delivery Health before retrying.`,
      {
        quote_id: quoteId,
        delivery_status: priorDeliveryStatus,
        reconciliation_required: true,
      },
    );
  }
  const mailPayload = {
    to: [recipientEmail],
    from: runtime.mailFrom,
    replyTo,
    subject: rendered.subject,
    text: rendered.text,
    ...(rendered.html ? { html: rendered.html } : {}),
    category: 'quote_proposal' as const,
    idempotencyKey: opts.idempotencyKey,
    orgId: ctx.orgId,
    tags: { org_id: ctx.orgId, deal_id: String(quote.deal_id), quote_id: quoteId },
  };
  const requestDigest = computeMailAttemptRequestDigest(mailPayload);
  const supportsIdem = transportSupportsProviderIdempotency(runtime.mail);
  if (typeof runtime.repo.reserveQuoteIssueDispatch === 'function') {
    await runtime.repo.reserveQuoteIssueDispatch(ctx, quoteId, {
      ledgerActionId: opts.ledgerActionId,
      restIdempotencyKey: opts.restIdempotencyKey ?? null,
      provider: runtime.mail.provider ?? 'unknown',
      fromAddress: runtime.mailFrom,
      operationKey: opts.idempotencyKey,
      requestDigest,
      supportsProviderIdempotency: supportsIdem,
      recipientEmail,
      buyerRoomUrl: links.buyerRoomUrl,
      pdfUrl: links.pdfUrl,
      attemptedAt,
    });
  }
  let sent;
  try {
    sent = await runtime.mail.send(mailPayload);
  } catch (err) {
    if (typeof runtime.repo.recordQuoteDeliveryAttempt === 'function') {
      const classified = classifyMailSendError(err);
      const nextDeliveryStatus =
        !supportsIdem && !classified.definitePreSendFailure ? 'delivery_uncertain' : 'failed';
      await runtime.repo
        .recordQuoteDeliveryAttempt(ctx, quoteId, {
          attempted_at: attemptedAt,
          provider: runtime.mail.provider ?? 'unknown',
          message_id: null,
          delivery_status: nextDeliveryStatus,
          recipient_email: recipientEmail,
          buyer_room_url: links.buyerRoomUrl,
          pdf_url: links.pdfUrl,
          error: err instanceof Error ? err.message : String(err),
          ledger_action_id: opts.ledgerActionId,
          ledger_receipt_id: null,
          from_address: runtime.mailFrom,
          operation_key: opts.idempotencyKey,
          request_digest: requestDigest,
          supports_provider_idempotency: supportsIdem,
          attempt_state: classified.definitePreSendFailure
            ? 'cleared_definite_pre_send_failure'
            : 'dispatched_unresolved',
        })
        .catch(() => {});
    }
    throw err;
  }

  const resolvedReceipt = opts.onMailSent
    ? (await opts.onMailSent(sent)).ledgerReceiptId
    : opts.ledgerReceiptId ?? `direct_rcpt_${Date.now()}`;

  if (isSimulatedMailResult(sent as { provider?: string; simulated?: boolean; shadow?: boolean })) {
    const attempt = {
      attempted_at: attemptedAt,
      provider: sent.provider,
      message_id: sent.messageId,
      delivery_status: 'simulated' as const,
      recipient_email: recipientEmail,
      buyer_room_url: links.buyerRoomUrl,
      pdf_url: links.pdfUrl,
      error: null,
      ledger_action_id: opts.ledgerActionId,
      ledger_receipt_id: resolvedReceipt,
    };
    const buildSimResult = (updatedQuote: Record<string, unknown>) => ({
      status: String(updatedQuote.status ?? quote.status ?? 'draft'),
      delivery_status: 'simulated',
      simulated: true,
      quoteId,
      quote: updatedQuote,
      buyer_room_url: links.buyerRoomUrl,
      pdf_url: links.pdfUrl,
      provider: sent.provider,
      providerMessageId: sent.messageId,
      replyTo: sent.replyTo,
      ledgerActionId: opts.ledgerActionId,
      ledgerReceiptId: resolvedReceipt,
    });
    const updated =
      typeof runtime.repo.recordQuoteDeliveryAttempt === 'function'
        ? await runtime.repo.recordQuoteDeliveryAttempt(
            { ...ctx, ledgerReceiptId: resolvedReceipt },
            quoteId,
            attempt,
            {
              restIdempotencyKey: opts.restIdempotencyKey ?? null,
              ...(opts.onBeforeCommitTx
                ? {
                    onBeforeCommitTx: (client, committedQuote) =>
                      opts.onBeforeCommitTx!(client, buildSimResult(committedQuote)),
                  }
                : {}),
            },
          )
        : {
            ...quote,
            delivery_status: 'simulated',
            buyer_room_url: links.buyerRoomUrl,
            provider_message_id: sent.messageId,
            ledger_action_id: opts.ledgerActionId,
            ledger_receipt_id: resolvedReceipt,
          };

    return buildSimResult(updated);
  }

  const buildLiveResult = (updatedQuote: Record<string, unknown>) => ({
    status: String(updatedQuote.status ?? 'sent'),
    delivery_status: 'provider_accepted',
    simulated: false,
    quoteId,
    quote: updatedQuote,
    buyer_room_url: links.buyerRoomUrl,
    pdf_url: links.pdfUrl,
    provider: sent.provider,
    providerMessageId: sent.messageId,
    replyTo: sent.replyTo,
    ledgerActionId: opts.ledgerActionId,
    ledgerReceiptId: resolvedReceipt,
  });

  const updated = await runtime.repo.markQuoteIssued(
    { ...ctx, ledgerReceiptId: resolvedReceipt },
    quoteId,
    {
      ledgerActionId: opts.ledgerActionId,
      ledgerReceiptId: resolvedReceipt,
      providerMessageId: sent.messageId,
      deliveryStatus: 'provider_accepted',
      provider: sent.provider,
      recipientEmail,
      buyerRoomUrl: links.buyerRoomUrl,
      pdfUrl: links.pdfUrl,
      attemptedAt,
      restIdempotencyKey: opts.restIdempotencyKey ?? null,
      ...(opts.onBeforeCommitTx
        ? {
            onBeforeCommitTx: (client, committedQuote) =>
              opts.onBeforeCommitTx!(client, buildLiveResult(committedQuote)),
          }
        : {}),
    },
  );

  return buildLiveResult(updated);
}

function resolveGovernedQuoteMailIdempotencyKey(
  quote: Record<string, unknown>,
  fallbackActionId: string,
): string {
  if (String(quote.delivery_status ?? '') !== 'failed') {
    return fallbackActionId;
  }
  const attempts = Array.isArray(quote.delivery_attempts_json) ? quote.delivery_attempts_json : [];
  const latest = attempts.at(-1);
  if (!latest || typeof latest !== 'object') {
    return fallbackActionId;
  }
  const rec = latest as Record<string, unknown>;
  if (
    rec.event_kind === 'operator_released_for_retry' ||
    rec.attempt_state === 'cleared_definite_pre_send_failure' ||
    rec.attempt_state === 'completed'
  ) {
    return fallbackActionId;
  }
  const priorOpKey = typeof rec.operation_key === 'string' ? rec.operation_key.trim() : '';
  return priorOpKey || fallbackActionId;
}

export async function executeGovernedQuoteSend(
  runtime: CrmMcpRuntime,
  ctx: ActorContext,
  quote: Record<string, unknown>,
  recipientEmail: string,
  warrantToken: string,
  opts?: {
    restIdempotencyKey?: string | null;
    onBeforeCommitTx?: (
      client: Parameters<NonNullable<Parameters<CrmRepository['markQuoteIssued']>[2]['onBeforeCommitTx']>>[0],
      committedResponse: Record<string, unknown>,
    ) => Promise<void>;
  },
): Promise<Record<string, unknown>> {
  if (!runtime.ledger) {
    throw new CrmDomainError(403, 'LEDGER_REQUIRED', 'Action Ledger is required for governed quote issuance');
  }
  const binding = buildQuoteIssueWarrantBinding(quote, recipientEmail);
  const verified = await runtime.ledger.verifyWarrant(warrantToken, binding.action, {
    target: binding.target,
    subject: binding.subject,
    inputDigest: binding.inputDigest,
  });
  if (!verified.valid) {
    throw new CrmDomainError(403, 'INVALID_WARRANT', `Warrant verification failed: ${verified.reason ?? 'invalid'}`);
  }

  const mailIdempotencyKey = resolveGovernedQuoteMailIdempotencyKey(quote, verified.actionId);

  try {
    return await deliverQuoteProposalEmail(runtime, ctx, quote, recipientEmail, {
      idempotencyKey: mailIdempotencyKey,
      ledgerActionId: verified.actionId,
      restIdempotencyKey: opts?.restIdempotencyKey ?? null,
      onBeforeCommitTx: opts?.onBeforeCommitTx,
      onMailSent: async (sent) => {
        const completion = await runtime.ledger!.complete(
          verified.actionId,
          warrantToken,
          'succeeded',
          sent.messageId,
        );
        return { ledgerReceiptId: completion.receiptId };
      },
    });
  } catch (err) {
    await runtime.ledger.complete(verified.actionId, warrantToken, 'failed').catch(() => {});
    throw err;
  }
}
