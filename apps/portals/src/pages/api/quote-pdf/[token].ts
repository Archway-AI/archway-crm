import type { APIRoute } from 'astro';
import { fetchPublicQuote, getCrmApiUrl } from '../../../lib/portal-client';

function buildMinimalDemoPdf(title: string, company: string, totalDollars: string): Uint8Array {
  const esc = (s: string) => s.replace(/[^\x20-\x7e]/g, ' ').replace(/[()\\]/g, '\\$&');
  const stream = `BT /F1 11 Tf 48 750 Td 16 TL (${esc('ARCHWAY CRM - B2B QUOTE')}) Tj T* (${esc(title)}) Tj T* (${esc('Company: ' + company)}) Tj T* (${esc('Total: ' + totalDollars)}) Tj ET`;
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj\n`,
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const o of objs) { offsets.push(Buffer.byteLength(out, 'utf8')); out += o; }
  const xref = Buffer.byteLength(out, 'utf8');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) out += `${String(offsets[i]!).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}

export const GET: APIRoute = async ({ params }) => {
  const token = params.token ?? '';
  const apiUrl = getCrmApiUrl();
  if (apiUrl && token !== 'demo') {
    const res = await fetch(`${apiUrl}/v1/public/quotes/${encodeURIComponent(token)}/pdf`);
    if (!res.ok) return new Response('Quote PDF unavailable', { status: res.status });
    return new Response(await res.arrayBuffer(), {
      status: 200,
      headers: {
        'content-type': 'application/pdf',
        'content-disposition': res.headers.get('content-disposition') ?? 'inline; filename="quote.pdf"',
      },
    });
  }

  const loaded = await fetchPublicQuote(token);
  if (!loaded.ok) return new Response('Not found', { status: 404 });
  const bytes = buildMinimalDemoPdf(
    loaded.data.quote.title,
    loaded.data.company?.name ?? 'Valued Partner',
    `${loaded.data.quote.currency} ${(loaded.data.quote.total_cents / 100).toFixed(2)}`,
  );
  return new Response(Buffer.from(bytes), {
    status: 200,
    headers: {
      'content-type': 'application/pdf',
      'content-disposition': `inline; filename="quote-v${loaded.data.quote.version_num}.pdf"`,
    },
  });
};
