import { assertObjectAccess, matchesRowScope } from '@archwayai/crm-contracts';
import {
  type ActorContext,
  CrmDomainError,
  CrmPhase2Repository,
  hasReplyProbeMarker,
  isLivePostgresPool,
  normalizeThreadKey,
  parseMailboxThreadKey,
  releaseMailboxDailySendSlot,
  reserveMailboxDailySendSlot,
  withOrgReadQuery,
} from '@archwayai/crm-db';
import {
  assertSafeHeaderValue,
  assessMailboxSyncHealth,
  CloudflareBccAdapter,
  dispatchCrmShadowWebhook,
  enforceRepSendPolicy,
  GmailWorkspaceAdapter,
  isM365ExpiredDeltaError,
  type MailboxDeliveryStatus,
  type MailboxPrivacyTier,
  type MailContentStatus,
  MailPolicyError,
  Microsoft365GraphAdapter,
  type RepMailboxAdapter,
  type RepMailboxProvider,
} from '@archwayai/crm-mail';
import {
  draftInboxCopilotReply,
  type InboxCopilotTone,
  prepareMailboxMessage,
  processInboundReplyIntent,
  sendViaSealedImapSmtp,
  syncSealedImapMailbox,
} from '@archwayai/crm-workers';
import type { CrmAppContext } from '../app-context.js';
import { classifyMailDeliveryResult } from '../delivery-status.js';

export const normalizeRepMailboxProvider = (rawProvider: unknown): RepMailboxProvider => {
  const clean = String(rawProvider ?? '').trim().toLowerCase();
  return (clean === 'microsoft_365' ? 'm365' : clean) as RepMailboxProvider;
};

export const isCustomNonBuiltinMailboxAdapter = (
  provider: RepMailboxProvider,
  adapter: RepMailboxAdapter | undefined,
): boolean =>
  Boolean(
    adapter &&
      !(adapter instanceof GmailWorkspaceAdapter) &&
      !(adapter instanceof Microsoft365GraphAdapter) &&
      !(provider === 'bcc' && adapter instanceof CloudflareBccAdapter),
  );

export const mailboxCredentialsUnavailableError = (
  action: 'sending' | 'syncing',
  provider: string,
  mailboxId: string,
  detail?: string,
) =>
  new CrmDomainError(
    503,
    'MAILBOX_CREDENTIALS_UNAVAILABLE',
    `Mailbox credentials are unavailable or disconnected. Reconnect this mailbox in Governance -> Mailboxes before ${action}.`,
    {
      mailbox_id: mailboxId,
      provider,
      reconnect_required: true,
      ...(detail ? { detail } : {}),
    },
  );

