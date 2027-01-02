/**
 * Reply-aware HTML and plain-text extraction for inbound email classification.
 *
 * Separates newly authored buyer text from quoted thread history BEFORE flattening HTML
 * tags so quoted outbound footers (such as Archway's `Unsubscribe: .../v1/public/unsubscribe/...`)
 * never trigger false-positive opt-out suppression on interested buyer replies.
 */

export function normalizeInboundText(raw: string): string {
  return raw
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u02BC]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/\u00A0/g, ' ');
}

function safeCodePoint(n: number): string {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec: string) => safeCodePoint(Number.parseInt(dec, 10)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function flattenHtmlFragment(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|li|tr|h[1-6]|blockquote|section|article|header|footer)\s*>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function quotePlainLines(text: string): string {
  if (!text) return '';
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return '>';
      return trimmed.startsWith('>') ? trimmed : `> ${trimmed}`;
    })
    .join('\n');
}

const ARCHWAY_UNSUB_URL_RE = /\/v1\/public\/unsubscribe\//i;
const ARCHWAY_UNSUB_FOOTER_LINE_RE =
  /^(?:unsubscribe\s*:\s*)?https?:\/\/[^\s]+\/v1\/public\/unsubscribe\/[^\s]*$/i;
const LIST_UNSUB_HEADER_LINE_RE = /^list-unsubscribe(?:-post)?\s*:/i;
const HTML_TAG_RE = /<(\/?)([a-z][a-z0-9:-]*)(\s[^<>]*?)?(\/?)>/gi;
const LIKELY_HTML_RE = /<(?:!doctype|html|body|p|div|blockquote|br|hr|table|tr|td|span|a|font)\b[^>]*>/i;

const QUOTE_CLASS_RE =
  /\b(?:gmail_quote_container|gmail_quote|gmail_extra|gmail_attr|yahoo_quoted|moz-cite-prefix|outlook_quote|protonmail_quote)\b/i;
const QUOTE_ID_RE =
  /^(?:divRplyFwdMsg|mail-editor-reference-message-container|isForwardContent|OLK_SRC_BODY_SECTION)$/i;
