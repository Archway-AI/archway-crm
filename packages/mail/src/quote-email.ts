import { formatCanonicalMoney } from '@archwayai/crm-contracts';

export interface QuoteEmailSummary {
  title: string;
  version_num: number | string;
  total_cents?: number | string | null;
  currency?: string | null;
  expires_at?: string | Date | null;
}

export interface QuoteEmailLineItem {
  name: string;
  sku?: string | null;
  quantity: number | string;
  unit_price_cents?: number | string | null;
  discount_bps?: number | string | null;
  line_total_cents?: number | string | null;
  billing_interval?: string | null;
}

export interface QuoteProposalEmailInput {
  quote: QuoteEmailSummary;
  lineItems?: ReadonlyArray<QuoteEmailLineItem>;
  buyerRoomUrl?: string | null;
  pdfUrl?: string | null;
}

export interface RenderedQuoteEmail {
  subject: string;
  text: string;
  html?: string;
}

const MAX_EMAIL_LINE_ITEMS = 15;

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function sanitizeHttpUrl(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || !URL.canParse(trimmed)) return null;
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  return trimmed;
}

function formatMoney(cents: unknown, currency: unknown): string | null {
  if (typeof currency !== 'string' || !currency.trim()) return null;
  if (cents == null || cents === '') return null;
  const numeric = typeof cents === 'bigint' ? cents : Number(cents);
  if (typeof numeric === 'number' && !Number.isFinite(numeric)) return null;
  const formatted = formatCanonicalMoney(numeric, currency.trim().toUpperCase(), {
    symbol: false,
    includeCode: true,
  });
  return formatted || null;
}

function quoteLabel(quote: QuoteEmailSummary): string {
  const price = formatMoney(quote.total_cents, quote.currency);
  return `Quote v${quote.version_num}${price ? ` (${price})` : ''}`;
}

