const MAX_MIME_DEPTH = 10;
const MAX_BODY_CHARS = 16_000;

const BASE64_TABLE = new Int8Array(128).fill(-1);
for (let i = 0; i < 26; i++) {
  BASE64_TABLE[65 + i] = i; // A-Z
  BASE64_TABLE[97 + i] = 26 + i; // a-z
}
for (let i = 0; i < 10; i++) {
  BASE64_TABLE[48 + i] = 52 + i; // 0-9
}
BASE64_TABLE[43] = 62; // +
BASE64_TABLE[47] = 63; // /

const CHARSET_ALIASES: Record<string, string> = {
  utf8: 'utf-8',
  'utf-8': 'utf-8',
  ascii: 'utf-8',
  'us-ascii': 'utf-8',
  'ansi_x3.4-1968': 'utf-8',
  latin1: 'iso-8859-1',
  'latin-1': 'iso-8859-1',
  iso88591: 'iso-8859-1',
  'iso8859-1': 'iso-8859-1',
  'iso_8859-1': 'iso-8859-1',
  'iso-8859-1': 'iso-8859-1',
  cp1252: 'windows-1252',
  win1252: 'windows-1252',
  'windows-1252': 'windows-1252',
  'ms-ansi': 'windows-1252',
};

const NAMED_HTML_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  copy: '\u00A9',
  reg: '\u00AE',
  trade: '\u2122',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201C',
  rdquo: '\u201D',
  euro: '\u20AC',
  pound: '\u00A3',
  yen: '\u00A5',
  bull: '\u2022',
};

const HTML_HIDDEN_TAGS = new Set(['head', 'style', 'script']);
const HTML_BLOCK_TAGS = new Set([
  'p',
  'div',
  'br',
  'hr',
  'tr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'blockquote',
  'section',
  'article',
  'header',
  'footer',
  'pre',
  'table',
]);

const utf8Encoder = new TextEncoder();

export interface ParsedContentType {
  readonly mimeType: string;
  readonly params: ReadonlyMap<string, string>;
}

export interface ParsedMimeMessage {
  readonly headers: ReadonlyMap<string, string>;
  readonly text: string;
}

interface ExtractedBodyCandidates {
  plain: string[];
  html: string[];
}

function bytesToBinaryString(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const step = 8192;
  for (let i = 0; i < bytes.byteLength; i += step) {
    const slice = bytes.subarray(i, Math.min(i + step, bytes.byteLength));
    chunks.push(String.fromCharCode(...slice));
  }
  return chunks.join('');
}

function binaryStringToBytes(input: string): Uint8Array {
  const out = new Uint8Array(input.length);
  for (let i = 0; i < input.length; i++) {
    out[i] = input.charCodeAt(i) & 0xff;
  }
  return out;
}

function hexVal(code: number): number {
  if (code >= 48 && code <= 57) return code - 48; // 0-9
  if (code >= 65 && code <= 70) return code - 55; // A-F
  if (code >= 97 && code <= 102) return code - 87; // a-f
  return -1;
}

function normalizeCharsetLabel(rawCharset?: string): string | null {
  if (!rawCharset) return null;
  const cleaned = rawCharset
    .trim()
    .replace(/^["']|["']$/g, '')
    .split('*')[0]!
    .trim()
    .toLowerCase();
  if (!cleaned) return null;
  return CHARSET_ALIASES[cleaned] ?? cleaned;
}

export function decodeBytesWithCharset(bytes: Uint8Array, rawCharset?: string): string {
  const declared = normalizeCharsetLabel(rawCharset);
  if (!declared) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return new TextDecoder('windows-1252', { fatal: false }).decode(bytes);
    }
  }
  try {
    return new TextDecoder(declared, { fatal: false }).decode(bytes);
  } catch {
    try {
      return new TextDecoder('windows-1252', { fatal: false }).decode(bytes);
    } catch {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
  }
}

export function decodeBase64ToBytes(input: string): Uint8Array {
  const out: number[] = [];
  let accum = 0;
  let bits = 0;

  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code === 61) {
      // '=' padding ends the current base64 quantum cleanly
      bits = 0;
      accum = 0;
      continue;
    }
    if (code >= 128) continue;
    const val = BASE64_TABLE[code]!;
    if (val < 0) continue;
    accum = (accum << 6) | val;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((accum >> bits) & 0xff);
      accum &= (1 << bits) - 1;
    }
  }

  return new Uint8Array(out);
}

