import {
  acceptPublicQuoteSchema,
  assertObjectAccess,
  createAbmRoomRequestSchema,
  createPriceBookSchema,
  createProductSchema,
  createQuoteRequestSchema,
  getObjectRule,
  matchesRowScope,
  priceQuotePreviewSchema,
  publicQuoteCheckoutSchema,
  publicQuoteDocumentSubmitSchema,
  RbacDeniedError,
  upsertFxRateSchema,
} from '@archwayai/crm-contracts';
import { mintSignedPortalToken, renderQuotePdfWithMeta, verifySignedPortalToken } from '@archwayai/crm-contracts/server';
import {
  type ActorContext,
  completeRestIdempotencyKeyOnClient,
  CrmDealRoomRepository,
  CrmDomainError,
  type MilestoneStatus,
} from '@archwayai/crm-db';
import {
  assertQuoteIssuable,
  buildQuoteIssueWarrantBinding,
  buildRecordUpdateWarrantBinding,
  deliverQuoteProposalEmail,
  executeGovernedQuoteSend,
} from '@archwayai/crm-mcp';
import type { ApiApp, CrmAppContext } from '../app-context.js';
import { handleCommercePaymentWebhook } from '../routes-gtm-compat.js';
import { isAgentActor, sanitizePublicHttpsUrl } from '../services/workspace-helpers.js';

