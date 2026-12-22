import { completeConsolePkceCallback, readConsoleConfig } from '@/lib/console-session';

export async function GET(request: Request) {
  const cfg = readConsoleConfig();
  if (!cfg) {
    return new Response(null, { status: 302, headers: { Location: '/today' } });
  }
  return completeConsolePkceCallback(request, cfg);
}