export function decodeQuotedPrintableToBytes(
  input: string,
  opts: { isHeaderQ?: boolean; rawByteString?: boolean } = {},
): Uint8Array {
  const isHeaderQ = opts.isHeaderQ ?? false;
  const rawByteString = opts.rawByteString ?? false;
  const out: number[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input.charCodeAt(i);
    if (isHeaderQ && ch === 95) {
      // '_' -> ASCII space in RFC 2047 Q-encoding
      out.push(0x20);
      i += 1;
      continue;
    }
    if (ch === 61) {
      // '='
      if (!isHeaderQ) {
        // Soft line break: '=' followed by optional linear whitespace and CRLF or LF
        let j = i + 1;
        while (j < input.length && (input.charCodeAt(j) === 32 || input.charCodeAt(j) === 9)) {
          j += 1;
        }
        if (j < input.length && input.charCodeAt(j) === 13 && input.charCodeAt(j + 1) === 10) {
          i = j + 2;
          continue;
        }
        if (j < input.length && input.charCodeAt(j) === 10) {
          i = j + 1;
          continue;
        }
      }
      if (i + 2 < input.length) {
        const hi = hexVal(input.charCodeAt(i + 1));
        const lo = hexVal(input.charCodeAt(i + 2));
        if (hi >= 0 && lo >= 0) {
          out.push((hi << 4) | lo);
          i += 3;
          continue;
        }
      }
    }

    if (rawByteString || ch < 128) {
      out.push(ch & 0xff);
      i += 1;
    } else {
      const encoded = utf8Encoder.encode(input[i]!);
      for (const b of encoded) out.push(b);
      i += 1;
    }
  }

  return new Uint8Array(out);
}

export function decodeRfc2047Header(raw: string): string {
  if (!raw) return '';
  const unfolded = raw.replace(/\r?\n[ \t]+/g, ' ');
  if (!unfolded.includes('=?')) return unfolded;

  const encodedWordRe = /=\?([^? \t\r\n]+)\?([BbQq])\?([^?\r\n]*)\?=/g;
  let result = '';
  let lastEnd = 0;
  let pendingCharset: string | null = null;
  let pendingBytes: number[] = [];

  const flushPending = () => {
    if (pendingBytes.length === 0) return;
    result += decodeBytesWithCharset(new Uint8Array(pendingBytes), pendingCharset ?? undefined);
    pendingBytes = [];
    pendingCharset = null;
  };

  for (const match of unfolded.matchAll(encodedWordRe)) {
    const idx = match.index ?? 0;
    const gap = unfolded.slice(lastEnd, idx);
    const charset = normalizeCharsetLabel(match[1]) ?? 'utf-8';
    const encoding = match[2]!.toUpperCase();
    const encodedText = match[3]!;
    const decodedBytes =
      encoding === 'B'
        ? decodeBase64ToBytes(encodedText)
        : decodeQuotedPrintableToBytes(encodedText, { isHeaderQ: true });

    const hadPending = pendingBytes.length > 0;
    const isWhitespaceOnlyGap = /^[ \t\r\n]+$/.test(gap);

    if (hadPending && (gap === '' || isWhitespaceOnlyGap)) {
      if (pendingCharset === charset) {
        for (const b of decodedBytes) pendingBytes.push(b);
      } else {
        flushPending();
        pendingCharset = charset;
        for (const b of decodedBytes) pendingBytes.push(b);
      }
    } else {
      flushPending();
      result += gap;
      pendingCharset = charset;
      for (const b of decodedBytes) pendingBytes.push(b);
    }

    lastEnd = idx + match[0].length;
  }

  flushPending();
  result += unfolded.slice(lastEnd);
  return result;
}

