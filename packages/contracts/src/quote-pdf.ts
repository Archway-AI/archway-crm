import { formatCanonicalMoney } from './money.js';
import {
  formatBillingFrequencyLabel,
  normalizeBillingFrequency,
  summarizeQuoteCommercialTerms,
  type BillingFrequency,
} from './quote-pricing.js';
import faces from './quote-glyphs.js';

export interface QuotePdfLineItem {
  name: string;
  sku?: string | null;
  quantity: number;
  unit_price_cents: number;
  discount_bps?: number;
  line_total_cents: number;
  billing_interval?: string | null;
  billing_frequency?: BillingFrequency | string | null;
}

export interface QuotePdfInput {
  brandName?: string | undefined;
  supportEmail?: string | undefined;
  quoteTitle: string;
  versionNum: number;
  status: string;
  companyName: string;
  currency: string;
  totalCents: number;
  contractTermMonths?: number | null;
  expiresAt?: string | null;
  notes?: string | null;
  lineItems: QuotePdfLineItem[];
}

const WINANSI_SPECIAL_TO_BYTE = new Map<number, number>([
  [0x20ac, 0x80], // €
  [0x201a, 0x82], // ‚
  [0x0192, 0x83], // ƒ
  [0x201e, 0x84], // „
  [0x2026, 0x85], // …
  [0x2020, 0x86], // †
  [0x2021, 0x87], // ‡
  [0x02c6, 0x88], // ˆ
  [0x2030, 0x89], // ‰
  [0x0160, 0x8a], // Š
  [0x2039, 0x8b], // ‹
  [0x0152, 0x8c], // Œ
  [0x017d, 0x8e], // Ž
  [0x2018, 0x91], // ‘
  [0x2019, 0x92], // ’
  [0x201c, 0x93], // “
  [0x201d, 0x94], // ”
  [0x2022, 0x95], // •
  [0x2013, 0x96], // –
  [0x2014, 0x97], // —
  [0x02dc, 0x98], // ˜
  [0x2122, 0x99], // ™
  [0x0161, 0x9a], // š
  [0x203a, 0x9b], // ›
  [0x0153, 0x9c], // œ
  [0x017e, 0x9e], // ž
  [0x0178, 0x9f], // Ÿ
]);

const WINANSI_BYTE_TO_UNICODE = new Map<number, number>(
  Array.from(WINANSI_SPECIAL_TO_BYTE.entries()).map(([cp, byte]) => [byte, cp]),
);

const NON_WINANSI_TRANSLITERATIONS: Record<string, string> = {
  '−': '-',
  '‐': '-',
  '‑': '-',
  '‒': '-',
  '―': '—',
  'Ł': 'L',
  'ł': 'l',
  'Đ': 'D',
  'đ': 'd',
  'Ħ': 'H',
  'ħ': 'h',
  'ı': 'i',
  'İ': 'I',
  'ĸ': 'k',
  'Ŋ': 'N',
  'ŋ': 'n',
  'Ŧ': 'T',
  'ŧ': 't',
  '₹': 'INR ',
  '₩': 'KRW ',
  '₪': 'ILS ',
  '₽': 'RUB ',
  '₺': 'TRY ',
  '₴': 'UAH ',
  '฿': 'THB ',
  '₫': 'VND ',
  '₱': 'PHP ',
};

function unicodeToWinAnsiByte(codePoint: number): number | undefined {
  if (codePoint >= 0x20 && codePoint <= 0x7e) return codePoint;
  if (codePoint >= 0xa0 && codePoint <= 0xff) return codePoint;
  return WINANSI_SPECIAL_TO_BYTE.get(codePoint);
}

interface WinAnsiTransliterationStats {
  bytes: number[];
  unsupportedCount: number;
  unsupportedChars: string[];
}