export async function runMailboxSyncForActor(
  appCtx: CrmAppContext,
  actor: ActorContext,
  mailboxId: string,
  opts: {
    messages?: Array<{
      external_message_id: string;
      thread_id?: string | null;
      rfc_message_id?: string | null;
      in_reply_to?: string | null;
      direction: 'inbound' | 'outbound';
      from_email: string;
      to_emails: string[];
      subject: string;
      body_text?: string | null;
      occurred_at?: string;
    }>;
    nextCursor?: Record<string, unknown>;
    explicitAccessToken?: string;
  } = {},
) {
  const { cfg, mailboxAdapters, mailboxBackfillRepo, oauthBroker, oauthVault, phase2, workerDeps } = appCtx;
  const mailbox = await phase2.getMailbox(actor, mailboxId);
  const tier = String(mailbox.privacy_tier ?? 'metadata_only') as MailboxPrivacyTier;
  const rawProvider = String(mailbox.provider ?? '');
  const provider = normalizeRepMailboxProvider(rawProvider);

  let rawMessages: Array<{
    externalMessageId: string;
    threadId: string | null;
    rfcMessageId: string | null;
    inReplyTo: string | null;
    listUnsubscribe?: string | null;
    direction: 'inbound' | 'outbound';
    fromEmail: string;
    toEmails: string[];
    subject: string;
    bodyText: string | null;
    bodyAvailable?: boolean;
    bodyOmittedByPrivacyTier?: boolean;
    contentStatus?: MailContentStatus;
    occurredAt: string;
  }> = (opts.messages ?? []).map((m) => ({
    externalMessageId: m.external_message_id,
    threadId: m.thread_id ?? null,
    rfcMessageId: m.rfc_message_id ?? null,
    inReplyTo: m.in_reply_to ?? null,
    direction: m.direction,
    fromEmail: m.from_email,
    toEmails: m.to_emails,
    subject: m.subject,
    bodyText: m.body_text ?? null,
    occurredAt: m.occurred_at ?? new Date().toISOString(),
  }));
  let nextCursor = opts.nextCursor;

  const prevCursor =
    mailbox.cursor_json && typeof mailbox.cursor_json === 'object' && !Array.isArray(mailbox.cursor_json)
      ? (mailbox.cursor_json as Record<string, unknown>)
      : {};
  let adapterSynced = false;

  const persistDegradedSyncHealth = async (errorMessage: string, err?: unknown) => {
    const isInsufficientScope =
      (err instanceof CrmDomainError || err instanceof MailPolicyError) &&
      err.code === 'MAILBOX_INSUFFICIENT_SCOPE';
    const rawMissingScopes =
      isInsufficientScope &&
      err instanceof CrmDomainError &&
      err.details &&
      typeof err.details === 'object' &&
      !Array.isArray(err.details)
        ? (err.details as Record<string, unknown>).missing_scopes
        : undefined;
    const missingScopes = Array.isArray(rawMissingScopes)
      ? rawMissingScopes.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : [];
    const resetM365Delta = provider === 'm365' && isM365ExpiredDeltaError(0, errorMessage);
    const nowIso = new Date().toISOString();
    const baseCursor: Record<string, unknown> = { ...prevCursor };
    if (resetM365Delta) {
      delete baseCursor.deltaLink;
      delete baseCursor.inboxDeltaLink;
      delete baseCursor.inboxNextLink;
      delete baseCursor.sentDeltaLink;
      delete baseCursor.sentNextLink;
      delete baseCursor.m365NextLink;
    }
    const degradedCursor: Record<string, unknown> = {
      ...baseCursor,
      syncHealth: 'degraded',
      lastSyncError: errorMessage.slice(0, 1000),
      lastSyncAttemptAt: nowIso,
      ...(isInsufficientScope
        ? {
            reconsentRequired: true,
            ...(missingScopes.length > 0 ? { missingScopes } : {}),
          }
        : {}),
      ...(resetM365Delta
        ? {
            deltaReset: true,
            reconciling: true,
            m365ReconcilePending: true,
            lastDeltaResetAt: nowIso,
          }
        : {}),
    };
    await phase2.ingestMailboxMessages(actor, mailboxId, [], degradedCursor);
  };

  const failSyncCredentialsUnavailable = async (detail: string): Promise<never> => {
    await persistDegradedSyncHealth('Mailbox credentials unavailable or disconnected');
    throw mailboxCredentialsUnavailableError('syncing', rawProvider || provider, mailboxId, detail);
  };

  if (rawMessages.length === 0 && provider === 'imap_smtp') {
    if (cfg.mailboxAdapters?.imap_smtp && mailboxAdapters.imap_smtp) {
      try {
        const adapterRes = await mailboxAdapters.imap_smtp.sync(
          (mailbox.cursor_json as Record<string, unknown>) ?? {},
          { privacyTier: tier },
        );
        rawMessages = adapterRes.messages.map((m) => ({
          externalMessageId: m.externalMessageId,
          threadId: m.threadId ?? null,
          rfcMessageId: m.rfcMessageId ?? null,
          inReplyTo: m.inReplyTo ?? null,
          ...(m.listUnsubscribe ? { listUnsubscribe: m.listUnsubscribe } : {}),
          direction: m.direction,
          fromEmail: m.fromEmail,
          toEmails: m.toEmails,
          subject: m.subject,
          bodyText: m.bodyText ?? null,
          ...(m.bodyAvailable !== undefined ? { bodyAvailable: m.bodyAvailable } : {}),
          ...(m.bodyOmittedByPrivacyTier !== undefined
            ? { bodyOmittedByPrivacyTier: m.bodyOmittedByPrivacyTier }
            : {}),
          ...(m.contentStatus !== undefined ? { contentStatus: m.contentStatus } : {}),
          occurredAt: m.occurredAt,
        }));
        nextCursor = adapterRes.nextCursor;
        adapterSynced = true;
      } catch (err) {
        await persistDegradedSyncHealth(err instanceof Error ? err.message : 'IMAP sync failed', err);
        throw err;
      }
    } else {
      if (!mailbox.connect_binding_ref) {
        return failSyncCredentialsUnavailable('Missing IMAP/SMTP credential binding');
      }
      try {
        const adapterRes = await syncSealedImapMailbox(
          { vault: oauthVault, vaultMasterKey: cfg.vaultMasterKey },
          {
            orgId: actor.orgId,
            bindingRef: String(mailbox.connect_binding_ref),
            cursor: (mailbox.cursor_json as Record<string, unknown>) ?? {},
            privacyTier: tier,
            selfAddresses: [String(mailbox.email_address)],
          },
        );
        rawMessages = adapterRes.messages.map((m) => ({
          externalMessageId: m.externalMessageId,
          threadId: m.threadId ?? null,
          rfcMessageId: m.rfcMessageId ?? null,
          inReplyTo: m.inReplyTo ?? null,
          ...(m.listUnsubscribe ? { listUnsubscribe: m.listUnsubscribe } : {}),
          direction: m.direction,
          fromEmail: m.fromEmail,
          toEmails: m.toEmails,
          subject: m.subject,
          bodyText: m.bodyText ?? null,
          ...(m.bodyAvailable !== undefined ? { bodyAvailable: m.bodyAvailable } : {}),
          ...(m.bodyOmittedByPrivacyTier !== undefined
            ? { bodyOmittedByPrivacyTier: m.bodyOmittedByPrivacyTier }
            : {}),
          ...(m.contentStatus !== undefined ? { contentStatus: m.contentStatus } : {}),
          occurredAt: m.occurredAt,
        }));
        nextCursor = adapterRes.nextCursor;
        adapterSynced = true;
      } catch (err) {
        if (
          err instanceof MailPolicyError &&
          (err.code === 'IMAP_CREDENTIALS_UNAVAILABLE' || err.code === 'IMAP_CREDENTIALS_UNSEAL_FAILED')
        ) {
          return failSyncCredentialsUnavailable(err.message);
        }
        await persistDegradedSyncHealth(err instanceof Error ? err.message : 'IMAP sync failed', err);
        throw err;
      }
    }
  } else if (rawMessages.length === 0 && provider === 'bcc' && mailboxAdapters.bcc) {
    const adapterRes = await mailboxAdapters.bcc.sync(
      (mailbox.cursor_json as Record<string, unknown>) ?? {},
      { privacyTier: tier },
    );
    nextCursor = adapterRes.nextCursor;
  } else if (rawMessages.length === 0 && (provider === 'gmail' || provider === 'm365')) {
    let resolvedToken: string | undefined;
    try {
      resolvedToken =
        opts.explicitAccessToken?.trim() ||
        (mailbox.connect_binding_ref
          ? await oauthBroker.resolveAccessToken(actor.orgId, String(mailbox.connect_binding_ref), {
              requiredOperation: 'sync',
            })
          : undefined);
    } catch (err) {
      await persistDegradedSyncHealth(err instanceof Error ? err.message : 'Mailbox token resolution failed', err);
      throw err;
    }
    const hasCustomAdapter = isCustomNonBuiltinMailboxAdapter(provider, cfg.mailboxAdapters?.[provider]);
    if (!hasCustomAdapter && !resolvedToken) {
      return failSyncCredentialsUnavailable('Unable to resolve OAuth or Connect access token');
    }
    const adapter = mailboxAdapters[provider];
    if (!adapter) {
      return failSyncCredentialsUnavailable(`No mailbox adapter configured for provider '${provider}'`);
    }
    try {
      const adapterRes = await adapter.sync(
        (mailbox.cursor_json as Record<string, unknown>) ?? {},
        { accessToken: resolvedToken, privacyTier: tier },
      );
      rawMessages = adapterRes.messages.map((m) => ({
        externalMessageId: m.externalMessageId,
        threadId: m.threadId ?? null,
        rfcMessageId: m.rfcMessageId ?? null,
        inReplyTo: m.inReplyTo ?? null,
        ...(m.listUnsubscribe ? { listUnsubscribe: m.listUnsubscribe } : {}),
        direction: m.direction,
        fromEmail: m.fromEmail,
        toEmails: m.toEmails,
        subject: m.subject,
        bodyText: m.bodyText ?? null,
        ...(m.bodyAvailable !== undefined ? { bodyAvailable: m.bodyAvailable } : {}),
        ...(m.bodyOmittedByPrivacyTier !== undefined
          ? { bodyOmittedByPrivacyTier: m.bodyOmittedByPrivacyTier }
          : {}),
        ...(m.contentStatus !== undefined ? { contentStatus: m.contentStatus } : {}),
        occurredAt: m.occurredAt,
      }));
      nextCursor = adapterRes.nextCursor;
      adapterSynced = true;
    } catch (err) {
      if (err instanceof MailPolicyError && err.code === 'MISSING_CONNECT_TOKEN') {
        return failSyncCredentialsUnavailable(err.message);
      }
      await persistDegradedSyncHealth(err instanceof Error ? err.message : 'Mailbox sync failed', err);
      throw err;
    }
  } else if (rawMessages.length === 0) {
    return failSyncCredentialsUnavailable(`Unsupported mailbox provider '${rawProvider || provider}'`);
  }

  if (nextCursor) {
    const candidate: Record<string, unknown> = { ...nextCursor };
    delete candidate.reconsentRequired;
    delete candidate.missingScopes;
    const nowIso = new Date().toISOString();
    if (
      adapterSynced &&
      (provider !== 'gmail' || prevCursor.reconsentRequired === true) &&
      prevCursor.syncHealth === 'degraded' &&
      candidate.syncHealth === 'degraded' &&
      candidate.lastSyncError === prevCursor.lastSyncError &&
      assessMailboxSyncHealth({ ...candidate, syncHealth: 'healthy' }).healthy
    ) {
      delete candidate.lastSyncError;
      candidate.syncHealth = 'healthy';
      candidate.lastSyncAttemptAt = nowIso;
      candidate.lastSyncedAt = nowIso;
      candidate.lastHealthySyncAt = nowIso;
      nextCursor = candidate;
    } else if (assessMailboxSyncHealth(candidate).healthy) {
      delete candidate.lastSyncError;
      if (adapterSynced) {
        const hasNewHealthyTs =
          typeof candidate.lastHealthySyncAt === 'string' &&
          candidate.lastHealthySyncAt.trim().length > 0 &&
          candidate.lastHealthySyncAt !== prevCursor.lastHealthySyncAt;
        const hasNewSyncedTs =
          typeof candidate.lastSyncedAt === 'string' &&
          candidate.lastSyncedAt.trim().length > 0 &&
          candidate.lastSyncedAt !== prevCursor.lastSyncedAt;
        candidate.syncHealth = 'healthy';
        candidate.lastSyncAttemptAt =
          typeof candidate.lastSyncAttemptAt === 'string' &&
          candidate.lastSyncAttemptAt.trim().length > 0 &&
          candidate.lastSyncAttemptAt !== prevCursor.lastSyncAttemptAt
            ? candidate.lastSyncAttemptAt
            : nowIso;
        candidate.lastSyncedAt = hasNewSyncedTs ? candidate.lastSyncedAt : nowIso;
        candidate.lastHealthySyncAt = hasNewHealthyTs ? candidate.lastHealthySyncAt : nowIso;
      }
      nextCursor = candidate;
    }
  }

  const redacted = rawMessages.map((m) => prepareMailboxMessage(m, tier));
  const { inbound, ...result } = await phase2.ingestMailboxMessages(actor, mailboxId, redacted, nextCursor);
  const effectiveCursor = nextCursor ?? mailbox.cursor_json;
  const syncHealth = assessMailboxSyncHealth(effectiveCursor);

  if (isLivePostgresPool(cfg.repo.pool) && rawMessages.length > 0) {
    const probeCandidates = rawMessages.filter(
      (m) => m.direction === 'inbound' && (hasReplyProbeMarker(m.subject) || Boolean(m.inReplyTo)),
    );
    if (probeCandidates.length > 0) {
      await mailboxBackfillRepo
        .matchInboundReplyProbesBatch(
          actor,
          mailboxId,
          probeCandidates.map((m) => ({
            toAddresses: m.toEmails,
            inReplyTo: m.inReplyTo ?? null,
            subject: m.subject,
            receivedAt: m.occurredAt,
          })),
        )
        .catch(() => []);
    }
  }

  const inboundClassifications: Array<Record<string, unknown>> = [];
  let ordinary = 0;
  for (const msg of rawMessages) {
    const event = inbound.get(msg.externalMessageId);
    if (!event || msg.direction !== 'inbound' || (!(msg.bodyText || msg.subject) && !event.metadataReviewRequired)) continue;
    inbound.delete(msg.externalMessageId);
    // Bound model requests without dropping replies after the sync cursor advances.
    const deterministicOnly = !event.withdrawal && ++ordinary > 10;
    const classified = await processInboundReplyIntent(workerDeps, actor, {
      fromEmail: msg.fromEmail,
      subject: msg.subject,
      bodyText: msg.bodyText ?? '',
      threadId: msg.threadId ?? undefined,
      externalMessageId: msg.externalMessageId,
    }, { mailboxEvent: { ...event, tier }, deterministicOnly }).catch(() => null);
    if (classified) {
      inboundClassifications.push({
        from_email: msg.fromEmail,
        intent: classified.classification.intent,
        proposal_id: classified.proposal ? String(classified.proposal.id) : null,
      });
    }
  }

  const optOutBodyDetectionAvailable = tier === 'full_content';
  return {
    ok: true,
    privacy_tier: tier,
    optOutBodyDetectionAvailable,
    opt_out_body_detection_available: optOutBodyDetectionAvailable,
    sync_health: syncHealth.syncHealth,
    has_pending_pages: syncHealth.hasPendingPages,
    ...result,
    inbound_classifications: inboundClassifications,
  };
}

