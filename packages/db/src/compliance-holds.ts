import type { Pool, PoolClient } from 'pg';
import { normalizeEmail } from '@archwayai/crm-contracts';
import { withOrgRead, withOrgTx } from './pool.js';
import { CrmDomainError, type ActorContext } from './repository.js';
import {
  extractPersonEmailIdentities,
  recordEmailSuppressionsTx,
  resolvePeopleByEmailIdentitiesTx,
} from './suppressions.js';
import { withdrawConsent } from './withdraw-consent.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const COMPLIANCE_REVIEW_HOLD_INTENTS = [
  'opt_out_review',
  'metadata_only_reply_requires_review',
  'unsubscribe_optout_ambiguous',
] as const;

export type ComplianceReviewHoldIntent = (typeof COMPLIANCE_REVIEW_HOLD_INTENTS)[number];

export function isComplianceReviewHoldIntent(
  intent: string | null | undefined,
): intent is ComplianceReviewHoldIntent {
  return (
    intent === 'opt_out_review' ||
    intent === 'metadata_only_reply_requires_review' ||
    intent === 'unsubscribe_optout_ambiguous'
  );
}

export interface ComplianceReviewHold {
  proposalId: string;
  intent: ComplianceReviewHoldIntent;
  personId: string | null;
  fromEmail: string | null;
  headline: string;
  createdAt: string;
}

export interface RecipientComplianceHoldCheck {
  held: boolean;
  holds: ComplianceReviewHold[];
}

export interface ResolveComplianceReviewResult {
  status: 'executed' | 'declined';
  resolution: 'confirm_withdrawal' | 'clear_hold';
  proposal: Record<string, unknown>;
  withdrawnPersonIds: string[];
  stoppedCadenceIds: string[];
  suppressedEmails: string[];
}

interface PendingHoldRow {
  id: string;
  intent: string;
  person_id: string | null;
  from_email: string | null;
  ambiguous_person_ids: string[] | null;
  headline: string;
  created_at: string | Date;
}

function toHoldRecord(row: PendingHoldRow): ComplianceReviewHold {
  const intent: ComplianceReviewHoldIntent = isComplianceReviewHoldIntent(row.intent)
    ? row.intent
    : 'opt_out_review';
  return {
    proposalId: String(row.id),
    intent,
    personId: row.person_id ? String(row.person_id) : null,
    fromEmail: row.from_email ? row.from_email.trim().toLowerCase() : null,
    headline: String(row.headline ?? ''),
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : new Date(String(row.created_at)).toISOString(),
  };
}

/**
 * Authoritative batched lookup of unresolved compliance review holds (`opt_out_review`,
 * `metadata_only_reply_requires_review`, `unsubscribe_optout_ambiguous`) for a set of
 * people — independent of when any cadence was enrolled or started.
 */
