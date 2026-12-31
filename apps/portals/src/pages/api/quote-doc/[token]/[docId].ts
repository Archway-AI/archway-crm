import type { APIRoute } from 'astro';
import { getCrmApiUrl } from '../../../../lib/portal-client';

export const GET: APIRoute = async ({ params }) => {
  const token = params.token ?? '';
  const docId = params.docId ?? '';
  const apiUrl = getCrmApiUrl();

  if (apiUrl && token !== 'demo') {
    try {
      const res = await fetch(
        `${apiUrl}/v1/public/quotes/${encodeURIComponent(token)}/documents/${encodeURIComponent(docId)}/download`,
        { signal: AbortSignal.timeout(15_000) },
      );
      if (!res.ok) return new Response('Document unavailable', { status: res.status });
      return new Response(await res.arrayBuffer(), {
        status: 200,
        headers: {
          'content-type': res.headers.get('content-type') ?? 'application/octet-stream',
          'content-disposition': res.headers.get('content-disposition') ?? 'attachment; filename="document.pdf"',
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, no-store',
        },
      });
    } catch {
      return new Response('Document unavailable', { status: 502 });
    }
  }

  if (token === 'demo') {
    const sample = `Archway CRM Demo Shared Deal Document (${docId})\nGenerated for preview verification.\n`;
    return new Response(sample, {
      status: 200,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'content-disposition': `attachment; filename="deal-document-${docId.replace(/[^A-Za-z0-9._-]/g, '_')}.txt"`,
        'x-content-type-options': 'nosniff',
      },
    });
  }

  return new Response('Document not found', { status: 404 });
};
