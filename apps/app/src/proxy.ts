import type { NextRequest } from 'next/server';
import { consolePageGate } from './lib/sign-in';
import { getCookieNames, readConsoleConfig, readConsoleSessionFromCookie } from './lib/console-session';

// Only Console launch links need this pre-render check. Standalone pages and API requests keep their own auth.
export const config = {
  matcher: [{ source: '/((?!api/|_next/|favicon.ico).*)', has: [{ type: 'query', key: 'org_id' }] }],
};

export async function proxy(request: NextRequest) {
  const cfg = readConsoleConfig();
  if (!cfg) return;
  const page = new URL(cfg.redirectUri);
  page.pathname = request.nextUrl.pathname;
  page.search = request.nextUrl.search;
  const cookie = request.cookies.get(getCookieNames(cfg).sessionCookie);
  const session = await readConsoleSessionFromCookie(cookie?.value, cfg);
  return consolePageGate(page, session?.actor.orgId);
}
