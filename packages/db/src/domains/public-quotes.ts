import type { Pool, PoolClient } from 'pg';
import { enqueueBuyerEffectTx } from '../buyer-outbox.js';
import { withOrgTx, withOrgWriteQuery } from '../pool.js';
import { CrmDomainError, resolvePipelineWonStageSlug } from '../repository.js';
import { materializeSubscriptionFromQuoteTx } from '../subscriptions.js';
import {
  recordSignerActionOnClient,
  summarizeSignerChain,
  type QuoteSignerRow,
} from '../v18-deal-room.js';
import { resolvePortalToken } from './portals-bookings.js';

export interface AcceptPublicQuoteInput {
  signer_name: string;
  signer_email: string;
  signer_title?: string;
  po_number?: string;
  mark_deal_won?: boolean;
}

export interface AcceptPublicQuoteOptions {
  /** Optional transaction hook invoked after acceptance SQL writes and before commit (for atomic rollback verification). */
  onBeforeCommitTx?: (client: PoolClient, quote: Record<string, unknown>) => Promise<void>;
}

export interface AcceptPublicQuoteResult {
  allSigned: boolean;
  quote: Record<string, unknown>;
  dealId: string;
  alreadyAccepted: boolean;
  dealTransitionedToWon: boolean;
  wonStageSlug: string | null;
  outboxEffectKey: string;
  signer?: QuoteSignerRow;
  signers?: QuoteSignerRow[];
  nextPendingSigner?: QuoteSignerRow | null;
  convergedFromLegacyFullySigned?: boolean;
}

