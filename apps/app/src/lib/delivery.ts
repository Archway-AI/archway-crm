export const unconfirmedEmail = 'We did not get a confirmation. The email may have been sent. Look in History before you send it again.';

export function deliveryError(status: number, message?: string) {
  return [400, 401, 403, 404, 422].includes(status) && message
    ? message
    : unconfirmedEmail;
}

export function emailFailure(response: Response, reply: {
  ok?: boolean; providerMessageId?: string; activity?: unknown; error?: { message?: string };
}) {
  const identified = typeof reply.providerMessageId === 'string' && reply.providerMessageId.trim();
  const logged = reply.activity && typeof reply.activity === 'object' && 'id' in reply.activity && reply.activity.id;
  if (response.ok && reply.ok === true && (identified || logged)) return null;
  return deliveryError(response.status, reply.error?.message);
}

export function sequenceAdvanceHold(
  status: string,
  sender: string | undefined,
  step: { requires_approval?: boolean } | undefined,
) {
  if (status !== 'active') return 'This enrollment is not active.';
  if (!step) return 'Next step unavailable. Refresh people to check the sequence.';
  if (step.requires_approval) return 'Waiting for approval. This screen cannot approve the email.';
  if (!sender?.trim()) return 'Sender unknown. Scheduled emails can still go out. Pause to hold this sequence or refresh people to check the mailbox.';
  return null;
}

// A different sender or proposal can still enroll the same person twice.
export function enrollmentKey(personId: string, slug: string) {
  return JSON.stringify([personId, slug.trim()]);
}

export function enrollmentOutcome(status: number, reply: {
  ok?: boolean; run?: { id?: unknown }; error?: { message?: unknown };
} | null) {
  const id = reply?.run?.id;
  if (status >= 200 && status < 300 && reply?.ok === true && typeof id === 'string' && id.trim()) {
    return { kind: 'confirmed' } as const;
  }
  const message = reply?.error?.message;
  if ([400, 401, 403, 404, 409, 422, 429].includes(status) && !reply?.ok && !id &&
      typeof message === 'string' && message.trim()) {
    return { kind: 'rejected', message } as const;
  }
  return { kind: 'uncertain' } as const;
}
