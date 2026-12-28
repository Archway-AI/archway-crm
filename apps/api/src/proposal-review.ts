import { createHash } from 'node:crypto';

export function replyApproval(orgId: string, proposalId: string, recipient: string, subject: string, text: string) {
  const input = { recipient_email: recipient || null, reply_subject: subject, reply_text: text };
  const revision = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  return { input, idempotencyKey: `crm_prop_decide_${orgId}_${proposalId}_${revision}` };
}