export async function executeMailboxSendForActor(
  appCtx: CrmAppContext,
  actor: ActorContext,
  mailboxId: string,
  opts: {
    toEmail: string;
    subject: string;
    text: string;
    headers?: Record<string, string>;
    threadId?: string;
    inReplyTo?: string;
    references?: string[];
    idempotencyKey: string;
    explicitAccessToken?: string;
    persistPendingClaim?: boolean;
  },
) {
  const { cfg, mailboxAdapters, oauthBroker, oauthVault, phase2, shadow } = appCtx;
  const state = await phase2.getRecipientConsentAndDailyCount(actor, mailboxId, opts.toEmail);
  const mailbox = state.mailbox;
  const rawProvider = String(mailbox.provider ?? '');
  const provider = normalizeRepMailboxProvider(rawProvider);
  const mailboxStatus = String(mailbox.status ?? 'active');

  if (mailboxStatus === 'revoked' || mailboxStatus === 'error') {
    throw mailboxCredentialsUnavailableError(
      'sending',
      rawProvider || provider,
      mailboxId,
      `Mailbox status is '${mailboxStatus}'`,
    );
  }

  enforceRepSendPolicy({
    dailySentCount: state.dailySentCount,
    dailySendCap: Number(mailbox.daily_send_cap ?? 100),
    recipientConsentState: state.recipientConsentState,
    mailboxStatus,
  });

  if (provider === 'bcc') {
    throw new MailPolicyError('BCC_CAPTURE_ONLY', 'BCC mailboxes are capture-only and cannot send outbound email');
  }

  const senderEmail = String(mailbox.email_address);
  assertSafeHeaderValue(opts.subject, 'Subject');
  assertSafeHeaderValue(opts.toEmail, 'To');
  const safeThreadId =
    opts.threadId !== undefined ? assertSafeHeaderValue(opts.threadId, 'Thread-Id').trim() || undefined : undefined;
  const safeInReplyTo =
    opts.inReplyTo !== undefined ? assertSafeHeaderValue(opts.inReplyTo, 'In-Reply-To').trim() || undefined : undefined;
  const safeReferences = opts.references?.length
    ? opts.references.map((ref) => assertSafeHeaderValue(ref, 'References').trim()).filter(Boolean)
    : undefined;
  const outboundInput = {
    fromEmail: senderEmail,
    toEmail: opts.toEmail,
    subject: opts.subject,
    text: opts.text,
    ...(opts.headers ? { headers: opts.headers } : {}),
    ...(safeThreadId ? { threadId: safeThreadId } : {}),
    ...(safeInReplyTo ? { inReplyTo: safeInReplyTo } : {}),
    ...(safeReferences?.length ? { references: safeReferences } : {}),
    idempotencyKey: opts.idempotencyKey,
  };

  // Validate credentials and resolve transport BEFORE persisting the pre-send uncertain claim,
  // so disconnected mailboxes fail closed with 503 and 0 sync events.
  let resolvedOAuthToken: string | undefined;
  let resolvedOAuthAdapter: RepMailboxAdapter | undefined;
  let hasCustomOAuthAdapter = false;
  let customImapAdapter: RepMailboxAdapter | undefined;

  if (!shadow?.enabled) {
    if (provider === 'imap_smtp') {
      customImapAdapter = cfg.mailboxAdapters?.imap_smtp;
      if (!(customImapAdapter && mailboxAdapters.imap_smtp) && !mailbox.connect_binding_ref) {
        throw mailboxCredentialsUnavailableError(
          'sending',
          rawProvider || provider,
          mailboxId,
          'Missing IMAP/SMTP credential binding',
        );
      }
    } else if (provider === 'gmail' || provider === 'm365') {
      resolvedOAuthToken =
        opts.explicitAccessToken?.trim() ||
        (mailbox.connect_binding_ref
          ? await oauthBroker.resolveAccessToken(actor.orgId, String(mailbox.connect_binding_ref), {
              requiredOperation: 'send',
            })
          : undefined);
      const customAdapter = cfg.mailboxAdapters?.[provider];
      hasCustomOAuthAdapter = isCustomNonBuiltinMailboxAdapter(provider, customAdapter);
      if (!hasCustomOAuthAdapter && !resolvedOAuthToken) {
        throw mailboxCredentialsUnavailableError(
          'sending',
          rawProvider || provider,
          mailboxId,
          'Unable to resolve OAuth or Connect access token',
        );
      }
      resolvedOAuthAdapter = mailboxAdapters[provider];
      if (!resolvedOAuthAdapter) {
        throw mailboxCredentialsUnavailableError(
          'sending',
          rawProvider || provider,
          mailboxId,
          `No mailbox adapter configured for provider '${provider}'`,
        );
      }
    } else {
      throw mailboxCredentialsUnavailableError(
        'sending',
        rawProvider || provider,
        mailboxId,
        `Unsupported mailbox provider '${rawProvider || provider}'`,
      );
    }
  }

  const tier = String(mailbox.privacy_tier ?? 'metadata_only') as MailboxPrivacyTier;
  const dailySendCap = Number(mailbox.daily_send_cap ?? 100);
  const isSimulatedSend =
    Boolean(shadow?.enabled) ||
    (provider === 'imap_smtp' &&
      Boolean(customImapAdapter) &&
      (customImapAdapter as { simulated?: boolean }).simulated === true) ||
    ((provider === 'gmail' || provider === 'm365') &&
      hasCustomOAuthAdapter &&
      (cfg.mailboxAdapters?.[provider] as { simulated?: boolean } | undefined)?.simulated === true);

  const attemptedAt = new Date().toISOString();
  let reservedDailySendCount: number | null = null;
  if (!isSimulatedSend && isLivePostgresPool(cfg.repo.pool)) {
    const reserved = await reserveMailboxDailySendSlot(
      { pool: cfg.repo.pool, orgId: actor.orgId },
      { mailboxId, dailyCap: dailySendCap, now: new Date(attemptedAt) },
    );
    if (!reserved.allowed) {
      throw new MailPolicyError(
        'DAILY_SEND_CAP_REACHED',
        `Mailbox daily send cap reached (${reserved.sendCount}/${reserved.dailyCap})`,
      );
    }
    reservedDailySendCount = reserved.sendCount;
  }

  let pendingClaim: Awaited<ReturnType<CrmPhase2Repository['beginOutboundMailboxSend']>> | null = null;
  if (opts.persistPendingClaim) {
    try {
      pendingClaim = await phase2.beginOutboundMailboxSend(actor, {
        mailboxId,
        idempotencyKey: opts.idempotencyKey,
        toEmail: opts.toEmail,
        provider,
        privacyTier: tier,
        occurredAt: attemptedAt,
        threadId: safeThreadId ?? null,
        inReplyTo: safeInReplyTo ?? null,
        subjectMetadata: opts.subject,
      });
    } catch (claimErr) {
      if (reservedDailySendCount !== null && isLivePostgresPool(cfg.repo.pool)) {
        await releaseMailboxDailySendSlot(
          { pool: cfg.repo.pool, orgId: actor.orgId },
          { mailboxId, now: new Date(attemptedAt) },
        ).catch(() => {});
      }
      throw claimErr;
    }
  }

  let externalMessageId: string;
  let resolvedThreadId: string | null = safeThreadId ?? null;
  let resolvedRfcMessageId: string | null = null;
  let deliveryStatus: MailboxDeliveryStatus;
  let simulatedFlag = false;

  try {
    if (shadow?.enabled) {
      if (mailboxAdapters[provider]) {
        const sent = await mailboxAdapters[provider]!.send(outboundInput);
        externalMessageId = sent.externalMessageId;
        resolvedThreadId = sent.threadId ?? resolvedThreadId;
        resolvedRfcMessageId = sent.rfcMessageId ?? null;
      } else {
        const sunk = await dispatchCrmShadowWebhook(
          shadow,
          'mailbox_send',
          {
            mailboxId,
            provider,
            fromEmail: senderEmail,
            toEmail: opts.toEmail,
            subject: opts.subject,
            text: opts.text,
            threadId: safeThreadId ?? null,
            inReplyTo: safeInReplyTo ?? null,
            ...(safeReferences?.length ? { references: safeReferences } : {}),
            idempotencyKey: opts.idempotencyKey,
          },
          { idempotencyKey: opts.idempotencyKey, fetch: cfg.shadowFetch },
        );
        if (!sunk.ok) {
          throw new CrmDomainError(502, 'MAILBOX_DELIVERY_FAILED', sunk.error ?? 'CRM shadow mailbox send failed');
        }
        externalMessageId = sunk.receiptId;
      }
      deliveryStatus = 'simulated';
      simulatedFlag = true;
    } else if (provider === 'imap_smtp') {
      if (customImapAdapter && mailboxAdapters.imap_smtp) {
        const sent = await mailboxAdapters.imap_smtp.send(outboundInput);
        externalMessageId = sent.externalMessageId;
        resolvedThreadId = sent.threadId ?? resolvedThreadId;
        resolvedRfcMessageId = sent.rfcMessageId ?? null;
        simulatedFlag = (customImapAdapter as { simulated?: boolean }).simulated === true;
        deliveryStatus = simulatedFlag ? 'simulated' : 'provider_accepted';
      } else {
        const sent = await sendViaSealedImapSmtp(
          { vault: oauthVault, vaultMasterKey: cfg.vaultMasterKey },
          {
            orgId: actor.orgId,
            bindingRef: String(mailbox.connect_binding_ref),
            message: outboundInput,
          },
        );
        externalMessageId = sent.externalMessageId;
        resolvedThreadId = sent.threadId ?? resolvedThreadId;
        resolvedRfcMessageId = sent.rfcMessageId ?? null;
        deliveryStatus = 'provider_accepted';
      }
    } else {
      const sent = await resolvedOAuthAdapter!.send(outboundInput, { accessToken: resolvedOAuthToken });
      externalMessageId = sent.externalMessageId;
      resolvedThreadId = sent.threadId ?? resolvedThreadId;
      resolvedRfcMessageId = sent.rfcMessageId ?? null;
      simulatedFlag =
        hasCustomOAuthAdapter &&
        (cfg.mailboxAdapters?.[provider] as { simulated?: boolean } | undefined)?.simulated === true;
      deliveryStatus = simulatedFlag ? 'simulated' : 'provider_accepted';
    }
  } catch (err) {
    if (
      err instanceof MailPolicyError &&
      (err.code === 'IMAP_CREDENTIALS_UNAVAILABLE' ||
        err.code === 'IMAP_CREDENTIALS_UNSEAL_FAILED' ||
        err.code === 'MISSING_CONNECT_TOKEN' ||
        err.code === 'MAILBOX_INSUFFICIENT_SCOPE')
    ) {
      if (reservedDailySendCount !== null && isLivePostgresPool(cfg.repo.pool)) {
        await releaseMailboxDailySendSlot(
          { pool: cfg.repo.pool, orgId: actor.orgId },
          { mailboxId, now: new Date(attemptedAt) },
        ).catch(() => {});
      }
      if (pendingClaim) {
        await phase2
          .cancelPendingOutboundMailboxSend(actor, {
            mailboxId,
            pendingEventId: pendingClaim.pendingEventId,
            pendingExternalMessageId: pendingClaim.pendingExternalMessageId,
          })
          .catch(() => {});
      }
      if (err.code === 'MAILBOX_INSUFFICIENT_SCOPE') {
        throw new CrmDomainError(403, 'MAILBOX_INSUFFICIENT_SCOPE', err.message, {
          mailbox_id: mailboxId,
          provider: rawProvider || provider,
          reconnect_required: true,
          reconsent_required: true,
        });
      }
      throw mailboxCredentialsUnavailableError('sending', rawProvider || provider, mailboxId, err.message);
    }
    if (pendingClaim) {
      await phase2
        .recordUncertainOutboundMailboxSend(actor, {
          mailboxId,
          pendingEventId: pendingClaim.pendingEventId,
          pendingExternalMessageId: pendingClaim.pendingExternalMessageId,
          idempotencyKey: opts.idempotencyKey,
          provider,
          externalMessageId: null,
          deliveryStatus: null,
          toEmail: opts.toEmail,
          errorMessage: err instanceof Error ? err.message : String(err),
        })
        .catch(() => {});
    }
    throw err;
  }

  if (!externalMessageId || !externalMessageId.trim()) {
    if (pendingClaim) {
      await phase2
        .recordUncertainOutboundMailboxSend(actor, {
          mailboxId,
          pendingEventId: pendingClaim.pendingEventId,
          pendingExternalMessageId: pendingClaim.pendingExternalMessageId,
          idempotencyKey: opts.idempotencyKey,
          provider,
          externalMessageId: null,
          deliveryStatus,
          toEmail: opts.toEmail,
          errorMessage: 'Mail provider did not return a confirmed message identifier.',
        })
        .catch(() => {});
    }
    throw new CrmDomainError(
      502,
      'MAILBOX_DELIVERY_UNCONFIRMED',
      'Mail provider did not return a confirmed message identifier.',
    );
  }

  const classified = classifyMailDeliveryResult({
    provider,
    simulated: simulatedFlag,
    shadow: shadow?.enabled,
    delivery_status: deliveryStatus,
    messageId: externalMessageId,
  });

  return {
    state,
    mailbox,
    provider,
    senderEmail,
    tier,
    externalMessageId,
    threadId: resolvedThreadId,
    rfcMessageId: resolvedRfcMessageId,
    dailySentCount: reservedDailySendCount ?? state.dailySentCount + 1,
    pendingClaim,
    classified,
  };
}

