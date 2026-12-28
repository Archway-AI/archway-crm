const MESSAGES = {
  invalid: 'This sign-in link is incomplete. Start again below.',
  expired: 'Your sign-in link expired. Sign in again to continue.',
  refused: 'This account cannot open CRM for this organization. Check your access in Console.',
  token_failed: 'Console could not finish signing you in. Try again in a moment.',
};

export function consoleSignInPrompt(pathname: string, search: string) {
  const params = new URLSearchParams(search);
  const reason = params.get('auth');
  const org = params.get('org_id');
  const message = reason && Object.hasOwn(MESSAGES, reason) ? MESSAGES[reason as keyof typeof MESSAGES] : null;
  for (const key of ['auth', 'code', 'state', 'org_id']) params.delete(key);
  const returnTo = pathname + (params.size ? '?' + params.toString() : '');
  const query = new URLSearchParams({ returnTo });
  if (org) query.set('org_id', org);
  return { href: '/api/auth/sign-in?' + query, message };
}