export function buildQuoteProposalEmail(input: QuoteProposalEmailInput): RenderedQuoteEmail {
  const { quote } = input;
  const title = String(quote.title ?? '').trim() || `Quote v${quote.version_num}`;
  const label = quoteLabel(quote);
  const subject = `Quote v${quote.version_num}: ${title}`;
  const buyerRoomUrl = sanitizeHttpUrl(input.buyerRoomUrl);
  const pdfUrl = sanitizeHttpUrl(input.pdfUrl);
  const allItems = (input.lineItems ?? []).filter((item) => item && String(item.name ?? '').trim().length > 0);
  const visibleItems = allItems.slice(0, MAX_EMAIL_LINE_ITEMS);
  const remainingItems = Math.max(0, allItems.length - visibleItems.length);

  if (!buyerRoomUrl && !pdfUrl && visibleItems.length === 0) {
    return {
      subject,
      text: `Please review ${label}. Reply directly to this email to discuss terms.`,
    };
  }

  const textParts: string[] = [`Please review ${label}: ${title}.`];

  if (visibleItems.length > 0) {
    const itemLines = visibleItems.map((item) => {
      const name = String(item.name).trim();
      const qtyNum = Number(item.quantity);
      const qty = Number.isFinite(qtyNum) && qtyNum > 0 ? qtyNum : 1;
      const lineTotal = formatMoney(item.line_total_cents, quote.currency);
      return lineTotal ? `- ${name} (Qty ${qty}): ${lineTotal}` : `- ${name} (Qty ${qty})`;
    });
    if (remainingItems > 0) {
      itemLines.push(`- ...and ${remainingItems} more item(s) in the buyer room`);
    }
    textParts.push(`Line items:\n${itemLines.join('\n')}`);
  }

  const linkLines: string[] = [];
  if (buyerRoomUrl) linkLines.push(`Review & Accept Quote: ${buyerRoomUrl}`);
  if (pdfUrl) linkLines.push(`Download PDF: ${pdfUrl}`);
  if (linkLines.length > 0) {
    textParts.push(linkLines.join('\n'));
  }

  textParts.push('Reply directly to this email to discuss terms.');

  const totalFormatted = formatMoney(quote.total_cents, quote.currency);
  const htmlBlocks: string[] = [
    `<p style="margin:0 0 12px;font-size:15px;line-height:1.5">Please review <strong>${escapeHtml(title)}</strong> (${escapeHtml(label)}).</p>`,
  ];

  if (visibleItems.length > 0) {
    const rowsHtml = visibleItems
      .map((item) => {
        const name = escapeHtml(String(item.name).trim());
        const qtyNum = Number(item.quantity);
        const qty = Number.isFinite(qtyNum) && qtyNum > 0 ? qtyNum : 1;
        const lineTotal = formatMoney(item.line_total_cents, quote.currency);
        return `<tr><td style="padding:6px 8px;border-bottom:1px solid #e7e5e4">${name}</td><td style="padding:6px 8px;border-bottom:1px solid #e7e5e4;text-align:right">${qty}</td><td style="padding:6px 8px;border-bottom:1px solid #e7e5e4;text-align:right">${escapeHtml(lineTotal ?? '')}</td></tr>`;
      })
      .join('');
    const totalRowHtml = totalFormatted
      ? `<tr><td colspan="2" style="padding:8px;font-weight:600">Total</td><td style="padding:8px;text-align:right;font-weight:600">${escapeHtml(totalFormatted)}</td></tr>`
      : '';
    const extraNote =
      remainingItems > 0
        ? `<p style="margin:6px 0 0;font-size:12px;color:#57534e">And ${remainingItems} more item(s) in the buyer room.</p>`
        : '';
    htmlBlocks.push(
      `<table style="width:100%;border-collapse:collapse;margin:12px 0;font-size:13px"><thead><tr><th style="padding:6px 8px;border-bottom:1px solid #d6d3d1;text-align:left">Item</th><th style="padding:6px 8px;border-bottom:1px solid #d6d3d1;text-align:right">Qty</th><th style="padding:6px 8px;border-bottom:1px solid #d6d3d1;text-align:right">Total</th></tr></thead><tbody>${rowsHtml}${totalRowHtml}</tbody></table>${extraNote}`,
    );
  }

  const actionHtml: string[] = [];
  if (buyerRoomUrl) {
    actionHtml.push(
      `<a href="${escapeHtml(buyerRoomUrl)}" style="display:inline-block;padding:10px 18px;background:#1c1917;color:#ffffff;font-size:14px;font-weight:600;text-decoration:none;border-radius:6px;margin-right:10px">Review &amp; Accept Quote</a>`,
    );
  }
  if (pdfUrl) {
    actionHtml.push(
      `<a href="${escapeHtml(pdfUrl)}" style="display:inline-block;padding:10px 16px;border:1px solid #d6d3d1;color:#1c1917;font-size:14px;font-weight:500;text-decoration:none;border-radius:6px">Download PDF</a>`,
    );
  }
  if (actionHtml.length > 0) {
    htmlBlocks.push(`<p style="margin:18px 0">${actionHtml.join('')}</p>`);
  }

  htmlBlocks.push(
    `<p style="margin:12px 0 0;font-size:13px;color:#57534e">Reply directly to this email to discuss terms.</p>`,
  );

  return {
    subject,
    text: textParts.join('\n\n'),
    html: `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1c1917;max-width:600px">${htmlBlocks.join('')}</div>`,
  };
}

export function buildQuoteAcceptedEmail(quote: QuoteEmailSummary, signerName: string): RenderedQuoteEmail {
  const title = String(quote.title ?? '').trim() || `Quote v${quote.version_num}`;
  const label = quoteLabel(quote);
  return {
    subject: `Confirmation: Accepted ${title}`,
    text: `Thank you ${signerName}. Your acceptance of ${label} has been recorded.`,
  };
}
