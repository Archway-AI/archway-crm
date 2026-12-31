import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { isPrivateOrBlockedHost, type EmailTrackingStatsRow } from '@archwayai/crm-db';

export const TRANSPARENT_GIF_1X1: Buffer = Buffer.from(
  '47494638396101000100800000ffffff00000021f90401000000002c00000000010001000002024401003b',
  'hex',
);

export interface TrackingTokenPayload {
  v: 1;
  org_id: string;
  message_ref: string;
  kind: 'open' | 'click';
  cadence_run_id?: string | null;
  template_slug?: string | null;
  variant_key?: 'A' | 'B';
  object_slug?: string | null;
  record_id?: string | null;
  recipient_email?: string | null;
  target_url?: string | null;
  exp: number;
}

export interface InjectEmailTrackingInput {
  html: string;
  apiPublicBaseUrl: string;
  secret: string;
  org_id: string;
  message_ref: string;
  cadence_run_id?: string | null;
  template_slug?: string | null;
  variant_key?: 'A' | 'B';
  object_slug?: string | null;
  record_id?: string | null;
  recipient_email?: string | null;
  trackOpens: boolean;
  trackClicks: boolean;
}

export interface InjectEmailTrackingResult {
  html: string;
  open_token: string | null;
  click_links_rewritten: number;
}

export interface SequenceVariantChoiceInput {
  org_id: string;
  template_slug: string;
  contact_key: string;
  ab_enabled: boolean;
  split_pct_b?: number;
}

export interface ResolvedSequenceStepVariant {
  subject: string;
  body_text: string;
  variant_key: 'A' | 'B';
}

export interface AbWinnerSummary {
  template_slug: string;
  variant_a: EmailTrackingStatsRow | null;
  variant_b: EmailTrackingStatsRow | null;
  winner: 'A' | 'B' | 'tie' | 'insufficient_data';
  lift_reply_pct: number;
}

export interface UnsubscribeTokenPayload {
  v: 1;
  org_id: string;
  person_id?: string | null;
  email: string;
  cadence_run_id?: string | null;
  template_slug?: string | null;
  variant_key?: 'A' | 'B';
  message_ref?: string | null;
  exp: number;
}