export async function findComplianceReviewHoldsByPersonIdsTx(
  client: PoolClient,
  orgId: string,
  personIds: readonly string[],
  extraEmailsByPersonId?: ReadonlyMap<string, readonly string[]>,
): Promise<Map<string, ComplianceReviewHold[]>> {
  const uniqueIds = [
    ...new Set(personIds.filter((id) => typeof id === 'string' && UUID_RE.test(id.trim())).map((id) => id.trim())),
  ];
  const out = new Map<string, ComplianceReviewHold[]>();
  if (uniqueIds.length === 0) return out;

  const peopleRes = await client.query<{
    id: string;
    primary_email_norm: string | null;
    emails_json: unknown;
    custom_fields: unknown;
    identity_emails: string[] | null;
  }>(
    `SELECT p.id,
            p.primary_email_norm,
            p.emails_json,
            p.custom_fields,
            ARRAY(
              SELECT i.email_norm
              FROM public.crm_contact_email_identities i
              WHERE i.person_id = p.id
            ) AS identity_emails
     FROM public.crm_people p
     WHERE p.id = ANY($1::uuid[])`,
    [uniqueIds],
  );

  const personIdsByEmail = new Map<string, Set<string>>();
  const allEmails = new Set<string>();
  const registerEmail = (personId: string, rawEmail: string | null | undefined) => {
    const norm = normalizeEmail(rawEmail);
    if (!norm) return;
    allEmails.add(norm);
    let set = personIdsByEmail.get(norm);
    if (!set) {
      set = new Set<string>();
      personIdsByEmail.set(norm, set);
    }
    set.add(personId);
  };

  for (const row of peopleRes.rows) {
    const extracted = extractPersonEmailIdentities({
      primary_email_norm: row.primary_email_norm,
      emails_json: row.emails_json,
      custom_fields: row.custom_fields,
      extraEmails: [...(row.identity_emails ?? []), ...(extraEmailsByPersonId?.get(row.id) ?? [])],
    });
    for (const email of extracted.allEmails) {
      registerEmail(row.id, email);
    }
  }
  if (extraEmailsByPersonId) {
    for (const [pid, emails] of extraEmailsByPersonId) {
      if (!uniqueIds.includes(pid)) continue;
      for (const email of emails) registerEmail(pid, email);
    }
  }

  const emailList = [...allEmails];
  const holdsRes = await client.query<PendingHoldRow>(
    `SELECT p.id,
            p.intent,
            p.person_id,
            NULLIF(lower(btrim(COALESCE(p.payload_json->>'from_email', ''))), '') AS from_email,
            ARRAY(
              SELECT elem
              FROM jsonb_array_elements_text(
                CASE WHEN jsonb_typeof(p.payload_json->'ambiguous_person_ids') = 'array'
                  THEN p.payload_json->'ambiguous_person_ids'
                  ELSE '[]'::jsonb
                END
              ) AS elem
            ) AS ambiguous_person_ids,
            p.headline,
            p.created_at
     FROM public.crm_agent_proposals p
     WHERE p.org_id = $1
       AND p.kind = 'opt_out_compliance'
       AND p.status = 'pending'
       AND p.intent = ANY($2::text[])
       AND (
         p.person_id = ANY($3::uuid[])
         OR (
           cardinality($4::text[]) > 0
           AND lower(btrim(COALESCE(p.payload_json->>'from_email', ''))) = ANY($4::text[])
         )
         OR (
           jsonb_typeof(p.payload_json->'ambiguous_person_ids') = 'array'
           AND EXISTS (
             SELECT 1
             FROM jsonb_array_elements_text(
               CASE WHEN jsonb_typeof(p.payload_json->'ambiguous_person_ids') = 'array'
                 THEN p.payload_json->'ambiguous_person_ids'
                 ELSE '[]'::jsonb
               END
             ) AS aid
             WHERE aid = ANY($5::text[])
           )
         )
       )
     ORDER BY p.created_at DESC, p.id ASC`,
    [orgId, [...COMPLIANCE_REVIEW_HOLD_INTENTS], uniqueIds, emailList, uniqueIds],
  );

  const uniqueIdSet = new Set(uniqueIds);
  const appendHold = (personId: string, hold: ComplianceReviewHold) => {
    let list = out.get(personId);
    if (!list) {
      list = [];
      out.set(personId, list);
    }
    if (!list.some((existing) => existing.proposalId === hold.proposalId)) {
      list.push(hold);
    }
  };

  for (const row of holdsRes.rows) {
    const hold = toHoldRecord(row);
    if (hold.personId && uniqueIdSet.has(hold.personId)) {
      appendHold(hold.personId, hold);
    }
    if (Array.isArray(row.ambiguous_person_ids)) {
      for (const aid of row.ambiguous_person_ids) {
        if (uniqueIdSet.has(aid)) appendHold(aid, hold);
      }
    }
    if (hold.fromEmail) {
      const matched = personIdsByEmail.get(hold.fromEmail);
      if (matched) {
        for (const pid of matched) appendHold(pid, hold);
      }
    }
  }

  return out;
}

export async function findComplianceReviewHoldsByPersonIds(
  pool: Pool,
  orgId: string,
  personIds: readonly string[],
): Promise<Map<string, ComplianceReviewHold[]>> {
  if (personIds.length === 0) return new Map();
  return withOrgRead(pool, orgId, (client) => findComplianceReviewHoldsByPersonIdsTx(client, orgId, personIds));
}