const CUTOFF_ID_RE = /^(?:appendonsend|divRplyFwdMsg|mail-editor-reference-message-container)$/i;
const BORDER_TOP_STYLE_RE =
  /border-top\s*:\s*(?:(?:(?:[1-9]\d*(?:\.\d+)?|0?\.\d+)(?:px|pt|em|rem)|thin|medium|thick|#[0-9a-f]{3,8}|rgba?\([^)]*\))\s+){0,2}solid\b/i;
const REPLY_HEADER_PREVIEW_RE =
  /\b(?:from\s*:[\s\S]{0,200}\b(?:sent|date|to|subject)\s*:|on\s+.{3,160}\s+wrote\s*:|original\s+message|\/v1\/public\/unsubscribe\/)/i;

function readHtmlAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>]+))`, 'i');
  const m = re.exec(attrs);
  if (!m) return null;
  return (m[1] ?? m[2] ?? m[3] ?? '').trim();
}

function isQuotedContainerStart(tagName: string, attrs: string): 'container' | 'cutoff' | null {
  if (tagName === 'blockquote') return 'container';
  if (tagName === 'div' || tagName === 'section' || tagName === 'table') {
    const id = readHtmlAttr(attrs, 'id');
    if (id && CUTOFF_ID_RE.test(id)) return 'cutoff';
    if (id && QUOTE_ID_RE.test(id)) return 'container';
    const cls = readHtmlAttr(attrs, 'class');
    if (cls && QUOTE_CLASS_RE.test(cls)) return 'container';
    const style = readHtmlAttr(attrs, 'style');
    if (style && BORDER_TOP_STYLE_RE.test(style)) return 'cutoff';
  }
  return null;
}

const ON_WROTE_SINGLE_LINE_RE = /^On\s+.+\s+wrote:\s*$/i;
const ON_WROTE_START_RE = /^On\s+(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun|[A-Z][a-z]{2,8},?\s|\d)/i;
const TRAILING_QUOTE_HEADER_RE =
  /^(?:-{2,}\s*(?:Original Message|Forwarded message)\s*-{2,}|Begin forwarded message:\s*|_+)\s*$/i;

function matchOnWroteAttributionSpan(rawLines: readonly string[], idx: number): number {
  const line = rawLines[idx]!.trim();
  if (ON_WROTE_SINGLE_LINE_RE.test(line)) return 1;
  if (ON_WROTE_START_RE.test(line)) {
    for (let offset = 1; offset <= 2 && idx + offset < rawLines.length; offset += 1) {
      if (/wrote:\s*$/i.test(rawLines[idx + offset]!.trim())) {
        return offset + 1;
      }
    }
  }
  return 0;
}

function splitTrailingQuoteAttribution(text: string): { authoredBefore: string; attribution: string } {
  if (!text) return { authoredBefore: '', attribution: '' };
  const lines = text.split(/\r?\n/);
  let end = lines.length;
  while (end > 0 && !lines[end - 1]!.trim()) end -= 1;
  if (end === 0) return { authoredBefore: '', attribution: '' };

  const lastLine = lines[end - 1]!.trim();
  let cutIdx = -1;

  if (ON_WROTE_SINGLE_LINE_RE.test(lastLine)) {
    cutIdx = end - 1;
  } else if (/wrote:\s*$/i.test(lastLine)) {
    for (let back = 1; back <= 2 && end - 1 - back >= 0; back += 1) {
      if (ON_WROTE_START_RE.test(lines[end - 1 - back]!.trim())) {
        cutIdx = end - 1 - back;
        break;
      }
    }
  } else if (
    (TRAILING_QUOTE_HEADER_RE.test(lastLine) && (!/^_+$/.test(lastLine) || lastLine.length >= 8))
  ) {
    cutIdx = end - 1;
  }

  if (cutIdx < 0) {
    return { authoredBefore: text, attribution: '' };
  }
  return {
    authoredBefore: lines.slice(0, cutIdx).join('\n').trim(),
    attribution: lines.slice(cutIdx, end).join('\n').trim(),
  };
}

export interface ExtractedHtmlReply {
  authoredText: string;
  fullText: string;
  hasQuotedHistory: boolean;
}

/**
 * Splits an HTML email into newly authored reply text and full readable plain text
 * (with quoted containers formatted as `> `-prefixed lines).
 */
export function extractAuthoredReplyFromHtml(html: string): ExtractedHtmlReply {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, '');

  const authoredChunks: string[] = [];
  const fullChunks: string[] = [];
  let hasQuotedHistory = false;

  let cursor = 0;
  let searchPos = 0;

  while (searchPos < cleaned.length) {
    HTML_TAG_RE.lastIndex = searchPos;
    const match = HTML_TAG_RE.exec(cleaned);
    if (!match) {
      const tail = cleaned.slice(cursor);
      const plain = flattenHtmlFragment(tail);
      if (plain) {
        authoredChunks.push(plain);
        fullChunks.push(plain);
      }
      cursor = cleaned.length;
      break;
    }

    const isClosing = match[1] === '/';
    const tagName = match[2]!.toLowerCase();
    const attrs = match[3] ?? '';
    const isSelfClosing = match[4] === '/';
    const tagStart = match.index;
    const tagEnd = tagStart + match[0].length;
    searchPos = tagEnd;

    if (isClosing) {
      continue;
    }

    // Outlook / M365 `<hr>` reply divider followed by quoted thread or unsubscribe footer
    if (tagName === 'hr') {
      const trailingHtml = cleaned.slice(tagEnd);
      const trailingText = flattenHtmlFragment(trailingHtml);
      const isReplyDivider =
        REPLY_HEADER_PREVIEW_RE.test(trailingText) ||
        /\bid\s*=\s*["']?divRplyFwdMsg\b/i.test(trailingHtml) ||
        /\bclass\s*=\s*["'][^"']*\bgmail_quote(?:_container)?\b/i.test(trailingHtml) ||
        ARCHWAY_UNSUB_URL_RE.test(trailingHtml);
      if (isReplyDivider) {
        const beforePlain = flattenHtmlFragment(cleaned.slice(cursor, tagStart));
        const { authoredBefore, attribution } = splitTrailingQuoteAttribution(beforePlain);
        if (authoredBefore) {
          authoredChunks.push(authoredBefore);
          fullChunks.push(authoredBefore);
        }
        if (attribution) {
          fullChunks.push(quotePlainLines(attribution));
        }
        hasQuotedHistory = true;
        if (trailingText) {
          fullChunks.push(quotePlainLines(trailingText));
        }
        cursor = cleaned.length;
        searchPos = cleaned.length;
        break;
      }
      continue;
    }

    const containerKind = isQuotedContainerStart(tagName, attrs);
    if (!containerKind) {
      continue;
    }

    // Flush authored content preceding this quote boundary, moving any trailing quote attribution
    // header (e.g. Apple Mail `On Jan 1, 2027, Rep wrote:`) into the quoted block so bottom-posted
    // or inline authored text after `</blockquote>` is preserved cleanly.
    const beforePlain = flattenHtmlFragment(cleaned.slice(cursor, tagStart));
    const { authoredBefore, attribution } = splitTrailingQuoteAttribution(beforePlain);
    if (authoredBefore) {
      authoredChunks.push(authoredBefore);
      fullChunks.push(authoredBefore);
    }
    if (attribution) {
      fullChunks.push(quotePlainLines(attribution));
    }

    hasQuotedHistory = true;

    // Outlook `#appendonsend`, `#divRplyFwdMsg`, or `border-top:solid` reply headers mark the
    // start of the quoted thread, which typically continues as sibling elements after the header div.
    if (containerKind === 'cutoff') {
      const restHtml = cleaned.slice(tagStart);
      const restPlain = flattenHtmlFragment(restHtml);
      if (restPlain) {
        fullChunks.push(quotePlainLines(restPlain));
      }
      cursor = cleaned.length;
      searchPos = cleaned.length;
      break;
    }

    if (isSelfClosing) {
      cursor = tagEnd;
      searchPos = tagEnd;
      continue;
    }

    // Balanced scan to the matching closing tag for `<blockquote>`, `.gmail_quote`, etc.
    let depth = 1;
    let scanPos = tagEnd;
    let blockEnd = cleaned.length;
    while (depth > 0) {
      HTML_TAG_RE.lastIndex = scanPos;
      const innerMatch = HTML_TAG_RE.exec(cleaned);
      if (!innerMatch) {
        blockEnd = cleaned.length;
        break;
      }
      const innerClosing = innerMatch[1] === '/';
      const innerTag = innerMatch[2]!.toLowerCase();
      const innerSelfClosing = innerMatch[4] === '/';
      scanPos = innerMatch.index + innerMatch[0].length;
      if (innerTag === tagName && !innerSelfClosing) {
        if (innerClosing) {
          depth -= 1;
          if (depth === 0) {
            blockEnd = scanPos;
            break;
          }
        } else {
          depth += 1;
        }
      }
    }

    const quotedHtml = cleaned.slice(tagEnd, blockEnd);
    const quotedPlain = flattenHtmlFragment(quotedHtml);
    if (quotedPlain) {
      fullChunks.push(quotePlainLines(quotedPlain));
    }
    cursor = blockEnd;
    searchPos = blockEnd;
  }

  if (cursor < cleaned.length) {
    const tail = flattenHtmlFragment(cleaned.slice(cursor));
    if (tail) {
      authoredChunks.push(tail);
      fullChunks.push(tail);
    }
  }

  const rawAuthored = normalizeInboundText(authoredChunks.join('\n\n')).trim();
  const fullText = normalizeInboundText(fullChunks.join('\n\n')).trim();
  const stripped = extractPlainAuthoredLines(rawAuthored);
  return {
    authoredText: stripped.authoredLines.join('\n').trim(),
    fullText,
    hasQuotedHistory: hasQuotedHistory || stripped.hasQuotedHistory,
  };
}