function transliterateToWinAnsiWithStats(
  raw: string,
  face?: Record<number, { width: number; path: string; unicode?: number }>,
): WinAnsiTransliterationStats {
  const bytes: number[] = [];
  let unsupportedCount = 0;
  const unsupportedChars: string[] = [];

  const pushChar = (ch: string) => {
    const cp = ch.codePointAt(0);
    if (cp === undefined) return;
    if (cp === 0x09 || cp === 0x0a || cp === 0x0d) {
      bytes.push(0x20);
      return;
    }
    const direct = unicodeToWinAnsiByte(cp);
    if (direct !== undefined && (!face || face[direct])) {
      bytes.push(direct);
      return;
    }
    const mapped = NON_WINANSI_TRANSLITERATIONS[ch];
    if (mapped) {
      for (const piece of mapped) {
        const mappedCp = piece.codePointAt(0);
        const mappedByte = mappedCp !== undefined ? unicodeToWinAnsiByte(mappedCp) : undefined;
        if (mappedByte !== undefined && (!face || face[mappedByte])) {
          bytes.push(mappedByte);
        } else if (mappedCp !== undefined && mappedCp >= 0x20 && mappedCp <= 0x7e) {
          bytes.push(mappedCp);
        }
      }
      return;
    }
    const decomposed = ch.normalize('NFKD').replace(/\p{M}+/gu, '');
    let emitted = false;
    for (const piece of decomposed) {
      const pieceCp = piece.codePointAt(0);
      if (pieceCp === undefined) continue;
      const pieceByte = unicodeToWinAnsiByte(pieceCp);
      if (pieceByte !== undefined && (!face || face[pieceByte])) {
        bytes.push(pieceByte);
        emitted = true;
      }
    }
    if (!emitted) {
      unsupportedCount += 1;
      unsupportedChars.push(ch);
      bytes.push(0x3f); // '?'
    }
  };

  for (const ch of raw) {
    pushChar(ch);
  }
  return { bytes, unsupportedCount, unsupportedChars };
}

function transliterateToWinAnsiBytes(
  raw: string,
  face?: Record<number, { width: number; path: string; unicode?: number }>,
): number[] {
  return transliterateToWinAnsiWithStats(raw, face).bytes;
}

export interface UnsupportedPdfCharactersReport {
  hasUnsupported: boolean;
  count: number;
  samples: string[];
}

const MAX_UNSUPPORTED_SAMPLES = 12;

/**
 * Inspects all rendered text fields in a quote PDF input against the exact WinAnsi / NFKD
 * Latin encoder used by the Type3 PDF renderer so callers can surface honest metadata
 * (e.g. `X-Quote-PDF-Charset: winansi`, `X-Quote-PDF-Unsupported-Glyphs: <count>`)
 * instead of silently hiding `?` substitutions for non-Latin scripts (CJK, Arabic, Cyrillic, Hebrew).
 */
export function detectUnsupportedPdfCharacters(input: QuotePdfInput): UnsupportedPdfCharactersReport {
  const regularFace = faces[0];
  const semiboldFace = faces[1];
  const fields: Array<{ text: string; face?: Record<number, { width: number; path: string; unicode?: number }> }> = [
    { text: input.brandName?.trim() || '', face: semiboldFace },
    { text: input.supportEmail?.trim() || '', face: regularFace },
    { text: input.quoteTitle ?? '', face: semiboldFace },
    { text: input.companyName ?? '', face: regularFace },
    { text: input.notes ?? '', face: regularFace },
    ...input.lineItems.map((item) => ({ text: item.name ?? '', face: regularFace })),
  ];

  let count = 0;
  const seenSamples = new Set<string>();
  const samples: string[] = [];

  for (const field of fields) {
    if (!field.text) continue;
    const stats = transliterateToWinAnsiWithStats(field.text, field.face);
    count += stats.unsupportedCount;
    for (const ch of stats.unsupportedChars) {
      if (!seenSamples.has(ch) && samples.length < MAX_UNSUPPORTED_SAMPLES) {
        seenSamples.add(ch);
        samples.push(ch);
      }
    }
  }

  return {
    hasUnsupported: count > 0,
    count,
    samples,
  };
}