/**
 * Single authoritative compliance-eligibility check for any outbound cadence enrollment,
 * cadence dispatch, cadence resume, or `cadence_send` approval.
 */
export async function checkRecipientComplianceHoldTx(
  client: PoolClient,
  orgId: string,
  target: { personId?: string | null; email?: string | null },
): Promise<RecipientComplianceHoldCheck> {
  const personId =
    typeof target.personId === 'string' && UUID_RE.test(target.personId.trim())
      ? target.personId.trim()
      : null;
  const emailNorm = normalizeEmail(target.email);

  if (personId) {
    const extraEmails = emailNorm ? new Map<string, readonly string[]>([[personId, [emailNorm]]]) : undefined;
    const map = await findComplianceReviewHoldsByPersonIdsTx(client, orgId, [personId], extraEmails);
    const holds = map.get(personId) ?? [];
    return { held: holds.length > 0, holds };
  }

  if (!emailNorm) {
    return { held: false, holds: [] };
  }

  const res = await client.query<PendingHoldRow>(
    `SELECT p.id,
            p.intent,
            p.person_id,
            NULLIF(lower(btrim(COALESCE(p.payload_json->>'from_email', ''))), '') AS from_email,
            ARRAY[]::text[] AS ambiguous_person_ids,
            p.headline,
            p.created_at
     FROM public.crm_agent_proposals p
     WHERE p.org_id = $1
       AND p.kind = 'opt_out_compliance'
       AND p.status = 'pending'
       AND p.intent = ANY($2::text[])
       AND lower(btrim(COALESCE(p.payload_json->>'from_email', ''))) = $3
     ORDER BY p.created_at DESC, p.id ASC`,
    [orgId, [...COMPLIANCE_REVIEW_HOLD_INTENTS], emailNorm],
  );
  const holds = res.rows.map(toHoldRecord);
  return { held: holds.length > 0, holds };
}

export async function checkRecipientComplianceHold(
  pool: Pool,
  orgId: string,
  target: { personId?: string | null; email?: string | null },
): Promise<RecipientComplianceHoldCheck> {
  return withOrgRead(pool, orgId, (client) => checkRecipientComplianceHoldTx(client, orgId, target));
}

/**
 * Operator workflow resolving an unresolved `opt_out_compliance` review hold:
 * - `confirm_withdrawal`: permanently withdraws consent, durably suppresses email identity(ies),
 *   stops active cadences, marks proposal `executed`, and records an immutable audit event.
 * - `clear_hold`: explicitly clears the compliance review hold (admin-gated by route),
 *   marks proposal `declined`, records an activity note and immutable `compliance_review.hold_cleared` audit event.
 */
