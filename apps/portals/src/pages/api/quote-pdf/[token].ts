import type { APIRoute } from 'astro';
import { fetchPublicQuote, getCrmApiUrl } from '../../../lib/portal-client';

import { renderQuotePdfBuffer } from '@archwayai/crm-contracts/server';

export const GET: APIRoute = async ({ params }) => {
  const token = params.token ?? '';
  const apiUrl = getCrmApiUrl();
  if (apiUrl && token !== 'demo') {
    try {
      const res = await fetch(`${apiUrl}/v1/public/quotes/${encodeURIComponent(token)}/pdf`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) return new Response('Quote PDF unavailable', { status: res.status });
      return new Response(await res.arrayBuffer(), {
        status: 200,
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': res.headers.get('content-disposition') ?? 'inline; filename="quote.pdf"',
        },
      });
    } catch {
      return new Response('Quote PDF unavailable', { status: 502 });
    }
  }

  const loaded = await fetchPublicQuote(token);
  if (!loaded.ok) return new Response('Not found', { status: 404 });
  const { quote, company, line_items } = loaded.data;
  const bytes = renderQuotePdfBuffer({
    brandName: loaded.data.branding?.brand_name,
    supportEmail: loaded.data.branding?.support_email,
    quoteTitle: quote.title,
    versionNum: quote.version_num,
    status: 'Sample quote',
    companyName: company?.name ?? '',
    currency: quote.currency,
    totalCents: quote.total_cents,
    expiresAt: quote.expires_at,
    lineItems: line_items,
  });
  return new Response(Buffer.from(bytes), {
    status: 200,
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': `inline; filename="quote-v${loaded.data.quote.version_num}.pdf"`,
    },
  });
};
