import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

export async function GET() {
  const baseUrl = (process.env.CRM_API_URL ?? '').trim().replace(/\/+$/, '');
  const orgId = (process.env.ARCHWAY_CRM_ORG_ID ?? 'org_demo').trim() || 'org_demo';
  if (!baseUrl) {
    return NextResponse.json(
      { ok: true, enabled: false, setup_required: false, org_id: 'preview' },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  try {
    const upstream = await fetch(`${baseUrl}/v1/auth/standalone/status`, {
      cache: 'no-store',
      headers: { 'x-archway-org-id': orgId },
    });
    const text = await upstream.text();
    return new NextResponse(text, {
      status: upstream.status,
      headers: {
        'content-type': upstream.headers.get('content-type') ?? 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  } catch {
    return NextResponse.json(
      {
        ok: false,
        error: { code: 'UPSTREAM_UNAVAILABLE', message: 'CRM API is unreachable. Check your server and try again.' },
      },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