export async function resolveComplianceReviewProposal(
  pool: Pool,
  ctx: ActorContext,
  proposalId: string,
  opts: {
    resolution: 'confirm_withdrawal' | 'clear_hold';
    note?: string | null;
    reasonCode?: string | null;
  },
): Promise<ResolveComplianceReviewResult> {
  const nowIso = new Date().toISOString();
  const cleanNote = opts.note?.trim() ? opts.note.trim().slice(0, 1000) : null;
  const reasonCode = opts.reasonCode?.trim() ? opts.reasonCode.trim().slice(0, 64) : null;

  return withOrgTx(pool, ctx.orgId, async (client) => {
    const lockedRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM public.crm_agent_proposals WHERE id = $1 FOR UPDATE`,
      [proposalId],
    );
    const proposal = lockedRes.rows[0];
    if (!proposal) {
      throw new CrmDomainError(404, 'PROPOSAL_NOT_FOUND', `Agent proposal '${proposalId}' not found`);
    }
    if (proposal.status === 'expired') {
      throw new CrmDomainError(409, 'PROPOSAL_EXPIRED', 'This compliance review proposal has expired.');
    }
    if (proposal.status !== 'pending') {
      throw new CrmDomainError(
        409,
        'PROPOSAL_ALREADY_DECIDED',
        'This compliance review proposal has already been resolved.',
      );
    }
    if (
      String(proposal.kind ?? '') !== 'opt_out_compliance' ||
      !isComplianceReviewHoldIntent(String(proposal.intent ?? ''))
    ) {
      throw new CrmDomainError(
        422,
        'UNSUPPORTED_PROPOSAL_ACTION',
        'Compliance resolution is only supported for pending opt-out compliance review holds.',
      );
    }

    const payload =
      proposal.payload_json && typeof proposal.payload_json === 'object' && !Array.isArray(proposal.payload_json)
        ? (proposal.payload_json as Record<string, unknown>)
        : {};
    const fromEmail = normalizeEmail(typeof payload.from_email === 'string' ? payload.from_email : null);

    if (opts.resolution === 'clear_hold') {
      const declineReason = cleanNote
        ? `${reasonCode ?? 'compliance_hold_cleared'}: ${cleanNote}`
        : (reasonCode ?? 'compliance_hold_cleared');
      const patch = {
        compliance_resolution: 'clear_hold',
        compliance_hold_cleared: true,
        compliance_resolved_by: ctx.actorId,
        compliance_resolved_at: nowIso,
        resolution_note: cleanNote,
      };
      const updatedRes = await client.query<Record<string, unknown>>(
        `UPDATE public.crm_agent_proposals
         SET status = 'declined',
             decline_reason = $2,
             payload_json = COALESCE(payload_json, '{}'::jsonb) || $3::jsonb,
             decided_by = $4,
             decided_at = now(),
             updated_at = now()
         WHERE id = $1 AND status = 'pending'
         RETURNING *`,
        [proposalId, declineReason.slice(0, 500), JSON.stringify(patch), ctx.actorId],
      );
      const updated = updatedRes.rows[0]!;

      const targetSlug = typeof proposal.object_slug === 'string' ? proposal.object_slug : null;
      const targetId = typeof proposal.record_id === 'string' && UUID_RE.test(proposal.record_id) ? proposal.record_id : null;
      if (targetSlug && targetId) {
        await client.query(
          `INSERT INTO public.crm_activities
             (org_id, object_slug, record_id, kind, summary, actor_kind, actor_id)
           VALUES ($1, $2, $3::uuid, 'note', $4, $5, $6)`,
          [
            ctx.orgId,
            targetSlug,
            targetId,
            `Compliance review hold cleared (${String(proposal.intent)})${cleanNote ? `: ${cleanNote}` : ''}`.slice(0, 240),
            ctx.actorKind,
            ctx.actorId,
          ],
        );
      }

      await client.query(
        `INSERT INTO public.crm_audit_events
           (org_id, actor_kind, actor_id, source_kind, object_slug, record_id, action, field_changes_json)
         VALUES ($1, $2, $3, $4, 'agent_proposal', $5::uuid, 'compliance_review.hold_cleared', $6::jsonb)`,
        [
          ctx.orgId,
          ctx.actorKind,
          ctx.actorId,
          ctx.sourceKind,
          proposalId,
          JSON.stringify({
            proposal_id: proposalId,
            intent: proposal.intent,
            person_id: proposal.person_id ?? null,
            from_email: fromEmail,
            resolution: 'clear_hold',
            cleared_by: ctx.actorId,
            cleared_at: nowIso,
            note: cleanNote,
          }),
        ],
      );

      return {
        status: 'declined',
        resolution: 'clear_hold',
        proposal: updated,
        withdrawnPersonIds: [],
        stoppedCadenceIds: [],
        suppressedEmails: [],
      };
    }

    // confirm_withdrawal: mark this proposal executed FIRST so withdrawConsent does not expire it
    const targetPersonIds = new Set<string>();
    if (typeof proposal.person_id === 'string' && UUID_RE.test(proposal.person_id.trim())) {
      targetPersonIds.add(proposal.person_id.trim());
    }
    if (proposal.object_slug === 'person' && typeof proposal.record_id === 'string' && UUID_RE.test(proposal.record_id.trim())) {
      targetPersonIds.add(proposal.record_id.trim());
    }
    if (Array.isArray(payload.ambiguous_person_ids)) {
      for (const rawId of payload.ambiguous_person_ids) {
        if (typeof rawId === 'string' && UUID_RE.test(rawId.trim())) {
          targetPersonIds.add(rawId.trim());
        }
      }
    }
    if (fromEmail) {
      const resolvedMap = await resolvePeopleByEmailIdentitiesTx(client, ctx.orgId, [fromEmail]);
      const match = resolvedMap.get(fromEmail);
      if (match) {
        for (const pid of match.personIds) {
          if (UUID_RE.test(pid)) {
            targetPersonIds.add(pid);
          }
        }
      }
    }

    const sortedPersonIds = [...targetPersonIds].sort();
    const withdrawReason = cleanNote
      ? `Compliance review confirmed opt-out withdrawal: ${cleanNote}`
      : `Compliance review confirmed opt-out withdrawal (${String(proposal.intent)})`;

    const initialPatch = {
      compliance_resolution: 'confirm_withdrawal',
      compliance_resolved_by: ctx.actorId,
      compliance_resolved_at: nowIso,
      resolution_note: cleanNote,
    };
    await client.query(
      `UPDATE public.crm_agent_proposals
       SET status = 'executed',
           payload_json = COALESCE(payload_json, '{}'::jsonb) || $2::jsonb,
           decided_by = $3,
           decided_at = now(),
           updated_at = now()
       WHERE id = $1 AND status = 'pending'`,
      [proposalId, JSON.stringify(initialPatch), ctx.actorId],
    );

    const withdrawnPersonIds: string[] = [];
    const stoppedCadenceIds = new Set<string>();
    for (const pid of sortedPersonIds) {
      const w = await withdrawConsent(client, ctx, pid, {
        reason: withdrawReason,
        dealId: typeof proposal.deal_id === 'string' ? proposal.deal_id : null,
        extraEmails: fromEmail ? [fromEmail] : undefined,
      });
      if (w.personUpdated) withdrawnPersonIds.push(pid);
      for (const cid of w.stoppedCadenceIds) stoppedCadenceIds.add(cid);
    }

    const suppressedEmails: string[] = [];
    if (fromEmail) {
      await recordEmailSuppressionsTx(client, ctx.orgId, [
        {
          email: fromEmail,
          reason: 'unsubscribe',
          sourcePersonId: sortedPersonIds.length === 1 ? sortedPersonIds[0]! : null,
          provenance: 'compliance_review:confirm_withdrawal',
        },
      ]);
      suppressedEmails.push(fromEmail);
    }

    const finalPatch = {
      ...initialPatch,
      withdrawn_person_ids: withdrawnPersonIds,
      stopped_cadence_ids: [...stoppedCadenceIds],
      suppressed_emails: suppressedEmails,
    };
    const finalRes = await client.query<Record<string, unknown>>(
      `UPDATE public.crm_agent_proposals
       SET payload_json = COALESCE(payload_json, '{}'::jsonb) || $2::jsonb,
           updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [proposalId, JSON.stringify(finalPatch)],
    );

    await client.query(
      `INSERT INTO public.crm_audit_events
         (org_id, actor_kind, actor_id, source_kind, object_slug, record_id, action, field_changes_json)
       VALUES ($1, $2, $3, $4, 'agent_proposal', $5::uuid, 'compliance_review.withdrawal_confirmed', $6::jsonb)`,
      [
        ctx.orgId,
        ctx.actorKind,
        ctx.actorId,
        ctx.sourceKind,
        proposalId,
        JSON.stringify({
          proposal_id: proposalId,
          intent: proposal.intent,
          withdrawn_person_ids: withdrawnPersonIds,
          stopped_cadence_ids: [...stoppedCadenceIds],
          suppressed_emails: suppressedEmails,
          resolved_by: ctx.actorId,
          resolved_at: nowIso,
          note: cleanNote,
        }),
      ],
    );

    return {
      status: 'executed',
      resolution: 'confirm_withdrawal',
      proposal: finalRes.rows[0]!,
      withdrawnPersonIds,
      stoppedCadenceIds: [...stoppedCadenceIds],
      suppressedEmails,
    };
  });
}
