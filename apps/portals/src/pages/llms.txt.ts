import type { APIRoute } from 'astro';
import { getCrmApiUrl } from '../lib/portal-client';

export const GET: APIRoute = async () => {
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
      // Fall through to concise discovery summary if upstream is momentarily unreachable
    }
  }

  const fallback = [
    '# Archway CRM',
    '',
    '> Agent-first, Apache-2.0 B2B CRM built on Postgres 18 FORCE RLS, Rust crm-kernel, and governed MCP.',
    '',
    '## Discovery',
    '- Agent Card: https://api.crm.archwayai.com/.well-known/agent-card.json',
    '- OpenAPI 3.1: https://api.crm.archwayai.com/v1/openapi.json',
    '- MCP Streamable HTTP: https://api.crm.archwayai.com/v1/mcp',
    '- Workspace UI: https://crm.archwayai.com',
    '- Buyer Portals: https://portals.crm.archwayai.com',
    '',
  ].join('\n');

  return new Response(fallback, {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
};