export function parseContentTypeHeader(headerValue: string | undefined): ParsedContentType {
  if (!headerValue) {
    return { mimeType: 'text/plain', params: new Map() };
  }
  const params = new Map<string, string>();
  const semi = headerValue.indexOf(';');
  const rawType = (semi < 0 ? headerValue : headerValue.slice(0, semi)).trim().toLowerCase();
  const mimeType = rawType || 'text/plain';
  if (semi < 0) return { mimeType, params };

  const rest = headerValue.slice(semi + 1);
  let i = 0;
  while (i < rest.length) {
    while (i < rest.length && (rest[i] === ' ' || rest[i] === '\t' || rest[i] === ';')) i += 1;
    if (i >= rest.length) break;
    const eq = rest.indexOf('=', i);
    if (eq < 0) break;
    const key = rest.slice(i, eq).trim().toLowerCase();
    i = eq + 1;
    while (i < rest.length && (rest[i] === ' ' || rest[i] === '\t')) i += 1;
    let value = '';
    if (rest[i] === '"') {
      i += 1;
      while (i < rest.length && rest[i] !== '"') {
        if (rest[i] === '\\' && i + 1 < rest.length) {
          i += 1;
        }
        value += rest[i]!;
        i += 1;
      }
      if (rest[i] === '"') i += 1;
    } else {
      const nextSemi = rest.indexOf(';', i);
      if (nextSemi < 0) {
        value = rest.slice(i).trim();
        i = rest.length;
      } else {
        value = rest.slice(i, nextSemi).trim();
        i = nextSemi + 1;
      }
    }
    if (key) params.set(key, value);
  }

  return { mimeType, params };
}

function parseHeaderBlock(headerBlock: string): Map<string, string> {
  const headers = new Map<string, string>();
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (!name) continue;
    if (!headers.has(name)) {
      headers.set(name, val);
    } else if (name === 'to' || name === 'cc') {
      headers.set(name, `${headers.get(name)}, ${val}`);
    }
  }
  return headers;
}

function splitHeadersAndBody(raw: string): { headers: Map<string, string>; body: string; hasHeaderBlock: boolean } {
  const match = /\r?\n\r?\n/.exec(raw);
  if (!match) {
    // Check if the entire string is just a header block with no body or body-only text.
    const firstLine = raw.split(/\r?\n/, 1)[0] ?? '';
    if (/^[A-Za-z0-9-]+:/.test(firstLine)) {
      return { headers: parseHeaderBlock(raw), body: '', hasHeaderBlock: true };
    }
    return { headers: new Map(), body: raw, hasHeaderBlock: false };
  }
  const head = raw.slice(0, match.index);
  const firstLine = head.split(/\r?\n/, 1)[0] ?? '';
  if (!/^[A-Za-z0-9-]+:/.test(firstLine)) {
    return { headers: new Map(), body: raw, hasHeaderBlock: false };
  }
  const body = raw.slice(match.index + match[0].length);
  return { headers: parseHeaderBlock(head), body, hasHeaderBlock: true };
}

function inferImplicitBoundary(body: string): string | null {
  const trimmedStart = body.replace(/^(?:\r?\n)+/, '');
  const m = /^--([^\s\r\n]+)[ \t]*\r?\n/.exec(trimmedStart);
  if (!m) return null;
  const candidate = m[1]!;
  if (candidate.endsWith('--') || candidate.length === 0) return null;
  const closeToken = `--${candidate}--`;
  if (!trimmedStart.includes(closeToken)) return null;
  return candidate;
}

function trimRightLinearWhitespace(value: string): string {
  let end = value.length;
  while (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code !== 32 && code !== 9) break;
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function splitMultipartParts(body: string, boundary: string): string[] {
  const dashBoundary = `--${boundary}`;
  const closeBoundary = `--${boundary}--`;
  const parts: string[] = [];

  let inPart = false;
  let currentChunks: string[] = [];
  let pos = 0;

  while (pos < body.length) {
    const nl = body.indexOf('\n', pos);
    const lineEnd = nl < 0 ? body.length : nl + 1;
    const rawLine = body.slice(pos, lineEnd);
    const lineNoEol = stripSingleTrailingEol(rawLine);
    const trimmedRight = trimRightLinearWhitespace(lineNoEol);

    if (trimmedRight === dashBoundary) {
      if (inPart) {
        parts.push(stripSingleTrailingEol(currentChunks.join('')));
      }
      inPart = true;
      currentChunks = [];
    } else if (trimmedRight === closeBoundary) {
      if (inPart) {
        parts.push(stripSingleTrailingEol(currentChunks.join('')));
      }
      inPart = false;
      currentChunks = [];
      break;
    } else if (inPart) {
      currentChunks.push(rawLine);
    }

    pos = lineEnd;
  }

  if (inPart && currentChunks.length > 0) {
    parts.push(stripSingleTrailingEol(currentChunks.join('')));
  }

  return parts;
}

function stripSingleTrailingEol(value: string): string {
  if (value.endsWith('\r\n')) return value.slice(0, -2);
  if (value.endsWith('\n')) return value.slice(0, -1);
  return value;
}

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|([A-Za-z]+));/g, (full, hex, dec, named) => {
    if (hex) {
      const cp = Number.parseInt(hex, 16);
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
        return String.fromCodePoint(cp);
      }
      return full;
    }
    if (dec) {
      const cp = Number.parseInt(dec, 10);
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
        return String.fromCodePoint(cp);
      }
      return full;
    }
    if (named) {
      const hit = NAMED_HTML_ENTITIES[named.toLowerCase()];
      if (hit !== undefined) return hit;
    }
    return full;
  });
}

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

