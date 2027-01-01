import { withdrawConsent } from './withdraw-consent.js';
import type { Pool, PoolClient } from 'pg';
import { formatCanonicalMoney, normalizeDomain, normalizeEmail } from '@archwayai/crm-contracts';
import { initKernel } from '@archwayai/crm-kernel-wasm';
import { enqueueBuyerEffectTx } from './buyer-outbox.js';
import { withOrgReadQuery, withOrgTx, withOrgWriteQuery } from './pool.js';
import {
  buildLegacyCustomFieldsEmailMatchSql,
  LEGACY_CUSTOM_FIELD_EMAIL_KEYS,
  recordEmailSuppressionsTx,
  resolvePeopleByEmailIdentitiesTx,
} from './suppressions.js';
import {
  CrmDomainError,
  resolvePipelineWonStageSlug,
  type ActorContext,
  type CrmRepository,
} from './repository.js';
import { fiscalQuarterRange } from './revenue.js';
import {
  recordSignerActionOnClient,
  summarizeSignerChain,
  type QuoteSignerRow,
} from './v18-deal-room.js';
import {
  hasBusyIntervalConflict,
  isSlotWithinWorkingHours,
  normalizeWorkingHours,
  parseExternalBusyIntervals,
  type WorkingHoursRule,
} from './workspace.js';

function isPgExclusionViolation(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === '23P01');
}

interface AttributionRecord {
  id: string;
  custom_fields: Record<string, unknown>;
}

export interface OriginBucketSourceData {
  fx: Array<{ from_currency: string; to_currency: string; rate_micros: number }>;
  people: Array<AttributionRecord & { company_id: string | null; created_at: string }>;
  companies: Array<AttributionRecord & { name: string }>;
  deals: Array<AttributionRecord & {
    title: string;
    status: 'open' | 'won' | 'lost';
    forecast_category: string | null;
    amount_cents: number;
    currency: string;
    company_id: string | null;
    primary_person_id: string | null;
    created_at: string;
    updated_at: string;
  }>;
}

export interface IngestedInbound {
  personId: string | null;
  identityResolution?: 'resolved' | 'ambiguous' | 'unresolved';
  ambiguousPersonIds?: string[];
  addressSuppressed?: boolean;
  ambiguousProposalId?: string | null;
  withdrawal?: Awaited<ReturnType<typeof withdrawConsent>>;
  bodyAvailable?: boolean;
  bodyOmittedByPrivacyTier?: boolean;
  metadataReviewRequired?: boolean;
  metadataReviewProposalId?: string | null;
  pausedCadenceIds?: string[];
}

function trimNullableText(value: string | null | undefined, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\r\n\0]+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxLen);
}

