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