function isHtmlTagStartCode(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 47 ||
    code === 33 ||
    code === 63
  );
}

function stripHtmlToStructuredText(html: string): string {
  const out: string[] = [];
  const len = html.length;
  let lower: string | null = null;
  let i = 0;
  let textStart = 0;

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;

    if (html.startsWith('<!--', lt)) {
      if (lt > textStart) out.push(html.slice(textStart, lt));
      const closeComment = html.indexOf('-->', lt + 4);
      if (closeComment < 0) {
        out.push(' ');
        textStart = len;
        break;
      }
      out.push(' ');
      i = closeComment + 3;
      textStart = i;
      continue;
    }

    const nextCode = lt + 1 < len ? html.charCodeAt(lt + 1) : -1;
    if (!isHtmlTagStartCode(nextCode)) {
      i = lt + 1;
      continue;
    }

    if (lt > textStart) out.push(html.slice(textStart, lt));

    const nextGt = html.indexOf('>', lt + 1);
    if (nextGt < 0) {
      textStart = len;
      break;
    }

    let pos = lt + 1;
    const isClosing = html.charCodeAt(pos) === 47;
    if (isClosing) pos += 1;

    const nameStart = pos;
    while (pos < nextGt) {
      const c = html.charCodeAt(pos);
      if (isAsciiWhitespace(c) || c === 47) break;
      pos += 1;
    }
    const tagName = html.slice(nameStart, pos).toLowerCase();

    if (!isClosing && HTML_HIDDEN_TAGS.has(tagName)) {
      lower ??= html.toLowerCase();
      const closeNeedle = `</${tagName}`;
      let searchFrom = nextGt + 1;
      let closedAt = -1;
      while (searchFrom < len) {
        const hit = lower.indexOf(closeNeedle, searchFrom);
        if (hit < 0) break;
        const afterName = hit + closeNeedle.length;
        const afterCode = afterName < len ? lower.charCodeAt(afterName) : 62;
        if (afterCode === 62 || isAsciiWhitespace(afterCode)) {
          const endGt = html.indexOf('>', afterName);
          closedAt = endGt < 0 ? len : endGt + 1;
          break;
        }
        searchFrom = afterName;
      }
      if (closedAt < 0) {
        out.push(' ');
        textStart = len;
        break;
      }
      out.push(' ');
      i = closedAt;
      textStart = i;
      continue;
    }

    if (!isClosing && tagName === 'li') {
      out.push('\n- ');
    } else if (isClosing && tagName === 'li') {
      out.push('\n');
    } else if (HTML_BLOCK_TAGS.has(tagName)) {
      out.push('\n');
    } else if (isClosing && (tagName === 'td' || tagName === 'th')) {
      out.push(' ');
    }

    i = nextGt + 1;
    textStart = i;
  }

  if (textStart < len) {
    out.push(html.slice(textStart));
  }

  return out.join('');
}

export function htmlToPlainText(html: string): string {
  const withBreaks = stripHtmlToStructuredText(html);

  const decoded = decodeHtmlEntities(withBreaks);
  const lines = decoded
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim());

  const collapsed: string[] = [];
  let blankRun = 0;
  for (const line of lines) {
    if (line === '') {
      blankRun += 1;
      if (blankRun <= 1 && collapsed.length > 0) collapsed.push('');
    } else {
      blankRun = 0;
      collapsed.push(line);
    }
  }
  while (collapsed.length > 0 && collapsed[collapsed.length - 1] === '') {
    collapsed.pop();
  }
  return collapsed.join('\n').trim();
}

