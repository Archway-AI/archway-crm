export interface QuotePdfLineItem {
  name: string;
  sku?: string | null;
  quantity: number;
  unit_price_cents: number;
  discount_bps?: number;
  line_total_cents: number;
}

export interface QuotePdfInput {
  quoteTitle: string;
  versionNum: number;
  status: string;
  companyName: string;
  currency: string;
  totalCents: number;
  expiresAt?: string | null;
  lineItems: QuotePdfLineItem[];
}

function pdfEscape(raw: string): string {
  return raw
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function formatCents(cents: number, currency: string): string {
  return `${currency} ${(cents / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * Zero-dependency, clean-room Apache-2.0 PDF 1.4 generator for B2B Versioned Quotes.
 * Produces a standards-compliant single-page PDF with exact integer-cents line items and totals.
 */
export function renderQuotePdfBuffer(input: QuotePdfInput): Uint8Array {
  const lines: string[] = [
    'ARCHWAY CRM — B2B COMMERCIAL QUOTE',
    `${input.quoteTitle} (Version v${input.versionNum} · ${input.status.toUpperCase()})`,
    `Prepared For: ${input.companyName}`,
    input.expiresAt ? `Valid Through: ${input.expiresAt.slice(0, 10)}` : 'Valid Through: 30 Days',
    '----------------------------------------------------------------------',
    'ITEM                                    QTY       UNIT           TOTAL',
    '----------------------------------------------------------------------',
  ];

  for (const li of input.lineItems.slice(0, 28)) {
    const label = (li.sku ? `${li.name} [${li.sku}]` : li.name).slice(0, 38).padEnd(38, ' ');
    const qty = String(li.quantity).padStart(5, ' ');
    const unit = formatCents(li.unit_price_cents, input.currency).padStart(12, ' ');
    const total = formatCents(li.line_total_cents, input.currency).padStart(14, ' ');
    lines.push(`${label} ${qty} ${unit} ${total}`);
  }

  lines.push('----------------------------------------------------------------------');
  lines.push(`TOTAL COMMITMENT: ${formatCents(input.totalCents, input.currency)}`);
  lines.push('');
  lines.push('Generated deterministically by Archway CRM (Apache-2.0).');

  const streamOps: string[] = ['BT', '/F1 10 Tf', '48 750 Td', '15 TL'];
  for (let i = 0; i < lines.length; i++) {
    const txt = pdfEscape(lines[i]!);
    streamOps.push(i === 0 ? `(${txt}) Tj` : `T* (${txt}) Tj`);
  }
  streamOps.push('ET');
  const streamContent = streamOps.join('\n');

  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n',
    `5 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'utf8')} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
  ];

  let out = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, 'utf8'));
    out += obj;
  }
  const xrefPos = Buffer.byteLength(out, 'utf8');
  out += `xref\n0 ${objects.length + 1}\n`;
  out += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    out += `${String(offsets[i]!).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}
