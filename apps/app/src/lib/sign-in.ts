import type { VerifiedConsoleActor } from '@archwayai/crm-contracts/server';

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
  const returnTo = crmReturnPath(pathname + (params.size ? '?' + params.toString() : ''));
  const query = new URLSearchParams({ returnTo });
  if (org) query.set('org_id', org);
  return { href: '/api/auth/sign-in?' + query, message };
}

export function crmAccountName(actor: Pick<VerifiedConsoleActor, 'subject' | 'name'>): string {
  const name = actor.name?.replace(/[\p{Cf}\p{Cc}]/gu, '').trim();
  if (!name || name.toLowerCase() === actor.subject.trim().toLowerCase()
    || /^(?:console:|(?:usr|user|actor|acct|sub|org)[_:])\S+$/i.test(name)
    || /^\d+$|^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(name)
    || /^(?=.*[\d_])[a-z\d_-]{24,}$/i.test(name)) return 'Your account';
  return name;
}

export function crmReturnPath(path: string | null): string {
  if (!path || path.length > 1536 || !path.startsWith('/') || /[\\\u0000-\u001f\u007f]/.test(path)) return '/today';
  try {
    const url = new URL(path, 'https://crm.invalid');
    if (url.origin !== 'https://crm.invalid' || url.pathname.startsWith('//') || /%2f|%5c/i.test(url.pathname)
      || url.pathname === '/api' || url.pathname.startsWith('/api/')) return '/today';
    for (const key of ['auth', 'code', 'state', '_rsc']) url.searchParams.delete(key);
    return url.pathname + url.search;
  } catch {
    return '/today';
  }
}

function isSignInPath(path: string): boolean {
  return path === '/sign-in' || path.startsWith('/sign-in/') || path.startsWith('/sign-in?');
}

export function standalonePostSignInPath(pathname: string, search = ''): string {
  const normalizedPath = pathname.trim();
  const query = search ? (search.startsWith('?') ? search : `?${search}`) : '';
  if (!isSignInPath(normalizedPath)) {
    const destination = crmReturnPath(normalizedPath + query);
    return isSignInPath(destination) ? '/today' : destination;
  }
  const next = new URLSearchParams(query).get('next');
  if (!next) return '/today';
  const destination = crmReturnPath(next);
  return isSignInPath(destination) ? '/today' : destination;
}

export function organizationMismatch(): Response {
  return new Response('Choose the requested organization in Console and open CRM again.', {
    status: 403,
    headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

// The link selects a destination, never a tenant. Recheck the verified session on the way back.
export function consolePageGate(page: URL, sessionOrgId?: string): Response | undefined {
  const orgs = page.searchParams.getAll('org_id');
  if (!orgs.length) return;
  const [org] = orgs;
  if (orgs.length !== 1 || !org?.trim() || org.length > 128) {
    return new Response('Open a new organization link from Console.', { status: 400 });
  }
  if (org === sessionOrgId) return;
  if (page.searchParams.get('crm_reauth') === '1') return organizationMismatch();

  const back = new URL(page);
  back.searchParams.set('crm_reauth', '1');
  const returnTo = crmReturnPath(back.pathname + back.search);
  const signIn = new URL('/api/auth/sign-in', page);
  signIn.search = new URLSearchParams({ org_id: org, returnTo }).toString();
  return new Response(null, { status: 302, headers: { Location: signIn.href, 'Cache-Control': 'no-store' } });
}