export async function assertThreadReadable(
  appCtx: CrmAppContext,
  ctx: ActorContext,
  rawThreadKey: string,
) {
  const { cfg, resolveActorPolicy } = appCtx;
  const recordParsed = normalizeThreadKey(rawThreadKey);
  let parsed: { threadKey: string; objectSlug: string; recordId: string };
  if (recordParsed) {
    parsed = recordParsed;
  } else {
    const mbParsed = parseMailboxThreadKey(rawThreadKey);
    if (!mbParsed) {
      throw new CrmDomainError(
        422,
        'INVALID_THREAD_KEY',
        "threadKey must be formatted as '<object_slug>:<record_uuid>' or 'mailbox:<mailbox_uuid>:thread:<provider_thread_id>'",
      );
    }
    const res = await withOrgReadQuery<{
      object_slug: string | null;
      record_id: string | null;
      person_id: string | null;
      company_id: string | null;
    }>(
      cfg.repo.pool,
      ctx.orgId,
      `SELECT a.object_slug, a.record_id, e.person_id, e.company_id
       FROM public.crm_mailbox_sync_events e
       LEFT JOIN public.crm_activities a ON a.id = e.activity_id
       WHERE e.mailbox_id = $1::uuid AND e.provider_thread_id = $2
       ORDER BY e.occurred_at DESC, e.id DESC
       LIMIT 1`,
      [mbParsed.mailboxId, mbParsed.providerThreadId],
    );
    const row = res.rows[0];
    const objectSlug = row?.object_slug ?? (row?.person_id ? 'person' : row?.company_id ? 'company' : null);
    const recordId = row?.record_id ?? row?.person_id ?? row?.company_id ?? null;
    if (!objectSlug || !recordId) {
      throw new CrmDomainError(404, 'THREAD_NOT_FOUND', `Inbox thread '${mbParsed.threadKey}' not found`);
    }
    parsed = { threadKey: mbParsed.threadKey, objectSlug, recordId };
  }
  const policy = await resolveActorPolicy(ctx);
  assertObjectAccess(policy, parsed.objectSlug, 'read');
  const rec = await cfg.repo.getRecord(ctx, parsed.objectSlug, parsed.recordId);
  if (!matchesRowScope(rec.record, policy, parsed.objectSlug, ctx.actorId, ctx.teamIds ?? [])) {
    throw new CrmDomainError(403, 'RBAC_DENIED', 'You do not have access to this inbox thread');
  }
  return { parsed, policy, record: rec.record };
}

