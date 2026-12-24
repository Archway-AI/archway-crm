import type { APIRoute } from 'astro';

export const GET: APIRoute = () =>
  new Response(
    JSON.stringify({
      ok: true,
      service: 'archway-crm-portals',
      version: '2.4.0',
      apiConfigured: Boolean(process.env.CRM_API_URL),
    }),
    {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    },
  );
