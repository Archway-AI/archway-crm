import { cookies } from 'next/headers';
import { afterConsoleCallback } from '@/lib/organization-arrival';
import { completeConsolePkceCallback, getCookieNames, readConsoleConfig } from '@/lib/console-session';

export async function GET(request: Request) {
  const cfg = readConsoleConfig();
  if (!cfg) {
    return new Response(null, { status: 302, headers: { Location: '/today' } });
  }
  const response = await completeConsolePkceCallback(request, cfg);
  const couldOpenWorkspace = process.env.ARCHWAY_CRM_ALLOW_STANDALONE_FALLBACK === '1'
    || (await cookies()).has(getCookieNames(cfg).sessionCookie);
  return afterConsoleCallback(response, cfg.consoleUrl, couldOpenWorkspace);
}
