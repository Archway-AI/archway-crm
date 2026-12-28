import { classifyReplyRequestSchema } from '@archwayai/crm-contracts';
import { CrmDomainError } from '@archwayai/crm-db';

type Approval =
  | { kind: 'review' }
  | { kind: 'action' }
  | { kind: 'reply'; recipient: string; personId: string; subject: string; text: string };

function address(value: unknown): string {
  const parsed = classifyReplyRequestSchema.shape.from_email.safeParse(value);
  if (!parsed.success) throw new CrmDomainError(409, 'INVALID_RECIPIENT', 'Review the email address before sending.');
  return parsed.data.toLowerCase();
}

export function resolveProposalApproval(proposal: Record<string, unknown>, edit?: string): Approval {
  const payload = (proposal.payload_json ?? {}) as Record<string, unknown>;
  const hasAddress = 'from_email' in payload || 'recipient_email' in payload;
  const hasDraft = proposal.draft_reply_text != null || edit !== undefined;
  if (proposal.kind === 'reply_response' && proposal.intent === 'stale_deal_rescue'
    && payload.unsent_draft && !hasDraft && !hasAddress && proposal.risk !== 'high') {
    return { kind: 'review' };
  }
  if (proposal.kind !== 'reply_response' && !hasAddress && !hasDraft) return { kind: 'action' };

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
