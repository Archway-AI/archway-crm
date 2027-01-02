import type { Pool } from 'pg';
import { normalizeDomain, normalizeEmail } from '@archwayai/crm-contracts';
import { initKernel } from '@archwayai/crm-kernel-wasm';
import { withOrgReadQuery, withOrgTx, withOrgWriteQuery } from '../pool.js';
import { CrmDomainError, type ActorContext } from '../repository.js';
import {
  buildLegacyCustomFieldsEmailMatchSql,
  LEGACY_CUSTOM_FIELD_EMAIL_KEYS,
  recordEmailSuppressionsTx,
  resolvePeopleByEmailIdentitiesTx,
} from '../suppressions.js';
import { withdrawConsent } from '../withdraw-consent.js';

export interface IngestedInbound {
  personId: string | null;
  identityResolution?: 'resolved' | 'ambiguous' | 'unresolved';
  ambiguousPersonIds?: string[];
  addressSuppressed?: boolean;
  ambiguousProposalId?: string | null;
  withdrawal?: Awaited<ReturnType<typeof withdrawConsent>>;
  bodyAvailable?: boolean;
  bodyOmittedByPrivacyTier?: boolean;
  contentStatus?:
    | 'complete'
    | 'snippet_only'
    | 'external_part_pending'
    | 'privacy_redacted'
    | 'unsupported'
    | 'retrieval_failed';
  metadataReviewRequired?: boolean;
  metadataReviewProposalId?: string | null;
  complianceReviewRequired?: boolean;
  complianceReviewProposalId?: string | null;
  pausedCadenceIds?: string[];
}

function trimNullableText(value: string | null | undefined, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\r\n\0]+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, maxLen);
}

const NON_QUALIFYING_BOUNCE_SENDER_RE = /^(?:mailer-daemon|postmaster|mail-delivery-subsystem|bounces?|autoreply|auto-reply|no-?reply)@/i;
const NON_QUALIFYING_BOUNCE_SUBJECT_RE = /^(?:delivery status notification\s*\(failure\)|undeliverable\b|mail delivery failed|returned mail:|failure notice\b)/i;

function isQualifyingContactMessage(msg: RedactedSyncMessageInput): boolean {
  if (msg.isDraft === true || msg.deliveryStatus === 'failed' || msg.deliveryStatus === 'simulated') {
    return false;
  }
  const extLower = (msg.externalMessageId ?? '').trim().toLowerCase();
  if (extLower.startsWith('draft:') || extLower.startsWith('failed:') || extLower.startsWith('simulated:')) {
    return false;
  }
  if (msg.direction === 'inbound') {
    const fromNorm = (msg.fromEmail ?? '').trim().toLowerCase();
    if (NON_QUALIFYING_BOUNCE_SENDER_RE.test(fromNorm)) return false;
    const subj = (msg.subjectMetadata ?? msg.summary ?? '').trim();
    if (subj && NON_QUALIFYING_BOUNCE_SUBJECT_RE.test(subj)) return false;
  }
  return Number.isFinite(Date.parse(msg.occurredAt));
}

export interface RedactedSyncMessageInput {
  explicitOptOut?: boolean;
  complianceReviewRequired?: boolean;
  complianceReviewPhrase?: string;
  isDraft?: boolean;
  deliveryStatus?: 'provider_accepted' | 'simulated' | 'failed' | 'unknown';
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
  contentStatus?:
    | 'complete'
    | 'snippet_only'
    | 'external_part_pending'
    | 'privacy_redacted'
    | 'unsupported'
    | 'retrieval_failed';
  hasSubjectOrBody?: boolean;
  visibilityLevel: 'metadata_only' | 'subject_and_metadata' | 'full_content';
  occurredAt: string;
}

