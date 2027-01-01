import { classifyReplyRequestSchema } from '@archwayai/crm-contracts';
import { CrmDomainError } from '@archwayai/crm-db';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const SLUG_RE = /^[a-z][a-z0-9_]{0,63}$/;
const TASK_PRIORITIES = new Set(['low', 'normal', 'high', 'urgent'] as const);

export type ProposalApproval =
  | { kind: 'review' }
  | {
      kind: 'stage_move';
      dealId: string;
      stageSlug: string;
      pipelineSlug?: string;
      expectedStageSlug?: string;
      expectedUpdatedAt?: string;
    }
  | {
      kind: 'create_task';
      objectSlug: string;
      recordId: string;
      title: string;
      priority: 'low' | 'normal' | 'high' | 'urgent';
      dueAt?: string;
      assigneeId?: string;
    }
  | {
      kind: 'log_note';
      objectSlug: string;
      recordId: string;
      summary: string;
      bodyText?: string;
    }
  | {
      kind: 'buying_committee_add';
      dealId: string;
      personId: string;
      role?: string;
    }
  | { kind: 'reply'; recipient: string; personId: string; subject: string; text: string };

function readUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!UUID_RE.test(trimmed) || trimmed.toLowerCase() === NIL_UUID) return null;
  return trimmed;
}

function readSlug(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return SLUG_RE.test(trimmed) ? trimmed : null;
}