function encodePdfBytes(bytes: number[]): string {
  let out = '';
  for (const byte of bytes) {
    if (byte === 0x5c) out += '\\\\';
    else if (byte === 0x28) out += '\\(';
    else if (byte === 0x29) out += '\\)';
    else if (byte >= 0x20 && byte <= 0x7e) out += String.fromCharCode(byte);
    else out += `\\${byte.toString(8).padStart(3, '0')}`;
  }
  return out;
}

function formatCents(cents: number, currency: string): string {
  const code = (currency || 'USD').trim().toUpperCase() || 'USD';
  return formatCanonicalMoney(cents, code, { winAnsiSafe: true });
}

function formatDiscountPct(discountBps: number): string {
  const pct = discountBps / 100;
  return Number.isInteger(pct) ? String(pct) : pct.toFixed(2).replace(/\.?0+$/, '');
}

function wrapWords(value: string, maxChars: number): string[] {
  const paragraphs = value.replace(/\r\n/g, '\n').split('\n');
  const lines: string[] = [];

  for (const rawParagraph of paragraphs) {
    const cleaned = rawParagraph.replace(/[ \t]+/g, ' ').trim();
    if (!cleaned) continue;
    const words = cleaned.split(' ');
    let current = '';

    for (const word of words) {
      if (!current) {
        if (word.length <= maxChars) {
          current = word;
        } else {
          const chars = Array.from(word);
          for (let i = 0; i < chars.length; i += maxChars) {
            const chunk = chars.slice(i, i + maxChars).join('');
            if (i + maxChars < chars.length) lines.push(chunk);
            else current = chunk;
          }
        }
        continue;
      }

      if (current.length + 1 + word.length <= maxChars) {
        current += ' ' + word;
      } else {
        lines.push(current);
        if (word.length <= maxChars) {
          current = word;
        } else {
          current = '';
          const chars = Array.from(word);
          for (let i = 0; i < chars.length; i += maxChars) {
            const chunk = chars.slice(i, i + maxChars).join('');
            if (i + maxChars < chars.length) lines.push(chunk);
            else current = chunk;
          }
        }
      }
    }
    if (current) lines.push(current);
  }

  return lines.length > 0 ? lines : [''];
}

function embedFace(objects: string[], index: number, codes: Set<number>) {
  const face = faces[index];
  if (!face || codes.size === 0) return;
  function stream(data: string) {
    const id = objects.length + 1;
    objects.push(`${id} 0 obj\n<< /Length ${Buffer.byteLength(data)} >>\nstream\n${data}\nendstream\nendobj\n`);
    return `${id} 0 R`;
  }
  const names: string[] = [];
  const mappings: string[] = [];
  const glyphs: string[] = [];
  const widths = Array<number>(256).fill(0);
  const sortedCodes = Array.from(codes).sort((a, b) => a - b);
  for (const code of sortedCodes) {
    const glyph = face[code];
    if (!glyph) continue;
    widths[code] = glyph.width;
    const byteHex = code.toString(16).toUpperCase().padStart(2, '0');
    const unicodePoint = glyph.unicode ?? WINANSI_BYTE_TO_UNICODE.get(code) ?? code;
    const unicodeHex = unicodePoint.toString(16).toUpperCase().padStart(4, '0');
    const glyphName = `uni${unicodeHex}`;
    mappings.push(`<${byteHex}> <${unicodeHex}>`);
    names.push(`${code} /${glyphName}`);
    glyphs.push(`/${glyphName} ${stream(glyph.width + ' 0 d0 ' + glyph.path + ' f')}`);
  }
  const bfcharBlocks: string[] = [];
  for (let i = 0; i < mappings.length; i += 100) {
    const chunk = mappings.slice(i, i + 100);
    bfcharBlocks.push(`${chunk.length} beginbfchar\n${chunk.join('\n')}\nendbfchar`);
  }
  const unicode = stream(`/CIDInit /ProcSet findresource begin
12 dict begin begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /InstrumentSans def /CMapType 2 def
1 begincodespacerange <00> <FF> endcodespacerange
${bfcharBlocks.join('\n')}
endcmap CMapName currentdict /CMap defineresource pop end end`);
  const name = index ? 'InstrumentSans-Semibold' : 'InstrumentSans-Regular';
  objects[index + 2] = `${index + 3} 0 obj
<< /Type /Font /Subtype /Type3 /Name /${name} /BaseFont /${name}
 /FontDescriptor << /Type /FontDescriptor /FontName /${name} /FontWeight ${index ? 600 : 400} /Flags 32 /ItalicAngle 0 >>
 /FontBBox [-500 -500 1800 1300] /FontMatrix [0.001 0 0 0.001 0 0]
 /CharProcs << ${glyphs.join(' ')} >> /Encoding << /Type /Encoding /BaseEncoding /WinAnsiEncoding /Differences [${names.join(' ')}] >>
 /FirstChar 0 /LastChar 255 /Widths [${widths.join(' ')}] /Resources << >> /ToUnicode ${unicode} >>
endobj\n`;
}