function decodePartBody(
  body: string,
  transferEncoding: string,
  charset: string | undefined,
  rawByteString: boolean,
): string {
  const enc = transferEncoding.trim().toLowerCase();
  if (enc === 'base64') {
    const decodedBytes = decodeBase64ToBytes(body);
    return decodeBytesWithCharset(decodedBytes, charset);
  }
  if (enc === 'quoted-printable') {
    const decodedBytes = decodeQuotedPrintableToBytes(body, { isHeaderQ: false, rawByteString });
    return decodeBytesWithCharset(decodedBytes, charset);
  }
  if (rawByteString) {
    return decodeBytesWithCharset(binaryStringToBytes(body), charset);
  }
  return body;
}

function isAttachmentDisposition(dispositionHeader: string | undefined): boolean {
  if (!dispositionHeader) return false;
  const primary = dispositionHeader.split(';', 1)[0]!.trim().toLowerCase();
  return primary === 'attachment';
}

function normalizePlainText(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim();
}

function collectEntityText(
  rawEntity: string,
  opts: {
    rawByteString: boolean;
    depth: number;
    fallbackHeaders?: Headers;
  },
): ExtractedBodyCandidates {
  const out: ExtractedBodyCandidates = { plain: [], html: [] };
  if (opts.depth > MAX_MIME_DEPTH) return out;

  const { headers, body } = splitHeadersAndBody(rawEntity);
  const contentTypeRaw =
    headers.get('content-type') ?? (opts.depth === 0 ? opts.fallbackHeaders?.get('content-type') ?? undefined : undefined);
  const transferEncoding =
    headers.get('content-transfer-encoding') ??
    (opts.depth === 0 ? opts.fallbackHeaders?.get('content-transfer-encoding') ?? '' : '');
  const disposition = headers.get('content-disposition');

  const contentType = parseContentTypeHeader(contentTypeRaw);
  const implicitBoundary = !contentTypeRaw ? inferImplicitBoundary(body) : null;
  const isMultipart = contentType.mimeType.startsWith('multipart/') || implicitBoundary !== null;

  if (isMultipart) {
    const boundary = contentType.params.get('boundary') ?? implicitBoundary;
    if (!boundary) return out;
    const parts = splitMultipartParts(body, boundary);
    if (contentType.mimeType === 'multipart/alternative') {
      const altPlain: string[] = [];
      const altHtml: string[] = [];
      for (const part of parts) {
        const sub = collectEntityText(part, { rawByteString: opts.rawByteString, depth: opts.depth + 1 });
        altPlain.push(...sub.plain);
        altHtml.push(...sub.html);
      }
      if (altPlain.length > 0) {
        out.plain.push(altPlain.join('\n\n'));
      } else if (altHtml.length > 0) {
        out.html.push(altHtml.join('\n\n'));
      }
      return out;
    }

    for (const part of parts) {
      const sub = collectEntityText(part, { rawByteString: opts.rawByteString, depth: opts.depth + 1 });
      out.plain.push(...sub.plain);
      out.html.push(...sub.html);
    }
    return out;
  }

  if (isAttachmentDisposition(disposition)) {
    return out;
  }

  if (contentType.mimeType === 'text/plain') {
    const decoded = normalizePlainText(
      decodePartBody(body, transferEncoding, contentType.params.get('charset'), opts.rawByteString),
    );
    if (decoded) out.plain.push(decoded);
    return out;
  }

  if (contentType.mimeType === 'text/html') {
    const decodedHtml = decodePartBody(body, transferEncoding, contentType.params.get('charset'), opts.rawByteString);
    const cleaned = htmlToPlainText(decodedHtml);
    if (cleaned) out.html.push(cleaned);
    return out;
  }

  // Non-text binary/media attachments (application/pdf, image/*, audio/*, etc.) are intentionally ignored.
  return out;
}

export function parseRawMimeMessage(
  rawEmail: string | Uint8Array,
  opts: { fallbackHeaders?: Headers; maxChars?: number } = {},
): ParsedMimeMessage {
  const rawByteString = rawEmail instanceof Uint8Array;
  const rawStr = rawByteString ? bytesToBinaryString(rawEmail) : rawEmail;
  const { headers } = splitHeadersAndBody(rawStr);
  const candidates = collectEntityText(rawStr, {
    rawByteString,
    depth: 0,
    fallbackHeaders: opts.fallbackHeaders,
  });

  const maxChars = opts.maxChars ?? MAX_BODY_CHARS;
  const chosen = candidates.plain.length > 0 ? candidates.plain.join('\n\n') : candidates.html.join('\n\n');
  return {
    headers,
    text: chosen.trim().slice(0, maxChars),
  };
}