export async function listMailboxes(pool: Pool, ctx: ActorContext): Promise<Array<Record<string, unknown>>> {
  const res = await withOrgReadQuery<Record<string, unknown>>(
    pool,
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

export async function getMailbox(pool: Pool, ctx: ActorContext, mailboxId: string): Promise<Record<string, unknown>> {
  const res = await withOrgReadQuery<Record<string, unknown>>(
    pool,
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

export async function createMailbox(
  pool: Pool,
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

  return withOrgTx(pool, ctx.orgId, async (client) => {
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

export async function ingestMailboxMessages(
  pool: Pool,
  ctx: ActorContext,
  mailboxId: string,
  messages: RedactedSyncMessageInput[],
  nextCursor?: Record<string, unknown>,
): Promise<{
  syncedCount: number;
  deduplicatedCount: number;
  updatedPeopleIds: string[];
  inbound: Map<string, IngestedInbound>;
}> {
  const kernel = await initKernel();
  return withOrgTx(pool, ctx.orgId, async (client) => {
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
            actItems.map(({ item }) =>
              item.msg.visibilityLevel === 'subject_and_metadata' ? 'subject_only' : item.msg.visibilityLevel,
            ),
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

      // Persist ambiguous opt-out compliance review holds atomically in the sync transaction
      // so there is zero race window before reply-intent classification runs.
      const complianceReviewReplies = toInsert.filter(
        (item) =>
          item.msg.direction === 'inbound' &&
          !item.msg.explicitOptOut &&
          item.msg.complianceReviewRequired === true,
      );
      const complianceReviewProposalByExtId = new Map<string, string>();
      if (complianceReviewReplies.length > 0) {
        const compTargets = complianceReviewReplies
          .map((item) => {
            const targetPersonId = item.personId ?? item.ambiguousPersonIds[0] ?? null;
            const targetRecordId = targetPersonId ?? item.companyId;
            const targetSlug = targetPersonId ? 'person' : item.companyId ? 'company' : null;
            if (!targetRecordId || !targetSlug) return null;
            return { item, targetPersonId, targetRecordId, targetSlug };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);

        if (compTargets.length > 0) {
          const compPropRes = await client.query<{ ord: number; id: string }>(
            `WITH src AS (
               SELECT * FROM unnest(
                 $2::int[], $3::text[], $4::uuid[], $5::uuid[], $6::text[], $7::text[], $8::jsonb[]
               ) AS u(ord, object_slug, record_id, person_id, headline, rationale, payload_json)
             ),
             inserted AS (
               INSERT INTO public.crm_agent_proposals
                 (org_id, kind, intent, confidence_bps, risk, status, object_slug, record_id, person_id,
                  headline, rationale, payload_json, created_by)
               SELECT $1, 'opt_out_compliance', 'opt_out_review', 8200, 'high', 'pending',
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
              compTargets.map((_, idx) => idx),
              compTargets.map((t) => t.targetSlug),
              compTargets.map((t) => t.targetRecordId),
              compTargets.map((t) => t.targetPersonId),
              compTargets.map((t) => `Review potential opt-out from ${t.item.msg.counterparty}`),
              compTargets.map((t) =>
                t.item.msg.complianceReviewPhrase
                  ? `Detected ambiguous withdrawal signal ("${t.item.msg.complianceReviewPhrase}"). Automated outreach is held pending human compliance review.`
                  : `Detected ambiguous withdrawal signal from ${t.item.msg.counterparty}. Automated outreach is held pending human compliance review.`,
              ),
              compTargets.map((t) =>
                JSON.stringify({
                  from_email: t.item.msg.counterparty,
                  subject: t.item.msg.subjectMetadata ?? null,
                  external_message_id: t.item.msg.externalMessageId,
                  requires_compliance_review: true,
                  ...(t.item.ambiguousPersonIds.length > 0
                    ? { ambiguous_person_ids: t.item.ambiguousPersonIds }
                    : {}),
                  ...(t.item.msg.complianceReviewPhrase
                    ? { compliance_review_phrase: t.item.msg.complianceReviewPhrase }
                    : {}),
                }),
              ),
            ],
          );
          for (const row of compPropRes.rows) {
            const matched = compTargets[row.ord];
            if (matched) complianceReviewProposalByExtId.set(matched.item.msg.externalMessageId, row.id);
          }
        }
      }

      // Fail-safe review alignment: whenever an inbound reply lacks a full readable body
      // (`bodyAvailable === false` — whether omitted by privacy tier OR because only a snippet
      // was returned / external MIME part retrieval failed on `full_content`) and was not already
      // detected as an explicit opt-out or ambiguous opt-out review, queue an opt_out_compliance
      // human-review card immediately in the sync transaction so opt-outs beyond a snippet are
      // never silently missed.
      // Do NOT mutate crm_cadence_runs directly here: advanceRepCadenceStep is the canonical
      // stop-on-reply gate and halts active cadences with outcome/status = 'stopped_reply' (0 sends)
      // whenever an inbound sync event OR unresolved compliance review proposal exists.
      const metadataReviewCandidates = toInsert.filter(
        (item) =>
          item.msg.direction === 'inbound' &&
          !item.msg.explicitOptOut &&
          item.msg.complianceReviewRequired !== true &&
          item.msg.bodyAvailable === false,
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
              reviewTargets.map((t) => {
                const omittedByPrivacy =
                  t.item.msg.bodyOmittedByPrivacyTier === true ||
                  t.item.msg.visibilityLevel === 'metadata_only' ||
                  t.item.msg.visibilityLevel === 'subject_and_metadata';
                if (omittedByPrivacy) {
                  return `Review inbound reply from ${t.item.msg.counterparty} (body hidden by ${t.item.msg.visibilityLevel})`;
                }
                const statusLabel = t.item.msg.contentStatus ?? 'snippet_only';
                return `Review inbound reply from ${t.item.msg.counterparty} (full body unavailable: ${statusLabel})`;
              }),
              reviewTargets.map((t) => {
                const omittedByPrivacy =
                  t.item.msg.bodyOmittedByPrivacyTier === true ||
                  t.item.msg.visibilityLevel === 'metadata_only' ||
                  t.item.msg.visibilityLevel === 'subject_and_metadata';
                if (omittedByPrivacy) {
                  return `Inbound reply from ${t.item.msg.counterparty} arrived while mailbox privacy mode (${t.item.msg.visibilityLevel}) omitted the full reply body. Automated cadence sends are halted fail-safe on stop-on-reply; review the reply before resuming outreach.`;
                }
                const statusLabel = t.item.msg.contentStatus ?? 'snippet_only';
                return `Inbound reply from ${t.item.msg.counterparty} arrived without a full decoded body (content_status: ${statusLabel}). Automated cadence sends are halted fail-safe so opt-out requests beyond a snippet cannot be missed; review the reply before resuming outreach.`;
              }),
              reviewTargets.map((t) => {
                const omittedByPrivacy =
                  t.item.msg.bodyOmittedByPrivacyTier === true ||
                  t.item.msg.visibilityLevel === 'metadata_only' ||
                  t.item.msg.visibilityLevel === 'subject_and_metadata';
                return JSON.stringify({
                  reason: 'metadata_only_reply_requires_review',
                  from_email: t.item.msg.counterparty,
                  subject: t.item.msg.subjectMetadata ?? null,
                  external_message_id: t.item.msg.externalMessageId,
                  privacy_tier: t.item.msg.visibilityLevel,
                  content_status:
                    t.item.msg.contentStatus ?? (omittedByPrivacy ? 'privacy_redacted' : 'snippet_only'),
                  body_available: false,
                  body_omitted_by_privacy_tier: omittedByPrivacy,
                  paused_cadence_ids: [],
                  ...(t.item.ambiguousPersonIds.length > 0
                    ? { ambiguous_person_ids: t.item.ambiguousPersonIds }
                    : {}),
                });
              }),
            ],
          );
          for (const row of reviewPropRes.rows) {
            const matched = reviewTargets[row.ord];
            if (matched) metadataReviewProposalByExtId.set(matched.item.msg.externalMessageId, row.id);
          }
        }
      }

      const metadataReviewExtIds = new Set(metadataReviewReplies.map((item) => item.msg.externalMessageId));
      const complianceReviewExtIds = new Set(complianceReviewReplies.map((item) => item.msg.externalMessageId));

      for (const { personId, identityResolution, ambiguousPersonIds, msg } of toInsert) {
        if (msg.direction !== 'inbound') continue;
        const withdrawal = personId ? optedOut.get(personId) : undefined;
        if (withdrawal && !msg.explicitOptOut) continue;
        const norm = normalizeEmail(msg.counterparty);
        const isMetadataReview = metadataReviewExtIds.has(msg.externalMessageId);
        const isComplianceReview = complianceReviewExtIds.has(msg.externalMessageId);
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
          ...(msg.contentStatus !== undefined ? { contentStatus: msg.contentStatus } : {}),
          ...(isComplianceReview
            ? {
                complianceReviewRequired: true,
                complianceReviewProposalId: complianceReviewProposalByExtId.get(msg.externalMessageId) ?? null,
              }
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
      const replies = toInsert.filter((x) => x.personId && x.msg.direction === 'inbound');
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
          [ctx.orgId, replies.map((x) => x.personId), replies.map((x) => x.msg.occurredAt)],
        );
      }
    }

    // Refresh Warmest Intro relationship scores and preserve accurate last_contacted_at in bulk
    // (2 queries total instead of 2N, never overwriting recency with now() on historical backfills).
    const touchedIds = [...touchedPeople];
    if (touchedIds.length > 0) {
      const maxContactedByPerson = new Map<string, { ms: number; iso: string }>();
      for (const item of toInsert) {
        if (!item.personId || !isQualifyingContactMessage(item.msg)) continue;
        const ms = Date.parse(item.msg.occurredAt);
        if (!Number.isFinite(ms)) continue;
        const prev = maxContactedByPerson.get(item.personId);
        if (!prev || ms > prev.ms) {
          maxContactedByPerson.set(item.personId, { ms, iso: new Date(ms).toISOString() });
        }
      }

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
      const maxOccurredAtList = touchedIds.map((pid) => maxContactedByPerson.get(pid)?.iso ?? null);

      await client.query(
        `UPDATE public.crm_people p
         SET relationship_score = u.score,
             last_contacted_at = CASE
               WHEN u.max_occurred_at IS NULL THEN p.last_contacted_at
               ELSE GREATEST(COALESCE(p.last_contacted_at, '-infinity'::timestamptz), u.max_occurred_at)
             END,
             updated_at = now()
         FROM unnest($1::uuid[], $2::smallint[], $3::timestamptz[]) AS u(id, score, max_occurred_at)
         WHERE p.id = u.id`,
        [touchedIds, scores, maxOccurredAtList],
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

export async function getRecipientConsentAndDailyCount(
  pool: Pool,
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
    pool,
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

export async function recordOutboundMailboxSendEvent(
  pool: Pool,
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
    pool,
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

export async function beginOutboundMailboxSend(
  pool: Pool,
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

  return withOrgTx(pool, ctx.orgId, async (client) => {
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

export async function cancelPendingOutboundMailboxSend(
  pool: Pool,
  ctx: ActorContext,
  input: {
    mailboxId: string;
    pendingEventId: string;
    pendingExternalMessageId: string;
  },
): Promise<boolean> {
  const res = await withOrgWriteQuery(
    pool,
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

export async function finalizeOutboundMailboxSend(
  pool: Pool,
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
  return withOrgTx(pool, ctx.orgId, async (client) => {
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
      const qualifiesForRecency = input.deliveryStatus === 'provider_accepted' && Number.isFinite(Date.parse(occurredAt));
      await client.query(
        `UPDATE public.crm_people
         SET relationship_score = $2::smallint,
             last_contacted_at = CASE
               WHEN $3::timestamptz IS NULL THEN last_contacted_at
               ELSE GREATEST(COALESCE(last_contacted_at, '-infinity'::timestamptz), $3::timestamptz)
             END,
             updated_at = now()
         WHERE id = $1::uuid`,
        [personId, score, qualifiesForRecency ? occurredAt : null],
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

export async function recordUncertainOutboundMailboxSend(
  pool: Pool,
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
  await withOrgTx(pool, ctx.orgId, async (client) => {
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