// Helvetica widths for digits, punctuation, and labels in right-aligned columns.
function columnWidth(bytes: number[], size: number): number {
  const widths: Record<number, number> = {
    0x20: 278,
    0x2c: 278,
    0x2d: 333,
    0x2e: 278,
    0x51: 778,
    0x74: 278,
    0x79: 500,
    0x55: 722,
    0x6e: 556,
    0x69: 222,
    0x70: 556,
    0x72: 333,
    0x63: 500,
    0x65: 556,
    0x54: 611,
    0x6f: 556,
    0x61: 556,
    0x6c: 222,
    0x4c: 556,
    0x80: 556,
    0xa3: 556,
    0xa5: 556,
  };
  let total = 0;
  for (const b of bytes) {
    total += widths[b] ?? (b >= 0x41 && b <= 0x5a ? 722 : 556);
  }
  return (total * size) / 1000;
}

export interface RenderedQuotePdfWithMeta {
  pdfBytes: Uint8Array;
  charset: 'winansi';
  unsupportedGlyphCount: number;
  unsupportedSamples: string[];
  headers: {
    'X-Quote-PDF-Charset': 'winansi';
    'X-Quote-PDF-Unsupported-Glyphs': string;
  };
}

export function renderQuotePdfWithMeta(input: QuotePdfInput): RenderedQuotePdfWithMeta {
  const report = detectUnsupportedPdfCharacters(input);
  const pdfBytes = renderQuotePdfBuffer(input);
  return {
    pdfBytes,
    charset: 'winansi',
    unsupportedGlyphCount: report.count,
    unsupportedSamples: report.samples,
    headers: {
      'X-Quote-PDF-Charset': 'winansi',
      'X-Quote-PDF-Unsupported-Glyphs': String(report.count),
    },
  };
}

export const renderQuotePdf = renderQuotePdfBuffer;