function readOptionalIso(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function address(value: unknown): string {
  const parsed = classifyReplyRequestSchema.shape.from_email.safeParse(value);
  if (!parsed.success) throw new CrmDomainError(409, 'INVALID_RECIPIENT', 'Review the email address before sending.');
  return parsed.data.toLowerCase();
}

function resolveReplyApproval(
  proposal: Record<string, unknown>,
  payload: Record<string, unknown>,
  edit?: string,
): Extract<ProposalApproval, { kind: 'reply' }> {
  // A visit, simulation or suggestion for manual follow-up is not a request for transactional mail.
  if (payload.unsent_draft || payload.simulated || proposal.kind === 'opt_out_compliance'
    || proposal.intent === 'web_intent_signal' || proposal.intent === 'gtm_router_high_lane') {
    throw new CrmDomainError(409, 'REPLY_NOT_SENDABLE', 'This proposal is for review only.');
  }
  const text = edit ?? proposal.draft_reply_text;
  if (typeof proposal.draft_reply_text !== 'string' || !proposal.draft_reply_text.trim()
    || typeof text !== 'string' || !text.trim()) {
    throw new CrmDomainError(409, 'MISSING_REPLY', 'Review the reply text before sending.');
  }
  const personId = proposal.person_id ?? (proposal.object_slug === 'person' ? proposal.record_id : null);
  if (typeof personId !== 'string' || (proposal.object_slug === 'person' && personId !== proposal.record_id)) {
    throw new CrmDomainError(409, 'RECIPIENT_CHANGED', 'Review the linked contact before sending.');
  }

  const inbound = 'from_email' in payload ? address(payload.from_email) : undefined;
  const direct = 'recipient_email' in payload ? address(payload.recipient_email) : undefined;
  if (inbound && direct && inbound !== direct) {
    throw new CrmDomainError(409, 'RECIPIENT_CONFLICT', 'The proposal contains conflicting email addresses.');
  }
  const qualification = proposal.intent === 'inbound_lead_qualification' && proposal.kind === 'reply_response';
  const recipient = qualification ? direct : inbound;
  if (!recipient || (qualification && (typeof payload.form_slug !== 'string' || !payload.form_slug.trim()))) {
    throw new CrmDomainError(409, 'MISSING_RECIPIENT', 'Review the recipient before approving this reply.');
  }
  const subject = String(proposal.draft_reply_subject || `Re: ${String(proposal.headline)}`);
  return { kind: 'reply', recipient, personId, subject, text };
}

export function resolveProposalApproval(proposal: Record<string, unknown>, edit?: string): ProposalApproval {
  const kind = String(proposal.kind ?? '');
  const payload = (proposal.payload_json ?? {}) as Record<string, unknown>;
  const hasAddress = 'from_email' in payload || 'recipient_email' in payload;
  const hasDraft = proposal.draft_reply_text != null || edit !== undefined;

  if (kind === 'stage_move') {
    const dealId =
      readUuid(payload.deal_id) ??
      readUuid(proposal.deal_id) ??
      (proposal.object_slug === 'deal' ? readUuid(proposal.record_id) : null);
    const stageSlug = readSlug(payload.stage_slug ?? payload.target_stage);
    if (!dealId || !stageSlug) {
      throw new CrmDomainError(
        422,
        'INVALID_PROPOSAL_PAYLOAD',
        'stage_move proposal requires a valid deal_id and target stage_slug.',
      );
    }
    const pipelineSlug = readSlug(payload.pipeline_slug) ?? undefined;
    const expectedStageSlug = readSlug(payload.expected_stage_slug) ?? undefined;
    const expectedUpdatedAt = readOptionalIso(payload.expected_updated_at);
    return {
      kind: 'stage_move',
      dealId,
      stageSlug,
      ...(pipelineSlug ? { pipelineSlug } : {}),
      ...(expectedStageSlug ? { expectedStageSlug } : {}),
      ...(expectedUpdatedAt ? { expectedUpdatedAt } : {}),
    };
  }

  if (kind === 'create_task') {
    const objectSlug = readSlug(payload.object_slug ?? proposal.object_slug);
    const recordId =
      readUuid(payload.record_id) ??
      readUuid(proposal.record_id) ??
      readUuid(payload.deal_id) ??
      readUuid(proposal.deal_id);
    const title = String(payload.title ?? proposal.headline ?? '').trim();
    if (!objectSlug || !recordId || !title) {
      throw new CrmDomainError(
        422,
        'INVALID_PROPOSAL_PAYLOAD',
        'create_task proposal requires object_slug, record_id, and title.',
      );
    }
    const rawPriority = typeof payload.priority === 'string' ? payload.priority.trim() : 'normal';
    const priority = TASK_PRIORITIES.has(rawPriority as 'low' | 'normal' | 'high' | 'urgent')
      ? (rawPriority as 'low' | 'normal' | 'high' | 'urgent')
      : 'normal';
    const dueAt = readOptionalIso(payload.due_at);
    const assigneeId =
      typeof payload.assignee_id === 'string' && payload.assignee_id.trim()
        ? payload.assignee_id.trim()
        : undefined;
    return {
      kind: 'create_task',
      objectSlug,
      recordId,
      title,
      priority,
      ...(dueAt ? { dueAt } : {}),
      ...(assigneeId ? { assigneeId } : {}),
    };
  }

  if (kind === 'log_note') {
    const objectSlug = readSlug(payload.object_slug ?? proposal.object_slug);
    const recordId =
      readUuid(payload.record_id) ??
      readUuid(proposal.record_id) ??
      readUuid(payload.deal_id) ??
      readUuid(proposal.deal_id);
    const summary = String(payload.summary ?? proposal.headline ?? '').trim();
    if (!objectSlug || !recordId || !summary) {
      throw new CrmDomainError(
        422,
        'INVALID_PROPOSAL_PAYLOAD',
        'log_note proposal requires object_slug, record_id, and summary.',
      );
    }
    const rawBody =
      typeof payload.body_text === 'string' && payload.body_text.trim()
        ? payload.body_text.trim()
        : typeof proposal.rationale === 'string' && proposal.rationale.trim()
          ? proposal.rationale.trim()
          : undefined;
    return {
      kind: 'log_note',
      objectSlug,
      recordId,
      summary,
      ...(rawBody ? { bodyText: rawBody } : {}),
    };
  }

  if (kind === 'buying_committee_add') {
    if (hasAddress || hasDraft) {
      return resolveReplyApproval(proposal, payload, edit);
    }
    const dealId =
      readUuid(payload.deal_id) ??
      readUuid(proposal.deal_id) ??
      (proposal.object_slug === 'deal' ? readUuid(proposal.record_id) : null);
    const personId =
      readUuid(payload.person_id) ??
      readUuid(proposal.person_id) ??
      (proposal.object_slug === 'person' ? readUuid(proposal.record_id) : null);
    if (!dealId || !personId) {
      throw new CrmDomainError(
        422,
        'INVALID_PROPOSAL_PAYLOAD',
        'buying_committee_add proposal requires valid deal_id and person_id.',
      );
    }
    const role = typeof payload.role === 'string' && payload.role.trim() ? payload.role.trim().slice(0, 80) : undefined;
    return {
      kind: 'buying_committee_add',
      dealId,
      personId,
      ...(role ? { role } : {}),
    };
  }

  if (kind === 'reply_response') {
    if (
      proposal.intent === 'stale_deal_rescue' &&
      payload.unsent_draft &&
      !hasDraft &&
      !hasAddress &&
      proposal.risk !== 'high'
    ) {
      return { kind: 'review' };
    }
    return resolveReplyApproval(proposal, payload, edit);
  }

  if (kind === 'quote_revision' || kind === 'portal_link_send') {
    if (hasAddress || hasDraft) {
      return resolveReplyApproval(proposal, payload, edit);
    }
    throw new CrmDomainError(
      422,
      'UNSUPPORTED_PROPOSAL_ACTION',
      `Proposal kind '${kind}' has no executable handler without a validated reply draft.`,
    );
  }

  throw new CrmDomainError(
    422,
    'UNSUPPORTED_PROPOSAL_ACTION',
    `Proposal kind '${kind}' cannot be executed via generic approval.`,
  );
}
