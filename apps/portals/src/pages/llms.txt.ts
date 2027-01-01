import type { APIRoute } from 'astro';
import { getCrmApiUrl } from '../lib/portal-client';

function resolvePortalOrigin(request: Request): string {
  const configured = process.env.CRM_PORTALS_URL?.trim() || process.env.PORTALS_URL?.trim();
  if (configured && /^https?:\/\//i.test(configured)) {
    return configured.replace(/\/+$/, '');
  }
  const parsed = new URL(request.url);
  const rawProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  const proto = rawProto === 'https' || rawProto === 'http' ? rawProto : parsed.protocol.replace(/:$/, '');
  const rawHost = (request.headers.get('x-forwarded-host') || request.headers.get('host') || '')
    .split(',')[0]
    ?.trim();
  if (rawHost && /^[A-Za-z0-9._:\-[\]]+$/.test(rawHost)) {
    return `${proto}://${rawHost}`;
  }
  return parsed.origin.replace(/\/+$/, '');
}

export const GET: APIRoute = async ({ request }) => {
  const apiUrl = getCrmApiUrl();
  if (apiUrl) {
    try {
      const res = await fetch(`${apiUrl}/llms.txt`);
      if (res.ok) {
        return new Response(await res.text(), {
          status: 200,
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'cache-control': 'public, max-age=300',
          },
        });
      }
    } catch {
    }
  }

  const portalOrigin = resolvePortalOrigin(request);
  const publicApiUrl = (
    process.env.CRM_PUBLIC_BASE_URL?.trim() ||
    process.env.CRM_PUBLIC_API_URL?.trim() ||
    (apiUrl && !apiUrl.includes('://crm-api') ? apiUrl : '') ||
    'http://127.0.0.1:4201'
  ).replace(/\/+$/, '');
  const appUrl = (
    process.env.CRM_APP_URL?.trim() ||
    process.env.CRM_APP_PUBLIC_URL?.trim() ||
    'http://127.0.0.1:3020'
  ).replace(/\/+$/, '');

  const fallback = [
    '# Archway CRM',
    '',
    '> Agent-first, Apache-2.0 B2B CRM built on Postgres 18 FORCE RLS, Rust crm-kernel, and governed MCP.',
    '',
    '## Discovery',
    `- Agent Card: ${publicApiUrl}/.well-known/agent-card.json`,
    `- OpenAPI 3.1: ${publicApiUrl}/v1/openapi.json`,
    `- MCP Streamable HTTP: ${publicApiUrl}/v1/mcp`,
    `- Workspace UI: ${appUrl}`,
    `- Buyer Portals: ${portalOrigin}`,
    '',
  ].join('\n');

  return new Response(fallback, {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
};