/**
 * Converts HTML email bodies into readable plain text while preserving quotation boundaries
 * as standard `> `-prefixed quote blocks so downstream classifiers never confuse quoted
 * outbound history or unsubscribe footers with newly authored buyer text.
 */
export function stripHtmlToPlainText(html: string): string {
  return extractAuthoredReplyFromHtml(html).fullText;
}

function isPlainTextQuoteBoundary(rawLines: readonly string[], idx: number): boolean {
  const line = rawLines[idx]!.trim();
  if (matchOnWroteAttributionSpan(rawLines, idx) > 0) return true;
  if (/^-{2,}\s*(?:Original Message|Forwarded message)\s*-{2,}$/i.test(line)) return true;
  if (/^Begin forwarded message:\s*$/i.test(line)) return true;
  if (/^_{8,}\s*$/.test(line)) return true;
  if (
    /^From:\s*.+$/i.test(line) &&
    rawLines.slice(idx + 1, idx + 5).some((next) => /^(?:Sent|Date|To|Subject):/i.test(next.trim()))
  ) {
    return true;
  }
  if (/^--\s*$/.test(line)) return true;
  if (/^Sent from my (?:iPhone|iPad|Android|Galaxy|Pixel|BlackBerry|Mobile)/i.test(line)) return true;
  // Archway's own cadence footer: `---` followed by `Unsubscribe: https://.../v1/public/unsubscribe/...`
  if (
    /^-{3,}\s*$/.test(line) &&
    rawLines.slice(idx + 1, idx + 4).some((next) => {
      const n = next.trim();
      return ARCHWAY_UNSUB_FOOTER_LINE_RE.test(n) || LIST_UNSUB_HEADER_LINE_RE.test(n);
    })
  ) {
    return true;
  }
  return false;
}