export async function acceptPublicQuoteOnClient(
  client: PoolClient,
  orgId: string,
  existing: Record<string, unknown>,
  input: AcceptPublicQuoteInput,
  opts: AcceptPublicQuoteOptions = {},
): Promise<{
  quote: Record<string, unknown>;
  dealId: string;
  dealTransitionedToWon: boolean;
  wonStageSlug: string | null;
  outboxEffectKey: string;
}> {
  const quoteId = String(existing.id);
  const existingStatus = String(existing.status ?? '');
  const dealId = String(existing.deal_id);
  const outboxEffectKey = `quote_accept:${quoteId}`;

  // Lock linked deal FOR UPDATE and fail closed if archived or merged before mutating quote/deal.
  const dealRes = await client.query<{
    id: string;
    pipeline_slug: string | null;
    status: string;
    archived_at: Date | string | null;
    merged_into_id: string | null;
  }>(
    `SELECT d.id,
            d.pipeline_slug,
            d.status,
            d.archived_at,
            (
              SELECT r.merged_into_id::text
              FROM public.crm_record_redirects r
              WHERE r.org_id = d.org_id
                AND r.object_slug = 'deal'
                AND r.merged_from_id = d.id
              LIMIT 1
            ) AS merged_into_id
     FROM public.crm_deals d
     WHERE d.id = $1
     FOR UPDATE`,
    [dealId],
  );
  const lockedDeal = dealRes.rows[0];
  if (!lockedDeal || lockedDeal.archived_at != null || lockedDeal.merged_into_id != null) {
    throw new CrmDomainError(
      409,
      'DEAL_ARCHIVED_OR_MERGED',
      `Quote '${quoteId}' cannot be accepted because its linked deal has been archived or merged`,
      {
        quote_id: quoteId,
        deal_id: dealId,
        archived_at: lockedDeal?.archived_at ? new Date(String(lockedDeal.archived_at)).toISOString() : null,
        merged_into_id: lockedDeal?.merged_into_id ?? null,
      },
    );
  }

  const qRes = await client.query<Record<string, unknown>>(
    `UPDATE public.crm_quotes
     SET status = 'accepted', signed_at = now(), updated_at = now()
     WHERE id = $1
       AND status = 'sent'
     RETURNING *`,
    [quoteId],
  );
  const quote = qRes.rows[0];
  if (!quote) {
    throw new CrmDomainError(
      409,
      'QUOTE_ALREADY_TERMINAL',
      `Quote '${quoteId}' cannot be accepted because its status changed concurrently`,
    );
  }
  const quoteCurrency = String(quote.currency ?? 'USD');

  // Atomically supersede any competing open quote versions on the same deal inside this transaction.
  // Preserve already-expired quotes so they continue to report QUOTE_EXPIRED instead of QUOTE_NOT_ISSUABLE.
  const supersededRes = await client.query<{ id: string; version_num: number; status: string }>(
    `UPDATE public.crm_quotes
     SET status = 'superseded', updated_at = now()
     WHERE org_id = $1
       AND deal_id = $2
       AND id <> $3
       AND status IN ('draft', 'pending_approval', 'sent')
       AND (expires_at IS NULL OR expires_at > now())
     RETURNING id, version_num, status`,
    [orgId, dealId, quoteId],
  );
  const supersededQuoteIds = supersededRes.rows.map((r) => r.id);
  if (supersededRes.rows.length > 0) {
    await client.query(
      `INSERT INTO public.crm_audit_events
        (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
       SELECT $1, 'quote', u.id, 'quote.superseded', 'ui', 'person', $2, u.changes
       FROM unnest($3::uuid[], $4::jsonb[]) AS u(id, changes)`,
      [
        orgId,
        input.signer_email.toLowerCase(),
        supersededRes.rows.map((r) => r.id),
        supersededRes.rows.map((r) =>
          JSON.stringify({
            status: { after: 'superseded' },
            superseded_by_quote_id: quoteId,
            superseded_by_version_num: Number(quote.version_num),
          }),
        ),
      ],
    );
  }

  let dealTransitionedToWon = false;
  let wonStageSlug: string | null = null;
  if (input.mark_deal_won !== false) {
    if (String(lockedDeal.status) !== 'won') {
      wonStageSlug = await resolvePipelineWonStageSlug(client, lockedDeal.pipeline_slug);
      await client.query(
        `UPDATE public.crm_deals
         SET status = 'won',
             won_at = COALESCE(won_at, now()),
             stage_slug = $2,
             probability_bps = 10000,
             forecast_category = 'closed',
             amount_cents = $3,
             currency = $4,
             stage_entered_at = now(),
             updated_at = now()
         WHERE id = $1
           AND archived_at IS NULL`,
        [dealId, wonStageSlug, Number(quote.total_cents), quoteCurrency],
      );
      dealTransitionedToWon = true;
    }
  }

  // Materialize accepted quote line items onto the deal atomically so SaaS ARR / one-time
  // analysis reads the exact accepted commercial breakdown (replacing any superseded quote's lines).
  await client.query(
    `DELETE FROM public.crm_deal_line_items
     WHERE org_id = $1
       AND deal_id = $2
       AND EXISTS (
         SELECT 1
         FROM public.crm_quote_line_items li
         WHERE li.org_id = $1 AND li.quote_id = $3
       )`,
    [orgId, dealId, quoteId],
  );
  await client.query(
    `INSERT INTO public.crm_deal_line_items
       (org_id, deal_id, name, sku, quantity, unit_price_cents, discount_bps, billing_interval, commerce_variant_id, selling_plan_id)
     SELECT
       $1,
       $2,
       li.name,
       li.sku,
       li.quantity,
       li.unit_price_cents,
       li.discount_bps,
       li.billing_interval,
       li.commerce_variant_id,
       li.selling_plan_id
     FROM public.crm_quote_line_items li
     WHERE li.org_id = $1 AND li.quote_id = $3
     ORDER BY li.created_at ASC, li.id ASC`,
    [orgId, dealId, quoteId],
  );

  await client.query(
    `INSERT INTO public.crm_activities
      (org_id, object_slug, record_id, kind, summary, body_text, actor_kind, actor_id)
     VALUES ($1, 'deal', $2, $3, $4, $5, 'person', $6)`,
    [
      orgId,
      dealId,
      dealTransitionedToWon ? 'deal_won' : 'note',
      `Quote v${quote.version_num} accepted & e-signed by ${input.signer_name} (${input.signer_email})`,
      input.po_number ? `PO Number: ${input.po_number}` : null,
      input.signer_email.toLowerCase(),
    ],
  );

  await client.query(
    `INSERT INTO public.crm_audit_events
      (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
     VALUES ($1, 'quote', $2, 'quote.accepted', 'ui', 'person', $3, $4::jsonb)`,
    [
      orgId,
      quoteId,
      input.signer_email.toLowerCase(),
      JSON.stringify({
        status: { before: existingStatus, after: 'accepted' },
        signer_name: input.signer_name,
        signer_title: input.signer_title ?? null,
        po_number: input.po_number ?? null,
        mark_deal_won: input.mark_deal_won !== false,
        deal_transitioned_to_won: dealTransitionedToWon,
        won_stage_slug: wonStageSlug,
        superseded_quote_ids: supersededQuoteIds,
        currency: quoteCurrency,
      }),
    ],
  );

  const ctxRes = await client.query<{
    ctx: {
      deal: {
        id: string;
        title: string;
        owner_id: string | null;
        company_id: string | null;
        primary_person_id: string | null;
        subscription_contract_id: string | null;
        custom_fields: Record<string, unknown> | null;
      } | null;
      company: { id: string; name: string; domain_norm: string | null; commerce_company_id: string | null } | null;
      line_items: Array<Record<string, unknown>>;
      signers: Array<Record<string, unknown>>;
    };
  }>(
    `SELECT jsonb_build_object(
       'deal', (
         SELECT jsonb_build_object(
           'id', id,
           'title', title,
           'owner_id', owner_id,
           'company_id', company_id,
           'primary_person_id', primary_person_id,
           'subscription_contract_id', subscription_contract_id,
           'custom_fields', COALESCE(custom_fields, '{}'::jsonb)
         )
         FROM public.crm_deals WHERE id = $1 LIMIT 1
       ),
       'company', (
         SELECT jsonb_build_object(
           'id', c.id,
           'name', c.name,
           'domain_norm', c.domain_norm,
           'commerce_company_id', c.commerce_company_id
         )
         FROM public.crm_companies c
         WHERE c.id = (SELECT company_id FROM public.crm_deals WHERE id = $1 LIMIT 1)
         LIMIT 1
       ),
       'line_items', COALESCE((
         SELECT jsonb_agg(
           jsonb_build_object(
             'id', li.id,
             'name', li.name,
             'sku', li.sku,
             'quantity', li.quantity,
             'unit_price_cents', li.unit_price_cents,
             'discount_bps', li.discount_bps,
             'line_total_cents', li.line_total_cents,
             'billing_interval', li.billing_interval,
             'commerce_variant_id', li.commerce_variant_id,
             'selling_plan_id', li.selling_plan_id
           ) ORDER BY li.created_at ASC
         )
         FROM public.crm_quote_line_items li
         WHERE li.quote_id = $2
       ), '[]'::jsonb),
       'signers', COALESCE((
         SELECT jsonb_agg(row_to_json(sg) ORDER BY sg.signing_order ASC, sg.id ASC)
         FROM (
           SELECT * FROM public.crm_quote_signers
           WHERE quote_id = $2
           ORDER BY signing_order ASC, id ASC
         ) sg
       ), '[]'::jsonb)
     ) AS ctx`,
    [dealId, quoteId],
  );
  const handoffCtx = ctxRes.rows[0]?.ctx ?? { deal: null, company: null, line_items: [], signers: [] };
  const signedAtIso = quote.signed_at ? new Date(String(quote.signed_at)).toISOString() : new Date().toISOString();

  // Wave 12D: Automatically write through accepted recurring SaaS quotes into the canonical
  // effective-dated subscription ledger inside the same atomic transaction. Pure one-time
  // quotes (recurring ARR = 0) never create subscription rows.
  const dealCompanyId = handoffCtx.company?.id ?? handoffCtx.deal?.company_id ?? null;
  if (dealCompanyId && Array.isArray(handoffCtx.line_items) && handoffCtx.line_items.length > 0) {
    const dealCustomFields = handoffCtx.deal?.custom_fields ?? {};
    const existingSubId =
      typeof dealCustomFields.subscription_id === 'string' && dealCustomFields.subscription_id.trim()
        ? dealCustomFields.subscription_id.trim()
        : null;
    await materializeSubscriptionFromQuoteTx(client, orgId, {
      quoteId,
      dealId,
      companyId: dealCompanyId,
      primaryPersonId: handoffCtx.deal?.primary_person_id ?? null,
      currency: quoteCurrency,
      signedAtIso,
      lineItems: handoffCtx.line_items,
      actorId: input.signer_email.toLowerCase(),
      ownerId: handoffCtx.deal?.owner_id ?? null,
      existingSubscriptionId: existingSubId,
      externalContractKey: handoffCtx.deal?.subscription_contract_id ?? null,
      planName: String(quote.title ?? handoffCtx.deal?.title ?? 'Subscription'),
    });
  }

  await enqueueBuyerEffectTx(client, {
    orgId,
    effectKey: outboxEffectKey,
    kind: 'quote_accepted',
    payload: {
      quote: {
        id: quoteId,
        version_num: Number(quote.version_num),
        title: String(quote.title ?? ''),
        total_cents: Number(quote.total_cents),
        currency: quoteCurrency,
        signed_at: signedAtIso,
      },
      dealId,
      deal: handoffCtx.deal
        ? { id: handoffCtx.deal.id, title: handoffCtx.deal.title, owner_id: handoffCtx.deal.owner_id }
        : null,
      company: handoffCtx.company,
      line_items: handoffCtx.line_items ?? [],
      signers: handoffCtx.signers ?? [],
      signer: {
        signer_name: input.signer_name,
        signer_email: input.signer_email,
        signer_title: input.signer_title ?? null,
        po_number: input.po_number ?? null,
      },
      dealTransitionedToWon,
      wonStageSlug,
    },
  });

  const normalizedQuote = { ...quote, total_cents: Number(quote.total_cents) };
  if (opts.onBeforeCommitTx) {
    await opts.onBeforeCommitTx(client, normalizedQuote);
  }
  return {
    quote: normalizedQuote,
    dealId,
    dealTransitionedToWon,
    wonStageSlug,
    outboxEffectKey,
  };
}