export function renderQuotePdfBuffer(input: QuotePdfInput): Uint8Array {
  const pages: string[][] = [];
  const used = [new Set<number>(), new Set<number>()] as const;
  let y = 0;
  let tableOpen = false;

  function write(x: number, value: string, size = 10, right = false) {
    const trimmed = value.trim();
    const index = size > 10 ? 1 : 0;
    const face = faces[index];
    const bytes = transliterateToWinAnsiBytes(trimmed, face);
    let width = 0;
    for (const code of bytes) {
      used[index].add(code);
      width += face?.[code]?.width ?? 0;
    }
    const text = encodePdfBytes(bytes);
    const left = right ? x - (face ? (width * size) / 1000 : columnWidth(bytes, size)) : x;
    const color =
      size === 8.625
        ? '0.47 0.44 0.42 rg'
        : size < 10 || (trimmed === 'Help' && y === 752)
          ? '0.34 0.325 0.306 rg'
          : '0.11 0.098 0.09 rg';
    pages[pages.length - 1]!.push(
      `q BT ${color} /${index ? 'F2' : 'F1'} ${size} Tf ${left.toFixed(2)} ${y} Td (${text}) Tj ET Q`,
    );
  }

  let top = 0;
  const brand = input.brandName?.trim() || 'Quote';
  const brandHeader = Array.from(brand).slice(0, 50).join('');
  const support = input.supportEmail?.trim();

  function rule() {
    pages.at(-1)!.push(`0.88 G 0.5 w 40 ${y} m 572 ${y} l S`);
  }

  function finishTable(bottom: number) {
    if (!tableOpen) return;
    tableOpen = false;
    pages.at(-1)!.push(`0.88 G 0.5 w 48 ${top} m 564 ${top} l 572 ${top} 572 ${top - 8} v
      572 ${bottom + 8} l 572 ${bottom} 564 ${bottom} v
      48 ${bottom} l 40 ${bottom} 40 ${bottom + 8} v
      40 ${top - 8} l 40 ${top} 48 ${top} v S`);
  }

  function startPageChrome() {
    pages.push([]);
    y = 752;
    write(40, brandHeader, 10.8);
    if (support && support.length <= 36) write(564, 'Help', 10, true);
    y -= 15;
    rule();
    y -= 28;
  }

  function newTablePage() {
    if (pages.length) finishTable(y + 10);
    startPageChrome();
    y -= 10;
    for (const line of wrapWords(input.quoteTitle, 34)) {
      write(48, line, 17.25);
      y -= 24;
    }
    const currencyDisplay = input.currency === 'USD' ? 'US dollars' : input.currency;
    write(48, `Quote ${input.versionNum} · ${currencyDisplay}`, 9.35);
    y -= 18;
    top = y;
    tableOpen = true;
    y -= 18;
    write(48, 'Item', 8.625);
    write(328, 'Quantity', 8.625, true);
    write(436, 'Unit price', 8.625, true);
    write(564, 'Total', 8.625, true);
    y -= 12;
    rule();
    y -= 20;
  }

  newTablePage();
  for (const item of input.lineItems) {
    const freq = normalizeBillingFrequency(item.billing_frequency ?? item.billing_interval);
    const freqTitle = formatBillingFrequencyLabel(freq, 'title');
    const freqShort = formatBillingFrequencyLabel(freq, 'short');
    const isRecurring = freq === 'monthly' || freq === 'annual';
    const priceSuffix = isRecurring ? ` ${freqShort}` : '';
    const lines = wrapWords(item.name, 26);
    if (item.discount_bps && item.discount_bps > 0) {
      lines.push(`${formatDiscountPct(item.discount_bps)}% discount`);
    }
    lines.push(isRecurring ? `${freqTitle} (${freqShort})` : freqTitle);
    if (y < 125 + lines.length * 14 && y < top - 50) newTablePage();
    else if (y < top - 50) {
      y += 20;
      rule();
      y -= 20;
    }
    write(328, String(item.quantity), 10, true);
    write(436, `${formatCents(item.unit_price_cents, input.currency)}${priceSuffix}`, 10, true);
    write(564, `${formatCents(item.line_total_cents, input.currency)}${priceSuffix}`, 10, true);
    for (const line of lines) {
      if (y < 125) newTablePage();
      write(48, line);
      y -= 14;
    }
    y -= 16;
  }
  finishTable(y + 20);

  const grossSubtotalCents = input.lineItems.reduce(
    (sum, item) => sum + Math.round(item.quantity * item.unit_price_cents),
    0,
  );
  const totalDiscountCents = Math.max(0, grossSubtotalCents - input.totalCents);
  const hasDiscounts =
    totalDiscountCents > 0 || input.lineItems.some((item) => (item.discount_bps ?? 0) > 0);
  const commercial = summarizeQuoteCommercialTerms(input.lineItems, {
    contractTermMonths: input.contractTermMonths,
  });
  const commercialRows: Array<[string, string]> = [];
  if (commercial.has_recurring) {
    if (commercial.one_time_total_cents > 0) {
      commercialRows.push(['One-time', formatCents(commercial.one_time_total_cents, input.currency)]);
    }
    if (commercial.monthly_recurring_cents > 0) {
      commercialRows.push([
        'Monthly recurring',
        `${formatCents(commercial.monthly_recurring_cents, input.currency)} /mo`,
      ]);
    }
    if (commercial.annual_recurring_cents > 0) {
      commercialRows.push([
        'Annual recurring',
        `${formatCents(commercial.annual_recurring_cents, input.currency)} /yr`,
      ]);
    }
    commercialRows.push(['Due initially', formatCents(commercial.initial_due_cents, input.currency)]);
    if (commercial.contract_term_months !== null) {
      const termUnit = commercial.contract_term_months === 1 ? '1 mo' : `${commercial.contract_term_months} mo`;
      commercialRows.push([
        `Total contract value (${termUnit})`,
        formatCents(commercial.total_contract_value_cents, input.currency),
      ]);
    }
  }

  const summaryHeight = (hasDiscounts ? 66 : 36) + commercialRows.length * 15;
  if (y - summaryHeight < 60) {
    startPageChrome();
  }

  if (hasDiscounts) {
    y -= 10;
    write(436, 'Subtotal', 9.5, true);
    write(564, formatCents(grossSubtotalCents, input.currency), 9.5, true);
    y -= 15;
    write(436, 'Total discounts', 9.5, true);
    write(564, formatCents(-totalDiscountCents, input.currency), 9.5, true);
    y -= 18;
  } else {
    y -= 12;
  }
  if (commercialRows.length > 0) {
    for (const [label, value] of commercialRows) {
      write(436, label, 9.5, true);
      write(564, value, 9.5, true);
      y -= 15;
    }
    y -= 4;
  }
  write(564, 'Total  ' + formatCents(input.totalCents, input.currency), 17.25, true);

  if (input.notes?.trim()) {
    y -= 22;
    if (y < 56) startPageChrome();
    write(48, 'Notes', 9.35);
    y -= 14;
    for (const line of wrapWords(input.notes, 76)) {
      if (y < 36) startPageChrome();
      write(48, line, 9.35);
      y -= 14;
    }
  }

  y -= 16;
  const expiry = input.expiresAt?.slice(0, 10);
  const valid =
    expiry && !Number.isNaN(Date.parse(expiry))
      ? new Date(expiry).toLocaleDateString('en-GB', {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
          timeZone: 'UTC',
        })
      : expiry;

  const details = [
    'Quote ' + input.versionNum,
    input.status !== 'sent' && input.status.replace(/[_-]/g, ' ').replace(/^./, (c) => c.toUpperCase()),
    input.companyName,
    valid && 'Valid through ' + valid,
  ];
  const detailLine = details.filter(Boolean).join(' · ');
  const footerLine = support ? `${brand}. Need help? ${support}` : brand;

  for (const text of [detailLine, footerLine]) {
    for (const line of wrapWords(text, 76)) {
      y -= 14;
      if (y < 28) {
        startPageChrome();
      }
      write(48, line, 9.35);
    }
    y -= 12;
    if (y > 28 && text === detailLine) rule();
  }

  const kids = pages.map((_, i) => `${5 + 2 * i} 0 R`).join(' ');
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    `2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>\nendobj\n`,
    '3 0 obj\n<< /Type /Font /Subtype /Type1 /Encoding /WinAnsiEncoding /BaseFont /Helvetica >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /Encoding /WinAnsiEncoding /BaseFont /Helvetica-Bold >>\nendobj\n',
  ];
  for (const page of pages) {
    const id = objects.length + 1;
    const stream = page.join('\n');
    objects.push(
      `${id} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${id + 1} 0 R >>\nendobj\n`,
      `${id + 1} 0 obj\n<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream\nendobj\n`,
    );
  }

  used.forEach((codes, index) => embedFace(objects, index, codes));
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