function extractPlainAuthoredLines(text: string): { authoredLines: string[]; hasQuotedHistory: boolean } {
  const rawLines = normalizeInboundText(text).split(/\r?\n/);
  const authoredLines: string[] = [];
  let hasQuotedHistory = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!.trim();
    const onWroteSpan = matchOnWroteAttributionSpan(rawLines, i);
    if (onWroteSpan > 0) {
      hasQuotedHistory = true;
      let nextIdx = i + onWroteSpan;
      while (nextIdx < rawLines.length && !rawLines[nextIdx]!.trim()) {
        nextIdx += 1;
      }
      if (nextIdx < rawLines.length && rawLines[nextIdx]!.trim().startsWith('>')) {
        i = i + onWroteSpan - 1;
        continue;
      }
      break;
    }
    if (isPlainTextQuoteBoundary(rawLines, i)) {
      hasQuotedHistory = true;
      break;
    }
    if (!line) continue;
    if (line.startsWith('>')) {
      hasQuotedHistory = true;
      continue;
    }
    if (ARCHWAY_UNSUB_FOOTER_LINE_RE.test(line) || LIST_UNSUB_HEADER_LINE_RE.test(line)) {
      hasQuotedHistory = true;
      continue;
    }
    if (
      /^unsubscribe\s*$/i.test(line) &&
      (rawLines.slice(Math.max(0, i - 2), i).some((prev) => /^-{3,}\s*$/.test(prev.trim())) ||
        rawLines.slice(i + 1, i + 3).some((next) => ARCHWAY_UNSUB_URL_RE.test(next)))
    ) {
      hasQuotedHistory = true;
      continue;
    }
    authoredLines.push(line);
  }

  return { authoredLines, hasQuotedHistory };
}

export interface AuthoredReplyExtraction {
  authoredText: string;
  authoredLines: string[];
  hasQuotedHistory: boolean;
}

/**
 * Extracts ONLY newly authored buyer reply lines from either plain text or raw HTML,
 * stripping quoted thread history (Outlook/M365, Gmail, Apple Mail, RFC `>` blocks,
 * reply headers) and Archway's own unsubscribe footer.
 */
export function extractAuthoredReplyText(textOrHtml: string): AuthoredReplyExtraction {
  if (!textOrHtml || !textOrHtml.trim()) {
    return { authoredText: '', authoredLines: [], hasQuotedHistory: false };
  }
  if (LIKELY_HTML_RE.test(textOrHtml)) {
    const extracted = extractAuthoredReplyFromHtml(textOrHtml);
    const authoredLines = extracted.authoredText
      ? extracted.authoredText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      : [];
    return {
      authoredText: extracted.authoredText,
      authoredLines,
      hasQuotedHistory: extracted.hasQuotedHistory,
    };
  }
  const plain = extractPlainAuthoredLines(textOrHtml);
  return {
    authoredText: plain.authoredLines.join('\n').trim(),
    authoredLines: plain.authoredLines,
    hasQuotedHistory: plain.hasQuotedHistory,
  };
}
