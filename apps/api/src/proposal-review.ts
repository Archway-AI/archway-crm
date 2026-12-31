import { createHash } from 'node:crypto';

interface ProposalReview {
  orgId: string;
  proposalId: string;
  kind: string;
  intent: string;
  reply?: { recipient: string; personId: string; sender: string; subject: string; text: string };
}

/** Keep retries stable for one reviewed delivery without sending mail content to the ledger. */
export function proposalReview({ orgId, proposalId, kind, intent, reply }: ProposalReview) {
  const delivery = reply ? {
    recipient_email: reply.recipient,
    person_id: reply.personId,
    sender_email: reply.sender,
    content_sha256: createHash('sha256').update(JSON.stringify([reply.subject, reply.text])).digest('hex'),
  } : null;
  const input = { proposal_id: proposalId, kind, intent, ...delivery };
  const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  return { input, idempotencyKey: `crm_prop_decide_${orgId}_${fingerprint}` };
}
