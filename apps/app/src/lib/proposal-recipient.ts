import { classifyReplyRequestSchema, decideAgentProposalRequestSchema } from '@archwayai/crm-contracts';

type ProposalReview =
  | { kind: 'action' | 'review' }
  | { kind: 'blocked'; message: string }
  | { kind: 'reply'; recipient: string; name: string; subject: string; body: string };

function address(value: unknown) {
  const parsed = classifyReplyRequestSchema.shape.from_email.safeParse(value);
  return parsed.success ? parsed.data.toLowerCase() : null;
}

// Mirror apps/api/src/proposal-reply.ts for the preview. The API checks the stored proposal again at approval.
export function proposalRecipient(proposal: Record<string, unknown>): ProposalReview {
  const payload = (proposal.payload_json ?? {}) as Record<string, unknown>;
  if (typeof payload !== 'object' || Array.isArray(payload)) {
    return { kind: 'blocked', message: 'Review the proposal details before approving.' };
  }
  const hasAddress = 'from_email' in payload || 'recipient_email' in payload;
  const draft = proposal.draft_reply_text;
  if (proposal.kind === 'reply_response' && proposal.intent === 'stale_deal_rescue'
    && payload.unsent_draft && draft == null && !hasAddress && proposal.risk !== 'high') {
    return { kind: 'review' };
  }
  if (proposal.kind !== 'reply_response' && !hasAddress && draft == null) return { kind: 'action' };
  if (payload.unsent_draft || payload.simulated || proposal.kind === 'opt_out_compliance'
    || proposal.intent === 'web_intent_signal' || proposal.intent === 'gtm_router_high_lane') {
    return { kind: 'blocked', message: 'This proposal is for review only.' };
  }
  if (typeof draft !== 'string' || !draft.trim()) {
    return { kind: 'blocked', message: 'Review the reply text before sending.' };
  }
  const personId = proposal.person_id ?? (proposal.object_slug === 'person' ? proposal.record_id : null);
  if (typeof personId !== 'string' || (proposal.object_slug === 'person' && personId !== proposal.record_id)) {
    return { kind: 'blocked', message: 'Review the linked contact before sending.' };
  }
  const inbound = 'from_email' in payload ? address(payload.from_email) : undefined;
  const direct = 'recipient_email' in payload ? address(payload.recipient_email) : undefined;
  if (inbound === null || direct === null) {
    return { kind: 'blocked', message: 'Review the email address before sending.' };
  }
  if (inbound && direct && inbound !== direct) {
    return { kind: 'blocked', message: 'The proposal contains conflicting email addresses.' };
  }
  const qualification = proposal.kind === 'reply_response' && proposal.intent === 'inbound_lead_qualification';
  const cadenceSend = proposal.kind === 'cadence_send';
  const recipient = qualification || cadenceSend ? direct : inbound;
  if (!recipient || (qualification && (typeof payload.form_slug !== 'string' || !payload.form_slug.trim()))) {
    return { kind: 'blocked', message: 'Review the recipient before approving this reply.' };
  }
  const name = (!qualification && !cadenceSend && payload.from_name) || (address(proposal.person_email) === recipient && proposal.person_name);
  return {
    kind: 'reply', recipient, name: String(name || recipient),
    subject: String(proposal.draft_reply_subject || 'Re: ' + proposal.headline), body: draft,
  };
}

export function proposalApprovalBody(review: ProposalReview, edit?: { subject: string; body: string }) {
  if (review.kind === 'blocked' || (edit && (review.kind !== 'reply' || !edit.body.trim()))) return null;
  const result = decideAgentProposalRequestSchema.safeParse({
    decision: 'approve',
    ...(review.kind === 'reply' ? { expected_recipient: review.recipient } : {}),
    ...(edit ? { edited_reply_subject: edit.subject, edited_reply_text: edit.body } : {}),
  });
  return result.success ? result.data : null;
}

// A suggested sequence starts separate outreach. A held or ambiguous reply cannot authorize it.
export function canEnrollProposal(proposal: Record<string, unknown>, deliveryUncertain: boolean): boolean {
  if (deliveryUncertain || typeof proposal.person_id !== 'string' || !proposal.person_id.trim() ||
      proposal.kind === 'opt_out_compliance' || proposal.ledger_action_id || proposal.approval_url ||
      (proposal.status != null && proposal.status !== 'pending')) return false;
  const review = proposalRecipient(proposal);
  return review.kind === 'reply' &&
    (proposal.person_email == null || address(proposal.person_email) === review.recipient);
}