export interface RedactedSyncMessageInput {
  explicitOptOut?: boolean;
  externalMessageId: string;
  threadId?: string | null;
  rfcMessageId?: string | null;
  inReplyTo?: string | null;
  subjectMetadata?: string | null;
  listUnsubscribe?: string | null;
  direction: 'inbound' | 'outbound';
  fromEmail: string;
  toEmails: string[];
  summary: string;
  bodyText: string | null;
  bodyAvailable?: boolean;
  bodyOmittedByPrivacyTier?: boolean;
  hasSubjectOrBody?: boolean;
  visibilityLevel: 'metadata_only' | 'subject_and_metadata' | 'full_content';
  occurredAt: string;
}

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
    const dealRes = await client.query<{ id: string; pipeline_slug: string | null; status: string }>(
      `SELECT id, pipeline_slug, status FROM public.crm_deals WHERE id = $1 FOR UPDATE`,
      [dealId],
    );
    const deal = dealRes.rows[0];
    if (deal && String(deal.status) !== 'won') {
      wonStageSlug = await resolvePipelineWonStageSlug(client, deal.pipeline_slug);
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
         WHERE id = $1`,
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
      deal: { id: string; title: string; owner_id: string | null } | null;
      company: { id: string; name: string; domain_norm: string | null; commerce_company_id: string | null } | null;
      line_items: Array<Record<string, unknown>>;
      signers: Array<Record<string, unknown>>;
    };
  }>(
    `SELECT jsonb_build_object(
       'deal', (
         SELECT jsonb_build_object('id', id, 'title', title, 'owner_id', owner_id)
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
      deal: handoffCtx.deal,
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

export class CrmPhase2Repository {
  constructor(
    private readonly pool: Pool,
    private readonly core: CrmRepository,
  ) {}

  // =========================================================================
  // LANE 1: REP MAILBOXES, PRIVACY-TIER SYNC & DAILY-CAP OUTBOUND
  // =========================================================================

  async listMailboxes(ctx: ActorContext): Promise<Array<Record<string, unknown>>> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT m.*,
              GREATEST(
                COALESCE((
                  SELECT d.send_count
                  FROM public.crm_mailbox_daily_sends d
                  WHERE d.org_id = m.org_id
                    AND d.mailbox_id = m.id
                    AND d.send_date_utc = (now() AT TIME ZONE 'UTC')::date
                  LIMIT 1
                ), 0),
                (SELECT COUNT(*)::int FROM public.crm_mailbox_sync_events e
                 WHERE e.org_id = m.org_id AND e.mailbox_id = m.id
                   AND e.direction = 'outbound'
                   AND e.occurred_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
              )::int AS sent_today
       FROM public.crm_mailboxes m
       ORDER BY m.created_at DESC`,
    );
    return res.rows.map((row) => {
      const optOutBodyDetectionAvailable = row.privacy_tier === 'full_content' || row.privacy_tier === 'full_body';
      return {
        ...row,
        optOutBodyDetectionAvailable,
        opt_out_body_detection_available: optOutBodyDetectionAvailable,
      };
    });
  }

  async getMailbox(ctx: ActorContext, mailboxId: string): Promise<Record<string, unknown>> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT m.*,
              GREATEST(
                COALESCE((
                  SELECT d.send_count
                  FROM public.crm_mailbox_daily_sends d
                  WHERE d.org_id = m.org_id
                    AND d.mailbox_id = m.id
                    AND d.send_date_utc = (now() AT TIME ZONE 'UTC')::date
                  LIMIT 1
                ), 0),
                (SELECT COUNT(*)::int FROM public.crm_mailbox_sync_events e
                 WHERE e.org_id = m.org_id AND e.mailbox_id = m.id
                   AND e.direction = 'outbound'
                   AND e.occurred_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
              )::int AS sent_today
       FROM public.crm_mailboxes m
       WHERE m.id = $1`,
      [mailboxId],
    );
    const row = res.rows[0];
    if (!row) throw new CrmDomainError(404, 'MAILBOX_NOT_FOUND', `Mailbox '${mailboxId}' not found`);
    const optOutBodyDetectionAvailable = row.privacy_tier === 'full_content' || row.privacy_tier === 'full_body';
    return {
      ...row,
      optOutBodyDetectionAvailable,
      opt_out_body_detection_available: optOutBodyDetectionAvailable,
    };
  }

  async createMailbox(
    ctx: ActorContext,
    input: {
      email_address: string;
      provider: 'gmail' | 'm365' | 'imap_smtp' | 'bcc';
      connect_binding_ref?: string;
      privacy_tier?: 'metadata_only' | 'subject_and_metadata' | 'full_content';
      daily_send_cap?: number;
    },
  ): Promise<Record<string, unknown>> {
    const emailNorm = normalizeEmail(input.email_address);
    if (!emailNorm) throw new CrmDomainError(422, 'INVALID_EMAIL', 'Invalid mailbox email address');
    if (input.provider !== 'bcc' && !input.connect_binding_ref) {
      throw new CrmDomainError(
        422,
        'MISSING_CONNECT_BINDING_REF',
        `Provider '${input.provider}' requires a connect_binding_ref (e.g. connect:google-workspace/rep-alice); raw tokens are never stored in CRM`,
      );
    }

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_mailboxes
          (org_id, owner_id, email_address, provider, connect_binding_ref, privacy_tier, daily_send_cap)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (org_id, email_address) DO UPDATE SET
           provider = EXCLUDED.provider,
           connect_binding_ref = EXCLUDED.connect_binding_ref,
           privacy_tier = EXCLUDED.privacy_tier,
           daily_send_cap = EXCLUDED.daily_send_cap,
           status = 'active',
           cursor_json = CASE
             WHEN public.crm_mailboxes.cursor_json -> 'reconsentRequired' = 'true'::jsonb
               THEN (COALESCE(public.crm_mailboxes.cursor_json, '{}'::jsonb)
                     - 'reconsentRequired' - 'missingScopes' - 'lastSyncError')
                    || jsonb_build_object('syncHealth', 'healthy')
             ELSE COALESCE(public.crm_mailboxes.cursor_json, '{}'::jsonb)
                  - 'reconsentRequired' - 'missingScopes'
           END,
           updated_at = now()
         RETURNING *`,
        [
          ctx.orgId,
          ctx.actorId,
          emailNorm,
          input.provider,
          input.connect_binding_ref ?? null,
          input.privacy_tier ?? 'metadata_only',
          input.daily_send_cap ?? 100,
        ],
      );
      return res.rows[0]!;
    });
  }

  async ingestMailboxMessages(
    ctx: ActorContext,
    mailboxId: string,
    messages: RedactedSyncMessageInput[],
    nextCursor?: Record<string, unknown>,
  ): Promise<{ syncedCount: number; deduplicatedCount: number; updatedPeopleIds: string[]; inbound: Map<string, IngestedInbound> }> {
    const kernel = await initKernel();
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const inbound = new Map<string, IngestedInbound>();
      // Serialize cursor advancement and deduplication within this mailbox only.
      const mbRes = await client.query<Record<string, unknown>>(
        `SELECT id, email_address, privacy_tier, cursor_json FROM public.crm_mailboxes WHERE id = $1 FOR NO KEY UPDATE`,
        [mailboxId],
      );
      const mailbox = mbRes.rows[0];
      if (!mailbox) throw new CrmDomainError(404, 'MAILBOX_NOT_FOUND', `Mailbox '${mailboxId}' not found`);
      const mailboxEmail = String(mailbox.email_address).toLowerCase();

      // Normalize valid messages & deduplicate within the incoming batch first
      const prepared: Array<
        RedactedSyncMessageInput & {
          counterparty: string;
          domain: string | null;
          providerThreadId: string | null;
          rfcMessageIdNorm: string | null;
          inReplyToNorm: string | null;
          subjectMetadataNorm: string | null;
        }
      > = [];
      const seenBatchIds = new Set<string>();
      let deduplicatedCount = 0;

      for (const m of messages) {
        const counterparty =
          m.direction === 'inbound'
            ? m.fromEmail.toLowerCase()
            : (m.toEmails.find((e) => e.toLowerCase() !== mailboxEmail) ?? m.toEmails[0] ?? '').toLowerCase();
        if (!counterparty) continue;
        if (seenBatchIds.has(m.externalMessageId)) {
          deduplicatedCount += 1;
          continue;
        }
        seenBatchIds.add(m.externalMessageId);
        prepared.push({
          ...m,
          counterparty,
          domain: counterparty.split('@')[1] ?? null,
          providerThreadId: trimNullableText(m.threadId, 320),
          rfcMessageIdNorm: trimNullableText(m.rfcMessageId, 512),
          inReplyToNorm: trimNullableText(m.inReplyTo, 512),
          subjectMetadataNorm:
            m.visibilityLevel === 'metadata_only' ? null : trimNullableText(m.subjectMetadata, 500),
        });
      }

      if (prepared.length === 0) {
        if (nextCursor) {
          await client.query(
            `UPDATE public.crm_mailboxes SET cursor_json = $2::jsonb, updated_at = now() WHERE id = $1`,
            [mailboxId, JSON.stringify(nextCursor)],
          );
        }
        return { syncedCount: 0, deduplicatedCount, updatedPeopleIds: [], inbound };
      }

      // 1 single query: check already-synced external_message_ids, outbound rfc_message_id matches,
      // and companies in bulk; resolve people canonically across primary, identity, emails_json, and custom_fields.
      const extIds = prepared.map((m) => m.externalMessageId);
      const uniqueEmails = [...new Set(prepared.map((m) => m.counterparty))];
      const uniqueDomains = [...new Set(prepared.map((m) => m.domain).filter((d): d is string => Boolean(d)))];
      const uniqueOutboundRfcIds = [
        ...new Set(
          prepared
            .filter((m) => m.direction === 'outbound' && Boolean(m.rfcMessageIdNorm))
            .map((m) => m.rfcMessageIdNorm!),
        ),
      ];

      const lookupRes = await client.query<{
        existing_ext_ids: string[];
        existing_by_rfc: Array<{
          id: string;
          external_message_id: string;
          rfc_message_id: string;
        }>;
        companies: Array<{ id: string; domain_norm: string }>;
      }>(
        `SELECT
           COALESCE(
             (SELECT array_agg(external_message_id)
              FROM public.crm_mailbox_sync_events
              WHERE mailbox_id = $1 AND external_message_id = ANY($2::text[])),
             ARRAY[]::text[]
           ) AS existing_ext_ids,
           COALESCE(
             (SELECT jsonb_agg(jsonb_build_object(
                'id', id,
                'external_message_id', external_message_id,
                'rfc_message_id', rfc_message_id
              ))
              FROM public.crm_mailbox_sync_events
              WHERE mailbox_id = $1
                AND direction = 'outbound'
                AND rfc_message_id IS NOT NULL
                AND rfc_message_id = ANY($4::text[])),
             '[]'::jsonb
           ) AS existing_by_rfc,
           COALESCE(
             (SELECT jsonb_agg(jsonb_build_object('id', id, 'domain_norm', domain_norm))
              FROM public.crm_companies
              WHERE archived_at IS NULL AND domain_norm = ANY($3::text[])),
             '[]'::jsonb
           ) AS companies`,
        [mailboxId, extIds, uniqueDomains, uniqueOutboundRfcIds],
      );
      const resolvedIdentities = await resolvePeopleByEmailIdentitiesTx(client, ctx.orgId, uniqueEmails);

      const lookup = lookupRes.rows[0]!;
      const existingExtSet = new Set(lookup.existing_ext_ids ?? []);
      const existingByRfc = new Map<string, { id: string; external_message_id: string }>();
      for (const row of lookup.existing_by_rfc ?? []) {
        if (row.rfc_message_id && !existingByRfc.has(row.rfc_message_id)) {
          existingByRfc.set(row.rfc_message_id, {
            id: row.id,
            external_message_id: row.external_message_id,
          });
        }
      }
      const companyByDomain = new Map<string, string>();
      for (const c of lookup.companies ?? []) {
        companyByDomain.set(c.domain_norm.toLowerCase(), c.id);
      }

      const toReconcile: Array<{
        eventId: string;
        externalMessageId: string;
        providerThreadId: string | null;
        inReplyTo: string | null;
        subjectMetadata: string | null;
      }> = [];
      const toInsert: Array<{
        msg: (typeof prepared)[number];
        personId: string | null;
        companyId: string | null;
        identityResolution: 'resolved' | 'ambiguous' | 'unresolved';
        ambiguousPersonIds: string[];
        activityTargetSlug: 'person' | 'company' | null;
        activityTargetId: string | null;
      }> = [];
      const touchedPeople = new Set<string>();

      for (const m of prepared) {
        if (existingExtSet.has(m.externalMessageId)) {
          deduplicatedCount += 1;
          continue;
        }
        if (m.direction === 'outbound' && m.rfcMessageIdNorm) {
          const matchedOutbound = existingByRfc.get(m.rfcMessageIdNorm);
          if (matchedOutbound) {
            existingByRfc.delete(m.rfcMessageIdNorm);
            existingExtSet.add(m.externalMessageId);
            toReconcile.push({
              eventId: matchedOutbound.id,
              externalMessageId: m.externalMessageId,
              providerThreadId: m.providerThreadId,
              inReplyTo: m.inReplyToNorm,
              subjectMetadata: m.subjectMetadataNorm,
            });
            deduplicatedCount += 1;
            continue;
          }
        }
        const identityKey = normalizeEmail(m.counterparty) ?? m.counterparty;
        const resolved = resolvedIdentities.get(identityKey);
        const identityResolution = resolved?.status ?? 'unresolved';
        const ambiguousPersonIds = resolved?.status === 'ambiguous' ? resolved.personIds : [];
        const personId = resolved?.status === 'resolved' ? resolved.personId : null;
        const companyId =
          (resolved?.status === 'resolved' ? resolved.companyId : null) ??
          (m.domain ? companyByDomain.get(m.domain) ?? null : null);
        if (personId) touchedPeople.add(personId);
        toInsert.push({
          msg: m,
          personId,
          companyId,
          identityResolution,
          ambiguousPersonIds,
          activityTargetSlug: personId ? 'person' : companyId ? 'company' : null,
          activityTargetId: personId ?? companyId ?? null,
        });
      }

      if (toReconcile.length > 0) {
        await client.query(
          `UPDATE public.crm_mailbox_sync_events AS e
           SET external_message_id = u.ext_id,
               provider_thread_id = COALESCE(u.provider_thread_id, e.provider_thread_id),
               in_reply_to = COALESCE(u.in_reply_to, e.in_reply_to),
               subject_metadata = COALESCE(u.subject_metadata, e.subject_metadata)
           FROM unnest(
             $3::uuid[], $4::text[], $5::text[], $6::text[], $7::text[]
           ) AS u(id, ext_id, provider_thread_id, in_reply_to, subject_metadata)
           WHERE e.org_id = $1
             AND e.mailbox_id = $2::uuid
             AND e.id = u.id`,
          [
            ctx.orgId,
            mailboxId,
            toReconcile.map((r) => r.eventId),
            toReconcile.map((r) => r.externalMessageId),
            toReconcile.map((r) => r.providerThreadId),
            toReconcile.map((r) => r.inReplyTo),
            toReconcile.map((r) => r.subjectMetadata),
          ],
        );
      }

      if (toInsert.length > 0) {
        // Bulk UNNEST insert activities for matched messages
        const actItems = toInsert
          .map((item, idx) => ({ item, idx }))
          .filter((x) => x.item.activityTargetSlug !== null && x.item.activityTargetId !== null);

        const activityIdByIdx = new Map<number, string>();
        if (actItems.length > 0) {
          const actRes = await client.query<{ ord: number; id: string }>(
            `WITH input_rows AS (
               SELECT * FROM unnest(
                 $2::int[], $3::text[], $4::uuid[], $5::text[], $6::text[], $7::text[], $8::timestamptz[]
               ) AS u(ord, object_slug, record_id, summary, body_text, visibility_level, occurred_at)
             ),
             inserted AS (
               INSERT INTO public.crm_activities
                 (org_id, object_slug, record_id, kind, summary, body_text, visibility_level, actor_kind, actor_id, occurred_at)
               SELECT $1, object_slug, record_id, 'email', summary, body_text, visibility_level, 'sync', $9, occurred_at
               FROM input_rows
               ORDER BY ord
               RETURNING id
             )
             SELECT i.ord, ins.id
             FROM (SELECT ord, row_number() OVER (ORDER BY ord) AS rn FROM input_rows) i
             JOIN (SELECT id, row_number() OVER () AS rn FROM inserted) ins ON ins.rn = i.rn`,
            [
              ctx.orgId,
              actItems.map((x) => x.idx),
              actItems.map((x) => x.item.activityTargetSlug!),
              actItems.map((x) => x.item.activityTargetId!),
              actItems.map((x) => x.item.msg.summary),
              actItems.map((x) => x.item.msg.bodyText),
              // Activities and mailbox sync events use different names for the subject-only tier.
              actItems.map(({ item }) => item.msg.visibilityLevel === 'subject_and_metadata'
                ? 'subject_only' : item.msg.visibilityLevel),
              actItems.map((x) => x.item.msg.occurredAt),
              mailboxEmail,
            ],
          );
          for (const row of actRes.rows) {
            activityIdByIdx.set(row.ord, row.id);
          }
        }

        // Bulk UNNEST insert sync events
        await client.query(
          `INSERT INTO public.crm_mailbox_sync_events
            (org_id, mailbox_id, external_message_id, direction, counterparty_email_norm, person_id, company_id, activity_id, privacy_tier, occurred_at, provider_thread_id, rfc_message_id, in_reply_to, subject_metadata)
           SELECT $1, $2, u.ext_id, u.direction, u.counterparty, u.person_id, u.company_id, u.activity_id, u.privacy_tier, u.occurred_at, u.provider_thread_id, u.rfc_message_id, u.in_reply_to, u.subject_metadata
           FROM unnest(
             $3::text[], $4::text[], $5::text[], $6::uuid[], $7::uuid[], $8::uuid[], $9::text[], $10::timestamptz[], $11::text[], $12::text[], $13::text[], $14::text[]
           ) AS u(ext_id, direction, counterparty, person_id, company_id, activity_id, privacy_tier, occurred_at, provider_thread_id, rfc_message_id, in_reply_to, subject_metadata)`,
          [
            ctx.orgId,
            mailboxId,
            toInsert.map((x) => x.msg.externalMessageId),
            toInsert.map((x) => x.msg.direction),
            toInsert.map((x) => x.msg.counterparty),
            toInsert.map((x) => x.personId),
            toInsert.map((x) => x.companyId),
            toInsert.map((_, idx) => activityIdByIdx.get(idx) ?? null),
            toInsert.map((x) => x.msg.visibilityLevel),
            toInsert.map((x) => x.msg.occurredAt),
            toInsert.map((x) => x.msg.providerThreadId),
            toInsert.map((x) => x.msg.rfcMessageIdNorm),
            toInsert.map((x) => x.msg.inReplyToNorm),
            toInsert.map((x) => x.msg.subjectMetadataNorm),
          ],
        );

        // Consent, durable address-level suppression, and ambiguous review proposals must commit
        // atomically with the inbound message, before any optional AI work.
        const inboundOptOuts = toInsert.filter(
          (item) => item.msg.direction === 'inbound' && item.msg.explicitOptOut,
        );
        const suppressedOptOutAddresses = new Set<string>();
        if (inboundOptOuts.length > 0) {
          await recordEmailSuppressionsTx(
            client,
            ctx.orgId,
            inboundOptOuts.map((item) => ({
              email: item.msg.counterparty,
              reason: 'unsubscribe' as const,
              sourcePersonId: item.personId ?? null,
              provenance: 'inbound_unsubscribe',
            })),
          );
          for (const item of inboundOptOuts) {
            const norm = normalizeEmail(item.msg.counterparty);
            if (norm) suppressedOptOutAddresses.add(norm);
          }
        }

        const optedOut = new Map<string, Awaited<ReturnType<typeof withdrawConsent>>>();
        const optOutEmailsByPerson = new Map<string, string[]>();
        for (const item of inboundOptOuts) {
          if (!item.personId) continue;
          const list = optOutEmailsByPerson.get(item.personId) ?? [];
          list.push(item.msg.counterparty);
          optOutEmailsByPerson.set(item.personId, list);
        }
        for (const personId of [...optOutEmailsByPerson.keys()].sort()) {
          optedOut.set(
            personId,
            await withdrawConsent(client, ctx, personId, {
              reason: 'Inbound unsubscribe / opt-out reply',
              extraEmails: optOutEmailsByPerson.get(personId),
            }),
          );
        }

        const ambiguousOptOuts = inboundOptOuts.filter(
          (item) => item.identityResolution === 'ambiguous' && item.ambiguousPersonIds.length > 1,
        );
        const ambiguousProposalByExtId = new Map<string, string>();
        if (ambiguousOptOuts.length > 0) {
          const propRes = await client.query<{ ord: number; id: string }>(
            `WITH src AS (
               SELECT * FROM unnest(
                 $2::int[], $3::uuid[], $4::text[], $5::text[], $6::jsonb[]
               ) AS u(ord, person_id, headline, rationale, payload_json)
             ),
             inserted AS (
               INSERT INTO public.crm_agent_proposals
                 (org_id, kind, intent, confidence_bps, risk, status, object_slug, record_id, person_id,
                  headline, rationale, payload_json, created_by)
               SELECT $1, 'opt_out_compliance', 'unsubscribe_optout_ambiguous', 9800, 'high', 'pending',
                      'person', src.person_id, src.person_id, src.headline, src.rationale, src.payload_json,
                      'archway-reply-agent'
               FROM src
               ORDER BY src.ord
               RETURNING id
             )
             SELECT i.ord, ins.id
             FROM (SELECT ord, row_number() OVER (ORDER BY ord) AS rn FROM src) i
             JOIN (SELECT id, row_number() OVER () AS rn FROM inserted) ins ON ins.rn = i.rn`,
            [
              ctx.orgId,
              ambiguousOptOuts.map((_, idx) => idx),
              ambiguousOptOuts.map((item) => item.ambiguousPersonIds[0]!),
              ambiguousOptOuts.map((item) => `Review ambiguous opt-out sender ${item.msg.counterparty}`),
              ambiguousOptOuts.map(
                (item) =>
                  `Inbound unsubscribe from ${item.msg.counterparty} matched ${item.ambiguousPersonIds.length} active contacts. The email address was suppressed immediately; review matching contacts to withdraw consent and stop cadences.`,
              ),
              ambiguousOptOuts.map((item) =>
                JSON.stringify({
                  from_email: item.msg.counterparty,
                  external_message_id: item.msg.externalMessageId,
                  ambiguous_person_ids: item.ambiguousPersonIds,
                  address_suppressed: true,
                }),
              ),
            ],
          );
          for (const row of propRes.rows) {
            const matched = ambiguousOptOuts[row.ord];
            if (matched) ambiguousProposalByExtId.set(matched.msg.externalMessageId, row.id);
          }
        }

        // Fail-safe privacy alignment: when an inbound reply arrives on a privacy tier that omitted
        // the full readable body (`bodyAvailable === false`) and was not already detected as an explicit
        // opt-out, queue an opt_out_compliance human-review card immediately in the sync transaction.
        // Do NOT mutate crm_cadence_runs directly here: advanceRepCadenceStep is the canonical
        // stop-on-reply gate and halts active cadences with outcome/status = 'stopped_reply' (0 sends)
        // whenever an inbound sync event OR unresolved metadata_only_reply_requires_review proposal exists.
        const metadataReviewCandidates = toInsert.filter(
          (item) =>
            item.msg.direction === 'inbound' &&
            !item.msg.explicitOptOut &&
            item.msg.bodyAvailable === false &&
            (item.msg.bodyOmittedByPrivacyTier === true ||
              item.msg.visibilityLevel === 'subject_and_metadata' ||
              item.msg.visibilityLevel === 'metadata_only'),
        );
        // Historical empty-content placeholders (no subject and no body, e.g. metadata_only backfill
        // predating any active cadence) only trigger metadata review when an active cadence already
        // started on or before the message's occurredAt timestamp.
        const emptyContentPersonIds = [
          ...new Set(
            metadataReviewCandidates
              .filter((item) => item.msg.hasSubjectOrBody === false)
              .flatMap((item) => [
                ...(item.personId ? [item.personId] : []),
                ...item.ambiguousPersonIds,
              ]),
          ),
        ];
        const activeCadenceMinStartByPerson = new Map<string, number>();
        if (emptyContentPersonIds.length > 0) {
          const activeRunsRes = await client.query<{ person_id: string; min_started_at: string }>(
            `SELECT person_id, min(started_at)::text AS min_started_at
             FROM public.crm_cadence_runs
             WHERE org_id = $1
               AND status = 'active'
               AND person_id = ANY($2::uuid[])
             GROUP BY person_id`,
            [ctx.orgId, emptyContentPersonIds],
          );
          for (const row of activeRunsRes.rows) {
            const ms = Date.parse(row.min_started_at);
            if (Number.isFinite(ms)) activeCadenceMinStartByPerson.set(row.person_id, ms);
          }
        }
        const metadataReviewReplies = metadataReviewCandidates.filter((item) => {
          if (item.msg.hasSubjectOrBody !== false) return true;
          const msgMs = Date.parse(item.msg.occurredAt);
          if (!Number.isFinite(msgMs)) return false;
          const candidatePeople = [
            ...(item.personId ? [item.personId] : []),
            ...item.ambiguousPersonIds,
          ];
          return candidatePeople.some((pid) => {
            const startedMs = activeCadenceMinStartByPerson.get(pid);
            return startedMs !== undefined && msgMs >= startedMs;
          });
        });
        const metadataReviewProposalByExtId = new Map<string, string>();
        if (metadataReviewReplies.length > 0) {
          const reviewTargets = metadataReviewReplies
            .map((item) => {
              const targetPersonId = item.personId ?? item.ambiguousPersonIds[0] ?? null;
              const targetRecordId = targetPersonId ?? item.companyId;
              const targetSlug = targetPersonId ? 'person' : item.companyId ? 'company' : null;
              if (!targetRecordId || !targetSlug) return null;
              return { item, targetPersonId, targetRecordId, targetSlug };
            })
            .filter((x): x is NonNullable<typeof x> => x !== null);

          if (reviewTargets.length > 0) {
            const reviewPropRes = await client.query<{ ord: number; id: string }>(
              `WITH src AS (
                 SELECT * FROM unnest(
                   $2::int[], $3::text[], $4::uuid[], $5::uuid[], $6::text[], $7::text[], $8::jsonb[]
                 ) AS u(ord, object_slug, record_id, person_id, headline, rationale, payload_json)
               ),
               inserted AS (
                 INSERT INTO public.crm_agent_proposals
                   (org_id, kind, intent, confidence_bps, risk, status, object_slug, record_id, person_id,
                    headline, rationale, payload_json, created_by)
                 SELECT $1, 'opt_out_compliance', 'metadata_only_reply_requires_review', 7500, 'high', 'pending',
                        src.object_slug, src.record_id, src.person_id, src.headline, src.rationale, src.payload_json,
                        'archway-reply-agent'
                 FROM src
                 ORDER BY src.ord
                 RETURNING id
               )
               SELECT i.ord, ins.id
               FROM (SELECT ord, row_number() OVER (ORDER BY ord) AS rn FROM src) i
               JOIN (SELECT id, row_number() OVER () AS rn FROM inserted) ins ON ins.rn = i.rn`,
              [
                ctx.orgId,
                reviewTargets.map((_, idx) => idx),
                reviewTargets.map((t) => t.targetSlug),
                reviewTargets.map((t) => t.targetRecordId),
                reviewTargets.map((t) => t.targetPersonId),
                reviewTargets.map(
                  (t) =>
                    `Review inbound reply from ${t.item.msg.counterparty} (body hidden by ${t.item.msg.visibilityLevel})`,
                ),
                reviewTargets.map(
                  (t) =>
                    `Inbound reply from ${t.item.msg.counterparty} arrived while mailbox privacy mode (${t.item.msg.visibilityLevel}) omitted the full reply body. Automated cadence sends are halted fail-safe on stop-on-reply; review the reply before resuming outreach.`,
                ),
                reviewTargets.map((t) =>
                  JSON.stringify({
                    reason: 'metadata_only_reply_requires_review',
                    from_email: t.item.msg.counterparty,
                    subject: t.item.msg.subjectMetadata ?? null,
                    external_message_id: t.item.msg.externalMessageId,
                    privacy_tier: t.item.msg.visibilityLevel,
                    body_available: false,
                    body_omitted_by_privacy_tier: true,
                    paused_cadence_ids: [],
                  }),
                ),
              ],
            );
            for (const row of reviewPropRes.rows) {
              const matched = reviewTargets[row.ord];
              if (matched) metadataReviewProposalByExtId.set(matched.item.msg.externalMessageId, row.id);
            }
          }
        }

        const metadataReviewExtIds = new Set(metadataReviewReplies.map((item) => item.msg.externalMessageId));

        for (const { personId, identityResolution, ambiguousPersonIds, msg } of toInsert) {
          if (msg.direction !== 'inbound') continue;
          const withdrawal = personId ? optedOut.get(personId) : undefined;
          if (withdrawal && !msg.explicitOptOut) continue;
          const norm = normalizeEmail(msg.counterparty);
          const isMetadataReview = metadataReviewExtIds.has(msg.externalMessageId);
          inbound.set(msg.externalMessageId, {
            personId,
            identityResolution,
            ambiguousPersonIds,
            addressSuppressed: Boolean(msg.explicitOptOut && norm && suppressedOptOutAddresses.has(norm)),
            ambiguousProposalId: ambiguousProposalByExtId.get(msg.externalMessageId) ?? null,
            withdrawal,
            ...(msg.bodyAvailable !== undefined ? { bodyAvailable: msg.bodyAvailable } : {}),
            ...(msg.bodyOmittedByPrivacyTier !== undefined
              ? { bodyOmittedByPrivacyTier: msg.bodyOmittedByPrivacyTier }
              : {}),
            ...(isMetadataReview
              ? {
                  metadataReviewRequired: true,
                  metadataReviewProposalId: metadataReviewProposalByExtId.get(msg.externalMessageId) ?? null,
                  pausedCadenceIds: [],
                }
              : {}),
          });
        }
        const replies = toInsert.filter(x => x.personId && x.msg.direction === 'inbound');
        if (replies.length) {
          await client.query(
            `WITH latest_reply AS (
               SELECT person_id, max(occurred_at) AS replied_at
               FROM unnest($2::uuid[], $3::timestamptz[]) AS r(person_id, occurred_at)
               GROUP BY person_id
             )
             UPDATE public.crm_agent_proposals p
             SET status = 'expired', updated_at = now()
             FROM latest_reply r
             WHERE p.org_id = $1 AND p.person_id = r.person_id
               AND p.kind = 'reply_response' AND p.status = 'pending'
               AND p.intent IN ('inbound_lead_qualification', 'gtm_router_high_lane')
               AND p.created_at <= r.replied_at`,
            [ctx.orgId, replies.map(x => x.personId), replies.map(x => x.msg.occurredAt)],
          );
        }
      }

      // Refresh Warmest Intro relationship scores in bulk (2 queries total instead of 2N)
      const touchedIds = [...touchedPeople];
      if (touchedIds.length > 0) {
        const actsRes = await client.query<{ record_id: string; kind: string; occurred_at: string }>(
          `SELECT record_id, kind, occurred_at
           FROM (
             SELECT record_id, kind, occurred_at,
                    row_number() OVER (PARTITION BY record_id ORDER BY occurred_at DESC) AS rn
             FROM public.crm_activities
             WHERE object_slug = 'person'
               AND record_id = ANY($1::uuid[])
               AND kind IN ('email', 'meeting', 'call')
           ) ranked
           WHERE rn <= 50`,
          [touchedIds],
        );

        const actsByPerson = new Map<string, Array<{ kind: string; occurred_at: string }>>();
        for (const a of actsRes.rows) {
          const list = actsByPerson.get(a.record_id) ?? [];
          list.push(a);
          actsByPerson.set(a.record_id, list);
        }

        const nowMs = Date.now();
        const scores = touchedIds.map((pid) => {
          const events = (actsByPerson.get(pid) ?? []).map((a) => ({
            kind: a.kind === 'meeting' ? 'meeting_1on1' : 'email_reply',
            days_ago: Math.max(0, Math.floor((nowMs - new Date(a.occurred_at).getTime()) / 86_400_000)),
          }));
          return kernel.scoreRelationship(events).score;
        });

        await client.query(
          `UPDATE public.crm_people p
           SET relationship_score = u.score, last_contacted_at = now(), updated_at = now()
           FROM unnest($1::uuid[], $2::smallint[]) AS u(id, score)
           WHERE p.id = u.id`,
          [touchedIds, scores],
        );
      }

      if (nextCursor) {
        await client.query(
          `UPDATE public.crm_mailboxes SET cursor_json = $2::jsonb, updated_at = now() WHERE id = $1`,
          [mailboxId, JSON.stringify(nextCursor)],
        );
      }

      return { syncedCount: toInsert.length, deduplicatedCount, updatedPeopleIds: touchedIds, inbound };
    });
  }

  async getRecipientConsentAndDailyCount(
    ctx: ActorContext,
    mailboxId: string,
    toEmail: string,
  ): Promise<{
    mailbox: Record<string, unknown>;
    dailySentCount: number;
    personId: string | null;
    recipientConsentState: string | null;
  }> {
    const emailNorm = normalizeEmail(toEmail);
    if (!emailNorm) throw new CrmDomainError(422, 'INVALID_EMAIL', `Invalid recipient email '${toEmail}'`);
    const res = await withOrgReadQuery<{
      payload: {
        mailbox: Record<string, unknown> | null;
        dailySentCount: number;
        suppression: { status: string; reason: string; source_person_id: string | null; reconsented_at: string | null } | null;
        withdrawnPerson: { id: string; consent_state: string; updated_at: string } | null;
        person: { id: string; consent_state: string } | null;
      };
    }>(
      this.pool,
      ctx.orgId,
      `SELECT jsonb_build_object(
         'mailbox', (SELECT row_to_json(m) FROM public.crm_mailboxes m WHERE m.id = $1 LIMIT 1),
         'dailySentCount', GREATEST(
           COALESCE((
             SELECT d.send_count
             FROM public.crm_mailbox_daily_sends d
             WHERE d.mailbox_id = $1 AND d.send_date_utc = (now() AT TIME ZONE 'UTC')::date
             LIMIT 1
           ), 0),
           (
             SELECT COUNT(*)::int FROM public.crm_mailbox_sync_events
             WHERE mailbox_id = $1 AND direction = 'outbound'
               AND occurred_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
           )
         ),
         'suppression', (
           SELECT row_to_json(s) FROM (
             SELECT status, reason, source_person_id, reconsented_at
             FROM public.crm_email_suppressions
             WHERE email_norm = $2
             LIMIT 1
           ) s
         ),
         'withdrawnPerson', (
           SELECT row_to_json(wp) FROM (
             SELECT p.id, p.consent_state, p.updated_at
             FROM public.crm_people p
             WHERE p.consent_state = 'withdrawn'
               AND (
                 p.primary_email_norm = $2
                 OR (jsonb_typeof(p.emails_json) = 'array' AND p.emails_json ? $2)
                 OR (jsonb_typeof(p.custom_fields->'secondary_emails') = 'array' AND (p.custom_fields->'secondary_emails') ? $2)
                 OR ${buildLegacyCustomFieldsEmailMatchSql('$2', '$3', 'p')}
                 OR EXISTS (
                   SELECT 1 FROM public.crm_contact_email_identities i
                   WHERE i.person_id = p.id AND i.email_norm = $2
                 )
               )
             ORDER BY p.archived_at NULLS FIRST, p.updated_at DESC
             LIMIT 1
           ) wp
         ),
         'person', (
           SELECT row_to_json(p) FROM (
             SELECT p.id, p.consent_state
             FROM public.crm_people p
             WHERE p.archived_at IS NULL
               AND (
                 p.primary_email_norm = $2
                 OR (jsonb_typeof(p.emails_json) = 'array' AND p.emails_json ? $2)
                 OR (jsonb_typeof(p.custom_fields->'secondary_emails') = 'array' AND (p.custom_fields->'secondary_emails') ? $2)
                 OR ${buildLegacyCustomFieldsEmailMatchSql('$2', '$3', 'p')}
                 OR EXISTS (
                   SELECT 1 FROM public.crm_contact_email_identities i
                   WHERE i.person_id = p.id AND i.email_norm = $2
                 )
               )
             ORDER BY (p.primary_email_norm = $2) DESC, p.updated_at DESC
             LIMIT 1
           ) p
         )
       ) AS payload`,
      [mailboxId, emailNorm, LEGACY_CUSTOM_FIELD_EMAIL_KEYS],
    );
    const p = res.rows[0]!.payload;
    if (!p.mailbox) throw new CrmDomainError(404, 'MAILBOX_NOT_FOUND', `Mailbox '${mailboxId}' not found`);
    const reconsentedAtMs =
      p.suppression?.status === 'reconsented' && p.suppression.reconsented_at
        ? Date.parse(p.suppression.reconsented_at)
        : NaN;
    const withdrawnSuperseded =
      Number.isFinite(reconsentedAtMs) &&
      p.withdrawnPerson !== null &&
      Date.parse(p.withdrawnPerson.updated_at) <= reconsentedAtMs;
    const isSuppressed =
      p.suppression?.status === 'suppressed' || (Boolean(p.withdrawnPerson) && !withdrawnSuperseded);
    return {
      mailbox: p.mailbox,
      dailySentCount: Number(p.dailySentCount ?? 0),
      personId: p.person?.id ?? p.withdrawnPerson?.id ?? p.suppression?.source_person_id ?? null,
      recipientConsentState: isSuppressed
        ? 'withdrawn'
        : p.person?.consent_state === 'withdrawn' && Number.isFinite(reconsentedAtMs)
          ? 'granted'
          : (p.person?.consent_state ?? null),
    };
  }

  async recordOutboundMailboxSendEvent(
    ctx: ActorContext,
    input: {
      mailboxId: string;
      externalMessageId: string;
      toEmail: string;
      personId?: string | null;
      companyId?: string | null;
      activityId?: string | null;
      privacyTier: string;
      occurredAt?: string;
      threadId?: string | null;
      rfcMessageId?: string | null;
      inReplyTo?: string | null;
      subjectMetadata?: string | null;
    },
  ): Promise<void> {
    const counterparty = normalizeEmail(input.toEmail) ?? input.toEmail.trim().toLowerCase();
    const tier =
      input.privacyTier === 'full_content' || input.privacyTier === 'subject_and_metadata'
        ? input.privacyTier
        : 'metadata_only';
    const providerThreadId = trimNullableText(input.threadId, 320);
    const rfcMessageId = trimNullableText(input.rfcMessageId, 512);
    const inReplyTo = trimNullableText(input.inReplyTo, 512);
    const subjectMetadata = tier === 'metadata_only' ? null : trimNullableText(input.subjectMetadata, 500);

    await withOrgWriteQuery(
      this.pool,
      ctx.orgId,
      `INSERT INTO public.crm_mailbox_sync_events
         (org_id, mailbox_id, external_message_id, direction, counterparty_email_norm, person_id, company_id, activity_id, privacy_tier, occurred_at, provider_thread_id, rfc_message_id, in_reply_to, subject_metadata)
       VALUES ($1, $2::uuid, $3, 'outbound', $4, $5::uuid, $6::uuid, $7::uuid, $8, COALESCE($9::timestamptz, now()), $10, $11, $12, $13)
       ON CONFLICT (org_id, mailbox_id, external_message_id) DO UPDATE SET
         activity_id = COALESCE(public.crm_mailbox_sync_events.activity_id, EXCLUDED.activity_id),
         provider_thread_id = COALESCE(public.crm_mailbox_sync_events.provider_thread_id, EXCLUDED.provider_thread_id),
         rfc_message_id = COALESCE(public.crm_mailbox_sync_events.rfc_message_id, EXCLUDED.rfc_message_id),
         in_reply_to = COALESCE(public.crm_mailbox_sync_events.in_reply_to, EXCLUDED.in_reply_to),
         subject_metadata = COALESCE(public.crm_mailbox_sync_events.subject_metadata, EXCLUDED.subject_metadata)`,
      [
        ctx.orgId,
        input.mailboxId,
        input.externalMessageId,
        counterparty,
        input.personId ?? null,
        input.companyId ?? null,
        input.activityId ?? null,
        tier,
        input.occurredAt ?? null,
        providerThreadId,
        rfcMessageId,
        inReplyTo,
        subjectMetadata,
      ],
    );
  }

  async beginOutboundMailboxSend(
    ctx: ActorContext,
    input: {
      mailboxId: string;
      idempotencyKey: string;
      toEmail: string;
      provider: string;
      privacyTier: 'metadata_only' | 'subject_and_metadata' | 'full_content';
      occurredAt?: string;
      threadId?: string | null;
      rfcMessageId?: string | null;
      inReplyTo?: string | null;
      subjectMetadata?: string | null;
    },
  ): Promise<{
    pendingEventId: string;
    pendingExternalMessageId: string;
    personId: string | null;
    companyId: string | null;
  }> {
    const emailNorm = normalizeEmail(input.toEmail);
    if (!emailNorm) {
      throw new CrmDomainError(422, 'INVALID_EMAIL', `Invalid recipient email '${input.toEmail}'`);
    }
    const domain = normalizeDomain(emailNorm.split('@')[1] ?? '');
    const pendingExternalMessageId = `pending:${input.idempotencyKey}`;
    const uncertainExternalMessageId = `uncertain:${input.idempotencyKey}`;
    const occurredAt = input.occurredAt ?? new Date().toISOString();
    const providerThreadId = trimNullableText(input.threadId, 320);
    const rfcMessageId = trimNullableText(input.rfcMessageId, 512);
    const inReplyTo = trimNullableText(input.inReplyTo, 512);
    const subjectMetadata =
      input.privacyTier === 'metadata_only' ? null : trimNullableText(input.subjectMetadata, 500);

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      // Lock the mailbox row (matching ingestMailboxMessages) so concurrent sends,
      // uncertain-state transitions, and sent-folder sync serialize cleanly.
      await client.query(`SELECT id FROM public.crm_mailboxes WHERE id = $1 FOR UPDATE`, [input.mailboxId]);

      const existing = await client.query<{ id: string; external_message_id: string }>(
        `SELECT id, external_message_id
         FROM public.crm_mailbox_sync_events
         WHERE org_id = $1
           AND mailbox_id = $2
           AND external_message_id IN ($3, $4)
         LIMIT 1`,
        [ctx.orgId, input.mailboxId, pendingExternalMessageId, uncertainExternalMessageId],
      );
      if (existing.rows[0]) {
        throw new CrmDomainError(
          409,
          'MAILBOX_SEND_DELIVERY_UNCERTAIN',
          'A prior outbound send attempt with this idempotency_key is pending or has an uncertain delivery state. Reconcile the mailbox sent folder before retrying with a fresh idempotency_key.',
          {
            mailbox_id: input.mailboxId,
            idempotency_key: input.idempotencyKey,
            event_id: existing.rows[0].id,
            external_message_id: existing.rows[0].external_message_id,
            reconciliation_required: true,
          },
        );
      }

      const matchRes = await client.query<{
        person_id: string | null;
        person_company_id: string | null;
        domain_company_id: string | null;
      }>(
        `SELECT
           (SELECT id FROM public.crm_people
            WHERE archived_at IS NULL AND primary_email_norm = $1 LIMIT 1) AS person_id,
           (SELECT company_id FROM public.crm_people
            WHERE archived_at IS NULL AND primary_email_norm = $1 LIMIT 1) AS person_company_id,
           (SELECT id FROM public.crm_companies
            WHERE archived_at IS NULL AND domain_norm = $2 LIMIT 1) AS domain_company_id`,
        [emailNorm, domain],
      );
      const personId = matchRes.rows[0]?.person_id ?? null;
      const companyId = matchRes.rows[0]?.person_company_id ?? matchRes.rows[0]?.domain_company_id ?? null;

      const insertRes = await client.query<{ id: string }>(
        `INSERT INTO public.crm_mailbox_sync_events
           (org_id, mailbox_id, external_message_id, direction, counterparty_email_norm, person_id, company_id, activity_id, privacy_tier, occurred_at, provider_thread_id, rfc_message_id, in_reply_to, subject_metadata)
         VALUES ($1, $2, $3, 'outbound', $4, $5, $6, NULL, $7, $8::timestamptz, $9, $10, $11, $12)
         ON CONFLICT (org_id, mailbox_id, external_message_id) DO NOTHING
         RETURNING id`,
        [
          ctx.orgId,
          input.mailboxId,
          pendingExternalMessageId,
          emailNorm,
          personId,
          companyId,
          input.privacyTier,
          occurredAt,
          providerThreadId,
          rfcMessageId,
          inReplyTo,
          subjectMetadata,
        ],
      );
      const inserted = insertRes.rows[0];
      if (!inserted) {
        throw new CrmDomainError(
          409,
          'MAILBOX_SEND_DELIVERY_UNCERTAIN',
          'A concurrent outbound send attempt with this idempotency_key is already in progress. Reconcile before retrying.',
          {
            mailbox_id: input.mailboxId,
            idempotency_key: input.idempotencyKey,
            reconciliation_required: true,
          },
        );
      }

      await client.query(
        `INSERT INTO public.crm_audit_events
           (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json, occurred_at)
         VALUES ($1, 'mailbox', $2::uuid, 'mailbox.send.pending', $3, $4, $5, $6::jsonb, $7::timestamptz)`,
        [
          ctx.orgId,
          input.mailboxId,
          ctx.sourceKind,
          ctx.actorKind,
          ctx.actorId,
          JSON.stringify({
            idempotency_key: input.idempotencyKey,
            pending_event_id: inserted.id,
            pending_external_message_id: pendingExternalMessageId,
            provider: input.provider,
            to_email: emailNorm,
            status: 'pending_provider_acceptance',
          }),
          occurredAt,
        ],
      );

      return {
        pendingEventId: inserted.id,
        pendingExternalMessageId,
        personId,
        companyId,
      };
    });
  }

  async cancelPendingOutboundMailboxSend(
    ctx: ActorContext,
    input: {
      mailboxId: string;
      pendingEventId: string;
      pendingExternalMessageId: string;
    },
  ): Promise<boolean> {
    const res = await withOrgWriteQuery(
      this.pool,
      ctx.orgId,
      `DELETE FROM public.crm_mailbox_sync_events
       WHERE org_id = $1
         AND id = $2::uuid
         AND mailbox_id = $3::uuid
         AND external_message_id = $4`,
      [ctx.orgId, input.pendingEventId, input.mailboxId, input.pendingExternalMessageId],
    );
    return (res.rowCount ?? 0) === 1;
  }

  async finalizeOutboundMailboxSend(
    ctx: ActorContext,
    input: {
      mailboxId: string;
      pendingEventId: string;
      pendingExternalMessageId: string;
      idempotencyKey: string;
      provider: string;
      deliveryStatus: string;
      message: RedactedSyncMessageInput;
    },
  ): Promise<{ eventId: string; activityId: string | null }> {
    const kernel = await initKernel();
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const mbRes = await client.query<{ email_address: string }>(
        `SELECT email_address FROM public.crm_mailboxes WHERE id = $1 FOR UPDATE`,
        [input.mailboxId],
      );
      const mailboxEmail = mbRes.rows[0]?.email_address ?? input.message.fromEmail;
      const occurredAt = input.message.occurredAt ?? new Date().toISOString();

      const providerThreadId = trimNullableText(input.message.threadId, 320);
      const rfcMessageId = trimNullableText(input.message.rfcMessageId, 512);
      const inReplyTo = trimNullableText(input.message.inReplyTo, 512);
      const subjectMetadata =
        input.message.visibilityLevel === 'metadata_only'
          ? null
          : trimNullableText(input.message.subjectMetadata, 500);

      // If sent-folder sync already ingested this provider message ID (or RFC Message-ID)
      // before finalization, delete the pending placeholder and reuse the synced event/activity cleanly.
      const alreadySynced = await client.query<{ id: string; activity_id: string | null }>(
        `SELECT id, activity_id
         FROM public.crm_mailbox_sync_events
         WHERE org_id = $1
           AND mailbox_id = $2
           AND (
             external_message_id = $3
             OR ($4::text IS NOT NULL AND direction = 'outbound' AND rfc_message_id = $4::text)
           )
           AND id <> $5::uuid
         LIMIT 1`,
        [ctx.orgId, input.mailboxId, input.message.externalMessageId, rfcMessageId, input.pendingEventId],
      );
      if (alreadySynced.rows[0]) {
        await client.query(
          `UPDATE public.crm_mailbox_sync_events
           SET provider_thread_id = COALESCE(provider_thread_id, $3),
               rfc_message_id = COALESCE(rfc_message_id, $4),
               in_reply_to = COALESCE(in_reply_to, $5),
               subject_metadata = COALESCE(subject_metadata, $6)
           WHERE org_id = $1 AND id = $2::uuid`,
          [ctx.orgId, alreadySynced.rows[0].id, providerThreadId, rfcMessageId, inReplyTo, subjectMetadata],
        );
        await client.query(
          `DELETE FROM public.crm_mailbox_sync_events
           WHERE org_id = $1 AND id = $2::uuid AND mailbox_id = $3::uuid AND external_message_id = $4`,
          [ctx.orgId, input.pendingEventId, input.mailboxId, input.pendingExternalMessageId],
        );
        await client.query(
          `INSERT INTO public.crm_audit_events
             (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json, occurred_at)
           VALUES ($1, 'mailbox', $2::uuid, 'mailbox.send.completed', $3, $4, $5, $6::jsonb, $7::timestamptz)`,
          [
            ctx.orgId,
            input.mailboxId,
            ctx.sourceKind,
            ctx.actorKind,
            ctx.actorId,
            JSON.stringify({
              idempotency_key: input.idempotencyKey,
              event_id: alreadySynced.rows[0].id,
              activity_id: alreadySynced.rows[0].activity_id,
              provider: input.provider,
              external_message_id: input.message.externalMessageId,
              delivery_status: input.deliveryStatus,
              reconciled_with_sync: true,
            }),
            occurredAt,
          ],
        );
        return {
          eventId: alreadySynced.rows[0].id,
          activityId: alreadySynced.rows[0].activity_id,
        };
      }

      const pendingRes = await client.query<{
        id: string;
        person_id: string | null;
        company_id: string | null;
      }>(
        `SELECT id, person_id, company_id
         FROM public.crm_mailbox_sync_events
         WHERE org_id = $1 AND id = $2::uuid AND mailbox_id = $3::uuid
         LIMIT 1`,
        [ctx.orgId, input.pendingEventId, input.mailboxId],
      );
      const pending = pendingRes.rows[0];
      const personId = pending?.person_id ?? null;
      const companyId = pending?.company_id ?? null;
      const targetSlug = personId ? 'person' : companyId ? 'company' : null;
      const targetId = personId ?? companyId ?? null;

      let activityId: string | null = null;
      if (targetSlug && targetId) {
        const visibility =
          input.message.visibilityLevel === 'subject_and_metadata'
            ? 'subject_only'
            : input.message.visibilityLevel;
        const actRes = await client.query<{ id: string }>(
          `INSERT INTO public.crm_activities
             (org_id, object_slug, record_id, kind, summary, body_text, visibility_level, actor_kind, actor_id, occurred_at)
           VALUES ($1, $2, $3::uuid, 'email', $4, $5, $6, 'sync', $7, $8::timestamptz)
           RETURNING id`,
          [
            ctx.orgId,
            targetSlug,
            targetId,
            input.message.summary,
            input.message.bodyText,
            visibility,
            mailboxEmail,
            occurredAt,
          ],
        );
        activityId = actRes.rows[0]?.id ?? null;
      }

      const updRes = await client.query<{ id: string }>(
        `UPDATE public.crm_mailbox_sync_events
         SET external_message_id = $4,
             activity_id = $5,
             occurred_at = $6::timestamptz,
             provider_thread_id = COALESCE($7, provider_thread_id),
             rfc_message_id = COALESCE($8, rfc_message_id),
             in_reply_to = COALESCE($9, in_reply_to),
             subject_metadata = COALESCE($10, subject_metadata)
         WHERE org_id = $1
           AND id = $2::uuid
           AND mailbox_id = $3::uuid
         RETURNING id`,
        [
          ctx.orgId,
          input.pendingEventId,
          input.mailboxId,
          input.message.externalMessageId,
          activityId,
          occurredAt,
          providerThreadId,
          rfcMessageId,
          inReplyTo,
          subjectMetadata,
        ],
      );
      const eventId = updRes.rows[0]?.id ?? input.pendingEventId;

      if (personId) {
        const actsRes = await client.query<{ kind: string; occurred_at: string }>(
          `SELECT kind, occurred_at
           FROM public.crm_activities
           WHERE object_slug = 'person'
             AND record_id = $1::uuid
             AND kind IN ('email', 'meeting', 'call')
           ORDER BY occurred_at DESC
           LIMIT 50`,
          [personId],
        );
        const nowMs = Date.now();
        const score = kernel.scoreRelationship(
          actsRes.rows.map((a) => ({
            kind: a.kind === 'meeting' ? 'meeting_1on1' : 'email_reply',
            days_ago: Math.max(0, Math.floor((nowMs - new Date(a.occurred_at).getTime()) / 86_400_000)),
          })),
        ).score;
        await client.query(
          `UPDATE public.crm_people
           SET relationship_score = $2::smallint, last_contacted_at = now(), updated_at = now()
           WHERE id = $1::uuid`,
          [personId, score],
        );
      }

      await client.query(
        `INSERT INTO public.crm_audit_events
           (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json, occurred_at)
         VALUES ($1, 'mailbox', $2::uuid, 'mailbox.send.completed', $3, $4, $5, $6::jsonb, $7::timestamptz)`,
        [
          ctx.orgId,
          input.mailboxId,
          ctx.sourceKind,
          ctx.actorKind,
          ctx.actorId,
          JSON.stringify({
            idempotency_key: input.idempotencyKey,
            event_id: eventId,
            activity_id: activityId,
            provider: input.provider,
            external_message_id: input.message.externalMessageId,
            delivery_status: input.deliveryStatus,
          }),
          occurredAt,
        ],
      );

      return { eventId, activityId };
    });
  }

  async recordUncertainOutboundMailboxSend(
    ctx: ActorContext,
    input: {
      mailboxId: string;
      pendingEventId: string;
      pendingExternalMessageId: string;
      idempotencyKey: string;
      provider: string;
      externalMessageId: string | null;
      deliveryStatus: string | null;
      toEmail: string;
      errorMessage: string;
    },
  ): Promise<void> {
    const uncertainExternalMessageId = `uncertain:${input.idempotencyKey}`;
    await withOrgTx(this.pool, ctx.orgId, async (client) => {
      await client.query(`SELECT id FROM public.crm_mailboxes WHERE id = $1 FOR UPDATE`, [input.mailboxId]);
      await client.query(
        `UPDATE public.crm_mailbox_sync_events
         SET external_message_id = $4
         WHERE org_id = $1
           AND id = $2::uuid
           AND mailbox_id = $3::uuid
           AND external_message_id = $5`,
        [
          ctx.orgId,
          input.pendingEventId,
          input.mailboxId,
          uncertainExternalMessageId,
          input.pendingExternalMessageId,
        ],
      );
      await client.query(
        `INSERT INTO public.crm_audit_events
           (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json, occurred_at)
         VALUES ($1, 'mailbox', $2::uuid, 'mailbox.send.delivery_uncertain', $3, $4, $5, $6::jsonb, now())`,
        [
          ctx.orgId,
          input.mailboxId,
          ctx.sourceKind,
          ctx.actorKind,
          ctx.actorId,
          JSON.stringify({
            idempotency_key: input.idempotencyKey,
            pending_event_id: input.pendingEventId,
            uncertain_external_message_id: uncertainExternalMessageId,
            provider: input.provider,
            external_message_id: input.externalMessageId,
            delivery_status: input.deliveryStatus,
            to_email: normalizeEmail(input.toEmail) ?? input.toEmail,
            error: input.errorMessage,
            reconciliation_required: true,
          }),
        ],
      );
    });
  }

  // =========================================================================
  // PUBLIC ASTRO PORTALS (SIGNED TOKENS, QUOTE ROOM, LEAD FORM, BOOKING)
  // =========================================================================

  async createPortalToken(
    ctx: ActorContext,
    input: {
      kind: 'quote_room' | 'lead_form' | 'booking_link';
      slug?: string;
      target_object_slug?: string;
      target_record_id?: string;
      tokenSha256: string;
      expiresAt: string;
      config?: Record<string, unknown>;
    },
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_portal_tokens
          (org_id, kind, slug, target_object_slug, target_record_id, token_sha256, config_json, expires_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::timestamptz, $9)
         RETURNING id, org_id, kind, slug, target_object_slug, target_record_id, config_json, expires_at, created_at`,
        [
          ctx.orgId,
          input.kind,
          input.slug ?? null,
          input.target_object_slug ?? null,
          input.target_record_id ?? null,
          input.tokenSha256,
          JSON.stringify(input.config ?? {}),
          input.expiresAt,
          ctx.actorId,
        ],
      );
      return res.rows[0]!;
    });
  }

  async findActiveQuoteRoomToken(
    ctx: ActorContext,
    quoteId: string,
    tokenSha256: string,
  ): Promise<Record<string, unknown> | null> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `SELECT id, org_id, kind, slug, target_object_slug, target_record_id, config_json, expires_at, created_at
       FROM public.crm_portal_tokens
       WHERE kind = 'quote_room'
         AND target_record_id = $1::uuid
         AND token_sha256 = $2
         AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > now())
       LIMIT 1`,
      [quoteId, tokenSha256],
    );
    return res.rows[0] ?? null;
  }

  async resolvePortalToken(
    orgId: string,
    tokenSha256: string,
    expectedKind: 'quote_room' | 'lead_form' | 'booking_link',
  ): Promise<Record<string, unknown>> {
    return withOrgTx(this.pool, orgId, async (client) => {
      const res = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_portal_tokens
         SET access_count = access_count + 1, last_accessed_at = now()
         WHERE token_sha256 = $1
           AND kind = $2
           AND revoked_at IS NULL
           AND (expires_at IS NULL OR expires_at > now())
         RETURNING *`,
        [tokenSha256, expectedKind],
      );
      const row = res.rows[0];
      if (!row) {
        throw new CrmDomainError(404, 'PORTAL_TOKEN_INVALID', 'Portal link is invalid, expired, or revoked');
      }
      return row;
    });
  }

  async listPortalTokens(
    ctx: ActorContext,
    kind?: 'quote_room' | 'lead_form' | 'booking_link',
  ): Promise<Array<Record<string, unknown>>> {
    if (kind === 'quote_room') {
      const rooms = await withOrgReadQuery<Record<string, unknown>>(
        this.pool,
        ctx.orgId,
        `WITH links AS (
           SELECT id, org_id, kind, slug, target_object_slug, target_record_id, config_json,
                  access_count, last_accessed_at, expires_at, revoked_at, created_by, created_at,
                  row_number() OVER (ORDER BY created_at DESC, id DESC) AS position
           FROM public.crm_portal_tokens
           WHERE kind = 'quote_room'
         )
         SELECT l.id, l.kind, l.slug, l.target_object_slug, l.target_record_id, l.config_json,
                l.access_count, l.last_accessed_at, l.expires_at, l.revoked_at, l.created_by, l.created_at,
                q.title AS quote_title, q.version_num, c.name AS company_name
         FROM links l
         LEFT JOIN public.crm_quotes q ON q.org_id = l.org_id AND q.id = l.target_record_id
         LEFT JOIN public.crm_deals d ON d.org_id = q.org_id AND d.id = q.deal_id
         LEFT JOIN public.crm_companies c ON c.org_id = d.org_id AND c.id = d.company_id
         WHERE l.position <= 100 OR (l.revoked_at IS NULL AND (l.expires_at IS NULL OR l.expires_at > now()))
         ORDER BY l.position`,
      );
      return rooms.rows;
    }
    const res = kind
      ? await withOrgReadQuery<Record<string, unknown>>(
          this.pool,
          ctx.orgId,
          `SELECT id, kind, slug, target_object_slug, target_record_id, config_json,
                  access_count, last_accessed_at, expires_at, revoked_at, created_by, created_at
           FROM public.crm_portal_tokens
           WHERE kind = $1
           ORDER BY created_at DESC
           LIMIT 100`,
          [kind],
        )
      : await withOrgReadQuery<Record<string, unknown>>(
          this.pool,
          ctx.orgId,
          `SELECT id, kind, slug, target_object_slug, target_record_id, config_json,
                  access_count, last_accessed_at, expires_at, revoked_at, created_by, created_at
           FROM public.crm_portal_tokens
           ORDER BY created_at DESC
           LIMIT 100`,
        );
    return res.rows;
  }

  async revokePortalToken(ctx: ActorContext, id: string): Promise<Record<string, unknown>> {
    const res = await withOrgWriteQuery<Record<string, unknown>>(
      this.pool,
      ctx.orgId,
      `UPDATE public.crm_portal_tokens
       SET revoked_at = now()
       WHERE id = $1 AND revoked_at IS NULL
       RETURNING id, kind, slug, revoked_at`,
      [id],
    );
    const row = res.rows[0];
    if (!row) {
      throw new CrmDomainError(404, 'PORTAL_TOKEN_NOT_FOUND', `Active portal token '${id}' not found`);
    }
    return row;
  }

  async getPublicLeadForm(orgId: string, tokenSha256: string): Promise<Record<string, unknown>> {
    const res = await withOrgReadQuery<Record<string, unknown>>(
      this.pool,
      orgId,
      `SELECT id, slug, config_json, expires_at
       FROM public.crm_portal_tokens
       WHERE token_sha256 = $1
         AND kind = 'lead_form'
         AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > now())
       LIMIT 1`,
      [tokenSha256],
    );
    const row = res.rows[0];
    if (!row) {
      throw new CrmDomainError(404, 'PORTAL_TOKEN_INVALID', 'Lead form link is invalid, expired, or revoked');
    }
    return row;
  }

  async getPublicQuoteRoom(orgId: string, tokenSha256: string): Promise<{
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
      this.pool,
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

  async acceptPublicQuote(
    orgId: string,
    tokenSha256: string,
    input: AcceptPublicQuoteInput,
    opts: AcceptPublicQuoteOptions = {},
  ): Promise<AcceptPublicQuoteResult> {
    const portal = await this.resolvePortalToken(orgId, tokenSha256, 'quote_room');
    const quoteId = String(portal.target_record_id ?? '');
    const outboxEffectKey = `quote_accept:${quoteId}`;

    const txResult = await withOrgTx(this.pool, orgId, async (client) => {
      // Lock the parent deal row FIRST (then all sibling quotes in deterministic ID order)
      // to serialize competing quote acceptances / declines on the same deal without deadlocks.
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
  async reconcileFullySignedQuote(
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
    return withOrgTx(this.pool, orgId, async (client) => {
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

  async createPublicBooking(
    orgId: string,
    tokenSha256: string,
    input: {
      guest_name: string;
      guest_email: string;
      company_name?: string;
      slot_start_at: string;
      duration_minutes?: number;
      timezone?: string;
      notes?: string;
    },
    opts: {
      externalBusy?: ReadonlyArray<{ start: string; end: string }>;
      restIdempotencyKey?: string | null;
      onBeforeCommitTx?: (
        client: PoolClient,
        committed: {
          booking: Record<string, unknown>;
          personId: string;
          companyId: string | null;
          outboxEffectKey: string;
        },
      ) => Promise<void>;
    } = {},
  ): Promise<{
    booking: Record<string, unknown>;
    personId: string;
    companyId: string | null;
    outboxEffectKey: string;
  }> {
    const portal = await this.resolvePortalToken(orgId, tokenSha256, 'booking_link');
    const cfg = (portal.config_json as Record<string, unknown> | undefined) ?? {};
    const configuredDuration =
      typeof cfg.duration_minutes === 'number' &&
      Number.isFinite(cfg.duration_minutes) &&
      cfg.duration_minutes >= 15 &&
      cfg.duration_minutes <= 120
        ? Math.round(cfg.duration_minutes)
        : null;
    const durationMin = input.duration_minutes ?? configuredDuration ?? 30;
    if (!Number.isInteger(durationMin) || durationMin < 15 || durationMin > 120) {
      throw new CrmDomainError(
        422,
        'INVALID_BOOKING_DURATION',
        'duration_minutes must be an integer between 15 and 120',
      );
    }
    if (configuredDuration !== null && durationMin !== configuredDuration) {
      throw new CrmDomainError(
        422,
        'INVALID_BOOKING_DURATION',
        `This booking link requires a ${configuredDuration}-minute duration`,
      );
    }

    const startMs = Date.parse(input.slot_start_at);
    if (!input.slot_start_at || !Number.isFinite(startMs)) {
      throw new CrmDomainError(422, 'INVALID_BOOKING_SLOT', 'slot_start_at must be a valid ISO-8601 timestamp');
    }
    if (startMs <= Date.now()) {
      throw new CrmDomainError(422, 'BOOKING_SLOT_IN_PAST', 'Cannot book a time slot in the past');
    }
    const startDate = new Date(startMs);
    const endDate = new Date(startMs + durationMin * 60_000);
    const externalBusyIntervals = parseExternalBusyIntervals(opts.externalBusy);
    const portalHost =
      typeof cfg.host_owner_id === 'string' && cfg.host_owner_id.trim()
        ? cfg.host_owner_id.trim()
        : portal.created_by
          ? String(portal.created_by)
          : null;

    try {
      return await withOrgTx(this.pool, orgId, async (client) => {
        const calRes = await client.query<{
          owner_id: string;
          timezone: string;
          working_hours_json: Partial<WorkingHoursRule> | null;
        }>(
          `SELECT owner_id, timezone, working_hours_json
           FROM public.crm_calendar_connections
           WHERE status = 'active'
             AND ($1::text IS NULL OR owner_id = $1::text)
           ORDER BY updated_at DESC, id DESC
           LIMIT 1`,
          [portalHost],
        );
        const cal = calRes.rows[0] ?? null;
        const effectiveHost = cal?.owner_id ?? portalHost ?? 'sales_team';
        const hostTimezone = cal?.timezone ?? 'America/New_York';
        const effectiveWorkingHours = normalizeWorkingHours(cal?.working_hours_json);

        if (!isSlotWithinWorkingHours(startDate, endDate, effectiveWorkingHours, hostTimezone)) {
          throw new CrmDomainError(
            409,
            'BOOKING_SLOT_UNAVAILABLE',
            'Selected time slot is outside host availability',
          );
        }

        if (
          externalBusyIntervals.length > 0 &&
          hasBusyIntervalConflict(
            startDate.getTime(),
            endDate.getTime(),
            externalBusyIntervals,
            effectiveWorkingHours.bufferMinutes,
          )
        ) {
          throw new CrmDomainError(
            409,
            'BOOKING_SLOT_UNAVAILABLE',
            'Selected time slot conflicts with an external calendar commitment',
          );
        }

        // Serialize booking inserts per (org, host) before touching the GiST exclusion index
        // so concurrent overlapping requests deterministically hit 23P01 instead of GiST 40P01 deadlocks.
        await client.query(
          `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
          [`crm_booking:${orgId}:${effectiveHost}`],
        );

        // Reserve the slot first so crm_bookings_no_overlapping_confirmed_slots rejects concurrent collisions atomically.
        const bRes = await client.query<Record<string, unknown>>(
          `INSERT INTO public.crm_bookings
            (org_id, portal_token_id, host_owner_id, guest_email_norm, guest_name, company_name, slot_start_at, slot_end_at, timezone, notes, rest_idempotency_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8::timestamptz, $9, $10, $11)
           RETURNING *`,
          [
            orgId,
            portal.id,
            effectiveHost,
            input.guest_email.trim().toLowerCase(),
            input.guest_name,
            input.company_name ?? null,
            startDate.toISOString(),
            endDate.toISOString(),
            input.timezone ?? 'UTC',
            input.notes ?? null,
            opts.restIdempotencyKey ?? null,
          ],
        );
        const reserved = bRes.rows[0]!;

        const ctx: ActorContext = {
          orgId,
          actorId: effectiveHost,
          actorKind: 'flow',
          sourceKind: 'ui',
          role: 'admin',
        };
        const nameParts = input.guest_name.trim().split(/\s+/);
        const routed = await this.core.routeInboundLeadTx(client, ctx, {
          email: input.guest_email,
          first_name: nameParts[0] ?? input.guest_name,
          last_name: nameParts.slice(1).join(' ') || undefined,
          company_name: input.company_name,
          source: `booking:${String(portal.slug ?? 'public')}`,
          create_deal: false,
          round_robin_pool: [effectiveHost],
        });

        const linkedRes = await client.query<Record<string, unknown>>(
          `UPDATE public.crm_bookings
           SET person_id = $2, company_id = $3
           WHERE id = $1
           RETURNING *`,
          [reserved.id, routed.person.id, routed.company.id],
        );
        const linked = linkedRes.rows[0]!;
        const bookingId = String(linked.id);
        const outboxEffectKey = `booking_create:${bookingId}`;

        await client.query(
          `INSERT INTO public.crm_activities
            (org_id, object_slug, record_id, kind, summary, body_text, actor_kind, actor_id, occurred_at)
           VALUES ($1, 'person', $2, 'meeting', $3, $4, 'person', $5, $6::timestamptz)`,
          [
            orgId,
            routed.person.id,
            `Booked ${durationMin}m meeting with ${effectiveHost} (${input.timezone ?? 'UTC'})`,
            input.notes ?? null,
            input.guest_email.trim().toLowerCase(),
            startDate.toISOString(),
          ],
        );

        await enqueueBuyerEffectTx(client, {
          orgId,
          effectKey: outboxEffectKey,
          kind: 'booking_created',
          payload: {
            booking_id: bookingId,
            host_owner_id: effectiveHost,
            person_id: String(routed.person.id),
            company_id: String(routed.company.id),
            guest_name: input.guest_name,
            guest_email: input.guest_email.trim().toLowerCase(),
            company_name: input.company_name ?? null,
            slot_start_at: startDate.toISOString(),
            slot_end_at: endDate.toISOString(),
            duration_minutes: durationMin,
            timezone: input.timezone ?? 'UTC',
            notes: input.notes ?? null,
          },
        });

        const result = {
          booking: linked,
          personId: String(routed.person.id),
          companyId: String(routed.company.id),
          outboxEffectKey,
        };
        if (opts.onBeforeCommitTx) {
          await opts.onBeforeCommitTx(client, result);
        }
        return result;
      });
    } catch (err) {
      if (isPgExclusionViolation(err)) {
        throw new CrmDomainError(
          409,
          'BOOKING_SLOT_UNAVAILABLE',
          'Selected time slot is no longer available',
        );
      }
      throw err;
    }
  }

  /** Automatically pauses active outbound cadences for a person when they book a meeting. */
  async pauseActiveCadencesForPerson(
    orgId: string,
    personId: string,
    reason = 'meeting_booked',
  ): Promise<Array<{ id: string; cadence_slug: string }>> {
    const res = await withOrgWriteQuery<{ id: string; cadence_slug: string }>(
      this.pool,
      orgId,
      `UPDATE public.crm_cadence_runs
       SET status = 'paused',
           stopped_reason = $2,
           updated_at = now()
       WHERE person_id = $1::uuid
         AND status = 'active'
       RETURNING id, cadence_slug`,
      [personId, reason],
    );
    return res.rows;
  }

  /** Resolves an identified website/product visitor to an existing person, company, and latest open deal. */
  async findTrackerTarget(
    orgId: string,
    input: { email?: string; domain?: string },
  ): Promise<{
    person: Record<string, unknown> | null;
    company: Record<string, unknown> | null;
    openDeal: Record<string, unknown> | null;
  }> {
    const emailNorm = normalizeEmail(input.email);
    const emailDomain = emailNorm ? emailNorm.split('@')[1] ?? null : null;
    const FREE_DOMAINS = new Set(['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'icloud.com', 'proton.me']);
    const domainNorm =
      normalizeDomain(input.domain) ?? (emailDomain && !FREE_DOMAINS.has(emailDomain) ? normalizeDomain(emailDomain) : null);

    if (!emailNorm && !domainNorm) {
      return { person: null, company: null, openDeal: null };
    }

    const res = await withOrgReadQuery<{
      person: Record<string, unknown> | null;
      company: Record<string, unknown> | null;
      open_deal: Record<string, unknown> | null;
    }>(
      this.pool,
      orgId,
      `WITH matched_person AS (
         SELECT * FROM public.crm_people
         WHERE $1::text IS NOT NULL AND primary_email_norm = $1 AND archived_at IS NULL
         LIMIT 1
       ),
       matched_company AS (
         SELECT c.* FROM public.crm_companies c
         WHERE c.archived_at IS NULL AND (
           c.id = (SELECT company_id FROM matched_person LIMIT 1)
           OR ($2::text IS NOT NULL AND c.domain_norm = $2)
         )
         ORDER BY (c.id = (SELECT company_id FROM matched_person LIMIT 1)) DESC NULLS LAST
         LIMIT 1
       ),
       matched_deal AS (
         SELECT d.* FROM public.crm_deals d
         WHERE d.archived_at IS NULL AND d.status = 'open' AND (
           d.primary_person_id = (SELECT id FROM matched_person LIMIT 1)
           OR d.company_id = (SELECT id FROM matched_company LIMIT 1)
         )
         ORDER BY d.updated_at DESC
         LIMIT 1
       )
       SELECT
         (SELECT row_to_json(matched_person.*) FROM matched_person) AS person,
         (SELECT row_to_json(matched_company.*) FROM matched_company) AS company,
         (SELECT row_to_json(matched_deal.*) FROM matched_deal) AS open_deal`,
      [emailNorm, domainNorm],
    );

    const row = res.rows[0];
    return {
      person: row?.person ?? null,
      company: row?.company ?? null,
      openDeal: row?.open_deal ?? null,
    };
  }

  /**
   * 1-RTT Website Capture, Intent Signal & Booking Funnel summary under FORCE RLS.
   * Powers the `/reports` Live Intent & Funnel Attribution dashboard.
   */
  async getWebsiteFunnelAnalytics(ctx: ActorContext): Promise<{
    active_forms: number;
    active_trackers: number;
    active_booking_links: number;
    form_and_portal_views: number;
    bookings_confirmed: number;
    hot_intent_signals: number;
    qualified_web_leads: number;
    grade_a_leads: number;
    recent_signals: Array<{
      id: string;
      object_slug: string;
      record_id: string;
      summary: string;
      source: 'web_tracker' | 'web_form';
      grade: string | null;
      gtm_tier: 'tier_1' | 'tier_2' | 'tier_3' | null;
      score: number | null;
      signals: string[];
      viewed_paths: string[];
      skipped_paths: string[];
      stuck_signal: string | null;
      self_reported_source: string | null;
      utm_source: string | null;
      created_at: string;
    }>;
    self_reported_sources: Array<{
      bucket: string;
      count: number;
      tier_1_count: number;
    }>;
    top_forms: Array<{
      id: string;
      slug: string;
      title: string;
      mode: 'lead_form' | 'site_tracker' | 'booking_link';
      access_count: number;
      last_accessed_at: string | null;
    }>;
  }> {
    const res = await withOrgReadQuery<{
      payload: {
        active_forms: number;
        active_trackers: number;
        active_booking_links: number;
        form_and_portal_views: number;
        bookings_confirmed: number;
        hot_intent_signals: number;
        qualified_web_leads: number;
        grade_a_leads: number;
        recent_signals: Array<{
          id: string;
          object_slug: string;
          record_id: string;
          summary: string;
          source: 'web_tracker' | 'web_form';
          grade: string | null;
          gtm_tier: 'tier_1' | 'tier_2' | 'tier_3' | null;
          score: number | null;
          signals: string[];
          viewed_paths: string[];
          skipped_paths: string[];
          stuck_signal: string | null;
          self_reported_source: string | null;
          utm_source: string | null;
          created_at: string;
        }>;
        self_reported_sources: Array<{
          bucket: string;
          count: number;
          tier_1_count: number;
        }>;
        top_forms: Array<{
          id: string;
          slug: string;
          title: string;
          mode: 'lead_form' | 'site_tracker' | 'booking_link';
          access_count: number;
          last_accessed_at: string | null;
        }>;
      };
    }>(
      this.pool,
      ctx.orgId,
      `SELECT jsonb_build_object(
         'active_forms', (
           SELECT COUNT(*)::int FROM public.crm_portal_tokens
           WHERE kind = 'lead_form' AND revoked_at IS NULL
             AND COALESCE(config_json->>'mode', 'lead_form') <> 'site_tracker'
         ),
         'active_trackers', (
           SELECT COUNT(*)::int FROM public.crm_portal_tokens
           WHERE kind = 'lead_form' AND revoked_at IS NULL
             AND config_json->>'mode' = 'site_tracker'
         ),
         'active_booking_links', (
           SELECT COUNT(*)::int FROM public.crm_portal_tokens
           WHERE kind = 'booking_link' AND revoked_at IS NULL
         ),
         'form_and_portal_views', COALESCE((
           SELECT SUM(access_count)::int FROM public.crm_portal_tokens
           WHERE kind IN ('lead_form', 'booking_link')
         ), 0),
         'bookings_confirmed', (
           SELECT COUNT(*)::int FROM public.crm_bookings
           WHERE status = 'confirmed'
         ),
         'hot_intent_signals', (
           SELECT COUNT(*)::int FROM public.crm_account_memories
           WHERE category = 'enrichment' AND details_json->>'source' = 'web_tracker'
         ),
         'qualified_web_leads', (
           SELECT COUNT(*)::int FROM public.crm_account_memories
           WHERE category = 'enrichment' AND details_json ? 'form_slug'
         ),
         'grade_a_leads', (
           SELECT COUNT(*)::int FROM public.crm_account_memories
           WHERE category = 'enrichment' AND details_json ? 'form_slug' AND details_json->>'grade' = 'A'
         ),
         'recent_signals', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'id', m.id,
             'object_slug', m.object_slug,
             'record_id', m.record_id,
             'summary', m.summary,
             'source', CASE WHEN m.details_json->>'source' = 'web_tracker' THEN 'web_tracker' ELSE 'web_form' END,
             'grade', m.details_json->>'grade',
             'gtm_tier', CASE
               WHEN m.details_json->>'gtm_tier' IN ('tier_1', 'tier_2', 'tier_3') THEN m.details_json->>'gtm_tier'
               WHEN m.details_json->>'grade' = 'A' THEN 'tier_1'
               WHEN m.details_json->>'grade' = 'B' THEN 'tier_2'
               ELSE NULL
             END,
             'score', CASE WHEN (m.details_json->>'score') ~ '^[0-9]+$' THEN (m.details_json->>'score')::int ELSE NULL END,
             'signals', COALESCE(m.details_json->'signals', '[]'::jsonb),
             'viewed_paths', COALESCE(m.details_json->'paths', '[]'::jsonb),
             'skipped_paths', COALESCE(m.details_json->'skipped_paths', '[]'::jsonb),
             'stuck_signal', m.details_json->>'stuck_signal',
             'self_reported_source', m.details_json->>'self_reported_source',
             'utm_source', m.details_json->>'utm_source',
             'created_at', m.created_at
           ) ORDER BY m.created_at DESC)
           FROM (
             SELECT id, object_slug, record_id, summary, details_json, created_at
             FROM public.crm_account_memories
             WHERE category = 'enrichment'
               AND (details_json->>'source' = 'web_tracker' OR details_json ? 'form_slug')
             ORDER BY created_at DESC
             LIMIT 10
           ) m
         ), '[]'::jsonb),
         'self_reported_sources', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'bucket', s.bucket,
             'count', s.cnt,
             'tier_1_count', s.t1_cnt
           ) ORDER BY s.cnt DESC, s.bucket ASC)
           FROM (
             SELECT
               COALESCE(NULLIF(details_json->>'self_reported_bucket', ''), NULLIF(details_json->>'self_reported_source', '')) AS bucket,
               COUNT(*)::int AS cnt,
               COUNT(*) FILTER (WHERE details_json->>'gtm_tier' = 'tier_1' OR details_json->>'grade' = 'A')::int AS t1_cnt
             FROM public.crm_account_memories
             WHERE category = 'enrichment'
               AND COALESCE(NULLIF(details_json->>'self_reported_bucket', ''), NULLIF(details_json->>'self_reported_source', '')) IS NOT NULL
             GROUP BY 1
             ORDER BY 2 DESC, 1 ASC
             LIMIT 8
           ) s
         ), '[]'::jsonb),
         'top_forms', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'id', p.id,
             'slug', COALESCE(p.slug, p.kind),
             'title', COALESCE(NULLIF(p.config_json->>'title', ''), NULLIF(p.config_json->>'site_name', ''), p.slug, p.kind),
             'mode', CASE
               WHEN p.kind = 'booking_link' THEN 'booking_link'
               WHEN p.config_json->>'mode' = 'site_tracker' THEN 'site_tracker'
               ELSE 'lead_form'
             END,
             'access_count', p.access_count,
             'last_accessed_at', p.last_accessed_at
           ) ORDER BY p.access_count DESC, p.created_at DESC)
           FROM (
             SELECT id, kind, slug, config_json, access_count, last_accessed_at, created_at
             FROM public.crm_portal_tokens
             WHERE kind IN ('lead_form', 'booking_link') AND revoked_at IS NULL
             ORDER BY access_count DESC, created_at DESC
             LIMIT 8
           ) p
         ), '[]'::jsonb)
       ) AS payload`,
    );
    return res.rows[0]!.payload;
  }

  /** Reads workspace white-label portal branding from crm_workspace_policies (`policy_key = 'portal_branding'`). */
  async getPortalBranding(orgId: string): Promise<{
    brand_name: string;
    logo_url: string;
    accent_color: string;
    support_email: string;
    footer_text: string;
  }> {
    const defaults = {
      brand_name: 'Archway CRM',
      logo_url: '',
      accent_color: '#0f766e',
      support_email: '',
      footer_text: '',
    };
    const res = await withOrgReadQuery<{ policy_json: Record<string, unknown> }>(
      this.pool,
      orgId,
      `SELECT policy_json
       FROM public.crm_workspace_policies
       WHERE policy_key = 'portal_branding'
       LIMIT 1`,
    ).catch(() => ({ rows: [] as Array<{ policy_json: Record<string, unknown> }> }));
    const raw = res.rows[0]?.policy_json;
    if (!raw || typeof raw !== 'object') return defaults;
    return {
      brand_name: typeof raw.brand_name === 'string' && raw.brand_name.trim() ? raw.brand_name.trim() : defaults.brand_name,
      logo_url: typeof raw.logo_url === 'string' && /^https:\/\//i.test(raw.logo_url.trim()) ? raw.logo_url.trim() : '',
      accent_color:
        typeof raw.accent_color === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.accent_color.trim())
          ? raw.accent_color.trim()
          : defaults.accent_color,
      support_email: typeof raw.support_email === 'string' ? raw.support_email.trim() : '',
      footer_text: typeof raw.footer_text === 'string' ? raw.footer_text.trim() : '',
    };
  }

  async upsertPortalBranding(
    ctx: ActorContext,
    branding: {
      brand_name: string;
      logo_url?: string;
      accent_color: string;
      support_email?: string;
      footer_text?: string;
    },
  ): Promise<{
    brand_name: string;
    logo_url: string;
    accent_color: string;
    support_email: string;
    footer_text: string;
  }> {
    const clean = {
      brand_name: branding.brand_name.trim() || 'Archway CRM',
      logo_url: branding.logo_url?.trim() ?? '',
      accent_color: branding.accent_color.trim() || '#0f766e',
      support_email: branding.support_email?.trim() ?? '',
      footer_text: branding.footer_text?.trim() ?? '',
    };
    await withOrgWriteQuery(
      this.pool,
      ctx.orgId,
      `INSERT INTO public.crm_workspace_policies (org_id, policy_key, policy_json, updated_by)
       VALUES ($1, 'portal_branding', $2::jsonb, $3)
       ON CONFLICT (org_id, policy_key) DO UPDATE SET
         policy_json = EXCLUDED.policy_json,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()`,
      [ctx.orgId, JSON.stringify(clean), ctx.actorId],
    );
    return clean;
  }

  /** Reads workspace 2026-2027 GTM ICP scoring & Speed-to-Lead policy from crm_workspace_policies. */
  async getGtmScoringPolicy(orgId: string): Promise<{
    tier1_min_score: number;
    tier2_min_score: number;
    work_email_bonus: number;
    senior_title_bonus: number;
    enterprise_budget_cents: number;
    enterprise_budget_bonus: number;
    target_industries: string[];
    target_industry_bonus: number;
    key_buyer_paths: string[];
    speed_to_lead_webhooks: boolean;
  }> {
    const defaults = {
      tier1_min_score: 78,
      tier2_min_score: 58,
      work_email_bonus: 14,
      senior_title_bonus: 16,
      enterprise_budget_cents: 5_000_000,
      enterprise_budget_bonus: 18,
      target_industries: ['saas', 'software', 'ecommerce', 'agency', 'fintech'],
      target_industry_bonus: 10,
      key_buyer_paths: ['/pricing', '/security', '/demo', '/docs', '/case-studies'],
      speed_to_lead_webhooks: true,
    };
    const res = await withOrgReadQuery<{ policy_json: Record<string, unknown> }>(
      this.pool,
      orgId,
      `SELECT policy_json
       FROM public.crm_workspace_policies
       WHERE policy_key = 'gtm_scoring_rules'
       LIMIT 1`,
    ).catch(() => ({ rows: [] as Array<{ policy_json: Record<string, unknown> }> }));
    const raw = res.rows[0]?.policy_json;
    if (!raw || typeof raw !== 'object') return defaults;
    const cleanNum = (v: unknown, min: number, max: number, fallback: number): number =>
      typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.round(v))) : fallback;
    const cleanStrList = (v: unknown, maxLen: number, fallback: string[]): string[] =>
      Array.isArray(v)
        ? v
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => x.trim())
            .slice(0, maxLen)
        : fallback;
    const tier1 = cleanNum(raw.tier1_min_score, 50, 99, defaults.tier1_min_score);
    const tier2 = Math.min(tier1 - 5, cleanNum(raw.tier2_min_score, 20, 95, defaults.tier2_min_score));
    return {
      tier1_min_score: tier1,
      tier2_min_score: tier2,
      work_email_bonus: cleanNum(raw.work_email_bonus, 0, 40, defaults.work_email_bonus),
      senior_title_bonus: cleanNum(raw.senior_title_bonus, 0, 40, defaults.senior_title_bonus),
      enterprise_budget_cents: cleanNum(raw.enterprise_budget_cents, 0, 100_000_000_00, defaults.enterprise_budget_cents),
      enterprise_budget_bonus: cleanNum(raw.enterprise_budget_bonus, 0, 40, defaults.enterprise_budget_bonus),
      target_industries: cleanStrList(raw.target_industries, 20, defaults.target_industries),
      target_industry_bonus: cleanNum(raw.target_industry_bonus, 0, 30, defaults.target_industry_bonus),
      key_buyer_paths: cleanStrList(raw.key_buyer_paths, 12, defaults.key_buyer_paths),
      speed_to_lead_webhooks: raw.speed_to_lead_webhooks !== false,
    };
  }

  async upsertGtmScoringPolicy(
    ctx: ActorContext,
    policy: {
      tier1_min_score: number;
      tier2_min_score: number;
      work_email_bonus: number;
      senior_title_bonus: number;
      enterprise_budget_cents: number;
      enterprise_budget_bonus: number;
      target_industries: string[];
      target_industry_bonus: number;
      key_buyer_paths: string[];
      speed_to_lead_webhooks: boolean;
    },
  ): Promise<{
    tier1_min_score: number;
    tier2_min_score: number;
    work_email_bonus: number;
    senior_title_bonus: number;
    enterprise_budget_cents: number;
    enterprise_budget_bonus: number;
    target_industries: string[];
    target_industry_bonus: number;
    key_buyer_paths: string[];
    speed_to_lead_webhooks: boolean;
  }> {
    const tier1 = Math.max(50, Math.min(99, Math.round(policy.tier1_min_score)));
    const tier2 = Math.max(20, Math.min(tier1 - 5, Math.round(policy.tier2_min_score)));
    const clean = {
      tier1_min_score: tier1,
      tier2_min_score: tier2,
      work_email_bonus: Math.max(0, Math.min(40, Math.round(policy.work_email_bonus))),
      senior_title_bonus: Math.max(0, Math.min(40, Math.round(policy.senior_title_bonus))),
      enterprise_budget_cents: Math.max(0, Math.round(policy.enterprise_budget_cents)),
      enterprise_budget_bonus: Math.max(0, Math.min(40, Math.round(policy.enterprise_budget_bonus))),
      target_industries: policy.target_industries.map((s) => s.trim().toLowerCase()).filter(Boolean).slice(0, 20),
      target_industry_bonus: Math.max(0, Math.min(30, Math.round(policy.target_industry_bonus))),
      key_buyer_paths: policy.key_buyer_paths
        .map((p) => {
          const t = p.trim();
          return t.startsWith('/') ? t : `/${t}`;
        })
        .filter((p) => p.length > 1)
        .slice(0, 12),
      speed_to_lead_webhooks: policy.speed_to_lead_webhooks !== false,
    };
    await withOrgWriteQuery(
      this.pool,
      ctx.orgId,
      `INSERT INTO public.crm_workspace_policies (org_id, policy_key, policy_json, updated_by)
       VALUES ($1, 'gtm_scoring_rules', $2::jsonb, $3)
       ON CONFLICT (org_id, policy_key) DO UPDATE SET
         policy_json = EXCLUDED.policy_json,
         updated_by = EXCLUDED.updated_by,
         updated_at = now()`,
      [ctx.orgId, JSON.stringify(clean), ctx.actorId],
    );
    return clean;
  }

  /** Reads companies, deals, and recurring line-item values in 1-RTT under FORCE RLS for SaaS Renewal & Expansion Radar. */
  async getRenewalRadarSourceData(ctx: ActorContext): Promise<{
    source_incomplete: boolean;
    companies: Array<{
      id: string;
      name: string;
      domain_norm: string | null;
      currency: string | null;
      arr_cents: number;
      owner_id: string | null;
      lifecycle_stage: string;
      custom_fields: Record<string, unknown>;
      updated_at: string;
    }>;
    deals: Array<{
      id: string;
      title: string;
      stage_slug: string;
      status: 'open' | 'won' | 'lost';
      currency: string | null;
      amount_cents: number;
      recurring_arr_cents: number | null;
      one_time_cents: number | null;
      line_item_count: number;
      close_date: string | null;
      won_at: string | null;
      company_id: string | null;
      primary_person_id: string | null;
      owner_id: string | null;
      subscription_contract_id: string | null;
      custom_fields: Record<string, unknown>;
      updated_at: string;
    }>;
  }> {
    const companyLimit = 200;
    const dealLimit = 300;
    const res = await withOrgReadQuery<{
      payload: {
        companies: Array<{
          id: string;
          name: string;
          domain_norm: string | null;
          currency: string | null;
          arr_cents: number;
          owner_id: string | null;
          lifecycle_stage: string;
          custom_fields: Record<string, unknown>;
          updated_at: string;
        }>;
        deals: Array<{
          id: string;
          title: string;
          stage_slug: string;
          status: 'open' | 'won' | 'lost';
          currency: string | null;
          amount_cents: number;
          recurring_arr_cents: number | null;
          one_time_cents: number | null;
          line_item_count: number;
          close_date: string | null;
          won_at: string | null;
          company_id: string | null;
          primary_person_id: string | null;
          owner_id: string | null;
          subscription_contract_id: string | null;
          custom_fields: Record<string, unknown>;
          updated_at: string;
        }>;
      };
    }>(
      this.pool,
      ctx.orgId,
      `SELECT jsonb_build_object(
         'companies', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'id', c.id,
             'name', c.name,
             'domain_norm', c.domain_norm,
             'currency', c.currency,
             'arr_cents', COALESCE(c.arr_cents, 0)::bigint,
             'owner_id', c.owner_id,
             'lifecycle_stage', c.lifecycle_stage,
             'custom_fields', COALESCE(c.custom_fields, '{}'::jsonb),
             'updated_at', c.updated_at
           ) ORDER BY COALESCE(c.arr_cents, 0) DESC, c.updated_at DESC, c.id)
           FROM (
             SELECT id, name, domain_norm, currency, arr_cents, owner_id, lifecycle_stage, custom_fields, updated_at
             FROM public.crm_companies
             WHERE archived_at IS NULL
             ORDER BY COALESCE(arr_cents, 0) DESC, updated_at DESC, id
             LIMIT $1
           ) c
         ), '[]'::jsonb),
         'deals', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'id', d.id,
             'title', d.title,
             'stage_slug', d.stage_slug,
             'status', d.status,
             'currency', d.currency,
             'amount_cents', COALESCE(d.amount_cents, 0)::bigint,
             'recurring_arr_cents', CASE WHEN li.deal_id IS NOT NULL THEN COALESCE(li.recurring_arr_cents, 0)::bigint ELSE NULL END,
             'one_time_cents', CASE WHEN li.deal_id IS NOT NULL THEN COALESCE(li.one_time_cents, 0)::bigint ELSE NULL END,
             'line_item_count', COALESCE(li.line_item_count, 0),
             'close_date', d.close_date,
             'won_at', CASE WHEN d.won_at IS NOT NULL THEN to_char(d.won_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') ELSE NULL END,
             'company_id', d.company_id,
             'primary_person_id', d.primary_person_id,
             'owner_id', d.owner_id,
             'subscription_contract_id', d.subscription_contract_id,
             'custom_fields', COALESCE(d.custom_fields, '{}'::jsonb),
             'updated_at', d.updated_at
           ) ORDER BY d.updated_at DESC, d.id)
           FROM (
             SELECT id, title, stage_slug, status, currency, amount_cents, close_date, won_at, company_id, primary_person_id, owner_id, subscription_contract_id, custom_fields, updated_at
             FROM public.crm_deals
             WHERE archived_at IS NULL
             ORDER BY updated_at DESC, id
             LIMIT $2
           ) d
           LEFT JOIN (
             SELECT
               deal_id,
               COUNT(*)::integer AS line_item_count,
               SUM(
                 ROUND(
                   quantity * unit_price_cents * ((10000 - discount_bps) / 10000.0) *
                   CASE billing_interval WHEN 'monthly' THEN 12 WHEN 'annual' THEN 1 ELSE 0 END
                 )
               )::bigint AS recurring_arr_cents,
               SUM(
                 ROUND(
                   quantity * unit_price_cents * ((10000 - discount_bps) / 10000.0) *
                   CASE billing_interval WHEN 'one_time' THEN 1 ELSE 0 END
                 )
               )::bigint AS one_time_cents
             FROM public.crm_deal_line_items
             GROUP BY deal_id
           ) li ON li.deal_id = d.id
         ), '[]'::jsonb)
       ) AS payload`,
      [companyLimit + 1, dealLimit + 1],
    );
    const { companies, deals } = res.rows[0]!.payload;
    return {
      source_incomplete: companies.length > companyLimit || deals.length > dealLimit,
      companies: companies.slice(0, companyLimit),
      deals: deals.slice(0, dealLimit),
    };
  }

  /** Read one consistent population. Project only attribution and revival fields, excluding full capture histories. */
  async getGtmOriginBucketSourceData(ctx: ActorContext): Promise<OriginBucketSourceData> {
    const res = await withOrgReadQuery<{ payload: OriginBucketSourceData }>(
      this.pool,
      ctx.orgId,
      `SELECT jsonb_build_object(
         'fx', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'from_currency', from_currency, 'to_currency', to_currency, 'rate_micros', rate_micros
           )) FROM public.crm_fx_rates
           WHERE from_currency = 'USD' OR to_currency = 'USD'
         ), '[]'::jsonb),
         'people', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'id', p.id, 'company_id', p.company_id, 'created_at', p.created_at,
             'custom_fields', jsonb_build_object(
               'origin_bucket', p.custom_fields->'origin_bucket', 'source_kind', p.custom_fields->'source_kind',
               'web_form_slug', p.custom_fields->'web_form_slug', 'estimator_slug', p.custom_fields->'estimator_slug',
               'tracker_slug', p.custom_fields->'tracker_slug', 'gtm_motion_lane', p.custom_fields->'gtm_motion_lane',
               'gtm_tier', p.custom_fields->'gtm_tier', 'gtm_promoted', p.custom_fields->'gtm_promoted',
               'first_seen_at', p.custom_fields->'first_seen_at'
             )
           )) FROM public.crm_people p WHERE p.archived_at IS NULL
         ), '[]'::jsonb),
         'companies', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'id', c.id, 'name', c.name,
             'custom_fields', jsonb_build_object(
               'origin_bucket', c.custom_fields->'origin_bucket', 'source_kind', c.custom_fields->'source_kind',
               'web_form_slug', c.custom_fields->'web_form_slug', 'estimator_slug', c.custom_fields->'estimator_slug',
               'tracker_slug', c.custom_fields->'tracker_slug', 'gtm_motion_lane', c.custom_fields->'gtm_motion_lane',
               'gtm_tier', c.custom_fields->'gtm_tier', 'first_seen_at', c.custom_fields->'first_seen_at'
             )
           )) FROM public.crm_companies c WHERE c.archived_at IS NULL
         ), '[]'::jsonb),
         'deals', COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
             'id', d.id, 'title', d.title, 'status', d.status, 'forecast_category', d.forecast_category,
             'amount_cents', d.amount_cents, 'currency', d.currency, 'company_id', d.company_id,
             'primary_person_id', d.primary_person_id, 'created_at', d.created_at, 'updated_at', d.updated_at,
             'custom_fields', jsonb_build_object(
               'origin_bucket', d.custom_fields->'origin_bucket', 'source_kind', d.custom_fields->'source_kind',
               'web_form_slug', d.custom_fields->'web_form_slug', 'estimator_slug', d.custom_fields->'estimator_slug',
               'tracker_slug', d.custom_fields->'tracker_slug', 'time_in_motion_days', d.custom_fields->'time_in_motion_days',
               'outcome_recorded_at', d.custom_fields->'outcome_recorded_at', 'reason_for_loss', d.custom_fields->'reason_for_loss',
               'competitor', d.custom_fields->'competitor'
             )
           )) FROM public.crm_deals d WHERE d.archived_at IS NULL
         ), '[]'::jsonb)
       ) AS payload`,
    );
    return res.rows[0]!.payload;
  }

  /** Reads open deals and their linked person committee roles in 1-RTT under FORCE RLS for multi-threading risk alerts. */
  async getDealThreadingSourceData(ctx: ActorContext): Promise<
    Array<{
      id: string;
      title: string;
      stage_slug: string;
      amount_cents: number;
      currency: string;
      close_date: string | null;
      company_id: string | null;
      company_name: string | null;
      owner_id: string | null;
      primary_person_id: string | null;
      linked_people: Array<{ person_id: string; role: string | null }>;
    }>
  > {
    const res = await withOrgReadQuery<{
      rows: Array<{
        id: string;
        title: string;
        stage_slug: string;
        amount_cents: number;
        currency: string;
        close_date: string | null;
        company_id: string | null;
        company_name: string | null;
        owner_id: string | null;
        primary_person_id: string | null;
        linked_people: Array<{ person_id: string; role: string | null }>;
      }>;
    }>(
      this.pool,
      ctx.orgId,
      `SELECT COALESCE(jsonb_agg(jsonb_build_object(
         'id', d.id,
         'title', d.title,
         'stage_slug', d.stage_slug,
         'amount_cents', COALESCE(d.amount_cents, 0)::bigint,
         'currency', COALESCE(d.currency, 'USD'),
         'close_date', d.close_date,
         'company_id', d.company_id,
         'company_name', c.name,
         'owner_id', d.owner_id,
         'primary_person_id', d.primary_person_id,
         'linked_people', COALESCE(lp.people, '[]'::jsonb)
       ) ORDER BY COALESCE(d.amount_cents, 0) DESC, d.updated_at DESC), '[]'::jsonb) AS rows
       FROM (
         SELECT id, title, stage_slug, amount_cents, currency, close_date, company_id, owner_id, primary_person_id, updated_at
         FROM public.crm_deals
         WHERE archived_at IS NULL
           AND status = 'open'
           AND stage_slug NOT IN ('closed_won', 'closed_lost')
         ORDER BY COALESCE(amount_cents, 0) DESC, updated_at DESC
         LIMIT 200
       ) d
       LEFT JOIN public.crm_companies c ON c.id = d.company_id AND c.archived_at IS NULL
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(jsonb_build_object(
           'person_id', CASE WHEN l.source_object_slug = 'person' THEN l.source_record_id ELSE l.target_record_id END,
           'role', l.role
         )) AS people
         FROM public.crm_record_links l
         WHERE (l.source_object_slug = 'deal' AND l.source_record_id = d.id AND l.target_object_slug = 'person')
            OR (l.target_object_slug = 'deal' AND l.target_record_id = d.id AND l.source_object_slug = 'person')
       ) lp ON true`,
    );
    return res.rows[0]?.rows ?? [];
  }

  /**
   * 1-RTT FORCE RLS lookup of commercial eligibility suppression signals per person:
   * existing customer status (company lifecycle_stage='customer', arr_cents > 0, or any won deal)
   * and open unresolved HIGH/URGENT Helpdesk escalations within the last 30 days.
   */
  async getCommercialEligibilityFlags(
    ctx: ActorContext,
    personIds: readonly string[],
  ): Promise<Record<string, { is_existing_customer: boolean; has_open_critical_support: boolean }>> {
    const cleanIds = Array.from(new Set(personIds.filter((id) => typeof id === 'string' && id.trim().length > 0)));
    if (cleanIds.length === 0) return {};
    const res = await withOrgReadQuery<{
      person_id: string;
      is_existing_customer: boolean;
      has_open_critical_support: boolean;
    }>(
      this.pool,
      ctx.orgId,
      `SELECT
         p.id AS person_id,
         (
           LOWER(COALESCE(c.lifecycle_stage, '')) = 'customer'
           OR COALESCE(c.arr_cents, 0) > 0
           OR EXISTS (
             SELECT 1 FROM public.crm_deals d
             WHERE d.archived_at IS NULL
               AND (d.status = 'won' OR d.stage_slug = 'closed_won')
               AND (d.primary_person_id = p.id OR (p.company_id IS NOT NULL AND d.company_id = p.company_id))
           )
         ) AS is_existing_customer,
         EXISTS (
           SELECT 1
           FROM public.crm_activities a
           LEFT JOIN LATERAL regexp_matches(
             CASE WHEN a.helpdesk_ticket_json IS NULL THEN a.summary END,
             '^Helpdesk \\[(low|normal|high|urgent)(?: · (open|escalated|resolved))?\\](?: #(.+))?', 'i'
           ) AS ticket(parts) ON true
           CROSS JOIN LATERAL (SELECT string_to_array(ticket.parts[3], ': ') AS fields) legacy
           WHERE a.kind = 'helpdesk_ticket'
             AND a.occurred_at >= now() - interval '30 days'
             AND (
               (a.object_slug = 'person' AND a.record_id = p.id)
               OR (p.company_id IS NOT NULL AND a.object_slug = 'company' AND a.record_id = p.company_id)
             )
           -- Only one separator identifies a legacy ticket. Ambiguous holds expire per activity.
           GROUP BY COALESCE(
             'ticket:' || (a.helpdesk_ticket_json->>'ticket_id'),
             CASE WHEN cardinality(legacy.fields) = 2 AND legacy.fields[1] <> '' AND legacy.fields[2] <> ''
               THEN 'ticket:' || legacy.fields[1] END,
             'activity:' || a.id::text
           )
           HAVING max(a.occurred_at) = max(a.occurred_at) FILTER (
             WHERE CASE
               WHEN a.helpdesk_ticket_json IS NOT NULL THEN
                 a.helpdesk_ticket_json->>'priority' IN ('high', 'urgent')
                 AND a.helpdesk_ticket_json->>'status' IS DISTINCT FROM 'resolved'
               WHEN ticket.parts IS NOT NULL THEN
                 lower(ticket.parts[1]) IN ('high', 'urgent') AND lower(ticket.parts[2]) IS DISTINCT FROM 'resolved'
               ELSE a.summary ~* 'Helpdesk \\[(HIGH|URGENT)'
             END
           )
         ) AS has_open_critical_support
       FROM public.crm_people p
       LEFT JOIN public.crm_companies c ON c.id = p.company_id AND c.archived_at IS NULL
       WHERE p.id = ANY($1::uuid[]) AND p.archived_at IS NULL`,
      [cleanIds],
    );
    const out: Record<string, { is_existing_customer: boolean; has_open_critical_support: boolean }> = {};
    for (const row of res.rows) {
      out[row.person_id] = {
        is_existing_customer: Boolean(row.is_existing_customer),
        has_open_critical_support: Boolean(row.has_open_critical_support),
      };
    }
    return out;
  }

  // =========================================================================
  // DEEP ARCHWAY ESTATE MESH (COMMERCE B2B, SUBSCRIPTIONS, HELPDESK)
  // =========================================================================

  async syncCommerceOrder(
    ctx: ActorContext,
    input: {
      commerce_company_id: string;
      company_name: string;
      company_domain?: string;
      order_id: string;
      order_number?: string;
      total_cents: number;
      currency: string;
      buyer_email?: string;
      occurred_at?: string;
    },
  ): Promise<{ company: Record<string, unknown>; activity: Record<string, unknown> }> {
    const syncCtx: ActorContext = { ...ctx, actorKind: 'sync', sourceKind: 'sync' };
    const dom = normalizeDomain(input.company_domain ?? (input.buyer_email ? input.buyer_email.split('@')[1] : undefined));

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      let companyRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.crm_companies WHERE commerce_company_id = $1 AND archived_at IS NULL LIMIT 1`,
        [input.commerce_company_id],
      );
      if (!companyRes.rows[0] && dom) {
        companyRes = await client.query<Record<string, unknown>>(
          `SELECT * FROM public.crm_companies WHERE domain_norm = $1 AND archived_at IS NULL LIMIT 1`,
          [dom],
        );
      }

      let company: Record<string, unknown>;
      if (companyRes.rows[0]) {
        const existing = companyRes.rows[0]!;
        const nextArr = Number(existing.arr_cents ?? 0) + input.total_cents;
        const upd = await client.query<Record<string, unknown>>(
          `UPDATE public.crm_companies
           SET commerce_company_id = $2, arr_cents = $3, lifecycle_stage = 'customer', updated_at = now()
           WHERE id = $1 RETURNING *`,
          [existing.id, input.commerce_company_id, nextArr],
        );
        company = upd.rows[0]!;
      } else {
        const ins = await client.query<Record<string, unknown>>(
          `INSERT INTO public.crm_companies
            (org_id, name, domain_norm, arr_cents, currency, owner_id, lifecycle_stage, commerce_company_id)
           VALUES ($1, $2, $3, $4, $5, $6, 'customer', $7)
           RETURNING *`,
          [ctx.orgId, input.company_name, dom, input.total_cents, input.currency, ctx.actorId, input.commerce_company_id],
        );
        company = ins.rows[0]!;
      }

      const actRes = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_activities
          (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id, occurred_at)
         VALUES ($1, 'company', $2, 'commerce_order', $3, 'sync', 'archway-commerce', COALESCE($4::timestamptz, now()))
         RETURNING *`,
        [
          ctx.orgId,
          company.id,
          `B2B Order ${input.order_number ?? input.order_id} paid (${formatCanonicalMoney(input.total_cents, input.currency, { symbol: false, includeCode: true })})`,
          input.occurred_at ?? null,
        ],
      );

      await client.query(
        `INSERT INTO public.crm_audit_events (org_id, object_slug, record_id, action, source_kind, actor_kind, actor_id, field_changes_json)
         VALUES ($1, 'company', $2, 'estate.commerce_order_synced', $3, $4, $5, $6::jsonb)`,
        [
          ctx.orgId,
          company.id,
          syncCtx.sourceKind,
          syncCtx.actorKind,
          'archway-commerce',
          JSON.stringify({ order_id: input.order_id, total_cents: input.total_cents }),
        ],
      );

      return { company: { ...company, arr_cents: Number(company.arr_cents ?? 0) }, activity: actRes.rows[0]! };
    });
  }

  async syncSubscriptionRenewal(
    ctx: ActorContext,
    input: {
      subscription_contract_id: string;
      company_domain: string;
      company_name: string;
      event_kind: 'renewal_upcoming' | 'billing_attempt_failed' | 'cancelled';
      annual_value_cents: number;
      currency: string;
      renewal_date?: string;
      pipeline_slug?: string;
    },
  ): Promise<{ company: Record<string, unknown>; deal: Record<string, unknown>; task: Record<string, unknown> | null }> {
    const dom = normalizeDomain(input.company_domain);
    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const cRes = await client.query<Record<string, unknown>>(
        `INSERT INTO public.crm_companies (org_id, name, domain_norm, arr_cents, currency, owner_id, lifecycle_stage)
         VALUES ($1, $2, $3, $4, $5, $6, 'customer')
         ON CONFLICT (org_id, domain_norm) WHERE domain_norm IS NOT NULL AND archived_at IS NULL
         DO UPDATE SET arr_cents = GREATEST(COALESCE(public.crm_companies.arr_cents, 0), EXCLUDED.arr_cents), updated_at = now()
         RETURNING *`,
        [ctx.orgId, input.company_name, dom, input.annual_value_cents, input.currency, ctx.actorId],
      );
      const company = cRes.rows[0]!;

      const existingDeal = await client.query<Record<string, unknown>>(
        `SELECT * FROM public.crm_deals WHERE subscription_contract_id = $1 AND archived_at IS NULL LIMIT 1`,
        [input.subscription_contract_id],
      );

      let deal: Record<string, unknown>;
      if (existingDeal.rows[0]) {
        const upd = await client.query<Record<string, unknown>>(
          `UPDATE public.crm_deals
           SET amount_cents = $2, close_date = COALESCE($3::date, close_date), updated_at = now()
           WHERE id = $1 RETURNING *`,
          [existingDeal.rows[0].id, input.annual_value_cents, input.renewal_date ?? null],
        );
        deal = upd.rows[0]!;
      } else {
        const ins = await client.query<Record<string, unknown>>(
          `INSERT INTO public.crm_deals
            (org_id, title, pipeline_slug, stage_slug, status, amount_cents, currency, probability_bps, close_date, company_id, owner_id, subscription_contract_id)
           VALUES ($1, $2, $3, 'proposal', 'open', $4, $5, 7500, $6::date, $7, $8, $9)
           RETURNING *`,
          [
            ctx.orgId,
            `${input.company_name} — Subscription Renewal (${input.subscription_contract_id})`,
            input.pipeline_slug ?? 'wholesale',
            input.annual_value_cents,
            input.currency,
            input.renewal_date ?? null,
            company.id,
            company.owner_id ?? ctx.actorId,
            input.subscription_contract_id,
          ],
        );
        deal = ins.rows[0]!;
      }

      let task: Record<string, unknown> | null = null;
      if (input.event_kind === 'billing_attempt_failed' || input.event_kind === 'cancelled') {
        const tRes = await client.query<Record<string, unknown>>(
          `INSERT INTO public.crm_tasks (org_id, object_slug, record_id, title, priority, assignee_id, due_at)
           VALUES ($1, 'deal', $2, $3, 'urgent', $4, now() + interval '4 hours')
           RETURNING *`,
          [
            ctx.orgId,
            deal.id,
            `Renewal Risk (${input.event_kind}): contact ${input.company_name} regarding ${input.subscription_contract_id}`,
            deal.owner_id ?? ctx.actorId,
          ],
        );
        task = tRes.rows[0]!;
      }

      return {
        company: { ...company, arr_cents: Number(company.arr_cents ?? 0) },
        deal: { ...deal, amount_cents: Number(deal.amount_cents ?? 0) },
        task,
      };
    });
  }

  async syncHelpdeskTicket(
    ctx: ActorContext,
    input: {
      ticket_id: string;
      helpdesk_contact_id?: string;
      contact_email: string;
      subject: string;
      priority: 'low' | 'normal' | 'high' | 'urgent';
      status: 'open' | 'escalated' | 'resolved';
    },
  ): Promise<{ personId: string | null; companyId: string | null; loggedActivities: number }> {
    const emailNorm = normalizeEmail(input.contact_email);
    if (!emailNorm) throw new CrmDomainError(422, 'INVALID_EMAIL', 'Invalid contact_email');

    return withOrgTx(this.pool, ctx.orgId, async (client) => {
      const pRes = await client.query<{ id: string; company_id: string | null }>(
        `SELECT id, company_id FROM public.crm_people WHERE primary_email_norm = $1 AND archived_at IS NULL LIMIT 1`,
        [emailNorm],
      );
      const person = pRes.rows[0] ?? null;
      let loggedActivities = 0;
      const summary = `Helpdesk [${input.priority.toUpperCase()} · ${input.status}] #${input.ticket_id}: ${input.subject}`;
      const ticket = JSON.stringify({ ticket_id: input.ticket_id, priority: input.priority, status: input.status });

      if (person) {
        if (input.helpdesk_contact_id) {
          await client.query(
            `UPDATE public.crm_people SET helpdesk_contact_id = $2, updated_at = now() WHERE id = $1`,
            [person.id, input.helpdesk_contact_id],
          );
        }
        await client.query(
          `INSERT INTO public.crm_activities (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id, helpdesk_ticket_json)
           VALUES ($1, 'person', $2, 'helpdesk_ticket', $3, 'sync', 'archway-helpdesk', $4::jsonb)`,
          [ctx.orgId, person.id, summary, ticket],
        );
        loggedActivities += 1;

        if (person.company_id) {
          await client.query(
            `INSERT INTO public.crm_activities (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id, helpdesk_ticket_json)
             VALUES ($1, 'company', $2, 'helpdesk_ticket', $3, 'sync', 'archway-helpdesk', $4::jsonb)`,
            [ctx.orgId, person.company_id, summary, ticket],
          );
          loggedActivities += 1;
        }
      }

      return { personId: person?.id ?? null, companyId: person?.company_id ?? null, loggedActivities };
    });
  }

  // =========================================================================
  // SEMANTIC LAYER V3 LIVE REVENUE ANALYTICS ROLLUP (POSTGRES 18 / DUCKDB)
  // =========================================================================

  async getRevenueAnalytics(
    ctx: ActorContext,
    opts: { quarter?: string } = {},
  ): Promise<{
    group: 'crm_revenue';
    grain: { temporal: 'daily'; entity: 'merchant' };
    basis: 'business';
    period_scope: string;
    generatedAt: string;
    measures: {
      open_pipeline_cents: number | null;
      open_pipeline_currency: string | null;
      weighted_pipeline_cents: number | null;
      closed_won_revenue_cents: number | null;
      closed_won_currency: string | null;
      lifetime_closed_won_revenue_cents: number | null;
      lifetime_closed_won_currency: string | null;
      deals_created: number;
      deals_won: number;
      deals_lost: number;
      win_rate_bps: number | null;
      quotes_issued: number;
      quotes_accepted: number;
      quote_acceptance_rate_bps: number | null;
      bookings_confirmed: number;
    };
  }> {
    const quarter = opts.quarter?.trim() || null;
    const range = quarter ? fiscalQuarterRange(quarter) : null;
    const res = await withOrgReadQuery<{
      open_pipeline_cents: string | null;
      open_pipeline_currency?: string | null;
      weighted_pipeline_cents: string | null;
      closed_won_revenue_cents: string | null;
      closed_won_currency?: string | null;
      lifetime_closed_won_revenue_cents?: string | null;
      lifetime_closed_won_currency?: string | null;
      deals_created: string;
      deals_won: string;
      deals_lost: string;
      quotes_issued: string;
      quotes_accepted: string;
      bookings_confirmed: string;
    }>(
      this.pool,
      ctx.orgId,
      range
        ? `SELECT
             d.open_pipeline_cents,
             d.open_pipeline_currency,
             d.weighted_pipeline_cents,
             d.closed_won_revenue_cents,
             d.closed_won_currency,
             d.lifetime_closed_won_revenue_cents,
             d.lifetime_closed_won_currency,
             d.deals_created,
             d.deals_won,
             d.deals_lost,
             q.issued AS quotes_issued,
             q.accepted AS quotes_accepted,
             b.cnt AS bookings_confirmed
           FROM (
             SELECT
               CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'open') <= 1
                 THEN COALESCE(SUM(amount_cents) FILTER (WHERE status = 'open'), 0)::text
               END AS open_pipeline_cents,
               CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'open') = 1
                 THEN MAX(currency) FILTER (WHERE status = 'open')
               END AS open_pipeline_currency,
               CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'open') <= 1
                 THEN COALESCE(SUM(ROUND((amount_cents * probability_bps) / 10000.0)) FILTER (WHERE status = 'open'), 0)::text
               END AS weighted_pipeline_cents,
               CASE WHEN COUNT(DISTINCT currency) FILTER (
                 WHERE status = 'won'
                   AND COALESCE((won_at AT TIME ZONE 'UTC')::date, close_date) BETWEEN $1::date AND $2::date
               ) <= 1
                 THEN COALESCE(SUM(amount_cents) FILTER (
                   WHERE status = 'won'
                     AND COALESCE((won_at AT TIME ZONE 'UTC')::date, close_date) BETWEEN $1::date AND $2::date
                 ), 0)::text
               END AS closed_won_revenue_cents,
               CASE WHEN COUNT(DISTINCT currency) FILTER (
                 WHERE status = 'won'
                   AND COALESCE((won_at AT TIME ZONE 'UTC')::date, close_date) BETWEEN $1::date AND $2::date
               ) = 1
                 THEN MAX(currency) FILTER (
                   WHERE status = 'won'
                     AND COALESCE((won_at AT TIME ZONE 'UTC')::date, close_date) BETWEEN $1::date AND $2::date
                 )
               END AS closed_won_currency,
               CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'won') <= 1
                 THEN COALESCE(SUM(amount_cents) FILTER (WHERE status = 'won'), 0)::text
               END AS lifetime_closed_won_revenue_cents,
               CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'won') = 1
                 THEN MAX(currency) FILTER (WHERE status = 'won')
               END AS lifetime_closed_won_currency,
               COUNT(*)::text AS deals_created,
               COUNT(*) FILTER (WHERE status = 'won')::text AS deals_won,
               COUNT(*) FILTER (WHERE status = 'lost')::text AS deals_lost
             FROM public.crm_deals
             WHERE archived_at IS NULL
           ) d
           CROSS JOIN (
             SELECT
               COUNT(*) FILTER (WHERE status IN ('sent', 'accepted', 'expired'))::text AS issued,
               COUNT(*) FILTER (WHERE status = 'accepted')::text AS accepted
             FROM public.crm_quotes
           ) q
           CROSS JOIN (
             SELECT COUNT(*)::text AS cnt FROM public.crm_bookings WHERE status = 'confirmed'
           ) b`
        : `SELECT
             d.open_pipeline_cents,
             d.open_pipeline_currency,
             d.weighted_pipeline_cents,
             d.closed_won_revenue_cents,
             d.closed_won_currency,
             d.closed_won_revenue_cents AS lifetime_closed_won_revenue_cents,
             d.closed_won_currency AS lifetime_closed_won_currency,
             d.deals_created,
             d.deals_won,
             d.deals_lost,
             q.issued AS quotes_issued,
             q.accepted AS quotes_accepted,
             b.cnt AS bookings_confirmed
           FROM (
             SELECT
               CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'open') <= 1
                 THEN COALESCE(SUM(amount_cents) FILTER (WHERE status = 'open'), 0)::text
               END AS open_pipeline_cents,
               CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'open') = 1
                 THEN MAX(currency) FILTER (WHERE status = 'open')
               END AS open_pipeline_currency,
               CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'open') <= 1
                 THEN COALESCE(SUM(ROUND((amount_cents * probability_bps) / 10000.0)) FILTER (WHERE status = 'open'), 0)::text
               END AS weighted_pipeline_cents,
               CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'won') <= 1
                 THEN COALESCE(SUM(amount_cents) FILTER (WHERE status = 'won'), 0)::text
               END AS closed_won_revenue_cents,
               CASE WHEN COUNT(DISTINCT currency) FILTER (WHERE status = 'won') = 1
                 THEN MAX(currency) FILTER (WHERE status = 'won')
               END AS closed_won_currency,
               COUNT(*)::text AS deals_created,
               COUNT(*) FILTER (WHERE status = 'won')::text AS deals_won,
               COUNT(*) FILTER (WHERE status = 'lost')::text AS deals_lost
             FROM public.crm_deals
             WHERE archived_at IS NULL
           ) d
           CROSS JOIN (
             SELECT
               COUNT(*) FILTER (WHERE status IN ('sent', 'accepted', 'expired'))::text AS issued,
               COUNT(*) FILTER (WHERE status = 'accepted')::text AS accepted
             FROM public.crm_quotes
           ) q
           CROSS JOIN (
             SELECT COUNT(*)::text AS cnt FROM public.crm_bookings WHERE status = 'confirmed'
           ) b`,
      range ? [range.start, range.end] : undefined,
    );

    const row = res.rows[0]!;
    const won = Number(row.deals_won);
    const lost = Number(row.deals_lost);
    const closed = won + lost;
    const issued = Number(row.quotes_issued);
    const accepted = Number(row.quotes_accepted);
    const closedWonCents = row.closed_won_revenue_cents === null ? null : Number(row.closed_won_revenue_cents);
    const lifetimeClosedWonCents =
      row.lifetime_closed_won_revenue_cents !== undefined
        ? row.lifetime_closed_won_revenue_cents === null
          ? null
          : Number(row.lifetime_closed_won_revenue_cents)
        : closedWonCents;

    return {
      group: 'crm_revenue',
      grain: { temporal: 'daily', entity: 'merchant' },
      basis: 'business',
      period_scope: quarter ?? 'lifetime',
      generatedAt: new Date().toISOString(),
      measures: {
        open_pipeline_cents: row.open_pipeline_cents === null ? null : Number(row.open_pipeline_cents),
        open_pipeline_currency: row.open_pipeline_currency ?? null,
        weighted_pipeline_cents: row.weighted_pipeline_cents === null ? null : Number(row.weighted_pipeline_cents),
        closed_won_revenue_cents: closedWonCents,
        closed_won_currency: row.closed_won_currency ?? null,
        lifetime_closed_won_revenue_cents: lifetimeClosedWonCents,
        lifetime_closed_won_currency: row.lifetime_closed_won_currency ?? row.closed_won_currency ?? null,
        deals_created: Number(row.deals_created),
        deals_won: won,
        deals_lost: lost,
        win_rate_bps: closed > 0 ? Math.round((won * 10000) / closed) : null,
        quotes_issued: issued,
        quotes_accepted: accepted,
        quote_acceptance_rate_bps: issued > 0 ? Math.round((accepted * 10000) / issued) : null,
        bookings_confirmed: Number(row.bookings_confirmed ?? 0),
      },
    };
  }
}
