import faces from './quote-glyphs.js';

export interface QuotePdfLineItem {
  name: string;
  sku?: string | null;
  quantity: number;
  unit_price_cents: number;
  discount_bps?: number;
  line_total_cents: number;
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
  return `${currency === 'USD' ? '$' : currency+' '}${(cents / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function embedFace(objects: string[], index: number, codes: Set<number>) {
  const face = faces[index];
  if (!face) return;
  function stream(data: string) {
    const id = objects.length + 1;
    objects.push(`${id} 0 obj\n<< /Length ${Buffer.byteLength(data)} >>\nstream\n${data}\nendstream\nendobj\n`);
    return `${id} 0 R`;
  }
  const names = [], mappings = [], glyphs = [];
  const widths = Array<number>(184).fill(0);
  for (const code of codes) {
    const {width, path} = face[code]!;
    widths[code] = width;
    const hex = code.toString(16).toUpperCase();
    mappings.push(`<${hex}> <00${hex}>`);
    names.push(`${code} /uni00${hex}`);
    glyphs.push(`/uni00${hex} ${stream(width + ' 0 d0 ' + path + ' f')}`);
  }
  const unicode = stream(`/CIDInit /ProcSet findresource begin
12 dict begin begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /InstrumentSans def /CMapType 2 def
1 begincodespacerange <00> <FF> endcodespacerange
${codes.size} beginbfchar
${mappings.join('\n')}
endbfchar endcmap CMapName currentdict /CMap defineresource pop end end`);
  const name = index ? 'InstrumentSans-Semibold' : 'InstrumentSans-Regular';
  objects[index + 2] = `${index + 3} 0 obj
<< /Type /Font /Subtype /Type3 /Name /${name} /BaseFont /${name}
 /FontDescriptor << /Type /FontDescriptor /FontName /${name} /FontWeight ${index ? 600 : 400} /Flags 32 /ItalicAngle 0 >>
 /FontBBox [-500 -500 1800 1300] /FontMatrix [0.001 0 0 0.001 0 0]
 /CharProcs << ${glyphs.join(' ')} >> /Encoding << /Type /Encoding /Differences [${names.join(' ')}] >>
 /FirstChar 0 /LastChar 183 /Widths [${widths.join(' ')}] /Resources << >> /ToUnicode ${unicode} >>
endobj\n`;
}

// Helvetica widths for the digits, punctuation and labels in right-aligned columns.
function columnWidth(value:string, size:number) {
  const widths: Record<string,number> = {
    ' ':278, ',':278, '.':278, Q:778, t:278, y:500, U:722, n:556, i:222, p:556,
    r:333, c:500, e:556, T:611, o:556, a:556, l:222, L:556,
  };
  return Array.from(value).reduce((width,char)=>width+(widths[char] ?? (/[A-Z]/.test(char)?722:556)),0)*size/1000;
}
export function renderQuotePdfBuffer(input: QuotePdfInput): Uint8Array {
  const pages: string[][] = [];
  const used = [new Set<number>(), new Set<number>()] as const;
  const wrap = (value: string, width: number) => value.replace(/\s+/g, ' ').match(new RegExp('.{1,' + width + '}(?:\\s|$)|.{1,' + width + '}', 'g')) ?? [''];
  let y = 0;
  function write(x: number, value: string, size = 10, right = false) {
    const text = value.trim().split('·').map(pdfEscape).join('\\267');
    const index = size > 10 ? 1 : 0;
    const face = faces[index];
    let width = 0;
    for (const char of value.trim()) {
      const point = char.charCodeAt(0);
      const code = point === 183 || (point >= 32 && point <= 126) ? point : 32;
      used[index].add(code);
      width += face?.[code]?.width ?? 0;
    }
    const left = right ? x - (face ? width * size / 1000 : columnWidth(value.trim(), size)) : x;
    pages[pages.length - 1]!.push(`q BT ${size === 8.625 ? '0.47 0.44 0.42 rg' : size < 10 || (value === 'Help' && y === 752) ? '0.34 0.325 0.306 rg' : '0.11 0.098 0.09 rg'} /${size>10?'F2':'F1'} ${size} Tf ${left.toFixed(2)} ${y} Td (${text}) Tj ET Q`);
  }
  let top = 0;
  const brand = input.brandName?.trim() || 'Quote';
  const support = input.supportEmail?.trim();
  function rule() {
    pages.at(-1)!.push(`0.88 G 0.5 w 40 ${y} m 572 ${y} l S`);
  }
  function finishTable(bottom: number) {
    pages.at(-1)!.push(`0.88 G 0.5 w 48 ${top} m 564 ${top} l 572 ${top} 572 ${top-8} v
      572 ${bottom+8} l 572 ${bottom} 564 ${bottom} v
      48 ${bottom} l 40 ${bottom} 40 ${bottom+8} v
      40 ${top-8} l 40 ${top} 48 ${top} v S`);
  }
  function newPage() {
    if (pages.length) finishTable(y + 10);
    pages.push([]);
    y = 752;
    write(40, brand.slice(0, 50), 10.8);
    if (support && support.length <= 36) write(564, 'Help', 10, true);
    y -= 15;
    rule();
    y -= 38;
    for (const line of wrap(input.quoteTitle, 34)) {
      write(48, line, 17.25);
      y -= 24;
    }
    write(48,'Quote '+input.versionNum+' · '+(input.currency==='USD'?'US dollars':input.currency), 9.35);
    y -= 18;
    top = y;
    y -= 18;
    write(48, 'Item', 8.625);
    write(328, 'Quantity', 8.625, true);
    write(436, 'Unit price', 8.625, true);
    write(564, 'Total', 8.625, true);
    y -= 12;
    rule();
    y -= 20;
  }

  newPage();
  for (const item of input.lineItems) {
    const lines = wrap(item.name, 23);
    if (item.discount_bps) lines.push((item.discount_bps / 100) + '% discount');
    if (y < 125 + lines.length * 14 && y < top - 50) newPage();
    else if (y < top - 50) { y += 20; rule(); y -= 20; }
    write(328, String(item.quantity), 10, true);
    write(436, formatCents(item.unit_price_cents, input.currency), 10, true);
    write(564, formatCents(item.line_total_cents, input.currency), 10, true);
    for (const line of lines) {
      if (y < 125) newPage();
      write(48, line);
      y -= 14;
    }
    y -= 16;
  }
  finishTable(y + 20);
  y -= 12;
  write(564, 'Total  ' + formatCents(input.totalCents, input.currency), 17.25, true);

  y -= 16;
  const expiry = input.expiresAt?.slice(0, 10);
  const valid = expiry && !Number.isNaN(Date.parse(expiry))
    ? new Date(expiry).toLocaleDateString('en-GB', {day:'numeric', month:'short', year:'numeric', timeZone:'UTC'})
    : expiry;

  const details = ['Quote ' + input.versionNum, input.status !== 'sent' && input.status.replace(/[_-]/g, ' ').replace(/^./, c => c.toUpperCase()), input.companyName, valid && 'Valid through ' + valid];
  for (const text of [details.filter(Boolean).join(' · '), support ? brand + '. Need help? ' + support : brand]) {
    for (const line of wrap(text, 76)) {
      y -= 14;
      if (y < 28) { pages.push([]); y = 736; }
      write(48, line, 9.35);
    }
    y -= 12;
    if (y > 28 && text === details.filter(Boolean).join(' · ')) rule();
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