function assertAcceptableQuoteLifecycleStatus(existingStatus: string): void {
  if (existingStatus === 'expired') {
    throw new CrmDomainError(409, 'QUOTE_EXPIRED', 'Quote has expired');
  }
  if (existingStatus === 'draft' || existingStatus === 'pending_approval') {
    throw new CrmDomainError(
      409,
      'QUOTE_NOT_ISSUED',
      `Quote must be issued ('sent') before it can be signed or accepted (current status: '${existingStatus}')`,
    );
  }
  if (existingStatus !== 'sent') {
    throw new CrmDomainError(
      409,
      'QUOTE_NOT_ACCEPTABLE',
      `Quote cannot be accepted in status '${existingStatus}'`,
    );
  }
}

export async function getPublicQuoteRoom(
  pool: Pool,
  orgId: string,
  tokenSha256: string,
): Promise<{
  portal: Record<string, unknown>;
  quote: Record<string, unknown>;
  line_items: Array<Record<string, unknown>>;
  deal: Record<string, unknown>;
  company: Record<string, unknown> | null;
  documents: Array<Record<string, unknown>>;
  milestones: Array<Record<string, unknown>>;
  comments: Array<Record<string, unknown>>;
  signers: Array<Record<string, unknown>>;
}> {
  const roomRes = await withOrgWriteQuery<{
    payload: {
      portal: Record<string, unknown> | null;
      quote: Record<string, unknown> | null;
      line_items: Array<Record<string, unknown>>;
      deal: Record<string, unknown> | null;
      company: Record<string, unknown> | null;
      documents: Array<Record<string, unknown>>;
      milestones: Array<Record<string, unknown>>;
      comments: Array<Record<string, unknown>>;
      signers: Array<Record<string, unknown>>;
    };
  }>(
    pool,
    orgId,
    `WITH portal AS (
       UPDATE public.crm_portal_tokens
       SET access_count = access_count + 1, last_accessed_at = now()
       WHERE token_sha256 = $1
         AND kind = 'quote_room'
         AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > now())
       RETURNING *
     ),
     q AS (
       SELECT * FROM public.crm_quotes
       WHERE id = (SELECT target_record_id FROM portal LIMIT 1)
       LIMIT 1
     ),
     d AS (
       SELECT id, title, pipeline_slug, stage_slug, status, amount_cents, currency, close_date, company_id
       FROM public.crm_deals
       WHERE id = (SELECT deal_id FROM q LIMIT 1)
       LIMIT 1
     )
     SELECT jsonb_build_object(
       'portal', (SELECT row_to_json(portal) FROM portal LIMIT 1),
       'quote', (SELECT row_to_json(q) FROM q LIMIT 1),
       'line_items', COALESCE((
         SELECT jsonb_agg(row_to_json(li) ORDER BY li.created_at ASC)
         FROM (
           SELECT id, name, sku, quantity, unit_price_cents, discount_bps, line_total_cents, billing_interval, created_at
           FROM public.crm_quote_line_items
           WHERE quote_id = (SELECT id FROM q LIMIT 1)
           ORDER BY created_at ASC
         ) li
       ), '[]'::jsonb),
       'deal', (SELECT row_to_json(d) FROM d LIMIT 1),
       'company', (
         SELECT row_to_json(c) FROM (
           SELECT id, name, domain_norm, industry
           FROM public.crm_companies
           WHERE id = (SELECT company_id FROM d LIMIT 1)
           LIMIT 1
         ) c
       ),
       'documents', COALESCE((
         SELECT jsonb_agg(row_to_json(doc) ORDER BY doc.created_at DESC)
         FROM (
           SELECT id, title, doc_kind, storage_ref, content_type, byte_size, created_at
           FROM public.crm_deal_documents
           WHERE object_slug = 'deal'
             AND record_id = (SELECT id FROM d LIMIT 1)
             AND share_with_buyer_portal = true
           ORDER BY created_at DESC
         ) doc
       ), '[]'::jsonb),
       'milestones', COALESCE((
         SELECT jsonb_agg(row_to_json(m) ORDER BY m.position ASC, m.id ASC)
         FROM (
           SELECT id, org_id, deal_id, title, owner_side, owner_name, due_date::text AS due_date,
                  status, position, completed_at, created_at, updated_at
           FROM public.crm_deal_room_milestones
           WHERE deal_id = (SELECT id FROM d LIMIT 1)
           ORDER BY position ASC, id ASC
         ) m
       ), '[]'::jsonb),
       'comments', COALESCE((
         SELECT jsonb_agg(row_to_json(cm) ORDER BY cm.created_at ASC, cm.id ASC)
         FROM (
           SELECT *
           FROM public.crm_deal_room_comments
           WHERE deal_id = (SELECT id FROM d LIMIT 1)
           ORDER BY created_at ASC, id ASC
         ) cm
       ), '[]'::jsonb),
       'signers', COALESCE((
         SELECT jsonb_agg(row_to_json(sg) ORDER BY sg.signing_order ASC, sg.id ASC)
         FROM (
           SELECT *
           FROM public.crm_quote_signers
           WHERE quote_id = (SELECT id FROM q LIMIT 1)
           ORDER BY signing_order ASC, id ASC
         ) sg
       ), '[]'::jsonb)
     ) AS payload`,
    [tokenSha256],
  );
  const rp = roomRes.rows[0]?.payload;
  if (!rp?.portal) {
    throw new CrmDomainError(404, 'PORTAL_TOKEN_INVALID', 'Portal link is invalid, expired, or revoked');
  }
  if (!rp.portal.target_record_id) {
    throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', 'Portal token is not linked to a quote');
  }
  if (!rp.quote) {
    throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', 'Quote not found');
  }
  const deal = rp.deal!;
  return {
    portal: { id: rp.portal.id, expires_at: rp.portal.expires_at, config: rp.portal.config_json },
    quote: { ...rp.quote, total_cents: Number(rp.quote.total_cents) },
    line_items: (rp.line_items ?? []).map((li) => ({
      id: li.id,
      name: li.name,
      sku: li.sku,
      quantity: li.quantity,
      unit_price_cents: Number(li.unit_price_cents),
      discount_bps: li.discount_bps,
      line_total_cents: Number(li.line_total_cents),
      billing_interval: li.billing_interval,
    })),
    deal: { ...deal, amount_cents: Number(deal.amount_cents) },
    company: rp.company ?? null,
    documents: rp.documents ?? [],
    milestones: rp.milestones ?? [],
    comments: rp.comments ?? [],
    signers: rp.signers ?? [],
  };
}