export function registerQuotesAndDealRoomRoutes(app: ApiApp, appCtx: CrmAppContext): void {
  const {
    buyerEffectOutbox,
    buyerEffects,
    cfg,
    commerceWebhookSecret,
    dealRoom,
    effectiveLedger,
    events,
    localLedger,
    mcpRuntime,
    notifyAndBroadcast,
    phase2,
    portalSecret,
    portalsBaseUrl,
    resolveActorPolicy,
    revenue,
    stripeWebhookSecret,
    v20,
    workspace,
  } = appCtx;

  const assertDealRoomReadable = async (actor: ActorContext, dealId: string) => {
    const policy = await resolveActorPolicy(actor);
    assertObjectAccess(policy, 'deal', 'read');
    if (getObjectRule(policy, 'deal').row_scope !== 'all') {
      const { record } = await cfg.repo.getRecord(actor, 'deal', dealId);
      if (!matchesRowScope(record, policy, 'deal', actor.actorId, actor.teamIds ?? [])) {
        throw new RbacDeniedError('RBAC_OBJECT_FORBIDDEN', `Role policy restricts access to deal '${dealId}'`);
      }
    }
    return policy;
  };

  const sanitizePublicQuote = (quote: Record<string, unknown>): Record<string, unknown> => {
    const {
      delivery_attempts_json: _deliveryAttempts,
      delivery_status: _deliveryStatus,
      buyer_room_url: _buyerRoomUrl,
      ledger_action_id: _ledgerActionId,
      ledger_receipt_id: _ledgerReceiptId,
      provider_message_id: _providerMessageId,
      ...publicQuote
    } = quote;
    return publicQuote;
  };

  app.post('/v1/deals/:dealId/request-stage-approval', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot request deal stage approvals');
    }
    const dealId = c.req.param('dealId');
    const body = (await c.req.json().catch(() => ({}))) as {
      target_stage?: string;
      patch?: Record<string, unknown>;
    };
    const targetStage = String(body.target_stage ?? '').trim();
    if (!targetStage) {
      throw new CrmDomainError(422, 'INVALID_REQUEST', 'target_stage is required');
    }

    const { record: deal } = await cfg.repo.getRecord(actor, 'deal', dealId);
    if (!effectiveLedger) {
      throw new CrmDomainError(
        403,
        'LEDGER_REQUIRED',
        'Archway Action Ledger must be configured to request stage approval warrants',
      );
    }

    const patch = { ...(body.patch ?? {}), stage_slug: targetStage };
    const binding = buildRecordUpdateWarrantBinding({
      objectSlug: 'deal',
      recordId: String(deal.id),
      subject: `org:${actor.orgId}`,
      patch,
    });
    const proposal = await effectiveLedger.propose({
      action: binding.action,
      target: binding.target,
      subject: binding.subject,
      input: binding.input,
      risk: 'high',
      amountCents: Number(deal.amount_cents ?? 0),
      currency: String(deal.currency ?? 'USD'),
      idempotencyKey: `crm_stage_req_${actor.orgId}_${String(deal.id)}_${targetStage}_${binding.inputDigest.slice(0, 16)}`,
    });

    if (proposal.status === 'denied') {
      throw new CrmDomainError(403, 'ACTION_DENIED', proposal.reason);
    }

    if (proposal.status === 'pending_approval') {
      await cfg.repo.createActivity(actor, {
        object_slug: 'deal',
        record_id: String(deal.id),
        kind: 'note',
        summary: `Requested Action Ledger warrant to move deal to '${targetStage}' (${proposal.actionId})`,
      });
      await events.emit(actor.orgId, 'crm_approval_requested', {
        kind: 'deal_stage',
        deal_id: String(deal.id),
        deal_title: String(deal.title ?? ''),
        from_stage: String(deal.stage_slug ?? ''),
        to_stage: targetStage,
        action_id: proposal.actionId,
        approval_url: proposal.approvalUrl,
        occurred_at: new Date().toISOString(),
      });
      return c.json(
        {
          ok: true,
          status: 'pending_approval',
          actionId: proposal.actionId,
          approvalUrl: proposal.approvalUrl,
        },
        202,
      );
    }

    if (effectiveLedger === localLedger && localLedger) {
      const verified = await localLedger.verifyWarrant(proposal.warrantToken, binding.action, {
        target: binding.target,
        subject: binding.subject,
        inputDigest: binding.inputDigest,
      });
      if (!verified.valid) {
        throw new CrmDomainError(403, 'INVALID_WARRANT', verified.reason ?? 'Invalid local warrant');
      }
    }

    const updated = await cfg.repo.updateRecord(
      actor,
      'deal',
      dealId,
      patch,
      { hasApprovalWarrant: true },
    );
    const receipt = await effectiveLedger.complete(
      proposal.actionId,
      proposal.warrantToken,
      'succeeded',
      String(updated.id),
    );
    await events.emit(actor.orgId, 'crm_deal_stage_changed', {
      deal_id: String(updated.id),
      pipeline_slug: String(updated.pipeline_slug ?? ''),
      from_stage: String(deal.stage_slug ?? ''),
      to_stage: String(updated.stage_slug ?? targetStage),
      amount_cents: Number(updated.amount_cents ?? 0),
      currency: String(updated.currency ?? 'USD'),
      ledger_action_id: proposal.actionId,
      ledger_receipt_id: receipt.receiptId,
      occurred_at: new Date().toISOString(),
    });
    return c.json({
      ok: true,
      status: 'approved',
      record: updated,
      actionId: proposal.actionId,
      ledgerReceiptId: receipt.receiptId,
    });
  });

  app.post('/v1/deals/:dealId/quotes', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot create quotes');
    const dealId = c.req.param('dealId');
    const parsed = createQuoteRequestSchema.parse(await c.req.json());
    const out = await cfg.repo.createQuote(actor, dealId, parsed);
    await events.emit(actor.orgId, 'crm_quote_created', {
      quote_id: String(out.quote.id),
      deal_id: dealId,
      version_num: Number(out.quote.version_num),
      total_cents: Number(out.quote.total_cents),
      currency: String(out.quote.currency),
      occurred_at: new Date().toISOString(),
    });
    return c.json({ ok: true, ...out }, 201);
  });

  app.post('/v1/quotes/:quoteId/decide', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot decide quotes');
    }
    const quoteId = c.req.param('quoteId');
    const body = (await c.req.json().catch(() => ({}))) as {
      decision?: string;
      reason_code?: string;
      note?: string;
      recipient_email?: string;
      warrant_token?: string;
    };

    if (body.decision === 'decline') {
      const reasonCode = String(body.reason_code ?? 'wrong_judgment').trim() || 'wrong_judgment';
      const quote = await cfg.repo.markQuoteDeclined(actor, quoteId, {
        reasonCode,
        note: body.note ? String(body.note) : undefined,
      });
      await events.emit(actor.orgId, 'crm_quote_declined', {
        quote_id: String(quote.id),
        deal_id: String(quote.deal_id),
        version_num: Number(quote.version_num),
        reason_code: reasonCode,
        occurred_at: new Date().toISOString(),
      });
      return c.json({ ok: true, status: 'superseded', quote });
    }

    if (body.decision !== 'approve') {
      throw new CrmDomainError(422, 'INVALID_DECISION', "decision must be 'approve' or 'decline'");
    }

    const quote = await cfg.repo.getQuote(actor, quoteId);
    assertQuoteIssuable(quote);
    const recipient = body.recipient_email ?? (quote.recipient_email ? String(quote.recipient_email) : '');
    if (!recipient) {
      throw new CrmDomainError(422, 'MISSING_RECIPIENT', 'recipient_email is required to approve & send quote');
    }

    if (effectiveLedger) {
      const explicitWarrant = body.warrant_token ?? c.req.header('x-archway-warrant') ?? undefined;
      if (explicitWarrant) {
        const out = await executeGovernedQuoteSend(mcpRuntime, actor, quote, recipient, explicitWarrant);
        if (!out.simulated) {
          await events.emit(actor.orgId, 'crm_quote_issued', {
            quote_id: String(quote.id),
            deal_id: String(quote.deal_id),
            version_num: Number(quote.version_num),
            total_cents: Number(quote.total_cents),
            currency: String(quote.currency),
            provider: out.provider,
            ledger_receipt_id: out.ledgerReceiptId,
            occurred_at: new Date().toISOString(),
          });
        }
        return c.json({ ok: true, ...out });
      }

      const binding = buildQuoteIssueWarrantBinding(quote, recipient);
      const proposal = await effectiveLedger.propose({
        action: binding.action,
        target: binding.target,
        subject: binding.subject,
        input: binding.input,
        risk: 'high',
        amountCents: Number(quote.total_cents),
        currency: String(quote.currency),
        idempotencyKey: `crm_quote_decide_${actor.orgId}_${String(quote.id)}_v${String(quote.version_num)}`,
      });

      if (proposal.status === 'denied') {
        throw new CrmDomainError(403, 'ACTION_DENIED', proposal.reason);
      }

      if (proposal.status === 'pending_approval') {
        const pendingQuote = await cfg.repo.markQuotePendingApproval(actor, quoteId, {
          ledgerActionId: proposal.actionId,
          approvalUrl: proposal.approvalUrl,
        });
        await events.emit(actor.orgId, 'crm_approval_requested', {
          kind: 'quote',
          quote_id: String(quote.id),
          deal_id: String(quote.deal_id),
          version_num: Number(quote.version_num),
          total_cents: Number(quote.total_cents),
          currency: String(quote.currency),
          action_id: proposal.actionId,
          approval_url: proposal.approvalUrl,
          occurred_at: new Date().toISOString(),
        });
        return c.json(
          {
            ok: true,
            status: 'pending_approval',
            actionId: proposal.actionId,
            approvalUrl: proposal.approvalUrl,
            quote: pendingQuote,
          },
          202,
        );
      }

      const out = await executeGovernedQuoteSend(mcpRuntime, actor, quote, recipient, proposal.warrantToken);
      if (!out.simulated) {
        await events.emit(actor.orgId, 'crm_quote_issued', {
          quote_id: String(quote.id),
          deal_id: String(quote.deal_id),
          version_num: Number(quote.version_num),
          total_cents: Number(quote.total_cents),
          currency: String(quote.currency),
          provider: out.provider,
          ledger_receipt_id: out.ledgerReceiptId,
          occurred_at: new Date().toISOString(),
        });
      }
      return c.json({ ok: true, ...out });
    }

    // Standalone open-source fallback when no Action Ledger is wired: admin-only direct send
    if (actor.role !== 'admin') {
      throw new CrmDomainError(
        403,
        'LEDGER_REQUIRED',
        'Admin role or configured Action Ledger is required to issue quotes',
      );
    }
    const directReceiptId = `direct_rcpt_${Date.now()}`;
    const out = await deliverQuoteProposalEmail(mcpRuntime, actor, quote, recipient, {
      idempotencyKey: `quote_direct_${String(quote.id)}_v${String(quote.version_num)}`,
      ledgerActionId: `direct_${actor.actorId}`,
      ledgerReceiptId: directReceiptId,
    });
    if (!out.simulated) {
      await events.emit(actor.orgId, 'crm_quote_issued', {
        quote_id: String(quote.id),
        deal_id: String(quote.deal_id),
        version_num: Number(quote.version_num),
        total_cents: Number(quote.total_cents),
        currency: String(quote.currency),
        provider: out.provider,
        ledger_receipt_id: directReceiptId,
        occurred_at: new Date().toISOString(),
      });
    }
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/quotes/:quoteId/issue', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot issue quotes');
    const quoteId = c.req.param('quoteId');
    const body = (await c.req.json()) as { recipient_email?: string; warrant_token?: string };
    const quote = await cfg.repo.getQuote(actor, quoteId);
    assertQuoteIssuable(quote);
    const recipient = body.recipient_email ?? (quote.recipient_email ? String(quote.recipient_email) : '');
    if (!recipient) throw new CrmDomainError(422, 'MISSING_RECIPIENT', 'recipient_email is required to issue quote');

    let warrantToken = body.warrant_token ?? c.req.header('x-archway-warrant');
    if (!warrantToken && localLedger && !cfg.ledger && !isAgentActor(actor) && actor.role === 'admin') {
      const binding = buildQuoteIssueWarrantBinding(quote, recipient);
      const proposal = await localLedger.propose({
        action: binding.action,
        target: binding.target,
        subject: binding.subject,
        input: binding.input,
        risk: 'high',
        amountCents: Number(quote.total_cents),
        currency: String(quote.currency),
        idempotencyKey: `crm_quote_issue_${actor.orgId}_${String(quote.id)}_v${String(quote.version_num)}`,
      });
      if (proposal.status === 'approved') {
        warrantToken = proposal.warrantToken;
      }
    }
    if (!warrantToken) {
      throw new CrmDomainError(403, 'WARRANT_REQUIRED', 'Issuing a quote requires a verified Action Ledger warrant');
    }

    const idemCtx = c.get('restIdempotency');
    let completedIdemInTx = false;
    const out = await executeGovernedQuoteSend(mcpRuntime, actor, quote, recipient, warrantToken, {
      restIdempotencyKey: idemCtx?.idempotencyKey ?? null,
      ...(idemCtx
        ? {
            onBeforeCommitTx: async (client, committedResponse) => {
              const claimToken = await idemCtx.pauseHeartbeat();
              completedIdemInTx = await completeRestIdempotencyKeyOnClient(client, actor.orgId, {
                actorScope: idemCtx.actorScope,
                idempotencyKey: idemCtx.idempotencyKey,
                requestDigestSha256: idemCtx.requestDigestSha256,
                claimToken,
                statusCode: 200,
                contentType: 'application/json; charset=utf-8',
                responseBody: JSON.stringify({ ok: true, ...committedResponse }),
                ttlMs: idemCtx.ttlMs,
              });
            },
          }
        : {}),
    });
    if (completedIdemInTx && idemCtx) {
      idemCtx.markCompletedInTx();
    }
    if (!out.simulated) {
      await events.emit(actor.orgId, 'crm_quote_issued', {
        quote_id: String(quote.id),
        deal_id: String(quote.deal_id),
        version_num: Number(quote.version_num),
        total_cents: Number(quote.total_cents),
        currency: String(quote.currency),
        occurred_at: new Date().toISOString(),
      });
    }
    return c.json({ ok: true, ...out });
  });

  app.post('/v1/abm/rooms', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot generate 1:1 ABM buyer rooms');
    }
    const parsed = createAbmRoomRequestSchema.parse(await c.req.json().catch(() => ({})));
    if (!parsed.company_id && !parsed.deal_id && !parsed.quote_id) {
      throw new CrmDomainError(
        422,
        'INVALID_REQUEST',
        'Provide quote_id, deal_id, or company_id to generate a 1:1 buyer room',
      );
    }

    const expiresAt = new Date(Date.now() + parsed.expires_in_hours * 3_600_000).toISOString();
    const safeBooking = sanitizePublicHttpsUrl(parsed.booking_url);

    let roomResult: {
      reused: boolean;
      quoteCreated: boolean;
      dealId: string;
      companyId: string | null;
      companyName: string;
      quoteId: string;
      token: string;
      portalUrl: string;
      portal: Record<string, unknown>;
    };

    if (typeof cfg.repo.issueBuyerRoomAtomic === 'function') {
      roomResult = await cfg.repo.issueBuyerRoomAtomic(actor, {
        companyId: parsed.company_id ?? null,
        dealId: parsed.deal_id ?? null,
        quoteId: parsed.quote_id ?? null,
        createDraftQuote: parsed.create_draft_quote,
        quoteTitle: parsed.quote_title ?? null,
        packagePreset: parsed.package_preset,
        currency: parsed.currency ?? null,
        lineItems: parsed.line_items,
        syncToDeal: parsed.sync_to_deal,
        confirmOverwriteDealValue: parsed.confirm_overwrite_deal_value,
        allowClosedDealRevision: parsed.allow_closed_deal_revision,
        headline: parsed.headline ?? null,
        welcomeNote: parsed.welcome_note ?? null,
        bookingUrl: safeBooking,
        expiresAt,
        portalsBaseUrl,
        mintToken: () => mintSignedPortalToken(actor.orgId, portalSecret),
        verifyToken: (rawToken) => verifySignedPortalToken(rawToken, portalSecret),
      });
    } else {
      // Fallback for unit tests injecting a lightweight mock repository: enforces identical domain boundaries.
      const ELIGIBLE_OPEN_QUOTES = new Set(['draft', 'pending_approval', 'sent']);
      const QUOTE_ROOM_TOKEN_RE =
        /\/q\/(pt1\.[A-Za-z0-9_-]{1,128}\.[0-9a-f]{24}\.[0-9a-f]{16})(?:[?#]|$)/;

      let dealId = parsed.deal_id ?? null;
      let companyId = parsed.company_id ?? null;
      let companyName = 'Your Team';
      let dealTitle = '';
      let dealCurrency = 'USD';
      let dealStatus = 'open';
      let existingAmountCents = 0;
      let explicitQuote: Record<string, unknown> | null = null;

      if (parsed.quote_id && typeof cfg.repo.getQuote === 'function') {
        explicitQuote = await cfg.repo.getQuote(actor, parsed.quote_id);
        const qDealId = String(explicitQuote.deal_id);
        if (dealId && dealId !== qDealId) {
          throw new CrmDomainError(
            422,
            'QUOTE_DEAL_MISMATCH',
            `Quote '${parsed.quote_id}' does not belong to deal '${dealId}'`,
          );
        }
        dealId = qDealId;
      }

      let deal360: Awaited<ReturnType<typeof cfg.repo.getRecordContext>> | null = null;

      if (dealId) {
        deal360 = await cfg.repo.getRecordContext(actor, 'deal', dealId);
        const d = deal360.record as Record<string, unknown>;
        dealTitle = String(d.title ?? 'Proposal');
        dealStatus = String(d.status ?? 'open').toLowerCase();
        dealCurrency =
          typeof d.currency === 'string' && d.currency.trim() ? d.currency.trim().toUpperCase() : 'USD';
        existingAmountCents = Number(d.amount_cents ?? 0);
        const comp = (deal360.related?.company as Record<string, unknown> | null) ?? null;
        if (comp?.id) companyId = String(comp.id);
        if (comp?.name) companyName = String(comp.name);
        else companyName = dealTitle;
      } else if (companyId) {
        const ctx360 = await cfg.repo.getRecordContext(actor, 'company', companyId);
        const comp = ctx360.record as Record<string, unknown>;
        companyName = String(comp.name ?? 'Prospect Account');
        const existingDeals = (Array.isArray(ctx360.related?.deals) ? ctx360.related.deals : []) as Array<
          Record<string, unknown>
        >;
        const openDeals = existingDeals.filter((d) => String(d.status ?? 'open').toLowerCase() === 'open');
        if (openDeals.length === 0) {
          if (existingDeals.length > 0) {
            throw new CrmDomainError(
              409,
              'DEAL_ALREADY_CLOSED',
              'Company has no open deal; closed deals cannot be shared into a buyer room without an explicit revision workflow.',
              { company_id: companyId },
            );
          }
          throw new CrmDomainError(
            409,
            'QUOTE_REQUIRED_FOR_BUYER_ROOM',
            'Create a draft quote first before sharing a buyer room',
            { company_id: companyId },
          );
        }
        const selected = openDeals[0]!;
        dealId = String(selected.id);
        deal360 = await cfg.repo.getRecordContext(actor, 'deal', dealId);
        const d = deal360.record as Record<string, unknown>;
        dealTitle = String(d.title ?? `${companyName} Proposal`);
        dealStatus = String(d.status ?? 'open').toLowerCase();
        dealCurrency =
          typeof d.currency === 'string' && d.currency.trim() ? d.currency.trim().toUpperCase() : 'USD';
        existingAmountCents = Number(d.amount_cents ?? 0);
      }

      if (!dealId || !deal360) {
        throw new CrmDomainError(404, 'DEAL_NOT_FOUND', 'Could not resolve a deal for this 1:1 buyer room');
      }
      if ((dealStatus === 'won' || dealStatus === 'lost') && !parsed.allow_closed_deal_revision) {
        throw new CrmDomainError(
          409,
          'DEAL_ALREADY_CLOSED',
          'Cannot share a buyer room for a closed deal without an explicit revision workflow.',
          { deal_id: dealId, status: dealStatus },
        );
      }

      const existingQuotes = (Array.isArray(deal360.related?.quotes) ? deal360.related.quotes : []) as Array<
        Record<string, unknown>
      >;
      let targetQuote: Record<string, unknown> | null = explicitQuote;
      let quoteCreated = false;

      if (targetQuote) {
        const qStatus = String(targetQuote.status ?? '');
        const allowedExplicit =
          ELIGIBLE_OPEN_QUOTES.has(qStatus) ||
          (parsed.allow_closed_deal_revision === true && qStatus === 'accepted');
        if (!allowedExplicit) {
          throw new CrmDomainError(
            409,
            'QUOTE_NOT_ELIGIBLE',
            `Quote '${String(targetQuote.id)}' has status '${qStatus}' and cannot be shared in a buyer room`,
          );
        }
      } else {
        targetQuote =
          existingQuotes.find((q) => ELIGIBLE_OPEN_QUOTES.has(String(q.status ?? 'draft').toLowerCase())) ?? null;
      }

      if (!targetQuote) {
        if (!parsed.create_draft_quote) {
          throw new CrmDomainError(
            409,
            'QUOTE_REQUIRED_FOR_BUYER_ROOM',
            'Create a draft quote first before sharing a buyer room',
            { deal_id: dealId, company_id: companyId, deal_currency: dealCurrency },
          );
        }
        const shouldSyncToDeal = parsed.sync_to_deal === true;
        if (shouldSyncToDeal && parsed.confirm_overwrite_deal_value !== true) {
          throw new CrmDomainError(
            409,
            'DEAL_OVERWRITE_CONFIRMATION_REQUIRED',
            'Explicit confirm_overwrite_deal_value: true is required when sync_to_deal is enabled for buyer room creation',
            { deal_id: dealId },
          );
        }

        let quoteCurrency = dealCurrency;
        let lineItemsToCreate: Array<{
          name: string;
          sku?: string;
          quantity: number;
          unit_price_cents: number;
          discount_bps?: number;
          billing_interval?: string;
          billing_frequency?: string;
          commerce_variant_id?: string;
          selling_plan_id?: string;
        }>;

        if (parsed.line_items && parsed.line_items.length > 0) {
          if (!parsed.currency) {
            throw new CrmDomainError(
              422,
              'CURRENCY_REQUIRED',
              `Explicit currency matching the deal currency (${dealCurrency}) is required when creating a draft quote`,
              { deal_currency: dealCurrency },
            );
          }
          const reqCurrency = parsed.currency.trim().toUpperCase();
          if (reqCurrency !== dealCurrency && !(shouldSyncToDeal && parsed.confirm_overwrite_deal_value === true)) {
            throw new CrmDomainError(
              422,
              'QUOTE_CURRENCY_MISMATCH',
              `Draft quote currency '${reqCurrency}' must match deal currency '${dealCurrency}'`,
              { deal_currency: dealCurrency, requested_currency: reqCurrency },
            );
          }
          quoteCurrency = reqCurrency;
          lineItemsToCreate = parsed.line_items;
        } else if (parsed.package_preset === 'custom_quote' && Number.isSafeInteger(existingAmountCents) && existingAmountCents > 0) {
          if (
            parsed.currency &&
            parsed.currency.trim().toUpperCase() !== dealCurrency &&
            !(shouldSyncToDeal && parsed.confirm_overwrite_deal_value === true)
          ) {
            throw new CrmDomainError(
              422,
              'QUOTE_CURRENCY_MISMATCH',
              `Draft quote currency '${parsed.currency.trim().toUpperCase()}' must match deal currency '${dealCurrency}'`,
              { deal_currency: dealCurrency, requested_currency: parsed.currency.trim().toUpperCase() },
            );
          }
          quoteCurrency = dealCurrency;
          lineItemsToCreate = [
            {
              name: dealTitle || `${companyName} Tailored Scope`,
              sku: 'ABM-CUSTOM',
              quantity: 1,
              unit_price_cents: existingAmountCents,
              discount_bps: 0,
              billing_interval: 'one_time',
              billing_frequency: 'one_time',
            },
          ];
        } else {
          throw new CrmDomainError(
            422,
            'LINE_ITEMS_REQUIRED',
            `Explicit line_items and currency matching the deal (${dealCurrency}) are required when create_draft_quote is true`,
            { deal_currency: dealCurrency },
          );
        }

        const createdQuote = await cfg.repo.createQuote(actor, dealId, {
          title: parsed.quote_title?.trim() || parsed.headline?.trim() || `Prepared exclusively for ${companyName}`,
          currency: quoteCurrency,
          sync_to_deal: shouldSyncToDeal && parsed.confirm_overwrite_deal_value === true,
          line_items: lineItemsToCreate,
        });
        targetQuote = createdQuote.quote;
        quoteCreated = true;
      }

      const quoteId = String(targetQuote.id);
      const existingRoomUrl =
        typeof targetQuote.buyer_room_url === 'string' ? targetQuote.buyer_room_url.trim() : '';
      const existingTokenMatch = QUOTE_ROOM_TOKEN_RE.exec(existingRoomUrl);
      let reusedPortal: Record<string, unknown> | null = null;
      let reusedToken: string | null = null;
      if (existingTokenMatch?.[1] && typeof phase2.findActiveQuoteRoomToken === 'function') {
        const verified = verifySignedPortalToken(existingTokenMatch[1], portalSecret);
        if (verified.ok && verified.orgId === actor.orgId) {
          const active = await phase2.findActiveQuoteRoomToken(actor, quoteId, verified.tokenSha256);
          if (active) {
            reusedPortal = active;
            reusedToken = existingTokenMatch[1];
          }
        }
      }

      if (reusedPortal && reusedToken) {
        roomResult = {
          reused: true,
          quoteCreated: false,
          dealId,
          companyId,
          companyName,
          quoteId,
          token: reusedToken,
          portalUrl: `${portalsBaseUrl}/q/${reusedToken}`,
          portal: reusedPortal,
        };
      } else {
        const minted = mintSignedPortalToken(actor.orgId, portalSecret);
        const abmHeadline = parsed.headline?.trim() || `Prepared exclusively for ${companyName}`;
        const abmWelcomeNote =
          parsed.welcome_note?.trim() ||
          `We assembled this interactive proposal, Mutual Action Plan, and technical hub specifically for ${companyName}. Review scope, share security or procurement docs, or lock in a walkthrough below.`;
        const portalRecord = await phase2.createPortalToken(actor, {
          kind: 'quote_room',
          slug: `abm_${companyName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 42) || 'room'}`,
          target_object_slug: 'quote',
          target_record_id: quoteId,
          tokenSha256: minted.tokenSha256,
          expiresAt,
          config: {
            abm_microsite: true,
            abm_headline: abmHeadline,
            abm_welcome_note: abmWelcomeNote,
            ...(safeBooking ? { booking_url: safeBooking } : {}),
          },
        });
        roomResult = {
          reused: false,
          quoteCreated,
          dealId,
          companyId,
          companyName,
          quoteId,
          token: minted.rawToken,
          portalUrl: `${portalsBaseUrl}/q/${minted.rawToken}`,
          portal: portalRecord,
        };
      }
    }

    if (!roomResult.reused) {
      const existingMilestones = await dealRoom.listMilestones(actor.orgId, roomResult.dealId).catch(() => []);
      if (existingMilestones.length === 0) {
        const plusDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
        await dealRoom
          .upsertMilestone(actor, roomResult.dealId, {
            title: `Live walkthrough & scope alignment with ${roomResult.companyName}`,
            owner_side: 'joint',
            due_date: plusDays(5),
            status: 'in_progress',
            position: 0,
          })
          .catch(() => null);
        await dealRoom
          .upsertMilestone(actor, roomResult.dealId, {
            title: 'Security, SOC 2 & order form sign-off',
            owner_side: 'buyer',
            due_date: plusDays(12),
            status: 'pending',
            position: 1,
          })
          .catch(() => null);
        await dealRoom
          .upsertMilestone(actor, roomResult.dealId, {
            title: 'White-glove onboarding & go-live kickoff',
            owner_side: 'seller',
            due_date: plusDays(21),
            status: 'pending',
            position: 2,
          })
          .catch(() => null);
      }

      await cfg.repo
        .createActivity(actor, {
          object_slug: 'deal',
          record_id: roomResult.dealId,
          kind: 'note',
          summary: `Generated 1:1 ABM Buyer Room for ${roomResult.companyName}: ${roomResult.portalUrl}`,
        })
        .catch(() => null);
    }

    return c.json(
      {
        ok: true,
        reused: roomResult.reused,
        deal_id: roomResult.dealId,
        company_id: roomResult.companyId,
        quote_id: roomResult.quoteId,
        token: roomResult.token,
        portal_url: roomResult.portalUrl,
        embed_iframe_url: `${roomResult.portalUrl}?embed=1`,
        portal: roomResult.portal,
      },
      roomResult.reused ? 200 : 201,
    );
  });

  app.get('/v1/public/quotes/:token', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const [room, branding] = await Promise.all([
      phase2.getPublicQuoteRoom(verified.orgId, verified.tokenSha256),
      phase2.getPortalBranding(verified.orgId),
    ]);
    // Strip internal org_id and email addresses before returning to public buyer portals
    const milestones = (room.milestones ?? []).map(({ org_id: _org, ...rest }) => rest);
    const comments = (room.comments ?? []).map(({ org_id: _org, author_email: _em, ...rest }) => rest);
    const signers = (room.signers ?? []).map(({ org_id: _org, signer_email: _em, ...rest }) => rest);
    const portalCfg = ((room.portal?.config ?? room.portal?.config_json) as Record<string, unknown> | undefined) ?? {};
    const portalBookingUrl = sanitizePublicHttpsUrl(portalCfg.booking_url);
    const abmHeadline = typeof portalCfg.abm_headline === 'string' && portalCfg.abm_headline.trim() ? portalCfg.abm_headline.trim() : null;
    const abmWelcomeNote =
      typeof portalCfg.abm_welcome_note === 'string' && portalCfg.abm_welcome_note.trim() ? portalCfg.abm_welcome_note.trim() : null;
    return c.json({
      ok: true,
      portal: room.portal,
      portal_booking_url: portalBookingUrl,
      abm_headline: abmHeadline,
      abm_welcome_note: abmWelcomeNote,
      branding,
      quote: sanitizePublicQuote(room.quote),
      line_items: room.line_items,
      deal: room.deal,
      company: room.company,
      documents: room.documents ?? [],
      milestones,
      comments,
      signers,
    });
  });

  app.post('/v1/public/quotes/:token/comments', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const room = await phase2.getPublicQuoteRoom(verified.orgId, verified.tokenSha256);
    if (!room.deal?.id) {
      throw new CrmDomainError(404, 'DEAL_NOT_FOUND', 'Deal room not found for quote token');
    }
    const body = (await c.req.json()) as { author_name?: string; author_email?: string; body_text?: string };
    const comment = await dealRoom.addComment(verified.orgId, String(room.deal.id), {
      author_side: 'buyer',
      author_name: String(body.author_name ?? ''),
      author_email: body.author_email ?? null,
      body_text: String(body.body_text ?? ''),
      quote_id: room.quote?.id ? String(room.quote.id) : null,
    });
    await events.emit(verified.orgId, 'crm_deal_room_comment_posted', {
      deal_id: String(room.deal.id),
      comment_id: comment.id,
      author_side: 'buyer',
      author_name: comment.author_name,
      occurred_at: new Date().toISOString(),
    });
    const notifyActor: ActorContext = {
      orgId: verified.orgId,
      actorId: comment.author_name || 'buyer',
      actorKind: 'sync',
      sourceKind: 'sync',
      role: 'admin',
    };
    await notifyAndBroadcast(notifyActor, {
      recipient_actor_id: room.deal.owner_id ? String(room.deal.owner_id) : 'operator',
      kind: 'deal_room_question',
      title: `${comment.author_name} asked a question on ${String(room.deal.title ?? 'a deal')}`,
      body: comment.body_text,
      object_slug: 'deal',
      record_id: String(room.deal.id),
      href: `/records/deal/${String(room.deal.id)}`,
    });
    const { org_id: _org, author_email: _em, ...safeComment } = comment;
    return c.json({ ok: true, comment: safeComment }, 201);
  });

  app.post('/v1/public/quotes/:token/milestones/:milestoneId', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const room = await phase2.getPublicQuoteRoom(verified.orgId, verified.tokenSha256);
    if (!room.deal?.id) {
      throw new CrmDomainError(404, 'DEAL_NOT_FOUND', 'Deal room not found for quote token');
    }
    const body = (await c.req.json()) as { status?: MilestoneStatus };
    const milestone = await dealRoom.updateMilestoneStatus(
      verified.orgId,
      String(room.deal.id),
      c.req.param('milestoneId'),
      body.status as MilestoneStatus,
      { actingSide: 'buyer' },
    );
    const { org_id: _org, ...safeMilestone } = milestone;
    return c.json({ ok: true, milestone: safeMilestone });
  });

  app.post('/v1/public/quotes/:token/documents', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const room = await phase2.getPublicQuoteRoom(verified.orgId, verified.tokenSha256);
    if (!room.deal?.id) {
      throw new CrmDomainError(404, 'DEAL_NOT_FOUND', 'Deal room not found for quote token');
    }
    const parsed = publicQuoteDocumentSubmitSchema.parse(await c.req.json());
    const safeUrl = sanitizePublicHttpsUrl(parsed.url);
    if (!safeUrl) {
      throw new CrmDomainError(422, 'INVALID_DOCUMENT_URL', 'Document or asset link must be a valid public https:// URL');
    }

    const buyerActor: ActorContext = {
      orgId: verified.orgId,
      actorId: parsed.submitted_by_email ? `buyer:${parsed.submitted_by_email}` : `buyer:${parsed.submitted_by_name}`,
      actorKind: 'person',
      sourceKind: 'ui',
      role: 'admin',
    };

    const doc = await workspace.createDealDocument(buyerActor, 'deal', String(room.deal.id), {
      title: parsed.title,
      doc_kind: parsed.doc_kind,
      storage_ref: safeUrl,
      content_type: 'text/uri-list',
      byte_size: 0,
      share_with_buyer_portal: true,
    });

    await cfg.repo
      .createActivity(buyerActor, {
        object_slug: 'deal',
        record_id: String(room.deal.id),
        kind: 'note',
        summary: `Buyer shared document (${parsed.doc_kind}): ${parsed.title} — ${parsed.submitted_by_name}`,
      })
      .catch(() => null);

    await events.emit(verified.orgId, 'crm_deal_room_document_shared', {
      deal_id: String(room.deal.id),
      document_id: String(doc.id),
      title: parsed.title,
      doc_kind: parsed.doc_kind,
      submitted_by_name: parsed.submitted_by_name,
      occurred_at: new Date().toISOString(),
    });

    await notifyAndBroadcast(
      {
        orgId: verified.orgId,
        actorId: parsed.submitted_by_name,
        actorKind: 'sync',
        sourceKind: 'sync',
        role: 'admin',
      },
      {
        recipient_actor_id: room.deal.owner_id ? String(room.deal.owner_id) : 'operator',
        kind: 'deal_room_question',
        title: `${parsed.submitted_by_name} shared "${parsed.title}" in the Deal Room`,
        body: `${String(room.deal.title ?? 'Deal')} · ${parsed.doc_kind.toUpperCase()}`,
        object_slug: 'deal',
        record_id: String(room.deal.id),
        href: `/records/deal/${String(room.deal.id)}`,
      },
    );

    const { org_id: _org, ...safeDoc } = doc;
    return c.json({ ok: true, document: safeDoc }, 201);
  });

  app.get('/v1/public/quotes/:token/documents/:docId/download', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const room = await phase2.getPublicQuoteRoom(verified.orgId, verified.tokenSha256);
    if (!room.deal?.id) {
      return c.json({ ok: false, error: { code: 'DOCUMENT_NOT_FOUND', message: 'Shared deal document not found' } }, 404);
    }
    const blob = await workspace.getSharedDealDocumentBlob(
      verified.orgId,
      String(room.deal.id),
      c.req.param('docId'),
    );
    if (!blob) {
      return c.json({ ok: false, error: { code: 'DOCUMENT_NOT_FOUND', message: 'Shared deal document not found' } }, 404);
    }
    return new Response(new Uint8Array(blob.content_bytes), {
      status: 200,
      headers: {
        'content-type': blob.content_type,
        'content-disposition': `attachment; filename="${blob.filename.replace(/"/g, '')}"`,
        'content-length': String(blob.byte_size),
        etag: `"sha256-${blob.sha256_hex}"`,
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
      },
    });
  });

  app.get('/v1/public/quotes/:token/pdf', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const room = await phase2.getPublicQuoteRoom(verified.orgId, verified.tokenSha256);
    const branding = await phase2.getPortalBranding(verified.orgId);
    const rendered = renderQuotePdfWithMeta({
      brandName: branding.brand_name,
      supportEmail: branding.support_email,
      quoteTitle: String(room.quote.title),
      versionNum: Number(room.quote.version_num),
      status: String(room.quote.status),
      companyName: String(room.company?.name ?? 'Valued Partner'),
      currency: String(room.quote.currency ?? 'USD'),
      totalCents: Number(room.quote.total_cents),
      expiresAt: room.quote.expires_at ? String(room.quote.expires_at) : null,
      lineItems: room.line_items.map((li) => ({
        name: String(li.name),
        sku: li.sku ? String(li.sku) : null,
        quantity: Number(li.quantity),
        unit_price_cents: Number(li.unit_price_cents),
        discount_bps: Number(li.discount_bps ?? 0),
        line_total_cents: Number(li.line_total_cents),
        billing_interval: li.billing_interval ? String(li.billing_interval) : 'one_time',
      })),
    });
    return new Response(Buffer.from(rendered.pdfBytes), {
      status: 200,
      headers: {
        'content-type': 'application/pdf',
        'content-disposition': `inline; filename="quote-v${String(room.quote.version_num)}.pdf"`,
        'x-content-type-options': 'nosniff',
        'X-Quote-PDF-Charset': rendered.headers['X-Quote-PDF-Charset'],
        'X-Quote-PDF-Unsupported-Glyphs': rendered.headers['X-Quote-PDF-Unsupported-Glyphs'],
      },
    });
  });

  app.post('/v1/public/quotes/:token/accept', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const parsed = acceptPublicQuoteSchema.parse(await c.req.json());

    // Single atomic PostgreSQL transaction handles quote lock, lifecycle check ('sent' only),
    // multi-signer turn recording, final-signer acceptance, deal transition, audit log, and outbox enqueue.
    const out = await phase2.acceptPublicQuote(verified.orgId, verified.tokenSha256, parsed);

    if (out.allSigned === false && out.signer) {
      const room = await phase2.getPublicQuoteRoom(verified.orgId, verified.tokenSha256).catch(() => null);
      const quoteId = String(out.quote.id);
      await notifyAndBroadcast(
        {
          orgId: verified.orgId,
          actorId: parsed.signer_name,
          actorKind: 'sync',
          sourceKind: 'sync',
          role: 'admin',
        },
        {
          recipient_actor_id: room?.deal?.owner_id ? String(room.deal.owner_id) : 'operator',
          kind: 'quote_signed',
          title: `${parsed.signer_name} (${out.signer.signer_role}) signed ${String(out.quote.title ?? 'Quote')}`,
          body: out.nextPendingSigner
            ? `Waiting on ${out.nextPendingSigner.signer_name} (${out.nextPendingSigner.signer_role}).`
            : 'Signer approval recorded.',
          object_slug: out.dealId ? 'deal' : 'quote',
          record_id: out.dealId || quoteId,
          href: out.dealId ? `/records/deal/${out.dealId}` : '/today',
        },
      );
      return c.json({
        ok: true,
        allSigned: false,
        quote: sanitizePublicQuote(out.quote),
        signer: {
          id: out.signer.id,
          signer_role: out.signer.signer_role,
          signer_name: out.signer.signer_name,
          signing_order: out.signer.signing_order,
          status: out.signer.status,
        },
        nextPendingSigner: out.nextPendingSigner
          ? {
              id: out.nextPendingSigner.id,
              signer_role: out.nextPendingSigner.signer_role,
              signer_name: out.nextPendingSigner.signer_name,
              signing_order: out.nextPendingSigner.signing_order,
            }
          : null,
        signers: (out.signers ?? []).map(({ org_id: _org, signer_email: _em, ...rest }) => rest),
      });
    }

    const {
      outboxEffectKey,
      allSigned: _allSigned,
      signer: _signer,
      signers: _signers,
      nextPendingSigner: _next,
      ...acceptResult
    } = out;
    const sanitizedOut = { ...acceptResult, quote: sanitizePublicQuote(out.quote) };
    if (out.alreadyAccepted) {
      const existingOutbox = await buyerEffectOutbox.getByKey(verified.orgId, outboxEffectKey).catch(() => null);
      const deliveryPending = existingOutbox ? existingOutbox.status !== 'completed' : false;
      return c.json({
        ok: true,
        allSigned: true,
        already_accepted: true,
        ...sanitizedOut,
        ...(deliveryPending ? { delivery_pending: true } : {}),
      });
    }

    const dispatched = await buyerEffects.dispatchByKey(verified.orgId, outboxEffectKey);
    return c.json({
      ok: true,
      allSigned: true,
      already_accepted: false,
      ...sanitizedOut,
      estate_handoff: dispatched.estateHandoff,
      delivery_pending: dispatched.deliveryPending,
      ...(dispatched.deliveryPending ? { pending_effects: dispatched.pendingEffects } : {}),
    });
  });

  app.post('/v1/public/quotes/:token/checkout', async (c) => {
    const verified = verifySignedPortalToken(c.req.param('token'), portalSecret);
    if (!verified.ok) return c.json({ ok: false, error: { code: 'INVALID_PORTAL_TOKEN', message: 'Invalid portal token' } }, 401);
    const parsed = publicQuoteCheckoutSchema.parse(await c.req.json());
    const out = await revenue.recordPublicQuoteCheckout(verified.orgId, verified.tokenSha256, parsed);
    if (!out.alreadyProcessed) {
      await events.emit(verified.orgId, 'crm_quote_checkout_initiated', {
        quote_id: String(out.quote.id),
        deal_id: out.dealId,
        payment_status: out.paymentStatus,
        payment_reference: out.paymentReference,
        amount_cents: Number(out.quote.total_cents),
        currency: String(out.quote.currency),
        occurred_at: new Date().toISOString(),
      });
    }
    return c.json({ ok: true, ...out, quote: sanitizePublicQuote(out.quote) });
  });

  app.post('/v1/commerce/payments/webhook', (c) =>
    handleCommercePaymentWebhook(c, {
      revenue,
      emitEvent: async (orgId, eventType, payload) => {
        await events.emit(orgId, eventType, payload);
      },
      commerceWebhookSecret,
      stripeWebhookSecret,
    }),
  );

  app.get('/v1/products', async (c) => {
    const actor = c.get('actor');
    const products = await revenue.listProducts(actor);
    return c.json({ ok: true, products });
  });

  app.post('/v1/products', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot manage products');
    }
    const parsed = createProductSchema.parse(await c.req.json());
    const product = await revenue.createProduct(actor, parsed);
    return c.json({ ok: true, product }, 201);
  });

  app.get('/v1/price-books', async (c) => {
    const actor = c.get('actor');
    const price_books = await revenue.listPriceBooks(actor);
    return c.json({ ok: true, price_books });
  });

  app.post('/v1/price-books', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can manage price books');
    }
    const parsed = createPriceBookSchema.parse(await c.req.json());
    const price_book = await revenue.createPriceBook(actor, parsed);
    return c.json({ ok: true, price_book }, 201);
  });

  app.post('/v1/quotes/price-preview', async (c) => {
    const actor = c.get('actor');
    const parsed = priceQuotePreviewSchema.parse(await c.req.json());
    const pricing = await revenue.previewQuotePricing(actor, parsed);
    return c.json({ ok: true, pricing });
  });

  app.get('/v1/fx-rates', async (c) => {
    const actor = c.get('actor');
    const fx_rates = await revenue.listFxRates(actor);
    return c.json({ ok: true, fx_rates });
  });

  app.put('/v1/fx-rates', async (c) => {
    const actor = c.get('actor');
    if (actor.role !== 'admin') {
      throw new CrmDomainError(403, 'FORBIDDEN', 'Only admins can manage FX rates');
    }
    const parsed = upsertFxRateSchema.parse(await c.req.json());
    const fx_rate = await revenue.upsertFxRate(actor, parsed);
    return c.json({ ok: true, fx_rate });
  });

  app.get('/v1/deals/:id/milestones', async (c) => {
    const actor = c.get('actor');
    const dealId = c.req.param('id');
    await assertDealRoomReadable(actor, dealId);
    const milestones = await dealRoom.listMilestones(actor.orgId, dealId);
    return c.json({ ok: true, milestones });
  });

  app.post('/v1/deals/:id/milestones', async (c) => {
    const actor = c.get('actor');
    const dealId = c.req.param('id');
    await assertDealRoomReadable(actor, dealId);
    const milestone = await dealRoom.upsertMilestone(actor, dealId, await c.req.json());
    return c.json({ ok: true, milestone }, 201);
  });

  app.patch('/v1/deals/:id/milestones/:milestoneId', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot update milestones');
    const dealId = c.req.param('id');
    await assertDealRoomReadable(actor, dealId);
    const body = (await c.req.json()) as { status?: MilestoneStatus };
    const milestone = await dealRoom.updateMilestoneStatus(
      actor.orgId,
      dealId,
      c.req.param('milestoneId'),
      body.status as MilestoneStatus,
      { actingSide: 'seller' },
    );
    return c.json({ ok: true, milestone });
  });

  app.get('/v1/deals/:id/comments', async (c) => {
    const actor = c.get('actor');
    const dealId = c.req.param('id');
    await assertDealRoomReadable(actor, dealId);
    const comments = await dealRoom.listComments(actor.orgId, dealId);
    return c.json({ ok: true, comments });
  });

  app.post('/v1/deals/:id/comments', async (c) => {
    const actor = c.get('actor');
    if (actor.role === 'read_only') throw new CrmDomainError(403, 'FORBIDDEN', 'Read-only role cannot post deal room comments');
    const dealId = c.req.param('id');
    await assertDealRoomReadable(actor, dealId);
    const body = (await c.req.json()) as { author_name?: string; author_email?: string; body_text?: string; quote_id?: string };
    const comment = await dealRoom.addComment(actor.orgId, dealId, {
      author_side: 'seller',
      author_name: body.author_name ?? actor.actorId,
      author_email: body.author_email ?? null,
      body_text: String(body.body_text ?? ''),
      quote_id: body.quote_id ?? null,
    });
    const mentions = await v20
      .notifyMentionsInText(actor, {
        text: comment.body_text,
        objectSlug: 'deal',
        recordId: dealId,
        href: `/records/deal/${dealId}`,
        contextLabel: 'Deal Room comment',
      })
      .catch(() => []);
    for (const row of mentions) {
      await events
        .emit(actor.orgId, 'crm_notification_created', {
          notification_id: row.id,
          recipient_actor_id: row.recipient_actor_id,
          kind: row.kind,
          title: row.title,
          href: row.href,
          occurred_at: new Date().toISOString(),
        })
        .catch(() => {});
    }
    return c.json({ ok: true, comment, mentions_notified: mentions.length }, 201);
  });

  app.get('/v1/quotes/:id/signers', async (c) => {
    const actor = c.get('actor');
    const signers = await dealRoom.listQuoteSigners(actor.orgId, c.req.param('id'));
    return c.json({ ok: true, signers });
  });

  app.put('/v1/quotes/:id/signers', async (c) => {
    const actor = c.get('actor');
    const body = (await c.req.json()) as { signers?: Parameters<CrmDealRoomRepository['setQuoteSigners']>[2] };
    const signers = await dealRoom.setQuoteSigners(actor, c.req.param('id'), Array.isArray(body.signers) ? body.signers : []);
    return c.json({ ok: true, signers });
  });

  app.get('/v1/catalog/bootstrap', async (c) => {
    const actor = c.get('actor');
    const catalog = await revenue.getCatalogBootstrap(actor);
    return c.json({ ok: true, ...catalog });
  });
}