export async function updateInboxThreadStateForActor(
  appCtx: CrmAppContext,
  ctx: ActorContext,
  rawThreadKey: string,
  input: {
    status?: 'open' | 'snoozed' | 'closed';
    assignee_actor_id?: string | null;
    priority?: 'normal' | 'high' | 'urgent';
    snoozed_until?: string | null;
    tags?: string[];
  },
) {
  const { events, notifyAndBroadcast, v22 } = appCtx;
  if (ctx.role === 'read_only') {
    throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot update inbox thread state');
  }
  const { parsed } = await assertThreadReadable(appCtx, ctx, rawThreadKey);
  const state = await v22.upsertThreadState(ctx, {
    thread_key: parsed.threadKey,
    object_slug: parsed.objectSlug,
    record_id: parsed.recordId,
    status: input.status,
    assignee_actor_id: input.assignee_actor_id,
    priority: input.priority,
    snoozed_until: input.snoozed_until,
    tags: input.tags,
  });
  if (input.assignee_actor_id && input.assignee_actor_id !== ctx.actorId) {
    await notifyAndBroadcast(ctx, {
      recipient_actor_id: input.assignee_actor_id,
      kind: 'mention',
      title: `Inbox thread assigned to you`,
      body: `${ctx.actorId} assigned ${parsed.threadKey} to you (${state.status}, ${state.priority} priority).`,
      object_slug: parsed.objectSlug,
      record_id: parsed.recordId,
      href: '/inbox',
    });
  }
  await events.emit(ctx.orgId, 'crm_inbox_thread_updated', {
    thread_key: parsed.threadKey,
    status: state.status,
    assignee_actor_id: state.assignee_actor_id,
    priority: state.priority,
  });
  return { state };
}

