import { NextRequest, NextResponse } from 'next/server';
import { invalidateServerReadCaches } from '@/lib/crm-api';
import {
  deriveStandaloneSessionKey,
  isSecureStandaloneRequest,
  sealStandaloneSessionCookie,
  type StandaloneUserRole,
} from '@/lib/standalone-session';

export const dynamic = 'force-dynamic';

interface UpstreamAuthSuccess {
  ok?: boolean;
  token?: string;
  user?: {
    id: string;
    org_id: string;
    email: string;
    display_name: string;
    role: StandaloneUserRole;
  };
  error?: { code?: string; message?: string };
}

export async function POST(req: NextRequest) {
  const baseUrl = (process.env.CRM_API_URL ?? '').trim().replace(/\/+$/, '');
  const orgId = (process.env.ARCHWAY_CRM_ORG_ID ?? 'org_demo').trim() || 'org_demo';
  if (!baseUrl) {
    return NextResponse.json(
      { ok: false, error: { code: 'STANDALONE_AUTH_UNAVAILABLE', message: 'CRM_API_URL is not configured.' } },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  if (!deriveStandaloneSessionKey()) {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: 'SESSION_SECRET_MISSING',
          message: 'Configure ARCHWAY_CRM_SESSION_SECRET (or a strong ARCHWAY_CRM_TOKEN) before signing in.',
        },
      },
      { status: 500, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  let bodyText: string;
  try {
    bodyText = await req.text();
  } catch {
    return NextResponse.json(
      { ok: false, error: { code: 'INVALID_REQUEST', message: 'Invalid request body.' } },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  try {
    const upstream = await fetch(`${baseUrl}/v1/auth/standalone/setup`, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'content-type': 'application/json',
        'x-archway-org-id': orgId,
      },
      body: bodyText,
    });
    const json = (await upstream.json().catch(() => null)) as UpstreamAuthSuccess | null;
    if (!upstream.ok || !json?.ok || !json.token || !json.user) {
      return NextResponse.json(
        json ?? { ok: false, error: { code: 'SETUP_FAILED', message: 'Could not create admin account.' } },
        { status: upstream.status || 502, headers: { 'Cache-Control': 'no-store' } },
      );
    }

    const secure = isSecureStandaloneRequest({
      url: req.url,
      forwardedProto: req.headers.get('x-forwarded-proto'),
    });
    const sealed = sealStandaloneSessionCookie(
      {
        token: json.token,
        user: {
          id: json.user.id,
          orgId: json.user.org_id,
          email: json.user.email,
          name: json.user.display_name,
          role: json.user.role,
        },
        expiresAtMs: Date.now() + 24 * 60 * 60 * 1000,
      },
      { secure },
    );

    invalidateServerReadCaches();
    return NextResponse.json(
      { ok: true, user: json.user },
      {
        status: 201,
        headers: {
          'Cache-Control': 'no-store',
          'Set-Cookie': sealed.setCookieHeader,
        },
      },
    );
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