const DEFAULT_TOKEN_TTL_DAYS = 90;
const DEFAULT_UNSUBSCRIBE_TTL_DAYS = 365;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ANCHOR_TAG_RE = /<a\b([^>]*)>/gi;
const HREF_ATTR_RE = /(\bhref\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;
const CLOSING_BODY_RE = /<\/body\s*>/gi;
const PLAIN_URL_RE = /\bhttps?:\/\/[^\s<>"')]+/gi;
const MIN_AB_SAMPLE_SIZE = 10;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function decodeHtmlAttrEntities(value: string): string {
  return value
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

export function signTrackingToken(
  payload: Omit<TrackingTokenPayload, 'v' | 'exp'>,
  secret: string,
  ttlDays: number = DEFAULT_TOKEN_TTL_DAYS,
): string {
  if (!secret) {
    throw new Error('Tracking token signing secret is required');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const fullPayload: TrackingTokenPayload = {
    ...payload,
    v: 1,
    exp: nowSec + Math.round(ttlDays * 86_400),
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

export function verifyTrackingToken(
  token: string,
  secret: string,
  nowMs: number = Date.now(),
): TrackingTokenPayload | null {
  if (!token || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, providedSig] = parts;
  if (!encoded || !providedSig) return null;
  if (!BASE64URL_RE.test(encoded) || !BASE64URL_RE.test(providedSig)) return null;

  const expectedSig = createHmac('sha256', secret).update(encoded).digest('base64url');
  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return null;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  if (raw.v !== 1) return null;
  if (typeof raw.org_id !== 'string' || !raw.org_id) return null;
  if (typeof raw.message_ref !== 'string' || !raw.message_ref) return null;
  if (raw.kind !== 'open' && raw.kind !== 'click') return null;
  if (typeof raw.exp !== 'number' || !Number.isFinite(raw.exp)) return null;
  if (raw.variant_key !== undefined && raw.variant_key !== 'A' && raw.variant_key !== 'B') return null;

  const nowSec = Math.floor(nowMs / 1000);
  if (raw.exp <= nowSec) return null;

  return raw as unknown as TrackingTokenPayload;
}

export function buildUnsubscribeToken(
  payload: Omit<UnsubscribeTokenPayload, 'v' | 'exp'>,
  secret: string,
  ttlDays: number = DEFAULT_UNSUBSCRIBE_TTL_DAYS,
): string {
  if (!secret) {
    throw new Error('Unsubscribe token signing secret is required');
  }
  const email = payload.email.trim().toLowerCase();
  if (!payload.org_id.trim() || !email.includes('@')) {
    throw new Error('Unsubscribe token requires valid org_id and email');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const fullPayload: UnsubscribeTokenPayload = {
    ...payload,
    org_id: payload.org_id.trim(),
    email,
    v: 1,
    exp: nowSec + Math.round(ttlDays * 86_400),
  };
  const encoded = Buffer.from(JSON.stringify(fullPayload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret).update(`unsub:${encoded}`).digest('base64url');
  return `${encoded}.${signature}`;
}

export function verifyUnsubscribeToken(
  token: string,
  secret: string,
  nowMs: number = Date.now(),
): UnsubscribeTokenPayload | null {
  if (!token || !secret) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, providedSig] = parts;
  if (!encoded || !providedSig) return null;
  if (!BASE64URL_RE.test(encoded) || !BASE64URL_RE.test(providedSig)) return null;

  const expectedSig = createHmac('sha256', secret).update(`unsub:${encoded}`).digest('base64url');
  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return null;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  if (raw.v !== 1) return null;
  if (typeof raw.org_id !== 'string' || !raw.org_id.trim()) return null;
  if (typeof raw.email !== 'string' || !raw.email.includes('@')) return null;
  if (typeof raw.exp !== 'number' || !Number.isFinite(raw.exp)) return null;
  if (raw.variant_key !== undefined && raw.variant_key !== 'A' && raw.variant_key !== 'B') return null;

  const nowSec = Math.floor(nowMs / 1000);
  if (raw.exp <= nowSec) return null;

  return raw as unknown as UnsubscribeTokenPayload;
}

function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderCadenceHtmlBody(text: string, unsubscribeUrl?: string | null): string {
  const linkifyLine = (line: string): string => {
    let cursor = 0;
    let out = '';
    PLAIN_URL_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PLAIN_URL_RE.exec(line)) !== null) {
      out += escapeHtmlText(line.slice(cursor, match.index));
      let rawUrl = match[0];
      let trailing = '';
      while (/[.,!?;:]$/.test(rawUrl)) {
        trailing = rawUrl.slice(-1) + trailing;
        rawUrl = rawUrl.slice(0, -1);
      }
      const safeUrl = validateRedirectTargetUrl(rawUrl);
      if (safeUrl) {
        out += `<a href="${escapeHtmlText(safeUrl)}">${escapeHtmlText(rawUrl)}</a>${escapeHtmlText(trailing)}`;
      } else {
        out += escapeHtmlText(match[0]);
      }
      cursor = match.index + match[0].length;
    }
    out += escapeHtmlText(line.slice(cursor));
    return out;
  };

  const paragraphs = text
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((block) => `<p>${block.split('\n').map(linkifyLine).join('<br />')}</p>`)
    .join('');

  const footer = unsubscribeUrl
    ? `<p style="margin-top:24px;font-size:12px;color:#64748b;"><a href="${escapeHtmlText(unsubscribeUrl)}" data-no-track="1">Unsubscribe</a></p>`
    : '';

  return `<!doctype html><html><body>${paragraphs}${footer}</body></html>`;
}

export function validateRedirectTargetUrl(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || CONTROL_CHAR_RE.test(trimmed)) return null;

  const schemeEnd = trimmed.indexOf('://');
  if (schemeEnd <= 0) return null;
  const authorityEnd = trimmed.slice(schemeEnd + 3).search(/[/?#]/);
  const rawAuthority =
    authorityEnd === -1 ? trimmed.slice(schemeEnd + 3) : trimmed.slice(schemeEnd + 3, schemeEnd + 3 + authorityEnd);
  if (rawAuthority.includes('@') || rawAuthority.includes('\\')) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.hostname || isPrivateOrBlockedHost(parsed.hostname)) return null;

  return parsed.toString();
}

export function injectEmailTracking(input: InjectEmailTrackingInput): InjectEmailTrackingResult {
  if (!input.trackOpens && !input.trackClicks) {
    return { html: input.html, open_token: null, click_links_rewritten: 0 };
  }

  const base = input.apiPublicBaseUrl.trim().replace(/\/+$/, '');
  const trackingPrefix = `${base}/v1/public/track/`;
  const sharedMeta = {
    org_id: input.org_id,
    message_ref: input.message_ref,
    cadence_run_id: input.cadence_run_id ?? null,
    template_slug: input.template_slug ?? null,
    variant_key: input.variant_key ?? ('A' as const),
    object_slug: input.object_slug ?? null,
    record_id: input.record_id ?? null,
    recipient_email: input.recipient_email ?? null,
  };

  let html = input.html;
  let clickLinksRewritten = 0;

  if (input.trackClicks) {
    html = html.replace(ANCHOR_TAG_RE, (fullTag: string, attrs: string) => {
      if (/\bdata-no-track\b/i.test(attrs)) return fullTag;
      const hrefMatch = HREF_ATTR_RE.exec(attrs);
      if (!hrefMatch) return fullTag;

      const rawHref = hrefMatch[2] ?? hrefMatch[3] ?? hrefMatch[4] ?? '';
      const decodedHref = decodeHtmlAttrEntities(rawHref).trim();
      if (decodedHref.startsWith(trackingPrefix)) return fullTag;

      const safeTarget = validateRedirectTargetUrl(decodedHref);
      if (!safeTarget) return fullTag;

      const clickToken = signTrackingToken(
        {
          ...sharedMeta,
          kind: 'click',
          target_url: safeTarget,
        },
        input.secret,
      );
      const trackedUrl = `${base}/v1/public/track/click/${encodeURIComponent(clickToken)}`;
      clickLinksRewritten += 1;

      const updatedAttrs = attrs.replace(HREF_ATTR_RE, (_m: string, prefix: string) => `${prefix}"${trackedUrl}"`);
      return `<a${updatedAttrs}>`;
    });
  }

  let openToken: string | null = null;
  if (input.trackOpens) {
    openToken = signTrackingToken(
      {
        ...sharedMeta,
        kind: 'open',
        target_url: null,
      },
      input.secret,
    );
    const pixelUrl = `${base}/v1/public/track/open/${encodeURIComponent(openToken)}`;
    const pixelTag = `<img src="${pixelUrl}" alt="" width="1" height="1" style="display:none;width:1px;height:1px;border:0;" />`;

    let lastBodyMatch: RegExpExecArray | null = null;
    CLOSING_BODY_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = CLOSING_BODY_RE.exec(html)) !== null) {
      lastBodyMatch = match;
    }

    if (lastBodyMatch) {
      html = `${html.slice(0, lastBodyMatch.index)}${pixelTag}${html.slice(lastBodyMatch.index)}`;
    } else {
      html = `${html}${pixelTag}`;
    }
  }

  return {
    html,
    open_token: openToken,
    click_links_rewritten: clickLinksRewritten,
  };
}

export function chooseSequenceVariant(input: SequenceVariantChoiceInput): 'A' | 'B' {
  if (!input.ab_enabled) return 'A';
  const pctB = Math.max(0, Math.min(100, input.split_pct_b ?? 50));
  if (pctB <= 0) return 'A';
  if (pctB >= 100) return 'B';

  const normalizedContact = input.contact_key.trim().toLowerCase();
  const digest = createHash('sha256')
    .update(`ab:v1:${input.org_id}:${input.template_slug}:${normalizedContact}`)
    .digest();
  const bucket = digest.readUInt32BE(0) % 10_000;
  return bucket < pctB * 100 ? 'B' : 'A';
}

export function resolveSequenceStepVariant(
  step: Record<string, unknown>,
  variant: 'A' | 'B',
): ResolvedSequenceStepVariant {
  const baseSubject = asNonEmptyString(step.subject) ?? '';
  const baseBody =
    asNonEmptyString(step.body_text) ??
    asNonEmptyString(step.body_template) ??
    asNonEmptyString(step.body) ??
    '';

  if (variant === 'A') {
    return { subject: baseSubject, body_text: baseBody, variant_key: 'A' };
  }

  const variantsMap = isRecord(step.variants) ? step.variants : null;
  const nestedB = isRecord(step.variant_b)
    ? step.variant_b
    : variantsMap && isRecord(variantsMap.B)
      ? variantsMap.B
      : null;

  const subjectB = asNonEmptyString(step.subject_b) ?? asNonEmptyString(nestedB?.subject);
  const bodyB =
    asNonEmptyString(step.body_text_b) ??
    asNonEmptyString(step.body_template_b) ??
    asNonEmptyString(step.body_b) ??
    asNonEmptyString(nestedB?.body_text) ??
    asNonEmptyString(nestedB?.body_template) ??
    asNonEmptyString(nestedB?.body);

  return {
    subject: subjectB ?? baseSubject,
    body_text: bodyB ?? baseBody,
    variant_key: 'B',
  };
}

function effectiveReplyRate(row: EmailTrackingStatsRow): number {
  if (row.reply_rate_pct != null && Number.isFinite(row.reply_rate_pct)) return row.reply_rate_pct;
  return row.sent > 0 ? Number(((row.replies / row.sent) * 100).toFixed(1)) : 0;
}

export function summarizeAbWinner(stats: EmailTrackingStatsRow[]): AbWinnerSummary[] {
  const grouped = new Map<string, { a: EmailTrackingStatsRow | null; b: EmailTrackingStatsRow | null }>();

  for (const row of stats) {
    const entry = grouped.get(row.template_slug) ?? { a: null, b: null };
    if (row.variant_key === 'B') {
      entry.b = row;
    } else {
      entry.a = row;
    }
    grouped.set(row.template_slug, entry);
  }

  const summaries: AbWinnerSummary[] = [];
  for (const [templateSlug, { a, b }] of [...grouped.entries()].sort(([x], [y]) => x.localeCompare(y))) {
    if (!a || !b || a.sent < MIN_AB_SAMPLE_SIZE || b.sent < MIN_AB_SAMPLE_SIZE) {
      summaries.push({
        template_slug: templateSlug,
        variant_a: a,
        variant_b: b,
        winner: 'insufficient_data',
        lift_reply_pct: 0,
      });
      continue;
    }

    const rateA = effectiveReplyRate(a);
    const rateB = effectiveReplyRate(b);
    const diff = Number((rateA - rateB).toFixed(1));
    const winner: AbWinnerSummary['winner'] = diff > 0 ? 'A' : diff < 0 ? 'B' : 'tie';

    summaries.push({
      template_slug: templateSlug,
      variant_a: a,
      variant_b: b,
      winner,
      lift_reply_pct: Number(Math.abs(diff).toFixed(1)),
    });
  }

  return summaries;
}