export async function addInboxThreadNoteForActor(
  appCtx: CrmAppContext,
  ctx: ActorContext,
  rawThreadKey: string,
  input: { body_text: string; author_name?: string },
) {
  const { notifyAndBroadcast, v22 } = appCtx;
  if (ctx.role === 'read_only') {
    throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot add internal inbox notes');
  }
  const { parsed } = await assertThreadReadable(appCtx, ctx, rawThreadKey);
  const note = await v22.addThreadNote(ctx, {
    thread_key: parsed.threadKey,
    body_text: input.body_text,
    author_name: input.author_name ?? ctx.actorId,
  });
  const mentions = Array.isArray(note.mentions_json) ? note.mentions_json : [];
  for (const handle of mentions) {
    if (handle !== ctx.actorId.toLowerCase()) {
      await notifyAndBroadcast(ctx, {
        recipient_actor_id: handle,
        kind: 'mention',
        title: `${input.author_name ?? ctx.actorId} mentioned you in an internal inbox note`,
        body: input.body_text.slice(0, 220),
        object_slug: parsed.objectSlug,
        record_id: parsed.recordId,
        href: '/inbox',
      });
    }
  }
  return { note, mentions };
}

export async function draftInboxCopilotForActor(
  appCtx: CrmAppContext,
  ctx: ActorContext,
  rawThreadKey: string,
  input: { tone?: InboxCopilotTone; instruction?: string },
) {
  const { cfg, v22 } = appCtx;
  const { parsed, record } = await assertThreadReadable(appCtx, ctx, rawThreadKey);
  const [threads, notes] = await Promise.all([
    appCtx.mcpRuntime.listInboxThreads(ctx, { limit: 100 }),
    v22.listThreadNotes(ctx, parsed.threadKey),
  ]);
  const thread = threads.find((t) => t.thread_key === parsed.threadKey);
  let companyName: string | null = null;
  if (parsed.objectSlug === 'company') {
    companyName = String(record.name ?? '') || null;
  } else if (record.company_id) {
    const comp = await cfg.repo.getRecord(ctx, 'company', String(record.company_id)).catch(() => null);
    companyName = comp ? String(comp.record.name ?? '') || null : null;
  }
  const draft = await draftInboxCopilotReply(cfg.ai, {
    threadKey: parsed.threadKey,
    objectSlug: parsed.objectSlug,
    recordId: parsed.recordId,
    recordTitle:
      thread?.record_title ??
      String(
        record.title ??
          record.name ??
          (`${String(record.first_name ?? '')} ${String(record.last_name ?? '')}`.trim() || parsed.threadKey),
      ),
    contactEmail: thread?.contact_email ?? (typeof record.primary_email_norm === 'string' ? record.primary_email_norm : null),
    contactName:
      parsed.objectSlug === 'person'
        ? `${String(record.first_name ?? '')} ${String(record.last_name ?? '')}`.trim() || null
        : null,
    companyName,
    dealStage: parsed.objectSlug === 'deal' && typeof record.stage_slug === 'string' ? record.stage_slug : null,
    dealAmountCents:
      parsed.objectSlug === 'deal' && Number.isFinite(Number(record.amount_cents))
        ? Number(record.amount_cents)
        : null,
    latestSubject: thread?.latest_subject ?? `Update on ${String(record.title ?? record.name ?? parsed.objectSlug)}`,
    messages: (thread?.messages ?? []).map((m) => ({
      direction: m.direction,
      summary: m.summary,
      body_text: m.body_text ?? null,
      occurred_at: String(m.occurred_at),
    })),
    internalNotes: notes.map((n) => ({
      author_actor_id: n.author_actor_id,
      author_name: n.author_name,
      body_text: n.body_text,
      created_at: new Date(n.created_at).toISOString(),
    })),
    tone: input.tone,
    instruction: input.instruction ?? null,
    senderName: ctx.actorId,
  });
  return { draft };
}
