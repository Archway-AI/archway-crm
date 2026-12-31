import { NextRequest } from 'next/server';
import { invalidateServerReadCaches } from '@/lib/crm-api';
import { buildClearStandaloneSessionCookies } from '@/lib/standalone-session';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  invalidateServerReadCaches();
  const headers = new Headers({ 'Cache-Control': 'no-store' });
  for (const cookie of buildClearStandaloneSessionCookies()) {
    headers.append('Set-Cookie', cookie);
  }
  const accept = req.headers.get('accept') ?? '';
  if (accept.includes('application/json') && !accept.includes('text/html')) {
    headers.set('content-type', 'application/json; charset=utf-8');
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
  }
  headers.set('Location', '/sign-in');
  return new Response(null, { status: 303, headers });
}