export async function acceptPublicQuote(
  pool: Pool,
  orgId: string,
  tokenSha256: string,
  input: AcceptPublicQuoteInput,
  opts: AcceptPublicQuoteOptions = {},
): Promise<AcceptPublicQuoteResult> {
  const portal = await resolvePortalToken(pool, orgId, tokenSha256, 'quote_room');
  const quoteId = String(portal.target_record_id ?? '');
  const outboxEffectKey = `quote_accept:${quoteId}`;

  const txResult = await withOrgTx(pool, orgId, async (client) => {
    // Lock the parent deal row FIRST (then all sibling quotes in deterministic ID order)
    // to serialize competing quote acceptances / declines / deal merges without deadlocks.
    const dealLockRes = await client.query<{
      deal_id: string;
      archived_at: Date | string | null;
      merged_into_id: string | null;
    }>(
      `SELECT d.id AS deal_id,
              d.archived_at,
              (
                SELECT r.merged_into_id::text
                FROM public.crm_record_redirects r
                WHERE r.org_id = d.org_id
                  AND r.object_slug = 'deal'
                  AND r.merged_from_id = d.id
                LIMIT 1
              ) AS merged_into_id
       FROM public.crm_deals d
       WHERE d.id = (SELECT q.deal_id FROM public.crm_quotes q WHERE q.id = $1)
       FOR UPDATE`,
      [quoteId],
    );
    const dealLock = dealLockRes.rows[0];
    if (dealLock?.deal_id) {
      await client.query(
        `SELECT id FROM public.crm_quotes WHERE deal_id = $1 ORDER BY id ASC FOR UPDATE`,
        [dealLock.deal_id],
      );
    }

    const lockRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM public.crm_quotes WHERE id = $1 FOR UPDATE`,
      [quoteId],
    );
    const existing = lockRes.rows[0];
    if (!existing) throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', 'Quote not found');

    const existingStatus = String(existing.status ?? '');
    const dealId = String(existing.deal_id);
    if (!dealLock || dealLock.archived_at != null || dealLock.merged_into_id != null) {
      throw new CrmDomainError(
        409,
        'DEAL_ARCHIVED_OR_MERGED',
        `Quote '${quoteId}' cannot be accepted because its linked deal has been archived or merged`,
        {
          quote_id: quoteId,
          deal_id: dealId,
          archived_at: dealLock?.archived_at ? new Date(String(dealLock.archived_at)).toISOString() : null,
          merged_into_id: dealLock?.merged_into_id ?? null,
        },
      );
    }
    if (existingStatus === 'accepted') {
      const existingSignersRes = await client.query<QuoteSignerRow>(
        `SELECT * FROM public.crm_quote_signers WHERE quote_id = $1 ORDER BY signing_order, id`,
        [quoteId],
      );
      return {
        expired: false as const,
        allSigned: true as const,
        quote: { ...existing, total_cents: Number(existing.total_cents) },
        dealId,
        alreadyAccepted: true,
        dealTransitionedToWon: false,
        wonStageSlug: null,
        outboxEffectKey,
        ...(existingSignersRes.rows.length > 0 ? { signers: existingSignersRes.rows, nextPendingSigner: null } : {}),
      };
    }

    assertAcceptableQuoteLifecycleStatus(existingStatus);

    const expiresAtMs = existing.expires_at ? Date.parse(String(existing.expires_at)) : NaN;
    if (Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now()) {
      await client.query(
        `UPDATE public.crm_quotes
         SET status = 'expired', updated_at = now()
         WHERE id = $1`,
        [quoteId],
      );
      return { expired: true as const };
    }

    const existingSignersRes = await client.query<QuoteSignerRow>(
      `SELECT * FROM public.crm_quote_signers WHERE quote_id = $1 ORDER BY signing_order, id`,
      [quoteId],
    );
    let signerResult:
      | (Awaited<ReturnType<typeof recordSignerActionOnClient>>)
      | null = null;

    if (existingSignersRes.rows.length > 0) {
      signerResult = await recordSignerActionOnClient(
        client,
        orgId,
        quoteId,
        {
          signer_email: input.signer_email,
          action: 'signed',
          po_number: input.po_number ?? null,
        },
        {
          skipQuoteLock: true,
          quoteStatus: existingStatus,
          allowConvergeFullySigned: true,
        },
      );

      if (!signerResult.allSigned) {
        return {
          expired: false as const,
          allSigned: false as const,
          quote: { ...existing, total_cents: Number(existing.total_cents) },
          dealId,
          alreadyAccepted: false,
          dealTransitionedToWon: false,
          wonStageSlug: null,
          outboxEffectKey,
          signer: signerResult.signer,
          signers: signerResult.signers,
          nextPendingSigner: signerResult.nextPendingSigner,
        };
      }
    }

    const accepted = await acceptPublicQuoteOnClient(client, orgId, existing, input, opts);
    return {
      expired: false as const,
      allSigned: true as const,
      quote: accepted.quote,
      dealId: accepted.dealId,
      alreadyAccepted: false,
      dealTransitionedToWon: accepted.dealTransitionedToWon,
      wonStageSlug: accepted.wonStageSlug,
      outboxEffectKey: accepted.outboxEffectKey,
      ...(signerResult
        ? {
            signer: signerResult.signer,
            signers: signerResult.signers,
            nextPendingSigner: null,
            convergedFromLegacyFullySigned: Boolean(signerResult.convergedAlreadySigned),
          }
        : {}),
    };
  });

  if (txResult.expired) {
    throw new CrmDomainError(409, 'QUOTE_EXPIRED', 'Quote has expired');
  }
  const { expired: _expired, ...result } = txResult;
  return result;
}

/**
 * Repairs a legacy or interrupted multi-signer quote where every signer has already signed
 * (`allSigned === true`) while `crm_quotes.status` is still `'sent'`, converging it atomically
 * to `'accepted'` with deal transition, audit log, and buyer-effect outbox enqueue.
 */
export async function reconcileFullySignedQuote(
  pool: Pool,
  orgId: string,
  quoteId: string,
  opts: { mark_deal_won?: boolean; onBeforeCommitTx?: AcceptPublicQuoteOptions['onBeforeCommitTx'] } = {},
): Promise<{
  reconciled: boolean;
  alreadyAccepted: boolean;
  quote: Record<string, unknown>;
  dealId: string;
  dealTransitionedToWon: boolean;
  wonStageSlug: string | null;
  outboxEffectKey: string;
}> {
  const outboxEffectKey = `quote_accept:${quoteId}`;
  return withOrgTx(pool, orgId, async (client) => {
    const dealLockRes = await client.query<{ deal_id: string }>(
      `SELECT d.id AS deal_id
       FROM public.crm_deals d
       WHERE d.id = (SELECT q.deal_id FROM public.crm_quotes q WHERE q.id = $1)
       FOR UPDATE`,
      [quoteId],
    );
    if (dealLockRes.rows[0]?.deal_id) {
      await client.query(
        `SELECT id FROM public.crm_quotes WHERE deal_id = $1 ORDER BY id ASC FOR UPDATE`,
        [dealLockRes.rows[0].deal_id],
      );
    }

    const lockRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM public.crm_quotes WHERE id = $1 FOR UPDATE`,
      [quoteId],
    );
    const existing = lockRes.rows[0];
    if (!existing) throw new CrmDomainError(404, 'QUOTE_NOT_FOUND', 'Quote not found');

    const existingStatus = String(existing.status ?? '');
    const dealId = String(existing.deal_id);
    if (existingStatus === 'accepted') {
      return {
        reconciled: false,
        alreadyAccepted: true,
        quote: { ...existing, total_cents: Number(existing.total_cents) },
        dealId,
        dealTransitionedToWon: false,
        wonStageSlug: null,
        outboxEffectKey,
      };
    }

    assertAcceptableQuoteLifecycleStatus(existingStatus);

    const signersRes = await client.query<QuoteSignerRow>(
      `SELECT * FROM public.crm_quote_signers WHERE quote_id = $1 ORDER BY signing_order ASC, id ASC`,
      [quoteId],
    );
    const signers = signersRes.rows;
    if (signers.length === 0 || !summarizeSignerChain(signers).allSigned) {
      throw new CrmDomainError(
        409,
        'QUOTE_NOT_FULLY_SIGNED',
        'Quote does not have a completed multi-signer approval chain to reconcile',
      );
    }

    const finalSigner = signers[signers.length - 1]!;
    const poNumber = [...signers].reverse().find((s) => s.po_number)?.po_number ?? undefined;
    const accepted = await acceptPublicQuoteOnClient(
      client,
      orgId,
      existing,
      {
        signer_name: finalSigner.signer_name,
        signer_email: finalSigner.signer_email,
        po_number: poNumber,
        mark_deal_won: opts.mark_deal_won,
      },
      { onBeforeCommitTx: opts.onBeforeCommitTx },
    );

    return {
      reconciled: true,
      alreadyAccepted: false,
      quote: accepted.quote,
      dealId: accepted.dealId,
      dealTransitionedToWon: accepted.dealTransitionedToWon,
      wonStageSlug: accepted.wonStageSlug,
      outboxEffectKey: accepted.outboxEffectKey,
    };
  });
}
